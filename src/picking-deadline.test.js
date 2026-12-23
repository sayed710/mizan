import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse } from './models/warehouse.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const press = (db, model, id, label, answers, opts) => button(model, label).run(db, read(db, model, id), answers, opts);
const run = (db, model, id, label, answers, opts) => press(db, model, id, label, answers, opts).db;
const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false, author: 'Clerk' });
const goods = (db) => search(db, 'product').find((p) => p.type === 'goods' && Number(p.qty_available) >= 5);

test('Sale delivery deadline follows commitment_date and moves only on open deliveries when updated', () => {
  let db = ensureMainWarehouse(seed());
  const prod = goods(db);
  const d1 = addDays(today(), 10);
  const d2 = addDays(today(), 15);

  const so = create(db, 'sale.order', {
    partner_id: 1, commitment_date: d1,
    order_line: [{ product_id: prod.id, qty: 4, price_unit: 50, tax: 0 }],
  });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  assert.equal(del.date_deadline, d1);
  assert.equal(del.scheduled_date, d1);

  // Split so we have one open and one done delivery
  db = write(db, 'stock.picking', del.id, { move_ids: del.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = run(db, 'stock.picking', del.id, 'Split');
  const openCopy = search(db, 'stock.picking').find((p) => p.backorder_id === del.id);
  assert.equal(openCopy.date_deadline, d1);
  db = run(db, 'stock.picking', del.id, 'Validate');

  // Change commitment_date on confirmed order: open delivery moves deadline, scheduled_date stays; done keeps old deadline
  const beforeSync = db;
  db = write(db, 'sale.order', so.id, { commitment_date: d2 });
  assert.equal(read(db, 'stock.picking', openCopy.id).date_deadline, d2);
  assert.equal(read(db, 'stock.picking', openCopy.id).scheduled_date, d1);
  assert.equal(read(db, 'stock.picking', del.id).date_deadline, d1);

  // Sync replay (client diff) succeeds
  const synced = sync(beforeSync, db);
  assert.equal(read(synced, 'stock.picking', openCopy.id).date_deadline, d2);

  // Server replay when order alone is sent in diff produces the same deadline
  const orderOnly = applyDiff(beforeSync, { upserts: { 'sale.order': [{ ...read(beforeSync, 'sale.order', so.id), commitment_date: d2 }] } }, { isAdmin: false, author: 'Clerk' });
  assert.equal(read(orderOnly, 'stock.picking', openCopy.id).date_deadline, d2);
  assert.equal(read(orderOnly, 'stock.picking', openCopy.id).scheduled_date, d1);
  assert.equal(read(orderOnly, 'stock.picking', del.id).date_deadline, d1);

  // Sale order without commitment_date -> due on the expected date (today without a lead time)
  const noDate = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 1, price_unit: 50, tax: 0 }] });
  const noDateDb = run(noDate.db, 'sale.order', noDate.id, 'Confirm');
  assert.equal(search(noDateDb, 'stock.picking').find((p) => p.sale_id === noDate.id).date_deadline, today());
});

test('Purchase receipt deadline follows policy (earliest for ASAP, latest for all at once) and planned date changes', () => {
  let db = ensureMainWarehouse(seed());
  const prods = search(db, 'product').filter((p) => p.type === 'goods');
  const dEarly = addDays(today(), 5);
  const dLate = addDays(today(), 12);
  const dMoved = addDays(today(), 20);

  // Policy: As soon as possible (direct) -> earliest
  const po1 = create(db, 'purchase.order', {
    partner_id: 2,
    order_line: [
      { product_id: prods[0].id, qty: 2, price_unit: 10, tax: 0, date_planned: dEarly },
      { product_id: prods[1].id, qty: 2, price_unit: 10, tax: 0, date_planned: dLate },
    ],
  });
  db = run(po1.db, 'purchase.order', po1.id, 'Confirm Order');
  const rec1 = search(db, 'stock.picking').find((p) => p.purchase_id === po1.id);
  assert.equal(rec1.date_deadline, dEarly);

  // Changing planned date moves deadline on open receipts (direct and via sync)
  const beforeSync = db;
  db = write(db, 'purchase.order', po1.id, { date_planned: dMoved });
  assert.equal(read(db, 'stock.picking', rec1.id).date_deadline, dMoved);
  const poOnlySync = applyDiff(beforeSync, { upserts: { 'purchase.order': [{ ...read(beforeSync, 'purchase.order', po1.id), date_planned: dMoved }] } }, { isAdmin: false, author: 'Clerk' });
  assert.equal(read(poOnlySync, 'stock.picking', rec1.id).date_deadline, dMoved);

  // Policy: When all products are ready (one) -> latest
  db = write(db, 'res.company', 1, { picking_policy: 'one' });
  const po2 = create(db, 'purchase.order', {
    partner_id: 2,
    order_line: [
      { product_id: prods[0].id, qty: 2, price_unit: 10, tax: 0, date_planned: dEarly },
      { product_id: prods[1].id, qty: 2, price_unit: 10, tax: 0, date_planned: dLate },
    ],
  });
  db = run(po2.db, 'purchase.order', po2.id, 'Confirm Order');
  const rec2 = search(db, 'stock.picking').find((p) => p.purchase_id === po2.id);
  assert.equal(rec2.move_type, 'one');
  assert.equal(rec2.date_deadline, dLate);
});

test('Backorders keep deadline; hand-made, returns, and exchanges have none; Is Late computed, pill, and filter', () => {
  let db = ensureMainWarehouse(seed());
  const prod = goods(db);
  const d25 = addDays(today(), 5);
  const d28 = addDays(today(), 8);

  // Hand-made transfer has no deadline
  const hand = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: prod.id, qty: 1 }] });
  assert.equal(read(hand.db, 'stock.picking', hand.id).date_deadline ?? null, null);

  // Sale delivery with deadline d25
  const so = create(hand.db, 'sale.order', { partner_id: 1, commitment_date: d25, order_line: [{ product_id: prod.id, qty: 4, price_unit: 10, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  assert.equal(read(db, 'stock.picking', del.id).is_late, false); // equal -> not late

  // Move scheduled_date after deadline -> Is Late
  db = write(db, 'stock.picking', del.id, { scheduled_date: d28, move_ids: del.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  const lateDel = read(db, 'stock.picking', del.id);
  assert.equal(lateDel.is_late, true);
  // Not stored on raw record
  assert.equal('is_late' in db.records['stock.picking'].find((x) => x.id === del.id), false);

  // Filter 'Is Late' beside existing 'Late' filter
  const filters = models['stock.picking'].filters.flat();
  const lateFilter = filters.find((f) => f.label === 'Late');
  const isLateFilter = filters.find((f) => f.label === 'Is Late');
  assert.ok(lateFilter && isLateFilter);
  assert.equal(lateFilter.fn(lateDel), false); // d28 is in the future, not < today()
  assert.equal(isLateFilter.fn(lateDel), true);

  // Validate partial -> backorder keeps deadline
  db = run(db, 'stock.picking', del.id, 'Validate', undefined, { backorder: true });
  const bo = search(db, 'stock.picking').find((p) => p.backorder_id === del.id);
  assert.equal(bo.date_deadline, d25);

  // Return and exchange have no deadline
  const retOut = press(db, 'stock.picking', del.id, 'Return');
  const retId = Number(retOut.go.split('/').at(-1));
  assert.equal(read(retOut.db, 'stock.picking', retId).date_deadline ?? null, null);
  db = run(retOut.db, 'stock.picking', retId, 'Return All');
  db = run(db, 'stock.picking', retId, 'Mark as Todo');
  const exOut = press(db, 'stock.picking', retId, 'Exchange');
  const exId = Number(exOut.go.split('/').at(-1));
  assert.equal(read(exOut.db, 'stock.picking', exId).date_deadline ?? null, null);

  // Form has Deadline + Is Late badge configuration
  const isLateField = models['stock.picking'].fields.is_late;
  assert.ok(isLateField.badge);
  assert.equal(typeof isLateField.compute, 'function');
});

test('a promised date moves deliveries only: an open dropship follows its purchase order', () => {
  let db = ensureMainWarehouse(seed());
  const vendor = search(db, 'res.partner').find((p) => p.id === 2);
  const prod = create(db, 'product', { name: 'Dropped', type: 'goods', route: 'dropship', vendor_id: vendor.id, cost: 5, list_price: 10, qty_available: 0 });
  const so = create(prod.db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 2, price_unit: 10, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const po = search(db, 'purchase.order').at(-1);
  if (po.state !== 'purchase') db = run(db, 'purchase.order', po.id, 'Confirm Order');
  const drop = search(db, 'stock.picking').find((p) => p.picking_type === 'dropship' && p.sale_id === so.id);
  db = write(db, 'sale.order', so.id, { commitment_date: addDays(today(), 30) });
  assert.equal(read(db, 'stock.picking', drop.id).date_deadline ?? null, drop.date_deadline ?? null);
});

test('clearing the planned date of an order gives its receipt the date of the lines again', () => {
  const db0 = ensureMainWarehouse(seed());
  const line = addDays(today(), 5);
  const po = create(db0, 'purchase.order', { partner_id: 2, order_line: [{ product_id: goods(db0).id, qty: 2, price_unit: 10, tax: 0, date_planned: line }] });
  let db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const rec = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  db = write(db, 'purchase.order', po.id, { date_planned: addDays(today(), 20) });
  const before = db;
  db = write(db, 'purchase.order', po.id, { date_planned: null });
  assert.equal(read(db, 'stock.picking', rec.id).date_deadline, line);
  assert.equal(read(sync(before, db), 'stock.picking', rec.id).date_deadline, line);
});
