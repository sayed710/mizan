import { read } from '../orm.js';
import { priceFor } from './pricelist.js';
import { convert, convertPrice, productLineUomId, uomForLegacy } from './uom.js';
import { computeLineTaxes, lineUntaxed, mapTax, productTax, replaceTaxSnapshot, taxLabel, taxRepartitionLine, taxBreakdown, taxRowsFactor, taxSnapshot, validateTaxCompany } from './taxes.js';
import { cashRound, documentCurrency, roundCurrency } from '../money.js';
import { mixedDiscountFactor } from './terms.js';
import { invoiceTaxGroups } from './ledger.js';

/** Odoo's picking_policy / move_type. */
export const SHIPPING_POLICIES = [['direct', 'As soon as possible, with back orders'], ['one', 'When all products are ready']];
/** Odoo res.company stock_confirmation_type: how a done delivery is confirmed by text (stock_sms adds SMS). */
export const STOCK_CONFIRMATION_TYPES = [['sms', 'SMS']];

/** Landed cost split methods; keys stay fixed for stored records and 'value' displays as By Current Cost. */
export const LANDED_SPLIT_METHODS = [
  ['quantity', 'By Quantity'],
  ['equal', 'Equal'],
  ['value', 'By Current Cost'],
  ['weight', 'By Weight'],
  ['volume', 'By Volume'],
];

/** Record ids inside a line's tax repartition snapshot rows, so id remaps follow them. */
const REPARTITION_REFS = { account_id: 'account.account', tag_ids: 'account.account.tag' };

/** Resolve the top-level commercial partner id for `partnerId` by walking `parent_id`, guarding cycles. */
export function commercialPartnerId(db, partnerId) {
  let partner = read(db, 'res.partner', partnerId);
  if (!partner) return null;
  const seen = new Set();
  while (partner?.parent_id) {
    if (seen.has(partner.id)) return null;
    seen.add(partner.id);
    const parent = read(db, 'res.partner', partner.parent_id);
    if (!parent) break;
    partner = parent;
  }
  return partner?.id ?? null;
}

/** Compare explicit partner hierarchies at their commercial parent; contacts without a parent match only themselves. */
export function sameCommercialPartner(db, leftId, rightId) {
  const left = commercialPartnerId(db, leftId);
  return left != null && left === commercialPartnerId(db, rightId);
}

/** Check whether `partner` carries a tag matching `tagName` (case-insensitive, resolving `res.partner.category` ids). */
export function partnerHasTag(db, partner, tagName) {
  const target = String(tagName ?? '').trim().toLowerCase();
  if (!target) return true;
  return (partner?.tag_ids ?? []).some((entry) => {
    const id = typeof entry === 'object' && entry !== null ? entry.id : entry;
    const cat = id != null ? read(db, 'res.partner.category', id) : null;
    const name = cat ? cat.name : (typeof entry === 'object' && entry !== null ? entry.name : typeof entry === 'string' ? entry : '');
    return String(name ?? '').trim().toLowerCase() === target;
  });
}

// Field/line helpers shared by order-like models (sales, purchase, invoices).

/** Local calendar date as YYYY-MM-DD (not UTC, so "today" matches the user's wall clock). */
export const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Calendar day (YYYY-MM-DD) of a date, or of a datetime in the viewer's timezone (the day the forms show). */
export const dayOf = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? s : isoDate(new Date(s)));
/** Move a date, or a datetime keeping its time of day, by whole calendar days. */
export const shiftDay = (s, n) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return addDays(s, n);
  const d = new Date(s);
  d.setDate(d.getDate() + n);
  return d.toISOString();
};
/** The input has minute precision: keep the stored seconds when the minute is unchanged or only re-typed. */
export const pickedInstant = (input, old) => {
  if (!input) return null;
  const next = new Date(input);
  if (!Number.isFinite(next.getTime())) return null;
  if (old) {
    const prev = new Date(old);
    if (Number.isFinite(prev.getTime())) next.setSeconds(prev.getSeconds(), prev.getMilliseconds());
  }
  return next.toISOString();
};
export const today = () => isoDate(new Date());
export const addDays = (date, n) => {
  const d = new Date(date + 'T00:00');
  d.setDate(d.getDate() + n);
  return isoDate(d);
};
/** Number of calendar days in the given 1-based month of `year`. */
export const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
/** Shift a YYYY-MM-DD date by `days` using UTC calendar math. */
export const addUtcDays = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
export const validDate = (date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
  && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
/** Shift a YYYY-MM-DD date by `months`, preserving month-end dates and clamping shorter target months. */
export function shiftMonth(date, months) {
  if (!validDate(date)) return date;
  const source = new Date(`${date}T00:00:00Z`);
  const target = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth() + months, 1));
  const end = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  const sourceEnd = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(source.getUTCDate() === sourceEnd ? end : Math.min(source.getUTCDate(), end));
  return target.toISOString().slice(0, 10);
}
export const pad = (n, size = 5) => String(n).padStart(size, '0');

/** Line subtotal before tax, after the line discount (%); a price-included tax is taken out. */
export const subtotal = lineUntaxed;

/**
 * A number typed by a person: Arabic-Indic digits, the Arabic decimal and thousands separators, spaces and
 * well-formed thousands commas are accepted. NaN for anything else (a lone "1,5" is ambiguous, so it is refused).
 */
export function parseAmount(text) {
  if (text == null) return NaN;
  const s = String(text).trim()
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .replace(/\u066B/g, '.').replace(/\u066C/g, ',').replace(/\u2212/g, '-')
    .replace(/[\s\u00A0\u200E\u200F\u2066-\u2069]/g, '');
  if (s.includes(',') && !/^[-+]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) return NaN;
  const plain = s.replace(/,/g, '');
  const amount = /^[-+]?(\d+\.?\d*|\.\d+)$/.test(plain) ? Number(plain) : NaN;
  return Number.isFinite(amount) ? amount : NaN;
}

/** Amount answered in a prompt: null when cancelled or left empty, otherwise a positive number or an error. */
export function promptedAmount(input) {
  if (input == null || String(input).trim() === '') return null;
  const amount = parseAmount(input);
  if (!(amount > 0)) throw new Error(`"${input}" is not a valid amount`);
  return amount;
}

/** Company tax rounding method ('round_per_line' | 'round_globally' | null). */
export const companyRoundingMethod = (db, companyId) => (db ? read(db, 'res.company', companyId ?? 1)?.tax_calculation_rounding_method ?? null : null);

/** @returns {{untaxed:number, tax:number, total:number}} */
export function amounts(lines = [], currency = null, { roundingMethod = null, side = 'invoice' } = {}) {
  const rounded = (n) => roundCurrency(n, currency);
  let untaxed = 0;
  let lineTaxSum = 0;
  const byTax = new Map();
  for (const l of lines ?? []) {
    const c = computeLineTaxes(l, { currency, roundingMethod, side });
    untaxed += c.untaxed;
    lineTaxSum += c.tax;
    for (const t of c.taxes) {
      const repart = taxRepartitionLine(t, side);
      const tags = [...(repart?.tag_ids ?? [])].sort((a, b) => a - b).join(',');
      const key = `${repart?.account_id ?? ''}|${t.tax_id ?? ''}|${taxLabel(t)}|${tags}`;
      byTax.set(key, (byTax.get(key) ?? 0) + t.amount * taxRowsFactor(t, side));
    }
  }
  const finalUntaxed = rounded(untaxed);
  const finalTax = roundingMethod === 'round_globally'
    ? rounded([...byTax.values()].reduce((s, v) => s + rounded(v), 0))
    : rounded(lineTaxSum);
  return { untaxed: finalUntaxed, tax: finalTax, total: rounded(finalUntaxed + finalTax) };
}

/** Tax amount of an invoice/bill, applying mixed early-payment discount factor and cash rounding tax adjustment when present. */
export function invoiceTaxAmount(r, db, roundingMethod = companyRoundingMethod(db, r?.company_id)) {
  let docCurr;
  try {
    docCurr = documentCurrency(db, r);
  } catch (err) {
    if (/configure.*currency/i.test(err?.message)) return null;
    throw err;
  }
  const side = ['out_refund', 'in_refund'].includes(r.move_type) ? 'refund' : 'invoice';
  const term = db && r.invoice_payment_term_id && read(db, 'account.payment.term', r.invoice_payment_term_id);
  const baseTax = mixedDiscountFactor(term) !== 1
    ? roundCurrency(invoiceTaxGroups(db, r, roundingMethod).reduce((s, g) => s + g.document_amount, 0), docCurr)
    : roundCurrency(amounts(r.invoice_line_ids, docCurr, { roundingMethod, side }).tax, docCurr);
  const rounding = db && r.invoice_cash_rounding_id ? read(db, 'account.cash.rounding', r.invoice_cash_rounding_id) : null;
  if (rounding && rounding.strategy === 'biggest_tax' && baseTax !== 0) {
    const rawTotal = mixedDiscountFactor(term) !== 1
      ? roundCurrency(amounts(r.invoice_line_ids, docCurr, { roundingMethod, side }).untaxed + baseTax, docCurr)
      : amounts(r.invoice_line_ids, docCurr, { roundingMethod, side }).total;
    const roundedTotal = roundCurrency(cashRound(rawTotal, rounding.rounding, rounding.rounding_method), docCurr);
    const diff = roundCurrency(roundedTotal - rawTotal, docCurr);
    return roundCurrency(baseTax + diff, docCurr);
  }
  return baseTax;
}

/** The cash rounding a document applies: like Odoo, a biggest-tax method does nothing when there is no tax to adjust. */
export const appliedCashRounding = (rounding, hasTax) => (rounding && !(rounding.strategy === 'biggest_tax' && !hasTax) ? rounding : null);

// Legacy lines without display_type predated custom base-line labels (base lines were always 'Sales'/'Purchases'), so the old name rule is exact for them.
export function isDocumentNumberLine(line, moveName) {
  return Boolean(line) && (line.display_type === 'payment_term' || (line.display_type == null && moveName != null && line.name === moveName));
}

export function isCashRoundingLine(line) {
  return Boolean(line) && (line.display_type === 'rounding' || (line.display_type == null && line.name === 'Cash Rounding'));
}

/** Total of an account.move (invoice, bill, refund, or manual entry). */
export function total(r, db) {
  if (r.move_type === 'entry') return (r.line_ids ?? []).reduce((s, l) => s + (Number(l.debit) || 0), 0);
  let docCurr;
  try {
    docCurr = documentCurrency(db, r);
  } catch (err) {
    if (/configure.*currency/i.test(err?.message)) return null;
    throw err;
  }
  const term = db && r.invoice_payment_term_id && read(db, 'account.payment.term', r.invoice_payment_term_id);
  const mixed = mixedDiscountFactor(term) !== 1;
  const roundingMethod = companyRoundingMethod(db, r?.company_id);
  const side = ['out_refund', 'in_refund'].includes(r.move_type) ? 'refund' : 'invoice';
  const base = !db && r.amount_total != null
    ? r.amount_total
    : mixed
      ? roundCurrency(amounts(r.invoice_line_ids, docCurr, { roundingMethod, side }).untaxed + invoiceTaxAmount(r, db, roundingMethod), docCurr)
      : amounts(r.invoice_line_ids, docCurr, { roundingMethod, side }).total;
  if (r.invoice_cash_rounding_id && r.state === 'posted') {
    const counterpartType = ['in_invoice', 'in_refund', 'in_receipt'].includes(r.move_type) ? 'liability_payable' : 'asset_receivable';
    const ptLines = (r.line_ids ?? []).filter((l) => isDocumentNumberLine(l, r.name));
    const main = ptLines.length
      ? ptLines
      : (db ? (r.line_ids ?? []).filter((l) => read(db, 'account.account', l.account_id)?.account_type === counterpartType) : []);
    if (main.length) return main.some((l) => l.currency_id) ? Math.abs(main.reduce((sum, l) => sum + (Number(l.amount_currency) || 0), 0)) : Math.abs(main.reduce((sum, l) => sum + (Number(l.debit) || 0) + (Number(l.credit) || 0), 0)) || base;
  }
  const selected = db && r.invoice_cash_rounding_id ? read(db, 'account.cash.rounding', r.invoice_cash_rounding_id) : null;
  const hasTax = selected?.strategy === 'biggest_tax' && (mixed
    ? roundCurrency(invoiceTaxGroups(db, r, roundingMethod).reduce((s, g) => s + g.document_amount, 0), docCurr) !== 0
    : amounts(r.invoice_line_ids, docCurr, { roundingMethod, side }).tax !== 0);
  const rounding = appliedCashRounding(selected, hasTax);
  if (rounding) return roundCurrency(cashRound(base, rounding.rounding, rounding.rounding_method), docCurr);
  return base;
}

/** A line's tax_ids always lists its taxes: a lone tax_id is carried into tax_ids, and tax_id stays the first tax. */
export const withTaxIds = (line) => {
  if (!line) return line;
  const ids = line.tax_ids ?? [];
  if (ids.length) return line.tax_id === ids[0] ? line : { ...line, tax_id: ids[0] };
  return line.tax_id != null ? { ...line, tax_ids: [line.tax_id] } : line;
};

/** One2many product lines; `priceField` is the product field copied into the unit price on product change. */
const rawProductLines = (label, priceField, extraFields = {}) => ({
  type: 'one2many',
  label,
  fields: {
    product_id: { type: 'many2one', relation: 'product', label: 'Product' },
    uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit of Measure' },
    // Set when the stock unit was filled in for a line that came without one: its quantity is never rounded to the unit step.
    uom_implicit: { type: 'boolean', label: 'Stock Unit Filled In', hidden: true },
    qty: { type: 'float', label: 'Quantity' },
    price_unit: { type: 'monetary', label: 'Unit Price' },
    discount: { type: 'float', label: 'Disc.%' },
    tax_id: { type: 'many2one', relation: 'account.tax', label: 'Taxes', hidden: true },
    tax_source_id: { type: 'many2one', relation: 'account.tax', label: 'Taxes', hidden: true },
    // Lines saved before tax_ids was editable carry only tax_id; show (and extend) that tax.
    tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Taxes', widget: 'many2many_tags', valueFallback: (l) => (l.tax_id != null ? [l.tax_id] : []) },
    tax: { type: 'float', label: 'Tax %', readonly: true },
    // Snapshot of the chosen tax, so totals and postings never need the tax record.
    tax_type: { type: 'char', label: 'Tax Computation', hidden: true },
    tax_include: { type: 'boolean', label: 'Included in Price', hidden: true },
    tax_include_base_amount: { type: 'boolean', label: 'Affect Base of Subsequent Taxes', hidden: true },
    tax_is_base_affected: { type: 'boolean', label: 'Base Affected by Previous Taxes', hidden: true },
    tax_sequence: { type: 'integer', label: 'Tax Sequence', hidden: true },
    tax_breakdown: { type: 'json', label: 'Tax Breakdown', hidden: true },
    tax_cash_basis: { type: 'boolean', label: 'Cash Basis', hidden: true },
    tax_is_withholding: { type: 'boolean', label: 'Withholding Tax', hidden: true },
    invoice_repartition_line_ids: { type: 'json', label: 'Distribution for Invoices', hidden: true, refs: REPARTITION_REFS },
    refund_repartition_line_ids: { type: 'json', label: 'Distribution for Refunds', hidden: true, refs: REPARTITION_REFS },
    tax_name: { type: 'char', label: 'Tax Name', hidden: true },
    tax_invoice_label: { type: 'char', label: 'Tax Invoice Label', hidden: true },
    tax_uae_category: { type: 'char', label: 'UAE Tax Category', hidden: true },
    tax_eta_type: { type: 'char', label: 'ETA Tax Type', hidden: true },
    tax_eta_subtype: { type: 'char', label: 'ETA Tax Subtype', hidden: true },
    tax_group_id: { type: 'many2one', relation: 'account.tax.group', label: 'Tax Group', hidden: true },
    analytic_account_id: { type: 'many2one', relation: 'account.analytic.account', label: 'Analytic' },
    analytic_distribution: { type: 'distribution', label: 'Analytic Distribution', hidden: true },
    ...extraFields,
  },
  newLine: (record, db) => {
    const isCost = priceField === 'cost';
    const isPurch = record ? ['in_invoice', 'in_refund'].includes(record.move_type) || isCost : isCost;
    const companyId = record?.company_id ?? 1;
    const company = db ? read(db, 'res.company', companyId) : null;
    const taxId = company ? (isPurch ? company.account_purchase_tax_id : company.account_sale_tax_id) : null;
    const mapped = db && taxId ? mapTax(db, record?.fiscal_position_id, taxId) : [];
    const remapped = mapped.length !== 1 || mapped[0] !== taxId;
    const tax = db && mapped[0] ? read(db, 'account.tax', mapped[0]) : null;
    const snap = tax ? taxSnapshot(tax, db, remapped ? null : record?.fiscal_position_id, record?.company_id) : taxSnapshot(null);
    const multi = mapped.length > 1 ? { tax_ids: mapped, tax_breakdown: taxBreakdown(db, mapped, null, record?.company_id) } : {};
    return withTaxIds({ product_id: null, qty: 1, price_unit: 0, discount: 0, ...snap, ...multi });
  },
  // Product or quantity change re-prices the line; the parent record's pricelist (if any) applies.
  // The product's tax goes through the record's fiscal position; picking a tax by hand applies it as is.
  onchange: (line, key, db, record) => {
    if (key === 'tax_id') {
      validateTaxCompany(db, [line.tax_id], record?.company_id);
      return { ...line, ...replaceTaxSnapshot(taxSnapshot(read(db, 'account.tax', line.tax_id), db, null, record?.company_id)), tax_source_id: null, tax_ids: [] };
    }
    if (key === 'tax_ids') {
      const ids = line.tax_ids ?? [];
      validateTaxCompany(db, ids, record?.company_id);
      // tax_id stays the first selected tax; the breakdown carries every selected tax for the computations.
      return { ...line, ...replaceTaxSnapshot(taxSnapshot(read(db, 'account.tax', ids[0]) ?? null, db, null, record?.company_id)), tax_source_id: null, tax_breakdown: taxBreakdown(db, ids, null, record?.company_id) };
    }
    if (!['product_id', 'uom_id'].includes(key) && !(key === 'qty' && record?.pricelist_id)) return line;
    const product = read(db, 'product', line.product_id);
    const stock = product?.uom_id ?? uomForLegacy(db, product?.uom ?? 'unit')?.id;
    // A new product starts in its own unit; the previous product's unit only stays for a unit or quantity edit.
    const uom_id = (key === 'product_id' ? null : line.uom_id) || productLineUomId(db, product, priceField === 'cost');
    // A fresh line may not carry a quantity yet; it converts as zero.
    const qty = uom_id && stock ? convert(db, Number(line.qty) || 0, uom_id, stock, { round: false }) : line.qty;
    const base = product?.[priceField] ?? 0;
    const price = record?.pricelist_id ? priceFor(db, record.pricelist_id, line.product_id, qty, base, record.date_order) : base;
    const tax = key === 'product_id' ? (productTax(db, product, priceField === 'cost' ? 'purchase' : 'sale', record?.fiscal_position_id, record?.company_id) ?? taxSnapshot(null)) : null;
    // Picking a unit or a product makes the line's unit a chosen one, so its quantity rounds to that unit's step.
    const { uom_implicit: _implicit, ...chosen } = line;
    return { ...(key === 'qty' ? line : chosen), ...(uom_id ? { uom_id } : key === 'product_id' && line.uom_id ? { uom_id: null } : {}), price_unit: uom_id && stock ? convertPrice(db, price, stock, uom_id) : price, ...(tax ? { tax_source_id: null, tax_ids: [], ...replaceTaxSnapshot(tax) } : {}) };
  },
});

export const productLines = (label, priceField, extraFields = {}) => {
  const def = rawProductLines(label, priceField, extraFields);
  return { ...def, onchange: (line, key, db, record) => withTaxIds(def.onchange(line, key, db, record)) };
};

export const amountFields = (lineField) => {
  const computeAmount = (r, db, part) => {
    let curr;
    try {
      curr = documentCurrency(db, r);
    } catch (err) {
      if (/configure.*currency/i.test(err?.message)) return null;
      throw err;
    }
    return amounts(r[lineField], curr, { roundingMethod: companyRoundingMethod(db, r?.company_id) })[part];
  };
  return {
    amount_untaxed: { type: 'monetary', label: 'Untaxed Amount', compute: (r, db) => computeAmount(r, db, 'untaxed') },
    amount_tax: { type: 'monetary', label: 'Taxes', compute: (r, db) => computeAmount(r, db, 'tax') },
    amount_total: { type: 'monetary', label: 'Total', compute: (r, db) => computeAmount(r, db, 'total') },
  };
};

/**
 * Next "PREFIX00001"-style number among records matching `filter`: one past the highest. The server keeps a
 * high-water mark per model and prefix (`db.numbering`), so deleting the latest record never frees its number.
 */
export const nextName = (db, model, prefix, filter = () => true) => {
  const used = (db.records[model] ?? []).filter((r) => filter(r) && r.name?.startsWith(prefix)).map((r) => Number(r.name.slice(prefix.length)));
  return prefix + pad(Math.max(0, db.numbering?.[model]?.[prefix] ?? 0, ...used.filter(Number.isSafeInteger)) + 1);
};

export const monthFilters = (field, labelPrefix = '', value = (r) => r[field]) => [
  { id: `${field}_month`, label: labelPrefix ? `${labelPrefix}: This Month` : 'This Month', fn: (r) => value(r)?.slice(0, 7) === today().slice(0, 7) },
  { id: `${field}_year`, label: labelPrefix ? `${labelPrefix}: This Year` : 'This Year', fn: (r) => value(r)?.slice(0, 4) === today().slice(0, 4) },
];

/** Whether the form's onchange context marks `field` as edited by the user (editedFields: Set, array or object). */
export function isFieldEdited(field, context) {
  const edited = context?.editedFields;
  if (!edited) return false;
  if (edited instanceof Set) return edited.has(field);
  if (Array.isArray(edited)) return edited.includes(field);
  return Object.hasOwn(edited, field);
}
