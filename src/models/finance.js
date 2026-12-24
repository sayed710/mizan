import { assetHasSourceMove } from './assetLedger.js';
import { analyticLineAccountIds } from '../analytic_distribution.js';
// Credit limits, lock date, audit trail, tax report, aged balances, follow-ups, analytic accounting and budgets.
import { accountInCompany } from './account-company.js';
import { indexGlMatchings, lineKey, rowPartialIds } from './glMatchIndex.js';
import { installments } from './terms.js';
import { normalizePhone, queueSms } from './sms.js';
import { models } from '../registry.js';
import { create, getActiveCompany, postNote, read, search, write } from '../orm.js';
import { addDays, amounts, commercialPartnerId, isCashRoundingLine, isDocumentNumberLine, isoDate, sameCommercialPartner, today, total, validDate } from './common.js';
import { ACTIVITY_TYPES } from './mail.js';
import { renderTemplate } from './mailing.js';
import { currentActor, employeeFor } from './actor.js';
import { bookedStatementAmount, bookedShareForPayment, distributeInstallmentSettlements, invoiceCounterpartAccount, invoiceCurrencyRate, isBalanced, isLiquidityJournal, isNoEntryPayment, isPaymentMatched, isStatementJournal, journalId, journalItemIdentity, journalItems, moveToCompany, outstandingAccount, partnerAccount, paymentJournal, postEntry, resolveDocumentJournal, statementCompanyAmount, STORNO_TAX_MISMATCH, stornoTaxMismatch, validStornoMove, invoiceConversionDate } from './ledger.js';
import { rateAt, toCompany } from './currency.js';
import { cashBasisTransitionAccounts, isLegacyCashBasisRelease, postedCashBasis, isNonZeroBaseGridLine, isProfitLossAccount, isSectionOrNote, resolveLineTaxes, taxBaseTags, taxRepartitionLines } from './taxes.js';
import { countryIdFor } from './country.js';
import { deduplicatedTaxBase, taxItemBase } from './taxBase.js';
import { companySum, reportingBookedAmount, unratedCount } from './money.js';
import { companyCurrencyRecord, documentCurrency, findCompanyCurrencyRecord, formatCurrency, round, roundCurrency } from '../money.js';
import { paymentCompanyAmount, settlementCompanyAmount, settlementCompanyAllocations, applicationEffectiveDate, applicationActiveAt } from './settlement.js';
import { exchangeAccount } from './exchange-account.js';
import { onlineAccountForJournal } from './onlineSync.js';
import { effectiveCompanyLockDates, isAccountingManager } from './lockexception.js';
import { invoicedQtyParts } from './sale-invoicing.js';
import { linesWithAddedQty } from './sales.js';
import { withholdingPaymentError } from './withholding.js';
import { flickFilingRule } from './flickAe.js';
import { auditAccountStatusDeleteGuard } from './auditRules.js';

export { applicationEffectiveDate, rowPartialIds };

/** Which open documents a payment settles, by partner side and payment direction. */
export const SETTLES = { customer: { inbound: ['out_invoice'], outbound: ['out_refund'] }, supplier: { inbound: ['in_refund'], outbound: ['in_invoice'] } };

/** Whether Sales Credit Limit is enabled on the target (or current) company. */
export const creditLimitEnabled = (db, companyId = null) => {
  if (!db) return false;
  const cid = companyId ?? db.settings?.current_company_id ?? 1;
  return Boolean(read(db, 'res.company', cid)?.account_use_credit_limit);
};

/**
 * What a customer owes (Odoo `credit`): the open receivable items of its commercial entity, so credit notes, payments on
 * account and manual entries count as they do in Aged Receivable.
 */
export const receivableOf = (db, partnerId, companyId = 1) => {
  const commercialId = commercialPartnerId(db, partnerId);
  if (!commercialId) return 0;
  const owes = (partner) => sameCommercialPartner(db, partner, commercialId);
  const moves = (db.records['account.move'] ?? []).filter((m) => m.active !== false && (m.company_id ?? 1) === companyId);
  let open = 0;
  const add = (partner, _date, amount) => { if (owes(partner)) open += amount; };
  const allDates = '9999-12-31';
  ageDocumentInstallments(db, 'receivable', allDates, moves.filter((m) => owes(m.partner_id)), add);
  ageUnappliedCredits(db, 'receivable', allDates, moves, add, companyId, owes);
  ageOtherEntries(db, 'receivable', allDates, moves, add);
  return roundCurrency(open, companyCurrencyRecord(db, companyId));
};

/**
 * A confirmed order's amount no posted invoice covers yet (Odoo `amount_to_invoice`), in company currency at today's
 * rate: each line's remaining quantity at the order's own price, less down payments billed and not deducted yet.
 */
function orderToInvoice(db, order, invoices) {
  const companyId = order.company_id ?? 1;
  const currency = documentCurrency(db, order);
  const posted = invoices.filter((m) => m.state === 'posted');
  const { lines, unlinked } = invoicedQtyParts({ ...db, records: { ...db.records, 'account.move': posted } }, 'sale.order', { ...order, order_line: order.order_line ?? [] });
  const remaining = linesWithAddedQty(db, { ...order, order_line: lines }, 'qty_invoiced', unlinked)
    .map((l) => ({ ...l, qty: (Number(l.qty) || 0) - (Number(l.qty_invoiced) || 0) }));
  // An invoice linked only by its header (none of its lines is one of the order's) covers the order by its amount.
  const known = new Set((order.order_line ?? []).flatMap((l) => [l.sale_line_key, l.product_id]).filter(Boolean));
  const ofOrder = (l) => l.down_payment_key || known.has(l.sale_line_key || l.product_id);
  const advances = posted.reduce((sum, m) => {
    const own = documentCurrency(db, m);
    const billed = m.invoice_line_ids ?? [];
    const amount = amounts(billed.some(ofOrder) ? billed.filter((l) => l.down_payment_key) : billed, own).total;
    const inOrderCurrency = own.id === currency.id ? amount : amount * rateAt(db, currency.id, invoiceConversionDate(m), companyId) / invoiceCurrencyRate(db, m);
    return sum + (m.move_type === 'out_refund' ? -1 : 1) * inOrderCurrency;
  }, 0);
  const open = roundCurrency(amounts(remaining, currency).total - advances, currency);
  return open > 0 ? toCompany(db, currency.id, open, today(), companyId) : 0;
}

/** Warning for additional credit exposure (0 = no limit). */
export function creditWarning(db, partnerId, amount, document = {}) {
  if (!db || !partnerId || document.state === 'cancel') return '';
  const companyId = document.company_id ?? 1;
  if (!creditLimitEnabled(db, companyId)) return '';
  const p = read(db, 'res.partner', partnerId);
  if (!p) return '';
  const company = read(db, 'res.company', companyId);
  const commercialId = commercialPartnerId(db, partnerId);
  const commercial = (commercialId ? read(db, 'res.partner', commercialId) : null) ?? p;
  const target = commercial.use_partner_credit_limit ? commercial : (p.use_partner_credit_limit ? p : commercial);
  const limit = target.use_partner_credit_limit
    ? (Number(target.credit_limit) || 0)
    : (Number(company.account_default_credit_limit) || 0);
  if (!(limit > 0)) return '';
  const compCurrency = companyCurrencyRecord(db, companyId);
  const docDate = document.taxable_supply_date || document.invoice_date || document.date_order || document.date || today();
  const docCompanyAmount = document.invoice_currency_rate != null && Number(document.invoice_currency_rate) > 0
    ? roundCurrency((Number(amount) || 0) / Number(document.invoice_currency_rate), compCurrency)
    : toCompany(db, document.currency_id, amount, docDate, companyId);
  // Confirmed orders count for what is not invoiced yet; a draft invoice of one of them already stands for its share.
  const invoices = Map.groupBy((db.records['account.move'] ?? []).filter((m) => m.sale_id && ['out_invoice', 'out_refund'].includes(m.move_type)), (m) => m.sale_id);
  const toInvoice = (db.records['sale.order'] ?? [])
    .filter((o) => o.state === 'sale' && (o.company_id ?? 1) === companyId && sameCommercialPartner(db, o.partner_invoice_id ?? o.partner_id, commercial.id))
    .reduce((sum, o) => {
      const open = orderToInvoice(db, o, invoices.get(o.id) ?? []);
      return sum + (document.move_type === 'out_invoice' && document.sale_id === o.id ? Math.max(0, open - docCompanyAmount) : open);
    }, 0);
  const exposure = roundCurrency(receivableOf(db, commercial.id, companyId) + toInvoice + docCompanyAmount, compCurrency);
  if (!(exposure > limit)) return '';
  return `${commercial.name} has reached its credit limit of: ${formatCurrency(limit, compCurrency)}. Total amount due (including this document): ${formatCurrency(exposure, compCurrency)}`;
}

/**
 * Non-blocking warning when another vendor bill for the same vendor has the same reference,
 * or (when no reference is set) the same amount and bill date.
 */
export function duplicateBillWarning(db, bill) {
  if (!bill || !['in_invoice', 'in_refund'].includes(bill.move_type) || bill.state === 'cancel' || !bill.partner_id || !db) return '';
  const companyId = bill.company_id ?? 1;
  const ref = String(bill.ref ?? '').trim();
  const docCurr = documentCurrency(db, bill);
  const billTotal = roundCurrency(total(bill, db), docCurr);
  const candidates = search(db, 'account.move').filter((m) =>
    m.id !== bill.id
    && m.active !== false
    && m.move_type === bill.move_type
    && m.state !== 'cancel'
    && (m.company_id ?? 1) === companyId
    && sameCommercialPartner(db, m.partner_id, bill.partner_id)
  );
  const dups = ref
    ? candidates.filter((m) => String(m.ref ?? '').trim().toLowerCase() === ref.toLowerCase())
    : candidates.filter((m) => {
        if (!bill.invoice_date || m.invoice_date !== bill.invoice_date) return false;
        if (!(billTotal > 0)) return false;
        if ((m.currency_id ?? null) !== (bill.currency_id ?? null)) return false;
        const mTotal = roundCurrency(total(m, db), documentCurrency(db, m));
        return mTotal === billTotal;
      });
  if (!dups.length) return '';
  const vendor = read(db, 'res.partner', bill.partner_id)?.name ?? 'this vendor';
  const labels = dups.map((d) => (d.name && d.name !== '/' ? d.name : `#${d.id}`)).join(', ');
  return ref
    ? `Duplicate bill warning: ${vendor} already has bill ${labels} with reference ${ref}`
    : `Duplicate bill warning (amount/date heuristic only; matching details do not establish document identity): ${vendor} already has bill ${labels} on ${bill.invoice_date} for the same amount`;
}

const LOCKED_FIELDS = ['name', 'permit_no', 'invoice_line_ids', 'line_ids', 'invoice_date', 'taxable_supply_date', 'delivery_date', 'invoice_currency_rate', 'qr_code_method', 'date', 'state', 'partner_id', 'currency_id', 'move_type', 'journal_id', 'company_id', 'fiscal_position_id', 'tax_return_id', 'active'];
/** Hashed fields that can never change once an entry receives an inalterability hash. */
const HASHED_FIELDS = ['ref', 'name', 'permit_no', 'line_ids', 'invoice_line_ids', 'invoice_date', 'date', 'state', 'partner_id', 'journal_id', 'company_id', 'inalterable_hash', 'secure_sequence_number', 'inalterable_hash_version', 'move_type', 'reversed_entry_id', 'reversal_move_id', 'correction_of_id', 'is_closing', 'currency_id', 'fiscal_position_id', 'deferred_source_move_id'];
/** Paid status of a locked entry, which only payments dated after the lock may move. */
const SETTLEMENT_FIELDS = ['amount_paid', 'payments', 'payment_date'];
export const moveDate = (m) => m?.date ?? m?.invoice_date ?? today();
/** Archiving hides a record from every report, so `active` counts as changed only between kept and archived; `blocked` (dispute flag) may toggle on posted lines. */
const stripBlocked = (lines) => (lines ?? []).map((l) => Object.fromEntries(Object.entries(l ?? {}).filter(([k]) => k !== 'blocked')));
// An empty import permit is the same as none, so clearing a never-set field is not a change.
const valueOf = (r, k) => JSON.stringify(k === 'active' ? r?.active !== false : k === 'line_ids' ? stripBlocked(r?.line_ids) : k === 'permit_no' ? (r?.permit_no || null) : r?.[k]);
const changedFields = (before, after, fields) => fields.some((k) => valueOf(before, k) !== valueOf(after, k));

/** True when the paid status moved only by appending payments dated after the lock, and by exactly their amount. */
function settlesAfterLock(db, before, after, lock) {
  const was = Array.isArray(before.payments) ? before.payments : [];
  const now = Array.isArray(after.payments) ? after.payments : [];
  if (now.length < was.length || JSON.stringify(now.slice(0, was.length)) !== JSON.stringify(was)) return false;
  const added = now.slice(was.length);
  if (!added.every((p) => p && typeof p.date === 'string' && p.date > lock && Number(p.amount) > 0)) return false;
  const docRound = (n) => roundCurrency(n, documentCurrency(db, after));
  const paid = docRound((Number(before.amount_paid) || 0) + added.reduce((sum, p) => sum + Number(p.amount), 0));
  const date = added.length ? added.at(-1).date : before.payment_date;
  return docRound(paid - (Number(after.amount_paid) || 0)) === 0 && after.payment_date === date;
}

/**
 * Entries in a locked period cannot be created posted or have their accounting changed (payments dated after the
 * lock date may still settle them); with the audit trail on, a posted entry keeps its number.
 */
/**
 * The latest lock date configured on the move's company: general and hard locks always apply, then
 * the sales or purchase lock by journal type. Empty when nothing is locked.
 */
/** Whether a move carries any tax line, tax identifier/rate, or tax-grid indicator. */
export function hasTaxLines(move = {}) {
  return (move.line_ids ?? []).some((line) => Boolean(
    line.tax_name
    || line.tax_id
    || (Array.isArray(line.tax_ids) && line.tax_ids.length > 0)
    || line.tax_grid_base
    || line.tax_grid_release
    || (Array.isArray(line.tax_tag_ids) && line.tax_tag_ids.length > 0)
    || Number(line.tax),
  ))
  || (move.invoice_line_ids ?? []).some((line) => Boolean(
    line.tax_id
    || line.tax_name
    || (Array.isArray(line.tax_ids) && line.tax_ids.length > 0)
    || (Array.isArray(line.tax_breakdown) && line.tax_breakdown.length > 0)
    || Number(line.tax),
  ));
}

const isSaleLockMove = (move, journal) => String(move?.move_type ?? '').startsWith('out_') || journal?.type === 'sale';
const isPurchaseLockMove = (move, journal) => String(move?.move_type ?? '').startsWith('in_') || journal?.type === 'purchase';

/**
 * The strictest lock date configured on the move's company: general and hard locks always apply, then
 * the sales or purchase lock by journal type, and tax lock for taxable moves. Empty when nothing is locked.
 */
export function lockDateFor(company = {}, move = {}, journal = null) {
  const globalLock = company.lock_date ?? '';
  const hardLock = company.hard_lock_date ?? '';
  const salesLock = isSaleLockMove(move, journal) ? (company.sale_lock_date ?? '') : '';
  const purchasesLock = isPurchaseLockMove(move, journal) ? (company.purchase_lock_date ?? '') : '';
  const taxable = hasTaxLines(move);
  const taxLock = taxable ? (company.tax_lock_date ?? '') : '';

  return [globalLock, hardLock, salesLock, purchasesLock, taxLock].filter(Boolean).sort().at(-1) ?? '';
}

/** Strictest non-shiftable lock date on a move: hard lock, tax lock (when taxable), and closed fiscal year. */
export function hardBlockingLockDate(db, move, ctx = null) {
  if (!move) return '';
  const compId = move.company_id ?? 1;
  const comp = effectiveCompanyLockDates(read(db, 'res.company', compId) ?? {}, db, ctx);
  return [comp.hard_lock_date ?? '', taxLockFor(db, move, ctx), closedYearLock(db, compId)]
    .filter(Boolean).sort().at(-1) ?? '';
}

/** Applicable soft lock dates (global, sales, purchase) on or after `date`, sorted ascending. */
export function violatedSoftLockDates(db, move, date, ctx = null) {
  if (!move || !date) return [];
  const compId = move.company_id ?? 1;
  const comp = effectiveCompanyLockDates(read(db, 'res.company', compId) ?? {}, db, ctx);
  const journal = move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  const softLocks = [
    comp.lock_date ?? '',
    isSaleLockMove(move, journal) ? (comp.sale_lock_date ?? '') : '',
    isPurchaseLockMove(move, journal) ? (comp.purchase_lock_date ?? '') : '',
  ].filter((lock) => lock && date <= lock);
  return [...new Set(softLocks)].sort();
}

const SEQUENCE_YEAR_LOOKBEHIND = '(?:(?<=\\D)|(?<=^))';
const SEQUENCE_YEAR_PATTERN = `${SEQUENCE_YEAR_LOOKBEHIND}(?:(?:19|20|21)\\d{2}|\\d{2}(?=\\D))`;
const SEQUENCE_RESET_RULES = [
  [new RegExp(`^(?<prefix1>.*?)(?<year>${SEQUENCE_YEAR_PATTERN})(?<prefix2>\\D)(?<year_end>${SEQUENCE_YEAR_PATTERN})(?<prefix3>\\D)(?<month>0[1-9]|1[0-2])(?<prefix4>\\D+?)(?<seq>\\d*)(?<suffix>\\D*?)$`), 'year_range_month', ['seq', 'year', 'year_end', 'month']],
  [new RegExp(`^(?<prefix1>.*?)(?<year>${SEQUENCE_YEAR_PATTERN})(?<prefix2>\\D*?)(?<month>0[1-9]|1[0-2])(?<prefix3>\\D+?)(?<seq>\\d*)(?<suffix>\\D*?)$`), 'month', ['seq', 'month', 'year']],
  [new RegExp(`^(?:(?<prefix1>.*?)(?<year>${SEQUENCE_YEAR_PATTERN})(?<prefix2>\\D)(?<year_end>${SEQUENCE_YEAR_PATTERN})(?<prefix3>\\D+?))?(?<seq>\\d*)(?<suffix>\\D*?)$`), 'year_range', ['seq', 'year', 'year_end']],
  [new RegExp(`^(?<prefix1>.*?)(?<year>${SEQUENCE_YEAR_LOOKBEHIND}(?:19|20|21)?\\d{2})(?<prefix2>\\D+?)(?<seq>\\d*)(?<suffix>\\D*?)$`), 'year', ['seq', 'year']],
  [/^(?<prefix1>.*?)(?<seq>\d{0,9})(?<suffix>\D*?)$/, 'never', ['seq']],
];

/** Parse an entry name with Odoo sequence reset rules, returning its reset mode, capture groups, and match. */
export function parseSequenceNumberFormat(name) {
  const value = String(name ?? '');
  for (const [regex, reset, requirements] of SEQUENCE_RESET_RULES) {
    const match = value.match(regex);
    if (!match?.groups) continue;
    const g = match.groups;
    if (g.year && g.year_end) {
      const compatible = g.year.length >= g.year_end.length
        && (Number(g.year) + 1) % (10 ** g.year_end.length) === Number(g.year_end);
      if (!compatible) continue;
    }
    if (requirements.every((req) => g[req] != null)) return { reset, groups: g, match };
  }
  return { reset: 'never', groups: { prefix1: value, seq: '', suffix: '' }, match: null };
}

/** Deduce Odoo sequence reset periodicity ('year_range_month', 'month', 'year_range', 'year', 'never'). */
export function deduceSequenceNumberReset(name) {
  return parseSequenceNumberFormat(name).reset;
}

const endOfMonthIso = (iso) => {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  return isoDate(new Date(year, month, 0));
};
const endOfYearIso = (iso) => `${iso.slice(0, 4)}-12-31`;
const minIsoDate = (a, b) => (a <= b ? a : b);
const maxIsoDate = (a, b) => (a >= b ? a : b);

function splitSequenceName(name) {
  const match = String(name ?? '').match(/^(.*?)(\d+)\D*$/);
  return match ? { prefix: match[1], num: Number(match[2]) || 0 } : { prefix: String(name ?? ''), num: 0 };
}

function highestJournalSequenceName(db, move, journal, refDate) {
  if (!move?.journal_id) return null;
  const compId = move.company_id ?? 1;
  const isMoveRefund = ['out_refund', 'in_refund'].includes(move.move_type);
  const isSelfBilling = Boolean(journal?.is_self_billing);
  const commPartnerId = isSelfBilling && move.partner_id ? commercialPartnerId(db, move.partner_id) : null;
  const candidates = (db.records?.['account.move'] ?? []).filter((m) => m.active !== false
    && m.id !== move.id
    && m.state === 'posted'
    && (m.company_id ?? 1) === compId
    && m.journal_id === move.journal_id
    && m.name && m.name !== '/'
    && (!journal?.refund_sequence || ['out_refund', 'in_refund'].includes(m.move_type) === isMoveRefund)
    && (!isSelfBilling || (commPartnerId && sameCommercialPartner(db, m.partner_id, commPartnerId))));
  if (!candidates.length) return null;
  const sameYear = candidates.filter((m) => moveDate(m).slice(0, 4) === refDate.slice(0, 4));
  const pool = sameYear.length ? sameYear : candidates;
  const latest = pool.reduce((best, cur) => (cur.id > best.id ? cur : best));
  const targetPrefix = splitSequenceName(latest.name).prefix;
  return pool
    .filter((m) => splitSequenceName(m.name).prefix === targetPrefix)
    .reduce((best, cur) => {
      const a = splitSequenceName(best.name).num;
      const b = splitSequenceName(cur.name).num;
      return b > a || (b === a && cur.id > best.id) ? cur : best;
    }).name;
}

/**
 * Odoo 20 AccountMove._get_accounting_date: when posting an invoice or vendor bill whose accounting date falls
 * on or before a soft lock date, shift `date` forward to the first open period matching journal sequence periodicity.
 */
export function accountingDateForPost(db, move, { ctx = null, todayDate = today() } = {}) {
  const sourceDate = moveDate(move);
  const locks = violatedSoftLockDates(db, move, sourceDate, ctx);
  if (!locks.length) return sourceDate;
  const firstOpen = addDays(locks.at(-1), 1);
  const journal = move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  const highestName = move.highest_name ?? highestJournalSequenceName(db, move, journal, firstOpen);
  const numberReset = deduceSequenceNumberReset(highestName);
  const sale = ['out_invoice', 'out_refund'].includes(move.move_type);
  if (sale) {
    if (!highestName || numberReset === 'month') return maxIsoDate(firstOpen, minIsoDate(todayDate, endOfMonthIso(firstOpen)));
    if (numberReset === 'year') return maxIsoDate(firstOpen, minIsoDate(todayDate, endOfYearIso(firstOpen)));
    return firstOpen;
  }
  if (!highestName || numberReset === 'month' || numberReset === 'year_range_month') {
    return todayDate.slice(0, 7) > firstOpen.slice(0, 7) ? endOfMonthIso(firstOpen) : maxIsoDate(firstOpen, todayDate);
  }
  if (numberReset === 'year') {
    return todayDate.slice(0, 4) > firstOpen.slice(0, 4) ? endOfYearIso(firstOpen) : maxIsoDate(firstOpen, todayDate);
  }
  return firstOpen;
}

export const companyLockDate = (db, move, ctx = null) => {
  if (!move) return '';
  const compId = move.company_id ?? 1;
  const rawComp = read(db, 'res.company', compId) ?? {};
  const comp = effectiveCompanyLockDates(rawComp, db, ctx);
  const journal = move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  return lockDateFor(comp, move, journal);
};

/** The applicable lock date for an entry or record: company lock, tax lock, and closed fiscal-year lock. */
export function recordLockDate(db, record, ctx = null) {
  if (!record) return '';
  const compId = record.company_id ?? 1;
  return [companyLockDate(db, record, ctx), taxLockFor(db, record, ctx), closedYearLock(db, compId)].filter(Boolean).sort().at(-1) ?? '';
}

export const companyTaxLock = (db, companyId, ctx = null) => {
  const comp = read(db, 'res.company', companyId);
  const effComp = effectiveCompanyLockDates(comp, db, ctx);
  return effComp?.tax_lock_date ?? null;
};

export function returnCompanies(db, ret) {
  if (!ret.tax_unit_id) return [ret.company_id ?? 1];
  const unit = read(db, 'account.tax.unit', ret.tax_unit_id);
  if (!unit || !(unit.company_ids ?? []).includes(ret.company_id ?? 1)) throw new Error('Tax unit must contain the return company');
  return [...new Set(unit.company_ids)];
}

export const returnTaxLock = (db, companyId, excludeId = null) => (db.records?.['account.return'] ?? [])
  .filter((r) => r.id !== excludeId && ['submitted', 'paid'].includes(r.state) && returnCompanies(db, r).includes(companyId))
  .map((r) => r.date_to).filter(Boolean).sort().at(-1) ?? '';

export const isReturnEntry = (db, move) => !!move.tax_return_id && (read(db, 'account.return', move.tax_return_id)?.closing_move_ids ?? []).includes(move.id);

/** Tax locks apply only to entries carrying tax information or touching a tax account. */
export function taxLockFor(db, move, ctx = null) {
  if (!move) return '';
  const compId = move?.company_id ?? 1;
  // A submitted or paid return keeps its period locked even if the company setting is lowered below it.
  // A return's own closing entry is unlocked by resetting that return, so it is not held by the floor.
  const lock = [companyTaxLock(db, compId, ctx), returnTaxLock(db, compId, isReturnEntry(db, move) ? move.tax_return_id : null)].filter(Boolean).sort().at(-1);
  if (!lock) return '';
  const accounts = taxAccounts(db, compId);
  const ids = new Set([...accounts.sale, ...accounts.purchase,
    ...cashBasisTransitionAccounts(db, compId)]);
  const taxable = hasTaxLines(move) || (move.line_ids ?? []).some((line) => ids.has(line.account_id));
  return taxable ? lock : '';
}

/** A reconciled bank transaction points at this entry: it has to stay posted and in place. */
export const bookedByBank = (db, id) => (db.records['account.bank.statement.line'] ?? []).some((l) => l.bank_move_id === id || l.writeoff_move_id === id || (l.allocations ?? []).some((a) => a.payment_move_id === id || a.writeoff_move_id === id) || (l.state === 'reconciled' && (l.move_id === id || l.payment_move_id === id)));

/**
 * Journal items of a posted entry need an existing account: reports group by account and silently skip unknown
 * ones, so a single bad line would stop the trial balance and balance sheet from closing.
 */
export function accountsError(db, before, after) {
  if (after.state !== 'posted') return null;
  if (before?.state === 'posted' && JSON.stringify(before.line_ids) === JSON.stringify(after.line_ids)) return null;
  const known = new Set((db.records?.['account.account'] ?? []).map((a) => a.id));
  const bad = (after.line_ids ?? []).findIndex((l) => ((Number(l.debit) || 0) || (Number(l.credit) || 0)) && !known.has(l.account_id));
  return bad < 0 ? null : `Journal item ${bad + 1} needs an existing account`;
}

/**
 * Whether `line` is stated in a currency other than its account's currency. A line without an explicit currency is
 * stated in the entry company's currency; an empty line without a currency has no amount to state.
 */
function lineCurrencyMismatch(db, line, account, companyId) {
  if (!account?.currency_id) return false;
  const amount = (Number(line.debit) || 0) + (Number(line.credit) || 0);
  if (!amount && !line.currency_id) return false;
  const currencyId = line.currency_id ?? companyCurrencyRecord(db, companyId).id;
  return currencyId !== account.currency_id;
}

/** A posted entry keeps every journal item in its account's currency. */
export function accountCurrencyError(db, before, after) {
  if (after.state !== 'posted') return null;
  if (before?.state === 'posted' && JSON.stringify(before.line_ids) === JSON.stringify(after.line_ids)) return null;
  const companyId = after.company_id ?? 1;
  const accounts = new Map((db.records?.['account.account'] ?? []).map((account) => [account.id, account]));
  const bad = (after.line_ids ?? []).some((line) => lineCurrencyMismatch(db, line, accounts.get(line.account_id), companyId));
  return bad ? 'The account forces journal items in its currency' : null;
}

/** An account cannot adopt a currency when an item explicitly uses another currency. */
export function accountCurrencyChangeError(db, before, after) {
  if ((before?.currency_id ?? null) === (after?.currency_id ?? null) || !after.currency_id) return null;
  const moves = db.records?.['account.move'] ?? [];
  const bad = moves.some((move) => (move.line_ids ?? []).some((line) => {
    if (line.account_id !== after.id) return false;
    if (move.state === 'posted') {
      return lineCurrencyMismatch(db, line, after, move.company_id ?? after.company_id ?? 1);
    }
    return line.currency_id && line.currency_id !== after.currency_id;
  }));
  return bad ? 'The account has journal items in another currency' : null;
}

/** Accounts used by journal items cannot be deleted (archive them instead): their balances would vanish from reports. */
export function accountDeleteGuard(db, account, pending = db) {
  // `pending` is the database as the diff leaves it, so moves created in the same diff count too.
  const hasChild = (pending.records['account.account'] ?? []).some((a) => a.id !== account.id && a.parent_id === account.id);
  if (hasChild) return `${account.code} ${account.name} has child accounts and cannot be deleted`;
  const used = [...(db.records['account.move'] ?? []), ...(pending.records['account.move'] ?? [])].some((m) => (m.line_ids ?? []).some((l) => l.account_id === account.id));
  if (used) return `${account.code} ${account.name} has journal items and cannot be deleted`;
  const statusGuard = models['account.audit.account.status']?.protectDelete;
  for (const s of [...(db.records['account.audit.account.status'] ?? []), ...(pending.records?.['account.audit.account.status'] ?? [])]) {
    if (s.account_id !== account.id) continue;
    const err = statusGuard ? statusGuard(db, s, pending) : auditAccountStatusDeleteGuard(db, s, pending);
    if (err) return err;
  }
  return null;
}

/** What a posted entry keeps until it is reset to draft. */
const POSTED_FIELDS = ['name', 'permit_no', 'pint_ae_credit_reason', 'line_ids', 'invoice_line_ids', 'partner_id', 'currency_id', 'move_type', 'journal_id', 'invoice_date', 'invoice_date_due', 'taxable_supply_date', 'delivery_date', 'invoice_currency_rate', 'qr_code_method', 'date', 'company_id', 'fiscal_position_id', 'tax_return_id', 'tax_closing_lines', 'active', 'is_storno', 'deferred_source_move_id'];

const bankStatementMoveIds = new WeakMap();
const bankRewriteToken = Symbol('bank reconciliation');
export function writeBankStatementMove(db, id, lineIds, partnerId = undefined) {
  const before = read(db, 'account.move', id);
  const updated = write(db, 'account.move', id, { line_ids: lineIds, ...(partnerId !== undefined ? { partner_id: partnerId } : {}) }, { bankRewriteToken });
  return freezeLegacyClosingRefs(updated, before);
}
function isBankStatementMove(db, moveId) {
  const lines = db.records?.['account.bank.statement.line'];
  if (!lines) return false;
  let ids = bankStatementMoveIds.get(lines);
  if (!ids) {
    ids = new Set(lines.map((line) => line.bank_move_id).filter(Boolean));
    bankStatementMoveIds.set(lines, ids);
  }
  return ids.has(moveId);
}

/** Review status (Odoo `checked`) stays writable on posted and locked entries. */
const REVIEW_FIELDS = new Set(['to_check', 'review_state']);

// Legacy lines without display_type predated custom base-line labels (base lines were always 'Sales'/'Purchases'), so the old name rule is exact for them.
export { isCashRoundingLine, isDocumentNumberLine };

function resequenceLineMatch(before, after) {
  const oldLines = before?.line_ids ?? [];
  const newLines = after?.line_ids ?? [];
  if (oldLines.length !== newLines.length) return false;
  return oldLines.every((ol, i) => {
    const nl = newLines[i];
    if (!ol || !nl) return ol === nl;
    const renamed = isDocumentNumberLine(ol, before.name) && isDocumentNumberLine(nl, after.name) && ol.name === before.name && nl.name === after.name;
    return JSON.stringify(renamed ? { ...ol, name: nl.name } : ol) === JSON.stringify(nl);
  });
}

/** Whether a posted move write is strictly a non-hashed sequence renumber (`name` and optional matching line names). */
export function resequenceAllowed(before, after) {
  if (before?.state !== 'posted' || after?.state !== 'posted') return false;
  if (before.inalterable_hash || before.name === after.name || !after.name || after.name === '/' || !/\d/.test(after.name)) return false;
  if (changedFields(before, after, POSTED_FIELDS.filter((field) => field !== 'name' && field !== 'line_ids'))) return false;
  return resequenceLineMatch(before, after);
}

function bankStatementMoveRewriteError(db, before, after, ctx) {
  const touched = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((field) => !REVIEW_FIELDS.has(field));
  if (!changedFields(before, after, touched)) return null;
  const resequencing = resequenceAllowed(before, after);
  const previousStatement = (ctx?.originalDb?.records?.['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === before.id);
  const statement = (db.records['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === before.id);
  const legacyLine = previousStatement ?? statement;
  const legacyAllocations = legacyLine?.allocations ?? [];
  const journalForLegacy = read(db, 'account.journal', before.journal_id);
  const legacySuspense = journalForLegacy?.suspense_account_id || read(db, 'res.company', before.company_id ?? 1)?.account_journal_suspense_account_id;
  const legacyAmount = legacyLine && statementCompanyAmount(db, legacyLine);
  const legacySign = legacyLine?.amount > 0 ? 1 : -1;
  const legacyNet = (line) => legacySign * (Number(line.debit || 0) - Number(line.credit || 0));
  const legacyRelease = legacyLine && !legacyLine.payment_id && !(legacyLine.payment_ids ?? []).length
    && legacyAllocations.length > 0 && legacyAllocations.every((allocation) => allocation.invoice_id && (allocation.payment_move_id ?? before.id) === before.id
      && (read(db, 'account.move', allocation.invoice_id)?.payments ?? []).some((row) => row.move_id === before.id && row.reversed)
      && !(read(db, 'account.move', allocation.invoice_id)?.payments ?? []).some((row) => row.move_id === before.id && !row.reversed))
    && (db.records['account.payment'] ?? []).some((payment) => payment.move_id === before.id)
    && (after.line_ids ?? []).length === 2 && legacySuspense && legacySuspense !== journalForLegacy?.default_account_id
    && (after.line_ids ?? []).some((line) => line.account_id === journalForLegacy.default_account_id && legacyNet(line) === legacyAmount)
    && (after.line_ids ?? []).some((line) => line.account_id === legacySuspense && legacyNet(line) === -legacyAmount);
  const partnerChanged = previousStatement && statement && (previousStatement.partner_id ?? null) !== (statement.partner_id ?? null)
    && (after.partner_id ?? null) === (statement.partner_id ?? null)
    && (after.line_ids ?? []).every((line) => (line.partner_id ?? null) === (statement.partner_id ?? null))
    && JSON.stringify((before.line_ids ?? []).map((line) => ({ ...line, partner_id: statement.partner_id ?? null }))) === JSON.stringify(after.line_ids);
  if (!resequencing && changedFields(before, after, POSTED_FIELDS.filter((field) => field !== 'line_ids' && !(field === 'partner_id' && (ctx?.bankRewriteToken === bankRewriteToken || partnerChanged))))) {
    return 'Posted entries cannot be edited; reset them to draft first';
  }
  if (!resequencing && changedFields(before, after, ['line_ids'])) {
    if ((db.records['account.payment'] ?? []).some((payment) => payment.move_id === before.id) && !legacyRelease) return 'Posted entries cannot be edited; reset them to draft first';
    if (ctx?.bankRewriteToken !== bankRewriteToken) {
      const previous = (ctx?.originalDb?.records?.['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === before.id);
      const next = previous && (db.records['account.bank.statement.line'] ?? []).find((line) => line.id === previous.id);
      if (!previous || !next || next.bank_move_id !== before.id
        || (JSON.stringify(previous.allocations ?? []) === JSON.stringify(next.allocations ?? []) && previous.state === next.state
          && !(partnerChanged && JSON.stringify((before.line_ids ?? []).map((line) => ({ ...line, partner_id: statement.partner_id ?? null }))) === JSON.stringify(after.line_ids)))) {
        return 'Posted entries cannot be edited; reset them to draft first';
      }
    }
  }
  if (!resequencing && (before.date !== after.date
    || (before.invoice_date ?? '') !== (after.invoice_date ?? '')
    || before.journal_id !== after.journal_id
    || (before.company_id ?? 1) !== (after.company_id ?? 1)
    || before.name !== after.name
    || before.state !== after.state
    || (before.currency_id ?? null) !== (after.currency_id ?? null)
    || (before.move_type ?? '') !== (after.move_type ?? '')
    || (before.active !== false) !== (after.active !== false))) {
    return 'Posted entries cannot be edited; reset them to draft first';
  }
  const lock = recordLockDate(db, after, ctx);
  if (lock && (moveDate(after) <= lock || moveDate(before) <= lock)) {
    return `The period up to ${lock} is locked`;
  }
  const journal = after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
  if (before.inalterable_hash) {
    return 'Secured entries cannot be modified';
  }
  if (resequencing) return isAccountingManager(ctx) ? null : 'Only accounting managers can resequence journal entries';
  const defaultAccountId = journal?.default_account_id;
  if (!defaultAccountId) {
    return 'The bank liquidity line cannot be changed';
  }
  const beforeLiq = (before.line_ids ?? []).filter((l) => l.account_id === defaultAccountId);
  const afterLiq = (after.line_ids ?? []).filter((l) => l.account_id === defaultAccountId);
  if (beforeLiq.length === 0) {
    return 'The bank liquidity line cannot be changed';
  }
  const statementLine = (db.records['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === before.id);
  const sign = statementLine?.amount > 0 ? 1 : -1;
  const originalLiquidity = beforeLiq.filter((line) => sign * (Number(line.debit || 0) - Number(line.credit || 0)) > 0);
  if (originalLiquidity.length !== 1) return 'The bank liquidity line cannot be changed';
  const previousLine = (ctx?.originalDb?.records?.['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === before.id);
  const releasing = ctx?.bankRewriteToken === bankRewriteToken || (previousLine && statementLine?.state === 'to_check'
    && !(statementLine.allocations ?? []).length && (previousLine.state === 'reconciled' || (previousLine.allocations ?? []).length));
  const suspenseId = journal?.suspense_account_id || read(db, 'res.company', after.company_id ?? 1)?.account_journal_suspense_account_id;
  const restoredAmount = statementLine && statementCompanyAmount(db, statementLine);
  const restored = releasing && afterLiq.length === 1 && (after.line_ids ?? []).length === 2
    && (after.line_ids ?? []).some((line) => line.account_id === suspenseId
      && sign * (Number(line.debit || 0) - Number(line.credit || 0)) === -restoredAmount)
    && sign * (Number(afterLiq[0].debit || 0) - Number(afterLiq[0].credit || 0)) === restoredAmount;
  for (const b of originalLiquidity) {
    const match = afterLiq.find((a) =>
      Number(b.debit || 0) === Number(a.debit || 0)
      && Number(b.credit || 0) === Number(a.credit || 0)
      && (b.currency_id ?? null) === (a.currency_id ?? null)
      && Number(b.amount_currency || 0) === Number(a.amount_currency || 0)
    );
    if (!match && !restored) {
      return 'The bank liquidity line cannot be changed';
    }
  }
  const lines = Array.isArray(after.line_ids) ? after.line_ids : [];
  if (lines.some((l) => Number(l.debit) < 0 || Number(l.credit) < 0)) {
    return 'Debits and credits cannot be negative';
  }
  if (!isBalanced(lines, companyCurrencyRecord(db, after.company_id))) {
    return 'A posted entry needs balanced journal items';
  }
  return null;
}

/** A posted statement entry whose only change is an allowed suspense rewrite (BANK-3/BANK-4). */
export function bankStatementRewriteAllowed(db, before, after, ctx = null) {
  return isBankStatementMove(db, after.id) && !bankStatementMoveRewriteError(db, before, after, ctx);
}

// Closing identities ignore derived matching fields, the blocked flag, and a redundant account alias.
function closingLineIdentity(line) {
  const value = JSON.parse(journalItemIdentity(line));
  delete value.blocked;
  if (value.account === value.account_id) delete value.account;
  return JSON.stringify(value);
}

function normalizeClosingRef(key) {
  try {
    const [moveId, identity, occurrence] = JSON.parse(key);
    const normalized = [moveId, closingLineIdentity(JSON.parse(identity))];
    if (occurrence != null) normalized.push(occurrence);
    return JSON.stringify(normalized);
  } catch { return key; }
}

/** Freeze identity-wide legacy coverage using the source entry before its bank rewrite. */
export function freezeLegacyClosingRefs(db, source, { originalDb = db } = {}) {
  if (!source) return db;
  let changed = false;
  const companyId = source.company_id ?? 1;
  const originalClosings = new Map((originalDb.records['account.move'] ?? [])
    .filter((move) => move.state === 'posted' && move.tax_return_id && (move.company_id ?? 1) === companyId)
    .map((move) => [move.id, move]));
  const originalReturns = new Map((originalDb.records['account.return'] ?? []).map((ret) => [ret.id, ret]));
  const stagedReturns = new Map((db.records['account.return'] ?? []).map((ret) => [ret.id, ret]));
  const moves = (db.records['account.move'] ?? []).map((closing) => {
    if (closing.state !== 'posted' || !closing.tax_return_id || (closing.company_id ?? 1) !== companyId
      || !Array.isArray(closing.tax_closing_lines)) return closing;
    const originalClosing = originalClosings.get(closing.id);
    const originalReturn = originalClosing && originalReturns.get(originalClosing.tax_return_id);
    const ret = stagedReturns.get(closing.tax_return_id);
    if (!originalClosing || originalClosing.tax_return_id !== closing.tax_return_id
      || !(originalReturn?.closing_move_ids ?? []).includes(closing.id) || !(ret?.closing_move_ids ?? []).includes(closing.id)) return closing;
    let closingChanged = false;
    const refs = closing.tax_closing_lines.flatMap((raw) => {
      try {
        const [moveId, rawIdentity, occurrence] = JSON.parse(raw);
        if (moveId !== source.id || occurrence != null) return [raw];
        const identity = closingLineIdentity(JSON.parse(rawIdentity));
        let count = 0;
        for (const line of source.line_ids ?? []) if (closingLineIdentity(line) === identity) count += 1;
        if (!count) return [raw];
        changed = true;
        closingChanged = true;
        return Array.from({ length: count }, (_, i) => JSON.stringify([moveId, identity, i]));
      } catch { return [raw]; }
    });
    return closingChanged ? { ...closing, tax_closing_lines: [...new Set(refs)].sort() } : closing;
  });
  return changed ? { ...db, records: { ...db.records, 'account.move': moves } } : db;
}

/** Workflow rules for posted entries that the browser's buttons follow and a forged change must follow too. */
function postedMoveRule(db, before, after, ctx = null) {
  if (before && changedFields(before, after, ['tax_closing_lines'])) return 'Tax closing line links cannot be changed';
  if (before?.state === 'posted' && (after.state !== 'posted' || changedFields(before, after, POSTED_FIELDS))) {
    const references = new Set();
    for (const closing of db.records['account.move'] ?? []) {
      if (closing.state !== 'posted' || !closing.tax_return_id || (closing.company_id ?? 1) !== (before.company_id ?? 1)
        || !(read(db, 'account.return', closing.tax_return_id)?.closing_move_ids ?? []).includes(closing.id)) continue;
      for (const key of closing.tax_closing_lines ?? []) {
        try {
          const [moveId, identity] = JSON.parse(key);
          if (moveId === before.id) references.add(closingLineIdentity(JSON.parse(identity)));
        } catch { /* Ignore invalid legacy references. */ }
      }
    }
    if (references.size) {
      const preserved = after.state === 'posted' && isBankStatementMove(db, before.id)
        && (before.company_id ?? 1) === (after.company_id ?? 1) && before.date === after.date
        && [...references].every((key) => (before.line_ids ?? []).filter((line) => closingLineIdentity(line) === key).length > 0
          && (after.line_ids ?? []).filter((line) => closingLineIdentity(line) === key).length
            >= (before.line_ids ?? []).filter((line) => closingLineIdentity(line) === key).length);
      if (!preserved) return 'Posted entries cannot be edited; reset them to draft first';
    }
  }
  if (before?.state === 'posted' && after.state === 'posted') {
    const pinningJournal = before.journal_id == null && !before.inalterable_hash && after.inalterable_hash && after.journal_id === resolveDocumentJournal(db, before)?.id;
    if (isBankStatementMove(db, after.id)) {
      const bankErr = bankStatementMoveRewriteError(db, before, after, ctx);
      if (bankErr) return bankErr;
    } else if (resequenceAllowed(before, after)) {
      if (!isAccountingManager(ctx)) return 'Only accounting managers can resequence journal entries';
    } else if (changedFields(before, after, pinningJournal ? POSTED_FIELDS.filter((field) => field !== 'journal_id') : POSTED_FIELDS)) return 'Posted entries cannot be edited; reset them to draft first';
    if (before.reversed_entry_id && before.reversed_entry_id !== after.reversed_entry_id) return 'Posted entries cannot be edited; reset them to draft first';
    if ((before.is_storno || after.is_storno) && before.reversed_entry_id !== after.reversed_entry_id) return 'Posted entries cannot be edited; reset them to draft first';
  }
  if (before?.state === 'posted' && after.state !== 'posted') {
    // A sync may collapse the two reset steps; the return retains its link to the cancelled closing.
    const ret = before.tax_return_id && read(db, 'account.return', before.tax_return_id);
    const closingReset = after.state === 'cancel' && ret?.state === 'new' && (ret.closing_move_ids ?? []).includes(before.id)
      && !changedFields(before, after, [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => key !== 'state'));
    if (after.state !== 'draft' && !closingReset) return 'Posted entries go back to draft before anything else';
    const isDocument = ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(before.move_type);
    if (Number(after.amount_paid) > 0 || (!isDocument && Number(before.amount_paid) > 0)) return 'Paid entries cannot be reset to draft';
  }
  if (after.state === 'posted' && before?.state !== 'posted') {
    if (before && before.state !== 'draft') return 'Only draft entries can be posted';
    if (after.sale_id) {
      const sale = read(db, 'sale.order', after.sale_id);
      if (sale && (sale.company_id ?? 1) !== (after.company_id ?? 1)) return 'Invoice and sales order must belong to the same company';
    }
    if (after.purchase_id) {
      const po = read(db, 'purchase.order', after.purchase_id);
      if (po && (po.company_id ?? 1) !== (after.company_id ?? 1)) return 'Bill and purchase order must belong to the same company';
    }
    const lines = Array.isArray(after.line_ids) ? after.line_ids : [];
    if ((lines.some((l) => Number(l.debit) < 0 || Number(l.credit) < 0) || after.is_storno) && !validStornoMove(db, after)) return stornoTaxMismatch(db, after) ? STORNO_TAX_MISMATCH : 'Debits and credits cannot be negative';
    if (!isBalanced(lines, companyCurrencyRecord(db, after.company_id))) return lines.length ? 'The entry is not balanced.' : "Even magicians can't post nothing!";
    if (!after.name || after.name === '/') return 'A posted entry needs a number';
  }
  return null;
}

/** Find an account.bank.statement.line allocation owning this invoice or write-off settlement row. */
export function bankStatementAllocationForRow(db, invoiceId, moveId) {
  if (!invoiceId || moveId == null) return null;
  return (db.records['account.bank.statement.line'] ?? []).find((b) => (
    b?.bank_move_id
    && (b.allocations ?? []).some((a) => (
      a.invoice_id === invoiceId
      && (a.payment_move_id === moveId || a.writeoff_move_id === moveId || (!a.payment_move_id && b.bank_move_id === moveId))
    ))
  )) ?? null;
}

/** Whether invoice `inv` is settled by the credit (customer invoice, vendor refund) or the debit side of its partner's balance. */
const settledByCredit = (inv) => !['in_invoice', 'out_refund'].includes(inv.move_type);
/** Derive settlement consumption from the document and booking dates, never from caller-supplied amounts. */
export const appliedValue = (db, inv, p) => {
  const payment = (db.records['account.payment'] ?? []).find((x) => x.move_id === p.move_id && ['posted', 'reversed'].includes(x.state));
  const source = read(db, 'account.move', p.move_id);
  const firstPartialId = rowPartialIds(p)[0] ?? null;
  const glLink = firstPartialId != null ? read(db, 'account.partial.reconcile', firstPartialId) : null;
  const isBankStmt = Boolean(source && (db.records['account.bank.statement.line'] ?? []).some((s) => s.move_id === source.id));
  const isGlEntry = Boolean(
    glLink
    && !payment
    && source
    && source.move_type === 'entry'
    && !p.discount
    && !isBankStmt
    && (glLink.exchange_move_id != null || p.company_amount == null)
  );
  const refMove = isGlEntry || (source?.move_type !== 'entry' && (source?.taxable_supply_date || source?.invoice_date))
    ? source
    : (!payment || payment.invoice_id ? inv : null);
  const date = isGlEntry
    ? (source.taxable_supply_date || source.invoice_date || source.date || p.date)
    : source?.move_type !== 'entry' && (source?.taxable_supply_date || source?.invoice_date)
      ? (source.taxable_supply_date || source.invoice_date)
      : payment && !payment.invoice_id
        ? p.date
        : (inv.taxable_supply_date || inv.invoice_date || p.date);
  if (refMove && refMove.move_type !== 'entry' && refMove.currency_id === inv.currency_id
    && refMove.invoice_currency_rate != null && Number(refMove.invoice_currency_rate) > 0) {
    return roundCurrency((Number(p.amount) || 0) / Number(refMove.invoice_currency_rate), companyCurrencyRecord(db, inv.company_id));
  }
  return toCompany(db, inv.currency_id, p.amount, date, inv.company_id);
};

/** Reason a credit note cannot settle an invoice (direction/type, link, company, partner, account, currency), or null. */
export function creditNotePairError(db, note, invoice, { allowDifferentCurrencies = false } = {}) {
  if (!note || note.state !== 'posted' || !['out_refund', 'in_refund'].includes(note.move_type)) return 'A posted credit note or refund is required';
  if (!invoice || invoice.state !== 'posted' || !['out_invoice', 'in_invoice'].includes(invoice.move_type)) return 'A posted invoice or bill is required';
  const expectedNoteType = invoice.move_type === 'out_invoice' ? 'out_refund' : 'in_refund';
  if (note.move_type !== expectedNoteType) return 'The credit note cannot settle this document type';
  if (note.reversed_entry_id && note.reversed_entry_id !== invoice.id) return 'This credit note is linked to another invoice';
  if ((note.company_id ?? 1) !== (invoice.company_id ?? 1)) return 'The credit note and invoice must belong to the same company';
  if (!sameCommercialPartner(db, note.partner_id, invoice.partner_id)) return 'The credit note and invoice must belong to the same partner';
  if (invoiceCounterpartAccount(db, note) !== invoiceCounterpartAccount(db, invoice)) return 'The credit note and invoice must share the same receivable or payable account';
  if (!allowDifferentCurrencies && (note.currency_id ?? null) !== (invoice.currency_id ?? null)) return 'The credit note and invoice must use the same currency';
  return null;
}

/** What a payment or discount entry can settle for `inv`: its partner's receivable/payable on the settling side. */
function settlementCapacity(db, entry, inv) {
  if (!entry || entry.state !== 'posted' || entry.id === inv.id || (entry.company_id ?? 1) !== (inv.company_id ?? 1)) return 0;
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, inv.company_id));
  const taxReturn = (db.records['account.return'] ?? []).find((r) => (r.closing_move_ids ?? []).includes(inv.id) && ['submitted', 'paid'].includes(r.state));
  if (taxReturn) {
    const invCompanyId = inv.company_id ?? 1;
    let obligations;
    try {
      if (!returnCompanies(db, taxReturn).includes(invCompanyId)) return 0;
      obligations = taxClosingSpec(db, taxReturn, invCompanyId).obligations ?? [];
    } catch { return 0; }
    const payment = (db.records['account.payment'] ?? []).find((p) => p.state === 'posted' && p.is_tax_payment && p.return_id === taxReturn.id && p.move_id === entry.id);
    const settlement = (inv.payments ?? []).find((p) => p.move_id === entry.id && !p.reversed);
    const closingLine = Number.isInteger(settlement?.line_index) ? inv.line_ids?.[settlement.line_index] : null;
    if (!payment || !closingLine || closingLine.account_id !== payment.destination_account_id || closingLine.partner_id !== payment.partner_id
      || (payment.company_id ?? 1) !== invCompanyId) return 0;
    const signed = round((Number(closingLine.credit) || 0) - (Number(closingLine.debit) || 0));
    const obligation = obligations.find((o) => o.account_id === closingLine.account_id && o.partner_id === closingLine.partner_id);
    const paid = round((entry.line_ids ?? []).filter((line) => line.account_id === closingLine.account_id && line.partner_id === payment.partner_id)
      .reduce((sum, line) => sum + (Number(line.debit) || 0) - (Number(line.credit) || 0), 0));
    if (!signed || !obligation || signed !== obligation.amount || Math.sign(signed) !== Math.sign(paid)) return 0;
    return Math.min(Math.abs(signed), Math.abs(paid));
  }
  // A credit note and an invoice of matching partner, company, account and currency settle each other through their opposite receivable/payable lines.
  const creditPair = (note, original) => !creditNotePairError(db, note, original);
  if (entry.move_type !== 'entry' && !creditPair(entry, inv) && !creditPair(inv, entry)) return 0;
  const account = invoiceCounterpartAccount(db, inv);
  return companyRound((entry.line_ids ?? []).filter((l) => (l.partner_id === inv.partner_id || sameCommercialPartner(db, l.partner_id, inv.partner_id)) && l.account_id === account)
    .reduce((s, l) => s + (settledByCredit(inv) ? 1 : -1) * ((Number(l.credit) || 0) - (Number(l.debit) || 0)), 0));
}

/** Whether entry `id` records a posted or rejected payment or settles another entry, so resetting or deleting it would orphan them. */
function backsSettlement(db, id) {
  const move = (db.records['account.move'] ?? []).find((m) => m.id === id);
  const isDoc = move && ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(move.move_type);
  return (db.records['account.payment'] ?? []).some((p) => ['posted', 'rejected'].includes(p.state) && (p.move_id === id || p.destination_move_id === id))
    || (!isDoc && (db.records['account.partial.reconcile'] ?? []).some((g) => g && g.active !== false && !g.reversed && (g.debit_move_id === id || g.credit_move_id === id || g.exchange_move_id === id)))
    || (db.records['account.move'] ?? []).some((m) => m.id !== id && (m.payments ?? []).some((p) => !p?.reversed && (p?.move_id === id || p?.payment_fx_move_id === id)));
}

/** Whether a document `payments` row is backed by an existing `account.partial.reconcile` record whose moves and amount agree. */
function hasMatchingPartialLink(db, doc, row, { reversed = false } = {}) {
  if (row?.partial_reconcile_ids != null) {
    if (!Array.isArray(row.partial_reconcile_ids)) return false;
    if (row.partial_reconcile_ids.some((id) => id == null)
      || new Set(row.partial_reconcile_ids).size !== row.partial_reconcile_ids.length) {
      return false;
    }
    if (row.partial_reconcile_id != null && row.partial_reconcile_ids[0] !== row.partial_reconcile_id) {
      return false;
    }
  }
  const linkIds = rowPartialIds(row);
  if (!linkIds.length) return false;
  if (read(db, 'account.move', row.move_id)?.state !== 'posted') return false;
  const links = linkIds.map((id) => read(db, 'account.partial.reconcile', id));
  if (links.some((link) => !link)) return false;
  for (const link of links) {
    if (reversed ? (!link.reversed || link.active !== false) : (link.reversed || link.active === false)) return false;
    if (reversed && row.reversal_date && link.reversal_date && row.reversal_date !== link.reversal_date) return false;
    if ((link.company_id ?? 1) !== (doc.company_id ?? 1)) return false;
    const matchesPair = row.move_id !== doc.id && (
      (link.debit_move_id === doc.id && link.credit_move_id === row.move_id)
      || (link.credit_move_id === doc.id && link.debit_move_id === row.move_id)
    );
    if (!matchesPair) return false;
    const docLineIndex = link.debit_move_id === doc.id ? link.debit_line_index : link.credit_line_index;
    if (doc.line_ids?.[docLineIndex]?.account_id !== link.account_id) return false;
    if (row.line_index != null && row.line_index !== docLineIndex) return false;
  }
  const ownCurrency = companyCurrencyRecord(db, doc.company_id);
  const companyRound = (n) => roundCurrency(n, ownCurrency);
  const companyStep = Number(ownCurrency?.rounding ?? 0.01);
  const rowCompany = row.company_amount != null ? companyRound(Number(row.company_amount)) : companyRound(appliedValue(db, doc, row));
  const fxIds = [...new Set(links.map((l) => l.exchange_move_id).filter(Boolean))];
  const activeGapPartials = fxIds.length
    ? (db.records['account.partial.reconcile'] ?? []).filter((g) => (
        g && (reversed ? g.reversed : (!g.reversed && g.active !== false))
        && (fxIds.includes(g.debit_move_id) || fxIds.includes(g.credit_move_id))
      ))
    : [];
  const docGapPartials = activeGapPartials.filter((g) => g.debit_move_id === doc.id || g.credit_move_id === doc.id);
  const linkTotal = companyRound(links.reduce((s, l) => s + Number(l.amount), 0));
  const totalAmount = companyRound(linkTotal + docGapPartials.reduce((s, g) => s + Number(g.amount), 0));
  if (Math.abs(totalAmount - rowCompany) <= companyStep + 1e-9) return true;
  if (row.company_amount == null && fxIds.length > 0 && read(db, 'account.move', row.move_id)?.move_type !== 'entry') {
    const otherGapPartials = activeGapPartials.filter((g) => g.debit_move_id === row.move_id || g.credit_move_id === row.move_id);
    const otherTotal = companyRound(linkTotal + otherGapPartials.reduce((s, g) => s + Number(g.amount), 0));
    if (Math.abs(otherTotal - rowCompany) <= companyStep + 1e-9) return true;
  }
  return false;
}

/**
 * Checked once the whole change set is applied: the paid amount of an entry only moves by appending payments that point
 * at posted payment or discount entries for its partner, by exactly their amount and within what those entries settle;
 * an entry that records a payment stays posted while the payment does.
 */
/**
 * Credit released by unapplied rows must reach the payment, and their settlement-specific entries must be reversed,
 * in the same change. Compares the stored and resulting databases, so other applications in that change count too.
 */
function reversesJournalLines(source, reversal) {
  return Array.isArray(source?.line_ids) && source.line_ids.length > 0
    && JSON.stringify(source.line_ids.map((l) => [l.account_id, l.partner_id ?? null, reversal?.is_storno ? -(l.debit || 0) || 0 : l.credit || 0, reversal?.is_storno ? -(l.credit || 0) || 0 : l.debit || 0]))
      === JSON.stringify((reversal?.line_ids ?? []).map((l) => [l.account_id, l.partner_id ?? null, l.debit || 0, l.credit || 0]));
}

const DOCUMENT_MOVE_TYPES = ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'];

/** Resolve the reciprocal settlement row index on `note` for `row` on `doc`, rejecting conflicting explicit links and falling back to occurrence order for unlinked rows. */
export function resolveCreditNoteReciprocal(doc, row, rowIndex, note) {
  const docPayments = doc?.payments ?? [];
  const notePayments = note?.payments ?? [];
  const matchesPair = (cp) => cp
    && cp.move_id === doc.id
    && !cp.discount
    && Number(cp.amount) === Number(row.amount)
    && (!cp.date || !row.date || cp.date === row.date)
    && Boolean(cp.reversed) === Boolean(row.reversed);

  if (row.reciprocal_row_id != null) {
    const duplicateClaim = docPayments.some((r, i) => (
      i !== rowIndex
      && r
      && r.move_id === note.id
      && !r.discount
      && r.reciprocal_row_id === row.reciprocal_row_id
      && Boolean(r.reversed) === Boolean(row.reversed)
    ));
    if (duplicateClaim) return { index: -1, conflict: true };
    const idx = notePayments.findIndex((cp) => cp && cp.id === row.reciprocal_row_id);
    if (idx < 0) return { index: -1, conflict: true };
    const cp = notePayments[idx];
    if (!matchesPair(cp) || (cp.reciprocal_row_id != null && row.id != null && cp.reciprocal_row_id !== row.id)) {
      return { index: -1, conflict: true };
    }
    return { index: idx, conflict: false };
  }

  const claimedNoteIds = new Set(
    docPayments
      .filter((r) => r && r.move_id === note.id && !r.discount && r.reciprocal_row_id != null && Boolean(r.reversed) === Boolean(row.reversed))
      .map((r) => r.reciprocal_row_id),
  );
  const docMatches = docPayments
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r
      && r.move_id === note.id
      && !r.discount
      && r.reciprocal_row_id == null
      && Number(r.amount) === Number(row.amount)
      && (!r.date || !row.date || r.date === row.date)
      && Boolean(r.reversed) === Boolean(row.reversed));
  const matchPos = rowIndex >= 0
    ? docMatches.findIndex(({ i }) => i === rowIndex)
    : docMatches.findIndex(({ r }) => r === row);
  const occ = matchPos >= 0 ? matchPos : docMatches.length;
  const noteMatches = notePayments
    .map((cp, i) => ({ cp, i }))
    .filter(({ cp }) => matchesPair(cp) && (cp.id == null || !claimedNoteIds.has(cp.id)));
  return { index: noteMatches[occ]?.i ?? -1, conflict: false };
}

/** Resolve the exchange entry IDs owned by one settlement row (including reciprocal credit-note ownership and unlinked legacy rows). */
export function settlementOwnedFxIds(db, doc, row, { counterpart = null, reciprocalRow = null, unappliedOn = null, releasedRows = null } = {}) {
  if (!row) return [];
  if (row.payment_fx_move_id) return [row.payment_fx_move_id];
  const other = counterpart ?? (row.move_id != null ? read(db, 'account.move', row.move_id) : null);
  const isDocPair = other && other.id !== doc?.id
    && DOCUMENT_MOVE_TYPES.includes(doc?.move_type)
    && DOCUMENT_MOVE_TYPES.includes(other.move_type);
  if (!isDocPair) return [];

  let matchedReciprocal = reciprocalRow;
  if (!matchedReciprocal && row.reciprocal_row_id != null) {
    matchedReciprocal = (other.payments ?? []).find((cp) => (
      cp.id === row.reciprocal_row_id
      && cp.move_id === doc.id
      && !cp.discount
      && Number(cp.amount) === Number(row.amount)
      && (!cp.date || !row.date || cp.date === row.date)
      && (unappliedOn
        ? (cp.reversed && cp.unapplied && (!cp.reversal_date || cp.reversal_date === unappliedOn))
        : !cp.reversed)
    )) ?? null;
  }
  if (!matchedReciprocal) {
    const sameOrderKey = (r) => `${r.move_id}:${Number(r.amount)}:${r.date ?? ''}`;
    const targetKey = `${other.id}:${Number(row.amount)}:${row.date ?? ''}`;
    const docMatches = (releasedRows ?? [])
      .filter((entry) => entry.row && sameOrderKey(entry.row) === targetKey && (!unappliedOn || entry.date === unappliedOn))
      .map((entry) => entry.row);
    const occ = Math.max(0, docMatches.indexOf(row));
    const reciprocalMatches = (other.payments ?? []).filter((cp) => (
      cp.move_id === doc.id
      && !cp.discount
      && Number(cp.amount) === Number(row.amount)
      && (!cp.date || !row.date || cp.date === row.date)
      && (unappliedOn
        ? (cp.reversed && cp.unapplied && (!cp.reversal_date || cp.reversal_date === unappliedOn))
        : !cp.reversed)
    ));
    matchedReciprocal = reciprocalMatches[occ] ?? reciprocalMatches[0] ?? null;
  }
  if (matchedReciprocal?.payment_fx_move_id) return [matchedReciprocal.payment_fx_move_id];

  // Legacy fallback: only pair FX moves not already claimed by any explicit payment_fx_move_id on either document.
  const claimedFxIds = new Set(
    [...(doc?.payments ?? []), ...(other.payments ?? [])].map((p) => p.payment_fx_move_id).filter(Boolean),
  );
  const moves = db.records['account.move'] ?? [];
  return moves
    .filter((m) => m.move_type === 'entry' && m.state === 'posted' && !m.reversed_entry_id
      && !claimedFxIds.has(m.id)
      && ((m.fx_payment_move_id === other.id && m.fx_invoice_id === doc.id)
        || (m.fx_payment_move_id === doc.id && m.fx_invoice_id === other.id))
      && !moves.some((rev) => rev.state !== 'cancel' && rev.reversed_entry_id === m.id))
    .map((m) => m.id);
}

function unapplicationError(db, stored, after, before) {
  const moves = db.records['account.move'] ?? [];
  const entries = new Map(moves.map((m) => [m.id, m]));
  const released = (before?.payments ?? []).flatMap((p, i) => !p.reversed && after.payments?.[i]?.unapplied ? [{ row: p, date: after.payments[i].reversal_date }] : []);
  const mirrored = (source, reversal, date) => source?.state === 'posted' && source.move_type === 'entry'
    && (source.company_id ?? 1) === (after.company_id ?? 1)
    && reversal.state === 'posted' && reversal.move_type === 'entry' && reversal.reversed_entry_id === source.id
    && (reversal.company_id ?? 1) === (after.company_id ?? 1)
    && validDate(date) && reversal.invoice_date === date && date >= (source.invoice_date ?? source.date ?? '')
    && reversesJournalLines(source, reversal);
  if (released.some(({ row, date }) => {
    const ownedFxIds = settlementOwnedFxIds(db, after, row, {
      counterpart: entries.get(row.move_id),
      unappliedOn: date,
      releasedRows: released,
    });
    return [row.cash_basis_move_id, ...ownedFxIds].some((id) => id && !moves.some((move) => mirrored(entries.get(id), move, date)));
  })) {
    return 'Unapplying a payment must reverse its exchange and cash-basis entries';
  }
  if (released.some(({ row }) => bankStatementAllocationForRow(db, after.id, row.move_id))) {
    return 'Bank statement matches must be unreconciled from the bank transaction';
  }
  if (!stored) return null;
  const storedMoves = new Map((stored.records['account.move'] ?? []).map((m) => [m.id, m]));
  for (const moveId of new Set(released.map(({ row }) => row.move_id))) {
    // Net credit change for this payment across every move in the change: released rows add, new applications take.
    let change = 0;
    for (const move of moves) {
      const old = storedMoves.get(move.id)?.payments ?? [];
      (move.payments ?? []).forEach((row, i) => {
        if (row.move_id !== moveId) return;
        if (i >= old.length && !row.reversed) change -= Number(row.payment_company_amount) || 0;
        else if (i < old.length && !old[i].reversed && row.unapplied) {
          const amount = paymentCompanyAmount(stored, storedMoves.get(move.id), old[i]);
          if (!(amount > 0)) { change = NaN; return; }
          change += amount;
        }
      });
    }
    const payment = (db.records['account.payment'] ?? []).find((x) => x.move_id === moveId && x.state === 'posted');
    const glOnly = !payment && released.filter(({ row }) => row.move_id === moveId).every(({ row }) => hasMatchingPartialLink(db, after, row, { reversed: true }));
    const counterpart = entries.get(moveId);
    const creditNoteUnapplied = !payment && counterpart && counterpart.id !== after.id
      && ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(counterpart.move_type)
      && ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(after.move_type)
      && released.filter(({ row }) => row.move_id === moveId).every(({ row, date }) => (counterpart.payments ?? []).some((cp) => (
        cp.move_id === after.id && cp.reversed && cp.unapplied && Number(cp.amount) === Number(row.amount) && (!cp.reversal_date || !date || cp.reversal_date === date)
      )));
    if (glOnly || creditNoteUnapplied || isBankStatementMove(db, moveId)) continue;
    const prior = (stored.records['account.payment'] ?? []).find((x) => x.id === payment?.id);
    const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, after.company_id));
    if (!payment || !prior || !Number.isFinite(change) || companyRound(Number(payment.unapplied) - Number(prior.unapplied)) !== companyRound(change)) {
      return 'Unapplying a payment must restore its outstanding credit';
    }
  }
  return null;
}

/** Check whether a move is a generated currency exchange entry (or a reversal of one). */
export function isExchangeEntry(db, moveOrId) {
  // Walk the reversal chain iteratively; a client-supplied cycle ends the walk instead of recursing forever.
  const seen = new Set();
  let move = typeof moveOrId === 'object' && moveOrId !== null ? moveOrId : read(db, 'account.move', moveOrId);
  while (move && move.move_type === 'entry' && !seen.has(move.id)) {
    seen.add(move.id);
    const id = move.id;
    if (move.fx_payment_move_id && move.fx_invoice_id) return true;
    if ((db.records['account.partial.reconcile'] ?? []).some((g) => g && g.exchange_move_id === id)
      || (db.records['account.move'] ?? []).some((m) => (m.payments ?? []).some((p) => p.payment_fx_move_id === id))) return true;
    move = move.reversed_entry_id ? read(db, 'account.move', move.reversed_entry_id) : null;
  }
  return false;
}

export function moveInvariant(db, after, before, stored = null) {
  if (before?.state === 'posted' && after.state !== 'posted' && backsSettlement(db, after.id)) return 'This entry records a payment; reverse the payment instead';
  if (after.state === 'posted' && after.reversed_entry_id) {
    const target = read(db, 'account.move', after.reversed_entry_id);
    if (target && isExchangeEntry(db, target)) {
      if (target.reversed_entry_id) {
        return 'An exchange difference entry linked to a settlement cannot be reversed independently';
      }
      const hasActiveSettlement = (
        Boolean(target.fx_payment_move_id && target.fx_invoice_id)
        && (db.records['account.move'] ?? []).some((m) => (m.payments ?? []).some((p) => !p.reversed && !p.unapplied && p.payment_fx_move_id === target.id))
      ) || (db.records['account.partial.reconcile'] ?? []).some((g) => (
        g && g.active !== false && !g.reversed
        && g.exchange_move_id === target.id
      ));
      if (hasActiveSettlement) {
        return 'An exchange difference entry linked to a settlement cannot be reversed independently';
      }
    }
  }
  const was = Array.isArray(before?.payments) ? before.payments : [];
  const now = Array.isArray(after.payments) ? after.payments : [];
  const paidBefore = Number(before?.amount_paid) || 0;
  const paidAfter = Number(after.amount_paid) || 0;
  const docRound = (n) => roundCurrency(n, documentCurrency(db, after));
  const companyStep = Number(companyCurrencyRecord(db, after.company_id)?.rounding ?? 0.01);
  if (docRound(paidAfter - paidBefore) === 0 && JSON.stringify(was) === JSON.stringify(now)) return null;
  const reversed = was.filter((p, i) => !p.reversed && now[i]?.reversed);
  if (now.length < was.length || was.some((p, i) => {
    const current = now[i];
    if (JSON.stringify(current) === JSON.stringify(p)) return false;
    if (p.reversed || !current?.reversed) return true;
    // Unreconcile removes a credit application: the payment entry stays posted, so no reversing entry exists.
    if (current.unapplied) {
      const { reversed: flag, unapplied, reversal_date: unappliedOn, ...kept } = current;
      const payment = (db.records['account.payment'] ?? []).find((x) => x.move_id === p.move_id && x.state === 'posted');
      const glEntry = hasMatchingPartialLink(db, after, current, { reversed: true });
      const bankEntry = isBankStatementMove(db, p.move_id);
      const counterpart = read(db, 'account.move', p.move_id);
      const creditNoteUnapplied = counterpart && counterpart.id !== after.id
        && ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(counterpart.move_type)
        && ['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(after.move_type)
        && (counterpart.payments ?? []).some((cp) => cp.move_id === after.id && cp.reversed && cp.unapplied && Number(cp.amount) === Number(p.amount) && (!cp.reversal_date || !unappliedOn || cp.reversal_date === unappliedOn));
      return JSON.stringify(kept) !== JSON.stringify(p) || current.reversal_move_id || (!payment && !glEntry && !bankEntry && !creditNoteUnapplied)
        || !unappliedOn || (p.date && unappliedOn < p.date);
    }
    const { reversed: flag, reversal_move_id: reversalId, reversal_date: revDate, ...original } = current;
    const entry = (db.records['account.move'] ?? []).find((m) => m.id === reversalId);
    const source = (db.records['account.move'] ?? []).find((m) => m.id === p.move_id);
    return JSON.stringify(original) !== JSON.stringify(p) || !source || entry?.state !== 'posted' || (revDate && revDate !== entry.invoice_date) || (p.date && p.date > entry.invoice_date) || entry.reversed_entry_id !== source.id
      || !reversesJournalLines(source, entry);
  })) return 'Registered payments cannot be changed without a posted reversing journal entry';
  const unapplication = unapplicationError(db, stored, after, before);
  if (unapplication) return unapplication;
  const added = now.slice(was.length);
  const entries = new Map((db.records['account.move'] ?? []).map((m) => [m.id, m]));
  if (!added.every((p) => {
    if (!p || !(Number(p.amount) > 0)) return false;
    if (settlementCapacity(db, entries.get(p.move_id), after) > 0) return true;
    const payment = (db.records['account.payment'] ?? []).find((x) => x.move_id === p.move_id && x.invoice_id === after.id && x.state === 'posted');
    return payment && entries.get(p.move_id)?.state === 'posted' && p.company_amount === 0
      && settlementCompanyAmount(db, { ...read(db, 'account.move', after.id), payments: was }, Number(p.amount)) === 0;
  })) return 'Payments must point at a posted journal entry';
  if (added.some((p) => !p.date || !/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !Number.isFinite(Date.parse(p.date)) || new Date(p.date).toISOString().slice(0, 10) !== p.date)) return 'A valid payment application date is required';
  if (added.some((p) => {
    const source = entries.get(p.move_id);
    const reversal = p.move_id && [...entries.values()].find((m) => m.state === 'posted' && m.move_type === 'entry' && m.reversed_entry_id === p.move_id);
    return (source?.state === 'posted' && p.date && p.date < source.invoice_date) || (reversal && p.date > reversal.invoice_date);
  })) return 'Payment application date must be after payment and before reversal';
  if (docRound(paidBefore - reversed.reduce((sum, p) => sum + Number(p.amount), 0) + added.reduce((sum, p) => sum + Number(p.amount), 0) - paidAfter) !== 0) return 'The paid amount must match the registered payments';
  // One entry may settle several invoices (a payment applied oldest first), but never more than it booked.
  for (const moveId of new Set(added.map((p) => p.move_id))) {
    const used = [...entries.values()].reduce((sum, m) => sum + (m.payments ?? []).filter((p) => !p.reversed && p?.move_id === moveId).reduce((s, p) => s + appliedValue(db, m, p), 0), 0);
    // ponytail: a cent of slack for foreign-currency rounding on partial payments.
    if (used > settlementCapacity(db, entries.get(moveId), after) + companyStep + 1e-9) return 'A payment cannot settle more than its journal entry booked';
  }
  const expectedPaymentCompany = (p) => {
    const stLine = (db.records['account.bank.statement.line'] ?? []).find((l) => l.bank_move_id === p.move_id);
    if (stLine) {
      const booked = bookedShareForPayment(db, stLine, after.currency_id, Number(p.amount));
      if (booked != null) return booked;
    }
    return toCompany(db, after.currency_id, p.amount, p.date, after.company_id);
  };
  if (added.some((p) => p.payment_company_amount != null && Math.abs(Number(p.payment_company_amount) - expectedPaymentCompany(p)) > companyStep + 1e-9)) return 'Payment company amount does not match the booked conversion';
  for (const [index, p] of added.entries()) {
    const prior = { ...read(db, 'account.move', after.id), payments: now.slice(0, was.length + index) };
    const isTaxClosing = after.move_type === 'entry' && isReturnEntry(db, after);
    const booked = isTaxClosing ? Number(p.amount) : settlementCompanyAmount(db, prior, Number(p.amount));
    if (p.company_amount != null && (!Number.isFinite(Number(p.company_amount)) || Number(p.company_amount) !== booked)) return 'Settlement company amount does not match the invoice booking';
    const error = isTaxClosing ? null : settlementFxError(db, after, p, booked);
    if (error) return error;
  }
  if (added.some((p) => (p.partial_reconcile_id != null || p.partial_reconcile_ids != null) && !hasMatchingPartialLink(db, after, p, { reversed: false }))) {
    return 'GL reconciliation rows must reference a matching active partial reconciliation';
  }
  return null;
}

/** Validate the exclusive FX entry for a settlement, including legacy rows read during reversal. */
export function settlementFxError(db, invoice, p, allocated) {
  const moves = db.records['account.move'] ?? [];
  const payment = (db.records['account.payment'] ?? []).find((x) => x.move_id === p.move_id && ['posted', 'reversed'].includes(x.state));
  const cash = appliedValue(db, invoice, p);
  const index = (invoice.payments ?? []).findIndex((row) => row === p
    || (p.id != null && row.id === p.id)
    || (p.id == null && row.move_id === p.move_id && row.payment_fx_move_id === p.payment_fx_move_id));
  const earlier = index < 0 ? invoice.payments ?? [] : invoice.payments.slice(0, index);
  const prior = { ...invoice, ...read(db, 'account.move', invoice.id), payments: earlier.map((row) => {
    const reversalDate = read(db, 'account.move', row.reversal_move_id)?.invoice_date ?? row.reversal_date;
    return row.reversed && reversalDate && reversalDate > p.date ? { ...row, reversed: false } : row;
  }) };
  const booked = allocated ?? settlementCompanyAmount(db, prior, Number(p.amount));
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, invoice.company_id));
  const source = read(db, 'account.move', p.move_id);
  const isCreditNote = !payment
    && ['out_refund', 'in_refund'].includes(source?.move_type)
    && ['out_invoice', 'in_invoice'].includes(invoice.move_type);
  let difference = 0;
  if (payment && !payment.invoice_id) {
    difference = companyRound((cash - booked) * (payment.payment_type === 'inbound' ? 1 : -1));
  } else if (isCreditNote) {
    const notePayments = source.payments ?? [];
    const { index: resolvedNoteIndex, conflict } = resolveCreditNoteReciprocal(invoice, p, index, source);
    if (conflict) return 'Exchange entry is already used by another settlement';
    const priorNote = { ...source, payments: notePayments.slice(0, resolvedNoteIndex < 0 ? notePayments.length : resolvedNoteIndex) };
    const notePortion = settlementCompanyAmount(db, priorNote, Number(p.amount));
    const gap = companyRound(booked - notePortion);
    const sale = !['in_invoice', 'in_refund'].includes(invoice.move_type);
    const clearsDebit = sale ? gap < 0 : gap > 0;
    difference = gap ? (clearsDebit ? Math.abs(gap) : -Math.abs(gap)) : 0;
  }
  if (!difference) return p.payment_fx_move_id ? 'An exchange entry is not required for this settlement' : null;
  const fx = read(db, 'account.move', p.payment_fx_move_id);
  const uses = moves.reduce((count, m) => count + (m.payments ?? []).filter((x) => x.payment_fx_move_id === p.payment_fx_move_id).length, 0);
  if (uses > 1) return 'Exchange entry is already used by another settlement';
  const account = invoiceCounterpartAccount(db, invoice);
  const net = (fx?.line_ids ?? []).filter((l) => l.account_id === account && (l.partner_id === invoice.partner_id || sameCommercialPartner(db, l.partner_id, invoice.partner_id))).reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
  const configured = exchangeAccount(db, invoice.company_id, difference);
  const offset = configured;
  const lines = fx?.line_ids ?? [];
  const other = lines.filter((l) => l.account_id === offset && !l.partner_id);
  const otherNet = other.reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
  if (fx?.state !== 'posted' || fx.move_type !== 'entry' || fx.fx_payment_move_id !== p.move_id || fx.fx_invoice_id !== invoice.id || (fx.company_id ?? 1) !== (invoice.company_id ?? 1) || fx.invoice_date !== p.date || lines.length !== 2 || other.length !== 1 || companyRound(net) !== companyRound(difference) || companyRound(otherNet) !== companyRound(-difference)) return 'A dedicated posted exchange entry must match the settlement';
  return null;
}

/** Validate a synchronized newly-created FX entry against its staged settlement. */
export function fxProvenanceError(db, entry) {
  const invoice = read(db, 'account.move', entry.fx_invoice_id);
  const source = read(db, 'account.move', entry.fx_payment_move_id);
  if (source && ['out_refund', 'in_refund'].includes(source.move_type)) {
    if (source.state !== 'posted' || (source.reversed_entry_id && source.reversed_entry_id !== invoice?.id) || invoice?.state !== 'posted') {
      return 'Exchange provenance requires its settlement';
    }
    const moves = db.records['account.move'] ?? [];
    const live = (m) => m.state === 'posted' && !m.reversal_move_id && !moves.some((r) => r.state === 'posted' && r.reversed_entry_id === m.id);
    const invPayments = invoice.payments ?? [];
    let invIndex = invPayments.findIndex((p) => p.move_id === source.id && p.payment_fx_move_id === entry.id);
    if (invIndex < 0) invIndex = invPayments.findIndex((p) => p.move_id === source.id && !p.payment_fx_move_id);
    if (invIndex < 0) {
      if (moves.some((m) => m.id !== entry.id && m.fx_payment_move_id === source.id && m.fx_invoice_id === invoice.id && live(m))) {
        return 'Exchange entry is already used by another settlement';
      }
      return 'Exchange provenance requires its settlement';
    }
    const invRow = invPayments[invIndex];
    const notePayments = source.payments ?? [];
    const { index: noteIndex, conflict } = resolveCreditNoteReciprocal(invoice, invRow, invIndex, source);
    if (conflict) return 'Exchange entry is already used by another settlement';
    if (noteIndex < 0) return 'Exchange provenance requires its settlement';
    const noteRow = notePayments[noteIndex];
    const priorInv = { ...invoice, payments: invPayments.slice(0, invIndex) };
    const priorNote = { ...source, payments: notePayments.slice(0, noteIndex) };
    const invoicePortion = settlementCompanyAmount(db, priorInv, invRow.amount);
    const notePortion = settlementCompanyAmount(db, priorNote, noteRow.amount);
    const companyCurrency = companyCurrencyRecord(db, invoice.company_id);
    const companyRound = (n) => roundCurrency(n, companyCurrency);
    const gap = companyRound(invoicePortion - notePortion);
    if (!gap) return 'An exchange entry is not required for this settlement';
    const sale = !['in_invoice', 'in_refund'].includes(invoice.move_type);
    const clearsDebit = sale ? gap < 0 : gap > 0;
    const account = invoiceCounterpartAccount(db, invoice);
    const amount = Math.abs(gap);
    let offset;
    try {
      offset = exchangeAccount(db, invoice.company_id, clearsDebit ? amount : -amount);
    } catch (error) {
      return error.message;
    }
    // Exactly the open-item line and the configured gain/loss line, both for this amount (as offsetCreditNote posts it).
    const lines = entry.line_ids ?? [];
    const side = (l, field) => companyRound(Number(l[field]) || 0);
    const openLine = lines.find((l) => l.account_id === account && l.partner_id === invoice.partner_id);
    const fxLine = lines.find((l) => l !== openLine && l.account_id === offset && !l.partner_id);
    const [open, close] = clearsDebit ? ['debit', 'credit'] : ['credit', 'debit'];
    if (entry.state !== 'posted' || entry.move_type !== 'entry' || (entry.company_id ?? 1) !== (invoice.company_id ?? 1) || entry.invoice_date !== invRow.date
      || lines.length !== 2 || !openLine || !fxLine || side(openLine, open) !== amount || side(openLine, close) || side(fxLine, close) !== amount || side(fxLine, open)) {
      return 'A dedicated posted exchange entry must match the settlement';
    }
    // One settlement books its exchange difference once; a reversed earlier entry no longer counts.
    if (invPayments.some((p, i) => i !== invIndex && p.payment_fx_move_id === entry.id)) {
      return 'Exchange entry is already used by another settlement';
    }
    const hasDuplicateUnlinked = moves.some((m) => m.id !== entry.id && m.fx_payment_move_id === source.id && m.fx_invoice_id === invoice.id && live(m)
      && (!invRow.payment_fx_move_id || !invPayments.some((p) => p.payment_fx_move_id === m.id)));
    if (hasDuplicateUnlinked) {
      return 'Exchange entry is already used by another settlement';
    }
    return null;
  }
  const row = (invoice?.payments ?? []).find((p) => p.payment_fx_move_id === entry.id && p.move_id === entry.fx_payment_move_id);
  if (!row) return 'Exchange provenance requires its settlement';
  return settlementFxError(db, invoice, row);
}

/** Validate that a posted payment's linked invoice (including a newly drafted invoice after reset) matches company, partner, type, and lifecycle. */
export function paymentInvoiceError(db, after, before = null) {
  if (after?.state !== 'posted' || after.is_internal_transfer || after.is_tax_payment || after.return_id || after.invoice_id == null) {
    return null;
  }
  const invoice = read(db, 'account.move', after.invoice_id);
  if (!invoice || !DOCUMENT_MOVE_TYPES.includes(invoice.move_type)) {
    return 'A posted payment must reference a valid invoice or bill';
  }
  if ((invoice.company_id ?? 1) !== (after.company_id ?? 1)) {
    return 'The payment and invoice must belong to the same company';
  }
  if (!sameCommercialPartner(db, invoice.partner_id, after.partner_id)) {
    return 'The payment and invoice must belong to the same commercial partner';
  }
  if (!SETTLES[after.partner_type]?.[after.payment_type]?.includes(invoice.move_type)) {
    return 'The payment cannot settle this document type';
  }
  if (before?.state === 'posted' && (before.invoice_id ?? null) !== after.invoice_id) {
    return 'The invoice linked to a posted payment cannot be changed';
  }
  if (invoice.state !== 'posted') {
    const settledBefore = ['draft', 'cancel'].includes(invoice.state)
      && Boolean(after.move_id)
      && (invoice.payments ?? []).some((row) => row.move_id === after.move_id && row.reversed && row.unapplied);
    if (!settledBefore) {
      return 'A posted payment can only reference a non-posted invoice that it previously settled';
    }
  }
  return null;
}

/** A posted payment must have its own posted journal entry, booked for its partner; noEntryPaymentError covers the ones without. */
export function paymentInvariant(db, after, before = null) {
  if (after.check_number != null) {
    if (!Number.isSafeInteger(after.check_number) || after.check_number < 1 || !after.journal_id || after.payment_type !== 'outbound') {
      return 'Check number must be unique within its journal';
    }
    if ((db.records['account.payment'] ?? []).some((p) => p.id !== after.id && p.journal_id === after.journal_id && (p.check_number === after.check_number || (p.voided_check_numbers ?? []).some((v) => v.check_number === after.check_number)))) {
      return 'Check number must be unique within its journal';
    }
  }
  if ((after.voided_check_numbers ?? []).some((v) => (db.records['account.payment'] ?? []).some((p) => p.id !== after.id && p.journal_id === after.journal_id && (p.check_number === v.check_number || (p.voided_check_numbers ?? []).some((pv) => pv.check_number === v.check_number))))) {
    return 'Check number must be unique within its journal';
  }
  if (after.state !== 'posted') return null;
  if (isNoEntryPayment(after)) return null;
  const entry = (db.records['account.move'] ?? []).find((m) => m.id === after.move_id);
  if (entry?.state !== 'posted' || entry.move_type !== 'entry') return 'A posted payment needs its posted journal entry';
  if (after.is_tax_payment || after.return_id) {
    const ret = (db.records['account.return'] ?? []).find((r) => r.id === after.return_id && r.state === 'paid');
    if (!ret) return 'The tax payment must settle its closing entry';
    if (ret.tax_unit_id) {
      const spec = taxUnitSettlementSpec(db, ret);
      const { mainCompanyId, mainSpec, destinationAccount, netPayable } = spec;
      if (!netPayable
        || (after.company_id ?? 1) !== mainCompanyId
        || (entry.company_id ?? 1) !== mainCompanyId
        || after.partner_id !== mainSpec.partner
        || round(Number(after.amount) || 0) !== Math.abs(netPayable)
        || after.payment_type !== (netPayable < 0 ? 'inbound' : 'outbound')
        || after.destination_account_id !== destinationAccount?.id) {
        return 'The tax payment must settle its closing entry';
      }
      const entryErr = taxUnitPaymentEntryError(db, after, entry, spec);
      if (entryErr) return entryErr;
    } else {
      const closings = (ret?.closing_move_ids ?? []).map((id) => (db.records['account.move'] ?? []).find((m) => m.id === id));
      if (!closings.some((closing) => closing && settlementCapacity(db, entry, closing) >= round(Number(after.amount) || 0))) {
        return 'The tax payment must settle its closing entry';
      }
    }
  } else {
  if (!after.partner_id || !Number.isFinite(Number(after.amount)) || !(Number(after.amount) > 0)) return 'A posted payment needs a partner and a positive amount';
  if ((entry.company_id ?? 1) !== (after.company_id ?? 1)) return 'The journal entry does not belong to this payment';
  const inbound = after.payment_type === 'inbound';
  const invError = paymentInvoiceError(db, after, before);
  if (invError) return invError;
  const invoice = (db.records['account.move'] ?? []).find((m) => m.id === after.invoice_id);
  const postedInvoice = invoice?.state === 'posted' ? invoice : null;
  let account;
  try {
    account = postedInvoice
      ? invoiceCounterpartAccount(db, postedInvoice)
      : partnerAccount(db, after.partner_id, after.company_id, after.partner_type === 'supplier' ? 'payable' : 'receivable');
  } catch (error) {
    return error.message;
  }
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, after.company_id));
  const companyStep = Number(companyCurrencyRecord(db, after.company_id)?.rounding ?? 0.01);
  const net = (id) => companyRound((entry.line_ids ?? []).filter((l) => l.account_id === id && l.partner_id === after.partner_id).reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
  const currencyId = after.currency_id ?? invoice?.currency_id;
  const expected = currencyId
    ? toCompany(db, currencyId, after.amount, after.date, invoice?.company_id ?? after.company_id)
    : companyRound(Number(after.amount));
  const whMode = after.withhold ?? 'payment';
  const whLines = whMode !== 'payment' ? (after.withholding_line_ids ?? []) : [];
  if (whMode === 'withhold' || (whMode !== 'payment' && whLines.length)) {
    const whErr = withholdingPaymentError(db, after);
    if (whErr) return whErr;
  }
  const whDocTotal = whLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  const netDocExpected = whMode === 'withhold' ? 0 : Math.max(0, (Number(after.amount) || 0) - whDocTotal);
  const expectedLiquidity = whMode === 'withhold'
    ? 0
    : (currencyId
      ? toCompany(db, currencyId, netDocExpected, after.date, invoice?.company_id ?? after.company_id)
      : companyRound(netDocExpected));
  const payJournalRec = after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
  let bank = null;
  try {
    if (whMode === 'withhold' && payJournalRec?.type === 'general') {
      bank = null;
    } else {
      bank = after.outstanding_account_id ?? paymentJournal(db, after.journal_id, after.company_id ?? 1).accountId;
    }
  } catch (error) {
    return error.message;
  }
  const bankNet = bank != null ? net(bank) : 0;
  const liquidityDiff = Math.abs((inbound ? 1 : -1) * bankNet - expectedLiquidity);
  const liquidityTol = companyStep * (whLines.length ? Math.max(2, whLines.length + 1) : 1) + 1e-9;
  const counterpart = (inbound ? -1 : 1) * net(account);
  const document = invoice && read(db, 'account.move', invoice.id);
  const prior = document && { ...document, payments: (document.payments ?? []).filter((p) => p.move_id !== after.move_id) };
  const releasedLine = (db.records['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === entry.id && line.state === 'to_check' && !line.move_id && !(line.allocations ?? []).length && !line.payment_id && !(line.payment_ids ?? []).length);
  const suspense = read(db, 'account.journal', entry.journal_id)?.suspense_account_id || read(db, 'res.company', entry.company_id ?? 1)?.account_journal_suspense_account_id;
  const releasedLegacy = releasedLine && invoice && (invoice.payments ?? []).some((row) => row.move_id === entry.id && row.reversed && row.unapplied)
    && !(invoice.payments ?? []).some((row) => row.move_id === entry.id && !row.reversed)
    && (entry.line_ids ?? []).length === 2 && suspense && suspense !== bank
    && (entry.line_ids ?? []).some((line) => line.account_id === bank && (inbound ? 1 : -1) * (Number(line.debit || 0) - Number(line.credit || 0)) === expected)
    && (entry.line_ids ?? []).some((line) => line.account_id === suspense && (inbound ? -1 : 1) * (Number(line.debit || 0) - Number(line.credit || 0)) === expected);
  if (!releasedLegacy && (counterpart < 0 || (!counterpart && (!prior || settlementCompanyAmount(db, prior, Number(after.amount)) !== 0)) || liquidityDiff > liquidityTol
    || (!invoice && Math.abs((inbound ? -1 : 1) * net(account) - expected) > companyStep + 1e-9))) return 'The journal entry must book this payment amount and direction';
  }
  if ((db.records['account.payment'] ?? []).some((p) => p.id !== after.id && p.state === 'posted' && p.move_id === entry.id)) return 'The journal entry already records another payment';
  return null;
}

/** Whether a fiscal year names this entry as its closing or reopening entry. */
const isYearEntry = (db, id) => (db.records?.['account.fiscal.year'] ?? []).some((y) => y.closing_move_id === id || y.opening_move_id === id);

/** A closed fiscal year locks its period whoever closed it. */
export function closedYearLock(db, companyId = 1) {
  return (db.records?.['account.fiscal.year'] ?? []).filter((y) => (y.company_id ?? 1) === companyId && y.state === 'closed').map((y) => y.date_to).sort().at(-1) ?? '';
}

function securedMoveRule(before, after) {
  if (!before?.inalterable_hash) return null;
  if (after.state !== 'posted') return 'Secured entries cannot be reset to draft or cancelled';
  if (changedFields(before, after, HASHED_FIELDS)) return 'Secured entries cannot be modified';
  return null;
}

const ETA_UUID_RE = /^[A-Z0-9]{26}$/;
export const ETA_STATES = new Set(['submitting', 'submitted', 'valid', 'invalid', 'rejected', 'cancelled', 'unknown']);
export const ETA_LOCKED_STATES = new Set(['submitting', 'submitted', 'valid', 'unknown']);
export const ETA_REOPEN_STATES = new Set(['invalid', 'rejected', 'cancelled']);
const ETA_PROTECTED_FIELDS = ['eta_state', 'eta_long_id', 'eta_submission_uuid', 'eta_error', 'eta_env', 'eta_attempt_id', 'eta_attempt_meta'];
const ETA_UUID_REQUIRED_STATES = new Set(['submitted', 'valid', 'invalid', 'cancelled']);
const ETA_NO_UUID_STATES = new Set(['submitting', 'unknown']);
const ETA_ATTEMPT_STATES = new Set(['submitting', 'unknown']);
// Explicit ETA state transitions allowed for server actions and accounting managers; anything outside this map is refused for everyone.
const ALLOWED_ETA_TRANSITIONS = {
  '': new Set(['', 'submitting']),
  submitting: new Set(['submitting', 'submitted', 'rejected', 'unknown', '']),
  unknown: new Set(['unknown', 'submitted', 'valid', 'invalid', 'rejected', 'cancelled', '']),
  submitted: new Set(['submitted', 'valid', 'invalid', 'rejected', 'cancelled', '']),
  valid: new Set(['valid', 'invalid', 'rejected', 'cancelled', '']),
  invalid: new Set(['invalid', 'valid', 'rejected', 'cancelled', 'submitting', '']),
  rejected: new Set(['rejected', 'valid', 'invalid', 'cancelled', 'submitting', '']),
  cancelled: new Set(['cancelled', 'valid', 'invalid', 'rejected', 'submitting', '']),
};
const ETA_CUTOVER_FROM = new Set(['unknown', 'submitted', 'valid']);

function parseEtaPriorSnapshot(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.priorSnapshot && typeof parsed.priorSnapshot === 'object' ? parsed.priorSnapshot : null;
  } catch {
    return null;
  }
}

/**
 * Explicit ETA filing state machine:
 * - Nobody: reset locked filings (submitting/submitted/valid/unknown/legacy UUID) to draft; write invalid state/UUID or mismatched state+IDs; transition outside ALLOWED_ETA_TRANSITIONS.
 * - Non-manager: only set first manual UUID (when no prior ETA metadata exists), or reset unlocked filings (rejected/invalid/cancelled/residual) to draft while clearing all ETA fields.
 * - Server / Accounting Manager: transitions listed in ALLOWED_ETA_TRANSITIONS (plus cutover -> submitting when eta_env changes, and pre-POST restore from submitting -> priorSnapshot).
 */
function etaAcceptanceRule(before, after, ctx) {
  const empty = (v) => v == null || v === '';
  const was = String(before?.eta_uuid ?? '').trim();
  const now = String(after.eta_uuid ?? '').trim();
  const wasState = String(before?.eta_state ?? '').trim();
  const nowState = String(after.eta_state ?? '').trim();
  const same = (f) => (before?.[f] ?? null) === (after[f] ?? null);
  const protectedChanged = ETA_PROTECTED_FIELDS.some((f) => !same(f));
  const hasServerMeta = (rec) => Boolean(
    rec && (rec.eta_state || !empty(rec.eta_long_id) || !empty(rec.eta_submission_uuid) || !empty(rec.eta_error) || !empty(rec.eta_env) || !empty(rec.eta_attempt_id) || !empty(rec.eta_attempt_meta)),
  );
  const hasAnyEtaMeta = (rec) => Boolean(rec && (!empty(rec.eta_uuid) || !empty(rec.eta_accepted_parties) || hasServerMeta(rec)));

  if (before?.state === 'posted' && after.state !== 'posted' && (ETA_LOCKED_STATES.has(wasState) || (!wasState && was))) {
    return 'Documents accepted by ETA cannot be reset to draft; issue a credit note instead';
  }
  if (nowState && !ETA_STATES.has(nowState)) return 'Invalid ETA submission status';
  if (now && !ETA_UUID_RE.test(now)) return 'The ETA UUID must be 26 uppercase letters and digits';
  if ((now || nowState || hasAnyEtaMeta(after)) && (after.state !== 'posted' || !['out_invoice', 'out_refund'].includes(after.move_type))) {
    return 'Only posted customer invoices and credit notes record ETA acceptance';
  }

  const etaChanged = was !== now || wasState !== nowState || protectedChanged || !same('eta_accepted_parties');
  if (!etaChanged) return null;

  // Resetting an unlocked invoice (rejected/invalid/cancelled or residual empty state) clears all ETA metadata atomically.
  const isUnlockedReset = before?.state === 'posted' && after.state === 'draft'
    && (ETA_REOPEN_STATES.has(wasState) || (!wasState && !was))
    && !hasAnyEtaMeta(after);
  if (isUnlockedReset) return null;

  if (!isAccountingManager(ctx)) {
    if (protectedChanged) return 'ETA status, errors, and identifiers change only with the ETA UUID via the server or accounting managers';
    if (hasServerMeta(before) && (was !== now || !same('eta_accepted_parties'))) {
      return 'Only accounting managers can change or clear an ETA UUID';
    }
    if (was === now && !same('eta_accepted_parties')) return 'The accepted ETA parties change only with the ETA UUID';
    if (was && was !== now) return 'Only accounting managers can change or clear an ETA UUID';
    return null;
  }

  if (ETA_UUID_REQUIRED_STATES.has(nowState) && !now) {
    return 'An ETA UUID is required for this ETA status';
  }
  if (ETA_NO_UUID_STATES.has(nowState) && now) {
    return 'In-flight or pending reconciliation ETA filings cannot carry an ETA UUID';
  }
  if (ETA_ATTEMPT_STATES.has(nowState) && empty(after.eta_attempt_id)) {
    return 'In-flight or pending reconciliation ETA filings require an attempt ID';
  }
  if (!ETA_ATTEMPT_STATES.has(nowState) && !empty(after.eta_attempt_id)) {
    return 'An ETA attempt ID is only valid while submitting or pending reconciliation';
  }
  if (nowState === 'submitting' && empty(after.eta_env)) {
    return 'An ETA environment is required while submitting';
  }

  // Legacy manual entries (no server status) cannot carry or leave dangling server metadata.
  if (!nowState) {
    if (wasState) {
      return !hasAnyEtaMeta(after) ? null : 'ETA metadata cannot remain without an ETA status';
    }
    if (!same('eta_long_id') || !same('eta_submission_uuid') || !same('eta_error') || !same('eta_env') || !same('eta_attempt_id') || !same('eta_attempt_meta')) {
      return 'ETA status, errors, and identifiers change only with the ETA UUID via the server or accounting managers';
    }
    if (was === now && !same('eta_accepted_parties')) return 'The accepted ETA parties change only with the ETA UUID';
    return null;
  }

  const isCutover = ETA_CUTOVER_FROM.has(wasState) && nowState === 'submitting'
    && !empty(before?.eta_env) && String(after.eta_env ?? '').trim() !== String(before.eta_env).trim();
  const isLegacyRefresh = !wasState && Boolean(was) && ['submitted', 'valid', 'invalid', 'rejected', 'cancelled'].includes(nowState);
  const prior = wasState === 'submitting' ? parseEtaPriorSnapshot(before?.eta_attempt_meta) : null;
  const isPriorRestore = Boolean(prior && nowState === (prior.eta_state || '') && now === String(prior.eta_uuid ?? '').trim());
  if (!ALLOWED_ETA_TRANSITIONS[wasState]?.has(nowState) && !isCutover && !isLegacyRefresh && !isPriorRestore) {
    return 'Invalid ETA status transition';
  }
  return null;
}

export function moveGuard(db, before, after, ctx) {
  return etaAcceptanceRule(before, after, ctx) ?? flickFilingRule(before, after, ctx) ?? securedMoveRule(before, after) ?? lockRule(db, before, after, ctx) ?? accountsError(db, before, after) ?? accountCurrencyError(db, before, after) ?? postedMoveRule(db, before, after, ctx) ?? pendingReversalRule(db, before, after);
}

/** A scheduled reversal posts only while the entry it reverses is still posted (Qodo 24). */
function pendingReversalRule(db, before, after) {
  if (after.state !== 'posted' || before?.state === 'posted' || !after.reversed_entry_id) return null;
  return read(db, 'account.move', after.reversed_entry_id)?.state === 'posted' ? null : 'The entry this reverses is no longer posted';
}

function lockRule(db, before, after, ctx = null) {
  if ((before?.closing_fiscal_year_id ?? null) !== (after.closing_fiscal_year_id ?? null)) {
    if (before || !after.closing_fiscal_year_id || read(db, 'account.fiscal.year', after.closing_fiscal_year_id)?.closing_move_id !== after.id) return 'Closing provenance is set only by closing the fiscal year';
  }
  if (before?.state === 'posted' && after.state !== 'posted' && bookedByBank(db, before.id)) return 'This entry is matched with a reconciled bank transaction and has to stay posted';
  const companyId = before?.company_id ?? after.company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  if (company?.audit_trail && before?.state === 'posted' && before.name !== after.name) return 'Posted entries keep their number while the audit trail is active';
  // The closing flag takes an entry out of the P&L, so only fiscal-year closing sets it, and nothing clears it.
  if (!!after.is_closing !== !!before?.is_closing && (before?.is_closing || !isYearEntry(db, after.id))) return 'Only fiscal year closing marks closing entries';
  if (before && (before.system_generated ?? false) !== (after.system_generated ?? false)) return 'System-generated status cannot be changed';
  if (!before && after.system_generated && after.state === 'draft') return 'Draft moves cannot be system generated';
  if (!before && after.system_generated && after.move_type !== 'entry') return 'Invoices cannot be system generated';
  // A year's own closing or reopening entry is booked into it once, as it is created.
  const beforeCompanyId = before?.company_id ?? 1;
  const afterCompanyId = after?.company_id ?? beforeCompanyId;
  const beforeYearLock = before ? closedYearLock(db, beforeCompanyId) : '';
  const afterYearLock = !before && isYearEntry(db, after.id) ? '' : closedYearLock(db, afterCompanyId);
  const afterTaxLock = !before && isReturnEntry(db, after) ? returnTaxLock(db, afterCompanyId, after.tax_return_id) : taxLockFor(db, after, ctx);
  const beforeLock = before ? [companyLockDate(db, before, ctx), taxLockFor(db, before, ctx), beforeYearLock].sort().at(-1) : '';
  const afterLock = [companyLockDate(db, after, ctx), afterTaxLock, afterYearLock].sort().at(-1);

  const beforePostedLocked = before?.state === 'posted' && Boolean(beforeLock && moveDate(before) <= beforeLock);
  const afterPostedLocked = after?.state === 'posted' && Boolean(afterLock && moveDate(after) <= afterLock);
  const movedIntoLock = Boolean(
    before
    && (!beforeLock || moveDate(before) > beforeLock)
    && moveDate(before) !== moveDate(after)
    && afterLock
    && moveDate(after) <= afterLock,
  );

  if (movedIntoLock) {
    return `The period up to ${afterLock} is locked`;
  }

  if (!beforePostedLocked && !afterPostedLocked) return null;

  const lock = [beforePostedLocked && beforeLock, afterPostedLocked && afterLock].filter(Boolean).sort().at(-1);
  const changed = !before || changedFields(before, after, LOCKED_FIELDS)
    || (beforePostedLocked && changedFields(before, after, SETTLEMENT_FIELDS) && !settlesAfterLock(db, before, after, beforeLock));
  return changed ? `The period up to ${lock} is locked` : null;
}

/**
 * Checked once the whole change set is applied: payments that settle a locked entry must point at posted journal
 * entries dated after the lock that book something for the entry's partner, so a forged object cannot mark it paid.
 */
export function lockedSettlementInvariant(db, after, before, ctx = null) {
  const lock = before && recordLockDate(db, before, ctx);
  if (!lock || moveDate(before) > lock || !changedFields(before, after, SETTLEMENT_FIELDS)) return null;
  const was = Array.isArray(before.payments) ? before.payments.length : 0;
  const entries = new Map((db.records['account.move'] ?? []).map((m) => [m.id, m]));
  const backed = (p) => {
    const entry = entries.get(p.move_id);
    return entry && entry.id !== after.id && entry.state === 'posted' && moveDate(entry) > lock && p.date === moveDate(entry)
      && (entry.line_ids ?? []).some((l) => l.partner_id === after.partner_id);
  };
  return (after.payments ?? []).slice(was).every(backed) ? null : `The period up to ${lock} is locked: payments must be booked after it`;
}

/**
 * Lock guard for records that carry their own date (payments, reconciled bank lines): once dated on or before the
 * lock they cannot change, and nothing new can be booked into the locked period.
 */
export const datedLockGuard = (fields, booked) => (db, before, after, ctx) => {
  const locks = [before, after].filter((r) => r && booked(r))
    .map((r) => ({ record: r, lock: recordLockDate(db, r, ctx) }))
    .filter(({ record, lock }) => lock && String(record.date ?? today()) <= lock)
    .map(({ lock }) => lock);
  if (!locks.length) return null;
  const lock = locks.sort().at(-1);
  return !before || changedFields(before, after, fields) ? `The period up to ${lock} is locked` : null;
};

/** Delete guard to pair with datedLockGuard: booked records dated inside the lock stay. */
export const datedLockDelete = (booked) => (db, r, staged, ctx) => {
  const lock = recordLockDate(db, r, ctx);
  return lock && booked(r) && String(r.date ?? today()) <= lock ? `The period up to ${lock} is locked` : null;
};

/** With the audit trail on, numbered entries are kept forever (they can be cancelled, not deleted). */
export function moveDeleteGuard(db, move, staged = db, ctx = null) {
  if (move.inalterable_hash || staged?.inalterable_hash) return 'Secured entries with an inalterability hash cannot be deleted';
  // `staged` is the database as the change set leaves it: a year that starts naming this entry in the same set counts.
  if (isYearEntry(db, move.id) || isYearEntry(staged, move.id)) return 'Fiscal year closing entries are kept; reopen the fiscal year instead';
  if (isReturnEntry(db, move) || isReturnEntry(staged, move)) return 'Tax return closing entries are kept';
  if (bookedByBank(db, move.id) || bookedByBank(staged, move.id)) return 'This entry is matched with a reconciled bank transaction and cannot be deleted';
  const lock = recordLockDate(db, move, ctx);
  if (move.state === 'posted' && lock && moveDate(move) <= lock) return `The period up to ${lock} is locked`;
  // The trail counts if it is on before or after the change set (enabling it alongside a deletion still protects).
  const audited = [db, staged].some((d) => read(d, 'res.company', move.company_id ?? 1)?.audit_trail);
  if (audited && move.name && move.name !== '/') return 'Numbered entries cannot be deleted while the audit trail is active; cancel them instead';
  if (move.state === 'posted') return 'You cannot delete an entry which has been posted once.';
  if ((db.records['account.asset'] ?? []).some((a) => assetHasSourceMove(a, move.id) && a.state !== 'cancel')) return "Handle the entry's linked assets before deleting it";
  if (backsSettlement(db, move.id) || backsSettlement(staged, move.id)) return 'This entry records a payment; reverse the payment instead';
  return null;
}

/** All repartition lines of type 'tax' belonging to the company's taxes, paired with their tax. */
export function companyTaxRepartitionRows(db, companyId) {
  const taxes = search(db, 'account.tax').filter((x) => !companyId || !x.company_id || (x.company_id ?? 1) === companyId);
  return taxes.flatMap((tax) => [
    ...taxRepartitionLines(tax, 'invoice').filter((l) => l.repartition_type === 'tax').map((line) => ({ line, tax })),
    ...taxRepartitionLines(tax, 'refund').filter((l) => l.repartition_type === 'tax').map((line) => ({ line, tax })),
  ]);
}

/** Stored closing eligibility of a repartition row (`use_in_tax_closing` must be explicitly true). */
export function isClosableRepartitionLine(line) {
  return line?.use_in_tax_closing === true;
}

/** Side a tax repartition row books: a negative row of a purchase tax (reverse charge) is output tax, and vice versa. */
const repartitionSide = (tax, line) => (Number(line.factor_percent) < 0
  ? ({ sale: 'purchase', purchase: 'sale' }[tax.type_tax_use] ?? tax.type_tax_use)
  : tax.type_tax_use);

/** Tax accounts per side: the default VAT accounts plus every account a sale / purchase tax books to, cost accounts aside. */
export function taxAccounts(db, companyId) {
  // Tax accounts come from repartition lines and from the return types' explicit payable/receivable accounts.
  const returnTypes = search(db, 'account.return.type').filter((t) => !companyId || (t.company_id ?? 1) === companyId);
  const returnField = { sale: 'tax_payable_account_id', purchase: 'tax_receivable_account_id' };
  const rows = companyTaxRepartitionRows(db, companyId);
  // Income/expense accounts only non-closing rows book to (e.g. Customs) hold costs, not VAT.
  const costAccounts = nonClosingCostAccounts(db, companyId);
  const of = (use) => new Set([
    ...returnTypes.map((t) => t[returnField[use]]),
    ...rows.filter(({ tax, line }) => !tax.is_withholding_tax && repartitionSide(tax, line) === use && !costAccounts.has(line.account_id)).map(({ line }) => line.account_id),
  ].filter(Boolean));
  return { sale: of('sale'), purchase: of('purchase') };
}

/** Income/expense accounts that only non-closing tax rows book to (e.g. Customs for import VAT of a non-registered importer). */
export function nonClosingCostAccounts(db, companyId) {
  const rows = companyTaxRepartitionRows(db, companyId).filter(({ line }) => line.account_id);
  const closing = new Set(rows.filter(({ line }) => line.use_in_tax_closing !== false).map(({ line }) => line.account_id));
  const returnTypes = search(db, 'account.return.type').filter((t) => !companyId || (t.company_id ?? 1) === companyId);
  const explicit = new Set(returnTypes.flatMap((t) => [t.tax_payable_account_id, t.tax_receivable_account_id]).filter(Boolean));
  return new Set(rows.map(({ line }) => line.account_id)
    .filter((id) => !closing.has(id) && !explicit.has(id) && isProfitLossAccount(db, id)));
}

const normalizeTaxIds = (ids) => {
  const list = ids instanceof Set ? [...ids] : Array.isArray(ids) ? ids : [];
  return [...new Set(list.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
};

/** Expand `account.tax` IDs (including group children) into a deduplicated Set of positive integer IDs. */
function expandTaxIdSet(db, ids) {
  const expanded = new Set();
  const visit = (rawId) => {
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0 || expanded.has(id)) return;
    expanded.add(id);
    const tax = read(db, 'account.tax', id);
    for (const childId of tax?.children_tax_ids ?? []) visit(childId);
  };
  for (const id of ids ?? []) visit(id);
  return expanded;
}

/** Active fiscal positions carrying a foreign VAT registration for `companyId` (or all companies when null). */
export function foreignVatFiscalPositions(db, companyId = null) {
  return search(db, 'account.fiscal.position')
    .filter((fp) => Boolean(String(fp.foreign_vat ?? '').trim()) && (!companyId || !fp.company_id || fp.company_id === companyId))
    .sort((a, b) => (Number(a.sequence) || 10) - (Number(b.sequence) || 10) || (a.id ?? 0) - (b.id ?? 0));
}

function taxBelongsToFiscalPosition(db, tax, fp) {
  if (!tax || !fp) return false;
  if (fp.company_id && tax.company_id && fp.company_id !== tax.company_id) return false;
  if ((tax.fiscal_position_ids ?? []).includes(fp.id)) return true;
  if ((tax.fiscal_position_mapping_ids ?? []).some((m) => m.fiscal_position_id === fp.id)) return true;
  if (!(tax.fiscal_position_ids ?? []).length && !(tax.fiscal_position_mapping_ids ?? []).length && fp.country_id && tax.country_id === fp.country_id) {
    const companyId = tax.company_id ?? fp.company_id ?? db?.settings?.current_company_id ?? 1;
    const company = read(db, 'res.company', companyId);
    const companyCountryId = company?.country_id || countryIdFor(db, company?.country);
    if (!companyCountryId || companyCountryId !== fp.country_id) return true;
  }
  return false;
}

/**
 * The single decision point for the fiscal-position scope of a tax report: only the eligible foreign VAT positions of
 * the report's company can be selected (anything else is `invalid` and selects nothing). Compute it once per call.
 * `moveAllowed(move)` tells whether a move belongs to the scope by its own fiscal position.
 */
export function fiscalPositionScope(db, period = {}, positions = null) {
  const fpFilter = period?.fiscalPositionId;
  if (!fpFilter || fpFilter === 'all') return { active: false, mode: 'all', moveAllowed: () => true };
  const companyId = period?.company_id ?? period?.company ?? null;
  const foreignFps = positions ?? foreignVatFiscalPositions(db, companyId);
  const foreignIds = new Set(foreignFps.map((fp) => fp.id));
  if (fpFilter === 'domestic') {
    if (!foreignFps.length) return { active: false, mode: 'all', moveAllowed: () => true };
    return { active: true, mode: 'domestic', companyId, foreignFps, foreignIds, moveAllowed: (move) => !move?.fiscal_position_id || !foreignIds.has(move.fiscal_position_id) };
  }
  const fp = foreignFps.find((item) => String(item.id) === String(fpFilter)) ?? null;
  if (!fp) return { active: true, mode: 'invalid', companyId, foreignFps, foreignIds, moveAllowed: () => false };
  return { active: true, mode: 'foreign', companyId, fp, foreignFps, foreignIds, moveAllowed: (move) => move?.fiscal_position_id === fp.id };
}

/** Whether `fiscalPositionId` can be selected for `companyId`: 'all', 'domestic', or one of its eligible foreign positions. */
export function isSelectableFiscalPosition(db, companyId, fiscalPositionId) {
  if (!fiscalPositionId || fiscalPositionId === 'all' || fiscalPositionId === 'domestic') return true;
  return fiscalPositionScope(db, { company_id: companyId, fiscalPositionId }).mode === 'foreign';
}

/** Expand selected `account.tax` IDs (including group children and optional fiscalPositionId), or null when unfiltered. */
export function selectedTaxIdSet(db, period, scope = null) {
  const raw = normalizeTaxIds(period?.taxIds);
  const explicit = raw.length ? expandTaxIdSet(db, raw) : null;
  const fpScope = scope ?? fiscalPositionScope(db, period);
  if (!fpScope.active) return explicit;
  if (fpScope.mode === 'invalid') return new Set();
  const companyId = fpScope.companyId;
  const allTaxes = (db?.records?.['account.tax'] ?? []).filter((t) => !companyId || !t.company_id || t.company_id === companyId);
  // Domestic taxes are the ones no foreign position of the company maps (membership or Fiscal Position Mappings).
  const allowed = fpScope.mode === 'domestic'
    ? allTaxes.filter((t) => !fpScope.foreignFps.some((fp) => taxBelongsToFiscalPosition(db, t, fp)))
    : allTaxes.filter((t) => taxBelongsToFiscalPosition(db, t, fpScope.fp));
  const expanded = expandTaxIdSet(db, allowed.map((t) => Number(t.id)));
  return explicit ? new Set([...explicit].filter((id) => expanded.has(id))) : expanded;
}

/** Filter journal items on `account.move` (`line_ids`) and `account.move.line` by fiscal position when `fiscalPositionId` is active. */
export function filterDbByFiscalPosition(db, { company_id: companyId = null, fiscalPositionId = null } = {}) {
  if (!db || !fiscalPositionId || fiscalPositionId === 'all') return db;
  const period = { company_id: companyId, fiscalPositionId };
  const scope = fiscalPositionScope(db, period);
  if (!scope.active) return db;
  const allowedTaxIds = selectedTaxIdSet(db, period, scope);
  const moveById = new Map((db.records?.['account.move'] ?? []).map((m) => [m.id, m]));
  // A line with a tax identity follows its tax; every other line (revenue, counterpart, receivable) follows its move.
  const lineAllowed = (line, move = null) => {
    if (line.tax_line_id != null || line.tax_id != null) {
      return allowedTaxIds.has(Number(line.tax_line_id ?? line.tax_id));
    }
    if (Array.isArray(line.tax_ids) && line.tax_ids.length) {
      return line.tax_ids.some((tid) => allowedTaxIds.has(Number(tid)));
    }
    const owner = move ?? moveById.get(line.move_id);
    if (line.tax_grid_base && owner && Array.isArray(owner.line_ids)) {
      const siblingTaxIds = owner.line_ids
        .filter((l) => !l.tax_grid_base && (l.tax_line_id != null || l.tax_id != null) && (!line.tax_base_line_key || !l.tax_base_line_key || l.tax_base_line_key === line.tax_base_line_key))
        .map((l) => Number(l.tax_line_id ?? l.tax_id));
      if (siblingTaxIds.length) return siblingTaxIds.some((tid) => allowedTaxIds.has(tid));
    }
    return scope.moveAllowed(owner);
  };
  return {
    ...db,
    records: {
      ...db.records,
      ...(db.records?.['account.move'] ? {
        'account.move': db.records['account.move'].map((move) => (
          Array.isArray(move.line_ids)
            ? { ...move, line_ids: move.line_ids.filter((line) => lineAllowed(line, move)) }
            : move
        )),
      } : {}),
      ...(db.records?.['account.move.line'] ? {
        'account.move.line': db.records['account.move.line'].filter((line) => lineAllowed(line)),
      } : {}),
    },
  };
}
/** Enable draft-invoice line calculation when a tax report includes draft moves, and select by Taxable Supply Date when set. */
export const taxPeriodWithDrafts = (period = {}) => ({
  ...period,
  useTaxableSupplyDate: true,
  includeDraftInvoices: period?.includeDraftInvoices ?? ['all', 'draft'].includes(period?.reviewMode),
});

/** Whether a journal item is regular activity rather than a tax return closing or tax settlement entry. */
export const isNonTaxSettlementItem = (line) => Boolean(line && !line.is_tax_closing && !line.is_tax_payment);

/** Posted journal items on tax accounts in the period, with their side and signed tax (output credit / input debit positive). */
export function taxItems(db, period) {
  if (period?.tax_unit_id) return returnCompanies(db, period).flatMap((company_id) => taxItems(db, { ...period, tax_unit_id: null, company_id }));
  const companyId = period?.company_id ?? period?.company;
  const accounts = taxAccounts(db, companyId);
  const moves = new Map((db.records['account.move'] ?? []).map((m) => [m.id, m]));
  const transitions = new Set(cashBasisTransitionAccounts(db, companyId));
  const fpScope = fiscalPositionScope(db, { ...period, company_id: companyId });
  const selectedTaxes = selectedTaxIdSet(db, { ...period, company_id: companyId }, fpScope);
  const explicitTaxes = normalizeTaxIds(period?.taxIds).length > 0;
  const whTaxIds = new Set((db.records['account.tax'] ?? []).filter((t) => t.is_withholding_tax).map((t) => Number(t.id)));
  return journalItems(db, taxPeriodWithDrafts(period)).flatMap((l) => {
    if (l.display_type === 'cogs' || l.is_closing || !isNonTaxSettlementItem(l) || isNonZeroBaseGridLine(l)) return [];
    if (l.tax_id != null && l.tax_id !== '' && whTaxIds.has(Number(l.tax_id))) return [];
    if (selectedTaxes) {
      if (l.tax_id != null && l.tax_id !== '') {
        if (!selectedTaxes.has(Number(l.tax_id)) && !(l.group_tax_id != null && selectedTaxes.has(Number(l.group_tax_id)))) return [];
      } else {
        // Tax-less lines follow their move's fiscal position; an explicit tax selection never admits them.
        if (explicitTaxes || !fpScope.active || !fpScope.moveAllowed(moves.get(l.move_id))) return [];
      }
    }
    const move = l.tax_name && moves.get(l.move_id);
    const documentSide = ['out_invoice', 'out_refund'].includes(move?.move_type) ? 'sale' : ['in_invoice', 'in_refund'].includes(move?.move_type) ? 'purchase' : null;
    const sale = accounts.sale.has(l.account_id), purchase = accounts.purchase.has(l.account_id);
    // A manual item on a tax account used by both sides has no explicit side, so it stays out of the tax report.
    const accountSide = sale && purchase ? null : sale ? 'sale' : purchase ? 'purchase' : null;
    // A cash basis invoice tax line stays out until released, whatever account it was posted to.
    const unreleased = transitions.has(l.account_id) || Boolean(documentSide && !l.tax_side && postedCashBasis(move, l.tax_id));
    const side = l.tax_side || (!unreleased && documentSide) || l.type_tax_use || accountSide;
    if (!side) return [];
    const balance = (Number(l.debit) || 0) - (Number(l.credit) || 0);
    // Invoice tax bases retain the signed document base; a refund reverses that sign.
    // Zero-value items already carry the refund sign, as do zero-rated base lines.
    const invoiceBase = documentSide && balance && !l.tax_zero
      ? (Number(l.tax_base) || 0) * (move.move_type.endsWith('_refund') ? -1 : 1)
      : null;
    const group_tax_name = l.group_tax_id != null ? read(db, 'account.tax', l.group_tax_id)?.name ?? null : null;
    return [{ ...l, side, tax: l.tax_zero ? 0 : side === 'sale' ? -balance : balance, invoiceBase, ...(group_tax_name ? { group_tax_name } : {}) }];
  });
}

/** VAT return for a period, read from the ledger: output tax (sales) − input tax (purchases) = payable. */
export function taxReport(db, period) {
  const items = taxItems(db, period);
  const sum = (side) => round(items.filter((l) => l.side === side).reduce((s, l) => s + l.tax, 0));
  const output = sum('sale');
  const input = sum('purchase');
  return { output, input, payable: round(output - input) };
}

/** Deduplicated taxable base across posted tax items matching `matchItem` for the period. */
export function taxBaseTotal(db, period = {}, matchItem = null) {
  return deduplicatedTaxBase(db, taxItems(db, period), matchItem);
}


export function validateTaxReturnPeriod(db, ret) {
  if (ret.tax_unit_id) {
    const reports = returnCompanies(db, ret).map((company_id) => validateTaxReturnPeriod(db, { ...ret, company_id, tax_unit_id: null }));
    return { output: round(reports.reduce((s, r) => s + r.output, 0)), input: round(reports.reduce((s, r) => s + r.input, 0)), payable: round(reports.reduce((s, r) => s + r.payable, 0)) };
  }
  // 1. Check for draft moves in the period
  const drafts = search(db, 'account.move').filter(
    (m) => m.state === 'draft'
      && (m.taxable_supply_date || moveDate(m)) >= ret.date_from
      && (m.taxable_supply_date || moveDate(m)) <= ret.date_to
      && (!ret.company_id || (m.company_id ?? 1) === ret.company_id)
  );
  if (drafts.length > 0) {
    throw new Error('Draft entries exist in the period; post or cancel them before reviewing');
  }

  // 2. Check for unbalanced tax accounts
  const accounts = taxAccounts(db, ret.company_id);
  const taxAccountIds = new Set([
    ...accounts.sale,
    ...accounts.purchase,
  ].filter(Boolean));

  const items = journalItems(db, { from: ret.date_from, to: ret.date_to, company_id: ret.company_id, useTaxableSupplyDate: true })
    .filter((l) => taxAccountIds.has(l.account_id) && !l.is_closing && !l.is_tax_closing && !l.is_tax_payment);

  // A manual item carrying tax grids (e.g. a VAT201 adjustment) is reported through those grids, so it is not untagged.
  if (items.some((l) => !l.tax_name && !(l.tax_tag_ids ?? []).length)) {
    throw new Error('Unbalanced tax account: untagged entry exists on tax account');
  }

  return taxReport(db, { from: ret.date_from, to: ret.date_to, company_id: ret.company_id });
}


function resolveCompanyTaxAccount(db, type, field, label, companyId) {
  const configuredId = type?.[field];
  if (!configuredId) {
    throw new Error(`Missing ${label.toLowerCase()} configuration: Tax return type "${type?.name ?? ''}" needs ${label} configured (${field})`);
  }
  const account = read(db, 'account.account', configuredId);
  if (!account || !accountInCompany(account, companyId)) {
    throw new Error(`Tax return type "${type.name}" has an invalid ${label} for company ${companyId} (${field})`);
  }
  return account;
}

const TAX_GROUP_ACCOUNT_ERRORS = {
  tax_payable_account_id: {
    prefix: 'liability_',
    missing: 'Tax group payable account does not exist',
    company: 'Tax payable account must belong to the tax group company',
    type: 'Tax payable account must be a liability account',
    archived: 'Tax group payable account is archived',
  },
  tax_receivable_account_id: {
    prefix: 'asset_',
    missing: 'Tax group receivable account does not exist',
    company: 'Tax receivable account must belong to the tax group company',
    type: 'Tax receivable account must be an asset account',
    archived: 'Tax group receivable account is archived',
  },
};

function resolveTaxGroupAccount(db, group, field, fallbackAccount, companyId) {
  const accountId = group?.[field];
  if (!accountId) return fallbackAccount;
  const rules = TAX_GROUP_ACCOUNT_ERRORS[field];
  const account = read(db, 'account.account', accountId);
  if (!account) throw new Error(rules.missing);
  if (!accountInCompany(account, companyId)) throw new Error(rules.company);
  if (!account.account_type || !account.account_type.startsWith(rules.prefix)) throw new Error(rules.type);
  if (account.active === false) throw new Error(rules.archived);
  return account;
}

/** Validate explicit return-type mappings configured on a tax unit. */
export function taxUnitMemberTypeValidation(db, unit, mainTypes = [], requiredCompanyId = null) {
  const companyIds = unit?.company_ids ?? [];
  const types = new Map();
  for (const line of unit?.member_return_type_ids ?? []) {
    const companyId = line?.company_id;
    const company = read(db, 'res.company', companyId);
    if (!Number.isInteger(companyId) || !company || companyId === (unit.main_company_id ?? 1) || !companyIds.includes(companyId)) {
      return { error: 'Tax return type lines must use member companies in the tax unit', types };
    }
    if (types.has(companyId)) return { error: 'Set only one tax return type for each member company', types };
    const type = read(db, 'account.return.type', line.type_id);
    if (!type || (type.company_id ?? 1) !== companyId) {
      return { error: `Tax return type must belong to ${company.name}`, types };
    }
    if (mainTypes.some((mainType) => mainType && type.category !== mainType.category)) {
      return { error: `Tax return type for ${company.name} must match the main return type category`, types };
    }
    types.set(companyId, type);
  }
  if (requiredCompanyId != null && !types.has(requiredCompanyId)) {
    const companyName = read(db, 'res.company', requiredCompanyId)?.name ?? String(requiredCompanyId);
    return { error: `Set the tax return type for ${companyName} on the tax unit`, types };
  }
  return { error: null, types };
}

/**
 * Largest ledger-vs-report difference a tax closing books to the return type's rounding accounts,
 * in minor units of the company currency (0.05 for a cent-based currency). Per-line tax rounding
 * leaves differences of a few minor units; anything larger is a real mismatch and still fails.
 */
const TAX_CLOSING_ROUNDING_MINOR_UNITS = 5;

function resolveEffectiveReturnType(db, ret, companyId) {
  const mainType = ret?.type_id ? read(db, 'account.return.type', ret.type_id) : null;
  if (!mainType) return null;
  if (!ret?.tax_unit_id || companyId === (ret.company_id ?? 1)) return mainType;
  const unit = read(db, 'account.tax.unit', ret.tax_unit_id);
  const line = (unit?.member_return_type_ids ?? []).find((l) => l.company_id === companyId);
  return line?.type_id ? (read(db, 'account.return.type', line.type_id) ?? mainType) : mainType;
}

/**
 * Shared read-only closable calculation for one company's period: determines per-line closing eligibility,
 * closable ledger balances by account and tax group, posted advance downpayments, and the matching net payable.
 */
function closingPeriodCalculation(db, ret, companyId, resolvedType = null, { useSnapshot = true } = {}) {
  const currency = findCompanyCurrencyRecord(db, companyId);
  const moneyRound = (n) => roundCurrency(n, currency);
  const accounts = taxAccounts(db, companyId);
  const allRows = companyTaxRepartitionRows(db, companyId);
  const closingRows = allRows.filter(({ line }) => isClosableRepartitionLine(line));
  const closingRowAccountIds = new Set(closingRows.map(({ line }) => line.account_id).filter(Boolean));
  const excludedOnlyAccounts = new Set(
    allRows
      .filter(({ line }) => line.account_id && !isClosableRepartitionLine(line) && !closingRowAccountIds.has(line.account_id))
      .map(({ line }) => line.account_id),
  );
  const fallbackClosableAccountIds = new Set([...accounts.sale, ...accounts.purchase].filter((id) => !excludedOnlyAccounts.has(id)));

  const transitions = new Set(cashBasisTransitionAccounts(db, companyId));
  const taxAccountIds = new Set([...accounts.sale, ...accounts.purchase, ...closingRowAccountIds]);

  // Per-item eligibility: honor stored journal item `use_in_tax_closing` when present;
  // fall back to closable tax account membership only for untagged manual/legacy items without the flag.
  // Transition accounts and accounts outside closable tax accounts are never closable.
  const isItemClosable = (line) => (
    !transitions.has(line.account_id) &&
    (line.use_in_tax_closing != null
      ? (Boolean(line.use_in_tax_closing) && taxAccountIds.has(line.account_id))
      : (fallbackClosableAccountIds.has(line.account_id) && !line.tax_grid_base))
  );

  const accountClosingGroups = new Map();
  for (const { line, tax } of closingRows) {
    if (!line.account_id) continue;
    if (!accountClosingGroups.has(line.account_id)) {
      accountClosingGroups.set(line.account_id, new Set());
    }
    accountClosingGroups.get(line.account_id).add(tax.tax_group_id ?? null);
  }
  const resolveAccountGroup = (accountId) => {
    const groups = accountClosingGroups.get(accountId);
    if (!groups || groups.size !== 1) return null;
    return [...groups][0];
  };

  // References use the move and the ledger's stable embedded-line identity. A linked
  // posted closing is the authority; cancelled closings no longer cover anything.
  const closingIds = ret.closing_move_ids ?? (ret.id ? read(db, 'account.return', ret.id)?.closing_move_ids : null) ?? [];
  const ownClosing = ['submitted', 'paid'].includes(ret.state)
    ? closingIds.map((id) => read(db, 'account.move', id))
      .find((move) => move?.state === 'posted' && (move.company_id ?? 1) === companyId)
    : null;
  const ref = (line) => {
    const identity = closingLineIdentity(JSON.parse(line.line_identity));
    const preceding = (read(db, 'account.move', line.move_id)?.line_ids ?? []).slice(0, line.line_index);
    const occurrence = preceding.filter((item) => closingLineIdentity(item) === identity).length;
    return JSON.stringify([line.move_id, identity, occurrence]);
  };
  const referenceIndex = () => ({ exact: new Set(), legacy: new Map() });
  const addReference = (index, raw) => {
    const key = normalizeClosingRef(raw);
    try {
      if (JSON.parse(key).length === 2) {
        index.legacy.set(key, (index.legacy.get(key) ?? 0) + 1);
        return;
      }
    } catch { /* Preserve malformed references without interpreting them. */ }
    index.exact.add(key);
  };
  const ownRefs = Array.isArray(ownClosing?.tax_closing_lines) ? referenceIndex() : null;
  if (ownRefs) ownClosing.tax_closing_lines.forEach((key) => addReference(ownRefs, key));
  const covered = referenceIndex();
  const legacyPeriods = [];
  for (const other of db.records['account.return'] ?? []) {
    if (other.id === ret.id) continue;
    for (const id of other.closing_move_ids ?? []) {
      const move = read(db, 'account.move', id);
      if (!move || move.state !== 'posted' || move.tax_return_id !== other.id || (move.company_id ?? 1) !== companyId) continue;
      if (Array.isArray(move.tax_closing_lines)) move.tax_closing_lines.forEach((key) => addReference(covered, key));
      else legacyPeriods.push(other);
    }
  }
  const hasRef = (refs, line) => {
    const key = JSON.parse(ref(line));
    return refs.exact.has(JSON.stringify(key)) || refs.legacy.has(JSON.stringify(key.slice(0, 2)));
  };
  const isLegacyOwnClosing = Boolean(ownClosing && !Array.isArray(ownClosing.tax_closing_lines));
  const coveredByLegacyPeriod = (line) => legacyPeriods.some((period) =>
    (line.taxable_supply_date || line.date) >= period.date_from && (line.taxable_supply_date || line.date) <= period.date_to);
  const available = (line) => {
    if (ownRefs) return hasRef(ownRefs, line);
    if (isLegacyOwnClosing) return true;
    return !hasRef(covered, line)
      && !coveredByLegacyPeriod(line);
  };
  const itemScope = isLegacyOwnClosing
    ? { from: ret.date_from, to: ret.date_to, company_id: companyId, useTaxableSupplyDate: true }
    : { to: ret.date_to, company_id: companyId, useTaxableSupplyDate: true };
  const sourceLines = journalItems(db, itemScope)
    .filter((line) => !line.is_closing && !line.is_tax_closing && !line.is_tax_payment && isItemClosable(line) && available(line));
  const rawRefs = sourceLines.map(ref);
  const balances = new Map();
  const groupNets = new Map();
  for (const line of sourceLines) {
    if (line.is_closing || line.is_tax_closing || line.is_tax_payment) continue;
    if (isItemClosable(line)) {
      const net = (Number(line.debit) || 0) - (Number(line.credit) || 0);
      balances.set(line.account_id, (balances.get(line.account_id) ?? 0) + net);
      const tax = line.tax_id ? read(db, 'account.tax', line.tax_id) : null;
      const groupId = tax ? (tax.tax_group_id ?? null) : resolveAccountGroup(line.account_id);
      groupNets.set(groupId, (groupNets.get(groupId) ?? 0) - net);
    }
  }

  const periodItems = taxItems(db, itemScope);
  const closableItems = periodItems.filter((line) => isItemClosable(line) && available(line));
  const closableOutput = moneyRound(closableItems.filter((l) => l.side === 'sale').reduce((s, l) => s + l.tax, 0));
  const closableInput = moneyRound(closableItems.filter((l) => l.side === 'purchase').reduce((s, l) => s + l.tax, 0));
  const closablePayable = moneyRound(closableOutput - closableInput);

  const isSubmittedSnapshot = useSnapshot && ['submitted', 'paid'].includes(ret.state);
  let advanceAccountId = null;
  let advanceBalance = 0;
  if (isSubmittedSnapshot) {
    const snap = ret.closing_advance_snapshot && typeof ret.closing_advance_snapshot === 'object'
      ? ret.closing_advance_snapshot[String(companyId)]
      : null;
    if (snap) {
      advanceAccountId = snap.account_id ?? null;
      advanceBalance = moneyRound(Number(snap.amount) || 0);
    } else if (ret.closing_advance_account_id !== undefined || ret.closing_advance_amount !== undefined) {
      advanceAccountId = ret.closing_advance_account_id ?? null;
      advanceBalance = moneyRound(Number(ret.closing_advance_amount) || 0);
    }
  } else {
    const effectiveType = resolvedType ?? resolveEffectiveReturnType(db, ret, companyId);
    const configuredAdvanceId = effectiveType?.advance_tax_payment_account_id ?? null;
    const advanceAccount = configuredAdvanceId ? read(db, 'account.account', configuredAdvanceId) : null;
    if (advanceAccount && accountInCompany(advanceAccount, companyId)) {
      advanceAccountId = advanceAccount.id;
      const sourceLineSet = new Set(rawRefs);
      const advanceScope = {
        to: ret.date_to,
        company_id: companyId,
      };
      const advanceLines = journalItems(db, advanceScope).filter((line) => (
        line.account_id === advanceAccount.id
        && !line.is_closing
        && !line.is_tax_closing
        && !line.is_tax_payment
        && !hasRef(covered, line)
        && !(isItemClosable(line) && coveredByLegacyPeriod(line))
        && !sourceLineSet.has(ref(line))
      ));
      for (const line of advanceLines) {
        advanceBalance = moneyRound(advanceBalance + (Number(line.debit) || 0) - (Number(line.credit) || 0));
        rawRefs.push(ref(line));
      }
    }
  }
  const sourceRefs = [...new Set(rawRefs)].sort();
  const netPayable = moneyRound(closablePayable - advanceBalance);

  return { currency, moneyRound, balances, groupNets, closablePayable, advanceAccountId, advanceBalance, netPayable, sourceRefs };
}

/** Closable payable/recoverable total for a return (single company or tax unit), without posting a closing entry. */
export function closableTaxPayable(db, ret) {
  return round(returnCompanies(db, ret).reduce(
    (sum, companyId) => sum + closingPeriodCalculation(db, ret, companyId).netPayable,
    0,
  ));
}

/** Calculate the closing from posted tax accounts and the return's payment configuration. */
export function taxClosingSpec(db, ret, companyId = ret.company_id ?? 1) {
  const mainType = read(db, 'account.return.type', ret.type_id);
  if (!mainType || (mainType.company_id ?? 1) !== (ret.company_id ?? 1)) throw new Error('Invalid tax return type or company');
  const isMember = companyId !== (ret.company_id ?? 1);
  let type = mainType;
  if (isMember) {
    const unit = read(db, 'account.tax.unit', ret.tax_unit_id);
    const { error, types } = taxUnitMemberTypeValidation(db, unit, [mainType], companyId);
    if (error) throw new Error(error);
    type = types.get(companyId);
  }
  const isSubmittedSnapshot = ['submitted', 'paid'].includes(ret.state);
  ret = { ...ret, company_id: companyId, tax_unit_id: null };
  validateTaxReturnPeriod(db, ret);
  const { currency, moneyRound, balances, groupNets, closablePayable, advanceAccountId, advanceBalance, netPayable, sourceRefs } = closingPeriodCalculation(
    db,
    ret,
    companyId,
    type,
    { useSnapshot: isSubmittedSnapshot },
  );
  const advanceAccount = isSubmittedSnapshot
    ? (advanceAccountId ? read(db, 'account.account', advanceAccountId) : null)
    : (type?.advance_tax_payment_account_id
        ? resolveCompanyTaxAccount(db, type, 'advance_tax_payment_account_id', 'Advance Account', companyId)
        : null);
  if (isSubmittedSnapshot && advanceAccountId && !advanceAccount) {
    throw new Error(`Tax return type "${type?.name ?? ''}" has an invalid Advance Account for company ${companyId} (advance_tax_payment_account_id)`);
  }
  const tolerance = moneyRound(TAX_CLOSING_ROUNDING_MINOR_UNITS * Number(currency?.rounding ?? 0.01));

  const lines = [];
  let netClosed = 0;
  for (const [id, raw] of balances) {
    const balance = moneyRound(raw);
    if (!balance) continue;
    lines.push(balance > 0 ? { account_id: id, credit: balance } : { account_id: id, debit: -balance });
    netClosed = moneyRound(netClosed - balance);
  }

  const roundingDiff = moneyRound(netClosed - closablePayable);
  if (Math.abs(roundingDiff) > tolerance) throw new Error('Unbalanced tax account: ledger balance does not match tax report');
  const payableAccount = resolveCompanyTaxAccount(db, type, 'tax_payable_account_id', 'Tax Payable Account', companyId);
  const receivableAccount = resolveCompanyTaxAccount(db, type, 'tax_receivable_account_id', 'Tax Receivable Account', companyId);
  const partner = read(db, 'res.partner', type?.payment_partner_id);
  if (!partner) {
    throw new Error(`Tax return type "${type?.name ?? ''}" needs a Payment Partner configured (payment_partner_id)`);
  }
  const sortedGroupIds = [...groupNets.keys()].sort((a, b) => {
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    return a - b;
  });
  const nonZeroGroups = sortedGroupIds.filter((gid) => moneyRound(groupNets.get(gid) ?? 0) !== 0);
  const largestGroupId = nonZeroGroups.length
    ? nonZeroGroups.reduce(
      (best, gid) => (Math.abs(moneyRound(groupNets.get(gid) ?? 0)) > Math.abs(moneyRound(groupNets.get(best) ?? 0)) ? gid : best),
      nonZeroGroups[0],
    )
    : null;

  // Balance out posted down-payments on the advance account and reduce the tax closing obligation.
  if (advanceAccount && advanceBalance !== 0) {
    lines.push(advanceBalance > 0
      ? { account_id: advanceAccount.id, credit: advanceBalance }
      : { account_id: advanceAccount.id, debit: -advanceBalance });
  }

  const accountAmounts = new Map();
  const resolvedAccounts = new Map();
  let remainingRounding = roundingDiff;
  if (!nonZeroGroups.length && closablePayable) {
    const account = closablePayable > 0 ? payableAccount : receivableAccount;
    resolvedAccounts.set(account.id, account);
    accountAmounts.set(account.id, closablePayable);
  } else {
    // Combine groups that resolve to the exact same payable/receivable account (e.g. default fallback) so one line is posted per account.
    for (const groupId of sortedGroupIds) {
      let groupAmount = moneyRound(groupNets.get(groupId) ?? 0);
      if (groupId === largestGroupId && remainingRounding !== 0) {
        groupAmount = moneyRound(groupAmount - remainingRounding);
        remainingRounding = 0;
      }
      if (!groupAmount) continue;
      const group = groupId ? read(db, 'account.tax.group', groupId) : null;
      const targetAccount = groupAmount > 0
        ? resolveTaxGroupAccount(db, group, 'tax_payable_account_id', payableAccount, companyId)
        : resolveTaxGroupAccount(db, group, 'tax_receivable_account_id', receivableAccount, companyId);
      resolvedAccounts.set(targetAccount.id, targetAccount);
      accountAmounts.set(targetAccount.id, moneyRound((accountAmounts.get(targetAccount.id) ?? 0) + groupAmount));
    }
  }

  if (advanceBalance !== 0) {
    if (accountAmounts.size === 0) {
      if (netPayable !== 0) {
        const account = netPayable > 0 ? payableAccount : receivableAccount;
        resolvedAccounts.set(account.id, account);
        accountAmounts.set(account.id, netPayable);
      }
    } else if (accountAmounts.size === 1) {
      const [[onlyId, onlyAmt]] = [...accountAmounts.entries()];
      const adjusted = moneyRound(onlyAmt - advanceBalance);
      accountAmounts.delete(onlyId);
      if (adjusted !== 0) {
        const sameSign = (onlyAmt > 0 && adjusted > 0) || (onlyAmt < 0 && adjusted < 0);
        const targetAcc = sameSign
          ? resolvedAccounts.get(onlyId)
          : (adjusted > 0 ? payableAccount : receivableAccount);
        resolvedAccounts.set(targetAcc.id, targetAcc);
        accountAmounts.set(targetAcc.id, adjusted);
      }
    } else {
      let rem = advanceBalance;
      const sortedAccIds = [...accountAmounts.keys()].sort((a, b) => Math.abs(accountAmounts.get(b)) - Math.abs(accountAmounts.get(a)));
      for (const accId of sortedAccIds) {
        if (!rem) break;
        const cur = accountAmounts.get(accId);
        if (rem > 0 && cur > 0) {
          const take = Math.min(cur, rem);
          accountAmounts.set(accId, moneyRound(cur - take));
          rem = moneyRound(rem - take);
        } else if (rem < 0 && cur < 0) {
          const take = Math.max(cur, rem);
          accountAmounts.set(accId, moneyRound(cur - take));
          rem = moneyRound(rem - take);
        }
      }
      if (rem !== 0) {
        const fallback = rem > 0 ? receivableAccount : payableAccount;
        resolvedAccounts.set(fallback.id, fallback);
        accountAmounts.set(fallback.id, moneyRound((accountAmounts.get(fallback.id) ?? 0) - rem));
      }
    }
  }

  const obligations = [];
  for (const [accountId, amount] of accountAmounts) {
    if (!amount) continue;
    const account = resolvedAccounts.get(accountId);
    obligations.push({ account_id: accountId, account, amount, partner_id: partner.id });
    lines.push(amount > 0
      ? { account_id: accountId, credit: amount, partner_id: partner.id }
      : { account_id: accountId, debit: -amount, partner_id: partner.id });
  }
  if (roundingDiff > 0) {
    const account = resolveCompanyTaxAccount(db, type, 'rounding_profit_account_id', 'Rounding Profit Account', companyId);
    lines.push({ account_id: account.id, credit: roundingDiff });
  } else if (roundingDiff < 0) {
    const account = resolveCompanyTaxAccount(db, type, 'rounding_loss_account_id', 'Rounding Loss Account', companyId);
    lines.push({ account_id: account.id, debit: -roundingDiff });
  }
  if (!lines.length) {
    lines.push({ account_id: payableAccount.id, debit: 0, credit: 0 }, { account_id: receivableAccount.id, debit: 0, credit: 0 });
  }
  return {
    lines,
    obligations,
    payable: netPayable,
    payableAccount,
    receivableAccount,
    partner: partner.id,
    sourceRefs,
    advanceAccountId: advanceAccount?.id ?? null,
    advanceBalance,
  };
}

/** Build the representative company payment summary and per-company inter-company settlement entries for a tax unit return. */
export function taxUnitSettlementSpec(db, ret) {
  const unit = read(db, 'account.tax.unit', ret.tax_unit_id);
  if (!unit) throw new Error('Tax unit not found');
  const companies = returnCompanies(db, ret);
  const mainCompanyId = unit.main_company_id ?? ret.company_id ?? 1;
  if (!companies.includes(mainCompanyId) || (ret.company_id ?? 1) !== mainCompanyId) {
    throw new Error('Tax return company must match the tax unit main company');
  }
  const mainCompany = read(db, 'res.company', mainCompanyId);
  if (!mainCompany?.partner_id || !read(db, 'res.partner', mainCompany.partner_id)) {
    throw new Error('Configure a company contact for every company in the tax unit');
  }

  const specs = companies.map((companyId) => ({ companyId, spec: taxClosingSpec(db, ret, companyId) }));
  const mainSpec = specs.find((s) => s.companyId === mainCompanyId)?.spec;
  if (!mainSpec) throw new Error('Main company is missing from the tax unit');
  const netPayable = round(specs.reduce((sum, s) => sum + s.spec.payable, 0));

  const destinationAccount = (netPayable > 0 || (netPayable === 0 && mainSpec.payable >= 0))
    ? mainSpec.payableAccount
    : mainSpec.receivableAccount;

  const mainLines = [];
  const memberEntries = [];

  // Reclassify every main-company obligation sitting outside `destinationAccount` (group accounts or opposite side) into `destinationAccount`.
  for (const o of mainSpec.obligations ?? []) {
    if (!o.amount || o.account_id === destinationAccount.id) continue;
    const absAmt = Math.abs(o.amount);
    if (o.amount > 0) {
      mainLines.push(
        { account_id: o.account_id, debit: absAmt, partner_id: o.partner_id },
        { account_id: destinationAccount.id, credit: absAmt, partner_id: mainSpec.partner },
      );
    } else {
      mainLines.push(
        { account_id: destinationAccount.id, debit: absAmt, partner_id: mainSpec.partner },
        { account_id: o.account_id, credit: absAmt, partner_id: o.partner_id },
      );
    }
  }

  for (const { companyId: memberId, spec } of specs) {
    if (memberId === mainCompanyId) continue;
    const memberObligations = spec.obligations ?? [];
    if (!memberObligations.length && !spec.payable) continue;
    const memberCompany = read(db, 'res.company', memberId);
    if (spec.payable && (!memberCompany?.partner_id || !read(db, 'res.partner', memberCompany.partner_id))) {
      throw new Error('Configure a company contact for every company in the tax unit');
    }

    // Clear every affected group/default tax obligation line in the member's closing.
    const memberLines = memberObligations.map((o) => (
      o.amount > 0
        ? { account_id: o.account_id, debit: o.amount, partner_id: o.partner_id }
        : { account_id: o.account_id, credit: -o.amount, partner_id: o.partner_id }
    ));

    if (spec.payable) {
      const amount = Math.abs(spec.payable);
      const positive = spec.payable > 0;
      const mainIcAccount = partnerAccount(db, memberCompany.partner_id, mainCompanyId, positive ? 'receivable' : 'payable');
      const memberIcAccount = partnerAccount(db, mainCompany.partner_id, memberId, positive ? 'payable' : 'receivable');
      if (positive) {
        mainLines.push(
          { account_id: mainIcAccount, debit: amount, partner_id: memberCompany.partner_id },
          { account_id: destinationAccount.id, credit: amount, partner_id: mainSpec.partner },
        );
        memberLines.push({ account_id: memberIcAccount, credit: amount, partner_id: mainCompany.partner_id });
      } else {
        mainLines.push(
          { account_id: destinationAccount.id, debit: amount, partner_id: mainSpec.partner },
          { account_id: mainIcAccount, credit: amount, partner_id: memberCompany.partner_id },
        );
        memberLines.push({ account_id: memberIcAccount, debit: amount, partner_id: mainCompany.partner_id });
      }
    }

    if (memberLines.length) {
      memberEntries.push({ companyId: memberId, lines: memberLines });
    }
  }

  const entries = [
    ...(mainLines.length ? [{ companyId: mainCompanyId, lines: mainLines }] : []),
    ...memberEntries,
  ];
  return { mainCompanyId, mainCompany, mainSpec, destinationAccount, netPayable, entries };
}

/** Validate the journal entry backing a tax unit return payment. */
export function taxUnitPaymentEntryError(db, payment, entry, spec = null) {
  if (!entry || entry.state !== 'posted' || entry.move_type !== 'entry') return 'A posted payment needs its posted journal entry';
  const { mainCompanyId, mainSpec, destinationAccount, netPayable } = spec ?? taxUnitSettlementSpec(db, read(db, 'account.return', payment.return_id));
  if ((entry.company_id ?? 1) !== (payment.company_id ?? 1) || (entry.company_id ?? 1) !== mainCompanyId) {
    return 'The journal entry does not belong to this payment';
  }
  const inbound = payment.payment_type === 'inbound';
  const companyCurrency = companyCurrencyRecord(db, mainCompanyId);
  const companyRound = (n) => roundCurrency(n, companyCurrency);
  const net = (id) => companyRound((entry.line_ids ?? []).filter((l) => l.account_id === id && l.partner_id === mainSpec.partner).reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
  const expected = companyRound(Math.abs(netPayable));
  let bank;
  try {
    bank = payment.outstanding_account_id ?? paymentJournal(db, payment.journal_id, mainCompanyId).accountId;
  } catch (error) {
    return error.message;
  }
  const counterpart = (inbound ? -1 : 1) * net(destinationAccount.id);
  const liquidity = (inbound ? 1 : -1) * net(bank);
  if (counterpart < 0 || Math.abs(liquidity - expected) > 1e-9
    || Math.abs(counterpart - expected) > 1e-9) {
    return 'The journal entry must book this payment amount and direction';
  }
  if ((db.records['account.payment'] ?? []).some((p) => p.id !== payment.id && p.state === 'posted' && p.move_id === entry.id)) {
    return 'The journal entry already records another payment';
  }
  return null;
}

/** Resolve the journal ID used for posting and validating a company's tax return closing entry. */
export function taxReturnClosingJournalId(db, companyId) {
  const comp = read(db, 'res.company', companyId);
  const customJournal = comp?.account_tax_return_journal_id ? read(db, 'account.journal', comp.account_tax_return_journal_id) : null;
  if (customJournal && customJournal.active !== false && customJournal.type === 'general' && (!customJournal.company_id || customJournal.company_id === companyId)) {
    return customJournal.id;
  }
  return journalId(db, 'MISC', companyId) ?? journalId(db, 'MISC');
}

/** Validate a submitted closing against its linked return and the posted ledger. */
export function taxClosingMatchesReturn(db, ret, validateCoverage = false, { checkJournal = validateCoverage } = {}) {
  const ids = ret.closing_move_ids ?? [];
  // The candidate link may not yet be written on a local transition.
  const staged = { ...db, records: { ...db.records, 'account.return': (db.records['account.return'] ?? []).map((r) => r.id === ret.id ? ret : r) } };
  try {
    const companies = returnCompanies(staged, ret);
    if (ids.length !== companies.length || new Set(ids).size !== ids.length) return false;
    let payable = 0;
    for (const companyId of companies) {
      const move = ids.map((id) => read(db, 'account.move', id)).find((m) => (m?.company_id ?? 1) === companyId);
      if (!move || move.tax_return_id !== ret.id || move.state !== 'posted' || move.move_type !== 'entry'
        || move.date !== ret.date_to || move.invoice_date !== ret.date_to) return false;
      if (checkJournal) {
        const expectedJournalId = taxReturnClosingJournalId(staged, companyId);
        if (expectedJournalId && move.journal_id !== expectedJournalId) return false;
      }
      const spec = taxClosingSpec(staged, ret, companyId);
      const currency = findCompanyCurrencyRecord(staged, companyId);
      if (validateCoverage) {
        const open = taxClosingSpec(
          staged,
          { ...ret, state: 'reviewed', closing_advance_snapshot: null, closing_advance_account_id: null, closing_advance_amount: 0 },
          companyId,
        );
        const supplied = move.tax_closing_lines;
        const legacyRefs = [...new Set(open.sourceRefs.map((key) => JSON.stringify(JSON.parse(key).slice(0, 2))))].sort();
        const validLegacy = Array.isArray(supplied) && supplied.every((key) => {
          try { return JSON.parse(key).length === 2; } catch { return false; }
        }) && JSON.stringify(supplied.map(normalizeClosingRef).sort()) === JSON.stringify(legacyRefs);
        if (JSON.stringify(supplied) !== JSON.stringify(open.sourceRefs) && !validLegacy) return false;
        const companyKeys = new Set(companies.map(String));
        if (ret.closing_advance_snapshot != null) {
          if (typeof ret.closing_advance_snapshot !== 'object' || Array.isArray(ret.closing_advance_snapshot)) return false;
          if (Object.keys(ret.closing_advance_snapshot).some((k) => !companyKeys.has(k))) return false;
          const snap = ret.closing_advance_snapshot[String(companyId)];
          if (!snap || (snap.account_id ?? null) !== (open.advanceAccountId ?? null)
            || roundCurrency(Number(snap.amount) || 0, currency) !== open.advanceBalance) {
            return false;
          }
        } else if (open.advanceAccountId != null || open.advanceBalance !== 0) {
          return false;
        }
        if (companyId === (ret.company_id ?? 1)
          && (ret.closing_advance_snapshot != null || ret.closing_advance_account_id != null || Number(ret.closing_advance_amount || 0) !== 0)) {
          if ((ret.closing_advance_account_id ?? null) !== (open.advanceAccountId ?? null)
            || roundCurrency(Number(ret.closing_advance_amount) || 0, currency) !== open.advanceBalance) {
            return false;
          }
        }
      }
      payable = round(payable + spec.payable);
      const expected = spec.lines.map((line) => {
        const net = roundCurrency((line.debit ?? 0) - (line.credit ?? 0), currency);
        return [line.account_id, line.partner_id ?? null, Math.max(0, net), Math.max(0, -net)];
      });
      const actual = (move.line_ids ?? []).map((line) => [line.account_id, line.partner_id ?? null, Number(line.debit) || 0, Number(line.credit) || 0]);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) return false;
    }
    return round(Number(ret.total_amount_to_pay) || 0) === payable;
  } catch {
    return false;
  }
}

/** Construct and post only the validated closing of a reviewed return. */
export function postTaxReturnClosing(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret || ret.state !== 'reviewed') throw new Error('A reviewed tax return is required for closing');
  const specs = returnCompanies(db, ret).map((company) => ({ company, ...taxClosingSpec(db, ret, company) }));
  let next = db;
  const ids = [];
  for (const { company, lines, sourceRefs } of specs) {
    const expectedJournalId = taxReturnClosingJournalId(next, company);
    const journalArg = expectedJournalId ? { journal_id: expectedJournalId } : { journal: 'MISC' };
    const entry = postEntry(next, { ...journalArg, date: ret.date_to, ref: `Tax Closing: ${ret.name}`, lines, company, tax_return_id: ret.id });
    next = { ...entry.db, records: { ...entry.db.records, 'account.move': entry.db.records['account.move'].map((move) =>
      move.id === entry.id ? { ...move, tax_closing_lines: sourceRefs } : move) } };
    ids.push(entry.id);
  }
  const advanceSnapshot = Object.fromEntries(specs.map((s) => [
    String(s.company),
    { account_id: s.advanceAccountId ?? null, amount: s.advanceBalance ?? 0 },
  ]));
  const mainSpec = specs.find((s) => s.company === (ret.company_id ?? 1)) ?? specs[0];
  return {
    db: next,
    ids,
    payable: round(specs.reduce((s, spec) => s + spec.payable, 0)),
    advanceSnapshot,
    mainAdvanceAccountId: mainSpec?.advanceAccountId ?? null,
    mainAdvanceAmount: mainSpec?.advanceBalance ?? 0,
  };
}

export const BUCKETS = (interval = 30) => {
  const length = Number.isSafeInteger(Number(interval)) && Number(interval) > 0 ? Number(interval) : 30;
  return [['current', 'At Date', -Infinity, 0], ...Array.from({ length: 4 }, (_, i) => {
    const from = i * length + 1, to = (i + 1) * length;
    return [`${from}_${to}`, `${from}-${to}`, from, to];
  }), ['older', 'Older', 4 * length + 1, Infinity]];
};

/** Per-tax report row a tax item belongs to: its side and tax, or its tax name when it has no tax. */
export function taxItemKey(l) {
  // Items born from the children of a group tax report under that group, like Odoo's originator group.
  const taxId = l.group_tax_id ?? l.tax_id ?? null;
  return JSON.stringify([l.side, taxId, taxId == null ? (l.tax_name || 'Untagged') : null]);
}

/**
 * Base and tax per tax from the same journal items as the totals, so the rows always add up to them:
 * invoices, POS, expenses and cash-basis releases alike, in company currency; refunds come out negative.
 */
export function taxesByTax(db, period = {}) {
  return taxRowsFromItems(taxItems(db, period), db);
}

/** Group tax items into per-tax rows (side, tax, base, tax amount), sorted by side then name. */
export function taxRowsFromItems(items, db = null) {
  const rows = new Map();
  for (const l of items) {
    const name = (l.group_tax_id != null && l.group_tax_name) || l.tax_name || 'Untagged';
    const key = taxItemKey(l);
    const row = rows.get(key) ?? { side: l.side, tax_id: l.group_tax_id ?? l.tax_id ?? null, name, base: 0, tax: 0 };
    rows.set(key, { ...row, base: round(row.base + taxItemBase(l)), tax: round(row.tax + l.tax) });
  }
  return [...rows.entries()].map(([key, row]) => db && row.tax_id != null && items.some((item) => taxItemKey(item) === key && item.group_tax_id != null)
    ? { ...row, base: deduplicatedTaxBase(db, items, (item) => taxItemKey(item) === key) }
    : row).sort((a, b) => a.side.localeCompare(b.side) || a.name.localeCompare(b.name));
}

/** Resolve originating tax IDs per base tag from an invoice or cash-basis origin's immutable line snapshots. */
function snapshotBaseTagTaxes(move, line, { cashBasis = false } = {}) {
  const invLines = move?.invoice_line_ids ?? [];
  if (!invLines.length) return null;
  const side = ['out_refund', 'in_refund'].includes(move.move_type) ? 'refund' : 'invoice';
  const indices = !cashBasis && Array.isArray(line?.invoice_sources) && line.invoice_sources.length
    ? [...new Set(line.invoice_sources.map((s) => s.index).filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < invLines.length))]
    : invLines.map((_, idx) => idx);
  const tagMap = new Map();
  for (const idx of indices) {
    const invLine = invLines[idx];
    if (!invLine || isSectionOrNote(invLine)) continue;
    for (const t of resolveLineTaxes(invLine)) {
      if (Boolean(t.tax_cash_basis) !== cashBasis || t.tax_id == null) continue;
      for (const tagId of taxBaseTags(t, side, invLine)) {
        if (!tagMap.has(tagId)) tagMap.set(tagId, new Set());
        tagMap.get(tagId).add(Number(t.tax_id));
      }
    }
  }
  return tagMap;
}

/** Resolve which base-grid tag IDs on `line` belong to `selectedTaxes` using posted provenance. */
function matchingBaseGridTagIds(db, moves, move, line, selectedTaxes) {
  const tagIds = line.tax_tag_ids ?? [];
  if (!tagIds.length) return new Set();

  const isRelease = Boolean(line.tax_grid_release && move?.cash_basis_origin_move_id);
  const originMove = isRelease
    ? moves.get(move.cash_basis_origin_move_id)
    : (move?.reversed_entry_id && !(move?.invoice_line_ids?.length) ? moves.get(move.reversed_entry_id) : move);
  const snapshotMap = originMove?.invoice_line_ids?.length
    ? snapshotBaseTagTaxes(originMove, isRelease ? null : line, { cashBasis: isRelease })
    : null;

  let rawTaxIds = Array.isArray(line.tax_ids) && line.tax_ids.length
    ? line.tax_ids
    : null;

  if (!rawTaxIds && snapshotMap) {
    const inferred = new Set();
    for (const tagId of tagIds) {
      for (const taxId of snapshotMap.get(tagId) ?? []) inferred.add(taxId);
    }
    rawTaxIds = [...inferred];
  }
  if (!rawTaxIds && move) {
    const siblingTaxIds = (move.line_ids ?? [])
      .filter((l) => !l.tax_grid_base && l.tax_id != null && (!line.tax_base_line_key || !l.tax_base_line_key || l.tax_base_line_key === line.tax_base_line_key))
      .map((l) => Number(l.tax_id));
    rawTaxIds = [...new Set(siblingTaxIds)];
  }
  if (!rawTaxIds?.length) return new Set();

  const lineTaxes = [...expandTaxIdSet(db, rawTaxIds)];
  if (!lineTaxes.some((id) => selectedTaxes.has(id))) return new Set();
  if (lineTaxes.every((id) => selectedTaxes.has(id))) return new Set(tagIds);

  if (snapshotMap) {
    const allowedLineTaxSet = new Set(lineTaxes);
    return new Set(tagIds.filter((tagId) => {
      const owners = snapshotMap.get(tagId);
      return owners && [...owners].some((id) => allowedLineTaxSet.has(id) && selectedTaxes.has(id));
    }));
  }

  // Multi-tax manual/legacy line without an invoice snapshot: attribute tags across the line's taxes.
  const currentOwners = new Map();
  for (const id of lineTaxes) {
    const tax = read(db, 'account.tax', id);
    for (const row of [...(tax?.invoice_repartition_line_ids ?? []), ...(tax?.refund_repartition_line_ids ?? [])]) {
      if (row.repartition_type !== 'base') continue;
      for (const tagId of row.tag_ids ?? []) {
        if (!currentOwners.has(tagId)) currentOwners.set(tagId, []);
        currentOwners.get(tagId).push(id);
      }
    }
  }
  return new Set(tagIds.filter((tagId) => {
    const owners = currentOwners.get(tagId);
    return owners ? owners.some((id) => selectedTaxes.has(id)) : true;
  }));
}

/** Tax-grid contributions for a journal item under `taxesByGrid`'s side-specific sign and eligibility rules. */
export function taxGridLineContributions(db, moves, move, line, selectedTaxes = null, { adjustments = false, adjustmentInScope = null } = {}) {
  if (line.display_type === 'cogs' || line.is_closing || line.is_tax_closing || line.is_tax_payment) return [];
  if (selectedTaxes) {
    if (line.tax_id != null) {
      if (!selectedTaxes.has(Number(line.tax_id))) return [];
    } else if (!line.tax_grid_base && !(adjustments && !line.tax_name && adjustmentInScope?.(move))) {
      return [];
    }
  }
  const side = line.tax_side || (['out_invoice', 'out_refund'].includes(move?.move_type) ? 'sale' : ['in_invoice', 'in_refund'].includes(move?.move_type) ? 'purchase' : null);
  // Only callers that read an Adjustment column (VAT201) take untaxed manual items' grids.
  const isAdjustment = adjustments && !line.tax_grid_base && !line.tax_name;
  if (!side && !isAdjustment) return [];
  const allowedBaseTags = selectedTaxes && line.tax_grid_base && line.tax_id == null
    ? matchingBaseGridTagIds(db, moves, move, line, selectedTaxes)
    : null;
  if (allowedBaseTags && !allowedBaseTags.size) return [];
  const balance = (Number(line.debit) || 0) - (Number(line.credit) || 0);
  const value = side === 'sale' ? -balance : balance;
  const isLegacyRelease = Boolean(line.tax_grid_release && move?.cash_basis_origin_move_id && isLegacyCashBasisRelease(move));
  const entries = [];
  for (const id of new Set(line.tax_tag_ids ?? [])) {
    if (allowedBaseTags && !allowedBaseTags.has(id)) continue;
    const tag = read(db, 'account.account.tag', id);
    if (!tag) continue;
    let base = 0;
    let tax = 0;
    // Untaxed manual items carry adjustment grids (e.g. VAT201's Adjustment column) as a raw debit-positive balance.
    if (isAdjustment) {
      entries.push({ id, name: tag.name, base, tax, adjustment: balance });
      continue;
    }
    if (line.tax_grid_base) {
      base = line.tax_grid_release ? (Number(line.tax_base) || 0) : value;
    } else if (line.tax_name && !line.tax_zero && line.tax_side) {
      tax = value;
      if (isLegacyRelease) base = Number(line.tax_base) || 0;
    }
    entries.push({ id, name: tag.name, base, tax });
  }
  return entries;
}

/** Per-line tax grid contributions of the period's journal items: { line, move, id, name, base, tax }. */
export function taxGridItems(db, period = {}, { adjustments = false } = {}) {
  const moves = new Map((db.records['account.move'] ?? []).map((m) => [m.id, m]));
  const selectedTaxes = selectedTaxIdSet(db, period);
  const taxPeriod = taxPeriodWithDrafts(period);
  const items = period.tax_unit_id
    ? returnCompanies(db, period).flatMap((company_id) => journalItems(db, { ...taxPeriod, tax_unit_id: null, company_id }))
    : journalItems(db, taxPeriod);
  // Like taxless items in taxItems, adjustments follow their move's fiscal position; an explicit tax selection excludes them.
  const fpScope = adjustments && selectedTaxes ? fiscalPositionScope(db, period) : null;
  const explicitTaxes = normalizeTaxIds(period?.taxIds).length > 0;
  const adjustmentInScope = (move) => !explicitTaxes && Boolean(fpScope?.active) && fpScope.moveAllowed(move);
  return items.flatMap((line) => {
    const move = moves.get(line.move_id);
    return taxGridLineContributions(db, moves, move, line, selectedTaxes, { adjustments, adjustmentInScope }).map((c) => ({ line, move, ...c }));
  });
}

/** Tax grid amounts from tags on posted journal items. */
export function taxesByGrid(db, period = {}) {
  const rows = new Map();
  for (const { id, name, base, tax } of taxGridItems(db, period)) {
    const row = rows.get(id) ?? { id, name, base: 0, tax: 0 };
    if (base) row.base = round(row.base + base);
    if (tax) row.tax = round(row.tax + tax);
    rows.set(id, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
}

/** Open installments in company currency, using the schedule recorded when the document was posted. */
export function openInstallments(db, m, kind, at, { includeBlocked = true } = {}) {
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, m.company_id));
  const payments = m.payments ?? [];
  const accountType = kind === 'receivable' ? 'asset_receivable' : 'liability_payable';
  const items = (m.line_ids ?? [])
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => read(db, 'account.account', l.account_id)?.account_type === accountType);
  const counterpart = items.reduce((sum, { l }) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
  const currency = documentCurrency(db, m);
  const booked = Math.abs(counterpart) || roundCurrency((Number(m.amount_total) || 0) / invoiceCurrencyRate(db, { ...m, currency_id: currency?.id ?? m.currency_id }), companyCurrencyRecord(db, m.company_id)) || Number(m.amount_total) || 0;
  const active = payments.filter((p) => !p.reversed).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const legacy = Math.max(0, (Number(m.amount_paid) || 0) - active);
  const legacyPaid = m.payment_date && m.payment_date <= at ? companyRound(booked * legacy / (Number(m.amount_total) || 1)) : 0;
  const allocations = settlementCompanyAllocations(db, m).filter(({ row: p }) => applicationActiveAt(db, p, m, at));
  let dues = items.map(({ l, index }) => ({
    index,
    date: l.date_maturity ?? m.invoice_date_due ?? m.invoice_date,
    total: Math.abs((Number(l.debit) || 0) - (Number(l.credit) || 0)),
    blocked: l.blocked,
  }));
  if (!items.length) {
    const term = read(db, 'account.payment.term', m.invoice_payment_term_id);
    const docDues = term?.line_ids?.length ? installments(term, m.amount_total, m.invoice_date, documentCurrency(db, m)) : [{ date: m.invoice_date_due ?? m.invoice_date, amount: m.amount_total }];
    let assigned = 0;
    dues = docDues.map((d, i) => {
      const total = i === docDues.length - 1 ? companyRound(booked - assigned) : companyRound(booked * d.amount / (Number(m.amount_total) || 1));
      assigned = companyRound(assigned + total);
      return { index: i, date: d.date, total, blocked: d.blocked };
    });
  }
  const dueIndices = new Set(dues.map((d) => d.index));
  const lineIndexByPayMove = new Map(payments.filter((p) => !p.reversed && !p.discount && Number.isInteger(p.line_index)).map((p) => [p.move_id, p.line_index]));
  const targeted = new Map();
  let untargetedAlloc = 0;
  for (const { row, value } of allocations) {
    const targetIndex = Number.isInteger(row.line_index) ? row.line_index : (row.discount ? lineIndexByPayMove.get(row.payment_move_id) : null);
    if (Number.isInteger(targetIndex) && dueIndices.has(targetIndex)) {
      targeted.set(targetIndex, companyRound((targeted.get(targetIndex) ?? 0) + value));
    } else {
      untargetedAlloc = companyRound(untargetedAlloc + value);
    }
  }
  const { remaining } = distributeInstallmentSettlements(dues, targeted, companyRound(legacyPaid + untargetedAlloc), { roundAmount: companyRound });
  return dues
    .sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')) || a.index - b.index)
    .map((due) => ({ date: due.date, amount: companyRound(remaining.get(due.index) ?? 0), blocked: due.blocked }))
    .filter((due) => due.amount > 0 && (includeBlocked || !due.blocked));
}

/** Add the open installments of posted invoices and refunds. */
function ageDocumentInstallments(db, kind, at, moves, add, includeDraft = false) {
  const types = kind === 'receivable' ? ['out_invoice', 'out_refund'] : ['in_invoice', 'in_refund'];
  for (const m of moves.filter((x) => (x.state === 'posted' || (includeDraft && x.state === 'draft')) && types.includes(x.move_type) && (x.date ?? x.invoice_date) <= at)) {
    for (const due of openInstallments(db, m, kind, at)) add(m.partner_id, due.date, (m.move_type.endsWith('refund') ? -1 : 1) * due.amount, m);
  }
}

/** Add each payment's unallocated portion until it is applied or reversed. */
function ageUnappliedCredits(db, kind, at, moves, add, companyId, concerns = () => true) {
  for (const payment of search(db, 'account.payment')) {
    if (!concerns(payment.partner_id)) continue;
    if (companyId != null && (payment.company_id ?? 1) !== companyId) continue;
    if (!payment.move_id || !['posted', 'reversed', 'rejected'].includes(payment.state) || payment.date > at) continue;
    if (payment.partner_type !== (kind === 'receivable' ? 'customer' : 'supplier')) continue;
    const sign = (kind === 'receivable' ? payment.payment_type === 'inbound' : payment.payment_type === 'outbound') ? -1 : 1;
    const reversal = moves.find((m) => m.state === 'posted' && m.reversed_entry_id === payment.move_id && m.move_type === 'entry');
    if (reversal && (reversal.date ?? reversal.invoice_date) <= at) continue;
    const entry = read(db, 'account.move', payment.move_id);
    if (!entry || entry.state !== 'posted') continue;
    const accountType = kind === 'receivable' ? 'asset_receivable' : 'liability_payable';
    const bookedCredit = (entry?.line_ids ?? []).filter((l) => l.partner_id === payment.partner_id && read(db, 'account.account', l.account_id)?.account_type === accountType)
      .reduce((sum, l) => sum + (kind === 'receivable' ? 1 : -1) * ((Number(l.credit) || 0) - (Number(l.debit) || 0)), 0);
    const applied = moves.reduce((sum, m) => {
      return sum + (m.payments ?? []).filter((p) => p.move_id === payment.move_id && applicationActiveAt(db, p, m, at)).reduce((n, p) => n + appliedValue(db, m, p), 0);
    }, 0);
    const remaining = round(Math.abs(bookedCredit) - applied);
    if (remaining > 0) add(payment.partner_id, payment.date, sign * remaining, entry, entry);
  }
}

/** Include other posted receivable/payable journal lines, with matching effective at the cutoff. */
function ageOtherEntries(db, kind, at, moves, add, includeDraft = false) {
  // Settlement entries and their reversals are already reflected by document/payment residuals.
  const paymentMoves = new Set(search(db, 'account.payment').map((payment) => payment.move_id).filter(Boolean));
  for (const move of moves) for (const application of move.payments ?? []) {
    for (const id of [application.move_id, application.payment_fx_move_id, application.cash_basis_move_id]) if (id) paymentMoves.add(id);
  }
  for (const matching of db.records['account.partial.reconcile'] ?? []) if (matching.exchange_move_id) paymentMoves.add(matching.exchange_move_id);
  for (const move of moves) if (paymentMoves.has(move.reversed_entry_id)) paymentMoves.add(move.id);
  const matchings = indexGlMatchings(db);
  const accountType = kind === 'receivable' ? 'asset_receivable' : 'liability_payable';
  const sign = kind === 'receivable' ? 1 : -1;
  for (const move of moves) {
    if ((move.state !== 'posted' && !(includeDraft && move.state === 'draft')) || move.move_type !== 'entry' || paymentMoves.has(move.id)) continue;
    const moveDate = move.date ?? move.invoice_date;
    if (!moveDate || moveDate > at) continue;
    (move.line_ids ?? []).forEach((line, index) => {
      const date = line.date ?? moveDate;
      if (date > at || read(db, 'account.account', line.account_id)?.account_type !== accountType) return;
      const balance = (Number(line.debit) || 0) - (Number(line.credit) || 0);
      const matched = (matchings.byLine.get(lineKey(move.id, index)) ?? []).reduce((sum, link) => {
        const otherId = link.debit_move_id === move.id ? link.credit_move_id : link.debit_move_id;
        const other = read(db, 'account.move', otherId);
        if (!other || other.state !== 'posted' || other.move_type !== 'entry') return sum;
        const otherIndex = link.debit_move_id === move.id ? link.credit_line_index : link.debit_line_index;
        const otherDate = other?.line_ids?.[otherIndex]?.date ?? other?.date ?? other?.invoice_date;
        return otherDate && otherDate <= at && (!link.date || link.date <= at) ? sum + Number(link.amount) : sum;
      }, 0);
      const remaining = Math.max(0, round(Math.abs(balance) - matched));
      if (remaining) add(line.partner_id ?? move.partner_id ?? null, line.date_maturity ?? date, sign * Math.sign(balance) * remaining, move);
    });
  }
}

/** Use the requested reporting cutoff, defaulting to today. */
export const agedReportDate = (end, now = today()) => {
  const date = end || now;
  if (!validDate(date)) throw new Error('Enter a valid As of Date');
  return date;
};

/** Validate an As of Date edit against the last valid date, keeping it and returning an inline error when empty or invalid. */
export function resolveAgedAsOfDate(input, lastValidDate) {
  if (validDate(input)) return { input, date: input, error: '' };
  if (!validDate(lastValidDate)) throw new Error('Enter a valid As of Date');
  const raw = input == null ? '' : String(input);
  return {
    input: raw,
    date: lastValidDate,
    error: raw.trim() === '' ? 'As of Date is required' : 'Enter a valid As of Date',
  };
}

/** Aged receivable/payable per partner, bucketed by days past due. */
export function agedBalance(db, kind = 'receivable', at = today(), companyId = null, { aging_interval = 30, aging_based_on = 'base_on_maturity_date', reviewMode } = {}) {
  if (!validDate(at)) throw new Error('Enter a valid As of Date');
  const buckets = BUCKETS(aging_interval);
  const rows = new Map();
  const add = (partner, date, amount, document = null, source = document) => {
    const sourceAmount = amount;
    amount = reportingBookedAmount(db, source, amount);
    const ageDate = aging_based_on === 'base_on_invoice_date' ? (document?.invoice_date ?? date) : date;
    const days = Math.floor((new Date(at) - new Date(ageDate)) / 864e5);
    const bucket = buckets.find(([, , from, to]) => days >= from && days <= to)[0];
    const row = rows.get(partner) ?? { partner_id: partner, total: 0, invoices: [], ...Object.fromEntries(buckets.map(([k]) => [k, 0])) };
    row[bucket] = round(row[bucket] + amount);
    row.total = round(row.total + amount);
    if (document) {
      let detail = row.invoices.find((item) => item.move_id === document.id);
      if (!detail) {
        const accountType = kind === 'receivable' ? 'asset_receivable' : 'liability_payable';
        const counterpart = (document.line_ids ?? []).find((line) => read(db, 'account.account', line.account_id)?.account_type === accountType);
        detail = { move_id: document.id, name: document.name, invoice_date: document.invoice_date ?? null, date: document.date ?? date ?? null, account_id: counterpart?.account_id ?? null, currency_id: counterpart?.currency_id ?? null, expected_date: counterpart?.date_maturity ?? document.invoice_date_due ?? date ?? null, amount_currency: null, total: 0, ...Object.fromEntries(buckets.map(([k]) => [k, 0])) };
        row.invoices.push(detail);
      }
      detail[bucket] = round(detail[bucket] + amount);
      detail.total = round(detail.total + amount);
      const accountLine = (document.line_ids ?? []).find((line) => line.account_id === detail.account_id);
      const booked = Math.abs((Number(accountLine?.debit) || 0) - (Number(accountLine?.credit) || 0));
      if (booked && accountLine?.amount_currency != null) {
        const txCurrency = detail.currency_id ? read(db, 'res.currency', detail.currency_id) : null;
        detail.amount_currency = roundCurrency((detail.amount_currency ?? 0) + sourceAmount * Math.abs(Number(accountLine.amount_currency)) / booked, txCurrency);
      }
    }
    rows.set(partner, row);
  };
  const moves = search(db, 'account.move').filter((m) => companyId == null || (m.company_id ?? 1) === companyId);
  ageDocumentInstallments(db, kind, at, moves, add, reviewMode === 'all');
  ageUnappliedCredits(db, kind, at, moves, add, companyId);
  ageOtherEntries(db, kind, at, moves, add, reviewMode === 'all');
  return { buckets: buckets.map(([k, label]) => [k, label]), rows: [...rows.values()].sort((a, b) => b.total - a.total) };
}

function lastMonths(at, count = 13) {
  const [year, month] = at.slice(0, 7).split('-').map(Number);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(year, month - count + i, 1)).toISOString().slice(0, 7));
}

/**
 * One summary card per journal, as on the accounting dashboard: documents to validate, unpaid, late and
 * 13-month totals for sales/purchase journals; balance, outstanding payments, misc operations and lines
 * to reconcile for bank/cash journals.
 */
export function journalCards(db, at = today()) {
  const moves = search(db, 'account.move');
  const journals = search(db, 'account.journal');
  const generalJournalIds = new Set(journals.filter((jr) => jr.type === 'general').map((jr) => jr.id));
  const companyByMove = new Map(moves.map((m) => [m.id, m.company_id]));
  const postedPaymentsByMove = new Map(
    search(db, 'account.payment')
      .filter((p) => p.state === 'posted' && p.move_id)
      .map((p) => [p.move_id, p]),
  );
  const visibleCompanyIds = search(db, 'res.company').map((c) => c.id);
  const items = journalItems(db);
  const itemBalances = (lines) => lines.map((l) => ({
    company_id: l.company_id ?? companyByMove.get(l.move_id),
    balance: (Number(l.debit) || 0) - (Number(l.credit) || 0),
  }));
  const months = journals.some((j) => j.show_on_dashboard !== false && ['sale', 'purchase'].includes(j.type) && !j.disable_dashboard_graph)
    ? lastMonths(at)
    : [];
  // Draft invoices count against the journal explicitly configured for their company.
  const draftJournal = (m) => (m.move_type === 'entry' ? null : resolveDocumentJournal(db, m)?.id ?? null);
  const cardOf = (j) => {
    const own = moves.filter((m) => m.journal_id === j.id || (m.state === 'draft' && !m.journal_id && draftJournal(m) === j.id));
    if (['sale', 'purchase'].includes(j.type)) {
      const documents = own.filter((m) => m.move_type === (j.type === 'sale' ? 'out_invoice' : 'in_invoice'));
      const drafts = documents.filter((m) => m.state === 'draft');
      const posted = documents.filter((m) => m.state === 'posted');
      const unpaid = posted.filter((m) => m.amount_residual > 0);
      const late = unpaid.filter((m) => m.invoice_date_due < at);
      const monthlyTotals = j.disable_dashboard_graph
        ? []
        : months.map((month) => ({
            month,
            total: companySum(db, posted.filter((m) => (m.invoice_date ?? m.date ?? '').startsWith(month)), 'amount_total', at),
          }));
      return {
        journal: j,
        kind: j.type,
        entries: own.filter((m) => m.state === 'posted').length,
        postedDocuments: posted.length,
        draft: drafts.length,
        draftAmount: companySum(db, drafts, 'amount_total', at),
        unpaid: unpaid.length,
        unpaidAmount: companySum(db, unpaid, 'amount_residual', at),
        unratedCount: unratedCount(db, [...drafts, ...posted], at),
        late: late.length,
        lateAmount: companySum(db, late, 'amount_residual', at),
        monthlyTotals,
      };
    }
    if (isLiquidityJournal(j)) {
      const defaultItems = j.default_account_id ? items.filter((l) => l.account_id === j.default_account_id) : [];
      const balances = itemBalances(defaultItems);
      const balance = companySum(db, balances, 'balance', at);
      const miscItems = defaultItems.filter((l) => generalJournalIds.has(l.journal_id));
      const miscBalances = itemBalances(miscItems);
      const miscCount = miscItems.length;
      const miscBalance = companySum(db, miscBalances, 'balance', at);
      const toCheck = isStatementJournal(j) ? search(db, 'account.bank.statement.line').filter((l) => l.state === 'to_check' && l.journal_id === j.id) : [];
      const open = toCheck.map((line) => ({ company_id: line.company_id, balance: (line.amount < 0 ? -1 : 1) * (line.open_amount ?? bookedStatementAmount(db, line)) }));
      const outstandingByCompany = new Map();
      const outstandingIdsFor = (companyId) => {
        if (!outstandingByCompany.has(companyId)) {
          outstandingByCompany.set(
            companyId,
            [...new Set([true, false].map((inbound) => outstandingAccount(db, j, companyId, inbound)).filter(Boolean))],
          );
        }
        return outstandingByCompany.get(companyId);
      };
      const outstandingItems = isStatementJournal(j)
        ? items.filter((l) => {
            if (l.journal_id !== j.id || l.reconciled === true) return false;
            const payment = postedPaymentsByMove.get(l.move_id);
            if (!payment || isPaymentMatched(db, payment)) return false;
            const paymentCompany = payment.company_id ?? l.company_id ?? 1;
            return outstandingIdsFor(paymentCompany).includes(l.account_id);
          })
        : [];
      const companyIds = j.company_id ? [j.company_id] : visibleCompanyIds;
      const hasOutstandingAccounts = isStatementJournal(j) && (
        outstandingItems.length > 0
        || companyIds.some((cid) => outstandingIdsFor(cid).length > 0)
      );
      const outstandingBalances = itemBalances(outstandingItems);
      const onlineAccount = isStatementJournal(j) ? onlineAccountForJournal(db, j.id) : null;
      const onlineLink = onlineAccount?.link_id ? read(db, 'account.online.link', onlineAccount.link_id) : null;
      const hasPosted = own.some((m) => m.state === 'posted') || defaultItems.length > 0 || outstandingItems.length > 0;
      return {
        journal: j,
        kind: j.type,
        balance,
        hasPosted,
        unratedCount: unratedCount(db, [...balances, ...open, ...outstandingBalances, ...miscBalances], at),
        toReconcile: toCheck.length,
        toReconcileAmount: companySum(db, open, 'balance', at),
        hasOutstandingAccounts,
        outstandingCount: outstandingItems.length,
        outstandingBalance: companySum(db, outstandingBalances, 'balance', at),
        miscCount,
        miscBalance,
        onlineSync: onlineLink ? {
          linkId: onlineLink.id,
          accountId: onlineAccount.id,
          state: onlineLink.state,
          lastRefresh: onlineLink.last_refresh ?? null,
          errorMessage: onlineLink.error_message || null,
          balance: onlineAccount.balance ?? null,
          cursor: onlineAccount.last_sync_cursor ?? null,
        } : null,
      };
    }
    return { journal: j, kind: 'general', entries: own.filter((m) => m.state === 'posted').length, draft: own.filter((m) => m.state === 'draft').length };
  };
  // One misconfigured journal must not hide the others: its card carries the configuration error to show.
  return journals.filter((j) => j.show_on_dashboard !== false).map((j) => {
    try {
      return cardOf(j);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { journal: j, kind: 'error', error: error.message };
    }
  });
}

export function followUpSummary(invoices) {
  const byCurrency = new Map();
  for (const invoice of invoices) {
    const currency = invoice.followup_currency;
    if (!currency) throw new Error('Configure an invoice currency before preparing follow-ups');
    const previous = byCurrency.get(currency.id) ?? { currency, amount: 0 };
    byCurrency.set(currency.id, { currency, amount: roundCurrency(previous.amount + invoice.amount_residual, currency) });
  }
  const totals = [...byCurrency.values()];
  return { totals, total: totals.length === 1 ? totals[0].amount : null };
}

export function classifyDue(dueDate, at = today(), beforeCutoff = null) {
  if (!dueDate) return null;
  if (dueDate < at) return 'overdue';
  if (beforeCutoff && dueDate <= beforeCutoff) return 'upcoming';
  return null;
}

function buildPartnerReceivable(db, partnerId, moves, partnerCredits, cId, compCurr, at, upcoming = false) {
  if (!moves || moves.length === 0) {
    return { total_due: 0, total_overdue: 0, lines: [], invoices: [], due: [], overdue: [] };
  }
  const lines = [];
  const invoices = [];
  for (const m of moves) {
    const hasReceivableLines = (m.line_ids ?? []).some((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable');
    if (!hasReceivableLines) {
      const res = models['account.move'].fields.amount_residual.compute(m, db);
      if (!(res > 0)) {
        continue;
      }
      const compResidual = moveToCompany(db, { ...m, company_id: cId }, res);
      const rawDues = openInstallments(db, m, 'receivable', at, { includeBlocked: true });
      const duesTotal = rawDues.reduce((s, d) => s + d.amount, 0);
      let dues = [];
      if (rawDues.length && duesTotal > compResidual) {
        let toDeduct = roundCurrency(duesTotal - compResidual, compCurr);
        for (const due of rawDues) {
          if (toDeduct > 0) {
            const deduct = Math.min(due.amount, toDeduct);
            const newAmt = roundCurrency(due.amount - deduct, compCurr);
            toDeduct = roundCurrency(toDeduct - deduct, compCurr);
            if (newAmt > 0) dues.push({ ...due, amount: newAmt });
          } else {
            dues.push(due);
          }
        }
      } else if (rawDues.length) {
        dues = rawDues;
      } else {
        dues = [{ date: m.invoice_date_due ?? m.invoice_date ?? m.date, amount: compResidual, blocked: false }];
      }
      for (const due of dues) {
        const isOverdue = !due.blocked && classifyDue(due.date, at) === 'overdue';
        lines.push({
          move_id: m.id,
          invoice_date: m.invoice_date ?? m.date,
          due_date: due.date,
          number: m.name,
          reference: m.ref ?? '',
          residual_amount: roundCurrency(due.amount, compCurr),
          is_credit: false,
          is_overdue: isOverdue,
          move: m,
        });
      }
    } else {
      const dues = openInstallments(db, m, 'receivable', at, { includeBlocked: true });
      for (const due of dues) {
        const isOverdue = !due.blocked && classifyDue(due.date, at) === 'overdue';
        lines.push({
          move_id: m.id,
          invoice_date: m.invoice_date ?? m.date,
          due_date: due.date,
          number: m.name,
          reference: m.ref ?? '',
          residual_amount: roundCurrency(due.amount, compCurr),
          is_credit: false,
          is_overdue: isOverdue,
          move: m,
        });
      }
    }

    const moveLines = lines.filter((line) => line.move_id === m.id);
    const openCompanyAmount = moveLines.reduce((sum, line) => sum + line.residual_amount, 0);
    if (openCompanyAmount > 0) {
      const currency = documentCurrency(db, m);
      const booked = (m.line_ids ?? []).filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable').reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
      const bookedAmount = Math.abs(booked) || moveToCompany(db, { ...m, company_id: cId, currency_id: currency.id }, Number(m.amount_total) || 0) || Number(m.amount_total) || 1;
      const residual = roundCurrency(openCompanyAmount * (Number(m.amount_total) || 0) / bookedAmount, currency);
      const late = moveLines.filter((line) => line.is_overdue).reduce((sum, line) => sum + line.residual_amount, 0);
      const overdueAmount = roundCurrency(late * (Number(m.amount_total) || 0) / bookedAmount, currency);
      invoices.push({ ...m, amount_residual: residual, followup_currency: currency, overdue: overdueAmount > 0, overdueAmount });
    }
  }

  const creditList = partnerCredits instanceof Map ? [...partnerCredits.values()] : (partnerCredits ?? []);
  const creditRows = creditList.map(({ document, date, amount }) => {
    const isRefund = document.move_type === 'out_refund';
    const docCurr = documentCurrency(db, document) ?? compCurr;
    const currency = isRefund ? docCurr : compCurr;
    let residual;
    if (isRefund) {
      const booked = (document.line_ids ?? []).filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable').reduce((sum, l) => sum + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
      const bookedAmount = Math.abs(booked) || moveToCompany(db, { ...document, company_id: cId, currency_id: docCurr.id }, Number(document.amount_total) || 0) || Number(document.amount_total) || 1;
      residual = roundCurrency(amount * (Number(document.amount_total) || 0) / bookedAmount, docCurr);
    } else {
      residual = roundCurrency(amount, compCurr);
    }
    const compAmount = roundCurrency(amount, compCurr);
    return {
      ...document,
      invoice_date: document.invoice_date ?? document.date ?? '',
      invoice_date_due: document.invoice_date_due ?? date,
      amount_residual: residual,
      followup_currency: currency,
      overdue: false,
      overdueAmount: 0,
      companyAmount: compAmount,
    };
  });

  for (const credit of creditRows) {
    lines.push({
      move_id: credit.id,
      invoice_date: credit.invoice_date,
      due_date: credit.invoice_date_due,
      number: credit.name,
      reference: credit.ref ?? '',
      residual_amount: credit.companyAmount,
      is_credit: true,
      is_overdue: false,
      move: credit,
    });
  }

  invoices.push(...creditRows);
  lines.sort((a, b) => String(a.due_date ?? '').localeCompare(String(b.due_date ?? '')) || String(a.number ?? '').localeCompare(String(b.number ?? '')));
  const total_due = roundCurrency(Math.max(0, lines.reduce((s, l) => s + l.residual_amount, 0)), compCurr);
  const total_overdue = roundCurrency(Math.max(0, lines.filter((l) => l.is_overdue || l.is_credit).reduce((s, l) => s + l.residual_amount, 0)), compCurr);
  return {
    total_due,
    total_overdue,
    lines,
    invoices,
    due: followUpSummary(invoices).totals,
    overdue: upcoming || total_overdue === 0 ? [] : followUpSummary([...invoices.filter((m) => m.overdue).map((m) => ({ ...m, amount_residual: m.overdueAmount })), ...creditRows]).totals,
  };
}

export function companyReceivableLines(db, companyId = 1, at = today(), { upcoming = false } = {}) {
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  const compCurr = companyCurrencyRecord(db, cId);
  const scopeMoves = search(db, 'account.move').filter((m) => (m.company_id ?? 1) === cId);

  const movesByPartner = new Map();
  for (const m of scopeMoves) {
    if (m.active !== false && m.state === 'posted' && m.move_type === 'out_invoice' && !m.exclude_from_followup && (!m.invoice_date || m.invoice_date <= at)) {
      let list = movesByPartner.get(m.partner_id);
      if (!list) {
        list = [];
        movesByPartner.set(m.partner_id, list);
      }
      list.push(m);
    }
  }

  const creditsByPartner = new Map();
  const addCredit = (partner, date, amount, document) => {
    if (!(amount < 0) || !document || document.exclude_from_followup || (document.company_id ?? 1) !== cId) return;
    let partnerCredits = creditsByPartner.get(partner);
    if (!partnerCredits) {
      partnerCredits = new Map();
      creditsByPartner.set(partner, partnerCredits);
    }
    const previous = partnerCredits.get(document.id) ?? { document, date, amount: 0 };
    previous.amount += amount;
    partnerCredits.set(document.id, previous);
  };
  ageDocumentInstallments(db, 'receivable', at, scopeMoves, addCredit);
  ageUnappliedCredits(db, 'receivable', at, scopeMoves, addCredit, cId);

  const result = new Map();
  for (const [partnerId, moves] of movesByPartner.entries()) {
    const credits = creditsByPartner.get(partnerId);
    result.set(partnerId, buildPartnerReceivable(db, partnerId, moves, credits, cId, compCurr, at, upcoming));
  }
  return result;
}

export function partnerReceivableLines(db, partnerId, companyId = 1, at = today(), { upcoming = false } = {}) {
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  const byPartner = companyReceivableLines(db, cId, at, { upcoming });
  return byPartner.get(partnerId) ?? { total_due: 0, total_overdue: 0, lines: [], invoices: [], due: [], overdue: [] };
}

export function partnerTotalDue(db, partnerId, companyId = null, at = today()) {
  if (!partnerId || !db) return 0;
  if (companyId == null) {
    const companies = db.records?.['res.company'] ?? [{ id: 1 }];
    return roundCurrency(companies.reduce((sum, c) => sum + partnerReceivableLines(db, partnerId, c.id, at).total_due, 0), companyCurrencyRecord(db, 1));
  }
  return partnerReceivableLines(db, partnerId, companyId, at).total_due;
}

export function partnerTotalOverdue(db, partnerId, companyId = null, at = today()) {
  if (!partnerId || !db) return 0;
  if (companyId == null) {
    const companies = db.records?.['res.company'] ?? [{ id: 1 }];
    return roundCurrency(companies.reduce((sum, c) => sum + partnerReceivableLines(db, partnerId, c.id, at).total_overdue, 0), companyCurrencyRecord(db, 1));
  }
  return partnerReceivableLines(db, partnerId, companyId, at).total_overdue;
}


/**
 * Derive the signed day offset (`delay`) from non-negative `display_delay`
 * and `reminder_timing` (`'before'` -> negative, `'after'` -> positive, `0` -> `0`).
 */
export function followUpSignedDelay(displayDelay, reminderTiming = 'after') {
  const days = Math.max(0, Math.trunc(Number(displayDelay) || 0));
  if (days === 0) return 0;
  return reminderTiming === 'before' ? -days : days;
}

/**
 * Compute the Odoo display name (`"<display_delay> days <before|after>"`) for a follow-up level.
 */
export function followUpLevelName(level) {
  if (!level) return '';
  const hasDisplayDelay = level.display_delay != null && level.display_delay !== '';
  const days = Math.max(0, Math.trunc(hasDisplayDelay ? Number(level.display_delay) : Math.abs(Number(level.delay) || 0)));
  const timing = level.reminder_timing === 'before' || (!level.reminder_timing && Number(level.delay) < 0)
    ? 'before'
    : 'after';
  return `${days} days ${timing}`;
}

export function levelChannels(level) {
  if (!level) return [];
  const channels = [];
  if (level.send_email) channels.push('email');
  if (level.send_sms) channels.push('sms');
  if (level.print_letter || (!level.send_email && !level.send_sms && level.channel === 'letter')) channels.push('letter');
  if (!channels.length && level.channel && !['email', 'sms', 'letter'].includes(level.channel)) channels.push(level.channel);
  return channels;
}

export function levelChannel(level) { return levelChannels(level)[0] ?? null; }

export const FOLLOWUP_TEMPLATE_SPECS = [
  {
    code: 'followup_kind_reminder',
    name: 'Kind Reminder',
    model: 'res.partner',
    display_delay: 7,
    reminder_timing: 'after',
    subject: 'Payment reminder for {{ object.name }}',
    subject_ar: 'تذكير بالدفع لـ {{ object.name }}',
    body: [
      'Dear {{ object.name }},',
      '',
      'This is a gentle reminder that the balance listed below has passed its due date. If you have already arranged payment, please disregard this message; otherwise, we kindly ask you to settle the open amount at your convenience.',
    ].join('\n'),
    body_ar: [
      'عزيزي {{ object.name }}،',
      '',
      'هذا تذكير لطيف بأن الرصيد الموضح أدناه قد تجاوز تاريخ استحقاقه. إذا كنتم قد رتبتم السداد بالفعل، يرجى تجاهل هذه الرسالة؛ وإلا نرجو التكرم بسداد المبلغ المفتوح في أقرب وقت مناسب لكم.',
    ].join('\n'),
  },
  {
    code: 'followup_second_reminder',
    name: 'Second Reminder',
    model: 'res.partner',
    display_delay: 15,
    reminder_timing: 'after',
    subject: 'Second payment reminder for {{ object.name }}',
    subject_ar: 'تذكير ثانٍ بالدفع لـ {{ object.name }}',
    body: [
      'Dear {{ object.name }},',
      '',
      'Our records indicate that the overdue balance listed below remains unpaid. Please review the open invoices and remit payment promptly, or reach out if anything needs clarification.',
    ].join('\n'),
    body_ar: [
      'عزيزي {{ object.name }}،',
      '',
      'تشير سجلاتنا إلى أن الرصيد المتأخر الموضح أدناه لم يتم سداده بعد. يرجى مراجعة الفواتير المفتوحة وسداد المبلغ في أسرع وقت، أو التواصل معنا إذا كان هناك أي استفسار.',
    ].join('\n'),
  },
  {
    code: 'followup_last_reminder',
    name: 'Last Reminder',
    model: 'res.partner',
    display_delay: 30,
    reminder_timing: 'after',
    subject: 'Final payment reminder for {{ object.name }}',
    subject_ar: 'التذكير الأخير بالدفع لـ {{ object.name }}',
    body: [
      'Dear {{ object.name }},',
      '',
      'Despite our previous notices, the overdue balance below is still outstanding. Please arrange immediate payment or contact our accounting team so we can resolve this account.',
    ].join('\n'),
    body_ar: [
      'عزيزي {{ object.name }}،',
      '',
      'على الرغم من إشعاراتنا السابقة، لا يزال الرصيد المتأخر أدناه مستحقاً. يرجى ترتيب السداد الفوري أو التواصل مع فريق المحاسبة لدينا لتسوية هذا الحساب.',
    ].join('\n'),
  },
];

const LEGACY_DEFAULT_FOLLOWUP_SPECS = [
  { delay: 15, message: 'Friendly reminder: please settle the amount below.' },
  { delay: 30, message: 'Your account is overdue; please pay within 7 days.' },
];

const ensureModelSeq = (db, model) => {
  const existing = db.records?.[model] ?? [];
  const maxId = Math.max(db.seq?.[model] ?? 0, 0, ...existing.map((r) => Number(r?.id) || 0));
  return maxId > (db.seq?.[model] ?? 0) ? { ...(db.seq ?? {}), [model]: maxId } : (db.seq ?? {});
};

/** Seed the three default follow-up mail templates per company when missing, matched by `model`, `code`, and `company_id`. */
export function ensureFollowUpMailTemplates(db, companyId = null) {
  if (!db) return db;
  const companyIds = companyId != null
    ? [companyId]
    : (db.records?.['res.company']?.length ? db.records['res.company'].map((c) => c.id) : [1]);
  let next = {
    ...db,
    records: db.records ?? {},
    seq: ensureModelSeq(db, 'mail.template'),
    messages: db.messages ?? [],
  };
  let changed = false;
  for (const cId of companyIds) {
    for (const spec of FOLLOWUP_TEMPLATE_SPECS) {
      const found = (next.records['mail.template'] ?? []).some(
        (t) => t.model === 'res.partner' && t.code === spec.code && t.company_id === cId,
      );
      if (!found) {
        next = create(next, 'mail.template', {
          company_id: cId,
          code: spec.code,
          name: spec.name,
          model: spec.model,
          subject: spec.subject,
          subject_ar: spec.subject_ar,
          body: spec.body,
          body_ar: spec.body_ar,
          attachments: [],
        }).db;
        changed = true;
      }
    }
  }
  return changed ? next : db;
}

function buildDefaultFollowUpLevelValues(companyId, spec, mailTemplateId) {
  return {
    company_id: companyId,
    display_delay: spec.display_delay,
    reminder_timing: spec.reminder_timing,
    delay: followUpSignedDelay(spec.display_delay, spec.reminder_timing),
    send_email: true,
    send_sms: false,
    print_letter: false,
    join_invoices: true,
    auto_execute: true,
    create_activity: false,
    activity_default_responsible_type: 'followup',
    channel: 'email',
    mail_template_id: mailTemplateId,
  };
}

/** Seed the three default Odoo-parity follow-up levels for any company that has none yet. */
export function ensureFollowUpLevels(db, companyId = null) {
  if (!db?.records) return db;
  const companyIds = companyId != null
    ? (read(db, 'res.company', companyId) ? [companyId] : [])
    : (db.records['res.company'] ?? []).map((c) => c.id);
  const existingLevels = db.records['account.followup.level'] ?? [];
  // Levels without a company are shared by every company (followUpLevelsForCompany), so they cover it too.
  const missingCompanies = companyIds.filter(
    (cId) => !existingLevels.some((l) => l.company_id == null || l.company_id === cId),
  );
  if (!missingCompanies.length) return db;

  let next = {
    ...db,
    records: db.records ?? {},
    seq: ensureModelSeq(db, 'account.followup.level'),
    messages: db.messages ?? [],
  };
  for (const cId of missingCompanies) {
    next = ensureFollowUpMailTemplates(next, cId);
  }
  next = { ...next, seq: ensureModelSeq(next, 'account.followup.level') };
  for (const cId of missingCompanies) {
    for (const spec of FOLLOWUP_TEMPLATE_SPECS) {
      const tpl = (next.records['mail.template'] ?? []).find(
        (t) => t.model === 'res.partner' && t.code === spec.code && t.company_id === cId,
      );
      if (!tpl) throw new Error(`Missing follow-up mail template: ${spec.code}`);
      next = create(next, 'account.followup.level', buildDefaultFollowUpLevelValues(cId, spec, tpl.id)).db;
    }
  }
  return next;
}

function matchesLegacyDefaultFollowUpLevel(level, spec) {
  if (!level || level.active === false) return false;
  if (level.name) return false;
  if (Number(level.delay) !== spec.delay) return false;
  if (level.display_delay != null && Number(level.display_delay) !== spec.delay) return false;
  if ((level.reminder_timing ?? 'after') !== 'after') return false;
  if (level.send_email !== true) return false;
  if (Boolean(level.send_sms) !== false) return false;
  if (Boolean(level.print_letter) !== false) return false;
  if ((level.join_invoices ?? true) !== true) return false;
  if ((level.auto_execute ?? true) !== true) return false;
  if (Boolean(level.create_activity) !== false) return false;
  if ((level.activity_default_responsible_type ?? 'followup') !== 'followup') return false;
  if (level.mail_template_id != null) return false;
  if (level.sms_template_id != null) return false;
  if (String(level.sms_message ?? '') !== '') return false;
  if (level.activity_type_id || String(level.activity_summary ?? '') !== '' || String(level.activity_note ?? '') !== '') return false;
  if ((level.channel ?? 'email') !== 'email') return false;
  if ((level.message ?? '') !== spec.message) return false;
  return true;
}

/** Upgrade untouched legacy default levels and preserve schedules and partner progress across companies. */
export function migrateDefaultFollowUpLevels(db) {
  if (!db?.records) return db;
  const levels = db.records['account.followup.level'] ?? [];
  const activeLevels = levels.filter((l) => l.active !== false);
  if (!activeLevels.length) return db;

  const companies = [...(db.records['res.company'] ?? [])].sort((a, b) => a.id - b.id);
  const companyIds = [...new Set([
    ...companies.map((c) => c.id),
    ...levels.map((l) => l.company_id ?? 1),
  ])];
  const targets = [];
  for (const companyId of companyIds) {
    const compLevels = levels.filter((l) => (l.company_id ?? 1) === companyId);
    if (compLevels.length !== 2) continue;
    const level15 = compLevels.find((l) => matchesLegacyDefaultFollowUpLevel(l, LEGACY_DEFAULT_FOLLOWUP_SPECS[0]));
    const level30 = compLevels.find((l) => matchesLegacyDefaultFollowUpLevel(l, LEGACY_DEFAULT_FOLLOWUP_SPECS[1]));
    if (!level15 || !level30 || level15 === level30) continue;
    targets.push({ companyId, level15, level30 });
  }

  let next = db;
  let changed = false;
  const kindSpec = FOLLOWUP_TEMPLATE_SPECS[0];

  if (targets.length) {
    next = {
      ...next,
      records: next.records ?? {},
      seq: ensureModelSeq(next, 'account.followup.level'),
      messages: next.messages ?? [],
    };
    for (const { companyId } of targets) {
      next = ensureFollowUpMailTemplates(next, companyId);
    }
    next = { ...next, seq: ensureModelSeq(next, 'account.followup.level') };

    const updatesById = new Map();
    for (const { companyId, level15, level30 } of targets) {
      const tplByCode = new Map(
        (next.records['mail.template'] ?? [])
          .filter((t) => t.model === 'res.partner' && t.code && t.company_id === companyId)
          .map((t) => [t.code, t]),
      );
      const secondTpl = tplByCode.get(FOLLOWUP_TEMPLATE_SPECS[1].code);
      const lastTpl = tplByCode.get(FOLLOWUP_TEMPLATE_SPECS[2].code);
      if (!tplByCode.get(kindSpec.code) || !secondTpl || !lastTpl) {
        throw new Error('Missing follow-up mail templates during migration');
      }
      const stripLegacyMessage = (rec, tplId) => {
        const { message: _oldMsg, ...rest } = rec;
        return {
          ...rest,
          company_id: rec.company_id ?? companyId,
          print_letter: rec.print_letter ?? false,
          join_invoices: rec.join_invoices ?? true,
          auto_execute: rec.auto_execute ?? true,
          mail_template_id: tplId,
        };
      };
      updatesById.set(level15.id, stripLegacyMessage(level15, secondTpl.id));
      updatesById.set(level30.id, stripLegacyMessage(level30, lastTpl.id));
    }

    next = {
      ...next,
      records: {
        ...next.records,
        'account.followup.level': (next.records['account.followup.level'] ?? []).map(
          (l) => updatesById.get(l.id) ?? l,
        ),
      },
    };

    for (const { companyId } of targets) {
      const kindTpl = (next.records['mail.template'] ?? []).find(
        (t) => t.model === 'res.partner' && t.code === kindSpec.code && t.company_id === companyId,
      );
      next = create(
        next,
        'account.followup.level',
        buildDefaultFollowUpLevelValues(companyId, kindSpec, kindTpl.id),
      ).db;
    }
    changed = true;
  }

  // Preserve schedules for companies that previously relied on another company's or shared levels.
  const companiesById = new Map(companies.map((c) => [c.id, c]));
  const activeForCompany = (cId) => (next.records['account.followup.level'] ?? [])
    .filter((l) => l.active !== false && l.company_id === cId);
  const pickSourceLevels = (cId) => {
    const seen = new Set([cId]);
    for (let pId = companiesById.get(cId)?.parent_id; pId && !seen.has(pId); pId = companiesById.get(pId)?.parent_id) {
      seen.add(pId);
      const ancLevels = activeForCompany(pId);
      if (ancLevels.length) return ancLevels;
    }
    const mainLevels = activeForCompany(1);
    if (mainLevels.length) return mainLevels;
    for (const candidate of companies) {
      const candLevels = activeForCompany(candidate.id);
      if (candLevels.length) return candLevels;
    }
    return activeLevels;
  };

  const oldToNewByCompany = new Map();
  const clonedTemplates = new Map();
  for (const company of companies) {
    const activeNextLevels = (next.records['account.followup.level'] ?? []).filter((l) => l.active !== false);
    if (followUpLevelsForCompany(next, company.id, activeNextLevels).length > 0) continue;
    const sourceLevels = pickSourceLevels(company.id);
    if (!sourceLevels.length) continue;
    next = {
      ...next,
      seq: ensureModelSeq(next, 'account.followup.level'),
      messages: next.messages ?? [],
    };
    const levelMap = new Map();
    for (const src of sourceLevels) {
      const { id: oldId, ...vals } = src;
      let mailTemplateId = vals.mail_template_id ?? null;
      if (mailTemplateId != null) {
        const srcTpl = read(next, 'mail.template', mailTemplateId);
        if (srcTpl?.company_id != null && srcTpl.company_id !== company.id) {
          const cacheKey = `${company.id}:${srcTpl.id}`;
          if (clonedTemplates.has(cacheKey)) {
            mailTemplateId = clonedTemplates.get(cacheKey);
          } else {
            const existingOwn = srcTpl.code
              ? (next.records['mail.template'] ?? []).find(
                (t) => t.model === srcTpl.model && t.code === srcTpl.code && t.company_id === company.id,
              )
              : null;
            if (existingOwn) {
              mailTemplateId = existingOwn.id;
            } else {
              const { id: _tplId, ...tplVals } = srcTpl;
              next = { ...next, seq: ensureModelSeq(next, 'mail.template') };
              const createdTpl = create(next, 'mail.template', { ...tplVals, company_id: company.id });
              next = createdTpl.db;
              mailTemplateId = createdTpl.id;
            }
            clonedTemplates.set(cacheKey, mailTemplateId);
          }
        }
      }
      const createdLevel = create(next, 'account.followup.level', {
        ...vals,
        company_id: company.id,
        ...(mailTemplateId != null ? { mail_template_id: mailTemplateId } : {}),
      });
      next = createdLevel.db;
      levelMap.set(oldId, createdLevel.id);
    }
    if (levelMap.size) oldToNewByCompany.set(company.id, levelMap);
    changed = true;
  }

  if (oldToNewByCompany.size) {
    const remapField = (map, id) => (id != null && map.has(id) ? map.get(id) : id);
    let partnersChanged = false;
    const nextPartners = (next.records['res.partner'] ?? []).map((partner) => {
      const lines = partner.followup_lines;
      if (!Array.isArray(lines) || !lines.length) return partner;
      let lineDirty = false;
      const nextLines = lines.map((line) => {
        const map = oldToNewByCompany.get(line.company_id);
        if (!map) return line;
        const nextLevel = remapField(map, line.followup_level);
        const nextLast = remapField(map, line.followup_last_level);
        const nextActivity = remapField(map, line.followup_activity_level);
        if (nextLevel === line.followup_level && nextLast === line.followup_last_level && nextActivity === line.followup_activity_level) {
          return line;
        }
        lineDirty = true;
        return {
          ...line,
          followup_level: nextLevel,
          followup_last_level: nextLast,
          followup_activity_level: nextActivity,
        };
      });
      if (!lineDirty) return partner;
      partnersChanged = true;
      return { ...partner, followup_lines: nextLines };
    });
    if (partnersChanged) {
      next = { ...next, records: { ...next.records, 'res.partner': nextPartners } };
    }

    let campaignsChanged = false;
    const nextCampaigns = (next.records['sms.campaign'] ?? []).map((campaign) => {
      if (!campaign.followup_sms || campaign.followup_level_id == null) return campaign;
      const map = oldToNewByCompany.get(campaign.followup_company_id ?? campaign.company_id ?? 1);
      if (!map?.has(campaign.followup_level_id)) return campaign;
      campaignsChanged = true;
      return { ...campaign, followup_level_id: map.get(campaign.followup_level_id) };
    });
    if (campaignsChanged) {
      next = { ...next, records: { ...next.records, 'sms.campaign': nextCampaigns } };
    }
  }

  return changed ? next : db;
}

/** Return the follow-up levels scoped to `companyId`, falling back to unscoped levels only when no company-specific ones exist. */
export function followUpLevelsForCompany(db, companyId = null, allLevels = null) {
  const levels = allLevels ?? search(db, 'account.followup.level');
  if (companyId == null) return levels;
  const own = levels.filter((l) => l.company_id === companyId);
  if (own.length) return own;
  return levels.filter((l) => l.company_id == null);
}

/** Resolve the reminder message body from a linked mail template (rendered for `partner`) or the level's message. */
export function followUpLevelMessage(db, level, partner = null) {
  if (!level) return '';
  const tpl = level.mail_template_id ? read(db, 'mail.template', level.mail_template_id) : null;
  const rawBody = partner?.lang === 'ar' && String(tpl?.body_ar ?? '').trim() ? tpl.body_ar : tpl?.body;
  if (rawBody != null && String(rawBody).trim()) {
    return renderTemplate(rawBody, partner ?? {}).trim();
  }
  return String(level.message ?? '');
}

/** Resolve the reminder subject from a linked mail template (rendered for `partner`) or the level's display name. */
export function followUpLevelSubject(db, level, partner = null) {
  if (!level) return 'Payment reminder';
  const tpl = level.mail_template_id ? read(db, 'mail.template', level.mail_template_id) : null;
  const rawSubject = partner?.lang === 'ar' && String(tpl?.subject_ar ?? '').trim() ? tpl.subject_ar : tpl?.subject;
  const rendered = rawSubject ? renderTemplate(rawSubject, partner ?? {}).trim() : '';
  return rendered || followUpLevelName(level);
}

const followUpSmsText = (db, part, level) => {
  const partner = read(db, 'res.partner', part.partner_id);
  const tpl = level?.sms_template_id ? read(db, 'sms.template', level.sms_template_id) : null;
  const tplBody = tpl?.body ? renderTemplate(tpl.body, partner ?? {}).trim() : '';
  return tplBody || String(level?.sms_message ?? '').trim() || followUpText(db, part);
};

function queueFollowUpSms(db, partner, part, level, at, automatic = false) {
  if (automatic && search(db, 'sms.campaign').some((campaign) => campaign.followup_sms && campaign.followup_partner_id === partner.id && campaign.followup_company_id === part.company_id && campaign.followup_level_id === level?.id && campaign.followup_oldest === part.oldest)) return db;
  if (!String(partner.mobile || partner.phone || '').trim()) throw new Error('The customer has no mobile or phone number.');
  const body = followUpSmsText(db, part, level);
  const campaign = create(db, 'sms.campaign', {
    name: 'Payment reminder', mailing_model: 'res.partner', body, followup_sms: true, company_id: part.company_id,
    ...(automatic ? { followup_partner_id: partner.id, followup_company_id: part.company_id, followup_level_id: level?.id, followup_oldest: part.oldest } : {}),
  });
  return queueSms(campaign.db, read(campaign.db, 'sms.campaign', campaign.id), { now: at, partnerId: partner.id });
}

function resolveFollowUpActivityUser(db, partner, companyId, part, responsibleType = 'followup') {
  const fallbackUserId = employeeFor(db, currentActor()?.login)?.id ?? null;
  if (responsibleType === 'salesperson') {
    const invoiceUser = part.invoices
      .map((inv) => inv.invoice_user_id ?? read(db, 'account.move', inv.id)?.invoice_user_id)
      .find(Boolean);
    return invoiceUser ?? fallbackUserId;
  }
  if (responsibleType === 'account_manager') {
    return partner?.user_id ?? fallbackUserId;
  }
  return partnerFollowUp(partner, companyId)?.followup_responsible_id ?? partner?.followup_responsible_id ?? fallbackUserId;
}

const oldestOverdueDate = (invoices) => invoices.filter((m) => Number(m.amount_residual) > 0).map((m) => m.invoice_date_due).sort()[0];

/** Allocate company-currency credits to overdue and then upcoming debits without changing the inputs. */
function applyCreditsOldestFirst(overdueAmount, upcomingAmount, upcomingDebits, credits, currency) {
  const totalCredit = credits.reduce((sum, credit) => sum - credit.companyAmount, 0);
  const overdueNet = overdueAmount - totalCredit;
  if (roundCurrency(overdueNet, currency) > 0) return { overdueNet, upcomingNet: upcomingAmount, upcomingDebits, remainingCredits: credits };

  let absorbed = Math.min(overdueAmount, totalCredit);
  let available = totalCredit - absorbed;
  const upcomingNet = upcomingAmount - available;
  const remainingDebits = [];
  for (const debit of [...upcomingDebits].sort((a, b) => a.invoice_date_due.localeCompare(b.invoice_date_due))) {
    if (roundCurrency(available - debit.followup_company_amount, currency) >= 0) {
      available -= debit.followup_company_amount;
      absorbed += debit.followup_company_amount;
    } else remainingDebits.push(debit);
  }
  const remainingCredits = [];
  for (const credit of credits) {
    const used = Math.min(absorbed, -credit.companyAmount);
    absorbed -= used;
    remainingCredits.push({ ...credit, companyAmount: credit.companyAmount + used });
  }
  return { overdueNet, upcomingNet, upcomingDebits: remainingDebits, remainingCredits };
}

function addInvoiceToFollowUpGroup(db, group, rawMove, at, bucketDue) {
  const m = { ...rawMove, amount_total: total(rawMove, db) };
  if (!m.invoice_date || !(m.line_ids ?? []).length) {
    const amountResidual = models['account.move'].fields.amount_residual.compute(m, db);
    const bucket = amountResidual > 0 ? bucketDue(m.invoice_date_due) : null;
    if (!bucket) return;
    const companyAmount = Number(amountResidual);
    const row = {
      ...m,
      amount_residual: amountResidual,
      followup_currency: documentCurrency(db, m),
      ...(bucket === 'upcoming' ? { upcoming: true, followup_company_amount: companyAmount } : {}),
    };
    if (bucket === 'overdue') { group.overdueDebits.push(row); group.overdueNet += companyAmount; }
    else { group.upcomingDebits.push(row); group.upcomingNet += companyAmount; }
    return;
  }

  const openDues = openInstallments(db, m, 'receivable', at, { includeBlocked: false });
  const overdueDues = openDues.filter((due) => due.date < at);
  const upcomingDues = openDues.filter((due) => bucketDue(due.date) === 'upcoming');
  if (!overdueDues.length && !upcomingDues.length) return;
  const booked = (m.line_ids ?? []).filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable').reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
  const docCurr = documentCurrency(db, m);
  const scaleAmount = (amt) => roundCurrency(amt * (Number(m.amount_total) || 0) / (Math.abs(booked) || Number(m.amount_total) || 1), docCurr);
  if (overdueDues.length) {
    const companyAmount = overdueDues.reduce((sum, due) => sum + due.amount, 0);
    group.overdueDebits.push({ ...m, invoice_date_due: overdueDues[0].date, amount_residual: scaleAmount(companyAmount), followup_currency: docCurr });
    group.overdueNet += companyAmount;
  }
  if (upcomingDues.length) {
    const companyAmount = upcomingDues.reduce((sum, due) => sum + due.amount, 0);
    group.upcomingDebits.push({ ...m, invoice_date_due: upcomingDues[0].date, amount_residual: scaleAmount(companyAmount), followup_currency: docCurr, upcoming: true, followup_company_amount: companyAmount });
    group.upcomingNet += companyAmount;
  }
}

function evaluateFollowUpGroup(db, group, levels, at) {
  const compCurr = companyCurrencyRecord(db, group.companyId);
  const allocation = applyCreditsOldestFirst(group.overdueNet, group.upcomingNet, group.upcomingDebits, [...group.credits.values()], compCurr);
  const hasOverdue = group.overdueDebits.length > 0 && roundCurrency(allocation.overdueNet, compCurr) > 0;
  const debits = hasOverdue ? group.overdueDebits : allocation.upcomingDebits;
  const companyNet = hasOverdue ? allocation.overdueNet : allocation.upcomingNet;
  if (!debits.length || !(roundCurrency(companyNet, compCurr) > 0)) return null;
  if (!hasOverdue) {
    const oldestUpcoming = debits.map((d) => d.invoice_date_due).sort()[0];
    const days = Math.floor((new Date(at) - new Date(oldestUpcoming)) / 864e5);
    const hasBeforeLevel = levels.some((l) => (l.reminder_timing === 'before' || Number(l.delay) < 0)
      && days >= (Number(l.delay) || 0));
    if (!hasBeforeLevel) return null;
  }
  return { allocation, hasOverdue, debits, compCurr };
}

/** Partners with overdue invoices (or upcoming invoices matching a "before" reminder), netted by open receivable credits. */
export function followUps(db, at = today(), { ignoreNextActionDate = false, companyId = null } = {}) {
  const allLevels = search(db, 'account.followup.level');
  const bucketCache = new Map();
  const bucketDueForCompany = (compId) => {
    let fn = bucketCache.get(compId);
    if (!fn) {
      const compLevels = followUpLevelsForCompany(db, compId, allLevels);
      const minNegative = compLevels.reduce((min, l) => Math.min(min, Number(l.delay) || 0), 0);
      const beforeCutoff = minNegative < 0 ? addDays(at, -minNegative) : null;
      fn = (dueDate) => classifyDue(dueDate, at, beforeCutoff);
      bucketCache.set(compId, fn);
    }
    return fn;
  };

  const groups = new Map();
  const ensureGroup = (partnerId, compId) => {
    const key = `${partnerId}:${compId}`;
    let group = groups.get(key);
    if (!group) {
      group = { partnerId, companyId: compId, overdueDebits: [], upcomingDebits: [], credits: new Map(), overdueNet: 0, upcomingNet: 0 };
      groups.set(key, group);
    }
    return group;
  };

  const activeComp = getActiveCompany();
  const partnersById = new Map((db.records?.['res.partner'] ?? []).map((p) => [p.id, p]));
  const rawMoves = (db.records?.['account.move'] ?? []).filter((m) => m.active !== false && (!activeComp || (m.company_id ?? 1) === activeComp));

  for (const m of rawMoves) {
    const compId = m.company_id ?? 1;
    if ((companyId != null && compId !== companyId) || m.state !== 'posted' || m.move_type !== 'out_invoice') continue;
    if (m.invoice_date && m.invoice_date > at) continue;
    if (m.exclude_from_followup) continue;
    const partner = partnersById.get(m.partner_id);
    if (!partner) continue;
    const compLine = partnerFollowUp(partner, compId);
    if (compLine?.no_followup || compLine?.followup_status === 'no_action_needed') continue;
    if (!ignoreNextActionDate && compLine?.followup_next_action_date && compLine.followup_next_action_date > at) continue;
    addInvoiceToFollowUpGroup(db, ensureGroup(m.partner_id, compId), m, at, bucketDueForCompany(compId));
  }

  for (const [key, group] of groups.entries()) {
    if (!group.overdueDebits.length && !group.upcomingDebits.length) groups.delete(key);
  }

  if (groups.size) {
    // Only compute totals on posted receivable documents; bills/entries never need full move computation here.
    const scopeMoves = rawMoves
      .filter((m) => companyId == null || (m.company_id ?? 1) === companyId)
      .map((m) => (m.state === 'posted' && ['out_invoice', 'out_refund'].includes(m.move_type) && (m.date ?? m.invoice_date) <= at
        ? { ...m, amount_total: total(m, db) }
        : m));
    const addCredit = (partner, date, amount, document = null) => {
      if (!(amount < 0) || !document || document.exclude_from_followup) return;
      const cId = document.company_id ?? 1;
      const group = groups.get(`${partner}:${cId}`);
      if (!group) return;
      const prev = group.credits.get(document.id) ?? { document, date, companyAmount: 0 };
      prev.companyAmount += amount;
      group.credits.set(document.id, prev);
    };
    ageDocumentInstallments(db, 'receivable', at, scopeMoves, addCredit);
    ageUnappliedCredits(db, 'receivable', at, scopeMoves, addCredit, companyId);
  }

  const by = new Map();
  for (const group of groups.values()) {
    const groupLevels = followUpLevelsForCompany(db, group.companyId, allLevels);
    const evalGroup = evaluateFollowUpGroup(db, group, groupLevels, at);
    if (!evalGroup) continue;
    const { allocation, debits, compCurr } = evalGroup;
    const creditRows = allocation.remainingCredits.map(({ document, date, companyAmount }) => {
      const creditAbs = -companyAmount;
      if (document.move_type === 'out_refund') {
        const docCurr = documentCurrency(db, document);
        const booked = (document.line_ids ?? []).filter((l) => read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable').reduce((sum, l) => sum + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
        const amount = roundCurrency(creditAbs * (Number(document.amount_total) || 0) / (Math.abs(booked) || Number(document.amount_total) || 1), docCurr);
        return { ...document, invoice_date_due: document.invoice_date_due ?? date, amount_residual: -amount, followup_currency: docCurr };
      }
      return { ...document, partner_id: group.partnerId, company_id: group.companyId, invoice_date_due: date, amount_residual: -roundCurrency(creditAbs, compCurr), followup_currency: compCurr };
    }).filter((row) => row.amount_residual < 0);
    (by.get(group.partnerId) ?? by.set(group.partnerId, []).get(group.partnerId)).push(...debits, ...creditRows);
  }
  return [...by].map(([partner_id, invoices]) => {
    const upcoming = invoices.some((m) => Number(m.amount_residual) > 0 && m.upcoming)
      && !invoices.some((m) => Number(m.amount_residual) > 0 && !m.upcoming);
    const summary = followUpSummary(invoices);
    return {
      partner_id,
      invoices,
      ...summary,
      oldest: oldestOverdueDate(invoices),
      ...(upcoming ? { upcoming: true } : {}),
    };
  });
}

// A shared contact can have invoices in several companies; never combine their private notes.
export const followUpCompanies = (f) => {
  const groups = new Map();
  for (const invoice of f.invoices) {
    const cId = invoice.company_id ?? 1;
    if (!groups.has(cId)) groups.set(cId, []);
    groups.get(cId).push(invoice);
  }
  return [...groups.entries()].map(([company_id, invoices]) => {
    const upcoming = invoices.some((m) => Number(m.amount_residual) > 0 && m.upcoming)
      && !invoices.some((m) => Number(m.amount_residual) > 0 && !m.upcoming);
    return { ...f, company_id, invoices, ...followUpSummary(invoices), oldest: oldestOverdueDate(invoices), ...(upcoming ? { upcoming: true } : {}) };
  });
};
const reminderSource = (f) => ({ model: 'account.move', id: f.invoices[0].id, company_id: f.company_id ?? f.invoices[0].company_id ?? 1 });

/**
 * Automatic reminders: for each overdue customer, the highest follow-up level reached by its oldest overdue
 * invoice is logged on the contact once (the contact remembers the last level sent).
 *
 * Mail transport contract for `deliver(message)`:
 * - Resolves to `{ status: 'sent' }` on delivery.
 * - Resolves to `{ status: 'outbox_only', reason }` when automatic mail is unconfigured (reminder stays unsent).
 * - Rejects/throws on delivery failure.
 * - Legacy void/`Array.prototype.push` callbacks returning `undefined` or a non-negative integer count are accepted as sent.
 * - Any other return value is treated as a failure (`delivery_state: 'failed'`) and never marked sent.
 */
export function partnerFollowUp(partner, companyId = 1) {
  if (!partner) return null;
  const line = (partner.followup_lines ?? []).find((l) => l.company_id === companyId);
  return line ?? null;
}

export function updatePartnerFollowUp(partner, companyId, vals) {
  const existing = [...(partner.followup_lines ?? [])];
  const idx = existing.findIndex((l) => l.company_id === companyId);
  const current = idx >= 0 ? existing[idx] : null;
  const updated = {
    company_id: companyId,
    followup_level_delay: vals.followup_level_delay !== undefined ? vals.followup_level_delay : current?.followup_level_delay ?? null,
    followup_date: vals.followup_date !== undefined ? vals.followup_date : current?.followup_date ?? null,
    followup_oldest_date: vals.followup_oldest_date !== undefined ? vals.followup_oldest_date : current?.followup_oldest_date ?? null,
    followup_level: vals.followup_level !== undefined ? vals.followup_level : current?.followup_level ?? null,
    followup_activity_level: vals.followup_activity_level !== undefined ? vals.followup_activity_level : current?.followup_activity_level ?? null,
    followup_last_level: vals.followup_last_level !== undefined ? vals.followup_last_level : current?.followup_last_level ?? null,
    followup_channel: vals.followup_channel !== undefined ? vals.followup_channel : current?.followup_channel ?? null,
    followup_delivery_state: vals.followup_delivery_state !== undefined ? vals.followup_delivery_state : current?.followup_delivery_state ?? null,
    followup_delivery_outcome: vals.followup_delivery_outcome !== undefined ? vals.followup_delivery_outcome : current?.followup_delivery_outcome ?? null,
    followup_next_action_date: vals.followup_next_action_date !== undefined ? vals.followup_next_action_date : current?.followup_next_action_date ?? null,
    followup_sms_level_delay: vals.followup_sms_level_delay !== undefined ? vals.followup_sms_level_delay : current?.followup_sms_level_delay ?? null,
    followup_sms_oldest_date: vals.followup_sms_oldest_date !== undefined ? vals.followup_sms_oldest_date : current?.followup_sms_oldest_date ?? null,
    followup_email_level_delay: vals.followup_email_level_delay !== undefined ? vals.followup_email_level_delay : current?.followup_email_level_delay ?? null,
    followup_email_oldest_date: vals.followup_email_oldest_date !== undefined ? vals.followup_email_oldest_date : current?.followup_email_oldest_date ?? null,
    followup_pending_letter: vals.followup_pending_letter !== undefined ? vals.followup_pending_letter : current?.followup_pending_letter ?? false,
    followup_postponed: vals.followup_postponed !== undefined ? vals.followup_postponed : current?.followup_postponed ?? false,
    followup_status: vals.followup_status !== undefined ? vals.followup_status : current?.followup_status ?? null,
    followup_responsible_id: vals.followup_responsible_id !== undefined ? vals.followup_responsible_id : current?.followup_responsible_id ?? null,
    no_followup: vals.no_followup !== undefined ? vals.no_followup : current?.no_followup ?? false,
  };
  if (idx >= 0) existing[idx] = updated;
  else existing.push(updated);

  return {
    ...partner,
    followup_lines: existing,
  };
}

function reminderDetails(levels, level, date, channel, oldest = null) {
  const delay = Number(level?.delay) || 0;
  const next = levels.filter((candidate) => Number(candidate.delay) > delay).sort((a, b) => Number(a.delay) - Number(b.delay))[0];
  return { followup_last_level: level?.id ?? null, followup_channel: channel, followup_next_action_date: next ? (oldest ? addDays(oldest, Number(next.delay)) : addDays(date, Number(next.delay) - delay)) : null, followup_postponed: false };
}

/** Create a configured follow-up activity once per partner, company, level and oldest-invoice cycle. */
function ensureFollowUpActivity(db, partnerId, part, level, at) {
  if (!level?.create_activity) return db;
  const partner = read(db, 'res.partner', partnerId);
  if (!partner) return db;
  const cId = part.company_id;
  const progress = partnerFollowUp(partner, cId);
  const oldest = part.oldest ?? null;
  const sameCycle = (progress?.followup_oldest_date ?? null) === oldest;
  if (sameCycle && level.id != null && (progress?.followup_activity_level === level.id || progress?.followup_level === level.id)) {
    return db;
  }
  const assignedUserId = resolveFollowUpActivityUser(db, partner, cId, part, level.activity_default_responsible_type);
  const withActivity = create(db, 'mail.activity', {
    res_model: 'res.partner',
    res_id: partnerId,
    res_name: partner.name ?? '',
    activity_type: level.activity_type_id || 'todo',
    summary: level.activity_summary ?? '',
    note: level.activity_note ?? '',
    date_deadline: at,
    company_id: cId,
    user_id: assignedUserId,
  }).db;
  const currentPartner = read(withActivity, 'res.partner', partnerId) ?? partner;
  return write(withActivity, 'res.partner', partnerId, {
    followup_lines: updatePartnerFollowUp(currentPartner, cId, {
      followup_activity_level: level.id ?? null,
      followup_oldest_date: oldest,
    }).followup_lines,
  });
}

function applyFollowUpReminder(db, scope, partnerId, groups, at, channel, nextLevelBaseDate, { advanceLevel = true, pendingLetter = false, sentContent = null } = {}) {
  let nextDb = db;

  for (const part of groups) {
    const cId = part.company_id;
    const levels = followUpLevelsForCompany(scope, cId).sort((a, b) => (Number(b.delay) || 0) - (Number(a.delay) || 0));
    const level = followUpLevel(scope, part, at);
    const levelName = level ? followUpLevelName(level) : 'Payment reminder';

    const invoices = part.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
    // Mixed-currency groups have no single total; the invoice amounts below carry the detail (Qodo 42).
    const summaryAmount = part.total == null ? 'Amounts' : round(part.total);
    const dueWord = part.upcoming || (part.oldest && part.oldest >= at) ? 'due' : 'overdue';
    const content = typeof sentContent === 'string' && sentContent.trim() ? sentContent.trim() : '';
    const detail = `${levelName}: ${summaryAmount} ${dueWord} — ${invoices}.${content ? ` ${content}` : ''}`.trim();
    const channelText = channel ? `sent by ${channel}` : 'processed';
    const noteBody = `Payment reminder ${channelText}${level ? ` (${levelName})` : ''}:\n${followUpText(scope, part)}\n${detail}`;
    for (const invoice of part.invoices.filter((move) => Number(move.amount_residual) > 0 && (part.upcoming ? Boolean(move.upcoming) : !move.upcoming))) {
      nextDb = postNote(nextDb, 'account.move', invoice.id, `Payment reminder ${channelText}${level ? ` (${levelName})` : ''}.`, null, {
        ...(channel ? { delivery_channel: channel } : {}),
        delivery_state: 'sent',
      });
    }
    nextDb = postNote(nextDb, 'res.partner', partnerId, noteBody, reminderSource(part), {
      ...(channel ? { delivery_channel: channel } : {}),
      delivery_state: 'sent',
    });
    nextDb = ensureFollowUpActivity(nextDb, partnerId, part, level, at);

    const partner = read(nextDb, 'res.partner', partnerId);
    const previous = partnerFollowUp(partner, cId)?.followup_level_delay;
    const channelProgress = {
      ...(channel === 'email' && level ? { followup_email_level_delay: Number(level.delay), followup_email_oldest_date: part.oldest ?? null } : {}),
      ...(channel === 'sms' && level ? { followup_sms_level_delay: Number(level.delay), followup_sms_oldest_date: part.oldest ?? null } : {}),
      ...(channel === 'letter' ? { followup_pending_letter: false } : pendingLetter ? { followup_pending_letter: true } : {}),
    };
    const updateVals = advanceLevel
      ? (level && (previous == null || Number(level.delay) > Number(previous))
        ? {
          followup_level_delay: Number(level.delay),
          followup_date: at,
          followup_oldest_date: part.oldest ?? null,
          followup_level: level.id,
          followup_delivery_state: 'sent',
          followup_delivery_outcome: 'sent',
          followup_pending_letter: Boolean(pendingLetter),
          ...channelProgress,
          ...reminderDetails(levels, level, at, channel, nextLevelBaseDate),
        }
        : {
          followup_date: at,
          followup_oldest_date: part.oldest ?? null,
          followup_delivery_state: 'sent',
          followup_delivery_outcome: 'sent',
          followup_pending_letter: Boolean(pendingLetter),
          ...channelProgress,
          ...reminderDetails(levels, level, at, channel, nextLevelBaseDate),
        })
      : {
        ...channelProgress,
        ...(pendingLetter ? {
          followup_date: at,
          followup_oldest_date: part.oldest ?? null,
          followup_channel: 'letter',
          followup_delivery_state: 'not_sent',
          followup_delivery_outcome: 'outbox_only',
          followup_last_level: level?.id ?? null,
          followup_next_action_date: null,
          followup_postponed: false,
        } : {}),
      };
    if (Object.keys(updateVals).length) {
      const updatedPartner = updatePartnerFollowUp(partner, cId, updateVals);
      nextDb = write(nextDb, 'res.partner', partnerId, {
        followup_lines: updatedPartner.followup_lines,
      });
    }
  }

  return nextDb;
}

/**
 * Automatic reminders: for each overdue customer, the highest follow-up level reached by its oldest overdue
 * invoice is logged on the contact once (the contact remembers the last level sent).
 *
 * Mail transport contract for `deliver(message)`:
 * - Resolves to `{ status: 'sent' }` on delivery.
 * - Resolves to `{ status: 'outbox_only', reason }` when automatic mail is unconfigured (reminder stays unsent).
 * - Rejects/throws on delivery failure.
 * - Legacy void/`Array.prototype.push` callbacks returning `undefined` or a non-negative integer count are accepted as sent.
 * - Any other return value is treated as a failure (`delivery_state: 'failed'`) and never marked sent.
 */
export function runFollowUps(db, at = today(), deliver = null) {
  const levels = search(db, 'account.followup.level').sort((a, b) => (Number(a.delay) || 0) - (Number(b.delay) || 0));
  if (!levels.length) return db;
  const activeLateMap = new Map(followUps(db, at, { ignoreNextActionDate: true }).flatMap(followUpCompanies).map((f) => [`${f.partner_id}:${f.company_id}`, f]));

  const partners = new Map((db.records['res.partner'] ?? []).map((p) => [p.id, p]));
  let nextDb = db;

  for (const partner of partners.values()) {
    if (partner.followup_reminder_type === 'manual') continue;
    const lines = partner.followup_lines ?? [];
    for (const line of lines) {
      const hasProgress = line.followup_level_delay != null || line.followup_date != null || line.followup_level != null || line.followup_activity_level != null || line.followup_delivery_state != null || line.followup_delivery_outcome != null || line.followup_pending_letter || line.followup_email_level_delay != null || line.followup_sms_level_delay != null;
      if (!hasProgress) continue;
      const activeGroup = activeLateMap.get(`${partner.id}:${line.company_id}`) ?? null;
      const oldestChanged = Boolean(activeGroup && line.followup_oldest_date && activeGroup.oldest !== line.followup_oldest_date);
      if (!activeGroup || oldestChanged) {
        const current = read(nextDb, 'res.partner', partner.id) ?? partner;
        nextDb = write(nextDb, 'res.partner', partner.id, {
          followup_lines: updatePartnerFollowUp(current, line.company_id, {
            followup_level_delay: null, followup_level: null, followup_activity_level: null, followup_date: null, followup_oldest_date: null,
            followup_last_level: null, followup_channel: null, followup_delivery_state: null, followup_delivery_outcome: null,
            followup_sms_level_delay: null, followup_sms_oldest_date: null,
            followup_email_level_delay: null, followup_email_oldest_date: null,
            followup_pending_letter: false,
            followup_next_action_date: null, followup_postponed: false,
          }).followup_lines,
        });
      }
    }
  }

  const overdueGroups = followUps(nextDb, at).flatMap(followUpCompanies);

  const processReminder = (state, f) => {
    nextDb = state;
    const companyId = f.invoices[0].company_id ?? 1;
    const level = followUpLevel(nextDb, f, at);
    const partner = partners.get(f.partner_id);
    if (!level || !partner || partner.followup_reminder_type === 'manual' || level.auto_execute === false) return nextDb;

    const currentPartner = read(nextDb, 'res.partner', partner.id) ?? partner;
    const progress = partnerFollowUp(currentPartner, companyId);
    const currentDelay = progress?.followup_level_delay != null ? Number(progress.followup_level_delay) : -Infinity;

    if (currentDelay >= Number(level.delay)) return nextDb;
    const channels = levelChannels(level);
    const wantsEmail = channels.includes('email');
    const wantsSms = channels.includes('sms');
    const wantsLetter = channels.includes('letter');
    const wantsOther = channels.find((c) => !['email', 'sms', 'letter'].includes(c)) ?? null;
    let channel = wantsEmail ? 'email' : channels[0] ?? null;
    const levelName = followUpLevelName(level);
    const smsAlreadyQueued = Boolean(
      wantsSms
      && progress?.followup_sms_level_delay != null
      && Number(progress.followup_sms_level_delay) >= Number(level.delay)
      && (progress?.followup_sms_oldest_date ?? null) === (f.oldest ?? null),
    );
    const emailAlreadySent = Boolean(
      wantsEmail
      && ((progress?.followup_email_level_delay != null
        && Number(progress.followup_email_level_delay) >= Number(level.delay)
        && (progress?.followup_email_oldest_date ?? null) === (f.oldest ?? null))
      || (progress?.followup_last_level === level.id
        && progress?.followup_channel === 'sms'
        && progress?.followup_delivery_outcome === 'failed'
        && (progress?.followup_oldest_date ?? null) === (f.oldest ?? null))),
    );
    const canDeliverEmail = wantsEmail && !emailAlreadySent && Boolean(partner.email?.trim()) && Boolean(deliver);
    const hasPendingActivity = Boolean(level.create_activity && (
      (progress?.followup_oldest_date ?? null) !== (f.oldest ?? null)
      || progress?.followup_activity_level !== level.id
    ));
    const hasPhone = Boolean(String(partner.mobile || partner.phone || '').trim());
    const sameDaySmsFailure = Boolean(
      wantsSms
      && !smsAlreadyQueued
      && !hasPhone
      && progress?.followup_date === at
      && (progress?.followup_oldest_date ?? null) === (f.oldest ?? null)
      && (progress?.followup_last_level === level.id || progress?.followup_level === level.id)
      && progress?.followup_delivery_outcome === 'failed'
      && progress?.followup_channel === 'sms',
    );
    const canQueueSms = wantsSms && !smsAlreadyQueued && !sameDaySmsFailure;
    if (!canDeliverEmail && !canQueueSms && !hasPendingActivity && progress?.followup_delivery_state !== 'sent' && progress?.followup_date === at) return nextDb;
    const sameDayOutboxOnly = Boolean(
      !hasPendingActivity
      && progress?.followup_delivery_state !== 'sent'
      && progress?.followup_delivery_outcome === 'outbox_only'
      && progress?.followup_date === at,
    );
    const sameDayPendingLetter = Boolean(
      wantsLetter
      && !hasPendingActivity
      && progress?.followup_pending_letter
      && progress?.followup_date === at
      && progress?.followup_last_level === level.id
      && (progress?.followup_oldest_date ?? null) === (f.oldest ?? null),
    );

    const dueWord = f.upcoming || (f.oldest && f.oldest >= at) ? 'due' : 'overdue';
    const recordFailure = (reason, meta = { delivery_state: 'outbox_only', delivery_error: reason }, stateDb = nextDb) => {
      let updatedDb = ensureFollowUpActivity(stateDb, partner.id, f, level, at);
      const deliveryState = channel ? 'not_sent' : 'not_configured';
      const deliveryOutcome = meta?.delivery_state === 'failed' ? 'failed' : 'outbox_only';
      const invoiceList = f.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
      updatedDb = postNote(
        updatedDb,
        'res.partner',
        partner.id,
        `${levelName}: ${formatFollowUpTotals(f)} ${dueWord} — ${invoiceList}. ${reason} The follow-up level was not advanced.`,
        reminderSource(f),
        { ...(channel ? { delivery_channel: channel } : {}), ...meta },
      );
      const current = read(updatedDb, 'res.partner', partner.id) ?? currentPartner;
      const updated = updatePartnerFollowUp(current, companyId, {
        followup_date: at,
        followup_oldest_date: f.oldest ?? null,
        followup_channel: channel ?? null,
        followup_delivery_state: deliveryState,
        followup_delivery_outcome: deliveryOutcome,
        followup_last_level: level?.id ?? null,
        followup_pending_letter: Boolean(wantsLetter),
        followup_next_action_date: null,
        followup_postponed: false,
      });
      return write(updatedDb, 'res.partner', partner.id, { followup_lines: updated.followup_lines });
    };
    const recordPendingLetter = (stateDb, { smsFailed: hasSmsFailure = false, emailFailOutcome = null } = {}) => {
      let updatedDb = ensureFollowUpActivity(stateDb, partner.id, f, level, at);
      const reason = 'Automatic letter delivery is unavailable; this reminder needs manual delivery.';
      if (!sameDayPendingLetter) {
        const invoiceList = f.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
        updatedDb = postNote(
          updatedDb,
          'res.partner',
          partner.id,
          `${levelName}: ${formatFollowUpTotals(f)} ${dueWord} — ${invoiceList}. ${reason} The follow-up level was not advanced.`,
          reminderSource(f),
          { delivery_channel: 'letter', delivery_state: 'outbox_only', delivery_error: reason },
        );
      }
      const current = read(updatedDb, 'res.partner', partner.id) ?? currentPartner;
      const updated = updatePartnerFollowUp(current, companyId, {
        followup_level_delay: progress?.followup_level_delay ?? null,
        followup_level: progress?.followup_level ?? null,
        followup_date: at,
        followup_oldest_date: f.oldest ?? null,
        followup_channel: 'letter',
        followup_delivery_state: 'not_sent',
        followup_delivery_outcome: hasSmsFailure || emailFailOutcome === 'failed' ? 'failed' : 'outbox_only',
        followup_last_level: level.id,
        followup_pending_letter: true,
        followup_next_action_date: null,
        followup_postponed: false,
      });
      return write(updatedDb, 'res.partner', partner.id, { followup_lines: updated.followup_lines });
    };
    let smsFailed = false;
    let smsQueued = false;
    if (wantsSms && !smsAlreadyQueued) {
      if (sameDaySmsFailure) {
        smsFailed = true;
        if ((!wantsEmail || emailAlreadySent) && !wantsLetter && !wantsOther) return nextDb;
      } else {
        try {
          nextDb = queueFollowUpSms(nextDb, partner, f, level, at, true);
          smsQueued = true;
          if ((!wantsEmail || emailAlreadySent) && !wantsLetter && !wantsOther) {
            return applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, 'sms', f.oldest, { sentContent: followUpSmsText(nextDb, f, level) });
          }
          if (wantsLetter || wantsOther) {
            nextDb = applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, 'sms', f.oldest, { advanceLevel: false, pendingLetter: wantsLetter, sentContent: followUpSmsText(nextDb, f, level) });
          } else {
            const curP = read(nextDb, 'res.partner', partner.id) ?? currentPartner;
            nextDb = write(nextDb, 'res.partner', partner.id, {
              followup_lines: updatePartnerFollowUp(curP, companyId, {
                followup_sms_level_delay: Number(level.delay),
                followup_sms_oldest_date: f.oldest ?? null,
              }).followup_lines,
            });
          }
        } catch (error) {
          smsFailed = true;
          const msg = error?.message ?? String(error);
          const previousChannel = channel;
          channel = 'sms';
          nextDb = recordFailure(`SMS delivery failed: ${msg}`, { delivery_state: 'failed', delivery_error: msg });
          channel = previousChannel;
          if ((!wantsEmail || emailAlreadySent) && !wantsLetter && !wantsOther) return nextDb;
        }
      }
    }
    if (wantsEmail && !emailAlreadySent && partner.email?.trim() && deliver) {
      const message = followUpEmail(nextDb, f, level, partner);
      // Validate the bookkeeping before attempting an irreversible delivery.
      const sent = applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, 'email', f.oldest, {
        advanceLevel: !smsFailed && !wantsLetter && !wantsOther,
        pendingLetter: wantsLetter,
        sentContent: followUpLevelMessage(nextDb, level, partner),
      });
      const emailSent = () => {
        if (wantsLetter) return recordPendingLetter(sent, { smsFailed });
        if (wantsOther) {
          channel = wantsOther;
          return recordFailure(`Automatic ${wantsOther} delivery is unavailable; this reminder needs manual delivery.`, { delivery_state: 'outbox_only', delivery_error: `Automatic ${wantsOther} delivery is unavailable; this reminder needs manual delivery.` }, sent);
        }
        if (!smsFailed) return sent;
        const sentPartner = read(sent, 'res.partner', partner.id);
        const failure = partnerFollowUp(read(nextDb, 'res.partner', partner.id), companyId);
        return write(sent, 'res.partner', partner.id, {
          followup_lines: updatePartnerFollowUp(sentPartner, companyId, {
            ...failure,
            followup_email_level_delay: Number(level.delay),
            followup_email_oldest_date: f.oldest ?? null,
            followup_level_delay: progress?.followup_level_delay ?? null,
            followup_level: progress?.followup_level ?? null,
            followup_last_level: level.id,
          }).followup_lines,
        });
      };
      const handleEmailIncomplete = (reason, outcome, { skipDuplicateOutboxNote = false } = {}) => {
        if (outcome === 'outbox_only' && (smsQueued || smsAlreadyQueued) && !wantsLetter && !wantsOther) {
          const invoiceList = f.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
          if (!skipDuplicateOutboxNote) {
            nextDb = postNote(
              nextDb,
              'res.partner',
              partner.id,
              `${levelName}: ${formatFollowUpTotals(f)} ${dueWord} — ${invoiceList}. ${reason}`,
              reminderSource(f),
              { delivery_channel: 'email', delivery_state: outcome, delivery_error: reason },
            );
          }
          return applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, 'sms', f.oldest, { sentContent: followUpSmsText(nextDb, f, level) });
        }
        if (wantsLetter) {
          if (!skipDuplicateOutboxNote) {
            const invoiceList = f.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
            nextDb = postNote(
              nextDb,
              'res.partner',
              partner.id,
              `${levelName}: ${formatFollowUpTotals(f)} ${dueWord} — ${invoiceList}. ${reason} The follow-up level was not advanced.`,
              reminderSource(f),
              { delivery_channel: 'email', delivery_state: outcome, delivery_error: reason },
            );
          }
          return recordPendingLetter(nextDb, { smsFailed, emailFailOutcome: outcome });
        }
        if (skipDuplicateOutboxNote) return nextDb;
        return recordFailure(outcome === 'failed' ? `Email delivery failed: ${reason}` : reason, { delivery_state: outcome, delivery_error: reason });
      };
      /** Interpret mail-transport outcome strictly per the single delivery contract. */
      const settleDelivery = (result) => {
        if (result === undefined || (typeof result === 'number' && Number.isInteger(result) && result >= 0)) return emailSent();
        if (result && typeof result === 'object') {
          if (result.status === 'sent') return emailSent();
          if (result.status === 'outbox_only' && typeof result.reason === 'string' && result.reason.trim()) {
            // Suppress duplicate outbox-only notes within the same day while still keeping state not_sent so live SMTP sends later.
            return handleEmailIncomplete(result.reason.trim(), 'outbox_only', { skipDuplicateOutboxNote: sameDayOutboxOnly });
          }
        }
        const msg = 'Mail transport returned an invalid delivery result';
        return handleEmailIncomplete(msg, 'failed');
      };
      try {
        const result = deliver(message, { db: nextDb });
        if (result && typeof result.then === 'function') {
          return result.then(settleDelivery, (error) => {
            const msg = error?.message ?? String(error);
            return handleEmailIncomplete(msg, 'failed');
          });
        }
        return settleDelivery(result);
      } catch (error) {
        const msg = error?.message ?? String(error);
        return handleEmailIncomplete(msg, 'failed');
      }
    }
    if (wantsEmail && !emailAlreadySent && (smsQueued || smsAlreadyQueued) && !wantsLetter && !wantsOther) {
      const emailReason = partner.email?.trim() ? 'Automatic email delivery is not configured.' : 'The customer has no email address.';
      const invoiceList = f.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
      nextDb = postNote(
        nextDb,
        'res.partner',
        partner.id,
        `${levelName}: ${formatFollowUpTotals(f)} ${dueWord} — ${invoiceList}. ${emailReason}`,
        reminderSource(f),
        { delivery_channel: 'email', delivery_state: partner.email?.trim() ? 'outbox_only' : 'failed', delivery_error: emailReason },
      );
      return applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, 'sms', f.oldest, { sentContent: followUpSmsText(nextDb, f, level) });
    }
    if (wantsLetter) {
      if (wantsEmail && !emailAlreadySent) {
        const emailReason = partner.email?.trim() ? 'Automatic email delivery is not configured.' : 'The customer has no email address.';
        const outcome = partner.email?.trim() ? 'outbox_only' : 'failed';
        if (!(outcome === 'outbox_only' && sameDayOutboxOnly)) {
          const invoiceList = f.invoices.map((move) => `${move.name} (${move.invoice_date_due}): ${round(move.amount_residual)}`).join('; ');
          nextDb = postNote(
            nextDb,
            'res.partner',
            partner.id,
            `${levelName}: ${formatFollowUpTotals(f)} ${dueWord} — ${invoiceList}. ${emailReason} The follow-up level was not advanced.`,
            reminderSource(f),
            { delivery_channel: 'email', delivery_state: outcome, delivery_error: emailReason },
          );
        }
        return recordPendingLetter(nextDb, { smsFailed, emailFailOutcome: outcome });
      }
      return recordPendingLetter(nextDb, { smsFailed });
    }
    if ((smsQueued || smsAlreadyQueued) && !smsFailed && !wantsOther) {
      return applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, 'sms', f.oldest, { sentContent: followUpSmsText(nextDb, f, level) });
    }
    if (!channel && level.create_activity) {
      return applyFollowUpReminder(nextDb, nextDb, partner.id, [f], at, null, f.oldest);
    }
    const reason = !channel
      ? 'No delivery action is configured for this follow-up level.'
      : channel === 'email'
        ? (partner.email?.trim() ? 'Automatic email delivery is not configured.' : 'The customer has no email address.')
        : `Automatic ${channel} delivery is unavailable; this reminder needs manual delivery.`;
    return recordFailure(reason);
  };

  return overdueGroups.reduce((state, f) => state && typeof state.then === 'function'
    ? state.then((resolved) => processReminder(resolved, f)) : processReminder(state, f), nextDb);
}

export function followUpLevel(db, reminder, at = today()) {
  const days = Math.floor((new Date(at) - new Date(reminder.oldest)) / 864e5);
  const isUpcoming = Boolean(reminder?.upcoming || (reminder?.oldest && reminder.oldest >= at));
  const companyId = reminder?.company_id ?? reminder?.invoices?.[0]?.company_id ?? null;
  return followUpLevelsForCompany(db, companyId)
    .filter((level) => (!isUpcoming || level.reminder_timing === 'before' || Number(level.delay) < 0)
      && days >= (Number(level.delay) || 0))
    .sort((a, b) => (Number(b.delay) || 0) - (Number(a.delay) || 0))[0];
}

const currencyOf = (db, move) => {
  const currency = documentCurrency(db, move);
  if (!currency) throw new Error('Configure an invoice currency before preparing follow-ups');
  return currency.name;
};

/** Reminder text for one customer's overdue invoices, each amount with its currency. */
export const formatFollowUpTotals = (f) => f.totals.map(({ currency, amount }) => `${formatCurrency(amount, currency, '')} ${currency.name}`).join(', ');
export const followUpText = (db, f) => `${f.invoices.map((m) => `${m.name} (${m.invoice_date_due}): ${formatCurrency(m.amount_residual, documentCurrency(db, m), '')} ${currencyOf(db, m)}`.trim()).join('\n')}\nTotal: ${formatFollowUpTotals(f)}`;

/** Current open invoices and per-currency balances for a customer letter. */
export function followUpLetter(db, partnerId, companyId, at = today()) {
  const reminder = followUps(db, at, { companyId, ignoreNextActionDate: true }).flatMap(followUpCompanies).find((f) => f.partner_id === partnerId && f.company_id === companyId);
  if (!reminder) throw new Error('This customer has no overdue invoices');
  const level = followUpLevel(db, reminder, at);
  if (!level) throw new Error('No follow-up level applies to this customer');
  const partner = read(db, 'res.partner', partnerId);
  const { invoices, due, overdue } = partnerReceivableLines(db, partnerId, companyId, at, { upcoming: reminder.upcoming });
  return {
    reminder,
    level,
    invoices,
    due,
    overdue,
    subject: followUpLevelSubject(db, level, partner),
    message: followUpLevelMessage(db, level, partner),
  };
}

/** The automatic and manual email share the same subject and introductory text. */
export function followUpEmail(db, reminder, level, partner, { joinInvoices } = {}) {
  const attachInvoices = joinInvoices !== undefined ? Boolean(joinInvoices) : level?.join_invoices !== false;
  const invoiceIds = attachInvoices
    ? [...new Set((reminder?.invoices ?? []).filter((m) => m.id && Number(m.amount_residual) > 0 && m.move_type === 'out_invoice').map((m) => m.id))]
    : [];
  return {
    to: partner.email.trim(),
    subject: followUpLevelSubject(db, level, partner),
    text: `${followUpLevelMessage(db, level, partner)}\n${followUpText(db, reminder)}`.trim(),
    joinInvoices: attachInvoices,
    invoiceIds,
  };
}

const manualFollowUpGroups = (db, scope, partnerId, at, reminder, companyId, { ignoreNextActionDate = true } = {}) => {
  const allowed = new Set(search(scope, 'account.move').map((move) => move.id));
  const f = followUps(db, at, { companyId: companyId ?? reminder?.company_id ?? null, ignoreNextActionDate }).find((x) => x.partner_id === partnerId);
  if (!f) throw new Error('This customer has no overdue invoices');
  const allGroups = followUpCompanies({ ...f, invoices: f.invoices.filter((invoice) => allowed.has(invoice.id)) });
  const targetCompany = companyId ?? reminder?.company_id ?? null;
  const groups = targetCompany ? allGroups.filter((g) => g.company_id === targetCompany) : allGroups;
  if (!groups.length) throw new Error('This customer has no overdue invoices');
  return groups;
};

/** Record preparation without claiming that the email was sent. */
export function openManualFollowUp(db, partnerId, at = today(), { scope = db, reminder = null, companyId = null, ignoreNextActionDate = true } = {}) {
  const groups = manualFollowUpGroups(db, scope, partnerId, at, reminder, companyId, { ignoreNextActionDate });
  return groups.reduce((next, part) => {
    const partner = read(scope, 'res.partner', partnerId) ?? read(next, 'res.partner', partnerId);
    const level = followUpLevel(scope, part, at);
    const draft = partner?.email?.trim() ? followUpEmail(scope, part, level, partner).text : followUpText(scope, part);
    return postNote(next, 'res.partner', partnerId, `Payment reminder opened in mail app:\n${draft}`, reminderSource(part));
  }, db);
}

/** Record a reminder confirmed sent by hand. */
export function logManualFollowUp(db, partnerId, at = today(), { scope = db, reminder = null, companyId = null, channel = 'email', nextLevelBaseDate = null, ignoreNextActionDate = true, advanceLevel = true, pendingLetter = false, sentContent = null } = {}) {
  if (!['email', 'sms', 'phone', 'letter', 'whatsapp'].includes(channel)) throw new Error('Invalid reminder channel');
  if (channel === 'email' && !read(db, 'res.partner', partnerId)?.email?.trim()) {
    throw new Error('A customer email address is required to send an email reminder');
  }
  const groups = manualFollowUpGroups(db, scope, partnerId, at, reminder, companyId, { ignoreNextActionDate });
  if (channel === 'sms') {
    return groups.reduce((state, part) => {
      const level = followUpLevel(scope, part, at);
      const queued = queueFollowUpSms(state, read(state, 'res.partner', partnerId), part, level, at);
      return applyFollowUpReminder(queued, scope, partnerId, [part], at, channel, nextLevelBaseDate, {
        advanceLevel,
        pendingLetter,
        sentContent: sentContent ?? followUpSmsText(scope, part, level),
      });
    }, db);
  }
  return applyFollowUpReminder(db, scope, partnerId, groups, at, channel, nextLevelBaseDate, { advanceLevel, pendingLetter, sentContent });
}

const followUpStatusIndexCache = new WeakMap();
const followUpDataIndexCache = new WeakMap();

function followUpDataIndex(db) {
  if (!db?.records || typeof db.records !== 'object') return null;
  let index = followUpDataIndexCache.get(db.records);
  if (!index) {
    const outInvoicesByKey = new Map();
    const outRefundsByKey = new Map();
    const movesById = new Map();
    const reversalsByEntryId = new Map();
    const paymentAppMoves = new Map();
    const pushTo = (map, key, val) => {
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      list.push(val);
    };

    for (const m of db.records['account.move'] ?? []) {
      movesById.set(m.id, m);
      if (m.active === false) continue;
      const compId = m.company_id ?? 1;
      if (m.state === 'posted') {
        if (m.move_type === 'out_invoice' && !m.exclude_from_followup) {
          pushTo(outInvoicesByKey, `${compId}:${m.partner_id}`, m);
        } else if (m.move_type === 'out_refund' && !m.exclude_from_followup) {
          pushTo(outRefundsByKey, `${compId}:${m.partner_id}`, m);
        } else if (m.move_type === 'entry' && m.reversed_entry_id) {
          pushTo(reversalsByEntryId, m.reversed_entry_id, m);
        }
      }
      if (m.payments?.length) {
        const seenPayMoves = new Set();
        for (const p of m.payments) {
          if (p?.move_id && !seenPayMoves.has(p.move_id)) {
            seenPayMoves.add(p.move_id);
            pushTo(paymentAppMoves, p.move_id, m);
          }
        }
      }
    }

    const paymentsByKey = new Map();
    for (const p of db.records['account.payment'] ?? []) {
      if (p.active === false || !p.move_id || !['posted', 'reversed'].includes(p.state) || p.partner_type !== 'customer') continue;
      pushTo(paymentsByKey, `${p.company_id ?? 1}:${p.partner_id}`, p);
    }

    index = {
      outInvoicesByKey,
      outRefundsByKey,
      movesById,
      reversalsByEntryId,
      paymentAppMoves,
      paymentsByKey,
      partnerReminders: new Map(),
    };
    followUpDataIndexCache.set(db.records, index);
  }
  return index;
}

function partnerReminderForStatus(db, partnerId, companyId, at) {
  const activeComp = getActiveCompany();
  if (activeComp && companyId !== activeComp) return null;
  const index = followUpDataIndex(db);
  if (!index) return null;
  const cacheKey = `${companyId}:${at}:${activeComp ?? ''}:${partnerId}`;
  if (index.partnerReminders.has(cacheKey)) return index.partnerReminders.get(cacheKey);

  const key = `${companyId}:${partnerId}`;
  const rawInvoices = (index.outInvoicesByKey.get(key) ?? []).filter((m) => !m.invoice_date || m.invoice_date <= at);
  if (!rawInvoices.length) {
    index.partnerReminders.set(cacheKey, null);
    return null;
  }

  const levels = followUpLevelsForCompany(db, companyId);
  const minNegative = levels.reduce((min, l) => Math.min(min, Number(l.delay) || 0), 0);
  const beforeCutoff = minNegative < 0 ? addDays(at, -minNegative) : null;
  const bucketDue = (dueDate) => classifyDue(dueDate, at, beforeCutoff);

  const group = { partnerId, companyId, overdueDebits: [], upcomingDebits: [], credits: new Map(), overdueNet: 0, upcomingNet: 0 };
  for (const m of rawInvoices) addInvoiceToFollowUpGroup(db, group, m, at, bucketDue);
  if (!group.overdueDebits.length && !group.upcomingDebits.length) {
    index.partnerReminders.set(cacheKey, null);
    return null;
  }

  const addCredit = (partner, date, amount, document = null) => {
    if (partner !== partnerId || !(amount < 0) || !document || document.exclude_from_followup) return;
    if ((document.company_id ?? 1) !== companyId) return;
    const prev = group.credits.get(document.id) ?? { document, date, companyAmount: 0 };
    prev.companyAmount += amount;
    group.credits.set(document.id, prev);
  };

  for (const refund of index.outRefundsByKey.get(key) ?? []) {
    if ((refund.date ?? refund.invoice_date) <= at) {
      const m = { ...refund, amount_total: total(refund, db) };
      for (const due of openInstallments(db, m, 'receivable', at)) addCredit(m.partner_id, due.date, -due.amount, m);
    }
  }
  for (const payment of index.paymentsByKey.get(key) ?? []) {
    if (payment.date > at || payment.payment_type !== 'inbound') continue;
    const reversal = (index.reversalsByEntryId.get(payment.move_id) ?? [])
      .find((m) => (!activeComp || (m.company_id ?? 1) === activeComp) && (m.company_id ?? 1) === companyId);
    if (reversal && (reversal.date ?? reversal.invoice_date) <= at) continue;
    const entry = index.movesById.get(payment.move_id);
    const bookedCredit = (entry?.line_ids ?? [])
      .filter((l) => l.partner_id === payment.partner_id && read(db, 'account.account', l.account_id)?.account_type === 'asset_receivable')
      .reduce((sum, l) => sum + ((Number(l.credit) || 0) - (Number(l.debit) || 0)), 0);
    const appMoves = (index.paymentAppMoves.get(payment.move_id) ?? [])
      .filter((m) => (!activeComp || (m.company_id ?? 1) === activeComp) && (m.company_id ?? 1) === companyId);
    const applied = appMoves.reduce((sum, m) => (
      sum + (m.payments ?? []).filter((p) => p.move_id === payment.move_id && applicationActiveAt(db, p, m, at)).reduce((n, p) => n + appliedValue(db, m, p), 0)
    ), 0);
    const remaining = round(Math.abs(bookedCredit) - applied);
    if (remaining > 0) addCredit(payment.partner_id, payment.date, -remaining, entry);
  }

  const evalGroup = evaluateFollowUpGroup(db, group, levels, at);
  const reminder = evalGroup ? { oldest: oldestOverdueDate(evalGroup.debits), upcoming: !evalGroup.hasOverdue, company_id: companyId } : null;
  index.partnerReminders.set(cacheKey, reminder);
  return reminder;
}

function followUpReminderMap(db, companyId, at) {
  if (!db?.records || typeof db.records !== 'object') return new Map();
  let byKey = followUpStatusIndexCache.get(db.records);
  if (!byKey) {
    byKey = new Map();
    followUpStatusIndexCache.set(db.records, byKey);
  }
  const key = `${companyId}:${at}:${getActiveCompany() ?? ''}`;
  let map = byKey.get(key);
  if (!map) {
    map = new Map();
    for (const part of followUps(db, at, { ignoreNextActionDate: true, companyId }).flatMap(followUpCompanies)) {
      if (part.company_id === companyId) map.set(part.partner_id, part);
    }
    byKey.set(key, map);
  }
  return map;
}

/** Whether a partner's follow-up reminder for `companyId` is postponed beyond `at`. */
export function isPartnerFollowUpPostponed(db, partner, companyId = null, at = today()) {
  if (!partner) return false;
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  const line = partnerFollowUp(partner, cId);
  return Boolean(line?.followup_next_action_date && line.followup_next_action_date > at && line.followup_postponed !== false);
}

/**
 * Compute a partner's Odoo follow-up status for `companyId` at `at`:
 * `'in_need_of_action' | 'with_overdue_invoices' | 'no_action_needed'`.
 */
export function partnerFollowUpStatus(db, partner, companyId = null, at = today()) {
  if (!partner || !db) return 'no_action_needed';
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  const compLine = partnerFollowUp(partner, cId);
  if (compLine?.no_followup || compLine?.followup_status === 'no_action_needed') return 'no_action_needed';
  if (!partner.id) return 'no_action_needed';
  let reminder;
  try {
    reminder = partnerReminderForStatus(db, partner.id, cId, at);
  } catch (err) {
    if (/configure.*currency/i.test(err?.message)) return 'no_action_needed';
    throw err;
  }
  if (!reminder) return 'no_action_needed';
  if (compLine?.followup_next_action_date && compLine.followup_next_action_date > at) return 'with_overdue_invoices';
  const level = followUpLevel(db, reminder, at);
  if (!level) return 'with_overdue_invoices';
  const sameCycle = (compLine?.followup_oldest_date ?? null) === (reminder.oldest ?? null);
  const alreadySentLevel = sameCycle && compLine?.followup_level_delay != null
    && Number(compLine.followup_level_delay) >= Number(level.delay)
    && compLine?.followup_delivery_state === 'sent'
    && !compLine?.followup_pending_letter;
  return alreadySentLevel ? 'with_overdue_invoices' : 'in_need_of_action';
}

const normalizePartnerIds = (partnerIds) => {
  const list = Array.isArray(partnerIds) ? partnerIds : [partnerIds];
  return [...new Set(list.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
};

/** Postpone the next reminder date for one or more partners on `companyId`. */
export function postponeFollowUp(db, partnerIds, nextActionDate, { companyId = null, at = today() } = {}) {
  const ids = normalizePartnerIds(partnerIds);
  if (!ids.length) throw new Error('Select at least one customer first');
  const date = String(nextActionDate ?? '').trim();
  if (!validDate(date)) throw new Error('Next reminder date must be a valid date');
  if (date <= at) throw new Error('Choose a future date to postpone the reminder');
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  let nextDb = db;
  for (const id of ids) {
    const partner = read(nextDb, 'res.partner', id);
    if (!partner) throw new Error('Customer not found');
    const prevDate = partnerFollowUp(partner, cId)?.followup_next_action_date ?? null;
    nextDb = write(nextDb, 'res.partner', id, {
      followup_lines: updatePartnerFollowUp(partner, cId, { followup_next_action_date: date, followup_postponed: true }).followup_lines,
    });
    if (prevDate !== date) {
      nextDb = postNote(nextDb, 'res.partner', id, `Follow-up postponed until ${date}.`);
    }
  }
  return nextDb;
}

/** Clear the postponed next reminder date for one or more partners on `companyId`. */
export function unpostponeFollowUp(db, partnerIds, { companyId = null, at = today() } = {}) {
  const ids = normalizePartnerIds(partnerIds);
  if (!ids.length) throw new Error('Select at least one customer first');
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  let nextDb = db;
  for (const id of ids) {
    const partner = read(nextDb, 'res.partner', id);
    if (!partner) throw new Error('Customer not found');
    if (!isPartnerFollowUpPostponed(nextDb, partner, cId, at)) continue;
    nextDb = write(nextDb, 'res.partner', id, {
      followup_lines: updatePartnerFollowUp(partner, cId, { followup_next_action_date: null, followup_postponed: false }).followup_lines,
    });
    nextDb = postNote(nextDb, 'res.partner', id, 'Follow-up unpostponed.');
  }
  return nextDb;
}

const FOLLOWUP_STATUS_LABELS = {
  in_need_of_action: 'In need of action',
  with_overdue_invoices: 'With overdue invoices',
  no_action_needed: 'No action needed',
  postponed: 'Postponed',
};

/** Compute structured follow-up report rows and level/status summary for `allowed` companies at `at`. */
export function followUpReportData(db, allowed, statusFilter = 'all', at = today()) {
  const reportDate = agedReportDate(at);
  const allowedSet = new Set(allowed);
  const allFollowUps = followUps(db, reportDate, { ignoreNextActionDate: true });
  const companyBalances = new Map();
  for (const cId of allowed) {
    companyBalances.set(cId, companyReceivableLines(db, cId, reportDate));
  }

  const companyGroups = new Map();
  const statusMap = new Map();
  const levelMap = new Map();
  const grandByCurrency = new Map();
  let totalCount = 0;

  const accumulateCurrency = (map, key, label, compCurr, due, overdue) => {
    let entry = map.get(key);
    if (!entry) {
      entry = { key, label, count: 0, totalsByCurrency: new Map() };
      map.set(key, entry);
    }
    entry.count += 1;
    const currKey = compCurr?.id ?? 'default';
    const prev = entry.totalsByCurrency.get(currKey) ?? { currency: compCurr, due: 0, overdue: 0 };
    entry.totalsByCurrency.set(currKey, {
      currency: compCurr,
      due: roundCurrency(prev.due + due, compCurr),
      overdue: roundCurrency(prev.overdue + overdue, compCurr),
    });
  };

  for (const f of allFollowUps) {
    for (const part of followUpCompanies(f)) {
      const cId = part.company_id ?? part.invoices[0]?.company_id ?? 1;
      if (!allowedSet.has(cId)) continue;
      const partner = read(db, 'res.partner', part.partner_id);
      const status = partnerFollowUpStatus(db, partner, cId, reportDate);
      const postponed = isPartnerFollowUpPostponed(db, partner, cId, reportDate);
      if (statusFilter === 'in_need_of_action' && status !== 'in_need_of_action') continue;
      if (statusFilter === 'postponed' && !postponed) continue;

      const compCurr = companyCurrencyRecord(db, cId);
      const info = companyBalances.get(cId)?.get(part.partner_id) ?? partnerReceivableLines(db, part.partner_id, cId, reportDate);
      const level = followUpLevel(db, part, reportDate);
      const levelName = level ? followUpLevelName(level) : null;
      const compLine = partnerFollowUp(partner, cId);
      const displayStatusKey = postponed ? 'postponed' : status;
      const displayStatusLabel = FOLLOWUP_STATUS_LABELS[displayStatusKey] ?? displayStatusKey;

      const row = {
        ...part,
        companyId: cId,
        partner,
        compLine,
        compCurr,
        info,
        level,
        levelName,
        status,
        postponed,
        displayStatusKey,
        displayStatusLabel,
      };
      if (!companyGroups.has(cId)) companyGroups.set(cId, []);
      companyGroups.get(cId).push(row);

      totalCount += 1;
      accumulateCurrency(statusMap, displayStatusKey, displayStatusLabel, compCurr, info.total_due, info.total_overdue);
      accumulateCurrency(levelMap, level?.id ?? 'none', levelName ?? 'No Follow-up Level', compCurr, info.total_due, info.total_overdue);
      const gKey = compCurr?.id ?? 'default';
      const gPrev = grandByCurrency.get(gKey) ?? { currency: compCurr, due: 0, overdue: 0 };
      grandByCurrency.set(gKey, {
        currency: compCurr,
        due: roundCurrency(gPrev.due + info.total_due, compCurr),
        overdue: roundCurrency(gPrev.overdue + info.total_overdue, compCurr),
      });
    }
  }

  return {
    at: reportDate,
    companyGroups,
    statusSummary: [...statusMap.values()].map((s) => ({ ...s, totals: [...s.totalsByCurrency.values()] })),
    levelSummary: [...levelMap.values()].map((l) => ({ ...l, totals: [...l.totalsByCurrency.values()] })),
    totalCount,
    grandTotals: [...grandByCurrency.values()],
  };
}

/**
 * Batch-process follow-ups for `partnerIds` on `companyId`, reusing single-partner follow-up
 * helpers (`followUpLevel`, `followUpLetter`, `followUpEmail`, `logManualFollowUp`,
 * `queueFollowUpSms`, `ensureFollowUpActivity`, `applyFollowUpReminder`).
 * Returns `{ db, results, summary }`.
 */
export async function processFollowUps(db, partnerIds, {
  companyId = null,
  at = today(),
  deliverEmail = null,
  ignoreNextActionDate = false,
} = {}) {
  const ids = normalizePartnerIds(partnerIds);
  if (!ids.length) throw new Error('Select at least one customer first');
  const cId = companyId ?? db?.settings?.current_company_id ?? 1;
  const dueReminders = followUpReminderMap(db, cId, at);
  let nextDb = db;
  const results = [];

  for (const id of ids) {
    const partner = read(nextDb, 'res.partner', id);
    if (!partner) {
      results.push({ partnerId: id, partnerName: `#${id}`, companyId: cId, status: 'skipped', reason: 'Customer not found', actions: [] });
      continue;
    }
    const compLine = partnerFollowUp(partner, cId);
    if (compLine?.no_followup || compLine?.followup_status === 'no_action_needed') {
      results.push({ partnerId: id, partnerName: partner.name, companyId: cId, status: 'skipped', reason: 'Excluded from follow-ups', actions: [] });
      continue;
    }
    if (!ignoreNextActionDate && compLine?.followup_next_action_date && compLine.followup_next_action_date > at) {
      results.push({ partnerId: id, partnerName: partner.name, companyId: cId, status: 'skipped', reason: 'Postponed', nextActionDate: compLine.followup_next_action_date, actions: [] });
      continue;
    }
    const reminder = dueReminders.get(id);
    if (!reminder) {
      results.push({ partnerId: id, partnerName: partner.name, companyId: cId, status: 'skipped', reason: 'This customer has no overdue invoices', actions: [] });
      continue;
    }
    const level = followUpLevel(nextDb, reminder, at);
    if (!level) {
      results.push({ partnerId: id, partnerName: partner.name, companyId: cId, status: 'skipped', reason: 'No follow-up level applies to this customer', actions: [] });
      continue;
    }
    const levelName = followUpLevelName(level);
    const sameCycle = (compLine?.followup_oldest_date ?? null) === (reminder.oldest ?? null);
    const alreadySentLevel = sameCycle && compLine?.followup_level_delay != null
      && Number(compLine.followup_level_delay) >= Number(level.delay)
      && compLine?.followup_delivery_state === 'sent'
      && !compLine?.followup_pending_letter;
    if (alreadySentLevel) {
      results.push({ partnerId: id, partnerName: partner.name, companyId: cId, levelId: level.id, levelName, status: 'skipped', reason: 'Already processed for current follow-up level', actions: [] });
      continue;
    }

    const channels = levelChannels(level);
    const wantsEmail = channels.includes('email');
    const wantsSms = channels.includes('sms');
    const wantsLetter = channels.includes('letter');
    const wantsPhone = channels.includes('phone');
    const wantsActivity = Boolean(level.create_activity);
    if (!channels.length && !wantsActivity) {
      results.push({ partnerId: id, partnerName: partner.name, companyId: cId, levelId: level.id, levelName, status: 'failed', reason: 'No delivery action is configured for this follow-up level.', actions: [] });
      continue;
    }

    const actions = [];
    const errors = [];
    const pendingManual = [];
    let appliedLevel = false;
    let refreshError = null;
    let delivered = false;

    // One partner's failure is recorded as that partner's result; actions already completed stay in `nextDb`.
    try {
      // The SMS or email for this level and cycle may already be recorded by an earlier scheduled or partial run.
      const smsAlreadyQueued = wantsSms
        && compLine?.followup_sms_level_delay != null
        && Number(compLine.followup_sms_level_delay) >= Number(level.delay)
        && (compLine.followup_sms_oldest_date ?? null) === (reminder.oldest ?? null);
      const emailAlreadySent = wantsEmail && (
        (compLine?.followup_email_level_delay != null
          && Number(compLine.followup_email_level_delay) >= Number(level.delay)
          && (compLine.followup_email_oldest_date ?? null) === (reminder.oldest ?? null))
        || (compLine?.followup_last_level === level.id
          && compLine?.followup_channel === 'sms'
          && compLine?.followup_delivery_outcome === 'failed'
          && (compLine.followup_oldest_date ?? null) === (reminder.oldest ?? null))
      );
      let smsQueued = smsAlreadyQueued;

      if (wantsSms && !smsAlreadyQueued) {
        try {
          if (wantsEmail && !emailAlreadySent) {
            nextDb = queueFollowUpSms(nextDb, read(nextDb, 'res.partner', id), reminder, level, at, true);
            smsQueued = true;
          } else {
            nextDb = logManualFollowUp(nextDb, id, at, {
              scope: nextDb,
              reminder,
              companyId: cId,
              channel: 'sms',
              ignoreNextActionDate: true,
              advanceLevel: !(wantsLetter || wantsPhone),
              pendingLetter: wantsLetter,
            });
            appliedLevel = !(wantsLetter || wantsPhone);
          }
          actions.push('sms');
        } catch (err) {
          errors.push(err?.message ?? String(err));
        }
      }

      if (wantsEmail && !emailAlreadySent) {
        const currentPartner = read(nextDb, 'res.partner', id);
        if (!currentPartner?.email?.trim()) {
          errors.push('A customer email address is required to send an email reminder');
        } else if (!deliverEmail) {
          errors.push('Email requires the server.');
        } else {
          try {
            const letter = followUpLetter(nextDb, id, cId, at);
            const email = followUpEmail(nextDb, letter.reminder, letter.level, currentPartner);
            const staged = logManualFollowUp(nextDb, id, at, {
              scope: nextDb,
              reminder: letter.reminder,
              companyId: cId,
              channel: 'email',
              ignoreNextActionDate: true,
              advanceLevel: !(wantsLetter || wantsPhone),
              pendingLetter: wantsLetter,
              sentContent: letter.message,
            });
            const out = await deliverEmail(email, { db: nextDb, stagedDb: staged, partner: currentPartner, reminder: letter.reminder, level: letter.level, companyId: cId, pendingLetter: wantsLetter });
            if (out && typeof out === 'object' && out.serverHandled) {
              nextDb = out.db ?? nextDb;
              actions.push('email');
              appliedLevel = !(wantsLetter || wantsPhone);
              if (out.refreshError) refreshError = out.refreshError;
            } else if (out === undefined || (typeof out === 'number' && Number.isInteger(out) && out >= 0) || (out && typeof out === 'object' && out.status === 'sent')) {
              nextDb = staged;
              actions.push('email');
              appliedLevel = !(wantsLetter || wantsPhone);
            } else if (out && typeof out === 'object' && out.status === 'outbox_only') {
              errors.push(out.reason?.trim() || 'Automatic email delivery is not configured.');
            } else {
              errors.push('Mail transport returned an invalid delivery result');
            }
          } catch (err) {
            delivered = Boolean(err?.delivered);
            errors.push(err?.message ?? String(err));
          }
        }
        if (!appliedLevel && smsQueued && !delivered) {
          // The SMS is done but the email is not: keep the level retryable and remember that the SMS must not be queued again.
          const current = read(nextDb, 'res.partner', id);
          nextDb = write(nextDb, 'res.partner', id, {
            followup_lines: updatePartnerFollowUp(current, cId, {
              followup_sms_level_delay: Number(level.delay),
              followup_sms_oldest_date: reminder.oldest ?? null,
              followup_date: at,
              followup_channel: 'email',
              followup_delivery_state: 'not_sent',
              followup_delivery_outcome: 'failed',
            }).followup_lines,
          });
        }
      }

      // A successful server send with a failed refresh leaves this snapshot stale. Do not
      // perform further writes or actions until the caller has reloaded the database.
      if (refreshError || delivered) {
        results.push({ partnerId: id, partnerName: partner.name, companyId: cId, levelId: level.id, levelName,
          status: errors.length ? 'failed' : 'processed', actions, refreshError, ...(delivered ? { delivered: true } : {}),
          ...(errors.length ? { reason: errors.join('; ') } : {}) });
        break;
      }

      // Letters and calls are manual: the level only advances once the operator confirms the print or call.
      if (wantsLetter) {
        followUpLetter(nextDb, id, cId, at);
        pendingManual.push('letter');
        actions.push('letter');
      }

      if (wantsPhone) {
        pendingManual.push('phone');
        actions.push('phone');
      }

      if (!channels.length && wantsActivity) {
        nextDb = applyFollowUpReminder(nextDb, nextDb, id, [reminder], at, null, null);
        appliedLevel = true;
      }

      if (wantsActivity) {
        const beforeActs = (nextDb.records?.['mail.activity'] ?? []).length;
        if (!appliedLevel) {
          nextDb = ensureFollowUpActivity(nextDb, id, reminder, level, at);
        }
        const afterActs = (nextDb.records?.['mail.activity'] ?? []).length;
        const activityProg = partnerFollowUp(read(nextDb, 'res.partner', id), cId);
        if (appliedLevel || afterActs > beforeActs || activityProg?.followup_activity_level === level.id) {
          actions.push('activity');
        }
      }
    } catch (err) {
      errors.push(err?.message ?? String(err));
    }

    const status = errors.length ? 'failed' : 'processed';
    results.push({
      partnerId: id,
      partnerName: partner.name,
      companyId: cId,
      levelId: level.id,
      levelName,
      status,
      actions,
      ...(pendingManual.length ? { pendingManual } : {}),
      ...(refreshError ? { refreshError } : {}),
      ...(errors.length ? { reason: errors.join('; ') } : {}),
    });
  }

  const summary = {
    total: results.length,
    processed: results.filter((r) => r.status === 'processed').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    failed: results.filter((r) => r.status === 'failed').length,
    emailed: results.filter((r) => r.actions.includes('email')).length,
    letters: results.filter((r) => r.actions.includes('letter')).length,
    sms: results.filter((r) => r.actions.includes('sms')).length,
    phone: results.filter((r) => r.actions.includes('phone')).length,
    activities: results.filter((r) => r.actions.includes('activity')).length,
    letterPartnerIds: results.filter((r) => r.actions.includes('letter')).map((r) => r.partnerId),
  };

  return { db: nextDb, results, summary };
}

/** Shared wizard specification for postponing customer follow-ups. */
export const postponeFollowUpWizardSpec = (at = today()) => ({
  title: 'Postpone Follow-ups',
  fields: [
    { name: 'date', type: 'date', label: 'Next Reminder', required: true, default: addDays(at, 7) },
  ],
});

const ALLOWED_FOLLOWUP_CAMPAIGN_FIELDS = new Set([
  'id', 'name', 'mailing_model', 'body', 'followup_sms', 'company_id',
  'followup_partner_id', 'followup_company_id', 'followup_level_id', 'followup_oldest',
  'stage_id', 'sent_date', 'sent', 'delivered', 'failed',
]);

const ALLOWED_FOLLOWUP_TRACE_FIELDS = new Set([
  'id', 'campaign_id', 'company_id', 'phone', 'name', 'res_model', 'res_id',
  'state', 'delivery_pending', 'attempted_at', 'error', 'date',
]);

/**
 * Whether a diff contains only validated follow-up SMS campaigns and traces.
 * Used to grant narrowly scoped sync permission to accounting users without granting general SMS Marketing write access.
 */
export function isFollowUpSmsDiff(diff, db) {
  if (!diff || typeof diff !== 'object') return false;
  if (diff.deletes?.['sms.campaign']?.length || diff.deletes?.['sms.trace']?.length || diff.deletes?.['phone.blacklist']?.length) {
    return false;
  }
  if (diff.upserts?.['phone.blacklist']?.length) return false;

  const campaigns = diff.upserts?.['sms.campaign'] ?? [];
  const traces = diff.upserts?.['sms.trace'] ?? [];
  if (!campaigns.length && !traces.length) return false;

  const banned = new Set(search(db, 'phone.blacklist').filter((b) => b.active !== false).map((b) => normalizePhone(b.number)));

  const existingCampaigns = new Map(search(db, 'sms.campaign').map((c) => [c.id, c]));
  const resultingCampaigns = new Map(existingCampaigns);
  const touched = new Set();
  for (const campaign of campaigns) {
    if (Object.keys(campaign).some((k) => !ALLOWED_FOLLOWUP_CAMPAIGN_FIELDS.has(k))) return false;
    const prior = existingCampaigns.get(campaign.id);
    if (campaign.followup_sms !== true || (prior && prior.followup_sms !== true)) return false;
    if (prior) {
      if ((campaign.delivered ?? 0) !== (prior.delivered ?? 0)) return false;
      if ((campaign.failed ?? 0) !== (prior.failed ?? 0)) return false;
      if ((campaign.sent ?? 0) !== (prior.sent ?? 0)) return false;
      if (campaign.stage_id !== prior.stage_id) return false;
      if (campaign.body !== prior.body) return false;
      if ((campaign.company_id ?? 1) !== (prior.company_id ?? 1)) return false;
    } else {
      if (campaign.mailing_model !== 'res.partner') return false;
      if ((campaign.delivered ?? 0) !== 0 || (campaign.failed ?? 0) !== 0) return false;
      if (campaign.stage_id !== 'sent') return false;
    }
    resultingCampaigns.set(campaign.id, campaign);
    touched.add(campaign.id);
  }

  const existingTraces = new Map(search(db, 'sms.trace').map((t) => [t.id, t]));
  const resultingTraces = new Map(existingTraces);
  for (const trace of traces) {
    if (Object.keys(trace).some((k) => !ALLOWED_FOLLOWUP_TRACE_FIELDS.has(k))) return false;
    const prior = existingTraces.get(trace.id);
    if (prior) {
      if (prior.campaign_id !== trace.campaign_id) return false;
      if (trace.state !== prior.state) return false;
      if ((trace.delivery_pending ?? false) !== (prior.delivery_pending ?? false)) return false;
      if ((trace.attempted_at ?? null) !== (prior.attempted_at ?? null)) return false;
      if ((trace.error ?? '') !== (prior.error ?? '')) return false;
      if (trace.phone !== prior.phone) return false;
      if (trace.res_model !== prior.res_model || trace.res_id !== prior.res_id) return false;
      if (trace.state === 'outgoing' && banned.has(normalizePhone(trace.phone))) return false;
    } else {
      if (existingCampaigns.has(trace.campaign_id)) return false;
      if (trace.state !== 'outgoing') return false;
      if (trace.delivery_pending !== true) return false;
      if (trace.attempted_at != null) return false;
      if (trace.error) return false;
      if (trace.res_model !== 'res.partner') return false;
      if (banned.has(normalizePhone(trace.phone))) return false;
    }
    resultingTraces.set(trace.id, trace);
    touched.add(trace.campaign_id);
  }

  const at = today();
  const groups = followUps(db, at).flatMap(followUpCompanies);
  for (const id of touched) {
    const campaign = resultingCampaigns.get(id);
    if (!campaign || campaign.followup_sms !== true || campaign.mailing_model !== 'res.partner') return false;
    const campaignTraces = [...resultingTraces.values()].filter((trace) => trace.campaign_id === id);
    if (!campaignTraces.length) return false;
    for (const trace of campaignTraces) {
      const partner = read(db, 'res.partner', trace.res_id);
      const group = groups.find((f) => f.partner_id === trace.res_id && f.company_id === (campaign.company_id ?? 1) && !f.upcoming);
      const level = group && followUpLevel(db, group, at);
      if (trace.res_model !== 'res.partner' || !partner || !group || !level?.send_sms) return false;
      const phone = normalizePhone(partner.mobile || partner.phone);
      if (!phone || trace.phone !== phone || campaign.body !== followUpSmsText(db, group, level)) return false;
      if (banned.has(phone)) return false;
    }
  }

  return true;
}


/** Analytic entries included in an actuals calculation. */
export function analyticActualLines(db, period = {}) {
  return search(db, 'account.analytic.line').filter((line) => {
    if (!analyticLineAccountIds(line).length || (period.from && line.date < period.from) || (period.to && line.date > period.to)) return false;
    if (period.company_id != null && (line.company_id ?? 1) !== period.company_id) return false;
    if (period.account_id != null && !analyticLineAccountIds(line).includes(period.account_id)) return false;
    if (period.general_account && !(read(db, 'account.account', line.general_account)?.code ?? '').startsWith(period.general_account)) return false;
    const move = line.move_id && read(db, 'account.move', line.move_id);
    return (!line.move_id && !period.posted_only) || ((move?.state === 'posted' || (period.reviewMode === 'all' && move?.state === 'draft')) && (move.company_id ?? 1) === (line.company_id ?? 1));
  });
}

/** An analytic line's amount in the reporting company's currency, translated at the line's accounting date. */
export const analyticReportAmount = (db, line) => {
  const amount = Number(line.amount) || 0;
  return amount === 0 ? 0 : reportingBookedAmount(db, line, amount);
};

/**
 * Actual amount per analytic account from posted invoice/bill lines (income positive, costs negative). Every analytic
 * item counts, balance sheet ones included (both sides of a purchase accrual net to zero), as an Odoo 20 analytic
 * account's balance (analytic/models/analytic_account.py `_compute_debit_credit_balance`, no account-type filter).
 * Budgets count P&L items only (analyticplus.js isProfitLossAnalyticItem, as Odoo): the Analytic Items list with its
 * default "P&L Accounts" filter reconciles to a budget's Achieved.
 */
export function analyticActuals(db, period = {}) {
  const totals = new Map();
  for (const line of analyticActualLines(db, period)) {
    for (const id of analyticLineAccountIds(line)) {
      if (period.account_id != null && id !== period.account_id) continue;
      totals.set(id, round((totals.get(id) ?? 0) + analyticReportAmount(db, line)));
    }
  }
  return totals;
}

const includedJournalIds = (group, db) => (db.records['account.journal'] ?? []).filter((journal) => journal.journal_group_id === group.id).map((journal) => journal.id);

export const financeModels = {
  'account.journal.group': {
    label: 'Multi-Ledger',
    emptyHelp: { title: 'Ledger group allows managing multiple accounting standards.' },
    views: ['list'],
    fields: {
      name: { type: 'char', label: 'Ledger group', placeholder: 'e.g. CONSO, IFRS, ...', required: true },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle', hidden: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true, hidden: true },
      journal_ids: { type: 'many2many', relation: 'account.journal', label: 'Included Journals', compute: includedJournalIds, domain: (journal, record) => !journal.company_id || journal.company_id === record.company_id },
      included_journal_ids: { type: 'many2many', relation: 'account.journal', label: 'Included Journals', compute: includedJournalIds, hidden: true },
    },
    defaults: () => ({ sequence: 10 }),
    createDefaults: (db) => ({ company_id: db.settings?.current_company_id ?? 1 }),
    onCreate: (db, group, _before, vals) => (vals.journal_ids ?? []).reduce((next, id) => write(next, 'account.journal', id, { journal_group_id: group.id }), db),
    onWrite: (db, group, _before, vals) => vals.journal_ids === undefined ? db : (db.records['account.journal'] ?? []).reduce((next, journal) => {
      const target = vals.journal_ids.includes(journal.id) ? group.id : journal.journal_group_id === group.id ? null : journal.journal_group_id;
      return target === journal.journal_group_id ? next : write(next, 'account.journal', journal.id, { journal_group_id: target });
    }, db),
    onUnlink: (db, group) => (db.records['account.journal'] ?? []).reduce((next, journal) => journal.journal_group_id === group.id ? write(next, 'account.journal', journal.id, { journal_group_id: null }) : next, db),
    guard: (db, before, record, _ctx, vals) => {
      if ((!before || record.name !== before.name) && (db.records['account.journal.group'] ?? []).some((group) => group.id !== record.id && group.name === record.name)) return 'A Ledger group name must be unique.';
      const journalIds = vals?.journal_ids !== undefined ? vals.journal_ids : includedJournalIds(record, db);
      return journalIds.some((id) => {
        const journal = read(db, 'account.journal', id);
        return !journal || (journal.company_id && journal.company_id !== record.company_id);
      }) ? 'Select journals belonging to this company or shared journals' : null;
    },
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || a.id - b.id,
    list: ['sequence', 'name', 'journal_ids'],
    listFields: {
      sequence: { widget: 'handle', label: '' },
      journal_ids: { widget: 'many2many_tags', optional: 'show' },
    },
    searchFields: ['name'],
    form: { title: 'name', hideTitle: true, groups: [['name', 'journal_ids']] },
  },
  'account.followup.level': {
    label: 'Follow-up Levels',
    views: ['list', 'kanban'],
    fields: {
      display_name: { type: 'char', label: 'Level', hidden: true, compute: (r) => followUpLevelName(r) },
      display_delay: {
        type: 'integer',
        label: 'Due Days',
        required: true,
        help: 'The number of days after or before the due date of the invoice to wait before sending the reminder.',
      },
      reminder_timing: {
        type: 'selection',
        label: 'Reminder Timing',
        required: true,
        options: [['before', 'before'], ['after', 'after']],
        help: 'Indicates whether the reminder should be sent before or after the invoice due date.',
      },
      delay: { type: 'integer', label: 'Days Overdue', hidden: true },
      send_email: { type: 'boolean', label: 'Email' },
      send_sms: { type: 'boolean', label: 'SMS' },
      print_letter: { type: 'boolean', label: 'Print Letter' },
      join_invoices: {
        type: 'boolean',
        label: 'Attach Invoices',
        hideWhen: (r) => !r?.send_email && !r?.print_letter,
        help: 'Attach the open overdue invoices to the follow-up email.',
      },
      auto_execute: {
        type: 'boolean',
        label: 'Automatic',
        help: 'Automatically execute this follow-up level when due.',
      },
      mail_template_id: {
        type: 'many2one',
        relation: 'mail.template',
        label: 'Content Template',
        domain: (tpl, level) => (!tpl?.model || tpl.model === 'res.partner') && (!tpl?.company_id || !level?.company_id || tpl.company_id === level.company_id),
        hideWhen: (r) => !r?.send_email && !r?.print_letter,
      },
      sms_template_id: {
        type: 'many2one',
        relation: 'sms.template',
        label: 'SMS Template',
        domain: (tpl) => !tpl?.model || tpl.model === 'res.partner',
        hideWhen: (r) => !r?.send_sms,
      },
      sms_message: { type: 'text', label: 'SMS Text', hideWhen: (r) => !r?.send_sms },
      create_activity: { type: 'boolean', label: 'Schedule Activity' },
      activity_default_responsible_type: {
        type: 'selection',
        label: 'Responsible',
        required: true,
        options: [
          ['followup', 'Reminder Responsible'],
          ['salesperson', 'Salesperson'],
          ['account_manager', 'Account Manager'],
        ],
        hideWhen: (r) => !r?.create_activity,
        help: 'Determine who will be assigned to the activity:\n- Follow-up Responsible (default)\n- Salesperson: Sales Person defined on the invoice\n- Account Manager: Sales Person defined on the customer',
      },
      activity_type_id: {
        type: 'selection',
        label: 'Activity Type',
        options: ACTIVITY_TYPES,
        required: (r) => Boolean(r?.create_activity),
        hideWhen: (r) => !r?.create_activity,
      },
      activity_summary: {
        type: 'char',
        label: 'Summary',
        required: (r) => Boolean(r?.create_activity),
        hideWhen: (r) => !r?.create_activity,
      },
      activity_note: {
        type: 'text',
        label: 'Note',
        placeholder: 'Activity Notes',
        hideWhen: (r) => !r?.create_activity,
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
      // Legacy stored fields kept for compatibility with existing records and follow-up channel/body readers.
      name: { type: 'char', label: 'Level', hidden: true, readonly: true },
      channel: { type: 'selection', label: 'Automatic Delivery', options: [['email', 'Email'], ['sms', 'SMS'], ['phone', 'Phone'], ['letter', 'Letter']], hidden: true },
      message: {
        type: 'text',
        label: 'Email Message',
        placeholder: 'Optional email reminder message',
        hideWhen: (r) => !r?.send_email || Boolean(r?.mail_template_id),
      },
    },
    defaults: () => ({
      display_delay: 15,
      reminder_timing: 'after',
      delay: 15,
      send_email: true,
      send_sms: false,
      print_letter: false,
      join_invoices: true,
      auto_execute: true,
      create_activity: false,
      activity_default_responsible_type: 'followup',
    }),
    createDefaults: (db) => ({ company_id: db.settings?.current_company_id ?? 1 }),
    prepareCreate(db, vals) {
      const next = { ...vals };
      if (next.display_delay === undefined && next.delay != null) {
        const raw = Number(next.delay) || 0;
        next.display_delay = Math.abs(Math.trunc(raw));
        if (next.reminder_timing === undefined) next.reminder_timing = raw < 0 ? 'before' : 'after';
      }
      if (next.send_email === undefined && next.channel !== undefined) {
        next.send_email = next.channel === 'email';
      }
      if (next.send_sms === undefined && next.channel === 'sms') {
        next.send_sms = true;
      }
      if (next.print_letter === undefined && next.channel === 'letter') {
        next.print_letter = true;
      }
      if (next.join_invoices === undefined) {
        next.join_invoices = true;
      }
      const effectiveSendEmail = next.send_email !== undefined ? next.send_email : true;
      if (next.channel === undefined) {
        if (effectiveSendEmail) next.channel = 'email';
        else if (next.send_sms) next.channel = 'sms';
        else if (next.print_letter) next.channel = 'letter';
      }
      const effDays = next.display_delay !== undefined ? next.display_delay : 15;
      const effTiming = next.reminder_timing ?? 'after';
      if (next.delay === undefined || 'display_delay' in vals || 'reminder_timing' in vals) {
        next.delay = followUpSignedDelay(effDays, effTiming);
      }
      return { db, vals: next };
    },
    onchange(rec, field) {
      if (field === 'display_delay' || field === 'reminder_timing') {
        return { delay: followUpSignedDelay(rec.display_delay, rec.reminder_timing) };
      }
      if (field === 'delay') {
        const raw = Number(rec.delay) || 0;
        return {
          display_delay: Math.abs(Math.trunc(raw)),
          reminder_timing: raw < 0 ? 'before' : 'after',
        };
      }
      if (field === 'send_email' || field === 'send_sms' || field === 'print_letter') {
        return {
          channel: rec.send_email ? 'email' : rec.send_sms ? 'sms' : rec.print_letter ? 'letter' : (['email', 'sms', 'letter'].includes(rec.channel) ? null : rec.channel),
        };
      }
      return null;
    },
    guard: (db, before, record) => {
      if (record.display_delay == null || Number(record.display_delay) < 0 || !Number.isInteger(Number(record.display_delay))) {
        return 'Due Days must be a non-negative integer';
      }
      if (record.mail_template_id != null) {
        const tpl = read(db, 'mail.template', record.mail_template_id);
        if (tpl && tpl.model && tpl.model !== 'res.partner') return 'Content Template must apply to Contact';
        if (tpl && tpl.company_id && (record.company_id ?? 1) !== tpl.company_id) {
          return 'Content Template must belong to this company or be shared';
        }
      }
      if (record.sms_template_id != null) {
        const tpl = read(db, 'sms.template', record.sms_template_id);
        if (tpl && tpl.model && tpl.model !== 'res.partner') return 'SMS Template must apply to Contact';
      }
      if (record.create_activity && (!record.activity_type_id || !String(record.activity_summary ?? '').trim())) {
        return 'Activity Type and Summary are required when Schedule Activity is enabled';
      }
      return null;
    },
    sort: (a, b) => (Number(a.delay) || 0) - (Number(b.delay) || 0) || a.id - b.id,
    kanban: { title: 'display_name', lines: ['send_email', 'send_sms', 'print_letter', 'create_activity'] },
    list: ['display_delay', 'reminder_timing', 'send_email', 'send_sms', 'activity_type_id', 'company_id'],
    listLabels: { activity_type_id: 'Activity' },
    searchFields: ['display_name', 'activity_summary', 'activity_note'],
    filters: [[
      { id: 'email', label: 'Email', fn: (r) => Boolean(r.send_email) },
      { id: 'sms', label: 'SMS', fn: (r) => Boolean(r.send_sms) },
      { id: 'print_letter', label: 'Print Letter', fn: (r) => Boolean(r.print_letter || (!r.send_email && !r.send_sms && r.channel === 'letter')) },
      { id: 'activity', label: 'Schedule Activity', fn: (r) => Boolean(r.create_activity) },
      { id: 'auto_execute', label: 'Automatic', fn: (r) => r.auto_execute !== false },
    ]],
    groupBys: ['reminder_timing', 'company_id'],
    form: {
      title: 'display_name',
      hideTitle: true,
      groups: [
        [{ label: 'Remind', fields: ['display_delay', 'reminder_timing'], joins: ['days'], inline: true }],
        ['company_id'],
      ],
      tabs: [
        {
          label: 'Notification',
          groups: [
            { title: 'Actions', fields: ['send_email', 'send_sms', 'print_letter'] },
            { title: 'Options', fields: ['auto_execute', 'join_invoices'] },
            { title: 'Content', fields: ['mail_template_id', 'sms_template_id'] },
            { fullWidth: true, fields: ['message', 'sms_message'] },
          ],
        },
        {
          label: 'Activity',
          groups: [
            ['create_activity', 'activity_default_responsible_type'],
            ['activity_type_id', 'activity_summary'],
            { fullWidth: true, fields: ['activity_note'] },
          ],
        },
      ],
    },
  },

  'account.analytic.account': {
    label: 'Analytic Accounts',
    fields: {
      name: { type: 'char', label: 'Analytic Account', required: true },
      code: { type: 'char', label: 'Reference' },
      plan_id: { type: 'many2one', relation: 'account.analytic.plan', label: 'Analytic Plan', required: true },
      color: { type: 'integer', label: 'Color' },
      balance: { type: 'monetary', label: 'Balance', readonly: true },
    },
    defaults: () => ({ color: 0 }),
    groupBys: ['plan_id'],
    kanban: { title: 'name', lines: ['code', 'plan_id'] },
    list: ['code', 'name', 'plan_id'],
    form: { title: 'name', groups: [['code', 'plan_id'], []], chatter: true },
  },

  'account.budget': {
    label: 'Budgets',
    fields: {
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      name: { type: 'char', label: 'Budget Name', required: true },
      budget_type: { type: 'selection', label: 'Budget Type', required: true, options: [['expense', 'Expense'], ['revenue', 'Revenue'], ['both', 'Both']] },
      date_from: { type: 'date', label: 'Start Date' },
      date_to: { type: 'date', label: 'End Date' },
      lines: {
        type: 'one2many',
        label: 'Budget Lines',
        fields: { analytic_account_id: { type: 'many2one', relation: 'account.analytic.account', label: 'Analytic Account' }, planned: { type: 'monetary', label: 'Planned Amount' } },
        newLine: () => ({ analytic_account_id: null, planned: 0 }),
      },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['confirmed', 'Confirmed'], ['done', 'Done']] },
    },
    defaults: () => ({ state: 'draft', budget_type: 'expense', date_from: today().slice(0, 4) + '-01-01', date_to: today().slice(0, 4) + '-12-31', lines: [] }),
    kanban: { title: 'name', lines: ['date_from', 'date_to'], badge: 'state' },
    list: ['name', 'date_from', 'date_to', 'state'],
    form: {
      statusbar: 'state',
      statusbarClickable: true,
      buttons: [{ label: 'Budget vs Actual', run: (db) => ({ db, go: '#/accounting/budget-report' }) }],
      title: 'name',
      groups: [['date_from', 'company_id'], ['date_to', 'budget_type']],
      tabs: [{ label: 'Budget Lines', fields: ['lines'] }],
      chatter: true,
    },
  },
};
