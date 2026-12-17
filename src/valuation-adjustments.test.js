import { test } from 'node:test';
import assert from 'node:assert/strict';
import { models, writableModelsForApps } from './models/index.js';
import { create, read, search, setAuthor, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { accountBalance } from './models/ledger.js';
import { createCompany } from './models/company.js';
import { returnPicking } from './models/picking.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';
import { applyLandedCost } from './models/landed-costs.js';
import { stockAccount, valuationReport } from './models/valuation.js';
import { adjustReceiptValue, adjustableLines, receiptValue, valuationAdjustmentsMenu } from './models/valuation-adjustments.js';
import { unitCostHistory } from './models/unit-cost-history.js';

const press = (db, id, label, ...args) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, read(db, 'stock.picking', id), ...args).db;
const product = (db, vals = {}) => create(db, 'product', { name: 'Adjusted Widget', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', ...vals });
function transfer(db, type, moves, vals = {}) {
  const pick = create(db, 'stock.picking', { picking_type: type, state: 'draft', move_ids: moves, ...vals });
  return { id: pick.id, db: press(press(pick.db, pick.id, 'Mark as Todo'), pick.id, 'Validate') };
}
const receipt = (db, id, qty) => transfer(db, 'incoming', [{ product_id: id, qty }]);
const delivery = (db, id, qty) => transfer(db, 'outgoing', [{ product_id: id, qty }]);
const adjust = (db, pick, productId, value, more = {}) => adjustReceiptValue(db, { id: pick }, { productId, value, ...more });
const stock = (db, id) => {
  const row = valuationReport(db)[id];
  const last = unitCostHistory(db, id).at(-1);
  assert.deepEqual([last.totalQty, last.totalValue], [row.qty, row.value], 'the history ends on the stock value');
  return [row.qty, row.value];
};
const lastLayer = (db) => db.records['stock.valuation.layer'].at(-1);
const figures = (l) => [l.adjusted_qty, l.old_unit_cost, l.new_unit_cost, l.old_value, l.new_value];

for (const [method, steps] of [
  // MEASURED H1 and H2: stock value after each step.
  ['average', [300, 225, 270, 420, 357]],
  ['fifo', [300, 250, 270, 420, 366]],
]) {
  test(`MEASURED ${method}: adjusted receipts, a cost change and deliveries follow Odoo to the cent`, () => {
    const p = product(seed(), { cost_method: method });
    const first = receipt(p.db, p.id, 10);
    const second = receipt(first.db, p.id, 10);
    let db = adjust(second.db, second.id, p.id, 200);
    const seen = [stock(db, p.id)[1]];
    assert.deepEqual(figures(lastLayer(db)), [10, 10, 20, 100, 200]);
    assert.equal(lastLayer(db).description, `${read(db, 'stock.picking', second.id).name} cost update from 100 to 200`);
    db = delivery(db, p.id, 5).db;
    seen.push(stock(db, p.id)[1]);
    const old = seen[1] / 15;
    db = write(db, 'product', p.id, { cost: 18 });
    seen.push(stock(db, p.id)[1]);
    assert.deepEqual(figures(lastLayer(db)), [15, old, 18, seen[1], 270]);
    const third = receipt(db, p.id, 5);
    db = adjust(third.db, third.id, p.id, 150);
    seen.push(stock(db, p.id)[1]);
    db = delivery(db, p.id, 3).db;
    seen.push(stock(db, p.id)[1]);
    assert.deepEqual(seen, steps);

    // MEASURED H7: a receipt that came before the cost change no longer moves the stock value.
    const account = read(db, 'account.account', stockAccount(db, read(db, 'product', p.id), 'valuation', 1));
    const before = [stock(db, p.id), read(db, 'product', p.id).cost, accountBalance(db, account)];
    assert.equal(accountBalance(db, account) - accountBalance(p.db, account), steps.at(-1));
    db = adjust(db, first.id, p.id, 500);
    assert.deepEqual([stock(db, p.id), read(db, 'product', p.id).cost, accountBalance(db, account)], before);
    assert.equal(receiptValue(db, read(db, 'stock.picking', first.id), p.id).value, 500);
  });
}

test('MEASURED: the share that already left goes to expense, against the price difference account', () => {
  const p = product(seed());
  const r = receipt(p.db, p.id, 10);
  let db = delivery(r.db, p.id, 4).db;
  db = adjust(db, r.id, p.id, 200, { description: 'Late freight' });
  assert.deepEqual([stock(db, p.id), read(db, 'product', p.id).cost], [[6, 120], 20]);
  const layer = lastLayer(db);
  assert.equal(layer.description, 'Late freight');
  const lines = read(db, 'account.move', layer.move_id).line_ids.map((l) => [Number(l.debit) || 0, Number(l.credit) || 0]);
  assert.deepEqual(lines, [[60, 0], [40, 0], [0, 100]]);
  // Back to 100: the same entry the other way round; the current value is the last one given.
  db = adjust(db, r.id, p.id, 100);
  assert.deepEqual([stock(db, p.id), read(db, 'product', p.id).cost], [[6, 60], 10]);
  assert.deepEqual(figures(lastLayer(db)), [10, 20, 10, 200, 100]);
  db = adjust(db, r.id, p.id, 0);
  assert.deepEqual(stock(db, p.id), [6, 0]);
});

test('landed costs stay beside an adjusted value, and a vendor return takes the adjusted value out', () => {
  const p = product(seed(), { cost_method: 'fifo' });
  const r = receipt(p.db, p.id, 10);
  const expense = search(r.db, 'account.account').find((a) => a.account_type === 'expense');
  const lc = create(r.db, 'stock.landed.cost', { picking_ids: [r.id], cost_lines: [{ name: 'Freight', amount: 20, account_id: expense.id, split_method: 'quantity' }] });
  let db = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  assert.equal(receiptValue(db, read(db, 'stock.picking', r.id), p.id).value, 100);
  db = adjust(db, r.id, p.id, 150);
  assert.deepEqual(stock(db, p.id), [10, 170]);
  const back = returnPicking(db, read(db, 'stock.picking', r.id));
  db = write(back.db, 'stock.picking', back.id, { move_ids: read(back.db, 'stock.picking', back.id).move_ids.map((m) => ({ ...m, qty: 10, quantity: 10 })) });
  if (read(db, 'stock.picking', back.id).state === 'draft') db = press(db, back.id, 'Mark as Todo');
  db = press(db, back.id, 'Validate');
  assert.deepEqual(stock(db, p.id), [0, 0]);
});

test('lot-valued products are adjusted per lot and periodic products write no entry', () => {
  const p = product(seed(), { tracking: 'lot', lot_valuated: true });
  const r = transfer(p.db, 'incoming', [{ product_id: p.id, qty: 4, lot_name: 'A' }, { product_id: p.id, qty: 6, lot_name: 'B' }]);
  const pick = read(r.db, 'stock.picking', r.id);
  assert.deepEqual(adjustableLines(r.db, pick).map((l) => [l.quantity, l.value]), [[4, 40], [6, 60]]);
  assert.throws(() => adjust(r.db, r.id, p.id, 80), /Select a lot/);
  const lot = search(r.db, 'stock.lot').find((l) => l.product_id === p.id && l.name === 'A');
  const db = adjust(r.db, r.id, p.id, 80, { lotId: lot.id });
  assert.equal(read(db, 'stock.lot', lot.id).cost, 20);
  assert.deepEqual(stock(db, p.id), [10, 140]);

  const periodic = product(seed(), { valuation: 'manual_periodic' });
  const got = receipt(periodic.db, periodic.id, 10);
  const after = adjust(got.db, got.id, periodic.id, 200);
  assert.deepEqual(stock(after, periodic.id), [10, 200]);
  assert.equal(after.records['account.move'].length, got.db.records['account.move'].length);
});

test('refused: standard cost, bad values, deliveries, open transfers, unknown products and another company', () => {
  const p = product(seed());
  const r = receipt(p.db, p.id, 10);
  for (const [value, error] of [[-1, /cannot be negative/], ['', /valid number/], ['x', /valid number/], [100, /different/]]) assert.throws(() => adjust(r.db, r.id, p.id, value), error);
  assert.throws(() => adjust(r.db, 999, p.id, 5), /not found/);
  assert.throws(() => adjust(r.db, r.id, 999, 5), /Select a product/);
  const out = delivery(r.db, p.id, 2);
  assert.throws(() => adjust(out.db, out.id, p.id, 5), /Only validated receipts/);
  const open = create(r.db, 'stock.picking', { picking_type: 'incoming', state: 'draft', move_ids: [{ product_id: p.id, qty: 1 }] });
  assert.throws(() => adjust(open.db, open.id, p.id, 5), /Only validated receipts/);
  const std = product(seed(), { cost_method: 'standard' });
  const got = receipt(std.db, std.id, 3);
  assert.throws(() => adjust(got.db, got.id, std.id, 5), /Standard cost/);
  const button = models['stock.picking'].form.buttons.find((b) => b.label === 'Adjust Valuation');
  const seller = { login: 's', isAdmin: false, apps: ['sales'] };
  assert.equal(button.when(read(got.db, 'stock.picking', got.id), got.db, null), false);
  assert.equal(button.when(read(r.db, 'stock.picking', r.id), r.db, null), true);
  assert.equal(button.when(read(r.db, 'stock.picking', r.id), r.db, seller), false);
});

test('the window changes only the lines that got a new value', () => {
  const a = product(seed());
  const b = product(a.db, { name: 'Other' });
  const r = transfer(b.db, 'incoming', [{ product_id: a.id, qty: 5 }, { product_id: b.id, qty: 5 }]);
  const button = models['stock.picking'].form.buttons.find((x) => x.label === 'Adjust Valuation');
  const rec = read(r.db, 'stock.picking', r.id);
  const lines = button.wizard(r.db, rec).fields[0].default;
  assert.throws(() => button.run(r.db, rec, { lines }), /different/);
  const { db } = button.run(r.db, rec, { lines: [lines[0], { ...lines[1], new_value: 75 }], description: '' });
  assert.deepEqual([stock(db, a.id), stock(db, b.id)], [[5, 50], [5, 75]]);
  assert.equal(search(db, 'stock.valuation.layer').filter(valuationAdjustmentsMenu.domain).length, 1);
});

test('the server repeats adjustments and cost changes, names the user itself and refuses changed figures', () => {
  const p = product(seed());
  const r = receipt(p.db, p.id, 10);
  const base = delivery(r.db, p.id, 4).db;
  const clerk = { isAdmin: false, author: 'Server Name', login: 'clerk', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) };
  const sync = (next, ctx = clerk) => applyDiff(base, diffDb(base, next), ctx);
  let next;
  setAuthor('Somebody Else');
  try {
    next = write(adjust(base, r.id, p.id, 200), 'product', p.id, { cost: 30 });
  } finally { setAuthor('Admin'); }
  const synced = sync(next);
  const rows = synced.records['stock.valuation.layer'].filter(valuationAdjustmentsMenu.domain);
  assert.deepEqual(rows.map((l) => [l.done_by, l.old_value, l.new_value]), [['Server Name', 100, 200], ['Server Name', 120, 180]]);

  // A receipt validated and adjusted before the same sync.
  const more = receipt(base, p.id, 5);
  assert.deepEqual(stock(sync(adjust(more.db, more.id, p.id, 80)), p.id), [11, 140]);

  const tamper = (vals, pickLayer = (l) => l.value_adjustment) => ({ ...next, records: { ...next.records, 'stock.valuation.layer': next.records['stock.valuation.layer'].map((l) => (pickLayer(l) ? { ...l, ...vals } : l)) } });
  for (const vals of [{ new_value: 300 }, { old_value: 1 }, { adjusted_qty: 99 }, { value: 100 }, { value_adjustment: false }]) assert.throws(() => sync(tamper(vals)), JSON.stringify(vals));
  assert.throws(() => sync(tamper({ old_unit_cost: 1 }, (l) => l.kind === 'revaluation')), /does not match/);
  assert.throws(() => sync(next, { ...clerk, allowed: writableModelsForApps(['sales']) }));
  const edited = { ...synced, records: { ...synced.records, 'stock.valuation.layer': synced.records['stock.valuation.layer'].map((l) => (l.value_adjustment ? { ...l, done_by: 'Other' } : l)) } };
  assert.throws(() => applyDiff(synced, diffDb(synced, edited), clerk), /cannot be changed/);
});

test('a receipt with a landed discount cannot take the stock value below zero, and two lines of a product stay positive', () => {
  const p = product(seed(), { cost_method: 'fifo' });
  const r = receipt(p.db, p.id, 10);
  const expense = search(r.db, 'account.account').find((a) => a.account_type === 'expense');
  const lc = create(r.db, 'stock.landed.cost', { picking_ids: [r.id], cost_lines: [{ name: 'Rebate', amount: -20, account_id: expense.id, split_method: 'quantity' }] });
  const db = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  assert.throws(() => adjust(db, r.id, p.id, 0), /stock value negative/);
  assert.deepEqual(stock(adjust(db, r.id, p.id, 20), p.id), [10, 0]);

  const two = transfer(p.db, 'incoming', [{ product_id: p.id, qty: 10, price_unit: 10 }, { product_id: p.id, qty: 10, price_unit: 1 }]);
  const uneven = { ...two.db, records: { ...two.db.records, 'stock.valuation.layer': two.db.records['stock.valuation.layer'].map((l) => (l.id === lastLayer(two.db).id ? { ...l, value: 10, unit_cost: 1, remaining_value: 10 } : l)) } };
  const after = adjust(uneven, two.id, p.id, 11);
  const left = after.records['stock.valuation.layer'].filter((l) => l.product_id === p.id && l.remaining_qty > 0).map((l) => l.remaining_value);
  assert.deepEqual(left, [10, 1]);
});

test('sync: a value change no operation explains is refused, a cost change without history figures is accepted', () => {
  const p = product(seed());
  const base = receipt(p.db, p.id, 10).db;
  const clerk = { isAdmin: false, author: 'A', login: 'clerk', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) };
  const forge = (vals) => create(base, 'stock.valuation.layer', { company_id: 1, product_id: p.id, quantity: 0, unit_cost: 0, value: 0, ...vals }).db;
  for (const vals of [{ kind: 'landed', new_value: 900, old_value: 100 }, { kind: 'landed' }, { kind: 'revaluation', new_value: 900 }]) assert.throws(() => applyDiff(base, diffDb(base, forge(vals)), clerk), /does not match/, JSON.stringify(vals));

  const next = write(base, 'product', p.id, { cost: 30 });
  const keys = ['adjusted_qty', 'old_unit_cost', 'new_unit_cost', 'old_value', 'new_value', 'done_by'];
  const old = { ...next, records: { ...next.records, 'stock.valuation.layer': next.records['stock.valuation.layer'].map((l) => Object.fromEntries(Object.entries(l).filter(([key]) => !keys.includes(key)))) } };
  assert.deepEqual(stock(applyDiff(base, diffDb(base, old), clerk), p.id), [10, 300]);
});

test('a corrected receipt can be adjusted, in one sync too; an adjusted one cannot be corrected', () => {
  const p = product(seed());
  const r = receipt(p.db, p.id, 10);
  const correct = (db, qty) => correctDoneQuantities(db, read(db, 'stock.picking', r.id), [qty]);
  for (const [qty, at10] of [[12, 120], [6, 60]]) {
    const corrected = correct(r.db, qty);
    assert.deepEqual(stock(corrected, p.id), [qty, at10]);
    const next = adjust(corrected, r.id, p.id, 240);
    assert.deepEqual(stock(next, p.id), [qty, 240]);
    assert.deepEqual([lastLayer(next).adjusted_qty, lastLayer(next).new_unit_cost], [qty, 240 / qty]);
    const synced = applyDiff(r.db, diffDb(r.db, next), { isAdmin: false, author: 'A', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) });
    assert.deepEqual(stock(synced, p.id), [qty, 240]);
    assert.throws(() => correct(next, 10), /adjusted value/);
  }
});

test('a user of one company cannot adjust a receipt of another', () => {
  const p = product(seed());
  const branch = createCompany(p.db, { name: 'Branch' });
  const r = transfer(branch.db, 'incoming', [{ product_id: p.id, qty: 10 }], { company_id: branch.id });
  const next = adjust(r.db, r.id, p.id, 200);
  assert.throws(() => applyDiff(r.db, diffDb(r.db, next), { isAdmin: false, author: 'A', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) }), /compan/i);
});
