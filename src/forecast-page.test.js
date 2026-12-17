import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search, setActiveCompany, updateSettings, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, shiftMonth, today } from './models/common.js';
import { orderOrderpoints } from './models/orderpoint.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse, ensureWarehouseLocations } from './models/warehouse.js';
import { heldQty, reservePicking } from './models/picking.js';
import { reserveProduct, unreserveProduct } from './models/picking-product.js';
import { forecastReport, productQuantities } from './models/stock-forecast-report.js';
import { forecastSeries } from './models/stock-forecast-series.js';
import { forecastHref } from './models/forecast-pool.js';
import { forecastSummary, forecastWarehouse, forecastWarehouses } from './models/stock-forecast-page.js';
import { applyDiff, diffDb } from './sync.js';
import { setupDom, find, waitFor } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const at = (n) => addDays(today(), n);
const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => btn(model, label).run(db, read(db, model, id), ...rest).db;
const EMPTY = ['stock.picking', 'stock.quant', 'stock.lot', 'stock.scrap', 'mrp.production', 'stock.valuation.layer', 'stock.warehouse.orderpoint'];

function twoWarehouses() {
  let db = ensureMainWarehouse(seed());
  db = { ...db, records: { ...db.records, ...Object.fromEntries(EMPTY.map((m) => [m, []])) } };
  const w1 = search(db, 'stock.warehouse')[0];
  const second = create(db, 'stock.warehouse', { name: 'Second', code: 'W2' });
  db = ensureWarehouseLocations(second.db, second.id);
  return { db, w1: read(db, 'stock.warehouse', w1.id), w2: read(db, 'stock.warehouse', second.id) };
}
function goods(db, vals = {}) {
  const r = create(db, 'product', { name: 'Forecast Item', type: 'goods', qty_available: 0, cost: 10, ...vals });
  return { db: r.db, id: r.id };
}
const TYPES = { incoming: 'in_type_id', outgoing: 'out_type_id', internal: 'int_type_id' };
function transfer(db, w, picking_type, move_ids, vals = {}) {
  const place = picking_type === 'incoming' ? { location_dest_id: w.lot_stock_id } : { location_id: w.lot_stock_id };
  const r = create(db, 'stock.picking', { picking_type, picking_type_id: w[TYPES[picking_type]], state: 'waiting', scheduled_date: today(), ...place, move_ids, ...vals });
  return { db: r.db, id: r.id };
}
function receive(db, w, product_id, qty, { date = today(), ...vals } = {}) {
  const r = transfer(db, w, 'incoming', [{ product_id, qty }], { state: 'ready', scheduled_date: date, ...vals });
  return run(r.db, 'stock.picking', r.id, 'Validate', [], { date });
}
const numbers = (db, id, warehouseId) => { const q = productQuantities(db, id, { warehouseId }); return [q.onHand, q.incoming, q.outgoing, q.forecasted]; };
const kinds = (db, id, warehouseId) => forecastReport(db, id, { warehouseId }).lines.map((l) => [l.kind, l.qty]);
const valueOn = (series, date) => series.find((d) => d.date === date).qty;

/** The scenario observed on the running Odoo on 2026-12-17. */
function measured() {
  const { db: base, w1, w2 } = twoWarehouses();
  const p = goods(base);
  let db = receive(p.db, w1, p.id, 10);
  db = receive(db, w2, p.id, 3, { location_dest_id: w2.wh_input_stock_loc_id });
  const soon = transfer(db, w1, 'outgoing', [{ product_id: p.id, qty: 4 }], { scheduled_date: at(3) });
  const coming = transfer(soon.db, w1, 'incoming', [{ product_id: p.id, qty: 6 }], { state: 'ready', scheduled_date: at(5) });
  const late = transfer(coming.db, w1, 'outgoing', [{ product_id: p.id, qty: 20 }], { scheduled_date: at(-2) });
  db = run(late.db, 'stock.picking', soon.id, 'Check Availability');
  db = run(db, 'stock.picking', late.id, 'Check Availability');
  return { db, w1, w2, id: p.id, soon: soon.id, late: late.id };
}

test('MEASURED each warehouse has its own numbers and lines, the product keeps the company total', () => {
  const { db, w1, w2, id } = measured();
  assert.deepEqual(numbers(db, id, w1.id), [10, 6, 24, -8]);
  assert.deepEqual(numbers(db, id, w2.id), [3, 0, 0, 3]);
  assert.deepEqual(numbers(db, id), [13, 6, 24, -5]);
  assert.equal(read(db, 'product', id).virtual_available, -5);
  assert.deepEqual(kinds(db, id, w1.id), [['reserved', 6], ['supply', 6], ['not_available', 8], ['reserved', 4]]);
  assert.deepEqual(kinds(db, id, w2.id), [['free_transit', 3]]);
  const [reserved, supply] = forecastReport(db, id, { warehouseId: w1.id }).lines;
  assert.equal(reserved.deliveryLate, true);
  assert.equal(supply.late, true);
});

test('MEASURED the chart goes from three months back to three months ahead', () => {
  const { db, w1, w2, id } = measured();
  const series = forecastSeries(db, id, { warehouseId: w1.id });
  assert.equal(series[0].date, shiftMonth(today(), -3));
  assert.equal(series.at(-1).date, shiftMonth(today(), 3));
  assert.equal(new Set(series.map((d) => d.date)).size, series.length);
  assert.deepEqual([-3, -2, -1, 0, 2, 3, 4, 5].map((n) => valueOn(series, at(n))), [0, -20, -20, -10, -10, -14, -14, -8]);
  assert.equal(series.at(-1).qty, -8);
  const other = forecastSeries(db, id, { warehouseId: w2.id });
  assert.deepEqual([-1, 0, 80].map((n) => valueOn(other, at(n))), [0, 3, 3]);
});

test('the chart ends on the forecasted quantity whatever moved the stock', () => {
  const { db: base, w1, w2 } = twoWarehouses();
  const made = goods(base, { name: 'Table' });
  const part = goods(made.db, { name: 'Leg' });
  let db = receive(part.db, w1, part.id, 40, { date: at(-30) });
  // A count, a scrap, a delivery and its return, production, a move to the other warehouse, and plans of each kind.
  const quant = search(db, 'stock.quant').find((q) => q.product_id === part.id);
  db = write(db, 'stock.quant', quant.id, { inventory_quantity: 37, inventory_quantity_set: true });
  db = btn('stock.quant', 'Apply').run(db, read(db, 'stock.quant', quant.id)).db;
  const sent = transfer(db, w1, 'outgoing', [{ product_id: part.id, qty: 5 }]);
  db = run(reservePicking(sent.db, read(sent.db, 'stock.picking', sent.id)), 'stock.picking', sent.id, 'Validate', [], { date: today() });
  const moved = transfer(db, w1, 'internal', [{ product_id: part.id, qty: 8 }], { location_dest_id: w2.lot_stock_id });
  db = run(reservePicking(moved.db, read(moved.db, 'stock.picking', moved.id)), 'stock.picking', moved.id, 'Validate', [], { date: today() });
  const bom = create(db, 'mrp.bom', { name: 'Table', product_id: made.id, product_qty: 1, components: [{ product_id: part.id, qty: 4 }] });
  const order = create(bom.db, 'mrp.production', { product_id: made.id, bom_id: bom.id, product_qty: 2 });
  db = run(order.db, 'mrp.production', order.id, 'Confirm');
  db = run(db, 'mrp.production', order.id, 'Produce');
  const next = create(db, 'mrp.production', { product_id: made.id, bom_id: bom.id, product_qty: 3 });
  db = run(next.db, 'mrp.production', next.id, 'Confirm');
  db = transfer(db, w1, 'internal', [{ product_id: part.id, qty: 2 }], { location_dest_id: w2.lot_stock_id, scheduled_date: at(4) }).db;
  db = transfer(db, w1, 'outgoing', [{ product_id: part.id, qty: 50 }], { state: 'draft' }).db;
  assert.deepEqual(numbers(db, part.id, w1.id), [16, 0, 14, 2]);
  assert.deepEqual(numbers(db, part.id, w2.id), [8, 2, 0, 10]);
  assert.deepEqual(numbers(db, made.id, w1.id), [2, 3, 0, 5]);
  for (const id of [part.id, made.id]) for (const w of [w1.id, w2.id, null]) {
    const series = forecastSeries(db, id, { warehouseId: w });
    assert.equal(series.at(-1).qty, productQuantities(db, id, { warehouseId: w }).forecasted, `product ${id} warehouse ${w}`);
    assert.equal(series[0].qty, 0, `product ${id} warehouse ${w} starts empty`);
  }
  assert.equal(valueOn(forecastSeries(db, part.id, { warehouseId: w1.id }), at(-10)), 40);
});

test('a resupply on its way counts out of one warehouse and into the other', () => {
  const { db: base, w1, w2 } = twoWarehouses();
  let db = write(base, 'stock.warehouse', w1.id, { resupply_wh_ids: [w2.id] });
  const route = search(db, 'stock.route').find((r) => r.supplied_wh_id === w1.id && r.supplier_wh_id === w2.id);
  const p = goods(db);
  db = receive(p.db, w2, p.id, 9);
  const rule = create(db, 'stock.warehouse.orderpoint', { product_id: p.id, warehouse_id: w1.id, location_id: w1.lot_stock_id, product_min_qty: 5, product_max_qty: 5, route_id: 'resupply', resupply_route_id: route.id });
  db = orderOrderpoints(rule.db, [rule.id]);
  db = transfer(db, w1, 'outgoing', [{ product_id: p.id, qty: 4 }], { scheduled_date: at(6) }).db;
  assert.deepEqual(numbers(db, p.id, w1.id), [0, 5, 4, 1]);
  assert.deepEqual(numbers(db, p.id, w2.id), [9, 0, 5, 4]);
  assert.deepEqual(kinds(db, p.id, w1.id), [['supply', 4], ['unused_supply', 1]]);
  assert.deepEqual(kinds(db, p.id, w2.id), [['reserved', 5], ['free_stock', 4]]);
});

test('a warehouse of another company, an archived one or none falls back to the first', () => {
  const { db: base, w1, w2 } = twoWarehouses();
  const company = createCompany(base, { name: 'Branch' });
  const foreign = search(company.db, 'stock.warehouse', { includeArchived: true }).find((w) => w.company_id === company.id);
  assert.deepEqual(forecastWarehouses(company.db).map((w) => w.id), [w1.id, w2.id]);
  for (const id of [null, 999, foreign?.id]) assert.equal(forecastWarehouse(company.db, id).id, w1.id);
  assert.equal(forecastWarehouse(company.db, w2.id).id, w2.id);
  assert.equal(forecastWarehouse(write(company.db, 'stock.warehouse', w2.id, { active: false }), w2.id).id, w1.id);
});

test('stock of another company is in no number of the page', () => {
  const { db: base, w1 } = twoWarehouses();
  const company = createCompany(base, { name: 'Branch' });
  let db = ensureMainWarehouse(company.db, company.id);
  let w = search(db, 'stock.warehouse', { includeArchived: true }).find((x) => x.company_id === company.id);
  if (!w.lot_stock_id) { db = ensureWarehouseLocations(db, w.id); w = read(db, 'stock.warehouse', w.id); }
  const p = goods(db);
  setActiveCompany(company.id);
  try { db = receive(p.db, w, p.id, 7, { company_id: company.id }); } finally { setActiveCompany(null); }
  assert.deepEqual(numbers(db, p.id, w1.id), [0, 0, 0, 0]);
  assert.ok(forecastSeries(db, p.id, { warehouseId: w1.id }).every((d) => d.qty === 0));
  assert.equal(productQuantities(db, p.id, { companyId: company.id, warehouseId: w.id }).onHand, 7);
});

test('the footer adds drafts and quotations of the warehouse, and leaves the empty ones out', () => {
  const { db, w1, w2, id } = measured();
  const summary = (d, w) => forecastSummary(d, forecastReport(d, id, { warehouseId: w.id }).header, { warehouse: w });
  assert.deepEqual(summary(db, w1).footer.map((r) => [r.label, r.qty]), [['Forecasted Inventory', -8], ['Forecasted with Pending', -8]]);
  let next = transfer(db, w1, 'incoming', [{ product_id: id, qty: 5 }], { state: 'draft' }).db;
  next = transfer(next, w1, 'outgoing', [{ product_id: id, qty: 1 }], { state: 'draft' }).db;
  next = create(next, 'purchase.order', { partner_id: 1, warehouse_id: w1.id, order_line: [{ product_id: id, qty: 12, price_unit: 10 }] }).db;
  next = create(next, 'purchase.order', { partner_id: 1, warehouse_id: w2.id, order_line: [{ product_id: id, qty: 2, price_unit: 10 }] }).db;
  next = create(next, 'sale.order', { partner_id: 1, order_line: [{ product_id: id, qty: 3, price_unit: 20 }] }).db;
  assert.deepEqual(summary(next, w1).footer.map((r) => [r.label, r.qty]), [
    ['Forecasted Inventory', -8], ['Incoming Draft Transfer', 5], ['Outgoing Draft Transfer', -1],
    ['Incoming Draft RFQ', 12], ['Outgoing Draft Sales Orders', -3], ['Forecasted with Pending', 5]]);
  assert.deepEqual(summary(next, w2).footer.map((r) => r.qty), [3, 2, 5]);
  assert.equal(summary(next, w1).value, 100);
  assert.equal(summary(next, w1).leadDays, 0);
});

test('Reserve and Unreserve on a row change only its product, also through a sync by an inventory user', () => {
  const { db: base, w1 } = twoWarehouses();
  const a = goods(base, { name: 'A' });
  const b = goods(a.db, { name: 'B' });
  let db = receive(receive(b.db, w1, a.id, 10), w1, b.id, 10);
  const out = transfer(db, w1, 'outgoing', [{ product_id: a.id, qty: 4 }, { product_id: b.id, qty: 12 }]);
  db = out.db;
  const held = (d) => { const r = read(d, 'stock.picking', out.id); return [r.state, ...r.move_ids.map((l) => heldQty(r, l))]; };
  const synced = (from, to) => {
    const res = applyDiff(from, diffDb(from, to), { isAdmin: false, author: 'Stock' });
    assert.deepEqual(held(res.db ?? res), held(to));
  };
  const onlyA = reserveProduct(db, out.id, a.id);
  assert.deepEqual(held(onlyA), ['ready', 4, 0]);
  synced(db, onlyA);
  const both = reserveProduct(onlyA, out.id, b.id);
  assert.deepEqual(held(both), ['ready', 4, 10]);
  synced(onlyA, both);
  const onlyB = unreserveProduct(both, out.id, a.id);
  assert.deepEqual(held(onlyB), ['ready', 0, 10]);
  synced(both, onlyB);
  assert.equal(productQuantities(onlyB, a.id, { warehouseId: w1.id }).free, 10);
  assert.deepEqual(held(unreserveProduct(onlyB, out.id, b.id)), ['waiting', 0, 0]);
  // The rest arrives: the transfer holds everything, and its lines look as Check Availability leaves them.
  const full = reserveProduct(receive(both, w1, b.id, 5), out.id, b.id);
  assert.deepEqual(held(full), ['ready', 4, 12]);
  assert.ok(read(full, 'stock.picking', out.id).move_ids.every((l) => l.auto_qty == null && l.quantity == null));
  assert.throws(() => reserveProduct(reserveProduct(unreserveProduct(both, out.id, b.id), out.id, b.id), 9999, b.id), /open transfers/);
});

test('a transfer that ships everything at once stays waiting until all its products are reserved', () => {
  const { db: base, w1 } = twoWarehouses();
  const a = goods(base, { name: 'A' });
  const b = goods(a.db, { name: 'B' });
  let db = receive(receive(b.db, w1, a.id, 10), w1, b.id, 10);
  const out = transfer(db, w1, 'outgoing', [{ product_id: a.id, qty: 4 }, { product_id: b.id, qty: 5 }], { move_type: 'one' });
  db = reserveProduct(out.db, out.id, a.id);
  assert.equal(read(db, 'stock.picking', out.id).state, 'waiting');
  assert.deepEqual(kinds(db, a.id, w1.id), [['reserved', 4], ['free_stock', 6]]);
  db = reserveProduct(db, out.id, b.id);
  assert.equal(read(db, 'stock.picking', out.id).state, 'ready');
  db = unreserveProduct(db, out.id, b.id);
  assert.deepEqual([read(db, 'stock.picking', out.id).state, productQuantities(db, a.id).free, productQuantities(db, b.id).free], ['waiting', 6, 10]);
});

test('reserving one product looks at what every product takes of a package', () => {
  const { db: base, w1 } = twoWarehouses();
  const a = goods(base, { name: 'A' });
  const b = goods(a.db, { name: 'B' });
  const pallet = create(b.db, 'stock.quant.package', { name: 'PALLET' });
  const box = create(pallet.db, 'stock.quant.package', { name: 'BOX', parent_package_id: pallet.id });
  const quant = (db, product_id, quantity, package_id) => create(db, 'stock.quant', { product_id, quantity, package_id, location_id: w1.lot_stock_id, company_id: 1 }).db;
  const stocked = quant(quant(box.db, a.id, 10, box.id), b.id, 5, box.id);
  const ask = (qtyA) => transfer(stocked, w1, 'outgoing', [{ product_id: a.id, qty: qtyA }, { product_id: b.id, qty: 5 }]);
  const boxOf = (db, id) => [read(db, 'stock.quant.package', box.id).package_dest_id ?? null, ...read(db, 'stock.picking', id).move_ids.map((l) => l.result_package_id ?? null)];
  // All of both products: the box goes whole with the second one, and its pallet with it.
  const all = ask(10);
  const one = reserveProduct(all.db, all.id, b.id);
  assert.deepEqual(boxOf(one, all.id), [null, null, null]);
  const both = reserveProduct(one, all.id, a.id);
  assert.deepEqual(boxOf(both, all.id), boxOf(reservePicking(all.db, read(all.db, 'stock.picking', all.id)), all.id));
  assert.deepEqual(boxOf(both, all.id), [pallet.id, box.id, box.id]);
  assert.deepEqual(boxOf(unreserveProduct(both, all.id, a.id), all.id), [null, null, null]);
  // Only a part of A: the box stays, even when a line says its goods leave in it.
  const part = ask(4);
  const named = write(part.db, 'stock.picking', part.id, { move_ids: [{ product_id: a.id, qty: 4, package_id: box.id, result_package_id: box.id }, { product_id: b.id, qty: 5 }] });
  const held = reserveProduct(reserveProduct(named, part.id, a.id), part.id, b.id);
  assert.equal(boxOf(held, part.id)[0], null);
});

test('Value On Hand counts each lot at its own cost, in the warehouse shown', () => {
  const { db: base, w1, w2 } = twoWarehouses();
  const p = goods(base, { tracking: 'lot', lot_valuated: true });
  const lot = (db, w, name, unit_cost) => {
    const made = create(db, 'stock.lot', { name, product_id: p.id, company_id: 1 });
    const priced = { ...made.db, records: { ...made.db.records, 'stock.lot': made.db.records['stock.lot'].map((l) => (l.id === made.id ? { ...l, cost: unit_cost } : l)) } };
    return create(priced, 'stock.quant', { product_id: p.id, lot_id: made.id, quantity: 5, location_id: w.lot_stock_id, company_id: 1 }).db;
  };
  const db = lot(lot(p.db, w1, 'CHEAP', 10), w2, 'DEAR', 30);
  const value = (warehouse) => forecastSummary(db, forecastReport(db, p.id, { warehouseId: warehouse?.id }).header, { warehouse }).value;
  assert.deepEqual([value(w1), value(w2), value(null)], [50, 150, 200]);
});

test('reservations of a product without quants count in the main warehouse only', () => {
  const { db: base, w1, w2 } = twoWarehouses();
  const p = goods(base, { qty_available: 10 });
  const loose = { ...p.db, records: { ...p.db.records, 'stock.quant': p.db.records['stock.quant'].filter((q) => q.product_id !== p.id) } };
  const out = transfer(loose, w1, 'outgoing', [{ product_id: p.id, qty: 4 }], { state: 'ready' });
  const coming = transfer(out.db, w2, 'incoming', [{ product_id: p.id, qty: 3 }], { state: 'ready' });
  const free = (w) => productQuantities(coming.db, p.id, { warehouseId: w.id }).free;
  assert.deepEqual([free(w1), free(w2)], [6, 0]);
});

test('the rule opens the page on its warehouse, the product on the first one', () => {
  const { db, w2, id } = measured();
  const rule = create(db, 'stock.warehouse.orderpoint', { product_id: id, warehouse_id: w2.id, location_id: w2.lot_stock_id, product_min_qty: 1, product_max_qty: 2 });
  assert.equal(btn('stock.warehouse.orderpoint', 'Forecast Report').run(rule.db, read(rule.db, 'stock.warehouse.orderpoint', rule.id)).go, forecastHref(id, w2.id));
  const action = models['stock.warehouse.orderpoint'].listActions.find((x) => x.label === 'Forecast Report');
  assert.equal(action.run(rule.db, [rule.id]).go, forecastHref(id, w2.id));
  assert.equal(models.product.form.smart.find((s) => s.label === 'Forecasted').target({ id }), `inventory/forecast?product_id=${id}`);
});

test('the time of the chart grows with the number of moves, not with its square', () => {
  const { db: base, w1 } = twoWarehouses();
  const p = goods(base);
  // The best of five on a fresh database each, compared with a tenth of the moves: a limit in milliseconds would measure how busy the machine is.
  const best = (count) => {
    const pickings = Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `P${i}`, company_id: 1, picking_type: i % 2 ? 'outgoing' : 'incoming', state: i % 4 < 2 ? 'done' : 'waiting',
      date_done: at(-(i % 80)), scheduled_date: at(i % 80), ...(i % 2 ? { location_id: w1.lot_stock_id } : { location_dest_id: w1.lot_stock_id }), move_ids: [{ product_id: p.id, qty: 1 }] }));
    return Math.min(...Array.from({ length: 5 }, () => {
      const fresh = { ...p.db, records: { ...p.db.records, 'stock.picking': pickings } };
      const t0 = performance.now();
      assert.equal(forecastSeries(fresh, p.id, { warehouseId: w1.id }).at(-1).qty, 0);
      return performance.now() - t0;
    }));
  };
  best(2000);
  const [small, large] = [best(2000), best(20000)];
  // Ten times the moves take about ten times as long; a pass over all moves for each move would take a hundred.
  assert.ok(large < 40 * small, `2,000 moves: ${small.toFixed(1)} ms, 20,000 moves: ${large.toFixed(1)} ms`);
});

test('the page shows the warehouse of its address, reserves from a row, and exports no button', async () => {
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_, tag) => makeEl(tag);
  const container = makeEl('div');
  container.ownerDocument = globalThis.document;
  globalThis.document.body = makeEl('body');
  globalThis.scrollTo = () => {};
  globalThis.location = { hash: '#/inventory', replace(h) { this.hash = h; } };
  globalThis.window.location = globalThis.location;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { tableToRows } = await import('./csv.js');
  await initStore();
  const { db, w1, w2, id, late } = measured();
  await commit(updateSettings(db, { current_company_id: 1, allowed_company_ids: [1] }));
  const props = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  const go = (hash) => React.act(async () => { location.hash = hash; window.dispatchEvent(new Event('hashchange')); });
  const button = (label) => find(container, (n) => n.tagName === 'BUTTON' && n.textContent === label);
  location.hash = forecastHref(id);
  const { App } = await import('./App.jsx');
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(App)));
    assert.ok(await waitFor(React, () => container.textContent.includes('Forecasted with Pending')));
    assert.ok(container.textContent.includes('-8 Units'));
    const chart = find(container, (n) => n.tagName?.toLowerCase() === 'svg' && props(n)?.role === 'img');
    assert.match(props(chart)['aria-label'], /^Forecasted quantity per day\. .*: 0, .*: -20, .*: -10, .*: -14, .*: -8$/);
    await React.act(async () => props(button('Unreserve')).onClick());
    assert.equal(read(getDb(), 'stock.picking', late).state, 'waiting');
    await React.act(async () => props(button('Reserve')).onClick());
    assert.equal(heldQty(read(getDb(), 'stock.picking', late), read(getDb(), 'stock.picking', late).move_ids[0]), 6);
    const rows = tableToRows(find(container, (n) => n.tagName === 'TABLE'));
    assert.ok(rows.some((r) => r[0] === 'Forecasted with Pending' && r[2] === '-8'));
    assert.ok(!rows.flat().some((c) => /★|eserve$/.test(c)));
    assert.ok(rows.every((r) => r.length === 5), 'the actions column is not exported');
    await go(forecastHref(id, w2.id));
    assert.ok(await waitFor(React, () => container.textContent.includes('Free Stock in Transit')));
    const chooser = find(container, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Warehouse');
    assert.equal(props(chooser).value, w2.id);
    await React.act(async () => props(chooser).onChange({ target: { value: String(w1.id) } }));
    assert.equal(location.hash, forecastHref(id, w1.id));
    await go('#/inventory');
    await commit(write(getDb(), 'stock.warehouse', w2.id, { active: false }));
    await go(forecastHref(id, w2.id));
    assert.ok(await waitFor(React, () => container.textContent.includes('-8 Units')));
    assert.equal(find(container, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Warehouse'), null);
  } finally {
    await React.act(async () => root.unmount());
  }
});
