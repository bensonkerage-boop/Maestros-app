process.env.NODE_ENV = 'test';
const app = require('../src/app');
const data = 'data:image/jpeg;base64,' + 'A'.repeat(2000);
let srv, token;
const call = async (method, path, body, t = token) => {
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: body && JSON.stringify(body) });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
beforeAll(async () => {
  await new Promise(r => { srv = app.listen(0, r); });
  token = (await call('POST', '/auth/register', { username: 'owner', password: 'Passw0rd!23' })).j.token;
});
afterAll(() => srv.close());
test('a photo is stored and read back only by a signed-in user', async () => {
  expect((await call('POST', '/photos', { photos: [{ id: '1-2-3', data }] })).s).toBe(200);
  expect((await call('GET', '/photos/1-2-3')).j.data).toBe(data);
  expect((await call('GET', '/photos/1-2-3', null, '')).s).toBe(401);
});
test('anything that is not a picture is refused', async () => {
  expect((await call('POST', '/photos', { photos: [{ id: '1-2-4', data: 'hello' }] })).s).toBe(400);
});
