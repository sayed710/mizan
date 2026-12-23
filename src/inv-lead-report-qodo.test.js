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
import { ensureMainWarehouse } from './models/warehouse.js';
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
