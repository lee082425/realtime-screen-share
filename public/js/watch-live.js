import { createSignaling } from './signaling.js?v=46';
import { createPeer } from './peer.js?v=46';

const video = document.getElementById('watchVideo');
const stateText = document.getElementById('state');
const fpsText = document.getElementById('fps');
const fullscreen = document.getElementById('fullscreen');
const configText = document.getElementById('configText');
const waiting = document.getElementById('waiting');
const controls = document.getElementById('controls');
const btnPhoneMic = document.getElementById('btnPhoneMic');
const btnPhoneSpeaker = document.getElementById('btnPhoneSpeaker');
const btnRemoteMic = document.getElementById('btnRemoteMic');
const remoteAudio = document.getElementById('remoteAudio');

let signaling = null;
let peer = null;
let joined = false;
let closed = false;
let videoStarted = false;
let phoneMicOn = false;
let localMic = null;
let speakerOn = true;
let remoteMicOn = false;
let controlsTimer = null;
let frames = 0;
let framesWindowStart = performance.now();
const signalQueue = [];
const diagnostics = [];

function record(type, data = {}) {
  diagnostics.push({
    at: Date.now(),
    type,
    ...data,
  });
  if (diagnostics.length > 80) diagnostics.splice(0, diagnostics.length - 80);
  fetch('/api/live/diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'phone', items: diagnostics }),
    cache: 'no-store',
  }).catch(() => {});
}

function setState(text, cls = '') {
  if (!stateText) return;
  stateText.textContent = text;
  stateText.dataset.state = cls;
}

function updateFps(now) {
  if (!fpsText) return;
  const elapsed = now - framesWindowStart;
  if (elapsed < 1000) return;
  const fps = frames * 1000 / elapsed;
  fpsText.textContent = `${fps.toFixed(1)} fps`;
  frames = 0;
  framesWindowStart = now;
}

function onVideoFrame(now) {
  frames++;
  updateFps(now);
  video.requestVideoFrameCallback(onVideoFrame);
}

function refreshControls() {
  btnPhoneMic?.classList.toggle('active', phoneMicOn);
  btnPhoneMic?.classList.toggle('unavailable', !navigator.mediaDevices?.getUserMedia);
  btnPhoneMic?.setAttribute('aria-pressed', String(phoneMicOn));
  btnPhoneSpeaker?.classList.toggle('active', speakerOn);
  btnPhoneSpeaker?.setAttribute('aria-pressed', String(speakerOn));
  btnRemoteMic?.classList.toggle('active', remoteMicOn);
}

function revealControls() {
  controls?.classList.add('visible');
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => controls?.classList.remove('visible'), 2600);
}

function playRemoteAudio() {
  if (!remoteAudio || !speakerOn) return;
  remoteAudio.volume = 1;
  remoteAudio.muted = false;
  return remoteAudio.play()
    .then(() => {
      btnPhoneSpeaker?.classList.remove('needs-audio');
      refreshControls();
    })
    .catch(() => {
      speakerOn = false;
      remoteAudio.muted = true;
      btnPhoneSpeaker?.classList.add('needs-audio');
      refreshControls();
      revealControls();
    });
}

function showVideo(stream) {
  document.body.classList.add('live');
  if (waiting) waiting.hidden = true;
  video.hidden = false;
  if (video.srcObject !== stream) video.srcObject = stream;
  video.play().catch(() => {});
  if (!videoStarted) {
    videoStarted = true;
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onVideoFrame);
  }
  revealControls();
}

async function togglePhoneMic() {
  revealControls();
  if (!peer || peer.pc.connectionState !== 'connected') return;
  if (!navigator.mediaDevices?.getUserMedia) {
    if (waiting) {
      waiting.textContent = '手机麦克风需要打开 HTTPS 地址';
      waiting.hidden = false;
    }
    return;
  }

  if (!phoneMicOn) {
    try {
      localMic = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      await peer.setAudioTrack(localMic.getAudioTracks()[0]);
      phoneMicOn = true;
      peer.sendData({ type: 'mic', on: true });
      playRemoteAudio();
    } catch {
      localMic?.getTracks().forEach((track) => track.stop());
      localMic = null;
      phoneMicOn = false;
    }
  } else {
    await peer.setAudioTrack(null).catch(() => {});
    localMic?.getTracks().forEach((track) => track.stop());
    localMic = null;
    phoneMicOn = false;
    peer.sendData({ type: 'mic', on: false });
  }
  refreshControls();
}

function togglePhoneSpeaker() {
  revealControls();
  speakerOn = !speakerOn;
  if (remoteAudio) remoteAudio.muted = !speakerOn;
  if (speakerOn) playRemoteAudio();
  refreshControls();
}

async function unlockAudio() {
  speakerOn = true;
  if (remoteAudio) remoteAudio.muted = false;
  await playRemoteAudio();
  refreshControls();
}

async function startPeer() {
  if (peer) return;
  let iceServers = [];
  try {
    iceServers = (await fetch('/api/ice', { cache: 'no-store' }).then((r) => r.json())).iceServers ?? [];
  } catch {
    iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  record('ice-servers', {
    servers: iceServers.map((item) => ({
      urls: [].concat(item.urls),
      hasCredential: !!item.username,
    })),
  });

  peer = await createPeer({
    iceServers,
    iceTransportPolicy: location.hostname.endsWith('.ts.net') ? 'relay' : 'all',
    polite: true,
    initiator: false,
    signal: (payload) => signaling.signal(payload),
    onIceCandidateError: (error) => record('ice-candidate-error', error),
    onLocalCandidate: (candidate) => record('local-candidate', {
      candidate: candidate.candidate,
      type: candidate.type,
      protocol: candidate.protocol,
    }),
    onTrack: (track, stream) => {
      record('track', { kind: track.kind, muted: track.muted });
      if (track.kind === 'audio') {
        if (remoteAudio) {
          remoteAudio.srcObject = new MediaStream([track]);
          remoteAudio.muted = !speakerOn;
          playRemoteAudio();
        }
        return;
      }
      showVideo(stream);
      const acknowledge = () => peer?.sendData({ type: 'videoAck' });
      if (!track.muted) setTimeout(acknowledge, 300);
      track.onunmute = () => setTimeout(acknowledge, 250);
    },
    onStateChange: ({ connectionState }) => {
      record('peer-state', {
        connectionState,
        iceConnectionState: peer?.pc.iceConnectionState,
        iceGatheringState: peer?.pc.iceGatheringState,
      });
      if (connectionState === 'connected') {
        setState('已连接', 'ok');
        const width = video.videoWidth;
        const height = video.videoHeight;
        if (configText) configText.textContent = width && height ? `${width}×${height}` : '1080p';
        refreshControls();
      } else if (connectionState === 'failed') {
        setState('连接失败', 'bad');
        if (waiting) {
          waiting.textContent = '连接失败，正在重试';
          waiting.hidden = false;
        }
        peer.pc.getStats().then((stats) => {
          const items = [...stats.values()];
          const pair = items.find((item) => item.type === 'candidate-pair' && item.state === 'succeeded');
          record('ice-failed-stats', {
            pair: pair
              ? {
                  state: pair.state,
                  bytesSent: pair.bytesSent,
                  bytesReceived: pair.bytesReceived,
                }
              : null,
          });
        }).catch(() => {});
        setTimeout(() => location.reload(), 2500);
      }
    },
    onDataMessage: (message) => {
      if (message.type === 'mic') {
        remoteMicOn = !!message.on;
        refreshControls();
      }
    },
  });

  for (const payload of signalQueue.splice(0)) {
    await peer.handleSignal(payload);
  }
  refreshControls();
}

async function connectViewer() {
  if (closed) return;
  try {
    await signaling.connect();
    await signaling.joinLiveViewer();
  } catch {
    setState('等待电脑');
    if (!joined) setTimeout(connectViewer, 1500);
  }
}

signaling = createSignaling({
  onJoined() {
    joined = true;
    record('joined-room');
    setState('连接中');
    void startPeer();
  },
  onPeerLeft() {
    document.body.classList.remove('live');
    joined = false;
    phoneMicOn = false;
    localMic?.getTracks().forEach((track) => track.stop());
    localMic = null;
    peer?.close();
    peer = null;
    video.srcObject = null;
    video.hidden = true;
    if (waiting) waiting.hidden = false;
    setTimeout(() => location.reload(), 1200);
  },
  onSignal(payload) {
    if (peer) peer.handleSignal(payload);
    else signalQueue.push(payload);
  },
  onError() {
    if (!joined) setState('等待电脑');
  },
  onClose() {
    record('signaling-closed');
    setState('连接中断，正在恢复');
    setTimeout(() => location.reload(), 800);
  },
});

fullscreen?.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
});
btnPhoneMic?.addEventListener('click', togglePhoneMic);
btnPhoneSpeaker?.addEventListener('click', togglePhoneSpeaker);
video.addEventListener('click', () => {
  revealControls();
  void unlockAudio();
});
document.addEventListener('pointerdown', () => {
  if (!speakerOn && remoteAudio?.srcObject) void unlockAudio();
}, { capture: true });

if (waiting) waiting.hidden = false;
record('boot', {
  secure: isSecureContext,
  protocol: location.protocol,
  host: location.host,
  userAgent: navigator.userAgent,
  hasPeerConnection: typeof RTCPeerConnection === 'function',
  hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function',
});
setState('连接中');
refreshControls();
revealControls();
void connectViewer();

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

window.__watch = {
  video,
  get peer() { return peer; },
  get joined() { return joined; },
  get signaling() { return signaling; },
  get phoneMicOn() { return phoneMicOn; },
  get remoteMicOn() { return remoteMicOn; },
};
