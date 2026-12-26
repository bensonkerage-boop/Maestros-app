const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8');

test('Grade 10-12 report forms say PL, other levels keep Gr.', () => {
  const line = src.match(/\nfunction reportFormsLevelHeading\(.*/)[0];
  const head = new Function('isEight44Grade', line + '\nreturn reportFormsLevelHeading;')(g => /^form/i.test(g));
  ['Grade 10', 'Grade 11', 'Grade 12'].forEach(g => expect(head(g)).toBe('PL'));
  ['Grade 1', 'Grade 9', 'Form 4'].forEach(g => expect(head(g)).toBe('Gr.'));
});
