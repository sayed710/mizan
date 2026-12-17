import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read } from './orm.js';
import { seed } from './seed.js';
import { receive, deliver, revalue, valuationReport } from './models/valuation.js';
import { unitCostHistory } from './models/unit-cost-history.js';

const date = '2026-10-01';
const setup = (method = 'average', valuation = 'real_time') => create(seed(), 'product', {
  name: 'History Widget', type: 'goods', cost: 10, qty_available: 0, cost_method: method, valuation,
});

test('unitCostHistory returns rows oldest first with running totals matching stock value and quantity', () => {
  const { db: base, id } = setup('average');
  let db = receive(base, id, 10, 10, { date: '2026-10-01', reference: 'WH/IN/0001' });
  db = receive(db, id, 10, 20, { date: '2026-10-02', reference: 'WH/IN/0002' });
  db = deliver(db, id, 5, { date: '2026-10-03', reference: 'WH/OUT/0001' }).db;
  db = revalue(db, id, 18, { date: '2026-10-04', description: 'Cost update from 15 to 18' });

  const rows = unitCostHistory(db, id, { companyId: 1 });
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.reference), ['WH/IN/0001', 'WH/IN/0002', 'WH/OUT/0001', 'Cost update from 15 to 18']);
  assert.deepEqual(rows.map((r) => [r.addedQty, r.addedValue, r.totalQty, r.totalValue, r.unitCost]), [
    [10, 100, 10, 100, 10],
    [10, 200, 20, 300, 15],
    [-5, -75, 15, 225, 15],
    [0, 45, 15, 270, 18],
  ]);

  const val = valuationReport(db, { at: '2026-12-31' })[id];
  const last = rows.at(-1);
  assert.equal(last.totalQty, val.qty);
  assert.equal(last.totalValue, val.value);
});
