// Marks Entry lists learners in admission-number order, for All Streams and for a single stream.
const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8');
function fnSrc(name) { const i = src.indexOf('\nfunction ' + name + '('); if (i < 0) throw new Error('missing ' + name); return src.slice(i + 1, src.indexOf('\n}\n', i) + 3); }

function listFor(stream, adms) {
  const ctx = {};
  vm.runInNewContext([
    'let marksEntryContext = { cls:"G", stream:' + JSON.stringify(stream) + ', subject:"Math" }; let marksEntryExtraStudents = [];',
    'const students = ' + JSON.stringify(adms.map((a, i) => ({ admissionNumber: a, lastName: 'N' + String.fromCharCode(90 - i), grade: 'G', stream: i % 2 ? 'East' : 'West' }))) + ';',
    'function studentTakesSubject(){ return true; }',
    fnSrc('studentsForGrade'), fnSrc('marksEntryStudentList'),
    'this.out = () => marksEntryStudentList().map(s => s.admissionNumber);',
  ].join('\n'), ctx);
  return ctx.out();
}
test('All Streams: ordered by admission number (numbers compared as numbers)', () => {
  expect(listFor('', ['4512', '4501', '4509', '4510', '4502'])).toEqual(['4501', '4502', '4509', '4510', '4512']);
  expect(listFor('', ['10', '9', '100', '2'])).toEqual(['2', '9', '10', '100']);
});
test('one stream is in admission-number order too', () => {
  // streams alternate West, East, West... down the list given, so West = 4505, 4503, 4502 and East = 4501, 4504
  expect(listFor('West', ['4505', '4501', '4503', '4504', '4502'])).toEqual(['4502', '4503', '4505']);
  expect(listFor('East', ['4505', '4501', '4503', '4504', '4502'])).toEqual(['4501', '4504']);
});
