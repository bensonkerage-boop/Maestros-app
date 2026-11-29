// scripts/patch.js: diff / copy-on-write apply / integrity hash, shared by the device and the server.
const P = require('../scripts/patch');

const deepFreeze = v => { if (v && typeof v === 'object') { Object.freeze(v); Object.values(v).forEach(deepFreeze); } return v; };
const clone = v => JSON.parse(JSON.stringify(v));
const wire = v => JSON.parse(JSON.stringify(v));   // a patch travels as JSON

// a school's data, roughly the shape and weight of a real one (~800 KB)
function school(n = 1200) {
  const students = [], paymentsLog = [], marksData = {};
  for (let i = 0; i < n; i++) {
    students.push({ id: 's' + i, admissionNumber: 'A' + (1000 + i), name: 'Learner ' + i, class: 'Form ' + (1 + i % 4), guardian: { name: 'Parent ' + i, phone: '07' + String(10000000 + i) }, notes: 'x'.repeat(120) });
    paymentsLog.push({ receiptNo: 'RCPT-' + String(i + 1).padStart(6, '0'), adm: 'A' + (1000 + i), amount: 1000 + i, date: '2026-01-' + String(1 + i % 28).padStart(2, '0') });
    marksData['A' + (1000 + i)] = { Maths: { t1: 50 + i % 40, t2: 40 + i % 50 }, English: { t1: 30 + i % 60 } };
  }
  return { _meta: { exportedAt: 'x', version: 2 }, schools: ['S'], currentSchool: 'S', schoolProfiles: {}, schoolData: { S: { students, paymentsLog, marksData, timetable: [{ day: 'Mon', slots: [1, 2, 3] }, { day: 'Tue', slots: [4, 5] }], budgetItems: [] } } };
}

describe('patch size', () => {
  test('one record edited plus one added is a few hundred bytes, not the whole data', () => {
    const base = school(), next = clone(base);
    next.schoolData.S.students[17].name = 'Renamed';
    next.schoolData.S.students.push({ id: 'new1', admissionNumber: 'A9999', name: 'Newcomer', class: 'Form 1' });
    const patch = P.diff(base, next), size = JSON.stringify(patch).length;
    expect(JSON.stringify(base).length).toBeGreaterThan(400000);
    expect(size).toBeLessThan(400);
    expect(P.hash(P.apply(base, wire(patch)))).toBe(P.hash(next));
  });
  test('a mark entered in a nested map is tiny', () => {
    const base = school(), next = clone(base);
    next.schoolData.S.marksData.A1005.Maths.t2 = 99;
    const patch = P.diff(base, next);
    expect(JSON.stringify(patch).length).toBeLessThan(120);
    expect(P.apply(base, wire(patch)).schoolData.S.marksData.A1005.Maths.t2).toBe(99);
  });
  test('equal data gives no patch', () => { expect(P.diff(school(50), school(50))).toBeUndefined(); });
  test('a record inserted at the front and a deleted one stay small (records are matched by id, not position)', () => {
    const base = school(), next = clone(base), L = next.schoolData.S.paymentsLog;
    L.unshift({ receiptNo: 'RCPT-999999', adm: 'A1000', amount: 5, date: '2026-02-01' });
    L.splice(500, 1);
    const patch = P.diff(base, next);
    expect(JSON.stringify(patch).length).toBeLessThan(25000);   // the order list is sent, the records are not
    expect(P.hash(P.apply(base, wire(patch)))).toBe(P.hash(next));
    expect(P.apply(base, wire(patch)).schoolData.S.paymentsLog.map(r => r.receiptNo)).toEqual(L.map(r => r.receiptNo));
  });
});

describe('apply', () => {
  test('never changes the copy it was given (copy-on-write), and shares what did not change', () => {
    const base = deepFreeze(school(200)), next = clone(base);
    next.schoolData.S.students[3].name = 'Z';
    next.schoolData.S.marksData.A1003.Maths.t1 = 1;
    next.schoolData.S.timetable.push({ day: 'Wed', slots: [] });
    next.currentSchool = 'S2';
    const out = P.apply(base, wire(P.diff(base, next)));   // would throw on a frozen object if it wrote into it
    expect(out).not.toBe(base);
    expect(P.hash(out)).toBe(P.hash(next));
    expect(out.schoolData.S.students[4]).toBe(base.schoolData.S.students[4]);   // untouched record is the same object
    expect(out.schoolData.S.paymentsLog).toBe(base.schoolData.S.paymentsLog);   // untouched list is the same object
    expect(base.schoolData.S.students[3].name).toBe('Learner 3');
  });

  test('random edits round-trip (fuzz)', () => {
    let seed = 12345; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const pick = a => a[rnd(a.length)];
    const val = () => pick([1, 0, -5, 3.25, 'a', '', 'long ' + rnd(1000), true, false, null, [], {}, [1, 2], { q: 1 }, { id: 'k' + rnd(9) }]);
    const mutate = (o, depth) => {
      const ks = Object.keys(o), r = rnd(10);
      if (Array.isArray(o)) {
        if (r < 3 && o.length) o.splice(rnd(o.length), 1);
        else if (r < 6) o.splice(rnd(o.length + 1), 0, rnd(2) ? val() : { id: 'n' + rnd(1e6), v: rnd(9) });
        else if (r < 8 && o.length) { const i = rnd(o.length); if (o[i] && typeof o[i] === 'object' && depth < 4) mutate(o[i], depth + 1); else o[i] = val(); }
        else if (o.length > 1) { const i = rnd(o.length), j = rnd(o.length), t = o[i]; o[i] = o[j]; o[j] = t; }
        return;
      }
      if (r < 2 && ks.length) delete o[pick(ks)];
      else if (r < 5) o['k' + rnd(6)] = val();
      else if (ks.length) { const k = pick(ks); if (o[k] && typeof o[k] === 'object' && depth < 4) mutate(o[k], depth + 1); else o[k] = val(); }
    };
    for (let t = 0; t < 400; t++) {
      const base = { schools: ['S'], schoolData: { S: { students: Array.from({ length: rnd(8) }, (_, i) => ({ id: 'i' + i, n: rnd(5), tags: [1, 2, 3].slice(0, rnd(4)) })), flat: Array.from({ length: rnd(6) }, () => rnd(3)), map: { a: { b: 1 }, c: [1, { id: 'x' }], d: {} } } } };
      const next = clone(base);
      for (let m = 0, n = 1 + rnd(4); m < n; m++) mutate(next.schoolData.S, 0);
      deepFreeze(base);
      const patch = P.diff(base, next);
      const out = patch === undefined ? base : P.apply(base, wire(patch));
      expect(P.hash(out)).toBe(P.hash(next));
      expect(out).toEqual(patch === undefined ? base : out);
    }
  });

  test('a patch that does not fit the copy is refused, never half-applied', () => {
    const base = school(50), next = clone(base);
    next.schoolData.S.students[1].name = 'Q';
    const patch = wire(P.diff(base, next));
    const other = clone(base); other.schoolData.S.students.splice(1, 1);   // the server's copy has no such record
    expect(() => P.apply(other, patch)).toThrow(/patch does not fit/);
    expect(() => P.apply(base, { k: 'id', m: [['nope', { o: {} }]] })).toThrow(/patch does not fit/);
    expect(() => P.apply(base, { o: { schoolData: { l: 3 } } })).toThrow(/patch does not fit/);
    expect(() => P.apply(base, { o: { schools: { l: 5, c: { 1: { r: 'x' } } } } })).toThrow(/patch does not fit/);   // item 2..4 missing
    expect(() => P.apply(base, [])).toThrow();
    expect(() => P.apply(base, { o: 5 })).toThrow();
  });

  test('a "__proto__" key in a patch cannot reach Object.prototype', () => {
    const base = { a: 1 };
    const out = P.apply(base, JSON.parse('{"o":{"__proto__":{"r":{"polluted":true}}}}'));
    expect({}.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['a', '__proto__']);
    P.apply(JSON.parse('{"__proto__":{"x":1},"a":1}'), { o: { a: { r: 2 } } });
    expect({}.x).toBeUndefined();
  });

  test('tolerates an empty object the database dropped from its copy', () => {
    const base = { schoolData: { S: { marks: {} } } }, server = { schoolData: { S: {} } }, next = { schoolData: { S: { marks: { x: 1 } } } };
    const out = P.apply(server, wire(P.diff(base, next)));
    expect(P.hash(out)).toBe(P.hash(next));
    const gone = P.diff(base, { schoolData: { S: {} } });          // device deletes the empty object the server never had
    expect(P.hash(P.apply(server, wire(gone)))).toBe(P.hash({ schoolData: { S: {} } }));
  });
});

describe('hash', () => {
  test('ignores key order, exportedAt and empty objects; sees every real change', () => {
    const a = { x: 1, y: { p: [1, 2], q: 'z' }, _meta: { exportedAt: 'one', version: 2 }, e: {}, f: { g: {} } };
    const b = { f: {}, _meta: { version: 2, exportedAt: 'two' }, y: { q: 'z', p: [1, 2] }, x: 1 };
    expect(P.hash(a)).toBe(P.hash(b));
    const diffs = [{ ...b, x: 2 }, { ...b, y: { q: 'z', p: [2, 1] } }, { ...b, y: { q: 'zz', p: [1, 2] } }, { ...b, extra: null }, { ...b, y: { q: 'z', p: [1, 2, {}] } }, { ...b, x: '1' }];
    diffs.forEach(d => expect(P.hash(d)).not.toBe(P.hash(b)));
    expect(P.hash({ a: ['ab', 'c'] })).not.toBe(P.hash({ a: ['a', 'bc'] }));   // string boundaries matter
    expect(P.hash({ a: [] })).not.toBe(P.hash({}));                              // an empty list is data, an empty object is not
  });
  test('is fast enough to run on every save', () => {
    const d = school(4000), t0 = Date.now();
    P.hash(d); P.diff(d, clone(d));
    expect(Date.now() - t0).toBeLessThan(2500);
  });
});
