import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { journalItems } from './models/ledger.js';
import { deliver, receive, reverseReceipt, stockAccount, valuationReport } from './models/valuation.js';
import { applyDiff, diffDb } from './sync.js';

const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false, author: 'Clerk' });
const goods = (db, vals = {}) => create(db, 'product', { name: 'Method Lamp', type: 'goods', cost: 10, valuation: 'real_time', qty_available: 0, ...vals });
const layersOf = (db, id, company = 1) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === id && (l.company_id ?? 1) === company);
const corrections = (db, id, company = 1) => layersOf(db, id, company).filter((l) => l.kind === 'revaluation');
const money = (n) => Math.round(n * 100) / 100;
const remaining = (db, id, company = 1) => money(layersOf(db, id, company).reduce((s, l) => s + l.remaining_value, 0));
const balance = (db, account) => money(journalItems(db).filter((l) => l.account_id === account).reduce((s, l) => s + l.debit - l.credit, 0));

/** Ten at 10, ten at 20, five delivered. */
function history(method, vals = {}) {
  const p = goods(seed(), { cost_method: method, ...vals });
  const db = deliver(receive(receive(p.db, p.id, 10, 10), p.id, 10, 20), p.id, 5).db;
  return { db, id: p.id };
}

test('FIFO to average cost: the stock is valued again at the replayed average and the difference is posted', () => {
  let { db, id } = history('fifo');
  assert.equal(remaining(db, id), 250, 'FIFO took the five cheapest');
  const stock = stockAccount(db, read(db, 'product', id), 'valuation', 1);
  const before = balance(db, stock);
  db = write(db, 'product', id, { cost_method: 'average' });
  assert.equal(remaining(db, id), 225, 'fifteen at the average of 15');
  assert.equal(read(db, 'product', id).cost, 15);
  const [layer] = corrections(db, id);
  assert.deepEqual([layer.value, layer.description], [-25, 'Costing method changed from fifo to average']);
  assert.equal(balance(db, stock) - before, -25);
  assert.equal(deliver(db, id, 3).value, 45);
});

test('average cost to FIFO: the receipts still on hand are rebuilt in order', () => {
  let { db, id } = history('average');
  assert.equal(remaining(db, id), 225);
  db = write(db, 'product', id, { cost_method: 'fifo' });
  assert.equal(remaining(db, id), 250);
  const open = layersOf(db, id).filter((l) => l.remaining_qty > 0).map((l) => [l.remaining_qty, l.remaining_value]);
  assert.deepEqual(open, [[5, 50], [10, 200]]);
  assert.equal(corrections(db, id)[0].value, 25);
  assert.equal(deliver(db, id, 6).value, 70, 'five at 10, then one at 20');
});

test('FIFO or average cost to standard keeps the stock value and sets the standard price from it', () => {
  let { db, id } = history('fifo');
  db = write(db, 'product', id, { cost_method: 'standard' });
  assert.equal(corrections(db, id).length, 0);
  assert.equal(money(read(db, 'product', id).cost), 16.67);
  ({ db, id } = history('average'));
  db = write(db, 'product', id, { cost_method: 'standard' });
  assert.equal(corrections(db, id).length, 0);
  assert.equal(read(db, 'product', id).cost, 15);
  assert.equal(remaining(db, id), 225);
});

test('standard to average cost replays the history: receipts at standard, a cost edit since', () => {
  const p = goods(seed(), { cost_method: 'standard', cost: 10 });
  let db = receive(p.db, p.id, 4, 12);
  db = write(db, 'product', p.id, { cost: 11 });
  db = write(db, 'product', p.id, { cost_method: 'average' });
  assert.equal(remaining(db, p.id), 44);
  assert.equal(read(db, 'product', p.id).cost, 11);
});

test('a category costing method change corrects the products that follow it, not those with their own method', () => {
  let db = seed();
  const lamps = create(db, 'product.category', { name: 'Lamps', property_cost_method: 'fifo' });
  const inherits = goods(lamps.db, { categ_id: lamps.id, cost_method: null });
  const own = goods(inherits.db, { name: 'Own method', categ_id: lamps.id, cost_method: 'fifo' });
  db = own.db;
  for (const id of [inherits.id, own.id]) db = deliver(receive(receive(db, id, 10, 10), id, 10, 20), id, 5).db;
  db = write(db, 'product.category', lamps.id, { property_cost_method: 'average' });
  assert.equal(remaining(db, inherits.id), 225);
  assert.equal(remaining(db, own.id), 250, 'a product with its own method is left alone');
});

test('moving a product to a category with another costing method corrects its stock', () => {
  let db = seed();
  const avco = create(db, 'product.category', { name: 'Average goods', property_cost_method: 'average' });
  const p = goods(avco.db, { cost_method: 'fifo' });
  db = deliver(receive(receive(p.db, p.id, 10, 10), p.id, 10, 20), p.id, 5).db;
  db = write(db, 'product', p.id, { cost_method: null, categ_id: avco.id });
  assert.equal(remaining(db, p.id), 225);
});

test('a costing method change without stock posts nothing', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = deliver(receive(p.db, p.id, 2, 10), p.id, 2).db;
  const count = search(db, 'stock.valuation.layer').length;
  db = write(db, 'product', p.id, { cost_method: 'average' });
  assert.equal(search(db, 'stock.valuation.layer').length, count);
});

test('a cancelled receipt leaves the FIFO rebuild with the receipts that stayed', () => {
  const p = goods(seed(), { cost_method: 'average' });
  let db = receive(receive(p.db, p.id, 3, 10), p.id, 3, 30);
  const second = layersOf(db, p.id).at(-1);
  db = reverseReceipt(db, second.id, { reference: 'cancel' });
  db = receive(db, p.id, 2, 15);
  db = write(db, 'product', p.id, { cost_method: 'fifo' });
  assert.deepEqual(layersOf(db, p.id).filter((l) => l.remaining_qty > 0).map((l) => l.remaining_value), [30, 30]);
});

test('the correction is made in each company that holds the stock', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  const branch = createCompany(p.db, { name: 'Branch Method' });
  let db = receive(receive(branch.db, p.id, 2, 10, { company_id: branch.id }), p.id, 2, 30, { company_id: branch.id });
  db = deliver(db, p.id, 1, { company_id: branch.id }).db;
  db = write(db, 'product', p.id, { cost_method: 'average' });
  assert.equal(remaining(db, p.id, branch.id), 60, 'three left at the average of 20');
  assert.equal(corrections(db, p.id, branch.id)[0].value, -10);
  assert.equal(corrections(db, p.id, 1).length, 0);
  assert.equal(valuationReport(db, { companyId: branch.id })[p.id].value, 60);
});

test('a synced costing method change carries its correction, and a later receipt replays on the new method', () => {
  let { db, id } = history('fifo');
  db = sync(db, write(db, 'product', id, { cost_method: 'average' }));
  assert.equal(remaining(db, id), 225);
  const pick = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: id, qty: 5 }] });
  db = sync(db, pick.db);
  db = sync(db, run(db, 'stock.picking', pick.id, 'Validate'));
  assert.equal(read(db, 'stock.picking', pick.id).state, 'done');
});
