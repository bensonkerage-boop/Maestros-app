process.env.NODE_ENV = 'test';
const sent = [];
jest.mock('nodemailer', () => ({ createTransport: () => ({ sendMail: async m => { if (/bad/.test(m.to)) throw new Error('x'); sent.push(m); } }) }));
const app = require('../src/app');
const { normalizePhone, smsUnits } = require('../src/comms');
const realFetch = global.fetch;
let srv, ext = [], token, stkN = 0, queryAnswer = { ResponseCode: '0', ResultCode: '1037', ResultDesc: 'Timeout' };
beforeAll(async () => {
  await new Promise(r => { srv = app.listen(0, r); });
  global.fetch = (url, o) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, o);
    ext.push({ url: String(url), o });
    const json = b => Promise.resolve({ ok: true, status: 200, json: async () => b });
    if (/africastalking/.test(url)) return json({ SMSMessageData: { Recipients: String(o.body.get('to')).split(',').map(n => ({ number: n, statusCode: 100, status: 'Success', cost: 'KES 0.8', messageId: 'm' + n })) } });
    if (/oauth/.test(url)) return json({ access_token: 'tok' });
    if (/stkpushquery/.test(url)) return json(queryAnswer);
    if (/stkpush/.test(url)) return json({ ResponseCode: '0', CheckoutRequestID: 'ws_CO_' + (++stkN), CustomerMessage: 'ok' });
    if (/registerurl/.test(url)) return json({ ResponseCode: '0', ResponseDescription: 'Success' });
    return Promise.reject(new Error('unexpected ' + url));
  };
  const r = await call('POST', '/api/auth/register', { username: 'admin', password: 'password123' });
  token = r.j.token;
});
afterAll(() => { global.fetch = realFetch; return new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }); });
const call = async (m, p, b, t = token) => {
  const r = await global.fetch(`http://127.0.0.1:${srv.address().port}${p}`, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
const setEnv = o => Object.assign(process.env, o);

test('phone normalisation', () => {
  expect(normalizePhone('0712 345 678')).toBe('+254712345678');
  expect(normalizePhone('254112345678')).toBe('+254112345678');
  expect(normalizePhone('712345678')).toBe('+254712345678');
  expect(normalizePhone('+256700123456')).toBe('+256700123456');
  expect(normalizePhone('12345')).toBeNull();
  expect(smsUnits('a'.repeat(160))).toBe(1); expect(smsUnits('a'.repeat(161))).toBe(2);
});

test('all routes need sign-in', async () => {
  for (const [m, p] of [['GET', '/api/comms/status'], ['POST', '/api/sms/send'], ['POST', '/api/email/send'], ['POST', '/api/mpesa/stkpush'], ['GET', '/api/mpesa/status/x']])
    expect((await call(m, p, {}, null)).s).toBe(401);
});

test('unconfigured features answer 503 with what to set', async () => {
  expect((await call('GET', '/api/comms/status')).j).toMatchObject({ sms: false, email: false, mpesa: false });
  for (const p of ['/api/sms/send', '/api/email/send', '/api/mpesa/stkpush']) { const r = await call('POST', p, {}); expect(r.s).toBe(503); expect(r.j.error).toMatch(/not set up/); }
});

test('SMS: validates, dedupes, reports invalid numbers', async () => {
  setEnv({ AT_USERNAME: 'sandbox', AT_API_KEY: 'k' });
  expect((await call('POST', '/api/sms/send', { to: ['0712345678'], message: '' })).s).toBe(400);
  expect((await call('POST', '/api/sms/send', { to: [], message: 'hi' })).s).toBe(400);
  const r = await call('POST', '/api/sms/send', { to: ['0712345678', '+254712345678', 'abc', '0722000111'], message: 'Fees due' });
  expect(r.s).toBe(200);
  expect(r.j).toMatchObject({ sent: 2, failed: 1, units: 2 });
  const at = ext.find(e => /sandbox\.africastalking/.test(e.url));
  expect(at.o.headers.apiKey).toBe('k');
  expect(at.o.body.get('to')).toBe('+254712345678,+254722000111');
});

test('SMS: personalised messages array', async () => {
  const r = await call('POST', '/api/sms/send', { messages: [{ to: '0712345678', message: 'Hi A' }, { to: '0722000111', message: 'Hi B' }, { to: '0712345678', message: 'Hi A' }] });
  expect(r.j).toMatchObject({ sent: 2, failed: 0, units: 2 });
  expect((await call('POST', '/api/sms/send', { messages: [{ to: '0712345678' }] })).s).toBe(400);
});

test('email: personalised messages array', async () => {
  setEnv({ SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p' });
  const before = sent.length;
  const r = await call('POST', '/api/email/send', { messages: [{ email: 'a@x.com', subject: 'S1', message: 'm1' }, { email: 'b@x.com', subject: 'S2', message: 'm2' }] });
  expect(r.j.sent).toBe(2); expect(sent.slice(before).map(m => m.subject)).toEqual(['S1', 'S2']);
});

test('email: sends, flags bad addresses, escapes html', async () => {
  setEnv({ SMTP_HOST: 'h', SMTP_USER: 'u', SMTP_PASS: 'p' });
  const r = await call('POST', '/api/email/send', { to: [{ email: 'a@x.com' }, 'nope', { email: 'bad@x.com' }], subject: 'Hi', message: '<b>x</b>' });
  expect(r.j).toMatchObject({ sent: 1, failed: 2 });
  const m = sent.find(x => /&lt;b&gt;/.test(x.html)); expect(m.to).toBe('a@x.com');
});

test('M-Pesa: STK push, callback marks paid once, secret enforced', async () => {
  setEnv({ MPESA_CONSUMER_KEY: 'k', MPESA_CONSUMER_SECRET: 's', MPESA_SHORTCODE: '174379', MPESA_PASSKEY: 'pk', MPESA_CALLBACK_SECRET: 'sec', PUBLIC_URL: 'https://x.test/' });
  expect((await call('POST', '/api/mpesa/stkpush', { phone: '123', amount: 100 })).s).toBe(400);
  expect((await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 0 })).s).toBe(400);
  const r = await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 1500, reference: 'ADM123', purpose: 'fee', meta: { adm: '123' } });
  expect(r.s).toBe(202); expect(r.j.checkoutId).toBe('ws_CO_1');
  expect(ext.filter(e => /oauth/.test(e.url)).length).toBe(1);
  const stk = JSON.parse(ext.find(e => /stkpush/.test(e.url)).o.body);
  expect(stk).toMatchObject({ Amount: 1500, PartyA: '254712345678', CallBackURL: 'https://x.test/api/mpesa/callback/sec' });
  expect((await call('GET', '/api/mpesa/status/ws_CO_1')).j.status).toBe('pending');
  const cb = { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_1', ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1500 }, { Name: 'MpesaReceiptNumber', Value: 'QWE123' }, { Name: 'PhoneNumber', Value: 254712345678 }] } } } };
  await call('POST', '/api/mpesa/callback/wrong', cb, null);
  expect((await call('GET', '/api/mpesa/status/ws_CO_1')).j.status).toBe('pending');
  expect((await call('POST', '/api/mpesa/callback/sec', cb, null)).j.ResultCode).toBe(0);
  const st = (await call('GET', '/api/mpesa/status/ws_CO_1')).j;
  expect(st).toMatchObject({ status: 'paid', receipt: 'QWE123', amount: 1500, meta: { adm: '123' } });
  await call('POST', '/api/mpesa/callback/sec', { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_1', ResultCode: 1032 } } }, null);
  expect((await call('GET', '/api/mpesa/status/ws_CO_1')).j.status).toBe('paid');
  const rec = (await call('GET', '/api/mpesa/recent')).j.payments;
  expect(rec).toHaveLength(1); expect(rec[0]).toMatchObject({ receipt: 'QWE123', amount: 1500, meta: { adm: '123' } });
});

test('M-Pesa: token is cached between prompts', async () => {
  const before = ext.filter(e => /oauth/.test(e.url)).length;
  await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 10, reference: 'SMS10', purpose: 'sms' });
  expect(ext.filter(e => /oauth/.test(e.url)).length).toBe(before);
});

test('M-Pesa: a prompt with no callback is settled by asking Safaricom (STK Query)', async () => {
  const r = await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 700, reference: 'ADM9', purpose: 'fee' });
  const id = r.j.checkoutId;
  expect((await call('GET', '/api/mpesa/status/' + id)).j.status).toBe('pending');            // too soon to query
  expect(ext.some(e => /stkpushquery/.test(e.url))).toBe(false);
  const realNow = Date.now; Date.now = () => realNow() + 30000;
  try {
    const st = (await call('GET', '/api/mpesa/status/' + id)).j;
    expect(st.status).toBe('failed'); expect(st.reason).toBe('Timeout');
    expect(JSON.parse(ext.filter(e => /stkpushquery/.test(e.url)).pop().o.body)).toMatchObject({ CheckoutRequestID: id, BusinessShortCode: '174379' });
    // a payment Safaricom says succeeded but whose callback is missing stays pending (a query carries no M-Pesa code)
    const r2 = await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 5, purpose: 'fee' });
    queryAnswer = { ResponseCode: '0', ResultCode: '0', ResultDesc: 'ok' };
    Date.now = () => realNow() + 60000;
    const s2 = (await call('GET', '/api/mpesa/status/' + r2.j.checkoutId)).j;
    expect(s2.status).toBe('pending'); expect(s2.reason).toMatch(/Safaricom confirms/);
  } finally { Date.now = realNow; queryAnswer = { ResponseCode: '0', ResultCode: '1037', ResultDesc: 'Timeout' }; }
});

test('M-Pesa C2B: register, validate, confirm once, listed for receipting, twin of a prompt dropped', async () => {
  expect((await call('POST', '/api/mpesa/c2b/register', {}, null)).s).toBe(401);
  const rg = await call('POST', '/api/mpesa/c2b/register', {});
  expect(rg.s).toBe(200); expect(rg.j.registered).toBe(true);
  const reg = JSON.parse(ext.filter(e => /registerurl/.test(e.url)).pop().o.body);
  expect(reg).toMatchObject({ ShortCode: '174379', ResponseType: 'Completed', ConfirmationURL: 'https://x.test/api/pay/c2b/confirm/sec', ValidationURL: 'https://x.test/api/pay/c2b/validate/sec' });
  expect(reg.ConfirmationURL + reg.ValidationURL).not.toMatch(/mpesa|safaricom/i);          // Daraja refuses URLs containing these words
  expect((await call('POST', '/api/pay/c2b/validate/sec', {}, null)).j.ResultCode).toBe(0);
  expect((await call('POST', '/api/pay/c2b/validate/nope', {}, null)).j.ResultCode).not.toBe(0);
  const pay = { TransactionType: 'Pay Bill', TransID: 'SLK1A2B3C4', TransTime: '20261218093000', TransAmount: '2500.00', BillRefNumber: '1045', MSISDN: '254712345678', FirstName: 'Jane', LastName: 'Wanjiku' };
  await call('POST', '/api/pay/c2b/confirm/nope', pay, null);
  expect((await call('GET', '/api/mpesa/recent')).j.payments.some(p => p.receipt === 'SLK1A2B3C4')).toBe(false);
  expect((await call('POST', '/api/pay/c2b/confirm/sec', pay, null)).j.ResultCode).toBe(0);
  await call('POST', '/api/pay/c2b/confirm/sec', pay, null);                                  // redelivery
  await call('POST', '/api/pay/c2b/confirm/sec', { ...pay, TransID: 'bad id', TransAmount: '0' }, null);
  let list = (await call('GET', '/api/mpesa/recent')).j.payments.filter(p => p.receipt === 'SLK1A2B3C4');
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ amount: 2500, purpose: 'fee', reference: '1045', meta: { adm: '1045', payer: 'Jane Wanjiku' }, paidAt: '2026-12-18T06:30:00.000Z' });
  // the same code reported by an STK prompt raised here: only the prompt's record is kept
  const r = await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 800, reference: '1046', purpose: 'fee', meta: { adm: '1046' } });
  await call('POST', '/api/mpesa/callback/sec', { Body: { stkCallback: { CheckoutRequestID: r.j.checkoutId, ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: 800 }, { Name: 'MpesaReceiptNumber', Value: 'TWIN123456' }, { Name: 'PhoneNumber', Value: 254712345678 }] } } } }, null);
  await call('POST', '/api/pay/c2b/confirm/sec', { ...pay, TransID: 'TWIN123456', TransAmount: '800', BillRefNumber: '1046' }, null);
  list = (await call('GET', '/api/mpesa/recent')).j.payments.filter(p => p.receipt === 'TWIN123456');
  expect(list).toHaveLength(1); expect(list[0].meta).toMatchObject({ adm: '1046' });
});

test('status names exactly which settings are missing or unusable (names only, never values)', async () => {
  const keys = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'PUBLIC_URL', 'MPESA_CALLBACK_SECRET'];
  const saved = {}; keys.forEach(k => { saved[k] = process.env[k]; delete process.env[k]; });
  try {
    let st = (await call('GET', '/api/comms/status')).j;
    expect(st.mpesa).toBe(false);
    expect(st.missing.mpesa).toEqual(keys);
    setEnv({ MPESA_CONSUMER_KEY: 'k', MPESA_CONSUMER_SECRET: 's', MPESA_SHORTCODE: '174379', MPESA_PASSKEY: 'pk', PUBLIC_URL: 'http://not-secure.example', MPESA_CALLBACK_SECRET: 'has/slash' });
    st = (await call('GET', '/api/comms/status')).j;
    expect(st.mpesa).toBe(false);
    expect(st.missing.mpesa.join(' ')).toMatch(/PUBLIC_URL \(must start with https/);
    expect(st.missing.mpesa.join(' ')).toMatch(/MPESA_CALLBACK_SECRET \(letters/);
    expect(JSON.stringify(st)).not.toMatch(/has\/slash|pk"/);
    setEnv({ PUBLIC_URL: 'https://masms.example.com', MPESA_CALLBACK_SECRET: 'Abc123XyZ' });
    st = (await call('GET', '/api/comms/status')).j;
    expect(st.mpesa).toBe(true); expect(st.missing.mpesa).toEqual([]);
    // and a prompt is then really sent, with the callback address Safaricom will call back
    ext.length = 0;
    const r = await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 10, reference: 'ADM1' });
    expect(r.s).toBe(202);
    const body = JSON.parse(ext.find(e => /stkpush\/v1\/processrequest/.test(e.url)).o.body);
    expect(body.CallBackURL).toBe('https://masms.example.com/api/mpesa/callback/Abc123XyZ');
    expect(body.PhoneNumber).toBe('254712345678');
  } finally { keys.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }); }
});

test('platform owner saves M-Pesa / SMS / email details in the app: encrypted, masked, used straight away, testable', async () => {
  const keys = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'PUBLIC_URL', 'MPESA_CALLBACK_SECRET', 'MPESA_ENV'];
  const saved = {}; keys.forEach(k => { saved[k] = process.env[k]; delete process.env[k]; });
  try {
    expect((await call('GET', '/api/comms/config', null, null)).s).toBe(401);
    // bad values are refused with a plain reason
    expect((await call('PUT', '/api/comms/config', { values: { PUBLIC_URL: 'http://x.com' } })).s).toBe(400);
    expect((await call('PUT', '/api/comms/config', { values: { MPESA_CALLBACK_SECRET: 'a/b' } })).s).toBe(400);
    expect((await call('PUT', '/api/comms/config', { values: { NOT_A_SETTING: 'x' } })).s).toBe(400);
    const put = await call('PUT', '/api/comms/config', { values: { MPESA_ENV: 'sandbox', MPESA_CONSUMER_KEY: 'KEY12345', MPESA_CONSUMER_SECRET: 'SECRET6789', MPESA_SHORTCODE: '174379', MPESA_PASSKEY: 'PASSKEY-ABCD', PUBLIC_URL: 'https://school.example.com/', MPESA_CALLBACK_SECRET: 'CallbackSecret9' } });
    expect(put.s).toBe(200); expect(put.j.mpesa).toBe(true);
    // the browser never gets a secret back, only the last 4 characters
    const cfg = (await call('GET', '/api/comms/config')).j;
    const f = Object.fromEntries(cfg.fields.map(x => [x.key, x]));
    expect(f.MPESA_CONSUMER_SECRET.set).toBe(true); expect(f.MPESA_CONSUMER_SECRET.preview).toBe('••••6789'); expect(f.MPESA_CONSUMER_SECRET.value).toBe('');
    expect(f.PUBLIC_URL.value).toBe('https://school.example.com'); expect(f.PUBLIC_URL.source).toBe('app');
    expect(JSON.stringify(cfg)).not.toMatch(/SECRET6789|PASSKEY-ABCD|CallbackSecret9/);
    // stored encrypted
    const { getStore } = require('../src/store');
    const raw = await (await getStore()).getTx('__comms_config__');
    expect(JSON.stringify(raw)).not.toMatch(/SECRET6789|PASSKEY-ABCD|CallbackSecret9|school\.example/);
    // a prompt now works with the saved details, and the test button reaches Safaricom
    ext.length = 0;
    expect((await call('POST', '/api/mpesa/stkpush', { phone: '0712345678', amount: 5 })).s).toBe(202);
    expect(JSON.parse(ext.find(e => /processrequest/.test(e.url)).o.body).CallBackURL).toBe('https://school.example.com/api/mpesa/callback/CallbackSecret9');
    const t = (await call('POST', '/api/comms/config/test', { kind: 'mpesa' })).j;
    expect(t.ok).toBe(true);
    // leaving a box empty keeps the value; null removes it
    await call('PUT', '/api/comms/config', { values: { MPESA_PASSKEY: '' } });
    expect((await call('GET', '/api/comms/status')).j.mpesa).toBe(true);
    await call('PUT', '/api/comms/config', { values: { MPESA_PASSKEY: null } });
    const st = (await call('GET', '/api/comms/status')).j;
    expect(st.mpesa).toBe(false); expect(st.missing.mpesa).toEqual(['MPESA_PASSKEY']);
    expect((await call('POST', '/api/comms/config/test', { kind: 'mpesa' })).j.message).toMatch(/MPESA_PASSKEY/);
  } finally {
    await call('PUT', '/api/comms/config', { values: Object.fromEntries(['MPESA_ENV', 'MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'PUBLIC_URL', 'MPESA_CALLBACK_SECRET'].map(k => [k, null])) });
    keys.forEach(k => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
  }
});
