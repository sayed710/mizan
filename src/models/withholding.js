// Withholding taxes on payment (Odoo 20 l10n_account_withholding_tax): expected totals, prorated register lines, and journal items.
import { read, search, write } from '../orm.js';
import { companyCurrencyRecord, documentCurrency, roundCurrency } from '../money.js';
import { accountInCompany } from './account-company.js';
import { companyRoundingMethod, pad, total } from './common.js';
import { rateAt, toCompany } from './currency.js';
import { invoiceCounterpartAccount, resolveCompanyAccount } from './ledger.js';
import { computeLineTaxes, isSectionOrNote, mapAccount, taxBaseTags, taxLabel, taxRepartitionSplits, taxSnapshot } from './taxes.js';

export const WITHHOLD_OPTIONS = [
  ['withhold_pay', 'Withhold and Pay'],
  ['withhold', 'Withhold Only'],
  ['payment', 'Payment Only'],
];

const INVOICE_TYPES = ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'];
const isInvoiceMove = (m) => Boolean(m && INVOICE_TYPES.includes(m.move_type));
const isRefundMove = (m) => Boolean(m && ['out_refund', 'in_refund'].includes(m.move_type));

/** Whether `companyId` has at least one active withholding tax (optionally matching `'sale'` or `'purchase'`). */
export function hasWithholdingTaxes(db, companyId = 1, typeTaxUse = null) {
  if (!db) return false;
  return search(db, 'account.tax').some((t) => (
    t.active !== false
    && Boolean(t.is_withholding_tax)
    && (!t.company_id || t.company_id === (companyId ?? 1))
    && (!typeTaxUse || t.type_tax_use === typeTaxUse)
  ));
}

/** Payment-side tax use for withholding taxes on a move or payment (`'purchase'` for supplier, `'sale'` for customer). */
export function withholdingTaxUseFor(record) {
  if (!record) return 'sale';
  if (record.partner_type) return record.partner_type === 'supplier' ? 'purchase' : 'sale';
  return ['in_invoice', 'in_refund'].includes(record.move_type) ? 'purchase' : 'sale';
}

/** Expected withholding total on an invoice/bill in its document currency (`>= 0`). */
export function moveWithholdingTotal(r, db) {
  if (!r || !isInvoiceMove(r)) return 0;
  let docCurr = null;
  if (db) {
    try {
      docCurr = documentCurrency(db, r);
    } catch {
      docCurr = null;
    }
  }
  const roundingMethod = companyRoundingMethod(db, r?.company_id);
  const side = isRefundMove(r) ? 'refund' : 'invoice';
  let sum = 0;
  for (const l of r.invoice_line_ids ?? []) {
    if (!l || isSectionOrNote(l)) continue;
    const computed = computeLineTaxes(l, { currency: docCurr, roundingMethod, side, includeWithholding: true });
    for (const t of computed.taxes) {
      if (!t.tax_is_withholding) continue;
      for (const split of taxRepartitionSplits(t, l, side, docCurr).splits) {
        sum += -(Number(split.amount) || 0);
      }
    }
  }
  return roundCurrency(sum, docCurr) || 0;
}

/** Already deducted withholding amount on an invoice/bill in its document currency. */
export function moveWithholdingDeducted(r, db) {
  if (!r || !db || !isInvoiceMove(r)) return 0;
  let docCurr;
  try {
    docCurr = documentCurrency(db, r);
  } catch {
    return 0;
  }
  const companyCurr = companyCurrencyRecord(db, r.company_id);
  const companyId = r.company_id ?? 1;
  let cpAcc = null;
  try {
    cpAcc = invoiceCounterpartAccount(db, r);
  } catch {
    cpAcc = null;
  }
  // On out_invoice / in_refund, payment credits counterpart (-) and WH tax debits (+).
  const whSign = ['out_invoice', 'in_refund'].includes(r.move_type) ? 1 : -1;
  const cpSign = -whSign;

  const byMoveId = new Map();
  for (const row of r.payments ?? []) {
    if (row.reversed || row.unapplied || row.discount || !row.move_id) continue;
    const prev = byMoveId.get(row.move_id) ?? { rows: [] };
    prev.rows.push(row);
    byMoveId.set(row.move_id, prev);
  }

  let totalDeducted = 0;
  for (const [moveId, { rows }] of byMoveId) {
    // Raw stored payment move: only line_ids, state, and date are needed, avoiding computed-field recursion across reconciled moves.
    const pmove = (db.records?.['account.move'] ?? []).find((m) => m.id === moveId);
    if (!pmove || pmove.state !== 'posted') continue;
    const payment = (db.records?.['account.payment'] ?? []).find((p) => p.move_id === moveId && p.state === 'posted');

    const rowComp = rows.reduce(
      (s, row) => s + (Number(row.company_amount) || toCompany(db, r.currency_id, Number(row.amount) || 0, row.date ?? pmove.date, companyId)),
      0,
    );
    let ratio = 1;
    if (cpAcc) {
      const cpTotalComp = (pmove.line_ids ?? [])
        .filter((l) => l.account_id === cpAcc && (!r.partner_id || l.partner_id === r.partner_id))
        .reduce((s, l) => s + ((Number(l.debit) || 0) - (Number(l.credit) || 0)) * cpSign, 0);
      ratio = cpTotalComp > 1e-9 ? Math.min(1, Math.max(0, rowComp / cpTotalComp)) : 0;
    }

    const payWhLines = payment && payment.withhold !== 'payment' ? (payment.withholding_line_ids ?? []) : null;
    if (payWhLines?.length) {
      const payCurrId = payment.currency_id ?? companyCurr?.id;
      for (const pl of payWhLines) {
        if (pl.source_move_id != null && pl.source_move_id !== r.id) continue;
        const amtDoc = convertBetweenCurrencies(db, Number(pl.amount) || 0, payCurrId, docCurr?.id, pmove.date ?? rows[0].date, companyId);
        totalDeducted += pl.source_move_id === r.id ? amtDoc : amtDoc * ratio;
      }
      continue;
    }

    if (!(ratio > 0)) continue;
    const whLines = (pmove.line_ids ?? []).filter((l) => l.tax_id && read(db, 'account.tax', l.tax_id)?.is_withholding_tax);
    if (!whLines.length) continue;

    for (const wl of whLines) {
      let wlDoc;
      if (wl.currency_id && docCurr?.id && wl.currency_id === docCurr.id && wl.amount_currency != null) {
        wlDoc = Number(wl.amount_currency) * whSign;
      } else {
        const wlComp = ((Number(wl.debit) || 0) - (Number(wl.credit) || 0)) * whSign;
        if (!r.currency_id || !companyCurr?.id || r.currency_id === companyCurr.id) {
          wlDoc = wlComp;
        } else {
          const rate = rateAt(db, r.currency_id, pmove.date ?? rows[0].date, companyId) || 1;
          wlDoc = wlComp * rate;
        }
      }
      totalDeducted += wlDoc * ratio;
    }
  }
  return roundCurrency(totalDeducted, docCurr) || 0;
}

/** Remaining withholding amount left to deduct on an invoice/bill. */
export function moveWithholdingResidual(r, db) {
  if (!r || !isInvoiceMove(r)) return 0;
  let docCurr = null;
  if (db) {
    try {
      docCurr = documentCurrency(db, r);
    } catch {
      docCurr = null;
    }
  }
  return roundCurrency(moveWithholdingTotal(r, db) - moveWithholdingDeducted(r, db), docCurr) || 0;
}

/** Net open amount due after deducting remaining withholding (`amount_residual - max(0, withholding_residual)`). */
export function moveWithholdingNetResidual(r, db, residualAmount) {
  let docCurr = null;
  if (db) {
    try {
      docCurr = documentCurrency(db, r);
    } catch {
      docCurr = null;
    }
  }
  const whRes = moveWithholdingResidual(r, db);
  return whRes > 0 ? roundCurrency((Number(residualAmount) || 0) - whRes, docCurr) : (Number(residualAmount) || 0);
}

/** Convert an amount from `fromCurrId` to `toCurrId` at `date`. */
function convertBetweenCurrencies(db, amount, fromCurrId, toCurrId, date, companyId) {
  if (!amount) return 0;
  const companyCurr = companyCurrencyRecord(db, companyId);
  const srcId = fromCurrId ?? companyCurr?.id;
  const dstId = toCurrId ?? companyCurr?.id;
  if (!srcId || !dstId || srcId === dstId) return Number(amount) || 0;
  const dstCurr = read(db, 'res.currency', dstId);
  const compAmt = srcId === companyCurr?.id ? (Number(amount) || 0) : toCompany(db, srcId, amount, date, companyId);
  if (dstId === companyCurr?.id) return roundCurrency(compAmt, dstCurr);
  const rate = rateAt(db, dstId, date, companyId) || 1;
  return roundCurrency(compAmt * rate, dstCurr);
}

/** Sum of withholding amounts on a payment or register wizard (`0` when `'payment'`). */
export function totalWithholdingLineAmount(lines = [], currency = null, withhold = 'withhold_pay') {
  if (withhold === 'payment') return 0;
  const total = (lines ?? []).reduce((sum, l) => sum + (Number(l?.amount) || 0), 0);
  return roundCurrency(total, currency) || 0;
}

/**
 * Build default prorated withholding lines for the given posted documents, matching Odoo's
 * `_compute_withholding_line_ids` + `comodel_percentage_paid_factor` scaling.
 */
export function prepareDefaultWithholdingLines(db, docs, { paymentAmount, payCurrencyId, date, withhold = 'withhold_pay', totalDocAmountFn = null } = {}) {
  const list = (docs ?? []).filter(Boolean);
  if (!list.length || withhold === 'payment') return [];
  const companyId = list[0].company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  const defaultAccountId = company?.withholding_tax_base_account_id ?? null;
  const payCurr = payCurrencyId ? read(db, 'res.currency', payCurrencyId) : companyCurrencyRecord(db, companyId);
  const roundingMethod = companyRoundingMethod(db, companyId);

  const grouped = new Map();
  let sourceMovesTotal = 0;
  let sourceWhTotal = 0;

  for (const doc of list) {
    const whExpectedTotal = moveWithholdingTotal(doc, db);
    const whRemaining = moveWithholdingResidual(doc, db);
    if (!(whRemaining > 1e-9) || !(whExpectedTotal > 1e-9)) continue;
    const docCurr = documentCurrency(db, doc);
    const side = isRefundMove(doc) ? 'refund' : 'invoice';
    const docRemaining = Math.max(0, roundCurrency(total(doc, db) - (Number(doc.amount_paid) || 0), docCurr));
    const docTotal = totalDocAmountFn ? totalDocAmountFn(doc) : docRemaining;
    sourceMovesTotal += convertBetweenCurrencies(db, docTotal, doc.currency_id, payCurr?.id, date, companyId);
    sourceWhTotal += convertBetweenCurrencies(db, whRemaining, doc.currency_id, payCurr?.id, date, companyId);
    const whRatio = whRemaining / whExpectedTotal;

    for (const invLine of doc.invoice_line_ids ?? []) {
      if (!invLine || isSectionOrNote(invLine)) continue;
      const computed = computeLineTaxes(invLine, { currency: docCurr, roundingMethod, side, includeWithholding: true });
      const distribution = invLine.analytic_distribution ?? (invLine.analytic_account_id ? { [invLine.analytic_account_id]: 100 } : {});
      const distKey = JSON.stringify(Object.entries(distribution).sort(([a], [b]) => a.localeCompare(b)));
      for (const t of computed.taxes) {
        if (!t.tax_is_withholding || !t.tax_id) continue;
        const tax = read(db, 'account.tax', t.tax_id);
        if (!tax) continue;
        const rawTaxAmt = taxRepartitionSplits(t, invLine, side, docCurr).splits.reduce((s, sp) => s - (Number(sp.amount) || 0), 0);
        const remBaseDoc = (Number(t.base) || computed.untaxed) * whRatio;
        const remTaxDoc = rawTaxAmt * whRatio;
        const origBase = convertBetweenCurrencies(db, remBaseDoc, doc.currency_id, payCurr?.id, date, companyId);
        const origTax = convertBetweenCurrencies(db, remTaxDoc, doc.currency_id, payCurr?.id, date, companyId);
        const accountId = defaultAccountId ?? invLine.account_id ?? null;
        const key = `${doc.id}|${tax.id}|${accountId ?? ''}|${distKey}`;
        const prev = grouped.get(key) ?? {
          source_move_id: doc.id,
          tax_id: tax.id,
          name: '',
          account_id: accountId,
          analytic_distribution: distribution,
          original_base_amount: 0,
          original_tax_amount: 0,
        };
        prev.original_base_amount += origBase;
        prev.original_tax_amount += origTax;
        grouped.set(key, prev);
      }
    }
  }

  if (!grouped.size) return [];
  const amt = Number(paymentAmount);
  const denom = withhold === 'withhold' ? sourceWhTotal : sourceMovesTotal;
  const factor = denom > 0 && Number.isFinite(amt) ? Math.max(0, amt / denom) : 1;

  let seq = 0;
  const out = [];
  for (const row of grouped.values()) {
    const origBase = roundCurrency(row.original_base_amount, payCurr);
    const origTax = roundCurrency(row.original_tax_amount, payCurr);
    const base_amount = roundCurrency(origBase * factor, payCurr);
    const amount = roundCurrency(origTax * factor, payCurr);
    if (base_amount === 0 && amount === 0) continue;
    seq += 1;
    out.push({
      line_id: `wh_${seq}`,
      source_move_id: row.source_move_id,
      tax_id: row.tax_id,
      name: '',
      base_amount,
      amount,
      account_id: row.account_id,
      analytic_distribution: row.analytic_distribution,
      original_base_amount: origBase,
      original_tax_amount: origTax,
      source_invoice_total: roundCurrency(sourceMovesTotal, payCurr),
      source_withholding_total: roundCurrency(sourceWhTotal, payCurr),
    });
  }
  return out;
}

/** Re-prorate invoice-linked withholding lines when the payment amount or withhold mode changes. */
export function rescaleWithholdingLines(db, lines = [], { paymentAmount, payCurrencyId, companyId = 1, withhold = 'withhold_pay' } = {}) {
  const payCurr = payCurrencyId ? read(db, 'res.currency', payCurrencyId) : companyCurrencyRecord(db, companyId);
  const amt = Number(paymentAmount);
  if (!Number.isFinite(amt)) return lines;
  return (lines ?? []).map((line) => {
    const origBase = Number(line.original_base_amount);
    const origTax = Number(line.original_tax_amount);
    const denom = withhold === 'withhold' ? Number(line.source_withholding_total) : Number(line.source_invoice_total);
    if (!(origBase > 0) || !(denom > 0)) return line;
    const factor = Math.max(0, amt / denom);
    return {
      ...line,
      base_amount: roundCurrency(origBase * factor, payCurr),
      amount: roundCurrency(origTax * factor, payCurr),
    };
  });
}

/** One2many onchange handler for a single withholding line row (`tax_id` or `base_amount` edits). */
export function onchangeWithholdingLine(line, key, db, parent) {
  if (!line || !db) return line;
  const companyId = parent?.company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  const payCurr = parent?.currency_id ? read(db, 'res.currency', parent.currency_id) : companyCurrencyRecord(db, companyId);
  const tax = line.tax_id ? read(db, 'account.tax', line.tax_id) : null;

  if (key === 'tax_id') {
    const accountId = line.account_id ?? company?.withholding_tax_base_account_id ?? null;
    const baseAmt = Number(line.base_amount) || 0;
    const newAmt = tax
      ? (tax.amount_type === 'fixed'
        ? roundCurrency(Math.abs(Number(tax.amount) || 0), payCurr)
        : roundCurrency(baseAmt * Math.abs(Number(tax.amount) || 0) / 100, payCurr))
      : 0;
    return {
      ...line,
      account_id: accountId,
      original_base_amount: null,
      original_tax_amount: null,
      amount: newAmt,
    };
  }
  if (key === 'base_amount') {
    const baseAmt = Number(line.base_amount) || 0;
    let newAmt = Number(line.amount) || 0;
    if (Number(line.original_base_amount) > 0 && line.original_tax_amount != null) {
      newAmt = roundCurrency(Number(line.original_tax_amount) * baseAmt / Number(line.original_base_amount), payCurr);
    } else if (tax) {
      newAmt = tax.amount_type === 'fixed'
        ? roundCurrency(Math.abs(Number(tax.amount) || 0), payCurr)
        : roundCurrency(baseAmt * Math.abs(Number(tax.amount) || 0) / 100, payCurr);
    }
    return { ...line, amount: newAmt };
  }
  return line;
}

/** Compute the valid forbidden liquidity/transfer account IDs for a withholding line on a payment. */
function forbiddenWithholdingBaseAccountIds(db, company, journal = null, liquidityAccountId = null, outstandingAccountId = null) {
  const ids = new Set();
  if (company?.transfer_account_id) ids.add(company.transfer_account_id);
  if (liquidityAccountId) ids.add(liquidityAccountId);
  if (outstandingAccountId) ids.add(outstandingAccountId);
  if (journal?.default_account_id) ids.add(journal.default_account_id);
  for (const ml of search(db, 'account.payment.method.line')) {
    if (journal && ml.journal_id !== journal.id) continue;
    if (ml.payment_account_id) ids.add(ml.payment_account_id);
  }
  return ids;
}

/**
 * Validate withholding mode and lines on a payment/wizard (diff-verifiable, usable in both `guard` and posting).
 * Returns an error string or `null`.
 */
export function withholdingPaymentError(db, payment, { journal = null, liquidityAccountId = null, outstandingAccountId = null } = {}) {
  if (!payment) return null;
  const mode = payment.withhold ?? 'payment';
  if (!['withhold_pay', 'withhold', 'payment'].includes(mode)) return 'Select a valid withholding option';
  const lines = payment.withholding_line_ids ?? [];
  if (mode === 'payment' || (!lines.length && mode !== 'withhold')) return null;
  if (mode === 'withhold' && !lines.length) {
    return 'Withhold Only requires at least one withholding line';
  }
  const companyId = payment.company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  const payCurr = payment.currency_id ? read(db, 'res.currency', payment.currency_id) : companyCurrencyRecord(db, companyId);
  const step = Number(payCurr?.rounding ?? 0.01);
  const resolvedJournal = journal ?? (payment.journal_id ? read(db, 'account.journal', payment.journal_id) : null);
  const forbidden = forbiddenWithholdingBaseAccountIds(db, company, resolvedJournal, liquidityAccountId, outstandingAccountId);
  const expectedUse = withholdingTaxUseFor(payment);

  let whTotal = 0;
  for (const line of lines) {
    const tax = line.tax_id ? read(db, 'account.tax', line.tax_id) : null;
    if (!tax || !tax.is_withholding_tax) return 'Select a withholding tax on each withholding line';
    if (tax.company_id && tax.company_id !== companyId) return 'Withholding tax must belong to the payment company';
    if (payment.partner_type && tax.type_tax_use && tax.type_tax_use !== expectedUse) {
      return 'Withholding tax type does not match the payment partner type';
    }
    const baseAmt = Number(line.base_amount);
    if (!Number.isFinite(baseAmt) || baseAmt <= 0) {
      return 'The base amount of a withholding tax line must be above 0.';
    }
    const lineAmt = Number(line.amount);
    if (!Number.isFinite(lineAmt) || lineAmt < 0) {
      return 'Withheld amount on a withholding line must be non-negative';
    }
    const baseAccountId = line.account_id ?? company?.withholding_tax_base_account_id;
    if (!baseAccountId) {
      return 'Configure a Withholding Tax Base account in Accounting Settings or select one on each withholding line';
    }
    const acc = read(db, 'account.account', baseAccountId);
    if (!acc || acc.active === false || !accountInCompany(acc, companyId)) {
      return 'Withholding tax base account must be an active account belonging to this company';
    }
    if (['asset_cash', 'liability_credit_card', 'off_balance'].includes(acc.account_type) || forbidden.has(acc.id)) {
      return 'Withholding tax base account cannot be a liquidity or transfer account';
    }
    whTotal += lineAmt;
  }
  const roundedWh = roundCurrency(whTotal, payCurr);
  const payAmt = roundCurrency(Number(payment.amount) || 0, payCurr);
  if (mode === 'withhold') {
    if (Math.abs(roundedWh - payAmt) > step + 1e-9) {
      return 'In Withhold Only mode, total withheld amount must equal the payment amount';
    }
  } else if (roundedWh > payAmt + step + 1e-9) {
    return 'Total withholding amount cannot exceed the payment amount';
  }
  return null;
}

/**
 * Generate journal entry lines (`WH Tax`, `WH Base`, `WH Base Counterpart`) and optionally consume per-tax
 * withholding sequence numbers when posting a payment with withholding lines.
 */
export function buildWithholdingJournalItems(db, {
  companyId = 1,
  date,
  partnerId,
  partnerType = 'customer',
  inbound = true,
  isRefund = false,
  currencyId = null,
  journal = null,
  liquidityAccountId = null,
  outstandingAccountId = null,
  withhold = 'withhold_pay',
  lines = [],
  consumeSequences = true,
} = {}) {
  let nextDb = db;
  if (withhold === 'payment' || !lines.length) {
    return { db: nextDb, entryLines: [], resolvedLines: lines, whTotalDoc: 0, whTotalComp: 0 };
  }

  const company = read(nextDb, 'res.company', companyId);
  const companyCurr = companyCurrencyRecord(nextDb, companyId);
  const payCurrId = currencyId ?? companyCurr?.id;
  const payCurr = payCurrId ? read(nextDb, 'res.currency', payCurrId) : companyCurr;
  const isForeign = Boolean(payCurrId && companyCurr?.id && payCurrId !== companyCurr.id);
  const roundPay = (n) => roundCurrency(n, payCurr);
  const roundComp = (n) => roundCurrency(n, companyCurr);
  const toComp = (n) => (isForeign ? toCompany(nextDb, payCurrId, n, date, companyId) : roundComp(n));

  const validationErr = withholdingPaymentError(nextDb, {
    company_id: companyId,
    currency_id: payCurrId,
    partner_type: partnerType,
    amount: lines.reduce((s, l) => s + (Number(l.amount) || 0), 0) + (withhold === 'withhold' ? 0 : 1e9),
    withhold,
    withholding_line_ids: lines,
    journal_id: journal?.id ?? null,
  }, { journal, liquidityAccountId, outstandingAccountId });
  if (validationErr) throw new Error(validationErr);

  const side = isRefund ? 'refund' : 'invoice';
  const defaultBaseAccountId = company?.withholding_tax_base_account_id ?? null;
  const fxFields = (sign, docVal) => (isForeign ? { currency_id: payCurrId, amount_currency: roundPay(sign * docVal) } : {});

  const resolvedLines = [];
  const taxEntryLines = [];
  const aggregatedBases = new Map();
  let whTotalDoc = 0;
  let whTotalComp = 0;

  for (const line of lines) {
    const tax = read(nextDb, 'account.tax', line.tax_id);
    let lineName = String(line.name ?? '').trim();
    if (consumeSequences && !lineName && tax?.withholding_sequence_prefix) {
      const nextNum = Number(tax.withholding_sequence_next_number) || 1;
      lineName = `${tax.withholding_sequence_prefix}${pad(nextNum, 5)}`;
      nextDb = write(nextDb, 'account.tax', tax.id, { withholding_sequence_next_number: nextNum + 1 });
    }
    const baseAccountId = line.account_id ?? defaultBaseAccountId;
    const baseDoc = roundPay(Number(line.base_amount) || 0);
    const amtDoc = roundPay(Number(line.amount) || 0);
    const resolvedLine = {
      ...line,
      name: lineName,
      account_id: baseAccountId,
      base_amount: baseDoc,
      amount: amtDoc,
    };
    resolvedLines.push(resolvedLine);

    const baseComp = toComp(baseDoc);
    const amtComp = toComp(amtDoc);
    whTotalDoc = roundPay(whTotalDoc + amtDoc);
    whTotalComp = roundComp(whTotalComp + amtComp);

    const snap = taxSnapshot(tax, nextDb, null, companyId);
    const fakeLine = {
      ...snap,
      qty: 1,
      price_unit: baseDoc,
      discount: 0,
    };
    // Tax repartition splits preserve multi-row repartition weights if configured on the WH tax.
    const { splits } = taxRepartitionSplits({ ...snap, base: baseDoc, amount: -amtDoc }, fakeLine, side, payCurr);
    const splitSumRaw = splits.reduce((s, sp) => s - (Number(sp.amount) || 0), 0);
    const scaleComp = Math.abs(splitSumRaw) > 1e-9 ? amtComp / splitSumRaw : 0;
    const scaleDoc = Math.abs(splitSumRaw) > 1e-9 ? amtDoc / splitSumRaw : 0;
    const taxSide = tax.type_tax_use || (inbound ? 'sale' : 'purchase');

    let remainingComp = amtComp;
    let remainingDoc = amtDoc;
    splits.forEach((sp, idx) => {
      const isLast = idx === splits.length - 1;
      const spDoc = isLast ? roundPay(remainingDoc) : roundPay((-(Number(sp.amount) || 0)) * scaleDoc);
      const spComp = isLast ? roundComp(remainingComp) : roundComp((-(Number(sp.amount) || 0)) * scaleComp);
      remainingDoc = roundPay(remainingDoc - spDoc);
      remainingComp = roundComp(remainingComp - spComp);
      const mappedAcc = sp.row.account_id ? (resolveCompanyAccount(nextDb, mapAccount(nextDb, null, sp.row.account_id), companyId) ?? sp.row.account_id) : baseAccountId;
      const taxSign = inbound ? 1 : -1;
      const isTaxDebit = taxSign > 0;
      taxEntryLines.push({
        account: mappedAcc,
        ...(isTaxDebit ? { debit: spComp, credit: 0 } : { debit: 0, credit: spComp }),
        ...fxFields(taxSign, spDoc),
        partner_id: partnerId,
        name: lineName ? `WH Tax: ${lineName}` : 'WH Tax',
        tax_id: tax.id,
        tax_name: tax.name || taxLabel(tax),
        tax_repartition_line_id: sp.row.id ?? null,
        tax_tag_ids: [...(sp.row.tag_ids ?? [])],
        tax_side: taxSide,
        tax_base: sp.base ? (isRefund ? -1 : 1) * baseComp : 0,
        tax_base_signed: true,
        use_in_tax_closing: sp.row.use_in_tax_closing === true,
      });
    });

    const baseTags = [...new Set(taxBaseTags(snap, side))].sort((a, b) => a - b);
    const distribution = line.analytic_distribution ?? {};
    const distKey = JSON.stringify(Object.entries(distribution).sort(([a], [b]) => a.localeCompare(b)));
    const groupKey = `${baseAccountId}|${taxSide}|${baseTags.join(',')}|${distKey}`;
    const group = aggregatedBases.get(groupKey) ?? {
      accountId: baseAccountId,
      taxSide,
      taxIds: new Set(),
      baseTags,
      distribution,
      names: [],
      baseDoc: 0,
      baseComp: 0,
    };
    group.taxIds.add(tax.id);
    if (lineName) group.names.push(lineName);
    group.baseDoc = roundPay(group.baseDoc + baseDoc);
    group.baseComp = roundComp(group.baseComp + baseComp);
    aggregatedBases.set(groupKey, group);
  }

  const baseEntryLines = [];
  for (const grp of aggregatedBases.values()) {
    const joinedNames = [...new Set(grp.names)].join(', ');
    const baseSign = inbound ? 1 : -1;
    const isBaseDebit = baseSign > 0;
    baseEntryLines.push({
      account: grp.accountId,
      ...(isBaseDebit ? { debit: grp.baseComp, credit: 0 } : { debit: 0, credit: grp.baseComp }),
      ...fxFields(baseSign, grp.baseDoc),
      partner_id: partnerId,
      name: joinedNames ? `WH Base: ${joinedNames}` : 'WH Base',
      ...(Object.keys(grp.distribution).length ? { analytic_distribution: grp.distribution } : {}),
    });
    baseEntryLines.push({
      account: grp.accountId,
      ...(isBaseDebit ? { debit: 0, credit: grp.baseComp } : { debit: grp.baseComp, credit: 0 }),
      ...fxFields(-baseSign, grp.baseDoc),
      partner_id: partnerId,
      name: joinedNames ? `WH Base Counterpart: ${joinedNames}` : 'WH Base Counterpart',
      tax_ids: [...grp.taxIds].sort((a, b) => a - b),
      tax_tag_ids: grp.baseTags,
      tax_grid_base: true,
      tax_side: grp.taxSide,
    });
  }

  return {
    db: nextDb,
    entryLines: [...taxEntryLines, ...baseEntryLines],
    resolvedLines,
    whTotalDoc,
    whTotalComp,
  };
}

/**
 * Shared fields specification for withholding line one2many widgets (reused by `account.payment`
 * and Register Payment wizards).
 */
export const withholdingLineFieldsSpec = (getCompanyId, getTaxUse) => ({
  line_id: { type: 'char', label: 'Line ID', hidden: true },
  source_move_id: { type: 'many2one', relation: 'account.move', label: 'Source Move', hidden: true },
  name: { type: 'char', label: 'Number' },
  tax_id: {
    type: 'many2one',
    relation: 'account.tax',
    label: 'Tax',
    required: true,
    domain: (t, rec, db) => {
      const compId = getCompanyId?.(rec, db) ?? rec?.company_id ?? 1;
      const expectedUse = getTaxUse?.(rec, db);
      return t.active !== false && Boolean(t.is_withholding_tax) && (!t.company_id || t.company_id === compId) && (!expectedUse || t.type_tax_use === expectedUse);
    },
  },
  base_amount: { type: 'monetary', label: 'Base Amount', required: true },
  amount: { type: 'monetary', label: 'Amount', required: true },
  account_id: {
    type: 'many2one',
    relation: 'account.account',
    label: 'Tax Base Account',
    domain: (a, rec, db) => {
      const compId = getCompanyId?.(rec, db) ?? rec?.company_id ?? 1;
      return a.active !== false && accountInCompany(a, compId) && !['asset_cash', 'liability_credit_card', 'off_balance'].includes(a.account_type);
    },
  },
  analytic_distribution: { type: 'distribution', label: 'Analytic Distribution', optional: 'show' },
  original_base_amount: { type: 'monetary', label: 'Original Base Amount', hidden: true },
  original_tax_amount: { type: 'monetary', label: 'Original Tax Amount', hidden: true },
  source_invoice_total: { type: 'monetary', label: 'Source Invoice Total', hidden: true },
  source_withholding_total: { type: 'monetary', label: 'Source Withholding Total', hidden: true },
});
