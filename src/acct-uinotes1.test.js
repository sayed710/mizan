import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create } from './orm.js';
import { seed } from './seed.js';

test('an invoice created from a sale order labels its lines with the product', async () => {
  const { models } = await import('./models/index.js');
  const { read, search } = await import('./orm.js');
  let db = seed();
  const product = search(db, 'product').find((p) => p.type === 'service' && p.sale_ok !== false) ?? search(db, 'product')[0];
  const order = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 1, price_unit: 50, tax: 0 }] });
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(order.db, read(order.db, 'sale.order', order.id)).db;
  const invoiced = models['sale.order'].form.buttons.find((b) => b.label === 'Create Invoice').run(db, read(db, 'sale.order', order.id));
  const move = search(invoiced.db, 'account.move').find((m) => m.invoice_origin === read(db, 'sale.order', order.id).name);
  assert.equal(move.invoice_line_ids[0].name, product.name);
});

test('the asset board shows its entry without an input but keeps it an ordinary field', async () => {
  const { models } = await import('./models/index.js');
  const board = models['account.asset'].fields.depreciation_ids.fields;
  assert.equal(board.move_id.displayOnly, true);
  assert.equal(board.move_id.readonly, undefined);
});
