// POST /api/place-order
// Authorization: Bearer <Firebase ID token>
// body: { no?, name, phone, type: "d"|"p"|"h", address, notes?, items: [{ id?, n?, v?, q, x? }] }
//
// الفكرة: المتصفح يبعت الأصناف والكميات بس. السيرفر:
//   1. يتأكد من التوكن (مين العميل)
//   2. يتأكد إن العميل مش محظور
//   3. يقرا أسعار الأصناف من مجموعة items ومنيو الأقسام بنفسه
//   4. يحسب subtotal + fee + total
//   5. يكتب الطلب في Firestore بحساب الخدمة (Admin) — يعني المتصفح مبيكتبش السعر ولا الحالة
//   6. يرجع الإجمالي + نص رسالة الواتساب الجاهز
//
// المتغيرات المطلوبة على Vercel:
//   FIREBASE_SERVICE_ACCOUNT = محتوى ملف service account JSON كسطر واحد
// اختياري:
//   FIREBASE_PROJECT_ID (افتراضي ak12-bd123), FIREBASE_WEB_API_KEY, ALLOWED_ORIGINS

import crypto from 'node:crypto';

const PROJECT = process.env.FIREBASE_PROJECT_ID || 'ak12-bd123';
const WEB_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyC7B8_Z00RDGGcnpmdV6WzsT_GtNRPt3Cs';
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const ALLOWED = (process.env.ALLOWED_ORIGINS
  || 'https://akre-nine.vercel.app,https://abokarim.qd.je,https://ak12-bd123.web.app,http://localhost:8080,http://127.0.0.1:8080')
  .split(',').map((s) => s.trim()).filter(Boolean);

const MAX_ITEMS = 40;
const MAX_QTY = 50;
const MAX_TOTAL = 20000;

/* ---------------- أدوات ---------------- */

const hits = new Map();
function bump(key, limit, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) { hits.set(key, arr); return false; }
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 4000) {
    for (const [k, v] of hits) { if (!v.length || now - v[v.length - 1] > 3600000) hits.delete(k); }
  }
  return true;
}

function originOk(req) {
  const origin = req.headers.origin || '';
  const site = req.headers['sec-fetch-site'] || '';
  if (!origin) return site === 'same-origin' || site === 'none' || site === '';
  return ALLOWED.includes(origin);
}

function clientIp(req) {
  const f = req.headers['x-forwarded-for'] || '';
  return String(f).split(',')[0].trim() || 'unknown';
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 40000) break; }
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

/* ---------------- توكن الخدمة (OAuth2 بدون أي مكتبة) ---------------- */

let sa = null, tok = null, tokExp = 0;
function serviceAccount() {
  if (sa) return sa;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!raw) return null;
  try { sa = JSON.parse(raw); } catch (e) { sa = null; }
  return sa;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function accessToken() {
  if (tok && Date.now() < tokExp) return tok;
  const acc = serviceAccount();
  if (!acc || !acc.client_email || !acc.private_key) throw new Error('no-service-account');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: acc.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(head + '.' + claim);
  const sig = b64url(signer.sign(acc.private_key));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + encodeURIComponent(head + '.' + claim + '.' + sig),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || !d.access_token) throw new Error('oauth-failed');
  tok = d.access_token;
  tokExp = Date.now() + (Number(d.expires_in || 3600) - 120) * 1000;
  return tok;
}

/* ---------------- Firestore REST ---------------- */

function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return !!v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) {
    const o = {};
    for (const k of Object.keys(v.mapValue.fields || {})) o[k] = decodeValue(v.mapValue.fields[k]);
    return o;
  }
  return null;
}

function decodeDoc(doc) {
  const o = { id: String(doc.name || '').split('/').pop() };
  for (const k of Object.keys(doc.fields || {})) o[k] = decodeValue(doc.fields[k]);
  return o;
}

const enc = {
  s: (x) => ({ stringValue: String(x) }),
  n: (x) => ({ integerValue: String(Math.round(Number(x) || 0)) }),
  arr: (xs) => ({ arrayValue: { values: xs } }),
  map: (fields) => ({ mapValue: { fields } }),
  ts: (d) => ({ timestampValue: d.toISOString() }),
};

async function fsGet(path) {
  const t = await accessToken();
  const r = await fetch(`${FS}/${path}`, { headers: { Authorization: 'Bearer ' + t } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('fs-get-' + r.status);
  return decodeDoc(await r.json());
}

let menuCache = { at: 0, items: null, byName: null };
async function loadMenu() {
  if (menuCache.items && Date.now() - menuCache.at < 60000) return menuCache;
  const t = await accessToken();
  const items = [];
  let pageToken = '';
  for (let i = 0; i < 6; i++) {
    const url = `${FS}/items?pageSize=300${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + t } });
    if (!r.ok) throw new Error('fs-menu-' + r.status);
    const d = await r.json();
    (d.documents || []).forEach((x) => items.push(decodeDoc(x)));
    pageToken = d.nextPageToken || '';
    if (!pageToken) break;
  }
  const byName = new Map();
  for (const it of items) {
    const k = String(it.n || '').trim();
    if (k && !byName.has(k)) byName.set(k, it);
  }
  menuCache = { at: Date.now(), items, byName };
  return menuCache;
}

/* ---------------- التسعير (نقي وقابل للاختبار) ---------------- */

export function priceItems(menu, rawItems) {
  const lines = [];
  for (const raw of rawItems) {
    const q = Math.floor(Number(raw && raw.q) || 0);
    if (!(q >= 1 && q <= MAX_QTY)) {
      return { error: 'BAD_QTY', message: 'الكمية غير صحيحة.' };
    }
    const id = str(raw.id, 120);
    const nm = str(raw.n, 80);
    let it = id ? menu.items.find((x) => x.id === id) : null;
    if (!it && nm) it = menu.byName.get(nm);
    if (!it) {
      return { error: 'ITEM_NOT_FOUND', message: 'صنف مش موجود في المنيو: ' + (nm || id) };
    }
    if (Number(it.h) === 1) {
      return { error: 'ITEM_HIDDEN', message: 'الصنف مش متاح دلوقتي: ' + (it.n || nm) };
    }
    if (Number(it.o) === 1) {
      return { error: 'ITEM_OUT', message: 'الصنف خلص النهاردة: ' + (it.n || nm) };
    }
    const prices = Array.isArray(it.p) ? it.p : [it.p];
    const labels = Array.isArray(it.l) ? it.l : [''];
    const v = str(raw.v, 80);
    const realLabels = labels.map((l) => String(l || '').trim()).filter(Boolean);
    let idx = 0;
    if (v) {
      idx = labels.findIndex((l) => String(l || '').trim() === v);
      if (idx < 0) {
        return { error: 'BAD_VARIANT', message: 'اختار الحجم من المنيو: ' + (it.n || nm) };
      }
    } else if (realLabels.length > 1) {
      return { error: 'BAD_VARIANT', message: 'اختار الحجم: ' + (it.n || nm) };
    }
    const price = Math.round(Number(prices[idx] != null ? prices[idx] : prices[0]) || 0);
    if (!(price >= 0 && price <= 5000)) {
      return { error: 'BAD_PRICE', message: 'سعر الصنف غير صحيح في المنيو.' };
    }
    lines.push({
      id: it.id,
      n: String(it.n || nm || '').slice(0, 80),
      v: String(labels[idx] || '').slice(0, 80),
      p: price,
      q,
      x: str(raw.x, 200),
      line: price * q,
    });
  }
  return { lines };
}

export function computeTotals(lines, type, feeValue) {
  const subtotal = lines.reduce((a, l) => a + l.line, 0);
  const fee = type === 'd' ? Math.max(0, Math.round(Number(feeValue) || 0)) : 0;
  return { subtotal, fee, total: subtotal + fee };
}

function waText(o) {
  const typeLabel = o.type === 'd' ? 'دليفري' : (o.type === 'h' ? 'في المطعم' : 'استلام من المطعم');
  let m = `*أبو كريم الحاتي*\nرقم الطلب: ${o.no}\nالاسم: ${o.name}\nالهاتف: ${o.phone}\nنوع الطلب: ${typeLabel}\n`;
  if (o.type === 'd') m += `العنوان: ${o.address}\n`;
  m += `\n*الأصناف:*\n`;
  m += o.lines.map((l) => `- ${l.n}${l.v ? ' (' + l.v + ')' : ''} × ${l.q} = ${l.line} ج.م (${l.p} ج.م للواحد)${l.x ? '\n  ملاحظة: ' + l.x : ''}`).join('\n');
  m += `\n\nإجمالي الطلب: ${o.subtotal} ج.م\n`;
  if (o.fee) m += `التوصيل: ${o.fee} ج.م\n`;
  m += `*الإجمالي: ${o.total} ج.م*`;
  if (o.notes) m += `\n\nملاحظات العميل: ${o.notes}`;
  return m;
}

/* ---------------- الـ handler ---------------- */

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'METHOD', message: 'الطلب لازم يكون POST.' });
  if (!originOk(req)) return send(res, 403, { ok: false, code: 'ORIGIN', message: 'الطلب مش من الموقع.' });

  if (!serviceAccount()) {
    console.error('place-order: FIREBASE_SERVICE_ACCOUNT مش مضبوط');
    return send(res, 500, { ok: false, code: 'CONFIG', message: 'خدمة الطلبات مش مضبوطة.' });
  }

  // 1) مين العميل
  const auth = String(req.headers.authorization || '');
  const idToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!idToken) return send(res, 401, { ok: false, code: 'AUTH', message: 'سجّل دخول تاني وجرب.' });

  let uid = '', email = '';
  try {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${WEB_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    });
    const d = await r.json().catch(() => null);
    const u = d && d.users && d.users[0];
    if (!r.ok || !u || !u.localId) return send(res, 401, { ok: false, code: 'AUTH', message: 'سجّل دخول تاني وجرب.' });
    uid = u.localId;
    email = u.email || '';
  } catch (e) {
    return send(res, 502, { ok: false, code: 'AUTH_UPSTREAM', message: 'مش قادرين نتأكد من حسابك دلوقتي، جرب تاني.' });
  }

  const ip = clientIp(req);
  if (!bump('ip:' + ip, 30, 3600000)) return send(res, 429, { ok: false, code: 'RATE', message: 'محاولات كتير، استنى شوية.' });
  if (!bump('u:' + uid, 12, 3600000)) return send(res, 429, { ok: false, code: 'RATE', message: 'بعتّ طلبات كتير، استنى شوية أو كلمنا.' });

  const body = await readBody(req);
  const name = str(body.name, 80);
  const phone = str(body.phone, 20);
  const type = ['d', 'p', 'h'].includes(String(body.type)) ? String(body.type) : '';
  const address = str(body.address, 300);
  const notes = str(body.notes, 500);
  const rawItems = Array.isArray(body.items) ? body.items : [];

  if (name.length < 2) return send(res, 400, { ok: false, code: 'NAME', message: 'اكتب اسمك.' });
  if (!/^\+?[0-9]{10,15}$/.test(phone.replace(/[\s-]/g, ''))) {
    return send(res, 400, { ok: false, code: 'PHONE', message: 'رقم الهاتف غير صحيح.' });
  }
  if (!type) return send(res, 400, { ok: false, code: 'TYPE', message: 'نوع الطلب غير صحيح.' });
  if (type === 'd' && address.length < 8) return send(res, 400, { ok: false, code: 'ADDRESS', message: 'اكتب العنوان بالتفصيل.' });
  if (!rawItems.length) return send(res, 400, { ok: false, code: 'EMPTY', message: 'السلة فاضية.' });
  if (rawItems.length > MAX_ITEMS) return send(res, 400, { ok: false, code: 'TOO_MANY', message: 'عدد الأصناف كبير.' });

  try {
    // 2) محظور؟
    const profile = await fsGet(`users/${uid}`);
    if (profile && profile.blocked === true) {
      return send(res, 403, { ok: false, code: 'BLOCKED', message: 'حسابك موقوف. كلمنا على واتساب.' });
    }

    // 3) المنيو + الأسعار
    const menu = await loadMenu();
    const priced = priceItems(menu, rawItems);
    if (priced.error) return send(res, 400, { ok: false, code: priced.error, message: priced.message });

    // 4) الإجمالي
    const cfg = await fsGet('site/config');
    const totals = computeTotals(priced.lines, type, cfg && cfg.fee);
    if (!(totals.total > 0) || totals.total > MAX_TOTAL) {
      return send(res, 400, { ok: false, code: 'TOTAL', message: 'إجمالي الطلب غير صحيح.' });
    }

    const no = str(body.no, 40) || ('AK-' + Date.now().toString().slice(-6));
    const order = {
      no, uid, isGuest: false, source: 'web',
      name, phone, type, address, notes,
      lines: priced.lines,
      subtotal: totals.subtotal, fee: totals.fee, total: totals.total,
      email,
    };

    // 5) الكتابة بحساب الخدمة
    const t = await accessToken();
    const fields = {
      no: enc.s(no),
      uid: enc.s(uid),
      isGuest: { booleanValue: false },
      source: enc.s('web'),
      name: enc.s(name),
      phone: enc.s(phone),
      type: enc.s(type),
      address: enc.s(address),
      notes: enc.s(notes),
      items: enc.arr(priced.lines.map((l) => enc.map({
        id: enc.s(l.id), n: enc.s(l.n), v: enc.s(l.v), p: enc.n(l.p), q: enc.n(l.q), x: enc.s(l.x),
      }))),
      subtotal: enc.n(totals.subtotal),
      fee: enc.n(totals.fee),
      total: enc.n(totals.total),
      status: enc.s('new'),
      serverPriced: { booleanValue: true },
      createdAt: enc.ts(new Date()),
    };
    const w = await fetch(`${FS}/orders`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });
    if (!w.ok) {
      console.error('place-order write:', w.status, (await w.text()).slice(0, 300));
      return send(res, 502, { ok: false, code: 'WRITE', message: 'مش قادرين نسجل الطلب دلوقتي، جرب تاني.' });
    }
    const written = await w.json();
    const id = String(written.name || '').split('/').pop();

    return send(res, 200, {
      ok: true, id, no,
      subtotal: totals.subtotal, fee: totals.fee, total: totals.total,
      waText: waText(order),
    });
  } catch (e) {
    console.error('place-order:', e && e.message);
    return send(res, 502, { ok: false, code: 'UPSTREAM', message: 'مش قادرين نسجل الطلب دلوقتي، جرب تاني.' });
  }
}
