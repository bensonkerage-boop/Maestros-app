/** @jest-environment jsdom */
// The tapped card decides which server check runs, and the data protection notice is asked once per user per device.
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

async function signIn(role) {
  localStorage.clear();
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: ok => ok({ coords: { latitude: 0, longitude: 0 } }) } });
  const calls = [];
  window.fetch = jest.fn(url => { calls.push(url.replace(/\?.*/, ''));
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ token: 't' }) }); });
  window.MASMS_CLOUD = { signedIn: () => false };
  window.eval(`var loginRole='${role}', isLoggedIn=false, loginError='', __in=0; function renderLoginPage(){} function submitLogin(){ __in++; }
    var SYSDEV_USERNAME='dev', SYSDEV_PASSWORD='x';
    document.body.innerHTML='<input id="login_username" value="4501"><input id="login_password" value="welcome">';`);
  window.eval(read('scripts/online-login.js'));
  await new Promise(r => setTimeout(r, 20));
  window.submitLogin({ preventDefault() {} });
  await new Promise(r => setTimeout(r, 50));
  return calls;
}

test('the learner card signs in with a single request', async () => {
  expect(await signIn('learner')).toEqual(['/api/portal/login']);
  expect(window.eval('__in')).toBe(1);
});

test('an accepted notice is remembered for that user only', () => {
  const src = read('source/MAESTRO_MASMS_FINAL.html');
  localStorage.clear();
  window.eval(src.slice(src.indexOf('const DP_VERSION'), src.indexOf('function showDataProtectionNotice')) + 'window.__dp = { dpAccepted, dpRemember };');
  window.__dp.dpRemember(' Jane ');
  expect(window.__dp.dpAccepted('jane')).toBe(true);
  expect(window.__dp.dpAccepted('john')).toBe(false);
});
