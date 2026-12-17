// PINT AE (UAE Peppol BIS Billing UBL 2.1) validation and XML builder for posted customer invoices & credit notes.
import { read, search, write } from '../orm.js';
import { escapeXml } from './taxExport.js';
import { currencyDecimalPlaces, documentCurrency, findCompanyCurrencyRecord, round, roundCurrency } from '../money.js';
import { commercialPartnerId, companyRoundingMethod, total, validDate } from './common.js';
import { documentCompany } from './company.js';
import { countryIdFor } from './country.js';
import { conversionRate } from './currency.js';
import { hasBookedInvoiceTotals, invoiceConversionDate, invoiceTaxDisplayGroups } from './ledger.js';
import { computeLineTaxes, isSectionOrNote } from './taxes.js';
import { uaeTaxCategory } from './uaeTaxes.js';

export const PINT_AE_CUSTOMIZATION_ID = 'urn:peppol:pint:billing-1@ae-1';
export const PINT_AE_PROFILE_ID = 'urn:peppol:bis:billing';
export const PINT_AE_ENDPOINT_SCHEME = '0235';
export const PINT_AE_EXPORT_ENDPOINT = '9900000099';
export const PINT_AE_DOMESTIC_NON_PEPPOL_ENDPOINT = '9900000098';

const UAE_TRN_RE = /^1\d{12}03$/;
const UAE_TIN_RE = /^1\d{9}$/;
const ENDPOINT_RE = /^\d{10}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

/** PINT AE IBR-128-AE Emirate codes, mapped from Mizan/Odoo state codes and Emirate names. */
export const UAE_EMIRATE_SUBENTITIES = new Map([
  ['AZ', 'AUH'], ['AUH', 'AUH'], ['ABU DHABI', 'AUH'],
  ['DU', 'DXB'], ['DXB', 'DXB'], ['DUBAI', 'DXB'],
  ['SH', 'SHJ'], ['SHJ', 'SHJ'], ['SHARJAH', 'SHJ'],
  ['AJ', 'AJM'], ['AJM', 'AJM'], ['AJMAN', 'AJM'],
  ['UQ', 'UAQ'], ['UAQ', 'UAQ'], ['UMM AL QUWAIN', 'UAQ'], ['UMM AL-QUWAIN', 'UAQ'],
  ['RK', 'RAK'], ['RAK', 'RAK'], ['RAS AL KHAIMAH', 'RAK'], ['RAS AL-KHAIMAH', 'RAK'],
  ['FU', 'FUJ'], ['FUJ', 'FUJ'], ['FUJAIRAH', 'FUJ'],
]);

const UOM_REC20_CODES = new Map([
  ['UNITS', 'C62'],
  ['UNIT', 'C62'],
  ['DOZENS', 'DZN'],
  ['KG', 'KGM'],
  ['G', 'GRM'],
  ['T', 'TNE'],
  ['M', 'MTR'],
  ['CM', 'CMT'],
  ['KM', 'KMT'],
  ['L', 'LTR'],
  ['ML', 'MLT'],
  ['HOURS', 'HUR'],
  ['HOUR', 'HUR'],
  ['DAYS', 'DAY'],
  ['DAY', 'DAY'],
]);

const clean = (v) => String(v ?? '').trim();
const randomUUID = () => globalThis.crypto.randomUUID();
const companyOrPartner = (company, partner, key) => (company && company[key] !== undefined ? company[key] : partner?.[key]);

function resolveCountryCode(db, ...records) {
  for (const rec of records) {
    if (!rec) continue;
    if (rec.country_id != null) {
      const countryRec = read(db, 'res.country', rec.country_id);
      if (countryRec?.code) return String(countryRec.code).toUpperCase();
    }
    const text = clean(rec.country);
    if (text) {
      const id = countryIdFor(db, text);
      if (id != null) {
        const countryRec = read(db, 'res.country', id);
        if (countryRec?.code) return String(countryRec.code).toUpperCase();
      }
      if (/^[A-Za-z]{2}$/.test(text)) return text.toUpperCase();
    }
  }
  return '';
}

function resolveStateInfo(db, ...records) {
  for (const rec of records) {
    if (!rec) continue;
    if (rec.state_id != null) {
      const st = read(db, 'res.country.state', rec.state_id);
      if (st) return { code: clean(st.code), name: clean(st.name), raw: clean(st.code || st.name) };
    }
    const text = clean(rec.state);
    if (text) return { code: text, name: text, raw: text };
  }
  return { code: '', name: '', raw: '' };
}

function resolveUaeEmirate(db, ...records) {
  const info = resolveStateInfo(db, ...records);
  if (!info.raw) return { present: false, code: null };
  const byCode = UAE_EMIRATE_SUBENTITIES.get(info.code.toUpperCase());
  const byName = UAE_EMIRATE_SUBENTITIES.get(info.name.toUpperCase());
  return { present: true, code: byCode ?? byName ?? null };
}

/** UN/ECE Rec 20 unit of a line: the unit's own code, a known default unit, or C62 for lines without a unit; null when unmapped. */
function resolveUomCode(db, line) {
  if (!line?.uom_id || !db) return 'C62';
  const uom = read(db, 'uom.uom', line.uom_id);
  return clean(uom?.unece_code).toUpperCase() || UOM_REC20_CODES.get(clean(uom?.name).toUpperCase()) || null;
}

function fmtMoney(amount, currency) {
  const digits = currencyDecimalPlaces(currency);
  const rounded = roundCurrency(Number(amount) || 0, currency);
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  return safe.toFixed(digits);
}

function fmtUnitPrice(amount, currency) {
  const minDigits = currencyDecimalPlaces(currency);
  const rounded = round(Number(amount) || 0, 6);
  const safe = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const fixed = safe.toFixed(6).replace(/0+$/, '');
  const [, frac = ''] = fixed.split('.');
  if (frac.length <= minDigits) return safe.toFixed(minDigits);
  return fixed;
}

function fmtQty(qty) {
  const num = round(Number(qty) || 0, 6);
  const safe = Object.is(num, -0) || num === 0 ? 0 : num;
  return String(safe);
}

/** Whether `companyOrMove` belongs to a UAE company (chart template, return template, or AE country). */
export function isUaeCompany(db, companyOrMove) {
  if (!companyOrMove) return false;
  const company = Object.hasOwn(companyOrMove, 'move_type')
    ? (db ? documentCompany(db, companyOrMove) : null)
    : companyOrMove;
  if (!company) return false;
  if (company.chart_template === 'ae' || company.tax_return_template === 'ae_vat') return true;
  const partner = db && company.partner_id ? read(db, 'res.partner', company.partner_id) : null;
  return resolveCountryCode(db, company, partner) === 'AE';
}

function resolveMove(db, moveOrId) {
  if (!moveOrId) return null;
  if (typeof moveOrId === 'object') return moveOrId;
  return db ? read(db, 'account.move', moveOrId) : null;
}

/** Document-to-AED rate: the invoice's own rate when the books are in AED, else the dated conversion. */
function aedRate(db, move, company, docCurrency, aedCurrency) {
  if (docCurrency.id === aedCurrency.id) return 1;
  const own = findCompanyCurrencyRecord(db, company.id);
  if (own?.id === aedCurrency.id && Number(move.invoice_currency_rate) > 0) return 1 / Number(move.invoice_currency_rate);
  try {
    const rate = conversionRate(db, docCurrency.id, aedCurrency.id, invoiceConversionDate(move), company.id);
    return Number.isFinite(rate) && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}

function resolveAedContext(db, move, company, docCurrency, taxTotalDoc, taxInclusiveDoc) {
  const docCode = clean(docCurrency?.name).toUpperCase();
  if (docCode === 'AED') {
    return { aedCurrency: docCurrency, rateToAed: 1, taxAmountAed: taxTotalDoc, totalInclVatAed: taxInclusiveDoc, error: null };
  }
  const aedCurrency = (db?.records?.['res.currency'] ?? []).find((c) => c.name === 'AED') ?? null;
  if (!aedCurrency) {
    return { aedCurrency: null, rateToAed: null, taxAmountAed: null, totalInclVatAed: null, error: 'Configure the AED currency before exporting PINT AE e-invoices' };
  }
  const rateToAed = aedRate(db, move, company, docCurrency, aedCurrency);
  if (!rateToAed) {
    return { aedCurrency, rateToAed: null, taxAmountAed: null, totalInclVatAed: null, error: 'Configure an AED exchange rate for this document currency' };
  }
  const own = findCompanyCurrencyRecord(db, company.id);
  if (own?.id === aedCurrency.id && move.state === 'posted' && hasBookedInvoiceTotals(db, move)) {
    // Books in AED: the booked tax and receivable are the AED amounts.
    const roundingMethod = companyRoundingMethod(db, company.id);
    const displayInfo = invoiceTaxDisplayGroups(db, move, move.invoice_line_ids ?? [], { roundingMethod });
    const receivableNet = (move.line_ids ?? [])
      .filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable')
      .reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
    return {
      aedCurrency,
      rateToAed,
      taxAmountAed: roundCurrency(displayInfo.totalTaxCompany, aedCurrency),
      totalInclVatAed: roundCurrency(Math.abs(receivableNet), aedCurrency),
      error: null,
    };
  }
  return {
    aedCurrency,
    rateToAed,
    taxAmountAed: roundCurrency(taxTotalDoc * rateToAed, aedCurrency),
    totalInclVatAed: roundCurrency(taxInclusiveDoc * rateToAed, aedCurrency),
    error: null,
  };
}

function buildContext(db, moveOrId) {
  const errors = [];
  const move = resolveMove(db, moveOrId);
  if (!move) {
    return { errors: ['Document not found'] };
  }
  if (!['out_invoice', 'out_refund'].includes(move.move_type)) {
    return { errors: ['Only customer invoices and credit notes can be exported as PINT AE e-invoices'] };
  }
  if (move.state !== 'posted') {
    return { errors: ['Only posted customer invoices and credit notes can be exported as PINT AE e-invoices'] };
  }
  const company = documentCompany(db, move);
  if (!company) {
    return { errors: ['Company not found for this document'] };
  }
  if (!isUaeCompany(db, company)) {
    return { errors: ['PINT AE e-invoice export is only available for UAE companies'] };
  }

  const docNumber = clean(move.name);
  if (!docNumber || docNumber === '/') errors.push('Document number is missing');
  const issueDate = clean(move.invoice_date || move.date);
  if (!validDate(issueDate)) errors.push('Document issue date is missing');

  let docCurrency = null;
  try {
    docCurrency = documentCurrency(db, move);
  } catch {
    docCurrency = null;
  }
  const docCurrencyCode = clean(docCurrency?.name).toUpperCase();
  if (!docCurrency || !ISO_CURRENCY_RE.test(docCurrencyCode)) {
    errors.push('Document currency must be a valid 3-letter ISO currency code');
  }

  // Seller (document company + fallback to linked partner only when field group is unset on company).
  const companyPartner = company.partner_id ? read(db, 'res.partner', company.partner_id) : null;
  const hasCompanyCountry = company.country_id !== undefined || company.country !== undefined;
  const hasCompanyState = company.state_id !== undefined || company.state !== undefined;
  const sellerRecord = {
    name: companyOrPartner(company, companyPartner, 'name'),
    country_id: hasCompanyCountry ? company.country_id : companyPartner?.country_id,
    country: hasCompanyCountry ? company.country : companyPartner?.country,
    state_id: hasCompanyState ? company.state_id : companyPartner?.state_id,
    state: hasCompanyState ? company.state : companyPartner?.state,
    vat: companyOrPartner(company, companyPartner, 'vat'),
    street: companyOrPartner(company, companyPartner, 'street'),
    street2: companyOrPartner(company, companyPartner, 'street2'),
    city: companyOrPartner(company, companyPartner, 'city'),
    zip: companyOrPartner(company, companyPartner, 'zip'),
    email: companyOrPartner(company, companyPartner, 'email'),
    phone: companyOrPartner(company, companyPartner, 'phone'),
  };
  const sellerName = clean(sellerRecord.name);
  if (!sellerName) errors.push('Seller name is missing');
  const sellerCountryCode = resolveCountryCode(db, sellerRecord);
  if (sellerCountryCode !== 'AE') errors.push('Seller country must be United Arab Emirates (AE)');
  // A VAT-registered seller is identified by its TRN; a seller without one by its 10-digit TIN.
  const sellerVat = clean(sellerRecord.vat);
  const sellerTin = clean(company.pint_ae_tin);
  if (sellerVat) {
    if (!UAE_TRN_RE.test(sellerVat)) errors.push('Seller TRN must be a valid 15-digit UAE TRN');
  } else if (sellerTin) {
    if (!UAE_TIN_RE.test(sellerTin)) errors.push('Seller TIN must be 10 digits starting with 1');
  } else {
    errors.push('Seller TRN is missing');
  }
  const sellerStreet = clean(sellerRecord.street);
  if (!sellerStreet) errors.push('Seller street address is missing');
  const sellerStreet2 = clean(sellerRecord.street2);
  const sellerCity = clean(sellerRecord.city);
  if (!sellerCity) errors.push('Seller city is missing');
  const sellerZip = clean(sellerRecord.zip);
  const sellerEmirate = resolveUaeEmirate(db, sellerRecord);
  if (!sellerEmirate.present) errors.push('Seller emirate is missing');
  else if (!sellerEmirate.code) errors.push('Seller emirate is not a valid UAE emirate');
  // Legal registration is declared on the company, never derived from another identifier.
  const sellerRegistry = clean(company.company_registry);
  const sellerRegistryType = clean(company.pint_ae_legal_id_type);
  const sellerRegistryAuthority = clean(company.pint_ae_legal_authority);
  // IBR-150-AE: a seller with a UAE endpoint (0235) declares its legal registration.
  if (!sellerRegistry) errors.push('Seller legal registration is missing');
  else if (!sellerRegistryType) errors.push('Seller registration type is missing');
  // IBR-172-AE / IBR-012-AE: a trade license names its authority, a passport its issuing country.
  if (sellerRegistryType === 'TL' && !sellerRegistryAuthority) errors.push('Seller trade license authority is missing');
  if (sellerRegistryType === 'PAS' && !sellerRegistryAuthority) errors.push('Seller passport issuing country is missing');
  const sellerEmail = clean(sellerRecord.email);
  const sellerPhone = clean(sellerRecord.phone);

  // Buyer: the legal entity (commercial partner) carries name, TRN and registration; the invoiced contact the address.
  const partner = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  const commPartnerId = partner ? commercialPartnerId(db, partner.id) : null;
  const legalBuyer = (commPartnerId && commPartnerId !== partner?.id ? read(db, 'res.partner', commPartnerId) : null) ?? partner;
  const contactOr = (key) => clean(partner?.[key] || legalBuyer?.[key]);
  const buyerName = clean(legalBuyer?.name);
  const buyerCountryCode = resolveCountryCode(db, partner, legalBuyer);
  const buyerVat = clean(legalBuyer?.vat);
  const buyerStreet = contactOr('street');
  const buyerStreet2 = contactOr('street2');
  const buyerCity = contactOr('city');
  const buyerZip = contactOr('zip');
  const buyerEmail = contactOr('email');
  const buyerPhone = contactOr('phone');
  const buyerRegistry = clean(legalBuyer?.company_registry || legalBuyer?.ref);
  const buyerRegistryType = clean(legalBuyer?.pint_ae_legal_id_type);
  const buyerRegistryAuthority = clean(legalBuyer?.pint_ae_legal_authority);
  if (buyerRegistryType === 'TL' && !buyerRegistryAuthority) errors.push('Customer trade license authority is missing');
  if (buyerRegistryType === 'PAS' && !buyerRegistryAuthority) errors.push('Customer passport issuing country is missing');
  let buyerSubentity = '';

  if (!partner) {
    errors.push('Customer is missing');
  } else {
    if (!buyerName) errors.push('Customer name is missing');
    if (!buyerCountryCode) errors.push('Customer country is missing');
    if (!buyerStreet) errors.push('Customer street address is missing');
    if (!buyerCity) errors.push('Customer city is missing');
    if (buyerCountryCode === 'AE') {
      const buyerEmirate = resolveUaeEmirate(db, partner, legalBuyer);
      if (!buyerEmirate.present) errors.push('Customer emirate is missing');
      else if (!buyerEmirate.code) errors.push('Customer emirate is not a valid UAE emirate');
      else buyerSubentity = buyerEmirate.code;
    } else if (buyerCountryCode) {
      const st = resolveStateInfo(db, partner, legalBuyer);
      if (!st.raw) errors.push('Customer country subdivision is missing');
      else buyerSubentity = st.raw;
    }
  }
  // Routing: the buyer's declared endpoint, else the TIN inside its UAE TRN, else the reporting-only addresses.
  const declaredEndpoint = clean(legalBuyer?.pint_ae_endpoint || partner?.pint_ae_endpoint);
  if (declaredEndpoint && !ENDPOINT_RE.test(declaredEndpoint)) errors.push('Customer e-invoicing endpoint must be 10 digits');
  // ponytail: 9900000099 (export) and 9900000098 (domestic buyer without TRN) follow the FTA reporting-only
  // addresses; confirm against the published PINT AE endpoint list before relying on them for live exchange.
  const buyerEndpoint = declaredEndpoint
    || (buyerVat && buyerCountryCode === 'AE' && UAE_TRN_RE.test(buyerVat) ? buyerVat.slice(0, 10) : '')
    || (buyerCountryCode !== 'AE' ? PINT_AE_EXPORT_ENDPOINT : PINT_AE_DOMESTIC_NON_PEPPOL_ENDPOINT);
  // IBR-149-AE: an endpoint outside the TIN (1...) and reporting (9...) ranges needs the buyer's legal registration.
  if (declaredEndpoint && !/^[19]/.test(declaredEndpoint) && !buyerRegistry) errors.push('Customer legal registration is missing');

  // Credit note reason and the invoice it corrects (IBR-158-AE, IBR-055-AE): only a volume discount stands alone.
  const isCreditNote = move.move_type === 'out_refund';
  const creditReason = isCreditNote ? clean(move.pint_ae_credit_reason) : '';
  if (isCreditNote && !creditReason) errors.push('Set the credit note reason before exporting a PINT AE credit note');
  const originMove = isCreditNote && creditReason !== 'VD' && move.reversed_entry_id ? read(db, 'account.move', move.reversed_entry_id) : null;
  const originValid = Boolean(originMove
    && originMove.move_type === 'out_invoice'
    && originMove.state === 'posted'
    && originMove.partner_id != null
    && (originMove.company_id ?? 1) === (move.company_id ?? 1)
    && commercialPartnerId(db, originMove.partner_id) === commPartnerId);
  if (isCreditNote && creditReason && creditReason !== 'VD' && !originValid) {
    errors.push('Credit note must reference the original posted invoice of the same customer');
  }
  const billingRefId = originValid ? clean(originMove.name) : '';
  const billingRefDate = originValid ? clean(originMove.invoice_date || originMove.date) : '';

  // Lines & tax categorization.
  const side = isCreditNote ? 'refund' : 'invoice';
  const roundingMethod = companyRoundingMethod(db, company.id);
  const productLines = (move.invoice_line_ids ?? []).filter((l) => !isSectionOrNote(l));
  if (!productLines.length) {
    errors.push('Document must have at least one invoice line');
  }

  const parsedLines = [];
  let hasNegativePrice = false;
  for (let i = 0; i < productLines.length; i++) {
    const line = productLines[i];
    const prod = line.product_id ? read(db, 'product', line.product_id) : null;
    const itemName = clean(prod?.name || line.name || `Line ${i + 1}`);
    const description = clean(line.name || prod?.name);
    const lineLabel = clean(line.name || prod?.name || `${i + 1}`);
    if (Number(line.price_unit) < 0) {
      hasNegativePrice = true;
    }
    const taxInfo = uaeTaxCategory(db, line, { side, use: 'sale', companyId: company.id });
    if (!taxInfo) {
      errors.push(`Unsupported or missing UAE tax on line "${lineLabel}"`);
      continue;
    }
    const computed = docCurrency
      ? computeLineTaxes(line, { currency: docCurrency, roundingMethod, side })
      : { untaxed: 0, tax: 0, total: 0, taxes: [] };
    const lineExt = docCurrency ? roundCurrency(computed.untaxed, docCurrency) : 0;
    const qty = Number(line.qty) || 0;
    const discount = Number(line.discount) || 0;
    const priceUnit = Number(line.price_unit) || 0;
    const netUnitExVat = qty !== 0 ? computed.untaxed / qty : priceUnit * (1 - discount / 100);
    const hasPriceDiscount = discount > 0 && netUnitExVat >= 0;
    const grossUnitExVat = hasPriceDiscount && discount < 100
      ? netUnitExVat / (1 - discount / 100)
      : (hasPriceDiscount ? priceUnit : netUnitExVat);
    const unitDiscount = hasPriceDiscount ? Math.max(0, grossUnitExVat - netUnitExVat) : 0;
    const exemptionReason = taxInfo.category === 'E'
      ? (clean(taxInfo.tax.invoice_legal_notes) || 'Exempt from VAT')
      : '';
    const exemptionReasonCode = taxInfo.category === 'E'
      ? clean(taxInfo.tax.tax_exemption_reason_code)
      : '';

    if (taxInfo.category === 'E' && !exemptionReasonCode) errors.push(`Set the VAT exemption reason code of the tax on line "${lineLabel}"`);
    const unitCode = resolveUomCode(db, line);
    if (!unitCode) {
      errors.push(`Set the UN/ECE code of the unit of measure on line "${lineLabel}"`);
      continue;
    }
    parsedLines.push({
      id: String(i + 1),
      qty,
      unitCode,
      lineExtensionAmount: lineExt,
      itemName,
      description,
      category: taxInfo.category,
      percent: taxInfo.percent,
      exemptionReason,
      exemptionReasonCode,
      taxAmountRaw: computed.tax,
      netUnitExVat,
      unitDiscount,
      hasPriceDiscount,
    });
  }
  if (hasNegativePrice) {
    errors.push('Line unit price cannot be negative');
  }
  if (!sellerVat && parsedLines.some((l) => l.category !== 'O')) {
    errors.push('A seller without a TRN can only export out-of-scope supplies');
  }

  // Buyer TRN validation (after line categories are known).
  if (partner) {
    const isB2bUae = buyerCountryCode === 'AE' && legalBuyer?.is_company === true;
    const requiresBuyerTrn = isB2bUae && parsedLines.some((l) => l.category === 'S' || l.category === 'AE');
    if (requiresBuyerTrn && !buyerVat) {
      errors.push('Customer TRN is required for B2B UAE supplies');
    } else if (buyerVat && buyerCountryCode === 'AE' && !UAE_TRN_RE.test(buyerVat)) {
      errors.push('Customer TRN must be a valid 15-digit UAE TRN');
    }
  }

  // Tax subtotals & document totals.
  let subtotals = [];
  let lineExtensionTotal = 0;
  let taxTotalDoc = 0;
  let taxInclusiveDoc = 0;
  let payableRoundingDoc = 0;
  let prepaidDoc = 0;
  let payableDoc = 0;
  let aedContext = { aedCurrency: docCurrency, taxAmountAed: 0, totalInclVatAed: 0, error: null };

  if (docCurrency && parsedLines.length > 0 && errors.length === 0) {
    lineExtensionTotal = roundCurrency(parsedLines.reduce((s, l) => s + l.lineExtensionAmount, 0), docCurrency);
    const byKey = new Map();
    for (const l of parsedLines) {
      const key = `${l.category}|${l.percent ?? ''}|${l.exemptionReasonCode}|${l.exemptionReason}`;
      const cur = byKey.get(key) ?? {
        category: l.category,
        percent: l.percent,
        exemptionReasonCode: l.exemptionReasonCode,
        exemptionReason: l.exemptionReason,
        taxableAmount: 0,
        rawTaxSum: 0,
      };
      cur.taxableAmount = roundCurrency(cur.taxableAmount + l.lineExtensionAmount, docCurrency);
      cur.rawTaxSum += l.taxAmountRaw;
      byKey.set(key, cur);
    }

    // IBR-S-09: a category's VAT is its taxable amount times its rate; the booked total's rounding difference
    // stays in the payable rounding amount, so the amount due still matches the books.
    subtotals = [...byKey.values()].map((st) => ({
      ...st,
      taxAmount: st.category === 'S' ? roundCurrency((st.taxableAmount * Number(st.percent)) / 100, docCurrency) : 0,
    }));

    taxTotalDoc = roundCurrency(subtotals.reduce((s, st) => s + st.taxAmount, 0), docCurrency);
    taxInclusiveDoc = roundCurrency(lineExtensionTotal + taxTotalDoc, docCurrency);
    const mizanTotal = total(move, db);
    payableRoundingDoc = mizanTotal != null ? roundCurrency(mizanTotal - taxInclusiveDoc, docCurrency) : 0;
    const rawPaid = !isCreditNote ? (Number(move.amount_paid) || 0) : 0;
    const effectiveTotal = roundCurrency(taxInclusiveDoc + payableRoundingDoc, docCurrency);
    prepaidDoc = rawPaid > 0 ? roundCurrency(Math.min(effectiveTotal, rawPaid), docCurrency) : 0;
    payableDoc = roundCurrency(taxInclusiveDoc - prepaidDoc + payableRoundingDoc, docCurrency);

    aedContext = resolveAedContext(db, move, company, docCurrency, taxTotalDoc, effectiveTotal);
    if (aedContext.error) errors.push(aedContext.error);
  } else if (docCurrency && docCurrencyCode !== 'AED') {
    // Still surface missing AED rate / currency errors during validation even if other errors exist.
    const aedCheck = resolveAedContext(db, move, company, docCurrency, 0, 0);
    if (aedCheck.error) errors.push(aedCheck.error);
  }

  // Exports name the actual ship-to address (IBR-152-AE): the sale order's delivery contact, else the invoiced contact.
  const isExport = Boolean(buyerCountryCode) && buyerCountryCode !== 'AE';
  let delivery = null;
  if (isExport && partner) {
    const order = clean(move.invoice_origin) ? search(db, 'sale.order').find((o) => o.name === clean(move.invoice_origin) && (o.company_id ?? 1) === (move.company_id ?? 1)) : null;
    const shipTo = (order?.partner_shipping_id != null ? read(db, 'res.partner', order.partner_shipping_id) : null) ?? partner;
    const shipCountry = resolveCountryCode(db, shipTo);
    const shipState = resolveStateInfo(db, shipTo);
    delivery = {
      street: clean(shipTo.street),
      street2: clean(shipTo.street2),
      city: clean(shipTo.city),
      zip: clean(shipTo.zip),
      subentity: shipState.raw,
      countryCode: shipCountry,
    };
    if (!delivery.street || !delivery.city || !delivery.subentity) errors.push('Export delivery address needs street, city and country subdivision');
    if (!shipCountry || shipCountry === 'AE') errors.push('Export delivery address must be outside the UAE');
  }

  // Credit transfer needs the payee account (IBR-192-AE); without one the instrument is left undefined.
  const bank = move.partner_bank_id != null ? read(db, 'res.partner.bank', move.partner_bank_id) : null;
  const payeeAccount = clean(bank?.account_number || company.company_iban).replace(/\s+/g, '');

  // IBR-151-AE: a document of only exempt/out-of-scope lines is the 480/81 kind,
  // which needs the customer's legal registration and its type (IBR-136-AE, IBR-180-AE).
  const allOutOfScope = parsedLines.length > 0 && parsedLines.every((l) => l.category === 'E' || l.category === 'O');
  if (allOutOfScope && (!buyerRegistry || !buyerRegistryType)) errors.push('Customer legal registration and its type are required when every line is exempt or out of scope');

  return {
    errors,
    data: errors.length ? null : {
      move,
      isCreditNote,
      company,
      docNumber,
      issueDate,
      dueDate: !isCreditNote && validDate(clean(move.invoice_date_due)) ? clean(move.invoice_date_due) : '',
      uuid: clean(move.pint_ae_uuid),
      creditReason,
      delivery,
      payeeAccount,
      docCurrency,
      docCurrencyCode,
      isExport,
      allOutOfScope,
      seller: {
        name: sellerName,
        vat: sellerVat,
        tin: sellerVat ? sellerVat.slice(0, 10) : sellerTin,
        street: sellerStreet,
        street2: sellerStreet2,
        city: sellerCity,
        zip: sellerZip,
        subentity: sellerEmirate.code,
        countryCode: sellerCountryCode,
        registry: sellerRegistry,
        registryType: sellerRegistryType,
        registryAuthority: sellerRegistryAuthority,
        email: sellerEmail,
        phone: sellerPhone,
      },
      buyer: {
        name: buyerName,
        vat: buyerVat,
        endpointId: buyerEndpoint,
        street: buyerStreet,
        street2: buyerStreet2,
        city: buyerCity,
        zip: buyerZip,
        subentity: buyerSubentity,
        countryCode: buyerCountryCode,
        registry: buyerRegistry,
        registryType: buyerRegistryType,
        registryAuthority: buyerRegistryAuthority,
        email: buyerEmail,
        phone: buyerPhone,
      },
      billingRefId,
      billingRefDate,
      parsedLines,
      subtotals,
      lineExtensionTotal,
      taxTotalDoc,
      taxInclusiveDoc,
      payableRoundingDoc,
      prepaidDoc,
      payableDoc,
      aedContext,
    },
  };
}

/** Return the list of PINT AE validation errors for a document before building XML. */
export function validatePintAeDocument(db, moveOrId) {
  return buildContext(db, moveOrId).errors;
}

function renderParty({ name, endpointId, vat, taxSchemeId = 'VAT', street, street2, city, zip, subentity, countryCode, legalCompanyId, legalSchemeId, legalAgencyId, legalAgencyName, partyId, partyIdSchemeId, email, phone }) {
  const lines = [
    '    <cac:Party>',
    `      <cbc:EndpointID schemeID="${escapeXml(PINT_AE_ENDPOINT_SCHEME, { attribute: true })}">${escapeXml(endpointId)}</cbc:EndpointID>`,
  ];
  if (partyId) {
    const schemeAttr = partyIdSchemeId ? ` schemeID="${escapeXml(partyIdSchemeId, { attribute: true })}"` : '';
    lines.push('      <cac:PartyIdentification>', `        <cbc:ID${schemeAttr}>${escapeXml(partyId)}</cbc:ID>`, '      </cac:PartyIdentification>');
  }
  lines.push(
    '      <cac:PartyName>',
    `        <cbc:Name>${escapeXml(name)}</cbc:Name>`,
    '      </cac:PartyName>',
    '      <cac:PostalAddress>',
    `        <cbc:StreetName>${escapeXml(street)}</cbc:StreetName>`,
    ...(street2 ? [`        <cbc:AdditionalStreetName>${escapeXml(street2)}</cbc:AdditionalStreetName>`] : []),
    `        <cbc:CityName>${escapeXml(city)}</cbc:CityName>`,
    ...(zip ? [`        <cbc:PostalZone>${escapeXml(zip)}</cbc:PostalZone>`] : []),
    `        <cbc:CountrySubentity>${escapeXml(subentity)}</cbc:CountrySubentity>`,
    '        <cac:Country>',
    `          <cbc:IdentificationCode>${escapeXml(countryCode)}</cbc:IdentificationCode>`,
    '        </cac:Country>',
    '      </cac:PostalAddress>',
  );
  if (vat) {
    lines.push(
      '      <cac:PartyTaxScheme>',
      `        <cbc:CompanyID>${escapeXml(vat)}</cbc:CompanyID>`,
      '        <cac:TaxScheme>',
      `          <cbc:ID>${escapeXml(taxSchemeId)}</cbc:ID>`,
      '        </cac:TaxScheme>',
      '      </cac:PartyTaxScheme>',
    );
  }
  lines.push(
    '      <cac:PartyLegalEntity>',
    `        <cbc:RegistrationName>${escapeXml(name)}</cbc:RegistrationName>`,
    ...(legalCompanyId ? [`        <cbc:CompanyID${[
      legalSchemeId ? ` schemeID="${escapeXml(legalSchemeId, { attribute: true })}"` : '',
      legalAgencyId ? ` schemeAgencyID="${escapeXml(legalAgencyId, { attribute: true })}"` : '',
      legalAgencyName ? ` schemeAgencyName="${escapeXml(legalAgencyName, { attribute: true })}"` : '',
    ].join('')}>${escapeXml(legalCompanyId)}</cbc:CompanyID>`] : []),
    '      </cac:PartyLegalEntity>',
  );
  if (phone || email) {
    lines.push(
      '      <cac:Contact>',
      ...(phone ? [`        <cbc:Telephone>${escapeXml(phone)}</cbc:Telephone>`] : []),
      ...(email ? [`        <cbc:ElectronicMail>${escapeXml(email)}</cbc:ElectronicMail>`] : []),
      '      </cac:Contact>',
    );
  }
  lines.push('    </cac:Party>');
  return lines;
}

function renderTaxCategory(tagName, { category, percent, exemptionReasonCode, exemptionReason }, indent = '      ') {
  const lines = [
    `${indent}<cac:${tagName}>`,
    `${indent}  <cbc:ID>${escapeXml(category)}</cbc:ID>`,
  ];
  if (category !== 'O' && category !== 'E' && percent != null) {
    lines.push(`${indent}  <cbc:Percent>${escapeXml(String(Number(percent)))}</cbc:Percent>`);
  }
  if (category === 'E') {
    if (exemptionReasonCode) {
      lines.push(`${indent}  <cbc:TaxExemptionReasonCode>${escapeXml(exemptionReasonCode)}</cbc:TaxExemptionReasonCode>`);
    }
    if (exemptionReason) {
      lines.push(`${indent}  <cbc:TaxExemptionReason>${escapeXml(exemptionReason)}</cbc:TaxExemptionReason>`);
    }
  }
  lines.push(
    `${indent}  <cac:TaxScheme>`,
    `${indent}    <cbc:ID>VAT</cbc:ID>`,
    `${indent}  </cac:TaxScheme>`,
    `${indent}</cac:${tagName}>`,
  );
  return lines;
}

/** Build the PINT AE UBL 2.1 XML string for a posted customer invoice or credit note of a UAE company. */
export function buildPintAeXml(db, moveOrId) {
  const { errors, data } = buildContext(db, moveOrId);
  if (errors.length) {
    throw new Error(errors.join('\n'));
  }

  const {
    move,
    isCreditNote,
    docNumber,
    issueDate,
    dueDate,
    uuid,
    creditReason,
    delivery,
    payeeAccount,
    docCurrency,
    docCurrencyCode,
    isExport,
    allOutOfScope,
    seller,
    buyer,
    billingRefId,
    billingRefDate,
    parsedLines,
    subtotals,
    lineExtensionTotal,
    taxTotalDoc,
    taxInclusiveDoc,
    payableRoundingDoc,
    prepaidDoc,
    payableDoc,
    aedContext,
  } = data;

  const rootTag = isCreditNote ? 'CreditNote' : 'Invoice';
  const rootNs = isCreditNote
    ? 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2'
    : 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2';
  const typeCodeTag = isCreditNote ? 'CreditNoteTypeCode' : 'InvoiceTypeCode';
  const typeCode = isCreditNote ? (allOutOfScope ? '81' : '381') : (allOutOfScope ? '480' : '380');
  const lineTag = isCreditNote ? 'CreditNoteLine' : 'InvoiceLine';
  const qtyTag = isCreditNote ? 'CreditedQuantity' : 'InvoicedQuantity';
  const profileExecutionId = isExport ? '00000001' : '00000000';
  const currAttr = `currencyID="${escapeXml(docCurrencyCode, { attribute: true })}"`;
  const noteText = clean(move.narration || move.ref);
  const buyerRef = clean(move.ref || move.payment_reference || docNumber);

  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${rootTag} xmlns="${rootNs}" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">`,
    `  <cbc:CustomizationID>${escapeXml(PINT_AE_CUSTOMIZATION_ID)}</cbc:CustomizationID>`,
    `  <cbc:ProfileID>${escapeXml(PINT_AE_PROFILE_ID)}</cbc:ProfileID>`,
    `  <cbc:ProfileExecutionID>${profileExecutionId}</cbc:ProfileExecutionID>`,
    `  <cbc:ID>${escapeXml(docNumber)}</cbc:ID>`,
    `  <cbc:UUID>${escapeXml(uuid || randomUUID())}</cbc:UUID>`,
    `  <cbc:IssueDate>${escapeXml(issueDate)}</cbc:IssueDate>`,
    ...(dueDate ? [`  <cbc:DueDate>${escapeXml(dueDate)}</cbc:DueDate>`] : []),
    `  <cbc:${typeCodeTag}>${typeCode}</cbc:${typeCodeTag}>`,
    ...(noteText ? [`  <cbc:Note>${escapeXml(noteText)}</cbc:Note>`] : []),
    `  <cbc:DocumentCurrencyCode>${escapeXml(docCurrencyCode)}</cbc:DocumentCurrencyCode>`,
    ...(docCurrencyCode !== 'AED' ? ['  <cbc:TaxCurrencyCode>AED</cbc:TaxCurrencyCode>'] : []),
    `  <cbc:BuyerReference>${escapeXml(buyerRef)}</cbc:BuyerReference>`,
  ];

  if (isCreditNote) {
    out.push(
      '  <cac:DiscrepancyResponse>',
      `    <cbc:ResponseCode>${escapeXml(creditReason)}</cbc:ResponseCode>`,
      '  </cac:DiscrepancyResponse>',
    );
  }

  if (!isCreditNote && clean(move.invoice_origin)) {
    out.push(
      '  <cac:OrderReference>',
      `    <cbc:ID>${escapeXml(clean(move.invoice_origin))}</cbc:ID>`,
      '  </cac:OrderReference>',
    );
  }

  if (isCreditNote && billingRefId) {
    out.push(
      '  <cac:BillingReference>',
      '    <cac:InvoiceDocumentReference>',
      `      <cbc:ID>${escapeXml(billingRefId)}</cbc:ID>`,
      ...(validDate(billingRefDate) ? [`      <cbc:IssueDate>${escapeXml(billingRefDate)}</cbc:IssueDate>`] : []),
      '    </cac:InvoiceDocumentReference>',
      '  </cac:BillingReference>',
    );
  }

  if (docCurrencyCode !== 'AED') {
    out.push(
      '  <cac:AdditionalDocumentReference>',
      '    <cbc:ID>AED</cbc:ID>',
      '    <cbc:DocumentTypeCode>aedtotal-incl-vat</cbc:DocumentTypeCode>',
      `    <cbc:DocumentDescription>${fmtMoney(aedContext.totalInclVatAed, aedContext.aedCurrency)}</cbc:DocumentDescription>`,
      '  </cac:AdditionalDocumentReference>',
    );
  }

  out.push(
    '  <cac:AccountingSupplierParty>',
    ...renderParty({
      name: seller.name,
      endpointId: seller.tin,
      // A seller without a TRN registers its TIN under a non-VAT scheme (IBR-178-AE).
      vat: seller.vat || seller.tin,
      // ponytail: 'TIN' is not named by PINT AE (any non-VAT code passes IBR-178-AE); confirm the literal with the FTA.
      taxSchemeId: seller.vat ? 'VAT' : 'TIN',
      street: seller.street,
      street2: seller.street2,
      city: seller.city,
      zip: seller.zip,
      subentity: seller.subentity,
      countryCode: seller.countryCode,
      legalCompanyId: seller.registry,
      legalAgencyId: seller.registryType,
      legalAgencyName: ['TL', 'PAS'].includes(seller.registryType) ? seller.registryAuthority : '',
      partyId: seller.vat || seller.tin,
      partyIdSchemeId: PINT_AE_ENDPOINT_SCHEME,
      email: seller.email,
      phone: seller.phone,
    }),
    '  </cac:AccountingSupplierParty>',
    '  <cac:AccountingCustomerParty>',
    ...renderParty({
      name: buyer.name,
      endpointId: buyer.endpointId,
      vat: buyer.vat,
      street: buyer.street,
      street2: buyer.street2,
      city: buyer.city,
      zip: buyer.zip,
      subentity: buyer.subentity,
      countryCode: buyer.countryCode,
      // IBR-180-AE: the legal registration goes out only with its type (BTAE-16); the TRN is in PartyTaxScheme.
      legalCompanyId: buyer.registryType ? buyer.registry : '',
      legalAgencyId: buyer.registry ? buyer.registryType : '',
      legalAgencyName: buyer.registry && ['TL', 'PAS'].includes(buyer.registryType) ? buyer.registryAuthority : '',
      // IBR-135-AE: without a TRN the registration also identifies the buyer (IBT-046).
      partyId: !buyer.vat ? buyer.registry : '',
      partyIdSchemeId: undefined,
      email: buyer.email,
      phone: buyer.phone,
    }),
    '  </cac:AccountingCustomerParty>',
  );

  const deliveryDate = validDate(clean(move.delivery_date)) ? clean(move.delivery_date) : '';
  if (deliveryDate || delivery) {
    out.push(
      '  <cac:Delivery>',
      ...(deliveryDate ? [`    <cbc:ActualDeliveryDate>${escapeXml(deliveryDate)}</cbc:ActualDeliveryDate>`] : []),
      ...(delivery ? [
        '    <cac:DeliveryLocation>',
        '      <cac:Address>',
        `        <cbc:StreetName>${escapeXml(delivery.street)}</cbc:StreetName>`,
        ...(delivery.street2 ? [`        <cbc:AdditionalStreetName>${escapeXml(delivery.street2)}</cbc:AdditionalStreetName>`] : []),
        `        <cbc:CityName>${escapeXml(delivery.city)}</cbc:CityName>`,
        ...(delivery.zip ? [`        <cbc:PostalZone>${escapeXml(delivery.zip)}</cbc:PostalZone>`] : []),
        `        <cbc:CountrySubentity>${escapeXml(delivery.subentity)}</cbc:CountrySubentity>`,
        '        <cac:Country>',
        `          <cbc:IdentificationCode>${escapeXml(delivery.countryCode)}</cbc:IdentificationCode>`,
        '        </cac:Country>',
        '      </cac:Address>',
        '    </cac:DeliveryLocation>',
      ] : []),
      '  </cac:Delivery>',
    );
  }

  // Payment means is optional on credit notes (IBR-191-AE); credit transfer (30) only with the payee account.
  if (!isCreditNote) {
    out.push(
      '  <cac:PaymentMeans>',
      `    <cbc:PaymentMeansCode>${payeeAccount ? '30' : '1'}</cbc:PaymentMeansCode>`,
      ...(clean(move.payment_reference) ? [`    <cbc:PaymentID>${escapeXml(clean(move.payment_reference))}</cbc:PaymentID>`] : []),
      ...(payeeAccount ? ['    <cac:PayeeFinancialAccount>', `      <cbc:ID>${escapeXml(payeeAccount)}</cbc:ID>`, '    </cac:PayeeFinancialAccount>'] : []),
      '  </cac:PaymentMeans>',
    );
  }

  // IBR-153-AE / IBR-159-AE: a foreign-currency document states its rate to AED (BTAE-04).
  if (docCurrencyCode !== 'AED') {
    out.push(
      '  <cac:TaxExchangeRate>',
      `    <cbc:SourceCurrencyCode>${escapeXml(docCurrencyCode)}</cbc:SourceCurrencyCode>`,
      '    <cbc:TargetCurrencyCode>AED</cbc:TargetCurrencyCode>',
      // The rate the AED amounts were computed with, to 12 significant digits: never rounded to zero.
      `    <cbc:CalculationRate>${Number(Number(aedContext.rateToAed).toPrecision(12))}</cbc:CalculationRate>`,
      `    <cbc:Date>${escapeXml(issueDate)}</cbc:Date>`,
      '  </cac:TaxExchangeRate>',
    );
  }

  // Document-currency TaxTotal with TaxSubtotals.
  out.push(
    '  <cac:TaxTotal>',
    `    <cbc:TaxAmount ${currAttr}>${fmtMoney(taxTotalDoc, docCurrency)}</cbc:TaxAmount>`,
  );
  for (const st of subtotals) {
    out.push(
      '    <cac:TaxSubtotal>',
      `      <cbc:TaxableAmount ${currAttr}>${fmtMoney(st.taxableAmount, docCurrency)}</cbc:TaxableAmount>`,
      `      <cbc:TaxAmount ${currAttr}>${fmtMoney(st.taxAmount, docCurrency)}</cbc:TaxAmount>`,
      ...renderTaxCategory('TaxCategory', st, '      '),
      '    </cac:TaxSubtotal>',
    );
  }
  out.push('  </cac:TaxTotal>');

  // Tax accounting currency (AED) TaxTotal when DocumentCurrencyCode != AED.
  if (docCurrencyCode !== 'AED') {
    out.push(
      '  <cac:TaxTotal>',
      `    <cbc:TaxAmount currencyID="AED">${fmtMoney(aedContext.taxAmountAed, aedContext.aedCurrency)}</cbc:TaxAmount>`,
      '  </cac:TaxTotal>',
    );
  }

  out.push(
    '  <cac:LegalMonetaryTotal>',
    `    <cbc:LineExtensionAmount ${currAttr}>${fmtMoney(lineExtensionTotal, docCurrency)}</cbc:LineExtensionAmount>`,
    `    <cbc:TaxExclusiveAmount ${currAttr}>${fmtMoney(lineExtensionTotal, docCurrency)}</cbc:TaxExclusiveAmount>`,
    `    <cbc:TaxInclusiveAmount ${currAttr}>${fmtMoney(taxInclusiveDoc, docCurrency)}</cbc:TaxInclusiveAmount>`,
    ...(prepaidDoc > 0 ? [`    <cbc:PrepaidAmount ${currAttr}>${fmtMoney(prepaidDoc, docCurrency)}</cbc:PrepaidAmount>`] : []),
    ...(payableRoundingDoc !== 0 ? [`    <cbc:PayableRoundingAmount ${currAttr}>${fmtMoney(payableRoundingDoc, docCurrency)}</cbc:PayableRoundingAmount>`] : []),
    `    <cbc:PayableAmount ${currAttr}>${fmtMoney(payableDoc, docCurrency)}</cbc:PayableAmount>`,
    '  </cac:LegalMonetaryTotal>',
  );

  for (const line of parsedLines) {
    const unitAttr = `unitCode="${escapeXml(line.unitCode, { attribute: true })}"`;
    const priceAmtStr = fmtUnitPrice(line.netUnitExVat, docCurrency);
    const discountAmtStr = line.hasPriceDiscount ? fmtUnitPrice(line.unitDiscount, docCurrency) : '';
    const baseAmtNum = line.hasPriceDiscount ? round(Number(priceAmtStr) + Number(discountAmtStr), 6) : 0;
    const baseAmtStr = line.hasPriceDiscount ? fmtUnitPrice(baseAmtNum, docCurrency) : '';

    out.push(
      `  <cac:${lineTag}>`,
      `    <cbc:ID>${escapeXml(line.id)}</cbc:ID>`,
      `    <cbc:${qtyTag} ${unitAttr}>${fmtQty(line.qty)}</cbc:${qtyTag}>`,
      `    <cbc:LineExtensionAmount ${currAttr}>${fmtMoney(line.lineExtensionAmount, docCurrency)}</cbc:LineExtensionAmount>`,
      '    <cac:Item>',
      `      <cbc:Description>${escapeXml(line.description || line.itemName)}</cbc:Description>`,
      `      <cbc:Name>${escapeXml(line.itemName)}</cbc:Name>`,
      ...renderTaxCategory('ClassifiedTaxCategory', line, '      '),
      '    </cac:Item>',
      '    <cac:Price>',
      `      <cbc:PriceAmount ${currAttr}>${priceAmtStr}</cbc:PriceAmount>`,
      `      <cbc:BaseQuantity ${unitAttr}>1</cbc:BaseQuantity>`,
      '      <cac:AllowanceCharge>',
      '        <cbc:ChargeIndicator>false</cbc:ChargeIndicator>',
      `        <cbc:Amount ${currAttr}>${line.hasPriceDiscount ? discountAmtStr : fmtUnitPrice(0, docCurrency)}</cbc:Amount>`,
      `        <cbc:BaseAmount ${currAttr}>${line.hasPriceDiscount ? baseAmtStr : priceAmtStr}</cbc:BaseAmount>`,
      '      </cac:AllowanceCharge>',
      '    </cac:Price>',
      // IBR-104-AE / IBR-194-AE: the line amount with VAT (BTAE-10) and its VAT (BTAE-08) in AED; no VAT on exempt lines (IBR-163-AE).
      '    <cac:ItemPriceExtension>',
      `      <cbc:Amount currencyID="AED">${fmtMoney((line.lineExtensionAmount + line.taxAmountRaw) * aedContext.rateToAed, aedContext.aedCurrency)}</cbc:Amount>`,
      ...(line.category !== 'E' ? [
        '      <cac:TaxTotal>',
        `        <cbc:TaxAmount currencyID="AED">${fmtMoney(line.taxAmountRaw * aedContext.rateToAed, aedContext.aedCurrency)}</cbc:TaxAmount>`,
        '      </cac:TaxTotal>',
      ] : []),
      '    </cac:ItemPriceExtension>',
      `  </cac:${lineTag}>`,
    );
  }

  out.push(`</${rootTag}>`);
  return out.join('\n');
}

/** Form button handler returning a browser download payload for a valid PINT AE XML, or throwing validation errors. */
export function downloadPintAeXml(db, moveOrId) {
  const found = resolveMove(db, moveOrId);
  // The first export assigns the document's permanent identifier; later exports reuse it.
  const nextDb = found && !clean(found.pint_ae_uuid) && validatePintAeDocument(db, found).length === 0
    ? write(db, 'account.move', found.id, { pint_ae_uuid: randomUUID() })
    : db;
  const move = found ? read(nextDb, 'account.move', found.id) : found;
  const xml = buildPintAeXml(nextDb, move);
  const safeName = String(move?.name || `einvoice-${move?.id ?? 'doc'}`).replace(/[^A-Za-z0-9._-]+/g, '_');
  return {
    db: nextDb,
    download: {
      name: `${safeName}.xml`,
      content: xml,
      type: 'application/xml;charset=utf-8',
    },
  };
}
