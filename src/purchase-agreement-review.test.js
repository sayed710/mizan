import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { setupDom, find } from './test-support/dom.js';
import { create, read, search, write, unlink } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { menusFor, models } from './models/index.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { orderOrderpoints } from './models/orderpoint.js';
import {
  agreementSupplierInfos, cancelRequisition, closeRequisition, confirmRequisition, newQuotationFromRequisition, remainingQty,
} from './models/purchaseplus.js';
import { companyRouteId } from './models/orderpoint-route.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const REQ = 'purchase.requisition';
const PO = 'purchase.order';
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));
const unitId = (db, name) => search(db, 'uom.uom').find((u) => u.name === name).id;
const product = (db, name) => create(db, 'product', { name, type: 'goods', cost: 9 });
const blanket = (db, vals = {}) => create(db, REQ, { type: 'blanket', vendor_id: 2, date_start: '2026-01-01', date_end: '2026-12-31', line_ids: [{ product_id: 1, product_qty: 10, price_unit: 25 }], ...vals });
const receive = (db, poId) => run(db, 'stock.picking', search(db, 'stock.picking').find((p) => p.purchase_id === poId && p.state === 'ready').id, 'Validate').db;

test('replenishment buys on the blanket order whose vendor price wins: linked RFQ in its currency, remaining quantity enforced', () => {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const eur = create(db, 'res.currency', { name: 'PKG6-RPL', rate_ids: [{ date: '2020-01-01', rate: 0.5 }] });
  db = eur.db;
  const p = product(db, 'Replenished part');
  db = p.db;
  const other = product(db, 'Plain part');
  db = other.db;
  // A generic vendor row for another vendor at a worse price, and an open replenishment RFQ for vendor 2 without an agreement.
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: p.id, price: 40 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: other.id, price: 7 }).db;
  const plainOp = create(db, 'stock.warehouse.orderpoint', { product_id: other.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 2, trigger: 'manual', route_id: companyRouteId(db, 'buy') });
  db = orderOrderpoints(plainOp.db, [plainOp.id]);
  const plainRfq = search(db, PO).find((o) => o.origin === 'Replenishment' && o.partner_id === 2);
  assert.equal(plainRfq.requisition_id ?? null, null);

  const req = blanket(db, { currency_id: eur.id, line_ids: [{ product_id: p.id, product_qty: 10, price_unit: 10 }] });
  db = confirmRequisition(req.db, req.id);
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: p.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 2, product_max_qty: 6, trigger: 'manual', route_id: companyRouteId(db, 'buy') });
  db = orderOrderpoints(op.db, [op.id]);
  const linked = search(db, PO).find((o) => o.requisition_id === req.id);
  assert.ok(linked, 'the RFQ is made against the agreement');
  assert.notEqual(linked.id, plainRfq.id, 'an RFQ without the agreement is not extended');
  assert.equal(read(db, PO, plainRfq.id).order_line.length, 1);
  assert.deepEqual([linked.partner_id, linked.currency_id], [2, eur.id]);
  assert.deepEqual(linked.order_line.map((l) => [l.product_id, l.qty, l.price_unit]), [[p.id, 6, 10]], 'priced in the agreement currency');
  assert.ok(read(db, REQ, req.id).purchase_ids.some((x) => x.purchase_id === linked.id));

  // Running the rule again adds the incremental 2 onto the same linked RFQ (6 + 2 = 8 <= 10 remaining).
  db = write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 2 });
  db = orderOrderpoints(db, [op.id]);
  assert.equal(search(db, PO).filter((o) => o.requisition_id === req.id).length, 1);
  assert.deepEqual(read(db, PO, linked.id).order_line.map((l) => [l.qty, l.price_unit]), [[8, 10]]);
  db = run(db, PO, linked.id, 'Confirm Order').db;
  assert.deepEqual(remainingQty(db, req.id).map((l) => [l.qty_ordered, l.remaining]), [[8, 2]]);

  // A demand the agreement can no longer cover goes to the next eligible vendor instead (vendor 3's plain row).
  db = write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 5 });
  db = orderOrderpoints(db, [op.id]);
  assert.equal(search(db, PO).filter((o) => o.requisition_id === req.id && o.state === 'draft').length, 0);
  const fallback = search(db, PO).find((o) => o.origin === 'Replenishment' && o.partner_id === 3 && o.state === 'draft');
  assert.deepEqual([fallback.requisition_id ?? null, ...fallback.order_line.map((l) => [l.qty, l.price_unit])], [null, [5, 40]]);
  // A demand it still covers is linked, and raising that RFQ above the remaining quantity afterwards cannot be confirmed.
  db = write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 2 });
  db = orderOrderpoints(db, [op.id]);
  const second = search(db, PO).find((o) => o.requisition_id === req.id && o.state === 'draft');
  assert.equal(second.order_line[0].qty, 2);
  db = write(db, PO, second.id, { order_line: second.order_line.map((l) => ({ ...l, qty: 5 })) });
  assert.throws(() => run(db, PO, second.id, 'Confirm Order'), /remaining quantity/);
});

test('a foreign-currency agreement RFQ keeps its currency through sync, receipt and bill', () => {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'PKG6-SYNC', rate_ids: [{ date: '2020-01-01', rate: 0.5 }] });
  db = eur.db;
  const req = blanket(db, { currency_id: eur.id, line_ids: [{ product_id: 1, product_qty: 4, price_unit: 40 }] });
  db = confirmRequisition(req.db, req.id);
  const quote = newQuotationFromRequisition(db, req.id);
  let server = applyDiff(db, diffDb(db, quote.db), { isAdmin: true });
  assert.equal(read(server, PO, quote.id).currency_id, eur.id, 'the server keeps the RFQ currency');
  const confirmed = run(server, PO, quote.id, 'Confirm Order').db;
  server = applyDiff(server, diffDb(server, confirmed), { isAdmin: true });
  server = receive(server, quote.id);
  server = run(server, PO, quote.id, 'Create Bill').db;
  const bill = search(server, 'account.move').find((m) => m.purchase_id === quote.id);
  assert.equal(bill.currency_id, eur.id);
  assert.equal(bill.invoice_line_ids[0].price_unit, 40);
});

test('Apply Vendor Prices on a blanket RFQ keeps the agreed price over better generic rows and converts a unitless line', () => {
  let db = seed();
  const dozens = unitId(db, 'Dozens');
  const other = product(db, 'Off-agreement part');
  db = other.db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 1, price: 5, sequence: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: 1, price: 3, sequence: 10 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: other.id, price: 6 }).db;
  const req = blanket(db, { line_ids: [{ product_id: 1, product_qty: 48, price_unit: 10 }] });
  db = confirmRequisition(req.db, req.id);
  const rfq = create(db, PO, { partner_id: 2, requisition_id: req.id, order_line: [
    { product_id: 1, qty: 2, uom_id: dozens, price_unit: 1 }, { product_id: 1, qty: 3, price_unit: 1 }, { product_id: other.id, qty: 1, price_unit: 99 },
  ] });
  db = run(rfq.db, PO, rfq.id, 'Apply Vendor Prices').db;
  assert.deepEqual(read(db, PO, rfq.id).order_line.map((l) => l.price_unit), [120, 10, 6], 'agreement price per dozen, per unit; generic price off the agreement');
  // Without the agreement, the generic rows rank as usual.
  const plain = create(db, PO, { partner_id: 2, order_line: [{ product_id: 1, qty: 3, price_unit: 1 }] });
  db = run(plain.db, PO, plain.id, 'Apply Vendor Prices').db;
  assert.equal(read(db, PO, plain.id).order_line[0].price_unit, 5);
});

test('agreement line units must share the product unit category, on draft confirmation and ongoing edits', () => {
  let db = seed();
  const kg = unitId(db, 'kg');
  const dozens = unitId(db, 'Dozens');
  const domain = models[REQ].fields.line_ids.fields.uom_id.domain;
  const line = { product_id: 1 };
  assert.equal(domain(read(db, 'uom.uom', kg), line, db), false);
  assert.equal(domain(read(db, 'uom.uom', dozens), line, db), true);
  assert.equal(domain(read(db, 'uom.uom', kg), {}, db), true, 'no product, no restriction');
  assert.throws(() => blanket(db, { line_ids: [{ product_id: 1, product_qty: 2, uom_id: kg, price_unit: 3 }] }), /same category/);
  const draft = blanket(db);
  db = draft.db;
  assert.throws(() => write(db, REQ, draft.id, { line_ids: [{ ...read(db, REQ, draft.id).line_ids[0], uom_id: kg }] }), /same category/);
  db = confirmRequisition(db, draft.id);
  assert.throws(() => write(db, REQ, draft.id, { line_ids: [{ ...read(db, REQ, draft.id).line_ids[0], uom_id: kg }] }), /same category/);
});

test('a unit change after a partial order re-expresses the ordered quantity; removing the line drops it as in Odoo', () => {
  let db = seed();
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const second = product(db, 'Second part');
  db = second.db;
  const req = blanket(db, { line_ids: [{ product_id: 1, product_qty: 48, uom_id: units, price_unit: 2 }, { product_id: second.id, product_qty: 5, price_unit: 4 }] });
  db = confirmRequisition(req.db, req.id);
  const quote = newQuotationFromRequisition(db, req.id);
  db = write(quote.db, PO, quote.id, { order_line: read(quote.db, PO, quote.id).order_line.map((l) => (l.product_id === 1 ? { ...l, qty: 12 } : { ...l, qty: 1 })) });
  db = run(db, PO, quote.id, 'Confirm Order').db;
  assert.equal(read(db, REQ, req.id).line_ids[0].qty_ordered, 12);
  const lines = read(db, REQ, req.id).line_ids;
  db = write(db, REQ, req.id, { line_ids: [{ ...lines[0], product_qty: 4, uom_id: dozens, price_unit: 24 }, lines[1]] });
  assert.equal(read(db, REQ, req.id).line_ids[0].qty_ordered, 1, '12 units are one dozen');
  assert.deepEqual(remainingQty(db, req.id).map((l) => l.remaining), [3, 4]);
  db = write(db, REQ, req.id, { line_ids: [read(db, REQ, req.id).line_ids[0]] });
  assert.deepEqual(read(db, REQ, req.id).line_ids.map((l) => l.product_id), [1]);
  assert.deepEqual(agreementSupplierInfos(db, req.id).map((s) => s.product_id), [1]);
});

test('vendor prices stay with the merged agreement: a concurrent add-line and close is refused in either order', () => {
  let base = seed();
  const extra = product(base, 'Concurrent part');
  base = extra.db;
  const req = blanket(base);
  base = confirmRequisition(req.db, req.id);
  const lines = read(base, REQ, req.id).line_ids;
  const added = write(base, REQ, req.id, { line_ids: [...lines, { product_id: extra.id, product_qty: 3, price_unit: 6 }] });
  const closed = closeRequisition(base, req.id);
  const addDiff = diffDb(base, added);
  const closeDiff = diffDb(base, closed);
  const afterAdd = applyDiff(base, addDiff, { isAdmin: true });
  assert.equal(agreementSupplierInfos(afterAdd, req.id).length, 2);
  assert.throws(() => applyDiff(afterAdd, closeDiff, { isAdmin: true }), /no longer match its lines/);
  const afterClose = applyDiff(base, closeDiff, { isAdmin: true });
  assert.equal(agreementSupplierInfos(afterClose, req.id).length, 0);
  // The added line's new row is refused by the row's own check before the agreement's.
  assert.throws(() => applyDiff(afterClose, addDiff, { isAdmin: true }), /no longer match its lines|comes from a blanket order/);
  // Saves that agree with the stored agreement still go through.
  assert.equal(read(applyDiff(afterAdd, diffDb(afterAdd, closeRequisition(afterAdd, req.id)), { isAdmin: true }), REQ, req.id).state, 'done');
});

test('a blanket order created already ongoing publishes its vendor prices', () => {
  const base = seed();
  const out = blanket(base, { state: 'ongoing' });
  assert.deepEqual(agreementSupplierInfos(out.db, out.id).map((s) => [s.product_id, s.price]), [[1, 25]]);
  const replayed = applyDiff(base, diffDb(base, out.db), { isAdmin: true });
  assert.equal(agreementSupplierInfos(replayed, out.id).length, 1);
});

test('deleting a cancelled agreement keeps its quotations and clears their link, locally and through sync', () => {
  let db = seed();
  const req = blanket(db);
  db = confirmRequisition(req.db, req.id);
  const bought = newQuotationFromRequisition(db, req.id);
  db = run(bought.db, PO, bought.id, 'Confirm Order').db;
  db = write(db, REQ, req.id, { line_ids: [{ ...read(db, REQ, req.id).line_ids[0], product_qty: 20 }] });
  const pending = newQuotationFromRequisition(db, req.id);
  db = cancelRequisition(pending.db, req.id);
  assert.equal(read(db, PO, pending.id).state, 'cancel');
  const deleted = unlink(db, REQ, [req.id]);
  assert.equal(read(deleted, REQ, req.id) ?? null, null);
  assert.deepEqual([bought.id, pending.id].map((id) => [read(deleted, PO, id).state, read(deleted, PO, id).requisition_id ?? null]), [['purchase', null], ['cancel', null]]);
  const server = applyDiff(db, diffDb(db, deleted), { isAdmin: true });
  assert.equal(read(server, REQ, req.id) ?? null, null);
  assert.equal(read(server, PO, bought.id).requisition_id ?? null, null);
  assert.throws(() => unlink(confirmRequisition(blanket(seed()).db, 1), REQ, [1]), /only delete draft or cancelled/);
});

test('the Products footer totals the computed amounts in the agreement currency precision', async () => {
  let db = seed();
  const coarse = create(db, 'res.currency', { name: 'PKG6-WHOLE', rounding: 1, rate_ids: [{ date: '2020-01-01', rate: 1 }] });
  db = coarse.db;
  const req = blanket(db, { currency_id: coarse.id, line_ids: [
    { display_type: 'line_section', name: 'Parts' },
    { product_id: 1, product_qty: 1, price_unit: 10.4 },
    { product_id: 2, product_qty: 1, price_unit: 10.4 },
  ] });
  db = req.db;
  const leaf = menusFor('purchase').flatMap((m) => m.children ?? []).find((c) => c.key === 'agreements');
  const prevStorage = globalThis.localStorage;
  const prevLocation = globalThis.location;
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); }, removeItem: (k) => { mem.delete(k); }, clear: () => mem.clear() };
  setupDom();
  globalThis.location = { hash: `#/purchase/agreements/${req.id}` };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  await initStore();
  await commit(db);
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(FormView, { leaf, id: req.id, base: '#/purchase/agreements', params: new URLSearchParams('view=form') })));
    const tfoot = find(host, (n) => n.tagName === 'TFOOT');
    assert.ok(tfoot, 'the Products table has a footer');
    const total = find(tfoot, (n) => n.tagName === 'STRONG' && /\d/.test(n.textContent))?.textContent ?? '';
    assert.match(total, /(^|\D)20(\D|$)/, `footer shows the summed amounts (10 + 10), got ${total}`);
    assert.doesNotMatch(total, /20[.,]8/);
  } finally {
    await React.act(async () => root.unmount());
    globalThis.localStorage = prevStorage;
    globalThis.location = prevLocation;
  }
});
