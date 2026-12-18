// Login role cards: the sign-in page opens on three cards, the card sets the "Login as ..." heading, and an account
// that belongs to another card is stopped before anything opens. Runs the REAL functions out of the app source.
const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8');

function fnSrc(name) {
  const i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) throw new Error('function not found: ' + name);
  const end = src.indexOf('\n}\n', i);
  return src.slice(i + 1, end + 3);
}
const rolesConst = src.match(/\nconst LOGIN_ROLES = \{[\s\S]*?\n\};/)[0];

// sandbox with the role functions and stand-ins for the page state they touch
function sandbox(role) {
  const ctx = { renders: 0 };
  vm.runInNewContext([
    'let loginRole = ' + JSON.stringify(role) + '; let loginError = ""; let pwChangePending = true;',
    'function renderLoginPage(){ this.renders++; }',
    rolesConst, fnSrc('loginRoleKind'), fnSrc('loginRoleGate'), fnSrc('chooseLoginRole'), fnSrc('backToLoginRoles'),
    'this.api = { kind: loginRoleKind, gate: loginRoleGate, choose: chooseLoginRole, back: backToLoginRoles,',
    '  state: () => ({ loginRole, loginError, pwChangePending }) };',
  ].join('\n'), ctx);
  return ctx;
}

describe('login role cards', () => {
  test('every account type maps to one card', () => {
    const { api } = sandbox(null);
    expect(api.kind('System Developer')).toBe('sysadmin');
    expect(api.kind('Sales Agent')).toBe('sysadmin');
    expect(api.kind('Parent/Student')).toBe('learner');
    ['Super Admin', 'Administrator', 'Teacher', 'Staff', 'Bursar'].forEach(r => expect(api.kind(r)).toBe('staff'));
  });

  test('the three headings read "Login as ..."', () => {
    const ctx = vm.runInNewContext(rolesConst + '; LOGIN_ROLES');
    expect(ctx.sysadmin.title).toBe('Login as SYSTEM ADMIN');
    expect(ctx.staff.title).toBe('Login as SCHOOL ADMIN, TEACHER & STAFF');
    expect(ctx.learner.title).toBe('Login as STUDENT/PARENTS');
  });

  test('picking a card shows its form; Back shows the cards again', () => {
    const c = sandbox(null);
    c.api.choose('staff');
    expect(c.api.state().loginRole).toBe('staff');
    c.api.choose('nonsense');                       // unknown card: ignored
    expect(c.api.state().loginRole).toBe('staff');
    c.api.back();
    expect(c.api.state().loginRole).toBeNull();
    expect(c.renders).toBe(2);
  });

  test('an account on its own card is let through, and the choice is cleared', () => {
    const c = sandbox('staff');
    expect(c.api.gate('staff')).toBe(false);
    expect(c.api.state().loginRole).toBeNull();     // a later switch inside the app is never blocked
  });

  test('an account on the wrong card is stopped with a message that names the right card', () => {
    const c = sandbox('learner');
    expect(c.api.gate('staff')).toBe(true);
    const s = c.api.state();
    expect(s.loginError).toContain('SCHOOL ADMIN, TEACHER & STAFF');
    expect(s.loginRole).toBe('learner');            // stays on the chosen card so Back works
    expect(s.pwChangePending).toBe(false);
    expect(c.renders).toBe(1);
  });

  test('keep=true checks the card without clearing it (forced password change)', () => {
    const c = sandbox('sysadmin');
    expect(c.api.gate('sysadmin', true)).toBe(false);
    expect(c.api.state().loginRole).toBe('sysadmin');
  });

  test('no card chosen (saved session restore, fingerprint on a fresh page) is never blocked', () => {
    const c = sandbox(null);
    ['sysadmin', 'staff', 'learner'].forEach(k => expect(c.api.gate(k)).toBe(false));
  });
});

describe('login role cards are wired into every way of signing in', () => {
  test('each sign-in completion checks the card first', () => {
    expect(fnSrc('completeStaffLogin')).toMatch(/loginRoleGate\(loginRoleKind\(u\.role\)\)\) return;[\s\S]*isLoggedIn = true/);
    expect(fnSrc('completeSysDevLogin')).toMatch(/loginRoleGate\("sysadmin"\)\) return;/);
    expect(fnSrc('portalSessionStart')).toMatch(/loginRoleGate\("learner"\)\) return;[\s\S]*isLoggedIn = true/);
    expect(fnSrc('openForcedPasswordChange')).toMatch(/^function openForcedPasswordChange[^\n]*\n\s*if\(loginRoleGate\(/);
    expect(src).toMatch(/if\(r && r\.ok\)\{\s*if\(loginRoleGate\("learner", true\)\) return;/);   // before the learner's server session starts
  });
  test('logging out returns to the cards', () => {
    expect(fnSrc('logout')).toMatch(/loginRole = null/);
  });
  test('the page always shows the three cards, and one password field with the eye inside it', () => {
    const page = fnSrc('renderLoginPage');
    expect(page).toMatch(/\$\{loginRoleChooserHtml\(\)\}/);
    expect(fnSrc('loginRoleChooserHtml')).toMatch(/chooseLoginRole\('\$\{k\}'\)/);
    expect((page.match(/id="login_password"/g) || []).length).toBe(1);     // one password field on the sign-in form
    expect(src).toMatch(/\.nl-eye\{position:absolute;/);                    // the eye sits inside that field
    expect(src).not.toMatch(/\.nl-eye\{[^}]*border:1px solid/);            // no second bordered box beside it
  });
});
