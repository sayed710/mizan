import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { matchBill } from './models/billcontrol.js';
import { amounts } from './models/common.js';

const USER = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const sync = (base, next) => applyDiff(base, diffDb(base, next), USER);
const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const order = (db, id) => read(db, 'purchase.order', id);
const bill = (db, id) => read(db, 'account.move', id);
const press = (db, model, id, label, ...rest) => sync(db, button(model, label).run(db, read(db, model, id), ...rest).db);
const link = (db, id, values) => press(db, 'account.move', id, 'Add to Purchase Order', values);

function setup(type = 'service') {
  const p = create(seed(), 'product', { name: 'Consulting', type, cost: 100, purchase_method: 'purchase' });
  const po = create(p.db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: p.id, qty: 10, price_unit: 100, tax: 0 }] });
  return { db: press(po.db, 'purchase.order', po.id, 'Confirm Order'), product: p.id, po: po.id };
}
const newBill = (db, lines, vals = {}) => create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, company_id: 1, invoice_date: '2026-12-10', invoice_line_ids: lines, ...vals });
const lastBill = (db, po) => search(db, 'account.move').filter((m) => m.purchase_id === po).sort((a, b) => b.id - a.id)[0];

test('a vendor advance becomes a down payment line and comes off the final bill on the same account', () => {
  const s = setup();
  const account = search(s.db, 'account.account').find((a) => a.account_type === 'asset_prepayments' || a.account_type === 'asset_current');
  const advance = newBill(s.db, [{ name: 'Advance 30%', qty: 1, price_unit: 300, tax: 0, account_id: account.id }], { ref: 'ADV-1' });
  let db = link(advance.db, advance.id, { mode: 'downpayment', purchase_order_id: s.po });
  const [section, dp] = order(db, s.po).order_line.slice(1);
  assert.equal(section.display_type, 'line_section');
  assert.deepEqual([dp.qty, dp.qty_invoiced, dp.price_unit, dp.product_id ?? null], [0, 1, 300, null]);
  assert.equal(order(db, s.po).amount_total, 1000);
  db = press(db, 'account.move', advance.id, 'Confirm');
  db = press(db, 'purchase.order', s.po, 'Create Bill');
  const final = lastBill(db, s.po);
  assert.equal(amounts(final.invoice_line_ids).total, 700);
  const deduction = final.invoice_line_ids.find((l) => l.is_downpayment);
  assert.deepEqual([deduction.qty, deduction.account_id], [-1, account.id]);
  db = press(db, 'account.move', final.id, 'Confirm');
  assert.equal(order(db, s.po).order_line.find((l) => l.id === dp.id).qty_invoiced, 0);
  assert.equal(order(db, s.po).invoice_status, 'invoiced');
});

test('a partial bill smaller than the advance is deducted down to zero and can be posted, the rest later', () => {
  const s = setup();
  let db = write(s.db, 'product', s.product, { purchase_method: 'receive' });
  const advance = newBill(db, [{ name: 'Advance', qty: 1, price_unit: 300, tax: 0 }]);
  db = press(link(advance.db, advance.id, { mode: 'downpayment', purchase_order_id: s.po }), 'account.move', advance.id, 'Confirm');
  const receive = (n) => { db = write(db, 'purchase.order', s.po, { order_line: order(db, s.po).order_line.map((l, i) => (i ? l : { ...l, qty_delivered: n })) }); };
  receive(1);
  db = press(db, 'purchase.order', s.po, 'Create Bill');
  const first = lastBill(db, s.po);
  assert.equal(amounts(first.invoice_line_ids).total, 0);
  db = press(db, 'account.move', first.id, 'Confirm');
  assert.equal(bill(db, first.id).state, 'posted');
  receive(10);
  db = press(db, 'purchase.order', s.po, 'Create Bill');
  assert.equal(amounts(lastBill(db, s.po).invoice_line_ids).total, 700);
});

test('cancelling the advance gives its deduction back', () => {
  const s = setup();
  const advance = newBill(s.db, [{ name: 'Advance', qty: 1, price_unit: 300, tax: 0 }]);
  const db = write(link(advance.db, advance.id, { mode: 'downpayment', purchase_order_id: s.po }), 'account.move', advance.id, { state: 'cancel' });
  assert.equal(amounts(lastBill(press(db, 'purchase.order', s.po, 'Create Bill'), s.po).invoice_line_ids).total, 1000);
});

test('matching links the bill lines to the order lines of the same product', () => {
  const s = setup();
  const b = newBill(s.db, [{ product_id: s.product, name: 'Work', qty: 4, price_unit: 100, tax: 0 }]);
  const db = link(b.db, b.id, { mode: 'match', purchase_order_id: s.po });
  assert.equal(bill(db, b.id).invoice_line_ids[0].purchase_line_id, order(db, s.po).order_line[0].id);
  assert.equal(order(db, s.po).order_line[0].qty_invoiced, 4);
  assert.equal(button('account.move', 'Add to Purchase Order').when(bill(db, b.id), db), false);
  const other = create(s.db, 'product', { name: 'Other', type: 'service' });
  const c = newBill(other.db, [{ product_id: other.id, qty: 1, price_unit: 5, tax: 0 }]);
  assert.throws(() => link(c.db, c.id, { mode: 'match', purchase_order_id: s.po }), /No line of the purchase order/);
});

test('bill lines make a new confirmed order when none is chosen', () => {
  const s = setup('goods');
  const b = newBill(s.db, [{ product_id: s.product, name: 'Lamp', qty: 3, price_unit: 90, tax: 0 }]);
  const db = link(b.db, b.id, { mode: 'add', purchase_order_id: null });
  const made = order(db, bill(db, b.id).purchase_id);
  assert.deepEqual([made.state, made.partner_id, made.order_line[0].qty, made.order_line[0].price_unit, made.order_line[0].qty_invoiced], ['purchase', 2, 3, 90, 3]);
  assert.equal(search(db, 'stock.picking').filter((p) => p.purchase_id === made.id).length, 1);
});

test('goods added to a confirmed order get their own receipt, filled on the added line', () => {
  const s = setup('goods');
  const b = newBill(s.db, [{ product_id: s.product, name: 'Lamp', qty: 10, price_unit: 100, tax: 0 }]);
  let db = link(b.db, b.id, { mode: 'add', purchase_order_id: s.po });
  const pickings = search(db, 'stock.picking').filter((p) => p.purchase_id === s.po);
  assert.equal(pickings.length, 2);
  const extra = pickings.sort((x, y) => y.id - x.id)[0];
  assert.deepEqual(extra.move_ids.map((m) => [m.qty, m.so_line]), [[10, 1]]);
  db = press(db, 'stock.picking', extra.id, 'Validate');
  assert.deepEqual(order(db, s.po).order_line.map((l) => Number(l.qty_delivered) || 0), [0, 10]);
});

test('an advance in another currency is converted to the order currency', () => {
  const cur = create(seed(), 'res.currency', { name: 'XTA', symbol: 'X', rounding: 0.01, rate_ids: [{ date: '2025-01-01', rate: 0.5 }] });
  const b = newBill(cur.db, [{ name: 'Advance', qty: 1, price_unit: 100, tax: 0 }], { currency_id: cur.id });
  const po = create(b.db, 'purchase.order', { partner_id: 2, order_line: [] });
  const db = link(po.db, b.id, { mode: 'downpayment', purchase_order_id: po.id });
  assert.equal(order(db, po.id).order_line.at(-1).price_unit, 200);
});

test('refused: other vendor, other company, locked order, stored product, posted bill, quantity on a down payment line', () => {
  const s = setup();
  const advance = newBill(s.db, [{ name: 'Advance', qty: 1, price_unit: 300, tax: 0 }]);
  const values = { mode: 'downpayment', purchase_order_id: s.po };
  assert.throws(() => link(write(advance.db, 'account.move', advance.id, { partner_id: 3 }), advance.id, values), /bill vendor and company/);
  assert.throws(() => link(write(advance.db, 'purchase.order', s.po, { locked: true }), advance.id, values), /Unlock/);
  const goods = create(s.db, 'product', { name: 'Lamp', type: 'goods' });
  const stored = newBill(goods.db, [{ product_id: goods.id, qty: 1, price_unit: 300, tax: 0 }]);
  assert.throws(() => link(stored.db, stored.id, values), /stored product/);
  const posted = press(advance.db, 'account.move', advance.id, 'Confirm');
  assert.throws(() => link(posted, advance.id, values), /not available/);
  const linked = link(advance.db, advance.id, values);
  assert.throws(() => write(linked, 'purchase.order', s.po, { order_line: order(linked, s.po).order_line.map((l) => (l.is_downpayment && !l.display_type ? { ...l, qty: 2 } : l)) }), /down payment line/);
});

test('a tax-included advance is deducted for exactly what it charged', () => {
  const s = setup();
  const tax = create(s.db, 'account.tax', { name: '20% incl', amount: 20, amount_type: 'percent', type_tax_use: 'purchase', price_include_override: 'tax_included', company_id: 1 });
  const b = newBill(tax.db, [{ name: 'Advance', qty: 1, price_unit: 300 }]);
  const line = models['account.move'].fields.invoice_line_ids.onchange({ ...bill(b.db, b.id).invoice_line_ids[0], tax_ids: [tax.id] }, 'tax_ids', b.db, bill(b.db, b.id));
  let db = write(b.db, 'account.move', b.id, { invoice_line_ids: [line] });
  assert.equal(amounts(bill(db, b.id).invoice_line_ids).total, 300);
  db = press(link(db, b.id, { mode: 'downpayment', purchase_order_id: s.po }), 'purchase.order', s.po, 'Create Bill');
  assert.equal(amounts(lastBill(db, s.po).invoice_line_ids.filter((l) => l.is_downpayment)).total, -300);
});

test('lines appended to a confirmed order without the bill behind them, or with another price, are refused', () => {
  const s = setup();
  const b = newBill(s.db, [{ product_id: s.product, name: 'Work', qty: 2, price_unit: 80, tax: 0 }]);
  const linked = button('account.move', 'Add to Purchase Order').run(b.db, bill(b.db, b.id), { mode: 'add', purchase_order_id: s.po }).db;
  const edit = (db, change) => ({ ...db, records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((o) => (o.id === s.po ? { ...o, order_line: change(o.order_line) } : o)) } });
  assert.ok(sync(b.db, linked));
  assert.throws(() => sync(b.db, edit(linked, (lines) => lines.map((l, i) => (i ? { ...l, price_unit: 500 } : l)))), /locked/);
  assert.throws(() => sync(b.db, edit(b.db, (lines) => [...lines, { id: 9999, is_downpayment: true, qty: 0, price_unit: 50 }])), /locked/);
  assert.throws(() => sync(b.db, edit(linked, (lines) => [...lines, { id: 9998, display_type: 'line_note', name: 'x', qty: 0 }])), /locked/);
});

test('a bill in another currency at the order price matches without a price warning', () => {
  const s = setup();
  const cur = create(s.db, 'res.currency', { name: 'XTA', symbol: 'X', rounding: 0.01, rate_ids: [{ date: '2025-01-01', rate: 0.5 }] });
  const b = newBill(cur.db, [{ product_id: s.product, name: 'Work', qty: 4, price_unit: 50, tax: 0 }], { currency_id: cur.id });
  const db = link(b.db, b.id, { mode: 'match', purchase_order_id: s.po });
  assert.equal(matchBill(db, b.id)[0].priceDifference, 0);
  assert.deepEqual([bill(db, b.id).currency_id, bill(db, b.id).invoice_currency_rate], [cur.id, 0.5]);
});

test('a bill already on an order asks for that order instead of making another', () => {
  const s = setup();
  const b = newBill(s.db, [{ product_id: s.product, name: 'Work', qty: 4, price_unit: 100, tax: 0 }], { purchase_id: s.po });
  assert.throws(() => link(b.db, b.id, { mode: 'add' }), /already on a purchase order/);
});
