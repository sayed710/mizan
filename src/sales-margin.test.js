import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { setActor } from './models/actor.js';
import { mayUseCost, orderFigures } from './models/saleMargin.js';
import { duplicateValues } from './duplicate.js';
import { applyDiff, diffDb } from './sync.js';

const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));
const field = () => models['sale.order'].fields.order_line;
const change = (db, order, line, key, value) => field().onchange({ ...line, [key]: value }, key, db, order, { previous: line });
const column = (db, order, line, name) => field().fields[name].compute(line, db, order);
const lineOf = (db, id) => read(db, 'sale.order', id).order_line[0];
const goods = (vals = {}) => {
  const made = create(seed(), 'product', { name: 'Widget', type: 'goods', list_price: 100, cost: 60, qty_available: 0, ...vals });
  return { db: made.db, product: made.id };
};
const sell = (db, line, vals = {}) => create(db, 'sale.order', { partner_id: 3, ...vals, order_line: [{ qty: 10, price_unit: 100, tax: 0, ...line }] });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

test('a line takes the product cost in its unit and the order currency; margins total on the order', () => {
  let { db, product } = goods();
  const dozens = search(db, 'uom.uom').find((u) => u.name === 'Dozens').id;
  const eur = create(db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [{ date: '2020-01-01', rate: 2 }] });
  const made = sell(eur.db, { product_id: product, uom_id: dozens, qty: 1, price_unit: 2000 }, { currency_id: eur.id });
  db = made.db;
  const order = read(db, 'sale.order', made.id);
  assert.equal(lineOf(db, made.id).purchase_price, 60 * 12 * 2);
  assert.equal(column(db, order, order.order_line[0], 'margin'), 560);
  assert.equal(column(db, order, order.order_line[0], 'margin_percent'), 0.28);
  assert.equal(order.margin, 560);
  assert.equal(order.margin_percent, 0.28);
  // Picking a product or a unit on the form brings the cost along.
  const picked = change(db, order, field().newLine(order, db), 'product_id', product);
  assert.equal(picked.purchase_price, 120);
  assert.equal(change(db, order, picked, 'uom_id', dozens).purchase_price, 1440);
});

test('a typed cost is kept; duplicating takes the current cost; lines saved without a cost are measured', () => {
  let { db, product } = goods();
  const made = sell(db, { product_id: product });
  db = write(made.db, 'sale.order', made.id, { order_line: [{ ...lineOf(made.db, made.id), purchase_price: 45 }] });
  db = write(db, 'product', product, { cost: 80 });
  db = write(db, 'sale.order', made.id, { note: 'x' });
  assert.equal(lineOf(db, made.id).purchase_price, 45);
  assert.equal(read(db, 'sale.order', made.id).margin, 550);
  const copy = create(db, 'sale.order', duplicateValues('sale.order', read(db, 'sale.order', made.id), db));
  assert.equal(lineOf(copy.db, copy.id).purchase_price, 80);
  // An old record: no stored cost.
  const old = { ...db, records: { ...db.records, 'sale.order': db.records['sale.order'].map((r) => (r.id === made.id ? { ...r, order_line: r.order_line.map(({ purchase_price: _p, ...l }) => l) } : r)) } };
  assert.equal(read(old, 'sale.order', made.id).margin, 200);
});

test('typing a margin or margin % sets the unit price, discount and included tax allowed for', () => {
  const { db: start, product } = goods();
  const made = sell(start, { product_id: product, discount: 20 });
  const { db } = made;
  const order = read(db, 'sale.order', made.id);
  const line = order.order_line[0];
  let next = change(db, order, line, 'margin', 200);
  close(next.price_unit, 100); // (200 / 10 + 60) / 0.8
  assert.equal(next.margin, undefined);
  assert.equal(column(db, order, next, 'margin'), 200);
  next = change(db, order, line, 'margin_percent', 0.25);
  close(next.price_unit, 100); // 60 / 0.75 / 0.8
  const included = { ...line, discount: 0, tax: 25, tax_include: true, tax_type: 'percent' };
  next = change(db, order, included, 'margin', 400);
  close(next.price_unit, 125); // 100 untaxed
  assert.equal(column(db, order, next, 'margin'), 400);
  assert.throws(() => change(db, order, { ...line, discount: 100 }, 'margin', 5), /100% discount/);
  assert.throws(() => change(db, order, line, 'margin_percent', 1), /margin to 100%/);
  assert.equal(change(db, order, line, 'margin', NaN).price_unit, 100);
});

test('delivered goods on average cost are costed at what left stock; standard cost keeps the line cost', () => {
  for (const method of ['average', 'standard']) {
    let { db, product } = goods({ cost_method: method });
    const receipt = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', partner_id: 1, move_ids: [{ product_id: product, qty: 100, quantity: 100 }] });
    db = run(receipt.db, 'stock.picking', receipt.id, 'Validate').db;
    const made = sell(db, { product_id: product });
    db = run(made.db, 'sale.order', made.id, 'Confirm').db;
    db = write(db, 'product', product, { cost: 90 });
    assert.equal(lineOf(db, made.id).purchase_price, 60);
    const picking = search(db, 'stock.picking').find((p) => p.sale_id === made.id);
    db = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => ({ ...l, quantity: 4 })) });
    const before = db;
    db = run(db, 'stock.picking', picking.id, 'Validate').db;
    // The server takes the revalued cost the client computed, without running the write hooks: the order is locked, yet a
    // user who is not an administrator delivers it, one saved before costs were kept included.
    const old = { ...before, records: { ...before.records, 'sale.order': before.records['sale.order'].map((r) => ({ ...r, order_line: r.order_line.map(({ purchase_price: _p, ...l }) => l) })) } };
    for (const server of [before, old]) {
      assert.equal(lineOf(applyDiff(server, diffDb(server, db), { isAdmin: false }), made.id).purchase_price, lineOf(db, made.id).purchase_price);
    }
    assert.equal(lineOf(db, made.id).qty_delivered, 4);
    const issued = -search(db, 'stock.valuation.layer').filter((l) => l.picking_id === picking.id).reduce((s, l) => s + l.value, 0);
    // 4 at what they left stock for, 6 still to deliver at today's cost.
    const blended = (issued + 6 * read(db, 'product', product).cost) / 10;
    if (method === 'standard') assert.equal(lineOf(db, made.id).purchase_price, 60);
    else {
      assert.notEqual(blended, 60);
      close(lineOf(db, made.id).purchase_price, blended);
      close(read(db, 'sale.order', made.id).margin, Number((1000 - blended * 10).toFixed(2)));
    }
    // Returning everything leaves nothing delivered: the line is back at the product's cost (on standard cost it never left).
    const returned = run(db, 'stock.picking', picking.id, 'Return');
    const back = search(returned.db, 'stock.picking').find((p) => p.return_of === picking.id);
    const filled = write(returned.db, 'stock.picking', back.id, { move_ids: back.move_ids.map((l) => ({ ...l, qty: 4 })) });
    const ready = run(filled, 'stock.picking', back.id, 'Mark as Todo').db;
    db = run(ready, 'stock.picking', back.id, 'Validate').db;
    assert.equal(lineOf(db, made.id).qty_delivered, 0);
    close(lineOf(db, made.id).purchase_price, method === 'standard' ? 60 : read(db, 'product', product).cost);
  }
});

test('cost and margin are shown only to users who may see product costs', (t) => {
  t.after(() => setActor(null));
  const { db: start, product } = goods();
  const { db, id } = sell(start, { product_id: product });
  setActor({ login: 'ann', apps: ['sales', 'accounting'] });
  assert.equal(mayUseCost(db), true);
  setActor({ login: 'root', isAdmin: true, apps: ['sales'] });
  assert.equal(mayUseCost(db), true);
  setActor({ login: 'all' }); // not restricted to some apps
  assert.equal(mayUseCost(db), true);
  setActor({ login: 'sam', apps: ['sales'] });
  assert.equal(mayUseCost(db), false);
  const order = read(db, 'sale.order', id);
  const names = field().columnsFor(order, db).map(([name]) => name);
  assert.ok(!names.some((n) => ['purchase_price', 'margin', 'margin_percent'].includes(n)));
  assert.equal(order.margin, null);
  assert.equal(column(db, order, order.order_line[0], 'margin'), null);
  assert.equal(field().fields.purchase_price.hideWhen(order.order_line[0], db), true);
  assert.equal(models['sale.order'].fields.margin.hideWhen(order, db), true);
  setActor(null);
  assert.ok(field().columnsFor(order, db).some(([name]) => name === 'purchase_price'));
  assert.equal(orderFigures(db, order).margin, 400);
});

test('the line cost travels through sync', () => {
  const { db: start, product } = goods();
  const made = sell(start, { product_id: product });
  const edited = write(made.db, 'sale.order', made.id, { order_line: [{ ...lineOf(made.db, made.id), purchase_price: 33 }] });
  const synced = applyDiff(made.db, diffDb(made.db, edited), { isAdmin: true });
  assert.equal(lineOf(synced, made.id).purchase_price, 33);
  assert.equal(lineOf(applyDiff(start, diffDb(start, made.db), { isAdmin: true }), made.id).purchase_price, 60);
});
