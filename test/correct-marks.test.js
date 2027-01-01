// Correct Marks: search card (Year / Exam Name / ADM NO + OK) opens the learner's marks page; Save keeps the original mark.
const fs = require('fs');
const vm = require('vm');
const src = fs.readFileSync(require('path').join(__dirname, '../source/MAESTRO_MASMS_FINAL.html'), 'utf8');
const seg = src.slice(src.indexOf('// ---- Correct Marks (Exams hub card) ----'), src.indexOf('function renderMarksEntryTab(){'));

// The year list depends on today's date, so every test runs on a fixed one.
const clockAt = iso => class extends Date { constructor(...a){ super(...(a.length ? a : [iso])); } };

function makeCtx(locked, today = '2026-08-22T12:00:00'){
  const ctx = {
    Date: clockAt(today),
    MARKS_EDIT_ROLES: ['Administrator'], currentUserRole: 'Administrator', currentUserName: 'Alfred Ariemba',
    studentPerformanceYear: '2026', termDates: { 2025: {} }, examTerms: [{ term: 'Term 1', groups: [{ exam: 'OPENER', rows: [{ class: 'Grade 10' }] }] }],
    students: [{ admissionNumber: '1001', firstName: 'Jane', lastName: 'Kamau', grade: 'Grade 10', stream: 'A', gender: 'Female' }],
    studentPhotos: {}, photoKey: s => s.admissionNumber, fullName: s => s.firstName + ' ' + s.lastName,
    studentByAdmissionNumber: a => ctx.students.find(s => s.admissionNumber === a),
    getCurrentTermInfo: () => ({ year: '2026' }), meritListTermFor: () => 'Term 1', isExamLocked: () => locked,
    marksData: { 'OPENER||Grade 10||Mathematics||1001': 22, 'OPENER||Grade 10||English||1001': 58 }, marksRemarks: {}, marksTaskData: {}, marksCorrections: {},
    marksAuditLog: [{ ts: '2026-08-22T13:35:00', user: 'Benson Oimeke', action: 'Entered score', exam: 'OPENER', cls: 'Grade 10', subject: 'Mathematics', admissionNumber: '1001' }],
    marksPostedSheets: {}, academicRows: [{ subject: 'Mathematics' }, { subject: 'English' }], studentTakesSubject: () => true,
    marksEntryMaxMarksFor: () => 100, marksDataKey: (e, c, s, a) => `${e}||${c}||${s}||${a}`, marksPad: v => String(v).length < 2 ? '0' + v : String(v),
    marksAuditStudentName: a => a, logMarksAudit: e => ctx.marksAuditLog.unshift(e), scoreToGrade: () => ({ grade: 'ME1' }),
    render: () => {}, confirm: () => true, console, alert: () => {}, currentSchool: 'Demo', window: null,
  };
  vm.createContext(ctx);
  vm.runInContext(seg + '\n;this.__api = { correctMarksSet, correctMarksOk, correctMarksEdit, correctMarksSave, correctMarksDelete, renderCorrectMarksTab, correctMarksYears, correctMarksDownloadPdf, st: () => ({ view: correctMarksView, editing: correctMarksEditing }) };', ctx);
  return ctx;
}

test('search card has year and exam drop-downs, ADM NO and OK', () => {
  const c = makeCtx(false);
  const html = c.__api.renderCorrectMarksTab();
  expect(html).toMatch(/<span>Year<\/span>[\s\S]*<select/);
  expect(html).toMatch(/<span>Exam Name<\/span>[\s\S]*<select/);
  expect(html).toMatch(/<span>ADM NO<\/span>[\s\S]*<input/);
  expect(html).toMatch(/>OK<\/button>/);
});

test('years run from this year back to 2024, newest first', () => {
  expect(makeCtx(false).__api.correctMarksYears()).toEqual(['2026', '2025', '2024']);
  expect(makeCtx(false, '2027-01-01T12:00:00').__api.correctMarksYears()).toEqual(['2027', '2026', '2025', '2024']);
});

test('OK opens the learner page; Save keeps the original mark and records who corrected it', () => {
  const c = makeCtx(false), a = c.__api;
  a.correctMarksSet('exam', 'OPENER'); a.correctMarksSet('adm', '1001'); a.correctMarksOk();
  let html = a.renderCorrectMarksTab();
  expect(html).toContain('Jane Kamau');
  expect(html).toContain('Benson Oimeke, 22/08/2026 1:35pm');
  const key = 'OPENER||Grade 10||Mathematics||1001';
  a.correctMarksEdit(key); a.st().editing[key] = '72'; a.correctMarksSave(key);
  expect(c.marksData[key]).toBe(72);
  expect(c.marksCorrections[key].original).toBe(22);
  html = a.renderCorrectMarksTab();
  expect(html).toContain('<td style="border:1px solid var(--border);padding:6px 10px;font-size:13px;vertical-align:top;">22</td>');
  expect(html).toContain('72');
  expect(html).toContain('Alfred Ariemba');
  a.correctMarksDelete(key);
  expect(c.marksData[key]).toBeUndefined();
});

test('wrong ADM NO is refused and a locked exam cannot be corrected', () => {
  const c = makeCtx(false), a = c.__api;
  a.correctMarksSet('exam', 'OPENER'); a.correctMarksSet('adm', '9999'); a.correctMarksOk();
  expect(a.st().view).toBeNull();
  const l = makeCtx(true), b = l.__api;
  b.correctMarksSet('exam', 'OPENER'); b.correctMarksSet('adm', '1001'); b.correctMarksOk();
  const key = 'OPENER||Grade 10||English||1001';
  b.correctMarksSave(key);
  expect(l.marksData[key]).toBe(58);
});

test('the learner page has no per-table PDF icons and one combined PDF button', () => {
  const c = makeCtx(false), a = c.__api;
  a.correctMarksSet('exam', 'OPENER'); a.correctMarksSet('adm', '1001'); a.correctMarksOk();
  const html = a.renderCorrectMarksTab();
  const tables = html.match(/<table\b[^>]*>/g) || [];
  expect(tables.length).toBe(3);
  tables.forEach(tg => expect(tg).toContain('data-pdf-btn="1"'));   // the app's automatic PDF button skips them
  expect((html.match(/fa-file-pdf/g) || []).length).toBe(1);
  expect(html).toContain('correctMarksDownloadPdf()');
});

test('the PDF button saves one document holding learner, exam and marks', () => {
  const c = makeCtx(false), a = c.__api;
  const tables = []; let saved = null;
  const doc = { internal: { pageSize: { getWidth: () => 842, getHeight: () => 595 }, getNumberOfPages: () => 1 },
    setFont() {}, setFontSize() {}, setTextColor() {}, text() {}, setPage() {}, addImage() {},
    autoTable(o) { tables.push(o); doc.lastAutoTable = { finalY: 200 }; }, save(n) { saved = n; } };
  c.window = { jspdf: { jsPDF: function () { return doc; } } };
  c.getSchoolProfile = () => { throw new Error('x'); };
  a.correctMarksSet('exam', 'OPENER'); a.correctMarksSet('adm', '1001'); a.correctMarksOk();
  a.correctMarksDownloadPdf();
  expect(saved).toBe('Demo_Corrected_Marks_OPENER_1001.pdf');
  expect(tables.length).toBe(2);
  expect(JSON.stringify(tables[0].body)).toContain('Jane Kamau');
  expect(tables[1].head[0]).toEqual(['S/NO', 'SUBJECT', 'MARKS', 'TEACHER', 'CORRECTED MARKS', 'TEACHER']);
  expect(tables[1].body.length).toBe(2);
});
