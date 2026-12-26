/** @jest-environment jsdom */
const { convert, apply } = require('../scripts/curriculum-words');

test('CBC says Grade, 8-4-4 says Form', () => {
  expect(convert('Manage Classes', false)).toBe('Manage Grades');
  expect(convert('Manage Classes', true)).toBe('Manage Forms');
  expect(convert('CLASS LIST', false)).toBe('GRADE LIST');
  expect(convert('Select a class', true)).toBe('Select a form');
  expect(convert('Class / Grade', false)).toBe('Grade');
  expect(convert('classroom', false)).toBe('classroom');
});

test('switching back and forth keeps option values', () => {
  document.body.innerHTML = '<label>Class</label><select><option>All Classes</option></select><textarea>class</textarea>';
  apply(document.body, false);
  expect(document.querySelector('label').textContent).toBe('Grade');
  apply(document.body, true);
  expect(document.querySelector('label').textContent).toBe('Form');
  expect(document.querySelector('option').textContent).toBe('All Forms');
  expect(document.querySelector('select').value).toBe('All Classes');
  expect(document.querySelector('textarea').value).toBe('class');
});

test('CBC score columns say Performance Level; learner level columns stay Grade', () => {
  document.body.innerHTML = '<table><thead><tr><th>Class</th><th>Mean %</th><th>Grade</th></tr></thead></table><table><thead><tr><th>Name</th><th>Grade</th></tr></thead></table>';
  apply(document.body, false);
  expect([...document.querySelectorAll('th')].map(c => c.textContent)).toEqual(['Grade', 'Mean %', 'Performance Level', 'Name', 'Grade']);
  apply(document.body, true);
  expect([...document.querySelectorAll('th')].map(c => c.textContent)).toEqual(['Form', 'Mean %', 'Grade', 'Name', 'Grade']);
  expect(require('../scripts/curriculum-words').sheetWords([['Class', 'Mean Marks', 'Grade']], false)).toEqual([['Grade', 'Mean Marks', 'Performance Level']]);
});

test('running page: new and changed content is reworded, and a curriculum switch rewords everything', async () => {
  const tick = () => new Promise(r => setTimeout(r, 0));
  document.body.innerHTML = '<div id="a"><span>Class</span></div><div id="b"></div>';
  global.curriculumSystem = 'CBC';
  require('../scripts/curriculum-words').init(); await tick();
  const b = document.getElementById('b');
  b.innerHTML = '<p>Classes</p>'; await tick();
  expect(b.textContent).toBe('Grades');
  global.curriculumSystem = '844';
  b.appendChild(document.createElement('i')); await tick();
  expect(document.getElementById('a').textContent).toBe('Form');
  expect(b.textContent).toBe('Forms');
});
