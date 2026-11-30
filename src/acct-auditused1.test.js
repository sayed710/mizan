import { test } from 'node:test';
import assert from 'node:assert/strict';

import { create, read, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';

function makeTaxLines(accountId, tagIds = []) {
  return [
    { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [], use_in_tax_closing: false },
    { repartition_type: 'tax', factor_percent: 100, account_id: accountId, tag_ids: tagIds, use_in_tax_closing: true },
  ];
}

function setupFixture() {
  let db = seed();
  const account = db.records['account.account'].find((a) => a.company_id === 1);
  const otherAccount = db.records['account.account'].find((a) => a.company_id === 1 && a.id !== account.id);
  const tagIds = [];
  for (const name of ['Tax Grid A', 'Tax Grid B']) {
    const existing = (db.records['account.account.tag'] ?? []).find((t) => t.applicability === 'taxes' && t.name === name);
    if (existing) {
      tagIds.push(existing.id);
    } else {
      const res = create(db, 'account.account.tag', { name, applicability: 'taxes' });
      db = res.db;
      tagIds.push(res.id);
    }
  }

  const taxRes = create(db, 'account.tax', {
    name: 'Owned Tax 10%',
    amount: 10,
    type_tax_use: 'sale',
    company_id: 1,
    invoice_repartition_line_ids: makeTaxLines(account.id, tagIds),
    refund_repartition_line_ids: makeTaxLines(account.id, tagIds),
  });
  db = taxRes.db;
  const tax = read(db, 'account.tax', taxRes.id);

  return { db, account, otherAccount, tagIds, tax };
}

function withSyntheticUsage(
  db,
  { draft = false, posted = false, postedTaxId = false, postedTaxBreakdown = false, reconcile = false, taxId },
) {
  const next = structuredClone(db);
  if (draft) {
    next.records['account.move'] = [
      ...(next.records['account.move'] ?? []),
      { id: 9001, company_id: 1, state: 'draft', invoice_line_ids: [{ tax_ids: [taxId] }] },
    ];
  }
  if (posted) {
    next.records['account.move'] = [
      ...(next.records['account.move'] ?? []),
      { id: 9002, company_id: 1, state: 'posted', line_ids: [{ tax_ids: [taxId] }] },
    ];
  }
  if (postedTaxId) {
    next.records['account.move'] = [
      ...(next.records['account.move'] ?? []),
      { id: 9004, company_id: 1, state: 'posted', line_ids: [{ tax_id: taxId }] },
    ];
  }
  if (postedTaxBreakdown) {
    next.records['account.move'] = [
      ...(next.records['account.move'] ?? []),
      { id: 9005, company_id: 1, state: 'posted', line_ids: [{ tax_breakdown: [{ tax_id: taxId }] }] },
    ];
  }
  if (reconcile) {
    next.records['account.reconcile.model'] = [
      ...(next.records['account.reconcile.model'] ?? []),
      { id: 9003, company_id: 1, line_ids: [{ tax_ids: [taxId] }] },
    ];
  }
  return next;
}

test('unused tax produces no repartition tracking', () => {
  const { db, otherAccount, tagIds, tax } = setupFixture();
  const nextDb = write(db, 'account.tax', tax.id, {
    invoice_repartition_line_ids: makeTaxLines(otherAccount.id, tagIds),
  });
  const tracked = nextDb.messages.filter((m) => m.model === 'account.tax' && m.res_id === tax.id && m.field === 'invoice_repartition_line_ids');
  assert.equal(tracked.length, 0);
});

test('directly used tax by synthetic draft line, posted line, or reconcile line triggers tracking', () => {
  const { db, otherAccount, tagIds, tax } = setupFixture();

  for (const usage of [
    { draft: true },
    { posted: true },
    { postedTaxId: true },
    { postedTaxBreakdown: true },
    { reconcile: true },
  ]) {
    const usedDb = withSyntheticUsage(db, { ...usage, taxId: tax.id });
    const nextDb = write(usedDb, 'account.tax', tax.id, {
      invoice_repartition_line_ids: makeTaxLines(otherAccount.id, tagIds),
    });
    const tracked = nextDb.messages.filter((m) => m.model === 'account.tax' && m.res_id === tax.id && m.field === 'invoice_repartition_line_ids');
    assert.equal(tracked.length, 1);
  }
});

test('reordering tag_ids within a repartition row produces no tracking', () => {
  const { db, account, tagIds, tax } = setupFixture();
  const usedDb = withSyntheticUsage(db, { draft: true, taxId: tax.id });
  const nextDb = write(usedDb, 'account.tax', tax.id, {
    invoice_repartition_line_ids: makeTaxLines(account.id, [...tagIds].reverse()),
  });
  const tracked = nextDb.messages.filter((m) => m.model === 'account.tax' && m.res_id === tax.id && m.field === 'invoice_repartition_line_ids');
  assert.equal(tracked.length, 0);
});

test('diffDb/applyDiff of tax repartition change preserves company_id, author, structured field, and canonical body', () => {
  const { db, otherAccount, tagIds, tax } = setupFixture();
  const usedDb = withSyntheticUsage(db, { draft: true, taxId: tax.id });

  const updatedDb = write(usedDb, 'account.tax', tax.id, {
    invoice_repartition_line_ids: makeTaxLines(otherAccount.id, tagIds),
  });
  const diff = diffDb(usedDb, updatedDb);
  const serverDb = write(usedDb, 'account.account', otherAccount.id, {
    name: 'Renamed Repartition Account',
  });
  const syncedDb = applyDiff(serverDb, diff, { author: 'ServerAuditor' });
  const msg = syncedDb.messages.find((m) => m.model === 'account.tax' && m.res_id === tax.id && m.field === 'invoice_repartition_line_ids');
  assert.ok(msg);
  assert.equal(msg.company_id, 1);
  assert.equal(msg.author, 'ServerAuditor');
  assert.equal(msg.field, 'invoice_repartition_line_ids');
  assert.match(String(msg.new_value ?? ''), /Renamed Repartition Account/);
  assert.match(msg.body, /Renamed Repartition Account/);
  assert.ok(msg.body.length > 0 && msg.body.length <= 10000);
});

test('changing tax company_id on the same write skips paired repartition tracking message', () => {
  const { db, otherAccount, tagIds, tax } = setupFixture();
  const usedDb = withSyntheticUsage(db, { draft: true, taxId: tax.id });

  const nextDb = write(usedDb, 'account.tax', tax.id, {
    company_id: null,
    invoice_repartition_line_ids: makeTaxLines(otherAccount.id, tagIds),
  });
  const tracked = nextDb.messages.filter((m) => m.model === 'account.tax' && m.res_id === tax.id && m.field === 'invoice_repartition_line_ids');
  assert.equal(tracked.length, 0);
});
