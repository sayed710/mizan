// Package buttons, counts and edits made offline by an inventory-only user, then applied on the server.
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyInventory, moveQuantStock } from './models/quant.js';
import { replayCount } from './syncStockCounts.js';
import { applyDiff, diffDb } from './sync.js';

const run = (db, model, id, label, values, options) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), values, options).db;
const KEEPER = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const sync = (base, next) => applyDiff(base, diffDb(base, next), KEEPER);
const stock = (db, prod) => search(db, 'stock.quant').filter((q) => q.product_id === prod && q.quantity).map((q) => [q.location_id, q.package_id, q.quantity]);

const receipt = (db, loc, move_ids) => create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: loc, move_ids });

/** Five units received into one package. */
function setup() {
  const base = ensureMainWarehouse(seed());
  const loc = search(base, 'stock.warehouse').find((w) => w.code === 'WH').lot_stock_id;
  const shelf = create(base, 'stock.location', { name: 'Shelf B', parent_id: loc, usage: 'internal' });
  const prod = create(shelf.db, 'product', { name: 'Packed', type: 'goods', cost_method: 'fifo', valuation: 'real_time', cost: 10, weight: 2, qty_available: 0 });
  const rec = create(prod.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: loc, move_ids: [{ product_id: prod.id, qty: 5 }] });
  const db = run(run(rec.db, 'stock.picking', rec.id, 'Put in Pack', {}), 'stock.picking', rec.id, 'Validate');
  return { db, loc, shelf: shelf.id, prod: prod.id, pkg: read(db, 'stock.picking', rec.id).move_ids[0].result_package_id };
}

test('Unpack and Move survive the server replay', () => {
  const { db, loc, shelf, prod, pkg } = setup();
  assert.deepEqual(stock(sync(db, run(db, 'stock.quant.package', pkg, 'Unpack')), prod), [[loc, null, 5]]);
  const moved = sync(db, run(db, 'stock.quant.package', pkg, 'Move', { location_dest_id: shelf }));
  assert.deepEqual(stock(moved, prod), [[shelf, pkg, 5]]);
  assert.equal(read(moved, 'stock.quant.package', pkg).location_id, shelf);
});

test('a package is not moved to the location it is already in', () => {
  const { db, loc, pkg } = setup();
  assert.throws(() => run(db, 'stock.quant.package', pkg, 'Move', { location_dest_id: loc }), /already in this location/);
});

test('a count up and a count down of a packed quant stay in the package, replayed too', () => {
  const { db, loc, prod, pkg } = setup();
  const quant = search(db, 'stock.quant').find((q) => q.package_id === pkg);
  for (const counted of [7, 3]) {
    const next = applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: counted }), [quant.id]);
    assert.deepEqual(stock(sync(db, next), prod), [[loc, pkg, counted]]);
    const count = search(next, 'stock.picking').at(-1);
    const layer = search(next, 'stock.valuation.layer').at(-1);
    assert.deepEqual(stock(replayCount(db, { count, inbound: counted > 5, layer }), prod), [[loc, pkg, counted]]);
  }
});

test('a reserved whole package of which only a part is done arrives loose', () => {
  const { db: base, loc, shelf, prod, pkg } = setup();
  const move = create(base, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: loc, location_dest_id: shelf, move_ids: [{ product_id: prod, qty: 5 }] });
  let db = run(move.db, 'stock.picking', move.id, 'Mark as Todo');
  const { move_ids } = read(db, 'stock.picking', move.id);
  assert.equal(move_ids[0].result_package_id, pkg);
  db = write(db, 'stock.picking', move.id, { move_ids: move_ids.map((l) => ({ ...l, quantity: 2 })) });
  db = run(db, 'stock.picking', move.id, 'Validate', undefined, { backorder: true });
  assert.deepEqual(stock(db, prod), [[loc, pkg, 3], [shelf, null, 2]]);
});

test('a package is edited from its form and on the server; its old content is not', () => {
  const { db, prod, pkg } = setup();
  const edited = write(db, 'stock.quant.package', pkg, { ...read(db, 'stock.quant.package', pkg), shipping_weight: 4 });
  assert.equal(read(sync(db, edited), 'stock.quant.package', pkg).shipping_weight, 4);
  assert.throws(() => write(db, 'stock.quant.package', pkg, { content: [{ product_id: prod, qty: 1 }] }), /Legacy package fields/);
});

test('every app that handles transfers may create their packages', () => {
  assert.ok(writableModelsForApps(['manufacturing']).has('stock.quant.package'));
});

test('smart buttons that count records name an existing model', () => {
  const broken = Object.entries(models).flatMap(([name, def]) => (Array.isArray(def.form?.smart) ? def.form.smart : [])
    .filter((s) => !s.value && !s.valueField && !models[s.model])
    .map((s) => `${name}: ${s.label}`));
  assert.deepEqual(broken, []);
});

test('stock never enters a package that does not exist', () => {
  const { db, loc, prod } = setup();
  assert.throws(() => receipt(db, loc, [{ product_id: prod, qty: 1, result_package_id: 999 }]), /package does not exist/);
  assert.throws(() => moveQuantStock(db, [{ product_id: prod, location_id: loc, package_id: 999, qty: 1 }], 1), /package does not exist/);
  assert.throws(() => create(db, 'stock.quant', { product_id: prod, location_id: loc, package_id: 999, quantity: 0 }), /package does not exist/);
});

test('an entered zero is not packed', () => {
  const { db, loc, prod } = setup();
  const zero = receipt(db, loc, [{ product_id: prod, qty: 4, quantity: 0 }]);
  assert.throws(() => run(zero.db, 'stock.picking', zero.id, 'Put in Pack', {}), /Enter the done quantities/);
  const mixed = receipt(db, loc, [{ product_id: prod, qty: 4, quantity: 0 }, { product_id: prod, qty: 3 }]);
  const packed = run(mixed.db, 'stock.picking', mixed.id, 'Put in Pack', {});
  assert.deepEqual(read(packed, 'stock.picking', mixed.id).move_ids.map((l) => [l.quantity, Boolean(l.result_package_id)]), [[0, false], [3, true]]);
});

test('a package with old free-text contents is not an empty destination', () => {
  const { db, loc, prod } = setup();
  const old = create(db, 'stock.quant.package', { name: 'OLD', content: [{ product_id: prod, qty: 2 }] });
  const rec = receipt(old.db, loc, [{ product_id: prod, qty: 1 }]);
  assert.throws(() => run(rec.db, 'stock.picking', rec.id, 'Put in Pack', { package_id: old.id }), /Select an empty package/);
});

test('the shipping weight counts what a reused package already holds, once', () => {
  const { db, loc, shelf, prod, pkg } = setup();
  const more = receipt(db, loc, [{ product_id: prod, qty: 2, result_package_id: pkg }]);
  assert.equal(read(more.db, 'stock.picking', more.id).shipping_weight, 14);
  const whole = create(db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: loc, location_dest_id: shelf, move_ids: [{ product_id: prod, qty: 5, package_id: pkg, result_package_id: pkg }] });
  assert.equal(read(whole.db, 'stock.picking', whole.id).shipping_weight, 10);
  assert.equal(read(run(whole.db, 'stock.picking', whole.id, 'Validate'), 'stock.picking', whole.id).shipping_weight, 10);
});

test('consumption without a package leaves reserved packages alone and never blocks a loose reservation', () => {
  const { db: base, loc, prod, pkg } = setup();
  const loose = receipt(base, loc, [{ product_id: prod, qty: 5 }]);
  const stocked = run(loose.db, 'stock.picking', loose.id, 'Validate');
  for (const [package_id, left] of [[pkg, [[loc, pkg, 5]]], [null, [[loc, pkg, 5]]]]) {
    const out = create(stocked, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: loc, move_ids: [{ product_id: prod, qty: 5, package_id }] });
    const consumed = moveQuantStock(out.db, [{ product_id: prod, location_id: loc, qty: 5 }], -1);
    assert.deepEqual(stock(consumed, prod), left);
    const layered = { ...consumed, records: { ...consumed.records, 'stock.valuation.layer': [] } };
    assert.deepEqual(stock(run(layered, 'stock.picking', out.id, 'Validate'), prod), []);
  }
});
