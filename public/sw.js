const cacheName = 'scroblrr-offline-v1';
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(['/offline.html', '/icon-192.png'])));
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('scroblrr-offline-') && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match('/offline.html', { cacheName })));
  } else if (request.url === self.location.origin + '/icon-192.png') {
    event.respondWith(caches.match(request, { cacheName }).then((icon) => icon ?? fetch(request)));
  }
});
self.addEventListener('push', (event) => {
  event.waitUntil(self.registration.showNotification('Scroblrr', {
    body: 'Une nouvelle alerte est disponible.', icon: '/icon-192.png', tag: 'scroblrr-alert',
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window' });
    const dashboard = clients.find((client) => new URL(client.url).pathname === '/');
    if (!dashboard) return self.clients.openWindow('/#notifications');
    dashboard.postMessage('notifications');
    return dashboard.focus();
  })());
});
