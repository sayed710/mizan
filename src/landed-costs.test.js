import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, unlink, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { accountId, journalItems } from './models/ledger.js';
import { applyLandedCost, cancelLandedCost, computeLandedCost } from './models/landed-costs.js';
import { applyDiff, diffDb } from './sync.js';

const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const balance = (db, code) => journalItems(db).filter((l) => l.account_id === accountId(db, code)).reduce((s, l) => s + l.debit - l.credit, 0);
const delta = (before, after, code) => Math.round((balance(after, code) - balance(before, code)) * 100) / 100;

test('A1: landed-costs module exports applyLandedCost (re-exported by routes.js) and cost_lines support product_id, apply_on_product_ids, onchange and By Current Cost label', async () => {
  const lcMod = await import('./models/landed-costs.js');
  const routesMod = await import('./models/routes.js');
  assert.equal(typeof lcMod.applyLandedCost, 'function');
  assert.equal(routesMod.applyLandedCost, lcMod.applyLandedCost);

  const def = models['stock.landed.cost'];
  const lineFields = def.fields.cost_lines.fields;
  assert.equal(lineFields.product_id.type, 'many2one');
  assert.equal(lineFields.product_id.relation, 'product');
  assert.equal(lineFields.apply_on_product_ids.type, 'many2many');
  assert.equal(lineFields.apply_on_product_ids.relation, 'product');
  assert.deepEqual(
    lineFields.split_method.options,
    [['quantity', 'By Quantity'], ['equal', 'Equal'], ['value', 'By Current Cost'], ['weight', 'By Weight'], ['volume', 'By Volume']],
  );

  let db = seed();
  const expAcc = db.records['account.account'].find((a) => a.code === '610000');
  let goodA, goodB, goodC, serviceDefault, notLcService;
  ({ db, id: goodA } = create(db, 'product', { name: 'Good A', type: 'goods', cost: 10, qty_available: 0 }));
  ({ db, id: goodB } = create(db, 'product', { name: 'Good B', type: 'goods', cost: 20, qty_available: 0 }));
  ({ db, id: goodC } = create(db, 'product', { name: 'Good C', type: 'goods', cost: 30, qty_available: 0 }));
  ({ db, id: serviceDefault } = create(db, 'product', {
    name: 'Freight Default', type: 'service', landed_cost_ok: true, cost: 45, property_account_expense_id: expAcc.id,
  }));
  ({ db, id: notLcService } = create(db, 'product', { name: 'Regular Service', type: 'service', landed_cost_ok: false, cost: 10 }));

  assert.equal(lineFields.product_id.domain(read(db, 'product', serviceDefault), { company_id: 1 }, db), true);
  assert.equal(lineFields.product_id.domain(read(db, 'product', notLcService), { company_id: 1 }, db), false);

  let r1;
  ({ db, id: r1 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: goodA, qty: 2 }, { product_id: goodB, qty: 3 }] }));
  db = run(db, 'stock.picking', r1, 'Validate');

  const { db: db2, id: lcId } = create(db, 'stock.landed.cost', { name: 'LC Test', picking_id: r1, company_id: 1 });
  const lc = read(db2, 'stock.landed.cost', lcId);
  assert.equal(lineFields.apply_on_product_ids.domain(read(db2, 'product', goodA), { ...lc, parent_picking_id: lc.picking_id }, db2), true);
  assert.equal(lineFields.apply_on_product_ids.domain(read(db2, 'product', goodC), { ...lc, parent_picking_id: lc.picking_id }, db2), false);

  const onchange = def.fields.cost_lines.onchange;
  let line = onchange({ product_id: serviceDefault }, 'product_id', db2, lc);
  assert.equal(line.name, 'Freight Default');
  assert.equal(line.split_method, 'equal');
  assert.equal(line.amount, 45);
  assert.equal(line.account_id, expAcc.id);

  // Subsequent user edits stay
  line = onchange({ ...line, amount: 120 }, 'amount', db2, lc);
  line = onchange({ ...line, name: 'Custom Freight' }, 'name', db2, lc);
  line = onchange({ ...line, split_method: 'quantity' }, 'split_method', db2, lc);
  assert.equal(line.amount, 120);
  assert.equal(line.name, 'Custom Freight');
  assert.equal(line.split_method, 'quantity');
});

test('A2: product landed cost fields hideWhen landed_cost_ok is false and Create Landed Costs bill button uses them', () => {
  const pFields = models.product.fields;
  assert.equal(pFields.split_method_landed_cost.label, 'Default Split Method');
  assert.equal(pFields.landed_cost_on_product_ids.label, 'Apply Landed Cost On');

  let db = seed();
  const expAcc = db.records['account.account'].find((a) => a.code === '610000');
  let goodA, goodB, service;
  ({ db, id: goodA } = create(db, 'product', { name: 'Good A', type: 'goods', cost: 10, qty_available: 0 }));
  ({ db, id: goodB } = create(db, 'product', { name: 'Good B', type: 'goods', cost: 20, qty_available: 0 }));
  ({ db, id: service } = create(db, 'product', {
    name: 'Freight Service', type: 'service', landed_cost_ok: true, cost: 50, property_account_expense_id: expAcc.id,
    split_method_landed_cost: 'weight', landed_cost_on_product_ids: [goodA],
  }));

  const servRec = read(db, 'product', service);
  const regularRec = read(db, 'product', goodA);
  assert.equal(pFields.split_method_landed_cost.hideWhen(regularRec), true);
  assert.equal(pFields.split_method_landed_cost.hideWhen(servRec), false);
  assert.equal(pFields.landed_cost_on_product_ids.hideWhen(regularRec), true);
  assert.equal(pFields.landed_cost_on_product_ids.hideWhen(servRec), false);
  assert.equal(pFields.landed_cost_on_product_ids.domain(regularRec, servRec, db), true);
  assert.equal(pFields.landed_cost_on_product_ids.domain(servRec, servRec, db), false);

  // Cost line onchange picks up product default split method and Apply On filtered to transfer
  let r1;
  ({ db, id: r1 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: goodA, qty: 2 }, { product_id: goodB, qty: 3 }] }));
  db = run(db, 'stock.picking', r1, 'Validate');
  const { db: db2, id: lcId } = create(db, 'stock.landed.cost', { name: 'LC A2', picking_id: r1, company_id: 1 });
  const line = models['stock.landed.cost'].fields.cost_lines.onchange({ product_id: service }, 'product_id', db2, read(db2, 'stock.landed.cost', lcId));
  assert.equal(line.split_method, 'weight');
  assert.deepEqual(line.apply_on_product_ids, [goodA]);

  // Create Landed Costs on a posted vendor bill uses split_method_landed_cost and landed_cost_on_product_ids
  let bill;
  ({ db, id: bill } = create(db, 'account.move', {
    move_type: 'in_invoice', partner_id: 2,
    invoice_line_ids: [{ product_id: service, account_id: expAcc.id, qty: 1, price_unit: 75, tax: 0 }],
  }));
  db = run(db, 'account.move', bill, 'Confirm');
  db = run(db, 'account.move', bill, 'Create Landed Costs');
  const createdLc = db.records['stock.landed.cost'].find((lc) => lc.bill_id === bill);
  assert.equal(createdLc.cost_lines[0].product_id, service);
  assert.equal(createdLc.cost_lines[0].split_method, 'weight');
  assert.deepEqual(createdLc.cost_lines[0].apply_on_product_ids, [goodA]);
});

test('A3: Compute fills valuation_adjustment_lines, handles zero-total fallback to equal, rounding rest, lot-valued split, Apply On, and editable additional cost', () => {
  let db = seed();
  let goodA, goodB, lotProd, r1, r2;
  ({ db, id: goodA } = create(db, 'product', { name: 'A3 Good A', type: 'goods', cost: 10, weight: 0, volume: 0, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: goodB } = create(db, 'product', { name: 'A3 Good B', type: 'goods', cost: 20, weight: 0, volume: 0, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: lotProd } = create(db, 'product', { name: 'A3 Lot Prod', type: 'goods', tracking: 'lot', lot_valuated: true, cost: 15, weight: 2, volume: 1, cost_method: 'average', valuation: 'real_time', qty_available: 0 }));

  ({ db, id: r1 } = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready',
    move_ids: [{ product_id: goodA, qty: 2 }, { product_id: goodB, qty: 3 }],
  }));
  db = run(db, 'stock.picking', r1, 'Validate');

  ({ db, id: r2 } = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready',
    move_ids: [
      { product_id: lotProd, qty: 4, lot_name: 'L1' },
      { product_id: lotProd, qty: 6, lot_name: 'L2' },
    ],
  }));
  db = run(db, 'stock.picking', r2, 'Validate');

  // Cost 1: weight split with total weight=0 on A & B (Apply On A & B) -> falls back to equal!
  // Cost 2: Apply On lotProd only, 100 by quantity (4 vs 6 -> 40 and 60)
  // Cost 3: 10 equal across A, B, L1, L2 -> rounding rest on one line, sum = 10
  let lcId;
  ({ db, id: lcId } = create(db, 'stock.landed.cost', {
    name: 'LC A3',
    picking_ids: [r1, r2],
    cost_lines: [
      { name: 'Zero weight freight', amount: 10, split_method: 'weight', apply_on_product_ids: [goodA, goodB] },
      { name: 'Lot only duty', amount: 100, split_method: 'quantity', apply_on_product_ids: [lotProd] },
      { name: 'General handling', amount: 10, split_method: 'equal' },
    ],
  }));

  db = run(db, 'stock.landed.cost', lcId, 'Compute');
  const lc = read(db, 'stock.landed.cost', lcId);
  const adj = lc.valuation_adjustment_lines;
  assert.equal(adj.length, 8); // 2 + 2 + 4

  // Cost 0: 10 split equally between goodA (former 20) and goodB (former 60)
  const c0 = adj.filter((l) => l.cost_line_index === 0);
  assert.deepEqual(c0.map((l) => [l.product_id, l.former_cost, l.additional_landed_cost, l.final_cost]), [
    [goodA, 20, 5, 25],
    [goodB, 60, 5, 65],
  ]);

  // Cost 1: 100 split by quantity on lotProd L1 (4) and L2 (6)
  const c1 = adj.filter((l) => l.cost_line_index === 1);
  assert.equal(c1.length, 2);
  assert.ok(c1.every((l) => l.lot_id));
  assert.deepEqual(c1.map((l) => [l.quantity, l.former_cost, l.additional_landed_cost, l.final_cost]), [
    [4, 60, 40, 100],
    [6, 90, 60, 150],
  ]);

  // Cost 2: 10 split equally across 4 lines -> adds up to exactly 10
  const c2 = adj.filter((l) => l.cost_line_index === 2);
  assert.equal(c2.length, 4);
  assert.equal(c2.reduce((s, l) => s + l.additional_landed_cost, 0), 10);

  // Additional cost is editable in draft and updates final_cost
  const editedAdj = adj.map((l, idx) => (idx === 0 ? { ...l, additional_landed_cost: 7 } : idx === 1 ? { ...l, additional_landed_cost: 3 } : l));
  db = write(db, 'stock.landed.cost', lcId, { valuation_adjustment_lines: editedAdj });
  const afterEdit = read(db, 'stock.landed.cost', lcId);
  assert.equal(afterEdit.valuation_adjustment_lines[0].additional_landed_cost, 7);
  assert.equal(afterEdit.valuation_adjustment_lines[0].final_cost, 27);
  assert.equal(afterEdit.valuation_adjustment_lines[1].final_cost, 63);
});

test('A4: Validate computes when empty, uses edited adjustment lines (including lot-valued), and refuses mismatched/stale lines', () => {
  let db = seed();
  let goodA, goodB, lotProd, r1, r2, r3;
  ({ db, id: goodA } = create(db, 'product', { name: 'A4 Good A', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: goodB } = create(db, 'product', { name: 'A4 Good B', type: 'goods', cost: 20, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: lotProd } = create(db, 'product', { name: 'A4 Lot', type: 'goods', tracking: 'lot', lot_valuated: true, cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0 }));

  ({ db, id: r1 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: goodA, qty: 2 }, { product_id: goodB, qty: 2 }] }));
  db = run(db, 'stock.picking', r1, 'Validate');
  ({ db, id: r2 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: goodA, qty: 1 }] }));
  db = run(db, 'stock.picking', r2, 'Validate');
  ({ db, id: r3 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: lotProd, qty: 5, lot_name: 'L1' }, { product_id: lotProd, qty: 5, lot_name: 'L2' }] }));
  db = run(db, 'stock.picking', r3, 'Validate');

  // 1. Validate with no lines computes automatically
  let lcAuto;
  ({ db, id: lcAuto } = create(db, 'stock.landed.cost', { name: 'LC Auto', picking_id: r2, cost_lines: [{ name: 'Freight', amount: 15, split_method: 'equal' }] }));
  db = run(db, 'stock.landed.cost', lcAuto, 'Validate');
  assert.equal(read(db, 'stock.landed.cost', lcAuto).valuation_adjustment_lines.length, 1);
  assert.equal(read(db, 'stock.landed.cost', lcAuto).valuation_adjustment_lines[0].additional_landed_cost, 15);
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.picking_id === r2 && l.kind === 'in').remaining_value, 25);

  // 2. Edited adjustment lines are respected (70/30 instead of 50/50)
  let lcEdited;
  ({ db, id: lcEdited } = create(db, 'stock.landed.cost', { name: 'LC Edited', picking_id: r1, cost_lines: [{ name: 'Freight', amount: 100, split_method: 'equal' }] }));
  db = run(db, 'stock.landed.cost', lcEdited, 'Compute');
  const lines = read(db, 'stock.landed.cost', lcEdited).valuation_adjustment_lines;
  const edited = lines.map((l) => ({ ...l, additional_landed_cost: l.product_id === goodA ? 70 : 30 }));
  db = write(db, 'stock.landed.cost', lcEdited, { valuation_adjustment_lines: edited });

  // Refuses when adjustment lines do not add up to cost line
  const badSum = write(db, 'stock.landed.cost', lcEdited, { valuation_adjustment_lines: lines.map((l) => ({ ...l, additional_landed_cost: 60 })) });
  assert.throws(() => run(badSum, 'stock.landed.cost', lcEdited, 'Validate'), /Cost and adjustments lines do not match\. You should maybe recompute the landed costs\./);

  // Refuses when cost line amount changed after Compute
  const changedCost = write(db, 'stock.landed.cost', lcEdited, { cost_lines: [{ name: 'Freight', amount: 120, split_method: 'equal' }] });
  assert.throws(() => run(changedCost, 'stock.landed.cost', lcEdited, 'Validate'), /Cost and adjustments lines do not match\. You should maybe recompute the landed costs\./);

  // Refuses when transfer changed or another transfer added after Compute
  const swappedTransfer = write(db, 'stock.landed.cost', lcEdited, { picking_id: r2 });
  assert.throws(() => run(swappedTransfer, 'stock.landed.cost', lcEdited, 'Validate'), /Cost and adjustments lines do not match\. You should maybe recompute the landed costs\./);
  const addedTransfer = write(db, 'stock.landed.cost', lcEdited, { picking_id: null, picking_ids: [r1, r2] });
  assert.throws(() => run(addedTransfer, 'stock.landed.cost', lcEdited, 'Validate'), /Cost and adjustments lines do not match\. You should maybe recompute the landed costs\./);

  // Refuses when apply_on_product_ids changed after Compute
  const changedApply = write(db, 'stock.landed.cost', lcEdited, { cost_lines: [{ name: 'Freight', amount: 100, split_method: 'equal', apply_on_product_ids: [goodA] }] });
  assert.throws(() => run(changedApply, 'stock.landed.cost', lcEdited, 'Validate'), /Cost and adjustments lines do not match\. You should maybe recompute the landed costs\./);

  // Now validate the valid edited lines: A gets 70 (20+70=90), B gets 30 (40+30=70)
  db = run(db, 'stock.landed.cost', lcEdited, 'Validate');
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.picking_id === r1 && l.product_id === goodA && l.kind === 'in').remaining_value, 90);
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.picking_id === r1 && l.product_id === goodB && l.kind === 'in').remaining_value, 70);

  // 3. Edited lot-valued adjustment lines are respected per lot
  let lcLot;
  ({ db, id: lcLot } = create(db, 'stock.landed.cost', { name: 'LC Lot', picking_id: r3, cost_lines: [{ name: 'Duty', amount: 30, split_method: 'equal' }] }));
  db = run(db, 'stock.landed.cost', lcLot, 'Compute');
  const lotAdj = read(db, 'stock.landed.cost', lcLot).valuation_adjustment_lines;
  const lot1 = search(db, 'stock.lot').find((l) => l.product_id === lotProd && l.name === 'L1');
  const lot2 = search(db, 'stock.lot').find((l) => l.product_id === lotProd && l.name === 'L2');
  const editedLotAdj = lotAdj.map((l) => ({ ...l, additional_landed_cost: l.lot_id === lot1.id ? 20 : 10 }));
  db = write(db, 'stock.landed.cost', lcLot, { valuation_adjustment_lines: editedLotAdj });
  db = run(db, 'stock.landed.cost', lcLot, 'Validate');
  assert.equal(read(db, 'stock.lot', lot1.id).cost, 14); // (50 + 20) / 5
  assert.equal(read(db, 'stock.lot', lot2.id).cost, 12); // (50 + 10) / 5
  assert.equal(read(db, 'product', lotProd).cost, 13);   // (100 + 30) / 10
});

test('A5: Negative costs reverse validated landed costs; refuses negative layer/stock value and fully returned receipts', () => {
  let db = seed();
  let prod, r1, r2;
  ({ db, id: prod } = create(db, 'product', { name: 'A5 Avg', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: r1 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod, qty: 10 }] }));
  db = run(db, 'stock.picking', r1, 'Validate');
  const baseDb = db;

  let lc1, lcRev, lcTooNeg;
  ({ db, id: lc1 } = create(db, 'stock.landed.cost', { name: 'LC Plus', picking_id: r1, cost_lines: [{ name: 'Freight', amount: 100 }] }));
  db = run(db, 'stock.landed.cost', lc1, 'Validate');
  assert.equal(read(db, 'product', prod).cost, 20);
  assert.equal(delta(baseDb, db, '110100'), 100);

  // Too large negative cost would make layer/stock value negative
  ({ db, id: lcTooNeg } = create(db, 'stock.landed.cost', { name: 'LC Too Neg', picking_id: r1, cost_lines: [{ name: 'Reversal', amount: -250 }] }));
  assert.throws(() => run(db, 'stock.landed.cost', lcTooNeg, 'Validate'), /negative/i);

  // Exact reversal (-100) brings stock value, unit cost, and accounts back
  ({ db, id: lcRev } = create(db, 'stock.landed.cost', { name: 'LC Rev', picking_id: r1, cost_lines: [{ name: 'Reversal', amount: -100 }] }));
  db = run(db, 'stock.landed.cost', lcRev, 'Validate');
  assert.equal(read(db, 'product', prod).cost, 10);
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.picking_id === r1 && l.kind === 'in').remaining_value, 100);
  assert.equal(delta(baseDb, db, '110100'), 0);
  assert.equal(delta(baseDb, db, '211000'), 0);

  // Fully returned receipt is refused
  ({ db, id: r2 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod, qty: 4 }] }));
  db = run(db, 'stock.picking', r2, 'Validate');
  db = run(db, 'stock.picking', r2, 'Return');
  const ret = search(db, 'stock.picking').find((p) => p.return_of === r2);
  db = run(db, 'stock.picking', ret.id, 'Return All');
  db = run(db, 'stock.picking', ret.id, 'Mark as Todo');
  db = run(db, 'stock.picking', ret.id, 'Validate');
  let lcRet;
  ({ db, id: lcRet } = create(db, 'stock.landed.cost', { name: 'LC Returned', picking_id: r2, cost_lines: [{ name: 'Freight', amount: 20 }] }));
  assert.throws(() => run(db, 'stock.landed.cost', lcRet, 'Validate'), /fully returned/i);
});

test('A6: Cancel state, Cancel button rules, cancelled cannot be validated/edited, delete allowed for draft and cancelled', () => {
  let db = seed();
  let prod, r1, lc1, lc2;
  ({ db, id: prod } = create(db, 'product', { name: 'A6 Prod', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: r1 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod, qty: 2 }] }));
  db = run(db, 'stock.picking', r1, 'Validate');

  ({ db, id: lc1 } = create(db, 'stock.landed.cost', { name: 'LC Draft', picking_id: r1, cost_lines: [{ name: 'Freight', amount: 10 }] }));
  db = run(db, 'stock.landed.cost', lc1, 'Cancel');
  assert.equal(read(db, 'stock.landed.cost', lc1).state, 'cancel');
  assert.throws(() => run(db, 'stock.landed.cost', lc1, 'Validate'), /not available/i);
  assert.throws(() => applyLandedCost(db, read(db, 'stock.landed.cost', lc1)), /cancelled/i);
  assert.throws(() => run(db, 'stock.landed.cost', lc1, 'Compute'), /not available/i);
  assert.throws(() => computeLandedCost(db, read(db, 'stock.landed.cost', lc1)), /draft/i);
  assert.throws(() => write(db, 'stock.landed.cost', lc1, { cost_lines: [{ name: 'Other', amount: 20 }] }), /cancelled/i);
  // Cancelled can be deleted
  const afterDelCancel = unlink(db, 'stock.landed.cost', [lc1]);
  assert.equal(read(afterDelCancel, 'stock.landed.cost', lc1), undefined);

  // Validated cannot be cancelled (exact message) and cannot be deleted
  ({ db, id: lc2 } = create(db, 'stock.landed.cost', { name: 'LC Done', picking_id: r1, cost_lines: [{ name: 'Freight', amount: 10 }] }));
  db = run(db, 'stock.landed.cost', lc2, 'Validate');
  assert.throws(
    () => cancelLandedCost(db, read(db, 'stock.landed.cost', lc2)),
    /Validated landed costs cannot be cancelled, but you could create negative landed costs to reverse them/,
  );
  assert.throws(() => write(db, 'stock.landed.cost', lc2, { state: 'cancel' }), /Validated landed costs cannot be cancelled/);
  assert.throws(() => unlink(db, 'stock.landed.cost', [lc2]), /cannot be deleted/i);
});

test('A7: Sequence LC/<year>/0001 per company, lc_journal_id default, entry links, bill link, and Transfers counter', () => {
  let db = seed();
  const c2 = create(db, 'res.company', { name: 'Company 2', currency_id: 1 });
  db = c2.db;
  const lcJournal1 = create(db, 'account.journal', { name: 'LC Journal 1', code: 'LCJ1', type: 'general', company_id: 1 });
  db = lcJournal1.db;
  const lcJournal2 = create(db, 'account.journal', { name: 'LC Journal 2', code: 'LCJ2', type: 'general', company_id: c2.id });
  db = lcJournal2.db;
  const saleJournal1 = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === 1);

  // lc_journal_id validation on company
  assert.throws(() => write(db, 'res.company', 1, { lc_journal_id: saleJournal1.id }), /general/i);
  assert.throws(() => write(db, 'res.company', 1, { lc_journal_id: lcJournal2.id }), /company/i);
  db = write(db, 'res.company', 1, { lc_journal_id: lcJournal1.id });

  const year = new Date().toISOString().slice(0, 4);
  let prod, r1, lc1, lc2, lcNamed, lcC2;
  ({ db, id: prod } = create(db, 'product', { name: 'A7 Prod', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 }));
  ({ db, id: r1 } = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod, qty: 2 }] }));
  db = run(db, 'stock.picking', r1, 'Validate');

  // Empty name gets LC/<year>/0001 and defaults journal from lc_journal_id
  ({ db, id: lc1 } = create(db, 'stock.landed.cost', { picking_id: r1, cost_lines: [{ name: 'Freight', amount: 10 }] }));
  assert.equal(read(db, 'stock.landed.cost', lc1).name, `LC/${year}/0001`);
  assert.equal(read(db, 'stock.landed.cost', lc1).journal_id, lcJournal1.id);

  // Next empty name gets LC/<year>/0002; explicit name stays
  ({ db, id: lcNamed } = create(db, 'stock.landed.cost', { name: 'BILL/2026/00001', picking_id: r1, cost_lines: [{ name: 'Freight', amount: 5 }] }));
  assert.equal(read(db, 'stock.landed.cost', lcNamed).name, 'BILL/2026/00001');
  ({ db, id: lc2 } = create(db, 'stock.landed.cost', { name: '', picking_id: r1, cost_lines: [{ name: 'Freight', amount: 5 }] }));
  assert.equal(read(db, 'stock.landed.cost', lc2).name, `LC/${year}/0002`);

  // Company 2 starts its own sequence LC/<year>/0001
  ({ db, id: lcC2 } = create(db, 'stock.landed.cost', { company_id: c2.id }));
  assert.equal(read(db, 'stock.landed.cost', lcC2).name, `LC/${year}/0001`);

  // Validate lc1: posts to lcJournal1 and records account_move_ids
  db = run(db, 'stock.landed.cost', lc1, 'Validate');
  const postedLc1 = read(db, 'stock.landed.cost', lc1);
  assert.equal(postedLc1.account_move_ids.length, 1);
  const postedMove = read(db, 'account.move', postedLc1.account_move_ids[0]);
  assert.equal(postedMove.journal_id, lcJournal1.id);

  // Smart buttons include Transfers counter and Journal Entries
  const smart = models['stock.landed.cost'].form.smart;
  const transfersSmart = smart.find((s) => s.label === 'Transfers');
  assert.ok(transfersSmart);
  assert.deepEqual(transfersSmart.ids(db, postedLc1), [r1]);
  const entriesSmart = smart.find((s) => s.label === 'Journal Entries');
  assert.ok(entriesSmart);
  assert.equal(entriesSmart.value(db, postedLc1), 1);
});

test('a client may validate landed costs, and the server refuses values, lines or entries it does not compute itself', () => {
  const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false, author: 'Clerk' });
  const patch = (db, model, id, change) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? change(r) : r)) } });
  const prod = create(seed(), 'product', { name: 'Sync LC', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0 });
  const rec = create(prod.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod.id, qty: 10, quantity: 10 }] });
  const base = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const lc = create(base, 'stock.landed.cost', { picking_ids: [rec.id], cost_lines: [{ name: 'Freight', amount: 50, split_method: 'equal' }] });
  const done = run(run(lc.db, 'stock.landed.cost', lc.id, 'Compute'), 'stock.landed.cost', lc.id, 'Validate');
  const synced = sync(base, done);
  assert.equal(read(synced, 'stock.landed.cost', lc.id).state, 'done');
  assert.equal(read(synced, 'product', prod.id).cost, 15);

  const layer = done.records['stock.valuation.layer'].find((l) => l.kind === 'landed' && l.product_id === prod.id);
  assert.throws(() => sync(base, patch(done, 'stock.valuation.layer', layer.id, (l) => ({ ...l, value: 500 }))), /does not match/);
  assert.throws(() => sync(base, patch(done, 'stock.landed.cost', lc.id, (r) => ({ ...r, valuation_adjustment_lines: r.valuation_adjustment_lines.map((l) => ({ ...l, additional_landed_cost: 5 })) }))), /does not match/);
  assert.throws(() => sync(base, patch(done, 'stock.landed.cost', lc.id, (r) => ({ ...r, account_move_ids: [] }))), /does not match/);
  // Posted without booking anything.
  assert.throws(() => sync(base, patch(lc.db, 'stock.landed.cost', lc.id, (r) => ({ ...r, state: 'done' }))), /does not match/);
  // Receipt and landed cost validated offline and sent together.
  assert.equal(read(sync(rec.db, done), 'product', prod.id).cost, 15);
});

test('synced landed costs: each company keeps its own numbers, the typed date obeys the lock dates, and entries go to general journals only', () => {
  const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false, author: 'Clerk' });
  const c2 = create(seed(), 'res.company', { name: 'Company 2', currency_id: 1 });
  const year = new Date().toISOString().slice(0, 4);
  const mine = create(c2.db, 'stock.landed.cost', {});
  const both = create(sync(c2.db, mine.db), 'stock.landed.cost', { company_id: c2.id });
  const names = (db) => search(db, 'stock.landed.cost').map((r) => [r.company_id ?? 1, r.name]);
  assert.deepEqual(names(applyDiff(sync(c2.db, mine.db), diffDb(sync(c2.db, mine.db), both.db), { isAdmin: true })), [[1, `LC/${year}/0001`], [c2.id, `LC/${year}/0001`]]);
  // Two clients of one company that took the same number: the second gets the next one.
  const other = create(c2.db, 'stock.landed.cost', { date: `${year}-01-05` });
  const second = { ...other.db, records: { ...other.db.records, 'stock.landed.cost': other.db.records['stock.landed.cost'].map((r) => ({ ...r, id: r.id + 1 })) } };
  assert.deepEqual(names(applyDiff(sync(c2.db, mine.db), diffDb(c2.db, second), { isAdmin: true })).map(([, n]) => n), [`LC/${year}/0001`, `LC/${year}/0002`]);

  const sale = search(c2.db, 'account.journal').find((j) => j.type === 'sale');
  assert.throws(() => write(mine.db, 'stock.landed.cost', mine.id, { journal_id: sale.id }), /general journal/);

  const prod = create(seed(), 'product', { name: 'Dated LC', type: 'goods', cost: 10, cost_method: 'average', valuation: 'real_time', qty_available: 0 });
  const rec = create(prod.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod.id, qty: 10, quantity: 10 }] });
  const base = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const back = `${Number(year) - 1}-06-15`;
  const lc = create(base, 'stock.landed.cost', { date: back, picking_ids: [rec.id], cost_lines: [{ name: 'Freight', amount: 50, split_method: 'equal' }] });
  const done = run(lc.db, 'stock.landed.cost', lc.id, 'Validate');
  assert.equal(read(sync(base, done), 'product', prod.id).cost, 15); // a late freight bill dated in an open period
  const locked = write(base, 'res.company', search(base, 'res.company')[0].id, { hard_lock_date: `${Number(year) - 1}-12-31` });
  assert.throws(() => applyDiff(locked, diffDb(base, done), { isAdmin: false, author: 'Clerk' }), /does not match/); // the server cannot book it on that date
});

test('a periodic receipt can be corrected below an older landed cost that kept no adjustment lines', () => {
  const prod = create(seed(), 'product', { name: 'Old periodic', type: 'goods', cost: 10, cost_method: 'average', valuation: 'manual_periodic', qty_available: 0 });
  const rec = create(prod.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: prod.id, qty: 10, quantity: 10 }] });
  let db = run(rec.db, 'stock.picking', rec.id, 'Validate');
  const landed = (amount) => create(db, 'stock.landed.cost', { picking_ids: [rec.id], cost_lines: [{ name: 'Freight', amount, split_method: 'equal' }] });
  const old = landed(100);
  db = run(old.db, 'stock.landed.cost', old.id, 'Validate');
  db = { ...db, records: { ...db.records, 'stock.landed.cost': db.records['stock.landed.cost'].map(({ valuation_adjustment_lines: _l, ...r }) => r) } };
  const fix = landed(-150);
  assert.equal(read(run(fix.db, 'stock.landed.cost', fix.id, 'Validate'), 'stock.landed.cost', fix.id).state, 'done');
  const tooMuch = landed(-250);
  assert.throws(() => run(tooMuch.db, 'stock.landed.cost', tooMuch.id, 'Validate'), /negative/);
});
