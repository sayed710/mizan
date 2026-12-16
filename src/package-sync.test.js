// Package buttons, counts and edits made offline by an inventory-only user, then applied on the server.
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyInventory } from './models/quant.js';
import { replayCount } from './syncStockCounts.js';
import { applyDiff, diffDb } from './sync.js';

const run = (db, model, id, label, values, options) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), values, options).db;
const KEEPER = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const sync = (base, next) => applyDiff(base, diffDb(base, next), KEEPER);
const stock = (db, prod) => search(db, 'stock.quant').filter((q) => q.product_id === prod && q.quantity).map((q) => [q.location_id, q.package_id, q.quantity]);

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
