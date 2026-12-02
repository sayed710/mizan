import test from 'node:test';
import assert from 'node:assert/strict';
import { apps, leavesOf } from './models/index.js';
import { applyFilters } from './orm.js';

test('stock.valuation.layer remaining filter keeps only positive remaining_qty', () => {
  const invApp = apps.find((a) => a.id === 'inventory');
  assert.ok(invApp, 'inventory app should exist');
  const leaf = leavesOf(invApp).find((l) => l.model === 'stock.valuation.layer');
  assert.ok(leaf, 'stock.valuation.layer leaf should exist');

  const rows = [
    { id: 1, remaining_qty: 5 },
    { id: 2, remaining_qty: 0 },
    { id: 3 },
    { id: 4, remaining_qty: 1e-16 },
    { id: 5, remaining_qty: 0.0001 },
  ];

  const filtered = applyFilters(leaf.model, rows, ['remaining'], null, leaf.filters);
  assert.deepEqual(
    filtered.map((r) => r.id),
    [1, 5]
  );

  const unfiltered = applyFilters(leaf.model, rows, [], null, leaf.filters);
  assert.deepEqual(
    unfiltered.map((r) => r.id),
    [1, 2, 3, 4, 5]
  );
});
