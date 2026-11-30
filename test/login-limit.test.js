// Sign-in limit: only FAILED attempts count, per network address and username. Many people signing in from one shared address (school
// Wi-Fi, a mobile carrier) must never be locked out, while guessing one account's password is still capped.
process.env.AUTH_RATE_LIMIT = '5'; process.env.NODE_ENV = 'test';
const app = require('../src/app');
let srv;
beforeAll(() => new Promise(r => { srv = app.listen(0, () => r()); }));
afterAll(() => new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }));
const call = async (m, p, b) => {
  const r = await fetch(`http://127.0.0.1:${srv.address().port}${p}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: b && JSON.stringify(b) });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
test('successful sign-ins never run into the limit, however many', async () => {
  await call('POST', '/api/auth/register', { username: 'first-user', password: 'password123' });
  for (let i = 0; i < 12; i++) expect((await call('POST', '/api/auth/login', { username: 'first-user', password: 'password123' })).s).toBe(200);
});
test('wrong passwords for one account are capped, but other accounts from the same address still sign in', async () => {
  const codes = [];
  for (let i = 0; i < 8; i++) codes.push((await call('POST', '/api/auth/login', { username: 'victim', password: 'wrong-password' })).s);
  expect(codes).toContain(429);
  expect((await call('POST', '/api/auth/login', { username: 'first-user', password: 'password123' })).s).toBe(200);
});
