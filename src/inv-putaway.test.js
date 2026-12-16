import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { reservePicking, returnPicking, validatePicking } from './models/picking.js';
import { transferQuants } from './models/quant.js';
import { lineDestination } from './models/putaway.js';
import { openPickingScrap } from './models/scrap.js';
import { lotTraceability } from './models/lot-trace.js';
import { getForecast } from './models/orderpoint-forecast.js';
import { confirmBatch, validateBatch } from './models/batch.js';
import { translate } from './i18n.js';

const wh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const loc = (db, id) => read(db, 'stock.location', id);
const validate = (db, id, opts = {}) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', id), undefined, opts).db;
const runBtn = (db, model, id, label, values, opts) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), values, opts).db;
const quantsFor = (db, prodId) => search(db, 'stock.quant').filter((q) => q.product_id === prodId && (Number(q.quantity) || 0) > 0);

function baseEnv() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const stockId = w.lot_stock_id;
  const c1 = create(db, 'stock.location', { name: 'C1', parent_id: stockId, usage: 'internal' });
  const c2 = create(c1.db, 'stock.location', { name: 'C2', parent_id: stockId, usage: 'internal' });
  const other = create(c2.db, 'stock.location', { name: 'Other', parent_id: w.view_location_id, usage: 'internal' });
  const cat = create(other.db, 'product.category', { name: 'Electronics' });
  const subCat = create(cat.db, 'product.category', { name: 'Phones', parent_id: cat.id });
  const prod = create(subCat.db, 'product', { name: 'Phone X', type: 'goods', categ_id: subCat.id, qty_available: 0, cost: 10, weight: 0 });
  return { db: prod.db, whId: w.id, viewId: w.view_location_id, stockId, c1: c1.id, c2: c2.id, other: other.id, parentCat: cat.id, subCat: subCat.id, prodId: prod.id };
}

test('storage category, putaway rule, location field, menus, smart buttons, and transfer line UI definitions', () => {
  const { db, stockId, c1, other, prodId, subCat } = baseEnv();

  // Schema errors on stock.storage.category
  assert.throws(() => create(db, 'stock.storage.category', { max_weight: 0 }), /Storage Category is required/);
  assert.throws(() => create(db, 'stock.storage.category', { name: 'Neg', max_weight: -0.5 }), /Max weight should be a positive number\./);
  assert.throws(() => create(db, 'stock.storage.category', {
    name: 'ZeroCap', product_capacity_ids: [{ product_id: prodId, quantity: 0 }],
  }), /Quantity should be a positive number\./);
  assert.throws(() => create(db, 'stock.storage.category', {
    name: 'DupProd', product_capacity_ids: [{ product_id: prodId, quantity: 5 }, { product_id: prodId, quantity: 3 }],
  }), /Multiple capacity rules for one product\./);
  const pt = create(db, 'stock.package.type', { name: 'Pallet' });
  assert.throws(() => create(pt.db, 'stock.storage.category', {
    name: 'ZeroPkg', package_capacity_ids: [{ package_type_id: pt.id, quantity: 0 }],
  }), /Quantity should be a positive number\./);
  assert.throws(() => create(pt.db, 'stock.storage.category', {
    name: 'DupPkg', package_capacity_ids: [{ package_type_id: pt.id, quantity: 2 }, { package_type_id: pt.id, quantity: 4 }],
  }), /Multiple capacity rules for one package type\./);

  const sc = create(pt.db, 'stock.storage.category', { name: 'Light Bins' });
  assert.equal(read(sc.db, 'stock.storage.category', sc.id).allow_new_product, 'mixed');
  assert.equal(read(sc.db, 'stock.storage.category', sc.id).max_weight, 0);
  assert.deepEqual(models['stock.storage.category'].form.tabs.map((t) => t.label), ['Capacity by Product', 'Capacity by Package Type']);
  assert.ok(models['stock.storage.category'].form.smart.some((s) => s.label === 'Locations' && s.model === 'stock.location'));

  // stock.location gets storage_category_id + smart button Putaway Rules
  const locUp = write(sc.db, 'stock.location', c1, { storage_category_id: sc.id });
  assert.equal(loc(locUp, c1).storage_category_id, sc.id);
  assert.ok(models['stock.location'].form.smart.some((s) => s.label === 'Putaway Rules'));
  assert.ok(models.product.form.smart.some((s) => s.label === 'Putaway Rules'));
  assert.ok(models['product.category'].form.smart.some((s) => s.label === 'Putaway Rules'));

  // Putaway rule defaults, list columns, onchange, and guards
  assert.deepEqual(models['stock.putaway.rule'].list, ['sequence', 'location_in_id', 'product_id', 'category_id', 'location_out_id', 'sublocation', 'storage_category_id', 'company_id']);
  const defRule = create(locUp, 'stock.putaway.rule', { location_in_id: stockId, product_id: prodId });
  assert.equal(read(defRule.db, 'stock.putaway.rule', defRule.id).location_out_id, stockId);
  assert.equal(read(defRule.db, 'stock.putaway.rule', defRule.id).sublocation, 'no');
  assert.throws(() => create(defRule.db, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: other, product_id: prodId }), /child|inside|store/i);
  assert.throws(() => create(defRule.db, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c1, sublocation: 'closest_location' }), /category/i);
  assert.throws(() => create(defRule.db, 'stock.putaway.rule', { location_in_id: stockId, product_id: prodId, category_id: subCat }), /either|both/i);
  const closestRule = create(defRule.db, 'stock.putaway.rule', {
    location_in_id: stockId, location_out_id: stockId, sublocation: 'closest_location', storage_category_id: sc.id,
  });
  const clearedRule = write(closestRule.db, 'stock.putaway.rule', closestRule.id, { sublocation: 'no' });
  assert.equal(read(clearedRule, 'stock.putaway.rule', closestRule.id).storage_category_id, null);

  // Move line destination editable and limited to transfer destination subtree
  const lineDestField = models['stock.picking'].fields.move_ids.fields.location_dest_id;
  assert.ok(lineDestField && !lineDestField.hidden && !lineDestField.readonly);
  assert.equal(lineDestField.domain(loc(clearedRule, c1), { parent_location_dest_id: stockId, company_id: 1 }, clearedRule), true);
  assert.equal(lineDestField.domain(loc(clearedRule, other), { parent_location_dest_id: stockId, company_id: 1 }, clearedRule), false);
});

test('placing runs on ready (not wait for validation), respects manual destination and only places NEW lines', () => {
  const { db, stockId, c1, c2, prodId } = baseEnv();
  const prod2 = create(db, 'product', { name: 'Charger', type: 'goods', qty_available: 0, cost: 5 });
  const r1 = create(prod2.db, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c1, product_id: prodId });
  const r2 = create(r1.db, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c2, product_id: prod2.id });

  // Draft picking has no placement yet
  const draft = create(r2.db, 'stock.picking', {
    picking_type: 'incoming', state: 'draft', location_dest_id: stockId,
    move_ids: [{ product_id: prodId, qty: 2 }, { product_id: prod2.id, qty: 3, location_dest_id: c1 }],
  });
  assert.equal(read(draft.db, 'stock.picking', draft.id).move_ids[0].location_dest_id ?? null, null);
  assert.equal(read(draft.db, 'stock.picking', draft.id).move_ids[1].location_dest_id, c1);

  // Becomes ready -> line 0 placed to c1, manual line 1 stays at c1 (never moved)
  const readyDb = reservePicking(draft.db, read(draft.db, 'stock.picking', draft.id));
  const readyP = read(readyDb, 'stock.picking', draft.id);
  assert.equal(readyP.move_ids[0].location_dest_id, c1);
  assert.equal(readyP.move_ids[1].location_dest_id, c1);

  // User changes line 0 manually to stockId and adds a NEW line 2 -> line 0 stays stockId, NEW line 2 placed to c2
  const editedDb = write(readyDb, 'stock.picking', readyP.id, {
    move_ids: [{ ...readyP.move_ids[0], location_dest_id: stockId }, readyP.move_ids[1], { product_id: prod2.id, qty: 4 }],
  });
  const editedP = read(editedDb, 'stock.picking', readyP.id);
  assert.equal(editedP.move_ids[0].location_dest_id, stockId);
  assert.equal(editedP.move_ids[1].location_dest_id, c1);
  assert.equal(editedP.move_ids[2].location_dest_id, c2);
});

test('rule priority: MEASURED child category seq 50 beats parent category seq 0; package > product > exact cat > parent cat > seq > id', () => {
  const { db, stockId, c1, c2, other, parentCat, subCat, prodId } = baseEnv();
  const c3 = create(db, 'stock.location', { name: 'C3', parent_id: stockId, usage: 'internal' });
  const c4 = create(c3.db, 'stock.location', { name: 'C4', parent_id: stockId, usage: 'internal' });
  const pt = create(c4.db, 'stock.package.type', { name: 'Box' });

  // Parent category rule with seq 0 vs child category rule with seq 50
  let cur = create(pt.db, 'stock.putaway.rule', { sequence: 0, location_in_id: stockId, location_out_id: c1, category_id: parentCat }).db;
  cur = create(cur, 'stock.putaway.rule', { sequence: 50, location_in_id: stockId, location_out_id: c2, category_id: subCat }).db;
  const pChild = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 1 }] });
  assert.equal(lineDestination(read(pChild.db, 'stock.picking', pChild.id), read(pChild.db, 'stock.picking', pChild.id).move_ids[0]), c2);

  // Product rule seq 100 beats exact child category rule seq 50
  cur = create(pChild.db, 'stock.putaway.rule', { sequence: 100, location_in_id: stockId, location_out_id: c3.id, product_id: prodId }).db;
  const pProd = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 1 }] });
  assert.equal(lineDestination(read(pProd.db, 'stock.picking', pProd.id), read(pProd.db, 'stock.picking', pProd.id).move_ids[0]), c3.id);

  // Package type rule seq 200 beats product rule seq 100
  const pkg = create(pProd.db, 'stock.quant.package', { package_type_id: pt.id });
  cur = create(pkg.db, 'stock.putaway.rule', { sequence: 200, location_in_id: stockId, location_out_id: c4.id, package_type_ids: [pt.id], category_id: parentCat }).db;
  const pPkg = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 1, result_package_id: pkg.id }] });
  assert.equal(lineDestination(read(pPkg.db, 'stock.picking', pPkg.id), read(pPkg.db, 'stock.picking', pPkg.id).move_ids[0]), c4.id);
  void other;
});

test('MEASURED max_weight 0: weightless enters, 1 kg does not; 11x10 kg max 100 -> Stock; cap 10: 12->Stock, 6->C1, 6->C2, 4->C1, 5->Stock', () => {
  const { db, stockId, c1, c2, prodId } = baseEnv();
  // Storage category with max_weight = 0
  const zeroCat = create(db, 'stock.storage.category', { name: 'Zero Max', max_weight: 0 });
  const heavy = create(zeroCat.db, 'product', { name: 'Heavy 1kg', type: 'goods', qty_available: 0, cost: 5, weight: 1 });
  let cur = write(heavy.db, 'stock.location', c1, { storage_category_id: zeroCat.id });
  cur = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c1, product_id: prodId }).db;
  cur = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c1, product_id: heavy.id }).db;

  // Weightless (0 kg) enters c1; 1 kg falls back to Stock
  const pZero = create(cur, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId,
    move_ids: [{ product_id: prodId, qty: 5 }, { product_id: heavy.id, qty: 1 }],
  });
  const recZero = read(pZero.db, 'stock.picking', pZero.id);
  assert.equal(lineDestination(recZero, recZero.move_ids[0]), c1);
  assert.equal(lineDestination(recZero, recZero.move_ids[1]), stockId);

  // 11 x 10 kg with max 100 -> Stock (never split!)
  const w100Cat = create(pZero.db, 'stock.storage.category', { name: 'Max 100kg', max_weight: 100 });
  const w10Prod = create(w100Cat.db, 'product', { name: 'Item 10kg', type: 'goods', qty_available: 0, cost: 20, weight: 10 });
  cur = write(w10Prod.db, 'stock.location', c2, { storage_category_id: w100Cat.id });
  cur = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c2, product_id: w10Prod.id }).db;
  const p11 = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: w10Prod.id, qty: 11 }] });
  assert.equal(lineDestination(read(p11.db, 'stock.picking', p11.id), read(p11.db, 'stock.picking', p11.id).move_ids[0]), stockId);

  // Capacity 10 on C1 & C2 via closest_location: 12->Stock, 6->C1, 6->C2, 4->C1, 5->Stock
  const capProd = create(p11.db, 'product', { name: 'Widget Cap', type: 'goods', qty_available: 0, cost: 1 });
  const capCat = create(capProd.db, 'stock.storage.category', {
    name: 'Cap 10', max_weight: 1000, product_capacity_ids: [{ product_id: capProd.id, quantity: 10 }],
  });
  cur = write(write(capCat.db, 'stock.location', c1, { storage_category_id: capCat.id }), 'stock.location', c2, { storage_category_id: capCat.id });
  cur = create(cur, 'stock.putaway.rule', {
    location_in_id: stockId, location_out_id: stockId, sublocation: 'closest_location', storage_category_id: capCat.id, product_id: capProd.id,
  }).db;
  const placeSeq = create(cur, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId,
    move_ids: [12, 6, 6, 4, 5].map((qty) => ({ product_id: capProd.id, qty })),
  });
  const got = read(placeSeq.db, 'stock.picking', placeSeq.id);
  assert.deepEqual(got.move_ids.map((m) => lineDestination(got, m)), [stockId, c1, c2, c1, stockId]);
});

test('allow_new_product empty & same, last_used, closest_location preference, and open outgoing weight', () => {
  const { db, stockId, c1, c2, prodId } = baseEnv();
  const shelf = create(db, 'stock.location', { name: 'Shelf', parent_id: stockId, usage: 'internal' });
  const prodB = create(shelf.db, 'product', { name: 'Cable', type: 'goods', qty_available: 0, cost: 2, weight: 5 });
  const prodA = create(prodB.db, 'product', { name: 'HeavyA', type: 'goods', qty_available: 0, cost: 2, weight: 5 });

  // Empty only on c1; Same product only on c2
  const catEmpty = create(prodA.db, 'stock.storage.category', { name: 'EmptyOnly', max_weight: 100, allow_new_product: 'empty' });
  const catSame = create(catEmpty.db, 'stock.storage.category', { name: 'SameOnly', max_weight: 100, allow_new_product: 'same' });
  let cur = write(catSame.db, 'stock.location', c1, { storage_category_id: catEmpty.id });
  cur = write(cur, 'stock.location', c2, { storage_category_id: catSame.id });
  cur = create(cur, 'stock.putaway.rule', { sequence: 1, location_in_id: stockId, location_out_id: c1, product_id: prodA.id }).db;
  cur = create(cur, 'stock.putaway.rule', { sequence: 2, location_in_id: stockId, location_out_id: c2, product_id: prodA.id }).db;
  cur = create(cur, 'stock.putaway.rule', { sequence: 1, location_in_id: stockId, location_out_id: c2, product_id: prodB.id }).db;

  // Receive 2x prodA -> goes to c1 (empty). Second line 2x prodA sees open incoming on c1 -> not empty -> goes to c2 (same)!
  // Then prodB tries c2 -> c2 has open incoming prodA -> same blocks prodB -> goes to Stock!
  const p = create(cur, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId,
    move_ids: [{ product_id: prodA.id, qty: 2 }, { product_id: prodA.id, qty: 2 }, { product_id: prodB.id, qty: 1 }],
  });
  const gotP = read(p.db, 'stock.picking', p.id);
  assert.deepEqual(gotP.move_ids.map((m) => lineDestination(gotP, m)), [c1, c2, stockId]);

  // Open outgoing weight frees capacity: validate c1 receipt (10kg), make max_weight 15, add outgoing from c1 (10kg ready) -> new 15kg fits (10 + 0 - 10 + 15 <= 15)
  cur = write(validate(p.db, gotP.id), 'stock.storage.category', catEmpty.id, { max_weight: 15, allow_new_product: 'mixed' });
  cur = create(cur, 'stock.putaway.rule', { sequence: 2, location_in_id: stockId, location_out_id: c1, product_id: prodB.id }).db;
  cur = create(cur, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: c1, move_ids: [{ product_id: prodA.id, qty: 2 }] }).db;
  const inHeavy = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodB.id, qty: 3 }] });
  assert.equal(lineDestination(read(inHeavy.db, 'stock.picking', inHeavy.id), read(inHeavy.db, 'stock.picking', inHeavy.id).move_ids[0]), c1);

  // last_used sublocation: validate done line of prodId into shelf.id, then rule with sublocation='last_used' places next into shelf.id
  cur = create(inHeavy.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 1, location_dest_id: shelf.id }] }).db;
  cur = validate(cur, search(cur, 'stock.picking').at(-1).id);
  cur = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: stockId, sublocation: 'last_used', product_id: prodId }).db;
  const pLast = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 1 }] });
  assert.equal(lineDestination(read(pLast.db, 'stock.picking', pLast.id), read(pLast.db, 'stock.picking', pLast.id).move_ids[0]), shelf.id);
});

test('packages: typed package whole placement + package capacity, untyped package conflicting lines stay at Stock', () => {
  const { db, stockId, c1, c2, prodId } = baseEnv();
  const prod2 = create(db, 'product', { name: 'Case', type: 'goods', qty_available: 0, cost: 3 });
  const pt = create(prod2.db, 'stock.package.type', { name: 'Pallet' });
  const pkgCat = create(pt.db, 'stock.storage.category', {
    name: '1 Pallet Max', max_weight: 500, package_capacity_ids: [{ package_type_id: pt.id, quantity: 1 }],
  });
  let cur = write(write(pkgCat.db, 'stock.location', c1, { storage_category_id: pkgCat.id }), 'stock.location', c2, { storage_category_id: pkgCat.id });
  cur = create(cur, 'stock.putaway.rule', {
    location_in_id: stockId, location_out_id: stockId, sublocation: 'closest_location', storage_category_id: pkgCat.id, package_type_ids: [pt.id],
  }).db;
  const pkg1 = create(cur, 'stock.quant.package', { package_type_id: pt.id });
  const pkg2 = create(pkg1.db, 'stock.quant.package', { package_type_id: pt.id });
  const pTyped = create(pkg2.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId,
    move_ids: [{ product_id: prodId, qty: 2, result_package_id: pkg1.id }, { product_id: prod2.id, qty: 2, result_package_id: pkg1.id }, { product_id: prodId, qty: 1, result_package_id: pkg2.id }],
  });
  const gotTyped = read(pTyped.db, 'stock.picking', pTyped.id);
  assert.deepEqual(gotTyped.move_ids.map((m) => lineDestination(gotTyped, m)), [c1, c1, c2]);

  // Untyped package with conflicting rules -> all stay at Stock
  const untyped = create(pTyped.db, 'stock.quant.package', {});
  const s3 = create(untyped.db, 'stock.location', { name: 'S3', parent_id: stockId, usage: 'internal' });
  const s4 = create(s3.db, 'stock.location', { name: 'S4', parent_id: stockId, usage: 'internal' });
  cur = create(s4.db, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: s3.id, product_id: prodId }).db;
  cur = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: s4.id, product_id: prod2.id }).db;
  const pUntyped = create(cur, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId,
    move_ids: [{ product_id: prodId, qty: 1, result_package_id: untyped.id }, { product_id: prod2.id, qty: 1, result_package_id: untyped.id }],
  });
  const gotUntyped = read(pUntyped.db, 'stock.picking', pUntyped.id);
  assert.deepEqual(gotUntyped.move_ids.map((m) => lineDestination(gotUntyped, m)), [stockId, stockId]);
});

test('partial receipt backorder, return from sublocation, lots/trace, scrap, forecast, cancel, batch, archive, category move, old data', () => {
  const { db, stockId, c1, c2, subCat, prodId } = baseEnv();
  const cat2 = create(db, 'product.category', { name: 'Cases' });
  const lotProd = create(cat2.db, 'product', { name: 'LotPhone', type: 'goods', tracking: 'lot', categ_id: subCat, qty_available: 0, cost: 10 });
  const sc = create(lotProd.db, 'stock.storage.category', {
    name: 'Cap 10', max_weight: 500, product_capacity_ids: [{ product_id: lotProd.id, quantity: 10 }],
  });
  let cur = write(write(sc.db, 'stock.location', c1, { storage_category_id: sc.id }), 'stock.location', c2, { storage_category_id: sc.id });
  const rule = create(cur, 'stock.putaway.rule', {
    location_in_id: stockId, location_out_id: stockId, sublocation: 'closest_location', storage_category_id: sc.id, category_id: subCat,
  });

  // 1. Cancelled receipt frees capacity; active receipt places lot line at c1 & forecast on c1 sees open incoming
  const pCan = create(rule.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: lotProd.id, qty: 10, lot_name: 'L0' }] });
  assert.equal(lineDestination(read(pCan.db, 'stock.picking', pCan.id), read(pCan.db, 'stock.picking', pCan.id).move_ids[0]), c1);
  cur = write(pCan.db, 'stock.picking', pCan.id, { state: 'cancel' });

  const pIn = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: lotProd.id, qty: 10, quantity: 6, lot_name: 'L1' }] });
  assert.equal(lineDestination(read(pIn.db, 'stock.picking', pIn.id), read(pIn.db, 'stock.picking', pIn.id).move_ids[0]), c1);
  // Forecast at c1 includes the 10 incoming
  const op = create(pIn.db, 'stock.warehouse.orderpoint', { product_id: lotProd.id, location_id: c1, product_min_qty: 0, product_max_qty: 20 });
  assert.equal(getForecast(op.db, read(op.db, 'stock.warehouse.orderpoint', op.id)), 10);

  // 2. Partial validate creates backorder whose new line is placed cleanly (6 done at c1 + 4 backorder fits c1 <= 10!)
  cur = validate(pIn.db, pIn.id, { backorder: true });
  const bo = search(cur, 'stock.picking').find((p) => p.backorder_id === pIn.id);
  assert.equal(bo.move_ids[0].location_dest_id, c1);
  assert.ok(quantsFor(cur, lotProd.id).some((q) => q.location_id === c1 && q.quantity === 6));
  const lotRec = search(cur, 'stock.lot').find((l) => l.name === 'L1');
  assert.ok(lotTraceability(cur, lotRec.id).some((r) => r.to.includes('C1')));

  // 3. Scrap from done receipt defaults location_id to c1
  const scrapRes = openPickingScrap(cur, read(cur, 'stock.picking', pIn.id));
  assert.equal(search(scrapRes.db, 'stock.scrap').at(-1).location_id, c1);

  // 4. Return starts from c1 and removes stock from c1
  const ret = returnPicking(cur, read(cur, 'stock.picking', pIn.id));
  // As measured on Odoo 20: the return leaves from Stock, and its line from the shelf the receipt used.
  assert.equal(read(ret.db, 'stock.picking', ret.id).location_id, stockId);
  assert.equal(read(ret.db, 'stock.picking', ret.id).move_ids[0].location_id, c1);
  cur = validate(ret.db, ret.id);
  assert.equal(quantsFor(cur, lotProd.id).reduce((s, q) => s + q.quantity, 0), 0);

  // 5. Internal transfer + Batch validation
  const seedLoc = create(cur, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 4, location_dest_id: stockId }] });
  cur = validate(seedLoc.db, seedLoc.id);
  const intRule = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c2, product_id: prodId });
  const intPick = create(intRule.db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: stockId, location_dest_id: stockId, move_ids: [{ product_id: prodId, qty: 2 }] });
  assert.equal(lineDestination(read(intPick.db, 'stock.picking', intPick.id), read(intPick.db, 'stock.picking', intPick.id).move_ids[0]), c2);
  const batch = create(intPick.db, 'stock.picking.batch', { picking_lines: [{ picking_id: intPick.id }] });
  cur = validateBatch(confirmBatch(batch.db, read(batch.db, 'stock.picking.batch', batch.id)), read(batch.db, 'stock.picking.batch', batch.id));
  assert.ok(quantsFor(cur, prodId).some((q) => q.location_id === c2 && q.quantity === 2));

  // 6. Rule archived & product moved to another category
  cur = write(cur, 'stock.putaway.rule', intRule.id, { active: false });
  cur = write(cur, 'product', lotProd.id, { categ_id: cat2.id });
  const pAfterArchive = create(cur, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId, move_ids: [{ product_id: lotProd.id, qty: 1, lot_name: 'L2' }],
  });
  assert.equal(lineDestination(read(pAfterArchive.db, 'stock.picking', pAfterArchive.id), read(pAfterArchive.db, 'stock.picking', pAfterArchive.id).move_ids[0]), stockId);

  // 7. Old data without location_dest_id on move_ids still works
  const oldPick = { id: 999, location_dest_id: stockId, picking_type: 'incoming', state: 'done', move_ids: [{ product_id: prodId, qty: 1 }] };
  assert.equal(lineDestination(oldPick, oldPick.move_ids[0]), stockId);
  const { db: tDb } = create(pAfterArchive.db, 'stock.picking', { picking_type: 'internal', location_id: stockId, location_dest_id: c2, state: 'ready', move_ids: [{ product_id: prodId, qty: 1 }] });
  const lastP = read(tDb, 'stock.picking', search(tDb, 'stock.picking').at(-1).id);
  assert.doesNotThrow(() => validatePicking(tDb, lastP, { apply: (d, p) => transferQuants(d, p) }));
});

test('two-step reception places step 2 on Input -> Stock', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  db = write(db, 'stock.warehouse', w.id, { reception_steps: 'two_steps' });
  const updatedWh = wh(db);
  const c1 = create(db, 'stock.location', { name: 'Shelf 2Step', parent_id: updatedWh.lot_stock_id, usage: 'internal' });
  const prod = create(c1.db, 'product', { name: '2Step Goods', type: 'goods', qty_available: 0, cost: 5 });
  db = create(prod.db, 'stock.putaway.rule', { location_in_id: updatedWh.lot_stock_id, location_out_id: c1.id, product_id: prod.id }).db;
  const step1 = create(db, 'stock.picking', {
    picking_type: 'incoming', warehouse_id: updatedWh.id, warehouse_route: true, location_dest_id: updatedWh.wh_input_stock_loc_id, state: 'ready', move_ids: [{ product_id: prod.id, qty: 3 }],
  });
  const step2 = create(step1.db, 'stock.picking', {
    picking_type: 'internal', warehouse_id: updatedWh.id, warehouse_route: true, location_id: updatedWh.wh_input_stock_loc_id, location_dest_id: updatedWh.lot_stock_id,
    move_orig_picking_id: step1.id, state: 'waiting', move_ids: [{ product_id: prod.id, qty: 3 }],
  });
  db = runBtn(step2.db, 'stock.picking', step1.id, 'Validate');
  const s2 = read(db, 'stock.picking', step2.id);
  assert.equal(s2.state, 'ready');
  assert.equal(lineDestination(s2, s2.move_ids[0]), c1.id);
});

test('multi-destination return removes from both sublocations and Arabic translations exist', () => {
  const { db, stockId, c1, c2, prodId } = baseEnv();
  const prod2 = create(db, 'product', { name: 'Tablet', type: 'goods', qty_available: 0, cost: 20 });
  let cur = create(prod2.db, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c1, product_id: prodId }).db;
  cur = create(cur, 'stock.putaway.rule', { location_in_id: stockId, location_out_id: c2, product_id: prod2.id }).db;
  const p = create(cur, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: stockId,
    move_ids: [{ product_id: prodId, qty: 3 }, { product_id: prod2.id, qty: 2 }],
  });
  cur = validate(p.db, p.id);
  assert.ok(quantsFor(cur, prodId).some((q) => q.location_id === c1 && q.quantity === 3));
  assert.ok(quantsFor(cur, prod2.id).some((q) => q.location_id === c2 && q.quantity === 2));

  const ret = returnPicking(cur, read(cur, 'stock.picking', p.id));
  cur = validate(ret.db, ret.id);
  assert.equal(quantsFor(cur, prodId).reduce((s, q) => s + q.quantity, 0), 0);
  assert.equal(quantsFor(cur, prod2.id).reduce((s, q) => s + q.quantity, 0), 0);

  for (const label of [
    'Storage Categories', 'Putaway Rules', 'Capacity by Product', 'Capacity by Package Type',
    'When product arrives in', 'Store to', 'Having Category', 'Max weight should be a positive number.',
  ]) {
    assert.notEqual(translate(label, 'ar'), label, `Missing Arabic translation for "${label}"`);
  }
});

test('a line added to a ready receipt: its other lines count once, and the position of the new line does not matter', () => {
  const e = baseEnv();
  const cat = create(e.db, 'stock.storage.category', { name: 'Ten', max_weight: 100, product_capacity_ids: [{ product_id: e.prodId, quantity: 10 }] });
  let db = write(cat.db, 'stock.location', e.c1, { storage_category_id: cat.id });
  db = create(db, 'stock.putaway.rule', { location_in_id: e.stockId, location_out_id: e.c1, product_id: e.prodId }).db;
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.stockId, move_ids: [{ product_id: e.prodId, qty: 6 }] });
  const placed = read(r.db, 'stock.picking', r.id).move_ids[0];
  assert.equal(placed.location_dest_id, e.c1);
  const dests = (moves) => read(write(r.db, 'stock.picking', r.id, { move_ids: moves }), 'stock.picking', r.id).move_ids.map((m) => m.location_dest_id ?? null);
  assert.deepEqual(dests([placed, { product_id: e.prodId, qty: 4 }]), [e.c1, e.c1]);
  assert.deepEqual(dests([{ product_id: e.prodId, qty: 4 }, placed]), [e.c1, e.c1]);
  assert.deepEqual(dests([{ product_id: e.prodId, qty: 5 }, placed]), [null, e.c1]);
  assert.deepEqual(dests([{ product_id: e.prodId, qty: 4 }, { ...placed, qty: 5 }]), [e.c1, e.c1]);
});
