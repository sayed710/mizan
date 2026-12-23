import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { duplicateValues } from './duplicate.js';
import { addDays, today } from './models/common.js';
import { createCompany, ensureMainCompany } from './models/company.js';
import { ensureMainWarehouse, ensureWarehouseLocations } from './models/warehouse.js';
import { addToBatch, confirmBatch } from './models/batch.js';
import { addToWave } from './models/wave.js';
import { cancelPicking, unreservePicking } from './models/picking-actions.js';
import {
  heldQty, joinHeld, pickingDisplayState, reservePicking, returnPicking,
} from './models/picking.js';
import { lineForecast, pickingAvailability } from './models/picking-availability.js';
import { showAllocationReport } from './models/picking-type.js';
import { autoPrintReports, autoPrintTarget } from './models/stock-print.js';
import { allocationLabels } from './models/labels.js';
import { allocationGuard, allocationReport, assign, assignAll, unassign } from './models/allocation.js';
import { pendingSource } from './models/allocation-source.js';
import { setupDom, find } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const pick = (db, id) => read(db, 'stock.picking', id);
const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const press = (db, model, id, label, ...rest) => btn(model, label).run(db, read(db, model, id), ...rest);
const whOf = (db, code = 'WH') => search(db, 'stock.warehouse').find((w) => w.code === code);
const waitFor = async (React, check, tries = 30) => {
  for (let i = 0; i < tries; i += 1) {
    if (check()) return true;
    await React.act(async () => new Promise((r) => setTimeout(r, 10)));
  }
  return check();
};

function setupEnv() {
  let db = ensureMainWarehouse(seed());
  const wh = whOf(db);
  const unit = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const p = create(db, 'product', { name: 'Widget A', default_code: 'W-A', type: 'goods', uom_id: unit.id, list_price: 10 });
  const lotProd = create(p.db, 'product', { name: 'Tracked Bolt', default_code: 'TB-1', type: 'goods', tracking: 'lot', uom_id: unit.id, list_price: 5 });
  const partner = create(lotProd.db, 'res.partner', { name: 'Acme Buyer', street: '12 Nile St', city: 'Cairo', country: 'Egypt', customer_rank: 1 });
  const vendor = create(partner.db, 'res.partner', { name: 'Supply Co', supplier_rank: 1 });
  db = vendor.db;
  return { db, wh, prodId: p.id, lotProdId: lotProd.id, partnerId: partner.id, vendorId: vendor.id };
}

const makeReceipt = (db, wh, qty, { product_id, date = addDays(today(), 2), state = 'ready', partner_id = null, origin = 'PO001', dest } = {}) => {
  const res = create(db, 'stock.picking', {
    picking_type: 'incoming', picking_type_id: wh.in_type_id, warehouse_id: wh.id,
    location_dest_id: dest ?? wh.lot_stock_id, partner_id, origin, scheduled_date: date, state,
    move_ids: [{ product_id, qty }],
  });
  return { db: res.db, id: res.id };
};

const makeDelivery = (db, wh, qty, { product_id, date = addDays(today(), 3), priority = 0, partner_id = null, origin = '', src, picking_type = 'outgoing', picking_type_id, move_type = 'direct' } = {}) => {
  const res = create(db, 'stock.picking', {
    picking_type, picking_type_id: picking_type_id ?? (picking_type === 'internal' ? wh.int_type_id : wh.out_type_id),
    warehouse_id: wh.id, location_id: src ?? wh.lot_stock_id,
    partner_id, origin, scheduled_date: date, priority, move_type, state: 'draft',
    move_ids: [{ product_id, qty }],
  });
  const next = press(res.db, 'stock.picking', res.id, 'Mark as Todo').db;
  return { db: next, id: res.id };
};

test('operation type Show Allocation and Reception Report auto-print options follow defaults and visibility', () => {
  const e = setupEnv();
  const inType = read(e.db, 'stock.picking.type', e.wh.in_type_id);
  const outType = read(e.db, 'stock.picking.type', e.wh.out_type_id);
  const intType = read(e.db, 'stock.picking.type', e.wh.int_type_id);
  const storeType = read(e.db, 'stock.picking.type', e.wh.store_type_id);
  assert.equal(inType.auto_show_allocation_report, true);
  assert.equal(outType.auto_show_allocation_report, false);
  assert.equal(intType.auto_show_allocation_report, false);
  assert.equal(storeType.auto_show_allocation_report, false);

  const def = models['stock.picking.type'];
  assert.equal(def.fields.auto_show_allocation_report.hideWhen({ code: 'incoming' }), false);
  assert.equal(def.fields.auto_show_allocation_report.hideWhen({ code: 'internal' }), false);
  assert.equal(def.fields.auto_show_allocation_report.hideWhen({ code: 'outgoing' }), true);
  assert.equal(def.fields.auto_show_allocation_report.hideWhen({ code: 'dropship' }), true);

  assert.equal(def.fields.auto_print_reception_report.hideWhen(inType, e.db), false);
  assert.equal(def.fields.auto_print_reception_report_labels.hideWhen(inType, e.db), false);
  assert.equal(def.fields.auto_print_reception_report.hideWhen(intType, e.db), true);
  assert.equal(def.fields.auto_print_reception_report.hideWhen(outType, e.db), true);

  // Stored legacy operation types without auto_show_allocation_report compute the default when undefined.
  const stripped = { ...e.db, records: { ...e.db.records, 'stock.picking.type': e.db.records['stock.picking.type'].map(({ auto_show_allocation_report: _x, ...t }) => t) } };
  assert.equal(showAllocationReport(stripped, read(stripped, 'stock.picking.type', e.wh.in_type_id)), true);
  assert.equal(showAllocationReport(stripped, read(stripped, 'stock.picking.type', e.wh.int_type_id)), false);
  assert.equal(showAllocationReport(stripped, read(stripped, 'stock.picking.type', e.wh.out_type_id)), false);
});

test('measured: assign D2 and remaining 2 to D1, split and unassign, then validate reserves D2 first', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId, partner_id: e.vendorId });
  const d1 = makeDelivery(r1.db, e.wh, 6, { product_id: e.prodId, partner_id: e.partnerId, date: addDays(today(), 1) });
  const d2 = makeDelivery(d1.db, e.wh, 8, { product_id: e.prodId, partner_id: e.partnerId, date: addDays(today(), 2) });

  const allocBtn = btn('stock.picking', 'Allocation');
  assert.equal(allocBtn.when(pick(d2.db, r1.id), d2.db), true);
  assert.equal(allocBtn.when(pick(d2.db, d1.id), d2.db), false, 'never on deliveries');

  // Assign D2 (8)
  let db = assign(d2.db, [r1.id], d2.id, e.prodId, 8);
  assert.equal(pickingDisplayState(db, pick(db, d2.id)), 'waiting_another');
  // Even if free stock exists temporarily, D2 stays waiting for R1 and does not take free stock.
  const withFree = create(db, 'stock.quant', { product_id: e.prodId, location_id: e.wh.lot_stock_id, quantity: 5 }).db;
  assert.equal(reservePicking(withFree, pick(withFree, d2.id)).records['stock.picking'].find((p) => p.id === d2.id).state, 'waiting');

  // Assign remaining 2 to D1: splits D1's line into 4 (free) and 2 (allocated).
  db = assign(db, [r1.id], d1.id, e.prodId, 2);
  const d1Lines = pick(db, d1.id).move_ids;
  assert.equal(d1Lines.length, 2);
  assert.deepEqual(d1Lines.map((l) => [l.qty, l.allocated_from ?? null]), [[2, r1.id], [4, null]]);
  assert.equal(joinHeld(d1Lines).length, 2, 'joinHeld must not merge allocated and free lines');

  // Unassign D1: joins back into one line of 6.
  db = unassign(db, [r1.id], d1.id, e.prodId);
  assert.equal(pick(db, d1.id).move_ids.length, 1);
  assert.equal(pick(db, d1.id).move_ids[0].qty, 6);
  assert.equal(pick(db, d1.id).move_ids[0].allocated_from ?? null, null);

  // Validate the receipt (without opening the report): D2 reserves its 8 first although D1 is older; D1 gets the 2 left.
  const res = press(db, 'stock.picking', r1.id, 'Validate');
  assert.equal(res.go, undefined, 'validating does not open the report');
  db = res.db;
  assert.equal(pick(db, d2.id).state, 'ready');
  assert.equal(heldQty(pick(db, d2.id), pick(db, d2.id).move_ids[0]), 8);
  assert.equal(heldQty(pick(db, d1.id), pick(db, d1.id).move_ids[0]), 2);
});

test('measured: partial receipt with backorder keeps A and B linked; A reserves 6, B waits; cancelling backorder frees B', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 12, { product_id: e.prodId });
  const a = makeDelivery(r1.db, e.wh, 6, { product_id: e.prodId, date: addDays(today(), 5) });
  const b = makeDelivery(a.db, e.wh, 5, { product_id: e.prodId, date: addDays(today(), 2) });

  let db = assign(b.db, [r1.id], b.id, e.prodId, 5);
  db = assign(db, [r1.id], a.id, e.prodId, 6);
  // Receive 6 and create backorder.
  db = write(db, 'stock.picking', r1.id, { move_ids: [{ product_id: e.prodId, qty: 12, quantity: 6 }] });
  db = press(db, 'stock.picking', r1.id, 'Validate', undefined, { backorder: true }).db;
  const bo = search(db, 'stock.picking').find((p) => p.backorder_id === r1.id);
  assert.ok(bo);
  assert.equal(bo.move_ids[0].qty, 6);

  // Older line A (smaller id) reserves its 6; B keeps waiting for the backorder.
  assert.equal(pick(db, a.id).state, 'ready');
  assert.equal(heldQty(pick(db, a.id), pick(db, a.id).move_ids[0]), 6);
  assert.equal(pick(db, b.id).state, 'waiting');
  assert.equal(pickingDisplayState(db, pick(db, b.id)), 'waiting_another');
  assert.equal(pendingSource(db, pick(db, b.id).move_ids[0])?.id, bo.id);

  // Allocation report on the backorder shows B assigned (5 of 6) and 1 free.
  const boRep = allocationReport(db, [bo.id]);
  assert.equal(boRep.products[0].total, 6);
  assert.equal(boRep.products[0].assigned, 5);
  assert.equal(boRep.products[0].free, 1);

  // Cancel the backorder: B becomes ordinary and may take free stock.
  db = cancelPicking(db, bo);
  assert.equal(pendingSource(db, pick(db, b.id).move_ids[0]), null);
  assert.equal(pickingDisplayState(db, pick(db, b.id)), 'waiting');
  const existingQuant = search(db, 'stock.quant').find((q) => q.product_id === e.prodId && q.location_id === e.wh.lot_stock_id);
  db = write(db, 'stock.quant', existingQuant.id, { quantity: existingQuant.quantity + 5 });
  db = reservePicking(db, pick(db, b.id));
  assert.equal(pick(db, b.id).state, 'ready');
});

test('assign more than free is refused; done vs not done mixed refused; draft lines count 0; 80 limit and View more order', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 5, { product_id: e.prodId });
  const rDone = makeReceipt(r1.db, e.wh, 3, { product_id: e.lotProdId });
  let db = write(rDone.db, 'stock.picking', rDone.id, { move_ids: [{ product_id: e.lotProdId, qty: 3, lot_name: 'LOT-1' }] });
  db = press(db, 'stock.picking', rDone.id, 'Validate').db;
  assert.equal(allocationReport(db, [r1.id, rDone.id]).reason, 'This report cannot be used for done and not done transfers at the same time');

  const rDraft = makeReceipt(db, e.wh, 4, { product_id: e.prodId, state: 'draft' });
  assert.equal(allocationReport(rDraft.db, [rDraft.id]).products[0].total, 0);

  const d1 = makeDelivery(rDraft.db, e.wh, 4, { product_id: e.prodId, date: addDays(today(), 4) });
  const d2 = makeDelivery(d1.db, e.wh, 4, { product_id: e.prodId, date: addDays(today(), 1), priority: 1 });
  db = d2.db;
  assert.throws(() => assign(db, [r1.id], d1.id, e.prodId, 6), /free|enough/i);
  db = assign(db, [r1.id], d1.id, e.prodId, 4);
  assert.throws(() => assign(db, [r1.id], d2.id, e.prodId, 2), /free|enough/i);

  // Ordering: assigned first, then urgent priority, then date, then id.
  const rep = allocationReport(db, [r1.id]);
  assert.deepEqual(rep.products[0].needs.map((n) => n.picking.id), [d1.id, d2.id]);

  // Done source: reserved delivery is still shown; unreserved delivery reserves goods at once on assign when free.
  const dHold = makeDelivery(db, e.wh, 3, { product_id: e.lotProdId, date: addDays(today(), 2) });
  assert.ok(allocationReport(dHold.db, [rDone.id]).products[0].needs.some((n) => n.picking.id === dHold.id));
  const dWait = makeDelivery(dHold.db, e.wh, 3, { product_id: e.lotProdId, date: addDays(today(), 3) });
  assert.equal(pick(dWait.db, dWait.id).state, 'waiting');
  const freedDb = unreservePicking(dWait.db, pick(dWait.db, dHold.id));
  const afterDoneAssign = assign(freedDb, [rDone.id], dWait.id, e.lotProdId, 3);
  assert.equal(pick(afterDoneAssign, dWait.id).state, 'ready');
  assert.equal(heldQty(pick(afterDoneAssign, dWait.id), pick(afterDoneAssign, dWait.id).move_ids[0]), 3);

  // At most 80 needs and assignAll assigns in order.
  let manyDb = e.db;
  const rBig = makeReceipt(manyDb, e.wh, 10, { product_id: e.prodId });
  manyDb = rBig.db;
  for (let i = 0; i < 85; i += 1) {
    manyDb = makeDelivery(manyDb, e.wh, 3, { product_id: e.prodId, date: addDays(today(), i + 1) }).db;
  }
  const bigRep = allocationReport(manyDb, [rBig.id]);
  assert.equal(bigRep.products[0].needs.length, 80);
  const assignedDb = assignAll(manyDb, [rBig.id]);
  assert.equal(allocationReport(assignedDb, [rBig.id]).products[0].assigned, 10);
});

test('more demand on an allocated delivery never fails: what the source cannot bring is an ordinary part', () => {
  const e = setupEnv();
  const r = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId });
  const d = makeDelivery(r.db, e.wh, 6, { product_id: e.prodId });
  const linked = assign(d.db, [r.id], d.id, e.prodId, 6);
  const raise = (db, qty) => write(db, 'stock.picking', d.id, { move_ids: pick(db, d.id).move_ids.map((l) => ({ ...l, qty })) });
  const parts = (db) => pick(db, d.id).move_ids.map((l) => [l.qty, l.allocated_from ?? null]);
  assert.deepEqual(parts(raise(linked, 9)), [[9, r.id]]);
  assert.deepEqual(parts(raise(linked, 13)), [[10, r.id], [3, null]]);
  assert.doesNotThrow(() => applyDiff(linked, diffDb(linked, raise(linked, 13)), { isAdmin: true }));

  const received = press(linked, 'stock.picking', r.id, 'Validate').db;
  assert.deepEqual(parts(raise(received, 11)), [[11, null]]);
  // Another product on the line has nothing to do with the receipt.
  const changed = models['stock.picking'].fields.move_ids.onchange({ ...pick(linked, d.id).move_ids[0], product_id: e.lotProdId }, 'product_id', linked, pick(linked, d.id), { previous: pick(linked, d.id).move_ids[0] });
  assert.equal(changed.allocated_from, null);
});

test('what an allocated delivery already shipped is not free again on the done receipt', () => {
  const e = setupEnv();
  const r = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId });
  const d1 = makeDelivery(r.db, e.wh, 8, { product_id: e.prodId });
  let db = press(assign(d1.db, [r.id], d1.id, e.prodId, 8), 'stock.picking', r.id, 'Validate').db;
  db = press(db, 'stock.picking', d1.id, 'Validate').db;
  const d2 = makeDelivery(db, e.wh, 5, { product_id: e.prodId });
  const [product] = allocationReport(d2.db, [r.id]).products;
  assert.deepEqual([product.total, product.assigned, product.free], [10, 8, 2]);
});

test('an internal transfer reserves for the delivery it is allocated to', () => {
  const e = setupEnv();
  const from = create(e.db, 'stock.location', { name: 'Annex', usage: 'internal', location_id: e.wh.view_location_id ?? null, warehouse_id: e.wh.id });
  let db = create(from.db, 'stock.quant', { product_id: e.prodId, location_id: from.id, quantity: 5 }).db;
  const d1 = makeDelivery(db, e.wh, 5, { product_id: e.prodId });
  const d2 = makeDelivery(d1.db, e.wh, 5, { product_id: e.prodId });
  const move = create(d2.db, 'stock.picking', { picking_type: 'internal', picking_type_id: e.wh.int_type_id, warehouse_id: e.wh.id, location_id: from.id, location_dest_id: e.wh.lot_stock_id, state: 'draft', move_ids: [{ product_id: e.prodId, qty: 5 }] });
  db = press(move.db, 'stock.picking', move.id, 'Mark as Todo').db;
  db = assign(db, [move.id], d2.id, e.prodId, 5);
  db = press(db, 'stock.picking', move.id, 'Validate').db;
  assert.equal(pick(db, d2.id).state, 'ready');
  assert.equal(pick(db, d1.id).state, 'waiting');
});

test('a line that is split by an allocation is counted in the stock unit', () => {
  const e = setupEnv();
  const dozen = search(e.db, 'uom.uom').find((u) => u.name === 'Dozens').id;
  const r = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId });
  const d = makeDelivery(r.db, e.wh, 12, { product_id: e.prodId });
  let db = write(d.db, 'stock.picking', d.id, { move_ids: [{ product_id: e.prodId, qty: 12, unit_id: dozen }] });
  db = assign(db, [r.id], d.id, e.prodId, 10);
  assert.deepEqual(pick(db, d.id).move_ids.map((l) => [l.qty, l.unit_id]), [[10, null], [2, null]]);
});

test('a partly reserved line in another unit splits into the stock unit and joins again when it is unassigned', () => {
  const e = setupEnv();
  const dozen = search(e.db, 'uom.uom').find((u) => u.name === 'Dozens').id;
  const have = makeReceipt(e.db, e.wh, 5, { product_id: e.prodId });
  const r = makeReceipt(press(have.db, 'stock.picking', have.id, 'Validate').db, e.wh, 10, { product_id: e.prodId });
  const d = makeDelivery(r.db, e.wh, 12, { product_id: e.prodId });
  let db = write(d.db, 'stock.picking', d.id, { move_ids: pick(d.db, d.id).move_ids.map((l) => ({ ...l, unit_id: dozen })) });
  db = assign(db, [r.id], d.id, e.prodId, 7);
  assert.deepEqual(pick(db, d.id).move_ids.map((l) => [l.qty, l.unit_id ?? null, heldQty(pick(db, d.id), l)]), [[5, null, 5], [7, null, 0]]);
  db = unassign(db, [r.id], d.id, e.prodId);
  assert.deepEqual(pick(db, d.id).move_ids.map((l) => [l.qty, heldQty(pick(db, d.id), l)]), [[12, 5]]);
});

test('allocating a second product keeps what an earlier receipt already reserved', () => {
  const e = setupEnv();
  const other = create(e.db, 'product', { name: 'Widget B', type: 'goods', list_price: 1 });
  const a = makeReceipt(other.db, e.wh, 4, { product_id: e.prodId });
  const b = makeReceipt(a.db, e.wh, 3, { product_id: other.id });
  const d = create(b.db, 'stock.picking', {
    picking_type: 'outgoing', picking_type_id: e.wh.out_type_id, warehouse_id: e.wh.id, location_id: e.wh.lot_stock_id, state: 'draft', move_type: 'direct',
    move_ids: [{ product_id: e.prodId, qty: 4 }, { product_id: other.id, qty: 3 }],
  });
  let db = press(d.db, 'stock.picking', d.id, 'Mark as Todo').db;
  db = press(assign(db, [a.id], d.id, e.prodId, 4), 'stock.picking', a.id, 'Validate').db;
  const held = () => pick(db, d.id).move_ids.map((l) => [l.product_id, heldQty(pick(db, d.id), l)]);
  assert.deepEqual(held(), [[e.prodId, 4], [other.id, 0]]);
  db = assign(db, [b.id], d.id, other.id, 3);
  assert.deepEqual(held(), [[e.prodId, 4], [other.id, 0]]);
});

test('a product taken off the receipt frees its deliveries, and an allocated receipt keeps its company and type', () => {
  const e = setupEnv();
  const r = makeReceipt(e.db, e.wh, 5, { product_id: e.prodId });
  const d = makeDelivery(r.db, e.wh, 4, { product_id: e.prodId });
  const db = assign(d.db, [r.id], d.id, e.prodId, 4);
  const swapped = write(db, 'stock.picking', r.id, { move_ids: [{ product_id: e.lotProdId, qty: 5 }] });
  assert.deepEqual(pick(swapped, d.id).move_ids.map((l) => [l.qty, l.allocated_from ?? null]), [[4, null]]);

  const second = createCompany(db, { name: 'Second Co' });
  const guard = (id, vals) => {
    const before = pick(second.db, id);
    return allocationGuard(second.db, before, { ...before, ...vals });
  };
  assert.match(guard(r.id, { company_id: second.id }), /Unassign the goods/);
  assert.match(guard(r.id, { picking_type: 'outgoing' }), /Unassign the goods/);
  assert.match(guard(d.id, { company_id: second.id }), /same company/);
});

test('two receipts for one delivery and lots/packages on the receipt', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 4, { product_id: e.lotProdId });
  const r2 = makeReceipt(r1.db, e.wh, 6, { product_id: e.lotProdId });
  const d = makeDelivery(r2.db, e.wh, 10, { product_id: e.lotProdId });

  let db = assign(d.db, [r1.id], d.id, e.lotProdId, 4);
  db = assign(db, [r2.id], d.id, e.lotProdId, 6);
  assert.equal(pick(db, d.id).move_ids.length, 2);

  // Put lot and package on r1, validate both receipts.
  const pkg = create(db, 'stock.quant.package', { name: 'PKG-1' });
  db = write(pkg.db, 'stock.picking', r1.id, { move_ids: [{ product_id: e.lotProdId, qty: 4, quantity: 4, lot_name: 'LOT-A', result_package_id: pkg.id }] });
  db = write(db, 'stock.picking', r2.id, { move_ids: [{ product_id: e.lotProdId, qty: 6, quantity: 6, lot_name: 'LOT-B' }] });
  db = press(db, 'stock.picking', r1.id, 'Validate').db;
  db = press(db, 'stock.picking', r2.id, 'Validate').db;

  const doneD = pick(db, d.id);
  assert.equal(doneD.state, 'ready');
  assert.deepEqual(doneD.move_ids.map((m) => [m.lot_name, m.qty]), [['LOT-A', 4], ['LOT-B', 6]]);
  assert.equal(doneD.move_ids[0].package_id, pkg.id);
});

test('sale delivery shows source order and cancelling sale clears the need; picking-availability uses source scheduled date', () => {
  const e = setupEnv();
  const rDate = addDays(today(), 7);
  const r = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId, date: rDate });
  const so = create(r.db, 'sale.order', { partner_id: e.partnerId, warehouse_id: e.wh.id, order_line: [{ product_id: e.prodId, qty: 5, price_unit: 10 }] });
  let db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(so.db, read(so.db, 'sale.order', so.id)).db;
  const deliv = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  assert.ok(deliv);

  db = assign(db, [r.id], deliv.id, e.prodId, 5);
  const rep = allocationReport(db, [r.id]);
  assert.equal(rep.products[0].needs[0].sourceOrder?.id, so.id);
  assert.equal(lineForecast(db, pick(db, deliv.id), pick(db, deliv.id).move_ids[0], 0).expectedDate, rDate);
  assert.equal(pickingAvailability(db, pick(db, deliv.id)).text, `Exp ${rDate}`);

  // Cancel sale order: delivery cancelled, receipt free goes back to 10.
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Cancel').run(db, read(db, 'sale.order', so.id)).db;
  assert.equal(allocationReport(db, [r.id]).products[0].assigned, 0);
  assert.equal(allocationReport(db, [r.id]).products[0].free, 10);
});

test('receipt cancelled or quantity lowered below allocated makes the unmet part ordinary without error', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId });
  const d = makeDelivery(r1.db, e.wh, 8, { product_id: e.prodId });
  let db = assign(d.db, [r1.id], d.id, e.prodId, 8);

  // Lower receipt quantity from 10 to 5: never errors, unmet 3 becomes ordinary.
  db = write(db, 'stock.picking', r1.id, { move_ids: [{ product_id: e.prodId, qty: 5 }] });
  const lines = pick(db, d.id).move_ids;
  const allocSum = lines.filter((l) => l.allocated_from === r1.id).reduce((s, l) => s + l.qty, 0);
  const freeSum = lines.filter((l) => !l.allocated_from).reduce((s, l) => s + l.qty, 0);
  assert.equal(allocSum, 5);
  assert.equal(freeSum, 3);

  // Cancel receipt: remaining 5 becomes ordinary too.
  db = cancelPicking(db, pick(db, r1.id));
  assert.equal(pick(db, d.id).move_ids.every((l) => !pendingSource(db, l)), true);
});

test('2-step receipt: holds on Input only if delivery takes from Input, else waits for Storage step', () => {
  const e = setupEnv();
  let db = write(e.db, 'stock.warehouse', e.wh.id, { reception_steps: 'two_steps' });
  const wh = whOf(db);
  // 1. Delivery from WH/Input takes directly on receipt validation.
  const rInput = makeReceipt(db, wh, 10, { product_id: e.prodId, dest: wh.wh_input_stock_loc_id });
  const dInput = makeDelivery(rInput.db, wh, 4, { product_id: e.prodId, src: wh.wh_input_stock_loc_id });
  // 2. Delivery from WH/Stock cannot take at Input; waits for Storage step.
  const dStock = makeDelivery(dInput.db, wh, 6, { product_id: e.prodId, src: wh.lot_stock_id });
  db = assign(dStock.db, [rInput.id], dInput.id, e.prodId, 4);
  db = assign(db, [rInput.id], dStock.id, e.prodId, 6);

  db = press(db, 'stock.picking', rInput.id, 'Validate').db;
  // dInput reserved 4 in Input immediately.
  assert.equal(pick(db, dInput.id).state, 'ready');
  assert.equal(heldQty(pick(db, dInput.id), pick(db, dInput.id).move_ids[0]), 4);
  // Storage step (Input -> Stock) was pushed; dStock stays waiting for that Storage step!
  const storeStep = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === rInput.id);
  assert.ok(storeStep);
  assert.equal(pick(db, dStock.id).state, 'waiting');
  assert.equal(pickingDisplayState(db, pick(db, dStock.id)), 'waiting_another');
  assert.equal(pendingSource(db, pick(db, dStock.id).move_ids[0])?.id, storeStep.id);

  // Add an older unallocated delivery at WH/Stock; validate Storage step -> dStock reserves its 6 first!
  const dOlder = makeDelivery(db, wh, 6, { product_id: e.prodId, src: wh.lot_stock_id, date: addDays(today(), 1) });
  db = write(dOlder.db, 'stock.picking', storeStep.id, { move_ids: [{ product_id: e.prodId, qty: 6, quantity: 6 }] });
  db = press(db, 'stock.picking', storeStep.id, 'Validate').db;
  assert.equal(pick(db, dStock.id).state, 'ready');
  assert.equal(heldQty(pick(db, dStock.id), pick(db, dStock.id).move_ids[0]), 6);
  assert.equal(heldQty(pick(db, dOlder.id), pick(db, dOlder.id).move_ids[0]), 0);
});

test('OUT backorder keeps allocated_from while source is open; return and duplicate never copy it', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 10, { product_id: e.prodId });
  const d = makeDelivery(r1.db, e.wh, 6, { product_id: e.prodId });
  let db = assign(d.db, [r1.id], d.id, e.prodId, 6);
  db = create(db, 'stock.quant', { product_id: e.prodId, location_id: e.wh.lot_stock_id, quantity: 2 }).db;

  // Duplicate never copies allocated_from.
  const dup = duplicateValues('stock.picking', pick(db, d.id), db);
  assert.equal(dup.move_ids[0].allocated_from ?? null, null);

  // Validate partial OUT delivery (ship 2, backorder 4): backorder keeps allocated_from while source is open.
  db = write(db, 'stock.picking', d.id, { move_ids: [{ product_id: e.prodId, qty: 6, quantity: 2, allocated_from: r1.id }] });
  db = press(db, 'stock.picking', d.id, 'Validate', undefined, { backorder: true }).db;
  const outBo = search(db, 'stock.picking').find((p) => p.backorder_id === d.id);
  assert.equal(outBo.move_ids[0].allocated_from, r1.id);

  // Return never copies allocated_from.
  const ret = returnPicking(db, pick(db, d.id));
  assert.equal(pick(ret.db, ret.id).move_ids[0].allocated_from ?? null, null);
});

test('other company and other warehouse deliveries are never offered', () => {
  const e = setupEnv();
  let db = ensureMainCompany(e.db);
  const wh2 = create(db, 'stock.warehouse', { name: 'Second Warehouse', code: 'WH2', company_id: 1 });
  db = ensureWarehouseLocations(wh2.db, wh2.id);
  const w2 = whOf(db, 'WH2');
  const co2 = createCompany(db, { name: 'Other Co' });
  const whCo2 = create(co2.db, 'stock.warehouse', { name: 'Co2 WH', code: 'C2', company_id: co2.id });
  db = ensureWarehouseLocations(whCo2.db, whCo2.id);
  const wCo2 = whOf(db, 'C2');

  const r1 = makeReceipt(db, e.wh, 10, { product_id: e.prodId });
  const dWh2 = makeDelivery(r1.db, w2, 4, { product_id: e.prodId });
  setActiveCompany(co2.id);
  let dCo2;
  try {
    dCo2 = makeDelivery(dWh2.db, wCo2, 4, { product_id: e.prodId });
  } finally {
    setActiveCompany(1);
  }
  const rep = allocationReport(dCo2.db, [r1.id]);
  assert.equal(rep.products[0].needs.length, 0);
  assert.equal(btn('stock.picking', 'Allocation').when(pick(dCo2.db, r1.id), dCo2.db), false);
});

test('assign and unassign pass through diffDb + applyDiff and dishonest allocation diffs are refused', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 5, { product_id: e.prodId });
  const d1 = makeDelivery(r1.db, e.wh, 4, { product_id: e.prodId });
  const d2 = makeDelivery(d1.db, e.wh, 4, { product_id: e.prodId });
  const base = d2.db;

  const assigned = assign(base, [r1.id], d1.id, e.prodId, 4);
  const synced = applyDiff(base, diffDb(base, assigned), { isAdmin: true });
  assert.equal(pick(synced, d1.id).move_ids[0].allocated_from, r1.id);

  const unassigned = unassign(synced, [r1.id], d1.id, e.prodId);
  const syncedUn = applyDiff(synced, diffDb(synced, unassigned), { isAdmin: true });
  assert.equal(pick(syncedUn, d1.id).move_ids[0].allocated_from ?? null, null);

  // Dishonest diff allocating 4 to d2 when 4 is already on d1 (total 8 > 5) is refused by applyDiff.
  const cloneWith = (srcDb, id, move_ids) => ({
    ...srcDb,
    records: {
      ...srcDb.records,
      'stock.picking': srcDb.records['stock.picking'].map((p) => (p.id === id ? { ...p, move_ids } : p)),
    },
  });
  const forged = cloneWith(synced, d2.id, [{ product_id: e.prodId, qty: 4, allocated_from: r1.id }]);
  assert.throws(() => applyDiff(synced, diffDb(synced, forged), { isAdmin: true }), /exceeds/i);
  // Dishonest diff pointing to outgoing transfer is refused by applyDiff.
  const forgedOut = cloneWith(base, d2.id, [{ product_id: e.prodId, qty: 4, allocated_from: d1.id }]);
  assert.throws(() => applyDiff(base, diffDb(base, forgedOut), { isAdmin: true }), /incoming or internal/i);
  // Unchanged old record is never blocked even if source quantity was later lowered.
  const lowered = write(synced, 'stock.picking', r1.id, { move_ids: [{ product_id: e.prodId, qty: 2 }] });
  const touchedUnchanged = write(lowered, 'stock.picking', d1.id, { note: 'still valid' });
  assert.doesNotThrow(() => applyDiff(lowered, diffDb(lowered, touchedUnchanged), { isAdmin: true }));
});

test('batch and wave Allocation button, allocation labels (rounded up), and Reception Report auto-print', () => {
  const e = setupEnv();
  const r1 = makeReceipt(e.db, e.wh, 5, { product_id: e.prodId });
  const r2 = makeReceipt(r1.db, e.wh, 5, { product_id: e.prodId });
  const d1 = makeDelivery(r2.db, e.wh, 3.2, { product_id: e.prodId, partner_id: e.partnerId, origin: 'SO/009' });

  let db = addToBatch(d1.db, [r1.id, r2.id]).db;
  const batch = search(db, 'stock.picking.batch').find((b) => !b.is_wave);
  db = confirmBatch(db, batch);
  const batchRes = press(db, 'stock.picking.batch', batch.id, 'Allocation');
  assert.equal(batchRes.go, `#/inventory/allocation?ids=${r1.id},${r2.id}`);

  // Wave with r3 line.
  const r3 = makeReceipt(db, e.wh, 4, { product_id: e.prodId });
  db = addToWave(r3.db, [{ picking_id: r3.id, index: 0 }]).db;
  const wave = search(db, 'stock.picking.batch').find((b) => b.is_wave);
  assert.equal(btn('stock.picking.batch', 'Allocation').when(read(db, 'stock.picking.batch', wave.id), db), true);

  // Allocation labels: 3.2 rounds up to 4 labels with product, source document, partner name and address.
  db = assign(db, [r1.id], d1.id, e.prodId, 3.2);
  const labels = allocationLabels(db, [r1.id]);
  assert.equal(labels.length, 1);
  assert.equal(labels[0].copies, 4);
  assert.equal(labels[0].product, 'Widget A');
  assert.equal(labels[0].sourceDocument, 'SO/009');
  assert.equal(labels[0].partnerName, 'Acme Buyer');
  assert.ok(labels[0].address.some((line) => line.includes('12 Nile St')));

  // Auto-print Reception Report & Labels after validating only if something is allocated to it.
  db = write(db, 'stock.picking.type', e.wh.in_type_id, { auto_print_reception_report: true, auto_print_reception_report_labels: true });
  assert.deepEqual(autoPrintReports(db, pick(db, r3.id)), [], 'nothing allocated to r3 -> nothing printed');
  const validated = press(db, 'stock.picking', r1.id, 'Validate');
  assert.equal(validated.go, `#/print/stock.picking/${r1.id}?report=operations,allocation_labels`);
  assert.equal(autoPrintTarget(validated.db, pick(validated.db, r1.id)), `#/print/stock.picking/${r1.id}?report=operations,allocation_labels`);
});

test('AllocationReport screen renders needs, Assign All, View more and date colors', async () => {
  const { makeEl } = setupDom();
  const container = makeEl('div');
  container.ownerDocument = globalThis.document;
  globalThis.document.body = makeEl('body');
  globalThis.document.createElementNS = (_, tag) => makeEl(tag);
  globalThis.scrollTo = () => {};
  globalThis.location = { href: 'http://localhost/', origin: 'http://localhost', pathname: '/', search: '', hash: '#/inventory', replace(h) { this.hash = h; } };
  globalThis.window.location = globalThis.location;

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  await initStore();
  const e = setupEnv();
  const r = makeReceipt(e.db, e.wh, 3, { product_id: e.prodId });
  let db = r.db;
  // 1 main need (late, urgent) + 6 overflow needs (today, so hidden behind View more 5 at a time).
  const lateD = makeDelivery(db, e.wh, 3, { product_id: e.prodId, partner_id: e.partnerId, origin: 'SO-LATE', date: addDays(today(), -2), priority: 1 });
  db = lateD.db;
  for (let i = 0; i < 6; i += 1) {
    db = makeDelivery(db, e.wh, 2, { product_id: e.prodId, date: today(), origin: `SO-${i}` }).db;
  }
  await commit(db);
  const props = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  location.hash = `#/inventory/allocation?ids=${r.id}`;
  const { App } = await import('./App.jsx');
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(App)));
    assert.ok(await waitFor(React, () => container.textContent.includes('SO-LATE')));
    assert.ok(container.textContent.includes('3 / 3 Units'));
    assert.ok(container.textContent.includes('★'));
    assert.ok(find(container, (n) => n.tagName === 'TD' && String(n.className).includes('danger')));
    const viewMore = find(container, (n) => n.tagName === 'BUTTON' && n.textContent === 'View more');
    assert.ok(viewMore);
    await React.act(async () => props(viewMore).onClick());
    assert.ok(find(container, (n) => n.tagName === 'TD' && String(n.className).includes('warning')));
    const assignAllBtn = find(container, (n) => n.tagName === 'BUTTON' && n.textContent === 'Assign All');
    await React.act(async () => props(assignAllBtn).onClick());
    assert.equal(allocationReport(getDb(), [r.id]).products[0].assigned, 3);
  } finally {
    await React.act(async () => root.unmount());
  }
});
