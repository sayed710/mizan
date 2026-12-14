import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, updateSettings } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { selectedSeller, withOrderSections } from './models/purchase-order-lines.js';
import { vendorWarnings } from './models/crm.js';
import { chooseAlternative, confirmRequisition, newQuotationFromRequisition, remainingQty } from './models/purchaseplus.js';
import { rateAt } from './models/currency.js';
import { createCompany } from './models/company.js';
import { prepareOrderPrintLines } from './models/invoicePrint.js';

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

// Review fixes (PR #412).

test('a blanket quotation with a section, subsection and note confirms, and its lines keep the agreed price', () => {
  let { db, lamp } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 1 }).db;
  const agreement = create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: lamp, product_qty: 100, price_unit: 25 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  const quote = newQuotationFromRequisition(db, agreement.id);
  db = quote.db;
  let order = read(db, 'purchase.order', quote.id);
  const onchange = lineDef().onchange;
  let line = onchange({ ...order.order_line[0], qty: 30 }, 'qty', db, order);
  assert.equal(line.price_unit, 25, 'the agreed price, not the matching vendor pricelist line (35)');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  assert.equal(onchange({ ...line, uom_id: dozen.id }, 'uom_id', db, order).price_unit, 300, 'the agreed unit price converted to the line unit');
  // Odoo's purchase_requisition sets the agreed price on every quantity change, a typed one included.
  assert.equal(onchange({ ...line, price_unit: 20, qty: 31 }, 'qty', db, order).price_unit, 25);
  db = write(db, 'purchase.order', order.id, { order_line: [section('Agreement'), section('Lot A', 'line_subsection'), line, section('Deliver in one lot', 'line_note')] });
  db = run(db, 'purchase.order', order.id, 'Confirm Order');
  order = read(db, 'purchase.order', order.id);
  assert.equal(order.state, 'purchase');
  assert.deepEqual(search(db, 'stock.picking').filter((p) => p.purchase_id === order.id).flatMap((p) => p.move_ids.map((m) => m.product_id)), [lamp]);
  assert.equal(remainingQty(db, agreement.id)[0].remaining, 70);
});

test('choosing a dropship tender alternative with a note ships only its products, keeping their order line indexes', () => {
  let { db, lamp, bulb } = setup();
  const tender = create(db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: lamp, product_qty: 4 }, { product_id: bulb, product_qty: 8 }] });
  db = confirmRequisition(tender.db, tender.id);
  const quote = newQuotationFromRequisition(db, tender.id, { partnerId: 2 });
  db = quote.db;
  const lines = read(db, 'purchase.order', quote.id).order_line;
  db = write(db, 'purchase.order', quote.id, { dropship_partner_id: 1, order_line: [section('Customer delivery', 'line_note'), ...lines] });
  db = chooseAlternative(db, quote.id);
  const [transfer] = search(db, 'stock.picking').filter((p) => p.purchase_id === quote.id);
  assert.equal(transfer.picking_type, 'dropship');
  assert.deepEqual(transfer.move_ids.map((m) => [m.product_id, m.po_line]), [[lamp, 1], [bulb, 2]]);
});

test('the order vendor reprices automatic lines: a product picked before the vendor, and a vendor switch', () => {
  let { db, lamp } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: lamp, price: 20, min_qty: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 1 }).db;
  const onchange = lineDef().onchange;
  const draft = { partner_id: null, state: 'draft', date_order: '2026-12-01', company_id: 1, order_line: [] };
  // Without a vendor, Odoo's _select_seller considers every vendor's lines; choosing the vendor reprices.
  const line = onchange({ ...lineDef().newLine(draft, db), product_id: lamp, qty: 2 }, 'product_id', db, draft);
  assert.equal(line.price_unit, 20);
  const typed = { ...line, product_id: lamp, price_unit: 18, technical_price_unit: 20 };
  const change = (r, partner) => models['purchase.order'].onchange({ ...r, partner_id: partner }, 'partner_id', db, {}).order_line;
  let lines = change({ ...draft, order_line: [section('S'), line, typed] }, 2);
  assert.deepEqual(lines.map((l) => [l.price_unit, l.technical_price_unit ?? null]), [[0, null], [35, 35], [18, 20]], 'the vendor price; sections and typed prices stay');
  lines = change({ ...draft, partner_id: 2, order_line: lines }, 1);
  assert.equal(lines[1].price_unit, 40, 'a vendor without a pricelist line pays the cost, not the previous vendor price');
  assert.equal(models['purchase.order'].onchange({ ...draft, state: 'purchase', partner_id: 1, order_line: [line] }, 'partner_id', db, {}).order_line, undefined, 'confirmed orders are not repriced');
});

test('the cost fallback is converted into a foreign order currency', () => {
  let { db, lamp } = setup();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 30, min_qty: 10, currency_id: eur.id }).db;
  const order = { partner_id: 2, state: 'draft', date_order: '2026-12-01', company_id: 1, currency_id: eur.id, order_line: [] };
  const rate = rateAt(db, eur.id, '2026-12-01', 1);
  assert.notEqual(rate, 1);
  const onchange = lineDef().onchange;
  let line = onchange({ ...lineDef().newLine(order, db), product_id: lamp, qty: 10 }, 'product_id', db, order);
  assert.ok(Math.abs(line.price_unit - 30) < 1e-9, 'the vendor price in its own currency');
  line = onchange({ ...line, qty: 5 }, 'qty', db, order);
  assert.ok(Math.abs(line.price_unit - 40 * rate) < 1e-9, 'below the minimum, the USD cost in EUR');
  assert.equal(onchange({ ...lineDef().newLine(order, db), product_id: lamp, qty: 1 }, 'product_id', db, { ...order, partner_id: 1 }).price_unit, 40 * rate);
});

test('Apply Vendor Prices sets an automatic price that later quantity changes keep following', () => {
  let { db, po, lamp } = setup();
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 30, min_qty: 50 }).db;
  const priced = (r) => r.order_line.find((l) => l.product_id === lamp);
  db = write(db, 'purchase.order', po, { order_line: read(db, 'purchase.order', po).order_line.map((l) => (l.product_id === lamp ? { ...l, technical_price_unit: 40 } : l)) });
  db = run(db, 'purchase.order', po, 'Apply Vendor Prices');
  const order = read(db, 'purchase.order', po);
  assert.deepEqual([priced(order).price_unit, priced(order).technical_price_unit], [35, 35]);
  assert.equal(lineDef().onchange({ ...priced(order), qty: 60 }, 'qty', db, order).price_unit, 30);
});

test('a missing exchange rate applies the line edit, keeps the price and shows on the form until a price is typed', () => {
  let { db, lamp } = setup();
  const made = create(db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  db = create(made.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 9, min_qty: 1, currency_id: made.id }).db;
  const order = { partner_id: 2, state: 'draft', date_order: '2026-12-01', company_id: 1, order_line: [] };
  const onchange = lineDef().onchange;
  const line = onchange({ ...lineDef().newLine(order, db), product_id: lamp, qty: 3 }, 'product_id', db, order);
  assert.equal(line.product_id, lamp);
  assert.equal(line.name, 'Warm white, boxed');
  assert.equal(Number(line.price_unit) || 0, 0, 'no unconverted price is taken');
  const warnings = (lines) => models['purchase.order'].form.warnings({ ...order, order_line: lines }, db).map((w) => w.message);
  assert.deepEqual(warnings([line]), ['No XTS exchange rate is configured']);
  const typed = onchange({ ...line, price_unit: 12 }, 'price_unit', db, order);
  assert.deepEqual(warnings([typed]), []);
  assert.equal(onchange({ ...typed, qty: 4 }, 'qty', db, order).price_unit, 12);
});

test('selecting the order on a draft bill brings its sections and notes, without repeating them or touching typed notes', () => {
  let { db, po, lamp, bulb } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  const onchange = (r, previous = {}) => ({ ...r, ...models['account.move'].onchange(r, 'purchase_id', db, { previous }) });
  const mine = { display_type: 'line_note', name: 'Checked by stores', product_id: null, qty: 0, price_unit: 0 };
  const empty = { move_type: 'in_invoice', partner_id: 2, state: 'draft', invoice_line_ids: [mine] };
  let bill = onchange({ ...empty, purchase_id: po });
  const shape = (b) => b.invoice_line_ids.map((l) => [l.display_type ?? 'product', l.name ?? l.product_id]);
  assert.deepEqual(shape(bill), [['line_note', 'Checked by stores'], ['line_section', 'Lighting'], ['product', 'Warm white, boxed'], ['line_note', 'Spare parts note'], ['product', 'E27 bulbs']]);
  assert.deepEqual(shape(onchange(bill, bill)), shape(bill), 'reselecting the order adds nothing');
  bill = onchange({ ...bill, purchase_id: null }, { ...bill });
  assert.deepEqual(shape(bill), [['line_note', 'Checked by stores']], 'clearing the order drops its sections and notes only');
  assert.ok([lamp, bulb].every(Boolean));
});

test('the bill line purchase line picker leaves out sections and notes and never copies them onto a product row', () => {
  let { db, po, lamp } = setup();
  db = run(db, 'purchase.order', po, 'Confirm Order');
  const order = read(db, 'purchase.order', po);
  const field = models['account.move'].fields.invoice_line_ids.fields.purchase_line_id;
  const candidates = search(db, 'purchase.order.line').filter((l) => l.purchase_id === po && field.domain(l, { company_id: 1, parent_partner_id: 2 }, db));
  assert.deepEqual(candidates.map((l) => l.product_id).filter(Boolean).length, candidates.length);
  assert.equal(candidates.length, 2);
  const note = order.order_line.find((l) => l.display_type === 'line_note');
  const move = { move_type: 'in_invoice', partner_id: 2, company_id: 1, state: 'draft' };
  const row = models['account.move'].fields.invoice_line_ids.onchange({ product_id: lamp, name: 'Lamp', qty: 3, price_unit: 40, purchase_line_id: note.id }, 'purchase_line_id', db, move);
  assert.deepEqual([row.product_id, row.name, row.qty, row.price_unit], [lamp, 'Lamp', 3, 40]);
});

test('printed RFQs and orders show sections, subsections and notes as headings and notes', () => {
  const lines = [section('Lighting'), section('Lamps', 'line_subsection'), { product_id: 1, name: 'Lamp', qty: 2, price_unit: 5, tax: 0 }, section('Boxed', 'line_note')];
  const out = prepareOrderPrintLines(lines);
  assert.deepEqual(out.map((l) => [l.isSection, l.isSubsection, l.isNote, l.showSubtotal]), [[true, false, false, false], [false, true, false, false], [false, false, false, false], [false, false, true, false]]);
  assert.equal(out[2].lineAmount, 10);
});

test('a shared variant of another company\'s template brings neither its warning nor its description', () => {
  let { db } = setup();
  const beta = createCompany(db, { name: 'Beta Co' });
  db = updateSettings(beta.db, { group_warning_purchase: true });
  const template = create(db, 'product', { name: 'Beta lamp', type: 'goods', cost: 5, company_id: beta.id, description_purchase: 'Beta only', purchase_line_warn_msg: 'Beta warning' });
  const variant = create(template.db, 'product', { name: 'Beta lamp red', type: 'goods', cost: 5, variant_of: template.id });
  db = variant.db;
  const order = { partner_id: 2, state: 'draft', date_order: '2026-12-01', company_id: 1, order_line: [] };
  const line = lineDef().onchange({ ...lineDef().newLine(order, db), product_id: variant.id }, 'product_id', db, order);
  assert.equal(line.name, '');
  assert.deepEqual(vendorWarnings(db, { ...order, order_line: [line] }), []);
  const own = lineDef().onchange({ ...lineDef().newLine(order, db), product_id: variant.id }, 'product_id', db, { ...order, company_id: beta.id });
  assert.equal(own.name, 'Beta only', 'the template company still inherits it');
  assert.deepEqual(vendorWarnings(db, { ...order, company_id: beta.id, order_line: [own] }).map((w) => w.message), ['Beta lamp red - Beta warning']);
});

// Review fixes (PR #412, round 3).

test('blanket quantities count in the agreement unit: 10 dozen do not pass for 10 units, and legacy lines count as units', () => {
  let { db, start } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const made = create(db, 'product', { name: 'Screw box', type: 'goods', purchase_method: 'receive', cost: 6, uom_id: units.id });
  const agreement = create(made.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: made.id, product_qty: 24, price_unit: 5 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  let base = db = sync(start, db, ADMIN);
  const quote = newQuotationFromRequisition(db, agreement.id);
  db = quote.db;
  const [legacy] = read(db, 'purchase.order', quote.id).order_line;
  assert.equal(legacy.uom_id ?? null, null, 'quotations keep the agreement unit implicitly');
  const order = read(db, 'purchase.order', quote.id);
  const inDozens = lineDef().onchange({ ...legacy, uom_id: dozen.id, qty: 24 }, 'uom_id', db, order);
  assert.equal(inDozens.price_unit, 60, 'the agreed unit price per dozen');
  db = write(db, 'purchase.order', quote.id, { order_line: [inDozens] });
  assert.throws(() => run(db, 'purchase.order', quote.id, 'Confirm Order'), /Quantity exceeds the blanket order remaining quantity/);
  db = write(db, 'purchase.order', quote.id, { order_line: [{ ...inDozens, qty: 1.5 }] });
  db = run(db, 'purchase.order', quote.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => [l.qty_ordered, l.remaining]), [[18, 6]], '1.5 dozen consume 18 units');
  base = db = sync(base, db);
  const second = newQuotationFromRequisition(db, agreement.id);
  db = second.db;
  assert.equal(read(db, 'purchase.order', second.id).order_line[0].qty, 6);
  db = run(db, 'purchase.order', second.id, 'Confirm Order');
  assert.equal(remainingQty(db, agreement.id)[0].remaining, 0);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.requisition', agreement.id).line_ids[0].qty_ordered, 24, 'the server replay keeps the ordered quantity');
});

test('a price that could not be updated is pending: sending or confirming retries and stores it, or refuses while the rate is missing', () => {
  let { db, lamp, bulb, start } = setup();
  const made = create(db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  db = create(made.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 9, min_qty: 1, currency_id: made.id }).db;
  const quote = create(db, 'purchase.order', { partner_id: 2, date_order: '2026-12-01', order_line: [] });
  db = quote.db;
  let base = db = sync(start, db, ADMIN);
  const order = read(db, 'purchase.order', quote.id);
  const onchange = lineDef().onchange;
  // A typed bulb price, then the product changes to the lamp, whose vendor price needs the missing rate.
  const bulbLine = onchange({ ...lineDef().newLine(order, db), product_id: bulb, qty: 2 }, 'product_id', db, order);
  const typed = onchange({ ...bulbLine, price_unit: 7 }, 'price_unit', db, order);
  const stale = onchange({ ...typed, product_id: lamp }, 'product_id', db, order);
  assert.deepEqual([stale.price_unit, stale.price_pending], [7, true], 'the bulb price is kept but no longer counts as typed');
  db = write(db, 'purchase.order', quote.id, { order_line: [stale] });
  assert.throws(() => run(db, 'purchase.order', quote.id, 'Confirm Order'), /No XTS exchange rate is configured/);
  assert.throws(() => write(db, 'purchase.order', quote.id, { state: 'sent' }), /No XTS exchange rate is configured/, 'Send RFQ too');
  assert.equal(read(db, 'purchase.order', quote.id).state, 'draft');

  // The rate arrives: the form says the price is out of date, and confirming stores the vendor price.
  db = write(db, 'res.currency', made.id, { rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const warnings = models['purchase.order'].form.warnings(read(db, 'purchase.order', quote.id), db).map((w) => w.message);
  assert.deepEqual(warnings, ['Some unit prices are out of date: they are updated when the RFQ is sent or the order is confirmed']);
  db = run(db, 'purchase.order', quote.id, 'Confirm Order');
  const [line] = read(db, 'purchase.order', quote.id).order_line;
  assert.deepEqual([read(db, 'purchase.order', quote.id).state, line.price_unit, line.technical_price_unit, line.price_pending], ['purchase', 4.5, 4.5, undefined]);
  const [receipt] = search(db, 'stock.picking').filter((p) => p.purchase_id === quote.id);
  assert.deepEqual(receipt.move_ids.map((m) => m.product_id), [lamp]);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', quote.id).order_line[0].price_unit, 4.5, 'the server replay keeps the stored price');

  // Typing a price settles a pending line; a chosen tender alternative is refused while its price is pending.
  assert.equal(onchange({ ...stale, price_unit: 7 }, 'price_unit', db, order).price_pending, undefined);
  let other = setup();
  const xts = create(other.db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  other.db = create(xts.db, 'product.supplierinfo', { partner_id: 2, product_id: other.lamp, price: 9, min_qty: 1, currency_id: xts.id }).db;
  const tender = create(other.db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: other.lamp, product_qty: 4 }] });
  other.db = confirmRequisition(tender.db, tender.id);
  const alt = create(other.db, 'purchase.order', { partner_id: 2, requisition_id: tender.id, order_line: [{ ...stale, product_id: other.lamp }] });
  assert.throws(() => run(alt.db, 'purchase.order', alt.id, 'Choose Alternative'), /No XTS exchange rate is configured/);
  assert.throws(() => chooseAlternative(alt.db, alt.id), /No XTS exchange rate is configured/, 'the shared confirmation path refuses it too');
});

test('vendor pricelists and blanket agreements of another company never price an order', () => {
  let { db, lamp } = setup();
  const beta = createCompany(db, { name: 'Beta Co' });
  db = create(beta.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 35, min_qty: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 20, min_qty: 1, company_id: beta.id }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: lamp, price: 15, min_qty: 1, company_id: beta.id }).db;
  const onchange = lineDef().onchange;
  const draft = { partner_id: 2, state: 'draft', date_order: '2026-12-01', company_id: 1, order_line: [] };
  const line = onchange({ ...lineDef().newLine(draft, db), product_id: lamp, qty: 2 }, 'product_id', db, draft);
  assert.equal(line.price_unit, 35, 'only the order company\'s pricelist, both being present');
  assert.equal(onchange({ ...lineDef().newLine(draft, db), product_id: lamp, qty: 2 }, 'product_id', db, { ...draft, company_id: beta.id }).price_unit, 20);
  const moved = models['purchase.order'].onchange({ ...draft, company_id: beta.id, order_line: [line] }, 'company_id', db, {}).order_line;
  assert.equal(moved[0].price_unit, 20, 'changing the company reprices from its own pricelist');
  // Vendor 3 has a pricelist in Beta only: in company 1 a quantity change keeps the price, as for an unlisted vendor.
  const kept = { ...line, price_unit: 50, technical_price_unit: 50 };
  assert.equal(onchange({ ...kept, qty: 3 }, 'qty', db, { ...draft, partner_id: 3 }).price_unit, 50);

  // A Beta blanket agreement is not offered to, does not price and cannot be saved on a company 1 quotation.
  const agreement = create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, company_id: beta.id, line_ids: [{ product_id: lamp, product_qty: 100, price_unit: 25 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  const field = models['purchase.order'].fields.requisition_id;
  assert.equal(field.domain(read(db, 'purchase.requisition', agreement.id), draft, db), false);
  assert.equal(field.domain(read(db, 'purchase.requisition', agreement.id), { ...draft, company_id: beta.id }, db), true);
  const linked = { ...draft, requisition_id: agreement.id };
  assert.equal(onchange({ ...line, qty: 4 }, 'qty', db, linked).price_unit, 35, 'the vendor price, not the foreign agreement\'s 25');
  assert.throws(() => create(db, 'purchase.order', { ...linked, order_line: [line] }), /The purchase agreement belongs to another company/);

  // A Beta quotation of the agreement moved to company 1 loses the agreed price and cannot be saved or confirmed.
  const quote = newQuotationFromRequisition(db, agreement.id);
  db = quote.db;
  const order = read(db, 'purchase.order', quote.id);
  assert.equal(order.company_id, beta.id);
  const moved1 = models['purchase.order'].onchange({ ...order, company_id: 1 }, 'company_id', db, {}).order_line;
  assert.equal(moved1[0].price_unit, 35);
  assert.throws(() => write(db, 'purchase.order', quote.id, { company_id: 1, order_line: moved1 }), /The purchase agreement belongs to another company/);
  const raw = { ...db, records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((p) => (p.id === quote.id ? { ...p, company_id: 1 } : p)) } };
  assert.throws(() => run(raw, 'purchase.order', quote.id, 'Confirm Order'), /The purchase agreement belongs to another company/);
});
