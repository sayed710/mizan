import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { journalItems } from './models/ledger.js';
import { adjustQuantity, capitalizeStock, deliver, moveValued, receive, revalue, reverseReceipt, stockAccount, valuationReport } from './models/valuation.js';
import { applyLandedCost } from './models/routes.js';
import { addDays, today } from './models/common.js';
import { applyDiff, diffDb } from './sync.js';

const CLERK = { isAdmin: false, author: 'Clerk' };
const sync = (base, next) => applyDiff(base, diffDb(base, next), CLERK);
const run = (db, model, id, label, answers) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), answers).db;
const goods = (db, vals = {}) => create(db, 'product', { name: 'Cost Lamp', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0, ...vals });
const layersOf = (db, id, company = 1) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === id && (l.company_id ?? 1) === company);
const revaluations = (db, id, company = 1) => layersOf(db, id, company).filter((l) => l.kind === 'revaluation');
const remaining = (db, id, company = 1) => Math.round(layersOf(db, id, company).reduce((s, l) => s + l.remaining_value, 0) * 100) / 100;
const balance = (db, account) => Math.round(journalItems(db).filter((l) => l.account_id === account).reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100;

test('editing the cost of an average-cost product with stock revalues it and posts the change', () => {
  const p = goods(seed());
  let db = receive(receive(p.db, p.id, 5, 10), p.id, 5, 14);
  assert.equal(read(db, 'product', p.id).cost, 12);
  const product = read(db, 'product', p.id);
  const stock = stockAccount(db, product, 'valuation', 1);
  const before = balance(db, stock);
  db = write(db, 'product', p.id, { cost: 15 });
  const [layer] = revaluations(db, p.id);
  assert.deepEqual([layer.quantity, layer.value, layer.description], [0, 30, 'Cost update from 12 to 15']);
  assert.equal(remaining(db, p.id), 150, 'ten units at the new cost');
  assert.equal(read(db, 'account.move', layer.move_id).state, 'posted');
  assert.equal(balance(db, stock) - before, 30, 'the stock account follows the stock value');
  assert.equal(valuationReport(db)[p.id].value, 150);
  assert.equal(deliver(db, p.id, 4).value, 60, 'later deliveries leave at the new cost');
});

test('editing the cost of a standard-cost product revalues the stock, and receipts after it value at the new standard', () => {
  const p = goods(seed(), { cost_method: 'standard', cost: 20 });
  let db = receive(p.db, p.id, 4, 22);
  db = write(db, 'product', p.id, { cost: 25 });
  assert.deepEqual(revaluations(db, p.id).map((l) => l.value), [20]);
  db = receive(db, p.id, 2, 30);
  assert.equal(layersOf(db, p.id).at(-1).value, 50);
  assert.equal(remaining(db, p.id), 150);
});

// Measured on a running Odoo 20 (2026-12-16): [cost, quantity, value] after each step.
test('a FIFO product costs its value per unit, and editing its cost revalues what is on hand', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = p.db;
  const step = (change, cost, qty, value) => {
    db = change(db);
    assert.ok(Math.abs(read(db, 'product', p.id).cost - cost) < 1e-9, `cost ${read(db, 'product', p.id).cost}, expected ${cost}`);
    assert.deepEqual([read(db, 'product', p.id).qty_available, remaining(db, p.id)], [qty, value]);
  };
  step((d) => receive(d, p.id, 10, 10), 10, 10, 100);
  step((d) => receive(d, p.id, 10, 20), 15, 20, 300);
  step((d) => write(d, 'product', p.id, { cost: 40 }), 40, 20, 800);
  step((d) => deliver(d, p.id, 4).db, 40, 16, 640);
  step((d) => receive(d, p.id, 5, 10), 690 / 21, 21, 690);
  step((d) => deliver(d, p.id, 16).db, 10, 5, 50);
  step((d) => deliver(d, p.id, 2).db, 10, 3, 30);
});

test('a FIFO product with nothing left keeps the cost of its last receipt', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = receive(receive(p.db, p.id, 10, 10), p.id, 10, 20);
  db = deliver(db, p.id, 4).db;
  assert.equal(read(db, 'product', p.id).cost, 16.25);
  db = deliver(db, p.id, 16).db;
  assert.deepEqual([read(db, 'product', p.id).cost, remaining(db, p.id)], [20, 0]);
  assert.equal(read(receive(db, p.id, 5, 30), 'product', p.id).cost, 30);
});

test('a FIFO cost edit between movements syncs, and is refused without its revaluation', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  const base = receive(receive(p.db, p.id, 10, 10), p.id, 10, 20);
  const edited = write(base, 'product', p.id, { cost: 40 });
  const synced = applyDiff(base, diffDb(base, edited), { isAdmin: true, author: 'Admin' });
  assert.equal(remaining(synced, p.id), 800);
  const bare = { ...base, records: { ...base.records, product: edited.records.product } };
  assert.throws(() => applyDiff(base, diffDb(base, bare), { isAdmin: true, author: 'Admin' }), /does not match/);
});

test('a cost edit without stock, or with the same cost, changes no valuation', () => {
  const p = goods(seed());
  let db = write(p.db, 'product', p.id, { cost: 99 });
  assert.equal(layersOf(db, p.id).length, 0);
  db = receive(db, p.id, 2, 10);
  const count = search(db, 'stock.valuation.layer').length;
  db = write(db, 'product', p.id, { cost: read(db, 'product', p.id).cost, name: 'Renamed' });
  assert.equal(search(db, 'stock.valuation.layer').length, count);
});

test('stock that was never valued opens at the old cost before the edit revalues it', () => {
  const p = goods(seed(), { cost_method: 'standard', cost: 120, qty_available: 6 });
  assert.equal(layersOf(p.db, p.id).length, 0);
  const next = write(p.db, 'product', p.id, { cost: 130 });
  const opening = layersOf(next, p.id).find((l) => l.opening);
  assert.equal(opening.value, 720, 'opened at the cost before the edit');
  assert.deepEqual(revaluations(next, p.id).map((l) => l.value), [60]);
  assert.equal(valuationReport(next)[p.id].value, 780);
});

test('receipts, landed costs and the Revalue button do not count as cost edits', () => {
  const p = goods(seed());
  let db = receive(p.db, p.id, 4, 10);
  db = receive(db, p.id, 4, 20);
  db = capitalizeStock(db, p.id, 8);
  assert.equal(revaluations(db, p.id).length, 0);
  const pick = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: p.id, qty: 2 }] });
  db = run(pick.db, 'stock.picking', pick.id, 'Validate');
  const lc = create(db, 'stock.landed.cost', { name: 'Freight', picking_id: pick.id, cost_lines: [{ name: 'Freight', amount: 7 }] });
  db = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  assert.equal(revaluations(db, p.id).length, 0, 'a landed cost spread on average cost is not revalued twice');
  db = revalue(db, p.id, 30);
  assert.equal(revaluations(db, p.id).length, 1, 'Revalue posts one layer');
  assert.equal(remaining(db, p.id), 300);
});

test('a periodic product is revalued without a journal entry', () => {
  const p = goods(seed(), { valuation: 'manual_periodic' });
  let db = receive(p.db, p.id, 2, 10);
  const moves = search(db, 'account.move').length;
  db = write(db, 'product', p.id, { cost: 11 });
  assert.equal(revaluations(db, p.id)[0].value, 2);
  assert.equal(revaluations(db, p.id)[0].move_id, undefined);
  assert.equal(search(db, 'account.move').length, moves);
});

test('a cost edit revalues the stock of each company that holds a shared product, in that company', () => {
  const p = goods(seed());
  const branch = createCompany(p.db, { name: 'Branch Two' });
  let db = receive(branch.db, p.id, 2, 10);
  db = receive(db, p.id, 3, 10, { company_id: branch.id });
  db = write(db, 'product', p.id, { cost: 12 });
  assert.deepEqual(revaluations(db, p.id).map((l) => l.value), [4]);
  const own = revaluations(db, p.id, branch.id);
  assert.deepEqual(own.map((l) => l.value), [6]);
  assert.equal(read(db, 'account.move', own[0].move_id).company_id, branch.id);
  assert.equal(remaining(db, p.id, branch.id), 36);
});

test('a cost edit is refused while a layer is dated after today', () => {
  const p = goods(seed());
  const db = receive(p.db, p.id, 2, 10, { date: addDays(today(), 3) });
  assert.throws(() => write(db, 'product', p.id, { cost: 20 }), /Valuation date cannot precede an existing layer/);
});

test('a synced cost edit carries its revaluation, and a later delivery replays at the new cost', () => {
  const p = goods(seed());
  let db = receive(p.db, p.id, 4, 10);
  const edited = write(db, 'product', p.id, { cost: 13 });
  db = sync(db, edited);
  assert.deepEqual(revaluations(db, p.id).map((l) => l.value), [12]);
  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: p.id, qty: 1 }] });
  db = sync(db, out.db);
  db = sync(db, run(db, 'stock.picking', out.id, 'Validate'));
  assert.equal(layersOf(db, p.id).find((l) => l.picking_id === out.id).value, -13);
});

test('a free FIFO receipt leaves a zero cost, not the cost of the units sold before it', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = receive(p.db, p.id, 2, 10);
  db = deliver(db, p.id, 2).db;
  db = receive(db, p.id, 5, 0);
  assert.equal(read(db, 'product', p.id).cost, 0);
  db = moveValued(db, [{ product_id: p.id, qty: 1 }], 1);
  assert.equal(remaining(db, p.id), 0, 'units without a price follow the free stock');
});

test('units without a price take the cost of their own company, whatever another company moved last', () => {
  for (const cost_method of ['fifo', 'average']) {
    const p = goods(seed(), { cost_method });
    const branch = createCompany(p.db, { name: 'Branch Two' });
    let db = receive(branch.db, p.id, 3, 100, { company_id: branch.id });
    db = receive(db, p.id, 4, 10);
    db = deliver(db, p.id, 1).db;
    db = moveValued(db, [{ product_id: p.id, qty: 1 }], 1, { company_id: branch.id });
    assert.equal(remaining(db, p.id, branch.id), 400, cost_method);
    setActiveCompany(branch.id);
    try {
      db = adjustQuantity(db, p.id, read(db, 'product', p.id).qty_available + 1);
    } finally {
      setActiveCompany(null);
    }
    assert.equal(remaining(db, p.id, branch.id), 500, cost_method);
    assert.equal(remaining(db, p.id), 30);
  }
});

test('a cancelled FIFO receipt is not the last receipt cost once the stock is empty', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = receive(p.db, p.id, 2, 10);
  db = receive(db, p.id, 2, 50);
  db = reverseReceipt(db, layersOf(db, p.id).at(-1).id);
  db = deliver(db, p.id, 2).db;
  assert.equal(read(db, 'product', p.id).cost, 10);
});
