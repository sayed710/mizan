import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { accrualEntryLines, accrualRows, createAccrualEntry } from './models/purchase-accrual.js';
import { legacySourceAccounts } from './models/analyticplus.js';

const order = (db, id) => read(db, 'purchase.order', id);
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));
const day = (n) => addDays(today(), n);
const balances = (db, moveId) => read(db, 'account.move', moveId).line_ids.map((l) => [l.account_id, l.debit - l.credit]);

function setup(lines = [{}]) {
  let db = seed();
  const add = (model, vals) => { const r = create(db, model, vals); db = r.db; return r.id; };
  const btr = add('account.account', { code: '211500', name: 'Bills to Receive', account_type: 'liability_current' });
  const bnr = add('account.account', { code: '131500', name: 'Billed Not Received', account_type: 'asset_current' });
  db = write(db, 'res.company', 1, { account_bills_to_receive_id: btr, account_billed_not_received_id: bnr });
  const service = add('product', { name: 'Consulting', type: 'service', property_account_expense_id: 25 });
  const po = add('purchase.order', { partner_id: 2, order_line: lines.map((l) => ({ product_id: service, qty: 10, price_unit: 50, tax: 0, ...l, qty_delivered: undefined })) });
  db = run(db, 'purchase.order', po, 'Confirm Order').db;
  db = write(db, 'purchase.order', po, { order_line: order(db, po).order_line.map((l, i) => ({ ...l, qty_delivered: lines[i].qty_delivered ?? 0 })) });
  return { db, btr, bnr, service, po };
}

function bill(db, po, { post = true, price } = {}) {
  const out = run(db, 'purchase.order', po, 'Create Bill');
  const id = Number(out.go.split('/').pop());
  const move = read(out.db, 'account.move', id);
  const next = write(out.db, 'account.move', id, { invoice_date: today(), date: today(), ...(price == null ? {} : { invoice_line_ids: move.invoice_line_ids.map((l) => ({ ...l, price_unit: price })) }) });
  return post ? run(next, 'account.move', id, 'Confirm').db : next;
}

test('a backdated accrual never overlaps a later one, but may end the day the later one starts', () => {
  const { db, po } = setup([{ qty_delivered: 6 }]);
  const later = createAccrualEntry(db, [po], { date: day(-3), reversal_date: day(-2) }).db;
  assert.throws(() => createAccrualEntry(later, [po], { date: day(-4), reversal_date: day(-2) }), /anything to invoice/);
  assert.ok(createAccrualEntry(later, [po], { date: day(-4), reversal_date: day(-3) }).id);
});

test('what an accrual covers is kept on its entry, so an order edit cannot settle or free a line', () => {
  const { db, po } = setup([{ qty_delivered: 6 }]);
  const out = createAccrualEntry(db, [po], { date: today(), reversal_date: day(1) });
  const synced = applyDiff(db, diffDb(db, out.db), { isAdmin: false, author: 'Clerk' });
  assert.deepEqual(read(synced, 'account.move', out.id).accrued_purchase_line_ids, [order(db, po).order_line[0].id]);
  assert.deepEqual(accrualRows(synced, order(synced, po)), []);
  const other = search(db, 'account.move').find((m) => m.state === 'posted').id;
  const edited = structuredClone(db);
  for (const line of edited.records['purchase.order'].find((r) => r.id === po).order_line) line.accrual_move_ids = [other];
  assert.equal(accrualRows(edited, order(edited, po)).length, 1);
});

test('units billed only in draft booked no expense: what arrived of them is a bill to receive', () => {
  const { db, po, btr } = setup([{ qty_delivered: 6 }]);
  const drafted = bill(db, po, { post: false });
  const out = createAccrualEntry(drafted, [po], { date: today(), reversal_date: day(1) });
  assert.deepEqual(balances(out.db, out.id), [[25, 300], [btr, -300]]);
});

test('only a confirmed order takes a manual accrual', () => {
  const { db, service, btr } = setup();
  const rfq = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: service, qty: 1, price_unit: 10, tax: 0 }] });
  assert.throws(() => createAccrualEntry(rfq.db, [rfq.id], { date: today(), reversal_date: day(1), amount: 40, account_id: btr }), /Only a confirmed purchase order/);
});

test('opposite accruals of one order on one account keep the amount of each project', () => {
  const made = setup();
  const plan = search(made.db, 'account.analytic.plan')[0].id;
  const a = create(made.db, 'account.analytic.account', { name: 'A', plan_id: plan });
  const b = create(a.db, 'account.analytic.account', { name: 'B', plan_id: plan });
  // Line A is billed and not received; line B, added after the bill, is received and not billed.
  let db = write(b.db, 'purchase.order', made.po, { order_line: order(b.db, made.po).order_line.map((l) => ({ ...l, analytic_distribution: { [a.id]: 100 } })) });
  db = bill(db, made.po);
  db = write(db, 'purchase.order', made.po, { order_line: [...order(db, made.po).order_line, { product_id: made.service, qty: 4, price_unit: 50, tax: 0, qty_delivered: 4, analytic_distribution: { [b.id]: 100 } }] });
  const { lines } = accrualEntryLines(db, [order(db, made.po)], { date: today(), account_id: made.btr });
  const perProject = (id) => lines.reduce((s, l) => s + (l.debit - l.credit) * (l.analytic_distribution?.[id] ?? 0) / 100, 0);
  assert.deepEqual([perProject(a.id), perProject(b.id)], [0, 0]);
  assert.deepEqual(lines.filter((l) => l.account_id === made.btr).map((l) => l.debit - l.credit), [500, -200]);
});

test('a line ordered for free but billed for an amount is deferred at what its bill posted', () => {
  const { db, po, bnr } = setup([{ price_unit: 0 }]);
  const billed = bill(db, po, { price: 12 });
  assert.equal(models['purchase.order'].filters.flat().find((f) => f.id === 'prepaid_expense').fn(order(billed, po), billed), true);
  const out = createAccrualEntry(billed, [po], { date: today(), reversal_date: day(1) });
  assert.deepEqual(balances(out.db, out.id), [[25, -120], [bnr, 120]]);
});

test('a project whose plan is closed to journal entries is left out of the accrual instead of blocking it', () => {
  const made = setup();
  const plan = create(made.db, 'account.analytic.plan', { name: 'Purchases only', applicability_ids: [{ business_domain: 'general', applicability: 'unavailable' }] });
  const project = create(plan.db, 'account.analytic.account', { name: 'P', plan_id: plan.id });
  const db = write(project.db, 'purchase.order', made.po, { order_line: order(project.db, made.po).order_line.map((l) => ({ ...l, qty_delivered: 2, analytic_distribution: { [project.id]: 100 } })) });
  const out = createAccrualEntry(db, [made.po], { date: today(), reversal_date: day(1) });
  assert.deepEqual(balances(out.db, out.id), [[25, 100], [made.btr, -100]]);
  assert.ok(read(out.db, 'account.move', out.id).line_ids.every((l) => !Object.keys(l.analytic_distribution ?? {}).length));
});

test('a product category accepts only balance sheet accounts for purchase accruals', () => {
  const { db, btr } = setup();
  for (const field of ['property_account_bills_to_receive_id', 'property_account_billed_not_received_id']) {
    assert.throws(() => create(db, 'product.category', { name: 'C', [field]: 25 }), /must be an active balance sheet account/);
    assert.equal(models['product.category'].fields[field].domain(read(db, 'account.account', 25)), false);
    assert.ok(create(db, 'product.category', { name: 'C', [field]: btr }).id);
  }
});

test('a stale journal item index never offers an account the analytic item cannot come from', () => {
  const made = setup();
  const plan = search(made.db, 'account.analytic.plan')[0].id;
  const a = create(made.db, 'account.analytic.account', { name: 'A', plan_id: plan });
  const db = bill(write(a.db, 'purchase.order', made.po, { order_line: order(a.db, made.po).order_line.map((l) => ({ ...l, analytic_distribution: { [a.id]: 100 } })) }), made.po);
  const item = search(db, 'account.analytic.line').find((l) => l.account_id === a.id);
  const payable = read(db, 'account.move', item.move_id).line_ids.findIndex((l) => read(db, 'account.account', l.account_id).account_type === 'liability_payable');
  assert.deepEqual(legacySourceAccounts(db, { ...item, general_account: null, legacy_general_account: 'X-OLD', move_line_index: payable }), [25]);
});
