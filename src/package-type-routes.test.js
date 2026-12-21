import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureWarehouseLocations, planTransferChains } from './models/warehouse.js';
import { companyRouteId } from './models/orderpoint-route.js';
import { getRule, packageRouteIds } from './models/stock-rule-search.js';
import { routeSupply } from './models/routes.js';
import { translate } from './i18n.js';

const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');

test('package type routes are searched with the package\'s own route, in the packaging group (Odoo 20 _get_rule)', () => {
  let db = seed();
  const wh = mainWh(db);
  db = ensureWarehouseLocations(db, wh.id);
  const customers = search(db, 'stock.location').find((l) => l.usage === 'customer').id;
  // A route selectable on package types, with a pull rule into the customers through a named hand-over type.
  const route = create(db, 'stock.route', { name: 'Pallet route', company_id: 1, product_selectable: false, package_type_selectable: true });
  db = create(route.db, 'stock.rule', { name: 'Pallet → Customers', route_id: route.id, action: 'pull', location_src_id: wh.lot_stock_id, location_dest_id: customers, picking_type_id: wh.out_type_id, warehouse_id: wh.id, company_id: 1 }).db;
  const pallet = create(db, 'stock.package.type', { name: 'Pallet', route_ids: [route.id] });
  db = pallet.db;
  // The Routes list on package types offers only routes applicable on package types.
  const domain = models['stock.package.type'].fields.route_ids.domain;
  assert.equal(domain(read(db, 'stock.route', route.id)), true);
  assert.equal(domain(read(db, 'stock.route', companyRouteId(db, 'buy'))), false);
  const pkg = create(db, 'stock.quant.package', { name: 'PAL-1', package_type_id: pallet.id });
  db = pkg.db;
  assert.deepEqual(packageRouteIds(db, pkg.id), [route.id]);
  const ruleName = (r) => r?.name ?? null;
  assert.notEqual(ruleName(getRule(db, 7, customers, { warehouse_id: wh.id })), 'Pallet → Customers');
  assert.equal(ruleName(getRule(db, 7, customers, { warehouse_id: wh.id, package_route_ids: packageRouteIds(db, pkg.id) })), 'Pallet → Customers');
  // The package's own route (Mizan) stays in the same group; the routes are tried by sequence.
  const own = create(db, 'stock.route', { name: 'Own package route', sequence: 5, company_id: 1 });
  db = create(own.db, 'stock.rule', { name: 'Own → Customers', route_id: own.id, action: 'pull', location_src_id: wh.lot_stock_id, location_dest_id: customers, picking_type_id: wh.out_type_id, warehouse_id: wh.id, company_id: 1 }).db;
  db = write(db, 'stock.quant.package', pkg.id, { route_id: own.id });
  assert.deepEqual(packageRouteIds(db, pkg.id), [own.id, route.id]);
  assert.equal(ruleName(getRule(db, 7, customers, { warehouse_id: wh.id, package_route_ids: packageRouteIds(db, pkg.id) })), 'Pallet → Customers', 'sequence 0 before 5');
  db = write(db, 'stock.route', route.id, { active: false });
  assert.equal(ruleName(getRule(db, 7, customers, { warehouse_id: wh.id, package_route_ids: packageRouteIds(db, pkg.id) })), 'Own → Customers');
  db = write(db, 'stock.route', route.id, { active: true });
  // A sale line with the package and the delivery planner use the package type's route.
  db = write(db, 'stock.quant.package', pkg.id, { route_id: null });
  assert.equal(routeSupply(db, read(db, 'product', 7), { product_id: 7, qty: 1, package_id: pkg.id }, { company_id: 1, warehouse_id: wh.id }).action, 'stock');
  const [chain] = planTransferChains(db, wh.id, 'outgoing', [{ product_id: 7, qty: 1 }], { lineValues: [{ package_id: pkg.id }] });
  assert.equal(chain.length, 1);
  assert.equal(chain[0].location_dest_id, customers);
  assert.equal(translate('Applicable on Package Type', 'ar') !== 'Applicable on Package Type', true);
});

test('a sale line\'s package type routes with supply lines: only the sale company\'s, in the rule search\'s order', () => {
  let db = seed();
  const wh = mainWh(db);
  db = ensureWarehouseLocations(db, wh.id);
  const supplied = (vals) => {
    const made = create(db, 'stock.route', { product_selectable: false, package_type_selectable: true, ...vals });
    db = made.db;
    return made.id;
  };
  // Another company's route stored first: its supply lines must not decide this company's sale.
  const foreign = supplied({ name: 'Other company pallets', company_id: 2, supply_rule_ids: [{ action: 'dropship', sequence: 1 }] });
  const late = supplied({ name: 'Late pallets', sequence: 20, company_id: 1, supply_rule_ids: [{ action: 'dropship', sequence: 1 }] });
  const early = supplied({ name: 'Early pallets', sequence: 3, company_id: 1, supply_rule_ids: [{ action: 'mto_buy', sequence: 1 }] });
  const pallet = create(db, 'stock.package.type', { name: 'Pallet', route_ids: [foreign] });
  db = pallet.db;
  const pkg = create(db, 'stock.quant.package', { name: 'PAL-2', package_type_id: pallet.id });
  db = pkg.db;
  const action = () => routeSupply(db, read(db, 'product', 7), { product_id: 7, qty: 1, package_id: pkg.id }, { company_id: 1, warehouse_id: wh.id }).action;
  assert.equal(action(), 'stock', 'the other company\'s route is left out, as getRule leaves it out');
  // Two routes of the company: the lower sequence decides (getRule's order), not the first stored.
  db = write(db, 'stock.package.type', pallet.id, { route_ids: [foreign, late, early] });
  assert.equal(action(), 'mto_buy');
  db = write(db, 'stock.route', early, { active: false });
  assert.equal(action(), 'dropship');
});
