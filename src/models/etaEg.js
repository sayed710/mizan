// Egyptian Tax Authority (ETA) e-invoice document v1.0: builder, validation, and the canonical serialization that is
// signed (CAdES-BES) before submission. Spec notes: sdk.invoicing.eta.gov.eg (documents/invoice-v1-0,
// document-serialization-approach). Signing and submission need the taxpayer's token and API credentials.
import { read, write } from '../orm.js';
import { findCompanyCurrencyRecord, documentCurrency, roundCurrency } from '../money.js';
import { commercialPartnerId, companyRoundingMethod, today, validDate } from './common.js';
import { countryIdFor } from './country.js';
import { documentCompany } from './company.js';
import { invoiceCurrencyRate } from './ledger.js';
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
/** ETA amounts carry at most 5 decimals. */
const r5 = (v) => {
  const n = Math.round((Number(v) || 0) * 1e5) / 1e5;
  return Object.is(n, -0) ? 0 : n;
};

const itemsAmount = (items, types) => r5(items.filter((i) => types.has(i.taxType)).reduce((s, i) => s + i.amount, 0));
const taxSum = (items) => r5(items.reduce((s, i) => s + (SUBTRACTED_TAX_TYPES.has(i.taxType) ? -i.amount : i.amount), 0));
/** An advance deduction is a negative down payment line: ETA items cannot be negative, so it is spread as a discount. */
const isAdvanceDeduction = (line) => Boolean(line.down_payment_key) && Number(line.qty) < 0;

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

function invoiceLine(db, move, line, ctx, errors) {
  const product = line.product_id ? read(db, 'product', line.product_id) : null;
  const name = clean(line.name) || clean(product?.name) || String(ctx.index + 1);
  const itemType = clean(product?.eta_item_type);
  const itemCode = clean(product?.eta_item_code);
  const unitType = unitCode(db, line);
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
  let taxes = 0;
  for (const component of computed.taxes) {
    const factor = taxRowsFactor(component, ctx.side);
    if (Math.abs(factor - 1) > 1e-6) errors.push(`Tax ${clean(component.tax_name) || component.tax_id} on line ${name} does not book its full amount, which ETA cannot represent`);
    const booked = component.amount * factor * ctx.mixed;
    const amountEgp = egp(ctx.mixed === 1 ? booked : roundCurrency(booked, ctx.docCurrency));
    const item = lineTaxItems(db, component, amountEgp, errors, name);
    if (!item) continue;
    taxableItems.push(item);
    taxes += SUBTRACTED_TAX_TYPES.has(item.taxType) ? -item.amount : item.amount;
  }
  const amountOf = (types) => itemsAmount(taxableItems, types);
  const totalTaxableFees = amountOf(TAXABLE_FEE_TYPES);
  const tableTax = amountOf(new Set(['T2', 'T3']));
  // ETA computes table tax (T2) on the net plus taxable fees and fixed table tax, and VAT on that plus all table tax.
  const fixedTableTax = amountOf(new Set(['T3']));
  const offBase = (item, base) => Math.abs(r5(base * item.rate / 100) - item.amount) > 0.01;
  for (const table of taxableItems.filter((i) => i.taxType === 'T2')) {
    if ((totalTaxableFees || fixedTableTax || valueDifference) && offBase(table, netTotal + valueDifference + totalTaxableFees + fixedTableTax)) errors.push(`Table tax on line ${name} must be computed on the net amount plus fees`);
  }
  for (const vat of taxableItems.filter((i) => i.taxType === 'T1')) {
    if ((totalTaxableFees || tableTax || valueDifference) && offBase(vat, netTotal + valueDifference + totalTaxableFees + tableTax)) errors.push(`VAT on line ${name} must be computed on the net amount plus fees and table tax`);
  }
  const key = JSON.stringify(computed.taxes.map((component) => component.tax_id ?? component.tax_name ?? null));
  const etaLine = {
    description: name,
    itemType,
    itemCode,
    unitType: unitType ?? '',
    quantity: r5(qty),
    internalCode: clean(product?.default_code) || String(line.product_id ?? ''),
    salesTotal,
    total: r5(netTotal + taxes),
    valueDifference,
    totalTaxableFees,
    netTotal,
    itemsDiscount: 0,
    unitValue: ctx.foreign
      ? { currencySold: ctx.currencyCode, amountSold: unitSold, amountEGP: unitEgp, currencyExchangeRate: exchangeRate }
      : { currencySold: 'EGP', amountEGP: unitEgp },
    // ETA checks amount = rate x salesTotal; a rate that cannot reproduce the amount (price-included taxes) is sent as 0.
    discount: { rate: Math.abs(r5(salesTotal * discountRate / 100) - discountAmount) <= 0.01 ? r5(discountRate) : 0, amount: discountAmount },
    taxableItems,
  };
  return { line: etaLine, key };
}

/** What a negative down payment line takes off: its net and each tax's amount in EGP, with the taxes it was posted with. */
function advanceDeduction(line, ctx) {
  const computed = computeLineTaxes(line, { currency: ctx.docCurrency, roundingMethod: ctx.roundingMethod, side: ctx.side });
  const egp = (docAmount) => r5(Math.abs(Number(docAmount) || 0) / ctx.rate);
  return {
    key: JSON.stringify(computed.taxes.map((component) => component.tax_id ?? component.tax_name ?? null)),
    net: egp(computed.untaxed),
    taxes: computed.taxes.map((component) => egp(component.amount * taxRowsFactor(component, ctx.side))),
  };
}

/** Spread each advance deduction over the lines taxed the same way, in proportion to their net, as extra line discount. */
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
    let netLeft = deduction.net;
    const taxLeft = [...deduction.taxes];
    targets.forEach((i, n) => {
      const line = lines[i];
      const share = pool ? line.netTotal / pool : 0;
      const last = n === targets.length - 1;
      const cut = Math.min(last ? netLeft : r5(deduction.net * share), line.netTotal);
      netLeft = r5(netLeft - cut);
      const taxableItems = line.taxableItems.map((item, j) => {
        const taxCut = last ? taxLeft[j] ?? 0 : r5((deduction.taxes[j] ?? 0) * share);
        taxLeft[j] = r5((taxLeft[j] ?? 0) - taxCut);
        return { ...item, amount: r5(item.amount - taxCut) };
      });
      const netTotal = r5(line.netTotal - cut);
      const amount = r5(line.discount.amount + cut);
      lines[i] = {
        ...line,
        netTotal,
        discount: { rate: line.salesTotal ? r5(amount * 100 / line.salesTotal) : 0, amount },
        taxableItems,
        totalTaxableFees: itemsAmount(taxableItems, TAXABLE_FEE_TYPES),
        total: r5(netTotal + taxSum(taxableItems)),
      };
    });
  }
  return lines;
}

/** Company-currency receivable booked by the posted document, or null before posting. */
function bookedReceivable(db, move) {
  const lines = (move.line_ids ?? []).filter((l) => l.account_id != null && read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable');
  return lines.length ? r5(Math.abs(lines.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0))) : null;
}

export const etaParties = (document) => JSON.stringify({ issuer: document.issuer, receiver: document.receiver, taxpayerActivityCode: document.taxpayerActivityCode });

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
    mixed: mixedDiscountFactor(move.invoice_payment_term_id ? read(db, 'account.payment.term', move.invoice_payment_term_id) : null),
  };
  if (!validDate(move.invoice_date)) errors.push('Set the invoice date');
  else if (move.invoice_date > today()) errors.push('ETA does not accept invoices dated in the future');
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
  const entries = regular.map((line, index) => invoiceLine(db, move, line, { ...ctx, index }, errors));
  const invoiceLines = deductAdvances(entries, deductions, errors);
  const taxTotals = new Map();
  for (const line of invoiceLines) for (const item of line.taxableItems) taxTotals.set(item.taxType, r5((taxTotals.get(item.taxType) ?? 0) + item.amount));
  const sum = (key) => r5(invoiceLines.reduce((s, l) => s + l[key], 0));
  const totalSalesAmount = sum('salesTotal');
  const totalDiscountAmount = r5(invoiceLines.reduce((s, l) => s + l.discount.amount, 0));
  const itemsTotal = sum('total');
  const receivable = bookedReceivable(db, move);
  // Domestic totals match to the piastre; foreign lines may each round once more on conversion.
  const tolerance = ctx.foreign ? 0.01 * invoiceLines.length : 0;
  // The posted receivable is the truth: what cash rounding took off the line totals is the document's extra discount.
  let extraDiscountAmount = 0;
  let explained = false;
  if (move.invoice_cash_rounding_id) {
    explained = true;
    const rounding = read(db, 'account.cash.rounding', move.invoice_cash_rounding_id);
    if (!rounding) errors.push('Cash rounding cannot be exported to ETA; remove it from the invoice');
    else if (receivable != null) {
      const diff = r5(receivable - itemsTotal);
      // A rounding moves the total by less than one rounding step; any larger gap is a real mismatch, not rounding.
      const step = r5((Number(rounding.rounding) || 0) / ctx.rate);
      // ETA has no negative extra discount, so a rounding that raises the total has no field to live in.
      if (diff > tolerance + 0.01) errors.push(`Cash rounding raises the total by ${diff}, which ETA cannot carry as a document adjustment`);
      else if (-diff > step + tolerance + 0.01) errors.push(`The ETA total ${itemsTotal} does not match the posted receivable ${receivable}`);
      else extraDiscountAmount = Math.max(-diff, 0);
    }
  }
  const totalAmount = r5(itemsTotal - extraDiscountAmount);
  if (!explained && receivable != null && Math.abs(receivable - totalAmount) > tolerance + 0.01) {
    errors.push(`The ETA total ${totalAmount} does not match the posted receivable ${receivable}`);
  }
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
