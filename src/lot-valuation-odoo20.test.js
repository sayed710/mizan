import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { journalItems } from './models/ledger.js';
import { applyLandedCost } from './models/routes.js';
import { applyInventory } from './models/quant.js';
import { confirmMo } from './models/more.js';
import { generateWorkorders, startWorkorder, finishWorkorder, postOperationCost } from './models/workorder.js';
import { returnPicking } from './models/picking.js';
import { deliver, postOpeningStock, receive, stockAccount, valuationReport } from './models/valuation.js';
import { today } from './models/common.js';
import { round } from './money.js';

const date = today();
const run = (db, model, id, label, answers, options) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), answers, options).db;
const lotByName = (db, productId, name, company = 1) => search(db, 'stock.lot').find((l) => l.product_id === productId && l.name === name && (l.company_id ?? 1) === company);
const layersOf = (db, productId, company = 1) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === productId && (l.company_id ?? 1) === company);
const layerSum = (db, productId, company = 1) => round(layersOf(db, productId, company).reduce((s, l) => s + (Number(l.value) || 0), 0));
const remainingSum = (db, productId, company = 1) => round(layersOf(db, productId, company).reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
const accountBalance = (db, accountId, company = 1) => round(
  journalItems({ ...db, settings: { ...db.settings, current_company_id: company } }, { company_id: company, reviewMode: 'posted' })
    .filter((l) => l.account_id === accountId)
    .reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0),
);

function createTrackedProduct(db, vals = {}) {
  return create(db, 'product', {
    name: 'Lot Valued Widget',
    type: 'goods',
    tracking: 'lot',
    lot_valuated: true,
    cost: 10,
    cost_method: 'average',
    valuation: 'real_time',
    qty_available: 0,
    ...vals,
  });
}

function assertStockLedgerMatch(db, baseDb, productId, company = 1) {
  const prod = read(db, 'product', productId);
  const acc = stockAccount(db, prod, 'valuation', company);
  const baseBal = accountBalance(baseDb, acc, company);
  const curBal = accountBalance(db, acc, company);
  const sameAccountIds = search(db, 'product')
    .filter((item) => item.type === 'goods' && stockAccount(db, item, 'valuation', company) === acc)
    .map((item) => item.id);
  const baseLayers = round(sameAccountIds.reduce((s, id) => s + layerSum(baseDb, id, company), 0));
  const curLayers = round(sameAccountIds.reduce((s, id) => s + layerSum(db, id, company), 0));
  assert.equal(round(curBal - baseBal), round(curLayers - baseLayers), `Stock account balance delta must match layer sum for product ${prod.name} in company ${company}`);
  assert.equal(layerSum(db, productId, company), remainingSum(db, productId, company), 'Sum of layer values equals sum of remaining values');
}

function runMeasuredSequence(db, productId, { lotValuated }) {
  const makeLot = (d, name) => (lotByName(d, productId, name) ? { db: d, id: lotByName(d, productId, name).id } : create(d, 'stock.lot', { name, product_id: productId }));
  let cur = db;
  const a1 = makeLot(cur, 'A');
  cur = a1.db;
  const b1 = makeLot(cur, 'B');
  cur = b1.db;
  const opt = (lotId, lotName) => (lotValuated ? { date, lot_id: lotId } : { date, stockLine: { lot_id: lotId, lot_name: lotName } });
  cur = receive(cur, productId, 10, 10, opt(a1.id, 'A'));
  cur = receive(cur, productId, 10, 20, opt(b1.id, 'B'));
  const afterReceipts = cur;
  const d1 = deliver(cur, productId, 4, opt(b1.id, 'B'));
  cur = d1.db;
  const afterDel1 = cur;
  cur = receive(cur, productId, 6, 18, opt(a1.id, 'A'));
  const afterRec3 = cur;
  const d2 = deliver(cur, productId, 12, opt(a1.id, 'A'));
  cur = d2.db;
  return { db: cur, lotA: a1.id, lotB: b1.id, afterReceipts, d1Val: d1.value, afterDel1, afterRec3, d2Val: d2.value };
}

test('A1-A4: settings, fields, visibility, defaults, and layer lot_id rules', () => {
  const base = seed();
  const goodsUntracked = create(base, 'product', { name: 'Untracked', type: 'goods', tracking: 'none', lot_valuated: true });
  assert.equal(read(goodsUntracked.db, 'product', goodsUntracked.id).lot_valuated, false, 'cannot stay lot_valuated when tracking is none');
  assert.equal(models.product.fields.lot_valuated.label, 'Valuation by Lot/Serial Number');
  assert.equal(models.product.fields.lot_valuated.hideWhen(read(goodsUntracked.db, 'product', goodsUntracked.id)), true);

  const serviceProd = create(base, 'product', { name: 'Service', type: 'service', tracking: 'lot' });
  assert.equal(models.product.fields.lot_valuated.hideWhen(read(serviceProd.db, 'product', serviceProd.id)), true);

  const tracked = createTrackedProduct(base, { tracking: 'lot', lot_valuated: true, cost: 17 });
  assert.equal(models.product.fields.lot_valuated.hideWhen(read(tracked.db, 'product', tracked.id)), false);
  const serialProd = createTrackedProduct(base, { tracking: 'serial', lot_valuated: true, cost: 25 });
  assert.equal(models.product.fields.lot_valuated.hideWhen(read(serialProd.db, 'product', serialProd.id)), false);

  // Setting tracking to none turns lot_valuated false.
  const turnedNone = write(tracked.db, 'product', tracked.id, { tracking: 'none' });
  assert.equal(read(turnedNone, 'product', tracked.id).lot_valuated, false);

  // A4: New lot of a lot-valued product starts with the product cost.
  const lot1 = create(tracked.db, 'stock.lot', { name: 'LOT-001', product_id: tracked.id });
  assert.equal(read(lot1.db, 'stock.lot', lot1.id).cost, 17);

  // A2: stock.lot fields & visibility
  const lotFields = models['stock.lot'].fields;
  assert.equal(lotFields.cost.label, 'Cost');
  assert.ok(!lotFields.cost.readonly);
  assert.equal(lotFields.avg_cost.readonly, true);
  assert.equal(lotFields.total_value.readonly, true);
  assert.equal(lotFields.avg_cost.type, 'monetary');
  assert.equal(lotFields.total_value.type, 'monetary');
  assert.equal(lotFields.cost.hideWhen(read(lot1.db, 'stock.lot', lot1.id), lot1.db), false);
  assert.equal(lotFields.avg_cost.hideWhen(read(lot1.db, 'stock.lot', lot1.id), lot1.db), false);
  assert.equal(lotFields.total_value.hideWhen(read(lot1.db, 'stock.lot', lot1.id), lot1.db), false);

  const nonLotVal = createTrackedProduct(base, { lot_valuated: false, cost: 17 });
  const lotNon = create(nonLotVal.db, 'stock.lot', { name: 'LOT-N', product_id: nonLotVal.id });
  assert.equal(lotFields.cost.hideWhen(read(lotNon.db, 'stock.lot', lotNon.id), lotNon.db), true);
  assert.equal(lotFields.avg_cost.hideWhen(read(lotNon.db, 'stock.lot', lotNon.id), lotNon.db), true);
  assert.equal(lotFields.total_value.hideWhen(read(lotNon.db, 'stock.lot', lotNon.id), lotNon.db), true);

  // A3: stock.valuation.layer.lot_id in fields, list, groupBys, readonly, only set for lot_valuated
  const svl = models['stock.valuation.layer'];
  assert.equal(svl.fields.lot_id.type, 'many2one');
  assert.equal(svl.fields.lot_id.relation, 'stock.lot');
  assert.equal(svl.fields.lot_id.readonly, true);
  assert.ok(svl.list.includes('lot_id'));
  assert.ok(svl.groupBys.includes('lot_id'));

  const recLotVal = receive(lot1.db, tracked.id, 3, 17, { date, lot_id: lot1.id });
  assert.equal(layersOf(recLotVal, tracked.id)[0].lot_id, lot1.id);
  const recNon = receive(lotNon.db, nonLotVal.id, 3, 17, { date, stockLine: { lot_id: lotNon.id, lot_name: 'LOT-N' } });
  assert.equal(layersOf(recNon, nonLotVal.id)[0].lot_id ?? null, null);
});

test('B2-B3 MEASURED: lot valued average sequence and emptied lot keeps last cost', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'average', lot_valuated: true, cost: 0, purchase_method: 'purchase' });
  const res = runMeasuredSequence(p.db, p.id, { lotValuated: true });

  // After receipts: product cost 15, value 300 (A 100, B 200)
  assert.equal(round(read(res.afterReceipts, 'product', p.id).cost), 15);
  assert.equal(valuationReport(res.afterReceipts)[p.id].value, 300);
  assert.equal(read(res.afterReceipts, 'stock.lot', res.lotA).total_value, 100);
  assert.equal(read(res.afterReceipts, 'stock.lot', res.lotB).total_value, 200);

  // Deliver 4 B = 80, cost 13.75, value 220
  assert.equal(res.d1Val, 80);
  assert.equal(round(read(res.afterDel1, 'product', p.id).cost), 13.75);
  assert.equal(valuationReport(res.afterDel1)[p.id].value, 220);

  // Receive 6 A at 18 = 108, cost 14.91 (328/22), value 328 (A cost 13 value 208, B value 120)
  assert.equal(round(read(res.afterRec3, 'product', p.id).cost), 14.91);
  assert.ok(Math.abs(read(res.afterRec3, 'product', p.id).cost - 328 / 22) < 1e-8);
  assert.equal(valuationReport(res.afterRec3)[p.id].value, 328);
  assert.equal(read(res.afterRec3, 'stock.lot', res.lotA).cost, 13);
  assert.equal(read(res.afterRec3, 'stock.lot', res.lotA).total_value, 208);
  assert.equal(read(res.afterRec3, 'stock.lot', res.lotB).total_value, 120);

  // Deliver 12 A = 156, cost 17.2, value 172 (A 52, B 120)
  assert.equal(res.d2Val, 156);
  assert.equal(round(read(res.db, 'product', p.id).cost), 17.2);
  assert.equal(valuationReport(res.db)[p.id].value, 172);
  assert.equal(read(res.db, 'stock.lot', res.lotA).total_value, 52);
  assert.equal(read(res.db, 'stock.lot', res.lotA).avg_cost, 13);
  assert.equal(read(res.db, 'stock.lot', res.lotB).total_value, 120);

  // Emptied lot keeps its last cost
  const emptied = deliver(res.db, p.id, 4, { date, lot_id: res.lotA });
  assert.equal(emptied.value, 52);
  assert.equal(read(emptied.db, 'stock.lot', res.lotA).cost, 13);
  assert.equal(read(emptied.db, 'stock.lot', res.lotA).total_value, 0);
  assert.equal(read(emptied.db, 'stock.lot', res.lotA).avg_cost, 0);
  assertStockLedgerMatch(emptied.db, p.db, p.id);
});

test('B2-B3 MEASURED: lot valued FIFO sequence', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'fifo', lot_valuated: true, cost: 0 });
  const res = runMeasuredSequence(p.db, p.id, { lotValuated: true });

  assert.equal(res.d1Val, 80);
  assert.equal(res.d2Val, 136);
  assert.equal(round(read(res.db, 'product', p.id).cost), 19.2);
  assert.equal(valuationReport(res.db)[p.id].value, 192);
  assert.equal(read(res.db, 'stock.lot', res.lotA).cost, 18);
  assert.equal(read(res.db, 'stock.lot', res.lotA).avg_cost, 18);
  assert.equal(read(res.db, 'stock.lot', res.lotA).total_value, 72);
  assert.equal(read(res.db, 'stock.lot', res.lotB).total_value, 120);
  assertStockLedgerMatch(res.db, p.db, p.id);
});

test('B6 MEASURED: not lot valued average and FIFO sequences behave identically to today', () => {
  const base = seed();
  const avg = createTrackedProduct(base, { cost_method: 'average', lot_valuated: false, cost: 0 });
  const avgRes = runMeasuredSequence(avg.db, avg.id, { lotValuated: false });
  assert.equal(avgRes.d1Val, 60);
  assert.equal(avgRes.d2Val, 189.82);
  assert.equal(valuationReport(avgRes.db)[avg.id].value, 158.18);
  assertStockLedgerMatch(avgRes.db, avg.db, avg.id);

  const fifo = createTrackedProduct(base, { cost_method: 'fifo', lot_valuated: false, cost: 0 });
  const fifoRes = runMeasuredSequence(fifo.db, fifo.id, { lotValuated: false });
  assert.equal(fifoRes.d1Val, 40);
  assert.equal(fifoRes.d2Val, 180);
  assert.equal(valuationReport(fifoRes.db)[fifo.id].value, 188);
  assertStockLedgerMatch(fifoRes.db, fifo.db, fifo.id);
});

test('B2-B3 MEASURED: lot valued standard 11 sequence', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'standard', lot_valuated: true, cost: 11 });
  const res = runMeasuredSequence(p.db, p.id, { lotValuated: true });
  assert.equal(res.d1Val, 44);
  assert.equal(res.d2Val, 132);
  assert.equal(read(res.db, 'product', p.id).cost, 11);
  assert.equal(read(res.db, 'stock.lot', res.lotA).cost, 11);
  assert.equal(read(res.db, 'stock.lot', res.lotB).cost, 11);
  assert.equal(read(res.db, 'stock.lot', res.lotA).total_value, 44);
  assert.equal(read(res.db, 'stock.lot', res.lotB).total_value, 66);
  assert.equal(valuationReport(res.db)[p.id].value, 110);
  assertStockLedgerMatch(res.db, p.db, p.id);
});

test('B4 & B5: movement without lot refused; opening stock opened per lot at product cost', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'average', lot_valuated: true, cost: 15 });
  assert.throws(() => receive(p.db, p.id, 5, 12, { date }), /lot/i);
  const lotA = create(p.db, 'stock.lot', { name: 'A', product_id: p.id, qty: 4 });
  const lotB = create(lotA.db, 'stock.lot', { name: 'B', product_id: p.id, qty: 6 });
  let db = write(lotB.db, 'product', p.id, { qty_available: 10 });
  const locId = search(db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1).id;
  db = create(db, 'stock.quant', { product_id: p.id, location_id: locId, lot_id: lotA.id, quantity: 4 }).db;
  db = create(db, 'stock.quant', { product_id: p.id, location_id: locId, lot_id: lotB.id, quantity: 6 }).db;

  db = postOpeningStock(db, date);
  const openLayers = layersOf(db, p.id);
  assert.equal(openLayers.length, 2);
  assert.equal(openLayers.find((l) => l.lot_id === lotA.id).value, 60);
  assert.equal(openLayers.find((l) => l.lot_id === lotB.id).value, 90);
  assert.equal(read(db, 'stock.lot', lotA.id).cost, 15);
  assert.equal(read(db, 'stock.lot', lotB.id).cost, 15);
  assert.throws(() => deliver(db, p.id, 1, { date }), /lot/i);
  assertStockLedgerMatch(db, p.db, p.id);
});

test('C1-C3 MEASURED: lot cost edits (average, standard, FIFO) and product cost edit to 25', () => {
  const base = seed();

  // C1 Average: A 4 + B 6, value 172 -> edit lot A cost to 30 -> A 120, product cost 24, value 240
  const avgP = createTrackedProduct(base, { cost_method: 'average', lot_valuated: true, cost: 0 });
  const avgSeq = runMeasuredSequence(avgP.db, avgP.id, { lotValuated: true });
  const avgEdited = write(avgSeq.db, 'stock.lot', avgSeq.lotA, { cost: 30 });
  assert.equal(read(avgEdited, 'stock.lot', avgSeq.lotA).total_value, 120);
  assert.equal(read(avgEdited, 'stock.lot', avgSeq.lotB).total_value, 120);
  assert.equal(read(avgEdited, 'product', avgP.id).cost, 24);
  assert.equal(valuationReport(avgEdited)[avgP.id].value, 240);
  assert.equal(layersOf(avgEdited, avgP.id).filter((l) => l.kind === 'revaluation').at(-1).lot_id, avgSeq.lotA);
  assertStockLedgerMatch(avgEdited, avgP.db, avgP.id);

  // C3 Average: product cost edited to 25 -> value 250, deliver 1 A = 25
  const avgProdEdit = write(avgEdited, 'product', avgP.id, { cost: 25 });
  assert.equal(read(avgProdEdit, 'stock.lot', avgSeq.lotA).cost, 25);
  assert.equal(read(avgProdEdit, 'stock.lot', avgSeq.lotB).cost, 25);
  assert.equal(valuationReport(avgProdEdit)[avgP.id].value, 250);
  const avgDel = deliver(avgProdEdit, avgP.id, 1, { date, lot_id: avgSeq.lotA });
  assert.equal(avgDel.value, 25);
  assertStockLedgerMatch(avgDel.db, avgP.db, avgP.id);

  // C1 Standard (both at 11): edit lot A cost to 30 -> A 120, total 186, product cost stays 11
  const stdP = createTrackedProduct(base, { cost_method: 'standard', lot_valuated: true, cost: 11 });
  const stdSeq = runMeasuredSequence(stdP.db, stdP.id, { lotValuated: true });
  const stdEdited = write(stdSeq.db, 'stock.lot', stdSeq.lotA, { cost: 30 });
  assert.equal(read(stdEdited, 'stock.lot', stdSeq.lotA).total_value, 120);
  assert.equal(valuationReport(stdEdited)[stdP.id].value, 186);
  assert.equal(read(stdEdited, 'product', stdP.id).cost, 11);
  assertStockLedgerMatch(stdEdited, stdP.db, stdP.id);

  // C3 Standard: product cost edited to 25 -> value 250, deliver 1 A = 25
  const stdProdEdit = write(stdEdited, 'product', stdP.id, { cost: 25 });
  assert.equal(read(stdProdEdit, 'stock.lot', stdSeq.lotA).cost, 25);
  assert.equal(read(stdProdEdit, 'stock.lot', stdSeq.lotB).cost, 25);
  assert.equal(valuationReport(stdProdEdit)[stdP.id].value, 250);
  const stdDel = deliver(stdProdEdit, stdP.id, 1, { date, lot_id: stdSeq.lotA });
  assert.equal(stdDel.value, 25);
  assertStockLedgerMatch(stdDel.db, stdP.db, stdP.id);

  // C2 FIFO: lot A cost edited to 30 -> lot cost changes, value stays 192
  const fifoP = createTrackedProduct(base, { cost_method: 'fifo', lot_valuated: true, cost: 0 });
  const fifoSeq = runMeasuredSequence(fifoP.db, fifoP.id, { lotValuated: true });
  const fifoEdited = write(fifoSeq.db, 'stock.lot', fifoSeq.lotA, { cost: 30 });
  assert.equal(read(fifoEdited, 'stock.lot', fifoSeq.lotA).cost, 30);
  assert.equal(read(fifoEdited, 'stock.lot', fifoSeq.lotA).avg_cost, 18);
  assert.equal(valuationReport(fifoEdited)[fifoP.id].value, 192);
  assertStockLedgerMatch(fifoEdited, fifoP.db, fifoP.id);

  // C3 FIFO: product cost edited to 25 -> every lot gets 25 and is valued at 25 -> value 250, deliver 1 A = 25
  const fifoProdEdit = write(fifoEdited, 'product', fifoP.id, { cost: 25 });
  assert.equal(read(fifoProdEdit, 'stock.lot', fifoSeq.lotA).cost, 25);
  assert.equal(read(fifoProdEdit, 'stock.lot', fifoSeq.lotB).cost, 25);
  assert.equal(valuationReport(fifoProdEdit)[fifoP.id].value, 250);
  const fifoDel = deliver(fifoProdEdit, fifoP.id, 1, { date, lot_id: fifoSeq.lotA });
  assert.equal(fifoDel.value, 25);
  assertStockLedgerMatch(fifoDel.db, fifoP.db, fifoP.id);
});

test('C4: costing method change on a lot valued product replays each lot history', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'fifo', lot_valuated: true, cost: 0 });
  const lotA = create(p.db, 'stock.lot', { name: 'A', product_id: p.id });
  const lotB = create(lotA.db, 'stock.lot', { name: 'B', product_id: p.id });
  let db = receive(lotB.db, p.id, 10, 10, { date, lot_id: lotA.id });
  db = receive(db, p.id, 10, 20, { date, lot_id: lotA.id });
  db = deliver(db, p.id, 5, { date, lot_id: lotA.id }).db; // FIFO A: 5@10 + 10@20 = 250
  db = receive(db, p.id, 4, 30, { date, lot_id: lotB.id }); // B: 4@30 = 120

  // FIFO -> average: A replays to 15 * 15 = 225 (-25 reval); B stays 120 (0 reval)
  db = write(db, 'product', p.id, { cost_method: 'average' });
  assert.equal(read(db, 'stock.lot', lotA.id).total_value, 225);
  assert.equal(read(db, 'stock.lot', lotA.id).cost, 15);
  assert.equal(read(db, 'stock.lot', lotB.id).total_value, 120);
  assert.equal(read(db, 'stock.lot', lotB.id).cost, 30);
  assert.equal(valuationReport(db)[p.id].value, 345);
  assertStockLedgerMatch(db, p.db, p.id);

  // Average -> FIFO: A rebuilds to 250 (+25 reval)
  db = write(db, 'product', p.id, { cost_method: 'fifo' });
  assert.equal(read(db, 'stock.lot', lotA.id).total_value, 250);
  assert.equal(valuationReport(db)[p.id].value, 370);
  assertStockLedgerMatch(db, p.db, p.id);
});

test('Transfers: two-lot delivery, partial delivery with backorder, customer return at delivered lot cost, vendor return', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'fifo', lot_valuated: true, cost: 0 });
  const partner = search(p.db, 'res.partner')[0].id;
  // Use PO receipts so prices differ per line
  const po = create(p.db, 'purchase.order', {
    partner_id: partner,
    order_line: [
      { product_id: p.id, qty: 5, price_unit: 10, tax: 0 },
      { product_id: p.id, qty: 5, price_unit: 20, tax: 0 },
    ],
  });
  let db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const poPick = search(db, 'stock.picking').find((pk) => pk.purchase_id === po.id);
  db = write(db, 'stock.picking', poPick.id, {
    move_ids: [
      { ...poPick.move_ids[0], lot_name: 'A', quantity: 5 },
      { ...poPick.move_ids[1], lot_name: 'B', quantity: 5 },
    ],
  });
  db = run(db, 'stock.picking', poPick.id, 'Validate');
  const lotA = lotByName(db, p.id, 'A');
  const lotB = lotByName(db, p.id, 'B');
  assert.equal(lotA.total_value, 50);
  assert.equal(lotB.total_value, 100);

  // Delivery with two lots on two lines, partial with backorder
  const del = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', partner_id: partner,
    move_ids: [
      { product_id: p.id, qty: 4, quantity: 2, lot_name: 'A' },
      { product_id: p.id, qty: 3, quantity: 3, lot_name: 'B' },
    ],
  });
  db = run(del.db, 'stock.picking', del.id, 'Validate', undefined, { backorder: true });
  const bo = search(db, 'stock.picking').find((pk) => pk.backorder_id === del.id);
  assert.ok(bo);
  assert.equal(bo.move_ids[0].qty, 2);
  assert.equal(lotByName(db, p.id, 'A').total_value, 30);
  assert.equal(lotByName(db, p.id, 'B').total_value, 40);

  // Customer return into original lot A at its delivered cost (10, not blended 16!)
  const retInit = returnPicking(db, read(db, 'stock.picking', del.id));
  const retPick = read(retInit.db, 'stock.picking', retInit.id);
  db = write(retInit.db, 'stock.picking', retPick.id, {
    move_ids: retPick.move_ids.map((m) => (m.lot_name === 'A' ? { ...m, quantity: 1 } : { ...m, quantity: 0 })),
  });
  db = run(db, 'stock.picking', retPick.id, 'Validate', undefined, { backorder: false });
  assert.equal(lotByName(db, p.id, 'A').total_value, 40);

  // Vendor return of 2 from lot B (cost 20 -> -40)
  const vRetInit = returnPicking(db, read(db, 'stock.picking', poPick.id));
  const vRetPick = read(vRetInit.db, 'stock.picking', vRetInit.id);
  db = write(vRetInit.db, 'stock.picking', vRetPick.id, {
    move_ids: vRetPick.move_ids.map((m) => (m.lot_name === 'B' ? { ...m, quantity: 2 } : { ...m, quantity: 0 })),
  });
  db = run(db, 'stock.picking', vRetPick.id, 'Validate', undefined, { backorder: false });
  assert.equal(lotByName(db, p.id, 'B').total_value, 0);
  assert.equal(lotByName(db, p.id, 'B').qty, 0);
  assertStockLedgerMatch(db, p.db, p.id);
});

test('Purchase receipt with bill price difference and landed cost on a receipt with two lots', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'average', lot_valuated: true, cost: 0, purchase_method: 'purchase' });
  const vendor = search(p.db, 'res.partner')[0].id;
  const po = create(p.db, 'purchase.order', {
    partner_id: vendor,
    order_line: [{ product_id: p.id, qty: 10, price_unit: 10, tax: 0 }],
  });
  let db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  // Post bill at price 12 before receipt
  const bill = run(db, 'purchase.order', po.id, 'Create Bill');
  const billRec = search(bill, 'account.move').find((m) => m.purchase_id === po.id);
  db = write(bill, 'account.move', billRec.id, {
    invoice_line_ids: billRec.invoice_line_ids.map((l) => ({ ...l, price_unit: 12 })),
  });
  db = run(db, 'account.move', billRec.id, 'Confirm');
  const pick = search(db, 'stock.picking').find((pk) => pk.purchase_id === po.id);
  db = write(db, 'stock.picking', pick.id, {
    move_ids: [
      { ...pick.move_ids[0], qty: 5, quantity: 5, lot_name: 'L1' },
      { ...pick.move_ids[0], qty: 5, quantity: 5, lot_name: 'L2' },
    ],
  });
  db = run(db, 'stock.picking', pick.id, 'Validate');
  assert.equal(lotByName(db, p.id, 'L1').total_value, 60);
  assert.equal(lotByName(db, p.id, 'L2').total_value, 60);

  // Landed cost of 30 on receipt with two lots (by quantity -> +15 each)
  const lc = create(db, 'stock.landed.cost', {
    name: 'Freight', picking_id: pick.id,
    cost_lines: [{ name: 'Freight', amount: 30, split_method: 'quantity' }],
  });
  db = applyLandedCost(lc.db, read(lc.db, 'stock.landed.cost', lc.id));
  assert.equal(lotByName(db, p.id, 'L1').total_value, 75);
  assert.equal(lotByName(db, p.id, 'L1').cost, 15);
  assert.equal(lotByName(db, p.id, 'L2').total_value, 75);
  assert.equal(lotByName(db, p.id, 'L2').cost, 15);
  assert.equal(read(db, 'product', p.id).cost, 15);
  assert.equal(layersOf(db, p.id).filter((l) => l.kind === 'landed').length, 2);
  assert.ok(layersOf(db, p.id).filter((l) => l.kind === 'landed').every((l) => l.lot_id));
  assertStockLedgerMatch(db, p.db, p.id);
});

test('Physical count up and down of one lot, and scrap of one lot', () => {
  const base = seed();
  const p = createTrackedProduct(base, { cost_method: 'average', lot_valuated: true, cost: 10 });
  const partner = search(p.db, 'res.partner')[0].id;
  const po1 = create(p.db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p.id, qty: 10, price_unit: 10, tax: 0 }] });
  let db = run(po1.db, 'purchase.order', po1.id, 'Confirm Order');
  const pk1 = search(db, 'stock.picking').find((pk) => pk.purchase_id === po1.id);
  db = run(write(db, 'stock.picking', pk1.id, { move_ids: [{ ...pk1.move_ids[0], lot_name: 'A' }] }), 'stock.picking', pk1.id, 'Validate');
  const po2 = create(db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p.id, qty: 10, price_unit: 20, tax: 0 }] });
  db = run(po2.db, 'purchase.order', po2.id, 'Confirm Order');
  const pk2 = search(db, 'stock.picking').find((pk) => pk.purchase_id === po2.id);
  db = run(write(db, 'stock.picking', pk2.id, { move_ids: [{ ...pk2.move_ids[0], lot_name: 'B' }] }), 'stock.picking', pk2.id, 'Validate');
  const lotA = lotByName(db, p.id, 'A');
  const lotB = lotByName(db, p.id, 'B');

  // Count lot A up from 10 to 12 (+2 at lot A's cost 10 = +20)
  const qA = search(db, 'stock.quant').find((q) => q.product_id === p.id && q.lot_id === lotA.id);
  db = applyInventory(write(db, 'stock.quant', qA.id, { inventory_quantity: 12 }), [qA.id], { date });
  assert.equal(read(db, 'stock.lot', lotA.id).total_value, 120);
  assert.equal(read(db, 'stock.lot', lotB.id).total_value, 200);

  // Count lot B down from 10 to 7 (-3 at lot B's cost 20 = -60)
  const qB = search(db, 'stock.quant').find((q) => q.product_id === p.id && q.lot_id === lotB.id);
  db = applyInventory(write(db, 'stock.quant', qB.id, { inventory_quantity: 7 }), [qB.id], { date });
  assert.equal(read(db, 'stock.lot', lotB.id).total_value, 140);

  // Scrap 2 of lot A (-20)
  const sc = create(db, 'stock.scrap', { product_id: p.id, scrap_qty: 2, lot_id: lotA.id, lot_name: 'A' });
  db = run(sc.db, 'stock.scrap', sc.id, 'Validate');
  assert.equal(read(db, 'stock.scrap', sc.id).scrap_value, 20);
  assert.equal(read(db, 'stock.lot', lotA.id).total_value, 100);
  assert.equal(valuationReport(db)[p.id].value, 240);
  assertStockLedgerMatch(db, p.db, p.id);
});

test('Production of a lot valued product and consumption of a lot valued component', () => {
  const base = seed();
  const comp = createTrackedProduct(base, { name: 'Comp', cost_method: 'average', lot_valuated: true, cost: 10 });
  const lotC1 = create(comp.db, 'stock.lot', { name: 'C1', product_id: comp.id, qty: 10 });
  const lotC2 = create(lotC1.db, 'stock.lot', { name: 'C2', product_id: comp.id, qty: 10 });
  let db = receive(lotC2.db, comp.id, 10, 10, { date, lot_id: lotC1.id });
  db = receive(db, comp.id, 10, 30, { date, lot_id: lotC2.id });

  const fin = createTrackedProduct(db, { name: 'Fin', cost_method: 'average', lot_valuated: true, cost: 0 });
  const bom = create(fin.db, 'mrp.bom', { name: 'Fin BoM', product_id: fin.id, product_qty: 1, components: [{ product_id: comp.id, qty: 2 }] });
  const wc = create(bom.db, 'mrp.workcenter', { name: 'WC1', costs_hour: 60 });
  const bomWithOp = write(wc.db, 'mrp.bom', bom.id, { operations: [{ name: 'Assemble', workcenter_id: wc.id, duration: 30 }] });
  const mo = create(bomWithOp, 'mrp.production', { product_id: fin.id, bom_id: bom.id, product_qty: 2, lot_name: 'FIN-1' });
  db = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  // Consume from C2 (cost 30 * 4 = 120)
  const moRec = read(db, 'mrp.production', mo.id);
  db = write(db, 'mrp.production', mo.id, {
    move_raw: moRec.move_raw.map((m) => ({ ...m, lot_id: lotC2.id, lot_name: 'C2', consumed: 4 })),
  });
  db = generateWorkorders(db, mo.id);
  const wo = search(db, 'mrp.workorder').find((w) => w.production_id === mo.id);
  const emp = search(db, 'hr.employee')[0]?.id ?? create(db, 'hr.employee', { name: 'Worker' }).id;
  db = startWorkorder(db, wo.id, { employeeId: emp, at: '2026-12-16T08:00:00Z' });
  db = finishWorkorder(db, wo.id, { at: '2026-12-16T08:30:00Z', qty: 2 }); // 30 min * 60/hr = 30
  db = run(db, 'mrp.production', mo.id, 'Produce');
  db = postOperationCost(db, mo.id);

  const finLot = lotByName(db, fin.id, 'FIN-1');
  assert.ok(finLot);
  assert.equal(finLot.total_value, 150); // 120 components + 30 operation
  assert.equal(finLot.cost, 75);
  assert.equal(read(db, 'stock.lot', lotC2.id).total_value, 180); // 300 - 120
  assert.equal(search(db, 'stock.quant').find((q) => q.lot_id === lotC2.id).quantity, 6);
  assertStockLedgerMatch(db, base, comp.id);
  assertStockLedgerMatch(db, base, fin.id);
});

test('Two companies sharing a lot valued product', () => {
  const base = seed();
  const c2 = createCompany(base, { name: 'Company 2' });
  const p = createTrackedProduct(c2.db, { name: 'Shared Lot Prod', company_id: null, cost_method: 'average', lot_valuated: true, cost: 10 });
  const lot1 = create(p.db, 'stock.lot', { name: 'L-SHARED', product_id: p.id, company_id: 1 });
  const lot2 = create(lot1.db, 'stock.lot', { name: 'L-SHARED', product_id: p.id, company_id: c2.id });
  let db = receive(lot2.db, p.id, 5, 10, { date, lot_id: lot1.id, company_id: 1 });
  db = receive(db, p.id, 5, 30, { date, lot_id: lot2.id, company_id: c2.id });

  assert.equal(read(db, 'stock.lot', lot1.id).total_value, 50);
  assert.equal(read(db, 'stock.lot', lot2.id).total_value, 150);
  assert.equal(valuationReport(db, { companyId: 1 })[p.id].value, 50);
  assert.equal(valuationReport(db, { companyId: c2.id })[p.id].value, 150);

  // Editing product cost revalues both companies in their own company
  db = write(db, 'product', p.id, { cost: 20 });
  assert.equal(read(db, 'stock.lot', lot1.id).total_value, 100);
  assert.equal(read(db, 'stock.lot', lot2.id).total_value, 100);
  assertStockLedgerMatch(db, c2.db, p.id, 1);
  assertStockLedgerMatch(db, c2.db, p.id, c2.id);
});

test('D1-D3: switching lot_valuated on/off, unlotted stock refusal, determinable and undeterminable old layers', () => {
  const base = seed();

  // D1: Refused while unlotted stock exists, naming the product
  const unlotted = createTrackedProduct(base, { name: 'Unlotted Lamp', lot_valuated: false, cost: 10 });
  let udb = receive(unlotted.db, unlotted.id, 5, 10, { date });
  assert.throws(() => write(udb, 'product', unlotted.id, { lot_valuated: true }), /Unlotted Lamp/);

  // D2 & D3 determinable: average, receive A@10, B@20, deliver 4 B (before switch = 240: 4*15 = 60 delivered), then switch ON -> A=100, B=120, diff=-20 (+20 A, -40 B)
  const partner = search(base, 'res.partner')[0].id;
  // Use POs for priced receipts
  const p2 = createTrackedProduct(base, { name: 'Switch PO Lamp', cost_method: 'average', lot_valuated: false, cost: 0 });
  const po1 = create(p2.db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p2.id, qty: 10, price_unit: 10, tax: 0 }] });
  let db = run(po1.db, 'purchase.order', po1.id, 'Confirm Order');
  const pk1 = search(db, 'stock.picking').find((pk) => pk.purchase_id === po1.id);
  db = run(write(db, 'stock.picking', pk1.id, { move_ids: [{ ...pk1.move_ids[0], lot_name: 'A' }] }), 'stock.picking', pk1.id, 'Validate');

  const po2 = create(db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: p2.id, qty: 10, price_unit: 20, tax: 0 }] });
  db = run(po2.db, 'purchase.order', po2.id, 'Confirm Order');
  const pk2 = search(db, 'stock.picking').find((pk) => pk.purchase_id === po2.id);
  db = run(write(db, 'stock.picking', pk2.id, { move_ids: [{ ...pk2.move_ids[0], lot_name: 'B' }] }), 'stock.picking', pk2.id, 'Validate');

  const del = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', partner_id: partner, move_ids: [{ product_id: p2.id, qty: 4, lot_name: 'B' }] });
  db = run(del.db, 'stock.picking', del.id, 'Validate');
  assert.equal(valuationReport(db)[p2.id].value, 240);

  db = write(db, 'product', p2.id, { lot_valuated: true });
  const switchOnLayers = layersOf(db, p2.id).filter((l) => l.description === 'Lot valuation enabled');
  // One layer posts the whole difference (240 -> 220); the lot layers only hold what each lot has.
  assert.deepEqual(switchOnLayers.map((l) => [l.lot_id ?? null, l.value]), [[null, -20], [lotByName(db, p2.id, 'A').id, 0], [lotByName(db, p2.id, 'B').id, 0]]);
  assert.equal(read(db, 'account.move', switchOnLayers[0].move_id).line_ids.find((l) => l.credit > 0).credit, 20);
  assert.ok(switchOnLayers.slice(1).every((l) => !l.move_id));
  assert.equal(lotByName(db, p2.id, 'A').total_value, 100);
  assert.equal(lotByName(db, p2.id, 'B').total_value, 120);
  assert.equal(valuationReport(db)[p2.id].value, 220);
  assert.equal(read(db, 'product', p2.id).cost, 13.75);
  assertStockLedgerMatch(db, p2.db, p2.id);

  // Switch OFF -> back to whole product history (240, +20 revaluation)
  db = write(db, 'product', p2.id, { lot_valuated: false });
  const switchOffLayer = layersOf(db, p2.id).find((l) => l.description === 'Lot valuation disabled');
  assert.equal(switchOffLayer.value, 20);
  assert.equal(read(db, 'account.move', switchOffLayer.move_id).line_ids.find((l) => l.debit > 0).debit, 20);
  assert.equal(valuationReport(db)[p2.id].value, 240);
  assert.equal(read(db, 'product', p2.id).cost, 15);
  assertStockLedgerMatch(db, p2.db, p2.id);

  // D3 undeterminable old layers: opening stock without picking, quants in lots A (6) and B (4) at total value 150 -> avg 15 -> A=90, B=60, diff=0
  const u = createTrackedProduct(base, { name: 'Undet Lamp', cost_method: 'average', lot_valuated: false, cost: 15 });
  const la = create(u.db, 'stock.lot', { name: 'A', product_id: u.id, qty: 6 });
  const lb = create(la.db, 'stock.lot', { name: 'B', product_id: u.id, qty: 4 });
  const loc = search(lb.db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1).id;
  let u2 = create(lb.db, 'stock.quant', { product_id: u.id, location_id: loc, lot_id: la.id, quantity: 6 }).db;
  u2 = create(u2, 'stock.quant', { product_id: u.id, location_id: loc, lot_id: lb.id, quantity: 4 }).db;
  u2 = write(u2, 'product', u.id, { qty_available: 10 });
  u2 = postOpeningStock(u2, date);
  u2 = write(u2, 'product', u.id, { lot_valuated: true });
  assert.equal(read(u2, 'stock.lot', la.id).total_value, 90);
  assert.equal(read(u2, 'stock.lot', lb.id).total_value, 60);
  assert.equal(valuationReport(u2)[u.id].value, 150);
  assertStockLedgerMatch(u2, u.db, u.id);

  // Standard switching on and off
  const std = createTrackedProduct(base, { name: 'Std Switch', cost_method: 'standard', lot_valuated: false, cost: 11 });
  const spo1 = create(std.db, 'purchase.order', { partner_id: partner, order_line: [{ product_id: std.id, qty: 5, price_unit: 9, tax: 0 }] });
  let sdb = run(spo1.db, 'purchase.order', spo1.id, 'Confirm Order');
  const spk1 = search(sdb, 'stock.picking').find((pk) => pk.purchase_id === spo1.id);
  sdb = run(write(sdb, 'stock.picking', spk1.id, { move_ids: [{ ...spk1.move_ids[0], lot_name: 'SA' }] }), 'stock.picking', spk1.id, 'Validate');
  sdb = write(sdb, 'product', std.id, { lot_valuated: true });
  assert.equal(lotByName(sdb, std.id, 'SA').cost, 11);
  assert.equal(lotByName(sdb, std.id, 'SA').total_value, 55);
  sdb = write(sdb, 'stock.lot', lotByName(sdb, std.id, 'SA').id, { cost: 20 });
  assert.equal(valuationReport(sdb)[std.id].value, 100);
  sdb = write(sdb, 'product', std.id, { lot_valuated: false });
  assert.equal(valuationReport(sdb)[std.id].value, 55);
  assert.equal(lotByName(sdb, std.id, 'SA').cost, 20); // Odoo keeps the lot's cost while it is not used
  assertStockLedgerMatch(sdb, std.db, std.id);
  sdb = write(sdb, 'product', std.id, { lot_valuated: true });
  assert.equal(valuationReport(sdb)[std.id].value, 100); // and values the lot at it again
  assertStockLedgerMatch(sdb, std.db, std.id);
});
