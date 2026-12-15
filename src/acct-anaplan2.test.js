import './models/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { apps, findLeaf, models } from './models/index.js';
import { create, search, groupRecords, matches, read, updateSettings, write, unlink } from './orm.js';
import { seed } from './seed.js';
import { postMove } from './models/accounting.js';
import { analyticBalance, analyticPlanFilters, allocatedShares, budgetReport, activeRootPlans, findAnalyticDistribution } from './models/analyticplus.js';
import { analyticActuals } from './models/finance.js';
import { analyticPlanField, normalizeDistribution, planTotals, remainingInPlan } from './analytic_distribution.js';
import { migrate } from './migrations.js';
import { diffDb, applyDiff, assignIds, remapDiff } from './sync.js';
import { setupDom, find } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const classOf = (node) => props(node)?.className ?? node?.className ?? '';
const hasClass = (node, cls) => typeof classOf(node) === 'string' && classOf(node).split(/\s+/).includes(cls);
const allFind = (root, pred, out = []) => {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const child of root.childNodes ?? []) allFind(child, pred, out);
  return out;
};

async function mountActionView(initialDb, leaf, base, params = new URLSearchParams('view=list')) {
  const prevStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => { mem.clear(); },
  };
  setupDom();
  const origCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const el = origCreate(tag);
    el.insertBefore = (child, before) => {
      const idx = before ? el.childNodes.indexOf(before) : -1;
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      if (child.tagName === 'OPTION') el.options.push(child);
      return el;
    };
    return el;
  };
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { ActionView } = await import('./views/ActionView.jsx');
  await initStore();
  await commit(initialDb);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const render = async (nextParams = params) => {
    await React.act(async () => {
      root.render(React.createElement(ActionView, { leaf, base, params: nextParams }));
    });
  };
  await render();
  return {
    React,
    host,
    getDb,
    render,
    done: async () => {
      await React.act(async () => root.unmount());
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    },
  };
}

async function mountAnalyticItems(initialDb, params = new URLSearchParams('view=list')) {
  // Manual analytic items without a financial account are hidden by the list's default "P&L Accounts" filter (as
  // Odoo 20): open the list without that default to test plans and search.
  return mountActionView(initialDb, { ...findLeaf(apps.find((a) => a.id === 'accounting'), 'analytic-items'), defaultFilters: [] }, '#/accounting/analytic-items', params);
}

const fixture = () => {
  const db = seed();
  const [first, second] = search(db, 'account.analytic.account');
  const expense = search(db, 'account.account').find((a) => a.code === '600000');
  const cash = search(db, 'account.account').find((a) => a.account_type === 'asset_cash');
  return { db, first, second, expense, cash };
};

test('combined plan keys validate and post once with account totals and groupings', () => {
  let { db, first, second, expense, cash } = fixture();
  const same = create(db, 'account.analytic.account', { name: 'Same root', plan_id: first.plan_id }); db = same.db;
  assert.throws(() => normalizeDistribution({ [`${first.id},${same.id}`]: 100 }, db), /one analytic account per root plan/);
  const move = create(db, 'account.move', { move_type: 'entry', date: '2026-10-20', line_ids: [
    { account_id: expense.id, debit: 100, analytic_distribution: { [`${first.id},${second.id}`]: 100 } },
    { account_id: cash.id, credit: 100 },
  ] });
  const posted = postMove(move.db, move.id);
  db = applyDiff(move.db, diffDb(move.db, posted), { isAdmin: true });
  const lines = search(db, 'account.analytic.line').filter((line) => line.move_id === move.id);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].plan_accounts, { [first.plan_id]: first.id, [second.plan_id]: second.id });
  assert.equal(lines[0].amount, -100);
  for (const account of [first, second]) {
    const filter = analyticPlanFilters(db).find((item) => item.id === `analytic-plan-account-${account.plan_id}-${account.id}`);
    assert.ok(filter.fn(lines[0], db));
  }
  assert.equal(analyticBalance(db, first.id).balance, -100);
  assert.equal(analyticBalance(db, second.id).balance, -100);
  const budget = create(db, 'account.budget', { name: 'Combined plans', budget_type: 'expense', company_id: 1,
    date_from: '2026-10-01', date_to: '2026-10-31', lines: [
      { analytic_account_id: first.id, planned: 100 }, { analytic_account_id: second.id, planned: 100 },
    ] });
  db = budget.db;
  assert.deepEqual(budgetReport(db, budget.id, '2026-10-31').map((row) => row.practical), [-100, -100]);
  const totals = analyticActuals(db, { from: '2026-10-20', to: '2026-10-20' });
  assert.equal(totals.get(first.id), -100);
  assert.equal(totals.get(second.id), -100);
  for (const account of [first, second]) {
    const groups = groupRecords(db, 'account.analytic.line', lines, `analytic_plan_${account.plan_id}`);
    assert.equal(groups[0].key, account.id);
    assert.equal(groups[0].records.reduce((sum, line) => sum + line.amount, 0), -100);
  }
  assert.throws(() => applyDiff(db, { upserts: { 'account.analytic.line': [{ ...lines[0], plan_accounts: { [first.plan_id]: second.id } }] }, deletes: {} }, { isAdmin: true }), /Invalid analytic plan accounts/);
});

test('migration places legacy accounts in root slots and archived plans leave the view', () => {
  const { db, first } = fixture();
  const created = create(db, 'account.analytic.line', { name: 'Legacy', date: '2026-10-01', account_id: first.id, amount: 13 });
  const oldSettings = { ...created.db.settings }; delete oldSettings.analytic_project_plan_id;
  const old = { ...created.db, settings: oldSettings, schema_version: 90, records: { ...created.db.records, 'account.analytic.line': created.db.records['account.analytic.line'].map((line) => { const legacy = { ...line }; delete legacy.plan_accounts; return legacy; }) } };
  const migrated = migrate(old);
  assert.equal(migrated.settings.analytic_project_plan_id, first.plan_id);
  const line = search(migrated, 'account.analytic.line').find((r) => r.id === created.id);
  assert.equal(line.plan_accounts[first.plan_id], first.id);
  assert.equal(analyticPlanField(migrated, `analytic_plan_${first.plan_id}`).compute(line, migrated), first.id);
  assert.equal(analyticBalance(migrated, first.id).balance, 13);
  assert.equal(analyticActuals(migrated).get(first.id), analyticActuals(old).get(first.id));
  const archived = { ...migrated, records: { ...migrated.records, 'account.analytic.plan': migrated.records['account.analytic.plan'].map((p) => p.id === first.plan_id ? { ...p, active: false } : p) } };
  assert.ok(!analyticPlanFilters(archived).some((p) => p.id === `analytic-plan-${first.plan_id}`));
  assert.ok(!activeRootPlans(archived).some((p) => p.id === first.plan_id));
});

test('account filter choices respect allowed companies even for shared plans', () => {
  const { db, first } = fixture();
  const restricted = { ...db, settings: { ...db.settings, allowed_company_ids: [1] }, records: {
    ...db.records, 'account.analytic.account': db.records['account.analytic.account'].map((account) => account.id === first.id ? { ...account, company_id: 999 } : account),
  } };
  assert.ok(!analyticPlanFilters(restricted).some((filter) => filter.id === `analytic-plan-account-${first.plan_id}-${first.id}`));
});


test('non-Project items use only their plan slot, including after migration', () => {
  let { db, second, expense, cash } = fixture();
  const draft = create(db, 'account.move', { move_type: 'entry', date: '2026-10-20', line_ids: [
    { account_id: expense.id, debit: 50, analytic_distribution: { [second.id]: 100 } }, { account_id: cash.id, credit: 50 },
  ] });
  db = postMove(draft.db, draft.id);
  const line = search(db, 'account.analytic.line').find((item) => item.move_id === draft.id);
  assert.equal(line.account_id, null);
  assert.equal(line.plan_accounts[second.plan_id], second.id);
  assert.throws(() => unlink(db, 'account.analytic.account', [second.id]), /still used/);
  const forgedDelete = { ...db, records: { ...db.records, 'account.analytic.account': db.records['account.analytic.account'].filter((account) => account.id !== second.id) } };
  assert.throws(() => applyDiff(db, diffDb(db, forgedDelete), { isAdmin: true }), /still used/);
  assert.equal(analyticActuals(db).get(second.id), -50);
  const legacy = { ...db, schema_version: 90, records: { ...db.records, 'account.analytic.line': [{ ...line, account_id: second.id, plan_accounts: undefined }] } };
  const migrated = migrate(legacy);
  const upgraded = migrated.records['account.analytic.line'][0];
  assert.equal(upgraded.account_id, null);
  assert.equal(upgraded.plan_accounts[second.plan_id], second.id);
  assert.equal(analyticActuals(migrated).get(second.id), -50);
});

test('Project plan setting is validated, admin-only and cannot change with analytic items', () => {
  let { db, first, second } = fixture();
  assert.equal(db.settings.analytic_project_plan_id, first.plan_id);
  assert.throws(() => updateSettings(db, { analytic_project_plan_id: 999999 }), /existing root/);
  assert.throws(() => updateSettings(db, { analytic_project_plan_id: second.plan_id }), /while analytic items exist/);
  const without = { ...db, records: { ...db.records, 'account.analytic.line': [] } };
  const child = create(without, 'account.analytic.plan', { name: 'Child', parent_id: first.plan_id });
  assert.throws(() => updateSettings(child.db, { analytic_project_plan_id: child.id }), /existing root/);
  assert.throws(() => write(without, 'account.analytic.plan', first.plan_id, { parent_id: second.plan_id }), /must remain a root/);
  assert.throws(() => unlink(without, 'account.analytic.plan', [first.plan_id]), /must remain a root/);
  const changed = updateSettings(without, { analytic_project_plan_id: second.plan_id });
  const applied = applyDiff(without, diffDb(without, changed), { isAdmin: true });
  assert.equal(applied.settings.analytic_project_plan_id, second.plan_id);
  const newProjectLine = create(applied, 'account.analytic.line', { name: 'New project', date: '2026-10-01', account_id: second.id });
  assert.equal(search(newProjectLine.db, 'account.analytic.line').find((line) => line.id === newProjectLine.id).account_id, second.id);
  const otherLine = create(newProjectLine.db, 'account.analytic.line', { name: 'Other plan', date: '2026-10-01', account_id: first.id });
  assert.equal(search(otherLine.db, 'account.analytic.line').find((line) => line.id === otherLine.id).account_id, null);
  assert.equal(applyDiff(without, diffDb(without, changed), { isAdmin: false }).settings.analytic_project_plan_id, first.plan_id);
  const forged = { ...db, settings: { ...db.settings, analytic_project_plan_id: second.plan_id } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /while analytic items exist/);
});


test('moving an account across roots reclassifies its existing lines through sync', () => {
  let { db, first, second } = fixture();
  const created = create(db, 'account.analytic.line', { name: 'Move between roots', date: '2026-10-01', account_id: first.id, amount: 7 });
  db = created.db;
  const moved = write(db, 'account.analytic.account', first.id, { plan_id: second.plan_id });
  const line = moved.records['account.analytic.line'].find((item) => item.id === created.id);
  assert.equal(line.account_id, null);
  assert.equal(line.plan_accounts[second.plan_id], first.id);
  const synced = applyDiff(db, diffDb(db, moved), { isAdmin: true });
  assert.equal(synced.records['account.analytic.line'].find((item) => item.id === created.id).account_id, null);
  const forged = { ...db, records: { ...db.records, 'account.analytic.account': db.records['account.analytic.account'].map((account) => account.id === first.id ? { ...account, plan_id: second.plan_id } : account) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Invalid analytic plan accounts/);
});


test('reparenting a child plan moves line accounts across root slots', () => {
  let { db, first, second } = fixture();
  const child = create(db, 'account.analytic.plan', { name: 'Child project', parent_id: first.plan_id });
  const account = create(child.db, 'account.analytic.account', { name: 'Child account', plan_id: child.id });
  const made = create(account.db, 'account.analytic.line', { name: 'Child line', date: '2026-10-01', account_id: account.id, amount: 9 });
  db = made.db;
  const moved = write(db, 'account.analytic.plan', child.id, { parent_id: second.plan_id });
  const line = moved.records['account.analytic.line'].find((item) => item.id === made.id);
  assert.equal(line.account_id, null);
  assert.equal(line.plan_accounts[second.plan_id], account.id);
  const synced = applyDiff(db, diffDb(db, moved), { isAdmin: true });
  assert.equal(synced.records['account.analytic.line'].find((item) => item.id === made.id).plan_accounts[second.plan_id], account.id);
  const forged = { ...db, records: { ...db.records, 'account.analytic.plan': db.records['account.analytic.plan'].map((plan) => plan.id === child.id ? { ...plan, parent_id: second.plan_id } : plan) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Invalid analytic plan accounts/);
});

test('analytic-items group-by offers one Analytic Account, one per active root plan, groups Regions-only lines, and handles removed-key favorites', async () => {
  let { db, second } = fixture();
  const regionsLine = create(db, 'account.analytic.line', { name: 'Regions Only Item', date: '2026-10-05', account_id: second.id, amount: 42 });
  db = regionsLine.db;
  assert.equal(search(db, 'account.analytic.line').find((l) => l.id === regionsLine.id).account_id, null);

  db = updateSettings(db, {
    favorites: {
      'account.analytic.line': [
        { name: 'Removed Account Only', search: { terms: [], filters: [], groupBy: ['account_id'], archived: false, rel: null } },
        { name: 'Removed Account + Date', search: { terms: [], filters: [], groupBy: ['account_id', 'date'], archived: false, rel: null } },
      ],
    },
  });

  const roots = activeRootPlans(db);
  assert.ok(roots.length >= 2);

  // List view: SearchPanel group-by list and default grouping for Regions-only lines
  const listCtx = await mountAnalyticItems(db, new URLSearchParams('view=list'));
  try {
    const groupRows = allFind(listCtx.host, (n) => n.tagName === 'TR' && hasClass(n, 'group-row')).map((n) => n.textContent);
    assert.equal(groupRows.some((t) => t.includes(second.name)), true, 'Regions-only line groups under its Regions account');
    const secondGroupRow = find(listCtx.host, (n) => n.tagName === 'TR' && hasClass(n, 'group-row') && n.textContent.includes(second.name));
    await listCtx.React.act(async () => { props(secondGroupRow).onClick(); });
    assert.equal(listCtx.host.textContent.includes('Regions Only Item'), true, 'Regions-only line is inside its Regions account group');

    const toggleBtn = find(listCtx.host, (n) => n.tagName === 'BUTTON' && hasClass(n, 'search-toggle'));
    await listCtx.React.act(async () => { props(toggleBtn).onClick(); });

    const groupBySection = find(listCtx.host, (n) => n.tagName === 'SECTION' && n.textContent.includes('Group By'));
    const groupByButtons = allFind(groupBySection, (n) => n.tagName === 'BUTTON').map((n) => n.textContent);
    assert.equal(groupByButtons.filter((l) => l === 'Analytic Account').length, 1, 'SearchPanel offers exactly one Analytic Account group-by');
    for (const plan of roots) {
      assert.equal(groupByButtons.filter((l) => l === plan.name).length, 1, `SearchPanel offers root plan group-by ${plan.name}`);
    }

    // Favorite referencing only removed key (`account_id`) falls back to ungrouped without crashing
    const removedOnlyFav = find(listCtx.host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Removed Account Only');
    await listCtx.React.act(async () => { props(removedOnlyFav).onClick(); });
    assert.equal(allFind(listCtx.host, (n) => hasClass(n, 'facet')).length, 0, 'removed group-by key must not leave a facet');
    assert.equal(allFind(listCtx.host, (n) => n.tagName === 'TR' && hasClass(n, 'group-row')).length, 0, 'falls back to no group-by');
    assert.ok(listCtx.host.textContent.includes('Regions Only Item'), 'records remain visible when ungrouped');

    // Favorite referencing removed key + valid key (`['account_id', 'date']`) falls back to grouping only by `date`
    await listCtx.React.act(async () => { props(toggleBtn).onClick(); });
    const removedPlusDateFav = find(listCtx.host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Removed Account + Date');
    await listCtx.React.act(async () => { props(removedPlusDateFav).onClick(); });
    const facets = allFind(listCtx.host, (n) => hasClass(n, 'facet')).map((n) => n.textContent);
    assert.equal(facets.some((t) => t.includes('Analytic Account')), false, 'removed key must not appear in facet');
    assert.equal(facets.some((t) => t.includes('Date')), true, 'valid key remains in facet');
    assert.ok(allFind(listCtx.host, (n) => n.tagName === 'TR' && hasClass(n, 'group-row')).some((tr) => tr.textContent.includes('October 2026')));
  } finally {
    await listCtx.done();
  }

  // Pivot view: Rows and Columns selects have exactly one Analytic Account and one per active root plan
  const pivotCtx = await mountAnalyticItems(db, new URLSearchParams('view=pivot'));
  try {
    const selects = allFind(pivotCtx.host, (n) => n.tagName === 'SELECT');
    const rowColSelects = selects.filter((s) => allFind(s, (o) => o.tagName === 'OPTION' && o.textContent === 'Analytic Account').length > 0);
    assert.equal(rowColSelects.length, 2, 'Pivot Rows and Columns selects both offer Analytic Account');
    for (const sel of rowColSelects) {
      const labels = allFind(sel, (o) => o.tagName === 'OPTION').map((o) => o.textContent);
      assert.equal(labels.filter((l) => l === 'Analytic Account').length, 1, 'Pivot select offers exactly one Analytic Account');
      for (const plan of roots) {
        assert.equal(labels.filter((l) => l === plan.name).length, 1, `Pivot select offers root plan ${plan.name}`);
      }
    }

    // Applying removed-key favorite in Pivot view does not crash
    const toggleBtn = find(pivotCtx.host, (n) => n.tagName === 'BUTTON' && hasClass(n, 'search-toggle'));
    await pivotCtx.React.act(async () => { props(toggleBtn).onClick(); });
    const removedOnlyFav = find(pivotCtx.host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Removed Account Only');
    await pivotCtx.React.act(async () => { props(removedOnlyFav).onClick(); });
    assert.ok(find(pivotCtx.host, (n) => n.tagName === 'TABLE' && hasClass(n, 'pivot')), 'Pivot table renders without crashing');
  } finally {
    await pivotCtx.done();
  }
});

test('Finding 1: admin settings sync works on plan-less databases and with stale project plan snapshots', () => {
  const { db, first, second } = fixture();
  const baseSettings = { ...db.settings };
  delete baseSettings.analytic_project_plan_id;
  const planlessLegacy = {
    ...db,
    schema_version: 90,
    settings: baseSettings,
    records: {
      ...db.records,
      'account.analytic.plan': [],
      'account.analytic.account': [],
      'account.analytic.line': [],
    },
  };
  const migrated = migrate(planlessLegacy);
  assert.equal('analytic_project_plan_id' in migrated.settings, false);

  const renamed = updateSettings(migrated, { company: 'Planless Co' });
  const synced = applyDiff(migrated, diffDb(migrated, renamed), { isAdmin: true });
  assert.equal(synced.settings.company, 'Planless Co');

  // Existing DBs that already persisted analytic_project_plan_id: null can still sync settings.
  const nullPersisted = { ...migrated, settings: { ...migrated.settings, analytic_project_plan_id: null } };
  const renamedNull = updateSettings(nullPersisted, { ...nullPersisted.settings, company: 'Legacy Null Co' });
  const syncedNull = applyDiff(nullPersisted, diffDb(nullPersisted, renamedNull), { isAdmin: true });
  assert.equal(syncedNull.settings.company, 'Legacy Null Co');

  // Stale client snapshot still holding first.plan_id can sync unrelated settings after server moved to second.plan_id and lines exist.
  const clientSnapshot = { ...db, records: { ...db.records, 'account.analytic.line': [] } };
  const movedServer = updateSettings(clientSnapshot, { analytic_project_plan_id: second.plan_id });
  const serverWithLines = create(movedServer, 'account.analytic.line', { name: 'After switch', date: '2026-10-01', account_id: second.id }).db;
  const clientRename = updateSettings(clientSnapshot, { company: 'Client Rename' });
  const syncedStale = applyDiff(serverWithLines, diffDb(clientSnapshot, clientRename), { isAdmin: true });
  assert.equal(syncedStale.settings.company, 'Client Rename');
  assert.equal(syncedStale.settings.analytic_project_plan_id, second.plan_id);

  // Explicit invalid changes to analytic_project_plan_id are still rejected.
  assert.throws(() => updateSettings(db, { analytic_project_plan_id: null }), /existing root/);
  assert.throws(() => applyDiff(serverWithLines, { settings: { analytic_project_plan_id: first.plan_id } }, { isAdmin: true }), /while analytic items exist/);
});

test('Finding 2: budget commitments include combined distribution keys for every represented budget account', () => {
  let { db, first, second } = fixture();
  const third = create(db, 'account.analytic.account', { name: 'Other Project', plan_id: first.plan_id });
  db = third.db;
  const partner = search(db, 'res.partner')[0];
  const product = search(db, 'product')[0];
  const po = create(db, 'purchase.order', {
    partner_id: partner.id,
    date_order: '2026-10-15',
    state: 'purchase',
    company_id: 1,
    order_line: [
      {
        id: 501,
        product_id: product.id,
        qty: 1,
        price_unit: 100,
        uom_id: product.uom_id,
        analytic_distribution: { [`${first.id},${second.id}`]: 60, [`${third.id},${second.id}`]: 40 },
      },
    ],
  });
  db = po.db;
  const budget = create(db, 'account.budget', {
    name: 'Combined Commitment Budget',
    budget_type: 'expense',
    company_id: 1,
    date_from: '2026-10-01',
    date_to: '2026-10-31',
    lines: [
      { analytic_account_id: first.id, planned: 100 },
      { analytic_account_id: second.id, planned: 100 },
      { analytic_account_id: third.id, planned: 100 },
    ],
  });
  const rows = budgetReport(budget.db, budget.id, '2026-10-31');
  assert.deepEqual(rows.map((r) => r.committed), [-60, -100, -40]);
});

test('Finding 3: findAnalyticDistribution retains combined keys and checks all represented root plans', () => {
  let { db, first, second } = fixture();
  const subFirstPlan = create(db, 'account.analytic.plan', { name: 'Sub Project', parent_id: first.plan_id });
  const subFirstAcc = create(subFirstPlan.db, 'account.analytic.account', { name: 'Sub Proj Acc', plan_id: subFirstPlan.id });
  const thirdPlan = create(subFirstAcc.db, 'account.analytic.plan', { name: 'Departments' });
  const thirdAcc = create(thirdPlan.db, 'account.analytic.account', { name: 'Engineering', plan_id: thirdPlan.id });
  db = thirdAcc.db;

  const partner = search(db, 'res.partner')[0];
  const product = search(db, 'product')[0];
  db = create(db, 'account.analytic.distribution.model', {
    partner_id: partner.id,
    product_id: product.id,
    sequence: 1,
    company_id: 1,
    analytic_distribution: { [`${first.id},${second.id}`]: 100 },
  }).db;
  db = create(db, 'account.analytic.distribution.model', {
    partner_id: partner.id,
    sequence: 2,
    company_id: 1,
    analytic_distribution: { [subFirstAcc.id]: 100 },
  }).db;
  db = create(db, 'account.analytic.distribution.model', {
    account_prefix: '400',
    sequence: 3,
    company_id: 1,
    analytic_distribution: { [thirdAcc.id]: 100 },
  }).db;

  const dist = findAnalyticDistribution(db, { partner_id: partner.id, product_id: product.id, account_code: '400000', company_id: 1 });
  assert.deepEqual(dist, { [`${first.id},${second.id}`]: 100, [thirdAcc.id]: 100 });

  const lineOnchange = models['account.move'].fields.invoice_line_ids.onchange;
  const changed = lineOnchange({ product_id: product.id, qty: 1, price_unit: 100 }, 'product_id', db, { move_type: 'out_invoice', partner_id: partner.id, company_id: 1 });
  assert.deepEqual(changed.analytic_distribution, { [`${first.id},${second.id}`]: 100, [thirdAcc.id]: 100 });
});

test('Finding 4: sync ID remapping handles combined distribution keys and detects collisions', () => {
  let { db, first, second, expense, cash } = fixture();
  const rival = create(db, 'account.analytic.account', { name: 'Server Analytic', plan_id: first.plan_id });
  const server = applyDiff(db, diffDb(db, rival.db), { isAdmin: true });

  const clientAcc = create(db, 'account.analytic.account', { name: 'Client Analytic', plan_id: first.plan_id });
  const move = create(clientAcc.db, 'account.move', {
    move_type: 'entry',
    date: '2026-10-20',
    line_ids: [
      { account_id: expense.id, debit: 100, analytic_distribution: { [`${clientAcc.id},${second.id}`]: 100 } },
      { account_id: cash.id, credit: 100 },
    ],
  });
  const model = create(move.db, 'account.analytic.distribution.model', {
    company_id: 1,
    analytic_distribution: { [`${clientAcc.id},${second.id}`]: 100 },
  });

  const { diff, remapped } = assignIds(server, diffDb(db, model.db));
  const remappedAccId = remapped['account.analytic.account'][clientAcc.id];
  assert.ok(remappedAccId > clientAcc.id);
  const applied = applyDiff(server, diff, { isAdmin: true });

  const savedMove = applied.records['account.move'].find((m) => m.id === (remapped['account.move']?.[move.id] ?? move.id));
  assert.deepEqual(savedMove.line_ids[0].analytic_distribution, { [`${remappedAccId},${second.id}`]: 100 });
  const savedModel = applied.records['account.analytic.distribution.model'].find((m) => m.id === (remapped['account.analytic.distribution.model']?.[model.id] ?? model.id));
  assert.deepEqual(savedModel.analytic_distribution, { [`${remappedAccId},${second.id}`]: 100 });

  assert.throws(
    () => remapDiff({ upserts: { 'account.analytic.distribution.model': [{ id: 1, analytic_distribution: { '5,2': 50, '6,2': 50 } }] } }, { 'account.analytic.account': { 5: 6 } }),
    /collision/,
  );
  assert.throws(
    () => remapDiff({ upserts: { 'account.analytic.distribution.model': [{ id: 1, analytic_distribution: { '5,6': 100 } }] } }, { 'account.analytic.account': { 5: 6 } }),
    /collision/,
  );
});

test('Finding 5: exporting related subfields of virtual plan columns resolves computed parent accounts', async () => {
  const { exportTable } = await import('./views/ExportDialog.jsx');
  const { db, first, second } = fixture();
  const created = create(db, 'account.analytic.line', { name: 'Regions Export Line', date: '2026-10-05', account_id: second.id, amount: 25 });
  const line = search(created.db, 'account.analytic.line').find((l) => l.id === created.id);
  const listFields = {
    analytic_line_account: analyticPlanField(created.db, 'analytic_line_account'),
    [`analytic_plan_${first.plan_id}`]: analyticPlanField(created.db, `analytic_plan_${first.plan_id}`),
    [`analytic_plan_${second.plan_id}`]: analyticPlanField(created.db, `analytic_plan_${second.plan_id}`),
  };
  const table = exportTable(
    created.db,
    'account.analytic.line',
    [line],
    [`analytic_plan_${second.plan_id}/name`, 'analytic_line_account/name', `analytic_plan_${first.plan_id}/name`, `analytic_plan_${second.plan_id}`],
    false,
    {},
    listFields,
  );
  assert.deepEqual(table.rows[1], [second.name, second.name, '', second.name]);
});

test('Finding 6: cross-company accounts in combined distribution keys are rejected on distribution models', () => {
  let { db, first } = fixture();
  const c2 = create(db, 'res.company', { name: 'Branch Co', currency_id: db.records['res.currency'][0].id });
  const foreignAcc = create(c2.db, 'account.analytic.account', { name: 'Foreign Region', plan_id: first.plan_id === 1 ? 2 : 1, company_id: c2.id });
  db = foreignAcc.db;

  assert.throws(
    () => create(db, 'account.analytic.distribution.model', {
      company_id: 1,
      analytic_distribution: { [`${first.id},${foreignAcc.id}`]: 100 },
    }),
    /must belong to the model company/,
  );
});

test('Finding 7: analytic-item search finds non-project lines by plan_accounts account names', async () => {
  let { db, second } = fixture();
  const created = create(db, 'account.analytic.line', { name: 'Non-project search item', date: '2026-10-05', account_id: second.id, amount: 42 });
  db = created.db;
  const line = search(db, 'account.analytic.line').find((l) => l.id === created.id);
  assert.equal(line.account_id, null);
  assert.equal(matches(db, 'account.analytic.line', line, ['Cairo']), true);
  assert.equal(matches(db, 'account.analytic.line', line, ['Cairo'], ['name', 'account_id']), true);

  const listCtx = await mountAnalyticItems(db, new URLSearchParams('view=list'));
  try {
    const searchInput = find(listCtx.host, (n) => n.tagName === 'INPUT' && props(n)?.placeholder === 'Search...');
    assert.ok(searchInput, 'search input exists');
    await listCtx.React.act(async () => {
      props(searchInput).onChange({ target: { value: 'Cairo' } });
    });
    await listCtx.React.act(async () => {
      props(searchInput).onKeyDown({ key: 'Enter', preventDefault: () => {} });
    });
    const cairoGroupRow = find(listCtx.host, (n) => n.tagName === 'TR' && hasClass(n, 'group-row') && n.textContent.includes(second.name));
    assert.ok(cairoGroupRow, 'matching non-project account group appears after search');
    await listCtx.React.act(async () => {
      props(cairoGroupRow).onClick();
    });
    assert.equal(listCtx.host.textContent.includes('Non-project search item'), true);
  } finally {
    await listCtx.done();
  }
});

test('Finding 8: project plan setting is persisted on first root plan and cannot shift via sequence or reparenting', () => {
  const { db } = fixture();
  const cleanSettings = { ...db.settings };
  delete cleanSettings.analytic_project_plan_id;
  const empty = {
    ...db,
    settings: cleanSettings,
    records: {
      ...db.records,
      'account.analytic.plan': [],
      'account.analytic.account': [],
      'account.analytic.line': [],
    },
  };
  const p1 = create(empty, 'account.analytic.plan', { name: 'Initial Project', sequence: 20 });
  assert.equal(p1.db.settings.analytic_project_plan_id, p1.id);

  const p2 = create(p1.db, 'account.analytic.plan', { name: 'Earlier Sequence', sequence: 5 });
  assert.equal(p2.db.settings.analytic_project_plan_id, p1.id);

  assert.throws(() => write(p2.db, 'account.analytic.plan', p1.id, { parent_id: p2.id }), /must remain a root/);
  assert.throws(() => unlink(p2.db, 'account.analytic.plan', [p1.id]), /must remain a root/);

  // Even if a pre-existing DB lacked analytic_project_plan_id, guard protects the implicit project plan (lowest sequence: p2) and re-sequencing freezes it.
  const implicit = { ...p2.db, settings: cleanSettings };
  assert.throws(() => write(implicit, 'account.analytic.plan', p2.id, { parent_id: p1.id }), /must remain a root/);
  assert.throws(() => unlink(implicit, 'account.analytic.plan', [p2.id]), /must remain a root/);
  const forgedImplicitReparent = {
    ...implicit,
    records: {
      ...implicit.records,
      'account.analytic.plan': implicit.records['account.analytic.plan'].map((p) => (p.id === p2.id ? { ...p, parent_id: p1.id, sequence: 99 } : p)),
    },
  };
  assert.throws(() => applyDiff(implicit, diffDb(implicit, forgedImplicitReparent), { isAdmin: true }), /must remain a root/);
  const resequenced = write(implicit, 'account.analytic.plan', p1.id, { sequence: 1 });
  assert.equal(resequenced.settings.analytic_project_plan_id, p2.id);
});

test('Finding 9: List caches computed fields once per record/field per render and shares cache across sort and cells', async () => {
  setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { List } = await import('./views/List.jsx');

  let materializedCalls = 0;
  let lazyCalls = 0;
  let virtualCalls = 0;
  models['test.list.perf'] = {
    label: 'List Perf',
    fields: {
      name: { type: 'char', label: 'Name' },
      mat: { type: 'integer', label: 'Materialized', compute: (r) => { materializedCalls += 1; return r.base * 2; } },
      laz: { type: 'integer', label: 'Lazy', lazy: true, compute: (r) => { lazyCalls += 1; return r.base * 3; } },
    },
    list: ['name', 'mat', 'laz'],
  };
  try {
    const baseDb = {
      ...seed(),
      records: {
        ...seed().records,
        'test.list.perf': [
          { id: 1, name: 'Row A', base: 3 },
          { id: 2, name: 'Row B', base: 1 },
          { id: 3, name: 'Row C', base: 2 },
          { id: 4, name: 'Row D', base: 4 },
        ],
      },
    };
    const records = search(baseDb, 'test.list.perf');
    assert.equal(materializedCalls, 4);
    assert.equal(lazyCalls, 0);
    materializedCalls = 0;

    const listFields = {
      virt: { type: 'integer', label: 'Virtual', compute: (r) => { virtualCalls += 1; return r.base * 5; } },
    };

    const host = globalThis.document.createElement('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    try {
      await React.act(async () => {
        root.render(React.createElement(List, {
          db: baseDb,
          model: 'test.list.perf',
          records,
          open: () => {},
          selected: new Set(),
          setSelected: () => {},
          groupBy: [],
          page: { start: 0, end: 10 },
          list: ['name', 'mat', 'laz', 'virt'],
          listFields,
        }));
      });
      assert.equal(materializedCalls, 8, 'materialized compute runs once per record per render (mount + optionalCols effect)');
      assert.equal(lazyCalls, 8, 'lazy compute runs once per record per render (mount + optionalCols effect)');
      assert.equal(virtualCalls, 8, 'virtual field runs once per record per render (mount + optionalCols effect)');

      materializedCalls = 0;
      virtualCalls = 0;
      lazyCalls = 0;
      const virtSortBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.includes('Virtual'));
      await React.act(async () => {
        props(virtSortBtn).onClick();
      });
      // 4 in sortRecords cached in WeakMap and reused by cell rendering (not O(n log n) + 4, and not 8).
      assert.equal(virtualCalls, 4, 'sorting shares per-render WeakMap cache with cell rendering');
      assert.equal(materializedCalls, 4);
      assert.equal(lazyCalls, 4);

      materializedCalls = 0;
      virtualCalls = 0;
      lazyCalls = 0;
      const matSortBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.includes('Materialized'));
      await React.act(async () => {
        props(matSortBtn).onClick();
      });
      assert.equal(materializedCalls, 4, 'sorting by model compute field shares cache with cell rendering');
      assert.equal(lazyCalls, 4);
      assert.equal(virtualCalls, 4);
    } finally {
      await React.act(async () => root.unmount());
    }
  } finally {
    delete models['test.list.perf'];
  }
});

test('Finding 10: combined-key rounding totals remain consistent across all represented plans', () => {
  let { db, first, second, expense, cash } = fixture();
  const p2 = create(db, 'account.analytic.account', { name: 'Project Two', plan_id: first.plan_id });
  const p3 = create(p2.db, 'account.analytic.account', { name: 'Project Three', plan_id: first.plan_id });
  const r2 = create(p3.db, 'account.analytic.account', { name: 'Region Two', plan_id: second.plan_id });
  const thirdPlan = create(r2.db, 'account.analytic.plan', { name: 'Dept' });
  const d1 = create(thirdPlan.db, 'account.analytic.account', { name: 'Dept One', plan_id: thirdPlan.id });
  db = d1.db;

  // Case A: 0.03 split 50% single-plan P1 and 50% combined (R1, P2) -> P1 gets -0.01, R1/P2 gets -0.02.
  const moveA = create(db, 'account.move', {
    move_type: 'entry',
    date: '2026-10-20',
    line_ids: [
      { account_id: expense.id, debit: 0.03, analytic_distribution: { [first.id]: 50, [`${second.id},${p2.id}`]: 50 } },
      { account_id: cash.id, credit: 0.03 },
    ],
  });
  const postedA = postMove(moveA.db, moveA.id);
  const linesA = search(postedA, 'account.analytic.line').filter((l) => l.move_id === moveA.id);
  assert.equal(Number(linesA.reduce((s, l) => s + l.amount, 0).toFixed(2)), -0.03);
  assert.equal(read(postedA, 'account.analytic.account', second.id).balance, -0.02);
  assert.equal(read(postedA, 'account.analytic.account', first.id).balance, -0.01);
  assert.equal(read(postedA, 'account.analytic.account', p2.id).balance, -0.02);

  // Case B: 1.00 with 33.33% combined (R1, P1) and 33.33% single-plan P2 -> R1 = -0.33, P1+P2 = -0.67.
  const moveB = create(db, 'account.move', {
    move_type: 'entry',
    date: '2026-10-20',
    line_ids: [
      { account_id: expense.id, debit: 1.00, analytic_distribution: { [`${second.id},${first.id}`]: 33.33, [p2.id]: 33.33 } },
      { account_id: cash.id, credit: 1.00 },
    ],
  });
  const postedB = postMove(moveB.db, moveB.id);
  const linesB = search(postedB, 'account.analytic.line').filter((l) => l.move_id === moveB.id);
  assert.equal(Number(linesB.reduce((s, l) => s + l.amount, 0).toFixed(2)), -0.67);
  assert.equal(read(postedB, 'account.analytic.account', second.id).balance, -0.33);
  assert.equal(read(postedB, 'account.analytic.account', p2.id).balance, -0.34);

  // Case C: 1.00 across 3 plans: (R1,P1) 33.33%, (R2,P2) 33.33%, (D1,P3) 33.34% -> R=-0.67, P=-1.00, D=-0.33.
  const moveC = create(db, 'account.move', {
    move_type: 'entry',
    date: '2026-10-20',
    line_ids: [
      {
        account_id: expense.id,
        debit: 1.00,
        analytic_distribution: {
          [`${second.id},${first.id}`]: 33.33,
          [`${r2.id},${p2.id}`]: 33.33,
          [`${d1.id},${p3.id}`]: 33.34,
        },
      },
      { account_id: cash.id, credit: 1.00 },
    ],
  });
  const postedC = postMove(moveC.db, moveC.id);
  const linesC = search(postedC, 'account.analytic.line').filter((l) => l.move_id === moveC.id);
  const sumForPlan = (planId) => Number(linesC.filter((l) => l.plan_accounts?.[planId]).reduce((s, l) => s + l.amount, 0).toFixed(2));
  assert.equal(sumForPlan(first.plan_id), -1.00);
  assert.equal(sumForPlan(second.plan_id), -0.67);
  assert.equal(sumForPlan(thirdPlan.id), -0.33);
});

test('Finding 11: planTotals and remainingInPlan include combined distribution rows across all represented root plans', () => {
  let { db, first, second } = fixture();
  const sub = create(db, 'account.analytic.plan', { name: 'Sub Regions', parent_id: second.plan_id });
  const subAcc = create(sub.db, 'account.analytic.account', { name: 'Alexandria', plan_id: sub.id });
  db = subAcc.db;

  const totals = planTotals([
    { accountId: `${first.id},${subAcc.id}`, percent: 60 },
    { accountId: second.id, percent: 50 },
  ], db);

  const proj = totals.find((g) => g.key === `plan:${first.plan_id}`);
  const reg = totals.find((g) => g.key === `plan:${second.plan_id}`);
  assert.ok(proj && reg);
  assert.equal(proj.total, 60);
  assert.equal(proj.over, false);
  assert.equal(reg.total, 110);
  assert.equal(reg.over, true);
  assert.equal(remainingInPlan([{ accountId: `${first.id},${subAcc.id}`, percent: 60 }], first, db), 40);
  assert.equal(remainingInPlan([{ accountId: `${first.id},${subAcc.id}`, percent: 60 }], second, db), 40);
});

test('compute always wins over stale stored values in List cells, List sort, and orm matches', async () => {
  setupDom();
  const origCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const el = origCreate(tag);
    el.appendChild = (child) => {
      if (child.parentNode) child.parentNode.removeChild(child);
      el.childNodes.push(child);
      child.parentNode = el;
      if (child.tagName === 'OPTION') el.options.push(child);
      return child;
    };
    el.insertBefore = (child, before) => {
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = before ? el.childNodes.indexOf(before) : -1;
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      if (child.tagName === 'OPTION') el.options.push(child);
      return child;
    };
    return el;
  };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { List } = await import('./views/List.jsx');

  const db = seed();
  const partners = search(db, 'res.partner');
  const p1 = partners[0];
  const p2 = partners[1];
  assert.ok(p1 && p2 && p1.name !== p2.name);

  models['test.compute.wins'] = {
    label: 'Compute Wins',
    fields: {
      name: { type: 'char', label: 'Name' },
      score: { type: 'integer', label: 'Score', compute: (r) => r.base * 10 },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner', compute: (r) => r.actual_partner_id },
    },
    list: ['name', 'score', 'partner_id'],
  };
  try {
    // Raw records carry stale stored values for `score` and `partner_id` that disagree with compute().
    const records = [
      { id: 1, name: 'Row A', base: 3, score: 1, actual_partner_id: p2.id, partner_id: p1.id },
      { id: 2, name: 'Row B', base: 1, score: 999, actual_partner_id: p1.id, partner_id: p2.id },
      { id: 3, name: 'Row C', base: 2, score: 500, actual_partner_id: p2.id, partner_id: p1.id },
    ];

    assert.equal(matches(db, 'test.compute.wins', records[0], [p2.name]), true, 'matches uses computed many2one value');
    assert.equal(matches(db, 'test.compute.wins', records[0], [p1.name]), false, 'matches ignores stale stored many2one value');

    const host = globalThis.document.createElement('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    try {
      await React.act(async () => {
        root.render(React.createElement(List, {
          db,
          model: 'test.compute.wins',
          records,
          open: () => {},
          selected: new Set(),
          setSelected: () => {},
          groupBy: [],
          page: { start: 0, end: 10 },
        }));
      });

      const bodyRows = () => allFind(host, (n) => n.tagName === 'TBODY').flatMap((tb) => allFind(tb, (n) => n.tagName === 'TR'));
      const rowCells = (tr) => allFind(tr, (n) => n.tagName === 'TD').slice(1).map((td) => td.textContent);

      assert.deepEqual(bodyRows().map(rowCells), [
        ['Row A', '30', p2.name],
        ['Row B', '10', p1.name],
        ['Row C', '20', p2.name],
      ], 'List cells display computed values instead of stale stored values');

      const scoreSortBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.includes('Score'));
      await React.act(async () => {
        props(scoreSortBtn).onClick();
      });
      assert.deepEqual(bodyRows().map(rowCells), [
        ['Row B', '10', p1.name],
        ['Row C', '20', p2.name],
        ['Row A', '30', p2.name],
      ], 'List ascending sort uses computed values (10, 20, 30), not stale stored values (1, 500, 999)');

      await React.act(async () => {
        props(scoreSortBtn).onClick();
      });
      assert.deepEqual(bodyRows().map(rowCells), [
        ['Row A', '30', p2.name],
        ['Row C', '20', p2.name],
        ['Row B', '10', p1.name],
      ], 'List descending sort uses computed values');
    } finally {
      await React.act(async () => root.unmount());
    }
  } finally {
    delete models['test.compute.wins'];
  }
});

test('migration preserves an existing valid root analytic_project_plan_id and falls back only when absent or invalid', () => {
  const { db, first, second } = fixture();
  assert.notEqual(first.plan_id, second.plan_id);
  const lineSelected = create(db, 'account.analytic.line', { name: 'Selected Plan Line', date: '2026-10-01', account_id: second.id, amount: 15 });
  const lineFirst = create(lineSelected.db, 'account.analytic.line', { name: 'First Plan Line', date: '2026-10-02', account_id: first.id, amount: 25 });
  const stripSlots = (records) => records.map((line) => {
    const legacy = { ...line };
    delete legacy.plan_accounts;
    return legacy;
  });

  // Existing valid non-first root plan selection must be preserved.
  const v90Configured = {
    ...lineFirst.db,
    schema_version: 90,
    settings: { ...lineFirst.db.settings, analytic_project_plan_id: second.plan_id },
    records: {
      ...lineFirst.db.records,
      'account.analytic.line': stripSlots(
        lineFirst.db.records['account.analytic.line'].map((l) => (
          l.id === lineSelected.id ? { ...l, account_id: second.id } : l.id === lineFirst.id ? { ...l, account_id: first.id } : l
        )),
      ),
    },
  };
  const migratedConfigured = migrate(v90Configured);
  assert.equal(migratedConfigured.settings.analytic_project_plan_id, second.plan_id);
  const migratedSelectedLine = migratedConfigured.records['account.analytic.line'].find((l) => l.id === lineSelected.id);
  const migratedFirstLine = migratedConfigured.records['account.analytic.line'].find((l) => l.id === lineFirst.id);
  assert.equal(migratedSelectedLine.account_id, second.id);
  assert.equal(migratedSelectedLine.plan_accounts[second.plan_id], second.id);
  assert.equal(migratedFirstLine.account_id, null);
  assert.equal(migratedFirstLine.plan_accounts[first.plan_id], first.id);

  // Invalid setting (dangling ID or sub-plan) falls back to first root plan in sequence.
  const subPlan = create(lineFirst.db, 'account.analytic.plan', { name: 'Child Plan', parent_id: second.plan_id });
  for (const invalidPlanId of [999999, subPlan.id]) {
    const v90Invalid = {
      ...subPlan.db,
      schema_version: 90,
      settings: { ...subPlan.db.settings, analytic_project_plan_id: invalidPlanId },
      records: { ...subPlan.db.records, 'account.analytic.line': stripSlots(subPlan.db.records['account.analytic.line']) },
    };
    const migratedInvalid = migrate(v90Invalid);
    assert.equal(migratedInvalid.settings.analytic_project_plan_id, first.plan_id);
  }
});

test('allocatedShares reconciles combined-key plan totals via two-step absorption on unshared items', () => {
  let { db, first, second, expense, cash } = fixture();
  const a2 = create(db, 'account.analytic.account', { name: 'Project Two', plan_id: first.plan_id });
  const b2 = create(a2.db, 'account.analytic.account', { name: 'Region Two', plan_id: second.plan_id });
  const b3 = create(b2.db, 'account.analytic.account', { name: 'Region Three', plan_id: second.plan_id });
  db = b3.db;

  const dist = { [`${first.id},${second.id}`]: 12.5, [`${a2.id},${b2.id}`]: 12.5, [b3.id]: 5 };
  const shares = new Map(allocatedShares(db, dist, 0.10));
  const planATotal = Number(((shares.get(`${first.id},${second.id}`) ?? 0) + (shares.get(`${a2.id},${b2.id}`) ?? 0)).toFixed(2));
  const planBTotal = Number((planATotal + (shares.get(String(b3.id)) ?? 0)).toFixed(2));
  assert.equal(planATotal, 0.03);
  assert.equal(planBTotal, 0.03);

  const move = create(db, 'account.move', {
    move_type: 'entry',
    date: '2026-10-20',
    line_ids: [
      { account_id: expense.id, debit: 0.10, analytic_distribution: dist },
      { account_id: cash.id, credit: 0.10 },
    ],
  });
  const posted = postMove(move.db, move.id);
  const lines = search(posted, 'account.analytic.line').filter((l) => l.move_id === move.id);
  const sumForPlan = (planId) => Number(lines.filter((l) => l.plan_accounts?.[planId]).reduce((s, l) => s + l.amount, 0).toFixed(2));
  assert.equal(sumForPlan(first.plan_id), -0.03);
  assert.equal(sumForPlan(second.plan_id), -0.03);
});

test('matches skips computes on empty terms and reuses merged extraFields per filter pass', async () => {
  const db = seed();
  const partner = search(db, 'res.partner')[0];
  let m2oComputeCalls = 0;
  let extraM2oComputeCalls = 0;
  models['test.search.perf'] = {
    label: 'Search Perf',
    fields: {
      name: { type: 'char', label: 'Name' },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner', lazy: true, compute: () => { m2oComputeCalls += 1; return partner.id; } },
    },
    list: ['name'],
  };
  try {
    const records = [
      { id: 1, name: 'Alpha' },
      { id: 2, name: 'Beta' },
      { id: 3, name: 'Gamma' },
    ];
    let getterCalls = 0;
    const extraFields = {};
    Object.defineProperty(extraFields, 'virtual_partner', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return { type: 'many2one', relation: 'res.partner', label: 'Virtual Partner', compute: () => { extraM2oComputeCalls += 1; return partner.id; } };
      },
    });

    // Empty terms must return true without running computes or merging extraFields.
    assert.deepEqual(records.filter((r) => matches(db, 'test.search.perf', r, [], null, extraFields)), records);
    assert.equal(m2oComputeCalls, 0);
    assert.equal(extraM2oComputeCalls, 0);
    assert.equal(getterCalls, 0);

    // Non-empty search pass builds the merged fields map once across all records.
    const hits = records.filter((r) => matches(db, 'test.search.perf', r, ['Beta'], null, extraFields));
    assert.deepEqual(hits.map((r) => r.id), [2]);
    assert.equal(getterCalls, 1);

    // ActionView render with empty search terms does not invoke non-list many2one computes.
    m2oComputeCalls = 0;
    const ctx = await mountActionView(
      { ...db, records: { ...db.records, 'test.search.perf': records } },
      { key: 'test-search-perf', model: 'test.search.perf', label: 'Search Perf' },
      '#/test-search-perf',
    );
    try {
      assert.equal(m2oComputeCalls, 0);
    } finally {
      await ctx.done();
    }
  } finally {
    delete models['test.search.perf'];
  }
});
