import './models/index.js';
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { accountId, journalId } from './models/ledger.js';
import { assetDraftValues, postMove } from './models/accounting.js';
import { adjustQuantity, revalue, stockAccount } from './models/valuation.js';
import { foreignBankBalances, foreignBalanceReport, revalueForeignBalances, unrealizedExchange } from './models/closing.js';
import { applyDiff, diffDb } from './sync.js';
import { checkBackup } from './backup.js';
import { changeFormValue } from './views/formDefaults.js';
import { translate } from './i18n.js';

const accountDef = models['account.account'];
const STOCK_ACCOUNT_TYPES = ['asset_current'];
const ASSET_ACCOUNT_TYPES = ['asset_fixed', 'asset_non_current'];

const fxCurrency = (db) => create(db, 'res.currency', {
  name: 'ACFX',
  rate_ids: [{ date: '2026-01-01', rate: 2 }, { date: '2026-02-01', rate: 1 }],
});

test('the account form carries the Odoo 20 stock, asset and unrealized FX fields with their labels and help', () => {
  const stockVariation = accountDef.fields.account_stock_variation_id;
  const stockExpense = accountDef.fields.account_stock_expense_id;
  assert.equal(stockVariation.type, 'many2one');
  assert.equal(stockVariation.relation, 'account.account');
  assert.equal(stockVariation.label, 'Variation Account');
  assert.equal(stockVariation.help, 'At closing, register the inventory variation of the period into a specific account');
  assert.equal(stockExpense.type, 'many2one');
  assert.equal(stockExpense.relation, 'account.account');
  assert.equal(stockExpense.label, 'Expense Account');
  assert.equal(stockExpense.help, 'Counterpart used at closing for accounting adjustments to inventory valuation.');

  assert.equal(accountDef.fields.asset_depreciation_account_id.label, 'Depreciation Account');
  assert.equal(accountDef.fields.asset_depreciation_account_id.relation, 'account.account');
  assert.equal(accountDef.fields.asset_expense_account_id.label, 'Depreciation Expense Account');
  assert.equal(accountDef.fields.asset_expense_account_id.relation, 'account.account');

  const excludedCurrencies = accountDef.fields.exclude_provision_currency_ids;
  assert.equal(excludedCurrencies.type, 'many2many');
  assert.equal(excludedCurrencies.relation, 'res.currency');
  assert.equal(excludedCurrencies.label, 'Exclude from unrealized currency gains/losses');

  const groups = accountDef.form.tabs.find((tab) => tab.label === 'Accounting').groups;
  assert.ok(groups[0].includes('account_stock_variation_id'), 'stock variation account sits in the accounting group');
  assert.ok(groups[0].includes('account_stock_expense_id'), 'stock expense account sits in the accounting group');
  assert.ok(groups[1].includes('asset_depreciation_account_id'), 'depreciation account sits with the asset settings');
  assert.ok(groups[1].includes('asset_expense_account_id'), 'depreciation expense account sits with the asset settings');
  assert.ok(groups.flat().includes('exclude_provision_currency_ids'), 'excluded currencies are editable on the account');
});

test('stock accounts show only for current-asset accounts and asset accounts only for fixed/non-current ones', () => {
  for (const type of STOCK_ACCOUNT_TYPES) {
    assert.equal(accountDef.fields.account_stock_variation_id.hideWhen({ account_type: type }), false, type);
    assert.equal(accountDef.fields.account_stock_expense_id.hideWhen({ account_type: type }), false, type);
  }
  for (const type of ['asset_cash', 'asset_fixed', 'asset_non_current', 'asset_receivable', 'expense']) {
    assert.equal(accountDef.fields.account_stock_variation_id.hideWhen({ account_type: type }), true, type);
    assert.equal(accountDef.fields.account_stock_expense_id.hideWhen({ account_type: type }), true, type);
  }
  for (const type of ASSET_ACCOUNT_TYPES) {
    assert.equal(accountDef.fields.asset_depreciation_account_id.hideWhen({ account_type: type }), false, type);
    assert.equal(accountDef.fields.asset_expense_account_id.hideWhen({ account_type: type }), false, type);
  }
  for (const type of ['asset_current', 'asset_cash', 'expense']) {
    assert.equal(accountDef.fields.asset_depreciation_account_id.hideWhen({ account_type: type }), true, type);
    assert.equal(accountDef.fields.asset_expense_account_id.hideWhen({ account_type: type }), true, type);
  }
  // The FX exclusion list is not account-type scoped: it applies to every revaluable account.
  assert.equal(accountDef.fields.exclude_provision_currency_ids.hideWhen, undefined);
});

test('per-account stock and asset accounts are company-checked and reject missing, archived, deprecated and cross-company targets', () => {
  const base = seed();
  const local = create(base, 'account.account', { code: '110105', name: 'Stock Variation', account_type: 'expense', company_id: 1 });
  const localAsset = create(local.db, 'account.account', { code: '152005', name: 'Accumulated Depreciation', account_type: 'asset_fixed', company_id: 1 });
  const current = create(localAsset.db, 'account.account', { code: '110100', name: 'Stock Valuation', account_type: 'asset_current', company_id: 1 });
  const fixed = create(current.db, 'account.account', { code: '151000', name: 'Fixed Assets', account_type: 'asset_fixed', company_id: 1 });
  const archived = create(fixed.db, 'account.account', { code: '110199', name: 'Archived', account_type: 'expense', company_id: 1, active: false });
  const deprecated = create(archived.db, 'account.account', { code: '110198', name: 'Deprecated', account_type: 'expense', company_id: 1, deprecated: true });
  const otherCompany = create(deprecated.db, 'res.company', { name: 'Other Co' });
  const foreign = create(otherCompany.db, 'account.account', { code: '110197', name: 'Foreign Variation', account_type: 'expense', company_id: otherCompany.id });
  let db = foreign.db;

  const stockAccountFields = ['account_stock_variation_id', 'account_stock_expense_id'];
  const assetAccountFields = ['asset_depreciation_account_id', 'asset_expense_account_id'];
  for (const field of [...stockAccountFields, ...assetAccountFields]) {
    const domain = accountDef.fields[field].domain;
    assert.equal(domain(read(db, 'account.account', local.id), read(db, 'account.account', current.id)), true, `${field} accepts the same company`);
    assert.equal(domain(read(db, 'account.account', archived.id), read(db, 'account.account', current.id)), false, `${field} rejects archived`);
    assert.equal(domain(read(db, 'account.account', deprecated.id), read(db, 'account.account', current.id)), false, `${field} rejects deprecated`);
    assert.equal(domain(read(db, 'account.account', foreign.id), read(db, 'account.account', current.id)), false, `${field} rejects another company`);
    assert.equal(domain(read(db, 'account.account', current.id), read(db, 'account.account', current.id)), false, `${field} rejects itself`);
    assert.equal(domain(read(db, 'account.account', localAsset.id), read(db, 'account.account', current.id)), true, `${field} accepts another local account`);
  }

  // Guard: the same rules apply to a saved record, through write and through a replayed server diff.
  for (const [field, target] of [[stockAccountFields[0], archived.id], [stockAccountFields[1], foreign.id], [assetAccountFields[0], deprecated.id], [assetAccountFields[1], foreign.id]]) {
    assert.throws(() => write(db, 'account.account', current.id, { [field]: target }), /active|company|variation|depreciation|expense/i);
    const forged = {
      ...db,
      records: {
        ...db.records,
        'account.account': db.records['account.account'].map((a) => (a.id === current.id ? { ...a, [field]: target } : a)),
      },
    };
    assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /active|company|variation|depreciation|expense/i);
  }
  // Valid selections round-trip through the server.
  for (const [field, target] of [[stockAccountFields[0], local.id], [assetAccountFields[0], localAsset.id]]) {
    const staged = write(db, 'account.account', current.id, { [field]: target });
    assert.equal(read(staged, 'account.account', current.id)[field], target);
    assert.equal(read(applyDiff(db, diffDb(db, staged), { isAdmin: true }), 'account.account', current.id)[field], target);
  }
  // An account cannot be its own variation or expense account.
  assert.throws(() => write(db, 'account.account', current.id, { account_stock_variation_id: current.id }), /itself/i);
  assert.throws(() => write(db, 'account.account', fixed.id, { asset_depreciation_account_id: fixed.id }), /itself/i);
});

test('excluded provision currencies must exist and stay active, directly and through a replayed diff', () => {
  const base = fxCurrency(seed());
  const archived = write(base.db, 'res.currency', base.id, { active: false });
  const account = accountId(archived, '121000');
  assert.throws(() => write(archived, 'account.account', account, { exclude_provision_currency_ids: [base.id] }), /active|existing|currency/i);
  assert.throws(() => write(archived, 'account.account', account, { exclude_provision_currency_ids: [9999] }), /active|existing|currency/i);
  const stored = write(base.db, 'account.account', account, { exclude_provision_currency_ids: [base.id] });
  assert.deepEqual(read(stored, 'account.account', account).exclude_provision_currency_ids, [base.id]);
  const forged = {
    ...stored,
    records: {
      ...stored.records,
      'account.account': stored.records['account.account'].map((a) => (a.id === account ? { ...a, exclude_provision_currency_ids: [9999] } : a)),
    },
  };
  assert.throws(() => applyDiff(stored, diffDb(stored, forged), { isAdmin: true }), /active|existing|currency/i);
  // Many2many values survive a JSON round trip, so backups restore them.
  assert.deepEqual(JSON.parse(JSON.stringify(read(stored, 'account.account', account))).exclude_provision_currency_ids, [base.id]);
  const checked = checkBackup(JSON.parse(JSON.stringify(stored)));
  assert.deepEqual(checked.records['account.account'].find((a) => a.id === account).exclude_provision_currency_ids, [base.id]);
});

test('inventory adjustment and revaluation closing entries use the configured stock expense and variation accounts', () => {
  const expenseAccount = { code: '110150', name: 'Inventory Adjustment Expense', account_type: 'expense' };
  const variationAccount = { code: '110151', name: 'Inventory Variation', account_type: 'expense' };
  for (const configured of [false, true]) {
    let db = seed();
    const valuation = accountId(db, '110100');
    let expenseId = null;
    let variationId = null;
    if (configured) {
      const expense = create(db, 'account.account', expenseAccount);
      db = expense.db;
      expenseId = expense.id;
      const variation = create(db, 'account.account', variationAccount);
      db = variation.db;
      variationId = variation.id;
      db = write(db, 'account.account', valuation, { account_stock_expense_id: expenseId, account_stock_variation_id: variationId });
    }
    const product = read(db, 'product', 2);
    const fallbackCounterpart = stockAccount(db, product, 'price_difference', 1);

    const before = read(db, 'product', 2).qty_available;
    const adjusted = adjustQuantity(db, 2, before + 1);
    const adjustmentLayer = search(adjusted, 'stock.valuation.layer').filter((l) => l.product_id === 2 && l.kind === 'adjustment').at(-1);
    const adjustmentMove = read(adjusted, 'account.move', adjustmentLayer.move_id);
    const adjustmentLines = adjustmentMove.line_ids.filter((l) => l.account_id !== valuation);
    assert.equal(adjustmentLines.length, 1, 'an inventory adjustment has one counterpart line');
    assert.equal(adjustmentLines[0].account_id, configured ? expenseId : fallbackCounterpart);

    const revalued = revalue(adjusted, 2, Number(read(adjusted, 'product', 2).cost) + 5);
    const revaluationLayer = search(revalued, 'stock.valuation.layer').filter((l) => l.product_id === 2 && l.kind === 'revaluation').at(-1);
    assert.ok(revaluationLayer, 'a revaluation layer is created');
    const revaluationMove = read(revalued, 'account.move', revaluationLayer.move_id);
    const revaluationLines = revaluationMove.line_ids.filter((l) => l.account_id !== valuation);
    assert.equal(revaluationLines.length, 1, 'a revaluation has one counterpart line');
    assert.equal(revaluationLines[0].account_id, configured ? variationId : fallbackCounterpart);
  }
});

test('an inventory adjustment refuses a configured stock account from another company', () => {
  const base = seed();
  const other = create(base, 'res.company', { name: 'Other Co' });
  const foreignAccount = create(other.db, 'account.account', { code: '110199', name: 'Foreign Expense', account_type: 'expense', company_id: other.id });
  const forged = {
    ...foreignAccount.db,
    records: {
      ...foreignAccount.db.records,
      'account.account': foreignAccount.db.records['account.account'].map((a) => (
        a.id === accountId(foreignAccount.db, '110100') ? { ...a, account_stock_expense_id: foreignAccount.id } : a
      )),
    },
  };
  const before = read(forged, 'product', 2).qty_available;
  assert.throws(() => adjustQuantity(forged, 2, before + 1), /stock expense|another company/i);
});

test('assets created from an account default their depreciation and expense accounts from the account', () => {
  const base = seed();
  const depreciation = create(base, 'account.account', { code: '152500', name: 'Account Depreciation', account_type: 'asset_fixed', company_id: 1 });
  const assetExpense = create(depreciation.db, 'account.account', { code: '680500', name: 'Account Depreciation Expense', account_type: 'expense', company_id: 1 });
  let db = assetExpense.db;
  const account = create(db, 'account.account', {
    code: '151500', name: 'Equipment', account_type: 'asset_fixed', company_id: 1, create_asset: 'draft',
  });
  db = account.db;
  const bill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2026-01-01',
    invoice_line_ids: [{ line_id: 'line_a', name: 'Equipment', qty: 1, price_unit: 900, tax: 0, account_id: account.id }],
  });

  // Without accounts on the account and without a model, the draft keeps no depreciation accounts.
  const bareValues = assetDraftValues(bill.db, { name: 'B', company_id: 1 }, { name: 'Equipment' }, { amount: 900, accountId: account.id, date: '2026-01-01' });
  assert.equal(bareValues.account_depreciation_id, null);
  assert.equal(bareValues.account_depreciation_expense_id, null);
  assert.equal(bareValues.model_id, null);

  const configured = write(bill.db, 'account.account', account.id, {
    asset_depreciation_account_id: depreciation.id,
    asset_expense_account_id: assetExpense.id,
  });
  const values = assetDraftValues(configured, { name: 'B', company_id: 1 }, { name: 'Equipment' }, { amount: 900, accountId: account.id, date: '2026-01-01' });
  assert.equal(values.account_depreciation_id, depreciation.id);
  assert.equal(values.account_depreciation_expense_id, assetExpense.id);

  // The posted bill line creates the asset with those defaults.
  const posted = postMove(configured, bill.id);
  const asset = search(posted, 'account.asset').find((a) => a.bill_id === bill.id);
  assert.ok(asset, 'posting the bill creates the asset');
  assert.equal(asset.account_asset_id, account.id);
  assert.equal(asset.account_depreciation_id, depreciation.id);
  assert.equal(asset.account_depreciation_expense_id, assetExpense.id);

  // A depreciation model on the account wins: the asset takes the model's accounts.
  const model = create(posted, 'account.asset.model', {
    name: 'Linear 5yr',
    method: 'linear',
    method_number: 5,
    method_period: '12',
    company_id: 1,
    account_depreciation_id: depreciation.id,
    account_depreciation_expense_id: assetExpense.id,
  });
  const modelAccount = create(model.db, 'account.account', {
    code: '151600', name: 'Modelled Equipment', account_type: 'asset_fixed', company_id: 1,
    asset_model_id: model.id, create_asset: 'draft',
    asset_depreciation_account_id: depreciation.id,
    asset_expense_account_id: assetExpense.id,
  });
  const modelBill = create(modelAccount.db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2026-01-01',
    invoice_line_ids: [{ line_id: 'line_b', name: 'Modelled Equipment', qty: 1, price_unit: 900, tax: 0, account_id: modelAccount.id }],
  });
  const modelPosted = postMove(modelBill.db, modelBill.id);
  const modelAsset = search(modelPosted, 'account.asset').find((a) => a.bill_id === modelBill.id);
  assert.equal(modelAsset.model_id, model.id);
  assert.equal(modelAsset.account_depreciation_id, depreciation.id);
  assert.equal(modelAsset.account_depreciation_expense_id, assetExpense.id);
  assert.equal(modelAsset.method, 'linear');

  // Direct creation of an asset from an account without a model inherits its depreciation defaults too.
  const direct = create(modelPosted, 'account.asset', {
    name: 'Direct Equipment',
    account_asset_id: account.id,
    original_value: 500,
    acquisition_date: '2026-01-01',
  });
  const directAsset = read(direct.db, 'account.asset', direct.id);
  assert.equal(directAsset.account_depreciation_id, depreciation.id);
  assert.equal(directAsset.account_depreciation_expense_id, assetExpense.id);
});

test('the unrealized currency gains/losses report and its adjustment entry skip excluded currencies', () => {
  let db = seed();
  const currency = fxCurrency(db);
  db = currency.db;
  const invoice = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    currency_id: currency.id,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{ name: 'Consulting', qty: 1, price_unit: 100, tax: 0, account_id: accountId(db, '410000') }],
  });
  db = postMove(invoice.db, invoice.id);
  const receivable = accountId(db, '121000');

  // Without an exclusion the foreign receivable is revalued and its adjustment entry is posted.
  const rows = unrealizedExchange(db, '2026-02-28');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].currency_id, currency.id);
  assert.equal(rows[0].difference, 50);
  assert.equal(foreignBalanceReport(db, '2026-02-28').length, 1);
  const revalued = revalueForeignBalances(db, '2026-02-28');
  const entry = search(revalued, 'account.move').find((m) => m.revaluation_date === '2026-02-28');
  assert.ok(entry, 'an adjustment entry is posted without an exclusion');
  assert.ok(entry.line_ids.some((l) => l.account_id === receivable));

  // Excluding the currency on the receivable account removes the row from the report and the entry.
  const excluded = write(db, 'account.account', receivable, { exclude_provision_currency_ids: [currency.id] });
  assert.deepEqual(read(excluded, 'account.account', receivable).exclude_provision_currency_ids, [currency.id]);
  assert.deepEqual(unrealizedExchange(excluded, '2026-02-28'), []);
  assert.deepEqual(foreignBalanceReport(excluded, '2026-02-28'), []);
  const cleared = revalueForeignBalances(excluded, '2026-02-28');
  assert.equal(search(cleared, 'account.move').some((m) => m.revaluation_date === '2026-02-28'), false);

  // Excluding the currency on another account does not affect the receivable position.
  const otherExcluded = write(db, 'account.account', accountId(db, '410000'), { exclude_provision_currency_ids: [currency.id] });
  assert.equal(unrealizedExchange(otherExcluded, '2026-02-28').length, 1);
  assert.equal(foreignBalanceReport(otherExcluded, '2026-02-28').length, 1);
});

test('a foreign balance-sheet position on an account excluded for its currency is not revalued', () => {
  let db = seed();
  const currency = fxCurrency(db);
  db = currency.db;
  const bank = accountId(db, '101401');
  const entry = create(db, 'account.move', {
    name: 'MISC/2026/777',
    move_type: 'entry',
    state: 'posted',
    journal_id: journalId(db, 'MISC'),
    date: '2026-01-05',
    line_ids: [
      { account_id: bank, debit: 200, credit: 0, currency_id: currency.id, amount_currency: 200 },
      { account_id: accountId(db, '301000'), debit: 0, credit: 200 },
    ],
  });
  db = entry.db;

  const bankRows = foreignBankBalances(db, '2026-02-28').filter((r) => r.account_id === bank);
  assert.equal(bankRows.length, 1, 'the foreign bank position is visible before the exclusion');
  assert.equal(bankRows[0].currency_id, currency.id);
  assert.equal(foreignBalanceReport(db, '2026-02-28').filter((r) => r.account_id === bank).length, 1);

  const excluded = write(db, 'account.account', bank, { exclude_provision_currency_ids: [currency.id] });
  assert.deepEqual(foreignBankBalances(excluded, '2026-02-28').filter((r) => r.account_id === bank), []);
  assert.deepEqual(foreignBalanceReport(excluded, '2026-02-28').filter((r) => r.account_id === bank), []);
  assert.deepEqual(unrealizedExchange(excluded, '2026-02-28'), []);
  const cleared = revalueForeignBalances(excluded, '2026-02-28');
  assert.equal(search(cleared, 'account.move').some((m) => m.revaluation_date === '2026-02-28'), false);
});

test('excluding one currency on an account leaves other foreign currencies on that account revaluable', () => {
  let db = seed();
  const c1 = fxCurrency(db);
  const c2 = create(c1.db, 'res.currency', {
    name: 'AC2',
    rate_ids: [{ date: '2026-01-01', rate: 4 }, { date: '2026-02-01', rate: 2 }],
  });
  db = c2.db;
  const bank = accountId(db, '101401');
  const capital = accountId(db, '301000');
  const misc = journalId(db, 'MISC');
  db = create(db, 'account.move', {
    name: 'MISC/2026/778',
    move_type: 'entry',
    state: 'posted',
    journal_id: misc,
    date: '2026-01-05',
    line_ids: [
      { account_id: bank, debit: 100, credit: 0, currency_id: c1.id, amount_currency: 200 },
      { account_id: bank, debit: 100, credit: 0, currency_id: c2.id, amount_currency: 400 },
      { account_id: capital, debit: 0, credit: 200 },
    ],
  }).db;
  db = write(db, 'account.account', bank, { exclude_provision_currency_ids: [c1.id] });
  const rows = foreignBalanceReport(db, '2026-02-28').filter((r) => r.account_id === bank);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].currency_id, c2.id);
  assert.equal(rows[0].difference, 100);
  const revalued = revalueForeignBalances(db, '2026-02-28');
  const entry = search(revalued, 'account.move').find((m) => m.revaluation_date === '2026-02-28');
  assert.ok(entry);
  assert.equal(entry.line_ids.find((l) => l.account_id === bank).debit, 100);
});

test('switching a draft asset fixed-asset account resets only inherited defaults and preserves user or model picks', () => {
  let db = seed();
  const dep1 = create(db, 'account.account', { code: '152501', name: 'Dep 1', account_type: 'asset_fixed', company_id: 1 });
  const exp1 = create(dep1.db, 'account.account', { code: '680501', name: 'Exp 1', account_type: 'expense', company_id: 1 });
  const dep2 = create(exp1.db, 'account.account', { code: '152502', name: 'Dep 2', account_type: 'asset_fixed', company_id: 1 });
  const customDep = create(dep2.db, 'account.account', { code: '152503', name: 'Custom Dep', account_type: 'asset_fixed', company_id: 1 });
  const accBoth = create(customDep.db, 'account.account', {
    code: '151501', name: 'Both Defaults', account_type: 'asset_fixed', company_id: 1,
    asset_depreciation_account_id: dep1.id, asset_expense_account_id: exp1.id,
  });
  const accOne = create(accBoth.db, 'account.account', {
    code: '151502', name: 'One Default', account_type: 'asset_fixed', company_id: 1,
    asset_depreciation_account_id: dep2.id,
  });
  const accNeither = create(accOne.db, 'account.account', {
    code: '151503', name: 'Neither Default', account_type: 'asset_fixed', company_id: 1,
  });
  db = accNeither.db;

  // Switching from an account with both defaults to one with neither clears both inherited defaults.
  const draftBoth = create(db, 'account.asset', {
    name: 'Draft Both', account_asset_id: accBoth.id, original_value: 1000, acquisition_date: '2026-01-01',
  });
  db = draftBoth.db;
  const switchedNeither = write(db, 'account.asset', draftBoth.id, { account_asset_id: accNeither.id });
  assert.equal(read(switchedNeither, 'account.asset', draftBoth.id).account_depreciation_id, null);
  assert.equal(read(switchedNeither, 'account.asset', draftBoth.id).account_depreciation_expense_id, null);

  // Switching from an account with both defaults to one with only one default updates one and clears the other.
  const switchedOne = write(db, 'account.asset', draftBoth.id, { account_asset_id: accOne.id });
  assert.equal(read(switchedOne, 'account.asset', draftBoth.id).account_depreciation_id, dep2.id);
  assert.equal(read(switchedOne, 'account.asset', draftBoth.id).account_depreciation_expense_id, null);

  // A user-picked depreciation account is never wiped when switching to an account with neither default or another default.
  const userPicked = write(db, 'account.asset', draftBoth.id, { account_depreciation_id: customDep.id });
  const afterUserSwitch = write(userPicked, 'account.asset', draftBoth.id, { account_asset_id: accNeither.id });
  assert.equal(read(afterUserSwitch, 'account.asset', draftBoth.id).account_depreciation_id, customDep.id);
  assert.equal(read(afterUserSwitch, 'account.asset', draftBoth.id).account_depreciation_expense_id, null);
  const afterUserSwitchOne = write(userPicked, 'account.asset', draftBoth.id, { account_asset_id: accOne.id });
  assert.equal(read(afterUserSwitchOne, 'account.asset', draftBoth.id).account_depreciation_id, customDep.id);

  // Form onchange respects editedFields even before saving.
  const edited = new Set();
  const baseDraft = read(db, 'account.asset', draftBoth.id);
  let formChanges = changeFormValue('account.asset', baseDraft, {}, 'account_depreciation_id', customDep.id, db, false, edited);
  formChanges = changeFormValue('account.asset', baseDraft, formChanges, 'account_asset_id', accNeither.id, db, false, edited);
  assert.equal(formChanges.account_depreciation_id, customDep.id);
  assert.equal(formChanges.account_depreciation_expense_id, null);

  // Values set by a depreciation model are never wiped by account_asset_id onchange.
  const model = create(db, 'account.asset.model', {
    name: 'Model Keeps Accounts', method: 'linear', method_number: 5, method_period: '12', company_id: 1,
    account_asset_id: accBoth.id, account_depreciation_id: dep1.id, account_depreciation_expense_id: exp1.id,
  });
  const modelled = create(model.db, 'account.asset', {
    name: 'Modelled Asset', model_id: model.id, original_value: 1000, acquisition_date: '2026-01-01',
  });
  const afterModelAccountWrite = write(modelled.db, 'account.asset', modelled.id, { account_asset_id: accNeither.id });
  assert.equal(read(afterModelAccountWrite, 'account.asset', modelled.id).account_depreciation_id, dep1.id);
  assert.equal(read(afterModelAccountWrite, 'account.asset', modelled.id).account_depreciation_expense_id, exp1.id);
});

test('archiving a linked account allows unrelated edits and clearing on the referencing account while blocking posting until cleared', () => {
  let db = seed();
  const stockExpense = create(db, 'account.account', { code: '110160', name: 'Stock Adj Exp', account_type: 'expense' });
  const deprecated = create(stockExpense.db, 'account.account', { code: '110162', name: 'Deprecated Stock Exp', account_type: 'expense', deprecated: true });
  const valuation = accountId(deprecated.db, '110100');
  db = write(deprecated.db, 'account.account', valuation, { account_stock_expense_id: stockExpense.id });

  // Archiving the linked target account succeeds.
  db = write(db, 'account.account', stockExpense.id, { active: false });
  assert.equal(read(db, 'account.account', stockExpense.id).active, false);

  // Unrelated edits to the referencing account still succeed without changing account_stock_expense_id.
  const renamed = write(db, 'account.account', valuation, { name: 'Stock Valuation Renamed' });
  assert.equal(read(renamed, 'account.account', valuation).name, 'Stock Valuation Renamed');
  assert.equal(read(renamed, 'account.account', valuation).account_stock_expense_id, stockExpense.id);

  // Archiving the referencing account itself also succeeds.
  const archivedReferencing = write(renamed, 'account.account', valuation, { active: false });
  assert.equal(read(archivedReferencing, 'account.account', valuation).active, false);

  // Selecting an archived or deprecated account when changing the field is still rejected.
  const other = create(renamed, 'account.account', { code: '110161', name: 'Other Stock', account_type: 'asset_current' });
  assert.throws(() => write(other.db, 'account.account', other.id, { account_stock_expense_id: stockExpense.id }), /Select an active stock expense account/);
  assert.throws(() => write(other.db, 'account.account', other.id, { account_stock_expense_id: deprecated.id }), /Select an active stock expense account/);

  // Posting an inventory adjustment while the configured stock expense account is archived blocks with Mizan's standard configuredAccount error.
  const qtyBefore = read(renamed, 'product', 2).qty_available;
  assert.throws(() => adjustQuantity(renamed, 2, qtyBefore + 1), /Configure the stock expense account/);

  // Clearing the archived setting succeeds and lets inventory adjustments post via the default fallback account.
  const cleared = write(renamed, 'account.account', valuation, { account_stock_expense_id: null });
  const adjusted = adjustQuantity(cleared, 2, qtyBefore + 1);
  const layer = search(adjusted, 'stock.valuation.layer').filter((l) => l.product_id === 2 && l.kind === 'adjustment').at(-1);
  const move = read(adjusted, 'account.move', layer.move_id);
  const fallbackCounterpart = stockAccount(cleared, read(cleared, 'product', 2), 'price_difference', 1);
  assert.equal(move.line_ids.find((l) => l.account_id !== valuation).account_id, fallbackCounterpart);
});

test('company unlinking is blocked when persisted assets reference the account even after source defaults are cleared', () => {
  let db = seed();
  const c2 = create(db, 'res.company', { name: 'Second Co' });
  const dep = create(c2.db, 'account.account', { code: '152600', name: 'Shared Dep', account_type: 'asset_fixed', company_ids: [1, c2.id] });
  const exp = create(dep.db, 'account.account', { code: '680600', name: 'Shared Exp', account_type: 'expense', company_ids: [1, c2.id] });
  const assetAcc = create(exp.db, 'account.account', {
    code: '151650', name: 'Shared Fixed Asset', account_type: 'asset_fixed', company_ids: [1, c2.id],
    asset_depreciation_account_id: dep.id, asset_expense_account_id: exp.id,
  });
  db = assetAcc.db;

  // Create an asset in company 2 that copies the depreciation and expense defaults from assetAcc.
  const c2Asset = create(db, 'account.asset', {
    name: 'C2 Equipment', company_id: c2.id, account_asset_id: assetAcc.id, original_value: 1200, acquisition_date: '2026-01-01',
  });
  db = c2Asset.db;
  assert.equal(read(db, 'account.asset', c2Asset.id).account_depreciation_id, dep.id);
  assert.equal(read(db, 'account.asset', c2Asset.id).account_depreciation_expense_id, exp.id);

  // Clear the defaults on the source fixed-asset account.
  db = write(db, 'account.account', assetAcc.id, { asset_depreciation_account_id: null, asset_expense_account_id: null });

  // Unlinking company 2 from the depreciation or expense account is still rejected (both directly and via applyDiff).
  for (const accId of [dep.id, exp.id]) {
    assert.throws(
      () => write(db, 'account.account', accId, { company_ids: [1] }),
      /You can't unlink this company from this account because an asset still references it/,
    );
    const forged = {
      ...db,
      records: {
        ...db.records,
        'account.account': db.records['account.account'].map((a) => (a.id === accId ? { ...a, company_ids: [1] } : a)),
      },
    };
    assert.throws(
      () => applyDiff(db, diffDb(db, forged), { isAdmin: true }),
      /You can't unlink this company from this account because an asset still references it/,
    );
  }
  assert.notEqual(
    translate("You can't unlink this company from this account because an asset still references it.", 'ar'),
    "You can't unlink this company from this account because an asset still references it.",
  );

  // Unlinking a third unused company succeeds while company 2 stays linked.
  const c3 = create(db, 'res.company', { name: 'Third Co' });
  const withC3 = write(c3.db, 'account.account', dep.id, { company_ids: [1, c2.id, c3.id] });
  const unlinkedC3 = write(withC3, 'account.account', dep.id, { company_ids: [1, c2.id] });
  assert.deepEqual(read(unlinkedC3, 'account.account', dep.id).company_ids, [1, c2.id]);
});