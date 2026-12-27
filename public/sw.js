/**
 * Service Worker Tranche AI (Phase 5 - PWA PC & Android).
 * Met en cache uniquement les assets statiques de l'interface.
 * Regle securite : ne met JAMAIS en cache /api/* ni /mcp.
 */

const CACHE_NAME = 'tranche-ai-static-v51';
const STATIC_ASSETS = [
    '/',
    '/index.html',
    '/style.css',
    '/soundFx.js',
    '/app.js',
    '/manifest.json',
    '/assets/ninja-avatar.png',
    '/assets/kawarimi-log.png',
    '/assets/icon-192.png',
    '/assets/icon-512.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;

    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') return;

    event.respondWith(
        fetch(req)
            .then((networkRes) => {
                if (networkRes && networkRes.status === 200 && networkRes.type === 'basic') {
                    const copy = networkRes.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                }
                return networkRes;
            })
            .catch(() => caches.match(req))
    );
});
