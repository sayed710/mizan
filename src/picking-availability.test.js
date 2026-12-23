// Product availability of deliveries and internal transfers (Odoo 20 stock.picking products_availability and the move
// forecast widget), computed from the Forecasted Report.
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { create, read, search, updateSettings, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createOrderTransfers, ensureMainWarehouse } from './models/warehouse.js';
import { availabilityText, hasLateAvailability, lineForecast, pickingAvailability } from './models/picking-availability.js';
import { setupDom, waitFor } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const pick = (db, id) => read(db, 'stock.picking', id);
const button = (db, id, label) => models['stock.picking'].form.buttons.find((b) => b.label === label && (!b.when || b.when(pick(db, id), db)));
const press = (db, id, label, opts = {}) => button(db, id, label).run(db, pick(db, id), undefined, opts).db;
const fields = () => models['stock.picking'].fields;
const lateFilter = () => models['stock.picking'].filters.flat().find((f) => f.id === 'late_availability');
const lineCell = (db, p, i = 0) => fields().move_ids.fields.forecast_availability.compute({ ...p.move_ids[i] }, db, p, i);

function env() {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const prod = create(db, 'product', { name: 'Avail Widget', type: 'goods', qty_available: 0, cost: 5 });
  db = prod.db;
  const customers = search(db, 'stock.location').find((l) => l.usage === 'customer')?.id ?? null;
  const supplier = search(db, 'stock.location').find((l) => l.usage === 'supplier')?.id ?? null;
  return { db, wh, stock: wh.lot_stock_id, p: prod.id, customers, supplier };
}
/** Every step planned up front, as transfers were made before push steps waited for the step before (push rules archived). */
const upFront = (db) => {
  const routes = new Set(search(db, 'stock.warehouse').map((w) => w.delivery_route_id));
  return search(db, 'stock.rule').filter((r) => r.action === 'push' && routes.has(r.route_id)).reduce((acc, r) => write(acc, 'stock.rule', r.id, { active: false }), db);
};
const receive = (e, db, qty) => {
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_id: e.supplier, location_dest_id: e.stock, move_ids: [{ product_id: e.p, qty }] });
  return press(r.db, r.id, 'Validate');
};
const incoming = (e, db, qty, date) => create(db, 'stock.picking', {
  picking_type: 'incoming', state: 'ready', location_id: e.supplier, location_dest_id: e.stock, scheduled_date: date, move_ids: [{ product_id: e.p, qty }],
}).db;
const delivery = (e, db, lines, vals = {}) => create(db, 'stock.picking', {
  picking_type: 'outgoing', state: 'waiting', location_id: e.stock, location_dest_id: e.customers, scheduled_date: '2027-01-10',
  move_ids: lines.map((l) => (typeof l === 'number' ? { product_id: e.p, qty: l } : l)), ...vals,
});

test('a delivery its free stock covers is Available, in green, and every line too', () => {
  const e = env();
  const d = delivery(e, receive(e, e.db, 10), [4]);
  const r = pick(d.db, d.id);
  assert.deepEqual(pickingAvailability(d.db, r), { text: 'Available', state: 'available' });
  assert.equal(r.products_availability, 'Available');
  assert.equal(r.products_availability_state, 'available');
  assert.equal(fields().products_availability.tone(r.products_availability, r, d.db), 'success');
  assert.deepEqual(lineForecast(d.db, r, r.move_ids[0], 0), { availability: 4, expectedDate: null });
  const cell = lineCell(d.db, r);
  assert.equal(fields().move_ids.fields.forecast_availability.format(cell), 'Available');
  assert.equal(fields().move_ids.fields.forecast_availability.tone(cell), 'success');
  assert.match(fields().move_ids.fields.forecast_availability.href(cell, r.move_ids[0], d.db), new RegExp(`^#/inventory/forecast\\?product_id=${e.p}&warehouse_id=${e.wh.id}$`));
  assert.equal(hasLateAvailability(d.db, r), false);
});

test('a delivery waiting for a receipt reads Exp <date>: late after its scheduled date, expected before it', () => {
  const e = env();
  const lateDb = delivery(e, incoming(e, e.db, 6, '2027-01-15'), [5]);
  const late = pick(lateDb.db, lateDb.id);
  assert.deepEqual(pickingAvailability(lateDb.db, late), { text: 'Exp 2027-01-15', state: 'late' });
  assert.equal(fields().products_availability.tone(late.products_availability, late, lateDb.db), 'danger');
  assert.equal(availabilityText(late.products_availability), `Exp ${new Date('2027-01-15T00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`);
  assert.equal(hasLateAvailability(lateDb.db, late), true);
  assert.equal(lateFilter().fn(late, lateDb.db), true);
  // The line waits for that date too; past the transfer's deadline the badge turns red.
  const cell = lineCell(lateDb.db, late);
  assert.deepEqual([cell.availability, cell.expectedDate], [5, '2027-01-15']);
  assert.equal(fields().move_ids.fields.forecast_availability.tone(cell), 'warning');
  assert.equal(fields().move_ids.fields.forecast_availability.tone({ ...cell, deadline: '2027-01-12' }), 'danger');

  const onTime = delivery(e, incoming(e, e.db, 6, '2027-01-05'), [5]);
  const early = pick(onTime.db, onTime.id);
  assert.deepEqual(pickingAvailability(onTime.db, early), { text: 'Exp 2027-01-05', state: 'expected' });
  assert.equal(fields().products_availability.tone(early.products_availability, early, onTime.db), 'warning');
  assert.equal(lateFilter().fn(early, onTime.db), false);
});

test('stock and a receipt together: the latest receipt date counts, and what nothing covers is Not Available', () => {
  const e = env();
  let db = receive(e, e.db, 2);
  db = incoming(e, db, 3, '2027-01-08');
  const d = delivery(e, db, [5]);
  assert.deepEqual(lineForecast(d.db, pick(d.db, d.id), pick(d.db, d.id).move_ids[0], 0), { availability: 5, expectedDate: '2027-01-08' });
  assert.equal(pickingAvailability(d.db, pick(d.db, d.id)).state, 'expected');
  // One more than everything there and on the way: the line is short and the transfer is Not Available (late), yet
  // Odoo's Late Availability search only matches lines fully covered by a late receipt.
  const short = delivery(e, db, [6]);
  const r = pick(short.db, short.id);
  assert.deepEqual(lineForecast(short.db, r, r.move_ids[0], 0), { availability: -1, expectedDate: null });
  assert.deepEqual(pickingAvailability(short.db, r), { text: 'Not Available', state: 'late' });
  assert.equal(fields().move_ids.fields.forecast_availability.format(lineCell(short.db, r)), 'Not Available');
  assert.equal(fields().move_ids.fields.forecast_availability.tone(lineCell(short.db, r)), 'danger');
  assert.equal(hasLateAvailability(short.db, r), false);
});

test('one line short makes the whole delivery Not Available; a service line never does', () => {
  const e = env();
  const svc = create(e.db, 'product', { name: 'Install', type: 'service' });
  const db = receive(e, svc.db, 3);
  const d = delivery(e, db, [{ product_id: svc.id, qty: 2 }, 3]);
  const r = pick(d.db, d.id);
  assert.deepEqual(lineForecast(d.db, r, r.move_ids[0], 0), { availability: 2, expectedDate: null });
  assert.equal(pickingAvailability(d.db, r).text, 'Available');
  const more = delivery(e, db, [{ product_id: svc.id, qty: 2 }, 4]);
  assert.equal(pickingAvailability(more.db, pick(more.db, more.id)).text, 'Not Available');
});

test('a reserved delivery is Available; a partly reserved one stays green while it reads Not Available', () => {
  const e = env();
  const db = receive(e, e.db, 3);
  const full = delivery(e, db, [3]);
  const ready = press(full.db, full.id, 'Check Availability');
  const r = pick(ready, full.id);
  assert.equal(r.state, 'ready');
  assert.deepEqual(lineForecast(ready, r, r.move_ids[0], 0), { availability: 3, expectedDate: null });
  assert.deepEqual(pickingAvailability(ready, r), { text: 'Available', state: 'available' });

  const part = delivery(e, db, [5], { move_type: 'direct' });
  const held = press(part.db, part.id, 'Check Availability');
  const p = pick(held, part.id);
  assert.equal(p.state, 'ready');
  assert.deepEqual(lineForecast(held, p, p.move_ids[0], 0), { availability: -2, expectedDate: null });
  assert.equal(pickingAvailability(held, p).text, 'Not Available');
  // Odoo: decoration-success once the transfer is ready (assigned), whatever the text says.
  assert.equal(fields().products_availability.tone(p.products_availability, p, held), 'success');
});

test('draft lines are judged on the free and forecasted quantity; the transfer shows nothing until it is planned', () => {
  const e = env();
  let db = receive(e, e.db, 2);
  db = incoming(e, db, 3, '2027-01-08');
  const draft = (qty) => {
    const d = delivery(e, db, [qty], { state: 'draft' });
    return { db: d.db, r: pick(d.db, d.id) };
  };
  const covered = draft(2);
  assert.deepEqual(lineForecast(covered.db, covered.r, covered.r.move_ids[0], 0), { availability: 2, expectedDate: null });
  assert.equal(pickingAvailability(covered.db, covered.r), null);
  assert.equal(covered.r.products_availability, null);
  assert.equal(fields().products_availability.hideWhen(covered.r), true);
  // The receipt still to come is part of the forecast: 5 are on their way to being there.
  const forecast = draft(4);
  assert.deepEqual(lineForecast(forecast.db, forecast.r, forecast.r.move_ids[0], 0), { availability: 5, expectedDate: null });
  assert.equal(fields().move_ids.fields.forecast_availability.format(lineCell(forecast.db, forecast.r)), 'Available');
  const short = draft(7);
  assert.deepEqual(lineForecast(short.db, short.r, short.r.move_ids[0], 0), { availability: -2, expectedDate: null });
  assert.equal(fields().move_ids.fields.forecast_availability.format(lineCell(short.db, short.r)), 'Not Available');
});

test('receipts, done and cancelled transfers show no availability and no forecast column', () => {
  const e = env();
  const db = incoming(e, e.db, 3, '2027-01-08');
  const receipt = search(db, 'stock.picking').find((p) => p.picking_type === 'incoming');
  assert.equal(pickingAvailability(db, receipt), null);
  assert.equal(lineForecast(db, receipt, receipt.move_ids[0], 0), null);
  assert.equal(lateFilter().fn(receipt, db), false);
  const cols = (r) => fields().move_ids.columnsFor(r, db).map(([k]) => k);
  assert.equal(cols(receipt).includes('forecast_availability'), false);
  const d = delivery(e, receive(e, e.db, 3), [3]);
  const open = pick(d.db, d.id);
  assert.equal(cols(open).indexOf('forecast_availability'), cols(open).indexOf('product_id') + 1);
  const done = press(d.db, d.id, 'Validate');
  const r = pick(done, d.id);
  assert.equal(r.state, 'done');
  assert.equal(pickingAvailability(done, r), null);
  assert.equal(cols(r).includes('forecast_availability'), false);
  assert.equal(lineCell(done, r), null);
  const cancelled = write(d.db, 'stock.picking', d.id, { state: 'cancel' });
  assert.equal(pickingAvailability(cancelled, pick(cancelled, d.id)), null);
});

test('an internal move within the warehouse is no outgoing demand: Not Available until it is reserved, as in Odoo', () => {
  const e = env();
  const shelf = create(receive(e, e.db, 5), 'stock.location', { name: 'Shelf', parent_id: e.stock, usage: 'internal' });
  const t = create(shelf.db, 'stock.picking', { picking_type: 'internal', state: 'waiting', location_id: e.stock, location_dest_id: shelf.id, scheduled_date: '2027-01-10', move_ids: [{ product_id: e.p, qty: 2 }] });
  const r = pick(t.db, t.id);
  assert.deepEqual(lineForecast(t.db, r, r.move_ids[0], 0), { availability: 0, expectedDate: null });
  assert.equal(pickingAvailability(t.db, r).text, 'Not Available');
  const ready = press(t.db, t.id, 'Check Availability');
  assert.equal(pickingAvailability(ready, pick(ready, t.id)).text, 'Available');
});

test('the pick step of a two-step delivery takes what its shipment can count on', () => {
  const e = env();
  let db = write(receive(e, e.db, 4), 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship' });
  db = createOrderTransfers(upFront(db), { type: 'outgoing', partner_id: 1, origin: 'AV', lines: [{ product_id: e.p, qty: 3 }], warehouse_id: e.wh.id });
  const [first, second] = search(db, 'stock.picking').filter((x) => x.origin === 'AV').sort((x, y) => x.id - y.id);
  assert.equal(second.move_orig_picking_id, first.id);
  assert.deepEqual(lineForecast(db, first, first.move_ids[0], 0), { availability: 3, expectedDate: null });
  assert.equal(pickingAvailability(db, first).text, 'Available');
  assert.equal(pickingAvailability(db, second).text, 'Available');
  // Six to ship with four in stock: both steps are short.
  let big = write(receive(e, e.db, 4), 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship', reception_steps: 'one_step' });
  big = createOrderTransfers(upFront(big), { type: 'outgoing', partner_id: 1, origin: 'AV6', lines: [{ product_id: e.p, qty: 6 }], warehouse_id: e.wh.id });
  const steps = search(big, 'stock.picking').filter((x) => x.origin === 'AV6').sort((x, y) => x.id - y.id);
  for (const s of steps) assert.equal(pickingAvailability(big, s).text, 'Not Available', `${s.name} ${s.state}`);
});

test('unsaved line edits are not judged until saved; the list, form and filter carry the fields', () => {
  const e = env();
  const d = delivery(e, receive(e, e.db, 10), [4]);
  const r = pick(d.db, d.id);
  const edited = { ...r, move_ids: [{ ...r.move_ids[0], qty: 20 }] };
  assert.equal(lineForecast(d.db, edited, edited.move_ids[0], 0), null);
  // The transfer is not known to be available either: no header, no colour, no late match.
  assert.equal(pickingAvailability(d.db, edited), null);
  assert.equal(fields().products_availability.compute(edited, d.db), null);
  assert.equal(fields().products_availability.tone(null, edited, d.db), null);
  assert.equal(lineCell(d.db, edited), null);
  // A line added or removed on the form: the transfer waits for the save too.
  const two = delivery(e, receive(e, e.db, 10), [2, 2]);
  const tr = pick(two.db, two.id);
  assert.equal(pickingAvailability(two.db, tr).text, 'Available');
  assert.equal(pickingAvailability(two.db, { ...tr, move_ids: [tr.move_ids[0]] }), null);
  assert.equal(pickingAvailability(two.db, { ...tr, move_ids: [...tr.move_ids, { product_id: e.p, qty: 1 }] }), null);
  // A later scheduled date on the form is judged at once.
  const late = delivery(e, incoming(e, e.db, 6, '2027-01-15'), [5]);
  const lr = pick(late.db, late.id);
  assert.equal(pickingAvailability(late.db, { ...lr, scheduled_date: '2027-01-20' }).state, 'expected');

  const def = models['stock.picking'];
  assert.deepEqual(def.list.slice(def.list.indexOf('scheduled_date'), def.list.indexOf('scheduled_date') + 2), ['scheduled_date', 'products_availability']);
  assert.equal(def.fields.products_availability.optional, 'hide');
  const group = def.form.groups.find((g) => g.includes('products_availability'));
  assert.ok(group.indexOf('products_availability') > group.indexOf('scheduled_date'));
  assert.ok(def.filters.some((row) => row.length === 1 && row[0].id === 'late_availability'));
  // Lazy: a plain read does not compute it, so it never travels with the record.
  assert.equal(Object.keys(r).includes('products_availability'), false);
  assert.equal(JSON.stringify(r).includes('products_availability'), false);
});

test('the transfer form shows the coloured availability and each line its forecast badge linking to the report', async () => {
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_, tag) => makeEl(tag);
  const container = makeEl('div');
  container.ownerDocument = globalThis.document;
  globalThis.document.body = makeEl('body');
  globalThis.scrollTo = () => {};
  globalThis.location = { hash: '#/inventory', replace(h) { this.hash = h; } };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  const e = env();
  const d = delivery(e, incoming(e, e.db, 6, '2027-01-15'), [5]);
  await commit(updateSettings(d.db, { current_company_id: 1, allowed_company_ids: [1] }));
  location.hash = `#/inventory/transfers/${d.id}`;
  const { App } = await import('./App.jsx');
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(React.createElement(App)));
    const exp = availabilityText('Exp 2027-01-15');
    assert.ok(await waitFor(React, () => container.textContent.includes(exp)));
    const badges = [];
    const walk = (n) => { if (n.tagName === 'SPAN' && n.textContent === exp) badges.push(n); for (const c of n.childNodes ?? []) walk(c); };
    walk(container);
    const cls = (n) => n.getAttribute?.('class') ?? n.className ?? '';
    // The transfer is late (red); its line waits for a receipt before any deadline (amber), as a link to the report.
    assert.ok(badges.some((n) => /badge-danger/.test(cls(n))), 'transfer badge');
    const line = badges.find((n) => /badge-warning/.test(cls(n)));
    assert.ok(line, 'line badge');
    assert.equal(line.parentNode.tagName, 'A');
    assert.match(line.parentNode.getAttribute?.('href') ?? line.parentNode.href ?? '', /#\/inventory\/forecast\?product_id=/);
    // The link's title comes from the field (hrefTitle), not from the badge component.
    assert.equal(line.parentNode.getAttribute?.('title') ?? line.parentNode.title, 'Forecasted Report');
    assert.equal(fields().move_ids.fields.forecast_availability.hrefTitle, 'Forecasted Report');
    assert.ok(container.textContent.includes('Product Availability'));
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('each line of an earlier step takes its own share of the later step: two lines, a receipt for one', () => {
  const e = env();
  let db = write(incoming(e, e.db, 3, '2027-01-08'), 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship' });
  db = createOrderTransfers(upFront(db), { type: 'outgoing', partner_id: 1, origin: 'AV2', lines: [{ product_id: e.p, qty: 3 }, { product_id: e.p, qty: 3 }], warehouse_id: e.wh.id });
  const [first, second] = search(db, 'stock.picking').filter((x) => x.origin === 'AV2').sort((x, y) => x.id - y.id);
  assert.equal(second.move_orig_picking_id, first.id);
  assert.equal(first.state, 'waiting');
  assert.equal(first.move_ids.length, 2);
  // The shipment: the first line waits for the receipt, the second for nothing.
  assert.deepEqual(lineForecast(db, second, second.move_ids[0], 0), { availability: 3, expectedDate: '2027-01-08' });
  assert.deepEqual(lineForecast(db, second, second.move_ids[1], 1), { availability: -3, expectedDate: null });
  // The pick follows line by line, not the shipment's total shortage on both.
  assert.deepEqual(lineForecast(db, first, first.move_ids[0], 0), { availability: 3, expectedDate: '2027-01-08' });
  assert.deepEqual(lineForecast(db, first, first.move_ids[1], 1), { availability: -3, expectedDate: null });
  assert.equal(fields().move_ids.fields.forecast_availability.format(lineCell(db, first, 0)), availabilityText('Exp 2027-01-08'));
  assert.equal(fields().move_ids.fields.forecast_availability.format(lineCell(db, first, 1)), 'Not Available');
  assert.equal(pickingAvailability(db, first).text, 'Not Available');
});

test('a reserved line changed to another product on the form shows nothing until it is saved', () => {
  const e = env();
  const other = create(e.db, 'product', { name: 'Avail Other', type: 'goods', qty_available: 0, cost: 1 });
  const d = delivery(e, receive(e, other.db, 3), [3]);
  const ready = press(d.db, d.id, 'Check Availability');
  const r = pick(ready, d.id);
  assert.equal(r.state, 'ready');
  assert.deepEqual(lineForecast(ready, r, r.move_ids[0], 0), { availability: 3, expectedDate: null });
  const edited = { ...r, move_ids: [{ ...r.move_ids[0], product_id: other.id }] };
  assert.equal(lineForecast(ready, edited, edited.move_ids[0], 0), null);
  assert.equal(lineCell(ready, edited), null);
  assert.equal(pickingAvailability(ready, edited), null);
  // A lowered demand keeps the reservation behind it.
  const lowered = { ...r, move_ids: [{ ...r.move_ids[0], qty: 2 }] };
  assert.deepEqual(lineForecast(ready, lowered, lowered.move_ids[0], 0), { availability: 2, expectedDate: null });
});

test('a line moved to another package on the form is not judged on the old package', () => {
  const e = env();
  const a = create(e.db, 'stock.quant.package', { name: 'PACK-A' });
  const b = create(a.db, 'stock.quant.package', { name: 'PACK-B' });
  const q = create(b.db, 'stock.quant', { product_id: e.p, location_id: e.stock, quantity: 5, package_id: a.id, company_id: 1 });
  const fromA = delivery(e, q.db, [{ product_id: e.p, qty: 2, package_id: a.id }]);
  const ra = pick(fromA.db, fromA.id);
  assert.deepEqual(lineForecast(fromA.db, ra, ra.move_ids[0], 0), { availability: 2, expectedDate: null });
  // Package B holds nothing: saved, the line is short; unsaved, it is not judged on package A's stock.
  const fromB = delivery(e, q.db, [{ product_id: e.p, qty: 2, package_id: b.id }]);
  const rb = pick(fromB.db, fromB.id);
  assert.ok(lineForecast(fromB.db, rb, rb.move_ids[0], 0).availability < 2);
  const switched = { ...ra, move_ids: [{ ...ra.move_ids[0], package_id: b.id }] };
  assert.equal(lineForecast(fromA.db, switched, switched.move_ids[0], 0), null);
  assert.equal(pickingAvailability(fromA.db, switched), null);
});

test('availability read on one unchanged database follows the day: a lot past its removal date drops out', () => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-04T12:00:00') });
  try {
    const e = env();
    const lotProd = create(e.db, 'product', { name: 'Avail Perishable', type: 'goods', tracking: 'lot', use_expiration_date: true, qty_available: 0, cost: 1 });
    const r = create(lotProd.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_id: e.supplier, location_dest_id: e.stock, move_ids: [{ product_id: lotProd.id, qty: 4, lot_name: 'AV-LOT', quantity: 4 }] });
    let db = press(r.db, r.id, 'Validate');
    const lot = search(db, 'stock.lot').find((l) => l.name === 'AV-LOT' && l.product_id === lotProd.id);
    assert.ok(lot, 'lot received');
    db = write(db, 'stock.lot', lot.id, { removal_date: '2027-01-05' });
    const d = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'waiting', location_id: e.stock, location_dest_id: e.customers, scheduled_date: '2027-01-10', move_ids: [{ product_id: lotProd.id, qty: 2 }] });
    const p = pick(d.db, d.id);
    assert.deepEqual(lineForecast(d.db, p, p.move_ids[0], 0), { availability: 2, expectedDate: null });
    assert.equal(pickingAvailability(d.db, p).text, 'Available');
    mock.timers.setTime(new Date('2027-01-06T12:00:00').getTime());
    assert.deepEqual(lineForecast(d.db, p, p.move_ids[0], 0), { availability: -2, expectedDate: null });
    assert.equal(pickingAvailability(d.db, p).text, 'Not Available');
  } finally {
    mock.timers.reset();
  }
});

test('a supply without a date keeps the date of the dated receipt before it', () => {
  const e = env();
  let db = incoming(e, e.db, 3, '2027-01-08');
  const undated = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_id: e.supplier, location_dest_id: e.stock, move_ids: [{ product_id: e.p, qty: 2 }] });
  db = write(undated.db, 'stock.picking', undated.id, { scheduled_date: '' });
  assert.equal(pick(db, undated.id).scheduled_date || '', '');
  const d = delivery(e, db, [5]);
  const r = pick(d.db, d.id);
  assert.deepEqual(lineForecast(d.db, r, r.move_ids[0], 0), { availability: 5, expectedDate: '2027-01-08' });
  assert.deepEqual(pickingAvailability(d.db, r), { text: 'Exp 2027-01-08', state: 'expected' });
});

test('a pick made alone, its shipment still to be pushed, takes what the customer demand it serves can count on', () => {
  const e = env();
  let db = write(incoming(e, e.db, 3, '2027-01-08'), 'stock.warehouse', e.wh.id, { delivery_steps: 'pick_ship' });
  db = createOrderTransfers(db, { type: 'outgoing', partner_id: 1, origin: 'LAZY', lines: [{ product_id: e.p, qty: 3 }, { product_id: e.p, qty: 3 }], warehouse_id: e.wh.id });
  const steps = search(db, 'stock.picking').filter((x) => x.origin === 'LAZY');
  assert.equal(steps.length, 1);
  assert.deepEqual(lineForecast(db, steps[0], steps[0].move_ids[0], 0), { availability: 3, expectedDate: '2027-01-08' });
  assert.deepEqual(lineForecast(db, steps[0], steps[0].move_ids[1], 1), { availability: -3, expectedDate: null });
  assert.equal(pickingAvailability(db, steps[0]).text, 'Not Available');
});
