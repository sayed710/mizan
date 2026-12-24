import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models, redactForApps } from './models/index.js';
import { seed } from './seed.js';
import { setActor } from './models/actor.js';
import { mayUseCost, orderFigures } from './models/saleMargin.js';
import { duplicateValues } from './duplicate.js';
import { handleApi } from '../server/api.js';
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

test('a margin of zero is shown, and a margin % can be typed on a line without a price', () => {
  const { db: start, product } = goods();
  const { db, id } = sell(start, { product_id: product, price_unit: 60 });
  const order = read(db, 'sale.order', id);
  assert.equal(order.margin, 0);
  assert.equal(models['sale.order'].fields.margin.hideWhen(order, db), false);
  assert.equal(models['sale.order'].fields.margin_percent.hideWhen(order, db), false);
  const free = { ...order.order_line[0], price_unit: 0 };
  close(change(db, order, free, 'margin_percent', 0.25).price_unit, 80);
  assert.equal(change(db, order, { ...free, qty: 0 }, 'margin_percent', 0.25).price_unit, 0);
  assert.equal(change(db, order, { ...free, purchase_price: 0 }, 'margin_percent', 0.25).price_unit, 0);
});

test('a margin cannot be typed on a line whose price is all tax', () => {
  const { db: start, product } = goods();
  const { db, id } = sell(start, { product_id: product, tax: 100, tax_include: true, tax_type: 'division' });
  const order = read(db, 'sale.order', id);
  for (const [key, value] of [['margin', 5], ['margin_percent', 0.25]]) {
    assert.throws(() => change(db, order, order.order_line[0], key, value), /price is all tax/);
  }
});

test('a new order date takes its exchange rate for the cost of a foreign-currency order only', () => {
  const { db: start, product } = goods();
  const eur = create(start, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [{ date: '2020-01-01', rate: 2 }, { date: '2030-01-01', rate: 4 }] });
  const redate = (db, id) => models['sale.order'].onchange({ ...read(db, 'sale.order', id), date_order: '2031-01-01' }, 'date_order', db).order_line;
  const foreign = sell(eur.db, { product_id: product }, { currency_id: eur.id, date_order: '2025-01-01' });
  assert.equal(lineOf(foreign.db, foreign.id).purchase_price, 120);
  assert.equal(redate(foreign.db, foreign.id)[0].purchase_price, 240);
  const local = sell(eur.db, { product_id: product, purchase_price: 45 }, { date_order: '2025-01-01' });
  assert.equal(redate(local.db, local.id), undefined);
});

test('a delivered line with nothing ordered counts its discount and included tax, in the order percentage too', () => {
  const { db: start, product } = goods();
  const { db, id } = sell(start, { product_id: product, qty: 0, qty_delivered: 5, price_unit: 125, discount: 20, tax: 25, tax_include: true, tax_type: 'percent' });
  const order = read(db, 'sale.order', id);
  assert.equal(column(db, order, order.order_line[0], 'margin'), 100); // 400 untaxed - 5 x 60
  assert.equal(column(db, order, order.order_line[0], 'margin_percent'), 0.25);
  assert.equal(order.margin, 100);
  assert.equal(order.margin_percent, 0.25);
});

test('deliveries still value a line moved since its transfer was made', () => {
  let { db, product } = goods({ cost_method: 'average' });
  const other = create(db, 'product', { name: 'Gadget', type: 'goods', list_price: 10, cost: 5 });
  const receipt = create(other.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', partner_id: 1, move_ids: [product, other.id].map((product_id) => ({ product_id, qty: 100, quantity: 100 })) });
  db = run(receipt.db, 'stock.picking', receipt.id, 'Validate').db;
  const made = create(db, 'sale.order', { partner_id: 3, order_line: [other.id, product].map((product_id) => ({ product_id, qty: 10, price_unit: 100, tax: 0 })) });
  db = run(made.db, 'sale.order', made.id, 'Confirm').db;
  db = write(db, 'product', product, { cost: 90 });
  db = write(db, 'sale.order', made.id, { order_line: read(db, 'sale.order', made.id).order_line.toReversed() });
  const picking = search(db, 'stock.picking').find((p) => p.sale_id === made.id);
  db = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => ({ ...l, quantity: 10 })) });
  db = run(db, 'stock.picking', picking.id, 'Validate').db;
  assert.equal(lineOf(db, made.id).product_id, product);
  close(lineOf(db, made.id).purchase_price, 90); // revalued at what left stock, not left at the 60 it was quoted with
});

const sam = { login: 'sam', name: 'Sam', isAdmin: false, apps: ['sales'] };
const costs = (db, id) => read(db, 'sale.order', id).order_line.map((l) => l.purchase_price);
const unseen = (order) => order.order_line.every((l) => !Object.hasOwn(l, 'purchase_price'));

test('sync: a user without cost rights neither receives nor sets line costs, and saving keeps them', (t) => {
  t.after(() => setActor(null));
  const { db: start, product } = goods();
  const gadget = create(start, 'product', { name: 'Gadget', type: 'goods', list_price: 10, cost: 5 });
  const line = (vals) => ({ product_id: product, qty: 1, price_unit: 100, tax: 0, ...vals });
  const made = create(gadget.db, 'sale.order', { partner_id: 3, order_line: [line({ purchase_price: 45 }), line({ qty: 2, purchase_price: 50 })] });
  const { db, id } = made;
  const view = redactForApps(db, sam.apps);
  assert.ok(unseen(view.records['sale.order'].find((r) => r.id === id)));
  assert.equal(read(view, 'sale.order', id).margin, null);
  assert.equal(redactForApps(db, ['sales', 'inventory']).records['sale.order'], db.records['sale.order']);
  const save = (vals, options = sam) => {
    setActor(sam);
    const next = write(view, 'sale.order', id, vals);
    setActor(null);
    return applyDiff(db, diffDb(view, next), options);
  };
  const [first, second] = view.records['sale.order'].find((r) => r.id === id).order_line;
  const noted = save({ note: 'x' });
  assert.deepEqual(costs(noted, id), [45, 50]);
  assert.equal(read(noted, 'sale.order', id).note, 'x');
  // A submitted cost is ignored; moved and edited lines keep theirs; a new line takes the product's.
  assert.deepEqual(costs(save({ order_line: [{ ...first, purchase_price: 1 }, second] }), id), [45, 50]);
  assert.deepEqual(costs(save({ order_line: [second, { ...first, price_unit: 120 }, line({ qty: 3 })] }), id), [50, 45, 60]);
  assert.deepEqual(costs(save({ order_line: [second] }), id), [50]);
  assert.deepEqual(costs(save({ order_line: [{ ...first, product_id: gadget.id }, second] }), id), [5, 50]);
  // An administrator limited to the same apps is the control: what is sent is kept.
  const asAdmin = applyDiff(db, diffDb(db, write(db, 'sale.order', id, { order_line: [{ ...costsLine(db, id, 0), purchase_price: 1 }, costsLine(db, id, 1)] })), { ...sam, isAdmin: true });
  assert.deepEqual(costs(asAdmin, id), [1, 50]);
  // A new order.
  setActor(sam);
  const created = create(view, 'sale.order', { partner_id: 3, order_line: [line({ purchase_price: 1 })] });
  setActor(null);
  assert.deepEqual(costs(applyDiff(db, diffDb(view, created.db), sam), created.id), [60]);
});

const costsLine = (db, id, index) => read(db, 'sale.order', id).order_line[index];

test('sync: a delivery by a user without cost rights still values the delivered goods', (t) => {
  t.after(() => setActor(null));
  let { db, product } = goods({ cost_method: 'average' });
  const receipt = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', partner_id: 1, move_ids: [{ product_id: product, qty: 100, quantity: 100 }] });
  db = run(receipt.db, 'stock.picking', receipt.id, 'Validate').db;
  const made = sell(db, { product_id: product });
  db = run(made.db, 'sale.order', made.id, 'Confirm').db;
  db = write(db, 'product', product, { cost: 90 });
  const picking = search(db, 'stock.picking').find((p) => p.sale_id === made.id);
  db = write(db, 'stock.picking', picking.id, { move_ids: picking.move_ids.map((l) => ({ ...l, quantity: 4 })) });
  const view = redactForApps(db, sam.apps);
  setActor(sam);
  const next = run(view, 'stock.picking', picking.id, 'Validate').db;
  setActor(null);
  assert.equal(lineOf(db, made.id).purchase_price, 60);
  close(lineOf(applyDiff(db, diffDb(view, next), sam), made.id).purchase_price, 90); // revalued at what the stock is worth now
});

test('REST API: line costs are hidden from and not writable by a user without cost rights', () => {
  const { db: start, product } = goods();
  const { db, id } = sell(start, { product_id: product, purchase_price: 45 });
  const admin = { ...sam, isAdmin: true };
  const call = (user, method, path, body, from = db) => handleApi({ db: from, method, path, query: new URLSearchParams(), body, user, apps: user.apps });
  // Reads are served from what the user may see (server/index.js visibleDb).
  const seen = redactForApps(db, sam.apps);
  const got = call(sam, 'GET', `/api/v1/sale.order/${id}`, undefined, seen).body;
  assert.ok(unseen(got));
  assert.equal(got.margin, null);
  assert.ok(call(sam, 'GET', '/api/v1/sale.order', undefined, seen).body.records.every(unseen));
  assert.equal(call(admin, 'GET', `/api/v1/sale.order/${id}`).body.order_line[0].purchase_price, 45);
  // Writes run on the whole database.
  const line = got.order_line[0];
  for (const sent of [line, { ...line, purchase_price: 1 }]) {
    const patched = call(sam, 'PATCH', `/api/v1/sale.order/${id}`, { note: 'y', order_line: [sent] });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    assert.ok(unseen(patched.body));
    assert.equal(patched.body.margin, null);
    assert.deepEqual(costs(patched.db, id), [45]);
  }
  const posted = call(sam, 'POST', '/api/v1/sale.order', { partner_id: 3, order_line: [{ product_id: product, qty: 1, price_unit: 100, tax: 0, purchase_price: 1 }] });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.ok(unseen(posted.body));
  assert.deepEqual(costs(posted.db, posted.body.id), [60]);
  const byAdmin = call(admin, 'PATCH', `/api/v1/sale.order/${id}`, { order_line: [{ ...line, purchase_price: 50 }] });
  assert.equal(byAdmin.body.order_line[0].purchase_price, 50);
});
