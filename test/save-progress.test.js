/** @jest-environment jsdom */
// A big save shows a circular progress ring and a percentage on the cloud button; small saves keep the plain "syncing" label.
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
afterEach(() => { jest.useRealTimers(); delete global.XMLHttpRequest; });

function setup(n) {
  jest.useFakeTimers();
  localStorage.clear(); localStorage.setItem('masmsCloudToken', 't');
  const xhrs = [];
  window.XMLHttpRequest = global.XMLHttpRequest = class { constructor() { this.upload = {}; this.headers = {}; xhrs.push(this); } open(m, u) { this.m = m; this.u = u; } setRequestHeader(k, v) { this.headers[k] = v; } send(b) { this.body = b; } };
  window.fetch = jest.fn((url, opt) => {
    const ok = j => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
    if (/\/auth\/me$/.test(url)) return ok({ username: 'u', tenant: 'default' });
    if (/\/data$/.test(url) && !(opt && opt.method)) return ok({ version: 0, data: null });
    return ok({});
  });
  window.eval(`
    var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:Array.from({length:${n}},function(_,i){return {id:'s'+i,notes:'x'.repeat(100)+i};})}}, students=schoolData.A.students;
    function collectBackupData(){ schoolData.A.students=students; return {schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(){} function applyPlatformData(){} function render(){}
  `);
  window.eval(read('local-store.js')); window.eval(read('cloud-sync.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
  const pill = () => [...document.querySelectorAll('button')].find(b => /☁|Saving/.test(b.textContent));
  return { xhrs, pill };
}

test('a big upload shows the percentage and a ring, then goes back to "saved"', async () => {
  const t = setup(2000);
  await jest.advanceTimersByTimeAsync(50); await flush();
  const x = t.xhrs[0];
  expect(x).toBeTruthy(); expect(x.m).toBe('PUT'); expect(x.u).toMatch(/\/data$/);
  expect(x.headers.Authorization).toBe('Bearer t');
  expect(t.pill().textContent).toBe('Saving 0%');
  x.upload.onprogress({ lengthComputable: true, loaded: 250, total: 1000 });
  expect(t.pill().textContent).toBe('Saving 25%');
  expect(t.pill().innerHTML).toMatch(/conic-gradient\(#fff 25%/);
  x.upload.onprogress({ lengthComputable: true, loaded: 1000, total: 1000 });
  expect(t.pill().textContent).toBe('Saving 99%');            // 100% only when the server has answered
  x.status = 200; x.responseText = JSON.stringify({ version: 1 }); x.onload(); await flush();
  expect(t.pill().textContent).toMatch(/saved/);
  expect(t.pill().innerHTML).not.toMatch(/conic/);
});

test('a failed upload drops the ring and shows the error state', async () => {
  const t = setup(2000);
  await jest.advanceTimersByTimeAsync(50); await flush();
  t.xhrs[0].upload.onprogress({ lengthComputable: true, loaded: 100, total: 1000 });
  t.xhrs[0].onerror(); await flush();
  expect(t.pill().textContent).toMatch(/error/);
});

test('a small save keeps the plain label and uses no XMLHttpRequest', async () => {
  const t = setup(10);
  await jest.advanceTimersByTimeAsync(50); await flush();
  expect(t.xhrs.length).toBe(0);
  expect(t.pill().textContent).not.toMatch(/Saving/);
});
