/** @jest-environment jsdom */
// SERVER-ONLY operation (hosted site / Android app, signed in): the server's copy is what the app loads and works from, it always wins, and
// this device keeps NO copy of the school's data. When the server cannot be reached the app stops behind a "cannot reach the server" screen.
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

const snap = names => ({ _meta: {}, schools: ['A'], currentSchool: 'A', schoolProfiles: {}, schoolData: { A: { students: names.map(n => ({ name: n })) } } });
function seedCache(names, { synced = true } = {}) {
  const json = JSON.stringify(snap(names)), hash = (() => { let h = 5381, i = json.length; while (i) h = (h * 33) ^ json.charCodeAt(--i); return String(h >>> 0) + ':' + json.length; })();
  localStorage.setItem('masmsLocal:snapshot', JSON.stringify({ savedAt: new Date().toISOString(), hash, json }));
  if (synced) localStorage.setItem('masmsLocalSyncedHash', hash);
}
let server, puts;
function boot({ online = true, serverNames = ['Server1'], onlineOnly = true, token = true, hang = false } = {}) {
  jest.useFakeTimers();
  localStorage.setItem('masmsCloudTenant', 'A'); if (token) localStorage.setItem('masmsCloudToken', 't');
  puts = []; server = { online, version: 5, data: snap(serverNames) };
  window.fetch = jest.fn((url, opt) => {
    const ok = (j, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(j) });
    if (!server.online) return Promise.reject(new TypeError('Failed to fetch'));
    if (/\/auth\/me$/.test(url)) return ok({ username: 'jane', tenant: 'A' });
    if (/\/data\/version$/.test(url)) return ok({ version: server.version });
    if (/\/data\/wait/.test(url)) return new Promise(() => {});
    if (/\/data$/.test(url) && opt && opt.method === 'PUT') { const b = JSON.parse(opt.body); puts.push(b); server.version++; server.data = b.data; return ok({ version: server.version }); }
    if (/\/data$/.test(url) && hang) return new Promise(() => {});
    if (/\/data$/.test(url)) return ok({ version: server.version, data: server.data });
    return ok({});
  });
  window.MASMS_ONLINE_ONLY = onlineOnly;
  window.eval(`
    var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:[{name:'DEMO'}]}}, isLoggedIn=false;
    function collectBackupData(){ return {_meta:{},schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(){} function applyPlatformData(){} function render(){} function toast(){}
    document.body.innerHTML = '';
  `);
  window.eval(read('local-store.js')); window.eval(read('cloud-sync.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
}
const names = () => window.eval('schoolData.A.students.map(s=>s.name)');
const run = async ms => { await jest.advanceTimersByTimeAsync(ms); await flush(); };
// every boot() evals the scripts into the same window: drop the listeners an earlier test's copy registered so tests cannot affect each other
let added = [];
const origW = window.addEventListener.bind(window), origD = document.addEventListener.bind(document);
beforeEach(() => {
  localStorage.clear(); added = [];
  window.addEventListener = (t, f, o) => { added.push([window, t, f, o]); return origW(t, f, o); };
  document.addEventListener = (t, f, o) => { added.push([document, t, f, o]); return origD(t, f, o); };
});
afterEach(() => {
  added.forEach(([target, t, f, o]) => target.removeEventListener(t, f, o)); added = [];
  window.addEventListener = origW; document.addEventListener = origD;
  jest.useRealTimers(); delete window.MASMS_ONLINE_ONLY;
});

test('online: the screen shows the SERVER\'s data, not this device\'s older saved copy', async () => {
  seedCache(['Old-on-phone']);
  boot({ serverNames: ['Server1', 'Server2'] });
  await run(50);
  expect(names()).toEqual(['Server1', 'Server2']);
  expect(window.MASMS_CLOUD.state()).toBe('ok');
});

const stored = () => localStorage.getItem('masmsLocal:snapshot');
const gateShown = () => { const g = [...document.querySelectorAll('[role=alert]')].find(e => /Cannot reach the school/.test(e.textContent)); return !!g && g.style.display !== 'none'; };

test('the app waits for the server: the demo screen stays, no stored copy is ever put on screen, and the "cannot reach" screen appears', async () => {
  seedCache(['Old-on-phone']);
  boot({ hang: true });
  await run(50);
  expect(window.MASMS_LOCAL.held()).toBe(true);
  expect(names()).toEqual(['DEMO']);
  await window.MASMS_LOCAL.saveNow();                          // nothing is written while server-only
  await run(25000);                                            // the server never answers
  expect(names()).toEqual(['DEMO']);                           // never the phone's copy
  expect(gateShown()).toBe(true);
});

test('edits are sent to the server within a second or so', async () => {
  seedCache(['Old-on-phone']);
  boot();
  await run(50);
  puts.length = 0;
  window.eval("schoolData.A.students.push({name:'New'})"); document.body.click();
  await run(1500);
  expect(puts.length).toBeGreaterThan(0);
  expect(server.data.schoolData.A.students.map(s => s.name)).toEqual(['Server1', 'New']);
});

test('server unreachable: the saved copy is NOT used, the "cannot reach" screen shows, and start-up keeps retrying', async () => {
  seedCache(['Old-on-phone']);
  boot({ online: false });
  await run(100);
  expect(names()).toEqual(['DEMO']);
  expect(gateShown()).toBe(true);
  const calls0 = window.fetch.mock.calls.length;
  await run(16000);
  expect(window.fetch.mock.calls.length).toBeGreaterThan(calls0);   // tried again by itself
});

test('the connection returns: the screen goes away and the server\'s data loads automatically, with no reload', async () => {
  seedCache(['Old-on-phone']);
  boot({ online: false, serverNames: ['Server1'] });
  await run(100);
  expect(gateShown()).toBe(true);
  server.online = true;
  await run(16000);
  expect(names()).toEqual(['Server1']);
  expect(gateShown()).toBe(false);
  expect(window.MASMS_CLOUD.state()).toBe('ok');
});

test('nothing is stored on the device: no write-after-confirm, no autosave, nothing when the app closes, and an old copy is deleted', async () => {
  seedCache(['Old-on-phone']);                                 // left by an earlier version; the server already has it
  boot();
  await run(100);
  expect(stored()).toBeNull();                                 // purged once the server answered
  window.eval("schoolData.A.students.push({name:'New'})"); document.body.click();
  await run(12000);                                            // upload done and two autosave ticks passed
  expect(server.data.schoolData.A.students.map(s => s.name)).toEqual(['Server1', 'New']);
  window.dispatchEvent(new Event('pagehide'));
  await run(2000);
  expect(stored()).toBeNull();
  expect(Object.keys(localStorage).filter(k => /^masmsLocal:/.test(k))).toEqual([]);
  expect(window.MASMS_LOCAL.status()).toMatch(/server only/);
});

test('upload fails (no signal): the screen blocks further work, nothing is kept on the phone, and it resumes by itself', async () => {
  seedCache(['Old-on-phone']);
  boot();
  await run(100);
  const base = window.fetch; let down = true;
  window.fetch = jest.fn((url, opt) => (down && /\/data$/.test(url) && opt && opt.method === 'PUT') ? Promise.reject(new TypeError('Failed to fetch')) : base(url, opt));
  window.eval("schoolData.A.students.push({name:'Pending'})"); document.body.click();
  await run(6000);
  expect(gateShown()).toBe(true);
  expect(stored()).toBeNull();
  down = false;
  await run(4000);                                             // the 3s timer retries by itself
  expect(gateShown()).toBe(false);
  expect(server.data.schoolData.A.students.map(s => s.name)).toEqual(['Server1', 'Pending']);
});

test('another device saved first: the server wins, nobody is asked, nothing is merged, and the person is told', async () => {
  seedCache(['Old-on-phone']);
  boot();
  await run(100);
  window.confirm = jest.fn(() => true);
  const base = window.fetch;
  window.fetch = jest.fn((url, opt) => {
    if (/\/data$/.test(url) && opt && opt.method === 'PUT') {   // refused: a newer version exists
      server.version++; server.data = snap(['Other-device']);
      return Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({ error: 'conflict' }) });
    }
    return base(url, opt);
  });
  window.eval("schoolData.A.students.push({name:'Mine'})"); document.body.click();
  await run(3000);
  expect(window.confirm).not.toHaveBeenCalled();
  expect(names()).toEqual(['Other-device']);                   // the server's data, my change is not kept
  expect(document.body.textContent).toMatch(/Another device saved first/);
});

test('a copy from an earlier version that the server never received is rescued once: offered, uploaded, then deleted from the device', async () => {
  seedCache(['Entered-earlier'], { synced: false });
  boot();
  window.confirm = jest.fn(() => true);                        // "keep this device's data and upload it"
  await run(3000);
  expect(window.confirm).toHaveBeenCalled();
  await run(3000);
  expect(server.data.schoolData.A.students.map(s => s.name)).toEqual(['Entered-earlier']);
  expect(stored()).toBeNull();
});

test('no cloud sign-in on this device (online-only build): the old saved copy is NOT put on screen and nothing new is written to the phone', async () => {
  seedCache(['Old-on-phone']);
  const before = stored();
  boot({ token: false });
  await run(10);
  expect(names()).not.toContain('Old-on-phone');
  window.eval("schoolData.A.students.push({name:'Typed'})"); document.body.click();
  await run(12000);
  expect(stored()).toBe(before);   // unchanged: no autosave while signed out or before sign-in
});

test('the offline single-file build (no MASMS_ONLINE_ONLY): the saved copy loads straight away and is still saved on the device', async () => {
  seedCache(['Old-on-phone']);
  boot({ onlineOnly: false, hang: true });
  await run(10);
  expect(names()).toEqual(['Old-on-phone']);
  expect(window.MASMS_LOCAL.held()).toBe(false);
  window.eval("schoolData.A.students.push({name:'Local'})"); document.body.click();
  await run(12000);
  expect(JSON.parse(JSON.parse(stored()).json).schoolData.A.students.map(s => s.name)).toEqual(['Old-on-phone', 'Local']);
});

// ---- accounts are saved on the server at once, on their own ----
function withDirectory(opts = {}) {
  const base = window.fetch, dirs = [];
  window.fetch = jest.fn((url, opt) => {
    if (/\/directory$/.test(url) && opt && opt.method === 'PUT') {
      dirs.push(JSON.parse(opt.body).data);
      return opts.failDirectory ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }) : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) });
    }
    if (opts.holdData && /\/data$/.test(url) && opt && opt.method === 'PUT') return new Promise(() => {});   // the big upload never finishes
    return base(url, opt);
  });
  return dirs;
}
const addUser = () => window.eval("(schoolData.A.systemUsers=schoolData.A.systemUsers||[]).push({name:'Jane Kamau',role:'Teacher',pw:{s:'s',h:'h'}})");

test('accounts: a new user reaches the server\'s sign-in directory straight away, without waiting for the big data upload', async () => {
  seedCache(['Old-on-phone']);
  boot();
  await run(100);
  const dirs = withDirectory({ holdData: true });
  addUser(); document.body.click();
  await run(1500);
  expect(dirs.length).toBeGreaterThan(0);
  expect(dirs[dirs.length - 1].schoolData.A.systemUsers.map(u => u.name)).toEqual(['Jane Kamau']);
  expect(window.MASMS_CLOUD.accountsSaved()).toBe(true);
});

test('accounts: sending the directory is retried until the server confirms it', async () => {
  seedCache(['Old-on-phone']);
  boot();
  await run(100);
  const failing = withDirectory({ failDirectory: true });
  addUser(); document.body.click();
  await run(8000);
  expect(failing.length).toBeGreaterThan(1);                // tried again by itself
  expect(window.MASMS_CLOUD.accountsSaved()).toBe(false);
  const ok = withDirectory();                               // the server is back
  await run(70000);
  expect(ok.length).toBeGreaterThan(0);
  expect(window.MASMS_CLOUD.accountsSaved()).toBe(true);
});

test('accounts: an edit that does not touch sign-in details does not resend the directory', async () => {
  seedCache(['Old-on-phone']);
  boot();
  await run(5000);                                          // the one-off send after start-up has happened
  const dirs = withDirectory();
  window.eval("schoolData.A.examMarks=[{adm:'1',score:70}]"); document.body.click();
  await run(2000);
  expect(dirs.length).toBe(0);
});
