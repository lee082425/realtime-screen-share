const TARGET_RATE = 24000;
const CHUNK_SECONDS = 0.5;

function encodeBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function pcm16Base64(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
  }
  return encodeBase64(bytes);
}

function downsample(samples, sourceRate, targetRate) {
  if (sourceRate === targetRate) return samples;
  const ratio = sourceRate / targetRate;
  const length = Math.floor(samples.length / ratio);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, samples.length - 1);
    const mix = position - left;
    output[i] = samples[left] * (1 - mix) + samples[right] * mix;
  }
  return output;
}

export function createCompatAudioSender({ onChunk }) {
  let context = null;
  let processor = null;
  let sink = null;
  let chunkSamples = 0;
  const sources = { mic: null, system: null };
  const tracks = { mic: null, system: null };
  let queue = [];
  let queued = 0;

  function ensureGraph() {
    if (context) return;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    context = new AudioContextClass();
    processor = context.createScriptProcessor(4096, 2, 2);
    processor.onaudioprocess = (event) => {
      if (!sources.mic && !sources.system) return;
      const input = event.inputBuffer;
      const mono = new Float32Array(input.length);
      for (let channel = 0; channel < input.numberOfChannels; channel++) {
        const data = input.getChannelData(channel);
        for (let i = 0; i < data.length; i++) mono[i] += data[i] / input.numberOfChannels;
      }
      queue.push(mono);
      queued += mono.length;
      if (queued >= chunkSamples) flush();
    };
    sink = context.createGain();
    sink.gain.value = 0;
    processor.connect(sink);
    sink.connect(context.destination);
    chunkSamples = Math.max(4096, Math.round(context.sampleRate * CHUNK_SECONDS));
  }

  function flush() {
    if (!queued || !context) return;
    const merged = new Float32Array(queued);
    let offset = 0;
    for (const part of queue) {
      merged.set(part, offset);
      offset += part.length;
    }
    queue = [];
    queued = 0;
    const downsampled = downsample(merged, context.sampleRate, TARGET_RATE);
    onChunk?.({
      kind: 'audio',
      sampleRate: TARGET_RATE,
      data: pcm16Base64(downsampled),
      sentAt: Date.now(),
    });
  }

  function attach(kind, track) {
    ensureGraph();
    detach(kind);
    if (!track || track.readyState === 'ended') return false;
    const source = context.createMediaStreamSource(new MediaStream([track]));
    source.connect(processor);
    sources[kind] = source;
    tracks[kind] = track;
    context.resume().catch(() => {});
    return true;
  }

  function detach(kind) {
    if (sources[kind]) {
      try { sources[kind].disconnect(); } catch {}
    }
    sources[kind] = null;
    tracks[kind] = null;
  }

  function stop() {
    detach('mic');
    detach('system');
    try { processor?.disconnect(); } catch {}
    try { sink?.disconnect(); } catch {}
    context?.close().catch(() => {});
    context = null;
    processor = null;
    sink = null;
    queue = [];
    queued = 0;
  }

  return {
    attachMic: (track) => attach('mic', track),
    attachSystem: (track) => attach('system', track),
    detachMic: () => detach('mic'),
    detachSystem: () => detach('system'),
    resume: () => context?.resume().catch(() => {}),
    stop,
  };
}

export function createCompatAudioPlayer() {
  let context = null;
  const nextStarts = new Map();
  let enabled = true;
  let received = 0;

  function ensureContext() {
    if (context) return;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    context = new AudioContextClass();
    document.addEventListener('pointerdown', resume, { passive: true });
  }

  function resume() {
    ensureContext();
    context.resume().catch(() => {});
  }

  function play(payload) {
    ensureContext();
    resume();
    if (!enabled || !payload?.data) return;
    const binary = atob(payload.data);
    const sampleCount = Math.floor(binary.length / 2);
    if (!sampleCount) return;

    const buffer = context.createBuffer(1, sampleCount, payload.sampleRate || TARGET_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      const low = binary.charCodeAt(i * 2);
      const high = binary.charCodeAt(i * 2 + 1);
      let value = (high << 8) | low;
      if (value & 0x8000) value -= 0x10000;
      channel[i] = value / 0x8000;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const now = context.currentTime;
    const key = payload.source || 'default';
    let startAt = nextStarts.get(key) || 0;
    if (startAt < now + 0.05 || startAt > now + 0.8) startAt = now + 0.05;
    source.start(startAt);
    nextStarts.set(key, startAt + buffer.duration);
    received++;
  }

  function setEnabled(value) {
    enabled = !!value;
    if (enabled) resume();
    else nextStarts.clear();
  }

  return {
    play,
    resume,
    setEnabled,
    get received() { return received; },
  };
}
