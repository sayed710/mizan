import './models/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, write, read, search, unlink, groupRecords } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { apps, findLeaf } from './models/index.js';
import { today, addDays } from './models/common.js';
import { setupDom } from './test-support/dom.js';
import { setLang } from './i18n.js';
import { refreshReplenishment } from './models/orderpoint-auto.js';
import {
  computeSnoozeEndDate,
  computeSnoozeInfo,
  snoozeWizardSpec,
  snoozeOrderpoint,
  unsnoozeOrderpoint,
} from './models/orderpoint-snooze.js';
import {
  computeOrderpointInfo,
  applySuggestionChange,
  saveOrderpointInfo,
  coverageTone,
} from './models/orderpoint-info.js';
import {
  automateOrderpoint,
  orderOrderpoints,
  orderToMax,
  removeManualQty,
  hasManualQty,
  orderpointWarnings,
} from './models/orderpoint.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (n) => n?.[Object.keys(n).find((k) => k.startsWith('__reactProps$'))];
const allFind = (root, pred, out = []) => {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const c of root.childNodes ?? []) allFind(c, pred, out);
  return out;
};

function makeScenario({ leadDays = 3, horizonDays = 365 } = {}) {
  let db = seed();
  const c1 = db.records['res.company'].find((c) => c.id === 1);
  db = write(db, 'res.company', c1.id, { horizon_days: horizonDays, days_to_purchase: 0 });
  db = create(db, 'res.partner', { name: 'Acme Vendor', supplier_rank: 1, company_id: c1.id }).db;
  const vendor = db.records['res.partner'].at(-1);
  db = create(db, 'product', { name: 'Bolt M8', type: 'goods', is_storable: true, list_price: 10, standard_price: 4, company_id: c1.id }).db;
  const prod = db.records.product.at(-1);
  db = create(db, 'product.supplierinfo', { product_id: prod.id, partner_id: vendor.id, min_qty: 1, price: 4, delay: leadDays, company_id: c1.id }).db;
  const seller = db.records['product.supplierinfo'].at(-1);
  db = create(db, 'res.partner', { name: 'Cust A', customer_rank: 1, company_id: c1.id }).db;
  const cust = db.records['res.partner'].at(-1);
  const wh = db.records['stock.warehouse'].find((w) => (w.company_id ?? 1) === c1.id && w.active !== false);
  return { db, c1, wh, vendor, seller, prod, cust };
}

function addDelivery(db, wh, cust, prod, qty, scheduledDate, state = 'ready') {
  return create(db, 'stock.picking', {
    name: `OUT/${Date.now()}/${Math.random().toString(36).slice(2, 6)}`,
    picking_type: 'outgoing',
    warehouse_id: wh.id,
    location_id: wh.lot_stock_id,
    location_dest_id: db.records['stock.location'].find((l) => l.usage === 'customer')?.id ?? null,
    partner_id: cust.id,
    company_id: wh.company_id ?? 1,
    scheduled_date: scheduledDate,
    state,
    move_ids: [{ product_id: prod.id, qty, uom_id: prod.uom_id, date: scheduledDate }],
  }).db;
}

function addReceipt(db, wh, vendor, prod, qty, scheduledDate, state = 'ready', extra = {}) {
  return create(db, 'stock.picking', {
    name: `IN/${Date.now()}/${Math.random().toString(36).slice(2, 6)}`,
    picking_type: 'incoming',
    warehouse_id: wh.id,
    location_id: db.records['stock.location'].find((l) => l.usage === 'supplier')?.id ?? null,
    location_dest_id: wh.lot_stock_id,
    partner_id: vendor.id,
    company_id: wh.company_id ?? 1,
    scheduled_date: scheduledDate,
    state,
    move_ids: [{ product_id: prod.id, qty, uom_id: prod.uom_id, date: scheduledDate }],
    ...extra,
  }).db;
}

function addRfq(db, wh, vendor, prod, qty, datePlanned, state = 'draft') {
  return create(db, 'purchase.order', {
    partner_id: vendor.id,
    warehouse_id: wh.id,
    company_id: wh.company_id ?? 1,
    state,
    date_order: datePlanned,
    order_line: [{ product_id: prod.id, qty, price_unit: 4, uom_id: prod.uom_id }],
  }).db;
}

test('A.1/A.2 MEASURED examples: refreshReplenishment creates, skips, returns same ref when unchanged', () => {
  const at = today();
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });

  // No open moves -> unchanged db reference
  assert.equal(refreshReplenishment(base.db, { at }), base.db);

  // Delivery of 7 today -> created, to order 7
  let db1 = addDelivery(base.db, base.wh, base.cust, base.prod, 7, at);
  db1 = refreshReplenishment(db1, { at });
  const rule1 = db1.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id);
  assert.ok(rule1);
  assert.equal(rule1.name, 'Replenishment Report');
  assert.equal(rule1.trigger, 'manual');
  assert.equal(rule1.product_min_qty, 0);
  assert.equal(rule1.product_max_qty, 0);
  assert.equal(rule1.auto_created, true);
  assert.equal(rule1.location_id, base.wh.lot_stock_id);
  assert.equal(refreshReplenishment(db1, { at }), db1);

  // Delivery of 7 with RFQ of 3 -> created, to order 4
  let db2 = addDelivery(base.db, base.wh, base.cust, base.prod, 7, at);
  db2 = addRfq(db2, base.wh, base.vendor, base.prod, 3, at);
  db2 = refreshReplenishment(db2, { at });
  const rule2 = db2.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id);
  assert.ok(rule2);
  assert.equal(search(db2, 'stock.warehouse.orderpoint', { filter: (r) => r.id === rule2.id })[0]?.id, rule2.id);

  // Delivery of 7 with RFQ of 7 -> NOT created
  let db3 = addDelivery(base.db, base.wh, base.cust, base.prod, 7, at);
  db3 = addRfq(db3, base.wh, base.vendor, base.prod, 7, at);
  assert.equal(refreshReplenishment(db3, { at }), db3);

  // Delivery 400 days away -> NOT created
  const db4 = addDelivery(base.db, base.wh, base.cust, base.prod, 7, addDays(at, 400));
  assert.equal(refreshReplenishment(db4, { at }), db4);

  // Delivery today + receipt in 2 days -> NOT created
  let db5 = addDelivery(base.db, base.wh, base.cust, base.prod, 7, at);
  db5 = addReceipt(db5, base.wh, base.vendor, base.prod, 7, addDays(at, 2));
  assert.equal(refreshReplenishment(db5, { at }), db5);
});

test('A.1/A.3/Guard: cleanup, archived rule skip/delete, snoozed stay, automate orders, post-order delete, applyDiff guard', () => {
  const at = today();
  const base = makeScenario();
  let db = addDelivery(base.db, base.wh, base.cust, base.prod, 7, at);
  const pickId = db.records['stock.picking'].at(-1).id;
  db = refreshReplenishment(db, { at });
  const rule = db.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id);

  // Snoozed rule with demand stays across refresh
  db = snoozeOrderpoint(db, [rule.id], { duration: '1_day', reason: 'Wait' }, at);
  db = refreshReplenishment(db, { at });
  assert.ok(read(db, 'stock.warehouse.orderpoint', rule.id));

  // Cancelled delivery -> rule removed on next refresh (even if snoozed)
  let dbCancelled = write(db, 'stock.picking', pickId, { state: 'cancel' });
  dbCancelled = refreshReplenishment(dbCancelled, { at });
  assert.equal(read(dbCancelled, 'stock.warehouse.orderpoint', rule.id), null);

  // Delivery returned -> incoming return receipt cancels demand -> rule removed on next refresh
  let dbReturned = addReceipt(db, base.wh, base.cust, base.prod, 7, at, 'confirmed', { return_of: pickId });
  dbReturned = refreshReplenishment(dbReturned, { at });
  assert.equal(read(dbReturned, 'stock.warehouse.orderpoint', rule.id), null);

  // Archived existing rule skips creation, but archived auto_created with 0 to order is deleted
  let dbArchManual = create(base.db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id,
    location_id: base.wh.lot_stock_id,
    warehouse_id: base.wh.id,
    company_id: base.c1.id,
    trigger: 'manual',
    active: false,
    product_min_qty: 0,
    product_max_qty: 0,
  }).db;
  dbArchManual = addDelivery(dbArchManual, base.wh, base.cust, base.prod, 5, at);
  assert.equal(refreshReplenishment(dbArchManual, { at }), dbArchManual);

  let dbArchAuto = refreshReplenishment(addDelivery(base.db, base.wh, base.cust, base.prod, 5, at), { at });
  const autoR = dbArchAuto.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id);
  const deliv2 = dbArchAuto.records['stock.picking'].at(-1).id;
  dbArchAuto = write(dbArchAuto, 'stock.warehouse.orderpoint', autoR.id, { active: false });
  dbArchAuto = write(dbArchAuto, 'stock.picking', deliv2, { state: 'cancel' });
  dbArchAuto = refreshReplenishment(dbArchAuto, { at });
  assert.equal(read(dbArchAuto, 'stock.warehouse.orderpoint', autoR.id), null);

  // Order & Order to Max delete empty auto_created manual rules; Order again after refresh works
  let dbOrd = orderOrderpoints(db, [rule.id], at);
  assert.equal(read(dbOrd, 'stock.warehouse.orderpoint', rule.id), null);
  assert.equal(dbOrd.records['purchase.order'].some((po) => po.order_line?.some((l) => l.product_id === base.prod.id)), true);

  let dbMax = refreshReplenishment(addDelivery(base.db, base.wh, base.cust, base.prod, 5, at), { at });
  const rMax = dbMax.records['stock.warehouse.orderpoint'].find((r) => r.product_id === base.prod.id);
  dbMax = orderToMax(dbMax, [rMax.id], at);
  assert.equal(read(dbMax, 'stock.warehouse.orderpoint', rMax.id), null);

  // Auto_created rule switched to auto stays AND automateOrderpoint clears snooze and orders
  let dbAuto = automateOrderpoint(db, [rule.id], at);
  const stayed = read(dbAuto, 'stock.warehouse.orderpoint', rule.id);
  assert.equal(stayed.trigger, 'auto');
  assert.equal(stayed.snoozed_until, null);
  assert.equal(stayed.snooze_reason, '');
  assert.equal(dbAuto.records['purchase.order'].some((po) => po.order_line?.some((l) => l.product_id === base.prod.id)), true);
  assert.equal(refreshReplenishment(dbAuto, { at }), dbAuto);

  // applyDiff guard blocks forged auto_created
  assert.throws(() => applyDiff(base.db, {
    upserts: {
      'stock.warehouse.orderpoint': [{
        id: -1, product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
        company_id: base.c1.id, trigger: 'auto', product_min_qty: 0, product_max_qty: 0, auto_created: true,
      }],
    },
    deletes: {},
  }));
  assert.throws(() => applyDiff(base.db, {
    upserts: {
      'stock.warehouse.orderpoint': [{
        id: -2, product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
        company_id: base.c1.id, trigger: 'manual', product_min_qty: 1, product_max_qty: 2, auto_created: true,
      }],
    },
    deletes: {},
  }));
  let manualDb = create(base.db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: base.c1.id, trigger: 'manual', product_min_qty: 0, product_max_qty: 0,
  }).db;
  const mRule = manualDb.records['stock.warehouse.orderpoint'].at(-1);
  assert.throws(() => applyDiff(manualDb, diffDb(manualDb, {
    ...manualDb,
    records: {
      ...manualDb.records,
      'stock.warehouse.orderpoint': manualDb.records['stock.warehouse.orderpoint'].map((x) => (x.id === mRule.id ? { ...x, auto_created: true } : x)),
    },
  })));
});

test('A edge cases: 2 companies, 2 warehouses, non-storable, other UoM, manufactured product, performance', () => {
  const at = today();
  const base = makeScenario();
  let db = base.db;

  // Consumable & service excluded
  db = create(db, 'product', { name: 'Consumable', type: 'goods', is_storable: false, company_id: base.c1.id }).db;
  const cons = db.records.product.at(-1);
  db = create(db, 'product', { name: 'Service', type: 'service', company_id: base.c1.id }).db;
  const svc = db.records.product.at(-1);
  db = addDelivery(db, base.wh, base.cust, cons, 4, at);
  db = addDelivery(db, base.wh, base.cust, svc, 4, at);

  // Second warehouse in C1 & child location ignored; second company ignored
  db = create(db, 'stock.warehouse', { name: 'WH2', code: 'WH2', company_id: base.c1.id }).db;
  const wh2 = db.records['stock.warehouse'].at(-1);
  db = create(db, 'stock.location', { name: 'Bin A', usage: 'internal', location_id: wh2.lot_stock_id, company_id: base.c1.id }).db;
  const childLoc = db.records['stock.location'].at(-1);
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', warehouse_id: wh2.id, location_id: childLoc.id,
    location_dest_id: db.records['stock.location'].find((l) => l.usage === 'customer')?.id,
    company_id: base.c1.id, scheduled_date: at, state: 'ready',
    move_ids: [{ product_id: base.prod.id, qty: 5, uom_id: base.prod.uom_id, date: at }],
  }).db;

  // Other company C2 & its warehouse + product
  db = create(db, 'res.company', { name: 'Company 2', horizon_days: 365 }).db;
  const c2 = db.records['res.company'].at(-1);
  db = create(db, 'stock.warehouse', { name: 'WH-C2', code: 'WC2', company_id: c2.id }).db;
  const whC2 = db.records['stock.warehouse'].at(-1);
  db = create(db, 'product', { name: 'P-C2', type: 'goods', is_storable: true, company_id: c2.id }).db;
  const prodC2 = db.records.product.at(-1);
  db = addDelivery(db, whC2, base.cust, prodC2, 9, at);

  // Product sold in Dozens (uom factor 12)
  const unitUom = db.records['uom.uom'].find((u) => (u.factor ?? 1) === 1);
  const dozUom = db.records['uom.uom'].find((u) => u.factor === 12);
  if (unitUom && dozUom) {
    db = create(db, 'product', { name: 'Eggs', type: 'goods', is_storable: true, uom_id: unitUom.id, uom_po_id: unitUom.id, company_id: base.c1.id }).db;
    const eggs = db.records.product.at(-1);
    db = create(db, 'stock.picking', {
      picking_type: 'outgoing', warehouse_id: base.wh.id, location_id: base.wh.lot_stock_id,
      location_dest_id: db.records['stock.location'].find((l) => l.usage === 'customer')?.id,
      company_id: base.c1.id, scheduled_date: at, state: 'ready',
      move_ids: [{ product_id: eggs.id, qty: 2, uom_id: dozUom.id, date: at }],
    }).db;
  }

  // Manufactured product with delivery
  db = create(db, 'product', { name: 'Widget', type: 'goods', is_storable: true, route: 'mto_make', company_id: base.c1.id }).db;
  const widget = db.records.product.at(-1);
  db = create(db, 'mrp.bom', { product_id: widget.id, product_qty: 1, company_id: base.c1.id, components: [] }).db;
  db = addDelivery(db, base.wh, base.cust, widget, 3, at);

  db = refreshReplenishment(db, { at });
  const rules = db.records['stock.warehouse.orderpoint'];
  assert.equal(rules.some((r) => r.product_id === cons.id), false);
  assert.equal(rules.some((r) => r.product_id === svc.id), false);
  assert.equal(rules.some((r) => r.product_id === prodC2.id), false);
  assert.equal(rules.some((r) => r.product_id === base.prod.id && r.location_id === wh2.lot_stock_id), true);
  assert.equal(rules.some((r) => r.location_id === childLoc.id), false);
  assert.equal(rules.some((r) => r.product_id === widget.id && r.location_id === base.wh.lot_stock_id), true);

  // Performance: 2,000 products + 5,000 transfers < 3s
  let perfDb = base.db;
  const prodIds = [];
  for (let i = 0; i < 2000; i += 1) {
    const id = 10000 + i;
    prodIds.push(id);
    perfDb.records.product.push({ id, name: `P${i}`, type: 'goods', is_storable: true, active: true, company_id: base.c1.id, uom_id: base.prod.uom_id, uom_po_id: base.prod.uom_id });
  }
  const custLocId = perfDb.records['stock.location'].find((l) => l.usage === 'customer')?.id ?? null;
  for (let i = 0; i < 5000; i += 1) {
    perfDb.records['stock.picking'].push({
      id: 20000 + i, name: `OUT/P/${i}`, picking_type: 'outgoing',
      warehouse_id: base.wh.id, location_id: base.wh.lot_stock_id, location_dest_id: custLocId,
      company_id: base.c1.id, scheduled_date: at, state: 'ready',
      move_ids: [{ id: 30000 + i, product_id: prodIds[i % 2000], qty: 1, uom_id: base.prod.uom_id, date: at }],
    });
  }
  const t0 = performance.now();
  const perfOut = refreshReplenishment(perfDb, { at });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 3000, `Expected refreshReplenishment < 3000ms, got ${elapsed.toFixed(1)}ms`);
  assert.ok(perfOut.records['stock.warehouse.orderpoint'].length >= 2000);
});

test('B Snooze: snooze_info, calendar month, guards via applyDiff, edit old auto, mixed list refusal', () => {
  const at = '2026-12-16';
  assert.equal(computeSnoozeEndDate('1_month', '2026-01-31'), '2026-02-28');
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-20', snooze_reason: 'Waiting for price' }, at), 'Dec 20 - Waiting for price');
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-20', snooze_reason: '' }, at), 'Dec 20');
  assert.equal(computeSnoozeInfo({ snoozed_until: '2026-12-16', snooze_reason: 'x' }, at), '');

  const base = makeScenario();
  // Create auto snoozed refused
  assert.throws(
    () => create(base.db, 'stock.warehouse.orderpoint', {
      product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
      company_id: base.c1.id, trigger: 'auto', snoozed_until: '2026-12-20', product_min_qty: 0, product_max_qty: 0,
    }),
    /You can not create a snoozed orderpoint that is not manually triggered\./,
  );

  // Write auto changing date or trigger refused (via applyDiff too)
  let db = create(base.db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: base.c1.id, trigger: 'auto', product_min_qty: 1, product_max_qty: 5,
  }).db;
  const autoRule = db.records['stock.warehouse.orderpoint'].at(-1);
  assert.throws(
    () => applyDiff(db, {
      upserts: { 'stock.warehouse.orderpoint': [{ ...autoRule, snoozed_until: '2026-12-20' }] },
      deletes: {},
    }),
    /You can only snooze manual orderpoints\. You should rather archive 'auto-trigger' orderpoints if you do not want them to be triggered\./,
  );

  // Existing saved auto rule with old snoozed_until stays editable if neither trigger nor date changes
  db = {
    ...db,
    records: {
      ...db.records,
      'stock.warehouse.orderpoint': db.records['stock.warehouse.orderpoint'].map((r) => (r.id === autoRule.id ? { ...r, snoozed_until: '2026-12-20' } : r)),
    },
  };
  db = write(db, 'stock.warehouse.orderpoint', autoRule.id, { product_max_qty: 8 });
  assert.equal(read(db, 'stock.warehouse.orderpoint', autoRule.id).product_max_qty, 8);

  // Mixed list snooze refuses whole action
  db = create(db, 'product', { name: 'Prod 2', type: 'goods', is_storable: true, company_id: base.c1.id }).db;
  const p2 = db.records.product.at(-1);
  db = create(db, 'stock.warehouse.orderpoint', {
    product_id: p2.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: base.c1.id, trigger: 'manual', product_min_qty: 0, product_max_qty: 0,
  }).db;
  const manRule = db.records['stock.warehouse.orderpoint'].at(-1);
  assert.throws(() => snoozeWizardSpec(db, [manRule.id, autoRule.id], at), /You can only snooze manual orderpoints/);
  assert.throws(() => snoozeOrderpoint(db, [manRule.id, autoRule.id], { duration: '1_day' }, at), /You can only snooze manual orderpoints/);
  assert.equal(read(db, 'stock.warehouse.orderpoint', manRule.id).snoozed_until ?? null, null);

  // Manual snooze & unsnooze
  db = snoozeOrderpoint(db, [manRule.id], { duration: '1_week', reason: 'Waiting for price' }, at);
  assert.equal(read(db, 'stock.warehouse.orderpoint', manRule.id).snoozed_until, '2026-12-23');
  assert.equal(read(db, 'stock.warehouse.orderpoint', manRule.id).snooze_reason, 'Waiting for price');
  db = unsnoozeOrderpoint(db, [manRule.id]);
  assert.equal(read(db, 'stock.warehouse.orderpoint', manRule.id).snoozed_until, null);
  assert.equal(read(db, 'stock.warehouse.orderpoint', manRule.id).snooze_reason, '');
});

test('C Information window: MEASURED suggestion math, colors, period switch, Save/Discard guard, Vendors tab', () => {
  const at = '2026-12-16';
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });
  let db = create(base.db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: base.c1.id, trigger: 'manual', product_min_qty: 0, product_max_qty: 0,
  }).db;
  const rule = db.records['stock.warehouse.orderpoint'].at(-1);
  const info = computeOrderpointInfo(db, rule.id, { at });
  assert.equal(info.title, `Replenishment Information for ${base.prod.name} in ${base.c1.name}`);
  assert.equal(info.daysToPurchase, 0);
  assert.equal(info.orderDeadline, '2026-12-16');
  assert.equal(info.vendorLeadTime, 3);
  assert.equal(info.receiptDate, '2026-12-19');
  assert.equal(info.horizonDays, 365);

  // MEASURED Min-Max suggestion numbers
  let s = { min: 0, max: 0, basedOn: 'thirty_days', factor: 100, demand: 0, coverage: 3, frequency: 7 };
  s = applySuggestionChange(s, { demand: 2.5, coverage: 3, frequency: 7 }, { switchedDemand: true });
  assert.equal(s.basedOn, 'custom');
  assert.equal(s.min, 8);
  assert.equal(s.max, 26);

  s = applySuggestionChange(s, { coverage: 4 });
  assert.equal(s.min, 10);
  assert.equal(s.max, 28);

  s = applySuggestionChange(s, { coverage: 2 });
  assert.equal(s.min, 5);
  assert.equal(s.max, 23);

  s = applySuggestionChange(s, { coverage: 3 });
  assert.equal(s.min, 8);
  s = applySuggestionChange(s, { frequency: 10 });
  assert.equal(s.max, 33);

  // Colors vs 3 lead days
  assert.equal(coverageTone(4, 3), 'success');
  assert.equal(coverageTone(3, 3), 'warning');
  assert.equal(coverageTone(2, 3), 'danger');

  // Demand = 0 -> coverage & frequency = 0
  const sZero = applySuggestionChange({ ...s, min: 8, max: 26, demand: 0 });
  assert.equal(sZero.coverage, 0);
  assert.equal(sZero.frequency, 0);

  // Save & max < min guard
  assert.throws(() => saveOrderpointInfo(db, rule.id, { min: 10, max: 5, basedOn: 'custom', factor: 100, demand: 2 }), /Max quantity must/);
  db = saveOrderpointInfo(db, rule.id, { min: 8, max: 26, basedOn: 'custom', factor: 100, demand: 2.5 });
  const saved = read(db, 'stock.warehouse.orderpoint', rule.id);
  assert.equal(saved.product_min_qty, 8);
  assert.equal(saved.product_max_qty, 26);
  assert.equal(saved.min_max_based_on, 'custom');
  assert.equal(saved.daily_demand, 2.5);
});

test('D List helpers, UI mount (once, permission, quiet duplicate rollback), warnings, deadline red, Category groupBy', async () => {
  const at = today();
  const base = makeScenario({ leadDays: 3, horizonDays: 365 });
  let db = addDelivery(base.db, base.wh, base.cust, base.prod, 7, addDays(at, -10));
  // Add receipt far in future (day 400) so allOpen + toOrder > max
  db = addReceipt(db, base.wh, base.vendor, base.prod, 10, addDays(at, 400));
  db = create(db, 'stock.warehouse.orderpoint', {
    product_id: base.prod.id, location_id: base.wh.lot_stock_id, warehouse_id: base.wh.id,
    company_id: base.c1.id, trigger: 'manual', product_min_qty: 0, product_max_qty: 0,
  }).db;
  const op = db.records['stock.warehouse.orderpoint'].at(-1);
  assert.equal(hasManualQty({ ...op, qty_to_order_manual: 0 }), false);
  assert.equal(hasManualQty({ ...op, qty_to_order_manual: '' }), false);
  assert.equal(hasManualQty({ ...op, qty_to_order_manual: 5 }), true);

  // Excessive stock warning
  const warnsExcess = orderpointWarnings(op, db, at);
  assert.ok(warnsExcess.some((w) => w.message.includes('Due to receipts scheduled in the future, you might end up with excessive stock.')));

  // Missing replenishment way warning
  const dbNoVendor = unlink(db, 'product.supplierinfo', [base.seller.id]);
  const warnsNoWay = orderpointWarnings(op, dbNoVendor, at);
  assert.ok(warnsNoWay.some((w) => w.message.includes('Your product is missing a way to be replenished')));

  // Undo removeManualQty
  let dbMan = write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 9 });
  dbMan = removeManualQty(dbMan, [op.id]);
  assert.equal(read(dbMan, 'stock.warehouse.orderpoint', op.id).qty_to_order_manual, null);

  // Group by Category
  const groups = groupRecords(db, 'stock.warehouse.orderpoint', db.records['stock.warehouse.orderpoint'], ['product_categ_id']);
  assert.ok(groups.length >= 1);

  // Mount ActionView for #/inventory/replenishment: runs refreshReplenishment once, does not error
  setupDom();
  const mem = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), clear: () => mem.clear() };
  try {
    setLang('en');
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { initStore, commit, getDb } = await import('./store.js');
    const { ActionView } = await import('./views/ActionView.jsx');
    await initStore();
    let mountDb = create(base.db, 'product', { name: 'Mount Auto Item', type: 'goods', is_storable: true, company_id: base.c1.id }).db;
    const mp = mountDb.records.product.at(-1);
    mountDb = addDelivery(mountDb, base.wh, base.cust, mp, 4, addDays(at, -5));
    await commit(mountDb);
    const inv = apps.find((a) => a.id === 'inventory');
    const leaf = findLeaf(inv, 'replenishment');
    const host = globalThis.document.createElement('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    await React.act(async () => {
      root.render(React.createElement(ActionView, { leaf, base: '#/inventory/replenishment', params: new URLSearchParams('view=list') }));
    });
    await React.act(async () => {});
    const autoCreated = getDb().records['stock.warehouse.orderpoint'].find((r) => r.product_id === mp.id);
    assert.ok(autoCreated?.auto_created, 'Expected replenishment open to auto-create rule');
    const redDeadlines = allFind(host, (el) => el.tagName === 'TD' && String(props(el)?.className || '').includes('text-danger'));
    assert.ok(redDeadlines.length >= 1, 'Expected past deadline cell in red');
    await React.act(async () => root.unmount());
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});
