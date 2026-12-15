import test from 'node:test';
import assert from 'node:assert/strict';
import { activeFilterGroups } from './orm.js';
import { models } from './models/index.js';

test('active filters make one facet per group, so the search bar reads as the filters combine', () => {
  const report = models['purchase.report'];
  assert.deepEqual(activeFilterGroups(report.filters, report.defaultFilters), [['orders'], ['order_date_last_year']]);
  assert.deepEqual(activeFilterGroups(report.filters, ['order_date_last_year', 'orders', 'quotes']), [['quotes', 'orders'], ['order_date_last_year']]);
  assert.deepEqual(activeFilterGroups(report.filters, []), []);
  assert.deepEqual(activeFilterGroups(report.filters, ['gone', 'orders']), [['orders'], ['gone']], 'an id no group declares keeps its own facet');
});
