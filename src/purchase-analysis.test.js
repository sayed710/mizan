import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, applyFilters, create, read, search, withPropertyCompany, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { apps, findLeaf, models } from './models/index.js';
import { postMove } from './models/accounting.js';
import { addDays, today } from './models/common.js';
import { setCompanies } from './models/company.js';
import { rateAt } from './models/currency.js';
import { daysBetween, purchaseReportLines } from './models/purchaseReport.js';
import { createCompanyWithDefaultInvoiceJournals } from './test-support/accounting-company.js';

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
  assert.equal(goods.delay, null, 'days to confirm stay empty until the order is confirmed');
  const report = models['purchase.report'];
  const filtered = (ids) => applyFilters('purchase.report', rows(db, po.id), ids, db).length;
  assert.equal(filtered(['quotes']), 2);
  assert.equal(filtered(['orders']), 0);

  // Confirm, then receive 4 of 10 (a backorder keeps the rest).
  db = run(db, 'purchase.order', po.id, 'Confirm Order');
  assert.equal(filtered(['orders']), 2);
  // Confirming stamps the confirmation date (Odoo's button_approve), so Days to Confirm is measured.
  const approved = read(db, 'purchase.order', po.id).date_approve;
  assert.ok(approved, 'Confirm Order stores date_approve');
  assert.equal(rows(db, po.id)[0].delay, daysBetween(approved, '2026-12-01'));
  const first = receive(db, po.id, 4);
  db = first.db;
  [goods] = rows(db, po.id);
  assert.deepEqual([goods.state, goods.qty_received, goods.qty_billed, goods.qty_to_be_billed], ['purchase', 4, 0, 4]);
  const done = read(db, 'stock.picking', first.pick.id);
  // Sync replay: a peer applying the confirmation and partial receipt sees the same analysis. (Replaying the
  // later "Create Bill" is refused on main today for an unrelated reason: its bill line links to a purchase
  // order line that sync's relation check does not find.)
  const replayed = applyDiff(po.db, diffDb(po.db, db));
  const timeless = (list) => list.map(({ date_approve: _d, delay: _delay, ...rest }) => rest);
  assert.deepEqual(timeless(rows(replayed, po.id)), timeless(rows(db, po.id)));
  // The peer stamps the confirmation with its own clock; the submitted time is not taken as is.
  const peerApproved = read(replayed, 'purchase.order', po.id).date_approve;
  assert.ok(peerApproved && peerApproved >= approved, 'the confirmation date is stamped where the confirmation is applied');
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
  db = run(db, 'account.move', second.id, 'Refund', { refund_method: 'refund', reason: 'Damaged', date: today(), journal_id: second.journal_id });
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
  // Dated today so the seed's latest EUR rate (0.9, from yesterday) applies whatever day the suite runs.
  const po = create(p.db, 'purchase.order', { partner_id: 7, date_order: today(), order_line: [{ product_id: p.id, uom_id: 2, qty: 2, price_unit: 90, tax: 0 }] });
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

test('purchase analysis: Last 365 Days is a lower bound on the order deadline, relative to today as in Odoo', () => {
  const p = product(seed());
  const po = create(p.db, 'purchase.order', { partner_id: 7, date_order: addDays(today(), -10), order_line: [{ product_id: p.id, qty: 1, price_unit: 5, tax: 0 }] });
  // The buyer field belongs to another purchase module; store it the way that module will.
  const db = { ...po.db, records: { ...po.db.records, 'purchase.order': po.db.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, user_id: 2 } : o)) } };
  assert.equal(rows(db, po.id)[0].user_id, 2);
  const at = (date) => {
    const moved = { ...db, records: { ...db.records, 'purchase.order': db.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, date_order: date } : o)) } };
    return applyFilters('purchase.report', rows(moved, po.id), ['order_date_last_year'], moved).length;
  };
  assert.equal(at(addDays(today(), -10)), 1);
  assert.equal(at(addDays(today(), -365)), 1, 'the first day of the window is in');
  assert.equal(at(addDays(today(), -366)), 0, 'the day before it is out');
  assert.equal(at(addDays(today(), 400)), 1, "Odoo's domain has no upper bound: a future deadline stays in");
  assert.equal(at(null), 0);
  assert.equal(daysBetween(null, '2026-12-01'), null);
});

test('purchase analysis bills by the product current policy, like billing, even after the order was saved', () => {
  const p = product(seed());
  const po = create(p.db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: p.id, qty: 5, price_unit: 10, tax: 0 }] });
  let db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  assert.equal(rows(db, po.id)[0].qty_to_be_billed, 0, 'on received quantities: nothing received yet');
  db = write(db, 'product', p.id, { purchase_method: 'purchase' });
  assert.equal(read(db, 'purchase.order', po.id).order_line[0].purchase_method, 'receive', 'the stored line keeps its old policy');
  assert.equal(rows(db, po.id)[0].qty_to_be_billed, 5, 'the report follows the product, as Create Bill does');
});

test('purchase analysis: unconvertible amounts make their group unavailable instead of a partial total', () => {
  const p = product(seed());
  const eur = search(p.db, 'res.currency').find((c) => c.name === 'EUR');
  const a = create(p.db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: p.id, qty: 1, price_unit: 100, tax: 0 }] });
  const b = create(a.db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: p.id, qty: 1, price_unit: 90, tax: 0 }] });
  const zero = create(b.db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: p.id, qty: 1, price_unit: 0, tax: 0 }] });
  const withEur = { ...zero.db, records: { ...zero.db.records, 'purchase.order': zero.db.records['purchase.order'].map((o) => (o.id === b.id ? { ...o, currency_id: eur.id } : o)) } };
  const db = { ...withEur, records: { ...withEur.records, 'res.currency': withEur.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: [] } : c)) } };
  const measure = (list, m) => aggregate(list, m, 'purchase.report');
  const [ok] = rows(db, a.id), [noRate] = rows(db, b.id), [free] = rows(db, zero.id);
  assert.deepEqual([noRate.untaxed_total, noRate.qty_ordered], [null, 1]);
  assert.equal(measure([ok, noRate], 'untaxed_total'), null, 'a mixed group shows no total');
  assert.equal(measure([ok, noRate], 'price_total'), null);
  assert.equal(measure([ok, noRate], 'price_average'), null);
  assert.equal(measure([noRate], 'untaxed_total'), null, 'a group with no convertible row shows no total, not zero');
  assert.equal(measure([ok, noRate], 'qty_ordered'), 2, 'quantities are still added');
  assert.equal(measure([ok, free], 'untaxed_total'), 100, 'a genuine zero is a zero');
  assert.equal(measure([free], 'untaxed_total'), 0);
  // A company whose currency is not configured: the amounts cannot be expressed in it, so they are unavailable.
  const unset = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((c) => (c.id === 1 ? { ...c, currency_id: null } : c)) } };
  const [bare] = rows(unset, a.id);
  assert.deepEqual([bare.untaxed_total, bare.price_total, bare.price_average, bare.currency_id, bare.qty_ordered], [null, null, null, null, 1]);
});

test('purchase analysis consolidates companies with different currencies into the current company currency', () => {
  const p = product(seed());
  const eur = search(p.db, 'res.currency').find((c) => c.name === 'EUR');
  const usd = read(p.db, 'res.company', 1).currency_id;
  const co = createCompanyWithDefaultInvoiceJournals(p.db, { name: 'EUR Purchases Co', currency_id: eur.id });
  const home = create(co.db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: p.id, qty: 1, price_unit: 100, tax: 0 }] });
  const away = create(home.db, 'purchase.order', { partner_id: 7, company_id: co.id, order_line: [{ product_id: p.id, qty: 2, price_unit: 45, tax: 0 }] });
  const both = setCompanies(away.db, { current: 1, allowed: [1, co.id] });
  const [h] = rows(both, home.id), [w] = rows(both, away.id);
  assert.equal(w.untaxed_total, 100, '90 EUR at 0.9 EUR per USD today');
  assert.equal(w.price_average, 50);
  assert.deepEqual([h.currency_id, w.currency_id], [usd, usd]);
  assert.equal(aggregate([h, w], 'untaxed_total', 'purchase.report'), 200, 'one currency in the grand total');
  // Seen from the EUR company the same orders total in EUR.
  const fromEur = setCompanies(away.db, { current: co.id, allowed: [1, co.id] });
  assert.deepEqual([rows(fromEur, home.id)[0].untaxed_total, rows(fromEur, away.id)[0].untaxed_total], [90, 90]);
  assert.equal(rows(fromEur, away.id)[0].currency_id, eur.id);
  // One company selected: its own currency, no conversion.
  const alone = setCompanies(away.db, { current: co.id, allowed: [co.id] });
  assert.deepEqual([rows(alone, away.id)[0].untaxed_total, rows(alone, away.id)[0].currency_id], [90, eur.id]);
  // Without a rate to consolidate, the other company's amounts are unavailable rather than mixed in.
  const noRate = { ...both, records: { ...both.records, 'res.currency': both.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: [] } : c)) } };
  assert.equal(rows(noRate, away.id)[0].untaxed_total, null);
  assert.equal(aggregate([...rows(noRate, home.id), ...rows(noRate, away.id)], 'untaxed_total', 'purchase.report'), null);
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

// The order currency and buyer fields come from other purchase modules; compose them in for a test.
function withOrderFields(fn) {
  const def = models['purchase.order'];
  models['purchase.order'] = { ...def, fields: { ...def.fields, currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' }, user_id: { type: 'many2one', relation: 'hr.employee', label: 'Buyer' } } };
  try { return fn(); } finally { models['purchase.order'] = def; }
}

test('vendor purchase defaults: currency, buyer, incoterm and location follow the vendor on the order', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = write(db, 'res.partner', 7, { property_purchase_currency_id: eur.id, buyer_id: 2, purchase_incoterm_id: 1, purchase_incoterm_location: 'Alexandria' });
  const onchange = (r) => models['purchase.order'].onchange(r, 'partner_id', db);

  // Only fields the order declares are proposed, so a form save never carries a value sync would drop.
  const own = onchange({ partner_id: 7, incoterm_id: 3, order_line: [] });
  assert.deepEqual([own.incoterm_id, own.incoterm_location], [1, 'Alexandria']);
  for (const key of Object.keys(own)) assert.ok(models['purchase.order'].fields[key], `${key} is declared on purchase.order`);
  const rfq = create(db, 'purchase.order', { partner_id: 2, order_line: [] });
  const saved = write(rfq.db, 'purchase.order', rfq.id, { partner_id: 7, ...onchange({ ...read(rfq.db, 'purchase.order', rfq.id), partner_id: 7 }) });
  const synced = applyDiff(rfq.db, diffDb(rfq.db, saved));
  assert.deepEqual([read(synced, 'purchase.order', rfq.id).incoterm_id, read(synced, 'purchase.order', rfq.id).incoterm_location], [1, 'Alexandria']);

  withOrderFields(() => {
    const changed = onchange({ partner_id: 7, incoterm_id: 3, order_line: [] });
    assert.deepEqual([changed.currency_id, changed.user_id, changed.incoterm_id, changed.incoterm_location], [eur.id, 2, 1, 'Alexandria']);
    // A vendor without a purchase currency puts the order back on the company currency (empty) and keeps the rest.
    const plain = onchange({ partner_id: 2, incoterm_id: 3, incoterm_location: 'Port', user_id: 1, currency_id: eur.id, order_line: [] });
    assert.equal(plain.currency_id, null);
    assert.equal('incoterm_id' in plain || 'incoterm_location' in plain || 'user_id' in plain, false);
    // Programmatic creates take the vendor currency (a stored compute in Odoo) but not its buyer (onchange only).
    const made = create(db, 'purchase.order', { partner_id: 7, order_line: [] });
    assert.equal(read(made.db, 'purchase.order', made.id).currency_id, eur.id);
    assert.equal(read(made.db, 'purchase.order', made.id).user_id ?? null, null);
    const usd = read(db, 'res.company', 1).currency_id;
    const chosen = create(db, 'purchase.order', { partner_id: 7, currency_id: usd, order_line: [] });
    assert.equal(read(chosen.db, 'purchase.order', chosen.id).currency_id, usd, 'an explicit currency wins');
  });

  // Orders created without the form take the vendor's incoterm too; explicit values win.
  const po = create(db, 'purchase.order', { partner_id: 7, order_line: [] });
  assert.equal(read(po.db, 'purchase.order', po.id).incoterm_id, 1);
  assert.equal(read(po.db, 'purchase.order', po.id).incoterm_location, 'Alexandria');
  assert.equal(read(po.db, 'purchase.order', po.id).currency_id, eur.id);
  // Prices given without a currency are in the company currency: they follow the order into the vendor's currency.
  const rate = rateAt(db, eur.id, today(), 1);
  assert.notEqual(rate, 1);
  const priced = create(db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  assert.equal(read(priced.db, 'purchase.order', priced.id).order_line[0].price_unit, 100 * rate);
  // Without a rate the order stays in the company currency, at its own prices.
  const noRate = { ...db, records: { ...db.records, 'res.currency': db.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: [], rate: undefined } : c)) } };
  const kept = create(noRate, 'purchase.order', { partner_id: 7, order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  assert.deepEqual([read(kept.db, 'purchase.order', kept.id).currency_id, read(kept.db, 'purchase.order', kept.id).order_line[0].price_unit], [null, 100]);
  const explicit = create(po.db, 'purchase.order', { partner_id: 7, incoterm_id: 2, order_line: [] });
  assert.equal(read(explicit.db, 'purchase.order', explicit.id).incoterm_id, 2);
});

test('vendor purchase currency moves the vendor pricelist rows, and the partner counts its purchase orders', () => {
  let db = seed();
  const eur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  const info = create(db, 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 10 });
  const legacy = create(info.db, 'product.supplierinfo', { partner_id: 7, product_id: 2, price: 12, currency: 'SAR' });
  const other = create(legacy.db, 'product.supplierinfo', { partner_id: 2, product_id: 1, price: 11 });
  const base = other.db;
  db = write(other.db, 'res.partner', 7, { property_purchase_currency_id: eur.id });
  assert.equal(read(db, 'product.supplierinfo', info.id).currency_id, eur.id);
  assert.equal(read(db, 'product.supplierinfo', legacy.id).currency_id, eur.id);
  assert.equal(read(db, 'product.supplierinfo', other.id).currency_id ?? null, null);
  // An unrelated partner edit leaves the rows alone.
  const renamed = write(db, 'res.partner', 7, { purchase_incoterm_location: 'Damietta' });
  assert.equal(renamed.records['product.supplierinfo'], db.records['product.supplierinfo']);

  // Clearing the currency clears the rows too (Odoo writes the empty value), legacy currency names included.
  const cleared = write(db, 'res.partner', 7, { property_purchase_currency_id: null });
  assert.equal(read(cleared, 'product.supplierinfo', info.id).currency_id, null);
  assert.deepEqual([read(cleared, 'product.supplierinfo', legacy.id).currency_id, read(cleared, 'product.supplierinfo', legacy.id).currency ?? null], [null, null]);
  const clearedSync = applyDiff(db, diffDb(db, cleared));
  assert.equal(read(clearedSync, 'product.supplierinfo', legacy.id).currency ?? null, null);

  const contact = create(db, 'res.partner', { name: 'Pharos buyer desk', parent_id: 7, type: 'contact' });
  const before = read(contact.db, 'res.partner', 7).purchase_order_count;
  const po = create(contact.db, 'purchase.order', { partner_id: contact.id, order_line: [] });
  assert.equal(read(po.db, 'res.partner', 7).purchase_order_count, before + 1, "a contact's orders count for its company");
  assert.equal(read(po.db, 'res.partner', contact.id).purchase_order_count, 1);
  const smart = models['res.partner'].form.smart.find((s) => s.label === 'Purchases');
  assert.deepEqual(smart.ids(po.db, read(po.db, 'res.partner', 7)).sort((a, b) => a - b), [7, contact.id]);
  const purchaseTab = models['res.partner'].form.tabs.find((t) => t.label === 'Sales & Purchase').groups.find((g) => g.title === 'Purchase');
  assert.deepEqual(purchaseTab.fields.map((f) => f.field ?? f), ['buyer_id', 'property_supplier_payment_term_id', 'property_purchase_currency_id', 'purchase_incoterm_id', 'purchase_incoterm_location', 'purchase_warn_msg', 'receipt_reminder_email', 'reminder_date_before_receipt']);

  // Sync replay of the vendor change and its pricelist update.
  const replayed = applyDiff(base, diffDb(base, db));
  assert.equal(read(replayed, 'product.supplierinfo', info.id).currency_id, eur.id);
  assert.equal(read(replayed, 'res.partner', 7).property_purchase_currency_id, eur.id);
});

test('vendor purchase count follows the selected companies, like the Purchases button', async () => {
  const { viewRecords } = await import('./companyView.js');
  const co = createCompanyWithDefaultInvoiceJournals(seed(), { name: 'Second Purchases Co' });
  const home = create(co.db, 'purchase.order', { partner_id: 7, order_line: [] });
  const away = create(home.db, 'purchase.order', { partner_id: 7, company_id: co.id, order_line: [] });
  const button = (db) => viewRecords(db, 'purchase.order').filter((r) => r.partner_id === 7).length;
  const both = setCompanies(away.db, { current: 1, allowed: [1, co.id] });
  const one = setCompanies(away.db, { current: 1, allowed: [1] });
  assert.equal(read(both, 'res.partner', 7).purchase_order_count, button(both));
  assert.equal(read(one, 'res.partner', 7).purchase_order_count, button(one));
  assert.equal(read(both, 'res.partner', 7).purchase_order_count - read(one, 'res.partner', 7).purchase_order_count, 1, 'the deselected company order is not counted');
  // An archived order leaves the Purchases list, so it leaves the count too.
  const archived = write(both, 'purchase.order', home.id, { active: false });
  assert.equal(read(archived, 'res.partner', 7).purchase_order_count, button(archived));
  assert.equal(read(archived, 'res.partner', 7).purchase_order_count, read(both, 'res.partner', 7).purchase_order_count - 1);
});

test('the confirmation date is server-owned: stamped on confirmation, kept on other edits, never taken from a client', () => {
  const p = product(seed());
  const po = create(p.db, 'purchase.order', { partner_id: 7, date_order: '2026-12-01', order_line: [{ product_id: p.id, qty: 1, price_unit: 5, tax: 0 }] });
  const base = po.db;
  const order = (db) => read(db, 'purchase.order', po.id);
  // A client that confirms with a back-dated timestamp: the server stamps its own time instead.
  const viaButton = models['purchase.order'].form.buttons.find((b) => b.label === 'Confirm Order').run(base, order(base)).db;
  const forged = { ...viaButton, records: { ...viaButton.records, 'purchase.order': viaButton.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, date_approve: '2020-01-01T00:00:00.000Z' } : o)) } };
  const started = new Date().toISOString();
  const server = applyDiff(base, diffDb(base, forged));
  assert.equal(order(server).state, 'purchase');
  assert.ok(order(server).date_approve >= started, 'a genuine confirmation is stamped with the server clock');
  const stamped = order(server).date_approve;
  // Moving the date of a confirmed order is ignored; so is an unrelated edit sending a different value.
  const moved = { ...server, records: { ...server.records, 'purchase.order': server.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, date_approve: '2020-01-01T00:00:00.000Z', origin: 'late' } : o)) } };
  const kept = applyDiff(server, diffDb(server, moved));
  assert.equal(order(kept).date_approve, stamped);
  assert.equal(order(kept).origin, 'late', 'the rest of the edit is applied');
  // A draft cannot carry a confirmation date, locally or through sync.
  const draftDate = { ...base, records: { ...base.records, 'purchase.order': base.records['purchase.order'].map((o) => (o.id === po.id ? { ...o, date_approve: '2020-01-01T00:00:00.000Z' } : o)) } };
  assert.equal(order(applyDiff(base, diffDb(base, draftDate))).date_approve ?? null, null);
  assert.equal(order(write(base, 'purchase.order', po.id, { date_approve: '2020-01-01T00:00:00.000Z' })).date_approve ?? null, null);
  // Locally the ORM keeps the stored date on later writes too, and an order created confirmed is stamped.
  const confirmed = run(base, 'purchase.order', po.id, 'Confirm Order');
  const local = order(confirmed).date_approve;
  assert.ok(local);
  assert.equal(order(write(confirmed, 'purchase.order', po.id, { date_approve: '2020-01-01T00:00:00.000Z' })).date_approve, local);
  const direct = create(base, 'purchase.order', { partner_id: 7, state: 'purchase', order_line: [] });
  assert.ok(read(direct.db, 'purchase.order', direct.id).date_approve);
});

test('vendor purchase currency is kept per company, as Odoo 20 company_dependent: orders and pricelist rows follow their own company', () => {
  const s = seed();
  const currencies = search(s, 'res.currency');
  const eur = currencies.find((c) => c.name === 'EUR');
  const other = currencies.find((c) => !['EUR', 'USD'].includes(c.name) && c.id !== read(s, 'res.company', 1).currency_id);
  const co = createCompanyWithDefaultInvoiceJournals(s, { name: 'Second Vendor Co' });
  const home = create(co.db, 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 10 });
  const away = create(home.db, 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 9, company_id: co.id });
  const base = away.db;
  const asCompany = (db, id) => setCompanies(db, { current: id, allowed: [id] });
  // Each company sets its own default while working in it.
  let db = write(asCompany(base, 1), 'res.partner', 7, { property_purchase_currency_id: eur.id });
  db = write(asCompany(db, co.id), 'res.partner', 7, { property_purchase_currency_id: other.id });
  assert.equal(read(asCompany(db, 1), 'res.partner', 7).property_purchase_currency_id, eur.id, "company 1 keeps its value");
  assert.equal(read(asCompany(db, co.id), 'res.partner', 7).property_purchase_currency_id, other.id);
  assert.equal(read(db, 'product.supplierinfo', home.id).currency_id, eur.id, "company 1's pricelist row follows company 1");
  assert.equal(read(db, 'product.supplierinfo', away.id).currency_id, other.id, "the second company's row follows its own value");
  // Clearing company 1's value clears only company 1's rows.
  const cleared = write(asCompany(db, 1), 'res.partner', 7, { property_purchase_currency_id: null });
  assert.equal(read(cleared, 'product.supplierinfo', home.id).currency_id, null);
  assert.equal(read(cleared, 'product.supplierinfo', away.id).currency_id, other.id);
  assert.equal(read(asCompany(cleared, co.id), 'res.partner', 7).property_purchase_currency_id, other.id);
  assert.equal('property_purchase_currency_id' in cleared.records['res.partner'].find((p) => p.id === 7), false, 'only the per-company rows are stored');

  // Orders resolve the vendor currency with their own company, whichever company the user looks from.
  withOrderFields(() => {
    const onchange = (r) => models['purchase.order'].onchange(r, 'partner_id', asCompany(db, 1));
    assert.equal(onchange({ partner_id: 7, company_id: co.id, order_line: [] }).currency_id, other.id);
    assert.equal(onchange({ partner_id: 7, company_id: 1, order_line: [] }).currency_id, eur.id);
    const made = create(asCompany(db, 1), 'purchase.order', { partner_id: 7, company_id: co.id, order_line: [] });
    assert.equal(read(made.db, 'purchase.order', made.id).currency_id, other.id);
  });

  // Sync replay keeps both companies' values and rows; a user limited to one company cannot touch the other's value.
  const replayed = applyDiff(base, diffDb(base, db));
  assert.deepEqual([read(replayed, 'product.supplierinfo', home.id).currency_id, read(replayed, 'product.supplierinfo', away.id).currency_id], [eur.id, other.id]);
  assert.equal(read(asCompany(replayed, co.id), 'res.partner', 7).property_purchase_currency_id, other.id);
  const foreign = write(asCompany(base, 1), 'res.partner', 7, { property_purchase_currency_id: eur.id });
  const partnerOnly = { ...diffDb(base, foreign), upserts: { 'res.partner': diffDb(base, foreign).upserts['res.partner'] } };
  assert.throws(() => applyDiff(base, partnerOnly, { companies: new Set([co.id]) }), /No access to this company/);
});

test('vendor purchase currency needs vendor pricelist rights; other partner edits do not', async () => {
  const { canEditPropertyDefinitions, writableModelsForApps } = await import('./models/index.js');
  const base = seed();
  const eur = search(base, 'res.currency').find((c) => c.name === 'EUR');
  const sales = writableModelsForApps(['sales']);
  assert.ok(sales.has('res.partner') && !sales.has('product.supplierinfo'), 'a Sales user edits partners but not vendor pricelists');
  // The form shows the field read-only to that user (FormView locks `writeRequires` fields it cannot write).
  assert.equal(models['res.partner'].fields.property_purchase_currency_id.writeRequires, 'product.supplierinfo');
  assert.equal(canEditPropertyDefinitions({ apps: ['sales'] }, 'product.supplierinfo', { server: true }), false);
  assert.equal(canEditPropertyDefinitions({ apps: ['purchase'] }, 'product.supplierinfo', { server: true }), true);
  // The server refuses the change itself with a clear message, before any pricelist row is involved...
  const changed = write(base, 'res.partner', 7, { property_purchase_currency_id: eur.id });
  assert.throws(() => applyDiff(base, diffDb(base, changed), { allowed: sales }), /Only users who can edit vendor pricelists can change the Supplier Currency/);
  // ...while an unrelated edit of the same vendor goes through.
  const renamed = write(base, 'res.partner', 7, { purchase_incoterm_location: 'Damietta' });
  assert.equal(read(applyDiff(base, diffDb(base, renamed), { allowed: sales }), 'res.partner', 7).purchase_incoterm_location, 'Damietta');
  // A Purchase user may change it.
  assert.equal(read(applyDiff(base, diffDb(base, changed), { allowed: writableModelsForApps(['purchase']) }), 'res.partner', 7).property_purchase_currency_id, eur.id);
});

// Qodo round 3: the per-company Supplier Currency through restricted sync, REST, partner-only sync and concurrent edits.
const vendorCompanies = () => {
  const s = seed();
  const currencies = search(s, 'res.currency');
  const eur = currencies.find((c) => c.name === 'EUR');
  const other = currencies.find((c) => !['EUR', 'USD'].includes(c.name) && c.id !== read(s, 'res.company', 1).currency_id);
  const co = createCompanyWithDefaultInvoiceJournals(s, { name: 'Third Vendor Co' });
  const home = create(co.db, 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 10 });
  const away = create(home.db, 'product.supplierinfo', { partner_id: 7, product_id: 1, price: 9, company_id: co.id });
  return { base: away.db, eur, other, co: co.id, home: home.id, away: away.id };
};
const withPartner = (db, vals) => ({ ...db, records: { ...db.records, 'res.partner': db.records['res.partner'].map((p) => (p.id === 7 ? { ...p, ...vals } : p)) } });

test('a currency row without a company is company 1\'s for access checks and restricted snapshots too', async () => {
  const { scopeNestedCompanyArrays } = await import('./models/company.js');
  const { base, eur, other, co } = vendorCompanies();
  for (const row of [{ currency_id: eur.id }, { company_id: null, currency_id: eur.id }]) {
    // A user without company 1 cannot store company 1's default by leaving the company out.
    const forged = withPartner(base, { purchase_currency_lines: [row] });
    assert.throws(() => applyDiff(base, diffDb(base, forged), { companies: new Set([co]) }), /No access to this company/);
    // Company 1's users see it, the other company's users do not, and their own edit keeps it.
    const stored = applyDiff(base, diffDb(base, forged));
    const partner = stored.records['res.partner'].find((p) => p.id === 7);
    assert.equal(scopeNestedCompanyArrays('res.partner', partner, new Set([1])).purchase_currency_lines.length, 1);
    assert.equal(scopeNestedCompanyArrays('res.partner', partner, new Set([co])).purchase_currency_lines.length, 0);
    const restricted = { ...stored, records: { ...stored.records, 'res.partner': stored.records['res.partner'].map((p) => (p.id === 7 ? scopeNestedCompanyArrays('res.partner', p, new Set([co])) : p)) } };
    const edit = withPartner(restricted, { purchase_currency_lines: [{ company_id: co, currency_id: other.id }] });
    const saved = applyDiff(stored, diffDb(restricted, edit), { companies: new Set([co]) });
    assert.equal(vendorCurrency(saved, 1), eur.id, "company 1's hidden row is kept");
    assert.equal(vendorCurrency(saved, co), other.id);
  }
});

const vendorCurrency = (db, companyId) => withPropertyCompany(companyId, () => read(db, 'res.partner', 7).property_purchase_currency_id);

test('REST vendor edits set the Supplier Currency of the caller\'s selected company, not the database default', async () => {
  const { handleApi } = await import('../server/api.js');
  const { base, eur, co, home, away } = vendorCompanies();
  assert.equal(base.settings?.current_company_id ?? 1, 1);
  const call = (db, method, path, body) => handleApi({ method, path, query: new URLSearchParams(), body, db, user: { name: 'Second', login: 'second', isAdmin: true }, companies: new Set([1, co]), company: co });
  const patched = call(base, 'PATCH', '/api/v1/res.partner/7', { property_purchase_currency_id: eur.id });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.property_purchase_currency_id, eur.id, 'the response shows the caller\'s company value');
  assert.equal(vendorCurrency(patched.db, co), eur.id);
  assert.equal(vendorCurrency(patched.db, 1), null, "the database's current company keeps its own value");
  assert.deepEqual([read(patched.db, 'product.supplierinfo', away).currency_id, read(patched.db, 'product.supplierinfo', home).currency_id ?? null], [eur.id, null]);
  const made = call(base, 'POST', '/api/v1/res.partner', { name: 'REST vendor', property_purchase_currency_id: eur.id });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(read(made.db, 'res.partner', made.body.id).purchase_currency_lines, [{ company_id: co, currency_id: eur.id }]);
  assert.equal(call(patched.db, 'GET', '/api/v1/res.partner/7').body.property_purchase_currency_id, eur.id);
});

test('a REST caller restricted to one company sets its Supplier Currency on a vendor that has another company\'s', async () => {
  const { handleApi } = await import('../server/api.js');
  const { base, eur, other, co, home, away } = vendorCompanies();
  // Company 1 already buys from the shared vendor in another currency, which the restricted caller cannot see.
  const shared = withPropertyCompany(1, () => write(base, 'res.partner', 7, { property_purchase_currency_id: other.id }));
  assert.equal(read(shared, 'product.supplierinfo', home).currency_id, other.id);
  const call = (body) => handleApi({ method: 'PATCH', path: '/api/v1/res.partner/7', query: new URLSearchParams(), body, db: shared, user: { name: 'Branch', login: 'branch', isAdmin: false }, companies: new Set([co]), company: co });
  const patched = call({ property_purchase_currency_id: eur.id });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(patched.body.purchase_currency_lines, [{ company_id: co, currency_id: eur.id }], 'the response shows the caller\'s row only');
  assert.equal(vendorCurrency(patched.db, co), eur.id);
  assert.equal(vendorCurrency(patched.db, 1), other.id, "company 1's hidden currency is kept");
  assert.deepEqual([read(patched.db, 'product.supplierinfo', away).currency_id, read(patched.db, 'product.supplierinfo', home).currency_id], [eur.id, other.id]);
  // Rows the caller sends for a company they cannot access are still refused, nothing saved.
  const forged = call({ purchase_currency_lines: [{ company_id: 1, currency_id: eur.id }, { company_id: co, currency_id: eur.id }] });
  assert.equal(forged.status, 400);
  assert.match(forged.body.error, /No access to this company/);
  assert.equal(forged.db, undefined);
});

test('a vendor keeps one Supplier Currency per company: duplicates are refused and an older pair cannot flip on another company\'s edit', () => {
  const { base, eur, other, co, home } = vendorCompanies();
  const created = (rows) => {
    const made = create(base, 'res.partner', { name: 'Integration vendor' });
    const forged = { ...made.db, records: { ...made.db.records, 'res.partner': made.db.records['res.partner'].map((p) => (p.id === made.id ? { ...p, purchase_currency_lines: rows } : p)) } };
    return () => applyDiff(base, diffDb(base, forged));
  };
  // A missing or empty company is company 1, so each of these is two rows for company 1.
  for (const rows of [[{ company_id: 1, currency_id: eur.id }, { company_id: 1, currency_id: other.id }], [{ currency_id: eur.id }, { company_id: 1, currency_id: other.id }], [{ company_id: null, currency_id: eur.id }, { currency_id: other.id }]]) {
    assert.throws(created(rows), /only one row per company is allowed/);
  }
  assert.doesNotThrow(created([{ currency_id: eur.id }, { company_id: co, currency_id: other.id }]));
  // An edit that adds a second row for a company is refused too.
  const twice = withPartner(base, { purchase_currency_lines: [{ company_id: 1, currency_id: eur.id }, { company_id: 1, currency_id: other.id }] });
  assert.throws(() => applyDiff(base, diffDb(base, twice)), /only one row per company is allowed/);
  // Older data with two rows for company 1: the first is the effective one and stays so when company `co` is edited.
  const legacy = withPartner(base, { purchase_currency_lines: [{ company_id: 1, currency_id: other.id }, { company_id: 1, currency_id: eur.id }] });
  assert.equal(vendorCurrency(legacy, 1), other.id);
  const edit = withPropertyCompany(co, () => write(legacy, 'res.partner', 7, { property_purchase_currency_id: eur.id }));
  const saved = applyDiff(legacy, diffDb(legacy, edit));
  assert.equal(vendorCurrency(saved, 1), other.id, "company 1's currency did not change");
  assert.equal(vendorCurrency(saved, co), eur.id);
  assert.equal(read(saved, 'product.supplierinfo', home).currency_id ?? null, null, "company 1's vendor prices were not relabelled");
  assert.deepEqual(read(saved, 'res.partner', 7).purchase_currency_lines.filter((l) => (l.company_id ?? 1) === 1), [{ company_id: 1, currency_id: other.id }]);
});

test('a partner-only sync of the Supplier Currency still moves the vendor pricelist rows, once', () => {
  const { base, eur, home, away } = vendorCompanies();
  const changed = write(base, 'res.partner', 7, { property_purchase_currency_id: eur.id });
  const full = diffDb(base, changed);
  const partnerOnly = { ...full, upserts: { 'res.partner': full.upserts['res.partner'] }, bases: { 'res.partner': full.bases['res.partner'] }, messages: [] };
  const server = applyDiff(base, partnerOnly);
  assert.equal(read(server, 'product.supplierinfo', home).currency_id, eur.id);
  assert.equal(read(server, 'product.supplierinfo', away).currency_id ?? null, null, "another company's row is not touched");
  // A client that sent the rows too, with an unrelated price edit, keeps its edit and gets the same currency.
  const priced = write(changed, 'product.supplierinfo', home, { price: 8 });
  const both = applyDiff(base, diffDb(base, priced));
  assert.deepEqual([read(both, 'product.supplierinfo', home).currency_id, read(both, 'product.supplierinfo', home).price], [eur.id, 8]);
  // Clearing it through a partner-only sync clears the rows as well.
  const cleared = write(server, 'res.partner', 7, { property_purchase_currency_id: null });
  const clearDiff = diffDb(server, cleared);
  const clearedServer = applyDiff(server, { ...clearDiff, upserts: { 'res.partner': clearDiff.upserts['res.partner'] }, bases: { 'res.partner': clearDiff.bases['res.partner'] }, messages: [] });
  assert.equal(read(clearedServer, 'product.supplierinfo', home).currency_id ?? null, null);
});

test('the Supplier Currency is never stored on the partner: a submitted value is dropped and the display follows the company rows', async () => {
  const { writableModelsForApps } = await import('./models/index.js');
  const { base, eur } = vendorCompanies();
  assert.ok(models['res.partner'].fields.property_purchase_currency_id.compute, 'a projection of the company rows');
  // A client without vendor pricelist rights sends the scalar alone: nothing is stored and nothing displays.
  const forged = withPartner(base, { property_purchase_currency_id: eur.id });
  const synced = applyDiff(base, diffDb(base, forged), { allowed: writableModelsForApps(['sales']) });
  assert.equal('property_purchase_currency_id' in synced.records['res.partner'].find((p) => p.id === 7), false);
  assert.equal(read(synced, 'res.partner', 7).property_purchase_currency_id, null);
  // A stored value from elsewhere is not shown either: only the rows count.
  assert.equal(read(withPartner(base, { property_purchase_currency_id: eur.id }), 'res.partner', 7).property_purchase_currency_id, null);
});

test('edits of different companies\' Supplier Currency on one vendor merge; the same company\'s edits still conflict', () => {
  const { base, eur, other, co } = vendorCompanies();
  const seeded = withPropertyCompany(co, () => write(base, 'res.partner', 7, { property_purchase_currency_id: other.id }));
  const start = applyDiff(base, diffDb(base, seeded));
  const asCompany = (companyId, currencyId) => withPropertyCompany(companyId, () => write(start, 'res.partner', 7, { property_purchase_currency_id: currencyId }));
  const first = applyDiff(start, diffDb(start, asCompany(1, eur.id)));
  // Another user, from the same snapshot, clears the second company's value.
  const second = applyDiff(first, diffDb(start, asCompany(co, null)));
  assert.deepEqual([vendorCurrency(second, 1), vendorCurrency(second, co)], [eur.id, null]);
  // Two users changing the same company's value from the same snapshot: the second one is refused.
  assert.throws(() => applyDiff(first, diffDb(start, asCompany(1, other.id))), /changed by someone else \(purchase_currency_lines\)/);
});

test('the confirmation date survives a sync that drops it, and a create never takes it from its values', () => {
  const p = product(seed());
  const po = create(p.db, 'purchase.order', { partner_id: 7, date_order: '2026-12-01', order_line: [{ product_id: p.id, qty: 1, price_unit: 5, tax: 0 }] });
  const confirmed = applyDiff(po.db, diffDb(po.db, run(po.db, 'purchase.order', po.id, 'Confirm Order')));
  const stamped = read(confirmed, 'purchase.order', po.id).date_approve;
  assert.ok(stamped);
  // The client's copy lost the field (a field deletion in the diff) alongside an unrelated edit.
  const dropped = { ...confirmed, records: { ...confirmed.records, 'purchase.order': confirmed.records['purchase.order'].map((o) => {
    if (o.id !== po.id) return o;
    const { date_approve: _gone, ...rest } = o;
    return { ...rest, origin: 'dropped' };
  }) } };
  const diff = diffDb(confirmed, dropped);
  assert.ok('date_approve' in diff.bases['purchase.order'][po.id], 'the diff removes the field');
  const kept = applyDiff(confirmed, diff);
  assert.deepEqual([read(kept, 'purchase.order', po.id).date_approve, read(kept, 'purchase.order', po.id).origin], [stamped, 'dropped']);

  const historical = '2020-01-01T00:00:00.000Z';
  const draft = create(p.db, 'purchase.order', { partner_id: 7, date_approve: historical, order_line: [] });
  assert.equal(read(draft.db, 'purchase.order', draft.id).date_approve ?? null, null, 'a draft has no confirmation date');
  const started = new Date().toISOString();
  for (const value of [null, historical]) {
    const made = create(p.db, 'purchase.order', { partner_id: 7, state: 'purchase', date_approve: value, order_line: [] });
    assert.ok(read(made.db, 'purchase.order', made.id).date_approve >= started, 'an order created confirmed is stamped now');
  }
});

test('a malformed Supplier Currency rows value is refused, not read as removing every row; null still clears', () => {
  const { base, eur, other, home } = vendorCompanies();
  const start = applyDiff(base, diffDb(base, write(base, 'res.partner', 7, { property_purchase_currency_id: eur.id })));
  assert.equal(read(start, 'product.supplierinfo', home).currency_id, eur.id);
  // An edit whose baseline carries the rows (it changes the currency and the location), with the rows replaced.
  const sent = (value) => {
    const diff = diffDb(start, write(start, 'res.partner', 7, { property_purchase_currency_id: other.id, purchase_incoterm_location: 'Alexandria' }));
    assert.ok('purchase_currency_lines' in diff.bases['res.partner'][7]);
    const partner = diff.upserts['res.partner'].find((p) => p.id === 7);
    return { ...diff, upserts: { ...diff.upserts, 'res.partner': [{ ...partner, purchase_currency_lines: value }] } };
  };
  for (const value of [{ company_id: 1, currency_id: eur.id }, 'EUR', 3, [5]]) {
    assert.throws(() => applyDiff(start, sent(value)), { message: 'Invalid value for res.partner.purchase_currency_lines' });
  }
  assert.equal(vendorCurrency(start, 1), eur.id, 'nothing was saved');
  // A valid explicit clear removes the row and, as in Odoo, the vendor prices lose that currency.
  const cleared = applyDiff(start, sent(null));
  assert.equal(vendorCurrency(cleared, 1), null);
  assert.equal(read(cleared, 'product.supplierinfo', home).currency_id ?? null, null);
  assert.equal(read(cleared, 'res.partner', 7).purchase_incoterm_location, 'Alexandria');
});

test('oversized Supplier Currency rows are refused by the row limit before any duplicate check, on create and on edits', () => {
  const { base, eur } = vendorCompanies();
  const rows = Array.from({ length: 501 }, () => ({ company_id: 1, currency_id: eur.id }));
  const refused = { message: 'Invalid value for res.partner.purchase_currency_lines' };
  const made = create(base, 'res.partner', { name: 'Bulk vendor' });
  const forged = { ...made.db, records: { ...made.db.records, 'res.partner': made.db.records['res.partner'].map((p) => (p.id === made.id ? { ...p, purchase_currency_lines: rows } : p)) } };
  assert.throws(() => applyDiff(base, diffDb(base, forged)), refused);
  // A based edit: the submitted rows and the client's baseline are both capped.
  const diff = diffDb(base, write(base, 'res.partner', 7, { property_purchase_currency_id: eur.id }));
  const partner = diff.upserts['res.partner'].find((p) => p.id === 7);
  assert.throws(() => applyDiff(base, { ...diff, upserts: { ...diff.upserts, 'res.partner': [{ ...partner, purchase_currency_lines: rows }] } }), refused);
  const bases = { ...diff.bases, 'res.partner': { ...diff.bases['res.partner'], 7: { ...diff.bases['res.partner'][7], purchase_currency_lines: rows } } };
  assert.throws(() => applyDiff(base, { ...diff, bases }), refused);
});
