/** @jest-environment jsdom */
// The cloud button opens an account panel, for the System Developer only; admins get user management, the platform owner gets the schools list.
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

function setup(me, role = 'System Developer') {
  jest.useFakeTimers();
  localStorage.clear(); localStorage.setItem('masmsCloudToken', 't'); localStorage.setItem('masmsCloudTenant', me.tenant);
  window.fetch = jest.fn((url, opt) => {
    const m = (opt && opt.method) || 'GET', ok = j => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
    if (/\/auth\/me$/.test(url)) return ok(me);
    if (/\/data\/version$/.test(url)) return ok({ version: 1 });
    if (/\/data$/.test(url) && m === 'GET') return ok({ version: 1, data: { schools: ['A'], currentSchool: 'A', schoolProfiles: {}, schoolData: { A: { students: [] } } } });
    if (/\/users(\?.*)?$/.test(url)) return ok({ tenant: me.tenant, users: [{ username: me.username, role: 'admin' }, { username: 't1', role: 'staff' }] });
    if (/\/schools$/.test(url)) return ok({ schools: [{ code: 'a', name: 'School A', active: true, users: 2, lastSaved: null }] });
    return ok({});
  });
  window.eval(`
    var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:[]}}, isLoggedIn=true, currentUserRole=${JSON.stringify(role)};
    function collectBackupData(){ return {_meta:{},schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(){} function applyPlatformData(){} function render(){}
  `);
  window.eval(read('local-store.js')); window.eval(read('cloud-sync.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
}
afterEach(() => { jest.useRealTimers(); document.body.innerHTML = ''; });
const texts = () => [...document.querySelectorAll('button')].map(b => b.textContent);

test('a staff cloud account, opened by the System Developer, shows only change-password and sign-out', async () => {
  setup({ username: 'teach', role: 'staff', tenant: 'a', tenantName: 'School A', platform: false });
  await jest.advanceTimersByTimeAsync(10); await flush();
  window.MASMS_CLOUD.click();
  expect(document.body.textContent).toMatch(/School A/);
  expect(texts()).toEqual(expect.arrayContaining(['Sync now', 'Change my password', 'Sign out']));
  expect(texts()).not.toContain('Users of this school'); expect(texts()).not.toContain('All schools');
});

test('school admin can open the users list; platform owner also gets All schools', async () => {
  setup({ username: 'boss', role: 'admin', tenant: 'a', tenantName: 'School A', platform: true });
  await jest.advanceTimersByTimeAsync(10); await flush();
  window.MASMS_CLOUD.click();
  expect(texts()).toEqual(expect.arrayContaining(['Users of this school', 'All schools']));
  [...document.querySelectorAll('button')].find(b => b.textContent === 'All schools').click(); await flush();
  expect(document.body.textContent).toMatch(/Schools on this server/); expect(document.body.textContent).toMatch(/School A/);
  [...document.querySelectorAll('button')].find(b => b.textContent === 'Users').click(); await flush();
  expect(document.body.textContent).toMatch(/Reset password/); expect(document.body.textContent).toMatch(/t1/);
});

test('anyone else who is signed in to the app cannot open the cloud panel or sign the device out', async () => {
  setup({ username: 'teach', role: 'staff', tenant: 'a', tenantName: 'School A', platform: false }, 'Teacher');
  await jest.advanceTimersByTimeAsync(10); await flush();
  window.MASMS_CLOUD.click();
  expect(texts()).not.toContain('Sign out'); expect(texts()).not.toContain('Sync now');
  expect(document.body.textContent).toMatch(/Only the System Developer can connect or change the cloud sign-in/);
});

test('the platform owner can delete a registered school after typing its name; it leaves the dashboard list too', async () => {
  setup({ username: 'boss', role: 'admin', tenant: 'default', tenantName: 'Platform', platform: true });
  const base = window.fetch;
  window.fetch = jest.fn((url, opt) => (/\/schools$/.test(url) && !(opt && opt.method === 'POST'))
    ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ schools: [{ code: 'temp', name: 'Temp School', active: true, canDelete: true, deletable: false, users: 1, lastSaved: null }] }) })
    : base(url, opt));
  window.eval(`var sdSchools=[{id:1,name:'Temp School',cloudCode:'temp'},{id:2,name:'Keep School',cloudCode:'keep'}]; function removeSchool(n){ schools=schools.filter(x=>x!==n); }`);
  await jest.advanceTimersByTimeAsync(10); await flush();
  window.MASMS_CLOUD.click();
  const press = async label => { [...document.querySelectorAll('button')].find(b => b.textContent === label).click(); await flush(); };
  const deletes = () => window.fetch.mock.calls.filter(c => c[1] && c[1].method === 'DELETE').map(c => c[0]);
  await press('All schools');
  window.prompt = () => 'wrong name'; await press('Delete');
  expect(deletes()).toEqual([]);
  window.prompt = () => 'temp school'; await press('Delete');
  expect(deletes()).toEqual([expect.stringMatching(/\/schools\/temp\?removed=1$/)]);
  expect(window.eval('sdSchools.map(s => s.name)')).toEqual(['Keep School']);
});
