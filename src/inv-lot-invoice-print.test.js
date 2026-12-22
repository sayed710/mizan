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
