import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_TTL_MS = 12 * 3600 * 1000;
const CLIENT_TTL_MS = 90 * 1000;
const MEDIA_RELAY_KINDS = new Set(['audio', 'frame', 'streamChunk']);
const LIVE_ROOM_CODE = 'LIVE60';

function makeRoomCode(rooms) {
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('Could not create a unique room code');
}

export function createPollRoomHub() {
  const rooms = new Map();
  const clients = new Map();
  const diagnostics = new Map();
  let jsonResponse = null;

  function prune() {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (now - room.createdAt > ROOM_TTL_MS) {
        for (const client of room.clients) clients.delete(client.id);
        rooms.delete(code);
      }
    }
    for (const [id, client] of clients) {
      if (now - client.lastSeen > CLIENT_TTL_MS) {
        leave(client);
        clients.delete(id);
      }
    }
  }

  const sweeper = setInterval(prune, 30 * 1000);
  sweeper.unref?.();

  function isMediaMessage(message) {
    return message.type === 'relay' && MEDIA_RELAY_KINDS.has(message.payload?.kind);
  }

  function deliver(client, message) {
    if (!client) return;
    client.lastSeen = Date.now();
    if (client.pending) {
      const { res, timer } = client.pending;
      client.pending = null;
      clearTimeout(timer);
      if (!res.writableEnded) return jsonResponse(res, { messages: [message] });
    }
    if (!isMediaMessage(message)) {
      const firstMedia = client.queue.findIndex(isMediaMessage);
      if (firstMedia >= 0) client.queue.splice(firstMedia, 0, message);
      else client.queue.push(message);
    } else {
      client.queue.push(message);
    }
    if (client.queue.length > 64) {
      const mediaIndex = client.queue.findIndex(isMediaMessage);
      client.queue.splice(mediaIndex >= 0 ? mediaIndex : 0, 1);
    }
  }

  function peersOf(client) {
    const room = rooms.get(client?.code);
    return room ? room.clients.filter((item) => item.id !== client.id) : [];
  }

  function leave(client, notify = true) {
    if (!client) return;
    const room = rooms.get(client.code);
    if (!room) return;
    room.clients = room.clients.filter((item) => item.id !== client.id);
    if (notify) {
      for (const peer of room.clients) deliver(peer, { type: 'peer-left' });
    }
    if (!room.clients.length) rooms.delete(client.code);
  }

  function createClient(code) {
    const client = {
      id: crypto.randomUUID(),
      code,
      queue: [],
      pending: null,
      lastSeen: Date.now(),
    };
    clients.set(client.id, client);
    return client;
  }

  function joinLiveHost({ takeover = false } = {}) {
    let room = rooms.get(LIVE_ROOM_CODE);
    if (!room) {
      room = { code: LIVE_ROOM_CODE, clients: [], createdAt: Date.now() };
      rooms.set(LIVE_ROOM_CODE, room);
    }

    const currentHost = room.clients[0];
    if (currentHost
        && !takeover
        && Date.now() - currentHost.lastSeen < 20 * 1000) {
      return null;
    }

    for (const oldClient of room.clients) {
      clients.delete(oldClient.id);
      if (oldClient.pending) {
        clearTimeout(oldClient.pending.timer);
        jsonResponse(oldClient.pending.res, {
          messages: [{ type: 'error', message: 'The computer reconnected' }],
        });
        oldClient.pending = null;
      }
    }

    room.createdAt = Date.now();
    room.clients = [];
    const client = createClient(LIVE_ROOM_CODE);
    room.clients.push(client);
    return client;
  }

  function joinLiveViewer() {
    const room = rooms.get(LIVE_ROOM_CODE);
    if (!room || !room.clients.length) return null;

    for (const oldGuest of room.clients.slice(1)) {
      clients.delete(oldGuest.id);
      if (oldGuest.pending) {
        clearTimeout(oldGuest.pending.timer);
        jsonResponse(oldGuest.pending.res, {
          messages: [{ type: 'error', message: 'This viewer was replaced by a new device' }],
        });
        oldGuest.pending = null;
      }
    }

    room.clients = [room.clients[0]];
    const client = createClient(LIVE_ROOM_CODE);
    room.clients.push(client);
    deliver(room.clients[0], { type: 'peer-joined' });
    return client;
  }

  async function handle(req, res, url, sendJson, readJson) {
    jsonResponse = sendJson;
    if (url.pathname === '/api/live/diagnostics' && req.method === 'POST') {
      const body = await readJson(req);
      const role = String(body.role || 'unknown').slice(0, 20);
      const items = Array.isArray(body.items) ? body.items.slice(-80) : [];
      diagnostics.set(role, {
        receivedAt: Date.now(),
        items,
      });
      console.log('[live-diagnostics]', role, JSON.stringify(items.slice(-8)));
      return sendJson(res, { ok: true });
    }

    if (url.pathname === '/api/live/status' && req.method === 'GET') {
      return sendJson(res, {
        rooms: [...rooms.values()].map((room) => ({
          code: room.code,
          createdAt: room.createdAt,
          clients: room.clients.map((client, index) => ({
            role: index === 0 ? 'host' : 'viewer',
            lastSeenAgoMs: Date.now() - client.lastSeen,
            polling: !!client.pending,
            queued: client.queue.length,
          })),
        })),
        diagnostics: Object.fromEntries(diagnostics),
      });
    }

    if (url.pathname === '/api/live/host' && req.method === 'POST') {
      const client = joinLiveHost({
        takeover: url.searchParams.get('takeover') === '1',
      });
      if (!client) {
        return sendJson(res, {
          error: 'Another computer tab is already connected',
        }, 409);
      }
      return sendJson(res, { clientId: client.id, code: LIVE_ROOM_CODE });
    }

    if (url.pathname === '/api/live/viewer' && req.method === 'POST') {
      const client = joinLiveViewer();
      if (!client) return sendJson(res, { error: 'Computer is not online' }, 404);
      return sendJson(res, { clientId: client.id, code: LIVE_ROOM_CODE, initiator: false });
    }

    if (url.pathname === '/api/room/create' && req.method === 'POST') {
      const code = makeRoomCode(rooms);
      const room = { code, clients: [], createdAt: Date.now() };
      rooms.set(code, room);
      const client = createClient(code);
      room.clients.push(client);
      return sendJson(res, { clientId: client.id, code });
    }

    if (url.pathname === '/api/room/join' && req.method === 'POST') {
      const body = await readJson(req);
      const code = String(body.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendJson(res, { error: 'Room not found or expired' }, 404);
      if (room.clients.length >= 2) {
        const host = room.clients[0];
        for (const oldGuest of room.clients.slice(1)) {
          clients.delete(oldGuest.id);
          if (oldGuest.pending) {
            clearTimeout(oldGuest.pending.timer);
            jsonResponse(oldGuest.pending.res, {
              messages: [{ type: 'error', message: 'This room was replaced by a new device' }],
            });
            oldGuest.pending = null;
          }
        }
        room.clients = [host];
        deliver(host, { type: 'peer-left' });
      }
      const client = createClient(code);
      room.clients.push(client);
      const host = room.clients.find((item) => item.id !== client.id);
      deliver(host, { type: 'peer-joined' });
      return sendJson(res, { clientId: client.id, code, initiator: true });
    }

    if (url.pathname === '/api/room/send' && req.method === 'POST') {
      const body = await readJson(req);
      const client = clients.get(body.clientId);
      if (!client) return sendJson(res, { error: 'Client not found' }, 404);
      const peers = peersOf(client);
      if (!peers.length) return sendJson(res, { error: 'Peer not connected' }, 409);
      for (const peer of peers) {
        deliver(peer, { type: body.channel || 'signal', payload: body.payload });
      }
      return sendJson(res, { ok: true });
    }

    if (url.pathname === '/api/room/poll' && req.method === 'GET') {
      const client = clients.get(url.searchParams.get('clientId'));
      if (!client) return sendJson(res, { error: 'Client not found' }, 404);
      client.lastSeen = Date.now();
      if (client.queue.length) {
        return sendJson(res, { messages: client.queue.splice(0) });
      }
      if (client.pending) {
        return sendJson(res, { messages: [] });
      }
      const timer = setTimeout(() => {
        if (!client.pending) return;
        client.pending = null;
        sendJson(res, { messages: [] });
      }, 8000);
      client.pending = { res, timer };
      req.on('close', () => {
        if (client.pending?.res === res) {
          clearTimeout(timer);
          client.pending = null;
        }
      });
      return;
    }

    if (url.pathname === '/api/room/bye' && req.method === 'POST') {
      const body = await readJson(req);
      const client = clients.get(body.clientId);
      leave(client);
      clients.delete(body.clientId);
      return sendJson(res, { ok: true });
    }

    return sendJson(res, { error: 'Not found' }, 404);
  }

  return {
    handle,
    stats() {
      return [...rooms.values()].map((room) => ({
        code: room.code,
        createdAt: room.createdAt,
        clients: room.clients.map((client) => ({
          lastSeen: client.lastSeen,
          queued: client.queue.length,
          polling: !!client.pending,
        })),
      }));
    },
  };
}
