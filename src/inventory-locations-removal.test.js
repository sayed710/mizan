import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, setActiveCompany } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse, ensureWarehouseLocations, planTransfers } from './models/warehouse.js';
import { quantReservationMap } from './models/picking.js';
import { removalStrategy } from './models/location-strategy.js';
import { applyDiff, diffDb } from './sync.js';
import { migrate } from './migrations.js';
import { addDays, today } from './models/common.js';

const wh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const loc = (db, id) => read(db, 'stock.location', id);
const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', id)).db;
const removal = (db, method) => search(db, 'product.removal').find((r) => r.method === method).id;

test('new partner locations are Vendor and Customer locations; stored Vendors/Customers view locations keep working', () => {
  const db = ensureMainWarehouse(seed());
  const w = wh(db);
  const [receipt] = planTransfers(db, w.id, 'incoming', [{ product_id: 7, qty: 1 }]);
  const [delivery] = planTransfers(db, w.id, 'outgoing', [{ product_id: 7, qty: 1 }]);
  assert.deepEqual([loc(db, receipt.location_id).usage, loc(db, receipt.location_id).name], ['supplier', 'Vendors']);
  assert.deepEqual([loc(db, delivery.location_dest_id).usage, loc(db, delivery.location_dest_id).name], ['customer', 'Customers']);
  // A database stored before these usages holds Vendors/Customers as view locations: they are still the partner locations.
  const legacy = { ...db, records: { ...db.records, 'stock.location': db.records['stock.location'].map((l) => (['supplier', 'customer'].includes(l.usage) ? { ...l, usage: 'view' } : l)) } };
  assert.equal(planTransfers(legacy, w.id, 'incoming', [{ product_id: 7, qty: 1 }])[0].location_id, receipt.location_id);
  assert.equal(planTransfers(legacy, w.id, 'outgoing', [{ product_id: 7, qty: 1 }]).at(-1).location_dest_id, delivery.location_dest_id);
  assert.strictEqual(ensureWarehouseLocations(legacy, w.id), legacy, 'no second Vendors/Customers location is created');
  // A production location is a location type of its own.
  const production = create(db, 'stock.location', { name: 'Production', usage: 'production' });
  assert.equal(loc(production.db, production.id).usage, 'production');
  assert.ok(models['stock.location'].fields.usage.options.some(([v]) => v === 'production'));
});

test('full location name, warehouse and company of a location', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const shelf = create(db, 'stock.location', { name: 'Shelf 1', parent_id: w.lot_stock_id });
  db = shelf.db;
  assert.equal(loc(db, shelf.id).complete_name, 'WH/Stock/Shelf 1');
  assert.equal(loc(db, shelf.id).display_name, 'WH/Stock/Shelf 1');
  // Mizan stores warehouse locations with their path in the name; the full name does not repeat it.
  assert.equal(loc(db, w.lot_stock_id).complete_name, 'WH/Stock');
  assert.equal(loc(db, shelf.id).warehouse_id, w.id);
  assert.equal(loc(db, w.lot_stock_id).warehouse_id, w.id);
  const vendors = search(db, 'stock.location').find((l) => l.usage === 'supplier');
  assert.equal(vendors.warehouse_id, null);
  assert.equal(loc(db, shelf.id).company_id, 1);
  assert.equal(loc(db, shelf.id).active, true);
  assert.throws(() => write(db, 'stock.location', shelf.id, { company_id: 2 }), /forbidden/);
  assert.throws(() => write(db, 'stock.location', w.lot_stock_id, { parent_id: shelf.id }), /cycle/);
  const company = createCompany(db, { name: 'Other company' });
  assert.throws(() => create(company.db, 'stock.location', { name: 'Elsewhere', parent_id: w.lot_stock_id, company_id: company.id }), /same company/);
});

test('archiving and converting locations: warehouse locations and stocked locations are protected, children follow', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const area = create(db, 'stock.location', { name: 'Area', parent_id: w.lot_stock_id });
  const bin = create(area.db, 'stock.location', { name: 'Bin', parent_id: area.id });
  db = bin.db;
  assert.throws(() => write(db, 'stock.location', w.lot_stock_id, { active: false }), /used by warehouse/);
  db = write(db, 'stock.location', area.id, { active: false });
  assert.equal(loc(db, bin.id).active, false, 'children are archived with their parent');
  db = write(db, 'stock.location', area.id, { active: true });
  assert.equal(loc(db, bin.id).active, true, 'and restored with it');
  // Stock in a child blocks archiving the parent and converting the location.
  const receipt = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: bin.id, move_ids: [{ product_id: 7, qty: 2 }] });
  db = validate(receipt.db, receipt.id);
  assert.ok(search(db, 'stock.quant').some((q) => q.location_id === bin.id && q.quantity === 2));
  assert.throws(() => write(db, 'stock.location', area.id, { active: false }), /still contain products/);
  assert.throws(() => write(db, 'stock.location', bin.id, { usage: 'view' }), /cannot be changed to view/);
  assert.throws(() => write(db, 'stock.location', bin.id, { usage: 'transit' }), /can't be converted/);
  // Barcodes are unique per company; replenishment locations cannot nest.
  db = write(db, 'stock.location', area.id, { barcode: 'AREA' });
  assert.throws(() => write(db, 'stock.location', bin.id, { barcode: 'AREA' }), /unique per company/);
  db = write(db, 'stock.location', w.lot_stock_id, { replenish_location: true });
  assert.throws(() => write(db, 'stock.location', bin.id, { replenish_location: true }), /replenish location/);
  const transit = create(db, 'stock.location', { name: 'Transit', usage: 'transit', replenish_location: true });
  assert.equal(loc(transit.db, transit.id).replenish_location, false, 'only internal locations are replenished');
  // The server enforces the same rules on a synced change.
  const forged = { ...db, records: { ...db.records, 'stock.location': db.records['stock.location'].map((l) => (l.id === area.id ? { ...l, active: false } : l)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: false }), /still contain products/);
});

// Three lots of 3 received in the order A, B, C; A expires in 30 days, B in 10, C has no date.
function stocked() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const product = create(db, 'product', { name: 'Lot goods', type: 'goods', tracking: 'lot', qty_available: 0, cost: 4 });
  db = product.db;
  for (const [lot_name, expiration_date] of [['A', addDays(today(), 30)], ['B', addDays(today(), 10)], ['C', null]]) {
    const receipt = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: w.lot_stock_id, move_ids: [{ product_id: product.id, qty: 3, lot_name, expiration_date }] });
    db = validate(receipt.db, receipt.id);
  }
  // A ready delivery of 4 with no lot chosen yet: the removal strategy decides which lots it holds.
  const delivery = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w.lot_stock_id, move_ids: [{ product_id: product.id, qty: 4 }] });
  return { db: delivery.db, w, product: product.id, delivery: delivery.id };
}
const held = (db, product) => {
  const map = quantReservationMap(db, product, 1);
  return Object.fromEntries(search(db, 'stock.quant').filter((q) => q.product_id === product && q.lot_id).map((q) => [read(db, 'stock.lot', q.lot_id).name, map.get(q.id) || 0]));
};

test('removal strategies order reservation: FIFO by default, LIFO, FEFO, closest, with category over location', () => {
  const { db, w, product } = stocked();
  assert.equal(removalStrategy(db, product, w.lot_stock_id), 'fifo');
  assert.deepEqual(held(db, product), { A: 3, B: 1, C: 0 });
  const lifo = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'lifo') });
  assert.deepEqual(held(lifo, product), { A: 0, B: 1, C: 3 });
  assert.equal(read(lifo, 'stock.quant', search(lifo, 'stock.quant').find((q) => q.product_id === product && q.lot_id && read(lifo, 'stock.lot', q.lot_id).name === 'C').id).reserved_quantity, 3);
  // A strategy on a parent location applies to the locations under it.
  const root = loc(db, w.lot_stock_id).parent_id;
  const inherited = write(db, 'stock.location', root, { removal_strategy_id: removal(db, 'fefo') });
  assert.equal(removalStrategy(inherited, product, w.lot_stock_id), 'fefo');
  assert.deepEqual(held(inherited, product), { A: 1, B: 3, C: 0 });
  // Closest Location is disabled without bin quants and falls back to FIFO on old records.
  const closest = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'closest') });
  assert.deepEqual(held(closest, product), { A: 3, B: 1, C: 0 });
  // The category's forced strategy wins over the location's.
  const category = create(lifo, 'product.category', { name: 'Perishables', removal_strategy_id: removal(db, 'fefo') });
  const forced = write(category.db, 'product', product, { categ_id: category.id });
  assert.equal(removalStrategy(forced, product, w.lot_stock_id), 'fefo');
  assert.deepEqual(held(forced, product), { A: 1, B: 3, C: 0 });
  // Least Packages needs quants in packages; without them it takes the FIFO order.
  const least = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'least_packages') });
  assert.deepEqual(held(least, product), { A: 3, B: 1, C: 0 });
});

test('FEFO uses the lot removal date, falls back to the expiration date, and is FIFO without dates', () => {
  const { db, w, product } = stocked();
  const fefo = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'fefo') });
  const lots = Object.fromEntries(search(fefo, 'stock.lot').filter((l) => l.product_id === product).map((l) => [l.name, l.id]));
  // Hook for lot expiry dates: a lot's own removal date wins over the expiration dates.
  const removalDated = { ...fefo, records: { ...fefo.records, 'stock.lot': fefo.records['stock.lot'].map((l) => (l.id === lots.C ? { ...l, removal_date: addDays(today(), 1) } : l)) } };
  assert.deepEqual(held(removalDated, product), { A: 0, B: 1, C: 3 });
  const undated = { ...fefo, records: { ...fefo.records, 'stock.lot': fefo.records['stock.lot'].map((l) => (l.product_id === product ? { ...l, expiration_date: null } : l)) } };
  assert.deepEqual(held(undated, product), { A: 3, B: 1, C: 0 });
  // Delivering the lot FEFO reserved works through validation.
  const chosen = write(fefo, 'stock.picking', search(fefo, 'stock.picking').find((p) => p.picking_type === 'outgoing' && p.state === 'ready' && p.move_ids[0].product_id === product).id,
    { move_ids: [{ product_id: product, qty: 3, lot_name: 'B' }, { product_id: product, qty: 1, lot_name: 'A' }] });
  const picking = search(chosen, 'stock.picking').find((p) => p.picking_type === 'outgoing' && p.move_ids[0]?.product_id === product);
  const done = validate(chosen, picking.id);
  assert.equal(read(done, 'stock.lot', lots.B).qty, 0);
  assert.equal(read(done, 'stock.lot', lots.A).qty, 2);
});

test('a category stored with the legacy removal strategy selection is migrated and can be cleared to inherit', () => {
  const { db, w, product } = stocked();
  const category = create(db, 'product.category', { name: 'Legacy LIFO', removal_strategy: 'lifo' });
  const withProd = write(write(category.db, 'product', product, { categ_id: category.id }), 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'fefo') });
  const next = migrate({ ...withProd, schema_version: 111 });
  assert.equal(read(next, 'product.category', category.id).removal_strategy_id, 2);
  assert.equal(read(next, 'product.category', category.id).removal_strategy, undefined);
  assert.equal(removalStrategy(next, product, w.lot_stock_id), 'lifo');
  assert.deepEqual(held(next, product), { A: 0, B: 1, C: 3 });
  const cleared = write(next, 'product.category', category.id, { removal_strategy_id: null });
  assert.equal(removalStrategy(cleared, product, w.lot_stock_id), 'fefo');
  assert.deepEqual(held(cleared, product), { A: 1, B: 3, C: 0 });
  assert.ok(models['product.category'].form.tabs.find((t) => t.label === 'Inventory').fields.includes('removal_strategy_id'));
});

test('removal strategies are shared master data visible in every company', () => {
  const db = seed();
  const company = createCompany(db, { name: 'Second' });
  setActiveCompany(company.id);
  try {
    assert.deepEqual(search(company.db, 'product.removal').map((r) => r.method), ['fifo', 'lifo', 'closest', 'least_packages', 'fefo']);
    const located = create(company.db, 'stock.location', { name: 'Second stock', removal_strategy_id: 2 });
    assert.equal(read(located.db, 'product.removal', loc(located.db, located.id).removal_strategy_id).name, 'Last In First Out (LIFO)');
  } finally { setActiveCompany(null); }
  assert.throws(() => create(db, 'product.removal', { name: 'Custom', method: 'custom' }), /read-only/);
});
