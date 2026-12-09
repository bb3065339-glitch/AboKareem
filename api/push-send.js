// POST /api/push-send
// body: { token: <Firebase ID token>, to?: <uid>, title, body?, url?, tag?, silent? }
//
// الفكرة: السيرفر مبيمسكش أي صلاحية دائمة.
//  1. بيتأكد من توكن Firebase بتاع اللي بيكلمه (Google identitytoolkit).
//  2. لو بيبعت لغيره، لازم يكون في admins/{uid}.
//  3. بيقرا اشتراك الإشعارات بتاع العميل ده بس (users/{uid}.pushSub).
//  4. بيبعت Web Push بمفتاح VAPID اللي في متغيرات البيئة.
//  5. لو الاشتراك مات (404/410) بينضفه.
// مفيش أي مفتاح Firebase هنا، ولا أي قراءة لقائمة عملاء.
const webpush = require('web-push');

const PROJECT = 'ak12-bd123';
const API_KEY = 'AIzaSyC7B8_Z00RDGGcnpmdV6WzsT_GtNRPt3Cs';
const FS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:bb3065339@gmail.com';
const COOLDOWN_MS = 90 * 1000;
const seen = new Map();

function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(function (ok, bad) {
    if (req.body && typeof req.body === 'object') return ok(req.body);
    if (typeof req.body === 'string') { try { return ok(JSON.parse(req.body)); } catch (e) { return ok({}); } }
    var raw = '';
    req.on('data', function (c) { raw += c; if (raw.length > 20000) req.destroy(); });
    req.on('end', function () { try { ok(JSON.parse(raw || '{}')); } catch (e) { ok({}); } });
    req.on('error', bad);
  });
}
function str(v, n) { return String(v == null ? '' : v).slice(0, n || 300); }
function val(f, k) { return f && f[k] && (f[k].stringValue != null ? f[k].stringValue : null); }

async function verify(token) {
  var r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token })
  });
  if (!r.ok) return null;
  var j = await r.json();
  var u = j.users && j.users[0];
  return u ? { uid: u.localId, blocked: false } : null;
}
async function getDoc(token, path, mask) {
  var q = mask ? '?' + mask.map(function (m) { return 'mask.fieldPaths=' + encodeURIComponent(m); }).join('&') : '';
  var r = await fetch(FS + path + q, { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 404) return null;
  if (!r.ok) return { _err: r.status };
  return await r.json();
}
async function patchDoc(token, path, fields) {
  var r = await fetch(FS + path + '?' + Object.keys(fields).map(function (k) { return 'updateMask.fieldPaths=' + encodeURIComponent(k); }).join('&'), {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: fields })
  });
  return r.ok;
}
async function clearSub(token, uid) {
  var r = await fetch(FS + 'users/' + uid + '?updateMask.fieldPaths=pushSub', {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { pushSub: { nullValue: null } } })
  });
  return r.ok;
}

module.exports = async function (req, res) {
  if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'METHOD' });
  var keys;
  try { keys = JSON.parse(process.env.VAPID_KEYS || '{}'); } catch (e) { keys = {}; }
  if (!keys.publicKey || !keys.privateKey) return send(res, 500, { ok: false, code: 'CONFIG' });

  var b;
  try { b = await readBody(req); } catch (e) { return send(res, 400, { ok: false, code: 'BODY' }); }
  var token = str(b.token, 4000);
  if (!token) return send(res, 401, { ok: false, code: 'NO_TOKEN' });

  var who;
  try { who = await verify(token); } catch (e) { who = null; }
  if (!who) return send(res, 401, { ok: false, code: 'BAD_TOKEN' });

  var to = str(b.to, 128) || who.uid;
  if (to !== who.uid) {
    var adm = await getDoc(token, 'admins/' + who.uid, null);
    if (!adm || adm._err) return send(res, 403, { ok: false, code: 'NOT_ADMIN' });
  }

  var udoc = await getDoc(token, 'users/' + to, ['pushSub', 'lastPush']);
  if (!udoc || udoc._err) return send(res, 404, { ok: false, code: 'NO_USER' });
  var f = udoc.fields || {};
  var sub = f.pushSub && f.pushSub.mapValue && f.pushSub.mapValue.fields;
  var endpoint = val(sub, 'endpoint'), p256dh = val(sub, 'p256dh'), auth = val(sub, 'auth');
  if (!endpoint || !p256dh || !auth) return send(res, 200, { ok: true, skipped: 'no-subscription' });

  var tag = str(b.tag, 60) || 'ak-order';
  var title = str(b.title, 120) || 'أبو كريم الحاتي';
  var text = str(b.body, 300);
  var url = str(b.url, 200) || '/';

  var lp = f.lastPush && f.lastPush.mapValue && f.lastPush.mapValue.fields;
  var lpTag = val(lp, 'tag');
  var lpAt = lp && lp.at && lp.at.integerValue ? parseInt(lp.at.integerValue, 10) : 0;
  var now = Date.now();
  if (lpTag === tag && lpAt && now - lpAt < COOLDOWN_MS) return send(res, 200, { ok: true, skipped: 'duplicate' });
  var mem = seen.get(to + '|' + tag);
  if (mem && now - mem < COOLDOWN_MS) return send(res, 200, { ok: true, skipped: 'duplicate' });
  seen.set(to + '|' + tag, now);

  try { webpush.setVapidDetails(VAPID_SUBJECT, keys.publicKey, keys.privateKey); }
  catch (e) { return send(res, 500, { ok: false, code: 'VAPID' }); }

  var payload = JSON.stringify({ title: title, body: text, url: url, tag: tag });
  try {
    await webpush.sendNotification({ endpoint: endpoint, keys: { p256dh: p256dh, auth: auth } }, payload, { TTL: 900 });
  } catch (e) {
    var code = (e && e.statusCode) || 0;
    if (code === 404 || code === 410) { await clearSub(token, to); return send(res, 200, { ok: true, cleaned: true }); }
    return send(res, 200, { ok: false, code: 'SEND_FAIL', status: code });
  }

  try {
    await patchDoc(token, 'users/' + to, { lastPush: { mapValue: { fields: { tag: { stringValue: tag }, at: { integerValue: String(now) } } } } });
  } catch (e) {}
  return send(res, 200, { ok: true, sent: true });
};
