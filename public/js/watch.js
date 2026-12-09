import { createCompatStreamPlayer } from './compat-stream.js?v=37';

const video = document.getElementById('watchVideo');
const canvas = document.getElementById('watchCanvas');
const waiting = document.getElementById('waiting');
const stateText = document.getElementById('state');
const fpsText = document.getElementById('fps');
const fullscreen = document.getElementById('fullscreen');
const resolutionSelect = document.getElementById('resolution');
const fpsSelect = document.getElementById('fpsSelect');
const applyConfig = document.getElementById('applyConfig');
const configText = document.getElementById('configText');
const defaultMime = 'video/mp4;codecs=avc1.42402A';
const query = new URLSearchParams(location.search);
const requestedProfile = query.get('profile') || localStorage.getItem('watchProfile');
const requestedFps = query.get('fps') || localStorage.getItem('watchFps');
if (['480', '720', '1080', '1440'].includes(requestedProfile)) {
  resolutionSelect.value = requestedProfile;
}
if (['60', '90', '120'].includes(requestedFps)) {
  fpsSelect.value = requestedFps;
}
const player = createCompatStreamPlayer(video, {
  onError: () => startJpegFallback('当前浏览器无法播放 H.264，已切换兼容画面'),
});

let streamMime = defaultMime;
let streamReady = false;
let videoStarted = false;
let fallbackStarted = false;
let fallbackTimer = null;
let videoFrames = 0;
let fallbackFrames = 0;
let totalVideoFrames = 0;
let totalFallbackFrames = 0;
let fpsWindowStart = performance.now();
let fallbackBusy = false;
let eventSource = null;
let polling = false;
let jpegPolling = false;
let nativeSocket = null;
let playbackMode = 'connecting';

function setState(text, cls = '') {
  stateText.textContent = text;
  stateText.style.color = cls === 'ok' ? 'var(--ok)' : cls === 'warn' ? 'var(--warn)' : cls === 'bad' ? 'var(--bad)' : 'var(--dim)';
}

function showWaiting(show) {
  waiting.hidden = !show;
}

function updateFps(count) {
  const now = performance.now();
  const elapsed = now - fpsWindowStart;
  if (elapsed < 1000) return;
  const fps = count * 1000 / elapsed;
  fpsText.textContent = `${fps.toFixed(1)} fps`;
  fpsText.style.color = fps >= 55 ? 'var(--ok)' : fps >= 45 ? 'var(--warn)' : 'var(--bad)';
  videoFrames = 0;
  fallbackFrames = 0;
  fpsWindowStart = now;
}

function onVideoFrame() {
  videoFrames++;
  totalVideoFrames++;
  updateFps(videoFrames);
  video.requestVideoFrameCallback(onVideoFrame);
}

function startVideo(mime) {
  if (videoStarted) return;
  streamMime = mime || streamMime || defaultMime;
  try {
    player.start(streamMime);
    videoStarted = true;
    video.hidden = false;
    canvas.hidden = true;
    showWaiting(false);
    setState('已连接电脑画面', 'ok');
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onVideoFrame);
  } catch (error) {
    startJpegFallback(`播放器启动失败：${error.message}`);
  }
}

function stopVideo() {
  videoStarted = false;
  player.stop();
  video.hidden = true;
}

function handleState(state) {
  if (!state) return;
  streamReady = !!state.ready;
  if (state.mime) streamMime = state.mime;
  if (state.profile && !resolutionSelect.matches(':focus')) {
    resolutionSelect.value = state.profile;
  }
  if (state.fps && !fpsSelect.matches(':focus')) {
    fpsSelect.value = String(state.fps);
  }
  if (state.width && state.height && state.fps) {
    const label = resolutionSelect.options[resolutionSelect.selectedIndex]?.textContent || '';
    configText.textContent = `${label} · ${state.fps}fps`;
  }
  if (streamReady) {
    setState(state.width && state.height
      ? `画面已连接 · ${state.width}×${state.height} @ ${state.fps}fps`
      : '画面已连接');
    scheduleJpegCheck();
  } else {
    stopVideo();
    fallbackStarted = false;
    jpegPolling = false;
    canvas.hidden = true;
    showWaiting(true);
    setState('等待电脑开始共享');
  }
}

function scheduleJpegCheck() {
  clearTimeout(fallbackTimer);
  if (!streamReady || fallbackStarted) return;
  fallbackTimer = setTimeout(() => {
    if (video.videoWidth && video.currentTime > 0.1) return;
    startJpegFallback('H.264 画面未启动，已切换 60fps 兼容画面');
  }, 12000);
}

function drawJpegFrame(frame) {
  if (fallbackBusy || !frame?.data) return;
  fallbackBusy = true;
  const image = new Image();
  image.onload = () => {
    if (canvas.width !== image.naturalWidth || canvas.height !== image.naturalHeight) {
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
    }
    canvas.getContext('2d', { alpha: false }).drawImage(image, 0, 0);
    canvas.hidden = false;
    waiting.hidden = true;
    fallbackFrames++;
    totalFallbackFrames++;
    updateFps(fallbackFrames);
    fallbackBusy = false;
  };
  image.onerror = () => { fallbackBusy = false; };
  image.src = `data:image/jpeg;base64,${frame.data}`;
}

async function pollJpeg() {
  if (jpegPolling) return;
  jpegPolling = true;
  let cursor = -1;
  try {
    await fetch('/api/screen-stream/jpeg/start', { method: 'POST', cache: 'no-store' });
  } catch {}
  while (jpegPolling && streamReady) {
    try {
      const suffix = cursor < 0 ? '' : `?cursor=${cursor}`;
      const result = await fetch(`/api/screen-stream/jpeg/pull${suffix}`, {
        cache: 'no-store',
      }).then((response) => response.json());
      for (const frame of result.chunks || []) drawJpegFrame(frame);
      cursor = Number(result.cursor || cursor);
    } catch {
      setState('兼容画面重连中…', 'warn');
    }
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
}

function startJpegFallback(message) {
  if (fallbackStarted || !streamReady) return;
  fallbackStarted = true;
  clearTimeout(fallbackTimer);
  stopVideo();
  setState(`${message} · 目标 60fps`, 'warn');
  void pollJpeg();
}

async function pollH264() {
  if (polling) return;
  polling = true;
  let cursor = -1;
  while (polling) {
    try {
      const suffix = cursor < 0 ? '' : `?cursor=${cursor}`;
      const result = await fetch(`/api/screen-stream/pull${suffix}`, {
        cache: 'no-store',
      }).then((response) => response.json());
      handleState(result);
      for (const chunk of result.chunks || []) {
        if (!streamReady) continue;
        if (!videoStarted) startVideo(result.mime || streamMime);
        player.push(chunk.data);
      }
      cursor = Number(result.cursor || cursor);
      if (!streamReady) await new Promise((resolve) => setTimeout(resolve, 500));
    } catch {
      setState('画面通道重连中…', 'warn');
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}

function startPolling() {
  if (polling) return;
  playbackMode = 'polling';
  try { nativeSocket?.close(); } catch {}
  nativeSocket = null;
  try { eventSource?.close(); } catch {}
  eventSource = null;
  setState('正在连接电脑画面…');
  void pollH264();
}

function connect() {
  playbackMode = 'websocket';
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/media`);
  socket.binaryType = 'arraybuffer';
  nativeSocket = socket;
  let received = false;
  const fallbackTimer = setTimeout(() => {
    if (socket.readyState !== WebSocket.OPEN) startPolling();
  }, 4000);
  socket.onopen = () => {
    clearTimeout(fallbackTimer);
    fetch('/api/screen-stream/status', { cache: 'no-store' })
      .then((response) => response.json())
      .then(handleState)
      .catch(() => {});
  };
  socket.onmessage = (event) => {
    received = true;
    if (!streamReady) {
      streamReady = true;
      scheduleJpegCheck();
    }
    if (!videoStarted) startVideo(streamMime);
    if (event.data instanceof ArrayBuffer) player.pushBytes(event.data);
  };
  socket.onerror = () => {
    clearTimeout(fallbackTimer);
    playbackMode = 'polling';
    startPolling();
  };
  socket.onclose = () => {
    clearTimeout(fallbackTimer);
    if (nativeSocket === socket) nativeSocket = null;
    if (!received) {
      playbackMode = 'polling';
      startPolling();
    } else if (streamReady) {
      playbackMode = 'reconnecting';
      setTimeout(() => {
        if (!nativeSocket && !polling) connect();
      }, 1200);
    }
  };
}

async function applyStreamConfig() {
  const profile = resolutionSelect.value;
  const fps = fpsSelect.value;
  localStorage.setItem('watchProfile', profile);
  localStorage.setItem('watchFps', fps);
  configText.textContent = `${resolutionSelect.options[resolutionSelect.selectedIndex].textContent} · ${fps}fps`;
  setState('正在切换视频参数…', 'warn');
  stopVideo();
  fallbackStarted = false;
  jpegPolling = false;
  canvas.hidden = true;
  try {
    const response = await fetch(
      `/api/screen-stream/config?profile=${encodeURIComponent(profile)}&fps=${encodeURIComponent(fps)}`,
      { method: 'POST', cache: 'no-store' }
    );
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
    handleState(result);
    if (result.ready && nativeSocket?.readyState !== WebSocket.OPEN) connect();
  } catch (error) {
    setState(`参数切换失败：${error.message}`, 'bad');
  }
}

fullscreen.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
});
applyConfig.addEventListener('click', applyStreamConfig);
resolutionSelect.addEventListener('change', applyStreamConfig);
fpsSelect.addEventListener('change', applyStreamConfig);

showWaiting(true);
void applyStreamConfig().then(connect);

window.__watch = {
  video,
  canvas,
  player,
  get polling() { return polling; },
  get fallbackStarted() { return fallbackStarted; },
  get fallbackFrames() { return fallbackFrames; },
  get totalVideoFrames() { return totalVideoFrames; },
  get totalFallbackFrames() { return totalFallbackFrames; },
  get playbackMode() { return playbackMode; },
};
