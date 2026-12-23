// Printed inventory documents, as measured on Odoo 20 (WH/OUT/00068: 10, 5 and 2 ordered; 4, 0 and 2 delivered).
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, updateSettings } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { code128 } from './code128.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { reservePicking, returnPicking } from './models/picking.js';
import { batchOperations, deliverySlip, packageContents, pickingOperations, returnSlip, stockDocument } from './models/stock-print.js';

const pick = (db, id) => read(db, 'stock.picking', id);
const press = (db, id, label, opts = {}) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, pick(db, id), undefined, opts);
const slipRows = (db, id) => deliverySlip(db, pick(db, id)).rows.map((r) => [r.product, r.ordered, r.delivered]);

function env() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const ids = {};
  for (const [key, vals] of [['a', {}], ['b', { barcode: '6001234567890' }], ['lot', { tracking: 'lot' }]]) {
    const p = create(db, 'product', { name: `Print ${key}`, type: 'goods', qty_available: 0, cost: 5, ...vals });
    db = p.db; ids[key] = p.id;
  }
  const address = create(db, 'res.partner', { name: 'Main store', street: 'Dock 4' });
  db = write(address.db, 'stock.warehouse', wh.id, { partner_id: address.id });
  const shelf = create(db, 'stock.location', { name: 'A', parent_id: wh.lot_stock_id, usage: 'internal' });
  const r = create(shelf.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: wh.lot_stock_id, move_ids: [
    { product_id: ids.a, qty: 7, location_dest_id: shelf.id }, { product_id: ids.a, qty: 13 }, { product_id: ids.b, qty: 20 }, { product_id: ids.lot, qty: 5, lot_name: 'LOT-1' }] });
  return { db: press(r.db, r.id, 'Validate').db, wh, shelf: shelf.id, address: address.id, receipt: r.id, ...ids };
}
const delivery = (e, vals = {}) => {
  const d = create(e.db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', origin: 'S1', location_id: e.wh.lot_stock_id,
    move_ids: [{ product_id: e.a, qty: 10 }, { product_id: e.b, qty: 5 }, { product_id: e.lot, qty: 2 }], ...vals });
  return { draft: d.db, db: reservePicking(d.db, pick(d.db, d.id)), id: d.id };
};
/** Deliver 4 of the first product, none of the second and all of the third, with a backorder. */
const partly = (d, e) => {
  let left = 4;
  const move_ids = pick(d.db, d.id).move_ids.map((l) => {
    if (l.product_id === e.lot) return { ...l, quantity: 2 };
    if (l.product_id === e.b) return { ...l, quantity: 0 };
    const quantity = Math.min(left, l.qty); left -= quantity;
    return { ...l, quantity };
  });
  return press(write(d.db, 'stock.picking', d.id, { move_ids }), d.id, 'Validate', { backorder: true }).db;
};

test('code 128 bars are the ones Odoo prints', () => {
  assert.equal(code128('WH/OUT/ABCxyz').join(''), '2112143113212311131132221331212131312133111132221113231311231313214212112121412141213122122331112');
  assert.equal(code128('OBTRETU').join(''), '2112141331211311232133112311311321132133112131312221222331112');
  assert.equal(code128('~{q|J#K^M]p`_Vwk}Zz').join(''), '2112141311414121211211421111431121331212231123314311111131232214111112421114221112243111234211122412111113413123112141211221322331112');
  assert.equal(code128('شحنة'), null);
  assert.equal(code128(''), null);
});

test('delivery slip: ordered, delivered and what is still to come', () => {
  const e = env();
  const d = delivery(e);
  assert.deepEqual(slipRows(d.draft, d.id), [['Print a', 10, 0], ['Print b', 5, 0], ['Print lot', 2, 0]]);
  assert.deepEqual(slipRows(d.db, d.id), [['Print a', 10, 10], ['Print b', 5, 5], ['Print lot', 2, 2]]);
  const db = partly(d, e);
  assert.deepEqual(slipRows(db, d.id), [['Print a', 10, 4], ['Print lot', 2, 2]]);
  const remaining = (data) => Object.fromEntries(deliverySlip(data, pick(data, d.id)).remaining.map((r) => [r.product, r.qty]));
  assert.deepEqual(remaining(db), { 'Print a': 6, 'Print b': 5 });
  const back = search(db, 'stock.picking').find((p) => p.backorder_id === d.id);
  const all = press(db, back.id, 'Validate').db;
  assert.deepEqual(remaining(all), {});
  assert.deepEqual(slipRows(all, d.id), [['Print a', 10, 4], ['Print lot', 2, 2]]);
  assert.deepEqual(slipRows(write(db, 'stock.picking', back.id, { state: 'cancel' }), d.id), [['Print a', 4, 4], ['Print lot', 2, 2]]);
});

test('a backorder delivered in parts does not add to what was ordered', () => {
  const e = env();
  let d = delivery(e, { move_ids: [{ product_id: e.b, qty: 10 }] });
  const first = d.id;
  for (const quantity of [4, 2]) {
    const move_ids = pick(d.db, d.id).move_ids.map((l) => ({ ...l, quantity }));
    const db = press(write(d.db, 'stock.picking', d.id, { move_ids }), d.id, 'Validate', { backorder: true }).db;
    d = { db, id: search(db, 'stock.picking').find((p) => p.backorder_id === d.id).id };
  }
  assert.deepEqual(slipRows(d.db, first), [['Print b', 10, 4]]);
  assert.deepEqual(deliverySlip(d.db, pick(d.db, first)).remaining.map((r) => r.qty), [4]);
});

test('a slip with tracked goods names the lots delivered when the setting asks for it', () => {
  const base = env();
  const e = { ...base, db: updateSettings(base.db, { group_lot_on_delivery_slip: true }) };
  const d = delivery(e, { move_ids: [{ product_id: e.lot, qty: 2, lot_name: 'LOT-1' }, { product_id: e.lot, qty: 1, lot_name: 'LOT-2' }, { product_id: e.b, qty: 1 }] });
  const slip = deliverySlip(d.draft, pick(d.draft, d.id));
  assert.deepEqual([slip.showLot, slip.rows.map((r) => [r.product, r.lot, r.ordered])], [true, [['Print lot', 'LOT-1', 2], ['Print lot', 'LOT-2', 1], ['Print b', '', 1]]]);
  const off = deliverySlip(updateSettings(d.draft, { group_lot_on_delivery_slip: false }), pick(d.draft, d.id));
  assert.deepEqual([off.showLot, off.rows.map((r) => [r.product, r.ordered])], [false, [['Print lot', 3], ['Print b', 1]]]);
  const plain = delivery(e, { move_ids: [{ product_id: e.b, qty: 1 }] });
  assert.equal(deliverySlip(plain.db, pick(plain.db, plain.id)).showLot, false);
});

test('old packages and batches print what was typed on them', () => {
  const e = env();
  assert.deepEqual(packageContents(e.db, { id: 999, content: [{ product_id: e.b, qty: 3 }] }).map((r) => [r.product, r.qty]), [['Print b', 3]]);
  assert.equal(batchOperations(e.db, { user: 'Omar', picking_lines: [] }).responsible, 'Omar');
});

test('the address on a slip: the customer, the vendor or the warehouse', () => {
  const e = env();
  const d = delivery(e);
  assert.deepEqual([deliverySlip(d.db, pick(d.db, d.id)).contact.label, deliverySlip(d.db, pick(d.db, d.id)).contact.partner.id], ['Warehouse Address', e.address]);
  const customer = search(e.db, 'res.partner')[0];
  const named = delivery(e, { partner_id: customer.id });
  assert.equal(deliverySlip(named.db, pick(named.db, named.id)).contact.label, 'Delivery Address');
  assert.equal(deliverySlip(e.db, pick(e.db, e.receipt)).title, 'Goods Receipt Note');
  const done = press(named.db, named.id, 'Validate').db;
  assert.equal(returnSlip(done, pick(done, named.id)).address.id, e.address);
});

test('picking operations: a product taken from two places or by lot has a row for each', () => {
  const e = env();
  const d = delivery(e);
  const ops = pickingOperations(d.db, pick(d.db, d.id));
  const of = (name) => ops.products.find((p) => p.product === name);
  assert.equal(of('Print a').qty, 10);
  assert.deepEqual(of('Print a').details.map((l) => [l.from, l.qty]), [['WH/Stock', 3], ['WH/Stock/A', 7]]);
  assert.deepEqual([of('Print b').details, of('Print b').from], [[], 'WH/Stock']);
  assert.deepEqual(of('Print lot').details.map((l) => [l.lot, l.qty]), [['LOT-1', 2]]);
  assert.deepEqual([ops.showFrom, ops.showTo, ops.showBarcode, ops.warehouse], [true, false, true, e.wh.name]);
  assert.deepEqual(pickingOperations(d.draft, pick(d.draft, d.id)).products, []);
  const receipt = pickingOperations(e.db, pick(e.db, e.receipt));
  assert.deepEqual([receipt.showFrom, receipt.showTo], [false, true]);
});

test('packages: goods are listed under their package, and a package lists what it holds', () => {
  const e = env();
  const pack = create(e.db, 'stock.quant.package', { name: 'PACK-9' });
  const d = delivery({ ...e, db: pack.db }, { move_ids: [{ product_id: e.b, qty: 2, result_package_id: pack.id }, { product_id: e.b, qty: 1 }] });
  const slip = deliverySlip(d.db, pick(d.db, d.id));
  assert.deepEqual(slip.packages, ['PACK-9', '']);
  assert.deepEqual(slip.rows.map((r) => [r.package, r.ordered]), [['PACK-9', 2], ['', 1]]);
  const inside = create(pack.db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: e.wh.lot_stock_id, location_dest_id: e.shelf,
    move_ids: [{ product_id: e.b, qty: 4, result_package_id: pack.id }, { product_id: e.lot, qty: 1, lot_name: 'LOT-1', result_package_id: pack.id }] });
  const packed = press(inside.db, inside.id, 'Validate').db;
  assert.deepEqual(packageContents(packed, read(packed, 'stock.quant.package', pack.id)).map((r) => [r.product, r.qty, r.lot]), [['Print b', 4, ''], ['Print lot', 1, 'LOT-1']]);
});

test('batch: transfers, then their lines grouped by the places they go between', () => {
  const e = env();
  const one = delivery(e);
  const two = delivery({ ...e, db: one.db }, { move_ids: [{ product_id: e.b, qty: 1 }] });
  const batch = create(two.db, 'stock.picking.batch', { picking_lines: [{ picking_id: one.id }, { picking_id: two.id }] });
  const data = batchOperations(batch.db, read(batch.db, 'stock.picking.batch', batch.id));
  assert.deepEqual(data.pickings.map((p) => p.id), [one.id, two.id]);
  assert.deepEqual(data.groups.map((g) => [g.from, g.lines.map((l) => l.qty)]), [['WH/Stock', [3, 5, 1, 2]], ['WH/Stock/A', [7]]]);
  assert.deepEqual([data.showLot, data.showBarcode, data.showPackage], [true, true, false]);
});

test('print links and the document they open', () => {
  const e = env();
  const d = delivery(e);
  assert.equal(press(d.db, d.id, 'Print Delivery Slip').go, `#/print/stock.picking/${d.id}?report=slip`);
  assert.equal(models['stock.picking'].listActions.find((a) => a.label === 'Print Operations').run(d.db, [3, 4]).go, '#/print/stock.picking/3,4?report=operations');
  const canReturn = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Print Return Slip').when(pick(db, id), db);
  const done = press(d.db, d.id, 'Validate').db;
  const back = returnPicking(done, pick(done, d.id));
  assert.deepEqual([canReturn(d.db, d.id), canReturn(done, d.id), canReturn(back.db, back.id)], [false, true, false]);
  assert.deepEqual([stockDocument('stock.picking', 'x'), stockDocument('stock.picking.batch'), stockDocument('account.move', 'slip')], ['slip', 'batch', null]);
});
