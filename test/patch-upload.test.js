// POST /api/data/patch: the server applies a device's patch only to the exact copy it was built on, and otherwise answers { sendFull: true }.
process.env.AUTH_RATE_LIMIT = '1000';
process.env.NODE_ENV = 'test';
const app = require('../src/app');
const { getStore } = require('../src/store');
const P = require('../scripts/patch');
let srv, base, admin;
beforeAll(() => new Promise(r => { srv = app.listen(0, () => r()); }));
afterAll(() => new Promise(r => { srv.closeAllConnections?.(); srv.close(() => r()); }));
const call = async (m, p, b, t) => {
  base = `http://127.0.0.1:${srv.address().port}`;
  const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: b && JSON.stringify(b) });
  return { s: r.status, j: await r.json().catch(() => ({})) };
};
const clone = v => JSON.parse(JSON.stringify(v));
const school = n => ({ _meta: { exportedAt: 'a', version: 2 }, schools: ['S'], currentSchool: 'S', schoolData: { S: { students: Array.from({ length: n }, (_, i) => ({ id: 'i' + i, admissionNumber: 'A' + i, name: 'L' + i })), marksData: { A1: { Maths: { t1: 50 } } }, settings: {} } } });
// what a device sends: patch against `from`, expecting `to`
const send = (from, to, version, token = admin, extra = {}) => call('POST', '/api/data/patch', { baseVersion: version, baseHash: P.hash(from), hash: P.hash(to), patch: P.diff(from, to) || {}, ...extra }, token);

let v0, v1;
beforeAll(async () => {
  admin = (await call('POST', '/api/auth/register', { username: 'Admin', password: 'password123' })).j.token;
  v0 = school(300);
});

describe('patch upload', () => {
  test('no data on the server yet, or a bad body: sendFull / 400', async () => {
    const r = await send(v0, v0, 1);
    expect(r.s).toBe(200); expect(r.j).toEqual({ sendFull: true, reason: 'none' });
    expect((await call('POST', '/api/data/patch', { baseVersion: 1 }, admin)).s).toBe(400);
    expect((await call('POST', '/api/data/patch', { baseVersion: 0, baseHash: 'x', hash: 'y', patch: {} }, admin)).s).toBe(400);
    expect((await call('POST', '/api/data/patch', { baseVersion: 1, baseHash: 'x', hash: 'y', patch: [] }, admin)).s).toBe(400);
    expect((await call('POST', '/api/data/patch', { baseVersion: 1, baseHash: 'x', hash: 'y', patch: {} })).s).toBe(401);
    expect((await call('POST', '/api/data/patch', { baseVersion: 1, baseHash: 'x', hash: 'y', patch: {} }, 'garbage')).s).toBe(401);
    v1 = await call('PUT', '/api/data', { data: v0, baseVersion: 0 }, admin);
    expect(v1.j.version).toBe(1);
  });

  test('a patch is applied: one edit and one added record', async () => {
    const next = clone(v0);
    next.schoolData.S.students[7].name = 'Renamed';
    next.schoolData.S.students.push({ id: 'new', admissionNumber: 'A999', name: 'Newcomer' });
    next.schoolData.S.marksData.A1.Maths.t1 = 77;
    const r = await send(v0, next, 1);
    expect(r.s).toBe(200); expect(r.j.version).toBe(2); expect(r.j.sendFull).toBeUndefined();
    const got = (await call('GET', '/api/data', null, admin)).j;
    expect(got.version).toBe(2);
    expect(P.hash(got.data)).toBe(P.hash(next));
    expect(got.data.schoolData.S.students[7].name).toBe('Renamed');
    expect(got.updatedBy).toBe('admin');
    expect((await call('GET', '/api/data/version', null, admin)).j.version).toBe(2);
    v0 = next;   // what the device now holds as its synced copy
  });

  test('the server\'s cached copy is not changed by a patch that is refused', async () => {
    const store = await getStore(), before = (await store.getSnapshotShared('default')).data;
    const frozen = JSON.stringify(before);
    const next = clone(v0); next.schoolData.S.students[1].name = 'Nope';
    const wrongHash = await send(v0, next, 2, admin, { hash: 'not-the-hash' });
    expect(wrongHash.j).toEqual({ sendFull: true, reason: 'hash' });
    expect(JSON.stringify((await store.getSnapshotShared('default')).data)).toBe(frozen);
    expect((await call('GET', '/api/data/version', null, admin)).j.version).toBe(2);   // nothing was saved
  });

  test('stale base version, wrong base content, a patch that does not fit: all answered with sendFull and nothing saved', async () => {
    const next = clone(v0); next.schoolData.S.students[2].name = 'X';
    expect((await send(v0, next, 1)).j).toEqual({ sendFull: true, reason: 'stale' });          // device is one version behind
    expect((await send(v0, next, 3)).j).toEqual({ sendFull: true, reason: 'stale' });          // or ahead
    const differentBase = clone(v0); differentBase.schoolData.S.students[0].name = 'Edited elsewhere';
    expect((await send(differentBase, next, 2)).j).toEqual({ sendFull: true, reason: 'base' }); // same version number, other content
    const lie = await call('POST', '/api/data/patch', { baseVersion: 2, baseHash: P.hash(v0), hash: P.hash(next), patch: { k: 'id', m: [['ghost', { o: {} }]] } }, admin);
    expect(lie.j).toEqual({ sendFull: true, reason: 'apply' });
    const noSchools = await call('POST', '/api/data/patch', { baseVersion: 2, baseHash: P.hash(v0), hash: P.hash({ x: 1 }), patch: { x: ['schools'] } }, admin);
    expect(noSchools.j).toEqual({ sendFull: true, reason: 'shape' });
    expect((await call('GET', '/api/data/version', null, admin)).j.version).toBe(2);
  });

  test('another device saving in between makes the patch stale; the full upload then keeps the existing conflict handling', async () => {
    const other = clone(v0); other.schoolData.S.students[0].name = 'Other device';
    expect((await call('PUT', '/api/data', { data: other, baseVersion: 2 }, admin)).j.version).toBe(3);
    const mine = clone(v0); mine.schoolData.S.students[5].name = 'Mine';
    expect((await send(v0, mine, 2)).j.reason).toBe('stale');
    expect((await call('PUT', '/api/data', { data: mine, baseVersion: 2 }, admin)).s).toBe(409);   // as before
    v0 = other;
  });

  test('a successful patch leaves the previous version\'s copy exactly as it was (copy-on-write)', async () => {
    const store = await getStore(), prev = (await store.getSnapshotShared('default')).data, frozen = JSON.stringify(prev), ver = (await store.getSnapshotShared('default')).version;
    const next = clone(v0); next.schoolData.S.students[4].name = 'Copy on write'; next.schoolData.S.marksData.A1.Maths.t1 = 1234;
    expect((await send(v0, next, ver)).j.version).toBe(ver + 1);
    expect(JSON.stringify(prev)).toBe(frozen);
    expect(prev).not.toBe((await store.getSnapshotShared('default')).data);
    v0 = next;
  });

  test('patches chain: each one builds on the version the last one made', async () => {
    let cur = v0, ver = 4;
    for (let i = 0; i < 5; i++) {
      const next = clone(cur); next.schoolData.S.marksData.A1.Maths.t1 = 10 + i; next.schoolData.S.students.push({ id: 'c' + i, admissionNumber: 'C' + i, name: 'C' + i });
      const r = await send(cur, next, ver);
      expect(r.j.version).toBe(ver + 1); cur = next; ver++;
    }
    expect(P.hash((await call('GET', '/api/data', null, admin)).j.data)).toBe(P.hash(cur));
    v0 = cur;
  });

  test('a copy read back with its empty objects dropped (as MongoDB does on create) still accepts patches', async () => {
    const store = await getStore(), snap = await store.getSnapshot('default');
    const server = clone(snap.data); delete server.schoolData.S.settings;   // the database's copy has no empty "settings"
    await store.saveSnapshot('default', server, snap.version, 'test');
    const ver = snap.version + 1;
    expect(v0.schoolData.S.settings).toEqual({});
    const next = clone(v0); next.schoolData.S.settings = { theme: 'dark' }; next.schoolData.S.students[1].name = 'After drop';
    const r = await send(v0, next, ver);
    expect(r.j.version).toBe(ver + 1);
    expect(P.hash((await call('GET', '/api/data', null, admin)).j.data)).toBe(P.hash(next));
  });

  test('a patch is per school: it never touches another school\'s data', async () => {
    const mk = n => ({ schools: [n], currentSchool: n, schoolData: { [n]: { students: [{ id: 'a', admissionNumber: '1', name: n }] } } });
    const t = await call('POST', '/api/schools', { name: 'Green Academy', adminUsername: 'green.admin', adminPassword: 'password123' }, admin);
    expect(t.s).toBe(201);
    const green = (await call('POST', '/api/auth/login', { username: 'green.admin', password: 'password123' })).j.token;
    const g0 = mk('Green');
    expect((await call('PUT', '/api/data', { data: g0, baseVersion: 0 }, green)).j.version).toBe(1);
    const g1 = clone(g0); g1.schoolData.Green.students[0].name = 'Changed';
    expect((await send(g0, g1, 1, green)).j.version).toBe(2);
    expect((await call('GET', '/api/data', null, admin)).j.data.schoolData.Green).toBeUndefined();
    expect((await call('GET', '/api/data', null, green)).j.data.schoolData.Green.students[0].name).toBe('Changed');
    expect((await send(g0, g1, 2, admin)).j.sendFull).toBe(true);   // the other school's patch does not fit this school's copy
  });
});
