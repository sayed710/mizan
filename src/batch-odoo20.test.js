import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { receive } from './models/valuation.js';
import { addToBatch, confirmBatch, validateBatch } from './models/batch.js';
import { applyDiff, diffDb } from './sync.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);

test('E1-E2: batch_id computed on transfers, user_id/picking_type_id/company_id on batch, and Add to Batch list action', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Batch Item', type: 'goods', cost: 5 });
  db = receive(p.db, p.id, 20, 5, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });

  const d1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: p.id, qty: 2 }] });
  const d2 = create(d1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: p.id, qty: 3 }] });
  const dDone = create(d2.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'done', partner_id: 1, move_ids: [{ product_id: p.id, qty: 1 }] });
  const dCancel = create(dDone.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'cancel', partner_id: 1, move_ids: [{ product_id: p.id, qty: 1 }] });
  const r1 = create(dCancel.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', partner_id: 2, move_ids: [{ product_id: p.id, qty: 1 }] });
  db = r1.db;

  const action = models['stock.picking'].listActions.find((a) => a.label === 'Add to Batch');
  assert.ok(action);

  // Refuses done, cancelled, mixed operation types.
  assert.throws(() => addToBatch(db, [d1.id, dDone.id], { mode: 'new' }), new RegExp(read(db, 'stock.picking', dDone.id).name));
  assert.throws(() => addToBatch(db, [d1.id, dCancel.id], { mode: 'new' }), new RegExp(read(db, 'stock.picking', dCancel.id).name));
  assert.throws(() => addToBatch(db, [d1.id, r1.id], { mode: 'new' }), /operation type|mix/i);

  // Add d1 to a new batch with user_id.
  const added = addToBatch(db, [d1.id], { mode: 'new', user_id: 1 });
  db = added.db;
  const batchId = Number(added.go.split('/').pop());
  const batch = read(db, 'stock.picking.batch', batchId);
  assert.equal(batch.picking_type_id, w.out_type_id);
  assert.equal(batch.user_id, 1);
  assert.equal(batch.company_id, 1);
  assert.equal(read(db, 'stock.picking', d1.id).batch_id, batchId);

  // Refuses already batched transfer by name.
  assert.throws(() => addToBatch(db, [d1.id], { mode: 'new' }), new RegExp(read(db, 'stock.picking', d1.id).name));

  // Add d2 to the existing batch.
  db = addToBatch(db, [d2.id], { mode: 'existing', batch_id: batchId }).db;
  assert.equal(read(db, 'stock.picking', d2.id).batch_id, batchId);
  assert.deepEqual(read(db, 'stock.picking.batch', batchId).picking_lines.map((l) => l.picking_id), [d1.id, d2.id]);

  // Legacy text user stays readable.
  const legacyBatch = create(db, 'stock.picking.batch', { user: 'Old Clerk', picking_lines: [] });
  assert.equal(read(legacyBatch.db, 'stock.picking.batch', legacyBatch.id).user, 'Old Clerk');
});

test('E3: batch Validate honors ask/always/never backorder policy, skips nothing-done transfer leaving it open, and handles cancelled transfer', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const prod = create(db, 'product', { name: 'Batch Policy Prod', type: 'goods', cost: 5 });
  db = receive(prod.db, prod.id, 50, 5, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });

  // Three operation types with ask, always, never (each outgoing, same code, wait: a batch must have same picking_type_id!).
  // Wait: test each policy on its own batch AND one batch with nothing-done + cancelled!
  for (const [policy, expectAsk, expectBo] of [['always', 0, true], ['never', 0, false], ['ask', 1, true]]) {
    const t = create(db, 'stock.picking.type', { name: `Out ${policy}`, code: 'outgoing', sequence_code: `O${policy}/`, warehouse_id: w.id, default_location_src_id: w.lot_stock_id, default_location_dest_id: read(db, 'stock.picking.type', w.out_type_id).default_location_dest_id, create_backorder: policy });
    const pPart = create(t.db, 'stock.picking', { picking_type_id: t.id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 5, quantity: 2 }] });
    const pZero = create(pPart.db, 'stock.picking', { picking_type_id: t.id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 4, quantity: 0 }] });
    const pCanc = create(pZero.db, 'stock.picking', { picking_type_id: t.id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 2 }] });
    let bDb = create(pCanc.db, 'stock.picking.batch', { picking_lines: [{ picking_id: pPart.id }, { picking_id: pZero.id }, { picking_id: pCanc.id }] });
    bDb = confirmBatch(bDb.db, read(bDb.db, 'stock.picking.batch', bDb.id));
    const batchId = search(bDb, 'stock.picking.batch').at(-1).id;
    // Cancel pCanc before batch Validate.
    bDb = run(bDb, 'stock.picking', pCanc.id, 'Cancel').db;

    let asked = 0;
    globalThis.confirm = () => { asked += 1; return true; };
    try {
      bDb = validateBatch(bDb, read(bDb, 'stock.picking.batch', batchId));
    } finally { delete globalThis.confirm; }

    assert.equal(asked, expectAsk, `policy ${policy}`);
    assert.equal(read(bDb, 'stock.picking.batch', batchId).state, 'done');
    assert.equal(read(bDb, 'stock.picking', pPart.id).state, 'done');
    assert.equal(read(bDb, 'stock.picking', pZero.id).state, 'ready', 'nothing-done transfer stays open');
    assert.equal(read(bDb, 'stock.picking', pZero.id).batch_id, null, 'nothing-done transfer left out of batch');
    const hasBo = search(bDb, 'stock.picking').some((p) => p.backorder_id === pPart.id);
    assert.equal(hasBo, expectBo, `backorder for ${policy}`);
  }
});

test('E3b: batch becomes cancelled when all transfers are cancelled, and done when all non-cancelled transfers are done', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const prod = create(db, 'product', { name: 'Batch State Prod', type: 'goods', cost: 5 });
  db = receive(prod.db, prod.id, 30, 5, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });

  // Every transfer cancelled -> batch cancelled.
  const c1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 1 }] });
  const c2 = create(c1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 1 }] });
  const bCanc = create(c2.db, 'stock.picking.batch', { picking_lines: [{ picking_id: c1.id }, { picking_id: c2.id }] });
  let bCancDb = confirmBatch(bCanc.db, read(bCanc.db, 'stock.picking.batch', bCanc.id));
  bCancDb = run(bCancDb, 'stock.picking', c1.id, 'Cancel').db;
  assert.equal(read(bCancDb, 'stock.picking.batch', bCanc.id).state, 'in_progress');
  bCancDb = run(bCancDb, 'stock.picking', c2.id, 'Cancel').db;
  assert.equal(read(bCancDb, 'stock.picking.batch', bCanc.id).state, 'cancel');

  // All non-cancelled transfers done individually (in any order) -> batch done.
  const d1 = create(bCancDb, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 2 }] });
  const d2 = create(d1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: prod.id, qty: 2 }] });
  const bDone = create(d2.db, 'stock.picking.batch', { picking_lines: [{ picking_id: d1.id }, { picking_id: d2.id }] });
  let bDoneDb = confirmBatch(bDone.db, read(bDone.db, 'stock.picking.batch', bDone.id));
  bDoneDb = run(bDoneDb, 'stock.picking', d1.id, 'Cancel').db;
  assert.equal(read(bDoneDb, 'stock.picking.batch', bDone.id).state, 'in_progress');
  bDoneDb = run(bDoneDb, 'stock.picking', d2.id, 'Validate').db;
  assert.equal(read(bDoneDb, 'stock.picking.batch', bDone.id).state, 'done');
});

test('E4: auto_batch groups deterministically by partner, destination, max_pickings, max_lines, company isolation, and sync replay', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p1 = create(db, 'product', { name: 'Auto 1', type: 'goods', cost: 5 });
  const p2 = create(p1.db, 'product', { name: 'Auto 2', type: 'goods', cost: 5 });
  db = receive(receive(p2.db, p1.id, 30, 5, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } }), p2.id, 30, 5, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });

  db = write(db, 'stock.picking.type', w.out_type_id, {
    auto_batch: true,
    batch_group_by_partner: true,
    batch_group_by_destination: true,
    batch_max_pickings: 0,
    batch_max_lines: 3,
  });

  const base = db;
  // Partner 1 (Egypt): 2 lines -> creates auto batch B1 (2 lines).
  const t1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: p1.id, qty: 1 }, { product_id: p2.id, qty: 1 }] });
  // Partner 1 (Egypt): 1 line -> joins B1 (2 + 1 = 3 lines <= max_lines 3).
  const t2 = create(t1.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: p1.id, qty: 1 }] });
  // Partner 1 (Egypt): 1 line -> exceeds max_lines 3 (3 + 1 = 4 > 3), creates new auto batch B2.
  const t3 = create(t2.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: p1.id, qty: 1 }] });
  // Partner 4 (UAE): different partner -> creates new auto batch B3.
  const t4 = create(t3.db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', partner_id: 4, move_ids: [{ product_id: p1.id, qty: 1 }] });
  db = t4.db;

  const b1 = read(db, 'stock.picking', t1.id).batch_id;
  const b2 = read(db, 'stock.picking', t3.id).batch_id;
  const b3 = read(db, 'stock.picking', t4.id).batch_id;
  assert.ok(b1 && b2 && b3);
  assert.equal(read(db, 'stock.picking', t2.id).batch_id, b1);
  assert.notEqual(b1, b2);
  assert.notEqual(b1, b3);
  assert.notEqual(b2, b3);

  // Deterministic server replay preserves exact batches.
  const synced = applyDiff(base, diffDb(base, db), { isAdmin: false });
  assert.equal(read(synced, 'stock.picking', t1.id).batch_id, b1);
  assert.equal(read(synced, 'stock.picking', t2.id).batch_id, b1);
  assert.equal(read(synced, 'stock.picking', t3.id).batch_id, b2);

  // Two companies never share a batch.
  const c2 = createCompany(db, { name: 'Company 2' });
  const w2Db = ensureMainWarehouse(c2.db, c2.id);
  const w2 = search(w2Db, 'stock.warehouse').find((x) => x.company_id === c2.id);
  const c2Type = write(w2Db, 'stock.picking.type', w2.out_type_id, { auto_batch: true, batch_group_by_partner: true });
  const c2Stock = receive(c2Type, p1.id, 10, 5, { company_id: c2.id, stockLine: { location_id: w2.lot_stock_id, company_id: c2.id } });
  const tC2 = create(c2Stock, 'stock.picking', { company_id: c2.id, picking_type_id: w2.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: p1.id, qty: 1 }] });
  const bC2 = read(tC2.db, 'stock.picking', tC2.id).batch_id;
  assert.ok(bC2);
  assert.notEqual(bC2, b1);
  assert.notEqual(bC2, b2);
  assert.equal(read(tC2.db, 'stock.picking.batch', bC2).company_id, c2.id);
});
