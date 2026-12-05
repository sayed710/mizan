import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyDiff, dbSize, diffDb, isEmptyDiff } from './sync.js';
import { create, messagesOf, read, unlink, write } from './orm.js';
import { scopeAuditRows } from './companyView.js';
import { seed } from './seed.js';

test('diff of identical snapshots is empty', () => {
  const db = seed();
  assert.ok(isEmptyDiff(diffDb(db, db)));
});

test('concurrent edits to different records both survive', () => {
  const base = seed();
  const alice = write(base, 'crm.lead', 1, { stage_id: 4 });
  const bob = write(base, 'crm.lead', 2, { priority: 3 });
  let server = applyDiff(base, diffDb(base, alice));
  server = applyDiff(server, diffDb(base, bob));
  assert.equal(read(server, 'crm.lead', 1).stage_id, 4);
  assert.equal(read(server, 'crm.lead', 2).priority, 3);
  assert.equal(server.messages.length, base.messages.length + 1);
});

test('creates, deletes and sequences are applied', () => {
  const base = seed();
  const { db: created, id } = create(base, 'helpdesk.ticket', { name: 'Printer jam' });
  const next = unlink(created, 'crm.lead', [3]);
  const server = applyDiff(base, diffDb(base, next));
  assert.equal(read(server, 'helpdesk.ticket', id).name, 'Printer jam');
  assert.equal(read(server, 'crm.lead', 3), undefined);
  assert.equal(server.seq['helpdesk.ticket'], id);
});

test('untrusted input is validated and stripped', () => {
  const base = seed();
  assert.throws(() => applyDiff(base, { upserts: { 'evil.model': [{ id: 1 }] } }), /Unknown model/);
  assert.throws(() => applyDiff(base, { upserts: { 'crm.lead': [{ id: 99, name: '' }] } }), /required/);
  const server = applyDiff(base, { upserts: { 'crm.lead': [{ id: 99, name: 'X', __proto__: { admin: true }, isAdmin: true }] } });
  const rec = read(server, 'crm.lead', 99);
  assert.equal(rec.isAdmin, undefined);
  assert.equal(Object.getPrototypeOf(rec), Object.prototype);
});

test('the hard lock date can only move forward through sync', () => {
  const base = write(seed(), 'res.company', 1, { hard_lock_date: '2026-03-31' });
  const comp = read(base, 'res.company', 1);
  assert.throws(() => applyDiff(base, { upserts: { 'res.company': [{ ...comp, hard_lock_date: '2026-01-31' }] } }, { isAdmin: true }), /hard lock date cannot be moved back/i);
  const forward = applyDiff(base, { upserts: { 'res.company': [{ ...comp, hard_lock_date: '2026-06-30', sale_lock_date: '2026-05-31' }] } }, { isAdmin: true });
  assert.equal(read(forward, 'res.company', 1).hard_lock_date, '2026-06-30');
  assert.equal(read(forward, 'res.company', 1).sale_lock_date, '2026-05-31');
});

test('account.account audit ownership on local/server create, delete, shared, and company view', () => {
  const base = create(seed(), 'res.company', { name: 'Company 2' }).db;
  // Locally owned account (company_id: 2)
  const { db: withOwned, id: ownedId } = create(base, 'account.account', { code: '9920', name: 'Local Co2', account_type: 'asset_cash', company_id: 2 });
  assert.equal(messagesOf(withOwned, 'account.account', ownedId)[0].company_id, 2);

  // Genuinely shared account (no company_id)
  const { db: withShared, id: sharedId } = create(withOwned, 'account.account', { code: '9990', name: 'Shared CoA', account_type: 'asset_cash', company_id: null });
  assert.equal(messagesOf(withShared, 'account.account', sharedId)[0].company_id, undefined);

  // Sync both to server, then simulate a legacy unstamped row on both local and server
  let server = applyDiff(base, diffDb(base, withShared));
  assert.equal(messagesOf(server, 'account.account', ownedId)[0].company_id, 2);
  assert.equal(messagesOf(server, 'account.account', sharedId)[0].company_id, undefined);
  const legacyUnstamped = { id: 'hist-unstamped', model: 'account.account', res_id: ownedId, body: 'Old edit', kind: 'tracking', author: 'Admin', date: '2026-01-01T00:00:00.000Z' };
  const stampedCo1 = { id: 'hist-co1', model: 'account.account', res_id: ownedId, body: 'Earlier Co1 edit', kind: 'tracking', author: 'Admin', date: '2026-01-01T00:00:00.000Z', company_id: 1 };
  const localWithLegacy = { ...withShared, messages: [...withShared.messages, legacyUnstamped, stampedCo1] };
  server = { ...server, messages: [...server.messages, legacyUnstamped, stampedCo1] };

  // Local unlink stamps legacy unstamped history and deletion message for owned account, preserves original stamped owner, leaves shared unowned
  const localDeleted = unlink(localWithLegacy, 'account.account', [ownedId, sharedId]);
  const localOwnedMsgs = messagesOf(localDeleted, 'account.account', ownedId);
  assert.equal(localOwnedMsgs.find((m) => m.id === 'hist-co1')?.company_id, 1);
  assert.equal(localOwnedMsgs.find((m) => m.id === 'hist-unstamped')?.company_id, 2);
  assert.ok(localOwnedMsgs.filter((m) => m.id !== 'hist-co1').every((m) => m.company_id === 2));
  assert.equal(localOwnedMsgs[0].company_id, 2);
  assert.ok(messagesOf(localDeleted, 'account.account', sharedId).every((m) => m.company_id === undefined));

  // Server applyDiff on deletion stamps unstamped retained history and incoming deletion message, preserves original stamped owner
  const afterServerDelete = applyDiff(server, diffDb(localWithLegacy, localDeleted));
  assert.equal(dbSize(afterServerDelete), JSON.stringify(afterServerDelete).length);
  const ownedServerMsgs = messagesOf(afterServerDelete, 'account.account', ownedId);
  const sharedServerMsgs = messagesOf(afterServerDelete, 'account.account', sharedId);
  assert.ok(ownedServerMsgs.length >= 3);
  assert.equal(ownedServerMsgs.find((m) => m.id === 'hist-co1')?.company_id, 1);
  assert.equal(ownedServerMsgs.find((m) => m.id === 'hist-unstamped')?.company_id, 2);
  assert.ok(ownedServerMsgs.filter((m) => m.id !== 'hist-co1').every((m) => m.company_id === 2));
  assert.equal(ownedServerMsgs[0].company_id, 2);
  assert.ok(sharedServerMsgs.every((m) => m.company_id === undefined));

  // Actual scoped view for both companies on owned and shared deletion
  const co1Scoped = scopeAuditRows({ ...afterServerDelete, settings: { ...afterServerDelete.settings, allowed_company_ids: [1] } }, afterServerDelete.messages);
  const co2Scoped = scopeAuditRows({ ...afterServerDelete, settings: { ...afterServerDelete.settings, allowed_company_ids: [2] } }, afterServerDelete.messages);
  const co1Owned = co1Scoped.filter((m) => m.model === 'account.account' && m.res_id === ownedId);
  const co2Owned = co2Scoped.filter((m) => m.model === 'account.account' && m.res_id === ownedId);
  assert.equal(co1Owned.length, 1);
  assert.equal(co1Owned[0].id, 'hist-co1');
  assert.equal(co2Owned.length, ownedServerMsgs.length - 1);
  assert.ok(!co2Owned.some((m) => m.id === 'hist-co1'));
  assert.equal(co1Scoped.filter((m) => m.model === 'account.account' && m.res_id === sharedId).length, sharedServerMsgs.length);
  assert.equal(co2Scoped.filter((m) => m.model === 'account.account' && m.res_id === sharedId).length, sharedServerMsgs.length);
});
