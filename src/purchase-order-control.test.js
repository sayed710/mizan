import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, matches, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { setActor } from './models/actor.js';
import { approvalAllowed, approvalThreshold, lockConfirmedPo } from './models/purchase-order-control.js';
import { duplicateValues } from './duplicate.js';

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
