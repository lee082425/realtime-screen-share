import { createSignaling } from './signaling.js?v=46';
import { createPeer } from './peer.js?v=46';
import { captureScreen, captureMic, createAudioMixer, applyVideoParams, RESOLUTIONS } from './capture.js?v=40';
import { createStatsPanel } from './stats.js?v=40';
import { createCompatAudioSender, createCompatAudioPlayer } from './compat-audio.js?v=40';
import {
  canUseCompatStream,
  getCompatStreamMimes,
  createCompatStreamSender,
  createCompatStreamPlayer,
} from './compat-stream.js?v=40';

const $ = (id) => document.getElementById(id);
const LIVE_OWNER_KEY = 'screenShareOwnerTab';
const TAB_ID = crypto.randomUUID?.()
  || `${Date.now()}-${Math.random().toString(16).slice(2)}`;

function getSecureCaptureUrl() {
  if (window.isSecureContext || location.protocol === 'https:') return null;
  const url = new URL(location.href);
  url.protocol = 'https:';
  url.port = '8443';
  return url.href;
}

const compatAudioPlayer = createCompatAudioPlayer();
const compatStreamPlayer = createCompatStreamPlayer($('compatStreamVideo'), {
  onError: (error) => {
    S.compatStreamError = error.message;
    S.signaling?.relay({ kind: 'streamPlaybackError', message: error.message });
    if (S.nativeScreenSharing) startNativeJpegFallback();
  },
});
const nativePreviewPlayer = createCompatStreamPlayer($('localVideo'));
const liveDiagnostics = [];
let deferredInstallPrompt = null;

function reportLiveDiagnostic(type, data = {}) {
  liveDiagnostics.push({ at: Date.now(), type, ...data });
  if (liveDiagnostics.length > 80) {
    liveDiagnostics.splice(0, liveDiagnostics.length - 80);
  }
  fetch('/api/live/diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'computer', items: liveDiagnostics }),
    cache: 'no-store',
  }).catch(() => {});
}

const S = {
  signaling: null,
  peer: null,
  peerJoined: false,
  role: null,            // 'host' | 'guest'
  liveMode: true,
  tabId: TAB_ID,
  liveTakeoverPending: true,
  liveReconnectTimer: null,
  code: null,
  localScreen: null,     // MediaStream
  localMic: null,        // MediaStream
  sharing: false,
  remoteSharing: false,
  remoteShareStopped: false,
  remoteSharingOffCount: 0,
  nativeVideoStartCount: 0,
  jpegInactivePollCount: 0,
  remoteCompat: false,
  remoteVideoConfirmed: false,
  normalShareFallbackTimer: null,
  micOn: false,
  speakerOn: true,
  systemAudioOn: true,   // 电脑内部播放的声音，默认随屏幕共享采集
  mixer: null,           // 麦克风 + 系统声音的混合器
  resolution: '1080',
  fps: 60,
  shareMode: 'hd',
  compatSharing: false,
  compatTimer: null,
  compatCanvas: null,
  compatVideo: null,
  compatSending: false,
  compatAudio: null,
  compatAudioReceived: 0,
  compatMicAudioReceived: 0,
  compatSystemAudioReceived: 0,
  nativeAudioRunning: false,
  nativeAudioSeq: 0,
  nativeScreenSharing: false,
  nativeScreenInfo: null,
  nativeScreenCursor: -1,
  nativeScreenPolling: false,
  nativeMediaWs: null,
  nativeJpegWs: null,
  nativeJpegObjectUrl: null,
  nativeJpegStarted: false,
  nativeJpegHttpStarted: false,
  nativeJpegCursor: -1,
  nativeJpegFramesReceived: 0,
  nativeFallbackTimer: null,
  compatStream: null,
  compatStreaming: false,
  compatStreamChunksSent: 0,
  compatStreamBytesSent: 0,
  compatEncodedFps: 0,
  compatStatusTimer: null,
  compatStreamChunksReceived: 0,
  compatStreamError: '',
  remoteStreamSupported: false,
  remoteStreamMimes: [],
  signalQueue: [],       // 对端就绪前到达的信令
};

// ══════════════════════════ 界面 ══════════════════════════

function setStatus(text, cls = '') {
  const el = $('status');
  el.textContent = text;
  el.className = 'status ' + cls;
}

function showLobby() {
  $('lobby').hidden = false;
  $('room').hidden = true;
}

function showRoom() {
  $('lobby').hidden = true;
  $('room').hidden = false;
}

function setRoomCode(code) {
  S.code = code;
  $('roomCode').textContent = code;
}

function isLiveTabOwner() {
  return localStorage.getItem(LIVE_OWNER_KEY) === S.tabId;
}

function claimLiveTab() {
  localStorage.setItem(LIVE_OWNER_KEY, S.tabId);
  S.liveTakeoverPending = true;
}

/** 同步所有按钮的显示状态。集中在一处，避免出现"按钮看起来是开着的但其实没开"的不一致。 */
function syncControls() {
  const shareBtn = $('btnShare');
  const selectedMode = $('shareMode')?.value || S.shareMode;
  const modeLabel = selectedMode === 'hd'
    ? '共享屏幕（高清）'
    : (selectedMode === 'compat' ? '共享屏幕（兼容）' : '共享屏幕（流畅60fps）');
  shareBtn.textContent = S.sharing
    ? '停止共享'
    : modeLabel;
  shareBtn.classList.toggle('active', S.sharing);

  const compatBtn = $('btnCompat');
  compatBtn.textContent = S.compatSharing ? '停止兼容模式' : '兼容模式';
  compatBtn.classList.toggle('active', S.compatSharing);

  const micBtn = $('btnMic');
  micBtn.textContent = S.micOn ? '麦克风 开' : '麦克风 关';
  micBtn.classList.toggle('active', S.micOn);

  const spkBtn = $('btnSpeaker');
  spkBtn.textContent = S.speakerOn ? '听对方 开' : '听对方 关';
  spkBtn.classList.toggle('active', S.speakerOn);

  // 系统声音依赖屏幕采集流，没在共享时按钮仍可点（记为偏好），但要标出来
  const sysBtn = $('btnSystemAudio');
  sysBtn.textContent = S.systemAudioOn ? '系统声音 开' : '系统声音 关';
  sysBtn.classList.toggle('active', S.systemAudioOn);
  sysBtn.classList.toggle('pending', S.systemAudioOn && !S.sharing);

  // 只有本机能采集屏幕时才给按钮。HTTP 页面改成一个能自动切换安全页面的入口，
  // 因为浏览器会直接隐藏 getDisplayMedia，不能只用"设备不支持"来提示。
  const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const secureCaptureUrl = getSecureCaptureUrl();
  shareBtn.disabled = !canShare && !secureCaptureUrl;
  if (secureCaptureUrl) shareBtn.textContent = '打开安全采集页面';
  else if (!canShare) shareBtn.textContent = '本设备不支持共享屏幕';

  $('remoteHint').hidden = S.remoteSharing;
  $('remoteHint').textContent = S.peer
    ? '对方当前没有在共享屏幕'
    : '等待对方加入…';
}

function setPeerState({ connectionState, iceConnectionState }) {
  const map = {
    new: ['正在连接…', 'dim'],
    connecting: ['正在连接…', 'dim'],
    connected: ['已连接', 'ok'],
    disconnected: ['连接中断', 'warn'],
    failed: ['连接失败', 'bad'],
    closed: ['已断开', 'bad'],
  };
  const [text, cls] = map[connectionState] ?? [connectionState, ''];
  setStatus(text + (iceConnectionState && connectionState === 'connected'
    ? ` · ICE ${iceConnectionState}` : ''), cls);

  if (connectionState === 'failed') {
    // ICE 失败最常见的成因是对称 NAT 且没有 TURN 兜底
    $('diagMsg').textContent =
      '连接失败。若双方处于不同网络，很可能是 NAT 穿透失败 —— 需要配置 TURN 中转服务器。';
    $('diagMsg').hidden = false;
  }
}

// ══════════════════════════ 信令 ══════════════════════════

function initSignaling() {
  S.signaling = createSignaling({
    onCreated(code) {
      reportLiveDiagnostic('room-created', { code });
      setRoomCode(code);
      showRoom();
      setStatus(
        S.liveMode
          ? '等待手机打开观看页面…'
          : '房间已创建，把房间码发给对方',
        'dim'
      );
      syncControls();
    },

    onJoined(code, initiator) {
      reportLiveDiagnostic('room-joined', { code, initiator });
      setRoomCode(code);
      showRoom();
      S.peerJoined = true;
      setStatus('正在建立连接…', 'dim');
      // 加入方是发起方：由它发 offer，房间创建方应答。
      // 这样避免了双方同时 offer 的碰撞，也省掉了给房间创建方缓存 offer 的麻烦。
      startPeer({ initiator: !!initiator });
      setTimeout(() => {
        S.signaling?.relay({
          kind: 'streamCapability',
          supported: canUseCompatStream(),
          mimes: getCompatStreamMimes(),
        });
      }, 800);
    },

    onPeerJoined() {
      reportLiveDiagnostic('peer-joined');
      S.peerJoined = true;
      setStatus('对方已加入，正在建立连接…', 'dim');
      startPeer({ initiator: S.liveMode });
      setTimeout(() => {
        if (S.compatSharing) {
          S.signaling?.relay({
            kind: 'sharing',
            on: true,
            mode: S.nativeScreenSharing ? 'native' : 'compat',
            ...(S.nativeScreenInfo || {}),
          });
          S.signaling?.relay({ kind: 'compatMode', on: true });
        }
        if (S.nativeScreenSharing && S.nativeScreenInfo) {
          S.signaling?.relay({
            kind: 'nativeVideoStart',
            ...S.nativeScreenInfo,
          });
        }
      }, 500);
    },

    onPeerLeft() {
      S.peerJoined = false;
      setStatus('对方已离开', 'warn');
      teardownPeer({ keepRoom: true });
      syncControls();
    },

    onSignal(payload) {
      if (S.peer) S.peer.handleSignal(payload);
      else S.signalQueue.push(payload);   // 对端 pc 还没建好，先存着
    },

    onRelay(payload) {
      if (payload?.kind === 'audio') {
        compatAudioPlayer.play(payload);
        S.compatAudioReceived++;
        if (payload.source === 'system') S.compatSystemAudioReceived++;
        else S.compatMicAudioReceived++;
        return;
      }
      if (payload?.kind === 'mic') {
        $('remoteMic').textContent = payload.on ? '对方麦克风：开' : '对方麦克风：关';
        return;
      }
      if (payload?.kind === 'systemAudio') {
        $('remoteSysAudio').textContent = payload.on ? '对方系统声音：开' : '对方系统声音：关';
        return;
      }
      if (payload?.kind === 'compatMode') {
        S.remoteCompat = !!payload.on;
        $('remoteVideo').hidden = !!payload.on
          || S.compatStreaming
          || S.nativeScreenSharing;
        return;
      }
      if (payload?.kind === 'streamCapability') {
        S.remoteStreamSupported = !!payload.supported;
        S.remoteStreamMimes = Array.isArray(payload.mimes) ? payload.mimes : [];
        return;
      }
      if (payload?.kind === 'streamStart') {
        try {
          compatStreamPlayer.start(payload.mime);
          S.compatStreamError = '';
          S.compatStreaming = true;
          $('compatStreamVideo').hidden = false;
          $('compatVideo').hidden = true;
          $('remoteVideo').hidden = true;
          S.remoteSharing = true;
          syncControls();
        } catch (error) {
          S.signaling?.relay({ kind: 'streamUnsupported', message: error.message });
          startNativeJpegFallback();
        }
        return;
      }
      if (payload?.kind === 'streamChunk') {
        if (S.remoteShareStopped) return;
        compatStreamPlayer.push(payload.data);
        S.compatStreamChunksReceived++;
        S.compatStreamError = compatStreamPlayer.error?.message || '';
        S.remoteSharing = true;
        syncControls();
        return;
      }
      if (payload?.kind === 'streamUnsupported') {
        S.remoteStreamSupported = false;
        if (S.compatSharing && S.compatStreaming) {
          S.compatStream?.stop();
          S.compatStream = null;
          S.compatStreaming = false;
          startCompatJpegFallback();
        }
        return;
      }
      if (payload?.kind === 'streamPlaybackError') {
        setStatus('手机无法解码当前视频流，请切换“兼容截图”', 'bad');
        return;
      }
      if (payload?.kind === 'nativeVideoStart') {
        if (S.remoteShareStopped) return;
        startNativeRemoteStream(payload);
        return;
      }
      if (payload?.kind === 'sharing') {
        S.remoteShareStopped = !payload.on;
        if (!payload.on) S.remoteSharingOffCount++;
        S.remoteSharing = !!payload.on;
        if (payload.on && payload.mode === 'native') {
          startNativeRemoteStream(payload);
        }
        if (!payload.on) {
          $('compatVideo').hidden = true;
          compatStreamPlayer.stop();
          stopNativeScreenStream();
          S.compatStreaming = false;
          S.remoteCompat = false;
          $('remoteVideo').hidden = false;
        }
        syncControls();
        return;
      }
      if (payload?.kind !== 'frame' || !payload.data) return;
      if (S.remoteShareStopped) return;
      compatStreamPlayer.stop();
      S.compatStreaming = false;
      const image = $('compatVideo');
      image.hidden = false;
      image.src = payload.data;
      $('compatStreamVideo').hidden = true;
      $('remoteVideo').hidden = true;
      S.remoteSharing = true;
      syncControls();
    },

    onError(message) {
      reportLiveDiagnostic('signaling-error', { message });
      $('lobbyMsg').textContent = message;
      $('lobbyMsg').hidden = false;
      setStatus(message, 'bad');
    },

    onClose() {
      if (S.liveMode) {
        teardownPeer({ keepRoom: true });
        S.signaling?.close();
        setStatus('连接已中断，正在自动恢复…', 'warn');
        clearTimeout(S.liveReconnectTimer);
        S.liveReconnectTimer = setTimeout(connectLiveHost, 800);
        return;
      }
      setStatus('与服务器的连接已断开', 'bad');
    },
  });
}

function startNativeRemoteStream(payload) {
  if (S.remoteShareStopped || S.nativeScreenSharing || !payload?.mime) return;
  S.nativeVideoStartCount++;
  try {
    S.nativeScreenSharing = true;
    S.nativeScreenCursor = -1;
    S.nativeScreenPolling = false;
    compatStreamPlayer.start(payload.mime);
    startNativeScreenPolling(compatStreamPlayer);
    scheduleNativeJpegFallback();
    if (new URLSearchParams(location.search).get('jpeg') === '1') {
      setTimeout(() => {
        if (S.nativeScreenSharing) startNativeJpegFallback();
      }, 500);
    }
    S.compatStreaming = true;
    $('compatStreamVideo').hidden = false;
    $('compatVideo').hidden = true;
    $('remoteVideo').hidden = true;
    S.remoteSharing = true;
    syncControls();
  } catch (error) {
    S.signaling?.relay({ kind: 'streamUnsupported', message: error.message });
  }
}

async function createRoom() {
  if (S.liveMode) {
    setStatus('请使用自动房间，不要手动创建', 'warn');
    return;
  }
  $('lobbyMsg').hidden = true;
  try {
    await S.signaling.connect();
    S.role = 'host';
    await S.signaling.createRoom();
  } catch (err) {
    $('lobbyMsg').textContent = err.message;
    $('lobbyMsg').hidden = false;
  }
}

async function connectLiveHost() {
  clearTimeout(S.liveReconnectTimer);
  S.liveReconnectTimer = null;
  if (!isLiveTabOwner()) {
    setStatus('另一个页面正在使用共享，请关闭旧标签页', 'warn');
    return;
  }
  try {
    await S.signaling.connect();
    S.role = 'host';
    await S.signaling.joinLiveHost({ takeover: S.liveTakeoverPending });
    S.liveTakeoverPending = false;
  } catch (error) {
    setStatus('连接推流服务失败，正在重试：' + error.message, 'bad');
    S.liveReconnectTimer = setTimeout(connectLiveHost, 1500);
  }
}

async function joinRoom() {
  if (S.liveMode) {
    setStatus('请使用自动房间，不要手动加入', 'warn');
    return;
  }
  const code = $('joinCode').value.trim().toUpperCase();
  if (code.length !== 6) {
    $('lobbyMsg').textContent = '房间码是 6 位';
    $('lobbyMsg').hidden = false;
    return;
  }
  $('lobbyMsg').hidden = true;
  try {
    await S.signaling.connect();
    S.role = 'guest';
    await S.signaling.joinRoom(code);
  } catch (err) {
    $('lobbyMsg').textContent = err.message;
    $('lobbyMsg').hidden = false;
  }
}

// ══════════════════════════ 连接 ══════════════════════════

async function startPeer({ initiator }) {
  if (S.peer) return;

  let iceServers = [];
  try {
    iceServers = (await fetch('/api/ice').then((r) => r.json())).iceServers ?? [];
  } catch {
    // 拿不到就用纯 STUN 清单兜底，至少同网段能连
    iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  }

  S.peer = await createPeer({
    iceServers,
    // 加入方让一步：碰撞时由它回滚，房间创建方保持强势
    polite: S.role === 'guest',
    initiator,
    signal: (payload) => S.signaling.signal(payload),
    onTrack: handleRemoteTrack,
    onStateChange: (state) => {
      setPeerState(state);
      reportLiveDiagnostic('peer-state', state);
    },
    onDataMessage: handleDataMessage,
    onIceCandidateError: (e) => {
      // STUN/TURN 不可达很常见（尤其在受限网络里），只要有别的候选能用就不影响
      console.warn('[ice] 候选收集错误:', e.text || e.code, e.url);
      reportLiveDiagnostic('ice-candidate-error', e);
    },
    onLocalCandidate: (candidate) => reportLiveDiagnostic('local-candidate', {
      candidate: candidate.candidate,
      type: candidate.type,
      protocol: candidate.protocol,
    }),
  });

  // 把等待期间积压的信令补上
  for (const payload of S.signalQueue.splice(0)) {
    await S.peer.handleSignal(payload);
  }

  attachRemoteMedia();
  syncControls();
  statsPanel.start();
}

function handleRemoteTrack(track, stream) {
  attachRemoteMedia();
  console.log('[peer] 收到远端轨道:', track.kind, track.label);
}

function attachRemoteMedia() {
  const video = $('remoteVideo');
  $('compatVideo').hidden = true;
  video.hidden = S.compatStreaming || S.compatSharing || S.remoteCompat;
  const stream = S.peer?.remoteStream;
  if (!stream) return;

  // srcObject 只赋一次 —— 每次渲染都重新赋值会导致音频中断
  if (video.srcObject !== stream) {
    video.srcObject = stream;
    // 播放被浏览器拦截时需要用户手势，这里失败不影响后续，用户点一下就恢复
    video.play().catch(() => {});
  }
  video.muted = !S.speakerOn;

  // 远端视频轨静音 = 对方没在推流。作为 DataChannel 通知的补充信号。
  for (const t of stream.getVideoTracks()) {
    const acknowledge = () => S.peer?.sendData({ type: 'videoAck' });
    t.onmute = () => { S.remoteSharing = false; syncControls(); };
    t.onunmute = () => {
      S.remoteSharing = true;
      syncControls();
      setTimeout(acknowledge, 250);
    };
    if (!t.muted) setTimeout(acknowledge, 500);
  }
}

function handleDataMessage(msg) {
  switch (msg.type) {
    case 'sharing':
      S.remoteSharing = !!msg.on;
      syncControls();
      break;
    case 'videoAck':
      S.remoteVideoConfirmed = true;
      break;
    case 'mic':
      $('remoteMic').textContent = msg.on ? '对方麦克风：开' : '对方麦克风：关';
      break;
    case 'systemAudio':
      $('remoteSysAudio').textContent = msg.on ? '对方系统声音：开' : '对方系统声音：关';
      break;
  }
}

function teardownPeer({ keepRoom = false } = {}) {
  statsPanel.stop();
  stopCompatShare({ silent: true });
  compatStreamPlayer.stop();
  S.compatStreaming = false;
  S.compatAudio?.stop();
  S.compatAudio = null;
  if (S.localMic) {
    stopTracks(S.localMic);
    S.localMic = null;
  }
  S.peer?.close();
  S.peer = null;
  S.peerJoined = false;
  S.signalQueue.length = 0;
  S.remoteSharing = false;
  S.remoteShareStopped = false;
  S.remoteCompat = false;
  S.remoteVideoConfirmed = false;
  clearTimeout(S.normalShareFallbackTimer);
  S.normalShareFallbackTimer = null;

  const video = $('remoteVideo');
  video.srcObject = null;
  $('compatVideo').hidden = true;
  video.hidden = false;

  if (S.localScreen) { stopTracks(S.localScreen); S.localScreen = null; }
  // 混合器持有 AudioContext，不关掉会漏资源
  S.mixer?.close();
  S.mixer = null;
  S.sharing = false;

  if (!keepRoom) {
    S.code = null;
    showLobby();
  }
  syncControls();
}

function stopTracks(stream) {
  stream.getTracks().forEach((t) => t.stop());
}

function showLocalPreview(stream) {
  const preview = $('localVideo');
  preview.srcObject = stream;
  preview.hidden = false;
  preview.play().catch(() => {});
}

function hideLocalPreview() {
  const preview = $('localVideo');
  preview.srcObject = null;
  preview.hidden = true;
}

function ensureCompatAudioSender() {
  if (!S.compatAudio) {
    S.compatAudio = createCompatAudioSender({
      onChunk: (chunk) => {
        if (S.peerJoined) S.signaling?.relay({ ...chunk, source: 'mic' });
      },
    });
  }
  return S.compatAudio;
}

async function startNativeSystemAudio() {
  const response = await fetch('/api/system-audio/start', { method: 'POST' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  S.nativeAudioRunning = true;
  S.nativeAudioSeq = 0;

  const poll = async () => {
    while (S.nativeAudioRunning) {
      try {
        const result = await fetch(
          `/api/system-audio/pull?cursor=${S.nativeAudioSeq}`,
          { cache: 'no-store' }
        ).then((item) => item.json());
        for (const chunk of result.chunks || []) {
          if (S.peerJoined) {
            S.signaling?.relay({ ...chunk, kind: 'audio', source: 'system' });
          }
        }
        S.nativeAudioSeq = Number(result.cursor || S.nativeAudioSeq);
      } catch {
        // Keep the poll loop alive; the helper may still be starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  void poll();
}

function stopNativeSystemAudio() {
  if (!S.nativeAudioRunning) return;
  S.nativeAudioRunning = false;
  fetch('/api/system-audio/stop', { method: 'POST' }).catch(() => {});
}

function startNativeScreenPolling(player) {
  if (S.nativeScreenPolling) return;
  S.nativeScreenPolling = true;
  let fallbackStarted = false;

  const poll = async () => {
    while (S.nativeScreenPolling) {
      try {
        const streamUrl = S.nativeScreenCursor < 0
          ? '/api/screen-stream/pull'
          : `/api/screen-stream/pull?cursor=${S.nativeScreenCursor}`;
        const result = await fetch(
          streamUrl,
          { cache: 'no-store' }
        ).then((response) => response.json());
        for (const chunk of result.chunks || []) player.push(chunk.data);
        S.nativeScreenCursor = Number(result.cursor || S.nativeScreenCursor);
      } catch {
        // Keep polling; the tunnel or encoder may briefly restart.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  const startFallback = () => {
    if (fallbackStarted) return;
    fallbackStarted = true;
    void poll();
  };

  try {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/media`);
    ws.binaryType = 'arraybuffer';
    S.nativeMediaWs = ws;
    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) player.pushBytes(event.data);
    };
    ws.onerror = startFallback;
    ws.onclose = () => {
      if (S.nativeMediaWs === ws) S.nativeMediaWs = null;
      if (fallbackStarted) return;
      if (S.nativeScreenSharing) {
        setTimeout(() => {
          if (!S.nativeScreenSharing) return;
          S.nativeScreenPolling = false;
          startNativeScreenPolling(player);
        }, 1000);
      } else {
        startFallback();
      }
    };
    setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) startFallback();
    }, 2500);
  } catch {
    startFallback();
  }
}

function displayNativeJpegFrame(source) {
  if (S.nativeJpegObjectUrl && S.nativeJpegObjectUrl !== source) {
    URL.revokeObjectURL(S.nativeJpegObjectUrl);
  }
  S.nativeJpegObjectUrl = source.startsWith('blob:') ? source : null;
  const image = $('compatVideo');
  image.src = source;
  image.hidden = false;
  try { S.nativeMediaWs?.close(); } catch {}
  compatStreamPlayer.stop();
  $('compatStreamVideo').hidden = true;
  $('remoteVideo').hidden = true;
  S.compatStreaming = true;
  S.remoteSharing = true;
  S.nativeJpegFramesReceived++;
  syncControls();
}

function startNativeJpegFallback() {
  if (S.nativeJpegStarted) return;
  S.nativeJpegStarted = true;
  let receivedFrames = 0;
  let fellBack = false;

  const fallbackToHttp = () => {
    if (fellBack || !S.nativeScreenSharing) return;
    fellBack = true;
    try { S.nativeJpegWs?.close(); } catch {}
    S.nativeJpegWs = null;
    S.nativeJpegStarted = false;
    startNativeJpegHttpFallback();
  };

  try {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/media-jpeg`);
    ws.binaryType = 'arraybuffer';
    S.nativeJpegWs = ws;
    ws.onmessage = (event) => {
      if (!S.nativeScreenSharing || S.remoteShareStopped) return;
      const blob = event.data instanceof Blob
        ? event.data
        : new Blob([event.data], { type: 'image/jpeg' });
      receivedFrames++;
      displayNativeJpegFrame(URL.createObjectURL(blob));
    };
    ws.onerror = fallbackToHttp;
    ws.onclose = () => {
      if (S.nativeJpegWs === ws) S.nativeJpegWs = null;
      if (S.nativeScreenSharing && !S.remoteShareStopped) fallbackToHttp();
    };
    setTimeout(() => {
      if (!receivedFrames) fallbackToHttp();
    }, 2500);
  } catch {
    fallbackToHttp();
  }
}

function startNativeJpegHttpFallback() {
  if (S.nativeJpegHttpStarted) return;
  S.nativeJpegHttpStarted = true;
  S.nativeJpegStarted = true;
  S.nativeJpegCursor = -1;
  let inactivePolls = 0;
  fetch('/api/screen-stream/jpeg/start', { method: 'POST' }).catch(() => {});

  const poll = async () => {
    while (S.nativeJpegStarted && S.nativeScreenSharing) {
      try {
        const url = S.nativeJpegCursor < 0
          ? '/api/screen-stream/jpeg/pull'
          : `/api/screen-stream/jpeg/pull?cursor=${S.nativeJpegCursor}`;
        const result = await fetch(url, { cache: 'no-store' }).then((response) => response.json());
        if (!S.nativeJpegStarted || !S.nativeScreenSharing) break;
        if (result.active === false) {
          S.jpegInactivePollCount++;
          inactivePolls++;
          if (inactivePolls >= 4) {
            S.nativeJpegStarted = false;
            S.nativeJpegHttpStarted = false;
            S.nativeScreenSharing = false;
            S.nativeScreenPolling = false;
            S.remoteSharing = false;
            S.remoteShareStopped = true;
            S.compatStreaming = false;
            try { S.nativeMediaWs?.close(); } catch {}
            compatStreamPlayer.stop();
            $('compatVideo').hidden = true;
            $('compatStreamVideo').hidden = true;
            $('remoteVideo').hidden = false;
            syncControls();
            break;
          }
        } else {
          inactivePolls = 0;
        }
        for (const frame of result.chunks || []) {
          if (!S.nativeJpegStarted || !S.nativeScreenSharing) break;
          displayNativeJpegFrame(`data:image/jpeg;base64,${frame.data}`);
        }
        S.nativeJpegCursor = Number(result.cursor || S.nativeJpegCursor);
      } catch {
        // Retry on the next tick.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  void poll();
}

function scheduleNativeJpegFallback() {
  clearTimeout(S.nativeFallbackTimer);
  S.nativeFallbackTimer = setTimeout(() => {
    const video = $('compatStreamVideo');
    if (!S.nativeScreenSharing) return;
    if (!video.videoWidth || video.currentTime < 0.2) startNativeJpegFallback();
  }, 3500);
}

async function startNativeScreenStream() {
  const response = await fetch('/api/screen-stream/start', { method: 'POST' });
  const info = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(info.error || `HTTP ${response.status}`);

  S.nativeScreenSharing = true;
  S.nativeScreenInfo = info;
  S.nativeScreenCursor = -1;
  nativePreviewPlayer.start(info.mime);
  startNativeScreenPolling(nativePreviewPlayer);
  return info;
}

function stopNativeScreenStream() {
  if (!S.nativeScreenSharing) return;
  S.nativeScreenSharing = false;
  S.nativeScreenInfo = null;
  S.nativeScreenPolling = false;
  try { S.nativeMediaWs?.close(); } catch {}
  S.nativeMediaWs = null;
  clearTimeout(S.nativeFallbackTimer);
  S.nativeFallbackTimer = null;
  try { S.nativeJpegWs?.close(); } catch {}
  S.nativeJpegWs = null;
  S.nativeJpegStarted = false;
  S.nativeJpegHttpStarted = false;
  if (S.nativeJpegObjectUrl) {
    URL.revokeObjectURL(S.nativeJpegObjectUrl);
    S.nativeJpegObjectUrl = null;
  }
  nativePreviewPlayer.stop();
  compatStreamPlayer.stop();
  fetch('/api/screen-stream/stop', { method: 'POST' }).catch(() => {});
}

// ══════════════════════════ 屏幕共享 ══════════════════════════

async function toggleShare() {
  if (S.sharing) return stopShare();
  if (!S.peer?.ready) {
    setStatus('等待手机连接后再点“共享屏幕”', 'warn');
    return;
  }
  S.shareMode = $('shareMode')?.value || S.shareMode;
  if (S.shareMode === 'smooth') {
    return startCompatShare({ native: true, forceJpeg: false });
  }
  if (S.shareMode === 'compat') {
    return startCompatShare({ native: false, forceJpeg: true });
  }

  const cfg = RESOLUTIONS[S.resolution];
  try {
    // 系统声音是跟着屏幕采集流一起返回的，所以必须在采集时就请求
    S.localScreen = await captureScreen({
      width: cfg.width,
      height: cfg.height,
      fps: S.fps,
      withSystemAudio: S.systemAudioOn,
    });
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      setStatus('屏幕采集失败：' + err.message, 'bad');
    }
    return;
  }

  showLocalPreview(S.localScreen);
  const track = S.localScreen.getVideoTracks()[0];

  // 用户点浏览器自带的"停止共享"时触发。不处理的话界面会显示"正在共享"但其实早就停了。
  track.onended = () => stopShare();

  await S.peer.setVideoTrack(track);
  await applyVideoParams(S.peer.videoSender, {
    width: cfg.width,
    height: cfg.height,
    fps: S.fps,
    maxBitrate: cfg.maxBitrate,
  });

  S.sharing = true;
  S.remoteVideoConfirmed = false;
  clearTimeout(S.normalShareFallbackTimer);
  S.normalShareFallbackTimer = setTimeout(async () => {
    if (S.liveMode) return;
    if (!S.sharing || S.compatSharing || S.remoteVideoConfirmed) return;
    setStatus('高清链路未收到手机画面确认，自动切换到流畅模式', 'warn');
    await stopShare();
    await startCompatShare({ native: true, forceJpeg: false });
  }, 5000);

  // 把系统声音接进混合器（如果这次拿到了的话）
  let audioNote = '';
  if (S.systemAudioOn) {
    const sysTrack = S.localScreen.getAudioTracks()[0];
    if (sysTrack) {
      const mixer = await ensureMixer();
      mixer.attachSystem(sysTrack);
      mixer.setSystemOn(true);
      audioNote = ' + 系统声音';
    } else {
      audioNote = '（未拿到系统声音）';
      setStatus('这次共享没拿到系统声音 —— 请在弹窗里勾选「分享系统音频」，'
        + '并选择共享【整个屏幕】', 'warn');
    }
  }

  S.peer.sendData({ type: 'sharing', on: true });
  syncControls();
  if (audioNote !== '（未拿到系统声音）') {
    setStatus('共享中 · ' + cfg.label + ' @ ' + S.fps + 'fps' + audioNote, 'ok');
  }
}

async function stopShare() {
  if (S.compatSharing) return stopCompatShare();
  if (!S.sharing) return;
  S.sharing = false;
  clearTimeout(S.normalShareFallbackTimer);
  S.normalShareFallbackTimer = null;

  if (S.peer) {
    await S.peer.setVideoTrack(null);
    S.peer.sendData({ type: 'sharing', on: false });
  }
  // 系统声音是跟着屏幕流来的，屏幕停了它也就没了，这里同步摘掉源。
  // 但保留 S.systemAudioOn 作为偏好 —— 下次共享会自动重新带上。
  S.mixer?.attachSystem(null);
  S.mixer?.setSystemOn(false);

  if (S.localScreen) { stopTracks(S.localScreen); S.localScreen = null; }
  hideLocalPreview();

  syncControls();
  setStatus('已停止共享', 'dim');
}

/** 分辨率/帧率变化时，若正在共享则立即套用新参数 —— 不重新采集，也就不会弹授权框。 */
function nextCompatFrame() {
  if (!S.compatSharing || S.compatSending || !S.compatVideo?.videoWidth) return;

  const video = S.compatVideo;
  const canvas = S.compatCanvas;
  const width = 1280;
  const height = Math.round(width * video.videoHeight / video.videoWidth);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.drawImage(video, 0, 0, width, height);
  S.compatSending = true;
  Promise.resolve(S.signaling?.relay({
    kind: 'frame',
    data: canvas.toDataURL('image/jpeg', 0.58),
    width,
    height,
    sentAt: Date.now(),
  })).finally(() => {
    S.compatSending = false;
  });
}

async function startCompatShare({ native = true, forceJpeg = false } = {}) {
  const signalingReady = !!S.signaling?.isOpen;
  if (!signalingReady && (!native || forceJpeg)) {
    setStatus('兼容模式需要先与对方建立房间连接', 'bad');
    return;
  }

  if (native && !forceJpeg) try {
    const info = await startNativeScreenStream();
    S.compatSharing = true;
    S.compatStreaming = true;
    S.sharing = true;
    if (signalingReady) ensureCompatAudioSender();
    if (signalingReady && S.systemAudioOn) {
      try {
        await startNativeSystemAudio();
      } catch {
        setStatus('系统声音启动失败，画面仍会继续共享', 'warn');
      }
    }
    if (signalingReady && S.micOn) {
      try {
        if (!S.localMic) S.localMic = await captureMic();
        S.compatAudio.attachMic(S.localMic.getAudioTracks()[0]);
      } catch {}
    }
    S.signaling?.relay({
      kind: 'sharing',
      on: true,
      mode: 'native',
      mime: info.mime,
      fps: info.fps,
      width: info.width,
      height: info.height,
    });
    S.signaling?.relay({ kind: 'compatMode', on: true });
    S.signaling?.relay({
      kind: 'nativeVideoStart',
      mime: info.mime,
      fps: info.fps,
      width: info.width,
      height: info.height,
    });
    S.peer?.sendData({ type: 'sharing', on: true });
    setStatus(
      signalingReady
        ? '硬件编码共享中 · 自适应60fps'
        : '画面已启动 · 手机可打开观看地址',
      'ok'
    );
    syncControls();
    return;
  } catch (error) {
    stopNativeScreenStream();
    if (!signalingReady) {
      setStatus('屏幕编码启动失败：' + error.message, 'bad');
      return;
    }
  }

  if (!S.localScreen) {
    const cfg = RESOLUTIONS[S.resolution];
    const streamCapable = canUseCompatStream();
    try {
      S.localScreen = await captureScreen({
        width: streamCapable ? 1280 : cfg.width,
        height: streamCapable ? 720 : cfg.height,
        fps: S.fps,
        withSystemAudio: S.systemAudioOn,
      });
    } catch (err) {
      if (err.name !== 'NotAllowedError') {
        setStatus('屏幕采集失败：' + err.message, 'bad');
      }
      return;
    }
  }

  showLocalPreview(S.localScreen);
  S.compatAudio?.stop();
  S.compatAudio = null;
  ensureCompatAudioSender();
  const systemTrack = S.localScreen.getAudioTracks()[0];
  if (S.systemAudioOn) {
    try {
      await startNativeSystemAudio();
    } catch (err) {
      if (systemTrack) S.compatAudio.attachSystem(systemTrack);
      else setStatus('系统声音录制启动失败：' + err.message, 'warn');
    }
  }
  if (S.micOn) {
    try {
      if (!S.localMic) S.localMic = await captureMic();
      S.compatAudio.attachMic(S.localMic.getAudioTracks()[0]);
    } catch {}
  }
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = S.localScreen;

  S.compatVideo = video;
  S.compatCanvas = document.createElement('canvas');
  S.compatSharing = true;
  S.sharing = true;
  S.signaling.relay({ kind: 'sharing', on: true });
  S.signaling.relay({ kind: 'compatMode', on: true });
  setStatus('兼容模式共享中 · 稳定优先', 'ok');
  syncControls();
  video.play().catch(() => {});

  if (!forceJpeg && canUseCompatStream()) {
    try {
      S.compatStream = createCompatStreamSender({
        onChunk: (chunk) => {
          if (chunk.kind === 'streamChunk') {
            S.compatStreamChunksSent++;
            S.compatStreamBytesSent += chunk.data?.length || 0;
          }
          S.signaling?.relay(chunk);
        },
        onError: (error) => setStatus('流畅视频编码失败：' + error.message, 'warn'),
      });
      await S.compatStream.start(S.localScreen, {
        fps: Math.max(60, S.fps),
        mimes: S.remoteStreamMimes.length ? S.remoteStreamMimes : undefined,
      });
      S.compatStreaming = true;
      setStatus('流畅模式共享中 · 720p60', 'ok');
      clearInterval(S.compatStatusTimer);
      S.compatStatusTimer = setInterval(() => {
        const fps = Math.round(S.compatStream?.fps || 0);
        if (fps) {
          S.compatEncodedFps = fps;
          setStatus(`流畅模式共享中 · 720p · ${fps}fps`, 'ok');
        }
      }, 1000);
      return;
    } catch (error) {
      S.compatStream?.stop();
      S.compatStream = null;
      S.compatStreaming = false;
      setStatus('流畅模式启动失败，已回退兼容画面：' + error.message, 'warn');
    }
  }

  startCompatJpegFallback();
}

function startCompatJpegFallback() {
  if (!S.compatSharing || S.compatStreaming) return;
  const tick = () => {
    if (!S.compatSharing) return;
    try {
      nextCompatFrame();
    } catch {
      // 单帧失败时继续下一帧。
    }
    S.compatTimer = setTimeout(tick, 250);
  };
  setStatus('兼容画面共享中 · 低帧率回退', 'warn');
  tick();
}

function stopCompatShare({ silent = false } = {}) {
  if (!S.compatSharing) return;
  S.compatSharing = false;
  clearTimeout(S.compatTimer);
  S.compatTimer = null;
  S.compatStream?.stop();
  S.compatStream = null;
  S.compatStreaming = false;
  stopNativeScreenStream();
  S.compatEncodedFps = 0;
  clearInterval(S.compatStatusTimer);
  S.compatStatusTimer = null;
  stopNativeSystemAudio();
  S.compatAudio?.stop();
  S.compatAudio = null;
  S.signaling?.relay({ kind: 'sharing', on: false });
  S.signaling?.relay({ kind: 'compatMode', on: false });
  S.peer?.sendData({ type: 'sharing', on: false });
  if (S.localScreen) {
    stopTracks(S.localScreen);
    S.localScreen = null;
  }
  if (S.localMic) {
    stopTracks(S.localMic);
    S.localMic = null;
  }
  hideLocalPreview();
  S.compatVideo = null;
  S.compatCanvas = null;
  S.compatSending = false;
  S.sharing = false;
  if (!silent) {
    setStatus('已停止兼容模式', 'dim');
    syncControls();
  }
}

async function toggleCompatShare() {
  if (S.compatSharing) return stopCompatShare();
  await startCompatShare({ native: false, forceJpeg: true });
}

async function reapplyVideoParams() {
  if (!S.sharing || !S.peer) return;
  const cfg = RESOLUTIONS[S.resolution];
  await applyVideoParams(S.peer.videoSender, {
    width: cfg.width,
    height: cfg.height,
    fps: S.fps,
    maxBitrate: cfg.maxBitrate,
  });
  setStatus('共享中 · ' + cfg.label + ' @ ' + S.fps + 'fps', 'ok');
}

// ══════════════════════════ 音频 ══════════════════════════

/**
 * 惰性创建混合器并挂到发送端。
 * 用的是混合后的一条轨道，所以只挂一次，之后开关只调增益，不再动连接结构。
 */
async function ensureMixer() {
  if (S.mixer) {
    await S.mixer.resume();
    return S.mixer;
  }
  S.mixer = createAudioMixer();
  await S.mixer.resume();
  // replaceTrack 而非重新协商 —— 音频轨重连会让回声消除器重新训练，产生回声窗口
  await S.peer.setAudioTrack(S.mixer.track);
  return S.mixer;
}

async function toggleMic() {
  if (S.remoteCompat || (S.signaling?.isPolling
      && S.peer?.pc?.connectionState !== 'connected')) {
    if (!S.micOn) {
      try {
        if (!S.localMic) S.localMic = await captureMic();
        ensureCompatAudioSender().attachMic(S.localMic.getAudioTracks()[0]);
        S.micOn = true;
      } catch (err) {
        setStatus('麦克风采集失败：' + err.message, 'bad');
        return;
      }
    } else {
      S.compatAudio?.detachMic();
      S.micOn = false;
    }
    S.signaling?.relay({ kind: 'mic', on: S.micOn });
    syncControls();
    return;
  }

  if (!S.micOn) {
    if (!S.localMic) {
      try {
        S.localMic = await captureMic();
      } catch (err) {
        setStatus('麦克风采集失败：' + err.message, 'bad');
        return;
      }
    }
    try {
      const mixer = await ensureMixer();
      mixer.attachMic(S.localMic.getAudioTracks()[0]);
      mixer.setMicOn(true);
    } catch (err) {
      setStatus('音频通道未就绪：' + err.message, 'bad');
      return;
    }
    S.micOn = true;
  } else {
    // 调增益而不是停轨道：即时生效、零往返，且保持 AEC 持续收敛
    S.mixer?.setMicOn(false);
    S.micOn = false;
  }

  S.peer?.sendData({ type: 'mic', on: S.micOn });
  syncControls();
}

/**
 * 系统声音 —— 电脑内部正在播放的声音（视频、音乐、会议语音）。
 *
 * 和麦克风是两回事：麦克风采的是"话筒听到的"。两个开关完全独立。
 *
 * 采集时机的讲究：系统声音是跟着屏幕采集流一起返回的，
 * 所以没在共享屏幕时只能先记为偏好，等开始共享时再一并采集。
 */
async function toggleSystemAudio() {
  S.systemAudioOn = !S.systemAudioOn;

  if (S.compatSharing) {
    const track = S.localScreen?.getAudioTracks()[0];
    if (S.systemAudioOn) {
      let nativeStarted = false;
      try {
        await startNativeSystemAudio();
        nativeStarted = true;
      } catch {
        if (track) {
          S.compatAudio?.attachSystem(track);
        } else {
          S.systemAudioOn = false;
          setStatus('系统声音启动失败，请确认扬声器正在播放声音', 'warn');
        }
      }
      if (!nativeStarted && !track) {
        S.systemAudioOn = false;
        setStatus('系统声音启动失败', 'warn');
      }
    } else {
      stopNativeSystemAudio();
      S.compatAudio?.detachSystem();
    }
    S.signaling?.relay({ kind: 'systemAudio', on: S.systemAudioOn });
    syncControls();
    return;
  }

  if (S.systemAudioOn) {
    if (!S.sharing) {
      // 记成偏好，开始共享时会带上
      setStatus('已开启系统声音 —— 开始共享屏幕后会一并采集', 'dim');
      syncControls();
      return;
    }

    const sysTrack = S.localScreen?.getAudioTracks()[0];
    if (!sysTrack) {
      setStatus('这次共享没拿到系统声音。请在共享弹窗里勾选「分享系统音频」，'
        + '并选择共享【整个屏幕】—— 共享单个窗口通常拿不到声音', 'warn');
      syncControls();
      return;
    }

    try {
      const mixer = await ensureMixer();
      mixer.attachSystem(sysTrack);
      mixer.setSystemOn(true);
    } catch (err) {
      setStatus('音频通道未就绪：' + err.message, 'bad');
      return;
    }
  } else {
    S.mixer?.setSystemOn(false);
  }

  S.peer?.sendData({ type: 'systemAudio', on: S.systemAudioOn });
  syncControls();
}

/** 纯本地操作，不影响对方，也不需要任何网络往返。 */
function toggleSpeaker() {
  S.speakerOn = !S.speakerOn;
  $('remoteVideo').muted = !S.speakerOn;
  compatAudioPlayer.setEnabled(S.speakerOn);
  syncControls();
}

// ══════════════════════════ 初始化 ══════════════════════════

const statsPanel = createStatsPanel({
  getPc: () => S.peer?.pc ?? null,
  el: $('statsBody'),
});

function initUI() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations()
      .then((registrations) => Promise.all(registrations.map((item) => item.unregister())))
      .catch(() => {});
  }
  if ('caches' in window) {
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .catch(() => {});
  }

  const installBtn = $('btnInstall');
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    installBtn.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    installBtn.hidden = true;
  });
  installBtn.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      await deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      installBtn.hidden = true;
      return;
    }
    $('lobbyMsg').textContent =
      '当前浏览器请使用菜单里的“安装应用”或“添加到主屏幕”';
    $('lobbyMsg').hidden = false;
  });
  if (!window.matchMedia('(display-mode: standalone)').matches
      && /Android|iPhone|iPad/i.test(navigator.userAgent)) {
    installBtn.hidden = false;
  }

  // 分辨率下拉
  const resSel = $('resolution');
  for (const [key, cfg] of Object.entries(RESOLUTIONS)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = cfg.label;
    resSel.appendChild(opt);
  }
  resSel.value = S.resolution;
  resSel.addEventListener('change', () => {
    S.resolution = resSel.value;
    reapplyVideoParams();
  });

  // 帧率下拉
  const fpsSel = $('fps');
  for (const v of [60, 30]) {
    const opt = document.createElement('option');
    opt.value = String(v);
    opt.textContent = v + ' fps';
    fpsSel.appendChild(opt);
  }
  fpsSel.value = String(S.fps);
  fpsSel.addEventListener('change', () => {
    S.fps = Number(fpsSel.value);
    reapplyVideoParams();
  });

  const modeSel = $('shareMode');
  S.shareMode = 'hd';
  localStorage.setItem('screenShareMode', S.shareMode);
  modeSel.value = S.shareMode;
  modeSel.addEventListener('change', () => {
    S.shareMode = modeSel.value;
    localStorage.setItem('screenShareMode', S.shareMode);
    syncControls();
  });

  $('btnCreate').addEventListener('click', createRoom);
  $('btnJoin').addEventListener('click', joinRoom);
  $('joinCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
  $('joinCode').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });

  $('btnShare').addEventListener('click', () => {
    const secureCaptureUrl = getSecureCaptureUrl();
    if (secureCaptureUrl) {
      location.href = secureCaptureUrl;
      return;
    }
    toggleShare();
  });
  $('btnCompat').addEventListener('click', toggleCompatShare);
  $('btnMic').addEventListener('click', toggleMic);
  $('btnSystemAudio').addEventListener('click', toggleSystemAudio);
  $('btnSpeaker').addEventListener('click', toggleSpeaker);
  $('btnFullscreen').addEventListener('click', () => {
    const el = $('videoWrap');
    if (document.fullscreenElement) document.exitFullscreen();
    else el.requestFullscreen?.().catch(() => {});
  });
  $('btnLeave').addEventListener('click', () => {
    S.signaling?.bye();
    teardownPeer();
    S.signaling?.close();
  });

  $('btnToggleStats').addEventListener('click', () => {
    const body = $('statsBody');
    const hidden = body.hidden;
    body.hidden = !hidden;
    $('btnToggleStats').textContent = hidden ? '收起统计' : '展开统计';
  });

  showRoom();
  syncControls();
  claimLiveTab();
  window.addEventListener('storage', (event) => {
    if (event.key !== LIVE_OWNER_KEY || event.newValue === S.tabId) return;
    clearTimeout(S.liveReconnectTimer);
    S.liveReconnectTimer = null;
    S.liveTakeoverPending = false;
    teardownPeer({ keepRoom: true });
    S.signaling?.bye();
    S.signaling?.close();
    setStatus('共享已切换到新页面，请关闭此旧标签页', 'warn');
  });
  void connectLiveHost();

  if (getSecureCaptureUrl()) {
    $('diagMsg').textContent =
      '屏幕采集必须通过安全页面。点击“打开安全采集页面”自动切换，浏览器会重新启用屏幕采集。';
    $('diagMsg').hidden = false;
  } else if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
    $('diagMsg').textContent =
      '本设备无法共享屏幕（移动端浏览器不提供屏幕采集 API）。' +
      '你仍然可以观看对方屏幕并参与语音。';
    $('diagMsg').hidden = false;
  }
}

initSignaling();
initUI();

// 测试钩子：e2e 测试需要读到模块内部状态。生产环境无害，只是暴露了只读引用。
window.__screenShare = {
  state: S,
  stats: () => statsPanel.latest,
  start: () => statsPanel.start(),
};
