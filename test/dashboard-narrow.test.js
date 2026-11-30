// Dashboard text is Arial Narrow, and on phones titles such as "Fee Collection Overview" stay on one line (shrinking to fit).
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8');

test('the dashboard page is wrapped so the narrow font and one-line rules apply to it only', () => {
  expect(src).toMatch(/active === "dashboard"\) return `<div class="dash-narrow">\$\{teacherProfileBanner\(\) \+ renderDashboard\(\)\}<\/div>`/);
});
test('Arial Narrow comes first, with narrow fallbacks for Android, and icons are left alone', () => {
  expect(src).toMatch(/--dash-font:"Arial Narrow","Arial Nova Condensed"[^;]*"Roboto Condensed","sans-serif-condensed"/);
  expect(src).toMatch(/\.dash-narrow :is\([^)]*\):not\(\[class\*="fa-"\]\)\{font-family:var\(--dash-font\) !important;\}/);
});
test('on phones the dashboard titles are one line and the fit script shrinks long ones', () => {
  expect(src).toMatch(/@media\(max-width:700px\)\{\s*\.dash-narrow :is\(h1,h2,h3,h4[^)]*\)\{white-space:nowrap;/);
  expect(src).toMatch(/html\.is-mobile \.dash-narrow :is\(h1,h2,h3,h4[^)]*\)\{white-space:nowrap;/);
  expect(src).toMatch(/Dashboard auto-fit \(phones\)/);
  expect(src).toMatch(/el\.scrollWidth > el\.clientWidth \+ 1\)\{ fs -= 0\.5/);
});
