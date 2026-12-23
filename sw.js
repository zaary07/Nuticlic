const CACHE = 'nutriclic-v12';
// Modèle de reconnaissance (60 Mo) : cache à part, conservé d'une version de l'app à l'autre.
// Changer ce numéro quand un fichier de reco/ change.
const RECO = 'nutriclic-reco-1';
const ASSETS = ['./', './index.html', './legal.html', './manifest.webmanifest',
  './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE && k !== RECO).map(k => caches.delete(k)))));
  self.clients.claim();
});

// Pages : réseau d'abord, pour qu'une mise à jour arrive dès l'ouverture (hors-ligne : copie en cache).
// Autres fichiers du même site : cache d'abord. Les appels API externes ne sont pas mis en cache.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/reco/')) {
    e.respondWith(caches.open(RECO).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) e.waitUntil(c.put(e.request, res.clone()).catch(() => {})); // stockage plein : on continue sans cache
      return res;
    }));
    return;
  }
  const isPage = e.request.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('index.html');
  if (isPage) {
    e.respondWith(fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then(hit => hit || caches.match('./index.html'))));
    return;
  }
  e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)
    .then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    })
    .catch(() => caches.match('./index.html'))));
});

// Rappel envoyé par le serveur. Le contenu est chiffré : le navigateur le déchiffre ici.
self.addEventListener('push', e => {
  let msg = { t: 'Nutriclic', b: 'Un rappel t’attend dans l’app.' };
  try { if (e.data) msg = Object.assign(msg, e.data.json()); } catch (err) { /* contenu illisible : message générique */ }
  e.waitUntil(self.registration.showNotification(msg.t, {
    body: msg.b,
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    tag: 'nutriclic-rappel'
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(list =>
    list.length ? list[0].focus() : self.clients.openWindow('./')));
});
