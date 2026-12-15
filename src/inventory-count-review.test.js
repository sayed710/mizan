import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { apps, models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';
import { actionRecords } from './companyView.js';
import {
  applyInventory,
  INVENTORY_CONFLICT,
  quantityUpdateQuant,
  updateProductQuantity,
} from './models/quant.js';
import { receive, startCount, valuationAccountingComparison, valuationReport } from './models/valuation.js';

const wizardDefaults = (spec) => Object.fromEntries(spec.fields.map((f) => [f.name, f.default ?? (f.type === 'many2many' || f.type === 'one2many' ? [] : null)]));

const date = today();
const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false });
const quantModel = models['stock.quant'];
const listAction = (label) => quantModel.listActions.find((a) => a.label === label);
const formButton = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const inventoryCountsLeaf = apps.find((a) => a.id === 'inventory').menus
  .flatMap((m) => m.children ?? [m])
  .find((m) => m.key === 'inventory-counts');

function setup({ tracking = 'none', valuation } = {}) {
  const p = create(seed(), 'product', { name: 'Review widget', type: 'goods', cost: 10, qty_available: 0, tracking, ...(valuation ? { valuation } : {}) });
  const a = create(p.db, 'stock.location', { name: 'Shelf A' });
  const b = create(a.db, 'stock.location', { name: 'Shelf B' });
  return { db: b.db, product: p.id, a: a.id, b: b.id };
}

function transfer(db, product, qty, type, source, dest, lot_name = '', transferDate = date) {
  const p = create(db, 'stock.picking', {
    picking_type: type,
    state: 'ready',
    location_id: source,
    location_dest_id: dest,
    move_ids: [{ product_id: product, qty, lot_name }],
  });
  return formButton('stock.picking', 'Validate').run(p.db, read(p.db, 'stock.picking', p.id), undefined, { date: transferDate }).db;
}

const quantAt = (db, product, location) => search(db, 'stock.quant').find((q) => q.product_id === product && q.location_id === location);
const lastLayer = (db, product) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === product).at(-1);
const lock = (db, at) => write({ ...db, records: { ...db.records, 'account.bank.statement.line': [] }, settings: { ...db.settings, lock_date: at } }, 'res.company', 1, { lock_date: at });

test('Finding 1: Update Quantity defaults to the active company quant quantity and does not inflate cross-company stock', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 5, 'incoming', null, a);
  const branch = createCompany(db, { name: 'Branch Co' });
  const branchLoc = create(branch.db, 'stock.location', { name: 'Branch Stock', company_id: branch.id });
  db = { ...branchLoc.db, settings: { ...branchLoc.db.settings, current_company_id: branch.id } };
  setActiveCompany(branch.id);
  try {
    db = transfer(db, product, 3, 'incoming', null, branchLoc.id);
    assert.equal(read(db, 'product', product).qty_available, 8);
    let seenDefault;
    globalThis.prompt = (_msg, def) => {
      seenDefault = def;
      return def;
    };
    let next;
    try {
      next = formButton('product', 'Update Quantity').run(db, read(db, 'product', product)).db;
    } finally {
      delete globalThis.prompt;
    }
    assert.equal(seenDefault, '3');
    assert.equal(read(next, 'stock.quant', quantAt(next, product, branchLoc.id).id).quantity, 3);
    assert.equal(read(next, 'product', product).qty_available, 8);
    assert.equal(next.records['stock.quant'].find((q) => q.company_id === 1 && q.location_id === a && q.product_id === product).quantity, 5);

    // A company with no stock yet also defaults to 0 instead of the other company's total.
    const emptyCo = createCompany(next, { name: 'Empty Co' });
    const emptyLoc = create(emptyCo.db, 'stock.location', { name: 'Empty Stock', company_id: emptyCo.id });
    db = { ...emptyLoc.db, settings: { ...emptyLoc.db.settings, current_company_id: emptyCo.id } };
    setActiveCompany(emptyCo.id);
    let zeroDefault;
    globalThis.prompt = (_msg, def) => {
      zeroDefault = def;
      return def;
    };
    try {
      next = formButton('product', 'Update Quantity').run(db, read(db, 'product', product)).db;
    } finally {
      delete globalThis.prompt;
    }
    assert.equal(zeroDefault, '0');
    assert.equal(read(next, 'product', product).qty_available, 8);
  } finally {
    setActiveCompany(null);
  }
});

test('Finding 2: Update Quantity routes pending counts to Physical Inventory and preserves count & conflict metadata', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 5, 'incoming', null, a);
  const q = quantAt(db, product, a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 7, accounting_date: addDays(date, 1) });
  db = transfer(db, product, 2, 'incoming', null, a);

  let prompted = false;
  globalThis.prompt = () => {
    prompted = true;
    return '99';
  };
  let opened;
  try {
    opened = formButton('product', 'Update Quantity').run(db, read(db, 'product', product));
  } finally {
    delete globalThis.prompt;
  }
  assert.equal(prompted, false);
  assert.equal(opened.db, db);
  assert.equal(opened.go, `#/inventory/physical-inventory?view=list&rel=product_id:${product}`);
  assert.throws(() => updateProductQuantity(db, product, 99), /already has a count/);

  const preserved = read(db, 'stock.quant', q.id);
  assert.equal(preserved.inventory_quantity, 7);
  assert.equal(preserved.inventory_quantity_set, true);
  assert.equal(preserved.inventory_count_diff, 2);
  assert.equal(preserved.accounting_date, addDays(date, 1));
  assert.equal(preserved.is_outdated, true);
});

test('Finding 3: future-dated accounting dates keep ledger cutoffs without blocking same-day transfers or out-of-order batches', () => {
  const { db: base, product, a, b } = setup();
  let db = transfer(base, product, 10, 'incoming', null, a);
  const qa = quantAt(db, product, a);
  const tomorrow = addDays(date, 1);
  const dayAfter = addDays(date, 2);
  db = write(db, 'stock.quant', qa.id, { inventory_quantity: 12, accounting_date: tomorrow });
  db = applyInventory(db, [qa.id], { date });

  const layer = lastLayer(db, product);
  assert.equal(layer.date, tomorrow);
  assert.equal(layer.moved_on, date);
  assert.equal(read(db, 'account.move', layer.move_id).date, tomorrow);

  // Valuation and accounting cutoff as of today exclude tomorrow's adjustment, while as of tomorrow include it.
  assert.equal(valuationReport(db, { at: date })[product].qty, 10);
  assert.equal(valuationReport(db, { at: tomorrow })[product].qty, 12);
  assert.equal(valuationAccountingComparison(db, { at: date }).comparable, true);
  assert.equal(valuationAccountingComparison(db, { at: tomorrow }).comparable, true);

  // Today's receipt and delivery succeed after the future-dated accounting adjustment, while yesterday is still blocked.
  db = receive(db, product, 3, 10, { date });
  db = transfer(db, product, 1, 'outgoing', a, null, '', date);
  assert.throws(() => receive(db, product, 1, 10, { date: addDays(date, -1) }), /precede/);

  // Batch for one product with accounting dates in reverse order succeeds.
  db = transfer(db, product, 5, 'incoming', null, b);
  const qb = quantAt(db, product, b);
  db = write(db, 'stock.quant', quantAt(db, product, a).id, { inventory_quantity: 15, accounting_date: dayAfter });
  db = write(db, 'stock.quant', qb.id, { inventory_quantity: 4, accounting_date: tomorrow });
  const batched = applyInventory(db, [quantAt(db, product, a).id, qb.id], { date, name: 'Reverse dates' });
  const batchLayers = search(batched, 'stock.valuation.layer').filter((l) => l.product_id === product).slice(-2);
  assert.deepEqual(batchLayers.map((l) => [l.date, l.moved_on]), [[dayAfter, date], [tomorrow, date]]);
});

test('Finding 4: clearing a count resets accounting_date so replacement counts use the new wizard date', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 5, 'incoming', null, a);
  const q = quantAt(db, product, a);
  const staleDate = addDays(date, 5);
  const wizardDate = addDays(date, 2);

  // Clear via list action resets accounting_date.
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 8, accounting_date: staleDate });
  db = listAction('Clear').run(db, [q.id]);
  assert.equal(read(db, 'stock.quant', q.id).accounting_date, null);

  // Form Clear also resets accounting_date.
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 9, accounting_date: staleDate });
  db = formButton('stock.quant', 'Clear').run(db, read(db, 'stock.quant', q.id)).db;
  assert.equal(read(db, 'stock.quant', q.id).accounting_date, null);

  // Replacement count applies with the wizard accounting date, not the discarded one.
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 7 });
  const next = listAction('Apply').run(db, [q.id], {
    inventory_adjustment_name: 'Recount',
    counting_date: date,
    accounting_date: wizardDate,
  });
  const layer = lastLayer(next, product);
  assert.equal(layer.date, wizardDate);
  assert.equal(read(next, 'account.move', layer.move_id).date, wizardDate);
  assert.equal(read(next, 'stock.quant', q.id).accounting_date, null);
});

test('Finding 5: sync accepts valid stale counts and rejects forged differences through applyDiff', () => {
  const { db: base, product, a } = setup();
  const stocked = transfer(base, product, 10, 'incoming', null, a);
  const q = quantAt(stocked, product, a);

  // Valid count recorded and synced.
  const counted = write(stocked, 'stock.quant', q.id, { inventory_quantity: 8 });
  const syncedCount = sync(stocked, counted);
  assert.equal(read(syncedCount, 'stock.quant', q.id).inventory_count_diff, -2);

  // Valid stale count: stock moves after count, keeping original baseline difference, then resolves via Keep Difference.
  const moved = transfer(syncedCount, product, 5, 'incoming', null, a);
  const syncedMoved = sync(syncedCount, moved);
  const staleQuant = read(syncedMoved, 'stock.quant', q.id);
  assert.equal(staleQuant.is_outdated, true);
  assert.equal(staleQuant.inventory_count_diff, -2);
  const resolved = applyInventory(syncedMoved, [q.id], { date, conflict: 'difference' });
  const syncedResolved = sync(syncedMoved, resolved);
  assert.equal(read(syncedResolved, 'stock.quant', q.id).quantity, 13);

  // Forged difference without changing counted quantity is rejected on sync.
  const forgedSameQty = {
    ...syncedCount,
    records: {
      ...syncedCount.records,
      'stock.quant': syncedCount.records['stock.quant'].map((row) => (row.id === q.id ? { ...row, inventory_count_diff: 50 } : row)),
    },
  };
  assert.throws(() => sync(syncedCount, forgedSameQty), /counted quantity changes/);

  // Forged difference while changing counted quantity is also rejected on sync.
  const forgedNewQty = {
    ...syncedCount,
    records: {
      ...syncedCount.records,
      'stock.quant': syncedCount.records['stock.quant'].map((row) => (row.id === q.id ? { ...row, inventory_quantity: 9, inventory_count_diff: 50 } : row)),
    },
  };
  assert.throws(() => sync(syncedCount, forgedNewQty), /on-hand stock/);

  // Forged stale revision on an uncounted quant is rejected on sync.
  const forgedStale = {
    ...moved,
    records: {
      ...moved.records,
      'stock.quant': moved.records['stock.quant'].map((row) => (row.id === q.id
        ? { ...row, inventory_quantity: 8, inventory_quantity_set: true, inventory_revision: 0, inventory_count_diff: -2 }
        : row)),
    },
  };
  const uncountedMoved = transfer(stocked, product, 5, 'incoming', null, a);
  assert.throws(() => sync(uncountedMoved, forgedStale), /on-hand stock/);
});

test('Finding 6: quick counts target the sole stocked quant even on a non-default shelf', () => {
  const { db: base, product, a, b } = setup();
  // Warehouse default stock location is Stock (not Shelf A).
  let db = transfer(base, product, 6, 'incoming', null, a);
  // Even with an empty quant at the default Stock location, Shelf A is the sole stocked quant.
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1 && w.lot_stock_id);
  db = transfer(db, product, 1, 'internal', a, wh.lot_stock_id);
  db = transfer(db, product, 1, 'internal', wh.lot_stock_id, a);

  const target = quantityUpdateQuant(db, product);
  assert.equal(target.quant.location_id, a);
  assert.equal(target.quant.quantity, 6);

  let seenDefault;
  globalThis.prompt = (_msg, def) => {
    seenDefault = def;
    return '9';
  };
  let next;
  try {
    next = formButton('product', 'Update Quantity').run(db, read(db, 'product', product)).db;
  } finally {
    delete globalThis.prompt;
  }
  assert.equal(seenDefault, '6');
  assert.equal(quantAt(next, product, a).quantity, 9);
  assert.equal(quantAt(next, product, wh.lot_stock_id).quantity, 0);

  // Spreading stock to a second shelf switches to opening Physical Inventory.
  const spread = transfer(next, product, 2, 'internal', a, b);
  assert.equal(quantityUpdateQuant(spread, product), null);
  assert.equal(formButton('product', 'Update Quantity').run(spread, read(spread, 'product', product)).go, `#/inventory/physical-inventory?view=list&rel=product_id:${product}`);
  assert.throws(() => updateProductQuantity(spread, product, 4), /per location/);
});

test('Finding 7: mixed batches keep periodic products on counting date for valuation and lock checks', () => {
  const auto = create(seed(), 'product', { name: 'Auto', type: 'goods', cost: 10, qty_available: 0, valuation: 'real_time' });
  const periodic = create(auto.db, 'product', { name: 'Periodic', type: 'goods', cost: 10, qty_available: 0, valuation: 'manual_periodic' });
  const shelf = create(periodic.db, 'stock.location', { name: 'Mixed Shelf' });
  let db = transfer(shelf.db, auto.id, 5, 'incoming', null, shelf.id);
  db = transfer(db, periodic.id, 5, 'incoming', null, shelf.id);

  const qa = quantAt(db, auto.id, shelf.id);
  const qp = quantAt(db, periodic.id, shelf.id);
  const acctDate = addDays(date, 2);
  db = write(db, 'stock.quant', qa.id, { inventory_quantity: 7 });
  db = write(db, 'stock.quant', qp.id, { inventory_quantity: 8, accounting_date: acctDate });

  // Lock up to today still blocks the periodic product on today's counting date even when accounting_date is later.
  assert.throws(() => applyInventory(lock(db, date), [qa.id, qp.id], { date, accounting_date: acctDate }), /locked/);

  const applied = applyInventory(db, [qa.id, qp.id], { date, name: 'Mixed batch', accounting_date: acctDate });
  const autoLayer = lastLayer(applied, auto.id);
  const periodicLayer = lastLayer(applied, periodic.id);
  assert.equal(autoLayer.date, acctDate);
  assert.equal(periodicLayer.date, date);
  assert.equal(periodicLayer.move_id, undefined);

  // Row-level Apply on a periodic quant ignores any accounting_date on the row.
  const rowEntered = write(applied, 'stock.quant', qp.id, { inventory_quantity: 6, accounting_date: acctDate });
  const rowApplied = formButton('stock.quant', 'Apply').run(rowEntered, read(rowEntered, 'stock.quant', qp.id)).db;
  const rowLayer = lastLayer(rowApplied, periodic.id);
  assert.equal(rowLayer.date, date);
  assert.equal(rowLayer.reference, 'Product Quantity Updated');
});

test('Finding 8: Apply All captures batch IDs when the wizard opens and ignores newly arrived counts', () => {
  const { db: base, product, a, b } = setup();
  const c = create(base, 'stock.location', { name: 'Shelf C' });
  let db = transfer(c.db, product, 5, 'incoming', null, a);
  db = transfer(db, product, 5, 'incoming', null, b);
  db = transfer(db, product, 5, 'incoming', null, c.id);

  const [qa, qb, qc] = [quantAt(db, product, a), quantAt(db, product, b), quantAt(db, product, c.id)];
  db = write(db, 'stock.quant', qa.id, { inventory_quantity: 6 });
  db = write(db, 'stock.quant', qb.id, { inventory_quantity: 7 });

  // Open wizard when qa and qb have pending counts; empty list selection still captures company-wide counts.
  const spec = listAction('Apply All').wizard(db, []);
  const values = { ...wizardDefaults(spec), inventory_adjustment_name: 'Batch', counting_date: date };

  // While dialog is open, a coworker syncs a count on qc and clears qb.
  let refreshed = sync(db, write(db, 'stock.quant', qc.id, { inventory_quantity: 9 }));
  refreshed = listAction('Clear').run(refreshed, [qb.id]);

  const applied = listAction('Apply All').run(refreshed, [], values);
  assert.equal(read(applied, 'stock.quant', qa.id).quantity, 6);
  assert.equal(read(applied, 'stock.quant', qa.id).inventory_quantity_set, false);
  assert.equal(read(applied, 'stock.quant', qb.id).quantity, 5);
  assert.equal(read(applied, 'stock.quant', qc.id).quantity, 5);
  assert.equal(read(applied, 'stock.quant', qc.id).inventory_quantity_set, true);
  assert.equal(read(applied, 'stock.quant', qc.id).inventory_quantity, 9);

  // If stock moved on a captured quant while the dialog was open, confirmation still requires conflict resolution.
  const movedRefreshed = transfer(db, product, 1, 'incoming', null, a);
  assert.throws(() => listAction('Apply All').run(movedRefreshed, [], values), (e) => e.message === INVENTORY_CONFLICT);

  // An empty captured batch must not fall back to all rows if a count arrives while the wizard is open.
  const clean = listAction('Clear').run(db, [qa.id, qb.id]);
  const emptySpec = listAction('Apply All').wizard(clean, []);
  const emptyValues = { ...wizardDefaults(emptySpec), inventory_adjustment_name: 'Empty', counting_date: date };
  const arrived = sync(clean, write(clean, 'stock.quant', qc.id, { inventory_quantity: 4 }));
  const afterEmpty = listAction('Apply All').run(arrived, [], emptyValues);
  assert.equal(read(afterEmpty, 'stock.quant', qc.id).inventory_quantity_set, true);
  assert.equal(read(afterEmpty, 'stock.quant', qc.id).quantity, 5);
});

test('Finding 9: applying a multi-line count sheet keeps moves and layers while leaving one visible completed count', () => {
  const p1 = create(seed(), 'product', { name: 'Sheet A', type: 'goods', cost: 10, qty_available: 0 });
  const p2 = create(p1.db, 'product', { name: 'Sheet B', type: 'goods', cost: 20, qty_available: 0 });
  const p3 = create(p2.db, 'product', { name: 'Sheet C', type: 'goods', cost: 5, qty_available: 0 });
  let db = p3.db;
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1 && w.lot_stock_id);
  const stockLoc = wh.lot_stock_id;
  db = transfer(db, p1.id, 6, 'incoming', null, stockLoc);
  db = transfer(db, p2.id, 10, 'incoming', null, stockLoc);
  db = transfer(db, p3.id, 4, 'incoming', null, stockLoc);

  const visibleBefore = actionRecords(db, inventoryCountsLeaf).length;
  const pickingsBefore = search(db, 'stock.picking').length;
  const layersBefore = search(db, 'stock.valuation.layer').length;

  const sheet = startCount(db, { productIds: [p1.id, p2.id, p3.id], date });
  db = write(sheet.db, 'stock.inventory.count', sheet.id, {
    line_ids: [
      { product_id: p1.id, theoretical_qty: 6, counted_qty: 4 },
      { product_id: p2.id, theoretical_qty: 10, counted_qty: 13 },
      { product_id: p3.id, theoretical_qty: 4, counted_qty: 4 },
    ],
  });

  const next = formButton('stock.inventory.count', 'Apply').run(db, read(db, 'stock.inventory.count', sheet.id)).db;
  assert.equal(search(next, 'stock.picking').length, pickingsBefore + 2);
  assert.equal(search(next, 'stock.valuation.layer').length, layersBefore + 2);
  assert.equal(read(next, 'product', p1.id).qty_available, 4);
  assert.equal(read(next, 'product', p2.id).qty_available, 13);
  assert.equal(read(next, 'product', p3.id).qty_available, 4);

  const visibleCounts = actionRecords(next, inventoryCountsLeaf);
  assert.equal(visibleCounts.length, visibleBefore + 1);
  assert.equal(visibleCounts.at(-1).id, sheet.id);
  assert.equal(visibleCounts.at(-1).state, 'done');

  const stored = sync(db, next);
  const syncedVisible = actionRecords(stored, inventoryCountsLeaf);
  assert.equal(syncedVisible.length, visibleBefore + 1);
  assert.equal(syncedVisible.at(-1).id, sheet.id);
  assert.equal(syncedVisible.at(-1).state, 'done');
});
