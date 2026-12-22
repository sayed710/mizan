import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { find, setupDom } from './test-support/dom.js';
import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { apps, findLeaf, models } from './models/index.js';
import { applyCreditNote, postMove, purchaseInvoiceView, registerPayment, residual } from './models/accounting.js';
import { accountId, journalId } from './models/ledger.js';
import { lineTaxDisplay, taxSnapshot } from './models/taxes.js';
import { applyPaymentCredit, postPayment, registerPayments, reversePayment, unreconcileInvoicePayment } from './models/pay.js';
import { taxReport, taxesByGrid, taxesByTax } from './models/finance.js';
import { createCompany } from './models/company.js';
import { createInvoiceCheckout, processPaymentWebhook, signWebhookPayload } from './models/paymentAdapter.js';
import { applyDiff, diffDb } from './sync.js';
import { translate } from './i18n.js';
import { today } from './models/common.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { wizardDefaults } = await import('./views/Wizard.jsx');

const byCode = (db, code, companyId = 1) => accountId(db, code, companyId);

function createWhTax(db, {
  name,
  type_tax_use,
  amount = -10,
  accountCode = '251000',
  company_id = 1,
  baseTagName = null,
  taxTagName = null,
  prefix = '',
  nextNumber = 1,
  amount_type = 'percent',
} = {}) {
  let cur = db;
  const makeTag = (tagName) => {
    if (!tagName) return [];
    const existing = search(cur, 'account.account.tag').find((t) => t.name === tagName && t.applicability === 'taxes');
    if (existing) return [existing.id];
    const created = create(cur, 'account.account.tag', { name: tagName, applicability: 'taxes' });
    cur = created.db;
    return [created.id];
  };
  const baseTags = makeTag(baseTagName);
  const taxTags = makeTag(taxTagName);
  const accId = byCode(cur, accountCode, company_id);
  const res = create(cur, 'account.tax', {
    name,
    type_tax_use,
    amount,
    amount_type,
    is_withholding_tax: true,
    price_include_override: 'tax_excluded',
    tax_exigibility: 'on_invoice',
    company_id,
    tax_group_id: search(cur, 'account.tax.group').find((g) => g.name === 'Withholding' && g.company_id === company_id)?.id ?? null,
    withholding_sequence_prefix: prefix,
    withholding_sequence_next_number: nextNumber,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: baseTags, use_in_tax_closing: false },
      { repartition_type: 'tax', factor_percent: 100, account_id: accId, tag_ids: taxTags, use_in_tax_closing: false },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: baseTags, use_in_tax_closing: false },
      { repartition_type: 'tax', factor_percent: 100, account_id: accId, tag_ids: taxTags, use_in_tax_closing: false },
    ],
  });
  return { db: res.db, id: res.id, tax: read(res.db, 'account.tax', res.id), baseTags, taxTags };
}

function setupWhCompany(baseDb = seed()) {
  let db = baseDb;
  const baseAcc = create(db, 'account.account', {
    name: 'Withholding Tax Base',
    code: '251900',
    account_type: 'liability_current',
    company_id: 1,
    reconcile: false,
  });
  db = write(baseAcc.db, 'res.company', 1, { withholding_tax_base_account_id: baseAcc.id });
  return { db, baseAccId: baseAcc.id };
}

const registerButtonWizard = (db, move) => {
  const btn = models['account.move'].form.buttons.find((b) => b.label === 'Register Payment');
  return { btn, spec: btn.wizard(db, move) };
};

test('account.tax withholding toggle, visibility, onchange forcing, and validation guards', () => {
  let db = seed();
  const vatTax = search(db, 'account.tax').find((t) => t.name === 'VAT 14%' && t.type_tax_use === 'sale');
  const taxFields = models['account.tax'].fields;

  // Visibility: hidden on positive non-withholding tax, shown when negative or flagged
  assert.equal(taxFields.is_withholding_tax.hideWhen(vatTax), true);
  assert.equal(taxFields.withholding_sequence_prefix.hideWhen(vatTax), true);
  assert.equal(taxFields.is_withholding_tax.hideWhen({ amount: -10, is_withholding_tax: false }), false);
  assert.equal(taxFields.is_withholding_tax.hideWhen({ amount: 0, is_withholding_tax: true }), false);

  // Turning is_withholding_tax on forces on_invoice, tax_excluded, negative amount
  db = write(db, 'account.tax', vatTax.id, { price_include_override: 'tax_included', tax_exigibility: 'on_payment', cash_basis_transition_account_id: byCode(db, '251100') });
  db = write(db, 'account.tax', vatTax.id, { is_withholding_tax: true });
  const toggled = read(db, 'account.tax', vatTax.id);
  assert.equal(toggled.is_withholding_tax, true);
  assert.equal(toggled.tax_exigibility, 'on_invoice');
  assert.equal(toggled.price_include_override, 'tax_excluded');
  assert.equal(toggled.amount, -14);
  assert.equal(taxFields.withholding_sequence_prefix.hideWhen(toggled), false);

  // Positive amount turns is_withholding_tax off automatically
  db = write(db, 'account.tax', vatTax.id, { amount: 14 });
  assert.equal(read(db, 'account.tax', vatTax.id).is_withholding_tax, false);

  // Validation errors for disallowed amount_type and tampered sync writes
  const wh = createWhTax(db, { name: 'Bad WH', type_tax_use: 'sale', amount: -10 });
  db = wh.db;
  assert.throws(
    () => write(db, 'account.tax', wh.id, { amount_type: 'group', children_tax_ids: [vatTax.id] }),
    /Group of Taxes/,
  );
  assert.throws(
    () => write(db, 'account.tax', wh.id, { amount_type: 'division' }),
    /Percentage of Price Tax Included/,
  );
  assert.throws(
    () => write(db, 'account.tax', wh.id, { tax_exigibility: 'on_payment' }),
    /Based on Invoice/,
  );
  assert.throws(
    () => write(db, 'account.tax', wh.id, { price_include_override: 'tax_included' }),
    /Tax Excluded/,
  );

  // Diff-verifiable via sync applyDiff without client intent
  const tampered = { ...db, records: { ...db.records, 'account.tax': db.records['account.tax'].map((t) => (t.id === wh.id ? { ...t, amount_type: 'group' } : t)) } };
  assert.throws(() => applyDiff(db, diffDb(db, tampered)), /Group of Taxes/);
});

test('invoice/bill computation excludes withholding taxes from normal totals and tracks expected/deducted/remaining', () => {
  let { db } = setupWhCompany();
  const whSale = createWhTax(db, { name: '10% Sale WH', type_tax_use: 'sale', amount: -10, accountCode: '131000', baseTagName: '+WH Sale Base', taxTagName: '-WH Sale Tax' });
  db = whSale.db;
  const vat14 = search(db, 'account.tax').find((t) => t.name === 'VAT 14%' && t.type_tax_use === 'sale');

  // 1. Line with only withholding tax does not alter untaxed / tax / total / residual and leaves invoice entry free of WH tags
  const invOnlyWh = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(invOnlyWh.db, invOnlyWh.id);
  const postedOnlyWh = read(db, 'account.move', invOnlyWh.id);
  assert.equal(postedOnlyWh.amount_untaxed, 1000);
  assert.equal(postedOnlyWh.amount_tax, 0);
  assert.equal(postedOnlyWh.amount_total, 1000);
  assert.equal(postedOnlyWh.amount_residual, 1000);
  assert.equal(models['account.move'].fields.withholding_total_amount_currency.compute(postedOnlyWh, db), 100);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(postedOnlyWh, db), 0);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(postedOnlyWh, db), 100);
  assert.equal(models['account.move'].fields.withholding_net_residual_amount_currency.compute(postedOnlyWh, db), 900);
  assert.equal(postedOnlyWh.line_ids.some((l) => (l.tax_tag_ids ?? []).length > 0), false, 'invoice itself does not post WH base tags');

  // 2. Line combining VAT 14% + 10% WH keeps VAT at 140 and total at 1140 while WH expectation is 100
  const comboSnap = {
    ...taxSnapshot(vat14, db),
    tax_ids: [vat14.id, whSale.id],
    tax_breakdown: [taxSnapshot(vat14, db), taxSnapshot(read(db, 'account.tax', whSale.id), db)],
  };
  const invCombo = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...comboSnap }],
  });
  db = postMove(invCombo.db, invCombo.id);
  const postedCombo = read(db, 'account.move', invCombo.id);
  assert.equal(postedCombo.amount_untaxed, 1000);
  assert.equal(postedCombo.amount_tax, 140);
  assert.equal(postedCombo.amount_total, 1140);
  assert.equal(postedCombo.amount_residual, 1140);
  assert.equal(models['account.move'].fields.withholding_total_amount_currency.compute(postedCombo, db), 100);
  assert.equal(models['account.move'].fields.withholding_net_residual_amount_currency.compute(postedCombo, db), 1040);

  // 3. Manual journal entry with WH tax in tax_ids also ignores WH tax
  const misc = create(db, 'account.move', {
    move_type: 'entry',
    journal_id: journalId(db, 'MISC'),
    date: today(),
    line_ids: [
      { account_id: byCode(db, '400000'), debit: 0, credit: 500, tax_ids: [whSale.id] },
      { account_id: byCode(db, '121000'), debit: 500, credit: 0, partner_id: 1 },
    ],
  });
  const savedMisc = read(misc.db, 'account.move', misc.id);
  assert.equal(savedMisc.line_ids.length, 2);
  assert.deepEqual(savedMisc.line_ids[0].tax_tag_ids ?? [], []);
});

test('customer invoice of 1000 with 10% withholding produces exact payment entry and tax report base/tax', () => {
  let { db, baseAccId } = setupWhCompany();
  const whSale = createWhTax(db, {
    name: '10% Customer WH',
    type_tax_use: 'sale',
    amount: -10,
    accountCode: '131000',
    baseTagName: '+WH Customer Base',
    taxTagName: '-WH Customer Tax',
    prefix: 'WHS/',
    nextNumber: 1,
  });
  db = whSale.db;
  const whTaxAccId = byCode(db, '131000');

  const invCreate = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-04-10',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(invCreate.db, invCreate.id);
  const inv = read(db, 'account.move', invCreate.id);

  // Open Register Payment wizard and verify defaults
  const { btn, spec } = registerButtonWizard(db, inv);
  const init = wizardDefaults(spec);
  assert.equal(init.withhold, 'withhold_pay');
  assert.equal(init.amount, '1000');
  assert.equal(init.withholding_line_ids.length, 1);
  assert.equal(init.withholding_line_ids[0].base_amount, 1000);
  assert.equal(init.withholding_line_ids[0].amount, 100);
  assert.equal(init.withholding_line_ids[0].account_id, baseAccId);
  const netField = spec.fields.find((f) => f.name === 'withholding_net_amount');
  assert.equal(netField.compute(init), 900);

  db = btn.run(db, inv, { ...init, date: '2035-04-15' }).db;
  const paidInv = read(db, 'account.move', inv.id);
  assert.equal(paidInv.amount_residual, 0);
  assert.equal(models['account.move'].fields.withholding_total_amount_currency.compute(paidInv, db), 100);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(paidInv, db), 100);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(paidInv, db), 0);

  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id && p.state === 'posted');
  assert.ok(payment);
  assert.equal(payment.amount, 1000);
  assert.equal(payment.withhold, 'withhold_pay');
  assert.equal(models['account.payment'].fields.withholding_amount.compute(payment, db), 100);
  assert.equal(models['account.payment'].fields.withholding_net_amount.compute(payment, db), 900);
  assert.equal(payment.withholding_line_ids[0].name, 'WHS/00001');
  assert.equal(read(db, 'account.tax', whSale.id).withholding_sequence_next_number, 2);

  // Exact journal entry check: outstanding 900, receivable -1000, tax withheld 100, WH base 1000, WH base counterpart -1000
  const payMoveRec = read(db, 'account.move', payment.move_id);
  const receivableId = byCode(db, '121000');
  const outAccId = payment.outstanding_account_id ?? read(db, 'account.journal', payment.journal_id).default_account_id;
  const byLine = (pred) => payMoveRec.line_ids.find(pred);

  const outLine = byLine((l) => l.account_id === outAccId);
  const recLine = byLine((l) => l.account_id === receivableId);
  const whTaxLine = byLine((l) => l.account_id === whTaxAccId && l.tax_id === whSale.id);
  const whBaseLine = byLine((l) => l.account_id === baseAccId && l.debit === 1000);
  const whCounterpartLine = byLine((l) => l.account_id === baseAccId && l.credit === 1000);

  assert.equal(payMoveRec.line_ids.length, 5);
  assert.equal(outLine.debit, 900);
  assert.equal(outLine.credit, 0);
  assert.equal(recLine.debit, 0);
  assert.equal(recLine.credit, 1000);
  assert.equal(whTaxLine.debit, 100);
  assert.equal(whTaxLine.credit, 0);
  assert.deepEqual(whTaxLine.tax_tag_ids, whSale.taxTags);
  assert.ok(whBaseLine);
  assert.equal(whBaseLine.name, 'WH Base: WHS/00001');
  assert.deepEqual(whBaseLine.tax_tag_ids ?? [], []);
  assert.ok(whCounterpartLine);
  assert.equal(whCounterpartLine.name, 'WH Base Counterpart: WHS/00001');
  assert.deepEqual(whCounterpartLine.tax_tag_ids, whSale.baseTags);
  assert.equal(whCounterpartLine.tax_grid_base, true);

  // Tax report shows WH base and WH tax
  const gridRows = taxesByGrid(db, { from: '2035-04-01', to: '2035-04-30' });
  assert.deepEqual(gridRows.find((r) => r.id === whSale.baseTags[0]), { id: whSale.baseTags[0], name: '+WH Customer Base', base: 1000, tax: 0 });
  assert.deepEqual(gridRows.find((r) => r.id === whSale.taxTags[0]), { id: whSale.taxTags[0], name: '-WH Customer Tax', base: 0, tax: -100 });
  const taxRows = taxesByTax(db, { from: '2035-04-01', to: '2035-04-30' });
  assert.equal(taxRows.find((r) => r.tax_id === whSale.id), undefined, 'VAT taxesByTax excludes withholding taxes');
});

test('vendor bill mirrored outbound entry, seeded Egyptian purchase WH taxes, analytic distribution, and tax report', () => {
  let { db, baseAccId } = setupWhCompany();
  // Seeded Egyptian purchase WH taxes exist and are flagged properly
  const eg1Wh = search(db, 'account.tax').find((t) => t.name === '1% WH C D' && t.type_tax_use === 'purchase');
  assert.ok(eg1Wh?.is_withholding_tax);
  assert.equal(eg1Wh.amount, -1);

  const whPurch = createWhTax(db, {
    name: '10% Vendor WH',
    type_tax_use: 'purchase',
    amount: -10,
    accountCode: '251000',
    baseTagName: '+WH Vendor Base',
    taxTagName: '-WH Vendor Tax',
  });
  db = whPurch.db;
  const plan = search(db, 'account.analytic.plan')[0] ?? (() => {
    const res = create(db, 'account.analytic.plan', { name: 'Projects', company_id: 1 });
    db = res.db;
    return read(db, 'account.analytic.plan', res.id);
  })();
  const analyticAcc = create(db, 'account.analytic.account', { name: 'Proj WHT', plan_id: plan.id, company_id: 1 });
  db = analyticAcc.db;

  const billCreate = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: 1,
    partner_id: 2,
    invoice_date: '2035-05-10',
    invoice_line_ids: [{
      product_id: 1,
      qty: 1,
      price_unit: 1000,
      analytic_distribution: { [analyticAcc.id]: 100 },
      ...taxSnapshot(read(db, 'account.tax', whPurch.id), db),
    }],
  });
  db = postMove(billCreate.db, billCreate.id);
  const bill = read(db, 'account.move', billCreate.id);
  assert.equal(bill.amount_total, 1000);
  assert.equal(bill.amount_residual, 1000);

  const bnkJournal = journalId(db, 'BNK1');
  db = registerPayments(db, [bill.id], { date: '2035-05-12', journal_id: bnkJournal }).db;
  const paidBill = read(db, 'account.move', bill.id);
  assert.equal(paidBill.amount_residual, 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(paidBill, db), 100);

  const payment = search(db, 'account.payment').find((p) => p.invoice_id === bill.id && p.state === 'posted');
  const payMoveRec = read(db, 'account.move', payment.move_id);
  const payableId = byCode(db, '211000');
  const whTaxAccId = byCode(db, '251000');
  const outAccId = payment.outstanding_account_id ?? read(db, 'account.journal', payment.journal_id).default_account_id;

  assert.equal(payMoveRec.line_ids.find((l) => l.account_id === payableId).debit, 1000);
  assert.equal(payMoveRec.line_ids.find((l) => l.account_id === outAccId).credit, 900);
  const whTaxLine = payMoveRec.line_ids.find((l) => l.account_id === whTaxAccId && l.tax_id === whPurch.id);
  assert.equal(whTaxLine.credit, 100);
  assert.deepEqual(whTaxLine.tax_tag_ids, whPurch.taxTags);

  const whBaseLine = payMoveRec.line_ids.find((l) => l.account_id === baseAccId && l.credit === 1000);
  const whCounterpartLine = payMoveRec.line_ids.find((l) => l.account_id === baseAccId && l.debit === 1000);
  assert.ok(whBaseLine);
  assert.deepEqual(whBaseLine.analytic_distribution, { [analyticAcc.id]: 100 });
  assert.ok(whCounterpartLine);
  assert.deepEqual(whCounterpartLine.tax_tag_ids, whPurch.baseTags);
  assert.equal(whCounterpartLine.tax_grid_base, true);

  const gridRows = taxesByGrid(db, { from: '2035-05-01', to: '2035-05-31' });
  assert.deepEqual(gridRows.find((r) => r.id === whPurch.baseTags[0]), { id: whPurch.baseTags[0], name: '+WH Vendor Base', base: 1000, tax: 0 });
  assert.deepEqual(gridRows.find((r) => r.id === whPurch.taxTags[0]), { id: whPurch.taxTags[0], name: '-WH Vendor Tax', base: 0, tax: -100 });

  // Verify reverse / unreconcile resets deducted withholding on bill back to 0
  db = reversePayment(db, payment, '2035-05-15');
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', bill.id), db), 0);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(read(db, 'account.move', bill.id), db), 100);
});

test('partial payment prorating, manual base/amount edits, add/remove lines, multi-invoice batch, and withhold-only mode', () => {
  let { db, baseAccId } = setupWhCompany();
  const whSale = createWhTax(db, { name: '10% WH', type_tax_use: 'sale', amount: -10, accountCode: '131000' });
  db = whSale.db;
  const whExtra = createWhTax(db, { name: '5% Extra WH', type_tax_use: 'sale', amount: -5, accountCode: '131000' });
  db = whExtra.db;

  const invCreate = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-06-01',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(invCreate.db, invCreate.id);
  const inv = read(db, 'account.move', invCreate.id);

  // 1. Wizard onchange prorates partial payment of 400 -> base 400, WH 40, net 360
  const { btn, spec } = registerButtonWizard(db, inv);
  let vals = wizardDefaults(spec);
  vals = { ...vals, amount: '400', ...spec.onchange({ ...vals, amount: '400' }, 'amount', db) };
  assert.equal(vals.withholding_line_ids[0].base_amount, 400);
  assert.equal(vals.withholding_line_ids[0].amount, 40);
  const netField = spec.fields.find((f) => f.name === 'withholding_net_amount');
  assert.equal(netField.compute(vals), 360);

  db = btn.run(db, inv, { ...vals, date: '2035-06-05' }).db;
  const afterPartial1 = read(db, 'account.move', inv.id);
  assert.equal(afterPartial1.amount_residual, 600);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(afterPartial1, db), 40);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(afterPartial1, db), 60);

  // 2. Second partial payment opens with remaining 600 -> prorated WH base 600, WH 60, net 540,
  // and supports editing line base_amount + adding a second WH line + removing original line
  const sec = registerButtonWizard(db, afterPartial1);
  let vals2 = wizardDefaults(sec.spec);
  assert.equal(vals2.amount, '600');
  assert.equal(vals2.withholding_line_ids[0].base_amount, 600);
  assert.equal(vals2.withholding_line_ids[0].amount, 60);

  const linesField = sec.spec.fields.find((f) => f.name === 'withholding_line_ids');
  const editedLine0 = linesField.onchange({ ...vals2.withholding_line_ids[0], base_amount: 500 }, 'base_amount', db, vals2);
  assert.equal(editedLine0.amount, 50);
  const addedLine = linesField.onchange({ ...linesField.newLine(vals2, db), tax_id: whExtra.id, base_amount: 200 }, 'tax_id', db, vals2);
  assert.equal(addedLine.amount, 10);
  assert.equal(addedLine.account_id, baseAccId);

  // Submit edited line + added line (total WH = 50 + 10 = 60, net = 540)
  db = sec.btn.run(db, afterPartial1, { ...vals2, date: '2035-06-10', withholding_line_ids: [editedLine0, addedLine] }).db;
  const settled = read(db, 'account.move', inv.id);
  assert.equal(settled.amount_residual, 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(settled, db), 100);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(settled, db), 0);

  // 3. Multi-invoice grouped payment via registerPayments prorates WH across both invoices
  const invA = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 600, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }] });
  const invB = create(invA.db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 400, ...taxSnapshot(read(invA.db, 'account.tax', whSale.id), invA.db) }] });
  db = postMove(invB.db, invA.id);
  db = postMove(db, invB.id);
  db = registerPayments(db, [invA.id, invB.id], { date: '2035-06-12', journal_id: journalId(db, 'BNK1') }).db;
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', invA.id), db), 60);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', invB.id), db), 40);

  // 4. Withhold Only mode ('withhold'): uses general journal, 0 liquidity line, reduces residual by 100 (1000 -> 900)
  const invC = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }] });
  db = postMove(invC.db, invC.id);
  const wOnly = registerButtonWizard(db, read(db, 'account.move', invC.id));
  let wVals = wizardDefaults(wOnly.spec);
  wVals = { ...wVals, withhold: 'withhold', ...wOnly.spec.onchange({ ...wVals, withhold: 'withhold' }, 'withhold', db) };
  assert.equal(wVals.amount, '100');
  assert.equal(wOnly.spec.fields.find((f) => f.name === 'withholding_net_amount').compute(wVals), 0);
  db = wOnly.btn.run(db, read(db, 'account.move', invC.id), { ...wVals, journal_id: journalId(db, 'MISC'), date: '2035-06-15' }).db;
  const afterWhOnly = read(db, 'account.move', invC.id);
  assert.equal(afterWhOnly.amount_residual, 900);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(afterWhOnly, db), 100);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(afterWhOnly, db), 0);
  const whOnlyPay = search(db, 'account.payment').find((p) => p.invoice_id === invC.id);
  const whOnlyMove = read(db, 'account.move', whOnlyPay.move_id);
  assert.equal(whOnlyMove.line_ids.some((l) => l.account_id === byCode(db, '101402')), false, 'Withhold Only books no liquidity line');
});

test('standalone account.payment withholding posting and validation errors (ORM + sync)', () => {
  let { db, baseAccId } = setupWhCompany();
  const whSale = createWhTax(db, { name: '10% WH Standalone', type_tax_use: 'sale', amount: -10, accountCode: '131000' });
  db = whSale.db;

  // Standalone draft payment with withhold_pay
  const pCreate = create(db, 'account.payment', {
    partner_id: 1,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: journalId(db, 'BNK1'),
    amount: 500,
    date: '2035-07-01',
    withhold: 'withhold_pay',
    withholding_line_ids: [{ line_id: 'w1', tax_id: whSale.id, name: 'MAN-01', base_amount: 500, amount: 50, account_id: baseAccId, analytic_distribution: {} }],
  });
  db = postPayment(pCreate.db, read(pCreate.db, 'account.payment', pCreate.id));
  const postedPay = read(db, 'account.payment', pCreate.id);
  assert.equal(postedPay.state, 'posted');
  assert.equal(postedPay.unapplied, 500);
  const pMove = read(db, 'account.move', postedPay.move_id);
  const outAccId = postedPay.outstanding_account_id ?? read(db, 'account.journal', postedPay.journal_id).default_account_id;
  assert.equal(pMove.line_ids.find((l) => l.account_id === outAccId).debit, 450);

  // Validation errors:
  // 1) base_amount <= 0
  assert.throws(() => create(db, 'account.payment', {
    partner_id: 1,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: journalId(db, 'BNK1'),
    amount: 500,
    date: '2035-07-02',
    withhold: 'withhold_pay',
    withholding_line_ids: [{ line_id: 'w1', tax_id: whSale.id, base_amount: 0, amount: 50, account_id: baseAccId }],
  }), /base amount.*above 0/i);

  // 2) liquidity/transfer account on WH line
  const liquidityAccId = byCode(db, '101401');
  assert.throws(() => create(db, 'account.payment', {
    partner_id: 1,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: journalId(db, 'BNK1'),
    amount: 500,
    date: '2035-07-02',
    withhold: 'withhold_pay',
    withholding_line_ids: [{ line_id: 'w1', tax_id: whSale.id, base_amount: 500, amount: 50, account_id: liquidityAccId }],
  }), /liquidity or transfer account/i);

  // 3) withholding_amount > payment amount
  assert.throws(() => create(db, 'account.payment', {
    partner_id: 1,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: journalId(db, 'BNK1'),
    amount: 100,
    date: '2035-07-02',
    withhold: 'withhold_pay',
    withholding_line_ids: [{ line_id: 'w1', tax_id: whSale.id, base_amount: 2000, amount: 200, account_id: baseAccId }],
  }), /cannot exceed the payment amount/i);

  // 4) missing WH base account both on line and on company
  const noBaseCo = write(db, 'res.company', 1, { withholding_tax_base_account_id: null });
  assert.throws(() => create(noBaseCo, 'account.payment', {
    partner_id: 1,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: journalId(noBaseCo, 'BNK1'),
    amount: 500,
    date: '2035-07-02',
    withhold: 'withhold_pay',
    withholding_line_ids: [{ line_id: 'w1', tax_id: whSale.id, base_amount: 500, amount: 50, account_id: null }],
  }), /Withholding Tax Base account/i);

  // 5) unreconcile resets deducted withholding on an invoice
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-07-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }] });
  db = postMove(inv.db, inv.id);
  db = registerPayments(db, [inv.id], { date: '2035-07-02', journal_id: journalId(db, 'BNK1') }).db;
  const invPaid = read(db, 'account.move', inv.id);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(invPaid, db), 100);
  db = unreconcileInvoicePayment(db, inv.id, invPaid.payments[0].move_id, {});
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', inv.id), db), 0);
  // 6) Payment Only (900) followed by second Register Payment defaults to Withhold Only (100) and hides payment difference
  const invPayOnly = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-07-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }] });
  db = postMove(invPayOnly.db, invPayOnly.id);
  const wPayOnly = registerButtonWizard(db, read(db, 'account.move', invPayOnly.id));
  let payOnlyVals = wizardDefaults(wPayOnly.spec);
  payOnlyVals = { ...payOnlyVals, withhold: 'payment', ...wPayOnly.spec.onchange({ ...payOnlyVals, withhold: 'payment' }, 'withhold', db) };
  assert.equal(payOnlyVals.amount, '900');
  const payDiffField = wPayOnly.spec.fields.find((f) => f.name === 'payment_difference');
  assert.equal(payDiffField.invisible(payOnlyVals), true, 'Payment Only difference equal to remaining withholding does not trigger payment difference handling');
  db = wPayOnly.btn.run(db, read(db, 'account.move', invPayOnly.id), { ...payOnlyVals, date: '2035-07-05' }).db;
  const afterCashOnly = read(db, 'account.move', invPayOnly.id);
  assert.equal(afterCashOnly.amount_residual, 100);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(afterCashOnly, db), 100);
  assert.equal(models['account.move'].fields.withholding_net_residual_amount_currency.compute(afterCashOnly, db), 0);

  const wFollowUp = registerButtonWizard(db, afterCashOnly);
  const followDefaults = wizardDefaults(wFollowUp.spec);
  assert.equal(followDefaults.withhold, 'withhold');
  assert.equal(followDefaults.amount, '100');
  assert.equal(followDefaults.journal_id, journalId(db, 'MISC'));
  assert.equal(followDefaults.withholding_line_ids.length, 1);
  assert.equal(followDefaults.withholding_line_ids[0].base_amount, 1000);
  assert.equal(followDefaults.withholding_line_ids[0].amount, 100);
  db = wFollowUp.btn.run(db, afterCashOnly, { ...followDefaults, date: '2035-07-06' }).db;
  assert.equal(read(db, 'account.move', invPayOnly.id).amount_residual, 0);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(read(db, 'account.move', invPayOnly.id), db), 0);

  // 7) Fallback to invoice line account when company withholding_tax_base_account_id is unset
  const noCoBase = write(db, 'res.company', 1, { withholding_tax_base_account_id: null });
  const invFallback = create(noCoBase, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-07-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, account_id: byCode(noCoBase, '400000'), ...taxSnapshot(read(noCoBase, 'account.tax', whSale.id), noCoBase) }] });
  const dbFallback = postMove(invFallback.db, invFallback.id);
  const fbDefaults = wizardDefaults(registerButtonWizard(dbFallback, read(dbFallback, 'account.move', invFallback.id)).spec);
  assert.equal(fbDefaults.withholding_line_ids[0].account_id, byCode(dbFallback, '400000'));

  // 8) Withholding tax invoice label: empty unless invoice_label is explicitly configured
  assert.equal(lineTaxDisplay(db, { ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }), '');
  const labeledWh = write(db, 'account.tax', whSale.id, { invoice_label: 'WHT 10%' });
  assert.equal(lineTaxDisplay(labeledWh, { ...taxSnapshot(read(labeledWh, 'account.tax', whSale.id), labeledWh) }), 'WHT 10%');

  // 9) Sync applyDiff rejects invalid withholding lines on account.payment
  const badSyncDb = {
    ...db,
    records: {
      ...db.records,
      'account.payment': [
        ...db.records['account.payment'],
        {
          id: 9999,
          name: '/',
          state: 'draft',
          company_id: 1,
          partner_id: 1,
          partner_type: 'customer',
          payment_type: 'inbound',
          journal_id: journalId(db, 'BNK1'),
          amount: 100,
          date: '2035-07-02',
          withhold: 'withhold_pay',
          withholding_line_ids: [{ line_id: 'bad', tax_id: whSale.id, base_amount: 0, amount: 10, account_id: baseAccId }],
        },
      ],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, badSyncDb), { isAdmin: true }), /base amount.*above 0/i);
});

test('Settings > Taxes renders Withholding Tax Base and Arabic translations cover all new strings', async () => {
  const { db } = setupWhCompany();
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    await commit(db);
    root.render(React.createElement(Settings));
  });
  const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  const whSetting = find(host, (n) => props(n)?.id === 'withholding_tax_base_account_id');
  assert.ok(whSetting, 'Withholding Tax Base selector renders in Settings > Taxes');
  await React.act(async () => root.unmount());

  const requiredArabic = [
    'Withhold',
    'If enabled, this tax will not affect the amount due until applied via the Pay button.',
    'Withholding Sequence Prefix',
    'Next Withholding Number',
    'Withholding Tax Base',
    'Withholding Total',
    'Withheld Amount',
    'Remaining Withholding',
    'Withhold and Pay',
    'Withhold Only',
    'Payment Only',
    'Withholding Lines',
    'Net Amount',
    'Base Amount',
    'Tax Base Account',
    'Withholding Tax Payable',
    'Source Move',
  ];
  for (const label of requiredArabic) {
    assert.notEqual(translate(label, 'ar'), label, `Missing Arabic translation for "${label}"`);
  }
  setupDom();
});

test('Register Payment Wizard UI, credit note refund, fixed WH tax, and payment withhold onchange', async () => {
  let { db, baseAccId } = setupWhCompany();
  const whSale = createWhTax(db, {
    name: '10% Sale WH Refund',
    type_tax_use: 'sale',
    amount: -10,
    accountCode: '131000',
    baseTagName: '+WH Sale Base R',
    taxTagName: '-WH Sale Tax R',
  });
  db = whSale.db;
  const whFixed = createWhTax(db, {
    name: '50 Fixed WH',
    type_tax_use: 'sale',
    amount: -50,
    amount_type: 'fixed',
    accountCode: '131000',
  });
  db = whFixed.db;

  // 1. Fixed withholding tax on invoice + prorated partial payment
  const fixedInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-08-01',
    invoice_line_ids: [{ product_id: 1, qty: 2, price_unit: 500, ...taxSnapshot(read(db, 'account.tax', whFixed.id), db) }],
  });
  db = postMove(fixedInv.db, fixedInv.id);
  const postedFixedInv = read(db, 'account.move', fixedInv.id);
  assert.equal(postedFixedInv.amount_total, 1000);
  assert.equal(models['account.move'].fields.withholding_total_amount_currency.compute(postedFixedInv, db), 100);
  const fixedWiz = registerButtonWizard(db, postedFixedInv);
  let fixedVals = wizardDefaults(fixedWiz.spec);
  fixedVals = { ...fixedVals, amount: '500', ...fixedWiz.spec.onchange({ ...fixedVals, amount: '500' }, 'amount', db) };
  assert.equal(fixedVals.withholding_line_ids[0].base_amount, 500);
  assert.equal(fixedVals.withholding_line_ids[0].amount, 50);

  // 2. Credit note refund cancels invoice WH in tax report
  const invC = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-09-01',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(invC.db, invC.id);
  db = registerPayments(db, [invC.id], { date: '2035-09-02', journal_id: journalId(db, 'BNK1') }).db;
  const refC = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-09-05',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(refC.db, refC.id);
  const postedRef = read(db, 'account.move', refC.id);
  assert.equal(models['account.move'].fields.withholding_total_amount_currency.compute(postedRef, db), 100);
  const refWiz = registerButtonWizard(db, postedRef);
  const refInit = wizardDefaults(refWiz.spec);
  assert.equal(refInit.withhold, 'withhold_pay');
  assert.equal(refInit.withholding_line_ids[0].amount, 100);
  db = refWiz.btn.run(db, postedRef, { ...refInit, date: '2035-09-06' }).db;
  const sepGrid = taxesByGrid(db, { from: '2035-09-01', to: '2035-09-30' });
  assert.equal(sepGrid.find((r) => r.id === whSale.baseTags[0])?.base ?? 0, 0);
  assert.equal(sepGrid.find((r) => r.id === whSale.taxTags[0])?.tax ?? 0, 0);

  // 3. account.payment onchange switching withhold from 'withhold' back to 'withhold_pay' restores liquidity journal
  const bnkId = journalId(db, 'BNK1');
  const miscId = journalId(db, 'MISC');
  const draftP = create(db, 'account.payment', {
    partner_id: 1,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: bnkId,
    amount: 100,
    date: '2035-09-10',
    withhold: 'withhold',
    withholding_line_ids: [{ line_id: 'w1', tax_id: whSale.id, base_amount: 1000, amount: 100, account_id: baseAccId }],
  });
  let pDb = write(draftP.db, 'account.payment', draftP.id, { withhold: 'withhold' });
  assert.equal(read(pDb, 'account.payment', draftP.id).journal_id, miscId);
  pDb = write(pDb, 'account.payment', draftP.id, { withhold: 'withhold_pay' });
  assert.notEqual(read(pDb, 'account.payment', draftP.id).journal_id, miscId);

  // 4. Register Payment Wizard DOM rendering shows withhold, Net Amount, and withholding lines
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { Wizard } = await import('./views/Wizard.jsx');
  const { spec } = registerButtonWizard(db, postedFixedInv);
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(Wizard, { db, spec, onConfirm: () => {}, onCancel: () => {} }));
  });
  const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  assert.ok(find(host, (n) => props(n)?.id === 'w-withhold'), 'Withhold field renders in Register Payment Wizard');
  const whLinesTable = find(host, (n) => n.className === 'lines-wrap');
  assert.ok(whLinesTable, 'Withholding lines table renders in Register Payment Wizard');
  assert.ok(whLinesTable.textContent.includes('Add a line'), 'Withholding lines table offers Add a line');
  assert.ok(host.textContent.includes('900.00'), 'Net Amount 900.00 renders in Register Payment Wizard');
  await React.act(async () => root.unmount());
  setupDom();
});

test('account.move withholding fields are lazy, non-recursive across reconciled moves, and displayed on FormView', async () => {
  let { db } = setupWhCompany();
  const whSale = createWhTax(db, {
    name: '10% Lazy WH',
    type_tax_use: 'sale',
    amount: -10,
    accountCode: '131000',
    baseTagName: '+WH Lazy Base',
    taxTagName: '-WH Lazy Tax',
  });
  db = whSale.db;

  const invCreate = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-10-01',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(invCreate.db, invCreate.id);

  // 1. Lazy fields are not computed on ordinary read() / search() and stay non-enumerable until accessed
  const whFieldNames = [
    'withholding_total_amount_currency',
    'withholding_deducted_amount_currency',
    'withholding_residual_amount_currency',
    'withholding_net_residual_amount_currency',
  ];
  const originals = new Map();
  const calls = Object.fromEntries(whFieldNames.map((k) => [k, 0]));
  for (const name of whFieldNames) {
    const field = models['account.move'].fields[name];
    assert.equal(field.lazy, true, `${name} must be marked lazy: true`);
    originals.set(name, field.compute);
    field.compute = (...args) => { calls[name] += 1; return originals.get(name)(...args); };
  }
  try {
    const invRead = read(db, 'account.move', invCreate.id);
    search(db, 'account.move');
    for (const name of whFieldNames) {
      assert.equal(calls[name], 0, `${name} should not compute during ordinary read/search`);
      assert.equal(Object.keys(invRead).includes(name), false, `${name} should be non-enumerable`);
    }
    assert.equal(invRead.withholding_total_amount_currency, 100);
    assert.equal(invRead.withholding_deducted_amount_currency, 0);
    assert.equal(invRead.withholding_residual_amount_currency, 100);
    assert.equal(invRead.withholding_net_residual_amount_currency, 900);
    for (const name of whFieldNames) {
      assert.equal(calls[name], 1, `${name} should compute once on first access`);
    }
  } finally {
    for (const [name, fn] of originals) models['account.move'].fields[name].compute = fn;
  }

  // 2. Reconciled invoice <-> credit note never recurses when reading moves or computing withholding fields
  const creditCreate = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-10-02',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 200 }],
  });
  db = postMove(creditCreate.db, creditCreate.id);
  db = applyCreditNote(db, creditCreate.id, invCreate.id, '2035-10-03');
  const reconciledInv = read(db, 'account.move', invCreate.id);
  const reconciledCredit = read(db, 'account.move', creditCreate.id);
  assert.equal(reconciledInv.withholding_deducted_amount_currency, 0);
  assert.equal(reconciledCredit.withholding_deducted_amount_currency, 0);

  // 3. FormView displays the lazy withholding totals in the invoice footer
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  await initStore();
  await commit(db);
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const invoicesLeaf = findLeaf(apps.find((a) => a.id === 'accounting'), 'invoices');
  await React.act(async () => {
    root.render(React.createElement(FormView, {
      leaf: invoicesLeaf,
      id: String(invCreate.id),
      base: '#/accounting/invoices',
      params: new URLSearchParams('view=list'),
    }));
  });
  assert.ok(host.textContent.includes('Withholding Total'), 'FormView footer shows Withholding Total');
  assert.ok(host.textContent.includes('Withheld Amount'), 'FormView footer shows Withheld Amount');
  assert.ok(host.textContent.includes('Remaining Withholding'), 'FormView footer shows Remaining Withholding');
  assert.ok(host.textContent.includes('100.00'), 'FormView footer shows 100.00 withholding amount');
  await React.act(async () => root.unmount());
  setupDom();
});

test('Qodo 1: webhook/online payment and default registerPayment on WH-taxed invoice book full amount without WH lines', () => {
  let { db } = setupWhCompany();
  const whSale = createWhTax(db, { name: '10% Online WH', type_tax_use: 'sale', amount: -10, accountCode: '131000' });
  db = whSale.db;
  const demo = search(db, 'payment.provider').find((p) => p.code === 'demo');
  db = write(db, 'payment.provider', demo.id, { state: 'enabled' });

  const invCreate = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: 1,
    invoice_date: '2035-11-01',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }],
  });
  db = postMove(invCreate.db, invCreate.id);

  // Direct registerPayment without explicit withhold defaults to 'payment' (no WH lines).
  const direct = registerPayment(db, read(db, 'account.move', invCreate.id), {
    amount: 1000,
    date: '2035-11-02',
    journal_id: journalId(db, 'BNK1'),
  }).db;
  const directPay = search(direct, 'account.payment').find((p) => p.invoice_id === invCreate.id && p.state === 'posted');
  assert.equal(directPay.withhold, 'payment');
  assert.equal(directPay.withholding_line_ids.length, 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(direct, 'account.move', invCreate.id), direct), 0);

  // Online payment webhook on WH-taxed invoice settles the full 1000 with no WH lines.
  const checkout = createInvoiceCheckout(db, invCreate.id, demo.id, { reference: 'TXN-WHT-1000' });
  db = checkout.db;
  const secret = 'test-wh-webhook-secret';
  const body = JSON.stringify({
    reference: 'TXN-WHT-1000',
    provider_reference: 'GW-WHT-1',
    amount: 1000,
    currency: 'USD',
    status: 'paid',
    date: '2035-11-03',
  });
  const settled = processPaymentWebhook(db, {
    providerCode: 'demo',
    rawBody: body,
    signature: signWebhookPayload(body, secret),
    secret,
  });
  const paidInv = read(settled.db, 'account.move', invCreate.id);
  assert.equal(paidInv.payment_state, 'paid');
  assert.equal(residual(paidInv, settled.db), 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(paidInv, settled.db), 0);
  const tx = read(settled.db, 'payment.transaction', checkout.transaction.id);
  const onlinePay = read(settled.db, 'account.payment', tx.payment_id);
  assert.equal(onlinePay.amount, 1000);
  assert.equal(onlinePay.withhold, 'payment');
  assert.deepEqual(onlinePay.withholding_line_ids, []);
  const payMove = read(settled.db, 'account.move', onlinePay.move_id);
  const outAccId = onlinePay.outstanding_account_id ?? read(settled.db, 'account.journal', onlinePay.journal_id).default_account_id;
  assert.equal(payMove.line_ids.find((l) => l.account_id === outAccId).debit, 1000);
  assert.equal(payMove.line_ids.some((l) => l.tax_id === whSale.id), false);
});

test('Qodo 2: Egyptian WH taxes post to Withholding Tax Payable (251200) and withheld payments do not alter the VAT report', () => {
  let { db } = setupWhCompany();
  const whAcc1 = read(db, 'account.account', byCode(db, '251200'));
  assert.equal(whAcc1.name, 'Withholding Tax Payable');
  assert.equal(whAcc1.account_type, 'liability_current');
  assert.notEqual(translate('Withholding Tax Payable', 'ar'), 'Withholding Tax Payable');

  // Template company ('eg') also installs 251200 and points all three WH taxes there.
  const co2 = createCompany(db, { name: 'Egypt Co 2', chart_template: 'eg' });
  const whAcc2 = read(co2.db, 'account.account', byCode(co2.db, '251200', co2.id));
  assert.equal(whAcc2.name, 'Withholding Tax Payable');
  assert.equal(whAcc2.account_type, 'liability_current');
  for (const taxName of ['1% WH C D', '3% WH S D', '5% WH CB D']) {
    const t1 = search(db, 'account.tax').find((t) => t.name === taxName && (!t.company_id || t.company_id === 1));
    assert.equal(t1.invoice_repartition_line_ids.find((l) => l.repartition_type === 'tax').account_id, whAcc1.id);
    assert.equal(t1.refund_repartition_line_ids.find((l) => l.repartition_type === 'tax').account_id, whAcc1.id);
    const t2 = search(co2.db, 'account.tax').find((t) => t.name === taxName && t.company_id === co2.id);
    assert.equal(t2.invoice_repartition_line_ids.find((l) => l.repartition_type === 'tax').account_id, whAcc2.id);
  }

  // Vendor bill with VAT 14% + 5% WH CB D: withheld payment posts to 251200 and leaves VAT report unchanged.
  const vatPurch = search(db, 'account.tax').find((t) => t.name === 'VAT 14%' && t.type_tax_use === 'purchase');
  const wh5 = search(db, 'account.tax').find((t) => t.name === '5% WH CB D' && (!t.company_id || t.company_id === 1));
  const comboSnap = {
    ...taxSnapshot(vatPurch, db),
    tax_ids: [vatPurch.id, wh5.id],
    tax_breakdown: [taxSnapshot(vatPurch, db), taxSnapshot(wh5, db)],
  };
  const billCreate = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: 1,
    partner_id: 2,
    invoice_date: '2035-12-05',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...comboSnap }],
  });
  db = postMove(billCreate.db, billCreate.id);
  const postedBill = read(db, 'account.move', billCreate.id);
  assert.equal(postedBill.amount_total, 1140);

  const period = { from: '2035-12-01', to: '2035-12-31', company_id: 1 };
  const vatBefore = taxReport(db, period);
  const byTaxBefore = taxesByTax(db, period);
  assert.deepEqual(vatBefore, { output: 0, input: 140, payable: -140 });

  const { btn, spec } = registerButtonWizard(db, postedBill);
  const init = wizardDefaults(spec);
  db = btn.run(db, postedBill, { ...init, date: '2035-12-10' }).db;

  const payment = search(db, 'account.payment').find((p) => p.invoice_id === postedBill.id && p.state === 'posted');
  const payMove = read(db, 'account.move', payment.move_id);
  assert.equal(payMove.line_ids.find((l) => l.tax_id === wh5.id).account_id, whAcc1.id);
  assert.equal(payMove.line_ids.find((l) => l.tax_id === wh5.id).credit, 50);
  assert.equal(payMove.line_ids.some((l) => l.account_id === byCode(db, '251000')), false);

  assert.deepEqual(taxReport(db, period), vatBefore);
  assert.deepEqual(taxesByTax(db, period), byTaxBefore);
});

test('Qodo 3: partial payments base subsequent default WH deduction and wizard rescaling on remaining WH and remaining payable', () => {
  let { db } = setupWhCompany();
  const whSale = createWhTax(db, { name: '10% Partial WH', type_tax_use: 'sale', amount: -10, accountCode: '131000' });
  db = whSale.db;

  const makeInv100 = (curDb, date) => {
    const res = create(curDb, 'account.move', {
      move_type: 'out_invoice',
      company_id: 1,
      partner_id: 1,
      invoice_date: date,
      invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, ...taxSnapshot(read(curDb, 'account.tax', whSale.id), curDb) }],
    });
    return { db: postMove(res.db, res.id), id: res.id };
  };

  // Case A: 100 invoice with 10 WH -> pay 50 and edit deduction to 8 -> final default deducts 2.
  const invA = makeInv100(db, '2036-01-01');
  db = invA.db;
  let wiz = registerButtonWizard(db, read(db, 'account.move', invA.id));
  let vals = wizardDefaults(wiz.spec);
  vals = { ...vals, amount: '50', ...wiz.spec.onchange({ ...vals, amount: '50' }, 'amount', db) };
  const linesFieldA = wiz.spec.fields.find((f) => f.name === 'withholding_line_ids');
  const editedA = linesFieldA.onchange({ ...vals.withholding_line_ids[0], base_amount: 80 }, 'base_amount', db, vals);
  assert.equal(editedA.amount, 8);
  db = wiz.btn.run(db, read(db, 'account.move', invA.id), { ...vals, date: '2036-01-02', withholding_line_ids: [editedA] }).db;

  const afterA1 = read(db, 'account.move', invA.id);
  assert.equal(residual(afterA1, db), 50);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(afterA1, db), 8);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(afterA1, db), 2);

  const wizA2 = registerButtonWizard(db, afterA1);
  const defA2 = wizardDefaults(wizA2.spec);
  assert.equal(defA2.amount, '50');
  assert.equal(defA2.withholding_line_ids[0].amount, 2);
  assert.equal(defA2.withholding_line_ids[0].base_amount, 20);
  const rescaledA2 = { ...defA2, amount: '25', ...wizA2.spec.onchange({ ...defA2, amount: '25' }, 'amount', db) };
  assert.equal(rescaledA2.withholding_line_ids[0].amount, 1);
  assert.equal(rescaledA2.withholding_line_ids[0].base_amount, 10);

  db = wizA2.btn.run(db, afterA1, { ...defA2, date: '2036-01-03' }).db;
  assert.equal(residual(read(db, 'account.move', invA.id), db), 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', invA.id), db), 10);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(read(db, 'account.move', invA.id), db), 0);

  // Case B: 100 invoice with 10 WH -> pay 50 and edit deduction to 2 -> final default deducts 8.
  const invB = makeInv100(db, '2036-01-10');
  db = invB.db;
  wiz = registerButtonWizard(db, read(db, 'account.move', invB.id));
  vals = wizardDefaults(wiz.spec);
  vals = { ...vals, amount: '50', ...wiz.spec.onchange({ ...vals, amount: '50' }, 'amount', db) };
  const linesFieldB = wiz.spec.fields.find((f) => f.name === 'withholding_line_ids');
  const editedB = linesFieldB.onchange({ ...vals.withholding_line_ids[0], base_amount: 20 }, 'base_amount', db, vals);
  assert.equal(editedB.amount, 2);
  db = wiz.btn.run(db, read(db, 'account.move', invB.id), { ...vals, date: '2036-01-11', withholding_line_ids: [editedB] }).db;

  const afterB1 = read(db, 'account.move', invB.id);
  assert.equal(residual(afterB1, db), 50);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(afterB1, db), 2);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(afterB1, db), 8);

  const wizB2 = registerButtonWizard(db, afterB1);
  const defB2 = wizardDefaults(wizB2.spec);
  assert.equal(defB2.amount, '50');
  assert.equal(defB2.withholding_line_ids[0].amount, 8);
  assert.equal(defB2.withholding_line_ids[0].base_amount, 80);
  const rescaledB2 = { ...defB2, amount: '25', ...wizB2.spec.onchange({ ...defB2, amount: '25' }, 'amount', db) };
  assert.equal(rescaledB2.withholding_line_ids[0].amount, 4);
  assert.equal(rescaledB2.withholding_line_ids[0].base_amount, 40);

  db = wizB2.btn.run(db, afterB1, { ...defB2, date: '2036-01-12' }).db;
  assert.equal(residual(read(db, 'account.move', invB.id), db), 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', invB.id), db), 10);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(read(db, 'account.move', invB.id), db), 0);
});

test('Qodo 4: multi-partner batch registration resolves WH mode and default lines per group', () => {
  let { db } = setupWhCompany();
  const wh1 = search(db, 'account.tax').find((t) => t.name === '1% WH C D' && (!t.company_id || t.company_id === 1));
  const wh3 = search(db, 'account.tax').find((t) => t.name === '3% WH S D' && (!t.company_id || t.company_id === 1));
  const wh5 = search(db, 'account.tax').find((t) => t.name === '5% WH CB D' && (!t.company_id || t.company_id === 1));

  const makeBill = (curDb, partnerId, taxRec) => {
    const line = taxRec
      ? { product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(taxRec, curDb) }
      : { product_id: 1, qty: 1, price_unit: 1000, tax: 0 };
    const created = create(curDb, 'account.move', {
      move_type: 'in_invoice',
      company_id: 1,
      partner_id: partnerId,
      invoice_date: '2036-02-01',
      invoice_line_ids: [line],
    });
    return { db: postMove(created.db, created.id), id: created.id };
  };

  // Partner 2 has two grouped bills with different WH taxes (1% and 5%); Partner 7 has 3% WH; Partner 3 has no WH.
  const b1 = makeBill(db, 2, wh1);
  const b2 = makeBill(b1.db, 2, wh5);
  const b3 = makeBill(b2.db, 7, wh3);
  const b4 = makeBill(b3.db, 3, null);
  db = b4.db;

  const billsList = purchaseInvoiceView.listActions.find((a) => a.label === 'Register Payment');
  const ids = [b1.id, b2.id, b3.id, b4.id];
  const wizSpec = billsList.wizard(db, ids);
  const wizVals = { ...wizardDefaults(wizSpec), date: '2036-02-05', journal_id: journalId(db, 'BNK1') };
  db = billsList.run(db, ids, wizVals).db;

  const payP2 = search(db, 'account.payment').filter((p) => p.partner_id === 2 && p.state === 'posted' && p.date === '2036-02-05');
  assert.equal(payP2.length, 1, 'Partner 2 bills grouped into one payment');
  assert.equal(payP2[0].amount, 2000);
  assert.equal(payP2[0].withhold, 'withhold_pay');
  assert.equal(payP2[0].withholding_line_ids.length, 2);
  assert.equal(models['account.payment'].fields.withholding_amount.compute(payP2[0], db), 60);
  assert.equal(models['account.payment'].fields.withholding_net_amount.compute(payP2[0], db), 1940);

  const payP7 = search(db, 'account.payment').filter((p) => p.partner_id === 7 && p.state === 'posted' && p.date === '2036-02-05');
  assert.equal(payP7.length, 1);
  assert.equal(payP7[0].amount, 1000);
  assert.equal(payP7[0].withhold, 'withhold_pay');
  assert.equal(models['account.payment'].fields.withholding_amount.compute(payP7[0], db), 30);

  const payP3 = search(db, 'account.payment').filter((p) => p.partner_id === 3 && p.state === 'posted' && p.date === '2036-02-05');
  assert.equal(payP3.length, 1);
  assert.equal(payP3[0].amount, 1000);
  assert.equal(payP3[0].withhold, 'payment');
  assert.deepEqual(payP3[0].withholding_line_ids, []);

  for (const id of ids) {
    assert.equal(residual(read(db, 'account.move', id), db), 0);
    assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(read(db, 'account.move', id), db), 0);
  }
});

test('Qodo 5: per-document source_move_id attribution tracks each bill own withheld amount and falls back to ratio for manual lines', () => {
  let { db, baseAccId } = setupWhCompany();
  const wh1 = search(db, 'account.tax').find((t) => t.name === '1% WH C D' && (!t.company_id || t.company_id === 1));
  const wh5 = search(db, 'account.tax').find((t) => t.name === '5% WH CB D' && (!t.company_id || t.company_id === 1));

  const makeBill = (curDb, taxRec) => {
    const created = create(curDb, 'account.move', {
      move_type: 'in_invoice',
      company_id: 1,
      partner_id: 2,
      invoice_date: '2036-03-01',
      invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 1000, ...taxSnapshot(taxRec, curDb) }],
    });
    return { db: postMove(created.db, created.id), id: created.id };
  };

  const b1 = makeBill(db, wh1);
  const b2 = makeBill(b1.db, wh5);
  db = registerPayments(b2.db, [b1.id, b2.id], { date: '2036-03-05', journal_id: journalId(b2.db, 'BNK1') }).db;

  const payment = search(db, 'account.payment').find((p) => p.partner_id === 2 && p.date === '2036-03-05' && p.state === 'posted');
  assert.equal(payment.withholding_line_ids.length, 2);
  assert.equal(payment.withholding_line_ids.find((l) => l.tax_id === wh1.id).source_move_id, b1.id);
  assert.equal(payment.withholding_line_ids.find((l) => l.tax_id === wh5.id).source_move_id, b2.id);

  const bill1 = read(db, 'account.move', b1.id);
  const bill2 = read(db, 'account.move', b2.id);
  assert.equal(residual(bill1, db), 0);
  assert.equal(residual(bill2, db), 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(bill1, db), 10);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(bill1, db), 0);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(bill2, db), 50);
  assert.equal(models['account.move'].fields.withholding_residual_amount_currency.compute(bill2, db), 0);

  // Manual withholding line without source_move_id still falls back to ratio split across settled bills.
  const b3 = makeBill(db, wh1);
  const b4 = makeBill(b3.db, wh5);
  const manualPay = create(b4.db, 'account.payment', {
    partner_id: 2,
    partner_type: 'supplier',
    payment_type: 'outbound',
    journal_id: journalId(b4.db, 'BNK1'),
    amount: 2000,
    date: '2036-03-10',
    withhold: 'withhold_pay',
    withholding_line_ids: [{ line_id: 'manual_1', tax_id: wh3Fallback(b4.db).id, name: 'MAN-RATIO', base_amount: 2000, amount: 60, account_id: baseAccId, analytic_distribution: {} }],
  });
  db = postPayment(manualPay.db, read(manualPay.db, 'account.payment', manualPay.id));
  db = applyPaymentCredit(db, manualPay.id, b3.id, '2036-03-10', 1000);
  db = applyPaymentCredit(db, manualPay.id, b4.id, '2036-03-10', 1000);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', b3.id), db), 30);
  assert.equal(models['account.move'].fields.withholding_deducted_amount_currency.compute(read(db, 'account.move', b4.id), db), 30);
});

function wh3Fallback(db) {
  return search(db, 'account.tax').find((t) => t.name === '3% WH S D' && (!t.company_id || t.company_id === 1));
}

test('a group payment that withholds is booked even when the company allows payments without entry', () => {
  let { db } = setupWhCompany();
  const whSale = createWhTax(db, { name: '10% No Entry WH', type_tax_use: 'sale', amount: -10, accountCode: '118900', baseTagName: '+NE Base', taxTagName: '-NE Tax' });
  db = write(whSale.db, 'res.company', 1, { payments_without_entry: true, outstanding_receipts_account_id: null });
  const invoice = (price) => {
    const made = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: 1, invoice_date: '2035-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: price, ...taxSnapshot(read(db, 'account.tax', whSale.id), db) }] });
    db = postMove(made.db, made.id);
    return made.id;
  };
  const ids = [invoice(600), invoice(400)];
  const before = new Set(search(db, 'account.payment').map((p) => p.id));
  const paid = registerPayments(db, ids, { date: '2035-06-12', journal_id: journalId(db, 'BNK1') }).db;
  const withheld = models['account.move'].fields.withholding_deducted_amount_currency;
  for (const [id, amount] of [[ids[0], 60], [ids[1], 40]]) {
    assert.equal(read(paid, 'account.move', id).amount_residual, 0);
    assert.equal(withheld.compute(read(paid, 'account.move', id), paid), amount);
  }
  const payments = search(paid, 'account.payment').filter((p) => !before.has(p.id));
  assert.ok(payments.length && payments.every((p) => p.move_id));
  // Paying without withholding is still possible without an entry.
  const plain = registerPayments(db, ids, { date: '2035-06-12', journal_id: journalId(db, 'BNK1'), withhold: 'payment' }).db;
  assert.ok(search(plain, 'account.payment').filter((p) => !before.has(p.id)).every((p) => p.move_id == null));
});
