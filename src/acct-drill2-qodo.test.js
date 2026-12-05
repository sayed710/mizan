import test from 'node:test';
import assert from 'node:assert/strict';
import './models/index.js';
import { register } from 'node:module';
import { seed } from './seed.js';
import { create, read, search, unlink, write } from './orm.js';
import { cashFlow } from './models/reports.js';
import { cashFlowDirectDrill } from './models/reportDrills.js';
import { profitAndLossBudgetColumns } from './models/analyticplus.js';
import { postMove } from './models/accounting.js';
import { reportJournalItemsHref } from './views/reportDrill.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const PERIOD = { from: '2000-01-01', to: '2099-12-31' };
const cents = (value) => Math.round((Number(value) || 0) * 100) / 100;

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

test('QODO-1 CashFlowIndirect renders drill links on reconcilable lines', async () => {
  const db = seed();
  const { React, root, host, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { CashFlowIndirect } = await import('./views/CashFlowIndirect.jsx');
    await React.act(async () => root.render(React.createElement('table', null, React.createElement(CashFlowIndirect, { db, period: PERIOD, companyId: 1 }))));
    const links = all(host, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes('cashFlowLine='));
    assert.ok(links.length >= 1, 'reconcilable indirect cash flow lines must render cashFlowLine drill links');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-2 Empty cash flow drill shows zero items and zero-value sections have no drill link', async () => {
  const db = seed();
  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { JournalItems } = await import('./views/JournalItems.jsx');
    const { CashFlow } = await import('./views/FinanceReports.jsx');
    const href = reportJournalItemsHref({ period: PERIOD, companyId: 1, cashFlowSection: 'investing' });
    globalThis.location = { hash: href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, 0, 'empty cash flow drill must show 0 rows, not all journal items');

    await React.act(async () => root.render(React.createElement('table', null, React.createElement(CashFlow, { db, period: PERIOD, companyId: 1 }))));
    const investingLink = all(host, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes('cashFlowSection=investing'));
    assert.equal(investingLink.length, 0, 'zero-value cash flow section must not render a drill link');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-3 Earlier advance applied during report period appears in direct cash flow drill', async () => {
  let db = seed();
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const receivable = search(db, 'account.account').find((a) => a.account_type === 'asset_receivable' && (a.company_id ?? 1) === 1);
  const income = search(db, 'account.account').find((a) => a.code === '400000');

  const advance = create(db, 'account.move', {
    move_type: 'entry', date: '2026-01-10', invoice_date: '2026-01-10', company_id: 1, journal_id: bankJournal.id,
    line_ids: [
      { account_id: bank.id, debit: 120, partner_id: 1 },
      { account_id: receivable.id, credit: 120, partner_id: 1 },
    ],
  });
  db = postMove(advance.db, advance.id);

  const inv = create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-02-05', date: '2026-02-05', company_id: 1,
    invoice_line_ids: [{ account_id: income.id, qty: 1, price_unit: 120, tax: 0 }],
  });
  db = postMove(inv.db, inv.id);
  db = write(db, 'account.move', inv.id, {
    amount_paid: 120,
    payment_date: '2026-02-05',
    payments: [{ move_id: advance.id, date: '2026-02-05', amount: 120, company_amount: 120 }],
  });

  const feb = { from: '2026-02-01', to: '2026-02-28' };
  const report = cashFlow(db, { ...feb, company_id: 1, includeSources: true });
  const incomeLine = report.lines.find((l) => l.account.id === income.id);
  assert.ok(incomeLine && incomeLine.amount === 120, 'February cash flow includes the applied January advance');

  const drill = cashFlowDirectDrill(db, { ...feb, company_id: 1, accountId: income.id, section: incomeLine.section });
  assert.equal(drill.items.length, 1, 'drill must include the January advance cash leg');
  assert.equal(drill.items[0].move_id, advance.id);
  assert.equal(drill.total, 120);

  const { React, root, host, find, store } = await mount();
  await store.commit(db);
  try {
    const { JournalItems } = await import('./views/JournalItems.jsx');
    const href = reportJournalItemsHref({ period: feb, companyId: 1, cashFlowAccount: income.id, cashFlowSection: incomeLine.section });
    globalThis.location = { hash: href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, 1, 'JournalItems must display the earlier advance cash leg');
    assert.ok(rows[0].textContent.includes('120'));
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-4 Analytic detail links filter to the clicked line rather than the whole move', async () => {
  let db = seed();
  const plan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Shared Move Project', plan_id: plan.id });
  db = analytic.db;
  const expenses = search(db, 'account.account').filter((a) => a.account_type === 'expense');
  const exp1 = expenses[0];
  const exp2 = expenses[1] ?? expenses[0];
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  const move = create(db, 'account.move', {
    move_type: 'entry', invoice_date: '2026-04-02', date: '2026-04-02', company_id: 1,
    line_ids: [
      { account_id: exp1.id, name: 'First Expense', debit: 80, analytic_distribution: { [analytic.id]: 100 } },
      { account_id: exp2.id, name: 'Second Expense', debit: 50, analytic_distribution: { [analytic.id]: 100 } },
      { account_id: bank.id, credit: 130 },
    ],
  });
  db = postMove(move.db, move.id);

  const period = { from: '2026-04-01', to: '2026-04-30' };
  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { REPORTS } = await import('./views/Reports.jsx');
    const { JournalItems } = await import('./views/JournalItems.jsx');
    await React.act(async () => root.render(React.createElement('table', null, React.createElement(REPORTS.analytic.Body, { db, period, companyId: 1 }))));
    const detailLinks = all(host, (node) => node.tagName === 'TR' && node.className === 'rep-detail')
      .map((row) => find(row, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes('move=')))
      .filter(Boolean);
    assert.equal(detailLinks.length, 2, 'both analytic detail rows link to journal items');
    const href1 = props(detailLinks[0]).href;
    const href2 = props(detailLinks[1]).href;
    assert.notEqual(href1, href2, 'detail links for two lines in one move must be distinct');

    globalThis.location = { hash: href1 };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href1 })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, 1, 'clicking the first detail line opens only its journal line');
    assert.ok(rows[0].textContent.includes('80'), 'first detail drill shows only 80');

    // Same account AND same analytic account on two lines of one move must still resolve individually.
    let sameAccDb = seed();
    const sharedPlan = search(sameAccDb, 'account.analytic.plan')[0];
    const sharedAnalytic = create(sameAccDb, 'account.analytic.account', { name: 'Same Account Project', plan_id: sharedPlan.id });
    sameAccDb = sharedAnalytic.db;
    const sharedExp = search(sameAccDb, 'account.account').find((a) => a.account_type === 'expense');
    const sharedBank = search(sameAccDb, 'account.account').find((a) => a.code === '101401');
    const sharedMove = create(sameAccDb, 'account.move', {
      move_type: 'entry', invoice_date: '2026-04-03', date: '2026-04-03', company_id: 1,
      line_ids: [
        { account_id: sharedExp.id, name: 'Line Alpha', debit: 40, analytic_distribution: { [sharedAnalytic.id]: 100 } },
        { account_id: sharedExp.id, name: 'Line Beta', debit: 60, analytic_distribution: { [sharedAnalytic.id]: 100 } },
        { account_id: sharedBank.id, credit: 100 },
      ],
    });
    sameAccDb = postMove(sharedMove.db, sharedMove.id);
    await store.commit(sameAccDb);
    await React.act(async () => root.render(React.createElement('table', null, React.createElement(REPORTS.analytic.Body, { db: sameAccDb, period, companyId: 1 }))));
    const sameAccLinks = all(host, (node) => node.tagName === 'TR' && node.className === 'rep-detail')
      .map((row) => find(row, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes(`move=${sharedMove.id}`)))
      .filter(Boolean);
    assert.equal(sameAccLinks.length, 2);
    const secondHref = props(sameAccLinks[1]).href;
    globalThis.location = { hash: secondHref };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: secondHref })));
    const sameAccRows = find(host, (node) => node.tagName === 'TBODY').childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(sameAccRows.length, 1, 'same-account analytic detail link isolates its single journal line');
    assert.ok(sameAccRows[0].textContent.includes('60'), 'second line drill shows only 60');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-5 Analytic report avoids journal-item links for move-free analytic lines', async () => {
  let db = seed();
  const plan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Timesheet Only Project', plan_id: plan.id });
  db = analytic.db;
  const line = create(db, 'account.analytic.line', {
    name: 'Manual Cost', date: '2026-04-05', account_id: analytic.id, amount: -75, company_id: 1,
  });
  db = line.db;

  const period = { from: '2026-04-01', to: '2026-04-30' };
  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { REPORTS } = await import('./views/Reports.jsx');
    await React.act(async () => root.render(React.createElement('table', null, React.createElement(REPORTS.analytic.Body, { db, period, companyId: 1 }))));
    const detailRow = all(host, (node) => node.tagName === 'TR' && node.className === 'rep-detail')
      .find((row) => row.textContent.includes('Manual Cost'));
    assert.ok(detailRow);
    const amountLink = all(detailRow, (node) => node.tagName === 'A' && node.textContent.includes('75'))[0];
    assert.ok(amountLink, 'move-free detail amount still links to its analytic line');
    assert.equal(props(amountLink).href, `#/open/account.analytic.line/${line.id}`, 'move-free detail amount must link to account.analytic.line, not journal-items');

    const totalRow = find(host, (node) => node.tagName === 'TR' && node.className === 'rep-total' && node.textContent.includes('Timesheet Only Project'));
    const totalLinks = all(totalRow, (node) => node.tagName === 'A');
    assert.ok(totalLinks.every((a) => !String(props(a)?.href ?? '').includes('journal-items')), 'account total containing move-free lines must not link solely to journal-items');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-6 Profit totals (Gross Profit and Net Profit) show budget and achievement cells', async () => {
  let db = seed();
  const income = search(db, 'account.account').find((a) => a.account_type === 'income');
  const cogs = search(db, 'account.account').find((a) => a.account_type === 'expense_direct_cost');
  const expense = search(db, 'account.account').find((a) => a.account_type === 'expense');
  const receivable = search(db, 'account.account').find((a) => a.account_type === 'asset_receivable');
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  // A period of its own keeps the seeded demo activity out of the achievement percentages.
  const period = { from: '2019-01-01', to: '2019-12-31' };
  const move = create(db, 'account.move', {
    move_type: 'entry', date: '2019-06-01', invoice_date: '2019-06-01', company_id: 1,
    line_ids: [
      { account_id: income.id, credit: 5000 },
      { account_id: receivable.id, debit: 5000 },
      { account_id: cogs.id, debit: 2000 },
      { account_id: expense.id, debit: 500 },
      { account_id: bank.id, credit: 2500 },
    ],
  });
  db = postMove(move.db, move.id);
  const budget = create(db, 'account.budget', {
    name: 'Profit Totals Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [
      { planned: 5000, account_id: income.id },
      { planned: 2000, account_id: cogs.id },
      { planned: 1000, account_id: expense.id },
    ],
  });
  db = budget.db;

  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const periodSelect = all(host, (node) => node.tagName === 'SELECT')
      .find((node) => all(node, (child) => child.tagName === 'OPTION').some((option) => props(option)?.value === 'custom'));
    await React.act(async () => props(periodSelect).onChange({ target: { value: 'custom' } }));
    const fromInput = find(host, (node) => node.tagName === 'INPUT' && props(node)?.['aria-label'] === 'From');
    await React.act(async () => props(fromInput).onChange({ target: { value: period.from } }));
    const toInput = all(host, (node) => node.tagName === 'INPUT').find((node) => node.parentNode?.textContent?.trim() === 'To');
    await React.act(async () => props(toInput).onChange({ target: { value: period.to } }));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));
    const grossRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('Gross Profit'));
    const netRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('Net Profit'));
    assert.ok(grossRow.textContent.replace(/[^0-9.]/g, '').includes('3000'), 'Gross Profit row shows budget 3000 (5000 - 2000)');
    assert.ok(grossRow.textContent.includes('100%'), 'Gross Profit row shows achievement %');
    assert.ok(netRow.textContent.replace(/[^0-9.]/g, '').includes('2000'), 'Net Profit row shows budget 2000 (3000 - 1000)');
    assert.ok(netRow.textContent.includes('125%'), 'Net Profit row shows achievement 125% (2500 / 2000)');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-7 Budgeted accounts with no postings still appear on P&L report and account rows', async () => {
  let db = seed();
  const unusedExpense = create(db, 'account.account', { code: '699900', name: 'Unused Planned Expense', account_type: 'expense', company_id: 1 });
  db = unusedExpense.db;
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const budget = create(db, 'account.budget', {
    name: 'No Postings Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [{ planned: 1234, account_id: unusedExpense.id }],
  });
  db = budget.db;

  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));
    const expRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('Expenses'));
    assert.ok(expRow.textContent.replace(/[^0-9.]/g, '').includes('1234'), 'Expenses row includes budget for zero-posting account');
    await React.act(async () => props(expRow).onClick());
    const accRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('699900 Unused Planned Expense'));
    assert.ok(accRow, 'unfolded Expenses row includes zero-posting budgeted account');
    assert.ok(accRow.textContent.replace(/[^0-9.]/g, '').includes('1234'), 'account row shows its planned budget 1234');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-8 All-company P&L exposes and computes budgets owned by non-primary companies', async () => {
  let db = seed();
  const c2 = create(db, 'res.company', { name: 'Second Budget Co', currency_id: 1 });
  db = c2.db;
  db = { ...db, settings: { ...db.settings, current_company_id: 1, allowed_company_ids: [1, c2.id] } };
  const c2Income = create(db, 'account.account', { code: '400002', name: 'C2 Sales', account_type: 'income', company_id: c2.id });
  db = c2Income.db;
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const c2Budget = create(db, 'account.budget', {
    name: 'Company 2 Budget', company_id: c2.id, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [{ planned: 4321, account_id: c2Income.id }],
  });
  db = c2Budget.db;

  const { React, root, host, find, props, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    assert.ok(select && select.textContent.includes('Company 2 Budget'), 'All-company P&L offers non-primary company budget');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(c2Budget.id) }] } }));
    const footer = find(host, (node) => node.tagName === 'TFOOT');
    assert.ok(footer.textContent.replace(/[^0-9.]/g, '').includes('4321'), 'Company 2 budget computes its planned total');

    // Foreign-currency non-primary company budget converts to the reporting currency on All-company P&L.
    const eur = create(db, 'res.currency', { name: 'EUR', symbol: '€', rounding: 0.01, rate_ids: [{ date: '2000-01-01', rate: 0.5 }] });
    db = eur.db;
    const c3 = create(db, 'res.company', { name: 'Euro Budget Co', currency_id: eur.id });
    db = c3.db;
    db = { ...db, settings: { ...db.settings, current_company_id: 1, allowed_company_ids: [1, c2.id, c3.id] } };
    const c3Income = create(db, 'account.account', { code: '400003', name: 'C3 Sales', account_type: 'income', company_id: c3.id });
    db = c3Income.db;
    const c3Budget = create(db, 'account.budget', {
      name: 'Company 3 EUR Budget', company_id: c3.id, state: 'confirmed',
      date_from: period.from, date_to: period.to,
      lines: [{ planned: 500, account_id: c3Income.id }],
    });
    db = c3Budget.db;
    const [convertedCol] = profitAndLossBudgetColumns(db, { budgetIds: [c3Budget.id], period, company_id: 1 });
    assert.equal(convertedCol.planned, 1000, 'EUR 500 at 0.5 EUR/USD converts to USD 1000');
    assert.equal(convertedCol.byAccount.get(c3Income.id), 1000);
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-9 Analytic-only budget plans are explicitly presented instead of appearing only in footer', async () => {
  let db = seed();
  const plan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Analytic Only Plan', plan_id: plan.id });
  db = analytic.db;
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const budget = create(db, 'account.budget', {
    name: 'Analytic Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [{ planned: 777, analytic_account_id: analytic.id }],
  });
  db = budget.db;

  const { React, root, host, find, props, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));
    const body = find(host, (node) => node.tagName === 'TBODY');
    assert.ok(body.textContent.replace(/[^0-9.]/g, '').includes('777'), 'unmatched analytic-only plan amount is explicitly presented in the report body');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-10 Hierarchy group rows render budget and achievement cells', async () => {
  let db = seed();
  const group = create(db, 'account.group', { name: 'Operating Costs Group', code_prefix_start: '600', company_id: 1 });
  db = group.db;
  const exp = create(db, 'account.account', { code: '600999', name: 'Grouped Expense', account_type: 'expense', company_id: 1, group_id: group.id });
  db = exp.db;
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const move = create(db, 'account.move', {
    move_type: 'entry', date: period.from, invoice_date: period.from, company_id: 1,
    line_ids: [{ account_id: exp.id, debit: 250 }, { account_id: bank.id, credit: 250 }],
  });
  db = postMove(move.db, move.id);
  const budget = create(db, 'account.budget', {
    name: 'Hierarchy Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [{ planned: 1000, account_id: exp.id }],
  });
  db = budget.db;

  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const hierarchyCheckbox = find(host, (node) => node.tagName === 'INPUT' && props(node)?.type === 'checkbox' && node.parentNode?.textContent?.includes('Account Parents'));
    await React.act(async () => props(hierarchyCheckbox).onChange({ target: { checked: true } }));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));
    const expRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('Expenses'));
    await React.act(async () => props(expRow).onClick());
    const groupRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('Operating Costs Group'));
    assert.ok(groupRow, 'hierarchy group row is rendered');
    const headerCols = find(host, (node) => node.tagName === 'THEAD').childNodes[0].childNodes.filter((n) => n.tagName === 'TH').length;
    const groupCols = groupRow.childNodes.filter((n) => n.tagName === 'TD').length;
    assert.equal(groupCols, headerCols, 'hierarchy group row must include budget and achievement cells');
    assert.ok(groupRow.textContent.replace(/[^0-9.]/g, '').includes('1000'), 'group row shows summed budget 1000');
    assert.ok(groupRow.textContent.includes('25%'), 'group row shows group achievement 25%');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-11 Duplicate identical cash legs keep distinct odd-cent rounding shares', async () => {
  let db = seed();
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  const income = search(db, 'account.account').find((a) => a.code === '400000');
  const otherIncome = search(db, 'account.account').find((a) => a.account_type === 'income_other');
  const tax = search(db, 'account.tax')[0];
  // Two otherwise identical cash legs keep one journal identity: the drill must not lose a share.
  const move = create(db, 'account.move', {
    move_type: 'entry', date: '2026-05-10', invoice_date: '2026-05-10', company_id: 1,
    line_ids: [
      { account_id: bank.id, debit: 50, tax_id: tax.id, name: 'Manual tax line' },
      { account_id: bank.id, debit: 50, tax_id: tax.id, name: 'Manual tax line' },
      { account_id: income.id, credit: 33.33 },
      { account_id: otherIncome.id, credit: 66.67 },
    ],
  });
  db = postMove(move.db, move.id);

  const period = { from: '2026-05-01', to: '2026-05-31' };
  const { React, root, host, find, all, store } = await mount();
  await store.commit(db);
  try {
    const { JournalItems } = await import('./views/JournalItems.jsx');
    const href = reportJournalItemsHref({ period, companyId: 1, cashFlowAccount: income.id, cashFlowSection: 'operating' });
    globalThis.location = { hash: href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, 2, 'both identical cash legs are displayed');
    const footer = find(host, (node) => node.tagName === 'TFOOT');
    const drillCells = all(footer, (node) => node.tagName === 'TD' && node.className === 'num');
    const rowAmounts = rows.map((row) => row.childNodes[row.childNodes.length - 2].textContent);
    assert.ok(rowAmounts.some((txt) => txt.includes('16.67')) && rowAmounts.some((txt) => txt.includes('16.66')), `expected split shares 16.67 and 16.66, got ${JSON.stringify(rowAmounts)}`);
    assert.ok(drillCells.some((cell) => Math.abs(Number(cell.textContent.replace(/[^0-9.-]/g, '')) - 33.33) < 0.005), 'footer drill total must equal 33.33, not 33.32');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-12 Bad budget shows inline error instead of crashing the P&L page', async () => {
  let db = seed();
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const badBudget = create(db, 'account.budget', {
    name: 'Broken Account Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [{ planned: 500, account_id: 999999 }],
  });
  db = badBudget.db;

  const { React, root, host, find, props, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(badBudget.id) }] } }));
    const alert = find(host, (node) => props(node)?.role === 'alert');
    assert.ok(alert && alert.textContent.includes('Budget account not found'), 'bad budget displays inline alert instead of throwing');
    assert.ok(find(host, (node) => node.tagName === 'TABLE'), 'P&L report table still renders');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-13 Prefix budget lines exclude archived, non-P&L, and other-company accounts', () => {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'EUR', symbol: '€', rounding: 0.01 });
  db = eur.db;
  const c2 = create(db, 'res.company', { name: 'Other Co', currency_id: eur.id });
  db = c2.db;
  const activePnl = create(db, 'account.account', { code: '677001', name: 'Active P&L', account_type: 'expense', company_id: 1 });
  db = activePnl.db;
  const archivedPnl = create(db, 'account.account', { code: '677002', name: 'Archived P&L', account_type: 'expense', company_id: 1, active: false });
  db = archivedPnl.db;
  const balanceSheetAcc = create(db, 'account.account', { code: '677003', name: 'Non-P&L BS', account_type: 'asset_current', company_id: 1 });
  db = balanceSheetAcc.db;
  const otherCompanyPnl = create(db, 'account.account', { code: '677004', name: 'Foreign Co P&L', account_type: 'expense', company_id: c2.id });
  db = otherCompanyPnl.db;

  const budget = create(db, 'account.budget', {
    name: 'Prefix Scope Budget', company_id: 1, state: 'confirmed',
    date_from: '2026-01-01', date_to: '2026-12-31',
    lines: [{ planned: 1000, general_account: '677' }],
  });
  db = budget.db;

  const [col] = profitAndLossBudgetColumns(db, { budgetIds: [budget.id], period: { from: '2026-01-01', to: '2026-12-31' }, company_id: 1 });
  assert.equal(col.byAccount.get(activePnl.id), 1000, 'full planned amount goes to the single eligible active P&L account');
  assert.equal(col.byAccount.has(archivedPnl.id), false);
  assert.equal(col.byAccount.has(balanceSheetAcc.id), false);
  assert.equal(col.byAccount.has(otherCompanyPnl.id), false);
  assert.equal(col.unmatched, 0);
});

test('QODO-14 Multi-currency drill_amount cells format in reporting sumCurrency', async () => {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'EUR', symbol: '€', rounding: 0.01, rate_ids: [{ date: '2026-01-01', rate: 0.5 }] });
  db = eur.db;
  const c2 = create(db, 'res.company', { name: 'Euro Co', currency_id: eur.id });
  db = c2.db;
  db = { ...db, settings: { ...db.settings, current_company_id: 1, allowed_company_ids: [1, c2.id] } };
  const c2Bank = create(db, 'account.account', { code: '101499', name: 'C2 Bank', account_type: 'asset_cash', company_id: c2.id });
  db = c2Bank.db;
  const c2Expense = create(db, 'account.account', { code: '600499', name: 'C2 Exp', account_type: 'expense', company_id: c2.id });
  db = c2Expense.db;
  const c2Journal = create(db, 'account.journal', { name: 'C2 Bank J', code: 'C2BK', type: 'bank', company_id: c2.id, default_account_id: c2Bank.id });
  db = c2Journal.db;
  const move = create(db, 'account.move', {
    move_type: 'entry', date: '2026-05-15', invoice_date: '2026-05-15', company_id: c2.id, journal_id: c2Journal.id,
    line_ids: [{ account_id: c2Bank.id, credit: 50 }, { account_id: c2Expense.id, debit: 50 }],
  });
  db = postMove(move.db, move.id);

  const period = { from: '2026-05-01', to: '2026-05-31' };
  const { React, root, host, find, store } = await mount();
  await store.commit(db);
  try {
    const { JournalItems } = await import('./views/JournalItems.jsx');
    const href = reportJournalItemsHref({ period, companyId: c2.id, cashFlowAccount: c2Expense.id, cashFlowSection: 'operating' });
    globalThis.location = { hash: href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href })));
    const body = find(host, (node) => node.tagName === 'TBODY');
    const rowCells = body.childNodes.find((node) => node.tagName === 'TR').childNodes;
    const drillCell = rowCells[rowCells.length - 2];
    const reportingSymbol = read(db, 'res.currency', read(db, 'res.company', 1).currency_id).symbol;
    assert.ok(drillCell.textContent.includes(reportingSymbol), `drill_amount cell must format in reporting currency (${reportingSymbol}), got ${drillCell.textContent}`);
    assert.ok(!drillCell.textContent.includes('€'), `drill_amount cell must not use item company currency €, got ${drillCell.textContent}`);
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-15 Direct cash flow drill reports exact: false instead of dumping unmatched amounts onto last item', () => {
  let db = seed();
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  const income = search(db, 'account.account').find((a) => a.code === '400000');
  const expense = search(db, 'account.account').find((a) => a.account_type === 'expense');

  const normalMove = create(db, 'account.move', {
    move_type: 'entry', date: '2026-06-01', invoice_date: '2026-06-01', company_id: 1,
    line_ids: [{ account_id: bank.id, debit: 50 }, { account_id: income.id, credit: 50 }],
  });
  db = postMove(normalMove.db, normalMove.id);

  // Move with zero-amount cash leg so cashFlow attributes 100 to income, while cash leg weight is 0.
  const unmatchedMove = create(db, 'account.move', {
    move_type: 'entry', date: '2026-06-02', invoice_date: '2026-06-02', company_id: 1,
    line_ids: [
      { account_id: bank.id, debit: 0, credit: 0 },
      { account_id: income.id, credit: 100 },
      { account_id: expense.id, debit: 100 },
    ],
  });
  db = postMove(unmatchedMove.db, unmatchedMove.id);

  const drill = cashFlowDirectDrill(db, { from: '2026-06-01', to: '2026-06-30', company_id: 1, accountId: income.id, section: 'operating' });
  assert.equal(drill.exact, false, 'direct cash flow drill must mark unmatched amounts as exact: false');
  assert.equal(drill.total, 50, 'matched item must keep its own 50 share instead of absorbing unmatched 100');
  assert.equal(drill.reportTotal, 150);
  assert.equal(cents(drill.items.find((i) => i.move_id === normalMove.id).drill_amount), 50);

  // A 1-cent rounding remainder without unmatched moves IS absorbed and stays exact: true.
  let roundDb = seed();
  const rBank = search(roundDb, 'account.account').find((a) => a.code === '101401');
  const rInc = search(roundDb, 'account.account').find((a) => a.code === '400000');
  const rOther = search(roundDb, 'account.account').find((a) => a.account_type === 'income_other');
  const rMove = create(roundDb, 'account.move', {
    move_type: 'entry', date: '2026-06-05', invoice_date: '2026-06-05', company_id: 1,
    line_ids: [
      { account_id: rBank.id, debit: 10 },
      { account_id: rBank.id, debit: 10 },
      { account_id: rBank.id, debit: 10 },
      { account_id: rInc.id, credit: 10 },
      { account_id: rOther.id, credit: 20 },
    ],
  });
  roundDb = postMove(rMove.db, rMove.id);
  const exactDrill = cashFlowDirectDrill(roundDb, { from: '2026-06-01', to: '2026-06-30', company_id: 1, accountId: rInc.id, section: 'operating' });
  assert.equal(exactDrill.exact, true, '1-cent rounding remainder without unmatched moves must be absorbed cleanly');
  assert.equal(exactDrill.total, exactDrill.reportTotal);
});

test('QODO-16 Edited and custom P&L lines resolve budgets from saved formula selectors', async () => {
  let db = seed();
  const { findStatementReport } = await import('./models/statementReports.js');
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const otherInc = create(db, 'account.account', { code: '450001', name: 'Other Planned Sales', account_type: 'income_other', company_id: 1 });
  db = otherInc.db;
  const customOps = create(db, 'account.account', { code: '610001', name: 'Custom Planned Ops', account_type: 'expense', company_id: 1 });
  db = customOps.db;
  const excludedOps = create(db, 'account.account', { code: '615001', name: 'Excluded Ops', account_type: 'expense', company_id: 1 });
  db = excludedOps.db;

  const budget = create(db, 'account.budget', {
    name: 'Edited P&L Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [
      { planned: 3000, account_id: otherInc.id },
      { planned: 900, account_id: customOps.id },
      { planned: 400, account_id: excludedOps.id },
    ],
  });
  db = budget.db;

  // Edit seeded OPINC expression to select income_other instead of income.
  const pnl = findStatementReport(db, 'pnl', 1);
  const opincLine = search(db, 'account.report.line').find((l) => l.report_id === pnl.id && l.code === 'OPINC');
  const opincExpr = search(db, 'account.report.expression').find((e) => e.report_line_id === opincLine.id && e.label === 'balance');
  db = write(db, 'account.report.expression', opincExpr.id, {
    engine: 'domain',
    formula: JSON.stringify([['account_type', '=', 'income_other']]),
  });

  // Add custom foldable selector lines using account_selector and account_codes engines.
  const customSelectorLine = create(db, 'account.report.line', {
    report_id: pnl.id, company_id: 1, name: 'Custom Ops Selector', code: 'CUSTOM_OPS',
    sequence: 120, foldable: true,
  });
  db = customSelectorLine.db;
  db = create(db, 'account.report.expression', {
    report_line_id: customSelectorLine.id, company_id: 1, label: 'balance',
    engine: 'domain', formula: JSON.stringify([['account_selector', '=', '610,-615']]),
    subformula: 'sum', date_scope: 'strict_range',
  }).db;

  const customCodeLine = create(db, 'account.report.line', {
    report_id: pnl.id, company_id: 1, name: 'Custom Code Selector', code: 'CUSTOM_CODE',
    sequence: 130, foldable: true,
  });
  db = customCodeLine.db;
  db = create(db, 'account.report.expression', {
    report_line_id: customCodeLine.id, company_id: 1, label: 'balance',
    engine: 'account_codes', formula: '610',
    subformula: 'sum', date_scope: 'strict_range',
  }).db;

  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));

    const rows = all(host, (node) => node.tagName === 'TR');
    const salesRow = rows.find((r) => r.textContent.includes('Sales'));
    assert.ok(salesRow.textContent.replace(/[^0-9.]/g, '').includes('3000'), 'edited Sales line uses saved income_other formula for budget');
    const grossRow = rows.find((r) => r.textContent.includes('Gross Profit'));
    assert.ok(grossRow.textContent.replace(/[^0-9.]/g, '').includes('3000'), 'Gross Profit formula aggregates edited Sales budget');
    const customOpsRow = rows.find((r) => r.textContent.includes('Custom Ops Selector'));
    assert.ok(customOpsRow.textContent.replace(/[^0-9.]/g, '').includes('900'), 'custom selector line includes 610 and excludes 615');
    const customCodeRow = rows.find((r) => r.textContent.includes('Custom Code Selector'));
    assert.ok(customCodeRow.textContent.replace(/[^0-9.]/g, '').includes('900'), 'custom account_codes line resolves 610 budget');

    await React.act(async () => props(salesRow).onClick());
    await React.act(async () => props(customOpsRow).onClick());
    const unfoldedRows = all(host, (node) => node.tagName === 'TR');
    const otherSalesAccRow = unfoldedRows.find((r) => r.textContent.includes('450001 Other Planned Sales'));
    assert.ok(otherSalesAccRow && otherSalesAccRow.textContent.replace(/[^0-9.]/g, '').includes('3000'), 'unfolded edited Sales line includes zero-posting income_other planned account');
    const customOpsAccRow = unfoldedRows.find((r) => r.textContent.includes('610001 Custom Planned Ops'));
    assert.ok(customOpsAccRow && customOpsAccRow.textContent.replace(/[^0-9.]/g, '').includes('900'), 'unfolded custom selector line includes zero-posting 610 planned account');
    assert.ok(!unfoldedRows.some((r) => r.textContent.includes('615001 Excluded Ops')), 'excluded 615 account is not added to custom selector line');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-17 Multi-plan analytic detail drill works for non-project plans and combined distribution keys', async () => {
  let db = seed();
  const projectPlan = search(db, 'account.analytic.plan')[0];
  const deptPlan = create(db, 'account.analytic.plan', { name: 'Departments', sequence: 20 });
  db = deptPlan.db;
  const projAcc = create(db, 'account.analytic.account', { name: 'Proj Alpha', plan_id: projectPlan.id });
  db = projAcc.db;
  const deptAcc = create(db, 'account.analytic.account', { name: 'Dept Engineering', plan_id: deptPlan.id });
  db = deptAcc.db;
  const exp = search(db, 'account.account').find((a) => a.account_type === 'expense');
  const bank = search(db, 'account.account').find((a) => a.code === '101401');

  const move = create(db, 'account.move', {
    move_type: 'entry', date: '2026-04-12', invoice_date: '2026-04-12', company_id: 1,
    line_ids: [
      { account_id: exp.id, name: 'Combined Plan Line', debit: 80, analytic_distribution: { [`${projAcc.id},${deptAcc.id}`]: 100 } },
      { account_id: exp.id, name: 'Dept Only Line', debit: 50, analytic_distribution: { [deptAcc.id]: 100 } },
      { account_id: bank.id, credit: 130 },
    ],
  });
  db = postMove(move.db, move.id);

  const period = { from: '2026-04-01', to: '2026-04-30' };
  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { REPORTS } = await import('./views/Reports.jsx');
    const { JournalItems } = await import('./views/JournalItems.jsx');
    await React.act(async () => root.render(React.createElement('table', null, React.createElement(REPORTS.analytic.Body, { db, period, companyId: 1 }))));

    const detailRows = all(host, (node) => node.tagName === 'TR' && node.className === 'rep-detail')
      .filter((row) => {
        const link = find(row, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes(`analytics=${deptAcc.id}`));
        return Boolean(link);
      });
    assert.equal(detailRows.length, 2, 'Dept Engineering shows both analytic detail rows');

    const hrefs = detailRows.map((row) => props(find(row, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes(`move=${move.id}`))).href);
    assert.equal(hrefs.length, 2);

    // Drill 1: combined distribution key ("proj,dept")
    globalThis.location = { hash: hrefs[0] };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: hrefs[0] })));
    const rows1 = find(host, (node) => node.tagName === 'TBODY').childNodes.filter((n) => n.tagName === 'TR');
    assert.equal(rows1.length, 1, 'combined-key detail drill in non-project plan shows its journal item');
    assert.ok(rows1[0].textContent.includes('80'), 'combined-key detail drill shows 80 line');

    // Drill 2: non-project plan only (analyticLine.account_id is null)
    globalThis.location = { hash: hrefs[1] };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: hrefs[1] })));
    const rows2 = find(host, (node) => node.tagName === 'TBODY').childNodes.filter((n) => n.tagName === 'TR');
    assert.equal(rows2.length, 1, 'non-project plan detail drill shows its journal item even when account_id is null');
    assert.ok(rows2[0].textContent.includes('50'), 'non-project plan detail drill shows 50 line');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-18 Indirect cash flow operating drill aggregates repeated item contributions without collapsing identical-key items', async () => {
  let db = seed();
  const { cashFlowIndirect } = await import('./models/cashFlowIndirect.js');
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  const income = search(db, 'account.account').find((a) => a.code === '400000');
  const depExp = create(db, 'account.account', { code: '681000', name: 'Depreciation Expense', account_type: 'expense_depreciation', company_id: 1 });
  db = depExp.db;
  const accumDep = create(db, 'account.account', { code: '281000', name: 'Accumulated Depreciation', account_type: 'asset_fixed', company_id: 1 });
  db = accumDep.db;

  const period = { from: '2026-07-01', to: '2026-07-31' };
  const cashSale = create(db, 'account.move', {
    move_type: 'entry', date: '2026-07-10', invoice_date: '2026-07-10', company_id: 1,
    line_ids: [{ account_id: bank.id, debit: 250 }, { account_id: income.id, credit: 250 }],
  });
  db = postMove(cashSale.db, cashSale.id);

  const depMove = create(db, 'account.move', {
    move_type: 'entry', date: '2026-07-15', invoice_date: '2026-07-15', company_id: 1,
    line_ids: [
      { account_id: depExp.id, debit: 100 },
      { account_id: depExp.id, debit: 25, name: 'Duplicate dep line' },
      { account_id: depExp.id, debit: 25, name: 'Duplicate dep line' },
      { account_id: accumDep.id, credit: 150 },
    ],
  });
  db = postMove(depMove.db, depMove.id);

  const indirect = cashFlowIndirect(db, { ...period, company_id: 1, includeSources: true });
  assert.equal(indirect.byCode.CF_OP, 250, 'operating cash flow is 250 (100 profit + 150 depreciation)');

  const { React, root, host, find, all, store } = await mount();
  await store.commit(db);
  try {
    const { JournalItems } = await import('./views/JournalItems.jsx');
    const href = reportJournalItemsHref({ period, companyId: 1, cashFlowLine: 'CF_OP' });
    globalThis.location = { hash: href };
    await React.act(async () => root.render(React.createElement(JournalItems, { key: href })));

    const body = find(host, (node) => node.tagName === 'TBODY');
    const rows = body.childNodes.filter((node) => node.tagName === 'TR');
    assert.equal(rows.length, 4, 'displays income item + 3 distinct depreciation items without collapsing identical-key lines');
    const depRows = rows.filter((r) => r.textContent.includes('Depreciation Expense'));
    assert.equal(depRows.length, 3, 'both identical 25 depreciation lines and the 100 depreciation line remain separate rows');
    for (const depRow of depRows) {
      const drillCell = depRow.childNodes[depRow.childNodes.length - 2];
      assert.equal(Number(drillCell.textContent.replace(/[^0-9.-]/g, '')), 0, 'each depreciation item aggregates profit (-x) and add-back (+x) to 0');
    }
    const footer = find(host, (node) => node.tagName === 'TFOOT');
    const numCells = all(footer, (node) => node.tagName === 'TD' && node.className === 'num');
    const drillTotalText = numCells[numCells.length - 1].textContent;
    assert.ok(Math.abs(Number(drillTotalText.replace(/[^0-9.-]/g, '')) - 250) < 0.01, `displayed drill total must equal CF_OP 250, got ${drillTotalText}`);
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-19 Credit-balance sales account with C selector and -sum resolves its budget and preserves signed factors', async () => {
  let db = seed();
  const { findStatementReport } = await import('./models/statementReports.js');
  const sales = create(db, 'account.account', { code: '400999', name: 'Credit Selector Sales', account_type: 'income', company_id: 1 });
  db = sales.db;
  const contraSales = create(db, 'account.account', { code: '401999', name: 'Contra Selector Sales', account_type: 'income', company_id: 1 });
  db = contraSales.db;
  const bank = search(db, 'account.account').find((a) => a.code === '101401');

  const period = { from: '2019-01-01', to: '2019-12-31' };
  const move = create(db, 'account.move', {
    move_type: 'entry', date: '2019-06-15', invoice_date: '2019-06-15', company_id: 1,
    line_ids: [
      { account_id: sales.id, credit: 1500 },
      { account_id: contraSales.id, credit: 300 },
      { account_id: bank.id, debit: 1800 },
    ],
  });
  db = postMove(move.db, move.id);

  const budget = create(db, 'account.budget', {
    name: 'Credit Selector Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [
      { planned: 2000, account_id: sales.id },
      { planned: 500, account_id: contraSales.id },
    ],
  });
  db = budget.db;

  const pnl = findStatementReport(db, 'pnl', 1);
  const opincLine = search(db, 'account.report.line').find((l) => l.report_id === pnl.id && l.code === 'OPINC');
  const opincExpr = search(db, 'account.report.expression').find((e) => e.report_line_id === opincLine.id && e.label === 'balance');
  db = write(db, 'account.report.expression', opincExpr.id, {
    engine: 'account_codes',
    formula: '400999C',
    subformula: '-sum',
  });

  const netSalesLine = create(db, 'account.report.line', {
    report_id: pnl.id, company_id: 1, name: 'Net Credit Selector Sales', code: 'NET_C_SALES',
    sequence: 120, foldable: true,
  });
  db = netSalesLine.db;
  db = create(db, 'account.report.expression', {
    report_line_id: netSalesLine.id, company_id: 1, label: 'balance',
    engine: 'account_codes', formula: '400999C - 401999C',
    subformula: '-sum', date_scope: 'strict_range',
  }).db;

  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const periodSelect = all(host, (node) => node.tagName === 'SELECT')
      .find((node) => all(node, (child) => child.tagName === 'OPTION').some((option) => props(option)?.value === 'custom'));
    await React.act(async () => props(periodSelect).onChange({ target: { value: 'custom' } }));
    const fromInput = find(host, (node) => node.tagName === 'INPUT' && props(node)?.['aria-label'] === 'From');
    await React.act(async () => props(fromInput).onChange({ target: { value: period.from } }));
    const toInput = all(host, (node) => node.tagName === 'INPUT').find((node) => node.parentNode?.textContent?.trim() === 'To');
    await React.act(async () => props(toInput).onChange({ target: { value: period.to } }));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));

    const rows = all(host, (node) => node.tagName === 'TR');
    const salesRow = rows.find((r) => r.textContent.includes('Sales') && !r.textContent.includes('Net Credit'));
    assert.ok(salesRow.textContent.replace(/[^0-9.]/g, '').includes('2000'), '400999C with -sum includes credit-balance sales budget 2000');
    assert.ok(salesRow.textContent.includes('75%'), 'Sales row shows 75% achievement (1500 / 2000)');

    const netSalesRow = rows.find((r) => r.textContent.includes('Net Credit Selector Sales'));
    assert.ok(netSalesRow.textContent.replace(/[^0-9.]/g, '').includes('1500'), '400999C - 401999C preserves signed factor (2000 - 500 = 1500)');
    assert.ok(netSalesRow.textContent.includes('80%'), 'Net Credit Selector Sales shows 80% achievement (1200 / 1500)');

    await React.act(async () => props(netSalesRow).onClick());
    const unfolded = all(host, (node) => node.tagName === 'TR');
    assert.ok(unfolded.some((r) => r.textContent.includes('400999 Credit Selector Sales')), 'budgetAccountIds includes credit-balance 400999 account');
    assert.ok(unfolded.some((r) => r.textContent.includes('401999 Contra Selector Sales')), 'budgetAccountIds includes negative-factor credit-balance 401999 account');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-20 Saved empty-domain P&L line with no inline formula allocates eligible planned accounts', async () => {
  let db = seed();
  const { findStatementReport } = await import('./models/statementReports.js');
  const { reportPeriodRange } = await import('./views/reportNavigation.js');
  const period = reportPeriodRange(db, 'year', { companyId: 1 });
  const unusedExp = create(db, 'account.account', { code: '699801', name: 'Empty Domain Planned Expense', account_type: 'expense', company_id: 1 });
  db = unusedExp.db;
  const stockAsset = search(db, 'account.account').find((a) => a.code === '110100');

  const budget = create(db, 'account.budget', {
    name: 'Empty Domain Budget', company_id: 1, state: 'confirmed',
    date_from: period.from, date_to: period.to,
    lines: [
      { planned: 850, account_id: unusedExp.id },
      { planned: 999, account_id: stockAsset.id },
    ],
  });
  db = budget.db;

  const pnl = findStatementReport(db, 'pnl', 1);
  const emptyDomainLine = create(db, 'account.report.line', {
    report_id: pnl.id, company_id: 1, name: 'Empty Domain Line', code: 'EMPTY_DOM',
    sequence: 125, foldable: true,
  });
  db = emptyDomainLine.db;
  db = create(db, 'account.report.expression', {
    report_line_id: emptyDomainLine.id, company_id: 1, label: 'balance',
    engine: 'domain', formula: '[]', subformula: 'sum', date_scope: 'strict_range',
  }).db;

  const { React, root, host, find, props, all, store } = await mount();
  await store.commit(db);
  try {
    const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl', title: 'Profit and Loss' })));
    const select = find(host, (node) => node.tagName === 'SELECT' && props(node)?.['aria-label'] === 'Budgets');
    await React.act(async () => props(select).onChange({ target: { selectedOptions: [{ value: String(budget.id) }] } }));

    const row = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('Empty Domain Line'));
    assert.ok(row.textContent.replace(/[^0-9.]/g, '').includes('850'), 'empty-domain line allocates eligible planned amount 850');
    assert.ok(!row.textContent.replace(/[^0-9.]/g, '').includes('999'), 'non-P&L account 999 is not allocated to P&L line');

    await React.act(async () => props(row).onClick());
    const accRow = all(host, (node) => node.tagName === 'TR').find((r) => r.textContent.includes('699801 Empty Domain Planned Expense'));
    assert.ok(accRow && accRow.textContent.replace(/[^0-9.]/g, '').includes('850'), 'unfolded empty-domain line shows planned zero-posting account 850');
  } finally { await React.act(async () => root.unmount()); }
});

test('QODO-21 Analytic detail links open the exact journal item even when allocations are recreated in reverse order', async () => {
  const { diffDb, applyDiff } = await import('./sync.js');
  let db = seed();
  const plan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Reversed Order Project', plan_id: plan.id });
  db = analytic.db;
  const exp = search(db, 'account.account').find((a) => a.account_type === 'expense');
  const bank = search(db, 'account.account').find((a) => a.code === '101401');

  const beforePost = db;
  const draft = create(db, 'account.move', {
    move_type: 'entry', date: '2026-04-06', invoice_date: '2026-04-06', company_id: 1,
    line_ids: [
      { account_id: exp.id, name: 'First Same Account Line', debit: 40, analytic_distribution: { [analytic.id]: 100 } },
      { account_id: exp.id, name: 'Second Same Account Line', debit: 60, analytic_distribution: { [analytic.id]: 100 } },
      { account_id: bank.id, credit: 100 },
    ],
  });
  db = postMove(draft.db, draft.id);

  // Sync round-trip verifies guards accept persisted journal-line association without client intent bypasses.
  const synced = applyDiff(beforePost, diffDb(beforePost, db), { isAdmin: true });
  const generated = search(synced, 'account.analytic.line').filter((l) => l.move_id === draft.id);
  assert.equal(generated.length, 2);
  assert.throws(
    () => applyDiff(synced, { upserts: { 'account.analytic.line': [{ ...generated[0], move_line_index: 2 }] }, deletes: {} }, { isAdmin: true }),
    /Invalid journal item index/,
    'guard rejects move_line_index pointing to a different account line',
  );

  const recreateReversed = (sourceDb, stripIndex = false) => {
    const existing = search(sourceDb, 'account.analytic.line').filter((l) => l.move_id === draft.id).sort((a, b) => a.id - b.id);
    const reversed = existing.slice().reverse().map((l) => {
      const { id: _id, ...vals } = l;
      if (stripIndex) delete vals.move_line_index;
      return vals;
    });
    let next = unlink(sourceDb, 'account.analytic.line', existing.map((l) => l.id));
    for (const vals of reversed) next = create(next, 'account.analytic.line', vals).db;
    return next;
  };

  const period = { from: '2026-04-01', to: '2026-04-30' };
  const { React, root, host, find, props, all, store } = await mount();
  try {
    const { REPORTS } = await import('./views/Reports.jsx');
    const { JournalItems } = await import('./views/JournalItems.jsx');

    for (const stripIndex of [false, true]) {
      const testDb = recreateReversed(synced, stripIndex);
      await store.commit(testDb);
      await React.act(async () => root.render(React.createElement('table', null, React.createElement(REPORTS.analytic.Body, { db: testDb, period, companyId: 1 }))));
      const detailRows = all(host, (node) => node.tagName === 'TR' && node.className === 'rep-detail')
        .filter((row) => find(row, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes(`move=${draft.id}`)));
      assert.equal(detailRows.length, 2);

      const firstRow = detailRows.find((r) => r.textContent.includes('First Same Account Line'));
      const secondRow = detailRows.find((r) => r.textContent.includes('Second Same Account Line'));
      const hrefFirst = props(find(firstRow, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes(`move=${draft.id}`))).href;
      const hrefSecond = props(find(secondRow, (node) => node.tagName === 'A' && String(props(node)?.href ?? '').includes(`move=${draft.id}`))).href;

      globalThis.location = { hash: hrefFirst };
      await React.act(async () => root.render(React.createElement(JournalItems, { key: `${stripIndex}:1:${hrefFirst}` })));
      const rows1 = find(host, (node) => node.tagName === 'TBODY').childNodes.filter((n) => n.tagName === 'TR');
      assert.equal(rows1.length, 1, `first analytic detail (stripIndex=${stripIndex}) opens exactly one row`);
      assert.ok(rows1[0].textContent.includes('First Same Account Line') && rows1[0].textContent.includes('40'), `first analytic detail (stripIndex=${stripIndex}) must open 40 line`);

      globalThis.location = { hash: hrefSecond };
      await React.act(async () => root.render(React.createElement(JournalItems, { key: `${stripIndex}:2:${hrefSecond}` })));
      const rows2 = find(host, (node) => node.tagName === 'TBODY').childNodes.filter((n) => n.tagName === 'TR');
      assert.equal(rows2.length, 1, `second analytic detail (stripIndex=${stripIndex}) opens exactly one row`);
      assert.ok(rows2[0].textContent.includes('Second Same Account Line') && rows2[0].textContent.includes('60'), `second analytic detail (stripIndex=${stripIndex}) must open 60 line`);
    }
  } finally { await React.act(async () => root.unmount()); }
});
