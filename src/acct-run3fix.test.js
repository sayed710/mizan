import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import './models/index.js';
import { apps, models } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { postMove, registerPayment } from './models/accounting.js';
import { accountId, reconciledJournalItems } from './models/ledger.js';
import { confirmAsset, disposeAsset, modifyAsset } from './models/assets.js';
import { addDays, today } from './models/common.js';
import { translate } from './i18n.js';
import { assetAccounts } from './test-support/asset-accounts.js';

const { wizardDefaults } = await import('./views/Wizard.jsx');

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
    ['in_refund', 'Refund'],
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

  // 1. Constant periods example: 12000, 3y, 2026-07-15, dispose 2026-12-14 -> dep 1666.67, loss 10333.33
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
  assert.equal(a1.depreciation_ids[0].amount, 1666.67);
  assert.equal(a1.depreciation_ids[0].posted, true);
  assert.ok(a1.cancelled_depreciation_ids.length > 0);
  const depMove1 = read(disp1, 'account.move', a1.depreciation_ids[0].move_id);
  assert.equal(depMove1.date, '2026-12-14');
  assert.ok(depMove1.line_ids.some((l) => l.account_id === accs.account_depreciation_expense_id && l.debit === 1666.67));
  const dispMove1 = read(disp1, 'account.move', a1.disposal_move_id);
  assert.ok(dispMove1.line_ids.some((l) => l.account_id === accs.account_depreciation_id && l.debit === 1666.67));
  assert.ok(dispMove1.line_ids.some((l) => l.account_id === lossAcc && l.debit === 10333.33));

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
  // Book value after 1666.67 depreciation = 10333.33; sell for 11000 -> gain 666.67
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
  assert.equal(aSold.depreciation_ids[0].amount, 1666.67);
  const soldMove = read(soldDb, 'account.move', aSold.disposal_move_id);
  assert.ok(soldMove.line_ids.some((l) => l.account_id === gainAcc && l.credit === 666.67));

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
