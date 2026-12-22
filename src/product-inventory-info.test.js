// Product notes on transfers, responsible and the adjustment location, as measured on Odoo 20 (product 100, I1-I3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { models, writableModelsForApps } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { createCompany } from './models/company.js';
import { lineNote } from './models/product-inventory-info.js';
import { applyInventory, ensureQuants } from './models/quant.js';
import { deliverySlip, pickingOperations } from './models/stock-print.js';
import { accountBalance } from './models/ledger.js';

const notes = { description_pickingin: 'Check the seal', description_pickingout: 'This side up', description_picking: 'Use the trolley' };
const product = (db, vals = {}) => create(db, 'product', { name: 'Noted', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', ...vals });
const clerk = { isAdmin: false, author: 'Clerk', login: 'clerk', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) };
const place = (db, vals) => create(db, 'stock.location', { usage: 'inventory', ...vals });

test('MEASURED: a line shows the note of its kind of transfer, on screen and on the printed documents', () => {
  const p = product(seed(), notes);
  const other = product(p.db, { name: 'Plain' });
  const columns = models['stock.picking'].fields.move_ids;
  for (const [picking_type, note] of [['incoming', 'Check the seal'], ['outgoing', 'This side up'], ['internal', 'Use the trolley']]) {
    const made = create(other.db, 'stock.picking', { picking_type, state: 'ready', move_ids: [{ product_id: p.id, qty: 1 }, { product_id: other.id, qty: 1 }] });
    const picking = read(made.db, 'stock.picking', made.id);
    assert.deepEqual(picking.move_ids.map((l) => lineNote(made.db, picking, l)), [note, '']);
    const shown = columns.columnsFor(picking, made.db).find(([key]) => key === 'description')[1];
    assert.equal(shown.compute(picking.move_ids[0], made.db, picking), note);
    assert.equal('description' in picking.move_ids[0], false);
    assert.deepEqual(pickingOperations(made.db, picking).products.map((r) => r.note), [note, '']);
    assert.equal(deliverySlip(made.db, picking).rows[0].note, note);
    // The note is the product's: a later change shows on transfers that exist already.
    const changed = write(made.db, 'product', p.id, Object.fromEntries(Object.keys(notes).map((k) => [k, 'New text'])));
    assert.equal(lineNote(changed, picking, picking.move_ids[0]), 'New text');
    const plain = { ...picking, move_ids: [picking.move_ids[1]] };
    assert.equal(columns.columnsFor(plain, made.db).some(([key]) => key === 'description'), false);
  }
});

/** Count a product to `quantity`, as a user who is not an administrator, through sync. */
function count(db, id, quantity) {
  const ready = ensureQuants(db, [id]);
  const q = search(ready, 'stock.quant').find((r) => r.product_id === id);
  const next = applyInventory(write(ready, 'stock.quant', q.id, { inventory_quantity: quantity }), [q.id]);
  const out = applyDiff(db, diffDb(db, next), clerk);
  return { db: out, move: search(out, 'stock.picking').at(-1) };
}

test('MEASURED: counts up and down use the product\'s own adjustment location and its loss account', () => {
  // The company's own adjustment location is there from its first count.
  const first = product(seed(), { name: 'First' });
  const base = count(first.db, first.id, 1).db;
  const expense = search(base, 'account.account').filter((a) => a.account_type === 'expense').at(-1);
  const own = place(base, { name: 'Breakage', valuation_account_id: expense.id });
  const p = product(own.db, { property_stock_inventory: own.id });
  const plain = product(p.db, { name: 'Plain' });
  const before = accountBalance(plain.db, expense);
  const up = count(plain.db, p.id, 10);
  assert.equal(up.move.location_id, own.id);
  assert.equal(Math.abs(accountBalance(up.db, expense) - before), 100);
  const down = count(up.db, p.id, 4);
  assert.equal(down.move.location_dest_id, own.id);
  assert.equal(Math.abs(accountBalance(down.db, expense) - before), 40);
  const usual = count(down.db, plain.id, 3);
  assert.notEqual(usual.move.location_id, own.id);
  // An archived location gives way to the company's.
  const archived = write(usual.db, 'stock.location', own.id, { active: false });
  assert.notEqual(count(archived, p.id, 5).move.location_id, own.id);
});

test('the adjustment location must be an active loss location of the product\'s company', () => {
  const base = seed();
  const internal = search(base, 'stock.location').find((l) => l.usage === 'internal');
  assert.throws(() => product(base, { property_stock_inventory: internal.id }), /inventory loss location/);
  const branch = createCompany(base, { name: 'Branch' });
  const far = place(branch.db, { name: 'Far loss', company_id: branch.id });
  assert.throws(() => product(far.db, { company_id: 1, property_stock_inventory: far.id }), /inventory loss location/);
  // A product shared by both companies keeps this one's own location when it is counted here.
  const shared = product(far.db, { property_stock_inventory: far.id });
  assert.notEqual(count(shared.db, shared.id, 2).move.location_id, far.id);
});

test('a product form has the Inventory tab for goods only', () => {
  const tab = models.product.form.tabs.find((t) => t.label === 'Inventory');
  assert.equal(tab.when({ type: 'goods' }), true);
  assert.equal(tab.when({ type: 'service' }), false);
});
