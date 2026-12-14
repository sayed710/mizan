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
