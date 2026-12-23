// The unreconciliation-reversal flag on journal entries is set only by the app's own scheduled reversal:
// no API caller, form edit or synced diff may set or clear it, since it makes posting skip matching.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { accountId, postEntry, reconciledJournalItems } from '../src/models/ledger.js';
import { postMove } from '../src/models/accounting.js';
import { models } from '../src/models/index.js';
import { today } from '../src/models/common.js';
import { reverseEntry } from '../src/models/pay.js';
import { handleApi } from './api.js';

const accountingUser = { name: 'Accountant', login: 'acct', isAdmin: false, apps: ['accounting'] };
const api = (db, method, path, body) => handleApi({ db, method, path, body, query: new URLSearchParams(), user: accountingUser, allowed: null });
const button = (label) => models['account.move'].form.buttons.find((b) => b.label === label);

function setup() {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Unreconcile Customer' });
  db = partner.db;
  const ar = read(db, 'res.company', 1)?.account_default_receivable_id ?? accountId(db, '121000', 1);
  const rev = accountId(db, '400000', 1);
  const misc = search(db, 'account.journal').find((j) => j.type === 'general');
  const made = postEntry(db, { journal: misc.code, journal_id: misc.id, company: 1, date: '2026-04-01', ref: 'RR', lines: [
    { account_id: ar, partner_id: partner.id, debit: 100 }, { account_id: rev, credit: 100 },
  ] });
  return { db: made.db, src: made.id, ar };
}

const arLine = (db, moveId, ar) => reconciledJournalItems(db, read(db, 'account.move', moveId)).find((l) => l.account_id === ar);

test('an API caller cannot set the unreconciliation flag on a new or draft reversal', () => {
  const { db, src, ar } = setup();
  const draft = reverseEntry(db, read(db, 'account.move', src), { date: today(), scheduled: true });
  assert.equal(read(draft.db, 'account.move', draft.id).reconciliation_reversal, undefined);

  const patched = api(draft.db, 'PATCH', `/api/v1/account.move/${draft.id}`, { reconciliation_reversal: true });
  assert.equal(patched.status, 400);
  assert.match(patched.body.error, /Unreconciliation reversal is set automatically/);

  const created = api(db, 'POST', '/api/v1/account.move', {
    move_type: 'entry', state: 'draft', journal_id: read(db, 'account.move', src).journal_id, date: today(),
    reversed_entry_id: src, reconciliation_reversal: true, line_ids: [],
  });
  assert.equal(created.status, 400);
  assert.match(created.body.error, /Unreconciliation reversal is set automatically/);

  // The untouched draft still posts and is matched with its source.
  const posted = postMove(draft.db, draft.id);
  assert.equal(arLine(posted, draft.id, ar).reconciled, true);
  assert.equal(arLine(posted, src, ar).reconciled, true);
});

test('a synced diff cannot set the flag on a new reversal or clear it on a scheduled one', () => {
  const { db, src } = setup();
  const forged = reverseEntry(db, read(db, 'account.move', src), { date: today(), scheduled: true });
  const flagged = { ...forged.db, records: { ...forged.db.records, 'account.move': forged.db.records['account.move'].map((m) => (m.id === forged.id ? { ...m, reconciliation_reversal: true } : m)) } };
  assert.throws(() => applyDiff(db, diffDb(db, flagged), { author: 'acct', isAdmin: false, allowed: null }), /Unreconciliation reversal is set automatically/);

  const real = reverseEntry(db, read(db, 'account.move', src), { date: today(), scheduled: true, reconciliation_reversal: true });
  const cleared = { ...real.db, records: { ...real.db.records, 'account.move': real.db.records['account.move'].map((m) => (m.id === real.id ? { ...m, reconciliation_reversal: false } : m)) } };
  assert.throws(() => applyDiff(real.db, diffDb(real.db, cleared), { author: 'acct', isAdmin: false, allowed: null }), /Unreconciliation reversal is set automatically/);
  assert.throws(() => write(real.db, 'account.move', real.id, { reconciliation_reversal: false }), /Unreconciliation reversal is set automatically/);
  const unset = api(real.db, 'PATCH', `/api/v1/account.move/${real.id}`, { reconciliation_reversal: false });
  assert.equal(unset.status, 400);
});

test('the Reverse Entry wizard ignores a submitted unreconciliation flag', () => {
  const { db, src, ar } = setup();
  const out = button('Reverse Entry').run(db, read(db, 'account.move', src), { date: today(), mode: 'reverse', scheduled: true, reconciliation_reversal: true });
  assert.equal(read(out.db, 'account.move', out.id).reconciliation_reversal, undefined);
  const posted = postMove(out.db, out.id);
  assert.equal(arLine(posted, out.id, ar).reconciled, true);
});

test('a scheduled unreconciliation reversal is kept on posting and does not match its source', () => {
  const { db, src, ar } = setup();
  const scheduled = reverseEntry(db, read(db, 'account.move', src), { date: today(), scheduled: true, reconciliation_reversal: true });
  assert.equal(read(scheduled.db, 'account.move', scheduled.id).reconciliation_reversal, true);
  const posted = postMove(scheduled.db, scheduled.id);
  assert.equal(read(posted, 'account.move', scheduled.id).state, 'posted');
  assert.equal(read(posted, 'account.move', scheduled.id).reconciliation_reversal, true);
  assert.equal(arLine(posted, scheduled.id, ar).reconciled, false);
  assert.equal(arLine(posted, src, ar).reconciled, false);
  // Posting an existing flagged draft through a synced diff keeps the flag and is accepted.
  const synced = applyDiff(scheduled.db, diffDb(scheduled.db, posted), { author: 'acct', isAdmin: false, allowed: null });
  assert.equal(read(synced, 'account.move', scheduled.id).state, 'posted');
  assert.equal(arLine(synced, scheduled.id, ar).reconciled, false);
});
