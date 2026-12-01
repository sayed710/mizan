import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apps, findLeaf } from './models/index.js';

test('inventory Reporting > Valuation resolves by its own key while keeping physical valuation and accounting valuation intact', () => {
  const inventoryApp = apps.find((a) => a.id === 'inventory');
  assert.ok(inventoryApp, 'inventory app should exist');

  const reportMenuLeaf = inventoryApp.menus
    .find((m) => m.label === 'Reporting')
    ?.children.find((m) => m.label === 'Valuation');
  const reportLeaf = findLeaf(inventoryApp, 'valuation-report');
  assert.equal(reportMenuLeaf, reportLeaf);
  assert.equal(reportLeaf?.key, 'valuation-report');
  assert.equal(reportLeaf?.type, 'report');
  assert.equal(reportLeaf?.report, 'valuation');

  const physicalLeaf = findLeaf(inventoryApp, 'valuation');
  assert.equal(physicalLeaf?.key, 'valuation');
  assert.equal(physicalLeaf?.model, 'stock.valuation.layer');

  const accountingApp = apps.find((a) => a.id === 'accounting');
  assert.ok(accountingApp, 'accounting app should exist');

  const accountingLeaf = findLeaf(accountingApp, 'inventory-valuation');
  assert.equal(accountingLeaf?.key, 'inventory-valuation');
  assert.equal(accountingLeaf?.type, 'report');
  assert.equal(accountingLeaf?.report, 'valuation');
});
