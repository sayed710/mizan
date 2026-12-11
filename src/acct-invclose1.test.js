import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { adjustQuantity, moveValued, receive } from './models/valuation.js';
import { postInventoryClosing, postScheduledInventoryClosings } from './models/inventory-closing.js';
import { reverseEntry } from './models/pay.js';
import { applyDiff, diffDb } from './sync.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { createCompany } from './models/company.js';
import { checkInalterability, computeMoveHash, secureEntries } from './models/hash_chain.js';
import { inventoryClosingAccess } from './views/inventoryClosingAccess.js';
import { validatePicking } from './models/picking.js';
import { resetMove } from './models/accounting.js';
import { invoiceLineAccount } from './models/ledger.js';
import { addDays, today } from './models/common.js';

const date = '2026-12-10';
const seedWithExplicitValuation = () => {
  const db = seed();
  return { ...db, records: { ...db.records, product: db.records.product.map((item) => ({ ...item, valuation: item.valuation ?? 'real_time' })) } };
};

function fixture(at = date) {
  let db = seed();
  const variation = create(db, 'account.account', { name: 'Closing variation', code: 'INV-CLOSE', account_type: 'expense', company_id: 1 }); db = variation.db;
  const stock = create(db, 'account.account', { name: 'Closing stock', code: 'INV-STOCK', account_type: 'asset_current', company_id: 1, account_stock_variation_id: variation.id }); db = stock.db;
  const category = create(db, 'product.category', { name: 'Closing category', property_valuation: 'periodic', property_stock_valuation_account_id: stock.id }); db = category.db;
  const product = create(db, 'product', { name: 'Closing product', type: 'goods', categ_id: category.id, cost: 10 }); db = product.db;
  db = receive(db, product.id, 5, 10, { date: at, company_id: 1 });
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

test('monthly closing waits for period end and manual closing is skipped', () => {
  const { db } = fixture();
  const period = (value) => ({ ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, inventory_period: value } : company) } });
  assert.equal(postScheduledInventoryClosings(period('monthly'), '2026-12-30').records['account.move'].length, db.records['account.move'].length);
  assert.equal(postScheduledInventoryClosings(period('manual'), '2026-12-31').records['account.move'].length, db.records['account.move'].length);
  assert.equal(postScheduledInventoryClosings(period('monthly'), '2026-12-31').records['account.move'].length, db.records['account.move'].length);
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
  assert.equal(SCHEMA_VERSION, 101);
  assert.equal(db.records['res.company'][0].inventory_period, 'manual');
  assert.deepEqual(db.records['account.move'][0], { id: 1 });
});

test('closing cannot be reset, cancelled or deleted locally or by sync', () => {
  const { db } = fixture();
  const result = postInventoryClosing(db, { companyId: 1, date });
  assert.throws(() => resetMove(result.db, result.id), /inventory closing/i);
  for (const state of ['draft', 'cancel']) {
    assert.throws(() => write(result.db, 'account.move', result.id, { state }), /inventory closing/i);
    const forged = structuredClone(result.db);
    forged.records['account.move'].find((move) => move.id === result.id).state = state;
    assert.throws(() => applyDiff(result.db, diffDb(result.db, forged), { isAdmin: true }), /inventory closing/i);
  }
  const legacy = structuredClone(result.db);
  legacy.records['account.move'].find((move) => move.id === result.id).state = 'draft';
  assert.throws(() => unlink(legacy, 'account.move', [result.id]), /inventory closing/i);
  const deleted = { ...legacy, records: { ...legacy.records, 'account.move': legacy.records['account.move'].filter((move) => move.id !== result.id) } };
  assert.throws(() => applyDiff(legacy, diffDb(legacy, deleted), { isAdmin: true }), /inventory closing/i);
  const reversed = reverseEntry(result.db, read(result.db, 'account.move', result.id), date);
  assert.ok(reversed.id);
});

test('new hash payload includes inventory closing provenance while older payloads stay stable', () => {
  const move = { id: 1, date, line_ids: [], inventory_closing: true };
  const altered = { ...move, inventory_closing: false };
  assert.equal(computeMoveHash(move, '', 3), computeMoveHash(altered, '', 3));
  assert.notEqual(computeMoveHash(move, '', 4), computeMoveHash(altered, '', 4));
});

test('secured closing detects tampering with inventory provenance', () => {
  const { db } = fixture();
  const result = postInventoryClosing(db, { companyId: 1, date });
  const secured = secureEntries(result.db, { throughMoveId: result.id, moveIds: [result.id] });
  const move = read(secured, 'account.move', result.id);
  assert.equal(move.inalterable_hash_version, 4);
  assert.equal(checkInalterability(secured, { journalId: move.journal_id, companyId: 1 })[0].status, 'ok');
  const forged = structuredClone(secured);
  forged.records['account.move'].find((entry) => entry.id === result.id).inventory_closing = false;
  assert.equal(checkInalterability(forged, { journalId: move.journal_id, companyId: 1 })[0].status, 'corrupted');
  assert.throws(() => applyDiff(secured, diffDb(secured, forged), { isAdmin: true }), /inventory closing|secured/i);
});

test('closing validates forced foreign currency locally and during sync', () => {
  const { db, variation } = fixture();
  const currency = db.records['res.currency'].find((item) => item.name === 'EUR');
  const configured = write(db, 'account.account', variation, { currency_id: currency.id });
  const closing = postInventoryClosing(configured, { companyId: 1, date });
  const line = read(closing.db, 'account.move', closing.id).line_ids.find((item) => item.account_id === variation);
  assert.equal(line.currency_id, currency.id);
  assert.doesNotThrow(() => applyDiff(configured, diffDb(configured, closing.db), { isAdmin: true }));
  const forged = diffDb(configured, closing.db);
  forged.upserts['account.move'].find((move) => move.id === closing.id).line_ids.find((item) => item.account_id === variation).amount_currency += 1;
  assert.throws(() => applyDiff(configured, forged, { isAdmin: true }), /inventory closing|system-generated/i);
});

test('backdated closing is rejected locally and through sync, while a same-date correction is allowed', () => {
  const { db, product } = fixture();
  const early = postInventoryClosing(db, { companyId: 1, date });
  const later = postInventoryClosing(db, { companyId: 1, date: '2026-12-11' });
  assert.throws(() => postInventoryClosing(later.db, { companyId: 1, date }), /later inventory closing/i);
  const forged = structuredClone(later.db);
  const move = { ...read(early.db, 'account.move', early.id), id: later.id + 1, name: 'MISC/2026/99999', system_generated: false };
  forged.records['account.move'].push(move);
  forged.seq['account.move'] = move.id;
  assert.throws(() => applyDiff(later.db, diffDb(later.db, forged), { isAdmin: true }), /later inventory closing/i);
  const increased = receive(later.db, product, 1, 10, { date: '2026-12-11', company_id: 1 });
  assert.ok(postInventoryClosing(increased, { companyId: 1, date: '2026-12-11' }).id);
});

test('ordinary periodic movements keep dated valuation history for closing', () => {
  const { db, product, stock } = fixture();
  const received = moveValued(db, [{ product_id: product, qty: 2, unit_cost: 10 }], 1, { date: '2026-12-11', company_id: 1 });
  const shipped = moveValued(received, [{ product_id: product, qty: 1 }], -1, { date: '2026-12-12', company_id: 1 });
  const closed = postInventoryClosing(shipped, { companyId: 1, date: '2026-12-12' });
  assert.equal(read(closed.db, 'account.move', closed.id).line_ids.find((line) => line.account_id === stock).debit, 60);
  assert.equal(shipped.records['stock.valuation.layer'].filter((layer) => layer.product_id === product).length, 3);
});

test('periodic count followed by receipt and delivery remains complete through sync', () => {
  const { db, product, stock } = fixture();
  const current = today();
  const counted = adjustQuantity(db, product, 6, { date: current });
  const received = moveValued(counted, [{ product_id: product, qty: 2, unit_cost: 10 }], 1, { date: current, company_id: 1 });
  const delivered = moveValued(received, [{ product_id: product, qty: 1 }], -1, { date: current, company_id: 1 });
  const closing = postInventoryClosing(delivered, { companyId: 1, date: current });
  assert.equal(read(closing.db, 'account.move', closing.id).line_ids.find((line) => line.account_id === stock).debit, 70);
  const synced = applyDiff(delivered, diffDb(delivered, closing.db), { isAdmin: true });
  assert.equal(read(synced, 'account.move', closing.id).inventory_closing, true);
});

test('dated receipt and delivery picking validations support a past close', () => {
  const yesterday = addDays(today(), -1);
  const { db, product, stock } = fixture(addDays(yesterday, -1));
  const perform = (base, pickingType, qty, when) => {
    const picking = create(base, 'stock.picking', { picking_type: pickingType, company_id: 1, state: 'ready', move_ids: [{ product_id: product, qty }] });
    const result = validatePicking(picking.db, read(picking.db, 'stock.picking', picking.id), { date: when, apply: (current, transfer, sign) => moveValued(current, transfer.move_ids, sign, { date: when, company_id: 1, pickingId: transfer.id }) });
    return result.db;
  };
  const received = perform(db, 'incoming', 2, yesterday);
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, received), { isAdmin: true }));
  const delivered = perform(received, 'outgoing', 1, yesterday);
  assert.doesNotThrow(() => applyDiff(received, diffDb(received, delivered), { isAdmin: true }));
  const closing = postInventoryClosing(delivered, { companyId: 1, date: yesterday });
  assert.equal(read(closing.db, 'account.move', closing.id).line_ids.find((line) => line.account_id === stock).debit, 60);
  assert.equal(read(applyDiff(delivered, diffDb(delivered, closing.db), { isAdmin: true }), 'account.move', closing.id).inventory_closing, true);
});

test('perpetual stock stays attributed to the valuation account on its historical posting', () => {
  const { db, stock } = fixture();
  const old = create(db, 'account.account', { name: 'Previous stock', code: 'INV-OLD', account_type: 'asset_current', company_id: 1 });
  const category = create(old.db, 'product.category', { name: 'Perpetual category', property_valuation: 'real_time', property_stock_valuation_account_id: old.id });
  const product = create(category.db, 'product', { name: 'Perpetual item', type: 'goods', categ_id: category.id, cost: 10 });
  const received = receive(product.db, product.id, 2, 10, { date, company_id: 1 });
  const reassigned = write(received, 'product.category', category.id, { property_stock_valuation_account_id: stock });
  const closing = postInventoryClosing(reassigned, { companyId: 1, date });
  assert.equal(read(closing.db, 'account.move', closing.id).line_ids.find((line) => line.account_id === stock).debit, 50);
  assert.equal(read(applyDiff(reassigned, diffDb(reassigned, closing.db), { isAdmin: true }), 'account.move', closing.id).inventory_closing, true);
});

test('ambiguous perpetual posting history blocks closing locally and during sync', () => {
  const { db } = fixture();
  const category = create(db, 'product.category', { name: 'Untraceable perpetual stock', property_valuation: 'real_time' });
  const product = create(category.db, 'product', { name: 'Untraceable item', type: 'goods', categ_id: category.id, cost: 10 });
  const received = receive(product.db, product.id, 1, 10, { date, company_id: 1 });
  const valid = postInventoryClosing(received, { companyId: 1, date });
  const missing = { ...received, records: { ...received.records, 'stock.valuation.layer': received.records['stock.valuation.layer'].map((layer) => layer.product_id === product.id ? { ...layer, move_id: null } : layer) } };
  assert.throws(() => postInventoryClosing(missing, { companyId: 1, date }), /historical stock valuation posting/i);
  assert.throws(() => applyDiff(missing, diffDb(received, valid.db), { isAdmin: true }), /inventory closing|system-generated/i);
});

test('a past close refuses unlayered perpetual stock with unknown historical value', () => {
  const { db, stock } = fixture('2026-10-14');
  const valid = postInventoryClosing(db, { companyId: 1, date: '2026-10-16' });
  const category = create(db, 'product.category', { name: 'Unlayered perpetual', property_valuation: 'real_time', property_stock_valuation_account_id: stock });
  const product = create(category.db, 'product', { name: 'Unlayered perpetual item', type: 'goods', categ_id: category.id, cost: 10, qty_available: 2 });
  assert.throws(() => postInventoryClosing(product.db, { companyId: 1, date: '2026-10-16' }), /historical stock valuation posting/i);
  assert.throws(() => applyDiff(product.db, diffDb(db, valid.db), { isAdmin: true }), /inventory closing|system-generated/i);
});

test('historical perpetual postings remain attributed when current account configuration is missing', () => {
  const { db, stock } = fixture();
  const category = create(db, 'product.category', { name: 'Legacy perpetual category', property_valuation: 'real_time', property_stock_valuation_account_id: stock });
  const product = create(category.db, 'product', { name: 'Legacy perpetual item', type: 'goods', categ_id: category.id, cost: 10 });
  const received = receive(product.db, product.id, 2, 10, { date, company_id: 1 });
  const legacy = { ...received, records: { ...received.records,
    'product.category': received.records['product.category'].map((item) => item.id === category.id ? { ...item, property_stock_valuation_account_id: null } : item),
    'res.company': received.records['res.company'].map((item) => item.id === 1 ? { ...item, account_stock_valuation_id: null } : item),
  } };
  const closing = postInventoryClosing(legacy, { companyId: 1, date });
  assert.equal(read(closing.db, 'account.move', closing.id).line_ids.find((line) => line.account_id === stock).debit, 50);
  assert.doesNotThrow(() => applyDiff(legacy, diffDb(legacy, closing.db), { isAdmin: true }));
});

test('company valuation is inherited for unconfigured categories and cannot change with affected stock', () => {
  const base = seedWithExplicitValuation();
  const category = create(base, 'product.category', { name: 'Inherited valuation' });
  const product = create(category.db, 'product', { name: 'Inherited product', type: 'goods', categ_id: category.id, cost: 10 });
  const periodic = write(product.db, 'res.company', 1, { inventory_valuation: 'periodic' });
  const synced = applyDiff(product.db, diffDb(product.db, periodic), { isAdmin: true });
  const beforeMoves = synced.records['account.move'].length;
  const received = receive(synced, product.id, 2, 10, { date, company_id: 1 });
  assert.equal(received.records['account.move'].length, beforeMoves);
  assert.throws(() => write(received, 'res.company', 1, { inventory_valuation: 'real_time' }), /inventory valuation.*stock/i);
  const forged = structuredClone(received);
  forged.records['res.company'].find((company) => company.id === 1).inventory_valuation = 'real_time';
  assert.throws(() => applyDiff(received, diffDb(received, forged), { isAdmin: true }), /inventory valuation.*stock/i);
});

test('company valuation default changes receipt and vendor bill accounting and respects category overrides', () => {
  const base = seedWithExplicitValuation();
  const category = create(base, 'product.category', { name: 'Company fallback' });
  const product = create(category.db, 'product', { name: 'Fallback stock', type: 'goods', categ_id: category.id, cost: 10 });
  const periodic = write(product.db, 'res.company', 1, { inventory_valuation: 'periodic' });
  const bill = { move_type: 'in_invoice', company_id: 1, partner_id: 2 };
  const line = { product_id: product.id, qty: 1, price_unit: 10, tax: 0 };
  assert.notEqual(invoiceLineAccount(periodic, bill, line), invoiceLineAccount(product.db, bill, line));
  assert.equal(receive(periodic, product.id, 1, 10, { date }).records['account.move'].length, periodic.records['account.move'].length);
  assert.equal(receive(product.db, product.id, 1, 10, { date }).records['account.move'].length, product.db.records['account.move'].length + 1);
  const override = write(periodic, 'product.category', category.id, { property_valuation: 'real_time' });
  assert.equal(receive(override, product.id, 1, 10, { date }).records['account.move'].length, override.records['account.move'].length + 1);
});

test('a new uncategorized product inherits the company valuation mode', () => {
  const base = write(seedWithExplicitValuation(), 'res.company', 1, { inventory_valuation: 'periodic' });
  const product = create(base, 'product', { name: 'Uncategorized stock', type: 'goods', cost: 10 });
  assert.equal(receive(product.db, product.id, 1, 10, { date }).records['account.move'].length, product.db.records['account.move'].length);
});

test('upgrade preserves previously effective valuation for companies with inherited products', () => {
  const old = { schema_version: 98, records: { 'res.company': [{ id: 1, inventory_valuation: 'periodic' }], product: [{ id: 1, type: 'goods', valuation: null }] } };
  const upgraded = migrate(old);
  assert.equal(upgraded.records['res.company'][0].inventory_valuation, 'real_time');
});

test('valuation overrides cannot change while affected stock has history, including sync', () => {
  const { db, product } = fixture();
  const category = read(db, 'product', product).categ_id;
  assert.throws(() => write(db, 'product.category', category, { property_valuation: 'real_time' }), /inventory valuation.*stock/i);
  const forged = structuredClone(db);
  forged.records['product.category'].find((item) => item.id === category).property_valuation = 'real_time';
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /inventory valuation.*stock/i);
  assert.throws(() => write(db, 'product', product, { valuation: 'real_time' }), /inventory valuation.*stock/i);
  const forgedProduct = structuredClone(db);
  forgedProduct.records.product.find((item) => item.id === product).valuation = 'real_time';
  assert.throws(() => applyDiff(db, diffDb(db, forgedProduct), { isAdmin: true }), /inventory valuation.*stock/i);
});

test('report closing requires accounting access and an unfiltered company scope', () => {
  assert.equal(inventoryClosingAccess({ user: { apps: ['inventory'] }, server: true }).allowed, false);
  assert.equal(inventoryClosingAccess({ user: { apps: ['accounting', 'inventory'] }, server: true }).allowed, true);
  for (const field of ['categoryId', 'productId', 'warehouseId', 'locationId']) assert.equal(inventoryClosingAccess({ user: { isAdmin: true }, server: true, [field]: 1 }).filtered, true);
});

test('scheduler closes completed monthly periods after downtime and persists zero-difference completion', () => {
  const { db } = fixture('2026-10-15');
  const configured = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, inventory_period: 'monthly', inventory_closing_last_date: '2026-08-31' } : company) } };
  const errors = [];
  const sameDay = postScheduledInventoryClosings(configured, '2026-10-31', { onError: (_job, error) => errors.push(error.message) });
  assert.deepEqual(errors, []);
  assert.equal(read(sameDay, 'res.company', 1).inventory_closing_last_date, '2026-09-30');
  assert.equal(sameDay.records['account.move'].length, db.records['account.move'].length);
  assert.equal(read(applyDiff(configured, diffDb(configured, sameDay), { isAdmin: true }), 'res.company', 1).inventory_closing_last_date, '2026-09-30');
  const afterEnd = postScheduledInventoryClosings(sameDay, '2026-11-01');
  assert.equal(read(afterEnd, 'res.company', 1).inventory_closing_last_date, '2026-10-31');
  assert.equal(afterEnd.records['account.move'].length, db.records['account.move'].length + 1);
  assert.equal(read(applyDiff(sameDay, diffDb(sameDay, afterEnd), { isAdmin: true }), 'res.company', 1).inventory_closing_last_date, '2026-10-31');
  const forged = structuredClone(sameDay);
  forged.records['res.company'].find((company) => company.id === 1).inventory_closing_last_date = '2026-10-31';
  assert.throws(() => applyDiff(sameDay, diffDb(sameDay, forged), { isAdmin: true }), /inventory closing completion/i);
});

test('scheduler retains a failed period and retries it after the lock is cleared', () => {
  const { db } = fixture('2026-10-15');
  const configured = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, inventory_period: 'monthly', inventory_closing_last_date: '2026-09-30', lock_date: '2026-10-31' } : company) } };
  const errors = [];
  const failed = postScheduledInventoryClosings(configured, '2026-11-01', { onError: (_job, error) => errors.push(error.message) });
  assert.match(errors[0], /lock date/i);
  assert.equal(read(failed, 'res.company', 1).inventory_closing_last_date, '2026-09-30');
  const unlocked = { ...failed, records: { ...failed.records, 'res.company': failed.records['res.company'].map((company) => company.id === 1 ? { ...company, lock_date: null } : company) } };
  const retried = postScheduledInventoryClosings(unlocked, '2026-11-01');
  assert.equal(read(retried, 'res.company', 1).inventory_closing_last_date, '2026-10-31');
  assert.equal(retried.records['account.move'].filter((move) => move.inventory_closing).length, 1);
  assert.doesNotThrow(() => applyDiff(unlocked, diffDb(unlocked, retried), { isAdmin: true }));
});

test('scheduler catch-up sync preserves separate nonzero period closings', () => {
  const { db, product } = fixture('2026-10-15');
  const received = receive(db, product, 2, 10, { date: '2026-11-15', company_id: 1 });
  const configured = { ...received, records: { ...received.records, 'res.company': received.records['res.company'].map((company) => company.id === 1 ? { ...company, inventory_period: 'monthly', inventory_closing_last_date: '2026-09-30' } : company) } };
  const errors = [];
  const caughtUp = postScheduledInventoryClosings(configured, '2026-12-01', { onError: (_job, error) => errors.push(error.message) });
  assert.deepEqual(errors, []);
  const closings = caughtUp.records['account.move'].filter((move) => move.inventory_closing);
  assert.deepEqual(closings.map((move) => move.date), ['2026-10-31', '2026-11-30']);
  assert.doesNotThrow(() => applyDiff(configured, diffDb(configured, caughtUp), { isAdmin: true }));
});

test('first scheduled run catches up all known completed periods', () => {
  const { db, product } = fixture('2026-10-15');
  const received = receive(db, product, 2, 10, { date: '2026-11-15', company_id: 1 });
  const configured = { ...received, records: { ...received.records, 'res.company': received.records['res.company'].map((company) => company.id === 1 ? { ...company, inventory_period: 'monthly' } : company) } };
  const errors = [];
  const caughtUp = postScheduledInventoryClosings(configured, '2026-12-01', { onError: (_job, error) => errors.push(error.message) });
  assert.deepEqual(errors, []);
  assert.deepEqual(caughtUp.records['account.move'].filter((move) => move.inventory_closing).map((move) => move.date), ['2026-10-31', '2026-11-30']);
  assert.doesNotThrow(() => applyDiff(configured, diffDb(configured, caughtUp), { isAdmin: true }));
});
