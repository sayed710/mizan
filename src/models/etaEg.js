// Egyptian Tax Authority (ETA) e-invoice document v1.0: builder, validation, and the canonical serialization that is
// signed (CAdES-BES) before submission. Spec notes: sdk.invoicing.eta.gov.eg (documents/invoice-v1-0,
// document-serialization-approach). Signing and submission need the taxpayer's token and API credentials.
import { read, write } from '../orm.js';
import { allocateCents, findCompanyCurrencyRecord, documentCurrency } from '../money.js';
import { commercialPartnerId, companyRoundingMethod, validDate } from './common.js';
import { countryIdFor } from './country.js';
import { documentCompany } from './company.js';
import { invoiceCurrencyRate, invoiceTaxGroups, rawInvoiceTotalDoc } from './ledger.js';
import { computeLineTaxes, isSectionOrNote, taxRowsFactor } from './taxes.js';
import { mixedDiscountFactor } from './terms.js';
import { ETA_LOCKED_STATES } from './finance.js';

export const ETA_DOCUMENT_VERSION = '1.0';
const ETA_RESET_FIELDS = [
  'eta_uuid', 'eta_state', 'eta_long_id', 'eta_submission_uuid',
  'eta_env', 'eta_error', 'eta_attempt_id', 'eta_attempt_meta',
  'eta_accepted_parties', 'eta_exported_parties',
];
// T4 (withholding) reduces the line total; every other tax type adds to it.
const SUBTRACTED_TAX_TYPES = new Set(['T4']);
// SDK subtype codes per tax type, where the SDK fixes them; other types only need a subtype.
const SUBTYPE_RE = { T1: /^V0(0[1-9]|10)$/, T4: /^W0(0[1-9]|1[0-6])$/, T5: /^ST01$/, T6: /^ST02$/ };
const TAXABLE_FEE_TYPES = new Set(['T5', 'T6', 'T7', 'T8', 'T9', 'T10', 'T11', 'T12']);
// Person buyers need an ID and address at or above this EGP invoice total (ETA default; per-company override).
const PERSON_THRESHOLD_EGP = 50000;
// ETA unit codes for Mizan's default units; other units use their own UN/ECE code.
const DEFAULT_UNIT_CODES = new Map([['UNITS', 'EA'], ['UNIT', 'EA'], ['UNIT(S)', 'EA'], ['KG', 'KGM'], ['L', 'LTR'], ['M', 'M'], ['HOURS', 'HUR']]);

const clean = (v) => String(v ?? '').trim();
/** The smallest step of an ETA amount, as a currency-like rounding for allocations. */
const ETA_PRECISION = { rounding: 0.00001 };
/** ETA amounts carry at most 5 decimals. */
const r5 = (v) => {
  const n = Math.round((Number(v) || 0) * 1e5) / 1e5;
  return Object.is(n, -0) ? 0 : n;
};

const itemsAmount = (items, types) => r5(items.filter((i) => types.has(i.taxType)).reduce((s, i) => s + i.amount, 0));
const taxSum = (items) => r5(items.reduce((s, i) => s + (SUBTRACTED_TAX_TYPES.has(i.taxType) ? -i.amount : i.amount), 0));
/** An advance deduction is a negative down payment line: ETA items cannot be negative, so it is spread as a discount. */
const isAdvanceDeduction = (line) => Boolean(line.down_payment_key) && Number(line.qty) < 0;
/** A down payment line keeps its order line's product and unit aside (it posts on the advance account), so ETA can still name the item. */
const itemOf = (line) => ({ productId: line.product_id ?? line.down_payment_product_id ?? null, uomId: line.uom_id ?? line.down_payment_uom_id ?? null });
/** ETA checks rate x salesTotal = amount to 0.01; a rate that cannot reproduce the amount (price-included taxes, large values) is sent as 0. */
const discountOf = (salesTotal, amount, rate) => ({ rate: Math.abs(r5(salesTotal * r5(rate) / 100) - amount) <= 0.01 ? r5(rate) : 0, amount });
/** Lines are taxed the same way when each tax has the same identity, rate, base behaviour, ETA code and booked share. */
const taxKey = (components, side) => JSON.stringify(components.map((c) => [
  c.tax_id ?? c.tax_name ?? null, c.tax_type ?? null, Number(c.tax) || 0, Boolean(c.tax_include), c.tax_is_base_affected !== false,
  Boolean(c.tax_include_base_amount), c.tax_eta_type ?? null, c.tax_eta_subtype ?? null, taxRowsFactor(c, side),
]));
const isRoundingLine = (l) => l.name === 'Cash Rounding' || l.display_type === 'rounding';
const isTaxLine = (l) => (l.tax_name || l.tax_id != null) && !l.tax_zero && !l.tax_grid_base && !isRoundingLine(l);

/** Whether the document's company files Egyptian VAT (Egypt chart or Egypt VAT return). */
export function isEgyptCompany(db, companyOrMove) {
  if (!companyOrMove) return false;
  const company = companyOrMove.move_type !== undefined ? documentCompany(db, companyOrMove) : companyOrMove;
  return company?.chart_template === 'eg' || company?.tax_return_template === 'eg_vat';
}

/** ISO country code of an address: '' when blank, null when its country text matches no country. */
function countryCode(db, record) {
  if (record?.country_id != null) return clean(read(db, 'res.country', record.country_id)?.code).toUpperCase();
  const text = clean(record?.country);
  if (!text) return '';
  const id = countryIdFor(db, text);
  if (id != null) return clean(read(db, 'res.country', id)?.code).toUpperCase();
  return /^egypt$/i.test(text) ? 'EG' : null;
}

const stateName = (db, record) => (record?.state_id != null ? clean(read(db, 'res.country.state', record.state_id)?.name) : '');

function unitCode(db, uomId) {
  if (!uomId) return 'EA';
  const uom = read(db, 'uom.uom', uomId);
  return clean(uom?.unece_code).toUpperCase() || DEFAULT_UNIT_CODES.get(clean(uom?.name).toUpperCase()) || null;
}

function issuer(db, company, errors) {
  const partner = company.partner_id ? read(db, 'res.partner', company.partner_id) : null;
  const pick = (key) => clean(company[key]) || clean(partner?.[key]);
  const address = {
    branchId: clean(company.eta_branch_id) || '0',
    country: countryCode(db, company) || countryCode(db, partner),
    governate: clean(company.eta_governate) || stateName(db, partner),
    regionCity: pick('city'),
    street: pick('street'),
    buildingNumber: clean(company.eta_building_number) || clean(partner?.eta_building_number),
  };
  if (!pick('vat')) errors.push('Set the company Tax ID (ETA registration number)');
  if (!clean(company.eta_activity_code)) errors.push('Set the company ETA activity code');
  if (address.country !== 'EG') errors.push('The company country must be Egypt (EG)');
  for (const [key, label] of [['governate', 'governorate'], ['regionCity', 'city'], ['street', 'street'], ['buildingNumber', 'building number']]) {
    if (!address[key]) errors.push(`Set the company ${label} for ETA`);
  }
  return { address, type: 'B', id: pick('vat'), name: clean(company.name) };
}

function receiver(db, move, errors, totalEgp, company) {
  const contact = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  if (!contact) {
    errors.push('Set the customer');
    return null;
  }
  const legal = read(db, 'res.partner', commercialPartnerId(db, contact.id)) ?? contact;
  const codes = [countryCode(db, contact), countryCode(db, legal)];
  if (codes.includes(null)) errors.push(`Select a valid country for ${clean(legal.name)}`);
  const country = codes.find(Boolean) ?? '';
  // Foreign buyer (F), Egyptian business (B), or person (P).
  const type = country && country !== 'EG' ? 'F' : (legal.is_company ? 'B' : 'P');
  const address = {
    country: country || 'EG',
    governate: stateName(db, contact) || stateName(db, legal),
    regionCity: clean(contact.city) || clean(legal.city),
    street: clean(contact.street) || clean(legal.street),
    buildingNumber: clean(contact.eta_building_number) || clean(legal.eta_building_number),
  };
  const id = clean(legal.vat);
  const threshold = company?.eta_person_threshold != null && company.eta_person_threshold !== '' ? Number(company.eta_person_threshold) : PERSON_THRESHOLD_EGP;
  if (type === 'P' && totalEgp >= threshold) {
    if (!id) errors.push(`Set the national ID (Tax ID field) of ${clean(legal.name)}`);
    for (const [key, label] of [['regionCity', 'city'], ['street', 'street']]) if (!address[key]) errors.push(`Set the customer ${label} for ETA`);
  }
  if (type !== 'P') {
    if (!id) errors.push(`Set the Tax ID of ${clean(legal.name)}`);
    for (const [key, label] of [['regionCity', 'city'], ['street', 'street']]) if (!address[key]) errors.push(`Set the customer ${label} for ETA`);
    if (type === 'B') {
      for (const [key, label] of [['governate', 'state'], ['buildingNumber', 'building number']]) if (!address[key]) errors.push(`Set the customer ${label} for ETA`);
    }
  }
  return { address, type, id, name: clean(legal.name) };
}

function lineTaxItems(db, component, amountEgp, errors, lineName) {
  const tax = component.tax_id != null ? read(db, 'account.tax', component.tax_id) : null;
  // Lines snapshotted before taxes carried ETA codes read them from the tax; snapshotted codes win.
  const legacy = component.tax_eta_type === undefined && component.tax_eta_subtype === undefined;
  const taxType = clean((legacy ? tax?.eta_tax_type : component.tax_eta_type) || '');
  const subType = clean((legacy ? tax?.eta_sub_type : component.tax_eta_subtype) || '').toUpperCase();
  const taxName = clean(component.tax_name) || clean(tax?.name) || `${Number(component.tax) || 0}%`;
  if (!taxType) {
    errors.push(`Set the ETA tax type of tax ${taxName} (line ${lineName})`);
    return null;
  }
  if (!subType) errors.push(`Set the ETA tax subtype of tax ${taxName}`);
  else if (SUBTYPE_RE[taxType] && !SUBTYPE_RE[taxType].test(subType)) errors.push(`ETA tax subtype ${subType} is not valid for ${taxType} on tax ${taxName}`);
  return {
    taxType,
    amount: r5(Math.abs(amountEgp)),
    subType,
    rate: component.tax_type === 'fixed' ? 0 : r5(Math.abs(Number(component.tax) || 0)),
  };
}

/** ETA's per-item equations (percentage rates only): table tax on the net plus fees and fixed table tax, VAT on that plus all table tax. */
function checkTaxBases(line, errors, always) {
  const { description: name, netTotal, valueDifference, totalTaxableFees, taxableItems } = line;
  const amountOf = (types) => itemsAmount(taxableItems, types);
  const tableTax = amountOf(new Set(['T2', 'T3']));
  const fixedTableTax = amountOf(new Set(['T3']));
  const offBase = (item, base) => item.rate > 0 && Math.abs(r5(base * item.rate / 100) - item.amount) > 0.01;
  for (const table of taxableItems.filter((i) => i.taxType === 'T2')) {
    if ((always || totalTaxableFees || fixedTableTax || valueDifference) && offBase(table, netTotal + valueDifference + totalTaxableFees + fixedTableTax)) errors.push(`Table tax on line ${name} must be computed on the net amount plus fees`);
  }
  for (const vat of taxableItems.filter((i) => i.taxType === 'T1')) {
    if ((always || totalTaxableFees || tableTax || valueDifference) && offBase(vat, netTotal + valueDifference + totalTaxableFees + tableTax)) errors.push(`VAT on line ${name} must be computed on the net amount plus fees and table tax`);
  }
}

function invoiceLine(db, move, line, ctx, errors) {
  const { productId, uomId } = itemOf(line);
  const product = productId ? read(db, 'product', productId) : null;
  const name = clean(line.name) || clean(product?.name) || String(ctx.index + 1);
  const itemType = clean(product?.eta_item_type);
  const itemCode = clean(product?.eta_item_code);
  const unitType = unitCode(db, uomId);
  const qty = Number(line.qty) || 0;
  if (!itemType || !itemCode) errors.push(`Set the ETA item type and code of the product on line ${name}`);
  if (!unitType) errors.push(`Set the UN/ECE code of the unit on line ${name}`);
  if (!(qty > 0)) errors.push(`Line ${name} needs a positive quantity`);
  // Payment-stage withholding stays out: it is not part of the posted receivable.
  const options = { currency: ctx.docCurrency, roundingMethod: ctx.roundingMethod, side: ctx.side };
  const computed = computeLineTaxes(line, options);
  // The undiscounted, tax-exclusive value, so fully discounted lines keep their price.
  const undiscounted = computeLineTaxes({ ...line, discount: 0 }, options);
  const egp = (docAmount) => (Number(docAmount) || 0) / ctx.rate;
  const discountRate = Math.min(Math.max(Number(line.discount) || 0, 0), 100);
  const netTotal = r5(egp(computed.untaxed));
  // Emitted figures satisfy the SDK equations: salesTotal = quantity x amountEGP, netTotal = salesTotal - discount.
  const unitSold = qty > 0 ? r5((Number(undiscounted.untaxed) || 0) / qty) : 0;
  const exchangeRate = r5(1 / ctx.rate);
  const unitEgp = ctx.foreign ? r5(unitSold * exchangeRate) : unitSold;
  const salesTotal = r5(qty * unitEgp);
  const discountAmount = r5(salesTotal - netTotal);
  // A mixed early-payment discount keeps the full net but taxes a reduced base, which ETA states as a negative value difference.
  const valueDifference = ctx.mixed === 1 ? 0 : -r5(egp(computed.untaxed * (1 - ctx.mixed)));
  const taxableItems = [];
  const taxIds = [];
  let taxes = 0;
  for (const component of computed.taxes) {
    const taxName = clean(component.tax_name) || component.tax_id;
    const factor = taxRowsFactor(component, ctx.side);
    if (Math.abs(factor - 1) > 1e-6) errors.push(`Tax ${taxName} on line ${name} does not book its full amount, which ETA cannot represent`);
    // Booked amounts stay unrounded: the ledger rounds each tax once for the whole document, not per line.
    const item = lineTaxItems(db, component, egp(component.amount * factor * ctx.mixed), errors, name);
    if (!item) continue;
    // ETA's value difference only moves the base of VAT and table tax; fees and withholding stay on the full net.
    if (ctx.mixed !== 1 && item.rate > 0 && item.taxType !== 'T1' && item.taxType !== 'T2') {
      errors.push(`Tax ${taxName} on line ${name} cannot be exported together with an early payment discount that reduces the tax`);
    }
    taxableItems.push(item);
    taxIds.push({ id: component.tax_id ?? null, name: clean(component.tax_name) });
    taxes += SUBTRACTED_TAX_TYPES.has(item.taxType) ? -item.amount : item.amount;
  }
  const etaLine = {
    description: name,
    itemType,
    itemCode,
    unitType: unitType ?? '',
    quantity: r5(qty),
    internalCode: clean(product?.default_code) || String(productId ?? ''),
    salesTotal,
    total: r5(netTotal + taxes),
    valueDifference,
    totalTaxableFees: itemsAmount(taxableItems, TAXABLE_FEE_TYPES),
    netTotal,
    itemsDiscount: 0,
    unitValue: ctx.foreign
      ? { currencySold: ctx.currencyCode, amountSold: unitSold, amountEGP: unitEgp, currencyExchangeRate: exchangeRate }
      : { currencySold: 'EGP', amountEGP: unitEgp },
    discount: discountOf(salesTotal, discountAmount, discountRate),
    taxableItems,
  };
  // The base equation is checked once the line amounts are final (after a mixed discount's posted taxes are fitted).
  return { line: etaLine, key: taxKey(computed.taxes, ctx.side), taxIds };
}

/**
 * Under a mixed early-payment discount the ledger discounts each tax in the document currency, rounds it there and
 * only then converts it. Each tax's posted amount is shared over its lines in proportion to their own, and each line's
 * value difference is the base that its VAT (or, without VAT, its table tax) then implies.
 */
function fitPostedMixedTaxes(move, entries, errors) {
  // Each tax is one place, by its id; a tax kept by name only (no id) is a place by that name. The names a tax was
  // snapshotted under, before or after a rename, are only aliases, for journal lines booked before they carried an id.
  const places = new Map();
  entries.forEach((entry, i) => entry.taxIds.forEach(({ id, name }, j) => {
    if (id == null && !name) return;
    const key = id != null ? `id:${Number(id)}` : `name:${name}`;
    const place = places.get(key) ?? { names: new Set(), at: [], lines: [] };
    if (name) place.names.add(name);
    place.at.push([i, j]);
    places.set(key, place);
  }));
  // Every posted tax line goes to one place at most: its tax's by id; a line without an id to the place kept by that
  // very name, else to the one taxed place known by that name whose own line is not already on the entry.
  const taxLines = (move.line_ids ?? []).filter(isTaxLine);
  for (const line of taxLines) {
    const own = line.tax_id != null ? places.get(`id:${Number(line.tax_id)}`) : null;
    if (own) own.lines.push(line);
  }
  for (const line of taxLines) {
    if (line.tax_id != null && places.has(`id:${Number(line.tax_id)}`)) continue;
    const named = clean(line.tax_name);
    if (!named) continue;
    // The place kept by that very name, and every taxed place known by that name that has no line of its own yet.
    const direct = places.get(`name:${named}`);
    const aliases = [...places.entries()].filter(([key, place]) => key.startsWith('id:') && place.names.has(named) && !place.lines.some((l) => l.tax_id != null)).map(([, place]) => place);
    const matches = [...(direct ? [direct] : []), ...aliases];
    if (matches.length > 1) errors.push(`The posted tax ${named} matches more than one tax on the lines; ETA cannot export it`);
    if (matches.length === 1) matches[0].lines.push(line);
  }
  const items = entries.map((entry) => [...entry.line.taxableItems]);
  for (const place of places.values()) {
    const { at } = place;
    const posted = postedSum({ ...move, line_ids: place.lines }, () => true);
    const weights = at.map(([i, j]) => items[i][j].amount);
    if (posted < 0 || !weights.some((w) => w > 0)) continue;
    // A tax that rounded to nothing before conversion was booked as zero, so its lines carry none of it.
    const shares = posted === 0 ? weights.map(() => 0) : allocateCents(posted, weights);
    at.forEach(([i, j], n) => { items[i][j] = { ...items[i][j], amount: r5(shares[n]) }; });
  }
  return entries.map((entry, i) => {
    // Every line takes the base its booked tax implies, even when the booked share equals the provisional amount.
    const taxableItems = items[i];
    const totalTaxableFees = itemsAmount(taxableItems, TAXABLE_FEE_TYPES);
    const vat = taxableItems.find((item) => item.taxType === 'T1' && item.rate > 0);
    const table = taxableItems.find((item) => item.taxType === 'T2' && item.rate > 0);
    const base = vat
      ? vat.amount * 100 / vat.rate - itemsAmount(taxableItems, new Set(['T2', 'T3']))
      : table ? table.amount * 100 / table.rate - itemsAmount(taxableItems, new Set(['T3'])) : null;
    const valueDifference = base == null ? entry.line.valueDifference : r5(base - entry.line.netTotal - totalTaxableFees);
    const line = { ...entry.line, taxableItems, totalTaxableFees, valueDifference, total: r5(entry.line.netTotal + taxSum(taxableItems)) };
    return { ...entry, line };
  });
}

/** The receivable the posted document booked, in the document's own currency, or null before posting. */
function bookedReceivableDoc(db, move) {
  const lines = (move.line_ids ?? []).filter((l) => l.account_id != null && read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable');
  if (!lines.length) return null;
  return Math.abs(lines.reduce((s, l) => s + (l.amount_currency != null ? Number(l.amount_currency) || 0 : (Number(l.debit) || 0) - (Number(l.credit) || 0)), 0));
}

/** A posted tax row's amount in the document currency, in the document's own direction. */
function postedTaxDoc(move, line) {
  const net = line.amount_currency != null && line.currency_id != null ? -(Number(line.amount_currency) || 0) : (Number(line.credit) || 0) - (Number(line.debit) || 0);
  return move.move_type === 'out_refund' ? -net : net;
}

/**
 * Whether an older entry's posted tax rows are exactly the taxes rebuilt under one tax rounding policy, with the
 * discount share it was posted with: row for row, not only in sum. A row is known by its tax (its id, or the name of a
 * row that kept only a name) and by the parent tax and tax tags it was posted with, never by today's account mapping.
 * A name-only row goes to the one rebuilt tax that was ever called that and tagged the same way. Rows of one tax and
 * tagging under different names, or of different amounts, must each be matched under their own name and, where every
 * posted row kept it, their tax closing flag; rows that still cannot be told apart prove nothing.
 */
function policyReproducesTaxes(move, groups, unit) {
  const traits = (row) => JSON.stringify([row.group_tax_id ?? null, [...(row.tax_tag_ids ?? [])].map(Number).sort((a, b) => a - b)]);
  const identity = (row) => `${row.tax_id != null ? `id:${Number(row.tax_id)}` : `name:${clean(row.tax_name)}`}|${traits(row)}`;
  const add = (map, k, row) => map.set(k, [...(map.get(k) ?? []), row]);
  const rebuilt = new Map();
  for (const group of groups) {
    add(rebuilt, identity(group), { name: clean(group.tax_name), closing: group.use_in_tax_closing === true, amount: group.document_amount });
  }
  const posted = new Map();
  for (const line of (move.line_ids ?? []).filter(isTaxLine)) {
    let k = identity(line);
    if (line.tax_id == null && !rebuilt.has(k)) {
      // Every name a tax was rebuilt under counts, so a tax renamed between two lines still finds both of its rows.
      const named = [...rebuilt.entries()].filter(([key, rows]) => key.endsWith(`|${traits(line)}`) && rows.some((row) => row.name === clean(line.tax_name)));
      if (named.length !== 1) return false;
      [[k]] = named;
    }
    add(posted, k, { name: clean(line.tax_name), closing: line.use_in_tax_closing, amount: postedTaxDoc(move, line) });
  }
  const kept = (rows) => rows.filter((row) => Math.abs(row.amount) >= unit / 2);
  const same = (a, b) => {
    const x = a.map((row) => row.amount).sort((m, n) => m - n);
    const y = b.map((row) => row.amount).sort((m, n) => m - n);
    return x.length === y.length && x.every((amount, n) => Math.abs(amount - y[n]) < unit / 2);
  };
  const oneAmount = (rows) => rows.every((row) => Math.abs(row.amount - rows[0].amount) < unit / 2);
  const keys = new Set([...rebuilt.keys(), ...posted.keys()]);
  return [...keys].every((k) => {
    const want = kept(rebuilt.get(k) ?? []);
    const got = kept(posted.get(k) ?? []);
    if (!same(want, got)) return false;
    // A flag an older row never kept is unknown, not false, so the flag only tells rows apart when every row has it.
    const flagged = (posted.get(k) ?? []).every((row) => typeof row.closing === 'boolean');
    const label = (row) => (flagged ? `${row.name}|${row.closing}` : row.name);
    const labels = new Set([...want, ...got].map(label));
    if (labels.size <= 1 && oneAmount(want)) return true;
    // Several names or flags, or different amounts: each label carries its own rows, of one amount.
    return [...labels].every((name) => {
      const w = want.filter((row) => label(row) === name);
      const g = got.filter((row) => label(row) === name);
      return same(w, g) && oneAmount(w);
    });
  });
}

/**
 * Whether a cash rounding moved a posted tax. Posting records on the first counterpart what the rounding added to the
 * taxes, which later edits of the rounding method, the payment term or the tax rounding policy cannot change.
 * Entries posted before that record are rebuilt with the discount share they were posted with, under each tax
 * rounding policy the company could have had, and nothing is taken from the rounding method's current settings: one
 * policy that reproduces every posted tax row and the total shows that nothing was adjusted; otherwise the total
 * before rounding is compared with the booked one, and when the policies disagree the entry cannot tell (null).
 */
function postedTaxAdjusted(db, move, ctx) {
  const lines = move.line_ids ?? [];
  const unit = Number(ctx.docCurrency?.rounding) || 0.01;
  const recorded = lines.filter((l) => l.cash_rounding_tax_doc != null);
  if (recorded.length) return recorded.some((l) => Math.abs(Number(l.cash_rounding_tax_doc) || 0) >= unit / 2);
  // An older entry with no tax rows may still have had its only tax wiped out by the rounding, so it is rebuilt too.
  if (!move.invoice_cash_rounding_id || lines.some(isRoundingLine)) return false;
  const booked = bookedReceivableDoc(db, move);
  if (booked == null) return false;
  const options = { discountFactor: ctx.mixed };
  const movedBy = (rebuiltMove, groups, method) => Math.abs(Math.abs(rawInvoiceTotalDoc(db, rebuiltMove, method, groups, options)) - booked) >= unit / 2;
  const programming = (err) => err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError;
  // Today's fiscal position may map together accounts that kept tax rows apart when posted. The accounts the lines
  // were posted with are tried too, but only when the booked tax rows sit on exactly those accounts, which a position
  // that already merged them at posting would not leave; they must still reproduce the total and every tax row.
  const bookedAccounts = lines.filter(isTaxLine).map((l) => Number(l.account_id)).sort((a, b) => a - b).join(',');
  const postedApart = (method) => {
    if (move.fiscal_position_id == null) return false;
    try {
      const unmapped = { ...move, fiscal_position_id: null };
      const groups = invoiceTaxGroups(db, unmapped, method, options);
      // Posting books no row for a group with no tax and no base in either currency, so only the rest are compared.
      const kept = groups.filter((g) => Number(g.amount) || Number(g.document_amount) || Number(g.base));
      if (kept.map((g) => Number(g.account_id)).sort((a, b) => a - b).join(',') !== bookedAccounts) return false;
      return !movedBy(unmapped, groups, method) && policyReproducesTaxes(move, groups, unit);
    } catch (err) {
      // A setting that only the unmapped rebuild needs, such as an account that has since left the company, proves nothing.
      if (programming(err)) throw err;
      return false;
    }
  };
  const outcomes = new Set();
  for (const method of ['round_per_line', 'round_globally']) {
    try {
      const current = invoiceTaxGroups(db, move, method, options);
      const moved = movedBy(move, current, method);
      if (!moved && policyReproducesTaxes(move, current, unit)) return false;
      outcomes.add(moved);
    } catch (err) {
      if (programming(err)) throw err;
      outcomes.add(null);
    }
    if (postedApart(method)) return false;
  }
  return outcomes.size === 1 ? [...outcomes][0] : null;
}

/** What a negative down payment line takes off: its net and each tax's amount in EGP, with the taxes it was posted with. */
function advanceDeduction(line, ctx) {
  const computed = computeLineTaxes(line, { currency: ctx.docCurrency, roundingMethod: ctx.roundingMethod, side: ctx.side });
  const egp = (docAmount) => r5(Math.abs(Number(docAmount) || 0) / ctx.rate);
  return {
    key: taxKey(computed.taxes, ctx.side),
    net: egp(computed.untaxed),
    taxes: computed.taxes.map((component) => egp(component.amount * taxRowsFactor(component, ctx.side))),
  };
}

/** Share `amount` over `capacities` in proportion to them and never beyond one: the cuts, and what could not be placed. */
function spread(amount, capacities) {
  const total = r5(capacities.reduce((s, c) => s + c, 0));
  let left = amount;
  const cuts = capacities.map((capacity, n) => {
    const cut = Math.min(capacity, n === capacities.length - 1 ? left : r5(amount * (total ? capacity / total : 0)));
    left = r5(left - cut);
    return cut;
  });
  return { cuts, left };
}

/** An invoice line with `cut` more discount and each tax item reduced by its cut. */
function reduceLine(line, cut, taxCuts) {
  const taxableItems = line.taxableItems.map((item, j) => ({ ...item, amount: r5(item.amount - (taxCuts[j] ?? 0)) }));
  const netTotal = r5(line.netTotal - cut);
  const amount = r5(line.discount.amount + cut);
  return {
    ...line,
    netTotal,
    discount: discountOf(line.salesTotal, amount, line.salesTotal ? amount * 100 / line.salesTotal : 0),
    taxableItems,
    totalTaxableFees: itemsAmount(taxableItems, TAXABLE_FEE_TYPES),
    total: r5(netTotal + taxSum(taxableItems)),
  };
}

/** The ETA types whose amounts make up the base of a percentage tax of `taxType`, beyond the net. */
const baseTypes = (taxType) => (taxType === 'T1' ? new Set([...TAXABLE_FEE_TYPES, 'T2', 'T3']) : taxType === 'T2' ? new Set([...TAXABLE_FEE_TYPES, 'T3']) : new Set());
// Percentage taxes are cut after the amounts their base includes: fees and fixed table tax, then table tax, then VAT.
const cutOrder = (item) => (!(item?.rate > 0) ? 0 : item.taxType === 'T1' ? 2 : 1);

/**
 * Each tax's cut of an advance deduction on the lines taxed the same way. Fixed amounts are shared by what each line
 * carries; a percentage tax is shared by how much the cuts already made lower that line's base for it, so every line
 * keeps its tax on its own new base, and the cuts still add up to the posted deduction.
 */
function baseAwareTaxCuts(deduction, lines, netCuts) {
  const result = new Array(deduction.taxes.length);
  const order = deduction.taxes.map((_, j) => j).sort((a, b) => cutOrder(lines[0].taxableItems[a]) - cutOrder(lines[0].taxableItems[b]) || a - b);
  for (const j of order) {
    const amount = deduction.taxes[j];
    const capacities = lines.map((line) => line.taxableItems[j]?.amount ?? 0);
    const item = lines[0].taxableItems[j];
    if (!(item?.rate > 0) || !(amount > 0)) {
      result[j] = spread(amount, capacities);
      continue;
    }
    const included = baseTypes(item.taxType);
    const baseCuts = lines.map((line, n) => netCuts[n] + line.taxableItems.reduce((sum, other, k) => sum + (k !== j && included.has(other.taxType) && result[k] ? result[k].cuts[n] : 0), 0));
    if (!baseCuts.some((cut) => cut > 0) || baseCuts.some((cut) => cut < 0)) {
      result[j] = spread(amount, capacities);
      continue;
    }
    // Deductions carry five decimals, and the ledger may round the combined tax once: cuts keep that precision.
    const cuts = allocateCents(amount, baseCuts, ETA_PRECISION).map(r5);
    const over = cuts.reduce((sum, cut, n) => sum + Math.max(0, cut - capacities[n]), 0);
    result[j] = { cuts: cuts.map((cut, n) => Math.min(cut, capacities[n])), left: r5(over) };
  }
  return result;
}

/** Spread each advance deduction over the lines taxed the same way, by net and by each tax's base, as extra line discount. */
function deductAdvances(entries, deductions, errors) {
  const lines = entries.map((entry) => entry.line);
  for (const deduction of deductions) {
    const targets = entries.flatMap((entry, i) => (entry.key === deduction.key ? [i] : []));
    const pool = r5(targets.reduce((s, i) => s + lines[i].netTotal, 0));
    if (!targets.length) {
      errors.push(`Down payment deduction of ${deduction.net} has no invoice line taxed the same way`);
      continue;
    }
    if (deduction.net > pool + 0.01) {
      errors.push(`Down payment deduction of ${deduction.net} exceeds the ${pool} net of the invoice lines taxed the same way`);
      continue;
    }
    const net = spread(deduction.net, targets.map((i) => lines[i].netTotal));
    const taxes = baseAwareTaxCuts(deduction, targets.map((i) => lines[i]), net.cuts);
    if (taxes.some((tax) => tax.left > 0.01)) {
      errors.push(`The tax of the down payment deduction of ${deduction.net} exceeds the tax of the invoice lines taxed the same way`);
      continue;
    }
    targets.forEach((i, n) => { lines[i] = reduceLine(lines[i], net.cuts[n], taxes.map((tax) => tax.cuts[n])); });
  }
  // A deduction can leave a tax that no longer follows its stated rate; refuse that instead of filing it.
  lines.forEach((line, i) => { if (line !== entries[i].line) checkTaxBases(line, errors, true); });
  return lines;
}

/** Company-currency receivable booked by the posted document, or null before posting. */
function bookedReceivable(db, move) {
  const lines = (move.line_ids ?? []).filter((l) => l.account_id != null && read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable');
  return lines.length ? r5(Math.abs(lines.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0))) : null;
}

/** The share of tax kept by the move's mixed early-payment discount, as posted (its receivable's snapshot), not as its term reads today. */
function postedMixedFactor(db, move) {
  const term = move.invoice_payment_term_id ? read(db, 'account.payment.term', move.invoice_payment_term_id) : null;
  if (!(move.line_ids ?? []).length) return mixedDiscountFactor(term);
  const snapshot = move.line_ids.find((l) => l.discount_percentage != null);
  if (!snapshot) return 1;
  // Moves posted before the mode was recorded keep the term's mode.
  return mixedDiscountFactor({ early_discount: true, discount_percent: snapshot.discount_percentage, discount_tax_computation: snapshot.discount_tax_computation ?? term?.discount_tax_computation });
}

/** Signed sum, in the document's own direction, of the posted journal items picked by `select`. */
function postedSum(move, select) {
  const net = (move.line_ids ?? []).filter(select).reduce((s, l) => s + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
  return r5(move.move_type === 'out_refund' ? -net : net);
}

/**
 * Document totals checked against the posted entry: what the posted cash-rounding item took off the receivable is the
 * extra discount, and the posted taxes and receivable must both match what the lines add up to.
 */
function documentTotals(db, move, invoiceLines, foreign, errors) {
  const itemsTotal = r5(invoiceLines.reduce((s, l) => s + l.total, 0));
  const receivable = bookedReceivable(db, move);
  // Domestic totals match to the piastre; foreign lines may each round once more on conversion.
  const tolerance = (foreign ? 0.01 * invoiceLines.length : 0) + 0.01;
  const rounded = -postedSum(move, isRoundingLine);
  const extraDiscountAmount = Math.max(rounded, 0);
  const totalAmount = r5(itemsTotal - extraDiscountAmount);
  const rounding = move.invoice_cash_rounding_id ? read(db, 'account.cash.rounding', move.invoice_cash_rounding_id) : null;
  if (move.invoice_cash_rounding_id && !rounding) errors.push('Cash rounding cannot be exported to ETA; remove it from the invoice');
  if (receivable == null || (move.invoice_cash_rounding_id && !rounding)) return { totalAmount, extraDiscountAmount };
  const exportedTax = r5(invoiceLines.reduce((s, l) => s + taxSum(l.taxableItems), 0));
  const bookedTax = postedSum(move, isTaxLine);
  // Any posted upward rounding raises the receivable above the lines, however small; ETA has no adjustment that adds.
  if (rounded < 0) {
    errors.push(`Cash rounding raises the total by ${r5(-rounded)}, which ETA cannot carry as a document adjustment`);
  } else if (Math.abs(bookedTax - exportedTax) > tolerance) {
    // A cash rounding that adjusts the biggest tax leaves no rounding item and books a tax its line cannot show.
    errors.push(rounding?.strategy === 'biggest_tax' ? 'A cash rounding that adjusts the tax cannot be exported to ETA; use a rounding line instead' : `The ETA tax ${exportedTax} does not match the posted tax ${bookedTax}`);
  } else if (Math.abs(receivable - totalAmount) > tolerance) {
    errors.push(`The ETA total ${totalAmount} does not match the posted receivable ${receivable}`);
  }
  return { totalAmount, extraDiscountAmount };
}

export const etaParties =(document) => JSON.stringify({ issuer: document.issuer, receiver: document.receiver, taxpayerActivityCode: document.taxpayerActivityCode });

/** Issuer, receiver and activity code ETA accepted for a document, saved with its acceptance ID. */
function acceptedParties(move) {
  try {
    return move?.eta_accepted_parties ? JSON.parse(move.eta_accepted_parties) : null;
  } catch {
    return null;
  }
}

/** Problems that keep a posted customer invoice or credit note from becoming a valid ETA document. */
export function validateEtaDocument(db, move) {
  return buildEta(db, move).errors;
}

/** The ETA v1.0 document of a posted customer invoice or credit note, without signatures, and its problems. */
export function buildEta(db, move, { etaEnv = null } = {}) {
  const errors = [];
  if (!move || !['out_invoice', 'out_refund'].includes(move.move_type)) return { document: null, errors: ['Only customer invoices and credit notes are ETA documents'] };
  if (move.state !== 'posted') errors.push('Post the document before exporting it to ETA');
  const company = documentCompany(db, move);
  if (!isEgyptCompany(db, company)) errors.push('ETA documents are for Egyptian companies');
  const companyCurrency = findCompanyCurrencyRecord(db, company?.id ?? move.company_id ?? 1);
  if (clean(companyCurrency?.name) !== 'EGP') errors.push('The company currency must be EGP');
  const docCurrency = documentCurrency(db, move);
  const ctx = {
    docCurrency,
    rate: invoiceCurrencyRate(db, move) || 1,
    roundingMethod: companyRoundingMethod(db, move.company_id),
    side: move.move_type === 'out_refund' ? 'refund' : 'invoice',
    foreign: clean(docCurrency?.name) !== 'EGP',
    currencyCode: clean(docCurrency?.name),
    mixed: postedMixedFactor(db, move),
  };
  if (!validDate(move.invoice_date)) errors.push('Set the invoice date');
  // The issue time is sent as midnight UTC, so a document dated today is still early in the first hours after local midnight.
  else if (move.invoice_date > new Date().toISOString().slice(0, 10)) errors.push('ETA does not accept invoices dated in the future');
  const references = [];
  let accepted = null;
  if (move.move_type === 'out_refund') {
    const origin = move.reversed_entry_id ? read(db, 'account.move', move.reversed_entry_id) : null;
    // ETA links a credit note to the UUID the original invoice received on submission, with its parties unchanged.
    const targetEnv = clean(etaEnv) || clean(move.eta_env);
    if (!clean(origin?.eta_uuid)) {
      errors.push('The credit note must reverse an invoice already accepted by ETA');
    } else if (origin.eta_state && origin.eta_state !== 'valid') {
      errors.push('The original invoice must be validated by ETA before issuing a credit note');
    } else if (targetEnv && clean(origin.eta_env) && clean(origin.eta_env) !== targetEnv) {
      errors.push('The original invoice was accepted in a different ETA environment; submit it to the active ETA environment first');
    } else {
      references.push(clean(origin.eta_uuid));
    }
    accepted = acceptedParties(origin);
  }
  const lines = (move.invoice_line_ids ?? []).filter((l) => !isSectionOrNote(l));
  if (!lines.length) errors.push('The document has no invoice lines');
  const regular = lines.filter((l) => !isAdvanceDeduction(l));
  const deductions = lines.filter(isAdvanceDeduction).map((l) => advanceDeduction(l, ctx));
  if (deductions.length && ctx.mixed !== 1) errors.push('Down payments cannot be exported together with an early payment discount that reduces the tax');
  const lineEntries = regular.map((line, index) => invoiceLine(db, move, line, { ...ctx, index }, errors));
  // A posted tax that a cash rounding adjusted is refused; it is not a discounted tax to share over the lines.
  const adjusted = move.state === 'posted' ? postedTaxAdjusted(db, move, ctx) : false;
  if (adjusted) errors.push('A cash rounding that adjusts the tax cannot be exported to ETA; use a rounding line instead');
  else if (adjusted === null) errors.push('The posted entry does not show whether its cash rounding adjusted the tax; ETA cannot export it');
  const fit = ctx.mixed !== 1 && move.state === 'posted';
  const entries = fit && !adjusted ? fitPostedMixedTaxes(move, lineEntries, errors) : lineEntries;
  entries.forEach((entry) => checkTaxBases(entry.line, errors, fit && !adjusted));
  const invoiceLines = deductAdvances(entries, deductions, errors);
  const taxTotals = new Map();
  for (const line of invoiceLines) for (const item of line.taxableItems) taxTotals.set(item.taxType, r5((taxTotals.get(item.taxType) ?? 0) + item.amount));
  const sum = (key) => r5(invoiceLines.reduce((s, l) => s + l[key], 0));
  const totalSalesAmount = sum('salesTotal');
  const totalDiscountAmount = r5(invoiceLines.reduce((s, l) => s + l.discount.amount, 0));
  const { totalAmount, extraDiscountAmount } = documentTotals(db, move, invoiceLines, ctx.foreign, errors);
  const document = {
    issuer: accepted?.issuer ?? (company ? issuer(db, company, errors) : null),
    receiver: accepted?.receiver ?? receiver(db, move, errors, totalAmount, company),
    documentType: move.move_type === 'out_refund' ? 'c' : 'i',
    documentTypeVersion: ETA_DOCUMENT_VERSION,
    dateTimeIssued: `${move.invoice_date}T00:00:00Z`,
    taxpayerActivityCode: accepted?.taxpayerActivityCode ?? clean(company?.eta_activity_code),
    internalID: clean(move.name),
    ...(references.length ? { references } : {}),
    invoiceLines,
    totalDiscountAmount,
    totalSalesAmount,
    netAmount: r5(totalSalesAmount - totalDiscountAmount),
    taxTotals: [...taxTotals].map(([taxType, amount]) => ({ taxType, amount })),
    totalAmount,
    extraDiscountAmount,
    totalItemsDiscountAmount: 0,
  };
  return { document, errors: [...new Set(errors)] };
}

/**
 * ETA canonical serialization (the string that is hashed and signed): property names uppercased and quoted, simple
 * values quoted as written, objects unwrapped, arrays named once and again before each element, no separators.
 */
export function serializeEta(value) {
  if (value === null || value === undefined) return '""';
  if (Array.isArray(value)) return value.map((v) => serializeEta(v)).join('');
  if (typeof value === 'object') {
    return Object.entries(value).filter(([key]) => key !== 'signatures').map(([key, v]) => {
      const name = `"${key.toUpperCase()}"`;
      return Array.isArray(v) ? `${name}${v.map((item) => name + serializeEta(item)).join('')}` : `${name}${serializeEta(v)}`;
    }).join('');
  }
  // Scalars keep their JSON spelling (escapes, number format), as in the submitted document.
  return typeof value === 'string' ? JSON.stringify(value) : `"${JSON.stringify(value)}"`;
}

/** Download the unsigned ETA JSON of a posted customer invoice or credit note, for the signing tool. */
export function downloadEtaJson(db, moveOrId) {
  const move = typeof moveOrId === 'object' ? moveOrId : read(db, 'account.move', Number(moveOrId));
  const { document, errors } = buildEta(db, move);
  if (errors.length) throw new Error(`Cannot export to ETA:\n${errors.join('\n')}`);
  const safeName = String(move.name || `eta-${move.id}`).replace(/[^A-Za-z0-9._-]+/g, '_');
  // The downloaded parties are what ETA will accept; acceptance records them, not later master edits.
  const nextDb = write(db, 'account.move', move.id, { eta_exported_parties: etaParties(document) });
  return { db: nextDb, download: { name: `${safeName}.eta.json`, content: JSON.stringify({ ...document, signatures: [] }, null, 2), type: 'application/json;charset=utf-8' } };
}

/** Whether a posted Egyptian invoice or credit note can be submitted to the active ETA environment. */
export function canSubmitToEta(move, etaEnv = null) {
  if (!move) return { ok: false, reason: 'Document not found' };
  if (move.eta_state === 'submitting') {
    return { ok: false, reason: 'An ETA submission is already in progress for this document' };
  }
  const sameEnv = !clean(move.eta_env) || !clean(etaEnv) || clean(move.eta_env) === clean(etaEnv);
  if (sameEnv) {
    if (move.eta_state === 'unknown') {
      return { ok: false, reason: 'The previous ETA submission outcome is unknown; refresh status from ETA instead of resubmitting' };
    }
    if (move.eta_state === 'submitted') {
      return { ok: false, reason: 'This document has already been submitted to ETA and is awaiting validation' };
    }
    if (move.eta_state === 'valid' || (!move.eta_state && clean(move.eta_uuid))) {
      return { ok: false, reason: 'This document has already been accepted by ETA' };
    }
  }
  return { ok: true, reason: null };
}

/** Whether a posted Egyptian invoice or credit note can refresh its status from the active ETA environment. */
export function canRefreshEta(move, etaEnv = null) {
  if (!move) return { ok: false, reason: 'Document not found' };
  const sameEnv = !clean(move.eta_env) || !clean(etaEnv) || clean(move.eta_env) === clean(etaEnv);
  if (!sameEnv) {
    return { ok: false, reason: 'This document was submitted to a different ETA environment; switch MIZAN_ETA_API_URL to check its status' };
  }
  if (move.eta_state !== 'submitting' && move.eta_state !== 'unknown' && !clean(move.eta_uuid)) {
    return { ok: false, reason: 'This document has not been submitted to ETA yet' };
  }
  return { ok: true, reason: null };
}

/** Clearable ETA filing fields when resetting an unlocked move to draft; locked filings stay untouched so the guard refuses reset. */
export function etaResetPatch(move) {
  if (!move || ETA_LOCKED_STATES.has(move.eta_state) || (!move.eta_state && clean(move.eta_uuid))) return {};
  if (!ETA_RESET_FIELDS.some((f) => move[f] != null && move[f] !== '')) return {};
  return Object.fromEntries(ETA_RESET_FIELDS.map((f) => [f, null]));
}

/** Record the UUID ETA returned on acceptance, with the parties it accepted; a blank value clears it (managers only). */
export function recordEtaAcceptance(db, move, values) {
  const uuid = clean(values?.eta_uuid).toUpperCase();
  const fresh = read(db, 'account.move', move.id) ?? move;
  if (fresh.eta_state === 'submitting') {
    throw new Error('An ETA submission is already in progress for this document');
  }
  const oldUuid = clean(fresh.eta_uuid).toUpperCase();
  const partiesSource = fresh.eta_exported_parties || fresh.eta_accepted_parties;
  if (uuid && !partiesSource) throw new Error('Download the ETA JSON before recording its acceptance');
  const hasServerMeta = Boolean(
    fresh.eta_state || fresh.eta_long_id || fresh.eta_submission_uuid || fresh.eta_error || fresh.eta_env || fresh.eta_attempt_id || fresh.eta_attempt_meta,
  );
  if (!uuid) {
    return {
      db: write(db, 'account.move', move.id, {
        eta_uuid: null,
        eta_accepted_parties: null,
        ...(hasServerMeta ? {
          eta_long_id: null,
          eta_submission_uuid: null,
          eta_state: null,
          eta_env: null,
          eta_error: null,
          eta_attempt_id: null,
          eta_attempt_meta: null,
        } : {}),
      }),
    };
  }
  if (uuid !== oldUuid) {
    return {
      db: write(db, 'account.move', move.id, {
        eta_uuid: uuid,
        eta_accepted_parties: partiesSource,
        ...(hasServerMeta ? {
          eta_long_id: null,
          eta_submission_uuid: null,
          ...(fresh.eta_state ? { eta_state: 'valid' } : {}),
          eta_env: null,
          eta_error: null,
          eta_attempt_id: null,
          eta_attempt_meta: null,
        } : {}),
      }),
    };
  }
  // Saving the existing UUID unchanged preserves server-tracked status, errors, and identifiers.
  return {
    db: write(db, 'account.move', move.id, {
      eta_uuid: uuid,
      eta_accepted_parties: fresh.eta_accepted_parties || partiesSource,
    }),
  };
}
