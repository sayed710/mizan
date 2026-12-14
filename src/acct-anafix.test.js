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
