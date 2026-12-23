/* Service worker: installable app shell + background push notifications.
   API calls are NEVER cached (always live); static files are network-first with an offline fallback. */
const CACHE = 'eurusdbot-shell-v2';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/manifest.json', '/icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/health') return;
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('/'))));
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'EURUSD Bot', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'EURUSD Bot', {
    body: d.body || '', tag: d.tag, renotify: !!d.tag,
    icon: '/icon-192.png', badge: '/icon-192.png',
    vibrate: [200, 100, 200], timestamp: Date.now(),
    data: { url: d.url || '/' }, requireInteraction: false
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if ('focus' in c) return c.focus(); }
    return self.clients.openWindow(target);
  }));
});
