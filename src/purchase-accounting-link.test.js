import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFilters, create, read, search, write } from './orm.js';
import { addDays, today } from './models/common.js';
import { menusFor, models } from './models/index.js';
import { seed } from './seed.js';
import { defaultTaxRepartitionLines, replaceTaxSnapshot, taxSnapshot } from './models/taxes.js';
import { applyDiff, diffDb } from './sync.js';
import { accrualEntryLines, accrualRows, accrualWizardSpec, createAccrualEntry, invoicedQtyAt, orderDisplayName, purchaseAccrualAccount, receivedQtyAt, unitPriceText } from './models/purchase-accrual.js';
import { orderBills } from './models/purchaseaccounting.js';
import { postAutoPostMoves } from './models/accounting.js';
import { reverseEntry } from './models/pay.js';
import { budgetReport, normalizeDistribution, stockBillCosts } from './models/analyticplus.js';
import { analyticActualLines } from './models/finance.js';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { FieldInput } = await import('./ui.jsx');

const CLERK = { isAdmin: false, author: 'Clerk' };
const sync = (base, next) => applyDiff(base, diffDb(base, next), CLERK);
const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest).db;
const filter = (id) => models['purchase.order'].filters.flat().find((f) => f.id === id);
const accrualAction = models['purchase.order'].listActions.find((a) => a.label === 'Accrued Expense Entry');
const order = (db, id) => read(db, 'purchase.order', id);
const lineOf = (db, id, productId) => order(db, id).order_line.find((l) => l.product_id === productId);

/** Seed plus accrual accounts, a foreign currency with fixed rates and three kinds of product. */
function setup() {
  let db = seed();
  const mk = (vals) => { const r = create(db, 'account.account', vals); db = r.db; return r.id; };
  const btr = mk({ code: '211500', name: 'Bills to Receive', account_type: 'liability_current' });
  const bnr = mk({ code: '131500', name: 'Billed Not Received', account_type: 'asset_current' });
  const catBtr = mk({ code: '211600', name: 'Category Bills to Receive', account_type: 'liability_current' });
  db = write(db, 'res.company', 1, { account_bills_to_receive_id: btr, account_billed_not_received_id: bnr });
  // 1 USD (company currency) buys 2 EUR until March 2026, then 4 EUR.
  db = write(db, 'res.currency', 2, { rate_ids: [{ date: '2025-01-01', rate: 2 }, { date: '2026-03-01', rate: 4 }] });
  const mkProduct = (vals) => { const r = create(db, 'product', vals); db = r.db; return r.id; };
  const service = mkProduct({ name: 'Consulting', type: 'service', cost: 100, purchase_method: 'purchase', property_account_expense_id: 25 });
  const periodic = mkProduct({ name: 'Paper reams', type: 'goods', cost: 5, valuation: 'manual_periodic', purchase_method: 'receive', property_account_expense_id: 24 });
  const perpetual = mkProduct({ name: 'Chairs (perpetual)', type: 'goods', cost: 7, cost_method: 'average', purchase_method: 'receive' });
  return { db, btr, bnr, catBtr, service, periodic, perpetual };
}

function confirmedOrder(db, vals) {
  const po = create(db, 'purchase.order', { partner_id: 2, ...vals });
  return { db: run(po.db, 'purchase.order', po.id, 'Confirm Order'), id: po.id };
}

/** Validate the order's open receipt on `date`, receiving `qty` per product (the rest becomes a backorder). */
function receive(db, poId, date, qty) {
  const picking = search(db, 'stock.picking').find((p) => p.purchase_id === poId && ['ready', 'waiting', 'draft'].includes(p.state));
  const moves = picking.move_ids.map((m) => ({ ...m, quantity: qty[m.product_id] ?? 0 }));
  const ready = write(db, 'stock.picking', picking.id, { move_ids: moves });
  return run(ready, 'stock.picking', picking.id, 'Validate', {}, { date });
}

/** Create the order's bill, date it and post it. */
function bill(db, poId, date) {
  const out = button('purchase.order', 'Create Bill').run(db, order(db, poId));
  const id = Number(out.go.split('/').pop());
  const dated = write(out.db, 'account.move', id, { invoice_date: date, date });
  return { db: run(dated, 'account.move', id, 'Confirm'), id };
}

test('order currency: product cost converts at the order date, vendor prices come from Apply Vendor Prices', () => {
  const { db, service } = setup();
  const lines = models['purchase.order'].fields.order_line;
  const record = { partner_id: 2, currency_id: 2, date_order: '2026-02-15', company_id: 1 };
  assert.equal(lines.onchange({ product_id: service, qty: 1 }, 'product_id', db, record).price_unit, 200);
  assert.equal(lines.onchange({ product_id: service, qty: 1 }, 'product_id', db, { ...record, date_order: '2026-04-01' }).price_unit, 400);
  // Company currency: the cost as is.
  assert.equal(lines.onchange({ product_id: service, qty: 1 }, 'product_id', db, { ...record, currency_id: null }).price_unit, 100);
  // Another field changing keeps the price, as Odoo keeps the price when only the order's currency changes.
  assert.equal(lines.onchange({ product_id: service, qty: 3, price_unit: 55 }, 'qty', db, record).price_unit, 55);
  const withSeller = create(db, 'product.supplierinfo', { partner_id: 2, product_id: service, price: 90, currency_id: 2 }).db;
  // A vendor row does not leave the company-currency cost on a foreign order: the cost is converted, and the vendor
  // price is applied by Apply Vendor Prices, already in the order's currency.
  assert.equal(lines.onchange({ product_id: service, qty: 1 }, 'product_id', withSeller, record).price_unit, 200);
  const apply = models['purchase.order'].form.buttons.find((b) => b.label === 'Apply Vendor Prices');
  const rfq = create(withSeller, 'purchase.order', { ...record, order_line: [{ product_id: service, qty: 1, price_unit: 200, tax: 0 }] });
  assert.equal(order(apply.run(rfq.db, order(rfq.db, rfq.id)).db, rfq.id).order_line[0].price_unit, 90);
});

test('foreign-currency order: receipt valued at the receipt date rate, bill in the order currency at the bill date rate', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { currency_id: 2, date_order: '2026-02-01', order_line: [{ product_id: ctx.perpetual, qty: 4, price_unit: 20, tax: 0 }] });
  db = po.db;
  const received = receive(db, po.id, '2026-02-10', { [ctx.perpetual]: 4 });
  const layer = search(received, 'stock.valuation.layer').find((l) => l.product_id === ctx.perpetual && !read(db, 'stock.valuation.layer', l.id));
  assert.equal(layer.value, 40, '4 x 20 EUR at 2 EUR per USD');
  // Sync replays receipts dated within a day of the server's date only, so this past-dated one is not synced.
  db = received;
  const billed = bill(db, po.id, '2026-03-10');
  const move = read(billed.db, 'account.move', billed.id);
  assert.equal(move.currency_id, 2);
  assert.equal(move.state, 'posted');
  const payable = move.line_ids.find((l) => l.account_type === 'liability_payable' || read(billed.db, 'account.account', l.account_id)?.account_type === 'liability_payable');
  assert.equal(payable.credit, 20, '80 EUR at 4 EUR per USD');
  assert.equal(payable.amount_currency, -80);
  db = sync(db, billed.db);
  assert.equal(order(db, po.id).invoice_status, 'invoiced');
});

test('Bill to Receive and Prepaid Expense filters follow partial receipts, bills and refunds', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { order_line: [{ product_id: ctx.periodic, qty: 10, price_unit: 5, tax: 0 }] });
  db = po.db;
  const btr = (d) => filter('bill_to_receive').fn(order(d, po.id), d);
  const prepaid = (d) => filter('prepaid_expense').fn(order(d, po.id), d);
  assert.deepEqual([btr(db), prepaid(db)], [false, false], 'nothing received or billed');
  db = sync(db, receive(db, po.id, today(), { [ctx.periodic]: 4 }));
  assert.deepEqual([btr(db), prepaid(db)], [true, false], 'received 4, billed 0');
  const first = bill(db, po.id, today());
  db = sync(db, first.db);
  assert.deepEqual([btr(db), prepaid(db)], [false, false], 'received 4, billed 4');
  const line = lineOf(db, po.id, ctx.periodic);
  const extra = create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, purchase_id: po.id, invoice_date: today(), date: today(),
    invoice_line_ids: [{ product_id: ctx.periodic, purchase_line_id: line.id, qty: 3, price_unit: 5, tax: 0 }] });
  db = sync(db, run(extra.db, 'account.move', extra.id, 'Confirm'));
  assert.deepEqual([btr(db), prepaid(db)], [false, true], 'received 4, billed 7');
  const refunded = button('account.move', 'Refund').run(db, read(db, 'account.move', extra.id), { refund_method: 'refund', reason: '', date: today() });
  const refund = search(refunded.db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === extra.id);
  const posted = refund.state === 'posted' ? refunded.db : run(refunded.db, 'account.move', refund.id, 'Confirm');
  db = sync(db, posted);
  assert.equal(lineOf(db, po.id, ctx.periodic).qty_invoiced, 4);
  assert.deepEqual([btr(db), prepaid(db)], [false, false], 'refund takes the extra billing back');
  // A draft RFQ never matches.
  const rfq = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: ctx.periodic, qty: 1, price_unit: 5, qty_delivered: 1 }] });
  assert.equal(filter('bill_to_receive').fn(order(rfq.db, rfq.id), rfq.db), false);
});

test('Bills smart button counts the order bills and refunds and opens them', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { order_line: [{ product_id: ctx.service, qty: 2, price_unit: 100, tax: 0 }] });
  db = bill(po.db, po.id, today()).db;
  const smart = models['purchase.order'].form.smart.find((s) => s.label === 'Bills');
  assert.equal(smart.value(db, order(db, po.id)), 1);
  const billId = orderBills(db, order(db, po.id))[0].id;
  assert.equal(smart.target(order(db, po.id), db), `accounting/bills/${billId}`);
  const refunded = button('account.move', 'Refund').run(db, read(db, 'account.move', billId), { refund_method: 'refund', reason: '', date: today() });
  db = refunded.db;
  const ids = orderBills(db, order(db, po.id)).map((m) => m.id);
  assert.equal(smart.value(db, order(db, po.id)), 2);
  assert.equal(smart.target(order(db, po.id), db), `accounting/entries?view=list&rel=id:${ids.join(',')}`);
});

test('accrual accounts: the category account wins over the company default', () => {
  const ctx = setup();
  let db = ctx.db;
  const product = read(db, 'product', ctx.periodic);
  assert.equal(purchaseAccrualAccount(db, product, 'bills_to_receive', 1), ctx.btr);
  assert.equal(purchaseAccrualAccount(db, product, 'billed_not_received', 1), ctx.bnr);
  const categ = create(db, 'product.category', { name: 'Stationery', property_account_bills_to_receive_id: ctx.catBtr });
  db = write(categ.db, 'product', ctx.periodic, { categ_id: categ.id });
  assert.equal(purchaseAccrualAccount(db, read(db, 'product', ctx.periodic), 'bills_to_receive', 1), ctx.catBtr);
  assert.equal(purchaseAccrualAccount(db, read(db, 'product', ctx.periodic), 'billed_not_received', 1), ctx.bnr);
  const company = models['res.company'];
  assert.equal(company.fields.account_bills_to_receive_id.label, 'Bills to Receive Account');
  assert.equal(company.fields.account_billed_not_received_id.label, 'Billed Not Received Account');
});

/** An order with a service, periodic and perpetual goods: received 4 + 3 on 20 Jan, the other 6 on 10 Feb, billed in full on 15 Feb. */
function januaryOrder(extra = {}) {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { date_order: '2026-01-10', order_line: [
    { product_id: ctx.service, qty: 2, price_unit: 100, tax: 0 },
    { product_id: ctx.periodic, qty: 10, price_unit: 5, tax: 0, discount: 10 },
    { product_id: ctx.perpetual, qty: 3, price_unit: 7, tax: 0 },
  ], ...extra });
  db = sync(ctx.db, po.db);
  // Sync replays receipts dated within a day of the server's date only: these past receipts stay local.
  db = receive(db, po.id, '2026-01-20', { [ctx.periodic]: 4, [ctx.perpetual]: 3 });
  db = receive(db, po.id, '2026-02-10', { [ctx.periodic]: 6 });
  const billed = bill(db, po.id, '2026-02-15');
  db = sync(db, billed.db);
  return { ...ctx, db, po: po.id, billId: billed.id };
}

test('quantities at a date replay receipts and bills dated up to it', () => {
  const ctx = januaryOrder();
  const po = order(ctx.db, ctx.po);
  assert.deepEqual(receivedQtyAt(ctx.db, po, '2026-01-31'), [0, 4, 3], 'a service is not received by billing it on ordered quantities');
  assert.deepEqual(invoicedQtyAt(ctx.db, po, '2026-01-31'), [0, 0, 0]);
  assert.deepEqual(receivedQtyAt(ctx.db, po, '2026-02-12'), [0, 10, 3]);
  assert.deepEqual(invoicedQtyAt(ctx.db, po, '2026-02-20'), [2, 10, 3]);
  assert.deepEqual(receivedQtyAt(ctx.db, po, today()), po.order_line.map((l) => l.qty_delivered ?? 0));
  // Goods are billed as received; the service billed on ordered quantities with nothing received is billed not received.
  assert.deepEqual(accrualRows(ctx.db, po, '2026-02-20').map((r) => [r.index, r.received, r.invoiced, r.qtyToBill, r.amountToBill]), [[0, 0, 2, -2, -200]]);
});

test('accrued expense entry as of a past date: periodic goods accrued, unreceived service and perpetual goods left out, reversal on the next day', () => {
  const ctx = januaryOrder();
  let db = ctx.db;
  const spec = accrualWizardSpec(db, [ctx.po]);
  const defaults = Object.fromEntries(spec.fields.map((f) => [f.name, f.default ?? null]));
  assert.equal(spec.title, 'Create Bills to Receive Entry');
  assert.equal(spec.confirmLabel, 'Create Entry');
  assert.equal(defaults.date, today(), 'the entry is dated as of today');
  assert.equal(defaults.reversal_date, addDays(today(), 1));
  assert.equal(read(db, 'account.journal', defaults.journal_id).type, 'general');
  assert.deepEqual(spec.onchange({ ...defaults, date: '2026-03-31', reversal_date: '2026-03-01' }, 'date'), { reversal_date: '2026-04-01' });
  assert.deepEqual(spec.onchange({ ...defaults, date: '2026-01-31', reversal_date: '2026-03-01' }, 'date'), {}, 'a later reversal date stays');
  assert.throws(() => createAccrualEntry(db, [ctx.po], { ...defaults, date: '2026-01-31', reversal_date: '2026-01-31' }), /Reversal date must be posterior to date/);

  const out = accrualAction.run(db, [ctx.po], { ...defaults, date: '2026-01-31', reversal_date: '2026-02-01' });
  const entry = read(out.db, 'account.move', out.id);
  assert.equal(entry.state, 'posted');
  assert.equal(entry.date, '2026-01-31');
  assert.equal(entry.ref, 'Bills to receive entry as of 2026-01-31');
  assert.equal(entry.purchase_id ?? null, null, 'the accrual is not a bill of the order');
  const byAccount = (id) => entry.line_ids.filter((l) => l.account_id === id);
  assert.deepEqual(byAccount(25), [], 'the service billed on ordered quantities is not received yet');
  assert.deepEqual(byAccount(24).map((l) => [l.debit, l.credit]), [[18, 0]], 'periodic goods: 4 x 5 less 10%');
  assert.match(byAccount(24)[0].name, new RegExp(`^${order(db, ctx.po).name} - Paper reams; 0\\.0 Units Billed, 4\\.0 Units Received at \\$4\\.50 each$`));
  assert.deepEqual(byAccount(ctx.btr).map((l) => [l.debit, l.credit, l.name]), [[0, 18, 'Accrued total']]);
  assert.equal(entry.line_ids.length, 2, 'perpetual goods sit on the stock interim account already');
  const reversal = search(out.db, 'account.move').find((m) => m.reversed_entry_id === entry.id);
  assert.equal(reversal.date, '2026-02-01');
  assert.equal(reversal.state, 'posted');
  assert.equal(reversal.ref, 'Reversal of: Bills to receive entry as of 2026-01-31');
  const lines = order(out.db, ctx.po).order_line;
  assert.deepEqual(lines.map((l) => l.accrual_move_ids ?? []), [[], [entry.id], []]);
  assert.ok(out.db.messages.some((m) => m.model === 'purchase.order' && m.res_id === ctx.po && String(m.body).startsWith(`Accrual entry created on 2026-01-31: ${entry.name}. And its reverse entry: ${reversal.name}.`)));

  db = sync(db, out.db);
  // The lines carry an accrual still standing on 31 January: a second run for that date has nothing to accrue.
  assert.throws(() => createAccrualEntry(db, [ctx.po], { ...defaults, date: '2026-01-31', reversal_date: '2026-02-01' }), /anything to invoice/);
  // On 12 February the January accrual is reversed and the second receipt is in: accrue again.
  const feb = createAccrualEntry(db, [ctx.po], { ...defaults, date: '2026-02-12', reversal_date: addDays(today(), 10) });
  const febEntry = read(feb.db, 'account.move', feb.id);
  assert.deepEqual(febEntry.line_ids.filter((l) => l.account_id === 24).map((l) => l.debit), [45], '10 received at 4.50');
  const scheduled = search(feb.db, 'account.move').find((m) => m.reversed_entry_id === feb.id);
  assert.equal(scheduled.state, 'draft', 'a reversal in the future waits for its date');
  assert.equal(scheduled.auto_post, 'at_date');
  assert.equal(scheduled.date, addDays(today(), 10));
  db = sync(db, feb.db);
  assert.equal(read(db, 'account.move', feb.id).state, 'posted');
});

test('billed before received: Billed not received entry valued at the billed price, mixed currencies refused', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { date_order: '2026-03-01', order_line: [{ product_id: ctx.periodic, qty: 5, price_unit: 10, tax: 0 }] });
  db = po.db;
  const line = lineOf(db, po.id, ctx.periodic);
  const early = create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, purchase_id: po.id, invoice_date: '2026-03-05', date: '2026-03-05',
    invoice_line_ids: [{ product_id: ctx.periodic, purchase_line_id: line.id, qty: 5, price_unit: 12, tax: 0 }] });
  db = run(early.db, 'account.move', early.id, 'Confirm');
  db = receive(db, po.id, '2026-03-20', { [ctx.periodic]: 2 });
  const out = createAccrualEntry(db, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  const entry = read(out.db, 'account.move', out.id);
  assert.equal(entry.ref, 'Billed not received entry as of 2026-03-10');
  assert.deepEqual(entry.line_ids.filter((l) => l.account_id === 24).map((l) => [l.debit, l.credit]), [[0, 60]], '5 billed at 12');
  assert.deepEqual(entry.line_ids.filter((l) => l.account_id === ctx.bnr).map((l) => [l.debit, l.credit]), [[60, 0]]);
  // After the receipt on 20 March, 2 of the 5 billed are received at the order price: 60 billed less 2 x 10.
  const late = createAccrualEntry(out.db, [po.id], { date: '2026-03-25', reversal_date: '2026-03-26' });
  assert.deepEqual(read(late.db, 'account.move', late.id).line_ids.filter((l) => l.account_id === 24).map((l) => l.credit), [40]);

  const foreign = confirmedOrder(db, { currency_id: 2, order_line: [{ product_id: ctx.service, qty: 1, price_unit: 10, tax: 0 }] });
  assert.throws(() => createAccrualEntry(foreign.db, [po.id, foreign.id], { date: '2026-03-10', reversal_date: '2026-03-11' }), /Cannot create an accrual entry with orders in different currencies\./);
});

test('foreign-currency accrual converts at the accrual date and keeps the order currency amounts', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { currency_id: 2, date_order: '2026-01-05', order_line: [{ product_id: ctx.service, qty: 2, price_unit: 100, tax: 0 }] });
  assert.throws(() => createAccrualEntry(po.db, [po.id], { date: '2026-01-31', reversal_date: '2026-02-01' }), /anything to invoice/, 'nothing received on the service yet');
  // The service's received quantity is entered on the line (Odoo's manual received quantity).
  const current = order(po.db, po.id);
  po.db = write(po.db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => ({ ...l, qty_delivered: 2 })) });
  const jan = createAccrualEntry(po.db, [po.id], { date: '2026-01-31', reversal_date: '2026-02-01' });
  const expense = read(jan.db, 'account.move', jan.id).line_ids.find((l) => l.account_id === 25);
  assert.deepEqual([expense.debit, expense.currency_id, expense.amount_currency], [100, 2, 200], '200 EUR at 2 EUR per USD');
  const mar = createAccrualEntry(po.db, [po.id], { date: '2026-03-31', reversal_date: '2026-04-01' });
  assert.equal(read(mar.db, 'account.move', mar.id).line_ids.find((l) => l.account_id === 25).debit, 50, '200 EUR at 4 EUR per USD');
});

test('manual amount accrues one order on the chosen account', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { order_line: [{ product_id: ctx.periodic, qty: 5, price_unit: 10, tax: 0 }] });
  assert.throws(() => createAccrualEntry(po.db, [po.id], { date: '2026-01-31', reversal_date: '2026-02-01' }), /anything to invoice/);
  assert.throws(() => createAccrualEntry(po.db, [po.id], { date: '2026-01-31', reversal_date: '2026-02-01', amount: 30 }), /Select an Accrual Account/);
  const out = createAccrualEntry(po.db, [po.id], { date: '2026-01-31', reversal_date: '2026-02-01', amount: 30, account_id: ctx.btr });
  const lines = read(out.db, 'account.move', out.id).line_ids.map((l) => [l.account_id, l.name, l.debit, l.credit]);
  assert.deepEqual(lines, [[24, 'Manual entry', 30, 0], [ctx.btr, 'Accrued total', 0, 30]]);
});

test('services accrue their received quantity, not the ordered one: billed not received until received, labels as Odoo 20.1', () => {
  const ctx = setup();
  let db = write(ctx.db, 'product', ctx.periodic, { name: 'MIZAN-PARITY purchase desc' });
  const po = confirmedOrder(db, { order_line: [
    { product_id: ctx.periodic, qty: 10, price_unit: 80, tax: 0 },
    { product_id: ctx.service, qty: 2, price_unit: 50, tax: 0 },
  ] });
  db = sync(db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.periodic]: 4 }));
  const spec = accrualWizardSpec(db, [po.id]);
  const defaults = Object.fromEntries(spec.fields.map((f) => [f.name, f.default ?? null]));
  // Received 4 goods, nothing on the service: only the goods are bills to receive.
  const preview = accrualEntryLines(db, [{ ...order(db, po.id), partner_ref: 'VREF1' }], { date: today() });
  assert.equal(orderDisplayName({ name: 'P00001', partner_ref: 'VREF1' }), 'P00001 (VREF1)');
  assert.equal(orderDisplayName({ name: 'P00001', partner_ref: '' }), 'P00001');
  assert.deepEqual(preview.lines.map((l) => [l.name, l.debit, l.credit]), [
    [`${order(db, po.id).name} (VREF1) - MIZAN-PARITY purc...; 0.0 Units Billed, 4.0 Units Received at $80.00 each`, 320, 0],
    ['Accrued total', 0, 320],
  ]);
  const out = accrualAction.run(db, [po.id], defaults);
  db = sync(db, out.db);
  const entry = read(db, 'account.move', out.id);
  assert.deepEqual([entry.state, entry.date, entry.ref], ['posted', today(), `Bills to receive entry as of ${today()}`]);
  const reversal = search(db, 'account.move').find((m) => m.reversed_entry_id === entry.id);
  assert.deepEqual([reversal.state, reversal.date, reversal.ref], ['draft', addDays(today(), 1), `Reversal of: Bills to receive entry as of ${today()}`]);

  // The bill takes the service's ordered 2 hours and the 4 goods received: the service is billed not received.
  const billed = bill(db, po.id, today());
  db = sync(db, billed.db);
  assert.ok(read(db, 'account.move', billed.id).invoice_line_ids.every((l) => !('accrual_move_ids' in l)), 'bill lines do not inherit the accrual links');
  const rows = () => accrualRows(db, order(db, po.id), today()).map((r) => [r.product.id, r.received, r.invoiced, r.qtyToBill]);
  assert.deepEqual(rows(), [[ctx.service, 0, 2, -2]], 'the goods still carry the standing accrual');
  assert.equal(filter('prepaid_expense').fn(order(db, po.id), db), true);
  const bnr = createAccrualEntry(db, [po.id], { ...defaults, date: today(), reversal_date: addDays(today(), 1) });
  const bnrEntry = read(bnr.db, 'account.move', bnr.id);
  assert.equal(bnrEntry.ref, `Billed not received entry as of ${today()}`);
  assert.deepEqual(bnrEntry.line_ids.map((l) => [l.account_id, l.debit, l.credit]), [[25, 0, 100], [ctx.bnr, 100, 0]]);
  assert.match(bnrEntry.line_ids[0].name, /; 2\.0 Units Billed, 0\.0 Units Received at \$50\.00 each$/);

  // The service's received quantity is entered on the line; a refund then leaves 1 hour received and not billed.
  const current = order(db, po.id);
  db = sync(db, write(db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => (l.product_id === ctx.service ? { ...l, qty_delivered: 1 } : l)) }));
  assert.deepEqual(rows(), [[ctx.service, 1, 2, -1]]);
  const billId = orderBills(db, order(db, po.id)).find((m) => m.move_type === 'in_invoice').id;
  const refunded = button('account.move', 'Refund').run(db, read(db, 'account.move', billId), { refund_method: 'refund', reason: '', date: today() });
  const refund = search(refunded.db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === billId);
  db = sync(db, refund.state === 'posted' ? refunded.db : run(refunded.db, 'account.move', refund.id, 'Confirm'));
  assert.deepEqual(rows(), [[ctx.service, 1, 0, 1]], 'refunded: the received hour is a bill to receive');
  assert.equal(filter('bill_to_receive').fn(order(db, po.id), db), true);
});

test('product category form lists the purchase accrual accounts after the expense account', () => {
  const group = models['product.category'].form.tabs.find((t) => t.label === 'Accounting').groups[0];
  assert.deepEqual(group.slice(0, 4), ['property_account_income_categ_id', 'property_account_expense_categ_id', 'property_account_bills_to_receive_id', 'property_account_billed_not_received_id']);
});

/** Post a bill (or refund) of `poId` dated `date` with `lines`; `vals` adds header fields such as a currency. */
function postedBill(db, poId, date, lines, vals = {}) {
  const made = create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, purchase_id: poId, invoice_date: date, date, invoice_line_ids: lines, ...vals });
  return { db: run(made.db, 'account.move', made.id, 'Confirm'), id: made.id };
}
const expenseOf = (db, id) => read(db, 'account.move', id).line_ids.filter((l) => l.account_id === 24).map((l) => [l.debit, l.credit]);

test('billed not received with a price-included tax accrues the untaxed billed value once, in full and after a partial receipt', () => {
  const ctx = setup();
  let db = ctx.db;
  const taxAccount = search(db, 'account.account').find((a) => a.code === '131000');
  const tax = create(db, 'account.tax', { name: 'VAT 20% included', amount: 20, amount_type: 'percent', type_tax_use: 'purchase', price_include: true, ...defaultTaxRepartitionLines(taxAccount.id, []) });
  db = tax.db;
  const included = replaceTaxSnapshot(taxSnapshot(read(db, 'account.tax', tax.id), db));
  const po = confirmedOrder(db, { date_order: '2026-03-01', order_line: [{ product_id: ctx.periodic, qty: 2, price_unit: 120, ...included }] });
  db = po.db;
  const line = lineOf(db, po.id, ctx.periodic);
  db = postedBill(db, po.id, '2026-03-05', [{ product_id: ctx.periodic, purchase_line_id: line.id, qty: 2, price_unit: 120, ...included }]).db;
  const full = createAccrualEntry(db, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  assert.deepEqual(expenseOf(full.db, full.id), [[0, 200]], '2 x 120 tax included is 200 untaxed, not 166.67');
  db = receive(db, po.id, '2026-03-20', { [ctx.periodic]: 1 });
  const partial = createAccrualEntry(db, [po.id], { date: '2026-03-25', reversal_date: '2026-03-26' });
  assert.deepEqual(expenseOf(partial.db, partial.id), [[0, 100]], '200 billed less 1 received at 100 untaxed');
});

test('billed not received: a bill in another currency than the order is converted to the order currency', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { date_order: '2026-02-01', order_line: [{ product_id: ctx.periodic, qty: 5, price_unit: 10, tax: 0 }] });
  const line = lineOf(po.db, po.id, ctx.periodic);
  // 5 x 24 EUR on 5 February, 2 EUR per USD: 60 USD.
  const billed = postedBill(po.db, po.id, '2026-02-05', [{ product_id: ctx.periodic, purchase_line_id: line.id, qty: 5, price_unit: 24, tax: 0 }], { currency_id: 2 });
  assert.equal(read(billed.db, 'account.move', billed.id).currency_id, 2);
  const out = createAccrualEntry(billed.db, [po.id], { date: '2026-02-10', reversal_date: '2026-02-11' });
  assert.deepEqual(expenseOf(out.db, out.id), [[0, 60]]);
});

test('billed not received: a posted bill linked to the order only by its header carries its value to the lines it fills', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { date_order: '2026-03-01', order_line: [
    { product_id: ctx.periodic, qty: 3, price_unit: 10, tax: 0 },
    { product_id: ctx.periodic, qty: 2, price_unit: 10, tax: 0 },
  ] });
  db = postedBill(po.db, po.id, '2026-03-05', [{ product_id: ctx.periodic, qty: 5, price_unit: 12, tax: 0 }]).db;
  assert.deepEqual(invoicedQtyAt(db, order(db, po.id), '2026-03-10'), [3, 2], 'the unlinked bill line fills both lines');
  const out = createAccrualEntry(db, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  assert.deepEqual(expenseOf(out.db, out.id), [[0, 36], [0, 24]], '3 and 2 of the 5 billed at 12');
  const sale = read(out.db, 'account.move', out.id).line_ids.filter((l) => l.account_id === ctx.bnr);
  assert.deepEqual(sale.map((l) => [l.debit, l.credit]), [[60, 0]]);
  // Replayed through sync, the bill gives the same entry.
  const synced = sync(ctx.db, db);
  const again = createAccrualEntry(synced, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  assert.deepEqual(expenseOf(again.db, again.id), [[0, 36], [0, 24]]);
});

test('accrual defaults must be balance sheet accounts: a saved income or expense account is refused with a clear error', () => {
  const ctx = setup();
  let db = ctx.db;
  const expense = search(db, 'account.account').find((a) => a.account_type === 'expense' && a.active !== false);
  const categ = create(db, 'product.category', { name: 'Misconfigured', property_valuation: 'periodic', property_account_bills_to_receive_id: expense.id });
  const product = create(categ.db, 'product', { name: 'Toner', type: 'service', categ_id: categ.id, purchase_method: 'purchase', property_account_expense_id: 24 });
  db = product.db;
  const po = confirmedOrder(db, { order_line: [{ product_id: product.id, qty: 4, price_unit: 5, tax: 0 }] });
  const current = order(po.db, po.id);
  db = write(po.db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => ({ ...l, qty_delivered: 4 })) });
  const values = { date: today(), reversal_date: addDays(today(), 1) };
  assert.throws(() => createAccrualEntry(db, [po.id], values), /The Bills to Receive Account of the product category or the company must be a balance sheet account/);
  // The company form refuses saving one; a value stored before that check was added is refused at posting.
  assert.throws(() => write(db, 'res.company', 1, { account_bills_to_receive_id: expense.id }), /Select an active balance sheet Bills to Receive Account belonging to this company/);
  const cleared = write(db, 'product.category', categ.id, { property_account_bills_to_receive_id: null });
  const companyOnly = { ...cleared, records: { ...cleared.records, 'res.company': cleared.records['res.company'].map((c) => (c.id === 1 ? { ...c, account_bills_to_receive_id: expense.id } : c)) } };
  assert.throws(() => createAccrualEntry(companyOnly, [po.id], values), /must be a balance sheet account/);
  // A profit and loss account passed as the wizard's Accrual Account is not used as the counterpart.
  const picked = createAccrualEntry(companyOnly, [po.id], { ...values, account_id: ctx.btr });
  assert.deepEqual(read(picked.db, 'account.move', picked.id).line_ids.map((l) => [l.account_id, l.debit, l.credit]), [[24, 20, 0], [ctx.btr, 0, 20]]);
  assert.throws(() => createAccrualEntry(companyOnly, [po.id], { ...values, account_id: expense.id }), /must be a balance sheet account/);
  assert.equal(read(write(db, 'res.company', 1, { account_bills_to_receive_id: ctx.catBtr }), 'res.company', 1).account_bills_to_receive_id, ctx.catBtr);
});

test('Bill to Receive and Prepaid Expense filters leave out perpetually valued goods, as the entry does', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { order_line: [{ product_id: ctx.perpetual, qty: 3, price_unit: 7, tax: 0 }] });
  db = sync(db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.perpetual]: 3 }));
  assert.equal(accrualRows(db, order(db, po.id), today()).length, 1, 'the line is received and not billed');
  assert.equal(filter('bill_to_receive').fn(order(db, po.id), db), false);
  assert.throws(() => createAccrualEntry(db, [po.id], { date: today(), reversal_date: addDays(today(), 1) }), /anything to invoice/);
  db = sync(db, bill(db, po.id, today()).db);
  const extra = postedBill(db, po.id, today(), [{ product_id: ctx.perpetual, purchase_line_id: lineOf(db, po.id, ctx.perpetual).id, qty: 2, price_unit: 7, tax: 0 }]);
  assert.equal(filter('prepaid_expense').fn(order(extra.db, po.id), extra.db), false);
});

test('a service received quantity is undated, as Odoo 20: a close at an earlier date sees the quantity set on the line now', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { date_order: '2026-01-05', order_line: [{ product_id: ctx.service, qty: 3, price_unit: 100, tax: 0 }] });
  let db = sync(ctx.db, po.db);
  assert.deepEqual(receivedQtyAt(db, order(db, po.id), '2026-01-31'), [0]);
  // Set on the line later (Odoo's Received cell, qty_received_manual): there is no receipt date to replay.
  const current = order(db, po.id);
  db = sync(db, write(db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => ({ ...l, qty_delivered: 2 })) }));
  assert.deepEqual(receivedQtyAt(db, order(db, po.id), '2026-01-31'), [2], 'a past cutoff sees the manual quantity, as Odoo _prepare_qty_received');
  assert.deepEqual(receivedQtyAt(db, order(db, po.id), today()), [2]);
  assert.deepEqual(accrualRows(db, order(db, po.id), '2026-01-31').map((r) => [r.received, r.invoiced, r.qtyToBill]), [[2, 0, 2]]);
});

test('accrual label prints the unit price at the currency decimals as Odoo formatLang, unless that rounds a non-zero price to zero', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { order_line: [{ product_id: ctx.service, qty: 1000, price_unit: 0.004, tax: 0 }] });
  let db = sync(ctx.db, po.db);
  const current = order(db, po.id);
  db = sync(db, write(db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => ({ ...l, qty_delivered: 1000 })) }));
  const { lines } = accrualEntryLines(db, [order(db, po.id)], { date: today() });
  assert.deepEqual([lines[0].debit, lines[1].credit], [4, 4], '1000 x 0.004');
  assert.match(lines[0].name, /; 0\.0 Units Billed, 1000\.0 Units Received at \$0\.004 each$/, 'a price the currency rounds to zero keeps its decimals');
  const priced = (price) => accrualEntryLines(db, [{ ...order(db, po.id), order_line: order(db, po.id).order_line.map((l) => ({ ...l, price_unit: price })) }], { date: today() }).lines[0].name;
  assert.match(priced(0.0045), / at \$0\.0045 each$/);
  assert.match(priced(1 / 300), / at \$0\.003333 each$/, 'at most six decimals');
  assert.match(priced(12.345), / at \$12\.35 each$/, 'otherwise the currency decimals, as Odoo formatLang');
});

test('billed not received: a foreign bill converts at the rate it posted at, not the rate table', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { date_order: '2026-03-01', order_line: [{ product_id: ctx.periodic, qty: 5, price_unit: 10, tax: 0 }] });
  const line = lineOf(po.db, po.id, ctx.periodic);
  // 120 EUR posted at 2 EUR per USD (60 USD) while the rate table says 4 EUR per USD (30 USD) on that date.
  const billed = postedBill(po.db, po.id, '2026-03-05', [{ product_id: ctx.periodic, purchase_line_id: line.id, qty: 5, price_unit: 24, tax: 0 }], { currency_id: 2, invoice_currency_rate: 2 });
  const payable = read(billed.db, 'account.move', billed.id).line_ids.find((l) => read(billed.db, 'account.account', l.account_id)?.account_type === 'liability_payable');
  assert.equal(payable.credit, 60, 'the bill booked 60 USD');
  const out = createAccrualEntry(billed.db, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  assert.deepEqual(expenseOf(out.db, out.id), [[0, 60]], 'the accrual reclassifies what the bill booked');
});

test('billed not received: a posted credit linked to the order only by its header reduces the line-linked bill', () => {
  const ctx = setup();
  let db = ctx.db;
  const po = confirmedOrder(db, { date_order: '2026-03-01', order_line: [{ product_id: ctx.periodic, qty: 1, price_unit: 100, tax: 0 }] });
  db = po.db;
  const line = lineOf(db, po.id, ctx.periodic);
  db = postedBill(db, po.id, '2026-03-05', [{ product_id: ctx.periodic, purchase_line_id: line.id, qty: 1, price_unit: 100, tax: 0 }]).db;
  db = postedBill(db, po.id, '2026-03-06', [{ product_id: ctx.periodic, qty: 0.2, price_unit: 100, tax: 0 }], { move_type: 'in_refund' }).db;
  assert.deepEqual(invoicedQtyAt(db, order(db, po.id), '2026-03-10'), [0.8], 'the header-only credit takes 0.2 back off the line');
  assert.equal(Math.round(order(db, po.id).order_line[0].qty_invoiced * 1e6) / 1e6, 0.8, 'the stored billed quantity agrees');
  const out = createAccrualEntry(db, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  assert.deepEqual(expenseOf(out.db, out.id), [[0, 80]], '100 billed less the 20 credited');
  assert.match(read(out.db, 'account.move', out.id).line_ids[0].name, /; 0\.8 Units Billed, 0\.0 Units Received at \$100\.00 each$/);
  // Replayed through sync, the bill and the credit give the same entry.
  const synced = sync(ctx.db, db);
  const again = createAccrualEntry(synced, [po.id], { date: '2026-03-10', reversal_date: '2026-03-11' });
  assert.deepEqual(expenseOf(again.db, again.id), [[0, 80]]);
});

test('a due scheduled reversal frees the line as Odoo 20, posted or not; one whose auto-post is switched off does not', () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { order_line: [{ product_id: ctx.service, qty: 2, price_unit: 50, tax: 0 }] });
  let db = sync(ctx.db, po.db);
  const current = order(db, po.id);
  db = sync(db, write(db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => ({ ...l, qty_delivered: 2 })) }));
  const tomorrow = addDays(today(), 1);
  const out = createAccrualEntry(db, [po.id], { date: today(), reversal_date: tomorrow });
  db = sync(db, out.db);
  const reversal = search(db, 'account.move').find((m) => m.reversed_entry_id === out.id);
  assert.deepEqual([reversal.state, reversal.auto_post], ['draft', 'at_date']);
  const rows = (d, date) => accrualRows(d, order(d, po.id), date).length;
  assert.equal(rows(db, today()), 0, 'the entry stands today');
  assert.equal(rows(db, tomorrow), 1, 'on the reversal date the line is free even before the reversal posts (Odoo _get_active_accrual_domain)');
  const posted = postAutoPostMoves(db, tomorrow);
  assert.equal(read(posted, 'account.move', reversal.id).state, 'posted');
  assert.equal(rows(posted, tomorrow), 1, 'and after it posts');
  const off = write(db, 'account.move', reversal.id, { auto_post: 'no' });
  assert.equal(rows(off, tomorrow), 0, 'a draft reversal that will never post leaves the entry standing');
});

// On this branch the buyer types a service's received quantity in the order's Received cell (Odoo's inline cell,
// parity evidence E086; src/purchase-received-services.test.js). Package 3 (branch claude/purchase-pkg3-receipts)
// adds a "Received Quantities" button writing the same field: this test runs once that button is composed in.
const receivedQuantities = button('purchase.order', 'Received Quantities');
test('recording a service received quantity from the order form makes it a bill to receive', { skip: !receivedQuantities && 'needs Package 3 (Received Quantities)' }, () => {
  const ctx = setup();
  const po = confirmedOrder(ctx.db, { order_line: [{ product_id: ctx.service, qty: 2, price_unit: 50, tax: 0 }] });
  let db = sync(ctx.db, po.db);
  assert.equal(filter('bill_to_receive').fn(order(db, po.id), db), false, 'nothing received yet');
  assert.ok(receivedQuantities.when(order(db, po.id), db));
  db = sync(db, receivedQuantities.run(db, order(db, po.id), { line_0: 2 }).db);
  assert.equal(filter('bill_to_receive').fn(order(db, po.id), db), true);
  const out = createAccrualEntry(db, [po.id], { date: today(), reversal_date: addDays(today(), 1) });
  assert.deepEqual(read(out.db, 'account.move', out.id).line_ids.map((l) => [l.account_id, l.debit, l.credit]), [[25, 100, 0], [ctx.btr, 0, 100]]);
});

/** Two analytic accounts (projects) of the default plan. */
function projects(db) {
  const planId = search(db, 'account.analytic.plan')[0].id;
  const a = create(db, 'account.analytic.account', { name: 'Project A', plan_id: planId });
  const b = create(a.db, 'account.analytic.account', { name: 'Project B', plan_id: planId });
  return { db: b.db, a: a.id, b: b.id };
}

test('manual accrual: the expense takes the shared distribution of the lines, or each project its share when they differ', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const manual = (lines) => {
    const po = confirmedOrder(p.db, { order_line: lines.map((analytic_distribution) => ({ product_id: ctx.periodic, qty: 5, price_unit: 10, tax: 0, analytic_distribution })) });
    return accrualEntryLines(po.db, [order(po.db, po.id)], { date: today(), amount: 30, account_id: ctx.btr }).lines.map((l) => [l.name, l.debit, l.credit, l.analytic_distribution ?? null]);
  };
  // Every line on Project A: exactly Odoo 20's first-line distribution.
  assert.deepEqual(manual([{ [p.a]: 100 }, { [p.a]: 100 }]), [['Manual entry', 30, 0, { [p.a]: 100 }], ['Accrued total', 0, 30, { [p.a]: 100 }]]);
  // Equal lines on two projects: half each, not all on the first line's project.
  assert.deepEqual(manual([{ [p.a]: 100 }, { [p.b]: 100 }]), [['Manual entry', 30, 0, { [p.a]: 50, [p.b]: 50 }], ['Accrued total', 0, 30, { [p.a]: 50, [p.b]: 50 }]]);
  // A line without a distribution leaves its share unallocated.
  assert.deepEqual(manual([{ [p.a]: 100 }, null])[0], ['Manual entry', 30, 0, { [p.a]: 50 }]);
});

/** A budget of Project A (or no project) for this year, with the given lines (default: the project, no account). */
function projectBudget(db, a, lines = [{ analytic_account_id: a, planned: 1000 }], type = 'expense') {
  return create(db, 'account.budget', { name: `Project A ${type}`, budget_type: type, company_id: 1, date_from: `${today().slice(0, 4)}-01-01`, date_to: addDays(today(), 40), lines });
}

/** [Achieved, Committed] of a budget's first line for the period ending `to`. */
const figures = (db, budgetId, to = today()) => { const [l] = budgetReport(db, budgetId, today(), { period: { to } }); return [l.achieved_amount, l.committed_amount]; };

test('an accrued expense shows in its project budgets until the reversal posts; the balance sheet counterpart never counts', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const expense = projectBudget(p.db, p.a);
  const both = projectBudget(expense.db, p.a, [{ analytic_account_id: p.a, planned: -1000 }], 'both');
  const po = confirmedOrder(both.db, { order_line: [{ product_id: ctx.service, qty: 2, price_unit: 50, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(both.db, po.db);
  db = sync(db, write(db, 'purchase.order', po.id, { order_line: order(db, po.id).order_line.map((l) => ({ ...l, qty_delivered: 2 })) }));
  assert.deepEqual(figures(db, expense.id), [0, 100], 'received, not billed: the open order is committed');
  const tomorrow = addDays(today(), 1);
  const out = createAccrualEntry(db, [po.id], { date: today(), reversal_date: tomorrow });
  db = sync(db, out.db);
  // As Odoo 20, both sides of the entry carry the line's distribution; the entry carries nothing else.
  assert.deepEqual(read(db, 'account.move', out.id).line_ids.map((l) => Object.keys(l).filter((k) => k.startsWith('accrual_'))), [[], []]);
  assert.deepEqual(read(db, 'account.move', out.id).line_ids.map((l) => [l.account_id, l.debit, l.credit, l.analytic_distribution]),
    [[25, 100, 0, { [p.a]: 100 }], [ctx.btr, 0, 100, { [p.a]: 100 }]]);
  // As Odoo 20.1 (live evidence E185): Achieved takes the expense item only, Committed is the open order plus Achieved.
  assert.deepEqual(figures(db, expense.id), [100, 200]);
  assert.deepEqual(figures(db, both.id), [-100, -200], 'a "Both" budget leaves the counterpart out too');
  const reversed = postAutoPostMoves(db, tomorrow);
  assert.deepEqual(figures(reversed, expense.id, tomorrow), [0, 100], 'the reversal takes the accrued expense back out');
  assert.deepEqual(figures(reversed, expense.id), [100, 200], 'up to the accrual date it still shows');
  // A reversal of the reversal brings the expense back: budgets follow the posted ledger items.
  const reversal = search(reversed, 'account.move').find((m) => m.reversed_entry_id === out.id);
  const again = reverseEntry(reversed, read(reversed, 'account.move', reversal.id), tomorrow);
  assert.deepEqual(figures(again.db, expense.id, tomorrow), [100, 200]);
});

test('budget Committed is the order not yet billed, whatever is received or accrued, plus Achieved (Odoo 20 E184-E185)', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const tomorrow = addDays(today(), 1);
  const made = projectBudget(p.db, p.a);
  const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.periodic, qty: 2, price_unit: 50, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(made.db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.periodic]: 1 }));
  assert.deepEqual(figures(db, made.id), [0, 100], 'received 1 of 2, not accrued: the whole order is committed');
  db = sync(db, createAccrualEntry(db, [po.id], { date: today(), reversal_date: tomorrow }).db);
  assert.deepEqual(figures(db, made.id), [50, 150], 'the accrued unit is achieved; the open order stays committed');
  db = postAutoPostMoves(db, tomorrow);
  assert.deepEqual(figures(db, made.id, tomorrow), [0, 100], 'after the reversal only the open order is committed');
  db = bill(db, po.id, today()).db;
  assert.deepEqual(figures(db, made.id, tomorrow), [50, 100], 'billed 1: achieved through the bill, 1 unit still committed');
  assert.deepEqual(figures(db, made.id), [100, 150], 'up to the accrual date the accrual and the bill both show, as in Odoo');
});

test('a billed-not-received accrual takes the billed cost out of Achieved while it stands', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const made = projectBudget(p.db, p.a);
  // Ordered-quantity service: billed in full (2) before anything is received.
  const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.service, qty: 2, price_unit: 50, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(made.db, bill(po.db, po.id, today()).db);
  assert.deepEqual(figures(db, made.id), [100, 100]);
  db = sync(db, createAccrualEntry(db, [po.id], { date: today(), reversal_date: addDays(today(), 1) }).db);
  assert.deepEqual(figures(db, made.id), [0, 0], 'the expense credit cancels the billed cost; the order is fully billed, nothing open');
});

test('budgets count only P&L analytic items: balance sheet items never count, accrual or not (Odoo 20 E186)', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const tomorrow = addDays(today(), 1);
  const made = projectBudget(p.db, p.a, [
    { analytic_account_id: p.a, planned: 1000 },
    { analytic_account_id: p.a, account_id: ctx.btr, planned: 1000 },
    { account_id: ctx.btr, planned: 1000 },
  ]);
  const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.periodic, qty: 2, price_unit: 50, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(made.db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.periodic]: 2 }));
  db = sync(db, createAccrualEntry(db, [po.id], { date: today(), reversal_date: tomorrow }).db);
  const journal = search(db, 'account.journal').find((j) => j.type === 'general').id;
  // A plain entry between two balance sheet accounts with Project A on one side (E186), and one that reverses
  // automatically with Project A on both sides: only the expense item counts.
  const entry = (lines, extra = {}) => {
    const made2 = create(db, 'account.move', { move_type: 'entry', state: 'draft', name: '/', company_id: 1, journal_id: journal, date: today(), line_ids: lines, ...extra });
    db = run(made2.db, 'account.move', made2.id, 'Confirm');
  };
  entry([{ account_id: ctx.btr, debit: 50, credit: 0, name: 'BS test', analytic_distribution: { [p.a]: 100 } }, { account_id: ctx.catBtr, debit: 0, credit: 50, name: 'BS test' }]);
  entry([{ account_id: 25, debit: 30, credit: 0, name: 'Cost', analytic_distribution: { [p.a]: 100 } }, { account_id: ctx.btr, debit: 0, credit: 30, name: 'Accrued by hand', analytic_distribution: { [p.a]: 100 } }],
    { auto_reverse: true, reverse_date: tomorrow, reverse_journal_id: journal });
  const practical = (d, to = today()) => budgetReport(d, made.id, today(), { period: { to } }).map((l) => l.practical);
  // Project: the accrued expense (-100) and the hand entry's expense (-30). A project line on the balance sheet
  // account: nothing. The line without a project reads the account's journal items (a Mizan line kind, unchanged):
  // counterpart +100, BS test -50 and hand entry +30.
  assert.deepEqual(practical(db), [-130, 0, 80]);
  assert.deepEqual(practical(postAutoPostMoves(db, tomorrow), tomorrow), [0, 0, -50], 'both reversals take their items back');
});

test('the Analytic Items list opens on the P&L Accounts filter; the Gross Margin button opens every item', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const po = confirmedOrder(p.db, { order_line: [{ product_id: ctx.service, qty: 1, price_unit: 40, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(p.db, write(po.db, 'purchase.order', po.id, { order_line: order(po.db, po.id).order_line.map((l) => ({ ...l, qty_delivered: 1 })) }));
  const out = createAccrualEntry(db, [po.id], { date: today(), reversal_date: addDays(today(), 1) });
  db = sync(db, out.db);
  const leaf = menusFor('accounting').flatMap((m) => m.children ?? []).flatMap((m) => m.children ?? [m]).find((l) => l.key === 'analytic-items');
  assert.deepEqual([leaf.defaultFilters, leaf.relDefaultFilters], [['profit_loss_accounts'], []]);
  const items = search(db, 'account.analytic.line').filter((l) => l.move_id === out.id);
  const shown = applyFilters('account.analytic.line', items, leaf.defaultFilters, db, leaf.filters);
  assert.deepEqual(items.map((l) => l.amount).sort((x, y) => x - y), [-40, 40], 'the entry nets to zero in the project');
  assert.deepEqual(shown.map((l) => [l.amount, l.general_account]), [[-40, 25]], 'only the expense item, as Odoo 20 (E187)');
});

test('manual accrual on a zero-priced order still charges each project its share', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const po = confirmedOrder(p.db, { order_line: [
    { product_id: ctx.periodic, qty: 5, price_unit: 0, tax: 0, analytic_distribution: { [p.a]: 100 } },
    { product_id: ctx.periodic, qty: 5, price_unit: 0, tax: 0, analytic_distribution: { [p.b]: 100 } },
  ] });
  const { lines } = accrualEntryLines(po.db, [order(po.db, po.id)], { date: today(), amount: 30, account_id: ctx.btr });
  assert.deepEqual(lines.map((l) => [l.name, l.debit, l.credit, l.analytic_distribution]),
    [['Manual entry', 30, 0, { [p.a]: 50, [p.b]: 50 }], ['Accrued total', 0, 30, { [p.a]: 50, [p.b]: 50 }]]);
});

test('a sub-cent unit price keeps its decimals with either sign', () => {
  const usd = read(seed(), 'res.currency', 1);
  assert.equal(unitPriceText(0.0000005, usd), '$0.000001');
  assert.equal(unitPriceText(-0.0000005, usd), '-$0.000001');
  assert.equal(unitPriceText(-0.004, usd), '-$0.004');
});

test('a billed perpetual goods line replaces its commitment in the project budget instead of dropping out of both (Mizan rule)', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const made = projectBudget(p.db, p.a);
  const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.perpetual, qty: 4, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(made.db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.perpetual]: 4 }));
  assert.deepEqual(figures(db, made.id), [0, 100], 'received, not billed: the open order is committed');
  const billed = bill(db, po.id, today());
  db = sync(db, billed.db);
  const stockLine = read(db, 'account.move', billed.id).line_ids.find((l) => (l.invoice_sources ?? []).length);
  const account = read(db, 'account.account', stockLine.account_id);
  assert.equal(account.account_type, 'asset_current', 'the perpetual goods bill line posts to Stock Interim');
  assert.deepEqual(figures(db, made.id), [100, 100], 'the billed amount is achieved, nothing stays committed');
  const [line] = budgetReport(db, made.id, today(), { period: { to: today() } });
  assert.deepEqual(line.analytic_lines.map((l) => [l.move_id, l.amount]), [[billed.id, -100]]);
  // A refund of one unit linked to the line gives it back to the order: committed again, no longer achieved.
  const refund = postedBill(db, po.id, today(), [{ product_id: ctx.perpetual, purchase_line_id: lineOf(db, po.id, ctx.perpetual).id, qty: 1, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100 } }], { move_type: 'in_refund' });
  db = sync(db, refund.db);
  assert.deepEqual(figures(db, made.id), [75, 100]);
  // The same goods billed without an order line link, and a hand entry on Stock Interim, stay out as Odoo's P&L rule.
  const loose = create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, invoice_date: today(), date: today(), invoice_line_ids: [{ product_id: ctx.perpetual, qty: 1, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  db = sync(db, run(loose.db, 'account.move', loose.id, 'Confirm'));
  const entry = create(db, 'account.move', { move_type: 'entry', date: today(), line_ids: [{ account_id: account.id, debit: 10, credit: 0, name: 'Stock', analytic_distribution: { [p.a]: 100 } }, { account_id: ctx.btr, debit: 0, credit: 10, name: 'Other' }] });
  db = sync(db, run(entry.db, 'account.move', entry.id, 'Confirm'));
  assert.deepEqual(figures(db, made.id), [75, 100]);
});

/** Billed goods: a perpetual order line received and billed for Project A, as in the test above. */
function billedStock(qty = 4) {
  const ctx = setup();
  const p = projects(ctx.db);
  const made = projectBudget(p.db, p.a);
  const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.perpetual, qty, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  let db = sync(made.db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.perpetual]: qty }));
  return { ctx, p, made, po, db };
}

test('the order-linked invoice line of a grouped Stock Interim journal item counts, on a bill and on a refund, whatever its analytic items', () => {
  const { ctx, p, made, po, db: received } = billedStock(1);
  const link = lineOf(received, po.id, ctx.perpetual).id;
  const lines = (name) => [
    { name: `${name} linked`, product_id: ctx.perpetual, purchase_line_id: link, qty: 1, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100 } },
    { name: `${name} loose`, product_id: ctx.perpetual, qty: 1, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100 } },
  ];
  // No order on the bill header: the loose line is a bill line of its own, not an unlinked line of the order.
  const billed = postedBill(received, null, today(), lines('Bill'));
  let db = sync(received, billed.db);
  const grouped = read(db, 'account.move', billed.id).line_ids.find((l) => (l.invoice_sources ?? []).length === 2);
  assert.ok(grouped, 'both invoice lines post to one Stock Interim journal item');
  assert.deepEqual(figures(db, made.id), [25, 25], 'the linked line replaces its commitment; the loose one stays out');
  const [line] = budgetReport(db, made.id, today(), { period: { to: today() } });
  assert.deepEqual(line.analytic_lines.map((l) => [l.move_id, l.amount, l.name]), [[billed.id, -25, 'Bill linked']]);
  // The posted bill decides, not its analytic items: items without a journal item (an older database), renamed or
  // swapped, duplicated or removed leave the linked $25 in Achieved and the loose line out.
  const items = search(db, 'account.analytic.line').filter((l) => l.move_id === billed.id);
  assert.equal(items.length, 2);
  const withItems = (base, fn) => ({ ...base, records: { ...base.records, 'account.analytic.line': fn(base.records['account.analytic.line']) } });
  const older = withItems(db, (all) => all.map((l) => {
    if (l.move_id !== billed.id) return l;
    const { move_line_index: _index, ...rest } = l;
    void _index;
    return rest;
  }));
  assert.deepEqual(figures(older, made.id), [25, 25]);
  const swapped = withItems(older, (all) => all.map((l) => (l.move_id !== billed.id ? l : { ...l, name: l.name === 'Bill linked' ? 'Bill loose' : 'Bill linked', product_id: null, partner_id: null })));
  assert.deepEqual(figures(swapped, made.id), [25, 25], 'names, products and partners of the items play no part');
  const doubled = withItems(db, (all) => [...all, ...items.map((l, n) => ({ ...l, id: 9000 + n }))]);
  assert.deepEqual(figures(doubled, made.id), [25, 25], 'a copy of the items adds nothing');
  assert.deepEqual(figures(withItems(db, (all) => all.filter((l) => l.move_id !== billed.id)), made.id), [25, 25], 'nor does removing them take the cost away');
  const refund = postedBill(db, null, today(), lines('Refund'), { move_type: 'in_refund' });
  db = sync(db, refund.db);
  assert.deepEqual(figures(db, made.id), [0, 25], 'the linked refund gives the unit back to the order; the loose one stays out');
});

test('a bill analytic item keeps its journal item and accounting date: copies and converted timesheets never reach Achieved', () => {
  const { ctx, p, made, po, db: received } = billedStock();
  const billed = bill(received, po.id, today());
  let db = sync(received, billed.db);
  assert.deepEqual(figures(db, made.id), [100, 100]);
  const generated = search(db, 'account.analytic.line').find((l) => l.move_id === billed.id);
  assert.ok(Number.isInteger(generated.move_line_index));
  assert.equal(generated.date, read(db, 'account.move', billed.id).date, 'posting dates the item on its entry');
  const { id: _id, ...copy } = generated;
  void _id;
  // A copy with another amount, or the same figures again, stays a balance sheet item: Achieved reads the bill.
  db = sync(db, create(db, 'account.analytic.line', { ...copy, amount: -900 }).db);
  db = sync(db, create(db, 'account.analytic.line', copy).db);
  assert.deepEqual(figures(db, made.id), [100, 100]);
  // An item of the entry cannot be created with another date, nor redated.
  assert.throws(() => create(db, 'account.analytic.line', { ...copy, date: addDays(today(), -1) }), /accounting date/);
  assert.throws(() => write(db, 'account.analytic.line', generated.id, { date: addDays(today(), -1) }), /accounting date/);
  assert.throws(() => sync(db, { ...db, records: { ...db.records, 'account.analytic.line': db.records['account.analytic.line'].map((l) => (l.id === generated.id ? { ...l, date: addDays(today(), -1) } : l)) } }), /accounting date/);
  assert.equal(models['account.analytic.line'].fields.date.readonly(generated), true, 'the form shows it read-only');
  // An existing timesheet of the project cannot be given the bill's journal item; linked by hand, it adds nothing.
  const sheet = create(db, 'account.analytic.line', { name: 'Fitting', date: today(), account_id: p.a, amount: 0, unit_amount: 2, category: 'timesheet' });
  db = sync(db, sheet.db);
  assert.equal(models['account.analytic.line'].fields.date.readonly(read(db, 'account.analytic.line', sheet.id)), false);
  const convert = (vals) => sync(db, { ...db, records: { ...db.records, 'account.analytic.line': db.records['account.analytic.line'].map((l) => (l.id === sheet.id ? { ...l, ...vals } : l)) } });
  assert.throws(() => convert({ move_id: billed.id, move_line_index: generated.move_line_index, general_account: generated.general_account, amount: generated.amount, category: 'vendor_bill' }), /set only when its entry posts/);
  assert.deepEqual(figures(convert({ move_id: billed.id, general_account: generated.general_account, amount: generated.amount }), made.id), [100, 100]);
  // Reposting the bill (reset, then post again) creates its items again and still counts the bill once.
  db = sync(db, run(db, 'account.move', billed.id, 'Reset to Draft'));
  assert.deepEqual(figures(db, made.id)[0], 0);
  db = sync(db, run(db, 'account.move', billed.id, 'Confirm'));
  assert.deepEqual(figures(db, made.id), [100, 100]);
  void ctx;
});

test('billed stock keeps its posted amounts when the analytic plans change after posting', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const departments = create(p.db, 'account.analytic.plan', { name: 'Departments' });
  const workshop = create(departments.db, 'account.analytic.account', { name: 'Workshop', plan_id: departments.id });
  const made = projectBudget(workshop.db, p.a);
  // Full allocations in two root plans: the project and a department each carry the whole cost.
  const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.perpetual, qty: 4, price_unit: 25, tax: 0, analytic_distribution: { [p.a]: 100, [workshop.id]: 100 } }] });
  let db = sync(made.db, po.db);
  db = sync(db, receive(db, po.id, today(), { [ctx.perpetual]: 4 }));
  db = sync(db, bill(db, po.id, today()).db);
  assert.deepEqual(figures(db, made.id), [100, 100]);
  // The department plan becomes part of the project plan: two 100% shares now sit under one root, which a new
  // posting would refuse; the posted bill keeps its amounts.
  const projectPlan = read(db, 'account.analytic.account', p.a).plan_id;
  const moved = { ...db, records: { ...db.records, 'account.analytic.plan': db.records['account.analytic.plan'].map((plan) => (plan.id === departments.id ? { ...plan, parent_id: projectPlan } : plan)) } };
  assert.throws(() => normalizeDistribution({ [p.a]: 100, [workshop.id]: 100 }, moved), /exceed 100%/);
  assert.deepEqual(figures(moved, made.id), [100, 100]);
  const accountMoved = { ...db, records: { ...db.records, 'account.analytic.account': db.records['account.analytic.account'].map((a) => (a.id === workshop.id ? { ...a, plan_id: projectPlan } : a)) } };
  assert.deepEqual(figures(accountMoved, made.id), [100, 100]);
});

test('billed stock and its cost of sales offset stay in the period of their entries, whatever the analytic dates', () => {
  const { ctx, p, made, po, db: received } = billedStock();
  const billDate = addDays(today(), -3);
  let db = sync(received, bill(received, po.id, billDate).db);
  db = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((c) => (c.id === 1 ? { ...c, anglo_saxon_accounting: true } : c)) } };
  const sale = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 2, invoice_date: billDate, date: billDate,
    invoice_line_ids: [{ product_id: ctx.perpetual, qty: 2, price_unit: 1, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  db = sync(db, run(sale.db, 'account.move', sale.id, 'Confirm'));
  const start = read(db, 'account.budget', made.id).date_from;
  const first = { from: start, to: billDate };
  const second = { from: addDays(billDate, 1), to: today() };
  const rows = (base, period) => budgetReport(base, made.id, today(), { period })[0].analytic_lines
    .map((l) => [l.handoff ? 'handoff' : l.move_id, l.amount]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const cogs = search(db, 'account.analytic.line').find((l) => l.move_id === sale.id && l.amount < 0);
  const before = [rows(db, first), rows(db, second)];
  assert.deepEqual(before[1], [], 'nothing posted in the second period');
  assert.ok(before[0].some(([kind, amount]) => kind === 'handoff' && amount === -cogs.amount), 'the offset sits with the bill and the sale');
  // Analytic items that carry another date (an older database: dates are fixed now) move nothing of the bill or the offset.
  const redated = { ...db, records: { ...db.records, 'account.analytic.line': db.records['account.analytic.line'].map((l) => ([billed(db), sale.id].includes(l.move_id) ? { ...l, date: today() } : l)) } };
  function billed(base) { return search(base, 'account.move').find((m) => m.purchase_id === po.id && m.move_type === 'in_invoice').id; }
  assert.deepEqual([rows(redated, first), rows(redated, second)], before, 'the stock cost, the cost of sales and its offset stay in the first period');
});

test('a budget report reads each move once for its stock and cost of sales checks, and never for plain P&L items', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const made = projectBudget(p.db, p.a);
  const dist = { [p.a]: 100 };
  // Reads of a move's invoice lines (a read() copies every field; a stored-field read takes only the one it needs).
  const reads = (db, moveId, fn) => {
    let count = 0;
    const moves = db.records['account.move'].map((m) => (m.id === moveId ? new Proxy(m, { get(target, key, receiver) {
      if (key === 'invoice_line_ids') count += 1;
      return Reflect.get(target, key, receiver);
    } }) : m));
    const value = fn({ ...db, records: { ...db.records, 'account.move': moves } });
    return { count, value };
  };
  const extraReads = (services) => {
    const po = confirmedOrder(made.db, { order_line: [{ product_id: ctx.perpetual, qty: 4, price_unit: 25, tax: 0, analytic_distribution: dist },
      ...Array.from({ length: services }, (_, n) => ({ product_id: ctx.service, qty: 1, price_unit: 10 * (n + 1), tax: 0, analytic_distribution: dist }))] });
    const billed = bill(receive(po.db, po.id, today(), { [ctx.perpetual]: 4 }), po.id, today());
    const items = search(billed.db, 'account.analytic.line').filter((l) => l.move_id === billed.id);
    assert.equal(items.length, services + 1);
    assert.deepEqual(stockBillCosts(billed.db, 1).filter((row) => row.move_id === billed.id).map((row) => row.amount), [-100]);
    const report = reads(billed.db, billed.id, (db) => budgetReport(db, made.id, today(), { period: { to: today() } })[0]);
    assert.equal(report.value.achieved_amount, 100 + (services * (services + 1) * 10) / 2);
    // analyticActualLines (finance.js) checks each item's posted move on its own; everything else reads the move once.
    const listing = reads(billed.db, billed.id, (db) => analyticActualLines(db, { to: today(), company_id: 1, account_id: p.a, posted_only: true }));
    return report.count - listing.count;
  };
  assert.equal(extraReads(6), extraReads(2), 'more items on the bill add no move reads');
});

test('billed stock stays in Achieved when the product type changes after posting', () => {
  const { ctx, made, po, db: received } = billedStock();
  const db = sync(received, bill(received, po.id, today()).db);
  assert.deepEqual(figures(db, made.id), [100, 100]);
  const relabelled = { ...db, records: { ...db.records, product: db.records.product.map((r) => (r.id === ctx.perpetual ? { ...r, type: 'service' } : r)) } };
  assert.deepEqual(figures(relabelled, made.id), [100, 100], 'the posted journal item, not the product, decides');
});

test('a purchase-linked service deposit on a current asset account is not billed stock: only its later expense counts', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const made = projectBudget(p.db, p.a);
  let db = made.db;
  const deposits = create(db, 'account.account', { code: '131900', name: 'Vendor Deposits', account_type: 'asset_current' });
  db = deposits.db;
  // An ordered-quantity service billed in full to a deposit (current asset) account with Project A.
  const po = confirmedOrder(db, { order_line: [{ product_id: ctx.service, qty: 1, price_unit: 60, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  db = sync(db, po.db);
  const billed = postedBill(db, po.id, today(), [{ product_id: ctx.service, purchase_line_id: lineOf(db, po.id, ctx.service).id, account_id: deposits.id, qty: 1, price_unit: 60, tax: 0, analytic_distribution: { [p.a]: 100 } }]);
  db = sync(db, billed.db);
  const depositItem = read(db, 'account.move', billed.id).line_ids.find((l) => l.account_id === deposits.id);
  assert.deepEqual(depositItem.invoice_sources.map((s) => s.stock_valuation), [false], 'posting records that the line is not stock');
  assert.deepEqual(figures(db, made.id), [0, 0], 'billed in full: nothing committed, and a deposit is not achieved');
  // The project later recognises the deposit as an expense: it counts once.
  const journal = search(db, 'account.journal').find((j) => j.type === 'general').id;
  const entry = create(db, 'account.move', { move_type: 'entry', date: today(), journal_id: journal, line_ids: [
    { account_id: 25, debit: 60, credit: 0, name: 'Deposit used', analytic_distribution: { [p.a]: 100 } },
    { account_id: deposits.id, debit: 0, credit: 60, name: 'Deposit used' }] });
  db = sync(db, run(entry.db, 'account.move', entry.id, 'Confirm'));
  assert.deepEqual(figures(db, made.id), [60, 60]);
  const [line] = budgetReport(db, made.id, today(), { period: { to: today() } });
  assert.deepEqual([line.analytic_lines.map((l) => l.move_id), line.unresolved_stock_lines], [[entry.id], []]);
  // The perpetual goods line of a bill is marked as stock; the mark is posting's alone. Posting with a forged mark is
  // refused, and the same bill with the marks posting gives is accepted.
  const stock = billedStock();
  const goods = bill(stock.db, stock.po.id, today());
  const posted = read(goods.db, 'account.move', goods.id);
  assert.deepEqual(posted.line_ids.flatMap((l) => (l.invoice_sources ?? []).map((s) => s.stock_valuation)), [true]);
  const draft = sync(stock.db, run(goods.db, 'account.move', goods.id, 'Reset to Draft'));
  const withMove = (base, move) => ({ ...base, records: { ...base.records, 'account.move': base.records['account.move'].map((m) => (m.id === move.id ? move : m)) } });
  const flip = (move, value) => ({ ...move, line_ids: move.line_ids.map((l) => (l.invoice_sources ? { ...l, invoice_sources: l.invoice_sources.map((s) => ({ ...s, stock_valuation: value })) } : l)) });
  assert.throws(() => sync(draft, withMove(draft, flip(posted, false))), /set only when the bill posts/);
  const forgedDeposit = read(db, 'account.move', billed.id);
  const depositDraft = sync(db, run(db, 'account.move', billed.id, 'Reset to Draft'));
  assert.throws(() => sync(depositDraft, withMove(depositDraft, flip(forgedDeposit, true))), /set only when the bill posts/);
  assert.equal(read(sync(draft, withMove(draft, posted)), 'account.move', goods.id).state, 'posted');
});

test('billed stock posted before the stock mark, or without invoice sources, is listed as unresolved, never counted or guessed', () => {
  const { ctx, made, po, db: received } = billedStock();
  const billed = bill(received, po.id, today());
  const db = sync(received, billed.db);
  assert.deepEqual(figures(db, made.id), [100, 100]);
  const reshape = (fn) => ({ ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => (m.id === billed.id ? { ...m, line_ids: m.line_ids.map(fn) } : m)) } });
  const report = (d) => { const [l] = budgetReport(d, made.id, today(), { period: { to: today() } }); return [l.achieved_amount, l.committed_amount, l.unresolved_stock_lines.map((r) => [r.move_id, r.amount])]; };
  const omit = (record, ...keys) => Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
  // Sources without the mark (posted before it existed): the fully billed order commits nothing, and the bill is listed,
  // whatever today's product is (still perpetual goods here).
  const unmarked = reshape((l) => (l.invoice_sources ? { ...l, invoice_sources: l.invoice_sources.map((source) => omit(source, 'stock_valuation')) } : l));
  assert.equal(read(unmarked, 'product', ctx.perpetual).type, 'goods');
  assert.deepEqual(report(unmarked), [0, 0, [[billed.id, -100]]]);
  // An older bill whose Stock Interim journal item has no invoice sources: its amount and its own stored distribution.
  const stockItem = read(db, 'account.move', billed.id).line_ids.find((l) => l.invoice_sources?.length);
  assert.deepEqual(stockItem.analytic_distribution, read(db, 'account.move', billed.id).invoice_line_ids[0].analytic_distribution);
  assert.deepEqual(report(reshape((l) => omit(l, 'invoice_sources'))), [0, 0, [[billed.id, -100]]]);
  assert.deepEqual(report(reshape((l) => omit(l, 'invoice_sources', 'analytic_distribution'))), [0, 0, []], 'without a stored distribution it reaches no project');
});

test('older cost of sales items of one invoice resolve by their posted amounts: two products at distinct costs on one account', () => {
  const { ctx, p, made, po, db: received } = billedStock();
  let db = sync(received, bill(received, po.id, today()).db);
  // A second perpetual product, received and billed for Project A at another cost.
  const tables = create(db, 'product', { name: 'Tables (perpetual)', type: 'goods', cost: 7, cost_method: 'average', purchase_method: 'receive' });
  db = tables.db;
  const po2 = confirmedOrder(db, { order_line: [{ product_id: tables.id, qty: 2, price_unit: 80, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  db = sync(db, po2.db);
  db = sync(db, receive(db, po2.id, today(), { [tables.id]: 2 }));
  db = sync(db, bill(db, po2.id, today()).db);
  db = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((c) => (c.id === 1 ? { ...c, anglo_saxon_accounting: true } : c)) } };
  const sale = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 2, invoice_date: today(), date: today(), invoice_line_ids: [
    { product_id: ctx.perpetual, qty: 1, price_unit: 1, tax: 0, analytic_distribution: { [p.a]: 100 } },
    { product_id: tables.id, qty: 1, price_unit: 1, tax: 0, analytic_distribution: { [p.a]: 100 } }] });
  db = sync(db, run(sale.db, 'account.move', sale.id, 'Confirm'));
  const cogs = read(db, 'account.move', sale.id).line_ids.filter((l) => l.cogs_role === 'expense');
  assert.equal(cogs.length, 2);
  assert.equal(cogs[0].account_id, cogs[1].account_id, 'both costs of sales post to one expense account');
  assert.notEqual(cogs[0].debit, cogs[1].debit);
  const rows = (d) => budgetReport(d, made.id, today(), { period: { to: today() } })[0].analytic_lines.filter((l) => l.handoff).map((l) => [l.product_id, l.amount]).sort((a, b) => a[0] - b[0]);
  const before = rows(db);
  assert.equal(before.length, 2, 'each sold product is offset against its bill');
  assert.deepEqual(figures(db, made.id), [100 + 160 - 2, 100 + 160 - 2], 'the bills count once; the sale adds its revenue only');
  // The same items as an older database keeps them: no journal item index. Their posted amounts tell the two apart.
  const older = { ...db, records: { ...db.records, 'account.analytic.line': db.records['account.analytic.line'].map((l) => {
    if (l.move_id !== sale.id) return l;
    const { move_line_index: _index, ...rest } = l;
    void _index;
    return rest;
  }) } };
  assert.deepEqual(rows(older), before);
  assert.deepEqual(figures(older, made.id), figures(db, made.id));
});

test('goods billed to a project and then sold with it are counted once: the larger of the bills and the cost of sales', () => {
  const { ctx, p, made, po, db: received } = billedStock();
  let db = sync(received, bill(received, po.id, today()).db);
  db = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((c) => (c.id === 1 ? { ...c, anglo_saxon_accounting: true } : c)) } };
  const sell = (base, qty, project) => {
    const made2 = create(base, 'account.move', { move_type: 'out_invoice', partner_id: 2, invoice_date: today(), date: today(),
      invoice_line_ids: [{ product_id: ctx.perpetual, qty, price_unit: 1, tax: 0, analytic_distribution: { [project]: 100 } }] });
    const next = sync(base, run(made2.db, 'account.move', made2.id, 'Confirm'));
    const cogs = read(next, 'account.move', made2.id).line_ids.find((l) => l.cogs_role === 'expense');
    return { db: next, cost: cogs.debit };
  };
  // Achieved and Committed of the expense budget: costs less the 1-per-unit sales revenue sold in Project A.
  const expected = (cost, revenue) => [cost - revenue, cost - revenue];
  // Two of the four units are sold in Project A: their cost of sales is already in the bill.
  const first = sell(db, 2, p.a);
  assert.ok(first.cost > 0, 'the sale books a cost of sales with the project');
  db = first.db;
  assert.deepEqual(figures(db, made.id), expected(100, 2), 'the billed 100 counts once');
  const [line] = budgetReport(db, made.id, today(), { period: { to: today() } });
  assert.deepEqual(line.analytic_lines.filter((l) => l.handoff).map((l) => l.amount), [first.cost]);
  // A sale in Project B never touches Project A's hand-off.
  db = sell(db, 1, p.b).db;
  assert.deepEqual(figures(db, made.id), expected(100, 2));
  // Selling more in Project A than its bills bought: only the excess cost of sales counts on top.
  const second = sell(db, 6, p.a);
  db = second.db;
  assert.deepEqual(figures(db, made.id), expected(Math.max(100, first.cost + second.cost), 8));
  // Before the period, the absorbed cost stays where it was absorbed: a later period sees only its own change.
  const later = addDays(today(), 1);
  assert.deepEqual(budgetReport(db, made.id, later, { period: { from: later, to: later } })[0].analytic_lines, []);
});

test('a migrated analytic item with an unresolved legacy account: verified from its journal item, otherwise reported and corrected once', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const made = projectBudget(p.db, p.a);
  const posted = postedBill(made.db, null, today(), [{ product_id: ctx.service, qty: 1, price_unit: 40, tax: 0, analytic_distribution: { [p.a]: 100 } }]);
  let db = posted.db;
  const item = search(db, 'account.analytic.line').find((l) => l.move_id === posted.id);
  const expense = read(db, 'account.account', item.general_account);
  const payable = read(db, 'account.move', posted.id).line_ids.find((l) => read(db, 'account.account', l.account_id)?.account_type === 'liability_payable').account_id;
  assert.deepEqual(figures(db, made.id), [40, 40]);
  // As migration 73 leaves an item whose code it could not match: no general account, the code kept aside.
  const legacy = (vals, base = db) => ({ ...base, records: { ...base.records, 'account.analytic.line': base.records['account.analytic.line'].map((l) => {
    return l.id === item.id ? { ...l, general_account: null, ...vals } : l;
  }) } });
  const verified = legacy({ legacy_general_account: expense.code });
  assert.deepEqual(figures(verified, made.id), [40, 40], 'the posted journal item carries that code: the item counts');
  assert.deepEqual(budgetReport(verified, made.id, today(), { period: { to: today() } })[0].incomplete_lines, []);
  const unknown = legacy({ legacy_general_account: 'X-OLD' });
  const [line] = budgetReport(unknown, made.id, today(), { period: { to: today() } });
  assert.deepEqual([line.achieved_amount, line.incomplete_lines.map((l) => l.id)], [0, [item.id]], 'left out of Achieved, but reported');
  // The correction path: the form offers only the account of the item's journal item, and leaves it editable once.
  const field = models['account.analytic.line'].fields.general_account;
  assert.equal(field.readonly(read(unknown, 'account.analytic.line', item.id), unknown), false);
  assert.equal(field.readonly(item, db), true, 'a generated item keeps its journal item account');
  assert.deepEqual(field.candidates(read(unknown, 'account.analytic.line', item.id), unknown).map((a) => a.id), [expense.id]);
  assert.equal(field.candidates(item, db), null, 'other items use the usual account choices');
  const edit = (base, vals) => ({ ...base, records: { ...base.records, 'account.analytic.line': base.records['account.analytic.line'].map((l) => (l.id === item.id ? { ...l, ...vals } : l)) } });
  const apply = (base, vals) => applyDiff(base, diffDb(base, edit(base, vals)), { isAdmin: true });
  assert.throws(() => apply(unknown, { general_account: ctx.btr }), /Invalid journal item index/, 'the stored journal item index checks it');
  const unindexed = legacy({ legacy_general_account: 'X-OLD', move_line_index: null });
  assert.throws(() => apply(unindexed, { general_account: ctx.btr }), /journal item this analytic item comes from/, 'without an index, an account it can come from');
  assert.throws(() => apply(unindexed, { general_account: payable }), /journal item this analytic item comes from/, 'not the payable of the same entry');
  assert.deepEqual(figures(apply(unindexed, { general_account: expense.id }), made.id), [40, 40]);
  assert.deepEqual(figures(legacy({ legacy_general_account: expense.code, move_line_index: null }), made.id), [40, 40], 'the journal item is matched when no index is stored');
  const corrected = apply(unknown, { general_account: expense.id });
  assert.deepEqual(figures(corrected, made.id), [40, 40]);
  assert.deepEqual(budgetReport(corrected, made.id, today(), { period: { to: today() } })[0].incomplete_lines, []);
  // Corrected once, the item is read-only again: no second change, no clearing it.
  assert.equal(field.readonly(read(corrected, 'account.analytic.line', item.id), corrected), true);
  assert.equal(field.readonly({ ...read(unknown, 'account.analytic.line', item.id), general_account: expense.id }, unknown), false, 'an unsaved choice can still be changed');
  assert.throws(() => apply(corrected, { general_account: 24 }), /Invalid journal item index/);
  const correctedUnindexed = apply(unindexed, { general_account: expense.id });
  assert.throws(() => apply(correctedUnindexed, { general_account: payable }), /read-only/);
  assert.throws(() => apply(correctedUnindexed, { general_account: null }), /read-only/);
  // The upgrade marker is the migration's alone: it cannot be removed, changed, or put on another item.
  assert.throws(() => apply(unknown, { legacy_general_account: null }), /upgrade account code/);
  assert.throws(() => apply(unknown, { legacy_general_account: expense.code }), /upgrade account code/);
  assert.throws(() => apply(db, { legacy_general_account: 'X-OLD' }), /upgrade account code/, 'a generated item cannot be reopened');
  const fresh = create(db, 'account.analytic.line', { name: 'Hand item', account_id: p.a, amount: -5, date: today(), category: 'other' });
  assert.throws(() => applyDiff(db, diffDb(db, write(fresh.db, 'account.analytic.line', fresh.id, { legacy_general_account: 'X-OLD' })), { isAdmin: true }), /upgrade account code/);
  // An archived account of the journal item is still offered and accepted.
  const archived = { ...unknown, records: { ...unknown.records, 'account.account': unknown.records['account.account'].map((a) => (a.id === expense.id ? { ...a, active: false } : a)) } };
  assert.deepEqual(field.candidates(read(archived, 'account.analytic.line', item.id), archived).map((a) => a.id), [expense.id]);
  const picker = renderToStaticMarkup(React.createElement(FieldInput, { db: archived, model: 'account.analytic.line', fieldName: 'general_account', field,
    value: null, record: read(archived, 'account.analytic.line', item.id), onChange: () => {}, label: 'General Account' }));
  const offered = [...picker.matchAll(/<option value="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(offered, [expense.id], 'the form offers the archived account of the journal item, and nothing else');
  assert.deepEqual(figures(apply(archived, { general_account: expense.id }), made.id), [40, 40]);
});

test('a migrated item resolves in its own company whatever company is active, and is reported only under lines it can meet', () => {
  const ctx = setup();
  const p = projects(ctx.db);
  const posted = postedBill(p.db, null, today(), [{ product_id: ctx.service, qty: 1, price_unit: 40, tax: 0, analytic_distribution: { [p.a]: 100 } }]);
  const item = search(posted.db, 'account.analytic.line').find((l) => l.move_id === posted.id);
  const expense = read(posted.db, 'account.account', item.general_account);
  const made = projectBudget(posted.db, p.a, [
    { analytic_account_id: p.a, planned: 1000 },
    { analytic_account_id: p.a, general_account: expense.code.slice(0, 3), planned: 1000 },
    { analytic_account_id: p.a, account_id: expense.id, planned: 1000 },
    { analytic_account_id: p.a, account_id: 24, planned: 1000 },
  ]);
  const migrated = (code, settings = {}) => ({ ...made.db, settings: { ...made.db.settings, ...settings }, records: { ...made.db.records,
    'account.account': made.db.records['account.account'].map((a) => (a.id === expense.id ? { ...a, code_by_company: { 1: expense.code, 2: '999999' } } : a)),
    'account.analytic.line': made.db.records['account.analytic.line'].map((l) => (l.id === item.id ? { ...l, general_account: null, legacy_general_account: code } : l)) } });
  const report = (d) => budgetReport(d, made.id, today(), { period: { to: today() } }).map((l) => [l.achieved_amount, l.incomplete_lines.map((i) => i.id)]);
  const resolved = [[40, []], [40, []], [40, []], [0, []]];
  assert.deepEqual(report(migrated(expense.code)), resolved);
  assert.deepEqual(report(migrated(expense.code, { current_company_id: 2 })), resolved, 'the code of the item company, not of the active one');
  // Unresolved: listed under the lines its journal item's account can meet, not under the line on another account.
  assert.deepEqual(report(migrated('X-OLD', { current_company_id: 2 })), [[0, [item.id]], [0, [item.id]], [0, [item.id]], [0, []]]);
});
