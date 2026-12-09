const CACHE = 'screen-share-v37';
const SHELL = [
  '/',
  '/?v=37&compat=1',
  '/css/style.css',
  '/js/main.js',
  '/js/signaling.js',
  '/js/peer.js',
  '/js/capture.js',
  '/js/stats.js',
  '/js/compat-audio.js',
  '/js/compat-stream.js',
  '/js/watch.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/diag',
  '/motion',
  '/watch',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET'
      || url.origin !== location.origin
      || url.pathname.startsWith('/api/')
      || url.pathname === '/ws') return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match('/')))
    );
    return;
  }

  const refresh = fetch(request)
    .then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    })
    .catch(() => caches.match(request));

  if (request.destination === 'script'
      || request.destination === 'style'
      || request.destination === 'manifest') {
    event.respondWith(refresh);
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => cached || refresh)
  );
});
