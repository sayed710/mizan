import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { accountId, isBalanced } from './models/ledger.js';
import { confirmMo, produce } from './models/more.js';
import { unbuild, validateScrap } from './models/mrp.js';
import { seed } from './seed.js';

/** A product with a two-component BoM, components stocked. */
const setup = () => {
  let db = seed();
  const mk = (vals) => { const r = create(db, 'product', { type: 'goods', list_price: 10, ...vals }); db = r.db; return r.id; };
  const a = mk({ name: 'Leg', cost: 2, qty_available: 100 });
  const b = mk({ name: 'Top', cost: 20, qty_available: 100 });
  const table = mk({ name: 'Table', cost: 30, qty_available: 0 });
  const bom = create(db, 'mrp.bom', { name: 'Table BoM', product_id: table, product_qty: 1, components: [{ product_id: a, qty: 4 }, { product_id: b, qty: 1 }] });
  return { db: bom.db, a, b, table, bom: bom.id };
};

test('producing part of an MO consumes proportionally and leaves a confirmed backorder for the rest', () => {
  const { db, a, b, table, bom } = setup();
  const mo = create(db, 'mrp.production', { product_id: table, bom_id: bom, product_qty: 5 });
  const confirmed = confirmMo(mo.db, read(mo.db, 'mrp.production', mo.id));
  const partial = write(confirmed, 'mrp.production', mo.id, { qty_producing: 2 });
  const out = produce(partial, read(partial, 'mrp.production', mo.id));
  assert.equal(read(out.db, 'product', table).qty_available, 2);
  assert.equal(read(out.db, 'product', a).qty_available, 92);
  assert.equal(read(out.db, 'product', b).qty_available, 98);
  const done = read(out.db, 'mrp.production', mo.id);
  assert.deepEqual([done.state, done.product_qty], ['done', 2]);
  const rest = search(out.db, 'mrp.production').find((m) => m.backorder_of === mo.id);
  assert.deepEqual([rest.state, rest.product_qty, rest.origin], ['confirmed', 3, done.name]);
  assert.deepEqual(rest.move_raw.map((m) => m.to_consume), [12, 3]);
  const all = produce(out.db, rest);
  assert.equal(read(all.db, 'product', table).qty_available, 5);
  assert.equal(search(all.db, 'mrp.production').filter((m) => m.backorder_of === rest.id).length, 0);
});

test('scrap writes stock off at cost with a balanced entry, and asks before scrapping more than on hand', () => {
  const { db, b } = setup();
  const sc = create(db, 'stock.scrap', { product_id: b, scrap_qty: 3, reason: 'Damaged' });
  const done = validateScrap(sc.db, read(sc.db, 'stock.scrap', sc.id));
  assert.equal(read(done, 'product', b).qty_available, 97);
  const s = read(done, 'stock.scrap', sc.id);
  assert.deepEqual([s.state, s.scrap_value], ['done', 60]);
  const entry = read(done, 'account.move', s.move_id);
  assert.ok(isBalanced(entry.line_ids));
  assert.equal(entry.line_ids.find((l) => l.credit).account_id, accountId(done, '110100'));
  assert.throws(() => validateScrap(done, s), /already done/);
  // Odoo's Insufficient Quantity To Scrap warning: declined, the draft stays; confirmed, the stock goes negative.
  const big = create(db, 'stock.scrap', { product_id: b, scrap_qty: 1000 });
  assert.equal(read(validateScrap(big.db, read(big.db, 'stock.scrap', big.id), undefined, { confirmInsufficient: false }), 'stock.scrap', big.id).state, 'draft');
  assert.equal(read(validateScrap(big.db, read(big.db, 'stock.scrap', big.id), undefined, { confirmInsufficient: true }), 'product', b).qty_available, -900);
});

test('scrap action records a virtual Scrap destination without appearing in deliveries', () => {
  const { db, b } = setup();
  const adjustment = create(db, 'stock.location', { name: 'Inventory Adjustment', usage: 'inventory', company_id: 1 });
  const sc = create(adjustment.db, 'stock.scrap', { product_id: b, scrap_qty: 3 });
  const action = models['stock.scrap'].form.buttons.find((button) => button.label === 'Validate');
  const done = action.run(sc.db, read(sc.db, 'stock.scrap', sc.id)).db;
  const scrap = read(done, 'stock.scrap', sc.id);
  const movement = read(done, 'stock.picking', scrap.scrap_picking_id);
  const destination = read(done, 'stock.location', movement.location_dest_id);
  assert.deepEqual([destination.name, destination.usage, destination.company_id], ['Scrap', 'inventory', 1]);
  assert.notEqual(destination.id, adjustment.id);
  assert.equal(movement.move_ids[0].qty, 3);
  const deliveries = models['stock.picking'].filters.flat().find((filter) => filter.id === 'deliveries');
  assert.equal(deliveries.fn(movement), false);
  assert.equal(search(done, 'stock.quant').find((q) => q.product_id === b && q.location_id === movement.location_id).quantity, 97);
  const entry = read(done, 'account.move', scrap.move_id);
  assert.equal(scrap.scrap_value, 60);
  assert.ok(isBalanced(entry.line_ids));
  assert.equal(entry.line_ids.find((l) => l.credit).account_id, accountId(done, '110100'));
  assert.equal(entry.line_ids.find((l) => l.debit).account_id, accountId(done, '600000'));
  assert.equal(entry.line_ids.find((l) => l.credit).credit, 60);
});

test('unbuild turns finished products back into their components', () => {
  const { db, a, b, table, bom } = setup();
  const stocked = write(db, 'product', table, { qty_available: 2 });
  const ub = create(stocked, 'mrp.unbuild', { product_id: table, bom_id: bom, product_qty: 2 });
  const done = unbuild(ub.db, read(ub.db, 'mrp.unbuild', ub.id));
  assert.equal(read(done, 'product', table).qty_available, 0);
  assert.equal(read(done, 'product', a).qty_available, 108);
  assert.equal(read(done, 'product', b).qty_available, 102);
  assert.throws(() => unbuild(ub.db, { ...read(ub.db, 'mrp.unbuild', ub.id), product_qty: 9 }), /in stock/);
});
