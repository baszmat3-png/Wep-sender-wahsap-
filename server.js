const express = require('express'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'), QR = require('qrcode'), pino = require('pino');
let _bz; const baileys = async () => { if (!_bz) { const m = require('@whiskeysockets/baileys'); _bz = { ...m, default: m.default?.default || m.default || m.makeWASocket }; } return _bz; };   // تحميل كسول: فشل المكتبة لا يوقف الخادم
process.on('uncaughtException', e => console.error('uncaughtException:', e));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e));

let DIR = process.env.DATA_DIR || __dirname;           // على Render اربطه بـ Persistent Disk
try { fs.mkdirSync(DIR, { recursive: true }); fs.accessSync(DIR, fs.constants.W_OK); }
catch (e) { if (process.env.DATABASE_URL) console.log('DATA_DIR (' + DIR + ') غير متاح — لا مشكلة: التخزين الدائم في PostgreSQL، والملف المحلي نسخة مؤقتة فقط'); else console.error('DATA_DIR غير قابل للكتابة (' + DIR + ') — سيتم استخدام مجلد المشروع. أضف Disk على Render أو DATABASE_URL:', e.message); DIR = __dirname; }
const DB_FILE = path.join(DIR, 'data.json');
let SECRET = process.env.JWT_SECRET || 'change-me-in-render-env';   // يُستبدل عند الإقلاع بسرّ ثابت محفوظ في القاعدة إن لم يُضبط JWT_SECRET
const TRIAL_DAYS = +process.env.TRIAL_DAYS || 2, TRIAL_MSGS = +process.env.TRIAL_MSGS || 30;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase(), SUPPORT_WA = process.env.SUPPORT_WA || '';
const DAY = 864e5, LOG_DAYS = 3;
let db = { users: [], logs: [], templates: [], contacts: [], campaigns: [], requests: [], sessions: [], autoreplies: [], txns: [], plans: [
  { id: 'basic', name: 'الأساسية', price: '15,000 د.ع', days: 30, daily: 300, sessions: 1 },
  { id: 'pro', name: 'الاحترافية', price: '37,500 د.ع', days: 30, daily: 1500, sessions: 3 },
  { id: 'biz', name: 'الأعمال', price: '90,000 د.ع', days: 30, daily: 10000, sessions: 10 }] };
for (const f of [DB_FILE, DB_FILE + '.tmp']) { try { db = { ...db, ...JSON.parse(fs.readFileSync(f, 'utf8')) }; break; } catch {} }
for (const p of db.plans) if (/\$/.test(String(p.price))) p.price = (Math.round(parseFloat(String(p.price).replace(/[^\d.]/g, '')) * 1500 / 500) * 500).toLocaleString('en-US') + ' د.ع';   // ترحيل الأسعار من الدولار إلى الدينار
/* تخزين دائم اختياري في PostgreSQL (DATABASE_URL) — يحفظ كل البيانات كمستند واحد */
const PG_URL = process.env.DATABASE_URL || '';
let pool = null;
if (PG_URL) { const { Pool } = require('pg'); pool = new Pool({ connectionString: PG_URL, ssl: /localhost|127\.0\.0\.1/.test(PG_URL) ? false : { rejectUnauthorized: false }, max: 5 }); pool.on('error', e => console.error('pg:', e.message)); }
const INSTANCE = require('crypto').randomBytes(8).toString('hex'); let retired = false, ownerSet = false;   // أثناء النشر: النسخة الأحدث تملك القاعدة، والقديمة تتوقف عن الكتابة
const pgLoad = async () => { if (!pool) return; await pool.query('CREATE TABLE IF NOT EXISTS kv (k text PRIMARY KEY, v jsonb NOT NULL, at timestamptz DEFAULT now())');
  await pool.query("INSERT INTO kv(k,v,at) VALUES('owner',$1::jsonb,now()) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, at=now()", [JSON.stringify({ id: INSTANCE })]); ownerSet = true; const r = await pool.query("SELECT v FROM kv WHERE k='db'"); if (r.rows[0]) db = { ...db, ...r.rows[0].v }; else if (db.users.length) await pgSave();
  await pool.query('CREATE TABLE IF NOT EXISTS wa_logs (id text PRIMARY KEY, uid text, at timestamptz NOT NULL, d jsonb NOT NULL)'); await pool.query('CREATE INDEX IF NOT EXISTS wa_logs_uid_at_idx ON wa_logs (uid, at DESC)');
  if (db.logs.length) for (let i = 0; i < db.logs.length; i += 500) { const ch = db.logs.slice(i, i + 500); await pool.query('INSERT INTO wa_logs(id,uid,at,d) SELECT x->>\'id\', x->>\'uid\', (x->>\'at\')::timestamptz, x FROM jsonb_array_elements($1::jsonb) x ON CONFLICT (id) DO NOTHING', [JSON.stringify(ch)]); }   // ترحيل السجلات القديمة مرة واحدة
  db.logs = (await pool.query("SELECT d FROM (SELECT d, at FROM wa_logs WHERE at > now() - ($1 || ' days')::interval ORDER BY at DESC LIMIT 20000) q ORDER BY at ASC", [String(LOG_DAYS)])).rows.map(r => r.d); lastJ = ''; };
let pgBusy = Promise.resolve(); const pgSave = (j) => pgBusy = pgBusy.then(() => (retired ? Promise.resolve() : pool.query("INSERT INTO kv(k,v,at) SELECT 'db',$1::jsonb,now() WHERE COALESCE((SELECT v->>'id' FROM kv WHERE k='owner'),$2)=$2 ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, at=now()", [j || slim(), INSTANCE]))).catch(e => console.error('pg save failed:', e.message));
let t, lastJ = ''; const slim = () => { if (!pool) return JSON.stringify(db); const { logs, ...rest } = db; return JSON.stringify(rest); };   // مع Postgres: السجلات في جدول مستقل لا داخل المستند الكبير
const flush = () => { clearTimeout(t); let j; try { j = slim(); } catch (e) { console.error('stringify failed:', e.message); return; } if (j === lastJ) return; lastJ = j;
  try { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, j); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error('save failed:', e.message); } if (pool) return pgSave(j); };
/* حفظ جلسات واتساب (QR) داخل PostgreSQL ليبقى الربط بعد كل نشر */
async function pgAuthState(sid) {
  const { BufferJSON, initAuthCreds, proto } = await baileys();
  await pool.query('CREATE TABLE IF NOT EXISTS wa_auth (sid text, k text, v text, PRIMARY KEY (sid, k))');
  const rd = async k => { const r = await pool.query('SELECT v FROM wa_auth WHERE sid=$1 AND k=$2', [sid, k]); return r.rows[0] ? JSON.parse(r.rows[0].v, BufferJSON.reviver) : null; };
  const wr = (k, v) => pool.query('INSERT INTO wa_auth(sid,k,v) VALUES($1,$2,$3) ON CONFLICT (sid,k) DO UPDATE SET v=EXCLUDED.v', [sid, k, JSON.stringify(v, BufferJSON.replacer)]);
  const del = k => pool.query('DELETE FROM wa_auth WHERE sid=$1 AND k=$2', [sid, k]);
  const creds = (await rd('creds')) || initAuthCreds();
  return {
    state: { creds, keys: {
      get: async (type, ids) => { const out = {}; await Promise.all(ids.map(async i => { let v = await rd(type + '-' + i); if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v); out[i] = v; })); return out; },
      set: async data => { const jobs = []; for (const c in data) for (const i in data[c]) { const v = data[c][i]; jobs.push(v ? wr(c + '-' + i, v) : del(c + '-' + i)); } await Promise.all(jobs); } } },
    saveCreds: () => wr('creds', creds) };
}
const hasAuth = async sid => fs.existsSync(path.join(DIR, 'sessions', sid)) || (!!pool && (await pool.query("SELECT 1 FROM wa_auth WHERE sid=$1 AND k='creds'", [sid]).catch(() => ({ rows: [] }))).rows.length > 0);
const wipeAuth = async sid => { fs.rmSync(path.join(DIR, 'sessions', sid), { recursive: true, force: true }); if (pool) await pool.query('DELETE FROM wa_auth WHERE sid=$1', [sid]).catch(() => {}); };
const save = () => { clearTimeout(t); t = setTimeout(flush, 800); };
if (pool) setInterval(async () => {   // نسخة أحدث بدأت؟ أغلق اتصالات واتساب فوراً وحرّر الأقفال كي تتصل الجديدة بلا تعارض
  if (retired || !ownerSet) return; let r; try { r = await pool.query("SELECT v->>'id' AS id FROM kv WHERE k='owner'"); } catch { return; }
  const owner = r.rows[0]?.id; if (!owner || owner === INSTANCE) return;
  retired = true; console.log('نسخة أحدث من الخادم بدأت — تسليم الجلسات لها');
  for (const k of Object.keys(wa)) { const x = wa[k]; x.stopped = true; try { x.sock?.end(undefined); } catch {} x.sock = null; }
  try { lockClient?.release(true); } catch {} lockClient = null;
  setTimeout(() => process.exit(0), 1500);
}, 4000).unref?.();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { try { await flush(); } catch {} process.exit(0); });   // Render يرسل SIGTERM عند كل نشر: نحفظ فوراً
const PERSISTENT = DIR !== __dirname || !!pool;
const id = () => crypto.randomBytes(8).toString('hex');
const newKey = () => 'wps_' + crypto.randomBytes(20).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const digits = n => String(n || '').replace(/\D/g, '');
// تطبيع الأرقام للعراق: 0770... أو 770... → 964770... ؛ الأرقام الدولية الصريحة (+ أو 00 أو 964) تبقى كما هي
const norm = n => { const raw = String(n || '').trim(); let d = digits(raw); if (!d) return ''; if (raw.startsWith('+')) return d; if (d.startsWith('00')) return d.slice(2); if (d.startsWith('964')) return d; if (d.startsWith('0')) return '964' + d.replace(/^0+/, ''); if (d.length === 10 && d[0] === '7') return '964' + d; return d; };
const otps = {};          // `${uid}:${phone}` -> {code, exp}
const wa = {};            // sessionId -> runtime {sock,status,qr,phone,starting,stopped,contacts}
const fatal = m => Object.assign(new Error(m), { fatal: true });

/* ---------- المستخدمون والاشتراكات ---------- */
const ownerOf = u => u.parent ? db.users.find(x => x.id === u.parent) : u;
const todayStr = () => new Date().toISOString().slice(0, 10), monthStr = () => new Date().toISOString().slice(0, 7);
const planOf = p => p && ({ ...p, sessions: p.sessions || ({ basic: 1, pro: 3, biz: 10 }[p.id] || 1) });
const dc = {};   // عدّاد الرسائل اليومية المخزّن (بدل مسح السجل بالكامل عند كل طلب)
const dailyUsed = uid => { const d = todayStr(); let c = dc[uid]; if (!c || c.d !== d) c = dc[uid] = { d, n: db.logs.filter(l => l.uid === uid && l.ok && l.at.startsWith(d)).length }; return c.n; };
function subInfo(u) {
  const now = Date.now(), used = dailyUsed(u.id);
  if (u.banned) return { active: false, type: 'banned', name: 'موقوف', reason: 'الحساب موقوف' };
  if (u.role === 'admin') return { active: true, type: 'admin', name: 'مدير', used, limit: 1e9 };
  if (u.sub && new Date(u.sub.expires) > now) return { active: true, type: 'paid', name: db.plans.find(p => p.id === u.sub.plan)?.name || u.sub.plan, expires: u.sub.expires, used, limit: u.ovr?.daily > 0 ? u.ovr.daily : u.sub.daily, left: Math.ceil((new Date(u.sub.expires) - now) / DAY) };
  const ts = u.trialSent || 0, tl = new Date(u.trialEnds) > now;
  if (!u.sub && tl && ts < TRIAL_MSGS) return { active: true, type: 'trial', name: 'تجريبي', expires: u.trialEnds, used: ts, limit: TRIAL_MSGS, left: Math.ceil((new Date(u.trialEnds) - now) / DAY) };
  return { active: false, type: 'expired', name: 'منتهي', used: ts, limit: TRIAL_MSGS, reason: u.sub ? 'انتهى اشتراكك. جدّد الاشتراك للمتابعة' : (ts >= TRIAL_MSGS ? 'استهلكت رسائل الفترة التجريبية' : 'انتهت الفترة التجريبية') + '. فعّل اشتراكاً للمتابعة' };
}
function checkAccess(u) {
  const i = subInfo(u);
  if (!i.active) throw fatal(i.reason);
  if (i.type === 'paid' && i.used >= i.limit) throw fatal('تم تجاوز الحد اليومي لباقتك');
}
const maxSessions = o => { const i = subInfo(o); if (i.type === 'admin') return 50; if (o.ovr?.sessions > 0) return o.ovr.sessions; if (i.type === 'paid') return planOf(db.plans.find(p => p.id === o.sub.plan))?.sessions || 1; return 1; };
const maxContacts = o => { const i = subInfo(o); if (i.type === 'admin') return 1e6; if (o.ovr?.contacts > 0) return o.ovr.contacts; return i.type === 'paid' ? 20000 : 1000; };
/* الصلاحيات: مميزات الباقة + تجاوزات المدير لكل مشترك */
const FEATS = { api: 'الربط البرمجي (API)', otp: 'رموز التحقق OTP', campaigns: 'الحملات الجماعية', ai: 'الذكاء الاصطناعي', auto: 'الردود الآلية', extract: 'استخراج البيانات', subs: 'الحسابات الفرعية', webhook: 'Webhook' };
const allFeats = () => Object.fromEntries(Object.keys(FEATS).map(k => [k, true]));
const permsOf = o => { if (o.role === 'admin') return allFeats(); const i = subInfo(o); const p = i.type === 'paid' ? db.plans.find(p => p.id === o.sub.plan) : null; return { ...allFeats(), ...(p?.features || {}), ...(o.perms || {}) }; };
const can = (o, f) => !!permsOf(o)[f];
const need = f => (req, res, next) => can(req.owner, f) ? next() : res.status(403).json({ error: 'هذه الميزة غير متاحة في باقتك: ' + FEATS[f] });
const usageOf = u => { const m = monthStr(); if (!u.usage || u.usage.m !== m) u.usage = { m, msgs: 0, otp: 0 }; return u.usage; };

/* ---------- الذكاء الاصطناعي (OpenRouter) ---------- */
async function aiChat(ai, messages, temperature = 0.7) {
  if (!ai?.key) throw new Error('أدخل مفتاح OpenRouter في الإعدادات أولاً');
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + ai.key, 'Content-Type': 'application/json', 'X-Title': 'WP Sender' },
    body: JSON.stringify({ model: ai.model || 'meta-llama/llama-3.1-8b-instruct:free', messages, temperature }), signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || 'فشل الاتصال بالذكاء الاصطناعي (' + r.status + ')');
  const txt = (j.choices?.[0]?.message?.content || '').trim();
  if (!txt) throw new Error('رد فارغ من النموذج');
  return txt;
}
const aiRewrite = (o, text, strength = 50) => aiChat(o.ai, [
  { role: 'system', content: 'أنت مساعد يعيد صياغة رسائل واتساب لتجنب تشابه الرسائل. حافظ على نفس المعنى واللغة وأي روابط أو أرقام أو أسماء. قوة التغيير: ' + strength + '% (0 تغيير طفيف جداً، 100 إعادة صياغة كاملة). أعد النص المعاد صياغته فقط بدون أي شرح أو علامات اقتباس.' },
  { role: 'user', content: text }], 0.4 + strength / 150);

/* ---------- WhatsApp (Baileys) ---------- */
const wr = sid => (wa[sid] ||= { status: 'idle', qr: null, sock: null, phone: null, contacts: new Map() });
const lastReply = {}, convo = {};
function fireWebhook(o, payload) {
  const w = o.webhook; if (!w?.url || !can(o, 'webhook')) return;
  fetch(w.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': w.secret || '' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000) }).catch(() => {});
}
const seenMsg = new Set();
// توحيد النص للمقارنة الدقيقة: أرقام عربية/فارسية → إنجليزية، حذف التشكيل والتطويل، توحيد الألف والياء والتاء المربوطة، حذف علامات الترقيم الطرفية
const normText = t => String(t || '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d))
  .replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').toLowerCase()
  .replace(/^[\s.,،!؟?:;"'*_~\-]+|[\s.,،!؟?:;"'*_~\-]+$/g, '').replace(/\s+/g, ' ');
async function onIncoming(rec, sock, m) {
  const jid = m.key?.remoteJid; if (!jid || m.key.fromMe || !m.message || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@broadcast')) return;
  let mm = m.message; for (let i = 0; i < 3; i++) { const inner = mm.ephemeralMessage?.message || mm.viewOnceMessage?.message || mm.viewOnceMessageV2?.message || mm.documentWithCaptionMessage?.message; if (!inner) break; mm = inner; }
  const text = mm.conversation || mm.extendedTextMessage?.text || mm.imageMessage?.caption || mm.videoMessage?.caption || mm.documentMessage?.caption || mm.buttonsResponseMessage?.selectedDisplayText || mm.templateButtonReplyMessage?.selectedDisplayText || mm.listResponseMessage?.title || '';
  const o = db.users.find(u => u.id === rec.uid); if (!o) return;
  const phone = digits((m.key.remoteJidAlt || jid).split('@')[0].split(':')[0]);
  fireWebhook(o, { event: 'message', session: rec.id, from: phone, name: m.pushName || '', text, at: new Date().toISOString() });
  if (!text.trim()) return;
  const now = Date.now(); if (m.key.id && seenMsg.has(m.key.id)) return; if (m.key.id) { seenMsg.add(m.key.id); if (seenMsg.size > 5000) seenMsg.clear(); }
  let reply = null;
  const low = normText(text);
  const rules = (can(o, 'auto') ? db.autoreplies : []).filter(r => r.uid === o.id && r.active && (!r.sid || r.sid === rec.id));
  const hit = r => r.keywords.some(k => { const n = normText(k); return n && (r.match === 'exact' ? low === n : low.includes(n)); });
  const rule = rules.find(r => r.match === 'exact' && hit(r)) || rules.find(r => r.match !== 'exact' && hit(r));   // التطابق التام له الأولوية
  if (rule) reply = rule.reply.replace(/\{name\}/g, m.pushName || '');
  if (!reply && now - (lastReply[jid] || 0) < 3000) return;   // تهدئة الذكاء الاصطناعي فقط، أما الأوامر فتُنفَّذ دائماً
  lastReply[jid] = now;
  if (!reply && o.bot?.enabled && o.ai?.key && can(o, 'ai') && (!o.bot.sid || o.bot.sid === rec.id)) {
    const h = (convo[jid] ||= []); h.push({ role: 'user', content: text }); if (h.length > 8) h.splice(0, h.length - 8);
    try { reply = await aiChat(o.ai, [{ role: 'system', content: o.bot.prompt || 'أنت مساعد خدمة عملاء ودود. أجب باختصار وبنفس لغة العميل.' }, ...h]); h.push({ role: 'assistant', content: reply }); }
    catch (e) { console.error('bot:', e.message); }
  }
  if (!reply) return;
  try { checkAccess(o); await sock.sendMessage(jid, { text: reply }); logSend(o, o, rec, phone, reply, 'auto', true); } catch (e) { console.error('auto reply:', e.message); }
}
/* قفل في PostgreSQL: نسخة واحدة فقط من الخادم تتصل بكل جلسة واتساب.
   أثناء النشر على Render تعمل النسخة القديمة والجديدة معاً لدقائق؛ اتصالهما بنفس الجلسة يُفسد مفاتيح التشفير ويسبب "في انتظار هذه الرسالة". */
let lockClient = null;
const acquireLock = async sid => {
  if (!pool) return true;
  try {
    if (!lockClient) { const c = await pool.connect(); c.on('error', () => { try { c.release(true); } catch {} lockClient = null; for (const k of Object.keys(wa)) wa[k].locked = false; }); lockClient = c; }
    const r = await lockClient.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', ['wa:' + sid]); return !!r.rows[0]?.ok;
  } catch (e) { console.error('lock:', e.message); lockClient = null; return true; }
};
async function startWA(sid) {
  const rec = db.sessions.find(s => s.id === sid); if (!rec) throw new Error('الجلسة غير موجودة');
  const s = wr(sid);
  if (retired || s.sock || s.starting) return;
  s.starting = true; s.stopped = false;
  try {
    if (!s.locked) { if (!(await acquireLock(sid))) { s.status = 'connecting'; if (!s.retryT) { console.log('جلسة', sid, 'مقفلة بنسخة أخرى من الخادم، إعادة المحاولة بعد 5 ث'); s.retryT = setTimeout(() => { s.retryT = null; startWA(sid).catch(() => {}); }, 5000); } return; } s.locked = true; }
    const dir = path.join(DIR, 'sessions', sid);
    const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } = await baileys();
    const { state, saveCreds } = pool ? await pgAuthState(sid) : await useMultiFileAuthState(dir);
    let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
    s.sent = s.sent || new Map(); s.jids = s.jids || new Map();
    const retryMap = new Map(); const msgRetryCounterCache = { get: k => retryMap.get(k), set: (k, v) => { retryMap.set(k, v); if (retryMap.size > 5000) retryMap.delete(retryMap.keys().next().value); }, del: k => retryMap.delete(k), flushAll: () => retryMap.clear() };
    const sock = makeWASocket({ ...(version ? { version } : {}), auth: typeof makeCacheableSignalKeyStore === 'function' ? { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) } : state, logger: pino({ level: 'silent' }), browser: ['WP Sender', 'Chrome', '1.0'], syncFullHistory: false,
      markOnlineOnConnect: false, generateHighQualityLinkPreview: false, keepAliveIntervalMs: 25000, defaultQueryTimeoutMs: 60000, retryRequestDelayMs: 250, maxMsgRetryCount: 5, msgRetryCounterCache,
      getMessage: async key => s.sent.get(key.id) || undefined });   // يتيح إعادة إرسال الرسالة تلقائياً عند فشل فك التشفير عند المستلم ("في انتظار هذه الرسالة")
    s.sock = sock; s.status = 'connecting';
    sock.ev.on('creds.update', saveCreds);
    s.lid = s.lid || new Map();   // LID -> رقم الهاتف
    const addC = list => (list || []).forEach(c => {
      const pn = [c.id, c.phoneNumber, c.jid].find(x => /@s\.whatsapp\.net$/.test(x || '')), lid = [c.lid, c.id].find(x => /@lid$/.test(x || ''));
      if (pn && lid) s.lid.set(lid, pn); else if (lid && c.phoneNumber) s.lid.set(lid, String(c.phoneNumber).includes('@') ? c.phoneNumber : digits(c.phoneNumber) + '@s.whatsapp.net');
      if (pn) s.contacts.set(pn, c.name || c.notify || c.verifiedName || s.contacts.get(pn) || '');
    });
    sock.ev.on('lid-mapping.update', m => { try { for (const [l, p] of Object.entries(m || {})) s.lid.set(l, p); } catch {} });
    sock.ev.on('contacts.upsert', addC); sock.ev.on('contacts.update', addC);
    sock.ev.on('messaging-history.set', h => addC(h.contacts));
    sock.ev.on('messages.upsert', async ({ messages, type }) => { if (type !== 'notify') return; for (const m of messages) { try { await onIncoming(rec, sock, m); } catch (e) { console.error('incoming:', e.message); } } });
    sock.ev.on('connection.update', async u => {
      if (u.qr) { s.qr = await QR.toDataURL(u.qr); s.status = 'qr'; }
      if (u.connection === 'open') { s.status = 'connected'; s.qr = null; s.phone = sock.user.id.split(':')[0]; rec.phone = s.phone; save(); }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode, was = s.status === 'connected';
        console.log('wa close', sid, 'code', code, u.lastDisconnect?.error?.message || '');
        s.sock = null; s.status = 'idle'; s.qr = null;
        { const R = { 401: 'تم تسجيل الخروج من واتساب (من الهاتف أو بقرار واتساب)', 403: 'واتساب قيّد الحساب/الرقم', 408: 'انتهت مهلة الاتصال', 411: 'مشكلة في مزامنة الجلسة', 428: 'أُغلق الاتصال', 440: 'استُبدل الاتصال من جهاز/نسخة أخرى', 500: 'جلسة تالفة', 515: 'إعادة تشغيل مطلوبة من واتساب' }; rec.lastClose = { code: code || 0, why: R[code] || ('سبب غير معروف' + (code ? ' (' + code + ')' : '')), at: new Date().toISOString() }; console.error('انقطاع الجلسة', sid, rec.lastClose.code, rec.lastClose.why); save(); }
        if (s.stopped) return;
        const conflict = /conflict|replaced/i.test(u.lastDisconnect?.error?.message || '');
        if (retired) return;
        if (code === DisconnectReason.loggedOut && conflict) { console.error('الجلسة', sid, 'تعارض اتصال (conflict) — لن نحذف المفاتيح، إعادة المحاولة بعد 20 ث'); setTimeout(() => startWA(sid).catch(() => {}), 20000); }
        else if (code === DisconnectReason.loggedOut) { await wipeAuth(sid); s.phone = null; rec.phone = null; save(); notifyDown(rec, 'تم تسجيل الخروج من الجلسة'); }
        else if (code === DisconnectReason.connectionReplaced) { console.error('الجلسة', sid, 'استُبدل اتصالها من جهاز/نسخة أخرى — انتظار 90 ث قبل إعادة المحاولة'); setTimeout(() => startWA(sid).catch(() => {}), 90000); }   // لا نتصارع مع النسخة الأخرى
        else { if (was) notifyDown(rec, 'انقطع اتصال الجلسة وجارٍ إعادة الاتصال'); setTimeout(() => startWA(sid).catch(() => {}), 3000); }
      }
    });
  } finally { s.starting = false; }
}
async function stopWA(sid, logout) {
  const s = wr(sid); s.stopped = true;
  if (s.sock) { try { logout ? await s.sock.logout() : s.sock.end(undefined); } catch {} }
  s.sock = null; s.status = 'idle'; s.qr = null; if (logout) s.phone = null;
}
function notifyDown(rec, msg) {
  const o = db.users.find(u => u.id === rec.uid); if (!o?.notifyPhone) return;
  const other = db.sessions.find(x => x.uid === o.id && x.id !== rec.id && wa[x.id]?.status === 'connected'); if (!other) return;
  wa[other.id].sock.sendMessage(norm(o.notifyPhone) + '@s.whatsapp.net', { text: `⚠️ WP Sender: ${msg} (${rec.name}${rec.phone ? ' • ' + rec.phone : ''})` }).catch(() => {});
}
function pickSession(o, sid) {
  const mine = db.sessions.filter(s => s.uid === o.id);
  let rec = sid && mine.find(s => s.id === sid);
  if (sid && !rec) throw fatal('الجلسة المحددة غير موجودة');
  if (rec && wa[rec.id]?.status !== 'connected') throw fatal('الجلسة المحددة غير متصلة');
  rec ||= mine.filter(s => wa[s.id]?.status === 'connected').sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0))[0];
  if (!rec) throw fatal('واتساب غير مربوط. اربط رقماً عبر QR أولاً');
  return rec;
}
const jidOf = n => norm(n) + '@s.whatsapp.net';
function logSend(o, by, rec, to, text, type, ok, err) {
  const log = { id: id(), uid: o.id, by: by.id, sid: rec.id, sname: rec.name, to: norm(to), text, type, at: new Date().toISOString(), ok, err };
  db.logs.push(log); if (db.logs.length > 20000) db.logs.shift();
  if (pool && !retired) pool.query('INSERT INTO wa_logs(id,uid,at,d) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT (id) DO NOTHING', [log.id, log.uid, log.at, JSON.stringify(log)]).catch(e => console.error('log save:', e.message));
  if (ok) { const dcc = dc[o.id]; if (dcc && dcc.d === todayStr()) dcc.n++; rec.sent = (rec.sent || 0) + 1; rec.lastAt = log.at; if (subInfo(o).type === 'trial') o.trialSent = (o.trialSent || 0) + 1; } else rec.failed = (rec.failed || 0) + 1;
  save(); return log;
}
// إرسال متسلسل لكل جلسة (يمنع تعارض التشفير) + التحقق من الرقم + حفظ الرسالة لإعادة الإرسال
async function resolveJid(s, to) {
  const n = norm(to); if (!n) throw new Error('رقم غير صالح');
  const c = s.jids.get(n); if (c && Date.now() - c.at < (c.jid ? 864e5 : 36e5)) { if (!c.jid) throw new Error('هذا الرقم غير مسجّل في واتساب'); return c.jid; }
  let jid = n + '@s.whatsapp.net';
  try { const r = await Promise.race([s.sock.onWhatsApp(n), sleep(8000).then(() => null)]); if (Array.isArray(r)) { if (r[0]?.exists) jid = r[0].jid || jid; else { s.jids.set(n, { jid: '', at: Date.now() }); throw new Error('هذا الرقم غير مسجّل في واتساب'); } } }
  catch (e) { if (/غير مسجّل/.test(e.message)) throw e; }
  s.jids.set(n, { jid, at: Date.now() }); if (s.jids.size > 20000) s.jids.delete(s.jids.keys().next().value);
  return jid;
}
function rawSend(s, to, text, type) {
  const run = async () => {
    if (!s.sock || s.status !== 'connected') throw fatal('الجلسة غير متصلة');
    const jid = await resolveJid(s, to);
    const sent = await s.sock.sendMessage(jid, { text });
    if (sent?.key?.id) { s.sent.set(sent.key.id, sent.message); if (s.sent.size > 3000) s.sent.delete(s.sent.keys().next().value); }
    if (type !== 'campaign') await sleep(350);   // فاصل قصير بين رسائل الـ API لسلامة الجلسة
    return sent;
  };
  const p = (s.q || Promise.resolve()).then(run, run); s.q = p.catch(() => {}); return p;
}
async function sendWA(o, by, to, text, { type = 'api', sid } = {}) {
  checkAccess(o);
  if (by.parent) {                       // حساب فرعي: حدود شهرية
    const u = usageOf(by), L = by.limits || {};
    if (by.disabled) throw fatal('الحساب الفرعي موقوف');
    if (type === 'otp' ? (L.otp > 0 && u.otp >= L.otp) : (L.msgs > 0 && u.msgs >= L.msgs)) throw fatal('تم تجاوز الحد الشهري للحساب الفرعي');
    if (type === 'otp' ? !(L.otp > 0) : !(L.msgs > 0)) throw fatal('هذه الميزة غير مسموحة لهذا الحساب الفرعي');
  }
  const rec = pickSession(o, sid), s = wa[rec.id];
  let ok = true, err; try { await rawSend(s, to, text, type); } catch (e) { ok = false; err = e.message; }
  const log = logSend(o, by, rec, to, text, type, ok, err);
  if (ok && by.parent) { const u = usageOf(by); type === 'otp' ? u.otp++ : u.msgs++; }
  if (!ok) throw new Error(err);
  return log;
}

/* ---------- الحملات ---------- */
const running = new Set();
const pickMsg = c => c.messages[Math.floor(Math.random() * c.messages.length)];
const fill = (t, r) => t.replace(/\{name\}/g, r.name || '');
async function runCampaign(c) {
  if (running.has(c.id)) return; running.add(c.id);
  try {
    const o = db.users.find(u => u.id === c.uid), by = db.users.find(u => u.id === c.by) || o;
    while (c.status === 'running' && c.idx < c.recipients.length) {
      const r = c.recipients[c.idx]; let msg = fill(pickMsg(c), r);
      if (c.ai && o.ai?.key && can(o, 'ai')) { try { msg = await aiRewrite(o, msg, o.ai.strength ?? 50); } catch {} }
      try { await sendWA(o, by, r.phone, msg, { type: 'campaign', sid: c.sid }); c.sent++; }
      catch (e) { if (e.fatal) { c.status = 'paused'; c.err = e.message; save(); break; } c.failed++; c.err = e.message; }
      c.idx++; save();
      if (c.batch > 0 && c.idx % c.batch === 0 && c.idx < c.recipients.length) await sleep(c.batchPause * 1000);
      await sleep((c.delayMin + Math.random() * Math.max(0, c.delayMax - c.delayMin)) * 1000);
    }
    if (c.status === 'running') { c.status = 'done'; c.doneAt = new Date().toISOString(); }
    save();
  } catch (e) { console.error('campaign:', e); c.status = 'paused'; c.err = e.message; save(); }
  finally { running.delete(c.id); }
}
setInterval(() => { for (const c of db.campaigns) if (c.status === 'scheduled' && new Date(c.scheduledAt) <= Date.now()) { c.status = 'running'; save(); runCampaign(c); } }, 15000);
setInterval(() => { const lim = Date.now() - LOG_DAYS * DAY; const n = db.logs.length; db.logs = db.logs.filter(l => new Date(l.at).getTime() > lim); if (pool && !retired) pool.query('DELETE FROM wa_logs WHERE at < $1', [new Date(lim).toISOString()]).catch(() => {}); if (db.logs.length !== n) save(); }, 36e5);

/* ---------- Express ---------- */
const app = express();
try { app.use(require('compression')()); } catch { console.warn('compression غير مثبّتة'); }
app.use((req, res, next) => { res.set('Access-Control-Expose-Headers', 'X-Token'); next(); });
app.use(express.json({ limit: '30mb' }));
app.get('/healthz', (req, res) => { res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }); res.json({ ok: true, users: db.users.length, sessions: db.sessions.length, connected: db.sessions.filter(x => wa[x.id]?.status === 'connected').length, store: pool ? 'postgres' : (DIR !== __dirname ? 'disk' : 'ephemeral'), up: Math.round(process.uptime()) }); });
app.get(['/admin', '/admin/', '/panel', '/dashboard'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public'), { etag: true, setHeaders: (res, p) => res.setHeader('Cache-Control', /\.html$/.test(p) ? 'no-cache' : 'public, max-age=3600, stale-while-revalidate=86400') }));
const wrap = f => (req, res) => Promise.resolve(f(req, res)).catch(e => res.status(400).json({ error: e.message }));

const auth = (req, res, next) => {
  const ok = u => {
    if (!u) return false; req.user = u; req.owner = ownerOf(u); if (!req.owner) return false; return true;
  };
  const key = req.headers['x-api-key'];
  if (key) { if (ok(db.users.find(u => u.apiKey === key))) return chk(); return res.status(401).json({ error: 'مفتاح API غير صالح' }); }
  try { const p = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET); if (!ok(db.users.find(u => u.id === p.id))) throw 0; if (p.exp - Date.now() / 1000 < 330 * 86400) res.set('X-Token', tok(req.user)); return chk(); }
  catch { return res.status(401).json({ error: 'غير مصرح' }); }
  function chk() {
    if ((req.owner.banned && req.owner.role !== 'admin' && req.path !== '/api/me') || req.user.disabled) return res.status(403).json({ error: req.user.disabled ? 'الحساب الفرعي موقوف' : 'الحساب موقوف' });
    next();
  }
};
const mainOnly = (req, res, next) => req.user.parent ? res.status(403).json({ error: 'غير متاح للحسابات الفرعية' }) : next();
const apiGate = (req, res, next) => (!req.headers['x-api-key'] || can(req.owner, 'api')) ? next() : res.status(403).json({ error: 'الربط البرمجي (API) غير متاح في باقتك' });
const pub = u => { const o = ownerOf(u) || u; return { id: u.id, name: u.name, email: u.email, phone: u.phone || '', role: u.role, isSub: !!u.parent, apiKey: u.apiKey, wallet: u.parent ? 0 : Math.round(u.wallet || 0), sub: subInfo(o), perms: permsOf(o), limits: u.limits || null }; };
const tok = u => jwt.sign({ id: u.id }, SECRET, { expiresIn: '360d' });

app.post('/api/auth/register', wrap(async (req, res) => {
  const { name, email, password } = req.body, phone = norm(req.body.phone);
  if (!name || !email || !password || password.length < 6) throw new Error('أكمل البيانات (كلمة المرور 6 أحرف على الأقل)');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error('البريد الإلكتروني غير صالح');
  if (db.users.find(u => u.email === email.trim().toLowerCase())) throw new Error('البريد مسجل مسبقاً');
  const u = { id: id(), name: String(name).trim().slice(0, 80), email: email.trim().toLowerCase(), phone: phone ? '+' + phone : '', pass: await bcrypt.hash(password, 10), role: (ADMIN_EMAIL ? email.trim().toLowerCase() === ADMIN_EMAIL : !db.users.length) ? 'admin' : 'user', trialEnds: new Date(Date.now() + TRIAL_DAYS * DAY).toISOString(), trialSent: 0, apiKey: newKey(), at: new Date().toISOString(), wallet: 0 };
  db.users.push(u); save(); res.json({ token: tok(u), user: pub(u) });
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const u = db.users.find(u => u.email === (req.body.email || '').trim().toLowerCase());
  if (!u || !(await bcrypt.compare(req.body.password || '', u.pass))) throw new Error('بيانات الدخول غير صحيحة');
  if (req.body.kind === 'sub' && !u.parent) throw new Error('هذا حساب رئيسي. اختر تبويب "الحساب الرئيسي"');
  if (req.body.kind === 'main' && u.parent) throw new Error('هذا حساب فرعي. اختر تبويب "حساب فرعي"');
  if (u.disabled) throw new Error('الحساب الفرعي موقوف');
  res.json({ token: tok(u), user: pub(u) });
}));
const resets = {};
app.post('/api/auth/forgot', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), u = db.users.find(x => x.email === email), msg = 'إذا كان الحساب موجوداً ومسجّلاً برقم هاتف فسيصله رمز عبر واتساب خلال لحظات. إن لم يصلك، تواصل مع الدعم.';
  if (resets[email] && Date.now() - resets[email].at < 60e3) throw new Error('انتظر دقيقة قبل طلب رمز جديد');
  if (u && u.phone) {
    resets[email] = { code: String(crypto.randomInt(100000, 999999)), exp: Date.now() + 10 * 60e3, tries: 0, at: Date.now() };
    let rec; for (const a of db.users.filter(x => x.role === 'admin')) { rec = db.sessions.find(s => s.uid === a.id && wa[s.id]?.status === 'connected'); if (rec) break; }
    if (rec) wa[rec.id].sock.sendMessage(jidOf(u.phone), { text: `🔐 رمز استعادة كلمة المرور: ${resets[email].code}\nصالح لمدة 10 دقائق. لا تشاركه مع أحد.` }).catch(() => {});
  }
  res.json({ ok: true, message: msg });
}));
app.post('/api/auth/reset', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), r = resets[email], u = db.users.find(x => x.email === email);
  if (!r || !u || r.exp < Date.now()) throw new Error('الرمز غير صالح أو منتهي');
  if (++r.tries > 5) { delete resets[email]; throw new Error('محاولات كثيرة. اطلب رمزاً جديداً'); }
  if (String(req.body.code) !== r.code) throw new Error('الرمز غير صحيح');
  if (!req.body.password || req.body.password.length < 6) throw new Error('كلمة المرور 6 أحرف على الأقل');
  u.pass = await bcrypt.hash(req.body.password, 10); delete resets[email]; save(); res.json({ token: tok(u), user: pub(u) });
}));
app.get('/api/me', auth, (req, res) => res.json(pub(req.user)));
app.post('/api/key/regen', auth, (req, res) => { req.user.apiKey = newKey(); save(); res.json({ apiKey: req.user.apiKey }); });
app.post('/api/me/password', auth, wrap(async (req, res) => {
  const { old, next } = req.body; if (!next || next.length < 6) throw new Error('كلمة المرور الجديدة 6 أحرف على الأقل');
  if (!(await bcrypt.compare(old || '', req.user.pass))) throw new Error('كلمة المرور الحالية غير صحيحة');
  req.user.pass = await bcrypt.hash(next, 10); save(); res.json({ ok: true });
}));

/* ---------- الإعدادات ---------- */
const mask = k => k ? '••••' + k.slice(-4) : '';
const BAN = { delayMin: 4, delayMax: 9, batch: 20, batchPause: 60 };
const badUrl = u => { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return true; const h = x.hostname; return h === 'localhost' || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(h) || h.endsWith('.local') || h === '[::1]'; } catch { return true; } };
app.get('/api/settings', auth, (req, res) => {
  const u = req.user, o = req.owner;
  res.json({ name: u.name, email: u.email, phone: u.phone || '', notifyPhone: o.notifyPhone || '', ai: { provider: 'openrouter', model: o.ai?.model || '', strength: o.ai?.strength ?? 50, hasKey: !!o.ai?.key, keyMask: mask(o.ai?.key) }, ban: { ...BAN, ...(o.ban || {}) }, webhook: o.webhook || { url: '', secret: '' }, meta: { phoneId: o.meta?.phoneId || '', template: o.meta?.template || '', lang: o.meta?.lang || 'ar', hasToken: !!o.meta?.token, tokenMask: mask(o.meta?.token) }, bot: { enabled: false, prompt: '', sid: '', ...(o.bot || {}) } });
});
app.post('/api/settings', auth, wrap(async (req, res) => {
  const b = req.body, u = req.user, o = req.owner, main = !u.parent;
  if (typeof b.name === 'string' && b.name.trim()) u.name = b.name.trim().slice(0, 80);
  if (typeof b.phone === 'string') u.phone = b.phone.slice(0, 30);
  if (main) {
    if (typeof b.notifyPhone === 'string') u.notifyPhone = b.notifyPhone.slice(0, 30);
    if (b.ai) { o.ai ||= {}; if (typeof b.ai.model === 'string') o.ai.model = b.ai.model.trim(); if (b.ai.strength != null) o.ai.strength = Math.min(100, Math.max(0, +b.ai.strength || 0)); if (b.ai.key && !String(b.ai.key).startsWith('••••')) o.ai.key = String(b.ai.key).trim(); }
    if (b.ban) { const x = b.ban; o.ban = { delayMin: Math.max(1, +x.delayMin || BAN.delayMin), delayMax: Math.max(+x.delayMin || 1, +x.delayMax || BAN.delayMax), batch: Math.max(0, +x.batch || 0), batchPause: Math.max(0, +x.batchPause || 0) }; }
    if (b.webhook) { if (!can(o, 'webhook')) throw new Error('Webhook غير متاح في باقتك'); const w = b.webhook; if (w.url && badUrl(w.url)) throw new Error('رابط Webhook غير صالح (يجب أن يكون http/https عاماً)'); o.webhook = { url: (w.url || '').trim(), secret: (w.secret || '').slice(0, 100) }; }
    if (b.meta) { const x = b.meta; o.meta ||= {}; if (typeof x.phoneId === 'string') o.meta.phoneId = x.phoneId.replace(/\D/g, '').slice(0, 30); if (typeof x.template === 'string') o.meta.template = x.template.trim().slice(0, 100); if (typeof x.lang === 'string') o.meta.lang = x.lang.trim().slice(0, 10) || 'ar'; if (x.token && !String(x.token).startsWith('••••')) o.meta.token = String(x.token).trim().slice(0, 600); if (x.clear) delete o.meta; }
    if (b.bot && can(o, 'ai')) o.bot = { enabled: !!b.bot.enabled, prompt: String(b.bot.prompt || '').slice(0, 2000), sid: b.bot.sid || '' };
  }
  save(); res.json({ ok: true });
}));
app.post('/api/ai/test', auth, need('ai'), wrap(async (req, res) => { const t0 = Date.now(); const r = await aiChat(req.owner.ai, [{ role: 'user', content: 'قل: تم الاتصال' }], 0); res.json({ ok: true, reply: r.slice(0, 100), ms: Date.now() - t0 }); }));

/* ---------- الجلسات (واتساب) ---------- */
const sessView = r => { const s = wa[r.id] || {}; return { id: r.id, name: r.name, isDefault: !!r.isDefault, at: r.at, status: s.status || 'idle', qr: s.qr || null, phone: s.phone || r.phone || null, sent: r.sent || 0, failed: r.failed || 0, lastAt: r.lastAt || null, lastClose: r.lastClose || null }; };
const mySess = (req, sid) => { const r = db.sessions.find(s => s.id === sid && s.uid === req.owner.id); if (!r) throw new Error('الجلسة غير موجودة'); return r; };
app.get('/api/sessions', auth, (req, res) => res.json({ max: maxSessions(req.owner), items: db.sessions.filter(s => s.uid === req.owner.id).map(sessView) }));
app.post('/api/sessions', auth, mainOnly, wrap(async (req, res) => {
  const mine = db.sessions.filter(s => s.uid === req.owner.id);
  if (mine.length >= maxSessions(req.owner)) throw new Error('وصلت للحد الأقصى للجلسات في باقتك (' + maxSessions(req.owner) + ')');
  const r = { id: id(), uid: req.owner.id, name: String(req.body.name || '').trim().slice(0, 40) || 'جلسة ' + (mine.length + 1), isDefault: !mine.length, at: new Date().toISOString(), sent: 0, failed: 0 };
  db.sessions.push(r); save(); startWA(r.id).catch(e => console.error('startWA:', e.message)); res.json(sessView(r));
}));
app.post('/api/sessions/:sid/connect', auth, mainOnly, wrap(async (req, res) => { const r = mySess(req, req.params.sid); startWA(r.id).catch(e => console.error('startWA:', e.message)); await sleep(300); res.json(sessView(r)); }));
app.post('/api/sessions/:sid/stop', auth, mainOnly, wrap(async (req, res) => { const r = mySess(req, req.params.sid); await stopWA(r.id, false); res.json(sessView(r)); }));
app.post('/api/sessions/:sid/logout', auth, mainOnly, wrap(async (req, res) => { const r = mySess(req, req.params.sid); await stopWA(r.id, true); await wipeAuth(r.id); r.phone = null; save(); res.json(sessView(r)); }));
app.post('/api/sessions/:sid/default', auth, mainOnly, wrap(async (req, res) => { const r = mySess(req, req.params.sid); db.sessions.forEach(s => s.uid === r.uid && (s.isDefault = s.id === r.id)); save(); res.json({ ok: true }); }));
app.post('/api/sessions/:sid/rename', auth, mainOnly, wrap(async (req, res) => { const r = mySess(req, req.params.sid); r.name = String(req.body.name || '').trim().slice(0, 40) || r.name; save(); res.json({ ok: true }); }));
app.delete('/api/sessions/:sid', auth, mainOnly, wrap(async (req, res) => {
  const r = mySess(req, req.params.sid); await stopWA(r.id, true); await wipeAuth(r.id);
  db.sessions = db.sessions.filter(s => s.id !== r.id); delete wa[r.id];
  if (r.isDefault) { const n = db.sessions.find(s => s.uid === r.uid); if (n) n.isDefault = true; }
  save(); res.json({ ok: true });
}));

/* ---------- الإرسال ---------- */
app.post(['/api/send', '/api/messages/send'], auth, apiGate, wrap(async (req, res) => {
  const to = req.body.to || req.body.phone || req.body.number, message = req.body.message || req.body.text; if (!to || !message) throw new Error('to (أو phone) و message مطلوبان');
  const l = await sendWA(req.owner, req.user, to, message, { sid: req.body.session }); res.json({ success: true, id: l.id });
}));
async function sendMetaOtp(m, to, code) {
  const r = await fetch(`https://graph.facebook.com/v21.0/${m.phoneId}/messages`, { method: 'POST', headers: { Authorization: 'Bearer ' + m.token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ messaging_product: 'whatsapp', to: norm(to), type: 'template', template: { name: m.template, language: { code: m.lang || 'ar' }, components: [
      { type: 'body', parameters: [{ type: 'text', text: code }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }] } }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Meta: ' + (j.error?.message || r.status));
  return j;
}
app.post('/api/otp/send', auth, need('otp'), apiGate, wrap(async (req, res) => {
  const to = req.body.to || req.body.phone, { message } = req.body; if (!to) throw new Error('to مطلوب');
  const code = String(crypto.randomInt(100000, 999999));
  const mine = db.templates.filter(t => t.uid === req.owner.id), ref = String(req.body.template || '').trim();
  const picked = ref && (mine.find(t => t.id === ref) || mine.find(t => t.name === ref));
  if (ref && !picked && !message) throw new Error('القالب غير موجود');
  const tpl = message || picked?.body || (mine.find(t => t.isDefault)?.body) || 'رمز التحقق الخاص بك: {OTP} هذا الرمز سينتهي خلال 5 دقائق.';
  if (!tpl.includes('{OTP}')) throw new Error('يجب أن تتضمن الرسالة {OTP}');
  otps[req.owner.id + ':' + norm(to)] = { code, exp: Date.now() + 5 * 60e3 };
  const text = tpl.replace(/\{OTP\}/g, code), mt = req.owner.meta;
  if (mt?.phoneId && mt?.token && mt?.template && req.body.channel !== 'whatsapp') {   // قالب مصادقة رسمي من Meta (فيه زر "نسخ الرمز")
    try { await sendMetaOtp(mt, to, code); logSend(req.owner, req.user, { id: 'meta', name: 'Meta Cloud API' }, to, text, 'otp', true); return res.json({ success: true, expires_in: 300, channel: 'meta' }); }
    catch (e) { logSend(req.owner, req.user, { id: 'meta', name: 'Meta Cloud API' }, to, text, 'otp', false, e.message); console.error('meta otp:', e.message); if (req.body.fallback === false) throw e; }   // عند الفشل نرسل نصاً عادياً عبر واتساب
  }
  await sendWA(req.owner, req.user, to, text, { type: 'otp', sid: req.body.session }); res.json({ success: true, expires_in: 300 });
}));
app.post('/api/otp/verify', auth, need('otp'), apiGate, (req, res) => {
  const k = req.owner.id + ':' + norm(req.body.to || req.body.phone || req.body.number), o = otps[k];
  if (!o || o.exp < Date.now()) return res.json({ valid: false, reason: 'expired' });
  if (o.code !== String(req.body.code)) return res.json({ valid: false, reason: 'wrong_code' });
  delete otps[k]; res.json({ valid: true });
});
app.get('/api/otp/template', auth, (req, res) => res.json({ body: db.templates.find(t => t.uid === req.owner.id && t.isDefault)?.body || '' }));
app.post('/api/otp/template', auth, mainOnly, wrap(async (req, res) => {   // متوافق مع النسخة القديمة: يضبط القالب الافتراضي
  const body = String(req.body.body || '').trim().slice(0, 500);
  db.templates = db.templates.filter(t => !(t.uid === req.owner.id && t.isDefault));
  if (body) { if (!body.includes('{OTP}')) throw new Error('يجب أن يتضمن القالب {OTP}'); db.templates.push({ id: id(), uid: req.owner.id, name: 'القالب الافتراضي', body, isDefault: true }); }
  save(); res.json({ ok: true });
}));
const tplView = t => ({ id: t.id, name: t.name, body: t.body, isDefault: !!t.isDefault });
app.get('/api/otp/templates', auth, (req, res) => res.json(db.templates.filter(t => t.uid === req.owner.id).map(tplView)));
app.post('/api/otp/templates', auth, mainOnly, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60), body = String(req.body.body || '').trim().slice(0, 500);
  if (!name) throw new Error('اسم القالب مطلوب'); if (!body.includes('{OTP}')) throw new Error('يجب أن يتضمن القالب {OTP}');
  const mine = db.templates.filter(t => t.uid === req.owner.id);
  if (mine.some(t => t.name === name && t.id !== req.body.id)) throw new Error('يوجد قالب بنفس الاسم');
  let t = req.body.id && mine.find(t => t.id === req.body.id);
  if (!t) { if (mine.length >= 30) throw new Error('الحد الأقصى 30 قالباً'); t = { id: id(), uid: req.owner.id }; db.templates.push(t); }
  t.name = name; t.body = body;
  if (req.body.isDefault) { mine.forEach(x => x.isDefault = false); t.isDefault = true; } else if (!mine.some(x => x.isDefault && x !== t)) t.isDefault = true;
  save(); res.json(tplView(t));
}));
app.post('/api/otp/templates/:id/default', auth, mainOnly, wrap(async (req, res) => {
  const mine = db.templates.filter(t => t.uid === req.owner.id), t = mine.find(t => t.id === req.params.id); if (!t) throw new Error('غير موجود');
  mine.forEach(x => x.isDefault = false); t.isDefault = true; save(); res.json({ ok: true });
}));
app.delete('/api/otp/templates/:id', auth, mainOnly, wrap(async (req, res) => {
  const i = db.templates.findIndex(t => t.uid === req.owner.id && t.id === req.params.id); if (i < 0) throw new Error('غير موجود');
  const was = db.templates[i].isDefault; db.templates.splice(i, 1);
  if (was) { const n = db.templates.find(t => t.uid === req.owner.id); if (n) n.isDefault = true; }
  save(); res.json({ ok: true });
}));

/* ---------- جهات الاتصال ---------- */
app.get('/api/contacts', auth, (req, res) => res.json({ max: maxContacts(req.owner), items: db.contacts.filter(x => x.uid === req.owner.id) }));
app.post('/api/contacts', auth, wrap(async (req, res) => {
  const items = (Array.isArray(req.body.items) ? req.body.items : [req.body]).map(x => ({ name: String(x.name || '').slice(0, 80), phone: norm(x.phone), group: String(x.group || '').slice(0, 60) })).filter(x => x.phone.length > 7);
  if (!items.length) throw new Error('لا توجد أرقام صالحة');
  const mine = db.contacts.filter(c => c.uid === req.owner.id), have = new Set(mine.map(c => c.phone)), lim = maxContacts(req.owner);
  let added = 0, skipped = 0;
  for (const x of items) { if (have.has(x.phone)) { skipped++; continue; } if (mine.length + added >= lim) throw new Error('وصلت للحد الأقصى لجهات الاتصال (' + lim + ')' + (added ? ' — أُضيف ' + added : '')); db.contacts.push({ id: id(), uid: req.owner.id, ...x }); have.add(x.phone); added++; }
  save(); res.json({ added, skipped });
}));
app.delete('/api/contacts/:id', auth, (req, res) => { db.contacts = db.contacts.filter(x => !(x.id === req.params.id && x.uid === req.owner.id)); save(); res.json({ ok: true }); });
app.delete('/api/contacts', auth, (req, res) => { db.contacts = db.contacts.filter(x => x.uid !== req.owner.id); save(); res.json({ ok: true }); });

/* ---------- الحملات ---------- */
const campView = c => { const { recipients, messages, ...r } = c; return { ...r, total: recipients.length, msgCount: messages.length }; };
app.post('/api/campaigns', auth, need('campaigns'), wrap(async (req, res) => {
  const b = req.body, o = req.owner, bs = { ...BAN, ...(o.ban || {}) };
  const messages = (Array.isArray(b.messages) ? b.messages : [b.message]).map(m => String(m || '').trim()).filter(Boolean).slice(0, 50);
  const seen = new Set(), recipients = [];
  for (const r of (b.recipients || (b.numbers || []).map(n => ({ phone: n })))) { const p = norm(r.phone); if (p.length > 7 && !seen.has(p)) { seen.add(p); recipients.push({ phone: p, name: String(r.name || '').slice(0, 80) }); } }
  if (!messages.length || !recipients.length) throw new Error('الرسالة والأرقام مطلوبة');
  if (b.session) pickSession(o, b.session); else checkAccess(o);
  const sched = b.scheduledAt ? new Date(b.scheduledAt) : null; if (sched && isNaN(sched)) throw new Error('وقت الجدولة غير صالح');
  const c = { id: id(), uid: o.id, by: req.user.id, name: String(b.name || 'حملة').slice(0, 60), messages, recipients, sid: b.session || '', ai: !!b.ai, delayMin: Math.max(1, +b.delayMin || bs.delayMin), delayMax: Math.max(+b.delayMin || bs.delayMin, +b.delayMax || bs.delayMax), batch: +b.batch >= 0 && b.batch != null ? +b.batch : bs.batch, batchPause: +b.batchPause >= 0 && b.batchPause != null ? +b.batchPause : bs.batchPause,
    idx: 0, sent: 0, failed: 0, status: sched && sched > Date.now() ? 'scheduled' : 'running', scheduledAt: sched ? sched.toISOString() : null, at: new Date().toISOString() };
  db.campaigns.push(c); save(); if (c.status === 'running') runCampaign(c); res.json(campView(c));
}));
app.get('/api/campaigns', auth, (req, res) => { const n = Math.min(200, Math.max(1, +req.query.limit || 100)); res.json(db.campaigns.filter(c => c.uid === req.owner.id).slice(-n).map(campView).reverse()); });
const myCamp = req => { const c = db.campaigns.find(c => c.id === req.params.id && c.uid === req.owner.id); if (!c) throw new Error('الحملة غير موجودة'); return c; };
app.post('/api/campaigns/:id/pause', auth, wrap(async (req, res) => { const c = myCamp(req); if (c.status === 'running' || c.status === 'scheduled') c.status = 'paused'; save(); res.json(campView(c)); }));
app.post('/api/campaigns/:id/resume', auth, wrap(async (req, res) => { const c = myCamp(req); if (c.status === 'paused') { c.status = 'running'; c.err = ''; save(); runCampaign(c); } res.json(campView(c)); }));
app.post('/api/campaigns/:id/cancel', auth, wrap(async (req, res) => { const c = myCamp(req); if (['running', 'paused', 'scheduled'].includes(c.status)) c.status = 'cancelled'; save(); res.json(campView(c)); }));
app.delete('/api/campaigns/:id', auth, wrap(async (req, res) => { const c = myCamp(req); if (c.status === 'running') throw new Error('أوقف الحملة أولاً'); db.campaigns = db.campaigns.filter(x => x !== c); save(); res.json({ ok: true }); }));

/* ---------- السجلات والإحصائيات ---------- */
app.get('/api/logs', auth, (req, res) => {
  const { kind = 'msg', status = '', type = '', q = '' } = req.query, ql = String(q).toLowerCase();
  const all = db.logs.filter(l => l.uid === req.owner.id && (!req.user.parent || l.by === req.user.id));
  const f = all.filter(l => (kind === 'otp') === (l.type === 'otp') && (!status || (status === 'ok') === l.ok) && (!type || l.type === type) && (!ql || [l.to, l.sname, l.text].some(x => String(x || '').toLowerCase().includes(ql))));
  res.json({ counts: { msg: all.filter(l => l.type !== 'otp').length, otp: all.filter(l => l.type === 'otp').length }, items: f.slice(-300).reverse() });
});
app.get('/api/stats', auth, (req, res) => {
  const o = req.owner, L = db.logs.filter(l => l.uid === o.id), S = db.sessions.filter(s => s.uid === o.id), today = todayStr();
  res.json({ total: S.reduce((a, s) => a + (s.sent || 0) + (s.failed || 0), 0), today: L.filter(l => l.ok && l.at.startsWith(today)).length, failed: S.reduce((a, s) => a + (s.failed || 0), 0), otp: L.filter(l => l.type === 'otp').length, contacts: db.contacts.filter(c => c.uid === o.id).length, sessions: S.length, connected: S.filter(s => wa[s.id]?.status === 'connected').length, sub: subInfo(o) });
});

/* ---------- استخراج البيانات ---------- */
const liveSock = (req, sid) => { const r = mySess(req, sid), s = wa[r.id]; if (!s?.sock || s.status !== 'connected') throw new Error('الجلسة غير متصلة'); return s; };
const toPN = async (s, j) => {   // يحوّل أي معرّف (رقم/LID) إلى رقم هاتف إن أمكن
  j = String(j || ''); if (!j) return '';
  if (/@s\.whatsapp\.net$/.test(j)) return digits(j.split('@')[0].split(':')[0]);
  const m = s.lid?.get(j) || s.lid?.get(j.split(':')[0] + '@lid'); if (m) return digits(String(m).split('@')[0].split(':')[0]);
  try { const r = await s.sock?.signalRepository?.lidMapping?.getPNForLID?.(j); if (typeof r === 'string' && r) return digits(r.split('@')[0].split(':')[0]); } catch {}
  return '';
};
/* معرّفات رقم الجلسة: الرقم + LID (المجموعات الكبيرة تعرض الأعضاء بـ LID) */
const meIdsOf = s => { const me = s.sock?.authState?.creds?.me || {}, u = s.sock?.user || {};
  return [...new Set([u.id, u.lid, u.phoneNumber, me.id, me.lid, me.phoneNumber, s.phone].filter(Boolean).map(v => String(v).split('@')[0].split(':')[0]))]; };
app.get('/api/extract/:sid/groups', auth, need('extract'), wrap(async (req, res) => {
  const s = liveSock(req, req.params.sid); let g, err;
  for (let i = 0; i < 3 && !g; i++) { try { g = await s.sock.groupFetchAllParticipating(); } catch (e) { err = e; await sleep(2500); } }
  if (!g) throw new Error('تعذّر جلب المجموعات من واتساب (' + (err?.message || 'خطأ') + '). انتظر دقيقة وأعد المحاولة');
  const out = [], meIds = meIdsOf(s);
  for (const x of Object.values(g)) {
    const members = [];
    for (const p of (x.participants || [])) {
      const j = [p.phoneNumber, p.jid, p.id, p.lid].find(v => /@s\.whatsapp\.net$/.test(v || '')) || p.id || p.lid || '';
      let phone = await toPN(s, j); if (!phone && p.lid) phone = await toPN(s, p.lid); if (!phone && p.phoneNumber) phone = digits(p.phoneNumber);
      members.push({ id: j, phone, admin: !!p.admin });
    }
    const iAdmin = (x.participants || []).some(p => p.admin && [p.id, p.lid, p.phoneNumber, p.jid].some(v => v && meIds.includes(String(v).split('@')[0].split(':')[0])));
    const canAdd = iAdmin || !!x.memberAddMode;   // مشرف، أو المجموعة تسمح لكل الأعضاء بالإضافة
    out.push({ id: x.id, name: x.subject || '', iAdmin, canAdd, size: members.length, hidden: members.filter(m => !m.phone).length, members });
  }
  res.json(out);
}));
/* ---------- إضافة أعضاء إلى مجموعة (مهمة خلفية بفاصل زمني) ---------- */
const AJ = () => (db.addJobs && typeof db.addJobs === 'object' ? db.addJobs : (db.addJobs = {}));   // محفوظة في القاعدة لتستمر بعد إعادة التشغيل
const addRunning = new Set();
const ADD_MSG = { 200: 'تمت الإضافة ✓', 403: 'الخصوصية تمنع الإضافة', 408: 'غادر المجموعة مؤخراً', 409: 'موجود بالفعل', 401: 'حظر المشرف', 419: 'المجموعة ممتلئة', 500: 'خطأ من واتساب' };
const ADD_DAILY_CAP = 60;   // حد أمان يومي لكل جلسة: الإضافة الجماعية من أسرع أسباب فصل الجلسة وحظر الرقم
async function runAddJob(job, req, s, rec) {
  const o = req.owner, by = req.user;
  const tday = () => new Date().toISOString().slice(0, 10), used = () => (rec.adds?.d === tday() ? rec.adds.n : 0);
  try {
    let invite = '', added = 0;
    for (job.i = 0; job.i < job.nums.length && !job.stop; job.i++) {
      if (s.status !== 'connected' || !s.sock) { job.error = 'انقطع اتصال الجلسة، أُوقفت العملية لحمايتها'; break; }
      if (used() >= ADD_DAILY_CAP) { job.error = `بلغت حد الأمان اليومي (${ADD_DAILY_CAP} إضافة). أكمل غداً لتجنب فصل الرقم`; break; }
      const phone = job.nums[job.i], row = { phone, status: '', ok: false };
      try {
        const jid = phone + '@s.whatsapp.net';   // بلا فحص onWhatsApp مسبق: تقليل الطلبات المريبة على واتساب
        const r = (await s.sock.groupParticipantsUpdate(job.target, [jid], 'add'))?.[0], st = String(r?.status || '500');
        row.ok = st === '200'; row.status = ADD_MSG[st] || (st === '404' ? 'الرقم غير مسجّل في واتساب' : 'رمز ' + st);
        rec.adds = { d: tday(), n: used() + 1 }; save();
        if (st === '403' && job.invite) {
          try { invite ||= await s.sock.groupInviteCode(job.target); await sendWA(o, by, phone, `${job.inviteText || 'مرحباً، تمت دعوتك للانضمام إلى مجموعتنا:'}\nhttps://chat.whatsapp.com/${invite}`, { type: 'invite', sid: rec.id }); row.status += ' — أُرسل رابط الدعوة'; } catch (e) { row.status += ' — تعذّر إرسال الدعوة'; if (e.fatal) throw e; }
        }
      } catch (e) {
        row.status = e.message || 'فشل';
        if (e.fatal || /rate-overlimit|429|forbidden|not-authorized|Connection Closed|Stream Errored|Precondition/i.test(e.message || '')) { job.error = 'أوقفتُ العملية فوراً لحماية الرقم: ' + (e.message || 'خطأ من واتساب'); job.rows.push(row); job.fail++; break; }
      }
      row.ok ? (job.ok++, added++) : job.fail++; job.rows.push(row);
      if (job.i < job.nums.length - 1 && !job.stop) {
        await sleep((job.delayMin + Math.random() * (job.delayMax - job.delayMin)) * 1000);
        if (added > 0 && added % 10 === 0 && row.ok) await sleep((60 + Math.random() * 60) * 1000);   // استراحة 1-2 دقيقة كل 10 إضافات
      }
    }
    job.state = job.stop ? 'stopped' : (job.error ? 'error' : 'done');
  } catch (e) { job.state = 'error'; job.error = e.message; }
  job.endedAt = Date.now();
}
app.post('/api/extract/:sid/groups/add', auth, need('extract'), wrap(async (req, res) => {
  const s = liveSock(req, req.params.sid), rec = mySess(req, req.params.sid), b = req.body;
  const target = String(b.target || ''); if (!/@g\.us$/.test(target)) throw new Error('اختر المجموعة الهدف');
  const nums = [...new Set((b.numbers || []).map(norm).filter(Boolean))].slice(0, 500); if (!nums.length) throw new Error('لا توجد أرقام للإضافة');
  if (Object.values(AJ()).some(j => j.uid === req.owner.id && j.state === 'running')) throw new Error('توجد عملية إضافة تعمل حالياً. انتظر انتهاءها أو أوقفها');
  let meta; try { meta = await s.sock.groupMetadata(target); } catch (e) { throw new Error('تعذّر قراءة المجموعة الهدف: ' + e.message); }
  const meIds = meIdsOf(s);
  const mine = p => [p.id, p.lid, p.phoneNumber, p.jid].some(v => v && meIds.includes(String(v).split('@')[0].split(':')[0]));
  const parts = meta.participants || [], iAdmin = parts.some(p => p.admin && mine(p));
  // إن لم نتعرّف على رقمك في القائمة (اختلاف LID) لا نمنع — واتساب نفسه يقرر
  if (parts.some(mine) && !iAdmin && !meta.memberAddMode) throw new Error('المجموعة الهدف لا تسمح للأعضاء بالإضافة — يجب أن تكون مشرفاً أو أن يفعّل المشرف «إضافة الأعضاء: كل الأعضاء»');
  const delayMin = Math.min(600, Math.max(10, +b.delayMin || 15)), delayMax = Math.min(900, Math.max(delayMin + 5, +b.delayMax || 30));
  const job = { id: id(), uid: req.owner.id, by: req.user.id, sid: rec.id, iAdmin, target, targetName: meta.subject || '', nums, i: 0, ok: 0, fail: 0, rows: [], state: 'running', delayMin, delayMax, invite: !!b.invite, inviteText: String(b.inviteText || '').slice(0, 300), startedAt: Date.now() };
  for (const k of Object.keys(AJ())) if (AJ()[k].uid === req.owner.id && AJ()[k].state !== 'running') delete AJ()[k];
  AJ()[job.id] = job; save(); runAddJob(job); res.json({ id: job.id, total: nums.length });
}));
const jobView = j => ({ id: j.id, state: j.state, waiting: !!j.waiting, waitWhy: j.waitWhy || '', sid: j.sid, total: j.nums.length, done: j.rows.length, ok: j.ok, fail: j.fail, error: j.error || '', targetName: j.targetName, delayMin: j.delayMin, delayMax: j.delayMax, rows: j.rows.slice(-300) });
app.get('/api/extract/groups/add/:id', auth, need('extract'), (req, res) => { const j = AJ()[req.params.id]; if (!j || j.uid !== req.owner.id) return res.status(404).json({ error: 'العملية غير موجودة' }); res.json(jobView(j)); });
app.get('/api/extract/groups/add', auth, need('extract'), (req, res) => { const j = Object.values(AJ()).filter(x => x.uid === req.owner.id).sort((a, b) => b.startedAt - a.startedAt)[0]; res.json(j ? jobView(j) : null); });
app.post('/api/extract/groups/add/:id/resume', auth, need('extract'), (req, res) => {   // متابعة الأرقام المتبقية
  const j = AJ()[req.params.id]; if (!j || j.uid !== req.owner.id) return res.status(404).json({ error: 'العملية غير موجودة' });
  if (j.state === 'running') return res.json(jobView(j));
  if (Object.values(AJ()).some(x => x.uid === req.owner.id && x.state === 'running')) return res.status(400).json({ error: 'توجد عملية إضافة تعمل حالياً' });
  if (j.rows.length >= j.nums.length) return res.status(400).json({ error: 'اكتملت كل الأرقام — ابدأ من جديد' });
  if (!wa[j.sid]?.sock || wa[j.sid].status !== 'connected') return res.status(400).json({ error: 'الجلسة غير متصلة' });
  Object.assign(j, { state: 'running', stop: false, error: '', endedAt: null }); save(); runAddJob(j); res.json(jobView(j));
});
app.delete('/api/extract/groups/add/:id', auth, need('extract'), (req, res) => {   // مسح عملية منتهية للبدء من جديد
  const j = AJ()[req.params.id]; if (!j || j.uid !== req.owner.id) return res.status(404).json({ error: 'العملية غير موجودة' });
  if (j.state === 'running') return res.status(400).json({ error: 'أوقف العملية أولاً' });
  for (const k of Object.keys(AJ())) if (AJ()[k].uid === req.owner.id && AJ()[k].state !== 'running') delete AJ()[k];
  save(); res.json({ ok: true });
});
app.post('/api/extract/groups/add/:id/stop', auth, need('extract'), (req, res) => { const j = AJ()[req.params.id]; if (!j || j.uid !== req.owner.id) return res.status(404).json({ error: 'العملية غير موجودة' }); j.stop = true; save(); res.json({ ok: true }); });
app.get('/api/extract/:sid/contacts', auth, need('extract'), wrap(async (req, res) => { const s = liveSock(req, req.params.sid); res.json([...s.contacts].map(([j, n]) => ({ phone: digits(j.split('@')[0]), name: n }))); }));
app.post('/api/extract/convert', auth, need('extract'), wrap(async (req, res) => {
  const s = req.body.sid ? liveSock(req, req.body.sid) : null;
  const out = [];
  for (const raw of (req.body.ids || []).slice(0, 5000)) { const j = String(raw).trim(); if (!j) continue; out.push({ id: j, phone: /^\+?\d{6,}$/.test(j) ? digits(j) : (s ? await toPN(s, j) : (/@s\.whatsapp\.net$/.test(j) ? digits(j.split('@')[0].split(':')[0]) : '')) || null }); }
  res.json(out);
}));

/* ---------- الردود الآلية ---------- */
app.get('/api/autoreplies', auth, (req, res) => res.json(db.autoreplies.filter(r => r.uid === req.owner.id)));
app.post('/api/autoreplies', auth, mainOnly, need('auto'), wrap(async (req, res) => {
  const keywords = String(req.body.keywords || '').split(/[,،\n]/).map(x => x.trim()).filter(Boolean), reply = String(req.body.reply || '').trim();
  if (!keywords.length || !reply) throw new Error('الكلمات المفتاحية والرد مطلوبان');
  const r = { id: id(), uid: req.owner.id, keywords, reply: reply.slice(0, 2000), match: req.body.match === 'exact' ? 'exact' : 'contains', sid: req.body.sid || '', active: true };
  db.autoreplies.push(r); save(); res.json(r);
}));
app.post('/api/autoreplies/:id/toggle', auth, mainOnly, (req, res) => { const r = db.autoreplies.find(r => r.id === req.params.id && r.uid === req.owner.id); if (r) { r.active = !r.active; save(); } res.json({ ok: true }); });
app.delete('/api/autoreplies/:id', auth, mainOnly, (req, res) => { db.autoreplies = db.autoreplies.filter(r => !(r.id === req.params.id && r.uid === req.owner.id)); save(); res.json({ ok: true }); });

/* ---------- الحسابات الفرعية ---------- */
const subView = u => { const x = usageOf(u); return { id: u.id, name: u.name, email: u.email, apiKey: u.apiKey, disabled: !!u.disabled, limits: u.limits || {}, usage: { msgs: x.msgs, otp: x.otp }, at: u.at }; };
app.get('/api/subs', auth, mainOnly, (req, res) => res.json(db.users.filter(u => u.parent === req.user.id).map(subView)));
app.post('/api/subs', auth, mainOnly, need('subs'), wrap(async (req, res) => {
  const { name, email, password, msgs, otp } = req.body;
  if (!name || !email || !password || password.length < 6) throw new Error('الاسم والبريد وكلمة مرور (6 أحرف) مطلوبة');
  if (db.users.find(u => u.email === email.toLowerCase())) throw new Error('البريد مسجل مسبقاً');
  if (db.users.filter(u => u.parent === req.user.id).length >= 50) throw new Error('الحد الأقصى 50 حساباً فرعياً');
  const u = { id: id(), name: String(name).slice(0, 80), email: email.toLowerCase(), pass: await bcrypt.hash(password, 10), role: 'sub', parent: req.user.id, limits: { msgs: Math.max(0, +msgs || 0), otp: Math.max(0, +otp || 0) }, apiKey: newKey(), at: new Date().toISOString() };
  db.users.push(u); save(); res.json(subView(u));
}));
const mySub = req => { const u = db.users.find(u => u.id === req.params.id && u.parent === req.user.id); if (!u) throw new Error('غير موجود'); return u; };
app.post('/api/subs/:id/toggle', auth, mainOnly, wrap(async (req, res) => { const u = mySub(req); u.disabled = !u.disabled; save(); res.json(subView(u)); }));
app.delete('/api/subs/:id', auth, mainOnly, wrap(async (req, res) => { const u = mySub(req); db.users = db.users.filter(x => x !== u); save(); res.json({ ok: true }); }));

/* ---------- الباقات والمحفظة ---------- */
app.get('/api/plans', (req, res) => res.set('Cache-Control', 'public, max-age=60').json({ plans: db.plans.map(planOf), support: SUPPORT_WA, trial: { days: TRIAL_DAYS, msgs: TRIAL_MSGS } }));
app.post('/api/request', auth, mainOnly, (req, res) => { db.requests.push({ id: id(), uid: req.user.id, name: req.user.name, email: req.user.email, planId: req.body.planId, note: (req.body.note || '').slice(0, 300), status: 'pending', at: new Date().toISOString() }); save(); res.json({ ok: true }); });
const priceNum = p => parseFloat(String(p.price).replace(/[^\d.]/g, '')) || 0;   // الأسعار بالدينار العراقي
app.get('/api/wallet', auth, mainOnly, (req, res) => res.json({ balance: Math.round(req.user.wallet || 0), txns: db.txns.filter(x => x.uid === req.user.id).slice(-50).reverse(), pending: db.requests.filter(r => r.uid === req.user.id && r.status === 'pending' && String(r.planId).startsWith('wallet:')).length }));
app.post('/api/wallet/topup', auth, mainOnly, wrap(async (req, res) => {
  const amt = +req.body.amount; if (!(amt >= 1000 && amt <= 1e9)) throw new Error('أدخل مبلغاً صحيحاً (1,000 د.ع على الأقل)');
  db.requests.push({ id: id(), uid: req.user.id, name: req.user.name, email: req.user.email, planId: 'wallet:' + amt, note: String(req.body.note || '').slice(0, 300), status: 'pending', at: new Date().toISOString() }); save(); res.json({ ok: true });
}));
app.post('/api/wallet/buy', auth, mainOnly, wrap(async (req, res) => {
  const u = req.user, p = db.plans.find(p => p.id === req.body.planId); if (!p) throw new Error('الباقة غير موجودة');
  const yearly = req.body.period === 'yearly', cost = Math.round(priceNum(p) * (yearly ? 12 * 0.8 : 1)), days = p.days * (yearly ? 12 : 1);
  if (!cost) throw new Error('سعر الباقة غير محدد'); if ((u.wallet || 0) < cost) throw new Error('الرصيد غير كافٍ. تحتاج ' + cost.toLocaleString('en-US') + ' د.ع ورصيدك ' + Math.round(u.wallet || 0).toLocaleString('en-US') + ' د.ع');
  u.wallet = Math.round((u.wallet || 0) - cost); const base = u.sub && new Date(u.sub.expires) > Date.now() ? new Date(u.sub.expires).getTime() : Date.now();
  u.sub = { plan: p.id, daily: p.daily, expires: new Date(base + days * DAY).toISOString() };
  db.txns.push({ id: id(), uid: u.id, type: 'purchase', amount: -cost, note: p.name + (yearly ? ' (سنوي)' : ' (شهري)'), at: new Date().toISOString() }); save(); res.json(pub(u));
}));

/* ---------- لوحة الإدارة ---------- */
const adm = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'للمدير فقط' });
const A = '/api/admin', connected = () => Object.values(wa).filter(s => s.status === 'connected').length;
const userWa = uid => db.sessions.some(s => s.uid === uid && wa[s.id]?.status === 'connected') ? 'connected' : 'idle';
const mains = () => db.users.filter(u => !u.parent);
app.get(A + '/backup', auth, adm, (req, res) => { res.set({ 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="wpsender-backup-${todayStr()}.json"` }); res.send(JSON.stringify(db)); });
app.post(A + '/restore', auth, adm, wrap(async (req, res) => {   // استعادة نسخة احتياطية (مثلاً عند الانتقال إلى حساب Render جديد)
  const d = req.body?.data; if (req.body?.confirm !== 'RESTORE' || !d || !Array.isArray(d.users) || !Array.isArray(d.sessions)) throw new Error('ملف النسخة الاحتياطية غير صالح');
  const keep = db.jwtSecret; db = { ...db, ...d }; if (keep && !db.jwtSecret) db.jwtSecret = keep; await flush(); res.json({ ok: true, users: db.users.length });
}));
app.get(A + '/overview', auth, adm, (req, res) => { const t = todayStr(); res.json({ users: mains().length, paid: mains().filter(u => subInfo(u).type === 'paid').length, trial: mains().filter(u => subInfo(u).type === 'trial').length, expired: mains().filter(u => subInfo(u).type === 'expired').length, msgsToday: db.logs.filter(l => l.ok && l.at.startsWith(t)).length, msgsTotal: db.sessions.reduce((a, s) => a + (s.sent || 0) + (s.failed || 0), 0), pending: db.requests.filter(r => r.status === 'pending').length, online: connected(), persistent: PERSISTENT, sessions: db.sessions.length }); });
app.get(A + '/users', auth, adm, (req, res) => res.json(mains().map(u => ({ ...pub(u), banned: !!u.banned, at: u.at, wa: userWa(u.id), total: db.sessions.filter(s => s.uid === u.id).reduce((a, s) => a + (s.sent || 0) + (s.failed || 0), 0), userPerms: u.perms || {}, ovr: u.ovr || {}, nSessions: db.sessions.filter(s => s.uid === u.id).length, nContacts: db.contacts.filter(c => c.uid === u.id).length, nSubs: db.users.filter(x => x.parent === u.id).length, plan: u.sub?.plan || null })).reverse()));
app.get(A + '/feats', auth, adm, (req, res) => res.json(FEATS));
app.post(A + '/users/:id/activate', auth, adm, wrap(async (req, res) => {
  const u = db.users.find(u => u.id === req.params.id); if (!u) throw new Error('غير موجود');
  if (String(req.body.planId).startsWith('wallet:')) {          // شحن محفظة
    const amt = +String(req.body.planId).slice(7); if (!(amt > 0)) throw new Error('مبلغ غير صالح');
    u.wallet = Math.round((u.wallet || 0) + amt); db.txns.push({ id: id(), uid: u.id, type: 'topup', amount: amt, note: 'شحن بواسطة الإدارة', at: new Date().toISOString() });
    db.requests.forEach(r => r.uid === u.id && r.planId === req.body.planId && r.status === 'pending' && (r.status = 'done')); save(); return res.json(pub(u));
  }
  const p = db.plans.find(p => p.id === req.body.planId); if (!p) throw new Error('غير موجود');
  const days = +req.body.days || p.days, base = u.sub && new Date(u.sub.expires) > Date.now() ? new Date(u.sub.expires).getTime() : Date.now();
  u.sub = { plan: p.id, daily: p.daily, expires: new Date(base + days * DAY).toISOString() };
  db.requests.forEach(r => r.uid === u.id && r.status === 'pending' && !String(r.planId).startsWith('wallet:') && (r.status = 'done')); save(); res.json(pub(u));
}));
app.post(A + '/users/:id/credit', auth, adm, wrap(async (req, res) => { const u = db.users.find(u => u.id === req.params.id), amt = +req.body.amount; if (!u || !amt) throw new Error('بيانات غير صالحة'); u.wallet = Math.round((u.wallet || 0) + amt); db.txns.push({ id: id(), uid: u.id, type: amt > 0 ? 'topup' : 'adjust', amount: amt, note: 'تعديل من الإدارة', at: new Date().toISOString() }); save(); res.json(pub(u)); }));
app.post(A + '/users/:id/deactivate', auth, adm, (req, res) => { const u = db.users.find(u => u.id === req.params.id); if (u) { u.sub = { plan: 'none', daily: 0, expires: new Date(0).toISOString() }; save(); } res.json({ ok: true }); });
app.post(A + '/users/:id/trial', auth, adm, (req, res) => { const u = db.users.find(u => u.id === req.params.id); if (u) { u.sub = null; u.trialSent = 0; u.trialEnds = new Date(Date.now() + (+req.body.days || TRIAL_DAYS) * DAY).toISOString(); save(); } res.json({ ok: true }); });
app.post(A + '/users/:id/ban', auth, adm, (req, res) => { const u = db.users.find(u => u.id === req.params.id); if (u && u.role !== 'admin') { u.banned = !u.banned; save(); } res.json({ ok: true }); });
app.delete(A + '/users/:id', auth, adm, wrap(async (req, res) => {
  const u = db.users.find(u => u.id === req.params.id);
  if (u && u.role !== 'admin') {
    for (const s of db.sessions.filter(s => s.uid === u.id)) { await stopWA(s.id, false); await wipeAuth(s.id); delete wa[s.id]; }
    db.sessions = db.sessions.filter(s => s.uid !== u.id); db.users = db.users.filter(x => x.id !== u.id && x.parent !== u.id);
    ['contacts', 'campaigns', 'autoreplies', 'templates'].forEach(k => db[k] = db[k].filter(x => x.uid !== u.id)); save();
  }
  res.json({ ok: true });
}));
app.get(A + '/requests', auth, adm, (req, res) => res.json(db.requests.slice().reverse()));
app.post(A + '/requests/:id/reject', auth, adm, (req, res) => { const r = db.requests.find(r => r.id === req.params.id); if (r) r.status = 'rejected'; save(); res.json({ ok: true }); });
app.post(A + '/plans', auth, adm, wrap(async (req, res) => {
  db.plans = (req.body.plans || []).map(p => ({ id: p.id || id(), name: String(p.name).slice(0, 40), price: String(p.price).slice(0, 30), days: +p.days || 30, daily: +p.daily || 100, sessions: +p.sessions || 1,
    features: Object.fromEntries(Object.keys(FEATS).map(k => [k, p.features ? p.features[k] !== false : true])) }));
  save(); res.json(db.plans.map(planOf));
}));
app.post(A + '/users', auth, adm, wrap(async (req, res) => {
  const { name, email, password, planId } = req.body, phone = norm(req.body.phone);
  if (!name || !email || !password || password.length < 6) throw new Error('الاسم والبريد وكلمة مرور (6 أحرف) مطلوبة');
  if (db.users.find(u => u.email === String(email).trim().toLowerCase())) throw new Error('البريد مسجل مسبقاً');
  const u = { id: id(), name: String(name).slice(0, 80), email: String(email).trim().toLowerCase(), phone: phone ? '+' + phone : '', pass: await bcrypt.hash(password, 10), role: req.body.role === 'admin' ? 'admin' : 'user', trialEnds: new Date(Date.now() + TRIAL_DAYS * DAY).toISOString(), trialSent: 0, apiKey: newKey(), at: new Date().toISOString(), wallet: 0 };
  const p = db.plans.find(p => p.id === planId); if (p) u.sub = { plan: p.id, daily: p.daily, expires: new Date(Date.now() + (+req.body.days || p.days) * DAY).toISOString() };
  db.users.push(u); save(); res.json(pub(u));
}));
app.post(A + '/users/:id/settings', auth, adm, wrap(async (req, res) => {
  const u = db.users.find(u => u.id === req.params.id && !u.parent); if (!u) throw new Error('غير موجود');
  const b = req.body;
  if (typeof b.name === 'string' && b.name.trim()) u.name = b.name.trim().slice(0, 80);
  if (typeof b.phone === 'string') { const p = norm(b.phone); u.phone = p ? '+' + p : ''; }
  if (b.perms) { u.perms = {}; for (const k of Object.keys(FEATS)) if (b.perms[k] === true || b.perms[k] === false) u.perms[k] = b.perms[k]; }
  if (b.ovr) u.ovr = { daily: Math.max(0, +b.ovr.daily || 0), sessions: Math.max(0, +b.ovr.sessions || 0), contacts: Math.max(0, +b.ovr.contacts || 0) };
  if (b.expires) { const d = new Date(b.expires); if (isNaN(d)) throw new Error('تاريخ غير صالح'); if (!u.sub) u.sub = { plan: b.plan || db.plans[0]?.id || 'none', daily: db.plans.find(p => p.id === b.plan)?.daily || 100, expires: d.toISOString() }; else u.sub.expires = d.toISOString(); }
  save(); res.json(pub(u));
}));
app.post(A + '/users/:id/password', auth, adm, wrap(async (req, res) => { const u = db.users.find(u => u.id === req.params.id); if (!u || !req.body.password || req.body.password.length < 6) throw new Error('كلمة مرور (6 أحرف على الأقل) مطلوبة'); u.pass = await bcrypt.hash(req.body.password, 10); save(); res.json({ ok: true }); }));
app.post(A + '/users/:id/role', auth, adm, wrap(async (req, res) => {
  const u = db.users.find(u => u.id === req.params.id && !u.parent); if (!u) throw new Error('غير موجود');
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  if (u.id === req.user.id && role !== 'admin') throw new Error('لا يمكنك إزالة صلاحية المدير عن نفسك');
  u.role = role; save(); res.json(pub(u));
}));
app.get(A + '/sessions', auth, adm, (req, res) => res.json(db.sessions.map(s => ({ ...sessView(s), owner: db.users.find(u => u.id === s.uid)?.email || '—' }))));
app.post(A + '/sessions/:sid/stop', auth, adm, wrap(async (req, res) => { const r = db.sessions.find(s => s.id === req.params.sid); if (!r) throw new Error('غير موجودة'); await stopWA(r.id, false); res.json({ ok: true }); }));

app.use('/api', (req, res) => res.status(404).json({ error: 'المسار غير موجود' }));
app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.status === 400 ? 'بيانات غير صالحة' : 'خطأ في الخادم: ' + err.message }); });

/* نسخة احتياطية دورية داخل PostgreSQL كل 6 ساعات (آخر نسختين) */
if (pool) setInterval(async () => { if (retired) return; try { const j = slim(); await pool.query("INSERT INTO kv(k,v,at) SELECT 'db_bak2', v, at FROM kv WHERE k='db_bak1' ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, at=EXCLUDED.at"); await pool.query("INSERT INTO kv(k,v,at) VALUES('db_bak1',$1::jsonb,now()) ON CONFLICT (k) DO UPDATE SET v=EXCLUDED.v, at=now()", [j]); } catch (e) { console.error('backup:', e.message); } }, 6 * 3600e3).unref?.();

/* ---------- منع الخمول على Render: الخادم ينبّه نفسه كل 10 دقائق ---------- */
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '';
// فقط من 12 ظهراً إلى 10 مساءً بتوقيت بغداد (يمكن تغييرها بـ AWAKE_FROM و AWAKE_TO)، ليبقى الاستهلاك ضمن 750 ساعة مجانية
if (SELF_URL) setInterval(() => { const h = (new Date().getUTCHours() + 3) % 24; if (h < (+process.env.AWAKE_FROM || 12) || h >= (+process.env.AWAKE_TO || 22)) return; fetch(SELF_URL.replace(/\/$/, '') + '/healthz', { signal: AbortSignal.timeout(15000) }).catch(() => {}); }, 10 * 60e3).unref?.();

/* ---------- الإقلاع ---------- */
(async () => {
if (pool) { try { await pgLoad(); console.log('PostgreSQL ready, users:', db.users.length); } catch (e) { console.error('PostgreSQL load failed — التخزين في القاعدة معطّل لحماية البيانات:', e.message); pool = null; } }
if (!process.env.JWT_SECRET) { if (!db.jwtSecret) { db.jwtSecret = crypto.randomBytes(32).toString('hex'); save(); } SECRET = db.jwtSecret; }   // تسجيل الدخول يبقى ثابتاً بعد كل إعادة تشغيل
for (const u of db.users) {   // ترحيل: جلسة قديمة بلا سجل
  if (!u.parent && !db.sessions.some(s => s.uid === u.id) && fs.existsSync(path.join(DIR, 'sessions', u.id))) db.sessions.push({ id: u.id, uid: u.id, name: 'الجلسة الرئيسية', isDefault: true, at: u.at, sent: 0, failed: 0 });
}
app.listen(process.env.PORT || 3000, '0.0.0.0', async () => {
  console.log('Server running');
  for (const s of db.sessions) if (await hasAuth(s.id)) startWA(s.id).catch(e => console.error('startWA:', e.message));
  db.campaigns.forEach(c => c.status === 'running' && runCampaign(c));
  Object.values(AJ()).forEach(j => j.state === 'running' && runAddJob(j));   // استئناف الإضافة بعد إعادة التشغيل
});
})();
