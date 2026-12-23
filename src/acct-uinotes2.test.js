import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { companyRouteId } from './models/orderpoint-route.js';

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

test('a purchase line picked in the form takes the purchase unit; one created without a unit counts in stock units', () => {
  let db = seed();
  const dozens = unitId(db, 'Dozens');
  const units = unitId(db, 'Units');
  const withPo = create(db, 'product', { name: 'Boxed', type: 'goods', uom_id: units, uom_po_id: dozens });
  const stockOnly = create(withPo.db, 'product', { name: 'Single', type: 'goods', uom_id: units });
  db = stockOnly.db;
  const lines = models['purchase.order'].fields.order_line;
  const picked = (productId) => lines.onchange({ ...lines.newLine(null, db), product_id: productId }, 'product_id', db, { company_id: 1 });
  assert.equal(picked(withPo.id).uom_id, dozens);
  assert.equal(picked(stockOnly.id).uom_id, units);
  // A generator or import that sends a quantity without a unit means stock units, so 12 stays 12 units, not 12 dozens.
  const out = create(db, 'purchase.order', { partner_id: 1, order_line: [{ product_id: withPo.id, qty: 12, price_unit: 5, tax: 0 }] });
  const line = read(out.db, 'purchase.order', out.id).order_line[0];
  assert.equal(line.uom_id, units);
  assert.equal(line.qty, 12);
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
  assert.match(renderToStaticMarkup(input), /value="33\.3333333333"/);
  // A stored rate above 100% shows as what it is, never as a valid-looking rounded 100.
  const over = FieldInput({ db, model: 'account.asset', fieldName: 'method_rate', field, value: 1.00004, onChange: () => {}, record: { state: 'draft' } });
  assert.match(renderToStaticMarkup(over), /value="100\.004"/);
  const plain = FieldInput({ db, model: 'account.asset', fieldName: 'method_rate', field, value: 0.2, onChange: () => {}, record: { state: 'draft' } });
  assert.match(renderToStaticMarkup(plain), /value="20"/);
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
  assert.equal(upgraded.schema_version, 118);
  assert.ok(upgraded.records['purchase.order'].every((po) => po.order_line.every((l) => l.uom_id)));
  const done = upgraded.records['stock.picking'].filter((p) => p.state === 'done');
  assert.ok(done.length > 0);
  assert.ok(done.every((p) => p.move_ids.every((m) => m.quantity === (Number(m.qty) || 0))));
});

test('UINOTES2 migration 108: an older line of a product bought by the dozen keeps counting in stock units', async () => {
  const { migrate } = await import('./migrations.js');
  const { seed: freshSeed } = await import('./seed.js');
  let db = freshSeed();
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const product = create(db, 'product', { name: 'Bottles', type: 'goods', cost: 2, uom_id: units, uom_po_id: dozens });
  const order = create(product.db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product.id, qty: 12, price_unit: 2, tax: 0 }] });
  db = order.db;
  const legacy = {
    ...db,
    schema_version: 107,
    records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((po) => (po.id === order.id ? { ...po, order_line: po.order_line.map(({ uom_id: _unit, ...l }) => l) } : po)) },
  };
  const upgraded = migrate(legacy);
  const [line] = read(upgraded, 'purchase.order', order.id).order_line;
  assert.equal(line.uom_id, units);
  assert.equal(line.qty, 12);
  assert.equal(line.price_unit, 2);
  const confirmed = buttonOf('purchase.order', 'Confirm Order').run(upgraded, read(upgraded, 'purchase.order', order.id)).db;
  const receipt = search(confirmed, 'stock.picking').find((p) => p.purchase_id === order.id);
  assert.equal(receipt.move_ids.find((m) => m.product_id === product.id).qty, 12);
});

test('a reordering rule orders its stock-unit quantity in the stock unit when the product is bought by the dozen', async () => {
  const { orderOrderpoints, orderpointModels } = await import('./models/orderpoint.js');
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  Object.assign(models, orderpointModels);
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const product = create(db, 'product', { name: 'Caps', type: 'goods', cost: 1, uom_id: units, uom_po_id: dozens, vendor_id: 2 });
  const rule = create(product.db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 10, product_max_qty: 24, trigger: 'manual', route_id: companyRouteId(product.db, 'buy') });
  db = orderOrderpoints(rule.db, [rule.id]);
  const rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.order_line.some((l) => l.product_id === product.id));
  const line = rfq.order_line.find((l) => l.product_id === product.id);
  assert.equal(line.uom_id, units);
  assert.equal(line.qty, 24);
  assert.equal(line.price_unit, 1);
});

test('a budget reads a posted bill line without a unit in stock units, whatever the purchase default', async () => {
  const { postMove } = await import('./models/accounting.js');
  const { budgetReport } = await import('./models/analyticplus.js');
  let db = seed();
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const analytic = create(db, 'account.analytic.account', { name: 'Unit budget', plan_id: search(db, 'account.analytic.plan')[0].id });
  const product = create(analytic.db, 'product', { name: 'Consulting pack', type: 'service', cost: 1, uom_id: units, uom_po_id: dozens });
  const po = create(product.db, 'purchase.order', { partner_id: 2, company_id: 1, date_order: '2026-01-12', order_line: [{ product_id: product.id, qty: 24, uom_id: units, price_unit: 1, tax: 0, analytic_distribution: { [analytic.id]: 100 } }] });
  db = buttonOf('purchase.order', 'Confirm Order').run(po.db, read(po.db, 'purchase.order', po.id)).db;
  const poLine = read(db, 'purchase.order', po.id).order_line[0];
  const bill = create(db, 'account.move', { move_type: 'in_invoice', partner_id: 2, company_id: 1, invoice_date: '2026-01-15', purchase_id: po.id, invoice_line_ids: [{ product_id: product.id, qty: 12, price_unit: 1, tax: 0, purchase_line_id: poLine.id, analytic_distribution: { [analytic.id]: 100 } }] });
  db = postMove(bill.db, bill.id);
  const posted = read(db, 'account.move', bill.id).invoice_line_ids.find((l) => l.product_id === product.id);
  if (posted.uom_id != null) db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => (m.id === bill.id ? { ...m, invoice_line_ids: m.invoice_line_ids.map(({ uom_id: _u, ...l }) => l) } : m)) } };
  const budget = create(db, 'account.budget', { name: 'Unit budget', budget_type: 'expense', company_id: 1, state: 'confirmed', date_from: '2026-01-01', date_to: '2026-12-31', lines: [{ analytic_account_id: analytic.id, planned: 1000 }] });
  const [row] = budgetReport(budget.db, budget.id, '2026-03-01');
  // 12 billed of 24 ordered leaves 12 committed; reading the bill in dozens would have cleared the whole order.
  assert.equal(row.achieved_amount, 12);
  assert.equal(row.committed_amount, 24);
});

test('picking another product on a purchase line drops the old unit for the new product unit', () => {
  let db = seed();
  const weighed = create(db, 'product', { name: 'Flour', type: 'goods', uom: 'kg', cost: 3 });
  db = weighed.db;
  const lines = models['purchase.order'].fields.order_line;
  const first = lines.onchange({ ...lines.newLine(null, db), product_id: goods(db).id }, 'product_id', db, { company_id: 1 });
  assert.equal(first.uom_id, unitId(db, 'Units'));
  const swapped = lines.onchange({ ...first, product_id: weighed.id }, 'product_id', db, { company_id: 1 });
  assert.equal(swapped.uom_id, unitId(db, 'kg'));
  assert.equal(swapped.price_unit, 3);
});

test('a unit-bearing line rounds to its unit step even in the stock unit', async () => {
  const { lineToStockQty } = await import('./models/uom.js');
  let db = seed();
  const kg = unitId(db, 'kg');
  db = write(db, 'uom.uom', kg, { rounding: 0.25 });
  const product = create(db, 'product', { name: 'Rice', type: 'goods', uom_id: kg });
  assert.equal(lineToStockQty(product.db, { qty: 0.3, uom_id: kg }, read(product.db, 'product', product.id)), 0.5);
});

test('the next step of a routed receipt starts with no done quantity and validates after its demand is cut', async () => {
  const { warehouseModels, ensureMainWarehouse, createOrderTransfers } = await import('./models/warehouse.js');
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH').id;
  db = write(db, 'stock.warehouse', wh, { reception_steps: 'two_steps' });
  const validate = (d, id) => warehouseModels['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(d, read(d, 'stock.picking', id)).db;
  db = createOrderTransfers(db, { type: 'incoming', warehouse_id: wh, origin: 'Routed done', lines: [{ product_id: 7, qty: 10 }] });
  const input = search(db, 'stock.picking').find((p) => p.origin === 'Routed done');
  db = validate(db, input.id);
  // The Storage step is pushed when the receipt is validated.
  const stock = search(db, 'stock.picking').find((p) => p.move_orig_picking_id === input.id);
  assert.equal(read(db, 'stock.picking', input.id).move_ids[0].quantity, 10);
  const next = read(db, 'stock.picking', stock.id);
  assert.equal(next.move_ids[0].qty, 10);
  assert.equal(next.move_ids[0].quantity ?? null, null);
  db = write(db, 'stock.picking', stock.id, { move_ids: [{ ...next.move_ids[0], qty: 6 }] });
  db = validate(db, stock.id);
  const done = read(db, 'stock.picking', stock.id);
  assert.equal(done.state, 'done');
  assert.equal(done.move_ids[0].quantity, 6);
});

test('a completion synced from an older client fills only the missing done quantities', () => {
  const base = seed();
  const product = goods(base).id;
  const out = create(base, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: product, qty: 5 }, { product_id: product, qty: 4 }] });
  const validated = buttonOf('stock.picking', 'Validate').run(out.db, read(out.db, 'stock.picking', out.id)).db;
  // The completed transfer arrives mixed: the first move without a done quantity, as an older client sends it, and the
  // second with an explicit done quantity that differs from the 4 a fill would put there.
  const stale = { ...validated, records: { ...validated.records, 'stock.picking': validated.records['stock.picking'].map((p) => (p.id === out.id
    ? { ...p, move_ids: [(({ quantity: _q, ...m }) => m)(p.move_ids[0]), { ...p.move_ids[1], quantity: 3 }] }
    : p)) } };
  const sent = read(stale, 'stock.picking', out.id).move_ids;
  assert.equal(sent[0].quantity, undefined);
  assert.equal(sent[1].qty, 4);
  assert.equal(sent[1].quantity, 3);
  const synced = applyDiff(out.db, diffDb(out.db, stale));
  assert.deepEqual(read(synced, 'stock.picking', out.id).move_ids.map((m) => [m.qty, m.quantity]), [[5, 5], [4, 3]]);
  // A transfer that stays open keeps its moves as they are.
  const open = create(base, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: product, qty: 5 }] });
  const edited = write(open.db, 'stock.picking', open.id, { note: 'x' });
  assert.equal(read(applyDiff(open.db, diffDb(open.db, edited)), 'stock.picking', open.id).move_ids[0].quantity ?? null, null);
});

test('the Modify Depreciation rate is entered as a percentage and passed on as a fraction', async () => {
  const { setupDom } = await import('./test-support/dom.js');
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const db = seed();
  const wizard = models['account.asset'].form.buttons.find((b) => b.label === 'Modify Depreciation').wizard(db, { method_mode: 'rate', method_rate: 0.1 });
  const field = wizard.fields.find((f) => f.name === 'method_rate');
  assert.equal(field.widget, 'percentage');
  const seen = [];
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  const host = makeEl('div');
  host.ownerDocument = document;
  const root = createRoot(host);
  await React.act(async () => root.render(React.createElement(FieldInput, { db, model: 'account.asset', fieldName: 'method_rate', field, value: 0.1, onChange: (v) => seen.push(v), record: {} })));
  const find = (node) => (node.tagName === 'INPUT' ? node : node.childNodes?.map(find).find(Boolean));
  const input = find(host);
  const props = input[Object.keys(input).find((key) => key.startsWith('__reactProps$'))];
  assert.equal(props.value, 10);
  await React.act(async () => props.onChange({ target: { value: '20' } }));
  assert.equal(seen.at(-1), 0.2);
  await React.act(async () => root.unmount());
});

test('changing a bill fiscal position keeps a unit picked by hand and the billed quantity', () => {
  let db = seed();
  const dozens = unitId(db, 'Dozens');
  const units = unitId(db, 'Units');
  const boxed = create(db, 'product', { name: 'Boxed eggs', type: 'goods', uom_id: units, uom_po_id: dozens, cost: 2 });
  db = boxed.db;
  const fp = search(db, 'account.fiscal.position').find((p) => p.name === 'Export');
  const field = models['account.move'].fields.invoice_line_ids;
  const picked = field.onchange({ product_id: boxed.id, qty: 1 }, 'product_id', db, { move_type: 'in_invoice' });
  assert.equal(picked.uom_id, dozens);
  // The buyer bills single units, not the dozens the product buys in.
  const line = { ...picked, uom_id: units, qty: 7, price_unit: 2 };
  const move = { move_type: 'in_invoice', fiscal_position_id: fp.id, invoice_line_ids: [line] };
  const [changed] = models['account.move'].onchange(move, 'fiscal_position_id', db).invoice_line_ids;
  assert.equal(changed.uom_id, units);
  assert.equal(changed.qty, 7);
  assert.equal(changed.price_unit, 2);
});

test('a reordering rule raises its quantity to a vendor minimum set in the vendor unit and orders from that vendor', async () => {
  const { orderOrderpoints, orderpointModels, computeQtyToOrder } = await import('./models/orderpoint.js');
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  Object.assign(models, orderpointModels);
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const product = create(db, 'product', { name: 'Bolts', type: 'goods', cost: 1, uom_id: units, uom_po_id: dozens });
  // The vendor sells at least one dozen, at 6 a dozen.
  const info = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 1, uom_id: dozens, price: 6 });
  const rule = create(info.db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 10, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(info.db, 'buy') });
  assert.equal(computeQtyToOrder(rule.db, read(rule.db, 'stock.warehouse.orderpoint', rule.id)), 12);
  db = orderOrderpoints(rule.db, [rule.id]);
  const rfq = search(db, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.order_line.some((l) => l.product_id === product.id));
  assert.ok(rfq, 'the dozen vendor gets the order');
  assert.equal(rfq.partner_id, 2);
  const line = rfq.order_line.find((l) => l.product_id === product.id);
  assert.equal(line.uom_id, units);
  assert.equal(line.qty, 12);
  assert.equal(line.price_unit, 0.5);
});

test('a vendor minimum without its own unit counts in the product purchase unit', async () => {
  const { computeQtyToOrder, orderpointModels } = await import('./models/orderpoint.js');
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  Object.assign(models, orderpointModels);
  const db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const product = create(db, 'product', { name: 'Nuts', type: 'goods', cost: 1, uom_id: unitId(db, 'Units'), uom_po_id: unitId(db, 'Dozens') });
  const info = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 2, price: 6 });
  const rule = create(info.db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(info.db, 'buy') });
  // A2/A3: never raises to 24, blank Multiple uses the vendor line's Dozens (uom_po_id) -> 10 rounds up to 12.
  assert.equal(computeQtyToOrder(rule.db, read(rule.db, 'stock.warehouse.orderpoint', rule.id)), 12);
});

test('updating a replenishment line kept in dozens takes the exact new quantity, not a whole dozen', async () => {
  const { orderOrderpoints, orderpointModels } = await import('./models/orderpoint.js');
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  Object.assign(models, orderpointModels);
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const product = create(db, 'product', { name: 'Washers', type: 'goods', cost: 1, uom_id: units, uom_po_id: dozens, vendor_id: 2 });
  const rule = create(product.db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 20, product_max_qty: 22, trigger: 'manual', route_id: companyRouteId(product.db, 'buy'), replenishment_uom_id: units });
  const rfq = create(rule.db, 'purchase.order', { partner_id: 2, company_id: 1, origin: 'Replenishment', order_line: [{ product_id: product.id, orderpoint_id: rule.id, qty: 1, uom_id: dozens, price_unit: 12, tax: 0 }] });
  db = orderOrderpoints(rfq.db, [rule.id]);
  const line = read(db, 'purchase.order', rfq.id).order_line.find((l) => l.product_id === product.id);
  assert.equal(line.uom_id, dozens);
  // A5 adds the 10-unit shortage (5/6 dozen) onto the 1 dozen already in progress -> 22 units total, not rounded to 2 dozens.
  assert.ok(Math.abs(line.qty * 12 - 22) < 1e-9, `got ${line.qty} dozens`);
});

test('a tender compares lead times with the vendor tier that fits the quotation line in its own unit', async () => {
  const { confirmRequisition, newQuotationFromRequisition, compareAlternatives } = await import('./models/purchaseplus.js');
  let db = seed();
  const units = unitId(db, 'Units');
  const dozens = unitId(db, 'Dozens');
  const product = create(db, 'product', { name: 'Gaskets', type: 'goods', cost: 1, uom_id: units, uom_po_id: dozens });
  db = product.db;
  // The fast tier starts at 100 units; a 12-unit quotation only reaches the slow tier.
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 1, delay: 10, min_qty: 0, uom_id: units, sequence: 20 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 1, delay: 2, min_qty: 100, uom_id: units, sequence: 1 }).db;
  const tender = create(db, 'purchase.requisition', { type: 'tender', vendor_id: null, date_start: '2026-01-01', date_end: '2026-12-31', line_ids: [{ product_id: product.id, product_qty: 12 }] });
  db = confirmRequisition(tender.db, tender.id);
  const quote = newQuotationFromRequisition(db, tender.id, { partnerId: 2 });
  const line = read(quote.db, 'purchase.order', quote.id).order_line[0];
  assert.equal(line.uom_id, units);
  assert.equal(line.qty, 12);
  const [compared] = compareAlternatives(quote.db, tender.id);
  assert.equal(compared.alternatives[0].delay, 10);
  // A line that carries no unit counts in stock units too.
  const bare = write(quote.db, 'purchase.order', quote.id, { order_line: [{ ...line, uom_id: undefined }] });
  assert.equal(compareAlternatives(bare, tender.id)[0].alternatives[0].delay, 10);
});

test('UINOTES2 migration 108: an older fractional quantity off the stock unit step is received as ordered', async () => {
  const { migrate } = await import('./migrations.js');
  const { seed: freshSeed } = await import('./seed.js');
  let db = freshSeed();
  const kg = unitId(db, 'kg');
  db = write(db, 'uom.uom', kg, { rounding: 0.25 });
  const product = create(db, 'product', { name: 'Saffron', type: 'goods', cost: 50, uom_id: kg });
  const order = create(product.db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product.id, qty: 0.3, price_unit: 50, tax: 0 }] });
  db = order.db;
  const legacy = {
    ...db,
    schema_version: 107,
    records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((po) => (po.id === order.id ? { ...po, order_line: po.order_line.map(({ uom_id: _unit, uom_implicit: _implicit, ...l }) => l) } : po)) },
  };
  const upgraded = migrate(legacy);
  const [line] = read(upgraded, 'purchase.order', order.id).order_line;
  assert.equal(line.uom_id, kg);
  assert.equal(line.qty, 0.3);
  const confirmed = buttonOf('purchase.order', 'Confirm Order').run(upgraded, read(upgraded, 'purchase.order', order.id)).db;
  const receipt = search(confirmed, 'stock.picking').find((p) => p.purchase_id === order.id);
  // Rounding the legacy 0.3 kg up to the 0.25 step would expect 0.5 kg.
  assert.equal(receipt.move_ids.find((m) => m.product_id === product.id).qty, 0.3);
  // Picking the unit by hand makes it a chosen unit again, which rounds to its step.
  const lines = models['purchase.order'].fields.order_line;
  const chosen = lines.onchange({ ...line }, 'uom_id', upgraded, read(upgraded, 'purchase.order', order.id));
  assert.equal(chosen.uom_implicit, undefined);
});

test('a purchase line created without a unit is received exactly as counted in stock units', () => {
  let db = seed();
  const kg = unitId(db, 'kg');
  db = write(db, 'uom.uom', kg, { rounding: 0.25 });
  const product = create(db, 'product', { name: 'Vanilla', type: 'goods', cost: 80, uom_id: kg });
  const order = create(product.db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product.id, qty: 0.3, price_unit: 80, tax: 0 }] });
  // The marker that keeps the quantity exact is a declared line field, so the server keeps it through a sync.
  const stored = applyDiff(product.db, diffDb(product.db, order.db));
  assert.equal(read(stored, 'purchase.order', order.id).order_line[0].uom_implicit, true);
  const confirmed = buttonOf('purchase.order', 'Confirm Order').run(stored, read(stored, 'purchase.order', order.id)).db;
  const receipt = search(confirmed, 'stock.picking').find((p) => p.purchase_id === order.id);
  assert.equal(receipt.move_ids.find((m) => m.product_id === product.id).qty, 0.3);
});

const ruleSetup = async () => {
  const orderpoint = await import('./models/orderpoint.js');
  const { ensureMainWarehouse } = await import('./models/warehouse.js');
  Object.assign(models, orderpoint.orderpointModels);
  const db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const rule = (d, productId, vals = {}) => create(d, 'stock.warehouse.orderpoint', { product_id: productId, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 10, product_max_qty: 10, trigger: 'manual', route_id: companyRouteId(d, 'buy'), ...vals });
  return { ...orderpoint, db, rule };
};

test('a vendor row in a unit that cannot convert is refused, and one already stored does not stop replenishment', async () => {
  const { computeQtyToOrder, orderOrderpoints, db, rule } = await ruleSetup();
  const units = unitId(db, 'Units');
  const kg = unitId(db, 'kg');
  const product = create(db, 'product', { name: 'Washers', type: 'goods', cost: 1, uom_id: units, uom_po_id: unitId(db, 'Dozens') });
  assert.throws(() => create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 5, uom_id: kg, price: 3 }), /same category as the product unit/);
  const valid = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 1, uom_id: units, price: 2 });
  // A row saved before units were checked, in kilograms, by another vendor.
  const stray = { ...read(valid.db, 'product.supplierinfo', valid.id), id: valid.id + 1, partner_id: 3, min_qty: 5, uom_id: kg, price: 1 };
  const stored = { ...valid.db, records: { ...valid.db.records, 'product.supplierinfo': [...valid.db.records['product.supplierinfo'], stray] } };
  const op = rule(stored, product.id);
  assert.equal(computeQtyToOrder(op.db, read(op.db, 'stock.warehouse.orderpoint', op.id)), 10);
  const next = orderOrderpoints(op.db, [op.id]);
  const rfq = search(next, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.order_line.some((l) => l.product_id === product.id));
  assert.equal(rfq.partner_id, 2);
  assert.equal(rfq.order_line.find((l) => l.product_id === product.id).qty, 10);
});

test('a manufacturing rule makes what it is short, whatever a vendor minimum is', async () => {
  const { computeQtyToOrder, orderOrderpoints, db, rule } = await ruleSetup();
  const product = create(db, 'product', { name: 'Shelf', type: 'goods', cost: 1, uom_id: unitId(db, 'Units'), route: 'mto_make' });
  const bom = create(product.db, 'mrp.bom', { name: 'Shelf BoM', product_id: product.id, product_qty: 1, components: [] });
  const info = create(bom.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 2, uom_id: unitId(db, 'Dozens'), price: 6 });
  for (const vals of [{ route_id: companyRouteId(info.db, 'manufacture') }, { route_id: null }]) {
    const op = rule(info.db, product.id, vals);
    assert.equal(computeQtyToOrder(op.db, read(op.db, 'stock.warehouse.orderpoint', op.id)), 10);
    const next = orderOrderpoints(op.db, [op.id]);
    assert.deepEqual(search(next, 'mrp.production').filter((m) => m.product_id === product.id).map((m) => m.product_qty), [10]);
  }
});

test('an expired vendor minimum does not raise what a rule orders from the default vendor', async () => {
  const { computeQtyToOrder, orderOrderpoints, db, rule } = await ruleSetup();
  const product = create(db, 'product', { name: 'Hinges', type: 'goods', cost: 3, uom_id: unitId(db, 'Units'), vendor_id: 2 });
  const info = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 2, uom_id: unitId(db, 'Dozens'), price: 6, date_end: '2000-01-31' });
  const op = rule(info.db, product.id);
  assert.equal(computeQtyToOrder(op.db, read(op.db, 'stock.warehouse.orderpoint', op.id)), 10);
  const next = orderOrderpoints(op.db, [op.id]);
  const rfq = search(next, 'purchase.order').find((p) => p.origin === 'Replenishment' && p.order_line.some((l) => l.product_id === product.id));
  assert.equal(rfq.partner_id, 2);
  const line = rfq.order_line.find((l) => l.product_id === product.id);
  assert.equal(line.qty, 10);
  assert.equal(line.price_unit, 3);
});

test('an order at exactly a vendor minimum set in another unit gets that vendor price', async () => {
  const { vendorPrice } = await import('./models/routes.js');
  const db = seed();
  const product = create(db, 'product', { name: 'Cable', type: 'goods', cost: 1, uom_id: unitId(db, 'm') });
  const base = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 0, uom_id: unitId(db, 'm'), price: 10, sequence: 20 });
  // 35 cm converts to 0.35000000000000003 m.
  const tier = create(base.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 35, uom_id: unitId(db, 'cm'), price: 0.08, sequence: 10 });
  const at = (qty) => vendorPrice(tier.db, product.id, { qty, uomId: unitId(db, 'm') }).price;
  assert.equal(Math.round(at(0.35) * 100) / 100, 8);
  assert.equal(at(0.34), 10);
});

test('a quantity set by hand is ordered and priced as set, never at a larger vendor minimum', async () => {
  const { orderOrderpoints, db, rule } = await ruleSetup();
  const product = create(db, 'product', { name: 'Rivets', type: 'goods', cost: 4, uom_id: unitId(db, 'Units') });
  const expired = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, min_qty: 0, uom_id: unitId(db, 'Units'), price: 3, date_end: '2000-01-31' });
  const tier = create(expired.db, 'product.supplierinfo', { partner_id: 3, product_id: product.id, min_qty: 2, uom_id: unitId(db, 'Dozens'), price: 12 });
  const op = rule(tier.db, product.id, { qty_to_order_manual: 5 });
  const next = orderOrderpoints(op.db, [op.id]);
  // As Odoo: the vendor is found without its minimum, but no vendor line prices five units, so the RFQ is priced 0.
  const five = search(next, 'purchase.order').filter((p) => p.order_line.some((l) => l.product_id === product.id));
  assert.deepEqual(five.map((p) => [p.partner_id, p.order_line.map((l) => [l.qty, l.price_unit])]), [[3, [[5, 0]]]]);
  // At a quantity the current tier reaches, it prices the order.
  const enough = orderOrderpoints(write(op.db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 24 }), [op.id]);
  const rfq = search(enough, 'purchase.order').find((p) => p.order_line.some((l) => l.product_id === product.id));
  assert.equal(rfq.partner_id, 3);
  assert.deepEqual(rfq.order_line.filter((l) => l.product_id === product.id).map((l) => [l.qty, l.price_unit]), [[24, 1]]);
});
