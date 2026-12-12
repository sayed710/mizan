import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { create, read, write } from './orm.js';
import { accountId } from './models/ledger.js';
import { confirmAsset, postDepreciation } from './models/assets.js';
import { computeBoard, postDueEntries } from './models/deferred.js';
import { payMove, postMove } from './models/accounting.js';
import { createLockException } from './models/lockexception.js';
import { setActor } from './models/actor.js';
import { runScheduledJobs } from './models/scheduler.js';
import { addDays, shiftMonth, today } from './models/common.js';
import { applyDiff, diffDb } from './sync.js';

function withException(db, date) {
  db = write(db, 'hr.employee', 1, { user_login: 'accountant' });
  db = write(db, 'res.company', 1, { lock_date: addDays(date, 1) });
  return createLockException(db, { company_id: 1, user_id: 1, lock_field: 'global', lock_date: addDays(date, -1), end_datetime: new Date(Date.now() + 86400000).toISOString() });
}
const ctx = { login: 'accountant', isAdmin: false };

function verifySync(db, posted) {
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, posted), ctx));
  assert.throws(() => applyDiff(db, diffDb(db, posted), { login: 'other', isAdmin: false, internal: true }), /locked/i);
}

test('manual asset depreciation keeps the personal lock exception', () => {
  const base = seed();
  const asset = create(base, 'account.asset', { name: 'Exception Asset', acquisition_date: shiftMonth(today(), -3), original_value: 1200, salvage_value: 0, method: 'linear', method_number: 1, method_period: '1', account_asset_id: accountId(base, '151000'), account_depreciation_id: accountId(base, '152000'), account_depreciation_expense_id: accountId(base, '680000') });
  let db = confirmAsset(asset.db, read(asset.db, 'account.asset', asset.id));
  const date = read(db, 'account.asset', asset.id).depreciation_ids[0].date;
  db = withException(db, date); setActor(ctx);
  try {
    const posted = postDepreciation(db, read(db, 'account.asset', asset.id), date);
    assert.equal(read(posted, 'account.asset', asset.id).depreciation_ids[0].posted, true);
    verifySync(db, posted);
    const scheduled = runScheduledJobs(db, date);
    assert.equal(read(scheduled, 'account.asset', asset.id).depreciation_ids[0].posted, false);
    assert.equal(read(applyDiff(db, diffDb(db, scheduled), { author: 'Scheduler', isAdmin: true }), 'account.asset', asset.id).depreciation_ids[0].posted, false);
  } finally { setActor(null); }
});

test('manual deferral recognition keeps the personal lock exception', () => {
  const base = seed();
  const schedule = create(base, 'account.deferral', { name: 'Exception Deferral', amount: 100, start_date: shiftMonth(today(), -3), months: 1, recognition_account_id: accountId(base, '400000') });
  let db = computeBoard(schedule.db, read(schedule.db, 'account.deferral', schedule.id));
  const date = read(db, 'account.deferral', schedule.id).board[0].date;
  db = withException(db, date); setActor(ctx);
  try {
    const posted = postDueEntries(db, read(db, 'account.deferral', schedule.id), date);
    assert.equal(read(posted, 'account.deferral', schedule.id).board[0].posted, true);
    verifySync(db, posted);
  } finally { setActor(null); }
});

test('manual invoice payment keeps the personal lock exception', () => {
  const base = seed(); const date = shiftMonth(today(), -3);
  const invoice = create(base, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: date, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  let db = postMove(invoice.db, invoice.id);
  db = withException(db, date); setActor(ctx);
  try {
    const posted = payMove(db, invoice.id, 50, date);
    assert.ok(read(posted, 'account.move', invoice.id).payments.length);
    verifySync(db, posted);
  } finally { setActor(null); }
});
