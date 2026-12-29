const CACHE_NAME = 'lista-spesa-cf-v1';
const at = p => new URL(p, self.registration.scope).href;
const PAGE = at('./');
const APP_SHELL = [PAGE, at('./api.js'), at('./manifest.webmanifest'), at('./icons/icon.svg')];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

/* Prima la rete, poi la copia salvata: pagina e api.js restano sempre della stessa versione.
   I dati (/api) e le foto (/img) non passano mai dalla cache del service worker. */
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/img/')) return;
  const key = request.mode === 'navigate' ? PAGE : url.href;
  if (!APP_SHELL.includes(key)) return;
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (response.ok && !response.redirected) (await caches.open(CACHE_NAME)).put(key, response.clone());
      return response;
    } catch {
      return (await caches.match(key)) || Response.error();
    }
  })());
});
