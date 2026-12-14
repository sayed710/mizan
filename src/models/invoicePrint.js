// Shared invoice print & PDF formatting helpers used by both PrintDoc.jsx and server/invoicePdf.js.
import { companyRoundingMethod, subtotal, total } from './common.js';
import { hasBookedInvoiceTotals, invoiceTaxDisplayGroups, invoiceTaxTotals } from './ledger.js';
import { amountInWords } from './payments.js';
import { computeLineTaxes, isSectionOrNote } from './taxes.js';
import { documentCurrency, roundCurrency } from '../money.js';

/**
 * Prepare order lines (RFQs, purchase and sales orders) for printing: sections, subsections and notes print as
 * headings and notes, as on the form, without the invoice-only subtotal and collapse rules.
 */
export function prepareOrderPrintLines(lines = []) {
  return (Array.isArray(lines) ? lines : []).map((line, index) => ({
    line, index, visible: true, hidePrices: false,
    isSection: line?.display_type === 'line_section', isSubsection: line?.display_type === 'line_subsection', isNote: line?.display_type === 'line_note',
    showSubtotal: false, subtotalAmount: 0, lineAmount: subtotal(line),
  }));
}

/**
 * Prepare invoice lines for PDF/print rendering, applying Odoo 20 section/subsection
 * collapse_composition (hide component lines, show section subtotal) and collapse_prices
 * (hide component line prices, show section subtotal). Only affects printing.
 */
export function preparePrintInvoiceLines(lines = [], { db = null, move = null, currency = null, roundingMethod = null, side = null } = {}) {
  const list = Array.isArray(lines) ? lines.filter((line) => line?.display_type !== 'cogs') : [];
  let docCurrency = currency;
  if (!docCurrency && db && move) {
    try {
      docCurrency = documentCurrency(db, move);
    } catch {
      docCurrency = null;
    }
  }
  const method = roundingMethod ?? (db && move ? companyRoundingMethod(db, move.company_id) : null);
  const taxSide = side ?? (move && ['out_refund', 'in_refund'].includes(move.move_type) ? 'refund' : 'invoice');

  const sectionSubtotals = new Map();
  const subsectionSubtotals = new Map();
  const lineAmounts = new Map();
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
    const amt = docCurrency
      ? computeLineTaxes(l, { currency: docCurrency, roundingMethod: method, side: taxSide }).untaxed
      : subtotal(l);
    lineAmounts.set(i, amt);
    if (activeSectionIdx != null) {
      sectionSubtotals.set(activeSectionIdx, sectionSubtotals.get(activeSectionIdx) + amt);
    }
    if (activeSubsectionIdx != null) {
      subsectionSubtotals.set(activeSubsectionIdx, subsectionSubtotals.get(activeSubsectionIdx) + amt);
    }
  }

  const finishAmount = (val) => (docCurrency ? roundCurrency(val, docCurrency) : val);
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
        subtotalAmount: finishAmount(sectionSubtotals.get(index) ?? 0),
        lineAmount: 0,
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
        subtotalAmount: finishAmount(subsectionSubtotals.get(index) ?? 0),
        lineAmount: 0,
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
      lineAmount: lineAmounts.get(index) ?? 0,
    };
  });
}

/**
 * Total amount spelled out in words in `lang` ('en' | 'ar') when `company.display_invoice_amount_total_words` is enabled.
 */
export function invoiceTotalInWords(db, move, company, lang = 'en') {
  if (!company?.display_invoice_amount_total_words || !move) return null;
  const rawTotal = (hasBookedInvoiceTotals(db, move) ? invoiceTaxTotals(db, move)?.total : null) ?? move.amount_total ?? (db ? total(move, db) : null);
  if (rawTotal == null || !Number.isFinite(Number(rawTotal))) return null;
  let currency;
  try {
    currency = db ? documentCurrency(db, move) : null;
  } catch {
    currency = null;
  }
  if (!currency) return null;
  try {
    return amountInWords(Math.abs(Number(rawTotal)), currency, { lang });
  } catch {
    return null;
  }
}

/**
 * Tax amounts converted to company currency at the invoice rate (respecting `invoice_currency_rate` override)
 * for foreign-currency invoices when `company.display_invoice_tax_company_currency` is enabled.
 * Matches booked tax journal items when posted, and uses the shared ledger-group rounding allocation for drafts.
 */
export function invoiceCompanyCurrencyTaxes(db, move, company, taxBreakdown = []) {
  if (!company?.display_invoice_tax_company_currency || !move || !db) return null;
  let displayInfo;
  try {
    displayInfo = invoiceTaxDisplayGroups(db, move, move.invoice_line_ids ?? []);
  } catch {
    return null;
  }
  const { rows: groups, totalTaxCompany, documentCurrency: doc, companyCurrency: own, rate } = displayInfo;
  if (!own || !doc || doc.id === own.id || rate == null || !Number.isFinite(rate) || rate <= 0) return null;

  const companyRound = (amt) => roundCurrency(Number(amt) || 0, own);
  const convert = (amt) => companyRound((Number(amt) || 0) * rate);
  const rows = Array.isArray(taxBreakdown) ? taxBreakdown : [];

  const breakdownCompany = (() => {
    if (!rows.length) return [];
    const mapped = groups.length === rows.length
      ? rows.map((row, idx) => ({
          ...row,
          companyBase: groups[idx].base,
          companyAmount: groups[idx].amount,
        }))
      : rows.map((row) => ({
          ...row,
          companyBase: convert(row.base),
          companyAmount: convert(row.amount),
        }));
    const gap = companyRound(totalTaxCompany - mapped.reduce((s, r) => s + r.companyAmount, 0));
    if (gap !== 0 && mapped.length) {
      const largest = mapped.reduce((best, r, i) => (Math.abs(r.companyAmount) > Math.abs(mapped[best].companyAmount) ? i : best), 0);
      mapped[largest] = { ...mapped[largest], companyAmount: companyRound(mapped[largest].companyAmount + gap) };
    }
    return mapped;
  })();

  return {
    companyCurrency: own,
    rate,
    convert,
    totalTaxCompany,
    breakdownCompany,
  };
}

/** Resolve a signature only when this customer document may display it. */
export function printableInvoiceSigner(_db, move, company, { proforma = false } = {}) {
  if (proforma || move?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(move.move_type) || !company?.sign_invoice) return null;
  return move.signing_signature ? { name: move.signing_user_name, sign_signature: move.signing_signature } : null;
}
