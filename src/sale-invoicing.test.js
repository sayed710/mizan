import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { today } from './models/common.js';
import { rateAt } from './models/currency.js';
import { applyDiff, diffDb } from './sync.js';
import { syncDelivered, validateTimesheets } from './models/timesheetplus.js';

const press = (db, model, id, label, options) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), options).db;
const invoicesOf = (db, orderId) => search(db, 'account.move').filter((m) => m.sale_id === orderId);
const lastInvoice = (db, orderId) => invoicesOf(db, orderId).at(-1);
/** A confirmed sales order; `vals` are the order's other values. */
const confirmed = (db, order_line, vals = {}) => {
  const order = create(db, 'sale.order', { partner_id: 3, order_line, ...vals });
  return { db: press(order.db, 'sale.order', order.id, 'Confirm'), id: order.id };
};
const chair = { product_id: 1, qty: 10, price_unit: 100, tax: 14 };

test('W1: without a payment term the posted invoice is due on its own date', () => {
  const order = confirmed(seed(), [chair]);
  let db = press(order.db, 'sale.order', order.id, 'Create Invoice');
  const invoice = lastInvoice(db, order.id);
  db = press(db, 'account.move', invoice.id, 'Confirm');
  const posted = read(db, 'account.move', invoice.id);
  assert.equal(posted.invoice_date_due, posted.invoice_date);
  assert.equal(posted.invoice_date_due, today());
});

test('W10: the draft from an order has no dates and takes its rate when posted', () => {
  const usd = (db, rate) => write(db, 'res.currency', 2, { rate_ids: [{ date: today(), rate }] });
  const order = confirmed(usd(seed(), 2), [chair], { currency_id: 2 });
  let db = press(order.db, 'sale.order', order.id, 'Create Invoice');
  const draft = lastInvoice(db, order.id);
  assert.equal(draft.invoice_date, null);
  assert.equal(draft.invoice_date_due, null);
  db = press(usd(db, 4), 'account.move', draft.id, 'Confirm');
  const posted = read(db, 'account.move', draft.id);
  assert.equal(posted.invoice_date, today());
  assert.equal(posted.invoice_date_due, today());
  assert.equal(posted.invoice_currency_rate, rateAt(db, 2, today(), 1));
  assert.notEqual(posted.invoice_currency_rate, draft.invoice_currency_rate);
});

const lamp = { product_id: 7, qty: 10, price_unit: 100, tax: 14 };
const onDelivery = () => write(seed(), 'product', 7, { invoice_policy: 'delivery' });
const transferOf = (db, orderId) => search(db, 'stock.picking').find((p) => p.sale_id === orderId && !['done', 'cancel'].includes(p.state));
/** Validate the order's open transfer with `quantity` done and no backorder. */
const deliver = (db, orderId, quantity) => {
  const picking = transferOf(db, orderId);
  db = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => ({ ...l, quantity })) });
  const button = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  return button.run(db, read(db, 'stock.picking', picking.id), {}, { backorder: false }).db;
};
const giveBack = (db, pickingId, quantity) => {
  db = press(db, 'stock.picking', pickingId, 'Return');
  const back = search(db, 'stock.picking').at(-1);
  db = write(db, 'stock.picking', back.id, { move_ids: back.move_ids.map((l) => ({ ...l, qty: quantity, quantity })) });
  if (read(db, 'stock.picking', back.id).state === 'draft') db = press(db, 'stock.picking', back.id, 'Mark as Todo');
  return press(db, 'stock.picking', back.id, 'Validate');
};
const statusOf = (db, orderId) => read(db, 'sale.order', orderId).invoice_status;

test('W2: returned goods show To Invoice and the regular invoice is a credit note', () => {
  const order = confirmed(onDelivery(), [lamp]);
  const picking = transferOf(order.db, order.id);
  let db = deliver(order.db, order.id, 10);
  db = press(db, 'sale.order', order.id, 'Create Invoice');
  db = press(db, 'account.move', lastInvoice(db, order.id).id, 'Confirm');
  db = giveBack(db, picking.id, 2);
  assert.equal(statusOf(db, order.id), 'to_invoice');
  db = press(db, 'sale.order', order.id, 'Create Invoice');
  const credit = lastInvoice(db, order.id);
  assert.equal(credit.move_type, 'out_refund');
  assert.deepEqual(credit.invoice_line_ids.map((l) => l.qty), [2]);
  assert.equal(credit.amount_total, 228);
  assert.equal(read(db, 'sale.order', order.id).order_line[0].qty_invoiced, 8);
  db = press(db, 'account.move', credit.id, 'Confirm');
  assert.equal(read(db, 'account.move', credit.id).state, 'posted');
  assert.notEqual(statusOf(db, order.id), 'to_invoice');
});

test('W2: an advance above what was delivered is paid back by the final credit note, once', () => {
  const order = confirmed(onDelivery(), [lamp]);
  let db = press(order.db, 'sale.order', order.id, 'Down Payment', { method: 'percentage', amount: 50 });
  db = press(db, 'account.move', lastInvoice(db, order.id).id, 'Confirm');
  db = deliver(db, order.id, 2);
  db = press(db, 'sale.order', order.id, 'Create Invoice');
  const credit = lastInvoice(db, order.id);
  assert.equal(credit.move_type, 'out_refund');
  // Delivered 228 less the whole 570 advance.
  assert.equal(credit.amount_total, 342);
  assert.throws(() => press(db, 'sale.order', order.id, 'Create Invoice'), /Nothing left to invoice/);
  db = press(db, 'account.move', credit.id, 'Confirm');
  const net = invoicesOf(db, order.id).reduce((s, m) => s + (m.move_type === 'out_refund' ? -1 : 1) * read(db, 'account.move', m.id).amount_total, 0);
  assert.equal(Math.round(net * 100), 22800);
});

test('W5: discount, reward and shipping lines do not make an order To Invoice by themselves', () => {
  for (const extra of [
    { name: 'Discount', qty: 1, price_unit: -100, tax: 14 },
    { product_id: 4, qty: 1, price_unit: -100, tax: 14, is_reward: true },
    { product_id: 13, qty: 1, price_unit: 25, tax: 14 },
  ]) {
    const db0 = onDelivery();
    const order = confirmed(db0, [lamp]);
    // The marker fields belong to the loyalty and shipping packages: set the stored line directly.
    const db = order.db;
    const stored = db.records['sale.order'].find((o) => o.id === order.id);
    stored.order_line = [...stored.order_line, { ...extra }];
    assert.equal(statusOf(db, order.id), 'no', extra.name ?? String(extra.product_id));
    const delivered = deliver(db, order.id, 10);
    assert.equal(statusOf(delivered, order.id), 'to_invoice');
    const invoiced = press(delivered, 'sale.order', order.id, 'Create Invoice');
    assert.equal(lastInvoice(invoiced, order.id).invoice_line_ids.length, 2);
    assert.equal(statusOf(invoiced, order.id), 'invoiced');
  }
});

test('M7: an ordered-quantity line delivered beyond its order is an upselling opportunity', () => {
  const order = confirmed(seed(), [{ ...lamp, qty: 3 }]);
  let db = press(order.db, 'sale.order', order.id, 'Create Invoice');
  db = deliver(db, order.id, 5);
  assert.equal(statusOf(db, order.id), 'upselling');
  assert.ok(models['sale.order'].fields.invoice_status.options.some(([v]) => v === 'upselling'));
});

test('W8: a short delivery without backorder is Fully Invoiced once what was delivered is billed', () => {
  const order = confirmed(onDelivery(), [lamp]);
  let db = deliver(order.db, order.id, 6);
  assert.equal(statusOf(db, order.id), 'to_invoice');
  db = press(db, 'sale.order', order.id, 'Create Invoice');
  assert.equal(statusOf(db, order.id), 'invoiced');
  db = press(db, 'account.move', lastInvoice(db, order.id).id, 'Confirm');
  assert.equal(statusOf(db, order.id), 'invoiced');
});

test('W8: with a backorder open the order still has nothing to invoice', () => {
  const order = confirmed(onDelivery(), [lamp]);
  const picking = transferOf(order.db, order.id);
  let db = write(order.db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => ({ ...l, quantity: 6 })) });
  const button = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  db = button.run(db, read(db, 'stock.picking', picking.id), {}, { backorder: true }).db;
  db = press(db, 'sale.order', order.id, 'Create Invoice');
  assert.equal(statusOf(db, order.id), 'no');
});

test('M3: terms, customer reference and salesperson pass from the order to its invoice', () => {
  const db0 = seed();
  const employee = db0.records['hr.employee'].find((e) => (e.company_id ?? 1) === 1);
  const order = confirmed(db0, [chair], { note: 'Net on receipt', client_order_ref: 'PO-77', user: employee.name });
  let db = press(order.db, 'sale.order', order.id, 'Create Invoice');
  const invoice = lastInvoice(db, order.id);
  assert.equal(invoice.narration, 'Net on receipt');
  assert.equal(invoice.ref, 'PO-77');
  assert.equal(invoice.invoice_user_id, employee.id);
  const linked = write(db0, 'hr.employee', employee.id, { user_login: 'seller' });
  const byLogin = confirmed(linked, [chair], { user: 'seller' });
  assert.equal(lastInvoice(press(byLogin.db, 'sale.order', byLogin.id, 'Create Invoice'), byLogin.id).invoice_user_id, employee.id);
  const plain = confirmed(seed(), [chair]);
  db = press(plain.db, 'sale.order', plain.id, 'Create Invoice');
  assert.equal(lastInvoice(db, plain.id).ref, read(db, 'sale.order', plain.id).name);
});

const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };

test('delivery W2: a product added on the delivery becomes an order line, billed once, and survives sync', () => {
  const start = write(write(seed(), 'product', 7, { invoice_policy: 'delivery' }), 'product', 8, { invoice_policy: 'delivery', list_price: 50 });
  const order = confirmed(start, [lamp]);
  const picking = transferOf(order.db, order.id);
  const base = order.db;
  let db = write(base, 'stock.picking', picking.id, { move_ids: [...picking.move_ids, { product_id: 8, qty: 1, quantity: 1 }, { product_id: 9, qty: 2, quantity: 2 }] });
  db = press(db, 'stock.picking', picking.id, 'Validate');
  const lines = read(db, 'sale.order', order.id).order_line;
  assert.deepEqual(lines.map((l) => [l.product_id, l.qty, l.qty_delivered]), [[7, 10, 10], [8, 0, 1], [9, 0, 2]]);
  // Billed on delivery: the list price. Billed on the order: never sold, so free and only an upselling opportunity.
  assert.deepEqual([lines[1].price_unit, lines[2].price_unit], [50, 0]);
  const synced = applyDiff(base, diffDb(base, db), CLERK);
  assert.deepEqual(read(synced, 'sale.order', order.id).order_line.map((l) => l.qty_delivered), [10, 1, 2]);
  const forged = write(db, 'sale.order', order.id, { order_line: lines.map((l, i) => (i === 1 ? { ...l, qty_delivered: 5 } : l)) });
  assert.throws(() => applyDiff(base, diffDb(base, forged), CLERK), /match|deliver/i);
  // The order stays locked for anything but the delivered lines: not a price of one's own, not an undelivered product.
  for (const change of [(l, i) => (i === 1 ? { ...l, price_unit: 1 } : l), (l, i) => (i === 1 ? { ...l, product_id: 4 } : l),
    (l, i) => (i === 1 ? { ...l, name: 'Something else' } : l), (l) => ({ ...l, sale_line_key: 'same' })]) {
    const bad = write(db, 'sale.order', order.id, { order_line: lines.map(change) });
    assert.throws(() => applyDiff(base, diffDb(base, bad), CLERK), /locked|match/i);
  }
  db = press(db, 'sale.order', order.id, 'Create Invoice');
  assert.deepEqual(lastInvoice(db, order.id).invoice_line_ids.map((l) => [l.product_id, l.qty]), [[7, 10], [8, 1]]);
  assert.equal(statusOf(db, order.id), 'upselling');
});

test('delivery W7: a service no other source counts takes its delivered quantity by hand', () => {
  const start = write(seed(), 'product', 5, { invoice_policy: 'delivery' });
  const order = confirmed(start, [{ product_id: 5, qty: 10, price_unit: 100, tax: 14 }, chair]);
  const button = models['sale.order'].form.buttons.find((b) => b.label === 'Delivered Quantities');
  const so = read(order.db, 'sale.order', order.id);
  assert.ok(button.when(so, order.db));
  assert.deepEqual(button.wizard(order.db, so).fields.map((f) => f.name), ['line_0']);
  assert.throws(() => button.run(order.db, so, { line_0: -1 }), /cannot be negative/);
  const db = button.run(order.db, so, { line_0: 4 }).db;
  assert.equal(read(db, 'sale.order', order.id).order_line[0].qty_delivered, 4);
  // A clerk's sync keeps it, on a confirmed (locked) order; a timesheet on another line leaves it alone.
  assert.equal(read(applyDiff(order.db, diffDb(order.db, db), CLERK), 'sale.order', order.id).order_line[0].qty_delivered, 4);
  assert.equal(read(syncDelivered(db, order.id), 'sale.order', order.id).order_line[0].qty_delivered, 4);
  assert.equal(statusOf(db, order.id), 'to_invoice');
  // Time not validated yet leaves it alone too; validated time replaces it, and resetting that time takes it back.
  const time = create(db, 'account.analytic.line', { date: today(), employee_id: 1, project_id: 1, unit_amount: 3, billable: 'billable_time', so_id: order.id, so_line_index: 0 });
  const delivered = (x) => read(x, 'sale.order', order.id).order_line[0].qty_delivered;
  assert.equal(delivered(syncDelivered(time.db, order.id)), 4);
  const valid = validateTimesheets(time.db, [time.id], { user: 'Admin' });
  assert.equal(delivered(valid), 3);
  const reset = models['account.analytic.line'].form.buttons.find((b) => b.label.startsWith('Reset'));
  assert.equal(delivered(reset.run(valid, read(valid, 'account.analytic.line', time.id)).db), 0);
  // Time that is not billed by the hour, and other analytic lines, never made the quantity: it stays typed by hand.
  for (const vals of [{ billable: 'non_billable' }, { billable: 'billable_time', category: 'other' }]) {
    const other = create(db, 'account.analytic.line', { date: today(), employee_id: 1, project_id: 1, unit_amount: 3, so_id: order.id, so_line_index: 0, validated: true, ...vals });
    assert.equal(models['sale.order'].form.buttons.find((b) => b.label === 'Delivered Quantities').when(read(other.db, 'sale.order', order.id), other.db), true);
    if (!vals.category) assert.equal(delivered(reset.run(other.db, read(other.db, 'account.analytic.line', other.id)).db), 4);
  }
});

test('the flow measured on Odoo: down payment, regular invoice, then what a partial delivery adds', () => {
  let start = write(seed(), 'product', 1, { list_price: 100, invoice_policy: 'order' });
  start = write(start, 'product', 7, { list_price: 50, invoice_policy: 'delivery' });
  const s1 = { product_id: 1, qty: 10, price_unit: 100, tax: 14 };
  const s2 = { product_id: 7, qty: 4, price_unit: 50, tax: 14 };
  const quote = create(start, 'sale.order', { partner_id: 3, order_line: [s1, s2] });
  const draft = read(quote.db, 'sale.order', quote.id);
  assert.deepEqual([draft.amount_untaxed, draft.amount_total, draft.invoice_status], [1200, 1368, 'no']);
  let db = press(quote.db, 'sale.order', quote.id, 'Confirm');
  const picking = transferOf(db, quote.id);
  assert.equal(statusOf(db, quote.id), 'to_invoice');
  // Seven of the first product are what stays ordered; the open delivery follows.
  db = write(db, 'sale.order', quote.id, { order_line: read(db, 'sale.order', quote.id).order_line.map((l, i) => (i ? l : { ...l, qty: 7 })) });
  db = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => (l.product_id === 1 ? { ...l, qty: 7 } : l)) });
  db = press(db, 'sale.order', quote.id, 'Create Invoice', { method: 'percentage', amount: 30 });
  const advance = lastInvoice(db, quote.id);
  assert.deepEqual([advance.amount_untaxed, advance.amount_tax, advance.amount_total], [270, 37.8, 307.8]);
  db = press(db, 'account.move', advance.id, 'Confirm');
  db = press(db, 'sale.order', quote.id, 'Create Invoice');
  const regular = lastInvoice(db, quote.id);
  assert.deepEqual([regular.amount_untaxed, regular.amount_tax, regular.amount_total], [430, 60.2, 490.2]);
  assert.equal(statusOf(db, quote.id), 'no');
  db = press(db, 'account.move', regular.id, 'Confirm');
  db = write(db, 'stock.picking', picking.id, { move_ids: read(db, 'stock.picking', picking.id).move_ids.map((l) => ({ ...l, quantity: l.product_id === 1 ? 5 : 4 })) });
  const validate = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  db = validate.run(db, read(db, 'stock.picking', picking.id), {}, { backorder: true }).db;
  assert.equal(statusOf(db, quote.id), 'to_invoice');
  db = press(db, 'sale.order', quote.id, 'Create Invoice');
  const rest = lastInvoice(db, quote.id);
  assert.deepEqual([rest.move_type, rest.amount_total], ['out_invoice', 228]);
  assert.equal(statusOf(db, quote.id), 'invoiced');
});
