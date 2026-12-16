import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { applyInventory } from './models/quant.js';
import { receive } from './models/valuation.js';
import { today } from './models/common.js';
import { applyDiff, assignIds, diffDb } from './sync.js';

const STOCK_USER = {
  isAdmin: false,
  author: 'Keeper',
  apps: ['inventory'],
  allowed: writableModelsForApps(['inventory']),
  readOnly: readOnlyForApps(['inventory']),
};
const ADMIN = { isAdmin: true, author: 'Admin' };
const sync = (base, next, user = ADMIN) => applyDiff(base, diffDb(base, next), user);
const run = (db, model, id, label, answers, options) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), answers, options).db;
const patch = (db, model, id, change) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? change(r) : r)) } });
const lotByName = (db, productId, name) => search(db, 'stock.lot').find((l) => l.product_id === productId && l.name === name);
const layersOf = (db, productId) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === productId);

function setupProduct(vals = {}) {
  const base = seed();
  return create(base, 'product', {
    name: 'Sync Lot Widget',
    type: 'goods',
    tracking: 'lot',
    lot_valuated: true,
    cost: 10,
    cost_method: 'average',
    valuation: 'real_time',
    qty_available: 0,
    ...vals,
  });
}

test('E1-E2: inventory-only user receives, delivers, counts and scraps a lot-valued product through applyDiff even when server lot IDs differ', () => {
  const p = setupProduct();
  const partner = search(p.db, 'res.partner')[0].id;
  const po = create(p.db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p.id, qty: 10, price_unit: 12, tax: 0 }] });
  let base = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const pick = search(base, 'stock.picking').find((pk) => pk.purchase_id === po.id);
  base = write(base, 'stock.picking', pick.id, { move_ids: [{ ...pick.move_ids[0], lot_name: 'L-1' }] });
  // Advance stock.lot sequence on server so client and server assign different lot IDs.
  const serverBase = { ...base, seq: { ...base.seq, 'stock.lot': (base.seq['stock.lot'] ?? 0) + 50 } };

  let next = run(base, 'stock.picking', pick.id, 'Validate');
  const del = create(next, 'stock.picking', { picking_type: 'outgoing', state: 'ready', partner_id: partner, move_ids: [{ product_id: p.id, qty: 3, lot_name: 'L-1' }] });
  next = run(del.db, 'stock.picking', del.id, 'Validate');
  const q = search(next, 'stock.quant').find((row) => row.product_id === p.id && row.lot_id === lotByName(next, p.id, 'L-1').id);
  next = applyInventory(write(next, 'stock.quant', q.id, { inventory_quantity: 9 }), [q.id], { date: today() });
  const sc = create(next, 'stock.scrap', { product_id: p.id, scrap_qty: 2, lot_id: lotByName(next, p.id, 'L-1').id, lot_name: 'L-1' });
  next = run(sc.db, 'stock.scrap', sc.id, 'Validate');

  // Even without remapping client lot IDs, replay on server creates a different lot ID and matches by lot name.
  const directSynced = sync(serverBase, next, STOCK_USER);
  assert.equal(lotByName(directSynced, p.id, 'L-1').qty, 7);

  // With assignIds, the server assigns its own higher lot ID and all layers/quants/scraps follow it.
  const assigned = assignIds(serverBase, diffDb(base, next));
  const synced = applyDiff(serverBase, assigned.diff, STOCK_USER);
  const serverLot = lotByName(synced, p.id, 'L-1');
  assert.notEqual(serverLot.id, lotByName(next, p.id, 'L-1').id);
  assert.equal(serverLot.qty, 7);
  assert.equal(serverLot.total_value, 84);
  assert.ok(layersOf(synced, p.id).every((l) => l.lot_id === serverLot.id));
});

test('E2: admin changes a lot cost and switches lot_valuated, replayed through applyDiff', () => {
  const p = setupProduct({ cost_method: 'average', lot_valuated: false, cost: 10 });
  const partner = search(p.db, 'res.partner')[0].id;
  const po1 = create(p.db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p.id, qty: 4, price_unit: 10, tax: 0 }] });
  let db = run(po1.db, 'purchase.order', po1.id, 'Confirm Order');
  const pk1 = search(db, 'stock.picking').find((pk) => pk.purchase_id === po1.id);
  db = run(write(db, 'stock.picking', pk1.id, { move_ids: [{ ...pk1.move_ids[0], lot_name: 'A' }] }), 'stock.picking', pk1.id, 'Validate');

  const po2 = create(db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p.id, qty: 6, price_unit: 20, tax: 0 }] });
  db = run(po2.db, 'purchase.order', po2.id, 'Confirm Order');
  const pk2 = search(db, 'stock.picking').find((pk) => pk.purchase_id === po2.id);
  db = run(write(db, 'stock.picking', pk2.id, { move_ids: [{ ...pk2.move_ids[0], lot_name: 'B' }] }), 'stock.picking', pk2.id, 'Validate');

  // Switch lot_valuated ON and sync
  const switchedOn = write(db, 'product', p.id, { lot_valuated: true });
  db = sync(db, switchedOn, ADMIN);
  assert.equal(lotByName(db, p.id, 'A').cost, 10);
  assert.equal(lotByName(db, p.id, 'B').cost, 20);

  // Edit lot A cost to 25 and sync
  const lotEdited = write(db, 'stock.lot', lotByName(db, p.id, 'A').id, { cost: 25 });
  db = sync(db, lotEdited, ADMIN);
  assert.equal(lotByName(db, p.id, 'A').total_value, 100);
  assert.equal(read(db, 'product', p.id).cost, 22);

  // Switch lot_valuated OFF and sync
  const switchedOff = write(db, 'product', p.id, { lot_valuated: false });
  db = sync(db, switchedOff, ADMIN);
  assert.equal(read(db, 'product', p.id).lot_valuated, false);
});

test('E3: forged lot cost, forged layer lot, and forged lot_valuated are refused by applyDiff', () => {
  const p = setupProduct({ cost_method: 'average', lot_valuated: true, cost: 10 });
  const lotA = create(p.db, 'stock.lot', { name: 'A', product_id: p.id });
  const lotB = create(lotA.db, 'stock.lot', { name: 'B', product_id: p.id });
  const base = receive(lotB.db, p.id, 5, 10, { date: today(), lot_id: lotA.id });
  const partner = search(base, 'res.partner')[0].id;

  // Forged lot cost alongside a receipt
  const rec = create(base, 'stock.picking', { picking_type: 'incoming', state: 'ready', partner_id: partner, move_ids: [{ product_id: p.id, qty: 5, lot_name: 'A' }] });
  const validRec = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const forgedLotCost = patch(validRec, 'stock.lot', lotA.id, (l) => ({ ...l, cost: 99 }));
  assert.throws(() => sync(rec.db, forgedLotCost, STOCK_USER), /does not match/);

  // Forged lot cost without revaluation layer
  const forgedDirectLotCost = patch(base, 'stock.lot', lotA.id, (l) => ({ ...l, cost: 99 }));
  assert.throws(() => sync(base, forgedDirectLotCost, STOCK_USER), /does not match/);

  // Forged layer lot_id on a new layer (pointing to lotB instead of lotA)
  const newLayer = layersOf(validRec, p.id).at(-1);
  const forgedLayerLot = patch(validRec, 'stock.valuation.layer', newLayer.id, (l) => ({ ...l, lot_id: lotB.id }));
  assert.throws(() => sync(rec.db, forgedLayerLot, STOCK_USER), /does not match/);

  // Forged lot_id on an existing layer
  const oldLayer = layersOf(base, p.id)[0];
  const forgedOldLayerLot = patch(base, 'stock.valuation.layer', oldLayer.id, (l) => ({ ...l, lot_id: lotB.id }));
  assert.throws(() => sync(base, forgedOldLayerLot, ADMIN), /cannot be changed/);

  // Forged lot_valuated value without server revaluation
  const forgedToggle = patch(base, 'product', p.id, (prod) => ({ ...prod, lot_valuated: false }));
  assert.throws(() => sync(base, forgedToggle, ADMIN), /does not match/);
});
