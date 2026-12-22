import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { setActor } from './models/actor.js';
import { createCompany, ensureMainCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { addToWave } from './models/wave.js';
import { returnPicking } from './models/picking.js';
import { valuationReport } from './models/valuation.js';
import { addDays, today } from './models/common.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const press = (db, model, id, label, answers, opts) => button(model, label).run(db, read(db, model, id), answers, opts);
const run = (db, model, id, label, answers, opts) => press(db, model, id, label, answers, opts).db;
const sync = (base, next, opts = { isAdmin: false, author: 'Clerk' }) => applyDiff(base, diffDb(base, next), opts);
const goods = (db, minQty = 5) => search(db, 'product').find((p) => p.type === 'goods' && Number(p.qty_available) >= minQty);

function stockProduct(db, { name = 'Split Goods', qty = 10, cost = 10, tracking = 'none', valuation = 'real_time' } = {}) {
  const p = create(db, 'product', { name, type: 'goods', cost, list_price: cost * 2, qty_available: 0, tracking, valuation, sale_tax: 0, tax: 0 });
  if (qty <= 0) return { db: p.db, id: p.id };
  const rec = create(p.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready',
    move_ids: [{ product_id: p.id, qty, quantity: qty, ...(tracking !== 'none' ? { lot_name: 'LOT-1' } : {}) }],
  });
  return { db: run(rec.db, 'stock.picking', rec.id, 'Validate'), id: p.id };
}

test('U2: plain delivery with demand 2 and done 4 validates without a question; stock and value follow 4', () => {
  const { db: db0, id: prodId } = stockProduct(seed(), { qty: 10, cost: 15 });
  const beforeVal = valuationReport(db0)[prodId].value;
  const del = create(db0, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: prodId, qty: 2 }] });
  let db = run(del.db, 'stock.picking', del.id, 'Mark as Todo');
  db = write(db, 'stock.picking', del.id, { move_ids: [{ product_id: prodId, qty: 2, quantity: 4 }] });
  globalThis.confirm = () => { throw new Error('Should not ask about backorder'); };
  try { db = run(db, 'stock.picking', del.id, 'Validate'); } finally { delete globalThis.confirm; }
  const done = read(db, 'stock.picking', del.id);
  assert.equal(done.state, 'done');
  // Deliberate difference: a done line keeps only what moved, every report reads `qty` as the moved quantity.
  assert.equal(done.move_ids[0].qty, 4);
  assert.equal(read(db, 'product', prodId).qty_available, 6);
  assert.equal(valuationReport(db)[prodId].value, beforeVal - 60);
  assert.equal(search(db, 'stock.picking').some((p) => p.backorder_id === del.id), false);
});

test('U3: Split checks states, exact refusals, auto_qty, and preserves stock, value, and sum of demands', () => {
  const { db: db0, id: prodId } = stockProduct(seed(), { qty: 10, cost: 12 });
  const draft = create(db0, 'stock.picking', { picking_type: 'outgoing', state: 'draft', partner_id: 1, origin: 'SO-TEST', move_ids: [{ product_id: prodId, qty: 3 }] });
  assert.equal(button('stock.picking', 'Split').when(read(draft.db, 'stock.picking', draft.id)), false);

  let db = run(draft.db, 'stock.picking', draft.id, 'Mark as Todo');
  assert.equal(button('stock.picking', 'Split').when(read(db, 'stock.picking', draft.id)), true);

  // Reserved in full and left alone: the reserved quantity is the done one
  assert.throws(() => run(db, 'stock.picking', draft.id, 'Split'), /Nothing to split, all demand is done/);

  // Refusal: nothing filled in done quantities
  const none = write(db, 'stock.picking', draft.id, { move_ids: [{ product_id: prodId, qty: 3, quantity: 0 }] });
  assert.throws(() => run(none, 'stock.picking', draft.id, 'Split'),
    /Nothing to split\. Fill the quantities you want in a new transfer in the done quantities/);

  // A partial reservation splits into what it holds and the rest, with nothing typed
  const short = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: prodId, qty: 20 }] });
  const partDb = run(short.db, 'stock.picking', short.id, 'Mark as Todo');
  const partRec = read(partDb, 'stock.picking', short.id);
  assert.equal(partRec.move_ids[0].auto_qty, 7);
  const heldSplit = run(partDb, 'stock.picking', short.id, 'Split');
  const heldKept = read(heldSplit, 'stock.picking', short.id);
  const heldRest = search(heldSplit, 'stock.picking').find((p) => p.backorder_id === short.id);
  assert.deepEqual([heldKept.state, heldKept.move_ids[0].qty, heldKept.move_ids[0].auto_qty ?? null], ['ready', 7, null]);
  assert.deepEqual([heldRest.state, heldRest.move_ids[0].qty], ['waiting', 13]);

  // Splitting a partial reservation with typed done > auto_qty keeps held stock on kept and moves rest to waiting
  const typedMore = write(partDb, 'stock.picking', short.id, { move_ids: [{ ...partRec.move_ids[0], quantity: 10 }] });
  const afterMoreSplit = run(typedMore, 'stock.picking', short.id, 'Split');
  const keptMore = read(afterMoreSplit, 'stock.picking', short.id);
  const splitMore = search(afterMoreSplit, 'stock.picking').find((p) => p.backorder_id === short.id);
  assert.equal(keptMore.state, 'ready');
  assert.equal(keptMore.move_ids[0].qty, 10);
  assert.equal(keptMore.move_ids[0].auto_qty, 7);
  assert.equal(splitMore.state, 'waiting');
  assert.equal(splitMore.move_ids[0].qty, 10);

  // Refusal: all demand done
  const full = write(db, 'stock.picking', draft.id, { move_ids: [{ product_id: prodId, qty: 3, quantity: 3 }] });
  assert.throws(() => run(full, 'stock.picking', draft.id, 'Split'),
    /Nothing to split, all demand is done\. For split you need at least one line not fully fulfilled/);

  // Refusal: above demand
  const over = write(db, 'stock.picking', draft.id, { move_ids: [{ product_id: prodId, qty: 3, quantity: 4 }] });
  assert.throws(() => run(over, 'stock.picking', draft.id, 'Split'),
    /Can't split: quantities done can't be above demand/);

  // Valid split: demand 3, quantity 1
  const valBefore = valuationReport(db)[prodId].value;
  const typed = write(db, 'stock.picking', draft.id, { move_ids: [{ product_id: prodId, qty: 3, quantity: 1 }] });
  const afterSplit = run(typed, 'stock.picking', draft.id, 'Split');
  const kept = read(afterSplit, 'stock.picking', draft.id);
  const splitCopy = search(afterSplit, 'stock.picking').find((p) => p.backorder_id === draft.id);
  assert.ok(splitCopy);
  assert.equal(kept.state, 'ready');
  assert.equal(kept.move_ids[0].qty, 1);
  assert.equal(splitCopy.state, 'ready');
  assert.equal(splitCopy.move_ids[0].qty, 2);
  assert.equal(splitCopy.partner_id, kept.partner_id);
  assert.equal(splitCopy.origin, 'SO-TEST');
  assert.equal(splitCopy.picking_type, kept.picking_type);
  assert.equal(splitCopy.user_id ?? null, null);
  assert.equal(read(afterSplit, 'product', prodId).qty_available, 10);
  assert.equal(valuationReport(afterSplit)[prodId].value, valBefore);
});

test('U3: Split moves zero-quantity line whole, splits twice, and works with lots and packages', () => {
  let db = ensureMainWarehouse(seed());
  const p1 = stockProduct(db, { name: 'Lot Prod', qty: 0, tracking: 'lot' });
  db = p1.db;
  const p2 = stockProduct(db, { name: 'Plain Prod', qty: 5 });
  db = p2.db;
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const shelf1 = create(db, 'stock.location', { name: 'Shelf 1', parent_id: wh.lot_stock_id, usage: 'internal' });
  const pkgRes = create(shelf1.db, 'stock.quant.package', { name: 'PKG-SPLIT-1' });
  const rec = create(pkgRes.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: shelf1.id,
    move_ids: [{ product_id: p1.id, qty: 4, quantity: 4, lot_name: 'LOT-A', location_dest_id: shelf1.id, result_package_id: pkgRes.id }],
  });
  db = run(rec.db, 'stock.picking', rec.id, 'Validate');

  // Delivery with both lines: Lot Prod qty 4 (typed 1), Plain Prod qty 5 (typed 0 -> moves whole)
  const del = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft',
    move_ids: [{ product_id: p1.id, qty: 4 }, { product_id: p2.id, qty: 5 }],
  });
  db = run(del.db, 'stock.picking', del.id, 'Mark as Todo');
  let cur = read(db, 'stock.picking', del.id);
  db = write(db, 'stock.picking', del.id, {
    move_ids: cur.move_ids.map((m) => (m.product_id === p1.id ? { ...m, quantity: 1 } : { ...m, quantity: 0 })),
  });
  db = run(db, 'stock.picking', del.id, 'Split');
  const kept = read(db, 'stock.picking', del.id);
  const split1 = search(db, 'stock.picking').find((p) => p.backorder_id === del.id);
  assert.deepEqual(kept.move_ids.map((m) => [m.product_id, m.qty, m.lot_name, m.package_id, m.location_id]),
    [[p1.id, 1, 'LOT-A', pkgRes.id, shelf1.id]]);
  assert.deepEqual(split1.move_ids.map((m) => [m.product_id, m.qty]), [[p1.id, 3], [p2.id, 5]]);
  assert.equal(split1.state, 'ready');

  // Split twice: split split1 again (keep 2 of p1, 0 of p2)
  db = write(db, 'stock.picking', split1.id, {
    move_ids: split1.move_ids.map((m) => (m.product_id === p1.id ? { ...m, quantity: 2 } : { ...m, quantity: 0 })),
  });
  db = run(db, 'stock.picking', split1.id, 'Split');
  const split2 = search(db, 'stock.picking').find((p) => p.backorder_id === split1.id);
  assert.deepEqual(read(db, 'stock.picking', split1.id).move_ids.map((m) => [m.product_id, m.qty]), [[p1.id, 2]]);
  assert.deepEqual(split2.move_ids.map((m) => [m.product_id, m.qty]), [[p1.id, 1], [p2.id, 5]]);
  assert.equal(split2.state, 'ready');
});

/**
 * A warehouse whose deliveries are planned with every step up front, as Mizan planned them before push steps waited for
 * the step before (the planner's fixed path, the delivery route's push rules archived): their later steps exist, wait
 * and can be split. Transfers made that way keep working as they were made.
 */
const upFront = (db, wh) => search(db, 'stock.rule').filter((r) => r.route_id === read(db, 'stock.warehouse', wh.id).delivery_route_id && r.action === 'push')
  .reduce((acc, r) => write(acc, 'stock.rule', r.id, { active: false }), db);

test('Lifecycle: split of sale delivery, purchase receipt (then bill), and 2-step delivery pick', () => {
  let db = ensureMainWarehouse(seed());
  const prod = goods(db);
  // 1. Sale order split -> both validated -> full qty_delivered
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 4, price_unit: 50, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const soDel = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  db = write(db, 'stock.picking', soDel.id, { move_ids: soDel.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = run(db, 'stock.picking', soDel.id, 'Split');
  const soSplit = search(db, 'stock.picking').find((p) => p.backorder_id === soDel.id);
  assert.equal(soSplit.sale_id, so.id);
  assert.equal(soSplit.move_ids[0].so_line, 0);
  db = run(db, 'stock.picking', soDel.id, 'Validate');
  db = run(db, 'stock.picking', soSplit.id, 'Validate');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 4);

  // 2. Purchase receipt split -> both validated -> bill
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: prod.id, qty: 5, price_unit: 20, tax: 0 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const poRec = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  db = write(db, 'stock.picking', poRec.id, { move_ids: poRec.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  db = run(db, 'stock.picking', poRec.id, 'Split');
  const poSplit = search(db, 'stock.picking').find((p) => p.backorder_id === poRec.id);
  assert.equal(poSplit.purchase_id, po.id);
  db = run(db, 'stock.picking', poRec.id, 'Validate');
  db = run(db, 'stock.picking', poSplit.id, 'Validate');
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 5);
  db = run(db, 'purchase.order', po.id, 'Create Bill');
  const bill = search(db, 'account.move').find((m) => m.purchase_id === po.id);
  assert.equal(bill.invoice_line_ids[0].qty, 5);

  // 3. 2-step delivery's pick split
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  db = write(db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' });
  const so2 = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 3, price_unit: 50, tax: 0 }] });
  db = run(so2.db, 'sale.order', so2.id, 'Confirm');
  const pick1 = search(db, 'stock.picking').find((p) => p.sale_id === so2.id && p.picking_type === 'internal');
  db = write(db, 'stock.picking', pick1.id, { move_ids: pick1.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = run(db, 'stock.picking', pick1.id, 'Split');
  const pick2 = search(db, 'stock.picking').find((p) => p.backorder_id === pick1.id);
  assert.equal(read(db, 'stock.picking', pick1.id).move_ids[0].qty, 1);
  assert.equal(pick2.move_ids[0].qty, 2);
  // Each part pushes its own ship step once validated.
  db = run(db, 'stock.picking', pick1.id, 'Validate');
  const ship1 = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pick1.id);
  assert.equal(ship1.move_ids[0].qty, 1);
  db = run(db, 'stock.picking', ship1.id, 'Validate');
  db = run(db, 'stock.picking', pick2.id, 'Validate');
  const ship2 = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pick2.id);
  assert.equal(ship2.move_ids[0].qty, 2);
  db = run(db, 'stock.picking', ship2.id, 'Validate');
  assert.equal(read(db, 'sale.order', so2.id).order_line[0].qty_delivered, 3);
});

test('U4: Return opens draft with 0s, Return All / Clear, zero validation refusal, partial returns per lot', () => {
  const { db: db0, id: prodId } = stockProduct(seed(), { qty: 0, tracking: 'lot' });
  const rec = create(db0, 'stock.picking', {
    picking_type: 'incoming', state: 'ready',
    move_ids: [{ product_id: prodId, qty: 3, quantity: 3, lot_name: 'L1' }, { product_id: prodId, qty: 2, quantity: 2, lot_name: 'L2' }],
  });
  let db = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prodId, qty: 5, price_unit: 20, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  db = run(db, 'stock.picking', del.id, 'Validate');

  // Press Return -> draft with 0s
  const retOut = press(db, 'stock.picking', del.id, 'Return');
  const retId = Number(retOut.go.split('/').at(-1));
  db = retOut.db;
  const retRec = read(db, 'stock.picking', retId);
  assert.equal(retRec.state, 'draft');
  assert.equal(retRec.user_id ?? null, null);
  assert.deepEqual(retRec.move_ids.map((m) => [m.lot_name, m.qty]), [['L1', 0], ['L2', 0]]);

  // Mark as Todo refuses zeros
  assert.throws(() => run(db, 'stock.picking', retId, 'Mark as Todo'), /Please specify at least one non-zero quantity\./);

  // Draft return with zeros takes nothing from what is left to return
  const checkFull = returnPicking(db, read(db, 'stock.picking', del.id));
  assert.deepEqual(read(checkFull.db, 'stock.picking', checkFull.id).move_ids.map((m) => m.qty), [3, 2]);

  // Return All fills remaining, Clear sets 0
  db = run(db, 'stock.picking', retId, 'Return All');
  assert.deepEqual(read(db, 'stock.picking', retId).move_ids.map((m) => [m.lot_name, m.qty]), [['L1', 3], ['L2', 2]]);
  db = run(db, 'stock.picking', retId, 'Clear');
  assert.deepEqual(read(db, 'stock.picking', retId).move_ids.map((m) => [m.lot_name, m.qty]), [['L1', 0], ['L2', 0]]);

  // Return only L1 (qty 2), leave L2 at 0 -> L2 dropped on confirm
  db = write(db, 'stock.picking', retId, { move_ids: read(db, 'stock.picking', retId).move_ids.map((m) => (m.lot_name === 'L1' ? { ...m, qty: 2 } : m)) });
  db = run(db, 'stock.picking', retId, 'Mark as Todo');
  assert.deepEqual(read(db, 'stock.picking', retId).move_ids.map((m) => [m.lot_name, m.qty]), [['L1', 2]]);

  // Validate refuses if edited to zero
  const zeroReady = write(db, 'stock.picking', retId, { move_ids: read(db, 'stock.picking', retId).move_ids.map((m) => ({ ...m, qty: 0, quantity: 0 })) });
  assert.throws(() => run(zeroReady, 'stock.picking', retId, 'Validate'), /Please specify at least one non-zero quantity\./);

  db = run(db, 'stock.picking', retId, 'Validate');

  // Second return -> Return All takes what is left per lot (L1: 1, L2: 2)
  const ret2Out = press(db, 'stock.picking', del.id, 'Return');
  const ret2Id = Number(ret2Out.go.split('/').at(-1));
  db = run(ret2Out.db, 'stock.picking', ret2Id, 'Return All');
  assert.deepEqual(read(db, 'stock.picking', ret2Id).move_ids.map((m) => [m.lot_name, m.qty]), [['L1', 1], ['L2', 2]]);
});

test('U5: Exchange on return of delivery, validated before or after the return, cancel & recreate, return of exchange', () => {
  const { db: db0, id: prodId } = stockProduct(seed(), { qty: 10, cost: 10 });
  const so = create(db0, 'sale.order', { partner_id: 1, order_line: [{ product_id: prodId, qty: 5, price_unit: 20, tax: 0 }] });
  let db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  assert.equal(button('stock.picking', 'Exchange').when(del, db), false);
  db = run(db, 'stock.picking', del.id, 'Validate');

  // Return 2 of 5 (ready)
  const retOut = press(db, 'stock.picking', del.id, 'Return');
  const retId = Number(retOut.go.split('/').at(-1));
  db = write(retOut.db, 'stock.picking', retId, { move_ids: [{ ...read(retOut.db, 'stock.picking', retId).move_ids[0], qty: 2 }] });
  db = run(db, 'stock.picking', retId, 'Mark as Todo');
  const retReady = read(db, 'stock.picking', retId);
  assert.equal(button('stock.picking', 'Return').when(retReady, db), false);
  assert.equal(button('stock.picking', 'Exchange').when(retReady, db), true);

  // Create exchange while return is ready
  const exOut = press(db, 'stock.picking', retId, 'Exchange');
  const ex1Id = Number(exOut.go.split('/').at(-1));
  db = exOut.db;
  const ex1 = read(db, 'stock.picking', ex1Id);
  assert.equal(ex1.picking_type, 'outgoing');
  assert.equal(ex1.origin, `Return of ${retReady.name}`);
  assert.equal(ex1.sale_id, so.id);
  assert.equal(ex1.move_ids[0].so_line, 0);
  assert.equal(ex1.move_ids[0].qty, 2);
  assert.equal(ex1.return_of ?? null, null);
  assert.equal(ex1.exchange_of, retId);
  assert.equal(ex1.user_id ?? null, null);
  assert.equal(ex1.state, 'ready');

  // Second exchange refused while first is not cancelled
  assert.throws(() => run(db, 'stock.picking', retId, 'Exchange'), /This return already has an exchange/);

  // Validated before the return is done, the exchange counts on top until the goods come back.
  assert.equal(read(run(db, 'stock.picking', ex1Id, 'Validate'), 'sale.order', so.id).order_line[0].qty_delivered, 7);

  // Cancel exchange and create again
  db = run(db, 'stock.picking', ex1Id, 'Cancel');
  const ex2Out = press(db, 'stock.picking', retId, 'Exchange');
  const ex2Id = Number(ex2Out.go.split('/').at(-1));
  db = ex2Out.db;

  // Validate return -> delivered drops 5 -> 3; then validate exchange -> delivered goes 3 -> 5
  db = run(db, 'stock.picking', retId, 'Validate');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 3);
  db = run(db, 'stock.picking', ex2Id, 'Validate');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 5);

  // Return of the exchange works because exchange has return_of empty
  const retExOut = press(db, 'stock.picking', ex2Id, 'Return');
  const retExId = Number(retExOut.go.split('/').at(-1));
  db = run(retExOut.db, 'stock.picking', retExId, 'Return All');
  db = run(db, 'stock.picking', retExId, 'Mark as Todo');
  db = run(db, 'stock.picking', retExId, 'Validate');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 3);
});

test('U7: Responsible user_id on manual vs automated transfers, editability, My Transfers filter, groupBy', () => {
  const db0 = seed();
  const emp1 = create(db0, 'hr.employee', { name: 'Ali Keeper', user_login: 'ali', company_id: 1 });
  const prod = goods(emp1.db);
  setActor({ login: 'ali', name: 'Ali Keeper', isAdmin: false });
  try {
    const manual = create(emp1.db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: prod.id, qty: 1 }] });
    assert.equal(read(manual.db, 'stock.picking', manual.id).user_id, emp1.id);
    const filter = models['stock.picking'].filters.flat().find((f) => f.label === 'My Transfers');
    assert.ok(filter);
    assert.equal(filter.fn(read(manual.db, 'stock.picking', manual.id), manual.db), true);
    assert.ok(models['stock.picking'].groupBys.includes('user_id'));
    assert.ok(models['stock.picking'].list.includes('user_id'));
    assert.equal(models['stock.picking'].fields.user_id.optional, 'hide');

    // Editable until done
    const emp2 = create(manual.db, 'hr.employee', { name: 'Mona', user_login: 'mona', company_id: 1 });
    let db = write(emp2.db, 'stock.picking', manual.id, { user_id: emp2.id });
    assert.equal(read(db, 'stock.picking', manual.id).user_id, emp2.id);
    db = run(db, 'stock.picking', manual.id, 'Mark as Todo');
    db = run(db, 'stock.picking', manual.id, 'Validate');
    assert.throws(() => write(db, 'stock.picking', manual.id, { user_id: emp1.id }), /Completed transfers cannot be changed/);

    // Automated transfers have empty user_id: order, split, backorder, return, exchange, orderpoint
    const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 3, price_unit: 10, tax: 0 }] });
    db = run(so.db, 'sale.order', so.id, 'Confirm');
    const soDel = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
    assert.equal(soDel.user_id ?? null, null);
    db = write(db, 'stock.picking', soDel.id, { move_ids: soDel.move_ids.map((m) => ({ ...m, quantity: 1 })) });
    db = run(db, 'stock.picking', soDel.id, 'Split');
    const split = search(db, 'stock.picking').find((p) => p.backorder_id === soDel.id);
    assert.equal(split.user_id ?? null, null);
    db = write(db, 'stock.picking', split.id, { move_ids: split.move_ids.map((m) => ({ ...m, quantity: 1 })) });
    db = run(db, 'stock.picking', split.id, 'Validate', undefined, { backorder: true });
    assert.equal(read(db, 'stock.picking', split.id).user_id ?? null, null);
    const bo = search(db, 'stock.picking').find((p) => p.backorder_id === split.id);
    assert.equal(bo.user_id ?? null, null);
    const retOut = press(db, 'stock.picking', split.id, 'Return');
    const retId = Number(retOut.go.split('/').at(-1));
    assert.equal(read(retOut.db, 'stock.picking', retId).user_id ?? null, null);
    db = run(retOut.db, 'stock.picking', retId, 'Return All');
    db = run(db, 'stock.picking', retId, 'Mark as Todo');
    const exOut = press(db, 'stock.picking', retId, 'Exchange');
    const exId = Number(exOut.go.split('/').at(-1));
    assert.equal(read(exOut.db, 'stock.picking', exId).user_id ?? null, null);

    // Orderpoint/route transfer also has empty user_id
    const wh = search(exOut.db, 'stock.warehouse').find((w) => w.code === 'WH');
    db = write(exOut.db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' });
    const soRoute = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 1, price_unit: 10, tax: 0 }] });
    db = run(soRoute.db, 'sale.order', soRoute.id, 'Confirm');
    for (const p of search(db, 'stock.picking').filter((x) => x.sale_id === soRoute.id)) {
      assert.equal(p.user_id ?? null, null);
    }
    const opRes = create(db, 'stock.picking', {
      picking_type: 'internal', state: 'draft', orderpoint_id: 1, move_ids: [{ product_id: prod.id, qty: 1 }],
    });
    assert.equal(read(opRes.db, 'stock.picking', opRes.id).user_id ?? null, null);
  } finally {
    setActor(null);
  }
});

test('Multi-company, user of another company, nonexistent transfer, and applyDiff rules', () => {
  const main = ensureMainCompany(ensureMainWarehouse(seed()));
  const c2Res = createCompany(main, { name: 'Second Co', currency_id: read(main, 'res.company', 1).currency_id });
  const c2 = c2Res.id ?? search(c2Res.db, 'res.company').find((c) => c.name === 'Second Co').id;
  let db = ensureMainWarehouse(c2Res.db, c2);
  const p = stockProduct(db, { name: 'Co2 Prod', qty: 0 });
  db = p.db;

  setActiveCompany(c2);
  let base;
  try {
    const rec = create(db, 'stock.picking', { picking_type: 'incoming', company_id: c2, state: 'ready', move_ids: [{ product_id: p.id, qty: 6, quantity: 6 }] });
    db = run(rec.db, 'stock.picking', rec.id, 'Validate');
    const del = create(db, 'stock.picking', { picking_type: 'outgoing', company_id: c2, state: 'draft', move_ids: [{ product_id: p.id, qty: 4 }] });
    db = run(del.db, 'stock.picking', del.id, 'Mark as Todo');
    base = db;

    // Non-existent transfer
    assert.throws(() => button('stock.picking', 'Split').run(db, { id: 999999, state: 'ready' }), /Transfer not found/);
    assert.throws(() => button('stock.picking', 'Return').run(db, { id: 999999, state: 'done' }), /Transfer not found/);
  } finally {
    setActiveCompany(null);
  }

  // User of company 1 cannot operate on company 2 transfer
  const c2DelPre = search(base, 'stock.picking').find((x) => (x.company_id ?? 1) === c2 && x.picking_type === 'outgoing');
  setActiveCompany(1);
  try {
    assert.throws(() => button('stock.picking', 'Split').run(base, c2DelPre), /not accessible in this company/);
  } finally {
    setActiveCompany(null);
  }

  const c2Del = read(base, 'stock.picking', (base.records['stock.picking'] ?? []).find((x) => (x.company_id ?? 1) === c2 && x.picking_type === 'outgoing').id);

  // applyDiff accepts split, return, and exchange made by a client (non-admin)
  const splitNext = run(write(base, 'stock.picking', c2Del.id, { move_ids: c2Del.move_ids.map((m) => ({ ...m, quantity: 2 })) }), 'stock.picking', c2Del.id, 'Split');
  db = sync(base, splitNext);
  const doneNext = run(db, 'stock.picking', c2Del.id, 'Validate');
  db = sync(db, doneNext);
  const retOut = press(db, 'stock.picking', c2Del.id, 'Return');
  const retId = Number(retOut.go.split('/').at(-1));
  let retNext = run(retOut.db, 'stock.picking', retId, 'Return All');
  retNext = run(retNext, 'stock.picking', retId, 'Mark as Todo');
  db = sync(db, retNext);
  const exOut = press(db, 'stock.picking', retId, 'Exchange');
  db = sync(db, exOut.db);
  const ex = (db.records['stock.picking'] ?? []).find((x) => x.exchange_of === retId);
  assert.ok(ex);

  // applyDiff refuses hand edits to exchange_of, backorder_id, or date_deadline on an existing transfer
  const patchPick = (id, patch) => ({
    ...db,
    records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((x) => (x.id === id ? { ...x, ...patch } : x)) },
  });
  assert.throws(() => sync(db, patchPick(c2Del.id, { exchange_of: retId })), /Exchange link cannot be changed|Completed transfers/);
  const forge = (vals) => ({ ...db, seq: { ...db.seq, 'stock.picking': ex.id + 1 }, records: { ...db.records, 'stock.picking': [...db.records['stock.picking'], { ...ex, id: ex.id + 1, name: 'FORGED', state: 'draft', ...vals }] } });
  assert.throws(() => sync(db, forge({})), /already has an exchange/);
  assert.throws(() => sync(db, forge({ exchange_of: c2Del.id })), /only available on a return of a delivery/);
  assert.throws(() => sync(db, patchPick(ex.id, { exchange_of: null })), /Exchange link cannot be changed/);
  assert.throws(() => sync(db, patchPick(ex.id, { backorder_id: c2Del.id })), /Backorder link cannot be changed/);
  assert.throws(() => sync(db, patchPick(ex.id, { date_deadline: addDays(today(), 5) })), /Deadline/);
});

test('a split keeps the lot, shelf and package the moved part asked for, and a part of a package is loose', () => {
  let db = ensureMainWarehouse(seed());
  const stock = search(db, 'stock.warehouse').find((w) => w.code === 'WH').lot_stock_id;
  const shelf = create(db, 'stock.location', { name: 'Shelf S', parent_id: stock, usage: 'internal' });
  const p = stockProduct(shelf.db, { name: 'Two lots', qty: 0, tracking: 'lot' });
  const rec = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [
    { product_id: p.id, qty: 5, quantity: 5, lot_name: 'A' }, { product_id: p.id, qty: 5, quantity: 5, lot_name: 'B', location_dest_id: shelf.id }] });
  db = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const del = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: p.id, qty: 4, lot_name: 'B', location_id: shelf.id }] });
  db = run(del.db, 'stock.picking', del.id, 'Mark as Todo');
  db = write(db, 'stock.picking', del.id, { move_ids: read(db, 'stock.picking', del.id).move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = run(db, 'stock.picking', del.id, 'Split');
  const rest = search(db, 'stock.picking').find((x) => x.backorder_id === del.id);
  assert.equal(rest.state, 'ready');
  assert.deepEqual(rest.move_ids.map((m) => [m.qty, m.lot_name, m.location_id]), [[3, 'B', shelf.id]]);
});

test('splitting a step divides every transfer that waits for it, lot by lot', () => {
  let db = ensureMainWarehouse(seed());
  const p = stockProduct(db, { name: 'Branches', qty: 10 });
  const wh = search(p.db, 'stock.warehouse').find((w) => w.code === 'WH');
  db = upFront(write(p.db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' }), wh);
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: p.id, qty: 5, price_unit: 10, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const pick = search(db, 'stock.picking').find((x) => x.sale_id === so.id && x.picking_type === 'internal');
  const ship = search(db, 'stock.picking').find((x) => x.move_orig_picking_id === pick.id);
  const typed = (id, quantity) => write(db, 'stock.picking', id, { move_ids: read(db, 'stock.picking', id).move_ids.map((m) => ({ ...m, quantity })) });
  db = run(typed(ship.id, 2), 'stock.picking', ship.id, 'Split'); // ships 2 and 3 now wait for the pick of 5
  const before = db;
  db = run(typed(pick.id, 1), 'stock.picking', pick.id, 'Split'); // picks 1 and 4
  const pick2 = search(db, 'stock.picking').find((x) => x.backorder_id === pick.id);
  const waitingFor = (id) => search(db, 'stock.picking').filter((x) => x.move_orig_picking_id === id).flatMap((x) => x.move_ids.map((m) => m.qty)).reduce((s, q) => s + q, 0);
  assert.deepEqual([waitingFor(pick.id), waitingFor(pick2.id)], [1, 4]);
  assert.ok(search(db, 'stock.picking').every((x) => x.move_ids.length));
  db = sync(before, db);
  db = sync(db, run(db, 'stock.picking', pick.id, 'Validate'));
  db = typed(pick2.id, 1); // one of its four is picked, the rest is a backorder
  db = sync(db, run(db, 'stock.picking', pick2.id, 'Validate', undefined, { backorder: true }));
  const pick3 = search(db, 'stock.picking').find((x) => x.backorder_id === pick2.id);
  assert.deepEqual([waitingFor(pick3.id), pick3.move_ids[0].qty], [3, 3]);
  db = run(db, 'stock.picking', pick3.id, 'Validate');
  for (const x of search(db, 'stock.picking').filter((y) => y.sale_id === so.id && y.picking_type === 'outgoing')) db = run(db, 'stock.picking', x.id, 'Validate');
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 5);
});

test('a later step with lines per lot gives the split the same lot', () => {
  const p = stockProduct(ensureMainWarehouse(seed()), { name: 'Step lots', qty: 0, tracking: 'lot' });
  const lots = [{ product_id: p.id, qty: 2, quantity: 2, lot_name: 'A' }, { product_id: p.id, qty: 2, quantity: 2, lot_name: 'B' }];
  const rec = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: lots });
  let db = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const bare = lots.map(({ quantity: _q, ...l }) => l);
  const first = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', move_ids: bare });
  const second = create(first.db, 'stock.picking', { picking_type: 'outgoing', state: 'waiting', move_orig_picking_id: first.id, move_ids: bare });
  db = run(second.db, 'stock.picking', first.id, 'Mark as Todo');
  db = write(db, 'stock.picking', first.id, { move_ids: read(db, 'stock.picking', first.id).move_ids.map((m) => ({ ...m, quantity: m.lot_name === 'A' ? 2 : 0 })) });
  db = run(db, 'stock.picking', first.id, 'Split');
  const copy = search(db, 'stock.picking').find((x) => x.backorder_id === first.id);
  const next = search(db, 'stock.picking').find((x) => x.move_orig_picking_id === copy.id);
  assert.deepEqual(read(db, 'stock.picking', second.id).move_ids.map((m) => [m.lot_name, m.qty]), [['A', 2]]);
  assert.deepEqual(next.move_ids.map((m) => [m.lot_name, m.qty]), [['B', 2]]);
});

test('a draft return has no exchange, whoever sends it', () => {
  const p = stockProduct(seed(), { qty: 5 });
  const del = create(p.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: p.id, qty: 2 }] });
  const out = press(run(del.db, 'stock.picking', del.id, 'Validate'), 'stock.picking', del.id, 'Return');
  const ret = Number(out.go.split('/').at(-1));
  assert.throws(() => create(out.db, 'stock.picking', { picking_type: 'outgoing', exchange_of: ret, state: 'draft', move_ids: [{ product_id: p.id, qty: 1 }] }), /only available on a return of a delivery/);
});

test('a pick validated short without a backorder cancels the waiting delivery that gets nothing', () => {
  const p = stockProduct(ensureMainWarehouse(seed()), { name: 'Short', qty: 10 });
  const wh = search(p.db, 'stock.warehouse').find((w) => w.code === 'WH');
  let db = upFront(write(p.db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' }), wh);
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: p.id, qty: 5, price_unit: 10, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const typed = (id, quantity) => write(db, 'stock.picking', id, { move_ids: read(db, 'stock.picking', id).move_ids.map((m) => ({ ...m, quantity })) });
  const pick = search(db, 'stock.picking').find((x) => x.sale_id === so.id && x.picking_type === 'internal');
  const ship = search(db, 'stock.picking').find((x) => x.move_orig_picking_id === pick.id);
  db = run(typed(ship.id, 2), 'stock.picking', ship.id, 'Split');
  db = run(typed(pick.id, 2), 'stock.picking', pick.id, 'Validate', undefined, { backorder: false });
  const ships = search(db, 'stock.picking').filter((x) => x.move_orig_picking_id === pick.id).sort((a, b) => a.id - b.id);
  assert.deepEqual(ships.map((x) => [x.state, x.move_ids[0].qty]), [['ready', 2], ['cancel', 3]]);
});

test('a wave that takes one line of a pick moves every delivery part waiting for that line', () => {
  let db = ensureMainWarehouse(seed());
  db = { ...db, settings: { ...db.settings, group_stock_picking_wave: true, group_stock_picking_batch: true } };
  const a = stockProduct(db, { name: 'Wave A' });
  const b = stockProduct(a.db, { name: 'Wave B' });
  const wh = search(b.db, 'stock.warehouse').find((w) => w.code === 'WH');
  db = upFront(write(b.db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' }), wh);
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [a, b].map((p) => ({ product_id: p.id, qty: 5, price_unit: 10, tax: 0 })) });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const pick = search(db, 'stock.picking').find((x) => x.sale_id === so.id && x.picking_type === 'internal');
  const ship = search(db, 'stock.picking').find((x) => x.move_orig_picking_id === pick.id);
  db = write(db, 'stock.picking', ship.id, { move_ids: ship.move_ids.map((m) => ({ ...m, quantity: 2 })) });
  db = run(db, 'stock.picking', ship.id, 'Split');
  db = addToWave(db, [{ picking_id: pick.id, index: 0 }]).db;
  const waved = search(db, 'stock.picking').find((x) => x.picking_type === 'internal' && x.id !== pick.id && x.move_ids.some((m) => m.product_id === a.id));
  const total = (id) => search(db, 'stock.picking').filter((x) => x.move_orig_picking_id === id).flatMap((x) => x.move_ids)
    .reduce((sums, m) => ({ ...sums, [m.product_id]: (sums[m.product_id] ?? 0) + m.qty }), {});
  assert.deepEqual([total(waved.id), total(pick.id)], [{ [a.id]: 5 }, { [b.id]: 5 }]);
});
