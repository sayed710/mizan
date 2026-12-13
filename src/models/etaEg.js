// Egyptian Tax Authority (ETA) e-invoice document v1.0: builder, validation, and the canonical serialization that is
// signed (CAdES-BES) before submission. Spec notes: sdk.invoicing.eta.gov.eg (documents/invoice-v1-0,
// document-serialization-approach). Signing and submission need the taxpayer's token and API credentials.
import { read } from '../orm.js';
import { findCompanyCurrencyRecord, documentCurrency } from '../money.js';
import { commercialPartnerId, companyRoundingMethod } from './common.js';
import { documentCompany } from './company.js';
import { invoiceCurrencyRate } from './ledger.js';
import { computeLineTaxes, isSectionOrNote } from './taxes.js';

export const ETA_DOCUMENT_VERSION = '1.0';
// T4 (withholding) reduces the line total; every other tax type adds to it.
const SUBTRACTED_TAX_TYPES = new Set(['T4']);
const VAT_SUBTYPE_RE = /^V0(0[1-9]|10)$/;
// ETA unit codes for Mizan's default units; other units use their own UN/ECE code.
const DEFAULT_UNIT_CODES = new Map([['UNITS', 'EA'], ['UNIT', 'EA'], ['UNIT(S)', 'EA'], ['KG', 'KGM'], ['L', 'LTR'], ['M', 'M'], ['HOURS', 'HUR']]);

const clean = (v) => String(v ?? '').trim();
/** ETA amounts carry at most 5 decimals. */
const r5 = (v) => {
  const n = Math.round((Number(v) || 0) * 1e5) / 1e5;
  return Object.is(n, -0) ? 0 : n;
};

/** Whether the document's company files Egyptian VAT (Egypt chart or Egypt VAT return). */
export function isEgyptCompany(db, companyOrMove) {
  if (!companyOrMove) return false;
  const company = companyOrMove.move_type !== undefined ? documentCompany(db, companyOrMove) : companyOrMove;
  return company?.chart_template === 'eg' || company?.tax_return_template === 'eg_vat';
}

function countryCode(db, record) {
  if (record?.country_id != null) return clean(read(db, 'res.country', record.country_id)?.code).toUpperCase();
  const text = clean(record?.country);
  return /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : (/^egypt$/i.test(text) ? 'EG' : '');
}

const stateName = (db, record) => (record?.state_id != null ? clean(read(db, 'res.country.state', record.state_id)?.name) : '');

function unitCode(db, line) {
  if (!line.uom_id) return 'EA';
  const uom = read(db, 'uom.uom', line.uom_id);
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

function receiver(db, move, errors) {
  const contact = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  if (!contact) {
    errors.push('Set the customer');
    return null;
  }
  const legal = read(db, 'res.partner', commercialPartnerId(db, contact.id)) ?? contact;
  const country = countryCode(db, contact) || countryCode(db, legal);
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
  const taxType = clean(component.tax_eta_type);
  const subType = clean(component.tax_eta_subtype);
  const taxName = clean(component.tax_name) || clean(component.tax_id != null ? read(db, 'account.tax', component.tax_id)?.name : '') || `${Number(component.tax) || 0}%`;
  if (!taxType) {
    errors.push(`Set the ETA tax type of tax ${taxName} (line ${lineName})`);
    return null;
  }
  if (taxType === 'T1' && !VAT_SUBTYPE_RE.test(subType)) errors.push(`Set a VAT subtype (V001 to V010) on tax ${taxName}`);
  return {
    taxType,
    amount: r5(Math.abs(amountEgp)),
    subType: subType || taxType,
    rate: component.tax_type === 'fixed' ? 0 : r5(Math.abs(Number(component.tax) || 0)),
  };
}

function invoiceLine(db, move, line, ctx, errors) {
  const product = line.product_id ? read(db, 'product', line.product_id) : null;
  const name = clean(line.name) || clean(product?.name) || String(ctx.index + 1);
  const itemType = clean(product?.eta_item_type);
  const itemCode = clean(product?.eta_item_code);
  if (!itemType || !itemCode) errors.push(`Set the ETA item type and code of the product on line ${name}`);
  const unitType = unitCode(db, line);
  if (!unitType) errors.push(`Set the UN/ECE code of the unit on line ${name}`);
  const qty = Number(line.qty) || 0;
  if (!(qty > 0)) errors.push(`Line ${name} needs a positive quantity`);
  const computed = computeLineTaxes(line, { currency: ctx.docCurrency, roundingMethod: ctx.roundingMethod, includeWithholding: true });
  const egp = (docAmount) => (Number(docAmount) || 0) / ctx.rate;
  const discountRate = Math.min(Math.max(Number(line.discount) || 0, 0), 100);
  const netTotal = r5(egp(computed.untaxed));
  // ponytail: a 100% discount leaves no net to rebuild the gross from; such lines are rejected below.
  if (discountRate >= 100) errors.push(`Line ${name} cannot be discounted 100% on an ETA invoice`);
  const salesTotal = discountRate < 100 ? r5(netTotal / (1 - discountRate / 100)) : 0;
  const discountAmount = r5(salesTotal - netTotal);
  const unitEgp = qty > 0 ? r5(salesTotal / qty) : 0;
  const salesTotalSold = discountRate < 100 ? (Number(computed.untaxed) || 0) / (1 - discountRate / 100) : 0;
  const unitSold = qty > 0 ? r5(salesTotalSold / qty) : 0;
  const taxableItems = [];
  let taxes = 0;
  for (const component of computed.taxes) {
    const amountEgp = egp(component.amount);
    const item = lineTaxItems(db, component, amountEgp, errors, name);
    if (!item) continue;
    taxableItems.push(item);
    taxes += SUBTRACTED_TAX_TYPES.has(item.taxType) ? -item.amount : item.amount;
  }
  return {
    description: name,
    itemType,
    itemCode,
    unitType: unitType ?? '',
    quantity: r5(qty),
    internalCode: clean(product?.default_code) || String(line.product_id ?? ''),
    salesTotal,
    total: r5(netTotal + taxes),
    valueDifference: 0,
    totalTaxableFees: 0,
    netTotal,
    itemsDiscount: 0,
    unitValue: ctx.foreign
      ? { currencySold: ctx.currencyCode, amountSold: unitSold, amountEGP: unitEgp, currencyExchangeRate: r5(1 / ctx.rate) }
      : { currencySold: 'EGP', amountEGP: unitEgp },
    discount: { rate: r5(discountRate), amount: discountAmount },
    taxableItems,
  };
}

/** Problems that keep a posted customer invoice or credit note from becoming a valid ETA document. */
export function validateEtaDocument(db, move) {
  return buildEta(db, move).errors;
}

/** The ETA v1.0 document of a posted customer invoice or credit note, without signatures, and its problems. */
export function buildEta(db, move) {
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
    foreign: clean(docCurrency?.name) !== 'EGP',
    currencyCode: clean(docCurrency?.name),
  };
  const references = [];
  if (move.move_type === 'out_refund') {
    const origin = move.reversed_entry_id ? read(db, 'account.move', move.reversed_entry_id) : null;
    // ETA links a credit note to the UUID the original invoice received on submission.
    if (!clean(origin?.eta_uuid)) errors.push('The credit note must reverse an invoice already accepted by ETA');
    else references.push(clean(origin.eta_uuid));
  }
  const lines = (move.invoice_line_ids ?? []).filter((l) => !isSectionOrNote(l));
  if (!lines.length) errors.push('The document has no invoice lines');
  const invoiceLines = lines.map((line, index) => invoiceLine(db, move, line, { ...ctx, index }, errors));
  const taxTotals = new Map();
  for (const line of invoiceLines) for (const item of line.taxableItems) taxTotals.set(item.taxType, r5((taxTotals.get(item.taxType) ?? 0) + item.amount));
  const sum = (key) => r5(invoiceLines.reduce((s, l) => s + l[key], 0));
  const totalSalesAmount = sum('salesTotal');
  const totalDiscountAmount = r5(invoiceLines.reduce((s, l) => s + l.discount.amount, 0));
  const document = {
    issuer: company ? issuer(db, company, errors) : null,
    receiver: receiver(db, move, errors),
    documentType: move.move_type === 'out_refund' ? 'C' : 'I',
    documentTypeVersion: ETA_DOCUMENT_VERSION,
    dateTimeIssued: `${move.invoice_date}T00:00:00Z`,
    taxpayerActivityCode: clean(company?.eta_activity_code),
    internalID: clean(move.name),
    ...(references.length ? { references } : {}),
    invoiceLines,
    totalDiscountAmount,
    totalSalesAmount,
    netAmount: r5(totalSalesAmount - totalDiscountAmount),
    taxTotals: [...taxTotals].map(([taxType, amount]) => ({ taxType, amount })),
    totalAmount: sum('total'),
    extraDiscountAmount: 0,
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
  return `"${String(value)}"`;
}

/** Download the unsigned ETA JSON of a posted customer invoice or credit note, for the signing tool. */
export function downloadEtaJson(db, moveOrId) {
  const move = typeof moveOrId === 'object' ? moveOrId : read(db, 'account.move', Number(moveOrId));
  const { document, errors } = buildEta(db, move);
  if (errors.length) throw new Error(`Cannot export to ETA:\n${errors.join('\n')}`);
  const safeName = String(move.name || `eta-${move.id}`).replace(/[^A-Za-z0-9._-]+/g, '_');
  return { db, download: { name: `${safeName}.eta.json`, content: JSON.stringify({ ...document, signatures: [] }, null, 2), type: 'application/json;charset=utf-8' } };
}
