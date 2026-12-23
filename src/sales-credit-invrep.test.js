import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { payMove, postMove } from './models/accounting.js';
import { creditWarning, receivableOf } from './models/finance.js';
import { today } from './models/common.js';
import { seed } from './seed.js';

const report = (db, id) => models['account.invoice.report'].records(db).filter((r) => r.move_id === id);
const avg = (rows) => aggregate(rows, 'price_average', 'account.invoice.report');

test('Invoice Analysis counts quantity, cost and margin in the product unit and weights the average price by it', () => {
  const base = seed();
  const units = search(base, 'uom.uom');
  const unit = units.find((u) => u.name === 'Units').id;
  const dozen = units.find((u) => u.name === 'Dozens').id;
  const product = create(base, 'product', { name: 'Egg', uom_id: unit, list_price: 2, cost: 1 });
  const partner = search(product.db, 'res.partner')[0];
  const line = (qty, uom_id, price_unit) => ({ product_id: product.id, qty, uom_id, price_unit, tax: 0 });
  const invoice = create(product.db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: today(), invoice_line_ids: [line(1, dozen, 24), line(36, unit, 1)] });
  // Draft, then posted, then credited: one lifecycle.
  for (const db of [invoice.db, postMove(invoice.db, invoice.id)]) {
    const rows = report(db, invoice.id);
    assert.deepEqual(rows.map((r) => [r.quantity, r.product_uom_id, r.price_average, r.inventory_value, r.price_margin]), [[12, unit, 2, -12, 12], [36, unit, 1, -36, 0]]);
    assert.equal(avg(rows), 60 / 48); // not the plain mean 1.5
  }
  const refund = create(postMove(invoice.db, invoice.id), 'account.move', { move_type: 'out_refund', partner_id: partner.id, invoice_date: today(), invoice_line_ids: [line(1, dozen, 24)] });
  const [credit] = report(refund.db, refund.id);
  assert.deepEqual([credit.quantity, credit.price_average, credit.inventory_value, credit.price_margin], [-12, 2, 12, -12]);
  assert.equal(avg([...report(refund.db, invoice.id), credit]), 36 / 36);
});

test('Invoice Analysis keeps the line quantity when its unit cannot measure the product', () => {
  const base = seed();
  const units = search(base, 'uom.uom');
  const kg = units.find((u) => u.name === 'kg').id;
  const product = create(base, 'product', { name: 'Odd', uom_id: units.find((u) => u.name === 'Units').id, list_price: 5, cost: 2 });
  const invoice = create(product.db, 'account.move', { move_type: 'out_invoice', partner_id: search(product.db, 'res.partner')[0].id, invoice_date: today(), invoice_line_ids: [{ product_id: product.id, qty: 3, price_unit: 5, tax: 0 }] });
  const moves = invoice.db.records['account.move'].map((m) => (m.id === invoice.id ? { ...m, invoice_line_ids: [{ ...m.invoice_line_ids[0], uom_id: kg }] } : m));
  const [row] = report({ ...invoice.db, records: { ...invoice.db.records, 'account.move': moves } }, invoice.id);
  assert.deepEqual([row.quantity, row.product_uom_id], [3, kg]);
});

const run = (db, model, id, label, options) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), options).db;
const banner = (db, model, id) => models[model].form.warning(read(db, model, id), db);
const due = (text) => Number(/including this document\): \$([\d,.]+)/.exec(text)?.[1].replace(/,/g, ''));
const creditCustomer = () => {
  const base = write(seed(), 'res.company', 1, { account_use_credit_limit: true });
  return create(base, 'res.partner', { name: 'Limit customer', use_partner_credit_limit: true, credit_limit: 1 });
};
const order = (db, partnerId, price, vals = {}) => create(db, 'sale.order', { partner_id: partnerId, order_line: [{ product_id: 1, qty: 1, price_unit: price, tax: 0 }], ...vals });
const orderInvoices = (db, id) => search(db, 'account.move').filter((m) => m.sale_id === id);

test('the credit warning adds confirmed orders not yet invoiced, on draft and sent quotations only', () => {
  const partner = creditCustomer();
  const confirmed = order(partner.db, partner.id, 900);
  let db = run(confirmed.db, 'sale.order', confirmed.id, 'Confirm');
  const quote = order(db, partner.id, 500);
  db = quote.db;
  assert.equal(due(banner(db, 'sale.order', quote.id)), 1400);
  assert.equal(due(banner(write(db, 'sale.order', quote.id, { state: 'sent' }), 'sale.order', quote.id)), 1400);
  assert.equal(banner(db, 'sale.order', confirmed.id), '');
  // A cancelled order owes nothing; a foreign currency one counts in company currency.
  assert.equal(due(banner(run(db, 'sale.order', confirmed.id, 'Cancel'), 'sale.order', quote.id)), 500);
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const rated = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2020-01-01', rate: 2 }] });
  const foreign = order(rated, partner.id, 200, { currency_id: eur.id });
  assert.equal(due(banner(run(foreign.db, 'sale.order', foreign.id, 'Confirm'), 'sale.order', quote.id)), 1500);
});

test('an order and its down payment, final invoice, payment and credit note are each counted once', () => {
  const partner = creditCustomer();
  const sale = order(partner.db, partner.id, 100);
  let db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  const quote = order(db, partner.id, 10);
  db = quote.db;
  const owed = () => due(banner(db, 'sale.order', quote.id)) - 10;
  assert.equal(owed(), 100);
  db = run(db, 'sale.order', sale.id, 'Create Invoice', { method: 'fixed', amount: 40 });
  const [down] = orderInvoices(db, sale.id);
  assert.equal(due(banner(db, 'account.move', down.id)), 100); // draft: not 100 + 40
  db = postMove(db, down.id);
  assert.equal(owed(), 100);
  db = run(db, 'sale.order', sale.id, 'Create Invoice', { method: 'regular' });
  const final = orderInvoices(db, sale.id).find((m) => m.id !== down.id);
  assert.equal(due(banner(db, 'account.move', final.id)), 100);
  db = postMove(db, final.id);
  assert.equal(owed(), 100);
  db = payMove(db, down.id, 40, today());
  assert.equal(owed(), 60);
  const note = create(db, 'account.move', { move_type: 'out_refund', partner_id: partner.id, invoice_date: today(), invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 25, tax: 0 }] });
  db = postMove(note.db, note.id);
  assert.equal(receivableOf(db, partner.id), 35);
  assert.equal(owed(), 35);
});

test('a price lowered on the invoice of a fully billed order is not left as still to invoice', () => {
  const partner = creditCustomer();
  const sale = order(partner.db, partner.id, 100);
  let db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  db = run(db, 'sale.order', sale.id, 'Create Invoice', { method: 'regular' });
  const [invoice] = orderInvoices(db, sale.id);
  db = write(db, 'account.move', invoice.id, { invoice_line_ids: invoice.invoice_line_ids.map((l) => ({ ...l, price_unit: 80 })) });
  assert.equal(due(creditWarning(db, partner.id, 10)), 110); // still draft: the order stands
  db = postMove(db, invoice.id);
  assert.equal(due(creditWarning(db, partner.id, 10)), 90);
});

test('a partial invoice at another price leaves the rest at the order price', () => {
  const partner = creditCustomer();
  const sale = create(partner.db, 'sale.order', { partner_id: partner.id, date_order: today(), order_line: [{ product_id: 1, qty: 10, price_unit: 10, tax: 0 }] });
  let db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  db = run(db, 'sale.order', sale.id, 'Create Invoice', { method: 'regular' });
  const [invoice] = orderInvoices(db, sale.id);
  db = postMove(write(db, 'account.move', invoice.id, { invoice_line_ids: invoice.invoice_line_ids.map((l) => ({ ...l, qty: 4, price_unit: 5 })) }), invoice.id);
  // 20 owed on the invoice, and 6 of the 10 still to invoice at 10 each.
  assert.equal(due(creditWarning(db, partner.id, 10)), 90);
});

test('a manual credit entry matched with an invoice is counted once', () => {
  const partner = creditCustomer();
  let db = partner.db;
  const invoice = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: today(), invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  db = postMove(invoice.db, invoice.id);
  const account = (type) => search(db, 'account.account').find((a) => a.account_type === type).id;
  const entry = create(db, 'account.move', { move_type: 'entry', date: today(), line_ids: [{ account_id: account('asset_receivable'), partner_id: partner.id, name: 'x', debit: 0, credit: 40 }, { account_id: account('income'), name: 'x', debit: 40, credit: 0 }] });
  db = postMove(entry.db, entry.id);
  assert.equal(receivableOf(db, partner.id), 60);
});
