import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, updateSettings } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { selectedSeller, withOrderSections } from './models/purchase-order-lines.js';
import { vendorWarnings } from './models/crm.js';

const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const run = (db, model, id, label, ...rest) => models[model].form.buttons.find((x) => x.label === label).run(db, read(db, model, id), ...rest).db;
const sync = (base, next, user = CLERK) => applyDiff(base, diffDb(base, next), user);
const bills = (db, id) => search(db, 'account.move').filter((m) => m.purchase_id === id && m.move_type === 'in_invoice');
const lineDef = () => models['purchase.order'].fields.order_line;
const section = (name, type = 'line_section') => ({ display_type: type, name, product_id: null, qty: 0, price_unit: 0, tax: 0 });

function setup(order = {}) {
  const start = seed();
  const lamp = create(start, 'product', { name: 'Desk lamp', type: 'goods', purchase_method: 'receive', cost: 40, description_purchase: 'Warm white, boxed' });
  const bulb = create(lamp.db, 'product', { name: 'Bulb', type: 'goods', purchase_method: 'receive', cost: 2 });
  const po = create(bulb.db, 'purchase.order', {
    partner_id: 2,
    order_line: [
      section('Lighting'),
      { product_id: lamp.id, name: 'Warm white, boxed', qty: 10, price_unit: 40, tax: 0 },
      section('Spare parts note', 'line_note'),
      { product_id: bulb.id, name: 'E27 bulbs', qty: 20, price_unit: 2, tax: 0 },
      section('Extras'),
      section('Nothing ordered here', 'line_subsection'),
    ],
    ...order,
  });
  return { start, db: po.db, lamp: lamp.id, bulb: bulb.id, po: po.id };
}

test('RFQ with sections and notes -> confirm -> partial and full receipt -> bills keep the sections and descriptions -> refund in a foreign currency, replayed on the server', () => {
  const eur = search(seed(), 'res.currency').find((c) => c.name === 'EUR');
  let { start, db, po, lamp, bulb } = setup({ currency_id: eur.id });
  assert.equal(models['purchase.order'].fields.amount_total.compute(read(db, 'purchase.order', po), db), 440, 'sections and notes add nothing to the total');
  let base = db = sync(start, db, ADMIN);
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const [receipt] = search(db, 'stock.picking').filter((p) => p.purchase_id === po);
  assert.deepEqual(receipt.move_ids.map((m) => m.product_id), [lamp, bulb], 'only products are received');
  base = db = sync(base, db);

  // Receive the lamps only: the first bill carries the Lighting section, nothing from the bulb's note.
  db = write(db, 'stock.picking', receipt.id, { move_ids: receipt.move_ids.map((m) => ({ ...m, quantity: m.product_id === lamp ? 10 : 0 })) });
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  base = db = sync(base, db);
  db = run(db, 'purchase.order', po, 'Create Bill');
  let [bill] = bills(db, po);
  assert.deepEqual(bill.invoice_line_ids.map((l) => [l.display_type ?? 'product', l.name, l.qty]), [['line_section', 'Lighting', 0], ['product', 'Warm white, boxed', 10]]);
  assert.equal(bill.currency_id, eur.id);
  base = db = sync(base, db);
  db = run(db, 'account.move', bill.id, 'Confirm');
  base = db = sync(base, db);
  assert.equal(read(db, 'account.move', bill.id).amount_total, 400);

  // The backorder brings the bulbs: the second bill repeats their section and the note that preceded them.
  const backorder = search(db, 'stock.picking').find((p) => p.purchase_id === po && p.state !== 'done');
  db = run(db, 'stock.picking', backorder.id, 'Validate');
  base = db = sync(base, db);
  db = run(db, 'purchase.order', po, 'Create Bill');
  const second = bills(db, po).find((m) => m.id !== bill.id);
  assert.deepEqual(second.invoice_line_ids.map((l) => [l.display_type ?? 'product', l.name, l.qty]), [['line_section', 'Lighting', 0], ['line_note', 'Spare parts note', 0], ['product', 'E27 bulbs', 20]]);
  base = db = sync(base, db);

  db = run(db, 'account.move', bill.id, 'Refund', { refund_method: 'refund', date: read(db, 'account.move', bill.id).invoice_date });
  const refund = search(db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === bill.id);
  assert.equal(refund.currency_id, eur.id);
  assert.ok(refund.invoice_line_ids.some((l) => l.name === 'Warm white, boxed'));
  db = sync(base, db);
  assert.ok(read(db, 'account.move', refund.id));
});

test('a section directly followed by a subsection is carried as the subsection, as Odoo does', () => {
  const order = { order_line: [{ id: 1, ...section('A') }, { id: 2, ...section('A.1', 'line_subsection') }, { id: 3, product_id: 1, qty: 1 }] };
  const out = withOrderSections(order, [{ purchase_line_id: 3, product_id: 1, qty: 1 }]);
  assert.deepEqual(out.map((l) => l.name ?? l.product_id), ['A.1', 1]);
});

test('dropship orders ship only their products', () => {
  let { db, po, lamp, bulb } = setup({ dropship_partner_id: 1 });
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const [transfer] = search(db, 'stock.picking').filter((p) => p.purchase_id === po);
  assert.equal(transfer.picking_type, 'dropship');
  assert.deepEqual(transfer.move_ids.map((m) => m.product_id), [lamp, bulb]);
});

test('picking a product prices the line from the best vendor pricelist line and describes it with the purchase description', () => {
  let { db, lamp } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 30, min_qty: 50 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: lamp, price: 20, min_qty: 1 }).db;
  const order = { partner_id: 2, date_order: '2026-12-01', company_id: 1, order_line: [] };
  const onchange = lineDef().onchange;
  let line = onchange({ ...lineDef().newLine(order, db), product_id: lamp }, 'product_id', db, order);
  assert.equal(line.price_unit, 35, 'the vendor price, not the product cost');
  assert.equal(line.name, 'Warm white, boxed');
  assert.deepEqual(selectedSeller(db, order, line), { price: 35, delay: 0, partner_id: 2 });
  line = onchange({ ...line, qty: 60 }, 'qty', db, order);
  assert.equal(line.price_unit, 30, 'a larger quantity reaches the next price break');
  line = onchange({ ...line, qty: 0.5 }, 'qty', db, order);
  assert.equal(line.price_unit, 40, 'below every minimum the product cost applies again');
  assert.equal(selectedSeller(db, order, line), null);
  const other = onchange({ ...lineDef().newLine(order, db), product_id: lamp }, 'product_id', db, { ...order, partner_id: 1 });
  assert.equal(other.price_unit, 40, 'another vendor without a pricelist pays the cost');
  assert.equal(onchange({ ...section('S'), qty: 0 }, 'qty', db, order).price_unit, 0, 'sections are never priced');
  const typed = onchange({ ...other, price_unit: 33, qty: 3 }, 'qty', db, { ...order, partner_id: 1 });
  assert.equal(typed.price_unit, 33, 'a typed price stays when the vendor has no pricelist for the product');
});

test('a product purchase warning shows on purchase orders and bills when vendor warnings are on', () => {
  let { db, po, bulb } = setup();
  db = write(db, 'product', bulb, { purchase_line_warn_msg: 'Check the socket type' });
  assert.deepEqual(vendorWarnings(db, read(db, 'purchase.order', po)), [], 'off by default');
  db = updateSettings(db, { group_warning_purchase: true });
  assert.deepEqual(vendorWarnings(db, read(db, 'purchase.order', po)).map((w) => w.message), ['Bulb - Check the socket type']);
  assert.equal(models.product.fields.purchase_line_warn_msg.hideWhen(read(db, 'product', bulb), db), false);
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  db = run(db, 'purchase.order', po, 'Create Bill');
  const [bill] = bills(db, po);
  assert.deepEqual(models['account.move'].form.warnings(bill, db).map((w) => w.message), ['Bulb - Check the socket type']);
});

test('a typed price survives quantity and unit changes even when a vendor price line matches; a new product reprices', () => {
  let { db, lamp, bulb } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 10 }).db;
  const order = { partner_id: 2, date_order: '2026-12-01', company_id: 1, order_line: [] };
  const onchange = lineDef().onchange;
  // Picking the product sets an automatic price and remembers it (Odoo's technical_price_unit).
  let line = onchange({ ...lineDef().newLine(order, db), product_id: lamp, qty: 10 }, 'product_id', db, order);
  assert.equal(line.price_unit, 35);
  assert.equal(line.technical_price_unit, 35);
  // An automatic price still follows the quantity: below the minimum the cost applies, back above it the vendor price.
  line = onchange({ ...line, qty: 5 }, 'qty', db, order);
  assert.equal(line.price_unit, 40);
  line = onchange({ ...line, qty: 12 }, 'qty', db, order);
  assert.equal(line.price_unit, 35);
  // The user types 33: quantity changes above and below the vendor minimum keep it (Odoo E035).
  line = onchange({ ...line, price_unit: 33 }, 'price_unit', db, order);
  assert.equal(line.technical_price_unit, 35, 'typing a price does not move the automatic one');
  line = onchange({ ...line, qty: 11 }, 'qty', db, order);
  assert.equal(line.price_unit, 33);
  line = onchange({ ...line, qty: 3 }, 'qty', db, order);
  assert.equal(line.price_unit, 33);
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  assert.equal(onchange({ ...line, uom_id: dozen.id }, 'uom_id', db, order).price_unit, 33, 'a unit change keeps the typed price too');
  assert.notEqual(onchange({ ...line, price_unit: 35, uom_id: dozen.id }, 'uom_id', db, order).price_unit, 35, 'an automatic price follows the unit');
  // Another product reprices from scratch and the price is automatic again.
  line = onchange({ ...line, product_id: bulb }, 'product_id', db, order);
  assert.equal(line.price_unit, 2);
  assert.equal(line.technical_price_unit, 2);
  line = onchange({ ...line, product_id: lamp, qty: 10 }, 'product_id', db, order);
  assert.equal(line.price_unit, 35);
  // A line stored without the technical price (created with its price) counts that price as automatic, as Odoo's create.
  const stored = onchange({ product_id: lamp, qty: 3, price_unit: 35, tax: 0 }, 'qty', db, order);
  assert.equal(stored.price_unit, 40);
});

test('a typed price is kept through confirm, receipt, bill and sync replay', () => {
  let { start, db, po, lamp } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 1 }).db;
  const order = read(db, 'purchase.order', po);
  const onchange = lineDef().onchange;
  const lines = order.order_line.map((l) => {
    if (l.product_id !== lamp) return l;
    const priced = onchange({ ...l }, 'product_id', db, order);
    return onchange({ ...onchange({ ...priced, price_unit: 31 }, 'price_unit', db, order), qty: 12 }, 'qty', db, order);
  });
  db = write(db, 'purchase.order', po, { order_line: lines });
  let base = db = sync(start, db, ADMIN);
  const typed = read(db, 'purchase.order', po).order_line.find((l) => l.product_id === lamp);
  assert.deepEqual([typed.price_unit, typed.technical_price_unit, typed.qty], [31, 35, 12], 'the technical price syncs with the line');
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  base = db = sync(base, db);
  const autofill = models['account.move'].onchange({ move_type: 'in_invoice', partner_id: 2, purchase_id: po, invoice_line_ids: [] }, 'purchase_id', db, {});
  const filled = autofill.invoice_line_ids.find((l) => l.product_id === lamp);
  assert.equal(filled.price_unit, 31);
  assert.equal('technical_price_unit' in filled, false, 'the technical price stays on the order line');
  db = run(db, 'purchase.order', po, 'Create Bill');
  const [bill] = bills(db, po);
  assert.equal(bill.invoice_line_ids.find((l) => l.product_id === lamp).price_unit, 31);
  db = sync(base, db);
  assert.ok(read(db, 'account.move', bill.id));
});
