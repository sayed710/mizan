// UAE FTA Audit File (FAF) builder and CSV / XML serializers.
import { read, search } from '../orm.js';
import { toCsv } from '../csv.js';
import { escapeXml } from './taxExport.js';
import { accountCode } from './account-company.js';
import { allocateCents, companyCurrencyRecord, currencyDecimalPlaces, documentCurrency, roundCurrency } from '../money.js';
import { companyRoundingMethod, today, validDate } from './common.js';
import { countryIdFor } from './country.js';
import { conversionRate } from './currency.js';
import { computeLineTaxes, isSectionOrNote, lineTaxIds, mapAccount, taxRepartitionLines } from './taxes.js';
import { invoiceConversionDate, invoiceCurrencyRate, moveToCompany } from './ledger.js';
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

/** The period a report or tax return asks the audit file for. */
export const uaeAuditPeriod = (periodOrRet = {}) => ({
  from: periodOrRet?.from ?? periodOrRet?.date_from ?? '',
  to: periodOrRet?.to ?? periodOrRet?.date_to ?? '',
});

/** The one validation of the bounded period an audit file needs; the report buttons and the builder share it. */
export function uaeAuditPeriodError(periodOrRet = {}) {
  const { from, to } = uaeAuditPeriod(periodOrRet);
  if (!validDate(from) || !validDate(to)) return 'Set valid start and end dates before exporting an FTA Audit File';
  if (from > to) return 'Period start date must be on or before the end date';
  return null;
}

/** The dirham, whatever currency the company keeps its books in: FAF amounts labelled AED are always dirhams. */
export function aedCurrencyRecord(db) {
  const aed = (db?.records?.['res.currency'] ?? []).find((c) => c.name === 'AED');
  if (!aed) throw new Error('Configure the AED currency before exporting an FTA Audit File');
  return aed;
}

const gridBoxFromKey = (gridKey) => {
  const m = /^VAT201 (\S+) (Base|Tax|Adjustment)$/.exec(String(gridKey ?? ''));
  return m ? { box: m[1], kind: m[2].toLowerCase() } : null;
};

const sortedKey = (arr) => JSON.stringify([...arr].sort());

const gridsByTags = new WeakMap();
/** VAT201 grid key per account tag usable by a UAE company. */
const aeGridByTagId = (db) => {
  const tags = db?.records?.['account.account.tag'] ?? [];
  const aeCountryId = db ? countryIdFor(db, 'AE') : null;
  const cached = gridsByTags.get(tags);
  if (cached?.aeCountryId === aeCountryId) return cached.map;
  const map = new Map(
    tags
      .filter((t) => t.grid_key && (!aeCountryId || !t.country_id || t.country_id === aeCountryId))
      .map((t) => [t.id, t.grid_key]),
  );
  gridsByTags.set(tags, { aeCountryId, map });
  return map;
};

/** Repartition rows of the document side, falling back to the other side only when this side has none. */
const sideRows = (invoiceRows, refundRows, side) => {
  const [own, other] = side === 'refund' ? [refundRows, invoiceRows] : [invoiceRows, refundRows];
  return own?.length ? own : (other ?? []);
};

/** FTA tax code from the structure of one tax: use, rate, and the VAT201 grids on its repartition rows. */
function classifyTaxEvidence(db, { typeTaxUse, amount, amountType, priceIncluded, label, category, rows }) {
  if (typeTaxUse === 'purchase' && amountType === 'division' && amount === 100 && priceIncluded) {
    return UAE_TAX_SPECS.find((s) => s.type_tax_use === 'purchase' && s.amount_type === 'division' && s.amount === 100)?.taxCode ?? 'IM';
  }

  const gridByTag = aeGridByTagId(db);
  const baseBoxes = new Set();
  const taxSignatures = [];
  for (const row of rows) {
    const parsed = (row.tag_ids ?? []).map((id) => gridBoxFromKey(gridByTag.get(id))).filter(Boolean);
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
    if (spec.type_tax_use !== typeTaxUse) continue;
    if ((spec.amount_type ?? 'percent') !== amountType || spec.amount !== amount) continue;
    if (!spec.base.length && spec.tax.every(([, , box]) => !box)) continue;
    const specBaseKey = sortedKey(spec.base);
    const specTaxKey = sortedKey(spec.tax.map(([factor, , box]) => `${factor}|${box ?? ''}`));
    if (baseKey === specBaseKey && taxKey === specTaxKey) return spec.taxCode;
  }
  // Grid-less taxes (0% and exempt purchases, out of scope) share one structure; their stored category tells them apart.
  const declared = category && UAE_TAX_SPECS.find((spec) => spec.type_tax_use === typeTaxUse && spec.taxCategory === category
    && (spec.amount_type ?? 'percent') === amountType && spec.amount === amount && !spec.base.length && spec.tax.every(([, , box]) => !box));
  if (declared) return declared.taxCode;

  if (typeTaxUse === 'sale' && amount === 0) return 'OS';
  if (typeTaxUse === 'purchase' && amount === 0) {
    return String(label ?? '').trim() === 'Exempt' ? 'EX' : 'ZR';
  }
  return amount === 0 ? 'ZR' : 'SR';
}

/**
 * Canonical FTA FAF TaxCode helper derived strictly from the UAE tax record structure and VAT201 grids
 * (never from user-typed tax names or codes). `side` selects the repartition rows a refund posts with.
 */
export function uaeTaxCode(db, taxOrId, { side = 'invoice', seen = new Set() } = {}) {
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
    return firstChild ? uaeTaxCode(db, firstChild, { side, seen }) : 'OS';
  }

  return classifyTaxEvidence(db, {
    typeTaxUse: tax.type_tax_use,
    amount: Number(tax.amount) || 0,
    amountType: tax.amount_type ?? 'percent',
    priceIncluded: tax.price_include_override === 'tax_included' || Boolean(tax.price_include),
    label: tax.invoice_label,
    category: tax.uae_tax_category,
    rows: sideRows(tax.invoice_repartition_line_ids, tax.refund_repartition_line_ids, side),
  });
}

/** TaxCode of one tax component of a posted line, read from the snapshot the line kept at posting. */
const componentTaxCode = (db, component, typeTaxUse, side) => classifyTaxEvidence(db, {
  typeTaxUse,
  amount: Number(component.tax) || 0,
  amountType: component.tax_type ?? 'percent',
  priceIncluded: Boolean(component.tax_include),
  label: component.tax_invoice_label,
  // Only the posted snapshot decides; legacy components without a category fall back to their stored label.
  category: component.tax_uae_category,
  rows: sideRows(component.invoice_repartition_line_ids, component.refund_repartition_line_ids, side),
});

/**
 * The single FTA code a line reports. Components that carry VAT decide it (a zero-rated component beside a
 * standard-rated one adds no VAT of its own); components that carry different codes cannot share one row.
 */
function lineTaxCode(db, { line, computed }, typeTaxUse, side) {
  const candidates = computed.taxes.length
    ? computed.taxes.map((t) => ({ code: componentTaxCode(db, t, typeTaxUse, side), vat: Number(t.amount) || 0 }))
    // A line without a posting snapshot can only be classified from the tax records it names.
    : lineTaxIds(line).map((id) => ({ code: uaeTaxCode(db, id, { side }), vat: 0 }));
  if (!candidates.length) return 'OS';
  const vatBearing = candidates.filter((c) => c.vat !== 0);
  const codes = [...new Set((vatBearing.length ? vatBearing : candidates).map((c) => c.code))];
  if (codes.length > 1) throw new Error('An invoice line combines taxes with different FTA tax codes; split it into one line per tax code');
  return codes[0];
}

/** Whether a posted tax journal item is the negative reverse-charge output offset of its tax. */
const isNegativeOffsetRow = (db, move, taxLine, side, snapshots) => {
  if (!taxLine?.tax_id || !db) return false;
  // The snapshot the document kept at posting wins over today's tax record.
  const tax = snapshots.get(taxLine.tax_id) ?? read(db, 'account.tax', taxLine.tax_id);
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

const sumOf = (values) => values.reduce((s, v) => s + v, 0);

/** Round signed shares and put only the rounding residual on the largest one, so they add up to `target`. */
const settleShares = (target, values, currency) => {
  const rounded = values.map((v) => roundCurrency(v, currency));
  const gap = roundCurrency(target - sumOf(rounded), currency);
  if (gap === 0 || !rounded.length) return rounded;
  const k = rounded.reduce((best, v, i) => (Math.abs(v) > Math.abs(rounded[best]) ? i : best), 0);
  rounded[k] = roundCurrency(rounded[k] + gap, currency);
  return rounded;
};

/**
 * Mixed-discount factor of a posting made before receivable lines recorded the tax computation: whichever of
 * "no tax discount" and "tax discounted" the booked VAT matches best (ties keep the undiscounted contributions).
 */
const legacyDiscountFactor = (booked, rawSum, percent) => {
  if (!booked || !(percent > 0)) return 1;
  const discounted = 1 - percent / 100;
  return Math.abs(rawSum * discounted - booked.dc) < Math.abs(rawSum - booked.dc) ? discounted : 1;
};

/**
 * Split `total` over signed per-line contributions. Same-sign contributions share it in proportion;
 * offsetting ones keep their own sign and only the rounding residual is distributed.
 */
const allocateSigned = (total, values, currency) => {
  if (!values.length) return [];
  if (values.every((v) => v >= 0) || values.every((v) => v <= 0)) {
    const abs = values.map(Math.abs);
    if (sumOf(abs) <= 0) return values.map((_, idx) => (idx === 0 ? roundCurrency(total, currency) : 0));
    const sign = total < 0 ? -1 : 1;
    return allocateCents(Math.abs(total), abs, currency).map((p) => roundCurrency(sign * p, currency) || 0);
  }
  return settleShares(total, values, currency);
};

/** Converts a posting's amounts to dirhams: the document's own AED, else company books in AED, else the dated rate. */
function aedConverter(db, move, aed, companyCurrency, docCurrency) {
  const docIsAed = docCurrency.id === aed.id;
  const companyIsAed = companyCurrency.id === aed.id;
  let rate = null;
  if (!docIsAed && !companyIsAed) {
    rate = conversionRate(db, companyCurrency.id, aed.id, invoiceConversionDate(move), move.company_id ?? 1);
    if (rate == null) throw new Error('Configure an exchange rate to AED before exporting an FTA Audit File');
  }
  return {
    docIsAed,
    toAed: (companyAmount, documentAmount) => roundCurrency(
      docIsAed ? documentAmount : companyIsAed ? companyAmount : companyAmount * rate,
      aed,
    ),
  };
}

function moveListingRows(db, move, { aed, companyCurrency }) {
  const isSale = ['out_invoice', 'out_refund'].includes(move.move_type);
  const isRefund = ['out_refund', 'in_refund'].includes(move.move_type);
  const sign = isRefund ? -1 : 1;
  const side = isRefund ? 'refund' : 'invoice';
  const typeTaxUse = isSale ? 'sale' : 'purchase';
  const companyId = move.company_id ?? 1;
  const docCurrency = documentCurrency(db, move);
  const isForeign = Boolean(move.currency_id && docCurrency && docCurrency.id !== companyCurrency.id);
  const roundingMethod = companyRoundingMethod(db, companyId);
  const { docIsAed, toAed } = aedConverter(db, move, aed, companyCurrency, docCurrency);

  const partner = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  const partnerCountry = partner?.country_id ? read(db, 'res.country', partner.country_id) : null;
  const countryCode = partnerCountry?.code ?? partner?.country ?? '';
  // A purchase row carries the supplier's own document number; the internal sequence stays in TransactionID's move.
  const invoiceNo = (isSale ? '' : String(move.ref ?? '').trim()) || move.name || String(move.id);
  const invoiceDate = move.invoice_date ?? move.date ?? '';
  const transactionId = String(move.id);

  const lineSpecs = (move.invoice_line_ids ?? [])
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => !isSectionOrNote(line))
    .map(({ line, index }) => ({ line, index, computed: computeLineTaxes(line, { currency: docCurrency, roundingMethod, side }) }));
  const docBaseByIndex = new Map(lineSpecs.map((s) => [s.index, roundCurrency(s.computed.untaxed, docCurrency)]));
  // The tax snapshots the document kept at posting identify each tax even after its record is edited.
  const snapshots = new Map();
  for (const spec of lineSpecs) {
    for (const t of spec.computed.taxes) if (t.tax_id != null && !snapshots.has(t.tax_id)) snapshots.set(t.tax_id, t);
  }

  // Posted base per line: the signed share each source line kept in the journal item, reconciled to its total.
  const baseByIndex = new Map();
  for (const bl of move.line_ids ?? []) {
    const sources = bl.invoice_sources ?? [];
    if (!sources.length) continue;
    const blCc = isSale
      ? (Number(bl.credit) || 0) - (Number(bl.debit) || 0)
      : (Number(bl.debit) || 0) - (Number(bl.credit) || 0);
    const hasDocCurrency = isForeign && bl.currency_id === docCurrency.id && bl.amount_currency != null;
    const blDc = hasDocCurrency
      ? (isSale ? -(Number(bl.amount_currency) || 0) : (Number(bl.amount_currency) || 0))
      : (isForeign ? null : blCc);
    const ccShares = settleShares(blCc, sources.map((s) => sign * (Number(s.amount) || 0)), companyCurrency);
    const dcShares = !isForeign
      ? ccShares
      : (blDc != null ? settleShares(blDc, sources.map((s) => sign * (docBaseByIndex.get(s.index) ?? 0)), docCurrency) : null);
    sources.forEach((src, i) => {
      const prev = baseByIndex.get(src.index) ?? { cc: 0, dc: dcShares ? 0 : null };
      baseByIndex.set(src.index, {
        cc: roundCurrency(prev.cc + ccShares[i], companyCurrency),
        dc: dcShares ? roundCurrency((prev.dc ?? 0) + dcShares[i], docCurrency) : prev.dc,
      });
    });
  }

  const rate = invoiceCurrencyRate(db, move);
  // Booked VAT totals per tax from posted journal items, excluding negative reverse-charge output offsets.
  const bookedTax = new Map();
  for (const tl of move.line_ids ?? []) {
    if ((tl.tax_id == null && !tl.tax_name) || tl.tax_grid_base || tl.tax_zero) continue;
    if (isNegativeOffsetRow(db, move, tl, side, snapshots)) continue;
    const cc = isSale
      ? (Number(tl.credit) || 0) - (Number(tl.debit) || 0)
      : (Number(tl.debit) || 0) - (Number(tl.credit) || 0);
    // Older entries may lack the document-currency amount: rebuild it from the booked amount at the invoice's own rate.
    const dc = !isForeign ? cc : (tl.currency_id === docCurrency.id && tl.amount_currency != null
      ? (isSale ? -(Number(tl.amount_currency) || 0) : (Number(tl.amount_currency) || 0))
      : roundCurrency(cc * rate, docCurrency));
    const key = taxBucketKey(tl.tax_id ?? null, tl.tax_name ?? '');
    const prev = bookedTax.get(key) ?? { cc: 0, dc: 0 };
    bookedTax.set(key, {
      cc: roundCurrency(prev.cc + cc, companyCurrency),
      dc: roundCurrency(prev.dc + dc, docCurrency),
    });
  }

  // Signed per-line VAT contributions, so shared tax journal items allocate across lines without losing offsets.
  // Posting scales every line's VAT by the mixed early-payment discount. The receivable line records the discount and
  // how it applied to tax, so a later edit to the payment term cannot change posted rows.
  const discountLine = (move.line_ids ?? []).find((l) => Number(l.discount_percentage) > 0);
  const discountPercent = Number(discountLine?.discount_percentage) || 0;
  const postedFactor = discountLine?.discount_tax_computation
    ? (discountLine.discount_tax_computation === 'mixed' ? 1 - discountPercent / 100 : 1)
    : null;
  const taxContributors = new Map();
  for (const [rowIdx, spec] of lineSpecs.entries()) {
    for (const t of spec.computed.taxes) {
      if ((Number(t.amount) || 0) === 0) continue;
      const key = taxBucketKey(t.tax_id ?? null, t.tax_name ?? '');
      if (!taxContributors.has(key)) taxContributors.set(key, []);
      taxContributors.get(key).push({ rowIdx, doc: sign * (Number(t.amount) || 0) });
    }
  }

  const vatCcPerLine = new Array(lineSpecs.length).fill(0);
  const vatDcPerLine = new Array(lineSpecs.length).fill(0);
  for (const [key, contributors] of taxContributors.entries()) {
    const booked = bookedTax.get(key);
    const rawSum = sumOf(contributors.map((c) => c.doc));
    const factor = postedFactor ?? legacyDiscountFactor(booked, rawSum, discountPercent);
    const docValues = contributors.map((c) => c.doc * factor);
    const fallbackDoc = sumOf(docValues);
    const totalCc = booked ? booked.cc : moveToCompany(db, move, fallbackDoc);
    const ccShares = allocateSigned(totalCc, docValues.map((v) => v / rate), companyCurrency);
    const dcShares = !isForeign
      ? ccShares
      : allocateSigned(booked ? booked.dc : roundCurrency(fallbackDoc, docCurrency), docValues, docCurrency);
    contributors.forEach((c, i) => {
      vatCcPerLine[c.rowIdx] = roundCurrency(vatCcPerLine[c.rowIdx] + ccShares[i], companyCurrency);
      vatDcPerLine[c.rowIdx] = roundCurrency(vatDcPerLine[c.rowIdx] + dcShares[i], docCurrency);
    });
  }

  return lineSpecs.map((spec, idx) => {
    const { line, index, computed } = spec;
    const product = line.product_id ? read(db, 'product', line.product_id) : null;
    const baseEntry = baseByIndex.get(index);
    const docBase = roundCurrency(computed.untaxed, docCurrency);
    const baseCc = baseEntry ? baseEntry.cc : (docBase === 0 ? 0 : moveToCompany(db, move, sign * docBase));
    const baseDc = baseEntry?.dc != null ? baseEntry.dc : roundCurrency(sign * docBase, docCurrency);
    const vatCc = vatCcPerLine[idx];
    const vatDc = vatDcPerLine[idx];

    const common = {
      InvoiceDate: invoiceDate,
      InvoiceNo: invoiceNo,
      PermitNo: line.permit_no || move.permit_no || '',
      TransactionID: transactionId,
      LineNo: idx + 1,
      ProductDescription: line.name || product?.name || '',
      VATValueAED: toAed(vatCc, vatDc) || 0,
      TaxCode: lineTaxCode(db, spec, typeTaxUse, side),
      // Foreign currency is everything but the dirham, including books kept in another currency.
      FCYCode: docIsAed ? '' : docCurrency.name,
      VATFCY: docIsAed ? 0 : (roundCurrency(vatDc, docCurrency) || 0),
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
        SupplyValueAED: toAed(baseCc, baseDc) || 0,
        VATValueAED: common.VATValueAED,
        TaxCode: common.TaxCode,
        Country: countryCode,
        FCYCode: common.FCYCode,
        SupplyFCY: docIsAed ? 0 : (roundCurrency(baseDc, docCurrency) || 0),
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
      PurchaseValueAED: toAed(baseCc, baseDc) || 0,
      VATValueAED: common.VATValueAED,
      TaxCode: common.TaxCode,
      FCYCode: common.FCYCode,
      PurchaseFCY: docIsAed ? 0 : (roundCurrency(baseDc, docCurrency) || 0),
      VATFCY: common.VATFCY,
    };
  });
}

/**
 * Retail sales post a sale entry (not an invoice) through the POS journal; its order keeps the lines and
 * their tax snapshots, so each paid or refunded order lists like the customer document it stands for.
 * Tender-only entries never appear: only the order's first entry books the sale.
 */
function posSupplyMoves(db, companyId, from, to) {
  const moves = [];
  for (const order of search(db, 'pos.order')) {
    const entryId = order.accounting_entries?.[0]?.move_id;
    const entry = entryId != null ? read(db, 'account.move', entryId) : null;
    if (!entry || entry.state !== 'posted' || entry.is_closing || (entry.company_id ?? 1) !== companyId) continue;
    const moveDate = entry.date ?? entry.invoice_date ?? '';
    if (moveDate < from || moveDate > to) continue;
    moves.push({
      ...entry,
      move_type: order.refund_of ? 'out_refund' : 'out_invoice',
      // Retail checkout prices and posts in the company currency, whatever the journal's own currency.
      currency_id: null,
      partner_id: order.partner_id ?? entry.partner_id ?? null,
      name: order.name || entry.name,
      ref: '',
      invoice_date: moveDate,
      invoice_line_ids: order.lines ?? [],
    });
  }
  return moves;
}

function glSourceType(db, move) {
  if (!move) return 'GL';
  // SourceType is the transaction type; credit notes stay distinguishable from the invoices they cancel.
  if (move.move_type === 'out_invoice') return 'AR';
  if (move.move_type === 'out_refund') return 'AR Credit Note';
  if (move.move_type === 'in_invoice') return 'AP';
  if (move.move_type === 'in_refund') return 'AP Credit Note';
  const journal = move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  if (['bank', 'cash', 'credit'].includes(journal?.type)) return 'Cash';
  return 'GL';
}

/**
 * Pure builder for the UAE FTA Audit File (FAF) data for a single UAE company and date range.
 * Reads posted journal moves only; report filters (journal, ledger) never narrow the company-wide file.
 */
export function buildUaeAuditFile(reportDb, periodOrRet = {}, options = {}) {
  // A report hands over its journal-filtered view; the audit file is always the whole scoped company.
  const db = reportDb?.unfilteredDb ?? reportDb;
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

  const periodError = uaeAuditPeriodError(periodOrRet);
  if (periodError) throw new Error(periodError);
  const { from, to } = uaeAuditPeriod(periodOrRet);

  const companyCurrency = companyCurrencyRecord(db, companyId);
  const aed = aedCurrencyRecord(db);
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

  const listingMoves = [
    ...search(db, 'account.move').filter((m) => {
      if (m.state !== 'posted' || m.is_closing) return false;
      if ((m.company_id ?? 1) !== companyId) return false;
      const moveDate = m.date ?? m.invoice_date ?? '';
      return moveDate >= from && moveDate <= to;
    }),
    ...posSupplyMoves(db, companyId, from, to),
  ].sort((a, b) => (a.invoice_date ?? a.date ?? '').localeCompare(b.invoice_date ?? b.date ?? '') || a.id - b.id);

  const purchaseListing = [];
  const supplyListing = [];
  const listingContext = { aed, companyCurrency };
  for (const move of listingMoves) {
    if (['in_invoice', 'in_refund'].includes(move.move_type)) {
      purchaseListing.push(...moveListingRows(db, move, listingContext));
    } else if (['out_invoice', 'out_refund'].includes(move.move_type)) {
      supplyListing.push(...moveListingRows(db, move, listingContext));
    }
  }

  const sumField = (rows, key) => roundCurrency(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0), aed) || 0;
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
  // Year-end closing and reopening entries are real movements of the period, so the file keeps them.
  const gl = generalLedger(scopedDb, { from, to, company_id: companyId, reviewMode: 'posted', includeClosing: true, currency: companyCurrency });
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
    // Listing amounts are dirhams; the general ledger stays in the books' own currency (GLTCurrency).
    currency: aed,
    glCurrency: companyCurrency,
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
  const fmtGl = (v) => formatMoneyCell(db, v, null, faf.glCurrency);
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
      r.TransactionID, r.SourceDocumentID, r.SourceType, fmtGl(r.Debit), fmtGl(r.Credit), fmtGl(r.Balance),
    ]),
    ['GLDataEnd'],
    GL_TOTAL_FIELDS,
    [fmtGl(faf.glTotals.TotalDebit), fmtGl(faf.glTotals.TotalCredit), faf.glTotals.TransactionCountTotal, faf.glTotals.GLTCurrency],
  ];
  return toCsv(rows);
}

const xmlTag = (indent, tag, value) => `${' '.repeat(indent)}<${tag}>${escapeXml(value)}</${tag}>`;

const AED_FIELDS = new Set(['PurchaseValueAED', 'SupplyValueAED', 'VATValueAED']);
const GL_AMOUNT_FIELDS = new Set(['Debit', 'Credit', 'Balance']);
const FCY_FIELDS = new Set(['PurchaseFCY', 'SupplyFCY', 'VATFCY']);

/**
 * Serialize the audit data to escaped XML 1.0 with all four sections and totals. The FTA filing format is the
 * CSV above; this XML is an application-defined data export for integrations, not an FTA filing.
 */
export function uaeAuditFileToXml(db, periodOrRet = {}, options = {}) {
  const faf = buildUaeAuditFile(db, periodOrRet, options);
  const fmtAed = (v) => formatMoneyCell(db, v, null, faf.currency);
  const fmtGl = (v) => formatMoneyCell(db, v, null, faf.glCurrency);
  const fmtFcy = (v, code) => formatMoneyCell(db, v, code, faf.currency);
  const formatField = (row, key) => (
    AED_FIELDS.has(key) ? fmtAed(row[key]) : GL_AMOUNT_FIELDS.has(key) ? fmtGl(row[key]) : FCY_FIELDS.has(key) ? fmtFcy(row[key], row.FCYCode) : row[key]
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
    xmlTag(6, 'TotalDebit', fmtGl(faf.glTotals.TotalDebit)),
    xmlTag(6, 'TotalCredit', fmtGl(faf.glTotals.TotalCredit)),
    xmlTag(6, 'TransactionCountTotal', faf.glTotals.TransactionCountTotal),
    xmlTag(6, 'GLTCurrency', faf.glTotals.GLTCurrency),
    '    </GLTotals>',
    '  </GeneralLedger>',
    '</AuditFile>',
  ].join('\n');
}
