import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, withPropertyCompany, write } from './orm.js';
import { visibleTo } from './company-visibility.js';
import { MIGRATIONS } from './migrations.js';
import { models } from './models/index.js';
import { orderCarrier, orderWeight, shippingPrice } from './models/logistics.js';
import { applyDiff, diffDb } from './sync.js';
import { cartTotals, websiteCarriers } from './models/shop.js';
import { seed } from './seed.js';
import { quoteShipping } from '../server/integrations.js';

const clerk = { isAdmin: false, author: 'Clerk' };
const boss = { isAdmin: true, author: 'Admin' };
// What a modified client sends: the write made without any guard, replayed by the server.
const forge = (db, model, id, vals) => diffDb(db, { ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...vals } : r)) } });
const carrier = (db, name) => search(db, 'delivery.carrier').find((c) => c.name === name);

test('only administrators point the carrier rate API', () => {
  const db = seed();
  const api = carrier(db, 'Aramex Express').id;
  const fixed = carrier(db, 'Standard Delivery').id;
  for (const [id, vals] of [[api, { api_url: 'https://attacker.example' }], [fixed, { delivery_type: 'api' }], [fixed, { api_url: 'https://attacker.example' }]]) {
    assert.throws(() => applyDiff(db, forge(db, 'delivery.carrier', id, vals), clerk), /Only administrators can set up a carrier API/);
    assert.ok(applyDiff(db, forge(db, 'delivery.carrier', id, vals), boss));
  }
  const added = create(db, 'delivery.carrier', { name: 'Mine', delivery_type: 'api', api_url: 'https://attacker.example' }).db;
  assert.throws(() => applyDiff(db, diffDb(db, added), clerk), /Only administrators can set up a carrier API/);
  // Other fields stay editable.
  assert.ok(applyDiff(db, forge(db, 'delivery.carrier', fixed, { fixed_price: 30 }), clerk));
});

test('only administrators set the marketplace feed URL', () => {
  const made = create(seed(), 'marketplace.connector', { name: 'Feed', feed_url: 'https://feed.example' });
  const { db, id } = made;
  assert.throws(() => applyDiff(db, forge(db, 'marketplace.connector', id, { feed_url: 'https://attacker.example' }), clerk), /Only administrators can set the orders feed URL/);
  assert.ok(applyDiff(db, forge(db, 'marketplace.connector', id, { feed_url: 'https://other.example' }), boss));
  const added = create(db, 'marketplace.connector', { name: 'Mine', feed_url: 'https://attacker.example' }).db;
  assert.throws(() => applyDiff(db, diffDb(db, added), clerk), /Only administrators can set the orders feed URL/);
  assert.ok(applyDiff(db, forge(db, 'marketplace.connector', id, { name: 'Renamed' }), clerk));
});

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, values) => button(model, label).run(db, read(db, model, id), values).db;
const product = (db, code) => search(db, 'product').find((p) => p.default_code === code);
const goods = (db, vals) => create(db, 'product', { name: 'Box', type: 'goods', weight: 1, qty_available: 100, ...vals });
const quote = (db, vals = {}) => create(db, 'sale.order', { partner_id: 1, carrier_id: carrier(db, 'Standard Delivery').id, order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 14 }], ...vals });
const shipping = (db, id) => read(db, 'sale.order', id).order_line.filter((l) => l.is_delivery);

test('W1: the shipping line takes the delivery product taxes through the order fiscal position', () => {
  let db = seed();
  const five = create(db, 'account.tax', { name: 'VAT 5%', amount: 5, type_tax_use: 'sale' });
  db = write(five.db, 'product', product(db, 'SHIP').id, { taxes_id: [five.id], tax_id: five.id });
  const local = quote(db);
  assert.equal(shipping(run(local.db, 'sale.order', local.id, 'Add Shipping'), local.id)[0].tax, 5);

  db = seed();
  const exportFp = search(db, 'account.fiscal.position').find((f) => f.name === 'Export');
  const abroad = quote(db, { fiscal_position_id: exportFp.id });
  const [line] = shipping(run(abroad.db, 'sale.order', abroad.id, 'Add Shipping'), abroad.id);
  assert.equal(line.tax, 0);
  assert.equal(line.price_unit, 25);
});

test('W3: free above compares the tax-included total without shipping, in company currency', () => {
  const db = seed();
  const standard = carrier(db, 'Standard Delivery'); // free above 2000
  const lines = (price_unit) => [{ product_id: 1, qty: 1, price_unit, tax: 14 }];
  assert.equal(shippingPrice(db, standard, { order_line: lines(1800) }), 0); // 2052 with tax
  assert.equal(shippingPrice(db, standard, { order_line: lines(1750) }), 25); // 1995
  // Its own fee does not make it free.
  assert.equal(shippingPrice(db, standard, { order_line: [...lines(1750), { product_id: product(db, 'SHIP').id, qty: 1, price_unit: 25, tax: 0, is_delivery: true }] }), 25);
  // Rule-based carriers have no free amount (Odoo 20).
  assert.equal(shippingPrice(db, { ...carrier(db, 'Freight by weight'), free_over: 10 }, { order_line: lines(1800) }), 40);

  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const rated = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2020-01-01', rate: 0.02 }] });
  const foreign = (price_unit) => ({ currency_id: eur.id, date_order: '2026-01-05', order_line: lines(price_unit) });
  assert.equal(shippingPrice(rated, standard, foreign(40)), 0); // 45.60 EUR = 2280 USD
  assert.equal(shippingPrice(rated, standard, foreign(30)), 0.5); // 1710 USD; the fee itself in EUR
});

test('W9: shipping weight counts the line unit', () => {
  const { db, id } = goods(seed(), {});
  const dozens = search(db, 'uom.uom').find((u) => u.name === 'Dozens').id;
  assert.equal(orderWeight(db, [{ product_id: id, qty: 2, uom_id: dozens }]), 24);
  assert.equal(orderWeight(db, [{ product_id: id, qty: 2, uom_id: dozens, is_delivery: true }, { product_id: id, qty: -3 }]), 0);
});

test('M4: each carrier ships with its own product; one without keeps SHIP', () => {
  let db = seed();
  const own = create(db, 'product', { name: 'Courier fee', type: 'service', tax_id: null, sale_tax: 10 });
  const standard = carrier(db, 'Standard Delivery');
  const linked = write(own.db, 'delivery.carrier', standard.id, { product_id: own.id });
  const a = quote(linked);
  const [line] = shipping(run(a.db, 'sale.order', a.id, 'Add Shipping'), a.id);
  assert.equal(line.product_id, own.id);
  assert.equal(line.tax, 10);
  const b = quote(db);
  assert.equal(shipping(run(b.db, 'sale.order', b.id, 'Add Shipping'), b.id)[0].product_id, product(db, 'SHIP').id);

  const other = create(db, 'res.company', { name: 'Other' });
  const foreign = quote(write(other.db, 'delivery.carrier', standard.id, { company_id: other.id }));
  assert.throws(() => run(foreign.db, 'sale.order', foreign.id, 'Add Shipping'), /belongs to another company/);
});

test('M11: Add Shipping replaces the shipping line, older ones included, but never an invoiced one', () => {
  const seeded = seed();
  const ship = product(seeded, 'SHIP').id;
  const own = create(seeded, 'product', { name: 'Courier fee', type: 'service' });
  const db = write(own.db, 'delivery.carrier', carrier(seeded, 'Standard Delivery').id, { product_id: own.id });
  // An older order: the SHIP line carries no marker.
  const legacy = quote(db, { order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 14 }, { product_id: ship, qty: 1, price_unit: 9, tax: 14 }] });
  const once = run(legacy.db, 'sale.order', legacy.id, 'Add Shipping');
  const twice = run(once, 'sale.order', legacy.id, 'Add Shipping');
  assert.deepEqual(read(twice, 'sale.order', legacy.id).order_line.map((l) => [l.product_id, l.price_unit]), [[1, 100], [own.id, 25]]);

  const [line] = shipping(twice, legacy.id);
  const invoiced = write(twice, 'sale.order', legacy.id, { order_line: [{ ...line, qty_invoiced: 1 }] });
  assert.throws(() => run(invoiced, 'sale.order', legacy.id, 'Add Shipping'), /already invoiced/);
});

test('M11: the delivery address or its company gives the default delivery method', () => {
  const seeded = seed();
  const standard = carrier(seeded, 'Standard Delivery').id;
  const parent = write(seeded, 'res.partner', 1, { property_delivery_carrier_id: standard });
  const child = create(parent, 'res.partner', { name: 'Warehouse gate', parent_id: 1 });
  const made = quote(child.db, { carrier_id: null, partner_shipping_id: child.id });
  const add = button('sale.order', 'Add Shipping');
  assert.equal(add.when(read(made.db, 'sale.order', made.id), made.db), true);
  const db = run(made.db, 'sale.order', made.id, 'Add Shipping');
  assert.equal(read(db, 'sale.order', made.id).carrier_id, standard);
  assert.equal(shipping(db, made.id).length, 1);
  const none = quote(seeded, { carrier_id: null });
  assert.equal(add.when(read(none.db, 'sale.order', none.id), none.db), false);
});

test('lifecycle: a salesperson adds shipping, saves, confirms and invoices it', () => {
  const made = quote(seed());
  const added = run(made.db, 'sale.order', made.id, 'Add Shipping');
  const saved = applyDiff(made.db, diffDb(made.db, added), clerk);
  assert.equal(shipping(saved, made.id).length, 1, 'the marker survives the server');
  const confirmed = run(saved, 'sale.order', made.id, 'Confirm');
  assert.equal(button('sale.order', 'Add Shipping').when(read(confirmed, 'sale.order', made.id), confirmed), false);
  const picking = search(confirmed, 'stock.picking').find((p) => p.sale_id === made.id);
  assert.deepEqual(picking.move_ids.map((m) => m.product_id), [1], 'shipping is not delivered');
  const billed = run(confirmed, 'sale.order', made.id, 'Create Invoice', { method: 'regular' });
  const invoice = search(billed, 'account.move').find((m) => m.sale_id === made.id);
  assert.deepEqual(invoice.invoice_line_ids.filter((l) => l.is_delivery).map((l) => [l.price_unit, l.tax]), [[25, 14]]);
});

test('API carrier quote: free above applies, and only a quotation takes a shipping line', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"price":77.5}', { status: 200 });
  try {
    let db = seed();
    const api = carrier(db, 'Aramex Express').id;
    db = write(db, 'delivery.carrier', api, { api_url: 'https://1.1.1.1/rate', free_over: 100 });
    const made = quote(db, { carrier_id: api });
    const out = await quoteShipping({}, made.db, { id: made.id });
    assert.equal(shipping(out.db, made.id)[0].price_unit, 0);
    const confirmed = run(out.db, 'sale.order', made.id, 'Confirm');
    await assert.rejects(quoteShipping({}, confirmed, { id: made.id }), /only be added to a quotation/);
  } finally { globalThis.fetch = realFetch; }
});

const buyOnOrder = (db, vals = {}) => goods(db, { route: 'mto_buy', vendor_id: 2, cost: 100, qty_available: 0, tax_id: null, ...vals });
const sell = (db, productId, qty = 5) => create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: productId, qty, price_unit: 300, tax: 14 }] });
const confirm = (made) => run(made.db, 'sale.order', made.id, 'Confirm');
const rfqs = (db, saleId) => search(db, 'purchase.order').filter((p) => p.sale_id === saleId);
const pricelist = (db, productId, vals) => create(db, 'product.supplierinfo', { partner_id: 2, product_id: productId, price: 60, min_qty: 0, ...vals }).db;

test('W5: the RFQ a sale raises takes the vendor price, currency and purchase taxes', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR').id;
  const five = create(db, 'account.tax', { name: 'Input 5%', amount: 5, type_tax_use: 'purchase' });
  const item = buyOnOrder(five.db, { supplier_taxes_id: [five.id], supplier_tax_id: five.id });
  const made = sell(pricelist(item.db, item.id, { currency_id: eur, price: 60 }), item.id);
  const [rfq] = rfqs(confirm(made), made.id);
  assert.equal(rfq.currency_id, eur);
  assert.deepEqual(rfq.order_line.map((l) => [l.qty, l.price_unit, l.tax]), [[5, 60, 5]]);
});

test('W5: without a pricelist line the cost is used, never a fixed 14% tax', () => {
  const item = buyOnOrder(seed(), { route: 'dropship', supplier_taxes_id: [], supplier_tax_id: null });
  const made = sell(item.db, item.id);
  const [rfq] = rfqs(confirm(made), made.id);
  assert.deepEqual(rfq.order_line.map((l) => [l.price_unit, l.tax]), [[100, 0]]);
  assert.equal(rfq.dropship_partner_id, 1);
});

test('W5: two currencies of one vendor make two RFQs, and a missing rate never blocks the sale', () => {
  const base = seed();
  const eur = search(base, 'res.currency').find((c) => c.name === 'EUR').id;
  const a = buyOnOrder(base);
  const b = buyOnOrder(a.db);
  const made = create(pricelist(b.db, b.id, { currency_id: eur }), 'sale.order', { partner_id: 1, order_line: [a.id, b.id].map((product_id) => ({ product_id, qty: 1, price_unit: 300, tax: 14 })) });
  assert.deepEqual(rfqs(confirm(made), made.id).map((r) => [r.currency_id ?? null, r.order_line[0].price_unit]), [[null, 100], [eur, 60]]);

  const unrated = create(base, 'res.currency', { name: 'XTS', symbol: 'X' });
  const c = buyOnOrder(unrated.db);
  const order = sell(pricelist(c.db, c.id, { currency_id: unrated.id }), c.id);
  const [rfq] = rfqs(confirm(order), order.id);
  assert.equal(rfq.currency_id ?? null, null);
  assert.deepEqual([rfq.order_line[0].price_unit, rfq.order_line[0].price_pending], [100, true]);
});

test('W5: a blanket order price links the RFQ to the agreement', () => {
  const item = buyOnOrder(seed());
  const agreement = create(item.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: item.id, product_qty: 100, price_unit: 70 }] });
  // Confirming the blanket order publishes its vendor price.
  const made = sell(run(agreement.db, 'purchase.requisition', agreement.id, 'Confirm'), item.id);
  const after = confirm(made);
  const [rfq] = rfqs(after, made.id);
  assert.equal(rfq.requisition_id, agreement.id);
  assert.equal(rfq.order_line[0].price_unit, 70);
  assert.deepEqual(read(after, 'purchase.requisition', agreement.id).purchase_ids.map((p) => p.purchase_id), [rfq.id]);
});

test('the website ships with the carrier product and hides carriers of other companies', () => {
  const own = create(seed(), 'product', { name: 'Courier fee', type: 'service', tax_id: null, sale_tax: 10 });
  const standard = carrier(own.db, 'Standard Delivery');
  const db = write(own.db, 'delivery.carrier', standard.id, { product_id: own.id, is_published: true });
  const line = cartTotals(db, [{ product_id: 1, qty: 1 }], { carrierId: standard.id }).orderLines.at(-1);
  assert.deepEqual([line.product_id, line.is_delivery, line.tax], [own.id, true, 10]);
  assert.ok(websiteCarriers(db).some((c) => c.id === standard.id));
  const other = create(db, 'res.company', { name: 'Other' });
  const foreign = write(other.db, 'delivery.carrier', standard.id, { company_id: other.id });
  assert.ok(!websiteCarriers(foreign).some((c) => c.id === standard.id));
});

test('a delivery method is shared until it has a company; migration 120 clears the one old versions stamped', () => {
  const up = MIGRATIONS.find((m) => m.version === 120).up;
  const done = up({ records: { 'delivery.carrier': [{ id: 1, name: 'A', company_id: 1 }, { id: 2, name: 'B' }] } });
  assert.ok(done.records['delivery.carrier'].every((c) => !('company_id' in c)));
  assert.equal(up(done), done);

  const branch = create(seed(), 'res.company', { name: 'Branch' });
  const own = create(branch.db, 'delivery.carrier', { name: 'Branch Courier', delivery_type: 'fixed', fixed_price: 5, company_id: branch.id });
  assert.ok(visibleTo(new Set([1]), 'delivery.carrier', carrier(own.db, 'Standard Delivery')));
  assert.ok(!visibleTo(new Set([1]), 'delivery.carrier', carrier(own.db, 'Branch Courier')));
  try {
    setActiveCompany(1);
    assert.ok(carrier(own.db, 'Standard Delivery') && !carrier(own.db, 'Branch Courier'));
  } finally { setActiveCompany(null); }
});

test('the Delivery Methods form keeps every logistics group beside Published', () => {
  const fields = models['delivery.carrier'].form.groups.flat();
  for (const f of ['is_published', 'product_id', 'company_id', 'carrier_description']) assert.ok(fields.includes(f), f);
});

test('W5: a company-currency blanket order keeps its currency for a vendor who buys in another', () => {
  const base = seed();
  const eur = search(base, 'res.currency').find((c) => c.name === 'EUR').id;
  const item = buyOnOrder(write(base, 'res.partner', 2, { property_purchase_currency_id: eur }));
  const agreement = create(item.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: item.id, product_qty: 100, price_unit: 70 }] });
  const made = sell(run(agreement.db, 'purchase.requisition', agreement.id, 'Confirm'), item.id);
  const [rfq] = rfqs(confirm(made), made.id);
  assert.deepEqual([rfq.requisition_id, rfq.currency_id ?? null, rfq.order_line[0].price_unit], [agreement.id, null, 70]);
});

test('W5: a blanket order counts only the lines going to its own RFQ', () => {
  const item = buyOnOrder(seed(), { vendor_id: null });
  const agreement = create(item.db, 'purchase.requisition', { type: 'blanket', vendor_id: 2, line_ids: [{ product_id: item.id, product_qty: 100, price_unit: 70 }] });
  // 60 units go to another vendor's price; the 45 left fit the agreement's 100.
  const db = pricelist(run(agreement.db, 'purchase.requisition', agreement.id, 'Confirm'), item.id, { partner_id: 3, price: 50, min_qty: 50, sequence: 1 });
  const made = create(db, 'sale.order', { partner_id: 1, order_line: [60, 45].map((qty) => ({ product_id: item.id, qty, price_unit: 300, tax: 14 })) });
  assert.deepEqual(rfqs(confirm(made), made.id).map((r) => [r.partner_id, r.requisition_id ?? null, r.order_line[0].price_unit]),
    [[3, null, 50], [2, agreement.id, 70]]);
});

test('W9: shipping weight is not rounded up to the product unit step', () => {
  const base = seed();
  const unit = (name) => search(base, 'uom.uom').find((u) => u.name === name).id;
  const { db, id } = goods(base, { uom_id: unit('kg') });
  assert.equal(orderWeight(db, [{ product_id: id, qty: 1004, uom_id: unit('g') }]), 1);
});

test('M11: each company keeps its own delivery method on a shared contact', () => {
  const branch = create(seed(), 'res.company', { name: 'Branch' });
  const own = create(branch.db, 'delivery.carrier', { name: 'Branch Courier', delivery_type: 'fixed', fixed_price: 5, company_id: branch.id });
  const standard = carrier(own.db, 'Standard Delivery').id;
  const main = write(own.db, 'res.partner', 1, { property_delivery_carrier_id: standard });
  const both = withPropertyCompany(branch.id, () => write(main, 'res.partner', 1, { property_delivery_carrier_id: own.id }));
  const defaultFor = (db, company_id) => orderCarrier(db, { partner_id: 1, company_id })?.id ?? null;
  assert.deepEqual([defaultFor(both, 1), defaultFor(both, branch.id)], [standard, own.id]);
  assert.equal(read(both, 'res.partner', 1).property_delivery_carrier_id, standard);
  assert.equal(withPropertyCompany(branch.id, () => read(both, 'res.partner', 1).property_delivery_carrier_id), own.id);
  // The rows reach the server, and clearing one company's leaves the other's.
  const synced = applyDiff(main, diffDb(main, both), boss);
  assert.equal(defaultFor(synced, branch.id), own.id);
  const cleared = write(both, 'res.partner', 1, { property_delivery_carrier_id: null });
  assert.deepEqual([defaultFor(cleared, 1), defaultFor(cleared, branch.id)], [null, own.id]);

  const { domain } = models['res.partner'].fields.property_delivery_carrier_id;
  const offered = () => search(both, 'delivery.carrier').filter((c) => domain(c, {}, both)).map((c) => c.id);
  assert.ok(offered().includes(standard) && !offered().includes(own.id));
  assert.ok(withPropertyCompany(branch.id, offered).includes(own.id));
});
