/*
 * RiftDesk service worker — app shell only.
 *
 * Rules:
 *   - Never cache or intercept /api/* or /ws* (the live host stream and control
 *     API must always hit the network).
 *   - Navigations are network-first with a cached shell fallback, so a new
 *     build is picked up as soon as the host serves it.
 *   - Hashed build assets (/assets/*), icons and fonts are cache-first.
 *   - Everything else (anything cross-origin, POSTs, upgrades) passes through.
 */

const VERSION = 'riftdesk-shell-v1';
const ASSET_CACHE = 'riftdesk-assets-v1';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // Add entries one by one: a missing optional icon must not fail install.
      await Promise.all(
        SHELL.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined),
        ),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== VERSION && key !== ASSET_CACHE).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

/** True for URLs this worker must never touch: /api, /ws, other origins. */
function isBypassed(url, request) {
  if (url.origin !== self.location.origin) return true;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return true;
  if (url.pathname === '/ws' || url.pathname.startsWith('/ws/')) return true;
  if (request.headers.get('upgrade')) return true;
  return false;
}

function isCacheable(response) {
  return Boolean(response) && response.ok && response.type === 'basic' && response.status === 200;
}

async function networkFirst(request) {
  const cache = await caches.open(VERSION);
  try {
    const response = await fetch(request);
    if (isCacheable(response)) {
      cache.put('/index.html', response.clone()).catch(() => undefined);
    }
    return response;
  } catch (err) {
    const cached =
      (await cache.match('/index.html')) || (await cache.match('/')) || (await caches.match('/index.html'));
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(request) {
  const cached = (await caches.match(request)) || (await caches.match(request, { ignoreSearch: true }));
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheable(response)) {
    const cache = await caches.open(ASSET_CACHE);
    cache.put(request, response.clone()).catch(() => undefined);
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (isBypassed(url, request)) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
    return;
  }

  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/fonts/') ||
    url.pathname === '/manifest.webmanifest'
  ) {
    event.respondWith(cacheFirst(request));
  }
});
