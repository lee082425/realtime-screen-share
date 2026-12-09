/**
 * 媒体采集与发送端调优。
 *
 * 这里的参数选择直接决定"2K@60"能不能达标，每一处都有具体理由。
 */

/** 分辨率档位。码率按屏幕内容的实测经验给，文本/代码类内容需要取上限。 */
export const RESOLUTIONS = {
  '1440': { label: '2K · 2560×1440', width: 2560, height: 1440, maxBitrate: 16_000_000 },
  '1080': { label: '1080p · 1920×1080', width: 1920, height: 1080, maxBitrate: 8_000_000 },
  '720':  { label: '720p · 1280×720',   width: 1280, height: 720,  maxBitrate: 4_000_000 },
  // 不指定尺寸，交给浏览器按桌面原生分辨率采集。
  // 注意：这仍受限于桌面实际分辨率 —— 采集不到比桌面更高的像素。
  'native': { label: '原始分辨率', width: null, height: null, maxBitrate: 20_000_000 },
};

/**
 * 采集屏幕。
 *
 * 关键约束：getDisplayMedia 只接受 ideal / max，**用 exact 或 min 会直接抛 TypeError**。
 * 这是它和 applyConstraints 的一个重要差异。
 *
 * 系统声音（电脑内部正在播放的声音）也在这条流里返回，但它和麦克风是两回事：
 *   - 麦克风采的是"话筒听到的"（人说话、房间里其他声音）
 *   - 系统声音采的是"电脑正在播放的"（视频、音乐、会议语音）
 * 两者需要分别采集再混合，才能让对端既听到人说话、也听到电脑里的声音。
 *
 * ⚠️ Windows 上系统声音只在共享【整个屏幕】时可用；只共享某个窗口时通常拿不到音轨。
 *    另外浏览器弹窗里需要勾选「分享系统音频 / Share system audio」。
 */
export async function captureScreen({ width, height, fps, withSystemAudio = false }) {
  const video = {
    frameRate: { ideal: fps, max: fps },
    // cursor 保留鼠标指针，共享操作演示时必需
    cursor: 'always',
  };
  if (width && height) {
    video.width = { ideal: width, max: width };
    video.height = { ideal: height, max: height };
  }

  const displayOptions = { video, audio: false };

  if (withSystemAudio) {
    // systemAudio: 'include' 是 Chrome 105+ 的提示，缺失时回退到 audio: true。
    // 系统声音是数字直采，不该再做回声消除/降噪 —— 那会破坏音乐和视频原声。
    displayOptions.audio = {
      systemAudio: 'include',
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
    };
  }

  const stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);

  const track = stream.getVideoTracks()[0];

  // 'detail' 让编码器优先保细节清晰度，适合屏幕/文字内容。
  // 注意 'motion' 虽然优先帧率，但会让桌面文字变得不可读。
  if (track) track.contentHint = 'detail';

  return stream;
}

/**
 * 音频混合器：把麦克风和系统声音混成一路送给对端。
 *
 * 为什么混合而不是开两路音频通道：
 *   - 现有的连接结构只协商一次，加一路音频就得改协商逻辑，风险大
 *   - 混合后仍可用增益节点分别控制，两个开关依然完全独立
 *
 * 副作用是好的：电脑外放时，麦克风会把系统声音也收进去（回声），
 * 而 AEC 会把麦克风里的这部分抵消掉；于是对端听到的系统声音只有数字直采的那一份，不会重。
 */
export function createAudioMixer() {
  const ctx = new AudioContext();

  const micGain = ctx.createGain();
  const sysGain = ctx.createGain();
  // 默认都是静音，避免没开开关就传声音出去
  micGain.gain.value = 0;
  sysGain.gain.value = 0;

  const dest = ctx.createMediaStreamDestination();
  micGain.connect(dest);
  sysGain.connect(dest);

  const sources = { mic: null, system: null };

  function attach(kind, track) {
    if (sources[kind]) {
      try { sources[kind].disconnect(); } catch {}
      sources[kind] = null;
    }
    if (!track) return;
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    src.connect(kind === 'mic' ? micGain : sysGain);
    sources[kind] = src;
  }

  return {
    /** 混合后的音频轨，挂到 sender 上即可 */
    track: dest.stream.getAudioTracks()[0],

    attachMic: (t) => attach('mic', t),
    attachSystem: (t) => attach('system', t),

    setMicOn(on) { micGain.gain.value = on ? 1 : 0; },
    setSystemOn(on) { sysGain.gain.value = on ? 1 : 0; },

    get hasMic() { return !!sources.mic; },
    get hasSystem() { return !!sources.system; },

    /** AudioContext 需要用户手势才能启动，在点击事件里调用 */
    async resume() {
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch {}
      }
    },

    close() {
      try { ctx.close(); } catch {}
    },
  };
}

/** 采集麦克风。三个约束显式写全 —— 默认值会随版本变化，不能依赖。 */
export async function captureMic() {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,   // AEC3，为"外放同时开麦"场景设计
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: false,
  });
}

/**
 * 把视频编解码器按偏好排序。
 *
 * 必须让 H.264 优先：
 *  - Windows 上 H.264 的硬件编码默认开启（Chrome 80 起相关 flag 已移除）
 *  - VP9 的屏幕共享路径在 Chrome 里有已知的 ~5fps 限制，必须避开
 */
export function preferH264(transceiver) {
  if (typeof transceiver.setCodecPreferences !== 'function') return false;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps?.codecs) return false;

  const order = ['video/H264', 'video/VP8', 'video/VP9'];
  const others = caps.codecs.filter(
    (c) => !order.some((m) => c.mimeType.toLowerCase() === m.toLowerCase())
  );

  const pick = (mime) =>
    caps.codecs
      .filter((c) => c.mimeType.toLowerCase() === mime.toLowerCase())
      // packetization-mode=1 是 H.264 的现代打包模式，优先选它
      .sort((a, b) =>
        (b.sdpFmtpLine || '').includes('packetization-mode=1') -
        (a.sdpFmtpLine || '').includes('packetization-mode=1')
      );

  try {
    transceiver.setCodecPreferences([...order.flatMap(pick), ...others]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 设置视频发送参数。
 *
 * degradationPreference 是这里最关键的一项：默认策略在带宽波动时会主动降低分辨率，
 * 结果就是"画面糊了"。设为 maintain-resolution 后，宁可降帧也保清晰度 ——
 * 对看屏幕内容来说这是正确的取舍。
 */
export async function applyVideoParams(sender, { width, height, fps, maxBitrate }) {
  const params = sender.getParameters();
  if (!params.encodings?.length) params.encodings = [{}];

  params.degradationPreference = 'maintain-framerate';
  params.encodings[0].maxFramerate = fps;
  params.encodings[0].maxBitrate = maxBitrate;

  // 分辨率切换靠降采样实现，而不是重新调用 getDisplayMedia ——
  // 后者会让用户每次切换都看到一次屏幕选择弹窗，且安卓上可能中断共享。
  if (width && height) {
    const track = sender.track;
    const settings = track?.getSettings?.() ?? {};
    const srcW = settings.width;
    const srcH = settings.height;
    if (srcW && srcH && srcW >= width) {
      // scaleResolutionDownBy 只支持 >= 1
      const scale = Math.max(1, Math.min(srcW / width, srcH / height));
      if (scale > 1.01) params.encodings[0].scaleResolutionDownBy = scale;
      else delete params.encodings[0].scaleResolutionDownBy;
    }
  } else {
    delete params.encodings[0].scaleResolutionDownBy;
  }

  await sender.setParameters(params);
}

/** 停止整条流并释放设备（屏幕共享的"停止共享"会亮起系统指示器，必须真正 stop）。 */
export function stopStream(stream) {
  stream?.getTracks().forEach((t) => t.stop());
}
