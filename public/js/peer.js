import { preferH264 } from './capture.js?v=46';

const DEBUG = false;
const log = (...a) => { if (DEBUG) console.log('[peer]', ...a); };

/**
 * 封装 RTCPeerConnection。
 *
 * 核心设计：**全程只协商一次**，之后所有媒体变化都走 replaceTrack。
 *
 *   开播 = sender.replaceTrack(track)
 *   停播 = sender.replaceTrack(null)
 *
 * 连接结构自始至终不变，从根上消除反复 addTrack/removeTrack 带来的协商竞态。
 *
 * ⚠️ 一个必须知道的行为差异（踩过坑）：
 *   处理远端 **answer** 时会**复用**已有的未关联 transceiver（发起方路径），
 *   但处理远端 **offer** 时**不会复用**，而是新建一批 direction=recvonly 的。
 *   所以应答方不能预先建 transceiver —— 那样只会得到两套：预建的永远闲置，
 *   被 offer 新建的那套只收不发，表现为"能连上但对方看不到我的画面"。
 *   正确做法是应答方在应用 offer 之后认领新建的 transceiver，改成 sendrecv 再应答。
 */
export async function createPeer({
  iceServers,
  polite,
  initiator,
  signal,
  onTrack,
  onStateChange,
  onDataMessage,
  onIceCandidateError,
  onLocalCandidate,
  iceTransportPolicy = 'all',
}) {
  const pc = new RTCPeerConnection({
    iceServers,
    iceTransportPolicy,
    iceCandidatePoolSize: 4,
    bundlePolicy: 'max-bundle',
  });

  // 远端轨道：自己维护一条 MediaStream，不依赖 SDP 里的 msid。
  // 因为发送端用 replaceTrack 挂轨时没有关联 stream，event.streams 会是空的。
  const remoteStream = new MediaStream();

  /** @type {RTCRtpTransceiver|null} */
  let videoTx = null;
  /** @type {RTCRtpTransceiver|null} */
  let audioTx = null;

  const kindOf = (tx) => tx?.receiver?.track?.kind ?? tx?.sender?.track?.kind ?? null;

  /**
   * 认领（或创建）视频/音频 transceiver，并统一设为 sendrecv。
   *
   * @param {{ create?: boolean }} opts create=true 时由自己创建（仅发起方），
   *        否则从 pc 上已有的 transceiver 里按 kind 认领（应答方路径）。
   */
  function claimTransceivers({ create = false } = {}) {
    if (create) {
      videoTx = pc.addTransceiver('video', { direction: 'sendrecv' });
      audioTx = pc.addTransceiver('audio', { direction: 'sendrecv' });
    } else {
      videoTx = audioTx = null;
      for (const tx of pc.getTransceivers()) {
        const kind = kindOf(tx);
        if (kind === 'video' && !videoTx) videoTx = tx;
        else if (kind === 'audio' && !audioTx) audioTx = tx;
      }
    }

    // 应答方必须是 sendrecv，否则 answer 里只会写 recvonly，变成"只收不发"
    for (const tx of [videoTx, audioTx]) {
      if (tx) tx.direction = 'sendrecv';
    }

    // 让 H.264 优先（Windows 上硬件编码默认开启；VP9 的屏幕共享有 ~5fps 限制）
    if (videoTx) preferH264(videoTx);

    log('认领 transceiver:', create ? 'created' : 'claimed',
      'video=' + !!videoTx, 'audio=' + !!audioTx);
  }

  // ---- DataChannel：同步"是否在共享 / 麦克风开关"这类浏览器 API 看不到的状态 ----
  let dataChannel = null;
  const pendingData = [];

  function wireDataChannel(ch) {
    dataChannel = ch;
    ch.onopen = () => { for (const msg of pendingData.splice(0)) ch.send(msg); };
    ch.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      onDataMessage?.(msg);
    };
  }

  if (initiator) {
    // 发起方自己建 transceiver，并同步建好 DataChannel，
    // 这样一次 offer 就能把三样东西（video / audio / datachannel）全带上
    claimTransceivers({ create: true });
    wireDataChannel(pc.createDataChannel('state', { ordered: true }));
  } else {
    // 应答方什么都预建 —— 见文件头的说明
    pc.ondatachannel = (ev) => wireDataChannel(ev.channel);
  }

  // ---- 完美协商 ----
  let makingOffer = false;
  let ignoreOffer = false;

  pc.onnegotiationneeded = async () => {
    // 只有发起方主动协商。应答方的 transceiver 由 offer 带出来，
    // 之后靠 replaceTrack 变更媒体，不再需要重新协商。
    if (!initiator) return;
    try {
      makingOffer = true;
      await pc.setLocalDescription();
      signal({ description: pc.localDescription });
    } catch (err) {
      console.error('[peer] 协商失败:', err);
    } finally {
      makingOffer = false;
    }
  };

  pc.onicecandidate = ({ candidate }) => {
    if (!candidate) return;
    onLocalCandidate?.(candidate);
    signal({ candidate });
  };
  pc.onicecandidateerror = (ev) =>
    onIceCandidateError?.({ url: ev.url, code: ev.errorCode, text: ev.errorText });

  pc.ontrack = (ev) => {
    const track = ev.track;
    // 去重：同一个 track 可能多次触发
    if (!remoteStream.getTracks().includes(track)) remoteStream.addTrack(track);
    log('收到远端轨道:', track.kind);
    onTrack?.(track, remoteStream);
  };

  const notifyState = () => onStateChange?.({
    connectionState: pc.connectionState,
    iceConnectionState: pc.iceConnectionState,
    iceGatheringState: pc.iceGatheringState,
    signalingState: pc.signalingState,
  });
  pc.onconnectionstatechange = notifyState;
  pc.oniceconnectionstatechange = notifyState;

  /** 处理来自对端的信令。 */
  async function handleSignal(payload) {
    try {
      if (payload.description) {
        const desc = payload.description;
        const offerCollision =
          desc.type === 'offer' && (makingOffer || pc.signalingState !== 'stable');

        ignoreOffer = !polite && offerCollision;
        if (ignoreOffer) return;

        await pc.setRemoteDescription(desc);

        if (desc.type === 'offer') {
          // 关键顺序：必须在 createAnswer 之前认领并改成 sendrecv，
          // 否则 answer 里写的是 recvonly，本端就永远发不出东西
          claimTransceivers({ create: false });
          await pc.setLocalDescription();
          signal({ description: pc.localDescription });
        }
      } else if (payload.candidate) {
        try {
          await pc.addIceCandidate(payload.candidate);
        } catch (err) {
          // 被忽略的 offer 对应的候选报错是预期内的，不要当成故障
          if (!ignoreOffer) console.warn('[peer] 添加 ICE 候选失败:', err.message);
        }
      }
    } catch (err) {
      console.error('[peer] 处理信令失败:', err);
    }
  }

  function sendData(msg) {
    const json = JSON.stringify(msg);
    if (dataChannel?.readyState === 'open') dataChannel.send(json);
    else if (pendingData.length < 32) pendingData.push(json);
  }

  return {
    pc,
    remoteStream,
    handleSignal,
    sendData,

    /** 挂载/卸载本地视频轨。传 null 即停播。 */
    async setVideoTrack(track) {
      if (!videoTx) throw new Error('视频通道尚未建立，请等待连接完成');
      await videoTx.sender.replaceTrack(track);
    },

    /** 挂载/卸载本地音频轨。 */
    async setAudioTrack(track) {
      if (!audioTx) throw new Error('音频通道尚未建立，请等待连接完成');
      await audioTx.sender.replaceTrack(track);
    },

    get videoSender() { return videoTx?.sender ?? null; },
    get audioSender() { return audioTx?.sender ?? null; },
    get dataChannelState() { return dataChannel?.readyState ?? 'none'; },
    get ready() { return !!videoTx && !!audioTx; },

    close() {
      try { dataChannel?.close(); } catch {}
      pc.close();
    },

    restartIce() {
      try { pc.restartIce(); } catch {}
    },
  };
}
