const app = require('../src/app');

test('a report is accepted, and the log cannot be read without the platform sign-in', async () => {
  const server = app.listen(0), url = 'http://127.0.0.1:' + server.address().port + '/api/login-log';
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'lg1234567', at: new Date().toISOString(), username: '<img>', outcome: 'success' }) });
    expect(r.status).toBe(200);
    expect((await fetch(url)).status).toBe(401);
  } finally { server.close(); }
});
