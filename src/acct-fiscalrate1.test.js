import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { seed } from './seed.js';
import { create, read, search, unlink, write } from './orm.js';
import { fiscalRateAt, postMove } from './models/accounting.js';
import { createCompany, setCompanies, visibleTo } from './models/company.js';
import { models, modelsForApps, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { fiscalReport } from './models/reports.js';
import { applyDiff, diffDb } from './sync.js';
import { translate } from './i18n.js';
import { accountingCompany } from './test-support/accounting-company.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

function postExpenseMove(db, { accountId, counterpartId, companyId = 1, date, debit = 0, credit = 0, analyticDistribution = null, state = 'posted' }) {
  const line = {
    account_id: accountId,
    debit,
    credit,
    ...(analyticDistribution ? { analytic_distribution: analyticDistribution } : {}),
  };
  const offset = {
    account_id: counterpartId,
    debit: credit,
    credit: debit,
  };
  const created = create(db, 'account.move', {
    move_type: 'entry',
    company_id: companyId,
    date,
    invoice_date: date,
    line_ids: [line, offset],
  });
  return state === 'posted' ? postMove(created.db, created.id) : created.db;
}

test('single rate: fiscalRateAt and fiscalReport compute base, rate, and fiscal_amount', () => {
  let db = seed();
  const cash = search(db, 'account.account').find((a) => a.code === '101401');
  const cat = create(db, 'account.fiscal.category', { name: 'Entertainment', code: 'ENT', company_id: 1 });
  db = cat.db;
  const acc = create(db, 'account.account', {
    code: '619100',
    name: 'Client Meals',
    account_type: 'expense',
    company_id: 1,
    fiscal_category_id: cat.id,
    rate_ids: [{ date_from: '2026-01-01', rate: 50 }],
  });
  db = acc.db;

  assert.equal(fiscalRateAt(db, read(db, 'account.account', acc.id), '2026-01-01'), 50);
  assert.equal(fiscalRateAt(db, acc.id, '2026-06-15'), 50);

  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-03-10', debit: 200 });

  const report = fiscalReport(db, { from: '2026-03-01', to: '2026-03-31', company_id: 1 });
  const catRow = report.rows.find((r) => r.category?.id === cat.id);
  assert.ok(catRow);
  assert.equal(catRow.base, 200);
  assert.equal(catRow.fiscal_amount, 100);
  assert.equal(catRow.rate, null);
  const accRow = catRow.accounts.find((a) => a.account.id === acc.id);
  assert.deepEqual(
    { debit: accRow.debit, credit: accRow.credit, balance: accRow.balance, base: accRow.base, rate: accRow.rate, fiscal_amount: accRow.fiscal_amount },
    { debit: 200, credit: 0, balance: 200, base: 200, rate: 50, fiscal_amount: 100 },
  );
  const uncategorized = report.rows.find((r) => r.category === null);
  assert.ok(uncategorized);
  assert.equal(uncategorized.accounts.some((a) => a.account.id === cash.id), true);
  assert.equal(uncategorized.fiscal_amount, 0);
  assert.equal(report.totals.fiscal_amount, 100);
});

test('two rates: item dated exactly on second start date uses new rate; mixed period leaves account rate blank', () => {
  let db = seed();
  const cash = search(db, 'account.account').find((a) => a.code === '101401');
  const cat = create(db, 'account.fiscal.category', { name: 'Travel', code: 'TRV', company_id: 1 });
  db = cat.db;
  const acc = create(db, 'account.account', {
    code: '619200',
    name: 'Travel Expenses',
    account_type: 'expense',
    company_id: 1,
    fiscal_category_id: cat.id,
  });
  db = acc.db;
  db = create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-01-01', rate: 25 }).db;
  db = create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-02-01', rate: 60 }).db;

  assert.equal(fiscalRateAt(db, acc.id, '2026-01-31'), 25);
  assert.equal(fiscalRateAt(db, acc.id, '2026-02-01'), 60);

  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-01-15', debit: 100 });
  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-02-01', debit: 200 });

  // February alone: rate is uniformly 60%
  const feb = fiscalReport(db, { from: '2026-02-01', to: '2026-02-28', company_id: 1 });
  const febAcc = feb.rows.find((r) => r.category?.id === cat.id).accounts[0];
  assert.equal(febAcc.base, 200);
  assert.equal(febAcc.rate, 60);
  assert.equal(febAcc.fiscal_amount, 120);

  // Full Q1 spanning both rates: rate varies within period so account.rate is null, fiscal_amount sums 25 + 120 = 145
  const q1 = fiscalReport(db, { from: '2026-01-01', to: '2026-03-31', company_id: 1 });
  const q1Cat = q1.rows.find((r) => r.category?.id === cat.id);
  const q1Acc = q1Cat.accounts[0];
  assert.equal(q1Acc.base, 300);
  assert.equal(q1Acc.rate, null);
  assert.equal(q1Acc.fiscal_amount, 145);
  assert.equal(q1Cat.fiscal_amount, 145);
});

test('item before first rate gets null rate and 0 fiscal_amount', () => {
  let db = seed();
  const cash = search(db, 'account.account').find((a) => a.code === '101401');
  const cat = create(db, 'account.fiscal.category', { name: 'Vehicles', code: 'VEH', company_id: 1 });
  db = cat.db;
  const acc = create(db, 'account.account', {
    code: '619300',
    name: 'Fuel',
    account_type: 'expense',
    company_id: 1,
    fiscal_category_id: cat.id,
    rate_ids: [{ date_from: '2026-04-01', rate: 40 }],
  });
  db = acc.db;

  assert.equal(fiscalRateAt(db, acc.id, '2026-03-15'), null);
  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-03-15', debit: 150 });

  const report = fiscalReport(db, { from: '2026-03-01', to: '2026-03-31', company_id: 1 });
  const accRow = report.rows.find((r) => r.category?.id === cat.id).accounts[0];
  assert.equal(accRow.base, 150);
  assert.equal(accRow.rate, null);
  assert.equal(accRow.fiscal_amount, 0);
});

test('refund line produces negative base and negative fiscal_amount', () => {
  let db = seed();
  const cash = search(db, 'account.account').find((a) => a.code === '101401');
  const cat = create(db, 'account.fiscal.category', { name: 'Hospitality', code: 'HSP', company_id: 1 });
  db = cat.db;
  const acc = create(db, 'account.account', {
    code: '619400',
    name: 'Events',
    account_type: 'expense',
    company_id: 1,
    fiscal_category_id: cat.id,
    rate_ids: [{ date_from: '2026-01-01', rate: 30 }],
  });
  db = acc.db;

  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-05-10', credit: 100 });

  const report = fiscalReport(db, { from: '2026-05-01', to: '2026-05-31', company_id: 1 });
  const catRow = report.rows.find((r) => r.category?.id === cat.id);
  const accRow = catRow.accounts[0];
  assert.equal(accRow.debit, 0);
  assert.equal(accRow.credit, 100);
  assert.equal(accRow.balance, -100);
  assert.equal(accRow.base, -100);
  assert.equal(accRow.rate, 30);
  assert.equal(accRow.fiscal_amount, -30);
  assert.equal(catRow.fiscal_amount, -30);
  assert.equal(report.totals.fiscal_amount, -30);
});

test('guards reject out-of-bounds rate, duplicate (account, date_from), missing account, and duplicate category code per company (ORM + diffDb/applyDiff)', () => {
  let db = seed();
  const acc = create(db, 'account.account', { code: '619500', name: 'Guarded Expense', account_type: 'expense', company_id: 1 });
  db = acc.db;

  // Valid boundary rates 0 and 100
  const zero = create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-01-01', rate: 0 });
  db = zero.db;
  assert.equal(fiscalRateAt(db, acc.id, '2026-01-01'), 0);
  const hundred = create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-02-01', rate: 100 });
  db = hundred.db;
  assert.equal(fiscalRateAt(db, acc.id, '2026-02-01'), 100);

  // Bounds rejected in ORM and applyDiff
  assert.throws(() => create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-03-01', rate: -0.01 }), /between 0 and 100/i);
  assert.throws(() => create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-03-01', rate: 100.01 }), /between 0 and 100/i);
  assert.throws(() => create(db, 'account.account.fiscal.rate', { account_id: 999999, date_from: '2026-03-01', rate: 10 }), /existing account/i);

  const badRateNegDb = {
    ...db,
    records: {
      ...db.records,
      'account.account.fiscal.rate': [
        ...db.records['account.account.fiscal.rate'],
        { id: 9001, account_id: acc.id, date_from: '2026-03-01', rate: -5, company_id: 1 },
      ],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, badRateNegDb), { isAdmin: true }), /between 0 and 100/i);

  const badRateOverDb = {
    ...db,
    records: {
      ...db.records,
      'account.account.fiscal.rate': db.records['account.account.fiscal.rate'].map((r) => (r.id === zero.id ? { ...r, rate: 150 } : r)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, badRateOverDb), { isAdmin: true }), /between 0 and 100/i);

  // Duplicate (account, date_from) rejected in ORM and applyDiff
  assert.throws(() => create(db, 'account.account.fiscal.rate', { account_id: acc.id, date_from: '2026-01-01', rate: 25 }), /already exists/i);
  assert.throws(() => write(db, 'account.account', acc.id, { rate_ids: [{ date_from: '2026-01-01', rate: 10 }, { date_from: '2026-01-01', rate: 20 }] }), /already exists/i);
  const dupDateDb = {
    ...db,
    records: {
      ...db.records,
      'account.account.fiscal.rate': [
        ...db.records['account.account.fiscal.rate'],
        { id: 9002, account_id: acc.id, date_from: '2026-02-01', rate: 50, company_id: 1 },
      ],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, dupDateDb), { isAdmin: true }), /already exists/i);

  // Nonexistent account rejected in applyDiff
  const missingAccDb = {
    ...db,
    records: {
      ...db.records,
      'account.account.fiscal.rate': [
        ...db.records['account.account.fiscal.rate'],
        { id: 9003, account_id: 999999, date_from: '2026-03-01', rate: 50, company_id: 1 },
      ],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, missingAccDb), { isAdmin: true }), /existing account/i);

  // Company mismatch rejected in applyDiff
  const branch = createCompany(db, { name: 'Guard Branch', currency_id: read(db, 'res.company', 1).currency_id });
  db = branch.db;
  const wrongCoDb = {
    ...db,
    records: {
      ...db.records,
      'account.account.fiscal.rate': [
        ...db.records['account.account.fiscal.rate'],
        { id: 9004, account_id: acc.id, date_from: '2026-04-01', rate: 50, company_id: branch.id },
      ],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, wrongCoDb), { isAdmin: true }), /company must match/i);

  // Valid inline rate_ids update + swap round-trips cleanly through diffDb + applyDiff
  const updatedAccDb = write(db, 'account.account', acc.id, {
    rate_ids: [
      { id: zero.id, date_from: '2026-02-01', rate: 15 },
      { id: hundred.id, date_from: '2026-01-01', rate: 80 },
    ],
  });
  const roundTripped = applyDiff(db, diffDb(db, updatedAccDb), { isAdmin: true });
  assert.equal(fiscalRateAt(roundTripped, acc.id, '2026-01-15'), 80);
  assert.equal(fiscalRateAt(roundTripped, acc.id, '2026-02-15'), 15);

  // Syncing an account record read via read() (which carries computed rate_ids) or without rate_ids succeeds, while non-list rate_ids is rejected
  const readSynced = applyDiff(roundTripped, {
    upserts: { 'account.account': [{ ...read(roundTripped, 'account.account', acc.id), name: 'Guarded Expense Renamed' }] },
  }, { isAdmin: true });
  assert.equal(read(readSynced, 'account.account', acc.id).name, 'Guarded Expense Renamed');
  assert.equal(fiscalRateAt(readSynced, acc.id, '2026-01-15'), 80);
  assert.throws(() => write(readSynced, 'account.account', acc.id, { rate_ids: 'bad' }), /Fiscal rates must be a list/);
  assert.throws(() => applyDiff(readSynced, {
    upserts: { 'account.account': [{ ...read(readSynced, 'account.account', acc.id), rate_ids: 'bad' }] },
  }, { isAdmin: true }), /Fiscal rates must be a list/);

  // Fiscal category code unique per company (blank allowed multiple times, same code in other company allowed)
  const cat1 = create(roundTripped, 'account.fiscal.category', { name: 'Cat A', code: 'DUP', company_id: 1 });
  const catBlank1 = create(cat1.db, 'account.fiscal.category', { name: 'Blank 1', company_id: 1 });
  const catBlank2 = create(catBlank1.db, 'account.fiscal.category', { name: 'Blank 2', company_id: 1 });
  const catOtherCo = create(catBlank2.db, 'account.fiscal.category', { name: 'Cat B', code: 'DUP', company_id: branch.id });
  db = catOtherCo.db;
  assert.throws(() => create(db, 'account.fiscal.category', { name: 'Cat A2', code: 'DUP', company_id: 1 }), /unique per company/i);
  const dupCatDiff = {
    ...db,
    records: {
      ...db.records,
      'account.fiscal.category': db.records['account.fiscal.category'].map((c) => (c.id === catBlank1.id ? { ...c, code: 'DUP' } : c)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, dupCatDiff), { isAdmin: true }), /unique per company/i);
});

test('multi-company isolation, filters (analytic, includeUnposted, reviewMode), and account deletion cascade', () => {
  let db = seed();
  const branch = accountingCompany(db);
  const cash1 = search(branch.db, 'account.account').find((a) => a.code === '101401');
  const cash2 = create(branch.db, 'account.account', { code: '101409', name: 'Branch Cash', account_type: 'asset_cash', company_id: branch.id });
  const cat1 = create(cash2.db, 'account.fiscal.category', { name: 'Main Cat', code: 'MC', company_id: 1 });
  const cat2 = create(cat1.db, 'account.fiscal.category', { name: 'Branch Cat', code: 'MC', company_id: branch.id });
  const acc1 = create(cat2.db, 'account.account', {
    code: '619600', name: 'Main Expense', account_type: 'expense', company_id: 1, fiscal_category_id: cat1.id,
    rate_ids: [{ date_from: '2026-01-01', rate: 50 }],
  });
  const acc2 = create(acc1.db, 'account.account', {
    code: '619601', name: 'Branch Expense', account_type: 'expense', company_id: branch.id, fiscal_category_id: cat2.id,
    rate_ids: [{ date_from: '2026-01-01', rate: 80 }],
  });
  db = acc2.db;

  const rate1 = (db.records['account.account.fiscal.rate'] ?? []).find((r) => r.account_id === acc1.id);
  const rate2 = (db.records['account.account.fiscal.rate'] ?? []).find((r) => r.account_id === acc2.id);
  assert.equal(rate1.company_id, 1);
  assert.equal(rate2.company_id, branch.id);
  assert.equal(visibleTo(new Set([1]), 'account.account.fiscal.rate', rate1, db), true);
  assert.equal(visibleTo(new Set([1]), 'account.account.fiscal.rate', rate2, db), false);
  assert.equal(visibleTo(new Set([branch.id]), 'account.account.fiscal.rate', rate2, db), true);

  // Non-accounting user cannot write fiscal rates
  assert.equal(writableModelsForApps(['accounting']).has('account.account.fiscal.rate'), true);
  assert.equal(writableModelsForApps(['sales']).has('account.account.fiscal.rate'), false);
  assert.throws(
    () => applyDiff(db, diffDb(db, write(db, 'account.account.fiscal.rate', rate1.id, { rate: 10 })), {
      isAdmin: false,
      allowed: writableModelsForApps(['sales']),
    }),
    /No access to account\.account\.fiscal\.rate/,
  );
  assert.throws(
    () => applyDiff(db, diffDb(db, write(db, 'account.account.fiscal.rate', rate1.id, { rate: 10 })), {
      isAdmin: false,
      allowed: new Set([...modelsForApps(['sales']), 'account.account.fiscal.rate']),
      readOnly: readOnlyForApps(['sales']),
    }),
    /Only Accounting users/,
  );

  // Analytic + unposted filters
  const plan = db.records['account.analytic.plan'][0];
  const analyticA = create(db, 'account.analytic.account', { name: 'Alpha', company_id: 1, plan_id: plan.id });
  const analyticB = create(analyticA.db, 'account.analytic.account', { name: 'Beta', company_id: 1, plan_id: plan.id });
  db = analyticB.db;

  db = postExpenseMove(db, {
    accountId: acc1.id, counterpartId: cash1.id, companyId: 1, date: '2026-06-05', debit: 100,
    analyticDistribution: { [analyticA.id]: 60, [analyticB.id]: 40 },
  });
  db = postExpenseMove(db, {
    accountId: acc1.id, counterpartId: cash1.id, companyId: 1, date: '2026-06-06', debit: 50,
    state: 'draft',
  });
  db = postExpenseMove(db, {
    accountId: acc2.id, counterpartId: cash2.id, companyId: branch.id, date: '2026-06-07', debit: 300,
  });

  const co1 = fiscalReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: 1 });
  assert.equal(co1.rows.some((r) => r.category?.id === cat2.id), false);
  assert.equal(co1.rows.find((r) => r.category?.id === cat1.id).fiscal_amount, 50);

  const co1Analytic = fiscalReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: 1, analyticAccountIds: [analyticA.id] });
  assert.equal(co1Analytic.rows.find((r) => r.category?.id === cat1.id).base, 60);
  assert.equal(co1Analytic.rows.find((r) => r.category?.id === cat1.id).fiscal_amount, 30);

  const co1Draft = fiscalReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: 1, includeUnposted: true });
  assert.equal(co1Draft.rows.find((r) => r.category?.id === cat1.id).base, 150);
  assert.equal(co1Draft.rows.find((r) => r.category?.id === cat1.id).fiscal_amount, 75);

  const co1Review = fiscalReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: 1, reviewMode: 'all' });
  assert.equal(co1Review.rows.find((r) => r.category?.id === cat1.id).fiscal_amount, 75);

  const co2 = fiscalReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: branch.id });
  assert.equal(co2.rows.find((r) => r.category?.id === cat2.id).fiscal_amount, 240);

  // Account deletion removes rates (unlink + applyDiff)
  const spare1 = create(db, 'account.account', {
    code: '619700', name: 'Spare 1', account_type: 'expense', company_id: 1,
    rate_ids: [{ date_from: '2026-01-01', rate: 10 }, { date_from: '2026-02-01', rate: 20 }],
  });
  const spare2 = create(spare1.db, 'account.account', {
    code: '619701', name: 'Spare 2', account_type: 'expense', company_id: 1,
    rate_ids: [{ date_from: '2026-01-01', rate: 30 }],
  });
  db = spare2.db;

  const afterUnlink = unlink(db, 'account.account', [spare1.id]);
  assert.equal((afterUnlink.records['account.account.fiscal.rate'] ?? []).some((r) => r.account_id === spare1.id), false);
  assert.equal((afterUnlink.records['account.account.fiscal.rate'] ?? []).some((r) => r.account_id === spare2.id), true);

  const scoped = setCompanies(db, { current: 1, allowed: [1, branch.id] });
  const afterDiffDelete = applyDiff(scoped, { deletes: { 'account.account': [spare2.id] } }, { isAdmin: true });
  assert.equal((afterDiffDelete.records['account.account.fiscal.rate'] ?? []).some((r) => r.account_id === spare2.id), false);
});

test('account form tab, FiscalReport view, exports, and Arabic translations', async () => {
  let db = seed();
  const cash = search(db, 'account.account').find((a) => a.code === '101401');
  const cat = create(db, 'account.fiscal.category', { name: 'Meals & Entertainment', code: 'MEAL', company_id: 1 });
  db = cat.db;
  const acc = create(db, 'account.account', {
    code: '619800',
    name: 'Meals',
    account_type: 'expense',
    company_id: 1,
    fiscal_category_id: cat.id,
    rate_ids: [
      { date_from: '2026-01-01', rate: 25 },
      { date_from: '2026-02-01', rate: 50 },
    ],
  });
  db = acc.db;
  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-01-10', debit: 100 });
  db = postExpenseMove(db, { accountId: acc.id, counterpartId: cash.id, date: '2026-02-10', debit: 200 });

  assert.ok(models['account.account'].form.tabs.some((tab) => tab.label === 'Fiscal Rates' && tab.fields.includes('rate_ids')));

  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { Reports } = await import('./views/Reports.jsx');
  const { fiscalReportExportRows } = await import('./views/FinanceReports.jsx');
  const { tableToRows } = await import('./csv.js');

  await initStore();
  await commit(db);

  // Full export includes Base, Rate, Fiscal Amount for unfolded categories and accounts
  const expSingle = fiscalReportExportRows(db, { period: { from: '2026-02-01', to: '2026-02-28' }, companyId: '1' });
  assert.deepEqual(expSingle.rows[0], ['Fiscal Category', 'Debit', 'Credit', 'Balance', 'Base', 'Rate', 'Fiscal Amount']);
  const expAccRow = expSingle.rows.find((r) => r[0] === '619800 Meals');
  assert.deepEqual(expAccRow, ['619800 Meals', '$200.00', '$0.00', '$200.00', '$200.00', '50%', '$100.00']);

  const expMixed = fiscalReportExportRows(db, { period: { from: '2026-01-01', to: '2026-02-28' }, companyId: '1' });
  const expMixedRow = expMixed.rows.find((r) => r[0] === '619800 Meals');
  assert.deepEqual(expMixedRow, ['619800 Meals', '$300.00', '$0.00', '$300.00', '$300.00', '', '$125.00']);

  // Rendered Reports view includes Base, Rate, Fiscal Amount headers and tableToRows exports them
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  try {
    await React.act(async () => root.render(React.createElement(Reports, { leaf: { report: 'fiscal' } })));
    const periodSelect = find(host, (n) => n.tagName === 'SELECT' && (props(n)?.children ?? []).some?.((c) => c?.props?.value === 'custom'));
    await React.act(async () => props(periodSelect).onChange({ target: { value: 'custom' } }));
    const dateInputs = [];
    const collectDates = (n) => {
      if (n.tagName === 'INPUT' && props(n)?.type === 'date') dateInputs.push(n);
      for (const c of n.childNodes ?? []) collectDates(c);
    };
    collectDates(host);
    await React.act(async () => props(dateInputs[0]).onChange({ target: { value: '2026-02-01' } }));
    await React.act(async () => props(dateInputs[1]).onChange({ target: { value: '2026-02-28' } }));

    const tableRows = tableToRows(find(host, (n) => n.tagName === 'TABLE'));
    assert.deepEqual(tableRows[0].slice(1), ['Debit', 'Credit', 'Balance', 'Base', 'Rate', 'Fiscal Amount']);

    // Expand category row and verify 50% rate + $100.00 fiscal amount
    const catBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.includes('Meals & Entertainment'));
    assert.ok(catBtn);
    await React.act(async () => props(catBtn).onClick());
    const expandedRows = tableToRows(find(host, (n) => n.tagName === 'TABLE'));
    const domAccRow = expandedRows.find((r) => r[0].includes('619800 Meals'));
    assert.deepEqual(domAccRow, ['619800 Meals', '$200.00', '$0.00', '$200.00', '$200.00', '50%', '$100.00']);
  } finally {
    await React.act(async () => root.unmount());
  }

  // Arabic translations exist for new labels and errors
  for (const label of [
    'Fiscal Rates',
    'Fiscal Rate (%)',
    'Share of the expense that is not deductible',
    'Fiscal Amount',
    'Select an existing account',
    'Fiscal rate must be between 0 and 100',
    'A fiscal rate already exists for this account on this start date',
    'Fiscal category code must be unique per company',
  ]) {
    assert.notEqual(translate(label, 'ar'), label, `Missing Arabic translation for: ${label}`);
  }
  assert.ok(renderToStaticMarkup(React.createElement('span', null, translate('Fiscal Rates', 'ar'))).length > 0);
});
