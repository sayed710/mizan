import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { createCompany } from './models/company.js';
import { journalItems } from './models/ledger.js';
import { applyCount, deliver, receive, reverseReceipt, startCount, stockAccount } from './models/valuation.js';
import { applyInventory, updateProductQuantity } from './models/quant.js';
import { applyLandedCost } from './models/routes.js';
import { applyDiff, diffDb } from './sync.js';

const CLERK = { isAdmin: false, author: 'Clerk' };
const ADMIN = { isAdmin: true, author: 'Admin' };
const STOCK = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const sync = (base, next, who = CLERK) => applyDiff(base, diffDb(base, next), who);
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const goods = (db, vals = {}) => create(db, 'product', { name: 'Review Lamp', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0, ...vals });
const layersOf = (db, id, company = 1) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === id && (l.company_id ?? 1) === company);
const money = (n) => Math.round(n * 100) / 100;
const remaining = (db, id, company = 1) => money(layersOf(db, id, company).reduce((s, l) => s + l.remaining_value, 0));
const revaluations = (db, id, company = 1) => layersOf(db, id, company).filter((l) => l.kind === 'revaluation').map((l) => l.value);
const balance = (db, account) => money(journalItems(db).filter((l) => l.account_id === account).reduce((s, l) => s + l.debit - l.credit, 0));
const transfer = (db, productId, qty, picking_type = 'incoming') => create(db, 'stock.picking', { picking_type, state: 'ready', move_ids: [{ product_id: productId, qty }] });
const receiptOf = (db, poId) => search(db, 'stock.picking').find((p) => p.purchase_id === poId && p.state !== 'done');
const withoutNew = (base, next, model, keep) => ({ ...next, records: { ...next.records, [model]: next.records[model].filter((r) => read(base, model, r.id) || keep(r)) } });

function purchase(db, lines) {
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: lines.map((l) => ({ tax: 0, ...l })) });
  return { db: run(po.db, 'purchase.order', po.id, 'Confirm Order'), id: po.id };
}

test('1: switching the costing method there and back restores the stock value', () => {
  for (const [start, other, value] of [['fifo', 'average', 250], ['average', 'fifo', 225]]) {
    const p = goods(seed(), { cost_method: start });
    let db = deliver(receive(receive(p.db, p.id, 10, 10), p.id, 10, 20), p.id, 5).db;
    db = write(db, 'product', p.id, { cost_method: other });
    db = write(db, 'product', p.id, { cost_method: start });
    assert.equal(remaining(db, p.id), value);
  }
});

test('1: a cost edit between two method changes is kept by the replay', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = deliver(receive(receive(p.db, p.id, 10, 10), p.id, 10, 20), p.id, 5).db;
  db = write(db, 'product', p.id, { cost_method: 'average' });
  db = write(db, 'product', p.id, { cost: 20 });
  db = write(db, 'product', p.id, { cost_method: 'fifo' });
  assert.equal(remaining(db, p.id), 300);
});

test('2: a cancelled receipt leaves the average with its own value, not the blended one', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  let db = receive(receive(p.db, p.id, 3, 10), p.id, 3, 30);
  db = reverseReceipt(db, layersOf(db, p.id).at(-1).id, { reference: 'cancel' });
  db = write(db, 'product', p.id, { cost_method: 'average' });
  assert.equal(remaining(db, p.id), 30);
  assert.deepEqual(revaluations(db, p.id), []);
});

test('3: FIFO keeps a landed cost on the receipt it was booked for', () => {
  const p = goods(seed());
  let db = receive(p.db, p.id, 4, 10);
  const pick = transfer(db, p.id, 4);
  db = run(pick.db, 'stock.picking', pick.id, 'Validate');
  const lc = create(db, 'stock.landed.cost', { name: 'Freight', picking_id: pick.id, cost_lines: [{ name: 'Freight', amount: 8 }] });
  db = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  db = write(db, 'product', p.id, { cost_method: 'fifo' });
  assert.equal(deliver(db, p.id, 4).value, 40, 'the older receipt carries no freight');
});

test('4: freight of one company leaves the stock of another alone', () => {
  const p = goods(seed());
  const branch = createCompany(p.db, { name: 'Freight Branch' });
  let db = receive(branch.db, p.id, 5, 10, { company_id: branch.id });
  const pick = transfer(db, p.id, 4);
  db = run(pick.db, 'stock.picking', pick.id, 'Validate');
  const lc = create(db, 'stock.landed.cost', { name: 'Freight', picking_id: pick.id, cost_lines: [{ name: 'Freight', amount: 8 }] });
  db = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  assert.equal(remaining(db, p.id, branch.id), 50);
  assert.deepEqual(revaluations(db, p.id, branch.id), []);
  assert.equal(remaining(db, p.id), 48);
});

test('5: units out on rent are valued with the rest', () => {
  for (const rented of [4, 10]) {
    const p = goods(seed(), { cost_method: 'standard' });
    let db = receive(p.db, p.id, 10, 10);
    const rental = create(db, 'sale.rental', { product_id: p.id, partner_id: 2, qty: rented, state: 'reserved' });
    db = run(rental.db, 'sale.rental', rental.id, 'Pickup');
    assert.equal(read(db, 'product', p.id).qty_rented, rented);
    db = write(db, 'product', p.id, { cost: 12 });
    assert.equal(remaining(db, p.id), 120);
    db = write(db, 'product', p.id, { cost_method: 'average' });
    assert.equal(remaining(db, p.id), 120);
    if (rented === 4) assert.equal(deliver(db, p.id, 6).value, 72, 'the rented units keep their value');
  }
});

test('6: FIFO to standard gives every company the one shared price', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  const branch = createCompany(p.db, { name: 'Price Branch' });
  let db = receive(receive(branch.db, p.id, 10, 10), p.id, 10, 20, { company_id: branch.id });
  db = write(db, 'product', p.id, { cost_method: 'standard' });
  assert.equal(read(db, 'product', p.id).cost, 15);
  assert.deepEqual([remaining(db, p.id), remaining(db, p.id, branch.id)], [150, 150]);
  assert.deepEqual([revaluations(db, p.id), revaluations(db, p.id, branch.id)], [[50], [-50]]);
  db = deliver(db, p.id, 4).db;
  assert.equal(remaining(db, p.id), 90);
});

test('7: a synced cost or method edit without its revaluation is refused', () => {
  const p = goods(seed());
  const db = receive(p.db, p.id, 4, 10);
  for (const vals of [{ cost: 13 }, { cost_method: 'fifo', cost: 99 }]) {
    const next = write(db, 'product', p.id, vals);
    assert.ok(sync(db, next), 'the full edit is accepted');
  }
  const cost = write(db, 'product', p.id, { cost: 13 });
  const bare = { ...db, records: { ...db.records, product: cost.records.product } };
  assert.throws(() => sync(db, bare), /stock revaluation of .* does not match/);
  const entry = layersOf(cost, p.id).at(-1).move_id;
  const forged = { ...cost, records: { ...cost.records, 'account.move': cost.records['account.move'].map((m) => (m.id === entry ? { ...m, line_ids: m.line_ids.map((l) => ({ ...l, debit: l.debit * 2, credit: l.credit * 2 })) } : m)) } };
  assert.throws(() => sync(db, forged), /does not match/);
});

test('7: a method edit of a category without its correction is refused', () => {
  const cat = create(seed(), 'product.category', { name: 'Reviewed', property_cost_method: 'fifo' });
  const p = goods(cat.db, { categ_id: cat.id, cost_method: null });
  const db = deliver(receive(receive(p.db, p.id, 10, 10), p.id, 10, 20), p.id, 5).db;
  const next = write(db, 'product.category', cat.id, { property_cost_method: 'average' });
  assert.equal(remaining(sync(db, next), p.id), 225);
  const bare = { ...db, records: { ...db.records, 'product.category': next.records['product.category'] } };
  assert.throws(() => sync(db, bare), /stock revaluation of .* does not match/);
});

test('7: a user of one company cannot change a cost that another company holds stock at', () => {
  const p = goods(seed());
  const branch = createCompany(p.db, { name: 'Hidden Branch' });
  const db = receive(receive(branch.db, p.id, 2, 10), p.id, 3, 10, { company_id: branch.id });
  const seen = { ...db, records: { ...db.records, ...Object.fromEntries(['stock.valuation.layer', 'stock.quant'].map((m) => [m, db.records[m].filter((r) => (r.company_id ?? 1) === 1)])) } };
  const next = write(seen, 'product', p.id, { cost: 12 });
  assert.throws(() => applyDiff(db, diffDb(seen, next), { ...CLERK, companies: new Set([1]) }), /in another company must be revalued too/);
});

test('8: an Inventory user edits a cost and validates a receipt without access to entries, and cannot post anything else', () => {
  const p = goods(seed());
  let db = receive(p.db, p.id, 4, 10);
  assert.equal(STOCK.allowed.has('account.move'), false);
  db = sync(db, write(db, 'product', p.id, { cost: 13 }), STOCK);
  assert.deepEqual(revaluations(db, p.id), [12]);
  const pick = transfer(db, p.id, 2);
  db = sync(db, pick.db, STOCK);
  db = sync(db, run(db, 'stock.picking', pick.id, 'Validate'), STOCK);
  assert.equal(read(db, 'account.move', layersOf(db, p.id).at(-1).move_id).state, 'posted');
  const extra = create(write(db, 'product', p.id, { cost: 15 }), 'account.move', { move_type: 'entry', state: 'draft' });
  assert.throws(() => sync(db, extra.db, STOCK), /No access to account.move/);
  assert.throws(() => applyDiff(db, { upserts: {}, deletes: { 'account.move': [layersOf(db, p.id).at(-1).move_id] } }, STOCK), /No access to account.move/);
  const taxed = write(db, 'product', p.id, { cost: 15 });
  const entry = layersOf(taxed, p.id).at(-1).move_id;
  const forged = { ...taxed, records: { ...taxed.records, 'account.move': taxed.records['account.move'].map((m) => (m.id === entry ? { ...m, line_ids: m.line_ids.map((l) => ({ ...l, tax_ids: [1] })) } : m)) } };
  assert.throws(() => sync(db, forged, STOCK), /does not match/);
});

test('8: an Inventory user cannot change anything else on the entries their stock moves book', () => {
  const p = goods(seed());
  const db = receive(p.db, p.id, 4, 10);
  const pick = transfer(db, p.id, 2);
  const ready = sync(db, pick.db, STOCK);
  const next = run(ready, 'stock.picking', pick.id, 'Validate');
  const entry = layersOf(next, p.id).at(-1).move_id;
  const forge = (change) => ({ ...next, records: { ...next.records, 'account.move': next.records['account.move'].map((m) => (m.id === entry ? change(m) : m)) } });
  assert.equal(read(sync(ready, next, STOCK), 'account.move', entry).state, 'posted');
  for (const change of [
    (m) => ({ ...m, ref: 'Forged' }), (m) => ({ ...m, narration: 'Forged' }), (m) => ({ ...m, partner_id: 2 }), (m) => ({ ...m, invoice_date: '2020-01-01' }),
    (m) => ({ ...m, line_ids: m.line_ids.map((l) => ({ ...l, analytic_distribution: { 1: 100 } })) }),
    (m) => ({ ...m, line_ids: m.line_ids.map((l) => ({ ...l, name: 'Forged' })) }),
  ]) assert.throws(() => sync(ready, forge(change), STOCK), /does not match|No access/, String(change));
  const counted = updateProductQuantity(ready, p.id, 3);
  assert.equal(read(sync(ready, counted, STOCK), 'account.move', layersOf(counted, p.id).at(-1).move_id).state, 'posted');
});

test('9: a receipt and a bill at another price sync together in either order', () => {
  const p = goods(seed());
  const po = purchase(p.db, [{ product_id: p.id, qty: 5, price_unit: 20 }]);
  const base = sync(p.db, po.db, ADMIN);
  const bill = (db) => {
    const made = create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, purchase_id: po.id, invoice_date: new Date().toISOString().slice(0, 10), invoice_line_ids: [{ product_id: p.id, name: 'Lamp', qty: 5, price_unit: 26, tax: 0, purchase_line_id: read(db, 'purchase.order', po.id).order_line[0].id }] });
    return run(made.db, 'account.move', made.id, 'Confirm');
  };
  const receipt = (db) => run(db, 'stock.picking', receiptOf(db, po.id).id, 'Validate');
  for (const [next, value] of [[bill(receipt(base)), 100], [receipt(bill(base)), 130]]) {
    const synced = sync(base, next, ADMIN);
    assert.equal(layersOf(synced, p.id).find((l) => l.picking_id).value, value);
  }
});

test('10: only Accounting users choose the loss account of a location', () => {
  const account = create(seed(), 'account.account', { code: '640210', name: 'Losses', account_type: 'expense' });
  const loc = create(account.db, 'stock.location', { name: 'Losses', usage: 'inventory', company_id: 1 });
  const chosen = write(loc.db, 'stock.location', loc.id, { valuation_account_id: account.id });
  assert.throws(() => sync(loc.db, chosen, STOCK), /Only Accounting users can change the stock valuation account/);
  assert.throws(() => sync(chosen, write(chosen, 'stock.location', loc.id, { valuation_account_id: null }), STOCK), /Only Accounting users/);
  assert.ok(sync(chosen, write(chosen, 'stock.location', loc.id, { name: 'Renamed' }), STOCK));
  const books = { ...STOCK, apps: ['inventory', 'accounting'], allowed: writableModelsForApps(['inventory', 'accounting']), readOnly: null };
  assert.equal(read(sync(loc.db, chosen, books), 'stock.location', loc.id).valuation_account_id, account.id);
});

test('11: received quantities follow their own order line when the lines are reordered', () => {
  const p = goods(seed(), { cost_method: 'fifo' });
  const po = purchase(p.db, [{ product_id: p.id, qty: 2, price_unit: 10 }, { product_id: p.id, qty: 2, price_unit: 30 }]);
  let db = sync(p.db, po.db, ADMIN);
  const pick = receiptOf(db, po.id);
  let next = write(db, 'stock.picking', pick.id, { move_ids: pick.move_ids.map((l, i) => ({ ...l, quantity: i ? 0 : 2 })) });
  db = sync(db, run(next, 'stock.picking', pick.id, 'Validate'), ADMIN);
  next = write(db, 'purchase.order', po.id, { order_line: [...read(db, 'purchase.order', po.id).order_line].reverse() });
  next = run(next, 'stock.picking', receiptOf(next, po.id).id, 'Validate');
  const synced = sync(db, next, ADMIN);
  assert.equal(synced.records['stock.picking'].filter((r) => r.purchase_id === po.id && r.state === 'done').length, 2);
});

test('12: a cost edit and a receipt in one save are both verified, in either order', () => {
  for (const cost_method of ['standard', 'average']) {
    const p = goods(seed(), { cost_method });
    const other = goods(p.db, { name: 'Other Lamp' });
    let db = receive(receive(other.db, p.id, 4, 10), other.id, 4, 10);
    for (const id of [p.id, other.id]) {
      const pick = transfer(db, id, 2);
      const base = sync(db, pick.db);
      const before = run(write(base, 'product', p.id, { cost: 14 }), 'stock.picking', pick.id, 'Validate');
      const after = write(run(base, 'stock.picking', pick.id, 'Validate'), 'product', p.id, { cost: 14 });
      for (const next of [before, after]) {
        const synced = sync(base, next);
        assert.equal(remaining(synced, p.id), remaining(next, p.id));
        const layer = layersOf(next, p.id).find((l) => l.kind === 'revaluation');
        assert.throws(() => sync(base, withoutNew(base, next, 'stock.valuation.layer', (l) => l.id !== layer.id)), /does not match/);
      }
    }
  }
});

test('13: the loss account must be usable by the location, also for a location without a company', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Usable Branch' });
  const foreign = create(branch.db, 'account.account', { code: '640911', name: 'Branch losses', account_type: 'expense', company_ids: [branch.id] });
  const archived = create(foreign.db, 'account.account', { code: '640912', name: 'Old losses', account_type: 'expense', active: false });
  const loc = create(archived.db, 'stock.location', { name: 'Shared losses', usage: 'inventory' });
  db = { ...loc.db, records: { ...loc.db.records, 'stock.location': loc.db.records['stock.location'].map((l) => (l.id === loc.id ? { ...l, company_id: null } : l)) } };
  const choose = (id) => () => write(db, 'stock.location', loc.id, { valuation_account_id: id });
  assert.throws(choose(foreign.id), /belongs to another company/);
  assert.throws(choose(archived.id), /active stock valuation account/);
  assert.throws(choose(999999), /active stock valuation account|not found|Invalid/i);
});

test('14: every count books to the adjustment location account, never to the scrap one', () => {
  const scrapAccount = create(seed(), 'account.account', { code: '640220', name: 'Scrap losses', account_type: 'expense' });
  const countAccount = create(scrapAccount.db, 'account.account', { code: '640221', name: 'Count losses', account_type: 'expense' });
  let db = create(countAccount.db, 'stock.location', { name: 'Scrap', usage: 'inventory', company_id: 1, valuation_account_id: scrapAccount.id }).db;
  db = create(db, 'stock.location', { name: 'Inventory Adjustment', usage: 'inventory', company_id: 1, valuation_account_id: countAccount.id }).db;
  const p = goods(db);
  db = receive(p.db, p.id, 5, 10);
  const count = startCount(db, { productIds: [p.id] });
  db = write(count.db, 'stock.inventory.count', count.id, { line_ids: [{ product_id: p.id, theoretical_qty: 5, counted_qty: 3 }] });
  db = applyCount(db, count.id);
  assert.equal(balance(db, countAccount.id), 20);
  assert.equal(balance(db, scrapAccount.id), 0);
});

test('15: a small unit cost change still moves the stock value', () => {
  const p = goods(seed(), { cost_method: 'standard' });
  let db = receive(p.db, p.id, 1000, 10);
  const stock = stockAccount(db, read(db, 'product', p.id), 'valuation', 1);
  const before = balance(db, stock);
  db = write(db, 'product', p.id, { cost: 10.004 });
  assert.equal(money(balance(db, stock) - before), 4);
  assert.equal(remaining(db, p.id), 10004);
});

test('16: a location that is not an inventory loss never changes the counterpart', () => {
  const account = create(seed(), 'account.account', { code: '640230', name: 'Losses', account_type: 'expense' });
  const loc = create(account.db, 'stock.location', { name: 'Old losses', usage: 'inventory', company_id: 1, valuation_account_id: account.id });
  const turned = write(loc.db, 'stock.location', loc.id, { usage: 'internal' });
  assert.equal(read(turned, 'stock.location', loc.id).valuation_account_id, null);
  assert.throws(() => write(turned, 'stock.location', loc.id, { valuation_account_id: account.id }), /Only inventory loss and production locations/);
  // A record stored with both, by an older version.
  const stale = { ...turned, records: { ...turned.records, 'stock.location': turned.records['stock.location'].map((l) => (l.id === loc.id ? { ...l, valuation_account_id: account.id } : l)) } };
  const p = goods(stale);
  const pick = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: loc.id, move_ids: [{ product_id: p.id, qty: 2 }] });
  const db = run(pick.db, 'stock.picking', pick.id, 'Validate');
  assert.equal(balance(db, account.id), 0);
});

const quantOf = (db, productId, location) => search(db, 'stock.quant').find((q) => q.product_id === productId && (location == null ? q.quantity : q.location_id === location));
const countAt = (db, quant, qty, options) => applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: qty }), [quant.id], options);

test('an Inventory user applies counts up and down without access to entries, and a forged one is refused', () => {
  const p = goods(seed());
  const shelf = create(p.db, 'stock.location', { name: 'Count Shelf', usage: 'internal', company_id: 1 });
  let db = receive(receive(shelf.db, p.id, 4, 10), p.id, 4, 20);
  db = sync(db, updateProductQuantity(db, p.id, 10), STOCK);
  assert.equal(remaining(db, p.id), 150);
  db = sync(db, countAt(db, quantOf(db, p.id), 7), STOCK);
  assert.equal(remaining(db, p.id), 105);
  const at = quantOf(db, p.id).location_id;
  const move = create(db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: at, location_dest_id: shelf.id, move_ids: [{ product_id: p.id, qty: 2 }] });
  db = sync(db, run(move.db, 'stock.picking', move.id, 'Validate'), STOCK);
  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
  const next = countAt(db, quantOf(db, p.id, shelf.id), 5, { accounting_date: tomorrow, name: 'Shelf recount' });
  const entry = layersOf(next, p.id).at(-1).move_id;
  const synced = sync(db, next, STOCK);
  assert.equal(read(synced, 'account.move', entry).date, tomorrow);
  const forge = (lines) => ({ ...next, records: { ...next.records, 'account.move': next.records['account.move'].map((m) => (m.id === entry ? { ...m, line_ids: m.line_ids.map(lines) } : m)) } });
  assert.throws(() => sync(db, forge((l) => ({ ...l, debit: l.debit * 3, credit: l.credit * 3 })), STOCK), /does not match/);
  assert.throws(() => sync(db, forge((l) => (l.debit ? { ...l, account_id: 11 } : l)), STOCK), /does not match/);
});

test('a count, a cost edit and a receipt of one product in one save are repeated in the order they were made', () => {
  const p = goods(seed());
  const pick = transfer(receive(p.db, p.id, 4, 10), p.id, 2);
  const base = pick.db;
  const steps = {
    count: (db) => updateProductQuantity(db, p.id, read(db, 'product', p.id).qty_available - 1),
    cost: (db) => write(db, 'product', p.id, { cost: 14 }),
    receipt: (db) => run(db, 'stock.picking', pick.id, 'Validate'),
  };
  for (const order of [['count', 'cost', 'receipt'], ['receipt', 'count', 'cost'], ['cost', 'receipt', 'count']]) {
    const next = order.reduce((db, step) => steps[step](db), base);
    for (const who of [CLERK, STOCK]) assert.equal(remaining(sync(base, next, who), p.id), remaining(next, p.id), order.join());
  }
});
