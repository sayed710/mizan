// Partial reservation and shipping policy, with the numbers measured on Odoo 20 (saas-20.1).
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { translate } from './i18n.js';
import { applyDiff, diffDb } from './sync.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { freeQty, quantReservationMap } from './models/picking.js';
import { confirmMo } from './models/more.js';
import { applyInventory } from './models/quant.js';

const press = (db, id, label, opts = {}) => {
  const button = models['stock.picking'].form.buttons.find((b) => b.label === label);
  assert.ok(!button.when || button.when(read(db, 'stock.picking', id), db), `${label} is shown`);
  return button.run(db, read(db, 'stock.picking', id), undefined, opts).db;
};
const shown = (db, id, label) => models['stock.picking'].form.buttons.find((b) => b.label === label).when(read(db, 'stock.picking', id), db);
const pick = (db, id) => read(db, 'stock.picking', id);
/** [state, what each line holds]: a ready transfer without held quantities holds its whole demand. */
const holds = (db, id) => { const p = pick(db, id); return [p.state, ...p.move_ids.map((l) => l.quantity ?? (p.state === 'ready' ? l.qty : 0))]; };

/** WH with `stock` of product A and none of B. */
function env(stock = 10) {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const a = create(db, 'product', { name: 'A', type: 'goods', qty_available: 0, cost: 10 });
  const b = create(a.db, 'product', { name: 'B', type: 'goods', qty_available: 0, cost: 10 });
  db = stock ? receive({ wh }, b.db, a.id, stock) : b.db;
  return { db, wh, a: a.id, b: b.id };
}
const transfer = (db, vals) => create(db, 'stock.picking', { state: 'draft', ...vals });
function receive(e, db, product_id, qty, line = {}) {
  const r = transfer(db, { picking_type_id: e.wh.in_type_id, state: 'ready', move_ids: [{ product_id, qty, ...line }] });
  return press(r.db, r.id, 'Validate');
}
function deliver(e, db, lines, vals = {}) {
  const r = transfer(db, { picking_type_id: e.wh.out_type_id, move_ids: lines.map(([product_id, qty]) => ({ product_id, qty })), ...vals });
  return { db: press(r.db, r.id, 'Mark as Todo'), id: r.id };
}
const count = (db, product_id, qty) => {
  const q = search(db, 'stock.quant').find((x) => x.product_id === product_id && x.quantity > 0);
  return applyInventory(write(db, 'stock.quant', q.id, { inventory_quantity: qty, inventory_quantity_set: true }), [q.id]);
};

test('deliveries take what is left, oldest first, and arrivals go to the ones still short', () => {
  const e = env(10);
  const p1 = deliver(e, e.db, [[e.a, 4]]);
  const p2 = deliver(e, p1.db, [[e.a, 8]]);
  const p3 = deliver(e, p2.db, [[e.a, 3]]);
  const p4 = deliver(e, p3.db, [[e.a, 1], [e.b, 2]]);
  let { db } = p4;
  assert.deepEqual([p1, p2, p3, p4].map((p) => holds(db, p.id)), [['ready', 4], ['ready', 6], ['waiting', 0], ['waiting', 0, 0]]);
  assert.equal(shown(db, p2.id, 'Check Availability'), true);
  assert.equal(shown(db, p1.id, 'Check Availability'), false);
  assert.equal(freeQty(db, e.a), 0);

  // Freed goods are only handed out on the next check; "When all products are ready" waits but keeps them.
  db = press(db, p1.id, 'Unreserve');
  const p5 = deliver(e, db, [[e.a, 3], [e.b, 2]], { move_type: 'one' });
  const p6 = deliver(e, p5.db, [[e.a, 2]], { move_type: 'one' });
  db = p6.db;
  assert.deepEqual([holds(db, p5.id), holds(db, p6.id)], [['waiting', 3, 0], ['waiting', 1]]);
  assert.equal(freeQty(db, e.a), 0);
  db = press(db, p5.id, 'Unreserve');
  assert.deepEqual(holds(db, p5.id), ['waiting', 0, 0]);

  // 2 more by a count: with the 3 just freed, 5 are free.
  db = count(db, e.a, 12);
  assert.deepEqual(holds(db, p1.id), ['ready', 4]);
  assert.deepEqual(holds(db, p2.id), ['ready', 7]);
  assert.deepEqual(holds(db, p3.id), ['waiting', 0]);
});

test('an arrival tops up the older partly reserved delivery before the next one', () => {
  const e = env(10);
  let { db } = e;
  const ids = [8, 4, 3].map((qty) => { const d = deliver(e, db, [[e.a, qty]]); db = d.db; return d.id; });
  const all = (x) => ids.map((id) => holds(x, id)[1]);
  assert.deepEqual(all(db), [8, 2, 0]);
  db = count(db, e.a, 11);
  assert.deepEqual(all(db), [8, 3, 0]);
  db = count(db, e.a, 14);
  assert.deepEqual(all(db), [8, 4, 2]);
});

test('validating a partly reserved delivery ships what it holds and leaves the rest in a backorder', () => {
  const e = env(6);
  const d = deliver(e, e.db, [[e.a, 8]]);
  const db = press(d.db, d.id, 'Validate', { backorder: true });
  assert.deepEqual(pick(db, d.id).move_ids.map((l) => [l.qty, 'auto_qty' in l]), [[6, false]]);
  const back = search(db, 'stock.picking').find((p) => p.backorder_id === d.id);
  assert.deepEqual([back.state, back.move_ids[0].qty, back.move_ids[0].quantity ?? null], ['waiting', 2, null]);
  assert.equal(read(db, 'product', e.a).qty_available, 0);
  const later = receive(e, db, e.a, 5);
  assert.deepEqual(holds(later, back.id), ['ready', 2]);
});

test('a lot or shelf found for part of a line gets its own line; the rest joins it when it comes', () => {
  const e = env(0);
  let db = write(e.db, 'product', e.a, { tracking: 'lot' });
  db = receive(e, db, e.a, 3, { lot_name: 'L1' });
  const d = deliver(e, db, [[e.a, 5]]);
  const lines = (x) => pick(x, d.id).move_ids.map((l) => [l.lot_name || null, l.qty, l.quantity ?? null]);
  assert.deepEqual(lines(d.db), [['L1', 3, 3], [null, 2, 0]]);
  const same = receive(e, d.db, e.a, 2, { lot_name: 'L1' });
  assert.deepEqual([pick(same, d.id).state, lines(same)], ['ready', [['L1', 5, null]]]);
  const other = receive(e, d.db, e.a, 2, { lot_name: 'L2' });
  assert.deepEqual(lines(other), [['L1', 3, null], ['L2', 2, null]]);
  // Unreserving gives one line again.
  assert.deepEqual(lines(press(d.db, d.id, 'Unreserve')), [[null, 5, null]]);
});

test('a quantity the user entered is kept: the line holds all its demand or nothing', () => {
  const e = env(4);
  const r = transfer(e.db, { picking_type_id: e.wh.out_type_id, move_ids: [{ product_id: e.a, qty: 6, quantity: 2 }] });
  const db = press(r.db, r.id, 'Mark as Todo');
  assert.deepEqual([pick(db, r.id).state, pick(db, r.id).move_ids[0].quantity], ['waiting', 2]);
  assert.equal(freeQty(db, e.a), 4);
});

test('a delivery ships as its order asks, another transfer as its operation type, which follows the company', () => {
  const e = env(2);
  const company = write(e.db, 'res.company', 1, { picking_policy: 'one' });
  assert.ok(search(company, 'stock.picking.type').filter((t) => (t.company_id ?? 1) === 1).every((t) => t.move_type === 'one'));
  assert.equal(pick(deliver(e, company, [[e.a, 1]]).db, deliver(e, company, [[e.a, 1]]).id).move_type, 'one');
  const order = (db, vals) => {
    const o = create(db, 'sale.order', { partner_id: 2, order_line: [{ product_id: e.a, qty: 5, price_unit: 1 }], ...vals });
    const confirm = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm');
    const done = confirm.run(o.db, read(o.db, 'sale.order', o.id)).db;
    return { policy: read(done, 'sale.order', o.id).picking_policy, delivery: search(done, 'stock.picking').find((p) => p.sale_id === o.id) };
  };
  const byCompany = order(company, {});
  assert.deepEqual([byCompany.policy, byCompany.delivery.move_type, byCompany.delivery.state, byCompany.delivery.move_ids[0].quantity], ['one', 'one', 'waiting', 2]);
  const direct = order(company, { picking_policy: 'direct' });
  assert.deepEqual([direct.delivery.move_type, direct.delivery.state], ['direct', 'ready']);
  for (const label of ['Shipping Policy', 'As soon as possible, with back orders', 'When all products are ready']) assert.notEqual(translate(label, 'ar'), label);
});

test('changing the policy of a partly reserved delivery moves it between ready and waiting', () => {
  const e = env(6);
  const d = deliver(e, e.db, [[e.a, 4], [e.a, 4]]);
  assert.equal(pick(d.db, d.id).state, 'ready');
  const all = write(d.db, 'stock.picking', d.id, { move_type: 'one' });
  assert.equal(pick(all, d.id).state, 'waiting');
  assert.equal(freeQty(all, e.a), 0);
  assert.equal(pick(write(all, 'stock.picking', d.id, { move_type: 'direct' }), d.id).state, 'ready');
  const none = deliver(e, d.db, [[e.a, 1]], { move_type: 'one' });
  assert.equal(pick(write(none.db, 'stock.picking', none.id, { move_type: 'direct' }), none.id).state, 'waiting');
  const full = deliver(e, e.db, [[e.a, 5]]);
  assert.equal(pick(write(full.db, 'stock.picking', full.id, { move_type: 'one' }), full.id).state, 'ready');
});

test('a later step comes only once the step before it is done, then holds its own goods before anyone else', () => {
  const e = env(10);
  let db = write(e.db, 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship' });
  db = createOrderTransfers(db, { type: 'outgoing', origin: 'TWO', partner_id: 2, lines: [{ product_id: e.a, qty: 14 }] });
  const step = (x, origin, type) => search(x, 'stock.picking').find((p) => p.origin === origin && p.picking_type === type);
  const first = step(db, 'TWO', 'internal');
  assert.deepEqual([holds(db, first.id), step(db, 'TWO', 'outgoing')], [['ready', 10], undefined]);
  db = press(db, first.id, 'Validate', { backorder: true });
  const ship = step(db, 'TWO', 'outgoing');
  assert.equal(ship.move_orig_picking_id, first.id);
  assert.deepEqual(holds(db, ship.id), ['ready', 10]);
  const rest = search(db, 'stock.picking').find((p) => p.backorder_id === first.id);
  assert.deepEqual(holds(db, rest.id), ['waiting', 0]);
  assert.deepEqual(holds(receive(e, db, e.a, 3), rest.id), ['ready', 3]);
});

test('goods a manufacturing order finishes go to the deliveries short of them', () => {
  const e = env(0);
  const d = deliver(e, e.db, [[e.a, 5]]);
  const bom = create(d.db, 'mrp.bom', { name: 'A', product_id: e.a, product_qty: 1, components: [] });
  const mo = create(bom.db, 'mrp.production', { product_id: e.a, bom_id: bom.id, product_qty: 3 });
  let db = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  const produce = models['mrp.production'].form.buttons.find((b) => /Produce|Mark as Done/.test(b.label));
  db = produce.run(db, read(db, 'mrp.production', mo.id)).db;
  assert.deepEqual(holds(db, d.id), ['ready', 3]);
});

test('lowering the demand or the quantity of a partly reserved line holds and ships no more than that', () => {
  const e = env(6);
  const d = deliver(e, e.db, [[e.a, 8]]);
  const edit = (db, vals) => write(db, 'stock.picking', d.id, { move_ids: pick(db, d.id).move_ids.map((l) => ({ ...l, ...vals })) });
  const less = edit(d.db, { qty: 4 });
  assert.equal(freeQty(less, e.a), 2);
  assert.deepEqual(holds(less, d.id), ['ready', 4]);
  assert.deepEqual(pick(press(less, d.id, 'Validate'), d.id).move_ids.map((l) => l.qty), [4]);

  // The user ships 5 of the 6 held: one is free again, and neither an arrival nor a check changes the 5.
  const typed = edit(d.db, { quantity: 5 });
  assert.equal(freeQty(typed, e.a), 1);
  const checked = press(typed, d.id, 'Check Availability');
  assert.deepEqual([holds(checked, d.id), freeQty(checked, e.a)], [['ready', 5], 1]);
  const more = receive(e, checked, e.a, 1);
  assert.deepEqual([holds(more, d.id), freeQty(more, e.a)], [['ready', 5], 2]);
  assert.deepEqual(pick(press(more, d.id, 'Validate', { backorder: true }), d.id).move_ids.map((l) => l.qty), [5]);
});

test('a typed line the stock does not cover holds nothing while the rest of its transfer is ready', () => {
  const e = env(4);
  const db = receive(e, e.db, e.b, 3);
  const r = transfer(db, { picking_type_id: e.wh.out_type_id, move_ids: [{ product_id: e.a, qty: 6, quantity: 2 }, { product_id: e.b, qty: 3 }] });
  const ready = press(r.db, r.id, 'Mark as Todo');
  assert.deepEqual(holds(ready, r.id), ['ready', 2, 3]);
  assert.deepEqual([freeQty(ready, e.a), freeQty(ready, e.b)], [4, 0]);
});

test('a synced company policy reaches its operation types, except one sent with its own', () => {
  const e = env(0);
  const company = { ...read(e.db, 'res.company', 1), picking_policy: 'one' };
  const policy = (db) => Object.fromEntries(search(db, 'stock.picking.type').filter((x) => (x.company_id ?? 1) === 1).map((x) => [x.id, x.move_type]));
  const alone = policy(applyDiff(e.db, { upserts: { 'res.company': [company] } }, { isAdmin: true, author: 'Admin' }));
  assert.ok(Object.values(alone).every((p) => p === 'one'));
  const own = { ...read(e.db, 'stock.picking.type', e.wh.in_type_id), name: 'Goods in' };
  const apart = policy(applyDiff(e.db, { upserts: { 'res.company': [company], 'stock.picking.type': [own] } }, { isAdmin: true, author: 'Admin' }));
  assert.deepEqual([apart[e.wh.in_type_id], apart[e.wh.out_type_id]], ['direct', 'one']);
});

test('a confirmation email waits only for a delivery whose goods left, when the company asks for it', () => {
  const e = env(5);
  const base = write(write(e.db, 'res.partner', 2, { email: 'customer@example.com' }), 'res.company', 1, { stock_move_email_validation: true });
  const opts = { isAdmin: true, author: 'Admin' };
  const forged = { picking_type: 'outgoing', partner_id: 2, state: 'done', date_done: '2026-12-16', move_ids: [{ product_id: e.a, qty: 1 }], delivery_email: 'pending' };
  assert.throws(() => create(base, 'stock.picking', forged), /only when a delivery is validated/);
  const d = deliver(e, base, [[e.a, 1]], { partner_id: 2 });
  assert.throws(() => applyDiff(d.db, { upserts: { 'stock.picking': [{ ...pick(d.db, d.id), state: 'done', date_done: '2026-12-16', delivery_email: 'pending' }] } }, opts), /does not match the server computation/);
  const done = press(d.db, d.id, 'Validate');
  assert.equal(pick(applyDiff(d.db, diffDb(d.db, done), opts), d.id).delivery_email, 'pending');
  assert.equal(pick(applyDiff(base, diffDb(base, done), opts), d.id).delivery_email, 'pending');
  const off = write(d.db, 'res.company', 1, { stock_move_email_validation: false });
  assert.throws(() => applyDiff(off, diffDb(d.db, done), opts), /only when a delivery is validated/);
});

test('reservations never exceed the stock, and a synced client ends with the same transfers', () => {
  let state = 11;
  const rnd = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n); };
  const e = env(5);
  let { db } = e;
  let server = db;
  for (let i = 0; i < 60; i += 1) {
    const before = db;
    const open = search(db, 'stock.picking').filter((p) => ['waiting', 'ready'].includes(p.state) && p.move_ids.some((l) => l.product_id === e.a));
    const one = open[rnd(open.length || 1)];
    const kind = rnd(5);
    if (kind === 0) db = receive(e, db, e.a, 1 + rnd(6));
    if (kind === 1) db = deliver(e, db, [[e.a, 1 + rnd(9)]], { move_type: rnd(2) ? 'one' : 'direct' }).db;
    if (kind === 2 && one && shown(db, one.id, 'Check Availability')) db = press(db, one.id, 'Check Availability');
    if (kind === 3 && one && shown(db, one.id, 'Unreserve')) db = press(db, one.id, 'Unreserve');
    if (kind === 4 && one?.state === 'ready') db = press(db, one.id, 'Validate', { backorder: true });
    const held = quantReservationMap(db, e.a, 1);
    const quants = search(db, 'stock.quant').filter((q) => q.product_id === e.a);
    assert.ok(quants.every((q) => q.quantity >= 0 && (held.get(q.id) || 0) <= q.quantity + 1e-8), `step ${i}`);
    const onLines = search(db, 'stock.picking').filter((p) => ['waiting', 'ready'].includes(p.state) && p.picking_type === 'outgoing').flatMap((p) => p.move_ids.filter((l) => l.product_id === e.a).map((l) => l.quantity ?? (p.state === 'ready' ? l.qty : 0))).reduce((s, q) => s + q, 0);
    assert.equal([...held.values()].reduce((s, q) => s + q, 0), onLines, `step ${i}: every held quantity is stock`);
    server = applyDiff(server, diffDb(before, db), { isAdmin: true, author: 'Admin' });
    assert.deepEqual(search(server, 'stock.picking').map((p) => [p.id, p.state, p.move_ids]), search(db, 'stock.picking').map((p) => [p.id, p.state, p.move_ids]), `step ${i}`);
  }
});
