/* أبو كريم الحاتي — service worker v5
   - كاش للـapp shell والصور والخطوط عشان التطبيق يفتح بسرعة ومن غير نت.
   - الصفحة (HTML): الشبكة الأول دايمًا، والكاش لو النت واقع → أي تحديث بيوصل فورًا.
   - الصور والأيقونات: من الكاش فورًا مع تحديث في الخلفية (stale-while-revalidate).
   - خطوط جوجل: من الكاش (محتواها ثابت).
   - Firebase / Firestore / أي طلب غير GET: شبكة مباشرة، مفيش أي كاش. */
const V = 'ak-v6-2026-12-09';
const CORE = [
  '/', '/index.html', '/offline.html', '/manifest.webmanifest',
  '/ak-ph-hero.webp', '/ak-ph-kb.webp', '/ak-ph-tr.webp', '/ak-ph-cr.webp',
  '/ak-ph-sw.webp', '/ak-ph-ck.webp', '/ak-ph-tg.webp',
  '/ak-menu-photo-1.webp', '/ak-menu-custom.webp',
  '/icons/ak-any-192.png', '/icons/ak-any-512.png',
  '/icons/ak-maskable-192.png', '/icons/ak-maskable-512.png',
  '/icons/icon-192.png', '/icons/apple-touch-icon.png'
];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(V);
    await Promise.all(CORE.map(u => c.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const ks = await caches.keys();
    await Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => { if (e.data === 'SKIP_WAITING') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);

  /* SDK فايربيز: ملفات ثابتة بإصدار في الرابط → كاش أولًا (أسرع فتح بعد أول مرة) */
  if (/gstatic\.com\/firebasejs/.test(u.href)) {
    e.respondWith((async () => {
      const c = await caches.open(V);
      const hit = await c.match(r);
      if (hit) return hit;
      const res = await fetch(r);
      if (res && res.ok) c.put(r, res.clone());
      return res;
    })());
    return;
  }
  /* طلبات Firebase الحية (Firestore / Auth / Storage): شبكة مباشرة، مفيش كاش */
  if (/firebaseio\.com|firestore\.googleapis|firebasestorage|identitytoolkit/.test(u.href)) return;

  /* الصفحة: الشبكة الأول */
  if (r.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(r);
        if (res && res.ok && (u.pathname === '/' || u.pathname === '/index.html')) {
          const c = await caches.open(V);
          c.put('/index.html', res.clone());
        }
        return res;
      } catch (err) {
        const c = await caches.open(V);
        return (await c.match('/index.html')) || (await c.match('/')) || (await c.match('/offline.html')) || Response.error();
      }
    })());
    return;
  }

  /* خطوط جوجل: كاش أولًا */
  if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') {
    e.respondWith((async () => {
      const c = await caches.open(V);
      const hit = await c.match(r);
      const net = fetch(r).then(res => {
        if (res && (res.ok || res.type === 'opaque')) c.put(r, res.clone());
        return res;
      }).catch(() => null);
      return hit || (await net) || Response.error();
    })());
    return;
  }

  if (u.origin !== self.location.origin) return;
  if (u.pathname.startsWith('/__/') || u.pathname.startsWith('/.well-known/')) return;

  /* أصول الموقع: كاش فوري + تحديث في الخلفية */
  e.respondWith((async () => {
    const c = await caches.open(V);
    const hit = await c.match(r);
    const net = fetch(r).then(res => {
      if (res && res.ok) c.put(r, res.clone());
      return res;
    }).catch(() => null);
    return hit || (await net) || Response.error();
  })());
});
/* ---- Web Push (طلبات العميل) ---- */
self.addEventListener('push', function(e){
  var d={};
  try{ d = e.data ? e.data.json() : {}; }catch(err){ try{ d={body:(e.data&&e.data.text())||''}; }catch(e2){ d={}; } }
  var title = d.title || 'أبو كريم الحاتي';
  var opts = { body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', dir: 'rtl', lang: 'ar', tag: d.tag || 'ak-order', data: { url: d.url || '/' } };
  e.waitUntil(self.registration.showNotification(title, opts));
});
self.addEventListener('notificationclick', function(e){
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async function(){
    var all = await clients.matchAll({ type:'window', includeUncontrolled:true });
    for (var i=0;i<all.length;i++){
      var c = all[i];
      if (c.url.indexOf(self.location.origin) === 0) {
        try { await c.focus(); } catch(x){}
        if (c.navigate) { try { await c.navigate(url); } catch(x){} }
        return;
      }
    }
    await clients.openWindow(url);
  })());
});
