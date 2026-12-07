// Shared invoice print & PDF formatting helpers used by both PrintDoc.jsx and server/invoicePdf.js.
import { invoiceTaxAmount, subtotal, total } from './common.js';
import { conversionRate } from './currency.js';
import { invoiceConversionDate } from './ledger.js';
import { amountInWords } from './payments.js';
import { isSectionOrNote } from './taxes.js';
import { documentCurrency, findCompanyCurrencyRecord, roundCurrency } from '../money.js';

/**
 * Prepare invoice lines for PDF/print rendering, applying Odoo 20 section/subsection
 * collapse_composition (hide component lines, show section subtotal) and collapse_prices
 * (hide component line prices, show section subtotal). Only affects printing.
 */
export function preparePrintInvoiceLines(lines = []) {
  const list = Array.isArray(lines) ? lines : [];
  const sectionSubtotals = new Map();
  const subsectionSubtotals = new Map();
  let activeSectionIdx = null;
  let activeSubsectionIdx = null;

  for (let i = 0; i < list.length; i++) {
    const l = list[i];
    if (!l) continue;
    if (l.display_type === 'line_section') {
      activeSectionIdx = i;
      activeSubsectionIdx = null;
      sectionSubtotals.set(i, 0);
      continue;
    }
    if (l.display_type === 'line_subsection') {
      activeSubsectionIdx = i;
      subsectionSubtotals.set(i, 0);
      continue;
    }
    if (l.display_type === 'line_note' || isSectionOrNote(l)) continue;
    const amt = subtotal(l);
    if (activeSectionIdx != null) {
      sectionSubtotals.set(activeSectionIdx, sectionSubtotals.get(activeSectionIdx) + amt);
    }
    if (activeSubsectionIdx != null) {
      subsectionSubtotals.set(activeSubsectionIdx, subsectionSubtotals.get(activeSubsectionIdx) + amt);
    }
  }

  let currentSection = null;
  let currentSubsection = null;
  return list.map((line, index) => {
    const isSection = line?.display_type === 'line_section';
    const isSubsection = line?.display_type === 'line_subsection';
    const isNote = line?.display_type === 'line_note';

    if (isSection) {
      currentSection = line;
      currentSubsection = null;
      const showSubtotal = Boolean(line.collapse_composition || line.collapse_prices);
      return {
        line,
        index,
        visible: true,
        hidePrices: false,
        isSection: true,
        isSubsection: false,
        isNote: false,
        showSubtotal,
        subtotalAmount: sectionSubtotals.get(index) ?? 0,
      };
    }
    if (isSubsection) {
      currentSubsection = line;
      const visible = !currentSection?.collapse_composition;
      const showSubtotal = Boolean((line.collapse_composition || line.collapse_prices) && !currentSection?.collapse_prices);
      return {
        line,
        index,
        visible,
        hidePrices: false,
        isSection: false,
        isSubsection: true,
        isNote: false,
        showSubtotal,
        subtotalAmount: subsectionSubtotals.get(index) ?? 0,
      };
    }

    const visible = !currentSection?.collapse_composition && !currentSubsection?.collapse_composition;
    const hidePrices = !isNote && Boolean(currentSection?.collapse_prices || currentSubsection?.collapse_prices);
    return {
      line,
      index,
      visible,
      hidePrices,
      isSection: false,
      isSubsection: false,
      isNote,
      showSubtotal: false,
      subtotalAmount: 0,
    };
  });
}

/**
 * Total amount spelled out in words in `lang` ('en' | 'ar') when `company.display_invoice_amount_total_words` is enabled.
 */
export function invoiceTotalInWords(db, move, company, lang = 'en') {
  if (!company?.display_invoice_amount_total_words || !move) return null;
  const rawTotal = move.amount_total ?? (db ? total(move, db) : null);
  if (rawTotal == null || !Number.isFinite(Number(rawTotal))) return null;
  let currency = null;
  try {
    currency = db ? documentCurrency(db, move) : null;
  } catch {
    currency = null;
  }
  const unitLabel = currency?.currency_unit_label || currency?.unit_name || currency?.full_name || currency?.name || '';
  if (!unitLabel) return null;
  try {
    return amountInWords(Math.abs(Number(rawTotal)), unitLabel, { lang });
  } catch {
    return null;
  }
}

/**
 * Tax amounts converted to company currency at the invoice rate (respecting `invoice_currency_rate` override)
 * for foreign-currency invoices when `company.display_invoice_tax_company_currency` is enabled.
 */
export function invoiceCompanyCurrencyTaxes(db, move, company, taxBreakdown = []) {
  if (!company?.display_invoice_tax_company_currency || !move || !db) return null;
  const companyId = move.company_id ?? company.id ?? 1;
  const own = findCompanyCurrencyRecord(db, companyId);
  let doc = null;
  try {
    doc = documentCurrency(db, move);
  } catch {
    doc = null;
  }
  if (!own || !doc || doc.id === own.id) return null;
  const rate = move.invoice_currency_rate != null && move.invoice_currency_rate !== '' && Number(move.invoice_currency_rate) > 0
    ? 1 / Number(move.invoice_currency_rate)
    : conversionRate(db, doc.id, own.id, invoiceConversionDate(move), companyId);
  if (rate == null || !Number.isFinite(rate) || rate <= 0) return null;
  const convert = (amt) => roundCurrency((Number(amt) || 0) * rate, own);
  const taxAmt = move.amount_tax ?? invoiceTaxAmount(move, db) ?? 0;
  return {
    companyCurrency: own,
    rate,
    convert,
    totalTaxCompany: convert(taxAmt),
    breakdownCompany: (taxBreakdown ?? []).map((row) => ({
      ...row,
      companyBase: convert(row.base),
      companyAmount: convert(row.amount),
    })),
  };
}
