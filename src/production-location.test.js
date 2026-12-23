// The product's Production Location (Odoo 20 `property_stock_production`) and the manufacturing orders that use it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { models } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { confirmMo, produce } from './models/more.js';
import { unbuild } from './models/mrp.js';
import { postOperationCost } from './models/workorder.js';
import { receive } from './models/valuation.js';
import { accountBalance } from './models/ledger.js';
import { moProductionLocation, productionLocationFor } from './models/production-location.js';
import { lotTraceability } from './models/lot-trace.js';

/** Company 1 with its own production cost account, and a component in stock for a one-line bill of materials. */
function factory(finishedVals = {}) {
  let db = seed();
  const cost = create(db, 'account.account', { code: '991006', name: 'Production cost', account_type: 'expense', company_id: 1 });
  db = write(cost.db, 'res.company', 1, { account_production_id: cost.id });
  const component = create(db, 'product', { name: 'Component', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 });
  db = receive(component.db, component.id, 10, 10);
  const finished = create(db, 'product', { name: 'Finished', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0, ...finishedVals });
  const bom = create(finished.db, 'mrp.bom', { name: 'BOM', product_id: finished.id, product_qty: 1, components: [{ product_id: component.id, qty: 2 }] });
  return { db: bom.db, cost: cost.id, component: component.id, finished: finished.id, bom: bom.id };
}

const place = (db, vals) => create(db, 'stock.location', { usage: 'production', company_id: 1, ...vals });
const order = (db, f, vals = {}) => create(db, 'mrp.production', { product_id: f.finished, bom_id: f.bom, product_qty: 1, ...vals });
const make = (db, f, vals) => {
  const mo = order(db, f, vals);
  const confirmed = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  return { db: produce(confirmed, read(confirmed, 'mrp.production', mo.id)).db, id: mo.id };
};
/** Posted balance of an account, by id. */
const balance = (db, id) => accountBalance(db, read(db, 'account.account', id));
const entries = (before, after) => (after.records['account.move'] ?? []).filter((m) => !(before.records['account.move'] ?? []).some((o) => o.id === m.id));
const accountsOf = (moves) => moves.flatMap((m) => m.line_ids.map((l) => [l.account_id, Math.round(((Number(l.debit) || 0) - (Number(l.credit) || 0)) * 100) / 100]));

test('left at its default, a manufacturing order books exactly as before, with or without a production location', () => {
  const f = factory();
  const plain = make(f.db, f);
  assert.equal(read(plain.db, 'mrp.production', plain.id).production_location_id, null);
  const booked = accountsOf(entries(f.db, plain.db));
  assert.deepEqual(booked.filter(([a]) => a === f.cost).map(([, v]) => v).sort(), [-20, 20]);

  // The company's production location, without an account of its own, changes where nothing is booked.
  const virtual = place(f.db, { name: 'Production' });
  const located = make(virtual.db, f);
  assert.equal(read(located.db, 'mrp.production', located.id).production_location_id, virtual.id);
  assert.deepEqual(accountsOf(entries(virtual.db, located.db)), booked);
});

test('an order uses the product\'s own production location and the account that location defines', () => {
  const base = factory();
  const own = create(base.db, 'account.account', { code: '991007', name: 'Assembly line', account_type: 'expense', company_id: 1 });
  const company = place(own.db, { name: 'Production' });
  const line = place(company.db, { name: 'Assembly line', valuation_account_id: own.id });
  const f = { ...base, db: write(line.db, 'product', base.finished, { property_stock_production: line.id }) };

  const made = make(f.db, f);
  const mo = read(made.db, 'mrp.production', made.id);
  assert.equal(mo.production_location_id, line.id);
  assert.equal(moProductionLocation(made.db, mo).id, line.id);
  // Components go in at their cost (20) and the finished product comes out at it, both against the location's account.
  assert.deepEqual(accountsOf(entries(f.db, made.db)).filter(([a]) => a === own.id).map(([, v]) => v).sort(), [-20, 20]);
  assert.equal(accountsOf(entries(f.db, made.db)).some(([a]) => a === f.cost), false);

  // Operation costs are credited there too (Odoo mrp_account `_post_labour`).
  const wc = create(made.db, 'mrp.workcenter', { name: 'Assembly', costs_hour: 30 });
  const other = order(wc.db, f, { state: 'confirmed' });
  const wo = create(other.db, 'mrp.workorder', { name: 'Assembly', production_id: other.id, workcenter_id: wc.id, state: 'done', time_ids: [{ minutes: 60, date_start: '2026-10-25T08:00:00Z', date_end: '2026-10-25T09:00:00Z' }] });
  const costed = postOperationCost(wo.db, other.id);
  const lines = read(costed, 'account.move', read(costed, 'mrp.production', other.id).operation_cost_move_id).line_ids;
  assert.ok(lines.some((l) => l.account_id === own.id && l.credit === 30));
  assert.equal(lines.some((l) => l.account_id === f.cost), false);

  // Unbuilding sends the product back to its production location, and the components return from the order's.
  const ub = create(made.db, 'mrp.unbuild', { product_id: f.finished, bom_id: f.bom, product_qty: 1, production_id: made.id });
  const undone = unbuild(ub.db, read(ub.db, 'mrp.unbuild', ub.id));
  assert.deepEqual(accountsOf(entries(ub.db, undone)).filter(([a]) => a === own.id).map(([, v]) => v).sort(), [-20, 20]);
  assert.equal(accountsOf(entries(ub.db, undone)).some(([a]) => a === f.cost), false);

  // A production location without an account is used, and the company's production cost account books it.
  const bare = place(made.db, { name: 'Paint shop' });
  const painted = write(bare.db, 'product', f.finished, { property_stock_production: bare.id });
  const again = make(painted, f);
  assert.equal(read(again.db, 'mrp.production', again.id).production_location_id, bare.id);
  assert.deepEqual(accountsOf(entries(painted, again.db)).filter(([a]) => a === f.cost).map(([, v]) => v).sort(), [-20, 20]);
});

test('an order keeps the location it was made with until its product or company changes', () => {
  const f = factory();
  const line = place(f.db, { name: 'Line A' });
  const other = place(line.db, { name: 'Line B' });
  const p = write(other.db, 'product', f.finished, { property_stock_production: line.id });
  const mo = order(p, f);
  assert.equal(read(mo.db, 'mrp.production', mo.id).production_location_id, line.id);
  // Changing the product's location later leaves orders already made as they are, as Odoo stores it.
  const moved = write(mo.db, 'product', f.finished, { property_stock_production: other.id });
  assert.equal(read(moved, 'mrp.production', mo.id).production_location_id, line.id);
  const touched = write(moved, 'mrp.production', mo.id, { product_qty: 2, product_id: f.finished });
  assert.equal(read(touched, 'mrp.production', mo.id).production_location_id, line.id);
  // Choosing another product takes that product's.
  const named = write(touched, 'product', f.component, { property_stock_production: other.id });
  const swapped = write(named, 'mrp.production', mo.id, { product_id: f.component });
  assert.equal(read(swapped, 'mrp.production', mo.id).production_location_id, other.id);
  // An archived location gives way to the company's.
  const archived = write(moved, 'stock.location', other.id, { active: false });
  assert.equal(productionLocationFor(archived, read(archived, 'product', f.finished), 1).id, line.id);
});

test('a backorder goes on at the location of the order it continues', () => {
  const f = factory();
  const first = place(f.db, { name: 'Line 1' });
  const second = place(first.db, { name: 'Line 2' });
  let db = write(second.db, 'product', f.finished, { property_stock_production: first.id });
  const mo = order(db, f, { product_qty: 3 });
  db = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  db = write(db, 'product', f.finished, { property_stock_production: second.id });
  db = write(db, 'mrp.production', mo.id, { qty_producing: 1 });
  db = produce(db, read(db, 'mrp.production', mo.id)).db;
  const rest = search(db, 'mrp.production').find((m) => m.backorder_of === mo.id);
  assert.equal(rest.product_qty, 2);
  assert.equal(rest.production_location_id, first.id);
  // An order of its own uses the product's location of today.
  const other = order(db, f);
  assert.equal(read(other.db, 'mrp.production', other.id).production_location_id, second.id);
});

test('a product cannot move to a company its production location does not belong to', () => {
  const f = factory();
  const here = place(f.db, { name: 'Line 1' });
  const other = createCompany(here.db, { name: 'Second company' });
  const goods = create(other.db, 'product', { name: 'Moved', type: 'goods', company_id: 1, property_stock_production: here.id });
  assert.throws(() => write(goods.db, 'product', goods.id, { company_id: other.id }), /active production location of the product's company/);
  assert.equal(read(write(goods.db, 'product', goods.id, { company_id: other.id, property_stock_production: null }), 'product', goods.id).company_id, other.id);
});

test('each company uses its own production location by default', () => {
  const f = factory();
  const branch = createCompany(f.db, { name: 'Branch' });
  const home = place(branch.db, { name: 'Production' });
  const away = place(home.db, { name: 'Production', company_id: branch.id });
  const line = place(away.db, { name: 'Assembly line' });
  // A product of both companies names a location of the first one.
  const shared = write(line.db, 'product', f.finished, { property_stock_production: line.id });
  const here = order(shared, f, { company_id: 1 });
  const there = order(here.db, f, { company_id: branch.id });
  assert.equal(read(there.db, 'mrp.production', here.id).production_location_id, line.id);
  assert.equal(read(there.db, 'mrp.production', there.id).production_location_id, away.id);
  const product = read(there.db, 'product', f.finished);
  assert.equal(productionLocationFor(there.db, product, branch.id).id, away.id);
  // Without a location of its own anywhere, each company falls back to its own.
  const cleared = write(there.db, 'product', f.finished, { property_stock_production: null });
  assert.equal(productionLocationFor(cleared, read(cleared, 'product', f.finished), 1).id, home.id);
  assert.equal(productionLocationFor(cleared, read(cleared, 'product', f.finished), branch.id).id, away.id);
  // A product of one company cannot name another company's production location.
  const own = write(cleared, 'product', f.finished, { company_id: 1 });
  assert.throws(() => write(own, 'product', f.finished, { property_stock_production: away.id }), /active production location of the product's company/);
});

test('the production location must be an active production location', () => {
  const f = factory();
  const internal = search(f.db, 'stock.location').find((l) => l.usage === 'internal');
  assert.throws(() => write(f.db, 'product', f.finished, { property_stock_production: internal.id }), /active production location/);
  const line = place(f.db, { name: 'Old line', active: false });
  assert.throws(() => write(line.db, 'product', f.finished, { property_stock_production: line.id }), /active production location/);
  const field = models.product.fields.property_stock_production;
  assert.equal(field.domain(read(line.db, 'stock.location', line.id), {}), false);
  assert.equal(field.domain({ usage: 'production', company_id: 1 }, { company_id: 1 }), true);
  assert.equal(field.domain({ usage: 'production', company_id: 2 }, { company_id: 1 }), false);
  const logistics = models.product.form.tabs.find((t) => t.label === 'Inventory').groups.find((g) => g.title === 'Logistics');
  assert.deepEqual(logistics.fields, ['responsible_id', 'property_stock_inventory', 'property_stock_production']);
  assert.equal(models['mrp.production'].fields.production_location_id.relation, 'stock.location');
});

test('a production location may name its own stock valuation account', () => {
  const f = factory();
  const account = create(f.db, 'account.account', { code: '991008', name: 'Line costs', account_type: 'expense', company_id: 1 });
  const line = place(account.db, { name: 'Line', valuation_account_id: account.id });
  assert.equal(read(line.db, 'stock.location', line.id).valuation_account_id, account.id);
  assert.equal(models['stock.location'].fields.valuation_account_id.hideWhen({ usage: 'production' }), false);
  assert.equal(models['stock.location'].fields.valuation_account_id.hideWhen({ usage: 'internal' }), true);
  assert.match(models['stock.location'].fields.valuation_account_id.help, /production location/);
  const internal = create(line.db, 'stock.location', { name: 'Shelf', usage: 'internal', company_id: 1 });
  assert.throws(() => write(internal.db, 'stock.location', internal.id, { valuation_account_id: account.id }), /Only inventory loss and production locations/);
  // A transfer into that location is booked against it, as a scrap or loss location is.
  const pick = create(line.db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', location_dest_id: line.id, move_ids: [{ product_id: f.component, qty: 1 }] });
  const button = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  const done = button.run(pick.db, read(pick.db, 'stock.picking', pick.id)).db;
  assert.equal(balance(done, account.id), 10);
});

test('a submitted production location cannot reroute an order\'s stock entries', () => {
  const base = factory();
  const own = create(base.db, 'account.account', { code: '991009', name: 'Elsewhere', account_type: 'expense', company_id: 1 });
  const line = place(own.db, { name: 'Line A' });
  const elsewhere = place(line.db, { name: 'Line B', valuation_account_id: own.id });
  const f = { ...base, db: write(elsewhere.db, 'product', base.finished, { property_stock_production: line.id }) };
  // On creation the location comes from the product, whatever is submitted.
  const mo = order(f.db, f, { production_location_id: elsewhere.id });
  assert.equal(read(mo.db, 'mrp.production', mo.id).production_location_id, line.id);
  // A write that leaves the product and the company as they are keeps it too.
  const rerouted = write(mo.db, 'mrp.production', mo.id, { production_location_id: elsewhere.id, product_qty: 1 });
  assert.equal(read(rerouted, 'mrp.production', mo.id).production_location_id, line.id);
  const confirmed = confirmMo(rerouted, read(rerouted, 'mrp.production', mo.id));
  const done = produce(confirmed, read(confirmed, 'mrp.production', mo.id)).db;
  assert.equal(read(done, 'mrp.production', mo.id).production_location_id, line.id);
  assert.equal(accountsOf(entries(f.db, done)).some(([a]) => a === own.id), false);

  // An order made before the location was stored gets the one it is completed with, and nothing else.
  const legacy = { ...mo.db, records: { ...mo.db.records, 'mrp.production': mo.db.records['mrp.production'].map((r) => (r.id === mo.id ? { ...r, production_location_id: null } : r)) } };
  const tried = write(legacy, 'mrp.production', mo.id, { production_location_id: elsewhere.id });
  assert.equal(read(tried, 'mrp.production', mo.id).production_location_id, line.id);
  const ready = confirmMo(legacy, read(legacy, 'mrp.production', mo.id));
  const finished = produce(ready, read(ready, 'mrp.production', mo.id)).db;
  assert.equal(read(finished, 'mrp.production', mo.id).production_location_id, line.id);
});

test('an order completed before the location was stored keeps the company\'s production location in its history', () => {
  const base = factory({ tracking: 'lot' });
  const company = place(base.db, { name: 'Virtual Production' });
  const made = make(company.db, base, { lot_name: 'LOT-OLD' });
  // As stored by an older version: completed, without a production location.
  const legacy = { ...made.db, records: { ...made.db.records, 'mrp.production': made.db.records['mrp.production'].map((r) => (r.id === made.id ? { ...r, production_location_id: undefined } : r)) } };
  const line = place(legacy, { name: 'Assembly line' });
  const later = write(line.db, 'product', base.finished, { property_stock_production: line.id });
  const mo = read(later, 'mrp.production', made.id);
  assert.equal(moProductionLocation(later, mo).id, company.id);
  const lot = search(later, 'stock.lot').find((l) => l.product_id === base.finished && l.name === 'LOT-OLD');
  const rows = lotTraceability(later, lot.id).filter((r) => r.document === mo.name);
  assert.deepEqual(rows.map((r) => r.from), ['Virtual Production']);
  // An order still open uses its product's current location.
  const open = { ...mo, state: 'confirmed' };
  assert.equal(moProductionLocation(later, open).id, line.id);
});
