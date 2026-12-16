import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { validateScrap } from './models/mrp.js';
import { applyInventory } from './models/quant.js';
import { receive, stockAccount } from './models/valuation.js';
import { today } from './models/common.js';
import { applyDiff, diffDb } from './sync.js';

const goods = (db, vals = {}) => create(db, 'product', { name: 'Loss Lamp', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0, ...vals });
const lines = (db, moveId) => read(db, 'account.move', moveId).line_ids.filter((l) => l.debit || l.credit).map((l) => [l.account_id, l.debit || 0, l.credit || 0]).sort();
const layerOf = (db, pickingId) => search(db, 'stock.valuation.layer').find((l) => l.picking_id === pickingId);

function lossAccount(db, code = '640100') {
  const made = create(db, 'account.account', { code, name: 'Inventory losses', account_type: 'expense' });
  return { db: made.db, id: made.id };
}

function scrapLocation(db) {
  const existing = search(db, 'stock.location').find((l) => l.name === 'Scrap' && l.usage === 'inventory');
  if (existing) return { db, id: existing.id };
  const made = create(db, 'stock.location', { name: 'Scrap', usage: 'inventory', company_id: 1 });
  return { db: made.db, id: made.id };
}

function scrap(db, productId, qty) {
  const order = create(db, 'stock.scrap', { product_id: productId, scrap_qty: qty });
  const done = validateScrap(order.db, read(order.db, 'stock.scrap', order.id));
  return { db: done, scrap: read(done, 'stock.scrap', order.id) };
}

test('scrap posts its loss to the scrap location account when it has one', () => {
  const p = goods(seed());
  let db = receive(p.db, p.id, 5, 10);
  const loss = lossAccount(db);
  const loc = scrapLocation(loss.db);
  db = write(loc.db, 'stock.location', loc.id, { valuation_account_id: loss.id });
  const done = scrap(db, p.id, 2);
  const stock = stockAccount(done.db, read(done.db, 'product', p.id), 'valuation', 1);
  assert.deepEqual(lines(done.db, done.scrap.move_id), [[loss.id, 20, 0], [stock, 0, 20]].sort());
});

test('scrap without a location account keeps the price difference account as before', () => {
  const p = goods(seed());
  const db = receive(p.db, p.id, 5, 10);
  const done = scrap(db, p.id, 1);
  const product = read(done.db, 'product', p.id);
  const diff = stockAccount(done.db, product, 'price_difference', 1);
  assert.ok(lines(done.db, done.scrap.move_id).some(([acc, debit]) => acc === diff && debit === 10));
});

test('count losses and gains use the inventory adjustment location account', () => {
  const p = goods(seed());
  const stockLoc = create(p.db, 'stock.location', { name: 'Shelf', usage: 'internal', company_id: 1 });
  const pick = create(stockLoc.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: stockLoc.id, move_ids: [{ product_id: p.id, qty: 6 }] });
  let db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(pick.db, read(pick.db, 'stock.picking', pick.id)).db;
  const loss = lossAccount(db);
  const adjust = create(loss.db, 'stock.location', { name: 'Inventory Adjustment', usage: 'inventory', company_id: 1, valuation_account_id: loss.id });
  db = adjust.db;
  const quant = () => search(db, 'stock.quant').find((q) => q.product_id === p.id && q.location_id === stockLoc.id);
  db = applyInventory(write(db, 'stock.quant', quant().id, { inventory_quantity: 4 }), [quant().id], { date: today() });
  const lossPick = search(db, 'stock.picking').at(-1);
  assert.equal(lossPick.location_dest_id, adjust.id);
  const stock = stockAccount(db, read(db, 'product', p.id), 'valuation', 1);
  assert.deepEqual(lines(db, layerOf(db, lossPick.id).move_id), [[loss.id, 20, 0], [stock, 0, 20]].sort());
  db = applyInventory(write(db, 'stock.quant', quant().id, { inventory_quantity: 7 }), [quant().id], { date: today() });
  const gainPick = search(db, 'stock.picking').at(-1);
  assert.equal(gainPick.location_id, adjust.id);
  assert.deepEqual(lines(db, layerOf(db, gainPick.id).move_id), [[loss.id, 0, 30], [stock, 30, 0]].sort());
});

test('a periodic product scrapped to a location with an account posts no entry', () => {
  const p = goods(seed(), { valuation: 'manual_periodic' });
  let db = receive(p.db, p.id, 3, 10);
  const loss = lossAccount(db);
  const loc = scrapLocation(loss.db);
  db = write(loc.db, 'stock.location', loc.id, { valuation_account_id: loss.id });
  const moves = search(db, 'account.move').length;
  const done = scrap(db, p.id, 1);
  assert.equal(search(done.db, 'account.move').length, moves);
});

test('the location account must not be receivable, payable or cash, and must be usable by the location company', () => {
  let db = seed();
  const loc = scrapLocation(db);
  db = loc.db;
  const receivable = search(db, 'account.account').find((a) => a.account_type === 'asset_receivable');
  assert.throws(() => write(db, 'stock.location', loc.id, { valuation_account_id: receivable.id }), /not receivable, payable, cash or credit card/);
  const branch = createCompany(db, { name: 'Loss Branch' });
  const foreign = create(branch.db, 'account.account', { code: '640900', name: 'Branch losses', account_type: 'expense', company_ids: [branch.id] });
  assert.throws(() => write(foreign.db, 'stock.location', loc.id, { valuation_account_id: foreign.id }), /belongs to another company/);
});

test('the location form shows the account on inventory locations only', () => {
  const field = models['stock.location'].fields.valuation_account_id;
  assert.equal(field.label, 'Stock Valuation Account');
  assert.equal(field.hideWhen({ usage: 'inventory' }), false);
  assert.equal(field.hideWhen({ usage: 'internal' }), true);
  assert.ok(models['stock.location'].form.groups.flat().includes('valuation_account_id'));
});

test('a scrap synced by another user carries the loss account entry', () => {
  const p = goods(seed());
  let db = receive(p.db, p.id, 4, 10);
  const loss = lossAccount(db);
  const loc = scrapLocation(loss.db);
  db = write(loc.db, 'stock.location', loc.id, { valuation_account_id: loss.id });
  const done = scrap(db, p.id, 1);
  const synced = applyDiff(db, diffDb(db, done.db), { isAdmin: false, author: 'Clerk' });
  assert.ok(lines(synced, read(synced, 'stock.scrap', done.scrap.id).move_id).some(([acc, debit]) => acc === loss.id && debit === 10));
});
