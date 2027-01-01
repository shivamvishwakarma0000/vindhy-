/* Lightweight PWA Service Worker for Vindhy Clinic Launcher */
const CACHE_NAME = 'vindhy-pwa-shell-v-mychzzi7';
const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './favicon.ico',
  './favicon-16.png',
  './favicon-32.png',
  './apple-touch-icon.png',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(SHELL_ASSETS);
    }).catch(function () { return Promise.resolve(); })
  );
  self.skipWaiting();
});

self.addEventListener('message', function (event) {
  if (event && event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== CACHE_NAME; }).map(function (k) { return caches.delete(k); })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;
  var url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/version.json') || url.pathname === '/version.json') return;
  if (url.pathname.indexOf('/wish') !== -1 || url.pathname.indexOf('/w/') !== -1 || url.pathname.endsWith('/w') || url.pathname.indexOf('/ny27') !== -1 || url.pathname.indexOf('/2027') !== -1 || url.pathname.indexOf('/assets/new-year-2027') !== -1) return;

  var isNav = event.request.mode === 'navigate' || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/vindhy-/') || url.pathname === '/' || url.pathname === '/vindhy-';
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then(function (cached) {
      var networkPromise = fetch(event.request, { cache: 'no-store' }).then(function (resp) {
        if (resp && resp.ok && !resp.redirected) {
          var copy = resp.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(isNav ? './index.html' : event.request, copy);
          }).catch(function () {});
        }
        return resp;
      }).catch(function () {
        return null;
      });

      if (cached) {
        // Serve cached PWA shell in <20ms so opening the app never stalls on a white screen
        event.waitUntil(networkPromise);
        return cached;
      }

      return networkPromise.then(function (netResp) {
        if (netResp) return netResp;
        if (isNav) {
          return caches.match('./index.html', { ignoreSearch: true }).then(function (idx) {
            return idx || caches.match('./', { ignoreSearch: true });
          });
        }
        return new Response('', { status: 504, statusText: 'Offline' });
      }).then(function (finalResp) {
        return finalResp || new Response('<!DOCTYPE html><html><body style="font-family:sans-serif;text-align:center;padding:40px;"><h3>Vindhy Clinic App</h3><p>Connecting... please pull down or tap Reload.</p><button onclick="location.reload()" style="padding:10px 18px;border-radius:8px;border:none;background:#168C89;color:#fff;font-weight:700;">Reload App</button></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      });
    })
  );
});
