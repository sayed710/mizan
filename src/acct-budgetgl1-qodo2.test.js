import test from 'node:test';
import assert from 'node:assert/strict';
import { create, search, write } from './orm.js';
import { seed } from './seed.js';
import { createCompany, setCompanies } from './models/company.js';
import { accountInCompany } from './models/account-company.js';
import { budgetLineResolver, lineAccountType } from './models/budget-lines.js';
import { budgetActualFor, budgetActuals } from './models/budget-actuals.js';
import { financialBudgetColumns } from './models/financial-budget.js';
import { findStatementReport } from './models/statementReports.js';
import { compareConfigurableReport, configurableReportLegacy } from './models/configurableReports.js';
import { postEntry } from './models/ledger.js';
import { buildReportTable } from '../server/reportTables.js';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const period = { from: '2026-01-01', to: '2026-12-31' };
const account = (db, type, company = 1) => search(db, 'account.account').find((a) => a.account_type === type && accountInCompany(a, company));

test('legacy branch actuals use owner reporting currency', async () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const eur = search(db, 'res.currency').find((currency) => currency.name === 'EUR');
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2025-01-01', rate: 0.5, company_id: null }] });
  const branch = createCompany(db, { name: 'Legacy euro', currency_id: eur.id }); db = branch.db;
  db = setCompanies(db, { current: branch.id, allowed: [1, branch.id] });
  const income = account(db, 'income', branch.id);
  const cash = account(db, 'asset_cash', branch.id);
  db = postEntry(db, { journal: 'MISC', company: branch.id, date: '2026-03-01', lines: [{ account_id: income.id, credit: 100 }, { account_id: cash.id, debit: 100 }] }).db;
  const created = create(db, 'account.report', { name: 'Legacy', company_id: 1, filter_budgets: true, line_ids: [{ code: 'REV', name: 'Revenue', formula: 'type:income', sign: -1, foldable: true }] }); db = created.db;
  const report = { ...created.record, ...db.records['account.report'].find((item) => item.id === created.id) };
  db = { ...db, records: { ...db.records, 'account.report.line': db.records['account.report.line'].filter((line) => line.report_id !== created.id) } };
  const data = configurableReportLegacy(db, report, period, null, { companyIds: [branch.id], reportingCompanyId: 1 });
  assert.equal(data.rows[0].values[0], 200);
  const budget = create(db, 'account.report.budget', { name: 'Legacy branch plan', company_id: branch.id }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -100 }).db;
  const group = create(db, 'account.report.horizontal.group', { name: 'Legacy branch group', company_id: 1, report_ids: [created.id], rule_ids: [{ field: 'company', company_ids: [branch.id] }] }); db = group.db;
  const table = buildReportTable(db, { report: 'configurable', reportId: created.id, companyIds: [1, branch.id], groupId: group.id, ...period, budgetIds: [`fin:${budget.id}`] });
  assert.equal(table.rows.find((row) => row.cells[0] === 'Revenue').cells.at(-1), '100%');
  assert.ok(table.rows.find((row) => row.cells[0] === 'Revenue').cells.some((cell) => String(cell).includes('$200.00')));
  const shown = compareConfigurableReport(db, report, [period], period, group.record ?? db.records['account.report.horizontal.group'].find((item) => item.id === group.id), { companyIds: [1, branch.id], reportingCompanyId: 1 });
  shown.budgetActuals = budgetActuals(db, report, period, { companyIds: [branch.id], reportingCompanyId: 1 });
  const [column] = financialBudgetColumns(db, { budgetIds: [budget.id], period, companyIds: [branch.id], reportingCompanyId: 1 });
  const resolver = budgetLineResolver({ db, filteredDb: db, report, period, rows: shown.rows, companyIds: [branch.id] });
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const spreadsheet = configurableReportExportRows(shown, new Set(), 'decimals', { budgetColumns: [column], budgetAmountForLine: resolver.amountForLine });
  assert.equal(spreadsheet.find((row) => row[0].trim() === 'Revenue').at(-1), '100%');
  assert.ok(spreadsheet.find((row) => row[0].trim() === 'Revenue').some((cell) => Number(cell) === 200));
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore(); await store.commit(db);
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node?.[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  const RealDate = globalThis.Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : ['2028-06-01T12:00:00Z'])); }
    static now() { return new RealDate('2028-06-01T12:00:00Z').getTime(); }
  };
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { id: created.id })));
    const from = find(host, (node) => node.tagName === 'INPUT' && props(node)?.['aria-label'] === 'From');
    await React.act(async () => props(from).onChange({ target: { value: period.from } }));
    const to = find(host, (node) => node.tagName === 'INPUT' && props(node)?.['aria-label'] === 'To');
    await React.act(async () => props(to).onChange({ target: { value: period.to } }));
    const groups = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Horizontal Group');
    await React.act(async () => props(groups).onChange({ target: { value: String(group.id) } }));
    const budgets = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(budgets).onChange({ target: { selectedOptions: [{ value: `fin:${budget.id}` }] } }));
    const revenueRow = find(host, (node) => node.tagName === 'TR' && node.textContent.includes('Revenue'));
    const revenue = revenueRow.textContent;
    assert.ok(revenue.includes('100%'));
    assert.ok(revenue.includes('$200.00'), revenue);
    assert.ok(!revenue.includes('€200.00'), revenue);
    assert.ok((revenue.match(/\$200\.00/g) ?? []).length >= 2, revenue);
    await React.act(async () => props(revenueRow).onClick());
    const detail = find(host, (node) => node.tagName === 'TR' && node.textContent.includes(income.code));
    assert.ok(detail.textContent.includes('$200.00'), detail.textContent);
  } finally { await React.act(async () => root.unmount()); globalThis.Date = RealDate; }
  db = postEntry(db, { journal: 'MISC', company: branch.id, date: '2026-04-01', lines: [{ account_id: income.id, debit: 40 }, { account_id: cash.id, credit: 40 }] }).db;
  db = postEntry(db, { journal: 'MISC', company: branch.id, state: 'draft', date: '2026-05-01', lines: [{ account_id: income.id, credit: 40 }, { account_id: cash.id, debit: 40 }] }).db;
  const request = { report: 'configurable', reportId: created.id, companyIds: [1, branch.id], groupId: group.id, ...period, budgetIds: [`fin:${budget.id}`] };
  assert.equal(buildReportTable(db, request).rows.find((row) => row.cells[0] === 'Revenue').cells.at(-1), '60%');
  assert.equal(buildReportTable(db, { ...request, includeUnposted: true }).rows.find((row) => row.cells[0] === 'Revenue').cells.at(-1), '100%');
});

test('grouped custom PDF accepts an owner foreign VAT position without widening standalone access', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'VAT branch' }); db = branch.db;
  db = setCompanies(db, { current: 1, allowed: [1, branch.id] });
  const fp = create(db, 'account.fiscal.position', { name: 'Owner foreign VAT', company_id: 1, foreign_vat: 'DE123456789' }); db = fp.db;
  const report = create(db, 'account.report', { name: 'Owner VAT report', company_id: 1, allow_foreign_vat: true, line_ids: [{ code: 'REV', name: 'Revenue', formula: 'type:income', sign: -1 }] }); db = report.db;
  const group = create(db, 'account.report.horizontal.group', { name: 'Owner VAT group', company_id: 1, report_ids: [report.id], rule_ids: [{ field: 'company', company_ids: [1] }] }); db = group.db;
  const options = { companyIds: [1, branch.id], fiscalPositionId: String(fp.id), ...period };
  assert.doesNotThrow(() => buildReportTable(db, { ...options, report: 'configurable', reportId: report.id, groupId: group.id }));
  assert.throws(() => buildReportTable(db, { ...options, report: 'pnl' }), /Fiscal position is not available/);
  const foreign = create(db, 'account.fiscal.position', { name: 'Branch foreign VAT', company_id: branch.id, foreign_vat: 'FR123456789' }); db = foreign.db;
  assert.throws(() => buildReportTable(db, { ...options, fiscalPositionId: String(foreign.id), report: 'configurable', reportId: report.id, groupId: group.id }), /Fiscal position is not available/);
  assert.throws(() => buildReportTable(db, { ...options, report: 'configurable', reportId: report.id, companyIds: [branch.id], groupId: group.id }), /another company/);
});

test('custom grouped PDF request carries the allowed company scope', () => {
  const source = readFileSync(new URL('./views/ConfigurableReport.jsx', import.meta.url), 'utf8');
  assert.match(source, /!statementKind && group \? \[reportCompany, \.\.\.companies\.map\(\(company\) => company\.id\)/);
});

test('a report with no company currency marks booked balances as unconfigured', async () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const income = account(db, 'income');
  const cash = account(db, 'asset_cash');
  db = postEntry(db, { journal: 'MISC', company: 1, date: '2026-03-01', lines: [{ account_id: income.id, credit: 100 }, { account_id: cash.id, debit: 100 }] }).db;
  const created = create(db, 'account.report', { name: 'Unconfigured currency', company_id: 1, line_ids: [{ code: 'REV', name: 'Revenue', formula: 'type:income', sign: -1, foldable: true }] }); db = created.db;
  db = create(db, 'account.report.column', { report_id: created.id, name: 'Balance', expression_label: 'balance', figure_type: 'monetary' }).db;
  db = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, currency_id: null } : company) } };
  const report = db.records['account.report'].find((item) => item.id === created.id);
  const pdf = buildReportTable(db, { report: 'configurable', reportId: created.id, companyId: 1, ...period });
  const pdfRow = pdf.rows.find((row) => row.cells[0] === 'Revenue');
  assert.ok(pdfRow.cells.some((cell) => String(cell).includes('100.00')));
  assert.ok(!pdfRow.cells.some((cell) => /[$€]/.test(String(cell))));
  const compared = compareConfigurableReport(db, report, [period], period, null, { companyIds: [1], reportingCompanyId: 1 });
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const spreadsheet = configurableReportExportRows(compared);
  assert.ok(spreadsheet.find((row) => row[0].trim() === 'Revenue').some((cell) => Number(cell) === 100));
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
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { id: created.id })));
    await React.act(async () => props(find(host, (node) => node.tagName === 'INPUT' && props(node)?.['aria-label'] === 'From')).onChange({ target: { value: period.from } }));
    await React.act(async () => props(find(host, (node) => node.tagName === 'INPUT' && props(node)?.['aria-label'] === 'To')).onChange({ target: { value: period.to } }));
    const row = find(host, (node) => node.tagName === 'TR' && node.textContent.includes('Revenue'));
    assert.ok(row.textContent.includes('100.00 (currency not configured)'), row.textContent);
    assert.ok(!row.textContent.includes('$'), row.textContent);
    await React.act(async () => props(row).onClick());
    const detail = find(host, (node) => node.tagName === 'TR' && node.textContent.includes(income.code));
    assert.ok(detail.textContent.includes('currency not configured'), detail.textContent);
  } finally { await React.act(async () => root.unmount()); }
});

test('fixed adjustments do not invent account-level budget details', () => {
  const db = seed();
  const acc = account(db, 'income');
  const leaf = { code: 'A', expression: { engine: 'domain', formula: '[["account_type","=","income"]]', subformula: '-sum' } };
  const adjusted = { code: 'ADJ', foldable: true, expression: { engine: 'aggregation', formula: 'A.balance + 100' } };
  const additive = { code: 'SUM', foldable: true, expression: { engine: 'aggregation', formula: 'A.balance * 2' } };
  const budget = { financial: true, companyId: 1, byAccount: new Map([[acc.id, -200]]) };
  const resolver = budgetLineResolver({ db, filteredDb: db, report: {}, period, rows: [leaf, adjusted, additive], companyIds: [1] });
  assert.equal(resolver.amountForLine(budget, adjusted), 300);
  assert.deepEqual(resolver.accountIds(budget, adjusted), []);
  assert.equal(resolver.amountForLine({ ...budget, accountFilter: true }, adjusted), null);
  assert.deepEqual(resolver.accountIds(budget, additive), [acc.id]);
});

test('PDF omits fixed-adjustment details while retaining additive account details', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const acc = account(db, 'income');
  const report = create(db, 'account.report', { name: 'Attribution', company_id: 1, filter_budgets: true, line_ids: [] }); db = report.db;
  for (const [code, sequence, engine, formula, subformula] of [['A', 1, 'domain', '[["account_type","=","income"]]', '-sum'], ['ADJ', 2, 'aggregation', 'A.balance + 100', 'sum'], ['ADD', 3, 'aggregation', 'A.balance * 2', 'sum']]) {
    const line = create(db, 'account.report.line', { report_id: report.id, name: code, code, sequence, foldable: code !== 'A' }); db = line.db;
    db = create(db, 'account.report.expression', { report_line_id: line.id, label: 'balance', engine, formula, subformula, date_scope: 'strict_range' }).db;
  }
  const budget = create(db, 'account.report.budget', { name: 'Attribution plan', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: acc.id, date: '2026-01-01', amount: -100 }).db;
  const table = buildReportTable(db, { report: 'configurable', reportId: report.id, companyId: 1, ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  const adjusted = table.rows.findIndex((row) => row.cells[0] === 'ADJ');
  const additive = table.rows.findIndex((row) => row.cells[0] === 'ADD');
  assert.ok(table.rows[adjusted].cells.at(-2).includes('200'));
  assert.equal(additive, adjusted + 1);
  assert.ok(table.rows[additive + 1].cells[0].includes(acc.name));
  assert.ok(table.rows[additive + 1].cells.at(-2).includes('200'));
});

test('zero current actual remains available despite hide-if-zero', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const report = findStatementReport(db, 'pnl', 1);
  const data = compareConfigurableReport(db, report, [period], period, null, { companyIds: [1], includeZeroRows: true });
  const sales = data.rows.find((line) => line.code === 'OPINC');
  db = write(db, 'account.report.line', sales.id, { hide_if_zero: true });
  const income = account(db, 'income');
  const cash = account(db, 'asset_cash');
  db = postEntry(db, { journal: 'MISC', company: 1, date: '2025-03-01', lines: [{ account_id: income.id, credit: 100 }, { account_id: cash.id, debit: 100 }] }).db;
  const actuals = budgetActuals(db, report, period, { companyIds: [1] });
  assert.equal(budgetActualFor(actuals, sales), 0);
  const budget = create(db, 'account.report.budget', { name: 'Zero actual', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -100 }).db;
  const table = buildReportTable(db, { report: 'pnl', companyId: 1, ...period, periods: [{ from: '2025-01-01', to: '2025-12-31' }, period], budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.equal(table.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '0%');
});

test('company domains use the budget company for shared accounts', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Domain company' }); db = branch.db;
  const shared = create(db, 'account.account', { code: '765010', name: 'Shared domain', account_type: 'income', company_ids: [1, branch.id] }); db = shared.db;
  const budget = { financial: true, companyId: branch.id, byAccount: new Map([[shared.id, 100]]) };
  const resolve = budgetLineResolver({ db, filteredDb: db, report: {}, period, companyIds: [1, branch.id] }).amountForLine;
  const line = (companyId) => ({ expression: { engine: 'domain', formula: JSON.stringify([['company_id', '=', companyId]]), subformula: 'sum' } });
  assert.equal(resolve(budget, line(branch.id)), 100);
  assert.equal(resolve(budget, line(1)), 0);
});

test('account detail cells reuse dated budget totals', () => {
  const db = seed();
  const a = account(db, 'income');
  const b = account(db, 'expense');
  let iterations = 0;
  const items = new Proxy([{ account_id: a.id, date: '2026-02-01', amount: 50 }, { account_id: b.id, date: '2026-03-01', amount: 75 }], {
    get(target, key, receiver) { if (key === Symbol.iterator) iterations++; return Reflect.get(target, key, receiver); },
  });
  const budget = { financial: true, companyId: 1, rate: 1, datedItems: items, byAccount: new Map([[a.id, 50], [b.id, 75]]) };
  const line = { expression: { engine: 'domain', formula: '[]', subformula: 'sum', date_scope: 'strict_range' } };
  const resolve = budgetLineResolver({ db, filteredDb: db, report: {}, period, companyIds: [1] }).amountForLine;
  assert.equal(resolve({ ...budget, byAccount: new Map([[a.id, 50]]) }, line), 50);
  assert.equal(resolve({ ...budget, byAccount: new Map([[b.id, 75]]) }, line), 75);
  for (let i = 0; i < 100; i++) assert.equal(resolve({ ...budget, byAccount: new Map([[a.id, 50]]) }, line), 50);
  assert.equal(iterations, 1);
});

test('invalid budget formulas surface instead of becoming blank cells', () => {
  const db = seed();
  const line = { expression: { engine: 'aggregation', formula: 'bad(' } };
  const resolve = budgetLineResolver({ db, filteredDb: db, report: {}, period, companyIds: [1] }).amountForLine;
  assert.throws(() => resolve({ financial: true, companyId: 1, byAccount: new Map() }, line), /Invalid aggregation formula/);
  assert.throws(() => resolve({ financial: true, companyId: 1, byAccount: new Map() }, { expression: { engine: 'aggregation', formula: 'UNKNOWN.balance' } }), /Unknown report expression/);
  const cyclic = { code: 'A', expression: { engine: 'aggregation', formula: 'A.balance' } };
  const cyclicResolver = budgetLineResolver({ db, filteredDb: db, report: {}, period, companyIds: [1], rows: [cyclic] }).amountForLine;
  assert.throws(() => cyclicResolver({ financial: true, companyId: 1, byAccount: new Map() }, cyclic), /Report expression cycle/);
  assert.throws(() => lineAccountType({ expression: { engine: 'domain', formula: '{' } }), SyntaxError);
});

test('undefined ungrouped ratio preserves independent attainment in screen and PDF', async () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const expense = account(db, 'expense');
  const cash = account(db, 'asset_cash');
  const partners = [];
  for (let index = 0; index < 3; index++) { const partner = create(db, 'res.partner', { name: `Group ${index}` }); db = partner.db; partners.push(partner.id); }
  for (const [partner, value] of [[partners[0], 100], [partners[1], 100], [partners[2], -200]]) {
    db = postEntry(db, { journal: 'MISC', company: 1, date: '2026-03-01', lines: [{ account_id: expense.id, partner_id: partner, debit: value > 0 ? value : 0, credit: value < 0 ? -value : 0 }, { account_id: cash.id, partner_id: partner, debit: value < 0 ? -value : 0, credit: value > 0 ? value : 0 }] }).db;
  }
  const report = findStatementReport(db, 'pnl', 1);
  for (const [code, engine, formula] of [['D', 'domain', '[["account_type","=","expense"]]'], ['R', 'aggregation', 'D.balance / D.balance'], ['RDEP', 'aggregation', 'R.balance + D.balance']]) {
    const line = create(db, 'account.report.line', { report_id: report.id, name: code, code }); db = line.db;
    db = create(db, 'account.report.expression', { report_line_id: line.id, label: 'balance', engine, formula, subformula: 'sum', date_scope: 'strict_range' }).db;
  }
  const group = create(db, 'account.report.horizontal.group', { name: 'Split partners', company_id: 1, report_ids: [report.id], rule_ids: [{ field: 'partner', partner_ids: partners.slice(0, 2) }] }); db = group.db;
  const budget = create(db, 'account.report.budget', { name: 'Failure plan', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: expense.id, date: '2026-01-01', amount: 100 }).db;
  assert.doesNotThrow(() => buildReportTable(db, { report: 'pnl', reportId: report.id, companyId: 1, groupId: group.id, ...period }));
  const table = buildReportTable(db, { report: 'pnl', reportId: report.id, companyId: 1, groupId: group.id, ...period, budgetIds: [`fin:${budget.id}`] });
  assert.equal(table.rows.find((row) => row.cells[0] === 'D').cells.at(-1), '0%');
  assert.equal(table.rows.find((row) => row.cells[0] === 'R').cells.at(-1), '');
  assert.equal(table.rows.find((row) => row.cells[0] === 'RDEP').cells.at(-1), '');
  assert.ok(budgetActuals(db, report, period, { companyIds: [1] }).diagnostics.some((item) => item.message === 'Division by zero'));
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore(); await store.commit(db);
  const host = makeEl('div'); host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node?.[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  const previousError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl' })));
    const selector = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Horizontal Group');
    await React.act(async () => props(selector).onChange({ target: { value: String(group.id) } }));
    const budgets = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(budgets).onChange({ target: { selectedOptions: [{ value: `fin:${budget.id}` }] } }));
    assert.ok(!find(host, (node) => props(node)?.role === 'alert' && node.textContent.includes('Division by zero')));
    assert.ok(!logged.some((args) => String(args[0]).includes('Could not compute the budget actuals')));
  } finally {
    console.error = previousError;
    await React.act(async () => root.unmount());
  }
});

test('multi-currency actuals and plans use the reporting currency', async () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const eur = search(db, 'res.currency').find((currency) => currency.name === 'EUR');
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2025-01-01', rate: 0.5, company_id: null }] });
  const branch = createCompany(db, { name: 'Euro company', currency_id: eur.id }); db = branch.db;
  db = setCompanies(db, { current: 1, allowed: [1, branch.id] });
  const income = account(db, 'income', branch.id);
  const cash = account(db, 'asset_cash', branch.id);
  db = postEntry(db, { journal: 'MISC', company: branch.id, date: '2026-03-01', lines: [{ account_id: income.id, credit: 100 }, { account_id: cash.id, debit: 100 }] }).db;
  const budget = create(db, 'account.report.budget', { name: 'Euro plan', company_id: branch.id }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -100 }).db;
  const table = buildReportTable(db, { report: 'pnl', companyIds: [1, branch.id], ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.equal(table.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '100%');
  assert.ok(String(table.rows.find((row) => row.cells[0] === 'Sales').cells[1]).includes('200'));
  const report = findStatementReport(db, 'pnl', 1);
  const options = { companyIds: [1, branch.id], reportingCompanyId: 1, includeZeroRows: true };
  const data = compareConfigurableReport(db, report, [period], period, null, options);
  data.budgetActuals = budgetActuals(db, report, period, options);
  const [column] = financialBudgetColumns(db, { budgetIds: [budget.id], period, companyIds: options.companyIds, reportingCompanyId: 1 });
  const resolver = budgetLineResolver({ db, filteredDb: db, report, period, rows: data.rows, companyIds: options.companyIds });
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const spreadsheet = configurableReportExportRows(data, new Set(), 'decimals', { budgetColumns: [column], budgetAmountForLine: resolver.amountForLine });
  assert.equal(spreadsheet.find((row) => row[0].trim() === 'Sales').at(-1), '100%');
  db = postEntry(db, { journal: 'MISC', company: branch.id, state: 'draft', date: '2026-04-01', lines: [{ account_id: income.id, credit: 100 }, { account_id: cash.id, debit: 100 }] }).db;
  const withDraft = buildReportTable(db, { report: 'pnl', companyIds: [1, branch.id], ...period, budgetIds: [`fin:${budget.id}`], includeUnposted: true, includeZeroRows: true });
  assert.equal(withDraft.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '200%');
  const postedOnly = buildReportTable(db, { report: 'pnl', companyIds: [1, branch.id], ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.equal(postedOnly.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '100%');
});

test('company groups restrict actuals and financial plans together', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const branch = createCompany(db, { name: 'Group branch' }); db = branch.db;
  db = setCompanies(db, { current: 1, allowed: [1, branch.id] });
  for (const [company, value] of [[1, 200], [branch.id, 100]]) {
    const income = account(db, 'income', company);
    const cash = account(db, 'asset_cash', company);
    db = postEntry(db, { journal: 'MISC', company, date: '2026-03-01', lines: [{ account_id: income.id, credit: value }, { account_id: cash.id, debit: value }] }).db;
  }
  const income = account(db, 'income', branch.id);
  const budget = create(db, 'account.report.budget', { name: 'Branch plan', company_id: branch.id }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: income.id, date: '2026-01-01', amount: -100 }).db;
  const other = create(db, 'account.report.budget', { name: 'Other plan', company_id: 1 }); db = other.db;
  const group = create(db, 'account.report.horizontal.group', { name: 'Branch only', company_id: 1, rule_ids: [{ field: 'company', company_ids: [branch.id] }] }); db = group.db;
  const table = buildReportTable(db, { report: 'pnl', companyIds: [1, branch.id], groupId: group.id, ...period, budgetIds: [`fin:${budget.id}`, `fin:${other.id}`], includeZeroRows: true });
  assert.equal(table.rows.find((row) => row.cells[0] === 'Sales').cells.at(-1), '100%');
  assert.ok(!table.columns.some((column) => column.label === 'Budget Other plan'));
  const empty = buildReportTable(db, { report: 'pnl', companyIds: [1], groupId: group.id, ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true });
  assert.ok(!empty.columns.some((column) => column.label === 'Budget Branch plan'));
});

test('screen uses the company group for available plans and attainment', async () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const branch = createCompany(db, { name: 'Screen branch' }); db = branch.db;
  db = setCompanies(db, { current: 1, allowed: [1, branch.id] });
  for (const [company, value] of [[1, 200], [branch.id, 100]]) {
    const income = account(db, 'income', company);
    const cash = account(db, 'asset_cash', company);
    db = postEntry(db, { journal: 'MISC', company, date: '2026-03-01', lines: [{ account_id: income.id, credit: value }, { account_id: cash.id, debit: value }] }).db;
  }
  const budget = create(db, 'account.report.budget', { name: 'Screen branch plan', company_id: branch.id }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: account(db, 'income', branch.id).id, date: '2026-01-01', amount: -100 }).db;
  const other = create(db, 'account.report.budget', { name: 'Screen excluded plan', company_id: 1 }); db = other.db;
  const group = create(db, 'account.report.horizontal.group', { name: 'Screen branch group', company_id: 1, rule_ids: [{ field: 'company', company_ids: [branch.id] }] }); db = group.db;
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
    const selector = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Horizontal Group');
    await React.act(async () => props(selector).onChange({ target: { value: String(group.id) } }));
    const budgets = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    assert.ok(budgets.textContent.includes('Screen branch plan'));
    assert.ok(!budgets.textContent.includes('Screen excluded plan'));
    await React.act(async () => props(budgets).onChange({ target: { selectedOptions: [{ value: `fin:${budget.id}` }, { value: `fin:${other.id}` }] } }));
    const sales = find(host, (node) => node.tagName === 'TR' && node.textContent.includes('Sales'));
    assert.ok(sales.textContent.includes('100%'));
  } finally { await React.act(async () => root.unmount()); }
});

test('custom report exposes the shared financial budget selector', async () => {
  let db = seed();
  const report = create(db, 'account.report', { name: 'Custom budget report', company_id: 1, filter_budgets: true, line_ids: [{ code: 'REV', name: 'Revenue', formula: 'type:income' }] }); db = report.db;
  const budget = create(db, 'account.report.budget', { name: 'Custom plan', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: account(db, 'income').id, date: '2026-01-01', amount: -100 }).db;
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
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { id: report.id })));
    const selector = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    assert.ok(selector);
    await React.act(async () => props(selector).onChange({ target: { selectedOptions: [{ value: `fin:${budget.id}` }] } }));
    assert.ok(find(host, (node) => node.tagName === 'THEAD').textContent.includes('Budget Custom plan'));
  } finally { await React.act(async () => root.unmount()); }
});

test('PDF budget selectors include drafts only when requested', () => {
  let db = seed();
  db = { ...db, records: { ...db.records, 'account.move': [], 'account.move.line': [] } };
  const expense = account(db, 'expense');
  const cash = account(db, 'asset_cash');
  db = postEntry(db, { journal: 'MISC', company: 1, state: 'draft', date: '2026-03-01', lines: [{ account_id: expense.id, debit: 100 }, { account_id: cash.id, credit: 100 }] }).db;
  const report = findStatementReport(db, 'pnl', 1);
  const line = db.records['account.report.line'].find((item) => item.report_id === report.id && item.code === 'EXP');
  const expr = db.records['account.report.expression'].find((item) => item.report_line_id === line.id && item.label === 'balance');
  db = write(db, 'account.report.expression', expr.id, { engine: 'account_codes', formula: `${expense.code}D`, subformula: 'sum', date_scope: 'strict_range' });
  const budget = create(db, 'account.report.budget', { name: 'Draft plan', company_id: 1 }); db = budget.db;
  db = create(db, 'account.report.budget.item', { budget_id: budget.id, account_id: expense.id, date: '2026-01-01', amount: 100 }).db;
  const options = { report: 'pnl', companyId: 1, ...period, budgetIds: [`fin:${budget.id}`], includeZeroRows: true };
  const draft = buildReportTable(db, { ...options, includeUnposted: true });
  assert.equal(draft.rows.find((row) => row.cells[0] === 'Expenses').cells.at(-1), '100%');
  db = write(db, 'account.report', report.id, { filter_cash_basis: false });
  const unsupportedCash = buildReportTable(db, { ...options, includeUnposted: true, cashBasis: true });
  assert.equal(unsupportedCash.rows.find((row) => row.cells[0] === 'Expenses').cells.at(-1), '100%');
  const posted = buildReportTable(db, options);
  assert.ok(!String(posted.rows.find((row) => row.cells[0] === 'Expenses').cells.at(-2)).includes('100'));
});
