import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, matches, read, search, setActiveCompany, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { setActor } from './models/actor.js';
import { approvalAllowed, approvalThreshold, lockConfirmedPo } from './models/purchase-order-control.js';
import { duplicateValues } from './duplicate.js';
import { blanketExpiryCheck, closeRequisition, newQuotationFromRequisition } from './models/purchaseplus.js';

const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const run = (db, model, id, label, ...rest) => {
  const b = models[model].form.buttons.find((x) => x.label === label);
  return b.run(db, read(db, model, id), ...rest).db;
};
const visible = (db, id) => models['purchase.order'].form.buttons.filter((b) => !b.when || b.when(read(db, 'purchase.order', id), db)).map((b) => b.label);
const sync = (base, next, user = CLERK) => applyDiff(base, diffDb(base, next), user);
const receipts = (db, id) => search(db, 'stock.picking').filter((p) => p.purchase_id === id);
const asClerk = (fn) => { setActor(CLERK); try { return fn(); } finally { setActor(null); } };

function setup(settings = {}) {
  const start = seed();
  let db = start;
  const company = search(db, 'res.company')[0];
  db = write(db, 'res.company', company.id, settings);
  const goods = create(db, 'product', { name: 'Desk lamp', type: 'goods', purchase_method: 'receive', cost: 40 });
  const po = create(goods.db, 'purchase.order', { partner_id: 2, partner_ref: 'SO-4471', order_line: [{ product_id: goods.id, qty: 10, price_unit: 40, tax: 0 }] });
  return { start, db: po.db, company: company.id, product: goods.id, po: po.id };
}

test('a company without purchase settings approves in one step, keeps confirmed orders editable and uses a 5000 threshold', () => {
  const db = seed();
  const company = search(db, 'res.company')[0];
  assert.equal(company.po_lock, undefined, 'the settings are not written into existing companies');
  const order = { company_id: company.id, currency_id: company.currency_id, date_order: '2026-01-01', state: 'draft', order_line: [{ qty: 1, price_unit: 6000, tax: 0 }] };
  assert.equal(lockConfirmedPo(db, order), false);
  assert.equal(approvalThreshold(db, order), 5000);
  assert.equal(approvalAllowed(db, order, CLERK), true, 'one-step approval allows any amount');
});

test('one-step approval: RFQ -> confirm -> partial and full receipt -> bill with the vendor reference -> refund, replayed on the server', () => {
  let { start, db, po, product } = setup();
  let base = sync(start, db, ADMIN);
  db = base;
  db = asClerk(() => run(db, 'purchase.order', po, 'Confirm Order'));
  let order = read(db, 'purchase.order', po);
  assert.equal(order.state, 'purchase');
  assert.ok(order.date_approve, 'the confirmation date is set');
  assert.equal(order.locked, false, 'orders stay unlocked when the company does not lock them');
  base = db = sync(base, db);
  assert.equal(receipts(db, po).length, 1);

  // Partial receipt leaves a backorder; then the backorder completes the order.
  const picking = receipts(db, po)[0];
  db = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((m) => ({ ...m, quantity: 4 })) });
  db = run(db, 'stock.picking', picking.id, 'Validate');
  base = db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_delivered, 4);
  const backorder = receipts(db, po).find((p) => p.state !== 'done');
  db = run(db, 'stock.picking', backorder.id, 'Validate');
  base = db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_delivered, 10);

  db = run(db, 'purchase.order', po, 'Create Bill');
  const bill = search(db, 'account.move').find((m) => m.purchase_id === po && m.move_type === 'in_invoice');
  assert.equal(bill.ref, 'SO-4471', 'the vendor reference is copied to the bill reference');
  assert.equal(bill.invoice_line_ids[0].product_id, product);
  base = db = sync(base, db);
  db = run(db, 'account.move', bill.id, 'Confirm');
  base = db = sync(base, db);
  db = run(db, 'account.move', bill.id, 'Refund', { refund_method: 'refund', date: read(db, 'account.move', bill.id).invoice_date });
  const refund = search(db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === bill.id);
  assert.ok(refund, 'the bill is refunded');
  db = sync(base, db);
  assert.ok(read(db, 'account.move', refund.id));
});

test('two-step approval: a buyer sends an order above the amount to approval; the manager approves it and the receipt follows', () => {
  let { start, db, po } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const base = sync(start, db, ADMIN);
  db = asClerk(() => run(base, 'purchase.order', po, 'Confirm Order'));
  assert.equal(read(db, 'purchase.order', po).state, 'to approve');
  assert.equal(receipts(db, po).length, 0, 'no receipt before approval');
  assert.ok(!read(db, 'purchase.order', po).date_approve);
  const waiting = sync(base, db);
  assert.ok(asClerk(() => !visible(waiting, po).includes('Approve Order')), 'only a manager sees Approve Order');
  assert.ok(visible(waiting, po).includes('Approve Order'));
  assert.ok(models['purchase.order'].filters.flat().find((f) => f.id === 'to_approve').fn(read(waiting, 'purchase.order', po)));

  // A buyer cannot push the order into a purchase order on the server.
  const forced = write(waiting, 'purchase.order', po, { state: 'purchase' });
  assert.throws(() => sync(waiting, forced), /Only a purchase manager can approve this purchase order/);

  const approved = run(waiting, 'purchase.order', po, 'Approve Order');
  const after = sync(waiting, approved, ADMIN);
  const order = read(after, 'purchase.order', po);
  assert.equal(order.state, 'purchase');
  assert.ok(order.date_approve);
  assert.equal(receipts(after, po).length, 1);
});

test('two-step approval: an order under the amount is confirmed at once, comparing in the order currency', () => {
  const { db, po } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 5000 });
  const out = asClerk(() => run(db, 'purchase.order', po, 'Confirm Order'));
  assert.equal(read(out, 'purchase.order', po).state, 'purchase');
  // 5000 in the company currency is 18750 SAR at the seeded 3.75 rate: a 10000 SAR order needs no second approval.
  const sar = search(db, 'res.currency').find((c) => c.name === 'SAR');
  const order = { ...read(db, 'purchase.order', po), currency_id: sar.id, order_line: [{ product_id: 1, qty: 1, price_unit: 10000, tax: 0 }] };
  assert.equal(approvalThreshold(db, order), 18750);
  assert.equal(approvalAllowed(db, order, CLERK), true);
  assert.equal(approvalAllowed(db, { ...order, order_line: [{ product_id: 1, qty: 2, price_unit: 10000, tax: 0 }] }, CLERK), false);
  assert.equal(approvalAllowed(db, { ...order, order_line: [{ product_id: 1, qty: 2, price_unit: 10000, tax: 0 }] }, ADMIN), true);
});

test('a dry run keeps confirmation errors when an order goes to approval', () => {
  let { db, po, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 1 });
  const agreement = create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: product, product_qty: 5, price_unit: 40 }] });
  db = run(agreement.db, 'purchase.requisition', agreement.id, 'Confirm');
  db = write(db, 'purchase.order', po, { requisition_id: agreement.id });
  assert.throws(() => asClerk(() => run(db, 'purchase.order', po, 'Confirm Order')), /exceeds the blanket order remaining quantity/);
  assert.equal(read(db, 'purchase.order', po).state, 'draft');
});

test('locked confirmed orders: lock on approval, no cancel until a manager unlocks, header edits only while unlocked', () => {
  let { start, db, po } = setup({ po_lock: 'lock' });
  let base = sync(start, db, ADMIN);
  db = run(base, 'purchase.order', po, 'Confirm Order');
  base = db = sync(base, db);
  let order = read(db, 'purchase.order', po);
  assert.equal(order.locked, true);
  assert.ok(!visible(db, po).includes('Cancel'));
  assert.ok(visible(db, po).includes('Unlock'));
  assert.ok(asClerk(() => !visible(db, po).includes('Unlock')));
  assert.equal(models['purchase.order'].form.ribbon(order), 'Locked');
  assert.throws(() => models['purchase.order'].form.buttons.find((b) => b.label === 'Cancel').run(db, order), /not available|unlock/);
  // A buyer can neither edit the locked header nor unlock it.
  assert.throws(() => sync(base, write(db, 'purchase.order', po, { partner_ref: 'X' })), /locked/);
  assert.throws(() => sync(base, write(db, 'purchase.order', po, { locked: false })), /Only a purchase manager can unlock/);

  db = run(db, 'purchase.order', po, 'Unlock');
  base = db = sync(base, db, ADMIN);
  assert.equal(read(db, 'purchase.order', po).locked, false);
  assert.ok(visible(db, po).includes('Lock'));
  // Unlocked: the header (vendor reference, buyer, terms) is editable, the lines are not.
  assert.deepEqual(models['purchase.order'].form.unlockedFields(read(db, 'purchase.order', po)).includes('partner_ref'), true);
  base = db = sync(base, write(db, 'purchase.order', po, { partner_ref: 'SO-4471-B', priority: '1' }));
  assert.equal(read(db, 'purchase.order', po).partner_ref, 'SO-4471-B');
  order = read(db, 'purchase.order', po);
  assert.throws(() => sync(base, write(db, 'purchase.order', po, { order_line: order.order_line.map((l) => ({ ...l, qty: 99 })) })), /locked/);
  db = run(db, 'purchase.order', po, 'Lock');
  assert.equal(read(db, 'purchase.order', po).locked, true);
});

test('cancelled orders go back to draft and confirm again with a new receipt', () => {
  let { start, db, po } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  db = run(db, 'purchase.order', po, 'Cancel');
  assert.equal(read(db, 'purchase.order', po).state, 'cancel');
  assert.ok(visible(db, po).includes('Set to Draft'));
  const base = sync(start, db, ADMIN);
  db = asClerk(() => run(base, 'purchase.order', po, 'Set to Draft'));
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).state, 'draft');
  db = run(db, 'purchase.order', po, 'Confirm Order');
  assert.deepEqual(receipts(db, po).map((p) => p.state).sort(), ['cancel', 'ready']);
});

test('acknowledge, buyer, priority and vendor reference search', () => {
  let { start, db, po } = setup();
  const employee = create(db, 'hr.employee', { name: 'Buyer One', user_login: 'clerk' });
  db = employee.db;
  const mine = asClerk(() => create(db, 'purchase.order', { partner_id: 2, priority: '1' }));
  assert.equal(read(mine.db, 'purchase.order', mine.id).user_id, employee.id, 'the buyer defaults to the signed-in user');
  const filters = models['purchase.order'].filters.flat();
  assert.ok(asClerk(() => filters.find((f) => f.id === 'my_purchases').fn(read(mine.db, 'purchase.order', mine.id), mine.db)));
  assert.ok(filters.find((f) => f.id === 'starred').fn(read(mine.db, 'purchase.order', mine.id)));
  assert.ok(models['purchase.order'].groupBys.includes('user_id'));
  db = mine.db;
  assert.ok(matches(db, 'purchase.order', read(db, 'purchase.order', po), ['4471']), 'the vendor reference is searchable');
  assert.equal(duplicateValues('purchase.order', read(db, 'purchase.order', po), db).partner_ref, undefined, 'a copy does not keep the vendor reference');
  assert.ok(!visible(db, po).includes('Acknowledge'));
  db = run(db, 'purchase.order', po, 'Confirm Order');
  assert.ok(visible(db, po).includes('Acknowledge'));
  const base = sync(start, db, ADMIN);
  db = sync(base, asClerk(() => run(base, 'purchase.order', po, 'Acknowledge')));
  assert.equal(read(db, 'purchase.order', po).acknowledged, true);
  assert.ok(!visible(db, po).includes('Acknowledge'));
});

test('only administrators change the purchase approval and lock settings', () => {
  const db = seed();
  const company = search(db, 'res.company')[0];
  assert.throws(() => sync(db, write(db, 'res.company', company.id, { po_double_validation: 'two_step' })), /Only administrators can change/);
  assert.equal(read(sync(db, write(db, 'res.company', company.id, { po_lock: 'lock' }), ADMIN), 'res.company', company.id).po_lock, 'lock');
  assert.throws(() => write(db, 'res.company', company.id, { po_double_validation_amount: -1 }), /zero or more/);
  assert.throws(() => write(db, 'res.company', company.id, { po_lock: 'never' }), /valid purchase order modification/);
});

// Review fixes (PR #410): what the server enforces on purchase orders that arrive through sync.
const strip = (db, id, vals) => ({ ...db, records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((r) => (r.id === id ? { ...r, ...vals } : r)) } });

test('sync: a confirmation must carry its order date and, when the company locks orders, the lock', () => {
  let { start, db, po } = setup({ po_lock: 'lock' });
  const base = sync(start, db, ADMIN);
  const confirmed = asClerk(() => run(base, 'purchase.order', po, 'Confirm Order'));
  assert.ok(read(confirmed, 'purchase.order', po).date_approve);
  assert.throws(() => sync(base, strip(confirmed, po, { date_approve: null })), /order date is set when the purchase order is confirmed/);
  assert.throws(() => sync(base, strip(confirmed, po, { locked: false })), /locks purchase orders when they are confirmed/);
  assert.throws(() => sync(base, strip(confirmed, po, { date_approve: null, locked: false }), ADMIN), /order date is set/);
  db = sync(base, confirmed);
  assert.equal(read(db, 'purchase.order', po).locked, true);
  // The date stays what the confirmation wrote: a buyer cannot rewrite it later.
  assert.throws(() => sync(db, strip(db, po, { date_approve: '2020-01-01T00:00:00.000Z' })), /order date is set/);
});

test('sync: a buyer cannot cancel or reopen a locked order; receipts and acknowledgement still go through', () => {
  let { start, db, po } = setup({ po_lock: 'lock' });
  let base = sync(start, db, ADMIN);
  base = db = sync(base, run(base, 'purchase.order', po, 'Confirm Order'), ADMIN);
  assert.throws(() => sync(base, strip(db, po, { state: 'cancel' })), /Unable to cancel purchase order\(s\): P\d+\. You must first unlock them\./);
  assert.throws(() => sync(base, strip(db, po, { state: 'draft' })), /Locked Purchase Orders cannot be modified/);
  db = asClerk(() => run(db, 'purchase.order', po, 'Acknowledge'));
  base = db = sync(base, db);
  const picking = receipts(db, po)[0];
  db = run(db, 'stock.picking', picking.id, 'Validate');
  base = db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_delivered, 10);
  db = run(db, 'purchase.order', po, 'Create Bill');
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', po).order_line[0].qty_invoiced, 10);
  assert.equal(read(db, 'purchase.order', po).state, 'purchase');
});

test('sync: a buyer cannot replace the vendor of a confirmed order, locked or not', () => {
  for (const settings of [{}, { po_lock: 'lock' }]) {
    let { start, db, po } = setup(settings);
    let base = sync(start, db, ADMIN);
    base = db = sync(base, run(base, 'purchase.order', po, 'Confirm Order'), ADMIN);
    assert.equal(models['purchase.order'].fields.partner_id.readonly(read(db, 'purchase.order', po)), true);
    assert.throws(() => sync(base, strip(db, po, { partner_id: 4 })), /vendor of a confirmed or cancelled purchase order cannot change/);
    assert.equal(read(sync(base, strip(db, po, { partner_id: 4 }), ADMIN), 'purchase.order', po).partner_id, 4, 'an administrator may correct it');
  }
});

test('sync: a manager approval made before a buyer changed the lines is refused, not merged', () => {
  let { start, db, po } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const base = sync(start, db, ADMIN);
  const waiting = sync(base, asClerk(() => run(base, 'purchase.order', po, 'Confirm Order')));
  // The manager opens the waiting order and approves it; meanwhile the buyer raises the quantity.
  const approved = run(waiting, 'purchase.order', po, 'Approve Order');
  const order = read(waiting, 'purchase.order', po);
  const edited = sync(waiting, write(waiting, 'purchase.order', po, { order_line: order.order_line.map((l) => ({ ...l, qty: 50 })) }));
  assert.throws(() => applyDiff(edited, diffDb(waiting, approved), ADMIN), /was changed by someone else \(order_line\)/);
  assert.equal(read(edited, 'purchase.order', po).state, 'to approve');
  assert.equal(receipts(edited, po).length, 0);
  // Approving the current order works.
  const after = sync(edited, run(edited, 'purchase.order', po, 'Approve Order'), ADMIN);
  assert.equal(read(after, 'purchase.order', po).state, 'purchase');
  assert.equal(receipts(after, po)[0].move_ids[0].qty, 50);
});

test('sync: the tax snapshot of a confirmed order line cannot change', () => {
  let { start, db, po } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 1000 });
  let base = sync(start, db, ADMIN);
  base = db = sync(base, asClerk(() => run(base, 'purchase.order', po, 'Confirm Order')));
  assert.equal(read(db, 'purchase.order', po).state, 'purchase');
  const lines = read(db, 'purchase.order', po).order_line;
  assert.throws(() => sync(base, strip(db, po, { order_line: lines.map((l) => ({ ...l, tax: 50, tax_type: 'percent' })) })), /taxes of a confirmed or cancelled purchase order cannot change/);
  assert.equal(models['purchase.order'].fields.amount_total.compute(read(db, 'purchase.order', po), db), 400);
});

test('two-step approval: an order whose total cannot be computed waits for a manager', () => {
  const db = write(seed(), 'res.company', 1, { po_double_validation: 'two_step', po_double_validation_amount: 100, currency_id: null });
  const order = { company_id: 1, date_order: '2026-01-01', state: 'draft', order_line: [{ qty: 1, price_unit: 6000, tax: 0 }] };
  assert.equal(models['purchase.order'].fields.amount_total.compute(order, db), null);
  assert.equal(approvalAllowed(db, order, CLERK), false);
  assert.equal(approvalAllowed(db, order, ADMIN), true);
});

test('tender: a buyer choosing an alternative above the amount sends it to approval; the manager approval cancels the others', () => {
  let { start, db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const tender = create(db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: product, product_qty: 10, price_unit: 40 }] });
  db = run(tender.db, 'purchase.requisition', tender.id, 'Confirm');
  const a = newQuotationFromRequisition(db, tender.id, { partnerId: 2 });
  const b = newQuotationFromRequisition(a.db, tender.id, { partnerId: 4 });
  const base = sync(start, b.db, ADMIN);
  db = asClerk(() => run(base, 'purchase.order', a.id, 'Choose Alternative'));
  assert.equal(read(db, 'purchase.order', a.id).state, 'to approve');
  assert.equal(read(db, 'purchase.order', b.id).state, 'draft', 'the alternative stays open until approval');
  assert.equal(receipts(db, a.id).length, 0);
  const waiting = sync(base, db);
  const approved = sync(waiting, run(waiting, 'purchase.order', a.id, 'Approve Order'), ADMIN);
  assert.equal(read(approved, 'purchase.order', a.id).state, 'purchase');
  assert.equal(read(approved, 'purchase.order', b.id).state, 'cancel');
  assert.equal(receipts(approved, a.id).length, 1);
  // Under the amount the buyer's choice confirms at once, as before.
  const cheap = setup({ po_double_validation: 'two_step', po_double_validation_amount: 5000 });
  const t2 = create(cheap.db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: cheap.product, product_qty: 10, price_unit: 40 }] });
  let db2 = run(t2.db, 'purchase.requisition', t2.id, 'Confirm');
  const c = newQuotationFromRequisition(db2, t2.id, { partnerId: 2 });
  const d = newQuotationFromRequisition(c.db, t2.id, { partnerId: 4 });
  db2 = asClerk(() => run(d.db, 'purchase.order', c.id, 'Choose Alternative'));
  assert.equal(read(db2, 'purchase.order', c.id).state, 'purchase');
  assert.equal(read(db2, 'purchase.order', d.id).state, 'cancel');
});

test('blanket orders: a quotation waiting for approval blocks closing, and expiry cancels it', () => {
  let { db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 1 });
  const blanket = create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, date_start: '2026-01-01', date_end: '2026-01-31', line_ids: [{ product_id: product, product_qty: 20, price_unit: 40 }] });
  db = run(blanket.db, 'purchase.requisition', blanket.id, 'Confirm');
  const q = newQuotationFromRequisition(db, blanket.id);
  db = asClerk(() => run(q.db, 'purchase.order', q.id, 'Confirm Order'));
  assert.equal(read(db, 'purchase.order', q.id).state, 'to approve');
  assert.throws(() => closeRequisition(db, blanket.id), /Resolve draft quotations/);
  const expired = blanketExpiryCheck(db, '2026-02-01');
  assert.equal(read(expired, 'purchase.order', q.id).state, 'cancel');
  assert.equal(read(expired, 'purchase.requisition', blanket.id).state, 'done');
});

test('sync: payment terms and fiscal position stay editable on a confirmed order until it is fully billed', () => {
  let { start, db, po } = setup();
  let base = sync(start, db, ADMIN);
  base = db = sync(base, run(base, 'purchase.order', po, 'Confirm Order'), ADMIN);
  base = db = sync(base, write(db, 'purchase.order', po, { payment_term_id: 2 }));
  assert.equal(read(db, 'purchase.order', po).payment_term_id, 2);
  db = run(db, 'stock.picking', receipts(db, po)[0].id, 'Validate');
  db = run(db, 'purchase.order', po, 'Create Bill');
  base = db = sync(base, db, ADMIN);
  assert.equal(models['purchase.order'].fields.invoice_status.compute(read(db, 'purchase.order', po), db), 'invoiced');
  assert.ok(!models['purchase.order'].form.unlockedFields(read(db, 'purchase.order', po), db).includes('payment_term_id'));
  assert.throws(() => sync(base, write(db, 'purchase.order', po, { payment_term_id: 3 })), /locked/);
  assert.throws(() => sync(base, write(db, 'purchase.order', po, { fiscal_position_id: null, payment_term_id: 1 })), /locked/);
});

test('Set to Draft keeps the order date and acknowledgement, as Odoo 20 button_draft does; reconfirming writes a new date', () => {
  let { db, po } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  db = run(db, 'purchase.order', po, 'Acknowledge');
  db = strip(db, po, { date_approve: '2026-01-01T00:00:00.000Z' });
  db = run(db, 'purchase.order', po, 'Cancel');
  db = run(db, 'purchase.order', po, 'Set to Draft');
  assert.equal(read(db, 'purchase.order', po).date_approve, '2026-01-01T00:00:00.000Z');
  assert.equal(read(db, 'purchase.order', po).acknowledged, true);
  // The reopened quotation does not show the previous confirmation (Odoo's form hides both outside confirmed orders).
  const { date_approve: dateField, acknowledged: ackField } = models['purchase.order'].fields;
  assert.equal(dateField.hideWhen(read(db, 'purchase.order', po)), true);
  assert.equal(ackField.hideWhen(read(db, 'purchase.order', po)), true);
  db = write(db, 'purchase.order', po, { order_line: read(db, 'purchase.order', po).order_line.map((l) => ({ ...l, qty: 12 })) });
  db = run(db, 'purchase.order', po, 'Confirm Order');
  assert.notEqual(read(db, 'purchase.order', po).date_approve, '2026-01-01T00:00:00.000Z');
  assert.equal(dateField.hideWhen(read(db, 'purchase.order', po)), false);
  assert.equal(ackField.hideWhen(read(db, 'purchase.order', po)), false);
  // Odoo 20 keeps the acknowledgement on reconfirmation (only action_acknowledge writes it), so Acknowledge stays hidden.
  assert.equal(read(db, 'purchase.order', po).acknowledged, true);
  assert.ok(!visible(db, po).includes('Acknowledge'));
});

test('Create Bill copies the vendor reference when the order is not in the active company', () => {
  let { db, po } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  db = run(db, 'stock.picking', receipts(db, po)[0].id, 'Validate');
  setActiveCompany(99);
  try {
    db = run(db, 'purchase.order', po, 'Create Bill');
  } finally { setActiveCompany(null); }
  const bill = (db.records['account.move'] ?? []).find((m) => m.purchase_id === po && m.move_type === 'in_invoice');
  assert.equal(bill.company_id, 1);
  assert.equal(bill.ref, 'SO-4471');
});

// Review fixes, round 2 (PR #410).
const agreementWith = (db, product, vals) => {
  const out = create(db, 'purchase.requisition', { line_ids: [{ product_id: product, product_qty: 20, price_unit: 40 }], ...vals });
  return { db: run(out.db, 'purchase.requisition', out.id, 'Confirm'), id: out.id };
};
const ordered = (db, id) => read(db, 'purchase.requisition', id).line_ids.map((l) => l.qty_ordered ?? 0);

test('sync: a manager approval is refused when the buyer linked, moved or removed the agreement since', () => {
  let { start, db, po, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const a = agreementWith(db, product, { type: 'blanket', vendor_id: 2 });
  const b = agreementWith(a.db, product, { type: 'blanket', vendor_id: 2 });
  const q = newQuotationFromRequisition(b.db, a.id);
  const base = sync(start, q.db, ADMIN);
  // An order without agreement: the buyer links one while the manager approves the old copy.
  let waiting = sync(base, asClerk(() => run(base, 'purchase.order', po, 'Confirm Order')));
  let approved = run(waiting, 'purchase.order', po, 'Approve Order');
  let edited = sync(waiting, write(waiting, 'purchase.order', po, { requisition_id: a.id }));
  assert.throws(() => applyDiff(edited, diffDb(waiting, approved), ADMIN), /was changed by someone else \(requisition_id\)/);
  assert.equal(read(edited, 'purchase.order', po).state, 'to approve');
  // An order on agreement A moved to B (or taken off it): the stale approval and its update of A are both refused.
  waiting = sync(base, asClerk(() => run(base, 'purchase.order', q.id, 'Confirm Order')));
  assert.equal(read(waiting, 'purchase.order', q.id).state, 'to approve');
  approved = run(waiting, 'purchase.order', q.id, 'Approve Order');
  assert.deepEqual(ordered(approved, a.id), [20], 'the approval updates the agreement it was checked against');
  for (const requisition_id of [b.id, null]) {
    edited = sync(waiting, write(waiting, 'purchase.order', q.id, { requisition_id }));
    assert.throws(() => applyDiff(edited, diffDb(waiting, approved), ADMIN), /was changed by someone else \(requisition_id\)/);
    assert.equal(read(edited, 'purchase.order', q.id).state, 'to approve');
    assert.deepEqual(ordered(edited, a.id), [0]);
    assert.equal(receipts(edited, q.id).length, 0);
  }
  // Approving the current order works.
  const after = sync(edited, run(edited, 'purchase.order', q.id, 'Approve Order'), ADMIN);
  assert.equal(read(after, 'purchase.order', q.id).state, 'purchase');
});

test('tender: a pending choice moved to another agreement, or cancelled and reset, cancels no other quotation', () => {
  let { start, db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const t = agreementWith(db, product, { type: 'tender' });
  const k = agreementWith(t.db, product, { type: 'blanket', vendor_id: 2 });
  const a = newQuotationFromRequisition(k.db, t.id, { partnerId: 2 });
  const b = newQuotationFromRequisition(a.db, t.id, { partnerId: 4 });
  const kq = newQuotationFromRequisition(b.db, k.id);
  const base = sync(start, kq.db, ADMIN);
  db = asClerk(() => run(base, 'purchase.order', a.id, 'Choose Alternative'));
  assert.equal(read(db, 'purchase.order', a.id).alternative_chosen, t.id, 'the choice records the call for tenders');
  const chosen = sync(base, db);
  // The buyer moves the pending quotation to the blanket order: the choice is dropped.
  const moved = sync(chosen, write(chosen, 'purchase.order', a.id, { requisition_id: k.id }));
  assert.equal(read(moved, 'purchase.order', a.id).alternative_chosen ?? null, null);
  // Even a stored stale choice (an older client) does not count for another agreement.
  for (const start2 of [moved, strip(moved, a.id, { alternative_chosen: t.id })]) {
    const approved = sync(start2, run(start2, 'purchase.order', a.id, 'Approve Order'), ADMIN);
    assert.equal(read(approved, 'purchase.order', a.id).state, 'purchase');
    assert.equal(read(approved, 'purchase.order', kq.id).state, 'draft', "the blanket order's other quotation stays open");
    assert.equal(read(approved, 'purchase.order', b.id).state, 'draft');
    assert.equal(read(approved, 'purchase.order', a.id).alternative_chosen ?? null, null);
  }
  // Cancel and Set to Draft drop the choice; an ordinary confirmation afterwards is approved as a plain quotation.
  db = asClerk(() => run(chosen, 'purchase.order', a.id, 'Cancel'));
  assert.equal(read(db, 'purchase.order', a.id).alternative_chosen ?? null, null);
  db = asClerk(() => run(db, 'purchase.order', a.id, 'Set to Draft'));
  db = asClerk(() => run(db, 'purchase.order', a.id, 'Confirm Order'));
  const waiting = sync(chosen, db);
  assert.equal(read(waiting, 'purchase.order', a.id).state, 'to approve');
  const approved = sync(waiting, run(waiting, 'purchase.order', a.id, 'Approve Order'), ADMIN);
  assert.equal(read(approved, 'purchase.order', a.id).state, 'purchase');
  assert.equal(read(approved, 'purchase.order', b.id).state, 'draft');
});

test('tender: choosing a winner also cancels alternatives waiting for approval', () => {
  let { start, db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const t = agreementWith(db, product, { type: 'tender' });
  const a = newQuotationFromRequisition(t.db, t.id, { partnerId: 2 });
  const b = newQuotationFromRequisition(a.db, t.id, { partnerId: 4 });
  const c = newQuotationFromRequisition(b.db, t.id, { partnerId: 2 });
  const base = sync(start, c.db, ADMIN);
  // A is chosen and B submitted for approval: approving A cancels B (and the draft C).
  db = asClerk(() => run(base, 'purchase.order', a.id, 'Choose Alternative'));
  db = asClerk(() => run(db, 'purchase.order', b.id, 'Confirm Order'));
  const waiting = sync(base, db);
  assert.deepEqual([a.id, b.id].map((id) => read(waiting, 'purchase.order', id).state), ['to approve', 'to approve']);
  const approved = sync(waiting, run(waiting, 'purchase.order', a.id, 'Approve Order'), ADMIN);
  assert.deepEqual([a.id, b.id, c.id].map((id) => read(approved, 'purchase.order', id).state), ['purchase', 'cancel', 'cancel']);
  assert.ok(!search(approved, 'purchase.order').some((p) => p.state === 'to approve'), 'nothing is left in the approval queue');
  // B waits for approval and a manager chooses A at once: B is cancelled too.
  db = asClerk(() => run(base, 'purchase.order', b.id, 'Confirm Order'));
  const pending = sync(base, db);
  const picked = sync(pending, run(pending, 'purchase.order', a.id, 'Choose Alternative'), ADMIN);
  assert.deepEqual([a.id, b.id, c.id].map((id) => read(picked, 'purchase.order', id).state), ['purchase', 'cancel', 'cancel']);
});

test('sync: an order created already confirmed must carry its order date and the required lock', () => {
  const { start, db, product } = setup({ po_lock: 'lock' });
  const base = sync(start, db, ADMIN);
  const fresh = create(base, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product, qty: 2, price_unit: 40, tax: 0 }] });
  const confirmedNew = asClerk(() => run(fresh.db, 'purchase.order', fresh.id, 'Confirm Order'));
  assert.ok(read(confirmedNew, 'purchase.order', fresh.id).date_approve);
  assert.equal(read(confirmedNew, 'purchase.order', fresh.id).locked, true);
  assert.throws(() => sync(base, strip(confirmedNew, fresh.id, { date_approve: null })), /order date is set when the purchase order is confirmed/);
  assert.throws(() => sync(base, strip(confirmedNew, fresh.id, { date_approve: null }), ADMIN), /order date is set/);
  assert.throws(() => sync(base, strip(confirmedNew, fresh.id, { locked: false })), /locks purchase orders when they are confirmed/);
  // Created and confirmed in one save, with both fields: accepted.
  const out = sync(base, confirmedNew);
  assert.equal(read(out, 'purchase.order', fresh.id).state, 'purchase');
  assert.equal(read(out, 'purchase.order', fresh.id).locked, true);
  assert.equal(receipts(out, fresh.id).length, 1);
});

// Review fixes, round 3 (PR #410).
test('sync: a tender award is refused when a pending quotation it cancels was moved to another agreement since', () => {
  let { start, db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const t = agreementWith(db, product, { type: 'tender' });
  const t2 = agreementWith(t.db, product, { type: 'tender' });
  const a = newQuotationFromRequisition(t2.db, t.id, { partnerId: 2 });
  const b = newQuotationFromRequisition(a.db, t.id, { partnerId: 4 });
  const base = sync(start, b.db, ADMIN);
  // B waits for approval as an ordinary quotation; a buyer then moves it to the other call for tenders.
  const pending = sync(base, asClerk(() => run(base, 'purchase.order', b.id, 'Confirm Order')));
  const moved = sync(pending, write(pending, 'purchase.order', b.id, { requisition_id: t2.id }));
  const awards = [
    // Deferred: A was chosen by a buyer and the manager approves it from a copy taken before the move.
    ['Approve Order', sync(pending, asClerk(() => run(pending, 'purchase.order', a.id, 'Choose Alternative')))],
    // Immediate: the manager chooses A from a copy taken before the move.
    ['Choose Alternative', pending],
  ];
  for (const [label, from] of awards) {
    const current = from === pending ? moved : sync(moved, asClerk(() => run(moved, 'purchase.order', a.id, 'Choose Alternative')));
    assert.throws(() => applyDiff(current, diffDb(from, run(from, 'purchase.order', a.id, label)), ADMIN), /was changed by someone else \(requisition_id\)/);
    assert.equal(read(current, 'purchase.order', b.id).state, 'to approve');
    // Retried on current data, the award leaves the moved quotation alone.
    const retried = sync(current, run(current, 'purchase.order', a.id, label), ADMIN);
    assert.equal(read(retried, 'purchase.order', a.id).state, 'purchase');
    assert.equal(read(retried, 'purchase.order', b.id).state, 'to approve');
    assert.equal(read(retried, 'purchase.order', b.id).requisition_id, t2.id);
  }
});

test('sync: a stale tender choice is refused, and a merged one never outlives its agreement', () => {
  let { start, db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const t = agreementWith(db, product, { type: 'tender' });
  const t2 = agreementWith(t.db, product, { type: 'tender' });
  const a = newQuotationFromRequisition(t2.db, t.id, { partnerId: 2 });
  const b = newQuotationFromRequisition(a.db, t.id, { partnerId: 4 });
  const base = sync(start, b.db, ADMIN);
  // One buyer chooses A on the call for tenders while another moves A to the other one.
  const choice = diffDb(base, asClerk(() => run(base, 'purchase.order', a.id, 'Choose Alternative')));
  const moved = sync(base, write(base, 'purchase.order', a.id, { requisition_id: t2.id }));
  assert.throws(() => applyDiff(moved, choice, CLERK), /was changed by someone else \(requisition_id\)/);
  // A client that does not pin the agreement: the server merges the move and the choice, and drops the choice.
  const unpinned = { ...choice, bases: { ...choice.bases, 'purchase.order': { ...choice.bases['purchase.order'], [a.id]: { ...choice.bases['purchase.order'][a.id] } } } };
  delete unpinned.bases['purchase.order'][a.id].requisition_id;
  let merged = applyDiff(moved, unpinned, CLERK);
  assert.deepEqual([read(merged, 'purchase.order', a.id).state, read(merged, 'purchase.order', a.id).requisition_id], ['to approve', t2.id]);
  assert.equal(read(merged, 'purchase.order', a.id).alternative_chosen ?? null, null);
  // Moved back to the first call for tenders, A is approved as an ordinary quotation: B stays open.
  merged = sync(merged, write(merged, 'purchase.order', a.id, { requisition_id: t.id }));
  const approved = sync(merged, run(merged, 'purchase.order', a.id, 'Approve Order'), ADMIN);
  assert.equal(read(approved, 'purchase.order', a.id).state, 'purchase');
  assert.equal(read(approved, 'purchase.order', b.id).state, 'draft');
});

test('sync: a synced update that drops the agreement by omitting it also drops the tender choice', () => {
  let { start, db, product } = setup({ po_double_validation: 'two_step', po_double_validation_amount: 300 });
  const t = agreementWith(db, product, { type: 'tender' });
  const a = newQuotationFromRequisition(t.db, t.id, { partnerId: 2 });
  const b = newQuotationFromRequisition(a.db, t.id, { partnerId: 4 });
  let base = sync(start, b.db, ADMIN);
  base = sync(base, asClerk(() => run(base, 'purchase.order', a.id, 'Choose Alternative')));
  assert.deepEqual([read(base, 'purchase.order', a.id).state, read(base, 'purchase.order', a.id).alternative_chosen], ['to approve', t.id]);
  // A client sends the whole quotation back without its agreement: sync reads that omission as removing the field.
  const diff = diffDb(base, write(base, 'purchase.order', a.id, { priority: '1' }));
  const upsert = { ...diff.upserts['purchase.order'].find((r) => r.id === a.id) };
  delete upsert.requisition_id;
  const unlinked = applyDiff(base, {
    ...diff,
    upserts: { ...diff.upserts, 'purchase.order': [upsert] },
    bases: { ...diff.bases, 'purchase.order': { [a.id]: { ...diff.bases['purchase.order'][a.id], requisition_id: t.id } } },
  }, CLERK);
  assert.equal(read(unlinked, 'purchase.order', a.id).requisition_id ?? null, null);
  assert.equal(read(unlinked, 'purchase.order', a.id).alternative_chosen ?? null, null, 'the choice goes with the agreement');
  // Linked back to the same call for tenders, A is approved as an ordinary quotation: B stays open.
  const relinked = sync(unlinked, write(unlinked, 'purchase.order', a.id, { requisition_id: t.id }));
  assert.equal(read(relinked, 'purchase.order', a.id).alternative_chosen ?? null, null);
  const approved = sync(relinked, run(relinked, 'purchase.order', a.id, 'Approve Order'), ADMIN);
  assert.equal(read(approved, 'purchase.order', a.id).state, 'purchase');
  assert.equal(read(approved, 'purchase.order', b.id).state, 'draft');
});
