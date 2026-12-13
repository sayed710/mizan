// PINT AE (UAE Peppol BIS Billing UBL 2.1) validation and XML builder for posted customer invoices & credit notes.
import { read } from '../orm.js';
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

function resolveUomCode(db, line) {
  if (!line?.uom_id || !db) return 'C62';
  const uom = read(db, 'uom.uom', line.uom_id);
  const key = clean(uom?.name).toUpperCase();
  return UOM_REC20_CODES.get(key) ?? 'C62';
}

function deterministicUuid(seedText) {
  const fnv = (init, input) => {
    let h = init >>> 0;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  };
  const h1 = fnv(0x811c9dc5, `${seedText}|1`);
  const h2 = fnv(0x811c9dc5, `${seedText}|2`);
  const h3 = fnv(0x811c9dc5, `${seedText}|3`);
  const h4 = fnv(0x811c9dc5, `${seedText}|4`);
  const hex = [h1, h2, h3, h4].map((x) => x.toString(16).padStart(8, '0')).join('');
  const versionChar = '4';
  const variantNibble = (8 + (parseInt(hex[16], 16) % 4)).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${versionChar}${hex.slice(13, 16)}-${variantNibble}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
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

function resolveAedContext(db, move, company, docCurrency, taxTotalDoc, taxInclusiveDoc) {
  const docCode = clean(docCurrency?.name).toUpperCase();
  if (docCode === 'AED') {
    return { aedCurrency: docCurrency, taxAmountAed: taxTotalDoc, totalInclVatAed: taxInclusiveDoc, error: null };
  }
  const aedCurrency = (db?.records?.['res.currency'] ?? []).find((c) => c.name === 'AED') ?? null;
  if (!aedCurrency) {
    return { aedCurrency: null, taxAmountAed: null, totalInclVatAed: null, error: 'Configure the AED currency before exporting PINT AE e-invoices' };
  }
  const own = findCompanyCurrencyRecord(db, company.id);
  const booked = move.state === 'posted' && hasBookedInvoiceTotals(db, move);
  if (own?.id === aedCurrency.id && booked) {
    const roundingMethod = companyRoundingMethod(db, company.id);
    const displayInfo = invoiceTaxDisplayGroups(db, move, move.invoice_line_ids ?? [], { roundingMethod });
    const taxAmountAed = roundCurrency(displayInfo.totalTaxCompany, aedCurrency);
    const receivableNet = (move.line_ids ?? [])
      .filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable')
      .reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
    const totalInclVatAed = roundCurrency(Math.abs(receivableNet), aedCurrency);
    return { aedCurrency, taxAmountAed, totalInclVatAed, error: null };
  }
  let rateToAed;
  if (own?.id === aedCurrency.id && move.invoice_currency_rate != null && Number(move.invoice_currency_rate) > 0) {
    rateToAed = 1 / Number(move.invoice_currency_rate);
  } else {
    try {
      rateToAed = conversionRate(db, docCurrency.id, aedCurrency.id, invoiceConversionDate(move), company.id);
    } catch {
      rateToAed = null;
    }
  }
  if (!rateToAed || !Number.isFinite(rateToAed) || rateToAed <= 0) {
    return { aedCurrency, taxAmountAed: null, totalInclVatAed: null, error: 'Configure an AED exchange rate for this document currency' };
  }
  return {
    aedCurrency,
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
    company_registry: companyOrPartner(company, companyPartner, 'company_registry') ?? companyPartner?.ref,
  };
  const sellerName = clean(sellerRecord.name);
  if (!sellerName) errors.push('Seller name is missing');
  const sellerCountryCode = resolveCountryCode(db, sellerRecord);
  if (sellerCountryCode !== 'AE') errors.push('Seller country must be United Arab Emirates (AE)');
  const sellerVat = clean(sellerRecord.vat);
  if (!sellerVat) {
    errors.push('Seller TRN is missing');
  } else if (!UAE_TRN_RE.test(sellerVat)) {
    errors.push('Seller TRN must be a valid 15-digit UAE TRN');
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
  const sellerRegistry = clean(sellerRecord.company_registry);
  const sellerEmail = clean(sellerRecord.email);
  const sellerPhone = clean(sellerRecord.phone);

  // Buyer (customer + commercial partner fallback for VAT/name).
  const partner = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  const commPartnerId = partner ? commercialPartnerId(db, partner.id) : null;
  const commPartner = commPartnerId && commPartnerId !== partner?.id ? read(db, 'res.partner', commPartnerId) : null;
  const buyerName = clean(commPartner?.name || partner?.name);
  const buyerCountryCode = resolveCountryCode(db, partner, commPartner);
  const buyerVat = clean(partner?.vat || commPartner?.vat);
  const buyerStreet = clean(partner?.street || commPartner?.street);
  const buyerStreet2 = clean(partner?.street2 || commPartner?.street2);
  const buyerCity = clean(partner?.city || commPartner?.city);
  const buyerZip = clean(partner?.zip || commPartner?.zip);
  const buyerEmail = clean(partner?.email || commPartner?.email);
  const buyerPhone = clean(partner?.phone || commPartner?.phone);
  const buyerRegistry = clean(partner?.company_registry || commPartner?.company_registry || partner?.ref || commPartner?.ref);
  let buyerSubentity = '';

  if (!partner) {
    errors.push('Customer is missing');
  } else {
    if (!buyerName) errors.push('Customer name is missing');
    if (!buyerCountryCode) errors.push('Customer country is missing');
    if (!buyerStreet) errors.push('Customer street address is missing');
    if (!buyerCity) errors.push('Customer city is missing');
    if (buyerCountryCode === 'AE') {
      const buyerEmirate = resolveUaeEmirate(db, partner, commPartner);
      if (!buyerEmirate.present) errors.push('Customer emirate is missing');
      else if (!buyerEmirate.code) errors.push('Customer emirate is not a valid UAE emirate');
      else buyerSubentity = buyerEmirate.code;
    } else if (buyerCountryCode) {
      const st = resolveStateInfo(db, partner, commPartner);
      if (!st.raw) errors.push('Customer country subdivision is missing');
      else buyerSubentity = st.raw;
    }
  }

  // Credit note reference (IBR-055-AE).
  const isCreditNote = move.move_type === 'out_refund';
  const originMove = isCreditNote && move.reversed_entry_id ? read(db, 'account.move', move.reversed_entry_id) : null;
  const billingRefId = isCreditNote ? clean(originMove?.name || move.invoice_origin) : '';
  const billingRefDate = isCreditNote ? clean(originMove?.invoice_date || originMove?.date) : '';
  if (isCreditNote && !billingRefId) {
    errors.push('Credit note must reference the original invoice');
  }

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

    parsedLines.push({
      id: String(i + 1),
      qty,
      unitCode: resolveUomCode(db, line),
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

  // Buyer TRN validation (after line categories are known).
  if (partner) {
    const isB2bUae = buyerCountryCode === 'AE' && partner.is_company === true;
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

    const displayInfo = invoiceTaxDisplayGroups(db, move, move.invoice_line_ids ?? [], { roundingMethod });
    const canonicalTaxDoc = roundCurrency(displayInfo.totalTaxDoc, docCurrency);

    subtotals = [...byKey.values()].map((st) => ({
      ...st,
      taxAmount: st.category === 'S' ? roundCurrency(st.rawTaxSum, docCurrency) : 0,
    }));

    const subtotalTaxSum = roundCurrency(subtotals.reduce((s, st) => s + st.taxAmount, 0), docCurrency);
    const taxDiff = roundCurrency(canonicalTaxDoc - subtotalTaxSum, docCurrency);
    if (taxDiff !== 0) {
      const standardSubtotals = subtotals.filter((st) => st.category === 'S');
      if (standardSubtotals.length) {
        const target = standardSubtotals.reduce((best, st) => (Math.abs(st.taxAmount) >= Math.abs(best.taxAmount) ? st : best), standardSubtotals[0]);
        target.taxAmount = roundCurrency(target.taxAmount + taxDiff, docCurrency);
      }
    }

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

  return {
    errors,
    data: errors.length ? null : {
      move,
      isCreditNote,
      company,
      docNumber,
      issueDate,
      dueDate: !isCreditNote && validDate(clean(move.invoice_date_due)) ? clean(move.invoice_date_due) : '',
      uuid: deterministicUuid(`${company.id}|${move.id ?? ''}|${docNumber}|${issueDate}`),
      docCurrency,
      docCurrencyCode,
      isExport: buyerCountryCode !== 'AE',
      allOutOfScope: parsedLines.every((l) => l.category === 'O'),
      seller: {
        name: sellerName,
        vat: sellerVat,
        tin: sellerVat.slice(0, 10),
        street: sellerStreet,
        street2: sellerStreet2,
        city: sellerCity,
        zip: sellerZip,
        subentity: sellerEmirate.code,
        countryCode: sellerCountryCode,
        registry: sellerRegistry,
        email: sellerEmail,
        phone: sellerPhone,
      },
      buyer: {
        name: buyerName,
        vat: buyerVat,
        endpointId: buyerVat && buyerCountryCode === 'AE'
          ? buyerVat.slice(0, 10)
          : (buyerCountryCode !== 'AE' ? PINT_AE_EXPORT_ENDPOINT : PINT_AE_DOMESTIC_NON_PEPPOL_ENDPOINT),
        street: buyerStreet,
        street2: buyerStreet2,
        city: buyerCity,
        zip: buyerZip,
        subentity: buyerSubentity,
        countryCode: buyerCountryCode,
        registry: buyerRegistry || (partner?.id ? String(partner.id) : ''),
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

function renderParty({ name, endpointId, vat, street, street2, city, zip, subentity, countryCode, legalCompanyId, legalSchemeId, partyId, partyIdSchemeId, email, phone }) {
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
      '          <cbc:ID>VAT</cbc:ID>',
      '        </cac:TaxScheme>',
      '      </cac:PartyTaxScheme>',
    );
  }
  lines.push(
    '      <cac:PartyLegalEntity>',
    `        <cbc:RegistrationName>${escapeXml(name)}</cbc:RegistrationName>`,
    ...(legalCompanyId ? [`        <cbc:CompanyID${legalSchemeId ? ` schemeID="${escapeXml(legalSchemeId, { attribute: true })}"` : ''}>${escapeXml(legalCompanyId)}</cbc:CompanyID>`] : []),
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
  if (category !== 'O' && percent != null) {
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
    company,
    docNumber,
    issueDate,
    dueDate,
    uuid,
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
    `  <cbc:UUID>${escapeXml(uuid)}</cbc:UUID>`,
    `  <cbc:IssueDate>${escapeXml(issueDate)}</cbc:IssueDate>`,
    ...(dueDate ? [`  <cbc:DueDate>${escapeXml(dueDate)}</cbc:DueDate>`] : []),
    `  <cbc:${typeCodeTag}>${typeCode}</cbc:${typeCodeTag}>`,
    ...(noteText ? [`  <cbc:Note>${escapeXml(noteText)}</cbc:Note>`] : []),
    `  <cbc:DocumentCurrencyCode>${escapeXml(docCurrencyCode)}</cbc:DocumentCurrencyCode>`,
    ...(docCurrencyCode !== 'AED' ? ['  <cbc:TaxCurrencyCode>AED</cbc:TaxCurrencyCode>'] : []),
    `  <cbc:BuyerReference>${escapeXml(buyerRef)}</cbc:BuyerReference>`,
  ];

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
      '    <cbc:ID>aedtotal-incl-vat</cbc:ID>',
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
      vat: seller.vat,
      street: seller.street,
      street2: seller.street2,
      city: seller.city,
      zip: seller.zip,
      subentity: seller.subentity,
      countryCode: seller.countryCode,
      legalCompanyId: seller.registry || seller.tin,
      legalSchemeId: seller.registry ? 'TL' : PINT_AE_ENDPOINT_SCHEME,
      partyId: seller.vat,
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
      legalCompanyId: buyer.vat || buyer.registry,
      legalSchemeId: buyer.vat && buyer.countryCode === 'AE' ? PINT_AE_ENDPOINT_SCHEME : undefined,
      partyId: !buyer.vat ? buyer.registry : '',
      partyIdSchemeId: undefined,
      email: buyer.email,
      phone: buyer.phone,
    }),
    '  </cac:AccountingCustomerParty>',
  );

  if (validDate(clean(move.delivery_date))) {
    out.push(
      '  <cac:Delivery>',
      `    <cbc:ActualDeliveryDate>${escapeXml(clean(move.delivery_date))}</cbc:ActualDeliveryDate>`,
      '  </cac:Delivery>',
    );
  }

  const iban = clean(company.company_iban).replace(/\s+/g, '');
  out.push(
    '  <cac:PaymentMeans>',
    '    <cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>',
    ...(clean(move.payment_reference) ? [`    <cbc:PaymentID>${escapeXml(clean(move.payment_reference))}</cbc:PaymentID>`] : []),
    ...(!isCreditNote && iban ? ['    <cac:PayeeFinancialAccount>', `      <cbc:ID>${escapeXml(iban)}</cbc:ID>`, '    </cac:PayeeFinancialAccount>'] : []),
    '  </cac:PaymentMeans>',
  );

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
      ...(line.description && line.description !== line.itemName ? [`      <cbc:Description>${escapeXml(line.description)}</cbc:Description>`] : []),
      `      <cbc:Name>${escapeXml(line.itemName)}</cbc:Name>`,
      ...renderTaxCategory('ClassifiedTaxCategory', line, '      '),
      '    </cac:Item>',
      '    <cac:Price>',
      `      <cbc:PriceAmount ${currAttr}>${priceAmtStr}</cbc:PriceAmount>`,
      `      <cbc:BaseQuantity ${unitAttr}>1</cbc:BaseQuantity>`,
      ...(line.hasPriceDiscount ? [
        '      <cac:AllowanceCharge>',
        '        <cbc:ChargeIndicator>false</cbc:ChargeIndicator>',
        `        <cbc:Amount ${currAttr}>${discountAmtStr}</cbc:Amount>`,
        `        <cbc:BaseAmount ${currAttr}>${baseAmtStr}</cbc:BaseAmount>`,
        '      </cac:AllowanceCharge>',
      ] : []),
      '    </cac:Price>',
      `  </cac:${lineTag}>`,
    );
  }

  out.push(`</${rootTag}>`);
  return out.join('\n');
}

/** Form button handler returning a browser download payload for a valid PINT AE XML, or throwing validation errors. */
export function downloadPintAeXml(db, moveOrId) {
  const move = resolveMove(db, moveOrId);
  const xml = buildPintAeXml(db, move);
  const safeName = String(move?.name || `einvoice-${move?.id ?? 'doc'}`).replace(/[^A-Za-z0-9._-]+/g, '_');
  return {
    db,
    download: {
      name: `${safeName}.xml`,
      content: xml,
      type: 'application/xml;charset=utf-8',
    },
  };
}
