import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { today } from './models/common.js';
import { openReturnPicking, returnAllLines } from './models/picking-corrections.js';

const run = (db, model, id, label, answers) => {
  const record = read(db, model, id);
  return models[model].form.buttons.find((b) => b.label === label && (b.when?.(record, db) ?? true)).run(db, record, answers).db;
};
const value = (db, id, field) => models['sale.order'].fields[field].compute(read(db, 'sale.order', id), db);
const pickingsOf = (db, id) => search(db, 'stock.picking').filter((p) => p.sale_id === id);
const order = (db, vals = {}) => create(db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 4, price_unit: 100, tax: 0 }], ...vals });

test('delivery status and effective date follow the deliveries (Odoo sale_stock)', () => {
  const made = order(seed());
  const { id } = made;
  assert.equal(value(made.db, id, 'delivery_status'), null);

  let db = run(made.db, 'sale.order', id, 'Confirm');
  assert.equal(value(db, id, 'delivery_status'), 'pending');
  assert.equal(value(db, id, 'effective_date'), null);

  const delivery = pickingsOf(db, id)[0];
  db = write(db, 'stock.picking', delivery.id, { move_ids: delivery.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', delivery.id), {}, { backorder: true }).db;
  assert.equal(value(db, id, 'delivery_status'), 'partial');
  assert.equal(value(db, id, 'effective_date'), today());

  const backorder = pickingsOf(db, id).find((p) => p.state !== 'done');
  db = run(db, 'stock.picking', backorder.id, 'Validate');
  assert.equal(value(db, id, 'delivery_status'), 'full');

  // Returns take the delivered quantity back: partial while something stays with the customer, then started.
  const goBack = (from, pickingId) => {
    const ret = openReturnPicking(from, read(from, 'stock.picking', pickingId));
    const filled = returnAllLines(ret.db, read(ret.db, 'stock.picking', ret.id));
    return run(run(filled, 'stock.picking', ret.id, 'Mark as Todo'), 'stock.picking', ret.id, 'Validate');
  };
  db = goBack(db, backorder.id);
  assert.equal(value(db, id, 'delivery_status'), 'partial');
  db = goBack(db, delivery.id);
  assert.equal(value(db, id, 'delivery_status'), 'started');
  assert.equal(value(db, id, 'effective_date'), today());
});

test('a short delivery closed without backorder stays Partially Delivered, as measured on Odoo', () => {
  const made = order(seed());
  let db = run(made.db, 'sale.order', made.id, 'Confirm');
  const delivery = pickingsOf(db, made.id)[0];
  db = write(db, 'stock.picking', delivery.id, { move_ids: delivery.move_ids.map((m) => ({ ...m, quantity: 3 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', delivery.id), {}, { backorder: false }).db;
  assert.deepEqual(pickingsOf(db, made.id).map((p) => p.state), ['done']);
  assert.equal(value(db, made.id, 'delivery_status'), 'partial');
});

test('a cancelled order with nothing delivered reads Cancelled', () => {
  const made = order(seed());
  let db = run(made.db, 'sale.order', made.id, 'Confirm');
  db = run(db, 'sale.order', made.id, 'Cancel');
  assert.equal(value(db, made.id, 'delivery_status'), 'cancel');
});
