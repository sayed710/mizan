import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { create, read, search, undeclaredFields, unlink, write } from './orm.js';
import { menusFor, models } from './models/index.js';
import { seed } from './seed.js';
import { migrate, MIGRATIONS } from './migrations.js';
import { applyDiff, diffDb } from './sync.js';
import { createCompany } from './models/company.js';
import { ensureWarehouseLocations, resupplyTransfer } from './models/warehouse.js';
import { routeAction, replenish } from './models/routes.js';
import { ensureWarehouseRoutes, getRule, globalRoute, routeRules } from './models/stock-rules.js';
import { companyRouteId } from './models/orderpoint-route.js';

const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const mainWh = (db) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => w.code === 'WH');
const locName = (db, id) => read(db, 'stock.location', id)?.name ?? null;
const typeName = (db, id) => read(db, 'stock.picking.type', id)?.name ?? null;
/** A route's active rules as [action, source, destination, operation type, supply method]. */
const shape = (db, routeId) => routeRules(db, routeId).map((r) => [r.action, locName(db, r.location_src_id), locName(db, r.location_dest_id), typeName(db, r.picking_type_id), r.procure_method]);
/** The same, in step order: by operation type sequence (a reactivated rule keeps its older id, so ids do not give it). */
const steps = (db, routeId) => routeRules(db, routeId)
  .sort((a, b) => Number(read(db, 'stock.picking.type', a.picking_type_id)?.sequence ?? 0) - Number(read(db, 'stock.picking.type', b.picking_type_id)?.sequence ?? 0))
  .map((r) => [r.action, locName(db, r.location_src_id), locName(db, r.location_dest_id), typeName(db, r.picking_type_id), r.procure_method]);

test('a warehouse generates its receipt and delivery routes and rules for each step setting, as Odoo does', () => {
  let db = seed();
  let wh = mainWh(db);
  const reception = () => read(db, 'stock.route', mainWh(db).reception_route_id);
  const delivery = () => read(db, 'stock.route', mainWh(db).delivery_route_id);
  assert.equal(reception().name, 'Main Warehouse: Receive in 1 step (stock)');
  assert.equal(reception().sequence, 9);
  assert.deepEqual([reception().warehouse_selectable, reception().product_categ_selectable, reception().product_selectable], [true, true, false]);
  // purchase_stock: a one-step receipt starts from the Buy rule, so its route holds no rule of its own.
  assert.deepEqual(shape(db, reception().id), []);
  assert.equal(delivery().name, 'Main Warehouse: Deliver in 1 step (ship)');
  assert.equal(delivery().sequence, 60);
  assert.deepEqual(shape(db, delivery().id), [['pull', 'WH/Stock', 'Customers', 'Delivery Orders', 'make_to_stock']]);
  assert.equal(routeRules(db, delivery().id)[0].name, 'WH: Stock → Customers');
  assert.equal(routeRules(db, delivery().id)[0].propagate_carrier, true);

  db = write(db, 'stock.warehouse', wh.id, { reception_steps: 'two_steps', delivery_steps: 'pick_ship' });
  assert.equal(reception().name, 'Main Warehouse: Receive in 2 steps (input + stock)');
  assert.deepEqual(shape(db, reception().id), [['push', 'WH/Input', 'WH/Stock', 'Storage', 'make_to_order']]);
  assert.deepEqual(shape(db, delivery().id), [
    ['pull', 'WH/Stock', 'Customers', 'Pick', 'make_to_stock'],
    ['push', 'WH/Output', 'Customers', 'Delivery Orders', 'make_to_order'],
  ]);
  // The last rule of a chain with cancel propagation stops it (Odoo _get_rule_values).
  assert.equal(routeRules(db, reception().id).at(-1).propagate_cancel, false);

  db = write(db, 'stock.warehouse', wh.id, { reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  assert.deepEqual(steps(db, reception().id), [
    ['push', 'WH/Input', 'WH/Quality Control', 'Quality Control', 'make_to_order'],
    ['push', 'WH/Quality Control', 'WH/Stock', 'Storage', 'make_to_order'],
  ]);
  assert.deepEqual(routeRules(db, reception().id).map((r) => [locName(db, r.location_src_id), r.propagate_cancel]).sort(), [['WH/Input', true], ['WH/Quality Control', false]]);
  assert.deepEqual(steps(db, delivery().id), [
    ['pull', 'WH/Stock', 'Customers', 'Pick', 'make_to_stock'],
    ['push', 'WH/Packing Zone', 'WH/Output', 'Pack', 'make_to_order'],
    ['push', 'WH/Output', 'Customers', 'Delivery Orders', 'make_to_order'],
  ]);
  // The steps no longer used (Stock → Customers by Delivery Orders, Input → Stock) are archived, not deleted.
  const archived = [delivery().id, reception().id].flatMap((id) => routeRules(db, id, { includeArchived: true }).filter((r) => r.active === false))
    .map((r) => [locName(db, r.location_src_id), locName(db, r.location_dest_id), typeName(db, r.picking_type_id)]);
  assert.deepEqual(archived.sort(), [['WH/Input', 'WH/Stock', 'Storage'], ['WH/Stock', 'Customers', 'Delivery Orders']]);

  // Going back reactivates the same rules instead of adding new ones (Odoo _find_existing_rule_or_create).
  const count = search(db, 'stock.rule', { includeArchived: true }).length;
  db = write(db, 'stock.warehouse', wh.id, { reception_steps: 'one_step', delivery_steps: 'ship_only' });
  assert.equal(search(db, 'stock.rule', { includeArchived: true }).length, count);
  assert.deepEqual(shape(db, delivery().id), [['pull', 'WH/Stock', 'Customers', 'Delivery Orders', 'make_to_stock']]);
  assert.deepEqual(shape(db, reception().id), []);
  wh = mainWh(db);
  assert.deepEqual(wh.route_ids.sort(), [wh.reception_route_id, wh.delivery_route_id, globalRoute(db, 1, 'buy').id, globalRoute(db, 1, 'manufacture').id].sort());
  // Generating again changes nothing.
  assert.equal(ensureWarehouseRoutes(db, wh.id), db);
});

test('the MTO, Buy and Manufacture rules follow the warehouse steps and its resupply options', () => {
  let db = seed();
  const wh = () => mainWh(db);
  const rule = (field) => read(db, 'stock.rule', wh()[field]);
  // Archived until used, as in Odoo: the seeded products that buy or manufacture on order use it.
  assert.equal(globalRoute(db, 1, 'mto').active, true, 'restored for the products that use it');
  assert.deepEqual([rule('mto_pull_id').action, rule('mto_pull_id').procure_method, locName(db, rule('mto_pull_id').location_src_id), locName(db, rule('mto_pull_id').location_dest_id), typeName(db, rule('mto_pull_id').picking_type_id)],
    ['pull', 'make_to_order', 'WH/Stock', 'Customers', 'Delivery Orders']);
  assert.deepEqual([rule('buy_pull_id').action, rule('buy_pull_id').name, locName(db, rule('buy_pull_id').location_dest_id), typeName(db, rule('buy_pull_id').picking_type_id), rule('buy_pull_id').propagate_cancel],
    ['buy', 'WH: Stock (Buy)', 'WH/Stock', 'Receipts', false]);
  assert.deepEqual([rule('manufacture_pull_id').action, rule('manufacture_pull_id').name, rule('manufacture_pull_id').route_id], ['manufacture', 'WH: Stock (Production)', globalRoute(db, 1, 'manufacture').id]);

  db = write(db, 'stock.warehouse', wh().id, { delivery_steps: 'pick_ship', reception_steps: 'two_steps' });
  assert.equal(typeName(db, rule('mto_pull_id').picking_type_id), 'Pick');
  assert.equal(rule('buy_pull_id').propagate_cancel, true);

  // Buy to Resupply off: the Buy route leaves the warehouse and its rule is archived; the route form does the same back.
  db = write(db, 'stock.warehouse', wh().id, { buy_to_resupply: false });
  assert.equal(rule('buy_pull_id').active, false);
  assert.equal(globalRoute(db, 1, 'buy').warehouse_ids.includes(wh().id), false);
  db = write(db, 'stock.route', globalRoute(db, 1, 'buy').id, { warehouse_ids: [wh().id] });
  assert.equal(wh().buy_to_resupply, true);
  assert.equal(rule('buy_pull_id').active, true);
  db = write(db, 'stock.route', globalRoute(db, 1, 'manufacture').id, { warehouse_ids: [] });
  assert.equal(wh().manufacture_to_resupply, false);
  assert.equal(rule('manufacture_pull_id').active, false);

  // The company's Dropship route buys from vendors straight to customers; its operation type joins once it exists.
  const drop = globalRoute(db, 1, 'dropship');
  assert.deepEqual(shape(db, drop.id).map((r) => r.slice(0, 3)), [['buy', 'Vendors', 'Customers']]);
  assert.deepEqual([drop.sale_selectable, drop.product_selectable, drop.product_categ_selectable], [true, true, true]);
});

test('archiving a warehouse archives its routes and rules, and unarchiving brings them back', () => {
  let db = seed();
  let { db: next, id } = create(db, 'stock.warehouse', { name: 'Second', code: 'SEC', company_id: 1 });
  db = ensureWarehouseLocations(next, id);
  const sec = () => read(db, 'stock.warehouse', id);
  assert.ok(sec().reception_route_id && sec().delivery_route_id && sec().buy_pull_id);
  assert.equal(read(db, 'stock.route', sec().delivery_route_id).name, 'Second: Deliver in 1 step (ship)');
  db = write(db, 'stock.warehouse', id, { active: false });
  assert.equal(read(db, 'stock.route', sec().delivery_route_id).active, false);
  assert.ok(search(db, 'stock.rule', { includeArchived: true }).filter((r) => r.warehouse_id === id).every((r) => r.active === false));
  assert.equal(globalRoute(db, 1, 'buy').active, true, 'a route shared with other warehouses stays');
  db = write(db, 'stock.warehouse', id, { active: true });
  assert.equal(read(db, 'stock.route', sec().delivery_route_id).active, true);
  assert.equal(read(db, 'stock.rule', sec().buy_pull_id).active, true);
  assert.deepEqual(shape(db, sec().delivery_route_id), [['pull', 'SEC/Stock', 'Customers', 'Delivery Orders', 'make_to_stock']]);
  // A warehouse route can only be archived, and deleting a route deletes its rules.
  assert.throws(() => unlink(db, 'stock.route', [sec().delivery_route_id]), /archive it instead/);
  let custom;
  ({ db, id: custom } = create(db, 'stock.route', { name: 'Custom', company_id: 1 }));
  ({ db } = create(db, 'stock.rule', { name: 'Custom pull', route_id: custom, action: 'pull', location_src_id: sec().lot_stock_id, location_dest_id: mainWh(db).lot_stock_id, picking_type_id: sec().int_type_id }));
  db = unlink(db, 'stock.route', [custom]);
  assert.equal(search(db, 'stock.rule', { includeArchived: true }).some((r) => r.route_id === custom), false);
});

test('a resupply route gets Odoo transit rules, which follow the supplier steps and the route archive', () => {
  let db = seed();
  let s;
  ({ db, id: s } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 }));
  db = ensureWarehouseLocations(db, s);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [s] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === mainWh(db).id && r.supplier_wh_id === s);
  assert.deepEqual(shape(db, route.id), [
    ['pull', 'DEP/Stock', 'Inter-warehouse transit', 'Delivery Orders', 'make_to_stock'],
    ['pull_push', 'Inter-warehouse transit', 'WH/Stock', 'Receipts', 'make_to_order'],
    ['push', 'Inter-warehouse transit', 'DEP/Stock', 'Receipts', 'make_to_stock'],
  ]);
  assert.ok(search(db, 'stock.rule').some((r) => r.route_id === globalRoute(db, 1, 'mto').id && r.warehouse_id === s && locName(db, r.location_dest_id) === 'Inter-warehouse transit'),
    'the supplier gets its MTO rule towards transit');
  db = write(db, 'stock.warehouse', s, { delivery_steps: 'pick_ship' });
  assert.equal(shape(db, route.id).find((r) => r[0] === 'pull')[3], 'Pick');
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [] });
  assert.equal(routeRules(db, route.id).length, 0);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [s] });
  assert.equal(routeRules(db, route.id).length, 3);
});

test('rule guards, onchanges, menus and forms follow Odoo', () => {
  let db = seed();
  const wh = mainWh(db);
  const route = wh.delivery_route_id;
  const base = { name: 'Manual', route_id: route, action: 'pull', location_src_id: wh.lot_stock_id, location_dest_id: wh.wh_output_stock_loc_id, picking_type_id: wh.int_type_id };
  assert.throws(() => create(db, 'stock.rule', { ...base, location_src_id: null }), /Source Location is required/);
  assert.throws(() => create(db, 'stock.rule', { ...base, picking_type_id: null }), /Operation Type is required/);
  assert.throws(() => create(db, 'stock.rule', { ...base, route_id: 999 }), /existing route/);
  assert.throws(() => create(db, 'stock.rule', { ...base, delay: 1.5 }), /whole number/);
  assert.throws(() => create(db, 'stock.rule', { ...base, action: 'teleport' }), /valid rule action/);
  const created = create(db, 'stock.rule', { ...base, delay: 2 });
  db = created.db;
  assert.deepEqual(undeclaredFields('stock.rule', read(db, 'stock.rule', created.id)), []);
  assert.equal(read(db, 'stock.rule', created.id).route_sequence, 60);
  assert.match(read(db, 'stock.rule', created.id).rule_message, /When products are needed in WH\/Output/);
  // A buy rule needs no source; the operation type fills the locations; the route sets the company.
  assert.deepEqual(models['stock.rule'].onchange({ action: 'buy', location_src_id: 3 }, 'action', db), { location_src_id: null });
  const type = read(db, 'stock.picking.type', wh.pick_type_id);
  assert.deepEqual(models['stock.rule'].onchange({ picking_type_id: type.id }, 'picking_type_id', db), { location_src_id: type.default_location_src_id, location_dest_id: type.default_location_dest_id });
  // A rule belongs to its route's company, and may only use that company's records.
  const co2 = createCompany(db, { name: 'Other Co' });
  db = co2.db;
  assert.throws(() => create(db, 'stock.rule', { ...base, company_id: co2.id }), /company of its route/);
  let foreign;
  ({ db, id: foreign } = create(db, 'stock.route', { name: 'Foreign', company_id: co2.id }));
  assert.throws(() => create(db, 'stock.rule', { ...base, route_id: foreign, company_id: co2.id }), /rule company/);
  assert.throws(() => write(db, 'stock.route', foreign, { warehouse_selectable: true, warehouse_ids: [wh.id] }), /route company/);
  assert.throws(() => write(db, 'stock.route', globalRoute(db, 1, 'buy').id, { global_route: null }), /cannot change its kind/);
  assert.throws(() => write(db, 'stock.warehouse', wh.id, { buy_pull_id: created.id }), /belonging to this warehouse/);
  // Unticking "Applicable on Warehouse" clears the warehouses (Odoo route write).
  assert.deepEqual(models['stock.route'].onchange({ warehouse_selectable: false, warehouse_ids: [1] }, 'warehouse_selectable', db), { warehouse_ids: [] });

  const config = menusFor('inventory').find((m) => m.label === 'Configuration').children;
  assert.deepEqual(config.filter((m) => ['routes', 'rules'].includes(m.key)).map((m) => [m.model, m.feature]), [['stock.route', 'group_stock_adv_location'], ['stock.rule', 'group_stock_adv_location']]);
  const fields = (form) => [...(form.groups ?? []).flat(), ...(form.tabs ?? []).flatMap((tab) => tab.fields)];
  for (const model of ['stock.rule', 'stock.route', 'stock.warehouse']) {
    for (const f of fields(models[model].form)) assert.ok(models[model].fields[f], `${model}.${f}`);
  }
  assert.ok(fields(models['stock.route'].form).includes('rule_ids'));
  assert.ok(fields(models['stock.warehouse'].form).includes('buy_to_resupply'));
  for (const r of search(db, 'stock.route', { includeArchived: true })) assert.deepEqual(undeclaredFields('stock.route', db.records['stock.route'].find((x) => x.id === r.id)), []);
  for (const w of db.records['stock.warehouse']) assert.deepEqual(undeclaredFields('stock.warehouse', w), []);
});

test('a route without supply rules supplies as its stock rules say, and the generated routes keep stock flows', () => {
  let db = seed();
  const lamp = { ...read(db, 'product', 4), route_ids: [] };
  const desk = { ...read(db, 'product', 2), route_ids: [] };
  const wh = mainWh(db);
  const drop = globalRoute(db, 1, 'dropship').id;
  const mto = globalRoute(db, 1, 'mto').id;
  assert.equal(routeAction(db, { ...lamp, route_ids: [drop] }), 'dropship');
  // Odoo: Buy or Manufacture alone replenish the stock; without Replenish on Order the sale is delivered from stock.
  assert.equal(routeAction(db, { ...lamp, route_ids: [globalRoute(db, 1, 'buy').id] }), 'stock');
  assert.equal(routeAction(db, { ...desk, route_ids: [globalRoute(db, 1, 'manufacture').id] }), 'stock');
  assert.equal(routeAction(db, { ...lamp, route_ids: [mto, globalRoute(db, 1, 'buy').id] }), 'mto_buy');
  assert.equal(routeAction(db, { ...desk, route_ids: [mto, globalRoute(db, 1, 'manufacture').id] }), 'mto_make');
  assert.equal(routeAction(db, { ...lamp, route_ids: [wh.delivery_route_id] }), 'stock');
  // MTO alone is served as Odoo's warehouse routes would: Manufacture (sequence 5) with a BoM, else Buy with a vendor.
  assert.equal(routeAction(db, { ...desk, route_ids: [mto] }), 'mto_make');
  assert.equal(routeAction(db, { ...lamp, route_ids: [mto] }), 'mto_buy');
  assert.throws(() => routeAction(db, { ...read(db, 'product', 1), vendor_id: null, route_ids: [mto] }), /no applicable rule/);
  // An archived Replenish on Order route is not searched (Odoo): the line is delivered from stock.
  assert.equal(routeAction(write(db, 'stock.route', mto, { active: false }), { ...lamp, route_ids: [mto] }), 'stock');
  // A route with neither supply rules nor stock rules gives no rule: the search goes on to the warehouse routes.
  let empty;
  ({ db, id: empty } = create(db, 'stock.route', { name: 'Empty' }));
  assert.equal(routeAction(db, { ...lamp, route_ids: [empty] }), 'stock');
  assert.equal(routeAction(db, lamp, { route_id: empty }), 'stock');
  // Routes created with supply lines (the old rule_ids) keep them.
  let legacy;
  ({ db, id: legacy } = create(db, 'stock.route', { name: 'Legacy buy', rule_ids: [{ sequence: 10, action: 'mto_buy' }] }));
  assert.deepEqual(read(db, 'stock.route', legacy).supply_rule_ids.map((l) => l.action), ['mto_buy']);
  assert.deepEqual(read(db, 'stock.route', legacy).rule_ids, []);
  assert.equal(routeAction(db, { ...lamp, route_ids: [legacy] }), 'mto_buy');
  // A sale line on the Dropship route creates the vendor-to-customer purchase.
  let sale;
  ({ db, id: sale } = create(db, 'sale.order', { partner_id: 6, order_line: [{ product_id: 4, qty: 2, price_unit: 35, tax: 0, route_id: drop }] }));
  db = run(db, 'sale.order', sale, 'Confirm');
  assert.equal(search(db, 'purchase.order').find((p) => p.sale_id === sale).dropship_partner_id, 6);
});

/** Documents a flow produced, without ids, names or dates that differ between two databases. */
function documents(db, since) {
  const pickings = search(db, 'stock.picking').filter((p) => p.id > since.picking).map((p) => [p.picking_type, locName(db, p.location_id), locName(db, p.location_dest_id), typeName(db, p.picking_type_id), p.state, (p.move_ids ?? []).map((m) => [m.product_id, Number(m.qty), m.procurement_route ?? null])]);
  const purchases = search(db, 'purchase.order').filter((p) => p.id > since.purchase).map((p) => [p.partner_id, p.dropship_partner_id ?? null, p.state, (p.order_line ?? []).map((l) => [l.product_id, Number(l.qty)])]);
  const productions = search(db, 'mrp.production').filter((m) => m.id > since.production).map((m) => [m.product_id, m.product_qty, m.state]);
  return { pickings, purchases, productions };
}
const mark = (db) => ({ picking: Math.max(0, ...search(db, 'stock.picking').map((p) => p.id)), purchase: Math.max(0, ...search(db, 'purchase.order').map((p) => p.id)), production: Math.max(0, ...search(db, 'mrp.production').map((p) => p.id)) });

/** The database as an older Mizan stored it: no stock.rule, no generated routes, route supply lines under rule_ids. */
function legacyDatabase() {
  let db = seed();
  db = write(db, 'stock.warehouse', mainWh(db).id, { reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  let depot;
  ({ db, id: depot } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 }));
  db = ensureWarehouseLocations(db, depot);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [depot] });
  const generated = new Set(search(db, 'stock.route', { includeArchived: true }).filter((r) => !r.supplied_wh_id).map((r) => r.id));
  const strip = ['reception_route_id', 'delivery_route_id', 'mto_pull_id', 'buy_pull_id', 'manufacture_pull_id', 'buy_to_resupply', 'manufacture_to_resupply'];
  const routeKeys = ['sequence', 'product_selectable', 'product_categ_selectable', 'warehouse_selectable', 'warehouse_ids', 'sale_selectable', 'global_route'];
  const legacyRoutes = db.records['stock.route'].filter((r) => !generated.has(r.id)).map((r) => {
    const { supply_rule_ids: lines, ...rest } = r;
    return { ...Object.fromEntries(Object.entries(rest).filter(([k]) => !routeKeys.includes(k))), rule_ids: lines };
  });
  return {
    ...db,
    schema_version: 115,
    records: {
      ...db.records,
      'stock.rule': [],
      'stock.route': [...legacyRoutes, { id: 50, name: 'Old category buy', active: true, company_id: 1, rule_ids: [{ sequence: 10, action: 'mto_buy', product_id: 1 }, { sequence: 20, action: 'stock' }] }],
      'stock.warehouse': db.records['stock.warehouse'].map((w) => Object.fromEntries(Object.entries(w).filter(([k]) => !strip.includes(k)))),
      'product.category': db.records['product.category'].map((c, i) => (i === 0 ? { ...c, route_id: 50 } : c)),
      product: db.records.product.map((p) => (p.id === 1 ? { ...p, vendor_id: 2 } : p)),
    },
    seq: { ...db.seq, 'stock.route': Math.max(50, db.seq['stock.route'] ?? 0), 'stock.rule': 0 },
  };
}

test('migration 116 generates rules for existing warehouses and keeps old route supply lines', () => {
  const legacy = legacyDatabase();
  const db = migrate(legacy);
  assert.equal(db.schema_version, 120);
  const wh = mainWh(db);
  assert.equal(read(db, 'stock.route', wh.reception_route_id).name, 'Main Warehouse: Receive in 3 steps (input + quality + stock)');
  assert.equal(shape(db, wh.delivery_route_id).length, 3);
  assert.equal(wh.buy_to_resupply, true);
  // Every warehouse keeps buying and manufacturing, and gets exactly its own two routes (linking one warehouse to the
  // Buy route while the next is not linked yet must not turn the next one's option off).
  const warehouses = search(db, 'stock.warehouse');
  assert.deepEqual(warehouses.map((w) => [w.code, w.buy_to_resupply, w.manufacture_to_resupply]), warehouses.map((w) => [w.code, true, true]));
  assert.equal(search(db, 'stock.route', { includeArchived: true }).filter((r) => r.name.includes(': Receive in') || r.name.includes(': Deliver in')).length, warehouses.length * 2);
  assert.ok(read(db, 'stock.rule', wh.buy_pull_id) && read(db, 'stock.rule', wh.mto_pull_id) && read(db, 'stock.rule', wh.manufacture_pull_id));
  const old = read(db, 'stock.route', 50);
  assert.deepEqual(old.supply_rule_ids.map((l) => l.action), ['mto_buy', 'stock']);
  assert.equal('rule_ids' in db.records['stock.route'].find((r) => r.id === 50), false);
  assert.deepEqual([old.product_selectable, old.product_categ_selectable, old.sale_selectable], [true, true, true]);
  const resupply = search(db, 'stock.route').find((r) => r.supplied_wh_id === wh.id);
  assert.equal(shape(db, resupply.id).length, 3);
  assert.deepEqual(resupply.supply_rule_ids.map((l) => l.action), ['stock']);
  for (const model of ['stock.route', 'stock.rule', 'stock.warehouse']) {
    for (const r of db.records[model]) assert.deepEqual(undeclaredFields(model, r), [], `${model} ${r.id}`);
  }
  // Running the step again adds nothing.
  const again = MIGRATIONS.find((m) => m.version === 116).up(db);
  assert.equal(again.records['stock.rule'].length, db.records['stock.rule'].length);
  assert.equal(again.records['stock.route'].length, db.records['stock.route'].length);
});

/** The migrated database without any stock.rule or generated route: how procurement ran before rules existed. */
function withoutRules(db) {
  const generated = new Set(db.records['stock.route'].filter((r) => r.global_route || db.records['stock.warehouse'].some((w) => w.reception_route_id === r.id || w.delivery_route_id === r.id)).map((r) => r.id));
  const links = ['reception_route_id', 'delivery_route_id', 'mto_pull_id', 'buy_pull_id', 'manufacture_pull_id'];
  return { ...db, records: { ...db.records, 'stock.rule': [], 'stock.route': db.records['stock.route'].filter((r) => !generated.has(r.id)),
    'stock.warehouse': db.records['stock.warehouse'].map((w) => Object.fromEntries(Object.entries(w).filter(([k]) => !links.includes(k)))) } };
}

test('every existing flow produces the same documents with the generated rules as without them, push steps once the step before is done', () => {
  const migrated = migrate(legacyDatabase());
  const legacy = withoutRules(migrated);
  const flows = {
    // A 3-step delivery of stock, buy on order (product 4), manufacture on order (product 2), category route (product 1).
    sale: (db) => {
      const { db: next, id } = create(db, 'sale.order', { partner_id: 1, order_line: [
        { product_id: 1, qty: 2, price_unit: 10, tax: 0 }, { product_id: 4, qty: 3, price_unit: 35, tax: 0 }, { product_id: 2, qty: 1, price_unit: 540, tax: 0 }, { product_id: 7, qty: 1, price_unit: 5, tax: 0 },
      ] });
      return run(next, 'sale.order', id, 'Confirm');
    },
    // A 3-step receipt.
    purchase: (db) => {
      const { db: next, id } = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: 7, qty: 4, price_unit: 10, tax: 0 }] });
      return run(next, 'purchase.order', id, 'Confirm Order');
    },
    dropship: (db) => {
      const next = write(db, 'product', 3, { route: 'dropship', vendor_id: 7 });
      const { db: withSale, id } = create(next, 'sale.order', { partner_id: 6, order_line: [{ product_id: 3, qty: 2, price_unit: 1250, tax: 0 }] });
      return run(withSale, 'sale.order', id, 'Confirm');
    },
    resupply: (db) => resupplyTransfer(db, search(db, 'stock.warehouse').find((w) => w.code === 'DEP').id, mainWh(db).id, [{ product_id: 7, qty: 2 }]),
    reordering: (db) => {
      const { db: next } = create(db, 'stock.warehouse.orderpoint', { product_id: 8, warehouse_id: mainWh(db).id, location_id: mainWh(db).lot_stock_id, product_min_qty: 500, product_max_qty: 600, trigger: 'auto', route_id: companyRouteId(db, 'buy') });
      return replenish(write(next, 'product', 8, { vendor_id: 2 }));
    },
  };
  // The steps push rules add (from Input, Quality Control, Packing Zone, Output) come once the step before is done
  // (Odoo _action_done → _push_apply), where the legacy planner made them up front, waiting.
  const pushed = new Set(migrated.records['stock.rule'].filter((r) => r.action === 'push').map((r) => `${locName(migrated, r.location_src_id)}>${locName(migrated, r.location_dest_id)}`));
  for (const [name, flow] of Object.entries(flows)) {
    const legacyDocs = documents(flow(legacy), mark(legacy));
    const before = { ...legacyDocs, pickings: legacyDocs.pickings.filter((p) => !pushed.has(`${p[1]}>${p[2]}`)) };
    const after = documents(flow(migrated), mark(migrated));
    assert.deepEqual(after, before, name);
    assert.ok(before.pickings.length + before.purchases.length + before.productions.length > 0, `${name} produced documents`);
  }
});

test('sync replays generated routes and rules, generates them for a client that sent none, and refuses forged rules', () => {
  const base = seed();
  const company = createCompany(base, { name: 'Replay Co' });
  let client = company.db;
  let id;
  ({ db: client, id } = create(client, 'stock.warehouse', { name: 'Replay', code: 'RPL', company_id: company.id }));
  client = ensureWarehouseLocations(client, id);
  client = write(client, 'stock.warehouse', id, { delivery_steps: 'pick_ship' });
  const server = applyDiff(company.db, diffDb(company.db, client));
  const serverWh = read(server, 'stock.warehouse', id);
  assert.deepEqual(shape(server, serverWh.delivery_route_id), shape(client, read(client, 'stock.warehouse', id).delivery_route_id));
  assert.equal(server.records['stock.rule'].length, client.records['stock.rule'].length);

  // A client that sends the warehouse change without the rules: the server brings them in step itself.
  const stale = { ...server, records: { ...server.records, 'stock.warehouse': server.records['stock.warehouse'].map((w) => (w.id === id ? { ...w, delivery_steps: 'pick_pack_ship' } : w)) } };
  const synced = applyDiff(server, diffDb(server, stale));
  assert.deepEqual(steps(synced, serverWh.delivery_route_id).map((r) => r[3]), ['Pick', 'Pack', 'Delivery Orders']);

  // A forged rule in another company's route, or pointing at a missing route, is refused.
  const route = serverWh.delivery_route_id;
  const forged = (rule) => ({ ...synced, records: { ...synced.records, 'stock.rule': [...synced.records['stock.rule'], rule] } });
  const good = synced.records['stock.rule'].find((r) => r.route_id === route);
  assert.throws(() => applyDiff(synced, diffDb(synced, forged({ ...good, id: 900, company_id: 1 }))), /company of its route|rule company/);
  assert.throws(() => applyDiff(synced, diffDb(synced, forged({ ...good, id: 901, route_id: 9999 }))), /existing route/);
});

test('rule search follows Odoo _get_rule: explicit, package, product and category, then warehouse routes, up the locations', () => {
  let db = seed();
  const wh = mainWh(db);
  const customers = read(db, 'stock.rule', wh.mto_pull_id).location_dest_id;
  const ruleName = (rule) => rule?.name ?? null;
  // No product route: the warehouse's delivery route meets a need at Customers, its Buy rule a need in stock (a vendor,
  // no BoM), and Manufacture (sequence 5) comes before Buy (10) for a product with a bill of materials.
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id })), 'WH: Stock → Customers');
  assert.equal(getRule(db, 4, wh.lot_stock_id).action, 'buy');
  db = write(db, 'product', 2, { vendor_id: 2 });
  assert.equal(getRule(db, 2, wh.lot_stock_id).action, 'manufacture');
  assert.equal(getRule(db, 1, wh.lot_stock_id), null, 'neither a vendor nor a bill of materials');
  // A need in a sublocation is met by the rules into its parent.
  let shelf;
  ({ db, id: shelf } = create(db, 'stock.location', { name: 'WH/Stock/Shelf 1', parent_id: wh.lot_stock_id, usage: 'internal', company_id: 1 }));
  assert.equal(getRule(db, 4, shelf).action, 'buy');

  // A custom user route on the product beats the warehouse route; a category route (inherited) applies without one.
  const userRoute = (name, sequence = 0) => {
    const res = create(db, 'stock.route', { name, sequence, company_id: 1 });
    db = create(res.db, 'stock.rule', { name, route_id: res.id, action: 'pull', location_src_id: wh.wh_output_stock_loc_id, location_dest_id: customers, picking_type_id: wh.out_type_id }).db;
    return res.id;
  };
  const productRoute = userRoute('Product route');
  const categoryRoute = userRoute('Category route');
  let parent, child;
  ({ db, id: parent } = create(db, 'product.category', { name: 'Routed parent', route_id: categoryRoute }));
  ({ db, id: child } = create(db, 'product.category', { name: 'Routed child', parent_id: parent }));
  db = write(db, 'product', 1, { categ_id: child });
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id })), 'Category route');
  db = write(db, 'product', 1, { route_id: productRoute });
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id })), 'Product route', 'the product\'s own route goes first');
  // The package's route comes before the product's; the explicit route (a sale line's) before everything.
  const packageRoute = userRoute('Package route');
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id, package_route_ids: [packageRoute] })), 'Package route');
  const dropship = globalRoute(db, 1, 'dropship').id;
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id, package_route_ids: [packageRoute], route_ids: [dropship] })), 'Vendors → Customers');
  // Archived routes, and routes of another company, are skipped.
  db = write(db, 'stock.route', productRoute, { active: false });
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id })), 'Category route');
  // Inside a route, the warehouse's own rule beats a rule for any warehouse, whatever their sequence.
  ({ db } = create(db, 'stock.rule', { name: 'Any warehouse', route_id: categoryRoute, sequence: 1, action: 'pull', location_src_id: wh.lot_stock_id, location_dest_id: customers, picking_type_id: wh.out_type_id }));
  const own = search(db, 'stock.rule').find((r) => r.name === 'Category route');
  db = write(db, 'stock.rule', own.id, { warehouse_id: wh.id, sequence: 30 });
  assert.equal(ruleName(getRule(db, 1, customers, { warehouse_id: wh.id })), 'Category route');
  assert.equal(ruleName(getRule(db, 1, customers)), 'Any warehouse', 'without a warehouse the sequence decides');
  // Push rules never meet a need.
  db = write(db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' });
  db = write(db, 'product', 3, { categ_id: null, route_id: null });
  assert.equal(getRule(db, 3, customers, { warehouse_id: wh.id }).action, 'pull');
});

test('a warehouse links only the routes generated for it, by the ORM and through sync (Qodo #458)', () => {
  let db = seed();
  let depot;
  ({ db, id: depot } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 }));
  db = ensureWarehouseLocations(db, depot);
  const main = mainWh(db);
  const other = read(db, 'stock.warehouse', depot);
  assert.ok(other.reception_route_id && other.delivery_route_id);
  // Another warehouse's route, a route of its own moved to the other link, a global or custom route: all refused.
  assert.throws(() => write(db, 'stock.warehouse', depot, { reception_route_id: main.reception_route_id }), /cannot be changed|generated for this warehouse/);
  assert.throws(() => write(db, 'stock.warehouse', depot, { reception_route_id: other.delivery_route_id }), /cannot be changed|generated for this warehouse/);
  let custom;
  ({ db, id: custom } = create(db, 'stock.route', { name: 'Custom', warehouse_selectable: true, warehouse_ids: [depot] }));
  assert.throws(() => write(db, 'stock.warehouse', depot, { delivery_route_id: custom }), /cannot be changed/);
  // The links are not moved through sync either, and the other warehouse's route keeps its name and rules.
  const before = shape(db, main.reception_route_id);
  const forged = { ...db, records: { ...db.records, 'stock.warehouse': db.records['stock.warehouse'].map((w) => (w.id === depot ? { ...w, reception_route_id: main.reception_route_id, reception_steps: 'two_steps' } : w)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged)), /cannot be changed|generated for this warehouse/);
  assert.equal(read(db, 'stock.route', main.reception_route_id).name, 'Main Warehouse: Receive in 1 step (stock)');
  assert.deepEqual(shape(db, main.reception_route_id), before);
  // The warehouse's own generation still links its routes: a new warehouse gets its own, and regenerating changes nothing.
  assert.equal(ensureWarehouseRoutes(db, depot), db);
  assert.equal(new Set(search(db, 'stock.warehouse').flatMap((w) => [w.reception_route_id, w.delivery_route_id])).size, 4);
});

test('a product with only vendor lines is bought on order through the MTO route (Qodo #458)', () => {
  let db = seed();
  const mto = globalRoute(db, 1, 'mto').id;
  db = write(db, 'stock.route', mto, { active: true });
  let product;
  ({ db, id: product } = create(db, 'product', { name: 'Vendor-line part', type: 'goods', is_storable: true, list_price: 20, cost: 8 }));
  assert.equal(read(db, 'product', product).vendor_id ?? null, null);
  assert.throws(() => routeAction(db, { ...read(db, 'product', product), route_ids: [mto] }), /no applicable rule/);
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: product, min_qty: 5, price: 7 }).db;
  assert.equal(routeAction(db, { ...read(db, 'product', product), route_ids: [mto] }), 'mto_buy');
  // The RFQ goes to that vendor line's partner, even below its minimum (Odoo _pick_supplier drops it).
  let sale;
  ({ db, id: sale } = create(db, 'sale.order', { partner_id: 6, order_line: [{ product_id: product, qty: 2, price_unit: 20, tax: 0, route_id: mto }] }));
  db = run(db, 'sale.order', sale, 'Confirm');
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === sale);
  assert.equal(rfq?.partner_id, 2);
  assert.deepEqual(rfq.order_line.map((l) => [l.product_id, Number(l.qty)]), [[product, 2]]);
});

test('the supplier MTO rule towards transit moves with the delivery steps, and new resupply routes match migrated ones (Qodo #458)', () => {
  let db = seed();
  let s;
  ({ db, id: s } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 }));
  db = ensureWarehouseLocations(db, s);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [s] });
  const mto = globalRoute(db, 1, 'mto').id;
  const towardsTransit = (all) => search(db, 'stock.rule', { includeArchived: all }).filter((r) => r.route_id === mto && r.warehouse_id === s && locName(db, r.location_dest_id) === 'Inter-warehouse transit');
  assert.equal(towardsTransit(true).length, 1);
  const id = towardsTransit(true)[0].id;
  db = write(db, 'stock.warehouse', s, { delivery_steps: 'pick_ship' });
  assert.deepEqual(towardsTransit(true).map((r) => [r.id, typeName(db, r.picking_type_id), locName(db, r.location_src_id)]), [[id, 'Pick', 'DEP/Stock']]);
  db = write(db, 'stock.warehouse', s, { delivery_steps: 'pick_pack_ship' });
  db = write(db, 'stock.warehouse', s, { delivery_steps: 'ship_only' });
  assert.deepEqual(towardsTransit(true).map((r) => [r.id, typeName(db, r.picking_type_id), r.active !== false]), [[id, 'Delivery Orders', true]]);
  // Odoo's inter-warehouse route flags, the same a migrated resupply route gets.
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === mainWh(db).id && r.supplier_wh_id === s);
  const flags = (r) => [r.product_selectable, r.product_categ_selectable, r.warehouse_selectable, r.sale_selectable];
  assert.deepEqual(flags(route), [true, true, true, false]);
  const migrated = search(migrate(legacyDatabase()), 'stock.route').find((r) => r.supplied_wh_id);
  assert.deepEqual(flags(migrated), flags(route));
});

test('a route an older client syncs with supply lines in rule_ids keeps them (Qodo #458)', () => {
  const db = seed();
  const lamp = read(db, 'product', 4);
  const id = Math.max(0, ...search(db, 'stock.route', { includeArchived: true }).map((r) => r.id)) + 1;
  const created = applyDiff(db, { upserts: { 'stock.route': [{ id, name: 'Old client buy', active: true, company_id: 1, rule_ids: [{ sequence: 10, action: 'mto_buy' }] }] } });
  const stored = created.records['stock.route'].find((r) => r.id === id);
  assert.deepEqual(stored.supply_rule_ids.map((l) => l.action), ['mto_buy']);
  assert.equal('rule_ids' in stored, false);
  assert.equal(routeAction(created, { ...lamp, route_id: id }), 'mto_buy');
  // An edit from that client (its base in rule_ids too) changes the lines instead of conflicting or dropping them.
  const base = { name: 'Old client buy', rule_ids: [{ sequence: 10, action: 'mto_buy' }] };
  const edited = applyDiff(created, { upserts: { 'stock.route': [{ ...stored, supply_rule_ids: undefined, name: 'Old client make', rule_ids: [{ sequence: 10, action: 'mto_make' }] }] }, bases: { 'stock.route': { [id]: base } } });
  const after = edited.records['stock.route'].find((r) => r.id === id);
  assert.equal(after.name, 'Old client make');
  assert.deepEqual(after.supply_rule_ids.map((l) => l.action), ['mto_make']);
});

test('a route the user archived stays archived on a rename, and comes back with the current steps only (Qodo #458)', () => {
  let db = seed();
  const id = mainWh(db).id;
  db = write(db, 'stock.warehouse', id, { delivery_steps: 'pick_ship' });
  db = write(db, 'stock.warehouse', id, { delivery_steps: 'ship_only' });
  const route = mainWh(db).delivery_route_id;
  const oneStep = [['pull', 'WH/Stock', 'Customers', 'Delivery Orders', 'make_to_stock']];
  db = write(db, 'stock.route', route, { active: false });
  assert.deepEqual(shape(db, route), []);

  // An edit that does not touch the steps leaves the user's choice, on the client and on the server.
  const renamed = write(db, 'stock.warehouse', id, { name: 'Central' });
  for (const after of [renamed, applyDiff(db, diffDb(db, renamed))]) {
    assert.deepEqual([read(after, 'stock.route', route).name, read(after, 'stock.route', route).active], ['Central: Deliver in 1 step (ship)', false]);
    assert.deepEqual(shape(after, route), []);
  }
  // The Pick rule a step change retired stays archived when the route comes back.
  assert.deepEqual(shape(write(renamed, 'stock.route', route, { active: true }), route), oneStep);
  // A step change reopens it, as in Odoo.
  assert.equal(read(write(renamed, 'stock.warehouse', id, { delivery_steps: 'pick_ship' }), 'stock.route', route).active, true);
});

test('the MTO rule comes back with its warehouse, and rule names follow the warehouse code (Qodo #458)', () => {
  let db = seed();
  let id;
  ({ db, id } = create(db, 'stock.warehouse', { name: 'Second', code: 'SEC', company_id: 1 }));
  db = ensureWarehouseLocations(db, id);
  const mto = () => read(db, 'stock.rule', read(db, 'stock.warehouse', id).mto_pull_id);
  assert.equal(mto().active, true);
  db = write(db, 'stock.warehouse', id, { active: false });
  assert.equal(mto().active, false);
  db = write(db, 'stock.warehouse', id, { active: true });
  assert.equal(mto().active, true);
  db = write(db, 'stock.warehouse', id, { code: 'NEW' });
  const names = search(db, 'stock.rule', { includeArchived: true }).filter((r) => r.warehouse_id === id).map((r) => r.name);
  assert.ok(names.length >= 4 && names.every((name) => name.startsWith('NEW: ')), names.join(' | '));
});

test('a warehouse links only its own rule of each global route, and loses the link when the route goes (Qodo #458)', () => {
  let db = seed();
  const wh = mainWh(db);
  assert.throws(() => write(db, 'stock.warehouse', wh.id, { mto_pull_id: wh.buy_pull_id }), /rule belonging to this warehouse/);
  let custom;
  ({ db, id: custom } = create(db, 'stock.route', { name: 'Custom', company_id: 1 }));
  db = write(db, 'stock.rule', wh.buy_pull_id, { route_id: custom });
  db = unlink(db, 'stock.route', [custom]);
  assert.equal(mainWh(db).buy_pull_id, null);
});

test('a category on a one-step receipt route still sells from stock (Qodo #458)', () => {
  let db = seed();
  const lamp = read(db, 'product', 4);
  db = write(db, 'product.category', lamp.categ_id, { route_id: mainWh(db).reception_route_id });
  assert.equal(routeAction(db, { ...lamp, route_ids: [] }), 'stock');
});

test('a Pull & Push rule explains both moves in Arabic (Qodo #458)', () => {
  // The language is read once, when the page loads: a fresh process stands for an Arabic page.
  const script = `
    globalThis.localStorage = { getItem: (key) => (/lang/.test(key) ? 'ar' : null), setItem() {} };
    const { models } = await import('./src/models/index.js');
    const { seed } = await import('./src/seed.js');
    const db = seed();
    const wh = db.records['stock.warehouse'][0];
    const message = models['stock.rule'].fields.rule_message;
    process.stdout.write(JSON.stringify(message.format(message.compute({ action: 'pull_push', location_src_id: wh.lot_stock_id, location_dest_id: wh.lot_stock_id, picking_type_id: wh.in_type_id }, db)).split('\\n')));`;
  const lines = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }));
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /^عند /);
});
