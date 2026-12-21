import { mock, test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { find, setupDom } from './test-support/dom.js';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyInventoryFeatureSettings, inventoryFeature } from './models/inventory-features.js';
import { pastRemoval, productExpiryOn, removalStrategy } from './models/location-strategy.js';
import { stockByLocation } from './models/inventory-moves.js';
import { applyDiff } from './sync.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T12:00:00') });

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db) => search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
const removal = (db, method) => search(db, 'product.removal').find((r) => r.method === method)?.id;
const off = (db) => applyInventoryFeatureSettings(db, { module_product_expiry: false });

/** A lot-tracked product with expiry dates, and two lots received: OLD past its removal date, NEW fresh. */
function stocked() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Yogurt', type: 'goods', tracking: 'lot', use_expiration_date: true, expiration_time: 10, removal_time: 3, alert_time: 4, cost: 2, qty_available: 0 });
  db = p.db;
  for (const [name, exp, rem] of [['OLD', addDays(today(), 1), addDays(today(), -1)], ['NEW', addDays(today(), 30), addDays(today(), 20)]]) {
    const lot = create(db, 'stock.lot', { name, product_id: p.id, expiration_date: exp, removal_date: rem });
    const rec = create(lot.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 5, lot_name: name }] });
    db = run(rec.db, 'stock.picking', rec.id, 'Validate', undefined, { confirmExpired: true }).db;
  }
  const lot = (name) => search(db, 'stock.lot').find((l) => l.name === name);
  return { db, w, product: p.id, old: lot('OLD'), fresh: lot('NEW') };
}

test('Expiration Dates is on for databases saved before the setting, follows lots, and syncs for admins only', () => {
  const db = seed();
  assert.equal(db.settings.module_product_expiry, undefined);
  assert.equal(inventoryFeature(db, 'module_product_expiry'), true);
  assert.equal(productExpiryOn(db), true);
  // Lots off switches expiry off (stock's onchange); expiry on switches lots on (product_expiry's _enable_tracking_numbers).
  const noLots = applyInventoryFeatureSettings(db, { group_stock_production_lot: false });
  assert.deepEqual([inventoryFeature(noLots, 'group_stock_production_lot'), inventoryFeature(noLots, 'module_product_expiry')], [false, false]);
  const back = applyInventoryFeatureSettings(noLots, { module_product_expiry: true });
  assert.deepEqual([inventoryFeature(back, 'group_stock_production_lot'), inventoryFeature(back, 'module_product_expiry')], [true, true]);
  const lotsOnly = applyInventoryFeatureSettings(noLots, { group_stock_production_lot: true });
  assert.equal(inventoryFeature(lotsOnly, 'module_product_expiry'), false, 'switching lots back on leaves expiry as it was');
  const conflicting = applyInventoryFeatureSettings(db, { module_product_expiry: true, group_stock_production_lot: false });
  assert.equal(inventoryFeature(conflicting, 'module_product_expiry'), false);
  assert.equal(productExpiryOn(off(db)), false);
  // The sync whitelist takes it from admins only, and only as a boolean.
  assert.equal(applyDiff(db, { settings: { ...db.settings, module_product_expiry: false } }, { isAdmin: true }).settings.module_product_expiry, false);
  assert.equal(applyDiff(db, { settings: { ...db.settings, module_product_expiry: false } }, { isAdmin: false }).settings.module_product_expiry, undefined);
  assert.equal(applyDiff(db, { settings: { ...db.settings, module_product_expiry: 'no' } }, { isAdmin: true }).settings.module_product_expiry, undefined);
});

test('with Expiration Dates off, product and lot expiry fields, lot filters and the move line column are hidden', () => {
  const { db, product, old } = stocked();
  const hidden = off(db);
  const p = read(db, 'product', product);
  const pf = models.product.fields;
  for (const key of ['use_expiration_date', 'expiration_time', 'use_time', 'removal_time', 'alert_time']) {
    assert.equal(pf[key].hideWhen(p, db), false, `${key} shows while on`);
    assert.equal(pf[key].hideWhen(p, hidden), true, `${key} hides while off`);
  }
  const lf = models['stock.lot'].fields;
  for (const key of ['expiration_date', 'expired', 'use_date', 'removal_date', 'alert_date', 'product_expiry_alert']) {
    assert.equal(lf[key].hideWhen(old, db), false);
    assert.equal(lf[key].hideWhen(old, hidden), true);
    assert.equal(lf[key].hideColumnWhen(hidden, [old]), true);
    assert.equal(lf[key].hideColumnWhen(db, [old]), false);
  }
  assert.equal(lf.expiration_date.groupByWhen(hidden), false);
  assert.equal(lf.expiration_date.groupByWhen(db), true);
  const filters = Object.fromEntries(models['stock.lot'].filters.flat().map((f) => [f.id, f]));
  assert.equal(filters.in_stock.hiddenWhen, undefined);
  for (const id of ['expiration_alerts', 'expired']) assert.deepEqual([filters[id].hiddenWhen(db), filters[id].hiddenWhen(hidden)], [false, true]);
  const expired = { ...old, expiration_date: addDays(today(), -1) };
  assert.equal(models['stock.lot'].listDecoration(expired, db), 'danger');
  assert.equal(models['stock.lot'].listDecoration(expired, hidden), null);
  // Transfer lines: no Expiration Date column, even on lines that hold one.
  const moves = models['stock.picking'].fields.move_ids;
  const record = { move_ids: [{ product_id: product, qty: 1, lot_name: 'X', expiration_date: addDays(today(), 3) }] };
  const columns = (source) => moves.columnsFor(record, source).map(([k]) => k);
  assert.ok(columns(db).includes('expiration_date'));
  assert.ok(!columns(hidden).includes('expiration_date'));
  assert.equal(moves.fields.expiration_date.hideWhen(record.move_ids[0], hidden), true);
});

test('with Expiration Dates off, FEFO is not offered and falls back to FIFO, and no lot is past its removal date', () => {
  const { db, w, product, old } = stocked();
  assert.ok(removal(db, 'fefo'));
  const fefo = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'fefo') });
  assert.equal(removalStrategy(fefo, product, w.lot_stock_id), 'fefo');
  assert.equal(pastRemoval(fefo, old), true);
  const hidden = off(fefo);
  assert.deepEqual(search(hidden, 'product.removal').map((r) => r.method), ['fifo', 'lifo', 'closest', 'least_packages']);
  const field = models['stock.location'].fields.removal_strategy_id;
  const fefoRec = { id: 5, method: 'fefo' };
  assert.deepEqual([field.domain(fefoRec, null, fefo), field.domain(fefoRec, null, hidden)], [true, false]);
  assert.equal(removalStrategy(hidden, product, w.lot_stock_id), 'fifo');
  assert.equal(pastRemoval(hidden, old), false);
  // A delivery reserves the lot past its removal date only when expiry dates are off (FIFO takes OLD, received first).
  const del = (source) => {
    const made = create(source, 'stock.picking', { picking_type_id: w.out_type_id, state: 'draft', move_ids: [{ product_id: product, qty: 2 }] });
    return read(run(made.db, 'stock.picking', made.id, 'Mark as Todo').db, 'stock.picking', made.id).move_ids.map((m) => m.lot_name);
  };
  assert.deepEqual(del(fefo), ['NEW']);
  assert.deepEqual(del(hidden), ['OLD']);
  // Stock by Location shows no dates and flags nothing expired.
  const row = (source) => stockByLocation(source).find((r) => r.lotName === 'OLD');
  assert.deepEqual([row(fefo).isExpired, Boolean(row(fefo).expirationDate)], [true, true]);
  assert.deepEqual([row(hidden).isExpired, row(hidden).expirationDate, row(hidden).removalDate], [false, '', '']);
  assert.equal(stockByLocation(hidden, { expiredOnly: true }).length, 0);
});

test('with Expiration Dates off, new lots get no computed dates and validating an expired lot asks nothing', () => {
  const { db, w, product } = stocked();
  const fresh = create(db, 'stock.lot', { name: 'ON-LOT', product_id: product });
  assert.equal(read(fresh.db, 'stock.lot', fresh.id).expiration_date, addDays(today(), 10));
  const hidden = off(db);
  const plain = create(hidden, 'stock.lot', { name: 'OFF-LOT', product_id: product });
  assert.equal(read(plain.db, 'stock.lot', plain.id).expiration_date ?? null, null);
  assert.equal(read(plain.db, 'stock.lot', plain.id).removal_date ?? null, null);
  assert.deepEqual(models['stock.lot'].onchange({ product_id: product }, 'product_id', hidden, {}), { cost: 0 });
  // The OLD lot expires tomorrow but its removal date passed: on, a refused confirmation keeps the delivery open.
  const out = (source) => create(source, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', location_id: w.lot_stock_id, move_ids: [{ product_id: product, qty: 1, lot_name: 'OLD' }] });
  const onPick = out(db);
  assert.equal(read(run(onPick.db, 'stock.picking', onPick.id, 'Validate', undefined, { confirmExpired: false }).db, 'stock.picking', onPick.id).state, 'ready');
  const offPick = out(hidden);
  assert.equal(read(run(offPick.db, 'stock.picking', offPick.id, 'Validate', undefined, { confirmExpired: false }).db, 'stock.picking', offPick.id).state, 'done');
});

test('Inventory Settings shows Expiration Dates under Traceability while lots are on', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => { await commit(seed()); root.render(React.createElement(Settings)); });
  const control = (id) => find(host, (n) => props(n)?.id === id);
  const change = (id, checked) => React.act(async () => props(control(id)).onChange({ target: { checked } }));
  try {
    assert.equal(props(control('module_product_expiry')).checked, true);
    await change('module_product_expiry', false);
    assert.equal(getDb().settings.module_product_expiry, false);
    assert.equal(props(control('module_product_expiry')).checked, false);
    await change('module_product_expiry', true);
    assert.equal(getDb().settings.module_product_expiry, true);
    await change('group_stock_production_lot', false);
    assert.equal(control('module_product_expiry'), null, 'hidden while lots are off');
    assert.equal(getDb().settings.module_product_expiry, false);
  } finally { await React.act(async () => root.unmount()); }
});
