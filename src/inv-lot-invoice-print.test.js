// What the screens show of lots on invoices and auto-print: the invoice's SN/LN table, the Inventory setting, the
// multi-document print page with its label links, and the label page started from an operation type's format.
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { find, setupDom } from './test-support/dom.js';
import { create, read, search, updateSettings, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const run = (db, model, id, label, values, opts) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), values, opts);

/** A posted invoice of 5 lotted units delivered as LOT-A (3) and LOT-B (2). */
function invoiced() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const p = create(db, 'product', { name: 'Lotted', type: 'goods', is_storable: true, tracking: 'lot', cost: 5, list_price: 10 });
  const r = create(p.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: wh.lot_stock_id, move_ids: [
    { product_id: p.id, qty: 3, lot_name: 'LOT-A' }, { product_id: p.id, qty: 5, lot_name: 'LOT-B' }] });
  db = run(r.db, 'stock.picking', r.id, 'Validate').db;
  const so = create(db, 'sale.order', { partner_id: 3, order_line: [{ product_id: p.id, qty: 5, price_unit: 10, tax: 0 }] });
  db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  const delivery = search(db, 'stock.picking').find((x) => x.sale_id === so.id);
  db = run(db, 'stock.picking', delivery.id, 'Validate').db;
  db = run(db, 'sale.order', so.id, 'Create Invoice').db;
  const inv = search(db, 'account.move').find((m) => m.sale_id === so.id);
  db = run(db, 'account.move', inv.id, 'Confirm').db;
  return { db, inv: inv.id, delivery: delivery.id, wh };
}

async function render(db, element) {
  setupDom();
  globalThis.location = { href: 'http://localhost/', hash: '', replace(h) { this.hash = h; }, reload() {} };
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  await commit(db);
  return renderToStaticMarkup(React.createElement(element.type, element.props));
}

test('the printed invoice shows the SN/LN table only when the setting is on', async () => {
  const { db, inv } = invoiced();
  const { PrintDoc } = await import('./views/PrintDoc.jsx');
  const off = await render(db, { type: PrintDoc, props: { model: 'account.move', id: String(inv) } });
  assert.ok(!off.includes('paper-lots'));
  const on = await render(updateSettings(db, { group_lot_on_invoice: true }), { type: PrintDoc, props: { model: 'account.move', id: String(inv) } });
  assert.ok(on.includes('paper-lots'));
  assert.ok(on.includes('SN/LN'));
  assert.ok(on.includes('LOT-A') && on.includes('LOT-B'));
});

test('the invoice PDF carries the lot table', async () => {
  const { db, inv } = invoiced();
  const { generateInvoicePdf } = await import('../server/invoicePdf.js');
  const on = updateSettings(db, { group_lot_on_invoice: true });
  const withLots = await generateInvoicePdf(on, read(on, 'account.move', inv), { lang: 'en' });
  const without = await generateInvoicePdf(db, read(db, 'account.move', inv), { lang: 'en' });
  assert.ok(withLots.length > without.length, 'the table adds to the document');
});

test('the print page prints several documents and links the labels the operation type auto-prints', async () => {
  const { db, delivery, wh } = invoiced();
  const typed = write(db, 'stock.picking.type', wh.out_type_id, { product_label_format: 'qr_dymo' });
  const { StockPrint } = await import('./views/StockPrint.jsx');
  const html = await render(typed, { type: StockPrint, props: { model: 'stock.picking', id: String(delivery), report: 'slip,return,product_labels,lot_labels', preview: true } });
  assert.ok(html.includes('Return of'), 'the return slip prints after the delivery slip');
  assert.ok(html.indexOf('Delivery Note') < html.indexOf('Return of'));
  assert.ok(html.includes(`#/labels/stock.picking?ids=${delivery}&amp;kind=products&amp;format=dymo&amp;type=qr&amp;price=0`));
  assert.ok(html.includes(`#/labels/stock.picking?ids=${delivery}&amp;kind=lots&amp;format=4x12&amp;unit=0`));
  const labelsOnly = await render(typed, { type: StockPrint, props: { model: 'stock.picking', id: String(delivery), report: 'product_labels,lot_labels', preview: true } });
  assert.ok(!labelsOnly.includes('Delivery Note'), 'labels alone print no document');
  assert.ok(labelsOnly.includes('Print Product Labels') && labelsOnly.includes('Print Lot/SN Labels'));
  const plain = await render(typed, { type: StockPrint, props: { model: 'stock.picking', id: String(delivery), report: 'slip', preview: true } });
  assert.ok(plain.includes('Delivery Note') && !plain.includes('Print Product Labels'));
});

test('the package report of a done delivery prints what went into its packages', async () => {
  const { db, wh } = invoiced();
  let base = updateSettings(db, { group_stock_tracking_lot: true });
  const product = search(base, 'product').find((p) => p.name === 'Lotted');
  const d = create(base, 'stock.picking', { picking_type: 'outgoing', picking_type_id: wh.out_type_id, state: 'draft', location_id: wh.lot_stock_id, move_ids: [{ product_id: product.id, qty: 2 }] });
  base = run(d.db, 'stock.picking', d.id, 'Mark as Todo').db;
  const { putInPack } = await import('./models/put-in-pack.js');
  base = putInPack(base, read(base, 'stock.picking', d.id));
  base = run(base, 'stock.picking', d.id, 'Validate').db;
  const { StockPrint } = await import('./views/StockPrint.jsx');
  const html = await render(base, { type: StockPrint, props: { model: 'stock.picking', id: String(d.id), report: 'packages', preview: true } });
  assert.ok(html.includes('PACK'), 'the package prints');
  assert.ok(html.includes('Lotted') && html.includes('LOT-B'), 'with the product and lot it carried to the customer');
});

/** Mount a view with a fake clock-free print and hash, wait for its auto-print, and report what happened. */
async function mounted(db, element, wait = 450) {
  const { makeEl } = setupDom();
  globalThis.window = globalThis;
  globalThis.location = { href: 'http://localhost/', hash: '#/start', replace(h) { this.hash = h; }, reload() {} };
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  const prints = [];
  globalThis.print = () => prints.push(globalThis.location.hash);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  await commit(db);
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => { root.render(React.createElement(element.type, element.props)); });
    await React.act(async () => { await new Promise((r) => setTimeout(r, wait)); });
    return { prints, hash: globalThis.location.hash };
  } finally {
    await React.act(async () => root.unmount());
  }
}

test('an auto-print label page prints as it opens and goes on to the next; an ordinary visit waits', async () => {
  const { db, delivery } = invoiced();
  const { Labels } = await import('./views/Labels.jsx');
  const next = `#/labels/stock.picking?ids=${delivery}&kind=lots&format=4x12&unit=0&autoprint=1`;
  const params = (q) => new URLSearchParams(q);
  const auto = await mounted(db, { type: Labels, props: { model: 'stock.picking', params: params(`ids=${delivery}&kind=products&format=dymo&autoprint=1&next=${encodeURIComponent(next)}`) } });
  assert.deepEqual(auto.prints, ['#/start'], 'printed once, before moving on');
  assert.equal(auto.hash, next);
  const last = await mounted(db, { type: Labels, props: { model: 'stock.picking', params: params(next.split('?')[1]) } });
  assert.equal(last.prints.length, 1);
  assert.equal(last.hash, '#/start', 'the last page stays');
  const plain = await mounted(db, { type: Labels, props: { model: 'stock.picking', params: params(`ids=${delivery}&kind=products&format=dymo`) } });
  assert.equal(plain.prints.length, 0, 'an ordinary visit prints only from its Print button');
  const unsafe = await mounted(db, { type: Labels, props: { model: 'stock.picking', params: params(`ids=${delivery}&autoprint=1&next=${encodeURIComponent('https://example.com/')}`) } });
  assert.equal(unsafe.hash, '#/start', 'only another label page of the app is followed');
  const pkgDb = create(db, 'stock.quant.package', { name: 'PACK-T' });
  const pkg = await mounted(pkgDb.db, { type: Labels, props: { model: 'stock.quant.package', params: params(`ids=${pkgDb.id}&format=dymo&autoprint=1`) } });
  assert.equal(pkg.prints.length, 1, 'the package label of Put in Pack prints by itself');
});

test('after validation the print page prints its documents, then opens the labels to print', async () => {
  const { db, delivery, wh } = invoiced();
  const typed = write(db, 'stock.picking.type', wh.out_type_id, { product_label_format: 'qr_dymo' });
  const { StockPrint } = await import('./views/StockPrint.jsx');
  const res = await mounted(typed, { type: StockPrint, props: { model: 'stock.picking', id: String(delivery), report: 'slip,product_labels,lot_labels' } });
  assert.deepEqual(res.prints, ['#/start']);
  const lotsPage = `#/labels/stock.picking?ids=${delivery}&kind=lots&format=4x12&unit=0&autoprint=1`;
  assert.equal(res.hash, `#/labels/stock.picking?ids=${delivery}&kind=products&format=dymo&type=qr&price=0&autoprint=1&next=${encodeURIComponent(lotsPage)}`);
  const docsOnly = await mounted(typed, { type: StockPrint, props: { model: 'stock.picking', id: String(delivery), report: 'slip' } });
  assert.equal(docsOnly.hash, '#/start');
});

test('the label page starts from the format a link gives and ignores what it does not offer', async () => {
  const { linkedLabelOptions } = await import('./views/Labels.jsx');
  const params = (q) => new URLSearchParams(q);
  assert.deepEqual(linkedLabelOptions('stock.picking', params('ids=1&kind=lots&format=zpl&unit=1')), { kind: 'lots', format: 'zpl', zplSize: 'alternative', perUnit: true });
  assert.deepEqual(linkedLabelOptions('stock.picking', params('ids=1&kind=products&format=4x12&type=qr&zpl=small&price=0')),
    { kind: 'products', format: '4x12', zplSize: 'small', type: 'qr', withPrice: false });
  assert.deepEqual(linkedLabelOptions('stock.quant.package', params('ids=1&format=dymo')), { format: 'dymo' });
  assert.deepEqual(linkedLabelOptions('stock.picking', params('ids=1&format=9x9&type=code39&zpl=toString&price=yes')), {});
  assert.deepEqual(linkedLabelOptions('stock.lot', params('ids=1&format=dymo')), {}, 'lot labels have no Dymo format');
});

test('long product and lot names wrap inside their columns of the PDF lot table', async () => {
  const { createPdfBuilder, CONTENT_W, MARGIN_X, PAGE_W } = await import('../server/pdfKit.js');
  const { drawInvoiceLotTable, fitColumn } = await import('../server/invoicePdf.js');
  for (const isRtl of [false, true]) {
    const pdf = createPdfBuilder('test', isRtl, (s) => s);
    const drawn = [];
    const draw = pdf.drawText;
    pdf.drawText = (x, y, text, opts) => { drawn.push({ x, y, text, align: opts.align }); return draw(x, y, text, opts); };
    const longName = 'Industrial grade stainless steel hexagon socket head cap screw assortment kit with storage case';
    const longLot = 'LOT-2026-12-22-WAREHOUSE-A-SHELF-17-BATCH-000123456789';
    const y0 = pdf.y;
    drawInvoiceLotTable(pdf, [
      { product_name: longName, quantity: 3, uom_name: 'Units', lot_name: longLot },
      { product_name: 'Short', quantity: 1, uom_name: 'Units', lot_name: 'L1' },
    ], { isRtl });
    const half = CONTENT_W / 2;
    const left = isRtl ? PAGE_W - MARGIN_X - half : MARGIN_X;
    // The span each piece of text covers on the page, from its x and alignment.
    const span = (d) => { const w = pdf.measureText(d.text, 9); return d.align === 'right' ? [d.x - w, d.x] : [d.x, d.x + w]; };
    const body = drawn.filter((d) => d.y > y0 + 20);
    const product = body.filter((d) => longName.includes(d.text));
    const lot = body.filter((d) => longLot.includes(d.text) && d.text.length > 2);
    const qty = body.find((d) => d.text === '3 Units');
    assert.ok(product.length > 1 && lot.length > 1, 'both long names wrap');
    assert.equal(product.map((d) => d.text).join(' '), longName);
    assert.equal(lot.map((d) => d.text).join(''), longLot);
    const [qLo, qHi] = span(qty);
    for (const d of [...product, ...lot]) {
      const [lo, hi] = span(d);
      assert.ok(hi <= qLo || lo >= qHi, `${isRtl ? 'RTL' : 'LTR'}: "${d.text}" stays out of the quantity column`);
      assert.ok(lo >= left - 0.01 && hi <= left + half + 0.01, 'and inside the table');
    }
    const short = body.find((d) => d.text === 'Short');
    assert.ok(short.y > Math.max(...product.map((d) => d.y), ...lot.map((d) => d.y)), 'the next row starts below the tallest cell');
  }
  const pdf = createPdfBuilder('test', false, (s) => s);
  assert.deepEqual(fitColumn(pdf, '', 50, 9), ['']);
  assert.ok(fitColumn(pdf, 'A B ' + 'X'.repeat(60), 50, 9).every((line) => pdf.measureText(line, 9) <= 50), 'a long word after others is broken too');
});

test('Inventory settings offer lots on invoices next to lots on delivery slips, only with lots on', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const control = (id) => find(host, (n) => props(n)?.id === id);
  try {
    await React.act(async () => { await commit(seed()); root.render(React.createElement(Settings)); });
    assert.equal(props(control('group_lot_on_invoice')).checked, false);
    await React.act(async () => props(control('group_lot_on_invoice')).onChange({ target: { checked: true } }));
    assert.equal(getDb().settings.group_lot_on_invoice, true);
    await React.act(async () => props(control('group_stock_production_lot')).onChange({ target: { checked: false } }));
    assert.equal(control('group_lot_on_invoice'), null, 'hidden when lots are off, as in Odoo');
  } finally {
    await React.act(async () => root.unmount());
  }
});
