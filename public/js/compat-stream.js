function blobToBase64(blob) {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  });
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const STREAM_MIMES = [
  'video/webm;codecs=vp8',
  'video/webm;codecs=vp9',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1.64001f',
];

export function getCompatStreamMimes() {
  if (typeof MediaRecorder !== 'function' || typeof MediaSource !== 'function') return [];
  return STREAM_MIMES.filter((mime) =>
    MediaRecorder.isTypeSupported(mime) && MediaSource.isTypeSupported(mime));
}

export function canUseCompatStream() {
  return getCompatStreamMimes().length > 0;
}

export function createCompatStreamSender({ onChunk, onError }) {
  let recorder = null;
  let measuredFps = 0;
  let pending = Promise.resolve();

  async function start(stream, { fps = 60, mimes = STREAM_MIMES } = {}) {
    if (!canUseCompatStream()) throw new Error('MSE/MediaRecorder is unavailable');
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) throw new Error('No screen video track');
    await videoTrack.applyConstraints({
      width: { ideal: 1280, max: 1280 },
      height: { ideal: 720, max: 720 },
      frameRate: { ideal: fps, max: fps },
    }).catch(() => {});
    const settings = videoTrack.getSettings();
    measuredFps = settings.frameRate || fps;
    const mime = mimes.find((item) =>
      MediaRecorder.isTypeSupported(item) && MediaSource.isTypeSupported(item));
    if (!mime) throw new Error('No mutually supported media format');
    onChunk({
      kind: 'streamStart',
      mime,
      fps: measuredFps,
      width: settings.width || 1280,
      height: settings.height || 720,
    });

    recorder = new MediaRecorder(new MediaStream([videoTrack]), {
      mimeType: mime,
      videoBitsPerSecond: 6_500_000,
    });
    recorder.ondataavailable = (event) => {
      if (!event.data?.size) return;
      pending = pending.then(async () => {
        onChunk({
          kind: 'streamChunk',
          mime,
          data: await blobToBase64(event.data),
        });
      }).catch((error) => onError?.(error));
    };
    recorder.onerror = (event) => onError?.(event.error || new Error('MediaRecorder failed'));
    recorder.start(250);
  }

  function stop() {
    try { recorder?.stop(); } catch {}
    recorder = null;
    measuredFps = 0;
    pending = Promise.resolve();
  }

  return { start, stop, get fps() { return measuredFps; } };
}

export function createCompatStreamPlayer(video, { onError } = {}) {
  let mediaSource = null;
  let sourceBuffer = null;
  let objectUrl = null;
  let mime = '';
  let queue = [];
  let started = false;
  let playbackStarted = false;
  let error = null;
  let lastMediaTime = 0;
  let lastProgressAt = Date.now();
  let watchdog = null;

  function liveEdge() {
    try {
      return sourceBuffer?.buffered.length
        ? sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1)
        : 0;
    } catch {
      return 0;
    }
  }

  function chaseLiveEdge(force = false) {
    try {
      const edge = liveEdge();
      if (!started || edge <= 0) return;
      const stalled = Math.abs(video.currentTime - lastMediaTime) < 0.01
        && Date.now() - lastProgressAt > 3000;
      const lag = edge - video.currentTime;
      // 正常播放时不要反复跳过视频数据。旧逻辑每积累 3 秒就强制 seek，
      // 在部分 H.264 分片流上会落在非关键帧附近，表现为时间在走但画面冻结。
      if (force || lag > 12 || (stalled && lag > 2)) {
        const target = Math.max(0, edge - 1.2);
        if (Math.abs(video.currentTime - target) > 0.05) {
          try { video.currentTime = target; } catch {}
        }
        if (video.paused) video.play().catch(() => {});
        lastProgressAt = Date.now();
      }
      lastMediaTime = video.currentTime;
    } catch {}
  }

  function appendNext() {
    if (!sourceBuffer || sourceBuffer.updating || !queue.length) return;
    try {
      sourceBuffer.appendBuffer(queue.shift());
    } catch (err) {
      error = err;
      onError?.(err);
    }
  }

  function start(nextMime) {
    stop();
    mime = nextMime || 'video/webm;codecs=vp8';
    if (!MediaSource.isTypeSupported(mime)) throw new Error(`Unsupported stream: ${mime}`);
    mediaSource = new MediaSource();
    objectUrl = URL.createObjectURL(mediaSource);
    video.src = objectUrl;
    video.hidden = false;
    mediaSource.addEventListener('sourceopen', () => {
      try {
        sourceBuffer = mediaSource.addSourceBuffer(mime);
        sourceBuffer.addEventListener('error', () => {
          const nextError = new Error('MediaSource append failed');
          error = nextError;
          onError?.(nextError);
        });
        sourceBuffer.addEventListener('updateend', () => {
          appendNext();
          const edge = liveEdge();
          if (!playbackStarted && edge > 0.8) {
            playbackStarted = true;
            video.play().catch(() => {});
          }
          chaseLiveEdge(false);
          trim();
        });
        appendNext();
      } catch (err) {
        error = err;
        onError?.(err);
      }
    }, { once: true });
    started = true;
    lastMediaTime = 0;
    lastProgressAt = Date.now();
    clearInterval(watchdog);
    watchdog = setInterval(() => chaseLiveEdge(), 1500);
  }

  function trim() {
    if (!sourceBuffer || sourceBuffer.updating || !sourceBuffer.buffered.length) return;
    const edge = liveEdge();
    if (edge - video.currentTime < 12) return;
    try { sourceBuffer.remove(0, Math.max(0, video.currentTime - 2)); } catch {}
  }

  function push(data) {
    if (!started || !data) return;
    queue.push(base64ToBytes(data));
    if (queue.length > 120) queue = queue.slice(-60);
    appendNext();
  }

  function pushBytes(bytes) {
    if (!started || !bytes) return;
    queue.push(new Uint8Array(bytes));
    if (queue.length > 120) queue = queue.slice(-60);
    appendNext();
  }

  function stop() {
    started = false;
    playbackStarted = false;
    clearInterval(watchdog);
    watchdog = null;
    queue = [];
    sourceBuffer = null;
    if (mediaSource?.readyState === 'open') {
      try { mediaSource.endOfStream(); } catch {}
    }
    mediaSource = null;
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.hidden = true;
  }

  return {
    start,
    push,
    pushBytes,
    stop,
    get error() { return error; },
    get queueLength() { return queue.length; },
    get bufferedEnd() {
      return sourceBuffer?.buffered.length
        ? sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1)
        : 0;
    },
  };
}
