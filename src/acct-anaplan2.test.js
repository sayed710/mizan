import './models/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { create, search, groupRecords, updateSettings, write, unlink } from './orm.js';
import { seed } from './seed.js';
import { postMove } from './models/accounting.js';
import { analyticBalance, analyticPlanFilters, budgetReport, activeRootPlans } from './models/analyticplus.js';
import { analyticActuals } from './models/finance.js';
import { analyticPlanField, normalizeDistribution } from './analytic_distribution.js';
import { migrate } from './migrations.js';
import { diffDb, applyDiff } from './sync.js';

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
