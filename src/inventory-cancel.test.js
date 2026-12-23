import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { cancelPicking, unreservePicking } from './models/picking-actions.js';
import { freeQty } from './models/picking.js';
import { ensureWarehouseLocations } from './models/warehouse.js';
import { addDays, today } from './models/common.js';

const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const run = (db, model, id, label, ...rest) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...rest).db;
const shown = (db, id) => models['stock.picking'].form.buttons.filter((b) => !b.when || b.when(read(db, 'stock.picking', id), db)).map((b) => b.label);
const sync = (base, next, user = CLERK) => applyDiff(base, diffDb(base, next), user);
const states = (db, ids) => ids.map((id) => read(db, 'stock.picking', id).state);
const whId = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH').id;
const byPurchase = (db, id) => search(db, 'stock.picking').filter((p) => p.purchase_id === id);
const bySale = (db, id) => search(db, 'stock.picking').filter((p) => p.sale_id === id);
const layers = (db) => search(db, 'stock.valuation.layer').length;
const entries = (db) => search(db, 'account.move').length;
/**
 * Warehouses whose orders are planned with every step up front, as Mizan planned them before push steps waited for the
 * step before (the planner's fixed path, the reception and delivery routes' push rules archived). Transfers made that
 * way keep working as they were made: these tests cancel their waiting later steps (push-steps.test.js covers the steps
 * pushed once the step before is done).
 */
const upFront = (db) => {
  const routes = new Set(search(db, 'stock.warehouse').flatMap((w) => [w.reception_route_id, w.delivery_route_id]));
  return search(db, 'stock.rule').filter((r) => r.action === 'push' && routes.has(r.route_id)).reduce((acc, r) => write(acc, 'stock.rule', r.id, { active: false }), db);
};

function sale(db, product, qty, vals = {}) {
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product, qty, price_unit: 50, tax: 0 }], ...vals });
  return { db: run(so.db, 'sale.order', so.id, 'Confirm'), id: so.id };
}

test('Cancel and Unreserve on a one-step delivery: the reservation goes back to free stock, done transfers refuse both, replayed on the server', () => {
  const start = seed();
  let db = start;
  const product = 3;
  const stock = freeQty(db, product);
  assert.ok(stock > 0);
  const first = sale(db, product, stock);
  db = first.db;
  const [a] = bySale(db, first.id);
  assert.equal(a.state, 'ready');
  assert.equal(freeQty(db, product), 0, 'the ready delivery holds the stock');
  const second = sale(db, product, 1);
  db = second.db;
  const [b] = bySale(db, second.id);
  assert.equal(b.state, 'waiting', 'nothing is free for the second delivery');
  let base = db = sync(start, db, ADMIN);

  assert.ok(shown(db, a.id).includes('Unreserve'), 'a ready delivery can be unreserved');
  assert.ok(!shown(db, b.id).includes('Unreserve'), 'a waiting delivery holds nothing');
  db = write(db, 'stock.picking', a.id, { move_ids: a.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = run(db, 'stock.picking', a.id, 'Unreserve');
  assert.equal(read(db, 'stock.picking', a.id).state, 'waiting', "Odoo's confirmed: waiting for availability");
  assert.equal(read(db, 'stock.picking', a.id).move_ids[0].quantity, 1, 'quantities already entered stay, as Odoo keeps picked lines');
  assert.equal(freeQty(db, product), stock, 'the stock is free again');
  assert.throws(() => run(db, 'stock.picking', a.id, 'Unreserve'), /not available/);
  base = db = sync(base, db);
  db = run(db, 'stock.picking', b.id, 'Check Availability');
  assert.equal(read(db, 'stock.picking', b.id).state, 'ready', 'the second delivery reserves the freed stock');
  db = run(db, 'stock.picking', a.id, 'Check Availability');
  assert.equal(read(db, 'stock.picking', a.id).state, 'waiting');
  base = db = sync(base, db);

  // Cancel used to throw "b.run is not a function".
  assert.ok(shown(db, b.id).includes('Cancel'));
  db = run(db, 'stock.picking', b.id, 'Cancel');
  assert.equal(read(db, 'stock.picking', b.id).state, 'cancel');
  assert.equal(freeQty(db, product), stock, 'a cancelled delivery reserves nothing');
  db = run(db, 'stock.picking', a.id, 'Check Availability');
  assert.equal(read(db, 'stock.picking', a.id).state, 'ready');
  base = db = sync(base, db);
  assert.deepEqual(states(db, [a.id, b.id]), ['ready', 'cancel'], 'the server keeps both');
  assert.ok(!shown(db, b.id).includes('Cancel'), 'a cancelled transfer offers no Cancel');
  assert.throws(() => run(db, 'stock.picking', b.id, 'Cancel'), /not available/);

  db = run(db, 'stock.picking', a.id, 'Validate');
  assert.ok(!shown(db, a.id).includes('Cancel') && !shown(db, a.id).includes('Unreserve'));
  assert.throws(() => cancelPicking(db, read(db, 'stock.picking', a.id)), /You cannot cancel a stock move that has been set to 'Done'/);
  assert.throws(() => unreservePicking(db, read(db, 'stock.picking', a.id)), /You cannot unreserve a stock move that has been set to 'Done'/);
  db = sync(base, db);
  assert.equal(read(db, 'stock.picking', a.id).state, 'done');

  // A receipt reserves nothing, so it has no Unreserve.
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product, qty: 2, price_unit: 10, tax: 0 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const [receipt] = byPurchase(db, po.id);
  assert.equal(receipt.state, 'ready');
  assert.ok(!shown(db, receipt.id).includes('Unreserve'));
  assert.equal(unreservePicking(db, receipt), db);
});

test('two- and three-step receipts in a foreign currency: cancelling a step cancels the later steps waiting for it, without valuation', () => {
  const eur = search(seed(), 'res.currency').find((c) => c.name === 'EUR');
  let start = seed();
  let db = upFront(write(start, 'stock.warehouse', whId(start), { reception_steps: 'two_steps' }));
  const goods = create(db, 'product', { name: 'Imported lamp', type: 'goods', cost: 40 });
  const po = create(goods.db, 'purchase.order', { partner_id: 2, currency_id: eur.id, date_planned: addDays(today(), 5), order_line: [{ product_id: goods.id, qty: 10, price_unit: 30, tax: 0 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  let base = db = sync(start, db, ADMIN);
  const [input, store] = byPurchase(db, po.id);
  assert.deepEqual([input.picking_type, store.picking_type, store.move_orig_picking_id], ['incoming', 'internal', input.id]);
  assert.deepEqual(states(db, [input.id, store.id]), ['ready', 'waiting']);
  const before = { layers: layers(db), entries: entries(db) };
  db = run(db, 'stock.picking', input.id, 'Cancel');
  assert.deepEqual(states(db, [input.id, store.id]), ['cancel', 'cancel'], 'the waiting store step never gets its goods');
  assert.deepEqual({ layers: layers(db), entries: entries(db) }, before, 'cancelling moves no stock and posts nothing');
  assert.equal(models['purchase.order'].fields.receipt_status.compute(read(db, 'purchase.order', po.id), db), 'pending', 'nothing was received');
  assert.equal(read(db, 'purchase.order', po.id).state, 'purchase', 'the order itself stays confirmed, as in Odoo');
  db = sync(base, db);
  assert.deepEqual(states(db, [input.id, store.id]), ['cancel', 'cancel'], 'replayed on the server');

  // Three steps, partial receipt: the receipt backorder carries its own later steps; cancelling it leaves the received part.
  start = seed();
  db = upFront(write(start, 'stock.warehouse', whId(start), { reception_steps: 'three_steps' }));
  const g3 = create(db, 'product', { name: 'Checked lamp', type: 'goods', cost: 40 });
  const po3 = create(g3.db, 'purchase.order', { partner_id: 2, currency_id: eur.id, order_line: [{ product_id: g3.id, qty: 10, price_unit: 30, tax: 0 }] });
  db = run(po3.db, 'purchase.order', po3.id, 'Confirm Order');
  base = db = sync(start, db, ADMIN);
  const [inp, qc, st] = byPurchase(db, po3.id);
  assert.deepEqual(states(db, [inp.id, qc.id, st.id]), ['ready', 'waiting', 'waiting']);
  db = write(db, 'stock.picking', inp.id, { move_ids: inp.move_ids.map((m) => ({ ...m, quantity: 4 })) });
  db = run(db, 'stock.picking', inp.id, 'Validate');
  const bo = byPurchase(db, po3.id).find((p) => p.backorder_id === inp.id);
  const boQc = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === bo.id);
  const boSt = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === boQc.id);
  assert.deepEqual(states(db, [qc.id, st.id, bo.id, boQc.id, boSt.id]), ['ready', 'waiting', 'ready', 'waiting', 'waiting']);
  base = db = sync(base, db);
  const layersAfterReceipt = layers(db);
  db = run(db, 'stock.picking', bo.id, 'Cancel');
  assert.deepEqual(states(db, [bo.id, boQc.id, boSt.id]), ['cancel', 'cancel', 'cancel']);
  assert.deepEqual(states(db, [qc.id, st.id]), ['ready', 'waiting'], 'the received part keeps its own later steps');
  assert.equal(layers(db), layersAfterReceipt);
  base = db = sync(base, db);

  // A waiting later step can itself be cancelled before the step before it is done (Odoo shows Cancel while waiting).
  assert.ok(shown(db, st.id).includes('Cancel'));
  assert.throws(() => run(db, 'stock.picking', st.id, 'Check Availability'), /preceding/, 'other buttons still wait for the step before');
  db = run(db, 'stock.picking', st.id, 'Cancel');
  assert.deepEqual(states(db, [qc.id, st.id]), ['ready', 'cancel'], 'the step before it is untouched');
  db = run(db, 'stock.picking', qc.id, 'Validate');
  assert.equal(read(db, 'stock.picking', qc.id).state, 'done', 'the quality step still validates');
  assert.equal(models['purchase.order'].fields.receipt_status.compute(read(db, 'purchase.order', po3.id), db), 'full', 'every transfer is done or cancelled');
  db = sync(base, db);
  assert.deepEqual(states(db, [qc.id, st.id]), ['done', 'cancel']);
});

test('three-step delivery: cancelling a pick backorder cancels its pack and ship, Unreserve frees the pick, the rest still ships', () => {
  const start = seed();
  let db = upFront(write(start, 'stock.warehouse', whId(start), { delivery_steps: 'pick_pack_ship' }));
  const product = 7;
  const free = freeQty(db, product);
  const so = sale(db, product, 6);
  db = so.db;
  const [pick, pack, ship] = bySale(db, so.id);
  assert.deepEqual(states(db, [pick.id, pack.id, ship.id]), ['ready', 'waiting', 'waiting']);
  assert.equal(freeQty(db, product), free - 6);
  let base = db = sync(start, db, ADMIN);

  db = run(db, 'stock.picking', pick.id, 'Unreserve');
  assert.equal(freeQty(db, product), free, 'the pick reservation is released');
  assert.deepEqual(states(db, [pick.id, pack.id, ship.id]), ['waiting', 'waiting', 'waiting']);
  db = run(db, 'stock.picking', pick.id, 'Check Availability');
  assert.equal(read(db, 'stock.picking', pick.id).state, 'ready');
  base = db = sync(base, db);

  db = write(db, 'stock.picking', pick.id, { move_ids: pick.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  db = run(db, 'stock.picking', pick.id, 'Validate');
  const bo = bySale(db, so.id).find((p) => p.backorder_id === pick.id);
  const boPack = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === bo.id);
  const boShip = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === boPack.id);
  assert.deepEqual(states(db, [pack.id, bo.id, boPack.id, boShip.id]), ['ready', 'ready', 'waiting', 'waiting']);
  base = db = sync(base, db);
  const freeBefore = freeQty(db, product);
  db = run(db, 'stock.picking', bo.id, 'Cancel');
  assert.deepEqual(states(db, [bo.id, boPack.id, boShip.id]), ['cancel', 'cancel', 'cancel'], 'no goods will reach the later steps');
  assert.equal(freeQty(db, product), freeBefore + 4, 'the backorder reservation is released');
  base = db = sync(base, db);
  assert.deepEqual(states(db, [bo.id, boPack.id, boShip.id]), ['cancel', 'cancel', 'cancel']);

  db = run(db, 'stock.picking', pack.id, 'Validate');
  db = run(db, 'stock.picking', ship.id, 'Validate');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 2);
  db = sync(base, db);
  assert.equal(read(db, 'stock.picking', ship.id).state, 'done');
});

test('buy on order: cancelling the receipt releases the sale delivery to stock, or cancels it when the line propagates, as PR #411 does for a cancelled order', () => {
  let start;
  const procure = (steps = 'one_step') => {
    start = seed();
    let db = write(start, 'product', 4, { route: 'mto_buy', vendor_id: 2 });
    db = upFront(write(db, 'stock.warehouse', whId(db), { reception_steps: steps }));
    const so = sale(db, 4, 5);
    const rfq = search(so.db, 'purchase.order').find((p) => p.sale_id === so.id);
    return { db: so.db, so: so.id, rfq };
  };
  // Procured lines do not propagate (Odoo's buy rule): the delivery is served from stock instead.
  let { db, so, rfq } = procure('two_steps');
  db = run(db, 'purchase.order', rfq.id, 'Confirm Order');
  let base = db = sync(start, db, ADMIN);
  let [delivery] = bySale(db, so);
  assert.equal(delivery.state, 'waiting', 'the delivery waits for the purchase');
  const [input, store] = byPurchase(db, rfq.id);
  db = run(db, 'stock.picking', input.id, 'Cancel');
  assert.deepEqual(states(db, [input.id, store.id]), ['cancel', 'cancel']);
  delivery = read(db, 'stock.picking', delivery.id);
  assert.equal(delivery.move_ids[0].procurement_route, 'stock', 'make_to_stock');
  assert.equal(delivery.state, 'ready', 'reserved from stock at once');
  db = sync(base, db);
  assert.equal(read(db, 'stock.picking', delivery.id).move_ids[0].procurement_route, 'stock');

  // A line that propagates the cancellation cancels the delivery move with the receipt.
  ({ db, so, rfq } = procure());
  db = write(db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel: true })) });
  db = run(db, 'purchase.order', rfq.id, 'Confirm Order');
  base = db = sync(start, db, ADMIN);
  [delivery] = bySale(db, so);
  db = run(db, 'stock.picking', byPurchase(db, rfq.id)[0].id, 'Cancel');
  assert.equal(read(db, 'stock.picking', delivery.id).state, 'cancel');
  db = sync(base, db);
  assert.equal(read(db, 'stock.picking', delivery.id).state, 'cancel');

  // A done part of the receipt still supplies the line, so cancelling the backorder keeps the delivery waiting on it.
  ({ db, so, rfq } = procure());
  db = write(db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel: true })) });
  db = run(db, 'purchase.order', rfq.id, 'Confirm Order');
  const [receipt] = byPurchase(db, rfq.id);
  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  const bo = byPurchase(db, rfq.id).find((p) => p.backorder_id === receipt.id);
  [delivery] = bySale(db, so);
  db = run(db, 'stock.picking', bo.id, 'Cancel');
  delivery = read(db, 'stock.picking', delivery.id);
  assert.notEqual(delivery.state, 'cancel');
  assert.equal(delivery.move_ids[0].procurement_route, 'mto_buy', 'still bought on order');
});

test('a second company: cancelling its routed receipt touches only its own transfers, and its released delivery waits for its own stock', () => {
  const start = seed();
  let db = start;
  let company, wh, product, so;
  ({ db, id: company } = create(db, 'res.company', { name: 'Other Company', currency_id: read(db, 'res.company', 1).currency_id }));
  db = write(db, 'res.company', company, Object.fromEntries(['account_stock_valuation_id', 'account_stock_input_id', 'account_stock_output_id', 'account_cogs_id', 'account_price_difference_id', 'account_production_id'].map((f) => [f, read(db, 'res.company', 1)[f]])));
  ({ db, id: wh } = create(db, 'stock.warehouse', { name: 'Other Warehouse', code: 'OTHER', company_id: company, reception_steps: 'two_steps', delivery_steps: 'pick_ship' }));
  db = upFront(ensureWarehouseLocations(db, wh));
  ({ db, id: product } = create(db, 'product', { name: 'Company MTO', type: 'goods', route: 'mto_buy', vendor_id: 2, qty_available: 0, cost: 20 }));
  ({ db, id: so } = create(db, 'sale.order', { company_id: company, partner_id: 1, order_line: [{ product_id: product, qty: 3, price_unit: 40, tax: 0 }] }));
  db = run(db, 'sale.order', so, 'Confirm');
  const po = search(db, 'purchase.order').find((p) => p.sale_id === so);
  db = run(db, 'purchase.order', po.id, 'Confirm Order');
  const mainSale = sale(db, 1, 2);
  db = mainSale.db;
  const base = db = sync(start, db, ADMIN);
  const others = search(db, 'stock.picking').filter((p) => (p.company_id ?? 1) === 1).map((p) => [p.id, p.state]);
  const [input, store] = byPurchase(db, po.id);
  const [pick, ship] = bySale(db, so);
  assert.deepEqual([input.warehouse_id, pick.warehouse_id, pick.company_id], [wh, wh, company]);
  db = run(db, 'stock.picking', input.id, 'Cancel');
  assert.deepEqual(states(db, [input.id, store.id]), ['cancel', 'cancel']);
  assert.equal(read(db, 'stock.picking', pick.id).move_ids[0].procurement_route, 'stock');
  assert.deepEqual(states(db, [pick.id, ship.id]), ['waiting', 'waiting'], 'the other company has no stock of it');
  assert.deepEqual(search(db, 'stock.picking').filter((p) => (p.company_id ?? 1) === 1).map((p) => [p.id, p.state]), others, 'the main company is untouched');
  db = sync(base, db);
  assert.deepEqual(states(db, [input.id, store.id, pick.id]), ['cancel', 'cancel', 'waiting']);
});

test('a cancelled transfer leaves its batch while the batch has other open transfers, as Odoo does', () => {
  const start = seed();
  let db = start;
  const one = sale(db, 1, 1); db = one.db;
  const two = sale(db, 1, 1); db = two.db;
  const [a] = bySale(db, one.id);
  const [b] = bySale(db, two.id);
  const batch = create(db, 'stock.picking.batch', { picking_lines: [{ picking_id: a.id }, { picking_id: b.id }] });
  db = run(batch.db, 'stock.picking.batch', batch.id, 'Confirm');
  let base = db = sync(start, db, ADMIN);
  db = run(db, 'stock.picking', a.id, 'Cancel');
  assert.deepEqual(read(db, 'stock.picking.batch', batch.id).picking_lines.map((l) => l.picking_id), [b.id], 'removed from the batch');
  base = db = sync(base, db);
  assert.deepEqual(read(db, 'stock.picking.batch', batch.id).picking_lines.map((l) => l.picking_id), [b.id]);
  db = run(db, 'stock.picking', b.id, 'Cancel');
  assert.deepEqual(read(db, 'stock.picking.batch', batch.id).picking_lines.map((l) => l.picking_id), [b.id], 'the last transfer of a batch stays in it');
  db = sync(base, db);
  assert.equal(read(db, 'stock.picking', b.id).state, 'cancel');
  assert.equal(read(db, 'stock.picking.batch', batch.id).state, 'cancel', 'nothing is left to validate');
});

const boughtForSale = (propagate_cancel) => {
  const start = seed();
  let db = write(start, 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const so = sale(db, 4, 5);
  const rfq = search(so.db, 'purchase.order').find((p) => p.sale_id === so.id);
  db = write(so.db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel })) });
  db = sync(start, run(db, 'purchase.order', rfq.id, 'Confirm Order'), ADMIN);
  return { db, so: so.id, receipt: byPurchase(db, rfq.id)[0], delivery: bySale(db, so.id)[0], po: rfq.id };
};

test('cancelling the rest of a partly received purchase releases the delivery to the warehouse stock', () => {
  const { db: base, so, receipt, delivery, po } = boughtForSale(false);
  let db = write(base, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  db = sync(base, run(db, 'stock.picking', receipt.id, 'Validate'));
  const backorder = byPurchase(db, po).find((p) => p.backorder_id === receipt.id);
  db = sync(db, run(db, 'stock.picking', backorder.id, 'Cancel'));
  assert.equal(read(db, 'stock.picking', delivery.id).move_ids[0].procurement_route, 'stock');
  assert.equal(read(db, 'stock.picking', delivery.id).state, 'ready');
  db = sync(db, run(db, 'stock.picking', delivery.id, 'Validate'));
  assert.equal(read(db, 'sale.order', so).order_line[0].qty_delivered, 5, 'the whole order ships');
});

test('a delivery cancelled with its purchase leaves its batch, and the rest of the batch is validated', () => {
  const { db: base, receipt, delivery } = boughtForSale(true);
  const other = sale(base, 1, 1);
  const [ready] = bySale(other.db, other.id);
  const batch = create(other.db, 'stock.picking.batch', { picking_lines: [{ picking_id: delivery.id }, { picking_id: ready.id }] });
  let db = sync(base, run(batch.db, 'stock.picking.batch', batch.id, 'Confirm'), ADMIN);
  db = sync(db, run(db, 'stock.picking', receipt.id, 'Cancel'));
  assert.deepEqual(states(db, [delivery.id, ready.id]), ['cancel', 'ready']);
  assert.deepEqual(read(db, 'stock.picking.batch', batch.id).picking_lines.map((l) => l.picking_id), [ready.id]);
  db = sync(db, run(db, 'stock.picking.batch', batch.id, 'Validate'));
  assert.equal(read(db, 'stock.picking', ready.id).state, 'done');
});

test('a cancelled batch keeps its transfers, and a batch whose remaining transfers are done is done', () => {
  const start = seed();
  const one = sale(start, 1, 1);
  const two = sale(one.db, 1, 1);
  const [a] = bySale(two.db, one.id);
  const [b] = bySale(two.db, two.id);
  const lines = [{ picking_id: a.id }, { picking_id: b.id }];
  const old = create(two.db, 'stock.picking.batch', { picking_lines: lines });
  const batch = create(run(old.db, 'stock.picking.batch', old.id, 'Cancel'), 'stock.picking.batch', { picking_lines: lines });
  let db = sync(start, run(batch.db, 'stock.picking.batch', batch.id, 'Confirm'), ADMIN);
  db = sync(db, run(db, 'stock.picking', a.id, 'Validate'));
  db = sync(db, run(db, 'stock.picking', b.id, 'Cancel'));
  const kept = read(db, 'stock.picking.batch', old.id);
  assert.deepEqual([kept.state, kept.picking_lines.map((l) => l.picking_id)], ['cancel', [a.id, b.id]]);
  const active = read(db, 'stock.picking.batch', batch.id);
  assert.deepEqual([active.state, active.picking_lines.map((l) => l.picking_id)], ['done', [a.id]]);
});
