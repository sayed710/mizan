import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { create, messagesOf, read, search, setAuthor, write } from './orm.js';
import { setActor } from './models/actor.js';
import { models, writableModelsForApps } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { appOpen } from './access.js';
import { accountBalance } from './models/ledger.js';
import { stockAccount, valuationReport } from './models/valuation.js';
import { transitLocationId } from './models/stock-location.js';
import { addDays, today } from './models/common.js';
import { applyInventory } from './models/quant.js';
import { applyLandedCost } from './models/routes.js';
import { validateScrap } from './models/scrap.js';
import { returnPicking } from './models/picking.js';
import { validateWarehousePicking } from './models/warehouse.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';

const run = (db, model, id, label, ...args) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...args).db;

const button = (label) => {
  const b = models['stock.picking'].form.buttons.find((x) => x.label === label);
  assert.ok(b, `stock.picking has "${label}" button`);
  return b;
};

function setupBasicPicking(type = 'incoming', { tracking = 'none', qty = 10, lotName = '' } = {}) {
  let db = seed();
  const prod = create(db, 'product', {
    name: tracking === 'serial' ? 'Serial Item' : 'Test Item',
    type: 'goods',
    tracking,
    cost: 10,
    list_price: 20,
    valuation: 'real_time',
    cost_method: 'average',
  });
  db = prod.db;
  const move = {
    product_id: prod.id,
    qty,
    ...(lotName ? { lot_name: lotName } : {}),
  };
  const pick = create(db, 'stock.picking', {
    picking_type: type,
    state: 'draft',
    move_ids: [move],
  });
  db = pick.db;
  if (type === 'outgoing' || type === 'internal') {
    const inPick = create(db, 'stock.picking', {
      picking_type: 'incoming',
      state: 'draft',
      move_ids: [{ product_id: prod.id, qty: Math.max(qty, 1), ...(lotName ? { lot_name: lotName } : {}) }],
    });
    db = run(inPick.db, 'stock.picking', inPick.id, 'Mark as Todo');
    db = run(db, 'stock.picking', inPick.id, 'Validate');
  }
  db = run(db, 'stock.picking', pick.id, 'Mark as Todo');
  db = run(db, 'stock.picking', pick.id, 'Validate');
  return { db, pickingId: pick.id, productId: prod.id };
}

test('Part 1: Correct Quantities button visibility, wizard rows, and input validation', () => {
  const { db, pickingId, productId } = setupBasicPicking('incoming', { qty: 10 });
  const btn = button('Correct Quantities');
  const donePick = read(db, 'stock.picking', pickingId);

  // Only for inventory users
  assert.equal(btn.app, 'inventory');
  assert.equal(appOpen(db, { apps: ['inventory'] }, btn.app), true);
  assert.equal(appOpen(db, { apps: ['sales'] }, btn.app), false);

  // Shown on done incoming, outgoing, internal; hidden on open/cancel/dropship
  assert.ok(btn.when(donePick, db));
  assert.ok(btn.when({ ...donePick, picking_type: 'outgoing' }, db));
  assert.ok(btn.when({ ...donePick, picking_type: 'internal' }, db));
  assert.equal(btn.when({ ...donePick, state: 'ready' }, db), false);
  assert.equal(btn.when({ ...donePick, state: 'draft' }, db), false);
  assert.equal(btn.when({ ...donePick, state: 'cancel' }, db), false);
  assert.equal(btn.when({ ...donePick, picking_type: 'dropship' }, db), false);

  // Wizard opens with one row per done line: product, lot, done quantity, New Quantity
  const spec = btn.wizard(db, donePick);
  assert.equal(spec.title, 'Correct Quantities');
  const linesField = spec.fields.find((f) => f.name === 'lines');
  assert.ok(linesField && linesField.type === 'one2many');
  assert.deepEqual(Object.keys(linesField.fields), ['product_id', 'lot_name', 'done_qty', 'new_qty']);
  assert.equal(linesField.fields.new_qty.label, 'New Quantity');
  assert.equal(linesField.default.length, 1);
  assert.equal(linesField.default[0].product_id, productId);
  assert.equal(linesField.default[0].done_qty, 10);
  assert.equal(linesField.default[0].new_qty, 10);

  // Nothing changed -> refused with exact message
  assert.throws(() => correctDoneQuantities(db, donePick, [10]), /Change at least one quantity/);
  assert.throws(() => btn.run(db, donePick, { lines: linesField.default }), /Change at least one quantity/);

  // Negative or not a number -> refused
  assert.throws(() => correctDoneQuantities(db, donePick, [-1]), /negative/i);
  assert.throws(() => correctDoneQuantities(db, donePick, ['abc']), /number/i);
  assert.throws(() => correctDoneQuantities(db, donePick, [NaN]), /number/i);
  assert.throws(() => correctDoneQuantities(db, donePick, [null]), /number/i);

  // Serial number takes 0 or 1 only
  const serial = setupBasicPicking('incoming', { tracking: 'serial', qty: 1, lotName: 'SN-001' });
  const serialPick = read(serial.db, 'stock.picking', serial.pickingId);
  assert.throws(() => correctDoneQuantities(serial.db, serialPick, [2]), /0 or 1/);
  assert.throws(() => correctDoneQuantities(serial.db, serialPick, [0.5]), /0 or 1/);
});

function assertReportMatchesAccount(db, productId, companyId = 1) {
  const p = read(db, 'product', productId);
  const reportTotal = Object.values(valuationReport(db, { companyId })).reduce((s, r) => s + r.value, 0);
  const valAccId = stockAccount(db, p, 'valuation', companyId);
  const accBal = accountBalance(db, read(db, 'account.account', valAccId));
  assert.ok(Math.abs(reportTotal - accBal) <= 0.02, `Report value ${reportTotal} != account balance ${accBal}`);
}

function makeProduct(db, opts = {}) {
  return create(db, 'product', {
    name: opts.name ?? 'Valued Item',
    type: 'goods',
    tracking: opts.tracking ?? 'none',
    lot_valuated: Boolean(opts.lot_valuated),
    cost: opts.cost ?? 10,
    list_price: 25,
    valuation: opts.valuation ?? 'real_time',
    cost_method: opts.cost_method ?? 'average',
    ...(opts.invoice_policy ? { invoice_policy: opts.invoice_policy } : {}),
    ...(opts.company_id ? { company_id: opts.company_id } : {}),
  });
}

function doTransfer(db, type, moves, { date = today(), partner_id = null, location_id = null, location_dest_id = null, purchase_id = null, sale_id = null, company_id = 1 } = {}) {
  const pick = create(db, 'stock.picking', {
    company_id,
    picking_type: type,
    partner_id,
    ...(location_id ? { location_id } : {}),
    ...(location_dest_id ? { location_dest_id } : {}),
    ...(purchase_id ? { purchase_id } : {}),
    ...(sale_id ? { sale_id } : {}),
    state: 'draft',
    move_ids: moves,
  });
  let next = run(pick.db, 'stock.picking', pick.id, 'Mark as Todo');
  next = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(next, read(next, 'stock.picking', pick.id), [], { date }).db;
  return { db: next, id: pick.id };
}

test('Part 2: MEASURED average cost receipt and delivery corrections preserve demand and match account', () => {
  let db = seed();
  const prod = makeProduct(db, { cost: 10, cost_method: 'average' });
  db = prod.db;
  const r1 = doTransfer(db, 'incoming', [{ product_id: prod.id, qty: 10 }]);
  db = r1.db;

  // Receipt 10 -> 12: stock 12, value 120, product cost 10, demand stays 10, done quantity is 12
  db = correctDoneQuantities(db, read(db, 'stock.picking', r1.id), [12]);
  assert.equal(read(db, 'product', prod.id).qty_available, 12);
  assert.equal(read(db, 'product', prod.id).cost, 10);
  assert.equal(valuationReport(db)[prod.id].value, 120);
  assert.equal(read(db, 'stock.picking', r1.id).move_ids[0].qty, 10);
  assert.equal(read(db, 'stock.picking', r1.id).move_ids[0].quantity, 12);
  assert.ok(search(db, 'stock.valuation.layer').some((l) => l.picking_id === r1.id && l.description === 'Quantity corrected from 10 to 12'));
  assertReportMatchesAccount(db, prod.id);

  // Deliver 7 (leaving 5)
  const d1 = doTransfer(db, 'outgoing', [{ product_id: prod.id, qty: 7 }]);
  db = d1.db;
  assert.equal(read(db, 'product', prod.id).qty_available, 5);

  // Same receipt 12 -> 3 after 7 left: the stock goes negative (-4) at the average cost, as in Odoo 20
  const negative = correctDoneQuantities(db, read(db, 'stock.picking', r1.id), [3]);
  assert.equal(read(negative, 'product', prod.id).qty_available, -4);
  assert.equal(valuationReport(negative)[prod.id].value, -40);
  assertReportMatchesAccount(negative, prod.id);

  // Delivery 7 -> 5: stock +2 (=7), value +20 (=70), delivery layers worth 50
  db = correctDoneQuantities(db, read(db, 'stock.picking', d1.id), [5]);
  assert.equal(read(db, 'product', prod.id).qty_available, 7);
  assert.equal(valuationReport(db)[prod.id].value, 70);
  const dLayers = search(db, 'stock.valuation.layer').filter((l) => l.picking_id === d1.id);
  assert.equal(dLayers.reduce((s, l) => s + l.value, 0), -50);
  assert.equal(read(db, 'stock.picking', d1.id).move_ids[0].qty, 7);
  assert.equal(read(db, 'stock.picking', d1.id).move_ids[0].quantity, 5);
  assertReportMatchesAccount(db, prod.id);

  // Delivery 5 -> 7: stock -2 (=5), value -20 (=50), delivery layers worth 70
  db = correctDoneQuantities(db, read(db, 'stock.picking', d1.id), [7]);
  assert.equal(read(db, 'product', prod.id).qty_available, 5);
  assert.equal(valuationReport(db)[prod.id].value, 50);
  const dLayers2 = search(db, 'stock.valuation.layer').filter((l) => l.picking_id === d1.id);
  assert.equal(dLayers2.reduce((s, l) => s + l.value, 0), -70);
  assertReportMatchesAccount(db, prod.id);
});

test('Part 3: Receipt own-layer & FIFO/standard/lot/periodic valuation, lock dates, internal/transit/intercompany', () => {
  // 1. Receipt more received uses own layer cost; less received takes from own layer then method (FIFO)
  let db = seed();
  const prod = makeProduct(db, { cost: 10, cost_method: 'fifo' });
  db = prod.db;
  const r1 = doTransfer(db, 'incoming', [{ product_id: prod.id, qty: 10 }]);
  db = r1.db;
  // Receive second batch via PO at price 20
  const vendor = search(db, 'res.partner').find((p) => p.supplier_rank > 0) ?? search(db, 'res.partner')[0];
  const po = create(db, 'purchase.order', { partner_id: vendor.id, order_line: [{ product_id: prod.id, qty: 5, price_unit: 20 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const r2Id = search(db, 'stock.picking').find((p) => p.purchase_id === po.id).id;
  db = run(db, 'stock.picking', r2Id, 'Validate');
  // Now r1 has 10 @ 10, r2 has 5 @ 20 (total 15, val 200)
  // Deliver 7 (takes 7 from r1 @ 10, leaving 3 @ 10 in r1, 5 @ 20 in r2; total 8, val 130)
  const d1 = doTransfer(db, 'outgoing', [{ product_id: prod.id, qty: 7 }]);
  db = d1.db;
  assert.equal(valuationReport(db)[prod.id].value, 130);

  // Correct r1 10 -> 5 (-5): 3 out of r1 (@10 = 30) + 2 out of r2 (@20 = 40) = 70 removed! Remaining = 3 @ 20 = 60
  db = correctDoneQuantities(db, read(db, 'stock.picking', r1.id), [5]);
  assert.equal(read(db, 'product', prod.id).qty_available, 3);
  assert.equal(valuationReport(db)[prod.id].value, 60);
  assertReportMatchesAccount(db, prod.id);

  // Correct r2 5 -> 7 (+2): uses r2's own layer unit cost (20) -> +40 -> total 100
  db = correctDoneQuantities(db, read(db, 'stock.picking', r2Id), [7]);
  assert.equal(read(db, 'product', prod.id).qty_available, 5);
  assert.equal(valuationReport(db)[prod.id].value, 100);
  assertReportMatchesAccount(db, prod.id);

  // 2. Standard cost at standard price
  const stdProd = makeProduct(db, { name: 'Std Item', cost: 15, cost_method: 'standard' });
  db = stdProd.db;
  const rs = doTransfer(db, 'incoming', [{ product_id: stdProd.id, qty: 4 }]);
  db = correctDoneQuantities(rs.db, read(rs.db, 'stock.picking', rs.id), [6]);
  assert.equal(valuationReport(db)[stdProd.id].value, 90);
  assertReportMatchesAccount(db, stdProd.id);

  // 3. Periodic valuation posts nothing
  const perProd = makeProduct(db, { name: 'Periodic Item', cost: 10, valuation: 'manual_periodic' });
  const movesBefore = search(perProd.db, 'account.move').length;
  const rp = doTransfer(perProd.db, 'incoming', [{ product_id: perProd.id, qty: 4 }]);
  const perDone = correctDoneQuantities(rp.db, read(rp.db, 'stock.picking', rp.id), [7]);
  assert.equal(read(perDone, 'product', perProd.id).qty_available, 7);
  assert.equal(search(perDone, 'account.move').length, movesBefore);

  // 4. Accounting lock date refused
  const lockedDb = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((c) => (c.id === 1 ? { ...c, lock_date: today() } : c)) } };
  assert.throws(() => correctDoneQuantities(lockedDb, read(lockedDb, 'stock.picking', r2Id), [8]), /locked/);

  // 5. Internal transfer moves quantity between places only, without value
  const stockLoc = search(db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1);
  const shelfRes = create(db, 'stock.location', { name: 'Shelf B', usage: 'internal', company_id: 1, location_id: stockLoc.id });
  db = shelfRes.db;
  const intPick = doTransfer(db, 'internal', [{ product_id: prod.id, qty: 2 }], { location_id: stockLoc.id, location_dest_id: shelfRes.id });
  db = intPick.db;
  const layersBeforeInt = search(db, 'stock.valuation.layer').length;
  db = correctDoneQuantities(db, read(db, 'stock.picking', intPick.id), [4]);
  assert.equal(search(db, 'stock.valuation.layer').length, layersBeforeInt);
  const shelfQ = search(db, 'stock.quant').find((q) => q.product_id === prod.id && q.location_id === shelfRes.id);
  assert.equal(shelfQ.quantity, 4);

  // 6. Transit and inter-company transfers refused
  if (!transitLocationId(db, 1)) db = create(db, 'stock.location', { name: 'Inter-warehouse transit', usage: 'transit', company_id: 1 }).db;
  const transitLocId = transitLocationId(db, 1);
  const trPick = doTransfer(db, 'outgoing', [{ product_id: prod.id, qty: 1 }], { location_id: stockLoc.id, location_dest_id: transitLocId });
  assert.throws(() => correctDoneQuantities(trPick.db, read(trPick.db, 'stock.picking', trPick.id), [2]), /transit/i);

  const icSo = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod.id, qty: 1, price_unit: 20 }], auto_purchase_id: 999 });
  const icPick = doTransfer(icSo.db, 'outgoing', [{ product_id: prod.id, qty: 1 }], { sale_id: icSo.id });
  assert.throws(() => correctDoneQuantities(icPick.db, read(icPick.db, 'stock.picking', icPick.id), [2]), /Inter-company/i);

  // 7. Lot-valued product
  const lotProd = makeProduct(db, { name: 'Lot Val Item', cost: 10, cost_method: 'average', tracking: 'lot', lot_valuated: true });
  db = lotProd.db;
  const rLot = doTransfer(db, 'incoming', [{ product_id: lotProd.id, qty: 4, lot_name: 'L1' }]);
  db = correctDoneQuantities(rLot.db, read(rLot.db, 'stock.picking', rLot.id), [6]);
  assert.equal(valuationReport(db)[lotProd.id].value, 60);
  const lotRec = search(db, 'stock.lot').find((l) => l.product_id === lotProd.id && l.name === 'L1');
  assert.equal(lotRec.qty, 6);
  assertReportMatchesAccount(db, lotProd.id);
});

test('Part 3b: Quants (place/lot/package), PO/SO lines, returns, and refusals', () => {
  let db = seed();
  const stockLoc = search(db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1);
  const shelfA = create(db, 'stock.location', { name: 'Shelf A', usage: 'internal', company_id: 1, parent_id: stockLoc.id });
  const shelfB = create(shelfA.db, 'stock.location', { name: 'Shelf B', usage: 'internal', company_id: 1, parent_id: stockLoc.id });
  const pkg1 = create(shelfB.db, 'stock.quant.package', { name: 'PKG-1', company_id: 1 });
  const pkg2 = create(pkg1.db, 'stock.quant.package', { name: 'PKG-2', company_id: 1 });
  const lotProd = makeProduct(pkg2.db, { name: 'Tracked Pkg Item', tracking: 'lot', cost: 10 });
  const serProd = makeProduct(lotProd.db, { name: 'Serial Pkg Item', tracking: 'serial', cost: 10 });
  db = serProd.db;

  // 1. Place, lot, and package on receipt, internal, delivery
  const rcpt = doTransfer(db, 'incoming', [{ product_id: lotProd.id, qty: 5, lot_name: 'LOT-A', location_dest_id: shelfA.id, result_package_id: pkg1.id }]);
  db = correctDoneQuantities(rcpt.db, read(rcpt.db, 'stock.picking', rcpt.id), [8]);
  const qA = search(db, 'stock.quant').find((q) => q.product_id === lotProd.id && q.location_id === shelfA.id && q.package_id === pkg1.id);
  assert.equal(qA.quantity, 8);
  assert.equal(search(db, 'stock.lot').find((l) => l.product_id === lotProd.id && l.name === 'LOT-A').qty, 8);

  const intTr = doTransfer(db, 'internal', [{ product_id: lotProd.id, qty: 3, lot_name: 'LOT-A', location_id: shelfA.id, location_dest_id: shelfB.id, package_id: pkg1.id, result_package_id: pkg2.id }], { location_id: shelfA.id, location_dest_id: shelfB.id });
  db = correctDoneQuantities(intTr.db, read(intTr.db, 'stock.picking', intTr.id), [5]);
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === lotProd.id && q.location_id === shelfA.id && q.package_id === pkg1.id).quantity, 3);
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === lotProd.id && q.location_id === shelfB.id && q.package_id === pkg2.id).quantity, 5);

  const delTr = doTransfer(db, 'outgoing', [{ product_id: lotProd.id, qty: 4, lot_name: 'LOT-A', location_id: shelfB.id, package_id: pkg2.id }], { location_id: shelfB.id });
  db = correctDoneQuantities(delTr.db, read(delTr.db, 'stock.picking', delTr.id), [2]);
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === lotProd.id && q.location_id === shelfB.id && q.package_id === pkg2.id).quantity, 3);

  // Serial 1 -> 0 -> 1
  const serRcpt = doTransfer(db, 'incoming', [{ product_id: serProd.id, qty: 1, lot_name: 'SN-10', location_dest_id: shelfA.id }]);
  db = correctDoneQuantities(serRcpt.db, read(serRcpt.db, 'stock.picking', serRcpt.id), [0]);
  assert.equal(search(db, 'stock.lot').find((l) => l.product_id === serProd.id && l.name === 'SN-10').qty, 0);
  db = correctDoneQuantities(db, read(db, 'stock.picking', serRcpt.id), [1]);
  assert.equal(search(db, 'stock.lot').find((l) => l.product_id === serProd.id && l.name === 'SN-10').qty, 1);

  // 2. PO receipt corrected up (above PO qty) and down updates qty_delivered & receipt_done
  const stdProd = makeProduct(db, { name: 'Order Item', cost: 10, cost_method: 'average' });
  db = stdProd.db;
  const vendor = search(db, 'res.partner').find((p) => p.supplier_rank > 0) ?? search(db, 'res.partner')[0];
  const cust = search(db, 'res.partner').find((p) => p.customer_rank > 0) ?? search(db, 'res.partner')[0];
  const po = create(db, 'purchase.order', { partner_id: vendor.id, order_line: [{ product_id: stdProd.id, qty: 10, price_unit: 12 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const poPickId = search(db, 'stock.picking').find((p) => p.purchase_id === po.id).id;
  db = run(db, 'stock.picking', poPickId, 'Validate');
  db = correctDoneQuantities(db, read(db, 'stock.picking', poPickId), [12]);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 12);
  assert.equal(read(db, 'purchase.order', po.id).receipt_done, true);
  db = correctDoneQuantities(db, read(db, 'stock.picking', poPickId), [7]);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 7);
  assert.equal(read(db, 'purchase.order', po.id).receipt_done, false);

  // 3. SO delivery corrected up/down updates qty_delivered; more than ordered counts too
  const so = create(db, 'sale.order', { partner_id: cust.id, order_line: [{ product_id: stdProd.id, qty: 6, price_unit: 25 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const soPickId = search(db, 'stock.picking').find((p) => p.sale_id === so.id).id;
  db = write(db, 'stock.picking', soPickId, { move_ids: read(db, 'stock.picking', soPickId).move_ids.map((m) => ({ ...m, quantity: 4 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', soPickId), undefined, { backorder: false }).db;
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 4);
  assert.equal(read(correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [7]), 'sale.order', so.id).order_line[0].qty_delivered, 7);
  db = correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [6]);
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 6);
  db = correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [5]);
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 5);

  // 4. Partial return check & returnable quantity after correction
  const retRes = returnPicking(db, read(db, 'stock.picking', soPickId));
  db = write(retRes.db, 'stock.picking', retRes.id, {
    move_ids: read(retRes.db, 'stock.picking', retRes.id).move_ids.map((m) => ({ ...m, quantity: 2 })),
  });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', retRes.id), undefined, { backorder: false }).db;
  assert.throws(() => correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [1]), /Cannot go below the quantity already returned/);
  db = correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [4]);
  const ret2 = returnPicking(db, read(db, 'stock.picking', soPickId));
  assert.equal(read(ret2.db, 'stock.picking', ret2.id).move_ids[0].qty, 2);

  // 5. Refusals: dropship, landed costs, scrap, count, manufacturing
  const ds = create(db, 'stock.picking', { picking_type: 'dropship', state: 'done', date_done: today(), move_ids: [{ product_id: stdProd.id, qty: 2 }] });
  assert.throws(() => correctDoneQuantities(ds.db, read(ds.db, 'stock.picking', ds.id), [3]), /type cannot be corrected/i);

  const expAcc = search(db, 'account.account').find((a) => a.account_type === 'expense') ?? search(db, 'account.account')[0];
  const lc = create(db, 'stock.landed.cost', { name: 'LC-1', picking_id: poPickId, company_id: 1, cost_lines: [{ name: 'Freight', amount: 14, account_id: expAcc.id, split_method: 'quantity' }] });
  const lcDb = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  assert.throws(() => correctDoneQuantities(lcDb, read(lcDb, 'stock.picking', poPickId), [8]), /validated landed costs/);

  const scr = create(db, 'stock.scrap', { product_id: stdProd.id, scrap_qty: 1, location_id: stockLoc.id, company_id: 1 });
  const scrDb = validateScrap(scr.db, read(scr.db, 'stock.scrap', scr.id));
  const scrPickId = read(scrDb, 'stock.scrap', scr.id).scrap_picking_id;
  assert.throws(() => correctDoneQuantities(scrDb, read(scrDb, 'stock.picking', scrPickId), [2]), /scrap|inventory/i);

  const qCount = search(db, 'stock.quant').find((q) => q.product_id === stdProd.id && q.location_id === stockLoc.id);
  const cntDb = applyInventory(write(db, 'stock.quant', qCount.id, { inventory_quantity: qCount.quantity + 1, inventory_quantity_set: true }), [qCount.id]);
  const cntPick = search(cntDb, 'stock.picking').find((p) => p.origin === 'Physical Inventory');
  assert.throws(() => correctDoneQuantities(cntDb, cntPick, [2]), /scrap|inventory/i);

  const prodLoc = create(db, 'stock.location', { name: 'Production', usage: 'production', company_id: 1 });
  const mfgPick = create(prodLoc.db, 'stock.picking', { picking_type: 'internal', state: 'done', date_done: today(), location_id: stockLoc.id, location_dest_id: prodLoc.id, move_ids: [{ product_id: stdProd.id, qty: 1 }] });
  assert.throws(() => correctDoneQuantities(mfgPick.db, read(mfgPick.db, 'stock.picking', mfgPick.id), [2]), /Manufacturing/i);

  // 6. Multi-step route: next step waiting/ready follows difference; done next step below new qty refused
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  let rDb = write(db, 'stock.warehouse', wh.id, { reception_steps: 'two_steps' });
  const rProd = makeProduct(rDb, { name: 'Route Item', cost: 10, cost_method: 'average' });
  rDb = rProd.db;
  const rPo = create(rDb, 'purchase.order', { partner_id: vendor.id, warehouse_id: wh.id, order_line: [{ product_id: rProd.id, qty: 10, price_unit: 10 }] });
  rDb = run(rPo.db, 'purchase.order', rPo.id, 'Confirm Order');
  const step1 = search(rDb, 'stock.picking').find((p) => p.purchase_id === rPo.id && !p.move_orig_picking_id);
  rDb = validateWarehousePicking(rDb, step1);
  // The storage step is pushed from the done receipt.
  const step2 = search(rDb, 'stock.picking').find((p) => p.move_orig_picking_id === step1.id);
  assert.equal(read(rDb, 'stock.picking', step2.id).state, 'ready');
  // Correct step1 10 -> 12 while step2 is ready -> step2 demand becomes 12
  rDb = correctDoneQuantities(rDb, read(rDb, 'stock.picking', step1.id), [12]);
  assert.equal(read(rDb, 'stock.picking', step2.id).move_ids[0].qty, 12);
  // Correct step1 12 -> 8 -> step2 demand becomes 8
  rDb = correctDoneQuantities(rDb, read(rDb, 'stock.picking', step1.id), [8]);
  assert.equal(read(rDb, 'stock.picking', step2.id).move_ids[0].qty, 8);
  // Validate step2 (takes 8), then try to correct step1 8 -> 6 (< 8) -> refused
  rDb = validateWarehousePicking(rDb, read(rDb, 'stock.picking', step2.id));
  assert.throws(() => correctDoneQuantities(rDb, read(rDb, 'stock.picking', step1.id), [6]), /The next transfer already took this quantity/);
});

test('Part 4: Chatter note per changed line with the user', () => {
  let db = seed();
  const p1 = makeProduct(db, { name: 'Bolt', cost: 10, cost_method: 'average' });
  const p2 = makeProduct(p1.db, { name: 'Nut', cost: 5, cost_method: 'average' });
  const p3 = makeProduct(p2.db, { name: 'Washer', cost: 2, cost_method: 'average' });
  db = p3.db;
  const tr = doTransfer(db, 'incoming', [
    { product_id: p1.id, qty: 10 },
    { product_id: p2.id, qty: 5 },
    { product_id: p3.id, qty: 8 },
  ]);
  db = tr.db;

  setActor({ login: 'warehouse_user', name: 'Sara Stock' });
  try {
    // Only p1 (10 -> 12) and p3 (8 -> 6) change; p2 stays 5 and must not appear in note.
    db = correctDoneQuantities(db, read(db, 'stock.picking', tr.id), [12, 5, 6]);
    const notes = messagesOf(db, 'stock.picking', tr.id).filter((m) => m.kind === 'note');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].author, 'Sara Stock');
    assert.equal(notes[0].body, 'Bolt: 10 -> 12\nWasher: 8 -> 6');
  } finally {
    setActor(null);
    setAuthor('Admin');
  }
});

const sync = (db, next, opts = { isAdmin: true }) => applyDiff(db, diffDb(db, next), opts);

test('Part 5a: Server sync guards, user/company/date/forged-values checks, and inventory user sync', () => {
  let db = seed();
  const empA = create(db, 'hr.employee', { name: 'Alice Inv', user_login: 'alice' });
  const empB = create(empA.db, 'hr.employee', { name: 'Bob Inv', user_login: 'bob' });
  const prod = makeProduct(empB.db, { name: 'Sync Item', cost: 10, cost_method: 'average' });
  db = prod.db;
  const tr = doTransfer(db, 'incoming', [{ product_id: prod.id, qty: 10 }]);
  db = tr.db;
  const invAllowed = writableModelsForApps(['inventory']);
  const aliceCtx = { isAdmin: false, login: 'alice', author: 'Alice Inv', allowed: invAllowed, companies: new Set([1]) };

  // 1. Plain write of move_ids on a done transfer still refused via applyDiff
  const plainEdit = {
    ...db,
    records: {
      ...db.records,
      'stock.picking': db.records['stock.picking'].map((p) => (p.id === tr.id ? { ...p, move_ids: [{ product_id: prod.id, qty: 12 }] } : p)),
    },
  };
  assert.throws(() => sync(db, plainEdit, aliceCtx), /cannot be changed|return instead/i);

  // 2. Inventory user (without account.move access) can sync a valid correction
  setActor({ login: 'alice', name: 'Alice Inv' });
  let next;
  try {
    next = correctDoneQuantities(db, read(db, 'stock.picking', tr.id), [12]);
  } finally {
    setActor(null);
    setAuthor('Admin');
  }

  // 3. Naming another user (Bob sends Alice's correction, or Alice names Bob) refused
  const bobCtx = { isAdmin: false, login: 'bob', author: 'Bob Inv', allowed: invAllowed, companies: new Set([1]) };
  assert.throws(() => sync(db, next, bobCtx), /cannot be changed|return instead/i);
  const forgedUser = {
    ...next,
    records: {
      ...next.records,
      'stock.picking': next.records['stock.picking'].map((p) => (p.id === tr.id
        ? { ...p, corrections: p.corrections.map((c) => ({ ...c, user_id: empB.id })) } : p)),
    },
  };
  assert.throws(() => sync(db, forgedUser, aliceCtx), /cannot be changed|return instead/i);

  // 4. Changing demand, adding fake flag without corrections, or forging layer/quant/order refused
  const forgedDemand = {
    ...next,
    records: {
      ...next.records,
      'stock.picking': next.records['stock.picking'].map((p) => (p.id === tr.id
        ? { ...p, move_ids: p.move_ids.map((m) => ({ ...m, qty: 12 })) } : p)),
    },
  };
  assert.throws(() => sync(db, forgedDemand, aliceCtx), /cannot be changed|return instead/i);

  const forgedLayer = {
    ...next,
    records: {
      ...next.records,
      'stock.valuation.layer': next.records['stock.valuation.layer'].map((l) => (
        l.picking_id === tr.id && l.description?.startsWith('Quantity corrected') ? { ...l, value: 999, remaining_value: 999 } : l
      )),
    },
  };
  assert.throws(() => sync(db, forgedLayer, aliceCtx), /valuation|match/i);

  const forgedQuant = {
    ...next,
    records: {
      ...next.records,
      'stock.quant': next.records['stock.quant'].map((q) => (q.product_id === prod.id ? { ...q, quantity: 99 } : q)),
    },
  };
  assert.throws(() => sync(db, forgedQuant, aliceCtx), /valuation|stock|match/i);

  const staleDate = addDays(today(), -5);
  const staleCorr = {
    ...next,
    records: {
      ...next.records,
      'stock.picking': next.records['stock.picking'].map((p) => (p.id === tr.id
        ? { ...p, corrections: p.corrections.map((c) => ({ ...c, date: staleDate })) } : p)),
      'stock.valuation.layer': next.records['stock.valuation.layer'].map((l) => (
        l.picking_id === tr.id && l.description?.startsWith('Quantity corrected') ? { ...l, date: staleDate } : l
      )),
      'account.move': next.records['account.move'].map((m) => (
        !db.records['account.move'].some((o) => o.id === m.id) ? { ...m, date: staleDate } : m
      )),
    },
  };
  assert.throws(() => sync(db, staleCorr, { isAdmin: true }), /valuation|match/i);

  // Legitimate sync passes for inventory user!
  const syncedDb = sync(db, next, aliceCtx);
  assert.equal(read(syncedDb, 'stock.picking', tr.id).move_ids[0].quantity, 12);
  assertReportMatchesAccount(syncedDb, prod.id);

  // 5. Modifying/deleting an old correction row refused
  const deletedOldRow = {
    ...syncedDb,
    records: {
      ...syncedDb.records,
      'stock.picking': syncedDb.records['stock.picking'].map((p) => (p.id === tr.id ? { ...p, corrections: [] } : p)),
    },
  };
  assert.throws(() => sync(syncedDb, deletedOldRow, aliceCtx), /cannot be changed|return instead/i);

  setActor({ login: 'alice', name: 'Alice Inv' });
  let secondCorr;
  try {
    secondCorr = correctDoneQuantities(syncedDb, read(syncedDb, 'stock.picking', tr.id), [13]);
  } finally {
    setActor(null);
    setAuthor('Admin');
  }
  const modifiedOldRow = {
    ...secondCorr,
    records: {
      ...secondCorr.records,
      'stock.picking': secondCorr.records['stock.picking'].map((p) => (p.id === tr.id
        ? { ...p, corrections: p.corrections.map((c, idx) => (idx === 0 ? { ...c, to_qty: 11 } : c)) } : p)),
    },
  };
  assert.throws(() => sync(syncedDb, modifiedOldRow, aliceCtx), /cannot be changed|return instead/i);

  // 6. User without access to the company refused
  const c2 = create(syncedDb, 'res.company', { name: 'Branch Co', currency_id: read(syncedDb, 'res.company', 1).currency_id });
  const c2Val = create(c2.db, 'account.account', { name: 'B2 Val', code: '14901', account_type: 'asset_current', company_id: c2.id });
  const c2In = create(c2Val.db, 'account.account', { name: 'B2 In', code: '14902', account_type: 'asset_current', company_id: c2.id });
  const c2Out = create(c2In.db, 'account.account', { name: 'B2 Out', code: '14903', account_type: 'asset_current', company_id: c2.id });
  const c2J = create(c2Out.db, 'account.journal', { name: 'B2 STJ', code: 'B2J', type: 'general', company_id: c2.id });
  const c2Db = write(c2J.db, 'res.company', c2.id, {
    account_stock_valuation_id: c2Val.id, account_stock_input_id: c2In.id, account_stock_output_id: c2Out.id, account_stock_journal_id: c2J.id,
  });
  const c2Loc = create(c2Db, 'stock.location', { name: 'B2 Stock', usage: 'internal', company_id: c2.id });
  const c2Pick = create(c2Loc.db, 'stock.picking', { company_id: c2.id, picking_type: 'incoming', state: 'done', date_done: today(), location_dest_id: c2Loc.id, move_ids: [{ product_id: prod.id, qty: 4, location_dest_id: c2Loc.id }] });
  const c2Corr = correctDoneQuantities(c2Pick.db, read(c2Pick.db, 'stock.picking', c2Pick.id), [6]);
  assert.throws(() => sync(c2Pick.db, c2Corr, { isAdmin: false, allowed: invAllowed, companies: new Set([1]) }), /company/i);
});

test('Part 5b: Lifecycle cases with applyDiff and valuation invariant at every step', () => {
  let db = seed();
  const vendor = search(db, 'res.partner').find((p) => p.supplier_rank > 0) ?? search(db, 'res.partner')[0];
  const cust = search(db, 'res.partner').find((p) => p.customer_rank > 0) ?? search(db, 'res.partner')[0];
  const avgProd = makeProduct(db, { name: 'Lifecycle Avg', cost: 10, cost_method: 'average', invoice_policy: 'delivery' });
  db = avgProd.db;

  // 1. PO receipt corrected up and down, then billed (with applyDiff at each step)
  const po = create(db, 'purchase.order', { partner_id: vendor.id, order_line: [{ product_id: avgProd.id, qty: 10, price_unit: 12 }] });
  db = sync(db, run(po.db, 'purchase.order', po.id, 'Confirm Order'));
  const poPickId = search(db, 'stock.picking').find((p) => p.purchase_id === po.id).id;
  db = sync(db, run(db, 'stock.picking', poPickId, 'Validate'));
  assertReportMatchesAccount(db, avgProd.id);

  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', poPickId), [14]));
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 14);
  assertReportMatchesAccount(db, avgProd.id);

  // Two corrections in a row (14 -> 8)
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', poPickId), [8]));
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 8);
  assertReportMatchesAccount(db, avgProd.id);

  db = sync(db, run(db, 'purchase.order', po.id, 'Create Bill'));
  const bill = search(db, 'account.move').find((m) => m.purchase_id === po.id);
  assert.equal(bill.invoice_line_ids[0].qty, 8);
  db = sync(db, run(db, 'account.move', bill.id, 'Confirm'));
  assertReportMatchesAccount(db, avgProd.id);

  // Forged PO qty_delivered in sync is refused
  const nextCorr = correctDoneQuantities(db, read(db, 'stock.picking', poPickId), [9]);
  const forgedPo = {
    ...nextCorr,
    records: {
      ...nextCorr.records,
      'purchase.order': nextCorr.records['purchase.order'].map((o) => (o.id === po.id
        ? { ...o, order_line: o.order_line.map((l) => ({ ...l, qty_delivered: 99 })) } : o)),
    },
  };
  assert.throws(() => sync(db, forgedPo), /valuation|order|match/i);

  // 2. Receipt partly delivered, then corrected
  const delPart = doTransfer(db, 'outgoing', [{ product_id: avgProd.id, qty: 3 }]);
  db = sync(db, delPart.db);
  assertReportMatchesAccount(db, avgProd.id);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', poPickId), [6]));
  assert.equal(valuationReport(db)[avgProd.id].qty, 3);
  assertReportMatchesAccount(db, avgProd.id);

  // 3. SO delivery corrected (with backorder), invoiced, partial return, and correction after partial return
  const so = create(db, 'sale.order', { partner_id: cust.id, order_line: [{ product_id: avgProd.id, qty: 5, price_unit: 30 }] });
  db = sync(db, run(so.db, 'sale.order', so.id, 'Confirm'));
  const soPickId = search(db, 'stock.picking').find((p) => p.sale_id === so.id).id;
  db = write(db, 'stock.picking', soPickId, { move_ids: read(db, 'stock.picking', soPickId).move_ids.map((m) => ({ ...m, quantity: 3 })) });
  const valBtn = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  db = sync(db, valBtn.run(db, read(db, 'stock.picking', soPickId), undefined, { backorder: true }).db);
  assert.ok(search(db, 'stock.picking').some((p) => p.backorder_id === soPickId), 'backorder exists');
  assertReportMatchesAccount(db, avgProd.id);

  // Correct delivery while backorder exists (3 -> 2)
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [2]));
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 2);
  assertReportMatchesAccount(db, avgProd.id);

  // Invoice SO
  db = sync(db, run(db, 'sale.order', so.id, 'Create Invoice'));
  const inv = search(db, 'account.move').find((m) => m.sale_id === so.id);
  assert.equal(inv.invoice_line_ids[0].qty, 2);
  db = sync(db, run(db, 'account.move', inv.id, 'Confirm'));
  assertReportMatchesAccount(db, avgProd.id);

  // Partial return of 1, then correct delivery 2 -> 3
  const ret = returnPicking(db, read(db, 'stock.picking', soPickId));
  db = write(ret.db, 'stock.picking', ret.id, { move_ids: read(ret.db, 'stock.picking', ret.id).move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = sync(db, valBtn.run(db, read(db, 'stock.picking', ret.id), undefined, { backorder: false }).db);
  assertReportMatchesAccount(db, avgProd.id);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', soPickId), [3]));
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 2);
  assertReportMatchesAccount(db, avgProd.id);

  // 4. FIFO with two receipts of different cost + delivery corrected down & up
  const fifoProd = makeProduct(db, { name: 'FIFO Lifecycle', cost: 10, cost_method: 'fifo' });
  db = fifoProd.db;
  const f1 = doTransfer(db, 'incoming', [{ product_id: fifoProd.id, qty: 4 }]);
  db = sync(db, f1.db);
  db = write(db, 'product', fifoProd.id, { cost: 20 });
  const f2 = doTransfer(db, 'incoming', [{ product_id: fifoProd.id, qty: 4 }]);
  db = sync(db, f2.db);
  const fDel = doTransfer(db, 'outgoing', [{ product_id: fifoProd.id, qty: 6 }]); // 4@10 + 2@20 = 80
  db = sync(db, fDel.db);
  assert.equal(valuationReport(db)[fifoProd.id].value, 40);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', fDel.id), [4]));
  assert.equal(valuationReport(db)[fifoProd.id].qty, 4);
  assertReportMatchesAccount(db, fifoProd.id);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', fDel.id), [5]));
  assert.equal(valuationReport(db)[fifoProd.id].qty, 3);
  assertReportMatchesAccount(db, fifoProd.id);

  // 5. Lot-valued, serial, and package lifecycle via applyDiff
  const pkg = create(db, 'stock.quant.package', { name: 'SYNC-PKG', company_id: 1 });
  const lotValProd = makeProduct(pkg.db, { name: 'LotVal Sync', cost: 15, cost_method: 'average', tracking: 'lot', lot_valuated: true });
  const serProd = makeProduct(lotValProd.db, { name: 'Ser Sync', cost: 25, cost_method: 'standard', tracking: 'serial' });
  db = serProd.db;
  const stockLoc = search(db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1);

  const lRcpt = doTransfer(db, 'incoming', [{ product_id: lotValProd.id, qty: 4, lot_name: 'LV-1', location_dest_id: stockLoc.id, result_package_id: pkg.id }]);
  db = sync(db, lRcpt.db);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', lRcpt.id), [6]));
  assert.equal(valuationReport(db)[lotValProd.id].value, 90);
  assertReportMatchesAccount(db, lotValProd.id);

  const sRcpt = doTransfer(db, 'incoming', [{ product_id: serProd.id, qty: 1, lot_name: 'SN-SYNC-1' }]);
  db = sync(db, sRcpt.db);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', sRcpt.id), [0]));
  assert.equal(valuationReport(db)[serProd.id].qty, 0);
  assertReportMatchesAccount(db, serProd.id);
  db = sync(db, correctDoneQuantities(db, read(db, 'stock.picking', sRcpt.id), [1]));
  assert.equal(valuationReport(db)[serProd.id].qty, 1);
  assertReportMatchesAccount(db, serProd.id);

  // 6. Two companies: company 2 correction synced with applyDiff
  const c2 = create(db, 'res.company', { name: 'Second Co', currency_id: read(db, 'res.company', 1).currency_id });
  const c2Acc = create(c2.db, 'account.account', { name: 'C2 Stock Val', code: '14102', account_type: 'asset_current', company_id: c2.id });
  const c2In = create(c2Acc.db, 'account.account', { name: 'C2 Stock In', code: '14103', account_type: 'asset_current', company_id: c2.id });
  const c2Out = create(c2In.db, 'account.account', { name: 'C2 Stock Out', code: '14104', account_type: 'asset_current', company_id: c2.id });
  const c2J = create(c2Out.db, 'account.journal', { name: 'C2 STJ', code: 'STJ2', type: 'general', company_id: c2.id });
  let c2Db = write(c2J.db, 'res.company', c2.id, {
    account_stock_valuation_id: c2Acc.id, account_stock_input_id: c2In.id, account_stock_output_id: c2Out.id, account_stock_journal_id: c2J.id,
  });
  const c2Loc = create(c2Db, 'stock.location', { name: 'C2 Stock', usage: 'internal', company_id: c2.id });
  const c2P = create(c2Loc.db, 'stock.picking', { company_id: c2.id, picking_type: 'incoming', state: 'draft', location_dest_id: c2Loc.id, move_ids: [{ product_id: avgProd.id, qty: 3, location_dest_id: c2Loc.id }] });
  c2Db = run(c2P.db, 'stock.picking', c2P.id, 'Mark as Todo');
  c2Db = run(c2Db, 'stock.picking', c2P.id, 'Validate');
  c2Db = sync(c2Db, correctDoneQuantities(c2Db, read(c2Db, 'stock.picking', c2P.id), [5]), { isAdmin: true, companies: new Set([1, 2]) });
  assert.equal(valuationReport(c2Db, { companyId: c2.id })[avgProd.id].qty, 5);
  assertReportMatchesAccount(c2Db, avgProd.id, c2.id);
});

test('a correction taken back before the sync is repeated by the server, and reserved goods leave the open delivery short', () => {
  let db = seed();
  const prod = makeProduct(db, { name: 'Round Trip Item', cost: 10, cost_method: 'average' });
  const tr = doTransfer(prod.db, 'incoming', [{ product_id: prod.id, qty: 10 }]);
  db = tr.db;
  let next = correctDoneQuantities(db, read(db, 'stock.picking', tr.id), [12]);
  next = correctDoneQuantities(next, read(next, 'stock.picking', tr.id), [10]);
  const synced = sync(db, next, { isAdmin: false, companies: new Set([1]) });
  assert.equal(read(synced, 'stock.picking', tr.id).corrections.length, 2);
  const inflated = { ...next, records: { ...next.records, 'stock.quant': next.records['stock.quant'].map((q) => (q.product_id === prod.id ? { ...q, quantity: 99 } : q)) } };
  assert.throws(() => sync(db, inflated, { isAdmin: false, companies: new Set([1]) }), /valuation|stock|match/i);

  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: prod.id, qty: 8 }] });
  db = run(out.db, 'stock.picking', out.id, 'Mark as Todo');
  assert.equal(read(db, 'stock.picking', out.id).state, 'ready');
  db = correctDoneQuantities(db, read(db, 'stock.picking', tr.id), [5]);
  const quants = search(db, 'stock.quant').filter((q) => q.product_id === prod.id);
  assert.equal(quants.reduce((s, q) => s + q.quantity, 0), 5);
  assert.ok(quants.every((q) => (q.reserved_quantity ?? 0) <= q.quantity), JSON.stringify(quants));
});

test('a correction is spread once over the branches of a route and never changes another lot', () => {
  const branches = (tracking, moves, corrected) => {
    let db = seed();
    const prod = makeProduct(db, { name: 'Branch Item', tracking });
    const first = doTransfer(prod.db, 'incoming', corrected.lines.map((l) => ({ product_id: prod.id, ...l })));
    db = first.db;
    const ids = moves.map((m) => {
      const step = create(db, 'stock.picking', { picking_type: 'internal', state: 'waiting', move_orig_picking_id: first.id, move_ids: [{ product_id: prod.id, ...m }] });
      db = step.db;
      return step.id;
    });
    db = correctDoneQuantities(db, read(db, 'stock.picking', first.id), corrected.to);
    return ids.map((id) => [read(db, 'stock.picking', id).state === 'cancel', read(db, 'stock.picking', id).move_ids.map((m) => [m.qty, m.lot_name ?? ''])]);
  };
  const five = (to) => ({ lines: [{ qty: 5 }], to: [to] });
  assert.deepEqual(branches('none', [{ qty: 2 }, { qty: 3 }], five(4)), [[false, [[1, '']]], [false, [[3, '']]]]);
  assert.deepEqual(branches('none', [{ qty: 2 }, { qty: 3 }], five(1)), [[true, []], [false, [[1, '']]]]);
  assert.deepEqual(branches('none', [{ qty: 2 }, { qty: 3 }], five(7)), [[false, [[4, '']]], [false, [[3, '']]]]);

  const lots = (to) => ({ lines: [{ qty: 4, lot_name: 'LOT-A' }, { qty: 3, lot_name: 'LOT-B' }], to });
  assert.deepEqual(branches('lot', [{ qty: 3, lot_name: 'LOT-B' }, { qty: 4, lot_name: 'LOT-A' }], lots([2, 3])),
    [[false, [[3, 'LOT-B']]], [false, [[2, 'LOT-A']]]]);
  assert.deepEqual(branches('lot', [{ qty: 3, lot_name: 'LOT-B' }], lots([6, 3])), [[false, [[3, 'LOT-B'], [2, 'LOT-A']]]]);
  assert.deepEqual(branches('lot', [{ qty: 3, lot_name: 'LOT-B' }], lots([2, 3])), [[false, [[3, 'LOT-B']]]]);
});
