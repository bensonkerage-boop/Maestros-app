/** @jest-environment jsdom */
const { isKey, apply } = require('../scripts/one-line');

test('recognises name and admission columns', () => {
  ['NAME', 'Student Name', 'ADM NO', 'Admission Number', 'Learner'].forEach(t => expect(isKey(t)).toBe(true));
  ['Total', 'Maths', 'Grade', 'Stream'].forEach(t => expect(isKey(t)).toBe(false));
});

test('only those columns are kept on one line', () => {
  document.body.innerHTML = '<table><thead><tr><th>Adm No</th><th>Name</th><th>Remarks</th></tr></thead><tbody><tr><td>1</td><td>A B</td><td>long</td></tr></tbody></table>';
  apply(document);
  expect([...document.querySelectorAll('td')].map(c => c.style.whiteSpace)).toEqual(['nowrap', 'nowrap', '']);
});

test('running page: tables added or extended later are still kept on one line', async () => {
  const tick = () => new Promise(r => setTimeout(r, 0));
  document.body.innerHTML = '<div id="h"></div>';
  require('../scripts/one-line').init(); await tick();
  document.getElementById('h').innerHTML = '<table><thead><tr><th>Name</th><th>A</th></tr></thead><tbody></tbody></table>'; await tick();
  document.querySelector('tbody').innerHTML = '<tr><td>A B</td><td>1</td></tr>'; await tick();
  expect(document.querySelector('td').style.whiteSpace).toBe('nowrap');
});
