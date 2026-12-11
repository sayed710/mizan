import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search } from './orm.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { accountInCompany } from './models/account-company.js';
import { postMove } from './models/accounting.js';
import { findStatementReport } from './models/statementReports.js';
import { compareConfigurableReport } from './models/configurableReports.js';
import { budgetLineResolver, linePercentage } from './models/budget-lines.js';
import { financialBudgetColumns } from './models/financial-budget.js';
import { profitAndLossBudgetColumns } from './models/analyticplus.js';
import { diffDb, applyDiff } from './sync.js';
import { migrate } from './migrations.js';
import { buildReportTable } from '../server/reportTables.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const period = { from: '2026-01-01', to: '2026-12-31' };
const account = (db, type, company = 1) => search(db, 'account.account').find((a) => a.account_type === type && accountInCompany(a, company));
function reportFor(db, kind) {
  const report = findStatementReport(db, kind, 1);
  const data = compareConfigurableReport(db, report, [period], period, null, { companyIds: [1], includeZeroRows: true });
  return { data, resolve: budgetLineResolver({ db, filteredDb: db, report, period, rows: data.rows, companyIds: [1] }).amountForLine };
}
function addItem(db, budget, accountId, date, amount) {
  return create(db, 'account.report.budget.item', { budget_id: budget, account_id: accountId, date, amount }).db;
}

test('migration enables financial budgets on standard statements and preserves saved choices', () => {
  const seeded = seed();
  const legacy = { ...seeded, schema_version: 97, records: { ...seeded.records, 'account.report': seeded.records['account.report'].map((report) => {
    if (report.kind !== 'pnl' && report.kind !== 'balance') return report;
    if (report.kind === 'balance') return { ...report, filter_budgets: false };
    const { filter_budgets: _removed, ...rest } = report;
    return rest;
  }) } };
  const upgraded = migrate(legacy);
  assert.equal(findStatementReport(upgraded, 'pnl', 1).filter_budgets, true);
  assert.equal(findStatementReport(upgraded, 'balance', 1).filter_budgets, false);
  assert.equal(migrate(upgraded), upgraded);
});

test('financial budgets follow P&L and balance sheet lines and exclude dates outside the period', async () => {
  let db = seed();
  const income = account(db, 'income');
  const expense = account(db, 'expense');
  const cash = account(db, 'asset_cash');
  const first = create(db, 'account.report.budget', { name: 'First', company_id: 1 }); db = first.db;
  const second = create(db, 'account.report.budget', { name: 'Second', company_id: 1 }); db = second.db;
  db = addItem(db, first.id, income.id, '2026-03-01', -1000);
  db = addItem(db, first.id, expense.id, '2026-04-01', 300);
  db = addItem(db, first.id, cash.id, '2026-05-01', 250);
  db = addItem(db, first.id, income.id, '2027-01-01', -9999);
  db = addItem(db, second.id, income.id, '2026-03-01', -2000);
  const columns = financialBudgetColumns(db, { budgetIds: [first.id, second.id], period, companyIds: [1] });
  const pnl = reportFor(db, 'pnl');
  assert.equal(pnl.resolve(columns[0], pnl.data.rows.find((row) => row.code === 'OPINC')), 1000);
  assert.equal(pnl.resolve(columns[1], pnl.data.rows.find((row) => row.code === 'OPINC')), 2000);
  assert.equal(pnl.resolve(columns[0], pnl.data.rows.find((row) => row.code === 'EXP')), 300);
  assert.equal(pnl.resolve(columns[0], { expression: { engine: 'aggregation', formula: '(OPINC.balance - EXP.balance) * 2' } }), 1400);
  const bs = reportFor(db, 'balance');
  assert.equal(bs.resolve(columns[0], bs.data.rows.find((row) => row.code === 'CASH')), 250);
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const exported = configurableReportExportRows(pnl.data, new Set(), 'decimals', { budgetColumns: columns, budgetAmountForLine: pnl.resolve });
  assert.ok(exported[0].includes('Budget First'));
  const pdf = buildReportTable(db, { report: 'pnl', companyId: 1, ...period, budgetIds: [`fin:${first.id}`], includeZeroRows: true });
  assert.ok(pdf.columns.some((col) => col.label === 'Budget First'));
  assert.ok(pdf.rows.find((row) => row.cells[0] === 'Sales').cells.some((cell) => String(cell).includes('1,000')));
});

test('sale and vendor refunds reduce the corresponding actuals', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const income = account(db, 'income');
  const expense = account(db, 'expense');
  for (const [type, acc, price, partner] of [['out_invoice', income, 1000, 1], ['out_refund', income, 200, 1], ['in_invoice', expense, 400, 2], ['in_refund', expense, 100, 2]]) {
    const move = create(db, 'account.move', { move_type: type, company_id: 1, partner_id: partner, invoice_date: '2026-03-01', invoice_line_ids: [{ name: 'Line', account_id: acc.id, qty: 1, price_unit: price, tax_ids: [], tax: 0 }] });
    db = postMove(move.db, move.id);
  }
  const budget = create(db, 'account.report.budget', { name: 'Actual comparison', company_id: 1 }); db = budget.db;
  db = addItem(db, budget.id, income.id, '2026-03-01', -1000);
  db = addItem(db, budget.id, expense.id, '2026-03-01', 400);
  const [column] = financialBudgetColumns(db, { budgetIds: [budget.id], period, companyIds: [1] });
  const { data, resolve } = reportFor(db, 'pnl');
  assert.equal(data.rows.find((row) => row.code === 'OPINC').values[0], 800);
  assert.equal(data.rows.find((row) => row.code === 'EXP').values[0], 300);
  assert.equal(resolve(column, data.rows.find((row) => row.code === 'OPINC')), 1000);
  assert.equal(resolve(column, data.rows.find((row) => row.code === 'EXP')), 400);
  assert.equal(linePercentage(data.rows.find((row) => row.code === 'OPINC').values[0], 1000), 80);
  assert.equal(linePercentage(data.rows.find((row) => row.code === 'EXP').values[0], 400), 75);
});

test('financial budget sync validates company and required item values', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Budget Branch' }); db = branch.db;
  const c1 = account(db, 'income', 1);
  const c2 = search(db, 'account.account').find((item) => item.account_type === 'income' && accountInCompany(item, branch.id) && !accountInCompany(item, 1));
  assert.ok(c1 && c2 && !accountInCompany(c2, 1));
  const budget = create(db, 'account.report.budget', { name: 'Company A', company_id: 1 }); db = budget.db;
  const branchBudget = create(db, 'account.report.budget', { name: 'Company B', company_id: branch.id }); db = branchBudget.db;
  db = addItem(db, branchBudget.id, c2.id, '2026-03-01', -900);
  const created = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: c1.id, date: '2026-03-01', amount: 50 });
  const synced = applyDiff(db, diffDb(db, created.db), { isAdmin: true });
  assert.equal(read(synced, 'account.report.budget.item', created.id).amount, 50);
  const forged = { ...created.db, records: { ...created.db.records, 'account.report.budget.item': created.db.records['account.report.budget.item'].map((item) => item.id === created.id ? { ...item, account_id: c2.id } : item) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /account.*budget company/i);
  for (const changes of [{ date: '' }, { amount: null }, { amount: 'bad' }, { amount: Infinity }, { budget_id: null }, { account_id: null }]) {
    const invalid = { ...created.db, records: { ...created.db.records, 'account.report.budget.item': created.db.records['account.report.budget.item'].map((item) => item.id === created.id ? { ...item, ...changes } : item) } };
    assert.throws(() => applyDiff(db, diffDb(db, invalid), { isAdmin: true }));
  }
  for (const changes of [{ name: '' }, { company_id: null }]) {
    const invalid = { ...db, records: { ...db.records, 'account.report.budget': db.records['account.report.budget'].map((item) => item.id === budget.id ? { ...item, ...changes } : item) } };
    assert.throws(() => applyDiff(db, diffDb(db, invalid), { isAdmin: true }));
  }
  const shared = create(synced, 'account.account', { code: '799991', name: 'Shared budget account', account_type: 'income', company_ids: [1, branch.id] });
  const linked = addItem(shared.db, budget.id, shared.id, '2026-04-01', -10);
  const moved = { ...linked, records: { ...linked.records, 'account.account': linked.records['account.account'].map((item) => item.id === shared.id ? { ...item, company_ids: [branch.id], company_id: branch.id } : item) } };
  assert.throws(() => applyDiff(linked, diffDb(linked, moved), { isAdmin: true }), /account.*budget company/i);
  assert.deepEqual(financialBudgetColumns(db, { budgetIds: [branchBudget.id], period, companyIds: [1] }), []);
  assert.equal(financialBudgetColumns(db, { budgetIds: [branchBudget.id], period, companyIds: [branch.id] })[0].byAccount.get(c2.id), -900);
});

test('analytic budgets retain their existing planned account values', () => {
  const db = seed();
  const income = account(db, 'income');
  const budget = create(db, 'account.budget', { name: 'Analytic', company_id: 1, state: 'confirmed', date_from: period.from, date_to: period.to, lines: [{ planned: 5000, account_id: income.id }] });
  const [column] = profitAndLossBudgetColumns(budget.db, { budgetIds: [budget.id], period, company_id: 1 });
  assert.equal(column.byAccount.get(income.id), 5000);
});

test('inline financial budget items are shown on the budget and account', () => {
  const db = seed();
  const income = account(db, 'income');
  const budget = create(db, 'account.report.budget', { name: 'Inline', company_id: 1, item_ids: [{ account_id: income.id, date: '2026-03-01', amount: -500 }] });
  assert.equal(read(budget.db, 'account.report.budget', budget.id).item_ids[0].amount, -500);
  assert.ok(read(budget.db, 'account.account', income.id).budget_item_ids.some((item) => item.budget_id === budget.id));
});

test('report selector renders financial and analytic budgets together', async () => {
  let db = seed();
  const income = account(db, 'income');
  const financial = create(db, 'account.report.budget', { name: 'Financial selection', company_id: 1 }); db = financial.db;
  db = addItem(db, financial.id, income.id, '2026-03-01', -500);
  const analytic = create(db, 'account.budget', { name: 'Analytic selection', company_id: 1, state: 'confirmed', date_from: '2000-01-01', date_to: '2099-12-31', lines: [{ planned: 5000, account_id: income.id }] }); db = analytic.db;
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore(); await store.commit(db);
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    assert.ok(select.textContent.includes('Financial selection'));
    assert.ok(select.textContent.includes('Analytic selection'));
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(analytic.id) }, { value: `fin:${financial.id}` }] } }));
    const header = find(host, (node) => node.tagName === 'THEAD');
    assert.ok(header.textContent.includes('Budget Financial selection'));
    assert.ok(header.textContent.includes('Budget Analytic selection'));
    const print = find(host, (node) => node.tagName === 'BUTTON' && node.textContent === 'Print');
    await React.act(async () => props(print).onClick());
    assert.ok(host.textContent.includes('Budget Financial selection'));
  } finally { await React.act(async () => root.unmount()); }
});
