import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read } from './orm.js';
import { seed } from './seed.js';
import { receive } from './models/valuation.js';
import { postInventoryClosing, postScheduledInventoryClosings } from './models/inventory-closing.js';
import { reverseEntry } from './models/pay.js';
import { applyDiff, diffDb } from './sync.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { createCompany } from './models/company.js';

const date = '2026-12-10';

function fixture() {
  let db = seed();
  const variation = create(db, 'account.account', { name: 'Closing variation', code: 'INV-CLOSE', account_type: 'expense', company_id: 1 }); db = variation.db;
  const stock = create(db, 'account.account', { name: 'Closing stock', code: 'INV-STOCK', account_type: 'asset_current', company_id: 1, account_stock_variation_id: variation.id }); db = stock.db;
  const category = create(db, 'product.category', { name: 'Closing category', property_valuation: 'periodic', property_stock_valuation_account_id: stock.id }); db = category.db;
  const product = create(db, 'product', { name: 'Closing product', type: 'goods', categ_id: category.id, cost: 10 }); db = product.db;
  db = receive(db, product.id, 5, 10, { date, company_id: 1 });
  return { db, stock: stock.id, variation: variation.id, product: product.id };
}

test('closing posts the inventory difference and repeated closing has no entry', () => {
  const { db, stock, variation, product } = fixture();
  const result = postInventoryClosing(db, { companyId: 1, date });
  const move = read(result.db, 'account.move', result.id);
  assert.equal(move.inventory_closing, true);
  assert.deepEqual(move.line_ids.map((line) => [line.account_id, line.debit, line.credit]), [[stock, 50, 0], [variation, 0, 50]]);
  assert.equal(postInventoryClosing(result.db, { companyId: 1, date }).id, null);
  const received = receive(result.db, product, 2, 10, { date, company_id: 1 });
  const delta = postInventoryClosing(received, { companyId: 1, date });
  assert.equal(read(delta.db, 'account.move', delta.id).line_ids[0].debit, 20);
});

test('monthly closing runs only at month end and manual closing is skipped', () => {
  const { db } = fixture();
  const period = (value) => ({ ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, inventory_period: value } : company) } });
  assert.equal(postScheduledInventoryClosings(period('monthly'), '2026-12-30').records['account.move'].length, db.records['account.move'].length);
  assert.equal(postScheduledInventoryClosings(period('manual'), '2026-12-31').records['account.move'].length, db.records['account.move'].length);
  assert.equal(postScheduledInventoryClosings(period('monthly'), '2026-12-31').records['account.move'].length, db.records['account.move'].length + 1);
});

test('lock dates block closing and a reversal allows closing again', () => {
  const { db } = fixture();
  const locked = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, lock_date: date } : company) } };
  assert.throws(() => postInventoryClosing(locked, { companyId: 1, date }), /lock date/i);
  const posted = postInventoryClosing(db, { companyId: 1, date });
  const reversed = reverseEntry(posted.db, read(posted.db, 'account.move', posted.id), date);
  assert.ok(postInventoryClosing(reversed.db, { companyId: 1, date }).id);
});

test('each company closes only its own stock and accounts', () => {
  const first = fixture();
  const company = createCompany(first.db, { name: 'Closing company two' });
  let db = company.db;
  const variation = create(db, 'account.account', { name: 'Second variation', code: 'INV-C2-V', account_type: 'expense', company_id: company.id }); db = variation.db;
  const stock = create(db, 'account.account', { name: 'Second stock', code: 'INV-C2-S', account_type: 'asset_current', company_id: company.id, account_stock_variation_id: variation.id }); db = stock.db;
  const category = create(db, 'product.category', { name: 'Second category', company_id: company.id, property_valuation: 'periodic', property_stock_valuation_account_id: stock.id }); db = category.db;
  const product = create(db, 'product', { name: 'Second product', company_id: company.id, type: 'goods', categ_id: category.id, cost: 7 }); db = product.db;
  db = receive(db, product.id, 3, 7, { date, company_id: company.id });
  const second = postInventoryClosing(db, { companyId: company.id, date });
  const move = read(second.db, 'account.move', second.id);
  assert.equal(move.company_id, company.id);
  assert.deepEqual(move.line_ids.map((line) => line.account_id), [stock.id, variation.id]);
  assert.equal(move.line_ids[0].debit, 21);
  const one = postInventoryClosing(second.db, { companyId: 1, date });
  assert.deepEqual(read(one.db, 'account.move', one.id).line_ids.map((line) => line.account_id), [first.stock, first.variation]);
});

test('sync recomputes a closing and rejects forged amounts and an arbitrary flagged entry', () => {
  const { db } = fixture();
  const posted = postInventoryClosing(db, { companyId: 1, date });
  const diff = diffDb(db, posted.db);
  const synced = applyDiff(db, diff, { isAdmin: true });
  assert.equal(read(synced, 'account.move', posted.id).inventory_closing, true);
  const forged = structuredClone(diff);
  forged.upserts['account.move'].find((move) => move.id === posted.id).line_ids[0].debit += 1;
  forged.upserts['account.move'].find((move) => move.id === posted.id).line_ids[1].credit += 1;
  assert.throws(() => applyDiff(db, forged, { isAdmin: true }), /inventory closing|balanced|system-generated/i);
  const arbitrary = structuredClone(diff);
  arbitrary.upserts['account.move'].find((move) => move.id === posted.id).line_ids[0].account_id = 999999;
  assert.throws(() => applyDiff(db, arbitrary, { isAdmin: true }));
  const edited = structuredClone(synced);
  edited.records['account.move'].find((move) => move.id === posted.id).line_ids[0].debit += 1;
  assert.throws(() => applyDiff(synced, diffDb(synced, edited), { isAdmin: true }), /inventory closing|posted|balanced/i);
});

test('migration 98 backfills company settings without rewriting historical moves', () => {
  const db = migrate({ schema_version: 97, records: { 'res.company': [{ id: 1 }], 'account.move': [{ id: 1 }] } });
  assert.equal(SCHEMA_VERSION, 98);
  assert.equal(db.records['res.company'][0].inventory_period, 'manual');
  assert.deepEqual(db.records['account.move'][0], { id: 1 });
});
