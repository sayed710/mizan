// ETA e-invoice v1.0: cash rounding, mixed early-payment discounts and down payment deductions, with totals that equal
// the posted receivable and no negative quantity or amount on any item.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { creditNote, postMove } from './models/accounting.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { countryIdFor } from './models/country.js';
import { buildEta } from './models/etaEg.js';

function egSetup() {
  let db = seed();
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  db = write(db, 'res.currency', egp.id, { active: true });
  const eg = countryIdFor(db, 'EG');
  const res = createCompany(db, {
    name: 'Cairo Trading SAE', vat: '123456789', chart_template: 'eg', currency_id: egp.id, country_id: eg,
    street: 'Tahrir St', city: 'Nasr City', eta_activity_code: '4620', eta_branch_id: '0', eta_governate: 'Cairo', eta_building_number: '12',
  });
  db = res.db;
  const co = res.id;
  const state = (db.records['res.country.state'] ?? []).find((s) => s.country_id === eg);
  const make = (model, vals) => {
    const r = create(db, model, vals);
    db = r.db;
    return r.id;
  };
  const buyer = make('res.partner', { name: 'Giza Retail LLC', is_company: true, vat: '987654321', country_id: eg, state_id: state?.id ?? null, city: 'Dokki', street: 'Nile St', eta_building_number: '5' });
  const product = make('product', { name: 'Laptop', default_code: 'LP-1', eta_item_type: 'EGS', eta_item_code: 'EG-123456789-LP1', company_id: co });
  const tax = (use, name) => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name && t.active !== false).id;
  const account = (type) => search(db, 'account.account').find((a) => a.account_type === type && (a.company_id == null || a.company_id === co) && a.active !== false)?.id;
  return { get db() { return db; }, set db(v) { db = v; }, co, eg, buyer, product, tax, make, account };
}

const prepare = (ctx, { taxName = 'VAT 14%', ...line }) => models['account.move'].fields.invoice_line_ids.onchange(
  { name: 'Laptop', product_id: ctx.product, qty: 1, ...line, tax_ids: [ctx.tax('sale', taxName)] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co },
);

function postInvoice(ctx, lines, extra = {}) {
  const r = create(ctx.db, 'account.move', { move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10', company_id: ctx.co, invoice_line_ids: lines.map((l) => (l.prepared ? l.prepared : prepare(ctx, l))), ...extra });
  ctx.db = postMove(r.db, r.id);
  return r.id;
}

const receivableOf = (db, id) => {
  const move = read(db, 'account.move', id);
  const lines = move.line_ids.filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable');
  return Math.abs(Math.round(lines.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0) * 100) / 100);
};

const roundingMethod = (ctx, vals) => ctx.make('account.cash.rounding', { name: 'Rounding', company_id: ctx.co, profit_account_id: ctx.account('income_other'), loss_account_id: ctx.account('expense'), ...vals });

function assertNoNegatives(document) {
  for (const line of document.invoiceLines) {
    for (const value of [line.quantity, line.salesTotal, line.netTotal, line.total, line.unitValue.amountEGP, line.discount.amount, ...line.taxableItems.map((i) => i.amount)]) assert.ok(value >= 0, `negative figure ${value} on line ${line.description}`);
  }
  assert.ok(document.extraDiscountAmount >= 0);
}

function exported(ctx, id) {
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  assertNoNegatives(document);
  assert.equal(document.totalAmount, receivableOf(ctx.db, id));
  return document;
}

// 100.5 + 14% VAT (14.07) = 114.57 before rounding.
const postedTax = (db, id) => read(db, 'account.move', id).line_ids.filter((l) => l.tax_id != null && !l.tax_zero && !l.tax_grid_base).reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0);
const roundTo = (value) => Math.round(value * 100) / 100;

test('ETA 18: a cash rounding line down is carried as the document extra discount, taxes as posted', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'add_invoice_line' }) });
  assert.equal(receivableOf(ctx.db, id), 114.5);
  const document = exported(ctx, id);
  assert.equal(document.extraDiscountAmount, 0.07);
  assert.equal(document.totalAmount, 114.5);
  // Lines and taxes keep their own arithmetic; only the document adjusts, and the taxes are the booked ones.
  assert.deepEqual(document.invoiceLines[0].taxableItems, [{ taxType: 'T1', amount: 14.07, subType: 'V009', rate: 14 }]);
  assert.equal(document.invoiceLines[0].total, 114.57);
  assert.equal(document.taxTotals[0].amount, roundTo(postedTax(ctx.db, id)));
});

test('ETA 18b: a cash rounding that adjusts the biggest tax books a tax its line cannot show, so it is refused', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'biggest_tax' }) });
  assert.equal(receivableOf(ctx.db, id), 114.5);
  assert.equal(roundTo(postedTax(ctx.db, id)), 14);
  const { errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, ['A cash rounding that adjusts the tax cannot be exported to ETA; use a rounding line instead']);
});

test('ETA 19: a cash rounding line that raises the total is reported precisely', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'UP', strategy: 'add_invoice_line' }) });
  assert.equal(receivableOf(ctx.db, id), 115);
  const { errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, ['Cash rounding raises the total by 0.43, which ETA cannot carry as a document adjustment']);
});

test('ETA 19a: a one-piastre upward rounding is refused too, not filed below the posted total', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100.04, taxName: '0% Exports' }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.05, rounding_method: 'UP', strategy: 'add_invoice_line' }) });
  assert.equal(receivableOf(ctx.db, id), 100.05);
  const { errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, ['Cash rounding raises the total by 0.01, which ETA cannot carry as a document adjustment']);
});

test('ETA 19b: the posted rounding item decides the export, not the rounding method as it reads today', () => {
  const ctx = egSetup();
  const roundingId = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'add_invoice_line' });
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingId });
  const before = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  ctx.db = write(ctx.db, 'account.cash.rounding', roundingId, { rounding: 0.01, strategy: 'biggest_tax' });
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', id)), before);
  assert.equal(before.document.extraDiscountAmount, 0.07);
});

test('ETA 19c: a gap that comes from currency precision is a mismatch, never a discount nobody gave', () => {
  const ctx = egSetup();
  const usd = ctx.db.records['res.currency'].find((c) => c.name === 'USD');
  ctx.db = write(ctx.db, 'res.currency', read(ctx.db, 'res.company', ctx.co).currency_id, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }] });
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  // A tax-free line leaves a biggest-tax rounding with nothing to adjust; the USD cent still rounds 0.2 EGP away.
  const id = postInvoice(ctx, [{ price_unit: 100.004, taxName: '0% Exports' }], { currency_id: usd.id, invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 50, rounding_method: 'HALF-UP', strategy: 'biggest_tax' }) });
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.equal(document.extraDiscountAmount, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^The ETA total 5000\.2 does not match the posted receivable 5000$/);
});

test('ETA 20: a cash rounding that changes nothing exports like a plain invoice', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'HALF-UP', strategy: 'add_invoice_line' }) });
  assert.equal(exported(ctx, id).extraDiscountAmount, 0);
});

test('ETA 21: a credit note of a cash-rounded invoice repeats the rounding as extra discount', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'add_invoice_line' }) });
  ctx.db = write(ctx.db, 'account.move', id, { eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  const res = creditNote(ctx.db, read(ctx.db, 'account.move', id), { date: '2026-03-12', post: true });
  ctx.db = res.db ?? res;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === id && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  const document = exported(ctx, refund.id);
  assert.equal(document.documentType, 'c');
  assert.equal(document.extraDiscountAmount, 0.07);
});

test('ETA 22: a mixed early-payment discount lowers the tax base through the value difference', () => {
  const ctx = egSetup();
  const term = mixedTerm(ctx);
  const id = postInvoice(ctx, [{ price_unit: 1000 }, { price_unit: 500, discount: 10 }], { invoice_payment_term_id: term });
  assert.equal(receivableOf(ctx.db, id), 1648.94);
  const document = exported(ctx, id);
  const [first, second] = document.invoiceLines;
  assert.deepEqual([first.netTotal, first.valueDifference, first.taxableItems[0].amount, first.taxableItems[0].rate, first.total], [1000, -20, 137.2, 14, 1137.2]);
  assert.deepEqual([second.netTotal, second.valueDifference, second.taxableItems[0].amount, second.total], [450, -9, 61.74, 511.74]);
  assert.deepEqual(document.taxTotals, [{ taxType: 'T1', amount: 198.94 }]);
  assert.equal(document.netAmount, 1450);
});

const mixedTerm = (ctx, percent = 2, mode = 'mixed') => ctx.make('account.payment.term', {
  name: percent + '% 10 Net 30 ' + mode, early_discount: true, discount_percent: percent, discount_days: 10, discount_tax_computation: mode,
  line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }],
});

test('ETA 22a: a foreign invoice with a mixed discount files the VAT the ledger booked and keeps the line equation', () => {
  const ctx = egSetup();
  const usd = ctx.db.records['res.currency'].find((c) => c.name === 'USD');
  ctx.db = write(ctx.db, 'res.currency', read(ctx.db, 'res.company', ctx.co).currency_id, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }] });
  const id = postInvoice(ctx, [{ price_unit: 102 }], { currency_id: usd.id, invoice_payment_term_id: mixedTerm(ctx) });
  // 14.28 USD of VAT, 2% off in dollars (13.99 USD), is 699.50 EGP as posted, not 102 x 50 x 14% x 98% = 699.72.
  assert.equal(roundTo(postedTax(ctx.db, id)), 699.5);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  const [line] = document.invoiceLines;
  const [vat] = line.taxableItems;
  assert.equal(vat.amount, 699.5);
  assert.ok(Math.abs(Math.round((line.netTotal + line.valueDifference) * vat.rate * 1000) / 100000 - vat.amount) <= 0.01, 'VAT is the rate of the net plus the value difference');
  assert.deepEqual(document.taxTotals, [{ taxType: 'T1', amount: 699.5 }]);
});

test('ETA 22b: many small lines under global rounding keep the tax the ledger booked for the group', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const id = postInvoice(ctx, Array.from({ length: 10 }, () => ({ price_unit: 0.03 })), { invoice_payment_term_id: mixedTerm(ctx) });
  assert.equal(roundTo(postedTax(ctx.db, id)), 0.04);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  assert.ok(Math.abs(document.taxTotals[0].amount - 0.04) <= 0.01 && document.taxTotals[0].amount > 0);
  assert.ok(Math.abs(document.totalAmount - receivableOf(ctx.db, id)) <= 0.01);
});

test('ETA 22c: editing the payment term after posting does not change the filed tax', () => {
  const ctx = egSetup();
  const term = mixedTerm(ctx);
  const id = postInvoice(ctx, [{ price_unit: 1000 }], { invoice_payment_term_id: term });
  const before = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(before.errors, []);
  assert.equal(before.document.invoiceLines[0].valueDifference, -20);
  ctx.db = write(ctx.db, 'account.payment.term', term, { discount_tax_computation: 'excluded' });
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', id)), before);
  ctx.db = write(ctx.db, 'account.payment.term', term, { discount_tax_computation: 'mixed', discount_percent: 5 });
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', id)), before);
  // A move posted without any early discount stays plain even when its term later becomes a mixed one.
  const plainTerm = ctx.make('account.payment.term', { name: 'Net 30', line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }] });
  const plain = postInvoice(ctx, [{ price_unit: 1000 }], { invoice_payment_term_id: plainTerm });
  ctx.db = write(ctx.db, 'account.payment.term', plainTerm, { early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'mixed' });
  assert.equal(exported(ctx, plain).invoiceLines[0].valueDifference, 0);
});

test('ETA 22d: a percentage fee is not discounted by the mixed discount, so that combination is refused', () => {
  const ctx = egSetup();
  const stamp = read(ctx.db, 'account.tax', ctx.tax('sale', 'Stamp Duty'));
  const { id: _id, ...fields } = stamp;
  const fee = ctx.make('account.tax', { ...fields, name: 'Stamp 10%', amount_type: 'percent', amount: 10, eta_tax_type: 'T5', eta_sub_type: 'ST01' });
  const plainId = postInvoice(ctx, [{ prepared: models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty: 1, price_unit: 100, tax_ids: [fee] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co }) }]);
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', plainId)).errors, []);
  const id = postInvoice(ctx, [{ prepared: models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty: 1, price_unit: 100, tax_ids: [fee] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co }) }], { invoice_payment_term_id: mixedTerm(ctx, 10) });
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors.includes('Tax Stamp 10% on line Laptop cannot be exported together with an early payment discount that reduces the tax'));
});

test('ETA 23: a non-mixed early-payment discount leaves the document untouched', () => {
  const ctx = egSetup();
  const term = ctx.make('account.payment.term', {
    name: '2% excluded', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'excluded',
    line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }],
  });
  const id = postInvoice(ctx, [{ price_unit: 1000 }], { invoice_payment_term_id: term });
  const document = exported(ctx, id);
  assert.equal(document.invoiceLines[0].valueDifference, 0);
});

const withAdvanceKey = (line, qty) => ({ ...line, name: 'Down Payment', down_payment_key: 'advance-1', qty });

test('ETA 24: a down payment invoice exports as an ordinary item sale', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ prepared: withAdvanceKey(prepare(ctx, { price_unit: 500 }), 1) }]);
  const document = exported(ctx, id);
  assert.equal(document.totalAmount, 570);
  assert.equal(document.invoiceLines[0].description, 'Down Payment');
});

const orderButton = (ctx, id, label, input) => {
  const model = models['sale.order'];
  ctx.db = model.form.buttons.find((b) => b.label === label).run(ctx.db, read(ctx.db, 'sale.order', id), input).db;
};

test('ETA 24b: an advance made from a sales order keeps the order product for ETA, on the invoice, its credit note and the final invoice', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-10T12:00:00Z') });
  const ctx = egSetup();
  const line = models['sale.order'].fields.order_line.onchange({ product_id: ctx.product, qty: 10, price_unit: 100, tax_ids: [ctx.tax('sale', 'VAT 14%')] }, 'tax_ids', ctx.db, { company_id: ctx.co });
  const order = create(ctx.db, 'sale.order', { partner_id: ctx.buyer, company_id: ctx.co, order_line: [line] });
  ctx.db = order.db;
  orderButton(ctx, order.id, 'Confirm');
  orderButton(ctx, order.id, 'Create Invoice', { method: 'percentage', amount: 50 });
  const advance = search(ctx.db, 'account.move').find((m) => m.sale_id === order.id);
  assert.equal(advance.invoice_line_ids[0].product_id, undefined);
  ctx.db = postMove(ctx.db, advance.id);
  const document = exported(ctx, advance.id);
  assert.deepEqual([document.invoiceLines[0].itemCode, document.invoiceLines[0].unitType, document.totalAmount], ['EG-123456789-LP1', 'EA', 570]);
  // A credit note of the advance copies the same item data.
  ctx.db = write(ctx.db, 'account.move', advance.id, { eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  ctx.db = creditNote(ctx.db, read(ctx.db, 'account.move', advance.id), { date: advance.invoice_date, post: true }).db ?? ctx.db;
  const credit = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === advance.id && m.move_type === 'out_refund');
  if (credit.state !== 'posted') ctx.db = postMove(ctx.db, credit.id);
  assert.equal(exported(ctx, credit.id).invoiceLines[0].itemCode, 'EG-123456789-LP1');
  // The final invoice (after a fresh advance) deducts it from the item lines.
  orderButton(ctx, order.id, 'Create Invoice', { method: 'percentage', amount: 50 });
  const again = search(ctx.db, 'account.move').filter((m) => m.sale_id === order.id && m.move_type === 'out_invoice').at(-1);
  ctx.db = postMove(ctx.db, again.id);
  orderButton(ctx, order.id, 'Create Invoice');
  const final = search(ctx.db, 'account.move').filter((m) => m.sale_id === order.id && m.move_type === 'out_invoice').at(-1);
  ctx.db = postMove(ctx.db, final.id);
  const filed = exported(ctx, final.id);
  assert.deepEqual([filed.invoiceLines.length, filed.totalSalesAmount, filed.totalDiscountAmount, filed.totalAmount], [1, 1000, 500, 570]);
});

test('ETA 25: a final invoice deducts the advance as discount on the lines with the same taxes', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [
    { price_unit: 1000 },
    { price_unit: 500 },
    { prepared: withAdvanceKey(prepare(ctx, { price_unit: 300 }), -1) },
  ]);
  assert.equal(receivableOf(ctx.db, id), 1368);
  const document = exported(ctx, id);
  assert.equal(document.invoiceLines.length, 2);
  const [first, second] = document.invoiceLines;
  assert.deepEqual([first.salesTotal, first.discount.amount, first.netTotal, first.taxableItems[0].amount, first.total], [1000, 200, 800, 112, 912]);
  assert.deepEqual([second.salesTotal, second.discount.amount, second.netTotal, second.taxableItems[0].amount, second.total], [500, 100, 400, 56, 456]);
  assert.deepEqual([document.totalSalesAmount, document.totalDiscountAmount, document.netAmount, document.totalAmount, document.extraDiscountAmount], [1500, 300, 1200, 1368, 0]);
  assert.deepEqual(document.taxTotals, [{ taxType: 'T1', amount: 168 }]);
});

test('ETA 26: an advance larger than the invoiced lines, or taxed differently, cannot be represented', () => {
  const ctx = egSetup();
  const tooBig = postInvoice(ctx, [{ price_unit: 100 }, { price_unit: 200, taxName: '0% Exports' }, { prepared: withAdvanceKey(prepare(ctx, { price_unit: 150 }), -1) }]);
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', tooBig)).errors.includes('Down payment deduction of 150 exceeds the 100 net of the invoice lines taxed the same way'));
  const otherTax = postInvoice(ctx, [{ price_unit: 100 }, { prepared: withAdvanceKey(prepare(ctx, { price_unit: 50, taxName: '0% Exports' }), -1) }]);
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', otherTax)).errors.includes('Down payment deduction of 50 has no invoice line taxed the same way'));
});

const taxLike = (ctx, vals) => {
  const { id: _id, ...fields } = read(ctx.db, 'account.tax', ctx.tax('sale', 'Stamp Duty'));
  return ctx.make('account.tax', { ...fields, ...vals });
};

test('ETA 25b: a fixed tax is deducted from the lines that carry it, never beyond what a line carries', () => {
  const ctx = egSetup();
  const table = taxLike(ctx, { name: 'Table 10 fixed', amount_type: 'fixed', amount: 10, eta_tax_type: 'T3', eta_sub_type: 'Tbl02' });
  const taxed = (price_unit, qty) => models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty, price_unit, tax_ids: [table] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co });
  const id = postInvoice(ctx, [
    { prepared: taxed(100, 1) },
    { prepared: taxed(10, 9) },
    { prepared: withAdvanceKey(taxed(100, 1), -0.5) },
    { prepared: withAdvanceKey(taxed(10, 1), -4.5) },
  ]);
  const document = exported(ctx, id);
  const [one, nine] = document.invoiceLines;
  assert.deepEqual([one.taxableItems[0].amount, nine.taxableItems[0].amount], [5, 45]);
  assert.deepEqual([one.netTotal, nine.netTotal], [50, 45]);
});

test('ETA 25e: a partial delivery with different prices, a fixed table tax and VAT deducts the advance VAT from each line\'s new base', () => {
  const ctx = egSetup();
  const table = taxLike(ctx, { name: 'Table 10 fixed base', amount_type: 'fixed', amount: 10, eta_tax_type: 'T3', eta_sub_type: 'Tbl02', include_base_amount: true, sequence: 0 });
  const vat = ctx.tax('sale', 'VAT 14%');
  const taxed = (price_unit, qty) => models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty, price_unit, tax_ids: [table, vat] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co });
  const id = postInvoice(ctx, [
    { prepared: taxed(1000, 1) },
    { prepared: taxed(10, 9) },
    { prepared: withAdvanceKey(taxed(300, 1), -1) },
  ]);
  const document = exported(ctx, id);
  for (const line of document.invoiceLines) {
    const fixed = line.taxableItems.find((i) => i.taxType === 'T3').amount;
    const vatItem = line.taxableItems.find((i) => i.taxType === 'T1');
    assert.ok(Math.abs(Math.round((line.netTotal + fixed) * 14) / 100 - vatItem.amount) <= 0.01, `VAT follows the new base on line ${line.netTotal}`);
  }
  assert.equal(document.taxTotals.find((t) => t.taxType === 'T1').amount, roundTo(postedTax(ctx.db, id) - document.taxTotals.find((t) => t.taxType === 'T3').amount));
});

test('ETA 25c: an advance posted at another rate of the same tax cannot be deducted from a line taxed at the new rate', () => {
  const ctx = egSetup();
  const old = prepare(ctx, { price_unit: 50 });
  const atTen = { ...old, tax: 10, tax_breakdown: old.tax_breakdown.map((b) => ({ ...b, tax: 10 })) };
  const id = postInvoice(ctx, [{ price_unit: 100 }, { prepared: withAdvanceKey(atTen, -1) }]);
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors.includes('Down payment deduction of 50 has no invoice line taxed the same way'));
});

test('ETA 25d: a high-value advance keeps its exact discount amount and sends a zero rate when the rate cannot reproduce it', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 1000000 }, { prepared: withAdvanceKey(prepare(ctx, { price_unit: 33333.33 }), -1) }]);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  const [line] = document.invoiceLines;
  assert.deepEqual(line.discount, { rate: 0, amount: 33333.33 });
  assert.equal(line.netTotal, 966666.67);
});

test('ETA 27: a down payment line still needs the ETA item of its product', () => {
  const ctx = egSetup();
  const bare = { ...prepare(ctx, { price_unit: 500 }), product_id: null, name: 'Down Payment', down_payment_key: 'advance-2' };
  const id = postInvoice(ctx, [{ prepared: bare }]);
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors, ['Set the ETA item type and code of the product on line Down Payment']);
});

test('ETA 22e: whether a cash rounding adjusted a mixed-discount tax is read from the entry, not from today\'s rounding setting', () => {
  const ctx = egSetup();
  const rounding = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: rounding });
  const before = buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors;
  assert.ok(before.includes('A cash rounding that adjusts the tax cannot be exported to ETA; use a rounding line instead'));
  ctx.db = write(ctx.db, 'account.cash.rounding', rounding, { strategy: 'add_invoice_line' });
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors.includes('A cash rounding that adjusts the tax cannot be exported to ETA; use a rounding line instead'));
  // The same strategy that left the tax alone (nothing to round) exports, and keeps exporting after the setting changes.
  const even = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const clean = postInvoice(ctx, [{ price_unit: 1000 }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: even });
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', clean)).errors, []);
  ctx.db = write(ctx.db, 'account.cash.rounding', even, { strategy: 'add_invoice_line' });
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', clean)).errors, []);
});

const usdAt50 = (ctx) => {
  ctx.db = write(ctx.db, 'res.currency', read(ctx.db, 'res.company', ctx.co).currency_id, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }] });
  return ctx.db.records['res.currency'].find((c) => c.name === 'USD');
};

test('ETA 22f: a foreign per-line VAT whose provisional base is off files once the posted tax is fitted', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const usd = usdAt50(ctx);
  // 90.41 USD x 14% is 12.6574, rounded on its line to 12.66: the provisional EGP base misses by about 0.13, though
  // the share of the booked VAT (29.40 USD, 1,470 EGP) that this line keeps is the same.
  const id = postInvoice(ctx, [{ price_unit: 90.41 }, { price_unit: 123.86 }], { currency_id: usd.id, invoice_payment_term_id: mixedTerm(ctx) });
  assert.equal(roundTo(postedTax(ctx.db, id)), 1470);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  for (const line of document.invoiceLines) {
    const [vat] = line.taxableItems;
    assert.ok(Math.abs(Math.round((line.netTotal + line.valueDifference) * vat.rate * 1000) / 100000 - vat.amount) <= 0.01);
  }
  assert.deepEqual(document.taxTotals, [{ taxType: 'T1', amount: 1470 }]);
});

test('ETA 22g: a mixed-discount VAT that rounds to nothing in dollars is filed as the zero the ledger booked', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const usd = usdAt50(ctx);
  // 0.03 USD x 14% x 98% is 0.0041 USD, booked as 0.00; converted unrounded it would be 0.21 EGP.
  const id = postInvoice(ctx, [{ price_unit: 0.03 }], { currency_id: usd.id, invoice_payment_term_id: mixedTerm(ctx) });
  assert.equal(roundTo(postedTax(ctx.db, id)), 0);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  assert.deepEqual(document.invoiceLines[0].taxableItems.map((item) => item.amount), [0]);
  assert.ok(Math.abs(document.totalAmount - receivableOf(ctx.db, id)) <= 0.02);
});

test('ETA 25f: several sub-piastre advance VAT cuts keep their precision under global rounding', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const advance = (n) => ({ ...prepare(ctx, { price_unit: 0.1 }), name: 'Down Payment', down_payment_key: `advance-${n}`, qty: -1 });
  const id = postInvoice(ctx, [{ price_unit: 100 }, ...[1, 2, 3, 4].map((n) => ({ prepared: advance(n) }))]);
  // 99.60 net at 14% is 13.944, booked once as 13.94.
  assert.equal(roundTo(postedTax(ctx.db, id)), 13.94);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  const [line] = document.invoiceLines;
  assert.equal(line.netTotal, 99.6);
  assert.equal(line.taxableItems[0].amount, 13.944);
  assert.ok(Math.abs(document.totalAmount - receivableOf(ctx.db, id)) <= 0.01);
});

const ADJUSTED = 'A cash rounding that adjusts the tax cannot be exported to ETA; use a rounding line instead';

test('ETA 22h: whether a cash rounding adjusted the tax is read from the entry, not the tax rounding policy in force now', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  // Three 0.05 lines carry 0.01 of VAT each line by line, but 0.02 together: the two policies give different totals.
  const small = [{ price_unit: 0.05 }, { price_unit: 0.05 }, { price_unit: 0.05 }];
  const down = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const adjusted = postInvoice(ctx, [{ price_unit: 100.5 }, ...small], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: down });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const clean = postInvoice(ctx, [{ price_unit: 1000 }, ...small], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: cents });
  for (const policy of ['round_per_line', 'round_globally']) {
    ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: policy });
    assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', adjusted)).errors.includes(ADJUSTED), policy);
    assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', clean)).errors, [], policy);
  }
});

test('ETA 22i: a cash-basis VAT whose cash rounding left the tax alone still files under a mixed discount', () => {
  const ctx = egSetup();
  const vat = read(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%'));
  const transition = ctx.make('account.account', { name: 'VAT on payment', code: '251199', account_type: 'liability_current', company_id: ctx.co });
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_exigibility: true });
  const { id: _id, name: _name, ...copy } = vat;
  const cashVat = ctx.make('account.tax', { ...copy, name: 'VAT 14% on payment', tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty: 1, price_unit: 100.5, tax_ids: [cashVat] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co });
  const rounding = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'add_invoice_line' });
  const id = postInvoice(ctx, [{ prepared: line }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: rounding });
  const { errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.ok(!errors.includes(ADJUSTED), errors.join('; '));
  assert.deepEqual(errors, []);
});

test('ETA 22j: tax lines booked by name only, without a tax record, are judged on the booked total', () => {
  const ctx = egSetup();
  // An entry posted before tax lines were linked by id keeps only the tax name on them.
  const unlinked = (id) => ({ ...ctx.db, records: { ...ctx.db.records, 'account.move': ctx.db.records['account.move'].map((m) => (m.id !== id ? m : {
    ...m, line_ids: m.line_ids.map(({ tax_id: _taxId, ...l }) => l),
  })) } });
  const down = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const adjusted = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: down });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const clean = postInvoice(ctx, [{ price_unit: 1000 }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: cents });
  const legacyAdjusted = unlinked(adjusted);
  assert.ok(read(legacyAdjusted, 'account.move', adjusted).line_ids.some((l) => l.tax_name === 'VAT 14%' && l.tax_id == null));
  assert.ok(buildEta(legacyAdjusted, read(legacyAdjusted, 'account.move', adjusted)).errors.includes(ADJUSTED));
  const legacyClean = unlinked(clean);
  assert.ok(!buildEta(legacyClean, read(legacyClean, 'account.move', clean)).errors.includes(ADJUSTED));
});

test('ETA 22k: a foreign tax round-down too small to show in pounds is still refused', () => {
  const ctx = egSetup();
  usdAt50(ctx);
  // 1 unit of this currency is worth a quarter of a piastre, so the 0.57 the rounding takes off the VAT is 0.0014 EGP.
  const weak = ctx.make('res.currency', { name: 'XTS', symbol: 'X', rounding: 0.01, active: true, rate_ids: [{ date: '2026-01-01', rate: 20000, company_id: null }] });
  const rounding = roundingMethod(ctx, { rounding: 1, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { currency_id: weak, invoice_cash_rounding_id: rounding });
  const vat = read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_id != null && !l.tax_zero && !l.tax_grid_base);
  assert.equal(Math.abs(vat.reduce((s, l) => s + (Number(l.amount_currency) || 0), 0)), 13.5);
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors.includes(ADJUSTED));
});

const INDETERMINATE = 'The posted entry does not show whether its cash rounding adjusted the tax; ETA cannot export it';
/** The same database with the move's journal lines changed by `edit`, as an entry posted by an older version would read. */
const withLines = (db, id, edit) => ({ ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => (m.id !== id ? m : { ...m, line_ids: m.line_ids.map(edit) })) } });
const unrecorded = ({ cash_rounding_tax_doc: _recorded, ...line }) => line;

test('ETA 22l: editing the cash rounding method or the payment term after posting does not change whether a tax was adjusted', () => {
  const ctx = egSetup();
  const term = mixedTerm(ctx);
  const down = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const adjusted = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_payment_term_id: term, invoice_cash_rounding_id: down });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const clean = postInvoice(ctx, [{ price_unit: 100 }], { invoice_payment_term_id: term, invoice_cash_rounding_id: cents });
  assert.equal(receivableOf(ctx.db, clean), 113.72);
  const decide = (id) => buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors;
  assert.ok(decide(adjusted).includes(ADJUSTED));
  assert.deepEqual(decide(clean), []);
  ctx.db = write(ctx.db, 'account.cash.rounding', cents, { rounding: 1, rounding_method: 'DOWN' });
  ctx.db = write(ctx.db, 'account.cash.rounding', down, { rounding: 0.01, rounding_method: 'HALF-UP' });
  ctx.db = write(ctx.db, 'account.payment.term', term, { discount_tax_computation: 'excluded' });
  assert.ok(decide(adjusted).includes(ADJUSTED));
  assert.deepEqual(decide(clean), []);
  // An entry posted before the rounding was recorded is rebuilt with the discount it was posted with, not the term's.
  const legacy = withLines(ctx.db, clean, unrecorded);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', clean)).errors, []);
});

test('ETA 22m: a tax line that rounded to nothing does not make an older entry look rounded', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const untaxed = models['account.move'].fields.invoice_line_ids.onchange({ name: 'Service', product_id: ctx.product, qty: 1, price_unit: 100, tax_ids: [] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co });
  const rounding = roundingMethod(ctx, { rounding: 0.05, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: untaxed }, { price_unit: 0.03 }], { invoice_cash_rounding_id: rounding });
  assert.equal(receivableOf(ctx.db, id), 100.03);
  assert.ok(read(ctx.db, 'account.move', id).line_ids.some((l) => l.tax_name === 'VAT 14%' && !l.debit && !l.credit));
  for (const db of [ctx.db, withLines(ctx.db, id, unrecorded)]) {
    const { errors } = buildEta(db, read(db, 'account.move', id));
    assert.ok(!errors.includes(ADJUSTED) && !errors.includes(INDETERMINATE), errors.join('; '));
  }
});

test('ETA 22n: a tax renamed between two lines is fitted once under a mixed discount', () => {
  const ctx = egSetup();
  const vat = ctx.tax('sale', 'VAT 14%');
  const before = prepare(ctx, { price_unit: 100 });
  ctx.db = write(ctx.db, 'account.tax', vat, { name: 'VAT 14% standard' });
  const after = prepare(ctx, { price_unit: 100, taxName: 'VAT 14% standard' });
  assert.notEqual(before.tax_name, after.tax_name);
  const id = postInvoice(ctx, [{ prepared: before }, { prepared: after }], { invoice_payment_term_id: mixedTerm(ctx) });
  assert.equal(roundTo(postedTax(ctx.db, id)), 27.44);
  const document = exported(ctx, id);
  assert.equal(roundTo(document.invoiceLines.reduce((s, l) => s + l.taxableItems.reduce((t, item) => t + item.amount, 0), 0)), 27.44);
  // A line booked by name only, before tax lines carried an id, still goes to that tax once.
  const legacy = withLines(ctx.db, id, ({ tax_id: _taxId, ...line }) => line);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
});

test('ETA 22o: a cash rounding that wipes a tax out entirely is still refused', () => {
  const ctx = egSetup();
  const table = taxLike(ctx, { name: 'Table 10 fixed', amount_type: 'fixed', amount: 10, eta_tax_type: 'T3', eta_sub_type: 'Tbl02' });
  const line = (price_unit, taxIds) => models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty: 1, price_unit, tax_ids: taxIds }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co });
  // 0 + 10 table tax, 10 + 1.37 VAT after the 2% mixed discount, and 88.63 untaxed: 110, rounded down to 100.
  const down = roundingMethod(ctx, { rounding: 100, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: line(0, [table]) }, { prepared: line(10, [ctx.tax('sale', 'VAT 14%')]) }, { prepared: line(88.63, []) }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: down });
  const move = read(ctx.db, 'account.move', id);
  assert.equal(receivableOf(ctx.db, id), 100);
  assert.ok(!move.line_ids.some((l) => l.tax_name === 'Table 10 fixed'), 'the wiped-out tax has no journal row');
  assert.ok(buildEta(ctx.db, move).errors.includes(ADJUSTED));
});

test('ETA 22p: a tax kept by name only and the same tax by id are each filed once under a mixed discount', () => {
  const ctx = egSetup();
  const withId = prepare(ctx, { price_unit: 100 });
  const unlink = ({ tax_id: _taxId, ...rest }) => rest;
  const { tax_ids: _taxIds, ...nameOnly } = { ...unlink(prepare(ctx, { price_unit: 200 })), tax_breakdown: prepare(ctx, { price_unit: 200 }).tax_breakdown.map(unlink) };
  const id = postInvoice(ctx, [{ prepared: withId }, { prepared: { ...nameOnly, tax_ids: [] } }], { invoice_payment_term_id: mixedTerm(ctx) });
  const vatRows = read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_name === 'VAT 14%' && !l.tax_grid_base && !l.tax_zero);
  assert.equal(vatRows.length, 2, 'one row by id and one by name');
  assert.ok(vatRows.some((l) => l.tax_id == null) && vatRows.some((l) => l.tax_id != null));
  const document = exported(ctx, id);
  const filed = document.invoiceLines.map((l) => roundTo(l.taxableItems.reduce((s, item) => s + item.amount, 0)));
  const booked = vatRows.map((l) => roundTo((l.credit || 0) - (l.debit || 0)));
  assert.deepEqual(filed.sort((a, b) => a - b), booked.sort((a, b) => a - b));
});

test('ETA 22q: an older entry whose tax rows rule out the policy that would need a cash adjustment still files', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  taxLike(ctx, { name: 'Table 10%', amount_type: 'percent', amount: 10, eta_tax_type: 'T2', eta_sub_type: 'Tbl01' });
  // VAT and the 10% table tax each round higher line by line than together, so the two policies give other totals.
  const small = (taxName) => [0, 1, 2].map(() => ({ price_unit: 0.05, taxName }));
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ price_unit: 1000 }, ...small('VAT 14%'), ...small('Table 10%')], { invoice_cash_rounding_id: cents });
  const db = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(db, read(db, 'account.move', id)).errors, []);
});

const AMBIGUOUS = 'The posted tax VAT 14% matches more than one tax on the lines; ETA cannot export it';
const plainLine = (ctx, price_unit, taxIds) => models['account.move'].fields.invoice_line_ids.onchange({ name: 'Laptop', product_id: ctx.product, qty: 1, price_unit, tax_ids: taxIds }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co });

test('ETA 22r: the cash rounding record survives a first installment of nothing', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const term = ctx.make('account.payment.term', { name: '0% now, 100% in 30 days', line_ids: [{ value: 0, value_type: 'percent', nb_days: 0, delay_type: 'days_after' }, { value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }] });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const small = [0, 1, 2].map(() => ({ price_unit: 0.05 }));
  const id = postInvoice(ctx, [{ price_unit: 1000 }, ...small], { invoice_payment_term_id: term, invoice_cash_rounding_id: cents });
  const move = read(ctx.db, 'account.move', id);
  assert.deepEqual(move.line_ids.filter((l) => l.cash_rounding_tax_doc != null).map((l) => l.cash_rounding_tax_doc), [0]);
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  assert.ok(!buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors.some((e) => e === ADJUSTED || e === INDETERMINATE));
});

test('ETA 22s: an older entry whose only policy difference is a small tax still files', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  taxLike(ctx, { name: 'Table 10%', amount_type: 'percent', amount: 10, eta_tax_type: 'T2', eta_sub_type: 'Tbl01' });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ price_unit: 1000 }, ...[0, 1, 2].map(() => ({ price_unit: 0.05, taxName: 'Table 10%' }))], { invoice_cash_rounding_id: cents });
  const db = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(db, read(db, 'account.move', id)).errors, []);
});

test('ETA 22t: two taxes sharing a name are told apart by id in an older entry', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const vat = ctx.tax('sale', 'VAT 14%');
  const twin = taxLike(ctx, { ...read(ctx.db, 'account.tax', vat), id: undefined, name: 'VAT 14%', sequence: 99 });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const small = (tax) => [0, 1, 2].map(() => ({ prepared: plainLine(ctx, 0.05, [tax]) }));
  const id = postInvoice(ctx, [{ price_unit: 1000 }, ...small(vat), ...small(twin)], { invoice_cash_rounding_id: cents });
  const db = withLines(ctx.db, id, unrecorded);
  const { errors } = buildEta(db, read(db, 'account.move', id));
  assert.ok(!errors.includes(ADJUSTED) && !errors.includes(INDETERMINATE), errors.join('; '));
});

test('ETA 22u: older name-only tax rows that fit two places are refused, not given to one', () => {
  const ctx = egSetup();
  const unlink = ({ tax_id: _taxId, ...rest }) => rest;
  const named = prepare(ctx, { price_unit: 200 });
  const { tax_ids: _taxIds, ...nameOnly } = { ...unlink(named), tax_breakdown: named.tax_breakdown.map(unlink) };
  const id = postInvoice(ctx, [{ prepared: prepare(ctx, { price_unit: 100 }) }, { prepared: { ...nameOnly, tax_ids: [] } }], { invoice_payment_term_id: mixedTerm(ctx) });
  const legacy = withLines(ctx.db, id, ({ tax_id: _taxId, ...line }) => line);
  assert.ok(buildEta(legacy, read(legacy, 'account.move', id)).errors.includes(AMBIGUOUS));
});

test('ETA 22v: an older mixed-discount entry whose only tax the rounding wiped out is refused, a tax-free one files', () => {
  const ctx = egSetup();
  const table = taxLike(ctx, { name: 'Table 10 fixed', amount_type: 'fixed', amount: 10, eta_tax_type: 'T3', eta_sub_type: 'Tbl02' });
  const down = roundingMethod(ctx, { rounding: 100, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const wiped = postInvoice(ctx, [{ prepared: plainLine(ctx, 0, [table]) }, { prepared: plainLine(ctx, 100, []) }], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: down });
  assert.equal(receivableOf(ctx.db, wiped), 100);
  const free = postInvoice(ctx, [{ prepared: plainLine(ctx, 100, []) }], { invoice_cash_rounding_id: down });
  const db = withLines(withLines(ctx.db, wiped, unrecorded), free, unrecorded);
  assert.ok(!read(db, 'account.move', wiped).line_ids.some((l) => l.tax_name === 'Table 10 fixed'));
  assert.ok(buildEta(db, read(db, 'account.move', wiped)).errors.includes(ADJUSTED));
  assert.deepEqual(buildEta(db, read(db, 'account.move', free)).errors, []);
});

test('ETA 22w: an older entry that kept only tax names is still read row by row', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  taxLike(ctx, { name: 'Table 10%', amount_type: 'percent', amount: 10, eta_tax_type: 'T2', eta_sub_type: 'Tbl01' });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const small = (taxName) => [0, 1, 2].map(() => ({ price_unit: 0.05, taxName }));
  const id = postInvoice(ctx, [{ price_unit: 1000 }, ...small('VAT 14%'), ...small('Table 10%')], { invoice_cash_rounding_id: cents });
  const db = withLines(ctx.db, id, ({ tax_id: _taxId, ...line }) => unrecorded(line));
  assert.ok(read(db, 'account.move', id).line_ids.some((l) => l.tax_name === 'VAT 14%' && l.tax_id == null));
  assert.deepEqual(buildEta(db, read(db, 'account.move', id)).errors, []);
});

test('ETA 22y: a final invoice whose balance after the advance a tax rounding takes to nothing keeps its record and is refused', async () => {
  const { invoiceLines } = await import('./models/ledger.js');
  const ctx = egSetup();
  const down = roundingMethod(ctx, { rounding: 0.1, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  // 100.04 + 14.01 VAT, less the 100 + 14 advance: 0.05 left, rounded down to nothing through the VAT.
  const draft = create(ctx.db, 'account.move', { move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10', company_id: ctx.co, invoice_cash_rounding_id: down,
    invoice_line_ids: [prepare(ctx, { price_unit: 100.04 }), withAdvanceKey(prepare(ctx, { price_unit: 100 }), -1)] });
  ctx.db = draft.db;
  const move = read(ctx.db, 'account.move', draft.id);
  const lines = invoiceLines(ctx.db, move);
  assert.ok(!lines.some((l) => l.name === move.name && (l.debit || l.credit)), 'no balance is left to collect');
  assert.deepEqual(lines.filter((l) => l.cash_rounding_tax_doc != null).map((l) => l.cash_rounding_tax_doc), [-0.05]);
  assert.ok(buildEta(ctx.db, { ...move, state: 'posted', line_ids: lines }).errors.includes(ADJUSTED));
});

test('ETA 22z: an older entry whose tagged rows of one tax carry each other\'s amounts is not read as untouched', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const { id: _id, ...vat } = read(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%'));
  const account = vat.invoice_repartition_line_ids.find((row) => row.repartition_type === 'tax').account_id;
  const [first, second] = ['Grid A', 'Grid B'].map((name) => ctx.make('account.account.tag', { name, applicability: 'taxes' }));
  const rows = [{ repartition_type: 'base', factor_percent: 100, tag_ids: [] }, { repartition_type: 'tax', factor_percent: 70, account_id: account, tag_ids: [first], use_in_tax_closing: true }, { repartition_type: 'tax', factor_percent: 30, account_id: account, tag_ids: [second], use_in_tax_closing: true }];
  const split = ctx.make('account.tax', { ...vat, name: 'VAT 14% split', invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  // The small lines give 0.03 of VAT line by line but 0.02 together, so only one policy matches the booked total.
  const small = [0, 1, 2].map(() => ({ price_unit: 0.05 }));
  const id = postInvoice(ctx, [{ prepared: plainLine(ctx, 1000, [split]) }, ...small], { invoice_cash_rounding_id: cents });
  const tagged = read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_id === split);
  assert.deepEqual(tagged.map((l) => l.tax_tag_ids), [[first], [second]]);
  const legacy = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
  // The same amounts on the other tagged rows: the per-line policy no longer reproduces them, and the policies disagree.
  const swapped = withLines(legacy, id, (l) => (l.tax_id !== split ? l : { ...l, tax_tag_ids: l.tax_tag_ids[0] === first ? [second] : [first] }));
  assert.ok(buildEta(swapped, read(swapped, 'account.move', id)).errors.includes(INDETERMINATE));
});

test('ETA 22aa: an older name-only entry of a tax renamed between two lines is still read row by row', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const vat = ctx.tax('sale', 'VAT 14%');
  const before = prepare(ctx, { price_unit: 1000 });
  ctx.db = write(ctx.db, 'account.tax', vat, { name: 'VAT 14% standard' });
  const small = [0, 1, 2].map(() => ({ prepared: prepare(ctx, { price_unit: 0.05, taxName: 'VAT 14% standard' }) }));
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: before }, ...small], { invoice_cash_rounding_id: cents });
  const legacy = withLines(ctx.db, id, ({ tax_id: _taxId, ...line }) => unrecorded(line));
  assert.deepEqual(read(legacy, 'account.move', id).line_ids.filter((l) => l.tax_name?.startsWith('VAT 14%')).map((l) => l.tax_name).sort(), ['VAT 14%', 'VAT 14% standard']);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
});

test('ETA 22ab: an older entry whose only tax amount sits under the other name of a renamed tax is not read as untouched', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const vat = ctx.tax('sale', 'VAT 14%');
  const before = prepare(ctx, { price_unit: 1000 });
  ctx.db = write(ctx.db, 'account.tax', vat, { name: 'VAT 14% standard' });
  // Each 0.03 line rounds its VAT to nothing line by line, but the three carry 0.01 together.
  const tiny = [0, 1, 2].map(() => ({ prepared: prepare(ctx, { price_unit: 0.03, taxName: 'VAT 14% standard' }) }));
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: before }, ...tiny], { invoice_cash_rounding_id: cents });
  const legacy = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
  // The same amount booked under the tax's other name does not reproduce the rows, so the policies disagree.
  const renamed = { 'VAT 14%': 'VAT 14% standard', 'VAT 14% standard': 'VAT 14%' };
  const moved = withLines(legacy, id, (l) => (l.tax_id !== vat ? l : { ...l, tax_name: renamed[l.tax_name] ?? l.tax_name, name: renamed[l.name] ?? l.name }));
  assert.ok(buildEta(moved, read(moved, 'account.move', id)).errors.includes(INDETERMINATE));
});

test('ETA 22ac: an older uneven split of one tax told apart only by its closing flag files when unchanged', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_per_line' });
  const { id: _id, ...vat } = read(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%'));
  const account = vat.invoice_repartition_line_ids.find((row) => row.repartition_type === 'tax').account_id;
  const rows = [{ repartition_type: 'base', factor_percent: 100, tag_ids: [] }, { repartition_type: 'tax', factor_percent: 70, account_id: account, tag_ids: [], use_in_tax_closing: true }, { repartition_type: 'tax', factor_percent: 30, account_id: account, tag_ids: [], use_in_tax_closing: false }];
  const split = ctx.make('account.tax', { ...vat, name: 'VAT 14% split', invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const small = [0, 1, 2].map(() => ({ price_unit: 0.05 }));
  const id = postInvoice(ctx, [{ prepared: plainLine(ctx, 1000, [split]) }, ...small], { invoice_cash_rounding_id: cents });
  assert.deepEqual(read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_id === split).map((l) => l.use_in_tax_closing), [true, false]);
  const legacy = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
  const swapped = withLines(legacy, id, (l) => (l.tax_id !== split ? l : { ...l, use_in_tax_closing: !l.use_in_tax_closing }));
  assert.ok(buildEta(swapped, read(swapped, 'account.move', id)).errors.includes(INDETERMINATE));
});

test('ETA 22ad: an older entry whose tax accounts a fiscal position now maps together still files when unchanged', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const vat = ctx.tax('sale', 'VAT 14%');
  const oldAccount = read(ctx.db, 'account.tax', vat).invoice_repartition_line_ids.find((row) => row.repartition_type === 'tax').account_id;
  const { id: _id, code, name, ...first } = read(ctx.db, 'account.account', oldAccount);
  const newAccount = ctx.make('account.account', { ...first, code: `${code}9`, name: `${name} (new)` });
  ctx.db = write(ctx.db, 'account.tax', vat, { invoice_label: 'VAT' });
  // A 0.03 line carries less than a piastre of VAT, so its row under the old name and account is booked as zero.
  const old = prepare(ctx, { price_unit: 0.03 });
  const moveTo = (rows) => rows.map((row) => (row.repartition_type === 'tax' ? { ...row, account_id: newAccount } : row));
  const tax = read(ctx.db, 'account.tax', vat);
  ctx.db = write(ctx.db, 'account.tax', vat, { name: 'VAT 14% standard', invoice_repartition_line_ids: moveTo(tax.invoice_repartition_line_ids), refund_repartition_line_ids: moveTo(tax.refund_repartition_line_ids) });
  // 1000.15 of new lines carry 140.02 together, but 140.03 line by line, so only the global policy fits the total.
  const renamed = [1000, 0.05, 0.05, 0.05].map((price_unit) => ({ prepared: prepare(ctx, { price_unit, taxName: 'VAT 14% standard' }) }));
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: old }, ...renamed], { invoice_cash_rounding_id: cents });
  const vatRows = read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_id === vat && !l.tax_zero && !l.tax_grid_base);
  assert.deepEqual(vatRows.map((l) => [l.tax_name, l.credit]), [['VAT 14%', 0], ['VAT 14% standard', 140.02]]);
  assert.notEqual(vatRows[0].account_id, vatRows[1].account_id);
  // Mapping the old account onto the new one today merges the two rows when rebuilt, under the old name.
  const position = ctx.make('account.fiscal.position', { name: 'Merged VAT', company_id: ctx.co, account_ids: [{ account_src_id: oldAccount, account_dest_id: newAccount }] });
  const legacy = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
  const mapped = { ...legacy, records: { ...legacy.records, 'account.move': legacy.records['account.move'].map((m) => (m.id !== id ? m : { ...m, fiscal_position_id: position })) } };
  assert.deepEqual(buildEta(mapped, read(mapped, 'account.move', id)).errors, []);
});

/** A copy of the VAT account, and a fiscal position that maps it onto the VAT account. */
function mergedVatAccounts(ctx) {
  const vatAccount = read(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%')).invoice_repartition_line_ids.find((row) => row.repartition_type === 'tax').account_id;
  const { id: _id, code, name, ...fields } = read(ctx.db, 'account.account', vatAccount);
  const source = ctx.make('account.account', { ...fields, code: `${code}8`, name: `${name} (branch)` });
  const position = ctx.make('account.fiscal.position', { name: 'Branch VAT', company_id: ctx.co, account_ids: [{ account_src_id: source, account_dest_id: vatAccount }] });
  return { vatAccount, source, position };
}

test('ETA 22ae: an older entry whose fiscal position merged the tax accounts at posting is not rebuilt apart', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const { source, position } = mergedVatAccounts(ctx);
  const vat = ctx.tax('sale', 'VAT 14%');
  const tax = read(ctx.db, 'account.tax', vat);
  const onSource = (rows) => rows.map((row) => (row.repartition_type === 'tax' ? { ...row, account_id: source } : row));
  // The 0.01 line was taken while the VAT still booked to the branch account, so its snapshot keeps that account.
  ctx.db = write(ctx.db, 'account.tax', vat, { invoice_repartition_line_ids: onSource(tax.invoice_repartition_line_ids), refund_repartition_line_ids: onSource(tax.refund_repartition_line_ids) });
  const branch = plainLine(ctx, 0.01, [vat]);
  ctx.db = write(ctx.db, 'account.tax', vat, { invoice_repartition_line_ids: tax.invoice_repartition_line_ids, refund_repartition_line_ids: tax.refund_repartition_line_ids });
  // With a 2% mixed discount the VAT mapped together is 137.23, and the cash rounding takes 1137.41 down to 1137.40
  // through it. That leaves 137.22, which is what the two accounts apart would give, the branch one rounding to nothing.
  const fiveCts = [0, 1, 2].map(() => ({ prepared: plainLine(ctx, 0.05, [vat]) }));
  const down = roundingMethod(ctx, { rounding: 0.05, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: branch }, { prepared: plainLine(ctx, 1000.02, [vat]) }, ...fiveCts], { invoice_payment_term_id: mixedTerm(ctx), invoice_cash_rounding_id: down, fiscal_position_id: position });
  assert.equal(receivableOf(ctx.db, id), 1137.4);
  assert.deepEqual(read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_id === vat && !l.tax_zero && !l.tax_grid_base).map((l) => l.credit), [137.22]);
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors.includes(ADJUSTED));
  const legacy = withLines(ctx.db, id, unrecorded);
  assert.ok(buildEta(legacy, read(legacy, 'account.move', id)).errors.includes(ADJUSTED));
});

test('ETA 22af: an older split tax files unchanged when the account its fiscal position maps from has left the company', () => {
  const ctx = egSetup();
  const { vatAccount, source, position } = mergedVatAccounts(ctx);
  const { id: _account, code, name, ...fields } = read(ctx.db, 'account.account', vatAccount);
  const other = ctx.make('account.account', { ...fields, code: `${code}7`, name: `${name} (other)` });
  const { id: _id, ...vat } = read(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%'));
  // The two rows share a name, tags and flag, so only their accounts kept them apart, one through the fiscal position.
  const rows = [{ repartition_type: 'base', factor_percent: 100, tag_ids: [] }, { repartition_type: 'tax', factor_percent: 70, account_id: source, tag_ids: [], use_in_tax_closing: true }, { repartition_type: 'tax', factor_percent: 30, account_id: other, tag_ids: [], use_in_tax_closing: true }];
  const split = ctx.make('account.tax', { ...vat, name: 'VAT 14% split', invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: plainLine(ctx, 1000, [split]) }], { invoice_cash_rounding_id: cents, fiscal_position_id: position });
  assert.deepEqual(read(ctx.db, 'account.move', id).line_ids.filter((l) => l.tax_id === split).map((l) => [l.account_id === other, l.credit]), [[false, 98], [true, 42]]);
  const legacy = withLines(ctx.db, id, unrecorded);
  const moved = { ...legacy, records: { ...legacy.records, 'account.account': legacy.records['account.account'].map((a) => (a.id !== source ? a : { ...a, company_id: ctx.co + 1000, company_ids: [ctx.co + 1000] })) } };
  assert.deepEqual(buildEta(moved, read(moved, 'account.move', id)).errors, []);
});

test('ETA 22ag: a foreign older entry is rebuilt apart even beside a tax group that posting dropped', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { tax_calculation_rounding_method: 'round_globally' });
  const usd = ctx.db.records['res.currency'].find((c) => c.name === 'USD');
  // A dollar is a hundredth of a pound here, so a few cents of base round to nothing in pounds.
  ctx.db = write(ctx.db, 'res.currency', read(ctx.db, 'res.company', ctx.co).currency_id, { rate_ids: [{ date: '2026-01-01', rate: 0.01, company_id: null }] });
  const vat = ctx.tax('sale', 'VAT 14%');
  const oldAccount = read(ctx.db, 'account.tax', vat).invoice_repartition_line_ids.find((row) => row.repartition_type === 'tax').account_id;
  const { id: _id, code, name, ...first } = read(ctx.db, 'account.account', oldAccount);
  const newAccount = ctx.make('account.account', { ...first, code: `${code}9`, name: `${name} (new)` });
  const dropAccount = ctx.make('account.account', { ...first, code: `${code}6`, name: `${name} (dropped)` });
  const { id: _tax, ...vatFields } = read(ctx.db, 'account.tax', vat);
  const onAccount = (rows, account) => rows.map((row) => (row.repartition_type === 'tax' ? { ...row, account_id: account } : row));
  const other = ctx.make('account.tax', { ...vatFields, name: 'VAT 14% other', invoice_repartition_line_ids: onAccount(vatFields.invoice_repartition_line_ids, dropAccount), refund_repartition_line_ids: onAccount(vatFields.refund_repartition_line_ids, dropAccount) });
  ctx.db = write(ctx.db, 'account.tax', vat, { invoice_label: 'VAT' });
  const old = prepare(ctx, { price_unit: 100 });
  const tax = read(ctx.db, 'account.tax', vat);
  ctx.db = write(ctx.db, 'account.tax', vat, { name: 'VAT 14% standard', invoice_repartition_line_ids: onAccount(tax.invoice_repartition_line_ids, newAccount), refund_repartition_line_ids: onAccount(tax.refund_repartition_line_ids, newAccount) });
  // 1000.15 of new lines carry 140.02 together but 140.03 line by line; the 0.03 line's tax and base are nothing in pounds.
  const renamed = [1000, 0.05, 0.05, 0.05].map((price_unit) => ({ prepared: prepare(ctx, { price_unit, taxName: 'VAT 14% standard' }) }));
  const cents = roundingMethod(ctx, { rounding: 0.01, rounding_method: 'HALF-UP', strategy: 'biggest_tax' });
  const id = postInvoice(ctx, [{ prepared: old }, ...renamed, { prepared: plainLine(ctx, 0.03, [other]) }], { currency_id: usd.id, invoice_cash_rounding_id: cents });
  const taxRows = read(ctx.db, 'account.move', id).line_ids.filter((l) => [vat, other].includes(l.tax_id) && !l.tax_zero && !l.tax_grid_base);
  assert.deepEqual(taxRows.map((l) => [l.account_id === oldAccount || l.account_id === newAccount, l.amount_currency]), [[true, -14], [true, -140.02]]);
  const position = ctx.make('account.fiscal.position', { name: 'Merged VAT', company_id: ctx.co, account_ids: [{ account_src_id: oldAccount, account_dest_id: newAccount }] });
  const legacy = withLines(ctx.db, id, unrecorded);
  assert.deepEqual(buildEta(legacy, read(legacy, 'account.move', id)).errors, []);
  const mapped = { ...legacy, records: { ...legacy.records, 'account.move': legacy.records['account.move'].map((m) => (m.id !== id ? m : { ...m, fiscal_position_id: position })) } };
  assert.deepEqual(buildEta(mapped, read(mapped, 'account.move', id)).errors, []);
});
