import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { display, FieldInput } = await import('./ui.jsx');

const unitId = (db, name) => search(db, 'uom.uom').find((u) => u.name === name).id;
const goods = (db) => search(db, 'product').find((p) => p.type === 'goods');
const buttonOf = (model, label) => models[model].form.buttons.find((b) => b.label === label);

test('a purchase line created from a legacy-unit product carries the product unit', () => {
  const db = seed();
  const product = goods(db);
  assert.equal(product.uom_id, undefined);
  const out = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 3, price_unit: 10, tax: 0 }] });
  const [line] = read(out.db, 'purchase.order', out.id).order_line;
  assert.equal(line.uom_id, unitId(db, 'Units'));
  assert.equal(line.qty, 3);
  assert.equal(line.price_unit, 10);
});

test('a purchase line takes the product purchase unit, then its stock unit', () => {
  let db = seed();
  const dozens = unitId(db, 'Dozens');
  const units = unitId(db, 'Units');
  const withPo = create(db, 'product', { name: 'Boxed', type: 'goods', uom_id: units, uom_po_id: dozens });
  const stockOnly = create(withPo.db, 'product', { name: 'Single', type: 'goods', uom_id: units });
  db = stockOnly.db;
  const lineOf = (productId) => {
    const out = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: productId, qty: 1, price_unit: 5, tax: 0 }] });
    return read(out.db, 'purchase.order', out.id).order_line[0];
  };
  assert.equal(lineOf(withPo.id).uom_id, dozens);
  assert.equal(lineOf(stockOnly.id).uom_id, units);
});

test('a purchase line keeps the unit that was chosen on it', () => {
  const db = seed();
  const dozens = unitId(db, 'Dozens');
  const out = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: goods(db).id, qty: 1, price_unit: 5, tax: 0, uom_id: dozens }] });
  assert.equal(read(out.db, 'purchase.order', out.id).order_line[0].uom_id, dozens);
});

test('a line added in the form takes the purchase unit on product change', () => {
  const db = seed();
  const lines = models['purchase.order'].fields.order_line;
  const line = lines.onchange({ ...lines.newLine(null, db), product_id: goods(db).id }, 'product_id', db, { company_id: 1 });
  assert.equal(line.uom_id, unitId(db, 'Units'));
});

test('a line written onto a draft purchase order takes the product unit', () => {
  const db = seed();
  const out = create(db, 'purchase.order', { partner_id: 1, order_line: [] });
  const next = write(out.db, 'purchase.order', out.id, { order_line: [{ product_id: goods(db).id, qty: 2, price_unit: 4, tax: 0 }] });
  assert.equal(read(next, 'purchase.order', out.id).order_line[0].uom_id, unitId(db, 'Units'));
});

test('a purchase order line stays consistent through sync', () => {
  const before = seed();
  const out = create(before, 'purchase.order', { partner_id: 1, order_line: [{ product_id: goods(before).id, qty: 2, price_unit: 4, tax: 0 }] });
  const replayed = applyDiff(before, diffDb(before, out.db));
  assert.equal(read(replayed, 'purchase.order', out.id).order_line[0].uom_id, unitId(before, 'Units'));
});

test('a buy-on-order replenishment line carries the product unit', () => {
  let db = seed();
  const product = goods(db);
  db = write(db, 'product', product.id, { route: 'mto_buy', vendor_id: 1 });
  const order = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 2, price_unit: 10, tax: 0 }] });
  const confirmed = buttonOf('sale.order', 'Confirm').run(order.db, read(order.db, 'sale.order', order.id)).db;
  const rfq = search(confirmed, 'purchase.order').find((p) => p.sale_id === order.id);
  assert.equal(rfq.order_line[0].uom_id, unitId(confirmed, 'Units'));
});

test('a done transfer shows the done quantity on its move lines', () => {
  const db = seed();
  const order = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: goods(db).id, qty: 4, price_unit: 10, tax: 0 }] });
  const confirmed = buttonOf('purchase.order', 'Confirm Order').run(order.db, read(order.db, 'purchase.order', order.id)).db;
  const receipt = search(confirmed, 'stock.picking').find((p) => p.purchase_id === order.id);
  const done = buttonOf('stock.picking', 'Validate').run(confirmed, receipt).db;
  const picking = read(done, 'stock.picking', receipt.id);
  assert.equal(picking.state, 'done');
  assert.ok(models['stock.picking'].fields.move_ids.fields.quantity);
  assert.equal(picking.move_ids[0].quantity, 4);
  assert.equal(display(done, models['stock.picking'].fields.move_ids.fields.quantity, picking.move_ids[0].quantity), '4.00');
});

test('a partly delivered transfer shows what was done and the backorder keeps its own quantity open', () => {
  const db = seed();
  const order = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: goods(db).id, qty: 5, price_unit: 10, tax: 0 }] });
  const confirmed = buttonOf('purchase.order', 'Confirm Order').run(order.db, read(order.db, 'purchase.order', order.id)).db;
  const receipt = search(confirmed, 'stock.picking').find((p) => p.purchase_id === order.id);
  const partial = write(confirmed, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((l) => ({ ...l, quantity: 2 })) });
  const done = buttonOf('stock.picking', 'Validate').run(partial, read(partial, 'stock.picking', receipt.id)).db;
  assert.equal(read(done, 'stock.picking', receipt.id).move_ids[0].quantity, 2);
  const backorder = search(done, 'stock.picking').find((p) => p.backorder_id === receipt.id);
  assert.equal(backorder.move_ids[0].qty, 3);
  assert.equal(backorder.move_ids[0].quantity ?? null, null);
});

test('a done transfer created by an inventory move also carries the done quantity', () => {
  const db = seed();
  const out = create(db, 'stock.picking', { picking_type: 'incoming', state: 'done', move_ids: [{ product_id: goods(db).id, qty: 7 }] });
  assert.equal(read(out.db, 'stock.picking', out.id).move_ids[0].quantity, 7);
});

test('the asset rate field shows a fraction as a percentage and stores it unchanged', () => {
  const db = seed();
  const field = models['account.asset'].fields.method_rate;
  assert.equal(field.widget, 'percentage');
  const rate = models['account.asset'].onchange({ method: 'linear', method_mode: 'duration', method_number: 3, method_period: '12' }, 'method_number', db, {}).method_rate;
  assert.equal(rate, 1 / 3);
  assert.equal(display(db, field, rate), '33.33%');
  assert.equal(display(db, field, 0.2), '20.00%');
  assert.equal(models['account.asset.model'].fields.method_rate.widget, 'percentage');
});

test('the asset rate input edits the percentage and hands back the stored fraction', () => {
  const db = seed();
  const field = models['account.asset'].fields.method_rate;
  const input = FieldInput({ db, model: 'account.asset', fieldName: 'method_rate', field, value: 1 / 3, onChange: () => {}, record: { state: 'draft' } });
  assert.equal(input.props.value, 1 / 3);
  assert.match(renderToStaticMarkup(input), /value="33\.33"/);
});

test('UINOTES2 migration 108: older purchase lines get their unit and done moves their quantity', async () => {
  const { migrate } = await import('./migrations.js');
  const { seed: freshSeed } = await import('./seed.js');
  const { read: readRecord } = await import('./orm.js');
  const seeded = freshSeed();
  assert.ok(readRecord(seeded, 'purchase.order', 2).order_line.every((l) => l.uom_id), 'seeded orders carry a unit');
  const legacy = {
    ...seeded,
    schema_version: 107,
    records: {
      ...seeded.records,
      'purchase.order': seeded.records['purchase.order'].map((po) => ({ ...po, order_line: po.order_line.map((l) => ({ ...l, uom_id: null })) })),
      'stock.picking': [...(seeded.records['stock.picking'] ?? []), { id: 9901, name: 'WH/OLD', picking_type: 'incoming', state: 'done', move_ids: [{ product_id: 4, qty: 7 }, { product_id: 1, qty: 2, quantity: 2 }] }],
    },
  };
  const upgraded = migrate(legacy);
  assert.equal(upgraded.schema_version, 108);
  assert.ok(upgraded.records['purchase.order'].every((po) => po.order_line.every((l) => l.uom_id)));
  const done = upgraded.records['stock.picking'].filter((p) => p.state === 'done');
  assert.ok(done.length > 0);
  assert.ok(done.every((p) => p.move_ids.every((m) => m.quantity === (Number(m.qty) || 0))));
});
