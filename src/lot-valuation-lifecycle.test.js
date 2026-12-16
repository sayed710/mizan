// Lot valuation over a product's life: movements mixed with switching and costing method changes, and their sync.
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { applyInventory } from './models/quant.js';
import { countProduct, postOpeningStock, receive, reverseReceipt } from './models/valuation.js';
import { today } from './models/common.js';
import { round } from './money.js';
import { applyDiff, diffDb } from './sync.js';

const KEEPER = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const validate = (db, model, id) => models[model].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, model, id)).db;
const lot = (db, product, name) => search(db, 'stock.lot').find((l) => l.product_id === product && l.name === name);
const layers = (db, product) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === product);
const sum = (rows, key) => round(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0));

function tracked(vals = {}) {
  return create(seed(), 'product', { name: 'Lot Lamp', type: 'goods', tracking: 'lot', lot_valuated: true, cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0, ...vals });
}
function ship(db, product, picking_type, qty, lot_name) {
  const made = create(db, 'stock.picking', { picking_type, state: 'ready', partner_id: search(db, 'res.partner')[0].id, move_ids: [{ product_id: product, qty, lot_name }] });
  return { before: made.db, db: validate(made.db, 'stock.picking', made.id) };
}
/** Buy and receive `qty` of one lot at `price`. */
function buy(db, product, qty, price, lot_name) {
  const po = create(db, 'purchase.order', { partner_id: search(db, 'res.partner')[0].id, order_line: [{ product_id: product, qty, price_unit: price, tax: 0 }] });
  const ordered = models['purchase.order'].form.buttons.find((b) => b.label === 'Confirm Order').run(po.db, read(po.db, 'purchase.order', po.id)).db;
  const receipt = search(ordered, 'stock.picking').find((k) => k.purchase_id === po.id);
  return validate(write(ordered, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, lot_name })) }), 'stock.picking', receipt.id);
}
/** Receive 10 of lot A at 10 and 10 of lot B at 20. */
function twoLots(vals) {
  const p = tracked(vals);
  return { id: p.id, db: buy(buy(p.db, p.id, 10, 10, 'A'), p.id, 10, 20, 'B') };
}
function assertConsistent(db, product) {
  const all = layers(db, product);
  assert.equal(sum(all, 'value'), sum(all, 'remaining_value'));
  assert.equal(sum(all, 'remaining_qty'), read(db, 'product', product).qty_available);
  for (const l of search(db, 'stock.lot').filter((row) => row.product_id === product)) {
    assert.equal(sum(all.filter((row) => row.lot_id === l.id), 'remaining_qty'), l.qty, `lot ${l.name}`);
  }
}

test('a keeper syncs a delivery, a scrap and a count that move the product average', () => {
  const p = twoLots();
  const out = ship(p.db, p.id, 'outgoing', 3, 'A');
  let db = applyDiff(out.before, diffDb(out.before, out.db), KEEPER);
  assert.equal(read(db, 'product', p.id).cost, 270 / 17);

  const scrap = create(db, 'stock.scrap', { product_id: p.id, scrap_qty: 1, lot_id: lot(db, p.id, 'A').id, lot_name: 'A' });
  db = applyDiff(db, diffDb(db, validate(scrap.db, 'stock.scrap', scrap.id)), KEEPER);
  assert.equal(read(db, 'product', p.id).cost, 260 / 16);

  const quant = search(db, 'stock.quant').find((q) => q.lot_id === lot(db, p.id, 'B').id);
  const counted = applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: 8 }), [quant.id], { date: today() });
  db = applyDiff(db, diffDb(db, counted), KEEPER);
  assert.equal(read(db, 'product', p.id).cost, 220 / 14);
  assertConsistent(db, p.id);
});

for (const [from, to] of [['average', 'fifo'], ['fifo', 'average'], ['standard', 'fifo'], ['average', 'standard']]) {
  test(`switched on, moved, then costed ${from} to ${to}: every lot keeps its quantity and value`, () => {
    const p = twoLots({ cost_method: from, lot_valuated: false });
    let db = ship(p.db, p.id, 'outgoing', 4, 'B').db;
    db = write(db, 'product', p.id, { lot_valuated: true });
    assertConsistent(db, p.id);
    db = ship(db, p.id, 'incoming', 5, 'A').db;
    db = ship(db, p.id, 'outgoing', 2, 'B').db;
    const changed = write(db, 'product', p.id, { cost_method: to });
    assertConsistent(changed, p.id);
    assertConsistent(applyDiff(db, diffDb(db, changed), { isAdmin: true, author: 'Admin' }), p.id);
  });
}

test('lot valuation and the costing method change with nothing left on hand', () => {
  for (const cost_method of ['average', 'fifo']) {
    const p = tracked({ cost_method });
    const emptied = ship(ship(p.db, p.id, 'incoming', 5, 'A').db, p.id, 'outgoing', 5, 'A').db;
    let db = write(emptied, 'product', p.id, { lot_valuated: false });
    db = write(write(db, 'product', p.id, { lot_valuated: true }), 'product', p.id, { cost_method: 'standard' });
    db = ship(db, p.id, 'incoming', 2, 'A').db;
    assertConsistent(db, p.id);
    assert.equal(sum(layers(db, p.id), 'value'), round(2 * read(db, 'product', p.id).cost));
  }
});

test('a receipt made under lot valuation is cancelled after switching it off', () => {
  const p = tracked();
  const made = create(p.db, 'stock.lot', { name: 'A', product_id: p.id });
  let db = receive(made.db, p.id, 4, 10, { date: today(), lot_id: made.id });
  const receipt = layers(db, p.id).find((l) => l.kind === 'in');
  db = reverseReceipt(write(db, 'product', p.id, { lot_valuated: false }), receipt.id, { reference: 'Cancel' });
  assert.equal(sum(layers(db, p.id), 'value'), 0);
  assert.equal(search(db, 'stock.quant').find((q) => q.lot_id === made.id)?.quantity ?? 0, 0);
});

test('lot valuation is refused while units are out on rent', () => {
  const p = tracked({ lot_valuated: false, qty_rented: 1 });
  assert.throws(() => write(p.db, 'product', p.id, { lot_valuated: true }), /Lot Lamp while units are out on rent/);
});

// Same steps on Odoo saas~20.1: [quantity, value, lot A value, lot B value] after each one.
for (const [first, second, expected] of [
  ['average', 'fifo', [[16, 240, 0, 0], [16, 220, 100, 120], [22, 328, 208, 120], [20, 302, 182, 120], [20, 308, 188, 120], [20, 348, 0, 0], [20, 348, 0, 0], [20, 308, 188, 120]]],
  ['fifo', 'average', [[16, 260, 0, 0], [16, 220, 100, 120], [22, 328, 208, 120], [20, 308, 188, 120], [20, 302, 182, 120], [20, 316.36, 0, 0], [20, 316.36, 0, 0], [20, 302, 182, 120]]],
]) {
  test(`MEASURED: lot valuation switched on, ${first} changed to ${second}, switched off, standard, switched on`, () => {
    const p = twoLots({ cost_method: first, lot_valuated: false, cost: 10 });
    const seen = [];
    const step = (db) => {
      const all = layers(db, p.id);
      const worth = (name) => lot(db, p.id, name).total_value;
      seen.push([read(db, 'product', p.id).qty_available, sum(all, 'value'), worth('A'), worth('B')]);
      assert.equal(sum(all, 'value'), sum(all, 'remaining_value'));
      return db;
    };
    const edit = (db, vals) => step(write(db, 'product', p.id, vals));
    let db = step(ship(p.db, p.id, 'outgoing', 4, 'B').db);
    db = edit(db, { lot_valuated: true });
    assert.equal(read(db, 'product', p.id).cost, 13.75);
    db = step(buy(db, p.id, 6, 18, 'A'));
    db = step(ship(db, p.id, 'outgoing', 2, 'A').db);
    db = edit(db, { cost_method: second });
    db = edit(db, { lot_valuated: false });
    db = edit(db, { cost_method: 'standard' });
    edit(db, { lot_valuated: true });
    assert.deepEqual(seen, expected);
  });
}

const ADMIN = { isAdmin: true, author: 'Admin' };
const synced = (base, next) => applyDiff(base, diffDb(base, next), ADMIN);

for (const [method, productCost] of [['standard', 10], ['average', 22]]) {
  test(`opening stock values each lot at its own cost (${method})`, () => {
    const p = tracked({ cost_method: method });
    let db = p.db;
    for (const [name, cost] of [['A', 40], ['B', 0]]) db = create(db, 'stock.lot', { name, product_id: p.id, cost }).db;
    // Imported stock: quantities on the product and its lots, and nothing valued yet.
    const stored = (model, id, vals) => { db = { ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...vals } : r)) } }; };
    stored('product', p.id, { qty_available: 10 });
    for (const [name, qty] of [['A', 4], ['B', 6]]) stored('stock.lot', lot(db, p.id, name).id, { qty });
    db = postOpeningStock(db, today());
    assert.deepEqual(layers(db, p.id).filter((l) => l.opening).map((l) => l.value), [160, 60]);
    assert.deepEqual(['A', 'B'].map((name) => lot(db, p.id, name).cost), [40, 10]);
    assert.equal(read(db, 'product', p.id).cost, productCost);
  });
}

test('a lot cost forged while lot valuation is switched off is refused', () => {
  const p = twoLots();
  const off = write(p.db, 'product', p.id, { lot_valuated: false });
  const id = lot(off, p.id, 'A').id;
  const forged = { ...off, records: { ...off.records, 'stock.lot': off.records['stock.lot'].map((l) => (l.id === id ? { ...l, cost: 99 } : l)) } };
  assert.throws(() => synced(p.db, forged), /does not match/);
  const db = synced(p.db, off);
  assert.equal(lot(synced(db, write(db, 'product', p.id, { lot_valuated: true })), p.id, 'A').cost, 10);
});

test('a product total cannot count lot-valued stock', () => {
  const p = twoLots();
  assert.throws(() => countProduct(p.db, { productId: p.id, counted: 19, observed: 20 }), /Count lots and serial numbers in Physical Inventory/);
});

for (const method of ['standard', 'average', 'fifo']) {
  for (const on of [true, false]) {
    test(`a cost edited together with switching lot valuation ${on ? 'on' : 'off'} syncs (${method})`, () => {
      const p = twoLots({ cost_method: method, lot_valuated: !on });
      const next = write(p.db, 'product', p.id, { lot_valuated: on, cost: 33 });
      const db = synced(p.db, next);
      assert.equal(read(db, 'product', p.id).cost, read(next, 'product', p.id).cost);
      assertConsistent(db, p.id);
    });
  }
}
