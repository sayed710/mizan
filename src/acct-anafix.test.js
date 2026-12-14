// Picking a product on an invoice line keeps the analytic distribution the user set, unless a distribution model applies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { models } from './models/index.js';
import { create } from './orm.js';
import { seed } from './seed.js';

const lineOnchange = models['account.move'].fields.invoice_line_ids.onchange;
const bill = { move_type: 'in_invoice', partner_id: 2, company_id: 1 };

test('a product without a distribution model keeps the distribution already on the line', () => {
  const db = seed();
  const changed = lineOnchange({ qty: 1, price_unit: 0, analytic_distribution: { 1: 60, 2: 100 }, product_id: 5 }, 'product_id', db, bill);
  assert.deepEqual(changed.analytic_distribution, { 1: 60, 2: 100 });
});

test('a matching distribution model replaces the line distribution', () => {
  const made = create(seed(), 'account.analytic.distribution.model', { product_id: 5, company_id: 1, analytic_distribution: { 2: 100 } });
  const changed = lineOnchange({ qty: 1, price_unit: 0, analytic_distribution: { 1: 60 }, product_id: 5 }, 'product_id', made.db, bill);
  assert.deepEqual(changed.analytic_distribution, { 2: 100 });
});

test('a line with no distribution and no model stays without one', () => {
  const changed = lineOnchange({ qty: 1, price_unit: 0, product_id: 5 }, 'product_id', seed(), bill);
  assert.deepEqual(changed.analytic_distribution ?? {}, {});
});

test('the kept distribution drops plans the new product makes unavailable, so the bill still posts', async () => {
  const { read, search, write } = await import('./orm.js');
  let db = seed();
  const [first, second] = search(db, 'account.analytic.account');
  assert.notEqual(first.plan_id, second.plan_id);
  // The second account's plan is unavailable on bills.
  const plan = read(db, 'account.analytic.plan', second.plan_id);
  db = write(db, 'account.analytic.plan', plan.id, { applicability_ids: [{ business_domain: 'bill', applicability: 'unavailable' }] });
  const changed = lineOnchange({ qty: 1, price_unit: 0, analytic_distribution: { [first.id]: 60, [second.id]: 100, [`${first.id},${second.id}`]: 40 }, product_id: 5 }, 'product_id', db, bill);
  assert.deepEqual(changed.analytic_distribution, { [first.id]: 100 });
});

test('choosing a deferred product before its dates keeps the allocation instead of failing the edit', async () => {
  const { search, write } = await import('./orm.js');
  let db = seed();
  const deferredExpense = create(db, 'account.account', { code: '132900', name: 'Test Deferred Expense', account_type: 'asset_current', company_id: 1 });
  db = write(deferredExpense.db, 'res.company', 1, { deferred_expense_account_id: deferredExpense.id });
  const productAccount = create(db, 'account.account', { code: '699911', name: 'Deferred Expense Product Account', account_type: 'expense', company_id: 1, is_deferred: true });
  const product = create(productAccount.db, 'product', { name: 'Deferred Service', type: 'service', list_price: 100, cost: 100, property_account_expense_id: productAccount.id });
  db = product.db;
  const [first, second] = search(db, 'account.analytic.account');
  // The second plan is unavailable on accounts starting 6999; the product's original account is known before its dates are.
  db = write(db, 'account.analytic.plan', second.plan_id, { applicability_ids: [{ business_domain: 'bill', account_prefix: '6999', applicability: 'unavailable' }] });
  const changed = lineOnchange({ qty: 1, price_unit: 0, analytic_distribution: { [first.id]: 100, [second.id]: 100 }, product_id: product.id }, 'product_id', db, bill);
  assert.deepEqual(changed.analytic_distribution, { [first.id]: 100 }, 'the resolved original account still drops the plan its prefix makes unavailable');
  const kept = lineOnchange({ qty: 1, price_unit: 0, analytic_distribution: { [first.id]: 100 }, product_id: product.id }, 'product_id', db, bill);
  assert.deepEqual(kept.analytic_distribution, { [first.id]: 100 });
});

test('clearing a bill line account keeps a share that a shorter account prefix still allows', async () => {
  const { read, search, write } = await import('./orm.js');
  let db = seed();
  const [first, second] = search(db, 'account.analytic.account');
  // Bills cannot use the plan, except on accounts under 6, and again not under 61.
  db = write(db, 'account.analytic.plan', second.plan_id, { applicability_ids: [
    { business_domain: 'bill', applicability: 'unavailable' },
    { business_domain: 'bill', account_prefix: '6', applicability: 'optional' },
    { business_domain: 'bill', account_prefix: '61', applicability: 'unavailable' },
  ] });
  // A company without a purchase journal yet has no fallback account for the line.
  const company = create(db, 'res.company', { name: 'Anafix No Journal' });
  db = company.db;
  assert.equal(search(db, 'account.journal').some((j) => j.company_id === company.id), false);
  const bill = { move_type: 'in_invoice', partner_id: 2, company_id: company.id };
  const cleared = lineOnchange({ qty: 1, price_unit: 10, account_id: null, analytic_distribution: { [first.id]: 100, [second.id]: 100 } }, 'account_id', db, bill);
  assert.deepEqual(cleared.analytic_distribution, { [first.id]: 100, [second.id]: 100 });
  // With every prefix outcome unavailable, the share still goes.
  db = write(db, 'account.analytic.plan', second.plan_id, { applicability_ids: [
    { business_domain: 'bill', applicability: 'unavailable' },
    { business_domain: 'bill', account_prefix: '61', applicability: 'unavailable' },
  ] });
  const dropped = lineOnchange({ qty: 1, price_unit: 10, account_id: null, analytic_distribution: { [first.id]: 100, [second.id]: 100 } }, 'account_id', db, bill);
  assert.deepEqual(dropped.analytic_distribution, { [first.id]: 100 });
  assert.ok(read(db, 'account.analytic.plan', second.plan_id));
});
