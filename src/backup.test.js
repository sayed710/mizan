import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backupSummary, checkBackup } from './backup.js';
import { seed } from './seed.js';
import { scopeAuditRows } from './companyView.js';

const valid = () => JSON.parse(JSON.stringify(seed()));

test('a backup with a wrongly typed field, special model name or malformed settings is refused', () => {
  const move = (extra) => ({ ...valid(), records: { 'account.move': [{ id: 1, ...extra }] } });
  assert.throws(() => checkBackup(move({ invoice_line_ids: {} })), /Invalid account.move #1.*invoice_line_ids/);
  for (const model of ['constructor', 'toString', '__proto__']) assert.throws(() => checkBackup({ ...valid(), records: JSON.parse(`{"${model}":[]}`) }), /Unknown model/);
  assert.throws(() => checkBackup({ ...valid(), settings: { customFields: {} } }), /settings.customFields/);
  assert.throws(() => checkBackup({ ...valid(), settings: { companies: 'x' } }), /settings.companies/);
});

test('a very large model and a saved counter of an emptied model both restore', () => {
  const lines = Array.from({ length: 200_000 }, (_, i) => ({ id: i + 1, name: `L${i}` }));
  const big = checkBackup({ ...valid(), records: { 'crm.lead': lines }, seq: { 'crm.lead': 5, 'hr.employee': 42, nope: 9 } });
  assert.equal(big.seq['crm.lead'], 200_000);
  assert.equal(big.seq['hr.employee'], 42, 'counter kept although no employee is left');
  assert.equal('nope' in big.seq, false);
});

test('the summary counts rewritten records, messages and settings', () => {
  const now = seed();
  const next = checkBackup(JSON.parse(JSON.stringify({ ...now, settings: { ...now.settings, company: 'Other Co' }, messages: [] })));
  next.records['crm.lead'][0] = { ...next.records['crm.lead'][0], name: 'Rewritten' };
  const plan = backupSummary(now, next);
  assert.equal(plan.changed, 1);
  assert.equal(plan.removed + plan.added, 0);
  assert.equal(plan.settingsChanged, true);
  assert.deepEqual(plan.messages, { current: now.messages.length, restored: 0 });
});

const baseBackup = (messages, extra = {}) => ({
  schema_version: 1,
  records: extra.records ?? {},
  seq: extra.seq ?? {},
  messages,
  settings: extra.settings ?? { companies: [{ id: 1, name: 'Co 1' }, { id: 2, name: 'Co 2' }], allowed_company_ids: [1] },
});

test('checkBackup preserves positive safe integer company_id on deleted account.move historical row and scopes it', () => {
  const backup = baseBackup([
    { id: 'm1', model: 'account.move', res_id: 42, body: 'Posted', kind: 'comment', author: 'Admin', date: '2026-01-01', company_id: 2 },
  ]);
  const checked = checkBackup(backup);
  assert.equal(checked.messages.length, 1);
  assert.equal(checked.messages[0].company_id, 2);

  // Company 1 cannot see company 2's deleted account.move message; company 2 can.
  assert.equal(scopeAuditRows({ ...checked, settings: { ...checked.settings, allowed_company_ids: [1] } }, checked.messages).length, 0);
  assert.equal(scopeAuditRows({ ...checked, settings: { ...checked.settings, allowed_company_ids: [2] } }, checked.messages).length, 1);
});

test('checkBackup preserves company_id on stamped source-linked shared partner row and scopes it', () => {
  const backup = baseBackup(
    [
      {
        id: 'm2',
        model: 'res.partner',
        res_id: 7,
        body: 'Partner note',
        kind: 'comment',
        author: 'Admin',
        date: '2026-01-02',
        source_model: 'account.move',
        source_id: 10,
        company_id: 2,
      },
    ],
    { records: { 'res.partner': [{ id: 7, name: 'Shared Partner' }] } },
  );
  const checked = checkBackup(backup);
  assert.equal(checked.messages.length, 1);
  assert.equal(checked.messages[0].company_id, 2);
  assert.equal(checked.messages[0].source_model, 'account.move');
  assert.equal(checked.messages[0].source_id, 10);

  assert.equal(scopeAuditRows({ ...checked, settings: { ...checked.settings, allowed_company_ids: [1] } }, checked.messages).length, 0);
  assert.equal(scopeAuditRows({ ...checked, settings: { ...checked.settings, allowed_company_ids: [2] } }, checked.messages).length, 1);
});

test('checkBackup preserves unknown but valid historical owner without synthesizing it', () => {
  const backup = baseBackup([
    { id: 'm3', model: 'account.move', res_id: 99, body: 'Old', kind: 'comment', author: 'Admin', date: '2026-01-03', company_id: 999 },
  ]);
  const checked = checkBackup(backup);
  assert.equal(checked.messages.length, 1);
  assert.equal(checked.messages[0].company_id, 999);
  assert.equal(checked.settings.companies.some((c) => c.id === 999), false);
});

test('checkBackup leaves absent or null legacy company_id unspecified', () => {
  const backup = baseBackup([
    { id: 'm4', model: 'account.move', res_id: 1, body: 'Absent', kind: 'comment', author: 'Admin', date: '2026-01-04' },
    { id: 'm5', model: 'account.move', res_id: 2, body: 'Null', kind: 'comment', author: 'Admin', date: '2026-01-04', company_id: null },
  ]);
  const checked = checkBackup(backup);
  assert.equal(checked.messages.length, 2);
  assert.equal('company_id' in checked.messages[0], false);
  assert.equal('company_id' in checked.messages[1], false);
});

test('checkBackup rejects present non-null invalid company_id metadata', () => {
  for (const bad of [0, -1, 1.5, '1', true, {}, [], Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const backup = baseBackup([
      { id: 'm6', model: 'account.move', res_id: 1, body: 'Bad', kind: 'comment', author: 'Admin', date: '2026-01-05', company_id: bad },
    ]);
    assert.throws(() => checkBackup(backup), /Invalid message company_id in the backup/);
  }
});
