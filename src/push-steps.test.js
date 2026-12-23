// Push steps created only once the step before is done (Odoo 20 stock.move _action_done → _push_apply).
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { createChain, ensureWarehouseLocations, planTransferChains, resupplyTransfer, warehouseStepPath } from './models/warehouse.js';
import { routeRules } from './models/stock-rules.js';
import { returnPicking } from './models/picking.js';
import { pushedFeeding } from './models/push-steps.js';
import { collectForecastFlows, forecastScope } from './models/stock-forecast-flows.js';
import { getForecast } from './models/orderpoint-forecast.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';

const run = (db, model, id, label, ...args) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...args).db;
const validate = (db, id, options = {}) => run(db, 'stock.picking', id, 'Validate', undefined, options);
const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH');
const locName = (db, id) => read(db, 'stock.location', id)?.name ?? null;
const typeName = (db, id) => read(db, 'stock.picking.type', id)?.name ?? null;
const configured = (vals) => {
  const db = seed();
  return write(db, 'stock.warehouse', mainWh(db).id, vals);
};
const pickings = (db, key, id) => search(db, 'stock.picking').filter((p) => p[key] === id).sort((a, b) => a.id - b.id);
/** [source, destination, operation type, state, quantities] of each transfer. */
const shape = (db, list) => list.map((p) => [locName(db, p.location_id), locName(db, p.location_dest_id), typeName(db, p.picking_type_id), p.state, p.move_ids.map((m) => m.qty)]);
const confirmPurchase = (db, lines, vals = {}) => {
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: lines, ...vals });
  return { db: run(po.db, 'purchase.order', po.id, 'Confirm Order'), id: po.id };
};
const confirmSale = (db, lines, vals = {}) => {
  const so = create(db, 'sale.order', { partner_id: 1, order_line: lines, ...vals });
  return { db: run(so.db, 'sale.order', so.id, 'Confirm'), id: so.id };
};
const setRules = (db, routeId, vals) => routeRules(db, routeId).reduce((acc, r) => write(acc, 'stock.rule', r.id, typeof vals === 'function' ? vals(r) : vals), db);
const quantAt = (db, productId, locationId) => search(db, 'stock.quant').filter((q) => q.product_id === productId && q.location_id === locationId).reduce((s, q) => s + Number(q.quantity), 0);
const doneQuantities = (db, id, quantities) => {
  const p = read(db, 'stock.picking', id);
  return write(db, 'stock.picking', id, { move_ids: p.move_ids.map((m, i) => ({ ...m, quantity: quantities[i] })) });
};

test('a two-step receipt: confirming the order makes only the receipt; validating it pushes the storage step', () => {
  const db0 = configured({ reception_steps: 'two_steps' });
  const wh = mainWh(db0);
  let { db, id } = confirmPurchase(db0, [{ product_id: 7, qty: 5, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(db, 'purchase_id', id);
  assert.deepEqual(shape(db, pickings(db, 'purchase_id', id)), [['Vendors', 'WH/Input', 'Receipts', 'ready', [5]]]);
  assert.equal(receipt.forecasted_location_id, wh.lot_stock_id, 'the receipt knows its goods are needed in stock');
  db = validate(db, receipt.id);
  const list = pickings(db, 'purchase_id', id);
  assert.deepEqual(shape(db, list), [['Vendors', 'WH/Input', 'Receipts', 'done', [5]], ['WH/Input', 'WH/Stock', 'Storage', 'ready', [5]]]);
  const storage = list[1];
  assert.equal(storage.move_orig_picking_id, receipt.id);
  assert.equal(storage.warehouse_route, true);
  assert.equal(storage.partner_id, receipt.partner_id);
  assert.equal(storage.origin, receipt.origin);
  assert.equal(storage.scheduled_date, today(), 'due the rule delay (none) after the validation');
  assert.equal(storage.forecasted_location_id, undefined, 'the storage step goes where the goods are needed');
  assert.equal(quantAt(db, 7, wh.wh_input_stock_loc_id), 5);
  db = validate(db, storage.id);
  assert.equal(quantAt(db, 7, wh.lot_stock_id) - quantAt(db0, 7, wh.lot_stock_id), 5);
  assert.equal(pickings(db, 'purchase_id', id).length, 2, 'stock has no push rule: nothing more');
});

test('a three-step receipt pushes quality control, then storage, each from the step before', () => {
  let { db, id } = confirmPurchase(configured({ reception_steps: 'three_steps' }), [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }]);
  for (let i = 0; i < 3; i += 1) db = validate(db, pickings(db, 'purchase_id', id).find((p) => p.state === 'ready').id);
  const list = pickings(db, 'purchase_id', id);
  assert.deepEqual(shape(db, list), [
    ['Vendors', 'WH/Input', 'Receipts', 'done', [3]], ['WH/Input', 'WH/Quality Control', 'Quality Control', 'done', [3]],
    ['WH/Quality Control', 'WH/Stock', 'Storage', 'done', [3]],
  ]);
  assert.deepEqual(list.map((p) => p.move_orig_picking_id ?? null), [null, list[0].id, list[1].id]);
  assert.deepEqual(list.map((p) => locName(db, p.forecasted_location_id)), ['WH/Stock', 'WH/Stock', null]);
});

test('a partial receipt pushes what arrived; its backorder pushes the rest into the open step, or a new one once that is done', () => {
  let { db, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 10, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(db, 'purchase_id', id);
  db = validate(doneQuantities(db, receipt.id, [4]), receipt.id, { backorder: true });
  let list = pickings(db, 'purchase_id', id);
  assert.deepEqual(shape(db, list), [['Vendors', 'WH/Input', 'Receipts', 'done', [4]], ['Vendors', 'WH/Input', 'Receipts', 'ready', [6]], ['WH/Input', 'WH/Stock', 'Storage', 'ready', [4]]]);
  const [, backorder, storage] = list;
  assert.equal(backorder.backorder_id, receipt.id);
  assert.equal(backorder.forecasted_location_id, receipt.forecasted_location_id, 'the backorder keeps where its goods are needed');
  // Odoo _assign_picking: the pushed move joins the open storage step of the same order.
  db = validate(doneQuantities(db, backorder.id, [2]), backorder.id, { backorder: true });
  list = pickings(db, 'purchase_id', id);
  assert.deepEqual(shape(db, list).at(2), ['WH/Input', 'WH/Stock', 'Storage', 'ready', [4, 2]]);
  db = validate(db, storage.id);
  const last = pickings(db, 'purchase_id', id).find((p) => p.backorder_id === backorder.id);
  db = validate(db, last.id);
  list = pickings(db, 'purchase_id', id);
  assert.deepEqual(shape(db, list).slice(2), [['WH/Input', 'WH/Stock', 'Storage', 'done', [4, 2]], ['Vendors', 'WH/Input', 'Receipts', 'done', [4]], ['WH/Input', 'WH/Stock', 'Storage', 'ready', [4]]]);
  assert.equal(list.at(-1).move_orig_picking_id, last.id);
});

test('a push rule delay dates the pushed step that many days after the validation', () => {
  let db = configured({ reception_steps: 'two_steps' });
  db = setRules(db, mainWh(db).reception_route_id, (r) => (r.action === 'push' ? { delay: 3 } : {}));
  let id;
  ({ db, id } = confirmPurchase(db, [{ product_id: 7, qty: 1, price_unit: 10, tax: 0, date_planned: '2030-01-10' }], { date_planned: '2030-01-10' }));
  const [receipt] = pickings(db, 'purchase_id', id);
  assert.equal(receipt.scheduled_date, '2030-01-10');
  db = validate(db, receipt.id, { date: '2030-01-12' });
  const storage = pickings(db, 'purchase_id', id)[1];
  assert.equal(storage.scheduled_date, addDays(read(db, 'stock.picking', receipt.id).date_done, 3));
  assert.deepEqual(storage.move_ids.map((m) => m.date), [storage.scheduled_date]);
});

test('an automatic push rule adds no step: the done goods go on to its destination; a manual one adds the next step', () => {
  let db = configured({ reception_steps: 'three_steps' });
  const wh = mainWh(db);
  db = setRules(db, wh.reception_route_id, (r) => (r.location_dest_id === wh.wh_qc_stock_loc_id ? { auto: 'transparent' } : {}));
  let id;
  ({ db, id } = confirmPurchase(db, [{ product_id: 7, qty: 2, price_unit: 10, tax: 0 }]));
  const [receipt] = pickings(db, 'purchase_id', id);
  assert.equal(receipt.location_dest_id, wh.wh_input_stock_loc_id, 'the receipt goes to its operation type destination');
  db = validate(db, receipt.id);
  const done = read(db, 'stock.picking', receipt.id);
  assert.equal(done.location_dest_id, wh.wh_qc_stock_loc_id, 'the done receipt moved on to quality control');
  assert.deepEqual(done.move_ids.map((m) => m.location_dest_id ?? null), [null]);
  assert.equal(quantAt(db, 7, wh.wh_input_stock_loc_id), 0);
  assert.equal(quantAt(db, 7, wh.wh_qc_stock_loc_id), 2);
  assert.deepEqual(shape(db, pickings(db, 'purchase_id', id)).slice(1), [['WH/Quality Control', 'WH/Stock', 'Storage', 'ready', [2]]], 'the manual rule from there adds storage');
});

test('a pick, pack and ship delivery: the sale creates the pick, each validation pushes the next step, the ship delivers', () => {
  let db = configured({ delivery_steps: 'pick_pack_ship' });
  const wh = mainWh(db);
  let id;
  ({ db, id } = confirmSale(db, [{ product_id: 7, qty: 2, price_unit: 5, tax: 0 }]));
  assert.deepEqual(shape(db, pickings(db, 'sale_id', id)), [['WH/Stock', 'WH/Packing Zone', 'Pick', 'ready', [2]]]);
  const customers = search(db, 'stock.location').find((l) => l.usage === 'customer').id;
  assert.equal(pickings(db, 'sale_id', id)[0].forecasted_location_id, customers);
  for (let i = 0; i < 3; i += 1) db = validate(db, pickings(db, 'sale_id', id).find((p) => p.state === 'ready').id);
  const list = pickings(db, 'sale_id', id);
  assert.deepEqual(shape(db, list), [
    ['WH/Stock', 'WH/Packing Zone', 'Pick', 'done', [2]], ['WH/Packing Zone', 'WH/Output', 'Pack', 'done', [2]], ['WH/Output', 'Customers', 'Delivery Orders', 'done', [2]],
  ]);
  assert.deepEqual(list.map((p) => p.picking_type), ['internal', 'internal', 'outgoing']);
  assert.equal(read(db, 'sale.order', id).order_line[0].qty_delivered, 2);
  assert.equal(quantAt(db, 7, wh.wh_output_stock_loc_id), 0);
});

test('a resupply through transit: the supplier ship step is pushed and the receipt from transit waits for it', () => {
  let db = configured({ reception_steps: 'two_steps' });
  let depot;
  ({ db, id: depot } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1, delivery_steps: 'pick_ship' }));
  db = ensureWarehouseLocations(db, depot);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [depot] });
  const dep = read(db, 'stock.warehouse', depot);
  const vendors = search(db, 'stock.location').find((l) => l.usage === 'supplier').id;
  const stocked = create(db, 'stock.picking', { picking_type: 'incoming', location_id: vendors, location_dest_id: dep.lot_stock_id, move_ids: [{ product_id: 7, qty: 5 }], state: 'ready', company_id: 1 });
  db = validate(stocked.db, stocked.id);
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = resupplyTransfer(db, depot, mainWh(db).id, [{ product_id: 7, qty: 2 }]);
  const made = () => search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  assert.deepEqual(shape(db, made()), [['DEP/Stock', 'DEP/Output', 'Pick', 'ready', [2]], ['Inter-warehouse transit', 'WH/Input', 'Receipts', 'waiting', [2]]]);
  const [pick, receipt] = made();
  assert.equal(receipt.move_orig_picking_id, pick.id);
  assert.equal(read(db, 'stock.picking', receipt.id).display_state, 'waiting_another');
  db = validate(db, pick.id);
  assert.equal(read(db, 'stock.picking', receipt.id).display_state, 'waiting_another', 'it now waits for the ship step');
  const ship = made().find((p) => p.move_orig_picking_id === pick.id);
  assert.deepEqual(shape(db, [ship]), [['DEP/Output', 'Inter-warehouse transit', 'Delivery Orders', 'ready', [2]]]);
  assert.equal(ship.picking_type, 'internal', 'transit stock stays company stock: an internal step');
  assert.equal(read(db, 'stock.picking', receipt.id).move_orig_picking_id, ship.id, 'the receipt now waits for the pushed ship step');
  db = validate(db, ship.id);
  assert.equal(read(db, 'stock.picking', receipt.id).state, 'ready');
  db = validate(db, receipt.id);
  db = validate(db, made().find((p) => p.state === 'ready').id);
  assert.deepEqual(shape(db, made()).map((s) => [s[0], s[1], s[3]]), [
    ['DEP/Stock', 'DEP/Output', 'done'], ['Inter-warehouse transit', 'WH/Input', 'done'], ['DEP/Output', 'Inter-warehouse transit', 'done'], ['WH/Input', 'WH/Stock', 'done'],
  ]);
  assert.equal(quantAt(db, 7, mainWh(db).lot_stock_id) >= 2, true);
});

test('a partial supplier pick: its backorder gets its own receipt from transit, each pushed ship step feeds its own receipt', () => {
  let db = configured({});
  let depot;
  ({ db, id: depot } = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1, delivery_steps: 'pick_ship' }));
  db = ensureWarehouseLocations(db, depot);
  db = write(db, 'stock.warehouse', mainWh(db).id, { resupply_wh_ids: [depot] });
  const dep = read(db, 'stock.warehouse', depot);
  const vendors = search(db, 'stock.location').find((l) => l.usage === 'supplier').id;
  const stocked = create(db, 'stock.picking', { picking_type: 'incoming', location_id: vendors, location_dest_id: dep.lot_stock_id, move_ids: [{ product_id: 7, qty: 10 }], state: 'ready', company_id: 1 });
  db = validate(stocked.db, stocked.id);
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = resupplyTransfer(db, depot, mainWh(db).id, [{ product_id: 7, qty: 6 }]);
  const made = () => search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  const [pick, receipt] = made();
  db = validate(doneQuantities(db, pick.id, [4]), pick.id, { backorder: true });
  const ship = made().find((p) => p.move_orig_picking_id === pick.id && p.location_id === dep.wh_output_stock_loc_id);
  const pickBo = made().find((p) => p.backorder_id === pick.id);
  const receiptBo = made().find((p) => p.move_orig_picking_id === pickBo.id);
  assert.deepEqual(read(db, 'stock.picking', receipt.id).move_ids.map((m) => m.qty), [4]);
  assert.equal(read(db, 'stock.picking', receipt.id).move_orig_picking_id, ship.id);
  assert.deepEqual(receiptBo.move_ids.map((m) => m.qty), [2]);
  db = validate(db, ship.id);
  db = validate(db, receipt.id);
  db = validate(db, pickBo.id);
  const ship2 = made().find((p) => p.move_orig_picking_id === pickBo.id && p.id !== receiptBo.id);
  assert.equal(read(db, 'stock.picking', receiptBo.id).move_orig_picking_id, ship2.id);
  db = validate(db, ship2.id);
  db = validate(db, receiptBo.id);
  assert.equal(made().every((p) => p.state === 'done'), true);
  assert.equal(quantAt(db, 7, mainWh(db).lot_stock_id) - quantAt(stocked.db, 7, mainWh(db).lot_stock_id), 6);
});

test('a chain created up front, before steps were pushed, still releases its waiting steps and pushes nothing more', () => {
  let db = ensureWarehouseLocations(configured({ reception_steps: 'two_steps' }), 1);
  const wh = mainWh(db);
  const path = warehouseStepPath(db, wh, 'incoming');
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = createChain(db, [
    { warehouse_id: wh.id, location_id: path[0], location_dest_id: path[1], picking_type: 'incoming', picking_type_id: wh.in_type_id, move_ids: [{ product_id: 7, qty: 3 }] },
    { warehouse_id: wh.id, location_id: path[1], location_dest_id: path[2], picking_type: 'internal', picking_type_id: wh.store_type_id, move_ids: [{ product_id: 7, qty: 3 }] },
  ], { partner_id: 2, origin: 'OLD' });
  const made = () => search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  const [receipt, storage] = made();
  db = validate(doneQuantities(db, receipt.id, [1]), receipt.id, { backorder: true });
  assert.equal(read(db, 'stock.picking', storage.id).state, 'ready');
  assert.deepEqual(read(db, 'stock.picking', storage.id).move_ids.map((m) => m.qty), [1]);
  assert.equal(made().filter((p) => p.location_id === path[1]).length, 2, 'the backorder gets its copy of the old later step, no pushed one');
  const bo = made().find((p) => p.backorder_id === receipt.id);
  db = validate(db, bo.id);
  db = validate(db, storage.id);
  const copy = made().find((p) => p.move_orig_picking_id === bo.id);
  db = validate(db, copy.id);
  assert.equal(made().length, 4);
  assert.equal(made().every((p) => p.state === 'done'), true);
});

test('a receipt cancelled before it is validated leaves nothing waiting; a return is not pushed on', () => {
  let { db, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 2, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(db, 'purchase_id', id);
  const cancelled = run(db, 'stock.picking', receipt.id, 'Cancel');
  assert.deepEqual(shape(cancelled, pickings(cancelled, 'purchase_id', id)), [['Vendors', 'WH/Input', 'Receipts', 'cancel', [2]]]);
  db = validate(db, receipt.id);
  const storage = pickings(db, 'purchase_id', id)[1];
  const unreceived = run(db, 'stock.picking', storage.id, 'Cancel');
  assert.equal(read(unreceived, 'stock.picking', receipt.id).state, 'done');
  // A return of the storage step brings the goods back to Input; the Input push rule does not send them on again.
  db = validate(db, storage.id);
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  let ret;
  ({ db, id: ret } = returnPicking(db, read(db, 'stock.picking', storage.id)));
  assert.equal(read(db, 'stock.picking', ret).return_of, storage.id);
  assert.equal(read(db, 'stock.picking', ret).location_dest_id, mainWh(db).wh_input_stock_loc_id);
  db = validate(db, ret);
  assert.equal(search(db, 'stock.picking').filter((p) => !known.has(p.id)).length, 1, 'no step pushed after the return');
});

test('a receipt made by hand into Input is pushed on to stock like a routed one', () => {
  let db = ensureWarehouseLocations(configured({ reception_steps: 'two_steps' }), 1);
  const wh = mainWh(db);
  const vendors = search(db, 'stock.location').find((l) => l.usage === 'supplier').id;
  const p = create(db, 'stock.picking', { picking_type: 'incoming', picking_type_id: wh.in_type_id, location_id: vendors, location_dest_id: wh.wh_input_stock_loc_id, move_ids: [{ product_id: 7, qty: 1 }], state: 'ready', company_id: 1 });
  db = validate(p.db, p.id);
  const next = search(db, 'stock.picking').filter((x) => x.move_orig_picking_id === p.id);
  assert.deepEqual(shape(db, next), [['WH/Input', 'WH/Stock', 'Storage', 'ready', [1]]]);
  assert.equal(next[0].sale_id ?? null, null);
});

test('forecasts count an open step where its goods are needed: the receipt into stock, the pick out to the customer', () => {
  let db = configured({ reception_steps: 'two_steps', delivery_steps: 'pick_ship' });
  const wh = mainWh(db);
  let po;
  ({ db, id: po } = confirmPurchase(db, [{ product_id: 7, qty: 5, price_unit: 10, tax: 0 }]));
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: 7, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 0, product_max_qty: 0, company_id: 1 });
  db = op.db;
  const before = getForecast(db, read(db, 'stock.warehouse.orderpoint', op.id));
  const withoutReceipt = getForecast(run(db, 'stock.picking', pickings(db, 'purchase_id', po)[0].id, 'Cancel'), read(db, 'stock.warehouse.orderpoint', op.id));
  assert.equal(before - withoutReceipt, 5, 'the open receipt into Input already counts for the stock location rule');
  const validated = validate(db, pickings(db, 'purchase_id', po)[0].id);
  assert.equal(getForecast(validated, read(validated, 'stock.warehouse.orderpoint', op.id)), before, 'counted once: the receipt, then its storage step');
  let so;
  ({ db, id: so } = confirmSale(db, [{ product_id: 7, qty: 2, price_unit: 5, tax: 0 }]));
  const { demands } = collectForecastFlows(db, 7, 1, forecastScope(db, 1, wh.id));
  const pick = pickings(db, 'sale_id', so)[0];
  assert.deepEqual(demands.filter((d) => d.kind === 'picking' && d.id === pick.id).map((d) => d.qty), [2], 'the pick is the warehouse demand while the ship step does not exist yet');
});

const KEEPER = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };

test('on sync, a receipt validated by the client with its pushed storage step, and that step validated too, are accepted', () => {
  let { db: base, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(base, 'purchase_id', id);
  let client = validate(base, receipt.id);
  const storage = pickings(client, 'purchase_id', id)[1];
  let server = applyDiff(base, diffDb(base, client), KEEPER);
  assert.deepEqual(shape(server, pickings(server, 'purchase_id', id)), shape(client, pickings(client, 'purchase_id', id)));
  client = validate(server, storage.id);
  server = applyDiff(server, diffDb(server, client), KEEPER);
  assert.equal(read(server, 'stock.picking', storage.id).state, 'done');
  // Both steps in one diff.
  ({ db: base, id } = confirmPurchase(server, [{ product_id: 7, qty: 2, price_unit: 10, tax: 0 }]));
  const [second] = pickings(base, 'purchase_id', id);
  client = validate(base, second.id);
  client = validate(client, pickings(client, 'purchase_id', id)[1].id);
  server = applyDiff(base, diffDb(base, client), KEEPER);
  assert.deepEqual(shape(server, pickings(server, 'purchase_id', id)), [['Vendors', 'WH/Input', 'Receipts', 'done', [2]], ['WH/Input', 'WH/Stock', 'Storage', 'done', [2]]]);
});

test('the planner keeps the pull steps and checks that the push rules carry the goods on; a broken chain takes the fixed path', () => {
  let db = ensureWarehouseLocations(configured({ reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' }), 1);
  const wh = mainWh(db);
  const [incoming] = planTransferChains(db, wh.id, 'incoming', [{ product_id: 7, qty: 1 }]);
  assert.deepEqual(incoming.map((s) => [locName(db, s.location_id), locName(db, s.location_dest_id), locName(db, s.forecasted_location_id)]), [['Vendors', 'WH/Input', 'WH/Stock']]);
  const [outgoing] = planTransferChains(db, wh.id, 'outgoing', [{ product_id: 7, qty: 1 }]);
  assert.deepEqual(outgoing.map((s) => [locName(db, s.location_id), locName(db, s.location_dest_id), locName(db, s.forecasted_location_id)]), [['WH/Stock', 'WH/Packing Zone', 'Customers']]);
  // Without the Quality Control → Stock push rule the rules leave the goods short of stock: the fixed steps, all up front.
  db = setRules(db, wh.reception_route_id, (r) => (r.location_src_id === wh.wh_qc_stock_loc_id ? { active: false } : {}));
  const [fixed] = planTransferChains(db, wh.id, 'incoming', [{ product_id: 7, qty: 1 }]);
  assert.deepEqual(fixed.map((s) => [locName(db, s.location_id), locName(db, s.location_dest_id)]), [['Vendors', 'WH/Input'], ['WH/Input', 'WH/Quality Control'], ['WH/Quality Control', 'WH/Stock']]);
});

test('a later step made up front and cancelled stops the push, as Odoo skips a move whose next move exists in any state', () => {
  let db = ensureWarehouseLocations(configured({ reception_steps: 'two_steps' }), 1);
  const wh = mainWh(db);
  const path = warehouseStepPath(db, wh, 'incoming');
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = createChain(db, [
    { warehouse_id: wh.id, location_id: path[0], location_dest_id: path[1], picking_type: 'incoming', picking_type_id: wh.in_type_id, move_ids: [{ product_id: 7, qty: 2 }] },
    { warehouse_id: wh.id, location_id: path[1], location_dest_id: path[2], picking_type: 'internal', picking_type_id: wh.store_type_id, move_ids: [{ product_id: 7, qty: 2 }] },
  ], { partner_id: 2, origin: 'OLD' });
  const [receipt, storage] = search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  db = run(db, 'stock.picking', storage.id, 'Cancel');
  db = validate(db, receipt.id);
  assert.deepEqual(search(db, 'stock.picking').filter((p) => !known.has(p.id)).map((p) => p.state), ['done', 'cancel']);
});

test('the pushed step keeps the order links, the carrier and the reordering rule of the step before', () => {
  let db = configured({ delivery_steps: 'pick_ship' });
  const carrier = search(db, 'delivery.carrier')[0];
  let id;
  ({ db, id } = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }], carrier ? { carrier_id: carrier.id } : {}));
  const [pick] = pickings(db, 'sale_id', id);
  db = validate(db, pick.id);
  const ship = pickings(db, 'sale_id', id).find((p) => p.move_orig_picking_id === pick.id);
  assert.deepEqual([ship.sale_id, ship.partner_id, ship.origin, ship.carrier_id ?? null, ship.company_id],
    [id, pick.partner_id, pick.origin, pick.carrier_id ?? null, pick.company_id ?? 1]);
  assert.deepEqual(ship.move_ids.map((m) => [m.product_id, m.qty, m.so_line]), [[7, 1, 0]]);
});

test('on sync, a pick, pack and ship delivery validated step by step, or all in one diff, matches the server replay', () => {
  let { db: server, id } = confirmSale(configured({ delivery_steps: 'pick_pack_ship' }), [{ product_id: 7, qty: 2, price_unit: 5, tax: 0 }]);
  for (let i = 0; i < 3; i += 1) {
    const ready = pickings(server, 'sale_id', id).find((p) => p.state === 'ready');
    server = applyDiff(server, diffDb(server, validate(server, ready.id)), KEEPER);
  }
  assert.deepEqual(pickings(server, 'sale_id', id).map((p) => p.state), ['done', 'done', 'done']);
  assert.equal(read(server, 'sale.order', id).order_line[0].qty_delivered, 2);
  let base;
  ({ db: base, id } = confirmSale(server, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }]));
  let client = base;
  for (let i = 0; i < 3; i += 1) client = validate(client, pickings(client, 'sale_id', id).find((p) => p.state === 'ready').id);
  server = applyDiff(base, diffDb(base, client), KEEPER);
  assert.deepEqual(shape(server, pickings(server, 'sale_id', id)), shape(client, pickings(client, 'sale_id', id)));
  assert.equal(read(server, 'sale.order', id).order_line[0].qty_delivered, 1);
});

test('a two-step receipt whose storage rule is automatic: one receipt, its goods end in stock, no step added', () => {
  let db = configured({ reception_steps: 'two_steps' });
  const wh = mainWh(db);
  db = setRules(db, wh.reception_route_id, (r) => (r.action === 'push' ? { auto: 'transparent' } : {}));
  let id;
  ({ db, id } = confirmPurchase(db, [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }]));
  assert.deepEqual(shape(db, pickings(db, 'purchase_id', id)), [['Vendors', 'WH/Input', 'Receipts', 'ready', [3]]], 'the rules still serve the order');
  const before = quantAt(db, 7, wh.lot_stock_id);
  db = validate(db, pickings(db, 'purchase_id', id)[0].id);
  assert.deepEqual(shape(db, pickings(db, 'purchase_id', id)), [['Vendors', 'WH/Stock', 'Receipts', 'done', [3]]]);
  assert.equal(quantAt(db, 7, wh.lot_stock_id) - before, 3);
});

test('on sync, a validation whose pushed step is left out, or brought for less, is refused', () => {
  const { db: base, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(base, 'purchase_id', id);
  const client = validate(base, receipt.id);
  const storage = pickings(client, 'purchase_id', id)[1];
  const without = { ...client, records: { ...client.records, 'stock.picking': client.records['stock.picking'].filter((p) => p.id !== storage.id) } };
  assert.throws(() => applyDiff(base, diffDb(base, without), KEEPER), /synced without the next step its push rules create/);
  const less = write(client, 'stock.picking', storage.id, { move_ids: storage.move_ids.map((m) => ({ ...m, qty: 1 })) });
  assert.throws(() => applyDiff(base, diffDb(base, less), KEEPER), /synced without the next step its push rules create/);
  // Cancelled by the user in the same diff, the pushed step was still brought.
  const cancelled = run(client, 'stock.picking', storage.id, 'Cancel');
  const server = applyDiff(base, diffDb(base, cancelled), KEEPER);
  assert.equal(read(server, 'stock.picking', storage.id).state, 'cancel');
});

test('a line no later step takes is pushed on, while the later step made up front still takes its own line', () => {
  let db = ensureWarehouseLocations(configured({ reception_steps: 'two_steps' }), 1);
  const wh = mainWh(db);
  const path = warehouseStepPath(db, wh, 'incoming');
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = createChain(db, [
    { warehouse_id: wh.id, location_id: path[0], location_dest_id: path[1], picking_type: 'incoming', picking_type_id: wh.in_type_id, move_ids: [{ product_id: 7, qty: 2 }] },
    { warehouse_id: wh.id, location_id: path[1], location_dest_id: path[2], picking_type: 'internal', picking_type_id: wh.store_type_id, move_ids: [{ product_id: 7, qty: 2 }] },
  ], { partner_id: 2, origin: 'OLD' });
  const made = () => search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  const [receipt, storage] = made();
  // A second product added to the receipt by hand: no later step asked for it (in Odoo its move has no next move).
  db = write(db, 'stock.picking', receipt.id, { move_ids: [...receipt.move_ids, { product_id: 8, qty: 1 }] });
  db = validate(db, receipt.id);
  assert.deepEqual(read(db, 'stock.picking', storage.id).move_ids.map((m) => [m.product_id, m.qty]), [[7, 2]], 'the old step takes its own line only');
  assert.equal(read(db, 'stock.picking', storage.id).state, 'ready');
  const pushed = made().filter((p) => p.id !== storage.id && p.move_orig_picking_id === receipt.id);
  assert.deepEqual(shape(db, pushed), [['WH/Input', 'WH/Stock', 'Storage', 'ready', [1]]]);
  assert.deepEqual(pushed[0].move_ids.map((m) => m.product_id), [8]);
});

test('pushed moves never join a step that still waits for an undone transfer of the same order', () => {
  let db = ensureWarehouseLocations(configured({ delivery_steps: 'pick_ship' }), 1);
  const wh = mainWh(db);
  let id;
  ({ db, id } = confirmSale(db, [{ product_id: 7, qty: 1, price_unit: 5, tax: 0 }]));
  const [pick] = pickings(db, 'sale_id', id);
  const path = warehouseStepPath(db, wh, 'outgoing');
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  // A chain of the same sale made up front, before steps were pushed: its delivery waits for its own pick.
  db = createChain(db, [
    { warehouse_id: wh.id, location_id: path[0], location_dest_id: path[1], picking_type: 'internal', picking_type_id: wh.pick_type_id, move_ids: [{ product_id: 7, qty: 2, so_line: 0 }] },
    { warehouse_id: wh.id, location_id: path[1], location_dest_id: path[2], picking_type: 'outgoing', picking_type_id: wh.out_type_id, move_ids: [{ product_id: 7, qty: 2, so_line: 0 }] },
  ], { partner_id: pick.partner_id, origin: pick.origin, sale_id: id, company_id: 1 });
  const [oldPick, oldShip] = search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  db = validate(db, pick.id);
  const ship = pickings(db, 'sale_id', id).find((p) => p.move_orig_picking_id === pick.id);
  assert.notEqual(ship.id, oldShip.id, 'the pushed delivery is a transfer of its own');
  assert.deepEqual(ship.move_ids.map((m) => m.qty), [1]);
  assert.deepEqual(read(db, 'stock.picking', oldShip.id).move_ids.map((m) => m.qty), [2]);
  assert.equal(read(db, 'stock.picking', oldShip.id).state, 'waiting');
  db = validate(db, oldPick.id);
  assert.deepEqual(read(db, 'stock.picking', oldShip.id).move_ids.map((m) => m.qty), [2]);
  assert.deepEqual(read(db, 'stock.picking', ship.id).move_ids.map((m) => m.qty), [1], 'the pushed demand is still there');
});

test('a waiting step no pushed transfer feeds is released from the step before, not tied to an unrelated push', () => {
  let db = ensureWarehouseLocations(configured({ delivery_steps: 'pick_ship', reception_steps: 'two_steps' }), 1);
  const wh = mainWh(db);
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  // A pick whose waiting later step starts somewhere the pick does not bring the goods (the input), so it takes none.
  db = createChain(db, [
    { warehouse_id: wh.id, location_id: wh.lot_stock_id, location_dest_id: wh.wh_output_stock_loc_id, picking_type: 'internal', picking_type_id: wh.pick_type_id, move_ids: [{ product_id: 7, qty: 1 }] },
    { warehouse_id: wh.id, location_id: wh.wh_input_stock_loc_id, location_dest_id: wh.lot_stock_id, picking_type: 'internal', picking_type_id: wh.store_type_id, move_ids: [{ product_id: 7, qty: 1 }] },
  ], { partner_id: 1, origin: 'MIXED', company_id: 1 });
  const made = () => search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  const [pick, later] = made();
  db = validate(db, pick.id);
  const pushed = made().filter((p) => p.move_orig_picking_id === pick.id && p.id !== later.id);
  assert.deepEqual(shape(db, pushed), [['WH/Output', 'Customers', 'Delivery Orders', 'ready', [1]]], 'the output push rule adds the delivery');
  const after = read(db, 'stock.picking', later.id);
  assert.equal(after.move_orig_picking_id, pick.id, 'the later step is not tied to the delivery');
  assert.equal(after.state, 'ready');
});

test('on sync, the pushed step must follow the validated transfer and bring its quantity; a step validated for less counts only once replayed', () => {
  const { db: base, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(base, 'purchase_id', id);
  const client = validate(base, receipt.id);
  const storage = pickings(client, 'purchase_id', id)[1];
  const refused = /synced without the next step its push rules create/;
  // An unrelated internal transfer created done, with a zero-quantity line where the storage step would go.
  const unrelated = { ...storage, move_orig_picking_id: null, purchase_id: null, warehouse_route: false, state: 'done', date_done: today(), move_ids: storage.move_ids.map((m) => ({ ...m, qty: 0 })) };
  const fakedDone = { ...client, records: { ...client.records, 'stock.picking': client.records['stock.picking'].map((p) => (p.id === storage.id ? unrelated : p)) } };
  assert.throws(() => applyDiff(base, diffDb(base, fakedDone), KEEPER), refused);
  // Not linked to the receipt, even for the full quantity, it does not count.
  const unlinked = write(client, 'stock.picking', storage.id, { move_orig_picking_id: null });
  assert.throws(() => applyDiff(base, diffDb(base, unlinked), KEEPER), refused);
  // Linked, but its moves bring nothing.
  const empty = write(client, 'stock.picking', storage.id, { move_ids: storage.move_ids.map((m) => ({ ...m, qty: 0 })) });
  assert.throws(() => applyDiff(base, diffDb(base, empty), KEEPER), refused);
  // Marked done for nothing: repeating its validation fails, so the diff is refused.
  const doneEmpty = write(client, 'stock.picking', storage.id, { state: 'done', date_done: today(), move_ids: storage.move_ids.map((m) => ({ ...m, qty: 0 })) });
  assert.throws(() => applyDiff(base, diffDb(base, doneEmpty), KEEPER));
  // Validated for less without a backorder in the same diff: the server repeats that validation, and accepts it.
  const less = validate(doneQuantities(client, storage.id, [1]), storage.id, { backorder: false });
  const server = applyDiff(base, diffDb(base, less), KEEPER);
  assert.deepEqual(shape(server, [read(server, 'stock.picking', storage.id)]), [['WH/Input', 'WH/Stock', 'Storage', 'done', [1]]]);
});

test('on sync, pushed moves that join the open step of the same order are accepted only for the pushed quantity', () => {
  let { db: base, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 10, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(base, 'purchase_id', id);
  base = validate(doneQuantities(base, receipt.id, [4]), receipt.id, { backorder: true });
  const [, backorder, storage] = pickings(base, 'purchase_id', id);
  const client = validate(doneQuantities(base, backorder.id, [2]), backorder.id, { backorder: true });
  assert.deepEqual(read(client, 'stock.picking', storage.id).move_ids.map((m) => m.qty), [4, 2]);
  const server = applyDiff(base, diffDb(base, client), KEEPER);
  assert.deepEqual(read(server, 'stock.picking', storage.id).move_ids.map((m) => m.qty), [4, 2]);
  const joined = read(client, 'stock.picking', storage.id);
  const zero = write(client, 'stock.picking', storage.id, { move_ids: joined.move_ids.map((m, i) => (i === 1 ? { ...m, qty: 0 } : m)) });
  assert.throws(() => applyDiff(base, diffDb(base, zero), KEEPER), /synced without the next step its push rules create/);
});

test('on sync, two receipts of one order validated in the same diff share the step the first one created', () => {
  const { db: base, id } = confirmPurchase(configured({ reception_steps: 'two_steps' }), [{ product_id: 7, qty: 10, price_unit: 10, tax: 0 }]);
  const [receipt] = pickings(base, 'purchase_id', id);
  let client = validate(doneQuantities(base, receipt.id, [4]), receipt.id, { backorder: true });
  const [, backorder, storage] = pickings(client, 'purchase_id', id);
  client = validate(client, backorder.id);
  assert.deepEqual(read(client, 'stock.picking', storage.id).move_ids.map((m) => m.qty), [4, 6]);
  const server = applyDiff(base, diffDb(base, client), KEEPER);
  assert.deepEqual(read(server, 'stock.picking', storage.id).move_ids.map((m) => m.qty), [4, 6]);
  // The second receipt's part cannot be left out.
  const short = write(client, 'stock.picking', storage.id, { move_ids: read(client, 'stock.picking', storage.id).move_ids.slice(0, 1) });
  assert.throws(() => applyDiff(base, diffDb(base, short), KEEPER), /synced without the next step its push rules create/);
});

test('on sync, an automatic push followed by a manual one still needs the manual step (routed and by hand)', () => {
  let db = configured({ reception_steps: 'three_steps' });
  const wh = mainWh(db);
  db = setRules(db, wh.reception_route_id, (r) => (r.location_dest_id === wh.wh_qc_stock_loc_id ? { auto: 'transparent' } : {}));
  const { db: ordered, id } = confirmPurchase(db, [{ product_id: 7, qty: 2, price_unit: 10, tax: 0 }]);
  const manual = create(ordered, 'stock.picking', { picking_type: 'incoming', picking_type_id: wh.in_type_id, partner_id: 2, company_id: 1, location_dest_id: wh.wh_input_stock_loc_id, state: 'ready', move_ids: [{ product_id: 8, qty: 2, quantity: 2 }] });
  for (const receiptId of [pickings(ordered, 'purchase_id', id)[0].id, manual.id]) {
    const client = validate(manual.db, receiptId);
    const storage = search(client, 'stock.picking').find((p) => p.move_orig_picking_id === receiptId);
    assert.deepEqual(shape(client, [storage]), [['WH/Quality Control', 'WH/Stock', 'Storage', 'ready', [2]]]);
    const server = applyDiff(manual.db, diffDb(manual.db, client), KEEPER);
    assert.equal(read(server, 'stock.picking', receiptId).location_dest_id, wh.wh_qc_stock_loc_id);
    const without = { ...client, records: { ...client.records, 'stock.picking': client.records['stock.picking'].filter((p) => p.id !== storage.id) } };
    assert.throws(() => applyDiff(manual.db, diffDb(manual.db, without), KEEPER), /synced without the next step its push rules create/);
  }
});

test('on sync, an internal transfer made by hand and its pushed step, both made and validated in one diff, are accepted', () => {
  const base = ensureWarehouseLocations(configured({ reception_steps: 'two_steps' }), 1);
  const wh = mainWh(base);
  const stocked = confirmPurchase(base, [{ product_id: 7, qty: 3, price_unit: 10, tax: 0 }]);
  let server = validate(stocked.db, pickings(stocked.db, 'purchase_id', stocked.id)[0].id);
  server = validate(server, pickings(server, 'purchase_id', stocked.id)[1].id);
  const made = create(server, 'stock.picking', { picking_type: 'internal', picking_type_id: wh.int_type_id, company_id: 1, location_id: wh.lot_stock_id, location_dest_id: wh.wh_input_stock_loc_id, state: 'ready', move_ids: [{ product_id: 7, qty: 2, quantity: 2 }] });
  let client = validate(made.db, made.id);
  const storage = search(client, 'stock.picking').find((p) => p.move_orig_picking_id === made.id);
  assert.deepEqual(shape(client, [storage]), [['WH/Input', 'WH/Stock', 'Storage', 'ready', [2]]]);
  client = validate(client, storage.id);
  const after = applyDiff(server, diffDb(server, client), KEEPER);
  assert.deepEqual([made.id, storage.id].map((pid) => read(after, 'stock.picking', pid).state), ['done', 'done']);
});

test('a line added by hand that no push rule takes on goes with the first later step made up front', () => {
  let db = ensureWarehouseLocations(configured({ reception_steps: 'two_steps' }), 1);
  const wh = mainWh(db);
  db = setRules(db, wh.reception_route_id, { active: false });
  const path = warehouseStepPath(db, wh, 'incoming');
  const known = new Set(search(db, 'stock.picking').map((p) => p.id));
  db = createChain(db, [
    { warehouse_id: wh.id, location_id: path[0], location_dest_id: path[1], picking_type: 'incoming', picking_type_id: wh.in_type_id, move_ids: [{ product_id: 7, qty: 2 }] },
    { warehouse_id: wh.id, location_id: path[1], location_dest_id: path[2], picking_type: 'internal', picking_type_id: wh.store_type_id, move_ids: [{ product_id: 7, qty: 2 }] },
  ], { partner_id: 2, origin: 'OLD' });
  const [receipt, storage] = search(db, 'stock.picking').filter((p) => !known.has(p.id)).sort((a, b) => a.id - b.id);
  db = write(db, 'stock.picking', receipt.id, { move_ids: [...receipt.move_ids, { product_id: 8, qty: 1 }] });
  db = validate(db, receipt.id);
  assert.deepEqual(read(db, 'stock.picking', storage.id).move_ids.map((m) => [m.product_id, m.qty]), [[7, 2], [8, 1]]);
});

test('a waiting step follows the pushed transfer of its own order line', () => {
  const db = ensureWarehouseLocations(configured({ delivery_steps: 'pick_ship' }), 1);
  const wh = mainWh(db);
  const at = (so_line, extra) => ({ picking_type: 'internal', company_id: 1, state: 'waiting', move_ids: [{ product_id: 7, qty: 1, ...(so_line == null ? {} : { so_line }) }], ...extra });
  const first = create(db, 'stock.picking', at(0, { location_id: wh.lot_stock_id, location_dest_id: wh.wh_output_stock_loc_id }));
  const second = create(first.db, 'stock.picking', at(1, { location_id: wh.lot_stock_id, location_dest_id: wh.wh_output_stock_loc_id }));
  const step = (so_line) => ({ location_id: wh.wh_output_stock_loc_id, move_ids: [{ product_id: 7, qty: 1, so_line }] });
  const ids = [first.id, second.id];
  assert.deepEqual([0, 1, 2, null].map((line) => pushedFeeding(second.db, ids, step(line))), [first.id, second.id, null, first.id]);
});
