import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import './models/index.js';
import { apps, models } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { postMove, registerPayment, resequenceMoves, residual, reverseDepreciation } from './models/accounting.js';
import { accountId, journalItems, reconciledJournalItems } from './models/ledger.js';
import { assetStepCents, confirmAsset, createLedgerVariant, partialDepreciationCents, disposeAsset, modifyAsset, pauseAsset, postDepreciation, resumeAsset } from './models/assets.js';
import { addDays, today, total } from './models/common.js';
import { taxSnapshot } from './models/taxes.js';
import { applyDiff, diffDb } from './sync.js';
import { checkInalterability, secureEntries } from './models/hash_chain.js';
import { translate } from './i18n.js';
import { assetAccounts } from './test-support/asset-accounts.js';

const { wizardDefaults } = await import('./views/Wizard.jsx');
const { selectTaxDrillLines } = await import('./views/JournalItems.jsx');

function createInstallmentTerm(db, name = '30% Now, Balance 60 Days') {
  return create(db, 'account.payment.term', {
    name,
    company_id: 1,
    line_ids: [
      { value_type: 'percent', value: 30, nb_days: 0 },
      { value_type: 'balance', nb_days: 60 },
    ],
  });
}

function createInstallmentMove(db, { move_type = 'out_invoice', partner_id = 3, invoice_date = today(), price_unit = 1140, currency_id = null, termId }) {
  const created = create(db, 'account.move', {
    move_type,
    partner_id,
    company_id: 1,
    invoice_date,
    invoice_payment_term_id: termId,
    ...(currency_id ? { currency_id } : {}),
    invoice_line_ids: [{ product_id: 1, name: 'Service', qty: 1, price_unit, tax: 0, tax_ids: [] }],
  });
  const posted = postMove(created.db, created.id);
  return { db: posted, id: created.id, move: read(posted, 'account.move', created.id) };
}

test('GAP 1: Register Payment installment defaults, mode switch, date change, multi-currency, and vendor bill', () => {
  let db = seed();
  const term = createInstallmentTerm(db);
  db = term.db;
  const regBtn = models['account.move'].form.buttons.find((b) => b.label === 'Register Payment');
  const bankJournal = search(db, 'account.journal').find((j) => j.default_for_payments === true && (j.company_id ?? 1) === 1)
    ?? search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);

  // 1. First installment due today -> default 342, Overdue Amount label, visible switch
  const invToday = createInstallmentMove(db, { invoice_date: today(), price_unit: 1140, termId: term.id });
  const wizToday = regBtn.wizard(invToday.db, invToday.move);
  const defaultsToday = wizardDefaults(wizToday);
  assert.equal(defaultsToday.amount, '342', 'First installment due today must default to 342');
  const modeField = wizToday.fields.find((f) => f.name === 'installments_mode');
  assert.ok(modeField, 'installments_mode switch field must exist');
  assert.equal(modeField.invisible(defaultsToday), false, 'Switch must be visible when default < full residual');
  const optsToday = typeof modeField.options === 'function' ? modeField.options(invToday.db, defaultsToday) : modeField.options;
  assert.equal(optsToday.find(([k]) => k === 'next')?.[1], 'Overdue Amount');
  assert.equal(optsToday.find(([k]) => k === 'full')?.[1], 'Full Amount');

  // 2. Switch to full -> 1140, and back -> 342
  const switchedFull = {
    ...defaultsToday,
    installments_mode: 'full',
    ...wizToday.onchange({ ...defaultsToday, installments_mode: 'full' }, 'installments_mode', invToday.db),
  };
  assert.equal(switchedFull.amount, '1140', 'Switching to Full Amount must set amount to 1140');
  const switchedBack = {
    ...switchedFull,
    installments_mode: 'next',
    ...wizToday.onchange({ ...switchedFull, installments_mode: 'next' }, 'installments_mode', invToday.db),
  };
  assert.equal(switchedBack.amount, '342', 'Switching back must restore installment amount 342');

  // 2b. Paying the installment shows no payment difference; a short installment payment cannot write off later installments
  const diffField = wizToday.fields.find((f) => f.name === 'payment_difference');
  const handlingField = wizToday.fields.find((f) => f.name === 'payment_difference_handling');
  assert.equal(diffField.compute(defaultsToday), 0, 'Installment payment has no difference');
  assert.equal(diffField.invisible(defaultsToday), true);
  const shortPay = { ...defaultsToday, amount: '300' };
  assert.equal(diffField.compute(shortPay), 42, 'Difference is measured against the installment');
  assert.equal(handlingField.invisible(shortPay), true, 'No write-off option in installment mode');
  assert.equal(diffField.compute({ ...shortPay, installments_mode: 'full' }), 840);
  assert.equal(handlingField.invisible({ ...shortPay, installments_mode: 'full' }), false);
  assert.equal(switchedBack.payment_difference_handling, 'open', 'Back to installments resets the handling');

  // 3. Payment date before first due date -> Next Installment mode
  const futureTerm = create(invToday.db, 'account.payment.term', {
    name: '30% in 15d, Balance 60d',
    company_id: 1,
    line_ids: [
      { value_type: 'percent', value: 30, nb_days: 15 },
      { value_type: 'balance', nb_days: 60 },
    ],
  });
  const futureInv = createInstallmentMove(futureTerm.db, { invoice_date: today(), price_unit: 1140, termId: futureTerm.id });
  const wizFuture = regBtn.wizard(futureInv.db, futureInv.move);
  const defFuture = wizardDefaults(wizFuture);
  const futureModeField = wizFuture.fields.find((f) => f.name === 'installments_mode');
  const optsFuture = typeof futureModeField.options === 'function' ? futureModeField.options(futureInv.db, defFuture) : futureModeField.options;
  assert.equal(defFuture.amount, '342');
  assert.equal(optsFuture.find(([k]) => k === 'next')?.[1], 'Next Installment');

  // 4. Changing payment date after both due dates recomputes to 1140 and hides switch (only while user has not typed an amount)
  const afterBoth = addDays(today(), 65);
  const onDateAfter = {
    ...defaultsToday,
    date: afterBoth,
    ...wizToday.onchange({ ...defaultsToday, date: afterBoth }, 'date', invToday.db),
  };
  assert.equal(onDateAfter.amount, '1140');
  assert.equal(modeField.invisible(onDateAfter), true, 'Switch must hide when default equals full residual');

  // When invoice is already past both due dates at open -> default 1140, no switch
  const invPast = createInstallmentMove(invToday.db, { invoice_date: addDays(today(), -70), price_unit: 1140, termId: term.id });
  const wizPast = regBtn.wizard(invPast.db, invPast.move);
  const defPast = wizardDefaults(wizPast);
  assert.equal(defPast.amount, '1140');
  assert.equal(wizPast.fields.find((f) => f.name === 'installments_mode').invisible(defPast), true);

  // If user typed a custom amount, changing date does NOT overwrite it
  const userTyped = {
    ...defaultsToday,
    amount: '200',
    ...wizToday.onchange({ ...defaultsToday, amount: '200' }, 'amount', invToday.db),
  };
  const afterUserDate = {
    ...userTyped,
    date: afterBoth,
    ...wizToday.onchange({ ...userTyped, date: afterBoth }, 'date', invToday.db),
  };
  assert.equal(afterUserDate.amount, '200', 'User-typed amount must not be overwritten when payment date changes');

  // 5. Pay first installment (342) -> only first installment matched; second open -> wizard defaults to 798 with no switch
  const afterPay1 = registerPayment(invToday.db, invToday.move, {
    amount: '342',
    date: today(),
    journal_id: bankJournal.id,
  }).db;
  const invAfter1 = read(afterPay1, 'account.move', invToday.id);
  const cpLines = reconciledJournalItems(afterPay1, invAfter1).filter((l) => l.debit > 0);
  assert.equal(cpLines.length, 2);
  assert.ok(cpLines[0].reconciled && cpLines[0].matching_number, 'First installment must be reconciled with matching number');
  assert.ok(!cpLines[1].reconciled, 'Second installment must stay unreconciled');

  const wizSecond = regBtn.wizard(afterPay1, invAfter1);
  const defSecond = wizardDefaults(wizSecond);
  assert.equal(defSecond.amount, '798', 'Second installment remaining must default to 798');
  assert.equal(wizSecond.fields.find((f) => f.name === 'installments_mode').invisible(defSecond), true, 'No switch when only last installment remains');

  // 6. Early payment discount keeps priority over installments
  const discTerm = create(db, 'account.payment.term', {
    name: '2% 10d, Net 60d',
    company_id: 1,
    early_discount: true,
    discount_percent: 2,
    discount_days: 10,
    line_ids: [
      { value_type: 'percent', value: 100, nb_days: 60 },
    ],
  });
  const discInv = createInstallmentMove(discTerm.db, { invoice_date: today(), price_unit: 1000, termId: discTerm.id });
  const wizDisc = regBtn.wizard(discInv.db, discInv.move);
  const defDisc = wizardDefaults(wizDisc);
  assert.equal(defDisc.amount, '980', 'Early payment discount keeps priority over installments');
  assert.equal(wizDisc.fields.find((f) => f.name === 'installments_mode').invisible(defDisc), true);

  // 7. Multi-currency invoice (EUR) installment default in EUR
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  assert.ok(eur, 'EUR currency must exist');
  const rateDb = write(db, 'res.currency', eur.id, {
    rate_ids: [...(eur.rate_ids ?? []).filter((r) => r.date !== today()), { date: today(), rate: 0.8, company_id: null }],
  });
  const eurInv = createInstallmentMove(rateDb, { invoice_date: today(), price_unit: 1140, currency_id: eur.id, termId: term.id });
  const wizEur = regBtn.wizard(eurInv.db, eurInv.move);
  const defEur = wizardDefaults(wizEur);
  assert.equal(defEur.currency_id, eur.id);
  assert.equal(defEur.amount, '342', 'Multi-currency EUR invoice installment default must be 342 EUR');
  assert.equal(wizEur.fields.find((f) => f.name === 'installments_mode').invisible(defEur), false);

  // 8. Vendor bill with installments (outbound) works the same
  const bill = createInstallmentMove(db, { move_type: 'in_invoice', partner_id: 2, invoice_date: today(), price_unit: 1140, termId: term.id });
  const wizBill = regBtn.wizard(bill.db, bill.move);
  const defBill = wizardDefaults(wizBill);
  assert.equal(defBill.amount, '342', 'Vendor bill first installment due today must default to 342');
  assert.equal(wizBill.fields.find((f) => f.name === 'installments_mode').invisible(defBill), false);
});

test('GAP 2: Base income/expense journal item carries invoice line label when uniform, else Sales/Purchases', () => {
  const db = seed();
  const incomeAcc = accountId(db, '400000', 1);
  const expenseAcc = accountId(db, '500000', 1);

  // 1. Single-line invoice with label "Consulting" -> income item label "Consulting"
  const singleInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'Consulting', account_id: incomeAcc, qty: 1, price_unit: 500, tax: 0, tax_ids: [] }],
  });
  const postedSingle = postMove(singleInv.db, singleInv.id);
  const singleIncome = read(postedSingle, 'account.move', singleInv.id).line_ids.find((l) => l.account_id === incomeAcc);
  assert.equal(singleIncome.name, 'Consulting');

  // 2. Two lines same account different labels -> 'Sales'
  const diffInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [
      { product_id: 1, name: 'Consulting', account_id: incomeAcc, qty: 1, price_unit: 500, tax: 0, tax_ids: [] },
      { product_id: 1, name: 'Training', account_id: incomeAcc, qty: 1, price_unit: 300, tax: 0, tax_ids: [] },
    ],
  });
  const postedDiff = postMove(diffInv.db, diffInv.id);
  const diffIncome = read(postedDiff, 'account.move', diffInv.id).line_ids.find((l) => l.account_id === incomeAcc);
  assert.equal(diffIncome.name, 'Sales');

  // 3. Vendor bill single line -> its label
  const bill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'Cloud Hosting', account_id: expenseAcc, qty: 1, price_unit: 250, tax: 0, tax_ids: [] }],
  });
  const postedBill = postMove(bill.db, bill.id);
  const billExpense = read(postedBill, 'account.move', bill.id).line_ids.find((l) => l.account_id === expenseAcc);
  assert.equal(billExpense.name, 'Cloud Hosting');

  // 4. Credit note -> its line label
  const cn = create(db, 'account.move', {
    move_type: 'out_refund',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'Refunded Consulting', account_id: incomeAcc, qty: 1, price_unit: 100, tax: 0, tax_ids: [] }],
  });
  const postedCn = postMove(cn.db, cn.id);
  const cnIncome = read(postedCn, 'account.move', cn.id).line_ids.find((l) => l.account_id === incomeAcc);
  assert.equal(cnIncome.name, 'Refunded Consulting');
});

test('GAP 3: account.move create chatter message uses move_type label and translates to Arabic', () => {
  const db = seed();
  const cases = [
    ['entry', 'Journal Entry'],
    ['out_invoice', 'Customer Invoice'],
    ['out_refund', 'Credit Note'],
    ['in_invoice', 'Vendor Bill'],
    ['in_refund', 'Vendor Refund'],
    ['out_receipt', 'Sales Receipt'],
    ['in_receipt', 'Purchase Receipt'],
  ];
  for (const [move_type, expectedLabel] of cases) {
    const created = create(db, 'account.move', { move_type, company_id: 1 });
    const msg = created.db.messages.find((m) => m.model === 'account.move' && m.res_id === created.id && m.kind === 'tracking');
    assert.ok(msg, `Tracking message must be created for ${move_type}`);
    const expected = `${expectedLabel}: record created`;
    assert.equal(msg.body, expected);
    const ar = translate(msg.body, 'ar');
    assert.notEqual(ar, msg.body, `Dynamic message "${msg.body}" must translate to Arabic`);
    assert.ok(ar.includes(translate(expectedLabel, 'ar')), `Arabic "${ar}" must include translated label for ${expectedLabel}`);
    assert.ok(ar.includes(translate('record created', 'ar')), `Arabic "${ar}" must include translated "record created"`);
  }
});

test('GAP 4: Follow-up Reports menu entry exists under Accounting Customers (after Customers) and stays under Reporting', () => {
  const accounting = apps.find((a) => a.id === 'accounting');
  const customersMenu = accounting.menus.find((m) => m.label === 'Customers');
  const reportingMenu = accounting.menus.find((m) => m.label === 'Reporting');
  const partnerReports = reportingMenu.children.find((m) => m.label === 'Partner Reports');

  const custIdx = customersMenu.children.findIndex((c) => c.key === 'customers');
  const custFollowIdx = customersMenu.children.findIndex((c) => c.key === 'follow-ups');
  assert.ok(custIdx >= 0, 'Customers entry must exist');
  assert.equal(custFollowIdx, custIdx + 1, 'Follow-up Reports must appear right after Customers');
  assert.deepEqual(customersMenu.children[custFollowIdx], {
    key: 'follow-ups',
    label: 'Follow-up Reports',
    type: 'report',
    report: 'followups',
  });

  const repFollow = partnerReports.children.find((c) => c.key === 'follow-ups');
  assert.deepEqual(repFollow, {
    key: 'follow-ups',
    label: 'Follow-up Reports',
    type: 'report',
    report: 'followups',
  });
});

test('GAP 5: Asset disposal depreciates partial period up to disposal date across prorata modes, board dates, sales, and children', () => {
  const baseDb = seed();
  const accs = assetAccounts(baseDb, 1);
  const lossAcc = accountId(baseDb, '680000', 1);
  const gainAcc = accountId(baseDb, '700000', 1) ?? accountId(baseDb, '400000', 1);

  // 1. Constant periods example: 12000, 3y, 2026-07-15, dispose 2026-12-14 -> next line 1849.46 * (155/172) = 1666.66, loss 10333.34
  const c1 = create(baseDb, 'account.asset', {
    name: 'Laptop Constant',
    company_id: 1,
    acquisition_date: '2026-07-15',
    prorata_date: '2026-07-15',
    prorata: true,
    prorata_computation_type: 'constant_periods',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 3,
    method_period: '12',
    state: 'draft',
    ...accs,
  });
  const db1 = confirmAsset(c1.db, read(c1.db, 'account.asset', c1.id));
  const disp1 = disposeAsset(db1, read(db1, 'account.asset', c1.id), { date: '2026-12-14', lossAccountId: lossAcc });
  const a1 = read(disp1, 'account.asset', c1.id);
  assert.equal(a1.state, 'close');
  assert.equal(a1.depreciation_ids.length, 1);
  assert.equal(a1.depreciation_ids[0].date, '2026-12-14');
  assert.equal(a1.depreciation_ids[0].amount, 1666.66);
  assert.equal(a1.depreciation_ids[0].posted, true);
  assert.ok(a1.cancelled_depreciation_ids.length > 0);
  const depMove1 = read(disp1, 'account.move', a1.depreciation_ids[0].move_id);
  assert.equal(depMove1.date, '2026-12-14');
  assert.ok(depMove1.line_ids.some((l) => l.account_id === accs.account_depreciation_expense_id && l.debit === 1666.66));
  const dispMove1 = read(disp1, 'account.move', a1.disposal_move_id);
  assert.ok(dispMove1.line_ids.some((l) => l.account_id === accs.account_depreciation_id && l.debit === 1666.66));
  assert.ok(dispMove1.line_ids.some((l) => l.account_id === lossAcc && l.debit === 10333.34));

  // 2. Daily computation case: 12000, 3y, daily_computation from 2026-07-15, dispose 2026-12-14
  // Actual days 2026-07-15..2026-12-14 inclusive = 153; 2026-07-15..2029-07-15 = 1096 days -> 12000 * 153 / 1096 = 1675.18
  const c2 = create(baseDb, 'account.asset', {
    name: 'Server Daily',
    company_id: 1,
    acquisition_date: '2026-07-15',
    prorata_date: '2026-07-15',
    prorata: true,
    prorata_computation_type: 'daily_computation',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 3,
    method_period: '12',
    state: 'draft',
    ...accs,
  });
  const db2 = confirmAsset(c2.db, read(c2.db, 'account.asset', c2.id));
  const disp2 = disposeAsset(db2, read(db2, 'account.asset', c2.id), { date: '2026-12-14', lossAccountId: lossAcc });
  const a2 = read(disp2, 'account.asset', c2.id);
  assert.equal(a2.depreciation_ids.length, 1);
  assert.equal(a2.depreciation_ids[0].date, '2026-12-14');
  assert.equal(a2.depreciation_ids[0].amount, 1675.18);
  const dispMove2 = read(disp2, 'account.move', a2.disposal_move_id);
  assert.ok(dispMove2.line_ids.some((l) => l.account_id === lossAcc && l.debit === 10324.82));

  // 3. Disposal on a board date (2026-12-31) -> no extra partial entry, that board line is simply posted
  const disp3 = disposeAsset(db1, read(db1, 'account.asset', c1.id), { date: '2026-12-31', lossAccountId: lossAcc });
  const a3 = read(disp3, 'account.asset', c1.id);
  assert.equal(a3.depreciation_ids.length, 1);
  assert.equal(a3.depreciation_ids[0].date, '2026-12-31');
  assert.equal(a3.depreciation_ids[0].amount, read(db1, 'account.asset', c1.id).depreciation_ids[0].amount);

  // 4. Sale with invoice above book value -> gain after partial depreciation
  // Book value after 1666.66 depreciation = 10333.34; sell for 11000 -> gain 666.66
  const saleInv = create(db1, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: '2026-12-14',
    invoice_line_ids: [{ product_id: 1, name: 'Asset Sale', account_id: accs.account_asset_id, qty: 1, price_unit: 11000, tax: 0, tax_ids: [] }],
  });
  const postedSaleDb = postMove(saleInv.db, saleInv.id);
  const soldDb = disposeAsset(postedSaleDb, read(postedSaleDb, 'account.asset', c1.id), {
    date: '2026-12-14',
    saleValue: 11000,
    invoiceId: saleInv.id,
    invoiceLine: 0,
    gainAccountId: gainAcc,
  });
  const aSold = read(soldDb, 'account.asset', c1.id);
  assert.equal(aSold.depreciation_ids.length, 1);
  assert.equal(aSold.depreciation_ids[0].amount, 1666.66);
  const soldMove = read(soldDb, 'account.move', aSold.disposal_move_id);
  assert.ok(soldMove.line_ids.some((l) => l.account_id === gainAcc && l.credit === 666.66));

  // 5. Child asset (gross increase) disposed with parent -> both depreciate up to disposal date
  const parentC = create(baseDb, 'account.asset', {
    name: 'Parent Machine',
    company_id: 1,
    acquisition_date: '2026-01-01',
    prorata_date: '2026-01-01',
    prorata: true,
    prorata_computation_type: 'constant_periods',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 3,
    method_period: '12',
    state: 'draft',
    ...accs,
  });
  let pdb = confirmAsset(parentC.db, read(parentC.db, 'account.asset', parentC.id));
  pdb = modifyAsset(pdb, read(pdb, 'account.asset', parentC.id), {
    date: '2026-07-15',
    valueChange: 6000,
    accountId: accs.account_depreciation_expense_id,
  });
  const child = search(pdb, 'account.asset').find((a) => a.parent_id === parentC.id);
  assert.ok(child, 'Gross increase child must exist');
  const dispParent = disposeAsset(pdb, read(pdb, 'account.asset', parentC.id), { date: '2026-12-14', lossAccountId: lossAcc });
  const parentAfter = read(dispParent, 'account.asset', parentC.id);
  const childAfter = read(dispParent, 'account.asset', child.id);
  assert.equal(parentAfter.depreciation_ids.length, 1);
  assert.equal(parentAfter.depreciation_ids[0].date, '2026-12-14');
  // Parent: 2026-01-01..2026-12-14: (1 - 17/31/12) * 4000 -> verify > 0 and child also has partial line dated 2026-12-14
  assert.ok(parentAfter.depreciation_ids[0].amount > 0);
  assert.equal(childAfter.depreciation_ids.length, 1);
  assert.equal(childAfter.depreciation_ids[0].date, '2026-12-14');
  // Child: 6000 over 3 years = 2000/yr, 2026-07-15..2026-12-14 (150/360) = 833.33
  assert.equal(childAfter.depreciation_ids[0].amount, 833.33);
});

test('QODO 1: Installment smaller than invoice-wide withholding keeps withhold_pay default and prorated payment-only amount', () => {
  let db = seed();
  const whAcc = accountId(db, '211000', 1) ?? accountId(db, '201000', 1);
  const whTax = create(db, 'account.tax', {
    name: 'WHT 10% Sale',
    type_tax_use: 'sale',
    amount: -10,
    is_withholding_tax: true,
    company_id: 1,
    invoice_repartition_line_ids: [
      { factor_percent: 100, repartition_type: 'base' },
      { factor_percent: 100, repartition_type: 'tax', account_id: whAcc },
    ],
    refund_repartition_line_ids: [
      { factor_percent: 100, repartition_type: 'base' },
      { factor_percent: 100, repartition_type: 'tax', account_id: whAcc },
    ],
  });
  db = whTax.db;
  const term = create(db, 'account.payment.term', {
    name: '5% Now, Balance 60d',
    company_id: 1,
    line_ids: [
      { value_type: 'percent', value: 5, nb_days: 0 },
      { value_type: 'balance', nb_days: 60 },
    ],
  });
  db = term.db;
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_payment_term_id: term.id,
    invoice_line_ids: [{ product_id: 1, name: 'Service', qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', whTax.id), db) }],
  });
  db = postMove(inv.db, inv.id);
  const posted = read(db, 'account.move', inv.id);
  const regBtn = models['account.move'].form.buttons.find((b) => b.label === 'Register Payment');
  const wiz = regBtn.wizard(db, posted);
  const defs = wizardDefaults(wiz);

  // First installment is 50 while full invoice withholding is 100: must NOT switch to 'withhold' (which would settle 100 > 50).
  assert.equal(defs.withhold, 'withhold_pay');
  assert.equal(defs.amount, '50');
  assert.equal(defs.installments_mode, 'next');
  assert.equal(wiz.fields.find((f) => f.name === 'installments_mode').invisible(defs), false);
  assert.equal(defs.withholding_line_ids.length, 1);
  assert.equal(defs.withholding_line_ids[0].amount, 5);
  assert.equal(wiz.fields.find((f) => f.name === 'withholding_net_amount').compute(defs), 45);

  // Switching to Payment Only in installment mode subtracts installment-allocated WH (5), not whole-invoice WH (100).
  const payOnly = { ...defs, withhold: 'payment', ...wiz.onchange({ ...defs, withhold: 'payment' }, 'withhold', db) };
  assert.equal(payOnly.amount, '45');
  assert.equal(wiz.fields.find((f) => f.name === 'payment_difference').invisible(payOnly), true);

  // Switching to Full Amount and then Payment Only uses full-document withholding (1000 - 100 = 900).
  const fullMode = { ...defs, installments_mode: 'full', ...wiz.onchange({ ...defs, installments_mode: 'full' }, 'installments_mode', db) };
  assert.equal(fullMode.amount, '1000');
  const fullPayOnly = { ...fullMode, withhold: 'payment', ...wiz.onchange({ ...fullMode, withhold: 'payment' }, 'withhold', db) };
  assert.equal(fullPayOnly.amount, '900');

  // If prior cash-only payments leave two 50 installments (residual 100) and 100 WH residual, wizard still never defaults to withhold-only > 50.
  const twoSplitTerm = create(db, 'account.payment.term', {
    name: '90% Now, 5% 30d, 5% 60d',
    company_id: 1,
    line_ids: [
      { value_type: 'percent', value: 90, nb_days: 0 },
      { value_type: 'percent', value: 5, nb_days: 30 },
      { value_type: 'balance', nb_days: 60 },
    ],
  });
  const inv2 = create(twoSplitTerm.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_payment_term_id: twoSplitTerm.id,
    invoice_line_ids: [{ product_id: 1, name: 'Service', qty: 1, price_unit: 1000, ...taxSnapshot(read(twoSplitTerm.db, 'account.tax', whTax.id), twoSplitTerm.db) }],
  });
  let db2 = postMove(inv2.db, inv2.id);
  const bankJournal = search(db2, 'account.journal').find((j) => j.default_for_payments === true && (j.company_id ?? 1) === 1);
  db2 = registerPayment(db2, read(db2, 'account.move', inv2.id), { amount: '900', date: today(), journal_id: bankJournal.id, withhold: 'payment' }).db;
  const wiz2 = regBtn.wizard(db2, read(db2, 'account.move', inv2.id));
  const defs2 = wizardDefaults(wiz2);
  assert.equal(defs2.withhold, 'withhold_pay');
  assert.equal(defs2.amount, '50');
  // The fully withheld installment books its prorated withholding, with nothing left to pay in cash.
  assert.equal(defs2.withholding_line_ids.reduce((sum, l) => sum + l.amount, 0), 50);
  assert.equal(wiz2.fields.find((f) => f.name === 'withholding_net_amount').compute(defs2), 0);
  const baseAcc = create(db2, 'account.account', { code: '999100', name: 'Withholding Base', account_type: 'liability_current', company_id: 1 });
  const configured = write(baseAcc.db, 'res.company', 1, { withholding_tax_base_account_id: baseAcc.id });
  const paid = registerPayment(configured, read(configured, 'account.move', inv2.id), { ...defs2, journal_id: bankJournal.id }).db;
  assert.equal(read(paid, 'account.move', inv2.id).amount_residual, 50);
});

test('QODO 2: Mid-period standalone variant disposal compares main and variant at the same cutoff', () => {
  const base = seed();
  const accs = assetAccounts(base, 1);
  const ifrsJournal = create(base, 'account.journal', { name: 'IFRS Dep', code: 'IFRSP', type: 'general', company_id: 1 });
  const ifrsGroup = create(ifrsJournal.db, 'account.journal.group', { name: 'IFRS Group', company_id: 1, journal_ids: [ifrsJournal.id] });
  const varDepAcc = create(ifrsGroup.db, 'account.account', { code: '152199', name: 'IFRS Acc Dep', account_type: 'asset_fixed', company_id: 1 });
  const varExpAcc = create(varDepAcc.db, 'account.account', { code: '680199', name: 'IFRS Dep Exp', account_type: 'expense_depreciation', company_id: 1 });
  const varRecAcc = create(varExpAcc.db, 'account.account', { code: '750199', name: 'IFRS Recovery', account_type: 'income', company_id: 1 });

  // 1. Identical prorated schedules disposed mid-period -> 0 excess, no recovery entry, main pending board untouched
  const m1 = create(varRecAcc.db, 'account.asset', {
    ...accs,
    name: 'Same Rate Asset',
    company_id: 1,
    acquisition_date: '2026-01-01',
    prorata_date: '2026-01-01',
    prorata: true,
    prorata_computation_type: 'constant_periods',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 3,
    method_period: '12',
  });
  let db = confirmAsset(m1.db, read(m1.db, 'account.asset', m1.id));
  db = createLedgerVariant(db, read(db, 'account.asset', m1.id), {
    ledgerGroupId: ifrsGroup.id,
    ledgerJournalId: ifrsJournal.id,
    accountDepreciationId: varDepAcc.id,
    accountExpenseId: varExpAcc.id,
    accountRecoveryId: varRecAcc.id,
    methodNumber: 3,
  });
  const sameVarId = read(db, 'account.asset', m1.id).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', sameVarId));

  const sameDisposed = disposeAsset(db, read(db, 'account.asset', sameVarId), { date: '2026-06-30' });
  const syncedSame = applyDiff(db, diffDb(db, sameDisposed), { isAdmin: false });
  const sameVarAfter = read(syncedSame, 'account.asset', sameVarId);
  const sameMainAfter = read(syncedSame, 'account.asset', m1.id);
  assert.equal(sameVarAfter.depreciation_ids[0].amount, 2000);
  assert.equal(sameVarAfter.disposal_move_id ?? null, null, 'Identical schedules at same cutoff must book zero recovery');
  assert.equal(sameMainAfter.depreciation_ids.filter((l) => l.posted).length, 0, 'Main pending schedule must not gain an un-netted partial line');

  // 2. Faster variant (2y -> 3000 at 2026-06-30) vs main (3y -> 2000 at 2026-06-30) -> recovery = 1000
  const m2 = create(db, 'account.asset', {
    ...accs,
    name: 'Faster Variant Asset',
    company_id: 1,
    acquisition_date: '2026-01-01',
    prorata_date: '2026-01-01',
    prorata: true,
    prorata_computation_type: 'constant_periods',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 3,
    method_period: '12',
  });
  let db2 = confirmAsset(m2.db, read(m2.db, 'account.asset', m2.id));
  db2 = createLedgerVariant(db2, read(db2, 'account.asset', m2.id), {
    ledgerGroupId: ifrsGroup.id,
    ledgerJournalId: ifrsJournal.id,
    accountDepreciationId: varDepAcc.id,
    accountExpenseId: varExpAcc.id,
    accountRecoveryId: varRecAcc.id,
    methodNumber: 2,
  });
  const fastVarId = read(db2, 'account.asset', m2.id).variant_ids[0].id;
  db2 = confirmAsset(db2, read(db2, 'account.asset', fastVarId));
  const fastDisposed = disposeAsset(db2, read(db2, 'account.asset', fastVarId), { date: '2026-06-30' });
  const syncedFast = applyDiff(db2, diffDb(db2, fastDisposed), { isAdmin: false });
  const fastVarAfter = read(syncedFast, 'account.asset', fastVarId);
  const recMove = read(syncedFast, 'account.move', fastVarAfter.disposal_move_id);
  assert.equal(recMove.line_ids.find((l) => l.account_id === varRecAcc.id).credit, 1000);
});

test('QODO 3: Shortened daily-prorated asset without revaluation derives partial disposal from revised pending line', () => {
  const base = seed();
  const accs = assetAccounts(base, 1);
  const lossAcc = accountId(base, '680000', 1);
  const made = create(base, 'account.asset', {
    ...accs,
    name: 'Shortened Daily Asset',
    company_id: 1,
    acquisition_date: '2026-01-01',
    prorata_date: '2026-01-01',
    prorata: true,
    prorata_computation_type: 'daily_computation',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 4,
    method_period: '12',
  });
  let db = confirmAsset(made.db, read(made.db, 'account.asset', made.id));
  db = postDepreciation(db, read(db, 'account.asset', made.id), '2027-12-31');
  // Duration-only reduction (2 posted, shorten remaining 2 periods to 1) -> revaluation_ids remains empty
  db = modifyAsset(db, read(db, 'account.asset', made.id), { date: '2028-01-01', methodNumber: 1 });
  const modified = read(db, 'account.asset', made.id);
  assert.equal((modified.revaluation_ids ?? []).length, 0);
  const nextLine = modified.depreciation_ids.find((l) => !l.posted);
  assert.equal(nextLine.date, '2028-12-31');

  const disposed = disposeAsset(db, modified, { date: '2028-06-30', lossAccountId: lossAcc });
  const after = read(disposed, 'account.asset', made.id);
  const partialLine = after.depreciation_ids.find((l) => l.date === '2028-06-30');
  // 2028-01-01..2028-06-30 = 182 days out of 366 days in 2028
  const expected = Math.round(Math.round(nextLine.amount * 100) * 182 / 366) / 100;
  assert.equal(partialLine.amount, expected);
  assert.ok(partialLine.amount <= nextLine.amount);
});

test('QODO 4: Resumed monthly asset disposed before shifted board date uses the shifted line period', () => {
  const base = seed();
  const accs = assetAccounts(base, 1);
  const lossAcc = accountId(base, '680000', 1);
  const made = create(base, 'account.asset', {
    ...accs,
    name: 'Resumed Monthly Constant',
    company_id: 1,
    acquisition_date: '2026-01-01',
    prorata_date: '2026-01-01',
    prorata: true,
    prorata_computation_type: 'constant_periods',
    original_value: 1200,
    salvage_value: 0,
    method: 'linear',
    method_number: 12,
    method_period: '1',
  });
  let db = confirmAsset(made.db, read(made.db, 'account.asset', made.id));
  db = postDepreciation(db, read(db, 'account.asset', made.id), '2026-04-30');
  db = pauseAsset(db, read(db, 'account.asset', made.id), '2026-05-15');
  db = resumeAsset(db, read(db, 'account.asset', made.id), '2026-05-28');
  const resumed = read(db, 'account.asset', made.id);
  const nextLine = resumed.depreciation_ids.find((l) => !l.posted);
  assert.equal(nextLine.date, '2026-06-13');

  const disposed = disposeAsset(db, resumed, { date: '2026-06-01', lossAccountId: lossAcc });
  const after = read(disposed, 'account.asset', made.id);
  const partialLine = after.depreciation_ids.find((l) => l.date === '2026-06-01');
  // Constant periods: 2026-05-01..2026-06-13 is 1 + 13/30 months; the pause 05-16..05-28 is 13/31 of May.
  // Elapsed 2026-05-01..2026-06-01 is 1 + 1/30 months, less the same pause, so the paused days earn nothing.
  const pause = 13 / 31;
  const expected = Math.round(Math.round(nextLine.amount * 100) * ((1 + 1 / 30 - pause) / (1 + 13 / 30 - pause))) / 100;
  assert.equal(partialLine.amount, expected);
  assert.ok(partialLine.amount > 50, 'Must include May + June 1, not just 1 June day');
});

test('QODO 5: Disposing a paused asset books depreciation earned up to pause_date while scheduler ignores paused asset', () => {
  const base = seed();
  const accs = assetAccounts(base, 1);
  const lossAcc = accountId(base, '680000', 1);
  const made = create(base, 'account.asset', {
    ...accs,
    name: 'Paused Mid-Year',
    company_id: 1,
    acquisition_date: '2026-01-01',
    prorata_date: '2026-01-01',
    prorata: true,
    prorata_computation_type: 'constant_periods',
    original_value: 12000,
    salvage_value: 0,
    method: 'linear',
    method_number: 3,
    method_period: '12',
  });
  let db = confirmAsset(made.db, read(made.db, 'account.asset', made.id));
  db = pauseAsset(db, read(db, 'account.asset', made.id), '2026-06-30');

  // Normal scheduler must still do nothing on a paused asset
  const scheduled = postDepreciation(db, read(db, 'account.asset', made.id), '2026-10-15');
  assert.equal(read(scheduled, 'account.asset', made.id).depreciation_ids.filter((l) => l.posted).length, 0);

  // Disposing on 2026-10-15 books the 6 months (2000) earned before 2026-06-30, NOT 9.5 months
  const disposed = disposeAsset(db, read(db, 'account.asset', made.id), { date: '2026-10-15', lossAccountId: lossAcc });
  const syncedPaused = applyDiff(db, diffDb(db, disposed), { isAdmin: false });
  const after = read(syncedPaused, 'account.asset', made.id);
  const posted = after.depreciation_ids.filter((l) => l.posted);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].amount, 2000);
  const dispMove = read(syncedPaused, 'account.move', after.disposal_move_id);
  assert.ok(dispMove.line_ids.some((l) => l.account_id === accs.account_depreciation_id && l.debit === 2000));
  assert.ok(dispMove.line_ids.some((l) => l.account_id === lossAcc && l.debit === 10000));
});

test('QODO 6: Structural markers prevent document-number and Cash Rounding label collisions', () => {
  let db = seed();
  const adminUser = { id: 1, login: 'admin', isAdmin: true };
  const incomeAcc = accountId(db, '400000', 1);
  const profitAcc = accountId(db, '450000', 1) ?? accountId(db, '400000', 1);
  const lossAcc = accountId(db, '690000', 1) ?? accountId(db, '680000', 1);
  const rounding = create(db, 'account.cash.rounding', {
    name: '0.05 Add Line',
    rounding: 0.05,
    rounding_method: 'HALF-UP',
    strategy: 'add_invoice_line',
    profit_account_id: profitAcc,
    loss_account_id: lossAcc,
  });
  db = write(rounding.db, 'res.company', 1, { invoice_cash_rounding_enabled: true });

  // 1. Invoice with base line description matching its document number -> resequencing preserves base line description
  const invDraft = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'TMP', account_id: incomeAcc, qty: 1, price_unit: 100, tax: 0, tax_ids: [] }],
  });
  const postedA = postMove(invDraft.db, invDraft.id);
  const invName = read(postedA, 'account.move', invDraft.id).name;

  // Create a second invoice whose base line explicitly has the exact document number it gets on post
  const inv2Draft = create(postedA, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'Placeholder', account_id: incomeAcc, qty: 1, price_unit: 100, tax: 0, tax_ids: [] }],
  });
  // Predict next sequence number by posting, then build a cash-rounded FX & company-currency invoice whose line label equals its posted name
  const inv2Posted = postMove(inv2Draft.db, inv2Draft.id);
  const inv2Name = read(inv2Posted, 'account.move', inv2Draft.id).name;
  // Reset to draft, set line name = inv2Name, add cash rounding, repost with same name
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const rateDb = write(inv2Posted, 'res.currency', eur.id, {
    rate_ids: [...(eur.rate_ids ?? []).filter((r) => r.date !== today()), { date: today(), rate: 0.8, company_id: null }],
  });
  const inv3 = create(rateDb, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: today(),
    invoice_cash_rounding_id: rounding.id,
    invoice_line_ids: [{ product_id: 1, name: invName, account_id: incomeAcc, qty: 1, price_unit: 10.02, tax: 0, tax_ids: [] }],
  });
  // Create a move with name matching its base line by pre-naming the draft or resequencing to match
  let db3 = postMove(inv3.db, inv3.id);
  const inv3Rec = read(db3, 'account.move', inv3.id);
  // Resequence inv3 to invName? invName is already used by invDraft, so let's test resequence on inv2Posted after giving its line the exact current name via draft reset:
  // Even simpler: reset invDraft to draft? No, let's resequence inv3 to a fresh name that we put on a new invoice, OR update inv3 before posting:
  const inv4 = create(db3, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_cash_rounding_id: rounding.id,
    invoice_line_ids: [{ product_id: 1, name: 'INV/2099/00001', account_id: incomeAcc, qty: 1, price_unit: 10.02, tax: 0, tax_ids: [] }],
  });
  let db4 = postMove(inv4.db, inv4.id);
  db4 = resequenceMoves(db4, [inv4.id], { first_name: 'INV/2099/00001', ordering: 'keep' }, adminUser).db;
  // Now inv4.name === 'INV/2099/00001' AND its base line name === 'INV/2099/00001'!
  // 1a. total() on cash-rounded invoice with base line named === move.name must be 10.00 (not 20.02!)
  assert.equal(total(read(db4, 'account.move', inv4.id), db4), 10.00);
  // 1b. Resequencing inv4 away to INV/2099/00002 must rename only the payment_term counterpart line, preserving base line name 'INV/2099/00001'
  const afterReseq = resequenceMoves(db4, [inv4.id], { first_name: 'INV/2099/00002', ordering: 'keep' }, adminUser).db;
  const syncedReseq = applyDiff(db4, diffDb(db4, afterReseq), { user: adminUser, isAdmin: true });
  const inv4After = read(syncedReseq, 'account.move', inv4.id);
  assert.equal(inv4After.line_ids.find((l) => l.display_type === 'payment_term').name, 'INV/2099/00002');
  assert.equal(inv4After.line_ids.find((l) => l.invoice_sources?.length).name, 'INV/2099/00001');
  const forgedBaseRename = {
    ...db4,
    records: {
      ...db4.records,
      'account.move': db4.records['account.move'].map((m) => (m.id === inv4.id
        ? { ...m, name: 'INV/2099/00002', line_ids: m.line_ids.map((l) => ({ ...l, name: l.name === 'INV/2099/00001' ? 'INV/2099/00002' : l.name })) }
        : m)),
    },
  };
  assert.throws(() => applyDiff(db4, diffDb(db4, forgedBaseRename), { user: adminUser, isAdmin: true }), /cannot be edited/i);

  // 1c. Same check in foreign currency (EUR): total() must be 10.00 EUR (not 0 from receivable + revenue canceling out)
  const fxRounded = create(db4, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    currency_id: eur.id,
    invoice_date: today(),
    invoice_cash_rounding_id: rounding.id,
    invoice_line_ids: [{ product_id: 1, name: 'INV/2099/00010', account_id: incomeAcc, qty: 1, price_unit: 10.02, tax: 0, tax_ids: [] }],
  });
  let fxDb = postMove(fxRounded.db, fxRounded.id);
  fxDb = resequenceMoves(fxDb, [fxRounded.id], { first_name: 'INV/2099/00010', ordering: 'keep' }, adminUser).db;
  assert.equal(total(read(fxDb, 'account.move', fxRounded.id), fxDb), 10.00);

  // 2. Ordinary invoice line named 'Cash Rounding' (without cash rounding) must stay in signedCompanyUntaxed and JournalItems tax-base fallback
  const saleTax = search(fxDb, 'account.tax').find((t) => t.type_tax_use === 'sale' && !t.is_withholding_tax && t.amount > 0 && (t.company_id ?? 1) === 1);
  const crInv = create(fxDb, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'Cash Rounding', account_id: incomeAcc, qty: 1, price_unit: 100, ...(saleTax ? taxSnapshot(saleTax, fxDb) : { tax: 0, tax_ids: [] }) }],
  });
  const crDb = postMove(crInv.db, crInv.id);
  const crMove = read(crDb, 'account.move', crInv.id);
  assert.equal(crMove.amount_untaxed_signed, 100);
  if (saleTax) {
    const items = journalItems(crDb).filter((l) => l.move_id === crInv.id).map((l) => ({ ...l, tax_ids: [] }));
    const drill = selectTaxDrillLines(crDb, crDb, items, { taxId: saleTax.id, taxKind: 'base', taxSide: 'sale', companyId: 1 });
    assert.ok([...drill].some((l) => l.name === 'Cash Rounding' && l.account_id === incomeAcc));
  }
  assert.ok(inv2Name && inv3Rec);
});

test('QODO 7: Changing date back into installment mode resets write-off handling and registerPayment blocks reconcile in installment mode', () => {
  let db = seed();
  const term = createInstallmentTerm(db);
  db = term.db;
  const writeoffAcc = search(db, 'account.account').find((a) => a.code === '690000' && (a.company_id ?? 1) === 1)
    ?? create(db, 'account.account', { name: 'Writeoff', code: '690000', account_type: 'expense', company_id: 1 }).id;
  const bankJournal = search(db, 'account.journal').find((j) => j.default_for_payments === true && (j.company_id ?? 1) === 1);
  const inv = createInstallmentMove(db, { invoice_date: today(), price_unit: 1140, termId: term.id });
  const regBtn = models['account.move'].form.buttons.find((b) => b.label === 'Register Payment');
  const wiz = regBtn.wizard(inv.db, inv.move);
  let vals = wizardDefaults(wiz);

  // Move date past all due dates, type short amount, select 'Mark as fully paid'
  const afterAll = addDays(today(), 65);
  vals = { ...vals, date: afterAll, ...wiz.onchange({ ...vals, date: afterAll }, 'date', inv.db) };
  vals = { ...vals, amount: '300', ...wiz.onchange({ ...vals, amount: '300' }, 'amount', inv.db) };
  vals = { ...vals, payment_difference_handling: 'reconcile', writeoff_account_id: writeoffAcc };
  const woField = wiz.fields.find((f) => f.name === 'writeoff_account_id');
  assert.equal(woField.invisible(vals), false);
  assert.equal(woField.required(vals), true);

  // Move date back to today -> installment mode reactivates, handling resets to 'open', write-off fields hide & are not required
  vals = { ...vals, date: today(), ...wiz.onchange({ ...vals, date: today() }, 'date', inv.db) };
  assert.equal(vals.payment_difference_handling, 'open');
  assert.equal(woField.invisible(vals), true);
  assert.equal(woField.required(vals), false);

  // Server-side guard: even if client submits stale payment_difference_handling: 'reconcile' in installment mode, later installments are NOT written off
  const res = registerPayment(inv.db, inv.move, {
    amount: '300',
    date: today(),
    journal_id: bankJournal.id,
    installments_mode: 'next',
    payment_difference_handling: 'reconcile',
    writeoff_account_id: writeoffAcc,
    writeoff_label: 'Should Not Write Off',
  });
  const afterPay = read(res.db, 'account.move', inv.id);
  assert.equal(residual(afterPay, res.db), 840, 'Later installment (798) + short diff (42) must stay open');
  assert.notEqual(afterPay.payment_state, 'paid');
  assert.equal(search(res.db, 'account.move').flatMap((m) => m.line_ids ?? []).some((l) => l.name === 'Should Not Write Off'), false);
});

test('FINDING 6: Legacy moves without display_type, product display_type on base lines, and hash chain verification', () => {
  let db = seed();
  const adminUser = { id: 1, login: 'admin', isAdmin: true };
  const incomeAcc = accountId(db, '400000', 1);
  const profitAcc = accountId(db, '450000', 1) ?? accountId(db, '400000', 1);
  const lossAcc = accountId(db, '690000', 1) ?? accountId(db, '680000', 1);
  const rounding = create(db, 'account.cash.rounding', {
    name: '0.05 Legacy Rounding',
    rounding: 0.05,
    rounding_method: 'HALF-UP',
    strategy: 'add_invoice_line',
    profit_account_id: profitAcc,
    loss_account_id: lossAcc,
  });
  db = write(rounding.db, 'res.company', 1, { invoice_cash_rounding_enabled: true });

  // 1. Legacy posted invoice (strip display_type from line_ids): resequence updates counterpart lines & Cash Rounding stays excluded from signedCompanyUntaxed
  const legacyDraft = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_cash_rounding_id: rounding.id,
    invoice_line_ids: [{ product_id: 1, name: 'Sales', account_id: incomeAcc, qty: 1, price_unit: 10.02, tax: 0, tax_ids: [] }],
  });
  const postedLegacy = postMove(legacyDraft.db, legacyDraft.id);
  const legacyBeforeStrip = read(postedLegacy, 'account.move', legacyDraft.id);
  const oldLegacyName = legacyBeforeStrip.name;
  const legacyDb = {
    ...postedLegacy,
    records: {
      ...postedLegacy.records,
      'account.move': postedLegacy.records['account.move'].map((m) => (m.id === legacyDraft.id
        ? {
            ...m,
            line_ids: (m.line_ids ?? []).map((line) => {
              const { display_type: _dt, ...rest } = line;
              return rest;
            }),
          }
        : m)),
    },
  };
  const legacyMove = read(legacyDb, 'account.move', legacyDraft.id);
  assert.ok(legacyMove.line_ids.every((l) => l.display_type == null));
  assert.equal(legacyMove.amount_untaxed_signed, 10.02, 'Legacy Cash Rounding line must be excluded from signedCompanyUntaxed');
  assert.equal(total(legacyMove, legacyDb), 10.00);

  const reseqLegacy = resequenceMoves(legacyDb, [legacyDraft.id], { first_name: 'INV/2098/00001', ordering: 'keep' }, adminUser).db;
  const syncedLegacy = applyDiff(legacyDb, diffDb(legacyDb, reseqLegacy), { user: adminUser, isAdmin: true });
  const legacyAfter = read(syncedLegacy, 'account.move', legacyDraft.id);
  assert.equal(legacyAfter.name, 'INV/2098/00001');
  assert.equal(legacyAfter.line_ids.filter((l) => l.name === 'INV/2098/00001').length, 1);
  assert.equal(legacyAfter.line_ids.some((l) => l.name === oldLegacyName), false);
  assert.equal(legacyAfter.line_ids.find((l) => l.account_id === incomeAcc).name, 'Sales');
  assert.equal(legacyAfter.line_ids.find((l) => l.name === 'Cash Rounding').credit, 0);

  // 2. New invoice whose single line label equals its invoice number keeps that label on resequence and has display_type 'product'
  const newDraft = create(syncedLegacy, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    invoice_line_ids: [{ product_id: 1, name: 'INV/2098/00005', account_id: incomeAcc, qty: 1, price_unit: 200, tax: 0, tax_ids: [] }],
  });
  let newDb = postMove(newDraft.db, newDraft.id);
  newDb = resequenceMoves(newDb, [newDraft.id], { first_name: 'INV/2098/00005', ordering: 'keep' }, adminUser).db;
  const newBefore = read(newDb, 'account.move', newDraft.id);
  const newBaseBefore = newBefore.line_ids.find((l) => l.invoice_sources?.length);
  assert.equal(newBaseBefore.display_type, 'product');
  assert.equal(newBaseBefore.name, 'INV/2098/00005');

  const newReseq = resequenceMoves(newDb, [newDraft.id], { first_name: 'INV/2098/00006', ordering: 'keep' }, adminUser).db;
  const newAfter = read(newReseq, 'account.move', newDraft.id);
  assert.equal(newAfter.line_ids.find((l) => l.display_type === 'payment_term').name, 'INV/2098/00006');
  const newBaseAfter = newAfter.line_ids.find((l) => l.display_type === 'product');
  assert.equal(newBaseAfter.name, 'INV/2098/00005');

  // 3. Hash chain: newly posted and sealed invoice (including version >= 5 where display_type is hashed) still verifies
  const sealDraft = create(newReseq, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 3,
    company_id: 1,
    invoice_date: today(),
    permit_no: 'PERMIT-001',
    invoice_line_ids: [{ product_id: 1, name: 'Sealed Item', account_id: incomeAcc, qty: 1, price_unit: 150, tax: 0, tax_ids: [] }],
  });
  const postedSeal = postMove(sealDraft.db, sealDraft.id);
  const sealMove = read(postedSeal, 'account.move', sealDraft.id);
  assert.equal(sealMove.line_ids.find((l) => l.invoice_sources?.length).display_type, 'product');
  const secured = secureEntries(postedSeal, { throughMoveId: sealDraft.id, moveIds: [sealDraft.id] });
  const securedMove = read(secured, 'account.move', sealDraft.id);
  assert.ok(securedMove.inalterable_hash);
  assert.equal(securedMove.inalterable_hash_version, 7);
  const check = checkInalterability(secured, { journalId: securedMove.journal_id, companyId: 1 });
  assert.equal(check.length, 1);
  assert.equal(check[0].status, 'ok');
});

function monthlyAsset(db, vals) {
  const accs = assetAccounts(db, 1);
  const made = create(db, 'account.asset', {
    ...accs, company_id: 1, prorata: true, salvage_value: 0, method: 'linear', method_period: '1', ...vals,
  });
  return { db: confirmAsset(made.db, read(made.db, 'account.asset', made.id)), id: made.id, accs, lossAcc: accountId(db, '680000', 1) };
}

const synced = (before, after) => applyDiff(before, diffDb(before, after), { isAdmin: false });

test('QODO R2-1: a whole-unit company currency quantizes the partial accrual to whole units', () => {
  const asset = monthlyAsset(seed(), { name: 'Yen Daily', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'daily_computation', original_value: 1000, method_number: 12 });
  const db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-02-28');
  const current = read(db, 'account.asset', asset.id);
  const fine = partialDepreciationCents(current, '2026-03-10');
  const whole = partialDepreciationCents(current, '2026-03-10', 100);
  assert.notEqual(fine % 100, 0);
  assert.equal(whole % 100, 0);
  assert.equal(whole, Math.round(fine / 100) * 100);
  assert.equal(assetStepCents(db, current), 1);
});

test('QODO R2-3: a daily linear asset disposed after its useful life ends but before the last posting date books the whole last installment', () => {
  const asset = monthlyAsset(seed(), { name: 'Daily Ends Early', acquisition_date: '2026-01-15', prorata_date: '2026-01-15', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-12-31');
  const last = read(db, 'account.asset', asset.id).depreciation_ids.find((l) => !l.posted);
  assert.equal(last.date, '2027-01-31');
  const disposed = disposeAsset(db, read(db, 'account.asset', asset.id), { date: '2027-01-20', lossAccountId: asset.lossAcc });
  const after = read(synced(db, disposed), 'account.asset', asset.id);
  assert.equal(after.depreciation_ids.find((l) => l.date === '2027-01-20').amount, last.amount);
  assert.equal(after.depreciation_ids.filter((l) => l.posted).reduce((sum, l) => sum + Math.round(l.amount * 100), 0), 120000);
});

test('QODO R2-4: a paused asset disposed on a pending board date dates its partial line at the pause date and syncs', () => {
  const asset = monthlyAsset(seed(), { name: 'Paused Board Date', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  const disposed = disposeAsset(db, read(db, 'account.asset', asset.id), { date: '2026-05-31', lossAccountId: asset.lossAcc });
  const after = read(synced(db, disposed), 'account.asset', asset.id);
  const partial = after.depreciation_ids.find((l) => l.posted && l.date === '2026-05-15');
  const mayLine = read(db, 'account.asset', asset.id).depreciation_ids.find((l) => l.date === '2026-05-31');
  assert.equal(partial.amount, Math.round(mayLine.amount * 100 * 15 / 31) / 100);
  assert.ok(!after.depreciation_ids.some((l) => l.date === '2026-05-31'));
});

test('QODO R2-2: resuming records the pause period, through sync too', () => {
  const asset = monthlyAsset(seed(), { name: 'Resume Sync', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'constant_periods', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  db = synced(db, resumeAsset(db, read(db, 'account.asset', asset.id), '2026-05-28'));
  assert.deepEqual(read(db, 'account.asset', asset.id).pause_intervals, [{ from: '2026-05-15', to: '2026-05-28' }]);
});

test('QODO R3-1: pause history cannot be written directly, locally or through sync', () => {
  const asset = monthlyAsset(seed(), { name: 'Guarded Pauses', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'constant_periods', original_value: 1200, method_number: 12 });
  const forged = { pause_intervals: [{ from: '2026-02-01', to: '2026-06-30' }] };
  assert.throws(() => write(asset.db, 'account.asset', asset.id, forged), /Pause history changes only by resuming the asset/);
  assert.throws(() => write(asset.db, 'account.asset', asset.id, { pause_intervals: 'oops' }), /Pause history/);
  const tampered = { ...asset.db, records: { ...asset.db.records, 'account.asset': asset.db.records['account.asset'].map((a) => (a.id === asset.id ? { ...a, ...forged } : a)) } };
  assert.throws(() => synced(asset.db, tampered));
});

test('QODO R3-2: the first active day after a fully paused 31-day month still accrues', () => {
  const asset = monthlyAsset(seed(), { name: 'May Paused', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'constant_periods', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = pauseAsset(db, read(db, 'account.asset', asset.id), '2026-04-30');
  db = resumeAsset(db, read(db, 'account.asset', asset.id), '2026-05-31');
  const resumed = read(db, 'account.asset', asset.id);
  assert.ok(partialDepreciationCents(resumed, '2026-06-01') > 0);
});

test('QODO R3-3: a paused asset whose pause date is now locked books its accrual on the open disposal date', () => {
  const asset = monthlyAsset(seed(), { name: 'Locked Pause', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  db = write(db, 'res.company', 1, { lock_date: '2026-05-31' });
  const disposed = disposeAsset(db, read(db, 'account.asset', asset.id), { date: '2026-06-15', lossAccountId: asset.lossAcc });
  const after = read(synced(db, disposed), 'account.asset', asset.id);
  const partial = after.depreciation_ids.find((l) => l.posted && l.date === '2026-06-15');
  assert.ok(partial && partial.amount > 0);
  assert.ok(!after.depreciation_ids.some((l) => l.date === '2026-05-15'));
});

test('QODO R3-4: resuming a daily linear asset shifts its installments without changing their amounts', () => {
  const asset = monthlyAsset(seed(), { name: 'Daily Resume', acquisition_date: '2026-01-15', prorata_date: '2026-01-15', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  const before = read(asset.db, 'account.asset', asset.id).depreciation_ids;
  const paused = pauseAsset(asset.db, read(asset.db, 'account.asset', asset.id), '2026-01-20');
  const resumed = read(resumeAsset(paused, read(paused, 'account.asset', asset.id), '2026-01-25'), 'account.asset', asset.id).depreciation_ids;
  assert.deepEqual(resumed.map((l) => l.amount), before.map((l) => l.amount));
  assert.deepEqual(resumed.map((l) => l.date), before.map((l) => addDays(l.date, 5)));
});

test('QODO R3-5: an earning end before the current period (revised schedule) does not cancel the disposal accrual', () => {
  const asset = {
    id: 1, state: 'open', method: 'linear', prorata: true, prorata_computation_type: 'daily_computation', method_number: 12, method_period: '1',
    acquisition_date: '2025-01-01', prorata_date: '2025-01-01', original_value: 3000, salvage_value: 0, already_depreciated: 0,
    depreciation_ids: [{ date: '2026-12-31', amount: 2000, posted: true }, { date: '2027-01-31', amount: 100, posted: false }, { date: '2027-12-31', amount: 900, posted: false }],
  };
  assert.equal(partialDepreciationCents(asset, '2027-01-15'), Math.round(10000 * 15 / 31));
});

test('QODO R4-1: a paused asset whose locked pause accrual lands on a pending installment date disposes and syncs', () => {
  const asset = monthlyAsset(seed(), { name: 'Locked Pause On Board Date', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  db = write(db, 'res.company', 1, { lock_date: '2026-05-31' });
  const pendingJune = read(db, 'account.asset', asset.id).depreciation_ids.find((l) => l.date === '2026-06-30');
  assert.ok(pendingJune && !pendingJune.posted);
  const disposed = disposeAsset(db, read(db, 'account.asset', asset.id), { date: '2026-06-30', lossAccountId: asset.lossAcc });
  const after = read(synced(db, disposed), 'account.asset', asset.id);
  const partial = after.depreciation_ids.find((l) => l.date === '2026-06-30');
  assert.ok(partial?.posted && partial.amount > 0);
  assert.equal(after.depreciation_ids.filter((l) => l.date === '2026-06-30').length, 1);
  assert.equal(Math.round(partial.amount * 100), partialDepreciationCents(read(db, 'account.asset', asset.id), '2026-06-30'));
});

test('QODO R4-2: a second pause cannot start before the previous resume, locally or by a direct write', () => {
  const asset = monthlyAsset(seed(), { name: 'Backdated Pause', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-10');
  db = resumeAsset(db, read(db, 'account.asset', asset.id), '2026-05-20');
  assert.throws(() => pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'), /Pause date cannot precede the last resume date/);
  assert.throws(() => write(db, 'account.asset', asset.id, { state: 'paused', pause_date: '2026-05-15' }), /Pause date cannot precede the last resume date/);
  // Pausing again on the resume day shares no paused days and is allowed.
  db = pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-20');
  db = resumeAsset(db, read(db, 'account.asset', asset.id), '2026-05-25');
  assert.deepEqual(read(db, 'account.asset', asset.id).pause_intervals, [{ from: '2026-05-10', to: '2026-05-20' }, { from: '2026-05-20', to: '2026-05-25' }]);
});

test('QODO R4-3: a resume written without shifting the board is rejected locally and through sync, a real resume still syncs', () => {
  const asset = monthlyAsset(seed(), { name: 'Stale Resume', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'constant_periods', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  const forged = { state: 'open', pause_date: null, pause_intervals: [{ from: '2026-05-15', to: '2026-05-28' }] };
  assert.throws(() => write(db, 'account.asset', asset.id, forged), /Pause history changes only by resuming the asset/);
  assert.throws(() => write(db, 'account.asset', asset.id, { state: 'open' }), /Pause history changes only by resuming the asset/);
  const tampered = { ...db, records: { ...db.records, 'account.asset': db.records['account.asset'].map((a) => (a.id === asset.id ? { ...a, ...forged } : a)) } };
  assert.throws(() => synced(db, tampered));
  const resumed = synced(db, resumeAsset(db, read(db, 'account.asset', asset.id), '2026-05-28'));
  assert.equal(read(resumed, 'account.asset', asset.id).state, 'open');
});

test('QODO R5-1: a paused asset is resumed before its depreciation is reversed, locally and through sync', () => {
  const asset = monthlyAsset(seed(), { name: 'Paused Reversal', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'constant_periods', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  const paused = read(db, 'account.asset', asset.id);
  const march = paused.depreciation_ids.find((l) => l.date === '2026-03-31');
  assert.throws(() => reverseDepreciation(db, read(db, 'account.move', march.move_id), { date: '2026-05-20' }), /Resume the asset before reversing its depreciation/);
  // An older client that still reverses it while paused sends the asset paused with a reopened installment: refused.
  const running = { ...db, records: { ...db.records, 'account.asset': db.records['account.asset'].map((a) => (a.id === asset.id ? { ...a, state: 'open' } : a)) } };
  const reopened = reverseDepreciation(running, read(running, 'account.move', march.move_id), { date: '2026-05-20' });
  const stillPaused = { ...reopened, records: { ...reopened.records, 'account.asset': reopened.records['account.asset'].map((a) => (a.id === asset.id ? { ...a, state: 'paused', pause_date: paused.pause_date } : a)) } };
  assert.throws(() => synced(db, stillPaused), /Posted depreciation lines cannot be modified/);
  assert.equal(read(db, 'account.asset', asset.id).depreciation_ids.find((l) => l.date === '2026-03-31').posted, true);
});

test('QODO R6-1: reversing a historical installment after a resume keeps its date and posts it again on that date', () => {
  const asset = monthlyAsset(seed(), { name: 'Resumed Reversal', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'constant_periods', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  db = synced(db, resumeAsset(db, read(db, 'account.asset', asset.id), '2026-06-14'));
  const march = read(db, 'account.asset', asset.id).depreciation_ids.find((l) => l.date === '2026-03-31');
  db = synced(db, reverseDepreciation(db, read(db, 'account.move', march.move_id), { date: '2026-06-20' }));
  const reopened = read(db, 'account.asset', asset.id);
  assert.equal(reopened.state, 'open');
  const dates = reopened.depreciation_ids.map((l) => l.date);
  assert.equal(new Set(dates).size, dates.length);
  assert.equal(reopened.depreciation_ids.find((l) => l.date === '2026-03-31').posted, false);
  db = synced(db, postDepreciation(db, reopened, '2026-06-30'));
  const reposted = read(db, 'account.asset', asset.id).depreciation_ids.find((l) => l.date === '2026-03-31');
  assert.equal(reposted.posted, true);
  assert.equal(read(db, 'account.move', reposted.move_id).date, '2026-03-31');
});

test('QODO R5-2: sync refuses a disposal partial row whose running balances disagree with the ledger', () => {
  const asset = monthlyAsset(seed(), { name: 'Partial Balances', acquisition_date: '2026-01-01', prorata_date: '2026-01-01', prorata_computation_type: 'daily_computation', original_value: 1200, method_number: 12 });
  let db = postDepreciation(asset.db, read(asset.db, 'account.asset', asset.id), '2026-04-30');
  db = synced(db, pauseAsset(db, read(db, 'account.asset', asset.id), '2026-05-15'));
  db = write(db, 'res.company', 1, { lock_date: '2026-05-31' });
  const disposed = disposeAsset(db, read(db, 'account.asset', asset.id), { date: '2026-06-30', lossAccountId: asset.lossAcc });
  const local = read(disposed, 'account.asset', asset.id).depreciation_ids.find((l) => l.date === '2026-06-30');
  const posted = read(db, 'account.asset', asset.id).depreciation_ids.filter((l) => l.posted).reduce((sum, l) => sum + Math.round(l.amount * 100), 0);
  assert.equal(Math.round(local.cumulated * 100), posted + Math.round(local.amount * 100));
  assert.equal(Math.round(local.remaining * 100), 120000 - posted - Math.round(local.amount * 100));
  assert.ok(synced(db, disposed));
  const tamper = (patch) => ({ ...disposed, records: { ...disposed.records, 'account.asset': disposed.records['account.asset'].map((a) => (a.id === asset.id
    ? { ...a, depreciation_ids: a.depreciation_ids.map((l) => (l.date === '2026-06-30' ? { ...l, ...patch } : l)) }
    : a)) } });
  assert.throws(() => synced(db, tamper({ cumulated: local.cumulated + 50 })));
  assert.throws(() => synced(db, tamper({ remaining: local.remaining - 50 })));
});

test('MEASURED Odoo 20: No Prorata disposal depreciates the period up to the disposal date, counted from the period start', () => {
  // sina1 2026-12-18: 12000, 3 x 12 months, No Prorata, acquired 2026-07-15 (Odoo prorata date 2026-01-01), board 4000 / year.
  // Disposed 2026-12-14: depreciation 4000 x (11 + 14/31) / 12 = 3817.20 on 2026-12-14, then loss 8182.80.
  const baseDb = seed();
  const accs = assetAccounts(baseDb, 1);
  const lossAcc = accountId(baseDb, '680000', 1);
  const made = create(baseDb, 'account.asset', {
    name: 'Desk No Prorata', company_id: 1, acquisition_date: '2026-07-15', prorata_computation_type: 'none',
    original_value: 12000, salvage_value: 0, method: 'linear', method_number: 3, method_period: '12', state: 'draft', ...accs,
  });
  const db = confirmAsset(made.db, read(made.db, 'account.asset', made.id));
  assert.deepEqual(read(db, 'account.asset', made.id).depreciation_ids.map((l) => [l.date, l.amount]), [['2026-12-31', 4000], ['2027-12-31', 4000], ['2028-12-31', 4000]]);
  const disposed = disposeAsset(db, read(db, 'account.asset', made.id), { date: '2026-12-14', lossAccountId: lossAcc });
  const asset = read(disposed, 'account.asset', made.id);
  assert.deepEqual(asset.depreciation_ids.map((l) => [l.date, l.amount, l.posted]), [['2026-12-14', 3817.2, true]]);
  const disposal = read(disposed, 'account.move', asset.disposal_move_id);
  assert.ok(disposal.line_ids.some((l) => l.account_id === accs.account_depreciation_id && l.debit === 3817.2));
  assert.ok(disposal.line_ids.some((l) => l.account_id === lossAcc && l.debit === 8182.8));
  assert.equal(read(applyDiff(db, diffDb(db, disposed), { isAdmin: false }), 'account.asset', made.id).state, 'close');
});

test('No Prorata: a resume that moves the first board line into the next month keeps the period start for a disposal', () => {
  // Monthly, acquired 2026-01-10 (No Prorata start 2026-01-01). Paused 01-15, resumed 01-20: the January line moves to 02-05.
  const baseDb = seed();
  const made = create(baseDb, 'account.asset', {
    name: 'Shifted No Prorata', company_id: 1, acquisition_date: '2026-01-10', prorata_computation_type: 'none',
    original_value: 1200, salvage_value: 0, method: 'linear', method_number: 12, method_period: '1', state: 'draft', ...assetAccounts(baseDb, 1),
  });
  let db = confirmAsset(made.db, read(made.db, 'account.asset', made.id));
  db = pauseAsset(db, read(db, 'account.asset', made.id), '2026-01-15');
  db = resumeAsset(db, read(db, 'account.asset', made.id), '2026-01-20');
  const resumed = read(db, 'account.asset', made.id);
  assert.equal(resumed.depreciation_ids[0].date, '2026-02-05');
  // Days earned in January count: the period still starts on 2026-01-01, not 2026-02-01.
  assert.ok(partialDepreciationCents(resumed, '2026-01-30') > 0);
});
