import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search } from './orm.js';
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
