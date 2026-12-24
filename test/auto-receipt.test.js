const fs = require('fs'), path = require('path'), vm = require('vm');
const { MemoryStore } = require('../src/store');
const src = fs.readFileSync(path.join(__dirname, '..', 'source', 'MAESTRO_MASMS_FINAL.html'), 'utf8');
const code = src.slice(src.indexOf('const AUTO_RECEIPT_ROLES'), src.indexOf('setInterval(autoReceiptPaybill'));
function app() {
  let n = 1;
  const ctx = {
    termDates: { 2026: { 'Term 1': { end: '2026-04-03' }, 'Term 2': { end: '2026-08-07' }, 'Term 3': { end: '2026-11-13' } } },
    FEE_TERM_OPTIONS: ['Term 1', 'Term 2', 'Term 3'], paymentsLog: [], students: [{ admissionNumber: '1046' }],
    localISODate: d => d.toISOString().slice(0, 10), rpAutoTermYear: () => ({ term: 'Term 1' }), newReceiptNo: () => 'R' + n++, fullName: () => 'A B',
    formatReceiptDate: x => x, paymentTimeStamp: () => ({}), parseAmountKsh: Number, allocateAmount: (s, t, amount) => [{ name: 'BES', amount }],
  };
  vm.createContext(ctx); vm.runInContext(code, ctx); return ctx;
}
const tx = { by: 'paybill', receipt: 'QK71ABCD9', amount: 500, reference: ' 1046 ', paidAt: '2026-05-10T09:00:00Z' };
test('receipts a Paybill payment once, in the term it was paid', () => {
  const a = app();
  expect(a.postPaybillReceipts([tx, tx])).toBe(1);
  expect(a.postPaybillReceipts([tx])).toBe(0);
  expect(a.paymentsLog[0]).toMatchObject({ admissionNo: '1046', term: 'Term 2', amount: '500', transactionCode: 'QK71ABCD9' });
});
test('leaves unknown accounts, app prompts and cancelled receipts alone', () => {
  const a = app();
  expect(a.postPaybillReceipts([{ ...tx, reference: '9' }, { ...tx, by: 'staff' }])).toBe(0);
  a.paymentsLog.push({ transactionCode: 'QK71ABCD9', status: 'Cancelled' });
  expect(a.postPaybillReceipts([tx])).toBe(0);
});
test('only one device holds the receipting turn', async () => {
  const s = new MemoryStore();
  expect(await s.takeTurn('turn_x', 'a', 60000)).toBe(true);
  expect(await s.takeTurn('turn_x', 'b', 60000)).toBe(false);
  expect(await s.takeTurn('turn_x', 'a', -1)).toBe(true);
  expect(await s.takeTurn('turn_x', 'b', 60000)).toBe(true);
});
