import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { today } from './models/common.js';
import { rateAt } from './models/currency.js';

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
