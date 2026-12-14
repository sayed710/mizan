import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search } from './orm.js';
import { models } from './models/index.js';
import { creditNote, payMove, postMove } from './models/accounting.js';
import { taxBaseTotal, taxReport, taxesByGrid, taxesByTax } from './models/finance.js';
import { taxSnapshot } from './models/taxes.js';
import { accountId } from './models/ledger.js';
import { reversePayment } from './models/pay.js';
import { seed } from './seed.js';

const PERIOD = { from: '2026-12-01', to: '2026-12-31', company_id: 1 };

const move = (db, id) => read(db, 'account.move', id);
const releases = (db, invoiceId) => search(db, 'account.move').filter((m) => m.cash_basis_origin_move_id === invoiceId && m.state === 'posted');

const balance = (db, accId) => Math.round(search(db, 'account.move').filter((m) => m.state === 'posted')
  .flatMap((m) => m.line_ids ?? []).filter((l) => l.account_id === accId)
  .reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0) * 100) / 100;

/** Base and tax the tax report shows for one tax, from the per-tax rows, the grids and the base total. */
function reported(db, tax, tags = null) {
  const row = taxesByTax(db, PERIOD).find((r) => r.tax_id === tax.id);
  const grids = taxesByGrid(db, PERIOD);
  return {
    base: row?.base ?? 0,
    tax: row?.tax ?? 0,
    baseTotal: taxBaseTotal(db, PERIOD, (item) => item.tax_id === tax.id),
    ...(tags ? { gridBase: grids.find((g) => g.id === tags.base)?.base ?? 0, gridTax: grids.find((g) => g.id === tags.tax)?.tax ?? 0 } : {}),
  };
}

/** A 1000 sale at 10% cash basis tax with a base grid and a tax grid, posted, in company or foreign currency. */
function setup({ currency = null } = {}) {
  let db = seed();
  const baseTag = create(db, 'account.account.tag', { name: 'CABA2 Base', applicability: 'taxes' });
  const taxTag = create(baseTag.db, 'account.account.tag', { name: 'CABA2 Tax', applicability: 'taxes' });
  db = taxTag.db;
  const repartition = [
    { repartition_type: 'base', factor_percent: 100, tag_ids: [baseTag.id] },
    { repartition_type: 'tax', factor_percent: 100, account_id: accountId(db, '251000'), tag_ids: [taxTag.id] },
  ];
  const transition = accountId(db, '251100');
  const tax = create(db, 'account.tax', {
    name: 'CABA2 10%', amount: 10, amount_type: 'percent', type_tax_use: 'sale', company_id: 1,
    tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition,
    invoice_repartition_line_ids: repartition, refund_repartition_line_ids: repartition,
  });
  db = tax.db;
  let currencyFields = {};
  if (currency) {
    const foreign = create(db, 'res.currency', { name: currency, rate_ids: [{ date: '2026-01-01', rate: 2 }] });
    db = foreign.db;
    currencyFields = { currency_id: foreign.id };
  }
  const invoice = create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, ...currencyFields,
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', tax.id)) }],
  });
  db = postMove(invoice.db, invoice.id);
  return { db, tax: read(db, 'account.tax', tax.id), invoiceId: invoice.id, tags: { base: baseTag.id, tax: taxTag.id }, transition };
}

test('an unpaid cash basis invoice reports no base and no tax', () => {
  const { db, tax, tags } = setup();
  assert.deepEqual(reported(db, tax, tags), { base: 0, tax: 0, baseTotal: 0, gridBase: 0, gridTax: 0 });
});

test('a 50% payment reports half of the base and the tax, and the full payment reports all of them', () => {
  const { db: posted, tax, invoiceId, tags, transition } = setup();
  const half = payMove(posted, invoiceId, 550, '2026-12-05');
  assert.deepEqual(reported(half, tax, tags), { base: 500, tax: 50, baseTotal: 500, gridBase: 500, gridTax: 50 });
  assert.equal(taxReport(half, PERIOD).output - taxReport(posted, PERIOD).output, 50);
  const full = payMove(half, invoiceId, 550, '2026-12-06');
  assert.deepEqual(reported(full, tax, tags), { base: 1000, tax: 100, baseTotal: 1000, gridBase: 1000, gridTax: 100 });
  assert.equal(balance(full, transition), 0, 'the transition account clears with the last payment');
});

test('the release entry balances and its base lines leave every account balance unchanged', () => {
  const { db: posted, invoiceId, tags } = setup();
  const half = payMove(posted, invoiceId, 550, '2026-12-05');
  const [entry] = releases(half, invoiceId);
  const lines = entry.line_ids;
  assert.equal(lines.reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0), 0);
  const baseLines = lines.filter((l) => l.tax_grid_base);
  assert.equal(baseLines.length, 1);
  assert.deepEqual(baseLines[0].tax_tag_ids, [tags.base]);
  assert.equal(Number(baseLines[0].tax_base), 500);
  assert.equal((Number(baseLines[0].debit) || 0) - (Number(baseLines[0].credit) || 0), 0);
});

test('a cash basis tax without grids still reports the paid share of its base', () => {
  let db = seed();
  const tax = search(db, 'account.tax').find((t) => t.tax_exigibility === 'on_payment' && t.type_tax_use === 'sale' && (t.company_id ?? 1) === 1);
  const line = models['account.move'].fields.invoice_line_ids.onchange({ name: 'Service', qty: 1, price_unit: 1000, tax_ids: [tax.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const invoice = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, invoice_line_ids: [line] });
  db = postMove(invoice.db, invoice.id);
  db = payMove(db, invoice.id, 570, '2026-12-05');
  assert.deepEqual(reported(db, tax), { base: 500, tax: 70, baseTotal: 500 });
  db = payMove(db, invoice.id, 570, '2026-12-06');
  const row = taxesByTax(db, PERIOD).find((r) => r.tax_id === tax.id);
  assert.deepEqual([row.base, row.tax], [1000, 140]);
});

test('a payment dated in a later period reports the paid share in the payment period only', () => {
  const { db: posted, tax, invoiceId } = setup();
  const paid = payMove(posted, invoiceId, 550, '2027-01-10');
  assert.equal(reported(paid, tax).base, 0);
  const january = taxesByTax(paid, { from: '2027-01-01', to: '2027-01-31', company_id: 1 }).find((r) => r.tax_id === tax.id);
  assert.deepEqual([january.base, january.tax], [500, 50]);
});

test('a credit note keeps the paid share reported until the credit note is settled, then nets to zero', () => {
  const { db: posted, tax, invoiceId, tags } = setup();
  const half = payMove(posted, invoiceId, 550, '2026-12-05');
  const note = creditNote(half, move(half, invoiceId));
  const refunded = postMove(note.db, note.id);
  // Posting the credit note changes nothing yet: its own release, negative, is booked when the credit note is paid.
  assert.deepEqual(reported(refunded, tax, tags), { base: 500, tax: 50, baseTotal: 500, gridBase: 500, gridTax: 50 });
  const settled = payMove(refunded, note.id, 1100, '2026-12-07');
  assert.deepEqual(reported(settled, tax, tags), { base: 0, tax: 0, baseTotal: 0, gridBase: 0, gridTax: 0 });
});

test('a foreign currency invoice reports the paid share in company currency', () => {
  const { db: posted, tax, invoiceId, tags } = setup({ currency: 'CABA2EUR' });
  assert.equal(move(posted, invoiceId).amount_total, 1100);
  const half = payMove(posted, invoiceId, 550, '2026-12-05');
  assert.deepEqual(reported(half, tax, tags), { base: 250, tax: 25, baseTotal: 250, gridBase: 250, gridTax: 25 });
  const full = payMove(half, invoiceId, 550, '2026-12-06');
  assert.deepEqual(reported(full, tax, tags), { base: 500, tax: 50, baseTotal: 500, gridBase: 500, gridTax: 50 });
});

test('unreconciling the payment takes the base and tax back out of the report', () => {
  const { db: posted, tax, invoiceId, tags, transition } = setup();
  const unpaid = balance(posted, transition);
  const half = payMove(posted, invoiceId, 550, '2026-12-05');
  const payment = search(half, 'account.payment').find((p) => p.invoice_id === invoiceId && p.state === 'posted');
  const undone = reversePayment(half, payment, '2026-12-06');
  assert.deepEqual(reported(undone, tax, tags), { base: 0, tax: 0, baseTotal: 0, gridBase: 0, gridTax: 0 });
  assert.equal(balance(undone, transition), unpaid);
  const repaid = payMove(undone, invoiceId, 1100, '2026-12-07');
  assert.deepEqual(reported(repaid, tax, tags), { base: 1000, tax: 100, baseTotal: 1000, gridBase: 1000, gridTax: 100 });
});

test('released cash basis tax is reported once: the invoice transition line does not add to the release', () => {
  const { db: posted, tax, invoiceId } = setup();
  const half = payMove(posted, invoiceId, 550, '2026-12-05');
  const rows = (db) => taxesByTax(db, PERIOD).filter((r) => r.tax_id === tax.id);
  // One row for the tax, carrying only the released half; the unpaid invoice alone reports nothing.
  assert.deepEqual(rows(half).map((r) => [r.base, r.tax]), [[500, 50]]);
  assert.deepEqual(rows(posted).map((r) => [r.base, r.tax]), []);
});
