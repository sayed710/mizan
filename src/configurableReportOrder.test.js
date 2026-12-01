import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { configurableReportExportRows, displayPeriodArray } = await import('./views/ConfigurableReport.jsx');

test('displayPeriodArray reverses immutably when requested', () => {
  const canonical = ['Jan 2026', 'Feb 2026', 'Mar 2026'];
  const desc = displayPeriodArray(canonical, true);
  assert.deepEqual(desc, ['Mar 2026', 'Feb 2026', 'Jan 2026']);
  assert.deepEqual(canonical, ['Jan 2026', 'Feb 2026', 'Mar 2026']);
  assert.deepEqual(displayPeriodArray(canonical, false), canonical);
});

test('configurableReportExportRows reverses period headers and values in descending order while keeping variance invariant', () => {
  const baseData = {
    headers: ['Q1 2026', 'Q2 2026', 'Q3 2026'],
    showVariance: true,
    showGrowth: true,
    growthDisplay: 'percent',
    rows: [
      {
        id: 1,
        code: 'REV',
        name: 'Revenue',
        depth: 0,
        foldable: true,
        values: [100, 150, 200],
        variance: { amount: 50, pct: 33.33 },
        accountRows: [
          {
            account: { id: 10, code: '4000', name: 'Sales' },
            values: [100, 150, 200],
            variance: { amount: 50, pct: 33.33 },
          },
        ],
      },
    ],
  };

  const openCodes = new Set(['REV']);
  const ascRows = configurableReportExportRows({ ...baseData, reversePeriods: false }, openCodes);
  const descRows = configurableReportExportRows({ ...baseData, reversePeriods: true }, openCodes);

  assert.deepEqual(ascRows[0], ['Report Lines', 'Q1 2026', 'Q2 2026', 'Q3 2026', 'Variance', '%']);
  assert.deepEqual(ascRows[1], ['Revenue', 100, 150, 200, 50, '33.33%']);
  assert.deepEqual(ascRows[2], ['  4000 Sales', 100, 150, 200, 50, '33.33%']);

  assert.deepEqual(descRows[0], ['Report Lines', 'Q3 2026', 'Q2 2026', 'Q1 2026', 'Variance', '%']);
  assert.deepEqual(descRows[1], ['Revenue', 200, 150, 100, 50, '33.33%']);
  assert.deepEqual(descRows[2], ['  4000 Sales', 200, 150, 100, 50, '33.33%']);

  // Canonical arrays remain untouched
  assert.deepEqual(baseData.headers, ['Q1 2026', 'Q2 2026', 'Q3 2026']);
  assert.deepEqual(baseData.rows[0].values, [100, 150, 200]);
});
