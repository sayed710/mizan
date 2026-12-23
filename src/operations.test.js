import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { menuModelsForApps, models, modelsForApps, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { payQuote } from './models/quoteplus.js';
import { openSession, payOrder, startSession } from './models/pos.js';
import { runOperation } from './operations.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';

const access = (apps) => ({ allowed: writableModelsForApps(apps), direct: menuModelsForApps(apps) });
const apply = (db, out) => applyDiff(db, diffDb(db, out.db), { author: 'clerk', isAdmin: false, allowed: out.allowed });
const quote = (db) => create(db, 'sale.order', { partner_id: 3, require_payment: true, prepayment_percent: 100, order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });

test('a user with Sales and Accounting registers a prepayment through the server operation; Sales alone may not', () => {
  const made = quote(seed());
  const sales = writableModelsForApps(['sales']);
  assert.throws(() => applyDiff(made.db, diffDb(made.db, payQuote(made.db, made.id, 100)), { isAdmin: false, allowed: sales }), /No access to account\./);
  // A receipt is booked into a bank journal, so registering one by hand needs the Accounting app.
  assert.throws(() => runOperation(made.db, 'sale.prepay', { id: made.id, text: '100' }, access(['sales'])), (e) => e.status === 403);
  assert.throws(() => runOperation(made.db, 'sale.prepay', { id: made.id, text: '101' }, access(['sales', 'accounting'])), /above the order total/);
  const noPayment = write(made.db, 'sale.order', made.id, { require_payment: false });
  assert.throws(() => runOperation(noPayment, 'sale.prepay', { id: made.id, text: '100' }, access(['sales', 'accounting'])), /not available/);
  const button = models['sale.order'].form.buttons.find((b) => b.label === 'Register Prepayment');
  assert.equal(button.app, 'accounting', 'hidden from a user without Accounting');
  const saved = apply(made.db, runOperation(made.db, 'sale.prepay', { id: made.id, text: '100' }, access(['sales', 'accounting'])));
  const payment = search(saved, 'account.payment').find((p) => p.sale_id === made.id);
  assert.equal(payment?.amount, 100);
  assert.equal(read(saved, 'account.move', payment.move_id).state, 'posted');
});

test('sale.prepay accepts an amount typed in Arabic-Indic digits', () => {
  const made = quote(seed());
  const saved = apply(made.db, runOperation(made.db, 'sale.prepay', { id: made.id, text: '١٠٠' }, access(['sales', 'accounting'])));
  assert.equal(search(saved, 'account.payment').find((p) => p.sale_id === made.id)?.amount, 100);
});

test('a POS-only user pays and closes through server operations, priced from the server catalog', () => {
  const db = startSession(seed(), 0).db;
  const out = runOperation(db, 'pos.pay', { cart: [{ product_id: 1, qty: 2, price_unit: 0.01 }], method: 'cash' }, access(['pos']));
  const saved = apply(db, out);
  const order = read(saved, 'pos.order', out.reply.id);
  const local = payOrder(db, { lines: order.lines, method: 'cash' });
  assert.equal(order.lines[0].price_unit, read(db, 'product', 1).list_price, 'client prices are ignored');
  assert.ok(search(saved, 'account.move').length === search(local.db, 'account.move').length);
  const closed = apply(saved, runOperation(saved, 'pos.close', { id: openSession(saved).id, counted: 1 }, access(['pos'])));
  assert.ok(!openSession(closed));
});

test('pos.pay rejects foreign-company products and accepts shared products', () => {
  const db = startSession(seed(), 0).db;
  const company = create(db, 'res.company', { name: 'Other company' });
  const foreign = write(company.db, 'product', 1, { company_id: company.id });
  const request = { cart: [{ product_id: 1, qty: 1 }], method: 'cash' };
  const before = JSON.stringify(foreign.records);
  assert.throws(() => runOperation(foreign, 'pos.pay', request, access(['pos'])), /not available in POS/);
  assert.equal(JSON.stringify(foreign.records), before, 'rejected checkout makes no writes');

  const shared = write(foreign, 'product', 1, { company_id: null });
  const out = runOperation(shared, 'pos.pay', request, access(['pos']));
  const saved = apply(shared, out);
  assert.equal(read(saved, 'pos.order', out.reply.id).lines[0].product_id, 1);
});

test('operations need the model on the user\'s own menus and refuse unknown names', () => {
  const made = quote(seed());
  assert.ok(modelsForApps(['appointments']).has('account.move'), 'appointments reach invoices through a relation');
  assert.equal(menuModelsForApps(['appointments']).has('account.move'), false, 'but cannot share or book them');
  assert.throws(() => runOperation(made.db, 'sale.prepay', { id: made.id, amount: 100 }, access(['todo'])), (e) => e.status === 403);
  for (const name of ['nope', 'constructor', '__proto__']) assert.throws(() => runOperation(made.db, name, {}, access(['sales'])), (e) => e.status === 404);
  assert.throws(() => runOperation(made.db, 'pos.pay', { cart: [], method: 'bitcoin' }, access(['pos'])), /payment method/);
});

test('a POS user refunds through server operation pos.refund: rejects mismatched tenders and enforces single refund', () => {
  let db = startSession(seed(), 100).db;
  const payOut = runOperation(db, 'pos.pay', { cart: [{ product_id: 1, qty: 1 }], method: 'cash' }, access(['pos']));
  db = apply(db, payOut);
  const orderId = payOut.reply.id;

  // Attempt mismatched tenders through pos.refund
  assert.throws(
    () => runOperation(db, 'pos.refund', { id: orderId, method: 'card' }, access(['pos'])),
    /Invalid payment|match.*original/i
  );

  // Correct refund
  const refundOut = runOperation(db, 'pos.refund', { id: orderId }, access(['pos']));
  db = apply(db, refundOut);
  const refundedOrder = read(db, 'pos.order', orderId);
  assert.equal(refundedOrder.state, 'refunded');

  // Duplicate refund through pos.refund rejected
  assert.throws(
    () => runOperation(db, 'pos.refund', { id: orderId }, access(['pos'])),
    /already refunded/i
  );
});


// The write options server/index.js gives a user with only the Sales app, for a client change and for an operation.
const salesOnly = { author: 'clerk', isAdmin: false, apps: ['sales'], allowed: writableModelsForApps(['sales']), readOnly: readOnlyForApps(['sales']), readable: modelsForApps(['sales']) };
const operate = (db, name, body) => {
  const out = runOperation(db, name, body, access(['sales']));
  return { db: applyDiff(db, diffDb(db, out.db), { ...salesOnly, allowed: out.allowed }), reply: out.reply };
};
const goodsOrder = (db = seed(), vals = {}) => create(db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 2, price_unit: 100, tax: 0 }], ...vals });

test('a Sales-only user confirms, invoices and cancels an order with goods through server operations', () => {
  const made = goodsOrder();
  const press = (db, label) => models['sale.order'].form.buttons.find((b) => b.label === label).run(db, read(db, 'sale.order', made.id), { method: 'regular' }).db;
  assert.throws(() => applyDiff(made.db, diffDb(made.db, press(made.db, 'Confirm')), salesOnly), /No access to stock\./);
  const sold = operate(made.db, 'sale.confirm', { id: made.id }).db;
  assert.equal(read(sold, 'sale.order', made.id).state, 'sale');
  assert.equal(search(sold, 'stock.picking').filter((p) => p.sale_id === made.id).length, 1);
  assert.throws(() => applyDiff(sold, diffDb(sold, press(sold, 'Create Invoice')), salesOnly), /No access to account\./);

  const billed = operate(sold, 'sale.invoice', { id: made.id, method: 'regular', amount: 0 });
  assert.equal(billed.reply.go, undefined, 'no link into Accounting');
  assert.equal(search(billed.db, 'account.move').filter((m) => m.sale_id === made.id).length, 1);
  assert.throws(() => operate(billed.db, 'sale.invoice', { id: made.id, method: 'regular' }), /Nothing left to invoice/);
  assert.throws(() => operate(billed.db, 'sale.confirm', { id: made.id }), /not available/);

  const cancelled = operate(billed.db, 'sale.cancel', { id: made.id }).db;
  assert.equal(read(cancelled, 'sale.order', made.id).state, 'cancel');
  assert.deepEqual(search(cancelled, 'stock.picking').filter((p) => p.sale_id === made.id).map((p) => p.state), ['cancel']);
  assert.deepEqual(search(cancelled, 'account.move').filter((m) => m.sale_id === made.id).map((m) => m.state), ['cancel']);
});

test('a Sales-only user takes a down payment and signs a quotation through server operations', () => {
  // Invoiced on delivery: nothing to invoice on signing, so only a down payment is offered.
  const quoted = goodsOrder(write(seed(), 'product', 7, { invoice_policy: 'delivery' }));
  const signed = operate(quoted.db, 'sale.sign', { id: quoted.id, name: 'Mona', signature: 'Mona' }).db;
  assert.equal(read(signed, 'sale.order', quoted.id).state, 'sale');
  assert.equal(read(signed, 'sale.order', quoted.id).signed_by, 'Mona');
  assert.throws(() => operate(signed, 'sale.downpayment', { id: quoted.id, method: 'regular' }), /valid invoicing method/);
  const paid = operate(signed, 'sale.downpayment', { id: quoted.id, method: 'percentage', amount: 30 }).db;
  const invoice = search(paid, 'account.move').find((m) => m.sale_id === quoted.id);
  assert.equal(invoice.invoice_line_ids[0].price_unit * invoice.invoice_line_ids[0].qty, 60);
});

test('order operations refuse a user without the order on their menus and another company\'s order', () => {
  const made = goodsOrder();
  for (const name of ['sale.confirm', 'sale.sign', 'sale.cancel', 'sale.invoice', 'sale.downpayment']) {
    assert.throws(() => runOperation(made.db, name, { id: made.id }, access(['todo'])), (e) => e.status === 403, name);
  }
  const company = create(made.db, 'res.company', { name: 'Other company' });
  const theirs = goodsOrder(company.db, { company_id: company.id });
  const out = runOperation(theirs.db, 'sale.confirm', { id: theirs.id }, access(['sales']));
  assert.throws(() => applyDiff(theirs.db, diffDb(theirs.db, out.db), { ...salesOnly, allowed: null, companies: new Set([1]) }), /compan/i);
});
