import './models/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, write, read, search, unlink, groupRecords } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { apps, findLeaf, models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { today, addDays } from './models/common.js';
import { setupDom } from './test-support/dom.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { lineToStockQty } from './models/uom.js';
import { setActor } from './models/actor.js';
import { refreshReplenishment } from './models/orderpoint-auto.js';
import { computeSnoozeEndDate, computeSnoozeInfo, snoozeWizardSpec, snoozeOrderpoint, unsnoozeOrderpoint } from './models/orderpoint-snooze.js';
import { computeOrderpointInfo, applySuggestionChange, saveOrderpointInfo, selectOrderpointVendor, coverageTone } from './models/orderpoint-info.js';
import { automateOrderpoint, orderOrderpoints, orderToMax, removeManualQty, hasManualQty, orderpointWarnings } from './models/orderpoint.js';
import { companyRouteId, orderpointKind } from './models/orderpoint-route.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const props = (n) => n?.[Object.keys(n).find((k) => k.startsWith('__reactProps$'))];
const allFind = (root, pred, out = []) => { if (!root) return out; if (pred(root)) out.push(root); for (const c of root.childNodes ?? []) allFind(c, pred, out); return out; };
const byId = (host, id) => allFind(host, (e) => e.getAttribute?.('id') === id)[0];
const invOpts = { isAdmin: false, author: 'Inv', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
function mountHost() {
  setupDom();
  globalThis.document.createElementNS = (_ns, tag) => globalThis.document.createElement(tag);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  return host;
}
function makeScenario({ leadDays = 3, horizonDays = 365 } = {}) {
  let db = write(seed(), 'res.company', 1, { horizon_days: horizonDays, days_to_purchase: 0 });
  db = create(db, 'res.partner', { name: 'Acme Vendor', supplier_rank: 1, company_id: 1 }).db;
  const vendor = db.records['res.partner'].at(-1);
  db = create(db, 'product', { name: 'Bolt M8', type: 'goods', is_storable: true, list_price: 10, cost: 4, company_id: 1 }).db;
  const prod = db.records.product.at(-1);
  db = create(db, 'product.supplierinfo', { product_id: prod.id, partner_id: vendor.id, min_qty: 1, price: 4, delay: leadDays, company_id: 1 }).db;
  const seller = db.records['product.supplierinfo'].at(-1);
  db = create(db, 'res.partner', { name: 'Cust A', customer_rank: 1 }).db;
  const cust = db.records['res.partner'].at(-1);
  const wh = db.records['stock.warehouse'].find((w) => (w.company_id ?? 1) === 1 && w.active !== false);
  return { db, c1: read(db, 'res.company', 1), wh, vendor, seller, prod, cust };
}
// Like the app's order transfers, a move holds its quantity in the product's stock unit: `uom_id` only says what unit `qty` is given in.
function addPick(db, type, wh, partner, prod, qty, date, { uom_id: uomId, ...extra } = {}) {
  const loc = (u) => db.records['stock.location'].find((l) => l.usage === u)?.id ?? null;
  const isOut = type === 'outgoing';
  return create(db, 'stock.picking', {
    name: `${type}/${Math.random().toString(36).slice(2, 7)}`, picking_type: type, warehouse_id: wh.id,
    location_id: extra.location_id ?? (isOut ? wh.lot_stock_id : loc('supplier')),
    location_dest_id: extra.location_dest_id ?? (isOut ? loc('customer') : wh.lot_stock_id),
    partner_id: partner?.id ?? null, company_id: wh.company_id ?? 1, scheduled_date: date, state: extra.state ?? 'ready',
    move_ids: [{ product_id: prod.id, qty: uomId ? lineToStockQty(db, { qty, uom_id: uomId }, prod) : qty, date }], ...extra,
  }).db;
}
const addRfq = (db, wh, vendor, prod, qty, date, state = 'draft') => create(db, 'purchase.order', {
  partner_id: vendor.id, warehouse_id: wh.id, company_id: wh.company_id ?? 1, state, date_order: date,
  order_line: [{ product_id: prod.id, qty, price_unit: 4, uom_id: prod.uom_id }],
}).db;

test('A.1/A.2 MEASURED examples: create, RFQ offset, horizon cutoff, receipt offset, same db ref', () => {
  const at = today();
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });
  assert.equal(refreshReplenishment(base.db, { at }), base.db);
  const db1 = refreshReplenishment(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, at), { at });
  const r1 = search(db1, 'stock.warehouse.orderpoint').find((r) => r.product_id === base.prod.id);
  assert.equal(r1.name, 'Replenishment Report');
  assert.equal(r1.trigger, 'manual');
  assert.equal(r1.product_min_qty, 0);
  assert.equal(r1.product_max_qty, 0);
  assert.equal(r1.auto_created, true);
  assert.equal(r1.qty_to_order, 7);
  assert.equal(refreshReplenishment(db1, { at }), db1);
  const db2 = refreshReplenishment(addRfq(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, at), base.wh, base.vendor, base.prod, 3, at), { at });
  assert.equal(search(db2, 'stock.warehouse.orderpoint').find((r) => r.product_id === base.prod.id)?.qty_to_order, 4);
  const db3 = addRfq(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, at), base.wh, base.vendor, base.prod, 7, at);
  assert.equal(refreshReplenishment(db3, { at }), db3);
  const db4 = addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, addDays(at, 400));
  assert.equal(refreshReplenishment(db4, { at }), db4);
  const db5 = addPick(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, at), 'incoming', base.wh, base.vendor, base.prod, 7, addDays(at, 2));
  assert.equal(refreshReplenishment(db5, { at }), db5);
});

test('Lifecycle: sale -> order -> reopen, return/refund, cancel, orderToMax, automate', () => {
  const at = today();
  const base = makeScenario();
  let dbSale = create(base.db, 'sale.order', { partner_id: base.cust.id, warehouse_id: base.wh.id, company_id: 1, order_line: [{ product_id: base.prod.id, qty: 6, price_unit: 10 }] }).db;
  dbSale = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(dbSale, dbSale.records['sale.order'].at(-1)).db;
  dbSale = refreshReplenishment(dbSale, { at });
  const rule = search(dbSale, 'stock.warehouse.orderpoint').find((r) => r.product_id === base.prod.id);
  assert.ok(rule?.auto_created);
  dbSale = orderOrderpoints(dbSale, [rule.id], at);
  assert.equal(read(dbSale, 'stock.warehouse.orderpoint', rule.id), undefined);
  assert.equal(refreshReplenishment(dbSale, { at }), dbSale);

  let db = refreshReplenishment(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, at), { at });
  const pickId = db.records['stock.picking'].at(-1).id;
  const rId = db.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id).id;
  db = snoozeOrderpoint(db, [rId], { duration: '1_day', reason: 'Wait' }, at);
  assert.ok(read(refreshReplenishment(db, { at }), 'stock.warehouse.orderpoint', rId));
  assert.equal(read(refreshReplenishment(write(db, 'stock.picking', pickId, { state: 'cancel' }), { at }), 'stock.warehouse.orderpoint', rId), undefined);
  assert.equal(read(refreshReplenishment(addPick(db, 'incoming', base.wh, base.cust, base.prod, 7, at, { return_of: pickId }), { at }), 'stock.warehouse.orderpoint', rId), undefined);
  const dbMax = refreshReplenishment(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 5, at), { at });
  const maxId = dbMax.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id).id;
  assert.equal(read(orderToMax(dbMax, [maxId], at), 'stock.warehouse.orderpoint', maxId), undefined);
  const dbAuto = automateOrderpoint(db, [rId], at);
  assert.equal(read(dbAuto, 'stock.warehouse.orderpoint', rId).trigger, 'auto');
  assert.equal(read(dbAuto, 'stock.warehouse.orderpoint', rId).snoozed_until, null);
  assert.equal(refreshReplenishment(dbAuto, { at }), dbAuto);
});

test('A.3/Guard: archived skip & delete, auto_created forged through applyDiff', () => {
  const at = today();
  const base = makeScenario();
  let dbArch = create(base.db, 'stock.warehouse.orderpoint', { product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'manual', active: false, product_min_qty: 0, product_max_qty: 0 }).db;
  dbArch = addPick(dbArch, 'outgoing', base.wh, base.cust, base.prod, 5, at);
  assert.equal(refreshReplenishment(dbArch, { at }), dbArch);
  let dbArchAuto = refreshReplenishment(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 5, at), { at });
  const aRule = dbArchAuto.records['stock.warehouse.orderpoint'].at(-1);
  dbArchAuto = write(write(dbArchAuto, 'stock.warehouse.orderpoint', aRule.id, { active: false }), 'stock.picking', dbArchAuto.records['stock.picking'].at(-1).id, { state: 'cancel' });
  assert.equal(read(refreshReplenishment(dbArchAuto, { at }), 'stock.warehouse.orderpoint', aRule.id), undefined);

  const synced = applyDiff(base.db, diffDb(base.db, refreshReplenishment(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 3, at), { at })), invOpts);
  assert.ok(synced.records['stock.warehouse.orderpoint'].some((r) => r.auto_created));
  assert.throws(() => applyDiff(base.db, { upserts: { 'stock.warehouse.orderpoint': [{ id: 99999, product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'auto', product_min_qty: 0, product_max_qty: 0, auto_created: true }] }, deletes: {} }, invOpts));
  assert.throws(() => applyDiff(base.db, { upserts: { 'stock.warehouse.orderpoint': [{ id: 99998, product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'manual', product_min_qty: 1, product_max_qty: 2, auto_created: true }] }, deletes: {} }, invOpts));
  const mDb = create(base.db, 'stock.warehouse.orderpoint', { product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0 }).db;
  const mRule = mDb.records['stock.warehouse.orderpoint'].at(-1);
  assert.throws(() => applyDiff(mDb, diffDb(mDb, { ...mDb, records: { ...mDb.records, 'stock.warehouse.orderpoint': mDb.records['stock.warehouse.orderpoint'].map((x) => (x.id === mRule.id ? { ...x, auto_created: true } : x)) } }), invOpts));
});

test('A edge cases: 2 companies, 2 warehouses, transfer, non-storable, UoM, manufactured', () => {
  const at = today();
  const base = makeScenario();
  let db = create(base.db, 'product', { name: 'Cons', type: 'goods', is_storable: false, company_id: 1 }).db;
  const cons = db.records.product.at(-1);
  db = create(db, 'product', { name: 'Svc', type: 'service', company_id: 1 }).db;
  const svc = db.records.product.at(-1);
  db = addPick(addPick(db, 'outgoing', base.wh, base.cust, cons, 4, at), 'outgoing', base.wh, base.cust, svc, 4, at);
  db = create(db, 'stock.warehouse', { name: 'WH2', code: 'WH2', company_id: 1 }).db;
  const wh2 = db.records['stock.warehouse'].at(-1);
  db = create(db, 'stock.location', { name: 'Bin A', usage: 'internal', parent_id: wh2.lot_stock_id, company_id: 1 }).db;
  const childLoc = db.records['stock.location'].at(-1);
  db = addPick(db, 'internal', base.wh, null, base.prod, 5, at, { location_id: base.wh.lot_stock_id, location_dest_id: childLoc.id });
  db = create(db, 'res.company', { name: 'Company 2', horizon_days: 365 }).db;
  const c2 = db.records['res.company'].at(-1);
  db = ensureMainWarehouse(db, c2.id);
  const whC2 = db.records['stock.warehouse'].find((w) => w.company_id === c2.id);
  db = create(db, 'product', { name: 'P-C2', type: 'goods', is_storable: true, company_id: c2.id }).db;
  const prodC2 = db.records.product.at(-1);
  db = addPick(db, 'outgoing', whC2, base.cust, prodC2, 9, at);
  const [unitUom, dozUom] = ['Units', 'Dozens'].map((n) => db.records['uom.uom'].find((u) => u.name === n));
  db = create(db, 'product', { name: 'Eggs', type: 'goods', is_storable: true, uom_id: unitUom.id, uom_po_id: unitUom.id, company_id: 1 }).db;
  const eggs = db.records.product.at(-1);
  db = addPick(db, 'outgoing', base.wh, base.cust, eggs, 2, at, { uom_id: dozUom.id });
  db = create(db, 'product', { name: 'Widget', type: 'goods', is_storable: true, route: 'mto_make', company_id: 1 }).db;
  const widget = db.records.product.at(-1);
  db = create(db, 'mrp.bom', { name: 'BOM-Widget', product_id: widget.id, product_qty: 1, company_id: 1, components: [] }).db;
  db = refreshReplenishment(addPick(db, 'outgoing', base.wh, base.cust, widget, 3, at), { at });
  const rules = search(db, 'stock.warehouse.orderpoint');
  assert.equal(rules.some((r) => r.product_id === cons.id || r.product_id === svc.id || r.product_id === prodC2.id), false);
  assert.equal(rules.some((r) => r.product_id === base.prod.id && r.location_id === base.wh.lot_stock_id), true);
  assert.equal(rules.some((r) => r.location_id === wh2.lot_stock_id || r.location_id === childLoc.id), false);
  assert.equal(rules.find((r) => r.product_id === eggs.id)?.qty_to_order, 24);
  const wRule = rules.find((r) => r.product_id === widget.id);
  // Odoo _get_orderpoint_values: no route of its own; the Manufacture route found for the location is the effective one.
  assert.deepEqual([wRule?.route_id, wRule?.effective_route_id], [null, companyRouteId(db, 'manufacture')]);
  db = orderOrderpoints(db, [wRule.id], at);
  assert.ok(db.records['mrp.production'].some((m) => m.product_id === widget.id && m.product_qty === 3));
  db = refreshReplenishment({ ...db, settings: { ...db.settings, current_company_id: c2.id, allowed_company_ids: [c2.id] } }, { at });
  assert.ok(db.records['stock.warehouse.orderpoint'].some((r) => r.product_id === prodC2.id && r.company_id === c2.id));
  assert.ok(db.records['stock.warehouse.orderpoint'].some((r) => r.product_id === eggs.id && (r.company_id ?? 1) === 1));
});

test('A performance: 2,000 products + 5,000 transfers < 3s', () => {
  const at = today();
  const base = makeScenario();
  const perfDb = structuredClone(base.db);
  for (let i = 0; i < 2000; i += 1) perfDb.records.product.push({ id: 10000 + i, name: `P${i}`, type: 'goods', is_storable: true, active: true, company_id: 1, uom_id: base.prod.uom_id, uom_po_id: base.prod.uom_id });
  const custLoc = perfDb.records['stock.location'].find((l) => l.usage === 'customer')?.id ?? null;
  for (let i = 0; i < 5000; i += 1) perfDb.records['stock.picking'].push({ id: 20000 + i, name: `OUT/P/${i}`, picking_type: 'outgoing', warehouse_id: base.wh.id, location_id: base.wh.lot_stock_id, location_dest_id: custLoc, company_id: 1, scheduled_date: at, state: 'ready', move_ids: [{ id: 30000 + i, product_id: 10000 + (i % 2000), qty: 1, uom_id: base.prod.uom_id, date: at }] });
  const t0 = performance.now();
  const perfOut = refreshReplenishment(perfDb, { at });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 3000, `Expected < 3000ms, got ${elapsed.toFixed(1)}ms`);
  assert.ok(perfOut.records['stock.warehouse.orderpoint'].length >= 2000);
});

test('B Snooze: info, month clamp, guards via applyDiff, legacy auto editable, Wizard UI & mixed refusal', async () => {
  const at = '2026-12-16';
  assert.equal(computeSnoozeEndDate('1_month', '2026-01-31'), '2026-02-28');
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-20', snooze_reason: 'Waiting for price' }, at), 'Dec 20 - Waiting for price');
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-20', snooze_reason: '' }, at), 'Dec 20');
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-16', snooze_reason: 'x' }, at), '');
  const base = makeScenario();
  assert.throws(() => create(base.db, 'stock.warehouse.orderpoint', { product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'auto', snoozed_until: '2026-12-20', product_min_qty: 0, product_max_qty: 0 }), /You can not create a snoozed orderpoint that is not manually triggered\./);
  let db = create(base.db, 'stock.warehouse.orderpoint', { product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'auto', product_min_qty: 1, product_max_qty: 5 }).db;
  const autoRule = db.records['stock.warehouse.orderpoint'].at(-1);
  assert.throws(() => applyDiff(db, { upserts: { 'stock.warehouse.orderpoint': [{ ...autoRule, snoozed_until: '2026-12-20' }] }, deletes: {} }, invOpts), /You can only snooze manual orderpoints\./);
  db = write({ ...db, records: { ...db.records, 'stock.warehouse.orderpoint': db.records['stock.warehouse.orderpoint'].map((r) => (r.id === autoRule.id ? { ...r, snoozed_until: '2026-12-20' } : r)) } }, 'stock.warehouse.orderpoint', autoRule.id, { product_max_qty: 8 });
  assert.equal(read(db, 'stock.warehouse.orderpoint', autoRule.id).product_max_qty, 8);
  db = create(db, 'product', { name: 'Prod 2', type: 'goods', is_storable: true, company_id: 1 }).db;
  db = create(db, 'stock.warehouse.orderpoint', { product_id: db.records.product.at(-1).id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0 }).db;
  const manRule = db.records['stock.warehouse.orderpoint'].at(-1);
  assert.throws(() => snoozeWizardSpec(db, [manRule.id, autoRule.id], at), /You can only snooze manual orderpoints/);
  assert.throws(() => snoozeOrderpoint(db, [manRule.id, autoRule.id], { duration: '1_day' }, at), /You can only snooze manual orderpoints/);
  const host = mountHost();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Wizard } = await import('./views/Wizard.jsx');
  let submitted = null;
  const root = createRoot(host);
  await React.act(async () => { root.render(React.createElement(Wizard, { db, spec: snoozeWizardSpec(db, [manRule.id], at), onConfirm: (v) => { submitted = v; }, onCancel: () => {} })); });
  const durSel = byId(host, 'w-duration');
  assert.equal(props(durSel).value, '1_day');
  assert.ok(allFind(host, (e) => e.className === 'readonly' && e.textContent.includes('Dec 17, 2026')).length === 1);
  await React.act(async () => props(durSel).onChange({ target: { value: '1_month' } }));
  assert.ok(allFind(host, (e) => e.className === 'readonly' && e.textContent.includes('Jan 16, 2027')).length === 1);
  await React.act(async () => props(durSel).onChange({ target: { value: 'custom' } }));
  await React.act(async () => props(byId(host, 'w-snoozed_until')).onChange({ target: { value: '2026-12-25' } }));
  await React.act(async () => props(byId(host, 'w-reason')).onChange({ target: { value: 'Holiday' } }));
  await React.act(async () => props(allFind(host, (e) => e.tagName === 'FORM')[0]).onSubmit({ preventDefault() {} }));
  db = snoozeOrderpoint(db, [manRule.id], submitted, at);
  assert.equal(read(db, 'stock.warehouse.orderpoint', manRule.id).snooze_reason, 'Holiday');
  assert.equal(read(unsnoozeOrderpoint(db, [manRule.id]), 'stock.warehouse.orderpoint', manRule.id).snoozed_until, null);
  await React.act(async () => root.unmount());
});

test('C Information window: MEASURED math, colors, typed demand, Save/Discard, Vendors tab UI', async () => {
  const at = '2026-12-16';
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });
  let db = create(base.db, 'res.partner', { name: 'Beta Vendor', supplier_rank: 1, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { product_id: base.prod.id, partner_id: db.records['res.partner'].at(-1).id, min_qty: 5, price: 3.5, delay: 6, company_id: 1 }).db;
  const s2 = db.records['product.supplierinfo'].at(-1);
  db = create(db, 'stock.warehouse.orderpoint', { product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0 }).db;
  const rule = db.records['stock.warehouse.orderpoint'].at(-1);
  const info = computeOrderpointInfo(db, rule.id, { at });
  assert.equal(info.title, `Replenishment Information for ${base.prod.name} in ${base.c1.name}`);
  assert.deepEqual([info.daysToPurchase, info.orderDeadline, info.vendorLeadTime, info.receiptDate, info.horizonDays], [0, '2026-12-16', 3, '2026-12-19', 365]);
  let s = applySuggestionChange({ min: 0, max: 0, basedOn: 'thirty_days', factor: 100, demand: 0, coverage: 3, frequency: 7 }, { demand: 2.5, coverage: 3, frequency: 7 }, { switchedDemand: true });
  assert.deepEqual([s.basedOn, s.min, s.max], ['custom', 8, 26]);
  s = applySuggestionChange(s, { coverage: 4 });
  assert.deepEqual([s.min, s.max], [10, 28]);
  s = applySuggestionChange(s, { coverage: 2 });
  assert.deepEqual([s.min, s.max], [5, 23]);
  assert.equal(applySuggestionChange({ ...applySuggestionChange(s, { coverage: 3 }), min: 8 }, { frequency: 10 }).max, 33);
  assert.deepEqual([coverageTone(4, 3), coverageTone(3, 3), coverageTone(2, 3)], ['success', 'warning', 'danger']);
  assert.equal(applySuggestionChange({ ...s, demand: 0 }, {}, { recalcDaysOnly: true }).coverage, 0);
  assert.throws(() => saveOrderpointInfo(db, rule.id, { min: 10, max: 5, basedOn: 'custom', factor: 100, demand: 2 }), /Max quantity must/);

  const host = mountHost();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ReplenishmentInfo } = await import('./views/ReplenishmentInfo.jsx');
  const root = createRoot(host);
  let committed = db;
  let closed = false;
  await React.act(async () => { root.render(React.createElement(ReplenishmentInfo, { db: committed, ruleId: rule.id, commit: async (n) => { committed = n; return { ok: true }; }, onClose: () => { closed = true; }, at })); });
  assert.equal(byId(host, 'rep-info-coverage'), undefined);
  await React.act(async () => props(byId(host, 'rep-info-demand')).onChange({ target: { value: '2.' } }));
  assert.equal(props(byId(host, 'rep-info-demand')).value, '2.');
  await React.act(async () => props(byId(host, 'rep-info-demand')).onChange({ target: { value: '2.5' } }));
  await React.act(async () => props(byId(host, 'rep-info-coverage')).onChange({ target: { value: '3' } }));
  await React.act(async () => props(byId(host, 'rep-info-frequency')).onChange({ target: { value: '7' } }));
  await React.act(async () => props(byId(host, 'rep-info-based')).onChange({ target: { value: 'one_week' } }));
  assert.equal(props(byId(host, 'rep-info-min')).value, 8);
  await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Discard')[0]).onClick());
  assert.equal(closed && read(committed, 'stock.warehouse.orderpoint', rule.id).product_max_qty === 0, true);
  await React.act(async () => { root.render(React.createElement(ReplenishmentInfo, { key: 'reopen', db: committed, ruleId: rule.id, commit: async (n) => { committed = n; return { ok: true }; }, onClose: () => {}, at })); });
  await React.act(async () => props(byId(host, 'rep-info-demand')).onChange({ target: { value: '2.5' } }));
  await React.act(async () => props(byId(host, 'rep-info-coverage')).onChange({ target: { value: '3' } }));
  await React.act(async () => props(byId(host, 'rep-info-frequency')).onChange({ target: { value: '7' } }));
  await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Vendors')[0]).onClick());
  await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Choose')[0]).onClick());
  assert.equal(read(committed, 'stock.warehouse.orderpoint', rule.id).supplier_id, s2.id);
  await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Save')[0]).onClick());
  assert.equal(read(applyDiff(db, diffDb(db, committed), invOpts), 'stock.warehouse.orderpoint', rule.id).product_max_qty, 26);
  await React.act(async () => root.unmount());
});

test('D List & ActionView: warnings, undo, deadline red, Category groupBy, open once & quiet duplicate', async () => {
  const at = today();
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });
  let db = addPick(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 7, addDays(at, -10)), 'incoming', base.wh, base.vendor, base.prod, 10, addDays(at, 400));
  db = create(db, 'stock.warehouse.orderpoint', { product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id, company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0 }).db;
  const op = db.records['stock.warehouse.orderpoint'].at(-1);
  assert.deepEqual([hasManualQty({ ...op, qty_to_order_manual: 0 }), hasManualQty({ ...op, qty_to_order_manual: '' }), hasManualQty({ ...op, qty_to_order_manual: 5 })], [false, false, true]);
  assert.ok(orderpointWarnings(op, db, at).some((w) => w.message.includes('excessive stock')));
  assert.ok(orderpointWarnings(op, unlink(db, 'product.supplierinfo', [base.seller.id]), at).some((w) => w.message.includes('missing a way to be replenished')));
  assert.equal(read(removeManualQty(write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 9 }), [op.id]), 'stock.warehouse.orderpoint', op.id).qty_to_order_manual, null);
  assert.ok(groupRecords(db, 'stock.warehouse.orderpoint', db.records['stock.warehouse.orderpoint'], 'product_categ_id').length >= 1);

  const host = mountHost();
  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), clear: () => mem.clear() };
  try {
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { initStore, commit, getDb } = await import('./store.js');
    const { ActionView } = await import('./views/ActionView.jsx');
    await initStore();
    let mountDb = create(base.db, 'product', { name: 'Mount Auto Item', type: 'goods', is_storable: true, company_id: 1 }).db;
    mountDb = addPick(mountDb, 'outgoing', base.wh, base.cust, mountDb.records.product.at(-1), 4, addDays(at, -5));
    await commit(mountDb);
    const leaf = findLeaf(apps.find((a) => a.id === 'inventory'), 'replenishment');
    const root = createRoot(host);
    await React.act(async () => { root.render(React.createElement(ActionView, { leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') })); });
    await React.act(async () => {});
    const autoRule = getDb().records['stock.warehouse.orderpoint'].find((r) => r.auto_created);
    assert.ok(autoRule && allFind(host, (el) => el.tagName === 'TD' && String(props(el)?.className || '').includes('text-danger')).length >= 1);
    assert.ok(allFind(host, (el) => String(props(el)?.className || '').includes('badge-warning')).length >= 1);
    await React.act(async () => { await commit(write(getDb(), 'stock.warehouse.orderpoint', autoRule.id, { qty_to_order_manual: 6 })); });
    await React.act(async () => props(allFind(host, (el) => el.tagName === 'BUTTON' && props(el)?.title === 'Remove manual quantity')[0]).onClick());
    assert.equal(read(getDb(), 'stock.warehouse.orderpoint', autoRule.id).qty_to_order_manual, null);
    await React.act(async () => root.unmount());

    let serverDb = create(base.db, 'product', { name: 'Race Prod', type: 'goods', is_storable: true, company_id: 1 }).db;
    const raceProd = serverDb.records.product.at(-1);
    serverDb = addPick(serverDb, 'outgoing', base.wh, base.cust, raceProd, 5, at);
    const otherUserDb = refreshReplenishment(serverDb, { at });
    const [prevFetch, prevSetInt, prevAlert, alerts] = [globalThis.fetch, globalThis.setInterval, globalThis.alert, []];
    let userApps = ['sales'];
    globalThis.alert = (m) => alerts.push(m);
    globalThis.setInterval = () => 0;
    globalThis.fetch = async (url) => {
      const jsonRes = (data, status = 200) => ({ ok: status < 400, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => data });
      if (url === '/api/session') return jsonRes({ name: 'U', login: 'u', isAdmin: false, apps: userApps });
      if (url === '/api/db') return jsonRes(serverDb);
      return url === '/api/diff' ? jsonRes({ error: 'A reordering rule already exists for this product and location', db: otherUserDb }, 400) : jsonRes({});
    };
    try {
      const root2 = createRoot(host);
      await initStore();
      await React.act(async () => { root2.render(React.createElement(ActionView, { key: 'no-perm', leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') })); });
      await React.act(async () => {});
      assert.equal((getDb().records['stock.warehouse.orderpoint'] ?? []).length, 0);
      userApps = ['inventory'];
      await initStore();
      await React.act(async () => { root2.render(React.createElement(ActionView, { key: 'race', leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') })); });
      await React.act(async () => {});
      assert.equal(alerts.length, 0);
      assert.equal(allFind(host, (el) => props(el)?.role === 'alert').length, 0);
      assert.ok(getDb().records['stock.warehouse.orderpoint'].some((r) => r.product_id === raceProd.id));
      await React.act(async () => root2.unmount());
    } finally { setActor(null); globalThis.fetch = prevFetch; globalThis.setInterval = prevSetInt; globalThis.alert = prevAlert; }
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('Item 1 & 2: Order/Order To Max/Automate return { db, notice }, ActionView & FormView show/clear notice and redirect deleted auto rule', async () => {
  const at = today();
  const base = makeScenario();
  let db = create(base.db, 'res.partner', { name: 'Second Vendor', supplier_rank: 1, company_id: 1 }).db;
  const v2 = db.records['res.partner'].at(-1);
  db = create(db, 'product', { name: 'Prod Two', type: 'goods', is_storable: true, company_id: 1 }).db;
  const p2 = db.records.product.at(-1);
  db = create(db, 'product.supplierinfo', { product_id: p2.id, partner_id: v2.id, min_qty: 1, price: 6, delay: 2, company_id: 1 }).db;
  db = addPick(addPick(db, 'outgoing', base.wh, base.cust, base.prod, 5, at), 'outgoing', base.wh, base.cust, p2, 4, at);
  db = refreshReplenishment(db, { at });
  const r1 = search(db, 'stock.warehouse.orderpoint').find((r) => r.product_id === base.prod.id);
  const r2 = search(db, 'stock.warehouse.orderpoint').find((r) => r.product_id === p2.id);

  const orderAction = models['stock.warehouse.orderpoint'].listActions.find((a) => a.label === 'Order').run;
  const maxAction = models['stock.warehouse.orderpoint'].listActions.find((a) => a.label === 'Order To Max').run;
  const autoAction = models['stock.warehouse.orderpoint'].listActions.find((a) => a.label === 'Automate').run;

  // Single document notice
  const singleRes = orderAction(db, [r1.id]);
  assert.ok(singleRes.db?.records && singleRes.notice);
  assert.equal(singleRes.notice.message, 'The following replenishment order has been generated');
  assert.equal(singleRes.notice.links.length, 1);
  assert.match(singleRes.notice.links[0].href, /^#\/open\/purchase\.order\/\d+$/);

  // Multiple documents notice
  const multiRes = orderAction(db, [r1.id, r2.id]);
  assert.equal(multiRes.notice.message, 'The following replenishment orders have been generated');
  assert.equal(multiRes.notice.links.length, 2);

  // Nothing to order notice
  const zeroRuleDb = create(base.db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0,
  }).db;
  const zeroRule = zeroRuleDb.records['stock.warehouse.orderpoint'].at(-1);
  const emptyRes = orderAction(zeroRuleDb, [zeroRule.id]);
  assert.equal(emptyRes.notice.message, 'Nothing to order.');
  assert.equal(emptyRes.notice.links?.length ?? 0, 0);
  assert.equal(maxAction(zeroRuleDb, [zeroRule.id]).notice.message, 'Nothing to order.');
  assert.equal(autoAction(zeroRuleDb, [zeroRule.id]).notice.message, 'Nothing to order.');

  // ActionView notice display, close, next action, menu change, company change
  const host = mountHost();
  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), clear: () => mem.clear() };
  try {
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { initStore, commit, getDb } = await import('./store.js');
    const { ActionView } = await import('./views/ActionView.jsx');
    const { FormView } = await import('./views/FormView.jsx');
    await initStore();

    let uiDb = create(db, 'res.company', { name: 'Company Two' }).db;
    const c2 = uiDb.records['res.company'].at(-1);
    await commit(uiDb);
    const invApp = apps.find((a) => a.id === 'inventory');
    const leaf = findLeaf(invApp, 'replenishment');
    const root = createRoot(host);
    await React.act(async () => {
      root.render(React.createElement(ActionView, { leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
    });
    await React.act(async () => {});

    const orderBtn = allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order')[0];
    await React.act(async () => props(orderBtn).onClick());
    const statusBox = () => allFind(host, (e) => props(e)?.role === 'status' && String(props(e)?.className || '').includes('alert-info'))[0];
    assert.ok(statusBox(), 'ActionView renders alert-info status notice');
    assert.ok(statusBox().textContent.includes('The following replenishment orders have been generated'));
    const links = allFind(statusBox(), (e) => e.tagName === 'A');
    assert.equal(links.length, 2);
    assert.match(props(links[0]).href, /^#\/open\/purchase\.order\/\d+$/);

    // Close button clears notice
    const closeBtn = allFind(statusBox(), (e) => e.tagName === 'BUTTON')[0];
    await React.act(async () => props(closeBtn).onClick());
    assert.equal(statusBox(), undefined);

    // Another action shows new notice or clears old notice
    await commit(addPick(getDb(), 'outgoing', base.wh, base.cust, base.prod, 2, at));
    const refreshedDb = refreshReplenishment(getDb(), { at });
    await commit(refreshedDb);
    const rSingle = search(getDb(), 'stock.warehouse.orderpoint').find((r) => r.product_id === base.prod.id);
    assert.ok(rSingle);
    await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order')[0]).onClick());
    assert.ok(statusBox()?.textContent.includes('The following replenishment order has been generated'));

    // Running another action clears previous notice
    await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order To Max')[0]).onClick());
    assert.equal(statusBox(), undefined);

    // Company change clears notice
    await commit(addPick(getDb(), 'outgoing', base.wh, base.cust, p2, 3, at));
    await commit(refreshReplenishment(getDb(), { at }));
    await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order')[0]).onClick());
    assert.ok(statusBox());
    await React.act(async () => {
      await commit({ ...getDb(), settings: { ...getDb().settings, current_company_id: c2.id, allowed_company_ids: [c2.id] } });
    });
    assert.equal(statusBox(), undefined);

    // Menu change clears notice
    await React.act(async () => {
      await commit({ ...getDb(), settings: { ...getDb().settings, current_company_id: 1, allowed_company_ids: [1] } });
    });
    await commit(addPick(getDb(), 'outgoing', base.wh, base.cust, base.prod, 2, at));
    await commit(refreshReplenishment(getDb(), { at }));
    await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order')[0]).onClick());
    assert.ok(statusBox());
    const prodLeaf = findLeaf(invApp, 'products');
    await React.act(async () => {
      root.render(React.createElement(ActionView, { leaf: prodLeaf, base: '#/inventory/products', params: new URLSearchParams('view=list') }));
    });
    assert.equal(statusBox(), undefined);

    // FormView: manual rule shows notice on form, clears on next action or record change
    const manRes = create(getDb(), 'stock.warehouse.orderpoint', {
      product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
      company_id: 1, trigger: 'manual', product_min_qty: 10, product_max_qty: 20,
    });
    const man2Res = create(manRes.db, 'stock.warehouse.orderpoint', {
      product_id: p2.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
      company_id: 1, trigger: 'manual', product_min_qty: 10, product_max_qty: 20,
    });
    await commit(man2Res.db);
    await React.act(async () => {
      root.render(React.createElement(FormView, { leaf, id: String(manRes.id), base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
    });
    await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order')[0]).onClick());
    assert.ok(statusBox()?.textContent.includes('The following replenishment order has been generated'));
    await React.act(async () => {
      root.render(React.createElement(FormView, { leaf, id: String(man2Res.id), base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
    });
    assert.equal(statusBox(), undefined);

    // Item 2: FormView Order & Order To Max on auto_created rule redirect to list and keep notice
    for (const btnLabel of ['Order', 'Order To Max']) {
      let autoDb = refreshReplenishment(addPick(base.db, 'outgoing', base.wh, base.cust, base.prod, 4, at), { at });
      const autoRule = search(autoDb, 'stock.warehouse.orderpoint').find((r) => r.auto_created && r.product_id === base.prod.id);
      await commit(autoDb);
      globalThis.location.hash = `#/inventory/replenishment/${autoRule.id}?view=list`;
      await React.act(async () => {
        root.render(React.createElement(FormView, { key: `auto-${btnLabel}`, leaf, id: String(autoRule.id), base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
      });
      await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === btnLabel)[0]).onClick());
      assert.equal(read(getDb(), 'stock.warehouse.orderpoint', autoRule.id), undefined);
      assert.equal(globalThis.location.hash, '#/inventory/replenishment?view=list');
      await React.act(async () => {
        root.render(React.createElement(ActionView, { key: `list-${btnLabel}`, leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
      });
      assert.ok(statusBox()?.textContent.includes('The following replenishment order has been generated'));
      assert.equal(allFind(statusBox(), (e) => e.tagName === 'A').length, 1);
      // Consumed once
      await React.act(async () => {
        root.render(React.createElement(ActionView, { key: `list-2-${btnLabel}`, leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
      });
      assert.equal(statusBox(), undefined);
    }
    await React.act(async () => root.unmount());
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('Item 5: ReplenishmentInfo formats numbers like lists and uses dir="ltr" for forecast and To Order', async () => {
  const at = today();
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });
  let db = write(base.db, 'product.supplierinfo', base.seller.id, { min_qty: 0.1 + 0.2, price: 12.5 });
  db = addPick(db, 'outgoing', base.wh, base.cust, base.prod, 5, at);
  db = create(db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0,
  }).db;
  const rule = db.records['stock.warehouse.orderpoint'].at(-1);

  const host = mountHost();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ReplenishmentInfo } = await import('./views/ReplenishmentInfo.jsx');
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(ReplenishmentInfo, { db, ruleId: rule.id, commit: async () => ({ ok: true }), onClose: () => {}, at }));
  });
  const ltrSpans = allFind(host, (e) => e.tagName === 'SPAN' && props(e)?.dir === 'ltr');
  assert.ok(ltrSpans.some((s) => s.textContent === '-5.00'), 'negative forecast shown in dir="ltr" span formatted like list');
  assert.ok(ltrSpans.some((s) => s.textContent === '5.00'), 'To Order shown in dir="ltr" span formatted like list');
  await React.act(async () => props(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Vendors')[0]).onClick());
  assert.equal(host.textContent.includes('0.30000000000000004'), false);
  assert.ok(host.textContent.includes('0.30'));
  assert.ok(host.textContent.includes('$12.50'));
  await React.act(async () => root.unmount());
});

test('Item 6: findMissingAutoRules skips other-company BoM, keeps this company BoM', () => {
  const at = today();
  const base = makeScenario();
  let db = create(base.db, 'res.company', { name: 'Other Co', horizon_days: 365 }).db;
  const c2 = db.records['res.company'].at(-1);
  const mkProd = (d, name) => {
    const res = create(d, 'product', { name, type: 'goods', is_storable: true, company_id: 1 });
    return [res.db, res.id];
  };
  let pPlain, pNorm, pOther;
  [db, pPlain] = mkProd(db, 'Plain Prod');
  [db, pNorm] = mkProd(db, 'Normal BoM Prod');
  [db, pOther] = mkProd(db, 'Other Co BoM Prod');
  db = create(db, 'mrp.bom', { name: 'Normal BoM', product_id: pNorm, product_qty: 1, company_id: 1, components: [] }).db;
  db = create(db, 'mrp.bom', { name: 'C2 BoM', product_id: pOther, product_qty: 1, company_id: c2.id, components: [] }).db;
  db = addPick(db, 'outgoing', base.wh, base.cust, { id: pPlain, uom_id: base.prod.uom_id }, 3, at);
  db = addPick(db, 'outgoing', base.wh, base.cust, { id: pNorm, uom_id: base.prod.uom_id }, 3, at);
  db = addPick(db, 'outgoing', base.wh, base.cust, { id: pOther, uom_id: base.prod.uom_id }, 3, at);
  const out = refreshReplenishment(db, { at });
  const rules = search(out, 'stock.warehouse.orderpoint');
  const kind = (productId) => {
    const r = rules.find((x) => x.product_id === productId);
    return [r?.route_id, orderpointKind(out, r)];
  };
  assert.deepEqual(kind(pPlain), [null, 'buy']);
  assert.deepEqual(kind(pNorm), [null, 'manufacture']);
  assert.deepEqual(kind(pOther), [null, 'buy']);
  assert.equal(rules.find((r) => r.product_id === pNorm)?.effective_route_id, companyRouteId(out, 'manufacture'));
});

test('Item 6b: findMissingAutoRules ignores an older stored BoM that still carries type phantom/kit', () => {
  const at = today();
  const base = makeScenario();
  let db = base.db;
  const mkProd = (d, name) => {
    const res = create(d, 'product', { name, type: 'goods', is_storable: true, company_id: 1 });
    return [res.db, res.id];
  };
  let pPhantom, pKit, pNorm;
  [db, pPhantom] = mkProd(db, 'Legacy Phantom Prod');
  [db, pKit] = mkProd(db, 'Legacy Kit Prod');
  [db, pNorm] = mkProd(db, 'Normal BoM Prod');
  db = create(db, 'mrp.bom', { name: 'Normal BoM', product_id: pNorm, product_qty: 1, company_id: 1, components: [] }).db;
  // mrp.bom declares no `type`; older local or imported data may still hold one, so put those records in directly.
  for (const [name, productId, type] of [['Legacy Phantom', pPhantom, 'phantom'], ['Legacy Kit', pKit, 'kit']]) {
    const made = create(db, 'mrp.bom', { name, product_id: productId, product_qty: 1, company_id: 1, components: [] });
    db = { ...made.db, records: { ...made.db.records, 'mrp.bom': made.db.records['mrp.bom'].map((b) => (b.id === made.id ? { ...b, type } : b)) } };
  }
  for (const id of [pPhantom, pKit, pNorm]) db = addPick(db, 'outgoing', base.wh, base.cust, { id, uom_id: base.prod.uom_id }, 3, at);
  const out = refreshReplenishment(db, { at });
  const rules = search(out, 'stock.warehouse.orderpoint');
  assert.equal(orderpointKind(out, rules.find((r) => r.product_id === pPhantom)), 'buy');
  assert.equal(orderpointKind(out, rules.find((r) => r.product_id === pKit)), 'buy');
  assert.equal(orderpointKind(out, rules.find((r) => r.product_id === pNorm)), 'manufacture');
});

test('Item 7: computeSnoozeInfo formats month name in current language', async () => {
  const at = '2026-12-16';
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-20', snooze_reason: 'Waiting for price' }, at), 'Dec 20 - Waiting for price');
  const prevStorage = globalThis.localStorage;
  try {
    globalThis.localStorage = { getItem: (k) => (k === 'mizan-lang' ? 'ar' : null), setItem() {} };
    const { dateLocale: arLocale } = await import(`./i18n.js?snooze-ar=${Date.now()}`);
    const out = computeSnoozeInfo({ snoozed_until: '2026-12-20', snooze_reason: 'Waiting for price' }, at, arLocale);
    assert.notEqual(out, 'Dec 20 - Waiting for price');
    assert.match(out, /[\u0600-\u06FF]/);
    assert.ok(out.endsWith(' - Waiting for price'));
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('choosing a vendor raises a manual rule to that vendor minimum, and leaves an automatic rule alone (observed on Odoo 20)', () => {
  const { db: base, wh, vendor, prod } = makeScenario();
  const made = create(base, 'product.supplierinfo', { product_id: prod.id, partner_id: vendor.id, min_qty: 40, price: 3, company_id: 1 });
  const big = made.db.records['product.supplierinfo'].at(-1);
  const small = made.db.records['product.supplierinfo'].at(-2);
  const rule = { product_id: prod.id, location_id: wh.lot_stock_id, warehouse_id: wh.id, company_id: 1, product_min_qty: 10, product_max_qty: 20 };
  const manual = create(made.db, 'stock.warehouse.orderpoint', { ...rule, trigger: 'manual' }).db;
  const id = manual.records['stock.warehouse.orderpoint'].at(-1).id;
  const state = (d) => { const r = read(d, 'stock.warehouse.orderpoint', id); return [r.supplier_id, r.qty_to_order, r.qty_to_order_manual ?? null]; };
  assert.deepEqual(state(selectOrderpointVendor(manual, id, small.id)), [small.id, 20, null]);
  const raised = selectOrderpointVendor(manual, id, big.id);
  assert.deepEqual(state(raised), [big.id, 40, 40]);
  assert.deepEqual(state(selectOrderpointVendor(raised, id, small.id)), [small.id, 40, 40]);
  const auto = write(manual, 'stock.warehouse.orderpoint', id, { trigger: 'auto' });
  assert.equal(state(selectOrderpointVendor(auto, id, big.id))[2], null);
  assert.equal(state(applyDiff(manual, diffDb(manual, raised), invOpts))[2], 40);
});

test('a custom snooze must end after today', () => {
  const { db: base, wh, prod } = makeScenario();
  const db = create(base, 'stock.warehouse.orderpoint', { product_id: prod.id, location_id: wh.lot_stock_id, warehouse_id: wh.id, company_id: 1, trigger: 'manual', product_min_qty: 0, product_max_qty: 0 }).db;
  const id = db.records['stock.warehouse.orderpoint'].at(-1).id;
  for (const end of ['2026-12-15', '2026-12-16']) {
    assert.throws(() => snoozeOrderpoint(db, [id], { duration: 'custom', snoozed_until: end }, '2026-12-16'), /must be after today/);
  }
  assert.equal(read(snoozeOrderpoint(db, [id], { duration: 'custom', snoozed_until: '2026-12-17' }, '2026-12-16'), 'stock.warehouse.orderpoint', id).snoozed_until, '2026-12-17');
});

test('a buy-on-order product with a bill of materials gets a buy rule and is bought', () => {
  const { db: base, wh, prod, cust } = makeScenario();
  let db = write(base, 'product', prod.id, { route: 'mto_buy' });
  db = create(db, 'mrp.bom', { name: 'BoM Bolt', product_id: prod.id, product_qty: 1, company_id: 1, components: [{ product_id: db.records.product[0].id, qty: 1 }] }).db;
  db = addPick(db, 'outgoing', wh, cust, prod, 7, today());
  db = refreshReplenishment(db);
  const rule = read(db, 'stock.warehouse.orderpoint', db.records['stock.warehouse.orderpoint'].find((r) => r.product_id === prod.id).id);
  // The product's own Buy route is found before the warehouse's Manufacture route (Odoo _get_rule).
  assert.deepEqual([rule.route_id, rule.effective_route_id, orderpointKind(db, rule)], [null, companyRouteId(db, 'buy'), 'buy']);
  const made = (d) => [d.records['mrp.production']?.length ?? 0, d.records['purchase.order'].length];
  const [mos, pos] = made(db);
  assert.deepEqual(made(orderOrderpoints(db, [rule.id])), [mos, pos + 1]);
  assert.equal(models['stock.warehouse.orderpoint'].onchange({ product_id: prod.id }, 'product_id', db).route_id, undefined);
});
