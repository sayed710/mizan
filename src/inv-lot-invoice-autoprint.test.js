// Odoo 20 parity: lots on customer invoices (stock_account group_lot_on_invoice, sale_stock _get_invoiced_lot_values),
// auto-print on operation types (stock.picking.type auto_print_*), the Zero Demand Warning and Put in Pack's
// "Choose destination location" (stock.package.destination).
import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, updateSettings } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyDiff, diffDb } from './sync.js';
import { invoiceLotTable, invoicedLotValues } from './models/invoice-lots.js';
import { applyInventoryFeatureSettings, inventoryFeature } from './models/inventory-features.js';
import {
  LOT_LABEL_FORMATS, PRODUCT_LABEL_FORMATS, autoPrintLabelsChain, autoPrintReports, autoPrintTarget, labelsLink, lotLabelOptions, packageContents,
  pickingPackageContents, productLabelOptions, safeLabelsNext, stockDocument, stockDocuments,
} from './models/stock-print.js';
import { zeroDemandWizard } from './models/picking-actions.js';
import { packDestinations, putInPack } from './models/put-in-pack.js';
import { creditNote } from './models/accounting.js';
import { invoicePdfFingerprint } from '../server/invoicePdf.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, values, opts) => button(model, label).run(db, read(db, model, id), values, opts);
const pick = (db, id) => read(db, 'stock.picking', id);
const sync = (base, changed) => applyDiff(base, diffDb(base, changed), { isAdmin: true });

/** A warehouse with LOT-A (3) and LOT-B (5) of a lot-tracked product and 10 of a plain one in stock. */
function env() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const lotted = create(db, 'product', { name: 'Lotted', default_code: 'LT', type: 'goods', is_storable: true, tracking: 'lot', cost: 5, list_price: 10 });
  const plain = create(lotted.db, 'product', { name: 'Plain', type: 'goods', is_storable: true, cost: 2, list_price: 4 });
  db = plain.db;
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: wh.lot_stock_id, move_ids: [
    { product_id: lotted.id, qty: 3, lot_name: 'LOT-A' }, { product_id: lotted.id, qty: 5, lot_name: 'LOT-B' }, { product_id: plain.id, qty: 10 }] });
  db = run(r.db, 'stock.picking', r.id, 'Validate').db;
  return { db, wh, lotted: lotted.id, plain: plain.id };
}

/** A confirmed sale of `qty` lotted units, its delivery validated with the lots it reserved (LOT-A first). */
function soldAndDelivered(e, qty = 5) {
  const so = create(e.db, 'sale.order', { partner_id: 3, order_line: [{ product_id: e.lotted, qty, price_unit: 10, tax: 0 }] });
  let db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  const delivery = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  db = run(db, 'stock.picking', delivery.id, 'Validate').db;
  return { db, so: so.id, delivery: delivery.id };
}

const invoiceOf = (db, so, type = 'out_invoice') => search(db, 'account.move').filter((m) => m.sale_id === so && m.move_type === type).at(-1);
const lots = (db, move) => invoicedLotValues(db, read(db, 'account.move', move.id)).map((r) => [r.lot_name, r.quantity]);

test('the Inventory setting to print lots on invoices is off by default and saved like the other features', () => {
  const db = seed();
  assert.equal(inventoryFeature(db, 'group_lot_on_invoice'), false);
  const on = applyInventoryFeatureSettings(db, { group_lot_on_invoice: true });
  assert.equal(inventoryFeature(on, 'group_lot_on_invoice'), true);
  assert.equal(sync(db, on).settings.group_lot_on_invoice, true, 'an administrator saves it through synchronization');
  // As in Odoo, turning lots off leaves the invoice setting as it was (only the delivery slip one is reset).
  assert.equal(inventoryFeature(applyInventoryFeatureSettings(on, { group_stock_production_lot: false }), 'group_lot_on_invoice'), true);
});

test('a posted invoice lists the lots delivered for what it bills; a draft one lists none', () => {
  const e = env();
  let { db, so } = soldAndDelivered(e);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const draft = invoiceOf(db, so);
  assert.deepEqual(invoicedLotValues(db, draft), [], 'a draft invoice has no lot table');
  db = run(db, 'account.move', draft.id, 'Confirm').db;
  const rows = invoicedLotValues(db, read(db, 'account.move', draft.id));
  assert.deepEqual(rows.map((r) => [r.product_name, r.lot_name, r.quantity, r.uom_name]), [['[LT] Lotted', 'LOT-A', 3, 'Units'], ['[LT] Lotted', 'LOT-B', 2, 'Units']]);
  assert.ok(rows.every((r) => r.lot_id && read(db, 'stock.lot', r.lot_id).name === r.lot_name), 'each row names its lot record');
  assert.deepEqual(invoiceLotTable(db, read(db, 'account.move', draft.id)), [], 'the printed table needs the setting');
  const on = updateSettings(db, { group_lot_on_invoice: true });
  assert.equal(invoiceLotTable(on, read(on, 'account.move', draft.id)).length, 2);
  assert.match(invoicePdfFingerprint(on, draft.id), /LOT-B/, 'a stored PDF goes stale when its lot table changes');
});

test('lots are spread over the invoices of an order in date order', () => {
  const e = env();
  let { db, so } = soldAndDelivered(e);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const first = invoiceOf(db, so);
  db = write(db, 'account.move', first.id, { invoice_line_ids: first.invoice_line_ids.map((l) => ({ ...l, qty: 4 })) });
  db = run(db, 'account.move', first.id, 'Confirm').db;
  assert.deepEqual(lots(db, first), [['LOT-A', 3], ['LOT-B', 1]]);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const second = invoiceOf(db, so);
  assert.notEqual(second.id, first.id);
  assert.equal(second.invoice_line_ids.reduce((s, l) => s + Number(l.qty), 0), 1);
  db = run(db, 'account.move', second.id, 'Confirm').db;
  assert.deepEqual(lots(db, second), [['LOT-B', 1]], 'the second invoice gets what the first did not bill');
});

/** Return `qty` of LOT-B from a validated sale delivery. */
function returnLotB(db, delivery, qty) {
  db = button('stock.picking', 'Return').run(db, pick(db, delivery)).db;
  const back = search(db, 'stock.picking').filter((p) => p.return_of === delivery).at(-1);
  db = write(db, 'stock.picking', back.id, { move_ids: pick(db, back.id).move_ids.map((l) => ({ ...l, qty: l.lot_name === 'LOT-B' ? qty : 0, quantity: l.lot_name === 'LOT-B' ? qty : 0 })) });
  if (pick(db, back.id).state === 'draft') db = run(db, 'stock.picking', back.id, 'Mark as Todo').db;
  db = run(db, 'stock.picking', back.id, 'Validate', undefined, { backorder: false }).db;
  assert.equal(pick(db, back.id).state, 'done');
  return db;
}

test('a return takes its units back off the lot it returns', () => {
  const e = env();
  let { db, so, delivery } = soldAndDelivered(e);
  db = returnLotB(db, delivery, 2);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const inv = invoiceOf(db, so);
  db = run(db, 'account.move', inv.id, 'Confirm').db;
  assert.deepEqual(lots(db, inv), [['LOT-A', 3]]);
});

const creditOf = (db, inv, qty) => {
  db = creditNote(db, read(db, 'account.move', inv.id)).db;
  const note = search(db, 'account.move').filter((m) => m.reversed_entry_id === inv.id).at(-1);
  if (qty != null) db = write(db, 'account.move', note.id, { invoice_line_ids: read(db, 'account.move', note.id).invoice_line_ids.map((l) => ({ ...l, qty })) });
  if (read(db, 'account.move', note.id).state === 'draft') db = run(db, 'account.move', note.id, 'Confirm').db;
  return { db, note: read(db, 'account.move', note.id) };
};

test('a credit note lists the lots that came back for it', () => {
  const e = env();
  let { db, so, delivery } = soldAndDelivered(e);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const inv = invoiceOf(db, so);
  db = run(db, 'account.move', inv.id, 'Confirm').db;
  // Nothing came back yet: the deliveries all make up the invoice that billed them, so the credit note lists no lot.
  const early = creditOf(db, inv);
  assert.deepEqual(lots(early.db, early.note), []);
  db = returnLotB(db, delivery, 2);
  const credited = creditOf(db, inv, 2);
  assert.equal(credited.note.move_type, 'out_refund');
  assert.deepEqual(lots(credited.db, credited.note), [['LOT-B', 2]], 'the returned lot, counted positive on the credit note');
});

test('a credit note with nothing returned lists no lot, and a partial return lists only the lot that came back', () => {
  const e = env();
  // Delivered in two goes: LOT-A (3) first, then LOT-B (2) on the backorder.
  const so = create(e.db, 'sale.order', { partner_id: 3, order_line: [{ product_id: e.lotted, qty: 5, price_unit: 10, tax: 0 }] });
  let db = run(so.db, 'sale.order', so.id, 'Confirm').db;
  const first = search(db, 'stock.picking').find((p) => p.sale_id === so.id);
  db = write(db, 'stock.picking', first.id, { move_ids: pick(db, first.id).move_ids.map((l) => ({ ...l, quantity: l.lot_name === 'LOT-A' ? 3 : 0 })) });
  db = run(db, 'stock.picking', first.id, 'Validate', undefined, { backorder: true }).db;
  const later = search(db, 'stock.picking').find((p) => p.sale_id === so.id && p.id !== first.id);
  db = run(db, 'stock.picking', later.id, 'Validate').db;
  db = run(db, 'sale.order', so.id, 'Create Invoice').db;
  const inv = invoiceOf(db, so.id);
  db = run(db, 'account.move', inv.id, 'Confirm').db;
  assert.deepEqual(lots(db, inv), [['LOT-A', 3], ['LOT-B', 2]]);
  // The deliveries count against a credit note (Odoo's is_stock_return for out_refund) and only make up what the
  // invoice billed, so with nothing back no lot prints.
  const none = creditOf(db, inv, 2);
  assert.deepEqual(lots(none.db, none.note), []);
  db = returnLotB(db, later.id, 1);
  const partial = creditOf(db, inv, 1);
  assert.deepEqual(lots(partial.db, partial.note), [['LOT-B', 1]], 'the later lot that came back, not the first one delivered');
});

test('like Odoo, a cancelled invoice still prints its lots, as if no earlier invoice billed any', () => {
  const e = env();
  let { db, so } = soldAndDelivered(e);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const inv = invoiceOf(db, so);
  db = run(db, 'account.move', inv.id, 'Confirm').db;
  // Odoo sale_stock _get_invoiced_lot_values returns early only for a draft (self.state == 'draft').
  assert.deepEqual(invoicedLotValues(db, { ...read(db, 'account.move', inv.id), state: 'cancel' }).map((r) => [r.lot_name, r.quantity]), [['LOT-A', 3], ['LOT-B', 2]]);
});

test('an earlier invoice linked to the order line only by its id still counts', () => {
  const e = env();
  let { db, so } = soldAndDelivered(e);
  // An imported order whose line has an id, billed first by an older invoice that names neither the order nor a line key.
  db = write(db, 'sale.order', so, { order_line: read(db, 'sale.order', so).order_line.map((l) => ({ ...l, id: 9001 })) });
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const old = invoiceOf(db, so);
  db = write(db, 'account.move', old.id, { invoice_line_ids: old.invoice_line_ids.map((l) => ({ ...l, qty: 4 })) });
  db = run(db, 'account.move', old.id, 'Confirm').db;
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const next = invoiceOf(db, so);
  assert.notEqual(next.id, old.id);
  // Posted documents cannot be edited, so the older link is set in the stored record directly, as an import left it.
  const legacy = (base, saleId) => ({ ...base, records: { ...base.records, 'account.move': base.records['account.move'].map((m) => (m.id !== old.id ? m
    : { ...m, sale_id: saleId, invoice_line_ids: m.invoice_line_ids.map(({ sale_line_key: _key, ...l }) => (l.product_id ? { ...l, sale_line_id: 9001 } : l)) })) } });
  db = legacy(db, null);
  db = run(db, 'account.move', next.id, 'Confirm').db;
  assert.deepEqual(lots(db, next), [['LOT-B', 1]], 'the older invoice billed LOT-A and one of LOT-B');
  // A line id from another order's document is that order's line, not this one's.
  const other = legacy(db, so + 1000);
  assert.deepEqual(lots(other, next), [['LOT-A', 1]]);
});

test('only goods lines of customer invoices with a date count', () => {
  const e = env();
  let { db, so } = soldAndDelivered(e);
  db = run(db, 'sale.order', so, 'Create Invoice').db;
  const inv = invoiceOf(db, so);
  db = run(db, 'account.move', inv.id, 'Confirm').db;
  const posted = read(db, 'account.move', inv.id);
  assert.deepEqual(invoicedLotValues(db, { ...posted, invoice_date: null }), []);
  assert.deepEqual(invoicedLotValues(db, { ...posted, move_type: 'in_invoice' }), []);
  assert.deepEqual(invoicedLotValues(db, { ...posted, sale_id: null }), [], 'lines not made from an order have no deliveries');
});

// ---- Auto-print on operation types ----

const deliveryType = (db, e) => read(db, 'stock.picking.type', e.wh.out_type_id);
const withType = (db, e, vals) => write(db, 'stock.picking.type', e.wh.out_type_id, vals);
const plainDelivery = (e, db, vals = {}) => {
  const d = create(db, 'stock.picking', { picking_type: 'outgoing', picking_type_id: e.wh.out_type_id, state: 'draft', location_id: e.wh.lot_stock_id,
    move_ids: [{ product_id: e.plain, qty: 2 }], ...vals });
  return { db: run(d.db, 'stock.picking', d.id, 'Mark as Todo').db, id: d.id };
};

test('operation types carry Odoo\'s auto-print flags and formats, off by default', () => {
  const def = models['stock.picking.type'];
  const defaults = def.defaults();
  for (const key of ['auto_print_delivery_slip', 'auto_print_return_slip', 'auto_print_product_labels', 'auto_print_lot_labels', 'auto_print_packages', 'auto_print_package_label']) assert.equal(defaults[key], false, key);
  assert.equal(defaults.product_label_format, 'barcode_2x7_price');
  assert.equal(defaults.lot_label_format, '4x12_lots');
  assert.equal(defaults.package_label_to_print, 'pdf');
  assert.equal(PRODUCT_LABEL_FORMATS.length, 2 * (4 + 4) * 3);
  assert.deepEqual(LOT_LABEL_FORMATS.map(([v]) => v), ['4x12_lots', '4x12_units', 'zpl_lots', 'zpl_units']);
  const hardware = def.form.tabs.find((tab) => tab.label === 'Hardware');
  assert.equal(hardware.when({ code: 'outgoing' }), true);
  assert.equal(hardware.when({ code: 'dropship' }), false, 'Odoo hides the Hardware tab of dropship types');
  const db = seed();
  assert.equal(def.fields.product_label_format.hideWhen({ code: 'outgoing', auto_print_product_labels: false }, db), true);
  assert.equal(def.fields.product_label_format.hideWhen({ code: 'outgoing', auto_print_product_labels: true }, db), false);
});

test('an unknown label format is refused', () => {
  const e = env();
  assert.throws(() => sync(e.db, withType(e.db, e, { product_label_format: 'barcode_3x9' })), /valid label format/);
  assert.throws(() => sync(e.db, withType(e.db, e, { package_label_to_print: 'png' })), /valid label format/);
  assert.equal(deliveryType(sync(e.db, withType(e.db, e, { lot_label_format: 'zpl_units' })), e).lot_label_format, 'zpl_units');
});

test('label formats read as the label page options Odoo derives from them', () => {
  assert.deepEqual(productLabelOptions('barcode_2x7_price'), { type: 'barcode', format: '2x7', zplSize: 'normal', withPrice: true, packaging: false });
  assert.deepEqual(productLabelOptions('qr_zpl_small_price_packaging'), { type: 'qr', format: 'zpl', zplSize: 'small', withPrice: true, packaging: true });
  assert.deepEqual(productLabelOptions('qr_dymo'), { type: 'qr', format: 'dymo', zplSize: 'normal', withPrice: false, packaging: false });
  assert.deepEqual(productLabelOptions(undefined), productLabelOptions('barcode_2x7_price'));
  assert.deepEqual(lotLabelOptions('zpl_units'), { format: 'zpl', perUnit: true });
  assert.deepEqual(lotLabelOptions(null), { format: '4x12', perUnit: false });
  assert.equal(labelsLink('stock.picking', [4], { kind: 'lots', unit: true, zpl: null }), '#/labels/stock.picking?ids=4&kind=lots&unit=1');
});

test('validating opens the print page of the documents the operation type auto-prints', () => {
  const e = env();
  let db = withType(e.db, e, { auto_print_delivery_slip: true, auto_print_return_slip: true });
  const d = plainDelivery(e, db);
  const res = run(d.db, 'stock.picking', d.id, 'Validate');
  assert.equal(pick(res.db, d.id).state, 'done');
  assert.equal(res.go, `#/print/stock.picking/${d.id}?report=slip,return`);
  assert.deepEqual(stockDocuments('stock.picking', 'slip,return,product_labels'), ['slip', 'return']);
  assert.deepEqual(stockDocuments('stock.picking', 'bogus'), ['slip']);
  assert.equal(stockDocument('stock.picking', 'packages'), 'packages');
  db = withType(res.db, e, { auto_print_delivery_slip: false, auto_print_return_slip: false });
  const quiet = plainDelivery(e, db);
  assert.equal(run(quiet.db, 'stock.picking', quiet.id, 'Validate').go, undefined, 'nothing to print: the form stays');
});

test('labels alone open the label page with the operation type\'s format', () => {
  const e = env();
  let db = withType(e.db, e, { auto_print_product_labels: true, product_label_format: 'qr_4x12' });
  const d = plainDelivery(e, db);
  const res = run(d.db, 'stock.picking', d.id, 'Validate');
  assert.equal(res.go, `#/labels/stock.picking?ids=${d.id}&kind=products&format=4x12&type=qr&price=0&autoprint=1`, 'the label page prints as it opens');
  db = withType(res.db, e, { auto_print_product_labels: true, product_label_format: 'barcode_zpl_jewelry_price', auto_print_delivery_slip: true });
  const both = plainDelivery(e, db);
  assert.equal(run(both.db, 'stock.picking', both.id, 'Validate').go, `#/print/stock.picking/${both.id}?report=slip,product_labels`, 'with a document, labels are offered from the print page');
});

test('lot labels print only when the transfer moved lots and lots are on; packages only when it used some', () => {
  const e = env();
  let db = withType(e.db, e, { auto_print_lot_labels: true, lot_label_format: 'zpl_units', auto_print_packages: true });
  const d = plainDelivery(e, db);
  assert.deepEqual(autoPrintReports(d.db, pick(d.db, d.id)), [], 'no lot and no package on a plain delivery');
  const lotted = plainDelivery(e, d.db, { move_ids: [{ product_id: e.lotted, qty: 1 }] });
  const res = run(lotted.db, 'stock.picking', lotted.id, 'Validate');
  assert.equal(res.go, `#/labels/stock.picking?ids=${lotted.id}&kind=lots&format=zpl&unit=1&autoprint=1`);
  const off = updateSettings(res.db, { group_stock_production_lot: false });
  assert.deepEqual(autoPrintReports(off, pick(off, lotted.id), deliveryType(off, e)), []);
  const packed = plainDelivery(e, res.db);
  db = putInPack(packed.db, pick(packed.db, packed.id));
  assert.deepEqual(autoPrintReports(db, pick(db, packed.id)), ['packages']);
  assert.equal(autoPrintTarget(db, pick(db, packed.id)), `#/print/stock.picking/${packed.id}?report=packages`);
});

test('the package report of a done delivery lists what the transfer put in the package', () => {
  const e = env();
  let db = updateSettings(withType(e.db, e, { auto_print_packages: true }), { group_stock_tracking_lot: true });
  const d = plainDelivery(e, db, { move_ids: [{ product_id: e.plain, qty: 2 }, { product_id: e.lotted, qty: 2 }] });
  db = putInPack(d.db, pick(d.db, d.id));
  const [pkg] = search(db, 'stock.quant.package').filter((p) => pick(db, d.id).move_ids.some((l) => l.result_package_id === p.id));
  const rows = (base) => pickingPackageContents(base, pick(base, d.id), read(base, 'stock.quant.package', pkg.id)).map((r) => [r.product, r.qty, r.lot]);
  assert.deepEqual(rows(db), [['Plain', 2, ''], ['Lotted', 2, 'LOT-A']], 'before validation: what the lines will put in it');
  const res = run(db, 'stock.picking', d.id, 'Validate');
  assert.equal(res.go, `#/print/stock.picking/${d.id}?report=packages`);
  // The delivered goods have left the stock, so the package has no quant left: the transfer's lines say what it held.
  assert.deepEqual(packageContents(res.db, read(res.db, 'stock.quant.package', pkg.id)), []);
  assert.deepEqual(rows(res.db), [['Plain', 2, ''], ['Lotted', 2, 'LOT-A']]);
  // A package that still holds stock (a receipt) reads its quants, as Odoo's report does.
  const r = create(res.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.wh.lot_stock_id, move_ids: [{ product_id: e.plain, qty: 4 }] });
  db = putInPack(r.db, pick(r.db, r.id));
  db = run(db, 'stock.picking', r.id, 'Validate').db;
  const received = read(db, 'stock.quant.package', pick(db, r.id).move_ids[0].result_package_id);
  assert.deepEqual(pickingPackageContents(db, pick(db, r.id), received), packageContents(db, received));
  assert.deepEqual(packageContents(db, received).map((x) => [x.product, x.qty]), [['Plain', 4]]);
});

test('labels alone print one page after the other, each as it opens', () => {
  const e = env();
  const db = withType(e.db, e, { auto_print_product_labels: true, product_label_format: 'qr_dymo', auto_print_lot_labels: true });
  const d = plainDelivery(e, db, { move_ids: [{ product_id: e.lotted, qty: 1 }] });
  const res = run(d.db, 'stock.picking', d.id, 'Validate');
  const lotsPage = `#/labels/stock.picking?ids=${d.id}&kind=lots&format=4x12&unit=0&autoprint=1`;
  assert.equal(res.go, `#/labels/stock.picking?ids=${d.id}&kind=products&format=dymo&type=qr&price=0&autoprint=1&next=${encodeURIComponent(lotsPage)}`);
  assert.equal(new URLSearchParams(res.go.split('?')[1]).get('next'), lotsPage);
  assert.equal(autoPrintLabelsChain(res.db, [pick(res.db, d.id)], ['slip']), null, 'no label, no chain');
  assert.equal(safeLabelsNext(lotsPage), lotsPage);
  for (const bad of ['https://example.com/#/labels/x?ids=1', 'javascript:alert(1)', '#/print/stock.picking/1', null, 7]) assert.equal(safeLabelsNext(bad), null, String(bad));
});

test('Put in Pack opens the label of the new package when the operation type asks for it', () => {
  const e = env();
  let db = withType(e.db, e, { auto_print_package_label: true });
  const d = plainDelivery(e, db);
  const res = run(d.db, 'stock.picking', d.id, 'Put in Pack', {});
  const pkg = pick(res.db, d.id).move_ids[0].result_package_id;
  assert.ok(pkg);
  assert.equal(res.go, `#/labels/stock.quant.package?ids=${pkg}&format=dymo&autoprint=1`, 'a PDF package label is one label per page, printed as it opens');
  const zpl = withType(res.db, e, { package_label_to_print: 'zpl' });
  const other = plainDelivery(e, zpl, { move_ids: [{ product_id: e.plain, qty: 4 }] });
  const split = run(other.db, 'stock.picking', other.id, 'Put in Pack', { package_size: 2 });
  const ids = pick(split.db, other.id).move_ids.map((l) => l.result_package_id);
  assert.equal(new Set(ids).size, 2);
  assert.equal(split.go, `#/labels/stock.quant.package?ids=${encodeURIComponent(ids.join(','))}&format=zpl&autoprint=1`, 'every package of a split gets its label');
  // Placing packed goods into a container prints nothing (Odoo stock.package _post_put_in_pack_hook).
  const container = run(split.db, 'stock.picking', other.id, 'Put in Pack', {});
  assert.equal(container.go, undefined);
  const quiet = withType(container.db, e, { auto_print_package_label: false });
  const plain = plainDelivery(e, quiet);
  assert.equal(run(plain.db, 'stock.picking', plain.id, 'Put in Pack', {}).go, undefined);
});

// ---- Zero Demand Warning ----

test('Mark as Todo asks what to do with lines that have no demand', () => {
  const e = env();
  const d = create(e.db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: e.wh.lot_stock_id,
    move_ids: [{ product_id: e.plain, qty: 2 }, { product_id: e.lotted, qty: 0 }] });
  const spec = button('stock.picking', 'Mark as Todo').wizard(d.db, pick(d.db, d.id));
  assert.equal(spec.title, 'Zero Demand Warning');
  assert.deepEqual(spec.fields.find((f) => f.name === 'zero_demand_lines').options.map(([v]) => v), ['remove', 'keep']);
  assert.equal(spec.fields.find((f) => f.name === 'zero_demand_lines').default, 'remove');
  const removed = run(d.db, 'stock.picking', d.id, 'Mark as Todo', { zero_demand_lines: 'remove' }).db;
  assert.notEqual(pick(removed, d.id).state, 'draft');
  assert.deepEqual(pick(removed, d.id).move_ids.map((l) => l.product_id), [e.plain]);
  const kept = run(d.db, 'stock.picking', d.id, 'Mark as Todo', { zero_demand_lines: 'keep' }).db;
  assert.notEqual(pick(kept, d.id).state, 'draft');
  assert.deepEqual(pick(kept, d.id).move_ids.map((l) => l.product_id).sort(), [e.plain, e.lotted].sort());
  const noAnswer = run(d.db, 'stock.picking', d.id, 'Mark as Todo').db;
  assert.equal(pick(noAnswer, d.id).move_ids.length, 2, 'without the dialog (a script) the lines stay, as Keep lines');
});

test('no zero-demand question when every line has demand, for a return or once planned', () => {
  const e = env();
  const wizard = button('stock.picking', 'Mark as Todo').wizard;
  assert.equal(wizard, zeroDemandWizard);
  assert.equal(zeroDemandWizard(e.db, { state: 'draft', move_ids: [{ product_id: e.plain, qty: 1 }] }), null);
  assert.equal(zeroDemandWizard(e.db, { state: 'draft', return_of: 4, move_ids: [{ product_id: e.plain, qty: 0 }] }), null);
  assert.equal(zeroDemandWizard(e.db, { state: 'ready', move_ids: [{ product_id: e.plain, qty: 0 }] }), null);
  assert.ok(zeroDemandWizard(e.db, { state: 'draft', move_ids: [{ product_id: e.plain, qty: -1 }] }));
});

// ---- Put in Pack: choose destination location ----

test('Put in Pack asks where products going to different places should go, and sends them all there', () => {
  const e = env();
  let db = e.db;
  const a = create(db, 'stock.location', { name: 'Shelf A', parent_id: e.wh.lot_stock_id, usage: 'internal' }); db = a.db;
  const b = create(db, 'stock.location', { name: 'Shelf B', parent_id: e.wh.lot_stock_id, usage: 'internal' }); db = b.db;
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.wh.lot_stock_id, move_ids: [
    { product_id: e.plain, qty: 2, location_dest_id: a.id }, { product_id: e.plain, qty: 3, location_dest_id: b.id }] });
  db = r.db;
  const receipt = pick(db, r.id);
  assert.deepEqual(packDestinations(receipt), [a.id, b.id]);
  const spec = button('stock.picking', 'Put in Pack').wizard(db, receipt);
  const field = spec.fields.find((f) => f.name === 'location_dest_id');
  assert.equal(field.required, true);
  assert.equal(field.default, a.id, 'Odoo starts from the first line\'s destination');
  assert.deepEqual(search(db, 'stock.location').filter((loc) => field.domain(loc)).map((loc) => loc.id), [a.id, b.id]);
  assert.ok(spec.fields.find((f) => f.type === 'alerts'));
  const packed = run(db, 'stock.picking', r.id, 'Put in Pack', { location_dest_id: b.id }).db;
  const lines = pick(packed, r.id).move_ids;
  assert.deepEqual(lines.map((l) => l.location_dest_id), [b.id, b.id]);
  assert.equal(new Set(lines.map((l) => l.result_package_id)).size, 1);
  assert.throws(() => putInPack(db, receipt, { location_dest_id: e.wh.lot_stock_id }), /one of the destinations/);
  const same = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_dest_id: e.wh.lot_stock_id, move_ids: [
    { product_id: e.plain, qty: 2, location_dest_id: a.id }, { product_id: e.plain, qty: 3, location_dest_id: a.id }] });
  const plainSpec = button('stock.picking', 'Put in Pack').wizard(same.db, pick(same.db, same.id));
  assert.equal(plainSpec.fields.some((f) => f.name === 'location_dest_id'), false, 'one destination: no question');
});
