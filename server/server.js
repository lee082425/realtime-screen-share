import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

import { ensureCert, keyPath, certPath, lanIPv4Detailed } from './make-cert.js';
import { createRoomRegistry } from './rooms.js';
import { createPollRoomHub } from './poll-rooms.js';
import { createSystemAudioHub } from './system-audio.js';
import { createScreenStreamHub } from './screen-stream.js';
import { iceConfig, iceSummary, LOCAL_STUN_PORT } from './ice-config.js';
import { startStunServer } from './stun.js';
import { startLocalTurn } from './local-turn.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 8443);
const TURN_ENV_FILE = path.join(__dirname, '..', 'tools', 'turn.env');

if (fs.existsSync(TURN_ENV_FILE)) {
  for (const line of fs.readFileSync(TURN_ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].trim();
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** 解析请求路径到 public 下的真实文件，并挡住路径穿越。 */
function resolveStatic(pathname) {
  // /diag -> /diag.html，/ -> /index.html
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  if (!path.extname(rel)) rel += '.html';

  const abs = path.resolve(PUBLIC_DIR, '.' + rel);
  // 关键：确保解析结果仍在 public 目录内，否则 ../../ 能读到任意文件
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) return null;
  return abs;
}

async function main() {
  const { created } = await ensureCert({});
  if (created) console.log('[cert] 已生成新的自签证书（已覆盖当前全部 IP）');

  // 自建 STUN：虚拟组网下让两端拿到彼此的真实虚拟 IP（浏览器对 host 候选做 mDNS 混淆，
  // 屏幕采集授权又不解除它 —— 没有这个，跨网连接会卡在 ICE 失败）
  startStunServer({ port: LOCAL_STUN_PORT, log: console.log });
  startLocalTurn();

  const httpsOptions = {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };

  const pollRooms = createPollRoomHub();
  const systemAudio = createSystemAudioHub();
  const screenStream = createScreenStreamHub();
  const server = https.createServer(httpsOptions, async (req, res) => {
    const url = new URL(req.url, 'https://localhost');

    if (url.pathname.startsWith('/api/screen-stream/')) {
      try {
        return await screenStream.handle(req, res, url, sendJson);
      } catch (error) {
        return sendJson(res, { error: error.message }, 500);
      }
    }

    if (url.pathname.startsWith('/api/system-audio/')) {
      try {
        return await systemAudio.handle(req, res, url, sendJson);
      } catch (error) {
        return sendJson(res, { error: error.message }, 500);
      }
    }

    if (url.pathname.startsWith('/api/room/') || url.pathname.startsWith('/api/live/')) {
      try {
        return await pollRooms.handle(req, res, url, sendJson, readJson);
      } catch (error) {
        return sendJson(res, { error: error.message }, 400);
      }
    }

    if (url.pathname === '/api/ice') {
      try {
        return sendJson(res, await iceConfig());
      } catch (error) {
        console.error('[ice]', error.message);
        return sendJson(res, { error: error.message }, 503);
      }
    }
    if (url.pathname === '/api/ice-summary') return sendJson(res, iceSummary());

    const file = resolveStatic(url.pathname);
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }

    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // 当前阶段禁用缓存，避免设备继续运行旧版页面脚本
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  });

  // ---- 信令 ----
  const wss = new WebSocketServer({ server });
  const rooms = createRoomRegistry();

  wss.on('connection', (ws, req) => {
    const wsPath = new URL(req.url, 'https://localhost').pathname;
    if (wsPath === '/media') {
      return screenStream.subscribe(ws);
    }
    if (wsPath === '/media-jpeg') {
      return screenStream.subscribeJpeg(ws);
    }
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: 'error', message: '消息格式错误' });
      }

      switch (msg.type) {
        case 'create': {
          const code = rooms.create(ws);
          return send(ws, { type: 'created', code });
        }

        case 'join': {
          const code = String(msg.code || '').trim().toUpperCase();
          const result = rooms.join(code, ws);
          if (!result.ok) return send(ws, { type: 'error', message: result.reason });
          // 双向通知：新房客知道可以开始了，老住户知道对端到位
          send(ws, { type: 'joined', code, initiator: true });
          return send(result.peer, { type: 'peer-joined' });
        }

        case 'signal': {
          // 信令层不解析 offer/answer/ICE 的内容，原样转发。
          // 这样将来加新的信令类型不用改服务端。
          const peer = rooms.peerOf(ws);
          if (!peer) return send(ws, { type: 'error', message: '对端尚未连接' });
          return send(peer, { type: 'signal', payload: msg.payload });
        }

        case 'relay': {
          const peer = rooms.peerOf(ws);
          if (!peer) return send(ws, { type: 'error', message: 'Peer not connected' });
          return send(peer, { type: 'relay', payload: msg.payload });
        }

        case 'bye': {
          const peer = rooms.peerOf(ws);
          if (peer) send(peer, { type: 'peer-left' });
          return;
        }

        default:
          return send(ws, { type: 'error', message: `未知消息类型: ${msg.type}` });
      }
    });

    ws.on('close', () => {
      const peer = rooms.leave(ws);
      if (peer) send(peer, { type: 'peer-left' });
    });

    ws.on('error', (err) => console.error('[ws] 连接错误:', err.message));
  });

  // 心跳：断网/休眠的对端不会发 close 事件，靠 ping 探活
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));

  server.listen(PORT, '0.0.0.0', () => {
    console.log('');
    console.log('  屏幕共享服务已启动');
    console.log('  ───────────────────────────────────────────');
    console.log('  本机:      https://localhost:' + PORT);
    for (const { iface, ip } of lanIPv4Detailed()) {
      // 虚拟网卡的地址要能一眼认出来 —— 手机跨网时用的是它
      const virtual = /zerotier|tailscale|tap|tun/i.test(iface);
      console.log(`  ${virtual ? '虚拟网:' : '局域网:'}    https://${ip}:${PORT}`
        + (virtual ? `   ← 手机用这个（${iface}）` : ''));
    }
    console.log('  设备自检:  https://localhost:' + PORT + '/diag');
    console.log(`  STUN:      udp ${LOCAL_STUN_PORT}（自建，供跨网时交换真实地址用）`);
    console.log('');
    console.log('  首次访问会有证书警告 —— 点"高级"->"继续前往"即可。');
    console.log('  这是自签证书的正常现象，不影响加密。');
    console.log('');
  });
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
