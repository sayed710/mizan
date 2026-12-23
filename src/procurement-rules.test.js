import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureWarehouseLocations, planTransferChains, resupplyTransfer } from './models/warehouse.js';
import { globalRoute, routeRules } from './models/stock-rules.js';
import { migrate, MIGRATIONS } from './migrations.js';
import { freeQty, freeQtyAt } from './models/picking.js';
import { routeAction } from './models/routes.js';
import { defaultRuleRoute } from './models/orderpoint-forecast.js';
import { ruleChain } from './models/rule-steps.js';
import { applyDiff } from './sync.js';
import { createCompany } from './models/company.js';
import { addDays, today } from './models/common.js';

const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const locName = (db, id) => read(db, 'stock.location', id)?.name ?? null;
const typeName = (db, id) => read(db, 'stock.picking.type', id)?.name ?? null;
/** The transfers created for an order, as [source, destination, operation type, scheduled date, products]. */
const transfers = (db, key, id) => search(db, 'stock.picking').filter((p) => p[key] === id).sort((a, b) => a.id - b.id)
  .map((p) => [locName(db, p.location_id), locName(db, p.location_dest_id), typeName(db, p.picking_type_id), p.scheduled_date, (p.move_ids ?? []).map((m) => m.product_id)]);
const configured = (vals) => {
  const db = seed();
  return write(db, 'stock.warehouse', mainWh(db).id, vals);
};
const confirmSale = (db, lines, vals = {}) => {
  const so = create(db, 'sale.order', { partner_id: 1, order_line: lines, ...vals });
  return { db: run(so.db, 'sale.order', so.id, 'Confirm'), id: so.id };
};
const confirmPurchase = (db, lines, vals = {}) => {
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: lines, ...vals });
  return { db: run(po.db, 'purchase.order', po.id, 'Confirm Order'), id: po.id };
};
/** Validate the first ready transfer of an order, `times` times (each validation pushes the next step). */
const validateSteps = (db, key, id, times, options = {}) => {
  let next = db;
  for (let i = 0; i < times; i += 1) {
    const ready = search(next, 'stock.picking').filter((p) => p[key] === id && p.state === 'ready').sort((a, b) => a.id - b.id)[0];
    next = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(next, read(next, 'stock.picking', ready.id), undefined, options).db;
  }
  return next;
};
const setRules = (db, routeId, vals) => routeRules(db, routeId).reduce((acc, r) => write(acc, 'stock.rule', r.id, typeof vals === 'function' ? vals(r) : vals), db);

test('a three-step delivery follows the delivery route rules: the pull takes from stock, push rules add pack and ship', () => {
  const db = configured({ delivery_steps: 'pick_pack_ship' });
  const wh = mainWh(db);
  const customers = search(db, 'stock.location').find((l) => l.usage === 'customer').id;
  const chain = ruleChain(db, 7, customers, { warehouse_id: wh.id, upstream: false });
  // Only the pull makes a move up front (Odoo _run_pull); the push rules add pack and ship once each step is done.
  assert.deepEqual(chain.steps.map((s) => [locName(db, s.location_id), locName(db, s.location_dest_id), typeName(db, s.picking_type_id)]), [['WH/Stock', 'WH/Packing Zone', 'Pick']]);
  assert.equal(chain.steps[0].final_id, customers);
  assert.equal(read(db, 'stock.rule', chain.rule.id).route_id, wh.delivery_route_id);
  assert.equal(chain.reached, true, 'the push rules would bring the goods to the customer');
  const sale = confirmSale(db, [{ product_id: 7, qty: 2, price_unit: 5, tax: 0 }]);
  assert.deepEqual(transfers(sale.db, 'sale_id', sale.id).map((t) => t.slice(0, 3)), [['WH/Stock', 'WH/Packing Zone', 'Pick']]);
  const shipped = validateSteps(sale.db, 'sale_id', sale.id, 2);
  assert.deepEqual(transfers(shipped, 'sale_id', sale.id).map((t) => t.slice(0, 3)), [
    ['WH/Stock', 'WH/Packing Zone', 'Pick'], ['WH/Packing Zone', 'WH/Output', 'Pack'], ['WH/Output', 'Customers', 'Delivery Orders'],
  ]);
});

test('rule lead times date each step: a pull step is due its delay earlier, a push step its delay after the step before', () => {
  let db = configured({ delivery_steps: 'pick_ship', reception_steps: 'three_steps' });
  const wh = mainWh(db);
  // Odoo _get_stock_move_values (date_planned - delay) and _get_push_new_date (move date + delay, the move being done).
  db = setRules(db, wh.delivery_route_id, (r) => ({ delay: r.action === 'pull' ? 2 : 1 }));
  const promised = addDays('2030-03-01', 0);
  const sale = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }], { commitment_date: promised });
  assert.deepEqual(transfers(sale.db, 'sale_id', sale.id).map((t) => [t[2], t[3]]), [['Pick', addDays(promised, -2)]]);
  const picked = validateSteps(sale.db, 'sale_id', sale.id, 1, { date: '2030-02-26' });
  assert.deepEqual(transfers(picked, 'sale_id', sale.id).map((t) => [t[2], t[3]]), [['Pick', addDays(promised, -2)], ['Delivery Orders', '2030-02-27']]);

  db = setRules(db, wh.reception_route_id, (r) => ({ delay: locName(db, r.location_dest_id) === 'WH/Quality Control' ? 3 : 0 }));
  const planned = '2030-04-10';
  const po = confirmPurchase(db, [{ product_id: 7, qty: 4, price_unit: 10, tax: 0, date_planned: planned }], { date_planned: planned });
  let got = search(po.db, 'stock.picking').filter((p) => p.purchase_id === po.id).sort((a, b) => a.id - b.id);
  assert.deepEqual(got.map((p) => [typeName(po.db, p.picking_type_id), p.scheduled_date]), [['Receipts', planned]]);
  const received = validateSteps(validateSteps(po.db, 'purchase_id', po.id, 1, { date: '2030-04-11' }), 'purchase_id', po.id, 1, { date: '2030-04-15' });
  got = search(received, 'stock.picking').filter((p) => p.purchase_id === po.id).sort((a, b) => a.id - b.id);
  assert.deepEqual(got.map((p) => [typeName(received, p.picking_type_id), p.scheduled_date]), [['Receipts', planned], ['Quality Control', '2030-04-14'], ['Storage', '2030-04-15']]);
  assert.deepEqual(got.slice(1).map((p) => p.move_ids[0].date), ['2030-04-14', '2030-04-15'], 'the pushed moves carry the dates of their steps');
});

test('an automatic push rule adds no step: the move goes on to the rule destination itself', () => {
  let db = configured({ reception_steps: 'three_steps' });
  const wh = mainWh(db);
  // Input → Quality Control becomes transparent: once done, the receipt itself ends in quality control (Odoo _push_apply, auto).
  db = setRules(db, wh.reception_route_id, (r) => (locName(db, r.location_dest_id) === 'WH/Quality Control' ? { auto: 'transparent' } : {}));
  const po = confirmPurchase(db, [{ product_id: 7, qty: 4, price_unit: 10, tax: 0 }]);
  assert.deepEqual(transfers(po.db, 'purchase_id', po.id).map((t) => t.slice(0, 3)), [['Vendors', 'WH/Input', 'Receipts']]);
  const received = validateSteps(po.db, 'purchase_id', po.id, 1);
  assert.deepEqual(transfers(received, 'purchase_id', po.id).map((t) => t.slice(0, 3)), [
    ['Vendors', 'WH/Quality Control', 'Receipts'], ['WH/Quality Control', 'WH/Stock', 'Storage'],
  ]);
});

test('a pull rule that sends goods to its own destination skips the operation type default (location_dest_from_rule)', () => {
  let db = configured({ delivery_steps: 'pick_ship' });
  const wh = mainWh(db);
  const pull = routeRules(db, wh.delivery_route_id).find((r) => r.action === 'pull');
  db = write(db, 'stock.rule', pull.id, { location_dest_from_rule: true });
  const sale = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }]);
  // The pick goes straight to the customer: the goods are where they are needed, so no push rule applies.
  assert.deepEqual(transfers(sale.db, 'sale_id', sale.id).map((t) => t.slice(0, 3)), [['WH/Stock', 'Customers', 'Pick']]);
});

test("a product's own route serves its lines while the rest of the order takes the warehouse route", () => {
  let db = configured({ delivery_steps: 'pick_ship' });
  const wh = mainWh(db);
  const customers = search(db, 'stock.location').find((l) => l.usage === 'customer').id;
  // A route straight from stock to the customer with the delivery type, on product 8's category.
  const route = create(db, 'stock.route', { name: 'Ship direct', product_categ_selectable: true, company_id: 1 });
  db = create(route.db, 'stock.rule', { name: 'Direct', action: 'pull', route_id: route.id, location_src_id: wh.lot_stock_id, location_dest_id: customers,
    picking_type_id: wh.out_type_id, procure_method: 'make_to_stock', warehouse_id: wh.id, company_id: 1 }).db;
  const categ = create(db, 'product.category', { name: 'Direct goods', route_id: route.id });
  db = write(categ.db, 'product', 8, { categ_id: categ.id });
  const sale = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }, { product_id: 8, qty: 2, price_unit: 5, tax: 0 }]);
  assert.deepEqual(transfers(sale.db, 'sale_id', sale.id).map((t) => [t[0], t[1], t[2], t[4]]), [
    ['WH/Stock', 'WH/Output', 'Pick', [7]], ['WH/Stock', 'Customers', 'Delivery Orders', [8]],
  ]);
  assert.deepEqual(transfers(validateSteps(sale.db, 'sale_id', sale.id, 1), 'sale_id', sale.id).map((t) => [t[0], t[1], t[2], t[4]]), [
    ['WH/Stock', 'WH/Output', 'Pick', [7]], ['WH/Stock', 'Customers', 'Delivery Orders', [8]], ['WH/Output', 'Customers', 'Delivery Orders', [7]],
  ]);
});

test("a package's route serves the push steps too: its push rule beats the warehouse's (Odoo _get_push_rule, packaging routes)", () => {
  let db = configured({ delivery_steps: 'pick_ship' });
  const wh = mainWh(db);
  const customers = search(db, 'stock.location').find((l) => l.usage === 'customer').id;
  // A package route with only a push rule from Output to the customer, through the internal type.
  const route = create(db, 'stock.route', { name: 'Package hand-over', company_id: 1 });
  const push = create(route.db, 'stock.rule', { name: 'Package hand-over', action: 'push', route_id: route.id, location_src_id: wh.wh_output_stock_loc_id,
    location_dest_id: customers, picking_type_id: wh.int_type_id, warehouse_id: wh.id, company_id: 1 });
  db = push.db;
  const plain = ruleChain(db, 7, customers, { warehouse_id: wh.id, upstream: false });
  assert.deepEqual(plain.steps.map((s) => typeName(db, s.picking_type_id)), ['Pick']);
  const packed = ruleChain(db, 7, customers, { warehouse_id: wh.id, upstream: false, package_route_ids: [route.id] });
  assert.deepEqual(packed.steps.map((s) => typeName(db, s.picking_type_id)), ['Pick']);
  assert.equal(packed.reached, true);
  const pkg = create(db, 'stock.quant.package', { name: 'PKG-ROUTE', route_id: route.id });
  db = pkg.db;
  const [chain] = planTransferChains(db, wh.id, 'outgoing', [{ product_id: 7, qty: 1 }], { lineValues: [{ package_id: pkg.id }] });
  assert.deepEqual(chain.map((s) => s.picking_type_id), [wh.pick_type_id]);
  // The sale line's package brings its route to the push once the pick is done: its push rule beats the warehouse's.
  const sale = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0, package_id: pkg.id }, { product_id: 8, qty: 1, price_unit: 5, tax: 0 }]);
  const picked = validateSteps(sale.db, 'sale_id', sale.id, 1);
  const pushed = search(picked, 'stock.picking').filter((p) => p.sale_id === sale.id && p.move_orig_picking_id);
  assert.deepEqual(pushed.map((p) => [p.picking_type_id, p.move_ids.map((m) => m.product_id)]).sort((a, b) => a[0] - b[0]),
    [[wh.out_type_id, [8]], [wh.int_type_id, [7]]].sort((a, b) => a[0] - b[0]));
});

test("the route of the package received goods were put in serves their push step (Qodo #460)", () => {
  let db = configured({ reception_steps: 'two_steps' });
  const wh = mainWh(db);
  const route = create(db, 'stock.route', { name: 'Package check', company_id: 1 });
  db = create(route.db, 'stock.rule', { name: 'Package check', action: 'push', route_id: route.id, location_src_id: wh.wh_input_stock_loc_id,
    location_dest_id: wh.lot_stock_id, picking_type_id: wh.int_type_id, warehouse_id: wh.id, company_id: 1 }).db;
  const pkg = create(db, 'stock.quant.package', { name: 'PKG-IN', route_id: route.id });
  // Only the receipt is planned; the package the goods were put in brings its route to the push once they are received.
  assert.deepEqual(planTransferChains(pkg.db, wh.id, 'incoming', [{ product_id: 7, qty: 1 }])[0].map((s) => s.picking_type_id), [wh.in_type_id]);
  const storedBy = (vals) => {
    const po = confirmPurchase(pkg.db, [{ product_id: 7, qty: 1, price_unit: 10, tax: 0 }]);
    const receipt = search(po.db, 'stock.picking').find((p) => p.purchase_id === po.id);
    const packed = write(po.db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: 1, ...vals })) });
    return search(run(packed, 'stock.picking', receipt.id, 'Validate'), 'stock.picking').filter((p) => p.move_orig_picking_id === receipt.id).map((p) => p.picking_type_id);
  };
  assert.deepEqual(storedBy({}), [wh.store_type_id]);
  assert.deepEqual(storedBy({ result_package_id: pkg.id }), [wh.int_type_id]);
});

test('a chain the rules leave short of its destination takes the warehouse step path', () => {
  let db = configured({ reception_steps: 'two_steps' });
  const wh = mainWh(db);
  db = setRules(db, wh.reception_route_id, { active: false });
  const chains = planTransferChains(db, wh.id, 'incoming', [{ product_id: 7, qty: 1 }]);
  assert.equal(chains.length, 1);
  assert.deepEqual(chains[0].map((s) => [locName(db, s.location_id), locName(db, s.location_dest_id)]), [['Vendors', 'WH/Input'], ['WH/Input', 'WH/Stock']]);
});

test('a resupply follows its route rules: the supplier picks and ships to transit, the supplied warehouse receives and stores', () => {
  let db = configured({ reception_steps: 'two_steps' });
  let depot;
  ({ db, id: depot } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1, delivery_steps: 'pick_ship' }));
  db = ensureWarehouseLocations(db, depot);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [depot] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === mainWh(db).id && r.supplier_wh_id === depot);
  // A day in transit, on the rule that receives from transit (Odoo _get_stock_move_values: the pull is due a day earlier).
  db = setRules(db, route.id, (r) => (r.action === 'pull_push' ? { delay: 1 } : {}));
  const before = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = resupplyTransfer(db, depot, mainWh(db).id, [{ product_id: 7, qty: 2 }]);
  const made = search(db, 'stock.picking').filter((p) => !before.has(p.id)).sort((a, b) => a.id - b.id);
  // The pulls are created: the supplier's pick and the receipt from transit; the push rules add the ship and storage steps.
  assert.deepEqual(made.map((p) => [locName(db, p.location_id), locName(db, p.location_dest_id), typeName(db, p.picking_type_id), p.picking_type]), [
    ['DEP/Stock', 'DEP/Output', 'Pick', 'internal'], ['Inter-warehouse transit', 'WH/Input', 'Receipts', 'internal'],
  ]);
  assert.deepEqual(made.map((p) => p.move_orig_picking_id ?? null), [null, made[0].id], 'one linked chain');
  assert.deepEqual(made.map((p) => locName(db, p.forecasted_location_id)), ['Inter-warehouse transit', 'WH/Stock']);
  // The receipt from transit is due a day before the need, and the supplier ships for that date.
  assert.deepEqual(made.map((p) => p.scheduled_date), Array(2).fill(addDays(today(), -1)));
});

const routeKeys = (db, ids) => (ids ?? []).map((id) => read(db, 'stock.route', id)).map((r) => r.global_route ?? r.name);

test('product routes: the old supply selection and single route become route_ids, and the Replenish on Order route is restored', () => {
  let db = seed();
  assert.deepEqual(routeKeys(db, read(db, 'product', 4).route_ids), ['mto', 'buy'], 'seeded buy on order');
  assert.deepEqual(routeKeys(db, read(db, 'product', 2).route_ids), ['mto', 'manufacture']);
  db = write(db, 'stock.route', globalRoute(db, 1, 'mto').id, { active: false });
  db = write(db, 'product', 3, { route: 'mto_make' });
  assert.deepEqual(routeKeys(db, read(db, 'product', 3).route_ids), ['mto', 'manufacture']);
  assert.equal(globalRoute(db, 1, 'mto').active, true, 'restored, as Odoo needs it active');
  assert.equal('route' in read(db, 'product', 3), false, 'the old key is not stored');
  const custom = create(db, 'stock.route', { name: 'Custom', product_selectable: true });
  db = write(custom.db, 'product', 3, { route_id: custom.id });
  assert.deepEqual(routeKeys(db, read(db, 'product', 3).route_ids), ['mto', 'manufacture', 'Custom']);
  db = write(db, 'product', 3, { route: 'dropship' });
  assert.deepEqual(routeKeys(db, read(db, 'product', 3).route_ids), ['Custom', 'dropship'], 'a new selection replaces the old supply routes');
  db = write(db, 'product', 3, { route: 'stock', route_id: null });
  assert.deepEqual(read(db, 'product', 3).route_ids, []);
  const categ = create(db, 'product.category', { name: 'Routed', route_id: custom.id });
  assert.deepEqual(read(categ.db, 'product.category', categ.id).route_ids, [custom.id]);
  assert.equal('route_id' in read(categ.db, 'product.category', categ.id), false);
  assert.deepEqual(models['product.category'].fields.total_route_ids.compute(read(categ.db, 'product.category', categ.id), categ.db), [custom.id]);
});

test('an older client syncing route / route_id keeps its product and category routes, and its route lines (Qodo #460)', () => {
  let db = seed();
  const mto = globalRoute(db, 1, 'mto').id;
  const manufacture = globalRoute(db, 1, 'manufacture').id;
  const custom = create(db, 'stock.route', { name: 'Custom', product_selectable: true, product_categ_selectable: true, company_id: 1 });
  db = custom.db;
  db = write(db, 'stock.route', mto, { active: false });
  const nextId = (model) => Math.max(0, ...db.records[model].map((r) => r.id)) + 1;
  const oldView = (r) => { const { route_ids: _ids, ...rest } = r; return rest; };
  // Creates: a product with the old selection and single route, a category with its single route, a route with its
  // supply lines in rule_ids.
  const [pid, cid, rid] = [nextId('product'), nextId('product.category'), nextId('stock.route')];
  let server = applyDiff(db, { upserts: {
    product: [{ ...oldView(read(db, 'product', 3)), id: pid, name: 'Old client table', route: 'mto_make', route_id: custom.id }],
    'product.category': [{ ...oldView(db.records['product.category'][0]), id: cid, name: 'Old client category', route_id: custom.id }],
    'stock.route': [{ id: rid, name: 'Old client buy', active: true, company_id: 1, rule_ids: [{ sequence: 10, action: 'mto_buy' }] }],
  } });
  const product = (id) => server.records.product.find((p) => p.id === id);
  const category = (id) => server.records['product.category'].find((c) => c.id === id);
  assert.deepEqual(product(pid).route_ids, [custom.id, mto, manufacture]);
  assert.equal('route' in product(pid) || 'route_id' in product(pid), false, 'the old keys are not stored');
  assert.equal(read(server, 'stock.route', mto).active, true, 'Replenish on Order restored, as a write does');
  assert.deepEqual(category(cid).route_ids, [custom.id]);
  assert.equal('route_id' in category(cid), false);
  assert.deepEqual(server.records['stock.route'].find((r) => r.id === rid).supply_rule_ids.map((l) => l.action), ['mto_buy']);
  // Edits: the base holds the old keys the client changed; the routes change as the old fields say.
  const legacy = { ...oldView(product(pid)), route: 'stock', route_id: custom.id };
  server = applyDiff(server, { upserts: { product: [legacy] }, bases: { product: { [pid]: { route: 'mto_make' } } } });
  assert.deepEqual(product(pid).route_ids, [custom.id], 'From Stock drops the supply routes, the single route stays');
  server = applyDiff(server, { upserts: { product: [{ ...legacy, route_id: null }] }, bases: { product: { [pid]: { route_id: custom.id } } } });
  assert.deepEqual(product(pid).route_ids ?? [], []);
  // An edit of another field leaves the routes alone, whatever its stale view of them says.
  server = write(server, 'product', pid, { route_ids: [manufacture] });
  server = applyDiff(server, { upserts: { product: [{ ...legacy, name: 'Renamed', route: 'stock', route_id: null }] }, bases: { product: { [pid]: { name: 'Old client table' } } } });
  assert.equal(product(pid).name, 'Renamed');
  assert.deepEqual(product(pid).route_ids, [manufacture]);
  // A routes edit from a view someone else changed meanwhile conflicts instead of overwriting.
  assert.throws(() => applyDiff(server, { upserts: { product: [{ ...legacy, route: 'dropship' }] }, bases: { product: { [pid]: { route: 'stock' } } } }), /changed by someone else/);
  server = applyDiff(server, { upserts: { 'product.category': [{ ...oldView(category(cid)), route_id: null }] }, bases: { 'product.category': { [cid]: { route_id: custom.id } } } });
  assert.deepEqual(category(cid).route_ids, []);
});

test('an older client changes only the single route it knew, and a new client may edit from an old base (Qodo #460)', () => {
  let db = seed();
  const ids = {};
  for (const name of ['a', 'b', 'c']) ({ db, id: ids[name] } = create(db, 'stock.route', { name, product_selectable: true, company_id: 1 }));
  db = write(db, 'product', 3, { route_ids: [ids.a, ids.b] });
  const edit = (base, vals, at = db) => {
    const { route_ids: _ids, ...old } = read(at, 'product', 3);
    return applyDiff(at, { upserts: { product: [{ ...old, ...vals }] }, bases: { product: { 3: base } } }).records.product.find((p) => p.id === 3).route_ids;
  };
  assert.deepEqual(edit({ route_id: ids.a }, { route_id: ids.c }), [ids.b, ids.c]);
  assert.deepEqual(edit({ route_id: ids.a }, { route_id: null }), [ids.b]);
  // No way to tell which route the old field stood for: none is dropped.
  assert.deepEqual(write(db, 'product', 3, { route_id: ids.c }).records.product.find((p) => p.id === 3).route_ids, [ids.a, ids.b, ids.c]);
  // The base predates route_ids, the edit does not.
  const one = write(db, 'product', 3, { route_ids: [ids.a] });
  assert.deepEqual(edit({ route_id: ids.a }, { route_ids: [ids.b, ids.c] }, one), [ids.b, ids.c]);
  assert.throws(() => edit({ route_id: ids.b }, { route_ids: [ids.c] }, one), /changed by someone else/);
});

test("an older client's supply choice on a shared product leaves the companies its user cannot reach alone (Qodo #460)", () => {
  const second = createCompany(seed(), { name: 'Out of reach' });
  let db = second.db;
  const other = globalRoute(db, second.id, 'mto') ?? null;
  if (other) db = write(db, 'stock.route', other.id, { active: false });
  db = write(db, 'stock.route', globalRoute(db, 1, 'mto').id, { active: false });
  const routesOf = (at) => at.records['stock.route'].filter((r) => r.company_id === second.id);
  const { route_ids: _ids, ...old } = read(db, 'product', 3);
  const id = Math.max(...db.records.product.map((p) => p.id)) + 1;
  const sent = { upserts: { product: [{ ...old, id, name: 'Shared', company_id: null, route: 'mto_buy', route_id: null }] } };
  const limited = applyDiff(db, sent, { companies: new Set([1]) });
  assert.deepEqual(routesOf(limited), routesOf(db));
  assert.deepEqual(limited.records.product.find((p) => p.id === id).route_ids, [globalRoute(db, 1, 'mto').id, globalRoute(db, 1, 'buy').id]);
  assert.equal(read(limited, 'stock.route', globalRoute(db, 1, 'mto').id).active, true);
  // With access to both companies, both supply it.
  const full = applyDiff(db, sent);
  assert.equal(full.records.product.find((p) => p.id === id).route_ids.length, 4);
});

test('migration 117 moves product and category routes to route_ids, once', () => {
  let db = seed();
  const mto = globalRoute(db, 1, 'mto').id;
  const buy = globalRoute(db, 1, 'buy').id;
  const custom = create(db, 'stock.route', { name: 'Custom', product_selectable: true, product_categ_selectable: true });
  db = custom.db;
  const legacy = { ...db, schema_version: 116, records: { ...db.records,
    'stock.route': db.records['stock.route'].map((r) => (r.id === mto ? { ...r, active: false } : r)),
    product: db.records.product.map((p) => { const { route_ids: _ids, ...rest } = p; return p.id === 4 ? { ...rest, route: 'mto_buy', route_id: custom.id } : p.id === 5 ? { ...rest, route: 'stock' } : rest; }),
    'product.category': db.records['product.category'].map((c, i) => { const { route_ids: _ids, ...rest } = c; return i === 0 ? { ...rest, route_id: custom.id } : rest; }) } };
  const migrated = migrate(legacy);
  assert.equal(migrated.schema_version, 118);
  assert.deepEqual(read(migrated, 'product', 4).route_ids, [custom.id, mto, buy]);
  assert.deepEqual(read(migrated, 'product', 5).route_ids, []);
  assert.equal(read(migrated, 'stock.route', mto).active, true);
  assert.deepEqual(migrated.records['product.category'][0].route_ids, [custom.id]);
  assert.ok(migrated.records.product.every((p) => !('route' in p) && !('route_id' in p)));
  assert.deepEqual(MIGRATIONS.find((m) => m.version === 117).up(migrated), migrated, 'running it again changes nothing');
});

test('sale lines are supplied as the rules say: Replenish on Order with Buy or Manufacture, Dropship, a sale line route, take from stock else order', () => {
  let db = seed();
  const mto = globalRoute(db, 1, 'mto').id;
  db = write(db, 'product', 8, { vendor_id: 2, route_ids: [mto] });
  // Replenish on Order alone: the warehouse Buy route serves a product with a vendor (Odoo _filter_warehouse_routes).
  let sale = confirmSale(db, [{ product_id: 8, qty: 4, price_unit: 5, tax: 0 }]);
  assert.equal(read(sale.db, 'sale.order', sale.id).order_line[0].procurement_route, 'mto_buy');
  assert.equal(search(sale.db, 'purchase.order').find((p) => p.sale_id === sale.id).order_line[0].qty, 4);
  // A category's routes count as the product's.
  const categ = create(db, 'product.category', { name: 'On order', route_ids: [mto] });
  db = write(categ.db, 'product', 9, { categ_id: categ.id, vendor_id: 2, route_ids: [] });
  sale = confirmSale(db, [{ product_id: 9, qty: 1, price_unit: 5, tax: 0 }]);
  assert.equal(read(sale.db, 'sale.order', sale.id).order_line[0].procurement_route, 'mto_buy');
  // The Dropship route chosen on the sale line comes first.
  sale = confirmSale(db, [{ product_id: 8, qty: 2, price_unit: 5, tax: 0, route_id: globalRoute(db, 1, 'dropship').id }]);
  assert.equal(search(sale.db, 'purchase.order').find((p) => p.sale_id === sale.id).dropship_partner_id, 1);
  // Take From Stock, if unavailable, Trigger Another Rule.
  const wh = mainWh(db);
  db = write(db, 'stock.rule', wh.mto_pull_id, { procure_method: 'mts_else_mto' });
  db = write(db, 'product', 7, { vendor_id: 2, route_ids: [mto] });
  const free = freeQty(db, 7);
  assert.ok(free > 1);
  sale = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }]);
  assert.equal(read(sale.db, 'sale.order', sale.id).order_line[0].procurement_route, 'stock', 'enough in stock');
  sale = confirmSale(db, [{ product_id: 7, qty: free + 5, price_unit: 5, tax: 0 }]);
  assert.equal(read(sale.db, 'sale.order', sale.id).order_line[0].procurement_route, 'mto_buy', 'not enough: bought on order');
});

test('Take From Stock, if unavailable, orders only what the stock lacks, and the lines of an order share the stock', () => {
  let db = seed();
  const wh = mainWh(db);
  const mto = globalRoute(db, 1, 'mto').id;
  db = write(db, 'stock.rule', wh.mto_pull_id, { procure_method: 'mts_else_mto' });
  db = write(db, 'product', 7, { vendor_id: 2, route_ids: [mto] });
  assert.equal(freeQty(db, 7), 40);
  const bought = (sale) => search(sale.db, 'purchase.order').filter((p) => p.sale_id === sale.id).flatMap((p) => p.order_line.map((l) => [l.so_line, l.qty]));
  // Odoo _prepare_procurement_qty: 45 asked, 40 free, 5 bought. The delivery takes the stock without waiting for them.
  let sale = confirmSale(db, [{ product_id: 7, qty: 45, price_unit: 5, tax: 0 }]);
  assert.deepEqual(bought(sale), [[0, 5]]);
  const delivery = search(sale.db, 'stock.picking').find((p) => p.sale_id === sale.id);
  assert.deepEqual(delivery.move_ids.map((m) => [m.qty, m.procurement_route]), [[45, 'stock']]);
  // The first line takes 30 of the 40, so the second lacks 20 of its 30.
  sale = confirmSale(db, [{ product_id: 7, qty: 30, price_unit: 5, tax: 0 }, { product_id: 7, qty: 30, price_unit: 6, tax: 0 }]);
  assert.deepEqual(read(sale.db, 'sale.order', sale.id).order_line.map((l) => l.procurement_route), ['stock', 'mto_buy']);
  assert.deepEqual(bought(sale), [[1, 20]]);
  // In the line's unit: 4 dozen lack 8 units, two thirds of a dozen.
  const dozens = search(db, 'uom.uom').find((u) => u.name === 'Dozens').id;
  sale = confirmSale(db, [{ product_id: 7, qty: 4, uom_id: dozens, price_unit: 5, tax: 0 }]);
  assert.ok(Math.abs(bought(sale)[0][1] - 8 / 12) < 1e-9);
  // Manufactured on order: the order makes what is missing, in the product's unit.
  db = create(db, 'mrp.bom', { name: 'On order', product_id: 7, product_qty: 1, components: [{ product_id: 8, qty: 1 }] }).db;
  sale = confirmSale(db, [{ product_id: 7, qty: 4, uom_id: dozens, price_unit: 5, tax: 0 }]);
  assert.deepEqual(search(sale.db, 'mrp.production').filter((m) => m.sale_id === sale.id).map((m) => m.product_qty), [8]);
  // A plain make-to-order rule still orders the whole line.
  db = write(db, 'stock.rule', wh.mto_pull_id, { procure_method: 'make_to_order' });
  sale = confirmSale(db, [{ product_id: 7, qty: 45, price_unit: 5, tax: 0 }]);
  assert.deepEqual(search(sale.db, 'mrp.production').filter((m) => m.sale_id === sale.id).map((m) => m.product_qty), [45]);
});

test('Take From Stock, if unavailable: what is bought and what is delivered keep the line lead time', () => {
  let db = seed();
  const wh = mainWh(db);
  db = write(db, 'stock.rule', wh.mto_pull_id, { procure_method: 'mts_else_mto' });
  db = write(db, 'product', 7, { vendor_id: 2, route_ids: [globalRoute(db, 1, 'mto').id] });
  const free = freeQty(db, 7);
  // The line lacking stock is due in 5 days, the one from stock today; the delivery is dated by the earliest.
  const sale = confirmSale(db, [{ product_id: 7, qty: free + 3, price_unit: 5, tax: 0, customer_lead: 5 }, { product_id: 8, qty: 1, price_unit: 5, tax: 0, customer_lead: 0 }]);
  const day = addDays(today(), 5);
  assert.deepEqual(search(sale.db, 'purchase.order').find((o) => o.sale_id === sale.id).order_line.map((l) => [l.qty, l.date_planned]), [[3, day]]);
  const delivery = search(sale.db, 'stock.picking').find((p) => p.sale_id === sale.id && p.picking_type === 'outgoing');
  assert.equal(delivery.scheduled_date, today());
  assert.deepEqual(delivery.move_ids.map((m) => [m.product_id, m.so_line, m.date ?? null]), [[7, 0, day], [8, 1, null]]);
});

test('Take From Stock, if unavailable, compares the line in the stock unit with what is free at the rule source, for the order company', () => {
  let db = seed();
  const wh = mainWh(db);
  const mto = globalRoute(db, 1, 'mto').id;
  db = write(db, 'stock.rule', wh.mto_pull_id, { procure_method: 'mts_else_mto' });
  db = write(db, 'product', 7, { vendor_id: 2, route_ids: [mto] });
  assert.equal(freeQty(db, 7), 40);
  const dozens = search(db, 'uom.uom').find((u) => u.name === 'Dozens').id;
  // Odoo compares the move's product_qty: 3 dozen (36) come from stock, 4 dozen (48) are bought.
  assert.equal(routeAction(db, read(db, 'product', 7), { product_id: 7, qty: 3, uom_id: dozens }), 'stock');
  assert.equal(routeAction(db, read(db, 'product', 7), { product_id: 7, qty: 4, uom_id: dozens }), 'mto_buy');
  const sale = confirmSale(db, [{ product_id: 7, qty: 4, uom_id: dozens, price_unit: 5, tax: 0 }]);
  assert.equal(read(sale.db, 'sale.order', sale.id).order_line[0].procurement_route, 'mto_buy');
  // The rule takes from a shelf: only what is free there counts, not the rest of the stock.
  let shelf;
  ({ db, id: shelf } = create(db, 'stock.location', { name: 'WH/Stock/Reserve', parent_id: wh.lot_stock_id, usage: 'internal', company_id: 1 }));
  db = create(db, 'stock.quant', { product_id: 7, location_id: shelf, quantity: 5, company_id: 1 }).db;
  db = write(db, 'stock.rule', wh.mto_pull_id, { location_src_id: shelf });
  assert.equal(freeQtyAt(db, 7, { company: 1, locationId: shelf }), 5);
  assert.equal(routeAction(db, read(db, 'product', 7), { product_id: 7, qty: 5 }), 'stock');
  assert.equal(routeAction(db, read(db, 'product', 7), { product_id: 7, qty: 6 }), 'mto_buy', 'more than the shelf holds');
  // Another company's stock is not this one's.
  assert.equal(freeQtyAt(db, 7, { company: 2 }), 0);
  assert.equal(freeQtyAt(db, 7, { company: 2, locationId: shelf }), 0);
});

test('a new reordering rule manufactures or buys as the product routes say', () => {
  const db = seed();
  assert.equal(defaultRuleRoute(db, read(db, 'product', 2), true), 'manufacture');
  assert.equal(defaultRuleRoute(db, read(db, 'product', 4), true), 'buy', 'Buy on the product wins over its bill of materials');
  assert.equal(defaultRuleRoute(db, { ...read(db, 'product', 4), route_ids: [] }, true), 'manufacture');
});
