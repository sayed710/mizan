import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { payMove, postMove } from './models/accounting.js';
import { taxReport } from './models/finance.js';
import { reversePayment } from './models/pay.js';
import { seed } from './seed.js';

const DECEMBER = { from: '2026-12-01', to: '2026-12-31', company_id: 1 };

function cashBasisInvoice() {
  let db = seed();
  const tax = search(db, 'account.tax').find((t) => t.tax_exigibility === 'on_payment' && t.type_tax_use === 'sale' && (t.company_id ?? 1) === 1);
  const spare = create(db, 'account.account', { name: 'New Transition', code: '251199', account_type: 'liability_current', company_id: 1 });
  db = spare.db;
  const line = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Service', qty: 1, price_unit: 1000, tax_ids: [tax.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 },
  );
  const inv = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, invoice_line_ids: [line] });
  db = postMove(inv.db, inv.id);
  return { db, tax, old: tax.cash_basis_transition_account_id, spare: spare.id, invoice: inv.id };
}

const balance = (db, accountId) => Math.round(search(db, 'account.move').filter((m) => m.state === 'posted')
  .flatMap((m) => m.line_ids ?? []).filter((l) => l.account_id === accountId)
  .reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0) * 100) / 100;

const pay = (db, invoice, amount, date) => payMove(db, invoice, amount, date);

test('a payment after the transition account changed clears the account the invoice was posted to', () => {
  const { db: posted, tax, old, spare, invoice } = cashBasisInvoice();
  const unpaid = balance(posted, old);
  assert.ok(unpaid < 0, 'the unpaid tax sits on the original transition account');
  const switched = write(posted, 'account.tax', tax.id, { cash_basis_transition_account_id: spare });
  const total = read(switched, 'account.move', invoice).amount_total;
  const db = pay(switched, invoice, total, '2026-12-05');
  assert.equal(balance(db, old), 0);
  assert.equal(balance(db, spare), 0);
});

test('the tax report does not move when the transition account changes', () => {
  const { db: posted, tax, spare, invoice } = cashBasisInvoice();
  assert.equal(taxReport(posted, DECEMBER).output, 0, 'unpaid cash basis tax stays out of the return');
  const switched = write(posted, 'account.tax', tax.id, { cash_basis_transition_account_id: spare });
  assert.equal(taxReport(switched, DECEMBER).output, 0);
  const total = read(switched, 'account.move', invoice).amount_total;
  const paid = pay(switched, invoice, total, '2026-12-05');
  const before = pay(posted, invoice, total, '2026-12-05');
  assert.ok(taxReport(before, DECEMBER).output > 0);
  assert.equal(taxReport(paid, DECEMBER).output, taxReport(before, DECEMBER).output, 'released once, no double count');
});

test('a payment reversed after the switch puts the tax back where it was released from', () => {
  const { db: posted, tax, old, spare, invoice } = cashBasisInvoice();
  const unpaid = balance(posted, old);
  const total = read(posted, 'account.move', invoice).amount_total;
  let db = pay(posted, invoice, total, '2026-12-05');
  assert.equal(balance(db, old), 0);
  db = write(db, 'account.tax', tax.id, { cash_basis_transition_account_id: spare });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === invoice && p.state === 'posted');
  db = reversePayment(db, payment, '2026-12-06');
  assert.equal(balance(db, old), unpaid, 'the reversal restores the unpaid tax on the original account');
  assert.equal(balance(db, spare), 0);
  db = pay(db, invoice, total, '2026-12-07');
  assert.equal(balance(db, old), 0);
  assert.equal(balance(db, spare), 0);
  assert.equal(taxReport(db, DECEMBER).output, taxReport(pay(posted, invoice, total, '2026-12-05'), DECEMBER).output);
});

test('a historical invoice tax line without a tax side still counts on its document side', () => {
  let db = seed();
  const income = search(db, 'account.account').find((a) => a.account_type === 'income' && (a.company_id ?? 1) === 1);
  const journal = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === 1);
  const id = Math.max(0, ...search(db, 'account.move').map((m) => m.id)) + 1;
  db = { ...db, records: { ...db.records, 'account.move': [...db.records['account.move'], { id, name: 'INV/LEGACY/1', move_type: 'out_invoice', state: 'posted', company_id: 1, journal_id: journal.id, date: '2026-12-02', invoice_date: '2026-12-02',
    line_ids: [{ account_id: income.id, debit: 0, credit: 7, tax_name: 'Historical VAT', tax_base: 100 }, { account_id: income.id, debit: 7, credit: 0 }] }] } };
  assert.equal(taxReport(db, DECEMBER).output, 7);
});
