// School SMS credits. The platform owner buys from the SMS provider and allocates to schools; each send is taken from the
// school's balance here on the server, so a school cannot change its own number. The platform owner's own sends are not limited.
const crypto = require('crypto');
const { getStore } = require('./store');

const OPENING_EXISTING = 250;   // what every school saw before balances moved to the server
const LAUNCH_ID = '__sms_wallet_launch__';
// Same prices as the bundles in the app (SMS_PACKAGES). Anything else is KSh 1 per SMS. The server works out the number of SMS from the
// money actually paid, never from what the browser says it bought.
const BUNDLES = [[500, 500], [1000, 950], [2500, 2250], [5000, 4250], [10000, 8000]];
const smsForAmount = amt => { const b = BUNDLES.find(x => x[1] === Number(amt)); return b ? b[0] : Math.floor(Number(amt) || 0); };
const priceOf = qty => { const b = BUNDLES.find(x => x[0] === qty); return b ? b[1] : qty; };

const newRef = p => p + '-' + crypto.randomBytes(4).toString('hex').toUpperCase();
const entry = (type, qty, by, extra) => ({ ref: newRef('SMS'), type, qty, by, at: new Date().toISOString(), ...extra });

// The school's wallet, made on first use: schools that existed before this feature keep their balance, newer ones start at 0.
async function walletOf(tenant, snapKey) {
  const s = await getStore();
  const w = await s.getWallet(tenant);
  if (w) return w;
  let launch = await s.getTx(LAUNCH_ID);
  if (!launch) { launch = { checkoutId: LAUNCH_ID, status: 'config', at: new Date().toISOString() }; await s.saveTx(LAUNCH_ID, launch); }
  const t = await s.getTenant(tenant);
  const snap = await s.getSnapshot(snapKey(tenant));
  const existing = t && t.createdAt ? new Date(t.createdAt) < new Date(launch.at) : !!snap;
  let opening = 0;
  if (existing) {
    const data = snap && snap.data, school = data && data.schoolData && data.schoolData[data.currentSchool];
    opening = school && Number.isFinite(school.smsCreditBalance) && school.smsCreditBalance >= 0 ? Math.floor(school.smsCreditBalance) : OPENING_EXISTING;
  }
  return s.createWallet(tenant, opening, entry('opening', opening, 'system'));
}

module.exports = { walletOf, entry, newRef, smsForAmount, priceOf };
