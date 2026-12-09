export function createSignaling(handlers = {}) {
  const {
    onCreated, onJoined, onPeerJoined, onPeerLeft,
    onSignal, onRelay, onError, onClose,
  } = handlers;

  let ws = null;
  let usingPoll = false;
  let pollClientId = null;
  let pollClosed = false;
  let pollAbort = null;
  let pollStarted = false;
  let outbound = Promise.resolve();
  let controlOutbound = Promise.resolve();

  function dispatch(message) {
    switch (message.type) {
      case 'created': onCreated?.(message.code); break;
      case 'joined': onJoined?.(message.code, message.initiator); break;
      case 'peer-joined': onPeerJoined?.(); break;
      case 'peer-left': onPeerLeft?.(); break;
      case 'signal': onSignal?.(message.payload); break;
      case 'relay': onRelay?.(message.payload); break;
      case 'error': onError?.(message.message); break;
    }
  }

  function waitForSocket(socket) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { socket.close(); } catch {}
        reject(new Error('WebSocket timeout'));
      }, 2500);

      socket.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('WebSocket unavailable'));
      };
      socket.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('WebSocket unavailable'));
        } else if (ws === socket && !usingPoll) {
          onClose?.();
        }
      };
      socket.onmessage = (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        dispatch(message);
      };
    });
  }

  async function connect() {
    if (usingPoll || ws?.readyState === WebSocket.OPEN) return;
    const host = location.hostname;
    const forcePoll = location.search.includes('poll=1')
      || host === 'localhost'
      || host === '127.0.0.1'
      || /^10\./.test(host)
      || /^192\.168\./.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      || /(tunnelmole\.net|loca\.lt|serveousercontent\.com|lhr\.life)$/.test(host);
    if (forcePoll) {
      usingPoll = true;
      return;
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/ws`);
    ws = socket;
    try {
      await waitForSocket(socket);
    } catch {
      usingPoll = true;
      ws = null;
      try { socket.close(); } catch {}
    }
  }

  async function post(path, body) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  function sendWs(object) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(object));
    return true;
  }

  function pollSend(channel, payload) {
    if (!pollClientId) return Promise.resolve(false);
    const isMedia = channel === 'relay'
      && ['audio', 'frame', 'streamChunk'].includes(payload?.kind);
    const chain = isMedia ? outbound : controlOutbound;
    const request = chain
      .then(() => post('/api/room/send', { clientId: pollClientId, channel, payload }))
      .then(() => true)
      .catch((error) => {
        onError?.(error.message);
        return false;
      });
    if (isMedia) outbound = request;
    else controlOutbound = request;
    return request;
  }

  async function pollLoop() {
    if (pollStarted) return;
    pollStarted = true;
    while (!pollClosed && pollClientId) {
      pollAbort = new AbortController();
      try {
        const response = await fetch(
          `/api/room/poll?clientId=${encodeURIComponent(pollClientId)}`,
          { cache: 'no-store', signal: pollAbort.signal }
        );
        const data = await response.json().catch(() => ({ messages: [] }));
        if (!response.ok) {
          if (response.status === 404) {
            pollClosed = true;
            pollClientId = null;
            pollStarted = false;
            onClose?.();
            return;
          }
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        for (const message of data.messages || []) dispatch(message);
      } catch (error) {
        if (pollClosed) break;
        if (error.name !== 'AbortError') {
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
    }
  }

  async function createRoom() {
    if (!usingPoll) return sendWs({ type: 'create' });
    const data = await post('/api/room/create', {});
    pollClientId = data.clientId;
    pollClosed = false;
    onCreated?.(data.code);
    void pollLoop();
    return true;
  }

  async function joinRoom(code) {
    if (!usingPoll) return sendWs({ type: 'join', code });
    const data = await post('/api/room/join', { code });
    pollClientId = data.clientId;
    pollClosed = false;
    onJoined?.(data.code, !!data.initiator);
    void pollLoop();
    return true;
  }

  function switchToPolling() {
    if (usingPoll) return;
    try { ws?.close(); } catch {}
    ws = null;
    usingPoll = true;
  }

  async function joinLiveHost({ takeover = false } = {}) {
    switchToPolling();
    const data = await post(`/api/live/host${takeover ? '?takeover=1' : ''}`, {});
    pollClientId = data.clientId;
    pollClosed = false;
    pollStarted = false;
    onCreated?.(data.code);
    void pollLoop();
    return true;
  }

  async function joinLiveViewer() {
    switchToPolling();
    const data = await post('/api/live/viewer', {});
    pollClientId = data.clientId;
    pollClosed = false;
    pollStarted = false;
    onJoined?.(data.code, !!data.initiator);
    void pollLoop();
    return true;
  }

  function signal(payload) {
    if (!usingPoll) return sendWs({ type: 'signal', payload });
    return pollSend('signal', payload);
  }

  function relay(payload) {
    if (!usingPoll) return sendWs({ type: 'relay', payload });
    return pollSend('relay', payload);
  }

  async function bye() {
    if (usingPoll && pollClientId) {
      await post('/api/room/bye', { clientId: pollClientId }).catch(() => {});
    } else {
      sendWs({ type: 'bye' });
    }
  }

  function close() {
    pollClosed = true;
    pollAbort?.abort();
    pollClientId = null;
    pollStarted = false;
    try { ws?.close(); } catch {}
    ws = null;
  }

  return {
    connect,
    createRoom,
    joinRoom,
    joinLiveHost,
    joinLiveViewer,
    signal,
    relay,
    bye,
    close,
    get isOpen() {
      return usingPoll ? !!pollClientId : ws?.readyState === WebSocket.OPEN;
    },
    get isPolling() {
      return usingPoll;
    },
  };
}
