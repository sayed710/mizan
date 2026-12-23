import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, setActiveCompany } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse, createOrderTransfers } from './models/warehouse.js';
import { pickingTypeOf, WAREHOUSE_TYPES } from './models/picking-type.js';
import { returnPicking } from './models/picking.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, today } from './models/common.js';
import { newDefaults } from './views/formDefaults.js';
import { saveFormRecord } from './views/formSave.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);
const type = (db, id) => read(db, 'stock.picking.type', id);
const transfers = (db, origin) => search(db, 'stock.picking').filter((p) => p.origin === origin).sort((a, b) => a.id - b.id);
const line = (qty, product = 7) => [{ product_id: product, qty }];
const validate = (db, id) => run(db, 'stock.picking', id, 'Validate').db;
const configured = (vals = {}) => {
  const db = ensureMainWarehouse(seed());
  return Object.keys(vals).length ? write(db, 'stock.warehouse', wh(db).id, vals) : db;
};

test('initializing a warehouse creates its operation types, linked both ways and in step with its locations', () => {
  const db = configured();
  const w = wh(db);
  for (const [field] of WAREHOUSE_TYPES) assert.ok(w[field], field);
  const receipts = type(db, w.in_type_id);
  const deliveries = type(db, w.out_type_id);
  assert.deepEqual([receipts.name, receipts.code, receipts.sequence_code, receipts.warehouse_id, receipts.company_id], ['Receipts', 'incoming', 'WH/IN/', w.id, 1]);
  assert.deepEqual([deliveries.name, deliveries.code, deliveries.sequence_code], ['Delivery Orders', 'outgoing', 'WH/OUT/']);
  assert.equal(receipts.return_picking_type_id, deliveries.id);
  assert.equal(deliveries.return_picking_type_id, receipts.id);
  assert.equal(read(db, 'stock.location', receipts.default_location_src_id).usage, 'supplier');
  assert.equal(read(db, 'stock.location', deliveries.default_location_dest_id).usage, 'customer');
  assert.equal(receipts.default_location_dest_id, w.lot_stock_id);
  assert.equal(deliveries.default_location_src_id, w.lot_stock_id);
  assert.deepEqual([type(db, w.int_type_id).code, type(db, w.pick_type_id).code, type(db, w.pack_type_id).code], ['internal', 'internal', 'internal']);
  assert.deepEqual([receipts.reservation_method, receipts.create_backorder, receipts.use_create_lots, receipts.use_existing_lots], ['at_confirm', 'ask', true, false]);
  assert.deepEqual([deliveries.use_create_lots, deliveries.use_existing_lots], [false, true]);
  // One-step flows keep the pick, pack, quality and storage steps archived.
  assert.deepEqual(['pick_type_id', 'pack_type_id', 'qc_type_id', 'store_type_id'].map((f) => type(db, w[f]).active), [false, false, false, false]);
  assert.equal(type(db, w.int_type_id).active, true);
  assert.equal(read(db, 'stock.picking.type', w.in_type_id).display_name, 'Main Warehouse: Receipts');
  assert.strictEqual(ensureMainWarehouse(db), db, 'initialization stays idempotent');
  // Three steps each way: Input, Quality Control and Pack/Output take part, and the default locations follow.
  const three = write(db, 'stock.warehouse', w.id, { reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  assert.deepEqual(['pick_type_id', 'pack_type_id', 'qc_type_id', 'store_type_id'].map((f) => type(three, w[f]).active), [true, true, true, true]);
  assert.equal(type(three, w.in_type_id).default_location_dest_id, w.wh_input_stock_loc_id);
  assert.equal(type(three, w.out_type_id).default_location_src_id, w.wh_output_stock_loc_id);
  assert.equal(type(three, w.pick_type_id).default_location_dest_id, w.wh_pack_stock_loc_id);
  assert.equal(type(three, w.store_type_id).default_location_src_id, w.wh_qc_stock_loc_id);
  assert.equal(search(three, 'stock.picking.type', { includeArchived: true }).length, search(db, 'stock.picking.type', { includeArchived: true }).length);
  // Archiving the warehouse archives its step types too.
  const archived = write(three, 'stock.warehouse', w.id, { active: false });
  assert.deepEqual(['pick_type_id', 'qc_type_id'].map((f) => type(archived, w[f]).active), [false, false]);
});

test('receipts, multi-step flows, backorders and returns take their warehouse operation type and keep the code in step', () => {
  let db = configured({ reception_steps: 'three_steps', delivery_steps: 'pick_pack_ship' });
  const w = wh(db);
  db = createOrderTransfers(db, { type: 'incoming', warehouse_id: w.id, origin: 'Typed receipt', lines: line(10) });
  const [input] = transfers(db, 'Typed receipt');
  assert.deepEqual([input.picking_type_id, input.picking_type, transfers(db, 'Typed receipt').length], [w.in_type_id, 'incoming', 1]);
  // Partial receipt: the backorder keeps the receipt's type; the done part is pushed to quality control.
  db = write(db, 'stock.picking', input.id, { move_ids: [{ product_id: 7, qty: 10, quantity: 4 }] });
  globalThis.confirm = () => true;
  try { db = validate(db, input.id); } finally { delete globalThis.confirm; }
  const backorder = search(db, 'stock.picking').find((p) => p.backorder_id === input.id);
  assert.equal(backorder.picking_type_id, w.in_type_id);
  const qc = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === input.id);
  assert.deepEqual([qc.picking_type_id, qc.picking_type], [w.qc_type_id, 'internal']);
  assert.deepEqual(search(db, 'stock.picking').filter((p) => p.move_orig_picking_id === backorder.id), [], 'the backorder pushes its own steps once done');
  db = validate(db, qc.id);
  const stock = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === qc.id);
  assert.deepEqual([stock.picking_type_id, stock.picking_type], [w.store_type_id, 'internal']);
  db = validate(db, stock.id);
  // Delivery in three steps: pick, pack, ship, each pushed from the step before.
  db = createOrderTransfers(db, { type: 'outgoing', warehouse_id: w.id, origin: 'Typed delivery', lines: line(2) });
  const [pick] = transfers(db, 'Typed delivery');
  db = validate(db, pick.id);
  const pack = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pick.id);
  db = validate(db, pack.id);
  const out = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === pack.id);
  assert.deepEqual([pick.picking_type_id, pack.picking_type_id, out.picking_type_id], [w.pick_type_id, w.pack_type_id, w.out_type_id]);
  assert.deepEqual([pick.picking_type, pack.picking_type, out.picking_type], ['internal', 'internal', 'outgoing']);
  db = validate(db, out.id);
  // A return takes the original type's return operation type: a delivery comes back as a receipt.
  const returned = returnPicking(db, read(db, 'stock.picking', out.id));
  assert.equal(read(returned.db, 'stock.picking', returned.id).picking_type_id, w.in_type_id);
  assert.equal(read(returned.db, 'stock.picking', returned.id).picking_type, 'incoming');
});

test('a transfer created by hand derives its type of operation from the operation type, and a mismatch is refused', () => {
  let db = configured();
  const w = wh(db);
  const made = create(db, 'stock.picking', { picking_type_id: w.int_type_id, move_ids: line(1) });
  db = made.db;
  assert.equal(read(db, 'stock.picking', made.id).picking_type, 'internal');
  // Choosing another operation type on a draft sets its code and default locations, as Odoo's onchange does.
  db = write(db, 'stock.picking', made.id, { picking_type_id: w.out_type_id });
  const changed = read(db, 'stock.picking', made.id);
  assert.equal(changed.picking_type, 'outgoing');
  assert.equal(changed.location_id, w.lot_stock_id);
  assert.equal(read(db, 'stock.location', changed.location_dest_id).usage, 'customer');
  // Changing only the code moves the transfer to the matching operation type of the same warehouse.
  db = write(db, 'stock.picking', made.id, { picking_type: 'incoming' });
  assert.equal(read(db, 'stock.picking', made.id).picking_type_id, w.in_type_id);
  assert.throws(() => create(db, 'stock.picking', { picking_type: 'outgoing', picking_type_id: w.in_type_id, move_ids: line(1) }), /does not match/);
  // Without a warehouse id or locations, a new transfer takes the company's main warehouse type.
  const plain = create(db, 'stock.picking', { picking_type: 'outgoing', move_ids: line(1) });
  assert.equal(read(plain.db, 'stock.picking', plain.id).picking_type_id, w.out_type_id);
});

test('transfers and warehouses stored before operation types keep working and still count in the overview', () => {
  // Stored data from before operation types: no types, no warehouse links, transfers without picking_type_id.
  const fresh = seed();
  const strip = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith('type_id')));
  let db = { ...fresh, records: { ...fresh.records, 'stock.picking.type': [], 'stock.picking': fresh.records['stock.picking'].map(strip), 'stock.warehouse': fresh.records['stock.warehouse'].map(strip) } };
  const legacy = search(db, 'stock.picking').find((p) => p.state === 'ready');
  assert.equal(legacy.picking_type_id, undefined);
  assert.equal(pickingTypeOf(db, legacy), null, 'nothing to resolve until the warehouse has operation types');
  db = validate(db, legacy.id);
  assert.equal(read(db, 'stock.picking', legacy.id).state, 'done', 'a stored transfer validates as before');
  // The next transfer creates the warehouse's operation types; stored transfers count under them without a rewrite.
  const next = create(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', move_ids: line(1) });
  db = next.db;
  const w = wh(db);
  assert.equal(read(db, 'stock.picking', next.id).picking_type_id, w.out_type_id);
  assert.equal(read(db, 'stock.picking', legacy.id).picking_type_id, undefined, 'no migration rewrites stored transfers');
  assert.equal(pickingTypeOf(db, read(db, 'stock.picking', legacy.id)), w.out_type_id);
  const ready = search(db, 'stock.picking').filter((p) => p.state === 'ready' && p.picking_type === 'outgoing').length;
  assert.equal(type(db, w.out_type_id).count_picking_ready, ready);
});

test('overview counts: ready, waiting, late and backorders by operation type; cancelled and done are left out', () => {
  let db = configured();
  // Only the transfers of this test: the seed's own transfers are moved to another company.
  db = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => ({ ...p, company_id: 99 })) } };
  const w = wh(db);
  const add = (vals) => { const res = create(db, 'stock.picking', { picking_type: 'outgoing', move_ids: line(1), ...vals }); db = res.db; return res.id; };
  add({ state: 'ready', scheduled_date: addDays(today(), 2) });
  add({ state: 'ready', scheduled_date: addDays(today(), -3) });
  add({ state: 'waiting', scheduled_date: today() });
  const first = add({ state: 'ready', scheduled_date: today() });
  add({ state: 'waiting', backorder_id: first, scheduled_date: addDays(today(), -1) });
  add({ state: 'draft' });
  const cancelled = add({ state: 'ready' });
  db = write(db, 'stock.picking', cancelled, { state: 'cancel' });
  add({ picking_type: 'incoming', state: 'ready' });
  const out = type(db, w.out_type_id);
  assert.deepEqual([out.count_picking_ready, out.count_picking_waiting, out.count_picking_late, out.count_picking_backorders, out.count_picking_draft, out.count_picking], [3, 2, 2, 1, 1, 5]);
  assert.equal(type(db, w.in_type_id).count_picking_ready, 1);
});

test('scrap and inventory moves recorded as done transfers get no operation type', () => {
  let db = configured();
  const w = wh(db);
  const before = new Set(search(db, 'stock.picking').map((p) => p.id));
  const scrap = create(db, 'stock.scrap', { product_id: 7, scrap_qty: 1, location_id: w.lot_stock_id });
  db = run(scrap.db, 'stock.scrap', scrap.id, 'Validate').db;
  const recorded = search(db, 'stock.picking').filter((p) => !before.has(p.id));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].picking_type_id, undefined);
  assert.equal(read(db, 'stock.location', recorded[0].location_dest_id).usage, 'inventory');
  assert.equal(read(db, 'res.company', 1).scrap_location_id, recorded[0].location_dest_id);
});

test('dropship transfers take the company Dropship operation type', () => {
  let db = configured();
  const vendor = search(db, 'res.partner')[0];
  const customer = search(db, 'res.partner')[1];
  const po = create(db, 'purchase.order', { partner_id: vendor.id, dropship_partner_id: customer.id, order_line: [{ product_id: 7, qty: 2, price_unit: 5 }] });
  db = run(po.db, 'purchase.order', po.id, 'Confirm Order').db;
  const drop = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  const dropType = type(db, drop.picking_type_id);
  assert.deepEqual([drop.picking_type, dropType.code, dropType.name, dropType.warehouse_id], ['dropship', 'dropship', 'Dropship', null]);
  assert.equal(read(db, 'stock.location', drop.location_id).usage, 'supplier');
  assert.equal(read(db, 'stock.location', drop.location_dest_id).usage, 'customer');
});

test('two companies: each warehouse has its own operation types and a transfer cannot take another company type', () => {
  let db = configured();
  const company = createCompany(db, { name: 'Second company' });
  db = company.db;
  setActiveCompany(company.id);
  try {
    db = ensureMainWarehouse(db, company.id);
  } finally { setActiveCompany(null); }
  const w1 = wh(db, 1);
  const w2 = wh(db, company.id);
  assert.notEqual(w1.out_type_id, w2.out_type_id);
  assert.equal(type(db, w2.out_type_id).company_id, company.id);
  const second = create(db, 'stock.picking', { company_id: company.id, picking_type: 'outgoing', move_ids: line(1) });
  assert.equal(read(second.db, 'stock.picking', second.id).picking_type_id, w2.out_type_id);
  assert.throws(() => write(second.db, 'stock.picking', second.id, { picking_type_id: w1.out_type_id }), /transfer company/);
  assert.throws(() => write(db, 'stock.picking.type', w2.out_type_id, { company_id: 1 }), /forbidden/);
  assert.throws(() => write(db, 'stock.picking.type', w2.out_type_id, { warehouse_id: w1.id }), /operation type company/);
});

test('sync replay: the server accepts warehouse operation types and typed transfers, and refuses a forged type', () => {
  const base = seed();
  let db = ensureMainWarehouse(base);
  const w = wh(db);
  db = createOrderTransfers(db, { type: 'incoming', warehouse_id: w.id, origin: 'Synced', lines: line(3) });
  const replayed = applyDiff(base, diffDb(base, db), { isAdmin: false });
  const synced = transfers(replayed, 'Synced')[0];
  assert.equal(synced.picking_type_id, w.in_type_id);
  assert.equal(read(replayed, 'stock.warehouse', w.id).in_type_id, w.in_type_id);
  const forged = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => (p.id === synced.id ? { ...p, picking_type_id: w.out_type_id } : p)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: false }), /does not match/);
  const done = validate(db, synced.id);
  assert.equal(transfers(applyDiff(db, diffDb(db, done), { isAdmin: false }), 'Synced')[0].state, 'done');
});

test('a transfer entered on the form takes the next number of its operation type', () => {
  let db = configured();
  for (const [field, picking_type, prefix] of [['in_type_id', 'incoming', 'WH/IN/'], ['int_type_id', 'internal', 'WH/INT/']]) {
    const before = search(db, 'stock.picking', { includeArchived: true }).filter((p) => p.name.startsWith(prefix)).map((p) => Number(p.name.slice(prefix.length)));
    const form = newDefaults(db, 'stock.picking', { defaults: { picking_type } }, new URLSearchParams(), null);
    const saved = saveFormRecord(db, 'stock.picking', null, { ...form, picking_type_id: wh(db)[field], move_ids: line(1) });
    db = saved.db;
    assert.equal(read(db, 'stock.picking', saved.id).name, `${prefix}${String(Math.max(0, ...before) + 1).padStart(5, '0')}`);
  }
});
