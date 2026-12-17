// What may leave and enter the inter-warehouse transit location.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { today } from './models/common.js';
import { applyInventory } from './models/quant.js';
import { resupplyOptions } from './models/orderpoint-resupply.js';
import { resupplyChain, transitLocationId } from './models/resupply.js';
import { ensureMainWarehouse, ensureWarehouseLocations } from './models/warehouse.js';

const run = (db, id, label, ...rest) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, read(db, 'stock.picking', id), ...rest).db;
const quantAt = (db, productId, locationId) => search(db, 'stock.quant').find((q) => q.product_id === productId && q.location_id === locationId);
const sync = (db, next) => applyDiff(db, diffDb(db, next));

/** S resupplies W: `sent` units of product p delivered to transit, their receipt waiting at W; 20 p and 20 other left at S. */
function inTransit(sent = 5) {
  let db = ensureMainWarehouse(seed());
  const w = search(db, 'stock.warehouse').find((x) => x.code === 'WH').id;
  const made = create(db, 'stock.warehouse', { name: 'Supplier Depot', code: 'SUP', company_id: 1 });
  db = write(ensureWarehouseLocations(made.db, made.id), 'stock.warehouse', w, { resupply_wh_ids: [made.id] });
  const s = made.id;
  const ids = ['Sent Widget', 'Other Widget'].map((name) => { const r = create(db, 'product', { name, type: 'goods', qty_available: 0, cost: 10 }); db = r.db; return r.id; });
  const rec = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: read(db, 'stock.warehouse', s).lot_stock_id, move_ids: ids.map((product_id) => ({ product_id, qty: 25 })) });
  db = run(rec.db, rec.id, 'Validate');
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const ship = (from, product_id, qty, origin) => {
    const next = resupplyChain(from, { route, product_id, qty, origin });
    const [out, receipt] = search(next, 'stock.picking').filter((p) => p.origin === origin).sort((a, b) => a.id - b.id);
    return { db: run(next, out.id, 'Validate'), out: out.id, receipt: receipt.id };
  };
  const first = ship(db, ids[0], sent, 'OP/1');
  return { ...first, w, s, p: ids[0], other: ids[1], route, ship, transit: transitLocationId(first.db, 1) };
}

test('a linked receipt takes only the goods its own delivery sent', () => {
  const e = inTransit(5);
  // A second delivery puts more of both products in transit for other receipts.
  const more = e.ship(e.ship(e.db, e.p, 5, 'OP/2').db, e.other, 5, 'OP/3').db;
  const line = read(more, 'stock.picking', e.receipt).move_ids[0];
  assert.throws(() => write(more, 'stock.picking', e.receipt, { move_ids: [{ ...line, qty: 8 }] }), /more than its delivery sent/);
  assert.throws(() => write(more, 'stock.picking', e.receipt, { move_ids: [line, { product_id: e.other, qty: 1 }] }), /more than its delivery sent/);
  // Received in two parts, then nothing is left for this receipt.
  let db = write(more, 'stock.picking', e.receipt, { move_ids: [{ ...line, quantity: 2 }] });
  db = run(db, e.receipt, 'Validate', [], { backorder: true });
  const rest = search(db, 'stock.picking').find((p) => p.backorder_id === e.receipt);
  assert.equal(rest.move_ids[0].qty, 3);
  assert.throws(() => write(db, 'stock.picking', rest.id, { move_ids: [{ ...rest.move_ids[0], qty: 4 }] }), /more than its delivery sent/);
  assert.equal(quantAt(run(db, rest.id, 'Validate'), e.p, e.transit).quantity, 5);
});

test('a synced diff cannot change transit stock without a transfer, and real transfers and counts still sync', () => {
  const e = inTransit(5);
  const q = quantAt(e.db, e.p, e.transit);
  const shelf = quantAt(e.db, e.p, read(e.db, 'stock.warehouse', e.s).lot_stock_id);
  const swapped = write(write(e.db, 'stock.quant', q.id, { quantity: 9 }), 'stock.quant', shelf.id, { quantity: shelf.quantity - 4 });
  assert.throws(() => sync(e.db, swapped), /only move through its receipt/);
  const received = sync(e.db, run(e.db, e.receipt, 'Validate'));
  assert.equal(quantAt(received, e.p, e.transit).quantity, 0);
  const counted = applyInventory(write(e.db, 'stock.quant', q.id, { inventory_quantity: 4 }), [q.id], { date: today() });
  assert.equal(quantAt(sync(e.db, counted), e.p, e.transit).quantity, 4);
});

test('a hand-made transfer named Physical Inventory does not take stock out of transit', () => {
  const e = inTransit(5);
  const loss = create(e.db, 'stock.location', { name: 'Loss', usage: 'inventory', company_id: 1 });
  const vals = { picking_type: 'outgoing', origin: 'Physical Inventory', company_id: 1, location_id: e.transit, location_dest_id: loss.id, move_ids: [{ product_id: e.p, qty: 5 }] };
  assert.throws(() => create(loss.db, 'stock.picking', { ...vals, state: 'ready' }), /only move through its receipt/);
  const q = quantAt(loss.db, e.p, e.transit);
  const forged = write(create(loss.db, 'stock.picking', { ...vals, state: 'done', date_done: today() }).db, 'stock.quant', q.id, { quantity: 0 });
  assert.throws(() => sync(loss.db, forged), /only move through its receipt/);
});

test('a resupply route works only for a warehouse listed under Resupply From', () => {
  const e = inTransit(5);
  const cleared = write(e.db, 'stock.warehouse', e.w, { resupply_wh_ids: [] });
  assert.equal(read(cleared, 'stock.route', e.route.id).active, false);
  assert.throws(() => write(cleared, 'stock.route', e.route.id, { active: true }), /Resupply From/);
  assert.throws(() => create(e.db, 'stock.route', { name: 'Forged', active: true, company_id: 1, supplied_wh_id: e.s, supplier_wh_id: e.w }), /Resupply From/);
});

test('the information window lists the source chosen on the rule even when the product has no route', () => {
  const e = inTransit(5);
  const op = create(e.db, 'stock.warehouse.orderpoint', { product_id: e.p, warehouse_id: e.w, location_id: read(e.db, 'stock.warehouse', e.w).lot_stock_id, product_min_qty: 40, product_max_qty: 40, route_id: 'resupply', resupply_route_id: e.route.id });
  assert.deepEqual(resupplyOptions(op.db, op.id).map((o) => o.route_id), [e.route.id]);
});

test('goods sent to transit by any transfer stay there: only a linked receipt takes them out', () => {
  const e = inTransit(5);
  const stock = read(e.db, 'stock.warehouse', e.s).lot_stock_id;
  // Any user who may validate transfers may send goods to transit, so a synced done transfer does nothing more.
  const made = create(e.db, 'stock.picking', { picking_type: 'internal', state: 'ready', company_id: 1, location_id: stock, location_dest_id: e.transit, move_ids: [{ product_id: e.p, qty: 3 }] });
  const db = sync(e.db, run(made.db, made.id, 'Validate'));
  assert.equal(quantAt(db, e.p, e.transit).quantity, 8);
  const line = read(db, 'stock.picking', e.receipt).move_ids[0];
  assert.throws(() => write(db, 'stock.picking', e.receipt, { move_ids: [{ ...line, qty: 8 }] }), /more than its delivery sent/);
  // Declaring less than what left the shelf is refused.
  const short = write(e.db, 'stock.quant', quantAt(e.db, e.p, e.transit).id, { quantity: 9 });
  const forged = create(short, 'stock.picking', { picking_type: 'internal', state: 'done', date_done: today(), company_id: 1, location_id: stock, location_dest_id: e.transit, move_ids: [{ product_id: e.p, qty: 3 }] });
  assert.throws(() => sync(e.db, forged.db), /only move through its receipt/);
});
