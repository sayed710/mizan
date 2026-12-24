// Customer lead time and Security Lead Time for Sales (Odoo 20 sale / sale_stock), the Stock Rules Report (Odoo 20
// stock.rules.report and report.stock.report_stock_rule) and Exchange on a return to the vendor (Odoo 20 action_exchange).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { orderExpectedDate, saleProcurementDates } from './models/sale-lead-time.js';
import { ruleSymbols, stockRulesHref, stockRulesReport } from './models/stock-rules-report.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const press = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const run = (db, model, id, label, ...rest) => press(db, model, id, label, ...rest).db;
const sync = (base, next, opts = { isAdmin: false, author: 'Clerk' }) => applyDiff(base, diffDb(base, next), opts);
const delivery = (db, so) => search(db, 'stock.picking').find((p) => p.sale_id === so && p.picking_type === 'outgoing');

function goods(db, name, vals = {}) {
  const p = create(db, 'product', { name, type: 'goods', cost: 10, list_price: 20, qty_available: 0, sale_tax: 0, ...vals });
  const rec = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: p.id, qty: 50, quantity: 50 }] });
  return { db: run(rec.db, 'stock.picking', rec.id, 'Validate'), id: p.id };
}

function twoProducts() {
  const a = goods(seed(), 'Quick', { sale_delay: 3 });
  const b = goods(a.db, 'Slow', { sale_delay: 10 });
  return { db: b.db, quick: a.id, slow: b.id };
}

const sale = (db, lines, vals = {}) => create(db, 'sale.order', { partner_id: 1, order_line: lines.map((l) => ({ qty: 1, price_unit: 20, tax: 0, ...l })), ...vals });

// --- Customer lead time -------------------------------------------------------------------------------------------

test('a product brings its Delivery Time to the sale line; the line can change it', () => {
  const { db, slow } = twoProducts();
  const lines = models['sale.order'].fields.order_line;
  const filled = lines.onchange({ product_id: slow, qty: 1 }, 'product_id', db, { partner_id: 1 });
  assert.equal(filled.customer_lead, 10);
  assert.equal(models.product.fields.sale_delay.label, 'Delivery Time');
  assert.ok(models.product.form.groups.some((g) => g.includes('sale_delay')));
  assert.ok(models['sale.order'].form.groups.some((g) => g.includes('expected_date')));
});

test('expected date: the earliest line date when shipping as soon as possible, the latest when shipping at once', () => {
  const { db, quick, slow } = twoProducts();
  const so = sale(db, [{ product_id: quick }, { product_id: slow }]);
  assert.equal(read(so.db, 'sale.order', so.id).expected_date, addDays(today(), 3));
  const once = write(so.db, 'sale.order', so.id, { picking_policy: 'one' });
  assert.equal(read(once, 'sale.order', so.id).expected_date, addDays(today(), 10));
  // A line's own lead time wins over its product's, zero included.
  const own = write(so.db, 'sale.order', so.id, { order_line: read(so.db, 'sale.order', so.id).order_line.map((l, i) => (i === 0 ? { ...l, customer_lead: 0 } : l)) });
  assert.equal(read(own, 'sale.order', so.id).expected_date, today());
  // Services do not count; a cancelled order has none.
  const service = create(db, 'product', { name: 'Advice', type: 'service', list_price: 5 });
  const onlyService = sale(service.db, [{ product_id: service.id }]);
  assert.equal(read(onlyService.db, 'sale.order', onlyService.id).expected_date ?? null, null);
  assert.equal(orderExpectedDate(so.db, { ...read(so.db, 'sale.order', so.id), state: 'cancel' }), null);
  // A confirmed order counts from its order date.
  const confirmed = { ...read(so.db, 'sale.order', so.id), state: 'sale', date_order: '2026-01-10' };
  assert.equal(orderExpectedDate(so.db, confirmed), '2026-01-13');
});

test('confirming plans the delivery by the lead times: the transfer on the earliest, a later line on its own date', () => {
  const { db: db0, quick, slow } = twoProducts();
  const so = sale(db0, [{ product_id: quick }, { product_id: slow }]);
  const db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = delivery(db, so.id);
  assert.equal(del.scheduled_date, addDays(today(), 3));
  assert.deepEqual(del.move_ids.map((m) => [m.product_id, m.date ?? null]), [[quick, null], [slow, addDays(today(), 10)]]);
  assert.equal(del.date_deadline, addDays(today(), 3), 'without a promised date the deadline is the expected date');

  // Shipping all at once: every line is due on the latest date.
  const once = sale(db0, [{ product_id: quick }, { product_id: slow }], { picking_policy: 'one' });
  const onceDb = run(once.db, 'sale.order', once.id, 'Confirm');
  const onceDel = delivery(onceDb, once.id);
  assert.equal(onceDel.scheduled_date, addDays(today(), 10));
  assert.ok(onceDel.move_ids.every((m) => m.date == null));
});

test('no lead time anywhere keeps the delivery on the day of confirmation, with no dated moves', () => {
  const a = goods(seed(), 'Plain');
  const so = sale(a.db, [{ product_id: a.id, qty: 2 }]);
  const db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = delivery(db, so.id);
  assert.equal(del.scheduled_date, today());
  assert.ok(del.move_ids.every((m) => m.date == null));
});

test('Security Lead Time for Sales plans the delivery that many days before the promised date', () => {
  const { db: db0, quick, slow } = twoProducts();
  const promised = addDays(today(), 20);
  // The setting off: the days are not used.
  let db = write(db0, 'res.company', 1, { security_lead: 4 });
  let so = sale(db, [{ product_id: quick }, { product_id: slow }], { commitment_date: promised });
  let del = delivery(run(so.db, 'sale.order', so.id, 'Confirm'), so.id);
  assert.equal(del.scheduled_date, promised);
  assert.ok(del.move_ids.every((m) => m.date == null));

  db = write(db0, 'res.company', 1, { use_security_lead: true, security_lead: 4 });
  so = sale(db, [{ product_id: quick }, { product_id: slow }], { commitment_date: promised });
  const confirmed = run(so.db, 'sale.order', so.id, 'Confirm');
  del = delivery(confirmed, so.id);
  assert.equal(del.scheduled_date, addDays(promised, -4));
  assert.equal(del.date_deadline, promised, 'the deadline is the promised date');
  assert.ok(del.move_ids.every((m) => m.date == null), 'a promised date makes every line due the same day');

  // Without a promised date: the lines' expected dates, less the security days.
  const plain = sale(db, [{ product_id: quick }, { product_id: slow }]);
  const dates = saleProcurementDates(plain.db, read(plain.db, 'sale.order', plain.id));
  assert.equal(dates.scheduled, addDays(today(), -1));
  assert.deepEqual(dates.lineDates, [addDays(today(), -1), addDays(today(), 6)]);
});

test('the security lead time is a nonnegative whole number of days; the setting is offered under Inventory', () => {
  const db = seed();
  assert.throws(() => write(db, 'res.company', 1, { security_lead: -1 }), /Security lead time must be a nonnegative integer/);
  assert.throws(() => write(db, 'res.company', 1, { security_lead: 1.5 }), /Security lead time must be a nonnegative integer/);
  assert.equal(read(write(db, 'res.company', 1, { use_security_lead: true, security_lead: 2 }), 'res.company', 1).security_lead, 2);
  assert.equal(models['res.company'].fields.use_security_lead.label, 'Security Lead Time for Sales');
});

test('a promised date before the expected date warns on the quotation', () => {
  const { db, slow } = twoProducts();
  const so = sale(db, [{ product_id: slow }], { commitment_date: addDays(today(), 2) });
  const warnings = models['sale.order'].form.warnings(read(so.db, 'sale.order', so.id), so.db);
  assert.ok(warnings.some((w) => /Requested date is too soon/.test(w)));
  const later = write(so.db, 'sale.order', so.id, { commitment_date: addDays(today(), 12) });
  assert.ok(!models['sale.order'].form.warnings(read(later, 'sale.order', so.id), later).some((w) => /too soon/.test(w)));
});

test('a two-step delivery plans its pick step on the lead-time date; the plan syncs', () => {
  let db0 = ensureMainWarehouse(seed());
  const wh = search(db0, 'stock.warehouse')[0];
  db0 = write(db0, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' });
  const a = goods(db0, 'Picked', { sale_delay: 5 });
  const so = sale(a.db, [{ product_id: a.id, qty: 2 }]);
  const db = run(so.db, 'sale.order', so.id, 'Confirm');
  const steps = search(db, 'stock.picking').filter((p) => p.sale_id === so.id);
  assert.equal(steps.length, 1, 'only the pull step is made at confirmation');
  assert.equal(steps[0].scheduled_date, addDays(today(), 5));
  const synced = sync(so.db, db);
  assert.equal(search(synced, 'stock.picking').find((p) => p.sale_id === so.id).scheduled_date, addDays(today(), 5));
});

// --- Stock Rules Report --------------------------------------------------------------------------------------------

test('the report of a one-step warehouse: vendors, stock, customers; Buy then the delivery rule', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse')[0];
  const p = create(db, 'product', { name: 'Routed', type: 'goods' });
  db = p.db;
  const report = stockRulesReport(db, p.id, { warehouseIds: [wh.id] });
  assert.deepEqual(report.locations.map((l) => l.name), ['Vendors', 'WH/Stock', 'Customers']);
  assert.deepEqual(report.rows.map((r) => [r.action, r.picking_type, r.start, r.end, r.direction, r.symbols.join(' ')]), [
    ['buy', 'Receipts', 0, 1, 'right', 'line'],
    ['pull', 'Delivery Orders', 1, 2, 'right', 'line arrow-right'],
  ]);
  assert.ok(report.rows.every((r) => /^#[0-9A-F]{6}$/.test(r.color)));
});

test('multi-step routes: locations in flow order, push rules drawn from their source, the rule of a pull ends at its operation type', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse')[0];
  db = write(db, 'stock.warehouse', wh.id, { reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  const p = create(db, 'product', { name: 'Routed', type: 'goods' });
  db = p.db;
  const report = stockRulesReport(db, p.id, { warehouseIds: [wh.id] });
  const names = report.locations.map((l) => l.name);
  assert.deepEqual(names, ['Vendors', 'WH/Stock', 'WH/Packing Zone', 'WH/Output', 'WH/Input', 'WH/Quality Control', 'Customers']);
  const row = (type) => report.rows.find((r) => r.picking_type === type);
  assert.deepEqual([names[row('Pick').start], names[row('Pick').end]], ['WH/Stock', 'WH/Packing Zone']);
  assert.deepEqual(row('Pick').symbols, ['line', 'arrow-right']);
  assert.equal(row('Storage').direction, 'left', 'quality control comes back to stock, drawn right to left');
  assert.equal(row('Storage').symbols[0], 'line');
  assert.ok(row('Pack').symbols.includes('arrow-right') && row('Pack').symbols.indexOf('arrow-right') < row('Pack').symbols.indexOf('line'), 'a push arrow starts at the source');
});

test('the product routes, the sale line routes, reordering and putaway rules show; another warehouse\'s rules do not', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse')[0];
  const mto = search(db, 'stock.route').find((r) => r.global_route === 'mto');
  db = write(db, 'stock.route', mto.id, { active: true });
  const p = create(db, 'product', { name: 'On order', type: 'goods', route_ids: [mto.id] });
  db = p.db;
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: p.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 2, product_max_qty: 9 });
  db = op.db;
  const shelf = create(db, 'stock.location', { name: 'Shelf 1', parent_id: wh.lot_stock_id, usage: 'internal' });
  db = create(shelf.db, 'stock.putaway.rule', { product_id: p.id, location_in_id: wh.lot_stock_id, location_out_id: shelf.id }).db;
  const report = stockRulesReport(db, p.id, { warehouseIds: [wh.id] });
  const stock = report.locations.find((l) => l.id === wh.lot_stock_id);
  assert.deepEqual(stock.orderpoints.map((o) => [o.min, o.max]), [[2, 9]]);
  assert.deepEqual(stock.putaways.map((x) => x.location), ['WH/Stock/Shelf 1']);
  const mtoRow = report.rows.find((r) => r.route_id === mto.id);
  assert.equal(report.rows[0].route_id, mto.id, 'the product\'s own routes come first');
  assert.deepEqual(mtoRow.symbols, ['dots', 'line', 'arrow-right'], 'a make-to-order rule triggers another rule at its source');

  const dropship = search(db, 'stock.route').find((r) => r.global_route === 'dropship');
  const withSale = stockRulesReport(db, p.id, { warehouseIds: [wh.id], soRouteIds: [dropship.id] });
  assert.equal(withSale.rows[0].route_id, dropship.id, 'a chosen sale line route is shown first');
  assert.deepEqual(withSale.locations.map((l) => l.name).slice(0, 1), ['Vendors']);

  // A rule of another warehouse is left out.
  const other = create(db, 'stock.warehouse', { name: 'Second', code: 'WH2' });
  const ruleWh = write(other.db, 'stock.rule', mtoRow.rule_id, { warehouse_id: other.id });
  assert.ok(!stockRulesReport(ruleWh, p.id, { warehouseIds: [wh.id] }).rows.some((r) => r.rule_id === mtoRow.rule_id));
});

test('marks of a rule drawn right to left are mirrored', () => {
  assert.deepEqual(ruleSymbols({ action: 'pull', procure_method: 'make_to_order' }, 'left'), ['arrow-left', 'line', 'dots']);
  assert.deepEqual(ruleSymbols({ action: 'push', procure_method: 'make_to_stock' }, 'left'), ['line', 'arrow-left']);
  assert.deepEqual(ruleSymbols({ action: 'pull_push', procure_method: 'mts_else_mto' }, 'right'), ['dots', 'bar', 'arrow-right', 'line', 'arrow-right']);
});

test('View Diagram opens the report at once with one warehouse, and asks for warehouses and routes with more', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse')[0];
  const p = create(db, 'product', { name: 'Diagram', type: 'goods' });
  db = p.db;
  const b = models.product.form.buttons.find((x) => x.label === 'View Diagram');
  assert.ok(b && b.when(read(db, 'product', p.id), db));
  assert.equal(b.wizard(db, read(db, 'product', p.id)), null);
  assert.equal(b.run(db, read(db, 'product', p.id)).go, stockRulesHref(p.id, [wh.id]));
  assert.equal(stockRulesHref(3, [1, 2], [7]), '#/inventory/stock-rules?product_id=3&warehouse_ids=1,2&route_ids=7');

  const second = create(db, 'stock.warehouse', { name: 'Second', code: 'WH2' });
  db = second.db;
  const spec = b.wizard(db, read(db, 'product', p.id));
  assert.equal(spec.title, 'Product Routes Report');
  assert.deepEqual(spec.fields.map((f) => f.name), ['warehouse_ids', 'so_route_ids']);
  assert.deepEqual(spec.fields[0].default, [wh.id]);
  assert.throws(() => b.run(db, read(db, 'product', p.id), { warehouse_ids: [] }), /Select at least one warehouse/);
  assert.equal(b.run(db, read(db, 'product', p.id), { warehouse_ids: [second.id], so_route_ids: [] }).go, stockRulesHref(p.id, [second.id]));
  const service = create(db, 'product', { name: 'Service', type: 'service' });
  assert.equal(b.when(read(service.db, 'product', service.id), service.db), false);
});

// --- Exchange on a return to the vendor ----------------------------------------------------------------------------

function vendorReturn() {
  let db = seed();
  const p = create(db, 'product', { name: 'Bought', type: 'goods', cost: 7, qty_available: 0 });
  db = p.db;
  const po = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: p.id, qty: 5, price_unit: 7, tax: 0 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const receipt = search(db, 'stock.picking').find((x) => x.purchase_id === po.id);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  const out = press(db, 'stock.picking', receipt.id, 'Return');
  const ret = Number(out.go.split('/').at(-1));
  db = write(out.db, 'stock.picking', ret, { move_ids: [{ ...read(out.db, 'stock.picking', ret).move_ids[0], qty: 2 }] });
  db = run(db, 'stock.picking', ret, 'Mark as Todo');
  return { db, product: p.id, po: po.id, receipt: receipt.id, ret };
}
const received = (db, po) => read(db, 'purchase.order', po).order_line[0].qty_delivered;

test('Exchange on a return to the vendor receives the same products again, on the purchase order', () => {
  const f = vendorReturn();
  let db = f.db;
  assert.equal(button('stock.picking', 'Exchange').when(read(db, 'stock.picking', f.receipt), db), false, 'not on the receipt itself');
  assert.equal(button('stock.picking', 'Exchange').when(read(db, 'stock.picking', f.ret), db), true, 'offered on the ready return');
  db = run(db, 'stock.picking', f.ret, 'Validate');
  assert.equal(received(db, f.po), 3);
  assert.equal(read(db, 'product', f.product).qty_available, 3);

  const out = press(db, 'stock.picking', f.ret, 'Exchange');
  const exId = Number(out.go.split('/').at(-1));
  db = out.db;
  const ex = read(db, 'stock.picking', exId);
  const ret = read(db, 'stock.picking', f.ret);
  assert.equal(ex.picking_type, 'incoming');
  assert.equal(ex.purchase_id, f.po);
  assert.equal(ex.sale_id ?? null, null);
  assert.equal(ex.exchange_of, f.ret);
  assert.equal(ex.return_of ?? null, null);
  assert.equal(ex.origin, `Return of ${ret.name}`);
  assert.deepEqual([ex.location_id, ex.location_dest_id], [ret.location_dest_id, ret.location_id]);
  assert.deepEqual(ex.move_ids.map((m) => [m.product_id, m.qty]), [[f.product, 2]]);
  assert.equal(ex.state, 'ready');
  assert.throws(() => run(db, 'stock.picking', f.ret, 'Exchange'), /This return already has an exchange/);

  db = run(db, 'stock.picking', exId, 'Validate');
  assert.equal(received(db, f.po), 5, 'the exchange is received on the order line again');
  assert.equal(read(db, 'product', f.product).qty_available, 5);
  assert.ok(search(db, 'stock.valuation.layer').some((l) => l.picking_id === exId && l.quantity === 2));
});

test('a client\'s vendor exchange syncs; an exchange going the wrong way is refused', () => {
  const f = vendorReturn();
  const base = f.db;
  const out = press(base, 'stock.picking', f.ret, 'Exchange');
  const exId = Number(out.go.split('/').at(-1));
  const db = sync(base, out.db);
  assert.equal(read(db, 'stock.picking', exId).exchange_of, f.ret);
  const ex = read(db, 'stock.picking', exId);
  const forge = (vals) => ({ ...db, seq: { ...db.seq, 'stock.picking': exId + 1 }, records: { ...db.records, 'stock.picking': [...db.records['stock.picking'], { ...ex, id: exId + 1, name: 'FORGED', state: 'draft', ...vals }] } });
  assert.throws(() => sync(db, forge({})), /already has an exchange/);
  const cancelled = write(db, 'stock.picking', exId, { state: 'cancel' });
  const forgeOn = (vals) => ({ ...cancelled, seq: { ...cancelled.seq, 'stock.picking': exId + 1 }, records: { ...cancelled.records, 'stock.picking': [...cancelled.records['stock.picking'], { ...ex, id: exId + 1, name: 'FORGED', state: 'draft', ...vals }] } });
  assert.throws(() => sync(cancelled, forgeOn({ picking_type: 'outgoing', picking_type_id: null })), /only available on a return of a delivery or a receipt/);
  assert.throws(() => sync(cancelled, forgeOn({ exchange_of: f.receipt })), /only available on a return of a delivery or a receipt/);
});
