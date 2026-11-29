/** @jest-environment jsdom */
// Device side of the patch upload (scripts/cloud-sync.js + scripts/patch.js): once the server has confirmed a copy, a change is sent as a small
// patch built against it; whenever the server cannot apply it ({ sendFull: true }, an old server, ...) the whole data is uploaded as before.
const fs = require('fs'), path = require('path');
const P = require('../scripts/patch');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
const clone = v => JSON.parse(JSON.stringify(v));

const big = n => ({ _meta: { exportedAt: 'old', version: 2 }, schools: ['A'], currentSchool: 'A', schoolProfiles: {}, schoolData: { A: { students: Array.from({ length: n }, (_, i) => ({ id: 's' + i, name: 'Learner ' + i, adm: 'A' + i, notes: 'x'.repeat(100) })) } } });

// A server that behaves like the real one: applies a patch only to the exact version and content it was built on.
function setup({ n = 1500, patch = 'ok', put } = {}) {
  jest.useFakeTimers();
  localStorage.clear(); localStorage.setItem('masmsCloudToken', 't');
  const server = { version: 1, data: big(n) }, log = [], mode = { patch };
  window.fetch = jest.fn((url, opt) => {
    const m = (opt && opt.method) || 'GET', ok = (j, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(j) });
    if (/\/auth\/me$/.test(url)) return ok({ username: 'u', tenant: 'default' });   // (a different tenant than the stored one would reload the page)
    if (/\/data$/.test(url) && m === 'GET') return ok({ version: server.version, data: clone(server.data), updatedBy: 'x' });   // a copy: the device must not write into the server's object
    if (/\/data\/patch$/.test(url) && m === 'POST') {
      const b = JSON.parse(opt.body); log.push({ kind: 'patch', bytes: opt.body.length, baseVersion: b.baseVersion });
      if (mode.patch === '404') return ok({ error: 'Not found' }, 404);
      if (mode.patch === '500') return ok({ error: 'down' }, 500);
      if (mode.patch === 'garbage') return ok({});
      if (mode.patch === 'sendFull' || b.baseVersion !== server.version || b.baseHash !== P.hash(server.data)) return ok({ sendFull: true, reason: 'stale' });
      let next; try { next = P.apply(server.data, b.patch); } catch (e) { return ok({ sendFull: true, reason: 'apply' }); }
      if (P.hash(next) !== b.hash) return ok({ sendFull: true, reason: 'hash' });
      server.data = next; server.version++; return ok({ version: server.version });
    }
    if (/\/data$/.test(url) && m === 'PUT') {
      const b = JSON.parse(opt.body); log.push({ kind: 'full', bytes: opt.body.length, baseVersion: b.baseVersion });
      if (put) { const r = put(b, server); if (r) return r; }
      if (b.baseVersion !== server.version) return ok({ error: 'Data changed elsewhere' }, 409);
      server.data = b.data; server.version++; return ok({ version: server.version });
    }
    return ok({});
  });
  window.eval(`
    var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:[]}}, students=schoolData.A.students;
    function collectBackupData(){ schoolData.A.students=students; return {_meta:{exportedAt:new Date().toISOString(),version:2},schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(n){ students=schoolData[n].students; } function applyPlatformData(){} function render(){}
  `);
  window.MASMS_NO_XHR = true;   // jsdom: uploads go through the mocked fetch
  window.eval(read('local-store.js')); window.eval(read('patch.js')); window.eval(read('cloud-sync.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
  const mine = () => clone(window.eval('collectBackupData()'));
  const edit = async (code) => { window.eval(code + '; render();'); await jest.advanceTimersByTimeAsync(3500); await flush(); };
  return { server, log, mode, mine, edit, boot: async () => { await jest.advanceTimersByTimeAsync(50); await flush(); } };
}
afterEach(() => { jest.useRealTimers(); });

test('a small change on big data goes up as a small patch, and the server ends up with exactly this device\'s copy', async () => {
  const t = setup();
  await t.boot();
  expect(t.log).toEqual([]);                                            // starting up only loads
  await t.edit(`students[3].name='Renamed'`);
  expect(t.log.map(l => l.kind)).toEqual(['patch']);
  expect(t.log[0].bytes).toBeLessThan(600);                            // the data is ~250 KB
  expect(t.server.version).toBe(2);
  expect(P.hash(t.server.data)).toBe(P.hash(t.mine()));
  expect(t.server.data.schoolData.A.students[3].name).toBe('Renamed');
});

test('patches chain: the next change builds on the version the last patch made', async () => {
  const t = setup();
  await t.boot();
  await t.edit(`students[1].name='One'`);
  await t.edit(`students.push({id:'new',name:'Newcomer',adm:'N1',notes:''})`);
  await t.edit(`students.splice(5,1)`);
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'patch', 'patch']);
  expect(t.log.map(l => l.baseVersion)).toEqual([1, 2, 3]);
  expect(t.server.version).toBe(4);
  expect(P.hash(t.server.data)).toBe(P.hash(t.mine()));
});

test('after a full upload the next change is a patch again (the full upload becomes the new base)', async () => {
  const t = setup({ patch: 'sendFull' });
  await t.boot();
  await t.edit(`students[2].name='A'`);                                // patch refused -> full upload in the same save
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'full']);
  expect(t.server.version).toBe(2);
  t.mode.patch = 'ok';
  await t.edit(`students[2].name='B'`);
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'full', 'patch']);
  expect(t.server.version).toBe(3);
  expect(P.hash(t.server.data)).toBe(P.hash(t.mine()));
});

test('sendFull because the server holds a newer version: the full upload gets the ordinary 409 handling', async () => {
  const t = setup();
  await t.boot();
  t.server.version = 2; t.server.data = clone(t.server.data); t.server.data.schoolData.A.students[9].name = 'Other device';   // someone saved
  await t.edit(`students[1].name='Mine'`);
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'full']);          // patch -> sendFull, full -> 409 -> the existing pull() takes over
  expect(t.server.version).toBeGreaterThanOrEqual(2);
});

test('an old server without the patch route: falls back to the full upload and stops trying patches', async () => {
  const t = setup({ patch: '404' });
  await t.boot();
  await t.edit(`students[1].name='a'`);
  await t.edit(`students[1].name='b'`);
  await t.edit(`students[1].name='c'`);
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'full', 'full', 'full']);   // only the first one asked
  expect(t.server.version).toBe(4);
  expect(P.hash(t.server.data)).toBe(P.hash(t.mine()));
});

test('an unusable answer to a patch (neither a version nor sendFull) is treated as "send everything"', async () => {
  const t = setup({ patch: 'garbage' });
  await t.boot();
  await t.edit(`students[1].name='a'`);
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'full']);
  expect(P.hash(t.server.data)).toBe(P.hash(t.mine()));
});

test('a server that keeps refusing patches is left alone after three refusals', async () => {
  const t = setup({ patch: 'sendFull' });
  await t.boot();
  for (let i = 0; i < 5; i++) await t.edit(`students[1].name='v${i}'`);
  expect(t.log.filter(l => l.kind === 'patch').length).toBe(3);
  expect(t.log.filter(l => l.kind === 'full').length).toBe(5);
});

test('no signal / server error on a patch is a failed upload, not a reason to send the whole data into the same failure', async () => {
  const t = setup({ patch: '500' });
  await t.boot();
  await t.edit(`students[1].name='a'`);
  expect(t.log.map(l => l.kind)).toEqual(['patch']);
  expect(window.MASMS_CLOUD.state()).toBe('err');
  t.mode.patch = 'ok';                                                 // the connection is back: the change goes up by itself
  await jest.advanceTimersByTimeAsync(4000); await flush();
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'patch']);
  expect(t.server.version).toBe(2);
  expect(P.hash(t.server.data)).toBe(P.hash(t.mine()));
  expect(window.MASMS_CLOUD.state()).toBe('ok');
});

test('small data is uploaded whole (a patch would not save anything)', async () => {
  const t = setup({ n: 20 });
  await t.boot();
  await t.edit(`students[1].name='a'`);
  expect(t.log.map(l => l.kind)).toEqual(['full']);
});

test('when the server merged learners\' attempts into the save, no patch is built on the copy it no longer equals', async () => {
  const t = setup({ put: (b, s) => { if (b.baseVersion === s.version && !s.merged) { s.merged = true; s.data = b.data; s.version += 2; return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ version: s.version, merged: true }) }); } } , patch: 'sendFull' });
  await t.boot();
  await t.edit(`students[1].name='a'`);                                // patch -> sendFull -> full -> merged
  expect(t.log.map(l => l.kind)).toEqual(['patch', 'full']);
  t.mode.patch = 'ok';
  const before = t.log.length;
  await t.edit(`students[1].name='b'`);
  const kinds = t.log.slice(before).map(l => l.kind);
  expect(kinds[0]).toBe('full');                                       // the base is not the server's copy any more: nothing is built on it
  expect(kinds).not.toContain('patch');
});
