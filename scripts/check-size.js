// Fails (exit 1) when the built site grows past the limits below, so a change that quietly bloats the app is caught before release.
// Run after a build:  npm run check:size   (also part of  npm run release).  Raise a limit here on purpose when the growth is intended.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), pub = path.join(root, 'public');
const KB = 1024, MB = 1024 * KB;
const LIMITS = { indexHtml: 250 * KB, oneScript: 3.2 * MB, oneImage: 400 * KB, assetsTotal: 5.5 * MB };
const fmt = n => (n >= MB ? (n / MB).toFixed(2) + ' MB' : (n / KB).toFixed(0) + ' KB');
const problems = [], size = f => fs.statSync(f).size;
const index = path.join(pub, 'index.html');
if (!fs.existsSync(index)) { console.error('public/index.html not found: run  npm run build  first.'); process.exit(1); }
if (size(index) > LIMITS.indexHtml) problems.push('index.html is ' + fmt(size(index)) + ' (limit ' + fmt(LIMITS.indexHtml) + '): a big inline script, style or image is back in the page');
let total = 0;
const assets = path.join(pub, 'assets');
for (const f of fs.existsSync(assets) ? fs.readdirSync(assets) : []) {
  const n = size(path.join(assets, f)); total += n;
  if (/\.js$/.test(f) && n > LIMITS.oneScript) problems.push('assets/' + f + ' is ' + fmt(n) + ' (limit ' + fmt(LIMITS.oneScript) + ')');
  if (/\.(png|jpe?g|gif|webp)$/.test(f) && n > LIMITS.oneImage) problems.push('assets/' + f + ' is ' + fmt(n) + ' (limit ' + fmt(LIMITS.oneImage) + ')');
}
if (total > LIMITS.assetsTotal) problems.push('assets/ total is ' + fmt(total) + ' (limit ' + fmt(LIMITS.assetsTotal) + ')');
// the single-file desktop build and the Android copy must not be older than the source they came from
const src = path.join(root, 'source', 'MAESTRO_MASMS_FINAL.html'), warn = [];
const stale = (f, what) => { if (fs.existsSync(f) && fs.existsSync(src) && fs.statSync(f).mtimeMs + 1000 < fs.statSync(src).mtimeMs) warn.push(what + ' is older than source/MAESTRO_MASMS_FINAL.html: rebuild it'); };
stale(path.join(root, 'dist', 'MASMS_standalone.html'), 'dist/MASMS_standalone.html (npm run standalone)');
stale(path.join(root, 'android', 'app', 'src', 'main', 'assets', 'public', 'index.html'), 'the Android copy of the app (npm run build:android)');
warn.forEach(w => console.warn('WARNING: ' + w));
console.log('index.html ' + fmt(size(index)) + ', assets ' + fmt(total));
if (problems.length) { problems.forEach(p => console.error('TOO BIG: ' + p)); process.exit(1); }
console.log('Size check passed.');
