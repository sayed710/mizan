// Odoo 20 stock.move.line `_free_reservation`: a done move that takes stock other operations reserved unreserves them,
// the latest scheduled first, as far as the stock no longer covers them, and they reserve again what is still free.
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { today } from './models/common.js';
import { applyInventory } from './models/quant.js';
import { deliver } from './models/valuation.js';
import { validateScrap } from './models/scrap.js';
import { confirmMo, produce } from './models/more.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';
import { reservationShortfall } from './models/picking.js';
import { defaultStockLocationId } from './models/stock-location.js';
import { applyDiff, diffDb } from './sync.js';

const date = today();
const STOCK = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const sync = (base, next, who = STOCK) => applyDiff(base, diffDb(base, next), who);
const run = (db, model, id, label, ...args) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...args).db;
const pick = (db, id) => read(db, 'stock.picking', id);
/** A transfer's state and, per line, its demand and what it holds (the quantity a partial reservation wrote). */
const holding = (db, id) => [pick(db, id).state, pick(db, id).move_ids.map((l) => [l.qty, l.auto_qty ?? null])];

function goods(vals = {}) {
  return create(seed(), 'product', { name: 'Freed', type: 'goods', cost: 10, qty_available: 0, cost_method: 'fifo', valuation: 'real_time', ...vals });
}
function received(db, productId, qty, line = {}, vals = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: productId, qty, ...line }], ...vals });
  return run(made.db, 'stock.picking', made.id, 'Validate', [], { date });
}
/** A delivery marked as to do, so that it reserves what is free. */
function reserved(db, lines, vals = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', scheduled_date: '2035-01-10', move_ids: lines, ...vals });
  return { db: run(made.db, 'stock.picking', made.id, 'Mark as Todo'), id: made.id };
}
/** A delivery whose quantity the user set, validated without a backorder. */
function forced(db, productId, qty, line = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: productId, qty, quantity: qty, ...line }] });
  return { db: run(made.db, 'stock.picking', made.id, 'Validate', [], { backorder: false, date }), id: made.id };
}

test('a set quantity takes reserved stock: the latest scheduled delivery gives it up first, the last one only in part', () => {
  const p = goods();
  let db = received(p.db, p.id, 6);
  const early = reserved(db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-01-05' });
  const late = reserved(early.db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-01-20' });
  const middle = reserved(late.db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-01-10' });
  db = middle.db;
  assert.deepEqual([early, late, middle].map((t) => pick(db, t.id).state), ['ready', 'ready', 'ready']);
  // Three of six taken: the latest gives up both units, the middle one a unit and keeps the other.
  db = forced(db, p.id, 3).db;
  assert.deepEqual(holding(db, early.id), ['ready', [[2, null]]]);
  assert.deepEqual(holding(db, middle.id), ['ready', [[2, 1]]]);
  assert.deepEqual(holding(db, late.id), ['waiting', [[2, null]]]);
  assert.equal(reservationShortfall(db, p.id, 1), 0);
  // Beyond the stock on hand: everything left is taken, the stock goes negative and nothing stays reserved.
  db = forced(db, p.id, 5).db;
  assert.equal(read(db, 'product', p.id).qty_available, -2);
  assert.deepEqual([early, middle, late].map((t) => pick(db, t.id).state), ['waiting', 'waiting', 'waiting']);
  assert.equal(reservationShortfall(db, p.id, 1), 0);
});

test('deliveries scheduled the same day give up their stock the newest first', () => {
  const p = goods();
  const first = reserved(received(p.db, p.id, 2), [{ product_id: p.id, qty: 1 }]);
  const second = reserved(first.db, [{ product_id: p.id, qty: 1 }]);
  const db = forced(second.db, p.id, 1).db;
  assert.deepEqual([pick(db, first.id).state, pick(db, second.id).state], ['ready', 'waiting']);
});

test('stock taken from under a reservation that other stock can replace is reserved again from that stock', () => {
  const p = goods({ tracking: 'lot' });
  let db = received(p.db, p.id, 3, { lot_name: 'L1' });
  db = received(db, p.id, 3, { lot_name: 'L2' });
  const held = reserved(db, [{ product_id: p.id, qty: 3 }]);
  const lotOf = (d) => pick(d, held.id).move_ids.map((l) => [l.lot_name, l.qty]);
  assert.deepEqual(lotOf(held.db), [['L1', 3]]);
  // Lot L1 shipped by a quantity the user set: the delivery that held it takes L2 instead and stays ready.
  db = forced(held.db, p.id, 3, { lot_name: 'L1' }).db;
  assert.equal(pick(db, held.id).state, 'ready');
  assert.deepEqual(lotOf(db), [['L2', 3]]);
  assert.equal(search(db, 'stock.lot').find((l) => l.name === 'L1').qty, 0);
});

test('lines the user set keep what they hold, and a delivery gives up only the product taken', () => {
  const p = goods();
  const other = create(p.db, 'product', { name: 'Kept', type: 'goods', cost: 5, qty_available: 0, cost_method: 'fifo', valuation: 'real_time' });
  let db = received(received(other.db, p.id, 4), other.id, 2);
  // A delivery whose line the user set holds it like a picked move line in Odoo: it is not unreserved.
  const picked = reserved(db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-02-01' });
  db = write(picked.db, 'stock.picking', picked.id, { move_ids: pick(picked.db, picked.id).move_ids.map((l) => ({ ...l, quantity: 2 })) });
  const both = reserved(db, [{ product_id: p.id, qty: 2 }, { product_id: other.id, qty: 2 }], { scheduled_date: '2035-01-15' });
  db = forced(both.db, p.id, 2).db;
  assert.deepEqual(holding(db, picked.id), ['ready', [[2, null]]]);
  assert.equal(pick(db, picked.id).move_ids[0].quantity, 2);
  // The other product of that delivery stays held, so it is ready with part of its goods (default shipping policy).
  assert.deepEqual(holding(db, both.id), ['ready', [[2, 0], [2, 2]]]);

  // "When all products are ready": holding only part of its goods, it waits.
  const all = write(both.db, 'stock.picking', both.id, { move_type: 'one' });
  const waited = forced(all, p.id, 2).db;
  assert.deepEqual(holding(waited, both.id), ['waiting', [[2, 0], [2, 2]]]);
  // Goods that arrive later go to it again, and it is ready in full.
  assert.deepEqual(holding(received(waited, p.id, 2), both.id), ['ready', [[2, null], [2, null]]]);
});

test('a scrap from a ready delivery frees that delivery first; a count below the reservations frees the latest', () => {
  const p = goods();
  let db = received(p.db, p.id, 4);
  const other = reserved(db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-03-01' });
  const own = reserved(other.db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-01-01' });
  const scrap = create(own.db, 'stock.scrap', { product_id: p.id, scrap_qty: 1, picking_id: own.id });
  db = validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id), date);
  assert.deepEqual(holding(db, own.id), ['ready', [[2, 1]]]);
  assert.deepEqual(holding(db, other.id), ['ready', [[2, null]]]);

  // Counted at one: the later delivery gives up its two units, the earlier keeps the one unit counted.
  const quant = search(db, 'stock.quant').find((q) => q.product_id === p.id);
  db = applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: 1 }), [quant.id], { date });
  assert.deepEqual(holding(db, own.id), ['ready', [[2, 1]]]);
  assert.deepEqual(holding(db, other.id), ['waiting', [[2, null]]]);
});

test('a done quantity raised on a delivery frees the reservations it takes', () => {
  const q = goods();
  const done = forced(received(q.db, q.id, 4), q.id, 1);
  const waiting = reserved(done.db, [{ product_id: q.id, qty: 3 }]);
  const db = correctDoneQuantities(waiting.db, pick(waiting.db, done.id), [3]);
  assert.equal(read(db, 'product', q.id).qty_available, 1);
  assert.deepEqual(holding(db, waiting.id), ['ready', [[3, 1]]]);
});

test('a reservation already short before the move is not freed further, and stock taken elsewhere frees nothing', () => {
  const p = goods();
  const shelf = create(p.db, 'stock.location', { name: 'Freed shelf', usage: 'internal' });
  let db = received(shelf.db, p.id, 2);
  db = received(db, p.id, 2, {}, { location_dest_id: shelf.id });
  const held = reserved(db, [{ product_id: p.id, qty: 2 }]);
  // Taken from a location the delivery does not reserve from: it keeps its stock.
  const away = create(held.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: shelf.id, move_ids: [{ product_id: p.id, qty: 3, quantity: 3 }] });
  db = run(away.db, 'stock.picking', away.id, 'Validate', [], { backorder: false, date });
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === p.id && q.location_id === shelf.id).quantity, -1);
  assert.deepEqual(holding(db, held.id), ['ready', [[2, null]]]);

  // A delivery already short of its stock (here taken by the valuation primitive, which frees nothing) is not freed
  // further by a move that takes none of its stock.
  const short = deliver(db, p.id, 1, { date, reference: 'Behind its back' }).db;
  assert.equal(reservationShortfall(short, p.id, 1), 1);
  const again = create(short, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: shelf.id, move_ids: [{ product_id: p.id, qty: 1, quantity: 1 }] });
  const after = run(again.db, 'stock.picking', again.id, 'Validate', [], { backorder: false, date });
  assert.deepEqual(holding(after, held.id), ['ready', [[2, null]]]);
});

test('sync: a delivery that frees another reservation is repeated on the server', () => {
  const p = goods();
  const base = received(p.db, p.id, 3);
  const held = reserved(base, [{ product_id: p.id, qty: 3 }]);
  const next = forced(held.db, p.id, 2).db;
  const synced = sync(held.db, next);
  assert.equal(read(synced, 'product', p.id).qty_available, 1);
  assert.deepEqual(holding(synced, held.id), ['ready', [[3, 1]]]);
});

test('sync: a scrap and a count that free reservations are accepted by the server', () => {
  const p = goods();
  const base = received(p.db, p.id, 3);
  const held = reserved(base, [{ product_id: p.id, qty: 3 }]);
  const scrap = create(held.db, 'stock.scrap', { product_id: p.id, scrap_qty: 1 });
  const scrapped = validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id), date);
  assert.deepEqual(holding(sync(scrap.db, scrapped), held.id), ['ready', [[3, 2]]]);

  const quant = search(scrapped, 'stock.quant').find((q) => q.product_id === p.id);
  const counting = write(scrapped, 'stock.quant', quant.id, { inventory_quantity: 1 });
  const counted = applyInventory(counting, [quant.id], { date });
  assert.deepEqual(holding(sync(counting, counted), held.id), ['ready', [[3, 1]]]);
});

test('manufacturing consumes beyond the free stock: a delivery gives up its reservation, and an MO gives up its components', () => {
  const comp = goods();
  const fin = create(comp.db, 'product', { name: 'Freed finished', type: 'goods', cost: 0, qty_available: 0 });
  const bom = create(fin.db, 'mrp.bom', { name: 'Freed BoM', product_id: fin.id, product_qty: 1, components: [{ product_id: comp.id, qty: 1 }] });
  let db = received(bom.db, comp.id, 4);
  const held = reserved(db, [{ product_id: comp.id, qty: 3 }]);
  const mo = create(held.db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 3 });
  db = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  assert.equal(read(db, 'mrp.production', mo.id).components_availability, 'waiting');
  // Three consumed of four, three of them reserved: the delivery keeps the one unit left.
  const made = produce(db, read(db, 'mrp.production', mo.id)).db;
  assert.equal(read(made, 'product', comp.id).qty_available, 1);
  assert.deepEqual(holding(made, held.id), ['ready', [[3, 1]]]);

  // A delivery taking the components an MO reserved: the MO waits for them again; one that still finds them stays.
  const big = create(bom.db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 3, date_start: '2035-03-01' });
  db = confirmMo(received(big.db, comp.id, 4), read(big.db, 'mrp.production', big.id));
  const small = create(db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 1, date_start: '2035-01-01' });
  db = confirmMo(small.db, read(small.db, 'mrp.production', small.id));
  assert.deepEqual([big.id, small.id].map((id) => read(db, 'mrp.production', id).components_availability), ['available', 'available']);
  db = forced(db, comp.id, 2).db;
  assert.deepEqual([big.id, small.id].map((id) => read(db, 'mrp.production', id).components_availability), ['waiting', 'available']);
});

test('a rental pickup frees the reservations it takes', () => {
  const p = goods();
  const held = reserved(received(p.db, p.id, 3), [{ product_id: p.id, qty: 3 }]);
  const rental = create(held.db, 'sale.rental', { partner_id: 1, product_id: p.id, qty: 2, pickup_date: '2035-01-10', return_date: '2035-01-15', state: 'reserved' });
  const db = run(rental.db, 'sale.rental', rental.id, 'Pickup');
  assert.deepEqual(holding(db, held.id), ['ready', [[3, 1]]]);
});

test('sync: a manufacturing order that frees reservations is accepted by the server', () => {
  const p = goods();
  const held = reserved(received(p.db, p.id, 1), [{ product_id: p.id, qty: 1 }]);
  const fin = create(held.db, 'product', { name: 'Freed synced', type: 'goods', cost: 0, qty_available: 0 });
  const bom = create(fin.db, 'mrp.bom', { name: 'Freed synced BoM', product_id: fin.id, product_qty: 1, components: [{ product_id: p.id, qty: 1 }] });
  const mo = create(bom.db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 1 });
  const confirmed = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  const made = produce(confirmed, read(confirmed, 'mrp.production', mo.id)).db;
  const maker = { ...STOCK, apps: ['inventory', 'manufacturing', 'accounting'], allowed: writableModelsForApps(['inventory', 'manufacturing', 'accounting']), readOnly: null };
  assert.deepEqual(holding(sync(confirmed, made, maker), held.id), ['waiting', [[1, null]]]);
});

test('a lot taken frees only the delivery that holds that lot; one holding another lot keeps it', () => {
  const p = goods({ tracking: 'lot' });
  let db = received(p.db, p.id, 2, { lot_name: 'L1' });
  db = received(db, p.id, 2, { lot_name: 'L2' });
  const early = reserved(db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-01-05' });
  const late = reserved(early.db, [{ product_id: p.id, qty: 2 }], { scheduled_date: '2035-01-20' });
  const lotOf = (d, t) => pick(d, t.id).move_ids.map((l) => [l.lot_name ?? null, l.qty, l.auto_qty ?? null]);
  assert.deepEqual([lotOf(late.db, early), lotOf(late.db, late)], [[['L1', 2, null]], [['L2', 2, null]]]);
  // L1 shipped by a quantity the user set: the later delivery holds L2, which was not taken, and keeps it; the one
  // that held L1 finds nothing free and waits.
  db = forced(late.db, p.id, 2, { lot_name: 'L1' }).db;
  assert.equal(pick(db, late.id).state, 'ready');
  assert.deepEqual(lotOf(db, late), [['L2', 2, null]]);
  assert.equal(pick(db, early.id).state, 'waiting');
  assert.equal(reservationShortfall(db, p.id, 1), 0);
});

test('stock taken from one shelf frees only the lines on that shelf; the transfer keeps the other shelf', () => {
  const p = goods();
  const stock = defaultStockLocationId(p.db, 1);
  const a = create(p.db, 'stock.location', { name: 'Freed shelf A', usage: 'internal', parent_id: stock });
  const b = create(a.db, 'stock.location', { name: 'Freed shelf B', usage: 'internal', parent_id: stock });
  let db = received(b.db, p.id, 3, {}, { location_dest_id: a.id });
  db = received(db, p.id, 2, {}, { location_dest_id: b.id });
  const early = reserved(db, [{ product_id: p.id, qty: 1 }], { scheduled_date: '2035-01-05' });
  const late = reserved(early.db, [{ product_id: p.id, qty: 4 }], { scheduled_date: '2035-01-20' });
  const places = (d, t) => pick(d, t.id).move_ids.map((l) => [l.location_id ?? null, l.qty, l.auto_qty ?? null]);
  assert.deepEqual(places(late.db, early), [[a.id, 1, null]]);
  assert.deepEqual(places(late.db, late), [[a.id, 2, null], [b.id, 2, null]]);
  // Shelf A emptied: both deliveries lose what they held there, but the later one keeps shelf B, which the earlier one
  // cannot take from it when it reserves again.
  const away = create(late.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: a.id, move_ids: [{ product_id: p.id, qty: 3, quantity: 3 }] });
  db = run(away.db, 'stock.picking', away.id, 'Validate', [], { backorder: false, date });
  assert.equal(pick(db, early.id).state, 'waiting');
  assert.equal(pick(db, late.id).state, 'ready');
  assert.deepEqual(places(db, late), [[null, 2, 0], [b.id, 2, 2]]);
  assert.equal(reservationShortfall(db, p.id, 1), 0);
});

test('a line the user set stays theirs when another product of its transfer is freed, and is not freed later', () => {
  const p = goods();
  const other = create(p.db, 'product', { name: 'Set by hand', type: 'goods', cost: 5, qty_available: 0, cost_method: 'fifo', valuation: 'real_time' });
  let db = received(received(other.db, p.id, 2), other.id, 2);
  const both = reserved(db, [{ product_id: p.id, qty: 2 }, { product_id: other.id, qty: 2 }]);
  // The user sets the second line to its whole demand.
  db = write(both.db, 'stock.picking', both.id, { move_ids: pick(both.db, both.id).move_ids.map((l, i) => (i === 1 ? { ...l, quantity: 2 } : l)) });
  db = forced(db, p.id, 2).db;
  assert.deepEqual(holding(db, both.id), ['ready', [[2, 0], [2, null]]]);
  assert.equal(pick(db, both.id).move_ids[1].quantity, 2);
  // Its product taken in turn: the line the user set is left alone, as Odoo leaves a picked move line.
  db = forced(db, other.id, 2).db;
  assert.deepEqual(holding(db, both.id), ['ready', [[2, 0], [2, null]]]);
  assert.equal(pick(db, both.id).move_ids[1].quantity, 2);
});
