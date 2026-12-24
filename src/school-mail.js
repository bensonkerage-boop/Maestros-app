// Each school's own email account (Gmail, Yahoo, Zoho, iCloud, Microsoft 365 or its own domain): provider presets,
// checks on what a school may type, the SMTP connection, and the letter layout parents receive.
const dns = require('dns').promises;
const net = require('net');

const PROVIDERS = {
  gmail:     { label: 'Gmail', host: 'smtp.gmail.com', port: 465 },
  yahoo:     { label: 'Yahoo Mail', host: 'smtp.mail.yahoo.com', port: 465 },
  zoho:      { label: 'Zoho Mail', host: 'smtp.zoho.com', port: 465 },
  icloud:    { label: 'iCloud Mail', host: 'smtp.mail.me.com', port: 587 },
  office365: { label: 'Microsoft 365', host: 'smtp.office365.com', port: 587 },
  other:     { label: 'Other / school domain', host: '', port: 465 },   // the school types the server name
};
// Personal Microsoft addresses no longer accept a password from apps (they require Microsoft's own sign-in screen).
const MS_PERSONAL = /@(outlook|hotmail|live|msn)\.[a-z.]{2,}$/i;
const PORTS = [465, 587, 2525];
const validEmail = e => typeof e === 'string' && e.length <= 160 && /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/.test(e);
const oneLine = (s, n) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);

// Turns the form into an account to save. `old` is the saved account, so the password may be left blank when nothing it
// is sent to has changed. Returns { account } or { error }.
function readAccount(body, old) {
  const b = body || {}, provider = String(b.provider || '');
  if (!Object.prototype.hasOwnProperty.call(PROVIDERS, provider)) return { error: 'Choose your email provider' };
  const preset = PROVIDERS[provider];
  const user = oneLine(b.user, 160).toLowerCase(), fromName = oneLine(b.fromName, 80).replace(/[<>"]/g, '');
  if (!validEmail(user)) return { error: 'Enter the full email address, for example office@yourschool.ac.ke' };
  if (MS_PERSONAL.test(user)) return { error: 'Outlook.com and Hotmail addresses no longer allow apps to send with a password. Use a Gmail, Yahoo or school-domain address.' };
  const host = provider === 'other' ? oneLine(b.host, 120).toLowerCase() : preset.host;
  const port = provider === 'other' ? Number(b.port || preset.port) : preset.port;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return { error: 'Enter the outgoing mail (SMTP) server, for example mail.yourschool.ac.ke' };
  if (!PORTS.includes(port) && !localAllowed()) return { error: 'Port must be 465, 587 or 2525' };
  let pass = typeof b.pass === 'string' ? b.pass.slice(0, 200) : '';
  if (provider === 'gmail' || provider === 'yahoo' || provider === 'icloud') pass = pass.replace(/\s+/g, '');   // app passwords are shown with spaces
  if (!pass) {
    // A saved password is only reused for the same address and server, so it can never be redirected somewhere else.
    if (old && old.pass && old.user === user && old.host === host && old.port === port) pass = old.pass;
    else return { error: 'Enter the app password for this address' };
  }
  return { account: { provider, user, pass, host, port, fromName } };
}

// A school types the server name itself, so it must not point back inside our own network.
const localAllowed = () => process.env.MASMS_ALLOW_LOCAL_SMTP === '1';   // automated tests only
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) blocked.addSubnet(a, p, 'ipv4');
// IPv6: only ordinary public addresses (2000::/3) are accepted.
const global6 = new net.BlockList(); global6.addSubnet('2000::', 3, 'ipv6');
const isPublic = ip => (net.isIPv4(ip) ? !blocked.check(ip, 'ipv4') : global6.check(ip, 'ipv6'));

// A nodemailer transport for one school. Connects to the address that was checked, and insists on encryption.
async function openTransport(account, extra) {
  const nodemailer = require('nodemailer');
  const local = localAllowed();
  let address = account.host;
  if (!local) {
    let found = [];
    try { found = await dns.lookup(account.host, { all: true }); } catch (e) { /* reported below */ }
    if (!found.length) throw Object.assign(new Error('Server not found'), { code: 'EDNS' });
    if (found.some(x => !isPublic(x.address))) throw Object.assign(new Error('Server not allowed'), { code: 'EDNS' });
    address = (found.find(x => x.family === 4) || found[0]).address;
  }
  return nodemailer.createTransport({
    host: address, port: account.port, secure: account.port === 465, requireTLS: account.port !== 465 && !local,
    tls: { servername: account.host }, auth: { user: account.user, pass: account.pass },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000, ...extra,
  });
}

// What went wrong, in words the school office can act on.
function explain(err, account) {
  const code = err && err.code, rc = err && err.responseCode, text = String((err && (err.response || err.message)) || '');
  if (/5\.4\.5|daily.*(limit|quota)|limit exceeded|too many (messages|emails|recipients)/i.test(text)) return 'The email provider\'s daily sending limit has been reached. Try again tomorrow.';
  if (code === 'EAUTH' || rc === 535 || rc === 534) {
    if (account && account.provider === 'office365') return 'Microsoft refused the sign-in. Ask your Microsoft 365 administrator to allow "Authenticated SMTP" for this mailbox.';
    return 'The email provider refused the sign-in. Check the address, and use an app password (not your normal password).';
  }
  if (code === 'EDNS') return 'That mail server name could not be used. Check the spelling.';
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || code === 'ESOCKET') return 'Could not connect to the mail server. Check the server name and port.';
  return 'The email provider did not accept it' + (rc ? ' (code ' + rc + ')' : '') + '.';
}
// Errors after which every further message would fail too.
const stopsBatch = err => !!err && (err.code === 'EAUTH' || err.code === 'EDNS' || /5\.4\.5|daily.*(limit|quota)|limit exceeded/i.test(String(err.response || err.message || '')));

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// The letter a parent sees: school name on a navy band, the message, and how to reply. Inline styles and a table, because
// Gmail and Yahoo ignore style sheets.
function letter({ school, replyTo, subject, message }) {
  const font = 'font-family:Arial,Helvetica,sans-serif;';
  return `<!doctype html><html><body style="margin:0;padding:0;background:#eef1f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f6;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #dde2ea;">
<tr><td style="background:#152c58;border-bottom:4px solid #e2a526;padding:20px 26px;${font}color:#ffffff;font-size:19px;font-weight:bold;">${esc(school)}</td></tr>
<tr><td style="padding:26px 26px 8px;${font}color:#152c58;font-size:17px;font-weight:bold;line-height:1.4;">${esc(subject)}</td></tr>
<tr><td style="padding:8px 26px 28px;${font}color:#1f2937;font-size:15px;line-height:1.65;">${esc(message).replace(/\r?\n/g, '<br>')}</td></tr>
<tr><td style="padding:16px 26px;border-top:1px solid #e6eaf0;${font}color:#6b7280;font-size:12px;line-height:1.6;">Sent by ${esc(school)}. To reply, write to <a href="mailto:${esc(replyTo)}" style="color:#152c58;">${esc(replyTo)}</a>.</td></tr>
</table></td></tr></table></body></html>`;
}
// The message object for nodemailer. The sender is given as an object so a school name can never inject headers.
function compose(account, school, to, subject, message) {
  const name = account.fromName || school;
  return { from: { name, address: account.user }, to, subject: oneLine(subject, 200), text: message, html: letter({ school: name, replyTo: account.user, subject: oneLine(subject, 200), message }) };
}

module.exports = { PROVIDERS, readAccount, openTransport, explain, stopsBatch, compose, letter, validEmail, isPublic };
