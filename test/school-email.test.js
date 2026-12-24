// Each school connects its own email account; parents receive mail from the school.
process.env.NODE_ENV = 'test';
const mockOpened = [], mockSent = [];
let mockRefuse = false;
jest.mock('nodemailer', () => ({ createTransport: o => { mockOpened.push(o); return {
  verify: async () => { if (mockRefuse) throw Object.assign(new Error('bad login'), { code: 'EAUTH', responseCode: 535 }); },
  sendMail: async m => { if (/limit/.test(m.to)) throw Object.assign(new Error('x'), { response: '550 5.4.5 Daily user sending limit exceeded' }); mockSent.push(m); },
  close() {} }; } }));
jest.mock('dns', () => ({ ...jest.requireActual('dns'), promises: { ...jest.requireActual('dns').promises,
  lookup: async h => (h === 'inside.example.com' ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]) } }));
const app = require('../src/app');
const { readAccount, compose, isPublic } = require('../src/school-mail');
let srv, admin, clerk;
const call = async (m, p, b, t = admin) => {
  const r = await fetch(`http://127.0.0.1:${srv.address().port}${p}`, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: m === 'GET' ? undefined : JSON.stringify(b || {}) });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
const gmail = { provider: 'gmail', user: 'office@gmail.com', pass: 'abcd efgh ijkl mnop', fromName: 'Hill School' };
beforeAll(async () => {
  await new Promise(r => { srv = app.listen(0, r); });
  admin = (await call('POST', '/api/auth/register', { username: 'admin', password: 'password123' }, null)).j.token;
  await call('POST', '/api/auth/register', { username: 'clerk', password: 'password123', role: 'staff' });
  clerk = (await call('POST', '/api/auth/login', { username: 'clerk', password: 'password123' }, null)).j.token;
});
afterAll(() => new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }));

test('a sign-in the provider refuses is not saved', async () => {
  mockRefuse = true;
  const r = await call('PUT', '/api/email/school', gmail);
  mockRefuse = false;
  expect(r.s).toBe(400); expect(r.j.error).toMatch(/app password/);
  expect((await call('GET', '/api/email/school')).j.configured).toBe(false);
});
test('admin connects Gmail; the password is never sent back; staff without an administrator password cannot change it', async () => {
  expect((await call('PUT', '/api/email/school', gmail, clerk)).s).toBe(403);
  expect((await call('PUT', '/api/email/school', gmail)).s).toBe(200);
  expect(mockOpened.at(-1)).toMatchObject({ port: 465, secure: true, auth: { user: 'office@gmail.com', pass: 'abcdefghijklmnop' }, tls: { servername: 'smtp.gmail.com' } });
  const a = (await call('GET', '/api/email/school')).j, c = (await call('GET', '/api/email/school', null, clerk)).j;
  expect(a).toMatchObject({ configured: true, needsConfirm: false, account: { user: 'office@gmail.com', hasPassword: true } });
  expect(JSON.stringify(a) + JSON.stringify(c)).not.toMatch(/abcdefgh/);
  expect(c.account.hasPassword).toBe(true);
  expect((await call('GET', '/api/comms/status', null, clerk)).j).toMatchObject({ email: true, emailFrom: 'office@gmail.com' });
});
test('shared staff sign-in: only an administrator\'s own password can change the address', async () => {
  const jwt = require('jsonwebtoken'), { getStore } = require('../src/store'), { pwHash } = require('../src/recover');
  const pw = p => ({ s: 'salt', h: pwHash('salt', p) });
  const s = await getStore(), code = 'hill';
  await s.createTenant({ code, name: 'Hill School', active: true });
  await s.saveTx('dir:' + code, { savedAt: new Date().toISOString(), data: { schools: ['Hill School'], platform: {}, schoolData: { 'Hill School': { systemUsers: [
    { name: 'Jane Admin', role: 'Administrator', status: 'Active', pw: pw('secretpass1') },
    { name: 'Tom Teach', role: 'Teacher', status: 'Active', pw: pw('secretpass2') },
    { name: 'New Boss', role: 'Administrator', status: 'Active' } ], teachersList: [], staffList: [], students: [] } } } });
  const staff = jwt.sign({ sub: 'staff:' + code, username: 'staff@' + code, role: 'staff', tenant: code, staff: true }, process.env.JWT_SECRET || 'dev-only-secret');
  const put = confirm => call('PUT', '/api/email/school', { ...gmail, confirm }, staff);
  expect((await call('GET', '/api/email/school', null, staff)).j).toMatchObject({ needsConfirm: true, configured: false });
  expect((await put()).s).toBe(403);
  expect((await put({ username: 'tomteach@hillsenior', password: 'secretpass2' })).s).toBe(403);
  expect((await put({ username: 'newboss@hillsenior', password: 'welcome' })).j.error).toMatch(/temporary/);
  expect((await put({ username: 'janeadmin@hillsenior', password: 'secretpass1' })).s).toBe(200);
  expect((await call('DELETE', '/api/email/school', {}, staff)).s).toBe(403);
});

test('mail to parents goes from the school, to any provider', async () => {
  const r = await call('POST', '/api/email/send', { to: ['a@yahoo.com', 'b@outlook.com', 'bad'], subject: 'Fees', message: 'Dear <parent>' }, clerk);
  expect(r.j).toMatchObject({ sent: 2, failed: 1 });
  expect(mockSent.at(-1).from).toEqual({ name: 'Hill School', address: 'office@gmail.com' });
  expect(mockSent.at(-1).html).toContain('Dear &lt;parent&gt;');
});
test('the daily limit stops the batch with a clear reason', async () => {
  const before = mockSent.length;
  const r = await call('POST', '/api/email/send', { to: ['limit@x.com', 'c@x.com'], subject: 's', message: 'm' });
  expect(mockSent.length).toBe(before);
  expect(r.j.results.map(x => x.status)).toEqual([expect.stringMatching(/daily sending limit/), expect.stringMatching(/daily sending limit/)]);
});
test('a saved password is not reused for another address or server', () => {
  const old = readAccount(gmail).account;
  expect(readAccount({ ...gmail, pass: '' }, old).account.pass).toBe('abcdefghijklmnop');
  expect(readAccount({ ...gmail, pass: '', user: 'else@gmail.com' }, old).error).toBeTruthy();
  expect(readAccount({ ...gmail, pass: '', provider: 'other', host: 'evil.example.com' }, old).error).toBeTruthy();
});
test('refuses Outlook.com senders, odd ports and servers inside the network', async () => {
  expect(readAccount({ ...gmail, user: 'school@hotmail.com' }).error).toMatch(/Hotmail/);
  expect(readAccount({ ...gmail, provider: 'other', host: 'mail.x.ac.ke', port: 22 }).error).toMatch(/Port/);
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fd00::1']) expect(isPublic(ip)).toBe(false);
  const r = await call('PUT', '/api/email/school', { ...gmail, provider: 'other', host: 'inside.example.com', port: 465 });
  expect(r.s).toBe(400);
});
test('a school name cannot inject headers, and disconnecting removes the account', async () => {
  const m = compose(readAccount({ ...gmail, fromName: 'A\r\nBcc: x@y.com' }).account, 'S', 'p@x.com', 'hi\nthere', 'm');
  expect(m.from.name).not.toMatch(/[\r\n]/); expect(m.subject).toBe('hi there');
  expect((await call('DELETE', '/api/email/school')).s).toBe(200);
  expect((await call('GET', '/api/comms/status')).j).toMatchObject({ email: false, emailFrom: '' });
});
