/* أبو كريم الحاتي — service worker بسيط وآمن.
   بيخزّن الصفحة الأساسية والأيقونات بس عشان تفتح حتى لو النت واقع.
   مفيش أي كاش لـ Firebase / Firestore / الأدمن / الطلبات: كل الطلبات الخارجية وغير GET بتعدّي على الشبكة مباشرة. */
const V = 'ak-shell-v2';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== self.location.origin) return;      /* Firebase والخطوط وكل الخارجي: مش بنلمسه */
  if (u.pathname.startsWith('/__/') || u.pathname.startsWith('/.well-known/')) return;
  if (r.mode === 'navigate') {                                              /* الصفحة: الشبكة الأول، والكاش لو offline */
    e.respondWith(fetch(r).then(res => {
      if (res.ok && (u.pathname === '/' || u.pathname === '/index.html')) { const cp = res.clone(); caches.open(V).then(c => c.put('/index.html', cp)); }
      return res;
    }).catch(() => caches.match('/index.html').then(x => x || caches.match('/'))));
    return;
  }
  if (u.pathname.startsWith('/icons/') || u.pathname === '/manifest.webmanifest') {
    e.respondWith(caches.match(r).then(x => x || fetch(r)));
  }
});
