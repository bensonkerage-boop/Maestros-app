// Create Exam: 4th card "Subject Papers" (Enable / Disable). Disable = single paper, marks sheet hides Select Paper.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '../source/MAESTRO_MASMS_FINAL.html'), 'utf8');
const fn = n => { const i = src.indexOf('function ' + n); return src.slice(i, src.indexOf('\n}\n', i) + 3); };
test('Create Exam row has the Subject Papers card with Enable / Disable', () => {
  expect(src).toMatch(/exam-field-row4[^\n]*renderExamSetupStepPapers\(\)/);
  const card = fn('renderExamSetupStepPapers');
  expect(card).toContain('Subject Papers');
  expect(card).toContain('<option value="Enable"');
  expect(card).toContain('<option value="Disable"');
});
test('the choice is saved with the exam and read back when editing', () => {
  expect(src).toContain("papers: createExamData.papers === 'Disable' ? 'Disable' : 'Enable'");
  expect(src).toContain('papers: found.group.papers === "Disable" ? "Disable" : "Enable"');
});
test('a Disabled exam gives single-paper subjects and no Select Paper card', () => {
  const vm = require('vm');
  const ctx = { examTerms: [{ term: 'Term 1', groups: [{ exam: 'OPENER', papers: 'Disable' }, { exam: 'MIDTERM', papers: 'Enable' }, { exam: 'OLD' }] }],
    PAPER_SPLIT_GRADES: ['Grade 12', 'Form 4'], subjectPaperRatios: { Mathematics: { p1Out: 100, p2Out: 100 } } };
  vm.createContext(ctx);
  vm.runInContext(fn('examPapersDisabled') + fn('subjectHasPaperRatios'), ctx);
  expect(vm.runInContext("subjectHasPaperRatios('Mathematics','Grade 12','OPENER')", ctx)).toBe(false);
  expect(vm.runInContext("subjectHasPaperRatios('Mathematics','Grade 12','MIDTERM')", ctx)).toBe(true);
  expect(vm.runInContext("subjectHasPaperRatios('Mathematics','Grade 12','OLD')", ctx)).toBe(true);
  expect(src).toMatch(/\$\{subjectHasPaperRatios\(marksEntryBar\.subject, marksEntryBar\.grade, exam\) \? `/);
});
