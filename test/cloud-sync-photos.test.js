/** @jest-environment jsdom */
// Photos are uploaded on their own, the school data carries only references, and they are put back on screen after loading.
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', 'scripts', f), 'utf8');
const PIC = 'data:image/jpeg;base64,' + 'Q'.repeat(3000);
const store = {}; let saved = null; const order = [];
function start(cloud) {
  jest.useFakeTimers(); localStorage.clear(); localStorage.setItem('masmsCloudToken', 't');
  window.fetch = jest.fn((url, opt) => {
    const m = (opt && opt.method) || 'GET', ok = j => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(j) });
    if (/\/photos$/.test(url)) { order.push('photos'); JSON.parse(opt.body).photos.forEach(p => { store[p.id] = p.data; }); return ok({}); }
    if (/\/photos\//.test(url)) return ok({ data: store[url.split('/photos/')[1]] });
    if (/\/data$/.test(url) && m === 'PUT') { order.push('data'); saved = JSON.parse(opt.body).data; return ok({ version: 2 }); }
    if (/\/data$/.test(url)) return ok({ version: cloud ? 1 : 0, data: cloud });
    return ok({});
  });
  window.eval(`var schools=['A'], schoolProfiles={}, currentSchool='A', schoolData={A:{students:[{name:'L'}],studentPhotos:{}}}, students=schoolData.A.students, studentPhotos=schoolData.A.studentPhotos;
    function collectBackupData(){ return {schools,currentSchool,schoolProfiles,schoolData}; }
    function loadSchoolData(){ students=schoolData.A.students; studentPhotos=schoolData.A.studentPhotos; } function applyPlatformData(){} function render(){}`);
  window.eval(read('local-store.js')); window.eval(read('cloud-sync.js'));
  document.dispatchEvent(new Event('DOMContentLoaded'));
}
test('data saved with photos inside is moved out, photos first, and shown again on load', async () => {
  start({ schools: ['A'], currentSchool: 'A', schoolProfiles: {}, schoolData: { A: { students: [{ name: 'L', photo: PIC }], studentPhotos: { '1': PIC } } } });
  await jest.advanceTimersByTimeAsync(5000);
  expect(order.slice(0, 2)).toEqual(['photos', 'data']);
  expect(JSON.stringify(saved)).not.toContain('data:image');
  expect(saved.schoolData.A.students[0].photo).toMatch(/^photo:/);
  start(saved);
  await jest.advanceTimersByTimeAsync(6000);
  expect(window.eval('students[0].photo')).toBe(PIC);
  expect(window.eval('studentPhotos["1"]')).toBe(PIC);
});
