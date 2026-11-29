/** @jest-environment jsdom */
// Server-first: the school's server holds the main copy. When this device's changes have not reached it for a while,
// a red bar says so, and it disappears once the upload succeeds.
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

let putFails;
function setup() {
  jest.useFakeTimers();
  localStorage.clear(); localStorage.setItem('masmsCloudToken', 't');
  putFails = false;
  window.fetch = jest.fn((url, opt) => {
    const ok = (j, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(j) });
    if (/\/auth\/me$/.test(url)) return ok({ username: 'jane', tenant: 'A' });
    if (/\/data\/version$/.test(url)) return ok({ version: 1 });
    if (/\/data\/wait/.test(url)) return new Promise(() => {});
    if (/\/data$/.test(url) && opt && opt.method === 'PUT') return putFails ? ok({ error: 'down' }, 500) : ok({ version: 2 });
    if (/\/data$/.test(url)) return ok({ version: 1, data: { schools: ['A'], schoolData: { A: { students: [] } } } });
    return ok({});
  });
  window.eval(`
    var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:[]}}, isLoggedIn=false;
    function collectBackupData(){ return {_meta:{},schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(){} function applyPlatformData(){} function render(){} function toast(){}
    document.body.innerHTML = '';
  `);
  window.eval(read('local-store.js')); window.eval(read('cloud-sync.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
}
afterEach(() => { jest.useRealTimers(); });
const bar = () => [...document.querySelectorAll('[role=alert]')].find(e => /NOT reached/.test(e.textContent));
const edit = () => { window.eval("schoolData.A.students.push({n:" + Math.random() + "})"); document.body.click(); };

test('no warning while everything is saved to the server', async () => {
  setup();
  await jest.advanceTimersByTimeAsync(10000); await flush();
  expect(window.MASMS_CLOUD.unsaved()).toBe(false);
  expect(bar() && bar().style.display).not.toBe('block');
});

test('changes that cannot reach the server raise a red warning after about 20 seconds, and it clears once they are uploaded', async () => {
  setup();
  await jest.advanceTimersByTimeAsync(5000); await flush();
  putFails = true;
  edit();
  await jest.advanceTimersByTimeAsync(8000); await flush();
  expect(window.MASMS_CLOUD.state()).toBe('err');
  await jest.advanceTimersByTimeAsync(20000); await flush();
  expect(window.MASMS_CLOUD.unsaved()).toBe(true);
  expect(bar().style.display).toBe('block');
  putFails = false;                      // the connection comes back
  await jest.advanceTimersByTimeAsync(10000); await flush();
  expect(window.MASMS_CLOUD.unsaved()).toBe(false);
  expect(bar().style.display).toBe('none');
});
