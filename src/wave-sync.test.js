import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { receive } from './models/valuation.js';
import { addToWave, mergeBatches } from './models/wave.js';
import { applyDiff, diffDb } from './sync.js';

const KEEPER = {
  isAdmin: false,
  author: 'Keeper',
  apps: ['inventory'],
  allowed: writableModelsForApps(['inventory']),
  readOnly: readOnlyForApps(['inventory']),
};
const sync = (base, next) => applyDiff(base, diffDb(base, next), KEEPER);
const run = (db, model, id, label, ...rest) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...rest).db;
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);

function setup() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const pA = create(db, 'product', { name: 'Sync A', type: 'goods', cost: 10 });
  const pB = create(pA.db, 'product', { name: 'Sync B', type: 'goods', cost: 20 });
  db = receive(pB.db, pA.id, 30, 10, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });
  db = receive(db, pB.id, 30, 20, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });
  return { db, w, pA: pA.id, pB: pB.id };
}

test('inventory-only user syncs splitting, adding, merging, automatic waves, and wave validation (single and multi-op diffs)', () => {
  const { db: base0, w, pA, pB } = setup();
  const t1 = create(base0, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'ready',
    partner_id: 1,
    move_ids: [{ product_id: pA, qty: 4 }, { product_id: pB, qty: 3 }],
  });
  const t2 = create(t1.db, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'ready',
    partner_id: 1,
    move_ids: [{ product_id: pA, qty: 2 }],
  });
  const base = t2.db;

  // 1. Split + Add to Wave in one diff.
  const s1 = addToWave(base, [{ picking_id: t1.id, index: 0 }], { mode: 'new', user_id: 1 });
  const wave1Id = Number(s1.go.split('/').pop());
  const synced1 = sync(base, s1.db);
  const splitId = read(synced1, 'stock.picking.batch', wave1Id).picking_lines[0].picking_id;
  assert.equal(read(synced1, 'stock.picking', splitId).batch_id, wave1Id);
  assert.deepEqual(read(synced1, 'stock.picking', t1.id).move_ids.map((m) => m.product_id), [pB]);

  // 2. Multi-operation diff: add t2 to a new wave, merge wave2 into wave1, and validate wave1.
  const s2 = addToWave(synced1, [{ picking_id: t2.id, index: 0 }], { mode: 'new' });
  const wave2Id = Number(s2.go.split('/').pop());
  const merged = mergeBatches(s2.db, [wave1Id, wave2Id]);
  const validated = run(merged, 'stock.picking.batch', wave1Id, 'Validate');
  const synced2 = sync(synced1, validated);
  assert.equal(read(synced2, 'stock.picking.batch', wave1Id).state, 'done');
  assert.equal(read(synced2, 'stock.picking.batch', wave2Id).state, 'cancel');
  assert.equal(read(synced2, 'stock.picking', splitId).state, 'done');
  assert.equal(read(synced2, 'stock.picking', t2.id).state, 'done');
  assert.equal(read(synced2, 'product', pA).qty_available, 24);

  // 3. Automatic waves through applyDiff.
  const autoCfg = write(synced2, 'stock.picking.type', w.out_type_id, {
    auto_batch: true,
    wave_group_by_product: true,
    batch_auto_confirm: true,
  });
  const syncedCfg = sync(synced2, autoCfg);
  const autoPick = create(syncedCfg, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'ready',
    partner_id: 1,
    move_ids: [{ product_id: pA, qty: 1 }, { product_id: pB, qty: 1 }],
  });
  const syncedAuto = sync(syncedCfg, autoPick.db);
  const autoWaves = search(syncedAuto, 'stock.picking.batch').filter((b) => b.is_wave && b.is_auto);
  assert.equal(autoWaves.length, 2);
});

test('forged waves are refused by applyDiff', () => {
  const { db: base0, w, pA, pB } = setup();
  const t1 = create(base0, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'ready',
    partner_id: 1,
    move_ids: [{ product_id: pA, qty: 5, lot_name: 'L1' }, { product_id: pB, qty: 3 }],
  });
  const t2 = create(t1.db, 'stock.picking', {
    picking_type_id: w.out_type_id,
    state: 'ready',
    partner_id: 1,
    move_ids: [{ product_id: pA, qty: 2 }],
  });
  const r1 = create(t2.db, 'stock.picking', {
    picking_type_id: w.in_type_id,
    state: 'ready',
    partner_id: 2,
    move_ids: [{ product_id: pA, qty: 2 }],
  });
  const w1 = addToWave(r1.db, [{ picking_id: t2.id, index: 0 }], { mode: 'new' });
  const wave1Id = Number(w1.go.split('/').pop());
  const base = w1.db;

  const nextRecord = (db, model, rec) => {
    const id = (db.seq?.[model] ?? 0) + 1;
    return {
      ...db,
      seq: { ...db.seq, [model]: id },
      records: { ...db.records, [model]: [...(db.records[model] ?? []), { ...rec, id }] },
    };
  };
  const patchRecord = (db, model, id, patch) => ({
    ...db,
    records: { ...db.records, [model]: (db.records[model] ?? []).map((r) => (r.id === id ? { ...r, ...patch } : r)) },
  });

  // 1. Transfer in two open waves
  const forgedTwoWaves = nextRecord(base, 'stock.picking.batch', {
    is_wave: true,
    is_auto: false,
    picking_type_id: w.out_type_id,
    company_id: 1,
    state: 'in_progress',
    name: 'BATCH/99901',
    picking_lines: [{ picking_id: t2.id }],
  });
  assert.throws(() => sync(base, forgedTwoWaves), /wave|batch/i);

  // 2. Wave with another company's transfer
  const c2 = createCompany(base, { name: 'Co 2' });
  const w2Db = ensureMainWarehouse(c2.db, c2.id);
  const wh2 = wh(w2Db, c2.id);
  const pC2 = create(w2Db, 'stock.picking', { company_id: c2.id, picking_type_id: wh2.out_type_id, state: 'ready', partner_id: 1, move_ids: [{ product_id: pA, qty: 1 }] });
  const forgedCrossCo = patchRecord(pC2.db, 'stock.picking.batch', wave1Id, {
    picking_lines: [{ picking_id: t2.id }, { picking_id: pC2.id }],
  });
  assert.throws(() => applyDiff(pC2.db, diffDb(pC2.db, forgedCrossCo), { isAdmin: true }), /company/i);

  // 3. Wave with another operation type's transfer
  const forgedCrossType = patchRecord(base, 'stock.picking.batch', wave1Id, {
    picking_lines: [{ picking_id: t2.id }, { picking_id: r1.id }],
  });
  assert.throws(() => sync(base, forgedCrossType), /operation type/i);

  // 4. is_wave changed after creation
  const bNorm = create(base, 'stock.picking.batch', { is_wave: false, picking_type_id: w.out_type_id, picking_lines: [] });
  const forgedFlag = patchRecord(bNorm.db, 'stock.picking.batch', bNorm.id, { is_wave: true });
  assert.throws(() => sync(bNorm.db, forgedFlag), /wave/i);
});
