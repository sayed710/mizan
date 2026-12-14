import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, applyFilters, create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { apps, findLeaf, models } from './models/index.js';
import { postMove } from './models/accounting.js';
import { daysBetween, purchaseReportLines } from './models/purchaseReport.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, values) => {
  const out = button(model, label).run(db, read(db, model, id), values);
  return out?.db ?? out;
};
const rows = (db, orderId) => purchaseReportLines(db).filter((r) => r.order_id === orderId);
const product = (db, vals = {}) => create(db, 'product', { name: 'Analysis widget', type: 'goods', purchase_method: 'receive', cost: 10, uom_id: 1, categ_id: 1, weight: 2, ...vals });
const receipt = (db, poId) => search(db, 'stock.picking').find((p) => p.purchase_id === poId && p.state !== 'done' && !p.return_of);
const receive = (db, poId, qty) => {
  const pick = receipt(db, poId);
  const next = qty == null ? db : write(db, 'stock.picking', pick.id, { move_ids: pick.move_ids.map((m) => ({ ...m, quantity: qty })) });
  return { db: run(next, 'stock.picking', pick.id, 'Validate'), pick };
};
const bills = (db, poId) => search(db, 'account.move').filter((m) => m.purchase_id === poId);

test('purchase analysis follows an order from RFQ through partial and full receipt, bills and a refund', () => {
  const p = product(seed());
  const service = create(p.db, 'product', { name: 'Analysis setup', type: 'service', categ_id: 3 });
  const po = create(service.db, 'purchase.order', { partner_id: 7, date_order: '2026-12-01', date_planned: '2026-12-08', order_line: [
    { product_id: p.id, qty: 10, price_unit: 20, tax: 0 },
    { product_id: service.id, qty: 2, price_unit: 50, tax: 0 },
  ] });
  let db = po.db;

  // RFQ: listed, but outside the default "Purchase Orders" filter.
  let [goods, setup] = rows(db, po.id);
  assert.equal(goods.state, 'draft');
  assert.deepEqual([goods.qty_ordered, goods.qty_received, goods.qty_billed, goods.qty_to_be_billed], [10, 0, 0, 0]);
  assert.equal(setup.qty_to_be_billed, 2, 'services are billed on ordered quantities');
  assert.equal(goods.untaxed_total, 200);
  assert.equal(goods.price_average, 20);
  assert.equal(goods.category_id, 1);
  assert.equal(goods.country_id, read(db, 'res.partner', 7).country_id);
  assert.equal(goods.weight, 20);
  assert.equal(goods.delay_pass, 7, 'days to receive: planned arrival minus order deadline');
  assert.equal(goods.delay, null, 'days to confirm stay empty until a confirmation date is stored');
  const report = models['purchase.report'];
  const filtered = (ids) => applyFilters('purchase.report', rows(db, po.id), ids, db).length;
  assert.equal(filtered(['quotes']), 2);
  assert.equal(filtered(['orders']), 0);

  // Confirm, then receive 4 of 10 (a backorder keeps the rest).
  db = run(db, 'purchase.order', po.id, 'Confirm Order');
  assert.equal(filtered(['orders']), 2);
  const first = receive(db, po.id, 4);
  db = first.db;
  [goods] = rows(db, po.id);
  assert.deepEqual([goods.state, goods.qty_received, goods.qty_billed, goods.qty_to_be_billed], ['purchase', 4, 0, 4]);
  const done = read(db, 'stock.picking', first.pick.id);
  // Sync replay: a peer applying the confirmation and partial receipt sees the same analysis. (Replaying the
  // later "Create Bill" is refused on main today for an unrelated reason: its bill line links to a purchase
  // order line that sync's relation check does not find.)
  const replayed = applyDiff(po.db, diffDb(po.db, db));
  assert.deepEqual(rows(replayed, po.id), rows(db, po.id));
  assert.equal(goods.effective_date, done.date_done, 'effective date is the first done receipt');
  assert.equal(goods.days_to_arrival, daysBetween(done.date_done, '2026-12-01'));

  // Bill what was received, then receive the rest.
  db = run(db, 'purchase.order', po.id, 'Create Bill');
  db = postMove(db, bills(db, po.id)[0].id);
  [goods, setup] = rows(db, po.id);
  assert.deepEqual([goods.qty_billed, goods.qty_to_be_billed, setup.qty_billed, setup.qty_to_be_billed], [4, 0, 2, 0]);
  db = receive(db, po.id).db;
  [goods] = rows(db, po.id);
  assert.deepEqual([goods.qty_received, goods.qty_to_be_billed], [10, 6]);
  assert.equal(goods.effective_date, done.date_done, 'a later receipt does not move the effective date');
  db = run(db, 'purchase.order', po.id, 'Create Bill');
  const second = bills(db, po.id).find((m) => m.state === 'draft');
  db = postMove(db, second.id);
  [goods] = rows(db, po.id);
  assert.deepEqual([goods.qty_billed, goods.qty_to_be_billed], [10, 0]);

  // A vendor refund of the second bill takes its quantity off the billed quantity, as Odoo's qty_invoiced does.
  db = run(db, 'account.move', second.id, 'Refund', { refund_method: 'refund', reason: 'Damaged', date: '2026-12-14', journal_id: second.journal_id });
  const refund = search(db, 'account.move').find((m) => m.move_type === 'in_refund' && m.reversed_entry_id === second.id);
  assert.ok(refund, 'the refund is created');
  [goods] = rows(db, po.id);
  assert.deepEqual([goods.qty_billed, goods.qty_to_be_billed], [4, 6]);

  // Aggregates over the report: lines, quantities and the quantity-weighted average cost.
  const all = rows(db, po.id);
  assert.equal(aggregate(all, 'nbr_lines', 'purchase.report'), 2);
  assert.equal(aggregate(all, 'untaxed_total', 'purchase.report'), 300);
  assert.equal(aggregate(all, 'price_average', 'purchase.report'), (10 * 20 + 2 * 50) / 12, 'weighted by ordered quantity');
  assert.ok(report.groupBys.includes('category_id') && report.groupBys.includes('country_id') && report.groupBys.includes('user_id'));

});

test('purchase analysis converts foreign-currency orders and order units to company currency and reference units', () => {
  const p = product(seed());
  const eur = search(p.db, 'res.currency').find((c) => c.name === 'EUR');
  const po = create(p.db, 'purchase.order', { partner_id: 7, date_order: '2026-12-13', order_line: [{ product_id: p.id, uom_id: 2, qty: 2, price_unit: 90, tax: 0 }] });
  // The order currency field comes from another module; store it the way that module will.
  const db = { ...po.db, records: { ...po.db.records, 'purchase.order': po.db.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, currency_id: eur.id } : o)) } };
  const [row] = rows(db, po.id);
  assert.equal(row.qty_ordered, 24, '2 dozens are 24 units');
  assert.equal(row.untaxed_total, 200, '180 EUR at 0.9 per USD');
  assert.equal(row.price_average, 8.33, 'average cost per reference unit in company currency, two decimals as in Odoo');
  assert.equal(row.currency_id, read(db, 'res.company', 1).currency_id);
  // Without a rate the amounts are unknown rather than wrong.
  const noRate = { ...db, records: { ...db.records, 'res.currency': db.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: [] } : c)) } };
  const [unknown] = rows(noRate, po.id);
  assert.deepEqual([unknown.untaxed_total, unknown.price_total, unknown.price_average, unknown.qty_ordered], [null, null, null, 24]);
});

test('purchase analysis reads buyer and confirmation date when the order stores them, and filters by order deadline', () => {
  const p = product(seed());
  const po = create(p.db, 'purchase.order', { partner_id: 7, date_order: '2026-12-01', order_line: [{ product_id: p.id, qty: 1, price_unit: 5, tax: 0 }] });
  const db = { ...po.db, records: { ...po.db.records, 'purchase.order': po.db.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, user_id: 2, date_approve: '2026-12-03 12:00:00' } : o)) } };
  const [row] = rows(db, po.id);
  assert.equal(row.user_id, 2);
  assert.equal(row.delay, 2.5);
  const old = { ...db, records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, date_order: '2020-01-01' } : o)) } };
  assert.equal(applyFilters('purchase.report', rows(old, po.id), ['order_date_last_year'], old).length, 0);
  assert.equal(applyFilters('purchase.report', rows(db, po.id), ['order_date_last_year'], db).length, 1);
  assert.equal(daysBetween(null, '2026-12-01'), null);
});

test('Purchase menus: Reporting opens the analysis and Configuration lists settings and product setup', () => {
  const purchase = apps.find((a) => a.id === 'purchase');
  assert.equal(findLeaf(purchase, 'report').model, 'purchase.report');
  assert.equal(findLeaf(purchase, 'settings').type, 'settings');
  const config = purchase.menus.find((m) => m.label === 'Configuration');
  const leaves = (items) => items.flatMap((m) => (m.children ? leaves(m.children) : [m]));
  assert.deepEqual(leaves(config.children).map((m) => m.model ?? m.type), ['settings', 'product.supplierinfo', 'product.attribute', 'product.category', 'uom.uom', 'product.packaging']);
  assert.deepEqual(models['purchase.report'].views, ['graph', 'pivot', 'list']);
});

test('vendor purchase defaults: currency, buyer, incoterm and location follow the vendor on the order', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = write(db, 'res.partner', 7, { property_purchase_currency_id: eur.id, buyer_id: 2, purchase_incoterm_id: 1, purchase_incoterm_location: 'Alexandria' });
  const onchange = (r) => models['purchase.order'].onchange(r, 'partner_id', db);
  const changed = onchange({ partner_id: 7, incoterm_id: 3, order_line: [] });
  assert.equal(changed.currency_id, eur.id);
  assert.equal(changed.user_id, 2);
  assert.equal(changed.incoterm_id, 1);
  assert.equal(changed.incoterm_location, 'Alexandria');
  // A vendor without a purchase currency puts the order back on the company currency (empty) and keeps the rest.
  const plain = onchange({ partner_id: 2, incoterm_id: 3, incoterm_location: 'Port', user_id: 1, currency_id: eur.id, order_line: [] });
  assert.equal(plain.currency_id, null);
  assert.equal('incoterm_id' in plain || 'incoterm_location' in plain || 'user_id' in plain, false);

  // Orders created without the form take the vendor's incoterm too; explicit values win.
  const po = create(db, 'purchase.order', { partner_id: 7, order_line: [] });
  assert.equal(read(po.db, 'purchase.order', po.id).incoterm_id, 1);
  assert.equal(read(po.db, 'purchase.order', po.id).incoterm_location, 'Alexandria');
  const explicit = create(po.db, 'purchase.order', { partner_id: 7, incoterm_id: 2, order_line: [] });
  assert.equal(read(explicit.db, 'purchase.order', explicit.id).incoterm_id, 2);
});

test('vendor purchase currency moves the vendor pricelist rows, and the partner counts its purchase orders', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const info = create(db, 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 10 });
  const other = create(info.db, 'product.supplierinfo', { partner_id: 2, product_id: 1, price: 11 });
  const base = other.db;
  db = write(other.db, 'res.partner', 7, { property_purchase_currency_id: eur.id });
  assert.equal(read(db, 'product.supplierinfo', info.id).currency_id, eur.id);
  assert.equal(read(db, 'product.supplierinfo', other.id).currency_id ?? null, null);

  const contact = create(db, 'res.partner', { name: 'Pharos buyer desk', parent_id: 7, type: 'contact' });
  const before = read(contact.db, 'res.partner', 7).purchase_order_count;
  const po = create(contact.db, 'purchase.order', { partner_id: contact.id, order_line: [] });
  assert.equal(read(po.db, 'res.partner', 7).purchase_order_count, before + 1, "a contact's orders count for its company");
  assert.equal(read(po.db, 'res.partner', contact.id).purchase_order_count, 1);
  const smart = models['res.partner'].form.smart.find((s) => s.label === 'Purchases');
  assert.deepEqual(smart.ids(po.db, read(po.db, 'res.partner', 7)).sort((a, b) => a - b), [7, contact.id]);
  const purchaseTab = models['res.partner'].form.tabs.find((t) => t.label === 'Sales & Purchase').groups.find((g) => g.title === 'Purchase');
  assert.deepEqual(purchaseTab.fields.map((f) => f.field ?? f), ['buyer_id', 'property_supplier_payment_term_id', 'property_purchase_currency_id', 'purchase_incoterm_id', 'purchase_incoterm_location', 'purchase_warn_msg']);

  // Sync replay of the vendor change and its pricelist update.
  const replayed = applyDiff(base, diffDb(base, db));
  assert.equal(read(replayed, 'product.supplierinfo', info.id).currency_id, eur.id);
  assert.equal(read(replayed, 'res.partner', 7).property_purchase_currency_id, eur.id);
});
