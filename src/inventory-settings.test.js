import { mock, test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { find, setupDom } from './test-support/dom.js';
import { create, read, search, write, updateSettings } from './orm.js';
import { seed } from './seed.js';
import { migrate } from './migrations.js';
import { models, findLeaf } from './models/index.js';
import { createCompany } from './models/company.js';
import { applyInventory, requestCount, ensureQuants, annualInventoryDate, locationNextInventoryDate, nextQuantInventoryDate } from './models/quant.js';
import { returnPicking, reservePicking } from './models/picking.js';
import { pickingInstructions } from './models/crm.js';
import { applyInventoryFeatureSettings, inventoryFeature, visibleMenus } from './models/inventory-features.js';
import { applyDiff, diffDb } from './sync.js';
import { slipSpec } from '../server/deliveryMail.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const collect = (node, pred, out = []) => {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const c of node.childNodes ?? []) collect(c, pred, out);
  return out;
};
const DATE = '2026-12-16';
mock.timers.enable({ apis: ['Date'], now: new Date(`${DATE}T12:00:00`) });

function setupEnv() {
  let db = write(seed(), 'res.company', 1, { annual_inventory_month: '12', annual_inventory_day: 31 });
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const stockLoc = wh.lot_stock_id;
  const binRes = create(db, 'stock.location', { name: 'Shelf A', usage: 'internal', location_id: stockLoc, company_id: 1 });
  db = binRes.db;
  const prod = create(db, 'product', { name: 'Lot Item', type: 'goods', cost: 10, tracking: 'lot' });
  db = ensureQuants(prod.db, [prod.id]);
  return { db, wh, stockLoc, bin: binRes.id, product: prod.id };
}

async function mountSettings(setupFn, user = { isAdmin: true, name: 'Admin' }) {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const db0 = setupFn ? setupFn(seed()) : seed();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => { await commit(db0); root.render(React.createElement(Settings)); });
  return { React, host, getDb, commit, user, control: (id) => find(host, (n) => props(n)?.id === id), cleanup: () => React.act(async () => root.unmount()) };
}

test('inventoryFeature defaults and Inventory Settings blocks order and Configuration menu', async () => {
  const { db } = setupEnv();
  assert.equal(inventoryFeature({ ...db, settings: {} }, 'group_warning_stock'), false);
  assert.equal(inventoryFeature({ ...db, settings: {} }, 'group_lot_on_delivery_slip'), false);
  for (const k of ['group_stock_tracking_lot', 'group_stock_picking_batch', 'group_stock_production_lot', 'group_stock_multi_locations', 'group_stock_adv_location']) {
    assert.equal(inventoryFeature({ ...db, settings: {} }, k), true);
  }
  const invApp = { id: 'inventory', menus: models['stock.picking'] ? (await import('./models/index.js')).menusFor('inventory') : [] };
  const cfg = invApp.menus.find((m) => m.label === 'Configuration')?.children ?? [];
  const settingsEntry = cfg.find((m) => m.key === 'settings');
  assert.equal(settingsEntry?.type, 'settings');
  assert.equal(settingsEntry?.block, 'inventory_operations');

  const ctx = await mountSettings();
  try {
    const section = find(ctx.host, (n) => n.tagName === 'SECTION' && props(n)?.className === 'settings-inventory');
    assert.ok(section, 'Inventory section renders');
    const blocks = collect(section, (n) => props(n)?.['data-block']).map((n) => props(n)['data-block']);
    assert.deepEqual(blocks, ['inventory_operations', 'inventory_shipping', 'inventory_traceability', 'inventory_warehouse', 'inventory_scheduling']);
    assert.equal(Boolean(ctx.control('group_lot_on_delivery_slip')), true);
    await ctx.React.act(async () => props(ctx.control('group_stock_production_lot')).onChange({ target: { checked: false } }));
    assert.equal(ctx.control('group_lot_on_delivery_slip'), null, 'delivery slip toggle hides when lots off');
    assert.equal(ctx.getDb().settings.group_lot_on_delivery_slip, false);
    assert.equal(props(ctx.control('horizon_days'))?.placeholder, '365');
    const change = (id, target) => ctx.React.act(async () => props(ctx.control(id)).onChange({ target }));
    assert.deepEqual([props(ctx.control('picking_policy')).value, props(ctx.control('stock_move_email_validation')).checked], ['direct', false]);
    await change('picking_policy', { value: 'one' });
    await change('stock_move_email_validation', { checked: true });
    const company = read(ctx.getDb(), 'res.company', 1);
    assert.deepEqual([company.picking_policy, company.stock_move_email_validation], ['one', true]);
    assert.ok(search(ctx.getDb(), 'stock.picking.type').filter((x) => (x.company_id ?? 1) === 1).every((x) => x.move_type === 'one'), 'every operation type follows');
  } finally { await ctx.cleanup(); }
});

test('dependency rules, multi-warehouse refusal, and sync whitelist / non-admin / malformed rejections', () => {
  let { db } = setupEnv();
  db = applyInventoryFeatureSettings(db, { group_stock_multi_locations: false });
  assert.equal(inventoryFeature(db, 'group_stock_multi_locations'), false);
  assert.equal(inventoryFeature(db, 'group_stock_adv_location'), false);

  db = applyInventoryFeatureSettings(db, { group_stock_adv_location: true });
  assert.equal(inventoryFeature(db, 'group_stock_adv_location'), true);
  assert.equal(inventoryFeature(db, 'group_stock_multi_locations'), true);

  db = applyInventoryFeatureSettings(db, { group_lot_on_delivery_slip: true });
  db = applyInventoryFeatureSettings(db, { group_stock_production_lot: false });
  assert.equal(inventoryFeature(db, 'group_lot_on_delivery_slip'), false);

  const wh2 = create(db, 'stock.warehouse', { name: 'Branch WH', code: 'BRH', company_id: 1 });
  assert.throws(() => applyInventoryFeatureSettings(wh2.db, { group_stock_multi_locations: false }),
    /You can't deactivate the multi-location feature if you have more than one warehouse per company/);

  // Turned off with one warehouse: a second one brings it back, and later settings still sync.
  const off = create(applyInventoryFeatureSettings(db, { group_stock_multi_locations: false }), 'stock.warehouse', { name: 'Late WH', code: 'LTE', company_id: 1 }).db;
  assert.equal(inventoryFeature(off, 'group_stock_multi_locations'), true);
  assert.equal(applyDiff(off, { settings: { ...off.settings, group_warning_stock: true } }, { isAdmin: true }).settings.group_warning_stock, true);

  // Non-admin or wrong type settings are ignored by applyDiff sync; multi-warehouse deactivation refused for admin sync
  const baseSync = { ...db, settings: { ...db.settings, group_warning_stock: false, group_stock_production_lot: true } };
  const nonAdmin = applyDiff(baseSync, { settings: { group_warning_stock: true, group_stock_production_lot: false } }, { isAdmin: false });
  assert.equal(nonAdmin.settings.group_warning_stock, false);
  assert.equal(nonAdmin.settings.group_stock_production_lot, true);
  const badTypes = applyDiff(baseSync, { settings: { group_warning_stock: 'yes', group_stock_production_lot: 0, group_lot_on_delivery_slip: 1 } }, { isAdmin: true });
  assert.equal(badTypes.settings.group_warning_stock, false);
  assert.equal(badTypes.settings.group_stock_production_lot, true);
  const adminSync = applyDiff(baseSync, { settings: { group_warning_stock: true } }, { isAdmin: true });
  assert.equal(adminSync.settings.group_warning_stock, true);
  assert.throws(() => applyDiff(wh2.db, { settings: { group_stock_multi_locations: false } }, { isAdmin: true }),
    /You can't deactivate the multi-location feature if you have more than one warehouse per company/);
});

test('menus hide cleanly, deep links do not crash, values stay visible, and hidden features still work', async () => {
  const { db: base, product, bin, stockLoc } = setupEnv();
  const { menusFor } = await import('./models/index.js');
  const invApp = { id: 'inventory', menus: menusFor('inventory') };
  const flatKeys = (d) => visibleMenus(invApp.menus, d).flatMap((m) => (m.children ? m.children.map((c) => c.key) : [m.key]));

  assert.ok(flatKeys(base).includes('lots'));
  let offLots = updateSettings(base, { group_stock_production_lot: false, group_lot_on_delivery_slip: false });
  assert.ok(!flatKeys(offLots).includes('lots'));
  let offPkg = updateSettings(base, { group_stock_tracking_lot: false });
  assert.ok(!flatKeys(offPkg).includes('packages'));
  let offBatch = updateSettings(base, { group_stock_picking_batch: false });
  assert.ok(!flatKeys(offBatch).includes('batches') && !flatKeys(offBatch).includes('waves'));
  let offLoc = applyInventoryFeatureSettings(base, { group_stock_multi_locations: false });
  for (const k of ['locations', 'storage-categories', 'putaway-rules', 'routes']) assert.ok(!flatKeys(offLoc).includes(k), `${k} hidden`);
  let offRoute = updateSettings(base, { group_stock_adv_location: false });
  assert.ok(!flatKeys(offRoute).includes('routes'));
  assert.ok(flatKeys(offRoute).includes('locations'));

  // Deep link to a hidden menu never crashes findLeaf or app/ActionView resolution
  const deep = findLeaf(invApp, 'lots', offLots);
  assert.equal(deep.key, 'overview');

  // Records with existing values keep those fields visible even when switch is off; empty records hide them
  const lotProd = read(offLots, 'product', product);
  const plainRes = create(offLots, 'product', { name: 'Plain', type: 'goods' });
  const plainProd = read(plainRes.db, 'product', plainRes.id);
  assert.equal(models.product.fields.tracking.hideWhen(lotProd, offLots), false);
  assert.equal(models.product.fields.tracking.hideWhen(plainProd, offLots), true);

  // Hidden feature still receives, reserves, values and validates normally
  const pkg = create(offLots, 'stock.quant.package', { name: 'PKG-OFF', company_id: 1 });
  let db = updateSettings(pkg.db, { group_stock_production_lot: false, group_stock_tracking_lot: false, group_stock_multi_locations: false });
  const rcpt = create(db, 'stock.picking', {
    picking_type: 'incoming', company_id: 1, location_dest_id: bin,
    move_ids: [{ product_id: product, qty: 2, lot_name: 'L-OFF', result_package_id: pkg.id, location_dest_id: bin }],
  });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Mark as Todo').run(rcpt.db, read(rcpt.db, 'stock.picking', rcpt.id)).db;
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', rcpt.id), undefined, { date: DATE }).db;
  const q = search(db, 'stock.quant').find((r) => r.product_id === product && r.location_id === bin && r.quantity === 2);
  assert.ok(q && q.lot_id && q.package_id === pkg.id);
  assert.equal(models['stock.quant'].fields.lot_id.hideWhen(q, db), false, 'existing lot stays visible on quant');
  assert.equal(models['stock.quant'].fields.package_id.hideWhen(q, db), false, 'existing pkg stays visible on quant');
  const emptyQ = { product_id: plainProd.id, location_id: stockLoc, lot_id: null, package_id: null };
  assert.equal(models['stock.quant'].fields.lot_id.hideWhen(emptyQ, db), true);
  assert.equal(models['stock.quant'].fields.package_id.hideWhen(emptyQ, db), true);

  const pickCols = (p) => models['stock.picking'].fields.move_ids.columnsFor(p, db).map(([k]) => k);
  assert.ok(!pickCols({ move_ids: [{ product_id: plainProd.id, qty: 1 }] }).includes('lot_name'));
  assert.ok(!pickCols({ move_ids: [{ product_id: plainProd.id, qty: 1 }] }).includes('package_id'));
  assert.ok(!pickCols({ move_ids: [{ product_id: plainProd.id, qty: 1 }] }).includes('location_id'));
  assert.ok(pickCols(read(db, 'stock.picking', rcpt.id)).includes('lot_name'));
});

test('MEASURED annual date, location frequency, quant scheduling, hand-set date, dateless quants, and two companies', () => {
  let { db, product, stockLoc, bin } = setupEnv();
  const simpleRes = create(db, 'product', { name: 'Box', type: 'goods', cost: 5 });
  const simple = simpleRes.id;
  db = ensureQuants(simpleRes.db, [simple]);
  // MEASURED on 2026-12-16 with month 12 day 31: new quant due 2026-12-31
  const existingQuant = search(db, 'stock.quant').find((r) => r.product_id === simple && r.location_id === stockLoc);
  assert.equal(existingQuant.inventory_date, '2026-12-31');

  // Negative frequency refused
  assert.throws(() => write(db, 'stock.location', bin, { cyclic_inventory_frequency: -1 }),
    /The inventory frequency \(days\) for a location must be non-negative/);

  // Place with frequency 10 never counted: next 2026-12-26
  db = write(db, 'stock.location', bin, { cyclic_inventory_frequency: 10 });
  assert.equal(locationNextInventoryDate(read(db, 'stock.location', bin), DATE), '2026-12-26');
  assert.equal(models['stock.location'].fields.next_inventory_date.compute(read(db, 'stock.location', bin), db), '2026-12-26');

  // Count 5 there and apply: quant 2026-12-26, place last 2026-12-16 and next 2026-12-26
  const qBin = create(db, 'stock.quant', { product_id: simple, location_id: bin, company_id: 1, quantity: 0 });
  db = write(qBin.db, 'stock.quant', qBin.id, { inventory_quantity: 5 });
  db = applyInventory(db, [qBin.id], { date: DATE });
  assert.equal(read(db, 'stock.quant', qBin.id).inventory_date, '2026-12-26');
  assert.equal(read(db, 'stock.location', bin).last_inventory_date, '2026-12-16');
  assert.equal(models['stock.location'].fields.next_inventory_date.compute(read(db, 'stock.location', bin), db), '2026-12-26');

  // Change frequency to 3: place next becomes 2026-12-19, quant KEEPS 2026-12-26
  db = write(db, 'stock.location', bin, { cyclic_inventory_frequency: 3 });
  assert.equal(models['stock.location'].fields.next_inventory_date.compute(read(db, 'stock.location', bin), db), '2026-12-19');
  assert.equal(read(db, 'stock.quant', qBin.id).inventory_date, '2026-12-26');

  // Frequency 0: place next is empty
  db = write(db, 'stock.location', bin, { cyclic_inventory_frequency: 0 });
  assert.equal(models['stock.location'].fields.next_inventory_date.compute(read(db, 'stock.location', bin), db), null);

  // Manual edit to last_inventory_date outside applyInventory is refused
  assert.throws(() => write(db, 'stock.location', bin, { last_inventory_date: '2026-12-01' }), /last inventory|count/i);

  // Hand-set Request a Count keeps custom date until applied
  db = requestCount(db, [qBin.id], { date: '2027-01-15', user_id: 1 });
  assert.equal(read(db, 'stock.quant', qBin.id).inventory_date, '2027-01-15');
  db = write(db, 'stock.quant', qBin.id, { inventory_quantity: 5 });
  db = applyInventory(db, [qBin.id], { date: DATE });
  assert.equal(read(db, 'stock.quant', qBin.id).inventory_date, '2026-12-31');

  // A stock line saved before scheduling existed gets its date once, on upgrade; a date already there is kept
  const dateless = { id: 99999, product_id: product, location_id: stockLoc, company_id: 1, quantity: 1 };
  const old = migrate({ ...db, schema_version: 114, records: { ...db.records, 'stock.quant': [{ ...dateless, id: 99998, inventory_date: '2026-03-01' }, dateless] } });
  assert.deepEqual(old.records['stock.quant'].map((r) => r.inventory_date), ['2026-03-01', '2026-12-31']);

  // Edge dates + two companies
  assert.equal(annualInventoryDate({ annual_inventory_month: '12', annual_inventory_day: 31 }, '2026-12-31'), '2027-12-31');
  assert.equal(annualInventoryDate({ annual_inventory_month: '12', annual_inventory_day: 15 }, '2026-12-16'), '2027-12-15');
  assert.equal(annualInventoryDate({ annual_inventory_month: '4', annual_inventory_day: 31 }, '2026-01-10'), '2026-04-30');
  assert.equal(annualInventoryDate({ annual_inventory_month: '12', annual_inventory_day: 0 }, '2026-01-10'), '2026-12-01');
  assert.equal(annualInventoryDate({ annual_inventory_month: '2', annual_inventory_day: 29 }, '2024-01-10'), '2024-02-29');
  assert.equal(annualInventoryDate({ annual_inventory_month: '2', annual_inventory_day: 29 }, '2024-02-29'), '2025-02-28');
  assert.equal(annualInventoryDate({ annual_inventory_month: '2', annual_inventory_day: 29 }, '2025-01-10'), '2025-02-28');
  assert.equal(annualInventoryDate({ annual_inventory_month: '', annual_inventory_day: 31 }, '2026-12-16'), null);
  assert.equal(annualInventoryDate({ annual_inventory_month: null }, '2026-12-16'), null);
  assert.equal(annualInventoryDate({}, '2026-12-16'), '2026-12-31', 'a company saved before the setting uses the date the settings show');
  assert.equal(locationNextInventoryDate({ usage: 'internal', cyclic_inventory_frequency: 3, last_inventory_date: '2026-12-10' }, '2026-12-16'), '2026-12-17');

  const co2 = createCompany(db, { name: 'Second Co' });
  let db2 = write(co2.db, 'res.company', co2.id, { annual_inventory_month: '6', annual_inventory_day: 30 });
  const wh2 = search(db2, 'stock.warehouse', { company: co2.id })[0];
  assert.equal(nextQuantInventoryDate(db2, stockLoc, 1, '2026-01-10'), '2026-12-31');
  assert.equal(nextQuantInventoryDate(db2, wh2.lot_stock_id, co2.id, '2026-01-10'), '2026-06-30');
});

test('validate, count (incl. barcode / non-location-writer), transfer, return, and legacy client sync round trips', () => {
  let { db, bin } = setupEnv();
  const prod = create(db, 'product', { name: 'Sync Box', type: 'goods', cost: 20 });
  db = ensureQuants(prod.db, [prod.id]);
  db = write(db, 'stock.location', bin, { cyclic_inventory_frequency: 10 });

  // Validate receipt + transfer + return through diffDb + applyDiff
  let client = db;
  const rcpt = create(client, 'stock.picking', { picking_type: 'incoming', state: 'ready', company_id: 1, location_dest_id: bin, move_ids: [{ product_id: prod.id, qty: 4, location_dest_id: bin }] });
  client = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(rcpt.db, read(rcpt.db, 'stock.picking', rcpt.id), undefined, { date: DATE }).db;
  db = applyDiff(db, diffDb(db, client), { apps: ['inventory'], companies: new Set([1]) });

  const xfer = create(db, 'stock.picking', { picking_type: 'internal', company_id: 1, location_id: bin, move_ids: [{ product_id: prod.id, qty: 2, location_id: bin }] });
  client = reservePicking(xfer.db, read(xfer.db, 'stock.picking', xfer.id));
  client = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(client, read(client, 'stock.picking', xfer.id), undefined, { date: DATE }).db;
  db = applyDiff(db, diffDb(db, client), { apps: ['inventory'], companies: new Set([1]) });

  const ret = returnPicking(db, read(db, 'stock.picking', rcpt.id));
  const retRec = read(ret.db, 'stock.picking', ret.id);
  const retDb = write(ret.db, 'stock.picking', ret.id, { move_ids: retRec.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  client = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(retDb, read(retDb, 'stock.picking', ret.id), undefined, { date: DATE, backorder: false }).db;
  db = applyDiff(db, diffDb(db, client), { apps: ['inventory'], companies: new Set([1]) });

  // Count applied by barcode user (no write access to stock.location) succeeds via diffDb + applyDiff
  const q = search(db, 'stock.quant').find((r) => r.product_id === prod.id && r.location_id === bin);
  let countClient = write(db, 'stock.quant', q.id, { inventory_quantity: q.quantity + 3 });
  countClient = applyInventory(countClient, [q.id], { date: DATE });
  const syncedCount = applyDiff(db, diffDb(db, countClient), { apps: ['barcode'], companies: new Set([1]) });
  assert.equal(read(syncedCount, 'stock.location', bin).last_inventory_date, DATE);
  assert.equal(read(syncedCount, 'stock.quant', q.id).inventory_date, '2026-12-26');

  // Forged last_inventory_date without an applied count is refused even via applyDiff
  const forged = write(db, 'stock.location', bin, { active: false }); // legal write
  const forgedRaw = { ...forged, records: { ...forged.records, 'stock.location': forged.records['stock.location'].map((l) => (l.id === bin ? { ...l, last_inventory_date: '2026-12-01' } : l)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forgedRaw), { apps: ['inventory'], companies: new Set([1]) }), /last inventory|count/i);

  // Older client sending a quant without inventory_date is accepted
  const bin2 = create(syncedCount, 'stock.location', { name: 'Shelf B', usage: 'internal', location_id: read(syncedCount, 'stock.location', bin).location_id, company_id: 1 });
  const legacyQuant = { id: (bin2.db.seq['stock.quant'] ?? 100) + 50, product_id: prod.id, location_id: bin2.id, company_id: 1, quantity: 0, reserved_quantity: 0 };
  const legacyDiff = { upserts: { 'stock.quant': [legacyQuant] } };
  const afterLegacy = applyDiff(bin2.db, legacyDiff, { apps: ['inventory'], companies: new Set([1]) });
  assert.ok(read(afterLegacy, 'stock.quant', legacyQuant.id));
});

test('partner picking instructions follow visibility rules, switch state, and never block', () => {
  let { db, product, stockLoc } = setupEnv();
  const co2 = createCompany(db, { name: 'Company B' });
  db = updateSettings(co2.db, { group_warning_stock: true });
  const parentSame = create(db, 'res.partner', { name: 'Parent Co', is_company: true, picking_warn_msg: 'Use loading bay 2' });
  const childSame = create(parentSame.db, 'res.partner', { name: 'Child Contact', parent_id: parentSame.id, picking_warn_msg: 'Fragile pallets' });
  const onlyParentChild = create(childSame.db, 'res.partner', { name: 'Silent Child', parent_id: parentSame.id });
  const onlyPartner = create(onlyParentChild.db, 'res.partner', { name: 'Solo Partner', picking_warn_msg: 'Call before arrival' });
  const foreignPartner = create(onlyPartner.db, 'res.partner', { name: 'Other Co Partner', company_id: co2.id, picking_warn_msg: 'Secret Co2 rule' });
  db = foreignPartner.db;

  assert.equal(models['res.partner'].fields.picking_warn_msg.hideWhen({}, db), false);
  const pickBase = { picking_type: 'incoming', company_id: 1, location_dest_id: stockLoc, move_ids: [{ product_id: product, qty: 1 }] };
  assert.match(pickingInstructions(db, { ...pickBase, partner_id: onlyPartner.id })[0]?.message ?? '', /Picking Instructions[\s\S]*Call before arrival/);
  assert.match(pickingInstructions(db, { ...pickBase, partner_id: onlyParentChild.id })[0]?.message ?? '', /Picking Instructions[\s\S]*Use loading bay 2/);
  const bothMsg = pickingInstructions(db, { ...pickBase, partner_id: childSame.id })[0]?.message ?? '';
  assert.ok(bothMsg.indexOf('Fragile pallets') < bothMsg.indexOf('Use loading bay 2'), 'partner line comes before parent line');
  assert.deepEqual(pickingInstructions(db, { ...pickBase, partner_id: foreignPartner.id }), []);
  assert.deepEqual(pickingInstructions(updateSettings(db, { group_warning_stock: false }), { ...pickBase, partner_id: childSame.id }), []);

  // Informational only: never blocks transfer validation
  const tr = create(db, 'stock.picking', { ...pickBase, state: 'ready', partner_id: childSame.id, move_ids: [{ product_id: product, qty: 1, lot_name: 'L-INST' }] });
  const validated = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(tr.db, read(tr.db, 'stock.picking', tr.id), undefined, { date: DATE }).db;
  assert.equal(read(validated, 'stock.picking', tr.id).state, 'done');
});

test('a synced count stamps its location only with proof of a zero-difference count and its own date', () => {
  const env = setupEnv();
  const box = create(env.db, 'product', { name: 'Count box', type: 'goods', cost: 5 });
  let db = ensureQuants(box.db, [box.id]);
  const line = search(db, 'stock.quant').find((r) => r.product_id === box.id);
  const counted = (qty) => write(db, 'stock.quant', line.id, { inventory_quantity: qty });
  const allowed = new Set(['stock.quant']);
  const sync = (base, next, opts) => applyDiff(base, diffDb(base, next), opts);

  const same = counted(line.quantity);
  // Counted and applied before the first sync (Update Quantity with the same number does this): nothing else tells the server
  const atOnce = applyInventory(same, [line.id], { date: DATE });
  for (const opts of [{ allowed }, {}]) assert.equal(read(sync(db, atOnce, opts), 'stock.location', line.location_id).last_inventory_date, DATE);
  const applied = applyInventory(same, [line.id], { date: DATE });
  for (const opts of [{ allowed }, {}]) assert.equal(read(sync(same, applied, opts), 'stock.location', line.location_id).last_inventory_date, DATE);

  const forge = (base, date, quant = {}) => ({ upserts: {
    'stock.quant': [{ ...read(applied, 'stock.quant', line.id), ...quant }],
    'stock.location': [{ ...read(base, 'stock.location', line.location_id), last_inventory_date: date }],
  } });
  for (const opts of [{ allowed }, {}]) {
    assert.throws(() => applyDiff(counted(line.quantity + 4), forge(same, DATE), opts), /No access|Last inventory date/, 'a difference was thrown away');
    assert.throws(() => applyDiff(same, forge(same, '2029-05-01'), opts), /No access|Last inventory date/, 'another date than the count');
  }
});

test('storage locations off: a transfer keeps showing a place other than its usual one', () => {
  const { db: base, product, bin } = setupEnv();
  const off = applyInventoryFeatureSettings(base, { group_stock_multi_locations: false });
  const { location_id: source, location_dest_id: dest } = models['stock.picking'].fields;
  const usual = create(off, 'stock.picking', { picking_type: 'incoming', company_id: 1, move_ids: [{ product_id: product, qty: 1 }] });
  const row = read(usual.db, 'stock.picking', usual.id);
  assert.deepEqual([source.hideWhen(row, usual.db), dest.hideWhen(row, usual.db)], [true, true]);
  const shelf = { ...row, location_dest_id: bin };
  assert.deepEqual([source.hideWhen(shelf, usual.db), dest.hideWhen(shelf, usual.db)], [true, false]);
  assert.equal(dest.hideWhen(row, base), false);
});

test('the emailed slip never lists what is left under Delivered', () => {
  const { db: base, product, bin } = setupEnv();
  for (const lots of [true, false]) {
    let db = updateSettings(base, { group_lot_on_delivery_slip: lots });
    const out = create(db, 'stock.picking', { picking_type: 'outgoing', company_id: 1, location_id: bin, partner_id: 6, state: 'done', date_done: DATE, move_ids: [{ product_id: product, qty: 2, quantity: 2, lot_name: 'L-1' }] });
    db = create(out.db, 'stock.picking', { picking_type: 'outgoing', company_id: 1, partner_id: 6, state: 'waiting', backorder_id: out.id, move_ids: [{ product_id: product, qty: 3 }] }).db;
    const { rows } = slipSpec(db, read(db, 'stock.picking', out.id), read(db, 'res.company', 1), 'en');
    const left = rows.slice(rows.findIndex((r) => r.cells[0].startsWith('Remaining')) + 1);
    assert.equal(left.length, 1);
    assert.match(left[0].cells[0], /: 3 /);
    assert.deepEqual(left[0].cells.slice(1), ['', '']);
  }
});
