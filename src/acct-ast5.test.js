import './models/index.js';
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
import { create, read, search } from './orm.js';
import { seed } from './seed.js';
import { cents } from './money.js';
import { analyticLineAccountIds } from './analytic_distribution.js';
import { today } from './models/common.js';
import { postMove } from './models/accounting.js';
import { confirmAsset, depreciationReport, disposeAsset, modifyAsset, postDepreciation } from './models/assets.js';
import { accountId } from './models/ledger.js';
import { assetAccounts } from './test-support/asset-accounts.js';

function assertBlockInvariants(row) {
  assert.equal(
    cents(row.assets_opening) + cents(row.assets_additions) - cents(row.assets_disposals),
    cents(row.assets_closing),
    'assets block invariant: opening + additions - disposals === closing',
  );
  assert.equal(
    cents(row.depreciation_opening) + cents(row.depreciation_additions) - cents(row.depreciation_disposals),
    cents(row.depreciation_closing),
    'depreciation block invariant: opening + additions - disposals === closing',
  );
  assert.equal(
    cents(row.assets_closing) - cents(row.depreciation_closing),
    cents(row.book),
    'book value equals assets_closing - depreciation_closing',
  );
}

test('AST-5 depreciationReport block invariants, metadata, mid-period acquisition and disposal', () => {
  let db = seed();
  const accounts = assetAccounts(db);

  // 1. Acquired before period (2025-01-01), running through 2026
  const prior = create(db, 'account.asset', {
    ...accounts,
    name: 'Prior Machine',
    acquisition_date: '2025-01-01',
    original_value: 1000,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
  });
  db = confirmAsset(prior.db, read(prior.db, 'account.asset', prior.id));
  db = postDepreciation(db, read(db, 'account.asset', prior.id), '2026-12-31');

  // 2. Acquired inside the period (2026-04-01) with rate mode
  const inPeriodRate = create(db, 'account.asset', {
    ...accounts,
    name: 'Rate Server',
    acquisition_date: '2026-04-01',
    original_value: 800,
    salvage_value: 0,
    method: 'linear',
    method_mode: 'rate',
    method_rate: 0.25,
    method_number: 4,
    method_period: '12',
  });
  db = confirmAsset(inPeriodRate.db, read(inPeriodRate.db, 'account.asset', inPeriodRate.id));
  db = postDepreciation(db, read(db, 'account.asset', inPeriodRate.id), '2026-12-31');

  // 3. Mid-period disposal (acquired 2025-01-01, disposed 2026-03-15 after 2026-02-28 depreciation; March accrues 15/31 of 50 = 24.19)
  const disposed = create(db, 'account.asset', {
    ...accounts,
    name: 'Disposed Van',
    acquisition_date: '2025-01-01',
    original_value: 1200,
    salvage_value: 0,
    method: 'linear',
    method_number: 24,
    method_period: '1',
  });
  db = confirmAsset(disposed.db, read(disposed.db, 'account.asset', disposed.id));
  db = postDepreciation(db, read(db, 'account.asset', disposed.id), '2026-02-28');
  db = disposeAsset(db, read(db, 'account.asset', disposed.id), { date: '2026-03-15' });

  // 4. Impairment (negative revaluation) inside period on prior asset
  const impaired = create(db, 'account.asset', {
    ...accounts,
    name: 'Impaired Press',
    acquisition_date: '2025-01-01',
    original_value: 1000,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
  });
  db = confirmAsset(impaired.db, read(impaired.db, 'account.asset', impaired.id));
  db = postDepreciation(db, read(db, 'account.asset', impaired.id), '2025-12-31');
  db = modifyAsset(db, read(db, 'account.asset', impaired.id), {
    date: '2026-06-01',
    valueChange: -200,
    accountId: accountId(db, '680000'),
  });

  // 5. No-depreciation land acquired in period
  const land = create(db, 'account.asset', {
    ...accounts,
    name: 'Freehold Land',
    acquisition_date: '2026-02-01',
    original_value: 5000,
    method: 'no_depreciation',
  });
  db = confirmAsset(land.db, read(land.db, 'account.asset', land.id));

  const report = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  for (const row of report.rows) {
    assertBlockInvariants(row);
  }
  assertBlockInvariants(report.totals);

  const priorRow = report.rows.find((r) => r.a.id === prior.id);
  assert.equal(priorRow.first_depreciation, '2025-12-31');
  assert.equal(priorRow.method, 'Straight Line');
  assert.equal(priorRow.duration, '5 Years');
  assert.equal(priorRow.assets_opening, 1000);
  assert.equal(priorRow.assets_additions, 0);
  assert.equal(priorRow.assets_disposals, 0);
  assert.equal(priorRow.assets_closing, 1000);
  assert.equal(priorRow.depreciation_opening, 200);
  assert.equal(priorRow.depreciation_additions, 200);
  assert.equal(priorRow.depreciation_disposals, 0);
  assert.equal(priorRow.depreciation_closing, 400);
  assert.equal(priorRow.book, 600);

  const rateRow = report.rows.find((r) => r.a.id === inPeriodRate.id);
  assert.equal(rateRow.first_depreciation, '2026-12-31');
  assert.equal(rateRow.method, 'Straight Line');
  assert.equal(rateRow.duration, '25%');
  assert.equal(rateRow.assets_opening, 0);
  assert.equal(rateRow.assets_additions, 800);
  assert.equal(rateRow.assets_disposals, 0);
  assert.equal(rateRow.assets_closing, 800);
  assert.equal(rateRow.depreciation_opening, 0);
  assert.equal(rateRow.depreciation_additions, 200);
  assert.equal(rateRow.depreciation_disposals, 0);
  assert.equal(rateRow.depreciation_closing, 200);
  assert.equal(rateRow.book, 600);

  const dispRow = report.rows.find((r) => r.a.id === disposed.id);
  assert.equal(dispRow.duration, '24 Months');
  assert.equal(dispRow.assets_opening, 1200);
  assert.equal(dispRow.assets_additions, 0);
  assert.equal(dispRow.assets_disposals, 1200);
  assert.equal(dispRow.assets_closing, 0);
  assert.equal(dispRow.depreciation_opening, 600);
  assert.equal(dispRow.depreciation_additions, 124.19);
  assert.equal(dispRow.depreciation_disposals, 724.19);
  assert.equal(dispRow.depreciation_closing, 0);
  assert.equal(dispRow.book, 0);

  const impRow = report.rows.find((r) => r.a.id === impaired.id);
  assert.equal(impRow.assets_opening, 1000);
  assert.equal(impRow.assets_additions, 0);
  assert.equal(impRow.assets_disposals, 200);
  assert.equal(impRow.assets_closing, 800);
  assert.equal(impRow.depreciation_opening, 200);
  assert.equal(impRow.depreciation_additions, 0);
  assert.equal(impRow.depreciation_disposals, 0);
  assert.equal(impRow.depreciation_closing, 200);
  assert.equal(impRow.book, 600);

  const landRow = report.rows.find((r) => r.a.id === land.id);
  assert.equal(landRow.first_depreciation, '');
  assert.equal(landRow.method, 'No Depreciation');
  assert.equal(landRow.duration, '');
  assert.equal(landRow.assets_opening, 0);
  assert.equal(landRow.assets_additions, 5000);
  assert.equal(landRow.assets_closing, 5000);
  assert.equal(landRow.book, 5000);
});

test('AST-5 mid-period disposal retains period depreciation in additions and clears accumulated in disposals', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const created24 = create(db, 'account.asset', {
    ...accounts,
    name: 'Fleet Truck',
    acquisition_date: '2025-01-01',
    original_value: 2400,
    salvage_value: 0,
    method: 'linear',
    method_number: 24,
    method_period: '1',
  });
  db = confirmAsset(created24.db, read(created24.db, 'account.asset', created24.id));
  db = postDepreciation(db, read(db, 'account.asset', created24.id), '2025-12-31');
  db = disposeAsset(db, read(db, 'account.asset', created24.id), { date: '2026-03-31' });

  const report = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  const truckRow = report.rows.find((r) => r.a.id === created24.id);
  assertBlockInvariants(truckRow);
  assert.equal(truckRow.assets_opening, 2400);
  assert.equal(truckRow.assets_additions, 0);
  assert.equal(truckRow.assets_disposals, 2400);
  assert.equal(truckRow.assets_closing, 0);
  assert.equal(truckRow.depreciation_opening, 1200);
  assert.equal(truckRow.depreciation_additions, 300);
  assert.equal(truckRow.depreciation_disposals, 1500);
  assert.equal(truckRow.depreciation_closing, 0);
  assert.equal(truckRow.inPeriod, 300);
  assert.equal(truckRow.book, 0);
});

test('AST-5 analytic groupBy splits 60/40 in cents with remainder on last share, routes empty to Undefined, and matches ungrouped total', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const planId = db.records['account.analytic.plan'][0].id;
  const an1 = create(db, 'account.analytic.account', { name: 'Alpha', company_id: 1, plan_id: planId });
  const an2 = create(an1.db, 'account.analytic.account', { name: 'Beta', company_id: 1, plan_id: planId });
  db = an2.db;

  // 10.01 (1001 cents): 60% -> Math.round(600.6) = 601 (6.01), last share remainder = 400 (4.00)
  const splitAsset = create(db, 'account.asset', {
    ...accounts,
    name: 'Split Tool',
    acquisition_date: '2026-01-01',
    original_value: 10.01,
    salvage_value: 0,
    method: 'linear',
    method_number: 1,
    method_period: '12',
    analytic_distribution: { [an1.id]: 60, [an2.id]: 40 },
  });
  db = confirmAsset(splitAsset.db, read(splitAsset.db, 'account.asset', splitAsset.id));
  db = postDepreciation(db, read(db, 'account.asset', splitAsset.id), '2026-12-31');

  const unallocated = create(db, 'account.asset', {
    ...accounts,
    name: 'Unassigned Desk',
    acquisition_date: '2025-01-01',
    original_value: 50,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
  });
  db = confirmAsset(unallocated.db, read(unallocated.db, 'account.asset', unallocated.id));
  db = postDepreciation(db, read(db, 'account.asset', unallocated.id), '2026-12-31');

  const ungrouped = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  const grouped = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { groupBy: 'analytic' });

  assert.deepEqual(grouped.totals, ungrouped.totals);

  const gAlpha = grouped.groups.find((g) => g.id === an1.id);
  const gBeta = grouped.groups.find((g) => g.id === an2.id);
  const gUndef = grouped.groups.find((g) => g.id === null);
  assert.equal(gAlpha.name, 'Alpha');
  assert.equal(gBeta.name, 'Beta');
  assert.equal(gUndef.name, 'Undefined');

  // 60% of 10.01 = 6.01, 40% remainder = 4.00
  assert.equal(gAlpha.totals.assets_additions, 6.01);
  assert.equal(gAlpha.totals.assets_closing, 6.01);
  assert.equal(gAlpha.totals.depreciation_additions, 6.01);
  assert.equal(gAlpha.totals.depreciation_closing, 6.01);
  assert.equal(gBeta.totals.assets_additions, 4);
  assert.equal(gBeta.totals.assets_closing, 4);
  assert.equal(gBeta.totals.depreciation_additions, 4);
  assert.equal(gBeta.totals.depreciation_closing, 4);
  assert.equal(gUndef.totals.assets_opening, 50);
  assert.equal(gUndef.totals.book, 30);

  for (const g of grouped.groups) {
    for (const r of g.rows) assertBlockInvariants(r);
    assertBlockInvariants(g.totals);
  }

  // Sum of grouped subtotals equals grand total (and ungrouped total) for every numeric field
  for (const key of [
    'original', 'inPeriod', 'accumulated', 'book',
    'assets_opening', 'assets_additions', 'assets_disposals', 'assets_closing',
    'depreciation_opening', 'depreciation_additions', 'depreciation_disposals', 'depreciation_closing',
  ]) {
    const sumCents = grouped.groups.reduce((s, g) => s + cents(g.totals[key]), 0);
    assert.equal(sumCents, cents(grouped.totals[key]), `grouped subtotal sum matches grand total for ${key}`);
    assert.equal(sumCents, cents(ungrouped.totals[key]), `grouped subtotal sum matches ungrouped total for ${key}`);
  }

  // Analytic filter narrows rows and totals to selected account shares
  const filteredAlpha = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { analyticAccountIds: [an1.id] });
  assert.equal(filteredAlpha.rows.length, 1);
  assert.equal(filteredAlpha.totals.assets_closing, 6.01);
});

test('AST-5 Reports.jsx Depreciation renders 14 Odoo columns, analytic filter, grouped colSpan, and consistent CSV/XLSX column counts', async () => {
  const { setupDom, find } = await import('./test-support/dom.js');
  const findAll = (node, pred) => {
    const out = [];
    const walk = (n) => {
      if (!n) return;
      if (pred(n)) out.push(n);
      for (const c of n.childNodes ?? []) walk(c);
    };
    walk(node);
    return out;
  };
  const props = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { Reports } = await import('./views/Reports.jsx');
  const { tableToRows } = await import('./csv.js');
  const { buildXlsx, readXlsx } = await import('./xlsx.js');
  const { makeEl } = setupDom();
  await initStore();

  let db = seed();
  const accounts = assetAccounts(db);
  const planId = db.records['account.analytic.plan'][0].id;
  const an1 = create(db, 'account.analytic.account', { name: 'Analytic North', company_id: 1, plan_id: planId });
  const an2 = create(an1.db, 'account.analytic.account', { name: 'Analytic South', company_id: 1, plan_id: planId });
  db = an2.db;

  const yr = today().slice(0, 4);
  const a1 = create(db, 'account.asset', {
    ...accounts,
    name: 'North Lathe',
    acquisition_date: `${yr}-01-01`,
    original_value: 1000,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
    analytic_distribution: { [an1.id]: 60, [an2.id]: 40 },
  });
  db = confirmAsset(a1.db, read(a1.db, 'account.asset', a1.id));
  db = postDepreciation(db, read(db, 'account.asset', a1.id), `${yr}-12-31`);

  const a2 = create(db, 'account.asset', {
    ...accounts,
    name: 'Shared Crane',
    acquisition_date: `${yr}-01-01`,
    original_value: 500,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
  });
  db = confirmAsset(a2.db, read(a2.db, 'account.asset', a2.id));

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(Reports, { leaf: { report: 'depreciation', title: 'Depreciation Schedule' } }));
    });

    const table = find(host, (n) => n.tagName === 'TABLE');
    const csvRowsUngrouped = tableToRows(table);
    assert.ok(csvRowsUngrouped.length >= 5);
    assert.ok(csvRowsUngrouped.every((r) => r.length === 14), 'every ungrouped CSV row has 14 columns');
    assert.deepEqual(csvRowsUngrouped[0], ['', '', '', '', '', 'Assets', '', '', '', 'Depreciation', '', '', '', '']);
    assert.deepEqual(csvRowsUngrouped[1], [
      '', 'Acquisition Date', 'First Depreciation', 'Method', 'Duration / Rate',
      'Opening', 'Additions', 'Disposals', 'Closing Balance',
      'Opening', 'Additions', 'Disposals', 'Closing Balance',
      'Book Value',
    ]);

    const xlsxUngrouped = readXlsx(buildXlsx(table, { sheetName: 'Depreciation Schedule' }));
    assert.ok(xlsxUngrouped.rows.every((r) => r.length === 14), 'every ungrouped XLSX row has 14 columns');

    // Switch Group By to analytic
    const groupSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Group By');
    await React.act(async () => props(groupSelect).onChange({ target: { value: 'analytic' } }));

    const sections = findAll(table, (n) => n.tagName === 'TR' && n.className === 'rep-section');
    assert.ok(sections.some((tr) => tr.textContent.includes('Analytic North')));
    assert.ok(sections.some((tr) => tr.textContent.includes('Analytic South')));
    assert.ok(sections.some((tr) => tr.textContent.includes('Undefined')));
    for (const tr of sections) {
      const td = find(tr, (n) => n.tagName === 'TD');
      assert.equal(Number(props(td)?.colSpan), 14, 'section row colSpan equals 14');
    }

    const csvRowsGrouped = tableToRows(table);
    assert.ok(csvRowsGrouped.every((r) => r.length === 14), 'every grouped CSV row has 14 columns');
    const xlsxGrouped = readXlsx(buildXlsx(table, { sheetName: 'Depreciation Schedule' }));
    assert.ok(xlsxGrouped.rows.every((r) => r.length === 14), 'every grouped XLSX row has 14 columns');

    // Analytic Accounts filter works on Depreciation Schedule
    const analyticSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Analytic Accounts');
    assert.ok(analyticSelect, 'Analytic Accounts filter is rendered on Depreciation Schedule');
    await React.act(async () => props(analyticSelect).onChange({
      target: { selectedOptions: [{ value: String(an1.id) }] },
    }));
    const csvRowsFiltered = tableToRows(table);
    assert.ok(csvRowsFiltered.some((r) => r[0] === 'Analytic North'));
    assert.ok(!csvRowsFiltered.some((r) => r[0] === 'Analytic South'));
    assert.ok(!csvRowsFiltered.some((r) => r[0] === 'Undefined'));
    assert.ok(csvRowsFiltered.every((r) => r.length === 14));
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('AST-5 depreciationReport keeps an asset disposed inside the period even without posted depreciation lines', () => {
  let db = seed();
  const accounts = assetAccounts(db);

  // Land disposed inside the period: it never had a depreciation line.
  const land = create(db, 'account.asset', {
    ...accounts,
    name: 'Disposed Land',
    acquisition_date: '2026-02-01',
    original_value: 5000,
    method: 'no_depreciation',
  });
  db = confirmAsset(land.db, read(land.db, 'account.asset', land.id));
  db = disposeAsset(db, read(db, 'account.asset', land.id), { date: '2026-06-30', saleValue: 0 });

  // Land disposed before the period keeps the previous treatment and stays out.
  const oldLand = create(db, 'account.asset', {
    ...accounts,
    name: 'Old Land',
    acquisition_date: '2025-01-01',
    original_value: 3000,
    method: 'no_depreciation',
  });
  db = confirmAsset(oldLand.db, read(oldLand.db, 'account.asset', oldLand.id));
  db = disposeAsset(db, read(db, 'account.asset', oldLand.id), { date: '2025-06-30', saleValue: 0 });

  const report = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  const row = report.rows.find((r) => r.a.id === land.id);
  assert.ok(row, 'the asset disposed inside the period is part of the schedule');
  assertBlockInvariants(row);
  assert.equal(row.assets_opening, 0);
  assert.equal(row.assets_additions, 5000);
  assert.equal(row.assets_disposals, 5000);
  assert.equal(row.assets_closing, 0);
  assert.equal(row.depreciation_closing, 0);
  assert.equal(row.book, 0);
  assert.equal(report.totals.assets_disposals, 5000, 'the disposal is part of the report totals');
  assert.equal(report.totals.assets_closing, 0);
  assert.ok(!report.rows.some((r) => r.a.id === oldLand.id), 'an asset disposed before the period stays out of the schedule');
});

test('AST-5 depreciationReport gives each analytic account its full share when an asset is allocated 100% in each of two plans', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const plans = db.records['account.analytic.plan'];
  const projectsPlan = plans.find((plan) => plan.name === 'Projects');
  const regionsPlan = plans.find((plan) => plan.name === 'Regions');
  const alpha = create(db, 'account.analytic.account', { name: 'Alpha', company_id: 1, plan_id: projectsPlan.id });
  const beta = create(alpha.db, 'account.analytic.account', { name: 'Beta', company_id: 1, plan_id: regionsPlan.id });
  db = beta.db;

  const asset = create(db, 'account.asset', {
    ...accounts,
    name: 'Shared Machine',
    acquisition_date: '2026-01-01',
    original_value: 1000,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
    analytic_distribution: { [alpha.id]: 100, [beta.id]: 100 },
  });
  db = confirmAsset(asset.db, read(asset.db, 'account.asset', asset.id));
  db = postDepreciation(db, read(db, 'account.asset', asset.id), '2026-12-31');

  // The analytic ledger holds the full share of each plan.
  const analyticLines = db.records['account.analytic.line']
    .filter((line) => {
      const ids = analyticLineAccountIds(line);
      return ids.includes(alpha.id) || ids.includes(beta.id);
    });
  assert.equal(analyticLines.length, 2);
  for (const line of analyticLines) {
    assert.equal(Math.abs(line.amount), 200, 'the posted analytic line holds the full share of its plan');
  }

  const grouped = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { groupBy: 'analytic' });
  const alphaGroup = grouped.groups.find((group) => group.id === alpha.id);
  const betaGroup = grouped.groups.find((group) => group.id === beta.id);
  assert.equal(alphaGroup.totals.assets_closing, 1000, 'the account of the first plan keeps its full share');
  assert.equal(betaGroup.totals.assets_closing, 1000, 'the account of the second plan keeps its full share');
  assert.equal(alphaGroup.totals.depreciation_closing, 200);
  assert.equal(betaGroup.totals.depreciation_closing, 200);
  // The two plans overlap on the same asset: the group subtotals add up to more than the
  // grand total, which stays the value of the asset itself.
  const groupedClosing = grouped.groups.reduce((sum, group) => sum + cents(group.totals.assets_closing), 0);
  assert.equal(groupedClosing / 100, 2000, 'both plans carry the whole asset');
  assert.equal(grouped.totals.assets_closing, 1000, 'the grand total is the value of the asset, counted once');
  assert.equal(grouped.totals.depreciation_closing, 200);

  const filtered = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { analyticAccountIds: [alpha.id] });
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.totals.assets_closing, 1000, 'the analytic filter keeps the full share of the plan');
  assert.equal(filtered.totals.depreciation_closing, 200);
});

test('AST-5 depreciationReport keeps the undefined share of a negative depreciation adjustment', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const planId = db.records['account.analytic.plan'][0].id;
  const analytic = create(db, 'account.analytic.account', { name: 'Half', company_id: 1, plan_id: planId });
  const model = create(analytic.db, 'account.asset.model', {
    name: 'Linear 2yr Half',
    method: 'linear',
    method_number: 2,
    method_period: '12',
    account_depreciation_id: accounts.account_depreciation_id,
    account_depreciation_expense_id: accounts.account_depreciation_expense_id,
    analytic_distribution: { [analytic.id]: 50 },
  });
  const assetAccount = create(model.db, 'account.account', {
    name: 'Half Equipment',
    code: '158100',
    account_type: 'asset_fixed',
    asset_model_id: model.id,
    create_asset: 'validate',
  });
  const bill = create(assetAccount.db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2026-01-01',
    invoice_line_ids: [{ line_id: 'half_line_1', name: 'Half Equipment', qty: 1, price_unit: 1000, tax: 0, account_id: assetAccount.id }],
  });
  db = postMove(bill.db, bill.id);
  let asset = search(db, 'account.asset').find((a) => a.bill_id === bill.id);
  assert.ok(asset, 'the bill line created the asset');
  assert.deepEqual(asset.analytic_distribution, { [analytic.id]: 50 }, 'the asset carries the model distribution');

  db = postDepreciation(db, asset, '2026-12-31');

  // The refund writes the asset below its posted depreciation: it posts a -10.00 adjustment.
  const refund = create(db, 'account.move', {
    move_type: 'in_refund',
    partner_id: 2,
    invoice_date: '2027-01-01',
    reversed_entry_id: bill.id,
    invoice_line_ids: [{ source_line_id: 'half_line_1', name: 'Refund Half Equipment', qty: 1, price_unit: 510, tax: 0, account_id: assetAccount.id }],
  });
  db = postMove(refund.db, refund.id);
  asset = read(db, 'account.asset', asset.id);
  const adjustment = (asset.depreciation_ids ?? []).find((line) => line.amount < 0);
  assert.ok(adjustment, 'the refund posted a negative depreciation adjustment');
  assert.equal(adjustment.amount, -10);

  // The analytic ledger only knows the allocated half of the adjustment.
  const ledger = db.records['account.analytic.line'].filter((line) => line.account_id === analytic.id);
  const ledgerAdjustment = ledger.find((line) => line.amount > 0);
  assert.ok(ledgerAdjustment, 'the ledger holds the adjustment on the account');
  assert.equal(ledgerAdjustment.amount, 5, 'the account holds half of the adjustment');

  const period = { from: '2027-01-01', to: '2027-12-31' };
  const report = depreciationReport(db, period, 1);
  const grouped = depreciationReport(db, period, 1, { groupBy: 'analytic' });
  const accountGroup = grouped.groups.find((group) => group.id === analytic.id);
  const undefinedGroup = grouped.groups.find((group) => group.id === null);
  assert.ok(accountGroup && undefinedGroup, 'the report shows the account and the undefined bucket');
  assert.equal(accountGroup.totals.inPeriod, -5, 'the account keeps its half of the adjustment');
  assert.equal(undefinedGroup.totals.inPeriod, -5, 'the undefined bucket keeps the other half');
  assert.equal(
    cents(accountGroup.totals.inPeriod) + cents(undefinedGroup.totals.inPeriod),
    cents(report.totals.inPeriod),
    'the groups reconcile with the adjustment of the asset',
  );
});

test('AST-5 depreciationReport leaves no undefined share when two plans allocate the asset fully', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const plans = db.records['account.analytic.plan'];
  const projectsPlan = plans.find((plan) => plan.name === 'Projects');
  const regionsPlan = plans.find((plan) => plan.name === 'Regions');
  const alpha = create(db, 'account.analytic.account', { name: 'Alpha', company_id: 1, plan_id: projectsPlan.id });
  const beta = create(alpha.db, 'account.analytic.account', { name: 'Beta', company_id: 1, plan_id: regionsPlan.id });
  const model = create(beta.db, 'account.asset.model', {
    name: 'Linear 2yr Shared',
    method: 'linear',
    method_number: 2,
    method_period: '12',
    account_depreciation_id: accounts.account_depreciation_id,
    account_depreciation_expense_id: accounts.account_depreciation_expense_id,
    analytic_distribution: { [alpha.id]: 100, [beta.id]: 100 },
  });
  const assetAccount = create(model.db, 'account.account', {
    name: 'Shared Equipment',
    code: '158200',
    account_type: 'asset_fixed',
    asset_model_id: model.id,
    create_asset: 'validate',
  });
  const bill = create(assetAccount.db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2026-01-01',
    invoice_line_ids: [{ line_id: 'shared_line_1', name: 'Shared Equipment', qty: 1, price_unit: 1000, tax: 0, account_id: assetAccount.id }],
  });
  db = postMove(bill.db, bill.id);
  let asset = search(db, 'account.asset').find((a) => a.bill_id === bill.id);
  assert.ok(asset, 'the bill line created the asset');
  db = postDepreciation(db, asset, '2026-12-31');

  const refund = create(db, 'account.move', {
    move_type: 'in_refund',
    partner_id: 2,
    invoice_date: '2027-01-01',
    reversed_entry_id: bill.id,
    invoice_line_ids: [{ source_line_id: 'shared_line_1', name: 'Refund Shared Equipment', qty: 1, price_unit: 510, tax: 0, account_id: assetAccount.id }],
  });
  db = postMove(refund.db, refund.id);
  asset = read(db, 'account.asset', asset.id);
  assert.ok(
    (asset.depreciation_ids ?? []).some((line) => line.amount === -10),
    'the refund posted a negative depreciation adjustment',
  );

  const grouped = depreciationReport(db, { from: '2027-01-01', to: '2027-12-31' }, 1, { groupBy: 'analytic' });
  const alphaGroup = grouped.groups.find((group) => group.id === alpha.id);
  const betaGroup = grouped.groups.find((group) => group.id === beta.id);
  assert.equal(alphaGroup.totals.inPeriod, -10, 'the account of the first plan keeps the whole adjustment');
  assert.equal(betaGroup.totals.inPeriod, -10, 'the account of the second plan keeps the whole adjustment');
  assert.equal(
    grouped.groups.find((group) => group.id === null),
    undefined,
    'an asset the plans allocate fully has no undefined bucket',
  );
});

test('AST-5 depreciationReport splits a three-cent depreciation 50/30/20 like the posted analytic lines', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const planId = db.records['account.analytic.plan'][0].id;
  const first = create(db, 'account.analytic.account', { name: 'First', company_id: 1, plan_id: planId });
  const second = create(first.db, 'account.analytic.account', { name: 'Second', company_id: 1, plan_id: planId });
  const third = create(second.db, 'account.analytic.account', { name: 'Third', company_id: 1, plan_id: planId });
  db = third.db;

  const asset = create(db, 'account.asset', {
    ...accounts,
    name: 'Tiny Tool',
    acquisition_date: '2026-01-01',
    original_value: 0.03,
    salvage_value: 0,
    method: 'linear',
    method_number: 1,
    method_period: '12',
    analytic_distribution: { [first.id]: 50, [second.id]: 30, [third.id]: 20 },
  });
  db = confirmAsset(asset.db, read(asset.db, 'account.asset', asset.id));
  db = postDepreciation(db, read(db, 'account.asset', asset.id), '2026-12-31');

  const analyticLines = db.records['account.analytic.line']
    .filter((line) => [first.id, second.id, third.id].includes(line.account_id));
  assert.equal(analyticLines.length, 3);
  for (const line of analyticLines) {
    assert.equal(Math.abs(line.amount), 0.01, 'the posted analytic line holds one cent');
  }

  const filtered = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { analyticAccountIds: [third.id] });
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.totals.depreciation_additions, 0.01, 'the last account of the plan still receives its cent');
  assert.equal(filtered.totals.depreciation_closing, 0.01);
  assert.equal(filtered.totals.inPeriod, 0.01);
});

test('AST-5 depreciationReport leaves the first depreciation blank for an asset closed by a reduction before any depreciation', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const asset = create(db, 'account.asset', {
    ...accounts,
    name: 'Written Down Machine',
    acquisition_date: '2026-01-01',
    original_value: 1000,
    salvage_value: 200,
    already_depreciated: 800,
    method: 'linear',
    method_number: 5,
    method_period: '12',
  });
  db = confirmAsset(asset.db, read(asset.db, 'account.asset', asset.id));
  assert.equal((read(db, 'account.asset', asset.id).depreciation_ids ?? []).length, 0, 'the asset has no depreciation line');

  db = modifyAsset(db, read(db, 'account.asset', asset.id), {
    date: '2026-06-01',
    valueChange: -200,
    salvageValue: 0,
    accountId: accountId(db, '680000'),
  });
  const closed = read(db, 'account.asset', asset.id);
  assert.equal(closed.state, 'close', 'the reduction closed the asset');
  assert.equal((closed.depreciation_ids ?? []).length, 0, 'the closed asset has no posted or remaining depreciation line');

  const report = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  const row = report.rows.find((r) => r.a.id === asset.id);
  assert.ok(row, 'the closed asset is part of the schedule');
  assert.equal(row.first_depreciation, '', 'without a depreciation line there is no first depreciation date');
});

test('AST-5 depreciationReport shows the duration of a declining asset that kept its rate settings', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const declining = create(db, 'account.asset', {
    ...accounts,
    name: 'Old Press',
    acquisition_date: '2026-01-01',
    original_value: 1000,
    salvage_value: 0,
    method: 'degressive',
    method_mode: 'rate',
    method_rate: 0.25,
    method_number: 4,
    method_period: '12',
    method_progress_factor: 0.3,
  });
  db = confirmAsset(declining.db, read(declining.db, 'account.asset', declining.id));
  const board = read(db, 'account.asset', declining.id).depreciation_ids ?? [];
  assert.equal(board.length, 4, 'the declining board runs on its duration, not on the rate');

  const report = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  const row = report.rows.find((r) => r.a.id === declining.id);
  assert.equal(row.method, 'Declining');
  assert.equal(row.duration, '4 Years', 'the schedule shows the duration the board uses');
});
