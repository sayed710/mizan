import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, applyFilters, create, groupRecords, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { apps, findLeaf, models, modelsForApps } from './models/index.js';
import { postMove } from './models/accounting.js';
import { addDays, today } from './models/common.js';
import { setCompanies } from './models/company.js';
import { rateAt } from './models/currency.js';
import { viewRecords } from './companyView.js';
import { saleReportLines } from './models/saleReport.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, values) => {
  const out = button(model, label).run(db, read(db, model, id), values);
  return out?.db ?? out;
};
const rows = (db, orderId) => saleReportLines(db).filter((r) => r.order_id === orderId);
const product = (db, vals = {}) => create(db, 'product', { name: 'Analysis widget', type: 'service', invoice_policy: 'order', cost: 10, uom_id: 1, categ_id: 1, weight: 2, volume: 0.5, ...vals });
const dozen = (db) => db.records['uom.uom'].find((u) => u.category_id === read(db, 'uom.uom', 1).category_id && Number(u.ratio) === 12);
const order = (db, lines, vals = {}) => create(db, 'sale.order', { partner_id: 7, date_order: today(), order_line: lines, ...vals });
const invoices = (db, orderId) => search(db, 'account.move').filter((m) => m.sale_id === orderId);
const post = (db, orderId) => invoices(db, orderId).filter((m) => m.state === 'draft').reduce((acc, m) => postMove(acc, m.id), db);
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.01, `${message ?? ''} ${actual} != ${expected}`);
const total = (list, measure) => aggregate(list, measure, 'sale.report');

test('sales analysis follows an order from quotation through down payment, invoice and cancellation', () => {
  const seeded = seed();
  const pack = dozen(seeded);
  assert.ok(pack, 'the seed has a Dozen unit');
  const p = product(seeded);
  const so = order(p.db, [
    { display_type: 'line_section', name: 'Section' },
    { product_id: p.id, uom_id: pack.id, qty: 1, price_unit: 120, discount: 10, tax: 14 },
    { product_id: p.id, uom_id: 1, qty: 3, price_unit: 20, tax: 0 },
  ]);
  let db = so.db;

  let [boxes, units] = rows(db, so.id);
  assert.equal(rows(db, so.id).length, 2, 'sections are not rows');
  assert.equal(boxes.state, 'draft');
  assert.deepEqual([boxes.product_uom_qty, boxes.qty_to_deliver, boxes.qty_to_invoice], [12, 12, 0], 'quantities are in the product unit');
  close(boxes.price_subtotal, 108);
  close(boxes.price_total, 123.12);
  close(boxes.discount_amount, 12);
  assert.deepEqual([boxes.weight, boxes.volume, boxes.categ_id, boxes.line_invoice_status], [24, 6, 1, 'no']);
  assert.equal(boxes.country_id, read(db, 'res.partner', 7).country_id ?? null);
  assert.deepEqual([total([boxes, units], 'nbr'), total([boxes, units], 'nbr_orders')], [2, 1]);
  // Average price per product unit, weighted by quantity: (120 + 3 * 20) / (12 + 3).
  close(total([boxes, units], 'price_unit'), 12);
  assert.equal(applyFilters('sale.report', rows(db, so.id), ['sales'], db).length, 0);
  assert.equal(applyFilters('sale.report', rows(db, so.id), ['quotations', 'date_last_year'], db).length, 2);

  db = run(db, 'sale.order', so.id, 'Confirm');
  [boxes, units] = rows(db, so.id);
  assert.equal(applyFilters('sale.report', rows(db, so.id), models['sale.report'].defaultFilters, db).length, 2);
  assert.equal(boxes.date, read(db, 'sale.order', so.id).date_confirmed);
  assert.deepEqual([boxes.qty_to_invoice, boxes.line_invoice_status, boxes.invoice_status], [12, 'to_invoice', 'to_invoice']);
  close(total([boxes, units], 'untaxed_amount_to_invoice'), 168);

  // A posted down payment counts as invoiced on its own row and comes off what is left to invoice.
  const account = db.records['account.account'].find((a) => a.account_type === 'liability_current' && (a.company_id ?? 1) === 1);
  db = write(db, 'res.company', 1, { down_payment_account_id: account.id });
  db = run(db, 'sale.order', so.id, 'Create Invoice', { method: 'percentage', amount: 50 });
  close(total(rows(db, so.id), 'untaxed_amount_invoiced'), 0, 'draft invoices are not counted');
  db = post(db, so.id);
  let list = rows(db, so.id);
  assert.equal(list.length, 3);
  assert.equal(list[2].product_id, null);
  close(total(list, 'untaxed_amount_invoiced'), 84);
  close(total(list, 'untaxed_amount_to_invoice'), 84);
  close(total(list, 'price_subtotal'), 168, 'the down payment adds no sales');

  db = run(db, 'sale.order', so.id, 'Create Invoice', { method: 'regular' });
  db = post(db, so.id);
  list = rows(db, so.id);
  assert.equal(list.length, 2, 'the deducted down payment row goes away');
  assert.deepEqual(list.map((r) => [r.qty_invoiced, r.qty_to_invoice, r.line_invoice_status]), [[12, 0, 'invoiced'], [3, 0, 'invoiced']]);
  close(total(list, 'untaxed_amount_invoiced'), 168);
  close(total(list, 'untaxed_amount_to_invoice'), 0);

  // Cancelled orders leave every Sales Reporting menu.
  const cancelled = write(db, 'sale.order', so.id, { state: 'cancel' });
  for (const key of ['report', 'report-salespersons', 'report-products', 'report-customers']) {
    const leaf = findLeaf(apps.find((a) => a.id === 'sales'), key);
    assert.equal(leaf.model, 'sale.report');
    assert.equal(rows(cancelled, so.id).filter((r) => leaf.domain(r, cancelled)).length, 0);
  }
  assert.deepEqual(['report-salespersons', 'report-products', 'report-customers'].map((key) => findLeaf(apps.find((a) => a.id === 'sales'), key).groupBy), [['user'], ['product_id'], ['partner_id']]);
});

test('amounts are converted to the company currency, per company, and unavailable rather than wrong', () => {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'XTS', symbol: 'X', rounding: 0.01, active: true, rate_ids: [{ date: addDays(today(), -30), rate: 2, company_id: null }] });
  const p = product(eur.db);
  const so = order(p.db, [{ product_id: p.id, qty: 2, price_unit: 100, tax: 0 }], { currency_id: eur.id });
  db = so.db;
  let [row] = rows(db, so.id);
  const rate = rateAt(db, eur.id, today(), 1);
  close(row.price_subtotal, 200 / rate);
  close(row.price_unit, 100 / rate);
  assert.equal(row.currency_id, read(db, 'res.company', 1).currency_id);

  const unrated = write(db, 'res.currency', eur.id, { rate_ids: [] });
  [row] = rows(unrated, so.id);
  assert.deepEqual([row.price_subtotal, row.price_total, row.price_unit], [null, null, null]);
  assert.equal(total([row], 'price_total'), null);

  // Another company's orders are not listed for a user of company 1 only.
  const branch = create(db, 'res.company', { name: 'Analysis branch', currency_id: eur.id });
  const other = create(branch.db, 'sale.order', { partner_id: 7, company_id: branch.id, order_line: [{ product_id: p.id, qty: 1, price_unit: 5, tax: 0 }] });
  const one = setCompanies(other.db, { current: 1, allowed: [1] });
  const listed = viewRecords(one, 'sale.report').map((r) => r.order_id);
  assert.ok(listed.includes(so.id));
  assert.ok(!listed.includes(other.id));
});

test('a user without the invoices sees no invoiced amounts, and the report cannot be written', () => {
  const p = product(seed());
  const so = order(p.db, [{ product_id: p.id, qty: 2, price_unit: 100, tax: 0 }]);
  const db = run(so.db, 'sale.order', so.id, 'Confirm');
  assert.ok(modelsForApps(['sales']).has('sale.report'));
  assert.ok(!modelsForApps(['sales']).has('account.move'));
  const { 'account.move': _moves, ...records } = db.records;
  const [row] = rows({ ...db, records }, so.id);
  assert.equal(row.price_subtotal, 200);
  assert.deepEqual([row.untaxed_amount_invoiced, row.untaxed_amount_to_invoice], [null, null]);

  assert.throws(() => create(db, 'sale.report', { order_id: so.id }), /read-only/);
  const forged = { ...db, records: { ...db.records, 'sale.report': [{ id: 1, order_id: so.id, price_total: 1 }] } };
  let replayed = db;
  try { replayed = applyDiff(db, diffDb(db, forged)); } catch { /* refused */ }
  assert.equal(rows(replayed, so.id)[0].price_total, 200, 'a forged report row changes nothing');
});

test('older invoices without line links fill the order lines in order, at the rate typed on the invoice', () => {
  const eur = create(seed(), 'res.currency', { name: 'XTS', symbol: 'X', rounding: 0.01, active: true, rate_ids: [{ date: addDays(today(), -30), rate: 2, company_id: null }] });
  const p = product(eur.db);
  const so = order(p.db, [{ product_id: p.id, qty: 2, price_unit: 100, tax: 0 }, { product_id: p.id, qty: 3, price_unit: 100, tax: 0 }]);
  const db = run(so.db, 'sale.order', so.id, 'Confirm');
  const old = { id: 9001, name: 'INV/OLD', sale_id: so.id, state: 'posted', move_type: 'out_invoice', company_id: 1, partner_id: 7, invoice_date: today(), date: today() };
  const withMove = (vals) => ({ ...db, records: { ...db.records, 'account.move': [...db.records['account.move'], { ...old, ...vals }] } });
  const billed = rows(withMove({ invoice_line_ids: [{ product_id: p.id, qty: 4, price_unit: 100, tax: 0 }] }), so.id);
  assert.deepEqual(billed.map((r) => r.untaxed_amount_invoiced), [200, 200]);
  const foreign = rows(withMove({ currency_id: eur.id, invoice_currency_rate: 4, invoice_line_ids: [{ product_id: p.id, qty: 4, price_unit: 400, tax: 0 }] }), so.id);
  assert.deepEqual(foreign.map((r) => r.untaxed_amount_invoiced), [200, 200]);
});

test('a customer with two tags counts in the group of each', () => {
  const a = create(seed(), 'res.partner.category', { name: 'Alpha tag' });
  const b = create(a.db, 'res.partner.category', { name: 'Beta tag' });
  const customer = create(b.db, 'res.partner', { name: 'Two tags', tag_ids: [a.id, b.id] });
  const p = product(customer.db);
  const so = order(p.db, [{ product_id: p.id, qty: 1, price_unit: 100, tax: 0 }], { partner_id: customer.id });
  assert.deepEqual(groupRecords(so.db, 'sale.report', rows(so.db, so.id), 'partner_tag_ids').map((g) => [g.label, total(g.records, 'price_subtotal')]), [['Alpha tag', 100], ['Beta tag', 100]]);
});
