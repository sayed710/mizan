import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { search, write } from './orm.js';
import { collectAuditTrailRows } from './models/auditTrail.js';
import { applyDiff, diffDb } from './sync.js';

const syncWrite = (before, after) =>
  applyDiff(before, diffDb(before, after), { isAdmin: true, author: 'Reviewer' });

const matchingRows = (db, model, resId, fieldKey) =>
  collectAuditTrailRows(db, db).filter(
    (r) => r.model === model && r.res_id === resId && r.fieldKey === fieldKey
  );

test('account.account note tracks old/new, preserves author/metadata, and skips unchanged writes', () => {
  let db = seed();
  const account = search(db, 'account.account')[0];
  assert.ok(account, 'seeded account.account exists');

  const initialCount = matchingRows(db, 'account.account', account.id, 'note').length;

  // Unchanged write should not add an audit entry
  const unchanged = write(db, 'account.account', account.id, { name: account.name });
  db = syncWrite(db, unchanged);
  assert.equal(matchingRows(db, 'account.account', account.id, 'note').length, initialCount);

  // Changed write 1: '' -> 'First audit note'
  const changed1 = write(db, 'account.account', account.id, { note: 'First audit note' });
  const localRows = matchingRows(changed1, 'account.account', account.id, 'note');
  assert.equal(localRows.length, initialCount + 1);
  assert.equal(localRows[0].oldValue, account.note || '—');
  assert.equal(localRows[0].newValue, 'First audit note');

  db = syncWrite(db, changed1);
  let rows = matchingRows(db, 'account.account', account.id, 'note');
  assert.equal(rows.length, initialCount + 1);
  assert.equal(rows[0].oldValue, account.note || '—');
  assert.equal(rows[0].newValue, 'First audit note');
  assert.equal(rows[0].author, 'Reviewer');
  assert.ok(rows[0].date);

  // Unchanged write with same value should not add an audit entry
  const unchanged2 = write(db, 'account.account', account.id, { note: 'First audit note' });
  db = syncWrite(db, unchanged2);
  assert.equal(matchingRows(db, 'account.account', account.id, 'note').length, initialCount + 1);

  // Changed write 2: 'First audit note' -> 'Updated audit note'
  const changed2 = write(db, 'account.account', account.id, { note: 'Updated audit note' });
  db = syncWrite(db, changed2);
  rows = matchingRows(db, 'account.account', account.id, 'note');
  assert.equal(rows.length, initialCount + 2);
  const updatedRow = rows.find((r) => r.newValue === 'Updated audit note');
  assert.ok(updatedRow, 'expected audit row for Updated audit note');
  assert.equal(updatedRow.oldValue, 'First audit note');
  assert.equal(updatedRow.newValue, 'Updated audit note');
  assert.equal(updatedRow.author, 'Reviewer');
});

test('account.tax include_base_amount and is_base_affected track old/new, preserve author/metadata, and skip unchanged writes', () => {
  let db = seed();
  const tax = search(db, 'account.tax')[0];
  assert.ok(tax, 'seeded account.tax exists');

  const origInclude = Boolean(tax.include_base_amount);
  const origAffected = Boolean(tax.is_base_affected);

  const initInclude = matchingRows(db, 'account.tax', tax.id, 'include_base_amount').length;
  const initAffected = matchingRows(db, 'account.tax', tax.id, 'is_base_affected').length;

  // Unchanged write should not add audit entries
  const unchanged = write(db, 'account.tax', tax.id, {
    include_base_amount: origInclude,
    is_base_affected: origAffected,
  });
  db = syncWrite(db, unchanged);
  assert.equal(matchingRows(db, 'account.tax', tax.id, 'include_base_amount').length, initInclude);
  assert.equal(matchingRows(db, 'account.tax', tax.id, 'is_base_affected').length, initAffected);

  // Toggle both booleans
  const changed = write(db, 'account.tax', tax.id, {
    include_base_amount: !origInclude,
    is_base_affected: !origAffected,
  });
  db = syncWrite(db, changed);

  const includeRows = matchingRows(db, 'account.tax', tax.id, 'include_base_amount');
  assert.equal(includeRows.length, initInclude + 1);
  assert.equal(includeRows[0].oldValue, String(origInclude));
  assert.equal(includeRows[0].newValue, String(!origInclude));
  assert.equal(includeRows[0].author, 'Reviewer');
  assert.ok(includeRows[0].date);

  const affectedRows = matchingRows(db, 'account.tax', tax.id, 'is_base_affected');
  assert.equal(affectedRows.length, initAffected + 1);
  assert.equal(affectedRows[0].oldValue, String(origAffected));
  assert.equal(affectedRows[0].newValue, String(!origAffected));
  assert.equal(affectedRows[0].author, 'Reviewer');
  assert.ok(affectedRows[0].date);

  // Unchanged write after toggle should not add audit entries
  const unchanged2 = write(db, 'account.tax', tax.id, {
    include_base_amount: !origInclude,
    is_base_affected: !origAffected,
  });
  db = syncWrite(db, unchanged2);
  assert.equal(matchingRows(db, 'account.tax', tax.id, 'include_base_amount').length, initInclude + 1);
  assert.equal(matchingRows(db, 'account.tax', tax.id, 'is_base_affected').length, initAffected + 1);
});
