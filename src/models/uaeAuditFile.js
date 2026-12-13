// UAE FTA Audit File (FAF) builder and CSV / XML serializers.
import { read, search } from '../orm.js';
import { toCsv } from '../csv.js';
import { escapeXml } from './taxExport.js';
import { accountCode } from './account-company.js';
import { allocateCents, companyCurrencyRecord, currencyDecimalPlaces, documentCurrency, roundCurrency } from '../money.js';
import { companyRoundingMethod, today, validDate } from './common.js';
import { countryIdFor } from './country.js';
import { computeLineTaxes, isSectionOrNote, lineTaxIds, mapAccount, taxRepartitionLines } from './taxes.js';
import { moveToCompany } from './ledger.js';
import { generalLedger } from './reports.js';
import { UAE_TAX_SPECS } from './uaeTaxes.js';

export const PRODUCT_VERSION = 'Mizan 0.1.0';
export const FAF_VERSION = 'FAFv1.0.0';

export const COMPANY_INFO_FIELDS = [
  'TaxablePersonNameEn', 'TaxablePersonNameAr', 'TRN', 'TaxAgencyName', 'TAN',
  'TaxAgentName', 'TAAN', 'PeriodStart', 'PeriodEnd', 'FAFCreationDate', 'ProductVersion', 'FAFVersion',
];

export const PURCHASE_LISTING_FIELDS = [
  'SupplierName', 'SupplierTRN', 'InvoiceDate', 'InvoiceNo', 'PermitNo', 'TransactionID', 'LineNo',
  'ProductDescription', 'PurchaseValueAED', 'VATValueAED', 'TaxCode', 'FCYCode', 'PurchaseFCY', 'VATFCY',
];

export const PURCHASE_TOTAL_FIELDS = ['PurchaseTotalAED', 'VATTotalAED', 'TransactionCountTotal'];

export const SUPPLY_LISTING_FIELDS = [
  'CustomerName', 'CustomerTRN', 'InvoiceDate', 'InvoiceNo', 'PermitNo', 'TransactionID', 'LineNo',
  'ProductDescription', 'SupplyValueAED', 'VATValueAED', 'TaxCode', 'Country', 'FCYCode', 'SupplyFCY', 'VATFCY',
];

export const SUPPLY_TOTAL_FIELDS = ['SupplyTotalAED', 'VATTotalAED', 'TransactionCountTotal'];

export const GL_FIELDS = [
  'TransactionDate', 'AccountID', 'AccountName', 'TransactionDescription', 'Name',
  'TransactionID', 'SourceDocumentID', 'SourceType', 'Debit', 'Credit', 'Balance',
];

export const GL_TOTAL_FIELDS = ['TotalDebit', 'TotalCredit', 'TransactionCountTotal', 'GLTCurrency'];

/** Whether a company (record or ID) uses the UAE localization or UAE VAT201 return template. */
export function isUaeCompany(db, companyOrId) {
  const company = typeof companyOrId === 'object' ? companyOrId : (companyOrId != null ? read(db, 'res.company', companyOrId) : null);
  return Boolean(company && (company.chart_template === 'ae' || company.tax_return_template === 'ae_vat'));
}

const gridBoxFromKey = (gridKey) => {
  const m = /^VAT201 (\S+) (Base|Tax|Adjustment)$/.exec(String(gridKey ?? ''));
  return m ? { box: m[1], kind: m[2].toLowerCase() } : null;
};

const sortedKey = (arr) => JSON.stringify([...arr].sort());

/**
 * Canonical FTA FAF TaxCode helper derived strictly from the UAE tax record structure and VAT201 grids
 * (never from user-typed tax names or codes).
 */
export function uaeTaxCode(db, taxOrId, seen = new Set()) {
  if (!taxOrId) return 'OS';
  const rawId = typeof taxOrId === 'object' ? taxOrId.id : taxOrId;
  const tax = typeof taxOrId === 'object'
    ? (rawId != null && db ? (read(db, 'account.tax', rawId) ?? taxOrId) : taxOrId)
    : (db ? read(db, 'account.tax', Number(taxOrId)) : null);
  if (!tax) return 'OS';

  if (tax.amount_type === 'group') {
    if (tax.id != null) {
      if (seen.has(tax.id)) return 'OS';
      seen.add(tax.id);
    }
    const firstChild = (tax.children_tax_ids ?? []).find(Boolean);
    return firstChild ? uaeTaxCode(db, firstChild, seen) : 'OS';
  }

  const amount = Number(tax.amount) || 0;
  const amountType = tax.amount_type ?? 'percent';
  const priceIncluded = tax.price_include_override === 'tax_included' || Boolean(tax.price_include);
  if (tax.type_tax_use === 'purchase' && amountType === 'division' && amount === 100 && priceIncluded) {
    return UAE_TAX_SPECS.find((s) => s.type_tax_use === 'purchase' && s.amount_type === 'division' && s.amount === 100)?.taxCode ?? 'IM';
  }

  const aeCountryId = db ? countryIdFor(db, 'AE') : null;
  const aeGridByTagId = new Map(
    (db?.records?.['account.account.tag'] ?? [])
      .filter((t) => t.grid_key && (!aeCountryId || !t.country_id || t.country_id === aeCountryId))
      .map((t) => [t.id, t.grid_key]),
  );

  const repartRows = (tax.invoice_repartition_line_ids?.length ? tax.invoice_repartition_line_ids : tax.refund_repartition_line_ids) ?? [];
  const baseBoxes = new Set();
  const taxSignatures = [];
  for (const row of repartRows) {
    const parsed = (row.tag_ids ?? []).map((id) => gridBoxFromKey(aeGridByTagId.get(id))).filter(Boolean);
    if (row.repartition_type === 'base') {
      for (const p of parsed) if (p.kind === 'base') baseBoxes.add(p.box);
    } else if (row.repartition_type === 'tax') {
      const box = parsed.find((p) => p.kind === 'tax')?.box ?? null;
      taxSignatures.push(`${Number(row.factor_percent) || 0}|${box ?? ''}`);
    }
  }

  const baseKey = sortedKey(baseBoxes);
  const taxKey = sortedKey(taxSignatures);
  for (const spec of UAE_TAX_SPECS) {
    if (spec.type_tax_use !== tax.type_tax_use) continue;
    if ((spec.amount_type ?? 'percent') !== amountType || spec.amount !== amount) continue;
    if (!spec.base.length && spec.tax.every(([, , box]) => !box)) continue;
    const specBaseKey = sortedKey(spec.base);
    const specTaxKey = sortedKey(spec.tax.map(([factor, , box]) => `${factor}|${box ?? ''}`));
    if (baseKey === specBaseKey && taxKey === specTaxKey) return spec.taxCode;
  }

  if (tax.type_tax_use === 'sale' && amount === 0) return 'OS';
  if (tax.type_tax_use === 'purchase' && amount === 0) {
    return String(tax.invoice_label ?? '').trim() === 'Exempt' ? 'EX' : 'ZR';
  }
  return amount === 0 ? 'ZR' : 'SR';
}

const isNegativeOffsetRow = (db, move, taxLine, side) => {
  if (!taxLine?.tax_id || !db) return false;
  const tax = read(db, 'account.tax', taxLine.tax_id);
  if (!tax) return false;
  const taxRows = taxRepartitionLines(tax, side).filter((r) => r.repartition_type === 'tax');
  const negRows = taxRows.filter((r) => (Number(r.factor_percent) || 0) < 0);
  if (!negRows.length) return false;
  const lineTags = sortedKey(taxLine.tax_tag_ids ?? []);
  return negRows.some((r) => {
    const rowTags = sortedKey(r.tag_ids ?? []);
    if ((r.tag_ids ?? []).length && lineTags === rowTags) return true;
    if (r.account_id) {
      const mapped = mapAccount(db, move.fiscal_position_id, r.account_id);
      if (taxLine.account_id === mapped || taxLine.account_id === r.account_id) return true;
    }
    return false;
  });
};

const taxBucketKey = (taxId, taxName) => (taxId != null ? `id:${taxId}` : `name:${String(taxName ?? '')}`);

const allocateWeights = (total, weights, currency) => {
  if (!weights.length) return [];
  if (total === 0) return weights.map(() => 0);
  const absWeights = weights.map((w) => Math.abs(Number(w) || 0));
  const basis = absWeights.reduce((s, w) => s + w, 0);
  if (basis <= 0) return weights.map((_, idx) => (idx === 0 ? roundCurrency(total, currency) : 0));
  const parts = allocateCents(Math.abs(total), absWeights, currency);
  const sign = total < 0 ? -1 : 1;
  return parts.map((p) => roundCurrency(sign * p, currency) || 0);
};

function moveListingRows(db, move, companyCurrency) {
  const isSale = ['out_invoice', 'out_refund'].includes(move.move_type);
  const isRefund = ['out_refund', 'in_refund'].includes(move.move_type);
  const sign = isRefund ? -1 : 1;
  const side = isRefund ? 'refund' : 'invoice';
  const companyId = move.company_id ?? 1;
  const docCurrency = documentCurrency(db, move);
  const isForeign = Boolean(move.currency_id && docCurrency && docCurrency.id !== companyCurrency.id);
  const roundingMethod = companyRoundingMethod(db, companyId);

  const partner = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  const partnerCountry = partner?.country_id ? read(db, 'res.country', partner.country_id) : null;
  const countryCode = partnerCountry?.code ?? partner?.country ?? '';
  const invoiceNo = move.name || String(move.id);
  const invoiceDate = move.invoice_date ?? move.date ?? '';
  const transactionId = String(move.id);

  const invLines = (move.invoice_line_ids ?? [])
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => !isSectionOrNote(line));

  const baseByIndex = new Map();
  for (const bl of move.line_ids ?? []) {
    const sources = bl.invoice_sources ?? [];
    if (!sources.length) continue;
    const blAed = isSale
      ? (Number(bl.credit) || 0) - (Number(bl.debit) || 0)
      : (Number(bl.debit) || 0) - (Number(bl.credit) || 0);
    const hasDocCurrency = isForeign && bl.currency_id === docCurrency.id && bl.amount_currency != null;
    const blFcy = hasDocCurrency
      ? (isSale ? -(Number(bl.amount_currency) || 0) : (Number(bl.amount_currency) || 0))
      : null;

    if (sources.length === 1) {
      baseByIndex.set(sources[0].index, { aed: roundCurrency(blAed, companyCurrency), fcy: blFcy != null ? roundCurrency(blFcy, docCurrency) : null });
      continue;
    }
    const aedParts = allocateWeights(blAed, sources.map((s) => s.amount), companyCurrency);
    const fcyParts = blFcy != null ? allocateWeights(blFcy, sources.map((s) => s.amount), docCurrency) : null;
    sources.forEach((src, i) => {
      const prev = baseByIndex.get(src.index) ?? { aed: 0, fcy: blFcy != null ? 0 : null };
      baseByIndex.set(src.index, {
        aed: roundCurrency(prev.aed + aedParts[i], companyCurrency),
        fcy: fcyParts ? roundCurrency((prev.fcy ?? 0) + fcyParts[i], docCurrency) : prev.fcy,
      });
    });
  }

  // Booked VAT totals per tax from posted journal items, excluding negative reverse-charge output offsets.
  const bookedTax = new Map();
  for (const tl of move.line_ids ?? []) {
    if ((tl.tax_id == null && !tl.tax_name) || tl.tax_grid_base || tl.tax_zero) continue;
    if (isNegativeOffsetRow(db, move, tl, side)) continue;
    const aed = isSale
      ? (Number(tl.credit) || 0) - (Number(tl.debit) || 0)
      : (Number(tl.debit) || 0) - (Number(tl.credit) || 0);
    const fcy = isForeign && tl.currency_id === docCurrency.id && tl.amount_currency != null
      ? (isSale ? -(Number(tl.amount_currency) || 0) : (Number(tl.amount_currency) || 0))
      : 0;
    const key = taxBucketKey(tl.tax_id ?? null, tl.tax_name ?? '');
    const prev = bookedTax.get(key) ?? { aed: 0, fcy: 0 };
    bookedTax.set(key, {
      aed: roundCurrency(prev.aed + aed, companyCurrency),
      fcy: isForeign ? roundCurrency(prev.fcy + fcy, docCurrency) : 0,
    });
  }

  // Compute expected per-line tax components so shared tax journal items allocate cleanly across lines.
  const lineSpecs = invLines.map(({ line, index }) => {
    const computed = computeLineTaxes(line, { currency: docCurrency, roundingMethod, side });
    const ids = lineTaxIds(line);
    const primaryTaxId = line.tax_breakdown?.[0]?.tax_id ?? line.tax_id ?? ids[0] ?? null;
    const taxRec = primaryTaxId ? read(db, 'account.tax', primaryTaxId) : null;
    return { line, index, computed, taxRec, taxCode: uaeTaxCode(db, taxRec) };
  });

  const taxContributors = new Map();
  for (const [rowIdx, spec] of lineSpecs.entries()) {
    for (const t of spec.computed.taxes) {
      if ((Number(t.amount) || 0) === 0) continue;
      const key = taxBucketKey(t.tax_id ?? null, t.tax_name ?? '');
      if (!taxContributors.has(key)) taxContributors.set(key, []);
      taxContributors.get(key).push({ rowIdx, weight: Number(t.amount) || 0 });
    }
  }

  const vatAedPerLine = new Array(lineSpecs.length).fill(0);
  const vatFcyPerLine = new Array(lineSpecs.length).fill(0);
  for (const [key, contributors] of taxContributors.entries()) {
    const booked = bookedTax.get(key);
    const weights = contributors.map((c) => c.weight);
    const fallbackDoc = sign * weights.reduce((s, w) => s + w, 0);
    const totalAed = booked ? booked.aed : moveToCompany(db, move, fallbackDoc);
    const totalFcy = isForeign ? (booked ? booked.fcy : roundCurrency(fallbackDoc, docCurrency)) : 0;
    const aedShares = allocateWeights(totalAed, weights, companyCurrency);
    const fcyShares = isForeign ? allocateWeights(totalFcy, weights, docCurrency) : weights.map(() => 0);
    contributors.forEach((c, i) => {
      vatAedPerLine[c.rowIdx] = roundCurrency(vatAedPerLine[c.rowIdx] + aedShares[i], companyCurrency);
      vatFcyPerLine[c.rowIdx] = isForeign ? roundCurrency(vatFcyPerLine[c.rowIdx] + fcyShares[i], docCurrency) : 0;
    });
  }

  return lineSpecs.map((spec, idx) => {
    const { line, index, computed, taxCode } = spec;
    const product = line.product_id ? read(db, 'product', line.product_id) : null;
    const baseEntry = baseByIndex.get(index);
    const docBase = roundCurrency(computed.untaxed, docCurrency);
    const baseAed = baseEntry
      ? baseEntry.aed
      : (docBase === 0 ? 0 : moveToCompany(db, move, sign * docBase));
    const baseFcy = !isForeign
      ? 0
      : (baseEntry?.fcy != null ? baseEntry.fcy : roundCurrency(sign * docBase, docCurrency));

    const common = {
      InvoiceDate: invoiceDate,
      InvoiceNo: invoiceNo,
      PermitNo: line.permit_no || move.permit_no || '',
      TransactionID: transactionId,
      LineNo: idx + 1,
      ProductDescription: line.name || product?.name || '',
      VATValueAED: roundCurrency(vatAedPerLine[idx], companyCurrency) || 0,
      TaxCode: taxCode,
      FCYCode: isForeign ? docCurrency.name : '',
      VATFCY: isForeign ? (roundCurrency(vatFcyPerLine[idx], docCurrency) || 0) : 0,
    };

    if (isSale) {
      return {
        CustomerName: partner?.name ?? '',
        CustomerTRN: partner?.vat ?? '',
        InvoiceDate: common.InvoiceDate,
        InvoiceNo: common.InvoiceNo,
        PermitNo: common.PermitNo,
        TransactionID: common.TransactionID,
        LineNo: common.LineNo,
        ProductDescription: common.ProductDescription,
        SupplyValueAED: roundCurrency(baseAed, companyCurrency) || 0,
        VATValueAED: common.VATValueAED,
        TaxCode: common.TaxCode,
        Country: countryCode,
        FCYCode: common.FCYCode,
        SupplyFCY: isForeign ? (roundCurrency(baseFcy, docCurrency) || 0) : 0,
        VATFCY: common.VATFCY,
      };
    }

    return {
      SupplierName: partner?.name ?? '',
      SupplierTRN: partner?.vat ?? '',
      InvoiceDate: common.InvoiceDate,
      InvoiceNo: common.InvoiceNo,
      PermitNo: common.PermitNo,
      TransactionID: common.TransactionID,
      LineNo: common.LineNo,
      ProductDescription: common.ProductDescription,
      PurchaseValueAED: roundCurrency(baseAed, companyCurrency) || 0,
      VATValueAED: common.VATValueAED,
      TaxCode: common.TaxCode,
      FCYCode: common.FCYCode,
      PurchaseFCY: isForeign ? (roundCurrency(baseFcy, docCurrency) || 0) : 0,
      VATFCY: common.VATFCY,
    };
  });
}

function glSourceType(db, move) {
  if (!move) return 'GL';
  if (['out_invoice', 'out_refund'].includes(move.move_type)) return 'AR';
  if (['in_invoice', 'in_refund'].includes(move.move_type)) return 'AP';
  const journal = move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  if (['bank', 'cash', 'credit'].includes(journal?.type)) return 'Cash';
  return 'GL';
}

/**
 * Pure builder for the UAE FTA Audit File (FAF) data for a single UAE company and date range.
 * Reads posted journal moves only.
 */
export function buildUaeAuditFile(db, periodOrRet = {}, options = {}) {
  const companies = db?.records?.['res.company'] ?? [];
  const explicitCompanyId = periodOrRet?.company_id;
  const companyId = explicitCompanyId !== undefined
    ? explicitCompanyId
    : (companies.length === 1 ? companies[0].id : null);
  if (companyId == null) {
    throw new Error('Select a single company before exporting an FTA Audit File');
  }
  const company = read(db, 'res.company', companyId);
  if (!company) throw new Error('Company not found');
  if (!isUaeCompany(db, company)) {
    throw new Error('FTA Audit File export is only available for UAE companies');
  }
  if (periodOrRet?.taxIds?.length) {
    throw new Error('Clear the tax filter before exporting an FTA Audit File');
  }

  const from = periodOrRet?.from ?? periodOrRet?.date_from ?? '';
  const to = periodOrRet?.to ?? periodOrRet?.date_to ?? '';
  if (!validDate(from) || !validDate(to)) {
    throw new Error('Set valid start and end dates before exporting an FTA Audit File');
  }
  if (from > to) {
    throw new Error('Period start date must be on or before the end date');
  }

  const companyCurrency = companyCurrencyRecord(db, companyId);
  const companyPartner = company.partner_id ? read(db, 'res.partner', company.partner_id) : null;
  const companyInfo = {
    TaxablePersonNameEn: company.name ?? '',
    TaxablePersonNameAr: company.name_ar ?? companyPartner?.name_ar ?? '',
    TRN: company.vat ?? companyPartner?.vat ?? '',
    TaxAgencyName: company.tax_agency_name ?? '',
    TAN: company.tan ?? '',
    TaxAgentName: company.tax_agent_name ?? '',
    TAAN: company.taan ?? '',
    PeriodStart: from,
    PeriodEnd: to,
    FAFCreationDate: options?.creationDate ?? today(),
    ProductVersion: options?.productVersion ?? PRODUCT_VERSION,
    FAFVersion: FAF_VERSION,
  };

  const postedMoves = search(db, 'account.move')
    .filter((m) => {
      if (m.state !== 'posted' || m.is_closing) return false;
      if ((m.company_id ?? 1) !== companyId) return false;
      const moveDate = m.date ?? m.invoice_date ?? '';
      return moveDate >= from && moveDate <= to;
    })
    .sort((a, b) => (a.invoice_date ?? a.date ?? '').localeCompare(b.invoice_date ?? b.date ?? '') || a.id - b.id);

  const purchaseListing = [];
  const supplyListing = [];
  for (const move of postedMoves) {
    if (['in_invoice', 'in_refund'].includes(move.move_type)) {
      purchaseListing.push(...moveListingRows(db, move, companyCurrency));
    } else if (['out_invoice', 'out_refund'].includes(move.move_type)) {
      supplyListing.push(...moveListingRows(db, move, companyCurrency));
    }
  }

  const sumField = (rows, key) => roundCurrency(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0), companyCurrency) || 0;
  const purchaseTotals = {
    PurchaseTotalAED: sumField(purchaseListing, 'PurchaseValueAED'),
    VATTotalAED: sumField(purchaseListing, 'VATValueAED'),
    TransactionCountTotal: purchaseListing.length,
  };
  const supplyTotals = {
    SupplyTotalAED: sumField(supplyListing, 'SupplyValueAED'),
    VATTotalAED: sumField(supplyListing, 'VATValueAED'),
    TransactionCountTotal: supplyListing.length,
  };

  const scopedDb = (db.settings?.current_company_id === companyId)
    ? db
    : { ...db, settings: { ...db.settings, current_company_id: companyId } };
  const gl = generalLedger(scopedDb, { from, to, company_id: companyId, reviewMode: 'posted' });
  const movesById = new Map((db.records?.['account.move'] ?? []).map((m) => [m.id, m]));
  const generalLedgerRows = [];
  for (const accRow of gl.rows) {
    const accId = accountCode(scopedDb, accRow.account, companyId);
    const accName = accRow.account.name ?? '';
    for (const line of accRow.lines) {
      const move = movesById.get(line.move_id);
      const partnerId = line.partner_id ?? move?.partner_id ?? null;
      const partner = partnerId ? read(scopedDb, 'res.partner', partnerId) : null;
      generalLedgerRows.push({
        TransactionDate: line.date ?? '',
        AccountID: accId,
        AccountName: accName,
        TransactionDescription: line.name || move?.ref || move?.name || '',
        Name: partner?.name ?? '',
        TransactionID: String(line.move_id),
        SourceDocumentID: move?.name || line.move_name || String(line.move_id),
        SourceType: glSourceType(scopedDb, move),
        Debit: roundCurrency(line.debit, companyCurrency) || 0,
        Credit: roundCurrency(line.credit, companyCurrency) || 0,
        Balance: roundCurrency(line.balance, companyCurrency) || 0,
      });
    }
  }

  const glTotals = {
    TotalDebit: roundCurrency(gl.totals.debit, companyCurrency) || 0,
    TotalCredit: roundCurrency(gl.totals.credit, companyCurrency) || 0,
    TransactionCountTotal: generalLedgerRows.length,
    GLTCurrency: companyCurrency.name,
  };

  return {
    companyInfo,
    purchaseListing,
    purchaseTotals,
    supplyListing,
    supplyTotals,
    generalLedger: generalLedgerRows,
    glTotals,
    currency: companyCurrency,
  };
}

const formatMoneyCell = (db, value, currencyCode, defaultCurrency) => {
  const curr = currencyCode
    ? ((db?.records?.['res.currency'] ?? []).find((c) => c.name === currencyCode) ?? defaultCurrency)
    : defaultCurrency;
  const digits = currencyDecimalPlaces(curr);
  return (roundCurrency(value, curr) || 0).toFixed(digits);
};

/** Serialize the UAE FTA Audit File (FAF) to RFC 4180 CSV with all four sections and totals. */
export function uaeAuditFileToCsv(db, periodOrRet = {}, options = {}) {
  const faf = buildUaeAuditFile(db, periodOrRet, options);
  const fmtAed = (v) => formatMoneyCell(db, v, null, faf.currency);
  const fmtFcy = (v, code) => formatMoneyCell(db, v, code, faf.currency);

  const rows = [
    ['CompInfoStart'],
    COMPANY_INFO_FIELDS,
    COMPANY_INFO_FIELDS.map((k) => faf.companyInfo[k]),
    ['CompInfoEnd'],
    ['PurcDataStart'],
    PURCHASE_LISTING_FIELDS,
    ...faf.purchaseListing.map((r) => [
      r.SupplierName, r.SupplierTRN, r.InvoiceDate, r.InvoiceNo, r.PermitNo, r.TransactionID, r.LineNo,
      r.ProductDescription, fmtAed(r.PurchaseValueAED), fmtAed(r.VATValueAED), r.TaxCode,
      r.FCYCode, fmtFcy(r.PurchaseFCY, r.FCYCode), fmtFcy(r.VATFCY, r.FCYCode),
    ]),
    ['PurcDataEnd'],
    PURCHASE_TOTAL_FIELDS,
    [fmtAed(faf.purchaseTotals.PurchaseTotalAED), fmtAed(faf.purchaseTotals.VATTotalAED), faf.purchaseTotals.TransactionCountTotal],
    ['SuppDataStart'],
    SUPPLY_LISTING_FIELDS,
    ...faf.supplyListing.map((r) => [
      r.CustomerName, r.CustomerTRN, r.InvoiceDate, r.InvoiceNo, r.PermitNo, r.TransactionID, r.LineNo,
      r.ProductDescription, fmtAed(r.SupplyValueAED), fmtAed(r.VATValueAED), r.TaxCode,
      r.Country, r.FCYCode, fmtFcy(r.SupplyFCY, r.FCYCode), fmtFcy(r.VATFCY, r.FCYCode),
    ]),
    ['SuppDataEnd'],
    SUPPLY_TOTAL_FIELDS,
    [fmtAed(faf.supplyTotals.SupplyTotalAED), fmtAed(faf.supplyTotals.VATTotalAED), faf.supplyTotals.TransactionCountTotal],
    ['GLDataStart'],
    GL_FIELDS,
    ...faf.generalLedger.map((r) => [
      r.TransactionDate, r.AccountID, r.AccountName, r.TransactionDescription, r.Name,
      r.TransactionID, r.SourceDocumentID, r.SourceType, fmtAed(r.Debit), fmtAed(r.Credit), fmtAed(r.Balance),
    ]),
    ['GLDataEnd'],
    GL_TOTAL_FIELDS,
    [fmtAed(faf.glTotals.TotalDebit), fmtAed(faf.glTotals.TotalCredit), faf.glTotals.TransactionCountTotal, faf.glTotals.GLTCurrency],
  ];
  return toCsv(rows);
}

const xmlTag = (indent, tag, value) => `${' '.repeat(indent)}<${tag}>${escapeXml(value)}</${tag}>`;

const AED_FIELDS = new Set(['PurchaseValueAED', 'SupplyValueAED', 'VATValueAED', 'Debit', 'Credit', 'Balance']);
const FCY_FIELDS = new Set(['PurchaseFCY', 'SupplyFCY', 'VATFCY']);

/** Serialize the UAE FTA Audit File (FAF) to escaped XML 1.0 with all four sections and totals. */
export function uaeAuditFileToXml(db, periodOrRet = {}, options = {}) {
  const faf = buildUaeAuditFile(db, periodOrRet, options);
  const fmtAed = (v) => formatMoneyCell(db, v, null, faf.currency);
  const fmtFcy = (v, code) => formatMoneyCell(db, v, code, faf.currency);
  const formatField = (row, key) => (
    AED_FIELDS.has(key) ? fmtAed(row[key]) : FCY_FIELDS.has(key) ? fmtFcy(row[key], row.FCYCode) : row[key]
  );
  const renderRows = (rows, fields, tagName) => rows.map((r) => [
    `    <${tagName}>`,
    ...fields.map((k) => xmlTag(6, k, formatField(r, k))),
    `    </${tagName}>`,
  ].join('\n'));

  const companyLines = COMPANY_INFO_FIELDS.map((k) => xmlTag(4, k, faf.companyInfo[k]));
  const purchaseRows = renderRows(faf.purchaseListing, PURCHASE_LISTING_FIELDS, 'Purchase');
  const supplyRows = renderRows(faf.supplyListing, SUPPLY_LISTING_FIELDS, 'Supply');
  const glRows = renderRows(faf.generalLedger, GL_FIELDS, 'GLEntry');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<AuditFile>',
    '  <CompanyInfo>',
    ...companyLines,
    '  </CompanyInfo>',
    '  <PurchaseListing>',
    ...purchaseRows,
    '    <PurchaseTotals>',
    xmlTag(6, 'PurchaseTotalAED', fmtAed(faf.purchaseTotals.PurchaseTotalAED)),
    xmlTag(6, 'VATTotalAED', fmtAed(faf.purchaseTotals.VATTotalAED)),
    xmlTag(6, 'TransactionCountTotal', faf.purchaseTotals.TransactionCountTotal),
    '    </PurchaseTotals>',
    '  </PurchaseListing>',
    '  <SupplyListing>',
    ...supplyRows,
    '    <SupplyTotals>',
    xmlTag(6, 'SupplyTotalAED', fmtAed(faf.supplyTotals.SupplyTotalAED)),
    xmlTag(6, 'VATTotalAED', fmtAed(faf.supplyTotals.VATTotalAED)),
    xmlTag(6, 'TransactionCountTotal', faf.supplyTotals.TransactionCountTotal),
    '    </SupplyTotals>',
    '  </SupplyListing>',
    '  <GeneralLedger>',
    ...glRows,
    '    <GLTotals>',
    xmlTag(6, 'TotalDebit', fmtAed(faf.glTotals.TotalDebit)),
    xmlTag(6, 'TotalCredit', fmtAed(faf.glTotals.TotalCredit)),
    xmlTag(6, 'TransactionCountTotal', faf.glTotals.TransactionCountTotal),
    xmlTag(6, 'GLTCurrency', faf.glTotals.GLTCurrency),
    '    </GLTotals>',
    '  </GeneralLedger>',
    '</AuditFile>',
  ].join('\n');
}
