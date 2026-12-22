import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { apps, findLeaf, models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { receive } from './models/valuation.js';
import { addToBatch, confirmBatch, validateBatch } from './models/batch.js';
import { addToWave, mergeBatches } from './models/wave.js';
import { freeQty, quantReservationMap, returnPicking } from './models/picking.js';
import { putInPack } from './models/put-in-pack.js';
import { categoryPath } from './models/productconfig-helpers.js';
import { locationCompleteName } from './models/location-fields.js';
import { receiptStatus } from './models/purchase-receipts.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);

function setupWarehouseAndProducts() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const pA = create(db, 'product', { name: 'Prod A', type: 'goods', cost: 10, list_price: 20 });
  const pB = create(pA.db, 'product', { name: 'Prod B', type: 'goods', cost: 15, list_price: 30 });
  db = receive(pB.db, pA.id, 50, 10, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });
  db = receive(db, pB.id, 50, 15, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });
  return { db, w, pA: pA.id, pB: pB.id };
}

test('A1-A4 & B3: addToWave splits partial lines into ready new transfer without backorder/origin, keeps full transfer unsplit, creates in_progress wave with BATCH/', () => {
  const { db: base, w, pA, pB } = setupWarehouseAndProducts();
  const rec = create(base, 'stock.picking', {
    picking_type_id: w.in_type_id,
    partner_id: 2,
    origin: 'SRC-00036',
    scheduled_date: '2026-12-20',
    state: 'ready',
    move_ids: [
      { product_id: pA, qty: 5 },
      { product_id: pB, qty: 3 },
    ],
  });
  let db = rec.db;
  const orig = read(db, 'stock.picking', rec.id);

  // Add 1 of 2 lines to a new wave.
  const out = addToWave(db, [{ picking_id: rec.id, index: 0 }], { mode: 'new', user_id: 1 });
  db = out.db;
  assert.match(out.go, /^#\/inventory\/waves\/\d+$/);
  const waveId = Number(out.go.split('/').pop());
  const wave = read(db, 'stock.picking.batch', waveId);

  // A4 & B3: in progress at once, is_wave true, BATCH/ sequence.
  assert.equal(wave.is_wave, true);
  assert.equal(wave.state, 'in_progress');
  assert.match(wave.name, /^BATCH\/\d{5}$/);
  assert.equal(wave.user_id, 1);
  assert.equal(wave.picking_type_id, w.in_type_id);
  assert.equal(wave.picking_lines.length, 1);

  const splitId = wave.picking_lines[0].picking_id;
  assert.notEqual(splitId, rec.id);
  const split = read(db, 'stock.picking', splitId);
  const oldAfter = read(db, 'stock.picking', rec.id);

  // A2 MEASURED: same partner, type, company, locations, scheduled date, state ready; backorder_id empty, origin empty.
  assert.equal(split.partner_id, orig.partner_id);
  assert.equal(split.picking_type_id, orig.picking_type_id);
  assert.equal(split.picking_type, orig.picking_type);
  assert.equal(split.company_id ?? 1, orig.company_id ?? 1);
  assert.equal(split.location_id, orig.location_id);
  assert.equal(split.location_dest_id, orig.location_dest_id);
  assert.equal(split.scheduled_date, orig.scheduled_date);
  assert.equal(split.state, 'ready');
  assert.equal(split.backorder_id ?? null, null);
  assert.equal(split.origin ?? '', '');
  assert.deepEqual(split.move_ids.map((m) => [m.product_id, m.qty]), [[pA, 5]]);
  assert.equal(split.batch_id, waveId);

  // Old transfer keeps B 3 and joins nothing.
  assert.deepEqual(oldAfter.move_ids.map((m) => [m.product_id, m.qty]), [[pB, 3]]);
  assert.equal(oldAfter.batch_id, null);

  // A3 MEASURED: when every line of a transfer is added, the transfer itself joins without a split.
  const rec2 = create(db, 'stock.picking', {
    picking_type_id: w.in_type_id,
    partner_id: 2,
    origin: 'FULL-TRANSFER',
    state: 'ready',
    move_ids: [{ product_id: pA, qty: 2 }, { product_id: pB, qty: 4 }],
  });
  const countBefore = search(rec2.db, 'stock.picking').length;
  const addedFull = addToWave(rec2.db, [{ picking_id: rec2.id, index: 0 }, { picking_id: rec2.id, index: 1 }], { mode: 'existing', wave_id: waveId });
  db = addedFull.db;
  assert.equal(search(db, 'stock.picking').length, countBefore);
  assert.equal(read(db, 'stock.picking', rec2.id).batch_id, waveId);
  assert.deepEqual(read(db, 'stock.picking.batch', waveId).picking_lines.map((l) => l.picking_id), [splitId, rec2.id]);

  // B3 MEASURED: validating wave sets all its transfers to done and wave to done.
  db = run(db, 'stock.picking.batch', waveId, 'Validate').db;
  assert.equal(read(db, 'stock.picking.batch', waveId).state, 'done');
  assert.equal(read(db, 'stock.picking', splitId).state, 'done');
  assert.equal(read(db, 'stock.picking', rec2.id).state, 'done');
  assert.equal(read(db, 'stock.picking', rec.id).state, 'ready');
});

test('A5 MEASURED & RULE refusals in addToWave', () => {
  const { db: base, w, pA } = setupWarehouseAndProducts();
  const r1 = create(base, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', partner_id: 2, move_ids: [{ product_id: pA, qty: 2 }] });
  const d1 = create(r1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 2 }] });
  const dDone = create(d1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'done', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const dCanc = create(dDone.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'cancel', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const dWait = create(dCanc.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'waiting', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const d2 = create(dWait.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  let db = d2.db;

  // No line selected
  assert.throws(() => addToWave(db, [], { mode: 'new' }), /line/i);

  // Lines of two operation types for a new wave -> exact MEASURED message
  assert.throws(
    () => addToWave(db, [{ picking_id: r1.id, index: 0 }, { picking_id: d1.id, index: 0 }], { mode: 'new' }),
    /The selected transfers should belong to the same operation type/,
  );

  // Done, cancelled, waiting transfers refused
  assert.throws(() => addToWave(db, [{ picking_id: dDone.id, index: 0 }], { mode: 'new' }), /done/i);
  assert.throws(() => addToWave(db, [{ picking_id: dCanc.id, index: 0 }], { mode: 'new' }), /cancel/i);
  assert.throws(() => addToWave(db, [{ picking_id: dWait.id, index: 0 }], { mode: 'new' }), /ready|waiting/i);

  // Create wave for d1
  const out = addToWave(db, [{ picking_id: d1.id, index: 0 }], { mode: 'new' });
  db = out.db;
  const waveId = Number(out.go.split('/').pop());
  const wave = read(db, 'stock.picking.batch', waveId);

  // Lines already in an open wave refused
  assert.throws(() => addToWave(db, [{ picking_id: d1.id, index: 0 }], { mode: 'new' }), /open wave|already/i);

  // Existing wave of another type refused, naming the batch/wave and the incompatible transfer(s)
  const r1Name = read(db, 'stock.picking', r1.id).name;
  assert.throws(
    () => addToWave(db, [{ picking_id: r1.id, index: 0 }], { mode: 'existing', wave_id: waveId }),
    (err) => err.message.includes(wave.name) && err.message.includes(r1Name),
  );

  // Two companies refused
  const c2 = createCompany(db, { name: 'Co 2' });
  const w2Db = ensureMainWarehouse(c2.db, c2.id);
  const w2 = wh(w2Db, c2.id);
  const pC2 = create(w2Db, 'stock.picking', { company_id: c2.id, picking_type_id: w2.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  assert.throws(() => addToWave(pC2.db, [{ picking_id: d2.id, index: 0 }, { picking_id: pC2.id, index: 0 }], { mode: 'new' }), /same company/i);
  assert.throws(() => addToWave(pC2.db, [{ picking_id: pC2.id, index: 0 }], { mode: 'existing', wave_id: waveId }), /same company/i);

  // Existing wave that is done or cancelled refused
  const doneWaveDb = run(db, 'stock.picking.batch', waveId, 'Validate').db;
  assert.throws(() => addToWave(doneWaveDb, [{ picking_id: d2.id, index: 0 }], { mode: 'existing', wave_id: waveId }), /draft|in-progress|wave/i);

  const cancWave = write(db, 'stock.picking.batch', waveId, { state: 'cancel' });
  assert.throws(() => addToWave(cancWave, [{ picking_id: d2.id, index: 0 }], { mode: 'existing', wave_id: waveId }), /draft|in-progress|wave/i);
});

test('A6: transfer in normal batch: partial lines leave for wave, full lines leave batch and join wave, empty auto batch is cancelled', () => {
  const { db: base, w, pA, pB } = setupWarehouseAndProducts();
  const t1 = create(base, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 2 }, { product_id: pB, qty: 3 }] });
  const t2 = create(t1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  let db = addToBatch(t2.db, [t1.id], { mode: 'new' }).db;
  const manualBatchId = search(db, 'stock.picking.batch').at(-1).id;
  db = confirmBatch(db, read(db, 'stock.picking.batch', manualBatchId));

  // Partial split: only line 0 of t1 leaves for wave; t1 stays in manualBatchId with line 1.
  const res1 = addToWave(db, [{ picking_id: t1.id, index: 0 }], { mode: 'new' });
  db = res1.db;
  const waveId = Number(res1.go.split('/').pop());
  assert.equal(read(db, 'stock.picking', t1.id).batch_id, manualBatchId);
  assert.deepEqual(read(db, 'stock.picking', t1.id).move_ids.map((m) => m.product_id), [pB]);
  assert.equal(read(db, 'stock.picking.batch', manualBatchId).state, 'in_progress');

  // All remaining lines of t1 go to wave: t1 leaves manualBatchId without split and joins wave.
  db = addToWave(db, [{ picking_id: t1.id, index: 0 }], { mode: 'existing', wave_id: waveId }).db;
  assert.equal(read(db, 'stock.picking', t1.id).batch_id, waveId);
  assert.deepEqual(read(db, 'stock.picking.batch', manualBatchId).picking_lines, []);
  assert.equal(read(db, 'stock.picking.batch', manualBatchId).state, 'in_progress');

  // Automatic batch left empty is cancelled.
  const autoB = create(db, 'stock.picking.batch', { picking_type_id: w.out_type_id, is_auto: true, state: 'in_progress', name: 'BATCH/00099', picking_lines: [{ picking_id: t2.id }] });
  db = addToWave(autoB.db, [{ picking_id: t2.id, index: 0 }], { mode: 'existing', wave_id: waveId }).db;
  assert.equal(read(db, 'stock.picking', t2.id).batch_id, waveId);
  assert.equal(read(db, 'stock.picking.batch', autoB.id).state, 'cancel');
  assert.deepEqual(read(db, 'stock.picking.batch', autoB.id).picking_lines, []);
});

test('A7: Add to Wave action on transfer list and transfer form opens wizard with open lines ticked and executes addToWave', () => {
  const { db: base, w, pA, pB } = setupWarehouseAndProducts();
  const p = create(base, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'ready',
    partner_id: 1,
    move_ids: [
      { product_id: pA, qty: 4, lot_name: '' },
      { product_id: pB, qty: 2, quantity: 0 },
      { product_id: pB, qty: 3 },
    ],
  });
  let db = p.db;
  const listAction = models['stock.picking'].listActions.find((a) => a.label === 'Add to Wave');
  const formAction = models['stock.picking'].menuActions.find((a) => a.label === 'Add to Wave');
  assert.ok(listAction && formAction);

  const listWiz = listAction.wizard(db, [p.id]);
  assert.equal(listWiz.title, 'Add to Wave');
  const linesField = listWiz.fields.find((f) => f.type === 'one2many');
  assert.ok(linesField, 'wizard has a line list field');
  // Only the 2 open lines (index 0 and index 2) are listed, all ticked at first.
  assert.equal(linesField.default.length, 2);
  assert.ok(linesField.default.every((l) => l.selected === true));
  assert.deepEqual(linesField.default.map((l) => [l.picking_id, l.index, l.qty]), [[p.id, 0, 4], [p.id, 2, 3]]);

  // Untick second open line and run from list action.
  const chosenRows = linesField.default.map((l, idx) => (idx === 0 ? l : { ...l, selected: false }));
  const res = listAction.run(db, [p.id], { line_ids: chosenRows, mode: 'new', user_id: 1 });
  db = res.db;
  const waveId = Number(res.go.split('/').pop());
  assert.equal(read(db, 'stock.picking.batch', waveId).is_wave, true);
  assert.deepEqual(read(db, 'stock.picking', p.id).move_ids.map((m) => m.product_id), [pB, pB]);

  // Form action works for single transfer (only the 1 open line is listed, leaving the 0-qty line behind).
  const formWiz = formAction.wizard(db, read(db, 'stock.picking', p.id));
  const formLines = formWiz.fields.find((f) => f.type === 'one2many').default;
  assert.equal(formLines.length, 1);
  const formRes = formAction.run(db, read(db, 'stock.picking', p.id), { line_ids: formLines, mode: 'existing', wave_id: waveId });
  assert.equal(read(formRes.db, 'stock.picking.batch', waveId).picking_lines.length, 2);
  assert.deepEqual(read(formRes.db, 'stock.picking', p.id).move_ids.map((m) => [m.product_id, m.quantity]), [[pB, 0]]);
  // When a transfer only has open lines and all are ticked, the form action adds the transfer itself without splitting.
  const pOpen = create(formRes.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 2 }] });
  const pOpenWiz = formAction.wizard(pOpen.db, read(pOpen.db, 'stock.picking', pOpen.id));
  const pOpenRes = formAction.run(pOpen.db, read(pOpen.db, 'stock.picking', pOpen.id), { line_ids: pOpenWiz.fields.find((f) => f.type === 'one2many').default, mode: 'existing', wave_id: waveId });
  assert.equal(read(pOpenRes.db, 'stock.picking', pOpen.id).batch_id, waveId);
});

test('B1-B4: menus, filters, sequences, Confirm/Validate/Cancel, and merge action with rules & messages', () => {
  const { db: base, w, pA } = setupWarehouseAndProducts();
  const invApp = apps.find((a) => a.id === 'inventory');
  const batchLeaf = findLeaf(invApp, 'batches');
  const waveLeaf = findLeaf(invApp, 'waves');
  assert.ok(batchLeaf && waveLeaf);
  assert.equal(waveLeaf.label, 'Wave Transfers');
  assert.equal(waveLeaf.model, 'stock.picking.batch');

  const d1 = create(base, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const d2 = create(d1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const d3 = create(d2.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const r1 = create(d3.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', partner_id: 2, move_ids: [{ product_id: pA, qty: 1 }] });
  let db = r1.db;

  const w1 = create(db, 'stock.picking.batch', { is_wave: true, picking_type_id: w.out_type_id, picking_lines: [{ picking_id: d1.id }], description: 'Wave 1' });
  const w2 = create(w1.db, 'stock.picking.batch', { is_wave: true, picking_type_id: w.out_type_id, picking_lines: [{ picking_id: d2.id }] });
  const b1 = create(w2.db, 'stock.picking.batch', { is_wave: false, picking_type_id: w.out_type_id, picking_lines: [{ picking_id: d3.id }] });
  const wOtherType = create(b1.db, 'stock.picking.batch', { is_wave: true, picking_type_id: w.in_type_id, picking_lines: [{ picking_id: r1.id }] });
  db = wOtherType.db;

  // Menu domains filter waves vs batches.
  assert.equal(waveLeaf.domain(read(db, 'stock.picking.batch', w1.id)), true);
  assert.equal(waveLeaf.domain(read(db, 'stock.picking.batch', b1.id)), false);
  assert.equal(batchLeaf.domain(read(db, 'stock.picking.batch', b1.id)), true);
  assert.equal(batchLeaf.domain(read(db, 'stock.picking.batch', w1.id)), false);

  // Batches and waves share one sequence (measured).
  db = run(db, 'stock.picking.batch', w1.id, 'Confirm').db;
  db = run(db, 'stock.picking.batch', b1.id, 'Confirm').db;
  assert.match(read(db, 'stock.picking.batch', w1.id).name, /^BATCH\/\d{5}$/);
  assert.match(read(db, 'stock.picking.batch', b1.id).name, /^BATCH\/\d{5}$/);
  assert.equal(read(db, 'stock.picking.batch', w1.id).description, 'Wave 1');

  // Filters: Draft, In Progress, Done.
  const filterFns = Object.fromEntries(models['stock.picking.batch'].filters.flat().map((f) => [f.id, f.fn]));
  assert.ok(filterFns.draft && filterFns.in_progress && filterFns.done);
  assert.equal(filterFns.in_progress(read(db, 'stock.picking.batch', w1.id)), true);
  assert.equal(filterFns.draft(read(db, 'stock.picking.batch', w2.id)), true);

  // Merge refusals.
  const mergeAction = models['stock.picking.batch'].listActions.find((a) => a.label === 'Merge');
  assert.ok(mergeAction);
  assert.throws(() => mergeBatches(db, [w1.id]), /Please select at least two batch\/wave transfers to merge\./);
  assert.throws(() => mergeBatches(db, [w1.id, b1.id]), /Batch transfers cannot be merged with wave transfers and vice versa\./);
  assert.throws(() => mergeBatches(db, [w1.id, wOtherType.id]), /operation type/i);

  // Two companies refusal on merge.
  const c2 = createCompany(db, { name: 'Co 2' });
  const w2Db = ensureMainWarehouse(c2.db, c2.id);
  const wh2 = wh(w2Db, c2.id);
  const pC2 = create(w2Db, 'stock.picking', { company_id: c2.id, picking_type_id: wh2.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const wC2 = create(pC2.db, 'stock.picking.batch', { company_id: c2.id, is_wave: true, picking_type_id: wh2.out_type_id, picking_lines: [{ picking_id: pC2.id }] });
  assert.throws(() => mergeBatches(wC2.db, [w1.id, wC2.id]), /company/i);

  // Merge w2 into w1.
  db = mergeAction.run(db, [w1.id, w2.id]).db;
  assert.deepEqual(read(db, 'stock.picking.batch', w1.id).picking_lines.map((l) => l.picking_id), [d1.id, d2.id]);
  assert.equal(read(db, 'stock.picking.batch', w2.id).state, 'cancel');
  assert.deepEqual(read(db, 'stock.picking.batch', w2.id).picking_lines, []);

  // Merge with done or cancelled refused.
  assert.throws(() => mergeBatches(db, [w1.id, w2.id]), /You cannot merge done or cancelled batch\/wave transfers\./);
  const validated = run(db, 'stock.picking.batch', w1.id, 'Validate').db;
  assert.equal(filterFns.done(read(validated, 'stock.picking.batch', w1.id)), true);
  assert.throws(() => mergeBatches(validated, [w1.id, wOtherType.id]), /You cannot merge done or cancelled batch\/wave transfers\./);

  // Cancel a wave.
  const cancelled = run(db, 'stock.picking.batch', wOtherType.id, 'Cancel').db;
  assert.equal(read(cancelled, 'stock.picking.batch', wOtherType.id).state, 'cancel');
});

test('PO and SO transfers split via Add to Wave yield identical received/delivered quantities, order status, bill and invoice as unsplit', () => {
  const { db: base, pA, pB } = setupWarehouseAndProducts();

  // Purchase Order flow: compare split vs unsplit.
  const runPoFlow = (withSplit) => {
    const po = create(base, 'purchase.order', {
      partner_id: 2,
      order_line: [
        { product_id: pA, qty: 4, price_unit: 10, tax: 0 },
        { product_id: pB, qty: 6, price_unit: 15, tax: 0 },
      ],
    });
    let db = run(po.db, 'purchase.order', po.id, 'Confirm Order').db;
    const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
    if (withSplit) {
      const out = addToWave(db, [{ picking_id: receipt.id, index: 0 }], { mode: 'new' });
      db = out.db;
      const waveId = Number(out.go.split('/').pop());
      db = run(db, 'stock.picking.batch', waveId, 'Validate').db;
      // Only A received so far -> partial!
      assert.equal(receiptStatus(read(db, 'purchase.order', po.id), db), 'partial');
      assert.equal(read(db, 'purchase.order', po.id).receipt_done, false);
      // Now validate remaining receipt.
      db = run(db, 'stock.picking', receipt.id, 'Validate').db;
    } else {
      db = run(db, 'stock.picking', receipt.id, 'Validate').db;
    }
    const poAfter = read(db, 'purchase.order', po.id);
    const billRes = run(db, 'purchase.order', po.id, 'Create Bill');
    const billId = Number(billRes.go.split('/').pop());
    const bill = read(billRes.db, 'account.move', billId);
    return {
      qtyDelivered: poAfter.order_line.map((l) => l.qty_delivered),
      receiptDone: poAfter.receipt_done,
      status: receiptStatus(poAfter, billRes.db),
      invoiceStatus: poAfter.invoice_status,
      billLines: bill.invoice_line_ids.map((l) => [l.product_id, l.qty, l.price_unit]),
      stockA: read(billRes.db, 'product', pA).qty_available,
      stockB: read(billRes.db, 'product', pB).qty_available,
    };
  };
  assert.deepEqual(runPoFlow(true), runPoFlow(false));

  // Sale Order flow (delivery-based invoicing): compare split vs unsplit.
  const runSoFlow = (withSplit) => {
    let db = write(base, 'product', pA, { invoice_policy: 'delivery' });
    db = write(db, 'product', pB, { invoice_policy: 'delivery' });
    const so = create(db, 'sale.order', {
      partner_id: 1,
      order_line: [
        { product_id: pA, qty: 3, price_unit: 20, tax: 0 },
        { product_id: pB, qty: 2, price_unit: 30, tax: 0 },
      ],
    });
    db = run(so.db, 'sale.order', so.id, 'Confirm').db;
    const delivery = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
    if (withSplit) {
      const out = addToWave(db, [{ picking_id: delivery.id, index: 0 }], { mode: 'new' });
      db = out.db;
      const waveId = Number(out.go.split('/').pop());
      db = run(db, 'stock.picking.batch', waveId, 'Validate').db;
      assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 3);
      assert.equal(read(db, 'sale.order', so.id).order_line[1].qty_delivered || 0, 0);
      db = run(db, 'stock.picking', delivery.id, 'Validate').db;
    } else {
      db = run(db, 'stock.picking', delivery.id, 'Validate').db;
    }
    const soAfter = read(db, 'sale.order', so.id);
    const invRes = run(db, 'sale.order', so.id, 'Create Invoice');
    const invId = Number(invRes.go.split('/').pop());
    const inv = read(invRes.db, 'account.move', invId);
    return {
      qtyDelivered: soAfter.order_line.map((l) => l.qty_delivered),
      invoiceStatus: soAfter.invoice_status,
      invLines: inv.invoice_line_ids.map((l) => [l.product_id, l.qty, l.price_unit]),
      stockA: read(invRes.db, 'product', pA).qty_available,
      stockB: read(invRes.db, 'product', pB).qty_available,
    };
  };
  assert.deepEqual(runSoFlow(true), runSoFlow(false));
});

test('split of lot line, packed line, and reserved line keeps reservations identical, and split transfer can be returned', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const lotProd = create(db, 'product', { name: 'LotProd', type: 'goods', tracking: 'lot', cost: 10 });
  const packProd = create(lotProd.db, 'product', { name: 'PackProd', type: 'goods', cost: 10 });
  db = packProd.db;

  // Receive lotProd with LOT-1 (5) into stock, and packProd (5) into PKG-1.
  const recLot = create(db, 'stock.picking', {
    picking_type_id: w.in_type_id,
    state: 'ready',
    move_ids: [{ product_id: lotProd.id, qty: 5, lot_name: 'LOT-1' }],
  });
  db = run(recLot.db, 'stock.picking', recLot.id, 'Validate').db;
  const recPkg = create(db, 'stock.picking', {
    picking_type_id: w.in_type_id,
    state: 'ready',
    move_ids: [{ product_id: packProd.id, qty: 5 }],
  });
  db = putInPack(recPkg.db, read(recPkg.db, 'stock.picking', recPkg.id), {});
  db = run(db, 'stock.picking', recPkg.id, 'Validate').db;
  const pkgId = read(db, 'stock.picking', recPkg.id).move_ids[0].result_package_id;

  // Create outgoing delivery reserving both lines.
  const del = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'draft',
    partner_id: 1,
    move_ids: [
      { product_id: lotProd.id, qty: 3 },
      { product_id: packProd.id, qty: 5 },
    ],
  });
  db = run(del.db, 'stock.picking', del.id, 'Mark as Todo').db;
  const delBefore = read(db, 'stock.picking', del.id);
  assert.equal(delBefore.move_ids[0].lot_name, 'LOT-1');
  assert.equal(delBefore.move_ids[1].package_id, pkgId);
  assert.equal(delBefore.move_ids[1].result_package_id, pkgId);

  const freeLotBefore = freeQty(db, lotProd.id);
  const freePackBefore = freeQty(db, packProd.id);
  const resMapLotBefore = [...quantReservationMap(db, lotProd.id, 1).entries()];
  const resMapPackBefore = [...quantReservationMap(db, packProd.id, 1).entries()];

  // Split line 0 (lot line) to wave 1, keeping packed line on del.
  const out = addToWave(db, [{ picking_id: del.id, index: 0 }], { mode: 'new' });
  db = out.db;
  const waveId = Number(out.go.split('/').pop());
  const splitId = read(db, 'stock.picking.batch', waveId).picking_lines[0].picking_id;

  assert.equal(read(db, 'stock.picking', splitId).move_ids[0].lot_name, 'LOT-1');
  assert.equal(read(db, 'stock.picking', del.id).move_ids[0].package_id, pkgId);
  assert.equal(read(db, 'stock.picking', del.id).move_ids[0].result_package_id, pkgId);
  assert.equal(freeQty(db, lotProd.id), freeLotBefore);
  assert.equal(freeQty(db, packProd.id), freePackBefore);
  assert.deepEqual([...quantReservationMap(db, lotProd.id, 1).entries()], resMapLotBefore);
  assert.deepEqual([...quantReservationMap(db, packProd.id, 1).entries()], resMapPackBefore);

  // Split packed line too -> package_id & result_package_id preserved.
  const out2 = addToWave(db, [{ picking_id: del.id, index: 0 }], { mode: 'new' });
  db = out2.db;
  assert.equal(read(db, 'stock.picking', del.id).move_ids[0].package_id, pkgId);
  assert.equal(read(db, 'stock.picking', del.id).move_ids[0].result_package_id, pkgId);
  assert.equal(freeQty(db, packProd.id), freePackBefore);

  // Validate wave 1 and return the split transfer.
  db = run(db, 'stock.picking.batch', waveId, 'Validate').db;
  assert.equal(read(db, 'product', lotProd.id).qty_available, 2);
  const ret = returnPicking(db, read(db, 'stock.picking', splitId));
  db = run(ret.db, 'stock.picking', ret.id, 'Validate').db;
  assert.equal(read(db, 'product', lotProd.id).qty_available, 5);
});

test('multi-step routes (pick_pack_ship): splitting pick pushes exact right quantity for pack and ship', () => {
  const { db: base, w, pA, pB } = setupWarehouseAndProducts();
  let db = write(base, 'stock.warehouse', w.id, { delivery_steps: 'pick_pack_ship' });
  const so = create(db, 'sale.order', {
    partner_id: 1,
    warehouse_id: w.id,
    order_line: [
      { product_id: pA, qty: 4, price_unit: 20, tax: 0 },
      { product_id: pB, qty: 3, price_unit: 30, tax: 0 },
    ],
  });
  db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  const pick = search(db, 'stock.picking').find((p) => p.sale_id === so.id && p.picking_type_id === w.pick_type_id);
  assert.equal(pick.state, 'ready');

  // Split pick: move line 0 (pA 4) to a wave.
  const out = addToWave(db, [{ picking_id: pick.id, index: 0 }], { mode: 'new' });
  db = out.db;
  const waveId = Number(out.go.split('/').pop());
  const wavePickId = read(db, 'stock.picking.batch', waveId).picking_lines[0].picking_id;

  // Validate wave (releases wavePickId -> its pack becomes ready with pA 4).
  db = run(db, 'stock.picking.batch', waveId, 'Validate').db;
  const wavePack = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === wavePickId);
  assert.ok(wavePack);
  assert.equal(wavePack.state, 'ready');
  assert.deepEqual(wavePack.move_ids.map((m) => [m.product_id, m.qty]), [[pA, 4]]);

  // The original pick (pB 3) pushes its own pack once validated, ready with pB 3.
  assert.equal(search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pick.id), undefined);
  db = run(db, 'stock.picking', pick.id, 'Validate').db;
  const origPack = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pick.id);
  assert.equal(origPack.state, 'ready');
  assert.deepEqual(origPack.move_ids.map((m) => [m.product_id, m.qty]), [[pB, 3]]);

  // Complete both packs and ships.
  db = run(db, 'stock.picking', wavePack.id, 'Validate').db;
  const waveShip = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === wavePack.id);
  db = run(db, 'stock.picking', waveShip.id, 'Validate').db;
  db = run(db, 'stock.picking', origPack.id, 'Validate').db;
  const origShip = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === origPack.id);
  db = run(db, 'stock.picking', origShip.id, 'Validate').db;

  assert.deepEqual(read(db, 'sale.order', so.id).order_line.map((l) => l.qty_delivered), [4, 3]);
  assert.equal(read(db, 'product', pA).qty_available, 46);
  assert.equal(read(db, 'product', pB).qty_available, 47);
});

test('partial validation of a wave honors ask / always / never backorder policies', () => {
  const { db: base, w, pA } = setupWarehouseAndProducts();
  for (const [policy, expectAsk, expectBo] of [['always', 0, true], ['never', 0, false], ['ask', 1, true]]) {
    let db = base;
    const t = create(db, 'stock.picking.type', {
      name: `Wave Out ${policy}`,
      code: 'outgoing',
      sequence_code: `W${policy}/`,
      warehouse_id: w.id,
      default_location_src_id: w.lot_stock_id,
      default_location_dest_id: read(db, 'stock.picking.type', w.out_type_id).default_location_dest_id,
      create_backorder: policy,
    });
    const p1 = create(t.db, 'stock.picking', { picking_type_id: t.id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 5, quantity: 2 }] });
    const out = addToWave(p1.db, [{ picking_id: p1.id, index: 0 }], { mode: 'new' });
    db = out.db;
    const waveId = Number(out.go.split('/').pop());

    let asked = 0;
    globalThis.confirm = () => { asked += 1; return true; };
    try {
      db = validateBatch(db, read(db, 'stock.picking.batch', waveId));
    } finally { delete globalThis.confirm; }

    assert.equal(asked, expectAsk);
    assert.equal(read(db, 'stock.picking.batch', waveId).state, 'done');
    assert.equal(read(db, 'stock.picking', p1.id).state, 'done');
    const bo = search(db, 'stock.picking').find((p) => p.backorder_id === p1.id);
    assert.equal(Boolean(bo), expectBo);
    if (bo) assert.equal(bo.move_ids[0].qty, 3);
  }
});

test('C1-C8: automatic waves by product, category (no child match), nested location (deepest wins), product+contact, limits, auto-confirm, backorder exclusion, two companies, and guard refusals', () => {
  const { db: base, w, pA, pB } = setupWarehouseAndProducts();

  // Categories: Parent -> Child
  const catParent = create(base, 'product.category', { name: 'Furniture' });
  const catChild = create(catParent.db, 'product.category', { name: 'Chairs', parent_id: catParent.id });
  let db = write(catChild.db, 'product', pA, { categ_id: catParent.id });
  db = write(db, 'product', pB, { categ_id: catChild.id });

  // Nested locations: WH/Stock -> Zone -> Bin
  const locZone = create(db, 'stock.location', { name: 'Zone', parent_id: w.lot_stock_id, usage: 'internal' });
  const locBin = create(locZone.db, 'stock.location', { name: 'Bin', parent_id: locZone.id, usage: 'internal' });
  const locOther = create(locBin.db, 'stock.location', { name: 'Other', parent_id: w.lot_stock_id, usage: 'internal' });
  db = locOther.db;
  db = receive(db, pA, 30, 10, { stockLine: { location_id: locBin.id, company_id: 1 } });
  db = receive(db, pB, 30, 15, { stockLine: { location_id: locZone.id, company_id: 1 } });

  // C1: category or location grouping without any chosen is refused.
  assert.throws(() => write(db, 'stock.picking.type', w.out_type_id, { auto_batch: true, wave_group_by_category: true, wave_category_ids: [] }), /category/i);
  assert.throws(() => write(db, 'stock.picking.type', w.out_type_id, { auto_batch: true, wave_group_by_location: true, wave_location_ids: [] }), /location/i);

  // 1) By product + auto_confirm ON + pull in existing ready transfer
  let t1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 2 }, { product_id: pB, qty: 1 }] });
  let prodDb = write(t1.db, 'stock.picking.type', w.out_type_id, {
    auto_batch: true,
    wave_group_by_product: true,
    batch_auto_confirm: true,
  });
  let t2 = create(prodDb, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 3 }, { product_id: pB, qty: 4 }] });
  prodDb = t2.db;
  const wavesProd = search(prodDb, 'stock.picking.batch').filter((b) => b.is_wave);
  assert.equal(wavesProd.length, 2);
  assert.ok(wavesProd.every((wv) => wv.is_auto && wv.state === 'in_progress' && /^BATCH\/\d{5}$/.test(wv.name)));
  const waveA = wavesProd.find((wv) => wv.description === 'Prod A');
  const waveB = wavesProd.find((wv) => wv.description === 'Prod B');
  assert.ok(waveA && waveB);
  // t1's pA line was pulled into waveA, t1 kept pB and was pulled into waveB; t2 split into waveA and waveB.
  assert.equal(waveA.picking_lines.length, 2);
  assert.equal(waveB.picking_lines.length, 2);

  // C7: validating waveA with a backorder does not put the backorder back into waveA.
  const firstPickInA = read(prodDb, 'stock.picking', waveA.picking_lines[0].picking_id);
  prodDb = write(prodDb, 'stock.picking', firstPickInA.id, { move_ids: firstPickInA.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  prodDb = write(prodDb, 'stock.picking.type', w.out_type_id, { create_backorder: 'always' });
  prodDb = run(prodDb, 'stock.picking', firstPickInA.id, 'Validate').db;
  const bo = search(prodDb, 'stock.picking').find((p) => p.backorder_id === firstPickInA.id);
  assert.ok(bo);
  assert.notEqual(bo.batch_id, waveA.id);

  // 2) By category (child category does NOT qualify)
  let catDb = write(db, 'stock.picking.type', w.out_type_id, {
    auto_batch: true,
    wave_group_by_category: true,
    wave_category_ids: [catParent.id],
    batch_auto_confirm: true,
  });
  const cPick = create(catDb, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 2 }, { product_id: pB, qty: 2 }] });
  catDb = cPick.db;
  const catWaves = search(catDb, 'stock.picking.batch').filter((b) => b.is_wave);
  assert.equal(catWaves.length, 1);
  assert.equal(catWaves[0].description, categoryPath(catDb, catParent.id));
  // pB stayed on cPick, un-waved!
  assert.equal(read(catDb, 'stock.picking', cPick.id).batch_id, null);
  assert.deepEqual(read(catDb, 'stock.picking', cPick.id).move_ids.map((m) => m.product_id), [pB]);

  // 3) By nested location: w.lot_stock_id AND locZone both selected -> locBin matches locZone (nearest/deepest!), locOther matches w.lot_stock_id, external/outside stays un-waved.
  let locDb = write(db, 'stock.picking.type', w.int_type_id, {
    auto_batch: true,
    wave_group_by_location: true,
    wave_location_ids: [locZone.id, locBin.id],
    batch_auto_confirm: true,
  });
  const lPick1 = create(locDb, 'stock.picking', { picking_type_id: w.int_type_id, location_id: locBin.id, location_dest_id: w.lot_stock_id, state: 'ready', move_ids: [{ product_id: pA, qty: 1 }] });
  const lPick2 = create(lPick1.db, 'stock.picking', { picking_type_id: w.int_type_id, location_id: locZone.id, location_dest_id: w.lot_stock_id, state: 'ready', move_ids: [{ product_id: pB, qty: 1 }] });
  const lPickOut = create(lPick2.db, 'stock.picking', { picking_type_id: w.int_type_id, location_id: locOther.id, location_dest_id: w.lot_stock_id, state: 'ready', move_ids: [{ product_id: pA, qty: 1 }] });
  locDb = lPickOut.db;
  const locWaves = search(locDb, 'stock.picking.batch').filter((b) => b.is_wave);
  assert.equal(locWaves.length, 2);
  assert.equal(read(locDb, 'stock.picking', lPickOut.id).batch_id, null);
  const binWave = read(locDb, 'stock.picking.batch', read(locDb, 'stock.picking', lPick1.id).batch_id);
  const zoneWave = read(locDb, 'stock.picking.batch', read(locDb, 'stock.picking', lPick2.id).batch_id);
  assert.notEqual(binWave.id, zoneWave.id);
  assert.equal(binWave.description, locationCompleteName(locDb, read(locDb, 'stock.location', locBin.id)));
  assert.equal(zoneWave.description, locationCompleteName(locDb, read(locDb, 'stock.location', locZone.id)));

  // 4) By product + contact, max_lines=2, max_pickings=2, auto_confirm=false (draft)
  let limDb = write(db, 'stock.picking.type', w.out_type_id, {
    auto_batch: true,
    batch_group_by_partner: true,
    wave_group_by_product: true,
    batch_max_lines: 2,
    batch_max_pickings: 2,
    batch_auto_confirm: false,
  });
  const m1 = create(limDb, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const m2 = create(m1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const m3 = create(m2.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const m4 = create(m3.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 4, move_ids: [{ product_id: pA, qty: 1 }] });
  limDb = m4.db;
  const limWaves = search(limDb, 'stock.picking.batch').filter((b) => b.is_wave);
  assert.equal(limWaves.length, 3);
  assert.ok(limWaves.every((wv) => wv.state === 'draft'));
  assert.equal(read(limDb, 'stock.picking', m1.id).batch_id, read(limDb, 'stock.picking', m2.id).batch_id);
  assert.notEqual(read(limDb, 'stock.picking', m3.id).batch_id, read(limDb, 'stock.picking', m1.id).batch_id);
  assert.equal(read(limDb, 'stock.picking.batch', read(limDb, 'stock.picking', m1.id).batch_id).description, `${read(limDb, 'res.partner', 1).name}, Prod A`);

  // Two companies never share automatic waves.
  const c2 = createCompany(limDb, { name: 'Company 2' });
  const w2Db = ensureMainWarehouse(c2.db, c2.id);
  const wh2 = wh(w2Db, c2.id);
  const c2Type = write(w2Db, 'stock.picking.type', wh2.out_type_id, { auto_batch: true, batch_group_by_partner: true, wave_group_by_product: true });
  const c2Stock = receive(c2Type, pA, 10, 10, { company_id: c2.id, stockLine: { location_id: wh2.lot_stock_id, company_id: c2.id } });
  const mC2 = create(c2Stock, 'stock.picking', { company_id: c2.id, picking_type_id: wh2.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const c2Wave = read(mC2.db, 'stock.picking.batch', read(mC2.db, 'stock.picking', mC2.id).batch_id);
  assert.equal(c2Wave.company_id, c2.id);
  assert.notEqual(c2Wave.id, read(limDb, 'stock.picking', m1.id).batch_id);
});

test('new screens metadata: every form field, smart button model and wizard field exists in models', () => {
  const checkFieldRel = (f, where) => {
    if (f.relation) assert.ok(models[f.relation], `${where}: relation ${f.relation} exists`);
    for (const [subKey, sub] of Object.entries(f.fields ?? {})) checkFieldRel(sub, `${where}.${subKey}`);
  };
  for (const modelName of ['stock.picking.batch', 'stock.picking.type', 'stock.picking']) {
    const def = models[modelName];
    for (const g of def.form?.groups ?? []) {
      const items = Array.isArray(g) ? g : (g.fields ?? []);
      for (const item of items) {
        if (typeof item === 'string') assert.ok(def.fields[item], `${modelName}: form group field ${item} exists`);
      }
    }
    for (const tab of def.form?.tabs ?? []) {
      for (const f of tab.fields ?? []) assert.ok(def.fields[f], `${modelName}: tab field ${f} exists`);
    }
    for (const s of def.form?.smart ?? []) {
      if (s.model) assert.ok(models[s.model], `${modelName}: smart button model ${s.model} exists`);
    }
    for (const [k, f] of Object.entries(def.fields)) checkFieldRel(f, `${modelName}.${k}`);
  }
  const { db, w, pA } = setupWarehouseAndProducts();
  const p = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 2 }] });
  const wiz = models['stock.picking'].listActions.find((a) => a.label === 'Add to Wave').wizard(p.db, [p.id]);
  for (const f of wiz.fields) checkFieldRel(f, `Add to Wave wizard.${f.name}`);
});

const delivery = (db, w, move_ids) => create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids });

test('a transfer sits in one open batch or wave, whichever comes first, and Add to Batch never takes a wave', () => {
  const { db: base, w, pA } = setupWarehouseAndProducts();
  const t1 = delivery(base, w, [{ product_id: pA, qty: 1 }]);
  const t2 = delivery(t1.db, w, [{ product_id: pA, qty: 1 }]);
  const waved = addToWave(t2.db, [{ picking_id: t1.id, index: 0 }]).db;
  const batchOf = (id, is_wave) => ({ is_wave, picking_type_id: w.out_type_id, picking_lines: [{ picking_id: id }] });
  assert.throws(() => create(waved, 'stock.picking.batch', batchOf(t1.id, false)), /two open batches or waves/);
  const batched = create(waved, 'stock.picking.batch', batchOf(t2.id, false)).db;
  assert.throws(() => create(batched, 'stock.picking.batch', batchOf(t2.id, true)), /two open batches or waves/);

  const wave = search(waved, 'stock.picking.batch').find((b) => b.is_wave);
  assert.throws(() => addToBatch(waved, [t2.id], { mode: 'existing', batch_id: wave.id }), /Select a draft or in-progress batch transfer/);
  const spec = models['stock.picking'].listActions.find((a) => a.label === 'Add to Batch').wizard(waved, [t2.id]);
  assert.equal(spec.fields.find((f) => f.name === 'batch_id').domain(wave), false);
});

test('auto-confirm off leaves a new wave in draft; once on, the next lines start the draft wave', () => {
  const { db: base, w, pA } = setupWarehouseAndProducts();
  const off = write(base, 'stock.picking.type', w.out_type_id, { batch_auto_confirm: false });
  const t1 = delivery(off, w, [{ product_id: pA, qty: 1 }]);
  const manual = addToWave(t1.db, [{ picking_id: t1.id, index: 0 }]).db;
  assert.equal(search(manual, 'stock.picking.batch').at(-1).state, 'draft');

  const auto = write(off, 'stock.picking.type', w.out_type_id, { auto_batch: true, wave_group_by_product: true });
  const first = delivery(auto, w, [{ product_id: pA, qty: 1 }]).db;
  const draft = search(first, 'stock.picking.batch').at(-1);
  assert.equal(draft.state, 'draft');
  const on = write(first, 'stock.picking.type', w.out_type_id, { batch_auto_confirm: true });
  const started = read(delivery(on, w, [{ product_id: pA, qty: 1 }]).db, 'stock.picking.batch', draft.id);
  assert.equal(started.state, 'in_progress');
  assert.match(started.name, /^BATCH\/\d{5}$/);
  assert.equal(started.picking_lines.length, 2);
});

test('splitting a lot line keeps the quantity and dates of the waiting step that has no lot yet', () => {
  const { db: base, w, pA } = setupWarehouseAndProducts();
  const pick = create(base, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1,
    move_ids: [{ product_id: pA, qty: 2, lot_name: 'L1' }, { product_id: pA, qty: 3, lot_name: 'L2' }] });
  const next = create(pick.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'waiting', partner_id: 1, move_orig_picking_id: pick.id,
    move_ids: [{ product_id: pA, qty: 5, scheduled_date: '2027-01-05' }] });
  const { db } = addToWave(next.db, [{ picking_id: pick.id, index: 1 }]);
  const split = search(db, 'stock.picking').find((p) => p.state === 'waiting' && p.id !== next.id);
  const moves = (p) => p.move_ids.map((m) => [m.qty, m.scheduled_date]);
  assert.deepEqual(moves(split), [[3, '2027-01-05']]);
  assert.deepEqual(moves(read(db, 'stock.picking', next.id)), [[2, '2027-01-05']]);
});
