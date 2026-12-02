import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search } from './orm.js';
import { seed } from './seed.js';
import { createCompany, setCompanies } from './models/company.js';
import { receive, valuationByCategory, valuationProductLayers, valuationReport } from './models/valuation.js';
import { fromCsv, tableToRows } from './csv.js';
import { readXlsx } from './xlsx.js';
import { find, setupDom } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : (node.childNodes ?? []).map(textOf).join(''));

function cleanValuationDb() {
  const db = seed();
  return {
    ...db,
    records: {
      ...db.records,
      product: [],
      'product.category': [],
      'stock.quant': [],
      'stock.valuation.layer': [],
    },
  };
}

function setupDownloadSpy(makeEl) {
  const downloads = [];
  const origCreateElement = globalThis.document.createElement;
  const origCreateElementNS = globalThis.document.createElementNS;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;

  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  globalThis.document.createElement = (tag) => {
    const el = makeEl(tag);
    const origSetAttr = el.setAttribute;
    el.setAttribute = (name, value) => {
      origSetAttr(name, value);
      if (name === 'colspan' || name === 'colSpan') el.colSpan = Number(value);
      if (name === 'rowspan' || name === 'rowSpan') el.rowSpan = Number(value);
    };
    el.click = () => {
      if (tag.toLowerCase() === 'a') {
        downloads.push({ filename: el.download, blob: el._blob ?? downloads.at(-1)?.blob });
      }
    };
    return el;
  };
  URL.createObjectURL = (blob) => {
    downloads.push({ filename: null, blob });
    return 'blob:test';
  };
  URL.revokeObjectURL = () => {};

  const takeLast = async () => {
    const entry = downloads.pop();
    if (!entry?.blob) return null;
    const buf = new Uint8Array(await entry.blob.arrayBuffer());
    return {
      filename: entry.filename,
      bytes: buf,
      text: async () => entry.blob.text(),
    };
  };

  const restore = () => {
    globalThis.document.createElement = origCreateElement;
    globalThis.document.createElementNS = origCreateElementNS;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  };

  return { takeLast, restore };
}

test('valuationByCategory: grouped total equals ungrouped total, nested paths resolve, and uncategorized maps to Undefined', () => {
  let db = cleanValuationDb();
  const rootCat = create(db, 'product.category', { name: 'Hardware' });
  db = rootCat.db;
  const childCat = create(db, 'product.category', { name: 'Fasteners', parent_id: rootCat.id });
  db = childCat.db;
  const leafCat = create(db, 'product.category', { name: 'Bolts', parent_id: childCat.id });
  db = leafCat.db;

  const pRoot = create(db, 'product', { name: 'Frame', type: 'goods', categ_id: rootCat.id, cost: 100 });
  db = pRoot.db;
  const pLeaf = create(db, 'product', { name: 'M8 Bolt', type: 'goods', categ_id: leafCat.id, cost: 2 });
  db = pLeaf.db;
  const pLeaf2 = create(db, 'product', { name: 'M10 Bolt', type: 'goods', categ_id: leafCat.id, cost: 3 });
  db = pLeaf2.db;
  const pUncat = create(db, 'product', { name: 'Loose Crate', type: 'goods', cost: 25 });
  db = pUncat.db;
  const pZero = create(db, 'product', { name: 'Depleted Item', type: 'goods', categ_id: rootCat.id, cost: 10 });
  db = pZero.db;

  db.records['stock.valuation.layer'] = [
    { id: 1, product_id: pRoot.id, company_id: 1, date: '2026-01-10', quantity: 3, unit_cost: 100, value: 300 },
    { id: 2, product_id: pLeaf.id, company_id: 1, date: '2026-01-10', quantity: 50, unit_cost: 2, value: 100 },
    { id: 3, product_id: pLeaf2.id, company_id: 1, date: '2026-01-10', quantity: 20, unit_cost: 3, value: 60 },
    { id: 4, product_id: pUncat.id, company_id: 1, date: '2026-01-10', quantity: 4, unit_cost: 25, value: 100 },
    { id: 5, product_id: pZero.id, company_id: 1, date: '2026-01-10', quantity: 0, unit_cost: 10, value: 0 },
  ];

  const report = valuationReport(db, { at: '2026-01-31' });
  const ungroupedTotal = Object.values(report).reduce((s, v) => s + (v.value ?? 0), 0);
  const groups = valuationByCategory(report, db);
  const groupedTotal = groups.reduce((s, g) => s + g.value, 0);

  assert.equal(groupedTotal, ungroupedTotal);
  assert.equal(groupedTotal, 560);
  assert.equal(groups.length, 3);

  const hwGroup = groups.find((g) => g.categ_id === rootCat.id);
  assert.equal(hwGroup.name, 'Hardware');
  assert.equal(hwGroup.qty, 3);
  assert.equal(hwGroup.value, 300);
  assert.deepEqual(hwGroup.products.map((p) => p.product_id), [pRoot.id]);

  const boltsGroup = groups.find((g) => g.categ_id === leafCat.id);
  assert.equal(boltsGroup.name, 'Hardware / Fasteners / Bolts');
  assert.equal(boltsGroup.qty, 70);
  assert.equal(boltsGroup.value, 160);
  assert.deepEqual(boltsGroup.products.map((p) => p.product_id), [pLeaf.id, pLeaf2.id]);

  const uncatGroup = groups.find((g) => g.categ_id === null);
  assert.equal(uncatGroup.name, 'Undefined');
  assert.equal(uncatGroup.qty, 4);
  assert.equal(uncatGroup.value, 100);
});

test('valuationByCategory: qty subtotal requires shared UoM and omits qty when any product has qty === null', () => {
  let db = cleanValuationDb();
  const unitsUom = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const kgUom = search(db, 'uom.uom').find((u) => u.name === 'kg');
  assert.ok(unitsUom && kgUom);

  const catSame = create(db, 'product.category', { name: 'Same UoM' });
  db = catSame.db;
  const catMixed = create(db, 'product.category', { name: 'Mixed UoM' });
  db = catMixed.db;
  const catUnavail = create(db, 'product.category', { name: 'With Legacy' });
  db = catUnavail.db;

  // One uses explicit uom_id for Units, the other relies on legacy uom: 'unit' -> both resolve to Units
  const pSameA = create(db, 'product', { name: 'Same A', type: 'goods', categ_id: catSame.id, uom_id: unitsUom.id, cost: 10 });
  db = pSameA.db;
  const pSameB = create(db, 'product', { name: 'Same B', type: 'goods', categ_id: catSame.id, uom: 'unit', cost: 20 });
  db = pSameB.db;

  const pMixUnit = create(db, 'product', { name: 'Mix Unit', type: 'goods', categ_id: catMixed.id, uom_id: unitsUom.id, cost: 10 });
  db = pMixUnit.db;
  const pMixKg = create(db, 'product', { name: 'Mix Kg', type: 'goods', categ_id: catMixed.id, uom_id: kgUom.id, cost: 15 });
  db = pMixKg.db;

  const pValued = create(db, 'product', { name: 'Valued Item', type: 'goods', categ_id: catUnavail.id, uom_id: unitsUom.id, cost: 30 });
  db = pValued.db;
  // Unlayered legacy stock -> qty === null at historical date
  const pLegacy = create(db, 'product', { name: 'Legacy Unvalued', type: 'goods', categ_id: catUnavail.id, uom_id: unitsUom.id, cost: 12, qty_available: 5 });
  db = pLegacy.db;

  db.records['stock.valuation.layer'] = [
    { id: 11, product_id: pSameA.id, company_id: 1, date: '2026-01-10', quantity: 2, unit_cost: 10, value: 20 },
    { id: 12, product_id: pSameB.id, company_id: 1, date: '2026-01-10', quantity: 5, unit_cost: 20, value: 100 },
    { id: 13, product_id: pMixUnit.id, company_id: 1, date: '2026-01-10', quantity: 4, unit_cost: 10, value: 40 },
    { id: 14, product_id: pMixKg.id, company_id: 1, date: '2026-01-10', quantity: 3, unit_cost: 15, value: 45 },
    { id: 15, product_id: pValued.id, company_id: 1, date: '2026-01-10', quantity: 2, unit_cost: 30, value: 60 },
  ];

  const report = valuationReport(db, { at: '2026-01-31' });
  assert.equal(report[pLegacy.id].qty, null);

  const groups = valuationByCategory(report, db);
  const gSame = groups.find((g) => g.categ_id === catSame.id);
  assert.equal(gSame.qty, 7);
  assert.equal(gSame.value, 120);

  const gMixed = groups.find((g) => g.categ_id === catMixed.id);
  assert.equal(gMixed.qty, null);
  assert.equal(gMixed.value, 85);

  const gUnavail = groups.find((g) => g.categ_id === catUnavail.id);
  assert.equal(gUnavail.qty, null);
  assert.equal(gUnavail.value, 60);
});

test('valuationByCategory combined with warehouse filter and valuationProductLayers drill-down sum to product value', () => {
  let db = cleanValuationDb();
  const catA = create(db, 'product.category', { name: 'Warehouse A Cat' });
  db = catA.db;
  const catB = create(db, 'product.category', { name: 'Warehouse B Cat' });
  db = catB.db;

  const loc1 = create(db, 'stock.location', { name: 'WH1/Stock', usage: 'internal', company_id: 1 });
  db = loc1.db;
  const wh1 = create(db, 'stock.warehouse', { name: 'North WH', code: 'NWH', lot_stock_id: loc1.id, company_id: 1 });
  db = wh1.db;
  const loc2 = create(db, 'stock.location', { name: 'WH2/Stock', usage: 'internal', company_id: 1 });
  db = loc2.db;
  const wh2 = create(db, 'stock.warehouse', { name: 'South WH', code: 'SWH', lot_stock_id: loc2.id, company_id: 1 });
  db = wh2.db;

  const p1 = create(db, 'product', { name: 'North Item', type: 'goods', categ_id: catA.id, cost: 20, cost_method: 'fifo', valuation: 'real_time' });
  db = p1.db;
  const p2 = create(db, 'product', { name: 'Dual Item', type: 'goods', categ_id: catB.id, cost: 10, cost_method: 'fifo', valuation: 'real_time' });
  db = p2.db;

  const pickWh1In1 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'done', warehouse_id: wh1.id, location_dest_id: loc1.id, company_id: 1 });
  db = pickWh1In1.db;
  const pickWh1In2 = create(db, 'stock.picking', { picking_type: 'incoming', state: 'done', warehouse_id: wh1.id, location_dest_id: loc1.id, company_id: 1 });
  db = pickWh1In2.db;
  const pickWh2In = create(db, 'stock.picking', { picking_type: 'incoming', state: 'done', warehouse_id: wh2.id, location_dest_id: loc2.id, company_id: 1 });
  db = pickWh2In.db;

  // p1 only in WH1 (received in two batches before and after cutoff)
  db = receive(db, p1.id, 3, 20, { date: '2026-01-10', reference: 'REC-N1', pickingId: pickWh1In1.id, stockLine: { location_id: loc1.id } });
  db = receive(db, p1.id, 2, 25, { date: '2026-01-20', reference: 'REC-N2', pickingId: pickWh1In2.id, stockLine: { location_id: loc1.id } });
  db = receive(db, p1.id, 4, 30, { date: '2026-02-05', reference: 'REC-N-FUTURE', pickingId: pickWh1In2.id, stockLine: { location_id: loc1.id } });

  // p2 in both WH1 (at $10) and WH2 (at $10)
  db = receive(db, p2.id, 4, 10, { date: '2026-01-12', reference: 'REC-D1', pickingId: pickWh1In1.id, stockLine: { location_id: loc1.id } });
  db = receive(db, p2.id, 6, 10, { date: '2026-01-15', reference: 'REC-D2', pickingId: pickWh2In.id, stockLine: { location_id: loc2.id } });

  // Group combined with warehouse filter at today() vs historical date
  const repWh1 = valuationReport(db, { at: '2026-01-31', warehouseId: wh1.id });
  const wh1Groups = valuationByCategory(repWh1, db);
  const groupedSum = wh1Groups.reduce((s, g) => s + g.value, 0);
  const ungroupedSum = Object.values(repWh1).reduce((s, v) => s + (v.value ?? 0), 0);
  assert.equal(groupedSum, ungroupedSum);

  // Drill-down for p2 scoped to WH1 sums to WH1's value for p2 ($40)
  const p2LayersWh1 = valuationProductLayers(db, p2.id, { at: '2026-01-31', warehouseId: wh1.id });
  assert.deepEqual(p2LayersWh1.map((l) => l.reference), ['REC-D1']);
  assert.equal(p2LayersWh1.reduce((s, l) => s + l.value, 0), repWh1[p2.id].value);

  // Drill-down for p1 at 2026-01-31 excludes 2026-02-05 future layer and sums to valuationReport value at 2026-01-31
  const repJan = valuationReport(db, { at: '2026-01-31' });
  const p1LayersJan = valuationProductLayers(db, p1.id, { at: '2026-01-31' });
  assert.deepEqual(p1LayersJan.map((l) => l.reference), ['REC-N1', 'REC-N2']);
  assert.equal(p1LayersJan.reduce((s, l) => s + l.value, 0), repJan[p1.id].value);
  assert.equal(repJan[p1.id].value, 110);
});

test('valuationProductLayers filters by companyId when multiple companies share or hold layers', () => {
  let db = cleanValuationDb();
  const branch = createCompany(db, { name: 'Val Layer Branch', currency_id: read(db, 'res.company', 1).currency_id });
  db = setCompanies(branch.db, { current: 1, allowed: [1, branch.id] });

  const prod = create(db, 'product', { name: 'Shared Drill Prod', type: 'goods', cost: 10 });
  db = prod.db;
  db.records['stock.valuation.layer'] = [
    { id: 501, product_id: prod.id, company_id: 1, date: '2026-01-10', reference: 'CO1-L1', quantity: 3, unit_cost: 10, value: 30 },
    { id: 502, product_id: prod.id, company_id: branch.id, date: '2026-01-10', reference: 'CO2-L1', quantity: 5, unit_cost: 12, value: 60 },
  ];

  const repCo1 = valuationReport(db, { at: '2026-01-31', companyId: 1 });
  const layersCo1 = valuationProductLayers(db, prod.id, { at: '2026-01-31', companyId: 1 });
  assert.deepEqual(layersCo1.map((l) => l.reference), ['CO1-L1']);
  assert.equal(layersCo1.reduce((s, l) => s + l.value, 0), repCo1[prod.id].value);

  const repCo2 = valuationReport(db, { at: '2026-01-31', companyId: branch.id });
  const layersCo2 = valuationProductLayers(db, prod.id, { at: '2026-01-31', companyId: branch.id });
  assert.deepEqual(layersCo2.map((l) => l.reference), ['CO2-L1']);
  assert.equal(layersCo2.reduce((s, l) => s + l.value, 0), repCo2[prod.id].value);
});

test('valuationProductLayers: a warehouse drill-down keeps the unlocated opening layer the filtered report values', () => {
  let db = cleanValuationDb();
  const cat = create(db, 'product.category', { name: 'Opening Basis Cat' });
  db = cat.db;
  const loc1 = create(db, 'stock.location', { name: 'WH1/Stock', usage: 'internal', company_id: 1 });
  db = loc1.db;
  const wh1 = create(db, 'stock.warehouse', { name: 'North WH', code: 'NWH', lot_stock_id: loc1.id, company_id: 1 });
  db = wh1.db;
  const loc2 = create(db, 'stock.location', { name: 'WH2/Stock', usage: 'internal', company_id: 1 });
  db = loc2.db;
  const wh2 = create(db, 'stock.warehouse', { name: 'South WH', code: 'SWH', lot_stock_id: loc2.id, company_id: 1 });
  db = wh2.db;

  const prod = create(db, 'product', { name: 'Opening Item', type: 'goods', categ_id: cat.id, cost: 10, cost_method: 'fifo', valuation: 'real_time' });
  db = prod.db;

  // The stock sits in two warehouses, so one of them is only a part of the company stock.
  db.records['stock.quant'] = [
    { id: 9301, product_id: prod.id, location_id: loc1.id, company_id: 1, quantity: 4 },
    { id: 9302, product_id: prod.id, location_id: loc2.id, company_id: 1, quantity: 6 },
  ];

  db.records['stock.valuation.layer'] = [
    { id: 9311, product_id: prod.id, company_id: 1, date: '0001-01-01', reference: 'Opening stock', opening: true, quantity: 10, unit_cost: 10, value: 100 },
    { id: 9312, product_id: prod.id, company_id: 1, date: '2026-01-10', reference: 'REC-N', location_id: loc1.id, warehouse_id: wh1.id, quantity: 4, unit_cost: 12, value: 48 },
    { id: 9313, product_id: prod.id, company_id: 1, date: '2026-01-12', reference: 'REC-S', location_id: loc2.id, warehouse_id: wh2.id, quantity: 6, unit_cost: 14, value: 84 },
  ];

  // The opening layer carries no location metadata, but it is part of the company-wide layer cost
  // the filtered report values the selected quantity from, so it belongs in the drill-down.
  const layersWh1 = valuationProductLayers(db, prod.id, { at: '2026-01-31', warehouseId: wh1.id });
  assert.deepEqual(layersWh1.map((l) => l.reference), ['Opening stock', 'REC-N']);

  const repWh1 = valuationReport(db, { at: '2026-01-31', warehouseId: wh1.id });
  assert.equal(repWh1[prod.id].qty, 4);
  assert.equal(repWh1[prod.id].value, 46.4, 'the selected quantity is valued at the company-wide layer cost (232 / 20)');
  assert.notEqual(
    layersWh1.reduce((s, l) => s + l.value, 0),
    repWh1[prod.id].value,
    'the raw layer sum is not the row value, so the drill-down must not present it as one',
  );

  // Without a filter the drill-down is the whole company stack and does reconcile with the row.
  const repAll = valuationReport(db, { at: '2026-01-31' });
  const layersAll = valuationProductLayers(db, prod.id, { at: '2026-01-31' });
  assert.equal(layersAll.reduce((s, l) => s + l.value, 0), repAll[prod.id].value);
});

test('valuationProductLayers: a layer without a date is left out, like valuationReport leaves it out', () => {
  let db = cleanValuationDb();
  const prod = create(db, 'product', { name: 'Undated Layer Item', type: 'goods', cost: 10 });
  db = prod.db;
  db.records['stock.valuation.layer'] = [
    { id: 9321, product_id: prod.id, company_id: 1, date: '2026-01-10', reference: 'DATED', quantity: 2, unit_cost: 10, value: 20 },
    { id: 9322, product_id: prod.id, company_id: 1, reference: 'UNDATED', quantity: 3, unit_cost: 10, value: 30 },
  ];

  const layers = valuationProductLayers(db, prod.id, { at: '2026-01-31' });
  assert.deepEqual(layers.map((l) => l.reference), ['DATED']);

  // The report values the same layers, so both sides share one basis.
  const rep = valuationReport(db, { at: '2026-01-31' });
  assert.equal(rep[prod.id].qty, 2);
  assert.equal(rep[prod.id].value, 20);
  assert.equal(layers.reduce((s, l) => s + l.value, 0), rep[prod.id].value);
});

test('valuationByCategory: a category without any known value is unavailable, a mixed one keeps the known subtotal', () => {
  let db = cleanValuationDb();
  const catUnknown = create(db, 'product.category', { name: 'All Unknown' });
  db = catUnknown.db;
  const catMixed = create(db, 'product.category', { name: 'Mixed Known' });
  db = catMixed.db;

  // Legacy stock without layers: its quantity at a past date is unknown, so its value is unavailable.
  const pUnknown = create(db, 'product', { name: 'Unknown Value Item', type: 'goods', categ_id: catUnknown.id, cost: 12, qty_available: 5 });
  db = pUnknown.db;
  const pKnown = create(db, 'product', { name: 'Known Value Item', type: 'goods', categ_id: catMixed.id, cost: 30 });
  db = pKnown.db;
  const pMixedUnknown = create(db, 'product', { name: 'Mixed Unknown Item', type: 'goods', categ_id: catMixed.id, cost: 8, qty_available: 3 });
  db = pMixedUnknown.db;

  db.records['stock.valuation.layer'] = [
    { id: 9331, product_id: pKnown.id, company_id: 1, date: '2026-01-10', quantity: 2, unit_cost: 30, value: 60 },
  ];

  const report = valuationReport(db, { at: '2026-01-31' });
  assert.equal(report[pUnknown.id].value, null);
  assert.equal(report[pMixedUnknown.id].value, null);

  const groups = valuationByCategory(report, db);
  const unknownGroup = groups.find((g) => g.categ_id === catUnknown.id);
  assert.equal(unknownGroup.value, null, 'a category without a known member value is unavailable, not zero');
  assert.equal(unknownGroup.qty, null);

  const mixedGroup = groups.find((g) => g.categ_id === catMixed.id);
  assert.equal(mixedGroup.value, 60, 'a mixed category keeps the subtotal of its known members');
  assert.equal(mixedGroup.qty, null);
});

test('valuationByCategory: the category path and the legacy unit lookup are memoized for the length of one call', () => {
  const build = (count) => {
    let db = cleanValuationDb();
    const cat = create(db, 'product.category', { name: 'Memo Cat' });
    db = cat.db;
    const ids = [];
    for (let i = 0; i < count; i++) {
      const p = create(db, 'product', { name: `Memo Item ${i}`, type: 'goods', categ_id: cat.id, uom: 'unit', cost: 10 });
      db = p.db;
      ids.push(p.id);
    }
    db.records['stock.valuation.layer'] = ids.map((id, i) => ({
      id: 9400 + i, product_id: id, company_id: 1, date: '2026-01-10', quantity: 1, unit_cost: 10, value: 10,
    }));
    return { db, report: valuationReport(db, { at: '2026-01-31' }) };
  };

  // Count the record scans the grouping does on the category tree and on the unit list.
  // Reading a category record computes its own full path, so those scans are counted apart.
  const scans = (data, model) => {
    const list = data.db.records[model] ?? [];
    let count = 0;
    const counting = new Proxy(list, {
      get(target, prop, receiver) {
        if (prop === 'find') return (...args) => {
          if (!(new Error().stack ?? '').includes('withComputed')) count += 1;
          return target.find(...args);
        };
        return Reflect.get(target, prop, receiver);
      },
    });
    valuationByCategory(data.report, { ...data.db, records: { ...data.db.records, [model]: counting } });
    return count;
  };

  const small = build(3);
  const large = build(9);
  assert.equal(scans(large, 'product.category'), scans(small, 'product.category'), 'the category path is not rebuilt per product');
  assert.equal(scans(large, 'uom.uom'), scans(small, 'uom.uom'), 'the legacy unit lookup is not repeated per product');

  // The grouping itself is unchanged.
  const groups = valuationByCategory(large.report, large.db);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].value, 90);
  assert.equal(groups[0].qty, 9);
});

test('Valuation UI: Group By Product Category renders sections + subtotals, exports consistent columns to CSV/XLSX, and drills down to valuation layers', async () => {
  const { makeEl } = setupDom();
  const spy = setupDownloadSpy(makeEl);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore();

  let db = cleanValuationDb();
  const unitsUom = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const kgUom = search(db, 'uom.uom').find((u) => u.name === 'kg');

  const parentCat = create(db, 'product.category', { name: 'Devices' });
  db = parentCat.db;
  const subCat = create(db, 'product.category', { name: 'Sensors', parent_id: parentCat.id });
  db = subCat.db;
  const mixedCat = create(db, 'product.category', { name: 'Bulk Goods' });
  db = mixedCat.db;
  const legacyCat = create(db, 'product.category', { name: 'Legacy Stock' });
  db = legacyCat.db;

  const pSensor = create(db, 'product', { name: 'Temp Sensor', type: 'goods', categ_id: subCat.id, uom_id: unitsUom.id, cost: 50 });
  db = pSensor.db;
  const pBulk1 = create(db, 'product', { name: 'Bulk Box', type: 'goods', categ_id: mixedCat.id, uom_id: unitsUom.id, cost: 10 });
  db = pBulk1.db;
  const pBulk2 = create(db, 'product', { name: 'Bulk Powder', type: 'goods', categ_id: mixedCat.id, uom_id: kgUom.id, cost: 20 });
  db = pBulk2.db;
  const pUncat = create(db, 'product', { name: 'Mystery Part', type: 'goods', uom_id: unitsUom.id, cost: 15 });
  db = pUncat.db;
  const pHistUnavail = create(db, 'product', { name: 'Old Unlayered', type: 'goods', categ_id: legacyCat.id, uom_id: unitsUom.id, cost: 10, qty_available: 4 });
  db = pHistUnavail.db;

  db.records['stock.valuation.layer'] = [
    { id: 701, product_id: pSensor.id, company_id: 1, date: '2026-01-05', reference: 'SENS-IN-1', quantity: 2, unit_cost: 50, value: 100 },
    { id: 702, product_id: pSensor.id, company_id: 1, date: '2026-01-15', reference: 'SENS-IN-2', quantity: 1, unit_cost: 50, value: 50 },
    { id: 703, product_id: pSensor.id, company_id: 1, date: '2026-03-01', reference: 'SENS-FUTURE', quantity: 5, unit_cost: 50, value: 250 },
    { id: 704, product_id: pBulk1.id, company_id: 1, date: '2026-01-10', reference: 'BULK-BOX', quantity: 3, unit_cost: 10, value: 30 },
    { id: 705, product_id: pBulk2.id, company_id: 1, date: '2026-01-10', reference: 'BULK-KG', quantity: 2, unit_cost: 20, value: 40 },
    { id: 706, product_id: pUncat.id, company_id: 1, date: '2026-01-10', reference: 'UNCAT-IN', quantity: 2, unit_cost: 15, value: 30 },
  ];

  await React.act(async () => store.commit(db));

  const { Reports } = await import('./views/Reports.jsx');
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);

  try {
    await React.act(async () => root.render(React.createElement(Reports, { leaf: { report: 'valuation' } })));
    const asOfInput = find(host, (n) => props(n)?.['aria-label'] === 'As of');
    await React.act(async () => props(asOfInput).onChange({ target: { value: '2026-01-31' } }));

    // Enable Group By: Product Category
    const groupSelect = find(host, (n) => props(n)?.['aria-label'] === 'Group By');
    assert.ok(groupSelect, 'Group By select exists');
    await React.act(async () => props(groupSelect).onChange({ target: { value: 'categ_id' } }));

    const table = find(host, (n) => n.tagName === 'TABLE');
    const tbody = find(table, (n) => n.tagName === 'TBODY');
    const trs = (tbody.childNodes ?? []).filter((n) => n.tagName === 'TR');
    const rowTexts = trs.map((tr) => (tr.childNodes ?? []).filter((n) => n.tagName === 'TD').map((td) => textOf(td)));

    // Section rows + Subtotal rows
    assert.ok(rowTexts.some((cells) => cells[0] === 'Devices / Sensors'));
    assert.ok(rowTexts.some((cells) => cells[0] === 'Bulk Goods'));
    assert.ok(rowTexts.some((cells) => cells[0] === 'Legacy Stock'));
    assert.ok(rowTexts.some((cells) => cells[0] === 'Undefined'));

    // Check Subtotal rows: Devices / Sensors (shared UoM qty=3, $150.00), Bulk Goods (mixed UoM blank qty, $70.00), Legacy Stock (Historical valuation unavailable qty, no value)
    const sensorsIdx = rowTexts.findIndex((c) => c[0] === 'Devices / Sensors');
    assert.deepEqual(rowTexts[sensorsIdx + 2], ['Subtotal', '3', '', '$150.00']);

    const bulkIdx = rowTexts.findIndex((c) => c[0] === 'Bulk Goods');
    assert.deepEqual(rowTexts[bulkIdx + 3], ['Subtotal', '', '', '$70.00']);

    const legacyIdx = rowTexts.findIndex((c) => c[0] === 'Legacy Stock');
    assert.deepEqual(rowTexts[legacyIdx + 2], ['Subtotal', 'Historical valuation unavailable', '', '-'], 'a category without a known value shows no amount');

    // Expand Temp Sensor layer drill-down and verify layers + sum at date <= 2026-01-31
    const sensorRow = trs.find((tr) => textOf(tr).includes('Temp Sensor'));
    const toggleBtn = find(sensorRow, (n) => n.tagName === 'BUTTON' && props(n)?.['aria-label'] === 'Valuation Layers');
    assert.ok(toggleBtn, 'Product layer drill-down button exists');
    await React.act(async () => props(toggleBtn).onClick());

    const drillTable = find(host, (n) => n.tagName === 'TABLE' && props(n)?.['aria-label'] === 'Valuation Layers');
    assert.ok(drillTable, 'Expanded Valuation Layers table renders');
    const drillText = textOf(drillTable);
    assert.ok(drillText.includes('SENS-IN-1'));
    assert.ok(drillText.includes('SENS-IN-2'));
    assert.ok(!drillText.includes('SENS-FUTURE'), 'Future layer after report date is excluded from drill-down');
    assert.ok(drillText.includes('$150.00'), 'Layer drill-down total sums to product report value at the date');
    assert.ok(!drillText.includes('Product value'), 'without a warehouse or location filter the layer total is the row value');

    // tableToRows keeps uniform 4-column width and excludes expanded no-export drill row
    const exportedRows = tableToRows(table);
    assert.ok(exportedRows.every((r) => r.length === 4), 'All tableToRows rows have 4 columns');
    assert.ok(!exportedRows.flat().some((cell) => cell.includes('SENS-IN-1')), 'Expanded drill-down is omitted from export');

    // CSV export includes section and Subtotal rows
    const csvBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.includes('CSV'));
    await React.act(async () => props(csvBtn).onClick());
    const csvRows = fromCsv(await (await spy.takeLast()).text());
    assert.ok(csvRows.every((r) => r.length === 4));
    assert.ok(csvRows.some((r) => r[0] === 'Devices / Sensors'));
    assert.ok(csvRows.some((r) => r[0] === 'Subtotal' && r[1] === '3' && r[3] === '$150.00'));
    assert.ok(csvRows.some((r) => r[0] === 'Subtotal' && r[1] === '' && r[3] === '$70.00'));
    assert.ok(csvRows.some((r) => r[0] === 'Undefined'));

    // XLSX export also stays 4 columns wide with Subtotal rows
    const xlsxBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.includes('XLSX'));
    await React.act(async () => props(xlsxBtn).onClick());
    const xlsxParsed = readXlsx((await spy.takeLast()).bytes);
    assert.ok(xlsxParsed.rows.some((r) => r[0] === 'Subtotal' && r[3] === 150));
  } finally {
    spy.restore();
    await React.act(async () => root.unmount());
  }
});

test('Valuation UI: a warehouse drill-down keeps the opening layer, dates it, and shows the row value basis', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const store = await import('./store.js');
  await store.initStore();

  let db = cleanValuationDb();
  const cat = create(db, 'product.category', { name: 'Opening UI Cat' });
  db = cat.db;
  const loc1 = create(db, 'stock.location', { name: 'WH1/Stock', usage: 'internal', company_id: 1 });
  db = loc1.db;
  const wh1 = create(db, 'stock.warehouse', { name: 'North WH', code: 'NWH', lot_stock_id: loc1.id, company_id: 1 });
  db = wh1.db;
  const loc2 = create(db, 'stock.location', { name: 'WH2/Stock', usage: 'internal', company_id: 1 });
  db = loc2.db;
  const wh2 = create(db, 'stock.warehouse', { name: 'South WH', code: 'SWH', lot_stock_id: loc2.id, company_id: 1 });
  db = wh2.db;

  const prod = create(db, 'product', { name: 'Opening Item', type: 'goods', categ_id: cat.id, cost: 10, cost_method: 'fifo', valuation: 'real_time' });
  db = prod.db;
  db.records['stock.quant'] = [
    { id: 9501, product_id: prod.id, location_id: loc1.id, company_id: 1, quantity: 4 },
    { id: 9502, product_id: prod.id, location_id: loc2.id, company_id: 1, quantity: 6 },
  ];
  db.records['stock.valuation.layer'] = [
    { id: 9511, product_id: prod.id, company_id: 1, date: '0001-01-01', reference: 'Opening stock', opening: true, quantity: 10, unit_cost: 10, value: 100 },
    { id: 9512, product_id: prod.id, company_id: 1, date: '2026-01-10', reference: 'REC-N', location_id: loc1.id, warehouse_id: wh1.id, quantity: 4, unit_cost: 12, value: 48 },
    { id: 9513, product_id: prod.id, company_id: 1, date: '2026-01-12', reference: 'REC-S', location_id: loc2.id, warehouse_id: wh2.id, quantity: 6, unit_cost: 14, value: 84 },
  ];

  await React.act(async () => store.commit(db));

  const { Reports } = await import('./views/Reports.jsx');
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);

  try {
    await React.act(async () => root.render(React.createElement(Reports, { leaf: { report: 'valuation' } })));
    const asOfInput = find(host, (n) => props(n)?.['aria-label'] === 'As of');
    await React.act(async () => props(asOfInput).onChange({ target: { value: '2026-01-31' } }));

    const whSelect = find(host, (n) => props(n)?.['aria-label'] === 'Warehouse');
    assert.ok(whSelect, 'Warehouse select exists');
    await React.act(async () => props(whSelect).onChange({ target: { value: String(wh1.id) } }));

    const table = find(host, (n) => n.tagName === 'TABLE');
    const tbody = find(table, (n) => n.tagName === 'TBODY');
    const trs = (tbody.childNodes ?? []).filter((n) => n.tagName === 'TR');
    const rowTexts = trs.map((tr) => (tr.childNodes ?? []).filter((n) => n.tagName === 'TD').map((td) => textOf(td)));

    // The row shows the selected quantity valued at the company-wide layer cost: 4 x (232 / 20).
    const productRow = rowTexts.find((cells) => cells[0]?.includes('Opening Item'));
    assert.ok(productRow, 'the product is listed under the warehouse filter');
    assert.equal(productRow[1], '4');
    assert.equal(productRow[3], '$46.40');

    const productTr = trs.find((tr) => textOf(tr).includes('Opening Item'));
    const toggleBtn = find(productTr, (n) => n.tagName === 'BUTTON' && props(n)?.['aria-label'] === 'Valuation Layers');
    assert.ok(toggleBtn, 'layer drill-down button exists');
    await React.act(async () => props(toggleBtn).onClick());

    const drillTable = find(host, (n) => n.tagName === 'TABLE' && props(n)?.['aria-label'] === 'Valuation Layers');
    assert.ok(drillTable, 'the drill-down table renders');
    const drillText = textOf(drillTable);
    assert.ok(drillText.includes('Opening stock'), 'the unlocated opening layer is listed');
    assert.ok(drillText.includes('REC-N'));
    assert.ok(!drillText.includes('REC-S'), 'the layer of the other warehouse stays out');
    assert.ok(drillText.includes('$148.00'), 'the layer total is the sum of the listed layers');
    assert.ok(drillText.includes('Product value'), 'the row value is labelled');
    assert.ok(drillText.includes('$46.40'), 'the row value is shown next to the layer total');

    const drillRows = (find(drillTable, (n) => n.tagName === 'TBODY').childNodes ?? []).filter((n) => n.tagName === 'TR');
    const cellsOf = (row) => (row.childNodes ?? []).filter((n) => n.tagName === 'TD').map((td) => textOf(td));
    const openingRow = drillRows.find((tr) => textOf(tr).includes('Opening stock'));
    assert.equal(cellsOf(openingRow)[0], 'Opening', 'the opening-stock sentinel date reads as Opening');
    const datedRow = drillRows.find((tr) => textOf(tr).includes('REC-N'));
    assert.match(cellsOf(datedRow)[0], /2026/, 'layer dates use the report date formatter');
    assert.notEqual(cellsOf(datedRow)[0], '2026-01-10', 'layer dates are formatted, not raw ISO');

    assert.ok(
      textOf(host).includes('Product value = selected quantity valued at the company-wide average layer cost'),
      'the drill-down says how the row value is built',
    );
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('Arabic i18n keys for Valuation grouping and layer drill-down resolve cleanly', async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (k === 'mizan-lang' ? 'ar' : null), setItem() {} };
  try {
    const { t } = await import(`./i18n.js?valcat-ar=${Date.now()}`);
    assert.equal(t('Group By'), 'تجميع حسب');
    assert.equal(t('Product Category'), 'فئة المنتج');
    assert.equal(t('Subtotal'), 'المجموع الفرعي');
    assert.equal(t('Valuation Layers'), 'طبقات التقييم');
    assert.equal(t('Undefined'), 'غير محدد');
    assert.equal(t('Uncategorized'), 'غير مصنف');
  } finally {
    globalThis.localStorage = prevStorage;
  }
});
