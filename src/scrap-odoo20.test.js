import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { validateScrap } from './models/mrp.js';
import { applyDiff, diffDb } from './sync.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const STOCK_USER = {
  isAdmin: false,
  author: 'Keeper',
  apps: ['inventory'],
  allowed: writableModelsForApps(['inventory']),
  readOnly: readOnlyForApps(['inventory']),
};

test('D1-D2: scrap reason tags, legacy reason readable, transfer Scrap button and Scraps smart button, with lots', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const tag = create(db, 'stock.scrap.reason.tag', { name: 'Broken', sequence: 5, color: 2 });
  const shelf = create(tag.db, 'stock.location', { name: 'Shelf A', parent_id: w.lot_stock_id, usage: 'internal' });
  const prod = create(shelf.db, 'product', { name: 'Glass Vase', type: 'goods', tracking: 'lot', valuation: 'manual_periodic', cost: 15 });
  db = prod.db;

  // Receive into Shelf A (done receipt).
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', location_dest_id: shelf.id, move_ids: [{ product_id: prod.id, qty: 10, lot_name: 'V-1' }] });
  db = run(rec.db, 'stock.picking', rec.id, 'Validate').db;

  // Smart button hidden when transfer has no scraps.
  const scrapsSmart = models['stock.picking'].form.smart.find((s) => s.label === 'Scraps');
  assert.ok(scrapsSmart);
  assert.equal(scrapsSmart.when(read(db, 'stock.picking', rec.id), db), false);

  // Scrap button on done receipt opens prefilled draft scrap.
  assert.equal(button('stock.picking', 'Scrap').when(read(db, 'stock.picking', rec.id)), true);
  const fromRec = run(db, 'stock.picking', rec.id, 'Scrap');
  db = fromRec.db;
  const scrap1Id = Number(fromRec.go.split('/').pop());
  const s1 = read(db, 'stock.scrap', scrap1Id);
  assert.equal(s1.picking_id, rec.id);
  assert.equal(s1.location_id, shelf.id);
  assert.equal(s1.lot_name, 'V-1');
  assert.equal(read(db, 'stock.location', s1.scrap_location_id).name, 'Scrap');

  db = write(db, 'stock.scrap', scrap1Id, { scrap_qty: 2, scrap_reason_tag_ids: [tag.id] });
  const beforeUserSync = db;
  db = run(db, 'stock.scrap', scrap1Id, 'Validate').db;
  assert.equal(scrapsSmart.when(read(db, 'stock.picking', rec.id), db), true);
  assert.equal(search(db, 'stock.lot').find((l) => l.name === 'V-1').qty, 8);
  assert.equal(search(db, 'stock.quant').find((q) => q.location_id === shelf.id && q.product_id === prod.id).quantity, 8);

  // Inventory-only user sync replay.
  const synced = applyDiff(beforeUserSync, diffDb(beforeUserSync, db), STOCK_USER);
  assert.equal(read(synced, 'stock.scrap', scrap1Id).state, 'done');
  assert.deepEqual(read(synced, 'stock.scrap', scrap1Id).scrap_reason_tag_ids, [tag.id]);

  // Scrap from a ready delivery.
  const del = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 1, location_id: shelf.id, state: 'ready', move_ids: [{ product_id: prod.id, qty: 4, lot_name: 'V-1' }] });
  const fromDel = run(del.db, 'stock.picking', del.id, 'Scrap');
  const scrap2Id = Number(fromDel.go.split('/').pop());
  let db2 = write(fromDel.db, 'stock.scrap', scrap2Id, { scrap_qty: 1 });
  db2 = run(db2, 'stock.scrap', scrap2Id, 'Validate').db;
  assert.equal(search(db2, 'stock.lot').find((l) => l.name === 'V-1').qty, 7);

  // Old record with free-text reason stays readable.
  const legacy = create(db2, 'stock.scrap', { product_id: prod.id, scrap_qty: 1, lot_name: 'V-1', location_id: shelf.id, reason: 'Legacy water damage' });
  assert.equal(read(legacy.db, 'stock.scrap', legacy.id).reason, 'Legacy water damage');
});

test('D3: scrapping more than available at the location warns with the available quantity, and scraps anyway once confirmed', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const shelf = create(db, 'stock.location', { name: 'Shelf B', parent_id: w.lot_stock_id, usage: 'internal' });
  const prod = create(shelf.db, 'product', { name: 'Mug', type: 'goods', cost: 5 });
  const r1 = create(prod.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', location_dest_id: w.lot_stock_id, move_ids: [{ product_id: prod.id, qty: 10 }] });
  const r2 = create(run(r1.db, 'stock.picking', r1.id, 'Validate').db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', location_dest_id: shelf.id, move_ids: [{ product_id: prod.id, qty: 3 }] });
  db = run(r2.db, 'stock.picking', r2.id, 'Validate').db;

  const sc = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: 5, location_id: shelf.id });
  // Odoo's Insufficient Quantity To Scrap warning: declining keeps the draft, confirming scraps and the shelf goes negative.
  const asked = [];
  globalThis.confirm = (message) => { asked.push(message); return false; };
  try {
    const kept = validateScrap(sc.db, read(sc.db, 'stock.scrap', sc.id));
    assert.equal(read(kept, 'stock.scrap', sc.id).state, 'draft');
    assert.match(asked[0], /^Mug: Insufficient Quantity To Scrap\. The scrap of 5 is more than the 3 at .*Shelf B\. Scrap anyway\?$/);
  } finally { delete globalThis.confirm; }
  assert.equal(read(validateScrap(sc.db, read(sc.db, 'stock.scrap', sc.id), undefined, { confirmInsufficient: false }), 'stock.scrap', sc.id).state, 'draft');
  const scrapped = validateScrap(sc.db, read(sc.db, 'stock.scrap', sc.id), undefined, { confirmInsufficient: true });
  assert.equal(read(scrapped, 'stock.scrap', sc.id).state, 'done');
  assert.equal(search(scrapped, 'stock.quant').filter((q) => q.product_id === prod.id && q.location_id === shelf.id).reduce((s, q) => s + q.quantity, 0), -2);

  // Quantity must be positive.
  const zeroSc = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: 0, location_id: shelf.id });
  assert.throws(() => validateScrap(zeroSc.db, read(zeroSc.db, 'stock.scrap', zeroSc.id)), /positive/i);
  const negSc = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: -2, location_id: shelf.id });
  assert.throws(() => validateScrap(negSc.db, read(negSc.db, 'stock.scrap', negSc.id)), /positive/i);

  // Tracked product requires a lot/serial number.
  const trackedProd = create(db, 'product', { name: 'Tracked Jar', type: 'goods', tracking: 'lot', cost: 5 });
  const rTracked = create(trackedProd.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', location_dest_id: shelf.id, move_ids: [{ product_id: trackedProd.id, qty: 4, lot_name: 'JAR-1' }] });
  const trackedDb = run(rTracked.db, 'stock.picking', rTracked.id, 'Validate').db;
  const noLotSc = create(trackedDb, 'stock.scrap', { product_id: trackedProd.id, scrap_qty: 1, location_id: shelf.id });
  assert.throws(() => validateScrap(noLotSc.db, read(noLotSc.db, 'stock.scrap', noLotSc.id)), /lot\/serial/i);
});

test('D4: should_replenish creates a draft internal transfer when source differs from warehouse stock, and does nothing when equal', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const shelf = create(db, 'stock.location', { name: 'Shelf R', parent_id: w.lot_stock_id, usage: 'internal' });
  const prod = create(shelf.db, 'product', { name: 'Plate', type: 'goods', cost: 8 });
  const r1 = create(prod.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', location_dest_id: w.lot_stock_id, move_ids: [{ product_id: prod.id, qty: 5 }] });
  const r2 = create(run(r1.db, 'stock.picking', r1.id, 'Validate').db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', location_dest_id: shelf.id, move_ids: [{ product_id: prod.id, qty: 4 }] });
  db = run(r2.db, 'stock.picking', r2.id, 'Validate').db;

  // Same location as warehouse stock: should_replenish does nothing.
  const sameBefore = search(db, 'stock.picking').length;
  const scSame = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: 1, location_id: w.lot_stock_id, should_replenish: true });
  db = validateScrap(scSame.db, read(scSame.db, 'stock.scrap', scSame.id));
  assert.equal(search(db, 'stock.picking').length, sameBefore + 1, 'only the scrap movement picking was created');

  // Different location: creates draft internal transfer from WH/Stock to Shelf R.
  const scDiff = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: 2, location_id: shelf.id, should_replenish: true });
  db = validateScrap(scDiff.db, read(scDiff.db, 'stock.scrap', scDiff.id));
  const scrapRec = read(db, 'stock.scrap', scDiff.id);
  const replenish = search(db, 'stock.picking').find((p) => p.state === 'draft' && p.origin === scrapRec.name);
  assert.ok(replenish, 'draft replenishment transfer created');
  assert.equal(replenish.picking_type, 'internal');
  assert.equal(replenish.location_id, w.lot_stock_id);
  assert.equal(replenish.location_dest_id, shelf.id);
  assert.equal(replenish.move_ids[0].product_id, prod.id);
  assert.equal(replenish.move_ids[0].qty, 2);
});

test('D5: a scrap below the second warehouse is replenished from that warehouse stock', () => {
  const stock = create(seed(), 'stock.location', { name: 'WH2 Stock', usage: 'internal', company_id: 1 });
  const made = create(stock.db, 'stock.warehouse', { name: 'Second', code: 'WH2', company_id: 1, lot_stock_id: stock.id });
  const second = read(made.db, 'stock.warehouse', made.id);
  const shelf = create(made.db, 'stock.location', { name: 'Shelf 2', usage: 'internal', company_id: 1, parent_id: second.lot_stock_id });
  const prod = create(shelf.db, 'product', { name: 'Second Lamp', type: 'goods', cost: 2, qty_available: 0 });
  let db = create(prod.db, 'stock.quant', { product_id: prod.id, location_id: shelf.id, quantity: 5, company_id: 1 }).db;
  db = write(db, 'product', prod.id, { qty_available: 5 });
  const scrap = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: 2, location_id: shelf.id, should_replenish: true });
  const after = validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id));
  const refill = search(after, 'stock.picking').find((p) => p.state === 'draft' && p.location_dest_id === shelf.id);
  assert.equal(refill.location_id, second.lot_stock_id);
});
