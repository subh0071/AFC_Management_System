/* AFC Management fallback notification worker.
   Used only while OneSignal push is not active, so Android Chrome can show
   notifications from the open/backgrounded hosted app. Closed-app delivery
   still relies on OneSignal (OneSignalSDKWorker.js at the site root scope). */
self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var data = event.notification.data || {};
  var siteRoot = new URL('../', self.registration.scope).href;
  var target = data.url || siteRoot;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clients) {
      for (var i = 0; i < clients.length; i++) {
        var client = clients[i];
        if (client && client.url && client.url.indexOf(siteRoot) === 0 &&
            typeof client.focus === 'function') {
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});
