import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, unlink, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyInventory, moveQuantStock } from './models/quant.js';
import { validateScrap } from './models/scrap.js';
import { produce } from './models/more.js';
import { today } from './models/common.js';
import { applyDiff, diffDb } from './sync.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const runBtn = (db, model, id, label, values, opts) => button(model, label).run(db, read(db, model, id), values, opts);
const validate = (db, id, opts) => runBtn(db, 'stock.picking', id, 'Validate', undefined, opts).db;

function setup() {
  const db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const locA = wh.lot_stock_id;
  const locB = create(db, 'stock.location', { name: 'Shelf B', parent_id: locA, usage: 'internal' });
  const prod = create(locB.db, 'product', { name: 'Pkg Product', type: 'goods', weight: 2, cost: 10, qty_available: 0 });
  const lotProd = create(prod.db, 'product', { name: 'Tracked Pkg Product', type: 'goods', tracking: 'lot', weight: 1.5, cost: 15, qty_available: 0 });
  return { db: lotProd.db, wh, locA, locB: locB.id, prod: prod.id, lotProd: lotProd.id };
}

const quantsFor = (db, productId) => search(db, 'stock.quant').filter((q) => q.product_id === productId);

test('A1: stock.quant is identified by product, location, lot, company and package; undefined and null mean no package', () => {
  const { db: base, locA, prod, lotProd } = setup();
  let db = base;
  let pkg1;
  ({ db, id: pkg1 } = create(db, 'stock.quant.package', {}));
  // Receive 4 loose and 6 in pkg1 at the same location for untracked product
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 4 }] });
  db = validate(r1.db, r1.id);
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 6, result_package_id: pkg1 }] });
  db = validate(r2.db, r2.id);
  const qs = quantsFor(db, prod).filter((q) => q.location_id === locA);
  assert.equal(qs.length, 2);
  assert.equal(qs.find((q) => !q.package_id).quantity, 4);
  assert.equal(qs.find((q) => q.package_id === pkg1).quantity, 6);
  assert.equal(read(db, 'product', prod).qty_available, 10);

  // Tracked product with the SAME lot loose and in a package
  let pkg2;
  ({ db, id: pkg2 } = create(db, 'stock.quant.package', {}));
  let rl1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: lotProd, qty: 3, lot_name: 'LOT-1' }] });
  db = validate(rl1.db, rl1.id);
  let rl2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: lotProd, qty: 5, lot_name: 'LOT-1', result_package_id: pkg2 }] });
  db = validate(rl2.db, rl2.id);
  const lqs = quantsFor(db, lotProd).filter((q) => q.location_id === locA && q.lot_id);
  assert.equal(lqs.length, 2);
  assert.equal(lqs.find((q) => !q.package_id).quantity, 3);
  assert.equal(lqs.find((q) => q.package_id === pkg2).quantity, 5);
  assert.equal(search(db, 'stock.lot').find((l) => l.product_id === lotProd && l.name === 'LOT-1').qty, 8);

  // Duplicate loose quant rejected even when existing quant has undefined package_id
  const legacyQuantDb = {
    ...db,
    records: {
      ...db.records,
      'stock.quant': db.records['stock.quant'].map((q) => {
        if (q.product_id === prod && !q.package_id) {
          const { package_id: _p, ...rest } = q;
          return rest;
        }
        return q;
      }),
    },
  };
  assert.throws(() => create(legacyQuantDb, 'stock.quant', { product_id: prod, location_id: locA, lot_id: null, package_id: null, company_id: 1, quantity: 1 }), /already exists/);
});

test('A2: moveQuantStock without package_id takes loose first then packages in removal order; manufacturing and scrap consume packaged stock', () => {
  const { db: base, locA, prod } = setup();
  let db = base;
  let pkg1, pkg2;
  ({ db, id: pkg1 } = create(db, 'stock.quant.package', {}));
  ({ db, id: pkg2 } = create(db, 'stock.quant.package', {}));
  // Receive pkg1 first (4), loose second (3), pkg2 third (5) -> loose has higher quant id than pkg1
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 4, result_package_id: pkg1 }] });
  db = validate(r1.db, r1.id);
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 3 }] });
  db = validate(r2.db, r2.id);
  let r3 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 5, result_package_id: pkg2 }] });
  db = validate(r3.db, r3.id);

  // Decreasing 5 without package_id takes all 3 loose first, then 2 from pkg1 (FIFO)
  db = moveQuantStock(db, [{ product_id: prod, location_id: locA, company_id: 1, qty: 5 }], -1);
  assert.equal(quantsFor(db, prod).find((q) => !q.package_id).quantity, 0);
  assert.equal(quantsFor(db, prod).find((q) => q.package_id === pkg1).quantity, 2);
  assert.equal(quantsFor(db, prod).find((q) => q.package_id === pkg2).quantity, 5);

  // Increasing without package_id adds loose stock
  db = moveQuantStock(db, [{ product_id: prod, location_id: locA, company_id: 1, qty: 1 }], 1);
  assert.equal(quantsFor(db, prod).find((q) => !q.package_id).quantity, 1);

  // Scrap consumes stock that is only in a package
  let compOnlyPkg, scrapProd;
  ({ db, id: scrapProd } = create(db, 'product', { name: 'Scrap Packaged', type: 'goods', cost: 10, qty_available: 0 }));
  ({ db, id: compOnlyPkg } = create(db, 'stock.quant.package', {}));
  let rs = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: scrapProd, qty: 5, result_package_id: compOnlyPkg }] });
  db = validate(rs.db, rs.id);
  let scrap;
  ({ db, id: scrap } = create(db, 'stock.scrap', { product_id: scrapProd, scrap_qty: 2, location_id: locA }));
  db = validateScrap(db, read(db, 'stock.scrap', scrap));
  assert.equal(quantsFor(db, scrapProd).find((q) => q.package_id === compOnlyPkg).quantity, 3);
  assert.equal(read(db, 'product', scrapProd).qty_available, 3);

  // Manufacturing consumes component stock that is only in a package
  let comp, fin, bom, mo, compPkg;
  ({ db, id: comp } = create(db, 'product', { name: 'Comp Packaged', type: 'goods', cost: 5, qty_available: 0 }));
  ({ db, id: fin } = create(db, 'product', { name: 'Finished', type: 'goods', cost: 20, qty_available: 0 }));
  ({ db, id: compPkg } = create(db, 'stock.quant.package', {}));
  let rc = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: comp, qty: 4, result_package_id: compPkg }] });
  db = validate(rc.db, rc.id);
  ({ db, id: bom } = create(db, 'mrp.bom', { name: 'BOM-PKG', product_id: fin, product_qty: 1, components: [{ product_id: comp, qty: 2 }] }));
  ({ db, id: mo } = create(db, 'mrp.production', { product_id: fin, bom_id: bom, product_qty: 1 }));
  db = runBtn(db, 'mrp.production', mo, 'Confirm').db;
  db = produce(db, read(db, 'mrp.production', mo)).db;
  assert.equal(quantsFor(db, comp).find((q) => q.package_id === compPkg).quantity, 2);
  assert.equal(read(db, 'product', fin).qty_available, 1);
});

test('A3: physical inventory count on a packed quant applies to its own quant and replays through sync', () => {
  const { db: base, locA, prod } = setup();
  let db = base;
  let pkg1;
  ({ db, id: pkg1 } = create(db, 'stock.quant.package', {}));
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 4 }] });
  db = validate(r1.db, r1.id);
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 6, result_package_id: pkg1 }] });
  db = validate(r2.db, r2.id);

  const packedQuant = quantsFor(db, prod).find((q) => q.package_id === pkg1);
  const looseQuant = quantsFor(db, prod).find((q) => !q.package_id);
  const counted = applyInventory(write(db, 'stock.quant', packedQuant.id, { inventory_quantity: 9 }), [packedQuant.id], { date: today() });
  assert.equal(read(counted, 'stock.quant', packedQuant.id).quantity, 9);
  assert.equal(read(counted, 'stock.quant', looseQuant.id).quantity, 4);
  assert.equal(read(counted, 'product', prod).qty_available, 13);

  const synced = applyDiff(db, diffDb(db, counted), { isAdmin: false });
  assert.equal(read(synced, 'stock.quant', packedQuant.id).quantity, 9);
  assert.equal(read(synced, 'stock.quant', looseQuant.id).quantity, 4);
});

test('C2-C4 & C8: package types, sequence codes, computed location/company/contents/weight and overweight warning', () => {
  const { db: base, locA, prod, lotProd } = setup();
  let db = base;
  let ptype;
  ({ db, id: ptype } = create(db, 'stock.package.type', {
    name: 'Mizan Box',
    sequence: 5,
    sequence_code: 'MZB',
    height: 10,
    width: 20,
    packaging_length: 30,
    base_weight: 1.5,
    max_weight: 10,
    barcode: 'MZB-01',
  }));
  let pkgDefault, pkgTyped;
  ({ db, id: pkgDefault } = create(db, 'stock.quant.package', {}));
  ({ db, id: pkgTyped } = create(db, 'stock.quant.package', { package_type_id: ptype }));
  assert.equal(read(db, 'stock.quant.package', pkgDefault).name, 'PACK0000001');
  assert.equal(read(db, 'stock.quant.package', pkgTyped).name, 'MZB0000001');
  // Empty package of 1.5 kg type has weight = 1.5
  assert.equal(read(db, 'stock.quant.package', pkgTyped).weight, 1.5);
  assert.equal(read(db, 'stock.quant.package', pkgTyped).location_id, null);

  // Never reuse an existing name in the company
  let pkg2;
  ({ db, id: pkg2 } = create(db, 'stock.quant.package', {}));
  assert.equal(read(db, 'stock.quant.package', pkg2).name, 'PACK0000002');
  assert.throws(() => create(db, 'stock.quant.package', { name: 'PACK0000001' }), /unique/i);

  // MEASURED 6 x 2 = 12 on package without base weight
  let r1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 6, result_package_id: pkgDefault }] });
  db = validate(r1.db, r1.id);
  const pDefault = read(db, 'stock.quant.package', pkgDefault);
  assert.equal(pDefault.weight, 12);
  assert.equal(pDefault.location_id, locA);
  assert.equal(pDefault.company_id, 1);
  assert.equal(pDefault.quant_ids.length, 1);
  assert.equal(pDefault.quant_ids[0].product_id, prod);
  assert.equal(pDefault.quant_ids[0].quantity, 6);
  assert.ok(pDefault.content_description.includes('Pkg Product'));

  // Put 5 x 2 = 10 + 1.5 base = 11.5 > max_weight 10 -> overweight warning (not refusal)
  let r2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 5, result_package_id: pkgTyped }, { product_id: lotProd, qty: 2, lot_name: 'L1', result_package_id: pkgTyped }] });
  db = validate(r2.db, r2.id);
  const pTyped = read(db, 'stock.quant.package', pkgTyped);
  assert.equal(pTyped.weight, 14.5); // 5*2 + 2*1.5 + 1.5 = 14.5
  assert.ok(pTyped.weight_warning);
  assert.equal(pTyped.quant_ids.length, 2);

  // Legacy fields stay readable on old records and cannot be edited
  const legacyDb = {
    ...db,
    records: {
      ...db.records,
      'stock.quant.package': [
        ...db.records['stock.quant.package'],
        { id: 99, name: 'OLD0000001', company_id: 1, package_type: 'pallet', weight: 7.5, picking_id: r1.id, content: [{ product_id: prod, qty: 3 }] },
      ],
    },
    seq: { ...db.seq, 'stock.quant.package': 99 },
  };
  const oldPkg = read(legacyDb, 'stock.quant.package', 99);
  assert.equal(oldPkg.package_type, 'pallet');
  assert.equal(oldPkg.weight, 7.5);
  assert.equal(oldPkg.picking_id, r1.id);
  assert.equal(oldPkg.content[0].qty, 3);
  assert.throws(() => write(legacyDb, 'stock.quant.package', 99, { package_type: 'box' }), /legacy|edited/i);
});

test('C5 & C6: Unpack, Move, reserved refusal naming transfer, smart button, and delete protection', () => {
  const { db: base, locA, locB, prod } = setup();
  let db = base;
  let pkg, emptyPkg;
  ({ db, id: pkg } = create(db, 'stock.quant.package', {}));
  ({ db, id: emptyPkg } = create(db, 'stock.quant.package', {}));

  let r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: locA, move_ids: [{ product_id: prod, qty: 5, result_package_id: pkg }] });
  db = validate(r.db, r.id);

  // Package with stock cannot be deleted
  assert.throws(() => unlink(db, 'stock.quant.package', [pkg]), /stock|delete/i);

  // Move refuses an empty package
  assert.throws(() => runBtn(db, 'stock.quant.package', emptyPkg, 'Move', { location_dest_id: locB }), /empty/i);

  // Reserve in a delivery -> Unpack and Move refuse, naming the transfer
  let del;
  ({ db, id: del } = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: locA, move_ids: [{ product_id: prod, qty: 3 }] }));
  db = runBtn(db, 'stock.picking', del, 'Mark as Todo').db;
  const delName = read(db, 'stock.picking', del).name;
  assert.throws(() => runBtn(db, 'stock.quant.package', pkg, 'Unpack'), new RegExp(delName));
  assert.throws(() => runBtn(db, 'stock.quant.package', pkg, 'Move', { location_dest_id: locB }), new RegExp(delName));

  // Unreserve delivery -> Move works (creates and validates internal transfer with whole package)
  // (and cancel it: a delivery still open would take the goods again once they arrive on the shelf).
  db = runBtn(db, 'stock.picking', del, 'Unreserve').db;
  db = runBtn(db, 'stock.picking', del, 'Cancel').db;
  db = runBtn(db, 'stock.quant.package', pkg, 'Move', { location_dest_id: locB }).db;
  assert.equal(read(db, 'stock.quant.package', pkg).location_id, locB);
  assert.equal(quantsFor(db, prod).find((q) => q.package_id === pkg && q.location_id === locB).quantity, 5);
  assert.equal(quantsFor(db, prod).find((q) => q.package_id === pkg && q.location_id === locA).quantity, 0);

  // Smart button lists the transfers that used the package
  const smart = models['stock.quant.package'].form.smart.find((s) => s.label === 'Transfers');
  assert.ok(smart);
  const transferIds = smart.ids(db, read(db, 'stock.quant.package', pkg));
  assert.ok(transferIds.includes(r.id));
  assert.equal(transferIds.length, 2);

  // Unpack: content becomes loose at locB, package ends empty
  db = runBtn(db, 'stock.quant.package', pkg, 'Unpack').db;
  const unpacked = read(db, 'stock.quant.package', pkg);
  assert.equal(unpacked.location_id, null);
  assert.equal(unpacked.quant_ids.length, 0);
  assert.equal(quantsFor(db, prod).find((q) => !q.package_id && q.location_id === locB).quantity, 5);
  assert.equal(quantsFor(db, prod).find((q) => q.package_id === pkg && q.location_id === locB).quantity, 0);
});

test('two companies never share a package or package type', () => {
  const { db: base, locA, prod } = setup();
  const comp2 = createCompany(base, { name: 'Branch Co' });
  let db = comp2.db;
  const loc2 = create(db, 'stock.location', { name: 'Branch Stock', usage: 'internal', company_id: comp2.id });
  db = loc2.db;

  let pkg1, pkg2, type1;
  ({ db, id: type1 } = create(db, 'stock.package.type', { name: 'C1 Box', sequence_code: 'C1B', company_id: 1 }));
  ({ db, id: pkg1 } = create(db, 'stock.quant.package', { package_type_id: type1, company_id: 1 }));
  ({ db, id: pkg2 } = create(db, 'stock.quant.package', { company_id: comp2.id }));
  assert.equal(read(db, 'stock.quant.package', pkg2).name, 'PACK0000001');

  // Company 2 cannot use Company 1's package or package type
  assert.throws(() => create(db, 'stock.quant.package', { package_type_id: type1, company_id: comp2.id }), /company/i);
  assert.throws(() => create(db, 'stock.picking', {
    company_id: comp2.id, picking_type: 'incoming', state: 'ready', location_dest_id: loc2.id,
    move_ids: [{ product_id: prod, qty: 2, result_package_id: pkg1 }],
  }), /company/i);

  // Active company scoping hides other company packages
  setActiveCompany(comp2.id);
  try {
    assert.deepEqual(search(db, 'stock.quant.package').map((p) => p.id), [pkg2]);
    assert.throws(() => runBtn(db, 'stock.quant.package', pkg1, 'Move', { location_dest_id: locA }), /company|accessible/i);
  } finally {
    setActiveCompany(null);
  }
});
