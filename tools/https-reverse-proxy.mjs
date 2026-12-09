import http from 'node:http';
import https from 'node:https';

const listenPort = Number(process.argv[2] || process.env.PROXY_PORT || 8080);
const listenHost = process.argv[3] || process.env.PROXY_HOST || '127.0.0.1';
const targetHost = process.env.PROXY_TARGET_HOST || '127.0.0.1';
const targetPort = Number(process.env.PROXY_TARGET_PORT || 8443);

const upstreamBase = {
  hostname: targetHost,
  port: targetPort,
  rejectUnauthorized: false,
};

function forwardedHeaders(req) {
  return {
    ...req.headers,
    host: `localhost:${targetPort}`,
    'x-forwarded-host': req.headers.host || '',
    'x-forwarded-proto': 'https',
  };
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/screen-stream/')
      || req.url.startsWith('/api/room/join')
      || req.url.startsWith('/api/room/create')) {
    console.log(`[request] ${req.method} ${req.url} ${req.headers['user-agent'] || ''}`);
  }

  const upstream = https.request({
    ...upstreamBase,
    path: req.url,
    method: req.method,
    headers: forwardedHeaders(req),
  }, (upstreamRes) => {
    const contentType = String(upstreamRes.headers['content-type'] || '');
    if (contentType.startsWith('text/event-stream')) {
      const headers = {
        ...upstreamRes.headers,
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      };
      delete headers['content-length'];
      delete headers['transfer-encoding'];
      res.writeHead(upstreamRes.statusCode || 502, headers);
      upstreamRes.pipe(res);
      res.on('close', () => upstreamRes.destroy());
      return;
    }
    const chunks = [];
    upstreamRes.on('data', (chunk) => chunks.push(chunk));
    upstreamRes.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = {
        ...upstreamRes.headers,
        'content-length': String(body.length),
        'connection': 'close',
      };
      delete headers['transfer-encoding'];
      res.writeHead(upstreamRes.statusCode || 502, headers);
      res.end(body);
    });
    upstreamRes.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Upstream response error');
    });
  });

  upstream.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Upstream error: ${error.message}`);
  });
  req.pipe(upstream);
});

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const upstream = https.request({
    ...upstreamBase,
    path: req.url,
    method: req.method,
    headers: {
      ...forwardedHeaders(req),
      connection: 'Upgrade',
      upgrade: req.headers.upgrade || 'websocket',
    },
  });

  upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    upstreamSocket.on('error', () => socket.destroy());
    const headers = Object.entries(upstreamRes.headers)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\r\n');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n\r\n`);
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });

  upstream.on('response', () => {
    socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    socket.destroy();
  });
  upstream.on('error', () => socket.destroy());
  upstream.end();
});

server.listen(listenPort, listenHost, () => {
  console.log(`HTTP proxy listening on ${listenHost}:${listenPort} -> https://${targetHost}:${targetPort}`);
});
