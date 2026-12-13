// General-ledger reconciliation: account.partial.reconcile model, FIFO matching, write-off, and non-reversing unreconcile.
import { accountInCompany } from './account-company.js';
import { create, read, search, write } from '../orm.js';
import { companyCurrencyRecord, documentCurrency, isCurrencyZero, round, roundCurrency } from '../money.js';
import { sameCommercialPartner, today, validDate } from './common.js';
import { exchangeAccount } from './exchange-account.js';
import { settlementCompanyAmount } from './settlement.js';
import {
  installmentSettlementState,
  invoiceCounterpartAccount,
  isReconcilableAccount,
  journalItemIdentity,
  postEntry,
  valueOnlyCurrencyFields,
  exchangeJournal,
  reconciledJournalItems,
  statementPaymentIds,
} from './ledger.js';
import { appendDocumentSettlement, isInvoice, residual } from './accounting.js';
import { creditNotePairError, isExchangeEntry, recordLockDate, resolveCreditNoteReciprocal, rowPartialIds } from './finance.js';
import { unreconcile } from './bank.js';
import {
  paymentUnapplication,
  reconcileJournalItems,
  reverseEntry,
  selectedItems,
  unapplyCreditNoteSettlement,
  unapplyPaymentCredit,
  unreconcileJournalItems,
} from './pay.js';

const DOCUMENT_TYPES = ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'];
const RECEIVABLE_PAYABLE = ['asset_receivable', 'liability_payable'];
const EXCEEDED_AMOUNT_ERROR = 'The applied amount cannot exceed the open balance available to reconcile';
const IMMUTABLE_LINK_FIELDS = [
  'debit_move_id',
  'debit_line_index',
  'credit_move_id',
  'credit_line_index',
  'account_id',
  'company_id',
  'amount',
  'date',
  'debit_amount_currency',
  'credit_amount_currency',
  'exchange_move_id',
];

export { isExchangeEntry };

/** Resolve the effective currency id for a journal item or document line. */
export function itemCurrencyId(db, it, ownCurrency) {
  if (it.line?.currency_id) return it.line.currency_id;
  if (it.line?.display_type === 'cogs') return ownCurrency?.id ?? null;
  if (it.line && !it.line.currency_id && it.line.amount_currency == null) return ownCurrency?.id ?? null;
  if (DOCUMENT_TYPES.includes(it.move?.move_type) && it.move?.currency_id) return it.move.currency_id;
  return ownCurrency?.id ?? null;
}

/** Return the error message when reconciled items violate currency or receivable/payable partner rules. */
function reconcileItemsCompatibilityError(db, items, account, ownCurrency) {
  const ownId = ownCurrency?.id ?? null;
  const currencies = items.map((it) => itemCurrencyId(db, it, ownCurrency));
  const foreignCurrencies = new Set(currencies.filter((c) => c !== ownId));
  if (foreignCurrencies.size > 1) {
    return 'Selected items must be in the same currency';
  }
  const isArAp = RECEIVABLE_PAYABLE.includes(account?.account_type);
  if (isArAp && items.some((it) => !partnersCompatible(db, items[0].line.partner_id, it.line.partner_id))) {
    return 'Selected receivable or payable items must have the same partner';
  }
  return null;
}

/**
 * Validate that an exchange difference move is posted, 2-line, balanced, with counterpart on the reconciled
 * account and the offset on the company-configured gain/loss exchange account.
 */
function postedExchangeEntryError(db, fxMoveId, accountId, companyId, { expectedNet = null, expectedPartnerId = undefined } = {}) {
  const fx = read(db, 'account.move', fxMoveId);
  if (!fx || fx.state !== 'posted' || fx.move_type !== 'entry' || (fx.company_id ?? 1) !== (companyId ?? 1)) {
    return 'A dedicated posted exchange entry must match the settlement';
  }
  const fxLines = fx.line_ids ?? [];
  if (fxLines.length !== 2) return 'A dedicated posted exchange entry must match the settlement';
  const counterpartLine = fxLines.find((l) => l.account_id === accountId);
  if (!counterpartLine) return 'A dedicated posted exchange entry must match the settlement';
  if (expectedPartnerId !== undefined && counterpartLine.partner_id !== (expectedPartnerId ?? null)) {
    return 'Exchange entry lines do not match the reconciliation difference';
  }
  const ownCurrency = companyCurrencyRecord(db, companyId ?? 1);
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));
  const fxDiff = roundOwn((Number(counterpartLine.debit) || 0) - (Number(counterpartLine.credit) || 0));
  if (isCurrencyZero(fxDiff, ownCurrency)) return 'An exchange entry is not required for this settlement';
  if (expectedNet != null && fxDiff !== expectedNet) {
    return 'Exchange entry lines do not match the reconciliation difference';
  }
  const expectedOffset = exchangeAccount(db, companyId, fxDiff);
  const exchangeLine = fxLines.find((l) => l !== counterpartLine && l.account_id === expectedOffset && !l.partner_id);
  if (!exchangeLine) {
    return expectedNet != null
      ? 'Exchange entry account does not match the company exchange account'
      : 'A dedicated posted exchange entry must match the settlement';
  }
  const exDiff = roundOwn((Number(exchangeLine.debit) || 0) - (Number(exchangeLine.credit) || 0));
  if (roundOwn(fxDiff + exDiff) !== 0) return 'A dedicated posted exchange entry must match the settlement';
  return null;
}

/** Calculate the company-currency valuation of a line's foreign currency consumption, avoiding fractional drift on full settlement. */
export function lineCurrencyValuation(remainingCompany, remainingCurrency, commonCurr, ownCurrency) {
  if (remainingCurrency <= 0 || commonCurr <= 0) return 0;
  if (Math.abs(remainingCurrency - commonCurr) < 1e-9) {
    return ownCurrency ? roundCurrency(remainingCompany, ownCurrency) : round(remainingCompany);
  }
  const raw = remainingCompany * commonCurr / remainingCurrency;
  return ownCurrency ? roundCurrency(raw, ownCurrency) : round(raw);
}

/** Check whether a partial reconciliation is the legitimate clearing link between an exchange entry and its reversal created on unreconcile. */
export function isExchangeReversalClearingPartial(db, rec, debitMove, creditMove) {
  if (rec.exchange_move_id != null) return false;
  if (!debitMove || !creditMove) return false;
  const isDirectReversal = (debitMove.reversed_entry_id === creditMove.id && isExchangeEntry(db, creditMove))
    || (creditMove.reversed_entry_id === debitMove.id && isExchangeEntry(db, debitMove));
  if (!isDirectReversal) return false;
  const origMove = debitMove.reversed_entry_id === creditMove.id ? creditMove : debitMove;
  if (!isExchangeEntry(db, origMove)) return false;
  const origLineIdx = origMove === debitMove ? rec.debit_line_index : rec.credit_line_index;
  const origLine = origMove.line_ids?.[origLineIdx];
  if (!origLine || origLine.account_id !== rec.account_id) return false;
  const ownCurrency = companyCurrencyRecord(db, rec.company_id ?? 1);
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));
  const expectedAmount = roundOwn(Math.abs((Number(origLine.debit) || 0) - (Number(origLine.credit) || 0)));
  return Math.abs(roundOwn(rec.amount) - expectedAmount) < 1e-9
    && rec.debit_amount_currency == null
    && rec.credit_amount_currency == null;
}

/** Validate structural fields, posted moves, reconcilable account, currency, partner compatibility, sign direction, and amount on a partial link. */
function partialReconcileStructureError(db, rec, { skipBalanceSignCheck = false } = {}) {
  const debitMove = read(db, 'account.move', rec.debit_move_id);
  const creditMove = read(db, 'account.move', rec.credit_move_id);
  if (debitMove?.state !== 'posted' || creditMove?.state !== 'posted') {
    return 'Partial reconciliation requires posted debit and credit journal entries';
  }
  const companyId = rec.company_id ?? 1;
  if ((debitMove.company_id ?? 1) !== companyId || (creditMove.company_id ?? 1) !== companyId) {
    return 'Partial reconciliation entries must belong to the same company';
  }
  if (!Number.isInteger(rec.debit_line_index) || rec.debit_line_index < 0
    || !Number.isInteger(rec.credit_line_index) || rec.credit_line_index < 0) {
    return 'Partial reconciliation requires valid debit and credit line indexes';
  }
  const debitLine = debitMove.line_ids?.[rec.debit_line_index];
  const creditLine = creditMove.line_ids?.[rec.credit_line_index];
  if (!debitLine || !creditLine) return 'Partial reconciliation line index does not exist';
  if (debitLine.account_id !== rec.account_id || creditLine.account_id !== rec.account_id) {
    return 'Partial reconciliation lines must match the link account';
  }
  const account = read(db, 'account.account', rec.account_id);
  if (!isReconcilableAccount(account)) return 'Partial reconciliation requires a reconcilable account';

  const isGapPartial = rec.exchange_move_id != null
    && (rec.debit_move_id === rec.exchange_move_id || rec.credit_move_id === rec.exchange_move_id);
  const isExchangeReversal = isExchangeReversalClearingPartial(db, rec, debitMove, creditMove);

  const ownCurrency = companyCurrencyRecord(db, companyId);
  const ownId = ownCurrency?.id ?? null;
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));

  if (!isGapPartial && !isExchangeReversal) {
    const isRefundD = ['out_refund', 'in_refund'].includes(debitMove.move_type);
    const isRefundC = ['out_refund', 'in_refund'].includes(creditMove.move_type);
    const isDocD = ['out_invoice', 'in_invoice'].includes(debitMove.move_type);
    const isDocC = ['out_invoice', 'in_invoice'].includes(creditMove.move_type);
    if (isRefundD && isDocC) {
      const pairErr = creditNotePairError(db, debitMove, creditMove, { allowDifferentCurrencies: true });
      if (pairErr) return pairErr;
    } else if (isRefundC && isDocD) {
      const pairErr = creditNotePairError(db, creditMove, debitMove, { allowDifferentCurrencies: true });
      if (pairErr) return pairErr;
    }

    const compatError = reconcileItemsCompatibilityError(db, [
      { move: debitMove, line: debitLine },
      { move: creditMove, line: creditLine },
    ], account, ownCurrency);
    if (compatError) return compatError;

    const currD = itemCurrencyId(db, { move: debitMove, line: debitLine }, ownCurrency);
    const currC = itemCurrencyId(db, { move: creditMove, line: creditLine }, ownCurrency);
    if (currD === ownId && currC === ownId) {
      if (rec.exchange_move_id != null || rec.debit_amount_currency != null || rec.credit_amount_currency != null) {
        return 'Exchange difference and currency amounts are not valid for company-currency reconciliation';
      }
    } else if (currD === ownId && currC !== ownId) {
      if (rec.debit_amount_currency != null) {
        return 'Exchange difference and currency amounts are not valid for company-currency reconciliation';
      }
    } else if (currD !== ownId && currC === ownId) {
      if (rec.credit_amount_currency != null) {
        return 'Exchange difference and currency amounts are not valid for company-currency reconciliation';
      }
    }
  }

  if (isGapPartial) {
    if (rec.debit_move_id === rec.exchange_move_id && rec.credit_move_id === rec.exchange_move_id) {
      return 'Exchange entry cannot be reconciled with itself';
    }
    const nonExchangeMove = rec.debit_move_id === rec.exchange_move_id ? creditMove : debitMove;
    const nonExchangeLine = rec.debit_move_id === rec.exchange_move_id ? creditLine : debitLine;
    const nonExCurr = itemCurrencyId(db, { move: nonExchangeMove, line: nonExchangeLine }, ownCurrency);
    const fxMove = read(db, 'account.move', rec.exchange_move_id);
    const isSettlementFx = Boolean(fxMove?.fx_payment_move_id && fxMove?.fx_invoice_id);
    if (nonExCurr === ownId) {
      if (!isSettlementFx || rec.debit_amount_currency != null || rec.credit_amount_currency != null) {
        return 'Exchange difference and currency amounts are not valid for company-currency reconciliation';
      }
    } else if (rec.debit_move_id === rec.exchange_move_id) {
      if (rec.debit_amount_currency != null || rec.credit_amount_currency !== 0) {
        return 'Gap partial must have null exchange currency amount and zero counterpart currency amount';
      }
    } else {
      if (rec.credit_amount_currency != null || rec.debit_amount_currency !== 0) {
        return 'Gap partial must have null exchange currency amount and zero counterpart currency amount';
      }
    }
  }
  if (!skipBalanceSignCheck) {
    const debitBal = roundOwn((Number(debitLine.debit) || 0) - (Number(debitLine.credit) || 0));
    const creditBal = roundOwn((Number(creditLine.credit) || 0) - (Number(creditLine.debit) || 0));
    if (!(debitBal > 0) || isCurrencyZero(debitBal, ownCurrency) || !(creditBal > 0) || isCurrencyZero(creditBal, ownCurrency)) {
      return 'Partial reconciliation requires a debit balance on the debit line and a credit balance on the credit line';
    }
  }
  const amount = Number(rec.amount);
  if (!Number.isFinite(amount) || !(roundOwn(amount) > 0) || isCurrencyZero(amount, ownCurrency)) {
    return 'Partial reconciliation amount must be greater than zero';
  }
  if (!validDate(rec.date)) return 'Partial reconciliation requires a valid date';

  if (rec.debit_amount_currency != null) {
    const dAmt = Number(rec.debit_amount_currency);
    if (!Number.isFinite(dAmt) || dAmt < 0) return 'Debit amount in currency must be a non-negative number';
  }
  if (rec.credit_amount_currency != null) {
    const cAmt = Number(rec.credit_amount_currency);
    if (!Number.isFinite(cAmt) || cAmt < 0) return 'Credit amount in currency must be a non-negative number';
  }

  if (rec.exchange_move_id != null) {
    const fxErr = postedExchangeEntryError(db, rec.exchange_move_id, rec.account_id, companyId);
    if (fxErr) return fxErr;
  }

  return null;
}

/** Server-side guard enforcing creation integrity, immutability, reversal transitions, and lock dates on partial links. */
function partialReconcileGuard(db, before, after, ctx = null) {
  const isReversedTransitionOrState = Boolean(before && after.reversed === true && after.active === false);
  if (!isReversedTransitionOrState) {
    const deferClearingSignCheck = Boolean(
      ctx && !before && isExchangeReversalClearingPartial(
        db,
        after,
        read(db, 'account.move', after.debit_move_id),
        read(db, 'account.move', after.credit_move_id),
      ),
    );
    const err = partialReconcileStructureError(db, after, { skipBalanceSignCheck: deferClearingSignCheck });
    if (err) return err;
  }
  const debitMove = read(db, 'account.move', after.debit_move_id);
  const creditMove = read(db, 'account.move', after.credit_move_id);
  const fxMove = after.exchange_move_id ? read(db, 'account.move', after.exchange_move_id) : null;
  const lockOn = (date) => [
    recordLockDate(db, { ...debitMove, date, invoice_date: date }, ctx),
    recordLockDate(db, { ...creditMove, date, invoice_date: date }, ctx),
    fxMove ? recordLockDate(db, { ...fxMove, date, invoice_date: date }, ctx) : null,
  ].filter(Boolean).sort().at(-1);

  if (!before) {
    if (after.reversed || after.active === false || after.reversal_date) {
      return 'New partial reconciliations must be active';
    }
    const lock = lockOn(after.date);
    if (lock && after.date <= lock) return `The period up to ${lock} is locked`;
    return null;
  }

  if (IMMUTABLE_LINK_FIELDS.some((f) => (after[f] ?? null) !== (before[f] ?? null))) {
    return 'Partial reconciliations cannot be edited after creation; unreconcile instead';
  }
  if (before.reversed || before.active === false) {
    if (Boolean(after.reversed) !== Boolean(before.reversed)
      || (after.active !== false) !== (before.active !== false)
      || (after.reversal_date ?? null) !== (before.reversal_date ?? null)) {
      return 'Reversed partial reconciliations cannot be restored or edited';
    }
    return null;
  }
  const untouched = !after.reversed && after.active !== false && !after.reversal_date;
  if (untouched) return null;
  if (after.reversed !== true || after.active !== false || !validDate(after.reversal_date) || after.reversal_date < before.date) {
    return 'Unreconciling a partial reconciliation requires setting reversed/inactive state and a valid reversal date';
  }
  const revLock = lockOn(after.reversal_date);
  if (revLock && after.reversal_date <= revLock) return `The period up to ${revLock} is locked`;
  return null;
}

/**
 * Build a baseline snapshot with active `account.partial.reconcile` links and their document settlement
 * deductions stripped, so `reconciledJournalItems` yields each line's pre-GL open amount.
 */
function dbWithoutActivePartialLinks(db) {
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);
  if (!activePartials.length) return db;
  const activeIds = new Set(activePartials.map((g) => g.id));
  const activeFxIds = new Set(activePartials.map((g) => g.exchange_move_id).filter(Boolean));
  const payRestored = new Map();
  const nextMoves = (db.records['account.move'] ?? []).filter((m) => !activeFxIds.has(m.id)).map((move) => {
    const rows = move.payments ?? [];
    const rowTouchesActive = (p) => !p.reversed && rowPartialIds(p).some((pid) => activeIds.has(pid));
    const removed = rows.filter(rowTouchesActive);
    if (!removed.length) return move;
    const docCurr = documentCurrency(db, move);
    const removedDoc = removed.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    for (const r of removed) {
      if (r.payment_company_amount != null && Number(r.payment_company_amount) > 0) {
        payRestored.set(r.move_id, (payRestored.get(r.move_id) ?? 0) + Number(r.payment_company_amount));
      }
    }
    return {
      ...move,
      payments: rows.filter((p) => !rowTouchesActive(p)),
      amount_paid: Math.max(0, roundCurrency((Number(move.amount_paid) || 0) - removedDoc, docCurr)),
    };
  });
  const nextPayments = (db.records['account.payment'] ?? []).map((p) => {
    const add = p.state === 'posted' ? payRestored.get(p.move_id) : 0;
    if (!add) return p;
    const ownCurr = companyCurrencyRecord(db, p.company_id ?? 1);
    return { ...p, unapplied: roundCurrency((Number(p.unapplied) || 0) + add, ownCurr) };
  });
  return {
    ...db,
    records: {
      ...db.records,
      'account.partial.reconcile': [],
      'account.move': nextMoves,
      'account.payment': nextPayments,
    },
  };
}

/** Compute a line's residual (company and currency) before a specific partial by subtracting earlier active partials by id order. */
export function lineResidualBeforePartial(baseDb, db, moveId, lineIndex, partialId, ownCurrency, foreignCurrency) {
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));
  const roundCurr = (v) => (foreignCurrency ? roundCurrency(v, foreignCurrency) : round(v));
  const move = read(baseDb, 'account.move', moveId);
  const line = move && reconciledJournalItems(baseDb, move)[lineIndex];
  if (!line) return { remainingCompany: 0, remainingCurrency: 0 };
  const baseCompRes = Math.abs(Number(line.amount_residual) || 0);
  const baseCurrRes = Math.abs(Number(line.amount_residual_currency) || 0);

  const partials = (db.records['account.partial.reconcile'] ?? []).filter((g) => (
    g && g.active !== false && !g.reversed && g.id < partialId
    && ((g.debit_move_id === moveId && g.debit_line_index === lineIndex)
      || (g.credit_move_id === moveId && g.credit_line_index === lineIndex))
  ));

  let companyUsed = 0;
  let currencyUsed = 0;
  for (const g of partials) {
    companyUsed += Number(g.amount) || 0;
    if (g.debit_move_id === moveId && g.debit_line_index === lineIndex) {
      currencyUsed += Number(g.debit_amount_currency) || 0;
    } else if (g.credit_move_id === moveId && g.credit_line_index === lineIndex) {
      currencyUsed += Number(g.credit_amount_currency) || 0;
    }
  }

  return {
    remainingCompany: Math.max(0, roundOwn(baseCompRes - companyUsed)),
    remainingCurrency: Math.max(0, roundCurr(baseCurrRes - currencyUsed)),
  };
}

function settlementPairCompanyValues(db, partial, debitMove, creditMove, fxId, roundOwn) {
  const settlementFx = fxId != null ? settlementRowForPartial(db, partial.id, fxId) : null;
  if (!settlementFx || rowPartialIds(settlementFx.row).length > 1) return null;
  const { docMove, row } = settlementFx;
  const otherId = debitMove?.id === docMove.id ? creditMove?.id : debitMove?.id;
  const otherMove = otherId != null ? read(db, 'account.move', otherId) : null;
  if (row.payment_company_amount != null) {
    return {
      valD: roundOwn(debitMove.id === docMove.id ? row.company_amount : row.payment_company_amount),
      valC: roundOwn(creditMove.id === docMove.id ? row.company_amount : row.payment_company_amount),
    };
  }
  if (isInvoice(docMove) && otherMove && isInvoice(otherMove) && otherMove.id !== docMove.id) {
    const freshDoc = read(db, 'account.move', docMove.id) ?? docMove;
    const docPayments = freshDoc.payments ?? [];
    const docIdx = row.id != null
      ? docPayments.findIndex((r) => r.id === row.id)
      : docPayments.indexOf(row);
    const priorDoc = {
      ...freshDoc,
      payments: docPayments.slice(0, docIdx < 0 ? docPayments.length : docIdx).map((r) => {
        const revDate = read(db, 'account.move', r.reversal_move_id)?.invoice_date ?? r.reversal_date;
        return r.reversed && revDate && revDate > row.date ? { ...r, reversed: false } : r;
      }),
    };
    const docPortion = roundOwn(settlementCompanyAmount(db, priorDoc, Number(row.amount)));
    const { index: noteIndex, conflict } = resolveCreditNoteReciprocal(freshDoc, row, docIdx, otherMove);
    if (conflict) return { conflict: true };
    const priorNote = { ...otherMove, payments: (otherMove.payments ?? []).slice(0, noteIndex < 0 ? (otherMove.payments ?? []).length : noteIndex) };
    const notePortion = roundOwn(settlementCompanyAmount(db, priorNote, Number(row.amount)));
    return {
      valD: debitMove.id === docMove.id ? docPortion : notePortion,
      valC: creditMove.id === docMove.id ? docPortion : notePortion,
    };
  }
  return null;
}

/** Find an active document settlement row referencing `partialId` (optionally matching `fxId`). */
function settlementRowForPartial(db, partialId, fxId = null) {
  for (const m of db.records['account.move'] ?? []) {
    for (const p of m.payments ?? []) {
      if (p.reversed) continue;
      if (!rowPartialIds(p).includes(partialId)) continue;
      if (fxId != null && p.payment_fx_move_id !== fxId) continue;
      return { docMove: m, row: p };
    }
  }
  return null;
}

/** Whole-database invariant checking that active link totals never exceed open line residuals and document rows agree. */
function partialReconcileInvariant(db, after) {
  if (after.reversed === true && after.active === false) {
    if (after.exchange_move_id) {
      const fx = read(db, 'account.move', after.exchange_move_id);
      const isReversed = fx && (fx.reversal_move_id != null || (db.records['account.move'] ?? []).some((m) => m.state === 'posted' && m.reversed_entry_id === fx.id));
      if (!isReversed) return 'Reversing a partial reconciliation must also reverse its exchange entry';
    }
    const hasActiveDocRow = (db.records['account.move'] ?? []).some((m) => (
      (m.payments ?? []).some((p) => !p.reversed && rowPartialIds(p).includes(after.id))
    ));
    if (hasActiveDocRow) return 'Reversing a partial reconciliation must also unapply its document settlement row';
    return null;
  }

  const err = partialReconcileStructureError(db, after);
  if (err) return err;
  const ownCurrency = companyCurrencyRecord(db, after.company_id ?? 1);
  const ownId = ownCurrency?.id ?? null;
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));
  const partials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);

  if (after.active !== false && !after.reversed) {
    const baseDb = dbWithoutActivePartialLinks(db);
    const debitMove = read(baseDb, 'account.move', after.debit_move_id);
    const creditMove = read(baseDb, 'account.move', after.credit_move_id);
    const isGapPartial = after.exchange_move_id != null
      && (after.debit_move_id === after.exchange_move_id || after.credit_move_id === after.exchange_move_id);
    const isExchangeReversal = isExchangeReversalClearingPartial(db, after, debitMove, creditMove);

    if (isExchangeReversal) {
      // The clearing link closes the exchange line and its reversal in full, so nothing else may touch either line.
      const touchesLine = (g, moveId, lineIndex) => (g.debit_move_id === moveId && g.debit_line_index === lineIndex)
        || (g.credit_move_id === moveId && g.credit_line_index === lineIndex);
      const shared = partials.some((g) => g.id !== after.id
        && (touchesLine(g, after.debit_move_id, after.debit_line_index) || touchesLine(g, after.credit_move_id, after.credit_line_index)));
      return shared ? 'Total partial reconciliations cannot exceed the open journal line balance' : null;
    }

    if (isGapPartial) {
      const fxId = after.exchange_move_id;
      const mainPartials = partials.filter((g) => (
        g && g.active !== false && !g.reversed
        && g.exchange_move_id === fxId
        && g.debit_move_id !== fxId
        && g.credit_move_id !== fxId
      ));
      const sameSettlementMulti = mainPartials.length > 1 && (() => {
        const ref = settlementRowForPartial(db, mainPartials[0].id, fxId);
        const ids = new Set(rowPartialIds(ref?.row));
        return Boolean(ref && mainPartials.every((mp) => ids.has(mp.id)));
      })();
      if (mainPartials.length !== 1 && !sameSettlementMulti) {
        return 'Exchange reconciliation requires a matching main partial';
      }
      if (sameSettlementMulti) {
        const ref = settlementRowForPartial(db, mainPartials[0].id, fxId);
        const mDebitMove = read(baseDb, 'account.move', mainPartials[0].debit_move_id);
        const mCreditMove = read(baseDb, 'account.move', mainPartials[0].credit_move_id);
        const mDLine = mDebitMove && reconciledJournalItems(baseDb, mDebitMove)[mainPartials[0].debit_line_index];
        const mCLine = mCreditMove && reconciledJournalItems(baseDb, mCreditMove)[mainPartials[0].credit_line_index];
        if (!mDLine || !mCLine) return 'Exchange reconciliation requires a matching main partial';
        const allGapPartials = partials.filter((g) => g.exchange_move_id === fxId && (g.debit_move_id === fxId || g.credit_move_id === fxId));
        const totalGap = roundOwn(allGapPartials.reduce((s, g) => s + Number(g.amount || 0), 0));
        const expectedTotalGap = ref.row.payment_company_amount != null
          ? roundOwn(Math.abs(Number(ref.row.company_amount) - Number(ref.row.payment_company_amount)))
          : totalGap;
        if (totalGap !== expectedTotalGap) {
          return 'Exchange reconciliation gap amount does not match the re-derived difference';
        }
        const fxLine = (read(db, 'account.move', fxId)?.line_ids ?? []).find((l) => l.account_id === after.account_id);
        const fxNet = fxLine ? roundOwn((Number(fxLine.debit) || 0) - (Number(fxLine.credit) || 0)) : 0;
        const overvaluedPartnerId = fxNet > 0 ? mCLine.partner_id : mDLine.partner_id;
        return postedExchangeEntryError(db, fxId, after.account_id, after.company_id, {
          expectedNet: fxNet,
          expectedPartnerId: overvaluedPartnerId,
        });
      }
      const mainP = mainPartials[0];
      const mDebitMove = read(baseDb, 'account.move', mainP.debit_move_id);
      const mCreditMove = read(baseDb, 'account.move', mainP.credit_move_id);
      if (!mDebitMove || !mCreditMove) return 'Exchange reconciliation requires a matching main partial';
      const mDLine = reconciledJournalItems(baseDb, mDebitMove)[mainP.debit_line_index];
      const mCLine = reconciledJournalItems(baseDb, mCreditMove)[mainP.credit_line_index];
      if (!mDLine || !mCLine) return 'Exchange reconciliation requires a matching main partial';
      const mCurrD = itemCurrencyId(baseDb, { move: mDebitMove, line: mDLine }, ownCurrency);
      const mCurrC = itemCurrencyId(baseDb, { move: mCreditMove, line: mCLine }, ownCurrency);
      const pairVals = settlementPairCompanyValues(db, mainP, mDebitMove, mCreditMove, fxId, roundOwn);
      if (pairVals?.conflict) return 'Exchange entry is already used by another settlement';
      let diff;
      if (pairVals) {
        diff = roundOwn(pairVals.valC - pairVals.valD);
      } else if (mCurrD !== ownId && mCurrC !== ownId) {
        const foreignCurr = read(baseDb, 'res.currency', mCurrD);
        const mResD = lineResidualBeforePartial(baseDb, db, mainP.debit_move_id, mainP.debit_line_index, mainP.id, ownCurrency, foreignCurr);
        const mResC = lineResidualBeforePartial(baseDb, db, mainP.credit_move_id, mainP.credit_line_index, mainP.id, ownCurrency, foreignCurr);
        const commonCurr = Number(mainP.debit_amount_currency);
        const mValD = lineCurrencyValuation(mResD.remainingCompany, mResD.remainingCurrency, commonCurr, ownCurrency);
        const mValC = lineCurrencyValuation(mResC.remainingCompany, mResC.remainingCurrency, commonCurr, ownCurrency);
        diff = roundOwn(mValC - mValD);
      } else if (mCurrD !== ownId && mCurrC === ownId) {
        const foreignCurr = read(baseDb, 'res.currency', mCurrD);
        const mResD = lineResidualBeforePartial(baseDb, db, mainP.debit_move_id, mainP.debit_line_index, mainP.id, ownCurrency, foreignCurr);
        const mValD = mResD.remainingCompany;
        const mValC = roundOwn(mainP.amount);
        diff = roundOwn(mValC - mValD);
      } else if (mCurrD === ownId && mCurrC !== ownId) {
        const foreignCurr = read(baseDb, 'res.currency', mCurrC);
        const mResC = lineResidualBeforePartial(baseDb, db, mainP.credit_move_id, mainP.credit_line_index, mainP.id, ownCurrency, foreignCurr);
        const mValD = roundOwn(mainP.amount);
        const mValC = mResC.remainingCompany;
        diff = roundOwn(mValC - mValD);
      } else {
        return 'Exchange reconciliation requires foreign currency items';
      }
      const gap = Math.abs(diff);

      if (roundOwn(after.amount) !== gap) {
        return 'Exchange reconciliation gap amount does not match the re-derived difference';
      }

      if (diff > 0) {
        if (after.debit_move_id !== fxId || after.credit_move_id !== mainP.credit_move_id || after.credit_line_index !== mainP.credit_line_index) {
          return 'Gap partial must match the overvalued line of the settlement';
        }
      } else {
        if (after.credit_move_id !== fxId || after.debit_move_id !== mainP.debit_move_id || after.debit_line_index !== mainP.debit_line_index) {
          return 'Gap partial must match the overvalued line of the settlement';
        }
      }

      const movesUsingFx = (db.records['account.move'] ?? []).filter((m) => (m.payments ?? []).some((p) => (
        !p.reversed && p.payment_fx_move_id === fxId
        && !rowPartialIds(p).includes(mainP.id)
      )));
      if (movesUsingFx.length > 0) return 'Exchange entry is already used by another settlement';

      const otherSettlementUses = partials.filter((g) => (g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId)
        && g.id !== after.id && g.id !== mainP.id);
      if (otherSettlementUses.length > 0) {
        return 'Exchange entry is already used by another settlement';
      }

      const expectedNet = diff > 0 ? gap : -gap;
      const overvaluedPartnerId = diff > 0 ? mCLine.partner_id : mDLine.partner_id;
      const fxErr = postedExchangeEntryError(db, fxId, after.account_id, after.company_id, {
        expectedNet,
        expectedPartnerId: overvaluedPartnerId,
      });
      if (fxErr) return fxErr;

      return null;
    }

    const debitItem = debitMove && reconciledJournalItems(baseDb, debitMove)[after.debit_line_index];
    const creditItem = creditMove && reconciledJournalItems(baseDb, creditMove)[after.credit_line_index];

    let debitCap = debitItem && !debitItem.reconciled && Number(debitItem.amount_residual) > 0
      ? roundOwn(Number(debitItem.amount_residual))
      : 0;
    let creditCap = creditItem && !creditItem.reconciled && Number(creditItem.amount_residual) < 0
      ? roundOwn(-Number(creditItem.amount_residual))
      : 0;

    const debitSum = roundOwn(partials
      .filter((g) => g.debit_move_id === after.debit_move_id && g.debit_line_index === after.debit_line_index)
      .reduce((s, g) => s + (Number(g.amount) || 0), 0));
    const creditSum = roundOwn(partials
      .filter((g) => g.credit_move_id === after.credit_move_id && g.credit_line_index === after.credit_line_index)
      .reduce((s, g) => s + (Number(g.amount) || 0), 0));
    if (debitSum > debitCap + 1e-9 || creditSum > creditCap + 1e-9) {
      return 'Total partial reconciliations cannot exceed the open journal line balance';
    }

    const dLine = debitItem;
    const cLine = creditItem;
    const currD = dLine ? itemCurrencyId(baseDb, { move: debitMove, line: dLine }, ownCurrency) : ownId;
    const currC = cLine ? itemCurrencyId(baseDb, { move: creditMove, line: cLine }, ownCurrency) : ownId;
    const hasForeign = currD !== ownId || currC !== ownId;

    if (hasForeign || after.debit_amount_currency != null || after.credit_amount_currency != null || after.exchange_move_id != null) {
      if (!debitMove || !creditMove) return 'Partial reconciliation entries must exist in base database';
      if (!dLine || !cLine) return 'Partial reconciliation lines must exist in base database';
      if (currD !== ownId && currC !== ownId) {
        if (currD !== currC) return 'Selected items must be in the same currency';
        if (after.debit_amount_currency == null || after.credit_amount_currency == null || after.debit_amount_currency !== after.credit_amount_currency || !(Number(after.debit_amount_currency) > 0)) {
          return 'Currency amounts on foreign partial reconciliation must match and be positive';
        }
        const foreignCurr = read(baseDb, 'res.currency', currD);
        const commonCurr = Number(after.debit_amount_currency);
        const resD = lineResidualBeforePartial(baseDb, db, after.debit_move_id, after.debit_line_index, after.id, ownCurrency, foreignCurr);
        const resC = lineResidualBeforePartial(baseDb, db, after.credit_move_id, after.credit_line_index, after.id, ownCurrency, foreignCurr);
        if (commonCurr > resD.remainingCurrency + 1e-9 || commonCurr > resC.remainingCurrency + 1e-9) {
          return 'The applied amount cannot exceed the open balance available to reconcile';
        }
        const companyValueD = lineCurrencyValuation(resD.remainingCompany, resD.remainingCurrency, commonCurr, ownCurrency);
        const companyValueC = lineCurrencyValuation(resC.remainingCompany, resC.remainingCurrency, commonCurr, ownCurrency);
        const settlementRow = settlementRowForPartial(db, after.id);
        const rowIds = rowPartialIds(settlementRow?.row);
        const isMultiSliceRow = Boolean(settlementRow && rowIds.length > 1);
        const settlementFx = after.exchange_move_id != null ? settlementRowForPartial(db, after.id, after.exchange_move_id) : null;
        const isMultiSliceFx = Boolean(settlementFx && rowPartialIds(settlementFx.row).length > 1);
        const pairVals = after.exchange_move_id != null && !isMultiSliceFx
          ? settlementPairCompanyValues(db, after, debitMove, creditMove, after.exchange_move_id, roundOwn)
          : null;
        if (pairVals?.conflict) return 'Exchange entry is already used by another settlement';
        const effectiveValD = pairVals ? pairVals.valD : companyValueD;
        const effectiveValC = pairVals ? pairVals.valC : companyValueC;
        const expectedBase = Math.min(effectiveValD, effectiveValC);
        const companyStep = Number(ownCurrency?.rounding ?? 0.01);
        const multiSliceMatches = isMultiSliceRow && Math.abs(roundOwn(after.amount) - expectedBase) <= companyStep + 1e-9;
        if (isMultiSliceRow ? !multiSliceMatches : roundOwn(after.amount) !== expectedBase) {
          return 'Partial reconciliation amount does not match the re-derived base amount';
        }
        const difference = roundOwn(effectiveValC - effectiveValD);
        const gap = Math.abs(difference);
        if (isMultiSliceRow && after.exchange_move_id == null) {
          if (settlementRow.row.payment_fx_move_id != null
            || Math.abs(roundOwn(after.amount) - companyValueD) > companyStep + 1e-9
            || Math.abs(roundOwn(after.amount) - companyValueC) > companyStep + 1e-9) {
            return 'An exchange entry is required for foreign reconciliation at different rates';
          }
          const rowIdSet = new Set(rowIds);
          const rowLinks = partials.filter((g) => rowIdSet.has(g.id));
          const totalRowAmt = roundOwn(rowLinks.reduce((s, g) => s + Number(g.amount || 0), 0));
          const expectedDocComp = settlementRow.row.company_amount != null ? roundOwn(settlementRow.row.company_amount) : totalRowAmt;
          if (totalRowAmt !== expectedDocComp) {
            return 'Partial reconciliation amount does not match the re-derived base amount';
          }
        } else if (gap === 0 && !isMultiSliceFx) {
          if (after.exchange_move_id != null) return 'An exchange entry is not required for this settlement';
        } else if (isMultiSliceFx) {
          const fxErr = postedExchangeEntryError(db, after.exchange_move_id, after.account_id, after.company_id);
          if (fxErr) return fxErr;
        } else {
          if (!after.exchange_move_id) return 'An exchange entry is required for foreign reconciliation at different rates';
          const fxId = after.exchange_move_id;
          const expectedNet = difference > 0 ? gap : -gap;
          const overvaluedPartnerId = difference > 0 ? cLine.partner_id : dLine.partner_id;
          const fxErr = postedExchangeEntryError(db, fxId, after.account_id, after.company_id, {
            expectedNet,
            expectedPartnerId: overvaluedPartnerId,
          });
          if (fxErr) return fxErr;

          const movesUsingFx = (db.records['account.move'] ?? []).filter((m) => (m.payments ?? []).some((p) => (
            !p.reversed && p.payment_fx_move_id === fxId
            && !rowPartialIds(p).includes(after.id)
          )));
          if (movesUsingFx.length > 0) return 'Exchange entry is already used by another settlement';

          const otherSettlementUses = partials.filter((g) => (g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId)
            && g.id !== after.id
            && g.debit_move_id !== after.debit_move_id
            && g.credit_move_id !== after.credit_move_id);
          if (otherSettlementUses.length > 0) {
            return 'Exchange entry is already used by another settlement';
          }

          const gapPartial = partials.find((g) => g && g.active !== false && !g.reversed
            && (g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId)
            && g.id !== after.id);
          if (!gapPartial || roundOwn(gapPartial.amount) !== gap || gapPartial.account_id !== after.account_id) {
            return 'Exchange reconciliation requires a matching gap partial';
          }
          if (difference > 0 && (gapPartial.debit_move_id !== fxId || gapPartial.credit_move_id !== after.credit_move_id || gapPartial.credit_line_index !== after.credit_line_index)) {
            return 'Gap partial must match the overvalued line of the settlement';
          }
          if (difference < 0 && (gapPartial.debit_move_id !== after.debit_move_id || gapPartial.debit_line_index !== after.debit_line_index || gapPartial.credit_move_id !== fxId)) {
            return 'Gap partial must match the overvalued line of the settlement';
          }

          const usesOfFx = partials.filter((g) => g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId);
          if (usesOfFx.length > 2 || usesOfFx.some((g) => g.id !== after.id && g.id !== gapPartial.id)) {
            return 'Exchange entry is already used by another settlement';
          }
        }
      } else if (currD !== ownId || currC !== ownId) {
        // Mixed company/foreign match: only the foreign side carries a currency amount, its proportional share.
        const foreignSide = currD !== ownId ? 'debit' : 'credit';
        const companySide = foreignSide === 'debit' ? 'credit' : 'debit';
        if (after[`${companySide}_amount_currency`] != null) {
          return 'Exchange difference and currency amounts are not valid for company-currency reconciliation';
        }
        const amountCurrency = after[`${foreignSide}_amount_currency`];
        if (amountCurrency == null || !(Number(amountCurrency) > 0)) {
          return 'Currency amounts on foreign partial reconciliation must match and be positive';
        }
        const foreignCurr = read(baseDb, 'res.currency', foreignSide === 'debit' ? currD : currC);
        const roundCurr = (v) => (foreignCurr ? roundCurrency(v, foreignCurr) : round(v));
        const foreignMoveId = after[`${foreignSide}_move_id`];
        const foreignLineIdx = after[`${foreignSide}_line_index`];
        const res = lineResidualBeforePartial(baseDb, db, foreignMoveId, foreignLineIdx, after.id, ownCurrency, foreignCurr);
        if (res.remainingCompany <= 0 || res.remainingCurrency <= 0) {
          return 'The applied amount cannot exceed the open balance available to reconcile';
        }
        const settlementRow = settlementRowForPartial(db, after.id);
        const settlementFx = after.exchange_move_id != null ? settlementRowForPartial(db, after.id, after.exchange_move_id) : null;
        const isMultiSliceRow = Boolean(settlementRow && rowPartialIds(settlementRow.row).length > 1);
        const isMultiSliceFx = Boolean(settlementFx && rowPartialIds(settlementFx.row).length > 1);
        const foreignIsDoc = settlementFx ? foreignMoveId === settlementFx.docMove.id : null;
        const foreignGapOnLine = after.exchange_move_id != null && (!isMultiSliceFx || foreignIsDoc)
          ? roundOwn(partials
              .filter((g) => g.exchange_move_id === after.exchange_move_id
                && (g.debit_move_id === after.exchange_move_id || g.credit_move_id === after.exchange_move_id)
                && ((g.debit_move_id === foreignMoveId && g.debit_line_index === foreignLineIdx)
                  || (g.credit_move_id === foreignMoveId && g.credit_line_index === foreignLineIdx)))
              .reduce((s, g) => s + (Number(g.amount) || 0), 0))
          : 0;
        const foreignSideComp = settlementFx?.row?.payment_company_amount != null && !isMultiSliceFx
          ? roundOwn(foreignIsDoc ? settlementFx.row.company_amount : settlementFx.row.payment_company_amount)
          : roundOwn(after.amount + foreignGapOnLine);
        const expectedCurr = roundOwn(foreignSideComp) >= res.remainingCompany
          ? res.remainingCurrency
          : roundCurr(res.remainingCurrency * foreignSideComp / res.remainingCompany);
        const docTolerance = (isMultiSliceRow
          || (settlementRow && rowPartialIds(settlementRow.row).length <= 1
            && Math.abs(roundCurr(Number(amountCurrency)) - roundCurr(settlementRow.row.amount)) < 1e-9))
          ? Number(foreignCurr?.rounding ?? 0.01) + 1e-9
          : 1e-4;
        if (Math.abs(roundCurr(Number(amountCurrency)) - expectedCurr) > docTolerance) {
          return 'Partial reconciliation currency amount does not match the expected foreign residual';
        }
        const isConsumed = Math.abs(roundCurr(res.remainingCurrency - expectedCurr)) < 1e-9;
        let difference = 0;
        if (settlementFx?.row?.payment_company_amount != null && !isMultiSliceFx) {
          const docVal = roundOwn(settlementFx.row.company_amount);
          const payVal = roundOwn(settlementFx.row.payment_company_amount);
          const foreignVal = foreignIsDoc ? docVal : payVal;
          const companyVal = foreignIsDoc ? payVal : docVal;
          difference = foreignSide === 'debit' ? roundOwn(companyVal - foreignVal) : roundOwn(foreignVal - companyVal);
        } else if (isConsumed) {
          const g = roundOwn(res.remainingCompany - after.amount);
          difference = foreignSide === 'debit' ? -g : g;
        }
        const gap = Math.abs(difference);
        if (gap === 0 && !isMultiSliceFx) {
          if (after.exchange_move_id != null) return 'An exchange entry is not required for this settlement';
        } else if (isMultiSliceFx) {
          const fxId = after.exchange_move_id;
          const fxErr = postedExchangeEntryError(db, fxId, after.account_id, after.company_id);
          if (fxErr) return fxErr;
        } else {
          if (!after.exchange_move_id) return 'An exchange entry is required for foreign reconciliation at different rates';
          const fxId = after.exchange_move_id;
          const expectedNet = difference;
          const overvaluedPartnerId = difference > 0 ? cLine.partner_id : dLine.partner_id;
          const fxErr = postedExchangeEntryError(db, fxId, after.account_id, after.company_id, {
            expectedNet,
            expectedPartnerId: overvaluedPartnerId,
          });
          if (fxErr) return fxErr;

          const movesUsingFx = (db.records['account.move'] ?? []).filter((m) => (m.payments ?? []).some((p) => (
            !p.reversed && p.payment_fx_move_id === fxId
            && !rowPartialIds(p).includes(after.id)
          )));
          if (movesUsingFx.length > 0) return 'Exchange entry is already used by another settlement';

          const otherSettlementUses = partials.filter((g) => (g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId)
            && g.id !== after.id
            && g.debit_move_id !== after.debit_move_id
            && g.credit_move_id !== after.credit_move_id);
          if (otherSettlementUses.length > 0) {
            return 'Exchange entry is already used by another settlement';
          }

          const gapPartial = partials.find((g) => g && g.active !== false && !g.reversed
            && (g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId)
            && g.id !== after.id);
          if (!gapPartial || roundOwn(gapPartial.amount) !== gap || gapPartial.account_id !== after.account_id) {
            return 'Exchange reconciliation requires a matching gap partial';
          }
          if (difference > 0 && (gapPartial.debit_move_id !== fxId || gapPartial.credit_move_id !== after.credit_move_id || gapPartial.credit_line_index !== after.credit_line_index)) {
            return 'Gap partial must match the overvalued line of the settlement';
          }
          if (difference < 0 && (gapPartial.debit_move_id !== after.debit_move_id || gapPartial.debit_line_index !== after.debit_line_index || gapPartial.credit_move_id !== fxId)) {
            return 'Gap partial must match the overvalued line of the settlement';
          }

          const usesOfFx = partials.filter((g) => g.exchange_move_id === fxId || g.debit_move_id === fxId || g.credit_move_id === fxId);
          if (usesOfFx.length > 2 || usesOfFx.some((g) => g.id !== after.id && g.id !== gapPartial.id)) {
            return 'Exchange entry is already used by another settlement';
          }
        }
      }
    }
  }
  return null;
}

/** Block deletion of active `account.partial.reconcile` records. */
function partialReconcileDeleteGuard(_db, r) {
  return r && r.active !== false && !r.reversed
    ? 'Active partial reconciliations cannot be deleted; unreconcile instead'
    : null;
}

export const glReconcileModels = {
  'account.partial.reconcile': {
    label: 'Partial Reconciliation',
    guardLast: true,
    fields: {
      debit_move_id: { type: 'many2one', relation: 'account.move', label: 'Debit Entry', required: true },
      debit_line_index: { type: 'integer', label: 'Debit Line Index', required: true },
      credit_move_id: { type: 'many2one', relation: 'account.move', label: 'Credit Entry', required: true },
      credit_line_index: { type: 'integer', label: 'Credit Line Index', required: true },
      account_id: { type: 'many2one', relation: 'account.account', label: 'Account', required: true },
      amount: { type: 'monetary', label: 'Amount', currency: 'company', required: true },
      debit_amount_currency: { type: 'monetary', label: 'Debit Amount Currency' },
      credit_amount_currency: { type: 'monetary', label: 'Credit Amount Currency' },
      exchange_move_id: { type: 'many2one', relation: 'account.move', label: 'Exchange Difference Entry' },
      date: { type: 'date', label: 'Date', required: true },
      active: { type: 'boolean', label: 'Active', default: true },
      reversed: { type: 'boolean', label: 'Unreconciled', default: false },
      reversal_date: { type: 'date', label: 'Unreconcile Date' },
    },
    guard: partialReconcileGuard,
    invariant: partialReconcileInvariant,
    protectDelete: partialReconcileDeleteGuard,
  },
};

/** Compare two resolved journal items oldest first for FIFO debit/credit matching. */
function compareOldestFirst(a, b) {
  return (a.moveDate || '').localeCompare(b.moveDate || '')
    || (a.dueDate || '').localeCompare(b.dueDate || '')
    || a.move.id - b.move.id
    || a.lineIndex - b.lineIndex;
}

/** Check whether two partner references belong to the same commercial entity (or are both unset). */
function partnersCompatible(db, p1, p2) {
  const a = p1 ?? null;
  const b = p2 ?? null;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a === b || sameCommercialPartner(db, a, b);
}

/** Determine whether a selection of 2 non-writeoff items represents an existing invoice+payment or invoice+credit-note pair. */
function delegatesToJournalItems(db, items) {
  if (items.length !== 2) return false;
  const docs = items.filter((it) => ['out_invoice', 'in_invoice'].includes(it.move.move_type));
  const refunds = items.filter((it) => ['out_refund', 'in_refund'].includes(it.move.move_type));
  if (docs.length === 1 && refunds.length === 1) {
    const ownCurrency = companyCurrencyRecord(db, docs[0].move.company_id ?? 1);
    const currDoc = itemCurrencyId(db, docs[0], ownCurrency);
    const currRef = itemCurrencyId(db, refunds[0], ownCurrency);
    if (currDoc !== currRef) return false;
    return true;
  }
  const invoices = items.filter((it) => isInvoice(it.move));
  if (invoices.length !== 1) return false;
  const other = items.find((it) => it !== invoices[0]);
  return (db.records['account.payment'] ?? []).some((p) => p.move_id === other.move.id && p.state === 'posted');
}

/** Validate write-off parameters and return resolved journal, account, date, label, and partner. */
function validateWriteoffOptions(db, writeoff, { companyId, accountId, net, ownCurrency, groupPartnerId, defaultDate }) {
  if (isCurrencyZero(net, ownCurrency)) throw new Error('Selected items already net to zero; no write-off is needed');
  const woDate = writeoff.date || defaultDate;
  if (!validDate(woDate)) throw new Error('Enter a valid write-off date');
  const companyLock = recordLockDate(db, { company_id: companyId, date: woDate, invoice_date: woDate });
  if (companyLock && woDate <= companyLock) throw new Error(`The period up to ${companyLock} is locked`);
  if (!writeoff.journalId) throw new Error('Select a write-off journal');
  const woJournal = read(db, 'account.journal', Number(writeoff.journalId));
  if (!woJournal || woJournal.active === false || (woJournal.company_id && woJournal.company_id !== companyId)
    || !['general', 'bank', 'cash', 'credit'].includes(woJournal.type)) {
    throw new Error('Select an active journal belonging to this company for the write-off');
  }
  if (!writeoff.accountId) throw new Error('Select a write-off account');
  const woAccount = read(db, 'account.account', Number(writeoff.accountId));
  if (!woAccount || woAccount.active === false || woAccount.deprecated
    || !accountInCompany(woAccount, companyId)
    || woAccount.id === accountId
    || ['asset_receivable', 'liability_payable', 'off_balance'].includes(woAccount.account_type)) {
    throw new Error('Select an active write-off counterpart account belonging to this company');
  }
  const label = String(writeoff.label ?? '').trim();
  if (!label) throw new Error('Set a write-off label');
  return { woJournal, woAccount, woDate, label, groupPartnerId };
}

/** Determine whether `move` is an invoice/bill/refund whose counterpart line is settled on the opposite side. */
function documentSettledByCounterSide(move, line) {
  if (!DOCUMENT_TYPES.includes(move?.move_type)) return false;
  const lineNet = (Number(line.debit) || 0) - (Number(line.credit) || 0);
  return (['out_invoice', 'in_refund'].includes(move.move_type) && lineNet > 0)
    || (['in_invoice', 'out_refund'].includes(move.move_type) && lineNet < 0);
}

/** Partition open items into debit and credit lists with rounded positive remaining balances. */
function splitDebitCreditItems(items, ownCurrency, roundOwn) {
  const debits = [];
  const credits = [];
  for (const it of items) {
    const r = Number(it.reconciledLine.amount_residual) || 0;
    if (isCurrencyZero(r, ownCurrency)) continue;
    if (r > 0) debits.push({ ...it, remaining: roundOwn(r) });
    else if (r < 0) credits.push({ ...it, remaining: roundOwn(-r) });
  }
  return { debits, credits };
}

/** Validate credit-note pairing rules against selected invoices. */
function validateCreditNotePairing(db, items) {
  const docs = items.filter((it) => ['out_invoice', 'in_invoice'].includes(it.move?.move_type));
  const refunds = items.filter((it) => ['out_refund', 'in_refund'].includes(it.move?.move_type));
  for (const ref of refunds) {
    if (ref.move?.reversed_entry_id) {
      if (docs.length > 0) {
        const target = docs.find((d) => d.move?.id === ref.move.reversed_entry_id);
        if (!target) throw new Error('This credit note is linked to another invoice');
        const pairErr = creditNotePairError(db, ref.move, target.move, { allowDifferentCurrencies: true });
        if (pairErr) throw new Error(pairErr);
      }
    } else if (docs.length === 1) {
      const pairErr = creditNotePairError(db, ref.move, docs[0].move, { allowDifferentCurrencies: true });
      if (pairErr) throw new Error(pairErr);
    }
  }
}

/** Validate explicit applied amount bounds when reconciling one debit and one credit item. */
function validateRequestedAmount(amount, debits, credits, ownCurrency, roundOwn) {
  if (amount == null) return null;
  const num = Number(amount);
  if (!Number.isFinite(num) || !(num > 0)) throw new Error('The applied amount must be a positive number');
  const requestedAmount = roundOwn(num);
  if (!(requestedAmount > 0) || isCurrencyZero(requestedAmount, ownCurrency)) throw new Error('The applied amount must be a positive number');
  if (debits.length !== 1 || credits.length !== 1) {
    throw new Error('An explicit reconciliation amount is only supported when reconciling one debit item with one credit item');
  }
  const maxAbsorbable = roundOwn(Math.min(debits[0].remaining, credits[0].remaining));
  const excess = roundOwn(requestedAmount - maxAbsorbable);
  if (excess > 0 && !isCurrencyZero(excess, ownCurrency)) {
    throw new Error(EXCEEDED_AMOUNT_ERROR);
  }
  return requestedAmount;
}

/** Validate selection consistency, currency, partners, locks, write-off options, and explicit amount. */
function validateReconcileSelection(db, items, { date, amount, writeoff }) {
  const companies = new Set(items.map((it) => it.move.company_id ?? 1));
  if (companies.size > 1) throw new Error('Selected journal items must belong to the same company');
  const companyId = [...companies][0];
  const ownCurrency = companyCurrencyRecord(db, companyId);
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));

  const accounts = new Set(items.map((it) => it.line.account_id));
  if (accounts.size > 1) throw new Error('Selected journal items must be on the same account');
  const account = items[0].account;
  if (!isReconcilableAccount(account)) throw new Error('Selected journal items must be on a reconcilable account');

  if (items.some((it) => isExchangeEntry(db, it.move))) {
    throw new Error('Exchange entries cannot be reconciled directly');
  }

  if (items.some((it) => it.reconciledLine?.reconciled === true || isCurrencyZero(Number(it.reconciledLine?.amount_residual) || 0, ownCurrency))) {
    throw new Error('Selected journal items must not already be fully reconciled');
  }

  const compatError = reconcileItemsCompatibilityError(db, items, account, ownCurrency);
  if (compatError) throw new Error(compatError);

  validateCreditNotePairing(db, items);

  for (const it of items) {
    const currId = itemCurrencyId(db, it, ownCurrency);
    if (currId !== (ownCurrency?.id ?? null)) {
      const foreignCurr = read(db, 'res.currency', currId);
      const resCurr = Math.abs(Number(it.reconciledLine?.amount_residual_currency) || 0);
      if (isCurrencyZero(resCurr, foreignCurr)) {
        throw new Error('Selected foreign-currency items must have a non-zero currency balance');
      }
    }
  }

  for (const it of items) {
    const lock = recordLockDate(db, it.move);
    if (lock && date <= lock) throw new Error(`The period up to ${lock} is locked`);
  }

  const net = roundOwn(items.reduce((s, it) => s + Number(it.reconciledLine.amount_residual), 0));
  const distinctPartners = new Set(items.map((it) => it.line.partner_id ?? null));
  const isArAp = RECEIVABLE_PAYABLE.includes(account.account_type);
  const groupPartnerId = isArAp
    ? (items[0].line.partner_id ?? null)
    : (distinctPartners.size === 1 ? [...distinctPartners][0] : null);

  const { debits, credits } = splitDebitCreditItems(items, ownCurrency, roundOwn);

  let validatedWriteoff = null;
  if (writeoff) {
    if (amount != null) {
      throw new Error('An explicit reconciliation amount is only supported when reconciling one debit item with one credit item');
    }
    validatedWriteoff = validateWriteoffOptions(db, writeoff, {
      companyId,
      accountId: account.id,
      net,
      ownCurrency,
      groupPartnerId,
      defaultDate: date,
    });
  } else {
    if (items.length < 2) throw new Error('Select at least two journal items to reconcile');
    if (!debits.length || !credits.length) throw new Error('Select at least one debit item and one credit item to reconcile');
  }

  const requestedAmount = validateRequestedAmount(amount, debits, credits, ownCurrency, roundOwn);

  return { companyId, ownCurrency, roundOwn, account, net, groupPartnerId, validatedWriteoff, requestedAmount };
}

/** Post the balancing write-off journal entry and append its counterpart item to the working selection. */
function postReconcileWriteoff(db, items, { companyId, account, net, groupPartnerId, roundOwn, validatedWriteoff }) {
  const { woJournal, woAccount, woDate, label } = validatedWriteoff;
  const absNet = roundOwn(Math.abs(net));
  const woLines = net > 0
    ? [
        { account: account.id, credit: absNet, debit: 0, partner_id: groupPartnerId, name: label },
        { account: woAccount.id, debit: absNet, credit: 0, partner_id: groupPartnerId, name: label },
      ]
    : [
        { account: account.id, debit: absNet, credit: 0, partner_id: groupPartnerId, name: label },
        { account: woAccount.id, credit: absNet, debit: 0, partner_id: groupPartnerId, name: label },
      ];
  const booked = postEntry(db, {
    journal: woJournal.code,
    journal_id: woJournal.id,
    company: companyId,
    date: woDate,
    ref: label,
    archivedOriginIds: items.map((it) => it.move.id),
    lines: woLines,
  });
  const woMove = read(booked.db, 'account.move', booked.id);
  const woItems = selectedItems(
    booked.db,
    [{ move_id: woMove.id, line_identity: journalItemIdentity(woMove.line_ids[0]) }],
    { allowMultipleEntryLines: true },
  );
  return { db: booked.db, items: [...items, ...woItems] };
}

/** Settle a document (`account.move`) counterpart line when matched through a partial reconciliation link. */
function settleDocumentSide(db, docItem, otherItem, { matchAmt, currencyAmt = null, pairDate, partialReconcileId }) {
  if (!documentSettledByCounterSide(docItem.move, docItem.line)) return db;
  const doc = read(db, 'account.move', docItem.move.id);
  const docCurr = documentCurrency(db, doc);
  const roundDoc = (v) => roundCurrency(v, docCurr);
  const ownCurr = companyCurrencyRecord(db, doc.company_id ?? 1);
  const isForeign = Boolean(docCurr && ownCurr && docCurr.id !== ownCurr.id);

  if (isForeign) {
    const docAmt = currencyAmt != null ? roundDoc(currencyAmt) : roundDoc(matchAmt);
    if (!(docAmt > 0)) return db;
    return appendDocumentSettlement(db, doc.id, {
      amount: docAmt,
      moveId: otherItem.move.id,
      date: pairDate,
      companyAmount: matchAmt,
      lineIndex: docItem.multiInstallment ? docItem.lineIndex : null,
      partialReconcileId,
      consumePayment: true,
    }).db;
  }

  const openDoc = docItem.multiInstallment
    ? roundDoc(installmentSettlementState(db, doc).remainingByIndex.get(docItem.lineIndex) ?? residual(doc, db))
    : roundDoc(residual(doc, db));
  const docAmt = roundDoc(Math.min(openDoc, matchAmt));
  if (!(docAmt > 0)) return db;
  return appendDocumentSettlement(db, doc.id, {
    amount: docAmt,
    moveId: otherItem.move.id,
    date: pairDate,
    companyAmount: docAmt,
    lineIndex: docItem.multiInstallment ? docItem.lineIndex : null,
    partialReconcileId,
    consumePayment: true,
  }).db;
}

/** Derive the common currency amount to match an explicit company budget, or throw if not exactly representable. */
export function deriveCommonCurrencyForBudget(budget, dRemaining, dCurrRemaining, cRemaining, cCurrRemaining, foreignCurr, ownCurrency) {
  const roundCurr = (v) => (foreignCurr ? roundCurrency(v, foreignCurr) : round(v));
  const rateD = dRemaining / dCurrRemaining;
  const rateC = cRemaining / cCurrRemaining;
  const minRate = Math.min(rateD, rateC);
  if (!(minRate > 0)) {
    throw new Error('The applied amount cannot be represented exactly after currency rounding');
  }
  const approxCurr = roundCurr(budget / minRate);
  const step = foreignCurr?.rounding || (foreignCurr?.decimal_places != null ? 10 ** -foreignCurr.decimal_places : 0.01);
  const maxCurr = roundCurr(Math.min(dCurrRemaining, cCurrRemaining));

  const candidates = [];
  for (let delta = 0; delta <= 10; delta++) {
    for (const sign of (delta === 0 ? [1] : [1, -1])) {
      const cand = roundCurr(approxCurr + sign * delta * step);
      if (cand > 0 && cand <= maxCurr + 1e-9 && !candidates.includes(cand)) {
        candidates.push(cand);
      }
    }
  }

  for (const cand of candidates) {
    const valD = lineCurrencyValuation(dRemaining, dCurrRemaining, cand, ownCurrency);
    const valC = lineCurrencyValuation(cRemaining, cCurrRemaining, cand, ownCurrency);
    const base = Math.min(valD, valC);
    if (Math.abs(base - budget) < 1e-9) {
      return cand;
    }
  }
  throw new Error('The applied amount cannot be represented exactly after currency rounding');
}

/** Match debits against credits oldest first, creating `account.partial.reconcile` links and document settlements. */
/**
 * Foreign amount a company-currency match of `matchAmt` consumes from a foreign-currency item (its proportional share,
 * or the whole remainder when the match clears the item), updating the item's running foreign remainder; null for
 * company-currency items.
 */
function consumeForeign(db, item, currencyId, matchAmt, ownCurrency) {
  if (currencyId === (ownCurrency?.id ?? null)) return null;
  const currency = read(db, 'res.currency', currencyId);
  const remaining = item.remainingCurrency ?? Math.abs(Number(item.reconciledLine.amount_residual_currency) || 0);
  const clears = matchAmt >= item.remaining || Math.abs(matchAmt - item.remaining) < 1e-9;
  const consumed = clears
    ? remaining
    : roundCurrency(remaining * matchAmt / item.remaining, currency);
  if (!clears && isCurrencyZero(consumed, currency)) {
    throw new Error('The applied amount cannot be represented in the foreign currency after rounding');
  }
  item.remainingCurrency = roundCurrency(remaining - consumed, currency);
  return consumed;
}

/** Post exchange-difference entry and build its companion partial reconciliation record. */
function postExchangeGap(db, { account, companyId, pairDate, debitItem, creditItem, overvaluedSide, gap, foreignCurrencyId }) {
  const isGain = overvaluedSide === 'credit';
  const partnerId = isGain ? creditItem.line.partner_id : debitItem.line.partner_id;
  const difference = isGain ? gap : -gap;
  const gainLossAccount = exchangeAccount(db, companyId, difference);
  const valueOnly = valueOnlyCurrencyFields(db, account.id, companyId ?? 1, foreignCurrencyId);
  const fxJournalId = exchangeJournal(db, companyId).id;
  const fx = postEntry(db, {
    journal_id: fxJournalId,
    journal: fxJournalId,
    company: companyId ?? 1,
    date: pairDate,
    ref: `Exchange difference ${debitItem.move.name || ''} / ${creditItem.move.name || ''}`.trim(),
    archivedOriginIds: [debitItem.move.id, creditItem.move.id],
    lines: isGain
      ? [
          { account: account.id, debit: gap, credit: 0, partner_id: partnerId, ...valueOnly },
          { account: gainLossAccount, debit: 0, credit: gap },
        ]
      : [
          { account: account.id, debit: 0, credit: gap, partner_id: partnerId, ...valueOnly },
          { account: gainLossAccount, debit: gap, credit: 0 },
        ],
  });
  const fxId = fx.id;
  const gapPartial = isGain
    ? {
        debit_move_id: fxId,
        debit_line_index: 0,
        credit_move_id: creditItem.move.id,
        credit_line_index: creditItem.lineIndex,
        account_id: account.id,
        company_id: companyId,
        amount: gap,
        debit_amount_currency: null,
        credit_amount_currency: 0,
        exchange_move_id: fxId,
        date: pairDate,
        active: true,
        reversed: false,
      }
    : {
        debit_move_id: debitItem.move.id,
        debit_line_index: debitItem.lineIndex,
        credit_move_id: fxId,
        credit_line_index: 0,
        account_id: account.id,
        company_id: companyId,
        amount: gap,
        debit_amount_currency: 0,
        credit_amount_currency: null,
        exchange_move_id: fxId,
        date: pairDate,
        active: true,
        reversed: false,
      };
  return { db: fx.db, fxId, gapPartial };
}

/** Step matching a debit item with a credit item in the same foreign currency. */
function matchForeignPairStep(db, { d, c, budget, account, companyId, matchDate, ownCurrency, roundOwn, foreignCurr }) {
  let next = db;
  let nextBudget = budget;
  const roundCurr = (v) => roundCurrency(v, foreignCurr);
  const remCurrD = d.remainingCurrency != null
    ? d.remainingCurrency
    : Math.abs(Number(d.reconciledLine.amount_residual_currency) || 0);
  const remCurrC = c.remainingCurrency != null
    ? c.remainingCurrency
    : Math.abs(Number(c.reconciledLine.amount_residual_currency) || 0);

  const uncappedCommonCurr = roundCurr(Math.min(remCurrD, remCurrC));
  if (uncappedCommonCurr > 0 && !isCurrencyZero(uncappedCommonCurr, foreignCurr)) {
    const uncappedCompanyValueD = lineCurrencyValuation(d.remaining, remCurrD, uncappedCommonCurr, ownCurrency);
    const uncappedCompanyValueC = lineCurrencyValuation(c.remaining, remCurrC, uncappedCommonCurr, ownCurrency);
    const uncappedBase = Math.min(uncappedCompanyValueD, uncappedCompanyValueC);

    let commonCurr = uncappedCommonCurr;
    // A budget above this pair's value settles the whole pair and carries over to the next pair.
    if (nextBudget != null && nextBudget < uncappedBase) {
      commonCurr = deriveCommonCurrencyForBudget(nextBudget, d.remaining, remCurrD, c.remaining, remCurrC, foreignCurr, ownCurrency);
    }

    const companyValueD = lineCurrencyValuation(d.remaining, remCurrD, commonCurr, ownCurrency);
    const companyValueC = lineCurrencyValuation(c.remaining, remCurrC, commonCurr, ownCurrency);
    const baseAmount = Math.min(companyValueD, companyValueC);
    const difference = roundOwn(companyValueC - companyValueD);
    const gap = Math.abs(difference);
    const pairDate = [matchDate, d.moveDate, c.moveDate].sort().at(-1);

    let fxId = null;
    let gapPartial = null;
    if (gap > 0 && !isCurrencyZero(gap, ownCurrency)) {
      const overvaluedSide = difference > 0 ? 'credit' : 'debit';
      ({ db: next, fxId, gapPartial } = postExchangeGap(next, {
        account,
        companyId,
        pairDate,
        debitItem: d,
        creditItem: c,
        overvaluedSide,
        gap,
        foreignCurrencyId: foreignCurr?.id,
      }));
    }

    const p1 = create(next, 'account.partial.reconcile', {
      debit_move_id: d.move.id,
      debit_line_index: d.lineIndex,
      credit_move_id: c.move.id,
      credit_line_index: c.lineIndex,
      account_id: account.id,
      company_id: companyId,
      amount: baseAmount,
      debit_amount_currency: commonCurr,
      credit_amount_currency: commonCurr,
      exchange_move_id: fxId,
      date: pairDate,
      active: true,
      reversed: false,
    });
    next = p1.db;

    if (gapPartial) {
      next = create(next, 'account.partial.reconcile', gapPartial).db;
    }

    next = settleDocumentSide(next, d, c, { matchAmt: companyValueD, currencyAmt: commonCurr, pairDate, partialReconcileId: p1.id });
    next = settleDocumentSide(next, c, d, { matchAmt: companyValueC, currencyAmt: commonCurr, pairDate, partialReconcileId: p1.id });

    d.remaining = roundOwn(d.remaining - companyValueD);
    d.remainingCurrency = roundCurr(remCurrD - commonCurr);
    c.remaining = roundOwn(c.remaining - companyValueC);
    c.remainingCurrency = roundCurr(remCurrC - commonCurr);
    if (nextBudget != null) nextBudget = roundOwn(nextBudget - baseAmount);
  }
  return { db: next, budget: nextBudget };
}

/** Step matching a debit item with a credit item across mixed company/foreign currencies. */
function matchMixedPairStep(db, { d, c, budget, account, companyId, matchDate, ownCurrency, roundOwn, currD, currC }) {
  let next = db;
  let nextBudget = budget;
  const matchAmt = roundOwn(Math.min(d.remaining, c.remaining, ...(nextBudget != null ? [nextBudget] : [])));
  if (matchAmt > 0 && !isCurrencyZero(matchAmt, ownCurrency)) {
    const consumedD = consumeForeign(next, d, currD, matchAmt, ownCurrency);
    const consumedC = consumeForeign(next, c, currC, matchAmt, ownCurrency);
    const pairDate = [matchDate, d.moveDate, c.moveDate].sort().at(-1);

    d.remaining = roundOwn(d.remaining - matchAmt);
    c.remaining = roundOwn(c.remaining - matchAmt);
    if (nextBudget != null) nextBudget = roundOwn(nextBudget - matchAmt);

    let fxId = null;
    let gapPartial = null;
    if (currD !== (ownCurrency?.id ?? null) && d.remainingCurrency != null && isCurrencyZero(d.remainingCurrency, read(next, 'res.currency', currD))) {
      const gap = d.remaining;
      if (gap > 0 && !isCurrencyZero(gap, ownCurrency)) {
        ({ db: next, fxId, gapPartial } = postExchangeGap(next, {
          account,
          companyId,
          pairDate,
          debitItem: d,
          creditItem: c,
          overvaluedSide: 'debit',
          gap,
          foreignCurrencyId: currD,
        }));
        d.remaining = 0;
      }
    } else if (currC !== (ownCurrency?.id ?? null) && c.remainingCurrency != null && isCurrencyZero(c.remainingCurrency, read(next, 'res.currency', currC))) {
      const gap = c.remaining;
      if (gap > 0 && !isCurrencyZero(gap, ownCurrency)) {
        ({ db: next, fxId, gapPartial } = postExchangeGap(next, {
          account,
          companyId,
          pairDate,
          debitItem: d,
          creditItem: c,
          overvaluedSide: 'credit',
          gap,
          foreignCurrencyId: currC,
        }));
        c.remaining = 0;
      }
    }

    const created = create(next, 'account.partial.reconcile', {
      debit_move_id: d.move.id,
      debit_line_index: d.lineIndex,
      credit_move_id: c.move.id,
      credit_line_index: c.lineIndex,
      account_id: account.id,
      company_id: companyId,
      amount: matchAmt,
      debit_amount_currency: consumedD,
      credit_amount_currency: consumedC,
      exchange_move_id: fxId,
      date: pairDate,
      active: true,
      reversed: false,
    });
    next = created.db;
    if (gapPartial) {
      next = create(next, 'account.partial.reconcile', gapPartial).db;
    }

    next = settleDocumentSide(next, d, c, { matchAmt, currencyAmt: consumedD, pairDate, partialReconcileId: created.id });
    next = settleDocumentSide(next, c, d, { matchAmt, currencyAmt: consumedC, pairDate, partialReconcileId: created.id });
  }
  return { db: next, budget: nextBudget };
}

/** Check whether a debit item and credit item are allowed to pair under credit-note linking rules. */
function canPairItems(d, c) {
  const isRefundC = ['out_refund', 'in_refund'].includes(c.move?.move_type);
  const isDocD = ['out_invoice', 'in_invoice'].includes(d.move?.move_type);
  if (isRefundC && isDocD && c.move?.reversed_entry_id && c.move.reversed_entry_id !== d.move?.id) {
    return false;
  }
  const isRefundD = ['out_refund', 'in_refund'].includes(d.move?.move_type);
  const isDocC = ['out_invoice', 'in_invoice'].includes(c.move?.move_type);
  if (isRefundD && isDocC && d.move?.reversed_entry_id && d.move.reversed_entry_id !== c.move?.id) {
    return false;
  }
  return true;
}

/** Check whether an item still has unconsumed open balance in company currency and foreign currency. */
function isItemOpen(db, it, ownCurrency) {
  if (!it || it.remaining <= 0 || isCurrencyZero(it.remaining, ownCurrency)) return false;
  const currId = itemCurrencyId(db, it, ownCurrency);
  if (currId !== (ownCurrency?.id ?? null) && it.remainingCurrency != null) {
    const foreignCurr = read(db, 'res.currency', currId);
    if (isCurrencyZero(it.remainingCurrency, foreignCurr)) return false;
  }
  return true;
}

/** Select the next debit/credit pair to match, prioritizing linked credit notes with their target invoice. */
function selectNextReconcilePair(db, debits, credits, ownCurrency) {
  // 1. Linked refund on credit side (e.g. customer credit note linked to customer invoice)
  for (const c of credits) {
    if (!isItemOpen(db, c, ownCurrency)) continue;
    if (['out_refund', 'in_refund'].includes(c.move?.move_type) && c.move?.reversed_entry_id) {
      const d = debits.find((it) => isItemOpen(db, it, ownCurrency) && it.move?.id === c.move.reversed_entry_id);
      if (d) return { d, c };
    }
  }

  // 2. Linked refund on debit side (e.g. vendor refund linked to vendor bill)
  for (const d of debits) {
    if (!isItemOpen(db, d, ownCurrency)) continue;
    if (['out_refund', 'in_refund'].includes(d.move?.move_type) && d.move?.reversed_entry_id) {
      const c = credits.find((it) => isItemOpen(db, it, ownCurrency) && it.move?.id === d.move.reversed_entry_id);
      if (c) return { d, c };
    }
  }

  // 3. General FIFO matching: oldest open debit with oldest compatible open credit
  for (const d of debits) {
    if (!isItemOpen(db, d, ownCurrency)) continue;
    for (const c of credits) {
      if (!isItemOpen(db, c, ownCurrency)) continue;
      if (canPairItems(d, c)) return { d, c };
    }
  }

  return null;
}

function matchDebitCreditPairs(db, workingItems, { account, companyId, matchDate, requestedAmount, ownCurrency, roundOwn }) {
  const { debits, credits } = splitDebitCreditItems(workingItems, ownCurrency, roundOwn);
  debits.sort(compareOldestFirst);
  credits.sort(compareOldestFirst);

  if (requestedAmount != null && (debits.length !== 1 || credits.length !== 1)) {
    throw new Error('An explicit reconciliation amount is only supported when reconciling one debit item with one credit item');
  }

  let next = db;
  let budget = requestedAmount;
  while (true) {
    if (budget != null && (budget <= 0 || isCurrencyZero(budget, ownCurrency))) break;
    const pair = selectNextReconcilePair(next, debits, credits, ownCurrency);
    if (!pair) break;
    const { d, c } = pair;
    const prevDRem = d.remaining;
    const prevCRem = c.remaining;
    const prevBudget = budget;

    const currD = itemCurrencyId(next, d, ownCurrency);
    const currC = itemCurrencyId(next, c, ownCurrency);
    const isForeignPair = currD !== (ownCurrency?.id ?? null) && currD === currC;

    if (isForeignPair) {
      const foreignCurr = read(next, 'res.currency', currD);
      ({ db: next, budget } = matchForeignPairStep(next, {
        d, c, budget, account, companyId, matchDate, ownCurrency, roundOwn, foreignCurr,
      }));
    } else {
      ({ db: next, budget } = matchMixedPairStep(next, {
        d, c, budget, account, companyId, matchDate, ownCurrency, roundOwn, currD, currC,
      }));
    }

    if (budget === prevBudget && d.remaining === prevDRem && c.remaining === prevCRem) {
      throw new Error('Reconciliation matching stalled without progress');
    }
  }
  if (budget != null && budget > 0 && !isCurrencyZero(budget, ownCurrency)) {
    throw new Error(EXCEEDED_AMOUNT_ERROR);
  }
  return next;
}

/**
 * Reconcile two or more posted journal items on the same reconcilable account and company:
 * - Two-item invoice + payment or invoice + credit note delegates directly to `reconcileJournalItems`
 *   (preserving partial `amount`, installment targeting, and exchange-difference handling).
 * - General GL selections match debits against credits oldest first through `account.partial.reconcile`
 *   records (and optional posted write-off), settling document sides via `appendDocumentSettlement`.
 */
export function reconcileLedgerItems(db, selections, { date = today(), amount = null, writeoff = null } = {}) {
  const items = selectedItems(db, selections, { allowMultipleEntryLines: true });
  if (!validDate(date)) throw new Error('Enter a valid reconciliation date');

  if (!writeoff && delegatesToJournalItems(db, items)) {
    return reconcileJournalItems(db, selections, { date, amount });
  }

  const ctx = validateReconcileSelection(db, items, { date, amount, writeoff });
  const { db: withWriteoff, items: workingItems } = ctx.validatedWriteoff
    ? postReconcileWriteoff(db, items, ctx)
    : { db, items };

  return matchDebitCreditPairs(withWriteoff, workingItems, {
    ...ctx,
    matchDate: ctx.validatedWriteoff?.woDate ?? date,
  });
}

/** Determine whether a selected item has active non-GL settlements (ordinary payments, write-offs, or bank matches). */
function itemHasLegacySettlement(db, item, activePartialIds) {
  const { move, line, lineIndex, counterpart, multiInstallment } = item;
  const isLegacyRow = (row) => !row.reversed && !rowPartialIds(row).some((pid) => activePartialIds.has(pid));
  if (isInvoice(move)) {
    if (!counterpart) return false;
    const nonGlRows = (move.payments ?? []).filter(isLegacyRow);
    if (!nonGlRows.length) return false;
    if (!multiInstallment) return true;
    const hasTargeted = nonGlRows.some((r) => !r.discount && r.line_index === lineIndex);
    const hasUntargeted = installmentSettlementState(db, { ...move, payments: nonGlRows }).untargetedTouched.has(lineIndex);
    return hasTargeted || hasUntargeted;
  }
  const payments = (db.records['account.payment'] ?? []).filter((p) => p.state === 'posted' && p.move_id === move.id);
  const isPaymentOutstanding = payments.some((p) => p.outstanding_account_id === line.account_id);
  const hasApp = (db.records['account.move'] ?? []).some((inv) => (
    sameCommercialPartner(db, inv.partner_id, line.partner_id)
    && (isPaymentOutstanding || (inv.line_ids ?? []).some((l) => l.account_id === line.account_id))
    && (inv.payments ?? []).some((row) => isLegacyRow(row) && row.move_id === move.id)
  ));
  const hasBank = (db.records['account.bank.statement.line'] ?? []).some((b) => b.bank_move_id && (
    b.bank_move_id === move.id
    || b.payment_move_id === move.id
    || payments.some((p) => statementPaymentIds(db, b).includes(p.id))
    || (b.allocations ?? []).some((a) => a.payment_move_id === move.id || a.writeoff_move_id === move.id)
  ));
  return hasApp || hasBank;
}

function splitProportional(total, slices, totalDocAmt, roundFn) {
  if (slices.length === 1) return [roundFn(total)];
  let used = 0;
  return slices.map((slice, idx) => {
    if (idx === slices.length - 1) return roundFn(total - used);
    const part = roundFn(total * slice.docAmt / totalDocAmt);
    used = roundFn(used + part);
    return part;
  });
}

function splitCumulative(total, slices, totalDocAmt, roundFn) {
  if (slices.length === 1) return [roundFn(total)];
  let used = 0;
  let cumDoc = 0;
  return slices.map((slice, idx) => {
    cumDoc += slice.docAmt;
    const target = idx === slices.length - 1 ? roundFn(total) : roundFn(total * cumDoc / totalDocAmt);
    const part = roundFn(target - used);
    used = roundFn(used + part);
    return part;
  });
}

function documentInstallmentSlices(db, move, counterpartIndices, explicitLineIndex, totalDocAmt, totalCompAmt, ownCurrency, docCurr) {
  const ownId = ownCurrency?.id ?? null;
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));
  const roundDoc = (v) => roundCurrency(v, docCurr);
  const moveItems = reconciledJournalItems(db, move);
  if (Number.isInteger(explicitLineIndex)) {
    if (!counterpartIndices.includes(explicitLineIndex)) throw new Error('Selected installment line does not belong to this document');
    const remComp = roundOwn(Math.abs(Number(moveItems[explicitLineIndex]?.amount_residual) || 0));
    return [{ lineIndex: explicitLineIndex, docAmt: totalDocAmt, compAmt: Math.min(totalCompAmt, remComp) }];
  }
  if (counterpartIndices.length === 1) {
    const idx = counterpartIndices[0];
    const remComp = roundOwn(Math.abs(Number(moveItems[idx]?.amount_residual) || 0));
    return [{ lineIndex: idx, docAmt: totalDocAmt, compAmt: Math.min(totalCompAmt, remComp) }];
  }
  const { remainingByIndex } = installmentSettlementState(db, move);
  const sorted = [...counterpartIndices].sort((a, b) => (
    String(move.line_ids[a].date_maturity ?? move.invoice_date_due ?? move.date ?? '')
      .localeCompare(String(move.line_ids[b].date_maturity ?? move.invoice_date_due ?? move.date ?? ''))
    || a - b
  ));
  const hasCompanyOnlyLinesOnForeignDoc = docCurr?.id !== ownId
    && counterpartIndices.some((idx) => itemCurrencyId(db, { move, line: move.line_ids[idx] }, ownCurrency) === ownId);
  if (hasCompanyOnlyLinesOnForeignDoc && totalCompAmt > 0) {
    let leftComp = totalCompAmt;
    const compSlices = [];
    for (const idx of sorted) {
      if (!(leftComp > 1e-9)) break;
      const remComp = roundOwn(Math.abs(Number(moveItems[idx]?.amount_residual) || 0));
      if (!(remComp > 1e-9)) continue;
      const takeComp = roundOwn(Math.min(remComp, leftComp));
      if (!(takeComp > 1e-9)) continue;
      leftComp = roundOwn(leftComp - takeComp);
      compSlices.push({ lineIndex: idx, compAmt: takeComp });
    }
    if (!compSlices.length) {
      throw new Error('Document has no open installment balance to reconcile');
    }
    const docAmtParts = splitProportional(
      totalDocAmt,
      compSlices.map((s) => ({ docAmt: s.compAmt })),
      roundOwn(compSlices.reduce((sum, s) => sum + s.compAmt, 0)),
      roundDoc,
    );
    return compSlices.map((s, i) => ({ lineIndex: s.lineIndex, docAmt: docAmtParts[i], compAmt: s.compAmt }));
  }
  let left = totalDocAmt;
  const slices = [];
  for (const idx of sorted) {
    if (!(left > 1e-9)) break;
    const remDoc = roundDoc(remainingByIndex.get(idx) ?? 0);
    if (!(remDoc > 1e-9)) continue;
    const remComp = roundOwn(Math.abs(Number(moveItems[idx]?.amount_residual) || 0));
    const takeDoc = roundDoc(Math.min(remDoc, left));
    if (!(takeDoc > 1e-9)) continue;
    const fullLine = takeDoc >= remDoc - 1e-9;
    const takeComp = Math.min(remComp, fullLine ? remComp : lineCurrencyValuation(remComp, remDoc, takeDoc, ownCurrency));
    left = roundDoc(left - takeDoc);
    slices.push({ lineIndex: idx, docAmt: takeDoc, compAmt: takeComp });
  }
  if (!slices.length) {
    throw new Error('Document has no open installment balance to reconcile');
  }
  return slices;
}

/**
 * Create `account.partial.reconcile` link(s) from a document settlement using the exact counterpart
 * line index written on the settling entry and the explicit or earliest-due counterpart line(s) on the document.
 */
export function createDocumentPartialLinks(db, {
  docId,
  lineIndex = null,
  settleMoveId,
  settleLineIndex = null,
  docAmount,
  companyAmount,
  settleCompanyAmount = null,
  fxMoveId = null,
  fxLineIndex = 0,
  date,
}) {
  const doc = read(db, 'account.move', docId);
  const settleMove = read(db, 'account.move', settleMoveId);
  if (!doc || !settleMove) throw new Error('Partial reconciliation requires valid journal entries');
  const companyId = doc.company_id ?? 1;
  const ownCurrency = companyCurrencyRecord(db, companyId);
  const ownId = ownCurrency?.id ?? null;
  const roundOwn = (v) => (ownCurrency ? roundCurrency(v, ownCurrency) : round(v));
  const docCurr = documentCurrency(db, doc);
  const roundDoc = (v) => roundCurrency(v, docCurr);
  const counterpartAccount = invoiceCounterpartAccount(db, doc);
  const counterpartIndices = (doc.line_ids ?? []).flatMap((l, idx) => (
    l.account_id === counterpartAccount
    && RECEIVABLE_PAYABLE.includes(read(db, 'account.account', l.account_id)?.account_type)
      ? [idx]
      : []
  ));
  if (!counterpartIndices.length) throw new Error('Document has no receivable or payable counterpart line');

  if (settleLineIndex != null) {
    const settleLine = settleMove.line_ids?.[settleLineIndex];
    if (!settleLine || settleLine.account_id !== counterpartAccount) {
      throw new Error('Settling entry line index does not match the document counterpart account');
    }
  }

  const totalDocAmt = roundDoc(docAmount);
  const totalDocComp = roundOwn(companyAmount);
  const totalSettleComp = roundOwn(settleCompanyAmount ?? companyAmount);

  const docSlices = documentInstallmentSlices(db, doc, counterpartIndices, lineIndex, totalDocAmt, totalDocComp, ownCurrency, docCurr);
  let pairs;
  if (settleLineIndex != null) {
    const settleBal = roundOwn(Math.abs(Number(reconciledJournalItems(db, settleMove)[settleLineIndex]?.amount_residual) || 0));
    const actualSettleComp = Math.min(totalSettleComp, settleBal);
    const actualDocComp = roundOwn(docSlices.reduce((s, x) => s + x.compAmt, 0));
    const fxGap = roundOwn(actualSettleComp - actualDocComp);
    const fxGapParts = fxGap ? splitCumulative(fxGap, docSlices, totalDocAmt, roundOwn) : docSlices.map(() => 0);
    pairs = docSlices.map((s, i) => ({
      docLineIndex: s.lineIndex,
      settleLineIndex,
      docAmt: s.docAmt,
      docComp: s.compAmt,
      settleComp: roundOwn(s.compAmt + fxGapParts[i]),
    }));
  } else {
    const settleCounterpartIndices = (settleMove.line_ids ?? []).flatMap((l, idx) => (
      l.account_id === counterpartAccount
      && RECEIVABLE_PAYABLE.includes(read(db, 'account.account', l.account_id)?.account_type)
        ? [idx]
        : []
    ));
    if (!settleCounterpartIndices.length) throw new Error('Credit note has no receivable or payable counterpart line');
    const settleCurr = documentCurrency(db, settleMove);
    const settleSlices = documentInstallmentSlices(db, settleMove, settleCounterpartIndices, null, totalDocAmt, totalSettleComp, ownCurrency, settleCurr);
    if (docSlices.length === 1) {
      const actualDocComp = docSlices[0].compAmt;
      const actualSettleComp = roundOwn(settleSlices.reduce((s, x) => s + x.compAmt, 0));
      const fxGap = roundOwn(actualDocComp - actualSettleComp);
      const fxGapParts = fxGap ? splitCumulative(fxGap, settleSlices, totalDocAmt, roundOwn) : settleSlices.map(() => 0);
      pairs = settleSlices.map((s, i) => ({
        docLineIndex: docSlices[0].lineIndex,
        settleLineIndex: s.lineIndex,
        docAmt: s.docAmt,
        docComp: roundOwn(s.compAmt + fxGapParts[i]),
        settleComp: s.compAmt,
      }));
    } else {
      const dQueue = docSlices.map((s) => ({ ...s, remDoc: s.docAmt, remComp: s.compAmt }));
      const sQueue = settleSlices.map((s) => ({ ...s, remDoc: s.docAmt, remComp: s.compAmt }));
      const totalGap = fxMoveId ? roundOwn(totalDocComp - totalSettleComp) : 0;
      pairs = [];
      let di = 0;
      let si = 0;
      while (di < dQueue.length && si < sQueue.length) {
        const d = dQueue[di];
        const s = sQueue[si];
        const pairDoc = roundDoc(Math.min(d.remDoc, s.remDoc));
        if (!(pairDoc > 1e-9)) break;
        const dFinishes = pairDoc >= d.remDoc - 1e-9;
        const sFinishes = pairDoc >= s.remDoc - 1e-9;
        let dComp = dFinishes ? d.remComp : Math.min(d.remComp, lineCurrencyValuation(d.remComp, d.remDoc, pairDoc, ownCurrency));
        let sComp = sFinishes ? s.remComp : Math.min(s.remComp, lineCurrencyValuation(s.remComp, s.remDoc, pairDoc, ownCurrency));
        if (totalGap === 0) {
          if (dFinishes && !sFinishes) sComp = Math.min(dComp, s.remComp);
          else if (sFinishes && !dFinishes) dComp = Math.min(sComp, d.remComp);
          else if (dFinishes && sFinishes) {
            const eq = Math.min(dComp, sComp);
            dComp = eq;
            sComp = eq;
          }
        } else if (totalGap > 0 && dComp < sComp) {
          if (!sFinishes) sComp = Math.min(dComp, s.remComp);
          else if (!dFinishes) dComp = Math.min(d.remComp, sComp);
        } else if (totalGap < 0 && dComp > sComp) {
          if (!dFinishes) dComp = Math.min(sComp, d.remComp);
          else if (!sFinishes) sComp = Math.min(s.remComp, dComp);
        }
        pairs.push({
          docLineIndex: d.lineIndex,
          settleLineIndex: s.lineIndex,
          docAmt: pairDoc,
          docComp: dComp,
          settleComp: sComp,
        });
        d.remDoc = roundDoc(d.remDoc - pairDoc);
        d.remComp = roundOwn(d.remComp - dComp);
        s.remDoc = roundDoc(s.remDoc - pairDoc);
        s.remComp = roundOwn(s.remComp - sComp);
        if (dFinishes || d.remDoc <= 1e-9) di += 1;
        if (sFinishes || s.remDoc <= 1e-9) si += 1;
      }
    }
  }

  const fxMove = fxMoveId ? read(db, 'account.move', fxMoveId) : null;
  const fxLine = fxMove?.line_ids?.[fxLineIndex] ?? null;

  let next = db;
  const partialIds = [];
  for (const pair of pairs) {
    const { docLineIndex, settleLineIndex: sLineIndex, docAmt: sliceDocAmt, docComp, settleComp } = pair;
    const docLine = doc.line_ids[docLineIndex];
    const settleLine = settleMove.line_ids[sLineIndex];
    const docIsDebit = ((Number(docLine.debit) || 0) - (Number(docLine.credit) || 0)) > 0;
    const docBal = roundOwn(Math.abs((Number(docLine.debit) || 0) - (Number(docLine.credit) || 0)));
    const settleBal = roundOwn(Math.abs((Number(settleLine.debit) || 0) - (Number(settleLine.credit) || 0)));
    const currDoc = itemCurrencyId(next, { move: doc, line: docLine }, ownCurrency);
    const currSettle = itemCurrencyId(next, { move: settleMove, line: settleLine }, ownCurrency);
    const docForeignAmt = currDoc !== ownId ? sliceDocAmt : null;
    const settleForeignAmt = currSettle !== ownId ? sliceDocAmt : null;
    const baseAmount = roundOwn(Math.min(docComp, settleComp));
    if (!(baseAmount > 0) || isCurrencyZero(baseAmount, ownCurrency)
      || !(docBal > 0) || isCurrencyZero(docBal, ownCurrency)
      || !(settleBal > 0) || isCurrencyZero(settleBal, ownCurrency)) {
      continue;
    }
    const sliceGap = roundOwn(Math.abs(docComp - settleComp));
    const sliceFxId = fxMoveId ?? null;

    const created = create(next, 'account.partial.reconcile', {
      debit_move_id: docIsDebit ? doc.id : settleMove.id,
      debit_line_index: docIsDebit ? docLineIndex : sLineIndex,
      credit_move_id: docIsDebit ? settleMove.id : doc.id,
      credit_line_index: docIsDebit ? sLineIndex : docLineIndex,
      account_id: counterpartAccount,
      company_id: companyId,
      amount: baseAmount,
      debit_amount_currency: docIsDebit ? docForeignAmt : settleForeignAmt,
      credit_amount_currency: docIsDebit ? settleForeignAmt : docForeignAmt,
      exchange_move_id: sliceFxId,
      date,
      active: true,
      reversed: false,
    });
    next = created.db;
    partialIds.push(created.id);

    if (sliceFxId && fxLine && sliceGap > 0 && !isCurrencyZero(sliceGap, ownCurrency)) {
      const fxIsDebit = ((Number(fxLine.debit) || 0) - (Number(fxLine.credit) || 0)) > 0;
      const overvaluedIsDoc = docComp > settleComp;
      const overvaluedMoveId = overvaluedIsDoc ? doc.id : settleMove.id;
      const overvaluedLineIdx = overvaluedIsDoc ? docLineIndex : sLineIndex;
      const overvaluedCurr = overvaluedIsDoc ? currDoc : currSettle;
      next = create(next, 'account.partial.reconcile', {
        debit_move_id: fxIsDebit ? fxMoveId : overvaluedMoveId,
        debit_line_index: fxIsDebit ? fxLineIndex : overvaluedLineIdx,
        credit_move_id: fxIsDebit ? overvaluedMoveId : fxMoveId,
        credit_line_index: fxIsDebit ? overvaluedLineIdx : fxLineIndex,
        account_id: counterpartAccount,
        company_id: companyId,
        amount: sliceGap,
        debit_amount_currency: (!fxIsDebit && overvaluedCurr !== ownId) ? 0 : null,
        credit_amount_currency: (fxIsDebit && overvaluedCurr !== ownId) ? 0 : null,
        exchange_move_id: fxMoveId,
        date,
        active: true,
        reversed: false,
      }).db;
    }
  }
  return { db: next, partialIds };
}

/** Collect all partial link ids and legacy selections from the selected journal items before writing. */
function collectAndValidateUnreconcile(db, items, date) {
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);
  const activePartialIds = new Set(activePartials.map((g) => g.id));
  const partialIds = new Set();
  const legacySelections = [];
  const selectedDocLinesByMove = new Map();
  for (const it of items) {
    if (!isInvoice(it.move)) continue;
    const set = selectedDocLinesByMove.get(it.move.id) ?? new Set();
    set.add(it.lineIndex);
    selectedDocLinesByMove.set(it.move.id, set);
  }
  const hasNonDocSelection = items.some((it) => !isInvoice(it.move));

  for (const it of items) {
    const lock = recordLockDate(db, it.move);
    if (lock && date <= lock) throw new Error(`The period up to ${lock} is locked`);
    const touched = activePartials.filter((g) => (
      (g.debit_move_id === it.move.id && g.debit_line_index === it.lineIndex)
      || (g.credit_move_id === it.move.id && g.credit_line_index === it.lineIndex)
    ));
    for (const g of touched) partialIds.add(g.id);
    if (isInvoice(it.move) && it.multiInstallment && !hasNonDocSelection && touched.length) {
      const touchedIds = new Set(touched.map((g) => g.id));
      for (const row of it.move.payments ?? []) {
        if (row.reversed || Number.isInteger(row.line_index)) continue;
        const ids = rowPartialIds(row);
        if (!ids.some((id) => touchedIds.has(id))) continue;
        const rowLinks = activePartials.filter((g) => ids.includes(g.id));
        const rowIndices = new Set(rowLinks.map((g) => (g.debit_move_id === it.move.id ? g.debit_line_index : g.credit_line_index)));
        const selectedSet = selectedDocLinesByMove.get(it.move.id) ?? new Set();
        if ([...rowIndices].some((idx) => !selectedSet.has(idx))) {
          throw new Error('This settlement covers multiple installments; unreconcile from the payment item or select all settled installments');
        }
      }
    }
    const hasLegacy = itemHasLegacySettlement(db, it, activePartialIds);
    if (hasLegacy) legacySelections.push({ move_id: it.move.id, line_identity: journalItemIdentity(it.line) });
    if (!touched.length && !hasLegacy) {
      throw new Error('The selected item has no active reconciliation to remove');
    }
  }

  return { partialIds, legacySelections };
}

/**
 * Expand `partialIds` across companion exchange entries, mark links reversed/inactive,
 * reverse any unreversed exchange moves, and create clearing partials between each FX move and its reversal.
 */
export function deactivateSettlementPartials(db, rawPartialIds, date) {
  const partialIds = new Set([...(rawPartialIds ?? [])].filter((id) => id != null));
  if (!partialIds.size) return db;
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);
  const fxMoves = [];
  const visitedFx = new Set();
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const pid of Array.from(partialIds)) {
      const g = activePartials.find((p) => p.id === pid);
      if (g?.exchange_move_id && !visitedFx.has(g.exchange_move_id)) {
        visitedFx.add(g.exchange_move_id);
        const fxMove = read(db, 'account.move', g.exchange_move_id);
        if (fxMove && fxMove.state === 'posted') {
          fxMoves.push(fxMove);
        }
        for (const sibling of activePartials) {
          if ((sibling.exchange_move_id === g.exchange_move_id
            || sibling.debit_move_id === g.exchange_move_id
            || sibling.credit_move_id === g.exchange_move_id)
            && !partialIds.has(sibling.id)) {
            partialIds.add(sibling.id);
            expanded = true;
          }
        }
      }
    }
  }

  const touchedLinks = activePartials.filter((g) => partialIds.has(g.id));
  if (!touchedLinks.length) return db;
  for (const g of touchedLinks) {
    if (g.date && date < g.date) throw new Error('Enter an unreconciliation date on or after the matching date');
    for (const mId of [g.debit_move_id, g.credit_move_id]) {
      const move = read(db, 'account.move', mId);
      const lock = move && recordLockDate(db, move);
      if (lock && date <= lock) throw new Error(`The period up to ${lock} is locked`);
    }
  }

  for (const fxMove of fxMoves) {
    const fxDate = fxMove.invoice_date ?? fxMove.date ?? '';
    if (fxDate && date < fxDate) throw new Error('Enter an unreconciliation date on or after the matching date');
    const lock = recordLockDate(db, fxMove);
    if (lock && date <= lock) throw new Error(`The period up to ${lock} is locked`);
  }

  let next = db;
  for (const g of touchedLinks) {
    next = write(next, 'account.partial.reconcile', g.id, {
      reversed: true,
      active: false,
      reversal_date: date,
    });
  }
  for (const fxMove of fxMoves) {
    let revMove = (next.records['account.move'] ?? []).find((m) => m.state === 'posted' && m.reversed_entry_id === fxMove.id);
    if (!revMove) {
      const reversed = reverseEntry(next, fxMove, date, { reconciliation_reversal: true });
      next = reversed.db;
      revMove = read(next, 'account.move', reversed.id);
    }
    const matchedAccountId = touchedLinks.find((g) => g.exchange_move_id === fxMove.id)?.account_id;
    const fxAccountLineIdx = (fxMove.line_ids ?? []).findIndex((l) => l.account_id === matchedAccountId);
    if (fxAccountLineIdx >= 0 && revMove) {
      const alreadyCleared = (next.records['account.partial.reconcile'] ?? []).some((g) => (
        g && g.active !== false && !g.reversed
        && ((g.debit_move_id === fxMove.id && g.credit_move_id === revMove.id)
          || (g.debit_move_id === revMove.id && g.credit_move_id === fxMove.id))
      ));
      const fxLine = fxMove.line_ids[fxAccountLineIdx];
      const revLine = revMove.line_ids?.[fxAccountLineIdx];
      if (!alreadyCleared && revLine) {
        const debitBal = (Number(fxLine.debit) || 0) - (Number(fxLine.credit) || 0);
        const isFxDebit = debitBal > 0;
        const amount = Math.abs(debitBal);
        next = create(next, 'account.partial.reconcile', {
          debit_move_id: isFxDebit ? fxMove.id : revMove.id,
          debit_line_index: fxAccountLineIdx,
          credit_move_id: isFxDebit ? revMove.id : fxMove.id,
          credit_line_index: fxAccountLineIdx,
          account_id: fxLine.account_id,
          company_id: fxMove.company_id ?? 1,
          amount,
          debit_amount_currency: null,
          credit_amount_currency: null,
          exchange_move_id: null,
          date,
          active: true,
          reversed: false,
        }).db;
      }
    }
  }
  return next;
}

/**
 * Remove matching for given partial links: validate locks and matching dates, reverse exchange moves,
 * unapply invoice settlement rows, and deactivate partial reconcile records.
 */
function applyUnreconcilePartials(db, partialIds, date, { rowId = null } = {}) {
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const move of db.records['account.move'] ?? []) {
      for (const row of move.payments ?? []) {
        if (row.reversed) continue;
        if (rowId != null && row.id !== rowId) continue;
        const ids = rowPartialIds(row);
        if (!ids.some((id) => partialIds.has(id))) continue;
        for (const id of ids) {
          if (!partialIds.has(id)) {
            partialIds.add(id);
            expanded = true;
          }
        }
        if (!row.discount) {
          for (const disc of move.payments ?? []) {
            if (disc.discount && !disc.reversed && disc.payment_move_id === row.move_id
              && (!Number.isInteger(row.line_index) || !Number.isInteger(disc.line_index) || disc.line_index === row.line_index)) {
              for (const did of rowPartialIds(disc)) {
                if (!partialIds.has(did)) {
                  partialIds.add(did);
                  expanded = true;
                }
              }
            }
          }
        }
      }
    }
    for (const pid of Array.from(partialIds)) {
      const g = activePartials.find((p) => p.id === pid);
      if (!g?.exchange_move_id) continue;
      for (const sibling of activePartials) {
        if ((sibling.exchange_move_id === g.exchange_move_id
          || sibling.debit_move_id === g.exchange_move_id
          || sibling.credit_move_id === g.exchange_move_id)
          && !partialIds.has(sibling.id)) {
          partialIds.add(sibling.id);
          expanded = true;
        }
      }
    }
  }

  const rawDocRows = [];
  if (partialIds.size) {
    for (const move of db.records['account.move'] ?? []) {
      const rows = (move.payments ?? []).filter((p) => !p.reversed
        && rowPartialIds(p).some((id) => partialIds.has(id))
        && (rowId != null ? p.id === rowId : true));
      if (!rows.length) continue;
      const lock = recordLockDate(db, move);
      if (lock && date <= lock) throw new Error(`The period up to ${lock} is locked`);
      for (const row of rows) {
        rawDocRows.push({ moveId: move.id, move, row, lineIndex: Number.isInteger(row.line_index) ? row.line_index : null });
      }
    }
  }

  const ownedPaymentMovesByDoc = new Map();
  for (const { moveId, row } of rawDocRows) {
    if (!row.discount) {
      const set = ownedPaymentMovesByDoc.get(moveId) ?? new Set();
      set.add(row.move_id);
      ownedPaymentMovesByDoc.set(moveId, set);
    }
  }

  const creditPairs = [];
  const docRows = [];
  const pairedKey = new Set();
  for (const entry of rawDocRows) {
    const { moveId, move, row, lineIndex } = entry;
    if (row.discount && ownedPaymentMovesByDoc.get(moveId)?.has(row.payment_move_id)) {
      continue;
    }
    const rowKey = `${moveId}:${row.id ?? row.move_id}`;
    if (pairedKey.has(rowKey)) continue;
    const reciprocal = rawDocRows.find((other) => (
      other !== entry
      && other.moveId === row.move_id
      && other.row.move_id === moveId
      && !other.row.discount
      && !row.discount
      && isInvoice(move) && isInvoice(other.move)
      && (row.reciprocal_row_id == null || other.row.id === row.reciprocal_row_id)
      && (other.row.reciprocal_row_id == null || row.id === other.row.reciprocal_row_id)
    ));
    if (reciprocal) {
      pairedKey.add(rowKey);
      pairedKey.add(`${reciprocal.moveId}:${reciprocal.row.id ?? reciprocal.row.move_id}`);
      creditPairs.push({ docId: moveId, otherId: reciprocal.moveId, rowId: row.id ?? null, otherRowId: reciprocal.row.id ?? null, lineIndex });
      continue;
    }
    paymentUnapplication(db, moveId, row.move_id, date, { lineIndex, partialReconcileId: rowPartialIds(row)[0] ?? null, rowId: row.id });
    docRows.push({ moveId, row, lineIndex });
  }

  let next = deactivateSettlementPartials(db, partialIds, date);
  for (const { docId, otherId, rowId: rId, otherRowId, lineIndex } of creditPairs) {
    next = unapplyCreditNoteSettlement(next, docId, otherId, date, { rowId: rId, otherRowId, lineIndex });
  }
  for (const { moveId, row, lineIndex } of docRows) {
    next = unapplyPaymentCredit(next, moveId, row.move_id, date, {
      lineIndex,
      partialReconcileId: rowPartialIds(row)[0] ?? null,
      partialAlreadyDeactivated: true,
      rowId: row.id,
    });
  }
  return next;
}

/**
 * Remove an existing partial reconciliation link through the GL unreconciliation workflow:
 * deactivates the partial link, unapplies the matched invoice settlement, and reverses exchange entries.
 */
export function unreconcilePartialReconcile(db, partialId, { date = today(), rowId = null } = {}) {
  if (!validDate(date)) throw new Error('Enter a valid reversal date');
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);
  if (!activePartials.some((g) => g.id === partialId)) {
    throw new Error('The selected settlement has no active reconciliation to remove');
  }
  return applyUnreconcilePartials(db, new Set([partialId]), date, { rowId });
}

/**
 * Remove reconciliations on selected journal items. Active `account.partial.reconcile` links are marked
 * reversed/inactive without reversing their underlying journal entries (including write-offs created by
 * Reconcile with write-off), while document residuals, cash-basis releases, and unapplied payment credits are restored.
 */
export function unreconcileLedgerItems(db, selections, { date = today() } = {}) {
  const items = selectedItems(db, selections, { allowMultipleEntryLines: true });
  if (!validDate(date)) throw new Error('Enter a valid reversal date');

  const { partialIds, legacySelections } = collectAndValidateUnreconcile(db, items, date);

  let next = db;
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed && partialIds.has(g.id));
  const bankLineIds = new Set();
  for (const it of items) {
    if (isInvoice(it.move)) {
      const movePartials = activePartials.filter((g) => g.debit_move_id === it.move.id || g.credit_move_id === it.move.id);
      const sourceIds = new Set(movePartials.map((g) => (g.debit_move_id === it.move.id ? g.credit_move_id : g.debit_move_id)));
      for (const b of search(next, 'account.bank.statement.line')) {
        if (!b.bank_move_id) continue;
        if ((b.allocations ?? []).some((a) => a.invoice_id === it.move.id && (sourceIds.has(a.payment_move_id) || sourceIds.has(a.writeoff_move_id) || (!a.payment_move_id && sourceIds.has(b.bank_move_id))))) {
          bankLineIds.add(b.id);
        }
      }
    } else {
      const sourceIds = new Set([it.move.id]);
      const payments = search(next, 'account.payment').filter((p) => p.state === 'posted' && p.move_id === it.move.id);
      for (const b of search(next, 'account.bank.statement.line')) {
        if (!b.bank_move_id) continue;
        if (sourceIds.has(b.bank_move_id) || sourceIds.has(b.payment_move_id)
          || payments.some((p) => statementPaymentIds(next, b).includes(p.id))
          || (b.allocations ?? []).some((a) => sourceIds.has(a.payment_move_id) || sourceIds.has(a.writeoff_move_id))) {
          bankLineIds.add(b.id);
        }
      }
    }
  }
  for (const bankId of bankLineIds) {
    const stmtLine = read(next, 'account.bank.statement.line', bankId);
    if (stmtLine?.bank_move_id) {
      next = unreconcile(next, stmtLine, date).db;
    }
  }
  const stillActiveIds = new Set(
    (next.records['account.partial.reconcile'] ?? [])
      .filter((g) => g && g.active !== false && !g.reversed && partialIds.has(g.id))
      .map((g) => g.id),
  );
  if (stillActiveIds.size) {
    next = applyUnreconcilePartials(next, stillActiveIds, date);
  }
  if (legacySelections.length) {
    const stillLegacy = legacySelections.filter((sel) => {
      const m = read(next, 'account.move', sel.move_id);
      const idx = (m?.line_ids ?? []).findIndex((l) => journalItemIdentity(l) === sel.line_identity);
      if (!m || idx < 0) return false;
      const itemsForMove = reconciledJournalItems(next, m);
      return itemHasLegacySettlement(next, { move: m, line: itemsForMove[idx], lineIndex: idx }, new Set());
    });
    if (stillLegacy.length) next = unreconcileJournalItems(next, stillLegacy, { date });
  }
  return next;
}
