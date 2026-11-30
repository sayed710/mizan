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
