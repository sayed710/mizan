import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, setActiveCompany, write } from './orm.js';
import { seed } from './seed.js';
import { duplicateValues } from './duplicate.js';
import { accountingCompany, assertEntryCompany } from './test-support/accounting-company.js';
import { applyDiff, diffDb } from './sync.js';
import { addDays, amounts, today } from './models/common.js';
import { ecommerceModels } from './models/ecommerce.js';
import { isBalanced } from './models/ledger.js';
import { changeFormValue, newDefaults } from './views/formDefaults.js';
import { addOption, applyTemplate, expireQuotes, payQuote, prepaymentAmount, quotePlusModels, saveAsTemplate, signQuote } from './models/quoteplus.js';

const definition = quotePlusModels['sale.order'];
const isExpired = (db, id) => definition.fields.is_expired.compute(read(db, 'sale.order', id));
const quote = (vals = {}) => create(seed(), 'sale.order', {
  partner_id: 1, validity_date: addDays(today(), 10),
  order_line: [{ product_id: 1, qty: 2, price_unit: 100, discount: 10, tax: 14 }], ...vals,
});

test('quotation templates replace lines with customer pricelist prices, taxes, terms and validity without mutation', () => {
  const original = seed();
  const pl = create(original, 'product.pricelist', { name: 'Template prices', items: [{ product_id: 1, min_qty: 2, fixed_price: 70 }, { product_id: 6, fixed_price: 25 }] });
  const partner = write(pl.db, 'res.partner', 1, { pricelist_id: pl.id });
  const t = create(partner, 'sale.order.template', {
    name: 'Office', number_of_days: 12, line_ids: [{ product_id: 1, qty: 2, discount: 10 }],
    option_ids: [{ product_id: 6, name: 'Assembly', qty: 1, discount: 5 }], note: 'Net thirty',
    require_signature: true, require_payment: true, prepayment_percent: 25, mail_template: 'Thank you',
  });
  const q = create(t.db, 'sale.order', { partner_id: 1, order_line: [{ product_id: 2, qty: 1, price_unit: 999 }] });
  const before = structuredClone(q.db);
  const after = applyTemplate(q.db, q.id, t.id);
  const r = read(after, 'sale.order', q.id);
  assert.deepEqual(q.db, before);
  assert.equal(r.order_line.length, 1);
  assert.equal(r.order_line[0].price_unit, 70);
  assert.equal(r.order_line[0].discount, 10);
  assert.equal(r.order_line[0].tax, read(after, 'product', 1).sale_tax ?? 14);
  assert.equal(r.option_ids[0].price_unit, 25);
  assert.equal(r.option_ids[0].name, 'Assembly');
  assert.equal(r.option_ids[0].is_present, false);
  assert.equal(r.pricelist_id, pl.id);
  assert.equal(r.validity_date, addDays(today(), 12));
  assert.equal(r.note, 'Net thirty');
  assert.equal(r.require_signature, true);
  assert.equal(r.require_payment, true);
  assert.equal(r.prepayment_percent, 25);
  assert.equal(r.sale_order_template_id, t.id);
  assert.equal(read(original, 'res.partner', 1).pricelist_id, read(seed(), 'res.partner', 1).pricelist_id);
});

test('optional products are added once with their original price and discount and computed presence follows product matching', () => {
  const q = quote({ order_line: [{ product_id: 6, qty: 2, price_unit: 100, tax: 14 }], option_ids: [{ product_id: 1, name: 'Chair', qty: 3, price_unit: 77, discount: 12, tax: 14 }] });
  const after = addOption(q.db, q.id, 0);
  const r = read(after, 'sale.order', q.id);
  assert.deepEqual(r.order_line[1], { product_id: 1, name: 'Chair', qty: 3, price_unit: 77, discount: 12, tax: 14 });
  assert.equal(r.option_ids[0].is_present, true);
  assert.strictEqual(addOption(after, q.id, 0), after);
  const compute = definition.fields.option_ids.fields.is_present.compute;
  assert.equal(compute(r.option_ids[0], r), true);
  assert.equal(compute(r.option_ids[0], { order_line: [] }), false);
  assert.equal(read(q.db, 'sale.order', q.id).order_line.length, 1);
  assert.throws(() => addOption(q.db, q.id, -1), /index/);
  assert.throws(() => addOption(q.db, q.id, 0.5), /index/);
});

test('signing records acceptance and reuses confirmation including delivery creation', () => {
  const q = quote();
  const after = signQuote(q.db, q.id, { name: '  Customer  ', signature: 'signed', date: today() });
  const r = read(after, 'sale.order', q.id);
  assert.equal(r.state, 'sale');
  assert.equal(r.signed_by, 'Customer');
  assert.equal(r.signed_on, today());
  assert.equal(r.signature, 'signed');
  assert.ok(search(after, 'stock.picking').some((p) => p.sale_id === q.id));
  assert.equal(read(q.db, 'sale.order', q.id).state, 'draft');
  assert.throws(() => signQuote(after, q.id, { name: 'Again', signature: 'x' }), /draft or sent/);
});

test('signing required-payment quotes leaves them sent and rejects missing names, signatures, expired quotes and wrong states', () => {
  const q = quote({ state: 'sent', require_payment: true });
  const args = { name: 'Customer', signature: 'signed' };
  assert.equal(read(signQuote(q.db, q.id, args), 'sale.order', q.id).state, 'sent');
  assert.throws(() => signQuote(q.db, q.id, { ...args, name: '  ' }), /name/);
  assert.throws(() => signQuote(q.db, q.id, { ...args, signature: '' }), /signature/);
  assert.throws(() => signQuote(write(q.db, 'sale.order', q.id, { validity_date: addDays(today(), -1) }), q.id, args), /expired/);
  for (const state of ['sale', 'cancel']) assert.throws(() => signQuote(write(q.db, 'sale.order', q.id, { state }), q.id, args), /draft or sent/);
  assert.throws(() => signQuote(q.db, 99999, args), /not found/);
  const validToday = write(q.db, 'sale.order', q.id, { validity_date: today() });
  assert.equal(read(signQuote(validToday, q.id, args), 'sale.order', q.id).signed_by, 'Customer');
});

test('prepayments use discounted tax-inclusive totals, round cents and treat required zero percent as full payment', () => {
  const lines = [{ qty: 3, price_unit: 19.99, discount: 5, tax: 14 }];
  const total = amounts(lines).total;
  assert.equal(prepaymentAmount({ order_line: lines, require_payment: true, prepayment_percent: 25 }), Math.round(total * 25) / 100);
  assert.equal(prepaymentAmount({ amount_total: 1000, require_payment: true, prepayment_percent: 30 }), 300);
  for (const p of [0, 100]) assert.equal(prepaymentAmount({ order_line: lines, require_payment: true, prepayment_percent: p }), total);
  assert.equal(prepaymentAmount({ order_line: lines, require_payment: false, prepayment_percent: 0 }), 0);
  assert.throws(() => prepaymentAmount({ prepayment_percent: 101 }), /between 0 and 100/);
});

test('quotation prepayment posts its payment and entry in the order company', () => {
  const branch = accountingCompany(seed());
  const q = create(branch.db, 'sale.order', { company_id: branch.id, partner_id: 1, require_payment: true, prepayment_percent: 100, order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  const button = definition.form.buttons.find((b) => b.label === 'Register Prepayment');
  const paid = button.run(q.db, read(q.db, 'sale.order', q.id), { amount: '100' }).db;
  const payment = search(paid, 'account.payment').find((p) => p.sale_id === q.id);
  assert.ok(payment);
  assert.equal(payment.company_id, branch.id);
  assertEntryCompany(assert, paid, read(paid, 'account.move', payment.move_id), branch.id);
  const saved = applyDiff(q.db, diffDb(q.db, paid), { isAdmin: true });
  assert.equal(read(saved, 'account.payment', payment.id).company_id, branch.id);
  assertEntryCompany(assert, saved, read(saved, 'account.move', payment.move_id), branch.id);
});

test('payQuote refuses underpayments and books a balanced order-specific credit without settling unrelated invoices', () => {
  const q = quote({ require_payment: true, prepayment_percent: 25 });
  const due = prepaymentAmount(read(q.db, 'sale.order', q.id));
  const before = structuredClone(q.db);
  assert.throws(() => payQuote(q.db, q.id, due - 0.01), /prepayment amount/);
  for (const amount of [0, -1, Infinity, NaN]) assert.throws(() => payQuote(q.db, q.id, amount), /positive and finite/);
  const after = payQuote(q.db, q.id, due + 10, { date: today(), journal: 'BNK1' });
  const payment = search(after, 'account.payment').find((p) => p.sale_id === q.id);
  const entry = read(after, 'account.move', payment.move_id);
  assert.equal(payment.state, 'posted');
  assert.equal(payment.amount, due + 10);
  assert.equal(payment.unapplied, due + 10);
  assert.equal(payment.partner_id, 1);
  assert.equal(entry.state, 'posted');
  assert.equal(entry.invoice_date, today());
  assert.ok(isBalanced(entry.line_ids));
  assert.equal(entry.line_ids.reduce((s, l) => s + l.debit, 0), due + 10);
  const accountCode = (l) => read(after, 'account.account', l.account_id).code;
  assert.equal(accountCode(entry.line_ids.find((l) => l.debit)), '101401');
  assert.equal(accountCode(entry.line_ids.find((l) => l.credit)), '121000');
  assert.equal(read(after, 'sale.order', q.id).state, 'sale');
  assert.ok(search(after, 'stock.picking').some((p) => p.sale_id === q.id));
  for (const m of search(q.db, 'account.move')) assert.deepEqual(read(after, 'account.move', m.id), m);
  assert.deepEqual(q.db, before);
  assert.throws(() => payQuote(after, q.id, due), /draft or sent/);
  assert.throws(() => payQuote(write(q.db, 'sale.order', q.id, { validity_date: addDays(today(), -1) }), q.id, due), /expired/);
  assert.throws(() => payQuote(q.db, q.id, due, { journal: 'INV' }), /bank or cash/);
});

test('expiry scheduler preserves states, computes expiry at its date and adds only one note per deadline', () => {
  const q = quote({ validity_date: addDays(today(), 2) });
  const sent = create(q.db, 'sale.order', { partner_id: 1, state: 'sent', validity_date: addDays(today(), -1) });
  const sold = create(sent.db, 'sale.order', { partner_id: 1, state: 'sale', validity_date: addDays(today(), -1) });
  const after = expireQuotes(sold.db, addDays(today(), 3));
  assert.equal(read(after, 'sale.order', q.id).state, 'draft');
  assert.equal(read(after, 'sale.order', sent.id).state, 'sent');
  assert.equal(isExpired(after, q.id), true);
  assert.equal(isExpired(after, sent.id), true);
  assert.equal(isExpired(after, sold.id), false);
  const notes = (db, id) => db.messages.filter((m) => m.model === 'sale.order' && m.res_id === id && m.body.startsWith('Quotation expired'));
  assert.equal(notes(after, q.id).length, 1);
  assert.equal(notes(expireQuotes(after, addDays(today(), 4)), q.id).length, 1);
  assert.equal(notes(after, sold.id).length, 0);
  assert.equal(isExpired(q.db, q.id), false);
});

test('template validation, defaults, seed loading and latest sale definition are preserved', () => {
  const db = seed();
  assert.ok(search(db, 'sale.order').length >= 3);
  const t = create(db, 'sale.order.template', { name: 'Default' });
  assert.equal(read(t.db, 'sale.order.template', t.id).number_of_days, 30);
  assert.throws(() => create(db, 'sale.order.template', { name: 'Bad', prepayment_percent: -1 }), /between 0 and 100/);
  assert.throws(() => create(db, 'sale.order.template', { name: 'Bad', number_of_days: -1 }), /Validity/);
  assert.ok(definition.fields.payment_provider);
  assert.equal(definition.fields.invoice_status, ecommerceModels['sale.order'].fields.invoice_status);
  assert.ok(definition.form.buttons.some((b) => b.label === 'Apply Coupon'));
  assert.ok(definition.form.buttons.some((b) => b.label === 'Create Invoice'));
  for (const label of ['Apply Template', 'Add Option', 'Sign', 'Register Prepayment']) assert.ok(definition.form.buttons.some((b) => b.label === label));
  const q = quote();
  assert.throws(() => applyTemplate(q.db, q.id, 99999), /active quotation template/);
  assert.throws(() => applyTemplate(write(t.db, 'sale.order.template', t.id, { active: false }), 1, t.id), /active quotation template/);
});

const forged = (db, model, id, vals) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...vals } : r)) } });
const action = (label) => definition.form.buttons.find((b) => b.label === label);
const templateWithSections = (db, vals = {}) => create(db, 'sale.order.template', {
  name: 'Fitting', line_ids: [
    { display_type: 'line_section', name: 'Furniture' },
    { product_id: 1, qty: 2, uom_id: null },
    { display_type: 'line_note', name: 'Assembled on site' },
  ], option_ids: [{ product_id: 6, qty: 1 }], ...vals,
});

test('choosing a template loads it: sections, notes and units, keeping terms and expiry the template does not set', () => {
  const units = search(seed(), 'uom.uom');
  const dozen = units.find((u) => u.name === 'Dozens');
  const t = create(seed(), 'sale.order.template', { name: 'Dozens', number_of_days: 0, note: '', line_ids: [
    { display_type: 'line_section', name: 'Chairs' }, { product_id: 1, qty: 1, uom_id: dozen.id },
  ] });
  const q = create(t.db, 'sale.order', { partner_id: 1, note: 'Our terms', validity_date: addDays(today(), 7) });
  const after = write(q.db, 'sale.order', q.id, { sale_order_template_id: t.id });
  const r = read(after, 'sale.order', q.id);
  assert.deepEqual(r.order_line.map((l) => [l.display_type ?? null, l.name, l.qty]), [['line_section', 'Chairs', 0], [null, read(after, 'product', 1).name, 1]]);
  assert.equal(r.order_line[1].uom_id, dozen.id);
  assert.equal(r.order_line[1].price_unit, read(after, 'product', 1).list_price * 12);
  assert.equal(r.note, 'Our terms');
  assert.equal(r.validity_date, addDays(today(), 7));
  // The dialog can apply another template over one already chosen, and warns that lines are replaced.
  const other = templateWithSections(after);
  const spec = action('Apply Template').wizard(other.db, read(other.db, 'sale.order', q.id));
  assert.deepEqual(spec.fields.map((f) => f.name), ['warning', 'template_id']);
  const changed = action('Apply Template').run(other.db, read(other.db, 'sale.order', q.id), { template_id: other.id }).db;
  assert.equal(read(changed, 'sale.order', q.id).sale_order_template_id, other.id);
  assert.equal(read(changed, 'sale.order', q.id).order_line.length, 3);
});

test('a quotation from a template with sections confirms, delivers only goods and invoices without section rows', () => {
  const t = templateWithSections(seed());
  const q = create(t.db, 'sale.order', { partner_id: 1 });
  const applied = applyTemplate(q.db, q.id, t.id);
  const sold = action('Confirm').run(applied, read(applied, 'sale.order', q.id)).db;
  assert.equal(read(sold, 'sale.order', q.id).state, 'sale');
  const moves = search(sold, 'stock.picking').filter((p) => p.sale_id === q.id).flatMap((p) => p.move_ids ?? p.move_lines ?? []);
  assert.deepEqual(moves.map((m) => m.product_id), [1]);
  const invoiced = action('Create Invoice').run(write(sold, 'product', 1, { invoice_policy: 'order' }), read(sold, 'sale.order', q.id)).db;
  const invoice = search(invoiced, 'account.move').find((m) => !sold.records['account.move'].some((old) => old.id === m.id));
  assert.ok(invoice.invoice_line_ids.every((l) => l.product_id === 1));
});

test('option taxes follow the fiscal position like the order lines', () => {
  const made = create(seed(), 'account.fiscal.position', { name: 'Export' });
  const fiscal = read(made.db, 'account.fiscal.position', made.id);
  const tax = search(made.db, 'account.tax').find((x) => x.type_tax_use === 'sale' && x.amount === 14);
  const free = create(made.db, 'account.tax', { name: 'Export 0%', amount: 0, amount_type: 'percent', type_tax_use: 'sale', fiscal_position_ids: [fiscal.id], original_tax_ids: [tax.id] });
  const product = write(free.db, 'product', 1, { taxes_id: [tax.id] });
  const line = { product_id: 1, qty: 1, price_unit: 100, tax: 14, tax_ids: [tax.id] };
  const values = definition.onchange({ partner_id: 1, state: 'draft', fiscal_position_id: fiscal.id, order_line: [line], option_ids: [line] }, 'fiscal_position_id', product);
  assert.equal(values.order_line[0].tax, 0);
  assert.equal(values.option_ids[0].tax, 0);
  assert.equal(values.option_ids[0].is_present, true);
});

test('save as template keeps reusable lines, links the quotation and changes nothing else on it', () => {
  const q = quote({ note: 'Cash', require_signature: true, option_ids: [{ product_id: 6, qty: 1, price_unit: 5 }], order_line: [
    { display_type: 'line_section', name: 'Furniture', qty: 0, price_unit: 0 },
    { product_id: 1, qty: 3, price_unit: 1, discount: 5, tax: 14 },
    { product_id: 1, qty: 1, price_unit: -10, is_downpayment: true },
  ] });
  const saved = action('Save as Template').run(q.db, read(q.db, 'sale.order', q.id));
  const before = read(q.db, 'sale.order', q.id);
  const r = read(saved.db, 'sale.order', q.id);
  const t = read(saved.db, 'sale.order.template', r.sale_order_template_id);
  assert.equal(saved.go, `#/sales/quote-templates/${t.id}`);
  assert.deepEqual(r.order_line, before.order_line);
  assert.equal(r.validity_date, before.validity_date);
  assert.deepEqual(t.line_ids.map((l) => [l.display_type ?? null, l.product_id ?? null, l.qty ?? null]), [['line_section', null, null], [null, 1, 3]]);
  assert.deepEqual(t.option_ids.map((l) => l.product_id), [6]);
  assert.equal(t.number_of_days, 0);
  assert.equal(t.company_id, 1);
  assert.equal(t.require_signature, true);
  const next = create(saved.db, 'sale.order', { partner_id: 1 });
  assert.equal(read(applyTemplate(next.db, next.id, t.id), 'sale.order', next.id).order_line[1].discount, 5);
});

test('a template of another company is refused, also when forged in a sync change', () => {
  const branch = accountingCompany(seed());
  const t = create(branch.db, 'sale.order.template', { name: 'Branch only', company_id: branch.id });
  const q = create(t.db, 'sale.order', { partner_id: 1 });
  assert.throws(() => applyTemplate(q.db, q.id, t.id), /belongs to another company/);
  assert.throws(() => applyDiff(q.db, diffDb(q.db, forged(q.db, 'sale.order', q.id, { sale_order_template_id: t.id })), { isAdmin: false }), /belongs to another company/);
  const shared = write(q.db, 'sale.order.template', t.id, { company_id: null });
  assert.equal(read(applyTemplate(shared, q.id, t.id), 'sale.order', q.id).sale_order_template_id, t.id);
});

test('quotations and templates take the company sales settings; old companies and web orders ask nothing', () => {
  const old = forged(seed(), 'res.company', 1, { portal_confirmation_sign: undefined, portal_confirmation_pay: undefined, prepayment_percent: undefined, quotation_validity_days: undefined });
  const legacy = create(old, 'sale.order', { partner_id: 1 });
  const before = read(legacy.db, 'sale.order', legacy.id);
  assert.deepEqual([before.require_signature, before.require_payment, before.validity_date], [false, false, addDays(today(), 30)]);
  const db = write(old, 'res.company', 1, { portal_confirmation_sign: true, portal_confirmation_pay: true, prepayment_percent: 40, quotation_validity_days: 0 });
  const made = create(db, 'sale.order', { partner_id: 1 });
  const r = read(made.db, 'sale.order', made.id);
  assert.deepEqual([r.require_signature, r.require_payment, r.prepayment_percent, r.validity_date], [true, true, 40, null]);
  const web = create(db, 'sale.order', { partner_id: 1, source: 'website' });
  assert.equal(read(web.db, 'sale.order', web.id).require_signature, false);
  const t = create(db, 'sale.order.template', { name: 'Settings' });
  assert.equal(read(t.db, 'sale.order.template', t.id).prepayment_percent, 40);
  assert.throws(() => write(db, 'res.company', 1, { prepayment_percent: 101 }), /between 0 and 100/);
  assert.throws(() => write(db, 'res.company', 1, { quotation_validity_days: -1 }), /Validity/);
  const change = diffDb(db, forged(db, 'res.company', 1, { portal_confirmation_sign: false }));
  assert.throws(() => applyDiff(db, change, { isAdmin: false }));
  assert.equal(read(applyDiff(db, change, { isAdmin: true }), 'res.company', 1).portal_confirmation_sign, false);
});

test('a duplicated quotation starts unsigned with a fresh expiry date', () => {
  const q = quote({ require_payment: true, validity_date: addDays(today(), 3) });
  const signed = signQuote(q.db, q.id, { name: 'Omar', signature: 'OK' });
  const copy = create(signed, 'sale.order', duplicateValues('sale.order', read(signed, 'sale.order', q.id), signed));
  const r = read(copy.db, 'sale.order', copy.id);
  assert.deepEqual([r.signed_by ?? '', r.signed_on ?? null, r.signature ?? '', r.validity_date], ['', null, '', addDays(today(), 30)]);
});

test('a template keeps the order pricelist, full prepayment matches the total and a journal code is per company', () => {
  const pl = create(seed(), 'product.pricelist', { name: 'Order prices', items: [{ product_id: 1, fixed_price: 55 }] });
  const t = create(pl.db, 'sale.order.template', { name: 'Priced', line_ids: [{ product_id: 1, qty: 1 }] });
  const q = create(t.db, 'sale.order', { partner_id: 1, pricelist_id: pl.id });
  assert.equal(read(applyTemplate(q.db, q.id, t.id), 'sale.order', q.id).order_line[0].price_unit, 55);
  const global = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const lines = Array.from({ length: 10 }, () => ({ product_id: 1, qty: 1, price_unit: 0.03, tax: 14 }));
  const cents = create(global, 'sale.order', { partner_id: 1, require_payment: true, prepayment_percent: 100, order_line: lines });
  const order = read(cents.db, 'sale.order', cents.id);
  assert.equal(prepaymentAmount(order, cents.db), order.amount_total);
  const branch = accountingCompany(seed());
  const own = create(branch.db, 'sale.order', { company_id: branch.id, partner_id: 1, order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  const code = search(own.db, 'account.journal').find((j) => j.company_id === branch.id && j.type === 'bank').code;
  const paid = payQuote(own.db, own.id, 100, { journal: code });
  const payment = search(paid, 'account.payment').find((p) => p.sale_id === own.id);
  assert.equal(read(paid, 'account.journal', payment.journal_id).company_id, branch.id);
});

test('a template without a company is offered in every company, a set one only in its own', () => {
  const branch = accountingCompany(seed());
  const shared = create(branch.db, 'sale.order.template', { name: 'Everywhere', company_id: null });
  const own = create(shared.db, 'sale.order.template', { name: 'Branch only', company_id: branch.id });
  const names = () => search(own.db, 'sale.order.template').map((t) => t.name).filter((n) => ['Everywhere', 'Branch only'].includes(n)).sort();
  try {
    setActiveCompany(branch.id);
    assert.deepEqual(names(), ['Branch only', 'Everywhere']);
    setActiveCompany(1);
    assert.deepEqual(names(), ['Everywhere']);
  } finally { setActiveCompany(null); }
});

test('template products are shared or of the template company, also when forged in a sync change', () => {
  const branch = accountingCompany(seed());
  const db = write(branch.db, 'product', 6, { company_id: branch.id });
  const refused = /Template products must be shared or belong to the template company/;
  for (const field of ['line_ids', 'option_ids']) {
    for (const company_id of [1, null]) {
      assert.throws(() => create(db, 'sale.order.template', { name: 'Foreign', company_id, [field]: [{ product_id: 6, qty: 1 }] }), refused);
    }
  }
  const own = create(db, 'sale.order.template', { name: 'Own', company_id: branch.id, line_ids: [{ product_id: 6, qty: 1 }, { product_id: 1, qty: 1 }] });
  assert.throws(() => write(own.db, 'sale.order.template', own.id, { company_id: null }), refused);
  assert.throws(() => applyDiff(own.db, diffDb(own.db, forged(own.db, 'sale.order.template', own.id, { company_id: 1 })), { isAdmin: true }), refused);
});

test('a new template takes the validity and acceptance of its company, also when the company changes', () => {
  const branch = accountingCompany(seed());
  const first = write(branch.db, 'res.company', 1, { quotation_validity_days: 10 });
  const db = write(first, 'res.company', branch.id, { quotation_validity_days: 45, portal_confirmation_sign: false, portal_confirmation_pay: true, prepayment_percent: 25 });
  const settings = (r) => [r.number_of_days, r.require_signature, r.require_payment, r.prepayment_percent];

  const made = create(db, 'sale.order.template', { name: 'Default' });
  assert.equal(read(made.db, 'sale.order.template', made.id).number_of_days, 10);
  const explicit = create(db, 'sale.order.template', { name: 'Explicit', number_of_days: 5 });
  assert.equal(read(explicit.db, 'sale.order.template', explicit.id).number_of_days, 5);

  const fresh = newDefaults(db, 'sale.order.template', {}, new URLSearchParams(), null);
  assert.deepEqual(settings(fresh), [10, true, false, 0]);
  const changes = changeFormValue('sale.order.template', fresh, {}, 'company_id', branch.id, db);
  assert.deepEqual(settings({ ...fresh, ...changes }), [45, false, true, 25]);
  // A saved template keeps its own terms.
  const moved = write(made.db, 'sale.order.template', made.id, { company_id: branch.id });
  assert.deepEqual(settings(read(moved, 'sale.order.template', made.id)), [10, true, false, 0]);
});

test('a quotation with only optional products can be saved as a template', () => {
  const q = quote({ order_line: [], option_ids: [{ product_id: 6, qty: 1, price_unit: 5 }] });
  const record = read(q.db, 'sale.order', q.id);
  assert.equal(action('Save as Template').when(record, q.db), true);
  assert.equal(action('Save as Template').when({ ...record, option_ids: [] }, q.db), false);
  const saved = action('Save as Template').run(q.db, record);
  const template = read(saved.db, 'sale.order.template', read(saved.db, 'sale.order', q.id).sale_order_template_id);
  assert.deepEqual(template.option_ids.map((l) => l.product_id), [6]);
});

test('a quotation with nothing a template can keep is not saved as an empty template', () => {
  const q = quote({ order_line: [], option_ids: [{ product_id: 6, qty: 1, price_unit: 5 }] });
  const db = forged(q.db, 'product', 6, { type: 'combo' });
  assert.equal(action('Save as Template').when(read(db, 'sale.order', q.id), db), false);
  assert.throws(() => saveAsTemplate(db, q.id), /no line or option that a template can keep/);
});

test('a product on a template cannot move to a company that template cannot use', () => {
  const branch = accountingCompany(seed());
  const refused = /on a quotation template/;
  for (const [company_id, field] of [[1, 'line_ids'], [null, 'option_ids']]) {
    const t = create(branch.db, 'sale.order.template', { name: 'Held', company_id, [field]: [{ product_id: 6, qty: 1 }] });
    assert.throws(() => write(t.db, 'product', 6, { company_id: branch.id }), refused);
    assert.throws(() => applyDiff(t.db, diffDb(t.db, forged(t.db, 'product', 6, { company_id: branch.id })), { isAdmin: true }), refused);
  }
  const own = create(branch.db, 'sale.order.template', { name: 'Own', company_id: branch.id, line_ids: [{ product_id: 6, qty: 1 }] });
  const moved = write(own.db, 'product', 6, { company_id: branch.id });
  assert.equal(read(write(moved, 'product', 6, { company_id: null }), 'product', 6).company_id, null);
});
