import test from 'node:test';
import assert from 'node:assert/strict';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { reserveDueTransfers } from './models/picking.js';
import { runScheduledJobs } from './models/scheduler.js';
import { pickupPicking } from './models/rentalplus.js';
import { applyDiff, diffDb } from './sync.js';

const run = (db, id, label) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, read(db, 'stock.picking', id));
const setup = () => {
  const db = ensureMainWarehouse(seed());
  const product = create(db, 'product', { name: 'Batch Goods', type: 'goods', tracking: 'lot', qty_available: 0, cost: 5 });
  return { db: product.db, product: product.id, wh: search(product.db, 'stock.warehouse').find((w) => w.code === 'WH') };
};
const receive = (db, wh, product, lot_name, qty) => {
  const r = create(db, 'stock.picking', { picking_type_id: wh.in_type_id, state: 'ready', move_ids: [{ product_id: product, qty, lot_name }] });
  return run(r.db, r.id, 'Validate').db;
};
const deliver = (db, wh, product, qty) => create(db, 'stock.picking', { picking_type_id: wh.out_type_id, state: 'waiting', move_ids: [{ product_id: product, qty }] });
const lots = (db, id) => read(db, 'stock.picking', id).move_ids.map((l) => [l.lot_name, l.qty]);

test('a default receipt takes more of a lot that already exists', () => {
  const { db, product, wh } = setup();
  const next = receive(receive(db, wh, product, 'L1', 4), wh, product, 'L1', 3);
  assert.equal(search(next, 'stock.lot').find((l) => l.name === 'L1').qty, 7);
});

test('unreserving releases the lots, so the next reservation takes whichever are free', () => {
  const { db, product, wh } = setup();
  const stocked = receive(receive(db, wh, product, 'L1', 2), wh, product, 'L2', 2);
  const first = deliver(stocked, wh, product, 2);
  let next = run(first.db, first.id, 'Check Availability').db;
  assert.deepEqual(lots(next, first.id), [['L1', 2]]);
  next = run(next, first.id, 'Unreserve').db;
  const second = deliver(next, wh, product, 2);
  next = run(second.db, second.id, 'Check Availability').db;
  assert.deepEqual(lots(next, second.id), [['L1', 2]]);
  next = run(next, first.id, 'Check Availability').db;
  assert.equal(read(next, 'stock.picking', first.id).state, 'ready');
  assert.deepEqual(lots(next, first.id), [['L2', 2]]);
});

test('the scheduler reserves waiting deliveries once stock arrives, except those reserved manually', () => {
  const { db, product, wh } = setup();
  const waiting = deliver(db, wh, product, 2);
  assert.equal(read(receive(waiting.db, wh, product, 'L1', 2), 'stock.picking', waiting.id).state, 'ready');
  const manual = receive(write(waiting.db, 'stock.picking.type', wh.out_type_id, { reservation_method: 'manual' }), wh, product, 'L1', 2);
  assert.equal(read(reserveDueTransfers(manual), 'stock.picking', waiting.id).state, 'waiting');
  const automatic = write(manual, 'stock.picking.type', wh.out_type_id, { reservation_method: 'at_confirm' });
  assert.equal(read(reserveDueTransfers(automatic), 'stock.picking', waiting.id).state, 'ready');
});

test('two browsers that number a transfer from the same snapshot end with different references, layers and entries included', () => {
  const { db, product, wh } = setup();
  const base = write(db, 'product', product, { tracking: 'none' });
  const admin = { author: 'admin', isAdmin: true };
  const receipt = (start) => {
    const r = create(start, 'stock.picking', { picking_type_id: wh.in_type_id, state: 'ready', move_ids: [{ product_id: product, qty: 1 }] });
    return { id: r.id, db: run(r.db, r.id, 'Validate').db };
  };
  const a = receipt(base);
  const server = applyDiff(base, diffDb(base, a.db), admin);
  // The second browser took the next id but has not seen the first receipt's number.
  const stale = { ...server, records: { ...server.records, 'stock.picking': server.records['stock.picking'].filter((p) => p.id !== a.id) }, numbering: undefined };
  const b = receipt(stale);
  assert.equal(read(b.db, 'stock.picking', b.id).name, read(server, 'stock.picking', a.id).name);
  const merged = applyDiff(server, diffDb(stale, b.db), admin);
  const name = read(merged, 'stock.picking', b.id).name;
  assert.notEqual(name, read(server, 'stock.picking', a.id).name);
  const layer = search(merged, 'stock.valuation.layer').find((l) => l.picking_id === b.id);
  assert.equal(layer.reference, name);
  if (layer.move_id) assert.equal(read(merged, 'account.move', layer.move_id).ref, name);
});

test('a transfer that cannot be reserved does not stop the scheduler from reserving the others', () => {
  const { db, product, wh } = setup();
  const bad = deliver(db, wh, product, 1);
  const good = deliver(bad.db, wh, product, 2);
  const method = (d, reservation_method) => write(d, 'stock.picking.type', wh.out_type_id, { reservation_method });
  const stocked = method(receive(method(good.db, 'manual'), wh, product, 'L1', 5), 'at_confirm');
  const broken = { ...stocked, records: { ...stocked.records, 'stock.picking': stocked.records['stock.picking'].map((p) => (p.id === bad.id ? { ...p, move_ids: [{ product_id: product, get qty() { throw new Error('Broken line'); } }] } : p)) } };
  const errors = [];
  const next = reserveDueTransfers(broken, undefined, (step) => (acc, id) => { try { return step(acc, id); } catch (e) { errors.push(e.message); return acc; } });
  assert.deepEqual(errors, ['Broken line']);
  assert.equal(read(next, 'stock.picking', good.id).state, 'ready');
  assert.equal(read(runScheduledJobs(stocked), 'stock.picking', good.id).state, 'ready');
});

test('a transfer without a chosen operation type takes the default locations of the one it gets', () => {
  const { db: base, product, wh } = setup();
  const db = write(base, 'stock.warehouse', wh.id, { reception_steps: 'two_steps', delivery_steps: 'pick_ship' });
  const at = (res) => { const p = read(res.db, 'stock.picking', res.id); return [p.location_id, p.location_dest_id]; };
  const move_ids = [{ product_id: product, qty: 1 }];
  const ends = (id) => { const t = read(db, 'stock.picking.type', id); return [t.default_location_src_id, t.default_location_dest_id]; };
  assert.deepEqual(at(create(db, 'stock.picking', { picking_type: 'incoming', move_ids })), ends(wh.in_type_id));
  assert.deepEqual(at(create(db, 'stock.picking', { picking_type: 'outgoing', move_ids })), ends(wh.out_type_id));
  assert.deepEqual(at(create(db, 'stock.picking', { picking_type: 'outgoing', location_id: wh.lot_stock_id, move_ids })), [wh.lot_stock_id, ends(wh.out_type_id)[1]]);
  const rental = create(db, 'sale.rental', { partner_id: 2, product_id: product, qty: 1, pickup_date: '2026-12-01', return_date: '2026-12-02' });
  const rented = pickupPicking(rental.db, { id: rental.id });
  assert.equal(read(rented, 'stock.picking', read(rented, 'sale.rental', rental.id).pickup_picking_id).location_id, wh.lot_stock_id, 'rentals have no pick step');
});
