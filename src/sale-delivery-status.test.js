import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { openReturnPicking, returnAllLines } from './models/picking-corrections.js';
import { applyDiff, diffDb } from './sync.js';
import { duplicateValues } from './duplicate.js';

const run = (db, model, id, label, answers) => {
  const record = read(db, model, id);
  return models[model].form.buttons.find((b) => b.label === label && (b.when?.(record, db) ?? true)).run(db, record, answers).db;
};
const value = (db, id, field) => models['sale.order'].fields[field].compute(read(db, 'sale.order', id), db);
const pickingsOf = (db, id) => search(db, 'stock.picking').filter((p) => p.sale_id === id);
const order = (db, vals = {}) => create(db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 4, price_unit: 100, tax: 0 }], ...vals });

test('delivery status and effective date follow the deliveries (Odoo sale_stock)', () => {
  const made = order(seed());
  const { id } = made;
  assert.equal(value(made.db, id, 'delivery_status'), null);

  let db = run(made.db, 'sale.order', id, 'Confirm');
  assert.equal(value(db, id, 'delivery_status'), 'pending');
  assert.equal(value(db, id, 'effective_date'), null);

  const delivery = pickingsOf(db, id)[0];
  db = write(db, 'stock.picking', delivery.id, { move_ids: delivery.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', delivery.id), {}, { backorder: true }).db;
  assert.equal(value(db, id, 'delivery_status'), 'partial');
  assert.equal(value(db, id, 'effective_date'), today());

  const backorder = pickingsOf(db, id).find((p) => p.state !== 'done');
  db = run(db, 'stock.picking', backorder.id, 'Validate');
  assert.equal(value(db, id, 'delivery_status'), 'full');

  // Returns take the delivered quantity back: partial while something stays with the customer, then started.
  const goBack = (from, pickingId) => {
    const ret = openReturnPicking(from, read(from, 'stock.picking', pickingId));
    const filled = returnAllLines(ret.db, read(ret.db, 'stock.picking', ret.id));
    return run(run(filled, 'stock.picking', ret.id, 'Mark as Todo'), 'stock.picking', ret.id, 'Validate');
  };
  db = goBack(db, backorder.id);
  assert.equal(value(db, id, 'delivery_status'), 'partial');
  db = goBack(db, delivery.id);
  assert.equal(value(db, id, 'delivery_status'), 'started');
  assert.equal(value(db, id, 'effective_date'), today());
});

test('a short delivery closed without backorder stays Partially Delivered, as measured on Odoo', () => {
  const made = order(seed());
  let db = run(made.db, 'sale.order', made.id, 'Confirm');
  const delivery = pickingsOf(db, made.id)[0];
  db = write(db, 'stock.picking', delivery.id, { move_ids: delivery.move_ids.map((m) => ({ ...m, quantity: 3 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', delivery.id), {}, { backorder: false }).db;
  assert.deepEqual(pickingsOf(db, made.id).map((p) => p.state), ['done']);
  assert.equal(value(db, made.id, 'delivery_status'), 'partial');
});

test('a done pick step delivers nothing: Started until goods leave for the customer', () => {
  const base = seed();
  const two = write(base, 'stock.warehouse', base.records['stock.warehouse'][0].id, { delivery_steps: 'pick_ship' });
  const made = order(two);
  let db = run(made.db, 'sale.order', made.id, 'Confirm');
  const ready = () => pickingsOf(db, made.id).find((p) => p.state === 'ready');

  db = run(db, 'stock.picking', ready().id, 'Validate');
  assert.deepEqual(pickingsOf(db, made.id).map((p) => [p.picking_type, p.state]), [['internal', 'done'], ['outgoing', 'ready']]);
  assert.ok(!read(db, 'sale.order', made.id).order_line[0].qty_delivered);
  assert.equal(value(db, made.id, 'delivery_status'), 'started');

  const ship = ready();
  db = write(db, 'stock.picking', ship.id, { move_ids: ship.move_ids.map((m) => ({ ...m, quantity: 1 })) });
  db = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', ship.id), {}, { backorder: true }).db;
  assert.equal(value(db, made.id, 'delivery_status'), 'partial');
});

test('a cancelled order with nothing delivered reads Cancelled', () => {
  const made = order(seed());
  let db = run(made.db, 'sale.order', made.id, 'Confirm');
  db = run(db, 'sale.order', made.id, 'Cancel');
  assert.equal(value(db, made.id, 'delivery_status'), 'cancel');
});

const secondWarehouse = (db, vals = {}) => create(db, 'stock.warehouse', { name: 'Second', code: 'W2', company_id: 1, ...vals });

test('a new order takes the main warehouse, and its delivery ships from the one chosen while a quotation', () => {
  const two = secondWarehouse(seed());
  const made = order(two.db);
  const main = read(made.db, 'sale.order', made.id).warehouse_id;
  assert.equal(read(made.db, 'stock.warehouse', main).code, 'WH');

  let db = write(made.db, 'sale.order', made.id, { warehouse_id: two.id });
  db = run(db, 'sale.order', made.id, 'Confirm');
  const delivery = pickingsOf(db, made.id).at(-1);
  const stock = read(db, 'stock.warehouse', two.id).lot_stock_id;
  assert.ok(stock);
  assert.equal(delivery.location_id, stock);

  assert.throws(() => write(db, 'sale.order', made.id, { warehouse_id: main }), /confirmed order/);
  // Duplicating takes the company's warehouse, as a new quotation.
  const copy = create(db, 'sale.order', duplicateValues('sale.order', read(db, 'sale.order', made.id), db));
  assert.equal(read(copy.db, 'sale.order', copy.id).warehouse_id, main);
});

test('a warehouse of another company or an archived one is refused', () => {
  const abroad = secondWarehouse(seed(), { code: 'W9', company_id: 2 });
  const made = order(abroad.db);
  assert.throws(() => write(made.db, 'sale.order', made.id, { warehouse_id: abroad.id }), /order company/);
  const two = secondWarehouse(made.db);
  const chosen = write(two.db, 'sale.order', made.id, { warehouse_id: two.id });
  const archived = write(chosen, 'stock.warehouse', two.id, { active: false });
  assert.throws(() => run(archived, 'sale.order', made.id, 'Confirm'), /order company/);
});

test('a forged company change on a confirmed order checks its unchanged warehouse', () => {
  const branch = create(seed(), 'res.company', { name: 'Branch' });
  const made = order(branch.db);
  const db = run(made.db, 'sale.order', made.id, 'Confirm');
  const forged = { ...db, records: { ...db.records, 'sale.order': db.records['sale.order'].map((o) => (o.id === made.id ? { ...o, company_id: branch.id } : o)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Select a warehouse in the order company|shared with or belonging to this company/);
});

test('the server refuses a forged warehouse change on a confirmed order', () => {
  const two = secondWarehouse(seed());
  const made = order(two.db);
  const db = run(made.db, 'sale.order', made.id, 'Confirm');
  const forged = { ...db, records: { ...db.records, 'sale.order': db.records['sale.order'].map((o) => (o.id === made.id ? { ...o, warehouse_id: two.id } : o)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /confirmed order/);
});

test('a delivery is due on the promised date, else the expected date, on the client and the server', () => {
  const made = order(seed(), { order_line: [{ product_id: 7, qty: 4, price_unit: 100, tax: 0, customer_lead: 5 }] });
  const confirmed = run(made.db, 'sale.order', made.id, 'Confirm');
  const deadline = (db) => pickingsOf(db, made.id)[0].date_deadline;
  assert.equal(deadline(confirmed), addDays(today(), 5));
  assert.equal(deadline(applyDiff(made.db, diffDb(made.db, confirmed), { isAdmin: true })), addDays(today(), 5));

  const promised = write(confirmed, 'sale.order', made.id, { commitment_date: addDays(today(), 9) });
  assert.equal(deadline(promised), addDays(today(), 9));
  const cleared = write(promised, 'sale.order', made.id, { commitment_date: null });
  assert.equal(deadline(cleared), addDays(today(), 5));
  assert.equal(deadline(applyDiff(promised, diffDb(promised, cleared), { isAdmin: true })), addDays(today(), 5));
  assert.throws(() => write(cleared, 'stock.picking', pickingsOf(cleared, made.id)[0].id, { date_deadline: null }), /Deadline cannot be changed/);
});

test('the transfer opens the carrier tracking page, http and https links only', (t) => {
  const carrier = create(seed(), 'delivery.carrier', { name: 'Courier', delivery_type: 'fixed', tracking_url: 'https://track.example/?n={ref}' });
  const made = order(carrier.db, { carrier_id: carrier.id });
  const db = run(made.db, 'sale.order', made.id, 'Confirm');
  const id = pickingsOf(db, made.id)[0].id;
  const button = (from) => models['stock.picking'].form.buttons.find((b) => b.label === 'Tracking' && b.when(read(from, 'stock.picking', id), from));
  assert.equal(button(db), undefined, 'no reference yet');

  const referenced = write(db, 'stock.picking', id, { carrier_tracking_ref: 'A B&1' });
  const opened = [];
  globalThis.window = { open: (...args) => opened.push(args) };
  t.after(() => { delete globalThis.window; });
  button(referenced).run(referenced, read(referenced, 'stock.picking', id));
  assert.deepEqual(opened, [['https://track.example/?n=A%20B%261', '_blank', 'noopener,noreferrer']]);

  for (const tracking_url of ['javascript:alert({ref})', 'data:text/html,{ref}', 'not a link {ref}']) {
    assert.equal(button(write(referenced, 'delivery.carrier', carrier.id, { tracking_url })), undefined, tracking_url);
  }
});

test('the order counts the purchase orders it raised', () => {
  const bought = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const made = order(bought, { order_line: [{ product_id: 4, qty: 2, price_unit: 10, tax: 0 }] });
  const smart = models['sale.order'].form.smart.find((s) => s.label === 'Purchase');
  const shown = (db) => smart.when(read(db, 'sale.order', made.id), db);
  assert.equal(shown(made.db), false);
  const db = run(made.db, 'sale.order', made.id, 'Confirm');
  assert.equal(shown(db), true);
  assert.equal(search(db, smart.model).filter((p) => p[smart.field] === made.id).length, 1);
});

test('the orders list offers the delivery columns, hidden until chosen', () => {
  const { list, optionalList, fields } = models['sale.order'];
  for (const name of ['delivery_status', 'effective_date', 'commitment_date', 'validity_date', 'client_order_ref', 'amount_untaxed', 'amount_tax']) {
    assert.ok(optionalList.includes(name) && !list.includes(name) && fields[name], name);
  }
});
