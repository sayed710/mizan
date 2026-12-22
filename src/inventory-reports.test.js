import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search, setActiveCompany, updateSettings, write } from './orm.js';
import { models, apps, leavesOf } from './models/index.js';
import { appOpen } from './access.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse, ensureWarehouseLocations, createOrderTransfers } from './models/warehouse.js';
import { applyInventory } from './models/quant.js';
import { returnPicking } from './models/picking.js';
import { cancelPicking } from './models/picking-actions.js';
import { movesHistory, groupMovesHistory, stockByLocation, groupStockByLocation } from './models/inventory-moves.js';
import { productQuantities, forecastReport } from './models/stock-forecast-report.js';
import { inventoryOverview } from './models/inventory-overview.js';
import { setupDom, find, waitFor } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => btn(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);
const props = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

function cleanWarehouseDb() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  db = {
    ...db,
    records: {
      ...db.records,
      'stock.picking': [],
      'stock.quant': [],
      'stock.lot': [],
      'stock.scrap': [],
      'mrp.production': [],
      'stock.valuation.layer': [],
    },
  };
  return { db, w };
}

function makeProduct(db, vals = {}) {
  const res = create(db, 'product', { name: 'Test Widget', type: 'goods', qty_available: 0, cost: 10, list_price: 20, ...vals });
  return { db: res.db, id: res.id };
}

function receiveStock(db, w, productId, qty, { date = today(), lotName = '', expirationDate = null, destLocId = null } = {}) {
  const companyId = w.company_id ?? 1;
  let res;
  setActiveCompany(companyId);
  try {
    res = create(db, 'stock.picking', {
      picking_type_id: w.in_type_id,
      picking_type: 'incoming',
      state: 'ready',
      scheduled_date: date,
      location_dest_id: destLocId ?? w.lot_stock_id,
      move_ids: [{ product_id: productId, qty, lot_name: lotName, ...(expirationDate ? { expiration_date: expirationDate } : {}) }],
    });
  } finally {
    setActiveCompany(null);
  }
  return { db: run(res.db, 'stock.picking', res.id, 'Validate', [], { date }).db, id: res.id };
}

test('MEASURED product quantities and Forecasted report lines (2026-12-16)', () => {
  const ref = '2026-12-16';
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'Measured Widget' });
  db = prod.db;

  // Receipt 10 done
  db = receiveStock(db, w, prod.id, 10, { date: '2026-12-10' }).db;

  // Open deliveries: 4 due 12-14 (ready), 8 due 12-20 (waiting), 6 due 12-25 (waiting)
  const d1 = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'draft',
    scheduled_date: '2026-12-14', move_ids: [{ product_id: prod.id, qty: 4 }],
  });
  db = run(d1.db, 'stock.picking', d1.id, 'Mark as Todo').db;

  const d2 = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'draft',
    scheduled_date: '2026-12-20', move_ids: [{ product_id: prod.id, qty: 8 }],
  });
  db = run(d2.db, 'stock.picking', d2.id, 'Mark as Todo').db;

  // Delivery 6 due 12-25 created waiting (no stock left in Odoo after 4+6 partial reservation on d2)
  const d3 = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'waiting',
    scheduled_date: '2026-12-25', location_id: w.lot_stock_id, move_ids: [{ product_id: prod.id, qty: 6 }],
  });
  db = d3.db;

  // Open receipt 5 due 12-18
  const r2 = create(db, 'stock.picking', {
    picking_type_id: w.in_type_id, picking_type: 'incoming', state: 'ready',
    scheduled_date: '2026-12-18', move_ids: [{ product_id: prod.id, qty: 5 }],
  });
  db = r2.db;

  // Draft receipt 3 and draft delivery 2
  db = create(db, 'stock.picking', {
    picking_type_id: w.in_type_id, picking_type: 'incoming', state: 'draft',
    scheduled_date: '2026-12-19', move_ids: [{ product_id: prod.id, qty: 3 }],
  }).db;
  db = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'draft',
    scheduled_date: '2026-12-21', move_ids: [{ product_id: prod.id, qty: 2 }],
  }).db;

  const q = productQuantities(db, prod.id, { asOf: ref });
  assert.equal(q.onHand, 10);
  assert.equal(q.incoming, 5);
  assert.equal(q.outgoing, 18);
  assert.equal(q.forecasted, -3);
  assert.equal(q.draftIncoming, 3);
  assert.equal(q.draftOutgoing, 2);

  // Also test computed fields on product record
  const rec = read(db, 'product', prod.id);
  assert.equal(rec.incoming_qty, 5);
  assert.equal(rec.outgoing_qty, 18);
  assert.equal(rec.virtual_available, -3);

  assert.equal(rec.free_qty, 0);

  // Forecasted Report lines in exact MEASURED order: d1 holds 4, d2 holds 6 of 8, d3 nothing:
  const report = forecastReport(db, prod.id, { asOf: ref });
  assert.equal(report.header.onHand, 10);
  assert.equal(report.header.incoming, 5);
  assert.equal(report.header.outgoing, 18);
  assert.equal(report.header.forecasted, -3);
  assert.equal(report.header.draftIncoming, 3);
  assert.equal(report.header.draftOutgoing, 2);
  assert.deepEqual(
    report.lines.map((l) => [l.usedById, l.replenishment, l.qty, l.late]),
    [
      [d1.id, 'Reserved from stock', 4, false],
      [d2.id, 'Reserved from stock', 6, false],
      [d2.id, read(db, 'stock.picking', r2.id).name, 2, false],
      [d3.id, read(db, 'stock.picking', r2.id).name, 3, false],
      [d3.id, 'Not Available', 3, false],
    ],
  );
});

test('Forecasted Report: priority, linked MTO purchase/production, late flag, leftover free stock and unused receipts', () => {
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'Priority Item', route: 'mto_buy', vendor_id: 1 });
  db = prod.db;
  db = receiveStock(db, w, prod.id, 5, { date: '2026-12-01' }).db;

  const so = create(db, 'sale.order', {
    partner_id: 1,
    commitment_date: '2026-12-10',
    order_line: [{ product_id: prod.id, qty: 6, price_unit: 20 }],
  });
  db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  const po = search(db, 'purchase.order').find((p) => p.sale_id === so.id);
  db = write(db, 'purchase.order', po.id, { date_planned: '2026-12-15' });
  db = run(db, 'purchase.order', po.id, 'Confirm Order').db;
  const linkedReceipt = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  db = write(db, 'stock.picking', linkedReceipt.id, { scheduled_date: '2026-12-15' });

  // An earlier unlinked receipt due 2026-12-12, and a normal delivery due 2026-12-05 with priority 1
  const urgentDel = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'waiting',
    priority: 1, scheduled_date: '2026-12-20', location_id: w.lot_stock_id,
    move_ids: [{ product_id: prod.id, qty: 4 }],
  });
  db = urgentDel.db;
  const extraReceipt = create(db, 'stock.picking', {
    picking_type_id: w.in_type_id, picking_type: 'incoming', state: 'ready',
    scheduled_date: '2026-12-12', move_ids: [{ product_id: prod.id, qty: 5 }],
  });
  db = extraReceipt.db;

  const saleDel = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  const extraName = read(db, 'stock.picking', extraReceipt.id).name;
  const report = forecastReport(db, prod.id, { asOf: '2026-12-16' });
  // urgentDel has higher priority (1 > 0) so it runs first and takes 4 from Stock To Reserve
  // saleDel (qty 6) takes remaining 1 from Stock To Reserve, then 5 from its linkedReceipt (late: 12-15 > 12-10)
  // leftover extraReceipt (5) and unused 1 of linkedReceipt appear as unused receipt lines (sorted by date)
  assert.deepEqual(
    report.lines.map((l) => [l.usedById, l.replenishment, l.qty, l.late]),
    [
      [urgentDel.id, 'Stock To Reserve', 4, false],
      [saleDel.id, 'Stock To Reserve', 1, false],
      [saleDel.id, linkedReceipt.name, 5, true],
      [null, extraName, 5, false],
      [null, linkedReceipt.name, 1, false],
    ],
  );
});

test('Open manufacturing orders count in incoming (finished) and outgoing (components) and Forecasted report', () => {
  let { db, w } = cleanWarehouseDb();
  const comp = makeProduct(db, { name: 'Component A' });
  db = comp.db;
  const fin = makeProduct(db, { name: 'Finished B' });
  db = fin.db;
  db = receiveStock(db, w, comp.id, 10).db;
  const bom = create(db, 'mrp.bom', { name: 'BOM B', product_id: fin.id, product_qty: 1, components: [{ product_id: comp.id, qty: 3 }] });
  db = bom.db;
  const mo = create(db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 2, date_start: '2026-12-18', date_deadline: '2026-12-20' });
  db = run(mo.db, 'mrp.production', mo.id, 'Confirm').db;
  // Draft MO must NOT count in incoming/outgoing
  db = create(db, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 5, state: 'draft' }).db;

  const finQ = productQuantities(db, fin.id);
  assert.equal(finQ.incoming, 2);
  assert.equal(finQ.outgoing, 0);
  assert.equal(finQ.forecasted, 2);
  assert.equal(finQ.draftIncoming, 5);

  const compQ = productQuantities(db, comp.id);
  assert.equal(compQ.onHand, 10);
  assert.equal(compQ.outgoing, 6);
  assert.equal(compQ.free, 4);
  assert.equal(compQ.forecasted, 4);
  assert.equal(compQ.draftOutgoing, 15);
});

test('Partial delivery with backorder, return, cancelled transfer', () => {
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'Partial Widget' });
  db = prod.db;
  db = receiveStock(db, w, prod.id, 10, { date: '2026-12-01' }).db;

  const del = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'draft',
    scheduled_date: '2026-12-10',
    move_ids: [{ product_id: prod.id, qty: 10, quantity: 4 }],
  });
  db = run(del.db, 'stock.picking', del.id, 'Mark as Todo').db;
  globalThis.confirm = () => true;
  try { db = run(db, 'stock.picking', del.id, 'Validate', [], { date: '2026-12-11', backorder: true }).db; } finally { delete globalThis.confirm; }

  const bo = search(db, 'stock.picking').find((p) => p.backorder_id === del.id);
  assert.ok(bo);
  const q1 = productQuantities(db, prod.id);
  assert.deepEqual([q1.onHand, q1.outgoing, q1.free, q1.forecasted], [6, 6, 0, 0]);

  // Done moves (newest first) shows 4 (12-11) then 10 (12-01); To Do moves shows 6
  assert.deepEqual(movesHistory(db, { statuses: ['done'] }).filter((m) => m.productId === prod.id).map((m) => m.qty), [4, 10]);
  assert.deepEqual(movesHistory(db, { statuses: ['todo'] }).filter((m) => m.productId === prod.id).map((m) => m.qty), [6]);
  // A transfer without a partner location still names the side the goods come from or go to.
  const bare = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => ({ ...p, ...(p.picking_type === 'incoming' ? { location_id: null } : { location_dest_id: null }) })) } };
  assert.deepEqual(movesHistory(bare, { statuses: ['done'] }).filter((m) => m.productId === prod.id).map((m) => [m.fromLocationName === 'Vendors', m.toLocationName === 'Customers']), [[false, true], [true, false]]);

  // Return 2 from the done delivery
  const ret = returnPicking(db, read(db, 'stock.picking', del.id));
  db = write(ret.db, 'stock.picking', ret.id, { move_ids: [{ ...read(ret.db, 'stock.picking', ret.id).move_ids[0], qty: 2, quantity: 2 }] });
  const q2 = productQuantities(db, prod.id);
  assert.equal(q2.incoming, 2);
  assert.equal(q2.forecasted, 2);

  // Cancel the backorder -> outgoing becomes 0, free becomes 6, cancelled left out of To Do & Done
  db = cancelPicking(db, read(db, 'stock.picking', bo.id));
  const q3 = productQuantities(db, prod.id);
  assert.equal(q3.outgoing, 0);
  assert.equal(q3.free, 6);
  assert.equal(movesHistory(db, { statuses: ['todo'] }).some((m) => m.pickingId === bo.id), false);
  assert.equal(movesHistory(db, { statuses: ['done'] }).some((m) => m.pickingId === bo.id), false);
});

test('Lot split, two shelves, Stock by Location, and Moves History filters/grouping', () => {
  let { db, w } = cleanWarehouseDb();
  const shelf1 = create(db, 'stock.location', { name: 'Shelf 1', parent_id: w.lot_stock_id, usage: 'internal' });
  const shelf2 = create(shelf1.db, 'stock.location', { name: 'Shelf 2', parent_id: w.lot_stock_id, usage: 'internal' });
  db = shelf2.db;

  const prod = makeProduct(db, { name: 'Tracked Shelf Item', tracking: 'lot' });
  db = prod.db;
  db = receiveStock(db, w, prod.id, 3, { date: '2026-12-01', lotName: 'LOT-A', destLocId: shelf1.id }).db;
  db = receiveStock(db, w, prod.id, 4, { date: '2026-12-02', lotName: 'LOT-B', destLocId: shelf2.id }).db;

  // Delivery of 5 from WH/Stock splits across Shelf 1 / LOT-A (3) and Shelf 2 / LOT-B (2)
  const del = create(db, 'stock.picking', {
    picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'draft',
    location_id: w.lot_stock_id, scheduled_date: '2026-12-10',
    move_ids: [{ product_id: prod.id, qty: 5 }],
  });
  db = run(del.db, 'stock.picking', del.id, 'Mark as Todo').db;

  const sbl = stockByLocation(db);
  assert.deepEqual(
    sbl.map((r) => [r.locationId, r.lotName, r.quantity, r.reserved, r.available]),
    [
      [shelf1.id, 'LOT-A', 3, 3, 0],
      [shelf2.id, 'LOT-B', 4, 2, 2],
    ],
  );

  // To Do moves has 2 lines for del
  const openMoves = movesHistory(db, { statuses: ['todo'] }).filter((m) => m.pickingId === del.id);
  assert.deepEqual(openMoves.map((m) => [m.fromLocationId, m.lotName, m.qty]), [[shelf1.id, 'LOT-A', 3], [shelf2.id, 'LOT-B', 2]]);

  // Validate delivery -> 2 done rows; History filtered by product & shelf1 shows only shelf1 moves
  db = run(db, 'stock.picking', del.id, 'Validate', [], { date: '2026-12-12' }).db;
  const shelf1History = movesHistory(db, { statuses: ['done'], productId: prod.id, locationId: shelf1.id });
  assert.equal(shelf1History.length, 2); // receipt into shelf1 + delivery from shelf1
  assert.ok(shelf1History.every((m) => m.fromLocationId === shelf1.id || m.toLocationId === shelf1.id));

  // Group by location on Stock by Location and Group by product on Moves History
  const grouped = groupStockByLocation(stockByLocation(db), 'location');
  assert.equal(grouped.groups.length, 1);
  assert.equal(grouped.groups[0].quantity, 2);

  const groupedMoves = groupMovesHistory(movesHistory(db, { statuses: ['done'], search: 'Tracked Shelf Item' }), 'product');
  assert.equal(groupedMoves.groups.length, 1);
  assert.equal(groupedMoves.totalQty, 12); // receipts 3 + 4 and delivery 3 + 2
});

const deliverFrom = (db, w, location_id, productId, line, date) => {
  const r = create(db, 'stock.picking', { picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'waiting', location_id, scheduled_date: date, move_ids: [{ product_id: productId, ...line }] });
  return r.db;
};
const forecastLines = (db, id) => forecastReport(db, id).lines.map((l) => [l.kind, l.qty]);

test('MEASURED Forecasted report gives a demand only stock of its place and warehouse (2026-12-16)', () => {
  let { db, w } = cleanWarehouseDb();
  const shelfA = create(db, 'stock.location', { name: 'A', parent_id: w.lot_stock_id, usage: 'internal' });
  const shelfB = create(shelfA.db, 'stock.location', { name: 'B', parent_id: w.lot_stock_id, usage: 'internal' });
  const second = create(shelfB.db, 'stock.warehouse', { name: 'Second', code: 'W2' });
  const placed = ensureWarehouseLocations(second.db, second.id);
  const w2 = read(placed, 'stock.warehouse', second.id);
  assert.ok(w2.lot_stock_id && w2.lot_stock_id !== w.lot_stock_id);
  const prod = makeProduct(placed, { name: 'Placed Goods' });
  db = receiveStock(prod.db, w, prod.id, 5, { destLocId: shelfA.id }).db;
  db = receiveStock(db, w, prod.id, 6, { destLocId: w2.lot_stock_id }).db;
  // 3 from the main stock, which includes its shelves; 4 from a shelf that has none.
  db = deliverFrom(db, w, w.lot_stock_id, prod.id, { qty: 3 }, '2026-12-18');
  db = deliverFrom(db, w, shelfB.id, prod.id, { qty: 4 }, '2026-12-19');
  assert.deepEqual(forecastLines(db, prod.id), [['stock', 3], ['not_available', 4], ['free_stock', 8]]);
  // A receipt in the other warehouse does not cover it either; one in its own does.
  const receipt = (to) => create(db, 'stock.picking', { picking_type: 'incoming', picking_type_id: w.in_type_id, state: 'ready', scheduled_date: '2026-12-18', location_dest_id: to, move_ids: [{ product_id: prod.id, qty: 4 }] }).db;
  assert.deepEqual(forecastLines(receipt(w2.lot_stock_id), prod.id), [['stock', 3], ['not_available', 4], ['free_stock', 8], ['unused_supply', 4]]);
  assert.deepEqual(forecastLines(receipt(w.lot_stock_id), prod.id), [['stock', 3], ['supply', 4], ['free_stock', 8]]);
  // A transfer from the second warehouse takes its stock there and arrives here.
  const moved = create(db, 'stock.picking', { picking_type: 'internal', state: 'waiting', location_id: w2.lot_stock_id, location_dest_id: w.lot_stock_id, scheduled_date: '2026-12-17', move_ids: [{ product_id: prod.id, qty: 4 }] }).db;
  assert.deepEqual(forecastLines(moved, prod.id), [['stock', 4], ['stock', 3], ['supply', 4], ['free_stock', 4]]);
});

test('Forecasted report: a named lot is the only one that counts, also past its removal date', () => {
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'Lot Goods', tracking: 'lot', use_expiration_date: true });
  db = receiveStock(prod.db, w, prod.id, 5, { lotName: 'OLD', expirationDate: '2020-01-01' }).db;
  db = receiveStock(db, w, prod.id, 2, { lotName: 'NEW' }).db;
  const old = search(db, 'stock.lot').find((l) => l.name === 'OLD');
  db = write(db, 'stock.lot', old.id, { removal_date: '2020-01-01' });
  const named = deliverFrom(db, w, w.lot_stock_id, prod.id, { qty: 3, lot_name: 'OLD' }, '2026-12-18');
  const id = search(named, 'stock.picking').find((p) => p.picking_type === 'outgoing').id;
  const held = write(named, 'stock.picking', id, { state: 'ready' });
  assert.deepEqual(forecastLines(held, prod.id), [['reserved', 3], ['free_stock', 2]]);
  assert.deepEqual(forecastLines(deliverFrom(db, w, w.lot_stock_id, prod.id, { qty: 3 }, '2026-12-18'), prod.id), [['stock', 2], ['not_available', 1]]);
  assert.deepEqual(forecastLines(deliverFrom(db, w, w.lot_stock_id, prod.id, { qty: 3, lot_name: 'NONE' }, '2026-12-18'), prod.id), [['not_available', 3], ['free_stock', 2]]);
  const lotNew = search(db, 'stock.lot').find((l) => l.name === 'NEW');
  assert.deepEqual(movesHistory(db, { productId: prod.id, lotId: lotNew.id }).map((m) => [m.lotName, m.qty]), [['NEW', 2]]);
});

test('Scrap, applied count, expired lot, service product, and product with no stock', () => {
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'Perishable', tracking: 'lot', use_expiration_date: true, expiration_time: 10, removal_time: 5 });
  db = prod.db;
  const svc = makeProduct(db, { name: 'Service Fee', type: 'service' });
  db = svc.db;
  const emptyProd = makeProduct(db, { name: 'Empty Goods' });
  db = emptyProd.db;

  // Receive expired lot (removal_date in past) and fresh lot
  db = receiveStock(db, w, prod.id, 4, { date: addDays(today(), -20), lotName: 'EXP-LOT', expirationDate: addDays(today(), -2) }).db;
  db = receiveStock(db, w, prod.id, 6, { date: today(), lotName: 'FRESH-LOT', expirationDate: addDays(today(), 20) }).db;

  // Scrap 1 from FRESH-LOT
  const scrap = create(db, 'stock.scrap', { product_id: prod.id, scrap_qty: 1, location_id: w.lot_stock_id, lot_name: 'FRESH-LOT' });
  db = run(scrap.db, 'stock.scrap', scrap.id, 'Validate', [], { date: today() }).db;

  // Applied count on an untracked product
  const counted = makeProduct(db, { name: 'Counted Goods' });
  db = counted.db;
  const qRes = create(db, 'stock.quant', { product_id: counted.id, location_id: w.lot_stock_id, quantity: 0 });
  db = applyInventory(write(qRes.db, 'stock.quant', qRes.id, { inventory_quantity: 7 }), [qRes.id], { date: today(), name: 'Year Count' });

  // Moves history filters: Scrapped vs Inventory Adjustments vs Internal/Incoming/Outgoing
  const scrapped = movesHistory(db, { statuses: ['done'], kinds: ['scrap'] });
  assert.equal(scrapped.length, 1);
  assert.equal(scrapped[0].qty, 1);

  const adjustments = movesHistory(db, { statuses: ['done'], kinds: ['inventory'] });
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].qty, 7);

  // Neither scrap nor applied count shows up under Incoming/Outgoing/Internal
  assert.equal(movesHistory(db, { statuses: ['done'], kinds: ['internal'] }).some((m) => m.pickingId === scrapped[0].pickingId), false);
  assert.equal(movesHistory(db, { statuses: ['done'], kinds: ['incoming', 'outgoing'] }).some((m) => m.pickingId === adjustments[0].pickingId), false);

  // Stock by Location: Expired Lots filter and Negative Stock filter
  const expiredRows = stockByLocation(db, { expiredOnly: true });
  assert.deepEqual(expiredRows.map((r) => [r.lotName, r.quantity]), [['EXP-LOT', 4]]);

  // Expired lot is not free (free_qty = 5, not 9)
  const pq = productQuantities(db, prod.id);
  assert.equal(pq.onHand, 9);
  assert.equal(pq.free, 5);

  // Service product left out
  assert.deepEqual(productQuantities(db, svc.id), { onHand: 0, incoming: 0, outgoing: 0, forecasted: 0, free: 0, draftIncoming: 0, draftOutgoing: 0 });
  assert.equal(stockByLocation(db).some((r) => r.productId === svc.id), false);

  // Product with no stock
  assert.deepEqual(productQuantities(db, emptyProd.id), { onHand: 0, incoming: 0, outgoing: 0, forecasted: 0, free: 0, draftIncoming: 0, draftOutgoing: 0 });
  assert.equal(forecastReport(db, emptyProd.id).lines.length, 0);
});

test('Two- and three-step receipt and delivery counted once', () => {
  let { db, w } = cleanWarehouseDb();
  db = write(db, 'stock.warehouse', w.id, { reception_steps: 'two_steps', delivery_steps: 'pick_ship' });
  const prod = makeProduct(db, { name: 'Multi-Step Goods' });
  db = prod.db;

  db = createOrderTransfers(db, { type: 'incoming', warehouse_id: w.id, origin: 'PO-2STEP', lines: [{ product_id: prod.id, qty: 10 }] });
  assert.equal(productQuantities(db, prod.id).incoming, 10);
  assert.equal(forecastReport(db, prod.id).lines.length, 1);

  // Validate step 1 (Vendors -> Input): now 10 on hand in Input, 0 incoming
  const step1 = search(db, 'stock.picking').find((p) => p.origin === 'PO-2STEP' && p.picking_type === 'incoming');
  db = run(db, 'stock.picking', step1.id, 'Validate').db;
  assert.deepEqual([productQuantities(db, prod.id).onHand, productQuantities(db, prod.id).incoming], [10, 0]);
  const step2 = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === step1.id);
  db = run(db, 'stock.picking', step2.id, 'Validate').db;

  // 3-step receipt and 3-step delivery
  db = write(db, 'stock.warehouse', w.id, { reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  db = createOrderTransfers(db, { type: 'incoming', warehouse_id: w.id, origin: 'PO-3STEP', lines: [{ product_id: prod.id, qty: 5 }] });
  db = createOrderTransfers(db, { type: 'outgoing', warehouse_id: w.id, origin: 'SO-3STEP', lines: [{ product_id: prod.id, qty: 4 }] });
  const q = productQuantities(db, prod.id);
  assert.equal(q.onHand, 10);
  assert.equal(q.incoming, 5);
  assert.equal(q.outgoing, 4);
  assert.equal(q.forecasted, 11);
  // The pick is the delivery's demand until it pushes its pack and ship steps (its goods are needed by the customer):
  // having found only part of it, it reserves that part.
  const short = createOrderTransfers(db, { type: 'outgoing', warehouse_id: w.id, origin: 'SO-SHORT', lines: [{ product_id: prod.id, qty: 9 }] });
  const [pick, ...later] = search(short, 'stock.picking').filter((p) => p.origin === 'SO-SHORT');
  assert.deepEqual(later, []);
  assert.deepEqual(forecastReport(short, prod.id).lines.filter((l) => l.usedById === pick.id).map((l) => [l.kind, l.qty]), [['reserved', 6], ['supply', 3]]);
  // Pick step is ready -> reserved from stock on the 3-step delivery demand
  const f = forecastReport(db, prod.id);
  assert.equal(f.lines.find((l) => l.usedBy)?.replenishment, 'Reserved from stock');
});

test('Two companies: every report shows active company only', () => {
  let { db, w } = cleanWarehouseDb();
  const co2 = createCompany(db, { name: 'Company Two' });
  db = co2.db;
  setActiveCompany(co2.id);
  try { db = ensureMainWarehouse(db, co2.id); } finally { setActiveCompany(null); }
  const w2 = wh(db, co2.id);
  const prod = makeProduct(db, { name: 'Shared Goods' });
  db = prod.db;
  db = receiveStock(db, w, prod.id, 10, { date: today() }).db;
  db = receiveStock(db, w2, prod.id, 25, { date: today() }).db;

  assert.equal(productQuantities(db, prod.id, { companyId: 1 }).onHand, 10);
  assert.equal(productQuantities(db, prod.id, { companyId: co2.id }).onHand, 25);
  assert.deepEqual(stockByLocation(db, { companyId: 1 }).map((r) => r.quantity), [10]);
  assert.deepEqual(stockByLocation(db, { companyId: co2.id }).map((r) => r.quantity), [25]);
  assert.deepEqual(movesHistory(db, { companyId: 1 }).map((m) => m.qty), [10]);
  assert.deepEqual(movesHistory(db, { companyId: co2.id }).map((m) => m.qty), [25]);
  assert.ok(inventoryOverview(db, { companyId: 1 }).every((c) => c.type.company_id === 1));
  assert.ok(inventoryOverview(db, { companyId: co2.id }).every((c) => c.type.company_id === co2.id));
});

test('Overview counts against hand-counted set and effectivePickingType', () => {
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'Overview Goods' });
  db = prod.db;
  const ref = '2026-12-16';

  const add = (vals) => {
    const res = create(db, 'stock.picking', { picking_type: 'outgoing', move_ids: [{ product_id: prod.id, qty: 1 }], ...vals });
    db = res.db;
    return res.id;
  };
  const r1 = add({ state: 'ready', scheduled_date: '2026-12-18' }); // ready
  add({ state: 'ready', scheduled_date: '2026-12-14' }); // ready + late
  add({ state: 'waiting', scheduled_date: '2026-12-15' }); // waiting + late
  add({ state: 'waiting', backorder_id: r1, scheduled_date: '2026-12-20' }); // waiting + backorder
  add({ state: 'draft', scheduled_date: '2026-12-10', backorder_id: r1 }); // draft: counts in NONE
  const c1 = add({ state: 'ready', scheduled_date: '2026-12-10' });
  db = cancelPicking(db, read(db, 'stock.picking', c1)); // cancel: counts in NONE
  // Untyped open incoming transfer: counted once under effectivePickingType (Receipts)
  const untyped = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', scheduled_date: '2026-12-15', move_ids: [{ product_id: prod.id, qty: 2 }] });
  db = { ...untyped.db, records: { ...untyped.db.records, 'stock.picking': untyped.db.records['stock.picking'].map((p) => (p.id === untyped.id ? { ...p, picking_type_id: null } : p)) } };

  const cards = inventoryOverview(db, { asOf: ref });
  const outCard = cards.find((c) => c.type.id === w.out_type_id);
  const inCard = cards.find((c) => c.type.id === w.in_type_id);
  assert.deepEqual([outCard.ready, outCard.waiting, outCard.late, outCard.backorders], [2, 2, 2, 1]);
  assert.deepEqual([inCard.ready, inCard.waiting, inCard.late, inCard.backorders], [1, 0, 1, 0]);
  assert.equal(outCard.warehouseName, w.name);
});

test('Access control: inventory-only user can access reports; non-inventory user cannot', () => {
  const db = seed();
  assert.equal(appOpen(db, { apps: ['inventory'] }, 'inventory'), true);
  assert.equal(appOpen(db, { apps: ['sales'] }, 'inventory'), false);
  const invApp = apps.find((a) => a.id === 'inventory');
  assert.equal(leavesOf(invApp)[0].key, 'overview');
  assert.ok(leavesOf(invApp).some((l) => l.key === 'moves-history' && l.type === 'report'));
  assert.ok(leavesOf(invApp).some((l) => l.key === 'stock-by-location' && l.type === 'report'));
  assert.ok(leavesOf(invApp).some((l) => l.key === 'forecast' && l.type === 'report'));
});

test('Performance check: 500 products and 1000 transfers', () => {
  let { db, w } = cleanWarehouseDb();
  const prods = [];
  for (let i = 0; i < 500; i += 1) {
    const r = create(db, 'product', { name: `Perf ${i}`, type: 'goods', qty_available: 0 });
    db = r.db;
    prods.push(r.id);
  }
  const quants = prods.map((pid, i) => ({ id: i + 1, product_id: pid, location_id: w.lot_stock_id, company_id: 1, quantity: 20, stock_revision: 0 }));
  const pickings = [];
  for (let i = 0; i < 1000; i += 1) {
    const pid = prods[i % 500];
    const incoming = i % 2 === 0;
    pickings.push({
      id: i + 1,
      name: `WH/PERF/${i + 1}`,
      picking_type: incoming ? 'incoming' : 'outgoing',
      picking_type_id: incoming ? w.in_type_id : w.out_type_id,
      state: i % 5 === 0 ? 'done' : 'ready',
      scheduled_date: '2026-12-20',
      date_done: i % 5 === 0 ? '2026-12-10' : undefined,
      location_id: incoming ? undefined : w.lot_stock_id,
      location_dest_id: incoming ? w.lot_stock_id : undefined,
      company_id: 1,
      move_ids: [{ product_id: pid, qty: 2 }],
    });
  }
  db = { ...db, records: { ...db.records, 'stock.quant': quants, 'stock.picking': pickings } };

  const t0 = performance.now();
  const allProducts = search(db, 'product');
  const sumVirt = allProducts.reduce((s, p) => s + (p.virtual_available || 0), 0);
  const moves = movesHistory(db);
  const sbl = stockByLocation(db);
  const ov = inventoryOverview(db);
  const elapsed = performance.now() - t0;

  assert.ok(Number.isFinite(sumVirt));
  assert.ok(moves.length > 0);
  assert.equal(sbl.length, 500);
  assert.ok(ov.length > 0);
  assert.ok(elapsed < 2000, `Expected < 2000ms, got ${elapsed.toFixed(1)}ms`);
});

test('UI renders Overview, Moves History, Stock by Location, and Forecasted Report', async () => {
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_, tag) => makeEl(tag);
  const container = makeEl('div');
  container.ownerDocument = globalThis.document;
  globalThis.document.body = makeEl('body');
  globalThis.scrollTo = () => {};
  globalThis.location = { hash: '#/inventory', replace(h) { this.hash = h; } };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  await initStore();
  let { db, w } = cleanWarehouseDb();
  const prod = makeProduct(db, { name: 'UI Report Widget' });
  db = prod.db;
  db = receiveStock(db, w, prod.id, 10, { date: '2026-12-10' }).db;
  db = create(db, 'stock.picking', { picking_type_id: w.out_type_id, picking_type: 'outgoing', state: 'ready', scheduled_date: '2026-12-20', move_ids: [{ product_id: prod.id, qty: 4 }] }).db;
  await commit(updateSettings(db, { current_company_id: 1, allowed_company_ids: [1] }));

  location.hash = '#/inventory';
  const { App } = await import('./App.jsx');
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(App)));
    assert.ok(await waitFor(React, () => container.textContent.includes('To Process')));
    assert.ok(container.textContent.includes('Delivery Orders'));

    await React.act(async () => { location.hash = '#/inventory/moves-history'; window.dispatchEvent(new Event('hashchange')); });
    assert.ok(await waitFor(React, () => container.textContent.includes('UI Report Widget')));
    assert.ok(container.textContent.includes('Moves History'));
    assert.equal(Boolean(find(container, (n) => n.tagName === 'TH' && n.textContent === 'Contact')), false);
    const contactChip = find(container, (n) => n.tagName === 'BUTTON' && n.textContent === 'Contact');
    await React.act(async () => props(contactChip).onClick());
    assert.ok(find(container, (n) => n.tagName === 'TH' && n.textContent === 'Contact'));

    await React.act(async () => { location.hash = '#/inventory/stock-by-location'; window.dispatchEvent(new Event('hashchange')); });
    assert.ok(await waitFor(React, () => container.textContent.includes('UI Report Widget')));
    assert.ok(container.textContent.includes('Locations'));
    const negChip = find(container, (n) => n.tagName === 'BUTTON' && n.textContent === 'Negative Stock');
    await React.act(async () => props(negChip).onClick());
    assert.ok(container.textContent.includes('No records found.'));

    await React.act(async () => { location.hash = `#/inventory/forecast?product_id=${prod.id}`; window.dispatchEvent(new Event('hashchange')); });
    assert.ok(await waitFor(React, () => container.textContent.includes('Reserved from stock')));
    assert.ok(container.textContent.includes('UI Report Widget'));

    // Smart button on product form & orderpoint Forecast Report button both target inventory/forecast
    const smartBtn = models.product.form.smart.find((b) => b.label === 'Forecasted');
    assert.equal(smartBtn.target({ id: prod.id }), `inventory/forecast?product_id=${prod.id}`);
    const opBtn = models['stock.warehouse.orderpoint'].form.buttons.find((b) => b.label === 'Forecast Report');
    assert.equal(opBtn.run(getDb(), { product_id: prod.id }).go, `#/inventory/forecast?product_id=${prod.id}`);

    // Group by on Moves History works & URL product_id param filters cleanly
    await React.act(async () => { location.hash = `#/inventory/moves-history?product_id=${prod.id}`; window.dispatchEvent(new Event('hashchange')); });
    assert.ok(await waitFor(React, () => container.textContent.includes('UI Report Widget')));
    const groupSel = find(container, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Group By');
    assert.ok(groupSel);
  } finally {
    await React.act(async () => root.unmount());
  }
});
