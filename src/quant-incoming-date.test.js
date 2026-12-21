import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFilters, create, groupRecords, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { arrivalOrder } from './models/location-strategy.js';
import { today } from './models/common.js';

const wh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', id)).db;
const quantsOf = (db, product) => search(db, 'stock.quant').filter((q) => q.product_id === product);
const at = (db, product, location) => quantsOf(db, product).find((q) => q.location_id === location);
const OLD = '2026-01-05T08:30:00.000Z';

function receive(db, product, location, qty) {
  const receipt = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: location, move_ids: [{ product_id: product, qty }] });
  return validate(receipt.db, receipt.id);
}

function setup() {
  const db = ensureMainWarehouse(seed());
  const w = wh(db);
  const product = create(db, 'product', { name: 'Dated goods', type: 'goods', qty_available: 0, cost: 2 });
  const shelf = create(product.db, 'stock.location', { name: 'Shelf 9', parent_id: w.lot_stock_id });
  return { db: shelf.db, w, product: product.id, shelf: shelf.id };
}

test('goods that come in date their quant with the Incoming Date, and the quant shows its warehouse', () => {
  const { db, w, product } = setup();
  const before = Date.now();
  const received = receive(db, product, w.lot_stock_id, 5);
  const q = at(received, product, w.lot_stock_id);
  assert.match(q.in_date, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(Date.parse(q.in_date) >= before - 1000 && Date.parse(q.in_date) <= Date.now() + 1000);
  assert.equal(q.warehouse_id, w.id);
  // More of the same goods joining stock keep the oldest date (Odoo min of the incoming dates), and FIFO order is kept.
  const dated = write(received, 'stock.quant', q.id, { in_date: OLD });
  const more = receive(dated, product, w.lot_stock_id, 2);
  assert.equal(at(more, product, w.lot_stock_id).quantity, 7);
  assert.equal(at(more, product, w.lot_stock_id).in_date, OLD);
  assert.equal(arrivalOrder(at(more, product, w.lot_stock_id)), arrivalOrder(q));
});

test('goods moved between places carry their Incoming Date; an emptied quant takes the date of what comes next', () => {
  const { db, w, product, shelf } = setup();
  let next = receive(db, product, w.lot_stock_id, 4);
  next = write(next, 'stock.quant', at(next, product, w.lot_stock_id).id, { in_date: OLD });
  const move = create(next, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: w.lot_stock_id, location_dest_id: shelf, move_ids: [{ product_id: product, qty: 3 }] });
  next = validate(move.db, move.id);
  const moved = at(next, product, shelf);
  assert.equal(moved.quantity, 3);
  assert.equal(moved.in_date, OLD);
  assert.equal(moved.warehouse_id, w.id, 'a shelf inside the warehouse belongs to it');
  assert.equal(arrivalOrder(moved), arrivalOrder(at(next, product, w.lot_stock_id)));
  // The stock location's quant is emptied: new goods there are a new arrival.
  const out = create(next, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w.lot_stock_id, move_ids: [{ product_id: product, qty: 1 }] });
  next = validate(out.db, out.id);
  assert.equal(at(next, product, w.lot_stock_id).quantity, 0);
  next = receive(next, product, w.lot_stock_id, 2);
  assert.ok(at(next, product, w.lot_stock_id).in_date > OLD);
});

test('a quant saved before the Incoming Date gets one when goods arrive; leaving stock keeps the date', () => {
  const { db, w, product } = setup();
  let next = receive(db, product, w.lot_stock_id, 3);
  const q = at(next, product, w.lot_stock_id);
  const legacy = { ...next, records: { ...next.records, 'stock.quant': next.records['stock.quant'].map((r) => (r.id === q.id ? { ...r, in_date: undefined } : r)) } };
  assert.equal(models['stock.quant'].filters.flat().find((f) => f.id === 'in_date_month').fn(read(legacy, 'stock.quant', q.id)), false);
  next = receive(legacy, product, w.lot_stock_id, 1);
  assert.ok(at(next, product, w.lot_stock_id).in_date);
  const dated = write(next, 'stock.quant', q.id, { in_date: OLD });
  const out = create(dated, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w.lot_stock_id, move_ids: [{ product_id: product, qty: 1 }] });
  assert.equal(at(validate(out.db, out.id), product, w.lot_stock_id).in_date, OLD);
});

test('unpacking a package keeps the Incoming Date of its goods', () => {
  const { db, w, product } = setup();
  const pkg = create(db, 'stock.quant.package', { name: 'PACK-IN-DATE', company_id: 1 });
  const receipt = create(pkg.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: w.lot_stock_id, move_ids: [{ product_id: product, qty: 2, result_package_id: pkg.id }] });
  let next = validate(receipt.db, receipt.id);
  const packed = quantsOf(next, product).find((q) => q.package_id === pkg.id);
  next = write(next, 'stock.quant', packed.id, { in_date: OLD });
  const unpack = models['stock.quant.package'].form.buttons.find((b) => b.label === 'Unpack');
  next = unpack.run(next, read(next, 'stock.quant.package', pkg.id)).db;
  const loose = quantsOf(next, product).find((q) => !q.package_id && q.quantity > 0);
  assert.equal(loose.quantity, 2);
  assert.equal(loose.in_date, OLD);
});

test('Physical Inventory lists, filters and groups quants by Incoming Date and warehouse as Odoo does', () => {
  const { db, w, product } = setup();
  const received = receive(db, product, w.lot_stock_id, 5);
  const def = models['stock.quant'];
  assert.equal(def.fields.in_date.type, 'datetime');
  assert.equal(def.fields.in_date.readonly, true);
  assert.ok(def.list.includes('in_date') && def.list.includes('warehouse_id'));
  assert.equal(def.fields.in_date.optional, 'hide');
  assert.ok(def.groupBys.includes('warehouse_id') && def.groupBys.includes('in_date'));
  const q = at(received, product, w.lot_stock_id);
  const old = write(received, 'stock.quant', q.id, { in_date: OLD });
  const rows = quantsOf(received, product);
  assert.deepEqual(applyFilters('stock.quant', rows, ['in_date_month'], received).map((r) => r.id), [q.id]);
  assert.deepEqual(applyFilters('stock.quant', rows, ['in_date_year'], received).map((r) => r.id), [q.id]);
  assert.deepEqual(applyFilters('stock.quant', quantsOf(old, product), ['in_date_month'], old), today().startsWith('2026-01') ? [read(old, 'stock.quant', q.id)] : []);
  // Grouping by Incoming Date groups by month; by warehouse it needs more than one warehouse.
  assert.deepEqual(groupRecords(old, 'stock.quant', quantsOf(old, product), 'in_date').map((g) => g.key), ['2026-01']);
  assert.deepEqual(groupRecords(received, 'stock.quant', rows, 'warehouse_id').map((g) => g.key), [w.id]);
  assert.equal(def.fields.warehouse_id.groupByWhen(received), false);
  const second = create(received, 'stock.warehouse', { name: 'Second', code: 'WH2' });
  assert.equal(def.fields.warehouse_id.groupByWhen(second.db), true);
  // A location outside any warehouse has none.
  const loose = create(received, 'stock.location', { name: 'Yard', usage: 'internal' });
  assert.equal(def.fields.warehouse_id.compute({ location_id: loose.id }, loose.db), null);
});
