// POST /api/otp-send  { phone: "01xxxxxxxxx" }  ->  يبعت كود تحقق واتساب للرقم
// نسخة مشددة: لازم Origin معروف، وحدود أدق، وسقف عام يحمي رصيد الرسايل
// المتغيرات المطلوبة على Vercel: AUTHEVO_KEY (sk_...)
// اختياري: AUTHEVO_BASE, ALLOWED_ORIGINS, OTP_HOURLY_CAP (افتراضي 250)

const BASE = process.env.AUTHEVO_BASE || 'https://api.authevo.dev';
const ALLOWED = (process.env.ALLOWED_ORIGINS
  || 'https://akre-nine.vercel.app,https://abokarim.qd.je,https://ak12-bd123.web.app,http://localhost:8080,http://127.0.0.1:8080')
  .split(',').map((s) => s.trim()).filter(Boolean);
const HOURLY_CAP = Number(process.env.OTP_HOURLY_CAP) || 250;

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

// التغيير الأهم: مفيش طلب من غير Origin معروف (كان أي حد يقدر يبعت من curl)
function originOk(req) {
  const origin = String(req.headers.origin || '');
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

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'METHOD', message: 'الطلب لازم يكون POST.' });
  if (!originOk(req)) return send(res, 403, { ok: false, code: 'ORIGIN', message: 'الطلب مش من الموقع.' });

  const key = process.env.AUTHEVO_KEY;
  if (!key) return send(res, 500, { ok: false, code: 'CONFIG', message: 'خدمة الكود مش مضبوطة.' });

  const body = await readBody(req);
  const phone = normalizePhone(body.phone);
  if (!phone) return send(res, 400, { ok: false, code: 'BAD_PHONE', message: 'رقم الموبايل مش صح.' });

  const ip = clientIp(req);
  if (!bump('all', HOURLY_CAP, 3600000)) {
    console.error('otp-send: السقف العام للرسايل اتعدى');
    return send(res, 429, { ok: false, code: 'RATE', message: 'خدمة الكود مشغولة دلوقتي، جرب بعد شوية.' });
  }
  if (!bump('ip:' + ip, 20, 3600000)) {
    return send(res, 429, { ok: false, code: 'RATE', message: 'محاولات كتير من الشبكة دي، استنى شوية وجرب تاني.' });
  }
  if (!bump('ph:' + phone, 4, 3600000)) {
    return send(res, 429, { ok: false, code: 'RATE', message: 'بعتنالك كذا كود على الرقم ده، استنى شوية وجرب تاني.' });
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  let r, data;
  try {
    r = await fetch(BASE + '/v1/otp/send', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Idempotency-Key': (globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random()),
      },
      body: JSON.stringify({ phone, language: 'ar' }),
      signal: ctrl.signal,
    });
    data = await r.json().catch(() => null);
  } catch (e) {
    return send(res, 502, { ok: false, code: 'UPSTREAM', message: 'مش قادرين نبعت الكود دلوقتي، جرب تاني.' });
  } finally {
    clearTimeout(timer);
  }

  if (r.ok) {
    const expiresIn = Number(data?.data?.expires_in) || 600;
    return send(res, 200, { ok: true, expiresIn });
  }

  const code = data?.error?.code || '';
  if (code === 'CHANNEL_NOT_LINKED') {
    return send(res, 409, {
      ok: false, code: 'TELEGRAM',
      message: 'واتساب مبيوصلش للرقم ده، تقدر تكمل على تليجرام.',
      telegramUrl: data?.error?.telegram_bot_url || '',
    });
  }
  if (code === 'TEMPLATE_NOT_READY') {
    return send(res, 409, { ok: false, code: 'TEMPLATE', message: 'قالب الرسالة لسه مش معتمد، جرب بعد شوية.' });
  }
  if (code === 'OTP_ALREADY_PENDING') {
    return send(res, 409, { ok: false, code: 'PENDING', message: 'بعتنالك كود ولسه شغال. اكتبه، ولو مش وصلك استنى لما يخلص وجرب تاني.' });
  }
  if (code === 'INSUFFICIENT_CREDITS' || code === 'DEPOSIT_REQUIRED' || code === 'FREE_TRIAL_EXHAUSTED') {
    return send(res, 402, { ok: false, code: 'CREDITS', message: 'رصيد الرسايل خلص، محتاجين نشحنه.' });
  }
  if (code === 'INVALID_API_KEY' || code === 'ACCOUNT_SUSPENDED') {
    console.error('otp-send auth problem:', code);
    return send(res, 500, { ok: false, code: 'CONFIG', message: 'خدمة الكود مش مضبوطة.' });
  }
  if (code === 'INVALID_PHONE') {
    return send(res, 400, { ok: false, code: 'BAD_PHONE', message: 'الرقم ده مش متاح عليه واتساب.' });
  }
  if (r.status === 429) {
    return send(res, 429, { ok: false, code: 'RATE', message: 'محاولات كتير، استنى دقيقة وجرب تاني.' });
  }
  if (code === 'PHONE_PROOF_REQUIRED') {
    console.error('otp-send: account phone proof required (Authevo dashboard step)');
    return send(res, 403, { ok: false, code: 'CONFIG', message: 'خدمة الكود مش مظبوطة على السيرفر.' });
  }
  if (String(code).startsWith('CENTRAL_WHATSAPP_')) {
    return send(res, 503, { ok: false, code: 'UNAVAILABLE', message: 'الإرسال متوقف مؤقتًا، جرب بعد شوية.' });
  }
  console.error('otp-send upstream:', r.status, code);
  return send(res, 502, { ok: false, code: 'UPSTREAM', message: 'مش قادرين نبعت الكود دلوقتي، جرب تاني.' });
}
