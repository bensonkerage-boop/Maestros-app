// Central login log: every device reports its sign-ins here; only the System Developer (platform account) can read them.
const router = require('express').Router();
const rateLimit = require('express-rate-limit');
// Reports come from the browser and are shown as HTML on the monitor, so markup characters are removed here.
const clean = (v, n = 120) => String(v == null ? '' : v).replace(/[<>"'`&\\]/g, '').slice(0, n);
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

module.exports = ({ auth, platformOnly, wrap, getStore }) => {
  const limit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false });
  router.post('/login-log', limit, wrap(async (req, res) => {
    const b = req.body || {};
    if (!/^lg\d{6,24}$/.test(b.id || '')) return res.status(400).json({ error: 'Bad entry' });
    const h = n => { try { return clean(decodeURIComponent(req.headers[n] || '')); } catch (e) { return ''; } };
    const e = { id: b.id, at: clean(b.at, 30), outcome: b.outcome === 'success' ? 'success' : 'failed', geoPending: false };
    for (const k of ['username', 'name', 'role', 'school', 'tz']) e[k] = clean(b[k]);
    e.device = typeof b.device === 'object' && b.device
      ? Object.fromEntries(Object.entries(b.device).slice(0, 8).map(([k, v]) => [clean(k, 20), clean(v)])) : clean(b.device);
    // address and area as the server sees them, which the device cannot choose
    e.geo = { ip: clean(req.ip, 60), city: h('x-vercel-ip-city'), region: h('x-vercel-ip-country-region'), country: h('x-vercel-ip-country'), tz: h('x-vercel-ip-timezone') };
    if (b.gps) e.gps = { lat: num(b.gps.lat), lng: num(b.gps.lng), acc: num(b.gps.acc) };
    await (await getStore()).saveLogin(e);
    res.json({ ok: true });
  }));
  router.get('/login-log', auth, platformOnly, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ entries: await (await getStore()).listLogins(1000) });
  }));
  return router;
};
