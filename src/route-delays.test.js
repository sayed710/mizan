import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { ensureWarehouseLocations } from './models/warehouse.js';
import { orderOrderpoints, orderpointDates } from './models/orderpoint.js';
import { companyRouteId, rulesFromLocation } from './models/orderpoint-route.js';
import { NOT_FOUND_DELAY, ruleLeadDays } from './models/rule-lead-days.js';
import { translate } from './i18n.js';
import { computeOrderpointInfo } from './models/orderpoint-info.js';
import { resupplyOptions } from './models/orderpoint-resupply.js';

const OP = 'stock.warehouse.orderpoint';
const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const locName = (db, id) => read(db, 'stock.location', id)?.name ?? null;
const newIds = (before, after, model) => {
  const known = new Set(search(before, model).map((r) => r.id));
  return search(after, model).filter((r) => !known.has(r.id));
};
const replenishButton = models.product.form.buttons.find((b) => b.label === 'Replenish');
const windowDefaults = (db, productId, vals = {}) => {
  const spec = replenishButton.wizard(db, read(db, 'product', productId));
  const start = { ...Object.fromEntries(spec.fields.map((f) => [f.name, f.default])), ...vals };
  return { spec, vals: { ...start, ...(vals.route_id !== undefined ? spec.onchange(start, 'route_id', db) : {}), ...vals } };
};

/** Main warehouse and a depot resupplied from it through transit: rule 'transit → depot' and 'main → transit'. */
function setup() {
  let db = seed();
  const depot = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 });
  db = ensureWarehouseLocations(depot.db, depot.id);
  db = write(db, 'stock.warehouse', depot.id, { resupply_wh_ids: [mainWh(db).id] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === depot.id);
  const routeRule = (dest) => search(db, 'stock.rule').find((r) => r.route_id === route.id && r.action !== 'push' && r.location_dest_id === dest);
  const transit = routeRule(read(db, 'stock.warehouse', depot.id).lot_stock_id).location_src_id;
  return { db, depot: read(db, 'stock.warehouse', depot.id), route, intoDepot: routeRule(read(db, 'stock.warehouse', depot.id).lot_stock_id), intoTransit: routeRule(transit) };
}
const opAt = (db, vals) => create(db, OP, { warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', ...vals });

test('Odoo _get_lead_days: pull delays, vendor lead time and days to purchase, a year without a vendor or a bill of materials', () => {
  const db = write(seed(), 'res.company', 1, { days_to_purchase: 2 });
  const pull = { action: 'pull', delay: 3 };
  const push = { action: 'push', delay: 9 };
  assert.equal(ruleLeadDays(db, [pull, push, { action: 'pull', delay: 1 }], null).total, 4, 'push rules add nothing');
  const bought = ruleLeadDays(db, [pull, { action: 'buy', company_id: 1 }], null, { vendor: { delay: 5 } });
  assert.deepEqual([bought.total, bought.pull, bought.purchase, bought.daysToPurchase], [10, 3, 5, 2]);
  const noVendor = ruleLeadDays(db, [pull, { action: 'buy', company_id: 1 }], null, { vendor: null });
  assert.deepEqual([noVendor.total, noVendor.notFound, noVendor.daysToPurchase], [3 + NOT_FOUND_DELAY, NOT_FOUND_DELAY, 0], 'no days to purchase either');
  const bom = { produce_delay: 4, days_to_prepare_mo: 6 };
  assert.equal(ruleLeadDays(db, [{ action: 'manufacture' }], null, { bom }).total, 10, 'days to prepare when nothing else is said');
  assert.equal(ruleLeadDays(db, [{ action: 'manufacture' }], null, { bom, daysToOrder: 0 }).total, 4, 'a reordering rule passes days_to_order 0');
  assert.equal(ruleLeadDays(db, [{ action: 'manufacture' }], null, { bom: null }).total, NOT_FOUND_DELAY);
});

test('a resupply rule adds its rules\' delays to lead days, horizon and deadline, and dates the resupply from the need', () => {
  const { db: base, depot, route, intoDepot, intoTransit } = setup();
  let db = write(base, 'stock.rule', intoDepot.id, { delay: 2 });
  db = write(db, 'stock.rule', intoTransit.id, { delay: 3 });
  db = write(db, 'res.company', 1, { horizon_days: 1 });
  const made = opAt(db, { product_id: 7, warehouse_id: depot.id, location_id: depot.lot_stock_id, route_id: route.id });
  db = made.db;
  const op = read(db, OP, made.id);
  assert.deepEqual(rulesFromLocation(db, read(db, 'product', 7), depot.lot_stock_id, { routeIds: [route.id] }).map((r) => r.id), [intoDepot.id, intoTransit.id]);
  assert.equal(op.lead_days, 5);
  assert.equal(op.lead_horizon_date, addDays(today(), 6));
  assert.equal(op.deadline_date, today(), 'nothing on hand: order today');
  assert.deepEqual(orderpointDates(db, op), { need: addDays(today(), 5), supply: today(), orderDate: today(), vendorDelay: 0 });
  // The Replenishment Information window lists each rule's delay (Odoo's "Delay on <rule>").
  const info = computeOrderpointInfo(db, op.id);
  assert.deepEqual(info.ruleDelays, [{ name: intoDepot.name, delay: 2 }, { name: intoTransit.name, delay: 3 }]);
  assert.deepEqual([info.leadDays, info.receiptDate], [5, addDays(today(), 5)]);
  assert.equal(resupplyOptions(db, op)[0].lead_days, 5, 'and its Warehouses tab the route\'s lead days');
  assert.notEqual(translate(`Delay on ${intoDepot.name}`, 'ar'), `Delay on ${intoDepot.name}`);
  const after = orderOrderpoints(db, [op.id]);
  // Odoo _run_pull: the move into the depot is due 2 days before the need, the one into transit 3 days before that.
  assert.deepEqual(newIds(db, after, 'stock.picking').map((p) => [locName(after, p.location_id), locName(after, p.location_dest_id), p.scheduled_date]), [
    ['WH/Stock', 'Inter-warehouse transit', today()],
    ['Inter-warehouse transit', 'DEP/Stock', addDays(today(), 3)],
  ]);
});

test('buying: vendor lead time and days to purchase date the RFQ line and its order date; no vendor at all waits a year', () => {
  let db = write(seed(), 'res.company', 1, { days_to_purchase: 2, horizon_days: 0 });
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 9, price: 3, delay: 4, min_qty: 0 }).db;
  const made = opAt(db, { product_id: 9, route_id: companyRouteId(db, 'buy'), product_min_qty: 500, product_max_qty: 600 });
  db = made.db;
  assert.equal(read(db, OP, made.id).lead_days, 6);
  const after = orderOrderpoints(db, [made.id]);
  const [po] = newIds(db, after, 'purchase.order');
  // Odoo: the line is due at the procurement date (today + 6), ordered the vendor's lead time earlier.
  assert.equal(po.date_order, addDays(today(), 2));
  assert.equal(po.order_line[0].date_planned, addDays(today(), 6));
  // Without days to purchase the RFQ is as before: ordered today, the line due the vendor's lead time later.
  const plain = write(db, 'res.company', 1, { days_to_purchase: 0 });
  const [po2] = newIds(plain, orderOrderpoints(plain, [made.id]), 'purchase.order');
  assert.deepEqual([po2.date_order, po2.order_line[0].date_planned], [today(), addDays(today(), 4)]);
  // A product with no vendor at all on the Buy route: Odoo adds 365 days (No Vendor Found) and nothing is bought.
  const lonely = opAt(db, { product_id: 7, route_id: companyRouteId(db, 'buy'), product_min_qty: 500, product_max_qty: 600 });
  assert.equal(read(lonely.db, OP, lonely.id).lead_days, NOT_FOUND_DELAY);
  assert.equal(newIds(lonely.db, orderOrderpoints(lonely.db, [lonely.id]), 'purchase.order').length, 0);
});

test('manufacturing: the bill of materials\' lead time adds to lead days and dates the manufacturing order', () => {
  let db = write(seed(), 'res.company', 1, { horizon_days: 0 });
  const bom = search(db, 'mrp.bom').find((b) => b.product_id === 2);
  db = write(db, 'mrp.bom', bom.id, { produce_delay: 4, days_to_prepare_mo: 3 });
  const made = opAt(db, { product_id: 2, route_id: companyRouteId(db, 'manufacture'), product_min_qty: 30, product_max_qty: 40 });
  db = made.db;
  assert.equal(read(db, OP, made.id).lead_days, 4, 'a reordering rule does not add the days to prepare (Odoo days_to_order 0)');
  assert.equal(read(db, OP, made.id).lead_horizon_date, addDays(today(), 4));
  const [mo] = newIds(db, orderOrderpoints(db, [made.id]), 'mrp.production');
  // Odoo _prepare_mo_vals: due at the procurement date, started the manufacturing lead time earlier.
  assert.deepEqual([mo.date_start, mo.date_deadline], [today(), addDays(today(), 4)]);
  assert.equal(computeOrderpointInfo(db, made.id).manufactureLeadTime, 4);
  // The fields are on the bill of materials form, with Arabic labels.
  assert.ok(models['mrp.bom'].form.groups.flat().includes('produce_delay'));
  assert.equal(translate('Days to prepare', 'ar') !== 'Days to prepare', true);
});

test('the Replenish window dates by the route\'s rule delays, the vendor\'s and the bill of materials\' lead times', () => {
  let db = write(seed(), 'res.company', 1, { days_to_purchase: 1 });
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 9, price: 3, delay: 4, min_qty: 0 }).db;
  const bom = search(db, 'mrp.bom').find((b) => b.product_id === 2);
  db = write(db, 'mrp.bom', bom.id, { produce_delay: 2, days_to_prepare_mo: 3 });
  const buyRule = search(db, 'stock.rule').find((r) => r.route_id === companyRouteId(db, 'buy') && r.warehouse_id === mainWh(db).id);
  db = write(db, 'stock.rule', buyRule.id, { delay: 1 });
  // Buy: Odoo sums the route's rule delays, then adds the vendor's lead time and the days to purchase.
  const buy = windowDefaults(db, 9, { route_id: companyRouteId(db, 'buy') });
  assert.equal(buy.vals.date_planned, addDays(today(), 1 + 4 + 1));
  // Manufacture: its manufacturing lead time and days to prepare.
  const make = windowDefaults(db, 2, { route_id: companyRouteId(db, 'manufacture'), quantity: 2 });
  assert.equal(make.vals.date_planned, addDays(today(), 5));
  const ran = replenishButton.run(db, read(db, 'product', 2), make.vals).db;
  const [mo] = newIds(db, ran, 'mrp.production');
  assert.deepEqual([mo.date_start, mo.date_deadline], [addDays(today(), 3), addDays(today(), 5)]);
  // Confirming a purchase: the line is due the window's date, the RFQ ordered the vendor's lead time earlier.
  const bought = replenishButton.run(db, read(db, 'product', 9), { ...buy.vals, quantity: 3 }).db;
  const [po] = newIds(db, bought, 'purchase.order');
  assert.deepEqual([po.date_order, po.order_line[0].date_planned], [addDays(today(), 2), addDays(today(), 6)]);
});

test('the RFQ\'s order date follows the vendor of the quantity ordered; a new line moves an open RFQ\'s order date earlier', () => {
  let db = write(seed(), 'res.company', 1, { days_to_purchase: 2, horizon_days: 0 });
  // Vendor 3 serves 100 units or more (tried first), vendor 2 anything.
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: 9, price: 1, delay: 10, min_qty: 100, sequence: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 9, price: 3, delay: 4, min_qty: 0, sequence: 2 }).db;
  const made = opAt(db, { product_id: 9, route_id: companyRouteId(db, 'buy'), product_min_qty: 0, product_max_qty: 1, qty_to_order_manual: 200 });
  db = made.db;
  const op = read(db, OP, made.id);
  // Lead days are counted with the rule's vendor for its own plan (vendor 2: 4 + 2 days to purchase); the RFQ for 200
  // goes to vendor 3 and is ordered its 10 days before the line's date (Odoo _pick_supplier, _prepare_purchase_order).
  assert.equal(op.lead_days, 6);
  assert.deepEqual(orderpointDates(db, op), { need: addDays(today(), 6), supply: addDays(today(), 6), orderDate: addDays(today(), 2), vendorDelay: 4 });
  const [po] = newIds(db, orderOrderpoints(db, [made.id]), 'purchase.order');
  assert.equal(po.partner_id, 3);
  assert.deepEqual([po.date_order, po.order_line[0].date_planned], [today(), addDays(today(), 6)], 'never before today, not vendor 2\'s today + 2');

  // An open replenishment RFQ to vendor 2 ordered in 2 days, due in 6; a new product line with a 5-day vendor line.
  let open = write(seed(), 'res.company', 1, { days_to_purchase: 2, horizon_days: 0 });
  open = create(open, 'product.supplierinfo', { partner_id: 2, product_id: 9, price: 3, delay: 4, min_qty: 0 }).db;
  open = create(open, 'product.supplierinfo', { partner_id: 2, product_id: 7, price: 3, delay: 5, min_qty: 0 }).db;
  const first = opAt(open, { product_id: 9, route_id: companyRouteId(open, 'buy'), product_min_qty: 500, product_max_qty: 600 });
  const withRfq = orderOrderpoints(first.db, [first.id]);
  const [rfq] = newIds(first.db, withRfq, 'purchase.order');
  assert.deepEqual([rfq.date_order, rfq.date_planned], [addDays(today(), 2), addDays(today(), 6)]);
  // Merging more into the same line keeps its dates (Odoo _update_purchase_order_line).
  const again = orderOrderpoints(withRfq, [first.id]);
  assert.deepEqual([read(again, 'purchase.order', rfq.id).date_order, read(again, 'purchase.order', rfq.id).order_line[0].date_planned], [addDays(today(), 2), addDays(today(), 6)]);
  const second = opAt(withRfq, { product_id: 7, route_id: companyRouteId(withRfq, 'buy'), product_min_qty: 500, product_max_qty: 600 });
  const extended = orderOrderpoints(second.db, [second.id]);
  assert.equal(newIds(second.db, extended, 'purchase.order').length, 0, 'the open RFQ is extended');
  // Odoo _run_buy: the order's receipt date (today + 6) less the new vendor line's 5 days comes before today + 2.
  assert.equal(read(extended, 'purchase.order', rfq.id).date_order, addDays(today(), 1));
});

test('a reordering rule manufactures with the bill of materials its lead days come from', () => {
  let db = write(seed(), 'res.company', 1, { horizon_days: 0 });
  const kit = search(db, 'mrp.bom').find((b) => b.product_id === 2);
  // The first stored bill of materials is a kit; the manufacturing one has a 4-day lead time.
  db = write(db, 'mrp.bom', kit.id, { type: 'phantom', produce_delay: 9 });
  const normal = create(db, 'mrp.bom', { name: 'Standing Desk (made)', product_id: 2, type: 'normal', produce_delay: 4, company_id: 1, product_qty: 1, components: kit.components });
  db = normal.db;
  const made = opAt(db, { product_id: 2, route_id: companyRouteId(db, 'manufacture'), product_min_qty: 30, product_max_qty: 40 });
  db = made.db;
  assert.equal(read(db, OP, made.id).lead_days, 4);
  const [mo] = newIds(db, orderOrderpoints(db, [made.id]), 'mrp.production');
  assert.equal(mo.bom_id, normal.id);
  assert.deepEqual([mo.date_start, mo.date_deadline], [today(), addDays(today(), 4)]);
});

test('the Replenishment Information window explains a year added for a missing vendor or bill of materials', () => {
  const db = write(seed(), 'res.company', 1, { horizon_days: 0, days_to_purchase: 2 });
  const lonely = opAt(db, { product_id: 7, route_id: companyRouteId(db, 'buy'), product_min_qty: 500, product_max_qty: 600 });
  const info = computeOrderpointInfo(lonely.db, lonely.id);
  assert.deepEqual([info.notFound, info.notFoundLabel, info.receiptDate], [NOT_FOUND_DELAY, 'No Vendor Found', addDays(today(), NOT_FOUND_DELAY)]);
  const noBom = opAt(db, { product_id: 7, route_id: companyRouteId(db, 'manufacture'), product_min_qty: 500, product_max_qty: 600 });
  const made = computeOrderpointInfo(noBom.db, noBom.id);
  assert.deepEqual([made.notFound, made.notFoundLabel, made.manufactureLeadTime], [NOT_FOUND_DELAY, 'No BoM Found', 0]);
  for (const label of ['No Vendor Found', 'No BoM Found']) assert.notEqual(translate(label, 'ar'), label);
});
