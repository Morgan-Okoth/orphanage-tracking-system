// Service worker: static files only.
//
// Rules (money app, shared phones):
//  - Only the exact files in STATIC_ASSETS are ever cached.
//  - Pages (HTML), Next.js data, API responses and anything personal are never
//    cached. They always go straight to the network.
//  - No background sync and no offline request queue.
//
// Bump CACHE_NAME whenever this file changes. Activation deletes every cache
// whose name differs, which also removes pages cached by older versions.
const CACHE_NAME = 'fts-static-v3';

const STATIC_ASSETS = ['/manifest.json', '/logo.png', '/logo-favicon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)));
  // Replace the previous worker (and its old caches) straight away.
  // An "update available" prompt replaces this in the PWA phase.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Only exact allowlisted static files are served from cache.
  // Everything else (pages, /_next/*, API) is left to the browser/network.
  if (!STATIC_ASSETS.includes(url.pathname)) return;

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request)),
  );
});
