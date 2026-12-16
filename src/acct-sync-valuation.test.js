import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { confirmBatch, validateBatch } from './models/batch.js';
import { addDays, today } from './models/common.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';

const CLERK = { isAdmin: false, author: 'Clerk' };
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const sync = (base, next) => applyDiff(base, diffDb(base, next), CLERK);
const newLayers = (base, next) => search(next, 'stock.valuation.layer').filter((l) => !read(base, 'stock.valuation.layer', l.id));

/** Multiply a picking's valuation layer and entry amounts on the client side, bypassing the ORM like a modified client. */
function tamper(db, layer, factor) {
  const times = (v) => (v ? v * factor : v);
  const patch = (records, model, id, f) => ({ ...records, [model]: records[model].map((x) => (x.id === id ? f(x) : x)) });
  let records = patch(db.records, 'stock.valuation.layer', layer.id, (x) => ({ ...x, value: x.value * factor }));
  records = patch(records, 'account.move', layer.move_id, (m) => ({ ...m, line_ids: m.line_ids.map((l) => ({ ...l, debit: times(l.debit), credit: times(l.credit), balance: times(l.balance) })) }));
  return { ...db, records };
}

function receipt(db, qty, extra = {}) {
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: 1, qty }], ...extra });
  return { db: r.db, id: r.id };
}

test('sync accepts a receipt and a delivery whose valuation the server recomputes identically', () => {
  let { db, id } = receipt(seed(), 2);
  let next = run(db, 'stock.picking', id, 'Validate');
  assert.equal(newLayers(db, next).length, 1);
  db = sync(db, next);
  assert.equal(read(db, 'stock.picking', id).state, 'done');
  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: 1, qty: 3 }] });
  const withDelivery = sync(db, out.db);
  next = run(withDelivery, 'stock.picking', out.id, 'Validate');
  db = sync(withDelivery, next);
  assert.equal(read(db, 'stock.picking', out.id).state, 'done');
});

test('sync rejects a receipt whose valuation entry was inflated by the client', () => {
  const { db, id } = receipt(seed(), 2);
  const next = run(db, 'stock.picking', id, 'Validate');
  const layer = newLayers(db, next)[0];
  assert.throws(() => sync(db, tamper(next, layer, 10)), /Stock valuation of transfer .* does not match the server computation/);
});

test('sync rejects a delivery whose cost of goods was understated by the client', () => {
  const db = seed();
  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: 1, qty: 2 }] });
  const next = run(out.db, 'stock.picking', out.id, 'Validate');
  const layer = newLayers(out.db, next)[0];
  assert.ok(layer?.move_id, 'the delivery posts a valuation entry');
  assert.throws(() => sync(out.db, tamper(next, layer, 0.5)), /does not match the server computation/);
});

test('sync accepts a partial receipt that leaves a backorder', () => {
  const { db, id } = receipt(seed(), 5);
  const picking = read(db, 'stock.picking', id);
  const partial = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => (p.id === id ? { ...p, move_ids: picking.move_ids.map((l) => ({ ...l, quantity: 2 })) } : p)) } };
  const synced = sync(db, partial);
  const next = run(synced, 'stock.picking', id, 'Validate');
  const after = sync(synced, next);
  assert.equal(read(after, 'stock.picking', id).state, 'done');
  assert.ok(search(after, 'stock.picking').some((p) => p.backorder_id === id), 'backorder synced');
});

test('sync accepts a purchase receipt of a standard-cost product', () => {
  let db = seed();
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: 1, qty: 3, price_unit: 99, tax: 0 }] });
  db = sync(db, po.db);
  const confirmed = run(db, 'purchase.order', po.id, 'Confirm Order');
  db = sync(db, confirmed);
  const pick = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  const next = run(db, 'stock.picking', pick.id, 'Validate');
  assert.equal(newLayers(db, next)[0].value, 360, 'standard cost 120 x 3');
  db = sync(db, next);
  assert.equal(read(db, 'stock.picking', pick.id).state, 'done');
});

const patchRecord = (db, model, id, f) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((x) => (x.id === id ? f(x) : x)) } });

test('sync rejects a receipt whose remaining stock balance was changed by the client', () => {
  const { db, id } = receipt(seed(), 2);
  const next = run(db, 'stock.picking', id, 'Validate');
  const layer = newLayers(db, next).find((l) => l.picking_id === id);
  assert.throws(() => sync(db, patchRecord(next, 'stock.valuation.layer', layer.id, (l) => ({ ...l, remaining_value: l.remaining_value * 3 }))), /does not match the server computation/);
});

test('sync rejects a delivery that left the consumed layer untouched', () => {
  let { db, id } = receipt(seed(), 2);
  db = sync(db, run(db, 'stock.picking', id, 'Validate'));
  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: 1, qty: 1 }] });
  db = sync(db, out.db);
  const next = run(db, 'stock.picking', out.id, 'Validate');
  const consumed = search(db, 'stock.valuation.layer').find((l) => read(next, 'stock.valuation.layer', l.id).remaining_qty !== l.remaining_qty);
  assert.ok(consumed, 'the delivery consumes an existing layer');
  assert.throws(() => sync(db, patchRecord(next, 'stock.valuation.layer', consumed.id, () => consumed)), /does not match the server computation/);
});

test('sync rejects a transfer whose valuation entry was left in draft', () => {
  const { db, id } = receipt(seed(), 2);
  const next = run(db, 'stock.picking', id, 'Validate');
  const layer = newLayers(db, next).find((l) => l.picking_id === id);
  assert.throws(() => sync(db, patchRecord(next, 'account.move', layer.move_id, (m) => ({ ...m, state: 'draft' }))), /does not match the server computation/);
});

test('sync checks the opening stock a first receipt values', () => {
  const unvalued = create(seed(), 'product', { name: 'Unvalued Stock', type: 'goods', cost: 10, qty_available: 5 });
  const made = create(unvalued.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: unvalued.id, qty: 2 }] });
  const { db, id } = { db: made.db, id: made.id };
  const next = run(db, 'stock.picking', id, 'Validate');
  const opening = newLayers(db, next).find((l) => l.opening);
  assert.ok(opening, 'the first receipt opens the existing stock');
  assert.throws(() => sync(db, patchRecord(next, 'stock.valuation.layer', opening.id, (l) => ({ ...l, value: l.value * 2, remaining_value: l.remaining_value * 2 }))), /does not match the server computation/);
});

test('sync replays a batch in its line order, not by transfer id', () => {
  let db = seed();
  const product = read(db, 'product', 1);
  db = write(db, 'product', 1, { cost_method: 'fifo' });
  let { db: received, id } = receipt(db, 2);
  db = sync(db, received);
  db = sync(db, run(db, 'stock.picking', id, 'Validate'));
  // A purchase at three times the cost leaves two differently priced layers.
  const order = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: 1, qty: 4, price_unit: Number(product.cost) * 3, tax: 0 }] });
  db = sync(db, order.db);
  db = sync(db, run(db, 'purchase.order', order.id, 'Confirm Order'));
  id = search(db, 'stock.picking').find((p) => p.purchase_id === order.id).id;
  db = sync(db, run(db, 'stock.picking', id, 'Validate'));
  // The second delivery in line order takes every cheaper unit, leaving the dearer receipt to the first one by id.
  const first = search(db, 'stock.valuation.layer').filter((l) => l.product_id === 1 && l.remaining_qty > 0 && l.picking_id !== id)
    .reduce((sum, l) => sum + l.remaining_qty, 0);
  const a = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: 1, qty: 1 }] });
  const b = create(a.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: 1, qty: first }] });
  const batch = create(b.db, 'stock.picking.batch', { state: 'draft', picking_lines: [{ picking_id: b.id }, { picking_id: a.id }] });
  db = sync(db, batch.db);
  db = sync(db, confirmBatch(db, read(db, 'stock.picking.batch', batch.id)));
  const next = validateBatch(db, read(db, 'stock.picking.batch', batch.id));
  const valueOf = (pid) => newLayers(db, next).find((l) => l.picking_id === pid).value;
  assert.notEqual(valueOf(a.id) / 1, valueOf(b.id) / first, 'the two deliveries consume differently priced layers');
  db = sync(db, next);
  assert.equal(read(db, 'stock.picking.batch', batch.id).state, 'done');
});

test('sync values a transfer on the date the client validated it', () => {
  const { db, id } = receipt(seed(), 2);
  const yesterday = addDays(today(), -1);
  const validate = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  const next = validate.run(db, read(db, 'stock.picking', id), undefined, { date: yesterday }).db;
  assert.equal(newLayers(db, next).find((l) => l.picking_id === id).date, yesterday);
  assert.equal(read(sync(db, next), 'stock.picking', id).state, 'done');
  const stale = validate.run(db, read(db, 'stock.picking', id), undefined, { date: addDays(today(), -5) }).db;
  assert.throws(() => sync(db, stale), /does not match the server computation/);
});

test('sync accepts a transfer whose pending quality check the same change passed', () => {
  let db = seed();
  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: 1, qty: 1 }] });
  const check = create(out.db, 'quality.check', { picking_id: out.id, product_id: 1, result: 'none' });
  db = sync(db, check.db);
  const passed = write(db, 'quality.check', check.id, { result: 'pass' });
  const next = run(passed, 'stock.picking', out.id, 'Validate');
  assert.equal(read(sync(db, next), 'stock.picking', out.id).state, 'done');
  assert.throws(() => run(db, 'stock.picking', out.id, 'Validate'), /quality check/);
});

test('sync rejects a transfer the client created already done with its own valuation', () => {
  const db = seed();
  const { db: made, id } = receipt(db, 2);
  const next = run(made, 'stock.picking', id, 'Validate');
  const layer = newLayers(db, next).find((l) => l.picking_id === id);
  assert.equal(read(sync(db, next), 'stock.picking', id).state, 'done', 'an honest create-and-validate passes');
  assert.throws(() => sync(db, tamper(next, layer, 10)), /does not match the server computation/);
});
