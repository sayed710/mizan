import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search, unlink, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { today } from './models/common.js';
import { ensureMainWarehouse, ensureWarehouseLocations, warehouseQty } from './models/warehouse.js';
import { applyInventory, moveQuantStock } from './models/quant.js';
import { cancelPicking } from './models/picking-actions.js';
import { returnPicking } from './models/picking.js';
import { routeAction, replenish } from './models/routes.js';
import { translate } from './i18n.js';
import { computeDailyDemand, computeLeadDays, computeOrderpointVendorId, computeQtyToOrder, getForecast, getOnHand, orderOrderpoints, orderpointWarnings } from './models/orderpoint.js';
import { orderWithNotice, refreshReplenishment } from './models/orderpoint-auto.js';
import { computeOrderpointInfo } from './models/orderpoint-info.js';
import { resolvedRulePlan } from './models/orderpoint-forecast.js';
import { runScheduledJobs } from './models/scheduler.js';
import { changeFormValue, newDefaults } from './views/formDefaults.js';
import { productQuantities, forecastReport } from './models/stock-forecast-report.js';
import { inventoryOverview } from './models/inventory-overview.js';
import { ownedQuantity, valuationReport } from './models/valuation.js';
import { applyDiff, diffDb } from './sync.js';
import { resupplyChain, transitLocationId } from './models/resupply.js';
import { chooseResupply, resupplyOptions } from './models/orderpoint-resupply.js';
import { setupDom, find } from './test-support/dom.js';
import { companyRouteId, effectiveRouteId, orderpointKind } from './models/orderpoint-route.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => btn(model, label).run(db, read(db, model, id), ...rest);
const whOf = (db, code, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => w.code === code && (w.company_id ?? 1) === company);
const located = (db, productId, locationId) => (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId && q.location_id === locationId).reduce((s, q) => s + q.quantity, 0);

function cleanSetup() {
  let db = ensureMainWarehouse(seed());
  db = {
    ...db,
    records: {
      ...db.records,
      'stock.picking': [],
      'stock.quant': [],
      'stock.lot': [],
      'stock.scrap': [],
      'mrp.production': [],
      'stock.valuation.layer': [],
    },
  };
  const w1 = whOf(db, 'WH');
  const s = create(db, 'stock.warehouse', { name: 'Supplier Depot', code: 'SUP', company_id: 1 });
  const sInit = ensureWarehouseLocations(s.db, s.id);
  const prod = create(sInit, 'product', { name: 'Resupply Widget', type: 'goods', qty_available: 0, cost: 25, list_price: 50, vendor_id: 2 });
  return { db: prod.db, w: w1.id, s: s.id, p: prod.id };
}

function stockAt(db, locId, productId, qty, { lotName = '', packageId = null, companyId = 1 } = {}) {
  const prev = read(db, 'stock.picking', 0);
  void prev;
  const r = create(db, 'stock.picking', {
    company_id: companyId,
    picking_type: 'incoming',
    state: 'ready',
    location_dest_id: locId,
    move_ids: [{ product_id: productId, qty, ...(lotName ? { lot_name: lotName } : {}), ...(packageId ? { result_package_id: packageId } : {}) }],
  });
  return run(r.db, 'stock.picking', r.id, 'Validate').db;
}

test('resupply_wh_ids creates, renames, archives, unarchives routes and guards invalid warehouses & routes (ORM + applyDiff)', () => {
  let { db, w, s, p } = cleanSetup();
  const c2 = createCompany(db, { name: 'Second Co' });
  db = c2.db;
  const w2 = create(db, 'stock.warehouse', { name: 'Foreign WH', code: 'FWH', company_id: c2.id });
  db = w2.db;

  // Guard refuses itself, foreign company warehouse, unknown id, archived warehouse
  assert.throws(() => write(db, 'stock.warehouse', w, { resupply_wh_ids: [w] }), /itself|different/i);
  assert.throws(() => write(db, 'stock.warehouse', w, { resupply_wh_ids: [w2.id] }), /company/i);
  assert.throws(() => write(db, 'stock.warehouse', w, { resupply_wh_ids: [999999] }), /existing/i);
  const archS = write(db, 'stock.warehouse', s, { active: false });
  assert.throws(() => write(archS, 'stock.warehouse', w, { resupply_wh_ids: [s] }), /active/i);

  // Ticking S on W creates one route with action 'stock'
  let next = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const routes = () => search(next, 'stock.route', { includeArchived: true }).filter((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  assert.equal(routes().length, 1);
  const route = routes()[0];
  assert.equal(route.name, 'Main Warehouse: Supply Product from Supplier Depot');
  assert.equal(route.active, true);
  assert.equal(route.supplied_wh_id, w);
  assert.equal(route.supplier_wh_id, s);
  assert.equal(route.supply_rule_ids.length, 1);
  assert.equal(route.supply_rule_ids[0].action, 'stock');
  // Odoo create_resupply_routes: ship to transit, pull and push from transit into stock, and returns back to the supplier.
  assert.deepEqual(route.rule_ids.map((r) => r.action), ['pull', 'pull_push', 'push']);
  assert.equal(routeAction(next, { ...read(next, 'product', p), route_id: route.id }), 'stock');

  // Unticking archives that route; ticking again unarchives the same one
  next = write(next, 'stock.warehouse', w, { resupply_wh_ids: [] });
  assert.equal(read(next, 'stock.route', route.id).active, false);
  next = write(next, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  assert.equal(routes().length, 1);
  assert.equal(read(next, 'stock.route', route.id).active, true);

  // Renaming either warehouse renames the route
  next = write(next, 'stock.warehouse', w, { name: 'Central WH' });
  assert.equal(read(next, 'stock.route', route.id).name, 'Central WH: Supply Product from Supplier Depot');
  next = write(next, 'stock.warehouse', s, { name: 'North Depot' });
  assert.equal(read(next, 'stock.route', route.id).name, 'Central WH: Supply Product from North Depot');

  // Archiving S or W archives the route
  const archSup = write(next, 'stock.warehouse', s, { active: false });
  assert.equal(read(archSup, 'stock.route', route.id).active, false);
  const archW = write(next, 'stock.warehouse', w, { active: false });
  assert.equal(read(archW, 'stock.route', route.id).active, false);

  // Stock.route guard: supplied/supplier cannot change after creation, must be 2 different warehouses of 1 company
  assert.throws(() => write(next, 'stock.route', route.id, { supplier_wh_id: w }), /cannot be changed/i);
  assert.throws(() => write(next, 'stock.route', route.id, { supplied_wh_id: s }), /cannot be changed/i);
  assert.throws(() => create(next, 'stock.route', { name: 'Same', supplied_wh_id: w, supplier_wh_id: w }), /different/i);
  assert.throws(() => create(next, 'stock.route', { name: 'Cross', supplied_wh_id: w, supplier_wh_id: w2.id }), /company/i);

  // applyDiff: warehouse change arriving via diffDb (even without stock.route in the diff) creates/renames/archives routes
  const baseForSync = db;
  const clientTicked = { ...baseForSync, records: { ...baseForSync.records, 'stock.warehouse': baseForSync.records['stock.warehouse'].map((rec) => (rec.id === w ? { ...rec, resupply_wh_ids: [s] } : rec)) } };
  const synced1 = applyDiff(baseForSync, diffDb(baseForSync, clientTicked));
  const syncedRoute = search(synced1, 'stock.route', { includeArchived: true }).find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  assert.ok(syncedRoute);
  assert.equal(syncedRoute.active, true);
  assert.equal(syncedRoute.name, 'Main Warehouse: Supply Product from Supplier Depot');

  // Forged diffs via applyDiff
  const forgedForeignWh = { ...next, records: { ...next.records, 'stock.warehouse': next.records['stock.warehouse'].map((rec) => (rec.id === w ? { ...rec, resupply_wh_ids: [w2.id] } : rec)) } };
  assert.throws(() => applyDiff(next, diffDb(next, forgedForeignWh)), /company/i);
  const forgedRouteForeign = { ...next, records: { ...next.records, 'stock.route': [...next.records['stock.route'], { id: 900, name: 'Bad', active: true, supplied_wh_id: w, supplier_wh_id: w2.id, company_id: 1, rule_ids: [{ sequence: 10, action: 'stock' }] }] } };
  assert.throws(() => applyDiff(next, diffDb(next, forgedRouteForeign)), /company/i);
  const forgedSupplierChange = { ...next, records: { ...next.records, 'stock.route': next.records['stock.route'].map((r) => (r.id === route.id ? { ...r, supplier_wh_id: w2.id } : r)) } };
  assert.throws(() => applyDiff(next, diffDb(next, forgedSupplierChange)), /cannot be changed/i);
});

test('one transit location per company, never duplicated, isolated between two companies with two warehouses each', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const r1 = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);

  const c2 = createCompany(db, { name: 'Beta Co' });
  db = c2.db;
  let w2a, w2b;
  ({ db, id: w2a } = create(db, 'stock.warehouse', { name: 'Beta A', code: 'BA', company_id: c2.id }));
  ({ db, id: w2b } = create(db, 'stock.warehouse', { name: 'Beta B', code: 'BB', company_id: c2.id, resupply_wh_ids: [w2a] }));
  const r2 = search(db, 'stock.route').find((r) => r.supplied_wh_id === w2b && r.supplier_wh_id === w2a);

  db = stockAt(db, read(db, 'stock.warehouse', s).lot_stock_id, p, 10, { companyId: 1 });
  db = stockAt(db, read(db, 'stock.warehouse', w2a).lot_stock_id, p, 10, { companyId: c2.id });

  db = resupplyChain(db, { route: r1, product_id: p, qty: 4, origin: 'OP/00001' });
  db = resupplyChain(db, { route: r1, product_id: p, qty: 2, origin: 'OP/00002' });
  db = resupplyChain(db, { route: r2, product_id: p, qty: 3, origin: 'OP/00003' });

  const transits1 = search(db, 'stock.location', { includeArchived: true }).filter((l) => l.usage === 'transit' && l.name === 'Inter-warehouse transit' && (l.company_id ?? 1) === 1);
  const transits2 = search(db, 'stock.location', { includeArchived: true }).filter((l) => l.usage === 'transit' && l.name === 'Inter-warehouse transit' && (l.company_id ?? 1) === c2.id);
  assert.equal(transits1.length, 1);
  assert.equal(transits2.length, 1);
  assert.notEqual(transits1[0].id, transits2[0].id);
  assert.equal(transitLocationId(db, 1), transits1[0].id);
  assert.equal(transitLocationId(db, c2.id), transits2[0].id);
});

test('resupplyChain names, operation types, overview cards, multi-step paths, and accounting/demand/email invariants', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'res.company', 1, { stock_move_email_validation: true });
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s], reception_steps: 'three_steps' });
  db = write(db, 'stock.warehouse', s, { delivery_steps: 'pick_pack_ship' });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);

  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  db = stockAt(db, sWh.lot_stock_id, p, 10);

  const entriesBefore = search(db, 'account.move').length;
  const layersBefore = search(db, 'stock.valuation.layer').length;
  const ownedBefore = ownedQuantity(db, read(db, 'product', p), 1);
  const valBefore = valuationReport(db)[p]?.value ?? 0;

  db = resupplyChain(db, { route, product_id: p, qty: 6, origin: 'OP/00009' });
  const transitId = transitLocationId(db, 1);
  const ofChain = () => search(db, 'stock.picking').filter((pk) => pk.origin === 'OP/00009').sort((a, b) => a.id - b.id);
  // The pulls are created up front: the supplier's pick and the receipt from transit; push rules add the other steps
  // once the step before is done (Odoo _push_apply).
  assert.deepEqual(ofChain().map((pk) => [pk.location_id, pk.location_dest_id, pk.picking_type, pk.state]), [
    [sWh.lot_stock_id, sWh.wh_pack_stock_loc_id, 'internal', 'ready'],
    [transitId, wWh.wh_input_stock_loc_id, 'internal', 'waiting'],
  ]);

  // Overview shows W/IN under its card while waiting
  const overview1 = inventoryOverview(db, { companyId: 1 });
  assert.equal(overview1.find((c) => c.type.id === wWh.in_type_id).waiting, 1);

  for (let i = 0; i < 6; i += 1) {
    const ready = ofChain().find((pk) => pk.state === 'ready');
    if (ready.picking_type_id === sWh.out_type_id) {
      // Overview shows the pushed S/OUT under its card
      assert.equal(inventoryOverview(db, { companyId: 1 }).find((c) => c.type.id === sWh.out_type_id).ready, 1);
    }
    db = run(db, 'stock.picking', ready.id, 'Validate').db;
    assert.equal(search(db, 'account.move').length, entriesBefore);
    assert.equal(search(db, 'stock.valuation.layer').length, layersBefore);
    assert.equal(ownedQuantity(db, read(db, 'product', p), 1), ownedBefore);
    assert.equal(valuationReport(db)[p]?.value ?? 0, valBefore);
  }
  const byId = new Map(ofChain().map((pk) => [pk.id, pk]));
  const chain = [ofChain().find((pk) => !pk.move_orig_picking_id)];
  while (chain.length < byId.size) chain.push(ofChain().find((pk) => pk.move_orig_picking_id === chain.at(-1).id));
  assert.deepEqual(
    chain.map((pk) => [pk.location_id, pk.location_dest_id, pk.picking_type, pk.state]),
    [
      [sWh.lot_stock_id, sWh.wh_pack_stock_loc_id, 'internal', 'done'],
      [sWh.wh_pack_stock_loc_id, sWh.wh_output_stock_loc_id, 'internal', 'done'],
      [sWh.wh_output_stock_loc_id, transitId, 'internal', 'done'],
      [transitId, wWh.wh_input_stock_loc_id, 'internal', 'done'],
      [wWh.wh_input_stock_loc_id, wWh.wh_qc_stock_loc_id, 'internal', 'done'],
      [wWh.wh_qc_stock_loc_id, wWh.lot_stock_id, 'internal', 'done'],
    ],
  );
  assert.equal(chain[2].picking_type_id, sWh.out_type_id);
  assert.match(chain[2].name, /^SUP\/OUT\//);
  assert.equal(chain[3].picking_type_id, wWh.in_type_id);
  assert.match(chain[3].name, /^WH\/IN\//);
  assert.equal(warehouseQty(db, p, s), 4);
  assert.equal(warehouseQty(db, p, w), 6);

  // Never counted as sales/purchase demand, delivery email, invoicing, or vendor return
  const opW = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 0, product_max_qty: 10, min_max_based_on: 'thirty_days',
  });
  assert.equal(computeDailyDemand(opW.db, read(opW.db, 'stock.warehouse.orderpoint', opW.id)), 0);
  for (const pk of chain) assert.equal(read(db, 'stock.picking', pk.id).delivery_email ?? null, null);
});

test('MEASURED partial shipping 5 of 8, transit isolation, lots/serials/packages, another UoM, and transit count', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  db = stockAt(db, sWh.lot_stock_id, p, 10);

  db = resupplyChain(db, { route, product_id: p, qty: 8, origin: 'OP/SPLIT' });
  const [deliv, rcpt] = search(db, 'stock.picking').filter((pk) => pk.origin === 'OP/SPLIT').sort((a, b) => a.id - b.id);
  assert.equal(deliv.state, 'ready');
  assert.equal(rcpt.state, 'waiting');
  assert.equal(deliv.picking_type_id, sWh.out_type_id);
  assert.equal(rcpt.picking_type_id, wWh.in_type_id);

  // Ship 5 of 8
  db = write(db, 'stock.picking', deliv.id, { move_ids: [{ ...deliv.move_ids[0], quantity: 5 }] });
  db = run(db, 'stock.picking', deliv.id, 'Validate', [], { backorder: true }).db;
  const transitId = transitLocationId(db, 1);
  assert.equal(located(db, p, transitId), 5);
  assert.equal(located(db, p, sWh.lot_stock_id), 5);
  assert.equal(located(db, p, wWh.lot_stock_id), 0);

  const readyRcpt = read(db, 'stock.picking', rcpt.id);
  assert.equal(readyRcpt.state, 'ready');
  assert.equal(readyRcpt.move_ids[0].qty, 5);
  const delivBo = search(db, 'stock.picking').find((pk) => pk.backorder_id === deliv.id);
  assert.equal(delivBo.move_ids[0].qty, 3);
  const rcptBo = search(db, 'stock.picking').find((pk) => pk.move_orig_picking_id === delivBo.id);
  assert.equal(rcptBo.state, 'waiting');
  assert.equal(rcptBo.move_ids[0].qty, 3);

  // Transit isolation: no delivery, scrap, MO, sale, reservation, moveQuantStock fallback, or forged transfer can take transit stock
  const saleOut = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: wWh.lot_stock_id, move_ids: [{ product_id: p, qty: 1 }] });
  const saleTodo = run(saleOut.db, 'stock.picking', saleOut.id, 'Mark as Todo').db;
  assert.equal(read(saleTodo, 'stock.picking', saleOut.id).state, 'waiting');
  assert.throws(() => create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: transitId, move_ids: [{ product_id: p, qty: 1 }] }), /transit/i);
  assert.throws(() => create(db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: transitId, location_dest_id: wWh.lot_stock_id, move_ids: [{ product_id: p, qty: 1 }] }), /transit/i);
  // Forged transfer out of transit through applyDiff
  const forgedOut = { ...db, records: { ...db.records, 'stock.picking': [...db.records['stock.picking'], { id: 999, name: 'FORGED/1', picking_type: 'internal', state: 'ready', company_id: 1, location_id: transitId, location_dest_id: wWh.lot_stock_id, move_ids: [{ product_id: p, qty: 2 }] }] } };
  assert.throws(() => applyDiff(db, diffDb(db, forgedOut)), /transit/i);
  // Scrap from transit refused
  const scrap = create(db, 'stock.scrap', { product_id: p, scrap_qty: 1, location_id: transitId });
  assert.throws(() => run(scrap.db, 'stock.scrap', scrap.id, 'Validate'), /internal/i);
  // moveQuantStock fallback without location_id uses default internal location (not transit): it goes negative there
  const fallback = moveQuantStock(db, [{ product_id: p, qty: 1 }], -1);
  assert.equal(located(fallback, p, transitId), located(db, p, transitId));
  const outsideTransit = (d) => search(d, 'stock.quant').filter((q) => q.product_id === p && q.location_id !== transitId).reduce((sum, q) => sum + q.quantity, 0);
  assert.equal(outsideTransit(fallback), outsideTransit(db) - 1);

  // Partial receipt of 2 out of 5 in transit, then remaining 3
  db = write(db, 'stock.picking', rcpt.id, { move_ids: [{ ...readyRcpt.move_ids[0], quantity: 2 }] });
  db = run(db, 'stock.picking', rcpt.id, 'Validate', [], { backorder: true }).db;
  assert.equal(located(db, p, wWh.lot_stock_id), 2);
  assert.equal(located(db, p, transitId), 3);
  const rcptPartBo = search(db, 'stock.picking').find((pk) => pk.backorder_id === rcpt.id);
  assert.equal(rcptPartBo.state, 'ready');
  assert.equal(rcptPartBo.move_ids[0].qty, 3);

  // Inventory count on transit location stays possible
  const transitQuant = search(db, 'stock.quant').find((q) => q.location_id === transitId && q.product_id === p);
  db = write(db, 'stock.quant', transitQuant.id, { inventory_quantity: 4 });
  db = applyInventory(db, [transitQuant.id], { date: today() });
  assert.equal(located(db, p, transitId), 4);
  db = write(db, 'stock.quant', transitQuant.id, { inventory_quantity: 3 });
  db = applyInventory(db, [transitQuant.id], { date: today() });
  assert.equal(located(db, p, transitId), 3);

  db = run(db, 'stock.picking', rcptPartBo.id, 'Validate').db;
  assert.equal(located(db, p, wWh.lot_stock_id), 5);
  assert.equal(located(db, p, transitId), 0);

  // Lots, serial numbers, packages, and another UoM
  const kgId = search(db, 'uom.uom').find((u) => u.name === 'kg').id;
  const lotProd = create(db, 'product', { name: 'Lot Prod', type: 'goods', tracking: 'lot', qty_available: 0, cost: 10, uom_id: kgId });
  const serProd = create(lotProd.db, 'product', { name: 'Serial Prod', type: 'goods', tracking: 'serial', qty_available: 0, cost: 10 });
  const pkg = create(serProd.db, 'stock.quant.package', { name: 'PKG-RESUP', company_id: 1 });
  let db2 = stockAt(pkg.db, sWh.lot_stock_id, lotProd.id, 4, { lotName: 'L1', packageId: pkg.id });
  db2 = stockAt(db2, sWh.lot_stock_id, serProd.id, 1, { lotName: 'SN-1' });
  db2 = resupplyChain(db2, { route, product_id: lotProd.id, qty: 4, origin: 'OP/LOT' });
  db2 = resupplyChain(db2, { route, product_id: serProd.id, qty: 1, origin: 'OP/SER' });
  for (const orig of ['OP/LOT', 'OP/SER']) {
    const [dStep, rStep] = search(db2, 'stock.picking').filter((pk) => pk.origin === orig).sort((a, b) => a.id - b.id);
    db2 = run(db2, 'stock.picking', dStep.id, 'Validate').db;
    db2 = run(db2, 'stock.picking', rStep.id, 'Validate').db;
  }
  const lotAtW = search(db2, 'stock.quant').find((q) => q.product_id === lotProd.id && q.location_id === wWh.lot_stock_id && q.quantity > 0);
  assert.equal(lotAtW.quantity, 4);
  assert.equal(lotAtW.package_id, pkg.id);
  assert.equal(read(db2, 'stock.lot', lotAtW.lot_id).name, 'L1');
  const serAtW = search(db2, 'stock.quant').find((q) => q.product_id === serProd.id && q.location_id === wWh.lot_stock_id && q.quantity > 0);
  assert.equal(serAtW.quantity, 1);
  assert.equal(read(db2, 'stock.lot', serAtW.lot_id).name, 'SN-1');

  // Product kept in another unit (kg) with resupplyOptions warning and Arabic i18n pattern
  db2 = write(db2, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const kgRoute = search(db2, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const kgProd = create(db2, 'product', { name: 'Bulk Sugar', type: 'goods', qty_available: 0, cost: 10, uom: 'kg', uom_id: kgId, route_id: kgRoute.id });
  let kgDb = stockAt(kgProd.db, sWh.lot_stock_id, kgProd.id, 3);
  const opKg = create(kgDb, 'stock.warehouse.orderpoint', {
    product_id: kgProd.id, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, route_id: null,
  });
  const kgOpts = resupplyOptions(opKg.db, read(opKg.db, 'stock.warehouse.orderpoint', opKg.id));
  assert.equal(kgOpts.length, 1);
  assert.equal(kgOpts[0].warning, 'Supplier Depot can only provide 3.0 kg, while the quantity to order is 10.0 kg.');
  assert.match(translate(kgOpts[0].warning, 'ar'), /[\u0600-\u06FF]/);
  assert.doesNotMatch(translate(kgOpts[0].warning, 'ar'), /can only provide/);

  // A manufacturing order consumes from its stock location, never from stock in transit: Stock goes negative instead
  const compProd = create(db, 'product', { name: 'Comp', type: 'goods', qty_available: 0, cost: 5 });
  const finProd = create(compProd.db, 'product', { name: 'Finished', type: 'goods', qty_available: 0, cost: 20 });
  const bom = create(finProd.db, 'mrp.bom', { name: 'BOM-1', product_id: finProd.id, product_qty: 1, components: [{ product_id: compProd.id, qty: 2 }] });
  let moDb = stockAt(bom.db, sWh.lot_stock_id, compProd.id, 2);
  moDb = resupplyChain(moDb, { route, product_id: compProd.id, qty: 2, origin: 'OP/MO-TRANSIT' });
  const [moDeliv] = search(moDb, 'stock.picking').filter((pk) => pk.origin === 'OP/MO-TRANSIT').sort((a, b) => a.id - b.id);
  moDb = run(moDb, 'stock.picking', moDeliv.id, 'Validate').db;
  assert.equal(located(moDb, compProd.id, transitId), 2);
  const mo = create(moDb, 'mrp.production', { product_id: finProd.id, bom_id: bom.id, product_qty: 1 });
  const moConf = run(mo.db, 'mrp.production', mo.id, 'Confirm').db;
  assert.equal(read(moConf, 'mrp.production', mo.id).components_availability, 'waiting');
  const made = run(moConf, 'mrp.production', mo.id, 'Produce').db;
  assert.equal(located(made, compProd.id, transitId), 2);
  assert.equal(located(made, compProd.id, read(made, 'stock.warehouse', w).lot_stock_id), -2);
});

test('forecast at W/Stock and S/Stock, forecast report never double-counts, and cancel/return rules', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  db = stockAt(db, sWh.lot_stock_id, p, 10);

  const opWRes = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 8, route_id: route.id,
  });
  const opSRes = create(opWRes.db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: s, location_id: sWh.lot_stock_id, product_min_qty: 0, product_max_qty: 10, route_id: companyRouteId(opWRes.db, 'buy'),
  });
  db = orderOrderpoints(opSRes.db, [opWRes.id]);

  // MEASURED: on hand 0, forecast 8, nothing more to order at W; S counts delivery as outgoing
  const opW = read(db, 'stock.warehouse.orderpoint', opWRes.id);
  const opS = read(db, 'stock.warehouse.orderpoint', opSRes.id);
  assert.equal(getOnHand(db, opW), 0);
  assert.equal(getForecast(db, opW), 8);
  assert.equal(computeQtyToOrder(db, opW), 0);
  assert.equal(getForecast(db, opS), 2);

  // Forecast report shows both and never double-counts
  const pq1 = productQuantities(db, p);
  assert.deepEqual([pq1.onHand, pq1.incoming, pq1.outgoing, pq1.forecasted], [10, 8, 8, 10]);
  const rep1 = forecastReport(db, p);
  assert.ok(rep1.lines.some((l) => l.usedById && l.replenishment === 'Reserved from stock' && l.qty === 8));
  assert.ok(rep1.lines.some((l) => l.kind === 'unused_supply' && l.qty === 8));
  assert.equal(rep1.lines.filter((l) => l.kind === 'free_stock').reduce((sum, l) => sum + l.qty, 0), 2);

  // Ship 5 of 8 -> forecast report still sums to 10 (2 free + 5 ready rcpt + 3 waiting rcpt, 3 reserved on bo)
  const [deliv, rcpt] = search(db, 'stock.picking').filter((pk) => pk.origin === opW.name).sort((a, b) => a.id - b.id);
  db = write(db, 'stock.picking', deliv.id, { move_ids: [{ ...deliv.move_ids[0], quantity: 5 }] });
  db = run(db, 'stock.picking', deliv.id, 'Validate', [], { backorder: true }).db;
  const pq2 = productQuantities(db, p);
  assert.deepEqual([pq2.onHand, pq2.incoming, pq2.outgoing, pq2.forecasted], [5, 8, 3, 10]);
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', opWRes.id)), 8);

  // Cancel delivery backorder: does NOT cancel receipt backorder; stays waiting and in W's forecast; receipt can cancel on its own
  const delivBo = search(db, 'stock.picking').find((pk) => pk.backorder_id === deliv.id);
  const rcptBo = search(db, 'stock.picking').find((pk) => pk.move_orig_picking_id === delivBo.id);
  db = cancelPicking(db, delivBo);
  assert.equal(read(db, 'stock.picking', delivBo.id).state, 'cancel');
  assert.equal(read(db, 'stock.picking', rcptBo.id).state, 'waiting');
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', opWRes.id)), 8);
  db = cancelPicking(db, read(db, 'stock.picking', rcptBo.id));
  assert.equal(read(db, 'stock.picking', rcptBo.id).state, 'cancel');
  assert.equal(getForecast(db, read(db, 'stock.warehouse.orderpoint', opWRes.id)), 5);

  // Cancelling a receipt leaves its delivery untouched
  const chain2 = resupplyChain(db, { route, product_id: p, qty: 2, origin: 'OP/CANCEL-RCPT' });
  const [d2, r2] = search(chain2, 'stock.picking').filter((pk) => pk.origin === 'OP/CANCEL-RCPT').sort((a, b) => a.id - b.id);
  const afterCancelR2 = cancelPicking(chain2, r2);
  assert.equal(read(afterCancelR2, 'stock.picking', r2.id).state, 'cancel');
  assert.equal(read(afterCancelR2, 'stock.picking', d2.id).state, 'ready');

  // Return of done receipt (W -> transit) then return of shipped delivery (transit -> S)
  db = run(db, 'stock.picking', rcpt.id, 'Validate').db;
  assert.equal(located(db, p, wWh.lot_stock_id), 5);
  const retRcpt = returnPicking(db, read(db, 'stock.picking', rcpt.id));
  const retRcptRec = read(retRcpt.db, 'stock.picking', retRcpt.id);
  assert.equal(retRcptRec.location_id, wWh.lot_stock_id);
  assert.equal(retRcptRec.location_dest_id, transitLocationId(retRcpt.db, 1));
  db = run(retRcpt.db, 'stock.picking', retRcpt.id, 'Validate').db;
  assert.equal(located(db, p, transitLocationId(db, 1)), 5);
  const retDeliv = returnPicking(db, read(db, 'stock.picking', deliv.id));
  const retDelivRec = read(retDeliv.db, 'stock.picking', retDeliv.id);
  assert.equal(retDelivRec.location_id, transitLocationId(retDeliv.db, 1));
  assert.equal(retDelivRec.location_dest_id, sWh.lot_stock_id);
  db = run(retDeliv.db, 'stock.picking', retDeliv.id, 'Validate').db;
  assert.equal(located(db, p, sWh.lot_stock_id), 10);
  assert.equal(located(db, p, transitLocationId(db, 1)), 0);
});

test('orderpoint effective route, 0 lead_days, unlimited qty, resupplyOptions, chooseResupply, ring, archived S, step change', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'res.company', 1, { days_to_purchase: 5 });
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  const categ = create(db, 'product.category', { name: 'Resupply Cat', route_id: route.id });
  db = write(categ.db, 'product', p, { categ_id: categ.id });

  // Rule with empty route_id inherits from category (or product) while keeping route_id empty
  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 10, product_max_qty: 22, route_id: null,
  });
  db = op.db;
  const opRec = read(db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(opRec.route_id, null);
  assert.equal(computeLeadDays(db, opRec), 0);
  assert.equal(computeOrderpointVendorId(db, opRec), null);

  // Guard on orderpoint route_id refuses resupply routes of other warehouses
  const opS = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: s, location_id: sWh.lot_stock_id, product_min_qty: 0, product_max_qty: 5,
  });
  assert.throws(() => write(opS.db, 'stock.warehouse.orderpoint', opS.id, { route_id: route.id }), /warehouse/i);

  // resupplyOptions with 5 free in S and 22 to order -> MEASURED warning
  db = stockAt(db, sWh.lot_stock_id, p, 5);
  const opts = resupplyOptions(db, opRec);
  assert.equal(opts.length, 1);
  assert.deepEqual(
    { ...opts[0] },
    {
      route_id: route.id,
      warehouse_id: s,
      location_id: sWh.lot_stock_id,
      free_qty: 5,
      lead_days: 0,
      warning: 'Supplier Depot can only provide 5.0 Units, while the quantity to order is 22.0 Units.',
    },
  );

  // chooseResupply sets route and manual qty when available: true
  const chosenAvail = chooseResupply(db, op.id, route.id, { available: true });
  assert.equal(read(chosenAvail, 'stock.warehouse.orderpoint', op.id).route_id, route.id);
  assert.equal(read(chosenAvail, 'stock.warehouse.orderpoint', op.id).qty_to_order_manual, 5);

  // Ordering with empty route_id (more than S has: 22 > 5) creates chain without RFQ, first step waits/holds partial
  const rfqsBefore = search(db, 'purchase.order').length;
  const ordered = orderOrderpoints(db, [op.id]);
  assert.equal(search(ordered, 'purchase.order').length, rfqsBefore);
  const [dWait, rWait] = search(ordered, 'stock.picking').filter((pk) => pk.origin === opRec.name).sort((a, b) => a.id - b.id);
  assert.equal(dWait.move_ids[0].qty, 22);
  assert.equal(rWait.state, 'waiting');

  // Archived supplier warehouse with open chain can still finish (with partial delivery/backorder)
  let archChain = write(ordered, 'stock.warehouse', s, { active: false });
  archChain = write(archChain, 'stock.picking', dWait.id, { move_ids: [{ ...dWait.move_ids[0], quantity: 5 }] });
  archChain = run(archChain, 'stock.picking', dWait.id, 'Validate', [], { backorder: true }).db;
  archChain = run(archChain, 'stock.picking', rWait.id, 'Validate').db;
  assert.equal(located(archChain, p, wWh.lot_stock_id), 5);

  // Steps changed while a chain is open: the transfers already made keep their places, and the push rules in force when
  // a step is done decide what follows it (Odoo _push_apply): receiving in one step, nothing moves the goods on from Input.
  let stepDb = write(db, 'stock.warehouse', w, { reception_steps: 'two_steps' });
  stepDb = resupplyChain(stepDb, { route, product_id: p, qty: 3, origin: 'OP/STEPS' });
  stepDb = write(stepDb, 'stock.warehouse', w, { reception_steps: 'one_step' });
  const stepChain = search(stepDb, 'stock.picking').filter((pk) => pk.origin === 'OP/STEPS').sort((a, b) => a.id - b.id);
  assert.equal(stepChain.length, 2);
  assert.equal(stepChain[1].location_dest_id, wWh.wh_input_stock_loc_id);
  for (const pk of stepChain) stepDb = run(stepDb, 'stock.picking', pk.id, 'Validate').db;
  assert.equal(search(stepDb, 'stock.picking').filter((pk) => pk.origin === 'OP/STEPS').length, 2);
  assert.equal(located(stepDb, p, wWh.wh_input_stock_loc_id), 3);

  // Ring A <- B <- C <- A: replenish runs once with no endless loop
  let ringDb = cleanSetup().db;
  const whA = whOf(ringDb, 'WH').id;
  const whB = whOf(ringDb, 'SUP').id;
  const whCRes = create(ringDb, 'stock.warehouse', { name: 'Depot C', code: 'DPC' });
  ringDb = ensureWarehouseLocations(whCRes.db, whCRes.id);
  const whC = whCRes.id;
  ringDb = write(ringDb, 'stock.warehouse', whA, { resupply_wh_ids: [whB] });
  ringDb = write(ringDb, 'stock.warehouse', whB, { resupply_wh_ids: [whC] });
  ringDb = write(ringDb, 'stock.warehouse', whC, { resupply_wh_ids: [whA] });
  const rAB = search(ringDb, 'stock.route').find((r) => r.supplied_wh_id === whA && r.supplier_wh_id === whB);
  const rBC = search(ringDb, 'stock.route').find((r) => r.supplied_wh_id === whB && r.supplier_wh_id === whC);
  const rCA = search(ringDb, 'stock.route').find((r) => r.supplied_wh_id === whC && r.supplier_wh_id === whA);
  const ringProd = search(ringDb, 'product').find((x) => x.name === 'Resupply Widget').id;
  ringDb = create(ringDb, 'stock.warehouse.orderpoint', { product_id: ringProd, warehouse_id: whA, location_id: read(ringDb, 'stock.warehouse', whA).lot_stock_id, product_min_qty: 5, product_max_qty: 5, route_id: rAB.id}).db;
  ringDb = create(ringDb, 'stock.warehouse.orderpoint', { product_id: ringProd, warehouse_id: whB, location_id: read(ringDb, 'stock.warehouse', whB).lot_stock_id, product_min_qty: 5, product_max_qty: 5, route_id: rBC.id}).db;
  ringDb = create(ringDb, 'stock.warehouse.orderpoint', { product_id: ringProd, warehouse_id: whC, location_id: read(ringDb, 'stock.warehouse', whC).lot_stock_id, product_min_qty: 5, product_max_qty: 5, route_id: rCA.id}).db;
  ringDb = replenish(ringDb);
  assert.equal(search(ringDb, 'stock.picking').length, 6);
});

test('warehouse form hides Resupply From when company has one warehouse and shows it when two exist', async () => {
  const { makeEl } = setupDom();
  const React = (await import('react')).default;
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const leaf = { model: 'stock.warehouse', label: 'Warehouses' };
  const base = '#/inventory/warehouses';
  const fieldEl = () => find(host, (el) => el.getAttribute?.('aria-label') === 'Resupply From'
    || (el.className === 'field-label' && el.textContent === 'Resupply From'));
  try {
    const db = ensureMainWarehouse(seed());
    const w = whOf(db, 'WH').id;
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(FormView, { leaf, id: w, base, params: new URLSearchParams() }));
    });
    assert.equal(Boolean(fieldEl()), false);

    const s = create(db, 'stock.warehouse', { name: 'Branch', code: 'BR' });
    await React.act(async () => {
      await commit(s.db);
      root.render(React.createElement(FormView, { leaf, id: w, base, params: new URLSearchParams() }));
    });
    assert.equal(Boolean(fieldEl()), true);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('lifecycle: sale, credit/return, purchase/vendor-return invariants, and sync through applyDiff', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  db = write(db, 'product', p, { route_id: route.id, invoice_policy: 'delivery' });
  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  db = stockAt(db, sWh.lot_stock_id, p, 10);

  // Confirm sale order at W (0 stock at W -> delivery waits; routeAction is 'stock')
  const so = create(db, 'sale.order', {
    partner_id: 1,
    warehouse_id: w,
    order_line: [{ product_id: p, qty: 4, price_unit: 50, tax: 0 }],
  });
  db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  const soOut = search(db, 'stock.picking').find((pk) => pk.sale_id === so.id);
  assert.equal(soOut.state, 'waiting');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered ?? 0, 0);

  // Confirm a purchase order at W too -> resupply transfers never alter its received/returned quantities
  const po = create(db, 'purchase.order', {
    partner_id: 2,
    warehouse_id: w,
    order_line: [{ product_id: p, qty: 5, price_unit: 25, tax: 0 }],
  });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order').db;
  const poIn = search(db, 'stock.picking').find((pk) => pk.purchase_id === po.id);

  // Run resupply chain and sync its execution through applyDiff
  const client1 = resupplyChain(db, { route, product_id: p, qty: 4, origin: 'SO-RESUP' });
  const [resDeliv, resRcpt] = search(client1, 'stock.picking').filter((pk) => pk.origin === 'SO-RESUP').sort((a, b) => a.id - b.id);
  const client2 = run(client1, 'stock.picking', resDeliv.id, 'Validate').db;
  db = applyDiff(db, diffDb(db, client2));
  assert.equal(located(db, p, transitLocationId(db, 1)), 4);
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered ?? 0, 0);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered ?? 0, 0);
  assert.equal(search(db, 'account.move').filter((m) => m.sale_id === so.id).length, 0);

  const client3 = run(db, 'stock.picking', resRcpt.id, 'Validate').db;
  db = applyDiff(db, diffDb(db, client3));
  assert.equal(located(db, p, wWh.lot_stock_id), 4);
  // Resupply arrival reserved the waiting sale delivery into Ready
  assert.equal(read(db, 'stock.picking', soOut.id).state, 'ready');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered ?? 0, 0);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered ?? 0, 0);

  // Deliver to customer, invoice, then return & credit note; vendor return on PO remains untouched
  db = run(db, 'stock.picking', soOut.id, 'Validate').db;
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 4);
  const invRes = run(db, 'sale.order', so.id, 'Create Invoice');
  const invId = Number(invRes.go.split('/').at(-1));
  db = run(invRes.db, 'account.move', invId, 'Confirm').db;
  assert.equal(read(db, 'account.move', invId).amount_total, 200);
  const cnRes = run(db, 'account.move', invId, 'Credit Note');
  const cnId = Number(cnRes.go.split('/').at(-1));
  db = run(cnRes.db, 'account.move', cnId, 'Confirm').db;
  assert.equal(read(db, 'account.move', cnId).move_type, 'out_refund');

  const retSale = returnPicking(db, read(db, 'stock.picking', soOut.id));
  db = run(retSale.db, 'stock.picking', retSale.id, 'Validate').db;
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 0);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered ?? 0, 0);
  assert.equal(read(db, 'stock.picking', poIn.id).state, 'ready');

  // Rename & archive warehouse through applyDiff without stock.route in diff, plus forged orderpoint route
  const renamedClient = { ...db, records: { ...db.records, 'stock.warehouse': db.records['stock.warehouse'].map((rec) => (rec.id === w ? { ...rec, name: 'Hub W' } : rec)) } };
  db = applyDiff(db, diffDb(db, renamedClient));
  assert.equal(read(db, 'stock.route', route.id).name, 'Hub W: Supply Product from Supplier Depot');
  const opS = create(db, 'stock.warehouse.orderpoint', { product_id: p, warehouse_id: s, location_id: sWh.lot_stock_id, product_min_qty: 0, product_max_qty: 5 });
  const forgedOp = { ...opS.db, records: { ...opS.db.records, 'stock.warehouse.orderpoint': opS.db.records['stock.warehouse.orderpoint'].map((o) => (o.id === opS.id ? { ...o, route_id: route.id } : o)) } };
  assert.throws(() => applyDiff(opS.db, diffDb(opS.db, forgedOp)), /warehouse/i);
});

const allFind = (root, pred, out = []) => {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const c of root.childNodes ?? []) allFind(c, pred, out);
  return out;
};
const elProps = (n) => n?.[Object.keys(n).find((k) => k.startsWith('__reactProps$'))];
const invOnlyOpts = {
  isAdmin: false,
  author: 'Inv',
  apps: ['inventory'],
  allowed: writableModelsForApps(['inventory']),
  readOnly: readOnlyForApps(['inventory']),
};

test('1 & 8: automatic rule keeps empty route_id for resupply product, ordering makes 2 transfers + notice link and deletes rule', () => {
  const at = today();
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'res.company', 1, { horizon_days: 0, days_to_purchase: 5 });
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  db = create(db, 'product.supplierinfo', { product_id: p, partner_id: 2, min_qty: 1, price: 20, delay: 10, company_id: 1 }).db;
  db = write(db, 'product', p, { route_id: route.id });
  const wWh = read(db, 'stock.warehouse', w);

  // Confirm sale from W for 4 units
  const so = create(db, 'sale.order', {
    partner_id: 1,
    warehouse_id: w,
    order_line: [{ product_id: p, qty: 4, price_unit: 50, tax: 0 }],
  });
  db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  db = refreshReplenishment(db, { at });
  const autoRule = search(db, 'stock.warehouse.orderpoint').find((r) => r.product_id === p && r.warehouse_id === w);
  assert.ok(autoRule);
  assert.equal(autoRule.auto_created, true);
  assert.equal(autoRule.route_id, null);

  // Ordering makes the two transfers, no RFQ, notice lists first transfer, and deletes the auto rule
  const rfqsBefore = search(db, 'purchase.order').length;
  const pickingsBefore = search(db, 'stock.picking').length;
  const ordered = orderWithNotice(db, (d) => orderOrderpoints(d, [autoRule.id], at));
  db = ordered.db;
  assert.equal(search(db, 'purchase.order').length, rfqsBefore);
  const createdPickings = search(db, 'stock.picking').slice(pickingsBefore).sort((a, b) => a.id - b.id);
  assert.equal(createdPickings.length, 2);
  assert.equal(createdPickings[0].location_dest_id, transitLocationId(db, 1));
  assert.equal(createdPickings[1].location_dest_id, wWh.lot_stock_id);
  assert.equal(read(db, 'stock.warehouse.orderpoint', autoRule.id), undefined);
  assert.equal(ordered.notice.message, 'The following replenishment order has been generated');
  assert.equal(ordered.notice.links.length, 1);
  assert.equal(ordered.notice.links[0].href, `#/open/stock.picking/${createdPickings[0].id}`);
  assert.equal(ordered.notice.links[0].label, createdPickings[0].name);
});

test('2: deleting a rule clears orderpoint_id on open, done, and cancelled transfers including through applyDiff for inventory-only user', () => {
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  db = stockAt(db, sWh.lot_stock_id, p, 20);

  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id,
    product_min_qty: 5, product_max_qty: 5, route_id: route.id,
  });
  db = orderOrderpoints(op.db, [op.id]);
  const [openPick, waitPick] = search(db, 'stock.picking').filter((pk) => pk.orderpoint_id === op.id).sort((a, b) => a.id - b.id);

  // Create a second chain and validate one (done) + cancel the other (cancel)
  db = write(db, 'stock.warehouse.orderpoint', op.id, { product_min_qty: 10, product_max_qty: 10 });
  db = orderOrderpoints(db, [op.id]);
  const allLinked = search(db, 'stock.picking').filter((pk) => pk.orderpoint_id === op.id).sort((a, b) => a.id - b.id);
  const donePick = allLinked[2];
  const cancelPick = allLinked[3];
  db = run(db, 'stock.picking', donePick.id, 'Validate').db;
  db = cancelPicking(db, read(db, 'stock.picking', cancelPick.id));
  assert.equal(read(db, 'stock.picking', openPick.id).state, 'ready');
  assert.equal(read(db, 'stock.picking', waitPick.id).state, 'waiting');
  assert.equal(read(db, 'stock.picking', donePick.id).state, 'done');
  assert.equal(read(db, 'stock.picking', cancelPick.id).state, 'cancel');

  // Unlink locally and via applyDiff for inventory-only user
  const unlinked = unlink(db, 'stock.warehouse.orderpoint', [op.id]);
  for (const id of [openPick.id, waitPick.id, donePick.id, cancelPick.id]) {
    assert.equal(read(unlinked, 'stock.picking', id).orderpoint_id, null);
  }
  const synced = applyDiff(db, diffDb(db, unlinked), invOnlyOpts);
  assert.equal(read(synced, 'stock.warehouse.orderpoint', op.id), undefined);
  for (const id of [openPick.id, waitPick.id, donePick.id, cancelPick.id]) {
    assert.equal(read(synced, 'stock.picking', id).orderpoint_id, null);
  }
});

test('3: missing-way warning hidden for effective resupply route and shown for route_id resupply without usable route', () => {
  const at = today();
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const wWh = read(db, 'stock.warehouse', w);
  const noVendorProd = create(db, 'product', { name: 'Resup Only', type: 'goods', qty_available: 0, route_id: route.id });
  db = noVendorProd.db;

  // Empty route_id inheriting effective resupply route -> no missing_way warning
  const opInherit = create(db, 'stock.warehouse.orderpoint', {
    product_id: noVendorProd.id, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 1, product_max_qty: 5, route_id: null,
  });
  assert.equal(orderpointWarnings(read(opInherit.db, 'stock.warehouse.orderpoint', opInherit.id), opInherit.db, at).some((x) => x.key === 'missing_way'), false);

  // Explicit route_id 'resupply' with active route -> no missing_way warning
  const opExplicit = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 1, product_max_qty: 5, route_id: route.id,
  });
  assert.equal(orderpointWarnings(read(opExplicit.db, 'stock.warehouse.orderpoint', opExplicit.id), opExplicit.db, at).some((x) => x.key === 'missing_way'), false);

  // Route unticked / archived: as Odoo's rule search, the warehouse's Buy route takes over for a product with a vendor,
  // while a product without one is left with no way to be replenished (MUST show missing_way warning).
  const unticked = write(opExplicit.db, 'stock.warehouse', w, { resupply_wh_ids: [] });
  const explicitRec = read(unticked, 'stock.warehouse.orderpoint', opExplicit.id);
  assert.equal(orderpointKind(unticked, explicitRec), 'buy');
  assert.equal(orderpointWarnings(explicitRec, unticked, at).some((x) => x.key === 'missing_way'), false);
  const noWay = create(unticked, 'stock.warehouse.orderpoint', {
    product_id: noVendorProd.id, warehouse_id: w, location_id: read(unticked, 'stock.warehouse', w).lot_stock_id, product_min_qty: 1, product_max_qty: 5, route_id: null,
  }).db;
  const noWayRec = read(noWay, 'stock.warehouse.orderpoint', search(noWay, 'stock.warehouse.orderpoint').find((o) => o.product_id === noVendorProd.id).id);
  assert.equal(orderpointWarnings(noWayRec, noWay, at).some((x) => x.key === 'missing_way'), true);
});

test('4: new rule form onchange product_id and warehouse_id leave route empty when resupply route exists, and keep user-typed route', () => {
  let { db, w, s } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const wWh = read(db, 'stock.warehouse', w);
  const sWh = read(db, 'stock.warehouse', s);

  const cat = create(db, 'product.category', { name: 'Resup Cat', route_id: route.id });
  const catProd = create(cat.db, 'product', { name: 'Cat Resup Prod', type: 'goods', categ_id: cat.id });
  const buyProd = create(catProd.db, 'product', { name: 'Plain Buy Prod', type: 'goods' });
  const directProd = create(buyProd.db, 'product', { name: 'Direct Resup Prod', type: 'goods', route_id: route.id });
  db = directProd.db;

  const baseInit = newDefaults(db, 'stock.warehouse.orderpoint', {}, new URLSearchParams(), null);
  assert.equal(baseInit.warehouse_id, wWh.id);
  // Odoo 20: a new rule has no route of its own; the rules found for its location decide (effective_route_id).
  assert.equal(baseInit.route_id, null);
  const buy = companyRouteId(db, 'buy');
  const effective = (vals) => effectiveRouteId(db, { ...baseInit, ...vals });

  // Product without resupply route -> still empty; nothing found to buy it with (no vendor), so no effective route
  let edited = new Set();
  let ch = changeFormValue('stock.warehouse.orderpoint', baseInit, {}, 'product_id', buyProd.id, db, false, edited);
  assert.equal(ch.route_id ?? null, null);

  // Product with resupply route for W -> empty, the resupply route is the effective one
  edited = new Set();
  ch = changeFormValue('stock.warehouse.orderpoint', baseInit, {}, 'product_id', directProd.id, db, false, edited);
  assert.equal(ch.route_id ?? null, null);
  assert.equal(effective({ ...ch, product_id: directProd.id }), route.id);

  // Category with resupply route for W -> empty, the category's resupply route is the effective one
  edited = new Set();
  ch = changeFormValue('stock.warehouse.orderpoint', baseInit, {}, 'product_id', catProd.id, db, false, edited);
  assert.equal(ch.route_id ?? null, null);
  assert.equal(effective({ ...ch, product_id: catProd.id }), route.id);
  // In S, which no resupply route of the product supplies, there is none.
  assert.equal(effective({ ...ch, product_id: catProd.id, warehouse_id: sWh.id, location_id: sWh.lot_stock_id }), null);

  // A route the user typed stays when product or warehouse changes afterwards, while it can supply the location
  const typedEdited = new Set();
  let typedCh = changeFormValue('stock.warehouse.orderpoint', baseInit, {}, 'route_id', buy, db, false, typedEdited);
  typedCh = changeFormValue('stock.warehouse.orderpoint', baseInit, typedCh, 'product_id', directProd.id, db, false, typedEdited);
  assert.equal(typedCh.route_id, buy);
  typedCh = changeFormValue('stock.warehouse.orderpoint', baseInit, typedCh, 'warehouse_id', sWh.id, db, false, typedEdited);
  typedCh = changeFormValue('stock.warehouse.orderpoint', baseInit, typedCh, 'location_id', sWh.lot_stock_id, db, false, typedEdited);
  assert.equal(typedCh.route_id, buy);

  // W's resupply route typed, then the rule moves to S: that route cannot supply S and is cleared
  let resCh = changeFormValue('stock.warehouse.orderpoint', baseInit, {}, 'route_id', route.id, db, false, new Set());
  assert.equal(resCh.route_id, route.id);
  resCh = changeFormValue('stock.warehouse.orderpoint', baseInit, { ...resCh, location_id: sWh.lot_stock_id }, 'warehouse_id', sWh.id, db, false, new Set());
  assert.equal(resCh.route_id, null);
});

test('5: daily scheduler isolates broken orderpoint between two valid ones and reports error; manual Order still throws', () => {
  const at = today();
  let { db, w, s } = cleanSetup();
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const wWh = read(db, 'stock.warehouse', w);

  const p1 = create(db, 'product', { name: 'Good 1', type: 'goods', vendor_id: 2 });
  const p2 = create(p1.db, 'product', { name: 'Broken Middle', type: 'goods' });
  const p3 = create(p2.db, 'product', { name: 'Good 3', type: 'goods', vendor_id: 2 });
  db = p3.db;

  const op1 = create(db, 'stock.warehouse.orderpoint', {
    product_id: p1.id, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 5, trigger: 'auto', route_id: companyRouteId(db, 'buy'),
  });
  const op2 = create(op1.db, 'stock.warehouse.orderpoint', {
    product_id: p2.id, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 5, trigger: 'auto', route_id: route.id,
  });
  const op3 = create(op2.db, 'stock.warehouse.orderpoint', {
    product_id: p3.id, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 5, trigger: 'auto', route_id: companyRouteId(op2.db, 'buy'),
  });
  // Break op2 by unticking S from W
  db = write(op3.db, 'stock.warehouse', w, { resupply_wh_ids: [] });

  const errors = [];
  const after = runScheduledJobs(db, at, { onError: (job, e) => errors.push([job, e.message]) });
  assert.equal(errors.length, 1);
  assert.match(errors[0][1], /resupply route/i);
  const orderedLines = search(after, 'purchase.order').flatMap((po) => po.order_line ?? []);
  assert.ok(orderedLines.some((l) => l.product_id === p1.id && l.qty === 5));
  assert.ok(orderedLines.some((l) => l.product_id === p3.id && l.qty === 5));
  assert.throws(() => orderOrderpoints(db, [op2.id], at), /resupply route/i);
});

test('6: unarchiving supplier S unarchives routes of active warehouses with S in Resupply From, not archived W (ORM + applyDiff)', () => {
  let { db, w, s } = cleanSetup();
  const w2 = create(db, 'stock.warehouse', { name: 'Second W', code: 'W2', company_id: 1 });
  db = ensureWarehouseLocations(w2.db, w2.id);
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  db = write(db, 'stock.warehouse', w2.id, { resupply_wh_ids: [s] });
  const r1 = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const r2 = search(db, 'stock.route').find((r) => r.supplied_wh_id === w2.id && r.supplier_wh_id === s);

  // Archive S -> both routes archived; unarchive S -> both routes unarchived
  let next = write(db, 'stock.warehouse', s, { active: false });
  assert.equal(read(next, 'stock.route', r1.id).active, false);
  assert.equal(read(next, 'stock.route', r2.id).active, false);
  next = write(next, 'stock.warehouse', s, { active: true });
  assert.equal(read(next, 'stock.route', r1.id).active, true);
  assert.equal(read(next, 'stock.route', r2.id).active, true);

  // Archive S, archive W meanwhile, unarchive S -> r1 stays archived while r2 unarchives; unarchive W -> r1 unarchives
  next = write(next, 'stock.warehouse', s, { active: false });
  next = write(next, 'stock.warehouse', w, { active: false });
  next = write(next, 'stock.warehouse', s, { active: true });
  assert.equal(read(next, 'stock.route', r1.id).active, false);
  assert.equal(read(next, 'stock.route', r2.id).active, true);
  next = write(next, 'stock.warehouse', w, { active: true });
  assert.equal(read(next, 'stock.route', r1.id).active, true);

  // Same through applyDiff without stock.route in the diff
  const clientArchS = { ...db, records: { ...db.records, 'stock.warehouse': db.records['stock.warehouse'].map((rec) => (rec.id === s ? { ...rec, active: false } : rec)) } };
  const syncedArch = applyDiff(db, diffDb(db, clientArchS));
  assert.equal(read(syncedArch, 'stock.route', r1.id).active, false);
  const clientArchW = { ...syncedArch, records: { ...syncedArch.records, 'stock.warehouse': syncedArch.records['stock.warehouse'].map((rec) => (rec.id === w ? { ...rec, active: false } : rec)) } };
  const syncedArchW = applyDiff(syncedArch, diffDb(syncedArch, clientArchW));
  const clientUnarchS = { ...syncedArchW, records: { ...syncedArchW.records, 'stock.warehouse': syncedArchW.records['stock.warehouse'].map((rec) => (rec.id === s ? { ...rec, active: true } : rec)) } };
  const syncedUnarchS = applyDiff(syncedArchW, diffDb(syncedArchW, clientUnarchS));
  assert.equal(read(syncedUnarchS, 'stock.route', r1.id).active, false);
  assert.equal(read(syncedUnarchS, 'stock.route', r2.id).active, true);
});

test('7: ReplenishmentInfo hides vendor part/tab for resupply, shows Warehouses tab & MEASURED shortfall confirmation', async () => {
  const at = '2026-12-16';
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'res.company', 1, { horizon_days: 365, days_to_purchase: 2 });
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const sWh = read(db, 'stock.warehouse', s);
  const wWh = read(db, 'stock.warehouse', w);
  db = create(db, 'product.supplierinfo', { product_id: p, partner_id: 2, min_qty: 1, price: 25, delay: 4, company_id: 1 }).db;

  // Rule without resupply options: no Warehouses tab
  const plainProd = create(db, 'product', { name: 'Plain Item', type: 'goods', vendor_id: 2 });
  const opPlain = create(plainProd.db, 'stock.warehouse.orderpoint', {
    product_id: plainProd.id, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, route_id: companyRouteId(plainProd.db, 'buy'),
  });
  db = opPlain.db;
  const infoPlain = computeOrderpointInfo(db, opPlain.id, { at });
  assert.equal(infoPlain.warehouses.length, 0);

  // Product with resupply route: no vendor lines, no Vendors tab, Warehouses tab present
  db = write(db, 'product', p, { route_id: route.id });
  const opRes = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, route_id: null,
  });
  db = opRes.db;
  const infoRes = computeOrderpointInfo(db, opRes.id, { at });
  assert.equal(infoRes.isResupply, true);
  assert.equal(infoRes.vendors.length, 0);
  assert.equal(infoRes.warehouses.length, 1);

  setupDom();
  globalThis.document.createElementNS = (_ns, tag) => globalThis.document.createElement(tag);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { ReplenishmentInfo } = await import('./views/ReplenishmentInfo.jsx');
  const root = createRoot(host);

  try {
    // Plain rule -> Vendors tab shown, Warehouses tab NOT shown
    await React.act(async () => {
      root.render(React.createElement(ReplenishmentInfo, {
        db, ruleId: opPlain.id, commit: async () => ({ ok: true }), onClose: () => {}, at,
      }));
    });
    assert.ok(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Vendors').length === 1);
    assert.ok(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Warehouses').length === 0);

    // Resupply rule with 0 in S -> no Days to Purchase / Order Deadline / Vendor Lead Time, no Vendors tab, Warehouses tab shown
    let committed = db;
    const pickingsBefore = search(db, 'stock.picking').length;
    await React.act(async () => {
      root.render(React.createElement(ReplenishmentInfo, {
        key: 'res-zero', db: committed, ruleId: opRes.id, commit: async (n) => { committed = n; return { ok: true }; }, onClose: () => {}, at,
      }));
    });
    const labels = allFind(host, (e) => e.className === 'field-label').map((e) => e.textContent);
    assert.equal(labels.includes('Days to Purchase'), false);
    assert.equal(labels.includes('Order Deadline'), false);
    assert.equal(labels.includes('Vendor Lead Time'), false);
    assert.equal(labels.includes('Receipt Date'), true);
    assert.equal(labels.includes('Time Horizon'), true);
    assert.equal(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Vendors').length, 0);
    const whTabBtn = allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Warehouses')[0];
    assert.ok(whTabBtn);

    await React.act(async () => elProps(whTabBtn).onClick());
    const headers = allFind(host, (e) => e.tagName === 'TH').map((e) => e.textContent);
    assert.deepEqual(headers, ['Warehouse', 'Warehouse Location', 'Available Quantity', 'Lead Time', '']);
    assert.ok(allFind(host, (e) => e.tagName === 'TD' && String(elProps(e)?.className || '').includes('text-danger')).length === 1);
    assert.ok(allFind(host, (e) => e.tagName === 'TD' && e.textContent === '0 days').length === 1);

    // Select at 0 available -> warning shown, "Order available quantity" hidden, "Order full quantity" sets route only, nothing ordered
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Select')[0]).onClick());
    assert.ok(allFind(host, (e) => e.textContent?.includes('can only provide 0.0 Units, while the quantity to order is 10.0 Units.')).length >= 1);
    assert.equal(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order available quantity').length, 0);
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order full quantity')[0]).onClick());
    assert.equal(read(committed, 'stock.warehouse.orderpoint', opRes.id).route_id, route.id);
    assert.equal(read(committed, 'stock.warehouse.orderpoint', opRes.id).qty_to_order_manual ?? null, null);
    assert.equal(search(committed, 'stock.picking').length, pickingsBefore);

    // With 4 in S (< 10 to order) -> Select shows both buttons; "Order available quantity" sets route + manual qty = 4, nothing ordered
    const db4 = stockAt(db, sWh.lot_stock_id, p, 4);
    committed = db4;
    await React.act(async () => {
      root.render(React.createElement(ReplenishmentInfo, {
        key: 'res-four', db: committed, ruleId: opRes.id, commit: async (n) => { committed = n; return { ok: true }; }, onClose: () => {}, at,
      }));
    });
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Warehouses')[0]).onClick());
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Select')[0]).onClick());
    assert.ok(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order available quantity').length === 1);
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Order available quantity')[0]).onClick());
    assert.equal(read(committed, 'stock.warehouse.orderpoint', opRes.id).route_id, route.id);
    assert.equal(read(committed, 'stock.warehouse.orderpoint', opRes.id).qty_to_order_manual, 4);
    assert.equal(search(committed, 'stock.picking').length, search(db4, 'stock.picking').length);

    // With 15 in S (>= 10 to order) -> no text-danger, Select sets route directly without prompt
    const db15 = stockAt(db, sWh.lot_stock_id, p, 15);
    committed = db15;
    await React.act(async () => {
      root.render(React.createElement(ReplenishmentInfo, {
        key: 'res-15', db: committed, ruleId: opRes.id, commit: async (n) => { committed = n; return { ok: true }; }, onClose: () => {}, at,
      }));
    });
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Warehouses')[0]).onClick());
    assert.equal(allFind(host, (e) => e.tagName === 'TD' && String(elProps(e)?.className || '').includes('text-danger')).length, 0);
    await React.act(async () => elProps(allFind(host, (e) => e.tagName === 'BUTTON' && e.textContent === 'Select')[0]).onClick());
    assert.equal(read(committed, 'stock.warehouse.orderpoint', opRes.id).route_id, route.id);
    assert.equal(search(committed, 'stock.picking').length, search(db15, 'stock.picking').length);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('9: plan cache distinguishes effective resupply route when product route changes on same record shape', () => {
  const at = today();
  let { db, w, s, p } = cleanSetup();
  db = write(db, 'res.company', 1, { horizon_days: 0, days_to_purchase: 5 });
  db = write(db, 'stock.warehouse', w, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w && r.supplier_wh_id === s);
  const wWh = read(db, 'stock.warehouse', w);
  db = create(db, 'product.supplierinfo', { product_id: p, partner_id: 2, min_qty: 1, price: 20, delay: 4, company_id: 1 }).db;
  db = write(db, 'product', p, { route_id: route.id });
  const op = create(db, 'stock.warehouse.orderpoint', {
    product_id: p, warehouse_id: w, location_id: wWh.lot_stock_id, product_min_qty: 0, product_max_qty: 5, route_id: null,
  });
  const opRec = read(op.db, 'stock.warehouse.orderpoint', op.id);
  assert.equal(resolvedRulePlan(op.db, opRec, at).route, 'resupply');
  assert.equal(resolvedRulePlan(op.db, { ...opRec, route_id: companyRouteId(db, 'buy') }, at).route, 'buy');
  assert.equal(resolvedRulePlan(op.db, { ...opRec, route_id: companyRouteId(db, 'buy') }, at).leadDays, 9);
  assert.equal(resolvedRulePlan(op.db, opRec, at).leadDays, 0);
});
