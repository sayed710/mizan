import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse, ensureWarehouseLocations, createOrderTransfers, planTransfers } from './models/warehouse.js';
import { quantReservationMap, reservePicking, returnPicking, validatePicking } from './models/picking.js';
import { cancelPicking, unreservePicking } from './models/picking-actions.js';
import { removalStrategy } from './models/location-strategy.js';
import { externalLocationId } from './models/stock-location.js';
import { applyInventory } from './models/quant.js';
import { receive } from './models/valuation.js';
import { runScheduledJobs } from './models/scheduler.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);
const removal = (db, method) => search(db, 'product.removal').find((r) => r.method === method).id;
const sync = (base, next, user = { isAdmin: false }) => applyDiff(base, diffDb(base, next), user);

function setupLotStock({ tracking = 'lot', lots = [['A', 3, 30], ['B', 3, 10], ['C', 3, null]], strategy = 'fifo' } = {}) {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  if (strategy !== 'fifo') db = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, strategy) });
  const prod = create(db, 'product', { name: `Tracked ${tracking}`, type: 'goods', tracking, qty_available: 0, cost: 5, list_price: 10 });
  db = prod.db;
  for (const [lot_name, qty, days] of lots) {
    const receipt = create(db, 'stock.picking', {
      picking_type: 'incoming', state: 'ready', location_dest_id: w.lot_stock_id,
      move_ids: [{ product_id: prod.id, qty, lot_name, ...(days != null ? { expiration_date: addDays(today(), days) } : {}) }],
    });
    db = run(receipt.db, 'stock.picking', receipt.id, 'Validate').db;
  }
  return { db, w, product: prod.id };
}

test('Finding 1: Check Availability assigns strategy lots, splits across lots, preserves explicit lots and serials, and keeps unreserve/cancel working', () => {
  const { db: base, w, product } = setupLotStock({ strategy: 'fifo' });
  const delivery = create(base, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft', location_id: w.lot_stock_id,
    move_ids: [{ product_id: product, qty: 4, so_line: 0 }],
  });
  const reserved = reservePicking(delivery.db, read(delivery.db, 'stock.picking', delivery.id));
  const ready = read(reserved, 'stock.picking', delivery.id);
  assert.equal(ready.state, 'ready');
  assert.deepEqual(ready.move_ids.map((m) => [m.lot_name, m.qty, m.so_line]), [['A', 3, 0], ['B', 1, 0]]);
  // Validate without manually entering any lot_name.
  const done = run(reserved, 'stock.picking', delivery.id, 'Validate').db;
  assert.equal(search(done, 'stock.lot').find((l) => l.product_id === product && l.name === 'A').qty, 0);
  assert.equal(search(done, 'stock.lot').find((l) => l.product_id === product && l.name === 'B').qty, 2);

  // Explicit lot always wins: unconstrained demand takes the rest; unreserve/cancel stay intact.
  const explicit = create(base, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft', location_id: w.lot_stock_id,
    move_ids: [{ product_id: product, qty: 2, so_line: 0 }, { product_id: product, qty: 2, lot_name: 'A', so_line: 1 }],
  });
  const expReserved = reservePicking(explicit.db, read(explicit.db, 'stock.picking', explicit.id));
  assert.deepEqual(read(expReserved, 'stock.picking', explicit.id).move_ids.map((m) => [m.lot_name, m.qty, m.so_line]), [['A', 1, 0], ['B', 1, 0], ['A', 2, 1]]);
  const unreserved = unreservePicking(expReserved, read(expReserved, 'stock.picking', explicit.id));
  assert.equal(read(unreserved, 'stock.picking', explicit.id).state, 'waiting');
  const cancelled = cancelPicking(unreserved, read(unreserved, 'stock.picking', explicit.id));
  assert.equal(read(cancelled, 'stock.picking', explicit.id).state, 'cancel');

  // Serial-tracked product gets one line per serial with qty 1.
  const serial = setupLotStock({ tracking: 'serial', lots: [['S1', 1, null], ['S2', 1, null], ['S3', 1, null]], strategy: 'lifo' });
  const serDel = create(serial.db, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft', location_id: serial.w.lot_stock_id,
    move_ids: [{ product_id: serial.product, qty: 2, so_line: 3 }],
  });
  const serReserved = reservePicking(serDel.db, read(serDel.db, 'stock.picking', serDel.id));
  assert.deepEqual(read(serReserved, 'stock.picking', serDel.id).move_ids.map((m) => [m.lot_name, m.qty, m.so_line]), [['S3', 1, 3], ['S2', 1, 3]]);
  const serDone = run(serReserved, 'stock.picking', serDel.id, 'Validate').db;
  assert.equal(read(serDone, 'stock.picking', serDel.id).state, 'done');
});

test('Finding 2: validatePicking and Validate buttons honor create_backorder always/never/ask on ordinary and routed transfers and sync replay', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  db = write(db, 'stock.warehouse', w.id, { delivery_steps: 'pick_ship' });
  const p = create(db, 'product', { name: 'Backorder Widget', type: 'goods', qty_available: 0, cost: 5 });
  db = receive(p.db, p.id, 20, 5, { stockLine: { location_id: w.lot_stock_id, company_id: 1 } });
  // Always: creates backorder without prompting confirm().
  db = write(db, 'stock.picking.type', w.in_type_id, { create_backorder: 'always' });
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 5, quantity: 2 }] });
  globalThis.confirm = () => { throw new Error('confirm must not be called for always'); };
  let alwaysDone;
  try { alwaysDone = run(rec.db, 'stock.picking', rec.id, 'Validate').db; } finally { delete globalThis.confirm; }
  const recBo = search(alwaysDone, 'stock.picking').find((x) => x.backorder_id === rec.id);
  assert.equal(recBo.move_ids[0].qty, 3);
  assert.equal(sync(rec.db, alwaysDone).records['stock.picking'].find((x) => x.backorder_id === rec.id).move_ids[0].qty, 3);

  // Never on routed internal pick step: drops remaining qty without prompting confirm().
  db = write(db, 'stock.picking.type', w.pick_type_id, { create_backorder: 'never' });
  const routed = createOrderTransfers(db, { type: 'outgoing', origin: 'SO-BO-NEVER', lines: [{ product_id: p.id, qty: 6 }] });
  const pick = search(routed, 'stock.picking').find((x) => x.origin === 'SO-BO-NEVER' && x.picking_type === 'internal');
  const partialPick = write(routed, 'stock.picking', pick.id, { move_ids: [{ ...pick.move_ids[0], quantity: 4 }] });
  globalThis.confirm = () => { throw new Error('confirm must not be called for never'); };
  let neverDone;
  try { neverDone = run(partialPick, 'stock.picking', pick.id, 'Validate').db; } finally { delete globalThis.confirm; }
  assert.equal(search(neverDone, 'stock.picking').some((x) => x.backorder_id === pick.id), false);
  assert.equal(read(neverDone, 'stock.picking', pick.id).move_ids[0].qty, 4);
  assert.equal(sync(partialPick, neverDone).records['stock.picking'].some((x) => x.backorder_id === pick.id), false);

  // Untyped transfer behaves as 'ask'.
  const untyped = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: [{ product_id: p.id, qty: 4, quantity: 1 }] });
  const cleared = { ...untyped.db, records: { ...untyped.db.records, 'stock.picking': untyped.db.records['stock.picking'].map((x) => (x.id === untyped.id ? { ...x, picking_type_id: null, location_id: null } : x)), 'stock.picking.type': [] } };
  let asked = 0;
  globalThis.confirm = () => { asked += 1; return false; };
  try {
    const res = validatePicking(cleared, read(cleared, 'stock.picking', untyped.id), { apply: (d) => d });
    assert.equal(asked, 1);
    assert.equal(res.backorderId, null);
  } finally { delete globalThis.confirm; }
});

test('Finding 3: completed transfers refuse clearing or assigning picking_type_id via ORM and sync', () => {
  const db = ensureMainWarehouse(seed());
  const w = wh(db);
  const doneTyped = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'done', move_ids: [{ product_id: 7, qty: 1 }] });
  assert.throws(() => write(doneTyped.db, 'stock.picking', doneTyped.id, { picking_type_id: null }), /Completed transfers cannot be changed/);
  const forgedClear = { ...doneTyped.db, records: { ...doneTyped.db.records, 'stock.picking': doneTyped.db.records['stock.picking'].map((p) => (p.id === doneTyped.id ? { ...p, picking_type_id: null } : p)) } };
  assert.throws(() => sync(doneTyped.db, forgedClear), /Completed transfers cannot be changed/);

  const doneUntyped = create(db, 'stock.picking', { picking_type: 'internal', state: 'done', move_ids: [{ product_id: 7, qty: 1 }] });
  assert.equal(read(doneUntyped.db, 'stock.picking', doneUntyped.id).picking_type_id, undefined);
  assert.throws(() => write(doneUntyped.db, 'stock.picking', doneUntyped.id, { picking_type_id: w.int_type_id }), /Completed transfers cannot be changed/);
  const forgedAssign = { ...doneUntyped.db, records: { ...doneUntyped.db.records, 'stock.picking': doneUntyped.db.records['stock.picking'].map((p) => (p.id === doneUntyped.id ? { ...p, picking_type_id: w.int_type_id } : p)) } };
  assert.throws(() => sync(doneUntyped.db, forgedAssign), /Completed transfers cannot be changed/);
});

test('Finding 4: archived legacy Vendors/Customers view locations are ignored and replaced by active partner locations', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const legacy = {
    ...db,
    records: {
      ...db.records,
      'stock.location': db.records['stock.location'].map((l) => (['supplier', 'customer'].includes(l.usage) ? { ...l, usage: 'view', active: false } : l)),
    },
  };
  assert.equal(externalLocationId(legacy, 'supplier', 1), undefined);
  assert.equal(externalLocationId(legacy, 'customer', 1), undefined);
  db = ensureWarehouseLocations(legacy, w.id);
  const supId = externalLocationId(db, 'supplier', 1);
  const custId = externalLocationId(db, 'customer', 1);
  assert.equal(read(db, 'stock.location', supId).active, true);
  assert.equal(read(db, 'stock.location', custId).active, true);
  const [receipt] = planTransfers(db, w.id, 'incoming', [{ product_id: 7, qty: 1 }]);
  const [delivery] = planTransfers(db, w.id, 'outgoing', [{ product_id: 7, qty: 1 }]);
  assert.equal(receipt.location_id, supId);
  assert.equal(delivery.location_dest_id, custId);
});

test('Findings 5 & 6: Closest Location and Least Packages are excluded from user choice and fall back to FIFO', () => {
  const { db, w, product } = setupLotStock({ strategy: 'fifo' });
  const locDomain = models['stock.location'].fields.removal_strategy_id.domain;
  const catDomain = models['product.category'].fields.removal_strategy_id.domain;
  const strategies = search(db, 'product.removal');
  for (const domain of [locDomain, catDomain]) {
    assert.deepEqual(strategies.filter((s) => domain(s)).map((s) => s.method), ['fifo', 'lifo', 'fefo']);
  }
  const delivery = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w.lot_stock_id, move_ids: [{ product_id: product, qty: 4 }] }).db;
  for (const method of ['closest', 'least_packages']) {
    const updated = write(delivery, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, method) });
    assert.equal(removalStrategy(updated, product, w.lot_stock_id), 'fifo');
    const map = quantReservationMap(updated, product, 1);
    const held = Object.fromEntries(search(updated, 'stock.quant').filter((q) => q.product_id === product && q.lot_id).map((q) => [read(updated, 'stock.lot', q.lot_id).name, map.get(q.id) || 0]));
    assert.deepEqual(held, { A: 3, B: 1, C: 0 });
  }
});

test('Finding 7: manual and by_date stop auto-reservation at confirmation and step release; Check Availability and cron reserve when due', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  db = write(db, 'stock.warehouse', w.id, { delivery_steps: 'pick_ship' });
  const prod = create(db, 'product', { name: 'Scheduled Item', type: 'goods', qty_available: 10, cost: 5 });
  db = prod.db;

  // Manual pick & ship: order confirm leaves pick waiting; explicit Check Availability reserves it; validating pick leaves ship waiting.
  db = write(db, 'stock.picking.type', w.pick_type_id, { reservation_method: 'manual' });
  db = write(db, 'stock.picking.type', w.out_type_id, { reservation_method: 'manual' });
  db = createOrderTransfers(db, { type: 'outgoing', origin: 'MANUAL-1', lines: [{ product_id: prod.id, qty: 3 }] });
  const [mPick] = search(db, 'stock.picking').filter((p) => p.origin === 'MANUAL-1').sort((a, b) => a.id - b.id);
  assert.equal(mPick.state, 'waiting');
  db = run(db, 'stock.picking', mPick.id, 'Check Availability').db;
  assert.equal(read(db, 'stock.picking', mPick.id).state, 'ready');
  db = run(db, 'stock.picking', mPick.id, 'Validate').db;
  // The ship step pushed from the done pick does not reserve: its operation type reserves by hand.
  const mShip = search(db, 'stock.picking').find((p) => p.origin === 'MANUAL-1' && p.move_orig_picking_id === mPick.id);
  assert.equal(read(db, 'stock.picking', mShip.id).state, 'waiting');
  db = run(db, 'stock.picking', mShip.id, 'Check Availability').db;
  assert.equal(read(db, 'stock.picking', mShip.id).state, 'ready');

  // by_date: reserves via scheduler once at >= scheduled_date - days (priority uses reservation_days_before_priority).
  db = write(db, 'stock.picking.type', w.pick_type_id, { reservation_method: 'by_date', reservation_days_before: 2, reservation_days_before_priority: 5 });
  const sched = addDays(today(), 10);
  db = createOrderTransfers(db, { type: 'outgoing', origin: 'DATE-NORMAL', scheduled_date: sched, lines: [{ product_id: prod.id, qty: 2 }] });
  db = createOrderTransfers(db, { type: 'outgoing', origin: 'DATE-URGENT', scheduled_date: sched, lines: [{ product_id: prod.id, qty: 2 }] });
  const normalPick = search(db, 'stock.picking').find((p) => p.origin === 'DATE-NORMAL' && p.picking_type === 'internal');
  const urgentPick = search(db, 'stock.picking').find((p) => p.origin === 'DATE-URGENT' && p.picking_type === 'internal');
  db = write(db, 'stock.picking', urgentPick.id, { priority: 1 });
  assert.deepEqual([read(db, 'stock.picking', normalPick.id).state, read(db, 'stock.picking', urgentPick.id).state], ['waiting', 'waiting']);

  db = runScheduledJobs(db, addDays(sched, -6));
  assert.deepEqual([read(db, 'stock.picking', normalPick.id).state, read(db, 'stock.picking', urgentPick.id).state], ['waiting', 'waiting']);
  db = runScheduledJobs(db, addDays(sched, -5));
  assert.deepEqual([read(db, 'stock.picking', normalPick.id).state, read(db, 'stock.picking', urgentPick.id).state], ['waiting', 'ready']);
  db = runScheduledJobs(db, addDays(sched, -2));
  assert.deepEqual([read(db, 'stock.picking', normalPick.id).state, read(db, 'stock.picking', urgentPick.id).state], ['ready', 'ready']);
});

test('Finding 8: use_create_lots and use_existing_lots govern receipts, deliveries, internal transfers and dropships', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const prod = create(db, 'product', { name: 'Lot Perm Goods', type: 'goods', tracking: 'lot', qty_available: 0, cost: 5, vendor_id: 2 });
  db = prod.db;

  // Create LOT-1 with creation allowed.
  const r1 = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: prod.id, qty: 4, lot_name: 'LOT-1' }] });
  db = run(r1.db, 'stock.picking', r1.id, 'Validate').db;

  // Disable creation on receipt -> unknown lot fails; enable existing lots -> existing lot works.
  db = write(db, 'stock.picking.type', w.in_type_id, { use_create_lots: false, use_existing_lots: true });
  const rBad = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: prod.id, qty: 2, lot_name: 'LOT-NEW' }] });
  assert.throws(() => run(rBad.db, 'stock.picking', rBad.id, 'Validate'), /creating new lots/);
  const rOk = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: prod.id, qty: 2, lot_name: 'LOT-1' }] });
  db = run(rOk.db, 'stock.picking', rOk.id, 'Validate').db;
  assert.equal(search(db, 'stock.lot').find((l) => l.name === 'LOT-1').qty, 6);

  // Disable existing lots on delivery and internal -> using LOT-1 fails.
  db = write(db, 'stock.picking.type', w.out_type_id, { use_existing_lots: false });
  const delBad = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', move_ids: [{ product_id: prod.id, qty: 1, lot_name: 'LOT-1' }] });
  assert.throws(() => run(delBad.db, 'stock.picking', delBad.id, 'Validate'), /using existing lots/);

  const shelf = create(db, 'stock.location', { name: 'Bin X', parent_id: w.lot_stock_id });
  db = write(shelf.db, 'stock.picking.type', w.int_type_id, { use_existing_lots: false });
  const intBad = create(db, 'stock.picking', { picking_type_id: w.int_type_id, state: 'ready', location_id: w.lot_stock_id, location_dest_id: shelf.id, move_ids: [{ product_id: prod.id, qty: 1, lot_name: 'LOT-1' }] });
  assert.throws(() => run(intBad.db, 'stock.picking', intBad.id, 'Validate'), /using existing lots/);

  // Dropship respects use_create_lots and use_existing_lots.
  const vendor = search(db, 'res.partner')[0];
  const customer = search(db, 'res.partner')[1];
  const po = create(db, 'purchase.order', { partner_id: vendor.id, dropship_partner_id: customer.id, order_line: [{ product_id: prod.id, qty: 1, price_unit: 5 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order').db;
  const ds = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  db = write(db, 'stock.picking.type', ds.picking_type_id, { use_create_lots: false, use_existing_lots: false });
  const dsUnknown = write(db, 'stock.picking', ds.id, { move_ids: [{ ...ds.move_ids[0], lot_name: 'DS-NEW' }] });
  assert.throws(() => run(dsUnknown, 'stock.picking', ds.id, 'Validate'), /creating new lots/);
  const dsExisting = write(db, 'stock.picking', ds.id, { move_ids: [{ ...ds.move_ids[0], lot_name: 'LOT-1' }] });
  assert.throws(() => run(dsExisting, 'stock.picking', ds.id, 'Validate'), /using existing lots/);
  const dsAllowed = write(dsExisting, 'stock.picking.type', ds.picking_type_id, { use_existing_lots: true });
  assert.equal(read(run(dsAllowed, 'stock.picking', ds.id, 'Validate').db, 'stock.picking', ds.id).state, 'done');
});

test('Finding 9: manual and routed transfers use operation type sequence_code without reusing references', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  db = write(db, 'stock.warehouse', w.id, { reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  const existingOut = search(db, 'stock.picking').filter((p) => p.name?.startsWith('WH/OUT/')).length;
  db = createOrderTransfers(db, { type: 'outgoing', origin: 'SEQ-1', lines: [{ product_id: 7, qty: 1 }] });
  const [pick1] = search(db, 'stock.picking').filter((p) => p.origin === 'SEQ-1').sort((a, b) => a.id - b.id);
  assert.equal(pick1.name, 'WH/PICK/00001');
  // The pushed pack and ship steps take their operation types' sequences too.
  db = run(db, 'stock.picking', pick1.id, 'Validate').db;
  const pack1 = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pick1.id);
  assert.equal(pack1.name, 'WH/PACK/00001');
  db = run(db, 'stock.picking', pack1.id, 'Validate').db;
  const out1 = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pack1.id);
  const nextOut = `WH/OUT/${String(existingOut + 1).padStart(5, '0')}`;
  assert.equal(out1.name, nextOut);

  // Manual transfer keeps counting on default prefix; renaming prefix uses new one; switching back never reuses.
  const man1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, move_ids: [{ product_id: 7, qty: 1 }] });
  db = man1.db;
  assert.equal(read(db, 'stock.picking', man1.id).name, `WH/OUT/${String(existingOut + 2).padStart(5, '0')}`);
  db = write(db, 'stock.picking.type', w.out_type_id, { sequence_code: 'SHIP/' });
  const man2 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, move_ids: [{ product_id: 7, qty: 1 }] });
  db = man2.db;
  assert.equal(read(db, 'stock.picking', man2.id).name, 'SHIP/00001');
  db = write(db, 'stock.picking.type', w.out_type_id, { sequence_code: 'WH/OUT/' });
  const man3 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, move_ids: [{ product_id: 7, qty: 1 }] });
  assert.equal(read(man3.db, 'stock.picking', man3.id).name, `WH/OUT/${String(existingOut + 3).padStart(5, '0')}`);
});

test('Finding 10: creating a transfer with an explicit picking_type_id fills omitted default locations', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const shelf = create(db, 'stock.location', { name: 'Custom Source', parent_id: w.lot_stock_id });
  const custom = create(shelf.db, 'stock.picking.type', {
    name: 'Express Out', code: 'outgoing', sequence_code: 'EXP/', warehouse_id: w.id, company_id: 1,
    default_location_src_id: shelf.id, default_location_dest_id: externalLocationId(shelf.db, 'customer', 1),
  });
  const created = create(custom.db, 'stock.picking', { picking_type_id: custom.id, move_ids: [{ product_id: 7, qty: 1 }] });
  const p = read(created.db, 'stock.picking', created.id);
  assert.equal(p.picking_type, 'outgoing');
  assert.equal(p.location_id, shelf.id);
  assert.equal(p.location_dest_id, externalLocationId(custom.db, 'customer', 1));
  assert.equal(p.name, 'EXP/00001');
});

test('Finding 11: switching picking_type on a draft transfer replaces incompatible endpoints and keeps compatible overrides', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const shelf = create(db, 'stock.location', { name: 'Special Bin', parent_id: w.lot_stock_id });
  const del = create(shelf.db, 'stock.picking', { picking_type_id: w.out_type_id, move_ids: [{ product_id: 7, qty: 1 }] });
  const switched = write(del.db, 'stock.picking', del.id, { picking_type: 'incoming' });
  const p = read(switched, 'stock.picking', del.id);
  assert.equal(p.picking_type_id, w.in_type_id);
  assert.equal(read(switched, 'stock.location', p.location_id).usage, 'supplier');
  assert.equal(p.location_dest_id, w.lot_stock_id);
  const validated = run(switched, 'stock.picking', del.id, 'Mark as Todo').db;
  assert.equal(read(run(validated, 'stock.picking', del.id, 'Validate').db, 'stock.picking', del.id).state, 'done');

  // Deliberate compatible destination override survives switching between two incoming types.
  const rec2 = create(switched, 'stock.picking.type', {
    name: 'Alt Receipts', code: 'incoming', sequence_code: 'ALT/', warehouse_id: w.id, company_id: 1,
    default_location_src_id: externalLocationId(switched, 'supplier', 1), default_location_dest_id: w.lot_stock_id,
  });
  const customDest = create(rec2.db, 'stock.picking', { picking_type_id: w.in_type_id, location_dest_id: shelf.id, move_ids: [{ product_id: 7, qty: 1 }] });
  const movedType = write(customDest.db, 'stock.picking', customDest.id, { picking_type_id: rec2.id });
  assert.equal(read(movedType, 'stock.picking', customDest.id).location_dest_id, shelf.id);
});

test('Finding 12: returns from legacy untyped deliveries honor custom return_picking_type_id and resist cyclic return chains', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const customRet = create(db, 'stock.picking.type', {
    name: 'Returns', code: 'incoming', sequence_code: 'RET/', warehouse_id: w.id, company_id: 1,
    default_location_src_id: externalLocationId(db, 'customer', 1), default_location_dest_id: w.lot_stock_id,
  });
  db = write(customRet.db, 'stock.picking.type', w.out_type_id, { return_picking_type_id: customRet.id });
  const legacyDel = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w.lot_stock_id, location_dest_id: externalLocationId(db, 'customer', 1), move_ids: [{ product_id: 7, qty: 2 }] });
  const stripped = { ...legacyDel.db, records: { ...legacyDel.db.records, 'stock.picking': legacyDel.db.records['stock.picking'].map((p) => (p.id === legacyDel.id ? { ...p, picking_type_id: undefined } : p)) } };
  const done = run(stripped, 'stock.picking', legacyDel.id, 'Validate').db;
  const ret = returnPicking(done, read(done, 'stock.picking', legacyDel.id));
  assert.equal(read(ret.db, 'stock.picking', ret.id).picking_type_id, customRet.id);
  assert.equal(read(ret.db, 'stock.picking', ret.id).name, 'RET/00001');

  // Cyclic return_of chain does not recurse infinitely.
  const cyc = { ...done, records: { ...done.records, 'stock.picking': done.records['stock.picking'].map((p) => (p.id === legacyDel.id ? { ...p, picking_type_id: undefined, return_of: legacyDel.id } : p)) } };
  assert.doesNotThrow(() => models['stock.picking.type'].fields.count_picking.compute(read(cyc, 'stock.picking.type', w.out_type_id), cyc));
});

test('Finding 13: archiving a warehouse archives all core types and blocks new transfers while preserving historical ones', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const old = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'ready', move_ids: [{ product_id: 7, qty: 1 }] });
  db = write(old.db, 'stock.warehouse', w.id, { active: false });
  for (const field of ['in_type_id', 'out_type_id', 'int_type_id', 'pick_type_id', 'pack_type_id', 'qc_type_id', 'store_type_id']) {
    assert.equal(read(db, 'stock.picking.type', w[field]).active, false, field);
  }
  const domain = models['stock.picking'].fields.picking_type_id.domain;
  assert.equal(domain(read(db, 'stock.picking.type', w.out_type_id), { company_id: 1 }, db), false);
  assert.throws(() => create(db, 'stock.picking', { picking_type_id: w.out_type_id, move_ids: [{ product_id: 7, qty: 1 }] }), /active operation type/);
  // Historical transfer keeps its type and still validates.
  const done = run(db, 'stock.picking', old.id, 'Validate').db;
  assert.equal(read(done, 'stock.picking', old.id).state, 'done');
  assert.equal(read(done, 'stock.picking', old.id).picking_type_id, w.out_type_id);
  // Restoring warehouse restores core types.
  const restored = write(done, 'stock.warehouse', w.id, { active: true });
  for (const field of ['in_type_id', 'out_type_id', 'int_type_id']) assert.equal(read(restored, 'stock.picking.type', w[field]).active, true);
});

test('Finding 14: warehouse-type ownership and reciprocal links are enforced in both ORM and sync', () => {
  let db = ensureMainWarehouse(seed());
  const w1 = wh(db);
  const w2Res = create(db, 'stock.warehouse', { name: 'Second Warehouse', code: 'WH2', company_id: 1 });
  db = ensureWarehouseLocations(w2Res.db, w2Res.id);
  const w2 = read(db, 'stock.warehouse', w2Res.id);

  assert.throws(() => write(db, 'stock.picking.type', w1.out_type_id, { warehouse_id: w2.id }), /match the warehouse/);
  const forgedType = { ...db, records: { ...db.records, 'stock.picking.type': db.records['stock.picking.type'].map((t) => (t.id === w1.out_type_id ? { ...t, warehouse_id: w2.id } : t)) } };
  assert.throws(() => sync(db, forgedType), /match the warehouse|belonging to this warehouse/);

  const forgedWhWrongOwner = { ...db, records: { ...db.records, 'stock.warehouse': db.records['stock.warehouse'].map((w) => (w.id === w2.id ? { ...w, out_type_id: w1.out_type_id } : w)) } };
  assert.throws(() => sync(db, forgedWhWrongOwner), /belonging to this warehouse/);

  const forgedWhWrongCode = { ...db, records: { ...db.records, 'stock.warehouse': db.records['stock.warehouse'].map((w) => (w.id === w2.id ? { ...w, out_type_id: w2.in_type_id } : w)) } };
  assert.throws(() => sync(db, forgedWhWrongCode), /matching this warehouse step|distinct/);
});

test('Finding 15: archiving or restoring a virtual parent location stays within the parent company', () => {
  let db = ensureMainWarehouse(seed());
  const c2 = createCompany(db, { name: 'Branch Co' });
  db = c2.db;
  const parent = create(db, 'stock.location', { name: 'Shared View', usage: 'view', company_id: 1 });
  const c1Child = create(parent.db, 'stock.location', { name: 'C1 Child', usage: 'internal', parent_id: parent.id, company_id: 1 });
  const c2Empty = create(c1Child.db, 'stock.location', { name: 'C2 Empty', usage: 'internal', parent_id: parent.id, company_id: c2.id });
  const c2Child = create(c2Empty.db, 'stock.location', { name: 'C2 Child', usage: 'internal', parent_id: parent.id, company_id: c2.id });
  const c2Prod = create(c2Child.db, 'product', { name: 'C2 Goods', type: 'goods', qty_available: 0, cost: 5 });
  const c2Rec = create(c2Prod.db, 'stock.picking', { company_id: c2.id, picking_type: 'incoming', state: 'ready', location_dest_id: c2Child.id, move_ids: [{ product_id: c2Prod.id, qty: 3 }] });
  db = run(c2Rec.db, 'stock.picking', c2Rec.id, 'Validate').db;

  // Company 1 archiving parent disables c1Child but leaves c2Child and c2Empty active (and c2 stock does not block c1).
  const archived = write(db, 'stock.location', parent.id, { active: false });
  assert.equal(read(archived, 'stock.location', c1Child.id).active, false);
  assert.equal(read(archived, 'stock.location', c2Child.id).active, true);
  assert.equal(read(archived, 'stock.location', c2Empty.id).active, true);
  assert.equal(read(sync(db, archived), 'stock.location', c1Child.id).active, false);

  // Archive c2Empty independently, then restore parent: c1Child restores, c2Empty stays archived.
  const c2Archived = write(archived, 'stock.location', c2Empty.id, { active: false });
  const restored = write(c2Archived, 'stock.location', parent.id, { active: true });
  assert.equal(read(restored, 'stock.location', c1Child.id).active, true);
  assert.equal(read(restored, 'stock.location', c2Empty.id).active, false);
});

test('Finding 16: company scrap_location_id and scrap validation ignore inventory adjustment locations and use active Scrap', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Scrap Widget', type: 'goods', cost: 10, qty_available: 0 });
  const qIn = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: w.lot_stock_id, move_ids: [{ product_id: p.id, qty: 5 }] });
  db = run(qIn.db, 'stock.picking', qIn.id, 'Validate').db;
  const quant = search(db, 'stock.quant').find((q) => q.product_id === p.id);
  db = applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: 4 }), [quant.id], { date: today() });
  assert.ok(search(db, 'stock.location').some((l) => l.name === 'Inventory Adjustment' && l.usage === 'inventory'));
  assert.equal(read(db, 'res.company', 1).scrap_location_id, null);

  const sc = create(db, 'stock.scrap', { product_id: p.id, scrap_qty: 1, location_id: w.lot_stock_id });
  db = run(sc.db, 'stock.scrap', sc.id, 'Validate').db;
  const scrapMove = read(db, 'stock.picking', read(db, 'stock.scrap', sc.id).scrap_picking_id);
  assert.equal(read(db, 'res.company', 1).scrap_location_id, scrapMove.location_dest_id);
  assert.equal(read(db, 'stock.location', scrapMove.location_dest_id).name, 'Scrap');
});

test('Finding 17: multi-location FEFO/LIFO reservation orders per source without cross-warehouse interference', () => {
  let db = ensureMainWarehouse(seed());
  const w1 = wh(db);
  const w2Res = create(db, 'stock.warehouse', { name: 'Second', code: 'W2', company_id: 1 });
  db = ensureWarehouseLocations(w2Res.db, w2Res.id);
  const w2 = read(db, 'stock.warehouse', w2Res.id);
  db = write(db, 'stock.location', w1.lot_stock_id, { removal_strategy_id: removal(db, 'fefo') });
  db = write(db, 'stock.location', w2.lot_stock_id, { removal_strategy_id: removal(db, 'lifo') });
  const prod = create(db, 'product', { name: 'Multi-WH Lot', type: 'goods', tracking: 'lot', qty_available: 0, cost: 5 });
  db = prod.db;
  for (const [loc, lot, qty, days] of [[w1.lot_stock_id, 'W1-LATE', 2, 30], [w1.lot_stock_id, 'W1-EARLY', 2, 5], [w2.lot_stock_id, 'W2-FIRST', 2, 1], [w2.lot_stock_id, 'W2-SECOND', 2, 20]]) {
    const rec = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: loc, move_ids: [{ product_id: prod.id, qty, lot_name: lot, expiration_date: addDays(today(), days) }] });
    db = run(rec.db, 'stock.picking', rec.id, 'Validate').db;
  }
  const d1 = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w1.lot_stock_id, move_ids: [{ product_id: prod.id, qty: 1 }] });
  const d2 = create(d1.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: w2.lot_stock_id, move_ids: [{ product_id: prod.id, qty: 1 }] });
  const map = quantReservationMap(d2.db, prod.id, 1);
  const reservedLot = (locId) => {
    const q = search(d2.db, 'stock.quant').find((x) => x.product_id === prod.id && x.location_id === locId && (map.get(x.id) || 0) > 0);
    return read(d2.db, 'stock.lot', q.lot_id).name;
  };
  assert.equal(reservedLot(w1.lot_stock_id), 'W1-EARLY');
  assert.equal(reservedLot(w2.lot_stock_id), 'W2-SECOND');
});

test('Finding 18: partial validation backorder retains custom operation type, warehouse, and sequence prefix', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const customIn = create(db, 'stock.picking.type', {
    name: 'Priority Receipts', code: 'incoming', sequence_code: 'PRCV/', warehouse_id: w.id, company_id: 1,
    create_backorder: 'always', default_location_src_id: externalLocationId(db, 'supplier', 1), default_location_dest_id: w.lot_stock_id,
  });
  const rec = create(customIn.db, 'stock.picking', {
    picking_type_id: customIn.id, warehouse_id: w.id, state: 'ready',
    move_ids: [{ product_id: 7, qty: 5, quantity: 2 }],
  });
  const done = run(rec.db, 'stock.picking', rec.id, 'Validate').db;
  const bo = search(done, 'stock.picking').find((p) => p.backorder_id === rec.id);
  assert.equal(bo.picking_type_id, customIn.id);
  assert.equal(bo.warehouse_id, w.id);
  assert.equal(bo.name, 'PRCV/00002');
});
