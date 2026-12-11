import test from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { accountInCompany } from './models/account-company.js';
import { budgetLineResolver } from './models/budget-lines.js';
import { financialBudgetColumns } from './models/financial-budget.js';
import { diffDb, applyDiff } from './sync.js';
import { postEntry } from './models/ledger.js';
import { resetMove } from './models/accounting.js';
import { reverseEntry } from './models/pay.js';
import { models } from './models/index.js';
import { findStatementReport } from './models/statementReports.js';
import { compareConfigurableReport } from './models/configurableReports.js';
import { buildReportTable } from '../server/reportTables.js';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const period = { from: '2026-01-01', to: '2026-12-31' };
const scopedAccount = (db, type, company) => search(db, 'account.account').find((a) => a.account_type === type && accountInCompany(a, company));

test('undefined budget ratios leave the cell blank', async () => {
  const db = seed();
  const line = { code: 'RATIO', expression: { engine: 'aggregation', formula: 'A.balance / B.balance' } };
  const rows = [{ code: 'A', formula: 'type:income' }, { code: 'B', formula: 'type:expense' }, line];
  const resolve = budgetLineResolver({ db, filteredDb: db, report: {}, period, rows, companyIds: [1] }).amountForLine;
  const budget = { financial: true, companyId: 1, byAccount: new Map() };
  assert.equal(resolve(budget, line), null);
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const exported = configurableReportExportRows({ headers: ['Balance'], rows: [{ ...line, name: 'Ratio', values: [1], accountRows: [] }] }, new Set(), 'decimals', { budgetColumns: [{ ...budget, name: 'Zero', planned: 0 }], budgetAmountForLine: resolve });
  assert.equal(exported[1].at(-2), '');
  assert.equal(exported[1].at(-1), '');
});

test('PDF keeps actual ratio and other plans when a budget denominator is zero', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const income = scopedAccount(db, 'income', 1);
  const expense = scopedAccount(db, 'expense', 1);
  const cash = scopedAccount(db, 'asset_cash', 1);
  db = postEntry(db, { journal: 'MISC', company: 1, date: '2026-03-01', lines: [{ account_id: income.id, credit: 200 }, { account_id: expense.id, debit: 100 }, { account_id: cash.id, debit: 100 }] }).db;
  const report = create(db, 'account.report', { name: 'Budget ratio', company_id: 1, filter_budgets: true, line_ids: [] }); db = report.db;
  for (const [code, engine, formula, subformula] of [['REV', 'domain', '[["account_type","=","income"]]', '-sum'], ['COST', 'domain', '[["account_type","=","expense"]]', 'sum'], ['RATIO', 'aggregation', 'REV.balance / COST.balance', 'sum']]) {
    const line = create(db, 'account.report.line', { report_id: report.id, name: code, code }); db = line.db;
    db = create(db, 'account.report.expression', { report_line_id: line.id, label: 'balance', engine, formula, subformula, date_scope: 'strict_range' }).db;
  }
  const budget = create(db, 'account.report.budget', { name: 'No denominator', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -500 }).db;
  const table = buildReportTable(db, { report: 'configurable', reportId: report.id, companyId: 1, ...period, budgetIds: [`fin:${budget.id}`] });
  const ratio = table.rows.find((row) => row.cells[0] === 'RATIO');
  assert.ok(String(ratio.cells[1]).includes('2'));
  assert.equal(ratio.cells.at(-2), '');
  assert.equal(ratio.cells.at(-1), '');
  assert.ok(table.rows.find((row) => row.cells[0] === 'REV').cells.at(-2));
});

test('account budget items are lazy and reflect changed item arrays', () => {
  let db = seed();
  const acc = scopedAccount(db, 'income', 1);
  const budget = create(db, 'account.report.budget', { name: 'Lazy', company_id: 1 }); db = budget.db;
  const before = read(db, 'account.account', acc.id);
  assert.equal(Object.getOwnPropertyDescriptor(before, 'budget_item_ids').enumerable, false);
  assert.equal(before.budget_item_ids.length, 0);
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: acc.id, date: '2026-01-01', amount: -1 }).db;
  assert.equal(read(db, 'account.account', acc.id).budget_item_ids.length, 1);
});

test('account budget tab renders lazy items and refreshes after a write', async () => {
  let db = seed();
  const acc = scopedAccount(db, 'income', 1);
  const budget = create(db, 'account.report.budget', { name: 'Lazy tab plan', company_id: 1 }); db = budget.db;
  const item = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: acc.id, date: '2026-01-01', amount: 123 }); db = item.db;
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore(); await store.commit(db);
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node?.[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  try {
    const { FormView } = await import('./views/FormView.jsx');
    await React.act(async () => root.render(React.createElement(FormView, { leaf: { model: 'account.account', label: 'Accounts' }, id: String(acc.id), base: '#/accounting/accounts', params: new URLSearchParams() })));
    const tab = find(host, (node) => node.tagName === 'BUTTON' && node.textContent.trim() === 'Budget Items');
    await React.act(async () => props(tab).onClick());
    assert.ok(host.textContent.includes('Lazy tab plan'));
    db = write(db, 'account.report.budget.item', item.id, { amount: 456 });
    await React.act(async () => store.commit(db));
    assert.ok(find(host, (node) => String(props(node)?.value ?? '') === '456') || host.textContent.includes('456'));
  } finally { await React.act(async () => root.unmount()); }
});

test('moving an empty budget with its first item succeeds locally and in sync', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Branch' }); db = branch.db;
  const target = scopedAccount(db, 'income', branch.id);
  const budget = create(db, 'account.report.budget', { name: 'Move', company_id: 1 }); db = budget.db;
  const edited = write(db, 'account.report.budget', budget.id, { company_id: branch.id, item_ids: [{ account_id: target.id, date: '2026-01-01', amount: 50 }] });
  const applied = applyDiff(db, diffDb(db, edited), { isAdmin: true });
  assert.equal(read(applied, 'account.report.budget', budget.id).item_ids[0].account_id, target.id);
  assert.throws(() => write(applied, 'account.report.budget', budget.id, { company_id: 1 }), /Remove the budget items/);
  const forged = { ...applied, records: { ...applied.records, 'account.report.budget': applied.records['account.report.budget'].map((item) => item.id === budget.id ? { ...item, company_id: 1 } : item) } };
  assert.throws(() => applyDiff(applied, diffDb(applied, forged), { isAdmin: true }), /Remove the budget items/);
});

test('budget-linked accounts cannot be deleted locally or by sync', () => {
  let db = seed();
  const created = create(db, 'account.account', { code: '799993', name: 'Planned only', account_type: 'income', company_ids: [1] }); db = created.db;
  const budget = create(db, 'account.report.budget', { name: 'Linked', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: created.id, date: '2026-01-01', amount: 1 }).db;
  assert.throws(() => unlink(db, 'account.account', [created.id]), /budget/i);
  const forged = { ...db, records: { ...db.records, 'account.account': db.records['account.account'].filter((a) => a.id !== created.id) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /budget/i);
});

test('budget selectors use the budget company account code', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Codes' }); db = branch.db;
  const shared = create(db, 'account.account', { code: '765001', name: 'Shared', account_type: 'income', company_ids: [1, branch.id], code_by_company: { 1: '765001', [branch.id]: '865001' } }); db = shared.db;
  const budget = { financial: true, companyId: branch.id, byAccount: new Map([[shared.id, 100]]) };
  const line = { expression: { engine: 'account_codes', formula: '865', subformula: 'sum' } };
  const resolve = budgetLineResolver({ db, filteredDb: db, report: {}, period, companyIds: [1, branch.id] }).amountForLine;
  assert.equal(resolve(budget, line), 100);
});

test('debit selectors classify a budget using its own company balance', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Balances' }); db = branch.db;
  const shared = create(db, 'account.account', { code: '765002', name: 'Shared balances', account_type: 'expense', company_ids: [1, branch.id] }); db = shared.db;
  const cash1 = scopedAccount(db, 'asset_cash', 1);
  const cash2 = scopedAccount(db, 'asset_cash', branch.id);
  db = postEntry(db, { journal: 'MISC', company: 1, date: '2026-03-01', lines: [{ account_id: shared.id, credit: 200 }, { account_id: cash1.id, debit: 200 }] }).db;
  const branchMove = postEntry(db, { journal: 'MISC', company: branch.id, date: '2026-03-01', lines: [{ account_id: shared.id, debit: 100 }, { account_id: cash2.id, credit: 100 }] }); db = branchMove.db;
  const line = { expression: { engine: 'account_codes', formula: '765002D', subformula: 'sum', date_scope: 'strict_range' } };
  const budget = { financial: true, companyId: branch.id, byAccount: new Map([[shared.id, 50]]) };
  const resolve = budgetLineResolver({ db, filteredDb: db, report: {}, period, companyIds: [1, branch.id] }).amountForLine;
  assert.equal(resolve(budget, line), 50);
  const reversed = reverseEntry(db, read(db, 'account.move', branchMove.id), '2026-03-02').db;
  const reset = resetMove(db, branchMove.id).db;
  const syncedReset = applyDiff(db, diffDb(db, reset), { isAdmin: true });
  const cancel = models['account.move'].form.buttons.find((button) => button.label === 'Cancel Entry');
  const cancelled = cancel.run(reset, read(reset, 'account.move', branchMove.id)).db;
  const syncedCancel = applyDiff(syncedReset, diffDb(reset, cancelled), { isAdmin: true });
  for (const changed of [reversed, reset, syncedReset, cancelled, syncedCancel]) {
    const changedResolve = budgetLineResolver({ db: changed, filteredDb: changed, report: {}, period, companyIds: [1, branch.id] }).amountForLine;
    assert.equal(changedResolve(budget, line), 0);
  }
});

test('balance sheet earnings use disjoint fiscal date scopes', () => {
  let db = seed();
  const income = scopedAccount(db, 'income', 1);
  const budget = create(db, 'account.report.budget', { name: 'Years', company_id: 1 }); db = budget.db;
  for (const [date, amount] of [['2025-06-01', -200], ['2026-06-01', -300]]) db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date, amount }).db;
  const [column] = financialBudgetColumns(db, { budgetIds: [budget.id], period, companyIds: [1] });
  const report = findStatementReport(db, 'balance', 1);
  const data = compareConfigurableReport(db, report, [period], period, null, { companyIds: [1], includeZeroRows: true });
  const resolve = budgetLineResolver({ db, filteredDb: db, report, period, rows: data.rows, companyIds: [1] }).amountForLine;
  assert.equal(resolve(column, data.rows.find((row) => row.code === 'CYE')), 300);
  assert.equal(resolve(column, data.rows.find((row) => row.code === 'PYE')), 200);
  assert.equal(resolve(column, data.rows.find((row) => row.code === 'EQUITY')), 500);
  const fiscal = write(db, 'res.company', 1, { fiscalyear_last_month: 6, fiscalyear_last_day: 30 });
  const [fiscalColumn] = financialBudgetColumns(fiscal, { budgetIds: [budget.id], period, companyIds: [1] });
  const fiscalData = compareConfigurableReport(fiscal, report, [period], period, null, { companyIds: [1], includeZeroRows: true });
  const fiscalResolve = budgetLineResolver({ db: fiscal, filteredDb: fiscal, report, period, rows: fiscalData.rows, companyIds: [1] }).amountForLine;
  assert.equal(fiscalResolve(fiscalColumn, fiscalData.rows.find((row) => row.code === 'CYE')), 0);
  assert.equal(fiscalResolve(fiscalColumn, fiscalData.rows.find((row) => row.code === 'PYE')), 500);
});

test('hidden planned-only input remains in financial budget subtotal', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const income = scopedAccount(db, 'income', 1);
  const budget = create(db, 'account.report.budget', { name: 'Hidden', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -200 }).db;
  const [column] = financialBudgetColumns(db, { budgetIds: [budget.id], period, companyIds: [1] });
  const report = findStatementReport(db, 'pnl', 1);
  const all = compareConfigurableReport(db, report, [period], period, null, { companyIds: [1], includeZeroRows: true });
  const subtotal = all.rows.find((line) => line.code === 'REV');
  const filtered = all.rows.filter((line) => line.code !== 'OPINC');
  const resolver = budgetLineResolver({ db, filteredDb: db, report, period, rows: filtered, companyIds: [1] });
  assert.equal(resolver.amountForLine(column, subtotal), 200);
  const options = { report: 'pnl', companyId: 1, ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true };
  const shown = buildReportTable(db, options);
  const hidden = buildReportTable(db, { ...options, hideZeroLines: true });
  assert.equal(hidden.rows.find((row) => row.cells[0] === 'Revenue').cells.at(-2), shown.rows.find((row) => row.cells[0] === 'Revenue').cells.at(-2));
});

test('PDF includes planned accounts without journal activity', () => {
  let db = seed();
  const acc = create(db, 'account.account', { code: '699989', name: 'Only planned', account_type: 'expense', company_ids: [1] }); db = acc.db;
  const budget = create(db, 'account.report.budget', { name: 'Plan', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: acc.id, date: '2026-01-01', amount: 123 }).db;
  const table = buildReportTable(db, { report: 'pnl', companyId: 1, ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.ok(table.rows.some((row) => row.cells[0].includes('Only planned')));
});

test('spreadsheet exports include unmatched plans and total', async () => {
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const data = { headers: ['Balance'], rows: [], showVariance: false };
  const budgetColumns = [{ id: 1, name: 'Mixed', byAccount: new Map(), unmatched: 25, planned: 125 }];
  const rows = configurableReportExportRows(data, new Set(), 'decimals', { budgetColumns, budgetAmountForLine: () => 0 });
  assert.ok(rows.some((row) => row[0] === 'Plans without a profit and loss account' && row.includes(25)));
  assert.ok(rows.some((row) => row[0] === 'Total' && row.includes(125)));
});

test('PDF includes analytic plans without a profit and loss account and their total', () => {
  let db = seed();
  const income = scopedAccount(db, 'income', 1);
  const plan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Unmapped', plan_id: plan.id }); db = analytic.db;
  const budget = create(db, 'account.budget', { name: 'Mixed PDF', company_id: 1, state: 'confirmed', date_from: period.from, date_to: period.to, lines: [{ planned: 100, account_id: income.id }, { planned: 25, analytic_account_id: analytic.id }] }); db = budget.db;
  const table = buildReportTable(db, { report: 'pnl', companyId: 1, ...period, budgetIds: [budget.id], includeZeroRows: true });
  assert.ok(table.rows.some((row) => row.cells[0] === 'Plans without a profit and loss account' && row.cells.some((cell) => String(cell).includes('25'))));
  assert.ok(table.rows.some((row) => row.cells[0] === 'Total' && row.cells.some((cell) => String(cell).includes('125'))));
});

test('PDF reporting currency follows the first selected company', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((currency) => currency.name === 'EUR');
  const branch = createCompany(db, { name: 'Euro branch', currency_id: eur.id }); db = branch.db;
  const income = scopedAccount(db, 'income', branch.id);
  const budget = create(db, 'account.report.budget', { name: 'Euro plan', company_id: branch.id }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -100 }).db;
  const table = buildReportTable(db, { report: 'pnl', companyIds: [branch.id, 1], ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.equal(table.currency.id, eur.id);
  assert.equal(table.company.id, branch.id);
  assert.ok(table.rows.find((row) => row.cells[0] === 'Sales').cells.some((cell) => String(cell).includes(eur.symbol)));
});

test('budget attainment uses selected period actuals rather than the first comparison column', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const income = scopedAccount(db, 'income', 1);
  const cash = scopedAccount(db, 'asset_cash', 1);
  for (const [date, amount] of [['2025-03-01', 200], ['2026-03-01', 800]]) {
    db = postEntry(db, { journal: 'MISC', company: 1, date, lines: [{ account_id: income.id, credit: amount }, { account_id: cash.id, debit: amount }] }).db;
  }
  const budget = create(db, 'account.report.budget', { name: 'Attainment', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -1000 }).db;
  const table = buildReportTable(db, { report: 'pnl', companyId: 1, ...period, periods: [{ from: '2025-01-01', to: '2025-12-31' }, period], budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.equal(table.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '80%');
  const report = findStatementReport(db, 'pnl', 1);
  db = create(db, 'account.report.column', { report_id: report.id, name: 'Count', expression_label: 'headcount', figure_type: 'integer', sequence: 1 }).db;
  db = create(db, 'account.report.column', { report_id: report.id, name: 'Balance', expression_label: 'balance', figure_type: 'monetary', sequence: 2 }).db;
  const group = create(db, 'account.report.horizontal.group', { name: 'Partners', company_id: 1, rule_ids: [{ field: 'partner', partner_ids: [1] }] }); db = group.db;
  const grouped = buildReportTable(db, { report: 'pnl', companyId: 1, ...period, groupId: group.id, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.equal(grouped.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '80%');
});

test('report and print scale budget targets with the selected rounding unit', async () => {
  let db = seed();
  const income = scopedAccount(db, 'income', 1);
  const budget = create(db, 'account.report.budget', { name: 'Scaling plan', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-03-01', amount: -1234000 }).db;
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore(); await store.commit(db);
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node?.[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl' })));
    const selector = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(selector).onChange({ target: { selectedOptions: [{ value: `fin:${budget.id}` }] } }));
    const label = find(host, (node) => node.tagName === 'LABEL' && node.textContent.includes('Rounding Unit'));
    const unit = find(label, (node) => node.tagName === 'SELECT');
    await React.act(async () => props(unit).onChange({ target: { value: 'thousands' } }));
    const sales = find(host, (node) => node.tagName === 'TR' && node.textContent.includes('Sales'));
    assert.ok(sales.textContent.includes('1,234'));
    assert.ok(!sales.textContent.includes('1,234,000'));
    const print = find(host, (node) => node.tagName === 'BUTTON' && node.textContent === 'Print');
    await React.act(async () => props(print).onClick());
    const printedSales = find(host, (node) => node.tagName === 'TR' && node.textContent.includes('Sales'));
    assert.ok(!printedSales.textContent.includes('1,234,000'));
  } finally { await React.act(async () => root.unmount()); }
});
