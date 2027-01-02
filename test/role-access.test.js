const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8').replace(/\r\n/g, '\n');
const between = (a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));

function sandbox() {
  const ctx = vm.createContext({});
  vm.runInContext(`var currentUserRole='Teacher', currentUserName='A B', sent=0, alerts=0;
    var teachersList=[{n:'Pri N',responsibility:'Principal'},{n:'Dir S',responsibility:'Director of Studies'}], systemUsers=[{name:'Bur S'}];
    function teacherFullName(t){return t.n} function tNameEq(a,b){return a===b} function alert(){alerts++} function render(){}
    function splitPhones(p){return p?[p]:[]} function last9(x){return x} async function commsApi(){sent++;return {sent:1,units:1,results:[]}}
    ${between('// SMS: the Principal', '// items: [{ name, email')}`, ctx);
  return ctx;
}
const send = c => c.commsSendSms([{ name: 'x', phone: '0712345678', message: 'hi' }]);

test('only the principal and deputies send SMS without being given permission', async () => {
  const c = sandbox();
  for (const [name, role] of [['A B', 'Teacher'], ['Bur S', 'Bursar'], ['Dir S', 'Super Admin']]) {
    c.currentUserName = name; c.currentUserRole = role;
    expect((await send(c)).sent).toBe(0);
  }
  expect(c.sent).toBe(0);
  c.currentUserName = 'Pri N'; c.currentUserRole = 'Super Admin';
  expect((await send(c)).sent).toBe(1);
  c.toggleSmsPermission(0);
  c.currentUserName = 'Bur S'; c.currentUserRole = 'Bursar';
  expect((await send(c)).sent).toBe(1);
  c.toggleSmsPermission(0);   // a bursar cannot change permissions
  expect((await send(c)).sent).toBe(1);
});

test('teachers and HODs get no finance, library, laboratory or boarding', () => {
  const keys = between('function teacherModuleKeys(){', '// A handful of pages') + between('function hodModuleKeys(){', 'const LIMITED_ROLE_MODULES');
  expect(keys).not.toMatch(/"(finance|library|laboratory)"/);
  expect(keys).toMatch(/if\(hasBoardingPermission\(\)\) keys\.push\("boarding"\);/);   // boarding only with the permission
  expect(keys.match(/"boarding"/g)).toHaveLength(1);
});

test('office and support roles get only their own modules', () => {
  const c = vm.createContext({});
  vm.runInContext(between('const LIMITED_ROLE_MODULES', '// Boarding Master permission') + 'this.m = LIMITED_ROLE_MODULES;', c);
  expect(Object.keys(c.m).filter(r => c.m[r].includes('finance'))).toEqual(['Accountant']);
  ['Security', 'Cook', 'Groundsman', 'Read-only'].forEach(r => expect([...c.m[r]]).toEqual(['announcements']));
});
