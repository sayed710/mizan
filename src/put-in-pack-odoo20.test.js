import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { returnPicking } from './models/picking.js';
import { applyDiff, diffDb } from './sync.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const runBtn = (db, model, id, label, values, opts) => button(model, label).run(db, read(db, model, id), values, opts);
const validate = (db, id, opts) => runBtn(db, 'stock.picking', id, 'Validate', undefined, opts).db;

function setup({ tracking = 'none', cost_method = 'fifo', valuation = 'real_time', weight = 2 } = {}) {
  const db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const locA = wh.lot_stock_id;
  const locB = create(db, 'stock.location', { name: 'Shelf B', parent_id: locA, usage: 'internal' });
  const prod = create(locB.db, 'product', {
    name: 'Pack Flow Product',
    type: 'goods',
    tracking,
    cost_method,
    valuation,
    weight,
    cost: 10,
    list_price: 25,
    qty_available: 0,
  });
  return { db: prod.db, wh, locA, locB: locB.id, prod: prod.id };
}

test('B2 MEASURED: 4 loose + 6 in PACK1; delivery of 8 splits 4 loose + 4 PACK1; next delivery of 2 takes 2 PACK1; keeps line metadata', () => {
  const { db: base, locA, prod } = setup();
  let db = base;
  let pack1;
  ({ db, id: pack1 } = create(db, 'stock.quant.package', {}));
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 4 }] });
  db = validate(r1.db, r1.id);
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 6, result_package_id: pack1 }] });
  db = validate(r2.db, r2.id);

  // Delivery 1 of 8 with extra line metadata (so_line, date)
  let d1;
  ({ db, id: d1 } = create(db, 'stock.picking', {
    picking_type: 'outgoing',
    state: 'draft',
    location_id: locA,
    move_ids: [{ product_id: prod, qty: 8, so_line: 0, date: '2026-12-20' }],
  }));
  db = runBtn(db, 'stock.picking', d1, 'Mark as Todo').db;
  const p1 = read(db, 'stock.picking', d1);
  assert.equal(p1.state, 'ready');
  assert.equal(p1.move_ids.length, 2);
  assert.equal(p1.move_ids[0].qty, 4);
  assert.equal(p1.move_ids[0].package_id ?? null, null);
  assert.equal(p1.move_ids[1].qty, 4);
  assert.equal(p1.move_ids[1].package_id, pack1);
  assert.equal(p1.move_ids[1].result_package_id ?? null, null);
  assert.equal(p1.move_ids[0].so_line, 0);
  assert.equal(p1.move_ids[1].so_line, 0);
  assert.equal(p1.move_ids[1].date, '2026-12-20');

  // Next delivery of 2 -> 2 from PACK1
  let d2;
  ({ db, id: d2 } = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: locA, move_ids: [{ product_id: prod, qty: 2 }] }));
  db = runBtn(db, 'stock.picking', d2, 'Mark as Todo').db;
  const p2 = read(db, 'stock.picking', d2);
  assert.equal(p2.state, 'ready');
  assert.equal(p2.move_ids.length, 1);
  assert.equal(p2.move_ids[0].qty, 2);
  assert.equal(p2.move_ids[0].package_id, pack1);

  // A typed source package is respected even when loose stock exists
  db = runBtn(db, 'stock.picking', d1, 'Unreserve').db;
  db = runBtn(db, 'stock.picking', d2, 'Unreserve').db;
  let dTyped;
  ({ db, id: dTyped } = create(db, 'stock.picking', {
    picking_type: 'outgoing',
    state: 'draft',
    location_id: locA,
    move_ids: [{ product_id: prod, qty: 3, package_id: pack1 }],
  }));
  db = runBtn(db, 'stock.picking', dTyped, 'Mark as Todo').db;
  const pTyped = read(db, 'stock.picking', dTyped);
  assert.equal(pTyped.state, 'ready');
  assert.equal(pTyped.move_ids.length, 1);
  assert.equal(pTyped.move_ids[0].package_id, pack1);
  assert.equal(pTyped.move_ids[0].qty, 3);
});

test('B3 & B4: whole package sets result_package_id = package_id (5 of 5), partial leaves it empty (2 of 5), and Unreserve clears packages', () => {
  const { db: base, locA, locB, prod } = setup();
  let db = base;
  let pack1;
  ({ db, id: pack1 } = create(db, 'stock.quant.package', {}));
  let r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 5, result_package_id: pack1 }] });
  db = validate(r.db, r.id);

  // Internal transfer of whole package (5 of 5) -> result_package_id = pack1
  let whole;
  ({ db, id: whole } = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: locA, location_dest_id: locB, move_ids: [{ product_id: prod, qty: 5 }] }));
  db = runBtn(db, 'stock.picking', whole, 'Mark as Todo').db;
  const pw = read(db, 'stock.picking', whole);
  assert.equal(pw.move_ids[0].package_id, pack1);
  assert.equal(pw.move_ids[0].result_package_id, pack1);

  // Unreserve clears package_id and result_package_id
  db = runBtn(db, 'stock.picking', whole, 'Unreserve').db;
  const pu = read(db, 'stock.picking', whole);
  assert.equal(pu.state, 'waiting');
  assert.equal(pu.move_ids[0].package_id ?? null, null);
  assert.equal(pu.move_ids[0].result_package_id ?? null, null);

  // Internal transfer of part (2 of 5) -> result_package_id empty, 2 arrive loose at locB, 3 stay in pack1 at locA
  let part;
  ({ db, id: part } = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: locA, location_dest_id: locB, move_ids: [{ product_id: prod, qty: 2 }] }));
  db = runBtn(db, 'stock.picking', part, 'Mark as Todo').db;
  const pp = read(db, 'stock.picking', part);
  assert.equal(pp.move_ids[0].package_id, pack1);
  assert.equal(pp.move_ids[0].result_package_id ?? null, null);
  db = validate(db, part);
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === prod && q.location_id === locB && !q.package_id).quantity, 2);
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === prod && q.location_id === locA && q.package_id === pack1).quantity, 3);

  // Whole transfer of remaining 3 -> result_package_id = pack1, moves pack1 to locB
  db = runBtn(db, 'stock.picking', whole, 'Cancel').db;
  let rem;
  ({ db, id: rem } = create(db, 'stock.picking', { picking_type: 'internal', state: 'draft', location_id: locA, location_dest_id: locB, move_ids: [{ product_id: prod, qty: 3 }] }));
  db = runBtn(db, 'stock.picking', rem, 'Mark as Todo').db;
  assert.equal(read(db, 'stock.picking', rem).move_ids[0].result_package_id, pack1);
  db = validate(db, rem);
  assert.equal(read(db, 'stock.quant.package', pack1).location_id, locB);
  assert.equal(search(db, 'stock.quant').find((q) => q.product_id === prod && q.location_id === locB && q.package_id === pack1).quantity, 3);
});

test('B6: refuses validation with a clear message naming the package when a package would end with stock in two locations', () => {
  const { db: base, locA, locB, prod } = setup();
  let db = base;
  let pack1;
  ({ db, id: pack1 } = create(db, 'stock.quant.package', {}));
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 5, result_package_id: pack1 }] });
  db = validate(r1.db, r1.id);

  // Receipt into pack1 at locB while pack1 already has stock at locA
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locB, move_ids: [{ product_id: prod, qty: 2, result_package_id: pack1 }] });
  assert.throws(() => validate(r2.db, r2.id), /PACK0000001/);

  // Loose stock moved to locB into pack1 while pack1 stays at locA
  let loose = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 2 }] });
  db = validate(loose.db, loose.id);
  let move = create(db, 'stock.picking', { picking_type: 'internal', state: 'ready', location_id: locA, location_dest_id: locB, move_ids: [{ product_id: prod, qty: 2, result_package_id: pack1 }] });
  assert.throws(() => validate(move.db, move.id), /PACK0000001/);
});

test('C1 & C7: Put in Pack splits partial done line (6 of 10 -> 6 in PACK0000001, 4 unpacked), wizard eligibility, and shipping_weight', () => {
  const { db: base, locA, prod } = setup({ weight: 2 });
  let db = base;
  let ptype, busyPkg, emptyPkg;
  ({ db, id: ptype } = create(db, 'stock.package.type', { name: 'Box', base_weight: 1.5 }));
  ({ db, id: busyPkg } = create(db, 'stock.quant.package', {}));
  ({ db, id: emptyPkg } = create(db, 'stock.quant.package', { package_type_id: ptype }));

  // Stock busyPkg at locA so it's not eligible in Put in Pack wizard
  let rBusy = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 1, result_package_id: busyPkg }] });
  db = validate(rBusy.db, rBusy.id);

  // Empty transfer has no Put in Pack button
  let noLines = create(db, 'stock.picking', { picking_type: 'incoming', state: 'draft', location_dest_id: locA, move_ids: [] });
  assert.equal(button('stock.picking', 'Put in Pack').when(read(noLines.db, 'stock.picking', noLines.id)), false);

  let rec;
  ({ db, id: rec } = create(noLines.db, 'stock.picking', {
    picking_type: 'incoming',
    state: 'ready',
    location_dest_id: locA,
    move_ids: [{ product_id: prod, qty: 10, quantity: 6 }],
  }));

  // Wizard offers emptyPkg but not busyPkg
  const wiz = button('stock.picking', 'Put in Pack').wizard(db, read(db, 'stock.picking', rec));
  const pkgField = wiz.fields.find((f) => f.name === 'package_id');
  assert.ok(pkgField.domain(read(db, 'stock.quant.package', emptyPkg)));
  assert.ok(!pkgField.domain(read(db, 'stock.quant.package', busyPkg)));

  // Put in Pack with no package chosen -> creates new package (PACK0000003) for 6, leaves 4 unpacked
  db = runBtn(db, 'stock.picking', rec, 'Put in Pack', {}).db;
  const packed = read(db, 'stock.picking', rec);
  assert.equal(packed.move_ids.length, 2);
  assert.equal(packed.move_ids[0].qty, 6);
  assert.equal(packed.move_ids[0].quantity, 6);
  assert.ok(packed.move_ids[0].result_package_id);
  const newPkgId = packed.move_ids[0].result_package_id;
  assert.equal(packed.move_ids[1].qty, 4);
  assert.equal(packed.move_ids[1].quantity, 0);
  assert.equal(packed.move_ids[1].result_package_id ?? null, null);

  // shipping_weight: 6 * 2 = 12 (unpacked remainder has quantity: 0)
  assert.equal(packed.shipping_weight, 12);

  // MEASURED: the remainder is not packed by itself; once its done quantity is entered it goes into emptyPkg
  assert.throws(() => runBtn(db, 'stock.picking', rec, 'Put in Pack', { package_id: emptyPkg }), /Enter the done quantities/);
  db = write(db, 'stock.picking', rec, { move_ids: packed.move_ids.map((l) => ({ ...l, quantity: l.qty })) });
  db = runBtn(db, 'stock.picking', rec, 'Put in Pack', { package_id: emptyPkg }).db;
  const packed2 = read(db, 'stock.picking', rec);
  assert.equal(packed2.move_ids[1].result_package_id, emptyPkg);
  assert.equal(packed2.move_ids[1].quantity, 4);
  // shipping_weight = (6 * 2) + (4 * 2 + 1.5) = 21.5
  assert.equal(packed2.shipping_weight, 21.5);

  // Typing shipping_weight on package overrides content + base_weight
  db = write(db, 'stock.quant.package', emptyPkg, { shipping_weight: 10 });
  assert.equal(read(db, 'stock.picking', rec).shipping_weight, 12 + 10);

  // Reuse newPkgId is allowed as destination by this same transfer
  const wiz2 = button('stock.picking', 'Put in Pack').wizard(db, read(db, 'stock.picking', rec));
  assert.ok(wiz2.fields.find((f) => f.name === 'package_id').domain(read(db, 'stock.quant.package', newPkgId)));
});

test('SCENARIO: sale delivery packed from loose + package, partial validate with backorder, sale delivered qty, and return', () => {
  const { db: base, locA, prod } = setup({ weight: 2 });
  let db = base;
  let pack1;
  ({ db, id: pack1 } = create(db, 'stock.quant.package', {}));
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 4 }] });
  db = validate(r1.db, r1.id);
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 6, result_package_id: pack1 }] });
  db = validate(r2.db, r2.id);

  let sale;
  ({ db, id: sale } = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: prod, qty: 8, price_unit: 25, tax: 0 }] }));
  db = runBtn(db, 'sale.order', sale, 'Confirm').db;
  const del = search(db, 'stock.picking').find((p) => p.sale_id === sale);
  assert.equal(del.move_ids.length, 2); // 4 loose + 4 pack1

  // Pack only 4 loose + 2 from pack1 = 6 done, leaving 2 from pack1 on backorder
  db = write(db, 'stock.picking', del.id, {
    move_ids: [
      { ...del.move_ids[0], quantity: 4 },
      { ...del.move_ids[1], quantity: 2 },
    ],
  });
  db = runBtn(db, 'stock.picking', del.id, 'Put in Pack', {}).db;
  const packedDel = read(db, 'stock.picking', del.id);
  const packOut = packedDel.move_ids[0].result_package_id;
  assert.ok(packOut);
  assert.equal(packedDel.move_ids.length, 3); // 4 packed, 2 packed, 2 unpacked (quantity: 0)

  db = validate(db, del.id, { backorder: true });
  assert.equal(read(db, 'sale.order', sale).order_line[0].qty_delivered, 6);
  const bo = search(db, 'stock.picking').find((p) => p.backorder_id === del.id);
  assert.ok(bo);
  assert.equal(bo.move_ids.reduce((s, l) => s + l.qty, 0), 2);
  assert.ok(bo.move_ids.every((l) => !l.result_package_id));

  // Return the delivery -> comes back loose (dest of delivery was customer, not internal)
  const ret = returnPicking(db, read(db, 'stock.picking', del.id));
  db = ret.db;
  const retPicking = read(db, 'stock.picking', ret.id);
  assert.ok(retPicking.move_ids.every((l) => !l.package_id && !l.result_package_id));
  db = validate(db, ret.id);
  assert.equal(read(db, 'sale.order', sale).order_line[0].qty_delivered, 0);
});

test('SCENARIO: purchase receipt packed into two packages preserves PO received qty and valuation; return takes from packages', () => {
  const { db: base, prod } = setup({ cost_method: 'fifo' });
  let db = base;
  let po;
  ({ db, id: po } = create(db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: prod, qty: 10, price_unit: 12, tax: 0 }] }));
  db = runBtn(db, 'purchase.order', po, 'Confirm Order').db;
  const rec = search(db, 'stock.picking').find((p) => p.purchase_id === po);

  // Pack 6 into package 1, then remaining 4 into package 2
  db = write(db, 'stock.picking', rec.id, { move_ids: [{ ...rec.move_ids[0], quantity: 6 }] });
  db = runBtn(db, 'stock.picking', rec.id, 'Put in Pack', {}).db;
  db = write(db, 'stock.picking', rec.id, { move_ids: read(db, 'stock.picking', rec.id).move_ids.map((l) => ({ ...l, quantity: l.qty })) });
  db = runBtn(db, 'stock.picking', rec.id, 'Put in Pack', {}).db;
  const recPacked = read(db, 'stock.picking', rec.id);
  const pkg1 = recPacked.move_ids[0].result_package_id;
  const pkg2 = recPacked.move_ids[1].result_package_id;
  assert.notEqual(pkg1, pkg2);

  db = validate(db, rec.id);
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_delivered, 10);
  const layer = search(db, 'stock.valuation.layer').filter((l) => l.picking_id === rec.id);
  assert.equal(layer.reduce((s, l) => s + l.quantity, 0), 10);
  assert.equal(layer.reduce((s, l) => s + l.value, 0), 120);

  // Return the receipt: takes 6 from pkg1 and 4 from pkg2 while those packages still hold them at locA
  const ret = returnPicking(db, read(db, 'stock.picking', rec.id));
  db = ret.db;
  const retP = read(db, 'stock.picking', ret.id);
  assert.equal(retP.move_ids[0].package_id, pkg1);
  assert.equal(retP.move_ids[0].result_package_id, pkg1);
  assert.equal(retP.move_ids[1].package_id, pkg2);
  assert.equal(retP.move_ids[1].result_package_id, pkg2);
  db = validate(db, ret.id);
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_delivered, 0);
  assert.equal(read(db, 'stock.quant.package', pkg1).location_id, null);
  assert.equal(read(db, 'stock.quant.package', pkg2).location_id, null);
});

test('SCENARIO: two-step delivery keeps the package across Pick -> Ship', () => {
  const { db: base, wh, prod } = setup();
  let db = write(base, 'stock.warehouse', wh.id, { delivery_steps: 'pick_ship' });
  let r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: wh.lot_stock_id, move_ids: [{ product_id: prod, qty: 5 }] });
  db = validate(r.db, r.id);

  db = createOrderTransfers(db, { type: 'outgoing', warehouse_id: wh.id, origin: 'TwoStepPkg', lines: [{ product_id: prod, qty: 5 }] });
  const [pick] = search(db, 'stock.picking').filter((p) => p.origin === 'TwoStepPkg');

  // Pack during Pick
  db = runBtn(db, 'stock.picking', pick.id, 'Put in Pack', {}).db;
  const pkgId = read(db, 'stock.picking', pick.id).move_ids[0].result_package_id;
  db = validate(db, pick.id);

  // The ship step is pushed from the done pick, with the package the goods were put in.
  const ship = search(db, 'stock.picking').find((p) => p.origin === 'TwoStepPkg' && p.move_orig_picking_id === pick.id);
  const readyShip = read(db, 'stock.picking', ship.id);
  assert.equal(readyShip.state, 'ready');
  assert.equal(readyShip.move_ids[0].package_id, pkgId);
  assert.equal(readyShip.move_ids[0].result_package_id, pkgId);
  db = validate(db, ship.id);
  assert.equal(read(db, 'stock.picking', ship.id).state, 'done');
  assert.equal(read(db, 'stock.quant.package', pkgId).location_id, null);
});

test('SCENARIO: inventory-only user packing and validating replayed through applyDiff with perpetual FIFO and average products', () => {
  const STOCK = { isAdmin: false, author: 'Keeper', apps: ['inventory'], allowed: writableModelsForApps(['inventory']), readOnly: readOnlyForApps(['inventory']) };
  const { db: base0, wh, locA, prod: fifoProd } = setup({ cost_method: 'fifo', valuation: 'real_time' });
  const avgRes = create(base0, 'product', { name: 'Avg Pack Prod', type: 'goods', cost_method: 'average', valuation: 'real_time', cost: 20, qty_available: 0 });
  let base = avgRes.db;
  const avgProd = avgRes.id;

  // Initial stock for FIFO and Average so delivery can also be tested
  let initRec = create(base, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: fifoProd, qty: 4 }, { product_id: avgProd, qty: 4 }] });
  base = validate(initRec.db, initRec.id);

  // Inventory-only user packs a receipt and validates, and packs a delivery and validates
  let next = base;
  let rec = create(next, 'stock.picking', { picking_type_id: wh.in_type_id, state: 'ready', move_ids: [{ product_id: fifoProd, qty: 3 }, { product_id: avgProd, qty: 2 }] });
  next = runBtn(rec.db, 'stock.picking', rec.id, 'Put in Pack', {}).db;
  next = validate(next, rec.id);

  let del = create(next, 'stock.picking', { picking_type_id: wh.out_type_id, state: 'draft', move_ids: [{ product_id: fifoProd, qty: 2 }, { product_id: avgProd, qty: 2 }] });
  next = runBtn(del.db, 'stock.picking', del.id, 'Mark as Todo').db;
  next = runBtn(next, 'stock.picking', del.id, 'Put in Pack', {}).db;
  next = validate(next, del.id);

  const synced = applyDiff(base, diffDb(base, next), STOCK);
  assert.equal(read(synced, 'product', fifoProd).qty_available, 5);
  assert.equal(read(synced, 'product', avgProd).qty_available, 4);
  assert.equal(search(synced, 'stock.quant.package').length, 2);
});
