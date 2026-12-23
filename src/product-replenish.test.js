import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models, writableModelsForApps } from './models/index.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse, ensureWarehouseLocations } from './models/warehouse.js';
import { createCompany } from './models/company.js';
import { applyDiff, diffDb } from './sync.js';
import { orderOrderpoints } from './models/orderpoint.js';
import { MANUAL_ORIGIN, replenishRoutes, runReplenish } from './models/product-replenish.js';
import { translate } from './i18n.js';
import { companyRouteId } from './models/orderpoint-route.js';

// MEASURED R1-R5 on Odoo 20 (rea_tmp/odoo-ref/replenish-window.md): vendor price 7, lead 3 days.
const button = models.product.form.buttons.find((b) => b.label === 'Replenish');
const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH' && (w.company_id ?? 1) === 1);
const defaults = (spec) => Object.fromEntries(spec.fields.map((f) => [f.name, f.default]));

function setup(extra = {}) {
  let db = ensureMainWarehouse(seed());
  db = { ...db, records: { ...db.records, 'purchase.order': [], 'stock.picking': [], 'mrp.production': [] } };
  const p = create(db, 'product', { name: 'Replenish Widget', type: 'goods', qty_available: 0, cost: 5, list_price: 20, ...extra });
  const info = create(p.db, 'product.supplierinfo', { partner_id: 2, product_id: p.id, price: 7, delay: 3, min_qty: 0 });
  return { db: info.db, p: p.id };
}
const open = (db, id) => button.wizard(db, read(db, 'product', id));
const replenish = (db, id, vals) => button.run(db, read(db, 'product', id), { ...defaults(open(db, id)), ...vals });
const manualOrders = (db) => search(db, 'purchase.order').filter((po) => po.origin === MANUAL_ORIGIN);

test('MEASURED R1-R4: Buy 5 makes a draft order at the vendor price and lead, again 2 and then 3 without a route fill the same line', () => {
  const s = setup();
  const spec = open(s.db, s.p);
  const vals = defaults(spec);
  assert.equal(vals.quantity, 1);
  assert.equal(vals.vendor_id, 2);
  assert.equal(vals.date_planned, addDays(today(), 3));
  assert.equal(vals.forecast, 0);
  assert.equal(spec.fields.find((f) => f.name === 'warehouse_id').invisible(), true);
  // Odoo default_get: the Buy route for a product with vendors, the only route the window offers here.
  const buy = companyRouteId(s.db, 'buy');
  assert.equal(vals.route_id, buy);
  const routeField = spec.fields.find((f) => f.name === 'route_id');
  assert.deepEqual(search(s.db, 'stock.route').filter((r) => routeField.domain(r, vals)).map((r) => r.id), [buy]);

  let out = replenish(s.db, s.p, { quantity: 5, route_id: buy });
  const [po] = manualOrders(out.db);
  assert.equal(out.go, `#/purchase/rfq/${po.id}`);
  assert.equal(po.state, 'draft');
  assert.equal(po.partner_id, 2);
  assert.deepEqual(po.order_line.map((l) => [l.product_id, l.qty, l.price_unit, l.date_planned]), [[s.p, 5, 7, addDays(today(), 3)]]);
  out = replenish(out.db, s.p, { quantity: 2, route_id: buy });
  out = replenish(out.db, s.p, { quantity: 3, route_id: null });
  assert.equal(manualOrders(out.db).length, 1);
  assert.deepEqual(manualOrders(out.db)[0].order_line.map((l) => l.qty), [10]);
});

test('a reordering rule order and a manual one stay apart', () => {
  const s = setup();
  const rule = create(s.db, 'stock.warehouse.orderpoint', { product_id: s.p, warehouse_id: mainWh(s.db).id, location_id: mainWh(s.db).lot_stock_id, product_min_qty: 4, product_max_qty: 4, trigger: 'manual', route_id: companyRouteId(s.db, 'buy') });
  let db = orderOrderpoints(rule.db, [rule.id]);
  db = replenish(db, s.p, { quantity: 2 }).db;
  assert.deepEqual(search(db, 'purchase.order').map((po) => [po.origin, po.order_line.map((l) => l.qty)]).sort(), [[MANUAL_ORIGIN, [2]], ['Replenishment', [4]]]);
});

test('a negative forecast proposes the shortage', () => {
  const s = setup();
  const so = create(s.db, 'sale.order', { partner_id: 2, order_line: [{ product_id: s.p, qty: 6, price_unit: 20, tax: 0 }] });
  const db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(so.db, read(so.db, 'sale.order', so.id)).db;
  const vals = defaults(open(db, s.p));
  assert.equal(vals.forecast, -6);
  assert.equal(vals.quantity, 6);
});

test('refusals: no quantity, no vendor, another company warehouse; services have no button', () => {
  const s = setup();
  assert.throws(() => replenish(s.db, s.p, { quantity: 0 }), /greater than zero/);
  assert.throws(() => replenish(s.db, s.p, { quantity: -2 }), /greater than zero/);
  const bare = create(s.db, 'product', { name: 'No Vendor', type: 'goods' });
  assert.throws(() => replenish(bare.db, bare.id, { quantity: 1 }), /no vendor to buy No Vendor/);
  const co = createCompany(s.db, { name: 'Second Co' });
  const other = ensureMainWarehouse(co.db, co.id);
  const otherWh = search(other, 'stock.warehouse').find((w) => w.company_id === co.id);
  assert.ok(otherWh);
  assert.throws(() => replenish(other, s.p, { quantity: 1, warehouse_id: otherWh.id }), /warehouse of the current company/);
  assert.equal(button.when({ id: 1, type: 'service' }), false);
  assert.throws(() => runReplenish(s.db, { ...read(s.db, 'product', s.p), type: 'service' }, { quantity: 1 }), /Only goods/);
  for (const message of ['The quantity to replenish must be greater than zero', 'Choose a warehouse of the current company', 'Only goods can be replenished', 'There is no vendor to buy X from: add one on the product\'s Purchase tab']) {
    assert.notEqual(translate(message, 'ar'), message, message);
  }
});

test('Manufacture with a bill of materials makes a draft manufacturing order', () => {
  const s = setup();
  const part = create(s.db, 'product', { name: 'Part', type: 'goods' });
  const bom = create(part.db, 'mrp.bom', { name: 'Widget BoM', product_id: s.p, product_qty: 1, components: [{ product_id: part.id, qty: 2 }] });
  const manufacture = companyRouteId(bom.db, 'manufacture');
  const spec = open(bom.db, s.p);
  assert.ok(spec.fields.find((f) => f.name === 'route_id').domain(read(bom.db, 'stock.route', manufacture), { warehouse_id: mainWh(bom.db).id }));
  // The Manufacture route comes first by sequence (Odoo default_get).
  assert.equal(defaults(spec).route_id, manufacture);
  const out = replenish(bom.db, s.p, { quantity: 4, route_id: manufacture });
  const mo = search(out.db, 'mrp.production').find((m) => m.origin === MANUAL_ORIGIN);
  assert.deepEqual([mo.product_qty, mo.state], [4, 'draft']);
  assert.equal(out.go, `#/manufacturing/orders/${mo.id}`);
  assert.equal(manualOrders(out.db).length, 0);
});

test('a second warehouse resupplied from the first makes the transfer', () => {
  const s = setup();
  const wh2 = create(s.db, 'stock.warehouse', { name: 'Branch', code: 'BR', company_id: 1 });
  let db = ensureWarehouseLocations(wh2.db, wh2.id);
  db = write(db, 'stock.warehouse', wh2.id, { resupply_wh_ids: [mainWh(db).id] });
  const spec = open(db, s.p);
  assert.equal(spec.fields.find((f) => f.name === 'warehouse_id').invisible(), false);
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === wh2.id);
  assert.ok(spec.fields.find((f) => f.name === 'route_id').domain(route, { warehouse_id: wh2.id }));
  assert.equal(spec.fields.find((f) => f.name === 'route_id').domain(route, { warehouse_id: mainWh(db).id }), false);
  assert.equal(spec.fields.find((f) => f.name === 'vendor_id').invisible({ warehouse_id: wh2.id, route_id: route.id }), true);
  const out = replenish(db, s.p, { quantity: 3, warehouse_id: wh2.id, route_id: route.id });
  const made = search(out.db, 'stock.picking').filter((p) => p.origin === MANUAL_ORIGIN);
  assert.ok(made.length >= 1);
  assert.ok(made.every((p) => p.move_ids.some((l) => l.product_id === s.p && l.qty === 3)));
  assert.match(out.go, /^#\/inventory\/transfers\/\d+$/);
});

test('a vendor priced in another currency is converted to the order currency', () => {
  const s = setup();
  const eur = search(s.db, 'res.currency').find((c) => c.name === 'EUR');
  let db = write(s.db, 'res.currency', eur.id, { active: true });
  const info = search(db, 'product.supplierinfo').find((i) => i.product_id === s.p);
  db = write(db, 'product.supplierinfo', info.id, { currency_id: eur.id });
  const po = manualOrders(replenish(db, s.p, { quantity: 1 }).db)[0];
  assert.equal(po.order_line.length, 1);
  assert.ok(po.order_line[0].price_unit > 0);
});

test('a purchase user who is not an admin syncs a manual replenishment', () => {
  const s = setup();
  const out = replenish(s.db, s.p, { quantity: 5 });
  const user = { isAdmin: false, author: 'B', login: 'buyer', allowed: writableModelsForApps(['inventory', 'purchase']), companies: new Set([1]) };
  const synced = applyDiff(s.db, diffDb(s.db, out.db), user);
  assert.deepEqual(manualOrders(synced)[0].order_line.map((l) => [l.qty, l.price_unit]), [[5, 7]]);
});

test('below the chosen vendor\'s minimum the order still goes to that vendor, with its lead time and no price (as Odoo)', () => {
  const s = setup();
  const info = search(s.db, 'product.supplierinfo').find((i) => i.product_id === s.p);
  const db = write(s.db, 'product.supplierinfo', info.id, { min_qty: 10 });
  // Odoo's wizard finds the vendor line without its minimum (stock.rule _pick_supplier) for the lead time.
  const vals = defaults(open(db, s.p));
  assert.deepEqual([vals.vendor_id, vals.date_planned], [2, addDays(today(), 3)]);
  const out = replenish(db, s.p, { quantity: 4, vendor_id: 2 });
  const [po] = manualOrders(out.db);
  assert.equal(po.partner_id, 2);
  // _prepare_purchase_order_line prices only a line _select_seller accepts for the quantity, else 0.
  assert.deepEqual(po.order_line.map((l) => [l.qty, l.price_unit, l.date_planned]), [[4, 0, addDays(today(), 3)]]);
});

test('the chosen vendor gets the order: the product\'s own vendor without a price list, or a vendor whose prices expired', () => {
  const s = setup();
  const own = create(s.db, 'res.partner', { name: 'Own Vendor' });
  let db = write(own.db, 'product', s.p, { vendor_id: own.id });
  const spec = open(db, s.p);
  assert.ok(spec.fields.find((f) => f.name === 'vendor_id').domain({ id: own.id }));
  let out = replenish(db, s.p, { quantity: 2, vendor_id: own.id });
  let [po] = manualOrders(out.db);
  assert.equal(out.go, `#/purchase/rfq/${po.id}`);
  assert.deepEqual([po.partner_id, po.order_line.map((l) => [l.qty, l.price_unit])], [own.id, [[2, 5]]]);
  const late = create(db, 'res.partner', { name: 'Expired Vendor' });
  db = create(late.db, 'product.supplierinfo', { partner_id: late.id, product_id: s.p, price: 4, delay: 6, min_qty: 0, date_end: addDays(today(), -1) }).db;
  out = replenish(db, s.p, { quantity: 2, vendor_id: late.id });
  [po] = manualOrders(out.db);
  assert.deepEqual([po.partner_id, po.order_line.map((l) => [l.qty, l.price_unit])], [late.id, [[2, 0]]]);
});

test('repeat runs for a blanket order vendor open the order they filled', () => {
  const s = setup();
  const req = create(s.db, 'purchase.requisition', { name: 'BO-R', type: 'blanket', vendor_id: 2, company_id: 1, line_ids: [{ product_id: s.p, product_qty: 50, price_unit: 6 }] });
  const db = models['purchase.requisition'].form.buttons.find((b) => b.label === 'Confirm').run(req.db, read(req.db, 'purchase.requisition', req.id)).db;
  let out = replenish(db, s.p, { quantity: 2 });
  const [po] = manualOrders(out.db);
  assert.equal(po.requisition_id, req.id);
  assert.equal(out.go, `#/purchase/rfq/${po.id}`);
  out = replenish(out.db, s.p, { quantity: 3 });
  assert.equal(out.go, `#/purchase/rfq/${po.id}`);
  assert.deepEqual(manualOrders(out.db).map((o) => o.order_line.map((l) => [l.qty, l.price_unit])), [[[5, 6]]]);
});

test('a repeat run adds to the draft line and keeps its date, as Odoo\'s _update_purchase_order_line does', () => {
  const s = setup();
  let out = replenish(s.db, s.p, { quantity: 1, date_planned: addDays(today(), 5) });
  out = replenish(out.db, s.p, { quantity: 1, date_planned: addDays(today(), 9) });
  assert.deepEqual(manualOrders(out.db)[0].order_line.map((l) => [l.qty, l.date_planned]), [[2, addDays(today(), 5)]]);
});

test('a manufacturing replenishment starts on the Scheduled Date', () => {
  const s = setup();
  const part = create(s.db, 'product', { name: 'Part', type: 'goods' });
  const bom = create(part.db, 'mrp.bom', { name: 'Widget BoM', product_id: s.p, product_qty: 1, components: [{ product_id: part.id, qty: 2 }] });
  const out = replenish(bom.db, s.p, { quantity: 2, route_id: companyRouteId(bom.db, 'manufacture'), date_planned: addDays(today(), 4) });
  const mo = search(out.db, 'mrp.production').find((m) => m.origin === MANUAL_ORIGIN);
  assert.deepEqual([mo.date_start, mo.date_deadline], [addDays(today(), 4), addDays(today(), 4)]);
});

test('a resupply route from a deactivated warehouse is not offered', () => {
  const s = setup();
  const wh2 = create(s.db, 'stock.warehouse', { name: 'Branch', code: 'BR', company_id: 1 });
  let db = ensureWarehouseLocations(wh2.db, wh2.id);
  db = write(db, 'stock.warehouse', wh2.id, { resupply_wh_ids: [mainWh(db).id] });
  const resupply = (d) => replenishRoutes(d, read(d, 'product', s.p), wh2.id).filter((r) => r.supplied_wh_id);
  const [route] = resupply(db);
  assert.ok(route);
  const supplier = route.supplier_wh_id;
  db = { ...db, records: { ...db.records, 'stock.warehouse': db.records['stock.warehouse'].map((w) => (w.id === supplier ? { ...w, active: false } : w)) } };
  assert.deepEqual(resupply(db), []);
});
