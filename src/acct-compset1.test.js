import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const { seed } = await import('./seed.js');
const { create, read, search, write } = await import('./orm.js');
const { models } = await import('./models/index.js');
const { applyDiff, diffDb } = await import('./sync.js');
const { commit, getDb, initStore } = await import('./store.js');
const { createCompanyWithDefaultInvoiceJournals, withDefaultVat } = await import('./test-support/accounting-company.js');
const { createCompany } = await import('./models/company.js');
const { ensureTransferAccount, ensureBankSuspense, journalItems } = await import('./models/ledger.js');
const { ensureReturnTypes, generateReturns, reviewReturn, submitReturn, taxReturnReminderDeadline } = await import('./models/taxreturn.js');
const { payWithDiscount, postMove } = await import('./models/accounting.js');
const { postPayment } = await import('./models/pay.js');
const { automaticEntryDefaults, changePeriod, moveToAccount } = await import('./models/automaticEntry.js');
const { postBatch } = await import('./models/payments.js');
const { closeStatement } = await import('./models/bankstatement.js');
const { addDays } = await import('./models/common.js');
const { translate } = await import('./i18n.js');
const { Settings, validateCompanySettingWrite } = await import('./views/Settings.jsx');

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
    batch_payment_sequence_next_number: 25,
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
      'batch_payment_sequence_next_number',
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
  const endIdx = settingsSrc.indexOf('batch_payment_sequence_next_number');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const blockSlice = settingsSrc.slice(Math.max(0, startIdx - 500), endIdx + 800);
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(/i.test(blockSlice), false, 'Settings UI additions must not use hardcoded colors');
});

// 2. Multi-company isolation + ORM & diffDb/applyDiff guard rejection + non-admin CONTROL_FIELDS / batchSeqSync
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
    { batch_payment_sequence_next_number: 0 },
    { batch_payment_sequence_next_number: 2.5 },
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

  // Non-admin forged batch_payment_sequence_next_number without matching posted batch in diff must fail
  const batchSeqTampered = patchCompanyInReplica(db, 1, { batch_payment_sequence_next_number: 99 });
  const batchSeqDiff = diffDb(db, batchSeqTampered);
  assert.throws(() => applyDiff(db, batchSeqDiff, { isAdmin: false }));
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

// 9. Behavior 7: batch_payment_sequence_prefix / batch_payment_sequence_next_number
test('compset1: batch payment sequence settings number new batches and survive non-admin applyDiff', () => {
  let db = seed();
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'BatchSeqCo', currency_id: 1 });
  db = c2.db;
  const bankJ = search(db, 'account.journal').find((j) => j.company_id === c2.id && j.type === 'bank');
  const partner = search(db, 'res.partner')[0];

  const makeInboundPayment = (d, amount) => {
    const p = create(d, 'account.payment', {
      state: 'draft',
      payment_type: 'inbound',
      partner_type: 'customer',
      partner_id: partner.id,
      amount,
      date: '2026-04-10',
      journal_id: bankJ.id,
      company_id: c2.id,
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

  // Set custom prefix + next number
  db = write(db, 'res.company', c2.id, {
    batch_payment_sequence_prefix: 'BP-C2/',
    batch_payment_sequence_next_number: 42,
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
  assert.equal(read(db, 'account.batch.payment', b2.id).name, 'BP-C2/00042');
  assert.equal(read(db, 'res.company', c2.id).batch_payment_sequence_next_number, 43);

  // Sync from a non-admin client verifies batchSeqSync cleanly without CONTROL_FIELDS rejection
  const diff = diffDb(clientBefore, db);
  const serverAfter = applyDiff(clientBefore, diff, { isAdmin: false });
  assert.equal(read(serverAfter, 'account.batch.payment', b2.id).name, 'BP-C2/00042');
  assert.equal(read(serverAfter, 'res.company', c2.id).batch_payment_sequence_next_number, 43);

  // Next batch gets 00043
  const p3 = makeInboundPayment(serverAfter, 300);
  const b3 = create(p3.db, 'account.batch.payment', {
    journal_id: bankJ.id,
    batch_type: 'inbound',
    company_id: c2.id,
    amount: 300,
    lines: [{ payment_id: p3.id, amount: 300 }],
  });
  const after3 = postBatch(b3.db, read(b3.db, 'account.batch.payment', b3.id));
  assert.equal(read(after3, 'account.batch.payment', b3.id).name, 'BP-C2/00043');
  assert.equal(read(after3, 'res.company', c2.id).batch_payment_sequence_next_number, 44);

  // Non-admin diff cannot mutate another company field alongside batch_payment_sequence_next_number
  const extraCompanyFieldDiff = diffDb(
    serverAfter,
    patchCompanyInReplica(after3, c2.id, { name: 'Tampered BatchSeqCo' }),
  );
  assert.throws(
    () => applyDiff(serverAfter, extraCompanyFieldDiff, { isAdmin: false }),
    /Only administrators/i,
  );

  // Non-admin diff jumping batch_payment_sequence_next_number (e.g. 1 -> 50 with batch ...00049) is rejected
  const c3 = createCompanyWithDefaultInvoiceJournals(after3, { name: 'BatchJumpCo', currency_id: 1 });
  const c3WithPrefix = write(c3.db, 'res.company', c3.id, {
    batch_payment_sequence_prefix: 'BP-JUMP/',
    batch_payment_sequence_next_number: 1,
  });
  const c3BankJ = search(c3WithPrefix, 'account.journal').find((j) => j.company_id === c3.id && j.type === 'bank');
  const pJump = create(c3WithPrefix, 'account.payment', {
    state: 'draft',
    payment_type: 'inbound',
    partner_type: 'customer',
    partner_id: partner.id,
    amount: 150,
    date: '2026-04-11',
    journal_id: c3BankJ.id,
    company_id: c3.id,
  });
  const pJumpPosted = postPayment(pJump.db, read(pJump.db, 'account.payment', pJump.id));
  const bJump = create(pJumpPosted, 'account.batch.payment', {
    journal_id: c3BankJ.id,
    batch_type: 'inbound',
    company_id: c3.id,
    amount: 150,
    lines: [{ payment_id: pJump.id, amount: 150 }],
  });
  const jumpBase = bJump.db;
  const bJumpPosted = postBatch(jumpBase, read(jumpBase, 'account.batch.payment', bJump.id));
  const jumpedCompany = patchCompanyInReplica(bJumpPosted, c3.id, { batch_payment_sequence_next_number: 50 });
  const jumpedReplica = {
    ...jumpedCompany,
    records: {
      ...jumpedCompany.records,
      'account.batch.payment': jumpedCompany.records['account.batch.payment'].map((b) => (
        b.id === bJump.id ? { ...b, name: 'BP-JUMP/00049' } : b
      )),
    },
  };
  assert.throws(
    () => applyDiff(jumpBase, diffDb(jumpBase, jumpedReplica), { isAdmin: false }),
    /Only administrators/i,
  );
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
