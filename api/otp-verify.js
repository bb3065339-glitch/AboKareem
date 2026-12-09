import crypto from 'node:crypto';

// POST /api/otp-verify  { phone: "01xxxxxxxxx", code: "123456" }
// المتغيرات المطلوبة على Vercel: AUTHEVO_KEY (sk_...)
// اختياري: AUTHEVO_BASE, ALLOWED_ORIGINS

const BASE = process.env.AUTHEVO_BASE || 'https://api.authevo.dev';
const ALLOWED = (process.env.ALLOWED_ORIGINS
  || 'https://akre-nine.vercel.app,https://abokarim.qd.je,https://ak12-bd123.web.app,http://localhost:8080,http://127.0.0.1:8080')
  .split(',').map((s) => s.trim()).filter(Boolean);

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

function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(2);
  if (d.startsWith('20')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  if (!/^1[0125]\d{8}$/.test(d)) return null;
  return '+20' + d;
}

function originOk(req) {
  const origin = req.headers.origin || '';
  const site = req.headers['sec-fetch-site'] || '';
  if (!origin) return site === 'same-origin' || site === 'none' || site === '';
  return ALLOWED.includes(origin);
}

function clientIp(req) {
  const f = req.headers['x-forwarded-for'] || '';
  return String(f).split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 20000) break; }
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}


// ===== هدية التسجيل 10 جنيه =====
const PROJECT = 'ak12-bd123';
const FS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/';
const API_KEY = 'AIzaSyC7B8_Z00RDGGcnpmdV6WzsT_GtNRPt3Cs';
const GIFT = 10;

function sha(x) { return crypto.createHash('sha256').update(String(x)).digest('hex'); }
function s(v) { return { stringValue: String(v) }; }
function ni(v) { return { integerValue: String(v) }; }
function bo(v) { return { booleanValue: !!v }; }
function tsv() { return { timestampValue: new Date().toISOString() }; }
function digits(x) { return String(x || '').replace(/\D/g, ''); }

async function whoIs(token) {
  if (!token) return null;
  try {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: token })
    });
    if (!r.ok) return null;
    const j = await r.json();
    const u = j.users && j.users[0];
    return u ? u.localId : null;
  } catch (e) { return null; }
}
async function fsGet(token, path) {
  try {
    const r = await fetch(FS + path, { headers: { Authorization: 'Bearer ' + token } });
    if (r.status === 404) return null;
    if (!r.ok) return { _err: r.status };
    return await r.json();
  } catch (e) { return { _err: 'net' }; }
}
async function fsCreate(token, path, fields) {
  try {
    const r = await fetch(FS + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
    if (r.ok) return { ok: true };
    return { _err: r.status };
  } catch (e) { return { _err: 'net' }; }
}
async function fsPatch(token, path, fields) {
  try {
    const q = Object.keys(fields).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
    const r = await fetch(FS + path + '?' + q, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
    return r.ok;
  } catch (e) { return false; }
}

// بيتنادى بس بعد ما Authevo يأكد الكود. لو أي خطوة فشلت، مفيش هدية ومفيش أثر.
async function grantGift(token, phone, ip) {
  const uid = await whoIs(token);
  if (!uid) return { granted: false, reason: 'no-auth' };

  const u = await fsGet(token, 'users/' + uid);
  if (!u || u._err) return { granted: false, reason: 'no-user' };
  const profPhone = (u.fields && u.fields.phone && u.fields.phone.stringValue) || '';
  if (digits(profPhone) !== digits(phone)) return { granted: false, reason: 'phone-mismatch' };

  const w = await fsGet(token, 'wallets/' + uid);
  if (w && !w._err && w.fields && w.fields.giftDone && w.fields.giftDone.booleanValue === true) {
    return { granted: false, reason: 'wallet' };
  }

  await fsPatch(token, 'users/' + uid, { phoneVerified: bo(true), verifiedAt: tsv() });

  const claim = await fsCreate(token, 'giftClaims/' + encodeURIComponent(phone), {
    uid: s(uid), amount: ni(GIFT), phone: s(phone), at: tsv()
  });
  if (claim._err) return { granted: false, reason: 'phone' };

  const base = { signupBonus: bo(true), giftDone: bo(true), giftPhone: s(phone), giftIp: s(sha('akgi:' + ip)) };
  if (!w || w._err) {
    const made = await fsCreate(token, 'wallets/' + uid, Object.assign({}, base, {
      balance: ni(GIFT), earned: ni(GIFT), spent: ni(0), createdAt: tsv(), updatedAt: tsv()
    }));
    if (made._err) return { granted: false, reason: 'wallet-create' };
  } else {
    const bal = Number((w.fields && w.fields.balance && w.fields.balance.integerValue) || 0);
    const earned = Number((w.fields && w.fields.earned && w.fields.earned.integerValue) || 0);
    const ok = await fsPatch(token, 'wallets/' + uid, Object.assign({}, base, {
      balance: ni(bal + GIFT), earned: ni(earned + GIFT), updatedAt: tsv()
    }));
    if (!ok) return { granted: false, reason: 'wallet-update' };
  }
  return { granted: true, amount: GIFT };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'METHOD', message: 'الطلب لازم يكون POST.' });
  if (!originOk(req)) return send(res, 403, { ok: false, code: 'ORIGIN', message: 'الطلب مش من الموقع.' });

  const key = process.env.AUTHEVO_KEY;
  if (!key) return send(res, 500, { ok: false, code: 'CONFIG', message: 'خدمة الكود مش مضبوطة.' });

  const body = await readBody(req);
  const phone = normalizePhone(body.phone);
  if (!phone) return send(res, 400, { ok: false, code: 'BAD_PHONE', message: 'رقم الموبايل مش صح.' });

  const code = String(body.code || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(code)) return send(res, 400, { ok: false, code: 'BAD_CODE', message: 'الكود 6 أرقام.' });

  const ip = clientIp(req);
  if (!bump('ip:' + ip, 40, 900000)) {
    return send(res, 429, { ok: false, code: 'RATE', message: 'محاولات كتير، استنى ربع ساعة وجرب تاني.' });
  }
  if (!bump('ph:' + phone, 12, 900000)) {
    return send(res, 429, { ok: false, code: 'RATE', message: 'محاولات كتير على الرقم ده، استنى ربع ساعة وجرب تاني.' });
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  let r, data;
  try {
    r = await fetch(BASE + '/v1/otp/verify', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code }),
      signal: ctrl.signal,
    });
    data = await r.json().catch(() => null);
  } catch (e) {
    return send(res, 502, { ok: false, code: 'UPSTREAM', message: 'مش قادرين نتأكد من الكود دلوقتي، جرب تاني.' });
  } finally {
    clearTimeout(timer);
  }

  if (r.ok && data?.data?.verified === true) {
    let gift = null;
    try { gift = await grantGift(String(body.token || ''), phone, ip); }
    catch (e) { console.error('gift:', e && e.message); gift = { granted: false, reason: 'error' }; }
    return send(res, 200, { ok: true, verified: true, gift });
  }
  if (r.ok && data?.data?.verified === false) {
    const left = Number(data?.data?.attempts_remaining);
    return send(res, 400, {
      ok: false, code: 'WRONG',
      message: 'الكود مش صح. راجع الأرقام وجرب تاني.',
      attemptsRemaining: Number.isFinite(left) ? left : undefined,
    });
  }

  const ecode = data?.error?.code || '';
  if (ecode === 'OTP_NOT_FOUND') {
    return send(res, 400, { ok: false, code: 'EXPIRED', message: 'الكود غلط أو انتهت صلاحيته. اطلب كود جديد.' });
  }
  if (ecode === 'TOO_MANY_ATTEMPTS') {
    return send(res, 429, { ok: false, code: 'TOO_MANY', message: 'جربت كتير. استنى ربع ساعة وجرب تاني.' });
  }
  if (ecode === 'INVALID_API_KEY' || ecode === 'ACCOUNT_SUSPENDED') {
    console.error('otp-verify auth problem:', ecode);
    return send(res, 500, { ok: false, code: 'CONFIG', message: 'خدمة الكود مش مضبوطة.' });
  }
  if (ecode === 'VALIDATION_ERROR' || ecode === 'INVALID_PHONE') {
    return send(res, 400, { ok: false, code: 'BAD_PHONE', message: 'الرقم مش صح.' });
  }
  if (r.status === 429) {
    return send(res, 429, { ok: false, code: 'RATE', message: 'محاولات كتير، استنى شوية وجرب تاني.' });
  }
  if (r.status === 400) {
    return send(res, 400, { ok: false, code: 'WRONG', message: 'الكود مش صح. راجع الأرقام وجرب تاني.' });
  }
  console.error('otp-verify upstream:', r.status, ecode);
  return send(res, 502, { ok: false, code: 'UPSTREAM', message: 'مش قادرين نتأكد من الكود دلوقتي، جرب تاني.', upstreamStatus: r.status, upstreamCode: ecode || null });
}
