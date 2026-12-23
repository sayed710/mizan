import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, updateSettings } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { addDays, today } from './models/common.js';
import { companyRouteId } from './models/orderpoint-route.js';
import { createChain } from './models/warehouse.js';

const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const button = (label) => models['purchase.order'].form.buttons.find((x) => x.label === label);
const run = (db, model, id, label, ...rest) => models[model].form.buttons.find((x) => x.label === label).run(db, read(db, model, id), ...rest).db;
const go = (db, id, label) => button(label).run(db, read(db, 'purchase.order', id)).go;
const visible = (db, id) => models['purchase.order'].form.buttons.filter((b) => !b.when || b.when(read(db, 'purchase.order', id), db)).map((b) => b.label);
const sync = (base, next, user = CLERK) => applyDiff(base, diffDb(base, next), user);
const pickings = (db, id) => search(db, 'stock.picking').filter((p) => p.purchase_id === id);
const field = (db, id, name) => models['purchase.order'].fields[name].compute(read(db, 'purchase.order', id), db);
const filter = (id) => models['purchase.order'].filters.flat().find((f) => f.id === id);
/**
 * A warehouse whose receipts are planned as Mizan planned them before push steps waited for the step before: every step
 * made up front, waiting (the planner's fixed path, with the reception route's push rules archived). Transfers made that
 * way keep working as they were made: these tests follow their later steps.
 */
const upFront = (db, warehouseId) => {
  const wh = read(db, 'stock.warehouse', warehouseId);
  return search(db, 'stock.rule').filter((r) => r.route_id === wh.reception_route_id && r.action === 'push').reduce((acc, r) => write(acc, 'stock.rule', r.id, { active: false }), db);
};
/**
 * Confirm an order as Mizan confirmed it before push steps waited for the step before: its receipt and, waiting for
 * it, the step that stores the goods (as the planner made it, carrying the receipt's moves and date).
 */
const confirmUpFront = (db, po) => {
  let next = run(db, 'purchase.order', po, 'Confirm Order');
  for (const receipt of pickings(next, po).filter((p) => p.picking_type === 'incoming')) {
    const wh = read(next, 'stock.warehouse', receipt.warehouse_id);
    next = createChain(next, [{ warehouse_id: wh.id, location_id: receipt.location_dest_id, location_dest_id: wh.lot_stock_id, picking_type: 'internal',
      picking_type_id: wh.store_type_id, move_ids: receipt.move_ids.map(({ quantity: _q, ...m }) => m) }],
    { partner_id: receipt.partner_id, origin: receipt.origin, purchase_id: po, scheduled_date: receipt.scheduled_date, company_id: receipt.company_id ?? 1 }, receipt.id);
  }
  return next;
};

function setup(order = {}) {
  const start = seed();
  const goods = create(start, 'product', { name: 'Desk lamp', type: 'goods', purchase_method: 'receive', cost: 40 });
  const service = create(goods.db, 'product', { name: 'Installation', type: 'service', cost: 100 });
  const planned = addDays(today(), 10);
  const po = create(service.db, 'purchase.order', { partner_id: 2, date_planned: planned, order_line: [{ product_id: goods.id, qty: 10, price_unit: 40, tax: 0 }], ...order });
  return { start, db: po.db, goods: goods.id, service: service.id, po: po.id, planned };
}

test('RFQ -> confirm -> partial and full receipt -> bill -> refund in a foreign currency: receipt status, promised and arrival dates, replayed on the server', () => {
  const eur = search(seed(), 'res.currency').find((c) => c.name === 'EUR');
  let { start, db, po, goods, planned } = setup({ currency_id: eur.id });
  let order = read(db, 'purchase.order', po);
  assert.equal(order.date_planned, planned);
  assert.equal(models['purchase.order'].fields.order_line.newLine(order, db).date_planned, planned, 'new lines take the order expected arrival');
  assert.equal(order.warehouse_id, search(db, 'stock.warehouse').find((w) => w.code === 'WH').id, 'the order delivers to the main warehouse');
  assert.equal(field(db, po, 'receipt_status'), null, 'an RFQ has no receipt status');
  let base = db = sync(start, db, ADMIN);

  db = run(db, 'purchase.order', po, 'Confirm Order');
  order = read(db, 'purchase.order', po);
  assert.equal(order.date_promised, planned);
  assert.equal(order.order_line[0].date_promised, planned);
  assert.equal(order.order_line[0].qty_received_method, 'stock_moves');
  const [receipt] = pickings(db, po);
  assert.equal(receipt.scheduled_date, planned, 'the receipt is scheduled on the expected arrival');
  assert.equal(field(db, po, 'receipt_status'), 'pending');
  assert.equal(field(db, po, 'effective_date'), null);
  assert.ok(visible(db, po).includes('Receive'), 'Receive shows while the receipt is open');
  assert.equal(go(db, po, 'Receive'), `#/inventory/transfers/${receipt.id}`, 'one receipt opens directly');
  base = db = sync(base, db);

  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: 4 })) });
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  base = db = sync(base, db);
  assert.equal(field(db, po, 'receipt_status'), 'partial');
  assert.equal(field(db, po, 'effective_date'), read(db, 'stock.picking', receipt.id).date_done);
  assert.ok(visible(db, po).includes('Receive'), 'the backorder is still to receive');
  assert.equal(go(db, po, 'Receive'), `#/inventory/transfers?view=list&rel=purchase_id:${po}`, 'several receipts open as a list');
  const backorder = pickings(db, po).find((p) => p.state !== 'done');
  db = run(db, 'stock.picking', backorder.id, 'Validate');
  base = db = sync(base, db);
  assert.equal(field(db, po, 'receipt_status'), 'full');
  assert.ok(!visible(db, po).includes('Receive'), 'Receive disappears once every receipt is done');
  assert.throws(() => run(db, 'purchase.order', po, 'Receive'), /not available/);
  assert.equal(read(db, 'purchase.order', po).receipt_done, true, 'the received flag keeps working');

  db = run(db, 'purchase.order', po, 'Create Bill');
  const bill = search(db, 'account.move').find((m) => m.purchase_id === po && m.move_type === 'in_invoice');
  assert.equal(bill.currency_id, eur.id);
  assert.equal(bill.invoice_line_ids[0].product_id, goods);
  assert.equal(bill.invoice_line_ids[0].qty, 10);
  base = db = sync(base, db);
  db = run(db, 'account.move', bill.id, 'Confirm');
  base = db = sync(base, db);
  db = run(db, 'account.move', bill.id, 'Refund', { refund_method: 'refund', date: read(db, 'account.move', bill.id).invoice_date });
  const refund = search(db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === bill.id);
  assert.equal(refund.currency_id, eur.id);
  db = sync(base, db);
  assert.ok(read(db, 'account.move', refund.id));
});

test('services have no receipt and no Receive: their received quantities are entered line by line', () => {
  let { start, db, service, goods } = setup();
  let base = db = sync(start, db, ADMIN);
  const only = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: service, qty: 3, price_unit: 100, tax: 0 }] });
  db = run(only.db, 'purchase.order', only.id, 'Confirm Order');
  assert.equal(pickings(db, only.id).length, 0);
  assert.equal(read(db, 'purchase.order', only.id).order_line[0].qty_received_method, 'manual');
  assert.equal(field(db, only.id, 'receipt_status'), 'pending');
  assert.ok(!visible(db, only.id).includes('Receive'), 'an order without a receipt has nothing to open');
  db = run(db, 'purchase.order', only.id, 'Received Quantities', { line_0: 3 });
  let order = read(db, 'purchase.order', only.id);
  assert.equal(order.order_line[0].qty_delivered, 3);
  assert.equal(order.order_line[0].qty_received_manual, 3);
  assert.equal(order.receipt_done, true);
  assert.equal(field(db, only.id, 'receipt_status'), 'full');
  base = db = sync(base, db);

  const mixed = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: goods, qty: 2, price_unit: 40, tax: 0 }, { product_id: service, qty: 4, price_unit: 100, tax: 0 }] });
  db = run(mixed.db, 'purchase.order', mixed.id, 'Confirm Order');
  assert.ok(visible(db, mixed.id).includes('Receive'), 'the goods line has a receipt to open');
  const spec = button('Received Quantities').wizard(db, read(db, 'purchase.order', mixed.id));
  assert.deepEqual(spec.fields.map((f) => [f.name, f.label, f.default]), [['line_1', 'Installation', 0]]);
  assert.throws(() => run(db, 'purchase.order', mixed.id, 'Received Quantities', { line_1: -1 }), /cannot be negative/);
  db = run(db, 'purchase.order', mixed.id, 'Received Quantities', { line_1: 2.5 });
  order = read(db, 'purchase.order', mixed.id);
  assert.equal(order.order_line[1].qty_delivered, 2.5);
  assert.equal(order.order_line[0].qty_delivered ?? 0, 0, 'goods lines are left to their receipt');
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', mixed.id).order_line[1].qty_delivered, 2.5);
});

test('expected arrival: lines follow the order on an RFQ, the order takes its earliest line, and a confirmed order moves its receipt', () => {
  let { start, db, po, planned } = setup();
  db = write(db, 'purchase.order', po, { order_line: [...read(db, 'purchase.order', po).order_line, { product_id: 1, qty: 1, price_unit: 5, tax: 0, date_planned: addDays(today(), 3) }] });
  assert.equal(read(db, 'purchase.order', po).date_planned, addDays(today(), 3), 'the order expects its earliest line');
  db = write(db, 'purchase.order', po, { date_planned: planned });
  assert.deepEqual(read(db, 'purchase.order', po).order_line.map((l) => l.date_planned), [planned, planned]);
  const onchange = models['purchase.order'].onchange({ ...read(db, 'purchase.order', po), date_planned: addDays(today(), 20) }, 'date_planned', db);
  assert.deepEqual(onchange.order_line.map((l) => l.date_planned), [addDays(today(), 20), addDays(today(), 20)]);

  let base = db = sync(start, db, ADMIN);
  db = run(db, 'purchase.order', po, 'Confirm Order');
  base = db = sync(base, db);
  const later = addDays(today(), 15);
  db = write(db, 'purchase.order', po, { date_planned: later, date_promised: later });
  assert.ok(pickings(db, po).every((p) => p.scheduled_date === later), 'open receipts follow the new expected arrival');
  base = db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).date_promised, later, 'a clerk may record the vendor promise on a confirmed order');
  const lines = read(db, 'purchase.order', po).order_line;
  assert.throws(() => sync(base, write(db, 'purchase.order', po, { order_line: lines.map((l) => ({ ...l, qty: 99 })) })), /lock|cannot|edit/i, 'confirmed lines stay locked');
});

test('late receipts: confirmed orders past their expected arrival with something still to receive', () => {
  let { db, po } = setup({ date_planned: addDays(today(), -2) });
  assert.equal(filter('late_receipt').fn(read(db, 'purchase.order', po), db), false, 'an RFQ is not late');
  db = run(db, 'purchase.order', po, 'Confirm Order');
  assert.equal(filter('late_receipt').fn(read(db, 'purchase.order', po), db), true);
  assert.equal(field(db, po, 'is_late'), true);
  db = run(db, 'stock.picking', pickings(db, po)[0].id, 'Validate');
  assert.equal(filter('late_receipt').fn(read(db, 'purchase.order', po), db), false, 'a fully received order is not late');
});

test('Deliver To sends the receipt to the chosen warehouse; a dropship address skips our stock', () => {
  let { db, po } = setup();
  const loc = create(db, 'stock.location', { name: 'South Stock', usage: 'internal', company_id: 1 });
  const south = create(loc.db, 'stock.warehouse', { name: 'South WH', code: 'SWH', lot_stock_id: loc.id, company_id: 1 });
  db = write(south.db, 'purchase.order', po, { warehouse_id: south.id });
  db = run(db, 'purchase.order', po, 'Confirm Order');
  assert.ok(pickings(db, po).every((p) => p.warehouse_id === south.id));
  assert.ok(pickings(db, po)[0].name.startsWith('SWH/IN/'));

  const drop = create(db, 'purchase.order', { partner_id: 2, dropship_partner_id: 1, order_line: [{ product_id: 1, qty: 2, price_unit: 5, tax: 0 }] });
  assert.equal(models['purchase.order'].fields.dropship_partner_id.readonly, false, 'the dropship address is entered on the RFQ');
  db = run(drop.db, 'purchase.order', drop.id, 'Confirm Order');
  const [transfer] = pickings(db, drop.id);
  assert.equal(transfer.picking_type, 'dropship');
  assert.equal(transfer.partner_id, 1);
  db = run(db, 'stock.picking', transfer.id, 'Validate');
  assert.equal(read(db, 'purchase.order', drop.id).order_line[0].qty_delivered, 2);
  assert.equal(field(db, drop.id, 'receipt_status'), 'full');
});

test('cancelling a buy-on-order RFQ leaves the sale delivery to stock, or cancels it when the line propagates the cancellation', () => {
  const procure = () => {
    let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
    const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }] });
    db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(sale.db, read(sale.db, 'sale.order', sale.id)).db;
    return { db, rfq: search(db, 'purchase.order').find((p) => p.sale_id === sale.id), delivery: () => search(db, 'stock.picking').find((p) => p.sale_id === sale.id) };
  };
  let { db, rfq } = procure();
  assert.equal(rfq.order_line[0].propagate_cancel, undefined, 'procured lines do not propagate by default');
  let delivery = search(db, 'stock.picking').find((p) => p.sale_id === rfq.sale_id);
  assert.equal(delivery.state, 'waiting');
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  delivery = read(db, 'stock.picking', delivery.id);
  assert.notEqual(delivery.state, 'cancel');
  assert.equal(delivery.move_ids[0].procurement_route, 'stock', 'the delivery is now served from stock');

  ({ db, rfq } = procure());
  db = write(db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel: true })) });
  delivery = search(db, 'stock.picking').find((p) => p.sale_id === rfq.sale_id);
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  assert.equal(read(db, 'stock.picking', delivery.id).state, 'cancel', 'the waiting delivery is cancelled with its purchase');
  assert.equal(models['purchase.order'].fields.order_line.newLine({}, db).propagate_cancel, true, 'lines entered by hand propagate');
});

test('receipt reminder preferences come from the vendor and hide with the setting', () => {
  let db = write(seed(), 'res.partner', 2, { receipt_reminder_email: true, reminder_date_before_receipt: 3 });
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [] });
  let order = read(po.db, 'purchase.order', po.id);
  assert.equal(order.receipt_reminder_email, true);
  assert.equal(order.reminder_date_before_receipt, 3);
  const other = create(po.db, 'purchase.order', { partner_id: 3, order_line: [] });
  assert.equal(read(other.db, 'purchase.order', other.id).receipt_reminder_email, false);
  assert.deepEqual(models['purchase.order'].onchange({ ...order, partner_id: 3 }, 'partner_id', po.db).receipt_reminder_email, false);

  const fields = models['purchase.order'].fields;
  assert.equal(fields.receipt_reminder_email.hideWhen(order, po.db), false);
  const off = updateSettings(po.db, { group_send_reminder: false });
  assert.equal(fields.receipt_reminder_email.hideWhen(order, off), true);
  assert.equal(models['res.partner'].fields.receipt_reminder_email.hideWhen(read(off, 'res.partner', 2), off), true);
  const synced = applyDiff(po.db, diffDb(po.db, off), ADMIN);
  assert.equal(synced.settings.group_send_reminder, false, 'the setting is kept on the server');
  db = sync(po.db, off, CLERK);
  assert.notEqual(db.settings.group_send_reminder, false, 'only administrators change it');
});

test('a cancelled receipt does not keep Receive; dropship transfers open the same way', () => {
  let { db, po } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const [receipt] = pickings(db, po);
  db = write(db, 'stock.picking', receipt.id, { state: 'cancel' });
  assert.ok(!visible(db, po).includes('Receive'), 'every transfer is done or cancelled');
  let drop = setup({ dropship_partner_id: 1 });
  db = run(drop.db, 'purchase.order', drop.po, 'Confirm Order');
  const [transfer] = pickings(db, drop.po);
  assert.equal(go(db, drop.po, 'Receive'), `#/inventory/transfers/${transfer.id}`);
});

test("a line's expected arrival defaults to the order date plus the vendor's lead days when a vendor line matches", () => {
  let { start, db, po, goods, planned } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: goods, price: 35, min_qty: 10, delay: 3 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: goods, price: 30, min_qty: 1, delay: 9 }).db;
  const order = { ...read(db, 'purchase.order', po), date_order: '2026-12-14' };
  const def = models['purchase.order'].fields.order_line;
  let line = def.newLine(order, db);
  assert.equal(line.date_planned, planned, 'a new line starts on the order expected arrival');
  line = def.onchange({ ...line, product_id: goods, qty: 10 }, 'product_id', db, order);
  assert.equal(line.date_planned, '2026-12-17', 'order date + 3 lead days of this vendor');
  const below = def.onchange({ ...def.newLine(order, db), product_id: goods, qty: 2 }, 'product_id', db, order);
  assert.equal(below.date_planned, planned, 'no vendor line for 2 units: the default stays');
  assert.equal(def.onchange({ ...below, qty: 12 }, 'qty', db, order).date_planned, '2026-12-17', 'reaching the vendor minimum plans with its lead days');
  const other = def.onchange({ ...def.newLine({ ...order, partner_id: 1 }, db), product_id: goods, qty: 10 }, 'product_id', db, { ...order, partner_id: 1 });
  assert.equal(other.date_planned, planned, 'a vendor without a vendor line keeps the default');
  assert.equal(def.onchange({ ...line, qty: 0 }, 'qty', db, order).date_planned, '2026-12-17', 'without a matching vendor line the line keeps its date');

  // The order expects its earliest line, confirms with that promise and schedules the receipt on it; replayed on the server.
  db = write(db, 'purchase.order', po, { date_order: '2026-12-14', order_line: [line] });
  assert.equal(read(db, 'purchase.order', po).date_planned, '2026-12-17');
  let base = db = sync(start, db, ADMIN);
  db = run(db, 'purchase.order', po, 'Confirm Order');
  assert.equal(pickings(db, po)[0].scheduled_date, '2026-12-17');
  assert.equal(read(db, 'purchase.order', po).date_promised, '2026-12-17');
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).order_line[0].date_planned, '2026-12-17');
});

test('the vendor form extends the last contact definition: address fields and reminder preferences save and sync together', async () => {
  const { countryGroupModels } = await import('./models/countrygroup.js');
  const latest = countryGroupModels['res.partner'];
  for (const [name, def] of Object.entries(latest.fields)) assert.equal(models['res.partner'].fields[name], def, `${name} comes from the last contact definition`);
  const start = seed();
  const next = write(start, 'res.partner', 2, { street: '12 Nile St', zip: '11511', state: 'Cairo', receipt_reminder_email: true, reminder_date_before_receipt: 4 });
  const synced = sync(start, next);
  const vendor = read(synced, 'res.partner', 2);
  assert.deepEqual([vendor.street, vendor.zip, vendor.state, vendor.receipt_reminder_email, vendor.reminder_date_before_receipt], ['12 Nile St', '11511', 'Cairo', true, 4]);
});

test('lead-time planning needs no exchange rate: a vendor line priced in a currency without rates still plans the line', async () => {
  const { vendorPrice } = await import('./models/routes.js');
  let { db, po, goods, planned } = setup();
  const gbp = create(db, 'res.currency', { name: 'GBP', symbol: '£', rate_ids: [] });
  db = create(gbp.db, 'product.supplierinfo', { partner_id: 2, product_id: goods, price: 30, min_qty: 1, delay: 5, currency_id: gbp.id }).db;
  const order = { ...read(db, 'purchase.order', po), date_order: '2026-12-14' };
  assert.throws(() => vendorPrice(db, goods, { partnerId: 2, date: '2026-12-14', currencyId: null }), /GBP/, 'pricing that vendor line needs a GBP rate');
  const def = models['purchase.order'].fields.order_line;
  const line = def.onchange({ ...def.newLine(order, db), product_id: goods, qty: 2 }, 'product_id', db, order);
  assert.equal(line.date_planned, '2026-12-19', 'order date + 5 lead days, without converting the price');
  assert.notEqual(line.date_planned, planned);
});

test("changing the RFQ vendor replans the lines the new vendor's pricelist covers; the order deadline alone replans nothing (Odoo)", () => {
  let { db, po, goods, service, planned } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: goods, price: 30, min_qty: 1, delay: 6 }).db;
  db = write(db, 'purchase.order', po, { date_order: '2026-12-14', order_line: [...read(db, 'purchase.order', po).order_line, { product_id: service, qty: 1, price_unit: 100, tax: 0, date_planned: planned }] });
  db = write(db, 'purchase.order', po, { partner_id: 3 });
  let order = read(db, 'purchase.order', po);
  assert.deepEqual(order.order_line.map((l) => l.date_planned), ['2026-12-20', planned], 'the covered line takes the new lead days, the other keeps its date');
  assert.equal(order.date_planned, '2026-12-20', 'the order expects its earliest line');
  db = write(db, 'purchase.order', po, { partner_id: 1 });
  assert.deepEqual(read(db, 'purchase.order', po).order_line.map((l) => l.date_planned), ['2026-12-20', planned], 'a vendor without a pricelist leaves the dates (Odoo)');
  db = write(db, 'purchase.order', po, { partner_id: 3 });
  db = write(db, 'purchase.order', po, { date_order: '2026-12-20' });
  assert.equal(read(db, 'purchase.order', po).order_line[0].date_planned, '2026-12-20', 'date_order is not a dependency of the line date in Odoo');
});

test('quotes made without the line editor plan undated lines on the vendor lead time; a chosen tender quote schedules its receipt on that date', async () => {
  const { confirmRequisition, newQuotationFromRequisition, chooseAlternative } = await import('./models/purchaseplus.js');
  // Buy on order: the procured RFQ is confirmed unchanged.
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 4, price: 30, min_qty: 1, delay: 4 }).db;
  const start = db;
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }] });
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(sale.db, read(sale.db, 'sale.order', sale.id)).db;
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === sale.id);
  const arrival = addDays(rfq.date_order, 4);
  assert.equal(rfq.order_line[0].date_planned, arrival);
  assert.equal(rfq.date_planned, arrival);
  let base = db = sync(start, db, ADMIN);
  db = run(db, 'purchase.order', rfq.id, 'Confirm Order');
  assert.equal(pickings(db, rfq.id)[0].scheduled_date, arrival);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', rfq.id).order_line[0].date_promised, arrival);
  const dated = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: 4, qty: 1, price_unit: 30, tax: 0, date_planned: '2027-01-30' }] });
  assert.equal(read(dated.db, 'purchase.order', dated.id).order_line[0].date_planned, '2027-01-30', 'an explicit date is kept');

  // Tender: Choose Alternative confirms through the shared confirmation.
  db = create(seed(), 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 18, min_qty: 1, delay: 8 }).db;
  const tender = create(db, 'purchase.requisition', { type: 'tender', date_start: '2026-01-01', date_end: '2027-12-31', line_ids: [{ product_id: 1, product_qty: 10 }] });
  db = confirmRequisition(tender.db, tender.id);
  const quote = newQuotationFromRequisition(db, tender.id, { partnerId: 7 });
  const expected = read(quote.db, 'purchase.order', quote.id).date_planned;
  assert.equal(expected, addDays(read(quote.db, 'purchase.order', quote.id).date_order, 8));
  db = chooseAlternative(quote.db, quote.id);
  assert.equal(read(db, 'purchase.order', quote.id).state, 'purchase');
  assert.deepEqual(pickings(db, quote.id).map((p) => p.scheduled_date), [expected], 'the receipt is scheduled on the expected arrival, not today');
});

test('a new promise on a confirmed order becomes every line promise and survives a clerk sync; confirmation keeps distinct line promises', () => {
  let { start, db, po, goods, planned } = setup();
  const early = addDays(today(), 4);
  db = write(db, 'purchase.order', po, { order_line: [{ ...read(db, 'purchase.order', po).order_line[0], date_planned: planned }, { product_id: goods, qty: 1, price_unit: 40, tax: 0, date_planned: early }] });
  let base = db = sync(start, db, ADMIN);
  db = run(db, 'purchase.order', po, 'Confirm Order');
  let order = read(db, 'purchase.order', po);
  assert.deepEqual(order.order_line.map((l) => l.date_promised), [planned, early], 'each line promises its own date on confirmation');
  assert.equal(order.date_promised, early);
  base = db = sync(base, db);
  const promise = addDays(today(), 12);
  db = write(db, 'purchase.order', po, { date_promised: promise });
  db = sync(base, db);
  order = read(db, 'purchase.order', po);
  assert.equal(order.date_promised, promise);
  assert.deepEqual(order.order_line.map((l) => l.date_promised), [promise, promise]);
});

test('late receipts follow Odoo: the order date with any line short, and only while a receipt is still open', () => {
  let { db, po, goods } = setup({ date_planned: addDays(today(), -2) });
  db = write(db, 'purchase.order', po, { order_line: [{ ...read(db, 'purchase.order', po).order_line[0], date_planned: addDays(today(), -2) }, { product_id: goods, qty: 3, price_unit: 40, tax: 0, date_planned: addDays(today(), 20) }] });
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const [receipt] = pickings(db, po);
  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m, i) => ({ ...m, quantity: i === 0 ? m.qty : 0 })) });
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  assert.equal(filter('late_receipt').fn(read(db, 'purchase.order', po), db), true, 'Odoo keeps the order late on its earliest date while another line is short');
  const backorder = pickings(db, po).find((p) => p.state !== 'done');
  db = write(db, 'stock.picking', backorder.id, { state: 'cancel' });
  assert.equal(read(db, 'stock.picking', backorder.id).state, 'cancel');
  assert.equal(filter('late_receipt').fn(read(db, 'purchase.order', po), db), false, 'no receipt is open any more');
  assert.equal(field(db, po, 'is_late'), false);
  assert.equal(field(db, po, 'receipt_status'), 'full', 'the status refreshes with the transfers');
});

test('cancelling one purchase keeps the sale delivery another purchase still supplies', () => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }] });
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(sale.db, read(sale.db, 'sale.order', sale.id)).db;
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === sale.id);
  const second = create(db, 'purchase.order', { partner_id: 3, sale_id: sale.id, order_line: [{ ...rfq.order_line[0], qty: 2 }] });
  db = run(second.db, 'purchase.order', second.id, 'Confirm Order');
  db = write(db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel: true })) });
  const delivery = search(db, 'stock.picking').find((p) => p.sale_id === sale.id && p.picking_type !== 'incoming');
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  const after = read(db, 'stock.picking', delivery.id);
  assert.notEqual(after.state, 'cancel');
  assert.deepEqual(after.move_ids, delivery.move_ids, 'the move still waits for the other purchase');
  db = run(db, 'purchase.order', second.id, 'Cancel');
  assert.equal(read(db, 'stock.picking', delivery.id).move_ids[0].procurement_route, 'stock', 'with no purchase left the delivery is served from stock');
});

test('Deliver To only accepts an active warehouse of the order company; a company change picks that company warehouse', () => {
  let { start, db, po } = setup();
  const loc = create(db, 'stock.location', { name: 'Old Stock', usage: 'internal', company_id: 1 });
  const old = create(loc.db, 'stock.warehouse', { name: 'Old WH', code: 'OWH', lot_stock_id: loc.id, company_id: 1, active: false });
  db = old.db;
  assert.throws(() => write(db, 'purchase.order', po, { warehouse_id: old.id }), /archived/);
  assert.throws(() => write(db, 'purchase.order', po, { warehouse_id: 999 }), /existing warehouse/);
  assert.throws(() => create(db, 'purchase.order', { partner_id: 2, warehouse_id: old.id, order_line: [] }), /archived/);
  const company = create(db, 'res.company', { name: 'Second Co' });
  const loc2 = create(company.db, 'stock.location', { name: 'Second Stock', usage: 'internal', company_id: company.id });
  const other = create(loc2.db, 'stock.warehouse', { name: 'Second WH', code: 'SWH', lot_stock_id: loc2.id, company_id: company.id });
  db = other.db;
  assert.throws(() => write(db, 'purchase.order', po, { warehouse_id: other.id }), /order company/);
  assert.throws(() => sync(start, write(db, 'purchase.order', po, { warehouse_id: old.id }, { isAdmin: true })), /archived/, 'refused on the server too');
  assert.equal(models['purchase.order'].onchange({ ...read(db, 'purchase.order', po), company_id: company.id }, 'company_id', db).warehouse_id, other.id);
  const drop = create(db, 'purchase.order', { partner_id: 2, dropship_partner_id: 1, order_line: [] });
  assert.equal(read(drop.db, 'purchase.order', drop.id).warehouse_id ?? null, null, 'a dropship order needs no warehouse');
});

test("an inter-company quote plans its lines on the buying company's vendor lines, never the seller company's", async () => {
  const { createCompany, ensureMainCompany, interCompanyRules } = await import('./models/company.js');
  const main = ensureMainCompany(seed());
  let db = createCompany(main, { name: 'Buyer Co', currency_id: read(main, 'res.company', 1).currency_id, intercompany_rule: 'sale_purchase' }).db;
  db = write(db, 'product', 2, { company_id: null });
  const seller = read(db, 'res.company', 1).partner_id;
  const start = db = create(db, 'product.supplierinfo', { partner_id: seller, product_id: 2, price: 30, min_qty: 1, delay: 9, company_id: 1 }).db;
  const quote = (base) => {
    const sale = create(base, 'sale.order', { company_id: 1, partner_id: read(base, 'res.company', 2).partner_id, order_line: [{ product_id: 2, qty: 3, price_unit: 42, tax: 0 }] });
    const after = run(sale.db, 'sale.order', sale.id, 'Confirm'); // confirmed by its button: a state written by hand has no delivery
    return { db: after, po: read(after, 'purchase.order', read(after, 'sale.order', sale.id).auto_purchase_id) };
  };
  let { po } = quote(db);
  assert.equal(po.company_id, 2);
  assert.equal(po.order_line[0].date_planned, undefined, "the seller company's 9 lead days do not plan the buyer's quote");
  db = create(start, 'product.supplierinfo', { partner_id: seller, product_id: 2, price: 31, min_qty: 1, delay: 3, company_id: 2 }).db;
  let made;
  ({ db: made, po } = quote(db));
  assert.equal(po.order_line[0].date_planned, addDays(po.date_order, 3), "the buyer company's own vendor line plans it");
  assert.equal(po.date_planned, addDays(po.date_order, 3));
  assert.equal(read(sync(db, made, ADMIN), 'purchase.order', po.id).date_planned, addDays(po.date_order, 3), 'replayed on the server');
});

test('a vendor line in another unit category, expired or not, never blocks a buy-on-order sale; another vendor line still plans it', () => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const kg = search(db, 'uom.uom').find((u) => u.name === 'kg');
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 4, price: 25, min_qty: 2, delay: 1, date_end: addDays(today(), -30) }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 4, price: 26, min_qty: 2, delay: 2, sequence: 1 }).db;
  // Stored before a vendor price in another unit category was refused on save.
  db = { ...db, records: { ...db.records, 'product.supplierinfo': db.records['product.supplierinfo'].map((s) => (s.product_id === 4 && s.delay ? { ...s, uom_id: kg.id } : s)) } };
  const confirm = (base) => {
    const sale = create(base, 'sale.order', { partner_id: 1, order_line: [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }] });
    const after = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(sale.db, read(sale.db, 'sale.order', sale.id)).db;
    return { db: after, rfq: search(after, 'purchase.order').find((p) => p.sale_id === sale.id) };
  };
  let { rfq } = confirm(db);
  assert.equal(rfq.state, 'draft', 'the sale confirms and procures');
  // Odoo purchase_stock: a procured line is expected the day the sale needs it, with or without a vendor line; with
  // none, no vendor lead days bring the order date earlier.
  assert.equal(rfq.order_line[0].date_planned, today(), 'no vendor line applies: the line is planned for the sale\'s day');
  assert.equal(rfq.date_order, today());
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 4, price: 30, min_qty: 1, delay: 4 }).db;
  const next = confirm(db);
  rfq = next.rfq;
  assert.equal(rfq.order_line[0].date_planned, addDays(rfq.date_order, 4), 'the applicable vendor line plans it');
  assert.equal(read(sync(db, next.db, ADMIN), 'purchase.order', rfq.id).date_planned, addDays(rfq.date_order, 4));
});

test('replenishment adding a product to its open quote plans the new line on its lead time and moves the arrival earlier', async () => {
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  const { orderOrderpoints } = await import('./models/orderpoint.js');
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const slow = create(db, 'product', { name: 'Slow part', type: 'goods', cost: 10, vendor_id: 2 });
  const fast = create(slow.db, 'product', { name: 'Fast part', type: 'goods', cost: 20, vendor_id: 2 });
  db = create(fast.db, 'product.supplierinfo', { partner_id: 2, product_id: slow.id, price: 9, delay: 10 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: fast.id, price: 19, delay: 2 }).db;
  const rule = (base, product) => create(base, 'stock.warehouse.orderpoint', { product_id: product, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(base, 'buy') });
  const op1 = rule(db, slow.id);
  const op2 = rule(op1.db, fast.id);
  db = orderOrderpoints(op2.db, [op1.id]);
  const rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment');
  assert.equal(rfq.date_planned, addDays(rfq.date_order, 10));
  const base = db;
  db = orderOrderpoints(db, [op2.id]);
  const order = read(db, 'purchase.order', rfq.id);
  assert.deepEqual(order.order_line.map((l) => l.date_planned), [addDays(rfq.date_order, 10), addDays(rfq.date_order, 2)], 'the added line is planned; the first keeps its date');
  assert.equal(order.date_planned, addDays(rfq.date_order, 2), 'the order expects its earliest line');
  const replayed = read(sync(base, db, ADMIN), 'purchase.order', rfq.id);
  assert.equal(replayed.date_planned, addDays(rfq.date_order, 2));
  db = write(db, 'purchase.order', rfq.id, { order_line: [...order.order_line, { product_id: fast.id, qty: 1, price_unit: 19, tax: 0, date_planned: '2027-03-01' }] });
  assert.equal(read(db, 'purchase.order', rfq.id).order_line[2].date_planned, '2027-03-01', 'an explicit line date is kept');
});

test('a backorder holding only later lines is scheduled on their own date, for receipts and dropship transfers', () => {
  const early = addDays(today(), 3);
  const late = addDays(today(), 15);
  for (const dropship of [false, true]) {
    let { start, db, po, goods } = setup(dropship ? { dropship_partner_id: 1 } : {});
    const lamp = read(db, 'purchase.order', po).order_line[0];
    db = write(db, 'purchase.order', po, { order_line: [{ ...lamp, date_planned: early }, { product_id: goods, qty: 2, price_unit: 40, tax: 0, date_planned: late }] });
    let base = db = sync(start, db, ADMIN);
    db = run(db, 'purchase.order', po, 'Confirm Order');
    base = db = sync(base, db);
    const [transfer] = pickings(db, po);
    assert.equal(transfer.picking_type, dropship ? 'dropship' : 'incoming');
    assert.equal(transfer.scheduled_date, early, 'the transfer is scheduled on the earliest line');
    db = write(db, 'stock.picking', transfer.id, { move_ids: transfer.move_ids.map((m, i) => ({ ...m, quantity: i === 0 ? m.qty : 0 })) });
    db = run(db, 'stock.picking', transfer.id, 'Validate');
    db = sync(base, db);
    const backorder = pickings(db, po).find((p) => p.state !== 'done');
    assert.equal(backorder.backorder_id, transfer.id);
    assert.equal(backorder.scheduled_date, late, `the ${dropship ? 'dropship' : 'receipt'} backorder keeps the later line's date`);
    assert.equal(backorder.scheduled_date < today(), false);
    if (!dropship) {
      const moved = addDays(today(), 20);
      db = write(db, 'purchase.order', po, { date_planned: moved });
      const after = read(db, 'stock.picking', backorder.id);
      assert.equal(after.scheduled_date, moved, 'a new expected arrival moves the open receipt');
      assert.deepEqual(after.move_ids.map((m) => m.date), [moved], 'and its moves');
    }
  }
});

test('a purchase whose receipts were all cancelled no longer supplies the sale: cancelling the last live purchase propagates', () => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }] });
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(sale.db, read(sale.db, 'sale.order', sale.id)).db;
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === sale.id);
  const second = create(db, 'purchase.order', { partner_id: 3, sale_id: sale.id, order_line: [{ ...rfq.order_line[0], qty: 2 }] });
  db = run(second.db, 'purchase.order', second.id, 'Confirm Order');
  const [dead] = pickings(db, second.id);
  db = write(db, 'stock.picking', dead.id, { state: 'cancel' });
  assert.equal(read(db, 'stock.picking', dead.id).state, 'cancel');
  db = write(db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel: true })) });
  const base = db;
  const delivery = search(db, 'stock.picking').find((p) => p.sale_id === sale.id && p.picking_type !== 'incoming');
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  assert.equal(read(db, 'stock.picking', delivery.id).state, 'cancel', 'nothing else can deliver the goods, so the delivery is cancelled');
  assert.equal(read(sync(base, db), 'stock.picking', delivery.id).state, 'cancel', 'replayed on the server');
});

test("the transfer index lists every transfer of an order once, in creation order, without touching the records", async () => {
  const { orderPickings } = await import('./models/purchase-receipts.js');
  let { db, po } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  for (let i = 0; i < 4; i++) {
    const open = pickings(db, po).find((p) => p.state !== 'done');
    db = write(db, 'stock.picking', open.id, { move_ids: open.move_ids.map((m) => ({ ...m, quantity: 1 })) });
    db = run(db, 'stock.picking', open.id, 'Validate');
  }
  const before = [...db.records['stock.picking']];
  const listed = orderPickings(db, read(db, 'purchase.order', po));
  assert.deepEqual(listed.map((p) => p.id), pickings(db, po).map((p) => p.id));
  assert.equal(listed.length, 5);
  assert.deepEqual(db.records['stock.picking'], before);
  assert.strictEqual(orderPickings(db, read(db, 'purchase.order', po)), listed, 'built once per transfer array');
});

const twoLineOrder = (order = {}) => {
  const early = addDays(today(), 3);
  const late = addDays(today(), 15);
  let { start, db, po, goods } = setup(order);
  const lamp = read(db, 'purchase.order', po).order_line[0];
  db = write(db, 'purchase.order', po, { order_line: [{ ...lamp, date_planned: early }, { product_id: goods, qty: 2, price_unit: 40, tax: 0, date_planned: late }] });
  return { start, db, po, goods, early, late };
};
const receiveFirstLine = (db, transfer) => run(write(db, 'stock.picking', transfer.id, { move_ids: transfer.move_ids.map((m, i) => ({ ...m, quantity: i === 0 ? m.qty : 0 })) }), 'stock.picking', transfer.id, 'Validate');

test("a two-step receipt's backorder and its new internal step are scheduled on the remaining lines, not the earlier ones", () => {
  let { start, db, po, early, late } = twoLineOrder();
  db = write(db, 'stock.warehouse', read(db, 'purchase.order', po).warehouse_id, { reception_steps: 'two_steps' });
  let base = db = sync(start, db, ADMIN);
  db = confirmUpFront(db, po);
  base = db = sync(base, db);
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const stock = pickings(db, po).find((p) => p.picking_type === 'internal');
  assert.deepEqual([input.state, stock.state, input.scheduled_date, stock.scheduled_date], ['ready', 'waiting', early, early]);
  db = sync(base, receiveFirstLine(db, input));
  const backorder = pickings(db, po).find((p) => p.backorder_id === input.id);
  const next = pickings(db, po).find((p) => p.move_orig_picking_id === backorder.id);
  assert.equal(backorder.scheduled_date, late);
  assert.equal(next.picking_type, 'internal');
  assert.equal(next.scheduled_date, late, "the backorder's own internal step is not late before its goods are due");
  assert.equal(models['stock.picking'].filters.flat().find((f) => f.id === 'late').fn(next, db), false);
  assert.equal(read(db, 'stock.picking', stock.id).scheduled_date, early, 'the step moving the goods already received keeps its date');
});

test('rescheduling an open receipt or dropship transfer moves its moves, so a backorder made afterwards keeps the new date', () => {
  for (const dropship of [false, true]) {
    let { start, db, po } = twoLineOrder(dropship ? { dropship_partner_id: 1 } : {});
    let base = db = sync(start, db, ADMIN);
    db = run(db, 'purchase.order', po, 'Confirm Order');
    base = db = sync(base, db);
    const [transfer] = pickings(db, po);
    const moved = addDays(today(), 25);
    db = write(db, 'stock.picking', transfer.id, { scheduled_date: moved });
    base = db = sync(base, db);
    assert.deepEqual(read(db, 'stock.picking', transfer.id).move_ids.map((m) => m.date), [moved, moved], 'Odoo: a set Scheduled Date is the date of every move');
    db = sync(base, receiveFirstLine(db, read(db, 'stock.picking', transfer.id)));
    const backorder = pickings(db, po).find((p) => p.backorder_id === transfer.id);
    assert.equal(backorder.scheduled_date, moved, `the ${dropship ? 'dropship' : 'receipt'} backorder keeps the rescheduled date`);
  }
});

test("a vendor pricelist line made from the form in a secondary company belongs to it and plans that company's quotes only", async () => {
  const { newDefaults } = await import('./views/formDefaults.js');
  const { createCompany, ensureMainCompany } = await import('./models/company.js');
  const main = ensureMainCompany(seed());
  const made = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const second = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Second Co').id;
  const goods = create(made.db, 'product', { name: 'Desk lamp', type: 'goods', cost: 40 });
  const start = updateSettings(goods.db, { current_company_id: second, allowed_company_ids: [second] });
  const info = models['product.supplierinfo'];
  assert.equal(info.fields.company_id.multiCompanyOnly, true);
  assert.ok(info.list.includes('company_id') && info.form.groups.flat().includes('company_id'), 'the owner shows in multi-company databases');
  const initial = newDefaults(start, 'product.supplierinfo', { model: 'product.supplierinfo' }, new URLSearchParams(), null);
  assert.equal(initial.company_id, second, 'the form starts in the current company');
  const saved = create(start, 'product.supplierinfo', { ...initial, partner_id: 2, product_id: goods.id, price: 30, min_qty: 1, delay: 6 });
  const db = sync(start, saved.db);
  assert.equal(read(db, 'product.supplierinfo', saved.id).company_id, second, 'replayed on the server with its company');
  const quote = (company) => {
    const po = create(db, 'purchase.order', { partner_id: 2, company_id: company, order_line: [{ product_id: goods.id, qty: 2, price_unit: 30, tax: 0 }] });
    return read(po.db, 'purchase.order', po.id);
  };
  const own = quote(second);
  assert.equal(own.order_line[0].date_planned, addDays(own.date_order, 6), "the buyer's own lead time plans the quote");
  assert.equal(quote(1).order_line[0].date_planned, undefined, "another company's quote does not use it");
});

test('replenishment prices and plans a quote from the same company vendor line', async () => {
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  const { orderOrderpoints, computeQtyToOrder } = await import('./models/orderpoint.js');
  const { createCompany, ensureMainCompany } = await import('./models/company.js');
  const main = ensureMainCompany(ensureMainWarehouse(seed()));
  const made = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const second = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Second Co').id;
  const wh = search(made.db, 'stock.warehouse').find((w) => w.code === 'WH');
  const part = create(made.db, 'product', { name: 'Part', type: 'goods', cost: 20, vendor_id: 2 });
  let db = create(part.db, 'product.supplierinfo', { partner_id: 2, product_id: part.id, price: 5, min_qty: 100, delay: 1, company_id: second }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: part.id, price: 9, delay: 10, company_id: 1 }).db;
  const rule = create(db, 'stock.warehouse.orderpoint', { product_id: part.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1 });
  assert.equal(computeQtyToOrder(rule.db, read(rule.db, 'stock.warehouse.orderpoint', rule.id)), 10, "the other company's minimum quantity does not apply");
  const base = rule.db;
  db = orderOrderpoints(base, [rule.id]);
  const rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment');
  assert.equal(rfq.company_id, 1);
  assert.equal(rfq.order_line[0].price_unit, 9, "the company's own price, not the other company's cheaper one");
  assert.equal(rfq.order_line[0].date_planned, addDays(rfq.date_order, 10), 'and its lead time');
  assert.equal(read(sync(base, db, ADMIN), 'purchase.order', rfq.id).order_line[0].price_unit, 9, 'replayed on the server');
});

const buyOnOrder = (saleLines = [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }], steps = 'one_step') => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const whId = search(db, 'stock.warehouse').find((w) => w.code === 'WH').id;
  db = write(db, 'stock.warehouse', whId, { reception_steps: steps });
  if (steps !== 'one_step') db = upFront(db, whId);
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: saleLines });
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(sale.db, read(sale.db, 'sale.order', sale.id)).db;
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === sale.id);
  db = write(db, 'purchase.order', rfq.id, { order_line: rfq.order_line.map((l) => ({ ...l, propagate_cancel: true })) });
  const delivery = search(db, 'stock.picking').find((p) => p.sale_id === sale.id && p.picking_type === 'outgoing');
  return { db, sale: sale.id, rfq: read(db, 'purchase.order', rfq.id), delivery };
};
const secondPurchase = (db, sale, orderLines) => {
  const po = create(db, 'purchase.order', { partner_id: 3, sale_id: sale, order_line: orderLines });
  return { db: run(po.db, 'purchase.order', po.id, 'Confirm Order'), po: po.id };
};

test('a sibling receipt done and then returned in full still holds the sale delivery, as in Odoo', () => {
  let { db, sale, rfq, delivery } = buyOnOrder();
  let po;
  ({ db, po } = secondPurchase(db, sale, [{ ...rfq.order_line[0], qty: 2 }]));
  const [receipt] = pickings(db, po);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  db = run(db, 'stock.picking', receipt.id, 'Return');
  const back = search(db, 'stock.picking').find((p) => p.return_of === receipt.id);
  db = run(db, 'stock.picking', back.id, 'Return All');
  db = run(db, 'stock.picking', back.id, 'Mark as Todo');
  db = run(db, 'stock.picking', back.id, 'Validate');
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_delivered, 0, 'the vendor took the goods back');
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  const after = read(db, 'stock.picking', delivery.id);
  assert.notEqual(after.state, 'cancel', 'a done sibling move is never cancelled, so Odoo does not propagate the cancellation');
  assert.deepEqual(after.move_ids, delivery.move_ids);
});

test('goods received and not yet delivered keep supplying the sale when the other purchase is cancelled', () => {
  let { db, sale, rfq, delivery } = buyOnOrder();
  let po;
  ({ db, po } = secondPurchase(db, sale, [{ ...rfq.order_line[0], qty: 2 }]));
  db = run(db, 'stock.picking', pickings(db, po)[0].id, 'Validate');
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  assert.notEqual(read(db, 'stock.picking', delivery.id).state, 'cancel');
  assert.equal(read(db, 'stock.picking', delivery.id).move_ids[0].procurement_route, 'mto_buy', 'the delivery still takes the received goods');
});

test("the same product on two sale lines: a sibling purchase only supplies the sale line its own lines and transfers serve", () => {
  const twoLines = [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }, { product_id: 4, qty: 3, price_unit: 35, tax: 0 }];
  let { db, sale, rfq, delivery } = buyOnOrder(twoLines);
  assert.deepEqual(rfq.order_line.map((l) => l.so_line), [0, 1], 'one purchase line per sale line');
  let po;
  ({ db, po } = secondPurchase(db, sale, rfq.order_line.map((l) => ({ ...l, qty: 2 }))));
  const [receipt] = pickings(db, po);
  // Only the second sale line's goods arrive; the first line's backorder is cancelled.
  db = run(write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: m.so_line === 1 ? m.qty : 0 })) }), 'stock.picking', receipt.id, 'Validate');
  const backorder = pickings(db, po).find((p) => p.backorder_id === receipt.id);
  db = write(db, 'stock.picking', backorder.id, { state: 'cancel' });
  const base = db;
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  const after = read(db, 'stock.picking', delivery.id);
  assert.notEqual(after.state, 'cancel');
  assert.deepEqual(after.move_ids.map((m) => m.so_line), [1], "the first sale line's move is cancelled; the second still waits for its received goods");
  assert.deepEqual(read(sync(base, db), 'stock.picking', delivery.id).move_ids.map((m) => m.so_line), [1], 'replayed on the server');
});

test('a waiting internal step whose receipt was cancelled does not supply the sale', () => {
  let { db, sale, rfq, delivery } = buyOnOrder(undefined, 'two_steps');
  let po;
  ({ db, po } = secondPurchase(db, sale, [{ ...rfq.order_line[0], qty: 2 }]));
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const stock = pickings(db, po).find((p) => p.picking_type === 'internal');
  assert.equal(stock.state, 'waiting');
  db = write(db, 'stock.picking', input.id, { state: 'cancel' });
  assert.equal(read(db, 'stock.picking', stock.id).state, 'waiting', 'the internal step is left waiting');
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  assert.equal(read(db, 'stock.picking', delivery.id).state, 'cancel', 'its goods can never come, so the sale delivery is cancelled');
});

test('a three-step receipt: the last step does not supply a sale line whose receipt backorder was cancelled', () => {
  const twoLines = [{ product_id: 4, qty: 5, price_unit: 35, tax: 0 }, { product_id: 4, qty: 3, price_unit: 35, tax: 0 }];
  let { db, sale, rfq, delivery } = buyOnOrder(twoLines, 'three_steps');
  let po;
  ({ db, po } = secondPurchase(db, sale, rfq.order_line.map((l) => ({ ...l, qty: 2 }))));
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const last = pickings(db, po).find((p) => p.state === 'waiting' && pickings(db, po).some((q) => q.id === p.move_orig_picking_id && q.state === 'waiting'));
  assert.ok(last, 'input, quality and stock steps');
  // Only the second sale line's goods arrive; the first line's receipt backorder is cancelled.
  db = run(write(db, 'stock.picking', input.id, { move_ids: input.move_ids.map((m) => ({ ...m, quantity: m.so_line === 1 ? m.qty : 0 })) }), 'stock.picking', input.id, 'Validate');
  const backorder = pickings(db, po).find((p) => p.backorder_id === input.id);
  db = write(db, 'stock.picking', backorder.id, { state: 'cancel' });
  assert.deepEqual(read(db, 'stock.picking', last.id).move_ids.map((m) => m.so_line), [0, 1], 'the waiting last step still lists both lines');
  const base = db;
  db = run(db, 'purchase.order', rfq.id, 'Cancel');
  const after = read(db, 'stock.picking', delivery.id);
  assert.notEqual(after.state, 'cancel');
  assert.deepEqual(after.move_ids.map((m) => m.so_line), [1], "the first line's goods can never come, so its sale move is cancelled");
  assert.deepEqual(read(sync(base, db), 'stock.picking', delivery.id).move_ids.map((m) => m.so_line), [1], 'replayed on the server');
});

test('a vendor pricelist line without a company is shared: a buyer limited to another company sees, uses and syncs it; an owned line stays hidden', async () => {
  const { createCompany, ensureMainCompany } = await import('./models/company.js');
  const { setActiveCompany } = await import('./orm.js');
  const { visibleTo } = await import('./company-visibility.js');
  const main = ensureMainCompany(seed());
  const made = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const second = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Second Co').id;
  const goods = create(made.db, 'product', { name: 'Desk lamp', type: 'goods', cost: 40 });
  const shared = create(goods.db, 'product.supplierinfo', { partner_id: 2, product_id: goods.id, price: 30, min_qty: 1, delay: 6, company_id: null });
  const owned = create(shared.db, 'product.supplierinfo', { partner_id: 3, product_id: goods.id, price: 20, min_qty: 1, delay: 2, company_id: 1 });
  const start = owned.db;
  const only2 = new Set([second]);
  assert.equal(read(start, 'product.supplierinfo', shared.id).company_id, null);
  assert.equal(visibleTo(only2, 'product.supplierinfo', read(start, 'product.supplierinfo', shared.id)), true);
  assert.equal(visibleTo(only2, 'product.supplierinfo', read(start, 'product.supplierinfo', owned.id)), false);
  setActiveCompany(second);
  try {
    assert.deepEqual(search(start, 'product.supplierinfo').filter((s) => s.product_id === goods.id).map((s) => s.id), [shared.id], 'the buyer lists the shared line only');
    const po = create(start, 'purchase.order', { partner_id: 2, company_id: second, order_line: [{ product_id: goods.id, qty: 2, price_unit: 30, tax: 0 }] });
    const order = read(po.db, 'purchase.order', po.id);
    assert.equal(order.order_line[0].date_planned, addDays(order.date_order, 6), 'the shared lead time plans the quote');
  } finally {
    setActiveCompany(null);
  }
  const buyer = { ...CLERK, companies: only2 };
  const edited = write(start, 'product.supplierinfo', shared.id, { price: 28 });
  assert.equal(read(sync(start, edited, buyer), 'product.supplierinfo', shared.id).price, 28, 'the buyer syncs a shared line');
  const own = create(start, 'product.supplierinfo', { partner_id: 2, product_id: goods.id, price: 25, min_qty: 1, delay: 4, company_id: second });
  const cleared = write(own.db, 'product.supplierinfo', own.id, { company_id: null });
  assert.equal(read(sync(start, cleared, buyer), 'product.supplierinfo', own.id).company_id, null, 'the buyer may share their own line');
  assert.throws(() => sync(start, write(start, 'product.supplierinfo', owned.id, { price: 1 }), buyer), /No access/, "another company's line stays out of reach");
  assert.throws(() => sync(start, write(start, 'product.supplierinfo', owned.id, { company_id: null }), buyer), /No access/, 'and cannot be shared by that buyer');
});

test("a reschedule of a waiting internal step survives a partial receipt, on both the step and the backorder's new step", () => {
  let { start, db, po } = twoLineOrder();
  db = write(db, 'stock.warehouse', read(db, 'purchase.order', po).warehouse_id, { reception_steps: 'two_steps' });
  let base = db = sync(start, db, ADMIN);
  db = confirmUpFront(db, po);
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const stock = pickings(db, po).find((p) => p.picking_type === 'internal');
  const moved = addDays(today(), 30);
  db = write(db, 'stock.picking', stock.id, { scheduled_date: moved });
  base = db = sync(base, db);
  db = sync(base, receiveFirstLine(db, read(db, 'stock.picking', input.id)));
  const step = read(db, 'stock.picking', stock.id);
  assert.equal(step.state, 'ready');
  assert.equal(step.scheduled_date, moved);
  assert.deepEqual(step.move_ids.map((m) => m.date), [moved], 'its moves keep the date staff set');
  const backorder = pickings(db, po).find((p) => p.backorder_id === input.id);
  const next = pickings(db, po).find((p) => p.move_orig_picking_id === backorder.id);
  assert.equal(next.scheduled_date, moved, "the backorder's internal step takes the rescheduled date, not the receipt's");
  assert.deepEqual(next.move_ids.map((m) => m.date), [moved]);
  assert.equal(backorder.scheduled_date, read(db, 'purchase.order', po).order_line[1].date_planned, 'the receipt backorder keeps its own line date');
});

test("a tender comparison reads the lead days of the quote company's vendor line, the one that planned the quote", async () => {
  const { compareAlternatives } = await import('./models/purchaseplus.js');
  const { createCompany, ensureMainCompany } = await import('./models/company.js');
  const main = ensureMainCompany(seed());
  const made = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const second = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Second Co').id;
  const goods = create(made.db, 'product', { name: 'Desk lamp', type: 'goods', cost: 40 });
  let db = create(goods.db, 'product.supplierinfo', { partner_id: 2, product_id: goods.id, price: 5, min_qty: 1, delay: 10, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: goods.id, price: 9, min_qty: 1, delay: 3, company_id: second }).db;
  const tender = create(db, 'purchase.requisition', { type: 'tender', company_id: second, line_ids: [{ product_id: goods.id, product_qty: 4 }] });
  const quote = create(tender.db, 'purchase.order', { partner_id: 2, company_id: second, requisition_id: tender.id, order_line: [{ product_id: goods.id, qty: 4, price_unit: 9, tax: 0 }] });
  const order = read(quote.db, 'purchase.order', quote.id);
  assert.equal(order.date_planned, addDays(order.date_order, 3), "the quote is planned on its company's 3 lead days");
  const [row] = compareAlternatives(quote.db, tender.id);
  assert.deepEqual(row.alternatives.map((a) => a.delay), [3], "not the other company's cheaper 10-day line");
});

test('a reordering rule without a company extends only a company-1 replenishment quote, never another company draft', async () => {
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  const { orderOrderpoints } = await import('./models/orderpoint.js');
  const { createCompany, ensureMainCompany } = await import('./models/company.js');
  const main = ensureMainCompany(ensureMainWarehouse(seed()));
  const made = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const second = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Second Co').id;
  const wh = search(made.db, 'stock.warehouse').find((w) => w.code === 'WH');
  const part = create(made.db, 'product', { name: 'Part', type: 'goods', cost: 20, vendor_id: 2 });
  let db = create(part.db, 'product.supplierinfo', { partner_id: 2, product_id: part.id, price: 9, delay: 10, company_id: 1 }).db;
  const other = create(db, 'purchase.order', { partner_id: 2, company_id: second, origin: 'Replenishment', order_line: [{ product_id: part.id, qty: 1, price_unit: 12, tax: 0 }] });
  const rule = create(other.db, 'stock.warehouse.orderpoint', { product_id: part.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(other.db, 'buy', null), company_id: null });
  assert.equal(read(rule.db, 'stock.warehouse.orderpoint', rule.id).company_id, null);
  const base = rule.db;
  db = orderOrderpoints(base, [rule.id]);
  assert.deepEqual(read(db, 'purchase.order', other.id).order_line, read(base, 'purchase.order', other.id).order_line, "the other company's quote is left alone");
  const rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.id !== other.id);
  assert.equal(rfq.company_id, 1);
  assert.deepEqual(rfq.order_line.map((l) => [l.product_id, l.price_unit]), [[part.id, 9]]);
  assert.equal(read(sync(base, db, ADMIN), 'purchase.order', rfq.id).company_id, 1, 'replayed on the server');
});

test('a company-1 rule extending a legacy replenishment quote without a company prices it on company-1 vendor lines only', async () => {
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  const { orderOrderpoints } = await import('./models/orderpoint.js');
  const { createCompany, ensureMainCompany } = await import('./models/company.js');
  const main = ensureMainCompany(ensureMainWarehouse(seed()));
  const made = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const second = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Second Co').id;
  const wh = search(made.db, 'stock.warehouse').find((w) => w.code === 'WH');
  const part = create(made.db, 'product', { name: 'Part', type: 'goods', cost: 20, vendor_id: 2 });
  const bolt = create(part.db, 'product', { name: 'Bolt', type: 'goods', cost: 20, vendor_id: 2 });
  let db = create(bolt.db, 'product.supplierinfo', { partner_id: 2, product_id: part.id, price: 9, delay: 10, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: part.id, price: 5, delay: 1, company_id: second }).db;
  for (const existing of [false, true]) {
    const rule = create(db, 'stock.warehouse.orderpoint', { product_id: part.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(db, 'buy'), company_id: 1 });
    const lines = [{ product_id: bolt.id, qty: 1, price_unit: 3, tax: 0 }, ...(existing ? [{ product_id: part.id, orderpoint_id: rule.id, qty: 1, price_unit: 7, tax: 0 }] : [])];
    const legacy = create(rule.db, 'purchase.order', { partner_id: 2, origin: 'Replenishment', order_line: lines });
    const base = write(legacy.db, 'purchase.order', legacy.id, { company_id: null });
    assert.equal(read(base, 'purchase.order', legacy.id).company_id, null);
    const next = orderOrderpoints(base, [rule.id]);
    const line = read(next, 'purchase.order', legacy.id).order_line.find((l) => l.product_id === part.id);
    assert.equal(line.price_unit, 9, `${existing ? 'the updated' : 'the appended'} line takes the company-1 price, not the other company's cheaper one`);
    assert.equal(read(sync(base, next, ADMIN), 'purchase.order', legacy.id).order_line.find((l) => l.product_id === part.id).price_unit, 9, 'replayed on the server');
  }
});

test('a tender comparison shows 0 lead days for a matching vendor line with blank lead days, and unknown only without one', async () => {
  const { compareAlternatives } = await import('./models/purchaseplus.js');
  const goods = create(seed(), 'product', { name: 'Desk lamp', type: 'goods', cost: 40 });
  const db = create(goods.db, 'product.supplierinfo', { partner_id: 2, product_id: goods.id, price: 5, min_qty: 1, delay: null }).db;
  const tender = create(db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: goods.id, product_qty: 4 }] });
  const quote = create(tender.db, 'purchase.order', { partner_id: 2, requisition_id: tender.id, order_line: [{ product_id: goods.id, qty: 4, price_unit: 5, tax: 0 }] });
  const other = create(quote.db, 'purchase.order', { partner_id: 3, requisition_id: tender.id, order_line: [{ product_id: goods.id, qty: 4, price_unit: 6, tax: 0 }] });
  const order = read(other.db, 'purchase.order', quote.id);
  assert.equal(order.order_line[0].date_planned, order.date_order, 'the quote plans on 0 lead days');
  const [row] = compareAlternatives(other.db, tender.id);
  assert.deepEqual(row.alternatives.map((a) => [a.partner_id, a.delay]), [[2, 0], [3, null]]);
});

test("a routed backorder step is scheduled on an undated move's own step date when that comes before a dated move", () => {
  let { start, db, po, goods, early, late } = twoLineOrder();
  const first = read(db, 'purchase.order', po).order_line;
  db = write(db, 'purchase.order', po, { order_line: [...first, { product_id: goods, qty: 3, price_unit: 41, tax: 0, date_planned: late }] });
  db = write(db, 'stock.warehouse', read(db, 'purchase.order', po).warehouse_id, { reception_steps: 'two_steps' });
  let base = db = sync(start, db, ADMIN);
  db = confirmUpFront(db, po);
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const stock = pickings(db, po).find((p) => p.picking_type === 'internal');
  const soon = addDays(today(), 5);
  const later = addDays(today(), 40);
  db = write(db, 'stock.picking', stock.id, { scheduled_date: soon });
  const moves = read(db, 'stock.picking', stock.id).move_ids;
  db = write(db, 'stock.picking', stock.id, { move_ids: moves.map((m, i) => (i === 1 ? (({ date, ...rest }) => rest)(m) : i === 2 ? { ...m, date: later } : m)) });
  assert.equal(read(db, 'stock.picking', stock.id).move_ids[1].date, undefined, 'the second move has no date of its own');
  assert.equal(read(db, 'stock.picking', stock.id).scheduled_date, soon);
  base = db = sync(base, db);
  db = sync(base, receiveFirstLine(db, read(db, 'stock.picking', input.id)));
  assert.equal(early < soon, true);
  const backorder = pickings(db, po).find((p) => p.backorder_id === input.id);
  const next = pickings(db, po).find((p) => p.move_orig_picking_id === backorder.id);
  assert.equal(next.scheduled_date, soon, 'the undated move is due on its step date, before the dated one');
  assert.deepEqual(next.move_ids.map((m) => m.date), [undefined, later]);
});

test('splitting one order line into lots: each released and backorder move keeps its own lot date on the later step', () => {
  let { start, db, po, goods } = setup();
  db = write(db, 'product', goods, { tracking: 'lot' });
  db = write(db, 'stock.warehouse', read(db, 'purchase.order', po).warehouse_id, { reception_steps: 'two_steps' });
  let base = db = sync(start, db, ADMIN);
  db = confirmUpFront(db, po);
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const stock = pickings(db, po).find((p) => p.picking_type === 'internal');
  const [move] = input.move_ids;
  const dateA = addDays(today(), 20);
  const dateB = addDays(today(), 6);
  db = write(db, 'stock.picking', input.id, { move_ids: [{ ...move, qty: 6, lot_name: 'LOT-A' }, { ...move, qty: 4, lot_name: 'LOT-B' }] });
  const [stockMove] = read(db, 'stock.picking', stock.id).move_ids;
  db = write(db, 'stock.picking', stock.id, { move_ids: [{ ...stockMove, qty: 6, lot_name: 'LOT-A', date: dateA }, { ...stockMove, qty: 4, lot_name: 'LOT-B', date: dateB }] });
  base = db = sync(base, db);
  db = sync(base, receiveFirstLine(db, read(db, 'stock.picking', input.id)));
  const released = read(db, 'stock.picking', stock.id);
  assert.deepEqual(released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-A', dateA]]);
  const backorder = pickings(db, po).find((p) => p.backorder_id === input.id);
  const next = pickings(db, po).find((p) => p.move_orig_picking_id === backorder.id);
  assert.deepEqual(next.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-B', dateB]], "lot B keeps its own date, not lot A's");
  assert.equal(next.scheduled_date, dateB);
});

// A receipt move with a lot takes a later step's date only from that lot's move there, or from a move without a lot:
// another named lot's date never moves onto it (Qodo round 6).
const lotSplit = (stockLots, reschedule) => {
  let { start, db, po, goods } = setup();
  db = write(db, 'product', goods, { tracking: 'lot' });
  db = write(db, 'stock.warehouse', read(db, 'purchase.order', po).warehouse_id, { reception_steps: 'two_steps' });
  const base = db = sync(start, db, ADMIN);
  db = confirmUpFront(db, po);
  const input = pickings(db, po).find((p) => p.picking_type === 'incoming');
  const stock = pickings(db, po).find((p) => p.picking_type === 'internal');
  const [move] = input.move_ids;
  const own = addDays(today(), 12);
  db = write(db, 'stock.picking', input.id, { move_ids: [{ ...move, qty: 6, lot_name: 'LOT-C', date: own }, { ...move, qty: 4, lot_name: 'LOT-D', date: own }] });
  const [stockMove] = read(db, 'stock.picking', stock.id).move_ids;
  db = write(db, 'stock.picking', stock.id, { move_ids: stockLots.map(([lot, qty, date]) => ({ ...stockMove, qty, lot_name: lot, date })) });
  if (reschedule) db = write(db, 'stock.picking', stock.id, { scheduled_date: reschedule });
  const before = sync(base, db);
  db = sync(before, receiveFirstLine(before, read(before, 'stock.picking', input.id)));
  const backorder = pickings(db, po).find((p) => p.backorder_id === input.id);
  return { db, own, released: read(db, 'stock.picking', stock.id), next: pickings(db, po).find((p) => p.move_orig_picking_id === backorder.id) };
};

test("a received lot whose later step lists only a different lot keeps its own date, not that lot's", () => {
  const dateA = addDays(today(), 25);
  const { own, released, next } = lotSplit([['LOT-A', 10, dateA]]);
  assert.deepEqual(released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-C', own]], "lot C keeps its own date, not lot A's");
  assert.deepEqual(next.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-D', own]], "the backorder's lot D keeps its own date too");
  assert.equal(next.scheduled_date, own, "the backorder's later step is scheduled on lot D's own date, not lot A's");
});

test('a received lot with no matching lot on the later step takes only an unlotted move date there, never another lot', () => {
  const dateA = addDays(today(), 25);
  const dateB = addDays(today(), 30);
  const loose = addDays(today(), 18);
  const named = lotSplit([['LOT-A', 6, dateA], ['LOT-B', 4, dateB]]);
  assert.deepEqual(named.released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-C', named.own]], 'several other lots give lot C no date');
  assert.deepEqual(named.next.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-D', named.own]]);
  assert.equal(named.next.scheduled_date, named.own, 'nor schedule its backorder step');
  const mixed = lotSplit([['LOT-A', 6, dateA], [undefined, 4, loose]]);
  assert.deepEqual(mixed.released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-C', loose]], 'the unlotted move on the later step gives its date');
  assert.deepEqual(mixed.next.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-D', loose]]);
  assert.equal(mixed.next.scheduled_date, loose);
});

// Qodo round 7: the released step's Scheduled Date follows the moves it now holds (Odoo's _compute_scheduled_date), and
// a step staff rescheduled as a whole gives its date to a received lot it does not list (Odoo's _set_scheduled_date).
test("a released step is scheduled on the received lot's own date when it lists only a different lot", () => {
  const dateA = addDays(today(), 25);
  const { own, released } = lotSplit([['LOT-A', 10, dateA]]);
  assert.deepEqual(released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-C', own]]);
  assert.equal(released.scheduled_date, own, 'the list, calendar and Late filter show the date of the move it holds');
  assert.equal(released.manual_scheduled_date ?? null, null, 'rolling the date up from the moves is not a reschedule');
});

test('a waiting step rescheduled as a whole gives its date to received and backorder lots it does not list', () => {
  const dateA = addDays(today(), 25);
  const staff = addDays(today(), 45);
  const { own, released, next } = lotSplit([['LOT-A', 10, dateA]], staff);
  assert.notEqual(own, staff);
  assert.deepEqual(released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-C', staff]], 'lot C is due on the date staff set');
  assert.equal(released.scheduled_date, staff);
  assert.deepEqual(next.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-D', staff]], "the backorder's lot D is due on it too");
  assert.equal(next.scheduled_date, staff, 'the backorder step is not due before the date staff set');
  const mixed = lotSplit([['LOT-A', 6, dateA], [undefined, 4, addDays(today(), 18)]], staff);
  assert.deepEqual(mixed.next.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-D', staff]], 'the reschedule moved the unlotted move too');
});

// Qodo round 8: the backorder's later step keeps the transfer-wide reschedule of the step it stands for, so a lot
// changed on the remaining receipt is still due on the date staff set (Odoo keeps the same later move, whose date the
// reschedule wrote: _prepare_move_split_vals keeps move_dest_ids, _set_scheduled_date writes move.date).
test("a backorder's later step keeps the staff date when the remaining receipt records a different lot", () => {
  const dateA = addDays(today(), 25);
  const staff = addDays(today(), 45);
  let { db, own, next } = lotSplit([['LOT-A', 10, dateA]], staff);
  assert.equal(next.manual_scheduled_date, staff, 'the backorder step carries the reschedule marker');
  const receipt = read(db, 'stock.picking', next.move_orig_picking_id);
  assert.equal(receipt.picking_type, 'incoming');
  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, lot_name: 'LOT-E', quantity: m.qty })) });
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  const released = read(db, 'stock.picking', next.id);
  assert.notEqual(own, staff);
  assert.deepEqual(released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-E', staff]], 'lot E is due on the date staff set, not the receipt date');
  assert.equal(released.scheduled_date, staff, 'the released step is not due before the date staff set');
});

test('a backorder later step of a step never rescheduled carries no reschedule marker', () => {
  const dateA = addDays(today(), 25);
  let { db, own, next } = lotSplit([['LOT-A', 10, dateA]]);
  assert.equal(next.manual_scheduled_date ?? null, null);
  const receipt = read(db, 'stock.picking', next.move_orig_picking_id);
  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, lot_name: 'LOT-E', quantity: m.qty })) });
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  const released = read(db, 'stock.picking', next.id);
  assert.deepEqual(released.move_ids.map((m) => [m.lot_name, m.date]), [['LOT-E', own]], 'lot E keeps its own receipt date');
});
