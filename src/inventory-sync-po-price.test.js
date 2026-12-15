import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { today } from './models/common.js';

const CLERK = { isAdmin: false, author: 'Clerk' };
// A confirmed order is locked for other users, so its price is corrected by an administrator.
const ADMIN = { isAdmin: true, author: 'Admin' };
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const sync = (base, next, who = CLERK) => applyDiff(base, diffDb(base, next), who);
const newLayers = (base, next) => search(next, 'stock.valuation.layer').filter((l) => !read(base, 'stock.valuation.layer', l.id));
const receiptOf = (db, poId) => search(db, 'stock.picking').find((p) => p.purchase_id === poId && p.state !== 'done');
const withLines = (db, poId, change) => write(db, 'purchase.order', poId, { order_line: read(db, 'purchase.order', poId).order_line.map(change) });
const quantities = (db, pickingId, quantity) => write(db, 'stock.picking', pickingId, { move_ids: read(db, 'stock.picking', pickingId).move_ids.map((l) => ({ ...l, quantity })) });

function avcoProduct(db, name = 'Avco Lamp') {
  const made = create(db, 'product', { name, type: 'goods', cost: 10, cost_method: 'average', qty_available: 0 });
  return { db: made.db, id: made.id };
}

function confirmedPo(db, productId, qty, price) {
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: productId, qty, price_unit: price, tax: 0 }] });
  return { db: run(po.db, 'purchase.order', po.id, 'Confirm Order'), id: po.id };
}

test('one sync that edits a confirmed PO price and validates its receipt is accepted at the new price', () => {
  let { db, id: product } = avcoProduct(seed());
  const po = confirmedPo(db, product, 3, 20);
  db = sync(db, po.db);
  const edited = withLines(db, po.id, (l) => ({ ...l, price_unit: 25 }));
  const next = run(edited, 'stock.picking', receiptOf(edited, po.id).id, 'Validate');
  assert.equal(newLayers(db, next).find((l) => l.picking_id)?.value, 75, 'the client values the receipt at the edited price');
  assert.throws(() => sync(db, next), /This record is locked/, 'other users cannot change a confirmed order');
  db = sync(db, next, ADMIN);
  assert.equal(read(db, 'stock.picking', search(db, 'stock.picking').find((p) => p.purchase_id === po.id).id).state, 'done');
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.product_id === product && l.kind === 'in').value, 75);
});

test('one sync that confirms a PO, edits its price and validates the new receipt is accepted', () => {
  let { db, id: product } = avcoProduct(seed());
  const rfq = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product, qty: 4, price_unit: 12, tax: 0 }] });
  db = sync(db, rfq.db);
  let next = run(db, 'purchase.order', rfq.id, 'Confirm Order');
  next = withLines(next, rfq.id, (l) => ({ ...l, price_unit: 15 }));
  next = run(next, 'stock.picking', receiptOf(next, rfq.id).id, 'Validate');
  assert.equal(newLayers(db, next).find((l) => l.picking_id)?.value, 60);
  db = sync(db, next);
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.product_id === product && l.kind === 'in').value, 60);
});

test('a partial receipt at an edited price, then its backorder in a later sync, are both accepted', () => {
  let { db, id: product } = avcoProduct(seed());
  const po = confirmedPo(db, product, 5, 20);
  db = sync(db, po.db);
  let next = withLines(db, po.id, (l) => ({ ...l, price_unit: 30 }));
  const pick = receiptOf(next, po.id);
  next = quantities(next, pick.id, 2);
  next = run(next, 'stock.picking', pick.id, 'Validate');
  db = sync(db, next, ADMIN);
  const back = receiptOf(db, po.id);
  assert.ok(back && back.id !== pick.id, 'a backorder is left');
  db = sync(db, run(db, 'stock.picking', back.id, 'Validate'));
  const values = search(db, 'stock.valuation.layer').filter((l) => l.product_id === product && l.kind === 'in').map((l) => l.value).sort((a, b) => a - b);
  assert.deepEqual(values, [60, 90]);
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].qty_delivered, 5, 'the replay does not count the received quantity twice');
});

test('the edited price of a standard-cost product moves only the price difference, and the server agrees', () => {
  let db = seed();
  const po = confirmedPo(db, 1, 2, 99);
  db = sync(db, po.db);
  let next = withLines(db, po.id, (l) => ({ ...l, price_unit: 130 }));
  next = run(next, 'stock.picking', receiptOf(next, po.id).id, 'Validate');
  const layer = newLayers(db, next).find((l) => l.picking_id);
  assert.equal(layer.value, 240, 'standard cost 120 x 2');
  assert.equal(layer.price_difference, 20, 'paid 260, valued 240');
  db = sync(db, next, ADMIN);
  assert.equal(read(db, 'stock.valuation.layer', layer.id).price_difference, 20);
});

test('a standard cost changed in the same sync values the receipt at the new standard', () => {
  let { db, id: product } = avcoProduct(seed(), 'Standard Shelf');
  db = write(db, 'product', product, { cost_method: 'standard', cost: 40 });
  const po = confirmedPo(db, product, 2, 45);
  db = sync(db, po.db);
  let next = write(db, 'product', product, { cost: 50 });
  next = run(next, 'stock.picking', receiptOf(next, po.id).id, 'Validate');
  assert.equal(newLayers(db, next).find((l) => l.picking_id).value, 100);
  db = sync(db, next);
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.product_id === product && l.kind === 'in').value, 100);
});

test('the replay still rejects a receipt valued above the edited price', () => {
  let { db, id: product } = avcoProduct(seed());
  const po = confirmedPo(db, product, 3, 20);
  db = sync(db, po.db);
  const edited = withLines(db, po.id, (l) => ({ ...l, price_unit: 25 }));
  const next = run(edited, 'stock.picking', receiptOf(edited, po.id).id, 'Validate');
  const layer = newLayers(db, next).find((l) => l.picking_id);
  const inflated = { ...next, records: { ...next.records, 'stock.valuation.layer': next.records['stock.valuation.layer'].map((l) => (l.id === layer.id ? { ...l, value: 300, remaining_value: 300 } : l)) } };
  assert.throws(() => sync(db, inflated, ADMIN), /does not match the server computation/);
});

// Receipts read purchase.order.currency_id, but main does not declare it yet, so sync drops it from the order and
// any foreign-currency receipt is refused. The Purchase PRs declare the field; this test runs once they are merged.
const UNDECLARED_PO_CURRENCY = !('currency_id' in models['purchase.order'].fields) && 'purchase.order currency_id is not declared yet';

test('a foreign-currency PO edited and received in one sync is valued at the edited price and the receipt-date rate', { skip: UNDECLARED_PO_CURRENCY }, () => {
  let { db, id: product } = avcoProduct(seed(), 'Imported Lamp');
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const po = create(db, 'purchase.order', { partner_id: 2, currency_id: eur.id, order_line: [{ product_id: product, qty: 2, price_unit: 10, tax: 0 }] });
  db = sync(db, run(po.db, 'purchase.order', po.id, 'Confirm Order'));
  // The same sync records today's rate, corrects the price and receives the goods.
  let next = write(db, 'res.currency', eur.id, { rate_ids: [...read(db, 'res.currency', eur.id).rate_ids.filter((r) => r.date !== today()), { date: today(), rate: 0.8, company_id: null }] });
  next = withLines(next, po.id, (l) => ({ ...l, price_unit: 12 }));
  next = run(next, 'stock.picking', receiptOf(next, po.id).id, 'Validate');
  assert.equal(newLayers(db, next).find((l) => l.picking_id).value, 30, '24 EUR at 0.8 EUR per unit of company currency');
  db = sync(db, next, ADMIN);
  assert.equal(search(db, 'stock.valuation.layer').find((l) => l.product_id === product && l.kind === 'in').value, 30);
});
