// Odoo 20 transfer states: "Waiting Another Operation" (stock.picking `waiting`) against "Waiting" (`confirmed`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, groupRecords, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { freeQty, pickingDisplayState } from './models/picking.js';
import { inventoryOverview } from './models/inventory-overview.js';
import { movesHistory } from './models/inventory-moves.js';
import { receive } from './models/valuation.js';

const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const def = models['stock.picking'];
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const whId = (db) => search(db, 'stock.warehouse').find((w) => w.code === 'WH').id;
const bySale = (db, id) => search(db, 'stock.picking').filter((p) => p.sale_id === id).sort((a, b) => a.id - b.id);
const shown = (db, ids) => ids.map((id) => read(db, 'stock.picking', id).display_state);
const stored = (db, ids) => ids.map((id) => db.records['stock.picking'].find((p) => p.id === id).state);
const typeId = (db, name) => search(db, 'stock.picking.type').find((t) => t.name === name).id;
const card = (db, name) => inventoryOverview(db).find((c) => c.type.name === name);
/**
 * A pick, pack and ship warehouse whose deliveries are planned with every step up front, as Mizan planned them before
 * push steps waited for the step before (the planner's fixed path, the delivery route's push rules archived): their
 * later steps exist and wait for another operation. Transfers made that way keep working as they were made.
 */
const upFront = (db) => {
  const wh = read(db, 'stock.warehouse', whId(db));
  return search(db, 'stock.rule').filter((r) => r.route_id === wh.delivery_route_id && r.action === 'push').reduce((acc, r) => write(acc, 'stock.rule', r.id, { active: false }), db);
};

function sale(db, lines) {
  const so = create(db, 'sale.order', { partner_id: 1, order_line: lines.map(([product_id, qty]) => ({ product_id, qty, price_unit: 50, tax: 0 })) });
  return { db: run(so.db, 'sale.order', so.id, 'Confirm'), id: so.id };
}

test('the transfer form shows Odoo states: Waiting Another Operation only on such a transfer, Cancelled likewise', () => {
  assert.deepEqual(def.fields.display_state.options.map(([k]) => k), ['draft', 'waiting_another', 'waiting', 'ready', 'done', 'cancel']);
  assert.deepEqual(def.fields.state.options.map(([k]) => k), ['draft', 'waiting', 'ready', 'done', 'cancel'], 'the stored states are unchanged');
  assert.equal(def.form.statusbarFor, 'display_state');
  assert.deepEqual(def.form.statusbarHide, ['cancel', 'waiting_another']);
  assert.equal(def.kanban.groupBy, 'display_state');
  assert.ok(def.list.includes('display_state') && def.groupBys.includes('display_state'));
});

test('three-step delivery: pack and ship wait for another operation, a manual pack then waits for stock, then is ready; replayed on the server', () => {
  const start = seed();
  let db = upFront(write(start, 'stock.warehouse', whId(start), { delivery_steps: 'pick_pack_ship' }));
  db = write(db, 'stock.picking.type', typeId(db, 'Pack'), { reservation_method: 'manual' });
  const product = 7;
  assert.ok(freeQty(db, product) >= 6);
  const so = sale(db, [[product, 6]]);
  db = so.db;
  const [pick, pack, ship] = bySale(db, so.id).map((p) => p.id);
  assert.deepEqual(shown(db, [pick, pack, ship]), ['ready', 'waiting_another', 'waiting_another']);
  assert.deepEqual(stored(db, [pick, pack, ship]), ['ready', 'waiting', 'waiting'], 'Mizan keeps one stored waiting state');
  assert.equal(def.form.ribbon(read(db, 'stock.picking', pack)), 'Waiting Another Operation');
  let base = db = applyDiff(start, diffDb(start, db), ADMIN);
  assert.deepEqual(shown(db, [pick, pack, ship]), ['ready', 'waiting_another', 'waiting_another']);

  // The pack type reserves by hand, so once the pick is done the pack waits for its stock (Odoo's confirmed).
  db = run(db, 'stock.picking', pick, 'Validate');
  assert.deepEqual(shown(db, [pick, pack, ship]), ['done', 'waiting', 'waiting_another']);
  assert.equal(def.form.ribbon(read(db, 'stock.picking', pack)), 'Waiting');
  base = db = applyDiff(base, diffDb(base, db), CLERK);
  assert.deepEqual(shown(db, [pick, pack, ship]), ['done', 'waiting', 'waiting_another']);

  db = run(db, 'stock.picking', pack, 'Check Availability');
  assert.deepEqual(shown(db, [pick, pack, ship]), ['done', 'ready', 'waiting_another']);
  db = run(db, 'stock.picking', pack, 'Validate');
  assert.deepEqual(shown(db, [pick, pack, ship]), ['done', 'done', 'ready']);
  db = applyDiff(base, diffDb(base, db), CLERK);
  assert.deepEqual(shown(db, [pick, pack, ship]), ['done', 'done', 'ready']);
  assert.ok(!('display_state' in db.records['stock.picking'].find((p) => p.id === ship)), 'the display state is never stored');
});

test('a short pick waits for stock while the later steps wait for it, and becomes ready once stock arrives', () => {
  let db = seed();
  db = upFront(write(db, 'stock.warehouse', whId(db), { delivery_steps: 'pick_pack_ship' }));
  const product = 7;
  const so = sale(db, [[product, freeQty(db, product) + 5]]);
  db = so.db;
  const [pick, pack, ship] = bySale(db, so.id).map((p) => p.id);
  db = write(db, 'stock.picking', pick, { move_type: 'one' });
  db = run(db, 'stock.picking', pick, 'Check Availability');
  assert.deepEqual(shown(db, [pick, pack, ship]), ['waiting', 'waiting_another', 'waiting_another'], '"When all products are ready" waits for the missing stock');
  db = receive(db, product, 10, 90);
  db = run(db, 'stock.picking', pick, 'Check Availability');
  assert.deepEqual(shown(db, [pick, pack, ship]), ['ready', 'waiting_another', 'waiting_another']);
});

test('a one-step delivery without stock waits for it (Waiting), and the Waiting filter keeps both waiting states', () => {
  let db = seed();
  const product = 7;
  const first = sale(db, [[product, freeQty(db, product)]]);
  const second = sale(first.db, [[product, 2]]);
  db = second.db;
  const [delivery] = bySale(db, second.id);
  assert.deepEqual([delivery.state, delivery.display_state], ['waiting', 'waiting']);
  assert.equal(pickingDisplayState(db, delivery), 'waiting');
  assert.equal(def.form.ribbon(delivery), 'Waiting');
  const waitingFilter = def.filters.flat().find((f) => f.id === 'waiting');
  db = upFront(write(db, 'stock.warehouse', whId(db), { delivery_steps: 'pick_pack_ship' }));
  const third = sale(db, [[product, 1]]);
  db = third.db;
  const chained = bySale(db, third.id);
  assert.deepEqual(chained.map((p) => p.display_state), ['waiting', 'waiting_another', 'waiting_another']);
  assert.ok([read(db, 'stock.picking', delivery.id), ...chained].every(waitingFilter.fn), 'Odoo\'s Waiting filter is state in (confirmed, waiting)');
  const groups = groupRecords(db, 'stock.picking', chained, 'display_state');
  assert.deepEqual(groups.filter((g) => g.records.length).map((g) => [g.key, g.label, g.records.length]), [['waiting_another', 'Waiting Another Operation', 2], ['waiting', 'Waiting', 1]]);
});

test('a buy-on-order delivery waits for another operation until its purchase is received', () => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const so = sale(db, [[4, 5]]);
  db = so.db;
  const [delivery] = bySale(db, so.id);
  assert.deepEqual([delivery.state, delivery.display_state], ['waiting', 'waiting_another']);
  const rfq = search(db, 'purchase.order').find((p) => p.sale_id === so.id);
  db = run(db, 'purchase.order', rfq.id, 'Confirm Order');
  assert.equal(read(db, 'stock.picking', delivery.id).display_state, 'waiting_another', 'the purchase is confirmed but not received');
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === rfq.id);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  assert.equal(read(db, 'stock.picking', delivery.id).display_state, 'ready');
});

test('with a line waiting on its purchase and one waiting for stock, the shipping policy decides which waiting shows', () => {
  let db = write(seed(), 'product', 4, { route: 'mto_buy', vendor_id: 2 });
  const product = 7;
  const so = sale(db, [[4, 5], [product, freeQty(db, product) + 3]]);
  db = so.db;
  const [delivery] = bySale(db, so.id);
  // Odoo `_get_relevant_state_among_moves`: "As soon as possible" holds the free stock and is ready.
  assert.equal(read(db, 'stock.picking', delivery.id).display_state, 'ready');
  db = write(db, 'stock.picking', delivery.id, { move_type: 'one' });
  db = run(db, 'stock.picking', delivery.id, 'Check Availability');
  assert.equal(read(db, 'stock.picking', delivery.id).display_state, 'waiting', 'all at once: a line short of stock makes it wait for stock');
  db = write(db, 'stock.picking', delivery.id, { move_ids: read(db, 'stock.picking', delivery.id).move_ids.filter((l) => l.product_id === 4) });
  assert.equal(read(db, 'stock.picking', delivery.id).display_state, 'waiting_another', 'only the purchase is left to wait for');
});

test('Inventory Overview and operation types count both waiting states as Waiting, apart from Ready and Late', () => {
  let db = seed();
  db = upFront(write(db, 'stock.warehouse', whId(db), { delivery_steps: 'pick_pack_ship' }));
  const before = { pick: card(db, 'Pick'), pack: card(db, 'Pack'), out: card(db, 'Delivery Orders') };
  const product = 7;
  const so = sale(db, [[product, 2]]);
  db = so.db;
  const [pick, pack, ship] = bySale(db, so.id);
  db = write(db, 'stock.picking', ship.id, { scheduled_date: '2000-01-01' });
  const after = { pick: card(db, 'Pick'), pack: card(db, 'Pack'), out: card(db, 'Delivery Orders') };
  assert.equal(after.pick.ready - before.pick.ready, 1);
  assert.equal(after.pack.waiting - before.pack.waiting, 1);
  assert.equal(after.out.waiting - before.out.waiting, 1);
  assert.equal(after.out.late - before.out.late, 1, 'a late transfer waiting for another operation is still late');
  const type = read(db, 'stock.picking.type', typeId(db, 'Pack'));
  assert.equal(type.count_picking_waiting, after.pack.waiting);
  assert.deepEqual([pick.display_state, read(db, 'stock.picking', pack.id).display_state], ['ready', 'waiting_another']);
});

test('Moves History labels a line waiting for another operation and keeps it under To Do and Waiting', () => {
  let db = seed();
  db = upFront(write(db, 'stock.warehouse', whId(db), { delivery_steps: 'pick_pack_ship' }));
  const so = sale(db, [[7, 2]]);
  db = so.db;
  const [, pack] = bySale(db, so.id);
  const rowsOf = (statuses) => movesHistory(db, { statuses }).filter((r) => r.pickingId === pack.id);
  const [row] = rowsOf(['todo']);
  assert.deepEqual([row.status, row.statusLabel], ['waiting_another', 'Waiting Another Move']);
  assert.equal(rowsOf(['waiting']).length, 1);
  assert.equal(rowsOf(['done']).length, 0);
});

test('the waiting check runs only where the status is shown: lazy on lookups, once per group and per transfer in Moves History', () => {
  let db = seed();
  db = upFront(write(db, 'stock.warehouse', whId(db), { delivery_steps: 'pick_pack_ship' }));
  const so = sale(db, [[7, 2], [8, 1]]);
  db = so.db;
  const [, pack] = bySale(db, so.id);
  // Validate, returns, corrections and reservation search transfers: the status is a getter they never call.
  const found = search(db, 'stock.picking').find((p) => p.id === pack.id);
  assert.equal(typeof Object.getOwnPropertyDescriptor(found, 'display_state').get, 'function');
  assert.ok(!Object.keys(found).includes('display_state') && !('display_state' in { ...found }), 'spreads and writes skip it');
  assert.equal(found.display_state, 'waiting_another');
  // Grouping reuses the value a record read through the ORM already carries.
  const shownAs = read(db, 'stock.picking', pack.id);
  Object.defineProperty(shownAs, 'display_state', { configurable: true, get: () => 'ready' });
  assert.deepEqual(groupRecords(db, 'stock.picking', [shownAs], 'display_state').filter((g) => g.records.length).map((g) => g.key), ['ready']);
  // Moves History: one status per transfer, whatever its number of lines.
  const lines = db.records['stock.picking'].find((p) => p.id === pack.id);
  assert.ok(lines.move_ids.length >= 2);
  let checks = 0;
  const counted = { ...lines };
  delete counted.move_orig_picking_id;
  Object.defineProperty(counted, 'move_orig_picking_id', { enumerable: true, get: () => { checks += 1; return lines.move_orig_picking_id; } });
  const spied = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => (p.id === pack.id ? counted : p)) } };
  pickingDisplayState(spied, counted);
  const perCheck = checks;
  checks = 0;
  const rows = movesHistory(spied, {}).filter((r) => r.pickingId === pack.id);
  assert.equal(rows.length, lines.move_ids.length);
  assert.ok(rows.every((r) => r.status === 'waiting_another'));
  assert.ok(perCheck > 0);
  assert.equal(checks, perCheck, 'one status check for the whole transfer');
});
