// Shared invoice print & PDF formatting helpers used by both PrintDoc.jsx and server/invoicePdf.js.
import { read } from '../orm.js';
import { amounts, appliedCashRounding, companyRoundingMethod, subtotal, total } from './common.js';
import { conversionRate } from './currency.js';
import { invoiceConversionDate, invoiceTaxGroups } from './ledger.js';
import { amountInWords } from './payments.js';
import { computeLineTaxes, isSectionOrNote, taxGroups } from './taxes.js';
import { mixedDiscountFactor } from './terms.js';
import { cashRound, documentCurrency, findCompanyCurrencyRecord, roundCurrency } from '../money.js';

/**
 * Prepare invoice lines for PDF/print rendering, applying Odoo 20 section/subsection
 * collapse_composition (hide component lines, show section subtotal) and collapse_prices
 * (hide component line prices, show section subtotal). Only affects printing.
 */
export function preparePrintInvoiceLines(lines = [], { db = null, move = null, currency = null, roundingMethod = null, side = null } = {}) {
  const list = Array.isArray(lines) ? lines : [];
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
  const rawTotal = move.amount_total ?? (db ? total(move, db) : null);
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
 * Posting books and rounds every (account, tax, tags) group separately; merge those groups per tax identity and tags
 * for display, summing the already-converted amounts so the printed rows add up to the booked tax.
 */
function displayTaxGroups(groups, companyRound = (n) => n, docRound = (n) => n) {
  const by = new Map();
  for (const g of groups) {
    const key = `${g.tax_id ?? `label:${g.tax_name}`}|${g.tax_group_id ?? ''}|${(g.tax_tag_ids ?? []).join(',')}`;
    const prev = by.get(key);
    by.set(key, prev
      ? {
          ...prev,
          amount: companyRound(prev.amount + g.amount),
          base: companyRound(prev.base + g.base),
          document_amount: docRound(prev.document_amount + g.document_amount),
        }
      : { ...g });
  }
  return [...by.values()];
}

/**
 * Resolve draft tax groups using the ledger's account-aware grouping, conversion, and discount rules.
 * Incomplete drafts (e.g. missing journal or tax/income account configuration) cannot post yet and return null
 * so callers can fall back to plain per-tax conversion.
 */
function draftLedgerTaxGroups(db, move, roundingMethod) {
  try {
    return invoiceTaxGroups(db, move, roundingMethod);
  } catch (err) {
    if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) throw err;
    return null;
  }
}

/**
 * Tax amounts converted to company currency at the invoice rate (respecting `invoice_currency_rate` override)
 * for foreign-currency invoices when `company.display_invoice_tax_company_currency` is enabled.
 * Matches booked tax journal items when posted, and applies ledger grouping/discount/cash-rounding rules for drafts.
 */
export function invoiceCompanyCurrencyTaxes(db, move, company, taxBreakdown = []) {
  if (!company?.display_invoice_tax_company_currency || !move || !db) return null;
  const companyId = move.company_id ?? company.id ?? 1;
  const own = findCompanyCurrencyRecord(db, companyId);
  let doc;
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

  const invRate = 1 / rate;
  const companyRound = (amt) => roundCurrency(Number(amt) || 0, own);
  const docRound = (amt) => roundCurrency(Number(amt) || 0, doc);
  const convert = (amt) => companyRound((Number(amt) || 0) * rate);
  const roundingMethod = companyRoundingMethod(db, companyId);
  const side = ['out_refund', 'in_refund'].includes(move.move_type) ? 'refund' : 'invoice';
  const sale = !['in_invoice', 'in_refund'].includes(move.move_type);
  const refund = ['out_refund', 'in_refund'].includes(move.move_type);
  const lines = move.invoice_line_ids ?? [];
  const rawGroups = taxGroups(lines, () => null, invRate, doc, own, { roundingMethod, side });
  const rows = Array.isArray(taxBreakdown) ? taxBreakdown : [];

  const alignWithBreakdown = (groupAmounts, canonicalTotal) => {
    if (!rows.length) return [];
    const mapped = groupAmounts.length === rows.length
      ? rows.map((row, idx) => ({
          ...row,
          companyBase: groupAmounts[idx].base,
          companyAmount: groupAmounts[idx].amount,
        }))
      : rows.map((row) => ({
          ...row,
          companyBase: convert(row.base),
          companyAmount: convert(row.amount),
        }));
    const gap = companyRound(canonicalTotal - mapped.reduce((s, r) => s + r.companyAmount, 0));
    if (gap !== 0 && mapped.length) {
      const largest = mapped.reduce((best, r, i) => (Math.abs(r.companyAmount) > Math.abs(mapped[best].companyAmount) ? i : best), 0);
      mapped[largest] = { ...mapped[largest], companyAmount: companyRound(mapped[largest].companyAmount + gap) };
    }
    return mapped;
  };

  if (move.state === 'posted' && (move.line_ids ?? []).length) {
    const creditSign = sale !== refund ? 1 : -1;
    const bookedTaxLines = (move.line_ids ?? []).filter((l) =>
      (l.tax_name || l.tax_id != null)
      && !l.tax_zero
      && !l.tax_grid_base
      && l.display_type !== 'rounding'
      && !['asset_receivable', 'liability_payable'].includes(read(db, 'account.account', l.account_id)?.account_type)
    );
    const totalTaxCompany = companyRound(bookedTaxLines.reduce((s, l) => s + creditSign * ((Number(l.credit) || 0) - (Number(l.debit) || 0)), 0));
    const bucketed = rawGroups.map((g) => ({ ...g, bookedAmount: 0 }));
    const tagKey = (tags) => JSON.stringify([...(tags ?? [])].sort((a, b) => a - b));
    for (const bl of bookedTaxLines) {
      const amt = companyRound(creditSign * ((Number(bl.credit) || 0) - (Number(bl.debit) || 0)));
      const blTags = tagKey(bl.tax_tag_ids);
      const sameTax = (g) => (bl.tax_id != null
        ? g.tax_id === bl.tax_id
        // Without a tax ID, tax grouping falls back to the tax label: two plain rates are distinct taxes, never one.
        : g.tax_id == null && Boolean(bl.tax_name) && (g.tax_name === bl.tax_name || g.invoice_label === bl.tax_name));
      let idx = bucketed.findIndex((g) => sameTax(g) && tagKey(g.tax_tag_ids) === blTags);
      if (idx === -1) idx = bucketed.findIndex(sameTax);
      if (idx === -1 && bl.tax_id != null && bl.tax_name) idx = bucketed.findIndex((g) => g.tax_name === bl.tax_name || g.invoice_label === bl.tax_name);
      if (idx !== -1) bucketed[idx].bookedAmount = companyRound(bucketed[idx].bookedAmount + amt);
    }
    const groupAmounts = bucketed.map((g) => ({ base: g.base, amount: g.bookedAmount }));
    return {
      companyCurrency: own,
      rate,
      convert,
      totalTaxCompany,
      breakdownCompany: alignWithBreakdown(groupAmounts, totalTaxCompany),
    };
  }

  const term = move.invoice_payment_term_id && read(db, 'account.payment.term', move.invoice_payment_term_id);
  const discountFactor = mixedDiscountFactor(term);
  // Same account-aware grouping, conversion, discount, and biggest-tax cash rounding as posting;
  // merge per-account groups into display rows only after cash rounding so row totals match posting.
  const ledgerGroups = draftLedgerTaxGroups(db, move, roundingMethod);
  const preMergeGroups = (ledgerGroups ?? (discountFactor === 1
    ? rawGroups
    : rawGroups.map((g) => {
        const docBase = docRound(g.base * invRate * discountFactor);
        const docAmt = docRound(g.document_amount * discountFactor);
        return { ...g, document_amount: docAmt, amount: companyRound(docAmt * rate), base: companyRound(docBase * rate) };
      }))).map((g) => ({ ...g }));

  const netTaxDoc = docRound(preMergeGroups.reduce((s, g) => s + g.document_amount, 0));
  const rounding = appliedCashRounding(move.invoice_cash_rounding_id ? read(db, 'account.cash.rounding', move.invoice_cash_rounding_id) : null, netTaxDoc !== 0);
  if (rounding && rounding.strategy === 'biggest_tax' && netTaxDoc !== 0 && preMergeGroups.length) {
    const rawTotalDoc = discountFactor !== 1
      ? docRound(amounts(lines, doc, { roundingMethod, side }).untaxed + preMergeGroups.reduce((s, g) => s + g.document_amount, 0))
      : amounts(lines, doc, { roundingMethod, side }).total;
    const totalDoc = docRound(cashRound(rawTotalDoc, rounding.rounding, rounding.rounding_method));
    const diffDoc = docRound(totalDoc - rawTotalDoc);
    const diff = companyRound(diffDoc * rate);
    if (diffDoc !== 0) {
      const largest = preMergeGroups.reduce(
        (best, g, i) => (Math.abs(g.amount) > Math.abs(preMergeGroups[best].amount) || (Math.abs(g.amount) === Math.abs(preMergeGroups[best].amount) && Math.abs(g.document_amount) > Math.abs(preMergeGroups[best].document_amount)) ? i : best),
        0,
      );
      preMergeGroups[largest] = {
        ...preMergeGroups[largest],
        amount: companyRound(preMergeGroups[largest].amount + diff),
        document_amount: docRound(preMergeGroups[largest].document_amount + diffDoc),
      };
    }
  }
  const groups = ledgerGroups ? displayTaxGroups(preMergeGroups, companyRound, docRound) : preMergeGroups;

  const totalTaxCompany = companyRound(groups.reduce((s, g) => s + g.amount, 0));
  return {
    companyCurrency: own,
    rate,
    convert,
    totalTaxCompany,
    breakdownCompany: alignWithBreakdown(groups, totalTaxCompany),
  };
}
