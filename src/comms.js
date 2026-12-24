// Server-side messaging + payments: SMS (Africa's Talking), WhatsApp (Meta Cloud API, used for password-recovery codes), email (SMTP) and M-Pesa STK push (Daraja).
// Secrets live in environment variables, never in the browser. Every route needs a signed-in user,
// except the M-Pesa callback which Safaricom calls (protected by a secret path segment).
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getStore } = require('./store');
const { walletOf, entry, newRef, smsForAmount, priceOf } = require('./wallet');
const schoolMail = require('./school-mail');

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
    signal: AbortSignal.timeout(SMS_TIMEOUT_MS),
  });
  const j = await r.json().catch(() => null);
  if (r.status === 401) throw new Error('SMS provider refused the username or API key');
  if (!r.ok || !j || !j.SMSMessageData) throw new Error('SMS provider error (' + r.status + ')');
  const list = j.SMSMessageData.Recipients || [];
  // A refused request (e.g. InvalidSenderId) comes back with no recipients at all: that is a failure for every number, not "0 sent".
  if (!list.length) throw new Error('SMS provider refused the message: ' + String(j.SMSMessageData.Message || 'no reason given').slice(0, 120));
  // 100 Processed, 101 Sent, 102 Queued are all accepted by the provider.
  return list.map(x => ({ to: x.number, ok: [100, 101, 102].includes(x.statusCode) || x.status === 'Success', status: x.status, cost: x.cost, messageId: x.messageId }));
}
// Personalised texts need one provider call each, so several run at once, and no new call starts near the host's time limit
// (vercel.json maxDuration): the app then gets an exact "not sent" list instead of a timeout after some texts already went out.
const SMS_PARALLEL = 10, SMS_TIMEOUT_MS = 12000, SMS_BUDGET_MS = 40000;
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
// Each function takes the Daraja account to use: the platform's own (cfg = env()) or one school's (see schoolMpesa).
const darajaBase = cfg => (cfg.MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke');
const tokenCache = new Map();   // Daraja tokens last an hour; reuse one instead of fetching a new one for every prompt
async function darajaToken(cfg) {
  const key = cfg.MPESA_CONSUMER_KEY + ':' + cfg.MPESA_CONSUMER_SECRET + ':' + darajaBase(cfg), hit = tokenCache.get(key);
  if (hit && Date.now() < hit.exp) return hit.token;
  const basic = Buffer.from(cfg.MPESA_CONSUMER_KEY + ':' + cfg.MPESA_CONSUMER_SECRET).toString('base64');
  const r = await fetch(darajaBase(cfg) + '/oauth/v1/generate?grant_type=client_credentials', { headers: { Authorization: 'Basic ' + basic } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('M-Pesa authentication failed');
  tokenCache.set(key, { token: j.access_token, exp: Date.now() + Math.max(60, (Number(j.expires_in) || 3599) - 120) * 1000 });
  return j.access_token;
}
// Authenticated Daraja call; a rejected cached token is dropped and retried once with a fresh one.
async function darajaPost(path, body, cfg) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(darajaBase(cfg) + path, { method: 'POST', headers: { Authorization: 'Bearer ' + await darajaToken(cfg), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status === 401 && attempt === 0) { tokenCache.clear(); continue; }
    return { r, j: await r.json().catch(() => ({})) };
  }
}
const stamp = d => d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHmmss (UTC is fine for Daraja; password uses the same value)

const sameSecret = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length > 0 && x.length === y.length && require('crypto').timingSafeEqual(x, y); };
const callbackBase = () => String(env().PUBLIC_URL || '').replace(/\/$/, '');
// Asks Safaricom what became of a prompt whose callback never arrived (ignored prompts are often never called back).
// A successful query carries no M-Pesa code, so a "paid" answer is only noted; the callback (or C2B confirmation) supplies the code.
async function stkQuery(checkoutId, cfg) {
  const ts = stamp(new Date());
  const { r, j } = await darajaPost('/mpesa/stkpushquery/v1/query', { BusinessShortCode: cfg.MPESA_SHORTCODE, Password: Buffer.from(cfg.MPESA_SHORTCODE + cfg.MPESA_PASSKEY + ts).toString('base64'), Timestamp: ts, CheckoutRequestID: checkoutId }, cfg);
  if (!r.ok || j.ResponseCode !== '0' || j.ResultCode == null) return null;   // still processing (or Daraja busy): ask again later
  return { code: Number(j.ResultCode), desc: j.ResultDesc || '' };
}

// Why a setting's value cannot be saved, or '' when it can.
function settingError(k, val) {
  if (val.length > 400) return k + ' is too long';
  if (k === 'PUBLIC_URL') { if (!/^https:\/\/[^\s/]+/i.test(val)) return 'Site address must start with https:// (Safaricom only calls back to secure addresses)'; }
  if (k === 'MPESA_CALLBACK_SECRET' && !/^[A-Za-z0-9_.~-]{8,}$/.test(val)) return 'Callback secret: at least 8 letters or numbers (no spaces or symbols like / # ?)';
  if (k === 'MPESA_ENV' && !['sandbox', 'production'].includes(val)) return 'Mode must be sandbox or production';
  if (k === 'MPESA_TXN_TYPE' && !['CustomerPayBillOnline', 'CustomerBuyGoodsOnline'].includes(val)) return 'Collect on must be Paybill or Buy Goods Till';
  if (k === 'SMTP_PORT' && !/^\d{2,5}$/.test(val)) return 'SMTP port must be a number such as 587';
  if ((k === 'MPESA_SHORTCODE' || k === 'MPESA_TILL') && !/^\d{4,10}$/.test(val)) return (k === 'MPESA_TILL' ? 'Till number' : 'Paybill / Store number') + ' must be digits only';
  return '';
}

const router = express.Router();
const auth = (req, res, next) => req.app.locals.auth(req, res, next);
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const limiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests, slow down' } });

// Load the saved settings before anything that depends on them (not for the other API routes: no extra database read there).
router.use(['/comms', '/sms', '/email', '/mpesa', '/pay', '/schools/:code/mpesa'], wrap(async (req, res, next) => { await loadConfig(); next(); }));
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
    const bad = settingError(k, val);
    if (bad) return res.status(400).json({ error: bad });
    if (k === 'PUBLIC_URL') val = val.replace(/\/+$/, '');
    next[k] = val;
  }
  await (await getStore()).saveTx(CFG_ID, { checkoutId: CFG_ID, status: 'config', enc: seal(next), updatedAt: new Date().toISOString(), by: req.user.username });
  saved = next; savedAt = Date.now(); transport = null; tokenCache.clear();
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
      tokenCache.clear();
      await darajaToken(env());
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

// ---------- each school's own M-Pesa account ----------
// School fees go to the school's Paybill / Till, so each school has its own Daraja details (kept encrypted). The platform's account
// (Payments & SMS) is used for what schools pay the platform (SMS), and for the platform owner's own "default" school.
const SCHOOL_MPESA = ['MPESA_ENV', 'MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'MPESA_TXN_TYPE', 'MPESA_TILL'];
const SCHOOL_REQUIRED = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY'];
const mpesaId = tenant => '__mpesa__:' + tenant;
async function schoolMpesa(tenant) { const t = await (await getStore()).getTx(mpesaId(tenant)); return t && t.enc ? unseal(t.enc) : {}; }
// What is missing before this school's fees can be collected (names only).
function mpesaMissing(cfg, own) {
  const out = own ? SCHOOL_REQUIRED.filter(k => !cfg[k]) : [];
  return out.concat(missing.mpesa().filter(k => !own || /^(PUBLIC_URL|MPESA_CALLBACK_SECRET)/.test(k)));
}
// The account a payment belongs to: 'platform', or a school code.
async function mpesaAccount(account) {
  if (account === 'platform') return { account, cfg: env(), missing: missing.mpesa() };
  const own = await schoolMpesa(account);
  if (account === 'default' && !Object.keys(own).length) return { account: 'platform', cfg: env(), missing: missing.mpesa() };
  return { account, cfg: own, missing: mpesaMissing(own, true) };
}

// ---------- each school's own email account ----------
// Parents get mail from the school's own address. A school administrator sets it up; the password is kept encrypted and never
// sent back. A school without one keeps using the platform's account (SMTP_*), if there is one.
const mailId = tenant => '__email__:' + tenant;
async function schoolEmail(tenant) { const t = await (await getStore()).getTx(mailId(tenant)); const a = t && t.enc ? unseal(t.enc) : null; return a && a.pass ? a : null; }
const schoolName = async tenant => { const t = await (await getStore()).getTenant(tenant); return (t && t.name) || 'Your school'; };
// School staff reach the server with a shared "staff" sign-in that does not say who they are, so connecting or removing the
// address asks the administrator for their own MASMS user name and password, checked against the school's user list.
const EMAIL_ADMIN_ROLES = ['Administrator', 'Super Admin'];
const cloudAdmin = req => req.user.role === 'admin' || !!req.user.platform;
const confirmLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, requestWasSuccessful: (req, res) => res.statusCode !== 403, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts, try again later' } });
const schoolAdmin = wrap(async (req, res, next) => {
  if (cloudAdmin(req)) return next();
  const c = (req.body && req.body.confirm) || {};
  const who = typeof c.username === 'string' && typeof c.password === 'string' ? await req.app.locals.staffOf(req.user.tenant, c.username, c.password) : null;
  if (!who || !EMAIL_ADMIN_ROLES.includes(who.role)) return res.status(403).json({ error: 'Enter the user name and password of a school administrator' });
  if (who.temporary) return res.status(403).json({ error: 'Change your temporary MASMS password first, then connect the school email' });
  next();
});

router.get('/email/school', auth, wrap(async (req, res) => {
  const a = await schoolEmail(req.user.tenant), name = await schoolName(req.user.tenant);
  res.set('Cache-Control', 'no-store');
  res.json({ needsConfirm: !cloudAdmin(req), platform: !!req.user.platform, schoolName: name, configured: !!a, platformFallback: configured.email(),
    account: a ? { provider: a.provider, user: a.user, fromName: a.fromName, host: a.host, port: a.port, hasPassword: true } : null });
}));
// Body: { provider, user, pass, fromName, host, port }. The sign-in is tried first: details that do not work are not saved.
router.put('/email/school', auth, limiter, confirmLimiter, schoolAdmin, wrap(async (req, res) => {
  const { account, error } = schoolMail.readAccount(req.body, await schoolEmail(req.user.tenant));
  if (error) return res.status(400).json({ error });
  try { const t = await schoolMail.openTransport(account); try { await t.verify(); } finally { t.close(); } }
  catch (e) { return res.status(400).json({ error: schoolMail.explain(e, account) }); }
  await (await getStore()).saveTx(mailId(req.user.tenant), { checkoutId: mailId(req.user.tenant), status: 'config', enc: seal(account), updatedAt: new Date().toISOString(), by: req.user.username });
  res.json({ saved: true });
}));
router.delete('/email/school', auth, limiter, confirmLimiter, schoolAdmin, wrap(async (req, res) => {
  await (await getStore()).deleteTx(mailId(req.user.tenant));
  res.json({ removed: true });
}));
// Body: { to }. Sends one real email so the school can see what a parent will see.
router.post('/email/school/test', auth, limiter, wrap(async (req, res) => {
  const to = String((req.body && req.body.to) || '').trim();
  if (!schoolMail.validEmail(to)) return res.status(400).json({ error: 'Enter the email address to send the test to' });
  const a = await schoolEmail(req.user.tenant);
  if (!a) return res.status(400).json({ error: 'Save your school email first' });
  const name = await schoolName(req.user.tenant);
  try {
    const t = await schoolMail.openTransport(a);
    try { await t.sendMail(schoolMail.compose(a, name, to, 'Test email from ' + (a.fromName || name), 'Dear parent/guardian,\n\nThis is a test message. If you can read it, the school email is working.\n\nThank you.')); }
    finally { t.close(); }
  } catch (e) { return res.json({ ok: false, message: schoolMail.explain(e, a) }); }
  res.json({ ok: true, message: 'Test email sent to ' + to + '. Check the inbox, and the spam folder too.' });
}));

router.get('/comms/status', auth, wrap(async (req, res) => {
  const fees = await mpesaAccount(req.user.tenant), own = await schoolEmail(req.user.tenant);
  res.json({ sms: configured.sms(), email: !!own || configured.email(), emailFrom: own ? own.user : '', mpesa: !fees.missing.length, mpesaSms: configured.mpesa(), smsSender: env().AT_SENDER_ID || '', missing: { sms: missing.sms(), email: own ? [] : missing.email(), mpesa: fees.missing }, mpesaEnv: fees.cfg.MPESA_ENV === 'production' ? 'production' : 'sandbox' });
}));

const schoolOr404 = async (req, res) => {
  const code = String(req.params.code || '').toLowerCase(), t = await (await getStore()).getTenant(code);
  if (!t && code !== 'default') { res.status(404).json({ error: 'School not found' }); return null; }
  return code;
};
router.get('/schools/:code/mpesa', auth, platformOnly, wrap(async (req, res) => {
  const code = await schoolOr404(req, res); if (!code) return;
  const own = await schoolMpesa(code);
  res.set('Cache-Control', 'no-store');
  res.json({ fields: SCHOOL_MPESA.map(k => { const f = FIELD[k], v = own[k] || ''; return { key: k, label: f.label, hint: f.hint, secret: f.secret, choices: f.choices || null, set: !!v, value: f.secret ? '' : v, preview: f.secret ? maskOf(v) : '' }; }), missing: mpesaMissing(own, true) });
}));
// Body: { values }. "" leaves a field as it is; { remove: true } deletes the school's M-Pesa details.
router.put('/schools/:code/mpesa', auth, platformOnly, limiter, wrap(async (req, res) => {
  const code = await schoolOr404(req, res); if (!code) return;
  const s = await getStore(), v = req.body && req.body.values;
  if (req.body && req.body.remove) { await s.deleteTx(mpesaId(code)); return res.json({ saved: true }); }
  if (!v || typeof v !== 'object') return res.status(400).json({ error: 'Nothing to save' });
  const next = await schoolMpesa(code);
  for (const [k, raw] of Object.entries(v)) {
    if (!SCHOOL_MPESA.includes(k) || typeof raw !== 'string') return res.status(400).json({ error: 'Unknown setting ' + k });
    const val = raw.trim();
    if (val === '') continue;
    const bad = settingError(k, val);
    if (bad) return res.status(400).json({ error: bad });
    next[k] = val;
  }
  await s.saveTx(mpesaId(code), { checkoutId: mpesaId(code), status: 'config', enc: seal(next), updatedAt: new Date().toISOString(), by: req.user.username });
  tokenCache.clear();
  res.json({ saved: true, missing: mpesaMissing(next, true) });
}));
router.post('/schools/:code/mpesa/test', auth, platformOnly, limiter, wrap(async (req, res) => {
  const code = await schoolOr404(req, res); if (!code) return;
  const own = await schoolMpesa(code), m = mpesaMissing(own, true);
  if (m.length) return res.json({ ok: false, message: 'Still missing: ' + m.join(', ') });
  try { tokenCache.clear(); await darajaToken(own); }
  catch (e) { return res.json({ ok: false, message: 'Could not connect: ' + String(e.message).slice(0, 160) }); }
  res.json({ ok: true, message: 'Safaricom accepted the Consumer Key and Secret. Make one small payment to confirm the passkey and shortcode.' });
}));

// ---------- SMS credits ----------
const view = w => ({ balance: w.balance, used: w.used || 0, history: [...w.history].reverse().slice(0, 50), requests: [...w.requests].reverse() });
router.get('/sms/wallet', auth, wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ...view(await walletOf(req.user.tenant, req.app.locals.snapKey)), unlimited: !!req.user.platform });
}));
// A school asks for credits (to be paid for outside the app); only the platform owner can approve.
router.post('/sms/request', auth, limiter, wrap(async (req, res) => {
  const qty = Number(req.body && req.body.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 1000000) return res.status(400).json({ error: 'Enter the number of SMS' });
  const s = await getStore(), w = await walletOf(req.user.tenant, req.app.locals.snapKey);
  if (w.requests.filter(r => r.status === 'pending').length >= 5) return res.status(400).json({ error: 'You already have 5 requests waiting' });
  const request = { ref: newRef('REQ'), qty, amount: priceOf(qty), status: 'pending', by: req.user.username, at: new Date().toISOString() };
  await s.addWalletRequest(req.user.tenant, request);
  res.status(201).json({ request });
}));
router.get('/sms/wallets', auth, platformOnly, wrap(async (req, res) => {
  const s = await getStore(), tenants = await s.listTenants(), schools = [];
  if (!tenants.some(t => t.code === 'default')) tenants.unshift({ code: 'default', name: 'Main school' });
  for (const t of tenants) {
    const w = await walletOf(t.code, req.app.locals.snapKey), own = await schoolMpesa(t.code);
    schools.push({ code: t.code, name: t.name, balance: w.balance, used: w.used || 0, requests: w.requests.filter(r => r.status === 'pending'), mpesa: !Object.keys(own).length ? 'none' : mpesaMissing(own, true).length ? 'incomplete' : 'ready' });
  }
  let provider = '';
  if (configured.sms()) {
    try {
      const sandbox = env().AT_USERNAME === 'sandbox';
      const r = await fetch(`https://api${sandbox ? '.sandbox' : ''}.africastalking.com/version1/user?username=${encodeURIComponent(env().AT_USERNAME)}`, { headers: { apiKey: env().AT_API_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      provider = (await r.json()).UserData.balance || '';
    } catch (e) { /* shown as unknown */ }
  }
  res.set('Cache-Control', 'no-store');
  res.json({ schools, providerBalance: provider });
}));
// Body: { code, qty, note }. A negative qty takes credits back.
router.post('/sms/allocate', auth, platformOnly, limiter, wrap(async (req, res) => {
  const { code, note } = req.body || {}, qty = Number(req.body && req.body.qty), s = await getStore();
  if (!Number.isInteger(qty) || !qty || Math.abs(qty) > 1000000) return res.status(400).json({ error: 'Enter a whole number of SMS' });
  if (typeof code !== 'string' || (code !== 'default' && !(await s.getTenant(code)))) return res.status(404).json({ error: 'School not found' });
  await walletOf(code, req.app.locals.snapKey);
  const w = await s.adjustWallet(code, qty, entry(qty > 0 ? 'allocation' : 'removal', qty, req.user.username, { note: String(note || '').slice(0, 80) }));
  if (!w) return res.status(400).json({ error: 'The school does not have that many SMS to take back' });
  res.json({ balance: w.balance });
}));
router.post('/sms/requests/resolve', auth, platformOnly, limiter, wrap(async (req, res) => {
  const { code, ref, approve } = req.body || {}, s = await getStore();
  const r = typeof code === 'string' && typeof ref === 'string' ? await s.resolveWalletRequest(code, ref, approve === true ? 'approved' : 'rejected') : null;
  if (!r) return res.status(404).json({ error: 'That request is no longer waiting' });
  if (approve === true) await s.adjustWallet(code, r.qty, { ref: r.ref, type: 'request', qty: r.qty, by: req.user.username, at: new Date().toISOString() });
  res.json({ ok: true });
}));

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
  const batches = [];
  for (const [text, phones] of groups) for (let i = 0; i < phones.length; i += 100) batches.push({ text, chunk: phones.slice(i, i + 100) });   // provider batches
  // Take the credits before sending (atomically, so two devices cannot spend the same ones), and give back what did not go.
  const need = batches.reduce((n, b) => n + b.chunk.length * smsUnits(b.text), 0), limited = !req.user.platform, tenant = req.user.tenant;
  let wallet = null;
  if (limited && need) {
    await walletOf(tenant, req.app.locals.snapKey);
    wallet = await (await getStore()).adjustWallet(tenant, -need, null, need);
    if (!wallet) { const w = await (await getStore()).getWallet(tenant); return res.status(402).json({ error: `Not enough SMS credits: this send needs ${need}, the school has ${w.balance}`, balance: w.balance }); }
  }
  let units = 0, next = 0;
  const started = Date.now();
  const worker = async () => {
    while (next < batches.length) {
      const { text, chunk } = batches[next++];
      if (Date.now() - started > SMS_BUDGET_MS) { chunk.forEach(p => results.push({ to: p, ok: false, status: 'Not sent: server ran out of time, send again' })); continue; }
      try {
        const r = await sendSms(chunk, text);
        results.push(...r); units += r.filter(x => x.ok).length * smsUnits(text);
        chunk.filter(p => !r.some(x => x.to === p)).forEach(p => results.push({ to: p, ok: false, status: 'No answer from the provider for this number' }));
      } catch (err) {
        const status = err.name === 'TimeoutError' ? 'SMS provider did not answer in time (it may still have been sent)' : err.message;
        chunk.forEach(p => results.push({ to: p, ok: false, status }));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SMS_PARALLEL, batches.length) }, worker));
  if (wallet && need > units) wallet = await (await getStore()).adjustWallet(tenant, need - units, null, units - need) || wallet;
  const sent = results.filter(r => r.ok).length;
  res.json({ sent, failed: results.length - sent, units, results, ...(wallet ? { balance: wallet.balance } : {}) });
}));

// Body: { to:[{email,name}|email], subject, message }  or  { messages:[{email,name,subject,message}] }
router.post('/email/send', auth, limiter, wrap(async (req, res) => {
  const own = await schoolEmail(req.user.tenant);
  if (!own && !configured.email()) return res.status(503).json({ error: 'Email is not set up yet. The school administrator can add it under Communication > School Email.' });
  const { to, subject, message, messages } = req.body || {};
  let entries;
  if (Array.isArray(messages)) entries = messages.map(m => ({ email: m && m.email, subject: m && m.subject, message: m && m.message }));
  else entries = (Array.isArray(to) ? to : []).map(r => ({ email: typeof r === 'string' ? r : r && r.email, subject, message }));
  if (!entries.length) return res.status(400).json({ error: 'No recipients' });
  if (entries.length > MAX_EMAIL) return res.status(400).json({ error: `Too many recipients (max ${MAX_EMAIL} per send)` });
  if (entries.some(e => typeof e.subject !== 'string' || !e.subject.trim() || typeof e.message !== 'string' || !e.message.trim())) return res.status(400).json({ error: 'Subject and message are required' });
  const results = [];
  let school = '', transportOwn = null, stopped = '';
  if (own) {
    school = await schoolName(req.user.tenant);
    try { transportOwn = await schoolMail.openTransport(own, { pool: true, maxConnections: 1, maxMessages: 100 }); }
    catch (e) { return res.status(502).json({ error: schoolMail.explain(e, own) }); }
  }
  const started = Date.now();
  try {
    for (const e of entries) {
      if (!validEmail(e.email)) { results.push({ to: String(e.email), ok: false, status: 'Invalid email' }); continue; }
      // stop before the host's time limit, so the school gets an exact "not sent" list instead of a timeout
      if (!stopped && Date.now() - started > SMS_BUDGET_MS) stopped = 'Not sent: server ran out of time, send again';
      if (stopped) { results.push({ to: e.email, ok: false, status: stopped }); continue; }
      try {
        if (own) await transportOwn.sendMail(schoolMail.compose(own, school, e.email, e.subject.trim(), e.message));
        else await sendEmail({ to: e.email, subject: e.subject.trim(), text: e.message });
        results.push({ to: e.email, ok: true });
      } catch (err) {
        const status = own ? schoolMail.explain(err, own) : 'Send failed';
        if (own && schoolMail.stopsBatch(err)) stopped = status;
        results.push({ to: e.email, ok: false, status });
      }
    }
  } finally { if (transportOwn) transportOwn.close(); }
  const sent = results.filter(r => r.ok).length;
  res.json({ sent, failed: results.length - sent, results });
}));

router.post('/mpesa/stkpush', auth, limiter, wrap(async (req, res) => {
  const { phone, amount, reference, description, purpose, meta } = req.body || {};
  // SMS bundles are paid to the platform; everything else to the school's own account.
  const { account, cfg, missing: lacking } = await mpesaAccount(purpose === 'sms' ? 'platform' : req.user.tenant);
  if (lacking.length) return res.status(503).json({ error: (account === 'platform' ? 'M-Pesa is not set up on the server. Missing: ' : 'M-Pesa is not set up for your school yet. Ask the system administrator to add: ') + lacking.join(', ') });
  const msisdn = mpesaPhone(phone), amt = Math.round(Number(amount));
  if (!msisdn) return res.status(400).json({ error: 'Enter a valid Safaricom number (07XX… or 2547XX…)' });
  if (!Number.isFinite(amt) || amt < 1 || amt > 250000) return res.status(400).json({ error: 'Amount must be between 1 and 250,000' });
  const ts = stamp(new Date());
  const password = Buffer.from(cfg.MPESA_SHORTCODE + cfg.MPESA_PASSKEY + ts).toString('base64');
  const { r, j } = await darajaPost('/mpesa/stkpush/v1/processrequest', {
    BusinessShortCode: cfg.MPESA_SHORTCODE, Password: password, Timestamp: ts, TransactionType: cfg.MPESA_TXN_TYPE || 'CustomerPayBillOnline',
    Amount: amt, PartyA: msisdn, PartyB: cfg.MPESA_TILL || cfg.MPESA_SHORTCODE, PhoneNumber: msisdn,
    CallBackURL: `${env().PUBLIC_URL.replace(/\/$/, '')}/api/mpesa/callback/${env().MPESA_CALLBACK_SECRET}`,
    AccountReference: String(reference || 'MASMS').slice(0, 12), TransactionDesc: String(description || 'Payment').slice(0, 13),
  }, cfg);
  if (!r.ok || j.ResponseCode !== '0') return res.status(502).json({ error: j.errorMessage || j.ResponseDescription || 'M-Pesa rejected the request' });
  await (await getStore()).saveTx(j.CheckoutRequestID, { checkoutId: j.CheckoutRequestID, status: 'pending', phone: msisdn, amount: amt, reference: reference || '', purpose: purpose || '', meta: meta || null, account, by: req.user.username, tenant: req.user.tenant || 'default', createdAt: new Date().toISOString() });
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
      if (cb.ResultCode === 0 && cur.purpose === 'sms') {   // credit first (once per prompt), so "paid" always means the SMS are there
        const tenant = cur.tenant || 'default', qty = smsForAmount(items.Amount);
        await walletOf(tenant, req.app.locals.snapKey);
        await s.adjustWallet(tenant, qty, { ref: cb.CheckoutRequestID, type: 'mpesa', qty, amount: items.Amount, receipt: items.MpesaReceiptNumber, by: cur.by, at: new Date().toISOString() });
      }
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
  const acc = t.status === 'pending' ? await mpesaAccount(t.account || 'platform') : null;
  if (acc && !acc.missing.length && t.checkoutId && now - Date.parse(t.createdAt) > 25000 && now - (t.queriedAt || 0) > 10000) {
    t = { ...t, queriedAt: now };
    try {
      const q = await stkQuery(t.checkoutId, acc.cfg);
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
  const mine = (await (await getStore()).listTx(2000)).filter(t => t.status === 'paid' && (t.tenant || 'default') === (req.user.tenant || 'default'));
  // A prompt raised here can also be reported by Safaricom as a Paybill payment: keep the prompt's record (it knows the learner and term), drop the twin.
  const promptCodes = new Set(mine.filter(t => t.source !== 'c2b').map(t => t.receipt));
  const list = mine.filter(t => t.source !== 'c2b' || !promptCodes.has(t.receipt))
    .map(t => ({ checkoutId: t.checkoutId, receipt: t.receipt, amount: t.paidAmount || t.amount, phone: t.paidPhone || t.phone, purpose: t.purpose, reference: t.reference, meta: t.meta, paidAt: t.paidAt, by: t.by }));
  res.set('Cache-Control', 'no-store');
  res.json({ payments: list });
}));

// Gives one device per school the turn to receipt Paybill payments; it lapses 2 minutes after that device stops asking.
router.post('/mpesa/receipting-turn', auth, wrap(async (req, res) => {
  const device = String((req.body && req.body.device) || '').slice(0, 40);
  if (!device) return res.status(400).json({ error: 'device is required' });
  res.json({ yours: await (await getStore()).takeTurn('turn_' + (req.user.tenant || 'default'), device, 120000) });
}));

// ---------- C2B: payments made straight to the school's Paybill / Till (no prompt), e.g. a parent pays with the admission number as account ----------
// Register once with POST /api/mpesa/c2b/register (platform owner). Safaricom then calls the two URLs below for every payment to the shortcode.
// Their paths must NOT contain "mpesa" or "safaricom": Daraja refuses such URLs when registering.
// One shortcode serves the whole server, so these payments are filed under MPESA_C2B_TENANT (default: the first school).
const c2bTenant = () => String(env().MPESA_C2B_TENANT || 'default').toLowerCase();

// Body: { school } registers that school's own Paybill / Till; without it, the platform's.
router.post('/mpesa/c2b/register', auth, limiter, wrap(async (req, res) => {
  if (!req.user.platform) return res.status(403).json({ error: 'Only the platform administrator can do this' });
  const school = String((req.body && req.body.school) || '').toLowerCase();
  const { account, cfg, missing: lacking } = await mpesaAccount(school || 'platform');
  if (lacking.length) return res.status(503).json({ error: 'Still missing: ' + lacking.join(', ') });
  const base = `${callbackBase()}/api/pay/c2b`, tail = env().MPESA_CALLBACK_SECRET + (account === 'platform' ? '' : '/' + account);
  const { r, j } = await darajaPost('/mpesa/c2b/v2/registerurl', { ShortCode: cfg.MPESA_SHORTCODE, ResponseType: 'Completed', ConfirmationURL: `${base}/confirm/${tail}`, ValidationURL: `${base}/validate/${tail}` }, cfg);
  if (!r.ok || (j.ResponseCode != null && String(j.ResponseCode) !== '0' && String(j.ResponseCode) !== '00000000')) return res.status(502).json({ error: j.errorMessage || j.ResponseDescription || 'M-Pesa rejected the URL registration' });
  res.json({ registered: true, message: j.ResponseDescription || 'URLs registered', confirmationUrl: `${base}/confirm/<secret>` });
}));

// Validation: accept everything (a wrong account number is fixed by the school at receipting, never by bouncing the parent's money).
router.post(['/pay/c2b/validate/:secret', '/pay/c2b/validate/:secret/:school'], (req, res) => res.json(sameSecret(req.params.secret, env().MPESA_CALLBACK_SECRET) ? { ResultCode: 0, ResultDesc: 'Accepted' } : { ResultCode: 'C2B00016', ResultDesc: 'Rejected' }));

// Confirmation: one record per M-Pesa code (Safaricom may deliver the same one twice).
router.post(['/pay/c2b/confirm/:secret', '/pay/c2b/confirm/:secret/:school'], wrap(async (req, res) => {
  const b = req.body || {}, code = String(b.TransID || '').trim().toUpperCase(), amt = Number(b.TransAmount);
  if (sameSecret(req.params.secret, env().MPESA_CALLBACK_SECRET) && /^[A-Z0-9]{8,14}$/.test(code) && Number.isFinite(amt) && amt > 0) {
    const s = await getStore(), id = 'c2b_' + code;
    if (!(await s.getTx(id))) {
      const t = String(b.TransTime || ''), when = /^\d{14}$/.test(t) ? new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10) - 3, +t.slice(10, 12), +t.slice(12, 14))) : new Date();   // TransTime is East Africa time (UTC+3)
      const ref = String(b.BillRefNumber || '').trim().slice(0, 40), name = [b.FirstName, b.MiddleName, b.LastName].filter(Boolean).join(' ').slice(0, 80);
      await s.saveTx(id, { checkoutId: id, source: 'c2b', status: 'paid', receipt: code, amount: amt, paidAmount: amt, phone: String(b.MSISDN || ''), paidPhone: String(b.MSISDN || ''), reference: ref, purpose: 'fee', meta: { adm: ref, payer: name }, by: 'paybill', tenant: req.params.school ? String(req.params.school).toLowerCase() : c2bTenant(), createdAt: new Date().toISOString(), paidAt: (isNaN(when.getTime()) ? new Date() : when).toISOString() });
    }
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });   // always 200, as for the STK callback
}));

module.exports = { router, normalizePhone, smsUnits, sendSms, sendWhatsAppCode, sendEmail, validEmail, configured, loadConfig };
