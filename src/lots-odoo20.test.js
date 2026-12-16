import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { freeQty, quantReservationMap, returnPicking } from './models/picking.js';
import { generateSerialsOrLots, pastRemoval } from './models/lot-expiry.js';
import { lotTraceability } from './models/lot-trace.js';
import { validateScrap } from './models/mrp.js';
import { applyDiff, diffDb } from './sync.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);
const removal = (db, method) => search(db, 'product.removal').find((r) => r.method === method).id;

function expiringProduct(db, vals = {}) {
  return create(db, 'product', {
    name: 'Fresh Milk',
    type: 'goods',
    tracking: 'lot',
    use_expiration_date: true,
    expiration_time: 10,
    use_time: 2,
    removal_time: 3,
    alert_time: 4,
    cost: 5,
    qty_available: 0,
    ...vals,
  });
}

test('A1: product expiry fields have defaults, visibility conditions, and nonnegative integer guards', () => {
  const db = seed();
  const untracked = create(db, 'product', { name: 'Plain', type: 'goods', tracking: 'none' });
  const p0 = read(untracked.db, 'product', untracked.id);
  assert.equal(p0.use_expiration_date, false);
  const f = models.product.fields;
  assert.equal(f.use_expiration_date.hideWhen(p0), true);
  for (const key of ['expiration_time', 'use_time', 'removal_time', 'alert_time']) {
    assert.equal(f[key].hideWhen(p0), true);
    assert.throws(() => create(db, 'product', { name: 'Bad', type: 'goods', tracking: 'lot', use_expiration_date: true, [key]: -1 }), /nonnegative/i);
    assert.throws(() => create(db, 'product', { name: 'BadFloat', type: 'goods', tracking: 'lot', use_expiration_date: true, [key]: 1.5 }), /integer/i);
  }
  const tracked = create(db, 'product', { name: 'Tracked', type: 'goods', tracking: 'lot', use_expiration_date: true });
  const p1 = read(tracked.db, 'product', tracked.id);
  assert.equal(f.use_expiration_date.hideWhen(p1), false);
  assert.equal(f.expiration_time.hideWhen(p1), false);
  const untrackedAfter = write(tracked.db, 'product', tracked.id, { tracking: 'none' });
  assert.equal(read(untrackedAfter, 'product', tracked.id).use_expiration_date, false);
});

test('A2: receipt of an expiring product computes dates without typed date, respects typed date, and second receipt keeps dates', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = expiringProduct(db);
  db = p.db;
  const rDate = '2026-12-01';
  const r1 = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 4, lot_name: 'LOT-AUTO' }] });
  db = run(r1.db, 'stock.picking', r1.id, 'Validate', undefined, { date: rDate }).db;
  const lot1 = search(db, 'stock.lot').find((l) => l.name === 'LOT-AUTO');
  assert.equal(lot1.expiration_date, '2026-12-11');
  assert.equal(lot1.use_date, '2026-12-09');
  assert.equal(lot1.removal_date, '2026-12-08');
  assert.equal(lot1.alert_date, '2026-12-07');

  // Receipt with typed expiration date uses it to compute the other 3 dates.
  const r2 = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 2, lot_name: 'LOT-TYPED', expiration_date: '2027-01-20' }] });
  db = run(r2.db, 'stock.picking', r2.id, 'Validate', undefined, { date: rDate }).db;
  const lot2 = search(db, 'stock.lot').find((l) => l.name === 'LOT-TYPED');
  assert.equal(lot2.expiration_date, '2027-01-20');
  assert.equal(lot2.use_date, '2027-01-18');
  assert.equal(lot2.removal_date, '2027-01-17');
  assert.equal(lot2.alert_date, '2027-01-16');

  // Second receipt of the same lot must NOT change dates.
  const r3 = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 3, lot_name: 'LOT-AUTO', expiration_date: '2029-05-05' }] });
  db = run(r3.db, 'stock.picking', r3.id, 'Validate', undefined, { date: '2026-12-15' }).db;
  const lot1After = read(db, 'stock.lot', lot1.id);
  assert.equal(lot1After.qty, 7);
  assert.equal(lot1After.expiration_date, '2026-12-11');
  assert.equal(lot1After.removal_date, '2026-12-08');

  // Measured: times 30 / use 5 / removal 3 / alert 10; typed exp +12 -> use +7, removal +9, alert +2.
  const pMeasured = create(db, 'product', { name: 'Measured Exp', type: 'goods', tracking: 'lot', use_expiration_date: true, expiration_time: 30, use_time: 5, removal_time: 3, alert_time: 10 });
  db = pMeasured.db;
  const rMeasured = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: pMeasured.id, qty: 2, lot_name: 'LOT-M', expiration_date: addDays('2026-12-01', 12) }] });
  db = run(rMeasured.db, 'stock.picking', rMeasured.id, 'Validate', undefined, { date: '2026-12-01', confirmExpired: true }).db;
  const lotM = search(db, 'stock.lot').find((l) => l.name === 'LOT-M');
  assert.equal(lotM.use_date, addDays('2026-12-01', 7));
  assert.equal(lotM.removal_date, addDays('2026-12-01', 9));
  assert.equal(lotM.alert_date, addDays('2026-12-01', 2));

  // Hand-edit removal_date (+1 day), then shift expiration_date by +10 -> all 3 shift by +10 keeping distance.
  db = write(db, 'stock.lot', lotM.id, { removal_date: addDays('2026-12-01', 10) });
  db = write(db, 'stock.lot', lotM.id, { expiration_date: addDays('2026-12-01', 22) });
  const lotMShifted = read(db, 'stock.lot', lotM.id);
  assert.equal(lotMShifted.use_date, addDays('2026-12-01', 17));
  assert.equal(lotMShifted.removal_date, addDays('2026-12-01', 20));
  assert.equal(lotMShifted.alert_date, addDays('2026-12-01', 12));

  // Removing expiration_date leaves the other dates untouched.
  db = write(db, 'stock.lot', lotM.id, { expiration_date: null });
  const lotMCleared = read(db, 'stock.lot', lotM.id);
  assert.equal(lotMCleared.use_date, addDays('2026-12-01', 17));
  assert.equal(lotMCleared.removal_date, addDays('2026-12-01', 20));
  assert.equal(lotMCleared.alert_date, addDays('2026-12-01', 12));

  // Lot with no expiration_date before computes all 3 from product times when expiration_date is set.
  const noExpLot = create(db, 'stock.lot', { name: 'LOT-NOEXP', product_id: p.id });
  const clearedNoExp = write(noExpLot.db, 'stock.lot', noExpLot.id, { expiration_date: null, use_date: null, removal_date: null, alert_date: null });
  db = write(clearedNoExp, 'stock.lot', noExpLot.id, { expiration_date: '2027-03-10' });
  const lotComputed = read(db, 'stock.lot', noExpLot.id);
  assert.equal(lotComputed.use_date, '2027-03-08');
  assert.equal(lotComputed.removal_date, '2027-03-07');
  assert.equal(lotComputed.alert_date, '2027-03-06');

  // Manual lot creation computes dates; non-expiring product keeps today's behaviour.
  const manual = create(db, 'stock.lot', { name: 'LOT-MAN', product_id: p.id });
  const mLot = read(manual.db, 'stock.lot', manual.id);
  assert.equal(mLot.expiration_date, addDays(today(), 10));
  assert.equal(mLot.removal_date, addDays(today(), 7));

  const plainP = create(db, 'product', { name: 'Plain Tracked', type: 'goods', tracking: 'lot', use_expiration_date: false, expiration_time: 10 });
  const rPlain = create(plainP.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: plainP.id, qty: 1, lot_name: 'PL-1', expiration_date: '2027-06-01' }] });
  db = run(rPlain.db, 'stock.picking', rPlain.id, 'Validate').db;
  const pl = search(db, 'stock.lot').find((l) => l.name === 'PL-1');
  assert.equal(pl.expiration_date, '2027-06-01');
  assert.equal(pl.removal_date ?? null, null);
});

test('A3: product_expiry_alert is expiration_date <= today, Expiration Alerts = alert_date <= today, Expired = product_expiry_alert', () => {
  let db = ensureMainWarehouse(seed());
  const p = expiringProduct(db, { expiration_time: 5, alert_time: 6 });
  const alertLot = create(p.db, 'stock.lot', { name: 'ALERT', product_id: p.id, expiration_date: addDays(today(), 3) });
  const okLot = create(alertLot.db, 'stock.lot', { name: 'OK', product_id: p.id, expiration_date: addDays(today(), 20) });
  const expTodayLot = create(okLot.db, 'stock.lot', { name: 'EXPTODAY', product_id: p.id, expiration_date: today() });
  const expiredLot = create(expTodayLot.db, 'stock.lot', { name: 'EXP', product_id: p.id, expiration_date: addDays(today(), -1) });
  db = expiredLot.db;
  assert.equal(read(db, 'stock.lot', alertLot.id).product_expiry_alert, false);
  assert.equal(read(db, 'stock.lot', okLot.id).product_expiry_alert, false);
  assert.equal(read(db, 'stock.lot', expTodayLot.id).product_expiry_alert, true);
  assert.equal(read(db, 'stock.lot', expiredLot.id).product_expiry_alert, true);

  const filters = models['stock.lot'].filters.flat();
  const alertFilter = filters.find((f) => f.label === 'Expiration Alerts');
  const expiredFilter = filters.find((f) => f.label === 'Expired');
  assert.ok(alertFilter);
  assert.ok(expiredFilter);
  assert.equal(alertFilter.fn(read(db, 'stock.lot', alertLot.id)), true);
  assert.equal(alertFilter.fn(read(db, 'stock.lot', okLot.id)), false);
  assert.equal(expiredFilter.fn(read(db, 'stock.lot', alertLot.id)), false);
  assert.equal(expiredFilter.fn(read(db, 'stock.lot', expTodayLot.id)), true);
  assert.equal(expiredFilter.fn(read(db, 'stock.lot', expiredLot.id)), true);
});

test('A4: FEFO excludes past-removal lots from auto-reservation while on-hand counts them and manual lot choice still works', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  db = write(db, 'stock.location', w.lot_stock_id, { removal_strategy_id: removal(db, 'fefo') });
  const p = expiringProduct(db, { use_expiration_date: true });
  db = p.db;
  // Measured: L1 10 (removal yesterday), L2 10 (+5), L3 5 (+10) -> delivery 14 reserves L2 10, L3 4.
  for (const [name, qty, exp, rem] of [
    ['L1', 10, addDays(today(), 2), addDays(today(), -1)],
    ['L3', 5, addDays(today(), 20), addDays(today(), 10)],
    ['L2', 10, addDays(today(), 15), addDays(today(), 5)],
  ]) {
    const lot = create(db, 'stock.lot', { name, product_id: p.id, expiration_date: exp, removal_date: rem });
    const rec = create(lot.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty, lot_name: name }] });
    db = run(rec.db, 'stock.picking', rec.id, 'Validate', undefined, { confirmExpired: true }).db;
  }
  const l1Rec = search(db, 'stock.lot').find((l) => l.name === 'L1');
  const l2Rec = search(db, 'stock.lot').find((l) => l.name === 'L2');
  assert.equal(pastRemoval(db, l1Rec), true);
  assert.equal(pastRemoval(db, l1Rec, addDays(today(), -2)), false);
  assert.equal(pastRemoval(db, l2Rec), false);
  assert.equal(read(db, 'product', p.id).qty_available, 25);

  const del = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'draft', move_ids: [{ product_id: p.id, qty: 14 }] });
  db = run(del.db, 'stock.picking', del.id, 'Mark as Todo').db;
  assert.equal(read(db, 'stock.picking', del.id).state, 'ready');
  assert.deepEqual(read(db, 'stock.picking', del.id).move_ids.map((m) => [m.lot_name, m.qty]), [['L2', 10], ['L3', 4]]);
  const map = quantReservationMap(db, p.id, 1);
  assert.equal([...map.values()].reduce((s, v) => s + v, 0), 14);

  // Delivery with only past-removal stock stays waiting; manual lot choice reserves and validates.
  const onlyOld = expiringProduct(db, { name: 'Only Old', use_expiration_date: true });
  const lotOld = create(onlyOld.db, 'stock.lot', { name: 'ONLY-OLD', product_id: onlyOld.id, expiration_date: addDays(today(), 1), removal_date: addDays(today(), -1) });
  const recOld = create(lotOld.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: onlyOld.id, qty: 6, lot_name: 'ONLY-OLD' }] });
  db = run(recOld.db, 'stock.picking', recOld.id, 'Validate', undefined, { confirmExpired: true }).db;
  const waitDel = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'draft', move_ids: [{ product_id: onlyOld.id, qty: 3 }] });
  db = run(waitDel.db, 'stock.picking', waitDel.id, 'Mark as Todo').db;
  assert.equal(read(db, 'stock.picking', waitDel.id).state, 'waiting');

  const manualDel = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'draft', move_ids: [{ product_id: onlyOld.id, qty: 3, lot_name: 'ONLY-OLD' }] });
  db = run(manualDel.db, 'stock.picking', manualDel.id, 'Mark as Todo').db;
  assert.equal(read(db, 'stock.picking', manualDel.id).state, 'ready');
  db = run(db, 'stock.picking', manualDel.id, 'Validate', undefined, { confirmExpired: true }).db;
  assert.equal(read(db, 'stock.picking', manualDel.id).state, 'done');

  // Ties on removal_date break by receipt order (in_date, then id), NOT expiration_date.
  const tieP = expiringProduct(db, { name: 'Tie Exp', use_expiration_date: true });
  db = tieP.db;
  for (const [name, exp, rem, rDate] of [
    ['TIE-FIRST', addDays(today(), 20), addDays(today(), 5), '2026-12-01'],
    ['TIE-SECOND', addDays(today(), 10), addDays(today(), 5), '2026-12-02'],
  ]) {
    const lot = create(db, 'stock.lot', { name, product_id: tieP.id, expiration_date: exp, removal_date: rem });
    const rec = create(lot.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: tieP.id, qty: 2, lot_name: name }] });
    db = run(rec.db, 'stock.picking', rec.id, 'Validate', undefined, { date: rDate, confirmExpired: true }).db;
  }
  const tieDel = create(db, 'stock.picking', { picking_type_id: w.out_type_id, state: 'draft', move_ids: [{ product_id: tieP.id, qty: 2 }] });
  db = run(tieDel.db, 'stock.picking', tieDel.id, 'Mark as Todo').db;
  assert.deepEqual(read(db, 'stock.picking', tieDel.id).move_ids.map((m) => m.lot_name), ['TIE-FIRST']);
});

test('A5: Validate asks confirmation for expired or past-removal lots actually moved on every transfer type, not on server replay', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = expiringProduct(db, { use_expiration_date: false });
  const lot = create(p.db, 'stock.lot', { name: 'OLD-LOT', product_id: p.id, expiration_date: addDays(today(), -5), removal_date: addDays(today(), -6) });
  db = lot.db;

  // Receipt of an existing expired lot asks confirmation naming the lot and aborts if declined.
  let asked = [];
  globalThis.confirm = (msg) => { asked.push(msg); return false; };
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 5, lot_name: 'OLD-LOT' }] });
  try {
    const abortedRec = run(rec.db, 'stock.picking', rec.id, 'Validate').db;
    assert.equal(asked.length, 1);
    assert.match(asked[0], /OLD-LOT/);
    assert.equal(read(abortedRec, 'stock.picking', rec.id).state, 'ready');
  } finally { delete globalThis.confirm; }

  // Confirming receipt validates; receipt of a new lot expiring today also asks.
  asked = [];
  globalThis.confirm = (msg) => { asked.push(msg); return true; };
  try {
    db = run(rec.db, 'stock.picking', rec.id, 'Validate').db;
    assert.equal(asked.length, 1);
    assert.equal(read(db, 'stock.picking', rec.id).state, 'done');

    asked = [];
    const recNew = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 2, lot_name: 'TODAY-LOT', expiration_date: today() }] });
    db = run(recNew.db, 'stock.picking', recNew.id, 'Validate').db;
    assert.equal(asked.length, 1);
    assert.match(asked[0], /TODAY-LOT/);
  } finally { delete globalThis.confirm; }

  // Delivery with unmoved expired line (quantity: 0) does NOT ask.
  const okLot = create(db, 'stock.lot', { name: 'FRESH-LOT', product_id: p.id, expiration_date: addDays(today(), 30), removal_date: addDays(today(), 25) });
  const recOk = create(okLot.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 3, lot_name: 'FRESH-LOT' }] });
  db = run(recOk.db, 'stock.picking', recOk.id, 'Validate').db;
  const unmovedDel = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, partner_id: 1, state: 'ready',
    move_ids: [{ product_id: p.id, qty: 1, quantity: 0, lot_name: 'OLD-LOT' }, { product_id: p.id, qty: 1, quantity: 1, lot_name: 'FRESH-LOT' }],
  });
  asked = [];
  globalThis.confirm = (msg) => { asked.push(msg); return true; };
  try {
    db = run(unmovedDel.db, 'stock.picking', unmovedDel.id, 'Validate', undefined, { backorder: false }).db;
    assert.equal(asked.length, 0, 'unmoved expired lot should not ask');
  } finally { delete globalThis.confirm; }

  // Delivery of expired lot asks and cancels if user declines.
  const del = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 1, state: 'ready', move_ids: [{ product_id: p.id, qty: 2, lot_name: 'OLD-LOT' }] });
  db = del.db;
  asked = [];
  globalThis.confirm = (msg) => { asked.push(msg); return false; };
  try {
    const aborted = run(db, 'stock.picking', del.id, 'Validate').db;
    assert.equal(asked.length, 1);
    assert.match(asked[0], /OLD-LOT/);
    assert.equal(read(aborted, 'stock.picking', del.id).state, 'ready');
  } finally { delete globalThis.confirm; }

  // Confirming validates the delivery; server replay does NOT ask.
  asked = [];
  let validatedDb;
  globalThis.confirm = (msg) => { asked.push(msg); return true; };
  try {
    validatedDb = run(db, 'stock.picking', del.id, 'Validate').db;
    assert.equal(asked.length, 1);
    assert.equal(read(validatedDb, 'stock.picking', del.id).state, 'done');
  } finally { delete globalThis.confirm; }

  const synced = applyDiff(db, diffDb(db, validatedDb), { isAdmin: false, author: 'Clerk' });
  assert.equal(read(synced, 'stock.picking', del.id).state, 'done');

  // Return and internal transfer of expired / past-removal lots also ask.
  const ret = returnPicking(validatedDb, read(validatedDb, 'stock.picking', del.id));
  asked = [];
  globalThis.confirm = (msg) => { asked.push(msg); return true; };
  try {
    const retDone = run(ret.db, 'stock.picking', ret.id, 'Validate').db;
    assert.equal(asked.length, 1, 'return must ask for expired lot');
    assert.match(asked[0], /OLD-LOT/);
    assert.equal(read(retDone, 'stock.picking', ret.id).state, 'done');

    const remPast = create(retDone, 'stock.lot', { name: 'PAST-REM', product_id: p.id, expiration_date: addDays(today(), 5), removal_date: addDays(today(), -1) });
    const shelf = create(remPast.db, 'stock.location', { name: 'Int Shelf', parent_id: w.lot_stock_id, usage: 'internal' });
    const recPast = create(shelf.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 2, lot_name: 'PAST-REM' }] });
    let intDb = run(recPast.db, 'stock.picking', recPast.id, 'Validate', undefined, { confirmExpired: true }).db;
    const intTr = create(intDb, 'stock.picking', { picking_type: 'internal', picking_type_id: w.int_type_id, location_id: w.lot_stock_id, location_dest_id: shelf.id, state: 'ready', move_ids: [{ product_id: p.id, qty: 1, lot_name: 'PAST-REM' }] });
    asked = [];
    intDb = run(intTr.db, 'stock.picking', intTr.id, 'Validate').db;
    assert.equal(asked.length, 1, 'internal transfer must ask for past-removal lot');
    assert.match(asked[0], /PAST-REM/);
    assert.equal(read(intDb, 'stock.picking', intTr.id).state, 'done');
  } finally { delete globalThis.confirm; }
});

test('B1: stock.lot ref, note, last_delivery_partner_id, smart button, and product change guard', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p1 = create(db, 'product', { name: 'Tracked A', type: 'goods', tracking: 'lot', cost: 5 });
  const p2 = create(p1.db, 'product', { name: 'Tracked B', type: 'goods', tracking: 'lot', cost: 5 });
  db = p2.db;

  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, partner_id: 2, state: 'ready', move_ids: [{ product_id: p1.id, qty: 5, lot_name: 'LOT-B1' }] });
  db = run(rec.db, 'stock.picking', rec.id, 'Validate', undefined, { date: '2026-12-01' }).db;
  const lot = search(db, 'stock.lot').find((l) => l.name === 'LOT-B1');
  db = write(db, 'stock.lot', lot.id, { ref: 'REF-1', note: 'Batch note' });
  assert.equal(read(db, 'stock.lot', lot.id).ref, 'REF-1');
  assert.equal(read(db, 'stock.lot', lot.id).note, 'Batch note');
  assert.equal(read(db, 'stock.lot', lot.id).last_delivery_partner_id, null);

  const d1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 1, state: 'ready', move_ids: [{ product_id: p1.id, qty: 2, lot_name: 'LOT-B1' }] });
  db = run(d1.db, 'stock.picking', d1.id, 'Validate', undefined, { date: '2026-12-02' }).db;
  const d2 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 3, state: 'ready', move_ids: [{ product_id: p1.id, qty: 3, lot_name: 'LOT-B1' }] });
  db = run(d2.db, 'stock.picking', d2.id, 'Validate', undefined, { date: '2026-12-05' }).db;

  assert.equal(read(db, 'stock.lot', lot.id).last_delivery_partner_id, 3);
  const transfersSmart = models['stock.lot'].form.smart.find((s) => s.label === 'Transfers');
  assert.ok(transfersSmart);
  assert.deepEqual(transfersSmart.ids(db, read(db, 'stock.lot', lot.id)).sort((a, b) => a - b), [rec.id, d1.id, d2.id].sort((a, b) => a - b));

  // Even when qty is 0, lot cannot change product once it has stock moves (ORM and sync).
  assert.throws(() => write(db, 'stock.lot', lot.id, { product_id: p2.id }), /product|identity/i);
  const forged = { ...db, records: { ...db.records, 'stock.lot': db.records['stock.lot'].map((l) => (l.id === lot.id ? { ...l, product_id: p2.id } : l)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: false }), /product|identity/i);
});

test('B2: Generate Serials/Lots on PO receipt, backorder updates PO received qty, collision check, and company isolation', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const serialProd = create(db, 'product', { name: 'Serial Phone', type: 'goods', tracking: 'serial', cost: 100 });
  const po = create(serialProd.db, 'purchase.order', {
    partner_id: 2,
    warehouse_id: w.id,
    order_line: [{ product_id: serialProd.id, qty: 10, price_unit: 100, tax: 0 }],
  });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order').db;
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  assert.ok(button('stock.picking', 'Generate Serials/Lots').when(receipt, db));

  // Generate 10 serials starting at SN-009 (width 3 -> SN-009 .. SN-018), keeping so_line & date.
  db = generateSerialsOrLots(db, receipt, { line_index: 0, first_lot: 'SN-009', serial_count: 10 });
  const updated = read(db, 'stock.picking', receipt.id);
  assert.equal(updated.move_ids.length, 10);
  assert.equal(updated.move_ids[0].lot_name, 'SN-009');
  assert.equal(updated.move_ids[1].lot_name, 'SN-010');
  assert.equal(updated.move_ids[9].lot_name, 'SN-018');
  assert.ok(updated.move_ids.every((m) => m.qty === 1 && m.so_line === 0));

  // Partly receive 6 of the 10 serials with a backorder.
  const partialMoves = updated.move_ids.map((m, i) => ({ ...m, quantity: i < 6 ? 1 : 0 }));
  db = write(db, 'stock.picking', receipt.id, { move_ids: partialMoves });
  globalThis.confirm = () => true;
  try { db = run(db, 'stock.picking', receipt.id, 'Validate').db; } finally { delete globalThis.confirm; }
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 6);
  const backorder = search(db, 'stock.picking').find((p) => p.backorder_id === receipt.id);
  assert.equal(backorder.move_ids.length, 4);

  // Colliding serial in same company is refused; same serial in second company is allowed.
  const rec2 = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: serialProd.id, qty: 2 }] });
  assert.throws(() => generateSerialsOrLots(rec2.db, read(rec2.db, 'stock.picking', rec2.id), { line_index: 0, first_lot: 'SN-009', serial_count: 2 }), /exists|reuse|collide/i);

  const c2 = createCompany(db, { name: 'Branch 2' });
  const w2 = ensureMainWarehouse(c2.db, c2.id);
  const w2Rec = search(w2, 'stock.warehouse').find((x) => x.company_id === c2.id);
  const recC2 = create(w2, 'stock.picking', { company_id: c2.id, picking_type_id: w2Rec.in_type_id, state: 'ready', move_ids: [{ product_id: serialProd.id, qty: 3 }] });
  const genC2 = generateSerialsOrLots(recC2.db, read(recC2.db, 'stock.picking', recC2.id), { line_index: 0, first_lot: 'SN-009', serial_count: 2 });
  const c2Moves = read(genC2, 'stock.picking', recC2.id).move_ids;
  // Fewer serials than demand (2 of 3): total demand stays 3, remainder line has qty 1 without lot.
  assert.deepEqual(c2Moves.map((m) => [m.lot_name, m.qty]), [['SN-009', 1], ['SN-010', 1], ['', 1]]);

  // No-digits prefix starts at 0, last digit group increments keeping trailing text, and 10 units 4/lot -> 4, 4, 2.
  const lotProd = create(genC2, 'product', { name: 'Lot Flour', type: 'goods', tracking: 'lot', cost: 2 });
  const recAbc = create(lotProd.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: serialProd.id, qty: 3 }] });
  const genAbc = generateSerialsOrLots(recAbc.db, read(recAbc.db, 'stock.picking', recAbc.id), { line_index: 0, first_lot: 'ABC', serial_count: 3 });
  assert.deepEqual(read(genAbc, 'stock.picking', recAbc.id).move_ids.map((m) => m.lot_name), ['ABC0', 'ABC1', 'ABC2']);

  const recMid = create(genAbc, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: serialProd.id, qty: 2 }] });
  const genMid = generateSerialsOrLots(recMid.db, read(recMid.db, 'stock.picking', recMid.id), { line_index: 0, first_lot: 'A1B099X', serial_count: 2 });
  assert.deepEqual(read(genMid, 'stock.picking', recMid.id).move_ids.map((m) => m.lot_name), ['A1B099X', 'A1B100X']);

  const lotRec = create(genMid, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: lotProd.id, qty: 10 }] });
  const genLots = generateSerialsOrLots(lotRec.db, read(lotRec.db, 'stock.picking', lotRec.id), { line_index: 0, first_lot: 'LOT1', lot_qty: 4, total_qty: 10 });
  assert.deepEqual(read(genLots, 'stock.picking', lotRec.id).move_ids.map((m) => [m.lot_name, m.qty, m.quantity]), [
    ['LOT1', 4, 4],
    ['LOT2', 4, 4],
    ['LOT3', 2, 2],
  ]);
});

test('C1: lotTraceability lists done transfers, MOs, and scraps oldest first and shows on lot form', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Traceable', type: 'goods', tracking: 'lot', cost: 10 });
  db = p.db;
  const r = create(db, 'stock.picking', { picking_type_id: w.in_type_id, partner_id: 2, state: 'ready', move_ids: [{ product_id: p.id, qty: 10, lot_name: 'TR-1' }] });
  db = run(r.db, 'stock.picking', r.id, 'Validate', undefined, { date: '2026-12-01' }).db;
  const d = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 1, state: 'ready', move_ids: [{ product_id: p.id, qty: 4, lot_name: 'TR-1' }] });
  db = run(d.db, 'stock.picking', d.id, 'Validate', undefined, { date: '2026-12-02' }).db;
  const sc = create(db, 'stock.scrap', { product_id: p.id, scrap_qty: 2, lot_name: 'TR-1', location_id: w.lot_stock_id });
  db = validateScrap(sc.db, read(sc.db, 'stock.scrap', sc.id), '2026-12-03');

  const lot = search(db, 'stock.lot').find((l) => l.name === 'TR-1');
  const rows = lotTraceability(db, lot.id);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => [row.date, row.quantity]), [
    ['2026-12-01', 10],
    ['2026-12-02', 4],
    ['2026-12-03', 2],
  ]);
  assert.equal(rows[0].document, read(db, 'stock.picking', r.id).name);
  assert.equal(rows[0].partner, read(db, 'res.partner', 2).name);
  assert.equal(rows[1].partner, read(db, 'res.partner', 1).name);
  assert.equal(rows[2].document, read(db, 'stock.scrap', sc.id).name);
  assert.ok(models['stock.lot'].form.tabs.some((tab) => tab.label === 'Traceability'));
  assert.equal(read(db, 'stock.lot', lot.id).traceability_lines.length, 3);
});

test('A5: stock past its removal date is on hand but not in a reordering rule forecast (measured on Odoo 20)', () => {
  const p = expiringProduct(seed());
  const lot = create(p.db, 'stock.lot', { product_id: p.id, name: 'OLD', expiration_date: addDays(today(), -5) });
  let db = create(lot.db, 'stock.quant', { product_id: p.id, location_id: wh(lot.db).lot_stock_id, lot_id: lot.id, quantity: 10, company_id: 1 }).db;
  db = write(db, 'product', p.id, { qty_available: 10 });
  const rule = create(db, 'stock.warehouse.orderpoint', { product_id: p.id, location_id: wh(db).lot_stock_id, warehouse_id: wh(db).id, product_min_qty: 1, product_max_qty: 5 });
  const op = read(rule.db, 'stock.warehouse.orderpoint', rule.id);
  const value = (name) => models['stock.warehouse.orderpoint'].fields[name].compute(op, rule.db);
  assert.deepEqual(['qty_on_hand', 'qty_forecast', 'qty_to_order_computed'].map(value), [10, 0, 5]);
  assert.equal(value('deadline_date') ?? null, null);
  assert.equal(freeQty(rule.db, p.id), 0);
});

test('A6: a lot saved before removal dates existed is judged by its expiration date, a cleared removal date is none', () => {
  const p = expiringProduct(seed());
  const lot = { product_id: p.id, expiration_date: addDays(today(), -1) };
  assert.equal(pastRemoval(p.db, lot), true);
  assert.equal(pastRemoval(p.db, { ...lot, removal_date: null }), false);
});

test('B3: a tiny quantity per lot is refused instead of generating endless lines', () => {
  const p = expiringProduct(seed());
  const r = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: p.id, qty: 10 }] });
  for (const lot_qty of [1e-7, 0.001]) {
    assert.throws(() => generateSerialsOrLots(r.db, read(r.db, 'stock.picking', r.id), { line_index: 0, first_lot: 'L1', lot_qty, total_qty: 10 }), /at most 1000 lots/);
  }
});
