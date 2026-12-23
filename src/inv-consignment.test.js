import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyInventoryFeatureSettings, inventoryFeature } from './models/inventory-features.js';
import { adjustQuantity, countProduct, stockQuantity, valuationReport } from './models/valuation.js';
import { splitStepMoves } from './models/picking-corrections.js';
import { applyInventory, setInventoryQuantity } from './models/quant.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';
import { returnPicking } from './models/picking.js';
import { unreservePicking } from './models/picking-actions.js';
import { cogsLinesFor } from './models/angloSaxon.js';
import { groupStockByLocation, stockByLocation } from './models/inventory-moves.js';
import { CONSIGNED_CORRECTION, CONSIGNMENT_OFF, consigned } from './models/consignment.js';
import { applyDiff, diffDb } from './sync.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { validateScrap } from './models/scrap.js';
import { today } from './models/common.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest).db;
const quants = (db, product) => search(db, 'stock.quant').filter((q) => q.product_id === product && Math.abs(q.quantity) > 1e-9);
const layersOf = (db, product) => search(db, 'stock.valuation.layer').filter((l) => l.product_id === product);
const stockLocation = (db) => search(db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1 && l.name === 'Stock')?.id
  ?? search(db, 'stock.location').find((l) => l.usage === 'internal' && (l.company_id ?? 1) === 1).id;

function setup({ consignment = true, cost = 10 } = {}) {
  let db = seed();
  if (consignment) db = applyInventoryFeatureSettings(db, { group_stock_tracking_owner: true });
  const vendor = create(db, 'res.partner', { name: 'Consignor Co' });
  const product = create(vendor.db, 'product', { name: 'Consigned widget', type: 'goods', cost, cost_method: 'average', qty_available: 0 });
  return { db: product.db, vendor: vendor.id, product: product.id, stock: stockLocation(product.db) };
}

/** A receipt validated with the given Assign Owner. */
function receipt(db, product, qty, owner = null, extra = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', ...(owner ? { owner_id: owner } : {}), move_ids: [{ product_id: product, qty, ...extra }] });
  return { db: run(made.db, 'stock.picking', made.id, 'Validate'), id: made.id };
}

function delivery(db, product, qty, line = {}) {
  const made = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: product, qty, ...line }] });
  return { db: run(made.db, 'stock.picking', made.id, 'Mark as Todo'), id: made.id };
}

test('the Consignment setting is off by default and switches on like the other Inventory features', () => {
  const db = seed();
  assert.equal(inventoryFeature(db, 'group_stock_tracking_owner'), false);
  assert.equal(inventoryFeature(applyInventoryFeatureSettings(db, { group_stock_tracking_owner: true }), 'group_stock_tracking_owner'), true);
});

test('a receipt with an owner puts the goods on their owner and values nothing', () => {
  const { db: base, vendor, product, stock } = setup();
  const moves = search(base, 'account.move').length;
  const { db, id } = receipt(base, product, 5, vendor);
  const [q] = quants(db, product);
  assert.deepEqual([q.owner_id, q.quantity, q.location_id], [vendor, 5, stock]);
  assert.equal(read(db, 'stock.picking', id).move_ids[0].owner_id, vendor, 'Assign Owner is written on the done lines');
  assert.equal(read(db, 'product', product).qty_available, 5, 'on hand counts the consigned goods');
  assert.equal(stockQuantity(db, read(db, 'product', product)), 0, 'valuation does not');
  assert.equal(layersOf(db, product).length, 0);
  assert.equal(search(db, 'account.move').length, moves, 'no journal entry');
  assert.equal(valuationReport(db)[product]?.qty ?? 0, 0);
  assert.equal(valuationReport(db, { locationId: stock })[product], undefined, 'the location valuation leaves consigned stock out');
  // Own stock received after it is valued on its own, the consigned units never enter the average.
  const own = receipt(db, product, 2).db;
  assert.deepEqual(layersOf(own, product).map((l) => [l.quantity, l.value]), [[2, 20]]);
  assert.equal(read(own, 'product', product).qty_available, 7);
  assert.equal(quants(own, product).length, 2);
});

test('stock assigned to the company itself stays valued', () => {
  const { db: base, product } = setup();
  const partner = read(base, 'res.company', 1).partner_id;
  assert.ok(partner);
  assert.equal(consigned(base, partner, 1), false);
  const { db } = receipt(base, product, 3, partner);
  assert.equal(quants(db, product)[0].owner_id, partner);
  assert.equal(layersOf(db, product).reduce((s, l) => s + l.quantity, 0), 3);
  const out = delivery(db, product, 3);
  assert.equal(read(out.db, 'stock.picking', out.id).move_ids[0].owner_id, partner);
  const done = run(out.db, 'stock.picking', out.id, 'Validate');
  assert.equal(layersOf(done, product).reduce((s, l) => s + l.quantity, 0), 0);
  assert.equal(quants(done, product).length, 0);
});

test('a delivery without an owner reserves consigned stock too and records whose it took; only own goods are valued', () => {
  const { db: base, vendor, product } = setup();
  let db = receipt(base, product, 3).db; // own stock, valued at 10
  db = receipt(db, product, 4, vendor).db;
  const out = delivery(db, product, 5);
  const lines = read(out.db, 'stock.picking', out.id).move_ids;
  assert.equal(read(out.db, 'stock.picking', out.id).state, 'ready');
  assert.deepEqual(lines.map((l) => [l.owner_id ?? null, l.qty]).sort(), [[null, 3], [vendor, 2]].sort());
  // Reserved stock is held per owner: another delivery finds only the consigned rest.
  const other = delivery(out.db, product, 5);
  assert.deepEqual(read(other.db, 'stock.picking', other.id).move_ids.filter((l) => l.quantity).map((l) => [l.owner_id ?? null, l.quantity]), [[vendor, 2]]);
  const done = run(out.db, 'stock.picking', out.id, 'Validate');
  const out_layers = layersOf(done, product).filter((l) => l.kind === 'out');
  assert.deepEqual(out_layers.map((l) => [l.quantity, l.value]), [[-3, -30]]);
  assert.deepEqual(quants(done, product).map((q) => [q.owner_id ?? null, q.quantity]), [[vendor, 2]]);
  assert.equal(read(done, 'product', product).qty_available, 2);
});

test('a line that names an owner takes only that owner\'s stock', () => {
  const { db: base, vendor, product } = setup();
  let db = receipt(base, product, 5).db;
  db = receipt(db, product, 2, vendor).db;
  const out = delivery(db, product, 3, { owner_id: vendor });
  const picking = read(out.db, 'stock.picking', out.id);
  assert.equal(picking.state, 'ready', 'a partial reservation still makes it ready');
  assert.deepEqual(picking.move_ids.map((l) => [l.owner_id ?? null, l.qty, l.quantity ?? null]).sort(), [[vendor, 3, 2]]);
});

test('validation takes stock without an owner for a line without one: the reservation assigns consigned stock', () => {
  const { db: base, vendor, product } = setup();
  const db = receipt(base, product, 4, vendor).db;
  const made = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'waiting', move_ids: [{ product_id: product, qty: 2 }] });
  assert.throws(() => run(made.db, 'stock.picking', made.id, 'Validate'), /Not enough stock for/);
  // A quantity the user sets ships anyway: the stock without an owner goes negative, the vendor's stays (Odoo).
  const forced = write(made.db, 'stock.picking', made.id, { move_ids: [{ product_id: product, qty: 2, quantity: 2 }] });
  assert.deepEqual(quants(run(forced, 'stock.picking', made.id, 'Validate'), product).map((q) => [q.owner_id ?? null, q.quantity]).sort(), [[null, -2], [vendor, 4]].sort());
  const reserved = run(made.db, 'stock.picking', made.id, 'Check Availability');
  assert.equal(read(reserved, 'stock.picking', made.id).move_ids[0].owner_id, vendor);
  const done = run(reserved, 'stock.picking', made.id, 'Validate');
  assert.deepEqual(quants(done, product).map((q) => [q.owner_id, q.quantity]), [[vendor, 2]]);
  assert.equal(layersOf(done, product).length, 0);
});

test('unreserving forgets the owner the reservation found', () => {
  const { db: base, vendor, product } = setup();
  const db = receipt(base, product, 4, vendor).db;
  const out = delivery(db, product, 2);
  assert.equal(read(out.db, 'stock.picking', out.id).move_ids[0].owner_id, vendor);
  const released = unreservePicking(out.db, read(out.db, 'stock.picking', out.id));
  assert.equal(read(released, 'stock.picking', out.id).move_ids[0].owner_id, undefined);
});

test('an internal transfer keeps the owner of the goods it moves', () => {
  const { db: base, vendor, product, stock } = setup();
  const shelf = create(base, 'stock.location', { name: 'Shelf C', usage: 'internal', parent_id: stock, company_id: 1 });
  const db = receipt(shelf.db, product, 4, vendor).db;
  const made = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: stock, location_dest_id: shelf.id, move_ids: [{ product_id: product, qty: 3 }] });
  let next = run(made.db, 'stock.picking', made.id, 'Mark as Todo');
  next = run(next, 'stock.picking', made.id, 'Validate');
  assert.deepEqual(quants(next, product).map((q) => [q.location_id, q.owner_id, q.quantity]).sort(), [[shelf.id, vendor, 3], [stock, vendor, 1]].sort());
  assert.equal(layersOf(next, product).length, 0);
});

test('counting consigned stock moves its owner\'s quant without valuation', () => {
  const { db: base, vendor, product } = setup();
  const db = receipt(base, product, 4, vendor).db;
  const q = quants(db, product)[0];
  let next = write(db, 'stock.quant', q.id, { inventory_quantity: 6 });
  next = applyInventory(next, [q.id], { date: today() });
  assert.equal(read(next, 'stock.quant', q.id).quantity, 6);
  assert.equal(read(next, 'product', product).qty_available, 6);
  const count = search(next, 'stock.picking').at(-1);
  assert.deepEqual([count.origin, count.state, count.move_ids[0].owner_id, count.move_ids[0].qty], ['Physical Inventory', 'done', vendor, 2]);
  assert.equal(layersOf(next, product).length, 0);
  next = setInventoryQuantity(write(next, 'stock.quant', q.id, { inventory_quantity: 1 }), [q.id]);
  next = applyInventory(next, [q.id], { date: today() });
  assert.equal(read(next, 'stock.quant', q.id).quantity, 1);
  assert.equal(layersOf(next, product).length, 0);
});

test('the owner is part of a quant\'s identity and needs the setting', () => {
  const { db: base, vendor, product, stock } = setup({ consignment: false });
  assert.throws(() => create(base, 'stock.quant', { product_id: product, location_id: stock, owner_id: vendor, company_id: 1, quantity: 0 }), new RegExp(CONSIGNMENT_OFF));
  const on = applyInventoryFeatureSettings(base, { group_stock_tracking_owner: true });
  const own = create(on, 'stock.quant', { product_id: product, location_id: stock, company_id: 1, quantity: 0 });
  const owned = create(own.db, 'stock.quant', { product_id: product, location_id: stock, owner_id: vendor, company_id: 1, quantity: 0 });
  assert.throws(() => create(owned.db, 'stock.quant', { product_id: product, location_id: stock, owner_id: vendor, company_id: 1, quantity: 0 }), /already exists/);
  const other = create(owned.db, 'res.partner', { name: 'Second consignor' });
  assert.throws(() => write(other.db, 'stock.quant', own.id, { owner_id: other.id }), /Quant identity cannot change/);
  const shelf = create(other.db, 'stock.location', { name: 'Owner shelf', usage: 'internal', parent_id: stock, company_id: 1 });
  const alone = create(shelf.db, 'stock.quant', { product_id: product, location_id: shelf.id, owner_id: vendor, company_id: 1, quantity: 0 });
  assert.throws(() => write(alone.db, 'stock.quant', alone.id, { owner_id: null }), /Quant identity cannot change/);
  assert.throws(() => create(owned.db, 'stock.quant', { product_id: product, location_id: stock, owner_id: 99999, company_id: 1, quantity: 0 }), /Select an existing owner/);
});

test('a transfer takes an owner only with the setting on, and a done transfer keeps it', () => {
  const { db: off, vendor, product } = setup({ consignment: false });
  const made = create(off, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: product, qty: 1 }] });
  assert.throws(() => write(made.db, 'stock.picking', made.id, { owner_id: vendor }), new RegExp(CONSIGNMENT_OFF));
  assert.throws(() => write(made.db, 'stock.picking', made.id, { move_ids: [{ product_id: product, qty: 1, owner_id: vendor }] }), new RegExp(CONSIGNMENT_OFF));
  const { db, id } = receipt(applyInventoryFeatureSettings(off, { group_stock_tracking_owner: true }), product, 2, vendor);
  assert.throws(() => write(db, 'stock.picking', id, { owner_id: null }), /Completed transfers cannot be changed/);
});

test('owner fields are hidden while the setting is off', () => {
  const { db: off } = setup({ consignment: false });
  const fields = models['stock.picking'].fields;
  assert.equal(fields.owner_id.hideWhen({ picking_type: 'incoming' }, off), true);
  const on = applyInventoryFeatureSettings(off, { group_stock_tracking_owner: true });
  assert.equal(fields.owner_id.hideWhen({ picking_type: 'incoming' }, on), false);
  assert.equal(fields.owner_id.hideWhen({ picking_type: 'outgoing' }, on), true, 'Assign Owner shows on receipts, as in Odoo');
  assert.ok(models['stock.picking'].form.groups.flat().includes('owner_id'), 'the transfer form shows Assign Owner');
  assert.equal(models['stock.quant'].fields.owner_id.hideColumnWhen(off, []), true);
  assert.equal(models['stock.quant'].fields.owner_id.groupByWhen(on), true);
  const columns = (db, type) => fields.move_ids.columnsFor({ picking_type: type, move_ids: [] }, db).map(([k]) => k);
  assert.equal(columns(off, 'outgoing').includes('owner_id'), false);
  assert.equal(columns(on, 'outgoing').includes('owner_id'), true);
  assert.equal(columns(on, 'incoming').includes('owner_id'), false);
});

test('returning a consigned receipt sends back the owner\'s goods without valuation', () => {
  const { db: base, vendor, product } = setup();
  let db = receipt(base, product, 2).db;
  const consignment = receipt(db, product, 3, vendor);
  db = consignment.db;
  const ret = returnPicking(db, read(db, 'stock.picking', consignment.id));
  const draft = read(ret.db, 'stock.picking', ret.id);
  assert.equal(draft.owner_id, vendor);
  assert.ok(draft.move_ids.every((l) => l.owner_id === vendor));
  const done = run(ret.db, 'stock.picking', ret.id, 'Validate');
  assert.deepEqual(quants(done, product).map((q) => [q.owner_id ?? null, q.quantity]), [[null, 2]]);
  assert.deepEqual(layersOf(done, product).map((l) => l.quantity), [2]);
});

test('a backorder of a consigned receipt keeps its owner', () => {
  const { db: base, vendor, product } = setup();
  const made = create(base, 'stock.picking', { picking_type: 'incoming', state: 'ready', owner_id: vendor, move_ids: [{ product_id: product, qty: 5, quantity: 2 }] });
  const db = button('stock.picking', 'Validate').run(made.db, read(made.db, 'stock.picking', made.id), undefined, { backorder: true }).db;
  const backorder = search(db, 'stock.picking').find((p) => p.backorder_id === made.id);
  assert.equal(backorder.owner_id, vendor);
});

test('done quantities of consigned goods are not corrected', () => {
  const { db: base, vendor, product } = setup();
  const { db, id } = receipt(base, product, 3, vendor);
  assert.throws(() => correctDoneQuantities(db, read(db, 'stock.picking', id), [2]), new RegExp(CONSIGNED_CORRECTION));
});

test('Stock by Location shows and groups by owner', () => {
  const { db: base, vendor, product } = setup();
  let db = receipt(base, product, 2).db;
  db = receipt(db, product, 3, vendor).db;
  const rows = stockByLocation(db).filter((r) => r.productId === product);
  assert.deepEqual(rows.map((r) => [r.ownerName, r.quantity]).sort(), [['', 2], ['Consignor Co', 3]].sort());
  const { groups } = groupStockByLocation(rows, 'owner');
  assert.deepEqual(groups.map((g) => [g.label, g.quantity]).sort(), [['Consignor Co', 3], ['No Owner', 2]].sort());
});

test('an invoice books no cost of goods sold for consigned goods delivered', () => {
  const db = { records: {
    'res.company': [{ id: 1, anglo_saxon_accounting: true, currency_id: 1, account_cogs_id: 10, account_stock_output_id: 11, partner_id: 1 }],
    'res.partner': [{ id: 1, name: 'Us' }, { id: 7, name: 'Consignor' }],
    'res.currency': [{ id: 1, rounding: 0.01 }],
    'account.account': [{ id: 10, company_id: 1 }, { id: 11, company_id: 1 }],
    product: [{ id: 1, type: 'goods', cost: 25, valuation: 'real_time' }],
    'sale.order': [{ id: 1, order_line: [{ product_id: 1, sale_line_key: 'one' }] }],
    'stock.picking': [{ id: 1, sale_id: 1, state: 'done', picking_type: 'outgoing', move_ids: [{ product_id: 1, qty: 4, so_line: 0 }, { product_id: 1, qty: 2, so_line: 0, owner_id: 7 }] }],
    'stock.valuation.layer': [{ id: 1, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -4, value: -40 }],
    'account.move': [],
  } };
  const line = { line_id: 'line', product_id: 1, sale_line_key: 'one', qty: 6 };
  const move = { id: 5, company_id: 1, sale_id: 1, move_type: 'out_invoice', invoice_line_ids: [line] };
  const [expense, interim] = cogsLinesFor(db, move);
  assert.deepEqual([expense.debit, interim.credit], [40, 40], 'the consigned units cost nothing; without them the 2 units would cost 25 each');
});

test('a synced receipt validated with an owner in the same diff is accepted with no valuation', () => {
  const { db: base, vendor, product } = setup();
  const made = create(base, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: product, qty: 4 }] });
  let db = applyDiff(base, diffDb(base, made.db), { isAdmin: true, author: 'Admin' });
  const next = run(write(db, 'stock.picking', made.id, { owner_id: vendor }), 'stock.picking', made.id, 'Validate');
  db = applyDiff(db, diffDb(db, next), { isAdmin: false, author: 'Clerk' });
  assert.equal(read(db, 'stock.picking', made.id).state, 'done');
  assert.deepEqual(quants(db, product).map((q) => [q.owner_id, q.quantity]), [[vendor, 4]]);
  assert.equal(layersOf(db, product).length, 0);
  // A client cannot turn its own goods into a partner's afterwards.
  const own = receipt(db, product, 2).db;
  db = applyDiff(db, diffDb(db, own), { isAdmin: false, author: 'Clerk' });
  const q = quants(db, product).find((r) => !r.owner_id);
  const partner = create(db, 'res.partner', { name: 'Another consignor' });
  db = applyDiff(db, diffDb(db, partner.db), { isAdmin: true, author: 'Admin' });
  const forged = { ...db, records: { ...db.records, 'stock.quant': db.records['stock.quant'].map((r) => (r.id === q.id ? { ...r, owner_id: partner.id } : r)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: false, author: 'Clerk' }), /Quant identity cannot change|Stock owned by another partner can only change/);
});

test('a synced diff cannot move consigned stock other than as its transfers say', () => {
  const { db: base, vendor, product } = setup();
  let db = applyDiff(base, diffDb(base, receipt(base, product, 3).db), { isAdmin: true, author: 'Admin' });
  db = applyDiff(db, diffDb(db, receipt(db, product, 4, vendor).db), { isAdmin: true, author: 'Admin' });
  const clerk = { isAdmin: false, author: 'Clerk' };
  // Own goods turned into a partner's by editing quantities, the product total unchanged.
  const own = quants(db, product).find((q) => !q.owner_id);
  const theirs = quants(db, product).find((q) => q.owner_id === vendor);
  const shifted = write(write(db, 'stock.quant', own.id, { quantity: 1 }), 'stock.quant', theirs.id, { quantity: 6 });
  assert.throws(() => applyDiff(db, diffDb(db, shifted), clerk), /Stock owned by another partner can only change through a transfer/);
  // A delivery that took the company's goods cannot claim they were the partner's (and so skip their valuation).
  const made = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', move_ids: [{ product_id: product, qty: 2, owner_id: null }] });
  db = applyDiff(db, diffDb(db, made.db), clerk);
  const shipped = run(write(db, 'stock.picking', made.id, { state: 'ready' }), 'stock.picking', made.id, 'Validate');
  assert.ok(read(shipped, 'stock.picking', made.id).move_ids.every((l) => !l.owner_id));
  const claimed = { ...shipped, records: { ...shipped.records, 'stock.picking': shipped.records['stock.picking'].map((p) => (p.id === made.id ? { ...p, move_ids: p.move_ids.map((l) => ({ ...l, owner_id: vendor })) } : p)), 'stock.valuation.layer': db.records['stock.valuation.layer'], 'account.move': db.records['account.move'] } };
  assert.throws(() => applyDiff(db, diffDb(db, claimed), clerk), /Stock owned by another partner can only change through a transfer|does not match the server computation/);
  // The honest diff goes through.
  db = applyDiff(db, diffDb(db, shipped), clerk);
  assert.deepEqual(quants(db, product).map((q) => [q.owner_id ?? null, q.quantity]).sort(), [[null, 1], [vendor, 4]].sort());
});

test('a synced diff cannot move consigned stock between places without a transfer', () => {
  const { db: base, vendor, product, stock } = setup();
  const shelf = create(base, 'stock.location', { name: 'Shelf D', usage: 'internal', parent_id: stock, company_id: 1 });
  const admin = { isAdmin: true, author: 'Admin' };
  const clerk = { isAdmin: false, author: 'Clerk' };
  let db = applyDiff(base, diffDb(base, shelf.db), admin);
  db = applyDiff(db, diffDb(db, receipt(db, product, 4, vendor).db), admin);
  const theirs = quants(db, product).find((q) => q.owner_id === vendor);
  const placed = create(db, 'stock.quant', { product_id: product, location_id: shelf.id, owner_id: vendor, company_id: 1, quantity: 0 });
  const shifted = write(write(placed.db, 'stock.quant', theirs.id, { quantity: 1 }), 'stock.quant', placed.id, { quantity: 3 });
  assert.throws(() => applyDiff(db, diffDb(db, shifted), clerk), /Stock owned by another partner can only change through a transfer/);
  // The same move through an internal transfer goes through.
  const made = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: stock, location_dest_id: shelf.id, move_ids: [{ product_id: product, qty: 3 }] });
  const moved = run(run(made.db, 'stock.picking', made.id, 'Mark as Todo'), 'stock.picking', made.id, 'Validate');
  db = applyDiff(db, diffDb(db, moved), clerk);
  assert.deepEqual(quants(db, product).map((q) => [q.location_id, q.owner_id, q.quantity]).sort(), [[shelf.id, vendor, 3], [stock, vendor, 1]].sort());
});

test('a synced count of consigned goods in transit is accepted without valuation', () => {
  const { db: base, vendor, product } = setup();
  const transit = create(base, 'stock.location', { name: 'Transit', usage: 'transit', company_id: 1 });
  const admin = { isAdmin: true, author: 'Admin' };
  let db = applyDiff(base, diffDb(base, transit.db), admin);
  const made = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', owner_id: vendor, location_dest_id: transit.id, move_ids: [{ product_id: product, qty: 4 }] });
  db = applyDiff(db, diffDb(db, run(made.db, 'stock.picking', made.id, 'Validate')), admin);
  const q = quants(db, product)[0];
  assert.deepEqual([q.location_id, q.owner_id, q.quantity], [transit.id, vendor, 4]);
  const counted = applyInventory(write(db, 'stock.quant', q.id, { inventory_quantity: 3 }), [q.id], { date: today() });
  db = applyDiff(db, diffDb(db, counted), { isAdmin: false, author: 'Clerk' });
  assert.equal(read(db, 'stock.quant', q.id).quantity, 3);
  assert.equal(layersOf(db, product).length, 0);
});

test('a scrap takes the stock of its owner: none, the company itself or a consignor', () => {
  const { db: base, vendor, product, stock } = setup();
  const us = read(base, 'res.company', 1).partner_id;
  let db = receipt(base, product, 2, us).db;
  db = receipt(db, product, 3, vendor).db;
  const scrap = (owner, qty) => create(db, 'stock.scrap', { product_id: product, scrap_qty: qty, location_id: stock, company_id: 1, ...(owner ? { owner_id: owner } : {}) });
  // Without an owner only stock without one counts (Odoo check_available_qty, strict on the owner).
  const plain = scrap(null, 1);
  assert.throws(() => validateScrap(plain.db, read(plain.db, 'stock.scrap', plain.id)), /Only 0/);
  // The company's own contact: valued stock, written off with its value.
  const own = scrap(us, 2);
  const ownDone = validateScrap(own.db, read(own.db, 'stock.scrap', own.id));
  assert.deepEqual(quants(ownDone, product).map((q) => [q.owner_id, q.quantity]), [[vendor, 3]]);
  assert.equal(read(ownDone, 'stock.scrap', own.id).scrap_value, 20);
  assert.deepEqual(layersOf(ownDone, product).map((l) => l.quantity), [2, -2]);
  // A consignor's goods leave their quant with no valuation.
  const theirs = scrap(vendor, 1);
  const theirsDone = validateScrap(theirs.db, read(theirs.db, 'stock.scrap', theirs.id));
  assert.deepEqual(quants(theirsDone, product).map((q) => [q.owner_id, q.quantity]).sort(), [[us, 2], [vendor, 2]].sort());
  assert.equal(read(theirsDone, 'stock.scrap', theirs.id).scrap_value, 0);
  assert.deepEqual(layersOf(theirsDone, product).map((l) => l.quantity), [2]);
  assert.throws(() => validateScrap(theirs.db, { ...read(theirs.db, 'stock.scrap', theirs.id), scrap_qty: 4 }), /Only 3/);
});

test('a synced scrap of consigned goods is accepted, and cannot take more than it says', () => {
  const { db: base, vendor, product, stock } = setup();
  const admin = { isAdmin: true, author: 'Admin' };
  const clerk = { isAdmin: false, author: 'Clerk' };
  const db = applyDiff(base, diffDb(base, receipt(base, product, 3, vendor).db), admin);
  const made = create(db, 'stock.scrap', { product_id: product, scrap_qty: 1, location_id: stock, company_id: 1, owner_id: vendor });
  const done = validateScrap(made.db, read(made.db, 'stock.scrap', made.id));
  const q = quants(done, product)[0];
  const forged = write(done, 'stock.quant', q.id, { quantity: 1 });
  assert.throws(() => applyDiff(db, diffDb(db, forged), clerk), /Stock owned by another partner can only change through a transfer/);
  const synced = applyDiff(db, diffDb(db, done), clerk);
  assert.deepEqual(quants(synced, product).map((r) => [r.owner_id, r.quantity]), [[vendor, 2]]);
});

test('a partner\'s stock still moves and comes back with Consignment off', () => {
  const { db: base, vendor, product, stock } = setup();
  let db = receipt(base, product, 4, vendor).db;
  db = applyInventoryFeatureSettings(db, { group_stock_tracking_owner: false });
  const shelf = create(db, 'stock.location', { name: 'Shelf E', usage: 'internal', parent_id: stock, company_id: 1 });
  const made = create(shelf.db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: stock, location_dest_id: shelf.id, move_ids: [{ product_id: product, qty: 4 }] });
  db = run(run(made.db, 'stock.picking', made.id, 'Mark as Todo'), 'stock.picking', made.id, 'Validate');
  assert.deepEqual(quants(db, product).map((q) => [q.location_id, q.owner_id, q.quantity]), [[shelf.id, vendor, 4]]);
  const out = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: shelf.id, move_ids: [{ product_id: product, qty: 2 }] });
  db = run(run(out.db, 'stock.picking', out.id, 'Mark as Todo'), 'stock.picking', out.id, 'Validate');
  const back = returnPicking(db, read(db, 'stock.picking', out.id));
  db = run(back.db, 'stock.picking', back.id, 'Validate');
  assert.deepEqual(quants(db, product).map((q) => [q.location_id, q.owner_id, q.quantity]), [[shelf.id, vendor, 4]]);
  // A new owner still needs the setting.
  const other = create(db, 'res.partner', { name: 'Third consignor' });
  assert.throws(() => create(other.db, 'stock.quant', { product_id: product, location_id: stock, owner_id: other.id, company_id: 1, quantity: 0 }), new RegExp(CONSIGNMENT_OFF));
});

test('a later route step takes each owner\'s goods as the earlier step brought them', () => {
  let { db, vendor, product } = setup();
  db = ensureMainWarehouse(db);
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  db = receipt(db, product, 3, null, { location_dest_id: wh.lot_stock_id }).db;
  db = receipt(db, product, 2, vendor, { location_dest_id: wh.lot_stock_id }).db;
  db = write(db, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' });
  db = createOrderTransfers(db, { type: 'outgoing', partner_id: 1, origin: 'OWN', lines: [{ product_id: product, qty: 5 }], warehouse_id: wh.id });
  const steps = () => search(db, 'stock.picking').filter((x) => x.origin === 'OWN').sort((x, y) => x.id - y.id);
  const [first] = steps();
  assert.deepEqual(read(db, 'stock.picking', first.id).move_ids.map((l) => [l.owner_id ?? null, l.qty]).sort(), [[null, 3], [vendor, 2]].sort());
  db = run(db, 'stock.picking', first.id, 'Validate');
  const second = steps()[1];
  assert.deepEqual(read(db, 'stock.picking', second.id).move_ids.map((l) => [l.owner_id ?? null, l.qty]).sort(), [[null, 3], [vendor, 2]].sort());
  db = run(db, 'stock.picking', second.id, 'Validate');
  assert.deepEqual(quants(db, product), []);
  assert.deepEqual(layersOf(db, product).map((l) => l.quantity), [3, -3]);
});

test("stock taken from one owner frees only the reservations on that owner's goods", () => {
  const { db: base, vendor, product, stock } = setup();
  let db = receipt(base, product, 4, vendor).db;
  db = receipt(db, product, 3, null).db;
  const theirs = delivery(db, product, 4);
  const ours = delivery(theirs.db, product, 3);
  const owners = (d, id) => read(d, 'stock.picking', id).move_ids.map((l) => [l.owner_id ?? null, l.qty]);
  const held = [owners(ours.db, theirs.id), owners(ours.db, ours.id)];
  assert.ok(held.flat().every(([, qty]) => qty > 0));
  const vendorHolder = owners(ours.db, theirs.id).some(([o]) => o === vendor) ? theirs.id : ours.id;
  const ownHolder = vendorHolder === theirs.id ? ours.id : theirs.id;
  const before = read(ours.db, 'stock.picking', ownHolder);
  const scrap = create(ours.db, 'stock.scrap', { product_id: product, scrap_qty: 2, location_id: stock, company_id: 1, owner_id: vendor });
  const after = run(scrap.db, 'stock.scrap', scrap.id, 'Validate');
  assert.deepEqual(read(after, 'stock.picking', ownHolder), before, 'the other owner keeps its reservation');
  assert.notDeepEqual(read(after, 'stock.picking', vendorHolder), read(ours.db, 'stock.picking', vendorHolder));
});

test('consigned goods returned and shipped to the customer again still cost nothing on the invoice', () => {
  const own = (qty) => ({ product_id: 1, qty, so_line: 0, owner_id: 7 });
  const db = { records: {
    'res.company': [{ id: 1, anglo_saxon_accounting: true, currency_id: 1, account_cogs_id: 10, account_stock_output_id: 11, partner_id: 1 }],
    'res.partner': [{ id: 1, name: 'Us' }, { id: 7, name: 'Consignor' }],
    'res.currency': [{ id: 1, rounding: 0.01 }],
    'account.account': [{ id: 10, company_id: 1 }, { id: 11, company_id: 1 }],
    product: [{ id: 1, type: 'goods', cost: 25, valuation: 'real_time' }],
    'sale.order': [{ id: 1, order_line: [{ product_id: 1, sale_line_key: 'one' }] }],
    'stock.picking': [
      { id: 1, sale_id: 1, state: 'done', picking_type: 'outgoing', move_ids: [{ product_id: 1, qty: 4, so_line: 0 }, own(2)] },
      { id: 2, sale_id: 1, state: 'done', picking_type: 'incoming', return_of: 1, move_ids: [own(2)] },
      { id: 3, sale_id: 1, state: 'done', picking_type: 'outgoing', return_of: 2, move_ids: [own(2)] },
    ],
    'stock.valuation.layer': [{ id: 1, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -4, value: -40 }],
    'account.move': [],
  } };
  const cost = (d) => cogsLinesFor(d, { id: 5, company_id: 1, sale_id: 1, move_type: 'out_invoice', invoice_line_ids: [{ line_id: 'line', product_id: 1, sale_line_key: 'one', qty: 6 }] })[0].debit;
  assert.equal(cost(db), 40, 'four units of the company cost 10 each, the consignor\'s two nothing');
});

test('splitting a later step takes each owner\'s goods from that owner\'s line, never from another partner\'s', () => {
  const line = (owner_id, qty) => ({ product_id: 1, lot_name: 'L1', qty, ...(owner_id ? { owner_id } : {}) });
  const pairs = (lines) => lines.map((l) => [l.owner_id ?? null, l.qty]);
  const step = [line(7, 3), line(8, 3), line(null, 2)];
  let out = splitStepMoves(step, [line(8, 3)]);
  assert.deepEqual([pairs(out.stepMoved), pairs(out.stepKept), out.left], [[[8, 3]], [[7, 3], [null, 2]], []]);
  out = splitStepMoves(step, [line(null, 2)]);
  assert.deepEqual([pairs(out.stepMoved), pairs(out.stepKept)], [[[null, 2]], [[7, 3], [8, 3]]]);
  // An owner's goods beyond its own line take a line that names nobody, then nothing.
  out = splitStepMoves(step, [line(8, 6)]);
  assert.deepEqual([pairs(out.stepMoved), pairs(out.stepKept), pairs(out.left)], [[[8, 3], [null, 2]], [[7, 3]], [[8, 1]]]);
});

test('a product total with a partner\'s stock in it is counted per location, not updated or scanned', () => {
  const { db: base, vendor, product } = setup();
  let db = receipt(base, product, 5).db;
  assert.equal(read(adjustQuantity(db, product, 4), 'product', product).qty_available, 4);
  db = receipt(db, product, 10, vendor).db;
  assert.throws(() => adjustQuantity(db, product, 3), /Count this product per location in Physical Inventory/);
  assert.throws(() => countProduct(db, { productId: product, counted: 3, observed: 15, company: 1 }), /Count this product per location in Physical Inventory/);
});

test('the company contact stays while the old or the new contact owns stock, on a synced diff too', () => {
  const { db: base, vendor, product } = setup();
  const other = create(base, 'res.partner', { name: 'New contact' });
  const contact = read(base, 'res.company', 1).partner_id;
  assert.equal(read(write(other.db, 'res.company', 1, { partner_id: other.id }), 'res.company', 1).partner_id, other.id, 'free without owned stock');
  const swap = (db, partner_id) => ({ ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((c) => (c.id === 1 ? { ...c, partner_id } : c)) } });
  for (const [owner, to] of [[vendor, vendor], [contact, other.id]]) {
    const db = receipt(other.db, product, 3, owner).db;
    assert.throws(() => write(db, 'res.company', 1, { partner_id: to }), /company contact cannot change/);
    assert.throws(() => applyDiff(db, diffDb(db, swap(db, to)), { isAdmin: true, login: 'admin', author: 'Admin' }), /company contact cannot change/);
  }
  // A third partner's stock stays that partner's either way.
  const third = receipt(other.db, product, 3, vendor).db;
  assert.equal(read(write(third, 'res.company', 1, { partner_id: other.id }), 'res.company', 1).partner_id, other.id);
});
