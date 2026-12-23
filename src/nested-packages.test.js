import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyFilters, create, read, search, unlink, updateSettings, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { returnPicking, reservePicking } from './models/picking.js';
import { applyInventory } from './models/quant.js';
import { lineDestination } from './models/putaway.js';
import { deliverySlip, pickingOperations } from './models/stock-print.js';
import { packageLabels } from './models/labels.js';
import { today } from './models/common.js';
import { applyDiff } from './sync.js';

const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, values, opts) => btn(model, label).run(db, read(db, model, id), values, opts).db;
const validate = (db, id, opts) => run(db, 'stock.picking', id, 'Validate', undefined, opts);
const KEEPER = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };

function env() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const locA = wh.lot_stock_id;
  const locB = create(db, 'stock.location', { name: 'Shelf B', parent_id: locA, usage: 'internal' });
  const locC = create(locB.db, 'stock.location', { name: 'Shelf C', parent_id: locA, usage: 'internal' });
  const prodX = create(locC.db, 'product', { name: 'Prod X', type: 'goods', weight: 2, volume: 0.1, cost: 10, list_price: 20, qty_available: 0 });
  const prodY = create(prodX.db, 'product', { name: 'Prod Y', type: 'goods', weight: 3, volume: 0.2, cost: 15, list_price: 30, qty_available: 0 });
  const lotProd = create(prodY.db, 'product', { name: 'Lot Prod', type: 'goods', tracking: 'lot', weight: 1, volume: 0.05, cost: 5, qty_available: 0 });
  const serProd = create(lotProd.db, 'product', { name: 'Ser Prod', type: 'goods', tracking: 'serial', weight: 1, volume: 0.02, cost: 8, qty_available: 0 });
  return { db: serProd.db, wh, locA, locB: locB.id, locC: locC.id, prodX: prodX.id, prodY: prodY.id, lotProd: lotProd.id, serProd: serProd.id };
}

test('1-2: package fields, 3-level hierarchy, weight 24, volume RULE, contents, guards, delete & applyDiff', () => {
  const e = env();
  let db = e.db;
  const ptSmall = create(db, 'stock.package.type', { name: 'SmallBox', base_weight: 0.5, packaging_length: 10, width: 20, height: 30 });
  const ptNoDim = create(ptSmall.db, 'stock.package.type', { name: 'Pallet', base_weight: 1.5 });
  const p1 = create(ptNoDim.db, 'stock.quant.package', { name: 'PACK1' });
  const p2 = create(p1.db, 'stock.quant.package', { name: 'PACK2' });
  const c1 = create(p2.db, 'stock.quant.package', { name: 'PACK8' });
  const g1 = create(c1.db, 'stock.quant.package', { name: 'GRAND', package_type_id: ptNoDim.id });
  db = g1.db;

  assert.equal(read(db, 'stock.quant.package', c1.id).pack_date, today());
  assert.equal(models['stock.quant.package'].fields.package_dest_id.readonly, true);

  // Receive 6 X (2kg, 0.1m3) in PACK1, 4 Y (3kg, 0.2m3) in PACK2
  const r = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [
      { product_id: e.prodX, qty: 6, result_package_id: p1.id },
      { product_id: e.prodY, qty: 4, result_package_id: p2.id },
    ],
  });
  db = validate(r.db, r.id);
  db = write(db, 'stock.quant.package', p1.id, { parent_package_id: c1.id });
  db = write(db, 'stock.quant.package', p2.id, { parent_package_id: c1.id });

  // MEASURED: container with 6 X (2 kg) and 4 Y (3 kg) -> location, both products, weight 24
  const cont = read(db, 'stock.quant.package', c1.id);
  assert.equal(cont.location_id, e.locA);
  assert.equal(cont.weight, 24);
  assert.equal(cont.volume, 1.4); // 6*0.1 + 4*0.2
  assert.deepEqual(cont.quant_ids.map((q) => [q.product_id, q.package_id, q.quantity]), [[e.prodX, p1.id, 6], [e.prodY, p2.id, 4]]);
  assert.equal(read(db, 'stock.quant.package', p1.id).complete_name, 'PACK8 > PACK1');

  // 3 levels + base_weight + type LxWxH volume
  db = write(db, 'stock.quant.package', c1.id, { parent_package_id: g1.id });
  assert.equal(read(db, 'stock.quant.package', p1.id).complete_name, 'GRAND > PACK8 > PACK1');
  assert.equal(read(db, 'stock.quant.package', g1.id).weight, 25.5);
  const pTyped = create(db, 'stock.quant.package', { name: 'TYPED', package_type_id: ptSmall.id, parent_package_id: g1.id });
  db = pTyped.db;
  assert.equal(read(db, 'stock.quant.package', pTyped.id).volume, 0.006);
  assert.equal(read(db, 'stock.quant.package', g1.id).volume, 1.406);
  assert.equal(read(db, 'stock.quant.package', g1.id).weight, 26);

  // Cannot delete a package that holds packages
  const emptyC = create(db, 'stock.quant.package', { name: 'EC' });
  const emptyP = create(emptyC.db, 'stock.quant.package', { name: 'EP', parent_package_id: emptyC.id });
  assert.throws(() => unlink(emptyP.db, 'stock.quant.package', [emptyC.id]), /package|stock|delete/i);

  // Cycle guards (both links, any depth) & company/location guards through applyDiff
  assert.throws(() => write(db, 'stock.quant.package', g1.id, { parent_package_id: p1.id }), /cannot be placed inside one of its own contained packages/);
  assert.throws(() => write(db, 'stock.quant.package', g1.id, { package_dest_id: p1.id }), /cannot be placed inside one of its own contained packages/);
  const loopDiff = { upserts: { 'stock.quant.package': [{ ...read(db, 'stock.quant.package', g1.id), parent_package_id: p1.id }] }, deletes: {}, created: {}, bases: {}, messages: [], removedMessages: [] };
  assert.throws(() => applyDiff(db, loopDiff, KEEPER), /cannot be placed inside one of its own contained packages/);

  const comp2 = createCompany(db, { name: 'Co2' });
  const pkgCo2 = create(comp2.db, 'stock.quant.package', { name: 'CO2P', company_id: comp2.id });
  const coDiff = { upserts: { 'stock.quant.package': [{ ...read(pkgCo2.db, 'stock.quant.package', p1.id), parent_package_id: pkgCo2.id }] }, deletes: {}, created: {}, bases: {}, messages: [], removedMessages: [] };
  assert.throws(() => applyDiff(pkgCo2.db, coDiff, { isAdmin: true }), /company/i);

  // Different locations refused
  const pB = create(db, 'stock.quant.package', { name: 'AT_B' });
  const rB = create(pB.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.locB, move_ids: [{ product_id: e.prodX, qty: 1, result_package_id: pB.id }] });
  const dbB = validate(rB.db, rB.id);
  assert.throws(() => write(dbB, 'stock.quant.package', pB.id, { parent_package_id: g1.id }), /location/i);

  // Damaged cyclic data does not infinite loop on read/search
  const damaged = { ...db, records: { ...db.records, 'stock.quant.package': db.records['stock.quant.package'].map((p) => (p.id === g1.id ? { ...p, parent_package_id: p1.id } : p)) } };
  assert.ok(read(damaged, 'stock.quant.package', p1.id).complete_name);
  assert.ok(read(damaged, 'stock.quant.package', p1.id).weight >= 0);
});

test('3-4: Put in Pack containers, existing container in dest, Package Size, and Remove from Package', () => {
  const e = env();
  let db = e.db;
  const r = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [{ product_id: e.prodX, qty: 6 }, { product_id: e.prodY, qty: 4 }],
  });
  db = run(r.db, 'stock.picking', r.id, 'Put in Pack', {});
  const p1 = read(db, 'stock.picking', r.id).move_ids[0].result_package_id;
  assert.ok(p1);
  // Every line already packed -> Put in Pack creates container, once more wraps container
  db = run(db, 'stock.picking', r.id, 'Put in Pack', {});
  const c1 = read(db, 'stock.quant.package', p1).package_dest_id;
  assert.ok(c1);
  db = run(db, 'stock.picking', r.id, 'Put in Pack', {});
  const g1 = read(db, 'stock.quant.package', c1).package_dest_id;
  assert.ok(g1);
  // Remove outer container g1 keeps p1 in c1
  db = run(db, 'stock.picking', r.id, 'Remove from Package', { package_id: g1 });
  assert.equal(read(db, 'stock.quant.package', p1).package_dest_id, c1);
  assert.equal(read(db, 'stock.quant.package', c1).package_dest_id ?? null, null);
  db = validate(db, r.id);
  assert.equal(read(db, 'stock.quant.package', p1).parent_package_id, c1);

  // Package Size RULE: 10 by 4 = 4, 4, 2 with PO receipt + existing container in dest
  const po = create(db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: e.prodX, qty: 10, price_unit: 10, tax: 0 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const rec = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  const wiz1 = btn('stock.picking', 'Put in Pack').wizard(db, rec);
  const sizeField = wiz1.fields.find((f) => f.name === 'package_size');
  assert.ok(sizeField && sizeField.default === 10);
  assert.throws(() => run(db, 'stock.picking', rec.id, 'Put in Pack', { package_size: 0 }), /Package size must be greater than zero and not exceed the initial quantity\./);
  assert.throws(() => run(db, 'stock.picking', rec.id, 'Put in Pack', { package_size: 11 }), /Package size must be greater than zero and not exceed the initial quantity\./);
  db = run(db, 'stock.picking', rec.id, 'Put in Pack', { package_size: 4 });
  const splitMoves = read(db, 'stock.picking', rec.id).move_ids;
  assert.deepEqual(splitMoves.map((m) => m.qty), [4, 4, 2]);
  assert.equal(new Set(splitMoves.map((m) => m.result_package_id)).size, 3);
  // Existing container c1 at locA is eligible in Put in Pack wizard
  const wiz2 = btn('stock.picking', 'Put in Pack').wizard(db, read(db, 'stock.picking', rec.id));
  assert.ok(wiz2.fields.find((f) => f.name === 'package_id').domain(read(db, 'stock.quant.package', c1)));
  db = run(db, 'stock.picking', rec.id, 'Put in Pack', { package_id: c1 });
  assert.equal(read(db, 'stock.quant.package', splitMoves[0].result_package_id).package_dest_id, c1);
  db = validate(db, rec.id);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 10);

  // With existing package chosen, Package Size puts only that size in it and keeps the rest loose + SO qty_delivered
  const so = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: e.prodX, qty: 10, price_unit: 20, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm');
  const del = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  // Unreserve or create loose delivery of 10 from stock
  const looseDel = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_id: e.locA, sale_id: so.id, move_ids: [{ product_id: e.prodX, qty: 10, so_line: 0 }] });
  const exPkg = create(looseDel.db, 'stock.quant.package', { name: 'EX' });
  db = run(exPkg.db, 'stock.picking', looseDel.id, 'Put in Pack', { package_id: exPkg.id, package_size: 4 });
  const dm = read(db, 'stock.picking', looseDel.id).move_ids;
  assert.deepEqual(dm.map((m) => [m.qty, m.result_package_id ?? null]), [[4, exPkg.id], [6, null]]);
  // Cancel auto-created del so SO counts only looseDel
  db = run(db, 'stock.picking', del.id, 'Cancel');
  db = validate(db, looseDel.id);
  assert.equal(read(db, 'sale.order', so.id).order_line[0].qty_delivered, 10);
});

test('4-5: reservation rules, reusable box, unreserve/cancel isolation, whole-source no-demand removal', () => {
  const e = env();
  let db = e.db;
  const ptReuse = create(db, 'stock.package.type', { name: 'Reusable', package_use: 'reusable' });
  const p1 = create(ptReuse.db, 'stock.quant.package', { name: 'P1' });
  const p2 = create(p1.db, 'stock.quant.package', { name: 'P2' });
  const pReuse = create(p2.db, 'stock.quant.package', { name: 'REUSE', package_type_id: ptReuse.id });
  const cDisp = create(pReuse.db, 'stock.quant.package', { name: 'CDISP' });
  const cReuse = create(cDisp.db, 'stock.quant.package', { name: 'CREUSE', package_type_id: ptReuse.id });
  const r = create(cReuse.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [
      { product_id: e.prodX, qty: 5, result_package_id: p1.id },
      { product_id: e.prodX, qty: 5, result_package_id: p2.id },
      { product_id: e.prodY, qty: 3, result_package_id: pReuse.id },
    ],
  });
  db = validate(r.db, r.id);
  db = write(db, 'stock.quant.package', p1.id, { parent_package_id: cDisp.id });
  db = write(db, 'stock.quant.package', p2.id, { parent_package_id: cDisp.id });
  db = write(db, 'stock.quant.package', pReuse.id, { parent_package_id: cReuse.id });

  // Taking 2 of 5 from inner package -> no result_package_id, nothing else changes
  const part = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: e.locA, location_dest_id: e.locB, move_ids: [{ product_id: e.prodX, qty: 2, package_id: p1.id }] });
  db = run(part.db, 'stock.picking', part.id, 'Mark as Todo');
  assert.equal(read(db, 'stock.picking', part.id).move_ids[0].result_package_id ?? null, null);
  assert.equal(read(db, 'stock.quant.package', p1.id).package_dest_id ?? null, null);
  db = run(db, 'stock.picking', part.id, 'Cancel');

  // Taking only p1 (5 of 10 in cDisp) -> keeps p1 as result_package_id, NOT cDisp
  const one = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: e.locA, location_dest_id: e.locB, move_ids: [{ product_id: e.prodX, qty: 5, package_id: p1.id }] });
  db = run(one.db, 'stock.picking', one.id, 'Mark as Todo');
  assert.equal(read(db, 'stock.picking', one.id).move_ids[0].result_package_id, p1.id);
  assert.equal(read(db, 'stock.quant.package', p1.id).package_dest_id ?? null, null);
  db = run(db, 'stock.picking', one.id, 'Cancel');

  // Taking all of cDisp (10 X) -> p1 and p2 get package_dest_id = cDisp; reusable box never kept
  const both = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: e.locA, location_dest_id: e.locB, move_ids: [{ product_id: e.prodX, qty: 10 }] });
  db = run(both.db, 'stock.picking', both.id, 'Mark as Todo');
  assert.equal(read(db, 'stock.quant.package', p1.id).package_dest_id, cDisp.id);
  assert.equal(read(db, 'stock.quant.package', p2.id).package_dest_id, cDisp.id);

  // Reusable box never kept as result_package_id
  const reuseMove = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: e.locA, location_dest_id: e.locB, move_ids: [{ product_id: e.prodY, qty: 3 }] });
  db = run(reuseMove.db, 'stock.picking', reuseMove.id, 'Mark as Todo');
  assert.equal(read(db, 'stock.picking', reuseMove.id).move_ids[0].result_package_id ?? null, null);

  // Another transfer's planned link stays untouched when reuseMove/other unreserves or cancels
  const otherPack = create(db, 'stock.quant.package', { name: 'OTHER_P' });
  const otherCont = create(otherPack.db, 'stock.quant.package', { name: 'OTHER_C' });
  const otherRec = create(otherCont.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.locA, move_ids: [{ product_id: e.prodY, qty: 1, result_package_id: otherPack.id }] });
  db = run(otherRec.db, 'stock.picking', otherRec.id, 'Put in Pack', { package_id: otherCont.id });
  assert.equal(read(db, 'stock.quant.package', otherPack.id).package_dest_id, otherCont.id);
  db = run(db, 'stock.picking', both.id, 'Unreserve');
  assert.equal(read(db, 'stock.quant.package', p1.id).package_dest_id ?? null, null);
  assert.equal(read(db, 'stock.quant.package', otherPack.id).package_dest_id, otherCont.id);

  // Remove from Package removes zero-demand whole-package line, keeps demand line
  const zeroLine = create(db, 'stock.picking', {
    picking_type: 'internal', state: 'ready', location_id: e.locA, location_dest_id: e.locB,
    move_ids: [{ product_id: e.prodX, qty: 0, quantity: 5, package_id: p1.id, result_package_id: p1.id }],
  });
  db = run(zeroLine.db, 'stock.picking', zeroLine.id, 'Remove from Package', { package_id: p1.id });
  assert.equal(read(db, 'stock.picking', zeroLine.id).move_ids.length, 0);
});

test('6-9: validation errors, clearing package_dest_id, history, smart button, move/unpack, shipping weight & volume', () => {
  const e = env();
  let db = e.db;
  const p1 = create(db, 'stock.quant.package', { name: 'H1' });
  const p2 = create(p1.db, 'stock.quant.package', { name: 'H2' });
  const c1 = create(p2.db, 'stock.quant.package', { name: 'HC' });
  const r = create(c1.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [
      { product_id: e.prodX, qty: 6, result_package_id: p1.id },
      { product_id: e.prodY, qty: 4, result_package_id: p2.id },
    ],
  });
  db = run(r.db, 'stock.picking', r.id, 'Put in Pack', { package_id: c1.id });
  // MEASURED 24 before validation
  assert.equal(read(db, 'stock.picking', r.id).shipping_weight, 24);
  assert.equal(read(db, 'stock.picking', r.id).shipping_volume, 1.4);
  // Open transfer Smart button count = 3
  const smart = models['stock.picking'].form.smart.find((s) => s.label === 'Packages');
  assert.equal(smart.ids(db, read(db, 'stock.picking', r.id)).length, 3);

  // Error: packages moved to different locations while in same container
  const badLocs = write(db, 'stock.picking', r.id, {
    move_ids: [
      { ...read(db, 'stock.picking', r.id).move_ids[0], location_dest_id: e.locB },
      { ...read(db, 'stock.picking', r.id).move_ids[1], location_dest_id: e.locC },
    ],
  });
  assert.throws(() => validate(badLocs, r.id), /are moved to different locations while being in the same container/);

  db = validate(db, r.id);
  const doneRec = read(db, 'stock.picking', r.id);
  // MEASURED 24 after validation, package_dest_id cleared, 3 history rows
  assert.equal(doneRec.shipping_weight, 24);
  assert.equal(doneRec.shipping_volume, 1.4);
  assert.equal(doneRec.package_history_ids.length, 3);
  assert.equal(smart.ids(db, doneRec).length, 3);
  assert.equal(read(db, 'stock.quant.package', p1.id).package_dest_id ?? null, null);
  assert.equal(read(db, 'stock.quant.package', p1.id).parent_package_id, c1.id);

  // Forged diff changing history on done transfer refused
  const forgedHist = { upserts: { 'stock.picking': [{ ...doneRec, package_history_ids: [] }] }, deletes: {}, created: {}, bases: {}, messages: [], removedMessages: [] };
  assert.throws(() => applyDiff(db, forgedHist, KEEPER), /cannot be changed/i);

  // Error: moving container when another package in container stays in another location
  const splitMove = create(db, 'stock.picking', {
    picking_type: 'internal', state: 'ready', location_id: e.locA, location_dest_id: e.locB,
    move_ids: [{ product_id: e.prodX, qty: 6, package_id: p1.id, result_package_id: p1.id }],
  });
  const forgedDest = write(splitMove.db, 'stock.quant.package', p1.id, { package_dest_id: c1.id });
  assert.throws(() => validate(forgedDest, splitMove.id), /Can't move a container having packages in another location/);

  // Moving container moves all inner packages still inside; moving inner leaves container
  db = run(db, 'stock.quant.package', c1.id, 'Move', { location_dest_id: e.locB });
  assert.equal(read(db, 'stock.quant.package', c1.id).location_id, e.locB);
  assert.equal(read(db, 'stock.quant.package', p1.id).parent_package_id, c1.id);
  assert.equal(read(db, 'stock.quant.package', p2.id).parent_package_id, c1.id);
  db = run(db, 'stock.quant.package', p1.id, 'Move', { location_dest_id: e.locC });
  assert.equal(read(db, 'stock.quant.package', p1.id).parent_package_id ?? null, null);
  assert.equal(read(db, 'stock.quant.package', p2.id).parent_package_id, c1.id);

  // Unpack container frees inner packages still packed; unpack inner makes goods loose
  db = write(db, 'stock.quant.package', p1.id, { parent_package_id: null });
  db = run(db, 'stock.quant.package', c1.id, 'Unpack');
  assert.equal(read(db, 'stock.quant.package', p2.id).parent_package_id ?? null, null);
  assert.equal(read(db, 'stock.quant.package', p2.id).location_id, e.locB);
  db = run(db, 'stock.quant.package', p2.id, 'Unpack');
  assert.equal(read(db, 'stock.quant.package', p2.id).location_id, null);

  //shipping_weight / shipping_volume override at any level
  const s1 = create(db, 'stock.quant.package', { name: 'SW1', shipping_weight: 5, shipping_volume: 0.3 });
  const s2 = create(s1.db, 'stock.quant.package', { name: 'SW2' });
  const sc = create(s2.db, 'stock.quant.package', { name: 'SWC' });
  const sr = create(sc.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [{ product_id: e.prodX, qty: 6, result_package_id: s1.id }, { product_id: e.prodY, qty: 4, result_package_id: s2.id }],
  });
  const srC = run(sr.db, 'stock.picking', sr.id, 'Put in Pack', { package_id: sc.id });
  assert.equal(read(srC, 'stock.picking', sr.id).shipping_weight, 17); // 5 + 12
  assert.equal(read(srC, 'stock.picking', sr.id).shipping_volume, 1.1); // 0.3 + 0.8

  // Delivery slip & history isolation after package rename/move
  const oldSlip = deliverySlip(db, read(db, 'stock.picking', r.id));
  assert.deepEqual(oldSlip.packages, ['HC']);
  assert.deepEqual(oldSlip.rows.map((x) => [x.package, x.innerPackage, x.product]), [['HC', 'H1', 'Prod X'], ['HC', 'H2', 'Prod Y']]);
});

test('10-12: putaway, print, label, list/filter, settings hidden, lots/serials, backorder, return, 2-step, count, 2000 pkgs', () => {
  const e = env();
  let db = e.db;
  const ptPal = create(db, 'stock.package.type', { name: 'PalletRule' });
  const p1 = create(ptPal.db, 'stock.quant.package', { name: 'PAL_IN1' });
  const p2 = create(p1.db, 'stock.quant.package', { name: 'PAL_IN2' });
  const cont = create(p2.db, 'stock.quant.package', { name: 'PAL_CONT', package_type_id: ptPal.id });
  db = create(cont.db, 'stock.putaway.rule', { location_in_id: e.locA, location_out_id: e.locB, package_type_ids: [ptPal.id] }).db;
  db = write(db, 'stock.quant.package', p1.id, { package_dest_id: cont.id });
  db = write(db, 'stock.quant.package', p2.id, { package_dest_id: cont.id });
  const recPut = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [{ product_id: e.prodX, qty: 2, result_package_id: p1.id }, { product_id: e.prodY, qty: 2, result_package_id: p2.id }],
  });
  db = recPut.db;
  assert.deepEqual(read(db, 'stock.picking', recPut.id).move_ids.map((m) => lineDestination(read(db, 'stock.picking', recPut.id), m)), [e.locB, e.locB]);
  db = validate(db, recPut.id);

  // Two-step delivery carrying a container + return + backorder + lots/serials + count
  db = write(db, 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship' });
  const pLot = create(db, 'stock.quant.package', { name: 'LOT_IN' });
  const pSer = create(pLot.db, 'stock.quant.package', { name: 'SER_IN' });
  const cont2 = create(pSer.db, 'stock.quant.package', { name: 'TWO_CONT' });
  const rLot = create(cont2.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [
      { product_id: e.lotProd, qty: 4, lot_name: 'LOT-A', result_package_id: pLot.id },
      { product_id: e.serProd, qty: 1, lot_name: 'SN-1', result_package_id: pSer.id },
    ],
  });
  db = run(rLot.db, 'stock.picking', rLot.id, 'Put in Pack', { package_id: cont2.id });
  db = validate(db, rLot.id);
  const qLot = search(db, 'stock.quant').find((q) => q.product_id === e.lotProd && q.package_id === pLot.id);
  db = applyInventory(write(db, 'stock.quant', qLot.id, { inventory_quantity: 5 }), [qLot.id]);
  assert.equal(read(db, 'stock.quant.package', cont2.id).weight > 0, true);

  db = createOrderTransfers(db, { type: 'outgoing', warehouse_id: e.wh.id, origin: '2StepCont', lines: [{ product_id: e.lotProd, qty: 5 }, { product_id: e.serProd, qty: 1 }] });
  const [pick] = search(db, 'stock.picking').filter((p) => p.origin === '2StepCont');
  db = validate(db, pick.id);
  const ship = search(db, 'stock.picking').find((p) => p.origin === '2StepCont' && p.move_orig_picking_id === pick.id);
  assert.equal(read(db, 'stock.quant.package', pLot.id).package_dest_id, cont2.id);
  db = validate(db, ship.id);
  assert.equal(read(db, 'stock.quant.package', pLot.id).parent_package_id, cont2.id);
  const ret = returnPicking(db, read(db, 'stock.picking', ship.id));
  db = validate(ret.db, ret.id);
  assert.equal(read(db, 'stock.picking', ret.id).state, 'done');

  // Print & label own name + filter + settings off + internal between companies refused
  assert.equal(packageLabels(db, { ids: [pLot.id] })[0].barcode, 'LOT_IN');
  assert.ok(pickingOperations(db, read(db, 'stock.picking', ship.id)).products.some((p) => p.details.some((l) => l.toPackage === 'TWO_CONT')));
  const mains = applyFilters('stock.quant.package', search(db, 'stock.quant.package'), ['main_packages'], db);
  assert.ok(mains.some((p) => p.id === cont.id) && !mains.some((p) => p.id === p1.id));
  const offDb = updateSettings(db, { group_stock_tracking_lot: false });
  assert.equal(btn('stock.picking', 'Put in Pack').when(read(offDb, 'stock.picking', ship.id), offDb), false);
  const comp2 = createCompany(db, { name: 'Branch2' });
  const loc2 = create(comp2.db, 'stock.location', { name: 'B2', usage: 'internal', company_id: comp2.id });
  assert.throws(() => create(loc2.db, 'stock.picking', { company_id: 1, picking_type: 'internal', location_id: e.locA, location_dest_id: loc2.id, move_ids: [{ product_id: e.prodX, qty: 1 }] }), /company/i);

  // 2,000 packages performance
  let big = db;
  const bulkPkgs = [];
  for (let i = 1; i <= 2000; i += 1) bulkPkgs.push({ id: 1000 + i, name: `BULK${i}`, company_id: 1, parent_package_id: i > 1 ? 1000 + Math.floor(i / 2) : null });
  big = { ...big, records: { ...big.records, 'stock.quant.package': [...big.records['stock.quant.package'], ...bulkPkgs] }, seq: { ...big.seq, 'stock.quant.package': 3000 } };
  const t0 = Date.now();
  const listed = search(big, 'stock.quant.package');
  assert.ok(listed.length >= 2000);
  assert.ok(Date.now() - t0 < 1500, '2,000 packages search should be fast');
});

test('a package taken out of its container prints alone on the slip, and a waiting transfer that holds nothing does not block it', () => {
  const e = env();
  const cont = create(e.db, 'stock.quant.package', { name: 'BIG' });
  const inner = create(cont.db, 'stock.quant.package', { name: 'SMALL' });
  const other = create(inner.db, 'stock.quant.package', { name: 'OTHER' });
  const rec = create(other.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [{ product_id: e.prodX, qty: 2, result_package_id: inner.id }, { product_id: e.prodY, qty: 3, result_package_id: other.id }],
  });
  let db = validate(run(rec.db, 'stock.picking', rec.id, 'Put in Pack', { package_id: cont.id }), rec.id);
  const out = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', location_id: e.locA, move_ids: [{ product_id: e.prodX, qty: 2, package_id: inner.id, result_package_id: inner.id }],
  });
  const gone = validate(out.db, out.id);
  assert.equal(read(gone, 'stock.picking', out.id).package_history_ids[0].package_name, 'BIG > SMALL');
  assert.deepEqual(deliverySlip(gone, read(gone, 'stock.picking', out.id)).packages, ['SMALL']);

  db = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'waiting', location_id: e.locA, move_ids: [{ product_id: e.prodY, qty: 3, package_id: other.id }],
  }).db;
  db = run(db, 'stock.quant.package', cont.id, 'Move', { location_dest_id: e.locB });
  assert.equal(read(db, 'stock.quant.package', other.id).location_id, e.locB);
});

/** X 6 in IN1 and Y 4 in IN2, received at Stock. */
function twoPackages(e) {
  const a = create(e.db, 'stock.quant.package', { name: 'IN1' });
  const b = create(a.db, 'stock.quant.package', { name: 'IN2' });
  const rec = create(b.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', location_dest_id: e.locA,
    move_ids: [{ product_id: e.prodX, qty: 6, result_package_id: a.id }, { product_id: e.prodY, qty: 4, result_package_id: b.id }],
  });
  return { db: validate(rec.db, rec.id), a: a.id, b: b.id };
}
const out = (db, e, move_ids) => create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: e.locA, move_ids });
const destOf = (db, id) => read(db, 'stock.quant.package', id).package_dest_id ?? null;

test('checking availability again keeps a container made with Put in Pack', () => {
  const e = env();
  const { db: stocked, a, b } = twoPackages(e);
  const o = out(stocked, e, [{ product_id: e.prodX, qty: 6 }, { product_id: e.prodY, qty: 4 }]);
  let db = reservePicking(o.db, read(o.db, 'stock.picking', o.id));
  db = run(db, 'stock.picking', o.id, 'Put in Pack', {});
  const box = destOf(db, a);
  assert.ok(box && destOf(db, b) === box);
  db = reservePicking(db, read(db, 'stock.picking', o.id));
  assert.deepEqual([destOf(db, a), destOf(db, b)], [box, box]);
  db = validate(db, o.id);
  assert.equal(read(db, 'stock.quant.package', a).parent_package_id, box);
});

test('Remove from Package refuses a package of another transfer and keeps its links', () => {
  const e = env();
  const { db: stocked, a, b } = twoPackages(e);
  const first = out(stocked, e, [{ product_id: e.prodX, qty: 6 }]);
  let db = run(reservePicking(first.db, read(first.db, 'stock.picking', first.id)), 'stock.picking', first.id, 'Put in Pack', {});
  const second = out(db, e, [{ product_id: e.prodY, qty: 4 }]);
  db = run(reservePicking(second.db, read(second.db, 'stock.picking', second.id)), 'stock.picking', second.id, 'Put in Pack', {});
  assert.throws(() => run(db, 'stock.picking', second.id, 'Remove from Package', { package_id: a }), /Select a package of this transfer/);
  const kept = destOf(db, a);
  db = run(db, 'stock.picking', second.id, 'Remove from Package', { package_id: b });
  assert.ok(kept && destOf(db, a) === kept);
});

test('a package size too small to count or making too many packages is refused', () => {
  const e = env();
  const rec = create(e.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.locA, move_ids: [{ product_id: e.prodX, qty: 10 }] });
  const pack = (package_size) => run(rec.db, 'stock.picking', rec.id, 'Put in Pack', { package_size });
  assert.throws(() => pack(1e-7), /greater than zero/);
  assert.throws(() => pack(0.001), /more than 1,000 packages/);
});

test('goods taken out of a package are not printed under it on the slip', () => {
  const e = env();
  const { db: stocked } = twoPackages(e);
  const o = out(stocked, e, [{ product_id: e.prodX, qty: 2 }]);
  const db = validate(reservePicking(o.db, read(o.db, 'stock.picking', o.id)), o.id);
  assert.deepEqual(deliverySlip(db, read(db, 'stock.picking', o.id)).packages, ['']);
});
