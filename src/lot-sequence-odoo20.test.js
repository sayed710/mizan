import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { generateSerialsOrLots, lotDeliveryIds } from './models/lot-expiry.js';
import { returnPicking } from './models/picking.js';
import { applyInventory } from './models/quant.js';
import { advanceAfterGenerate, generateLotNames, sequenceNextChar, takeSequence } from './models/lot-sequence.js';
import { applyDiff, diffDb } from './sync.js';
import { modelsForApps, writableModelsForApps } from './models/index.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => button(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);
const seqOf = (db, productId) => read(db, 'ir.sequence', read(db, 'product', productId).lot_sequence_id);
const wizardDefault = (db, picking, name) => button('stock.picking', 'Generate Serials/Lots').wizard(db, picking).fields.find((f) => f.name === name).default;

test('ir.sequence: next name pads the number between prefix and suffix, interpolates dates and refuses bad settings', () => {
  const seq = { name: 'S', prefix: 'SN/%(year)s/', suffix: '-X', padding: 5, number_increment: 1, number_next_actual: 42 };
  const date = new Date(2026, 11, 21, 9, 5, 7);
  assert.equal(sequenceNextChar(seq, 42, date), 'SN/2026/00042-X');
  assert.equal(sequenceNextChar({ ...seq, prefix: '%(y)s%(month)s%(day)s-%(doy)s-%(h24)s%(min)s%(sec)s %(isoweek)s/', suffix: '' }, 7, date), '261221-355-090507 52/00007');
  assert.equal(sequenceNextChar({ ...seq, prefix: '100%%-', suffix: '' }, 1, date), '100%-00001');
  assert.equal(sequenceNextChar({ ...seq, prefix: '', suffix: '', padding: 0 }, 123, date), '123');
  assert.equal(sequenceNextChar({ ...seq, prefix: '', suffix: '', padding: 3 }, 12345, date), '12345');

  let db = seed();
  const ok = create(db, 'ir.sequence', { name: 'Lots', prefix: 'L-', padding: 4 });
  db = ok.db;
  const stored = read(db, 'ir.sequence', ok.id);
  assert.equal(stored.number_next_actual, 1);
  assert.equal(stored.number_increment, 1);
  assert.equal(stored.company_id, undefined, 'lot sequences are shared by every company, as Odoo creates them without a company');
  const taken = takeSequence(db, ok.id);
  assert.equal(taken.name, 'L-0001');
  assert.equal(read(taken.db, 'ir.sequence', ok.id).number_next_actual, 2);

  assert.throws(() => create(db, 'ir.sequence', { name: 'Bad', prefix: 'X%(nope)s' }), /Invalid prefix or suffix/);
  assert.throws(() => create(db, 'ir.sequence', { name: 'Bad', suffix: '50%' }), /Invalid prefix or suffix/);
  assert.throws(() => create(db, 'ir.sequence', { name: 'Bad', padding: -1 }), /Sequence size/);
  assert.throws(() => create(db, 'ir.sequence', { name: 'Bad', number_increment: 0 }), /Step/);
  assert.throws(() => create(db, 'ir.sequence', { name: 'Bad', number_next_actual: 1.5 }), /Next number/);
  assert.throws(() => create(db, 'ir.sequence', { prefix: 'A' }), /Name is required/);
});

test('product: Custom Lot/Serial finds or creates the sequence, products with one prefix share it, and an empty one clears it', () => {
  let db = seed();
  const phone = create(db, 'product', { name: 'Phone', type: 'goods', tracking: 'serial', serial_prefix_format: 'SN-' });
  db = phone.db;
  const p = read(db, 'product', phone.id);
  const seq = read(db, 'ir.sequence', p.lot_sequence_id);
  assert.deepEqual([seq.name, seq.code, seq.prefix, seq.padding, seq.number_increment, seq.number_next_actual], ['Phone Serial Sequence', 'stock.lot.serial', 'SN-', 7, 1, 1]);
  assert.equal(p.serial_prefix_format, 'SN-');
  assert.equal(p.next_serial, 'SN-0000001');
  assert.equal(models.product.fields.serial_prefix_format.hideWhen(p), false);

  // The same prefix on another product reuses the sequence (Odoo searches ir.sequence by prefix).
  const tablet = create(db, 'product', { name: 'Tablet', type: 'goods', tracking: 'serial', serial_prefix_format: 'SN-' });
  db = tablet.db;
  assert.equal(read(db, 'product', tablet.id).lot_sequence_id, p.lot_sequence_id);
  assert.equal(search(db, 'ir.sequence').length, 1);

  // Saving the form again with the unchanged prefix (and a new name) creates nothing.
  db = write(db, 'product', phone.id, { name: 'Phone X', serial_prefix_format: 'SN-' });
  assert.equal(search(db, 'ir.sequence').length, 1);
  assert.equal(read(db, 'product', phone.id).lot_sequence_id, p.lot_sequence_id);

  db = write(db, 'product', phone.id, { serial_prefix_format: 'PH-' });
  const ph = seqOf(db, phone.id);
  assert.deepEqual([ph.prefix, ph.name], ['PH-', 'Phone X Serial Sequence']);
  assert.equal(search(db, 'ir.sequence').length, 2);

  db = write(db, 'product', phone.id, { serial_prefix_format: '' });
  const cleared = read(db, 'product', phone.id);
  assert.equal(cleared.lot_sequence_id, null);
  assert.equal(cleared.serial_prefix_format, '');
  assert.equal(cleared.next_serial, '');

  const plain = create(db, 'product', { name: 'Plain', type: 'goods', tracking: 'none' });
  assert.equal(models.product.fields.serial_prefix_format.hideWhen(read(plain.db, 'product', plain.id)), true);
  assert.ok(models.product.form.groups.some((g) => g.includes('serial_prefix_format') && g.includes('next_serial')));
});

test('generate_lot_names keeps the sequence prefix and suffix aside, as Odoo does', () => {
  const seq = { name: 'S', prefix: 'B7-', suffix: '-R2', padding: 4, number_increment: 1, number_next_actual: 1 };
  assert.deepEqual(generateLotNames('B7-0009-R2', 3, seq), ['B7-0009-R2', 'B7-0010-R2', 'B7-0011-R2']);
  // Without the sequence the last digit group (the suffix's 2) would count up.
  assert.deepEqual(generateLotNames('B7-0009-R2', 2), ['B7-0009-R2', 'B7-0009-R3']);
  // A name that does not carry the sequence's prefix or suffix is counted as typed.
  assert.deepEqual(generateLotNames('X-9', 2, seq), ['X-9', 'X-10']);
  assert.deepEqual(generateLotNames('B7-', 2, seq), ['B7-0', 'B7-1']);
  assert.deepEqual(generateLotNames('ABC', 2), ['ABC0', 'ABC1']);
  assert.deepEqual(generateLotNames('LOT99999999999999999999', 2), ['LOT99999999999999999999', 'LOT100000000000000000000']);
  assert.deepEqual(generateLotNames('1A01', 2), ['1A01', '1A02']);
});

test('Generate Serials/Lots offers the product sequence, names from it and moves the sequence past the generated numbers', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const phone = create(db, 'product', { name: 'Phone', type: 'goods', tracking: 'serial', serial_prefix_format: 'SN-' });
  const plain = create(phone.db, 'product', { name: 'Plain Serial', type: 'goods', tracking: 'serial' });
  const flour = create(plain.db, 'product', { name: 'Flour', type: 'goods', tracking: 'lot', serial_prefix_format: 'FL' });
  db = flour.db;

  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [
    { product_id: phone.id, qty: 3 }, { product_id: plain.id, qty: 2 }, { product_id: flour.id, qty: 10 },
  ] });
  db = rec.db;
  const picking = read(db, 'stock.picking', rec.id);
  assert.equal(wizardDefault(db, picking, 'first_lot'), 'SN-0000001');
  const spec = button('stock.picking', 'Generate Serials/Lots').wizard(db, picking);
  assert.equal(spec.onchange({ line_index: '2' }, 'line_index').first_lot, 'FL0000001');
  assert.equal(spec.onchange({ line_index: '1' }, 'line_index').first_lot, undefined, 'a product without a sequence offers nothing, as before');

  db = generateSerialsOrLots(db, picking, { line_index: 0, first_lot: 'SN-0000001', serial_count: 3 });
  assert.deepEqual(read(db, 'stock.picking', rec.id).move_ids.filter((m) => m.product_id === phone.id).map((m) => m.lot_name), ['SN-0000001', 'SN-0000002', 'SN-0000003']);
  assert.equal(seqOf(db, phone.id).number_next_actual, 4);
  assert.equal(read(db, 'product', phone.id).next_serial, 'SN-0000004');

  // A typed first number that the sequence did not offer leaves the sequence alone.
  const lotIndex = read(db, 'stock.picking', rec.id).move_ids.findIndex((m) => m.product_id === flour.id);
  db = generateSerialsOrLots(db, read(db, 'stock.picking', rec.id), { line_index: lotIndex, first_lot: 'FL0000050', lot_qty: 4, total_qty: 10 });
  assert.deepEqual(read(db, 'stock.picking', rec.id).move_ids.filter((m) => m.product_id === flour.id).map((m) => [m.lot_name, m.qty]), [['FL0000050', 4], ['FL0000051', 4], ['FL0000052', 2]]);
  assert.equal(seqOf(db, flour.id).number_next_actual, 1);

  // Lots are created from the generated names on validation, without moving the sequence again.
  const plainIndex = read(db, 'stock.picking', rec.id).move_ids.findIndex((m) => m.product_id === plain.id);
  db = generateSerialsOrLots(db, read(db, 'stock.picking', rec.id), { line_index: plainIndex, first_lot: 'P-01', serial_count: 2 });
  db = run(db, 'stock.picking', rec.id, 'Validate').db;
  assert.deepEqual(search(db, 'stock.lot').filter((l) => l.product_id === phone.id).map((l) => l.name), ['SN-0000001', 'SN-0000002', 'SN-0000003']);
  assert.deepEqual(search(db, 'stock.lot').filter((l) => l.product_id === plain.id).map((l) => l.name), ['P-01', 'P-02']);
  assert.equal(seqOf(db, phone.id).number_next_actual, 4);

  const rec2 = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: phone.id, qty: 2 }] });
  assert.equal(wizardDefault(rec2.db, read(rec2.db, 'stock.picking', rec2.id), 'first_lot'), 'SN-0000004');
});

test('advanceAfterGenerate follows Odoo: the offered number or the one just taken move the sequence by the count', () => {
  let db = seed();
  const s = create(db, 'ir.sequence', { name: 'S', prefix: 'A', padding: 3, number_next_actual: 5 });
  db = s.db;
  const seq = () => read(db, 'ir.sequence', s.id);
  db = advanceAfterGenerate(db, seq(), 'A005', 2);
  assert.equal(seq().number_next_actual, 7);
  db = advanceAfterGenerate(db, seq(), 'A006', 3); // the number taken just before (the lot form's proposal)
  assert.equal(seq().number_next_actual, 9);
  db = advanceAfterGenerate(db, seq(), 'A100', 3);
  assert.equal(seq().number_next_actual, 9);
});

test('a lot created without a name takes the next number of its product sequence; without a sequence the name stays required', () => {
  let db = seed();
  const phone = create(db, 'product', { name: 'Phone', type: 'goods', tracking: 'serial', serial_prefix_format: 'IMEI' });
  db = phone.db;
  const first = create(db, 'stock.lot', { product_id: phone.id });
  db = first.db;
  assert.equal(read(db, 'stock.lot', first.id).name, 'IMEI0000001');
  assert.equal(seqOf(db, phone.id).number_next_actual, 2);

  // The form proposes the next number when a product is picked; saving it takes that number.
  const proposed = models['stock.lot'].onchange({ product_id: phone.id, name: '' }, 'product_id', db, {});
  assert.equal(proposed.name, 'IMEI0000002');
  const second = create(db, 'stock.lot', { product_id: phone.id, name: proposed.name });
  db = second.db;
  assert.equal(seqOf(db, phone.id).number_next_actual, 3);
  assert.equal(models['stock.lot'].onchange({ product_id: phone.id, name: 'MINE' }, 'product_id', db, {}).name, undefined);

  // Any other typed name does not consume the sequence.
  const typed = create(db, 'stock.lot', { product_id: phone.id, name: 'CUSTOM-1' });
  db = typed.db;
  assert.equal(seqOf(db, phone.id).number_next_actual, 3);

  const plain = create(db, 'product', { name: 'Plain', type: 'goods', tracking: 'lot' });
  assert.throws(() => create(plain.db, 'stock.lot', { product_id: plain.id }), /is required/);
  assert.equal(models['stock.lot'].onchange({ product_id: plain.id, name: '' }, 'product_id', plain.db, {}).name, undefined);
});

test('lot customers: done deliveries add their partner once, receipts and counts add none, and the Deliveries button lists them', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Tracked', type: 'goods', tracking: 'lot', cost: 5 });
  db = p.db;
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, partner_id: 2, state: 'ready', move_ids: [{ product_id: p.id, qty: 10, lot_name: 'L1' }] });
  db = run(rec.db, 'stock.picking', rec.id, 'Validate').db;
  const lot = () => search(db, 'stock.lot').find((l) => l.name === 'L1');
  assert.deepEqual(lot().partner_ids, []);
  assert.deepEqual(lotDeliveryIds(db, lot()), []);
  const smart = models['stock.lot'].form.smart.find((s) => s.label === 'Deliveries');
  assert.equal(smart.when(lot(), db), false, 'the button is hidden while the lot has no delivery');

  const d1 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 1, state: 'ready', move_ids: [{ product_id: p.id, qty: 2, lot_name: 'L1' }] });
  db = run(d1.db, 'stock.picking', d1.id, 'Validate').db;
  const d2 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 3, state: 'ready', move_ids: [{ product_id: p.id, qty: 1, lot_name: 'L1' }] });
  db = run(d2.db, 'stock.picking', d2.id, 'Validate').db;
  const d3 = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 1, state: 'ready', move_ids: [{ product_id: p.id, qty: 1, lot_name: 'L1' }] });
  db = run(d3.db, 'stock.picking', d3.id, 'Validate').db;
  assert.deepEqual(lot().partner_ids, [1, 3]);

  // A return of a delivery brings the lot back without touching its customers.
  const ret = returnPicking(db, read(db, 'stock.picking', d2.id));
  db = run(ret.db, 'stock.picking', ret.id, 'Validate').db;
  assert.equal(read(db, 'stock.picking', ret.id).state, 'done');
  assert.deepEqual(lot().partner_ids, [1, 3]);

  // A count that lowers the lot is an outgoing transfer without partner: not a delivery.
  const quant = search(db, 'stock.quant').find((q) => q.lot_id === lot().id && q.quantity > 0);
  const before = lot().qty;
  db = write(db, 'stock.quant', quant.id, { inventory_quantity: quant.quantity - 1, inventory_quantity_set: true });
  db = applyInventory(db, [quant.id]);
  assert.equal(lot().qty, before - 1);
  assert.ok(search(db, 'stock.picking').some((x) => x.origin === 'Physical Inventory' && x.picking_type === 'outgoing' && x.state === 'done'));
  assert.deepEqual(lot().partner_ids, [1, 3]);

  assert.deepEqual(lotDeliveryIds(db, lot()), [d1.id, d2.id, d3.id]);
  assert.equal(smart.when(lot(), db), true);
  assert.deepEqual(smart.ids(db, lot()), [d1.id, d2.id, d3.id]);
  assert.equal(smart.target, 'inventory/transfers');
  assert.equal(read(db, 'stock.lot', lot().id).delivery_count, 3);
  assert.ok(models['stock.lot'].form.groups[0].includes('partner_ids'));

  // Customers stay editable, as in Odoo.
  db = write(db, 'stock.lot', lot().id, { partner_ids: [3] });
  assert.deepEqual(lot().partner_ids, [3]);
});

test('lot deliveries follow the lots produced from it and count transfers to a customer or transit location', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const comp = create(db, 'product', { name: 'Chip', type: 'goods', tracking: 'lot' });
  const fin = create(comp.db, 'product', { name: 'Board', type: 'goods', tracking: 'serial' });
  const transitLoc = create(fin.db, 'stock.location', { name: 'Inter-company transit', usage: 'transit', company_id: 1 });
  db = transitLoc.db;
  const loc = (usage) => search(db, 'stock.location', { includeArchived: true }).find((l) => l.usage === usage && (l.company_id ?? 1) === 1)?.id;
  const nextId = (model) => (db.seq[model] ?? 0) + 1;
  const put = (model, rec) => {
    const id = nextId(model);
    db = { ...db, records: { ...db.records, [model]: [...(db.records[model] ?? []), { ...rec, id }] }, seq: { ...db.seq, [model]: id } };
    return id;
  };
  const chip = put('stock.lot', { name: 'C-1', product_id: comp.id, company_id: 1, qty: 0 });
  const board = put('stock.lot', { name: 'B-1', product_id: fin.id, company_id: 1, qty: 0 });
  const other = put('stock.lot', { name: 'B-2', product_id: fin.id, company_id: 1, qty: 0 });
  put('mrp.production', { name: 'MO/1', state: 'done', company_id: 1, product_id: fin.id, lot_name: 'B-1', move_raw: [{ product_id: comp.id, lot_name: 'C-1', consumed: 1 }] });
  put('mrp.production', { name: 'MO/2', state: 'cancel', company_id: 1, product_id: fin.id, lot_name: 'B-2', move_raw: [{ product_id: comp.id, lot_name: 'C-1', consumed: 1 }] });
  const delivery = put('stock.picking', { name: 'OUT/1', picking_type: 'outgoing', state: 'done', company_id: 1, partner_id: 1, location_id: w.lot_stock_id, location_dest_id: loc('customer'), move_ids: [{ product_id: fin.id, qty: 1, quantity: 1, lot_name: 'B-1' }] });
  put('stock.picking', { name: 'OUT/2', picking_type: 'outgoing', state: 'done', company_id: 1, partner_id: 1, location_id: w.lot_stock_id, location_dest_id: loc('customer'), move_ids: [{ product_id: fin.id, qty: 1, quantity: 1, lot_name: 'B-2' }] });
  put('stock.picking', { name: 'OUT/3', picking_type: 'outgoing', state: 'done', company_id: 1, location_id: w.lot_stock_id, location_dest_id: loc('customer'), move_ids: [{ product_id: fin.id, qty: 1, quantity: 0, lot_name: 'B-1' }] });
  const transit = put('stock.picking', { name: 'INT/1', picking_type: 'internal', state: 'done', company_id: 1, location_id: w.lot_stock_id, location_dest_id: transitLoc.id, move_ids: [{ product_id: comp.id, qty: 1, quantity: 1, lot_name: 'C-1' }] });
  put('stock.picking', { name: 'INT/2', picking_type: 'internal', state: 'done', company_id: 1, location_id: w.lot_stock_id, location_dest_id: w.lot_stock_id, move_ids: [{ product_id: comp.id, qty: 1, quantity: 1, lot_name: 'C-1' }] });

  assert.deepEqual(lotDeliveryIds(db, read(db, 'stock.lot', board)), [delivery]);
  assert.deepEqual(lotDeliveryIds(db, read(db, 'stock.lot', chip)), [delivery, transit]);
  assert.equal(lotDeliveryIds(db, read(db, 'stock.lot', other)).length, 1);
});

test('product prefix and lot customers reach the server through sync, and inventory users may take its numbers', () => {
  let db = ensureMainWarehouse(seed());
  const created = create(db, 'product', { name: 'Phone', type: 'goods', tracking: 'serial', serial_prefix_format: 'SN-' });
  const synced = applyDiff(db, diffDb(db, created.db), { isAdmin: false });
  assert.equal(read(synced, 'product', created.id).serial_prefix_format, 'SN-');
  assert.equal(seqOf(synced, created.id).prefix, 'SN-');
  assert.ok(modelsForApps(['inventory']).has('ir.sequence'));
  assert.ok(writableModelsForApps(['inventory']).has('ir.sequence'));
  db = created.db;
  const lot = create(db, 'stock.lot', { product_id: created.id, partner_ids: [1] });
  const syncedLot = applyDiff(db, diffDb(db, lot.db), { isAdmin: false });
  assert.deepEqual(read(syncedLot, 'stock.lot', lot.id).partner_ids, [1]);
  assert.equal(read(syncedLot, 'stock.lot', lot.id).name, 'SN-0000001');
  assert.equal(seqOf(syncedLot, created.id).number_next_actual, 2);
});

const inventoryUser = { apps: ['inventory'], companies: new Set([1]), isAdmin: false };

test('inventory users take numbers from a lot sequence but only Settings users change it (Odoo ir.sequence access)', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const phone = create(db, 'product', { name: 'Phone', type: 'goods', tracking: 'serial', serial_prefix_format: 'SN-' });
  db = phone.db;
  const seqId = read(db, 'product', phone.id).lot_sequence_id;

  // Configuring the sequence or moving its next number by hand needs Settings.
  for (const vals of [{ prefix: 'HACK-' }, { number_next_actual: 500 }, { padding: 3 }, { number_increment: 5 }, { name: 'Renamed' }]) {
    assert.throws(() => applyDiff(db, diffDb(db, write(db, 'ir.sequence', seqId, vals)), inventoryUser), /Only Settings users can change sequences/);
  }
  assert.throws(() => applyDiff(db, diffDb(db, create(db, 'ir.sequence', { name: 'Mine', prefix: 'M-' }).db), inventoryUser), /Only Settings users/);
  const dropped = { ...db, records: { ...db.records, 'ir.sequence': db.records['ir.sequence'].filter((s) => s.id !== seqId) } };
  assert.throws(() => applyDiff(db, diffDb(db, dropped), inventoryUser), /Only Settings users/);
  const settings = applyDiff(db, diffDb(db, write(db, 'ir.sequence', seqId, { prefix: 'IMEI-' })), { ...inventoryUser, apps: ['inventory', 'settings'] });
  assert.equal(read(settings, 'ir.sequence', seqId).prefix, 'IMEI-');
  assert.equal(read(applyDiff(db, diffDb(db, write(db, 'ir.sequence', seqId, { number_next_actual: 9 })), { isAdmin: true }), 'ir.sequence', seqId).number_next_actual, 9);

  // A lot named with the next number takes it.
  const lot = create(db, 'stock.lot', { product_id: phone.id });
  let synced = applyDiff(db, diffDb(db, lot.db), inventoryUser);
  assert.equal(read(synced, 'stock.lot', lot.id).name, 'SN-0000001');
  assert.equal(read(synced, 'ir.sequence', seqId).number_next_actual, 2);
  // ... but a lot that does not carry the number cannot move it.
  const forged = write(create(synced, 'stock.lot', { product_id: phone.id, name: 'OTHER' }).db, 'ir.sequence', seqId, { number_next_actual: 3 });
  assert.throws(() => applyDiff(synced, diffDb(synced, forged), inventoryUser), /Only Settings users/);

  // The Generate Serials/Lots wizard moves it past the numbers it put on the receipt.
  const rec = create(synced, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: phone.id, qty: 3 }] });
  const base = rec.db;
  const generated = generateSerialsOrLots(base, read(base, 'stock.picking', rec.id), { line_index: 0, first_lot: 'SN-0000002', serial_count: 3 });
  synced = applyDiff(base, diffDb(base, generated), inventoryUser);
  assert.equal(read(synced, 'ir.sequence', seqId).number_next_actual, 5);
  const tooFar = write(generated, 'ir.sequence', seqId, { number_next_actual: 6 });
  assert.throws(() => applyDiff(base, diffDb(base, tooFar), inventoryUser), /Only Settings users/);

  // A new Custom Lot/Serial on a product creates its sequence, as Odoo does with sudo.
  const tablet = create(synced, 'product', { name: 'Tablet', type: 'goods', tracking: 'serial', serial_prefix_format: 'TB-' });
  const withTablet = applyDiff(synced, diffDb(synced, tablet.db), inventoryUser);
  assert.equal(seqOf(withTablet, tablet.id).prefix, 'TB-');
});

test('switching the wizard line to a product without a sequence clears the other product\'s offered number, not a typed one', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const phone = create(db, 'product', { name: 'Phone', type: 'goods', tracking: 'serial', serial_prefix_format: 'SN-' });
  const plain = create(phone.db, 'product', { name: 'Plain Serial', type: 'goods', tracking: 'serial' });
  db = plain.db;
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: phone.id, qty: 2 }, { product_id: plain.id, qty: 2 }] });
  const spec = button('stock.picking', 'Generate Serials/Lots').wizard(rec.db, read(rec.db, 'stock.picking', rec.id));
  assert.equal(spec.onchange({ line_index: '1', first_lot: 'SN-0000001' }, 'line_index').first_lot, '');
  assert.equal(spec.onchange({ line_index: '1', first_lot: 'MINE-1' }, 'line_index').first_lot, undefined);
  assert.equal(spec.onchange({ line_index: '0', first_lot: 'MINE-1' }, 'line_index').first_lot, 'SN-0000001');
});

test('a sequence step above one: generated names count by one and the next number follows Odoo (first number + count)', () => {
  let db = seed();
  const s = create(db, 'ir.sequence', { name: 'S', prefix: 'SN', padding: 7, number_increment: 5, number_next_actual: 1 });
  db = s.db;
  const seq = () => read(db, 'ir.sequence', s.id);
  assert.deepEqual(generateLotNames('SN0000001', 3, seq()), ['SN0000001', 'SN0000002', 'SN0000003']);
  db = advanceAfterGenerate(db, seq(), 'SN0000001', 3);
  assert.equal(seq().number_next_actual, 4, 'offered 1, three names: next 4, nothing skipped');
  // The number the lot form just took (next moved from 4 to 9) is reused as the first name.
  db = takeSequence(db, s.id).db;
  assert.equal(seq().number_next_actual, 9);
  db = advanceAfterGenerate(db, seq(), 'SN0000004', 2);
  assert.equal(seq().number_next_actual, 6);
});

test('lot deliveries skip manufacturing orders that consumed none of the component lot, and are computed once per state', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const comp = create(db, 'product', { name: 'Chip', type: 'goods', tracking: 'lot' });
  const fin = create(comp.db, 'product', { name: 'Board', type: 'goods', tracking: 'serial' });
  db = fin.db;
  const customer = search(db, 'stock.location', { includeArchived: true }).find((l) => l.usage === 'customer' && (l.company_id ?? 1) === 1)?.id;
  const put = (model, rec) => {
    const id = (db.seq[model] ?? 0) + 1;
    db = { ...db, records: { ...db.records, [model]: [...(db.records[model] ?? []), { ...rec, id }] }, seq: { ...db.seq, [model]: id } };
    return id;
  };
  const chip = put('stock.lot', { name: 'C-9', product_id: comp.id, company_id: 1, qty: 0 });
  put('stock.lot', { name: 'B-9', product_id: fin.id, company_id: 1, qty: 0 });
  put('mrp.production', { name: 'MO/9', state: 'done', company_id: 1, product_id: fin.id, lot_name: 'B-9', move_raw: [{ product_id: comp.id, lot_name: 'C-9', to_consume: 1, consumed: 0 }] });
  const out = put('stock.picking', { name: 'OUT/9', picking_type: 'outgoing', state: 'done', company_id: 1, partner_id: 1, location_id: w.lot_stock_id, location_dest_id: customer, move_ids: [{ product_id: fin.id, qty: 1, quantity: 1, lot_name: 'B-9' }] });
  assert.deepEqual(lotDeliveryIds(db, read(db, 'stock.lot', chip)), []);

  db = { ...db, records: { ...db.records, 'mrp.production': db.records['mrp.production'].map((mo) => ({ ...mo, move_raw: mo.move_raw.map((r) => ({ ...r, consumed: 1 })) })) } };
  const first = lotDeliveryIds(db, read(db, 'stock.lot', chip));
  assert.deepEqual(first, [out]);
  first.push(999);
  assert.deepEqual(lotDeliveryIds(db, read(db, 'stock.lot', chip)), [out], 'callers get their own copy of the cached ids');
});

test('a validated tracked dropship adds its customer to the lot, and contacts of another company never join a lot', () => {
  let { db, id: product } = create(seed(), 'product', { name: 'Tracked dropship', type: 'goods', tracking: 'lot', route: 'dropship', vendor_id: 7, invoice_policy: 'delivery', cost: 100 });
  let sale;
  ({ db, id: sale } = create(db, 'sale.order', { partner_id: 6, order_line: [{ product_id: product, qty: 2, price_unit: 200, tax: 0 }] }));
  db = run(db, 'sale.order', sale, 'Confirm').db ?? db;
  const confirmed = (d) => (d.records ? d : d.db);
  db = confirmed(db);
  const po = search(db, 'purchase.order').find((p) => p.sale_id === sale);
  db = confirmed(run(db, 'purchase.order', po.id, 'Confirm Order'));
  const picking = search(db, 'stock.picking').find((p) => p.purchase_id === po.id);
  db = write(db, 'stock.picking', picking.id, { move_ids: [{ ...picking.move_ids[0], lot_name: 'DROP-LOT-9' }] });
  db = confirmed(run(db, 'stock.picking', picking.id, 'Validate'));
  const lot = () => search(db, 'stock.lot').find((l) => l.product_id === product && l.name === 'DROP-LOT-9');
  assert.equal(read(db, 'stock.picking', picking.id).state, 'done');
  assert.deepEqual(lot().partner_ids, [read(db, 'purchase.order', po.id).dropship_partner_id ?? 6]);
  assert.equal(lot().qty, 0, 'a dropship never holds stock');

  // Contacts of another company: not recorded by a delivery, refused when typed; shared contacts are fine.
  const other = create(db, 'res.company', { name: 'Other Co' });
  const foreign = create(other.db, 'res.partner', { name: 'Foreign Customer', company_id: other.id });
  db = foreign.db;
  assert.throws(() => write(db, 'stock.lot', lot().id, { partner_ids: [...lot().partner_ids, foreign.id] }), /contacts of its company/);
  db = write(db, 'stock.lot', lot().id, { partner_ids: [...lot().partner_ids, 3] });
  assert.equal(models['stock.lot'].fields.partner_ids.domain(read(db, 'res.partner', foreign.id), lot()), false);
  assert.equal(models['stock.lot'].fields.partner_ids.domain(read(db, 'res.partner', 3), lot()), true);
});

test('a delivery whose partner belongs to another company does not record it on the lot', async () => {
  const { addLotCustomer } = await import('./models/logistics.js');
  let db = seed();
  const p = create(db, 'product', { name: 'Tracked', type: 'goods', tracking: 'lot' });
  db = p.db;
  const lot = create(db, 'stock.lot', { product_id: p.id, name: 'L-X', company_id: 1 });
  const other = create(lot.db, 'res.company', { name: 'Other Co' });
  const foreign = create(other.db, 'res.partner', { name: 'Foreign', company_id: other.id });
  db = foreign.db;
  assert.deepEqual(read(addLotCustomer(db, lot.id, foreign.id), 'stock.lot', lot.id).partner_ids, []);
  assert.deepEqual(read(addLotCustomer(db, lot.id, 4), 'stock.lot', lot.id).partner_ids, [4]);
});
