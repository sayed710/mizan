// accounting.js registers the posting and hash-chain hooks on deferred.js, and the two sit in an import cycle
// (deferred.js -> analyticplus.js -> company.js -> accounting.js -> deferred.js), so the hooks must survive whichever
// of them evaluates first. Each test file runs in its own process, so the module a file imports first decides the
// order. purchaseaccounting.js is imported first on purpose: when analyticplus.js imported purchase-accrual.js (which
// imports accounting.js), this entry (and seed.js) evaluated accounting.js before deferred.js and the hooks were lost.
import './models/purchaseaccounting.js';
import { computeBoard, postDueEntries } from './models/deferred.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { create, read, write } from './orm.js';
import { accountId, journalId } from './models/ledger.js';
import { resetMove } from './models/accounting.js';
import { shiftMonth, today } from './models/common.js';

function dueSchedule() {
  const base = seed();
  const schedule = create(base, 'account.deferral', { name: 'Load order', amount: 100, start_date: shiftMonth(today(), -3), months: 1, recognition_account_id: accountId(base, '400000') });
  return { db: computeBoard(schedule.db, read(schedule.db, 'account.deferral', schedule.id)), id: schedule.id };
}

test('deferred.js hooks survive the import order: seals due entries in a hash-restricted journal (secure hook registered)', () => {
  let { db, id } = dueSchedule();
  db = write(db, 'account.journal', journalId(db, 'MISC'), { restrict_mode_hash_table: true });
  db = postDueEntries(db, read(db, 'account.deferral', id));
  const line = read(db, 'account.deferral', id).board[0];
  assert.equal(line.posted, true);
  assert.ok(read(db, 'account.move', line.move_id).inalterable_hash, 'the due recognition entry is sealed');
});

test('deferred.js hooks survive the import order: posts a due draft recognition entry (posting hook registered)', () => {
  let { db, id } = dueSchedule();
  db = postDueEntries(db, read(db, 'account.deferral', id));
  const moveId = read(db, 'account.deferral', id).board[0].move_id;
  db = resetMove(db, moveId).db ?? db;
  assert.equal(read(db, 'account.move', moveId).state, 'draft');
  db = postDueEntries(db, read(db, 'account.deferral', id));
  assert.equal(read(db, 'account.move', moveId).state, 'posted');
  assert.equal(read(db, 'account.deferral', id).board[0].posted, true);
});
