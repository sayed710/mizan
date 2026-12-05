import test from 'node:test';
import assert from 'node:assert/strict';
import './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { postMove } from './models/accounting.js';
import { models } from './models/index.js';
import { diffDb, applyDiff } from './sync.js';

test('journal posting chooses the most matching criteria then sequence within the document company', () => {
  let db = seed();
  const seedDb = db;
  const [first, second] = search(db, 'account.analytic.account');
  const expense = search(db, 'account.account').find((account) => account.code === '600000');
  const cash = search(db, 'account.account').find((account) => account.account_type === 'asset_cash');
  const company = create(db, 'res.company', { name: 'Other analytic company' });
  const priorityCategory = create(company.db, 'res.partner.category', { name: 'Priority' });
  // Models only compete within one plan: the weaker rule allocates to the same plan as the winning one.
  const rival = create(priorityCategory.db, 'account.analytic.account', { name: 'Rival region', plan_id: second.plan_id });
  db = create(rival.db, 'account.analytic.distribution.model', { partner_id: 1, sequence: 1, company_id: 1, analytic_distribution: { [rival.id]: 100 } }).db;
  db = create(db, 'account.analytic.distribution.model', { account_prefix: '600', partner_category_id: priorityCategory.id, sequence: 5, company_id: 1, analytic_distribution: { [second.id]: 100 } }).db;
  db = create(db, 'account.analytic.distribution.model', { partner_id: 1, account_prefix: '600', sequence: 0, company_id: company.id, analytic_distribution: { [first.id]: 100 } }).db;
  db = write(db, 'res.partner', 1, { tag_ids: [priorityCategory.id] });
  assert.doesNotThrow(() => applyDiff(seedDb, diffDb(seedDb, db), { isAdmin: true }));
  const move = create(db, 'account.move', { move_type: 'entry', partner_id: 1, company_id: 1, invoice_date: '2026-10-20', line_ids: [
    { account_id: expense.id, debit: 10 }, { account_id: cash.id, credit: 10 },
  ] });
  const button = models['account.move'].form.buttons.find((entry) => entry.label === 'Confirm');
  db = button.run(move.db, read(move.db, 'account.move', move.id)).db;
  assert.deepEqual(read(db, 'account.move', move.id).line_ids[0].analytic_distribution, { [second.id]: 100 });
  assert.deepEqual(search(db, 'account.analytic.line').filter((line) => line.move_id === move.id).map((line) => [line.plan_accounts[second.plan_id], line.amount]), [[second.id, -10]]);
});

test('posted journal entry allocates each plan with remainder on largest share', () => {
  let db = seed();
  const projectsPlan = search(db, 'account.analytic.plan')[0];
  const a = create(db, 'account.analytic.account', { name: 'Large', plan_id: projectsPlan.id }); db = a.db;
  const b = create(db, 'account.analytic.account', { name: 'Small', plan_id: projectsPlan.id }); db = b.db;
  const plan = create(db, 'account.analytic.plan', { name: 'Departments' }); db = plan.db;
  const c = create(db, 'account.analytic.account', { name: 'Department', plan_id: plan.id }); db = c.db;
  const accounts = search(db, 'account.account');
  const expense = accounts.find((x) => x.code === '600000');
  const cash = accounts.find((x) => x.account_type === 'asset_cash');
  const move = create(db, 'account.move', { move_type: 'entry', invoice_date: '2026-10-20', line_ids: [
    { account_id: expense.id, debit: 0.01, credit: 0, analytic_distribution: { [a.id]: 60, [b.id]: 40, [c.id]: 100 } },
    { account_id: cash.id, debit: 0, credit: 0.01 },
  ] });
  db = postMove(move.db, move.id);
  const lines = search(db, 'account.analytic.line').filter((line) => line.move_id === move.id);
  assert.deepEqual(lines.map((line) => [line.plan_accounts[projectsPlan.id] ?? line.plan_accounts[plan.id], line.amount]), [[a.id, -0.01], [b.id, 0], [c.id, -0.01]]);
});

test('journal entry applies matching distribution rule without replacing manual allocation', () => {
  let db = seed();
  const projectsPlan = search(db, 'account.analytic.plan')[0];
  const a = create(db, 'account.analytic.account', { name: 'Rule', plan_id: projectsPlan.id }); db = a.db;
  const b = create(db, 'account.analytic.account', { name: 'Manual', plan_id: projectsPlan.id }); db = b.db;
  const account = search(db, 'account.account').find((x) => x.code === '600000');
  const cash = search(db, 'account.account').find((x) => x.account_type === 'asset_cash');
  db = create(db, 'account.analytic.distribution.model', { account_prefix: '600', company_id: 1, analytic_distribution: { [a.id]: 100 } }).db;
  const move = create(db, 'account.move', { move_type: 'entry', invoice_date: '2026-10-20', line_ids: [
    { account_id: account.id, debit: 10, credit: 0 },
    { account_id: account.id, debit: 5, credit: 0, analytic_distribution: { [b.id]: 100 } },
    { account_id: cash.id, debit: 0, credit: 15 },
  ] });
  db = postMove(move.db, move.id);
  assert.deepEqual(search(db, 'account.analytic.line').filter((line) => line.move_id === move.id).map((line) => [line.account_id, line.amount]), [[a.id, -10], [b.id, -5]]);
});

test('partner-only distribution applies to expenses but not bank journal items', () => {
  let db = seed();
  const projectsPlan = search(db, 'account.analytic.plan')[0];
  const analytic = create(db, 'account.analytic.account', { name: 'Rule target', plan_id: projectsPlan.id }); db = analytic.db;
  const expense = search(db, 'account.account').find((a) => a.code === '600000');
  const bank = search(db, 'account.account').find((a) => a.code === '101401');
  db = create(db, 'account.analytic.distribution.model', { partner_id: 1, analytic_distribution: { [analytic.id]: 100 } }).db;
  const move = create(db, 'account.move', { move_type: 'entry', partner_id: 1, invoice_date: '2026-10-20', line_ids: [
    { account_id: expense.id, debit: 100 }, { account_id: bank.id, credit: 100 },
  ] });
  db = postMove(move.db, move.id);
  assert.deepEqual(search(db, 'account.analytic.line').filter((line) => line.move_id === move.id).map((line) => [line.account_id, line.amount]), [[analytic.id, -100]]);
  assert.equal(Object.hasOwn(read(db, 'account.move', move.id).line_ids[1], 'analytic_distribution'), false);
});

test('posted invoice assigns fractional-cent remainder to the largest analytic share', () => {
  let db = seed();
  const projectsPlan = search(db, 'account.analytic.plan')[0];
  const small = create(db, 'account.analytic.account', { name: 'Small', plan_id: projectsPlan.id }); db = small.db;
  const large = create(db, 'account.analytic.account', { name: 'Large', plan_id: projectsPlan.id }); db = large.db;
  const invoice = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-10-20', invoice_line_ids: [
    { product_id: 1, qty: 1, price_unit: 0.01, tax: 0, analytic_distribution: { [small.id]: 40, [large.id]: 60 } },
  ] });
  db = postMove(invoice.db, invoice.id);
  assert.deepEqual(search(db, 'account.analytic.line').filter((line) => line.move_id === invoice.id).map((line) => [line.account_id, line.amount]), [[small.id, 0], [large.id, 0.01]]);
});
