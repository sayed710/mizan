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
for (const strategy of ['add_invoice_line', 'biggest_tax']) {
  test(`ETA 18: ${strategy} cash rounding down is carried as the document extra discount`, () => {
    const ctx = egSetup();
    const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy }) });
    assert.equal(receivableOf(ctx.db, id), 114.5);
    const document = exported(ctx, id);
    assert.equal(document.extraDiscountAmount, 0.07);
    assert.equal(document.totalAmount, 114.5);
    // Lines and taxes keep their own arithmetic; only the document adjusts.
    assert.deepEqual(document.invoiceLines[0].taxableItems, [{ taxType: 'T1', amount: 14.07, subType: 'V009', rate: 14 }]);
    assert.equal(document.invoiceLines[0].total, 114.57);
  });

  test(`ETA 19: ${strategy} cash rounding that raises the total is reported precisely`, () => {
    const ctx = egSetup();
    const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingMethod(ctx, { rounding: 0.5, rounding_method: 'UP', strategy }) });
    assert.equal(receivableOf(ctx.db, id), 115);
    const { errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
    assert.deepEqual(errors, ['Cash rounding raises the total by 0.43, which ETA cannot carry as a document adjustment']);
  });
}

test('ETA 19b: a shortfall larger than one rounding step is a mismatch, not an extra discount', () => {
  const ctx = egSetup();
  const roundingId = roundingMethod(ctx, { rounding: 0.5, rounding_method: 'DOWN', strategy: 'add_invoice_line' });
  const id = postInvoice(ctx, [{ price_unit: 100.5 }], { invoice_cash_rounding_id: roundingId });
  // The method now rounds to 0.01, so the posted 0.07 gap cannot come from it.
  ctx.db = write(ctx.db, 'account.cash.rounding', roundingId, { rounding: 0.01 });
  const { errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, ['The ETA total 114.57 does not match the posted receivable 114.5']);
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
  const term = ctx.make('account.payment.term', {
    name: '2% 10 Net 30 Mixed', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'mixed',
    line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }],
  });
  const id = postInvoice(ctx, [{ price_unit: 1000 }, { price_unit: 500, discount: 10 }], { invoice_payment_term_id: term });
  assert.equal(receivableOf(ctx.db, id), 1648.94);
  const document = exported(ctx, id);
  const [first, second] = document.invoiceLines;
  assert.deepEqual([first.netTotal, first.valueDifference, first.taxableItems[0].amount, first.taxableItems[0].rate, first.total], [1000, -20, 137.2, 14, 1137.2]);
  assert.deepEqual([second.netTotal, second.valueDifference, second.taxableItems[0].amount, second.total], [450, -9, 61.74, 511.74]);
  assert.deepEqual(document.taxTotals, [{ taxType: 'T1', amount: 198.94 }]);
  assert.equal(document.netAmount, 1450);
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

test('ETA 27: a down payment line still needs the ETA item of its product', () => {
  const ctx = egSetup();
  const bare = { ...prepare(ctx, { price_unit: 500 }), product_id: null, name: 'Down Payment', down_payment_key: 'advance-2' };
  const id = postInvoice(ctx, [{ prepared: bare }]);
  assert.deepEqual(buildEta(ctx.db, read(ctx.db, 'account.move', id)).errors, ['Set the ETA item type and code of the product on line Down Payment']);
});
