import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainCompany, createCompany, restrictRecords } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { reservePicking } from './models/picking.js';
import { setupDom, find } from './test-support/dom.js';

const textOf = (n) => (n?.nodeType === 3 ? n.nodeValue : (n?.childNodes ?? []).map(textOf).join(''));
const propsOf = (n) => {
  const k = Object.keys(n ?? {}).find((key) => key.startsWith('__reactProps$'));
  return k ? n[k] : null;
};
const findAll = (n, pred, out = []) => {
  if (!n) return out;
  if (pred(n)) out.push(n);
  for (const c of n.childNodes ?? []) findAll(c, pred, out);
  return out;
};
import { LABEL_FORMATS, LABEL_TYPES, ZPL_SIZES, defaultLabelFormat, defaultZplSize, formatsForModel, locationLabels, lotLabels, pickingLabels, productLabels, sheets } from './models/labels.js';
import { labelsToZpl, zplEscape, zplNeedsUnicodeFont } from './models/zpl.js';
import { translate } from './i18n.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const pick = (db, id) => read(db, 'stock.picking', id);
const press = (db, id, label, opts = {}) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, pick(db, id), undefined, opts);

function makeEnv() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const kgUom = search(db, 'uom.uom').find((u) => u.name === 'kg');
  const unitUom = search(db, 'uom.uom').find((u) => u.name === 'Units');

  const p1 = create(db, 'product', { name: 'Oak Chair', default_code: 'CHR-1', barcode: '1111111111111', list_price: 200, type: 'goods', uom_id: unitUom.id });
  const p2 = create(p1.db, 'product', { name: 'Steel Bolt', default_code: 'BLT-2', barcode: '2222222222222', list_price: 10, type: 'goods', uom_id: unitUom.id, tracking: 'lot' });
  const pKg = create(p2.db, 'product', { name: 'Bulk Flour', default_code: 'FLR-1', barcode: '3333333333333', list_price: 5, type: 'goods', uom: 'kg', uom_id: kgUom.id });
  const pArch = create(pKg.db, 'product', { name: 'Old Lamp', default_code: 'OLD-1', barcode: '4444444444444', type: 'goods', active: false });

  const pkgWithBc = create(pArch.db, 'product.packaging', { name: 'Box of 10', product_id: p1.id, qty: 10, barcode: '9999999999999' });
  const pkgNoBc = create(pkgWithBc.db, 'product.packaging', { name: 'Crate of 20', product_id: p1.id, qty: 20, barcode: '' });

  const shelf = create(pkgNoBc.db, 'stock.location', { name: 'Bin A', parent_id: wh.lot_stock_id, usage: 'internal', barcode: 'LOC-BIN-A' });

  const eur = search(shelf.db, 'res.currency').find((c) => c.name === 'EUR');
  const wholesale = create(shelf.db, 'product.pricelist', { name: 'Wholesale', items: [{ product_id: null, min_qty: 10, fixed_price: 0, percent: 10 }] });

  return {
    db: wholesale.db, wh, unitId: p1.id, lotProdId: p2.id, kgId: pKg.id, archId: pArch.id,
    pkgWithBcId: pkgWithBc.id, pkgNoBcId: pkgNoBc.id, shelfId: shelf.id, eurId: eur.id, pricelistId: wholesale.id,
  };
}

test('productLabels builds labels without reference in name, handles packaging, pricelist, and validation', () => {
  const e = makeEnv();
  const basic = productLabels(e.db, { ids: [e.unitId], copies: 2, withPrice: false, extra: 'Fragile' });
  assert.deepEqual(basic, [{
    name: 'Oak Chair',
    barcode: '1111111111111',
    text: '1111111111111',
    reference: 'CHR-1',
    packaging: '',
    price: '',
    extra: 'Fragile',
    copies: 2,
  }]);

  assert.throws(() => productLabels(e.db, { ids: [e.unitId], copies: 0 }), /You need to set a positive quantity\./);
  assert.throws(() => productLabels(e.db, { ids: [e.unitId], copies: -2 }), /You need to set a positive quantity\./);
  assert.throws(() => productLabels(e.db, { ids: [e.unitId], copies: 1.5 }), /You need to set a positive quantity\./);
  assert.throws(() => productLabels(e.db, { ids: [e.archId], copies: 1 }), /No product to print, if the product is archived please unarchive it before printing its label\./);
  assert.throws(() => productLabels(e.db, { ids: [], copies: 1 }), /No product to print, if the product is archived please unarchive it before printing its label\./);

  const withPkgBc = productLabels(e.db, { ids: [e.unitId], copies: 1, packagingId: e.pkgWithBcId, withPrice: true });
  assert.equal(withPkgBc[0].barcode, '9999999999999');
  assert.equal(withPkgBc[0].packaging, 'Box of 10');
  assert.equal(withPkgBc[0].price, '$2,000.00');

  const withPkgNoBc = productLabels(e.db, { ids: [e.unitId], copies: 1, packagingId: e.pkgNoBcId, withPrice: true });
  assert.equal(withPkgNoBc[0].barcode, '');
  assert.equal(withPkgNoBc[0].text, '');
  assert.equal(withPkgNoBc[0].packaging, 'Crate of 20');

  // 10% off from 10 units, which one box reaches and one unit does not.
  const boxed = productLabels(e.db, { ids: [e.unitId], copies: 1, packagingId: e.pkgWithBcId, pricelistId: e.pricelistId, withPrice: true });
  assert.equal(boxed[0].price, '$1,800.00');
  const single = productLabels(e.db, { ids: [e.unitId], copies: 1, pricelistId: e.pricelistId, withPrice: true });
  assert.equal(single[0].price, '$200.00');
});

test('two companies: product prices follow company currency and hidden records are rejected in Labels view', async () => {
  const e = makeEnv();
  const c2 = createCompany(ensureMainCompany(e.db), { name: 'Euro Branch', currency_id: e.eurId });
  const pCo2 = create(c2.db, 'product', { name: 'Branch Item', default_code: 'BR-1', barcode: '5555555555555', list_price: 100, company_id: c2.id });
  const labels = productLabels(pCo2.db, { ids: [pCo2.id], copies: 1, withPrice: true });
  assert.equal(labels[0].price, '100.00 €');

  const pick1 = create(pCo2.db, 'stock.picking', { picking_type: 'incoming', state: 'draft', location_dest_id: e.wh.lot_stock_id, company_id: 1, move_ids: [{ product_id: e.unitId, qty: 2 }] });
  const restricted = { ...pick1.db, records: restrictRecords(pick1.db, new Set([c2.id])).records };

  setupDom();
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { Labels } = await import('./views/Labels.jsx');
  await initStore();
  await commit(restricted);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      root.render(React.createElement(Labels, { model: 'stock.picking', params: new URLSearchParams(`ids=${pick1.id}`) }));
    });
    assert.ok(textOf(host).includes('Record not found.'));
  } finally {
    await React.act(async () => { root.unmount(); });
  }
});

test('pickingLabels handles operation quantities, demand fallback, lots, kg products, custom copies, draft and done transfers', () => {
  const e = makeEnv();
  const rec = create(e.db, 'stock.picking', {
    picking_type: 'incoming',
    state: 'ready',
    location_dest_id: e.wh.lot_stock_id,
    move_ids: [
      { product_id: e.unitId, qty: 2 },
      { product_id: e.unitId, qty: 3 },
      { product_id: e.lotProdId, qty: 2, lot_name: 'LOT-A' },
      { product_id: e.lotProdId, qty: 3, lot_name: 'LOT-B' },
      { product_id: e.kgId, qty: 12.5 },
    ],
  });
  const doneDb = press(rec.db, rec.id, 'Validate').db;

  // Done transfer with Operation Quantities
  const doneProds = pickingLabels(doneDb, [rec.id], { kind: 'products', quantity: 'picking' });
  assert.deepEqual(doneProds.map((l) => [l.name, l.barcode, l.copies]), [
    ['Oak Chair', '1111111111111', 5],
    ['Steel Bolt', 'LOT-A', 2],
    ['Steel Bolt', 'LOT-B', 3],
    ['Bulk Flour', '3333333333333', 1],
  ]);

  // Draft transfer with no quantities -> uses demand
  const draft = create(doneDb, 'stock.picking', {
    picking_type: 'outgoing',
    state: 'draft',
    location_id: e.wh.lot_stock_id,
    move_ids: [{ product_id: e.unitId, qty: 4 }, { product_id: e.kgId, qty: 7 }],
  });
  const draftProds = pickingLabels(draft.db, [draft.id], { kind: 'products', quantity: 'picking' });
  assert.deepEqual(draftProds.map((l) => [l.name, l.copies]), [['Oak Chair', 4], ['Bulk Flour', 1]]);

  // Custom copies per product
  const customProds = pickingLabels(doneDb, [rec.id], { kind: 'products', quantity: 'custom', copies: 2 });
  assert.deepEqual(customProds.map((l) => [l.name, l.barcode, l.copies]), [
    ['Oak Chair', '1111111111111', 2],
    ['Steel Bolt', '2222222222222', 2],
    ['Bulk Flour', '3333333333333', 2],
  ]);

  // Lots: One per lot/SN vs One per unit (kg product with lot gives 1)
  const kgTracked = write(doneDb, 'product', e.kgId, { tracking: 'lot' });
  const lotPick = create(kgTracked, 'stock.picking', {
    picking_type: 'incoming',
    state: 'ready',
    location_dest_id: e.wh.lot_stock_id,
    move_ids: [
      { product_id: e.lotProdId, qty: 3, quantity: 3, lot_name: 'LOT-X' },
      { product_id: e.kgId, qty: 5, quantity: 5, lot_name: 'LOT-KG' },
    ],
  });
  assert.deepEqual(pickingLabels(lotPick.db, [lotPick.id], { kind: 'lots', perUnit: false }).map((l) => [l.barcode, l.copies]), [
    ['LOT-X', 1],
    ['LOT-KG', 1],
  ]);
  assert.deepEqual(pickingLabels(lotPick.db, [lotPick.id], { kind: 'lots', perUnit: true }).map((l) => [l.barcode, l.copies]), [
    ['LOT-X', 3],
    ['LOT-KG', 1],
  ]);

  // Reserved outgoing transfer with lots
  const out = create(doneDb, 'stock.picking', {
    picking_type: 'outgoing',
    state: 'draft',
    location_id: e.wh.lot_stock_id,
    move_ids: [{ product_id: e.lotProdId, qty: 2 }],
  });
  const resOutDb = reservePicking(out.db, pick(out.db, out.id));
  const outLots = pickingLabels(resOutDb, [out.id], { kind: 'lots', perUnit: true });
  assert.equal(outLots.reduce((s, l) => s + l.copies, 0), 2);
});

test('lotLabels and locationLabels return expected fields', () => {
  const e = makeEnv();
  const lot = create(e.db, 'stock.lot', { name: 'SN-900', product_id: e.lotProdId });
  assert.deepEqual(lotLabels(lot.db, { ids: [lot.id], copies: 3 }), [{
    name: 'Steel Bolt',
    barcode: 'SN-900',
    text: 'SN-900',
    reference: 'BLT-2',
    packaging: '',
    price: '',
    extra: '',
    copies: 3,
  }]);

  assert.deepEqual(locationLabels(e.db, { ids: [e.shelfId], copies: 2 }), [{
    name: 'WH/Stock/Bin A',
    barcode: 'LOC-BIN-A',
    text: 'LOC-BIN-A',
    reference: '',
    packaging: '',
    price: '',
    extra: '',
    copies: 2,
  }]);
});

test('sheets fills 2x7 row by row for 1, 14, and 15 labels and caps at 5000', () => {
  const mk = (n) => [{ name: 'Item', barcode: '1', text: '1', reference: '', packaging: '', price: '', extra: '', copies: n }];

  const p1 = sheets(mk(1), 2, 7);
  assert.equal(p1.length, 1);
  assert.equal(p1[0].length, 7);
  assert.equal(p1[0][0][0].name, 'Item');
  assert.equal(p1[0][0][1], null);
  assert.equal(p1[0][6][1], null);

  const p14 = sheets(mk(14), 2, 7);
  assert.equal(p14.length, 1);
  assert.ok(p14[0].flat().every(Boolean));

  const p15 = sheets(mk(15), 2, 7);
  assert.equal(p15.length, 2);
  assert.ok(p15[0].flat().every(Boolean));
  assert.equal(p15[1][0][0].name, 'Item');
  assert.equal(p15[1][0][1], null);

  assert.equal(sheets(mk(5000), 2, 7).length, Math.ceil(5000 / 14));
  assert.throws(() => sheets(mk(5001), 2, 7), /5000/);
});

test('formats and ZPL sizes table matches Odoo 20 measured specs', () => {
  assert.deepEqual(formatsForModel('product'), ['dymo', '2x7', '4x7', '4x12', 'zpl']);
  assert.equal(defaultLabelFormat('product'), '2x7');
  assert.deepEqual(formatsForModel('stock.lot'), ['4x12', 'zpl']);
  assert.equal(defaultLabelFormat('stock.lot'), '4x12');
  assert.deepEqual(formatsForModel('stock.location'), ['4x7', 'zpl']);
  assert.equal(defaultLabelFormat('stock.location'), '4x7');
  assert.deepEqual(LABEL_TYPES.map((x) => x.id), ['barcode', 'qr']);
  assert.equal(LABEL_FORMATS['2x7'].columns, 2);
  assert.equal(LABEL_FORMATS['2x7'].rows, 7);
  assert.deepEqual(ZPL_SIZES.normal, { id: 'normal', label: 'Normal (2.25" x 1.25")', widthIn: 2.25, heightIn: 1.25, dpi: 203 });
  assert.deepEqual(ZPL_SIZES.small, { id: 'small', label: 'Small (1.25" x 1.00")', widthIn: 1.25, heightIn: 1.00, dpi: 203 });
  assert.deepEqual(ZPL_SIZES.alternative, { id: 'alternative', label: 'Alternative (2.00" x 1.00")', widthIn: 2.00, heightIn: 1.00, dpi: 203 });
  assert.deepEqual(ZPL_SIZES.jewelry, { id: 'jewelry', label: 'Jewelry (2.20" x 0.50")', widthIn: 2.20, heightIn: 0.50, dpi: 203 });
  assert.equal(defaultZplSize('product'), 'normal');
  assert.equal(defaultZplSize('stock.lot'), 'alternative');
  assert.equal(defaultZplSize('stock.location'), 'small');
});

test('labelsToZpl emits one ^XA..^XZ per distinct label with ^PQ, ^CI28, ^FH and escapes ^ ~ _ \\ and Arabic', () => {
  const escapedCtrl = zplEscape('A^XZ~JR_test\\1');
  assert.equal(escapedCtrl, 'A_5EXZ_7EJR_5Ftest_5C1');
  assert.ok(!escapedCtrl.includes('^') && !escapedCtrl.includes('~'));

  const zpl = labelsToZpl([
    { name: 'Chair ^XZ ~JR _\\', barcode: '12345', text: '12345', reference: 'كرسي', packaging: '', price: '$10.00', extra: '', copies: 4 },
    { name: 'Chair ^XZ ~JR _\\', barcode: '12345', text: '12345', reference: 'كرسي', packaging: '', price: '$10.00', extra: '', copies: 2 },
  ], 'normal', 'barcode');

  assert.equal(zpl.match(/\^XA/g).length, 1);
  assert.equal(zpl.match(/\^XZ/g).length, 1);
  assert.ok(zpl.includes('^CI28'));
  assert.ok(zpl.includes('^FH'));
  assert.ok(zpl.includes('^PQ6'));
  assert.ok(zpl.includes('_5EXZ'));
  assert.ok(zpl.includes('_7EJR'));
  assert.ok(zpl.includes('_5F_5C'));
  // Arabic "كرسي" UTF-8 bytes encoded as uppercase hex
  assert.ok(zpl.includes('_D9_83_D8_B1_D8_B3_D9_8A'));
  assert.ok(zpl.includes('^BCN'));

  const qrZpl = labelsToZpl([{ name: 'QR Item', barcode: 'ABC-1', text: 'ABC-1', reference: '', packaging: '', price: '', extra: '', copies: 1 }], 'alternative', 'qr');
  assert.ok(qrZpl.includes('^BQN'));
  assert.ok(qrZpl.includes('^PW406'));
  assert.ok(qrZpl.includes('^LL203'));
});

test('Print Labels buttons and listActions are registered on product, lot, location and picking', () => {
  const e = makeEnv();
  for (const model of ['product', 'stock.lot', 'stock.location', 'stock.picking']) {
    const btn = models[model].form.buttons.find((b) => b.label === 'Print Labels');
    const act = models[model].listActions.find((a) => a.label === 'Print Labels');
    assert.ok(btn, `${model} form button`);
    assert.ok(act && act.requiresSelection, `${model} listAction`);
    assert.equal(btn.run(e.db, { id: 7, move_ids: [{ product_id: 1, qty: 1 }] }).go, `#/labels/${model}?ids=7`);
    assert.equal(act.run(e.db, [3, 4]).go, `#/labels/${model}?ids=3,4`);
  }
  const pickBtn = models['stock.picking'].form.buttons.find((b) => b.label === 'Print Labels');
  assert.equal(Boolean(pickBtn.when({ id: 1, move_ids: [] })), false);
  assert.equal(Boolean(pickBtn.when({ id: 1, move_ids: [{ product_id: 1, qty: 1 }] })), true);
});

test('Labels view and App route render sheets, persist choices, escape extra text, never auto-print, and handle bad routes', async () => {
  const e = makeEnv();
  setupDom();
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  const storeMem = new Map();
  globalThis.localStorage = { getItem: (k) => storeMem.get(k) ?? null, setItem: (k, v) => storeMem.set(k, String(v)) };
  let printCalls = 0;
  globalThis.print = () => { printCalls += 1; };
  globalThis.scrollTo = () => {};

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { App } = await import('./App.jsx');

  await initStore();
  await commit(e.db);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);

  try {
    globalThis.location.hash = `#/labels/product?ids=${e.unitId}`;
    await React.act(async () => { root.render(React.createElement(App)); });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(printCalls, 0, 'Labels page must never open print dialog automatically');

    const labelEl = find(host, (n) => typeof n.className === 'string' && n.className.includes('label-2x7'));
    assert.ok(labelEl, 'renders default 2x7 label');
    for (const cls of ['label-name', 'label-code', 'label-text', 'label-reference', 'label-packaging', 'label-extra', 'label-price']) {
      assert.ok(find(labelEl, (n) => typeof n.className === 'string' && n.className.includes(cls)), `has child ${cls}`);
    }

    // Extra Content is plain text, not HTML
    const extraInput = find(host, (n) => n.tagName === 'INPUT' && propsOf(n)?.['data-field'] === 'extra');
    assert.ok(extraInput);
    await React.act(async () => { propsOf(extraInput).onChange({ target: { value: '<b>Bold</b>' } }); });
    const extraNode = find(host, (n) => typeof n.className === 'string' && n.className.includes('label-extra'));
    assert.equal(textOf(extraNode), '<b>Bold</b>');
    assert.equal(findAll(extraNode, (n) => n.tagName === 'B').length, 0);

    const printBtn = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Print');
    await React.act(async () => { propsOf(printBtn).onClick(); });
    assert.equal(printCalls, 1);

    const formatSel = find(host, (n) => n.tagName === 'SELECT' && propsOf(n)?.['data-field'] === 'format');
    const typeSel = find(host, (n) => n.tagName === 'SELECT' && propsOf(n)?.['data-field'] === 'type');
    await React.act(async () => { propsOf(formatSel).onChange({ target: { value: 'zpl' } }); propsOf(typeSel).onChange({ target: { value: 'qr' } }); });
    assert.ok(find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Download ZPL'));
    assert.ok(textOf(host).includes('^XA') && textOf(host).includes('^BQN'));
    assert.equal(storeMem.get('mizan-labels-type'), 'qr');
    assert.equal(storeMem.get('mizan-labels-format:product'), 'zpl');

    await React.act(async () => { propsOf(formatSel).onChange({ target: { value: '4x7' } }); });
    assert.equal(findAll(host, (n) => typeof n.className === 'string' && n.className.includes('label-extra')).length, 0);

    globalThis.location.hash = `#/labels/stock.location?ids=${e.shelfId}`;
    await React.act(async () => { globalThis.dispatchEvent(new Event('hashchange')); });
    assert.ok(find(host, (n) => typeof n.className === 'string' && n.className.includes('label-4x7')));
    assert.ok(textOf(host).includes('WH/Stock/Bin A'));

    for (const bad of ['#/labels/sale.order?ids=1', '#/labels/product?ids=999999', '#/labels/product?ids=abc', '#/labels/product']) {
      globalThis.location.hash = bad;
      await React.act(async () => { globalThis.dispatchEvent(new Event('hashchange')); });
      assert.ok(textOf(host).includes('Record not found.'), bad);
    }

    const css = readFileSync(new URL('./views.css', import.meta.url), 'utf8');
    assert.doesNotMatch(css, /(?:^|\s)@page\s*\{/);
  } finally {
    await React.act(async () => { root.unmount(); });
  }
});

test('isCountInUnits keeps counting in units and dozens when Unit category is renamed, while kg stays 1 label', () => {
  const e = makeEnv();
  const unitUom = search(e.db, 'uom.uom').find((u) => u.name === 'Units');
  const dozensUom = search(e.db, 'uom.uom').find((u) => u.name === 'Dozens');
  let db = write(e.db, 'uom.category', unitUom.category_id, { name: 'Count' });
  const pDoz = create(db, 'product', { name: 'Eggs', default_code: 'EGG-1', barcode: '6666666666666', type: 'goods', uom_id: dozensUom.id });
  const pickRec = create(pDoz.db, 'stock.picking', {
    picking_type: 'incoming',
    state: 'ready',
    location_dest_id: e.wh.lot_stock_id,
    move_ids: [
      { product_id: e.unitId, qty: 3, quantity: 3 },
      { product_id: pDoz.id, qty: 2, quantity: 2 },
      { product_id: e.kgId, qty: 5, quantity: 5 },
    ],
  });
  const res = pickingLabels(pickRec.db, [pickRec.id], { kind: 'products', quantity: 'picking' });
  assert.deepEqual(res.map((l) => [l.name, l.copies]), [
    ['Oak Chair', 3],
    ['Eggs', 2],
    ['Bulk Flour', 1],
  ]);
});

test('labelsToZpl validates Code 128 module width and characters, QR magnification and size, and Arabic Unicode font helper', () => {
  const mkLabel = (overrides) => ({ name: 'Item', barcode: '123456', text: '123456', reference: '', packaging: '', price: '', extra: '', copies: 1, ...overrides });

  // 13-digit EAN = 198 modules with quiet zones: fits width 2 on normal (433), width 1 on small (230), width 1 on jewelry (199)
  assert.ok(labelsToZpl([mkLabel({ barcode: '1111111111111', text: '1111111111111' })], 'normal', 'barcode').includes('^BY2,2,'));
  assert.ok(labelsToZpl([mkLabel({ barcode: '1111111111111', text: '1111111111111' })], 'small', 'barcode').includes('^BY1,2,'));
  assert.ok(labelsToZpl([mkLabel({ barcode: '1111111111111', text: '1111111111111' })], 'jewelry', 'barcode').includes('^BY1,2,'));

  // Too long for jewelry half-width (20 chars = 275 modules > 199)
  assert.throws(
    () => labelsToZpl([mkLabel({ barcode: 'A'.repeat(20) })], 'jewelry', 'barcode'),
    /The barcode AAAAAAAAAAAAAAAAAAAA is too long for this label size\. Choose a larger label or QR code\./,
  );

  // Over 40 chars shortened with ellipsis in error text
  const longCode = 'B'.repeat(45);
  assert.throws(
    () => labelsToZpl([mkLabel({ barcode: longCode })], 'normal', 'barcode'),
    new RegExp(`The barcode ${'B'.repeat(39)}… is too long for this label size\\. Choose a larger label or QR code\\.`),
  );

  // Non-Code128 characters (Arabic)
  assert.throws(
    () => labelsToZpl([mkLabel({ barcode: 'كرسي' })], 'normal', 'barcode'),
    /The barcode كرسي has characters a barcode cannot hold\. Choose QR code\./,
  );
  assert.throws(
    () => labelsToZpl([mkLabel({ barcode: 'ك'.repeat(45) })], 'normal', 'barcode'),
    new RegExp(`The barcode ${'ك'.repeat(39)}… has characters a barcode cannot hold\\. Choose QR code\\.`),
  );

  // QR reduces magnification on jewelry to fit height (49 modules * 2 = 98 > 88, 49 * 1 <= 88)
  const medQr = labelsToZpl([mkLabel({ barcode: 'X'.repeat(150) })], 'jewelry', 'qr');
  assert.ok(medQr.includes('^BQN,2,1'));

  // QR too large for jewelry (93 modules > 88) and over capacity on normal
  assert.throws(
    () => labelsToZpl([mkLabel({ barcode: 'X'.repeat(600) })], 'jewelry', 'qr'),
    new RegExp(`The QR code of ${'X'.repeat(39)}… is too large for this label size\\.`),
  );
  assert.throws(
    () => labelsToZpl([mkLabel({ barcode: 'X'.repeat(2400) })], 'normal', 'qr'),
    new RegExp(`The QR code of ${'X'.repeat(39)}… is too large for this label size\\.`),
  );

  // zplNeedsUnicodeFont helper reuses fontFor regex on printed ZPL fields
  assert.equal(zplNeedsUnicodeFont([mkLabel({ name: 'Oak Chair', reference: 'CHR-1', price: '$10' })]), false);
  assert.equal(zplNeedsUnicodeFont([mkLabel({ name: 'كرسي خشب' })]), true);
  assert.equal(zplNeedsUnicodeFont([mkLabel({ extra: 'كرسي' })]), false);
  assert.equal(zplNeedsUnicodeFont([mkLabel({ barcode: 'كرسي', text: 'كرسي' })], 'normal', 'qr'), false);
});

test('Labels view shows errors for invalid sheet barcodes/QR, shows Swiss 721 note when needed, and disables action button on error or empty pages', async () => {
  const e = makeEnv();
  const pArCode = create(e.db, 'product', { name: 'Arabic Barcode', barcode: 'باركود', type: 'goods' });
  const pHugeQr = create(pArCode.db, 'product', { name: 'Huge QR', barcode: 'Q'.repeat(2400), type: 'goods' });
  const pArName = create(pHugeQr.db, 'product', { name: 'طاولة', barcode: '123456', type: 'goods' });
  const emptyPick = create(pArName.db, 'stock.picking', { picking_type: 'incoming', state: 'draft', location_dest_id: e.wh.lot_stock_id, move_ids: [] });

  setupDom();
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  const storeMem = new Map();
  globalThis.localStorage = { getItem: (k) => storeMem.get(k) ?? null, setItem: (k, v) => storeMem.set(k, String(v)) };
  let printCalls = 0;
  globalThis.print = () => { printCalls += 1; };

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { Labels, buildLabelsData } = await import('./views/Labels.jsx');

  await initStore();
  await commit(emptyPick.db);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);

  try {
    // Sheet barcode with Arabic shows clear error and disables Print
    await React.act(async () => {
      root.render(React.createElement(Labels, { model: 'product', params: new URLSearchParams(`ids=${pArCode.id}`) }));
    });
    assert.ok(textOf(host).includes('The barcode باركود has characters a barcode cannot hold. Choose QR code.'));
    const printBtnErr = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Print');
    assert.equal(propsOf(printBtnErr)?.disabled, true);
    await React.act(async () => { propsOf(printBtnErr).onClick(); });
    assert.equal(printCalls, 0);

    // Oversized QR in sheet mode shows error instead of crashing
    const typeSel = find(host, (n) => n.tagName === 'SELECT' && propsOf(n)?.['data-field'] === 'type');
    await React.act(async () => {
      root.render(React.createElement(Labels, { model: 'product', params: new URLSearchParams(`ids=${pHugeQr.id}`) }));
    });
    await React.act(async () => { propsOf(typeSel).onChange({ target: { value: 'qr' } }); });
    assert.ok(textOf(host).includes(`The QR code of ${'Q'.repeat(39)}… is too large for this label size.`));

    // Per-build QR cache builds matrix once for many copies
    const cached = buildLabelsData(emptyPick.db, 'product', [pArName.id], {
      kind: 'products', format: '2x7', type: 'qr', zplSize: 'normal', quantity: 'picking', perUnit: false, copies: '20', packagingId: '', pricelistId: '', withPrice: false, extra: '',
    });
    assert.equal(cached.error, null);
    assert.equal(cached.qrCache.size, 1);
    assert.equal(cached.pages.length, 2);

    // Empty picking disables Print button and guards handleAction (reset type back to barcode first)
    await React.act(async () => { propsOf(typeSel).onChange({ target: { value: 'barcode' } }); });
    await React.act(async () => {
      root.render(React.createElement(Labels, { model: 'stock.picking', params: new URLSearchParams(`ids=${emptyPick.id}`) }));
    });
    assert.ok(textOf(host).includes('No labels to print.'));
    const emptyPrintBtn = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Print');
    assert.equal(propsOf(emptyPrintBtn)?.disabled, true);
    await React.act(async () => { propsOf(emptyPrintBtn).onClick(); });
    assert.equal(printCalls, 0);

    // ZPL Swiss 721 notice appears only when non-Latin text is present in ZPL
    const formatSel = find(host, (n) => n.tagName === 'SELECT' && propsOf(n)?.['data-field'] === 'format');
    await React.act(async () => {
      root.render(React.createElement(Labels, { model: 'product', params: new URLSearchParams(`ids=${pArName.id}`) }));
    });
    await React.act(async () => { propsOf(formatSel).onChange({ target: { value: 'zpl' } }); });
    assert.ok(textOf(host).includes('Names that are not in Latin letters need a Zebra printer with the Swiss 721 Unicode font.'));

    await React.act(async () => {
      root.render(React.createElement(Labels, { model: 'product', params: new URLSearchParams(`ids=${e.unitId}`) }));
    });
    assert.ok(!textOf(host).includes('Swiss 721 Unicode'));
  } finally {
    await React.act(async () => { root.unmount(); });
  }
});

test('remapHash and App mizan:remapped handle labels ids query parameter while preserving print, preview, and form routes', async () => {
  const { remapHash, App } = await import('./App.jsx');

  assert.equal(
    remapHash('#/labels/product?ids=1001,1002', { product: { 1001: 55 } }),
    '#/labels/product?ids=55,1002',
  );
  assert.equal(
    remapHash('#/labels/product?format=zpl&ids=1001,1002&extra=ok', { product: { 1001: 55, 1002: 56 } }),
    '#/labels/product?format=zpl&ids=55,56&extra=ok',
  );
  assert.equal(
    remapHash('#/labels/product?ids=55,56', { product: { 1001: 55 } }),
    null,
  );
  assert.equal(
    remapHash('#/labels/stock.picking?ids=10', { product: { 10: 99 } }),
    null,
  );
  assert.equal(
    remapHash('#/print/account.move/1001,1002?report=proforma', { 'account.move': { 1001: 55 } }),
    '#/print/account.move/55,1002?report=proforma',
  );
  assert.equal(
    remapHash('#/preview/account.move/1001?report=proforma', { 'account.move': { 1001: 55 } }),
    '#/preview/account.move/55?report=proforma',
  );
  assert.equal(
    remapHash('#/inventory/products/1001', { product: { 1001: 55 } }),
    '#/inventory/products/55',
  );

  // Also verify live mizan:remapped event in App for #/labels/product?ids=...
  const e = makeEnv();
  setupDom();
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  globalThis.scrollTo = () => {};
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  await commit(e.db);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    globalThis.location.hash = `#/labels/product?ids=1001,${e.unitId}`;
    await React.act(async () => { root.render(React.createElement(App)); });
    await React.act(async () => {
      globalThis.window.dispatchEvent(new globalThis.CustomEvent('mizan:remapped', {
        detail: { product: { 1001: e.lotProdId } },
      }));
    });
    assert.equal(globalThis.location.hash, `#/labels/product?ids=${e.lotProdId},${e.unitId}`);
  } finally {
    await React.act(async () => { root.unmount(); });
  }
});

test('Arabic translations work for static Swiss 721 notice and parameterized label error messages', () => {
  const notice = translate('Names that are not in Latin letters need a Zebra printer with the Swiss 721 Unicode font.', 'ar');
  assert.match(notice, /[\u0600-\u06FF]/);
  assert.ok(notice.includes('Swiss 721 Unicode'));

  const tooLong = translate('The barcode ABC-123 is too long for this label size. Choose a larger label or QR code.', 'ar');
  assert.match(tooLong, /[\u0600-\u06FF]/);
  assert.ok(tooLong.includes('ABC-123'));

  const badChars = translate('The barcode كرسي has characters a barcode cannot hold. Choose QR code.', 'ar');
  assert.match(badChars, /[\u0600-\u06FF]/);
  assert.ok(badChars.includes('كرسي'));

  const qrLarge = translate(`The QR code of ${'Q'.repeat(39)}… is too large for this label size.`, 'ar');
  assert.match(qrLarge, /[\u0600-\u06FF]/);
  assert.ok(qrLarge.includes(`${'Q'.repeat(39)}…`));
});
