// Bulk SMS: phone numbers as schools type them, many personalised texts, and provider refusals.
process.env.NODE_ENV = 'test';
const fs = require('fs'), path = require('path');
const app = require('../src/app');
const html = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8').replace(/\r\n/g, '\n');
const splitPhones = new Function(html.match(/function splitPhones\(raw\)\{[\s\S]*?\n\}/)[0] + ';return splitPhones;')();

const realFetch = global.fetch;
let srv, token, provider, live = 0, peak = 0;
const call = async (body) => {
  const r = await global.fetch(`http://127.0.0.1:${srv.address().port}/api/sms/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  return r.json();
};
const accept = (to, statusCode = 101) => ({ SMSMessageData: { Recipients: to.map(number => ({ number, statusCode, status: 'Success' })) } });
beforeAll(async () => {
  Object.assign(process.env, { AT_USERNAME: 'sandbox', AT_API_KEY: 'k' });
  await new Promise(r => { srv = app.listen(0, r); });
  global.fetch = async (url, o) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, o);
    peak = Math.max(peak, ++live);
    await new Promise(r => setTimeout(r, 20));
    live--;
    return { ok: true, status: 201, json: async () => provider(o.body.get('to').split(',')) };
  };
  const reg = await global.fetch(`http://127.0.0.1:${srv.address().port}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'password123' }) });
  token = (await reg.json()).token;
});
afterAll(() => { global.fetch = realFetch; return new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }); });

test('numbers typed with spaces stay whole; several numbers are still separated', () => {
  expect(splitPhones('0712 345 678')).toEqual(['0712 345 678']);
  expect(splitPhones('+254 712 345 678')).toEqual(['+254 712 345 678']);
  expect(splitPhones('0712 345 678, 0722-000-111')).toEqual(['0712 345 678', '0722-000-111']);
  expect(splitPhones('0712345678 0722000111')).toEqual(['0712345678', '0722000111']);
  expect(splitPhones('0712 345 678 0722 017 345')).toEqual(['0712 345 678', '0722 017 345']);
  expect(splitPhones('712345678 722000111')).toEqual(['712345678', '722000111']);
  expect(splitPhones('No number on file')).toEqual([]);
});

test('100 personalised texts are sent several at a time, and queued counts as sent', async () => {
  provider = to => accept(to, 102);
  peak = 0;
  const r = await call({ messages: Array.from({ length: 100 }, (_, i) => ({ to: '07' + String(10000000 + i), message: 'Hi ' + i })) });
  expect(r).toMatchObject({ sent: 100, failed: 0, units: 100 });
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(10);
});

test('a request the provider refuses is reported for every number', async () => {
  provider = () => ({ SMSMessageData: { Message: 'InvalidSenderId', Recipients: [] } });
  const r = await call({ to: ['0712345678', '0722000111'], message: 'x' });
  expect(r).toMatchObject({ sent: 0, failed: 2, units: 0 });
  expect(r.results[0].status).toMatch(/InvalidSenderId/);
});

