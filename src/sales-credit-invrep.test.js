import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, create, search } from './orm.js';
import { models } from './models/index.js';
import { postMove } from './models/accounting.js';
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
