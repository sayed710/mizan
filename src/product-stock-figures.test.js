import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search } from './orm.js';
import { apps, findLeaf, models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse, ensureWarehouseLocations } from './models/warehouse.js';
import { forecastReport, productQuantities } from './models/stock-forecast-report.js';
import { forecastHref } from './models/forecast-pool.js';
import { productStockFigures, stockFigureScope } from './models/product-stock-figures.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const at = (n) => addDays(today(), n);
const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => btn(model, label).run(db, read(db, model, id), ...rest).db;
const EMPTY = ['stock.picking', 'stock.quant', 'stock.lot', 'stock.scrap', 'mrp.production', 'stock.valuation.layer', 'stock.warehouse.orderpoint'];
const TYPES = { incoming: 'in_type_id', outgoing: 'out_type_id', internal: 'int_type_id' };

function twoWarehouses() {
  let db = ensureMainWarehouse(seed());
  db = { ...db, records: { ...db.records, ...Object.fromEntries(EMPTY.map((m) => [m, []])) } };
  const w1 = search(db, 'stock.warehouse')[0];
  const second = create(db, 'stock.warehouse', { name: 'Second', code: 'W2' });
  db = ensureWarehouseLocations(second.db, second.id);
  return { db, w1: read(db, 'stock.warehouse', w1.id), w2: read(db, 'stock.warehouse', second.id) };
}
function goods(db, vals = {}) {
  const r = create(db, 'product', { name: 'Figures Item', type: 'goods', qty_available: 0, cost: 10, ...vals });
  return { db: r.db, id: r.id };
}
function transfer(db, w, picking_type, move_ids, vals = {}) {
  const place = picking_type === 'incoming' ? { location_dest_id: w.lot_stock_id } : { location_id: w.lot_stock_id };
  const r = create(db, 'stock.picking', { picking_type, picking_type_id: w[TYPES[picking_type]], state: 'waiting', scheduled_date: today(), ...place, move_ids, ...vals });
  return { db: r.db, id: r.id };
}
function receive(db, w, product_id, qty, vals = {}) {
  const r = transfer(db, w, 'incoming', [{ product_id, qty }], { state: 'ready', ...vals });
  return run(r.db, 'stock.picking', r.id, 'Validate', [], { date: today() });
}

/** Ten in the first warehouse, three in the second one's input; four and twenty going out of the first, six coming in. */
function scenario() {
  const { db: base, w1, w2 } = twoWarehouses();
  const p = goods(base);
  let db = receive(p.db, w1, p.id, 10);
  db = receive(db, w2, p.id, 3, { location_dest_id: w2.wh_input_stock_loc_id });
  const soon = transfer(db, w1, 'outgoing', [{ product_id: p.id, qty: 4 }], { scheduled_date: at(3) });
  const coming = transfer(soon.db, w1, 'incoming', [{ product_id: p.id, qty: 6 }], { state: 'ready', scheduled_date: at(5) });
  const late = transfer(coming.db, w1, 'outgoing', [{ product_id: p.id, qty: 20 }], { scheduled_date: at(-2) });
  db = run(late.db, 'stock.picking', soon.id, 'Check Availability');
  db = run(db, 'stock.picking', late.id, 'Check Availability');
  return { db, w1, w2, id: p.id };
}

const inContext = (db, context) => ({ ...db, context });
const filtersOf = (fid) => models.product.filters.flat().find((f) => f.id === fid);
const figures = (db, id, context) => {
  const r = read(inContext(db, context), 'product', id);
  return [r.free_qty, r.incoming_qty, r.outgoing_qty, r.virtual_available];
};

test('without a context the product shows the company figures of the Forecasted report', () => {
  const { db, id } = scenario();
  const q = productQuantities(db, id);
  const r = read(db, 'product', id);
  assert.deepEqual([r.free_qty, r.incoming_qty, r.outgoing_qty, r.virtual_available], [q.free, 6, 24, -5]);
  assert.equal(q.onHand + q.incoming - q.outgoing, r.virtual_available);
  assert.equal(productStockFigures(db, id).qty_available, 13);
  assert.deepEqual(forecastReport(db, id).header.forecasted, -5);
});

test('a warehouse context gives the numbers of that warehouse, by id, name or code', () => {
  const { db, w1, w2, id } = scenario();
  const first = productQuantities(db, id, { warehouseId: w1.id });
  assert.deepEqual(figures(db, id, { warehouse_id: w1.id }), [first.free, 6, 24, -8]);
  assert.deepEqual(figures(db, id, { warehouse_id: w2.id }), [3, 0, 0, 3]);
  assert.deepEqual(figures(db, id, { warehouse_id: 'Second' }), [3, 0, 0, 3]);
  assert.deepEqual(figures(db, id, { search_warehouse: 'w2' }), [3, 0, 0, 3]);
  // The number on a product read without a context is not changed by an earlier read in one.
  assert.equal(read(db, 'product', id).virtual_available, -5);
});

test('several warehouses add up, and a warehouse that does not exist counts nothing', () => {
  const { db, w1, w2, id } = scenario();
  assert.deepEqual(figures(db, id, { warehouse_id: [w1.id, w2.id] }).slice(1), [6, 24, -5]);
  assert.deepEqual(figures(db, id, { warehouse_id: 'Nowhere' }), [0, 0, 0, 0]);
});

test('a location context counts that location and the ones below it', () => {
  const { db, w1, w2, id } = scenario();
  assert.deepEqual(figures(db, id, { location: w2.wh_input_stock_loc_id }), [3, 0, 0, 3]);
  assert.deepEqual(figures(db, id, { location: w2.lot_stock_id }), [0, 0, 0, 0]);
  assert.deepEqual(figures(db, id, { location: w1.lot_stock_id }), figures(db, id, { warehouse_id: w1.id }));
  // The warehouse's own top location holds every place of it.
  const top = read(db, 'stock.location', w2.lot_stock_id).parent_id;
  assert.deepEqual(figures(db, id, { search_location: top }), [3, 0, 0, 3]);
  assert.deepEqual(figures(db, id, { location: 'no such place' }), [0, 0, 0, 0]);
});

test('with a warehouse and a location, only the location inside the warehouse counts', () => {
  const { db, w1, w2, id } = scenario();
  assert.deepEqual(figures(db, id, { warehouse_id: w1.id, location: w2.wh_input_stock_loc_id }), [0, 0, 0, 0]);
  assert.deepEqual(figures(db, id, { warehouse_id: w2.id, location: w2.wh_input_stock_loc_id }), [3, 0, 0, 3]);
  assert.deepEqual(stockFigureScope(db, { warehouse_id: w1.id, location: [w2.wh_input_stock_loc_id] }), { locationIds: [] });
  assert.equal(stockFigureScope(db, {}), null);
});

test('a manufacturing order counts in the location of its warehouse stock', () => {
  const { db: base, w1, w2 } = twoWarehouses();
  const made = goods(base, { name: 'Table' });
  const part = goods(made.db, { name: 'Leg' });
  let db = receive(part.db, w1, part.id, 40);
  const bom = create(db, 'mrp.bom', { name: 'Table', product_id: made.id, product_qty: 1, components: [{ product_id: part.id, qty: 4 }] });
  const order = create(bom.db, 'mrp.production', { product_id: made.id, bom_id: bom.id, product_qty: 2 });
  db = run(order.db, 'mrp.production', order.id, 'Confirm');
  assert.deepEqual(figures(db, made.id, { location: w1.lot_stock_id }).slice(1), [2, 0, 2]);
  assert.deepEqual(figures(db, part.id, { location: w1.lot_stock_id }).slice(1), [0, 8, 32]);
  assert.deepEqual(figures(db, made.id, { location: w2.lot_stock_id }), [0, 0, 0, 0]);
  assert.deepEqual(figures(db, part.id, { location: w2.lot_stock_id }), [0, 0, 0, 0]);
});

test('a service has no stock figures in any context', () => {
  const { db: base, w1 } = twoWarehouses();
  const s = create(base, 'product', { name: 'Advice', type: 'service' });
  assert.deepEqual(figures(s.db, s.id), [0, 0, 0, 0]);
  assert.deepEqual(figures(s.db, s.id, { warehouse_id: w1.id }), [0, 0, 0, 0]);
});

test('the Forecasted smart button opens the forecast page, on the warehouse of the context', () => {
  const { db, w2, id } = scenario();
  const smart = models.product.form.smart.filter((s) => s.label === 'Forecasted');
  assert.equal(smart.length, 1);
  const [button] = smart;
  assert.equal(button.valueField, 'virtual_available');
  assert.equal(button.target({ id }), `inventory/forecast?product_id=${id}`);
  assert.equal(button.target({ id }, db), `inventory/forecast?product_id=${id}`);
  assert.equal(`#/${button.target({ id }, inContext(db, { warehouse_id: w2.id }))}`, forecastHref(id, w2.id));
  const product = read(db, 'product', id);
  assert.equal(button.when(product, db), true);
  assert.equal(button.when({ ...product, is_storable: false }, db), false);
  assert.equal(button.when({ ...product, type: 'service' }, db), false);
  assert.equal(button.when({ type: 'goods' }, db), false);
});

test('the Forecasted smart button opens the warehouse of a location context, which Odoo\'s report is always about', () => {
  const { db, w1, w2, id } = scenario();
  const [button] = models.product.form.smart.filter((s) => s.label === 'Forecasted');
  const target = (context) => `#/${button.target({ id }, inContext(db, context))}`;
  // A location alone: the warehouse that holds it, so the page covers the number on the button.
  assert.equal(target({ location: w2.wh_input_stock_loc_id }), forecastHref(id, w2.id));
  assert.equal(target({ search_location: [w1.lot_stock_id] }), forecastHref(id, w1.id));
  // A warehouse named in the context wins, as Odoo's report reads only `warehouse_id`.
  assert.equal(target({ warehouse_id: w1.id, location: w2.wh_input_stock_loc_id }), forecastHref(id, w1.id));
  // Locations of two warehouses, several warehouses or a place of none: the page's own default warehouse.
  assert.equal(target({ location: [w1.lot_stock_id, w2.lot_stock_id] }), forecastHref(id));
  assert.equal(target({ warehouse_id: [w1.id, w2.id] }), forecastHref(id));
  assert.equal(target({ location: 'no such place' }), forecastHref(id));
});

test('Available Products and the Stock list On Hand read the context, the stored quantity stays', () => {
  const { db: base, w1, w2, id } = scenario();
  const other = goods(base, { name: 'Only First' });
  const db = receive(other.db, w1, other.id, 5);
  const available = filtersOf('real_stock_available');
  const negative = filtersOf('real_stock_negative');
  const pick = (filter, context) => {
    const scoped = inContext(db, context);
    return search(scoped, 'product').filter((r) => filter.fn(r, scoped)).map((r) => r.id);
  };
  assert.ok(pick(available, {}).includes(other.id));
  assert.ok(pick(available, { warehouse_id: w2.id }).includes(id));
  assert.ok(!pick(available, { warehouse_id: w2.id }).includes(other.id));
  assert.ok(!pick(available, { location: w2.lot_stock_id }).includes(id));
  assert.ok(pick(available, { location: w2.wh_input_stock_loc_id }).includes(id));
  assert.ok(pick(negative, { warehouse_id: w1.id }).includes(id));
  assert.ok(!pick(negative, { warehouse_id: w2.id }).includes(id));

  const leaf = findLeaf(apps.find((a) => a.id === 'inventory'), 'stock');
  const onHand = { ...models.product.fields.qty_available, ...leaf.listFields.qty_available };
  const stored = read(db, 'product', id).qty_available;
  assert.equal(onHand.compute(read(db, 'product', id), db), 13);
  assert.equal(onHand.compute(read(db, 'product', id), inContext(db, { warehouse_id: w2.id })), 3);
  assert.equal(onHand.compute(read(db, 'product', id), inContext(db, { warehouse_id: w1.id })), 10);
  assert.equal(onHand.compute(read(db, 'product', other.id), inContext(db, { location: w2.lot_stock_id })), 0);
  // The product's own field, which stock moves and reservations read, is the stored number in every context.
  assert.equal(read(inContext(db, { warehouse_id: w2.id }), 'product', id).qty_available, stored);
  assert.equal(models.product.fields.qty_available.compute, undefined);
});

test('a location context counts every place below it, transit ones too, as Odoo _get_domain_locations_new does', () => {
  const { db: base, w2, id } = scenario();
  const transit = create(base, 'stock.location', { name: 'Between Sites', usage: 'transit', parent_id: null });
  const quant = create(transit.db, 'stock.quant', { product_id: id, location_id: transit.id, quantity: 7, company_id: 1 });
  const db = quant.db;
  assert.equal(productStockFigures(db, id, { location: transit.id }).qty_available, 7);
  // Without a location only internal places count, so the transit stock stays out of the company and warehouse figures.
  assert.equal(productStockFigures(db, id).qty_available, 13);
  assert.equal(productStockFigures(db, id, { warehouse_id: w2.id }).qty_available, 3);
});

test('the product search has the Available Products and Negative Forecasted Quantity filters', () => {
  const { db, id } = scenario();
  const other = goods(db, { name: 'Empty' });
  const filters = models.product.filters.flat();
  const pick = (fid) => search(other.db, 'product').filter((r) => filters.find((f) => f.id === fid).fn(r, other.db)).map((r) => r.id);
  assert.ok(pick('real_stock_negative').includes(id));
  assert.ok(!pick('real_stock_negative').includes(other.id));
  assert.ok(!pick('real_stock_available').includes(other.id));
  // The Products list is Odoo's product.template list, which has no Forecasted column (Inventory > Stock has).
  assert.ok(!(models.product.optionalList ?? []).includes('virtual_available'));
});

test('Inventory > Stock lists storable goods with On Hand, Free to Use, Incoming and Outgoing, Forecasted on demand', async () => {
  const { visibleListColumns } = await import('./views/List.jsx');
  const { db, id } = scenario();
  const leaf = findLeaf(apps.find((a) => a.id === 'inventory'), 'stock');
  const service = create(db, 'product', { name: 'Advice', type: 'service' });
  const untracked = goods(service.db, { name: 'Loose', is_storable: false });
  const shown = search(untracked.db, 'product').filter(leaf.domain).map((r) => r.id);
  assert.ok(shown.includes(id));
  assert.ok(!shown.includes(service.id));
  assert.ok(!shown.includes(untracked.id));
  const { cols, optionalCols } = visibleListColumns(models.product, db, {}, { list: leaf.list, listFields: leaf.listFields });
  assert.deepEqual(cols, ['name', 'qty_available', 'free_qty', 'incoming_qty', 'outgoing_qty', 'uom_id']);
  assert.deepEqual(optionalCols.map(([f]) => f), ['categ', 'incoming_qty', 'outgoing_qty', 'virtual_available', 'uom_id']);
  assert.deepEqual(visibleListColumns(models.product, db, { virtual_available: true }, { list: leaf.list, listFields: leaf.listFields }).cols.at(-2), 'virtual_available');
  assert.equal(leaf.listLabels.name, 'Product');
});
