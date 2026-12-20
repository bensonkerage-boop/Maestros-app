// Server-side messaging + payments: SMS (Africa's Talking), WhatsApp (Meta Cloud API, used for password-recovery codes), email (SMTP) and M-Pesa STK push (Daraja).
// Secrets live in environment variables, never in the browser. Every route needs a signed-in user,
// except the M-Pesa callback which Safaricom calls (protected by a secret path segment).
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getStore } = require('./store');

// Settings can come from the server environment (Vercel) or be saved inside the app by the platform owner (System Developer > Payments & SMS).
// A value saved in the app wins. They are kept encrypted in the database (key derived from JWT_SECRET) and never sent back to the browser.
const crypto = require('crypto');
let saved = {}, savedAt = 0;
const env = () => (Object.keys(saved).length ? { ...process.env, ...saved } : process.env);
const CFG_ID = '__comms_config__';
const cfgKey = () => crypto.createHash('sha256').update('masms-comms-config-v1:' + (process.env.JWT_SECRET || 'dev-only-secret')).digest();
const seal = obj => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', cfgKey(), iv); const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.'); };
const unseal = str => { try { const [iv, tag, enc] = String(str).split('.').map(x => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', cfgKey(), iv); d.setAuthTag(tag); return JSON.parse(Buffer.concat([d.update(enc), d.final()]).toString('utf8')); } catch (e) { return {}; } };
// Fields the platform owner may set in the app. secret = shown only as "saved (••••1234)".
const FIELDS = [
  { key: 'MPESA_ENV', group: 'mpesa', label: 'Mode', secret: false, hint: 'sandbox (testing) or production (real money)', choices: ['sandbox', 'production'] },
  { key: 'MPESA_CONSUMER_KEY', group: 'mpesa', label: 'Consumer Key', secret: true, hint: 'From your app on developer.safaricom.co.ke' },
  { key: 'MPESA_CONSUMER_SECRET', group: 'mpesa', label: 'Consumer Secret', secret: true, hint: 'From the same Daraja app' },
  { key: 'MPESA_SHORTCODE', group: 'mpesa', label: 'Paybill / Store number', secret: false, hint: 'Sandbox: 174379. Live: your Paybill (or the Till\'s Store number)' },
  { key: 'MPESA_PASSKEY', group: 'mpesa', label: 'Passkey', secret: true, hint: 'Sandbox passkey from the Daraja portal, or the live one Safaricom emailed you' },
  { key: 'MPESA_TXN_TYPE', group: 'mpesa', label: 'Collect on', secret: false, hint: 'Paybill, or Buy Goods Till', choices: ['', 'CustomerPayBillOnline', 'CustomerBuyGoodsOnline'] },
  { key: 'MPESA_TILL', group: 'mpesa', label: 'Till number', secret: false, hint: 'Only for Buy Goods Till' },
  { key: 'PUBLIC_URL', group: 'mpesa', label: 'Site address', secret: false, hint: 'Your site with https and no slash at the end, e.g. https://masms.yourschool.co.ke' },
  { key: 'MPESA_CALLBACK_SECRET', group: 'mpesa', label: 'Callback secret', secret: true, hint: 'Any long word of letters and numbers (you choose it; Safaricom calls back on a link containing it)' },
  { key: 'AT_USERNAME', group: 'sms', label: 'Africa\'s Talking username', secret: false, hint: 'Use sandbox for testing' },
  { key: 'AT_API_KEY', group: 'sms', label: 'API key', secret: true, hint: 'Africa\'s Talking > Settings > API Key' },
  { key: 'AT_SENDER_ID', group: 'sms', label: 'Sender name (optional)', secret: false, hint: 'Your approved sender ID, e.g. MASMS' },
  { key: 'SMTP_HOST', group: 'email', label: 'SMTP host', secret: false, hint: 'Gmail: smtp.gmail.com' },
  { key: 'SMTP_PORT', group: 'email', label: 'SMTP port', secret: false, hint: '587 (or 465)' },
  { key: 'SMTP_USER', group: 'email', label: 'Email address', secret: false, hint: 'The full email address that sends' },
  { key: 'SMTP_PASS', group: 'email', label: 'Password', secret: true, hint: 'Gmail: a 16-letter App Password, not the normal password' },
  { key: 'SMTP_FROM', group: 'email', label: 'From (optional)', secret: false, hint: 'School Name <office@school.ac.ke>' },
];
const FIELD = Object.fromEntries(FIELDS.map(f => [f.key, f]));
// Loads the saved settings (at most one database read every 20 s per server instance).
async function loadConfig(force) {
  if (!force && Date.now() - savedAt < 20000) return;
  try { const t = await (await getStore()).getTx(CFG_ID); saved = t && t.enc ? unseal(t.enc) : {}; savedAt = Date.now(); } catch (e) { /* database busy: keep what we have */ }
}
const MAX_SMS = 1000, MAX_EMAIL = 300;

// Kenyan numbers -> +2547XXXXXXXX (also accepts other international numbers written with +).
function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s\-().]/g, '');
  if (!p) return null;
  if (p.startsWith('+')) return /^\+\d{9,15}$/.test(p) ? p : null;
  if (p.startsWith('00')) p = p.slice(2);
  else if (p.startsWith('0')) p = '254' + p.slice(1);
  else if (/^[17]\d{8}$/.test(p)) p = '254' + p;
  return /^254[17]\d{8}$/.test(p) ? '+' + p : null;
}
const mpesaPhone = raw => { const p = normalizePhone(raw); return p && /^\+254/.test(p) ? p.slice(1) : null; };

const configured = {
  sms: () => !!(env().AT_USERNAME && env().AT_API_KEY),
  email: () => !!(env().SMTP_HOST && env().SMTP_USER && env().SMTP_PASS),
  whatsapp: () => !!(env().WHATSAPP_TOKEN && env().WHATSAPP_PHONE_ID),
  mpesa: () => missing.mpesa().length === 0,
};
// Names (never values) of the settings still missing or unusable, so the app can tell the administrator exactly what to add.
const missing = {
  sms: () => ['AT_USERNAME', 'AT_API_KEY'].filter(k => !env()[k]),
  email: () => ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].filter(k => !env()[k]),
  mpesa: () => {
    const out = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'PUBLIC_URL', 'MPESA_CALLBACK_SECRET'].filter(k => !env()[k]);
    if (env().PUBLIC_URL && !/^https:\/\/[^\s/]+/i.test(String(env().PUBLIC_URL).trim())) out.push('PUBLIC_URL (must start with https://)');
    if (env().MPESA_CALLBACK_SECRET && !/^[A-Za-z0-9_.~-]+$/.test(String(env().MPESA_CALLBACK_SECRET))) out.push('MPESA_CALLBACK_SECRET (letters, numbers, - and _ only)');
    return out;
  },
};
const notConfigured = (res, what, vars) => res.status(503).json({ error: `${what} is not set up on the server. Add ${vars} to the server environment.` });

// ---------- SMS ----------
async function sendSms(phones, message) {
  const sandbox = env().AT_USERNAME === 'sandbox';
  const body = new URLSearchParams({ username: env().AT_USERNAME, to: phones.join(','), message });
  if (env().AT_SENDER_ID) body.set('from', env().AT_SENDER_ID);
  const r = await fetch(`https://api${sandbox ? '.sandbox' : ''}.africastalking.com/version1/messaging`, {
    method: 'POST', headers: { apiKey: env().AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.SMSMessageData) throw new Error('SMS provider error (' + r.status + ')');
  return (j.SMSMessageData.Recipients || []).map(x => ({ to: x.number, ok: x.statusCode === 100 || x.statusCode === 101 || x.status === 'Success', status: x.status, cost: x.cost, messageId: x.messageId }));
}
// number of 160-char SMS segments (153 when concatenated), matching what providers bill
const smsUnits = m => (m.length <= 160 ? 1 : Math.ceil(m.length / 153));

// ---------- WhatsApp (Meta WhatsApp Business Cloud API) ----------
// Used to send a one-time code. WhatsApp only lets a business start a chat with an approved TEMPLATE, so set WHATSAPP_OTP_TEMPLATE to
// the name of an approved "authentication" template (one {{1}} in the body for the code; WHATSAPP_OTP_LANG, default en_US; the template's
// copy-code button also gets the code). Without a template name a plain text message is sent, which WhatsApp delivers only to people who
// messaged the school's number in the last 24 hours. Throws if WhatsApp refuses the message.
async function sendWhatsAppCode(phone, code, text) {
  const to = String(normalizePhone(phone) || '').replace(/\D/g, '');
  if (!to) throw new Error('whatsapp: bad number');
  const tpl = env().WHATSAPP_OTP_TEMPLATE;
  const message = tpl
    ? { type: 'template', template: { name: tpl, language: { code: env().WHATSAPP_OTP_LANG || 'en_US' }, components: [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        ...(env().WHATSAPP_OTP_BUTTON === '0' ? [] : [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }]) ] } }
    : { type: 'text', text: { body: text } };
  const r = await fetch('https://graph.facebook.com/' + (env().WHATSAPP_API_VERSION || 'v20.0') + '/' + env().WHATSAPP_PHONE_ID + '/messages', {
    method: 'POST', headers: { Authorization: 'Bearer ' + env().WHATSAPP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, ...message }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !(j.messages && j.messages.length)) throw new Error('WhatsApp error (' + r.status + ')');
}

// ---------- Email ----------
let transport;
function mailer() {
  if (!transport) {
    const nodemailer = require('nodemailer');
    transport = nodemailer.createTransport({ host: env().SMTP_HOST, port: Number(env().SMTP_PORT) || 587, secure: Number(env().SMTP_PORT) === 465, auth: { user: env().SMTP_USER, pass: env().SMTP_PASS } });
  }
  return transport;
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const validEmail = e => typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
// One email through the server's SMTP account (also used for password-recovery codes). Throws if the send fails.
async function sendEmail({ to, subject, text }) {
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;white-space:pre-wrap">${esc(text)}</div>`;
  await mailer().sendMail({ from: env().SMTP_FROM || env().SMTP_USER, to, subject, text, html });
}

// ---------- M-Pesa (Daraja) ----------
const darajaBase = () => (env().MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke');
let tokenCache = { token: '', exp: 0, key: '' };   // Daraja tokens last an hour; reuse one instead of fetching a new one for every prompt
async function darajaToken() {
  const key = env().MPESA_CONSUMER_KEY + ':' + env().MPESA_CONSUMER_SECRET + ':' + darajaBase();
  if (tokenCache.token && tokenCache.key === key && Date.now() < tokenCache.exp) return tokenCache.token;
  const basic = Buffer.from(env().MPESA_CONSUMER_KEY + ':' + env().MPESA_CONSUMER_SECRET).toString('base64');
  const r = await fetch(darajaBase() + '/oauth/v1/generate?grant_type=client_credentials', { headers: { Authorization: 'Basic ' + basic } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('M-Pesa authentication failed');
  tokenCache = { token: j.access_token, key, exp: Date.now() + Math.max(60, (Number(j.expires_in) || 3599) - 120) * 1000 };
  return tokenCache.token;
}
// Authenticated Daraja call; a rejected cached token is dropped and retried once with a fresh one.
async function darajaPost(path, body) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(darajaBase() + path, { method: 'POST', headers: { Authorization: 'Bearer ' + await darajaToken(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status === 401 && attempt === 0) { tokenCache.token = ''; continue; }
    return { r, j: await r.json().catch(() => ({})) };
  }
}
const stamp = d => d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHmmss (UTC is fine for Daraja; password uses the same value)

const sameSecret = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length > 0 && x.length === y.length && require('crypto').timingSafeEqual(x, y); };
const callbackBase = () => String(env().PUBLIC_URL || '').replace(/\/$/, '');
// Asks Safaricom what became of a prompt whose callback never arrived (ignored prompts are often never called back).
// A successful query carries no M-Pesa code, so a "paid" answer is only noted; the callback (or C2B confirmation) supplies the code.
async function stkQuery(checkoutId) {
  const ts = stamp(new Date());
  const { r, j } = await darajaPost('/mpesa/stkpushquery/v1/query', { BusinessShortCode: env().MPESA_SHORTCODE, Password: Buffer.from(env().MPESA_SHORTCODE + env().MPESA_PASSKEY + ts).toString('base64'), Timestamp: ts, CheckoutRequestID: checkoutId });
  if (!r.ok || j.ResponseCode !== '0' || j.ResultCode == null) return null;   // still processing (or Daraja busy): ask again later
  return { code: Number(j.ResultCode), desc: j.ResultDesc || '' };
}

const router = express.Router();
const auth = (req, res, next) => req.app.locals.auth(req, res, next);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests, slow down' } });

// Load the saved settings before anything that depends on them (not for the other API routes: no extra database read there).
router.use(['/comms', '/sms', '/email', '/mpesa', '/pay'], wrap(async (req, res, next) => { await loadConfig(); next(); }));
const platformOnly = (req, res, next) => (req.user && req.user.platform) ? next() : res.status(403).json({ error: 'Only the platform administrator can change these settings' });
const maskOf = v => (v && v.length > 4 ? '••••' + v.slice(-4) : v ? '••••' : '');

// What is set (secrets only as ••••1234) and where each value comes from: 'app' (saved here) or 'server' (host settings).
router.get('/comms/config', auth, platformOnly, wrap(async (req, res) => {
  await loadConfig(true);
  res.set('Cache-Control', 'no-store');
  res.json({ fields: FIELDS.map(f => { const fromApp = Object.prototype.hasOwnProperty.call(saved, f.key) && saved[f.key] !== '', v = String(env()[f.key] || ''); return { key: f.key, group: f.group, label: f.label, hint: f.hint, secret: f.secret, choices: f.choices || null, set: v !== '', source: v === '' ? '' : (fromApp ? 'app' : 'server'), value: f.secret ? '' : v, preview: f.secret ? maskOf(v) : '' }; }),
    callbackUrl: callbackBase() ? `${callbackBase()}/api/mpesa/callback/<your callback secret>` : '', suggestedUrl: '' });
}));

// Body: { values: { KEY: "text" } }. A key sent as "" or left out is unchanged; null removes the saved value (the server setting, if any, applies again).
router.put('/comms/config', auth, platformOnly, limiter, wrap(async (req, res) => {
  const v = req.body && req.body.values;
  if (!v || typeof v !== 'object') return res.status(400).json({ error: 'Nothing to save' });
  await loadConfig(true);
  const next = { ...saved };
  for (const [k, raw] of Object.entries(v)) {
    if (!FIELD[k]) return res.status(400).json({ error: 'Unknown setting ' + k });
    if (raw === null) { delete next[k]; continue; }
    if (typeof raw !== 'string') return res.status(400).json({ error: k + ' must be text' });
    let val = raw.trim();
    if (val === '') continue;
    if (val.length > 400) return res.status(400).json({ error: k + ' is too long' });
    if (k === 'PUBLIC_URL') { val = val.replace(/\/+$/, ''); if (!/^https:\/\/[^\s/]+/i.test(val)) return res.status(400).json({ error: 'Site address must start with https:// (Safaricom only calls back to secure addresses)' }); }
    if (k === 'MPESA_CALLBACK_SECRET' && !/^[A-Za-z0-9_.~-]{8,}$/.test(val)) return res.status(400).json({ error: 'Callback secret: at least 8 letters or numbers (no spaces or symbols like / # ?)' });
    if (k === 'MPESA_ENV' && !['sandbox', 'production'].includes(val)) return res.status(400).json({ error: 'Mode must be sandbox or production' });
    if (k === 'MPESA_TXN_TYPE' && !['CustomerPayBillOnline', 'CustomerBuyGoodsOnline'].includes(val)) return res.status(400).json({ error: 'Collect on must be Paybill or Buy Goods Till' });
    if (k === 'SMTP_PORT' && !/^\d{2,5}$/.test(val)) return res.status(400).json({ error: 'SMTP port must be a number such as 587' });
    if ((k === 'MPESA_SHORTCODE' || k === 'MPESA_TILL') && !/^\d{4,10}$/.test(val)) return res.status(400).json({ error: (k === 'MPESA_TILL' ? 'Till number' : 'Paybill / Store number') + ' must be digits only' });
    next[k] = val;
  }
  await (await getStore()).saveTx(CFG_ID, { checkoutId: CFG_ID, status: 'config', enc: seal(next), updatedAt: new Date().toISOString(), by: req.user.username });
  saved = next; savedAt = Date.now(); transport = null; tokenCache = { token: '', exp: 0, key: '' };
  res.json({ saved: true, sms: configured.sms(), email: configured.email(), mpesa: configured.mpesa(), missing: { sms: missing.sms(), email: missing.email(), mpesa: missing.mpesa() } });
}));

// Checks the saved details really work: Safaricom login (M-Pesa), account balance (SMS), SMTP login (email). Sends nothing.
router.post('/comms/config/test', auth, platformOnly, limiter, wrap(async (req, res) => {
  const kind = req.body && req.body.kind;
  await loadConfig(true);
  try {
    if (kind === 'mpesa') {
      const m = missing.mpesa();
      if (m.length) return res.json({ ok: false, message: 'Still missing: ' + m.join(', ') });
      tokenCache = { token: '', exp: 0, key: '' };
      await darajaToken();
      return res.json({ ok: true, message: 'Safaricom accepted your Consumer Key and Secret (' + (env().MPESA_ENV === 'production' ? 'production' : 'sandbox') + '). STK prompts are ready. Make one small payment to confirm the passkey and shortcode.' });
    }
    if (kind === 'sms') {
      const m = missing.sms();
      if (m.length) return res.json({ ok: false, message: 'Still missing: ' + m.join(', ') });
      const sandbox = env().AT_USERNAME === 'sandbox';
      const r = await fetch(`https://api${sandbox ? '.sandbox' : ''}.africastalking.com/version1/user?username=${encodeURIComponent(env().AT_USERNAME)}`, { headers: { apiKey: env().AT_API_KEY, Accept: 'application/json' } });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || !j.UserData) return res.json({ ok: false, message: r.status === 401 ? 'Africa\'s Talking refused the username or API key' : 'Africa\'s Talking did not accept the details (' + r.status + ')' });
      return res.json({ ok: true, message: 'Connected to Africa\'s Talking. Balance: ' + (j.UserData.balance || 'unknown') });
    }
    if (kind === 'email') {
      const m = missing.email();
      if (m.length) return res.json({ ok: false, message: 'Still missing: ' + m.join(', ') });
      transport = null;
      await mailer().verify();
      return res.json({ ok: true, message: 'The email server accepted the sign-in. Emails will be sent from ' + (env().SMTP_FROM || env().SMTP_USER) });
    }
  } catch (e) { return res.json({ ok: false, message: 'Could not connect: ' + String(e && e.message || e).slice(0, 160) }); }
  res.status(400).json({ error: 'Unknown test' });
}));

router.get('/comms/status', auth, (req, res) => res.json({ sms: configured.sms(), email: configured.email(), mpesa: configured.mpesa(), smsSender: env().AT_SENDER_ID || '', missing: { sms: missing.sms(), email: missing.email(), mpesa: missing.mpesa() }, mpesaEnv: env().MPESA_ENV === 'production' ? 'production' : 'sandbox' }));

// Body: { to, message }  or  { messages: [{ to, message }, ...] } (personalised texts, one request).
router.post('/sms/send', auth, limiter, wrap(async (req, res) => {
  if (!configured.sms()) return notConfigured(res, 'SMS', 'AT_USERNAME and AT_API_KEY');
  const { to, message, messages } = req.body || {};
  let entries;
  if (Array.isArray(messages)) entries = messages.map(m => ({ to: m && m.to, message: m && m.message }));
  else entries = (Array.isArray(to) ? to : [to]).filter(x => x != null).map(t => ({ to: t, message: message }));
  if (!entries.length) return res.status(400).json({ error: 'No recipients' });
  if (entries.length > MAX_SMS) return res.status(400).json({ error: `Too many recipients (max ${MAX_SMS} per send)` });
  if (entries.some(e => typeof e.message !== 'string' || !e.message.trim())) return res.status(400).json({ error: 'Message is required' });
  if (entries.some(e => e.message.length > 1000)) return res.status(400).json({ error: 'Message too long (1000 characters max)' });
  const results = [], groups = new Map(), seen = new Set();
  for (const e of entries) {
    const p = normalizePhone(e.to), text = e.message.trim();
    if (!p) { results.push({ to: String(e.to), ok: false, status: 'Invalid number' }); continue; }
    const key = p + '\u0000' + text;
    if (seen.has(key)) continue; seen.add(key);
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(p);
  }
  let units = 0;
  for (const [text, phones] of groups) {
    for (let i = 0; i < phones.length; i += 100) {            // provider batches
      const chunk = phones.slice(i, i + 100);
      try { const r = await sendSms(chunk, text); results.push(...r); units += r.filter(x => x.ok).length * smsUnits(text); }
      catch (err) { chunk.forEach(p => results.push({ to: p, ok: false, status: err.message })); }
    }
  }
  const sent = results.filter(r => r.ok).length;
  res.json({ sent, failed: results.length - sent, units, results });
}));

// Body: { to:[{email,name}|email], subject, message }  or  { messages:[{email,name,subject,message}] }
router.post('/email/send', auth, limiter, wrap(async (req, res) => {
  if (!configured.email()) return notConfigured(res, 'Email', 'SMTP_HOST, SMTP_USER and SMTP_PASS');
  const { to, subject, message, messages } = req.body || {};
  let entries;
  if (Array.isArray(messages)) entries = messages.map(m => ({ email: m && m.email, subject: m && m.subject, message: m && m.message }));
  else entries = (Array.isArray(to) ? to : []).map(r => ({ email: typeof r === 'string' ? r : r && r.email, subject, message }));
  if (!entries.length) return res.status(400).json({ error: 'No recipients' });
  if (entries.length > MAX_EMAIL) return res.status(400).json({ error: `Too many recipients (max ${MAX_EMAIL} per send)` });
  if (entries.some(e => typeof e.subject !== 'string' || !e.subject.trim() || typeof e.message !== 'string' || !e.message.trim())) return res.status(400).json({ error: 'Subject and message are required' });
  const results = [];
  for (const e of entries) {
    if (!validEmail(e.email)) { results.push({ to: String(e.email), ok: false, status: 'Invalid email' }); continue; }
    try { await sendEmail({ to: e.email, subject: e.subject.trim(), text: e.message }); results.push({ to: e.email, ok: true }); }
    catch (err) { results.push({ to: e.email, ok: false, status: 'Send failed' }); }
  }
  const sent = results.filter(r => r.ok).length;
  res.json({ sent, failed: results.length - sent, results });
}));

router.post('/mpesa/stkpush', auth, limiter, wrap(async (req, res) => {
  if (!configured.mpesa()) return notConfigured(res, 'M-Pesa', 'MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_CALLBACK_SECRET and PUBLIC_URL');
  const { phone, amount, reference, description, purpose, meta } = req.body || {};
  const msisdn = mpesaPhone(phone), amt = Math.round(Number(amount));
  if (!msisdn) return res.status(400).json({ error: 'Enter a valid Safaricom number (07XX… or 2547XX…)' });
  if (!Number.isFinite(amt) || amt < 1 || amt > 250000) return res.status(400).json({ error: 'Amount must be between 1 and 250,000' });
  const ts = stamp(new Date());
  const password = Buffer.from(env().MPESA_SHORTCODE + env().MPESA_PASSKEY + ts).toString('base64');
  const { r, j } = await darajaPost('/mpesa/stkpush/v1/processrequest', {
    BusinessShortCode: env().MPESA_SHORTCODE, Password: password, Timestamp: ts, TransactionType: env().MPESA_TXN_TYPE || 'CustomerPayBillOnline',
    Amount: amt, PartyA: msisdn, PartyB: env().MPESA_TILL || env().MPESA_SHORTCODE, PhoneNumber: msisdn,
    CallBackURL: `${env().PUBLIC_URL.replace(/\/$/, '')}/api/mpesa/callback/${env().MPESA_CALLBACK_SECRET}`,
    AccountReference: String(reference || 'MASMS').slice(0, 12), TransactionDesc: String(description || 'Payment').slice(0, 13),
  });
  if (!r.ok || j.ResponseCode !== '0') return res.status(502).json({ error: j.errorMessage || j.ResponseDescription || 'M-Pesa rejected the request' });
  await (await getStore()).saveTx(j.CheckoutRequestID, { checkoutId: j.CheckoutRequestID, status: 'pending', phone: msisdn, amount: amt, reference: reference || '', purpose: purpose || '', meta: meta || null, by: req.user.username, tenant: req.user.tenant || 'default', createdAt: new Date().toISOString() });
  res.status(202).json({ checkoutId: j.CheckoutRequestID, message: j.CustomerMessage || 'Prompt sent' });
}));

// Safaricom -> us. Always answer 200 so Safaricom does not retry; the secret in the path is the only check.
router.post('/mpesa/callback/:secret', wrap(async (req, res) => {
  const ok = sameSecret(req.params.secret, env().MPESA_CALLBACK_SECRET);
  const cb = ok && req.body && req.body.Body && req.body.Body.stkCallback;
  if (cb && cb.CheckoutRequestID) {
    const s = await getStore(), cur = await s.getTx(cb.CheckoutRequestID);
    if (cur && cur.status === 'pending') {
      const items = {}; ((cb.CallbackMetadata && cb.CallbackMetadata.Item) || []).forEach(i => { items[i.Name] = i.Value; });
      await s.saveTx(cb.CheckoutRequestID, cb.ResultCode === 0
        ? { ...cur, status: 'paid', receipt: items.MpesaReceiptNumber, paidAmount: items.Amount, paidPhone: String(items.PhoneNumber || ''), paidAt: new Date().toISOString() }
        : { ...cur, status: cb.ResultCode === 1032 ? 'cancelled' : 'failed', reason: cb.ResultDesc, paidAt: new Date().toISOString() });
    }
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
}));

router.get('/mpesa/status/:id', auth, wrap(async (req, res) => {
  const st = await getStore();
  let t = await st.getTx(req.params.id);
  if (!t || (t.tenant || 'default') !== (req.user.tenant || 'default')) return res.status(404).json({ error: 'Unknown transaction' });   // one school cannot see another's payments
  // No callback after 25 s: ask Safaricom directly (at most every 10 s, so Daraja's rate limit is respected).
  const now = Date.now();
  if (t.status === 'pending' && configured.mpesa() && t.checkoutId && now - Date.parse(t.createdAt) > 25000 && now - (t.queriedAt || 0) > 10000) {
    t = { ...t, queriedAt: now };
    try {
      const q = await stkQuery(t.checkoutId);
      if (q && q.code !== 0) t = { ...t, status: q.code === 1032 ? 'cancelled' : 'failed', reason: q.desc, paidAt: new Date().toISOString() };
      else if (q) t = { ...t, safaricomConfirmed: true };
    } catch (e) { /* Daraja unreachable: keep waiting for the callback */ }
    const cur = await st.getTx(req.params.id);
    if (cur && cur.status === 'pending') await st.saveTx(req.params.id, t); else t = cur || t;   // the callback may have landed meanwhile; it wins
  }
  res.set('Cache-Control', 'no-store');
  res.json({ status: t.status, receipt: t.receipt || '', amount: t.paidAmount || t.amount, phone: t.paidPhone || t.phone, reason: t.reason || (t.safaricomConfirmed && t.status === 'pending' ? 'Safaricom confirms the payment; waiting for the M-Pesa code.' : ''), reference: t.reference, purpose: t.purpose, meta: t.meta });
}));

// Paid M-Pesa prompts raised from this app (newest first) so finance can receipt any the browser missed.
router.get('/mpesa/recent', auth, wrap(async (req, res) => {
  const mine = (await (await getStore()).listTx(500)).filter(t => t.status === 'paid' && (t.tenant || 'default') === (req.user.tenant || 'default'));
  // A prompt raised here can also be reported by Safaricom as a Paybill payment: keep the prompt's record (it knows the learner and term), drop the twin.
  const promptCodes = new Set(mine.filter(t => t.source !== 'c2b').map(t => t.receipt));
  const list = mine.filter(t => t.source !== 'c2b' || !promptCodes.has(t.receipt))
    .map(t => ({ checkoutId: t.checkoutId, receipt: t.receipt, amount: t.paidAmount || t.amount, phone: t.paidPhone || t.phone, purpose: t.purpose, reference: t.reference, meta: t.meta, paidAt: t.paidAt, by: t.by }));
  res.set('Cache-Control', 'no-store');
  res.json({ payments: list });
}));

// ---------- C2B: payments made straight to the school's Paybill / Till (no prompt), e.g. a parent pays with the admission number as account ----------
// Register once with POST /api/mpesa/c2b/register (platform owner). Safaricom then calls the two URLs below for every payment to the shortcode.
// Their paths must NOT contain "mpesa" or "safaricom": Daraja refuses such URLs when registering.
// One shortcode serves the whole server, so these payments are filed under MPESA_C2B_TENANT (default: the first school).
const c2bTenant = () => String(env().MPESA_C2B_TENANT || 'default').toLowerCase();

router.post('/mpesa/c2b/register', auth, limiter, wrap(async (req, res) => {
  if (!req.user.platform) return res.status(403).json({ error: 'Only the platform administrator can do this' });
  if (!configured.mpesa()) return notConfigured(res, 'M-Pesa', 'MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_CALLBACK_SECRET and PUBLIC_URL');
  const base = `${callbackBase()}/api/pay/c2b`, sec = env().MPESA_CALLBACK_SECRET;
  const { r, j } = await darajaPost('/mpesa/c2b/v2/registerurl', { ShortCode: env().MPESA_SHORTCODE, ResponseType: 'Completed', ConfirmationURL: `${base}/confirm/${sec}`, ValidationURL: `${base}/validate/${sec}` });
  if (!r.ok || (j.ResponseCode != null && String(j.ResponseCode) !== '0' && String(j.ResponseCode) !== '00000000')) return res.status(502).json({ error: j.errorMessage || j.ResponseDescription || 'M-Pesa rejected the URL registration' });
  res.json({ registered: true, message: j.ResponseDescription || 'URLs registered', confirmationUrl: `${base}/confirm/<secret>` });
}));

// Validation: accept everything (a wrong account number is fixed by the school at receipting, never by bouncing the parent's money).
router.post('/pay/c2b/validate/:secret', (req, res) => res.json(sameSecret(req.params.secret, env().MPESA_CALLBACK_SECRET) ? { ResultCode: 0, ResultDesc: 'Accepted' } : { ResultCode: 'C2B00016', ResultDesc: 'Rejected' }));

// Confirmation: one record per M-Pesa code (Safaricom may deliver the same one twice).
router.post('/pay/c2b/confirm/:secret', wrap(async (req, res) => {
  const b = req.body || {}, code = String(b.TransID || '').trim().toUpperCase(), amt = Number(b.TransAmount);
  if (sameSecret(req.params.secret, env().MPESA_CALLBACK_SECRET) && /^[A-Z0-9]{8,14}$/.test(code) && Number.isFinite(amt) && amt > 0) {
    const s = await getStore(), id = 'c2b_' + code;
    if (!(await s.getTx(id))) {
      const t = String(b.TransTime || ''), when = /^\d{14}$/.test(t) ? new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10) - 3, +t.slice(10, 12), +t.slice(12, 14))) : new Date();   // TransTime is East Africa time (UTC+3)
      const ref = String(b.BillRefNumber || '').trim().slice(0, 40), name = [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' ').slice(0, 80);
      await s.saveTx(id, { checkoutId: id, source: 'c2b', status: 'paid', receipt: code, amount: amt, paidAmount: amt, phone: String(b.MSISDN || ''), paidPhone: String(b.MSISDN || ''), reference: ref, purpose: 'fee', meta: { adm: ref, payer: name }, by: 'paybill', tenant: c2bTenant(), createdAt: new Date().toISOString(), paidAt: (isNaN(when.getTime()) ? new Date() : when).toISOString() });
    }
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });   // always 200, as for the STK callback
}));

module.exports = { router, normalizePhone, smsUnits, sendSms, sendWhatsAppCode, sendEmail, validEmail, configured, loadConfig };
