import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const { seed } = await import('./seed.js');
const { create, read, search, setAuthor, write } = await import('./orm.js');
const { setActor } = await import('./models/actor.js');
const { models } = await import('./models/index.js');
const { applyDiff, diffDb } = await import('./sync.js');
const { commit, getDb, initStore } = await import('./store.js');
const { createCompanyWithDefaultInvoiceJournals, withDefaultVat } = await import('./test-support/accounting-company.js');
const { createCompany } = await import('./models/company.js');
const { ensureTransferAccount, ensureBankSuspense, journalItems } = await import('./models/ledger.js');
const { ensureReturnTypes, generateReturns, resetReturnToDraft, reviewReturn, submitReturn, taxReturnReminderDeadline } = await import('./models/taxreturn.js');
const { payWithDiscount, postMove } = await import('./models/accounting.js');
const { postPayment } = await import('./models/pay.js');
const { automaticEntryDefaults, changePeriod, moveToAccount } = await import('./models/automaticEntry.js');
const { formatSepaBatchIdentifier, postBatch } = await import('./models/payments.js');
const { installCompanyChartTemplate } = await import('./models/chart-template.js');
const { accountCode } = await import('./models/account-company.js');
const { taxClosingMatchesReturn } = await import('./models/finance.js');
const { closeStatement } = await import('./models/bankstatement.js');
const { addDays, today } = await import('./models/common.js');
const { translate } = await import('./i18n.js');
const { Settings, validateCompanySettingWrite } = await import('./views/Settings.jsx');
const { JournalItems } = await import('./views/JournalItems.jsx');
const { changeFormValue } = await import('./views/formDefaults.js');
const { Navbar } = await import('./Navbar.jsx');
const { find, setupDom } = await import('./test-support/dom.js');

function makeAccount(db, companyId, code, name, account_type, extra = {}) {
  return create(db, 'account.account', {
    code,
    name,
    account_type,
    company_id: companyId,
    ...extra,
  });
}

function makeJournal(db, companyId, code, name, type = 'general', extra = {}) {
  return create(db, 'account.journal', {
    name,
    code,
    type,
    company_id: companyId,
    ...extra,
  });
}

function makeFiscalPosition(db, companyId, name, extra = {}) {
  return create(db, 'account.fiscal.position', {
    name,
    company_id: companyId,
    ...extra,
  });
}

function findAccounts(db, companyId) {
  const accounts = search(db, 'account.account').filter((a) => (a.company_id ?? 1) === companyId);
  return {
    income: accounts.find((a) => a.account_type === 'income'),
    expense: accounts.find((a) => a.account_type === 'expense'),
    cash: accounts.find((a) => a.account_type === 'asset_cash'),
    taxPayable: accounts.find((a) => a.code === '251000') || accounts.find((a) => a.account_type === 'liability_current'),
    taxReceivable: accounts.find((a) => a.code === '131000') || accounts.find((a) => a.account_type === 'asset_current'),
  };
}

function makePostedInvoice(db, companyId, moveType, { partnerId, termId, tax = 0, accountId, price = 1000, date = '2026-03-10' }) {
  const created = create(db, 'account.move', {
    move_type: moveType,
    company_id: companyId,
    partner_id: partnerId,
    invoice_date: date,
    date,
    ...(termId ? { invoice_payment_term_id: termId } : {}),
    invoice_line_ids: [
      {
        name: `${moveType} line`,
        account_id: accountId,
        qty: 1,
        price_unit: price,
        tax,
      },
    ],
  });
  return { db: postMove(created.db, created.id), id: created.id };
}

function patchCompanyInReplica(db, companyId, patch) {
  return {
    ...db,
    records: {
      ...db.records,
      'res.company': (db.records['res.company'] ?? []).map((c) => (c.id === companyId ? { ...c, ...patch } : c)),
    },
  };
}

// 1. Save, reload (ORM + sync), UI rendering in Settings.jsx, Arabic i18n, and dark-mode CSS safety
test('compset1: all 15 company settings save, reload, render in Settings.jsx, translate to Arabic, and have no hardcoded colors', async () => {
  let db = seed();
  const taxJ = makeJournal(db, 1, 'TXCL', 'Tax Closing Journal', 'general');
  db = taxJ.db;
  const autoJ = makeJournal(db, 1, 'AUTOJ', 'Automatic Entries Journal', 'general');
  db = autoJ.db;
  const prFp = makeFiscalPosition(db, 1, 'Receipt FP');
  db = prFp.db;
  const discIncAlloc = makeAccount(db, 1, '491010', 'Discount Income Allocation', 'income_other');
  db = discIncAlloc.db;
  const discExpAlloc = makeAccount(db, 1, '691010', 'Discount Expense Allocation', 'expense');
  db = discExpAlloc.db;
  const cashDiffInc = makeAccount(db, 1, '492010', 'Cash Difference Gain', 'income_other');
  db = cashDiffInc.db;
  const cashDiffExp = makeAccount(db, 1, '692010', 'Cash Difference Loss', 'expense');
  db = cashDiffExp.db;
  const expAccrual = makeAccount(db, 1, '219010', 'Accrued Expenses', 'liability_current');
  db = expAccrual.db;
  const revAccrual = makeAccount(db, 1, '119010', 'Accrued Revenue', 'asset_current');
  db = revAccrual.db;

  const patch = {
    account_return_reminder_day: 14,
    account_tax_return_journal_id: taxJ.id,
    account_purchase_receipt_fiscal_position_id: prFp.id,
    account_discount_income_allocation_id: discIncAlloc.id,
    account_discount_expense_allocation_id: discExpAlloc.id,
    automatic_entry_default_journal_id: autoJ.id,
    bank_account_code_prefix: '1020',
    cash_account_code_prefix: '1030',
    transfer_account_code_prefix: '1090',
    batch_payment_sequence_prefix: 'BP/2026/',
    default_cash_difference_income_account_id: cashDiffInc.id,
    default_cash_difference_expense_account_id: cashDiffExp.id,
    expense_accrual_account_id: expAccrual.id,
    revenue_accrual_account_id: revAccrual.id,
  };

  const compObj = read(db, 'res.company', 1);
  for (const [k, v] of Object.entries(patch)) {
    const err = validateCompanySettingWrite(db, compObj, { [k]: v });
    assert.equal(err, null, `Expected valid setting ${k}, got: ${err}`);
  }
  const replicaBefore = db;
  db = write(db, 'res.company', 1, patch);
  const diff = diffDb(replicaBefore, db);
  const reloaded = applyDiff(replicaBefore, diff, { isAdmin: true });
  const comp = read(reloaded, 'res.company', 1);

  for (const [k, v] of Object.entries(patch)) {
    assert.equal(comp[k], v, `${k} should survive write + diffDb/applyDiff reload`);
  }

  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => 'en', setItem: () => {}, removeItem: () => {} };
  try {
    await initStore();
    commit(reloaded);
    const markup = renderToStaticMarkup(React.createElement(Settings));
    assert.ok(markup.includes('BP/2026/'), 'Settings UI should render saved batch payment prefix');
    assert.ok(markup.includes('1020'), 'Settings UI should render saved bank prefix');
    assert.ok(markup.includes('1030'), 'Settings UI should render saved cash prefix');
    assert.ok(markup.includes('1090'), 'Settings UI should render saved transfer prefix');
    assert.ok(markup.includes('Tax Closing Journal'), 'Settings UI should render saved tax return journal option');
    assert.ok(markup.includes('Automatic Entries Journal'), 'Settings UI should render saved automatic entry journal option');
    assert.ok(markup.includes('Receipt FP'), 'Settings UI should render saved purchase receipt FP option');

    const newFields = [
      'account_return_reminder_day',
      'account_tax_return_journal_id',
      'account_purchase_receipt_fiscal_position_id',
      'account_discount_income_allocation_id',
      'account_discount_expense_allocation_id',
      'automatic_entry_default_journal_id',
      'bank_account_code_prefix',
      'cash_account_code_prefix',
      'transfer_account_code_prefix',
      'batch_payment_sequence_prefix',
      'default_cash_difference_income_account_id',
      'default_cash_difference_expense_account_id',
      'expense_accrual_account_id',
      'revenue_accrual_account_id',
    ];
    const companyFields = models['res.company'].fields;
    for (const fname of newFields) {
      assert.ok(markup.includes(`data-setting="${fname}"`), `Settings UI should render setting row for ${fname}`);
      const label = companyFields[fname]?.label;
      assert.ok(label, `Model field label missing for ${fname}`);
      const ar = translate(label, 'ar');
      assert.ok(ar && ar !== label && !ar.includes('?'), `Arabic translation missing/invalid for "${label}": ${ar}`);
    }

    assert.equal(validateCompanySettingWrite(getDb(), read(getDb(), 'res.company', 1), { account_return_reminder_day: 20 }), null);
    commit(write(getDb(), 'res.company', 1, { account_return_reminder_day: 20 }));
    assert.equal(read(getDb(), 'res.company', 1).account_return_reminder_day, 20);
    const updatedMarkup = renderToStaticMarkup(React.createElement(Settings));
    assert.ok(updatedMarkup.includes('value="20"'), 'Re-rendered Settings UI should reflect updated account_return_reminder_day');
  } finally {
    globalThis.localStorage = prevStorage;
  }

  const settingsSrc = readFileSync(new URL('./views/Settings.jsx', import.meta.url), 'utf8');
  const startIdx = settingsSrc.indexOf('account_return_reminder_day');
  const endIdx = settingsSrc.indexOf('batch_payment_sequence_prefix');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const blockSlice = settingsSrc.slice(Math.max(0, startIdx - 500), endIdx + 800);
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(/i.test(blockSlice), false, 'Settings UI additions must not use hardcoded colors');
});

// 2. Multi-company isolation + ORM & diffDb/applyDiff guard rejection + non-admin CONTROL_FIELDS
test('compset1: multi-company isolation and ORM + applyDiff rejection of foreign/invalid accounts & journals', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Beta Co', currency_id: 1 });
  db = c2.db;
  const c2Id = c2.id;

  const c1BankJ = search(db, 'account.journal').find((j) => (j.company_id ?? 1) === 1 && j.type === 'bank');
  const c1MiscJ = makeJournal(db, 1, 'C1GN', 'C1 General', 'general');
  db = c1MiscJ.db;
  const c2MiscJ = makeJournal(db, c2Id, 'C2GN', 'C2 General', 'general');
  db = c2MiscJ.db;

  const c1Inc = makeAccount(db, 1, '481001', 'C1 Inc', 'income_other');
  db = c1Inc.db;
  const c2Inc = makeAccount(db, c2Id, '481002', 'C2 Inc', 'income_other');
  db = c2Inc.db;
  const c2Exp = makeAccount(db, c2Id, '681002', 'C2 Exp', 'expense');
  db = c2Exp.db;
  const c2Liab = makeAccount(db, c2Id, '281002', 'C2 Liab', 'liability_current');
  db = c2Liab.db;
  const c2Asset = makeAccount(db, c2Id, '181002', 'C2 Asset', 'asset_current');
  db = c2Asset.db;
  const c2Fp = makeFiscalPosition(db, c2Id, 'C2 Only FP');
  db = c2Fp.db;

  // Independent settings per company
  db = write(db, 'res.company', 1, {
    account_return_reminder_day: 10,
    account_tax_return_journal_id: c1MiscJ.id,
    bank_account_code_prefix: '1018',
  });
  db = write(db, 'res.company', c2Id, {
    account_return_reminder_day: 25,
    account_tax_return_journal_id: c2MiscJ.id,
    bank_account_code_prefix: '1028',
  });
  assert.equal(read(db, 'res.company', 1).account_return_reminder_day, 10);
  assert.equal(read(db, 'res.company', c2Id).account_return_reminder_day, 25);
  assert.equal(read(db, 'res.company', 1).account_tax_return_journal_id, c1MiscJ.id);
  assert.equal(read(db, 'res.company', c2Id).account_tax_return_journal_id, c2MiscJ.id);

  // Reject foreign company records & invalid values in both UI, ORM and diffDb/applyDiff
  const invalidWrites = [
    { account_tax_return_journal_id: c2MiscJ.id },
    { account_tax_return_journal_id: c1BankJ.id },
    { automatic_entry_default_journal_id: c2MiscJ.id },
    { automatic_entry_default_journal_id: c1BankJ.id },
    { account_purchase_receipt_fiscal_position_id: c2Fp.id },
    { account_discount_income_allocation_id: c2Inc.id },
    { account_discount_expense_allocation_id: c2Exp.id },
    { default_cash_difference_income_account_id: c2Inc.id },
    { default_cash_difference_expense_account_id: c2Exp.id },
    { expense_accrual_account_id: c2Liab.id },
    { revenue_accrual_account_id: c2Asset.id },
    { account_return_reminder_day: 0 },
    { account_return_reminder_day: 29 },
    { bank_account_code_prefix: 'BAD PREFIX!' },
    { cash_account_code_prefix: '10 20' },
    { transfer_account_code_prefix: '10/20' },
    { batch_payment_sequence_prefix: '   ' },
    { batch_payment_sequence_prefix: 'P'.repeat(31) },
  ];

  const c1Obj = read(db, 'res.company', 1);
  for (const patch of invalidWrites) {
    assert.ok(validateCompanySettingWrite(db, c1Obj, patch), `UI validation should reject ${JSON.stringify(patch)}`);
    assert.throws(() => write(db, 'res.company', 1, patch), `ORM should reject ${JSON.stringify(patch)}`);

    const tampered = patchCompanyInReplica(db, 1, patch);
    const forgedDiff = diffDb(db, tampered);
    assert.throws(
      () => applyDiff(db, forgedDiff, { isAdmin: true }),
      `applyDiff should reject forged ${JSON.stringify(patch)}`
    );
  }

  // Non-admin CONTROL_FIELDS check: non-admin sync cannot mutate company settings directly
  const nonAdminTampered = patchCompanyInReplica(db, 1, { account_discount_income_allocation_id: c1Inc.id });
  const nonAdminDiff = diffDb(db, nonAdminTampered);
  assert.throws(
    () => applyDiff(db, nonAdminDiff, { isAdmin: false }),
    /Only administrators/i
  );

  // batch_payment_sequence_next_number is no longer on res.company
  assert.equal('batch_payment_sequence_next_number' in models['res.company'].fields, false);
});

// 3. Behavior 1: account_return_reminder_day
test('compset1: account_return_reminder_day drives tax return deadline & reminder activity when set, keeps type delay when empty', () => {
  let db = ensureReturnTypes(seed());
  const vatType1 = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1);
  assert.ok(vatType1);

  // Empty setting -> current behavior (period end + deadline_days_delay, no reminder activity)
  db = write(db, 'res.company', 1, { account_return_reminder_day: null });
  const beforeActivities = search(db, 'mail.activity').filter((a) => a.res_model === 'account.return').length;
  const resDefault = generateReturns(db, vatType1.id, { asOf: '2027-04-05' });
  db = resDefault.db;
  assert.ok(resDefault.created.length > 0);
  const firstDefaultId = typeof resDefault.created[0] === 'object' ? resDefault.created[0].id : resDefault.created[0];
  const firstDefault = read(db, 'account.return', firstDefaultId);
  assert.equal(firstDefault.date_deadline, addDays(firstDefault.date_to, vatType1.deadline_days_delay ?? 0));
  assert.equal(search(db, 'mail.activity').filter((a) => a.res_model === 'account.return').length, beforeActivities);

  // Create a second company with its own return type and account_return_reminder_day = 18
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'TaxReminderCo', currency_id: 1 });
  db = withDefaultVat(c2.db, c2.id);
  const accts2 = findAccounts(db, c2.id);
  const vatType2 = create(db, 'account.return.type', {
    name: 'VAT Return C2',
    code: 'vat_c2',
    company_id: c2.id,
    periodicity: vatType1.periodicity || 'monthly',
    deadline_days_delay: 10,
    tax_payable_account_id: accts2.taxPayable.id,
    tax_receivable_account_id: accts2.taxReceivable.id,
  });
  db = write(vatType2.db, 'res.company', c2.id, { account_return_reminder_day: 18 });
  const resSet = generateReturns(db, vatType2.id, { asOf: '2026-04-05' });
  db = resSet.db;
  assert.ok(resSet.created.length > 0);
  const retId = typeof resSet.created[0] === 'object' ? resSet.created[0].id : resSet.created[0];
  const ret = read(db, 'account.return', retId);
  const expectedDeadline = taxReturnReminderDeadline(ret.date_to, 18);
  assert.ok(expectedDeadline.endsWith('-18'));
  assert.equal(ret.date_deadline, expectedDeadline);

  const activities = search(db, 'mail.activity').filter(
    (a) => a.res_model === 'account.return' && a.res_id === ret.id
  );
  assert.equal(activities.length, 1);
  assert.equal(activities[0].date_deadline, expectedDeadline);
});

// 4. Behavior 2: account_tax_return_journal_id
test('compset1: account_tax_return_journal_id directs tax closing move when set, falls back to MISC when empty', () => {
  let db = ensureReturnTypes(seed());
  db = write(db, 'res.company', 1, { vat: 'EG-TAX-001', country: 'Egypt' });
  const vatType1 = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.name === 'VAT Return')
    || search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1);
  const partner = search(db, 'res.partner')[0];

  // Case A: empty setting -> uses MISC general journal
  const retRes1 = create(db, 'account.return', {
    name: 'VAT Empty Tax Journal',
    type_id: vatType1.id,
    company_id: 1,
    date_from: '2027-01-01',
    date_to: '2027-01-31',
  });
  db = retRes1.db;
  const accts1 = findAccounts(db, 1);
  const inv1 = makePostedInvoice(db, 1, 'out_invoice', {
    partnerId: partner.id,
    accountId: accts1.income.id,
    tax: 14,
    date: '2027-01-15',
  });
  db = reviewReturn(inv1.db, retRes1.id);
  db = submitReturn(db, retRes1.id);
  const submitted1 = read(db, 'account.return', retRes1.id);
  const closing1 = read(db, 'account.move', submitted1.closing_move_ids[0]);
  const miscJournal = search(db, 'account.journal').find((j) => (j.company_id ?? 1) === 1 && j.code === 'MISC');
  assert.equal(closing1.journal_id, miscJournal.id);

  // Case B: configured account_tax_return_journal_id on company 2
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'TaxJournalCo', currency_id: 1, vat: 'EG-TAX-002', country: 'Egypt' });
  db = withDefaultVat(c2.db, c2.id);
  const taxCloseJ = makeJournal(db, c2.id, 'TXR', 'Tax Return Journal C2', 'general');
  db = write(taxCloseJ.db, 'res.company', c2.id, { account_tax_return_journal_id: taxCloseJ.id });

  // Also check journal archive guard protects referenced tax return journal
  assert.throws(() => write(db, 'account.journal', taxCloseJ.id, { active: false }));

  const accts2 = findAccounts(db, c2.id);
  const vatType2 = create(db, 'account.return.type', {
    name: 'VAT Return TaxJ',
    code: 'vat_txj',
    company_id: c2.id,
    periodicity: 'monthly',
    tax_payable_account_id: accts2.taxPayable.id,
    tax_receivable_account_id: accts2.taxReceivable.id,
    payment_partner_id: partner.id,
  });
  const retRes2 = create(vatType2.db, 'account.return', {
    name: 'VAT Custom Tax Journal',
    type_id: vatType2.id,
    company_id: c2.id,
    date_from: '2027-02-01',
    date_to: '2027-02-28',
  });
  db = retRes2.db;
  const inv2 = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    accountId: accts2.income.id,
    tax: 14,
    date: '2027-02-15',
  });
  db = reviewReturn(inv2.db, retRes2.id);
  db = submitReturn(db, retRes2.id);
  const submitted2 = read(db, 'account.return', retRes2.id);
  const closing2 = read(db, 'account.move', submitted2.closing_move_ids[0]);
  assert.equal(closing2.journal_id, taxCloseJ.id);
});

// 5. Behavior 3: account_purchase_receipt_fiscal_position_id
test('compset1: account_purchase_receipt_fiscal_position_id defaults on in_receipt when set, leaves empty when unset', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'ReceiptFpCo', currency_id: 1 });
  db = c2.db;
  const receiptFp = makeFiscalPosition(db, c2.id, 'Purchase Receipt FP');
  db = receiptFp.db;
  const partner = create(db, 'res.partner', { name: 'Receipt Vendor', supplier_rank: 1, country_id: 1 });
  db = partner.db;

  // Empty setting -> in_receipt leaves fiscal_position_id unset
  const defEmpty = models['account.move'].createDefaults(db, { move_type: 'in_receipt', company_id: c2.id });
  assert.ok(!defEmpty.fiscal_position_id);
  const mvEmpty = create(db, 'account.move', {
    move_type: 'in_receipt',
    company_id: c2.id,
    partner_id: partner.id,
  });
  assert.ok(!read(mvEmpty.db, 'account.move', mvEmpty.id).fiscal_position_id);

  // Set -> createDefaults, create, and onchange apply account_purchase_receipt_fiscal_position_id to in_receipt only
  db = write(db, 'res.company', c2.id, {
    account_purchase_receipt_fiscal_position_id: receiptFp.id,
  });
  const defSet = models['account.move'].createDefaults(db, { move_type: 'in_receipt', company_id: c2.id });
  assert.equal(defSet.fiscal_position_id, receiptFp.id);

  const mvReceipt = create(db, 'account.move', {
    move_type: 'in_receipt',
    company_id: c2.id,
    partner_id: partner.id,
  });
  db = mvReceipt.db;
  assert.equal(read(db, 'account.move', mvReceipt.id).fiscal_position_id, receiptFp.id);

  const mvBill = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: c2.id,
    partner_id: partner.id,
  });
  assert.notEqual(read(mvBill.db, 'account.move', mvBill.id).fiscal_position_id, receiptFp.id);

  const oc = models['account.move'].onchange({
    move_type: 'in_receipt',
    company_id: c2.id,
    partner_id: partner.id,
  }, 'move_type', db);
  assert.equal(oc.fiscal_position_id, receiptFp.id);
});

// 6. Behavior 4: account_discount_income_allocation_id / account_discount_expense_allocation_id
test('compset1: discount allocation accounts apply to mixed/excluded terms while included & empty use gain/loss accounts', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'DiscAllocCo', currency_id: 1 });
  db = withDefaultVat(c2.db, c2.id);

  const expGainLoss = makeAccount(db, c2.id, '695100', 'EPD Loss', 'expense');
  db = expGainLoss.db;
  const incGainLoss = makeAccount(db, c2.id, '495100', 'EPD Gain', 'income_other');
  db = incGainLoss.db;
  const expAlloc = makeAccount(db, c2.id, '695200', 'EPD Exp Alloc', 'expense');
  db = expAlloc.db;
  const incAlloc = makeAccount(db, c2.id, '495200', 'EPD Inc Alloc', 'income_other');
  db = incAlloc.db;

  db = write(db, 'res.company', c2.id, {
    expense_early_payment_discount_account_id: expGainLoss.id,
    income_early_payment_discount_account_id: incGainLoss.id,
  });

  const accts = findAccounts(db, c2.id);
  const partner = search(db, 'res.partner')[0];

  const mkTerm = (d, comp, name) => create(d, 'account.payment.term', {
    name,
    early_discount: true,
    discount_percent: 2,
    discount_days: 10,
    discount_tax_computation: comp,
    line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }],
  });

  const tMixed = mkTerm(db, 'mixed', '2/10 Mixed');
  db = tMixed.db;
  const tExcl = mkTerm(db, 'excluded', '2/10 Excluded');
  db = tExcl.db;
  const tIncl = mkTerm(db, 'included', '2/10 Included');
  db = tIncl.db;

  // Empty allocation accounts -> mixed falls back to expense/income gain-loss accounts
  const invEmptyMixed = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    termId: tMixed.id,
    accountId: accts.income.id,
    price: 100,
    tax: 14,
    date: '2026-03-01',
  });
  db = payWithDiscount(invEmptyMixed.db, invEmptyMixed.id, 111.72, '2026-03-05');
  const entryEmpty = read(db, 'account.move', read(db, 'account.move', invEmptyMixed.id).payments.at(-1).move_id);
  assert.ok(entryEmpty.line_ids.some((l) => l.account_id === expGainLoss.id));

  // Set allocation accounts
  db = write(db, 'res.company', c2.id, {
    account_discount_expense_allocation_id: expAlloc.id,
    account_discount_income_allocation_id: incAlloc.id,
  });

  // Sales (out_invoice) with 'mixed' & 'excluded' -> income allocation account
  for (const termId of [tMixed.id, tExcl.id]) {
    const inv = makePostedInvoice(db, c2.id, 'out_invoice', {
      partnerId: partner.id,
      termId,
      accountId: accts.income.id,
      price: 100,
      tax: 14,
      date: '2026-03-01',
    });
    const payAmt = termId === tExcl.id ? 112 : 111.72;
    db = payWithDiscount(inv.db, inv.id, payAmt, '2026-03-05');
    const entry = read(db, 'account.move', read(db, 'account.move', inv.id).payments.at(-1).move_id);
    assert.ok(entry.line_ids.some((l) => l.account_id === incAlloc.id), 'out_invoice mixed/excluded should use income allocation');
  }

  // Purchase (in_invoice) with 'excluded' -> expense allocation account
  const billExcl = makePostedInvoice(db, c2.id, 'in_invoice', {
    partnerId: partner.id,
    termId: tExcl.id,
    accountId: accts.expense.id,
    price: 100,
    tax: 14,
    date: '2026-03-01',
  });
  db = payWithDiscount(billExcl.db, billExcl.id, 112, '2026-03-05');
  const billEntry = read(db, 'account.move', read(db, 'account.move', billExcl.id).payments.at(-1).move_id);
  assert.ok(billEntry.line_ids.some((l) => l.account_id === expAlloc.id), 'in_invoice excluded should use expense allocation');

  // 'included' ALWAYS keeps gain/loss accounts even when allocation accounts are set
  const invIncl = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    termId: tIncl.id,
    accountId: accts.income.id,
    price: 100,
    tax: 14,
    date: '2026-03-01',
  });
  db = payWithDiscount(invIncl.db, invIncl.id, 111.72, '2026-03-05');
  const inclEntry = read(db, 'account.move', read(db, 'account.move', invIncl.id).payments.at(-1).move_id);
  assert.ok(inclEntry.line_ids.some((l) => l.account_id === expGainLoss.id), 'included term must keep early-payment loss account');
});

// 7. Behavior 5 & 9: automatic_entry_default_journal_id & expense/revenue_accrual_account_id
test('compset1: automatic_entry_default_journal_id and expense/revenue accrual accounts drive automatic entries', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'AutoEntryCo', currency_id: 1 });
  db = c2.db;

  const autoJ = makeJournal(db, c2.id, 'AUTJ', 'Auto Entry Default', 'general');
  db = autoJ.db;
  const defExp = makeAccount(db, c2.id, '155100', 'Deferred Expense', 'asset_prepayments');
  db = defExp.db;
  const defRev = makeAccount(db, c2.id, '255100', 'Deferred Revenue', 'liability_current');
  db = defRev.db;
  const accExp = makeAccount(db, c2.id, '255200', 'Accrued Expense Acc', 'liability_current');
  db = accExp.db;
  const accRev = makeAccount(db, c2.id, '155200', 'Accrued Revenue Acc', 'asset_current');
  db = accRev.db;

  db = write(db, 'res.company', c2.id, {
    deferred_expense_account_id: defExp.id,
    deferred_revenue_account_id: defRev.id,
  });

  const accts = findAccounts(db, c2.id);
  const partner = search(db, 'res.partner')[0];
  const bill = makePostedInvoice(db, c2.id, 'in_invoice', {
    partnerId: partner.id,
    accountId: accts.expense.id,
    price: 600,
    date: '2026-05-10',
  });
  db = bill.db;
  const expLine = journalItems(db).find((l) => l.move_id === bill.id && l.account_id === accts.expense.id);
  assert.ok(expLine);

  const inv = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    accountId: accts.income.id,
    price: 800,
    date: '2026-05-10',
  });
  db = inv.db;
  const revLine = journalItems(db).find((l) => l.move_id === inv.id && l.account_id === accts.income.id);
  assert.ok(revLine);

  // Empty settings -> fallback journal (MISC) and deferred accounts even in accrual mode
  const miscJ = read(db, 'account.journal', read(db, 'res.company', c2.id).default_general_journal_id);
  const emptyDef = automaticEntryDefaults(db, [expLine], 'Change Period', { date: '2026-04-01' });
  assert.equal(emptyDef.journalId, miscJ.id);
  assert.equal(emptyDef.accountId, String(defExp.id));

  // Set automatic_entry_default_journal_id & accrual accounts
  db = write(db, 'res.company', c2.id, {
    automatic_entry_default_journal_id: autoJ.id,
    expense_accrual_account_id: accExp.id,
    revenue_accrual_account_id: accRev.id,
  });

  assert.throws(() => write(db, 'account.journal', autoJ.id, { active: false }));

  // Move to account uses automatic_entry_default_journal_id
  const moveDef = automaticEntryDefaults(db, [expLine], 'Move to Account');
  assert.equal(moveDef.journalId, autoJ.id);
  const targetExp = makeAccount(db, c2.id, '699100', 'Other Expense', 'expense');
  db = targetExp.db;
  db = moveToAccount(db, [expLine], {
    destinationAccountId: targetExp.id,
    date: '2026-05-15',
  });
  const moveEntry = search(db, 'account.move').find(
    (m) => m.company_id === c2.id && m.journal_id === autoJ.id && m.line_ids?.some((l) => l.account_id === targetExp.id)
  );
  assert.ok(moveEntry, 'moveToAccount must post into automatic_entry_default_journal_id');

  // Change period: target date < sourceDate (accrual) uses expense_accrual_account_id / revenue_accrual_account_id
  const expAccDef = automaticEntryDefaults(db, [expLine], 'Change Period', { date: '2026-04-01' });
  assert.equal(expAccDef.journalId, autoJ.id);
  assert.equal(expAccDef.accountId, String(accExp.id));

  const revAccDef = automaticEntryDefaults(db, [revLine], 'Change Period', { mode: 'accrual', date: '2026-04-01' });
  assert.equal(revAccDef.accountId, String(accRev.id));

  db = changePeriod(db, [expLine], {
    date: '2026-04-01',
    mode: 'accrual',
  });
  const accEntry = search(db, 'account.move').find(
    (m) => m.company_id === c2.id && m.journal_id === autoJ.id && m.line_ids?.some((l) => l.account_id === accExp.id)
  );
  assert.ok(accEntry, 'Accrual cut-off must book to expense_accrual_account_id on automatic_entry_default_journal_id');

  // Target date >= sourceDate (deferral) continues using deferred_expense_account_id / deferred_revenue_account_id
  const expDeferDef = automaticEntryDefaults(db, [expLine], 'Change Period', { date: '2026-07-01' });
  assert.equal(expDeferDef.accountId, String(defExp.id));
  const revDeferDef = automaticEntryDefaults(db, [revLine], 'Change Period', { date: '2026-07-01' });
  assert.equal(revDeferDef.accountId, String(defRev.id));
});

// 8. Behavior 6: bank_account_code_prefix, cash_account_code_prefix, transfer_account_code_prefix
test('compset1: bank, cash, and transfer account code prefixes create unique codes for new accounts without touching existing ones', () => {
  let db = seed();
  const c2 = createCompany(db, {
    name: 'PrefixCo',
    currency_id: 1,
    bank_account_code_prefix: '1020',
    cash_account_code_prefix: '1030',
    transfer_account_code_prefix: '1095',
  });
  db = c2.db;
  const c2Comp = read(db, 'res.company', c2.id);
  const c2Transfer = read(db, 'account.account', c2Comp.transfer_account_id);
  assert.ok(c2Transfer.code.startsWith('1095'), `New company transfer account should start with 1095, got ${c2Transfer.code}`);

  // Company 1 empty transfer_account_code_prefix falls back to default 101405 transfer account
  const c1Ensured = ensureTransferAccount(db, 1);
  db = c1Ensured.db;
  assert.equal(read(db, 'account.account', c1Ensured.id).code, '101405');
  const existingBankJ = search(db, 'account.journal').find((j) => (j.company_id ?? 1) === 1 && j.type === 'bank');
  const existingBankCode = read(db, 'account.account', existingBankJ.default_account_id).code;

  // On Company 2, creating new bank & cash journals without default_account_id auto-generates unique prefixed accounts
  const bj1 = create(db, 'account.journal', { name: 'Bank Pref 1', code: 'BP1', type: 'bank', company_id: c2.id });
  db = bj1.db;
  const bAcc1 = read(db, 'account.account', read(db, 'account.journal', bj1.id).default_account_id);
  assert.ok(bAcc1.code.startsWith('1020'));
  assert.equal(bAcc1.account_type, 'asset_cash');

  const bj2 = create(db, 'account.journal', { name: 'Bank Pref 2', code: 'BP2', type: 'bank', company_id: c2.id });
  db = bj2.db;
  const bAcc2 = read(db, 'account.account', read(db, 'account.journal', bj2.id).default_account_id);
  assert.ok(bAcc2.code.startsWith('1020'));
  assert.notEqual(bAcc2.code, bAcc1.code, 'Generated prefixed bank codes must be unique per company');

  const cj1 = create(db, 'account.journal', { name: 'Cash Pref 1', code: 'CP1', type: 'cash', company_id: c2.id });
  db = cj1.db;
  const cAcc1 = read(db, 'account.account', read(db, 'account.journal', cj1.id).default_account_id);
  assert.ok(cAcc1.code.startsWith('1030'));
  assert.equal(cAcc1.account_type, 'asset_cash');

  // ensureTransferAccount uses transfer_account_code_prefix when creating missing transfer account
  db = write(db, 'res.company', c2.id, { transfer_account_id: false });
  const ensured = ensureTransferAccount(db, c2.id);
  db = ensured.db;
  const newTransfer = read(db, 'account.account', ensured.id);
  assert.ok(newTransfer.code.startsWith('1095'));
  assert.notEqual(newTransfer.code, c2Transfer.code);

  // Company 1's existing account code remained unchanged even after updating prefix
  db = write(db, 'res.company', 1, { bank_account_code_prefix: '1088' });
  assert.equal(read(db, 'account.account', existingBankJ.default_account_id).code, existingBankCode);
});

// 9. Behavior 7: batch_payment_sequence_prefix (per-company sequence without mutable company counter)
test('compset1: batch payment sequence prefix numbers new batches per company and survives non-admin applyDiff without company writes', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'BatchSeqCo', currency_id: 1 });
  db = c2.db;
  const bankJ = search(db, 'account.journal').find((j) => j.company_id === c2.id && j.type === 'bank');
  const partner = search(db, 'res.partner')[0];

  const makeInboundPayment = (d, amount, companyId = c2.id, journalId = bankJ.id) => {
    const p = create(d, 'account.payment', {
      state: 'draft',
      payment_type: 'inbound',
      partner_type: 'customer',
      partner_id: partner.id,
      amount,
      date: '2026-04-10',
      journal_id: journalId,
      company_id: companyId,
    });
    return { db: postPayment(p.db, read(p.db, 'account.payment', p.id)), id: p.id };
  };

  // Empty settings -> fallback BATCH-IN/00001
  const p1 = makeInboundPayment(db, 100);
  db = p1.db;
  const b1 = create(db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'inbound',
    company_id: c2.id,
    amount: 100,
    lines: [{ payment_id: p1.id, amount: 100 }],
  });
  db = postBatch(b1.db, read(b1.db, 'account.batch.payment', b1.id));
  assert.equal(read(db, 'account.batch.payment', b1.id).name, 'BATCH-IN/00001');

  // Set custom prefix on Company 2
  db = write(db, 'res.company', c2.id, {
    batch_payment_sequence_prefix: 'BP-C2/',
  });

  const p2 = makeInboundPayment(db, 200);
  db = p2.db;
  const b2 = create(db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'inbound',
    company_id: c2.id,
    amount: 200,
    lines: [{ payment_id: p2.id, amount: 200 }],
  });
  db = b2.db;

  const clientBefore = db;
  db = postBatch(db, read(db, 'account.batch.payment', b2.id));
  assert.equal(read(db, 'account.batch.payment', b2.id).name, 'BP-C2/00001');

  // Sync from a non-admin client writes no res.company fields and succeeds cleanly
  const diff = diffDb(clientBefore, db);
  assert.equal(diff.upserts['res.company'], undefined, 'postBatch must not mutate res.company');
  const serverAfter = applyDiff(clientBefore, diff, { isAdmin: false });
  assert.equal(read(serverAfter, 'account.batch.payment', b2.id).name, 'BP-C2/00001');

  // Next batch gets 00002
  const p3 = makeInboundPayment(serverAfter, 300);
  const b3 = create(p3.db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'inbound',
    company_id: c2.id,
    amount: 300,
    lines: [{ payment_id: p3.id, amount: 300 }],
  });
  const after3 = postBatch(b3.db, read(b3.db, 'account.batch.payment', b3.id));
  assert.equal(read(after3, 'account.batch.payment', b3.id).name, 'BP-C2/00002');
});

// 10. Behavior 8: default_cash_difference_income_account_id / default_cash_difference_expense_account_id
test('compset1: default cash difference accounts copy to new cash journals and book statement differences', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'CashDiffCo', currency_id: 1 });
  db = c2.db;

  // Empty settings -> cash journal defaults leave profit/loss undefined
  const emptyDef = models['account.journal'].createDefaults(db, { type: 'cash', company_id: c2.id });
  assert.equal(emptyDef.profit_account_id, undefined);
  assert.equal(emptyDef.loss_account_id, undefined);

  const cashGain = makeAccount(db, c2.id, '493100', 'Cash Over Gain', 'income_other');
  db = cashGain.db;
  const cashLoss = makeAccount(db, c2.id, '693100', 'Cash Short Loss', 'expense');
  db = cashLoss.db;
  db = write(db, 'res.company', c2.id, {
    default_cash_difference_income_account_id: cashGain.id,
    default_cash_difference_expense_account_id: cashLoss.id,
  });

  // New cash journal defaults and onchange copy cash difference accounts
  const cashDef = models['account.journal'].createDefaults(db, { type: 'cash', company_id: c2.id });
  assert.equal(cashDef.profit_account_id, cashGain.id);
  assert.equal(cashDef.loss_account_id, cashLoss.id);

  const ocCash = models['account.journal'].onchange({ type: 'cash', company_id: c2.id }, 'type', db);
  assert.equal(ocCash.profit_account_id, cashGain.id);
  assert.equal(ocCash.loss_account_id, cashLoss.id);

  // Bank journal does NOT copy cash difference defaults
  const bankDef = models['account.journal'].createDefaults(db, { type: 'bank', company_id: c2.id });
  assert.equal(bankDef.profit_account_id, undefined);
  assert.equal(bankDef.loss_account_id, undefined);

  // Create cash journal and close a bank statement with cash surplus -> books to cashGain
  const cashAcc = makeAccount(db, c2.id, '101577', 'Till Cash', 'asset_cash');
  db = cashAcc.db;
  const suspense = ensureBankSuspense(db, c2.id);
  db = suspense.db;
  const cj = create(db, 'account.journal', {
    name: 'Till Register',
    code: 'TILL',
    type: 'cash',
    default_account_id: cashAcc.id,
    suspense_account_id: suspense.id,
    company_id: c2.id,
  });
  db = cj.db;
  assert.equal(read(db, 'account.journal', cj.id).profit_account_id, cashGain.id);
  assert.equal(read(db, 'account.journal', cj.id).loss_account_id, cashLoss.id);

  const stmt = create(db, 'account.bank.statement', {
    name: 'TILL/2026/01',
    journal_id: cj.id,
    company_id: c2.id,
    date: '2026-04-12',
    balance_start: 100,
    balance_end_real: 125,
    line_ids: [],
  });
  db = closeStatement(stmt.db, stmt.id);
  const diffMove = search(db, 'account.move').find(
    (m) => m.company_id === c2.id && m.line_ids?.some((l) => l.account_id === cashGain.id)
  );
  assert.ok(diffMove, 'Closing statement with count difference should book to default cash difference income account');
});

// --- Regression tests for all 15 PR #377 review findings ---

// Finding 1: Unverified batches cannot bypass posted payment checks or mutate company counters
test('finding 1: unverified non-SEPA batch posting without posted payments is rejected via diffDb+applyDiff and never touches res.company', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'BatchGuardCo', currency_id: 1 });
  db = write(c2.db, 'res.company', c2.id, { batch_payment_sequence_prefix: 'BG/' });
  const bankJ = search(db, 'account.journal').find((j) => j.company_id === c2.id && j.type === 'bank');
  const partner = search(db, 'res.partner')[0];
  const accts = findAccounts(db, c2.id);
  const inv = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    accountId: accts.income.id,
    price: 100,
    date: '2026-04-10',
  });
  db = inv.db;

  const draft = create(db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'inbound',
    company_id: c2.id,
    lines: [{ move_id: inv.id, amount: 100 }],
  });
  db = draft.db;

  // Forged draft -> posted without creating/linking posted payment
  const forgedNoPay = {
    ...db,
    records: {
      ...db.records,
      'account.batch.payment': db.records['account.batch.payment'].map((b) => (
        b.id === draft.id ? { ...b, state: 'posted', name: 'BG/00001' } : b
      )),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, forgedNoPay), { isAdmin: false }),
    /posted payments matching/i,
  );

  // Forged draft -> posted with a draft (unposted) payment
  const draftPay = create(db, 'account.payment', {
    state: 'draft',
    payment_type: 'inbound',
    partner_type: 'customer',
    partner_id: partner.id,
    amount: 100,
    date: '2026-04-10',
    journal_id: bankJ.id,
    company_id: c2.id,
  });
  const forgedDraftPay = {
    ...draftPay.db,
    records: {
      ...draftPay.db.records,
      'account.batch.payment': draftPay.db.records['account.batch.payment'].map((b) => (
        b.id === draft.id ? { ...b, state: 'posted', name: 'BG/00001', lines: [{ payment_id: draftPay.id, amount: 100 }] } : b
      )),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, forgedDraftPay), { isAdmin: false }),
    /posted payments matching/i,
  );

  // Legitimate posting touches no res.company record
  const posted = postBatch(db, read(db, 'account.batch.payment', draft.id));
  const diff = diffDb(db, posted);
  assert.equal(diff.upserts['res.company'], undefined);
  const synced = applyDiff(db, diff, { isAdmin: false });
  assert.equal(read(synced, 'account.batch.payment', draft.id).name, 'BG/00001');
});

// Finding 2 & 13: Concurrent batch postings from same snapshot + multiple offline batches + cross-company same prefix
test('finding 2 & 13: concurrent non-admin batch postings from the same snapshot and multi-batch non-admin syncs succeed with per-company unique numbers', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'ConcCo', currency_id: 1 });
  db = write(c2.db, 'res.company', c2.id, { batch_payment_sequence_prefix: 'CONC/' });
  db = write(db, 'res.company', 1, { batch_payment_sequence_prefix: 'CONC/' });
  const bankJ1 = search(db, 'account.journal').find((j) => (j.company_id ?? 1) === 1 && j.type === 'bank');
  const bankJ2 = search(db, 'account.journal').find((j) => j.company_id === c2.id && j.type === 'bank');
  const partner = search(db, 'res.partner')[0];

  const mkPay = (d, companyId, journalId, amount) => {
    const p = create(d, 'account.payment', {
      state: 'draft',
      payment_type: 'inbound',
      partner_type: 'customer',
      partner_id: partner.id,
      amount,
      date: '2026-04-10',
      journal_id: journalId,
      company_id: companyId,
    });
    return { db: postPayment(p.db, read(p.db, 'account.payment', p.id)), id: p.id };
  };

  // Two drafts in Company 2 on the shared snapshot S0 (plus one in Company 1 with same prefix)
  const pA = mkPay(db, c2.id, bankJ2.id, 100);
  const pB = mkPay(pA.db, c2.id, bankJ2.id, 200);
  const pC = mkPay(pB.db, c2.id, bankJ2.id, 300);
  const pD1 = mkPay(pC.db, 1, bankJ1.id, 400);
  db = pD1.db;

  const bA = create(db, 'account.batch.payment', {
    journal_id: bankJ2.id,
    batch_type: 'inbound',
    company_id: c2.id,
    lines: [{ payment_id: pA.id, amount: 100 }],
  });
  const bB = create(bA.db, 'account.batch.payment', {
    journal_id: bankJ2.id,
    batch_type: 'inbound',
    company_id: c2.id,
    lines: [{ payment_id: pB.id, amount: 200 }],
  });
  const bC = create(bB.db, 'account.batch.payment', {
    journal_id: bankJ2.id,
    batch_type: 'inbound',
    company_id: c2.id,
    lines: [{ payment_id: pC.id, amount: 300 }],
  });
  const bD1 = create(bC.db, 'account.batch.payment', {
    journal_id: bankJ1.id,
    batch_type: 'inbound',
    company_id: 1,
    lines: [{ payment_id: pD1.id, amount: 400 }],
  });
  const s0 = bD1.db;

  // Staff 1 posts bA from s0 -> CONC/00001
  const client1 = postBatch(s0, read(s0, 'account.batch.payment', bA.id));
  assert.equal(read(client1, 'account.batch.payment', bA.id).name, 'CONC/00001');

  // Staff 2 posts TWO batches (bB and bC) from the SAME snapshot s0 -> CONC/00001 and CONC/00002
  let client2 = postBatch(s0, read(s0, 'account.batch.payment', bB.id));
  client2 = postBatch(client2, read(client2, 'account.batch.payment', bC.id));
  assert.equal(read(client2, 'account.batch.payment', bB.id).name, 'CONC/00001');
  assert.equal(read(client2, 'account.batch.payment', bC.id).name, 'CONC/00002');

  // Sync Staff 1 then Staff 2 as non-admin: both succeed, bB renumbered to CONC/00002, bC to CONC/00003
  let server = applyDiff(s0, diffDb(s0, client1), { isAdmin: false });
  server = applyDiff(server, diffDb(s0, client2), { isAdmin: false });
  assert.equal(read(server, 'account.batch.payment', bA.id).name, 'CONC/00001');
  assert.equal(read(server, 'account.batch.payment', bB.id).name, 'CONC/00002');
  assert.equal(read(server, 'account.batch.payment', bC.id).name, 'CONC/00003');

  // Company 1 using the same prefix 'CONC/' still gets its own CONC/00001 without colliding with Company 2
  const clientCo1 = postBatch(server, read(server, 'account.batch.payment', bD1.id));
  const serverWithCo1 = applyDiff(server, diffDb(server, clientCo1), { isAdmin: false });
  assert.equal(read(serverWithCo1, 'account.batch.payment', bD1.id).name, 'CONC/00001');

  // Batch guard rejects duplicate custom reference in the same company and mismatched prefix from 'New'
  const pExtra = mkPay(serverWithCo1, c2.id, bankJ2.id, 50);
  const bDup = create(pExtra.db, 'account.batch.payment', {
    name: 'CUSTOM-DUP',
    journal_id: bankJ2.id,
    batch_type: 'inbound',
    company_id: c2.id,
    lines: [{ payment_id: pExtra.id, amount: 50 }],
  });
  const bDupPosted = postBatch(bDup.db, read(bDup.db, 'account.batch.payment', bDup.id));
  const pExtra2 = mkPay(bDupPosted, c2.id, bankJ2.id, 60);
  assert.throws(
    () => create(pExtra2.db, 'account.batch.payment', {
      name: 'CUSTOM-DUP',
      journal_id: bankJ2.id,
      batch_type: 'inbound',
      company_id: c2.id,
      lines: [{ payment_id: pExtra2.id, amount: 60 }],
    }),
    /unique per company/i,
  );

  const bWrongPrefix = create(pExtra2.db, 'account.batch.payment', {
    journal_id: bankJ2.id,
    batch_type: 'inbound',
    company_id: c2.id,
    lines: [{ payment_id: pExtra2.id, amount: 60 }],
  });
  const forgedWrongPrefix = {
    ...bWrongPrefix.db,
    records: {
      ...bWrongPrefix.db.records,
      'account.batch.payment': bWrongPrefix.db.records['account.batch.payment'].map((b) => (
        b.id === bWrongPrefix.id ? { ...b, state: 'posted', name: 'WRONG/00001' } : b
      )),
    },
  };
  assert.throws(
    () => applyDiff(bWrongPrefix.db, diffDb(bWrongPrefix.db, forgedWrongPrefix), { isAdmin: false }),
    /sequence prefix/i,
  );
});

// Finding 3: Prefix boundary (30 chars ok, 31 rejected) and 5->6 digit rollover on SEPA bank batch
test('finding 3: batch prefix validates 30-char boundary and SEPA bank batch succeeds across 99999 -> 100000 rollover', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const sepa = search(db, 'account.payment.method').find((m) => m.code === 'sepa_ct' && m.payment_type === 'outbound');
  const bankJ = search(db, 'account.journal').find((j) => (j.company_id ?? 1) === 1 && j.type === 'bank');
  const partner = search(db, 'res.partner')[0];

  const prefix30 = 'A'.repeat(29) + '/'; // 30 chars
  const prefix31 = 'A'.repeat(30) + '/'; // 31 chars

  // 31 chars rejected in UI, ORM, and applyDiff
  assert.ok(validateCompanySettingWrite(db, read(db, 'res.company', 1), { batch_payment_sequence_prefix: prefix31 }));
  assert.throws(() => write(db, 'res.company', 1, { batch_payment_sequence_prefix: prefix31 }), /exceed 30 characters/i);
  assert.throws(
    () => applyDiff(db, diffDb(db, patchCompanyInReplica(db, 1, { batch_payment_sequence_prefix: prefix31 })), { isAdmin: true }),
    /exceed 30 characters/i,
  );

  // 30 chars accepted
  assert.equal(validateCompanySettingWrite(db, read(db, 'res.company', 1), { batch_payment_sequence_prefix: prefix30 }), null);
  db = write(db, 'res.company', 1, { currency_id: eur.id, batch_payment_sequence_prefix: prefix30 });

  const debtorPartnerId = read(db, 'res.company', 1).partner_id;
  const debtorBank = create(db, 'res.partner.bank', { account_number: 'DE89370400440532013000', bank_bic: 'COBADEFFXXX', partner_id: debtorPartnerId, company_id: 1 });
  const vendorBank = create(debtorBank.db, 'res.partner.bank', { account_number: 'FR7630006000011234567890189', partner_id: partner.id, allow_out_payment: true });
  db = write(vendorBank.db, 'account.journal', bankJ.id, { bank_account_id: debtorBank.id, currency_id: eur.id });
  const methodLine = create(db, 'account.payment.method.line', { name: 'SEPA Credit Transfer', journal_id: bankJ.id, payment_method_id: sepa.id, sequence: 99 });
  db = methodLine.db;

  const mkSepaPay = (d, amt) => {
    const p = create(d, 'account.payment', {
      state: 'draft',
      payment_type: 'outbound',
      partner_type: 'supplier',
      partner_id: partner.id,
      partner_bank_id: vendorBank.id,
      payment_method_line_id: methodLine.id,
      amount: amt,
      currency_id: eur.id,
      date: today(),
      journal_id: bankJ.id,
      company_id: 1,
    });
    return { db: postPayment(p.db, read(p.db, 'account.payment', p.id)), id: p.id };
  };

  // Seed a historical batch at 99998 so next is 99999 (35 chars = boundary) and following is 100000 (36 chars = rollover)
  const pSeed = mkSepaPay(db, 10);
  const bSeed = create(pSeed.db, 'account.batch.payment', {
    name: `${prefix30}99998`,
    batch_type: 'outbound',
    journal_id: bankJ.id,
    payment_method_id: sepa.id,
    company_id: 1,
    lines: [{ payment_id: pSeed.id, amount: 10 }],
  });
  db = postBatch(bSeed.db, read(bSeed.db, 'account.batch.payment', bSeed.id));

  const p99 = mkSepaPay(db, 20);
  const b99 = create(p99.db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'outbound',
    payment_method_id: sepa.id,
    company_id: 1,
    lines: [{ payment_id: p99.id, amount: 20 }],
  });
  db = postBatch(b99.db, read(b99.db, 'account.batch.payment', b99.id));
  const rec99 = read(db, 'account.batch.payment', b99.id);
  assert.equal(rec99.name, `${prefix30}99999`);
  assert.equal(rec99.name.length, 35);
  assert.match(rec99.sepa_file, new RegExp(`<MsgId>${rec99.name}</MsgId>`));

  // Digit rollover: 100000 produces 36-char batch name, SEPA identifier stays <= 35 chars and passes guard + sync
  const p100 = mkSepaPay(db, 30);
  const b100 = create(p100.db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'outbound',
    payment_method_id: sepa.id,
    company_id: 1,
    lines: [{ payment_id: p100.id, amount: 30 }],
  });
  const before100 = b100.db;
  const after100 = postBatch(before100, read(before100, 'account.batch.payment', b100.id));
  const rec100 = read(after100, 'account.batch.payment', b100.id);
  assert.equal(rec100.name, `${prefix30}100000`);
  assert.equal(rec100.name.length, 36);
  const boundedId = formatSepaBatchIdentifier(rec100);
  assert.ok(boundedId.length <= 35 && boundedId !== rec99.name);
  assert.match(rec100.sepa_file, new RegExp(`<MsgId>${boundedId}</MsgId>`));

  const synced100 = applyDiff(before100, diffDb(before100, after100), { isAdmin: false });
  assert.equal(read(synced100, 'account.batch.payment', b100.id).state, 'posted');
});

// Finding 4: Package switch reuses existing prefixed liquidity accounts without creating extra unprefixed ones
test('finding 4: switching localization packages reuses existing prefixed bank and cash accounts without creating duplicates', () => {
  let db = seed();
  const c2 = createCompany(db, {
    name: 'SwitchPrefCo',
    currency_id: 1,
    bank_account_code_prefix: '1025',
    cash_account_code_prefix: '1035',
  });
  db = c2.db;
  const c2Id = c2.id;

  const liquidityBefore = search(db, 'account.account').filter((a) => a.company_id === c2Id && a.account_type === 'asset_cash');
  assert.equal(liquidityBefore.length, 2);
  const bankJBefore = search(db, 'account.journal').find((j) => j.company_id === c2Id && j.code === 'BNK1');
  const cashJBefore = search(db, 'account.journal').find((j) => j.company_id === c2Id && j.code === 'CSH1');
  assert.ok(read(db, 'account.account', bankJBefore.default_account_id).code.startsWith('1025'));
  assert.ok(read(db, 'account.account', cashJBefore.default_account_id).code.startsWith('1035'));

  db = installCompanyChartTemplate(db, c2Id, 'sa').db;
  db = installCompanyChartTemplate(db, c2Id, 'generic_coa').db;

  const liquidityAfter = search(db, 'account.account').filter((a) => a.company_id === c2Id && a.account_type === 'asset_cash');
  assert.equal(liquidityAfter.length, 2, 'Switching chart packages must not create extra unprefixed bank/cash accounts');
  assert.equal(search(db, 'account.journal').find((j) => j.company_id === c2Id && j.code === 'BNK1').default_account_id, bankJBefore.default_account_id);
  assert.equal(search(db, 'account.journal').find((j) => j.company_id === c2Id && j.code === 'CSH1').default_account_id, cashJBefore.default_account_id);
});

// Finding 5: Settings UI exposes admin-only Provision Transfer Account using transfer_account_code_prefix
test('finding 5: Settings Provision Transfer Account action provisions missing/invalid transfer account with saved prefix and preserves valid ones', async () => {
  const { makeEl } = setupDom();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => 'en', setItem: () => {}, removeItem: () => {} };
  const { createRoot } = await import('react-dom/client');
  await initStore();
  let db = seed();
  const c2 = createCompany(db, { name: 'TransferRepairCo', currency_id: 1 });
  db = c2.db;
  const origTransferId = read(db, 'res.company', c2.id).transfer_account_id;
  // Clear transfer account and set custom prefix
  db = write(db, 'res.company', c2.id, {
    transfer_account_id: null,
    transfer_account_code_prefix: '1092',
  });
  db = { ...db, settings: { ...db.settings, current_company_id: c2.id, allowed_company_ids: [1, c2.id] } };

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  const prevFetch = globalThis.fetch;
  const prevInterval = globalThis.setInterval;
  const jsonReply = (body) => ({
    ok: true,
    status: 200,
    headers: { get: (h) => ({ 'content-type': 'application/json', etag: '"1"' })[h.toLowerCase()] ?? null },
    json: async () => body,
  });

  try {
    // Non-admin in server mode sees the Provision Transfer Account button disabled
    globalThis.setInterval = () => 0;
    globalThis.fetch = async (path) => jsonReply(
      path === '/api/session'
        ? { id: 2, login: 'staff', name: 'Staff', isAdmin: false, apps: ['accounting'] }
        : path === '/api/db'
          ? db
          : [],
    );
    await React.act(async () => initStore());
    await React.act(async () => root.render(React.createElement(Settings)));
    const nonAdminBtn = find(host, (n) => props(n)?.id === 'provision_transfer_account');
    assert.ok(nonAdminBtn);
    assert.equal(props(nonAdminBtn).disabled, true, 'Non-admin cannot trigger Provision Transfer Account');

    // Switch back to local/admin mode to execute provisioning via Settings
    globalThis.fetch = prevFetch;
    setActor(null);
    setAuthor('Admin');
    await React.act(async () => initStore());
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(Settings));
    });
    const btn = find(host, (n) => props(n)?.id === 'provision_transfer_account');
    assert.ok(btn, 'Provision Transfer Account button should render');
    assert.equal(props(btn).disabled, false, 'Button is enabled for admin when transfer account is missing');

    await React.act(async () => {
      props(btn).onClick();
    });

    const updatedComp = read(getDb(), 'res.company', c2.id);
    assert.ok(updatedComp.transfer_account_id, 'Transfer account should be provisioned');
    const createdAcc = read(getDb(), 'account.account', updatedComp.transfer_account_id);
    assert.ok(createdAcc.code.startsWith('1092'), `Provisioned code ${createdAcc.code} should start with 1092`);

    // Button becomes disabled once valid transfer account exists, and calling ensureTransferAccount preserves it
    const btnAfter = find(host, (n) => props(n)?.id === 'provision_transfer_account');
    assert.equal(props(btnAfter).disabled, true);
    const preserved = ensureTransferAccount(getDb(), c2.id);
    assert.equal(preserved.id, updatedComp.transfer_account_id);

    // Internal transfer payment succeeds with the newly provisioned account
    const bankJ = search(getDb(), 'account.journal').find((j) => j.company_id === c2.id && j.type === 'bank');
    const cashJ = search(getDb(), 'account.journal').find((j) => j.company_id === c2.id && j.type === 'cash');
    const xfer = create(getDb(), 'account.payment', {
      is_internal_transfer: true,
      payment_type: 'outbound',
      amount: 50,
      date: '2026-04-15',
      journal_id: bankJ.id,
      destination_journal_id: cashJ.id,
      company_id: c2.id,
    });
    const postedXfer = postPayment(xfer.db, read(xfer.db, 'account.payment', xfer.id));
    assert.equal(read(postedXfer, 'account.payment', xfer.id).state, 'posted');

    // Foreign-currency transfer account is treated as unusable and replaced by ensureTransferAccount
    const eur = search(postedXfer, 'res.currency').find((c) => c.name === 'EUR');
    const foreignAcc = makeAccount(postedXfer, c2.id, '109901', 'Foreign Transfer', 'asset_current', { reconcile: true, currency_id: eur.id });
    const withBroken = {
      ...foreignAcc.db,
      records: {
        ...foreignAcc.db.records,
        'res.company': foreignAcc.db.records['res.company'].map((c) => (c.id === c2.id ? { ...c, transfer_account_id: foreignAcc.id } : c)),
      },
    };
    const repaired = ensureTransferAccount(withBroken, c2.id);
    assert.notEqual(repaired.id, foreignAcc.id);
    assert.ok(read(repaired.db, 'account.account', repaired.id).code.startsWith('1092'));
    assert.ok(origTransferId);
  } finally {
    globalThis.setInterval = prevInterval;
    globalThis.fetch = prevFetch;
    setActor(null);
    setAuthor('Admin');
    await React.act(async () => root.unmount());
    await React.act(async () => initStore());
    globalThis.localStorage = prevStorage;
  }
});

// Finding 6: Shared automatic-entry journal works in non-primary company (Settings, defaults, JournalItems dropdown, execution)
test('finding 6: shared general journal configured as automatic_entry_default_journal_id works for non-primary company', async () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'SharedAutoJCo', currency_id: 1 });
  db = c2.db;

  const sharedGen = create(db, 'account.journal', {
    name: 'Shared Automatic Journal',
    code: 'SHAU',
    type: 'general',
    company_id: null,
  });
  db = write(sharedGen.db, 'res.company', c2.id, {
    automatic_entry_default_journal_id: sharedGen.id,
  });

  const accts = findAccounts(db, c2.id);
  const partner = search(db, 'res.partner')[0];
  const bill = makePostedInvoice(db, c2.id, 'in_invoice', {
    partnerId: partner.id,
    accountId: accts.expense.id,
    price: 500,
    date: '2026-05-10',
  });
  db = bill.db;
  const expLine = journalItems(db).find((l) => l.move_id === bill.id && l.account_id === accts.expense.id);
  assert.ok(expLine);

  const defs = automaticEntryDefaults(db, [expLine], 'Move to Account');
  assert.equal(defs.journalId, sharedGen.id, 'Shared journal should be preselected for non-primary company');

  const targetExp = makeAccount(db, c2.id, '699200', 'Target Expense', 'expense');
  db = moveToAccount(targetExp.db, [expLine], {
    destinationAccountId: targetExp.id,
    date: '2026-05-15',
    journalId: sharedGen.id,
  });
  const postedMove = search(db, 'account.move').find(
    (m) => m.company_id === c2.id && m.journal_id === sharedGen.id && m.line_ids?.some((l) => l.account_id === targetExp.id),
  );
  assert.ok(postedMove, 'moveToAccount must post into explicit shared journal for non-primary company');

  // Verify JournalItems wizard dropdown includes shared general journal when selecting company-2 line
  const { makeEl } = setupDom();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => 'en', setItem: () => {}, removeItem: () => {} };
  const { createRoot } = await import('react-dom/client');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  try {
    await React.act(async () => {
      await commit({ ...db, settings: { ...db.settings, current_company_id: c2.id, allowed_company_ids: [1, c2.id] } });
      root.render(React.createElement(JournalItems));
    });
    const chk = find(host, (n) => n.tagName === 'INPUT' && props(n)?.type === 'checkbox' && String(props(n)?.['aria-label'] ?? '').includes(accts.expense.name));
    assert.ok(chk, 'Expense item checkbox renders');
    await React.act(async () => {
      props(chk).onChange({ target: { checked: true } });
    });
    const moveBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Move to Account');
    await React.act(async () => {
      props(moveBtn).onClick();
    });
    assert.ok(host.textContent.includes('Shared Automatic Journal'), 'JournalItems wizard dropdown must include shared general journal');
  } finally {
    await React.act(async () => root.unmount());
    globalThis.localStorage = prevStorage;
  }
});

// Finding 7: companyGuard + Settings reject P&L accrual accounts; automaticEntryDefaults skips unusable stored accrual accounts
test('finding 7: accrual account validation rejects P&L accounts and defaults skip archived/unusable stored accounts', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'AccrualGuardCo', currency_id: 1 });
  db = c2.db;
  const accts = findAccounts(db, c2.id);

  // Direct company write, Settings validation, and applyDiff reject income/expense/receivable/payable/off_balance/deprecated accrual accounts
  const offBal = makeAccount(db, c2.id, '999001', 'Off Balance', 'off_balance');
  const deprecatedAcc = makeAccount(offBal.db, c2.id, '219999', 'Deprecated Accrual', 'liability_current', { deprecated: true });
  db = deprecatedAcc.db;

  for (const badId of [accts.income.id, accts.expense.id, offBal.id, deprecatedAcc.id]) {
    for (const field of ['expense_accrual_account_id', 'revenue_accrual_account_id']) {
      assert.ok(validateCompanySettingWrite(db, read(db, 'res.company', c2.id), { [field]: badId }));
      assert.throws(() => write(db, 'res.company', c2.id, { [field]: badId }), /balance sheet/i);
      const tampered = patchCompanyInReplica(db, c2.id, { [field]: badId });
      assert.throws(() => applyDiff(db, diffDb(db, tampered), { isAdmin: true }), /balance sheet/i);
    }
  }

  // Valid accrual account saved, then later archived -> automaticEntryDefaults does NOT preselect archived account
  const validExpAcc = makeAccount(db, c2.id, '219050', 'Valid Accrued Exp', 'liability_current');
  const defExpAcc = makeAccount(validExpAcc.db, c2.id, '155050', 'Deferred Exp', 'asset_prepayments');
  db = write(defExpAcc.db, 'res.company', c2.id, {
    expense_accrual_account_id: validExpAcc.id,
    deferred_expense_account_id: defExpAcc.id,
  });
  db = write(db, 'account.account', validExpAcc.id, { active: false });

  const partner = search(db, 'res.partner')[0];
  const bill = makePostedInvoice(db, c2.id, 'in_invoice', {
    partnerId: partner.id,
    accountId: accts.expense.id,
    price: 400,
    date: '2026-05-10',
  });
  db = bill.db;
  const expLine = journalItems(db).find((l) => l.move_id === bill.id && l.account_id === accts.expense.id);
  const defs = automaticEntryDefaults(db, [expLine], 'Change Period', { date: '2026-04-01' });
  assert.notEqual(defs.accountId, String(validExpAcc.id), 'Archived accrual account must not be preselected');
  assert.equal(defs.accountId, String(defExpAcc.id), 'Falls back to usable deferred expense account');
});

// Finding 8: Journal draft onchange clears incompatible cash defaults on type switch and recomputes on company switch
test('finding 8: new journal draft clears hidden cash profit/loss defaults when switching away from cash and recomputes on company switch', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'JournalOnchangeCo', currency_id: 1 });
  db = c2.db;

  const c1Gain = makeAccount(db, 1, '493201', 'C1 Gain', 'income_other');
  const c1Loss = makeAccount(c1Gain.db, 1, '693201', 'C1 Loss', 'expense');
  const c2Gain = makeAccount(c1Loss.db, c2.id, '493202', 'C2 Gain', 'income_other');
  const c2Loss = makeAccount(c2Gain.db, c2.id, '693202', 'C2 Loss', 'expense');
  const sharedGain = makeAccount(c2Loss.db, null, '493299', 'Shared Gain', 'income_other');
  db = write(sharedGain.db, 'res.company', 1, {
    default_cash_difference_income_account_id: c1Gain.id,
    default_cash_difference_expense_account_id: c1Loss.id,
  });
  db = write(db, 'res.company', c2.id, {
    default_cash_difference_income_account_id: c2Gain.id,
    default_cash_difference_expense_account_id: c2Loss.id,
  });

  const base = { name: 'Draft J', code: 'DRJ', type: 'general', company_id: 1 };
  const edited = new Set();
  // Switch general -> cash: populates Company 1 defaults
  let changes = changeFormValue('account.journal', base, {}, 'type', 'cash', db, false, edited);
  assert.equal(changes.profit_account_id, c1Gain.id);
  assert.equal(changes.loss_account_id, c1Loss.id);

  // Switch cash -> general: clears profit_account_id and loss_account_id so saving succeeds
  const afterGeneral = changeFormValue('account.journal', base, changes, 'type', 'general', db, false, edited);
  assert.equal(afterGeneral.profit_account_id, null);
  assert.equal(afterGeneral.loss_account_id, null);
  const savedGeneral = create(db, 'account.journal', { ...base, ...afterGeneral });
  assert.equal(read(savedGeneral.db, 'account.journal', savedGeneral.id).type, 'general');

  // Switch back to cash, explicitly choose sharedGain, keep loss auto-filled, then switch company 1 -> c2
  const edited2 = new Set();
  let c2Changes = changeFormValue('account.journal', base, {}, 'type', 'cash', db, false, edited2);
  c2Changes = changeFormValue('account.journal', base, c2Changes, 'profit_account_id', sharedGain.id, db, false, edited2);
  c2Changes = changeFormValue('account.journal', base, c2Changes, 'company_id', c2.id, db, false, edited2);
  assert.equal(c2Changes.profit_account_id, sharedGain.id, 'Valid explicit shared choice is preserved across company change');
  assert.equal(c2Changes.loss_account_id, c2Loss.id, 'Auto-filled loss account recomputes for the new company');
});

// Finding 9: Foreign staff do not receive tax reminders; company-level queue shows in Navbar for company staff
test('finding 9: generateReturns does not assign foreign employees and company-level reminders appear for company staff in Navbar', async () => {
  let db = ensureReturnTypes(seed());
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'ReminderQueueCo', currency_id: 1 });
  db = withDefaultVat(c2.db, c2.id);
  const accts2 = findAccounts(db, c2.id);
  const monthStart = `${today().slice(0, 7)}-01`;
  const vatType2 = create(db, 'account.return.type', {
    name: 'VAT C2 Queue',
    code: 'vat_c2q',
    company_id: c2.id,
    deadline_periodicity: 'monthly',
    deadline_start_date: monthStart,
    deadline_days_delay: 10,
    tax_payable_account_id: accts2.taxPayable.id,
    tax_receivable_account_id: accts2.taxReceivable.id,
  });
  db = write(vatType2.db, 'res.company', c2.id, { account_return_reminder_day: 15 });

  // Company 2 has NO employees -> user_id must be null (never assigned to Company 1's employee)
  const gen1 = generateReturns(db, vatType2.id, { asOf: '2026-04-05' });
  db = gen1.db;
  const act1 = search(db, 'mail.activity').find((a) => a.res_model === 'account.return' && a.company_id === c2.id);
  assert.ok(act1);
  assert.equal(act1.user_id, null, 'Reminder for company without employees stays in company-level queue');

  // Make act1 due today so ActivityCounter counts it
  db = write(db, 'mail.activity', act1.id, { date_deadline: today() });

  // Company 2 gets an accounting user employee -> Navbar ActivityCounter includes the company-level reminder
  const c2Emp = create(db, 'hr.employee', {
    name: 'C2 Accountant',
    job_title: 'Senior Accountant',
    user_login: 'c2_acct',
    company_id: c2.id,
  });
  db = c2Emp.db;

  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => 'en', setItem: () => {}, removeItem: () => {} };
  const prevFetch = globalThis.fetch;
  const prevInterval = globalThis.setInterval;
  const jsonReply = (body) => ({
    ok: true,
    status: 200,
    headers: { get: (h) => ({ 'content-type': 'application/json', etag: '"1"' })[h.toLowerCase()] ?? null },
    json: async () => body,
  });
  const scopedDb = { ...db, settings: { ...db.settings, current_company_id: c2.id, allowed_company_ids: [c2.id] } };
  try {
    globalThis.setInterval = () => 0;
    globalThis.fetch = async (path) => jsonReply(
      path === '/api/session'
        ? { id: 2, login: 'c2_acct', name: 'C2 Accountant', isAdmin: false, apps: ['accounting'] }
        : path === '/api/db'
          ? scopedDb
          : [],
    );
    await initStore();
    const navC2 = renderToStaticMarkup(React.createElement(Navbar, { app: { id: 'accounting', name: 'Accounting', menus: [] }, active: 'dashboard' }));
    assert.ok(navC2.includes('Activities: 1'), `Expected company-level reminder in Navbar for C2 accountant, got: ${navC2}`);

    // A non-accounting user in Company 2 should NOT see unassigned tax return reminders
    globalThis.fetch = async (path) => jsonReply(
      path === '/api/session'
        ? { id: 3, login: 'c2_acct', name: 'C2 Sales', isAdmin: false, apps: ['sales'] }
        : path === '/api/db'
          ? scopedDb
          : [],
    );
    await initStore();
    const navC2Sales = renderToStaticMarkup(React.createElement(Navbar, { app: { id: 'sales', name: 'Sales', menus: [] }, active: 'orders' }));
    assert.ok(navC2Sales.includes('Activities: 0'));
  } finally {
    globalThis.setInterval = prevInterval;
    globalThis.fetch = prevFetch;
    setActor(null);
    setAuthor('Admin');
    await initStore();
    globalThis.localStorage = prevStorage;
  }

  // Subsequent generation for Company 2 assigns the accounting employee of Company 2
  const vatType2b = create(db, 'account.return.type', {
    name: 'VAT C2 Queue B',
    code: 'vat_c2qb',
    company_id: c2.id,
    deadline_periodicity: 'monthly',
    deadline_start_date: monthStart,
    deadline_days_delay: 10,
    tax_payable_account_id: accts2.taxPayable.id,
    tax_receivable_account_id: accts2.taxReceivable.id,
  });
  const gen2 = generateReturns(vatType2b.db, vatType2b.id);
  assert.equal(gen2.created.length, 1);
  const newAct = search(gen2.db, 'mail.activity').find((a) => a.res_model === 'account.return' && a.res_id === gen2.created[0].id);
  assert.ok(newAct);
  assert.equal(newAct.user_id, c2Emp.id);
});

// Finding 10: Filing a return completes its system-generated reminder; resetting to draft restores it; manual activities stay untouched
test('finding 10: submitReturn completes system filing reminder, resetReturnToDraft restores it, and manual activities stay untouched', () => {
  let db = ensureReturnTypes(seed());
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'ReminderLifecycleCo', currency_id: 1, vat: 'EG-RL-1', country: 'Egypt' });
  db = withDefaultVat(c2.db, c2.id);
  const accts2 = findAccounts(db, c2.id);
  const partner = search(db, 'res.partner')[0];
  const vatType2 = create(db, 'account.return.type', {
    name: 'VAT Lifecycle',
    code: 'vat_life',
    company_id: c2.id,
    periodicity: 'monthly',
    deadline_days_delay: 10,
    tax_payable_account_id: accts2.taxPayable.id,
    tax_receivable_account_id: accts2.taxReceivable.id,
    payment_partner_id: partner.id,
  });
  db = write(vatType2.db, 'res.company', c2.id, { account_return_reminder_day: 20 });

  const gen = generateReturns(db, vatType2.id, { asOf: '2026-04-05' });
  db = gen.db;
  const retId = gen.created[0].id;
  const sysActBefore = search(db, 'mail.activity').find((a) => a.res_model === 'account.return' && a.res_id === retId && a.is_tax_return_reminder);
  assert.ok(sysActBefore);
  assert.equal(sysActBefore.done, false);

  // Add a manual activity on the same return
  const manualAct = create(db, 'mail.activity', {
    res_model: 'account.return',
    res_id: retId,
    activity_type: 'call',
    summary: 'Call tax advisor',
    date_deadline: '2026-04-10',
    company_id: c2.id,
  });
  db = manualAct.db;

  db = reviewReturn(db, retId);
  const beforeSubmit = db;
  db = submitReturn(db, retId);

  const syncedSubmit = applyDiff(beforeSubmit, diffDb(beforeSubmit, db), { isAdmin: true });
  const sysActSubmitted = read(syncedSubmit, 'mail.activity', sysActBefore.id);
  assert.equal(sysActSubmitted.done, true, 'System-generated filing reminder must be completed on submit');
  assert.equal(read(syncedSubmit, 'mail.activity', manualAct.id).done, false, 'Manual activity must remain open');

  // Reset to draft -> system reminder restored, manual activity untouched
  const beforeReset = syncedSubmit;
  const resetDb = resetReturnToDraft(syncedSubmit, retId);
  const syncedReset = applyDiff(beforeReset, diffDb(beforeReset, resetDb), { isAdmin: true });
  const sysActReset = read(syncedReset, 'mail.activity', sysActBefore.id);
  assert.equal(sysActReset.done, false, 'System-generated filing reminder must reopen on reset to draft');
  assert.equal(sysActReset.date_done, null);
  assert.equal(read(syncedReset, 'mail.activity', manualAct.id).done, false);
});

// Finding 11: Sync rejects new tax closings in an outdated journal, while allowing payment of historical submitted returns
test('finding 11: sync rejects new tax closings using an outdated journal while preserving historical submitted returns', () => {
  let db = ensureReturnTypes(seed());
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'TaxJournalSyncCo', currency_id: 1, vat: 'EG-TJS-1', country: 'Egypt' });
  db = withDefaultVat(c2.db, c2.id);
  const accts2 = findAccounts(db, c2.id);
  const partner = search(db, 'res.partner')[0];
  const jOld = makeJournal(db, c2.id, 'TXO', 'Old Tax Journal', 'general');
  const jNew = makeJournal(jOld.db, c2.id, 'TXN', 'New Tax Journal', 'general');
  db = write(jNew.db, 'res.company', c2.id, { account_tax_return_journal_id: jOld.id });

  const vatType2 = create(db, 'account.return.type', {
    name: 'VAT Journal Sync',
    code: 'vat_jsync',
    company_id: c2.id,
    periodicity: 'monthly',
    tax_payable_account_id: accts2.taxPayable.id,
    tax_receivable_account_id: accts2.taxReceivable.id,
    payment_partner_id: partner.id,
  });
  db = vatType2.db;

  // Historical return submitted while jOld was configured
  const invHist = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    accountId: accts2.income.id,
    tax: 14,
    date: '2026-01-15',
  });
  const retHist = create(invHist.db, 'account.return', {
    name: 'VAT Jan Historical',
    type_id: vatType2.id,
    company_id: c2.id,
    date_from: '2026-01-01',
    date_to: '2026-01-31',
  });
  db = reviewReturn(retHist.db, retHist.id);
  db = submitReturn(db, retHist.id);

  // Offline accountant prepares submission for Feb return from snapshot where jOld is active
  const invFeb = makePostedInvoice(db, c2.id, 'out_invoice', {
    partnerId: partner.id,
    accountId: accts2.income.id,
    tax: 14,
    date: '2026-02-15',
  });
  const retFeb = create(invFeb.db, 'account.return', {
    name: 'VAT Feb Offline',
    type_id: vatType2.id,
    company_id: c2.id,
    date_from: '2026-02-01',
    date_to: '2026-02-28',
  });
  const baseSnap = reviewReturn(retFeb.db, retFeb.id);
  const offlineSubmitted = submitReturn(baseSnap, retFeb.id);
  const offlineDiff = diffDb(baseSnap, offlineSubmitted);

  // Server admin changes account_tax_return_journal_id to jNew
  const serverDb = write(baseSnap, 'res.company', c2.id, { account_tax_return_journal_id: jNew.id });

  // Syncing the offline submission in jOld must be rejected
  assert.throws(
    () => applyDiff(serverDb, offlineDiff, { isAdmin: false }),
    /closing move/i,
  );

  // Historical Jan return can still be paid / matched without failing journal check retroactively
  assert.equal(taxClosingMatchesReturn(serverDb, read(serverDb, 'account.return', retHist.id)), true);
  const directPayDiff = diffDb(serverDb, write(serverDb, 'account.return', retHist.id, { is_completed: true }));
  const completedHist = applyDiff(serverDb, directPayDiff, { isAdmin: true });
  assert.equal(read(completedHist, 'account.return', retHist.id).is_completed, true);
});

// Finding 12: Archiving stored purchase receipt fiscal position does not block unrelated company settings updates
test('finding 12: archiving stored account_purchase_receipt_fiscal_position_id does not block unrelated res.company edits', () => {
  let db = seed();
  const fp = makeFiscalPosition(db, 1, 'Archived Receipt FP');
  db = write(fp.db, 'res.company', 1, { account_purchase_receipt_fiscal_position_id: fp.id });
  db = write(db, 'account.fiscal.position', fp.id, { active: false });

  // Unrelated company update succeeds via ORM and applyDiff
  const before = db;
  db = write(db, 'res.company', 1, { account_return_reminder_day: 12 });
  const synced = applyDiff(before, diffDb(before, db), { isAdmin: true });
  assert.equal(read(synced, 'res.company', 1).account_return_reminder_day, 12);

  // Clearing the archived reference succeeds
  const cleared = write(synced, 'res.company', 1, { account_purchase_receipt_fiscal_position_id: null });
  assert.equal(read(cleared, 'res.company', 1).account_purchase_receipt_fiscal_position_id, null);

  // Setting/changing to an archived fiscal position is rejected in ORM and applyDiff
  assert.throws(
    () => write(cleared, 'res.company', 1, { account_purchase_receipt_fiscal_position_id: fp.id }),
    /Purchase Receipt Fiscal Position/i,
  );
  assert.throws(
    () => applyDiff(cleared, diffDb(cleared, patchCompanyInReplica(cleared, 1, { account_purchase_receipt_fiscal_position_id: fp.id })), { isAdmin: true }),
    /Purchase Receipt Fiscal Position/i,
  );
});

// Finding 14: Overlapping custom prefixes never collide with CHART or company-bootstrap codes
test('finding 14: overlapping bank and cash prefixes (1015, 10150, 1014) keep distinct accounts and avoid duplicate CHART codes', () => {
  const base = seed();

  for (const bankPrefix of ['1015', '10150']) {
    const c = createCompany(base, {
      name: `OverlapBank_${bankPrefix}`,
      currency_id: 1,
      bank_account_code_prefix: bankPrefix,
    });
    const bankJ = search(c.db, 'account.journal').find((j) => j.company_id === c.id && j.code === 'BNK1');
    const cashJ = search(c.db, 'account.journal').find((j) => j.company_id === c.id && j.code === 'CSH1');
    assert.notEqual(bankJ.default_account_id, cashJ.default_account_id, `Bank and cash journals must use distinct accounts for prefix ${bankPrefix}`);
    assert.equal(accountCode(c.db, read(c.db, 'account.account', cashJ.default_account_id), c.id), '101501');
    const bankCode = accountCode(c.db, read(c.db, 'account.account', bankJ.default_account_id), c.id);
    assert.ok(bankCode.startsWith(bankPrefix) && bankCode !== '101501', `Got unexpected bank code ${bankCode}`);
  }

  // Cash prefix 1014 must not claim 101402 (Outstanding Receipts) or 101405 (Internal Transfers)
  const cCash = createCompany(base, {
    name: 'OverlapCash_1014',
    currency_id: 1,
    cash_account_code_prefix: '1014',
  });
  const cCashComp = read(cCash.db, 'res.company', cCash.id);
  const cshJ = search(cCash.db, 'account.journal').find((j) => j.company_id === cCash.id && j.code === 'CSH1');
  const bnkJ = search(cCash.db, 'account.journal').find((j) => j.company_id === cCash.id && j.code === 'BNK1');
  const cashCode = accountCode(cCash.db, read(cCash.db, 'account.account', cshJ.default_account_id), cCash.id);
  assert.ok(cashCode.startsWith('1014'));
  assert.notEqual(cshJ.default_account_id, bnkJ.default_account_id);
  assert.notEqual(cshJ.default_account_id, cCashComp.outstanding_receipts_account_id);
  assert.notEqual(cshJ.default_account_id, cCashComp.transfer_account_id);
  const companyCodes = search(cCash.db, 'account.account')
    .filter((a) => a.company_id === cCash.id)
    .map((a) => accountCode(cCash.db, a, cCash.id));
  assert.equal(new Set(companyCodes).size, companyCodes.length, 'No duplicate account codes in company chart');
});

// Finding 15: Cash difference defaults enforce income/expense types in validation and journal defaults
test('finding 15: cash difference defaults enforce income/expense account types in guard, UI, applyDiff, and cash journal defaults', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'CashDiffTypeCo', currency_id: 1 });
  db = c2.db;

  const assetAcc = makeAccount(db, c2.id, '193100', 'Wrong Asset', 'asset_current');
  const liabAcc = makeAccount(assetAcc.db, c2.id, '293100', 'Wrong Liab', 'liability_current');
  db = liabAcc.db;

  // Reject balance-sheet accounts in Settings validation, ORM, and applyDiff
  for (const [field, badId] of [
    ['default_cash_difference_income_account_id', assetAcc.id],
    ['default_cash_difference_expense_account_id', liabAcc.id],
  ]) {
    assert.ok(validateCompanySettingWrite(db, read(db, 'res.company', c2.id), { [field]: badId }));
    assert.throws(() => write(db, 'res.company', c2.id, { [field]: badId }), /Cash Difference/i);
    assert.throws(
      () => applyDiff(db, diffDb(db, patchCompanyInReplica(db, c2.id, { [field]: badId })), { isAdmin: true }),
      /Cash Difference/i,
    );
  }

  // Even if legacy/unvalidated db had a balance-sheet account stored, cashDifferenceAccountDefaults ignores it
  const legacyDb = patchCompanyInReplica(db, c2.id, {
    default_cash_difference_income_account_id: assetAcc.id,
    default_cash_difference_expense_account_id: liabAcc.id,
  });
  const defs = models['account.journal'].createDefaults(legacyDb, { type: 'cash', company_id: c2.id });
  assert.equal(defs.profit_account_id, undefined);
  assert.equal(defs.loss_account_id, undefined);
});
