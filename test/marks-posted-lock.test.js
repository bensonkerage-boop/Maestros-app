// After "Post Marks" the mark cells go inactive, so the same marks cannot be posted again and again.
const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8');
function fnSrc(name) { const i = src.indexOf('\nfunction ' + name + '('); if (i < 0) throw new Error('missing ' + name); return src.slice(i + 1, src.indexOf('\n}\n', i) + 3); }

function sandbox(state, sheets) {
  const ctx = {};
  vm.runInNewContext([
    'let marksEntryContext = { term:"T", exam:"E", cls:"G", subject:"Math", stream:"", paper:"" }; let marksPostState = ' + JSON.stringify(state) + '; let currentUserRole = "Administrator"; let marksPostedSheets = ' + JSON.stringify(sheets || {}) + ';',
    'const MARKS_EDIT_ROLES = ["Administrator"]; function isExamLocked(){ return false; } function teacherAuthorizedForSubject(){ return true; }',
    'function findExamGroup(){ return null; } function isExamReleased(){ return false; }',
    fnSrc('marksPostKey'), fnSrc('marksIsPosted'), fnSrc('canEditMarks'), fnSrc('marksEntryLockReason'),
    'this.api = { posted: marksIsPosted, can: canEditMarks, reason: marksEntryLockReason };',
  ].join('\n'), ctx);
  return ctx.api;
}
const KEY = 'E||G||Math||||';
test('before posting the sheet is open', () => {
  [{}, { [KEY]: 'saved' }].forEach(st => { const a = sandbox(st); expect(a.posted()).toBe(false); expect(a.can()).toBe(true); expect(a.reason()).toBe(''); });
});
test('once posted the sheet is closed and says why', () => {
  const a = sandbox({ [KEY]: 'posted' });
  expect(a.posted()).toBe(true);
  expect(a.can()).toBe(false);
  expect(a.reason()).toMatch(/posted to Manage Exams/);
});
test('a sheet saved as posted stays closed after reload', () => {
  expect(sandbox({}, { [KEY]: { by: 'x' } }).can()).toBe(false);
});
test('posting one subject does not close another', () => {
  expect(sandbox({ 'E||G||Science||||': 'posted' }).can()).toBe(true);
});
test('every way of changing the marks is behind that lock, and the posted button stays visible', () => {
  ['saveMarksEntry', 'postMarksEntry', 'deleteCurrentMarks', 'triggerMarksImport', 'handleMarksImport', 'saveMarksRowEntry', 'toggleMarksRowEdit', 'addMarksTask', 'removeMarksTask']
    .forEach(n => expect(fnSrc(n)).toMatch(/canEditMarks\(\)/));
  expect(fnSrc('addMissingStudentSel')).toMatch(/marksIsPosted\(\)/);
  expect(src).toMatch(/const actionBar = \(canEdit \|\| marksIsPosted\(\)\) \? `/);
  expect(src).toMatch(/const isEditing = canEdit && /);                       // every box, task-mark cells included,
  expect(src).toMatch(/title="Two figures only[^\n]*\$\{isEditing \? '' : 'disabled'\}/);   // is disabled when the sheet is closed
});
