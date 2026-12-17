import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { agreementSupplierInfos, confirmRequisition, newQuotationFromRequisition } from './models/purchaseplus.js';
import { purchaseReportLines } from './models/purchaseReport.js';
import { computeQtyToOrder, orderOrderpoints } from './models/orderpoint.js';
import { today } from './models/common.js';

const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const sync = (base, next, user = CLERK) => applyDiff(base, diffDb(base, next), user);
const order = (db, id) => read(db, 'purchase.order', id);
const run = (db, id, label, ...rest) => models['purchase.order'].form.buttons.find((b) => b.label === label).run(db, order(db, id), ...rest).db;
/** A field changed in storage without the ORM's workflow, as a hand-made sync or API request sends it. */
const patch = (db, model, id, vals) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...vals } : r)) } });

function setup(company = {}) {
  let db = write(seed(), 'res.company', 1, company);
  const goods = create(db, 'product', { name: 'Desk lamp', type: 'goods', cost: 40, purchase_method: 'purchase' });
  const po = create(goods.db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: goods.id, qty: 10, price_unit: 40, tax: 0 }] });
  db = po.db;
  return { db, goods: goods.id, po: po.id };
}

/** An ongoing blanket order of vendor 2 for `product`. */
function blanket(db, product, vals = {}) {
  const made = create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, company_id: 1, line_ids: [{ product_id: product, product_qty: 20, price_unit: 30 }], ...vals });
  return { db: confirmRequisition(made.db, made.id), id: made.id };
}

test('a confirmed order keeps the currency its prices were approved in', () => {
  const { db: start, po } = setup();
  const db = sync(start, run(start, po, 'Confirm Order'));
  assert.throws(() => sync(db, patch(db, 'purchase.order', po, { currency_id: 2 })), /currency of a confirmed/);
});

test('a bare state change is refused when the stock side is missing, for administrators too', () => {
  const { db: start, po } = setup();
  assert.throws(() => sync(start, write(start, 'purchase.order', po, { state: 'purchase' }), ADMIN), /Confirm Order button/);
  const db = sync(start, run(start, po, 'Confirm Order'), ADMIN);
  assert.throws(() => sync(db, write(db, 'purchase.order', po, { state: 'cancel' }), ADMIN), /Cancel button/);
  assert.throws(() => sync(db, write(db, 'purchase.order', po, { state: 'draft' }), ADMIN), /Cancel button/);
  // Cancel and Set to Draft saved together, as an offline client sends them, still reopen the order.
  const cancelled = run(db, po, 'Cancel');
  assert.equal(order(sync(db, cancelled, ADMIN), po).state, 'cancel');
  assert.equal(order(sync(db, run(cancelled, po, 'Set to Draft'), ADMIN), po).state, 'draft');
});

const transfer = (db, id, label) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, read(db, 'stock.picking', id)).db;
const transfersOf = (db, po) => search(db, 'stock.picking').filter((p) => p.purchase_id === po);

test('an order whose goods arrived cannot be reopened before they are returned', () => {
  const { db: start, po } = setup();
  const pickings = (db) => transfersOf(db, po);
  const confirmed = sync(start, run(start, po, 'Confirm Order'), ADMIN);
  const received = sync(confirmed, transfer(confirmed, pickings(confirmed)[0].id, 'Validate'), ADMIN);
  const [line] = order(received, po).order_line;
  assert.equal(line.qty_delivered, 10);
  for (const state of ['draft', 'cancel']) {
    assert.throws(() => sync(received, patch(received, 'purchase.order', po, { state }), ADMIN), /Return the received goods/);
    const forged = patch(received, 'purchase.order', po, { state, order_line: [{ ...line, qty_delivered: 0 }] });
    assert.throws(() => sync(received, forged, ADMIN), /Return the received goods/);
  }
  const returning = transfer(received, pickings(received)[0].id, 'Return');
  const retId = pickings(returning).find((p) => p.return_of).id;
  const ready = transfer(transfer(returning, retId, 'Return All'), retId, 'Mark as Todo');
  const returned = transfer(ready, retId, 'Validate');
  assert.equal(order(sync(received, run(returned, po, 'Cancel'), ADMIN), po).state, 'cancel');
});

test('a two-step receipt returned to the vendor frees its order, a partly returned one does not', () => {
  const { db: start, po } = setup();
  const wh = search(start, 'stock.warehouse')[0];
  let db = write(start, 'stock.warehouse', wh.id, { reception_steps: 'two_steps' });
  db = run(db, po, 'Confirm Order');
  for (const type of ['incoming', 'internal']) db = transfer(db, transfersOf(db, po).find((p) => p.picking_type === type).id, 'Validate');
  assert.deepEqual(transfersOf(db, po).map((p) => [p.picking_type, p.state]), [['incoming', 'done'], ['internal', 'done']]);
  const returnQty = (qty) => {
    const next = transfer(db, transfersOf(db, po).find((p) => p.picking_type === 'incoming').id, 'Return');
    const back = transfersOf(next, po).find((p) => p.return_of);
    const ready = transfer(transfer(next, back.id, 'Return All'), back.id, 'Mark as Todo');
    return transfer(write(ready, 'stock.picking', back.id, { location_id: wh.lot_stock_id, move_ids: read(ready, 'stock.picking', back.id).move_ids.map((m) => ({ ...m, qty, quantity: qty })) }), back.id, 'Validate');
  };
  const reopened = (next) => patch(next, 'purchase.order', po, { state: 'cancel', order_line: order(next, po).order_line.map((l) => ({ ...l, qty_delivered: 0 })) });
  assert.throws(() => sync(returnQty(4), reopened(returnQty(4)), ADMIN), /Return the received goods/);
  const full = returnQty(10);
  assert.equal(order(sync(full, run(full, po, 'Cancel'), ADMIN), po).state, 'cancel');
});

test('a purchase transfer keeps its order, its type and the receipt it returns', () => {
  const { db: start, po } = setup();
  let db = run(start, po, 'Confirm Order');
  const other = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: 1, qty: 1, price_unit: 1, tax: 0 }] });
  db = transfer(other.db, transfersOf(other.db, po)[0].id, 'Validate');
  db = transfer(db, transfersOf(db, po)[0].id, 'Return');
  const back = transfersOf(db, po).find((p) => p.return_of);
  assert.throws(() => sync(db, patch(db, 'stock.picking', back.id, { purchase_id: other.id }), ADMIN), /keeps the purchase order/);
  assert.throws(() => sync(db, patch(db, 'stock.picking', back.id, { picking_type: 'internal' }), ADMIN), /operation type/);
});

test('only a confirmed order can be locked, and only when the company locks orders', () => {
  const locking = setup({ po_lock: 'lock' });
  assert.throws(() => sync(locking.db, patch(locking.db, 'purchase.order', locking.po, { locked: true })), /Only a confirmed purchase order can be locked/);
  assert.equal(order(sync(locking.db, run(locking.db, locking.po, 'Confirm Order')), locking.po).locked, true);
  const open = setup();
  const db = sync(open.db, run(open.db, open.po, 'Confirm Order'));
  assert.throws(() => sync(db, patch(db, 'purchase.order', open.po, { locked: true })), /Only a confirmed purchase order can be locked/);
});

test("an agreement's vendor prices belong to its company and follow it", () => {
  const { db: start, goods } = setup();
  const req = blanket(start, goods);
  const [row] = agreementSupplierInfos(req.db, req.id);
  assert.equal(row.company_id, 1);
  assert.throws(() => sync(req.db, patch(req.db, 'product.supplierinfo', row.id, { company_id: null }), ADMIN), /comes from a blanket order/);
  const other = create(req.db, 'res.company', { name: 'Branch' });
  const moved = write(other.db, 'purchase.requisition', req.id, { company_id: other.id });
  assert.deepEqual(agreementSupplierInfos(moved, req.id).map((s) => s.company_id), [other.id]);
});

test('changing the vendor of an order waiting for approval reprices its automatic lines', () => {
  const { db: start, goods } = setup();
  const priced = create(start, 'product.supplierinfo', { partner_id: 3, product_id: goods, price: 55, company_id: 1 }).db;
  const r = { partner_id: 2, company_id: 1, date_order: today(), state: 'to approve', order_line: [{ product_id: goods, qty: 1, price_unit: 40, technical_price_unit: 40, tax: 0 }] };
  const changed = models['purchase.order'].onchange({ ...r, partner_id: 3 }, 'partner_id', priced, { previous: r });
  assert.equal(changed.order_line[0].price_unit, 55);
});

test('an agreement in a currency without a rate leaves the quotation usable with a pending price', () => {
  const { db: start, goods } = setup();
  const currency = create(start, 'res.currency', { name: 'XTS', symbol: 'X', rounding: 0.01, rate_ids: [] });
  const req = blanket(currency.db, goods, { currency_id: currency.id });
  const record = { partner_id: 2, company_id: 1, date_order: today(), state: 'draft', requisition_id: req.id, currency_id: null };
  const line = models['purchase.order'].fields.order_line.onchange({ product_id: goods, qty: 2, price_unit: 7 }, 'product_id', req.db, record);
  assert.deepEqual([line.price_unit, line.price_pending], [7, true]);
  assert.ok(models['purchase.order'].form.warnings({ ...record, order_line: [line] }, req.db).some((w) => w.key.startsWith('purchase-line-price')));
});

test('selecting an order on a vendor bill leaves its receipt and pricing fields on the order', () => {
  const { db: start, po } = setup();
  const db = run(start, po, 'Confirm Order');
  const bill = { move_type: 'in_invoice', company_id: 1, invoice_line_ids: [], purchase_id: po };
  const { invoice_line_ids: [line] } = models['account.move'].onchange(bill, 'purchase_id', db, { previous: { ...bill, purchase_id: null } });
  assert.equal(line.purchase_line_id, order(db, po).order_line[0].id);
  const stray = ['date_planned', 'date_promised', 'qty_received_method', 'qty_delivered', 'technical_price_unit', 'price_pending'].filter((k) => k in line);
  assert.deepEqual(stray, []);
});

test('replenishment rounds up to Multiple when configured without raising to vendor minimum', () => {
  const { db: start } = setup();
  const part = create(start, 'product', { name: 'Frac Part', type: 'goods', cost: 5 });
  const units = search(part.db, 'uom.uom').find((u) => u.name === 'Units');
  let db = create(part.db, 'product.supplierinfo', { partner_id: 2, product_id: part.id, price: 9, min_qty: 1.5, company_id: 1 }).db;
  const wh = search(db, 'stock.warehouse')[0];
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: part.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 1, replenishment_uom_id: units.id, company_id: 1 });
  // A2: min_qty 1.5 does not raise 1; A3: Multiple Units rounds fractional demand 1.2 -> 2.
  assert.equal(computeQtyToOrder(op.db, read(op.db, 'stock.warehouse.orderpoint', op.id)), 1);
  const frac = write(op.db, 'stock.warehouse.orderpoint', op.id, { product_max_qty: 1.2 });
  assert.equal(computeQtyToOrder(frac, read(frac, 'stock.warehouse.orderpoint', op.id)), 2);
});

test('replenishment orders into the warehouse of the rule, never into a quotation delivering elsewhere', () => {
  const { db: start } = setup();
  const part = create(start, 'product', { name: 'Multi-WH Part', type: 'goods', cost: 5 }).db;
  const goods = search(part, 'product').at(-1).id;
  let db = create(part, 'product.supplierinfo', { partner_id: 2, product_id: goods, price: 9, company_id: 1 }).db;
  const main = search(db, 'stock.warehouse')[0];
  const location = create(db, 'stock.location', { name: 'Second stock', usage: 'internal', company_id: 1 });
  const second = create(location.db, 'stock.warehouse', { name: 'Second', code: 'SEC', company_id: 1, lot_stock_id: location.id });
  db = second.db;
  const ids = [main, read(db, 'stock.warehouse', second.id)].map((wh) => {
    const op = create(db, 'stock.warehouse.orderpoint', { product_id: goods, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 5, company_id: 1 });
    db = op.db;
    return op.id;
  });
  db = orderOrderpoints(db, ids);
  const rfqs = search(db, 'purchase.order').filter((p) => p.origin === 'Replenishment');
  assert.deepEqual(rfqs.map((p) => [p.warehouse_id, p.order_line.map((l) => l.qty)]), [[main.id, [5]], [second.id, [5]]]);
});

test('a secondary warehouse never extends a replenishment quotation without a warehouse', () => {
  const { db: start, goods } = setup();
  const priced = create(start, 'product.supplierinfo', { partner_id: 2, product_id: goods, price: 9, company_id: 1 });
  const location = create(priced.db, 'stock.location', { name: 'Second stock', usage: 'internal', company_id: 1 });
  const second = create(location.db, 'stock.warehouse', { name: 'Second', code: 'SEC', company_id: 1, lot_stock_id: location.id });
  const old = create(second.db, 'purchase.order', { partner_id: 2, origin: 'Replenishment', order_line: [{ product_id: goods, qty: 1, price_unit: 9, tax: 0 }] });
  const op = create(patch(old.db, 'purchase.order', old.id, { warehouse_id: null }), 'stock.warehouse.orderpoint', { product_id: goods, warehouse_id: second.id, location_id: location.id, product_min_qty: 5, product_max_qty: 5, company_id: 1 });
  const db = orderOrderpoints(op.db, [op.id]);
  assert.deepEqual(order(db, old.id).order_line.map((l) => l.qty), [1]);
  const made = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.id !== old.id);
  assert.equal(made.warehouse_id, second.id);
});

test('a blanket order without room beside the draft lines never raises the demand another vendor takes', () => {
  const { db: start } = setup();
  const part = create(start, 'product', { name: 'Blanket Overflow Part', type: 'goods', cost: 40, vendor_id: 3 });
  const goods = part.id;
  const req = blanket(part.db, goods);
  let db = write(req.db, 'product.supplierinfo', agreementSupplierInfos(req.db, req.id)[0].id, { min_qty: 12 });
  const wh = search(db, 'stock.warehouse')[0];
  const quote = newQuotationFromRequisition(db, req.id);
  // 18 of 20 on draft RFQ leaves only 2 (< 3 needed): vendor 3 takes 3 without blanket min raising it.
  db = write(quote.db, 'purchase.order', quote.id, { origin: 'Replenishment', warehouse_id: wh.id, order_line: [{ product_id: goods, qty: 18, price_unit: 30, tax: 0 }] });
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: goods, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 3, product_max_qty: 3, qty_to_order_manual: 3, trigger: 'manual', company_id: 1 });
  db = orderOrderpoints(op.db, [op.id]);
  const made = search(db, 'purchase.order').find((p) => p.partner_id === 3 && p.origin === 'Replenishment');
  assert.deepEqual(made.order_line.map((l) => l.qty), [3]);
});

test('the purchase report keeps the decimals of a three-decimal company currency', () => {
  const { db: start } = setup();
  const kwd = create(start, 'res.currency', { name: 'KWT', symbol: 'K', rounding: 0.001, rate_ids: [{ date: '2025-01-01', rate: 1 }] });
  const company = create(kwd.db, 'res.company', { name: 'Kuwait', currency_id: kwd.id });
  const db = { ...company.db, settings: { ...company.db.settings, current_company_id: company.id, allowed_company_ids: [company.id] } };
  const product = search(db, 'product')[0].id;
  const po = create(db, 'purchase.order', { partner_id: 2, company_id: company.id, currency_id: kwd.id, order_line: [{ product_id: product, qty: 1, price_unit: 0.004, tax: 0 }] });
  assert.equal(purchaseReportLines(po.db).find((l) => l.order_id === po.id).untaxed_total, 0.004);
});

test('the purchase report keeps the cents of an average cost in a whole-unit currency', () => {
  const { db: start } = setup();
  const whole = create(start, 'res.currency', { name: 'WHL', symbol: 'W', rounding: 1, rate_ids: [{ date: '2025-01-01', rate: 1 }] });
  const company = create(whole.db, 'res.company', { name: 'Whole', currency_id: whole.id });
  const db = { ...company.db, settings: { ...company.db.settings, current_company_id: company.id, allowed_company_ids: [company.id] } };
  const product = search(db, 'product')[0].id;
  const line = (qty, price_unit) => ({ product_id: product, qty, price_unit, tax: 0 });
  const po = create(db, 'purchase.order', { partner_id: 2, company_id: company.id, currency_id: whole.id, order_line: [line(100, 0.49), line(90, 1.49)] });
  const rows = purchaseReportLines(po.db).filter((l) => l.order_id === po.id);
  assert.deepEqual(rows.map((l) => l.price_average), [0.49, 1.49]);
});
