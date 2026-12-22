import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, updateSettings, setActiveCompany } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { selectedSeller, withOrderSections } from './models/purchase-order-lines.js';
import { vendorWarnings } from './models/crm.js';
import { applyVendorPrices, chooseAlternative, compareAlternatives, confirmRequisition, migrateSupplierinfoCompany, newQuotationFromRequisition, remainingQty } from './models/purchaseplus.js';
import { rateAt } from './models/currency.js';
import { createCompany, restrictRecords, setCompanies } from './models/company.js';
import { newDefaults } from './views/formDefaults.js';
import { computeQtyToOrder, orderOrderpoints } from './models/orderpoint.js';
import { replenish, vendorPrice } from './models/routes.js';
import { prepareOrderPrintLines } from './models/invoicePrint.js';
import { ensureMainWarehouse, mainWarehouse } from './models/warehouse.js';
import { companyRouteId } from './models/orderpoint-route.js';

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
  assert.equal(legacy.uom_id, units.id, 'quotations carry the agreement unit (Odoo _prepare_purchase_order_line)');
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

test('Apply Vendor Prices settles a pending price once the rate exists; an unmatched line stays pending', () => {
  let { db, lamp, bulb } = setup();
  const made = create(db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  db = create(made.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 9, min_qty: 1, currency_id: made.id }).db;
  const pending = (product, price) => ({ product_id: product, qty: 2, price_unit: price, technical_price_unit: price, price_pending: true, tax: 0 });
  const quote = create(db, 'purchase.order', { partner_id: 2, date_order: '2026-12-01', order_line: [pending(lamp, 7), pending(bulb, 3)] });
  db = write(quote.db, 'res.currency', made.id, { rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const applied = applyVendorPrices(db, read(db, 'purchase.order', quote.id));
  assert.deepEqual(applied.order_line.map((l) => [l.price_unit, l.price_pending ?? false]), [[4.5, false], [3, true]]);
  db = run(db, 'purchase.order', quote.id, 'Apply Vendor Prices');
  const onlyBulb = { ...read(db, 'purchase.order', quote.id), order_line: read(db, 'purchase.order', quote.id).order_line.filter((l) => l.product_id === lamp) };
  assert.deepEqual(models['purchase.order'].form.warnings(onlyBulb, db).map((w) => w.message), [], 'the applied line no longer warns');
  assert.equal(read(db, 'purchase.order', quote.id).order_line[0].price_pending, undefined);
});

test('vendor pricelists and purchase agreements made from the form in a branch belong to it and serve its RFQs', () => {
  let { db, lamp, start } = setup();
  const branch = createCompany(db, { name: 'Branch Co' });
  db = setCompanies(branch.db, { current: branch.id, allowed: [1, branch.id] });
  const leaf = { defaults: {} };
  const info = newDefaults(db, 'product.supplierinfo', leaf, new URLSearchParams());
  assert.equal(info.company_id, branch.id, 'the pricelist form defaults to the selected company');
  assert.equal(models['product.supplierinfo'].fields.company_id.multiCompanyOnly, true);
  assert.ok(models['product.supplierinfo'].form.groups.flat().includes('company_id'));
  db = create(db, 'product.supplierinfo', { ...info, partner_id: 2, product_id: lamp, price: 33, min_qty: 1 }).db;
  const agreementVals = newDefaults(db, 'purchase.requisition', leaf, new URLSearchParams());
  assert.equal(agreementVals.company_id, branch.id, 'the agreement form defaults to the selected company');
  assert.ok(models['purchase.requisition'].form.groups.flat().includes('company_id'));
  const line = models['purchase.requisition'].fields.line_ids.onchange({ ...models['purchase.requisition'].fields.line_ids.newLine(), product_id: lamp, product_qty: 50, price_unit: 25 }, 'product_id', db);
  const agreement = create(db, 'purchase.requisition', { ...agreementVals, vendor_id: 2, line_ids: [line] });
  db = confirmRequisition(agreement.db, agreement.id);
  db = sync(start, db, ADMIN);
  const order = { ...newDefaults(db, 'purchase.order', leaf, new URLSearchParams()), partner_id: 2, date_order: '2026-12-01' };
  assert.equal(order.company_id, branch.id);
  const onchange = lineDef().onchange;
  assert.equal(onchange({ ...lineDef().newLine(order, db), product_id: lamp, qty: 2 }, 'product_id', db, order).price_unit, 33, 'the branch pricelist prices the branch RFQ');
  assert.equal(models['purchase.order'].fields.requisition_id.domain(read(db, 'purchase.requisition', agreement.id), order, db), true, 'and its agreement is offered');
  const quote = newQuotationFromRequisition(db, agreement.id);
  assert.equal(read(quote.db, 'purchase.order', quote.id).company_id, branch.id);
  // The same-company checks stay: a product of company 1 only cannot be listed by a branch pricelist.
  const mainOnly = create(db, 'product', { name: 'Main only', type: 'goods', company_id: 1 });
  assert.throws(() => create(mainOnly.db, 'product.supplierinfo', { ...info, partner_id: 2, product_id: mainOnly.id, price: 1 }), /select a record shared with or belonging to this company/);
});

test('replenishment retries with its own company\'s vendor minimum, not a smaller one of another company', () => {
  let db = seed();
  const product = create(db, 'product', { name: 'Bracket', type: 'goods', cost: 3 });
  db = product.db;
  const beta = createCompany(db, { name: 'Beta Co' });
  db = beta.db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 4, min_qty: 10, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: product.id, price: 5, min_qty: 2, company_id: beta.id }).db;
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 1, qty_to_order_manual: 1, route_id: companyRouteId(db, 'buy'), company_id: 1 });
  const before = search(op.db, 'purchase.order').length;
  const next = orderOrderpoints(op.db, [op.id]);
  const [rfq] = search(next, 'purchase.order').slice(before);
  assert.ok(rfq, 'an RFQ is created although the product has no fallback vendor');
  // The vendor is picked on the raised minimum, but the RFQ orders the demand (1), which no vendor line prices: as Odoo's
  // _prepare_purchase_order_line, 0, not the 10-piece tier's 4.
  assert.deepEqual([rfq.partner_id, rfq.company_id, rfq.order_line[0].qty, rfq.order_line[0].price_unit], [2, 1, 1, 0]);
  // Extending the same draft RFQ adds the new 3 units onto the existing 1 unit (A5 -> 4).
  const again = orderOrderpoints(write(next, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 3 }), [op.id]);
  assert.equal(search(again, 'purchase.order').length, before + 1, 'the draft RFQ is extended');
  const [merged] = read(again, 'purchase.order', rfq.id).order_line;
  assert.deepEqual([merged.qty, merged.price_unit], [4, 0]);
});

test('an exact blanket quantity after unit conversion is accepted, a larger one refused, and exhaustion leaves nothing', () => {
  let { db } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const made = create(db, 'product', { name: 'Washer', type: 'goods', purchase_method: 'receive', cost: 1, uom_id: units.id });
  const agreement = create(made.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: made.id, product_qty: 1.2, price_unit: 5 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  const quote = newQuotationFromRequisition(db, agreement.id);
  db = quote.db;
  const [line] = read(db, 'purchase.order', quote.id).order_line;
  const over = write(db, 'purchase.order', quote.id, { order_line: [{ ...line, uom_id: dozen.id, qty: 0.11 }] });
  assert.throws(() => run(over, 'purchase.order', quote.id, 'Confirm Order'), /Quantity exceeds the blanket order remaining quantity/);
  db = write(db, 'purchase.order', quote.id, { order_line: [{ ...line, uom_id: dozen.id, qty: 0.1 }] });
  db = run(db, 'purchase.order', quote.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => [l.qty_ordered, l.remaining]), [[1.2, 0]]);
});

test('an agreement keeps the unit it was made in when the product\'s unit changes later', () => {
  let { db, start } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const made = create(db, 'product', { name: 'Hinge', type: 'goods', purchase_method: 'receive', cost: 6, uom_id: units.id });
  const agreement = create(made.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: made.id, product_qty: 24, price_unit: 5 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  assert.equal(read(db, 'purchase.requisition', agreement.id).line_ids[0].uom_id, units.id, 'confirming stores the agreement unit');
  const quote = newQuotationFromRequisition(db, agreement.id);
  db = quote.db;
  assert.equal(read(db, 'purchase.order', quote.id).order_line[0].uom_id, units.id, 'the quotation line carries it');
  db = write(db, 'purchase.order', quote.id, { order_line: read(db, 'purchase.order', quote.id).order_line.map((l) => ({ ...l, qty: 12 })) });
  db = run(db, 'purchase.order', quote.id, 'Confirm Order');
  let base = db = sync(start, db, ADMIN);
  db = write(db, 'product', made.id, { uom_id: dozen.id });
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => [l.qty_ordered, l.remaining]), [[12, 12]], 'still 12 of 24 units');
  const second = newQuotationFromRequisition(db, agreement.id);
  db = second.db;
  const [next] = read(db, 'purchase.order', second.id).order_line;
  assert.deepEqual([next.uom_id, next.qty, next.price_unit], [units.id, 12, 5], 'the rest is quoted in units at the agreed price');
  const order = read(db, 'purchase.order', second.id);
  assert.equal(lineDef().onchange({ ...next, uom_id: dozen.id, qty: 1 }, 'uom_id', db, order).price_unit, 60, 'the agreed unit price per dozen');
  // A unitless (legacy) order line now counts in the product's new stock unit: one dozen is 12 agreed units.
  const legacy = write(db, 'purchase.order', second.id, { order_line: [{ ...next, uom_id: null, qty: 1 }] });
  const confirmed = run(legacy, 'purchase.order', second.id, 'Confirm Order');
  assert.deepEqual(remainingQty(confirmed, agreement.id).map((l) => [l.qty_ordered, l.remaining]), [[24, 0]]);
  db = sync(base, confirmed);
  assert.equal(read(db, 'purchase.requisition', agreement.id).line_ids[0].uom_id, units.id, 'the server replay keeps the agreement unit');
});

test('a pending price retried on a unitless line is priced in its stock unit, not the purchase unit', () => {
  let { db, start } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const made = create(db, 'product', { name: 'Nut', type: 'goods', purchase_method: 'receive', cost: 2, uom_id: units.id, uom_po_id: dozen.id });
  const xts = create(made.db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  const quote = create(xts.db, 'purchase.order', { partner_id: 2, date_order: '2026-12-01', currency_id: xts.id, order_line: [{ product_id: made.id, qty: 24, price_unit: 1, technical_price_unit: 1, price_pending: true, tax: 0 }] });
  db = write(quote.db, 'res.currency', xts.id, { rate_ids: [{ date: '2026-01-01', rate: 3 }] });
  let base = db = sync(start, db, ADMIN);
  db = run(db, 'purchase.order', quote.id, 'Confirm Order');
  const [line] = read(db, 'purchase.order', quote.id).order_line;
  assert.deepEqual([line.uom_id ?? null, line.qty, line.price_unit, line.price_pending], [units.id, 24, 6, undefined], 'cost 2 per unit at rate 3, not 24 per dozen');
  const [receipt] = search(db, 'stock.picking').filter((p) => p.purchase_id === quote.id);
  assert.equal(receipt.move_ids[0].product_uom_qty ?? receipt.move_ids[0].qty ?? receipt.move_ids[0].quantity, 24);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', quote.id).order_line[0].price_unit, 6);
  // The same line's quantity change and a vendor price follow the stock unit too.
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: made.id, price: 12, min_qty: 1, uom_id: dozen.id }).db;
  const draft = { partner_id: 2, state: 'draft', date_order: '2026-12-01', company_id: 1, order_line: [] };
  assert.equal(lineDef().onchange({ product_id: made.id, qty: 30, price_unit: 1, technical_price_unit: 1, tax: 0 }, 'qty', db, draft).price_unit, 1, '12 per dozen is 1 per unit');
});

test('a one-dozen agreement is filled exactly by 11 units and then 1 unit, on the server too', () => {
  let { db, start } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const made = create(db, 'product', { name: 'Spacer', type: 'goods', purchase_method: 'receive', cost: 1, uom_id: units.id });
  const agreement = create(made.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: made.id, product_qty: 1, uom_id: dozen.id, price_unit: 60 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  let base = db = sync(start, db, ADMIN);
  const order = (qty) => {
    const quote = newQuotationFromRequisition(db, agreement.id);
    const [line] = read(quote.db, 'purchase.order', quote.id).order_line;
    return { db: write(quote.db, 'purchase.order', quote.id, { order_line: [{ ...line, uom_id: units.id, qty, price_unit: 5 }] }), id: quote.id };
  };
  const first = order(11);
  db = run(first.db, 'purchase.order', first.id, 'Confirm Order');
  base = db = sync(base, db);
  const tooMany = order(2);
  assert.throws(() => run(tooMany.db, 'purchase.order', tooMany.id, 'Confirm Order'), /Quantity exceeds the blanket order remaining quantity/);
  const last = order(1);
  db = run(last.db, 'purchase.order', last.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => [l.qty_ordered, l.remaining]), [[1, 0]], 'exhausted, with no tiny remainder');
  assert.throws(() => newQuotationFromRequisition(db, agreement.id), /No quantity remains to order/);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.requisition', agreement.id).line_ids[0].qty_ordered, 1);
});

test('a vendor price per dozen prices a unitless line counting units per unit: Apply Vendor Prices and tender quotations', () => {
  let { db, start } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const made = create(db, 'product', { name: 'Clip', type: 'goods', purchase_method: 'receive', cost: 2, uom_id: units.id, uom_po_id: dozen.id });
  db = create(made.db, 'product.supplierinfo', { partner_id: 2, product_id: made.id, price: 12, min_qty: 1, uom_id: dozen.id }).db;
  const quote = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: made.id, qty: 24, price_unit: 3, technical_price_unit: 3, price_pending: true, tax: 0 }] });
  db = quote.db;
  const applied = applyVendorPrices(db, read(db, 'purchase.order', quote.id));
  assert.deepEqual([applied.order_line[0].uom_id ?? null, applied.order_line[0].price_unit, applied.order_line[0].price_pending], [units.id, 1, undefined], '12 per dozen is 1 per unit, not 12 per unit');
  let base = db = sync(start, db, ADMIN);
  base = db = sync(base, run(db, 'purchase.order', quote.id, 'Apply Vendor Prices'));
  db = run(db, 'purchase.order', quote.id, 'Confirm Order');
  const [receipt] = search(db, 'stock.picking').filter((p) => p.purchase_id === quote.id);
  assert.equal(receipt.move_ids[0].product_uom_qty ?? receipt.move_ids[0].qty ?? receipt.move_ids[0].quantity, 24);
  db = run(db, 'stock.picking', receipt.id, 'Validate');
  db = run(db, 'purchase.order', quote.id, 'Create Bill');
  const [bill] = bills(db, quote.id);
  assert.equal(bill.invoice_line_ids.find((l) => l.product_id === made.id).price_unit, 1);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.order', quote.id).order_line[0].price_unit, 1);

  // A tender line stored before agreement units (no uom_id) is quoted in stock units, per unit, as well.
  const tender = create(db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: made.id, product_qty: 24, price_unit: 0 }] });
  const ongoing = { ...tender.db, records: { ...tender.db.records, 'purchase.requisition': tender.db.records['purchase.requisition'].map((r) => (r.id === tender.id ? { ...r, state: 'ongoing' } : r)) } };
  const tenderQuote = newQuotationFromRequisition(ongoing, tender.id, { partnerId: 2 });
  const [line] = read(tenderQuote.db, 'purchase.order', tenderQuote.id).order_line;
  assert.deepEqual([line.uom_id ?? null, line.qty, line.price_unit], [units.id, 24, 1]);
});

test("an order line's unit must be of the product's unit category, without blocking orders stored before the check", () => {
  const { db: base } = setup();
  const [units, dozen, kg] = ['Units', 'Dozens', 'kg'].map((name) => search(base, 'uom.uom').find((u) => u.name === name));
  const made = create(base, 'product', { name: 'Bolt', type: 'goods', cost: 1, uom_id: units.id });
  const line = { product_id: made.id, qty: 2, price_unit: 5 };
  const { domain } = models['purchase.order'].fields.order_line.fields.uom_id;
  assert.deepEqual([units, dozen, kg].map((u) => domain(u, line, made.db)), [true, true, false]);
  assert.equal(domain(kg, {}, made.db), true, 'no product picked yet: any unit');
  const refused = /The unit of a purchase order line must be in the same category/;
  assert.throws(() => create(made.db, 'purchase.order', { partner_id: 2, order_line: [{ ...line, uom_id: kg.id }] }), refused);
  const order = create(made.db, 'purchase.order', { partner_id: 2, order_line: [{ ...line, uom_id: dozen.id }] });
  assert.throws(() => write(order.db, 'purchase.order', order.id, { order_line: [{ ...line, uom_id: kg.id }] }), refused);
  const old = { ...order.db, records: { ...order.db.records, 'purchase.order': order.db.records['purchase.order'].map((o) => (o.id === order.id ? { ...o, order_line: o.order_line.map((l) => ({ ...l, uom_id: kg.id })) } : o)) } };
  assert.equal(read(write(old, 'purchase.order', order.id, { partner_ref: 'X1' }), 'purchase.order', order.id).partner_ref, 'X1');
});

test('an agreement line unit must be of the product\'s unit category: the picker offers only those and saving refuses others', () => {
  let { db } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const kg = search(db, 'uom.uom').find((u) => u.name === 'kg');
  const made = create(db, 'product', { name: 'Bolt', type: 'goods', purchase_method: 'receive', cost: 1, uom_id: units.id });
  db = made.db;
  const field = models['purchase.requisition'].fields.line_ids.fields.uom_id;
  const line = { product_id: made.id, product_qty: 2, price_unit: 5 };
  assert.deepEqual([units, dozen, kg].map((u) => field.domain(u, line, db)), [true, true, false]);
  assert.equal(field.domain(kg, { product_qty: 1 }, db), true, 'no product picked yet: any unit');
  assert.throws(() => create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ ...line, uom_id: kg.id }] }), /The unit of a purchase agreement line must be in the same category/);
  const right = create(db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ ...line, uom_id: dozen.id }] });
  db = confirmRequisition(right.db, right.id);
  const quote = newQuotationFromRequisition(db, right.id);
  db = run(quote.db, 'purchase.order', quote.id, 'Confirm Order');
  const [receipt] = search(db, 'stock.picking').filter((p) => p.purchase_id === quote.id);
  assert.ok(receipt, 'a compatible alternate unit still makes a receipt');
});

test('replenishment counts a vendor minimum of one dozen as 12 units, and prices its RFQ per unit', () => {
  let db = seed();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const product = create(db, 'product', { name: 'Fuse', type: 'goods', cost: 2, uom_id: units.id });
  db = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 12, min_qty: 1, uom_id: dozen.id }).db;
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 10, route_id: companyRouteId(db, 'buy'), company_id: 1 });
  db = op.db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 12, 'raised to the one-dozen minimum in units');
  const before = search(db, 'purchase.order').length;
  const next = orderOrderpoints(db, [op.id]);
  const [rfq] = search(next, 'purchase.order').slice(before);
  assert.ok(rfq, 'the pack-only vendor is found');
  assert.deepEqual([rfq.partner_id, rfq.order_line[0].uom_id ?? null, rfq.order_line[0].qty, rfq.order_line[0].price_unit], [2, units.id, 12, 1]);
  // A manual quantity below the pack still finds the vendor on the minimum, ordering the demand at Odoo's price 0.
  const manual = orderOrderpoints(write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 10 }), [op.id]);
  const [small] = search(manual, 'purchase.order').slice(before);
  assert.deepEqual([small.partner_id, small.order_line[0].qty, small.order_line[0].price_unit], [2, 10, 0]);
});

test('a reordering rule without a company buys with company 1\'s vendor lines and RFQs only', () => {
  let db = seed();
  const product = create(db, 'product', { name: 'Gasket', type: 'goods', cost: 9 });
  db = product.db;
  const beta = createCompany(db, { name: 'Beta Co' });
  db = beta.db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 4, min_qty: 1, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: product.id, price: 3, min_qty: 1, company_id: beta.id }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 2, min_qty: 50, company_id: beta.id }).db;
  const betaDraft = create(db, 'purchase.order', { partner_id: 2, origin: 'Replenishment', company_id: beta.id, order_line: [] });
  db = betaDraft.db;
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 4, route_id: companyRouteId(db, 'buy'), company_id: 1 });
  // A rule stored before companies (no company_id).
  db = { ...op.db, records: { ...op.db.records, 'stock.warehouse.orderpoint': op.db.records['stock.warehouse.orderpoint'].map((r) => (r.id === op.id ? (({ company_id, ...rest }) => rest)(r) : r)) } };
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 4, 'Beta\'s 50-piece minimum does not raise it');
  const before = search(db, 'purchase.order').length;
  const next = orderOrderpoints(db, [op.id]);
  const [rfq] = search(next, 'purchase.order').slice(before);
  assert.deepEqual([rfq.partner_id, rfq.company_id, rfq.order_line[0].qty, rfq.order_line[0].price_unit], [2, 1, 4, 4], 'company 1\'s vendor and price, not Beta\'s cheaper 3');
  assert.deepEqual(read(next, 'purchase.order', betaDraft.id).order_line, [], 'Beta\'s draft RFQ is not extended');
});

test('a vendor line without a company is shared by every company; an owned one stays with its company', () => {
  let { db, lamp } = setup();
  const beta = createCompany(db, { name: 'Beta Co' });
  db = create(beta.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 31, min_qty: 1, company_id: null }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: lamp, price: 30, min_qty: 1, company_id: beta.id }).db;
  assert.equal(search(db, 'product.supplierinfo').filter((s) => s.product_id === lamp && !s.company_id).length, 1, 'stored without a company');
  assert.deepEqual([1, beta.id].map((companyId) => vendorPrice(db, lamp, { qty: 2, companyId })?.partner_id), [2, 3]);
  assert.equal(vendorPrice(db, lamp, { partnerId: 2, qty: 2, companyId: beta.id })?.price, 31, 'Beta orders use the shared line too');
  const draft = { partner_id: 2, state: 'draft', company_id: beta.id, order_line: [] };
  assert.equal(lineDef().onchange({ ...lineDef().newLine(draft, db), product_id: lamp, qty: 2 }, 'product_id', db, draft).price_unit, 31);
});

test('a tender comparison reports the lead days of the quotation company\'s vendor line', () => {
  let { db, lamp } = setup();
  const beta = createCompany(db, { name: 'Beta Co' });
  db = create(beta.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 10, min_qty: 1, delay: 3, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 12, min_qty: 1, delay: 9, company_id: beta.id }).db;
  const tender = create(db, 'purchase.requisition', { type: 'tender', company_id: beta.id, line_ids: [{ product_id: lamp, product_qty: 5, price_unit: 0 }] });
  db = confirmRequisition(tender.db, tender.id);
  const quote = newQuotationFromRequisition(db, tender.id, { partnerId: 2 });
  db = quote.db;
  assert.equal(read(db, 'purchase.order', quote.id).company_id, beta.id);
  const [row] = compareAlternatives(db, tender.id);
  assert.deepEqual(row.alternatives.map((a) => [a.partner_id, a.price, a.delay]), [[2, 12, 9]]);
  db = run(db, 'purchase.requisition', tender.id, 'Compare');
  assert.ok(db.messages.some((m) => m.model === 'purchase.requisition' && m.res_id === tender.id && String(m.body).includes('lead days 9')), 'the chatter shows Beta\'s delay');
});

// Qodo round on PR #412: shared vendor lines for branch buyers, shared lines naming another company's vendor, vendor
// lines in another unit category, exact fractional minimums and large blanket orders.

/** Put a record straight into the store, as one saved before a check existed. */
const stored = (db, model, vals) => {
  const id = Math.max(0, ...(db.records[model] ?? []).map((r) => r.id)) + 1;
  return { db: { ...db, records: { ...db.records, [model]: [...(db.records[model] ?? []), { id, ...vals }] } }, id };
};

test('a branch-only buyer prices a branch RFQ from a vendor line shared by every company, not from the main company\'s', () => {
  let { db, lamp } = setup();
  const beta = createCompany(db, { name: 'Beta Co' });
  db = create(beta.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 31, min_qty: 1, company_id: null }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 20, min_qty: 1, company_id: 1 }).db;
  // The database a user limited to Beta receives (sync and REST snapshots are cut by company visibility).
  const branchDb = { ...db, records: restrictRecords(db, new Set([beta.id])).records };
  assert.deepEqual(search(branchDb, 'product.supplierinfo').filter((s) => s.product_id === lamp).map((s) => s.price), [31], 'the shared line reaches the branch, the main company\'s does not');
  assert.equal(vendorPrice(branchDb, lamp, { partnerId: 2, qty: 2, companyId: beta.id })?.price, 31);
  const draft = { partner_id: 2, state: 'draft', company_id: beta.id, order_line: [] };
  assert.equal(lineDef().onchange({ ...lineDef().newLine(draft, branchDb), product_id: lamp, qty: 2 }, 'product_id', branchDb, draft).price_unit, 31);
  // Working in Beta (the ORM's active company) shows the shared line too, and still hides company 1's.
  setActiveCompany(beta.id);
  try {
    assert.deepEqual(search(db, 'product.supplierinfo').filter((s) => s.product_id === lamp).map((s) => s.price), [31]);
  } finally {
    setActiveCompany(null);
  }
});

test('a shared vendor line naming company 1\'s vendor is refused, and an older one never stops another company\'s replenishment', () => {
  let db = seed();
  const product = create(db, 'product', { name: 'Hinge', type: 'goods', cost: 9 });
  db = product.db;
  const beta = createCompany(db, { name: 'Beta Co' });
  db = beta.db;
  const mainVendor = create(db, 'res.partner', { name: 'Main-only vendor', company_id: 1 });
  db = mainVendor.db;
  assert.throws(() => create(db, 'product.supplierinfo', { partner_id: mainVendor.id, product_id: product.id, price: 1, min_qty: 1, company_id: null }),
    /Vendor: select a record shared by every company, or set a company on this line/);
  const owned = create(db, 'product.supplierinfo', { partner_id: mainVendor.id, product_id: product.id, price: 1, min_qty: 1, company_id: 1 });
  assert.throws(() => write(owned.db, 'product.supplierinfo', owned.id, { company_id: null }), /Vendor: select a record shared by every company/);
  // A line stored before the check: shared, cheapest, but its vendor is company 1's.
  const legacy = stored(db, 'product.supplierinfo', { partner_id: mainVendor.id, product_id: product.id, price: 1, min_qty: 1, company_id: null, sequence: 10, delay: 0 });
  db = write(legacy.db, 'product.supplierinfo', legacy.id, { price: 2 });
  assert.equal(read(db, 'product.supplierinfo', legacy.id).price, 2, 'an older line stays editable');
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: product.id, price: 5, min_qty: 1, company_id: null }).db;
  db = ensureMainWarehouse(db, beta.id);
  for (const companyId of [1, beta.id]) {
    const wh = mainWarehouse(db, companyId);
    db = create(db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 4, route_id: companyRouteId(db, 'buy', companyId), trigger: 'auto', company_id: companyId }).db;
  }
  const before = search(db, 'purchase.order').length;
  const next = replenish(db);
  const rfqs = search(next, 'purchase.order').slice(before).map((po) => [po.company_id, po.partner_id, po.order_line[0].price_unit]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(rfqs, [[1, mainVendor.id, 2], [beta.id, 3, 5]], 'company 1 keeps its vendor; Beta buys from the vendor it may use');
});

test('a vendor line in another unit category is refused, and an older one blocks neither manufacture nor other buy rules', () => {
  let db = seed();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const kg = search(db, 'uom.uom').find((u) => u.name === 'kg');
  const made = create(db, 'product', { name: 'Shelf', type: 'goods', cost: 20, uom_id: units.id });
  const bought = create(made.db, 'product', { name: 'Bracket', type: 'goods', cost: 3, uom_id: units.id });
  db = bought.db;
  assert.throws(() => create(db, 'product.supplierinfo', { partner_id: 2, product_id: bought.id, price: 1, min_qty: 1, uom_id: kg.id }), /The vendor unit must be in the same category as the product unit/);
  for (const productId of [made.id, bought.id]) db = stored(db, 'product.supplierinfo', { partner_id: 2, product_id: productId, price: 1, min_qty: 1, uom_id: kg.id, company_id: 1, sequence: 1, delay: 0 }).db;
  // A valid vendor minimum on the manufactured product: a Manufacture rule does not buy, so it is not raised to 50.
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: made.id, price: 15, min_qty: 50, uom_id: units.id, company_id: 1 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: bought.id, price: 2, min_qty: 1, uom_id: units.id, company_id: 1 }).db;
  db = create(db, 'mrp.bom', { name: 'Shelf BoM', product_id: made.id, product_qty: 1, components: [{ product_id: bought.id, qty: 2 }] }).db;
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const rule = (productId, route) => create(db, 'stock.warehouse.orderpoint', { product_id: productId, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 2, product_max_qty: 5, route_id: route, trigger: 'auto', company_id: 1 });
  const make = rule(made.id, 'manufacture');
  db = make.db;
  const buy = rule(bought.id, 'buy');
  db = buy.db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', make.id)), 5, 'no vendor minimum on a Manufacture rule');
  assert.equal(vendorPrice(db, bought.id, { qty: 5, companyId: 1 })?.partner_id, 3, 'the kilogram line is skipped, not thrown on');
  const before = { po: search(db, 'purchase.order').length, mo: search(db, 'mrp.production').length };
  const next = replenish(db);
  const [mo] = search(next, 'mrp.production').slice(before.mo);
  assert.deepEqual([mo?.product_id, mo?.product_qty], [made.id, 5]);
  const [rfq] = search(next, 'purchase.order').slice(before.po);
  assert.deepEqual([rfq?.partner_id, rfq?.order_line[0].product_id, rfq?.order_line[0].qty, rfq?.order_line[0].price_unit], [3, bought.id, 5, 2]);
});

test('replenishment meets a fractional pack minimum exactly (0.7 dozen is 8.4 units), and below it gets no tier price', () => {
  let db = seed();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const product = create(db, 'product', { name: 'Washer', type: 'goods', cost: 2, uom_id: units.id });
  db = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 12, min_qty: 0.7, uom_id: dozen.id }).db;
  assert.equal(vendorPrice(db, product.id, { qty: 8.4, uomId: units.id })?.price, 1, 'exactly the minimum qualifies');
  assert.equal(vendorPrice(db, product.id, { qty: 8.39, uomId: units.id }), null, 'just below it does not');
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 5, product_max_qty: 6, route_id: companyRouteId(db, 'buy'), company_id: 1 });
  db = op.db;
  // A2/A3: demand 6 is never raised to 8.4; blank Multiple on Buy uses Dozens -> 6 rounds up to 12 (>= 8.4 -> price 1).
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 12);
  const before = search(db, 'purchase.order').length;
  const [rfq] = search(orderOrderpoints(db, [op.id]), 'purchase.order').slice(before);
  assert.deepEqual([rfq?.partner_id, rfq?.order_line[0].qty, rfq?.order_line[0].price_unit], [2, 12, 1]);
  const [small] = search(orderOrderpoints(write(db, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: 8 }), [op.id]), 'purchase.order').slice(before);
  assert.deepEqual([small?.partner_id, small?.order_line[0].qty, small?.order_line[0].price_unit], [2, 8, 0], 'picked on the minimum, priced 0 below it');
});

test('a 20,000,000-unit blanket order keeps a 0.01 balance and refuses a 0.01 overage', () => {
  let { db, start } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const made = create(db, 'product', { name: 'Rivet', type: 'goods', purchase_method: 'receive', cost: 1, uom_id: units.id });
  const agreement = create(made.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: made.id, product_qty: 20000000, uom_id: units.id, price_unit: 1 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  let base = db = sync(start, db, ADMIN);
  const order = (qty) => {
    const quote = newQuotationFromRequisition(db, agreement.id);
    const [line] = read(quote.db, 'purchase.order', quote.id).order_line;
    return { db: write(quote.db, 'purchase.order', quote.id, { order_line: [{ ...line, qty }] }), id: quote.id };
  };
  const first = order(19999999.99);
  db = run(first.db, 'purchase.order', first.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => l.remaining), [0.01], 'the last 0.01 is still left');
  base = db = sync(base, db);
  const over = order(0.02);
  assert.throws(() => run(over.db, 'purchase.order', over.id, 'Confirm Order'), /Quantity exceeds the blanket order remaining quantity/);
  const last = order(0.01);
  db = run(last.db, 'purchase.order', last.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => l.remaining), [0]);
  db = sync(base, db);
  assert.equal(read(db, 'purchase.requisition', agreement.id).line_ids[0].qty_ordered, 20000000);
});

test('upgrade: vendor lines stored before they had a company stay the main company\'s; lines saved shared reach every company', () => {
  let { db, lamp } = setup();
  const beta = createCompany(db, { name: 'Beta Co' });
  db = beta.db;
  const betaVendor = create(db, 'res.partner', { name: 'Beta-only vendor', company_id: beta.id });
  db = betaVendor.db;
  // Lines saved before product.supplierinfo had a company field: no company_id key at all.
  const legacy = stored(db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 17, min_qty: 1, sequence: 10, delay: 0 });
  const legacyBeta = stored(legacy.db, 'product.supplierinfo', { partner_id: betaVendor.id, product_id: lamp, price: 11, min_qty: 1, sequence: 10, delay: 0 });
  db = migrateSupplierinfoCompany(legacyBeta.db);
  assert.deepEqual([legacy.id, legacyBeta.id].map((id) => read(db, 'product.supplierinfo', id).company_id), [1, 1], 'pre-feature lines are company 1\'s');
  assert.equal(migrateSupplierinfoCompany(db), db, 'nothing left to change on a second run');
  // A line saved shared after the upgrade keeps no company.
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: lamp, price: 25, min_qty: 1, company_id: null }).db;
  const branchDb = { ...db, records: restrictRecords(db, new Set([beta.id])).records };
  assert.deepEqual(search(branchDb, 'product.supplierinfo').filter((s) => s.product_id === lamp).map((s) => s.price), [25], 'the branch snapshot holds only the shared line');
  assert.equal(vendorPrice(branchDb, lamp, { qty: 2, companyId: beta.id })?.price, 25);
  assert.equal(vendorPrice(db, lamp, { qty: 2, companyId: beta.id })?.price, 25, 'the legacy lines never price a branch quotation');
  assert.equal(vendorPrice(db, lamp, { qty: 2, companyId: 1 })?.price, 17, 'the main company keeps its legacy price');
});

test('a shared vendor line whose vendor no longer exists is not read as shared', () => {
  let { db, lamp } = setup();
  const gone = stored(db, 'product.supplierinfo', { partner_id: 9999, product_id: lamp, price: 1, min_qty: 1, company_id: null, sequence: 1, delay: 0 });
  db = create(gone.db, 'product.supplierinfo', { partner_id: 2, product_id: lamp, price: 30, min_qty: 1, company_id: null }).db;
  assert.equal(vendorPrice(db, lamp, { qty: 2, companyId: 1 })?.price, 30);
});

test('replenishment orders a vendor minimum only from the vendor it belongs to', () => {
  let db = seed();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  // The product's vendor (2) sells by the dozen; vendor 3 comes first and sells singles.
  const product = create(db, 'product', { name: 'Grommet', type: 'goods', cost: 2, uom_id: units.id, vendor_id: 2 });
  db = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 12, min_qty: 1, uom_id: dozen.id, sequence: 10 }).db;
  const singles = create(db, 'product.supplierinfo', { partner_id: 3, product_id: product.id, price: 1.5, min_qty: 1, uom_id: units.id, sequence: 1 });
  db = singles.db;
  const wh = search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const op = create(db, 'stock.warehouse.orderpoint', { product_id: product.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 1, route_id: companyRouteId(db, 'buy'), company_id: 1 });
  db = op.db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 1, 'the singles vendor already accepts one unit');
  const before = search(db, 'purchase.order').length;
  let [rfq] = search(orderOrderpoints(db, [op.id]), 'purchase.order').slice(before);
  assert.deepEqual([rfq?.partner_id, rfq?.order_line[0].qty, rfq?.order_line[0].price_unit], [3, 1, 1.5]);
  // Vendor 3 now needs five: A2 never raises 1 to 12; falls back to product vendor 2 at cost for 1 unit.
  db = write(db, 'product.supplierinfo', singles.id, { min_qty: 5 });
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', op.id)), 1);
  [rfq] = search(orderOrderpoints(db, [op.id]), 'purchase.order').slice(before);
  assert.deepEqual([rfq?.partner_id, rfq?.order_line[0].qty, rfq?.order_line[0].price_unit], [2, 1, 2], 'orders demand 1 from product vendor without raising');
});

test('a vendor tier is reached only by its own quantity, at any size and across units', () => {
  let db = seed();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const dozen = search(db, 'uom.uom').find((u) => u.name === 'Dozens');
  const product = create(db, 'product', { name: 'Pellet', type: 'goods', cost: 2, uom_id: units.id });
  db = create(product.db, 'product.supplierinfo', { partner_id: 2, product_id: product.id, price: 1, min_qty: 10000000000.07, uom_id: units.id }).db;
  assert.equal(vendorPrice(db, product.id, { qty: 10000000000.06, uomId: units.id }), null, 'one 0.01 step below the tier, same unit');
  assert.equal(vendorPrice(db, product.id, { qty: 10000000000.07, uomId: units.id })?.price, 1);
  // A tier in dozens: 833,333,333.34 dozen is 10,000,000,000.08 units.
  db = create(db, 'product.supplierinfo', { partner_id: 3, product_id: product.id, price: 6, min_qty: 833333333.34, uom_id: dozen.id }).db;
  assert.equal(vendorPrice(db, product.id, { partnerId: 3, qty: 10000000000.08, uomId: units.id })?.price, 0.5);
  assert.equal(vendorPrice(db, product.id, { partnerId: 3, qty: 10000000000.07, uomId: units.id }), null, 'one 0.01-unit step below the dozen tier');
});

test('a 10,000,000,000.01-unit blanket order keeps its last 0.01 and refuses a 0.01 overage', () => {
  let { db } = setup();
  const units = search(db, 'uom.uom').find((u) => u.name === 'Units');
  const made = create(db, 'product', { name: 'Bead', type: 'goods', purchase_method: 'receive', cost: 1, uom_id: units.id });
  const agreement = create(made.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: made.id, product_qty: 10000000000.01, uom_id: units.id, price_unit: 1 }] });
  db = confirmRequisition(agreement.db, agreement.id);
  const order = (qty) => {
    const quote = newQuotationFromRequisition(db, agreement.id);
    const [line] = read(quote.db, 'purchase.order', quote.id).order_line;
    return { db: write(quote.db, 'purchase.order', quote.id, { order_line: [{ ...line, qty }] }), id: quote.id };
  };
  const over = order(10000000000.02);
  assert.throws(() => run(over.db, 'purchase.order', over.id, 'Confirm Order'), /Quantity exceeds the blanket order remaining quantity/, 'a 0.01 overage at full size');
  const first = order(10000000000);
  db = run(first.db, 'purchase.order', first.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => l.remaining), [0.01], 'the last 0.01 is still left');
  const tooMany = order(0.02);
  assert.throws(() => run(tooMany.db, 'purchase.order', tooMany.id, 'Confirm Order'), /Quantity exceeds the blanket order remaining quantity/);
  const last = order(0.01);
  db = run(last.db, 'purchase.order', last.id, 'Confirm Order');
  assert.deepEqual(remainingQty(db, agreement.id).map((l) => l.remaining), [0]);
});

// Qodo round on PR #412: choosing a replenishment vendor converts no price, and only vendor lines in effect set a minimum.

/** A goods product in Units with a reordering rule on the main warehouse's stock (forecast 0, so 1 short). */
function ruleFor(db, product, rule = {}) {
  const made = create(db, 'product', { type: 'goods', cost: 7, uom_id: search(db, 'uom.uom').find((u) => u.name === 'Units').id, ...product });
  const wh = search(made.db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
  const op = create(made.db, 'stock.warehouse.orderpoint', { product_id: made.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 1, route_id: companyRouteId(made.db, 'buy'), company_id: 1, ...rule });
  return { db: op.db, product: made.id, op: op.id };
}

test('a vendor price without an exchange rate never stops reading reordering rules or the scheduled run', () => {
  let db = seed();
  const xts = create(db, 'res.currency', { name: 'XTS', symbol: 'X', rate_ids: [] });
  // A manual rule below its minimum whose only vendor line is priced in a currency without a rate.
  const manual = ruleFor(xts.db, { name: 'Imported valve', vendor_id: 2 }, { trigger: 'manual' });
  db = create(manual.db, 'product.supplierinfo', { partner_id: 2, product_id: manual.product, price: 9, min_qty: 4, currency_id: xts.id, delay: 6 }).db;
  // An automatic rule for another product, priced in the company currency.
  const auto = ruleFor(db, { name: 'Local gasket', vendor_id: 3 }, { trigger: 'auto' });
  db = create(auto.db, 'product.supplierinfo', { partner_id: 3, product_id: auto.product, price: 2.5, min_qty: 1 }).db;

  const rules = search(db, 'stock.warehouse.orderpoint');
  assert.deepEqual(rules.filter((r) => r.id === manual.op).map((r) => [r.qty_to_order_computed, r.qty_to_order]), [[1, 1]], 'reads without converting XTS price and without raising to min 4');
  assert.throws(() => vendorPrice(db, manual.product, { qty: 4, companyId: 1 }), /No XTS exchange rate is configured/, 'pricing still needs the rate');

  const before = search(db, 'purchase.order').length;
  const after = replenish(db);
  const made = search(after, 'purchase.order').slice(before);
  assert.deepEqual(made.map((po) => [po.partner_id, po.order_line.map((l) => [l.product_id, l.qty, l.price_unit])]), [[3, [[auto.product, 1, 2.5]]]], 'the automatic rule is ordered; the manual one waits');

  // A tender comparison needs only the vendor line's lead days, not its converted price.
  const tender = create(db, 'purchase.requisition', { type: 'tender', line_ids: [{ product_id: manual.product, product_qty: 4, price_unit: 0 }] });
  db = confirmRequisition(tender.db, tender.id);
  db = create(db, 'purchase.order', { partner_id: 2, requisition_id: tender.id, order_line: [{ product_id: manual.product, qty: 4, price_unit: 8, tax: 0 }] }).db;
  assert.deepEqual(compareAlternatives(db, tender.id)[0].alternatives.map((a) => [a.partner_id, a.delay]), [[2, 6]]);
});

test('replenishment raises the demand only to vendor tiers in effect, and orders that tier', () => {
  let db = seed();
  // The product's vendor: the regular ten-unit tier first, then a five-unit promotion that has ended and one not yet begun.
  const rule = ruleFor(db, { name: 'Hinge', vendor_id: 2 });
  db = create(rule.db, 'product.supplierinfo', { partner_id: 2, product_id: rule.product, price: 3, min_qty: 10 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: rule.product, price: 2, min_qty: 5, date_start: '2020-01-01', date_end: '2020-01-31' }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: rule.product, price: 1, min_qty: 2, date_start: '2099-01-01' }).db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', rule.op)), 1, 'A2: never raises demand 1 to tier 10');
  const before = search(db, 'purchase.order').length;
  let [rfq] = search(orderOrderpoints(db, [rule.op]), 'purchase.order').slice(before);
  assert.deepEqual([rfq?.partner_id, rfq?.order_line[0].qty, rfq?.order_line[0].price_unit], [2, 1, 7], 'orders 1 unit at product cost when no in-effect tier is met');

  // Without a product vendor, a typed quantity below every tier still picks the vendor of a tier in effect.
  const loose = ruleFor(db, { name: 'Latch' });
  db = create(loose.db, 'product.supplierinfo', { partner_id: 3, product_id: loose.product, price: 3, min_qty: 10 }).db;
  db = create(db, 'product.supplierinfo', { partner_id: 2, product_id: loose.product, price: 2, min_qty: 5, date_end: '2020-01-31' }).db;
  assert.equal(computeQtyToOrder(db, read(db, 'stock.warehouse.orderpoint', loose.op)), 1);
  db = write(db, 'stock.warehouse.orderpoint', loose.op, { qty_to_order_manual: 1 });
  const count = search(db, 'purchase.order').length;
  [rfq] = search(orderOrderpoints(db, [loose.op]), 'purchase.order').slice(count);
  assert.deepEqual([rfq?.partner_id, rfq?.order_line[0].qty, rfq?.order_line[0].price_unit], [3, 1, 0], 'the in-effect vendor; below its tier the line is priced 0, as Odoo');
});
