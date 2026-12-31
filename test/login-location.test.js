/** @jest-environment jsdom */
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const flush = async (n = 60) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
let geo;
beforeAll(() => {
  jest.useFakeTimers();
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: (ok, no) => { geo = { ok, no }; } } });
  window.fetch = jest.fn(url => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(/staff\/login/.test(url) ? { token: 'T', user: { tenant: 'a' } } : /data\/version/.test(url) ? { version: 1 } : /auth\/me/.test(url) ? { username: 'jane', tenant: 'a' } : /auth\/status/.test(url) ? { needsSetup: false } : /\/data$/.test(url) ? { version: 0, data: null } : {}) }));
  window.eval(`var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:[]}}, isLoggedIn=false, loginError='', __entered=0;
    function collectBackupData(){ return {_meta:{},schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(){} function applyPlatformData(){} function render(){} function renderLoginPage(){} function logout(){}
    document.body.innerHTML = '<input id="login_username"><input id="login_password">';
    function submitLogin(){ __entered++; }`);
  window.eval(read('local-store.js')); window.eval(read('cloud-sync.js')); window.eval(read('online-login.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return jest.advanceTimersByTimeAsync(20);
});
const login = async ms => {
  document.getElementById('login_username').value = 'jane'; document.getElementById('login_password').value = 'pw';
  window.submitLogin({ preventDefault() {} }); await jest.advanceTimersByTimeAsync(ms); await flush();
};

test('a phone that has given its location before logs in without waiting for a slow GPS, and records it when it arrives', async () => {
  localStorage.setItem('masmsLocOk', '1');
  const got = []; window.masmsGpsArrived = g => got.push(g);
  await login(6000);
  expect(window.eval('__entered')).toBe(1);
  geo.ok({ coords: { latitude: -1.28, longitude: 36.82, accuracy: 20 } }); await flush();
  expect(got).toHaveLength(1);
});

test('a refused location still blocks the login', async () => {
  await login(50);
  geo.no({ code: 1 }); await jest.advanceTimersByTimeAsync(6000); await flush();
  expect(window.eval('__entered')).toBe(1);
  expect(document.getElementById('masms_loc')).not.toBeNull();
});
