import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, '..');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const PROFILES = {
  '480': { width: 480, height: 270, bitrate60: '1M', bitrate120: '2M' },
  '720': { width: 1280, height: 720, bitrate60: '4M', bitrate120: '8M' },
  '1080': { width: 1920, height: 1080, bitrate60: '8M', bitrate120: '16M' },
  '1440': { width: 2560, height: 1440, bitrate60: '16M', bitrate120: '24M' },
};
let streamConfig = {
  width: Number(process.env.SCREEN_WIDTH || 480),
  height: Number(process.env.SCREEN_HEIGHT || 270),
  fps: Number(process.env.SCREEN_FPS || 60),
  bitrate: process.env.SCREEN_BITRATE || '1M',
  profile: '480',
};

function mimeForConfig() {
  if (streamConfig.fps >= 120) return 'video/mp4;codecs=avc1.640034';
  if (streamConfig.width > 1920) return 'video/mp4;codecs=avc1.640033';
  if (streamConfig.width >= 1920 || streamConfig.fps > 60) {
    return 'video/mp4;codecs=avc1.42402A';
  }
  return 'video/mp4;codecs=avc1.424029';
}

function resolveConfig({ profile, fps } = {}) {
  const nextProfileKey = PROFILES[profile] ? profile : (streamConfig.profile || '480');
  const nextProfile = PROFILES[nextProfileKey] || PROFILES['480'];
  const nextFps = [60, 90, 120].includes(Number(fps)) ? Number(fps) : streamConfig.fps;
  return {
    profile: nextProfileKey,
    fps: nextFps,
    width: nextProfile.width,
    height: nextProfile.height,
    bitrate: nextFps >= 120 ? nextProfile.bitrate120 : nextProfile.bitrate60,
  };
}

function readBox(buffer) {
  if (buffer.length < 8) return null;
  let size = buffer.readUInt32BE(0);
  const type = buffer.toString('ascii', 4, 8);
  let header = 8;
  if (size === 1) {
    if (buffer.length < 16) return null;
    size = Number(buffer.readBigUInt64BE(8));
    header = 16;
  } else if (size === 0) {
    size = buffer.length;
  }
  if (size < header || buffer.length < size) return null;
  return { type, size, bytes: buffer.subarray(0, size) };
}

export function createScreenStreamHub() {
  let child = null;
  let jpegChild = null;
  let buffer = Buffer.alloc(0);
  let jpegBuffer = Buffer.alloc(0);
  let jpegSequence = 0;
  let jpegFrames = [];
  let initChunk = null;
  let initParts = [];
  let sequence = 0;
  let chunks = [];
  let ready = false;
  let startPromise = null;
  let startResolve = null;
  let startReject = null;
  let stopping = false;
  let pendingMoof = null;
  const watchers = new Set();
  const jpegWatchers = new Set();
  const sseClients = new Set();
  const jpegSseClients = new Set();
  const sseHeartbeat = setInterval(() => {
    for (const clients of [sseClients, jpegSseClients]) {
      for (const res of clients) {
        if (res.writableEnded || res.destroyed) clients.delete(res);
        else res.write(': keepalive\n\n');
      }
    }
  }, 15000);
  sseHeartbeat.unref?.();

  function streamState() {
    return {
      ready,
      mime: mimeForConfig(),
      fps: streamConfig.fps,
      width: streamConfig.width,
      height: streamConfig.height,
      bitrate: streamConfig.bitrate,
      profile: streamConfig.profile,
      sequence,
    };
  }

  function sendSse(res, event, data) {
    if (res.writableEnded || res.destroyed) return false;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  }

  function broadcastSse(clients, event, data) {
    for (const res of clients) {
      if (!sendSse(res, event, data)) clients.delete(res);
    }
  }

  function addCluster(bytes) {
    sequence++;
    const chunk = { seq: sequence, data: bytes.toString('base64') };
    chunks.push(chunk);
    if (chunks.length > 30) chunks = chunks.slice(-30);
    if (!ready) {
      ready = true;
      broadcastSse(sseClients, 'state', streamState());
      startResolve?.(streamState());
      startResolve = null;
      startReject = null;
    }
    for (const watcher of watchers) {
      if (watcher.readyState === 1) watcher.send(bytes, { binary: true });
    }
    broadcastSse(sseClients, 'chunk', chunk);
  }

  function consume() {
    while (buffer.length >= 8) {
      const box = readBox(buffer);
      if (!box) return;
      buffer = buffer.subarray(box.size);

      if (box.type === 'moof') {
        pendingMoof = box.bytes;
        continue;
      }
      if (box.type === 'mdat') {
        addCluster(pendingMoof ? Buffer.concat([pendingMoof, box.bytes]) : box.bytes);
        pendingMoof = null;
        continue;
      }
      if (!ready) {
        initParts.push(box.bytes);
        initChunk = {
          seq: 0,
          data: Buffer.concat(initParts).toString('base64'),
        };
      }
    }
  }

  function consumeJpeg() {
    while (jpegBuffer.length >= 4) {
      const start = jpegBuffer.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        jpegBuffer = Buffer.alloc(0);
        return;
      }
      if (start > 0) jpegBuffer = jpegBuffer.subarray(start);
      const end = jpegBuffer.indexOf(Buffer.from([0xff, 0xd9]), 2);
      if (end < 0) return;
      const frame = jpegBuffer.subarray(0, end + 2);
      jpegBuffer = jpegBuffer.subarray(end + 2);
      jpegSequence++;
      const saved = { seq: jpegSequence, data: frame.toString('base64') };
      jpegFrames.push(saved);
      if (jpegFrames.length > 20) jpegFrames = jpegFrames.slice(-20);
      for (const watcher of jpegWatchers) {
        if (watcher.readyState === 1) watcher.send(frame, { binary: true });
      }
      broadcastSse(jpegSseClients, 'frame', saved);
    }
  }

  function startJpeg() {
    if (jpegChild) return;
    const jpegWidth = Math.min(streamConfig.width, 1280);
    const jpegHeight = Math.round(jpegWidth * streamConfig.height / streamConfig.width);
    const jpegFps = Math.min(streamConfig.fps, 60);
    jpegChild = spawn(FFMPEG, [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'gdigrab',
      '-framerate', String(jpegFps),
      '-i', 'desktop',
      '-vf', `scale=${jpegWidth}:${jpegHeight}:flags=fast_bilinear,fps=${jpegFps}`,
      '-c:v', 'mjpeg',
      '-q:v', '10',
      '-f', 'image2pipe',
      'pipe:1',
    ], {
      cwd: PROJECT_DIR,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    jpegChild.stdout.on('data', (data) => {
      jpegBuffer = Buffer.concat([jpegBuffer, data]);
      consumeJpeg();
    });
    jpegChild.stderr.on('data', (data) => {
      console.error('[screen-jpeg]', data.toString().trim());
    });
    jpegChild.on('exit', () => {
      jpegChild = null;
    });
  }

  function stop() {
    stopping = true;
    if (child) {
      try { child.kill(); } catch {}
      child = null;
    }
    if (jpegChild) {
      try { jpegChild.kill(); } catch {}
      jpegChild = null;
    }
    buffer = Buffer.alloc(0);
    jpegBuffer = Buffer.alloc(0);
    jpegSequence = 0;
    jpegFrames = [];
    initChunk = null;
    initParts = [];
    pendingMoof = null;
    chunks = [];
    sequence = 0;
    ready = false;
    startPromise = null;
    startResolve = null;
    startReject = null;
    stopping = false;
    broadcastSse(sseClients, 'state', streamState());
    for (const res of jpegSseClients) sendSse(res, 'state', { active: false });
  }

  function start() {
    if (ready) return Promise.resolve(streamState());
    if (startPromise) return startPromise;
    stop();

    startPromise = new Promise((resolve, reject) => {
      startResolve = resolve;
      startReject = reject;
      const timer = setTimeout(() => {
        if (ready) return;
        stop();
        reject(new Error('Screen encoder did not produce a playable segment'));
      }, 10000);

      child = spawn(FFMPEG, [
        '-hide_banner',
        '-loglevel', 'error',
        '-probesize', '32M',
        '-f', 'gdigrab',
        '-framerate', String(streamConfig.fps),
        '-i', 'desktop',
        '-vf', `scale=${streamConfig.width}:${streamConfig.height}:flags=fast_bilinear,fps=${streamConfig.fps},format=yuv420p`,
        '-c:v', 'h264_amf',
        '-usage', 'ultralowlatency',
        '-quality', 'speed',
        '-rc', 'cbr',
        '-b:v', streamConfig.bitrate,
        '-maxrate', streamConfig.bitrate,
        '-bufsize', streamConfig.bitrate,
        '-g', String(streamConfig.fps * 2),
        '-keyint_min', String(streamConfig.fps),
        '-bf', '0',
        '-profile:v', streamConfig.fps > 60 || streamConfig.width > 1920 ? 'high' : 'constrained_baseline',
        '-level', streamConfig.fps >= 120
          ? '5.2'
          : (streamConfig.width > 1920
            ? '5.1'
            : (streamConfig.width >= 1920 || streamConfig.fps > 60 ? '4.2' : '4.1')),
        '-f', 'mp4',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-frag_duration', '200000',
        'pipe:1',
      ], {
        cwd: PROJECT_DIR,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const spawnedChild = child;

      child.stdout.on('data', (data) => {
        buffer = Buffer.concat([buffer, data]);
        consume();
        if (ready) clearTimeout(timer);
      });
      child.stderr.on('data', (data) => {
        console.error('[screen-stream]', data.toString().trim());
      });
      child.on('exit', (code) => {
        if (child !== spawnedChild) return;
        clearTimeout(timer);
        if (!ready && !stopping) {
          startReject?.(new Error(`Screen encoder exited with code ${code}`));
        }
        child = null;
        ready = false;
        startPromise = null;
        startResolve = null;
        startReject = null;
        broadcastSse(sseClients, 'state', streamState());
      });
    });

    return startPromise;
  }

  async function handle(req, res, url, sendJson) {
    if (url.pathname === '/api/screen-stream/start' && req.method === 'POST') {
      try {
        return sendJson(res, { ok: true, ...(await start()) });
      } catch (error) {
        return sendJson(res, { error: error.message }, 503);
      }
    }

    if (url.pathname === '/api/screen-stream/config' && req.method === 'POST') {
      const next = resolveConfig({
        profile: url.searchParams.get('profile'),
        fps: url.searchParams.get('fps'),
      });
      const wasActive = ready || !!startPromise;
      stop();
      streamConfig = next;
      if (wasActive) {
        try {
          await start();
        } catch (error) {
          return sendJson(res, { error: error.message, ...streamState() }, 503);
        }
      }
      return sendJson(res, { ok: true, ...streamState() });
    }

    if (url.pathname === '/api/screen-stream/stop' && req.method === 'POST') {
      stop();
      return sendJson(res, { ok: true });
    }

    if (url.pathname === '/api/screen-stream/status' && req.method === 'GET') {
      return sendJson(res, streamState());
    }

    if (url.pathname === '/api/screen-stream/sse' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      sendSse(res, 'state', streamState());
      if (initChunk) sendSse(res, 'chunk', initChunk);
      for (const chunk of chunks.slice(-2)) sendSse(res, 'chunk', chunk);
      return;
    }

    if (url.pathname === '/api/screen-stream/pull' && req.method === 'GET') {
      const cursorParam = url.searchParams.get('cursor');
      const since = cursorParam === null ? sequence : Number(cursorParam);
      const result = cursorParam === null
        ? [initChunk, chunks.at(-1)].filter(Boolean)
        : chunks.filter((chunk) => chunk.seq > since);
      return sendJson(res, {
        cursor: sequence,
        ready,
        mime: mimeForConfig(),
        chunks: result,
      });
    }

    if (url.pathname === '/api/screen-stream/jpeg/start' && req.method === 'POST') {
      startJpeg();
      return sendJson(res, { ok: true, mime: 'image/jpeg', fps: streamConfig.fps });
    }

    if (url.pathname === '/api/screen-stream/jpeg/sse' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      jpegSseClients.add(res);
      req.on('close', () => jpegSseClients.delete(res));
      sendSse(res, 'state', { active: !!jpegChild, fps: streamConfig.fps });
      const latest = jpegFrames.at(-1);
      if (latest) sendSse(res, 'frame', latest);
      return;
    }

    if (url.pathname === '/api/screen-stream/jpeg/pull' && req.method === 'GET') {
      const cursorParam = url.searchParams.get('cursor');
      const since = cursorParam === null ? jpegSequence : Number(cursorParam);
      const result = cursorParam === null
        ? (jpegFrames.at(-1) ? [jpegFrames.at(-1)] : [])
        : jpegFrames.filter((frame) => frame.seq > since);
      return sendJson(res, {
        cursor: jpegSequence,
        active: !!jpegChild,
        chunks: result,
      });
    }

    return sendJson(res, { error: 'Not found' }, 404);
  }

  function subscribe(ws) {
    watchers.add(ws);
    ws.on('close', () => watchers.delete(ws));
    ws.on('error', () => watchers.delete(ws));
    if (initChunk) ws.send(Buffer.from(initChunk.data, 'base64'), { binary: true });
    for (const chunk of chunks) {
      ws.send(Buffer.from(chunk.data, 'base64'), { binary: true });
    }
  }

  function subscribeJpeg(ws) {
    jpegWatchers.add(ws);
    ws.on('close', () => jpegWatchers.delete(ws));
    ws.on('error', () => jpegWatchers.delete(ws));
    startJpeg();
    const latest = jpegFrames.at(-1);
    if (latest) ws.send(Buffer.from(latest.data, 'base64'), { binary: true });
  }

  return { handle, stop, subscribe, subscribeJpeg };
}
