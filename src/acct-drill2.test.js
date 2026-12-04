import test from 'node:test';
import assert from 'node:assert/strict';
import './models/index.js';
import { register } from 'node:module';
import { seed } from './seed.js';
import { create, search } from './orm.js';
import { cashFlow } from './models/reports.js';
import { cashFlowIndirect } from './models/cashFlowIndirect.js';
import { cashFlowDirectDrill, cashFlowIndirectDrill } from './models/reportDrills.js';
import { budgetReport, profitAndLossBudgetColumns } from './models/analyticplus.js';
import { analyticActualLines } from './models/finance.js';
import { postMove } from './models/accounting.js';
import { reportJournalItemsHref } from './views/reportDrill.js';
register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const PERIOD = { from: '2000-01-01', to: '2099-12-31' };
const cents = (value) => Math.round((Number(value) || 0) * 100) / 100;

/** Mount a view in the test DOM and return the host plus the React props helper. */
async function mount() {
  const { setupDom, find } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const props = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  const all = (node, predicate) => [...(predicate(node) ? [node] : []), ...(node.childNodes ?? []).flatMap((child) => all(child, predicate))];
  return { React, root, host, find, props, all, store };
}

test('DRILL2-1 cash flow drill totals equal the clicked amounts and respect the company scope', () => {
  let db = seed();
  const other = create(db, 'res.company', { name: 'Drill Company 2', currency_id: 1 });
  db = other.db;
  const bank = search(db, 'account.account').find((account) => account.code === '101401');
  const expense = search(db, 'account.account').find((account) => account.account_type === 'expense');
  const journal = create(db, 'account.journal', { name: 'Drill General', code: 'DRL2', type: 'general', company_id: 2 });
  db = journal.db;
  const foreign = create(db, 'account.move', {
    move_type: 'entry', invoice_date: '2026-02-02', company_id: 2, journal_id: journal.id,
    line_ids: [{ account_id: bank.id, credit: 30 }, { account_id: expense.id, debit: 30 }],
  });
  db = postMove(foreign.db, foreign.id);

  const report = cashFlow(db, { ...PERIOD, company_id: 1, includeSources: true });
  assert.ok(report.lines.length >= 2, 'the direct cash flow reports account lines');
  for (const line of report.lines) {
    const drill = cashFlowDirectDrill(db, { ...PERIOD, company_id: 1, accountId: line.account.id, section: line.section });
    assert.ok(drill.items.length, `drill lists the journal items of ${line.account.code}`);
    assert.equal(drill.total, line.amount, `drill of ${line.account.code} totals the clicked amount`);
    assert.equal(cents(drill.items.reduce((sum, item) => sum + item.drill_amount, 0)), drill.total);
    assert.ok(drill.items.every((item) => (item.company_id ?? 1) === 1), 'the drill keeps the company scope');
    assert.ok(!drill.moveIds.includes(foreign.id), 'the drill excludes another company');
  }
  for (const section of ['operating', 'investing', 'financing']) {
    const expected = cents(report.lines.filter((line) => line.section === section).reduce((sum, line) => sum + line.amount, 0));
    const drill = cashFlowDirectDrill(db, { ...PERIOD, company_id: 1, section });
    assert.equal(drill.total, expected, `drill of the ${section} section totals the clicked amount`);
  }
});

test('DRILL2-2 indirect cash flow drill totals equal the report line amounts', () => {
  const db = seed();
  const report = cashFlowIndirect(db, { ...PERIOD, company_id: 1, includeSources: true });
  const drillable = report.lines.filter((line) => line.drillable);
  assert.ok(drillable.length >= 2, 'the indirect cash flow exposes drillable lines');
  for (const line of drillable) {
    const drill = cashFlowIndirectDrill(db, { ...PERIOD, company_id: 1, code: line.code });
    assert.equal(drill.exact, true, `${line.code} is fully explained by its items`);
    assert.equal(drill.total, line.amount, `drill of ${line.code} totals the line amount`);
    assert.ok(drill.items.length, `drill of ${line.code} lists journal items`);
  }
  const netProfit = cashFlowIndirectDrill(db, { ...PERIOD, company_id: 1, code: 'CF_OP_EBIT' });
  const pnl = cashFlowIndirect(db, { ...PERIOD, company_id: 1 }).byCode.CF_OP_EBIT;
  assert.equal(netProfit.total, pnl, 'the net profit drill totals the net profit line');
});

test('DRILL2-3 journal items opens the cash flow drill with the drilled items and their total', async () => {
  const db = seed();
  const { React, root, host, find, all, store } = await mount();
  await store.commit(db);
  try {
    const { JournalItems } = await import('./views/JournalItems.jsx');
    const report = cashFlow(db, { ...PERIOD, company_id: 1, includeSources: true });
    const line = report.lines[0];
    const href = reportJournalItemsHref({ period: PERIOD, companyId: 1, cashFlowAccount: line.account.id, cashFlowSection: line.section });
    assert.ok(href.includes(`cashFlowAccount=${line.account.id}`));
    globalThis.location = { hash: href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const drill = cashFlowDirectDrill(db, { ...PERIOD, company_id: 1, accountId: line.account.id, section: line.section });
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, drill.items.length, 'the drill lists exactly the drilled journal items');
    const footer = find(host, (node) => node.tagName === 'TFOOT');
    const drillCells = all(footer, (node) => node.tagName === 'TD' && node.className === 'num');
    assert.ok(drillCells.some((cell) => Math.abs(Number(cell.textContent.replace(/[^0-9.-]/g, '')) - cents(drill.total)) < 0.02), 'the drill total equals the clicked amount');
  } finally { await React.act(async () => root.unmount()); }
});

test('DRILL2-4 invoice analysis drill returns exactly the matching invoice lines', async () => {
  const db = seed();
  const { React, root, host, find, props, all } = await mount();
  try {
    const { Pivot } = await import('./views/Pivot.jsx');
    const { groupRecords } = await import('./orm.js');
    const records = search(db, 'account.invoice.report');
    assert.ok(records.length >= 2, 'the invoice analysis reports invoice lines');
    let drilled = null;
    await React.act(async () => root.render(React.createElement(Pivot, {
      db, model: 'account.invoice.report', records, groupBy: ['partner_id'],
      onDrill: (rows) => { drilled = rows; },
    })));
    const rowButton = find(host, (node) => node.tagName === 'BUTTON' && node.parentNode?.tagName === 'TH');
    assert.ok(rowButton, 'the group row offers a drill');
    await React.act(async () => props(rowButton).onClick());
    const groups = groupRecords(db, 'account.invoice.report', records, 'partner_id');
    assert.equal(drilled.length, groups[0].records.length, 'the row drill returns the lines of the group');
    assert.ok(drilled.every((record) => records.some((candidate) => candidate.id === record.id)), 'the drill stays inside the filtered records');
    const cellButton = all(host, (node) => node.tagName === 'BUTTON' && node.parentNode?.tagName === 'TD')[0];
    await React.act(async () => props(cellButton).onClick());
    assert.ok(drilled.length >= 1, 'the cell drill returns the matching invoice lines');
    assert.ok(drilled.every((record) => records.some((candidate) => candidate.id === record.id)));
  } finally { await React.act(async () => root.unmount()); }
});

test('DRILL2-5 analytic report drill opens exactly the matching analytic items', async () => {
  let db = seed();
  const projectsPlan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Drill project', plan_id: projectsPlan?.id });
  db = analytic.db;
  const expense = search(db, 'account.account').find((account) => account.account_type === 'expense');
  const bank = search(db, 'account.account').find((account) => account.code === '101401');
  const move = create(db, 'account.move', {
    move_type: 'entry', invoice_date: '2026-03-03', company_id: 1,
    line_ids: [{ account_id: expense.id, debit: 80, analytic_distribution: { [analytic.id]: 100 } }, { account_id: bank.id, credit: 80 }],
  });
  db = postMove(move.db, move.id);

  const period = { from: '2026-03-01', to: '2026-03-31' };
  const lines = analyticActualLines(db, { ...period, company_id: 1, account_id: analytic.id });
  assert.equal(lines.length, 1, 'the analytic report lists the matching analytic items');

  const { React, root, host, find, props, store } = await mount();
  await store.commit(db);
  try {
    const { REPORTS } = await import('./views/Reports.jsx');
    const { JournalItems } = await import('./views/JournalItems.jsx');
    await React.act(async () => root.render(React.createElement('table', null, React.createElement(REPORTS.analytic.Body, {
      db, period, companyId: 1,
    }))));
    const link = find(host, (node) => node.tagName === 'A' && props(node)?.href?.includes(`analytics=${analytic.id}`));
    assert.ok(link, 'the analytic amount drills to its analytic items');
    globalThis.location = { hash: props(link).href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: props(link).href })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, 1, 'the drill lists exactly the matching analytic items');
    assert.ok(body.textContent.includes('Drill cost') || body.textContent.includes('80'));
  } finally { await React.act(async () => root.unmount()); }
});

test('DRILL2-6 profit and loss budget columns total the budget planned amount', async () => {
  let db = seed();
  const income = search(db, 'account.account').find((account) => account.account_type === 'income');
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const budget = create(db, 'account.budget', {
    name: 'Drill P&L budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [{ planned: 5000, account_id: income.id }],
  });
  db = budget.db;
  const entries = budgetReport(db, budget.id, period.to, { period, company_id: 1 });
  assert.equal(entries[0].planned, 5000, 'the budget plans the amount for the period');
  const columns = profitAndLossBudgetColumns(db, { budgetIds: [budget.id], period, company_id: 1 });
  assert.equal(columns.length, 1);
  assert.equal(columns[0].planned, 5000, 'the budget column totals the budget planned amount');
  assert.equal(columns[0].byAccount.get(income.id), 5000, 'the budget column carries the account amount');

  const { React, root, host, find, props, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    assert.ok(select, 'the profit and loss report offers a budgets filter');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));
    const header = find(host, (node) => node.tagName === 'THEAD');
    assert.ok(header.textContent.includes('Budget'), 'the budget column is added to the report');
    const footer = find(host, (node) => node.tagName === 'TFOOT');
    assert.ok(footer, 'the budget column has a total');
    assert.ok(footer.textContent.replace(/[^0-9.]/g, '').includes('5000'), 'the budget total equals the budget planned amount');
  } finally { await React.act(async () => root.unmount()); }
});
