// A service's received quantity is typed in the Received cell of the confirmed purchase order (Odoo 20
// purchase_views.xml: `qty_received` shown once the order is confirmed, readonly unless `qty_received_method` is
// 'manual'; parity evidence E086), and that quantity drives the Bills to Receive accrual.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create, read, search, write } from './orm.js';
import { addDays, today } from './models/common.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { saveFormRecord } from './views/formSave.js';
import { accrualRows, createAccrualEntry } from './models/purchase-accrual.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { FieldInput } = await import('./ui.jsx');

const CLERK = { isAdmin: false, author: 'Clerk' };
const sync = (base, next) => applyDiff(base, diffDb(base, next), CLERK);
const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest).db;
const filter = (id) => models['purchase.order'].filters.flat().find((f) => f.id === id);
const lineField = models['purchase.order'].fields.order_line;
const received = lineField.fields.qty_delivered;
const order = (db, id) => read(db, 'purchase.order', id);

function setup() {
  let db = seed();
  const mk = (model, vals) => { const r = create(db, model, vals); db = r.db; return r.id; };
  const btr = mk('account.account', { code: '211500', name: 'Bills to Receive', account_type: 'liability_current' });
  const bnr = mk('account.account', { code: '131500', name: 'Billed Not Received', account_type: 'asset_current' });
  db = write(db, 'res.company', 1, { account_bills_to_receive_id: btr, account_billed_not_received_id: bnr });
  db = write(db, 'res.currency', 2, { rate_ids: [{ date: '2025-01-01', rate: 2 }] });
  const service = mk('product', { name: 'Consulting', type: 'service', cost: 100, purchase_method: 'receive', property_account_expense_id: 25 });
  const goods = mk('product', { name: 'Paper reams', type: 'goods', cost: 5, valuation: 'manual_periodic', purchase_method: 'receive', property_account_expense_id: 24 });
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [
    { product_id: service, qty: 2, price_unit: 50, tax: 0 },
    { product_id: goods, qty: 10, price_unit: 8, tax: 0 },
  ] });
  return { db: po.db, id: po.id, btr, bnr, service, goods };
}

/** What the form saves when the buyer types `qty` in the Received cell of line `index`. */
function typeReceived(db, id, index, qty) {
  const current = order(db, id);
  const edited = current.order_line.map((l, i) => (i === index ? lineField.onchange({ ...l, qty_delivered: qty }, 'qty_delivered', db, current, { previous: l }) : l));
  return saveFormRecord(db, 'purchase.order', id, { order_line: edited }).db;
}

const renderLines = (db, record, props) => renderToStaticMarkup(React.createElement(FieldInput, {
  db, model: 'purchase.order', fieldName: 'order_line', field: lineField, value: record.order_line, record, onChange: () => {}, label: 'Products', readonly: true, ...props,
}));
const inputs = (html) => html.match(/<input[^>]*aria-label="[^"]*"[^>]*>/g) ?? [];

test('the Received cell is editable on the service lines of a confirmed order only', () => {
  const ctx = setup();
  const rfq = order(ctx.db, ctx.id);
  assert.equal(received.editableWhenLocked(rfq.order_line[0], ctx.db, rfq), false, 'not on an RFQ');
  const db = sync(ctx.db, run(ctx.db, 'purchase.order', ctx.id, 'Confirm Order'));
  const po = order(db, ctx.id);
  assert.equal(received.editableWhenLocked(po.order_line[0], db, po), true, 'service line of a confirmed order');
  assert.equal(received.editableWhenLocked(po.order_line[1], db, po), false, 'goods are received through their receipt');
  assert.equal(received.readonly, true, 'otherwise read-only, as before');
  // The confirmed form is locked: only the service's Received cell takes input, and only when the user may write.
  const unlocked = inputs(renderLines(db, po, { unlockable: true }));
  assert.equal(unlocked.length, 1, unlocked.join('\n'));
  assert.match(unlocked[0], /aria-label="Delivered 1"/);
  assert.deepEqual(inputs(renderLines(db, po, { unlockable: false })), [], 'a user who may not write sees no input');
  assert.deepEqual(inputs(renderLines(ctx.db, rfq, { readonly: false })).filter((i) => /Delivered/.test(i)), [], 'an RFQ shows no Received input');
});

test('typing a service received quantity on the order form makes it a bill to receive, then billed, refunded and synced', () => {
  const ctx = setup();
  let db = sync(ctx.db, run(ctx.db, 'purchase.order', ctx.id, 'Confirm Order'));
  assert.equal(filter('bill_to_receive').fn(order(db, ctx.id), db), false, 'nothing received yet');

  // Partial: 1 of 2 hours received.
  db = sync(db, typeReceived(db, ctx.id, 0, 1));
  const service = order(db, ctx.id).order_line[0];
  assert.deepEqual([service.qty_delivered, service.qty, service.price_unit], [1, 2, 50], 'only the received quantity changed');
  assert.equal(filter('bill_to_receive').fn(order(db, ctx.id), db), true);
  assert.deepEqual(accrualRows(db, order(db, ctx.id), today()).map((r) => [r.product.id, r.received, r.invoiced]), [[ctx.service, 1, 0]]);

  // Full: 2 hours; the goods are partially received through their receipt.
  db = sync(db, typeReceived(db, ctx.id, 0, 2));
  const picking = search(db, 'stock.picking').find((p) => p.purchase_id === ctx.id && p.state !== 'done');
  const ready = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((m) => ({ ...m, quantity: 4 })) });
  db = sync(db, run(ready, 'stock.picking', picking.id, 'Validate', {}, { date: today() }));
  assert.deepEqual(order(db, ctx.id).order_line.map((l) => l.qty_delivered), [2, 4]);
  const out = createAccrualEntry(db, [ctx.id], { date: today(), reversal_date: addDays(today(), 1) });
  assert.deepEqual(read(out.db, 'account.move', out.id).line_ids.map((l) => [l.account_id, l.debit, l.credit]), [[25, 100, 0], [24, 32, 0], [ctx.btr, 0, 132]]);

  // Billed in full on received quantities: nothing left to receive. A refund puts the service back to receive.
  const made = button('purchase.order', 'Create Bill').run(db, order(db, ctx.id));
  const billId = Number(made.go.split('/').pop());
  db = sync(db, run(write(made.db, 'account.move', billId, { invoice_date: today(), date: today() }), 'account.move', billId, 'Confirm'));
  assert.deepEqual(accrualRows(db, order(db, ctx.id), today()), []);
  const refunded = button('account.move', 'Refund').run(db, read(db, 'account.move', billId), { refund_method: 'refund', reason: '', date: today() });
  const refund = search(refunded.db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === billId);
  db = sync(db, refund.state === 'posted' ? refunded.db : run(refunded.db, 'account.move', refund.id, 'Confirm'));
  assert.deepEqual(accrualRows(db, order(db, ctx.id), today()).map((r) => [r.product.id, r.received, r.invoiced]), [[ctx.service, 2, 0], [ctx.goods, 4, 0]]);
});

test('a foreign-currency order accrues the typed service quantity in its currency', () => {
  const ctx = setup();
  let db = write(ctx.db, 'purchase.order', ctx.id, { currency_id: 2 });
  db = sync(ctx.db, run(db, 'purchase.order', ctx.id, 'Confirm Order'));
  db = sync(db, typeReceived(db, ctx.id, 0, 2));
  const out = createAccrualEntry(db, [ctx.id], { date: today(), reversal_date: addDays(today(), 1) });
  const [expense] = read(out.db, 'account.move', out.id).line_ids;
  assert.deepEqual([expense.account_id, expense.debit, expense.amount_currency, expense.currency_id], [25, 50, 100, 2], '100 EUR at 2 per USD');
});

test('the server refuses a service received quantity on an unconfirmed order or below zero', () => {
  const ctx = setup();
  const setService = (db, qty) => write(db, 'purchase.order', ctx.id, { order_line: order(db, ctx.id).order_line.map((l, i) => (i === 0 ? { ...l, qty_delivered: qty } : l)) });
  assert.throws(() => setService(ctx.db, 1), /only be recorded on a confirmed purchase order/);
  const confirmed = run(ctx.db, 'purchase.order', ctx.id, 'Confirm Order');
  assert.throws(() => setService(confirmed, -1), /cannot be negative/);
  // The same refusal reaches an edit that arrives by sync.
  const draftEdit = { ...ctx.db, records: { ...ctx.db.records, 'purchase.order': ctx.db.records['purchase.order'].map((o) => (o.id === ctx.id ? { ...o, order_line: o.order_line.map((l, i) => (i === 0 ? { ...l, qty_delivered: 2 } : l)) } : o)) } };
  assert.throws(() => sync(ctx.db, draftEdit), /only be recorded on a confirmed purchase order/);
  const db = sync(ctx.db, confirmed);
  assert.equal(order(setService(db, 1.5), ctx.id).order_line[0].qty_delivered, 1.5);
  // Cancelling keeps the recorded service quantity (unchanged values are never refused).
  assert.equal(read(run(setService(db, 1), 'purchase.order', ctx.id, 'Cancel'), 'purchase.order', ctx.id).state, 'cancel');
});

test('a service received quantity cannot enter with the RFQ or with the write that confirms it; an order created confirmed may carry one', () => {
  const ctx = setup();
  const lines = (db, qty) => order(db, ctx.id).order_line.map((l, i) => (i === 0 ? { ...l, qty_delivered: qty } : l));
  const rfq = { partner_id: 2, order_line: [{ product_id: ctx.service, qty: 2, price_unit: 50, tax: 0, qty_delivered: 1 }] };
  assert.throws(() => create(ctx.db, 'purchase.order', rfq), /only be recorded on a confirmed purchase order/, 'not on a new RFQ');
  assert.equal(create(ctx.db, 'purchase.order', { ...rfq, order_line: [{ ...rfq.order_line[0], qty_delivered: 0 }] }).db.records['purchase.order'].length, ctx.db.records['purchase.order'].length + 1, 'a zero quantity is no receipt');
  // Confirming and recording in one write is refused, by the ORM and by sync.
  assert.throws(() => write(ctx.db, 'purchase.order', ctx.id, { state: 'purchase', order_line: lines(ctx.db, 1) }), /only be recorded on a confirmed purchase order/);
  const together = { ...ctx.db, records: { ...ctx.db.records, 'purchase.order': ctx.db.records['purchase.order'].map((o) => (o.id === ctx.id ? { ...o, state: 'purchase', order_line: lines(ctx.db, 1) } : o)) } };
  assert.throws(() => sync(ctx.db, together), /only be recorded on a confirmed purchase order/);
  // An order created already confirmed (an import, or an order confirmed offline) keeps its services' quantities.
  const imported = create(ctx.db, 'purchase.order', { ...rfq, state: 'purchase' });
  assert.equal(order(imported.db, imported.id).order_line[0].qty_delivered, 1);
  assert.equal(order(sync(ctx.db, imported.db), imported.id).order_line[0].qty_delivered, 1, 'the same by sync');
  // A recorded quantity survives cancel, set to draft and confirming again, as it is not changed.
  let db = sync(ctx.db, run(ctx.db, 'purchase.order', ctx.id, 'Confirm Order'));
  db = sync(db, write(db, 'purchase.order', ctx.id, { order_line: lines(db, 1) }));
  db = sync(db, run(db, 'purchase.order', ctx.id, 'Cancel'));
  db = sync(db, write(db, 'purchase.order', ctx.id, { state: 'draft' }));
  db = sync(db, run(db, 'purchase.order', ctx.id, 'Confirm Order'));
  assert.deepEqual([order(db, ctx.id).state, order(db, ctx.id).order_line[0].qty_delivered], ['purchase', 1]);
});

test('a service received quantity must be a number', () => {
  const ctx = setup();
  const db = sync(ctx.db, run(ctx.db, 'purchase.order', ctx.id, 'Confirm Order'));
  const setService = (qty) => write(db, 'purchase.order', ctx.id, { order_line: order(db, ctx.id).order_line.map((l, i) => (i === 0 ? { ...l, qty_delivered: qty } : l)) });
  for (const bad of [true, [3], '2', NaN, Infinity]) assert.throws(() => setService(bad), /must be a number/, String(bad));
  assert.equal(order(setService(0.25), ctx.id).order_line[0].qty_delivered, 0.25, 'fractions are fine');
  assert.equal(order(setService(null), ctx.id).order_line[0].qty_delivered, null, 'an emptied cell is no receipt');
  assert.throws(() => create(ctx.db, 'purchase.order', { partner_id: 2, state: 'purchase', order_line: [{ product_id: ctx.service, qty: 1, price_unit: 5, tax: 0, qty_delivered: true }] }), /must be a number/, 'also on create');
});
