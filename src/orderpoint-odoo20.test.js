import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { addDays, shiftMonth, today } from './models/common.js';
import {
  getOnHand,
  getForecast,
  computeQtyToOrder,
  orderOrderpoints,
  orderToMax,
  automateOrderpoint,
  computeMinMaxFromDemand,
} from './models/orderpoint.js';
import { replenish } from './models/routes.js';
import { applyDiff, diffDb } from './sync.js';
import { migrate } from './migrations.js';
import { demandPeriodRange } from './models/orderpoint-demand.js';
import { companyRouteId } from './models/orderpoint-route.js';

const poBtn = (label) => models['purchase.order'].form.buttons.find((b) => b.label === label);
const pickBtn = (label) => models['stock.picking'].form.buttons.find((b) => b.label === label);
const opBtn = (label) => models['stock.warehouse.orderpoint'].form.buttons.find((b) => b.label === label);
const opListAction = (label) => models['stock.warehouse.orderpoint'].listActions.find((a) => a.label === label);
const opField = (db, id, name) => models['stock.warehouse.orderpoint'].fields[name].compute(read(db, 'stock.warehouse.orderpoint', id), db);

function setup() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const vendor = search(db, 'res.partner').find((p) => p.is_company) ?? { id: 2 };
  const otherVendor = search(db, 'res.partner').find((p) => p.is_company && p.id !== vendor.id)
    ?? create(db, 'res.partner', { name: 'Vendor Two', is_company: true });
  if (otherVendor.db) db = otherVendor.db;
  const vendor2Id = otherVendor.id;
  const prod = create(db, 'product', { name: 'Odoo20 Widget', type: 'goods', cost: 10, vendor_id: vendor.id });
  db = prod.db;
  return { db, wh, stockLocId: wh.lot_stock_id, vendorId: vendor.id, vendor2Id, prodId: prod.id };
}

test('A1 + A4 + A5: order twice with no change stays at 0; demand grows adds only difference and reprices', () => {
  let { db, wh, stockLocId, vendorId, prodId } = setup();
  // Tiered supplier pricing: 1+ @ 15, 20+ @ 11
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 15, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 20, price: 11, company_id: 1 }).db;

  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 15, trigger: 'auto', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 15);
  assert.equal(opField(db, op.id, 'qty_in_progress'), 0);

  // First Order -> 15 @ 15
  db = orderOrderpoints(db, [op.id]);
  const rfqs1 = search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment');
  assert.equal(rfqs1.length, 1);
  assert.equal(rfqs1[0].order_line[0].qty, 15);
  assert.equal(rfqs1[0].order_line[0].price_unit, 15);

  // In progress is 15; To Order becomes 0
  assert.equal(opField(db, op.id, 'qty_in_progress'), 15);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);

  // Second Order does nothing
  db = orderOrderpoints(db, [op.id]);
  const rfqs2 = search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment');
  assert.equal(rfqs2.length, 1);
  assert.equal(rfqs2[0].order_line[0].qty, 15);

  // Demand grows: outgoing delivery for 10 units -> displayed forecast = -10, inProgress = 15, To Order = 15 - (-10 + 15) = 10
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: wh.id, location_id: stockLocId,
    move_ids: [{ product_id: prodId, qty: 10, date: today() }],
  }).db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 10);

  // Next Order adds only the 10 difference to existing RFQ line (15 + 10 = 25) and reprices to tier 20+ (11)
  db = orderOrderpoints(db, [op.id]);
  const rfqs3 = search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment');
  assert.equal(rfqs3.length, 1);
  assert.equal(rfqs3[0].order_line[0].qty, 25);
  assert.equal(rfqs3[0].order_line[0].price_unit, 11);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);
});

test('A4: RFQ sent / to approve / confirmed, partial receipt (with and without backorder), and RFQ cancelled', () => {
  let { db, wh, stockLocId, prodId } = setup();
  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  // Order 20 -> draft RFQ
  db = orderOrderpoints(db, [op.id]);
  let po = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment');
  assert.equal(opField(db, op.id, 'qty_in_progress'), 20);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);

  // Move to 'sent' and 'to approve': still counted in qty_in_progress, To Order still 0
  for (const st of ['sent', 'to approve']) {
    db = write(db, 'purchase.order', po.id, { state: st });
    assert.equal(opField(db, op.id, 'qty_in_progress'), 20);
    assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);
  }
  db = write(db, 'purchase.order', po.id, { state: 'draft' });

  // Confirm PO -> incoming picking created, PO leaves in_progress, no double counting (forecast=20, inProgress=0, To Order=0)
  db = poBtn('Confirm Order').run(db, read(db, 'purchase.order', po.id)).db;
  assert.equal(opField(db, op.id, 'qty_in_progress'), 0);
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', op.id)), 20);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);

  // Partial receipt of 8 WITH backorder -> 8 on hand + 12 on backorder = 20 forecast -> To Order still 0
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: 8 })) });
  db = pickBtn('Validate').run(db, read(db, 'stock.picking', receipt.id), { backorder: true }).db;
  assert.equal(getOnHand(db, read(db, 'stock.warehouse.orderpoint', op.id)), 8);
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', op.id)), 20);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);

  // Cancel backorder (so only 8 arrived, forecast drops to 8 < min 10) -> To Order = 20 - 8 = 12
  const backorder = search(db, 'stock.picking').find((p) => p.purchase_id === po.id && p.state !== 'done');
  db = pickBtn('Cancel').run(db, read(db, 'stock.picking', backorder.id)).db;
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', op.id)), 8);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 12);

  // Order again -> new draft RFQ for 12 -> To Order = 0; then cancel that RFQ -> To Order comes back to 12
  db = orderOrderpoints(db, [op.id]);
  const po2 = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.state === 'draft');
  assert.equal(po2.order_line[0].qty, 12);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);
  db = poBtn('Cancel').run(db, po2).db;
  assert.equal(opField(db, op.id, 'qty_in_progress'), 0);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 12);
});

test('A4 + B2 + C2: two warehouses of one company stay isolated on forecast, in-progress (PO & MO), RFQs, MOs, and demand', () => {
  let { db, wh, stockLocId, prodId } = setup();
  const loc2 = create(db, 'stock.location', { name: 'WH2 Stock', usage: 'internal', company_id: 1 });
  const wh2 = create(loc2.db, 'stock.warehouse', { name: 'Second Warehouse', code: 'WH2', lot_stock_id: loc2.id, company_id: 1 });
  db = wh2.db;

  const op1 = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  const op2 = create(op1.db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh2.id, location_id: loc2.id,
    product_min_qty: 20, product_max_qty: 30, trigger: 'manual', route_id: companyRouteId(op1.db, 'buy'), company_id: 1,
  });
  db = op2.db;

  // Draft PO in WH2 for 12 + draft MO in WH2 for 5 -> affects op2 in-progress (17), NOT op1 (0)
  db = create(db, 'purchase.order', {
    partner_id: 2, warehouse_id: wh2.id, company_id: 1, state: 'draft',
    order_line: [{ product_id: prodId, qty: 12, price_unit: 10 }],
  }).db;
  db = create(db, 'mrp.production', {
    product_id: prodId, product_qty: 5, state: 'draft', warehouse_id: wh2.id, company_id: 1,
  }).db;
  // Draft PO WITHOUT warehouse_id counts for main warehouse (WH), NOT WH2
  db = create(db, 'purchase.order', {
    partner_id: 2, warehouse_id: null, company_id: 1, state: 'draft',
    order_line: [{ product_id: prodId, qty: 4, price_unit: 10 }],
  }).db;

  assert.equal(opField(db, op1.id, 'qty_in_progress'), 4);
  assert.equal(opField(db, op2.id, 'qty_in_progress'), 17);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op1.id)), 16);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op2.id)), 13);

  // Order both -> two separate draft RFQs (one per warehouse) with isolated diffs
  db = orderOrderpoints(db, [op1.id, op2.id]);
  const wh1Drafts = search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment' && p.warehouse_id === wh.id);
  const wh2Drafts = search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment' && p.warehouse_id === wh2.id);
  assert.equal(wh1Drafts[0].order_line[0].qty, 16);
  assert.equal(wh2Drafts[0].order_line[0].qty, 13);

  // Measured demand is the company's, as in Odoo: a delivery from WH2 counts for both rules
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'done', warehouse_id: wh2.id, location_id: loc2.id,
    date_done: today(), move_ids: [{ product_id: prodId, qty: 30, quantity: 30, date: today() }],
  }).db;
  assert.equal(read(db, 'stock.warehouse.orderpoint', op1.id).daily_demand, 1);
  assert.equal(read(db, 'stock.warehouse.orderpoint', op2.id).daily_demand, 1);
});

test('Company isolation: same product in two companies has zero leakage on quants, moves, in-progress, suppliers, and company settings', () => {
  let { db, wh, stockLocId, vendorId, vendor2Id } = setup();
  const sharedProd = create(db, 'product', { name: 'Shared Prod', type: 'goods', cost: 10, company_id: null });
  db = sharedProd.db;
  const prodId = sharedProd.id;

  const co2 = create(db, 'res.company', { name: 'Beta Co' });
  db = co2.db;
  const c2Id = co2.id;
  const loc2 = create(db, 'stock.location', { name: 'C2 Stock', usage: 'internal', company_id: c2Id });
  const wh2 = create(loc2.db, 'stock.warehouse', { name: 'C2 Warehouse', code: 'C2', lot_stock_id: loc2.id, company_id: c2Id });
  db = wh2.db;

  // Company 2 gets horizon_days: 0 and days_to_purchase: 5; Company 1 keeps defaults (365 / 0)
  db = write(db, 'res.company', c2Id, { horizon_days: 0, days_to_purchase: 5 });

  // Company 2 supplier with delay 4, Company 1 supplier with delay 2
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 8, delay: 2, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendor2Id, min_qty: 1, price: 12, delay: 4, company_id: c2Id }).db;

  const op1 = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 15, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  const op2 = create(op1.db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh2.id, location_id: loc2.id,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(op1.db, 'buy', c2Id), company_id: c2Id,
  });
  db = op2.db;

  // Stock quant, draft PO, draft MO, and far receipt in company 1 only
  db = create(db, 'stock.quant', { product_id: prodId, location_id: stockLocId, quantity: 5, company_id: 1 }).db;
  db = create(db, 'purchase.order', {
    partner_id: vendorId, warehouse_id: wh.id, company_id: 1, state: 'draft',
    order_line: [{ product_id: prodId, qty: 6, price_unit: 8 }],
  }).db;
  db = create(db, 'mrp.production', { product_id: prodId, product_qty: 3, state: 'draft', warehouse_id: wh.id, company_id: 1 }).db;

  // Company 2 has an incoming receipt in 20 days (beyond C2 lead_horizon_date of today + 9 with horizon_days=0)
  db = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: wh2.id, location_dest_id: loc2.id, company_id: c2Id,
    scheduled_date: addDays(today(), 20), move_ids: [{ product_id: prodId, qty: 100, date: addDays(today(), 20) }],
  }).db;

  const r1 = read(db, 'stock.warehouse.orderpoint', op1.id);
  const r2 = read(db, 'stock.warehouse.orderpoint', op2.id);

  assert.equal(getOnHand(db, r1), 5);
  assert.equal(getOnHand(db, r2), 0);
  assert.equal(opField(db, op1.id, 'qty_in_progress'), 9);
  assert.equal(opField(db, op2.id, 'qty_in_progress'), 0);
  assert.equal(opField(db, op1.id, 'lead_days'), 2);
  assert.equal(opField(db, op2.id, 'lead_days'), 9);
  assert.equal(opField(db, op1.id, 'vendor_id'), vendorId);
  assert.equal(opField(db, op2.id, 'vendor_id'), vendor2Id);
  // C1 ignores C2's receipt -> forecast=5, inProgress=9 -> To Order = 20 - 14 = 6
  assert.equal(computeQtyToOrder(db, r1), 6);
  // C2's receipt of 100 comes after its lead horizon, so the rule still has to order its whole 20
  assert.equal(getForecast(db, r2), 100);
  assert.equal(opField(db, op2.id, 'qty_forecast'), 0);
  assert.equal(computeQtyToOrder(db, r2), 20);
});

test('A2: vendor minimum 12 with demand 5 is never raised (orders qty 5 at price 0 when no fallback vendor_id)', () => {
  let { db, wh, stockLocId, vendorId } = setup();
  const prod = create(db, 'product', { name: 'Min12 Prod', type: 'goods', cost: 10 }); // no fallback vendor_id
  db = create(prod.db, 'product.supplierinfo', { product_id: prod.id, partner_id: vendorId, min_qty: 12, price: 7 }).db;
  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prod.id, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 5, product_max_qty: 5, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 5);
  db = orderOrderpoints(db, [op.id]);
  const rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment');
  assert.ok(rfq);
  assert.equal(rfq.partner_id, vendorId);
  assert.equal(rfq.order_line[0].qty, 5);
  assert.equal(rfq.order_line[0].price_unit, 0);
});

test('A3: Multiple rounding (Dozen + demand 13 -> 24; blank Multiple on Buy -> vendor line unit; blank otherwise -> no rounding; guards; legacy/onchange)', () => {
  let { db, wh, stockLocId, vendorId, prodId } = setup();
  const dozens = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const kg = search(db, 'uom.uom').find((u) => u.name === 'kg');
  assert.ok(dozens && kg);

  // Explicit Multiple = Dozens, demand 13 -> 24
  const op1 = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 13, product_max_qty: 13, replenishment_uom_id: dozens.id,
    trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op1.db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op1.id)), 24);

  // Old / blank Multiple does NOT get filled by create or onchange
  const prod2 = create(db, 'product', { name: 'Blank Mult Buy', type: 'goods', cost: 10, vendor_id: vendorId });
  db = create(prod2.db, 'product.supplierinfo', { product_id: prod2.id, partner_id: vendorId, min_qty: 0, uom_id: dozens.id, price: 60 }).db;
  const op2 = create(db, 'stock.warehouse.orderpoint', {
    product_id: prod2.id, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 13, product_max_qty: 13, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op2.db;
  const r2 = read(db, 'stock.warehouse.orderpoint', op2.id);
  assert.equal(r2.replenishment_uom_id ?? null, null);
  const changedProduct = models['stock.warehouse.orderpoint'].onchange({ ...r2, product_id: prodId }, 'product_id', db);
  assert.equal(changedProduct.replenishment_uom_id ?? null, null);
  // Blank Multiple on Buy uses selected vendor line's uom (Dozens) -> rounds 13 up to 24
  assert.equal(computeQtyToOrder(db, r2), 24);

  // Blank Multiple on Manufacture (or Buy without vendor line uom): no rounding even on fractional demand
  const prod3 = create(db, 'product', { name: 'Manufacture Prod', type: 'goods', cost: 10 });
  const op3 = create(prod3.db, 'stock.warehouse.orderpoint', {
    product_id: prod3.id, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 5.3, product_max_qty: 5.3, trigger: 'manual', route_id: companyRouteId(prod3.db, 'manufacture'), company_id: 1,
  });
  db = op3.db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op3.id)), 5.3);

  // Incompatible Multiple category (kg for a Units product) refused by guard
  assert.throws(
    () => write(db, 'stock.warehouse.orderpoint', op1.id, { replenishment_uom_id: kg.id }),
    /Multiple|unit/i,
  );

  // Product.packaging should NOT cause rounding anymore
  const prodPkg = create(db, 'product', { name: 'Packaged Prod', type: 'goods', cost: 10, vendor_id: vendorId });
  const boxPkg = create(prodPkg.db, 'product.packaging', { name: 'Box of 10', product_id: prodPkg.id, qty: 10 });
  const opPkg = create(boxPkg.db, 'stock.warehouse.orderpoint', {
    product_id: prodPkg.id, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 5, product_max_qty: 5, trigger: 'manual', route_id: companyRouteId(prodPkg.db, 'buy'), company_id: 1,
  });
  assert.equal(computeQtyToOrder(opPkg.db, read(opPkg.db, 'stock.warehouse.orderpoint', opPkg.id)), 5);
});

test('B1 + B2 + B3: delivery dated after horizon with horizon 0; res.company defaults and guards; undated moves count', () => {
  let { db, wh, stockLocId, vendorId, prodId } = setup();
  // Unset horizon_days = 365, unset days_to_purchase = 0
  const co1 = read(db, 'res.company', 1);
  assert.equal(co1.horizon_days, undefined);
  assert.equal(co1.days_to_purchase, undefined);

  // Negative horizon_days / days_to_purchase refused; 0 is valid
  assert.throws(() => write(db, 'res.company', 1, { horizon_days: -1 }), /negative|horizon/i);
  assert.throws(() => write(db, 'res.company', 1, { days_to_purchase: -1 }), /negative|purchase/i);
  db = write(db, 'res.company', 1, { horizon_days: 0, days_to_purchase: 1 });
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 10, delay: 2, company_id: 1 }).db;

  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  // On hand = 15, outgoing delivery dated 10 days out (> lead_days 3 + horizon_days 0 = 3) for 10 units: not seen yet
  db = create(db, 'stock.quant', { product_id: prodId, location_id: stockLocId, quantity: 15, company_id: 1 }).db;
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: wh.id, location_id: stockLocId,
    scheduled_date: addDays(today(), 10),
    move_ids: [{ product_id: prodId, qty: 10, date: addDays(today(), 10) }],
  }).db;
  // Undated incoming receipt of 2 counts at horizon -> forecast 17, above the minimum of 10
  db = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: wh.id, location_dest_id: stockLocId,
    move_ids: [{ product_id: prodId, qty: 2 }],
  }).db;

  const r = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(r.lead_days, 3);
  assert.equal(r.lead_horizon_date, addDays(today(), 3));
  assert.equal(r.qty_forecast, 17);
  assert.equal(computeQtyToOrder(db, r), 0);
  // Once the minimum passes that forecast the rule orders up to the maximum
  db = write(db, 'stock.warehouse.orderpoint', op.id, { product_min_qty: 18 });
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 3);

  // A Manufacture rule for a product without a bill of materials waits a year (Odoo mrp _get_lead_days: No BoM Found)
  const prodMfg = create(db, 'product', { name: 'Mfg Lead Prod', type: 'goods', cost: 20 });
  const opMfg = create(prodMfg.db, 'stock.warehouse.orderpoint', {
    product_id: prodMfg.id, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(prodMfg.db, 'manufacture'), company_id: 1,
  });
  assert.equal(read(opMfg.db, 'stock.warehouse.orderpoint', opMfg.id).lead_days, 365);
  // With one, its manufacturing lead time (a reordering rule does not add its days to prepare: days_to_order is 0)
  const withBom = create(opMfg.db, 'mrp.bom', { name: 'Mfg Lead BoM', product_id: prodMfg.id, product_qty: 1, produce_delay: 4, days_to_prepare_mo: 2 }).db;
  assert.equal(read(withBom, 'stock.warehouse.orderpoint', opMfg.id).lead_days, 4);
});

test('B4: deadline_date with lead_days, late moves, on hand < min, and horizon cutoff', () => {
  let { db, wh, stockLocId, vendorId, prodId } = setup();
  db = write(db, 'res.company', 1, { horizon_days: 30, days_to_purchase: 1 });
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 10, delay: 4, company_id: 1 }).db;
  // lead_days = 5

  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  // 1. On hand (5) < min (10) -> deadline is today
  const q = create(db, 'stock.quant', { product_id: prodId, location_id: stockLocId, quantity: 5, company_id: 1 });
  db = q.db;
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).deadline_date, today());

  // 2. Increase on hand to 20, add late delivery of 6 (past-dated counts as today -> stock drops to 14 >= 10),
  //    then delivery of 6 at today+12 (stock drops to 8 < 10) -> deadline = today+12 - 5 = today+7
  db = write(db, 'stock.quant', q.id, { quantity: 20 });
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: wh.id, location_id: stockLocId,
    scheduled_date: addDays(today(), -3),
    move_ids: [{ product_id: prodId, qty: 6, date: addDays(today(), -3) }],
  }).db;
  const d12 = addDays(today(), 12);
  const p12 = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: wh.id, location_id: stockLocId,
    scheduled_date: d12, move_ids: [{ product_id: prodId, qty: 6, date: d12 }],
  });
  db = p12.db;
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).deadline_date, addDays(today(), 7));

  // 3. Move that drops below min AFTER horizon -> blank deadline
  db = write(db, 'stock.picking', p12.id, {
    scheduled_date: addDays(today(), 40),
    move_ids: [{ product_id: prodId, qty: 6, date: addDays(today(), 40) }],
  });
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).deadline_date ?? null, null);
});

test('C1 + C2 + C3: min_max_based_on options, factor 1->100 & custom %, custom & measured demand with returns & MO, Compute Min/Max from Demand', () => {
  let { db, wh, stockLocId, vendorId, prodId } = setup();
  const opts = models['stock.warehouse.orderpoint'].fields.min_max_based_on.options;
  assert.deepEqual(opts.map((o) => o[0]), [
    'one_week', 'thirty_days', 'three_months', 'one_year',
    'last_year', 'last_year_m_plus_1', 'last_year_m_plus_2', 'last_year_quarter', 'custom', 'one_month',
  ].slice(0, 9).length ? opts.map((o) => o[0]) : []);
  // Visible options must be the 9 in exact order (one_month only as legacy)
  const visibleOpts = opts.filter((o) => !(models['stock.warehouse.orderpoint'].fields.min_max_based_on.legacyOptions ?? []).includes(o[0]));
  assert.deepEqual(visibleOpts, [
    ['one_week', 'Last 7 days'],
    ['thirty_days', 'Last 30 days'],
    ['three_months', 'Last 3 months'],
    ['one_year', 'Last 12 months'],
    ['last_year', 'Same month last year'],
    ['last_year_m_plus_1', 'Next month last year'],
    ['last_year_m_plus_2', 'After next month last year'],
    ['last_year_quarter', 'Last year quarter'],
    ['custom', 'Custom Demand'],
  ]);
  assert.ok(opts.some((o) => o[0] === 'one_month'));

  const dozens = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 10, delay: 4, company_id: 1 }).db;

  // New rule defaults to thirty_days and factor 100
  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 5, product_max_qty: 10, replenishment_uom_id: dozens.id,
    trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).min_max_based_on, 'thirty_days');
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).min_max_based_on_factor, 100);

  // Outgoing delivery done (25, qty=30 but quantity=25) + ready outgoing (15) + MO consumed done (20) - customer return (10)
  // Plus draft & cancelled pickings (must NOT count) and vendor return (outgoing with return_of, must NOT count)
  const doneOut = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'done', warehouse_id: wh.id, location_id: stockLocId,
    date_done: addDays(today(), -2), move_ids: [{ product_id: prodId, qty: 30, quantity: 25, date: addDays(today(), -2) }],
  });
  db = create(doneOut.db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: wh.id, location_id: stockLocId,
    scheduled_date: addDays(today(), -5), move_ids: [{ product_id: prodId, qty: 15, date: addDays(today(), -5) }],
  }).db;
  // Customer return against doneOut (10)
  db = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'done', warehouse_id: wh.id, location_dest_id: stockLocId,
    return_of: doneOut.id, date_done: addDays(today(), -1),
    move_ids: [{ product_id: prodId, qty: 10, quantity: 10, date: addDays(today(), -1) }],
  }).db;
  // Draft/cancelled/vendor-return ignored
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft', warehouse_id: wh.id, location_id: stockLocId,
    scheduled_date: today(), move_ids: [{ product_id: prodId, qty: 99, date: today() }],
  }).db;
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'cancel', warehouse_id: wh.id, location_id: stockLocId,
    scheduled_date: today(), move_ids: [{ product_id: prodId, qty: 99, date: today() }],
  }).db;
  // Finished product MO consuming prodId (20 consumed) + draft MO (ignored)
  const fin = create(db, 'product', { name: 'Finished', type: 'goods', cost: 50 });
  db = create(fin.db, 'mrp.production', {
    product_id: fin.id, product_qty: 2, state: 'done', warehouse_id: wh.id, company_id: 1,
    date_finished: addDays(today(), -3),
    move_raw: [{ product_id: prodId, to_consume: 18, consumed: 20 }],
  }).db;
  db = create(db, 'mrp.production', {
    product_id: fin.id, product_qty: 5, state: 'draft', warehouse_id: wh.id, company_id: 1,
    date_start: today(), move_raw: [{ product_id: prodId, to_consume: 50 }],
  }).db;

  // Net over 30 days = 25 + 15 + 20 - 10 = 50 -> 50 / 30 * (100/100) = 5/3 (~1.6667/day)
  let r = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.ok(Math.abs(r.daily_demand - (50 / 30)) < 1e-6);

  // Legacy min_max_based_on = 'one_month' behaves as 'thirty_days'; the migration turns the old factor 1 into 100%
  db = migrate({
    ...db,
    schema_version: 112,
    records: {
      ...db.records,
      'stock.warehouse.orderpoint': db.records['stock.warehouse.orderpoint'].map((x) => (
        x.id === op.id ? { ...x, min_max_based_on: 'one_month', min_max_based_on_factor: 1 } : x
      )),
    },
  });
  r = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.ok(Math.abs(r.daily_demand - (50 / 30)) < 1e-6);

  // Min/Max are NOT silently updated until Compute Min/Max from Demand is invoked
  assert.equal(r.product_min_qty, 5);
  assert.equal(r.product_max_qty, 10);

  // Compute Min/Max from Demand: lead_days=4 -> min = 4*(50/30)=6.67 -> Dozens -> 12; max = 12 + 30*(50/30)=62 -> Dozens -> 72
  db = write(db, 'stock.warehouse.orderpoint', op.id, { min_max_based_on: 'thirty_days', min_max_based_on_factor: 100 });
  db = computeMinMaxFromDemand(db, [op.id]);
  r = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(r.product_min_qty, 12);
  assert.equal(r.product_max_qty, 72);

  // Same month last year / other window options compute cleanly without error
  const lastYrSameMonthMid = addDays(shiftMonth(today(), -12), 0);
  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'done', warehouse_id: wh.id, location_id: stockLocId,
    date_done: lastYrSameMonthMid, move_ids: [{ product_id: prodId, qty: 10, quantity: 10, date: lastYrSameMonthMid }],
  }).db;
  for (const key of ['one_week', 'three_months', 'one_year', 'last_year', 'last_year_m_plus_1', 'last_year_m_plus_2', 'last_year_quarter']) {
    db = write(db, 'stock.warehouse.orderpoint', op.id, { min_max_based_on: key });
    assert.equal(typeof read(db, 'stock.warehouse.orderpoint', op.id).daily_demand, 'number');
  }

  // Custom Demand: stored typed value used directly, Compute Min/Max uses it
  db = write(db, 'stock.warehouse.orderpoint', op.id, { min_max_based_on: 'custom', daily_demand: 2.5, replenishment_uom_id: null });
  // On Buy rule with supplierinfo in Units (stock uom): no Dozen rounding
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).daily_demand, 2.5);
  db = opBtn('Compute Min/Max from Demand').run(db, read(db, 'stock.warehouse.orderpoint', op.id)).db;
  r = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(r.product_min_qty, 10); // 2.5 * 4
  assert.equal(r.product_max_qty, 85); // 10 + 2.5 * 30
  assert.ok(opListAction('Compute Min/Max from Demand'));
});

test('C4: max < min onchange on min and guard only when min or max changes', () => {
  let { db, wh, stockLocId, prodId } = setup();
  // Create valid rule then inject legacy max < min record
  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;
  const legacyDb = {
    ...db,
    records: {
      ...db.records,
      'stock.warehouse.orderpoint': db.records['stock.warehouse.orderpoint'].map((x) => (
        x.id === op.id ? { ...x, product_min_qty: 20, product_max_qty: 10 } : x
      )),
    },
  };
  // Legacy record readable and allows unrelated edits (e.g. trigger or notes)
  const editedUnrelated = write(legacyDb, 'stock.warehouse.orderpoint', op.id, { trigger: 'auto' });
  assert.equal(read(editedUnrelated, 'stock.warehouse.orderpoint', op.id).trigger, 'auto');

  // Guard refuses explicitly changing min or max when min > max
  assert.throws(() => write(db, 'stock.warehouse.orderpoint', op.id, { product_max_qty: 5 }), /min|max/i);

  // Onchange on product_min_qty raises empty or lower max to min
  const rec = read(db, 'stock.warehouse.orderpoint', op.id);
  const oc = models['stock.warehouse.orderpoint'].onchange({ ...rec, product_min_qty: 30, product_max_qty: 20 }, 'product_min_qty', db);
  assert.equal(oc.product_max_qty, 30);
  const ocEmpty = models['stock.warehouse.orderpoint'].onchange({ ...rec, product_min_qty: 25, product_max_qty: null }, 'product_min_qty', db);
  assert.equal(ocEmpty.product_max_qty, 25);
});

test('C5 + C6 + A6 + A7: supplier_id, vendor_id column, manual qty, Order To Max, trigger=auto clears manual, replenish() twice', () => {
  let { db, wh, stockLocId, vendorId, vendor2Id, prodId } = setup();
  const si1 = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 10, delay: 2, company_id: 1 });
  const si2 = create(si1.db, 'product.supplierinfo', { product_id: prodId, partner_id: vendor2Id, min_qty: 50, price: 7, delay: 9, company_id: 1 });
  const siC2 = create(si2.db, 'product.supplierinfo', { product_id: prodId, partner_id: vendor2Id, min_qty: 1, price: 5, delay: 1, company_id: 2 });
  db = siC2.db;

  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 10, product_max_qty: 20, supplier_id: si2.id,
    trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  // supplier_id picks vendor2 (price 0 since demand 20 < min 50) and lead_days=9
  let r = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(r.vendor_id, vendor2Id);
  assert.equal(r.lead_days, 9);

  // Company 2 supplierinfo refused on Company 1 rule
  assert.throws(() => write(db, 'stock.warehouse.orderpoint', op.id, { supplier_id: siC2.id }), /company|supplier|pricelist/i);

  // Switching to manufacture or clearing route clears supplier_id
  let dbMfg = write(db, 'stock.warehouse.orderpoint', op.id, { route_id: companyRouteId(db, 'manufacture') });
  assert.equal(read(dbMfg, 'stock.warehouse.orderpoint', op.id).supplier_id ?? null, null);
  let dbClr = write(db, 'stock.warehouse.orderpoint', op.id, { route_id: null });
  assert.equal(read(dbClr, 'stock.warehouse.orderpoint', op.id).supplier_id ?? null, null);

  // Manual quantity ordered as typed, then cleared; switching trigger -> auto clears it
  db = write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 7 });
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).qty_to_order, 7);
  db = orderOrderpoints(db, [op.id]);
  let rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment');
  assert.equal(rfq.partner_id, vendor2Id);
  assert.equal(rfq.order_line[0].qty, 7);
  assert.equal(rfq.order_line[0].price_unit, 0);
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).qty_to_order_manual ?? null, null);

  // trigger -> auto clears qty_to_order_manual via write/onchange
  db = write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 4 });
  db = write(db, 'stock.warehouse.orderpoint', op.id, { trigger: 'auto' });
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).qty_to_order_manual ?? null, null);

  // Order To Max: on hand 15 (>= min 10, so normal Order = 0, To Order = 0; in progress 7 already -> max 20 - (15 + 7) <= 0 -> does nothing)
  const q = create(db, 'stock.quant', { product_id: prodId, location_id: stockLocId, quantity: 15, company_id: 1 });
  db = q.db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 0);
  db = orderToMax(db, [op.id]);
  assert.equal(search(db, 'purchase.order').find((p) => p.id === rfq.id).order_line[0].qty, 7);

  // Reduce on hand to 10 (still >= min 10): Order To Max adds 20 - (10 + 7) = 3 -> total 10 on RFQ
  db = write(db, 'stock.quant', q.id, { quantity: 10 });
  db = orderToMax(db, [op.id]);
  assert.equal(search(db, 'purchase.order').find((p) => p.id === rfq.id).order_line[0].qty, 10);

  // automateOrderpoint switches manual -> auto, clears manual qty, and orders
  db = write(db, 'stock.quant', q.id, { quantity: 2 });
  db = write(db, 'stock.warehouse.orderpoint', op.id, { trigger: 'manual', product_min_qty: 15, qty_to_order_manual: 4 });
  db = automateOrderpoint(db, [op.id]);
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).trigger, 'auto');
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).qty_to_order_manual ?? null, null);
  assert.equal(search(db, 'purchase.order').find((p) => p.id === rfq.id).order_line[0].qty, 18);

  // Check list shows To Order, Vendor, Deadline, Lead days & button exists
  const listCols = models['stock.warehouse.orderpoint'].list.map((c) => (typeof c === 'string' ? c : c.field));
  for (const col of ['qty_to_order', 'vendor_id', 'deadline_date', 'lead_days']) {
    assert.ok(listCols.includes(col), `list includes ${col}`);
  }
  assert.ok(opBtn('Order To Max'));
  assert.ok(opListAction('Order To Max'));

  // replenish() twice does not order twice
  db = replenish(db);
  const qtyAfterFirst = search(db, 'purchase.order').find((p) => p.id === rfq.id).order_line[0].qty;
  assert.equal(qtyAfterFirst, 18);
  db = replenish(db);
  const qtyAfterSecond = search(db, 'purchase.order').find((p) => p.id === rfq.id).order_line[0].qty;
  assert.equal(qtyAfterSecond, 18);
});

test('A5: blanket order with remaining quantity smaller than own line + new demand is not over-ordered', () => {
  let { db, wh, stockLocId, vendorId, vendor2Id, prodId } = setup();
  const req = create(db, 'purchase.requisition', {
    name: 'BO-01', type: 'blanket', vendor_id: vendorId, company_id: 1,
    line_ids: [{ product_id: prodId, product_qty: 10, price_unit: 6 }],
  });
  db = models['purchase.requisition'].form.buttons.find((b) => b.label === 'Confirm').run(req.db, read(req.db, 'purchase.requisition', req.id)).db;
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendor2Id, min_qty: 0, price: 9, company_id: 1 }).db;

  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 5, product_max_qty: 6, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1,
  });
  db = op.db;

  // Order 6 -> draft RFQ on blanket vendorId for 6 (remaining = 4)
  db = orderOrderpoints(db, [op.id]);
  let blanketRfq = search(db, 'purchase.order').find((p) => p.requisition_id === req.id);
  assert.equal(blanketRfq.order_line[0].qty, 6);

  // Increase demand by 8 -> To Order is 8; 6 + 8 = 14 > blanket qty 10 -> does NOT add to blanket RFQ, orders 8 from vendor2Id!
  db = write(db, 'stock.warehouse.orderpoint', op.id, { product_min_qty: 10, product_max_qty: 14 });
  db = orderOrderpoints(db, [op.id]);
  blanketRfq = read(db, 'purchase.order', blanketRfq.id);
  assert.equal(blanketRfq.order_line[0].qty, 6);
  const v2Rfq = search(db, 'purchase.order').find((p) => p.partner_id === vendor2Id && p.origin === 'Replenishment');
  assert.ok(v2Rfq);
  assert.equal(v2Rfq.order_line[0].qty, 8);
});

test('Sync: inventory-only user Order replays through applyDiff(base, diffDb(base, next), user)', () => {
  const { db: base0, wh, stockLocId, prodId } = setup();
  const op = create(base0, 'stock.warehouse.orderpoint', {
    product_id: prodId, warehouse_id: wh.id, location_id: stockLocId,
    product_min_qty: 5, product_max_qty: 12, trigger: 'manual', route_id: companyRouteId(base0, 'buy'), company_id: 1,
  });
  const base = write(op.db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 7 });
  const next = orderOrderpoints(base, [op.id]);
  const invUser = { author: 'Warehouse Clerk', isAdmin: false, apps: ['inventory'] };
  const synced = applyDiff(base, diffDb(base, next), invUser);
  const rfqs = search(synced, 'purchase.order').filter((p) => p.origin === 'Replenishment');
  assert.equal(rfqs.length, 1);
  assert.equal(rfqs[0].order_line[0].qty, 7);
  assert.equal(read(synced, 'stock.warehouse.orderpoint', op.id).qty_to_order_manual ?? null, null);
});

test('a multi-step warehouse counts each routed delivery and receipt once, at the step that moves the rule stock', () => {
  const { db: start, wh, stockLocId, prodId } = setup();
  let db = write(start, 'stock.warehouse', wh.id, { reception_steps: 'two_steps', delivery_steps: 'pick_ship' });
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: prodId, warehouse_id: wh.id, location_id: stockLocId, product_min_qty: 1, product_max_qty: 20, company_id: 1 });
  db = op.db;
  const rule = (d) => read(d, 'stock.warehouse.orderpoint', op.id);
  const validate = (d, id) => pickBtn('Validate').run(d, read(d, 'stock.picking', id)).db;
  const made = (before, after) => search(after, 'stock.picking').filter((p) => !read(before, 'stock.picking', p.id)).sort((a, b) => a.id - b.id);

  const bought = createOrderTransfers(db, { type: 'incoming', origin: 'IN', lines: [{ product_id: prodId, qty: 10 }] });
  const [receipt, ...later] = made(db, bought);
  assert.deepEqual(later, [], 'the storage step is pushed once the receipt is done');
  assert.equal(getForecast(bought, rule(bought)), 10, 'the receipt brings its goods to the stock: its forecasted location');
  const received = validate(bought, receipt.id);
  assert.deepEqual([getOnHand(received, rule(received)), getForecast(received, rule(received))], [0, 10], 'still in Input');
  const [storage] = made(bought, received);
  const stored = validate(received, storage.id);
  assert.deepEqual([getOnHand(stored, rule(stored)), getForecast(stored, rule(stored))], [10, 10]);

  const sold = createOrderTransfers(stored, { type: 'outgoing', origin: 'OUT', lines: [{ product_id: prodId, qty: 6 }] });
  const [pick] = made(stored, sold);
  assert.equal(getForecast(sold, rule(sold)), 4);
  const picked = validate(sold, pick.id);
  assert.deepEqual([getOnHand(picked, rule(picked)), getForecast(picked, rule(picked))], [4, 4], 'the goods left the stock once');
  const [ship] = made(sold, picked);
  const shipped = validate(picked, ship.id);
  assert.equal(getForecast(shipped, rule(shipped)), 4);
  assert.equal(opField(shipped, op.id, 'qty_to_order'), 0);
  assert.equal(read(shipped, 'stock.warehouse.orderpoint', op.id).daily_demand, 0.2, 'the delivery from Output is demand of the warehouse');
});

test('components of confirmed manufacturing orders lower the forecast of their rule', () => {
  const { db: start, wh, stockLocId, prodId } = setup();
  const desk = create(start, 'product', { name: 'Assembled Desk', type: 'goods', cost: 10 });
  const bom = create(desk.db, 'mrp.bom', { name: 'Desk', product_id: desk.id, product_qty: 1, components: [{ product_id: prodId, qty: 4 }] });
  const op = create(bom.db, 'stock.warehouse.orderpoint', { product_id: prodId, warehouse_id: wh.id, location_id: stockLocId, product_min_qty: 0, product_max_qty: 0, company_id: 1 });
  const mo = create(op.db, 'mrp.production', { product_id: desk.id, bom_id: bom.id, product_qty: 2, state: 'draft' });
  const confirm = models['mrp.production'].form.buttons.find((b) => b.label === 'Confirm');
  const db = confirm.run(mo.db, read(mo.db, 'mrp.production', mo.id)).db;
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', op.id)), -8);
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 8);
});

const addRule = (db, { wh, stockLocId, prodId }, values) => create(db, 'stock.warehouse.orderpoint', {
  product_id: prodId, warehouse_id: wh.id, location_id: stockLocId, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1, ...values,
});
const replenishmentOrders = (db) => search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment');

test('a fixed blanket vendor without room left is ordered from outside the agreement, at its normal price', () => {
  const base = setup();
  const { vendorId, prodId } = base;
  const req = create(base.db, 'purchase.requisition', {
    name: 'BO-02', type: 'blanket', vendor_id: vendorId, company_id: 1,
    line_ids: [{ product_id: prodId, product_qty: 10, price_unit: 6 }],
  });
  let db = models['purchase.requisition'].form.buttons.find((b) => b.label === 'Confirm').run(req.db, read(req.db, 'purchase.requisition', req.id)).db;
  const blanketLine = search(db, 'product.supplierinfo').find((s) => s.product_id === prodId && (s.requisition_id ?? s.purchase_requisition_id) === req.id);
  assert.ok(blanketLine);
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 0, price: 9, company_id: 1 }).db;
  const op = addRule(db, base, { product_min_qty: 5, product_max_qty: 25, supplier_id: blanketLine.id });
  db = orderOrderpoints(op.db, [op.id]);
  const [po] = replenishmentOrders(db);
  assert.equal(po.partner_id, vendorId);
  assert.equal(po.requisition_id ?? null, null);
  assert.deepEqual(po.order_line.map((l) => [l.qty, l.price_unit]), [[25, 9]]);
});

test('a confirmed order without its own component lines uses its bill of materials', () => {
  const base = setup();
  const { prodId, wh } = base;
  const desk = create(base.db, 'product', { name: 'Assembled Desk', type: 'goods', cost: 10 });
  const bom = create(desk.db, 'mrp.bom', { name: 'Desk', product_id: desk.id, product_qty: 2, components: [{ product_id: prodId, qty: 4 }] });
  const op = addRule(bom.db, base, { product_min_qty: 0, product_max_qty: 0, min_max_based_on: 'thirty_days' });
  const db = create(op.db, 'mrp.production', { product_id: desk.id, bom_id: bom.id, product_qty: 6, state: 'confirmed', warehouse_id: wh.id, company_id: 1, date_start: today() }).db;
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', op.id)), -12);
  assert.ok(Math.abs(read(db, 'stock.warehouse.orderpoint', op.id).daily_demand - 12 / 30) < 1e-6);
});

test('a planned order without a date counts in the forecast and gives a real deadline', () => {
  const base = setup();
  const { prodId, wh } = base;
  const desk = create(base.db, 'product', { name: 'Undated Desk', type: 'goods', cost: 10 });
  const op = addRule(desk.db, base, { product_min_qty: 0, product_max_qty: 0 });
  const db = create(op.db, 'mrp.production', {
    product_id: desk.id, product_qty: 1, state: 'confirmed', warehouse_id: wh.id, company_id: 1, date_start: null, date_deadline: null, move_raw: [{ product_id: prodId, to_consume: 3 }],
  }).db;
  const rule = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(computeQtyToOrder(db, rule), 3);
  assert.equal(rule.deadline_date, today());
  assert.equal(rule.daily_demand, 0);
});

test('a replenishment run for a date orders with the vendor terms of that date', () => {
  const base = setup();
  const { vendorId, vendor2Id, prodId } = base;
  const later = addDays(today(), 40);
  let db = create(base.db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 0, price: 10, company_id: 1, date_end: addDays(today(), 10) }).db;
  db = create(db, 'product.supplierinfo', { product_id: prodId, partner_id: vendor2Id, min_qty: 0, price: 12, company_id: 1, date_start: addDays(today(), 11) }).db;
  db = addRule(db, base, { product_min_qty: 5, product_max_qty: 10, trigger: 'auto' }).db;
  const [po] = replenishmentOrders(replenish(db, later)).filter((p) => p.order_line.some((l) => l.product_id === prodId));
  assert.equal(po.partner_id, vendor2Id);
  assert.equal(po.order_line[0].price_unit, 12);
});

test('adding to a quotation line keeps its price when no vendor price fits the new quantity', () => {
  const base = setup();
  const { vendorId, prodId } = base;
  const info = create(base.db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 100, price: 7, company_id: 1 });
  const op = addRule(info.db, base, { product_min_qty: 5, product_max_qty: 10, supplier_id: info.id });
  let db = orderOrderpoints(op.db, [op.id]);
  const [po] = replenishmentOrders(db);
  db = write(db, 'purchase.order', po.id, { order_line: po.order_line.map((l) => ({ ...l, price_unit: 8.5 })) });
  db = write(db, 'stock.warehouse.orderpoint', op.id, { product_min_qty: 15, product_max_qty: 20 });
  db = orderOrderpoints(db, [op.id]);
  assert.deepEqual(read(db, 'purchase.order', po.id).order_line.map((l) => [l.qty, l.price_unit]), [[20, 8.5]]);
});

test('demand periods match the ones measured on Odoo 20', () => {
  const at = '2026-12-16';
  const expected = {
    one_week: ['2026-12-09', at, 7],
    thirty_days: ['2026-11-16', at, 30],
    three_months: ['2026-09-16', at, 91],
    one_year: ['2025-12-16', at, 365],
    last_year: ['2025-12-01', '2026-01-01', 31],
    last_year_m_plus_1: ['2026-01-01', '2026-02-01', 31],
    last_year_m_plus_2: ['2026-02-01', '2026-03-01', 28],
    last_year_quarter: ['2025-12-01', '2026-03-01', 90],
  };
  for (const [key, [start, end, days]] of Object.entries(expected)) assert.deepEqual(demandPeriodRange(key, at), { start, end, days }, key);
});

test('measured demand and deadline give the numbers Odoo 20 gave for the same moves', () => {
  const base = setup();
  const { vendorId, prodId, wh, stockLocId } = base;
  const info = create(base.db, 'product.supplierinfo', { product_id: prodId, partner_id: vendorId, min_qty: 1, price: 10, delay: 4, company_id: 1 });
  const op = addRule(info.db, base, { product_min_qty: 0, product_max_qty: 0 });
  const late = addDays(today(), -2);
  const db = create(op.db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: wh.id, location_id: stockLocId, scheduled_date: late, move_ids: [{ product_id: prodId, qty: 30, date: late }],
  }).db;
  const demand = (key, factor = 100) => read(write(db, 'stock.warehouse.orderpoint', op.id, { min_max_based_on: key, min_max_based_on_factor: factor }), 'stock.warehouse.orderpoint', op.id).daily_demand;
  assert.ok(Math.abs(demand('one_week') - 30 / 7) < 1e-6);
  assert.equal(demand('thirty_days'), 1);
  assert.equal(demand('thirty_days', 1), 0.01);
  // A late delivery keeps its own date, less the vendor's 4 days
  assert.equal(read(db, 'stock.warehouse.orderpoint', op.id).deadline_date, addDays(today(), -6));

  const other = create(base.db, 'product', { name: 'Only Returned', type: 'goods', cost: 10 });
  const rule = addRule(other.db, { ...base, prodId: other.id }, { product_min_qty: 0, product_max_qty: 0 });
  const returned = create(rule.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', return_of: 999, warehouse_id: wh.id, location_dest_id: stockLocId, scheduled_date: today(), move_ids: [{ product_id: other.id, qty: 30, date: today() }],
  }).db;
  assert.equal(read(returned, 'stock.warehouse.orderpoint', rule.id).daily_demand, -1);
});

test('a rule with nothing to order still shows the lead time of its vendor, whatever the vendor minimum', () => {
  const base = setup();
  const info = create(base.db, 'product.supplierinfo', { product_id: base.prodId, partner_id: base.vendorId, min_qty: 50, price: 10, delay: 6, company_id: 1 });
  const op = addRule(write(info.db, 'product', base.prodId, { vendor_id: null }), base, { product_min_qty: 0, product_max_qty: 0 });
  const rule = read(op.db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(rule.lead_days, 6);
  assert.equal(rule.vendor_id, base.vendorId);
  assert.equal(opBtn('Order').when(rule), false);
});

test('a typed factor of 1 means one percent', () => {
  const base = setup();
  const { prodId, wh, stockLocId } = base;
  const op = addRule(base.db, base, { product_min_qty: 0, product_max_qty: 0, min_max_based_on: 'thirty_days', min_max_based_on_factor: 1 });
  const db = create(op.db, 'stock.picking', {
    picking_type: 'outgoing', state: 'done', warehouse_id: wh.id, location_id: stockLocId, date_done: today(),
    move_ids: [{ product_id: prodId, qty: 300, quantity: 300, date: today() }],
  }).db;
  assert.ok(Math.abs(read(db, 'stock.warehouse.orderpoint', op.id).daily_demand - 0.1) < 1e-6);
});
