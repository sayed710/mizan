// Relocating stock rows, as measured on Odoo 20 (product 100, WH/OUT/00108, WH/INT/00007-8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { models, writableModelsForApps } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { createCompany } from './models/company.js';
import { quantReservationMap, reservePicking, returnPicking } from './models/picking.js';
import { relocateQuants, requestRelocation } from './models/quant-relocate.js';
import { valuationReport } from './models/valuation.js';
import { ensureMainWarehouse } from './models/warehouse.js';

const pick = (db, id) => read(db, 'stock.picking', id);
const press = (db, id, label) => models['stock.picking'].form.buttons.find((b) => b.label === label).run(db, pick(db, id), undefined, {}).db;
const rowsOf = (db, product) => search(db, 'stock.quant').filter((q) => q.product_id === product && Math.abs(q.quantity) > 1e-8);
const row = (db, product, place, more = {}) => rowsOf(db, product).find((q) => q.location_id === place && Object.entries(more).every(([k, v]) => q[k] === v));
const at = (db, product) => Object.fromEntries(rowsOf(db, product).map((q) => [read(db, 'stock.location', q.location_id).name.split('/').at(-1), q.quantity]));
const clerk = { isAdmin: false, author: 'Clerk', login: 'clerk', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) };
/** The same change sent by a user who is not an administrator must pass the server's checks. */
const synced = (base, next) => { const out = applyDiff(base, diffDb(base, next), clerk); assert.deepEqual(search(out, 'stock.quant').map((q) => q.quantity), search(next, 'stock.quant').map((q) => q.quantity)); return next; };

function env(values = {}) {
  let db = ensureMainWarehouse(seed());
  const stock = search(db, 'stock.warehouse').find((w) => w.code === 'WH').lot_stock_id;
  const add = (name, vals) => { const r = create(db, 'stock.location', { name, usage: 'internal', ...vals }); db = r.db; return r.id; };
  const a = add('A', { parent_id: stock });
  const b = add('B', { parent_id: stock });
  const yard = add('Yard', {});
  const p = create(db, 'product', { name: 'Movable', type: 'goods', qty_available: 0, cost: 10, ...values });
  const usage = (u) => search(p.db, 'stock.location').find((l) => l.usage === u)?.id ?? null;
  return { db: p.db, p: p.id, stock, a, b, yard, outside: usage('customer'), supplier: usage('supplier') };
}
function receive(e, db, lines) {
  const r = create(db, 'stock.picking', { picking_type: 'incoming', state: 'ready', location_id: e.supplier, location_dest_id: e.stock, move_ids: lines.map((l) => ({ product_id: e.p, ...l })) });
  return { id: r.id, db: press(r.db, r.id, 'Validate') };
}
function delivery(e, db, qty, line = {}) {
  const r = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'draft', location_id: e.stock, location_dest_id: e.outside, move_ids: [{ product_id: e.p, qty, ...line }] });
  return { id: r.id, db: reservePicking(r.db, pick(r.db, r.id)) };
}
const relocated = (db) => search(db, 'stock.picking').at(-1);

test('MEASURED: all 10 move although 2 are reserved, and the delivery keeps its 2 at the new place', () => {
  const e = env();
  const base = receive(e, e.db, [{ qty: 10, location_dest_id: e.a }]).db;
  const out = delivery(e, base, 2);
  const db = synced(out.db, relocateQuants(out.db, [row(out.db, e.p, e.a).id], { location_id: e.b, message: 'Shelf broke' }));
  assert.deepEqual(at(db, e.p), { B: 10 });
  assert.deepEqual([relocated(db).state, relocated(db).picking_type, relocated(db).origin], ['done', 'internal', 'Shelf broke']);
  assert.equal(pick(db, out.id).state, 'ready');
  assert.deepEqual(pick(db, out.id).move_ids.map((l) => [l.location_id, l.qty]), [[e.b, 2]]);
  assert.equal(quantReservationMap(db, e.p, 1).get(row(db, e.p, e.b).id), 2);
  assert.deepEqual(valuationReport(db)[e.p], valuationReport(base)[e.p]);
  assert.equal(db.records['stock.valuation.layer'].length, base.records['stock.valuation.layer'].length);
  assert.deepEqual(at(press(db, out.id, 'Validate'), e.p), { B: 8 });
});

test('goods moved out of a delivery\'s source location are released, and other stock is taken when there is some', () => {
  const e = env();
  const one = receive(e, e.db, [{ qty: 10, location_dest_id: e.a }]).db;
  const out = delivery(e, one, 2);
  const gone = synced(out.db, relocateQuants(out.db, [row(out.db, e.p, e.a).id], { location_id: e.yard }));
  assert.equal(relocated(gone).origin, 'Quantity Relocated');
  assert.equal(pick(gone, out.id).state, 'waiting');
  const two = receive(e, out.db, [{ qty: 5, location_dest_id: e.b }]).db;
  const taken = relocateQuants(two, [row(two, e.p, e.a).id], { location_id: e.yard });
  assert.deepEqual([pick(taken, out.id).state, pick(taken, out.id).move_ids[0].location_id], ['ready', e.b]);
});

test('one transfer per source place; rows already there are left out; a count entered before is forgotten', () => {
  const e = env();
  let db = receive(e, e.db, [{ qty: 4, location_dest_id: e.a }, { qty: 3, location_dest_id: e.b }, { qty: 2 }]).db;
  db = write(db, 'stock.quant', row(db, e.p, e.a).id, { inventory_quantity: 9 });
  const before = search(db, 'stock.picking').length;
  const next = synced(db, relocateQuants(db, rowsOf(db, e.p).map((q) => q.id), { location_id: e.b }));
  assert.deepEqual(at(next, e.p), { B: 9 });
  assert.equal(search(next, 'stock.picking').length, before + 2);
  assert.equal(search(next, 'stock.quant').some((q) => q.product_id === e.p && q.inventory_quantity_set), false);
  assert.throws(() => relocateQuants(next, [row(next, e.p, e.b).id], { location_id: e.b }), /Nothing to relocate/);
});

test('lots and serials move by row, and the receipt can still be returned', () => {
  const e = env({ tracking: 'lot' });
  const r = receive(e, e.db, [{ qty: 4, lot_name: 'L1' }, { qty: 6, lot_name: 'L2' }]);
  const lot = (db, name) => search(db, 'stock.lot').find((l) => l.name === name && l.product_id === e.p).id;
  const out = delivery(e, r.db, 4, { lot_name: 'L1' });
  const db = synced(out.db, relocateQuants(out.db, [row(out.db, e.p, e.stock, { lot_id: lot(out.db, 'L1') }).id], { location_id: e.a }));
  assert.deepEqual(at(db, e.p), { A: 4, Stock: 6 });
  assert.deepEqual([pick(db, out.id).state, pick(db, out.id).move_ids[0].lot_name], ['ready', 'L1']);
  const back = returnPicking(press(db, out.id, 'Cancel'), pick(db, r.id));
  let after = back.db;
  if (pick(after, back.id).state === 'draft') after = reservePicking(after, pick(after, back.id));
  assert.deepEqual(at(press(after, back.id, 'Validate'), e.p), {});

  const s = env({ tracking: 'serial' });
  const got = receive(s, s.db, [{ qty: 1, lot_name: 'S1' }]).db;
  assert.deepEqual(at(synced(got, relocateQuants(got, [rowsOf(got, s.p)[0].id], { location_id: s.b })), s.p), { B: 1 });
});

test('a whole package moves with its goods, a part of it arrives loose, and To Package fills another one', () => {
  const e = env();
  const other = create(e.db, 'product', { name: 'Other', type: 'goods', qty_available: 0, cost: 1 });
  const box = create(other.db, 'stock.quant.package', { name: 'BOX-1' });
  const spare = create(box.db, 'stock.quant.package', { name: 'BOX-2' });
  const db = receive(e, spare.db, [{ qty: 4, result_package_id: box.id }, { product_id: other.id, qty: 5, result_package_id: box.id }]).db;
  const own = row(db, e.p, e.stock).id;
  const both = [own, row(db, other.id, e.stock).id];
  const pack = (next, p) => rowsOf(next, p).map((q) => [q.location_id, q.package_id]);
  const whole = synced(db, relocateQuants(db, both, { location_id: e.a }));
  assert.deepEqual([pack(whole, e.p), pack(whole, other.id)], [[[e.a, box.id]], [[e.a, box.id]]]);
  const part = synced(db, relocateQuants(db, [own], { location_id: e.a }));
  assert.deepEqual([pack(part, e.p), pack(part, other.id)], [[[e.a, null]], [[e.stock, box.id]]]);
  const filled = synced(db, relocateQuants(db, [own], { package_id: spare.id }));
  assert.deepEqual([pack(filled, e.p), pack(filled, other.id)], [[[e.stock, spare.id]], [[e.stock, box.id]]]);
  assert.throws(() => relocateQuants(filled, [row(filled, other.id, e.stock).id], { location_id: e.a, package_id: spare.id }), /two locations|different locations|another location/);

  // A delivery holding the packed goods follows them out of the box.
  const out = delivery(e, db, 4);
  assert.equal(pick(out.db, out.id).move_ids[0].package_id, box.id);
  const moved = synced(out.db, relocateQuants(out.db, [own], { location_id: e.a }));
  assert.equal(pick(moved, out.id).state, 'ready');
  assert.deepEqual(at(press(moved, out.id, 'Validate'), e.p), {});
});

test('a request makes a reserved transfer for what others do not hold', () => {
  const e = env();
  const base = receive(e, e.db, [{ qty: 10, location_dest_id: e.a }]).db;
  const out = delivery(e, base, 2);
  const id = row(out.db, e.p, e.a).id;
  const db = synced(out.db, requestRelocation(out.db, [id], { location_id: e.b, message: 'Make room' }));
  const ask = relocated(db);
  assert.deepEqual([ask.state, ask.origin, ask.move_ids[0].qty, ask.location_id, ask.location_dest_id], ['ready', 'Relocation Request: Make room', 8, e.a, e.b]);
  assert.deepEqual(at(db, e.p), { A: 10 });
  assert.throws(() => requestRelocation(db, [id], { location_id: e.b }), /reserved by other transfers/);
  assert.deepEqual(at(press(press(db, ask.id, 'Validate'), out.id, 'Validate'), e.p), { B: 8 });
});

test('refused: no destination, other places, other companies and empty rows; a forged quantity does not sync', () => {
  const e = env();
  const base = receive(e, e.db, [{ qty: 10, location_dest_id: e.a }]).db;
  const id = row(base, e.p, e.a).id;
  assert.throws(() => relocateQuants(base, [id], {}), /Select a location or a package/);
  assert.throws(() => relocateQuants(base, [id], { location_id: e.outside }), /internal location/);
  assert.throws(() => relocateQuants(base, [999], { location_id: e.b }), /not accessible/);
  const branch = createCompany(base, { name: 'Branch' });
  const far = create(branch.db, 'stock.location', { name: 'Far', usage: 'internal', company_id: branch.id });
  assert.throws(() => relocateQuants(far.db, [id], { location_id: far.id }), /same company/);
  const next = relocateQuants(base, [id], { location_id: e.b });
  assert.throws(() => relocateQuants(next, [id], { location_id: e.b }), /positive quantity/);
  const forged = { ...next, records: { ...next.records, 'stock.quant': next.records['stock.quant'].map((q) => (q.product_id === e.p && q.location_id === e.b ? { ...q, quantity: 50 } : q)) } };
  assert.throws(() => applyDiff(base, diffDb(base, forged), clerk));
});

test('the Relocate window offers now or a request, on the list and the row', () => {
  const e = env();
  const base = receive(e, e.db, [{ qty: 10, location_dest_id: e.a }]).db;
  const def = models['stock.quant'];
  const action = def.listActions.find((a) => a.label === 'Relocate');
  const button = def.form.buttons.find((b) => b.label === 'Relocate');
  const id = row(base, e.p, e.a).id;
  assert.deepEqual(action.wizard(base, [id]).fields.filter((f) => f.name !== 'package_id').map((f) => f.name), ['mode', 'location_id', 'message']);
  assert.deepEqual(at(action.run(base, [id], { mode: 'now', location_id: e.b }), e.p), { B: 10 });
  assert.deepEqual(at(button.run(base, read(base, 'stock.quant', id), { mode: 'request', location_id: e.b }).db, e.p), { A: 10 });
});

test('review: a container moved whole keeps its inner boxes; a request into a box elsewhere is refused; orders look again', () => {
  const e = env();
  const crate = create(e.db, 'stock.quant.package', { name: 'CRATE' });
  const inner = create(crate.db, 'stock.quant.package', { name: 'INNER', parent_package_id: crate.id });
  let db = receive(e, inner.db, [{ qty: 4, result_package_id: inner.id }]).db;
  db = write(db, 'stock.quant.package', inner.id, { parent_package_id: crate.id });
  const moved = relocateQuants(db, [row(db, e.p, e.stock).id], { location_id: e.a });
  assert.deepEqual([row(moved, e.p, e.a)?.package_id, read(moved, 'stock.quant.package', inner.id).parent_package_id], [inner.id, crate.id]);

  const box = create(moved, 'stock.quant.package', { name: 'ELSEWHERE' });
  const more = receive(e, box.db, [{ qty: 2 }]).db;
  const loose = rowsOf(more, e.p).find((q) => q.location_id === e.stock && !q.package_id).id;
  assert.throws(() => requestRelocation(more, [loose], { package_id: inner.id }), /two locations/);

  const bom = create(more, 'mrp.bom', { name: 'Kit', product_id: create(more, 'product', { name: 'Kit', type: 'goods', qty_available: 0 }).id, product_qty: 1, components: [{ product_id: e.p, qty: 2 }] });
  const order = create(bom.db, 'mrp.production', { product_id: read(bom.db, 'mrp.bom', bom.id).product_id, bom_id: bom.id, product_qty: 1 });
  const confirmed = models['mrp.production'].form.buttons.find((b) => b.label === 'Confirm').run(order.db, read(order.db, 'mrp.production', order.id)).db;
  assert.equal(read(confirmed, 'mrp.production', order.id).components_availability, 'available');
  const away = relocateQuants(confirmed, rowsOf(confirmed, e.p).filter((q) => q.location_id !== e.yard).map((q) => q.id), { location_id: e.yard });
  assert.equal(read(away, 'mrp.production', order.id).components_availability, 'waiting');
});
