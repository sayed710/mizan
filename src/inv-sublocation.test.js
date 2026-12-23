// Stock kept on the shelves below a location: reservation, delivery and returns as measured on Odoo 20.
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { freeQty, quantReservationMap, reservePicking, returnPicking } from './models/picking.js';
import { moveQuantStock } from './models/quant.js';
import { valuationProductLayers } from './models/valuation.js';
import { getForecast } from './models/orderpoint-forecast.js';
import { translate } from './i18n.js';
import { applyDiff, diffDb } from './sync.js';

const press = (db, id, label, opts = {}) => models['stock.picking'].form.buttons.find((b) => b.label === label && (!b.when || b.when(read(db, 'stock.picking', id), db))).run(db, read(db, 'stock.picking', id), undefined, opts).db;
const validate = (db, id, opts) => press(db, id, 'Validate', opts);
const placeName = (db, id) => read(db, 'stock.location', id).name.split('/').at(-1);
const at = (db, product_id) => Object.fromEntries(search(db, 'stock.quant').filter((q) => q.product_id === product_id && Math.abs(q.quantity) > 1e-8).map((q) => [placeName(db, q.location_id), q.quantity]));
const pick = (db, id) => read(db, 'stock.picking', id);
/** What each line of a partly reserved transfer holds. */
const held = (db, id) => pick(db, id).move_ids.map((l) => [l.location_id ? placeName(db, l.location_id) : null, l.quantity]);
const places = (db, id) => pick(db, id).move_ids.map((l) => [l.location_id ? placeName(db, l.location_id) : null, l.qty]);

/** Shelves A (with A1 below it) and B under WH/Stock, and an empty product. */
function env(values = {}) {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const stock = wh.lot_stock_id;
  const a = create(db, 'stock.location', { name: 'A', parent_id: stock, usage: 'internal' });
  const a1 = create(a.db, 'stock.location', { name: 'A1', parent_id: a.id, usage: 'internal' });
  const b = create(a1.db, 'stock.location', { name: 'B', parent_id: stock, usage: 'internal' });
  const p = create(b.db, 'product', { name: 'Shelved', type: 'goods', qty_available: 0, cost: 10, ...values });
  db = p.db;
  const outside = search(db, 'stock.location').find((l) => l.usage === 'customer')?.id ?? null;
  const supplier = search(db, 'stock.location').find((l) => l.usage === 'supplier')?.id ?? null;
  return { db, wh, stock, a: a.id, a1: a1.id, b: b.id, p: p.id, outside, supplier };
}
const receive = (e, db, lines) => {
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_id: e.supplier, location_dest_id: e.stock, move_ids: lines.map((l) => ({ product_id: e.p, ...l })) });
  return { db: validate(r.db, r.id), id: r.id };
};
const transfer = (e, db, qty, vals = {}, line = {}) => {
  const r = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: e.stock, location_dest_id: e.outside, move_ids: [{ product_id: e.p, qty, ...line }], ...vals });
  return { db: reservePicking(r.db, pick(r.db, r.id)), id: r.id };
};

test('a delivery from Stock reserves its shelves in the order the goods came, one line per place', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }]);
  db = receive(e, db, [{ qty: 3, location_dest_id: e.a1 }]).db;
  db = receive(e, db, [{ qty: 2 }]).db;
  const d = transfer(e, db, 8);
  assert.equal(pick(d.db, d.id).state, 'ready');
  assert.equal(pick(d.db, d.id).location_id, e.stock);
  assert.deepEqual(places(d.db, d.id), [['B', 4], ['A1', 3], ['Stock', 1]]);
  assert.equal(freeQty(d.db, e.p), 1);
  // A1 is fully reserved, so nothing is left to take from A.
  const second = transfer(e, d.db, 1, { location_id: e.a });
  assert.equal(pick(second.db, second.id).state, 'waiting');
  const done = validate(second.db, d.id);
  assert.deepEqual(at(done, e.p), { Stock: 1 });
  assert.equal(read(done, 'product', e.p).qty_available, 1);
});

test('goods keep their arrival when moved, and an emptied place starts a new one', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 2, location_dest_id: e.b }]);
  db = receive(e, db, [{ qty: 2, location_dest_id: e.a }]).db;
  const moved = transfer(e, db, 2, { picking_type: 'internal', location_id: e.b, location_dest_id: e.a1 });
  db = validate(moved.db, moved.id);
  db = receive(e, db, [{ qty: 2, location_dest_id: e.b }]).db;
  const d = transfer(e, db, 6);
  assert.deepEqual(places(d.db, d.id), [['A1', 2], ['A', 2], ['B', 2]]);
});

test('a source without shelves keeps its lines as they were', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }]);
  const d = transfer(e, db, 3, { location_id: e.b });
  assert.deepEqual(pick(d.db, d.id).move_ids, [{ product_id: e.p, qty: 3 }]);
  assert.deepEqual(at(validate(d.db, d.id), e.p), { B: 1 });
});

test('unreserving and a backorder give back one line for the whole quantity', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }, { qty: 3, location_dest_id: e.a1 }]);
  const d = transfer(e, db, 7);
  db = press(d.db, d.id, 'Unreserve');
  assert.deepEqual(pick(db, d.id).move_ids, [{ product_id: e.p, qty: 7 }]);
  db = press(db, d.id, 'Check Availability');
  assert.deepEqual(places(db, d.id), [['B', 4], ['A1', 3]]);
  // One done from each place: what is left is one demand, reserved again where the goods are.
  db = write(db, 'stock.picking', d.id, { move_ids: pick(db, d.id).move_ids.map((l) => ({ ...l, quantity: 1 })) });
  db = validate(db, d.id, { backorder: true });
  const bo = search(db, 'stock.picking').find((x) => x.backorder_id === d.id);
  assert.equal(bo.state, 'ready');
  assert.deepEqual(places(db, bo.id), [['B', 3], ['A1', 2]]);
  assert.deepEqual(at(validate(db, bo.id), e.p), {});
});

test('a line holds only the stock of its own source location', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }, { qty: 3, location_dest_id: e.a1 }]);
  const d = transfer(e, db, 3, {}, { location_id: e.a });
  assert.deepEqual(places(d.db, d.id), [['A1', 3]]);
  const over = write(d.db, 'stock.picking', d.id, { move_ids: [{ ...pick(d.db, d.id).move_ids[0], qty: 5 }] });
  // Left at its demand, the line ships only what is reserved: nothing is reserved elsewhere, so it is told to set its quantity.
  assert.throws(() => validate(over, d.id), (err) => /Not enough stock for Shelved in A1: set the quantity to ship beyond the stock on hand/.test(err.message) && translate(err.message, 'ar') !== err.message);
  // Set to more than A1 holds, none of it reserved by another transfer: A1 goes negative, as in Odoo 20.
  const forcedOver = write(over, 'stock.picking', d.id, { move_ids: [{ ...pick(over, d.id).move_ids[0], quantity: 5 }] });
  assert.deepEqual(at(validate(forcedOver, d.id), e.p), { B: 4, A1: -2 });
  // Set at A1, where another transfer holds all the stock: it ships, and that transfer gives the stock up and reserves
  // again what is free (Odoo's _free_reservation, then _action_assign): B's units, as Unreserve would.
  const rival = transfer(e, d.db, 2, {}, { location_id: e.a1 });
  const forced = write(rival.db, 'stock.picking', rival.id, { move_ids: [{ product_id: e.p, qty: 2, quantity: 2, location_id: e.a1 }] });
  const taken = validate(forced, rival.id, { backorder: false });
  assert.deepEqual(at(taken, e.p), { B: 4, A1: 1 });
  assert.deepEqual([pick(taken, d.id).state, places(taken, d.id)], ['ready', [['B', 3]]]);
  // The stock of another open line is not free for one without a place.
  const rest = transfer(e, d.db, 5);
  assert.deepEqual(held(rest.db, rest.id), [['B', 4], [null, 0]]);
  const map = quantReservationMap(d.db, e.p, 1);
  assert.deepEqual(search(d.db, 'stock.quant').filter((q) => map.get(q.id) > 0).map((q) => q.location_id), [e.a1]);
});

test('a return leaves from the shelf its receipt used, whatever other stock there is', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 10, location_dest_id: e.b }]);
  const r = receive(e, db, [{ qty: 3, location_dest_id: e.a1 }, { qty: 2, location_dest_id: e.a }]);
  const back = returnPicking(r.db, pick(r.db, r.id));
  assert.equal(pick(back.db, back.id).location_id, e.stock);
  assert.deepEqual(places(back.db, back.id), [['A1', 3], ['A', 2]]);
  assert.deepEqual(at(validate(back.db, back.id), e.p), { B: 10 });
  // Moved off the shelf since: the return cannot take other stock instead.
  const moved = transfer(e, r.db, 3, { picking_type: 'internal', location_id: e.a1, location_dest_id: e.b });
  db = validate(moved.db, moved.id);
  const late = returnPicking(db, pick(db, r.id));
  assert.deepEqual(held(late.db, late.id), [['A1', 0], ['A', 2]]);
});

test('a delivery from shelves comes back to Stock', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }, { qty: 3, location_dest_id: e.a1 }]);
  const d = transfer(e, db, 7);
  const done = validate(d.db, d.id);
  const back = returnPicking(done, pick(done, d.id));
  assert.equal(pick(back.db, back.id).location_dest_id, e.stock);
  assert.deepEqual(at(validate(back.db, back.id), e.p), { Stock: 7 });
});

test('lots and packages on shelves keep their place', () => {
  const e = env({ tracking: 'lot' });
  const pack = create(e.db, 'stock.quant.package', { name: 'PK-1' });
  const { db } = receive(e, pack.db, [{ qty: 4, lot_name: 'L1', location_dest_id: e.b }, { qty: 3, lot_name: 'L1', location_dest_id: e.a1, result_package_id: pack.id }]);
  const d = transfer(e, db, 7);
  assert.deepEqual(pick(d.db, d.id).move_ids.map((l) => [l.location_id, l.lot_name, l.package_id ?? null]), [[e.b, 'L1', null], [e.a1, 'L1', pack.id]]);
  const done = validate(d.db, d.id);
  assert.deepEqual(at(done, e.p), {});
  // Taking the package alone finds it on its shelf.
  const one = transfer(e, db, 3, {}, { package_id: pack.id });
  assert.deepEqual(places(one.db, one.id), [['A1', 3]]);
  assert.deepEqual(at(validate(one.db, one.id), e.p), { B: 4 });
});

test('pick then ship: shelves are picked, and the shipment leaves from Output', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }, { qty: 3, location_dest_id: e.a1 }]);
  db = write(db, 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship' });
  db = createOrderTransfers(db, { type: 'outgoing', partner_id: 1, origin: 'T', lines: [{ product_id: e.p, qty: 7 }], warehouse_id: e.wh.id });
  const [first, ...later] = search(db, 'stock.picking').filter((x) => x.origin === 'T').sort((x, y) => x.id - y.id);
  assert.deepEqual(later, [], 'the shipment is pushed once the pick is done');
  assert.deepEqual(places(db, first.id), [['B', 4], ['A1', 3]]);
  db = write(db, 'stock.picking', first.id, { move_ids: first.move_ids.map((l) => ({ ...l, quantity: 2 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, pick(db, first.id), undefined, { backorder: true }).db;
  const second = search(db, 'stock.picking').find((x) => x.move_orig_picking_id === first.id);
  assert.equal(second.location_id, e.wh.wh_output_stock_loc_id);
  assert.deepEqual(pick(db, second.id).move_ids.map(({ qty, location_id }) => [qty, location_id]), [[4, undefined]]);
  db = validate(db, second.id);
  assert.deepEqual(at(db, e.p), { B: 2, A1: 1 });
});

test('callers that only know Stock take its own goods first, then its shelves', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }]);
  db = receive(e, db, [{ qty: 2 }]).db;
  db = moveQuantStock(db, [{ product_id: e.p, qty: 3 }], -1);
  assert.deepEqual(at(db, e.p), { B: 3 });
  // Beyond what Stock and its shelves hold, Stock itself goes negative (Odoo 20).
  assert.deepEqual(at(moveQuantStock(db, [{ product_id: e.p, qty: 4 }], -1), e.p), { Stock: -1 });
});

test('a line source outside the transfer source or of another company is refused, also on sync', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }]);
  const d = transfer(e, db, 2, { location_id: e.a });
  const forged = { ...d.db, records: { ...d.db.records, 'stock.picking': d.db.records['stock.picking'].map((x) => (x.id === d.id ? { ...x, move_ids: [{ ...x.move_ids[0], location_id: e.b }] } : x)) } };
  assert.throws(() => applyDiff(d.db, diffDb(d.db, forged), { isAdmin: true, author: 'Admin' }), /Line source must be within the transfer source/);
  assert.throws(() => write(d.db, 'stock.picking', d.id, { move_ids: [{ product_id: e.p, qty: 2, location_id: e.b }] }), /Line source must be within the transfer source/);
});

test('the server accepts a delivery taken from shelves', () => {
  const e = env({ valuation: 'real_time', cost_method: 'fifo' });
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.b }, { qty: 3, location_dest_id: e.a1 }]);
  const d = transfer(e, db, 6);
  const next = validate(d.db, d.id);
  const synced = applyDiff(db, diffDb(db, next), { isAdmin: true, author: 'Admin' });
  assert.deepEqual(at(synced, e.p), { A1: 1 });
});

test('random receipts, moves, deliveries and returns: nothing is lost and what is reserved can always leave', () => {
  let state = 7;
  const rnd = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n); };
  for (let round = 0; round < 12; round += 1) {
    const e = env();
    const spots = [e.stock, e.a, e.a1, e.b];
    let { db } = e;
    let expected = 0;
    for (let step = 0; step < 14; step += 1) {
      const kind = rnd(4), qty = 1 + rnd(6);
      if (kind === 0) { db = receive(e, db, [{ qty, location_dest_id: spots[rnd(4)] }, { qty: 1, location_dest_id: spots[rnd(4)] }]).db; expected += qty + 1; }
      if (kind === 1) db = transfer(e, db, qty, { location_id: spots[rnd(4)] }).db;
      if (kind === 2) db = transfer(e, db, qty, { picking_type: 'internal', location_id: spots[rnd(4)], location_dest_id: spots[rnd(4)] }).db;
      const ready = search(db, 'stock.picking').filter((x) => x.state === 'ready' && x.move_ids.some((l) => l.product_id === e.p));
      if (kind === 3 && ready.length) {
        const target = ready[rnd(ready.length)];
        db = validate(db, target.id);
        if (target.picking_type === 'outgoing') expected -= target.move_ids.reduce((s, l) => s + (l.quantity ?? l.qty), 0);
      }
      const quants = search(db, 'stock.quant').filter((q) => q.product_id === e.p);
      const held = quantReservationMap(db, e.p, 1);
      assert.ok(quants.every((q) => q.quantity >= -1e-8 && held.get(q.id) <= q.quantity + 1e-8), `round ${round} step ${step}`);
      assert.equal(quants.reduce((s, q) => s + q.quantity, 0), expected, `round ${round} step ${step}`);
    }
    for (const p of search(db, 'stock.picking').filter((x) => x.state === 'ready' && x.move_ids.some((l) => l.product_id === e.p))) db = validate(db, p.id);
  }
});

test('a moved part keeps the arrival of the goods it took, not of older goods left on a shelf', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 2, location_dest_id: e.b }]);
  db = receive(e, db, [{ qty: 2, location_dest_id: e.a }]).db;
  db = receive(e, db, [{ qty: 2 }]).db;
  // The newest goods, those of Stock itself, go to A1: they must still leave last.
  const moved = create(db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: e.stock, location_dest_id: e.a1, move_ids: [{ product_id: e.p, qty: 2, location_id: e.stock }] });
  db = validate(moved.db, moved.id);
  assert.deepEqual(at(db, e.p), { B: 2, A: 2, A1: 2 });
  const d = transfer(e, db, 6);
  assert.deepEqual(places(d.db, d.id), [['B', 2], ['A', 2], ['A1', 2]]);
});

test('a line on Stock leaves the goods of a shelf to the line on that shelf', () => {
  const e = env();
  let { db } = receive(e, e.db, [{ qty: 3, location_dest_id: e.a }]);
  db = receive(e, db, [{ qty: 3, location_dest_id: e.b }]).db;
  db = receive(e, db, [{ qty: 2 }]).db;
  const lines = [{ product_id: e.p, qty: 5, location_id: e.stock }, { product_id: e.p, qty: 3, location_id: e.a }];
  const d = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: e.stock, location_dest_id: e.outside, move_ids: lines });
  assert.deepEqual(at(validate(d.db, d.id), e.p), {});
  const again = reservePicking(d.db, pick(d.db, d.id));
  assert.deepEqual(places(again, d.id), [['Stock', 2], ['B', 3], ['A', 3]]);
});

test('a line place is checked when the transfer names none', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 3 }]);
  const outside = create(db, 'stock.location', { name: 'Elsewhere', usage: 'internal', parent_id: e.wh.view_location_id });
  const line = (vals) => [{ product_id: e.p, qty: 1, ...vals }];
  assert.throws(() => create(outside.db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: line({ location_id: outside.id }) }), /Line source must be within the transfer source/);
  assert.throws(() => create(outside.db, 'stock.picking', { picking_type: 'incoming', state: 'draft', move_ids: line({ location_dest_id: outside.id }) }), /Line destination must be within the transfer destination/);
  assert.ok(create(outside.db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: line({ location_id: e.a }) }).id);
});

test('the valuation of one shelf lists the moves of that shelf only', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.a }, { qty: 5, location_dest_id: e.b }]);
  const d = transfer(e, db, 6);
  const done = validate(d.db, d.id);
  const shelf = (locationId) => valuationProductLayers(done, e.p, { locationId }).map((l) => l.quantity);
  assert.deepEqual(shelf(e.a), [4, -4]);
  assert.deepEqual(shelf(e.b), [5, -2]);
  assert.deepEqual(shelf(e.stock), [4, 5, -4, -2]);
  const layer = search(done, 'stock.valuation.layer').find((l) => l.picking_id === d.id);
  const { id: _id, ...copy } = layer;
  assert.throws(() => create(done, 'stock.valuation.layer', { ...copy, location_id: e.a1 }), /one the transfer uses/);
});

test('the forecast of a shelf counts what leaves it', () => {
  const e = env();
  const { db } = receive(e, e.db, [{ qty: 4, location_dest_id: e.a }]);
  const d = transfer(e, db, 3);
  assert.equal(getForecast(d.db, { product_id: e.p, location_id: e.a, company_id: 1 }), 1);
  assert.equal(getForecast(d.db, { product_id: e.p, location_id: e.b, company_id: 1 }), 0);
});

test('a scrap of a receipt starts from a shelf that still holds the goods', () => {
  const e = env();
  const r = receive(e, e.db, [{ qty: 4, location_dest_id: e.a }, { qty: 5, location_dest_id: e.b }]);
  const from = (db) => models['stock.scrap'].createDefaults(db, { picking_id: r.id, product_id: e.p }).location_id;
  assert.equal(from(r.db), e.a);
  const first = transfer(e, r.db, 4);
  const emptied = validate(first.db, first.id);
  assert.equal(from(emptied), e.b);
  assert.equal(models['stock.scrap'].onchange({ picking_id: r.id, product_id: e.p }, 'product_id', emptied).location_id, e.b);
  const rest = transfer(e, emptied, 5);
  assert.equal(from(validate(rest.db, rest.id)), e.stock);
});
