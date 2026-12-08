// Minimal service worker so the panel can be installed as an app. It caches
// nothing: the panel always needs the live server.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
