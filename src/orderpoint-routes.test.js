import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureWarehouseLocations } from './models/warehouse.js';
import { migrate, MIGRATIONS } from './migrations.js';
import { computeQtyToOrder, orderOrderpoints } from './models/orderpoint.js';
import { companyRouteId, defaultOrderpointRouteId, orderpointKind, orderpointRouteFits } from './models/orderpoint-route.js';
import { replenishRoutes, runReplenish } from './models/product-replenish.js';
import { billLineOf } from './models/purchase-links.js';
import { applyDiff, diffDb } from './sync.js';
import { pickingDisplayState, reserveDueTransfers, reservePicking, returnPicking } from './models/picking.js';
import { translate } from './i18n.js';

const OP = 'stock.warehouse.orderpoint';
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const locName = (db, id) => read(db, 'stock.location', id)?.name ?? null;
const newPickings = (before, after) => search(after, 'stock.picking').filter((p) => !search(before, 'stock.picking').some((x) => x.id === p.id))
  .map((p) => [locName(after, p.location_id), locName(after, p.location_dest_id), p.origin, (p.move_ids ?? []).map((m) => [m.product_id, m.qty])]);
const count = (db, model) => search(db, model).length;

/** Main warehouse and a depot resupplied from it; product 9 has a vendor, product 2 a bill of materials (seed). */
function setup() {
  let db = seed();
  const depot = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 });
  db = ensureWarehouseLocations(depot.db, depot.id);
  db = write(db, 'stock.warehouse', depot.id, { resupply_wh_ids: [mainWh(db).id] });
  db = write(db, 'product', 9, { vendor_id: 2 });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === depot.id);
  return { db, depot: read(db, 'stock.warehouse', depot.id), route, wh: mainWh(db) };
}
const rule = (db, vals) => create(db, OP, { warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', ...vals });

test('migration 118 turns the old route selection into stock.route routes, once', () => {
  const { db, route, depot } = setup();
  const legacy = { ...db, schema_version: 117, records: { ...db.records, [OP]: [
    { id: 1, name: 'OP/1', product_id: 9, warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, product_min_qty: 1, product_max_qty: 2, route_id: 'buy', company_id: 1 },
    { id: 2, name: 'OP/2', product_id: 2, warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, product_min_qty: 1, product_max_qty: 2, route_id: 'manufacture', company_id: 1 },
    { id: 3, name: 'OP/3', product_id: 7, warehouse_id: depot.id, location_id: depot.lot_stock_id, product_min_qty: 1, product_max_qty: 2, route_id: 'resupply', resupply_route_id: route.id, company_id: 1 },
    { id: 4, name: 'OP/4', product_id: 8, warehouse_id: depot.id, location_id: depot.lot_stock_id, product_min_qty: 1, product_max_qty: 2, route_id: 'resupply', resupply_route_id: null, company_id: 1 },
    { id: 5, name: 'OP/5', product_id: 1, warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, product_min_qty: 1, product_max_qty: 2, route_id: null, resupply_route_id: null, company_id: 1 },
  ] } };
  const migrated = migrate(legacy);
  assert.equal(migrated.schema_version, 118);
  assert.deepEqual(migrated.records[OP].map((op) => op.route_id), [companyRouteId(db, 'buy'), companyRouteId(db, 'manufacture'), route.id, null, null]);
  assert.ok(migrated.records[OP].every((op) => !('resupply_route_id' in op)));
  assert.equal(MIGRATIONS.find((m) => m.version === 118).up(migrated), migrated, 'running it again changes nothing');
});

test('the Route list offers routes that can supply the rule location, as Odoo lists them', () => {
  const { db, route, depot } = setup();
  const routes = (op) => search(db, 'stock.route').filter((r) => models[OP].fields.route_id.domain(r, op, db)).map((r) => r.id);
  const atMain = { warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, company_id: 1 };
  const atDepot = { warehouse_id: depot.id, location_id: depot.lot_stock_id, company_id: 1 };
  assert.deepEqual(routes(atMain).sort(), [companyRouteId(db, 'buy'), companyRouteId(db, 'manufacture')].sort());
  assert.deepEqual(routes(atDepot).sort(), [companyRouteId(db, 'buy'), companyRouteId(db, 'manufacture'), route.id].sort());
  // A shelf below the stock is supplied by the rules into the stock.
  const made = create(db, 'stock.location', { name: 'Shelf A', usage: 'internal', parent_id: mainWh(db).lot_stock_id, company_id: 1 });
  assert.ok(orderpointRouteFits(made.db, route, { ...atDepot, location_id: depot.lot_stock_id }));
  assert.equal(orderpointRouteFits(made.db, route, { ...atMain, location_id: made.id }), false);
  assert.ok(orderpointRouteFits(made.db, read(made.db, 'stock.route', companyRouteId(db, 'buy')), { ...atMain, location_id: made.id }));
  // Dropship (to customers), the warehouse's receipt route and an archived route are not offered.
  assert.equal(routes(atMain).includes(companyRouteId(db, 'dropship')), false);
  assert.equal(routes(atMain).includes(mainWh(db).reception_route_id), false);
  const archived = write(db, 'stock.route', route.id, { active: false });
  assert.equal(orderpointRouteFits(archived, read(archived, 'stock.route', route.id), atDepot), false);
});

test('without a route of its own the rules decide; the effective route says which (Odoo _get_default_route)', () => {
  const { db, route, depot } = setup();
  const buy = companyRouteId(db, 'buy');
  const manufacture = companyRouteId(db, 'manufacture');
  let made = rule(db, { product_id: 9 });
  assert.deepEqual([read(made.db, OP, made.id).route_id, read(made.db, OP, made.id).effective_route_id, orderpointKind(made.db, read(made.db, OP, made.id))], [null, buy, 'buy']);
  // A bill of materials and a vendor: the Manufacture route comes first by sequence, as Odoo's rule search.
  made = rule(write(db, 'product', 2, { vendor_id: 2 }), { product_id: 2 });
  assert.deepEqual([read(made.db, OP, made.id).effective_route_id, orderpointKind(made.db, read(made.db, OP, made.id))], [manufacture, 'manufacture']);
  // A product resupply route into the depot.
  const routed = write(db, 'product', 7, { route_ids: [route.id] });
  made = rule(routed, { product_id: 7, warehouse_id: depot.id, location_id: depot.lot_stock_id });
  assert.deepEqual([read(made.db, OP, made.id).effective_route_id, orderpointKind(made.db, read(made.db, OP, made.id))], [route.id, 'resupply']);
  // Nothing can supply it: no route, a warning.
  made = rule(db, { product_id: 8 });
  assert.equal(read(made.db, OP, made.id).effective_route_id, null);
  assert.ok(models[OP].listWarnings(read(made.db, OP, made.id), made.db).some((w) => w.key === 'missing_way'));
  // An own route wins.
  made = rule(db, { product_id: 9, route_id: manufacture });
  assert.deepEqual([read(made.db, OP, made.id).effective_route_id, defaultOrderpointRouteId(made.db, { ...read(made.db, OP, made.id), route_id: null })], [manufacture, buy]);
});

test('ordering runs the rule found for the location with the rule route first: buy, manufacture, resupply', () => {
  const { db, route, depot } = setup();
  const buy = companyRouteId(db, 'buy');
  const manufacture = companyRouteId(db, 'manufacture');
  const vendorAndBom = write(db, 'product', 2, { vendor_id: 2 });
  // Product 2 has both: its own route decides.
  let op = rule(vendorAndBom, { product_id: 2, route_id: buy, product_min_qty: 30, product_max_qty: 40 });
  let next = orderOrderpoints(op.db, [op.id]);
  assert.deepEqual([count(next, 'purchase.order') - count(op.db, 'purchase.order'), count(next, 'mrp.production') - count(op.db, 'mrp.production')], [1, 0]);
  op = rule(vendorAndBom, { product_id: 2, route_id: manufacture, product_min_qty: 30, product_max_qty: 40 });
  next = orderOrderpoints(op.db, [op.id]);
  assert.deepEqual([count(next, 'purchase.order') - count(op.db, 'purchase.order'), count(next, 'mrp.production') - count(op.db, 'mrp.production')], [0, 1]);
  // Resupply through transit, named after the rule and linked to it.
  op = rule(db, { product_id: 7, warehouse_id: depot.id, location_id: depot.lot_stock_id, route_id: route.id });
  next = orderOrderpoints(op.db, [op.id]);
  assert.deepEqual(newPickings(op.db, next), [
    ['WH/Stock', 'Inter-warehouse transit', 'OP/00001', [[7, 10]]],
    ['Inter-warehouse transit', 'DEP/Stock', 'OP/00001', [[7, 10]]],
  ]);
  assert.ok(search(next, 'stock.picking').filter((p) => p.origin === 'OP/00001').every((p) => p.orderpoint_id === op.id));
  // Buy at the depot uses the depot's buy rule: the order goes to the depot.
  op = rule(db, { product_id: 9, warehouse_id: depot.id, location_id: depot.lot_stock_id, route_id: buy });
  next = orderOrderpoints(op.db, [op.id]);
  assert.equal(search(next, 'purchase.order').at(-1).warehouse_id, depot.id);
});

test('a pull rule into the rule location makes an internal transfer (Odoo _run_pull)', () => {
  const { db: base, wh } = setup();
  const made = create(base, 'stock.location', { name: 'Shelf A', usage: 'internal', parent_id: wh.lot_stock_id, company_id: 1 });
  const db = made.db;
  const shelf = read(db, 'stock.location', made.id);
  const custom = create(db, 'stock.route', { name: 'Shelf refill', product_selectable: true, company_id: 1, warehouse_ids: [] });
  const internal = search(custom.db, 'stock.picking.type').find((t) => t.code === 'internal' && t.warehouse_id === wh.id);
  const pull = create(custom.db, 'stock.rule', { name: 'Stock → Shelf A', route_id: custom.id, action: 'pull', location_src_id: wh.lot_stock_id, location_dest_id: shelf.id,
    picking_type_id: internal.id, procure_method: 'make_to_stock', company_id: 1, warehouse_id: wh.id });
  const op = rule(pull.db, { product_id: 9, location_id: shelf.id, route_id: custom.id });
  assert.equal(orderpointKind(op.db, read(op.db, OP, op.id)), 'pull');
  const next = orderOrderpoints(op.db, [op.id]);
  assert.deepEqual(newPickings(op.db, next), [['WH/Stock', 'Shelf A', 'OP/00001', [[9, 10]]]]);
  assert.equal(count(next, 'purchase.order'), count(op.db, 'purchase.order'));
});

test('route checks: another warehouse resupply route, an archived route, another company route; a route that stops working', () => {
  const { db, route, depot } = setup();
  assert.throws(() => rule(db, { product_id: 7, route_id: route.id }), /Resupply route must belong to this warehouse/);
  assert.throws(() => rule(db, { product_id: 7, route_id: 9999 }), /Select an existing route/);
  const custom = create(db, 'stock.route', { name: 'Old', product_selectable: true, active: false, company_id: 1 });
  assert.throws(() => rule(custom.db, { product_id: 7, route_id: custom.id }), /Select an active route/);
  const other = create(db, 'stock.route', { name: 'Elsewhere', product_selectable: true, company_id: 2 });
  assert.throws(() => rule(other.db, { product_id: 7, route_id: other.id }), /same company/);
  // The supplier unticked later: a product with a vendor is bought (Odoo searches on), one without has no way and
  // ordering refuses.
  let op = rule(db, { product_id: 9, warehouse_id: depot.id, location_id: depot.lot_stock_id, route_id: route.id });
  let unticked = write(op.db, 'stock.warehouse', depot.id, { resupply_wh_ids: [] });
  assert.equal(orderpointKind(unticked, read(unticked, OP, op.id)), 'buy');
  op = rule(db, { product_id: 7, warehouse_id: depot.id, location_id: depot.lot_stock_id, route_id: route.id });
  unticked = write(op.db, 'stock.warehouse', depot.id, { resupply_wh_ids: [] });
  assert.throws(() => orderOrderpoints(unticked, [op.id]), /active resupply route/);
  for (const message of ['Effective Route', 'Select an existing route', 'Select a route of the same company', 'Resupply on Order', 'No rule has been found to replenish this product',
    'Either the route set directly or the one computed to be used by this replenishment']) {
    assert.notEqual(translate(message, 'ar'), message, message);
  }
});

test('changing the route clears a vendor pricelist the new route does not use; clearing the route clears it too', () => {
  const { db } = setup();
  const info = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 9, price: 3, min_qty: 0 });
  const op = rule(info.db, { product_id: 9, route_id: companyRouteId(db, 'buy'), supplier_id: info.id });
  const onchange = models[OP].onchange;
  const rec = read(op.db, OP, op.id);
  assert.deepEqual(onchange({ ...rec, route_id: companyRouteId(db, 'manufacture') }, 'route_id', op.db), { supplier_id: null });
  assert.deepEqual(onchange({ ...rec, route_id: null }, 'route_id', op.db), { supplier_id: null });
  assert.deepEqual(onchange(rec, 'route_id', op.db), {});
});

test('an older client sending the old route selection is stored as stock.route routes', () => {
  const { db, route, depot } = setup();
  const made = rule(db, { product_id: 7, warehouse_id: depot.id, location_id: depot.lot_stock_id });
  const old = (d, patch) => ({ ...d, records: { ...d.records, [OP]: d.records[OP].map((o) => (o.id === made.id ? { ...o, ...patch } : o)) } });
  let synced = applyDiff(made.db, diffDb(made.db, old(made.db, { route_id: 'resupply', resupply_route_id: route.id })));
  assert.equal(read(synced, OP, made.id).route_id, route.id);
  assert.equal('resupply_route_id' in synced.records[OP].find((o) => o.id === made.id), false);
  synced = applyDiff(synced, diffDb(synced, old(synced, { route_id: 'buy' })));
  assert.equal(read(synced, OP, made.id).route_id, companyRouteId(db, 'buy'));
  // The ORM takes the old selection too.
  const viaOrm = write(made.db, OP, made.id, { route_id: 'manufacture' });
  assert.equal(read(viaOrm, OP, made.id).route_id, companyRouteId(db, 'manufacture'));
});

test('a make-to-order sale in a warehouse resupplied from another is served through the resupply chain', () => {
  const { db, route, depot } = setup();
  const routed = write(db, 'product', 7, { route_ids: [companyRouteId(db, 'mto'), route.id] });
  const so = create(routed, 'sale.order', { partner_id: 1, warehouse_id: depot.id, order_line: [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }] });
  const next = run(so.db, 'sale.order', so.id, 'Confirm');
  assert.equal(read(next, 'sale.order', so.id).order_line[0].procurement_route, 'mto_resupply');
  assert.deepEqual(newPickings(so.db, next), [
    ['WH/Stock', 'Inter-warehouse transit', read(next, 'sale.order', so.id).name, [[7, 3]]],
    ['Inter-warehouse transit', 'DEP/Stock', read(next, 'sale.order', so.id).name, [[7, 3]]],
    ['DEP/Stock', 'Customers', read(next, 'sale.order', so.id).name, [[7, 3]]],
  ]);
  // Without the make-to-order route the depot sells from its own stock.
  const stockOnly = write(db, 'product', 7, { route_ids: [route.id] });
  const so2 = create(stockOnly, 'sale.order', { partner_id: 1, warehouse_id: depot.id, order_line: [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }] });
  const next2 = run(so2.db, 'sale.order', so2.id, 'Confirm');
  assert.deepEqual(newPickings(so2.db, next2).map((p) => p.slice(0, 2)), [['DEP/Stock', 'Customers']]);
});

test('the Replenish window lists the routes the warehouse can use and starts from the reordering rule route', () => {
  const { db, route, depot } = setup();
  const product = read(db, 'product', 7);
  assert.ok(replenishRoutes(db, product, depot.id).some((r) => r.id === route.id));
  assert.equal(replenishRoutes(db, product, mainWh(db).id).some((r) => r.id === route.id), false);
  const button = models.product.form.buttons.find((b) => b.label === 'Replenish');
  const op = rule(db, { product_id: 9, route_id: companyRouteId(db, 'manufacture') });
  const spec = button.wizard(op.db, read(op.db, 'product', 9));
  assert.equal(spec.fields.find((f) => f.name === 'route_id').default, companyRouteId(db, 'manufacture'));
  // Moving to a warehouse the chosen route cannot serve picks that warehouse's default.
  const changed = spec.onchange({ quantity: 1, warehouse_id: depot.id, route_id: route.id }, 'warehouse_id', op.db);
  assert.equal(changed.route_id, undefined);
  const back = spec.onchange({ quantity: 1, warehouse_id: mainWh(db).id, route_id: route.id }, 'warehouse_id', op.db);
  assert.equal(back.route_id, companyRouteId(db, 'manufacture'));
});

/** A shelf below the main stock refilled by a make-to-order pull from the stock (Qodo #461: the rule found there buys or manufactures). */
function mtoShelf(base, wh) {
  const made = create(base, 'stock.location', { name: 'Shelf B', usage: 'internal', parent_id: wh.lot_stock_id, company_id: 1 });
  const custom = create(made.db, 'stock.route', { name: 'Shelf on order', product_selectable: true, company_id: 1, warehouse_ids: [] });
  const internal = search(custom.db, 'stock.picking.type').find((t) => t.code === 'internal' && t.warehouse_id === wh.id);
  const pull = create(custom.db, 'stock.rule', { name: 'Stock → Shelf B', route_id: custom.id, action: 'pull', location_src_id: wh.lot_stock_id, location_dest_id: made.id,
    picking_type_id: internal.id, procure_method: 'make_to_order', company_id: 1, warehouse_id: wh.id, location_dest_from_rule: true });
  return { db: pull.db, shelf: made.id, route: custom.id };
}

test('a make-to-order shelf pull fed by a buy or manufacture rule makes the order and the transfer into the shelf', () => {
  const { db: base, wh } = setup();
  const { db, shelf, route } = mtoShelf(base, wh);
  const stockOf9 = search(db, 'stock.quant').find((q) => q.product_id === 9 && q.location_id === wh.lot_stock_id);
  // Stock already in WH/Stock is not taken: the transfer waits for the order (Odoo's make-to-order move).
  const stocked = stockOf9 ? write(db, 'stock.quant', stockOf9.id, { quantity: 50 }) : create(db, 'stock.quant', { product_id: 9, location_id: wh.lot_stock_id, quantity: 50, company_id: 1 }).db;
  const op = rule(stocked, { product_id: 9, location_id: shelf, route_id: route });
  assert.equal(orderpointKind(op.db, read(op.db, OP, op.id)), 'buy');
  const next = orderOrderpoints(op.db, [op.id]);
  assert.deepEqual(newPickings(op.db, next), [['WH/Stock', 'Shelf B', 'OP/00001', [[9, 10]]]]);
  const transfer = search(next, 'stock.picking').at(-1);
  assert.equal(transfer.state, 'waiting');
  assert.ok((transfer.move_ids ?? []).every((m) => !(Number(m.quantity) > 0)), 'nothing reserved from the stock');
  const po = search(next, 'purchase.order').at(-1);
  assert.equal(count(next, 'purchase.order'), count(op.db, 'purchase.order') + 1);
  assert.deepEqual(po.order_line.map((l) => [l.product_id, l.qty, l.orderpoint_id, l.move_dest_picking_id]), [[9, 10, op.id, transfer.id]]);
  // The transfer counts the goods for the rule, the line does not count them again (Odoo _get_lines_domain).
  assert.equal(computeQtyToOrder(next, read(next, OP, op.id)), 0);
  assert.equal(orderOrderpoints(next, [op.id]), next, 'ordering again orders nothing');
  // The link stays on the order: a bill line drops it.
  assert.equal('move_dest_picking_id' in billLineOf(po.order_line[0]), false);

  // Product 2 has a bill of materials: the shelf transfer and a manufacturing order.
  const op2 = rule(db, { product_id: 2, location_id: shelf, route_id: route });
  assert.equal(orderpointKind(op2.db, read(op2.db, OP, op2.id)), 'manufacture');
  const made = orderOrderpoints(op2.db, [op2.id]);
  assert.deepEqual(newPickings(op2.db, made), [['WH/Stock', 'Shelf B', 'OP/00001', [[2, 10]]]]);
  assert.deepEqual([count(made, 'mrp.production') - count(op2.db, 'mrp.production'), count(made, 'purchase.order') - count(op2.db, 'purchase.order')], [1, 0]);
});

test('the Replenish window runs a make-to-order pull into the stock fed by a buy rule: the order and the transfer', () => {
  const { db: base, wh } = setup();
  const reserve = create(base, 'stock.location', { name: 'Reserve', usage: 'internal', parent_id: read(base, 'stock.location', wh.lot_stock_id).parent_id ?? null, company_id: 1 });
  const custom = create(reserve.db, 'stock.route', { name: 'Through reserve', product_selectable: true, company_id: 1, warehouse_ids: [] });
  const internal = search(custom.db, 'stock.picking.type').find((t) => t.code === 'internal' && t.warehouse_id === wh.id);
  let db = create(custom.db, 'stock.rule', { name: 'Reserve → Stock', route_id: custom.id, action: 'pull', location_src_id: reserve.id, location_dest_id: wh.lot_stock_id,
    picking_type_id: internal.id, procure_method: 'make_to_order', company_id: 1, warehouse_id: wh.id, location_dest_from_rule: true }).db;
  db = create(db, 'stock.rule', { name: 'Buy into Reserve', route_id: custom.id, action: 'buy', location_dest_id: reserve.id, picking_type_id: wh.in_type_id, company_id: 1, warehouse_id: wh.id }).db;
  const product = read(db, 'product', 9);
  const out = runReplenish(db, product, { quantity: 4, warehouse_id: wh.id, route_id: custom.id });
  assert.match(out.go, /^#\/purchase\/rfq\/\d+$/);
  assert.deepEqual(newPickings(db, out.db), [['Reserve', 'WH/Stock', 'Manual Replenishment', [[9, 4]]]]);
  const po = read(out.db, 'purchase.order', Number(out.go.split('/').at(-1)));
  assert.deepEqual(po.order_line.map((l) => [l.product_id, l.qty, l.move_dest_picking_id]), [[9, 4, search(out.db, 'stock.picking').at(-1).id]]);
});

test('a make-to-order resupply belongs to the sale: the delivery waits for it, cancelling the sale cancels it', () => {
  const { db, route, depot } = setup();
  const routed = write(db, 'product', 7, { route_ids: [companyRouteId(db, 'mto'), route.id] });
  const so = create(routed, 'sale.order', { partner_id: 1, warehouse_id: depot.id, order_line: [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }] });
  const confirmed = run(so.db, 'sale.order', so.id, 'Confirm');
  const chain = search(confirmed, 'stock.picking').filter((p) => p.sale_id === so.id).sort((a, b) => a.id - b.id);
  assert.equal(chain.length, 3, 'the resupply transfers and the delivery carry the sale');
  assert.deepEqual(chain.slice(0, 2).map((p) => p.move_ids.map((m) => [m.so_line, m.procurement_route])), [[[0, 'stock']], [[0, 'stock']]]);
  const delivery = chain[2];
  assert.equal(delivery.move_ids[0].procurement_route, 'mto_resupply');
  // Stock already in the depot is not taken for this sale before its resupply arrives.
  const depotStock = create(confirmed, 'stock.quant', { product_id: 7, location_id: depot.lot_stock_id, quantity: 10, company_id: 1 }).db;
  const withQty = write(depotStock, 'stock.picking', delivery.id, { move_ids: delivery.move_ids.map((m) => ({ ...m, quantity: 3 })) });
  assert.throws(() => run(withQty, 'stock.picking', delivery.id, 'Validate'), /replenishment must be received/);
  // The resupply steps are not held back; once they are done the delivery ships.
  let done = confirmed;
  for (const step of chain.slice(0, 2)) done = run(done, 'stock.picking', step.id, 'Validate');
  assert.ok(!read(done, 'sale.order', so.id).order_line[0].qty_delivered, 'the resupply steps deliver nothing to the customer');
  const ready = read(done, 'stock.picking', delivery.id);
  assert.equal(ready.state, 'ready', 'the arrival is reserved for the delivery');
  done = run(write(done, 'stock.picking', ready.id, { move_ids: ready.move_ids.map((m) => ({ ...m, quantity: 3 })) }), 'stock.picking', delivery.id, 'Validate');
  assert.equal(read(done, 'stock.picking', delivery.id).state, 'done');
  assert.equal(read(done, 'sale.order', so.id).order_line[0].qty_delivered, 3);
  // Cancelled before anything moved: every transfer of the chain is cancelled.
  const cancelled = run(confirmed, 'sale.order', so.id, 'Cancel');
  assert.deepEqual(search(cancelled, 'stock.picking').filter((p) => p.sale_id === so.id).map((p) => p.state), ['cancel', 'cancel', 'cancel']);
});

test('a returned resupply no longer covers the delivery; returning that return covers it again', () => {
  const { db, route, depot } = setup();
  const routed = write(db, 'product', 7, { route_ids: [companyRouteId(db, 'mto'), route.id] });
  const so = create(routed, 'sale.order', { partner_id: 1, warehouse_id: depot.id, order_line: [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }] });
  let next = run(so.db, 'sale.order', so.id, 'Confirm');
  const [ship, receive, delivery] = search(next, 'stock.picking').filter((p) => p.sale_id === so.id).sort((a, b) => a.id - b.id);
  for (const step of [ship, receive]) next = run(next, 'stock.picking', step.id, 'Validate');
  // The depot has other stock, so only the supply of this sale holds the delivery back.
  const other = create(next, 'stock.picking', { picking_type: 'incoming', partner_id: 2, company_id: 1, picking_type_id: depot.in_type_id, location_dest_id: depot.lot_stock_id, move_ids: [{ product_id: 7, qty: 10, quantity: 10 }], state: 'ready' });
  next = run(other.db, 'stock.picking', other.id, 'Validate');
  assert.equal(search(next, 'stock.quant').find((q) => q.product_id === 7 && q.location_id === depot.lot_stock_id).quantity, 13);
  const deliver = (d, qty) => run(write(d, 'stock.picking', delivery.id, { move_ids: read(d, 'stock.picking', delivery.id).move_ids.map((m) => ({ ...m, quantity: qty })) }), 'stock.picking', delivery.id, 'Validate');
  const giveBack = (d, id, qty) => {
    const back = returnPicking(d, read(d, 'stock.picking', id));
    const lines = read(back.db, 'stock.picking', back.id).move_ids.map((m) => ({ ...m, qty, quantity: qty }));
    return { db: run(write(back.db, 'stock.picking', back.id, { move_ids: lines }), 'stock.picking', back.id, 'Validate'), id: back.id };
  };
  const partly = giveBack(next, receive.id, 1);
  assert.equal(read(partly.db, 'stock.picking', partly.id).state, 'done');
  assert.throws(() => deliver(partly.db, 3), /replenishment must be received/);
  assert.equal(read(deliver(partly.db, 2), 'stock.picking', delivery.id).state, 'done', 'what stayed ships');
  const again = giveBack(partly.db, partly.id, 1);
  assert.equal(read(deliver(again.db, 3), 'stock.picking', delivery.id).state, 'done');
});

test('a transfer ordered through a make-to-order pull takes only what its order brings (scheduler, other arrivals, check availability)', () => {
  const { db: base, wh } = setup();
  const { db, shelf, route } = mtoShelf(base, wh);
  const receive = (d, product_id, qty) => {
    const other = create(d, 'stock.picking', { picking_type: 'incoming', partner_id: 2, company_id: 1, picking_type_id: wh.in_type_id, location_dest_id: wh.lot_stock_id, move_ids: [{ product_id, qty, quantity: qty }], state: 'ready' });
    return run(other.db, 'stock.picking', other.id, 'Validate');
  };
  const ordered = (product_id) => {
    const op = rule(db, { product_id, location_id: shelf, route_id: route });
    const next = receive(orderOrderpoints(op.db, [op.id]), product_id, 30);
    const transfer = search(next, 'stock.picking').find((p) => p.location_dest_id === shelf);
    return { next, id: transfer.id };
  };
  const stays = (d, id) => {
    assert.equal(pickingDisplayState(d, read(d, 'stock.picking', id)), 'waiting_another');
    assert.equal(read(reserveDueTransfers(d, '2099-01-01'), 'stock.picking', id).state, 'waiting', 'the scheduler leaves it');
    assert.equal(read(reservePicking(d, read(d, 'stock.picking', id)), 'stock.picking', id).state, 'waiting');
  };
  const bought = ordered(9);
  stays(bought.next, bought.id);
  const po = search(bought.next, 'purchase.order').at(-1);
  const confirmed = run(bought.next, 'purchase.order', po.id, 'Confirm Order');
  stays(confirmed, bought.id);
  const receipt = search(confirmed, 'stock.picking').find((p) => p.purchase_id === po.id);
  assert.equal(read(run(confirmed, 'stock.picking', receipt.id, 'Validate'), 'stock.picking', bought.id).state, 'ready', 'its receipt fills it');
  // Without its order the transfer waits for stock like any other.
  const dropped = write(confirmed, 'stock.picking', receipt.id, { state: 'cancel' });
  assert.equal(read(reserveDueTransfers(dropped, '2099-01-01'), 'stock.picking', bought.id).state, 'ready');

  const made = ordered(2);
  stays(made.next, made.id);
  const mo = search(made.next, 'mrp.production').at(-1);
  assert.equal(mo.move_dest_picking_id, made.id);
  assert.equal(read(reserveDueTransfers(write(made.next, 'mrp.production', mo.id, { state: 'cancel' }), '2099-01-01'), 'stock.picking', made.id).state, 'ready');
});
