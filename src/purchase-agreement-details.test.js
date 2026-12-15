import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, unlink } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { setActor } from './models/actor.js';
import { replenish, vendorPrice } from './models/routes.js';
import { creditNote } from './models/accounting.js';
import {
  agreementLineSubtotal, agreementSupplierInfos, blanketExpiryCheck, cancelRequisition, closeRequisition, confirmRequisition,
  newQuotationFromRequisition, remainingQty, resetRequisition,
} from './models/purchaseplus.js';

const REQ = 'purchase.requisition';
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));
const unitId = (db, name) => search(db, 'uom.uom').find((u) => u.name === name).id;
const blanket = (db, vals = {}) => create(db, REQ, { type: 'blanket', vendor_id: 2, date_start: '2026-01-01', date_end: '2026-12-31', line_ids: [{ product_id: 1, product_qty: 10, price_unit: 25 }], ...vals });
const receive = (db, poId, qty) => {
  const picking = search(db, 'stock.picking').find((p) => p.purchase_id === poId && p.state === 'ready');
  const next = qty == null ? db : write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => ({ ...l, quantity: qty })) });
  return run(next, 'stock.picking', picking.id, 'Validate').db;
};

test('agreement header: reference, terms, buyer defaulting to the signed-in employee, archive filter and delete rule', () => {
  let db = seed();
  const employee = search(db, 'hr.employee')[1];
  db = write(db, 'hr.employee', employee.id, { user_login: 'buyer@mizan.test' });
  setActor({ login: 'buyer@mizan.test' });
  let mine;
  try {
    mine = blanket(db, { reference: 'PO0025', description: '<p>Net 30</p>' });
  } finally { setActor(null); }
  db = mine.db;
  const rec = read(db, REQ, mine.id);
  assert.equal(rec.user_id, employee.id);
  assert.equal(rec.active, true);
  assert.equal(rec.reference, 'PO0025');
  assert.equal(rec.description, '<p>Net 30</p>');
  assert.equal(models[REQ].fields.name.label, 'Agreement');
  assert.equal(models[REQ].fields.user_id.label, 'Buyer');
  assert.ok(models[REQ].searchFields.includes('reference'));

  const other = blanket(db, { user_id: null });
  db = other.db;
  const filters = models[REQ].filters.flat();
  const my = filters.find((f) => f.id === 'my_agreements');
  setActor({ login: 'buyer@mizan.test' });
  try {
    assert.equal(my.fn(read(db, REQ, mine.id), db), true);
    assert.equal(my.fn(read(db, REQ, other.id), db), false);
  } finally { setActor(null); }

  db = write(db, REQ, other.id, { active: false });
  assert.ok(!search(db, REQ).some((r) => r.id === other.id), 'archived agreements leave the default list');
  const archived = filters.find((f) => f.id === 'archived');
  assert.equal(archived.includeArchived, true);
  assert.deepEqual(search(db, REQ, { includeArchived: true }).filter(archived.fn).map((r) => r.id), [other.id]);
  assert.equal(filters.find((f) => f.id === 'blanket_order').fn(rec), true);

  // Odoo: only draft or cancelled agreements can be deleted.
  const ongoing = confirmRequisition(db, mine.id);
  assert.throws(() => unlink(ongoing, REQ, [mine.id]), /only delete draft or cancelled/);
  assert.ok(!search(unlink(db, REQ, [mine.id]), REQ, { includeArchived: true }).some((r) => r.id === mine.id));

  // Header fields lock by state as in Odoo's form.
  const f = models[REQ].fields;
  const live = read(ongoing, REQ, mine.id);
  assert.equal(f.type.readonly(live), true);
  assert.equal(f.vendor_id.readonly(live), true);
  assert.equal(f.user_id.readonly(live), true);
  assert.equal(f.date_end.readonly(live), false);
  assert.equal(models[REQ].form.lockedWhen(live), false, 'an ongoing agreement keeps its lines editable');
  assert.equal(models[REQ].form.lockedWhen({ ...live, state: 'done' }), true);
  assert.ok(models[REQ].form.unlockedFields.includes('reference'));
});

test('section and note lines: no product, zero amount, skipped by confirmation, quotations and ordered quantities', () => {
  let db = seed();
  const lines = [
    { display_type: 'line_section', name: 'Furniture' },
    { product_id: 1, product_qty: 4, price_unit: 12.345, name: 'Ergonomic chairs' },
    { display_type: 'line_note', name: 'Deliver to the second floor' },
  ];
  assert.throws(() => blanket(db, { line_ids: [{ display_type: 'line_section', name: 'Bad', product_id: 1 }] }), /section or note line cannot have a product/);
  assert.throws(() => blanket(db, { line_ids: [{ product_qty: 1, price_unit: 3 }] }), /product is required/);
  const onlySection = blanket(db, { line_ids: [lines[0]] });
  assert.throws(() => confirmRequisition(onlySection.db, onlySection.id), /Add products/);

  const out = blanket(db, { line_ids: lines });
  db = out.db;
  const sub = models[REQ].fields.line_ids.fields.price_subtotal;
  const rec = read(db, REQ, out.id);
  assert.equal(sub.compute(rec.line_ids[0], db, rec), 0);
  assert.equal(sub.compute(rec.line_ids[1], db, rec), 49.38, 'quantity times price, rounded to the currency');
  assert.equal(agreementLineSubtotal({ display_type: 'line_note', product_qty: 3, price_unit: 2 }), 0);
  assert.deepEqual(models[REQ].fields.line_ids.totalColumns(), ['price_subtotal']);
  assert.equal(models[REQ].fields.line_ids.subtotal, false);

  db = confirmRequisition(db, out.id);
  const quote = newQuotationFromRequisition(db, out.id);
  db = quote.db;
  assert.deepEqual(read(db, 'purchase.order', quote.id).order_line.map((l) => [l.product_id, l.qty]), [[1, 4]]);
  db = run(db, 'purchase.order', quote.id, 'Confirm Order').db;
  const after = read(db, REQ, out.id).line_ids;
  assert.deepEqual(after.map((l) => l.display_type ?? 'product'), ['line_section', 'product', 'line_note'], 'sections keep their place');
  assert.equal(after[1].qty_ordered, 4);
  assert.equal(after[0].name, 'Furniture');
  assert.equal(agreementSupplierInfos(db, out.id).length, 1, 'only product lines get vendor prices');
});

test('agreement units: lines default to the product unit, quotations order in it, other units convert through receipt, bill and refund', () => {
  let db = seed();
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const onchange = models[REQ].fields.line_ids.onchange;
  assert.equal(onchange({ product_id: 1, product_qty: 1 }, 'product_id', db).uom_id, units);
  db = write(db, 'product', 1, { uom_id: units, uom_po_id: dozens });
  assert.equal(onchange({ product_id: 1, product_qty: 1 }, 'product_id', db).uom_id, units, 'the product unit, not the purchase unit (Odoo)');
  assert.equal(onchange({ display_type: 'line_note', name: 'x' }, 'product_id', db).uom_id, undefined);

  const out = blanket(db, { line_ids: [{ product_id: 1, product_qty: 2, uom_id: dozens, price_unit: 120 }] });
  db = confirmRequisition(out.db, out.id);
  const first = newQuotationFromRequisition(db, out.id);
  db = first.db;
  const quoted = read(db, 'purchase.order', first.id).order_line[0];
  assert.deepEqual([quoted.qty, quoted.uom_id, quoted.price_unit], [2, dozens, 120]);
  // Order 12 units (one dozen) instead.
  db = write(db, 'purchase.order', first.id, { order_line: [{ ...quoted, qty: 12, uom_id: units, price_unit: 10 }] });
  db = run(db, 'purchase.order', first.id, 'Confirm Order').db;
  assert.deepEqual(remainingQty(db, out.id).map((l) => [l.qty_ordered, l.remaining]), [[1, 1]]);
  assert.equal(read(db, REQ, out.id).line_ids[0].qty_ordered, 1);

  // Partial then full receipt, a bill and a refund leave the agreement's ordered quantity alone.
  db = receive(db, first.id, 5);
  assert.equal(read(db, 'purchase.order', first.id).order_line[0].qty_delivered, 5);
  const backorder = search(db, 'stock.picking').find((p) => p.purchase_id === first.id && p.state === 'ready');
  assert.ok(backorder, 'a backorder holds the rest');
  db = receive(db, first.id);
  assert.equal(read(db, 'purchase.order', first.id).order_line[0].qty_delivered, 12);
  db = run(db, 'purchase.order', first.id, 'Create Bill').db;
  const bill = search(db, 'account.move').find((m) => m.purchase_id === first.id && m.move_type === 'in_invoice');
  assert.equal(bill.invoice_line_ids[0].qty, 12);
  db = write(db, 'account.move', bill.id, { invoice_date: '2026-03-01' });
  db = run(db, 'account.move', bill.id, 'Confirm').db;
  const refund = creditNote(db, read(db, 'account.move', bill.id), { date: '2026-03-02' });
  db = refund.db ?? refund;
  assert.ok(search(db, 'account.move').some((m) => m.move_type === 'in_refund' && m.reversed_entry_id === bill.id));
  assert.equal(read(db, REQ, out.id).line_ids[0].qty_ordered, 1);

  // The second quotation asks for the remaining dozen; 13 more units would exceed it.
  const second = newQuotationFromRequisition(db, out.id);
  db = second.db;
  assert.deepEqual(read(db, 'purchase.order', second.id).order_line.map((l) => [l.qty, l.uom_id]), [[1, dozens]]);
  const over = write(db, 'purchase.order', second.id, { order_line: [{ ...read(db, 'purchase.order', second.id).order_line[0], qty: 13, uom_id: units }] });
  assert.throws(() => run(over, 'purchase.order', second.id, 'Confirm Order'), /remaining quantity/);
});

test('a confirmed blanket order publishes vendor prices that follow its lines and leave on close', () => {
  let db = seed();
  const dozens = unitId(db, 'Dozens');
  const units = unitId(db, 'Units');
  const other = create(db, 'product', { name: 'Desk lamp', type: 'goods', cost: 9 });
  db = other.db;
  const out = blanket(db, { line_ids: [{ product_id: 1, product_qty: 10, price_unit: 25 }] });
  db = out.db;
  assert.equal(agreementSupplierInfos(db, out.id).length, 0, 'a draft agreement publishes nothing');
  db = confirmRequisition(db, out.id);
  let [row] = agreementSupplierInfos(db, out.id);
  assert.deepEqual([row.partner_id, row.product_id, row.price, row.purchase_requisition_id, row.min_qty], [2, 1, 25, out.id, 0]);
  assert.equal(row.uom_id, units, "a line without a unit is priced in the product's stock unit");

  // Line edits on the ongoing agreement update, add and remove the rows.
  const rec = read(db, REQ, out.id);
  db = write(db, REQ, out.id, { line_ids: [{ ...rec.line_ids[0], price_unit: 22, uom_id: dozens }, { product_id: other.id, product_qty: 5, price_unit: 8 }] });
  const rows = agreementSupplierInfos(db, out.id);
  assert.deepEqual(rows.map((s) => [s.product_id, s.price, s.uom_id ?? null]), [[1, 22, dozens], [other.id, 8, units]]);
  assert.equal(rows[0].id, row.id, 'the row is updated in place');
  assert.throws(() => write(db, REQ, out.id, { line_ids: [{ ...read(db, REQ, out.id).line_ids[0], price_unit: 0 }] }), /unit price of 0/);
  db = write(db, REQ, out.id, { line_ids: [read(db, REQ, out.id).line_ids[0]] });
  assert.deepEqual(agreementSupplierInfos(db, out.id).map((s) => s.product_id), [1]);
  [row] = agreementSupplierInfos(db, out.id);

  // The row prices this agreement's orders and replenishment, but not another order for the same vendor.
  assert.equal(vendorPrice(db, 1, { partnerId: 2, qty: 12, requisitionId: out.id }).price, 22 / 12);
  assert.equal(vendorPrice(db, 1, { partnerId: 2, qty: 12, requisitionId: null }), null);
  assert.equal(vendorPrice(db, 1, { partnerId: 2, qty: 12 }).price, 22 / 12);
  const plain = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: 1, qty: 1, price_unit: 99 }] });
  const linked = create(plain.db, 'purchase.order', { partner_id: 2, requisition_id: out.id, order_line: [{ product_id: 1, qty: 24, price_unit: 99 }] });
  db = linked.db;
  db = run(db, 'purchase.order', plain.id, 'Apply Vendor Prices').db;
  db = run(db, 'purchase.order', linked.id, 'Apply Vendor Prices').db;
  assert.equal(read(db, 'purchase.order', plain.id).order_line[0].price_unit, 99);
  assert.equal(read(db, 'purchase.order', linked.id).order_line[0].price_unit, 22 / 12);
  db = unlink(db, 'purchase.order', [linked.id]);
  assert.doesNotThrow(() => replenish(db));

  // Closing removes the rows.
  const closed = closeRequisition(db, out.id);
  assert.equal(read(closed, REQ, out.id).state, 'done');
  assert.equal(agreementSupplierInfos(closed, out.id).length, 0);
  assert.ok(!search(closed, 'product.supplierinfo').some((s) => s.id === row.id));

  // Archiving keeps them; expiry closes an archived blanket order too.
  const archived = write(db, REQ, out.id, { active: false });
  assert.equal(agreementSupplierInfos(archived, out.id).length, 1);
  const expired = blanketExpiryCheck(archived, '2027-01-01');
  assert.equal(read(expired, REQ, out.id).state, 'done');
  assert.equal(agreementSupplierInfos(expired, out.id).length, 0);
});

test('cancel cancels draft RFQs with a note and removes vendor prices; reset to draft reopens; a tender publishes none', () => {
  let db = seed();
  const out = blanket(db);
  db = confirmRequisition(out.db, out.id);
  const draftQuote = newQuotationFromRequisition(db, out.id);
  const sentQuote = newQuotationFromRequisition(draftQuote.db, out.id);
  db = write(sentQuote.db, 'purchase.order', sentQuote.id, { state: 'sent' });
  assert.equal(agreementSupplierInfos(db, out.id).length, 1);
  assert.equal(models[REQ].form.buttons.find((b) => b.label === 'Cancel').when(read(db, REQ, out.id)), true);
  db = run(db, REQ, out.id, 'Cancel').db;
  assert.equal(read(db, REQ, out.id).state, 'cancel');
  assert.equal(read(db, 'purchase.order', draftQuote.id).state, 'cancel');
  assert.equal(read(db, 'purchase.order', sentQuote.id).state, 'sent', 'Odoo cancels only draft RFQs');
  assert.ok(db.messages.some((m) => m.model === 'purchase.order' && m.res_id === draftQuote.id && m.body === 'Cancelled by the agreement associated to this quotation.'));
  assert.equal(agreementSupplierInfos(db, out.id).length, 0);
  assert.throws(() => cancelRequisition(db, out.id), /draft or ongoing/);
  assert.equal(models[REQ].form.buttons.find((b) => b.label === 'Reset to Draft').when(read(db, REQ, out.id)), true);
  db = run(db, REQ, out.id, 'Reset to Draft').db;
  assert.equal(read(db, REQ, out.id).state, 'draft');
  assert.throws(() => resetRequisition(db, out.id), /cancelled/);

  const tender = create(db, REQ, { type: 'tender', line_ids: [{ product_id: 1, product_qty: 3, price_unit: 5 }] });
  const ongoing = confirmRequisition(tender.db, tender.id);
  assert.equal(agreementSupplierInfos(ongoing, tender.id).length, 0);
});

test('foreign currency blanket order: rows, quotations and bills carry the agreement currency; sync replay matches', () => {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'PKG6-EUR', rate_ids: [{ date: '2020-01-01', rate: 0.5 }] });
  db = eur.db;
  const out = blanket(db, { currency_id: eur.id, line_ids: [{ product_id: 1, product_qty: 6, price_unit: 40 }] });
  db = out.db;
  const before = db;
  const confirmed = confirmRequisition(db, out.id);
  const [row] = agreementSupplierInfos(confirmed, out.id);
  assert.equal(row.currency_id, eur.id);
  assert.equal(vendorPrice(confirmed, 1, { partnerId: 2, qty: 1, currencyId: eur.id, requisitionId: out.id, date: '2026-02-01' }).price, 40);

  // Sync replay of the confirmation reproduces the agreement and its vendor price rows once.
  const replayed = applyDiff(before, diffDb(before, confirmed), { isAdmin: true });
  assert.equal(read(replayed, REQ, out.id).state, 'ongoing');
  assert.deepEqual(agreementSupplierInfos(replayed, out.id).map((s) => [s.product_id, s.price, s.currency_id]), [[1, 40, eur.id]]);

  const quote = newQuotationFromRequisition(confirmed, out.id);
  let next = run(quote.db, 'purchase.order', quote.id, 'Confirm Order').db;
  assert.equal(read(next, 'purchase.order', quote.id).currency_id, eur.id);
  next = receive(next, quote.id);
  next = run(next, 'purchase.order', quote.id, 'Create Bill').db;
  const bill = search(next, 'account.move').find((m) => m.purchase_id === quote.id);
  assert.equal(bill.currency_id, eur.id);
  assert.equal(bill.invoice_line_ids[0].price_unit, 40);

  const closed = closeRequisition(next, out.id);
  const replayClose = applyDiff(next, diffDb(next, closed), { isAdmin: true });
  assert.equal(read(replayClose, REQ, out.id).state, 'done');
  assert.equal(agreementSupplierInfos(replayClose, out.id).length, 0);
});
