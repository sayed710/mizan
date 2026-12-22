// Negative stock as in Odoo 20: deliveries, scraps and counts beyond the stock on hand leave it negative, valued at the
// next unit's cost, and the next arrival settles the estimate (stock_account `_get_fifo_value`, `_run_fifo`, `_run_avco`).
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { today } from './models/common.js';
import { accountBalance, journalItems } from './models/ledger.js';
import { postMove } from './models/accounting.js';
import { deliver, receive, stockAccount, valuationReport } from './models/valuation.js';
import { applyInventory, moveQuantStock } from './models/quant.js';
import { validateScrap } from './models/scrap.js';
import { confirmMo, produce } from './models/more.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';
import { applyDiff, diffDb } from './sync.js';
import { createCompany } from './models/company.js';

const date = today();
const STOCK = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const BOOKS = { ...STOCK, apps: ['inventory', 'accounting'], allowed: writableModelsForApps(['inventory', 'accounting']), readOnly: null };
const sync = (base, next, who = STOCK) => applyDiff(base, diffDb(base, next), who);
const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...args) => button(model, label).run(db, read(db, model, id), ...args).db;

const goods = (method, vals = {}) => create(seed(), 'product', { name: `Negative ${method}`, type: 'goods', cost: 10, qty_available: 0, cost_method: method, valuation: 'real_time', ...vals });
const layersOf = (db, id, company = 1) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === id && (l.company_id ?? 1) === company);
const vacuums = (db, id, company = 1) => layersOf(db, id, company).filter((l) => l.vacuum_of != null);
const sum = (rows, key) => Math.round(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0) * 100) / 100;
const quantsOf = (db, id) => search(db, 'stock.quant').filter((q) => q.product_id === id);

/** The valuation report of a company equals its stock valuation account, and the product's layers carry what is on hand. */
function assertBooksAgree(db, productId, company = 1) {
  const p = read(db, 'product', productId);
  setActiveCompany(company);
  try {
    const report = valuationReport(db, { companyId: company });
    const row = report[productId];
    const total = Object.values(report).reduce((s, r) => s + (Number(r.value) || 0), 0);
    const account = accountBalance(db, read(db, 'account.account', stockAccount(db, p, 'valuation', company)));
    assert.ok(Math.abs(total - account) < 0.01, `report ${total} != account ${account}`);
    const ls = layersOf(db, productId, company);
    assert.ok(Math.abs(sum(ls, 'remaining_value') - row.value) < 0.01, `remaining ${sum(ls, 'remaining_value')} != report ${row.value}`);
    assert.ok(Math.abs(sum(ls, 'remaining_qty') - row.qty) < 1e-8);
    return row;
  } finally { setActiveCompany(null); }
}

test('FIFO: a delivery beyond stock takes the last receipt cost for the missing units, and the next receipt settles them', () => {
  const p = goods('fifo');
  let db = receive(p.db, p.id, 10, 5, { date, reference: 'IN1' });
  const out = deliver(db, p.id, 12, { date, reference: 'OUT1' });
  db = out.db;
  assert.equal(out.value, 60);
  assert.equal(read(db, 'product', p.id).qty_available, -2);
  const short = layersOf(db, p.id).find((l) => l.reference === 'OUT1');
  assert.deepEqual([short.quantity, short.value, short.remaining_qty, short.remaining_value], [-12, -60, -2, -10]);
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: -2, value: -10, unitCost: 5 });

  // A second shortfall with nothing on hand is valued at the product cost (the last receipt's).
  db = deliver(db, p.id, 1, { date, reference: 'OUT2' }).db;
  assert.equal(layersOf(db, p.id).find((l) => l.reference === 'OUT2').value, -5);

  db = receive(db, p.id, 5, 8, { date, reference: 'IN2' });
  // 3 units of the shortfall cost 8, not 5: two corrections, one per delivery, booked against its own counterpart.
  assert.deepEqual(vacuums(db, p.id).map((l) => [l.reference, l.value, l.quantity, l.kind]), [['OUT1', -6, 0, 'out'], ['OUT2', -3, 0, 'out']]);
  assert.ok(layersOf(db, p.id).filter((l) => l.kind === 'out').every((l) => l.remaining_qty === 0 && l.remaining_value === 0));
  const settled = vacuums(db, p.id)[0];
  const entry = read(db, 'account.move', settled.move_id);
  const cogs = read(db, 'account.move', short.move_id).line_ids.find((line) => line.debit > 0).account_id;
  assert.deepEqual(entry.line_ids.map((line) => [line.account_id, line.debit, line.credit]).sort((a, b) => a[0] - b[0]),
    [[stockAccount(db, read(db, 'product', p.id), 'valuation', 1), 0, 6], [cogs, 6, 0]].sort((a, b) => a[0] - b[0]));
  assert.equal(settled.description, 'Revaluation of OUT1 (negative inventory)');
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: 2, value: 16, unitCost: 8 });
  assert.equal(read(db, 'product', p.id).cost, 8);
});

test('AVCO: the missing units leave at the average, and an arrival into negative stock sets the average (Odoo _run_avco)', () => {
  const p = goods('average');
  let db = receive(p.db, p.id, 10, 10, { date });
  const out = deliver(db, p.id, 12, { date, reference: 'OUT1' });
  db = out.db;
  assert.equal(out.value, 120);
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: -2, value: -20, unitCost: 10 });
  db = receive(db, p.id, 5, 12, { date });
  assert.equal(read(db, 'product', p.id).cost, 12);
  assert.deepEqual(vacuums(db, p.id).map((l) => l.value), [-4]);
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: 3, value: 36, unitCost: 12 });
  // The next delivery takes the new average.
  assert.equal(deliver(db, p.id, 1, { date }).value, 12);

  // A receipt too small to cover the shortfall settles part of it and leaves the rest open.
  let part = deliver(receive(p.db, p.id, 1, 10, { date }), p.id, 6, { date, reference: 'OUT3' }).db;
  part = receive(part, p.id, 2, 16, { date });
  const open = layersOf(part, p.id).find((l) => l.reference === 'OUT3');
  assert.deepEqual([open.remaining_qty, open.remaining_value], [-3, -30]);
  assert.deepEqual(vacuums(part, p.id).map((l) => l.value), [-12]);
  assert.deepEqual(assertBooksAgree(part, p.id), { qty: -3, value: -30, unitCost: 10 });
});

test('standard cost: negative stock stays at the standard, a receipt books its price difference, and a cost change revalues it', () => {
  const p = goods('standard');
  let db = deliver(p.db, p.id, 3, { date, reference: 'OUT1' }).db;
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: -3, value: -30, unitCost: 10 });
  db = write(db, 'product', p.id, { cost: 11 });
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: -3, value: -33, unitCost: 11 });
  assert.equal(layersOf(db, p.id).find((l) => l.reference === 'OUT1').remaining_value, -33);
  db = receive(db, p.id, 5, 13, { date });
  assert.deepEqual(vacuums(db, p.id), []);
  const receipt = layersOf(db, p.id).find((l) => l.kind === 'in');
  assert.deepEqual([receipt.value, receipt.price_difference, receipt.remaining_qty, receipt.remaining_value], [55, 10, 2, 22]);
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: 2, value: 22, unitCost: 11 });
});

/** A warehouse delivery of `qty` validated as Odoo's Validate would with that quantity done. */
function shipped(db, productId, qty, vals = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: productId, qty }], ...vals });
  let next = run(made.db, 'stock.picking', made.id, 'Mark as Todo');
  next = write(next, 'stock.picking', made.id, { move_ids: read(next, 'stock.picking', made.id).move_ids.map((l) => ({ ...l, quantity: qty })) });
  return { db: run(next, 'stock.picking', made.id, 'Validate', [], { backorder: false, date }), id: made.id };
}
function received(db, productId, qty, vals = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: productId, qty, ...vals.line }], ...vals.picking });
  return { db: run(made.db, 'stock.picking', made.id, 'Validate', [], { date }), id: made.id };
}

test('validating a delivery beyond stock leaves the source quant negative; an internal transfer too', () => {
  for (const method of ['fifo', 'average', 'standard']) {
    const p = goods(method);
    let db = received(p.db, p.id, 4).db;
    const out = shipped(db, p.id, 7);
    db = out.db;
    assert.equal(read(db, 'stock.picking', out.id).state, 'done');
    assert.deepEqual(quantsOf(db, p.id).map((q) => q.quantity), [-3]);
    assert.equal(read(db, 'product', p.id).qty_available, -3);
    assertBooksAgree(db, p.id);
    db = received(db, p.id, 5).db;
    assert.deepEqual(quantsOf(db, p.id).map((q) => q.quantity), [2]);
    assert.deepEqual(assertBooksAgree(db, p.id).qty, 2);
  }
  // An internal move out of an empty shelf leaves that shelf negative and the destination holding the goods.
  const p = goods('fifo');
  const shelf = create(p.db, 'stock.location', { name: 'Shelf N', usage: 'internal' });
  const stock = search(shelf.db, 'stock.location').find((l) => l.usage === 'internal' && l.id !== shelf.id && !l.parent_id && (l.company_id ?? 1) === 1)?.id
    ?? quantsOf(received(shelf.db, p.id, 1).db, p.id)[0].location_id;
  const move = create(shelf.db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: shelf.id, location_dest_id: stock, move_ids: [{ product_id: p.id, qty: 2, quantity: 2 }] });
  const db = run(move.db, 'stock.picking', move.id, 'Validate', [], { date });
  const byPlace = Object.fromEntries(quantsOf(db, p.id).map((q) => [q.location_id, q.quantity]));
  assert.equal(byPlace[shelf.id], -2);
  assert.equal(byPlace[stock], 2);
  assert.equal(read(db, 'product', p.id).qty_available, 0);
});

test('stock reserved by another transfer is taken from it when a set quantity ships it', () => {
  const p = goods('fifo');
  let db = received(p.db, p.id, 3).db;
  const first = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: p.id, qty: 3 }] });
  db = run(first.db, 'stock.picking', first.id, 'Mark as Todo');
  assert.equal(read(db, 'stock.picking', first.id).state, 'ready');
  const second = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: p.id, qty: 2 }] });
  db = run(second.db, 'stock.picking', second.id, 'Mark as Todo');
  db = write(db, 'stock.picking', second.id, { move_ids: read(db, 'stock.picking', second.id).move_ids.map((l) => ({ ...l, quantity: 2 })) });
  // Odoo's _free_reservation: the first delivery keeps the one unit left and waits for the rest.
  db = run(db, 'stock.picking', second.id, 'Validate', [], { date });
  assert.equal(read(db, 'product', p.id).qty_available, 1);
  const kept = read(db, 'stock.picking', first.id);
  assert.deepEqual([kept.state, kept.move_ids.map((l) => [l.qty, l.quantity, l.auto_qty])], ['ready', [[3, 1, 1]]]);
});

test('a done-quantity correction beyond stock goes negative and the next receipt settles it', () => {
  const p = goods('fifo');
  const delivery = shipped(received(p.db, p.id, 5).db, p.id, 5);
  let db = correctDoneQuantities(delivery.db, read(delivery.db, 'stock.picking', delivery.id), [8]);
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: -3, value: -30, unitCost: 10 });
  db = received(db, p.id, 3).db;
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: 0, value: 0, unitCost: 0 });
});

test('scrap anyway: past the insufficient-quantity warning the stock goes negative at its loss account', () => {
  const p = goods('average');
  const scrap = create(p.db, 'stock.scrap', { product_id: p.id, scrap_qty: 4 });
  const declined = validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id), date, { confirmInsufficient: false });
  assert.equal(read(declined, 'stock.scrap', scrap.id).state, 'draft');
  let db = validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id), date, { confirmInsufficient: true });
  const done = read(db, 'stock.scrap', scrap.id);
  assert.deepEqual([done.state, done.scrap_value], ['done', 40]);
  assert.equal(read(db, 'product', p.id).qty_available, -4);
  assertBooksAgree(db, p.id);
  const loss = read(db, 'account.move', done.move_id).line_ids.find((line) => line.debit > 0).account_id;
  db = receive(db, p.id, 4, 15, { date });
  const [settled] = vacuums(db, p.id);
  assert.equal(settled.value, -20);
  assert.equal(settled.picking_id, done.scrap_picking_id);
  assert.ok(read(db, 'account.move', settled.move_id).line_ids.some((line) => line.account_id === loss && line.debit === 20));
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: 0, value: 0, unitCost: 0 });
});

test('counts: counting a negative quant back up settles the shortfall, and a count can leave the total negative', () => {
  const p = goods('fifo');
  let db = deliver(p.db, p.id, 2, { date, reference: 'OUT1' }).db;
  const quant = quantsOf(db, p.id)[0];
  assert.equal(quant.quantity, -2);
  db = applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: 1 }), [quant.id], { date });
  assert.equal(read(db, 'stock.quant', quant.id).quantity, 1);
  // The count brings 3 at the product cost: 2 fill the shortfall, which cost the same, so no correction is needed.
  assert.deepEqual(vacuums(db, p.id), []);
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: 1, value: 10, unitCost: 10 });

  // A shelf counted down while the main stock is negative: the product total goes below zero.
  const shelf = create(db, 'stock.location', { name: 'Shelf C', usage: 'internal' });
  db = moveQuantStock(shelf.db, [{ product_id: p.id, qty: 0 }], 1);
  db = receive(db, p.id, 2, 10, { date, stockLine: { location_id: shelf.id } });
  db = deliver(db, p.id, 4, { date, reference: 'OUT2' }).db;
  const onShelf = quantsOf(db, p.id).find((q) => q.location_id === shelf.id);
  assert.equal(read(db, 'product', p.id).qty_available, -1);
  db = applyInventory(write(db, 'stock.quant', onShelf.id, { inventory_quantity: 0 }), [onShelf.id], { date });
  assert.equal(read(db, 'product', p.id).qty_available, -3);
  assertBooksAgree(db, p.id);
});

test('lots go negative like their quants, a serial number no further than -1', () => {
  const lotted = goods('fifo', { tracking: 'lot' });
  let db = received(lotted.db, lotted.id, 2, { line: { lot_name: 'L1' } }).db;
  db = shipped(db, lotted.id, 3, { move_ids: [{ product_id: lotted.id, qty: 3, lot_name: 'L1' }] }).db;
  const lot = search(db, 'stock.lot').find((l) => l.product_id === lotted.id && l.name === 'L1');
  assert.equal(lot.qty, -1);
  assert.equal(quantsOf(db, lotted.id).find((q) => q.lot_id === lot.id).quantity, -1);
  assertBooksAgree(db, lotted.id);

  const serial = goods('fifo', { tracking: 'serial' });
  db = received(serial.db, serial.id, 1, { line: { lot_name: 'S1' } }).db;
  db = shipped(db, serial.id, 1, { move_ids: [{ product_id: serial.id, qty: 1, lot_name: 'S1' }] }).db;
  db = shipped(db, serial.id, 1, { move_ids: [{ product_id: serial.id, qty: 1, lot_name: 'S1' }] }).db;
  assert.equal(search(db, 'stock.lot').find((l) => l.product_id === serial.id).qty, -1);
  assert.throws(() => shipped(db, serial.id, 1, { move_ids: [{ product_id: serial.id, qty: 1, lot_name: 'S1' }] }), /Serial S1 is already out of stock/);
});

test('two companies: one company going negative leaves the other company\'s layers alone', () => {
  const company = createCompany(seed(), { name: 'Second Co', chart_template: 'eg', currency_id: 1 });
  const second = company.id;
  const p = create(company.db, 'product', { name: 'Shared negative', type: 'goods', cost: 10, qty_available: 0, cost_method: 'fifo', valuation: 'real_time' });
  let db = receive(p.db, p.id, 5, 10, { date, company_id: 1 });
  setActiveCompany(second);
  try {
    db = deliver(db, p.id, 2, { date, company_id: second }).db;
  } finally { setActiveCompany(null); }
  assert.deepEqual(layersOf(db, p.id, 1).map((l) => [l.remaining_qty, l.remaining_value]), [[5, 50]]);
  assert.deepEqual(layersOf(db, p.id, second).map((l) => [l.remaining_qty, l.remaining_value]), [[-2, -20]]);
  // A receipt of the first company does not settle the second's shortfall.
  db = receive(db, p.id, 1, 12, { date, company_id: 1 });
  assert.deepEqual(vacuums(db, p.id, 1), []);
  assert.deepEqual(layersOf(db, p.id, second).map((l) => l.remaining_qty), [-2]);
  setActiveCompany(second);
  try {
    db = receive(db, p.id, 2, 13, { date, company_id: second });
  } finally { setActiveCompany(null); }
  assert.deepEqual(vacuums(db, p.id, second).map((l) => [l.value, l.company_id]), [[-6, second]]);
});

/** A confirmed purchase of `qty` at `price` and its receipt, still to validate. */
function purchased(db, productId, qty, price) {
  const partner = search(db, 'res.partner')[0].id;
  const po = create(db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: productId, qty, price_unit: price, tax: 0 }] });
  const next = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  return { db: next, id: search(next, 'stock.picking').find((pk) => pk.purchase_id === po.id).id };
}

test('sync: a delivery beyond stock and the receipt that settles it are repeated on the server, a forged correction is refused', () => {
  for (const method of ['fifo', 'average', 'standard']) {
    const p = goods(method);
    const base = received(p.db, p.id, 2).db;
    const out = create(base, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: p.id, qty: 5, quantity: 5 }] });
    const inn = purchased(out.db, p.id, 4, 16);
    let next = run(inn.db, 'stock.picking', out.id, 'Validate', [], { backorder: false });
    next = run(next, 'stock.picking', inn.id, 'Validate');
    assert.deepEqual(vacuums(next, p.id).map((l) => l.value), method === 'standard' ? [] : [-18]);
    for (const who of [STOCK, BOOKS]) {
      const synced = sync(inn.db, next, who);
      assert.equal(read(synced, 'product', p.id).qty_available, 1);
      assert.deepEqual(vacuums(synced, p.id).map((l) => [l.value, l.picking_id]), vacuums(next, p.id).map((l) => [l.value, l.picking_id]));
      assertBooksAgree(synced, p.id);
    }
    if (method !== 'fifo') continue;
    const [settled] = vacuums(next, p.id);
    const patch = (db, id, change) => ({ ...db, records: { ...db.records, 'stock.valuation.layer': db.records['stock.valuation.layer'].map((l) => (l.id === id ? change(l) : l)) } });
    assert.throws(() => sync(inn.db, patch(next, settled.id, (l) => ({ ...l, value: -1 }))), /does not match/);
    // Leaving the correction out is refused too: the server books it.
    const without = { ...next, records: { ...next.records, 'stock.valuation.layer': next.records['stock.valuation.layer'].filter((l) => l.id !== settled.id), 'account.move': next.records['account.move'].filter((m) => m.id !== settled.move_id) } };
    for (const who of [STOCK, BOOKS]) assert.throws(() => sync(inn.db, without, who), /does not match/);
  }
  // A scrap past the warning syncs: the server scraps anyway too.
  const p = goods('average');
  const base = received(p.db, p.id, 2).db;
  const scrap = create(base, 'stock.scrap', { product_id: p.id, scrap_qty: 5 });
  const scrapped = validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id), undefined, { confirmInsufficient: true });
  for (const who of [STOCK, BOOKS]) assert.equal(read(sync(scrap.db, scrapped, who), 'product', p.id).qty_available, -3);
});

test('anglo-saxon: a sale delivered beyond stock settles on the delivered interim, and the invoice takes the settled cost', () => {
  let db = write(seed(), 'res.company', 1, { anglo_saxon_accounting: true });
  const p = create(db, 'product', { name: 'Oversold', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 });
  db = receive(p.db, p.id, 2, 10, { date });
  const output = read(db, 'res.company', 1).account_stock_output_id;
  // What the delivery and its settlement put on the delivered interim, and what the invoice took off it.
  const interim = (state, ids) => journalItems(state).filter((item) => item.account_id === output && ids.includes(item.move_id)).reduce((s, item) => s + item.debit - item.credit, 0);
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: p.id, qty: 5, price_unit: 20, tax: 0 }] });
  db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  const pick = search(db, 'stock.picking').find((item) => item.sale_id === sale.id);
  db = write(db, 'stock.picking', pick.id, { move_ids: read(db, 'stock.picking', pick.id).move_ids.map((l) => ({ ...l, quantity: 5 })) });
  db = run(db, 'stock.picking', pick.id, 'Validate', [], { backorder: false, date });
  assert.equal(read(db, 'product', p.id).qty_available, -3);
  const delivered = layersOf(db, p.id).find((l) => l.picking_id === pick.id).move_id;
  assert.equal(interim(db, [delivered]), 50);
  const inn = purchased(db, p.id, 3, 16);
  db = run(inn.db, 'stock.picking', inn.id, 'Validate', [], { date });
  const [settled] = vacuums(db, p.id);
  assert.deepEqual([settled.value, settled.picking_id], [-18, pick.id]);
  assert.ok(read(db, 'account.move', settled.move_id).line_ids.some((line) => line.account_id === output && line.debit === 18));
  assert.equal(interim(db, [delivered, settled.move_id]), 68);
  db = run(db, 'sale.order', sale.id, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === sale.id);
  db = postMove(db, invoice.id);
  assert.equal(read(db, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense').debit, 68);
  assert.equal(interim(db, [delivered, settled.move_id, invoice.id]), 0);
  assertBooksAgree(db, p.id);
});

test('a cost change prices every open layer at the new cost, short or on hand, and records the old unit cost of negative stock', () => {
  // Qodo's case: one lot short (-5), another on hand (+2), on a product not valued by lot.
  const p = goods('average', { tracking: 'lot' });
  let db = received(p.db, p.id, 2, { line: { lot_name: 'A' } }).db;
  db = received(db, p.id, 2, { line: { lot_name: 'B' } }).db;
  db = shipped(db, p.id, 7, { move_ids: [{ product_id: p.id, qty: 7, lot_name: 'A' }] }).db;
  assert.deepEqual(quantsOf(db, p.id).map((q) => q.quantity).filter(Boolean).sort((a, b) => a - b), [-5, 2]);
  db = write(db, 'product', p.id, { cost: 11 });
  assert.deepEqual(assertBooksAgree(db, p.id), { qty: -3, value: -33, unitCost: 11 });
  const change = layersOf(db, p.id).find((l) => l.kind === 'revaluation');
  assert.deepEqual([change.adjusted_qty, change.old_unit_cost, change.new_unit_cost, change.old_value, change.new_value], [-3, 10, 11, -30, -33]);

  // Open layers of both signs (a layer brought in without settling the shortfall): each keeps its sign at the new cost.
  const q = goods('fifo');
  let mixed = deliver(q.db, q.id, 5, { date, reference: 'OUT' }).db;
  mixed = moveQuantStock(mixed, [{ product_id: q.id, qty: 2 }], 1);
  mixed = create(mixed, 'stock.valuation.layer', { product_id: q.id, company_id: 1, date, quantity: 2, unit_cost: 10, value: 20, remaining_qty: 2, remaining_value: 20, kind: 'in', description: 'Stray' }).db;
  mixed = write(mixed, 'product', q.id, { cost: 11 });
  const open = layersOf(mixed, q.id).filter((l) => l.remaining_qty).map((l) => [l.remaining_qty, l.remaining_value]);
  assert.deepEqual(open, [[-5, -55], [2, 22]]);
  assert.equal(layersOf(mixed, q.id).find((l) => l.kind === 'revaluation').value, -3);
});

test('a lot valued by itself is revalued while short, by a product cost change and by a lot cost change', () => {
  const p = goods('standard', { tracking: 'lot', lot_valuated: true });
  let db = received(p.db, p.id, 2, { line: { lot_name: 'L1' } }).db;
  db = shipped(db, p.id, 3, { move_ids: [{ product_id: p.id, qty: 3, lot_name: 'L1' }] }).db;
  const lot = search(db, 'stock.lot').find((l) => l.product_id === p.id && l.name === 'L1');
  assert.equal(read(db, 'stock.lot', lot.id).qty, -1);
  const lotOpen = (state) => sum(layersOf(state, p.id).filter((l) => l.lot_id === lot.id), 'remaining_value');
  assert.equal(lotOpen(db), -10);
  db = write(db, 'product', p.id, { cost: 12 });
  assert.equal(lotOpen(db), -12);
  assertBooksAgree(db, p.id);
  db = write(db, 'stock.lot', lot.id, { cost: 13 });
  assert.equal(lotOpen(db), -13);
  const change = layersOf(db, p.id).filter((l) => l.kind === 'revaluation').at(-1);
  assert.deepEqual([change.lot_id, change.value, change.old_unit_cost, change.new_unit_cost], [lot.id, -1, 12, 13]);
  assertBooksAgree(db, p.id);
});

test('a serial number is short by one unit at most per location, whatever packages its lines name', () => {
  const p = goods('fifo', { tracking: 'serial' });
  let db = received(p.db, p.id, 1, { line: { lot_name: 'S1' } }).db;
  db = shipped(db, p.id, 1, { move_ids: [{ product_id: p.id, qty: 1, lot_name: 'S1' }] }).db;
  const from = quantsOf(db, p.id)[0].location_id;
  const shelf = create(db, 'stock.location', { name: 'Shelf S', usage: 'internal' });
  const p1 = create(shelf.db, 'stock.quant.package', { name: 'P1' });
  const p2 = create(p1.db, 'stock.quant.package', { name: 'P2' });
  const line = (pkg) => ({ product_id: p.id, qty: 1, quantity: 1, lot_name: 'S1', package_id: pkg });
  const move = create(p2.db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: from, location_dest_id: shelf.id, move_ids: [line(p1.id), line(p2.id)] });
  assert.throws(() => run(move.db, 'stock.picking', move.id, 'Validate', [], { date }), /Serial S1 is already out of stock/);
});

test('validation: reserved stock is freed beyond the stock on hand, and a line left at its demand is weighed by itself', () => {
  const p = goods('fifo');
  let db = received(p.db, p.id, 5).db;
  const held = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: p.id, qty: 1 }] });
  db = run(held.db, 'stock.picking', held.id, 'Mark as Todo');
  // Eight of five, one of them held for another delivery: that delivery gives its unit up and waits.
  const over = shipped(db, p.id, 8).db;
  assert.equal(read(over, 'product', p.id).qty_available, -3);
  assert.equal(read(over, 'stock.picking', held.id).state, 'waiting');
  const within = shipped(db, p.id, 4).db;
  assert.deepEqual([read(within, 'product', p.id).qty_available, read(within, 'stock.picking', held.id).state], [1, 'ready']);

  // Nothing reserved, nothing on hand: a line left at its demand is told to set its quantity, not that stock is reserved.
  const q = goods('fifo');
  const waiting = create(q.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: q.id, qty: 2 }] });
  assert.throws(() => run(waiting.db, 'stock.picking', waiting.id, 'Validate', [], { backorder: false, date }), /Not enough stock for Negative fifo: set the quantity to ship beyond the stock on hand/);
  // A quantity the user set goes beyond the stock, while a sibling left at its demand fits in what is on hand.
  const r = goods('fifo');
  const stocked = received(r.db, r.id, 3).db;
  const both = create(stocked, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: r.id, qty: 5, quantity: 5 }, { product_id: r.id, qty: 1 }] });
  const done = run(both.db, 'stock.picking', both.id, 'Validate', [], { backorder: false, date });
  assert.equal(read(done, 'product', r.id).qty_available, -3);
  assertBooksAgree(done, r.id);
});

test('a scrap nobody can confirm is refused, while rentals and manufacturing go negative like transfers', () => {
  // No browser prompt and no explicit answer: the warning cannot be answered, so the scrap is refused.
  const p = goods('average');
  const scrap = create(p.db, 'stock.scrap', { product_id: p.id, scrap_qty: 2 });
  assert.throws(() => validateScrap(scrap.db, read(scrap.db, 'stock.scrap', scrap.id), date), /Only 0 Negative average in stock at/);

  // A rental pickup is a done move: the shelf goes negative, and the shelf and the units out add up to the stock valued.
  const rented = goods('fifo');
  const stocked = received(rented.db, rented.id, 1).db;
  const rental = create(stocked, 'sale.rental', { partner_id: 1, product_id: rented.id, qty: 2, pickup_date: '2035-01-10', return_date: '2035-01-15', state: 'reserved' });
  const out = run(rental.db, 'sale.rental', rental.id, 'Pickup');
  assert.deepEqual([read(out, 'product', rented.id).qty_available, read(out, 'product', rented.id).qty_rented], [-1, 2]);
  assert.deepEqual(assertBooksAgree(out, rented.id), { qty: 1, value: 10, unitCost: 10 });
  const back = run(out, 'sale.rental', rental.id, 'Return');
  assert.deepEqual([read(back, 'product', rented.id).qty_available, read(back, 'product', rented.id).qty_rented], [1, 0]);

  // An MO naming a lot consumes it even when it holds less, as a delivery of that lot would: the lot goes negative.
  const comp = goods('fifo', { tracking: 'lot' });
  let db = received(comp.db, comp.id, 1, { line: { lot_name: 'C1' } }).db;
  db = received(db, comp.id, 5, { line: { lot_name: 'C2' } }).db;
  const fin = create(db, 'product', { name: 'Negative finished', type: 'goods', cost: 0, qty_available: 0 });
  const bom = create(fin.db, 'mrp.bom', { name: 'Neg BoM', product_id: fin.id, product_qty: 1, components: [{ product_id: comp.id, qty: 2 }] });
  const mo = create(bom.db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 1 });
  db = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  const withLot = (lotName) => write(db, 'mrp.production', mo.id, { move_raw: read(db, 'mrp.production', mo.id).move_raw.map((m) => ({ ...m, lot_name: lotName })) });
  const shortLot = withLot('C1');
  const short = produce(shortLot, read(shortLot, 'mrp.production', mo.id)).db;
  assert.equal(search(short, 'stock.lot').find((l) => l.product_id === comp.id && l.name === 'C1').qty, -1);
  assert.equal(read(short, 'product', comp.id).qty_available, 4);
  assertBooksAgree(short, comp.id);
  const enough = withLot('C2');
  const made = produce(enough, read(enough, 'mrp.production', mo.id)).db;
  assert.equal(search(made, 'stock.lot').find((l) => l.product_id === comp.id && l.name === 'C2').qty, 3);
});
