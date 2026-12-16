import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search } from './orm.js';
import { seed } from './seed.js';
import { receive } from './models/valuation.js';
import { updateProductQuantity } from './models/quant.js';
import { applyDiff, diffDb } from './sync.js';

const STOCK = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
const BOOKS = { ...STOCK, apps: ['inventory', 'accounting'], allowed: writableModelsForApps(['inventory', 'accounting']), readOnly: null };
const sync = (base, next, who = STOCK) => applyDiff(base, diffDb(base, next), who);
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const layersOf = (db, id) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === id);
const remaining = (db, id) => layersOf(db, id).reduce((sum, l) => sum + l.remaining_value, 0);
const scrap = (db, productId, qty, vals = {}) => {
  const made = create(db, 'stock.scrap', { product_id: productId, scrap_qty: qty, ...vals });
  return { db: run(made.db, 'stock.scrap', made.id, 'Validate'), id: made.id, draft: made.db };
};

function stocked(vals = {}) {
  const p = create(seed(), 'product', { name: 'Scrap Lamp', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0, ...vals });
  return { db: receive(p.db, p.id, 10, 10), id: p.id };
}

test('an Inventory user scraps a valued product without access to entries', () => {
  for (const cost_method of ['standard', 'average', 'fifo']) {
    const p = stocked({ cost_method });
    const made = scrap(p.db, p.id, 3);
    const entry = read(made.db, 'stock.scrap', made.id).move_id;
    assert.ok(entry);
    for (const synced of [sync(p.db, made.db), sync(sync(p.db, made.draft), made.db)]) {
      assert.equal(read(synced, 'account.move', entry).state, 'posted');
      assert.equal(read(synced, 'product', p.id).qty_available, 7);
      assert.equal(remaining(synced, p.id), 70);
    }
  }
});

test('a scrap syncs with a receipt, a count and another scrap of the same product', () => {
  for (const who of [STOCK, BOOKS]) {
    const p = stocked();
    const pick = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: p.id, qty: 4 }] });
    let next = scrap(pick.db, p.id, 2).db;
    next = run(next, 'stock.picking', pick.id, 'Validate');
    next = scrap(next, p.id, 1, { should_replenish: true }).db;
    next = updateProductQuantity(next, p.id, 9);
    next = scrap(next, p.id, 3).db;
    const synced = sync(pick.db, next, who);
    assert.equal(read(synced, 'product', p.id).qty_available, 6);
    assert.equal(remaining(synced, p.id), 60);
  }
});

test('a forged scrap value, entry or date is refused', () => {
  const p = stocked();
  const made = scrap(p.db, p.id, 3);
  const { move_id: entry, scrap_picking_id: transfer } = read(made.db, 'stock.scrap', made.id);
  const patch = (db, model, id, change) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? change(r) : r)) } });
  const layer = layersOf(made.db, p.id).find((l) => l.picking_id === transfer);
  assert.throws(() => sync(p.db, patch(made.db, 'account.move', entry, (m) => ({ ...m, ref: 'Forged' }))), /does not match/);
  assert.throws(() => sync(p.db, patch(made.db, 'stock.valuation.layer', layer.id, (l) => ({ ...l, value: l.value / 2 }))), /does not match/);
  assert.throws(() => sync(p.db, patch(made.db, 'stock.valuation.layer', layer.id, (l) => ({ ...l, date: '2020-01-01' }))), /does not match/);
  assert.throws(() => sync(p.db, patch(made.db, 'stock.scrap', made.id, (s) => ({ ...s, scrap_qty: 1 }))), /does not match/);
  const extra = create(made.db, 'account.move', { move_type: 'entry', state: 'draft' });
  assert.throws(() => sync(p.db, extra.db), /No access to account.move/);
});

test('a lot received and scrapped in one save syncs', () => {
  const p = stocked({ tracking: 'lot', name: 'Scrap Lot Lamp' });
  const pick = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: p.id, qty: 4, lot_name: 'L-1' }] });
  const next = scrap(run(pick.db, 'stock.picking', pick.id, 'Validate'), p.id, 1, { lot_name: 'L-1' }).db;
  const synced = sync(pick.db, next);
  const lot = search(synced, 'stock.lot').find((l) => l.product_id === p.id && l.name === 'L-1');
  assert.equal(search(synced, 'stock.quant').find((q) => q.lot_id === lot.id).quantity, 3);
});
