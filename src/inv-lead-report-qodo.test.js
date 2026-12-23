// Review fixes for customer lead times and the Stock Rules Report (Odoo 20 sale / sale_stock / purchase_stock and
// report.stock.report_stock_rule): variants take their template's Delivery Time, a confirmed order counts from its
// confirmation, bought-on-order and dropshipped goods are planned for the day the sale needs them, lead times are whole
// days, the delivery is dated by the lines it ships, and the report keeps to its company.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse, ensureWarehouseLocations } from './models/warehouse.js';
import { companyRouteId } from './models/orderpoint-route.js';
import { generateVariants } from './models/sales.js';
import { stockRulesReport } from './models/stock-rules-report.js';

const confirm = (db, id) => models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(db, read(db, 'sale.order', id)).db;
const delivery = (db, so) => search(db, 'stock.picking').find((p) => p.sale_id === so && p.picking_type === 'outgoing');
const sale = (db, lines, vals = {}) => create(db, 'sale.order', { partner_id: 1, order_line: lines.map((l) => ({ qty: 1, price_unit: 20, tax: 0, ...l })), ...vals });
const goods = (db, name, vals = {}) => create(db, 'product', { name, type: 'goods', cost: 10, list_price: 20, sale_tax: 0, ...vals });

test('variants take their template\'s Delivery Time, which only the template form shows', () => {
  let db = seed();
  const attr = create(db, 'product.attribute', { name: 'Colour' }); db = attr.db;
  const red = create(db, 'product.attribute.value', { name: 'Red', attribute_id: attr.id }); db = red.db;
  const blue = create(db, 'product.attribute.value', { name: 'Blue', attribute_id: attr.id }); db = blue.db;
  const tpl = goods(db, 'Chair', { sale_delay: 6, attribute_line_ids: [{ attribute_id: attr.id, value_ids: [red.id, blue.id], sequence: 10 }] }); db = tpl.db;
  db = generateVariants(db, read(db, 'product', tpl.id));
  const variant = db.records.product.find((p) => p.variant_of === tpl.id);
  const lines = models['sale.order'].fields.order_line;
  assert.equal(lines.onchange({ product_id: variant.id, qty: 1 }, 'product_id', db, { partner_id: 1 }).customer_lead, 6);
  // A line sent without its own lead time (the shop, an import) takes the template's too, and so does the delivery.
  const so = sale(db, [{ product_id: variant.id }]);
  assert.equal(read(so.db, 'sale.order', so.id).expected_date, addDays(today(), 6));
  assert.equal(delivery(confirm(so.db, so.id), so.id).scheduled_date, addDays(today(), 6));
  // A later change on the template reaches its variants (Odoo: one field of the template).
  const changed = write(db, 'product', tpl.id, { sale_delay: 2 });
  assert.equal(read(sale(changed, [{ product_id: variant.id }]).db, 'sale.order', db.seq['sale.order'] + 1).expected_date, addDays(today(), 2));
  const hide = models.product.fields.sale_delay.hideWhen;
  assert.equal(hide(read(db, 'product', tpl.id)), false);
  assert.equal(hide(variant), true);
});

test('a confirmed order\'s expected date counts from the confirmation day, as its delivery does', () => {
  const p = goods(seed(), 'Lamp', { sale_delay: 4 });
  // The quotation was made five days ago and is confirmed today: date_order keeps the quotation's date.
  const so = sale(p.db, [{ product_id: p.id }], { date_order: addDays(today(), -5) });
  const db = confirm(so.db, so.id);
  const order = read(db, 'sale.order', so.id);
  assert.equal(order.date_order, addDays(today(), -5));
  assert.equal(order.date_confirmed, today());
  assert.equal(order.expected_date, addDays(today(), 4));
  assert.equal(order.expected_date, delivery(db, so.id).scheduled_date);
  assert.equal(models['sale.order'].fields.date_confirmed.hidden, true);
  // The confirmation day syncs with the order.
  const synced = applyDiff(so.db, diffDb(so.db, db), { isAdmin: false, author: 'Clerk' });
  assert.equal(read(synced, 'sale.order', so.id).expected_date, addDays(today(), 4));
});

test('goods bought on order are expected from the vendor the day the sale needs them; the RFQ is due the vendor lead days earlier', () => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2, sale_delay: 12 });
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 4, price: 30, min_qty: 1, delay: 3 }).db;
  const so = sale(db, [{ product_id: 4, qty: 5, price_unit: 35 }]);
  db = confirm(so.db, so.id);
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === so.id);
  assert.equal(rfq.order_line[0].date_planned, addDays(today(), 12), 'not the purchase\'s seven-day default nor today plus the vendor delay');
  assert.equal(rfq.date_planned, addDays(today(), 12));
  assert.equal(rfq.date_order, addDays(today(), 9));
  assert.equal(delivery(db, so.id).scheduled_date, addDays(today(), 12));
  // The receipt is planned no later than the delivery it supplies.
  db = models['purchase.order'].form.buttons.find((b) => b.label === 'Confirm Order').run(db, read(db, 'purchase.order', rfq.id)).db;
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === rfq.id);
  assert.ok(receipt.scheduled_date <= delivery(db, so.id).scheduled_date);

  // A promised date with security days: the purchase is planned for the delivery's day.
  let db2 = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  db2 = write(db2, 'res.company', 1, { use_security_lead: true, security_lead: 2 });
  const promised = sale(db2, [{ product_id: 4, qty: 1 }], { commitment_date: addDays(today(), 20) });
  db2 = confirm(promised.db, promised.id);
  const rfq2 = search(db2, 'purchase.order').find((p) => p.sale_id === promised.id);
  assert.equal(rfq2.order_line[0].date_planned, addDays(today(), 18));
  assert.equal(rfq2.date_order, addDays(today(), 18), 'no vendor pricelist line: no vendor lead days');
});

test('lead times are whole days, zero or more, on products and on sale lines (nested writes too)', () => {
  const p = goods(seed(), 'Desk');
  const err = /Lead times must be a whole number of days, zero or more/;
  assert.throws(() => write(p.db, 'product', p.id, { sale_delay: -2 }), err);
  assert.throws(() => write(p.db, 'product', p.id, { sale_delay: 1.5 }), err);
  assert.throws(() => create(p.db, 'product', { name: 'Bad', type: 'goods', sale_delay: -1 }), err);
  assert.equal(read(write(p.db, 'product', p.id, { sale_delay: 0 }), 'product', p.id).sale_delay, 0);
  const so = sale(p.db, [{ product_id: p.id }]);
  const lines = read(so.db, 'sale.order', so.id).order_line;
  assert.throws(() => write(so.db, 'sale.order', so.id, { order_line: lines.map((l) => ({ ...l, customer_lead: -3 })) }), err);
  assert.throws(() => write(so.db, 'sale.order', so.id, { order_line: lines.map((l) => ({ ...l, customer_lead: 2.5 })) }), err);
  assert.throws(() => sale(p.db, [{ product_id: p.id, customer_lead: -1 }]), err);
  const zero = write(so.db, 'sale.order', so.id, { order_line: lines.map((l) => ({ ...l, customer_lead: 0 })) });
  assert.equal(read(zero, 'sale.order', so.id).expected_date, today());
});

test('the delivery is dated by the lines it ships, not by a dropshipped line', () => {
  let db = seed();
  const drop = goods(db, 'Drop', { vendor_id: 2, sale_delay: 0 }); db = drop.db;
  const kept = goods(db, 'Kept', { sale_delay: 7 }); db = kept.db;
  const so = sale(db, [{ product_id: drop.id, procurement_route: 'dropship' }, { product_id: kept.id }]);
  db = confirm(so.db, so.id);
  const del = delivery(db, so.id);
  assert.equal(del.scheduled_date, addDays(today(), 7));
  assert.deepEqual(del.move_ids.map((m) => [m.product_id, m.date ?? null]), [[kept.id, null]]);
  // The dropship purchase is planned for its own line's day.
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === so.id && p.dropship_partner_id);
  assert.equal(rfq.order_line[0].date_planned, today());
});

test('the report shows only its company\'s reordering rules, every warehouse\'s of them as Odoo does', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse')[0];
  const p = goods(db, 'Rules'); db = p.db;
  const second = create(db, 'stock.warehouse', { name: 'Second', code: 'WH2' }); db = second.db;
  const wh2Stock = create(db, 'stock.location', { name: 'Second Stock', usage: 'internal' }); db = wh2Stock.db;
  const other = create(db, 'res.company', { name: 'Other Co' }); db = other.db;
  const theirs = create(db, 'stock.location', { name: 'Theirs', usage: 'internal', company_id: other.id }); db = theirs.db;
  db = create(db, 'stock.warehouse.orderpoint', { product_id: p.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 5 }).db;
  db = create(db, 'stock.warehouse.orderpoint', { product_id: p.id, warehouse_id: second.id, location_id: wh2Stock.id, product_min_qty: 2, product_max_qty: 6 }).db;
  db = { ...db, records: { ...db.records, 'stock.warehouse.orderpoint': [...db.records['stock.warehouse.orderpoint'], { id: 9999, product_id: p.id, location_id: theirs.id, company_id: other.id, product_min_qty: 3, product_max_qty: 7 }] } };
  const report = stockRulesReport(db, p.id, { warehouseIds: [wh.id] });
  const mins = report.locations.flatMap((l) => l.orderpoints.map((o) => o.min)).sort();
  assert.deepEqual(mins, [1, 2], 'Odoo searches the product\'s reordering rules whatever their warehouse, within the company');
  assert.ok(!report.locations.some((l) => l.id === theirs.id), 'another company\'s location is not added');
});

test('a shared route draws only the report company\'s rules', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse')[0];
  const p = goods(db, 'Shared'); db = p.db;
  const other = create(db, 'res.company', { name: 'Other Co' }); db = other.db;
  const route = create(db, 'stock.route', { name: 'Shared route', product_selectable: true, sequence: 1, company_id: null }); db = route.db;
  db = write(db, 'product', p.id, { route_ids: [route.id] });
  const output = create(db, 'stock.location', { name: 'Shared Out', usage: 'internal' }); db = output.db;
  const internal = search(db, 'stock.picking.type').find((t) => t.code === 'internal' && t.warehouse_id === wh.id).id;
  const mine = create(db, 'stock.rule', { name: 'Mine', route_id: route.id, action: 'push', picking_type_id: internal, location_src_id: wh.lot_stock_id, location_dest_id: output.id, company_id: 1 }); db = mine.db;
  // Another company's rule on the shared route (its own locations aside, which the report never reaches).
  const theirs = { id: 9999, name: 'Theirs', route_id: route.id, action: 'push', picking_type_id: internal, location_src_id: output.id, location_dest_id: wh.lot_stock_id, company_id: other.id };
  db = { ...db, records: { ...db.records, 'stock.rule': [...db.records['stock.rule'], theirs] } };
  const shared = create(db, 'stock.rule', { name: 'Shared', route_id: route.id, action: 'push', picking_type_id: internal, location_src_id: output.id, location_dest_id: wh.lot_stock_id }); db = shared.db;
  const rows = stockRulesReport(db, p.id, { warehouseIds: [wh.id] }).rows.filter((r) => r.route_id === route.id).map((r) => r.rule_id);
  assert.deepEqual(rows, [mine.id, shared.id]);
});

const press = (db, id, label) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, read(db, 'stock.picking', id));
const offersExchange = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Exchange').when(read(db, 'stock.picking', id), db);
/** Return everything of a done transfer, up to a done return. */
function returned(db, id) {
  const out = press(db, id, 'Return');
  const ret = Number(out.go.split('/').at(-1));
  const filled = write(out.db, 'stock.picking', ret, { move_ids: read(out.db, 'stock.picking', ret).move_ids.map((l) => ({ ...l, qty: 1 })) });
  return { id: ret, db: press(press(filled, ret, 'Mark as Todo').db, ret, 'Validate').db };
}

test('Exchange is offered on a return, not on a return of a return, for customers and vendors', () => {
  const p = goods(seed(), 'Swap');
  let db = p.db;
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: p.id, qty: 5, price_unit: 7, tax: 0 }] });
  db = models['purchase.order'].form.buttons.find((b) => b.label === 'Confirm Order').run(po.db, read(po.db, 'purchase.order', po.id)).db;
  const receipt = search(db, 'stock.picking').find((x) => x.purchase_id === po.id).id;
  db = press(db, receipt, 'Validate').db;
  const so = sale(db, [{ product_id: p.id, qty: 2 }]);
  db = confirm(so.db, so.id);
  const shipped = delivery(db, so.id).id;
  db = press(db, shipped, 'Validate').db;
  for (const [first, exchange] of [[receipt, 'incoming'], [shipped, 'outgoing']]) {
    const back = returned(db, first);
    assert.equal(offersExchange(back.db, back.id), true);
    const again = returned(back.db, back.id);
    assert.equal(offersExchange(again.db, again.id), false, 'the goods already went the first way again');
    assert.throws(() => press(again.db, again.id, 'Exchange'), /not available/);
    // A return of that one goes back again, so it can be exchanged.
    const third = returned(again.db, again.id);
    assert.equal(offersExchange(third.db, third.id), true);
    const out = press(third.db, third.id, 'Exchange');
    assert.equal(read(out.db, 'stock.picking', Number(out.go.split('/').at(-1))).picking_type, exchange);
    // A client cannot send an exchange of the return of a return either.
    const made = read(out.db, 'stock.picking', Number(out.go.split('/').at(-1)));
    const forged = { ...out.db, records: { ...out.db.records, 'stock.picking': out.db.records['stock.picking'].map((x) => (x.id === made.id ? { ...x, exchange_of: again.id } : x)) } };
    assert.throws(() => applyDiff(third.db, diffDb(third.db, forged)), /only available on a return of a delivery or a receipt/);
  }
});

test('goods made or resupplied on order are planned for the day the delivery needs them', () => {
  // Product 2 is made on order; its bill of materials takes 2 days. The seven-day manufacturing default is later.
  let db = seed();
  const bom = search(db, 'mrp.bom').find((b) => b.product_id === 2);
  db = write(db, 'mrp.bom', bom.id, { produce_delay: 2 });
  const made = sale(db, [{ product_id: 2, customer_lead: 5 }]);
  db = confirm(made.db, made.id);
  const mo = search(db, 'mrp.production').find((m) => m.sale_id === made.id);
  assert.deepEqual([mo.date_start, mo.date_deadline], [addDays(today(), 3), addDays(today(), 5)]);
  assert.equal(delivery(db, made.id).scheduled_date, addDays(today(), 5));

  // A depot resupplied from the main warehouse: a day in transit, and a delivery rule that takes 2 days.
  db = ensureMainWarehouse(seed());
  const main = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const depot = create(db, 'stock.warehouse', { name: 'Depot', code: 'DEP', company_id: 1 });
  db = write(ensureWarehouseLocations(depot.db, depot.id), 'stock.warehouse', depot.id, { resupply_wh_ids: [main.id] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === depot.id);
  db = write(db, 'product', 7, { route_ids: [companyRouteId(db, 'mto'), route.id] });
  for (const r of search(db, 'stock.rule')) {
    if (r.route_id === companyRouteId(db, 'mto')) db = write(db, 'stock.rule', r.id, { delay: 2 });
    if (r.route_id === route.id && read(db, 'stock.location', r.location_src_id)?.usage === 'transit') db = write(db, 'stock.rule', r.id, { delay: 1 });
  }
  const so = sale(db, [{ product_id: 7, qty: 3, customer_lead: 10 }], { warehouse_id: depot.id });
  db = confirm(so.db, so.id);
  const chain = search(db, 'stock.picking').filter((p) => p.sale_id === so.id && p.picking_type === 'internal');
  assert.equal(chain.length, 2);
  const out = delivery(db, so.id);
  assert.equal(out.scheduled_date, addDays(today(), 8), 'the delivery leaves its rule\'s two days early');
  assert.deepEqual(chain.map((p) => p.scheduled_date), Array(2).fill(addDays(today(), 7)), 'and the resupply is a day in transit before it');
});

test('the report of another company takes shared rules from its own vendors and production, and its own putaway rules', () => {
  let db = ensureMainWarehouse(seed());
  const p = goods(db, 'Two companies'); db = p.db;
  const other = create(db, 'res.company', { name: 'Other Co' }); db = other.db;
  const wh = create(db, 'stock.warehouse', { name: 'Other', code: 'OTH', company_id: other.id });
  db = ensureWarehouseLocations(wh.db, wh.id);
  const stock = read(db, 'stock.warehouse', wh.id).lot_stock_id;
  const vendors = search(db, 'stock.location').find((l) => l.usage === 'supplier' && l.company_id === other.id).id;
  const route = create(db, 'stock.route', { name: 'Shared supply', product_selectable: true, company_id: null }); db = route.db;
  db = write(db, 'product', p.id, { route_ids: [route.id] });
  const add = (model, vals) => { const id = Math.max(9000, ...db.records[model].map((r) => r.id)) + 1; db = { ...db, records: { ...db.records, [model]: [...db.records[model], { id, active: true, ...vals }] } }; return id; };
  const production = add('stock.location', { name: 'Other production', usage: 'production', company_id: other.id });
  const buy = add('stock.rule', { name: 'Buy', route_id: route.id, action: 'buy', location_dest_id: stock });
  const make = add('stock.rule', { name: 'Make', route_id: route.id, action: 'manufacture', location_dest_id: stock });
  const shelf = add('stock.location', { name: 'Shelf', usage: 'internal', location_id: stock, company_id: other.id });
  db = { ...db, records: { ...db.records, 'stock.putaway.rule': db.records['stock.putaway.rule'] ?? [] } };
  add('stock.putaway.rule', { product_id: p.id, location_in_id: stock, location_out_id: stock, company_id: 1 });
  const own = add('stock.putaway.rule', { product_id: p.id, location_in_id: stock, location_out_id: shelf, company_id: other.id });
  const report = stockRulesReport(db, p.id, { warehouseIds: [wh.id], companyId: other.id });
  assert.deepEqual(report.rows.filter((r) => r.route_id === route.id).map((r) => [r.rule_id, r.source_id]), [[buy, vendors], [make, production]]);
  assert.deepEqual(report.locations.flatMap((l) => l.putaways.map((x) => x.id)), [own]);
});
