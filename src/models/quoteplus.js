// Quotation templates, optional products, validity, online signature and prepayment.
import { create, getActiveCompany, postNote, read, search, write } from '../orm.js';
import { t } from '../i18n.js';
import { addDays, amounts, companyRoundingMethod, productLines, promptedAmount, today } from './common.js';
import { companySalesDefaults, currentCompany, interCompanyRules } from './company.js';
import { ecommerceModels } from './ecommerce.js';
import { isLiquidityJournal, partnerAccount, paymentJournal, paymentName, postEntry } from './ledger.js';
import { companyCurrencyRecord, documentCurrency, roundCurrency } from '../money.js';
import { toCompany } from './currency.js';
import { lineUnitFits } from './line-unit.js';
import { replaceTaxSnapshot, taxSnapshot } from './taxes.js';
import { stockUomId } from './uom.js';

const order = ecommerceModels['sale.order'];
const editable = (r) => ['draft', 'sent'].includes(r.state);
const expired = (r, date) => editable(r) && !!r.validity_date && r.validity_date < date;
const present = (line, r) => (r.order_line ?? []).some((l) => l.product_id === line.product_id);
const optionsFor = (r) => (r.option_ids ?? []).map((l) => ({ ...l, is_present: present(l, r) }));
const percent = (r) => {
  const value = Number(r.prepayment_percent ?? 0);
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error('Prepayment percentage must be between 0 and 100');
  return value;
};

function quotation(db, id) {
  const r = read(db, 'sale.order', id);
  if (!r) throw new Error('Quotation not found');
  if (!editable(r)) throw new Error('Only draft or sent quotations can be accepted or changed');
  if (expired(r, today()) || expired(r, r.expiry_checked_date)) throw new Error('This quotation has expired');
  return r;
}

// Confirm also drafts the inter-company purchase; a misconfigured rule must not block the sale itself,
// but it is reported on the order instead of being silently dropped.
const orderButtons = order.form.buttons.map((b) => b.label === 'Confirm' ? { ...b, run: (db, r) => {
  const res = b.run(db, r);
  try { return { ...res, db: interCompanyRules(res.db, r.id) }; } catch (e) {
    return { ...res, db: postNote(res.db, 'sale.order', r.id, `Inter-company purchase not created: ${e.message}`) };
  }
} } : b);
const confirm = (db, id) => orderButtons.find((b) => b.label === 'Confirm').run(db, read(db, 'sale.order', id)).db;
const lineFields = {
  product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
  name: { type: 'char', label: 'Description' },
  qty: { type: 'float', label: 'Quantity' },
  discount: { type: 'float', label: 'Disc.%' },
};
const displayType = { type: 'selection', label: 'Display Type', hidden: true, options: [['line_section', 'Section'], ['line_subsection', 'Subsection'], ['line_note', 'Note']] };
const templateLines = (label, extra = {}) => ({
  type: 'one2many', label,
  fields: { ...lineFields, uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit of Measure', domain: (u, line, db) => u.active !== false && lineUnitFits(db, line?.product_id, u.id) }, ...extra },
  newLine: () => ({ product_id: null, name: '', qty: 1, discount: 0 }),
  onchange: (line, key, db) => (key === 'product_id' ? { ...line, uom_id: stockUomId(db, read(db, 'product', line.product_id)) } : line),
});
// The company whose quotation settings a record being created takes.
const settingsFor = (db, vals) => companySalesDefaults(db, vals?.company_id ?? getActiveCompany() ?? currentCompany(db));
const acceptance = ({ require_signature, require_payment, prepayment_percent }) => ({ require_signature, require_payment, prepayment_percent });
const validUntil = (days) => (days > 0 ? addDays(today(), days) : null);
const templateSettings = (db, vals) => {
  const settings = settingsFor(db, vals);
  return { ...acceptance(settings), number_of_days: settings.validity_days };
};
// A template's products must be usable by every company that can use the template.
function templateProductError(db, before, r) {
  const key = (x) => JSON.stringify([x.company_id ?? null, x.line_ids, x.option_ids]);
  if (before && key(before) === key(r)) return null;
  const foreign = [...(r.line_ids ?? []), ...(r.option_ids ?? [])].some((l) => {
    const company = read(db, 'product', l.product_id)?.company_id;
    return company && company !== r.company_id;
  });
  return foreign ? 'Template products must be shared or belong to the template company' : null;
}
// A template without a company serves every company.
const sameCompany = (template, r) => !template.company_id || template.company_id === (r?.company_id ?? 1);
const acceptanceFields = {
  require_signature: { type: 'boolean', label: 'Online Signature' },
  require_payment: { type: 'boolean', label: 'Online Payment' },
  prepayment_percent: { type: 'float', label: 'Prepayment %' },
};

/** What a template puts on a quotation: lines and options priced for the customer, terms, acceptance and expiry. */
function templateValues(db, r, templateId) {
  const template = read(db, 'sale.order.template', templateId);
  if (!template || template.active === false) throw new Error('Select an active quotation template');
  if (!sameCompany(template, r)) throw new Error('This quotation template belongs to another company');
  const days = Number(template.number_of_days ?? 30);
  if (!Number.isInteger(days) || days < 0) throw new Error('Validity must be a non-negative number of days');
  percent(template);
  const partner = read(db, 'res.partner', r.partner_id);
  // The quotation's own pricelist prices the lines; the customer's only fills a quotation that never had one.
  const pricedOrder = { ...r, pricelist_id: r.pricelist_id === undefined ? partner?.pricelist_id ?? null : r.pricelist_id };
  const price = (field, { uom_id, display_type, ...l }) => {
    // A section or note carries only its text.
    if (display_type) return { display_type, name: l.name ?? '', product_id: null, qty: 0, price_unit: 0, discount: 0, tax_ids: [], ...replaceTaxSnapshot(taxSnapshot(null)) };
    const p = read(db, 'product', l.product_id);
    if (!p) throw new Error('Select an existing product on every template line');
    const priced = field.onchange({ ...l, name: l.name || p.name, qty: l.qty ?? 1, discount: l.discount ?? 0 }, 'product_id', db, pricedOrder);
    // Choosing the product starts from its own unit; a template unit then converts the price.
    return uom_id && lineUnitFits(db, l.product_id, uom_id) ? field.onchange({ ...priced, uom_id }, 'uom_id', db, pricedOrder) : priced;
  };
  const order_line = (template.line_ids ?? []).map((l) => price(order.fields.order_line, l));
  const optionLines = productLines('Optional Products', 'list_price');
  return {
    pricelist_id: pricedOrder.pricelist_id,
    order_line, option_ids: optionsFor({ order_line, option_ids: (template.option_ids ?? []).map((l) => price(optionLines, l)) }),
    // A template without terms or validity keeps what the quotation has.
    ...(String(template.note ?? '').trim() ? { note: template.note } : {}),
    require_signature: !!template.require_signature, require_payment: !!template.require_payment,
    prepayment_percent: percent(template), ...(days > 0 ? { validity_date: addDays(today(), days) } : {}),
    signed_by: '', signed_on: null, signature: '', expiry_checked_date: null, expiry_notified_for: null,
  };
}

/** Replace quotation lines and options with a template priced for the customer. */
export function applyTemplate(db, orderId, templateId) {
  const values = templateValues(db, quotation(db, orderId), templateId);
  return write(db, 'sale.order', orderId, { sale_order_template_id: templateId, ...values });
}

// Everything choosing a template can set on a quotation.
const TEMPLATE_SETS = ['pricelist_id', 'order_line', 'option_ids', 'note', 'require_signature', 'require_payment', 'prepayment_percent', 'validity_date', 'signed_by', 'signed_on', 'signature', 'expiry_checked_date', 'expiry_notified_for'];

// What a template can take from a quotation: down payments, combo items, re-invoiced expenses and reward discounts
// belong to that order only.
function templateContent(db, r) {
  const reusable = (l) => !l.down_payment_key && !l.is_downpayment && !l.combo_parent_key && !l.expense_id
    && (l.display_type || !['combo', undefined].includes(read(db, 'product', l.product_id)?.type));
  return { lines: (r.order_line ?? []).filter(reusable), options: (r.option_ids ?? []).filter(reusable) };
}
const hasTemplateContent = (db, r) => Object.values(templateContent(db, r)).some((kept) => kept.length);

/** Make a reusable template from a quotation and link the quotation to it, leaving its own values alone. */
export function saveAsTemplate(db, orderId) {
  const r = read(db, 'sale.order', orderId);
  if (!r || !editable(r)) throw new Error('Only draft or sent quotations can be saved as a template');
  if (!hasTemplateContent(db, r)) throw new Error('This quotation has no line or option that a template can keep');
  const { lines, options } = templateContent(db, r);
  const toLine = (l) => ({ product_id: l.product_id, uom_id: l.uom_id ?? null, name: l.name ?? '', qty: l.qty, discount: l.discount ?? 0 });
  const made = create(db, 'sale.order.template', {
    name: `${t('Template from')} ${r.name}`, company_id: r.company_id ?? 1, number_of_days: 0, note: r.note ?? '',
    line_ids: lines.map((l) => (l.display_type ? { display_type: l.display_type, name: l.name ?? '' } : toLine(l))),
    option_ids: options.map(toLine),
    require_signature: !!r.require_signature, require_payment: !!r.require_payment, prepayment_percent: percent(r),
  });
  // Writing a new template id reloads it, except for the values named in the same write.
  const stored = made.db.records['sale.order'].find((o) => o.id === orderId);
  return { id: made.id, db: write(made.db, 'sale.order', orderId, { sale_order_template_id: made.id, ...Object.fromEntries(TEMPLATE_SETS.map((k) => [k, stored[k]])) }) };
}

/** Add an optional product once, preserving its quoted price and discount. */
export function addOption(db, orderId, optionIndex) {
  const r = quotation(db, orderId);
  if (!Number.isInteger(optionIndex) || !r.option_ids?.[optionIndex]) throw new Error('Select a valid optional product index (starting at 0)');
  const option = r.option_ids[optionIndex];
  if (present(option, r)) return db;
  if (!read(db, 'product', option.product_id)) throw new Error('Select an existing optional product');
  const { is_present, ...line } = option;
  const next = { ...r, order_line: [...(r.order_line ?? []), line] };
  return write(db, 'sale.order', orderId, { order_line: next.order_line, option_ids: optionsFor(next) });
}

/** Record acceptance and use the existing confirmation workflow when no payment is required. */
export function signQuote(db, orderId, { name, signature, date = today() } = {}) {
  const r = quotation(db, orderId);
  if (typeof name !== 'string' || !name.trim()) throw new Error('Enter the signer name');
  if (typeof signature !== 'string' || !signature.trim()) throw new Error('Enter a signature');
  const next = write(db, 'sale.order', orderId, { signed_by: name.trim(), signed_on: date, signature: signature.trim() });
  // Odoo _has_to_be_paid: a prepayment already covered, or of nothing, does not hold the order back.
  return r.require_payment && prepaymentAmount(r, db) > (Number(r.amount_paid) || 0) ? next : confirm(next, orderId);
}

/** Amount due upfront in document currency; required zero percent means full payment. */
export function prepaymentAmount(order, db = null) {
  const p = percent(order);
  const currency = documentCurrency(db, order);
  // Rounded as the order's own total (company tax rounding method), so 100% never exceeds it.
  const total = order.order_line ? amounts(order.order_line, currency, { roundingMethod: companyRoundingMethod(db, order.company_id) }).total : Number(order.amount_total ?? 0);
  return roundCurrency(total * (order.require_payment && p === 0 ? 100 : p) / 100, currency);
}

/** Book a quotation-specific customer credit and confirm through the existing sales workflow. */
export function payQuote(db, orderId, amount, { date = today(), journal } = {}) {
  const r = quotation(db, orderId);
  const input = Number(amount);
  const currency = documentCurrency(db, r);
  const value = roundCurrency(input, currency);
  const due = prepaymentAmount(r, db);
  if (!Number.isFinite(input) || value <= 0) throw new Error('The payment amount must be positive and finite');
  if (value < due) throw new Error(`The payment must cover the prepayment amount (${due})`);
  const companyId = r.company_id ?? 1;
  const companyValue = toCompany(db, currency?.id, value, date, companyId);
  if (!(companyValue > 0)) throw new Error('The payment amount is too small in company currency');
  const foreign = currency?.id && currency.id !== companyCurrencyRecord(db, companyId)?.id;
  if (!read(db, 'res.partner', r.partner_id)) throw new Error('Set the customer before registering payment');
  // A journal code is looked up in the order's company first: every company may have its own 'BNK1'.
  const coded = typeof journal === 'string' ? search(db, 'account.journal').filter((j) => j.code === journal) : [];
  const journalId = typeof journal === 'string' ? (coded.find((j) => j.company_id === companyId) ?? coded.find((j) => !j.company_id))?.id : journal;
  if (journal != null && (!journalId || !isLiquidityJournal(read(db, 'account.journal', journalId)))) throw new Error('Select a bank or cash journal');
  const via = paymentJournal(db, journalId, companyId);
  const journalRecord = read(db, 'account.journal', via.id);
  const counterpart = partnerAccount(db, r.partner_id, companyId, 'receivable');
  const booked = postEntry(db, { journal: via.code, journal_id: via.id, date, ref: `Prepayment ${r.name}`, company: companyId, lines: [
    { account_id: via.accountId, debit: companyValue, partner_id: r.partner_id, ...(foreign ? { currency_id: currency.id, amount_currency: value } : {}) },
    { account_id: counterpart, credit: companyValue, partner_id: r.partner_id, ...(foreign ? { currency_id: currency.id, amount_currency: -value } : {}) },
  ] });
  const moveName = read(booked.db, 'account.move', booked.id).name;
  const name = paymentName(booked.db, journalRecord, date, moveName);
  const payment = create(booked.db, 'account.payment', {
    name, state: 'posted', partner_type: 'customer', payment_type: 'inbound', partner_id: r.partner_id,
    sale_id: orderId, currency_id: currency?.id ?? null, amount: value, unapplied: value, date, journal_id: via.id,
    memo: `Prepayment ${r.name}`, move_id: booked.id, company_id: r.company_id ?? 1,
  });
  return confirm(postNote(payment.db, 'sale.order', orderId, `Prepayment ${name}: ${value}`), orderId);
}

/** Mark expired quotations for a scheduler date and post one note per validity deadline. */
export function expireQuotes(db, date = today()) {
  return search(db, 'sale.order').filter((r) => expired(r, date)).reduce((next, r) => {
    const marked = write(next, 'sale.order', r.id, { expiry_checked_date: date });
    if (r.expiry_notified_for === r.validity_date) return marked;
    return postNote(write(marked, 'sale.order', r.id, { expiry_notified_for: r.validity_date }), 'sale.order', r.id, `Quotation expired on ${r.validity_date}`);
  }, db);
}

export const quotePlusModels = {
  'sale.order.template': {
    label: 'Quotation Templates',
    fields: {
      name: { type: 'char', label: 'Template Name', required: true },
      number_of_days: { type: 'integer', label: 'Validity (days)' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
      line_ids: templateLines('Lines', { display_type: displayType }), option_ids: templateLines('Optional Products'),
      note: { type: 'text', label: 'Terms and Conditions' },
      ...acceptanceFields,
      mail_template: { type: 'text', label: 'Confirmation Email' },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ number_of_days: 30, line_ids: [], option_ids: [], active: true, require_signature: false, require_payment: false, prepayment_percent: 0 }),
    createDefaults: templateSettings,
    // A new template that changes company takes that company's settings.
    onchange: (r, key, db) => (key === 'company_id' && r.id == null ? templateSettings(db, r) : {}),
    guard: (db, before, r) => !Number.isInteger(Number(r.number_of_days)) || Number(r.number_of_days) < 0 ? 'Validity must be a non-negative number of days'
      : !Number.isFinite(Number(r.prepayment_percent)) || Number(r.prepayment_percent) < 0 || Number(r.prepayment_percent) > 100 ? 'Prepayment percentage must be between 0 and 100' : templateProductError(db, before, r),
    list: ['name', 'number_of_days', 'require_signature', 'require_payment', 'company_id', 'active'],
    kanban: { title: 'name', lines: ['number_of_days'] },
    form: {
      title: 'name', groups: [['number_of_days', 'company_id', 'active'], ['require_signature', 'require_payment', 'prepayment_percent']],
      tabs: [{ label: 'Lines', fields: ['line_ids'] }, { label: 'Optional Products', fields: ['option_ids'] }, { label: 'Terms', fields: ['note', 'mail_template'] }], chatter: true,
    },
  },
  'sale.order': {
    ...order,
    fields: {
      ...order.fields,
      sale_order_template_id: { type: 'many2one', relation: 'sale.order.template', label: 'Quotation Template', domain: (x, r) => x.active !== false && sameCompany(x, r) },
      order_line: { ...order.fields.order_line, fields: { ...order.fields.order_line.fields, display_type: displayType } },
      // A copy starts with a fresh expiry date and without the customer's acceptance (Odoo copy=False).
      validity_date: { ...order.fields.validity_date, copy: false },
      option_ids: {
        ...productLines('Optional Products', 'list_price'),
        fields: {
          ...productLines('Optional Products', 'list_price').fields, ...lineFields,
          // Part of the tax snapshot pricing writes; carried onto the order line when the option is added.
          invoice_legal_notes: { type: 'text', label: 'Legal Notes', hidden: true },
          is_present: { type: 'boolean', label: 'Added to Order', readonly: true, compute: (l, r) => r ? present(l, r) : !!l.is_present },
        },
      },
      ...acceptanceFields,
      signed_by: { type: 'char', label: 'Signed By', readonly: true, copy: false },
      signed_on: { type: 'date', label: 'Signed On', readonly: true, copy: false },
      signature: { type: 'text', label: 'Signature', copy: false },
      is_expired: { type: 'boolean', label: 'Expired', compute: (r) => expired(r, r.expiry_checked_date > today() ? r.expiry_checked_date : today()) },
    },
    defaults: (id) => ({ ...order.defaults(id), option_ids: [], require_signature: false, require_payment: false, prepayment_percent: 0 }),
    // A new quotation takes its company's settings; web shop and marketplace orders are not signed or prepaid online.
    createDefaults: (db, vals) => {
      const settings = settingsFor(db, vals);
      return {
        ...order.createDefaults?.(db, vals), validity_date: validUntil(settings.validity_days),
        ...(!vals?.source || vals.source === 'backend' ? acceptance(settings) : {}),
      };
    },
    guard: (db, before, r, ctx) => {
      const error = order.guard?.(db, before, r, ctx) ?? (!Number.isFinite(Number(r.prepayment_percent ?? 0)) || Number(r.prepayment_percent ?? 0) < 0 || Number(r.prepayment_percent ?? 0) > 100 ? 'Prepayment percentage must be between 0 and 100' : null);
      if (error) return error;
      if (before && before.sale_order_template_id === r.sale_order_template_id && before.company_id === r.company_id) return null;
      const template = r.sale_order_template_id && read(db, 'sale.order.template', r.sale_order_template_id);
      return template && !sameCompany(template, r) ? 'This quotation template belongs to another company' : null;
    },
    onchange: (r, key, db, ctx) => {
      // Choosing a template loads it, as in Odoo.
      if (key === 'sale_order_template_id') {
        return r.sale_order_template_id && editable(r) && ctx?.previous?.sale_order_template_id !== r.sale_order_template_id
          ? templateValues(db, r, r.sale_order_template_id) : {};
      }
      const values = order.onchange?.(r, key, db) ?? {};
      // Another company brings its own quotation settings to a quotation without a template.
      if (key === 'company_id' && editable(r) && !r.sale_order_template_id && ctx?.previous && ctx.previous.company_id !== r.company_id) {
        const settings = companySalesDefaults(db, r.company_id);
        Object.assign(values, acceptance(settings), { validity_date: validUntil(settings.validity_days) });
      }
      // Optional products follow the same customer, company and fiscal position taxes as the order lines.
      const taxed = ['partner_id', 'company_id', 'fiscal_position_id'].includes(key) && r.option_ids?.length
        ? order.onchange({ ...r, order_line: r.option_ids }, key, db)?.order_line : undefined;
      if (taxed || ['order_line', 'option_ids'].includes(key)) values.option_ids = optionsFor({ order_line: values.order_line ?? r.order_line, option_ids: taxed ?? r.option_ids });
      return values;
    },
    form: {
      ...order.form,
      groups: [...order.form.groups, ['sale_order_template_id', 'is_expired', 'require_signature', 'require_payment', 'prepayment_percent']],
      tabs: [...order.form.tabs, { label: 'Optional Products', fields: ['option_ids'] }, { label: 'Signature', fields: ['signed_by', 'signed_on', 'signature'] }],
      buttons: [...orderButtons,
        // Inputs come from in-app dialogs (wizard) instead of prompt(); run() receives the entered values.
        { label: 'Apply Template', when: editable,
          wizard: (db, r) => ({ title: 'Apply Template', fields: [
            ...(r.order_line?.length || r.option_ids?.length ? [{ name: 'warning', type: 'alerts', default: [{ code: 'replace', message: 'The template replaces the quotation lines and optional products.' }] }] : []),
            { name: 'template_id', type: 'many2one', relation: 'sale.order.template', label: 'Quotation Template', required: true, default: r.sale_order_template_id ?? null, domain: (x) => x.active !== false && sameCompany(x, r) },
          ] }),
          run: (db, r, v = {}) => {
            const id = v.template_id ?? r.sale_order_template_id;
            if (!id) throw new Error('Choose a quotation template');
            return { db: applyTemplate(db, r.id, Number(id)) };
          } },
        { label: 'Save as Template', when: (r, db) => editable(r) && Boolean(db) && hasTemplateContent(db, r),
          run: (db, r) => {
            const saved = saveAsTemplate(db, r.id);
            return { db: saved.db, go: `#/sales/quote-templates/${saved.id}` };
          } },
        { label: 'Add Option', when: editable,
          wizard: (db, r) => ({ title: 'Add Option', fields: [
            { name: 'index', type: 'selection', label: 'Optional Product', required: true,
              options: (r.option_ids ?? []).map((o, i) => [String(i), read(db, 'product', o.product_id)?.name ?? `#${i + 1}`]) },
          ] }),
          run: (db, r, v = {}) => {
            if (v.index == null || v.index === '') throw new Error('Choose an optional product');
            return { db: addOption(db, r.id, Number(v.index)) };
          } },
        { label: 'Sign', server: '/api/op/sale.sign', when: editable,
          wizard: (db, r) => ({ title: 'Sign', fields: [
            { name: 'name', type: 'char', label: 'Signer Name', required: true },
            ...(r.signature ? [] : [{ name: 'signature', type: 'char', label: 'Signature', required: true }]),
          ] }),
          run: (db, r, v = {}) => ({ db: signQuote(db, r.id, { name: v.name, signature: r.signature || v.signature }) }) },
        { label: 'Register Prepayment', app: 'accounting', server: '/api/op/sale.prepay', prompt: 'Prepayment amount', promptDefault: (r) => String(prepaymentAmount(r)), when: (r) => editable(r) && r.require_payment,
          wizard: (db, r) => ({ title: 'Register Prepayment', fields: [
            { name: 'amount', type: 'char', label: 'Amount', required: true, default: String(prepaymentAmount(r, db)) },
          ] }),
          run: (db, r, v = {}) => {
            const amount = promptedAmount(v.amount);
            if (amount == null) throw new Error('Enter the prepayment amount');
            // By hand only: the customer's own online payment goes through payQuote without this cap.
            const currency = documentCurrency(db, r);
            if (roundCurrency(amount, currency) > amounts(r.order_line ?? [], currency).total) throw new Error('The prepayment cannot be above the order total');
            return { db: payQuote(db, r.id, amount) };
          } },
      ],
    },
  },
};
