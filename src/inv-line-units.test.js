import './models/index.js';
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { shownQty, storedQty } from './models/line-unit.js';
import { joinHeld, releasePlaces, reserveMoveLines, returnPicking } from './models/picking.js';
import { exchangePicking, splitPicking } from './models/picking-corrections.js';
import { correctDoneWizard } from './models/picking-correct-done.js';
import { openPickingScrap } from './models/scrap.js';
import { deliverySlip, pickingOperations } from './models/stock-print.js';
import { pickingLabels } from './models/labels.js';
import { valuationReport } from './models/valuation.js';
import { applyDiff, diffDb } from './sync.js';
import { fieldReadonly } from './field-metadata.js';
import { setupDom, find } from './test-support/dom.js';

const findAll = (node, pred, out = []) => {
  if (!node) return out;
  if (pred(node)) out.push(node);
  for (const c of node.childNodes ?? []) findAll(c, pred, out);
  return out;
};

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const onHandQty = (db, prodId, locId) => search(db, 'stock.quant')
  .filter((q) => q.product_id === prodId && (!locId || q.location_id === locId))
  .reduce((s, q) => s + (Number(q.quantity) || 0), 0);
const byName = (db, model, name) => search(db, model).find((r) => r.name === name);
const mainWh = (db) => search(db, 'stock.warehouse').find((w) => w.company_id === (db.settings?.current_company_id ?? 1));
const press = (db, id, label, values, extra) => models['stock.picking'].form.buttons
  .find((b) => b.label === label)
  .run(db, read(db, 'stock.picking', id), values, extra);

function makeUnitsEnv() {
  let db = seed();
  const units = byName(db, 'uom.uom', 'Units');
  const dozens = byName(db, 'uom.uom', 'Dozens');
  const kg = byName(db, 'uom.uom', 'kg');
  const cat = units.category_id;
  const thirdDozen = create(db, 'uom.uom', { name: 'Third-Dozen', category_id: cat, uom_type: 'bigger', ratio: 4 });
  db = thirdDozen.db;
  const tripleDozen = create(db, 'uom.uom', { name: 'Triple-Unit', category_id: cat, uom_type: 'smaller', ratio: 1 / 3 });
  db = tripleDozen.db;
  const pack6 = create(db, 'uom.uom', { name: 'Pack of 6', category_id: cat, uom_type: 'bigger', ratio: 6 });
  db = pack6.db;
  const prod = create(db, 'product', {
    name: 'Bolt', type: 'goods', uom: 'unit', uom_id: units.id, cost: 5, list_price: 10,
  });
  db = prod.db;
  const altProd = create(db, 'product', {
    name: 'Washer', type: 'goods', uom: 'unit', uom_id: units.id, cost: 2, list_price: 4,
  });
  db = altProd.db;
  const weightProd = create(db, 'product', {
    name: 'Flour', type: 'goods', uom: 'kg', uom_id: kg.id, cost: 3, list_price: 6,
  });
  db = weightProd.db;
  return {
    db, units, dozens, kg, thirdDozenId: thirdDozen.id, tripleDozenId: tripleDozen.id,
    pack6Id: pack6.id, prodId: prod.id, altProdId: altProd.id, weightProdId: weightProd.id,
  };
}

function stockUp(db, prodId, qty, lotName = '') {
  const w = mainWh(db);
  const rec = create(db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: w.id,
    location_dest_id: w.lot_stock_id,
    move_ids: [{ product_id: prodId, qty, ...(lotName ? { lot_name: lotName } : {}) }],
  });
  return press(rec.db, rec.id, 'Validate').db;
}

test('shownQty and storedQty convert cleanly and remove float noise including 1/3 ratio', () => {
  const e = makeUnitsEnv();
  const dozenLine = { product_id: e.prodId, unit_id: e.dozens.id };
  const thirdLine = { product_id: e.prodId, unit_id: e.tripleDozenId };

  // 12 stock units in Dozens -> 1, and back -> 12
  assert.equal(shownQty(e.db, dozenLine, 12), 1);
  assert.equal(storedQty(e.db, dozenLine, 1), 12);

  // A third of a dozen (4 stock units) shown in Dozens and typed back gives 4
  const shownThird = shownQty(e.db, dozenLine, 4);
  assert.ok(Math.abs(shownThird - 1 / 3) < 1e-12);
  assert.equal(storedQty(e.db, dozenLine, shownThird), 4);

  // Ratio 1/3 unit round-trips without float drift
  const shownTriple = shownQty(e.db, thirdLine, 7);
  assert.equal(storedQty(e.db, thirdLine, shownTriple), 7);
  assert.equal(storedQty(e.db, thirdLine, shownQty(e.db, thirdLine, 1)), 1);

  // Empty unit_id leaves value in stock unit; empty values stay empty
  assert.equal(shownQty(e.db, { product_id: e.prodId, unit_id: null }, 5), 5);
  assert.equal(storedQty(e.db, { product_id: e.prodId, unit_id: null }, 5), 5);
  assert.equal(shownQty(e.db, dozenLine, null), null);
  assert.equal(storedQty(e.db, dozenLine, ''), '');
});

test('delivery of 2 Dozens reserves 24 stock units and displays 2 / 2', async () => {
  const e = makeUnitsEnv();
  let db = stockUp(e.db, e.prodId, 30);
  const w = mainWh(db);
  const del = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 24, quantity: 24, unit_id: e.dozens.id }],
  });
  db = press(del.db, del.id, 'Mark as Todo').db;
  const quants = search(db, 'stock.quant').filter((q) => q.product_id === e.prodId && q.location_id === w.lot_stock_id);
  const reserved = quants.reduce((s, q) => s + (Number(q.reserved_quantity) || 0), 0);
  assert.equal(reserved, 24);

  const line = read(db, 'stock.picking', del.id).move_ids[0];
  assert.equal(line.unit_id, e.dozens.id);
  const { display } = await import('./ui.jsx');
  const fields = models['stock.picking'].fields.move_ids.fields;
  assert.equal(display(db, fields.qty, line.qty, line), '2.00');
  assert.equal(display(db, fields.quantity, line.quantity, line), '2.00');
  assert.equal(display(db, fields.unit_id, line.unit_id, line), 'Dozens');
});

test('partial receipt of 1 of 2 Dozens leaves a backorder of 1 Dozen (12 stored)', () => {
  const e = makeUnitsEnv();
  const w = mainWh(e.db);
  const rec = create(e.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: w.id,
    location_dest_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 24, quantity: 12, unit_id: e.dozens.id }],
  });
  const res = press(rec.db, rec.id, 'Validate', undefined, { backorder: true });
  const db = res.db;
  assert.equal(onHandQty(db, e.prodId, w.lot_stock_id), 12);
  const backorder = search(db, 'stock.picking').find((p) => p.backorder_id === rec.id);
  assert.equal(backorder.move_ids.length, 1);
  assert.equal(backorder.move_ids[0].unit_id, e.dozens.id);
  assert.equal(backorder.move_ids[0].qty, 12);
  assert.equal(shownQty(db, backorder.move_ids[0], backorder.move_ids[0].qty), 1);
});

test('return, Split, exchange, multi-step route keep unit_id and differing units never merge', () => {
  const e = makeUnitsEnv();
  let db = stockUp(e.db, e.prodId, 36);
  const w = mainWh(db);
  const ship = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 24, quantity: 24, unit_id: e.dozens.id }],
  });
  db = press(ship.db, ship.id, 'Validate').db;

  // Return carries unit_id
  const ret = returnPicking(db, read(db, 'stock.picking', ship.id));
  const retPick = read(ret.db, 'stock.picking', ret.id);
  assert.equal(retPick.move_ids[0].unit_id, e.dozens.id);
  assert.equal(retPick.move_ids[0].qty, 24);

  // Split carries unit_id
  const splitSrc = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 12, quantity: 6, unit_id: e.pack6Id }],
  });
  const splitDb = splitPicking(splitSrc.db, read(splitSrc.db, 'stock.picking', splitSrc.id));
  const afterOrig = read(splitDb, 'stock.picking', splitSrc.id);
  const splitChild = search(splitDb, 'stock.picking').find((p) => p.backorder_id === splitSrc.id);
  assert.equal(afterOrig.move_ids[0].unit_id, e.pack6Id);
  assert.equal(splitChild.move_ids[0].unit_id, e.pack6Id);

  // Exchange carries unit_id (available on a ready/done return)
  const ex = exchangePicking(ret.db, retPick);
  const exPick = read(ex.db, 'stock.picking', ex.id);
  assert.equal(exPick.move_ids[0].unit_id, e.dozens.id);

  // Two lines differing only by unit_id do not merge in joinHeld / releasePlaces, and partial reservation preserves unit_id
  const heldA = { product_id: e.prodId, qty: 12, quantity: 12, unit_id: e.dozens.id, location_id: w.lot_stock_id };
  const heldB = { product_id: e.prodId, qty: 12, quantity: 12, unit_id: e.units.id, location_id: w.lot_stock_id };
  assert.equal(joinHeld([heldA, heldB]).length, 2);
  assert.equal(releasePlaces([heldA, heldB]).length, 2);
  const shelf = create(e.db, 'stock.location', { name: 'Shelf Split', parent_id: w.lot_stock_id, usage: 'internal' });
  let splitDbStock = stockUp(shelf.db, e.altProdId, 5);
  const recShelf = create(splitDbStock, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: w.id, location_dest_id: shelf.id,
    move_ids: [{ product_id: e.altProdId, qty: 7 }],
  });
  splitDbStock = press(recShelf.db, recShelf.id, 'Validate').db;
  const partialRes = reserveMoveLines(splitDbStock, {
    picking_type: 'outgoing', company_id: 1, location_id: w.lot_stock_id,
    move_ids: [{ product_id: e.altProdId, qty: 12, unit_id: e.dozens.id }],
  });
  assert.equal(partialRes.move_ids.length, 2);
  assert.equal(partialRes.move_ids[0].unit_id, e.dozens.id);
  assert.equal(partialRes.move_ids[1].unit_id, e.dozens.id);

  // Multi-step warehouse route preserves unit_id across releaseStep
  let mwDb = write(db, 'stock.warehouse', w.id, { delivery_steps: 'pick_pack_ship' });
  const mwWh = read(mwDb, 'stock.warehouse', w.id);
  const pickType = search(mwDb, 'stock.picking.type').find((pt) => pt.warehouse_id === w.id && pt.name === 'Pick');
  const packType = search(mwDb, 'stock.picking.type').find((pt) => pt.warehouse_id === w.id && pt.name === 'Pack');
  const step2 = create(mwDb, 'stock.picking', {
    picking_type: 'internal', picking_type_id: packType.id, state: 'waiting',
    warehouse_id: w.id, location_id: mwWh.wh_pack_stock_loc_id, location_dest_id: mwWh.wh_output_stock_loc_id,
    move_ids: [{ product_id: e.prodId, qty: 12, unit_id: e.dozens.id }],
  });
  const step1 = create(step2.db, 'stock.picking', {
    picking_type: 'internal', picking_type_id: pickType.id, state: 'ready',
    warehouse_id: w.id, location_id: mwWh.lot_stock_id, location_dest_id: mwWh.wh_pack_stock_loc_id,
    move_ids: [{ product_id: e.prodId, qty: 12, quantity: 12, unit_id: e.dozens.id }],
    next_picking_ids: [step2.id],
  });
  mwDb = write(step1.db, 'stock.picking', step2.id, { move_orig_picking_id: step1.id });
  const step1Done = press(mwDb, step1.id, 'Validate').db;
  const releasedStep2 = read(step1Done, 'stock.picking', step2.id);
  assert.equal(releasedStep2.move_ids[0].unit_id, e.dozens.id);
});

test('draft onchange updates stored quantities on unit change and clears incompatible unit on product change', () => {
  const e = makeUnitsEnv();
  const moveOnchange = models['stock.picking'].fields.move_ids.onchange;
  const picking = { id: 1, state: 'draft' };

  // 2 Units -> Dozens keeps shown value 2, so stored qty becomes 24 and typed quantity 1 -> 12
  const prev1 = { product_id: e.prodId, qty: 2, quantity: 1, unit_id: null };
  const next1 = { ...prev1, unit_id: e.dozens.id };
  const out1 = moveOnchange(next1, 'unit_id', e.db, picking, { previous: prev1 });
  assert.equal(out1.qty, 24);
  assert.equal(out1.quantity, 12);

  // Empty quantity stays empty when switching unit
  const prev2 = { product_id: e.prodId, qty: 2, quantity: null, unit_id: null };
  const next2 = { ...prev2, unit_id: e.dozens.id };
  const out2 = moveOnchange(next2, 'unit_id', e.db, picking, { previous: prev2 });
  assert.equal(out2.qty, 24);
  assert.equal(out2.quantity, null);

  // Another product keeps the shown numbers and starts in its own stock unit, whatever that is
  const dozenLine = { product_id: e.prodId, qty: 24, quantity: 12, unit_id: e.dozens.id };
  for (const product_id of [e.altProdId, e.weightProdId]) {
    const swapped = moveOnchange({ ...dozenLine, product_id }, 'product_id', e.db, picking, { previous: dozenLine });
    assert.deepEqual(swapped, { product_id, qty: 2, quantity: 1, unit_id: null });
  }
});

test('valuation and on-hand after validating 1 Dozen equal validating 12 Units', () => {
  const e1 = makeUnitsEnv();
  const w1 = mainWh(e1.db);
  const rDozen = create(e1.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: w1.id,
    location_dest_id: w1.lot_stock_id,
    move_ids: [{ product_id: e1.prodId, qty: 12, unit_id: e1.dozens.id }],
  });
  const dbDozen = press(rDozen.db, rDozen.id, 'Validate').db;

  const e2 = makeUnitsEnv();
  const w2 = mainWh(e2.db);
  const rUnit = create(e2.db, 'stock.picking', {
    picking_type: 'incoming', state: 'ready', warehouse_id: w2.id,
    location_dest_id: w2.lot_stock_id,
    move_ids: [{ product_id: e2.prodId, qty: 12 }],
  });
  const dbUnit = press(rUnit.db, rUnit.id, 'Validate').db;

  assert.equal(onHandQty(dbDozen, e1.prodId, w1.lot_stock_id), onHandQty(dbUnit, e2.prodId, w2.lot_stock_id));
  assert.deepEqual(valuationReport(dbDozen), valuationReport(dbUnit));
});

test('guard refuses incompatible unit locally and through applyDiff, allows legacy records, and leaves other company untouched', () => {
  const e = makeUnitsEnv();
  const w = mainWh(e.db);

  // Local refusal on create
  assert.throws(
    () => create(e.db, 'stock.picking', {
      picking_type: 'incoming', state: 'draft', warehouse_id: w.id,
      move_ids: [{ product_id: e.prodId, qty: 5, unit_id: e.kg.id }],
    }),
    /The unit must be of the same category as the product unit\./,
  );

  // Valid draft, then tampered through diffDb + applyDiff -> refused by server guard
  const valid = create(e.db, 'stock.picking', {
    picking_type: 'incoming', state: 'draft', warehouse_id: w.id,
    move_ids: [{ product_id: e.prodId, qty: 12, unit_id: e.dozens.id }],
  });
  const tamperedDb = {
    ...valid.db,
    records: {
      ...valid.db.records,
      'stock.picking': valid.db.records['stock.picking'].map((p) => (
        p.id === valid.id ? { ...p, move_ids: [{ ...p.move_ids[0], unit_id: e.kg.id }] } : p
      )),
    },
  };
  assert.throws(
    () => applyDiff(valid.db, diffDb(valid.db, tamperedDb)),
    /The unit must be of the same category as the product unit\./,
  );

  // Legacy record already carrying an incompatible unit is not blocked when updating note
  const legacyDb = {
    ...valid.db,
    records: {
      ...valid.db.records,
      'stock.picking': valid.db.records['stock.picking'].map((p) => (
        p.id === valid.id ? { ...p, move_ids: [{ product_id: e.prodId, qty: 5, unit_id: e.kg.id }] } : p
      )),
    },
  };
  const updatedLegacy = write(legacyDb, 'stock.picking', valid.id, { note: 'legacy note ok' });
  assert.equal(read(updatedLegacy, 'stock.picking', valid.id).note, 'legacy note ok');

  // Non-draft read-only metadata for unit_id
  const unitField = models['stock.picking'].fields.move_ids.fields.unit_id;
  assert.equal(fieldReadonly(unitField, { product_id: e.prodId, parent_state: 'draft' }, e.db), false);
  assert.equal(fieldReadonly(unitField, { product_id: e.prodId, parent_state: 'ready' }, e.db), true);

  // Other company's transfer unaffected
  const comp2 = create(valid.db, 'res.company', { name: 'Beta Co' });
  const wh2 = create(comp2.db, 'stock.warehouse', { name: 'WH2', code: 'WH2', company_id: comp2.id });
  const loc2 = create(wh2.db, 'stock.location', { name: 'Stock2', usage: 'internal', company_id: comp2.id });
  const p2 = create(loc2.db, 'stock.picking', {
    picking_type: 'incoming', state: 'draft', company_id: comp2.id, warehouse_id: wh2.id,
    location_dest_id: loc2.id, move_ids: [{ product_id: e.prodId, qty: 24, unit_id: e.dozens.id }],
  });
  assert.equal(read(p2.db, 'stock.picking', p2.id).move_ids[0].unit_id, e.dozens.id);
});

test('prints, labels, wizards, and import/export handle line units and stock quantities correctly', async () => {
  const e = makeUnitsEnv();
  let db = stockUp(e.db, e.prodId, 36);
  const w = mainWh(db);
  const del = create(db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 24, quantity: 24, unit_id: e.dozens.id }],
  });
  const slip = deliverySlip(del.db, read(del.db, 'stock.picking', del.id));
  assert.equal(slip.rows[0].ordered, 2);
  assert.equal(slip.rows[0].delivered, 2);
  assert.equal(slip.rows[0].uom, 'Dozens');

  // Picking operations: uniform unit uses line unit; mixed units summed fall back to stock unit
  const opsSingle = pickingOperations(del.db, read(del.db, 'stock.picking', del.id));
  assert.equal(opsSingle.products[0].qty, 2);
  assert.equal(opsSingle.products[0].uom, 'Dozens');

  const mixed = create(del.db, 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [
      { product_id: e.prodId, qty: 12, quantity: 12, unit_id: e.dozens.id },
      { product_id: e.prodId, qty: 3, quantity: 3, unit_id: e.units.id },
    ],
  });
  const opsMixed = pickingOperations(mixed.db, read(mixed.db, 'stock.picking', mixed.id));
  assert.equal(opsMixed.products[0].qty, 15);
  assert.equal(opsMixed.products[0].uom, 'Units');

  // Labels keep counting stock units
  const lbls = pickingLabels(del.db, [del.id]);
  assert.equal(lbls.reduce((s, r) => s + (r.copies ?? 1), 0), 24);

  // Wizards stay in stock units and expose the stock unit name
  const doneDel = press(del.db, del.id, 'Validate').db;
  const donePick = read(doneDel, 'stock.picking', del.id);
  const corrSpec = correctDoneWizard(doneDel, donePick);
  const corrLinesField = corrSpec.fields.find((f) => f.name === 'lines');
  assert.equal(corrLinesField.default[0].done_qty, 24);
  assert.equal(corrLinesField.fields.new_qty.suffix(corrLinesField.default[0], doneDel), 'Units');

  const scrapNav = openPickingScrap(doneDel, donePick);
  const scrapId = Number(scrapNav.go.split('/').pop());
  const scrapRec = read(scrapNav.db, 'stock.scrap', scrapId);
  assert.equal(scrapRec.scrap_qty, 24);
  assert.equal(models['stock.scrap'].fields.scrap_qty.suffix(scrapRec, scrapNav.db), 'Units');

  const { exportTable } = await import('./views/ExportDialog.jsx');
  const { fromCsv, importCsvRows } = await import('./csv.js');
  // Import/export carries unit_id
  const exported = exportTable(del.db, 'stock.picking', [read(del.db, 'stock.picking', del.id)], ['name', 'move_ids'], true);
  assert.match(String(exported.rows[1][2]), new RegExp(`"unit_id":${e.dozens.id}`));
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  commit(del.db);
  const { StockPrint } = await import('./views/StockPrint.jsx');
  const slipHtml = renderToStaticMarkup(React.createElement(StockPrint, { model: 'stock.picking', id: String(del.id), report: 'slip', preview: true }));
  assert.match(slipHtml, /2\s+Dozens/);

  // Compatible CSV import preserves line unit_id and stored qty
  const parsedRows = fromCsv(`origin,picking_type,move_ids\nIMP-U1,outgoing,"[{""product_id"":${e.prodId},""qty"":24,""unit_id"":${e.dozens.id}}]"\n`);
  const imported = importCsvRows(del.db, 'stock.picking', { warehouse_id: w.id }, parsedRows);
  const impPick = search(imported.db, 'stock.picking').find((p) => p.origin === 'IMP-U1');
  assert.equal(impPick.move_ids[0].unit_id, e.dozens.id);
  assert.equal(impPick.move_ids[0].qty, 24);
});

test('UI grid renders unit_id stock placeholder, converts qty on unit switch, and locks unit_id once confirmed', async () => {
  const { makeEl } = setupDom();
  const e = makeUnitsEnv();
  const w = mainWh(e.db);
  const draft = create(e.db, 'stock.picking', {
    picking_type: 'outgoing', state: 'draft', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 2, quantity: null }],
  });

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  await initStore();
  commit(draft.db);
  globalThis.location = { hash: `#/inventory/deliveries/${draft.id}` };

  const { FormView } = await import('./views/FormView.jsx');
  const rootEl = makeEl('div');
  rootEl.ownerDocument = globalThis.document;
  const root = createRoot(rootEl);

  await React.act(async () => {
    root.render(React.createElement(FormView, {
      leaf: { model: 'stock.picking', key: 'deliveries', label: 'Deliveries' },
      id: draft.id,
      base: '#/inventory/deliveries',
      params: new URLSearchParams(),
    }));
  });

  const reactProps = (node) => node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
  // Draft row: unit select defaults visually to stock unit ('Units'), Demand = 2, Quantity placeholder empty
  const selects = findAll(rootEl, (n) => n.tagName === 'SELECT');
  const unitSelect = selects.find((s) => String(s.getAttribute?.('aria-label') || '').startsWith('Unit'));
  assert.ok(unitSelect, 'Unit select must render in move_ids grid');
  assert.equal(String(reactProps(unitSelect).value), String(e.units.id));

  const inputs = findAll(rootEl, (n) => n.tagName === 'INPUT');
  const demandInput = inputs.find((inp) => String(inp.getAttribute?.('aria-label') || '').startsWith('Demand'));
  const qtyInput = inputs.find((inp) => String(inp.getAttribute?.('aria-label') || '').startsWith('Quantity'));
  assert.equal(String(reactProps(demandInput).value), '2');
  assert.equal(reactProps(qtyInput).value, '');

  // Switching Unit to Dozens keeps visible Demand '2' while converting stored qty to 24
  await React.act(async () => {
    reactProps(unitSelect).onChange({ target: { value: String(e.dozens.id) } });
  });
  const saveBtn = find(rootEl, (n) => n.tagName === 'BUTTON' && n.textContent === 'Save');
  await React.act(async () => {
    await reactProps(saveBtn).onClick();
  });
  const savedPick = read(getDb(), 'stock.picking', draft.id);
  assert.equal(savedPick.move_ids[0].unit_id, e.dozens.id);
  assert.equal(savedPick.move_ids[0].qty, 24);
  const updatedDemand = findAll(rootEl, (n) => n.tagName === 'INPUT')
    .find((inp) => String(inp.getAttribute?.('aria-label') || '').startsWith('Demand'));
  assert.equal(String(reactProps(updatedDemand).value), '2');

  // Non-draft row without unit_id renders stock unit name readonly (not blank, not editable select)
  const ready = create(getDb(), 'stock.picking', {
    picking_type: 'outgoing', state: 'ready', warehouse_id: w.id,
    location_id: w.lot_stock_id, partner_id: 1,
    move_ids: [{ product_id: e.prodId, qty: 24, quantity: 24 }],
  });
  commit(ready.db);
  await React.act(async () => {
    root.render(React.createElement(FormView, {
      leaf: { model: 'stock.picking', key: 'deliveries', label: 'Deliveries' },
      id: ready.id,
      base: '#/inventory/deliveries',
      params: new URLSearchParams(),
    }));
  });
  const readyUnitSelect = findAll(rootEl, (n) => n.tagName === 'SELECT')
    .find((s) => String(s.getAttribute?.('aria-label') || '').startsWith('Unit'));
  assert.equal(readyUnitSelect, undefined);
  assert.ok(find(rootEl, (n) => n.tagName === 'SPAN' && n.textContent === 'Units'));
});

test('an incompatible unit stays on its own line only and is read in the stock unit', async () => {
  const { display } = await import('./ui.jsx');
  const e = makeUnitsEnv();
  const made = create(e.db, 'stock.picking', { picking_type: 'incoming', state: 'draft', warehouse_id: mainWh(e.db).id, move_ids: [{ product_id: e.prodId, qty: 12, unit_id: e.dozens.id }] });
  const withRecord = (vals) => ({ ...made.db, records: { ...made.db.records, 'stock.picking': made.db.records['stock.picking'].map((p) => (p.id === made.id ? { ...p, ...vals } : p)) } });
  const odd = { product_id: e.prodId, qty: 5, unit_id: e.kg.id };
  const legacy = withRecord({ move_ids: [odd] });
  assert.throws(() => write(legacy, 'stock.picking', made.id, { move_ids: [odd, odd] }), /same category/);
  const { fields } = models['stock.picking'].fields.move_ids;
  assert.equal(display(legacy, fields.unit_id, e.kg.id, odd), 'Units');
  assert.equal(display(legacy, fields.qty, 1, { product_id: e.prodId, unit_id: e.dozens.id }), display(legacy, { type: 'float', digits: 5 }, 1 / 12));
});
