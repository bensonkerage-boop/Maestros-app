// SMS credits are held and allocated on the server, and each school's fees go to its own M-Pesa account.
process.env.NODE_ENV = 'test';
Object.assign(process.env, { AT_USERNAME: 'sandbox', AT_API_KEY: 'k', MPESA_CONSUMER_KEY: 'pk', MPESA_CONSUMER_SECRET: 'ps', MPESA_SHORTCODE: '111111', MPESA_PASSKEY: 'pp', MPESA_CALLBACK_SECRET: 'secret123', PUBLIC_URL: 'https://x.test' });
const app = require('../src/app');
const realFetch = global.fetch;
let srv, owner, alpha, beta, stk = 0, prompts = [], refuse = false;
const call = async (method, path, body, token) => {
  const r = await global.fetch(`http://127.0.0.1:${srv.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
const balance = async t => (await call('GET', '/sms/wallet', null, t)).j.balance;
const paid = (id, amount) => call('POST', '/mpesa/callback/secret123', { Body: { stkCallback: { CheckoutRequestID: id, ResultCode: 0, CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, { Name: 'MpesaReceiptNumber', Value: 'QK' + id }] } } } });

beforeAll(async () => {
  await new Promise(r => { srv = app.listen(0, r); });
  global.fetch = async (url, o) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, o);
    const ok = j => ({ ok: true, status: 200, json: async () => j });
    if (/version1\/user/.test(url)) return ok({ UserData: { balance: 'KES 900' } });
    if (/africastalking/.test(url)) return ok({ SMSMessageData: { Recipients: o.body.get('to').split(',').map(number => ({ number, statusCode: refuse ? 403 : 101, status: refuse ? 'InvalidPhoneNumber' : 'Success' })) } });
    if (/oauth/.test(url)) return ok({ access_token: 't' });
    if (/processrequest/.test(url)) { prompts.push(JSON.parse(o.body)); return ok({ ResponseCode: '0', CheckoutRequestID: 'co' + (++stk) }); }
    throw new Error('unexpected ' + url);
  };
  owner = (await call('POST', '/auth/register', { username: 'owner', password: 'password123' })).j.token;
  const school = async (name, user) => {
    await call('POST', '/schools', { name, adminUsername: user, adminPassword: 'password123' }, owner);
    return (await call('POST', '/auth/login', { username: user, password: 'password123' })).j.token;
  };
  await call('GET', '/sms/wallet', null, owner);                 // the feature is now live: schools made after this start at 0
  await new Promise(r => setTimeout(r, 5));
  alpha = await school('Alpha School', 'alpha'); beta = await school('Beta School', 'beta');
});
afterAll(() => { global.fetch = realFetch; return new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }); });

test('a new school has no credits and cannot send or allocate itself any', async () => {
  expect(await balance(alpha)).toBe(0);
  expect((await call('POST', '/sms/send', { to: ['0712345678'], message: 'hi' }, alpha)).s).toBe(402);
  expect((await call('POST', '/sms/allocate', { code: 'alpha-school', qty: 50 }, alpha)).s).toBe(403);
  expect((await call('GET', '/sms/wallets', null, alpha)).s).toBe(403);
});

test('allocated credits are spent by sends and given back when a text fails', async () => {
  expect((await call('POST', '/sms/allocate', { code: 'alpha-school', qty: 3 }, owner)).j.balance).toBe(3);
  const r = await call('POST', '/sms/send', { to: ['0712345678', '0722000111'], message: 'hi' }, alpha);
  expect(r.j).toMatchObject({ sent: 2, balance: 1 });
  refuse = true;
  expect((await call('POST', '/sms/send', { to: ['0712345678'], message: 'hi' }, alpha)).j).toMatchObject({ sent: 0, balance: 1 });
  refuse = false;
  expect((await call('POST', '/sms/allocate', { code: 'alpha-school', qty: -5 }, owner)).s).toBe(400);
  expect(await balance(beta)).toBe(0);
  const all = (await call('GET', '/sms/wallets', null, owner)).j;
  expect(all.providerBalance).toBe('KES 900');
  expect(all.schools.find(s => s.code === 'alpha-school')).toMatchObject({ balance: 1, used: 2 });
});

test('a request is added once, only when the platform owner approves it', async () => {
  const { ref } = (await call('POST', '/sms/request', { qty: 40 }, beta)).j.request;
  expect(await balance(beta)).toBe(0);
  expect((await call('POST', '/sms/requests/resolve', { code: 'beta-school', ref, approve: true }, beta)).s).toBe(403);
  expect((await call('POST', '/sms/requests/resolve', { code: 'beta-school', ref, approve: true }, owner)).s).toBe(200);
  expect((await call('POST', '/sms/requests/resolve', { code: 'beta-school', ref, approve: true }, owner)).s).toBe(404);
  expect(await balance(beta)).toBe(40);
});

test('an SMS bundle is paid to the platform and credited by the money received, once', async () => {
  const id = (await call('POST', '/mpesa/stkpush', { phone: '0712345678', amount: 950, reference: 'SMS99999', purpose: 'sms' }, beta)).j.checkoutId;
  expect(prompts.at(-1).BusinessShortCode).toBe('111111');
  await paid(id, 950); await paid(id, 950);
  expect(await balance(beta)).toBe(1040);
});

test('school fees go to the school\'s own account, and not to the platform when it has none', async () => {
  const fee = { phone: '0712345678', amount: 100, purpose: 'fee' };
  expect((await call('POST', '/mpesa/stkpush', fee, alpha)).s).toBe(503);
  expect((await call('GET', '/comms/status', null, alpha)).j).toMatchObject({ mpesa: false, mpesaSms: true });
  expect((await call('PUT', '/schools/alpha-school/mpesa', { values: { MPESA_SHORTCODE: '222222' } }, alpha)).s).toBe(403);
  await call('PUT', '/schools/alpha-school/mpesa', { values: { MPESA_CONSUMER_KEY: 'ak', MPESA_CONSUMER_SECRET: 'alpha-secret', MPESA_SHORTCODE: '222222', MPESA_PASSKEY: 'apk' } }, owner);
  expect((await call('POST', '/mpesa/stkpush', fee, alpha)).s).toBe(202);
  expect(prompts.at(-1)).toMatchObject({ BusinessShortCode: '222222', PartyB: '222222' });
  expect((await call('POST', '/mpesa/stkpush', fee, beta)).s).toBe(503);
  const shown = (await call('GET', '/schools/alpha-school/mpesa', null, owner)).j;
  expect(JSON.stringify(shown)).not.toContain('alpha-secret');
});

test('a payment made straight to a school\'s Paybill is filed under that school', async () => {
  await call('POST', '/pay/c2b/confirm/secret123/alpha-school', { TransID: 'ABC123DEF4', TransAmount: 700, BillRefNumber: '12' });
  expect((await call('GET', '/mpesa/recent', null, alpha)).j.payments.map(p => p.receipt)).toContain('ABC123DEF4');
  expect((await call('GET', '/mpesa/recent', null, beta)).j.payments.map(p => p.receipt)).not.toContain('ABC123DEF4');
});
