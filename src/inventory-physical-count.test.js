import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';
import { applyInventory, applyCountSheet, countedQuantIds, isOutdated, updateProductQuantity, INVENTORY_CONFLICT } from './models/quant.js';
import { startCount } from './models/valuation.js';

const date = today();
const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false });
const quant = models['stock.quant'];
const listAction = (label) => quant.listActions.find((a) => a.label === label);
const formButton = (model, label) => models[model].form.buttons.find((b) => b.label === label);

function setup({ tracking = 'none', valuation } = {}) {
  const p = create(seed(), 'product', { name: 'Counted widget', type: 'goods', cost: 10, qty_available: 0, tracking, ...(valuation ? { valuation } : {}) });
  const a = create(p.db, 'stock.location', { name: 'Shelf A' });
  const b = create(a.db, 'stock.location', { name: 'Shelf B' });
  return { db: b.db, product: p.id, a: a.id, b: b.id };
}
function transfer(db, product, qty, type, source, dest, lot_name = '') {
  const p = create(db, 'stock.picking', { picking_type: type, state: 'ready', location_id: source, location_dest_id: dest, move_ids: [{ product_id: product, qty, lot_name }] });
  return formButton('stock.picking', 'Validate').run(p.db, read(p.db, 'stock.picking', p.id)).db;
}
const quantAt = (db, product, location) => search(db, 'stock.quant').find((q) => q.product_id === product && q.location_id === location);
const lastLayer = (db, product) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === product).at(-1);
const lock = (db, at) => write({ ...db, records: { ...db.records, 'account.bank.statement.line': [] }, settings: { ...db.settings, lock_date: at } }, 'res.company', 1, { lock_date: at });

test('Set to quantity on hand counts the unset rows only, and Apply of an unchanged count posts nothing', () => {
  const { db: base, product, a, b } = setup();
  let db = transfer(base, product, 6, 'incoming', null, a);
  db = transfer(db, product, 2, 'internal', a, b);
  const [qa, qb] = [quantAt(db, product, a), quantAt(db, product, b)];
  db = write(db, 'stock.quant', qb.id, { inventory_quantity: 5 });
  // stock.inventory.warning: some selected rows already have a count.
  const warning = listAction('Set to quantity on hand').wizard(db, [qa.id, qb.id]);
  assert.equal(warning.title, 'Quantities Already Set');
  assert.match(warning.fields[0].default[0].message, /already have quantities set/);
  assert.equal(listAction('Set to quantity on hand').wizard(db, [qa.id]), null);
  db = listAction('Set to quantity on hand').run(db, [qa.id, qb.id]);
  assert.deepEqual([read(db, 'stock.quant', qa.id).inventory_quantity, read(db, 'stock.quant', qa.id).inventory_quantity_set], [4, true]);
  assert.equal(read(db, 'stock.quant', qb.id).inventory_quantity, 5);
  const pickings = search(db, 'stock.picking').length;
  db = applyInventory(db, [qa.id], { date });
  assert.equal(search(db, 'stock.picking').length, pickings);
  assert.equal(read(db, 'stock.quant', qa.id).inventory_quantity_set, false);
  assert.ok(formButton('stock.quant', 'Set to quantity on hand').when(read(db, 'stock.quant', qa.id)));
  assert.ok(!formButton('stock.quant', 'Set to quantity on hand').when(read(db, 'stock.quant', qb.id)));
});

test('Apply books the reason on the valuation and its entry; the count keeps its number and the transfer its origin', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 10, 'incoming', null, a);
  const q = quantAt(db, product, a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 7 });
  const spec = listAction('Apply').wizard(db, [q.id]);
  assert.deepEqual(spec.fields.map((f) => f.name), ['inventory_adjustment_name', 'counting_date', 'accounting_date']);
  assert.equal(spec.fields[0].default, 'Physical Inventory');
  assert.equal(spec.confirmLabel, 'Update Quantities');
  const counts = search(db, 'stock.inventory.count').length;
  const next = listAction('Apply').run(db, [q.id], { inventory_adjustment_name: 'Annual count', counting_date: date, accounting_date: null });
  const layer = lastLayer(next, product);
  assert.deepEqual([layer.quantity, layer.value, layer.reference], [-3, -30, 'Annual count']);
  assert.equal(read(next, 'account.move', layer.move_id).ref, 'Annual count');
  const picking = read(next, 'stock.picking', layer.picking_id);
  assert.deepEqual([picking.origin, picking.date_done], ['Physical Inventory', date]);
  const vehicle = search(next, 'stock.inventory.count').slice(counts);
  assert.equal(vehicle.length, 1);
  assert.match(vehicle[0].name, /^INV\/\d+$/);
  assert.equal(read(next, 'stock.quant', q.id).quantity, 7);
  // The server accepts the diff as the browser made it.
  const stored = sync(db, next);
  assert.equal(quantAt(stored, product, a).quantity, 7);
  assert.equal(lastLayer(stored, product).reference, 'Annual count');
});

test('a row Apply without reason is "Product Quantity Updated", and the quant accounting date dates the entry', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 5, 'incoming', null, a);
  const q = quantAt(db, product, a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 6 });
  let next = formButton('stock.quant', 'Apply').run(db, read(db, 'stock.quant', q.id)).db;
  assert.equal(lastLayer(next, product).reference, 'Product Quantity Updated');
  const accounting = addDays(date, 1);
  db = write(next, 'stock.quant', q.id, { inventory_quantity: 4, accounting_date: accounting });
  assert.equal(formButton('stock.quant', 'Apply').wizard(db, read(db, 'stock.quant', q.id)), null);
  next = formButton('stock.quant', 'Apply').run(db, read(db, 'stock.quant', q.id)).db;
  const layer = lastLayer(next, product);
  assert.equal(layer.reference, `Product Quantity Updated [Accounted on ${accounting}]`);
  assert.equal(layer.date, accounting);
  assert.equal(read(next, 'account.move', layer.move_id).date, accounting);
  assert.equal(read(next, 'stock.picking', layer.picking_id).date_done, date);
  assert.equal(read(next, 'stock.quant', q.id).accounting_date, null);
  assert.equal(quantAt(sync(db, next), product, a).quantity, 4);
});

test('the quant accounting date wins over the wizard one, and the lock date applies to the accounting date', () => {
  const { db: base, product, a, b } = setup();
  let db = transfer(base, product, 5, 'incoming', null, a);
  db = transfer(db, product, 5, 'incoming', null, b);
  const [qa, qb] = [quantAt(db, product, a), quantAt(db, product, b)];
  const own = addDays(date, 1);
  const wizard = addDays(date, 2);
  db = write(db, 'stock.quant', qa.id, { inventory_quantity: 6, accounting_date: own });
  db = write(db, 'stock.quant', qb.id, { inventory_quantity: 7 });
  const locked = lock(db, date);
  // Counted today in a period locked up to today, but accounted tomorrow: the entry date is open.
  assert.throws(() => applyInventory(locked, [qb.id], { date }), /locked/);
  const next = applyInventory(locked, [qa.id, qb.id], { date, name: 'Cycle', accounting_date: wizard });
  const layers = search(next, 'stock.valuation.layer').filter((l) => l.product_id === product).slice(-2);
  assert.deepEqual(layers.map((l) => [l.quantity, l.date, l.reference]), [[1, own, 'Cycle'], [2, wizard, 'Cycle']]);
  assert.throws(() => applyInventory(lock(db, wizard), [qb.id], { date, accounting_date: wizard }), /locked/);
  assert.throws(() => applyInventory(db, [qb.id], { date, accounting_date: '2026-02-30' }), /valid accounting date/);
  assert.throws(() => write(db, 'stock.quant', qb.id, { accounting_date: 'soon' }), /valid accounting date/);
});

test('the accounting date is offered only when a counted product is valued in real time', () => {
  const perpetual = setup();
  let db = transfer(perpetual.db, perpetual.product, 3, 'incoming', null, perpetual.a);
  let q = quantAt(db, perpetual.product, perpetual.a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 2 });
  const field = (spec) => spec.fields.find((f) => f.name === 'accounting_date');
  assert.equal(field(listAction('Apply').wizard(db, [q.id])).invisible(), false);
  const periodic = setup({ valuation: 'manual_periodic' });
  db = transfer(periodic.db, periodic.product, 3, 'incoming', null, periodic.a);
  q = quantAt(db, periodic.product, periodic.a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 2 });
  assert.equal(field(listAction('Apply').wizard(db, [q.id])).invisible(), true);
});

test('a count whose stock moved since asks to keep the counted quantity or the difference', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 10, 'incoming', null, a);
  const q = quantAt(db, product, a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 8 });
  assert.equal(read(db, 'stock.quant', q.id).inventory_diff_quantity, -2);
  db = transfer(db, product, 5, 'incoming', null, a);
  const stale = read(db, 'stock.quant', q.id);
  assert.equal(isOutdated(stale), true);
  assert.equal(stale.is_outdated, true);
  assert.equal(stale.inventory_diff_quantity, -2, 'the difference of the moment of the count is kept');
  assert.throws(() => applyInventory(db, [q.id], { date }), (e) => e.message === INVENTORY_CONFLICT);
  assert.throws(() => applyInventory(db, [q.id], { date, conflict: 'both' }), /keep the counted quantity or the difference/);
  // The row Apply and the list Apply both offer the stock.inventory.conflict choice.
  const rowSpec = formButton('stock.quant', 'Apply').wizard(db, stale);
  assert.equal(rowSpec.title, 'Conflict in Inventory Adjustment');
  assert.deepEqual(rowSpec.fields.find((f) => f.name === 'conflict').options.map(([k]) => k), ['counted', 'difference']);
  assert.match(rowSpec.fields[0].default.map((m) => m.message).join('\n'), /not consistent anymore[\s\S]*on hand 15, counted 8, difference -2/);
  assert.ok(listAction('Apply').wizard(db, [q.id]).fields.some((f) => f.name === 'conflict'));
  const counted = formButton('stock.quant', 'Apply').run(db, stale, { conflict: 'counted' }).db;
  assert.equal(read(counted, 'stock.quant', q.id).quantity, 8);
  assert.equal(lastLayer(counted, product).quantity, -7);
  const difference = listAction('Apply').run(db, [q.id], { conflict: 'difference', counting_date: date, inventory_adjustment_name: 'Recount' });
  assert.equal(read(difference, 'stock.quant', q.id).quantity, 13);
  assert.equal(lastLayer(difference, product).quantity, -2);
  assert.equal(quantAt(sync(db, difference), product, a).quantity, 13);
  assert.equal(quantAt(sync(db, counted), product, a).quantity, 8);
});

test('a count stored before the difference was kept stays readable; only Keep Counted Quantity can resolve it', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 10, 'incoming', null, a);
  const q = quantAt(db, product, a);
  db = write(db, 'stock.quant', q.id, { inventory_quantity: 9 });
  // As saved by the previous version: no stored difference.
  const legacy = { ...db, records: { ...db.records, 'stock.quant': db.records['stock.quant'].map(({ inventory_count_diff, ...r }) => r) } };
  assert.equal(read(legacy, 'stock.quant', q.id).inventory_diff_quantity, -1);
  assert.equal(read(applyInventory(legacy, [q.id], { date }), 'stock.quant', q.id).quantity, 9);
  const moved = transfer(legacy, product, 1, 'outgoing', a, null);
  assert.equal(isOutdated(read(moved, 'stock.quant', q.id)), true);
  assert.throws(() => applyInventory(moved, [q.id], { date, conflict: 'difference' }), /count it again/);
  assert.equal(read(applyInventory(moved, [q.id], { date, conflict: 'counted' }), 'stock.quant', q.id).quantity, 9);
});

test('Apply All applies every counted quant of the active company, and Clear warns then discards counts', () => {
  const { db: base, product, a, b } = setup();
  let db = transfer(base, product, 4, 'incoming', null, a);
  db = transfer(db, product, 4, 'incoming', null, b);
  const [qa, qb] = [quantAt(db, product, a), quantAt(db, product, b)];
  const company = createCompany(db, { name: 'Second company' });
  const loc = create(company.db, 'stock.location', { name: 'Second shelf', company_id: company.id });
  db = { ...loc.db, settings: { ...loc.db.settings, current_company_id: company.id } };
  setActiveCompany(company.id);
  let other;
  try {
    db = transfer(db, product, 3, 'incoming', null, loc.id);
    other = quantAt(db, product, loc.id);
    db = write(db, 'stock.quant', other.id, { inventory_quantity: 1 });
  } finally { setActiveCompany(null); }
  db = { ...db, settings: { ...db.settings, current_company_id: 1 } };
  db = write(db, 'stock.quant', qa.id, { inventory_quantity: 5 });
  db = write(db, 'stock.quant', qb.id, { inventory_quantity: 2, user_id: 1 });
  assert.deepEqual(countedQuantIds(db).sort(), [qa.id, qb.id].sort());
  const spec = listAction('Apply All').wizard(db, []);
  assert.equal(spec.title, 'Inventory Adjustment');
  assert.ok(listAction('Apply All').noSelection);
  const next = listAction('Apply All').run(db, [qa.id], { inventory_adjustment_name: 'Physical Inventory', counting_date: date });
  assert.deepEqual([read(next, 'stock.quant', qa.id).quantity, read(next, 'stock.quant', qb.id).quantity], [5, 2]);
  assert.equal(read(next, 'stock.quant', other.id).quantity, 3);
  assert.equal(read(next, 'stock.quant', other.id).inventory_quantity_set, true);
  const stored = sync(db, next);
  assert.deepEqual([quantAt(stored, product, a).quantity, quantAt(stored, product, b).quantity], [5, 2]);
  // stock.inventory.warning before Clear; Clear also forgets who counted.
  assert.match(listAction('Clear').wizard(db, [qb.id]).fields[0].default[0].message, /discard all unapplied counts/);
  const cleared = listAction('Clear').run(db, [qb.id]);
  assert.deepEqual([read(cleared, 'stock.quant', qb.id).inventory_quantity_set, read(cleared, 'stock.quant', qb.id).user_id], [false, null]);
});

test('Update Quantity counts the single stock quant, and opens Physical Inventory for spread or tracked stock', () => {
  const { db: base, product, a, b } = setup();
  let db = transfer(base, product, 4, 'incoming', null, a);
  const warehouse = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1 && w.lot_stock_id);
  db = write(db, 'stock.warehouse', warehouse.id, { lot_stock_id: a });
  const update = formButton('product', 'Update Quantity');
  globalThis.prompt = () => '9';
  let next;
  try {
    next = update.run(db, read(db, 'product', product)).db;
  } finally { delete globalThis.prompt; }
  assert.equal(quantAt(next, product, a).quantity, 9);
  assert.equal(read(next, 'product', product).qty_available, 9);
  const layer = lastLayer(next, product);
  assert.deepEqual([layer.quantity, layer.reference, layer.kind], [5, 'Product Quantity Updated', 'adjustment']);
  assert.equal(read(next, 'stock.picking', layer.picking_id).location_dest_id, a);
  assert.equal(quantAt(sync(db, next), product, a).quantity, 9);
  // Stock in a second location: Odoo opens the product's quants.
  const spread = transfer(next, product, 2, 'internal', a, b);
  const opened = update.run(spread, read(spread, 'product', product));
  assert.equal(opened.db, spread);
  assert.equal(opened.go, `#/inventory/physical-inventory?view=list&rel=product_id:${product}`);
  const tracked = setup({ tracking: 'lot' });
  const lotDb = transfer(tracked.db, tracked.product, 2, 'incoming', null, tracked.a, 'L1');
  assert.match(update.run(lotDb, read(lotDb, 'product', tracked.product)).go, /physical-inventory/);
  assert.throws(() => updateProductQuantity(lotDb, tracked.product, 1), /lots and serial numbers/);
  assert.throws(() => updateProductQuantity(db, product, -1), /nonnegative/);
});

test('Update Quantity of a product with no stock yet creates its quant in the company stock location', () => {
  const db = create(seed(), 'product', { name: 'Fresh goods', type: 'goods', cost: 4, qty_available: 0 });
  const next = updateProductQuantity(db.db, db.id, 3);
  const quants = search(next, 'stock.quant').filter((q) => q.product_id === db.id);
  assert.deepEqual(quants.map((q) => q.quantity), [3]);
  assert.equal(read(next, 'stock.location', quants[0].location_id).usage, 'internal');
  assert.equal(lastLayer(next, db.id).value, 12);
  assert.equal(sync(db.db, next).records['stock.quant'].filter((q) => q.product_id === db.id)[0].quantity, 3);
});

test('an Inventory Counts sheet applies through the stock quant with its reference as the reason', () => {
  const { db: base, product, a } = setup();
  let db = transfer(base, product, 6, 'incoming', null, a);
  const warehouse = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1 && w.lot_stock_id);
  db = write(db, 'stock.warehouse', warehouse.id, { lot_stock_id: a });
  const sheet = startCount(db, { productIds: [product], date });
  const name = read(sheet.db, 'stock.inventory.count', sheet.id).name;
  db = write(sheet.db, 'stock.inventory.count', sheet.id, { line_ids: [{ product_id: product, theoretical_qty: 6, counted_qty: 4 }] });
  const next = formButton('stock.inventory.count', 'Apply').run(db, read(db, 'stock.inventory.count', sheet.id)).db;
  assert.equal(read(next, 'stock.inventory.count', sheet.id).state, 'done');
  assert.equal(quantAt(next, product, a).quantity, 4);
  assert.equal(quantAt(next, product, a).inventory_quantity_set, false);
  const layer = lastLayer(next, product);
  assert.deepEqual([layer.quantity, layer.value, layer.reference], [-2, -20, name]);
  assert.equal(read(next, 'stock.picking', layer.picking_id).location_id, a);
  // Every count sheet record, old or new, stays readable and the sync replay accepts the result.
  assert.ok(search(next, 'stock.inventory.count').every((c) => c.name && c.state));
  assert.equal(quantAt(sync(db, next), product, a).quantity, 4);
  // The sheet keeps its refusal when stock moved since it started, and does not overwrite a count in progress.
  const moved = transfer(db, product, 1, 'incoming', null, a);
  assert.throws(() => applyCountSheet(moved, sheet.id), /start a fresh count/);
  const pending = write(db, 'stock.quant', quantAt(db, product, a).id, { inventory_quantity: 5 });
  assert.throws(() => applyCountSheet(pending, sheet.id), /already has a count/);
  const tracked = setup({ tracking: 'serial' });
  const serial = startCount(transfer(tracked.db, tracked.product, 1, 'incoming', null, tracked.a, 'S1'), { productIds: [tracked.product], date });
  const lost = write(serial.db, 'stock.inventory.count', serial.id, { line_ids: [{ product_id: tracked.product, theoretical_qty: 1, counted_qty: 0 }] });
  assert.throws(() => applyCountSheet(lost, serial.id), /lots and serial numbers/);
});

test('a count sheet adjusts the only location holding the product, and asks for a count per location when there are several', () => {
  const { db: base, product, a, b } = setup();
  const stock = search(base, 'stock.warehouse').find((w) => w.lot_stock_id)?.lot_stock_id;
  const shelf = b === stock ? a : b;
  const counted = (db, qty) => {
    const sheet = startCount(db, { productIds: [product], date });
    const theoretical_qty = read(db, 'product', product).qty_available;
    return { db: write(sheet.db, 'stock.inventory.count', sheet.id, { line_ids: [{ product_id: product, theoretical_qty, counted_qty: qty }] }), id: sheet.id };
  };
  const one = counted(transfer(base, product, 6, 'incoming', null, shelf), 4);
  assert.equal(quantAt(applyCountSheet(one.db, one.id), product, shelf).quantity, 4);
  const two = counted(transfer(one.db, product, 3, 'incoming', null, shelf === a ? b : a), 8);
  assert.throws(() => applyCountSheet(two.db, two.id), /per location/);
});

test('a count sheet applied in the second company moves only that company stock', () => {
  const { db: base, product } = setup();
  const company = createCompany(base, { name: 'Branch two' });
  const loc = create(company.db, 'stock.location', { name: 'Branch shelf', company_id: company.id });
  let db = { ...loc.db, settings: { ...loc.db.settings, current_company_id: company.id } };
  setActiveCompany(company.id);
  try {
    db = transfer(db, product, 5, 'incoming', null, loc.id);
    const sheet = startCount(db, { productIds: [product], date });
    db = write(sheet.db, 'stock.inventory.count', sheet.id, { line_ids: [{ product_id: product, theoretical_qty: 5, counted_qty: 7 }] });
    const next = applyCountSheet(db, sheet.id);
    const layer = lastLayer(next, product);
    assert.deepEqual([layer.quantity, layer.company_id], [2, company.id]);
    assert.equal(read(next, 'account.move', layer.move_id).company_id, company.id);
    const quants = search(next, 'stock.quant').filter((q) => q.product_id === product);
    assert.ok(quants.every((q) => q.company_id === company.id));
    assert.equal(quants.reduce((s, q) => s + q.quantity, 0), 7);
  } finally { setActiveCompany(null); }
});
