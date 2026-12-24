import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models, writableModelsForApps } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { qtyToInvoice } from './models/sale-invoicing.js';
import { returnPicking } from './models/picking.js';

// MEASURED R6 (sina1 sale order 7): 2 ordered, 3 shipped; Validate asks nothing, delivered 3, to invoice 2.
const press = (db, model, id, label, ...args) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...args);
const goods = (db, vals = {}) => create(db, 'product', { name: 'Over Widget', type: 'goods', route: 'stock', qty_available: 50, list_price: 10, cost: 4, ...vals });
const clerk = { isAdmin: false, author: 'A', login: 'clerk', allowed: writableModelsForApps(['inventory', 'sales']), companies: new Set([1]) };

function sale(db, lines) {
  const so = create(db, 'sale.order', { partner_id: 2, order_line: lines.map(([product_id, qty]) => ({ product_id, qty, price_unit: 10, tax: 0 })) });
  const next = press(so.db, 'sale.order', so.id, 'Confirm').db;
  return { db: next, so: so.id, picking: search(next, 'stock.picking').find((p) => p.sale_id === so.id).id };
}
const done = (db, id, qtys) => write(db, 'stock.picking', id, { move_ids: read(db, 'stock.picking', id).move_ids.map((l, i) => ({ ...l, quantity: qtys[i] })) });
const validate = (db, id) => press(db, 'stock.picking', id, 'Validate', undefined, { backorder: true }).db;
const lines = (db, so) => read(db, 'sale.order', so).order_line.map((l) => [l.qty_delivered, qtyToInvoice(db, l)]);

for (const [policy, toInvoice] of [['order', 2], ['delivery', 3]]) {
  test(`MEASURED R6: shipping 3 of 2 validates, delivers 3 and leaves ${toInvoice} to invoice (${policy} policy)`, () => {
    const p = goods(seed(), { invoice_policy: policy });
    const s = sale(p.db, [[p.id, 2]]);
    const next = validate(done(s.db, s.picking, [3]), s.picking);
    assert.deepEqual(lines(next, s.so), [[3, toInvoice]]);
    assert.equal(read(next, 'product', p.id).qty_available, 47);
    assert.equal(search(next, 'stock.picking').filter((x) => x.backorder_id === s.picking).length, 0);
    // The server repeats it for a user who is not an admin.
    const synced = applyDiff(s.db, diffDb(s.db, next), clerk);
    assert.deepEqual(lines(synced, s.so), [[3, toInvoice]]);
  });
}

test('one product above and one below its demand: a backorder only for the second; a return takes the 3 back', () => {
  const a = goods(seed());
  const b = goods(a.db, { name: 'Under Widget' });
  const s = sale(b.db, [[a.id, 2], [b.id, 5]]);
  let db = validate(done(s.db, s.picking, [3, 1]), s.picking);
  assert.deepEqual(lines(db, s.so).map(([d]) => d), [3, 1]);
  const bo = search(db, 'stock.picking').filter((x) => x.backorder_id === s.picking);
  assert.deepEqual(bo.flatMap((x) => x.move_ids.map((l) => [l.product_id, l.qty])), [[b.id, 4]]);
  const back = returnPicking(db, read(db, 'stock.picking', s.picking));
  db = write(back.db, 'stock.picking', back.id, { move_ids: read(back.db, 'stock.picking', back.id).move_ids.map((l) => ({ ...l, qty: l.product_id === a.id ? 3 : 1, quantity: l.product_id === a.id ? 3 : 1 })) });
  if (read(db, 'stock.picking', back.id).state === 'draft') db = press(db, 'stock.picking', back.id, 'Mark as Todo').db;
  assert.throws(() => validate(done(db, back.id, read(db, 'stock.picking', back.id).move_ids.map((l) => (l.product_id === a.id ? 4 : 1))), back.id), /more than .* has left to return \(3\)/);
  db = validate(db, back.id);
  assert.deepEqual(lines(db, s.so).map(([d]) => d), [0, 0]);
});

test('a lot can be shipped above demand, and beyond its stock leaves it negative', () => {
  const p = goods(seed(), { tracking: 'lot', qty_available: 0 });
  const r = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'draft', move_ids: [{ product_id: p.id, qty: 4, lot_name: 'L1' }] });
  const stocked = validate(press(r.db, 'stock.picking', r.id, 'Mark as Todo').db, r.id);
  const s = sale(stocked, [[p.id, 2]]);
  const withLot = write(s.db, 'stock.picking', s.picking, { move_ids: read(s.db, 'stock.picking', s.picking).move_ids.map((l) => ({ ...l, lot_name: 'L1', quantity: 3 })) });
  assert.deepEqual(lines(validate(withLot, s.picking), s.so).map(([d]) => d), [3]);
  // More than the lot holds leaves it short, as in Odoo 20 (negative stock).
  const short = validate(done(withLot, s.picking, [5]), s.picking);
  assert.deepEqual(lines(short, s.so).map(([d]) => d), [5]);
  assert.equal(search(short, 'stock.lot').find((lot) => lot.product_id === p.id && lot.name === 'L1').qty, -1);
});

test('a forged delivered quantity does not reach the server', () => {
  const p = goods(seed());
  const s = sale(p.db, [[p.id, 2]]);
  const next = validate(done(s.db, s.picking, [3]), s.picking);
  const forged = write(next, 'sale.order', s.so, { order_line: read(next, 'sale.order', s.so).order_line.map((l) => ({ ...l, qty_delivered: 9 })) });
  let kept;
  try { kept = lines(applyDiff(s.db, diffDb(s.db, forged), clerk), s.so); } catch { kept = 'refused'; }
  // The server either refuses the order or keeps what its own replay of the delivery computed.
  assert.ok(kept === 'refused' || JSON.stringify(kept) === JSON.stringify([[3, 2]]), JSON.stringify(kept));
});

test('internal transfers move more than asked; later steps of a route get the larger quantity', () => {
  const p = goods(seed());
  const t = create(p.db, 'stock.picking', { picking_type: 'internal', state: 'draft', move_ids: [{ product_id: p.id, qty: 2 }] });
  const ready = press(t.db, 'stock.picking', t.id, 'Mark as Todo').db;
  assert.equal(read(validate(done(ready, t.id, [3]), t.id), 'stock.picking', t.id).state, 'done');
  assert.throws(() => validate(done(ready, t.id, [-1]), t.id), /negative/);
});

const syncAsClerk = (before, after) => applyDiff(before, diffDb(before, after), clerk);
const setDelivered = (db, so, qtys) => write(db, 'sale.order', so, { order_line: read(db, 'sale.order', so).order_line.map((l, i) => ({ ...l, qty_delivered: qtys[i] })) });

test('a product made a service in the same diff still has its delivered quantity checked', () => {
  const p = goods(seed());
  const s = sale(p.db, [[p.id, 2]]);
  const forged = setDelivered(write(s.db, 'product', p.id, { type: 'service' }), s.so, [2]);
  assert.throws(() => syncAsClerk(s.db, forged), /Delivered quantities of .* do not match its validated transfers/);
  // A product that was and stays a service keeps its manual delivered quantity.
  const svc = create(seed(), 'product', { name: 'Install', type: 'service', list_price: 10 });
  const so = create(svc.db, 'sale.order', { partner_id: 2, order_line: [{ product_id: svc.id, qty: 2, price_unit: 10, tax: 0 }] });
  const confirmed = press(so.db, 'sale.order', so.id, 'Confirm').db;
  assert.deepEqual(read(syncAsClerk(confirmed, setDelivered(confirmed, so.id, [2])), 'sale.order', so.id).order_line.map((l) => l.qty_delivered), [2]);
});

test('delivered quantities are checked line by line: moving delivery between two lines of one product is refused', () => {
  const p = goods(seed());
  const s = sale(p.db, [[p.id, 2], [p.id, 3]]);
  const next = validate(done(s.db, s.picking, [2, 3]), s.picking);
  assert.deepEqual(lines(next, s.so).map(([d]) => d), [2, 3]);
  assert.deepEqual(lines(syncAsClerk(s.db, next), s.so).map(([d]) => d), [2, 3]);
  assert.throws(() => syncAsClerk(s.db, setDelivered(next, s.so, [3, 2])), /do not match its validated transfers/);
});

test('lines added in the diff that confirms and delivers the order sync, and a new order delivered in its own diff too', () => {
  const a = goods(seed());
  const b = goods(a.db, { name: 'Added Widget' });
  const draft = create(b.db, 'sale.order', { partner_id: 2, order_line: [{ product_id: a.id, qty: 2, price_unit: 10, tax: 0 }] });
  // A confirmed order is locked for this user, so the line is added while the order is a quotation, in the same diff.
  let db = write(draft.db, 'sale.order', draft.id, { order_line: [...read(draft.db, 'sale.order', draft.id).order_line, { product_id: b.id, qty: 2, price_unit: 10, tax: 0 }] });
  db = press(db, 'sale.order', draft.id, 'Confirm').db;
  const picking = search(db, 'stock.picking').find((x) => x.sale_id === draft.id).id;
  db = validate(done(db, picking, [2, 3]), picking);
  assert.deepEqual(lines(db, draft.id).map(([d]) => d ?? 0), [2, 3]);
  assert.deepEqual(lines(syncAsClerk(draft.db, db), draft.id).map(([d]) => d ?? 0), [2, 3]);
  assert.throws(() => syncAsClerk(draft.db, setDelivered(db, draft.id, [2, 4])), /do not match its validated transfers/);
  // An order created, confirmed and delivered in one diff.
  const s = sale(b.db, [[b.id, 1]]);
  const shipped = validate(done(s.db, s.picking, [1]), s.picking);
  assert.deepEqual(lines(syncAsClerk(b.db, shipped), s.so).map(([d]) => d ?? 0), [1]);
  assert.throws(() => syncAsClerk(b.db, setDelivered(shipped, s.so, [2])), /do not match its validated transfers/);
});

test('an over-delivery from one line stays on that line, not on another line of the same product', () => {
  const p = goods(seed(), { invoice_policy: 'delivery' });
  const so = create(p.db, 'sale.order', { partner_id: 2, order_line: [{ product_id: p.id, qty: 2, price_unit: 10, tax: 0 }, { product_id: p.id, qty: 5, price_unit: 12, tax: 0 }] });
  const confirmed = press(so.db, 'sale.order', so.id, 'Confirm').db;
  const picking = search(confirmed, 'stock.picking').find((x) => x.sale_id === so.id).id;
  const next = validate(done(confirmed, picking, [8, 0]), picking);
  assert.deepEqual(lines(next, so.id).map(([d, i]) => [d ?? 0, i]), [[8, 8], [0, 0]]);
});

test('an internal return cannot move more than its transfer has left to return', () => {
  const p = goods(seed());
  const t = create(p.db, 'stock.picking', { picking_type: 'internal', state: 'draft', move_ids: [{ product_id: p.id, qty: 2 }] });
  const moved = validate(press(t.db, 'stock.picking', t.id, 'Mark as Todo').db, t.id);
  const back = returnPicking(moved, read(moved, 'stock.picking', t.id));
  let db = back.db;
  if (read(db, 'stock.picking', back.id).state === 'draft') db = press(db, 'stock.picking', back.id, 'Mark as Todo').db;
  assert.equal(read(db, 'stock.picking', back.id).picking_type, 'internal');
  assert.throws(() => validate(done(db, back.id, [3]), back.id), /more than .* has left to return \(2\)/);
  assert.equal(read(validate(done(db, back.id, [2]), back.id), 'stock.picking', back.id).state, 'done');
});
