// Customer and vendor payments: posted with their own bank entry and applied to the partner's open invoices.
import { accountInCompany } from './account-company.js';
import { create, getActiveCompany, postNote, read, search, unlink, write } from '../orm.js';
import { monthFilters, nextName, promptedAmount, sameCommercialPartner, today, validDate } from './common.js';
import { defaultPaymentJournalId, exchangeJournal, installmentSettlementState, invoiceCounterpartAccount, isReconcilableAccount, isNoEntryPayment, journalItemIdentity, journalId, noEntryPaymentAllowed, outstandingAccount, partnerAccount, paymentJournal, paymentName, paymentStatementLines, pendingNoEntryPayments, postEntry, reconciledJournalItems, statementPaymentIds, stornoLine, valueOnlyCurrencyFields } from './ledger.js';
import { CHARGE_BEARERS, DEFAULT_CHARGE_BEARER } from './sepa.js';
import { appendDocumentSettlement, applyCreditNote, bookEarlyDiscount, discountAvailable, isInbound, isInvoice, isPurchase, isRefund, liquidityForeignFields, liquidityLineCurrencyId, payWithDiscount, registerPayment, releaseCashBasis, residual, settleWriteoff, settlingEntries } from './accounting.js';
import { bankStatementAllocationForRow, bookedByBank, datedLockDelete, datedLockGuard, isExchangeEntry, lockedSettlementInvariant, moveDate, moveDeleteGuard, paymentInvariant, paymentInvoiceError, recordLockDate, returnCompanies, rowPartialIds, SETTLES, settlementFxError, settlementOwnedFxIds, taxClosingSpec } from './finance.js';
import { postAnalytic } from './analyticplus.js';
import { checkPaymentCurrency, companyCurrencyRecord, documentCurrency, isCurrencyZero, round, roundCurrency } from '../money.js';
import { conversionRate, rateAt, toCompany } from './currency.js';
import { paymentCompanyAmount, settlementCompanyAmount } from './settlement.js';
import { resolveAndValidateRecipientBank } from './partnerbank.js';
import { exchangeAccount } from './exchange-account.js';
import { isLegacyPaymentRelease, isPaymentMatched, noEntryPaymentChanged, noEntryPaymentError, noEntryPaymentWriteError, unreconcile } from './bank.js';
import { createDocumentPartialLinks, deactivateSettlementPartials, reconcileLedgerItems, unreconcilePartialReconcile } from './glReconcile.js';
import { shouldBePaid } from './billcontrol.js';
import { companyFilter, currentCompany, recipientBankCompanyError } from './company.js';
import { defaultPaymentMethodLineId, isMethodLineJournal, partnerPaymentMethodDefaults, paymentMethodLineError, preferredPaymentMethodLine } from './paymentmethod.js';
import { openActivitiesText } from './mail.js';
import { isOpeningDeferralMove } from './deferred.js';
import { hasMultiCurrency } from './money.js';
import { WITHHOLD_OPTIONS, buildWithholdingJournalItems, hasWithholdingTaxes, moveWithholdingNetResidual, moveWithholdingResidual, onchangeWithholdingLine, prepareDefaultWithholdingLines, rescaleWithholdingLines, totalWithholdingLineAmount, withholdingLineFieldsSpec, withholdingPaymentError, withholdingTaxUseFor } from './withholding.js';

const money = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

// Which open documents a payment settles, by direction and partner side.
const amountMismatch = (a, b) => round(Number(a) - b) !== 0;
export { SETTLES };

/** Resolve a selection against current records, never against list order or a caller's stale values. */
export function selectedItems(db, selections, { allowMultipleEntryLines = false, requireReconcilable = true, allowedStates = ['posted'] } = {}) {
  if (!selections?.length) throw new Error('Select journal items first');
  const seen = new Set();
  const reconciledByMove = new Map();
  const missingMessage = allowedStates.length === 1 && allowedStates[0] === 'posted'
    ? 'The selected journal item is missing, ambiguous or no longer posted; refresh the list'
    : 'The selected journal item is missing or ambiguous; refresh the list';
  return selections.map(({ move_id, line_identity, line_index }) => {
    const key = JSON.stringify([move_id, line_index ?? line_identity]);
    if (seen.has(key)) throw new Error('Select each journal item only once');
    seen.add(key);
    const move = read(db, 'account.move', move_id);
    let line;
    let lineIndex;
    if (line_index != null && Number.isInteger(line_index)) {
      if (!move || !allowedStates.includes(move.state) || line_index < 0 || line_index >= (move?.line_ids ?? []).length) {
        throw new Error(missingMessage);
      }
      line = move.line_ids[line_index];
      if (line_identity && journalItemIdentity(line) !== line_identity) {
        throw new Error(missingMessage);
      }
      lineIndex = line_index;
    } else {
      const matches = (move?.line_ids ?? []).filter((l) => journalItemIdentity(l) === line_identity);
      if (!move || !allowedStates.includes(move.state) || matches.length !== 1) throw new Error(missingMessage);
      [line] = matches;
      lineIndex = (move.line_ids ?? []).indexOf(line);
    }
    const account = read(db, 'account.account', line.account_id);
    const counterpart = ['asset_receivable', 'liability_payable'].includes(account?.account_type);
    if (requireReconcilable && (!account || !(account.reconcile === true || counterpart))) throw new Error('Select items on a reconcilable account');
    // Multi-installment invoices and bills legitimately split one receivable/payable total across dated counterpart lines.
    const sameCounterpart = (move.line_ids ?? []).filter((item) => item.account_id === line.account_id && item.partner_id === line.partner_id);
    if (!allowMultipleEntryLines && sameCounterpart.length !== 1 && !(isInvoice(move) && counterpart)) throw new Error('This entry has multiple counterpart items; settle it from its document workflow');
    const multiInstallment = isInvoice(move) && counterpart && sameCounterpart.length > 1;
    let lineResidual = isInvoice(move) ? residual(move, db) : 0;
    if (multiInstallment) {
      const { remainingByIndex } = installmentSettlementState(db, move);
      if (remainingByIndex.has(lineIndex)) lineResidual = remainingByIndex.get(lineIndex);
    }
    if (!reconciledByMove.has(move.id)) reconciledByMove.set(move.id, reconciledJournalItems(db, move));
    const reconciledLine = reconciledByMove.get(move.id)[lineIndex];
    const mDate = moveDate(move);
    return {
      move,
      line,
      lineIndex,
      account,
      counterpart,
      multiInstallment,
      lineResidual,
      reconciledLine,
      moveDate: mDate,
      dueDate: line.date_maturity ?? move.invoice_date_due ?? mDate,
    };
  });
}

/** Cap or validate requested settlement amount against an explicit installment line when multi-installment. */
function installmentTargetAmount(item, amount) {
  if (!item.multiInstallment) return amount;
  if (!(item.lineResidual > 0)) throw new Error('The selected installment has no remaining open balance');
  if (amount == null) return item.lineResidual;
  const num = Number(amount);
  return Number.isFinite(num) && num > 0 ? Math.min(num, item.lineResidual) : amount;
}

/** Match a payment credit or standalone credit note against an open invoice using the underlying workflow. */
export function reconcileJournalItems(db, selections, { date, amount = null } = {}) {
  const items = selectedItems(db, selections);
  if (!validDate(date)) throw new Error('Enter a valid reconciliation date');
  if (items.length !== 2) throw new Error('Select one invoice counterpart and one payment or credit note counterpart');
  const docs = items.filter(({ move }) => ['out_invoice', 'in_invoice'].includes(move.move_type));
  const refunds = items.filter(({ move }) => ['out_refund', 'in_refund'].includes(move.move_type));
  if (docs.length === 1 && refunds.length === 1) {
    const [doc] = docs;
    const [refund] = refunds;
    if (!doc.counterpart || !refund.counterpart) throw new Error('Select the invoice and credit note receivable or payable items');
    if (refund.line.account_id !== doc.line.account_id || refund.line.partner_id !== doc.line.partner_id) throw new Error('Selected items must have the same account and partner');
    const targetAmount = installmentTargetAmount(doc, amount);
    return applyCreditNote(db, refund.move.id, doc.move.id, date, targetAmount, doc.multiInstallment ? { lineIndex: doc.lineIndex } : {});
  }
  const invoices = items.filter(({ move }) => isInvoice(move));
  if (invoices.length !== 1) throw new Error('Select one invoice counterpart and one payment counterpart');
  const [invoice] = invoices;
  const source = items.find((item) => item !== invoice);
  if (source.line.account_id !== invoice.line.account_id || source.line.partner_id !== invoice.line.partner_id) throw new Error('Selected items must have the same account and partner');
  if (!invoice.counterpart) throw new Error('Select the invoice receivable or payable item');
  const payments = search(db, 'account.payment').filter((p) => p.move_id === source.move.id && p.state === 'posted');
  if (payments.length !== 1) throw new Error('The selected entry must have an explicit posted payment link');
  if (date < (invoice.move.invoice_date ?? '')) throw new Error('Reconciliation date cannot be before the invoice date');
  const targetAmount = installmentTargetAmount(invoice, amount);
  return applyPaymentCredit(db, payments[0].id, invoice.move.id, date, targetAmount, invoice.multiInstallment ? { lineIndex: invoice.lineIndex } : {});
}

/** Write off only an explicitly selected document counterpart, using explicit journal/account choices. */
export function writeoffJournalItem(db, selections, { date, amount, journalId, accountId, label } = {}) {
  const items = selectedItems(db, selections);
  if (items.length !== 1 || !isInvoice(items[0].move) || !items[0].counterpart) throw new Error('Select one invoice receivable or payable item to write off');
  const [{ move, line, lineIndex, multiInstallment, lineResidual }] = items;
  if (!validDate(date) || date < (move.invoice_date ?? '')) throw new Error('Enter a valid write-off date on or after the invoice date');
  if (!journalId) throw new Error('Select a write-off journal');
  if (!accountId) throw new Error('Select a write-off account');
  const account = read(db, 'account.account', accountId);
  if (!account || account.active === false || account.deprecated || ['asset_receivable', 'liability_payable', 'off_balance'].includes(account.account_type) || accountId === line.account_id) throw new Error('Select an active write-off counterpart account, not a receivable or payable');
  const maxAmount = multiInstallment ? lineResidual : residual(move, db);
  if (!Number.isFinite(Number(amount)) || !(Number(amount) > 0) || Number(amount) > maxAmount) throw new Error('Enter a positive write-off amount within the remaining invoice balance');
  return settleWriteoff(db, move.id, Number(amount), toCompany(db, move.currency_id, Number(amount), date, move.company_id), date, {
    journalId,
    accountId,
    label,
    lineIndex: multiInstallment ? lineIndex : null,
  }).db;
}

/**
 * Filter active invoice settlement rows matching a selected installment, rejecting ambiguous shared settlements.
 * @param {object} db
 * @param {object} move
 * @param {number} lineIndex
 * @param {Set<number>} selectedIndices
 * @returns {object[]}
 */
function installmentRowsForUnreconcile(db, move, lineIndex, selectedIndices) {
  const allRows = (move.payments ?? []).filter((row) => !row.reversed);
  const targetedRows = allRows.filter((row) => !row.discount && row.line_index === lineIndex);
  const targetedIds = new Set(targetedRows.map((row) => row.move_id));
  const matchedTargeted = allRows.filter((row) => row.line_index === lineIndex
    || (row.discount && targetedIds.has(row.payment_move_id) && (!Number.isInteger(row.line_index) || row.line_index === lineIndex)));
  const targetedPayMoves = new Set(allRows.filter((row) => !row.discount && Number.isInteger(row.line_index)).map((row) => row.move_id));
  const untargetedRows = allRows.filter((row) => !Number.isInteger(row.line_index) && !(row.discount && targetedPayMoves.has(row.payment_move_id)));
  const { untargetedTouched } = installmentSettlementState(db, move);
  const touchesUntargeted = untargetedTouched.has(lineIndex);
  const allUntargetedSelected = [...untargetedTouched].every((idx) => selectedIndices.has(idx));
  if (matchedTargeted.length) {
    return touchesUntargeted && allUntargetedSelected
      ? [...new Set([...matchedTargeted, ...untargetedRows])]
      : matchedTargeted;
  }
  if (touchesUntargeted) {
    if (!allUntargetedSelected) {
      throw new Error('This settlement covers multiple installments; unreconcile from the payment item or select all settled installments');
    }
    return untargetedRows;
  }
  throw new Error('The selected installment has no active settlements');
}

/** Release the selected settlements through their owning bank/payment reversal workflow. */
export function unreconcileJournalItems(db, selections, { date } = {}) {
  const items = selectedItems(db, selections);
  if (!validDate(date)) throw new Error('Enter a valid reversal date');
  const selectedIndicesByMove = new Map();
  for (const item of items) {
    if (!item.multiInstallment) continue;
    const set = selectedIndicesByMove.get(item.move.id) ?? new Set();
    set.add(item.lineIndex);
    selectedIndicesByMove.set(item.move.id, set);
  }
  const unapplications = new Map();
  const creditNotePairs = new Map();
  const pairedRowKey = new Map();
  const rowKey = (m, row) => {
    if (row.id != null) return `${m.id}:id:${row.id}`;
    let occ = 0;
    for (const r of m.payments ?? []) {
      if (r === row) break;
      if (r.id == null && (r.line_index ?? null) === (row.line_index ?? null)) occ += 1;
    }
    return `${m.id}:line:${row.line_index ?? ''}:occ:${occ}`;
  };
  const bankIds = new Set();
  const writeoffs = new Map();
  for (const { move, line, lineIndex, counterpart, multiInstallment } of items) {
    if (isInvoice(move) && !counterpart) throw new Error('Select the invoice receivable or payable item');
    const rows = isInvoice(move)
      ? (multiInstallment
        ? installmentRowsForUnreconcile(db, move, lineIndex, selectedIndicesByMove.get(move.id) ?? new Set())
        : (move.payments ?? []).filter((row) => !row.reversed))
      : [];
    const sourceIds = new Set(isInvoice(move) ? rows.map((row) => row.move_id) : [move.id]);
    const payments = search(db, 'account.payment').filter((p) => p.state === 'posted' && sourceIds.has(p.move_id));
    const isPaymentOutstanding = !isInvoice(move) && payments.some((p) => p.outstanding_account_id === line.account_id);
    const applications = isInvoice(move) ? [] : search(db, 'account.move').filter((invoice) =>
      sameCommercialPartner(db, invoice.partner_id, line.partner_id)
      && (isPaymentOutstanding || (invoice.line_ids ?? []).some((l) => l.account_id === line.account_id))
      && (invoice.payments ?? []).some((row) => !row.reversed && row.move_id === move.id));
    // An invoice item only releases bank lines reconciled directly against it; a bank match of a payment belongs to the payment's items.
    const banks = search(db, 'account.bank.statement.line').filter((b) => b.bank_move_id && (isInvoice(move)
      ? (b.allocations ?? []).some((a) => a.invoice_id === move.id && (sourceIds.has(a.payment_move_id) || sourceIds.has(a.writeoff_move_id) || (!a.payment_move_id && sourceIds.has(b.bank_move_id))))
      : sourceIds.has(b.bank_move_id) || sourceIds.has(b.payment_move_id) || payments.some((p) => statementPaymentIds(db, b).includes(p.id))
        || (b.allocations ?? []).some((a) => sourceIds.has(a.payment_move_id) || sourceIds.has(a.writeoff_move_id))));
    if (!isInvoice(move) && !banks.length && !applications.length) throw new Error('The selected item has no active settlement');
    if (!isInvoice(move) && !counterpart && !isPaymentOutstanding && !banks.some((b) => read(db, 'account.journal', b.journal_id)?.suspense_account_id === line.account_id)) throw new Error('Select a linked receivable, payable, outstanding or suspense item');
    for (const bank of banks) bankIds.add(bank.id);
    const bankMatched = (moveId) => banks.some((b) => b.bank_move_id === moveId || b.payment_move_id === moveId
      || (b.allocations ?? []).some((a) => a.payment_move_id === moveId || a.writeoff_move_id === moveId)
      || statementPaymentIds(db, b).some((id) => payments.some((p) => p.id === id && p.move_id === moveId)));
    // Unreconcile only removes the matching: payments stay posted and their credit becomes available again.
    if ((counterpart || isPaymentOutstanding) && !isInvoice(move) && payments.length && !bankMatched(move.id)) {
      for (const invoice of applications) {
        for (const row of (invoice.payments ?? []).filter((r) => !r.reversed && r.move_id === move.id)) {
          const targetIndex = Number.isInteger(row.line_index) ? row.line_index : null;
          unapplications.set(row.id != null ? `${invoice.id}:${row.id}` : `${invoice.id}:${move.id}:${targetIndex ?? ''}`, { invoiceId: invoice.id, moveId: move.id, lineIndex: targetIndex, rowId: row.id ?? null });
        }
      }
    }
    for (const row of rows) {
      if (row.discount && payments.some((p) => p.move_id === row.payment_move_id)) continue;
      if (bankMatched(row.move_id)) continue;
      const targetIndex = Number.isInteger(row.line_index) ? row.line_index : null;
      if (payments.some((p) => p.move_id === row.move_id)) {
        unapplications.set(row.id != null ? `${move.id}:${row.id}` : `${move.id}:${row.move_id}:${targetIndex ?? ''}`, { invoiceId: move.id, moveId: row.move_id, lineIndex: targetIndex, rowId: row.id ?? null });
        continue;
      }
      const source = read(db, 'account.move', row.move_id);
      if (isInvoice(source) && !row.discount) {
        const myKey = rowKey(move, row);
        if (pairedRowKey.has(myKey)) continue;
        const reciprocalPool = (source.payments ?? []).filter((r) => !r.reversed && !r.discount && r.move_id === move.id && Number(r.amount) === Number(row.amount));
        const reciprocal = reciprocalPool.find((r) => (!r.date || !row.date || r.date === row.date) && !pairedRowKey.has(rowKey(source, r)))
          ?? reciprocalPool.find((r) => !pairedRowKey.has(rowKey(source, r)));
        const otherKey = reciprocal ? rowKey(source, reciprocal) : `${source.id}:unmatched:${myKey}`;
        pairedRowKey.set(myKey, otherKey);
        if (reciprocal) pairedRowKey.set(otherKey, myKey);
        const pairKey = [myKey, otherKey].sort().join('|');
        creditNotePairs.set(pairKey, { docId: move.id, otherId: source.id, rowId: row.id ?? null, otherRowId: reciprocal?.id ?? null, lineIndex: targetIndex });
        continue;
      }
      if (source?.move_type !== 'entry' || row.discount) throw new Error('This settlement must be reversed from its originating document workflow');
      writeoffs.set(`${move.id}:${row.move_id}:${targetIndex ?? ''}`, { invoiceId: move.id, moveId: row.move_id, lineIndex: targetIndex });
    }
    if (!isInvoice(move) && !payments.length && !banks.length) {
      if (applications.length !== 1) throw new Error('No uniquely linked settlement can be unreconciled for this item');
      const matchedRows = (applications[0].payments ?? []).filter((r) => !r.reversed && r.move_id === move.id);
      for (const row of matchedRows) {
        const targetIndex = Number.isInteger(row.line_index) ? row.line_index : null;
        writeoffs.set(`${applications[0].id}:${move.id}:${targetIndex ?? ''}`, { invoiceId: applications[0].id, moveId: move.id, lineIndex: targetIndex });
      }
    }
    if (isInvoice(move) && !rows.length) throw new Error('The selected invoice has no active settlements');
  }
  // These functions return immutable snapshots: publish nothing unless the whole operation succeeds.
  let next = db;
  for (const id of bankIds) next = unreconcile(next, read(next, 'account.bank.statement.line', id), date).db;
  for (const { invoiceId, moveId, lineIndex, rowId } of unapplications.values()) next = unapplyPaymentCredit(next, invoiceId, moveId, date, { lineIndex, rowId });
  for (const { docId, otherId, rowId, otherRowId, lineIndex } of creditNotePairs.values()) next = unapplyCreditNoteSettlement(next, docId, otherId, date, { rowId, otherRowId, lineIndex });
  for (const { invoiceId, moveId, lineIndex } of writeoffs.values()) next = reverseWriteoff(next, invoiceId, moveId, date, { lineIndex });
  return next;
}

/** Whether a document's invoice date is later than the payment date, so the payment cannot settle it. */
const invoiceAfterPayment = (move, date) => Boolean(move.invoice_date && move.invoice_date > date);

/**
 * Post a draft payment. With an invoice it pays that invoice; otherwise one entry is booked for the whole amount
 * and stays as unapplied credit (matching happens explicitly via reconciliation or credit widgets).
 */
export function postPayment(db, p) {
  if (p.state !== 'draft') throw new Error('Only draft payments can be confirmed');

  if (p.is_internal_transfer) {
    if (!Number.isFinite(Number(p.amount)) || !(Number(p.amount) > 0)) {
      throw new Error('The amount must be a finite positive number');
    }
    const companyId = p.company_id ?? 1;
    const company = read(db, 'res.company', companyId);
    if (!company?.transfer_account_id) {
      throw new Error('Internal transfer account is not set for this company');
    }
    const transferAccount = read(db, 'account.account', company.transfer_account_id);
    if (!transferAccount || transferAccount.active === false || !accountInCompany(transferAccount, companyId) || transferAccount.account_type !== 'asset_current' || !transferAccount.reconcile) {
      throw new Error('Internal transfer account must be an active, reconcilable current-asset account of the company');
    }
    const companyCurrency = companyCurrencyRecord(db, companyId);
    if (transferAccount.currency_id && transferAccount.currency_id !== companyCurrency.id) {
      throw new Error('Internal transfer account currency must match the company currency');
    }
    if (!p.journal_id) throw new Error('Select a source journal');
    if (!p.destination_journal_id) throw new Error('Select a destination journal');
    if (p.journal_id === p.destination_journal_id) {
      throw new Error('The destination journal must be different from the source journal');
    }

    const sourceJournal = read(db, 'account.journal', p.journal_id);
    const destJournal = read(db, 'account.journal', p.destination_journal_id);
    if (!sourceJournal || !['bank', 'cash'].includes(sourceJournal.type)) {
      throw new Error('The source journal must be a bank or cash journal');
    }
    if (!destJournal || !['bank', 'cash'].includes(destJournal.type)) {
      throw new Error('The destination journal must be a bank or cash journal');
    }
    if ((sourceJournal.company_id ?? 1) !== companyId || (destJournal.company_id ?? 1) !== companyId) {
      throw new Error('The destination journal must belong to the same company');
    }

    const date = p.date ?? today();
    const companyRound = (n) => roundCurrency(n, companyCurrency);
    const isForeignCurrency = !!p.currency_id && p.currency_id !== companyCurrency.id;
    const rawAmount = Number(p.amount);
    const amount = isForeignCurrency
      ? toCompany(db, p.currency_id, rawAmount, date, companyId)
      : companyRound(rawAmount);

    const sourceVia = paymentJournal(db, sourceJournal.id, companyId);
    const sourceOutstanding = outstandingAccount(db, sourceJournal, companyId, false);
    const sourceLiquidity = sourceOutstanding ?? sourceVia.accountId;

    const destVia = paymentJournal(db, destJournal.id, companyId);
    const destOutstanding = outstandingAccount(db, destJournal, companyId, true);
    const destLiquidity = destOutstanding ?? destVia.accountId;

    const explicitName = p.name && p.name !== '/' ? p.name : null;
    const preName = explicitName ?? paymentName(db, sourceJournal, date);

    const payCurrency = isForeignCurrency ? read(db, 'res.currency', p.currency_id) : null;
    const foreignDocAmount = isForeignCurrency ? roundCurrency(rawAmount, payCurrency) : null;
    const transferFx = (sign) =>
      isForeignCurrency ? { currency_id: p.currency_id, amount_currency: sign * foreignDocAmount } : {};

    const sourceLiqCurrency = liquidityLineCurrencyId(db, sourceJournal, sourceLiquidity, p.currency_id, companyId);
    const sourceLiqFx = (sign) => liquidityForeignFields(db, {
      currencyId: sourceLiqCurrency, companyAmount: amount * sign, date, companyId,
      docAmount: isForeignCurrency && sourceLiqCurrency === p.currency_id ? sign * foreignDocAmount : null,
    });

    const destLiqCurrency = liquidityLineCurrencyId(db, destJournal, destLiquidity, p.currency_id, companyId);
    const destLiqFx = (sign) => liquidityForeignFields(db, {
      currencyId: destLiqCurrency, companyAmount: amount * sign, date, companyId,
      docAmount: isForeignCurrency && destLiqCurrency === p.currency_id ? sign * foreignDocAmount : null,
    });

    const { db: sourceBooked, id: sourceMoveId } = postEntry(db, {
      journal: sourceVia.code,
      journal_id: sourceJournal.id,
      date,
      ref: p.memo || preName,
      company: companyId,
      lines: [
        { account: transferAccount.id, debit: amount, credit: 0, partner_id: null, ...transferFx(1) },
        { account: sourceLiquidity, debit: 0, credit: amount, partner_id: null, ...sourceLiqFx(-1) },
      ],
    });

    const { db: destBooked, id: destMoveId } = postEntry(sourceBooked, {
      journal: destVia.code,
      journal_id: destJournal.id,
      date,
      ref: p.memo || preName,
      company: companyId,
      lines: [
        { account: destLiquidity, debit: amount, credit: 0, partner_id: null, ...destLiqFx(1) },
        { account: transferAccount.id, debit: 0, credit: amount, partner_id: null, ...transferFx(-1) },
      ],
    });

    let recDb = destBooked;

    const sourceEntry = read(recDb, 'account.move', sourceMoveId);
    const destEntry = read(recDb, 'account.move', destMoveId);
    const sourceLineIdx = sourceEntry.line_ids.findIndex((l) => l.account_id === transferAccount.id && Number(l.debit) > 0);
    const destLineIdx = destEntry.line_ids.findIndex((l) => l.account_id === transferAccount.id && Number(l.credit) > 0);

    recDb = reconcileLedgerItems(recDb, [
      { move_id: sourceMoveId, line_index: sourceLineIdx, line_identity: journalItemIdentity(sourceEntry.line_ids[sourceLineIdx]) },
      { move_id: destMoveId, line_index: destLineIdx, line_identity: journalItemIdentity(destEntry.line_ids[destLineIdx]) },
    ], { date });

    const name = explicitName ?? paymentName(recDb, sourceJournal, date, read(recDb, 'account.move', sourceMoveId).name);
    const destName = paymentName(recDb, destJournal, date, read(recDb, 'account.move', destMoveId).name);

    const existingPaired = p.paired_internal_transfer_payment_id ? read(recDb, 'account.payment', p.paired_internal_transfer_payment_id) : null;
    const existingDestLine = existingPaired?.payment_method_line_id ? read(recDb, 'account.payment.method.line', existingPaired.payment_method_line_id) : null;
    const destMethodLineId = (existingDestLine && existingDestLine.journal_id === destJournal.id && existingDestLine.payment_type === 'inbound')
      ? existingDestLine.id
      : defaultPaymentMethodLineId(recDb, destJournal.id, 'inbound');

    const destVals = {
      name: destName, payment_type: 'inbound', partner_type: null, partner_id: null, is_internal_transfer: true,
      journal_id: destJournal.id, destination_journal_id: sourceJournal.id, amount: p.amount, currency_id: p.currency_id ?? null,
      date, memo: p.memo || null, state: 'posted', move_id: destMoveId, destination_move_id: sourceMoveId,
      outstanding_account_id: destOutstanding, unapplied: 0, company_id: companyId, paired_internal_transfer_payment_id: p.id,
      payment_method_line_id: destMethodLineId,
    };
    const created = existingPaired?.state === 'draft' ? null : create(recDb, 'account.payment', destVals);
    const destPaymentId = created ? created.id : existingPaired.id;
    const withDestPayment = created ? created.db : write(recDb, 'account.payment', destPaymentId, destVals);

    const currentMethodLine = p.payment_method_line_id ? read(withDestPayment, 'account.payment.method.line', p.payment_method_line_id) : null;
    const sourceMethodLineId = (currentMethodLine && currentMethodLine.journal_id === sourceJournal.id && currentMethodLine.payment_type === 'outbound')
      ? currentMethodLine.id
      : defaultPaymentMethodLineId(withDestPayment, sourceJournal.id, 'outbound');

    return write(withDestPayment, 'account.payment', p.id, {
      name,
      state: 'posted',
      payment_type: 'outbound',
      partner_type: null,
      partner_id: null,
      move_id: sourceMoveId,
      destination_move_id: destMoveId,
      journal_id: sourceJournal.id,
      outstanding_account_id: sourceOutstanding,
      unapplied: 0,
      paired_internal_transfer_payment_id: destPaymentId,
      payment_method_line_id: sourceMethodLineId,
    });
  }

  if (!p.partner_id) throw new Error('Set the partner');
  if (!Number.isFinite(Number(p.amount)) || !(Number(p.amount) > 0)) throw new Error('The amount must be a finite positive number');
  const bankError = recipientBankCompanyError(db, p);
  if (bankError) throw new Error(bankError);
  let currentPayment = p;
  if (!p.invoice_id && p.payment_type === 'outbound' && p.partner_type === 'supplier') {
    const resolvedBankId = resolveAndValidateRecipientBank(db, p.partner_id, p.partner_bank_id, { companyId: p.company_id ?? 1 });
    if (resolvedBankId && resolvedBankId !== p.partner_bank_id) {
      currentPayment = { ...p, partner_bank_id: resolvedBankId };
      db = write(db, 'account.payment', p.id, { partner_bank_id: resolvedBankId });
    }
  }
  const date = currentPayment.date ?? today();
  if (currentPayment.currency_id) {
    const curr = read(db, 'res.currency', currentPayment.currency_id);
    if (!curr || curr.active === false) throw new Error('The payment currency must be active');
  }
  if (currentPayment.invoice_id) {
    const invoice = read(db, 'account.move', currentPayment.invoice_id);
    if (!invoice || invoice.state !== 'posted' || !isInvoice(invoice)) throw new Error('Only posted invoices and bills can be paid');
    if (invoiceAfterPayment(invoice, date)) throw new Error(`The payment date cannot be before the invoice date of ${invoice.name}`);
  }
  const withholdOnly = currentPayment.withhold === 'withhold';
  const payCompanyId = currentPayment.company_id ?? 1;
  const selectedJ = currentPayment.journal_id ? read(db, 'account.journal', currentPayment.journal_id) : null;
  const fallbackGeneralJ = withholdOnly && !currentPayment.journal_id
    ? search(db, 'account.journal').find((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === payCompanyId))
    : null;
  const effectiveJournalRec = fallbackGeneralJ ?? selectedJ;
  const resolvedJournal = withholdOnly && effectiveJournalRec?.type === 'general' && effectiveJournalRec.active !== false && (!effectiveJournalRec.company_id || effectiveJournalRec.company_id === payCompanyId)
    ? { id: effectiveJournalRec.id, code: effectiveJournalRec.code, accountId: null }
    : paymentJournal(db, currentPayment.journal_id, payCompanyId);
  const resolvedJournalRec = read(db, 'account.journal', resolvedJournal.id);
  if (!(withholdOnly && resolvedJournalRec?.type === 'general') && isMethodLineJournal(resolvedJournalRec)) {
    if (!currentPayment.payment_method_line_id) throw new Error('Please define a payment method line on your payment.');
    const lineErr = paymentMethodLineError(db, { ...currentPayment, journal_id: resolvedJournal.id });
    if (lineErr) throw new Error(lineErr);
  }
  if (currentPayment.invoice_id) {
    const invoice = read(db, 'account.move', currentPayment.invoice_id);
    return payWithDiscount(db, invoice.id, Number(currentPayment.amount), date, {
      paymentId: currentPayment.id,
      journalId: resolvedJournal.id,
      memo: currentPayment.memo,
      currencyId: currentPayment.currency_id ?? invoice.currency_id ?? companyCurrencyRecord(db, invoice.company_id)?.id,
      withhold: currentPayment.withhold ?? 'payment',
      withholdingLines: currentPayment.withholding_line_ids ?? [],
      noEntry: true,
      ...(currentPayment.check_number != null ? { checkNumber: currentPayment.check_number } : {}),
      ...(currentPayment.partner_bank_id ? { partnerBankId: currentPayment.partner_bank_id } : {}),
      ...(currentPayment.payment_method_line_id ? { paymentMethodLineId: currentPayment.payment_method_line_id } : {}),
    });
  }
  const via = resolvedJournal;
  const journalRecord = resolvedJournalRec;
  const explicitName = currentPayment.name && currentPayment.name !== '/' ? currentPayment.name : null;
  const preName = explicitName ?? paymentName(db, journalRecord, date);
  const isTaxOrDirect = currentPayment.is_tax_payment || currentPayment.return_id || currentPayment.destination_account_id || currentPayment.destination_account_code;
  const inbound = currentPayment.payment_type === 'inbound';
  const journal = read(db, 'account.journal', via.id);
  const outstanding = withholdOnly ? null : outstandingAccount(db, journal, payCompanyId, inbound, currentPayment.payment_method_line_id);
  const liquidity = withholdOnly ? null : (outstanding ?? via.accountId);
  let taxClosing = null;
  if (currentPayment.return_id || currentPayment.is_tax_payment) {
    const ret = read(db, 'account.return', currentPayment.return_id);
    const payCompanyId = currentPayment.company_id ?? 1;
    let companies = [];
    try { if (ret) companies = returnCompanies(db, ret); } catch { companies = []; }
    if (!ret || ret.state !== 'submitted' || !companies.includes(payCompanyId)) throw new Error('A submitted tax return is required for settlement');
    const obligations = taxClosingSpec(db, ret, payCompanyId).obligations ?? [];
    const expectedObligation = obligations.find((o) => (
      o.account_id === currentPayment.destination_account_id && o.partner_id === currentPayment.partner_id
    ));
    if (!expectedObligation || inbound !== (expectedObligation.amount < 0) || amountMismatch(currentPayment.amount, Math.abs(expectedObligation.amount))) {
      throw new Error('Payment must match the tax return obligation');
    }
    const matches = (ret.closing_move_ids ?? []).flatMap((id) => {
      const move = read(db, 'account.move', id);
      if (!move || move.state !== 'posted' || (move.company_id ?? 1) !== payCompanyId) return [];
      return (move.line_ids ?? []).map((line, index) => ({ move, line, index })).filter(({ line }) =>
        line.account_id === currentPayment.destination_account_id && line.partner_id === currentPayment.partner_id
        && round((Number(line.credit) || 0) - (Number(line.debit) || 0)) === expectedObligation.amount);
    });
    if (matches.length !== 1 || (matches[0].move.payments ?? []).some((row) => !row.reversed && (row.line_index == null || row.line_index === matches[0].index))) {
      throw new Error('An unsettled tax closing obligation is required');
    }
    taxClosing = matches[0];
  }
  let counterpart;
  if (currentPayment.destination_account_id) {
    counterpart = read(db, 'account.account', currentPayment.destination_account_id)?.id;
    if (!counterpart) throw new Error('The configured destination account does not exist');
  } else if (currentPayment.destination_account_code) {
    throw new Error('Select the destination account by record');
  } else {
    counterpart = partnerAccount(db, currentPayment.partner_id, currentPayment.company_id, currentPayment.partner_type === 'supplier' ? 'payable' : 'receivable');
  }
  const companyCurrency = companyCurrencyRecord(db, currentPayment.company_id);
  const companyRound = (n) => roundCurrency(n, companyCurrency);
  const isForeignCurrency = !!currentPayment.currency_id && currentPayment.currency_id !== companyCurrency.id;
  // For foreign-currency payments: debit/credit in company currency; lines also carry currency_id + amount_currency.
  const rawAmount = Number(currentPayment.amount);
  const amount = isForeignCurrency
    ? toCompany(db, currentPayment.currency_id, rawAmount, date, currentPayment.company_id)
    : companyRound(rawAmount);
  const payCurrency = isForeignCurrency ? read(db, 'res.currency', currentPayment.currency_id) : companyCurrency;
  const foreignDocAmount = isForeignCurrency ? roundCurrency(rawAmount, payCurrency) : null;
  const effectiveWithhold = currentPayment.withhold ?? 'payment';
  const rawWhLines = effectiveWithhold === 'payment' ? [] : (currentPayment.withholding_line_ids ?? []);
  const { db: dbAfterWh, entryLines: whEntryLines, resolvedLines: resolvedWhLines, whTotalDoc, whTotalComp } = buildWithholdingJournalItems(db, {
    companyId: payCompanyId,
    date,
    partnerId: currentPayment.partner_id,
    partnerType: currentPayment.partner_type ?? 'customer',
    inbound,
    isRefund: (currentPayment.partner_type === 'customer' && !inbound) || (currentPayment.partner_type === 'supplier' && inbound),
    currencyId: currentPayment.currency_id ?? companyCurrency?.id,
    journal,
    liquidityAccountId: liquidity,
    outstandingAccountId: outstanding,
    withhold: effectiveWithhold,
    lines: rawWhLines,
    consumeSequences: true,
  });
  const payStep = Number(payCurrency?.rounding ?? 0.01);
  if (withholdOnly) {
    if (!resolvedWhLines.length) throw new Error('Withhold Only requires at least one withholding line');
    if (Math.abs(whTotalDoc - roundCurrency(rawAmount, payCurrency)) > payStep + 1e-9) {
      throw new Error('In Withhold Only mode, total withheld amount must equal the payment amount');
    }
  } else if (whTotalDoc > roundCurrency(rawAmount, payCurrency) + payStep + 1e-9) {
    throw new Error('Total withholding amount cannot exceed the payment amount');
  }
  const netCompAmount = withholdOnly ? 0 : Math.max(0, companyRound(amount - whTotalComp));
  const netDocAmount = withholdOnly ? 0 : Math.max(0, roundCurrency(rawAmount - whTotalDoc, payCurrency));
  // Counterpart line keeps the payment currency; liquidity line derives from the journal currency.
  const counterpartFx = (sign) =>
    isForeignCurrency ? { currency_id: currentPayment.currency_id, amount_currency: sign * foreignDocAmount } : {};
  const liquidityCurrency = liquidityLineCurrencyId(dbAfterWh, journal, liquidity, currentPayment.currency_id, payCompanyId);
  const liquidityFx = (sign) => liquidityForeignFields(dbAfterWh, {
    currencyId: liquidityCurrency, companyAmount: netCompAmount * sign, date, companyId: payCompanyId,
    docAmount: isForeignCurrency && liquidityCurrency === currentPayment.currency_id ? sign * netDocAmount : null,
  });
  const liquidityLines = (withholdOnly || netCompAmount <= 0)
    ? []
    : [{ account: liquidity, ...(inbound ? { debit: netCompAmount } : { credit: netCompAmount }), partner_id: currentPayment.partner_id, ...liquidityFx(inbound ? 1 : -1) }];
  const { db: booked, id: moveId } = postEntry(dbAfterWh, {
    journal: via.code, journal_id: journal.id, date, ref: currentPayment.memo || preName,
    lines: inbound
      ? [...liquidityLines, { account: counterpart, credit: amount, partner_id: currentPayment.partner_id, ...counterpartFx(-1) }, ...whEntryLines]
      : [{ account: counterpart, debit: amount, partner_id: currentPayment.partner_id, ...counterpartFx(1) }, ...liquidityLines, ...whEntryLines],
    company: payCompanyId,
    is_tax_payment: Boolean(currentPayment.is_tax_payment || currentPayment.return_id),
    tax_return_id: currentPayment.return_id ?? null,
  });
  const name = explicitName ?? paymentName(booked, journal, date, read(booked, 'account.move', moveId).name);
  const registered = write(booked, 'account.payment', p.id, {
    name, state: 'posted', move_id: moveId, journal_id: via.id, outstanding_account_id: outstanding,
    payment_method_line_id: withholdOnly && journal.type === 'general' ? null : currentPayment.payment_method_line_id,
    withhold: effectiveWithhold,
    withholding_line_ids: resolvedWhLines,
    unapplied: isTaxOrDirect ? 0 : amount,
  });
  const settled = taxClosing ? write(registered, 'account.move', taxClosing.move.id, {
    amount_paid: companyRound((Number(taxClosing.move.amount_paid) || 0) + amount), payment_date: date,
    payments: [...(taxClosing.move.payments ?? []), { date, amount, move_id: moveId, company_amount: amount, line_index: taxClosing.index }],
  }) : registered;
  return settled;
}

/**
 * Allocate an available amount of payment credit against an invoice's residual balance.
 * Returns { db, left, taken }.
 */
export function allocatePaymentToInvoice(db, payment, invoice, availableCredit, date = today(), requestedAmount = null, { lineIndex = null } = {}) {
  if (!(availableCredit > 0)) return { db, left: availableCredit, taken: 0 };
  const inbound = payment.payment_type === 'inbound';
  const companyCurrency = companyCurrencyRecord(db, invoice.company_id);
  const companyRound = (n) => roundCurrency(n, companyCurrency);
  const rate = rateAt(db, invoice.currency_id, date, invoice.company_id);
  const docCurrency = documentCurrency(db, invoice);
  const step = Number(docCurrency?.rounding ?? 0.01);
  const invResidual = residual(invoice, db);
  const maxTake = requestedAmount != null ? Math.min(invResidual, Number(requestedAmount)) : invResidual;
  const take = Math.min(maxTake, Number((Math.floor((availableCredit * rate / step) + 1e-9) * step).toPrecision(15)));
  const cashAmount = companyRound(take / rate);
  const companyAmount = settlementCompanyAmount(db, invoice, take);
  if (!(take > 0) || !(cashAmount > 0) || cashAmount > availableCredit) return { db, left: availableCredit, taken: 0 };
  const diff = companyRound((cashAmount - companyAmount) * (inbound ? 1 : -1));
  let withFx = db;
  let fxMove = null;
  const moveId = payment.move_id;
  if (diff) {
    const counterpart = payment.destination_account_code
      || (payment.destination_account_id ? read(db, 'account.account', payment.destination_account_id)?.code : null)
      || invoiceCounterpartAccount(db, invoice);
    const counterpartForced = valueOnlyCurrencyFields(withFx, counterpart, invoice.company_id, invoice.currency_id);
    const fxJournalId = exchangeJournal(withFx, invoice.company_id).id;
    const fx = postEntry(withFx, {
      journal_id: fxJournalId, journal: fxJournalId, company: invoice.company_id ?? 1, date, ref: `Exchange difference ${payment.name}`,
      archivedOriginIds: [invoice.id, ...(payment.move_id ? [payment.move_id] : [])],
      lines: diff > 0
        ? [{ account: counterpart, debit: diff, partner_id: payment.partner_id, ...counterpartForced }, { account: exchangeAccount(withFx, invoice.company_id, diff), credit: diff }]
        : [{ account: counterpart, credit: -diff, partner_id: payment.partner_id, ...counterpartForced }, { account: exchangeAccount(withFx, invoice.company_id, diff), debit: -diff }],
    });
    withFx = { ...fx.db, records: { ...fx.db.records, 'account.move': fx.db.records['account.move'].map((entry) => entry.id === fx.id ? { ...entry, fx_payment_move_id: moveId, fx_invoice_id: invoice.id } : entry) } };
    fxMove = fx.id;
  }
  const paymentMove = read(withFx, 'account.move', moveId);
  const counterpartAcc = invoiceCounterpartAccount(withFx, invoice);
  const openPayLines = reconciledJournalItems(withFx, paymentMove)
    .map((line, idx) => ({ line, idx }))
    .filter(({ line }) => (
      line.account_id === counterpartAcc
      && !line.reconciled
      && sameCommercialPartner(withFx, line.partner_id, invoice.partner_id)
      && ((inbound ? (Number(line.credit) || 0) - (Number(line.debit) || 0) : (Number(line.debit) || 0) - (Number(line.credit) || 0)) > 0)
    ));
  if (openPayLines.length !== 1) {
    throw new Error('Cannot identify the open payment counterpart line to reconcile');
  }
  const linked = createDocumentPartialLinks(withFx, {
    docId: invoice.id,
    lineIndex,
    settleMoveId: moveId,
    settleLineIndex: openPayLines[0].idx,
    docAmount: take,
    companyAmount,
    settleCompanyAmount: cashAmount,
    fxMoveId: fxMove,
    fxLineIndex: 0,
    date,
  });
  const settled = appendDocumentSettlement(linked.db, invoice.id, {
    amount: take,
    moveId,
    date,
    companyAmount,
    paymentCompanyAmount: cashAmount,
    paymentFxMoveId: fxMove,
    lineIndex,
    partialReconcileId: linked.partialIds[0],
    partialReconcileIds: linked.partialIds,
    partnerBankId: payment.partner_bank_id,
    final: take >= invResidual,
    note: `Payment ${payment.name} applied: ${take}`,
  }).db;
  return {
    db: settled,
    left: companyRound(availableCredit - cashAmount),
    taken: take,
  };
}

/**
 * Apply an outstanding (unapplied) payment credit to an open invoice of the same commercial partner and company.
 */
export function applyPaymentCredit(db, paymentIdOrRec, invoiceIdOrRec, date = today(), amount = null, options = {}) {
  const payment = typeof paymentIdOrRec === 'object' && paymentIdOrRec !== null ? paymentIdOrRec : read(db, 'account.payment', paymentIdOrRec);
  if (!payment || payment.state !== 'posted' || !payment.move_id) throw new Error('A posted payment is required');
  if (payment.destination_account_id || payment.destination_account_code || payment.is_tax_payment || payment.return_id) {
    throw new Error('A payment with a direct destination account or tax return cannot settle invoices');
  }
  const availableCredit = Number(payment.unapplied) || 0;
  if (!(availableCredit > 0)) throw new Error('This payment has no unapplied credit');

  const invoice = typeof invoiceIdOrRec === 'object' && invoiceIdOrRec !== null ? invoiceIdOrRec : read(db, 'account.move', invoiceIdOrRec);
  if (!invoice || invoice.state !== 'posted' || !isInvoice(invoice)) throw new Error('A posted invoice or bill is required');
  if (!(residual(invoice, db) > 0)) throw new Error('The invoice is already paid');
  if (['exception', 'no'].includes(shouldBePaid(db, invoice))) {
    throw new Error('Resolve or approve the three-way matching exception before registering payment');
  }

  if (!sameCommercialPartner(db, payment.partner_id, invoice.partner_id)) {
    throw new Error('The payment and invoice must belong to the same commercial partner');
  }
  if ((payment.company_id ?? 1) !== (invoice.company_id ?? 1)) {
    throw new Error('The payment and invoice must belong to the same company');
  }
  if (!SETTLES[payment.partner_type]?.[payment.payment_type]?.includes(invoice.move_type)) {
    throw new Error('The payment cannot settle this document type');
  }
  if (payment.partner_bank_id && invoice.partner_bank_id && payment.partner_bank_id !== invoice.partner_bank_id) {
    throw new Error('The recipient bank account does not match');
  }

  const appDate = date ?? today();
  if (!validDate(appDate)) throw new Error('A valid application date is required');
  if (appDate < (payment.date ?? '')) throw new Error('Application date cannot be before the payment date');
  if (appDate < (invoice.invoice_date ?? '')) throw new Error('Application date cannot be before the invoice date');
  if (amount != null && (!Number.isFinite(Number(amount)) || Number(amount) <= 0)) {
    throw new Error('The applied amount must be a positive number');
  }

  const { db: nextDb, left, taken } = allocatePaymentToInvoice(db, payment, invoice, availableCredit, appDate, amount, options);
  if (!(taken > 0)) throw new Error('Could not allocate payment credit to invoice');

  const withPayment = write(nextDb, 'account.payment', payment.id, { unapplied: left });
  return postNote(withPayment, 'account.payment', payment.id, `Applied ${money(taken)} credit to ${invoice.name}`);
}

/** Validate an exact application inverse before any journal entry or balance is changed. */
export function paymentUnapplication(db, invoiceId, paymentMoveId, date, { lineIndex = null, partialReconcileId = null, partialAlreadyDeactivated = false, rowId = null, ctx = null } = {}) {
  const invoice = read(db, 'account.move', invoiceId);
  const byPartial = partialReconcileId != null;
  const matches = (invoice?.payments ?? []).filter((row) => !row.reversed
    && (rowId != null ? row.id === rowId : true)
    && (byPartial ? rowPartialIds(row).includes(partialReconcileId) && (paymentMoveId == null || row.move_id === paymentMoveId) : row.move_id === paymentMoveId)
    && (!Number.isInteger(lineIndex) || row.line_index === lineIndex));
  const targetMoveId = byPartial ? (paymentMoveId ?? matches[0]?.move_id) : paymentMoveId;
  const payments = targetMoveId != null ? search(db, 'account.payment').filter((p) => p.move_id === targetMoveId && p.state === 'posted') : [];
  const isBankMove = (db.records['account.bank.statement.line'] ?? []).some((l) => l.bank_move_id === targetMoveId);
  if (!isInvoice(invoice) || invoice?.state !== 'posted' || matches.length !== 1 || (byPartial ? payments.length > 1 : (!isBankMove && payments.length !== 1))) {
    throw new Error(byPartial ? 'Select one active partial reconciliation settlement' : 'Select one active application of a posted payment');
  }
  const [row] = matches;
  const payment = payments[0] ?? null;
  if (!validDate(date) || date < row.date) throw new Error('Enter an unapplication date on or after the application date');
  const source = read(db, 'account.move', targetMoveId);
  if (payment) {
    if ((payment.company_id ?? 1) !== (invoice.company_id ?? 1) || !sameCommercialPartner(db, payment.partner_id, invoice.partner_id)) {
      throw new Error('Payment and invoice must belong to the same company and partner');
    }
  } else if (!source || (source.company_id ?? 1) !== (invoice.company_id ?? 1)) {
    throw new Error('Reconciled entry and invoice must belong to the same company');
  }
  if (row.discount || payment?.return_id || payment?.is_tax_payment) throw new Error('Unapply this settlement from its originating document workflow');
  const bookedPayment = payment
    ? (byPartial && row.payment_company_amount == null ? 0 : paymentCompanyAmount(db, invoice, row))
    : 0;
  if (payment && (!byPartial || row.payment_company_amount != null) && !(bookedPayment > 0)) {
    throw new Error('The application payment company amount cannot be determined from its booked entry; repair the settlement link first');
  }
  if (source?.state !== 'posted' || (!byPartial && !isBankMove && search(db, 'account.move').some((m) => m.state !== 'cancel' && m.reversed_entry_id === targetMoveId))) {
    throw new Error(byPartial ? 'The reconciled counterpart entry must remain posted' : 'The payment entry must remain posted and unreversed');
  }
  const fxError = settlementFxError(db, invoice, row);
  if (fxError) throw new Error(fxError);
  const linkedEntries = [
    ...(!partialAlreadyDeactivated && row.payment_fx_move_id ? [row.payment_fx_move_id] : []),
    ...(row.cash_basis_move_id ? [row.cash_basis_move_id] : []),
  ];
  for (const id of linkedEntries) {
    const entry = read(db, 'account.move', id);
    if (entry?.state !== 'posted' || entry.move_type !== 'entry' || (entry.company_id ?? 1) !== (invoice.company_id ?? 1) || date < entry.invoice_date || search(db, 'account.move').some((m) => m.state !== 'cancel' && m.reversed_entry_id === id)) throw new Error('The linked exchange or cash-basis entry cannot be reversed on this date');
    const journal = read(db, 'account.journal', entry.journal_id);
    if (!journal) throw new Error('The linked settlement journal is missing');
  }
  const discounts = row.discount ? [] : (invoice.payments ?? []).filter((r) => r.discount && !r.reversed && r.payment_move_id === targetMoveId && (!Number.isInteger(lineIndex) || !Number.isInteger(r.line_index) || r.line_index === lineIndex));
  for (const d of discounts) {
    const entry = read(db, 'account.move', d.move_id);
    if (entry?.state !== 'posted' || entry.move_type !== 'entry' || (entry.company_id ?? 1) !== (invoice.company_id ?? 1) || date < entry.invoice_date || search(db, 'account.move').some((m) => m.state !== 'cancel' && m.reversed_entry_id === d.move_id)) throw new Error('The linked discount entry cannot be reversed on this date');
    const journal = read(db, 'account.journal', entry.journal_id);
    if (!journal) throw new Error('The linked settlement journal is missing');
  }
  const discountAmount = discounts.reduce((sum, d) => sum + Number(d.amount), 0);
  const discountSet = new Set(discounts);
  // An unapplied row is inactive like a reversed one, but the payment itself stays posted: no reversing entry exists.
  const paymentsAfter = invoice.payments.map((p) => {
    if (p === row) return { ...p, reversed: true, unapplied: true, reversal_date: date };
    if (discountSet.has(p)) return { ...p, reversed: true, reversal_date: date };
    return p;
  });
  const invoiceValues = {
    amount_paid: Math.max(0, roundCurrency(Number(invoice.amount_paid) - Number(row.amount) - discountAmount, documentCurrency(db, invoice))),
    payments: paymentsAfter,
    payment_date: paymentsAfter.filter((p) => !p.reversed).at(-1)?.date ?? null,
  };
  const unapplied = payment && bookedPayment > 0
    ? roundCurrency(Number(payment.unapplied) + bookedPayment, companyCurrencyRecord(db, invoice.company_id))
    : null;
  const lockError = (unapplied != null ? datedLockGuard(['unapplied'], (p) => p.state === 'posted')(db, payment, { ...payment, unapplied }, ctx) : null)
    ?? lockedSettlementInvariant(db, { ...invoice, ...invoiceValues }, invoice, ctx)
    ?? (byPartial ? datedLockGuard(['reversal_date'], () => true)(db, { ...invoice, date: row.date }, { ...invoice, date, reversal_date: date }, ctx) : null);
  if (lockError) throw new Error(lockError);
  return { invoice, row, payment, discounts, invoiceValues, unapplied };
}

/** Remove a matching, not its payment: restore credit and reverse only application-specific FX and cash basis. */
export function unapplyPaymentCredit(db, invoiceId, paymentMoveId, date = today(), options = {}) {
  const { invoice, row, payment, discounts, invoiceValues, unapplied } = paymentUnapplication(db, invoiceId, paymentMoveId, date, options);
  let next = db;
  if (row.payment_fx_move_id && !options.partialAlreadyDeactivated) {
    next = reverseEntry(next, read(next, 'account.move', row.payment_fx_move_id), date, { reconciliation_reversal: true }).db;
  }
  next = reverseCashBasis(next, row, invoice, date);
  const discountReversals = new Map();
  for (const d of discounts ?? []) {
    const reversed = reverseEntry(next, read(next, 'account.move', d.move_id), date, { reconciliation_reversal: true });
    next = reversed.db;
    discountReversals.set(d.move_id, reversed.id);
  }
  const paymentsFinal = invoiceValues.payments.map((p) => {
    if (discountReversals.has(p.move_id)) return { ...p, reversal_move_id: discountReversals.get(p.move_id) };
    return p;
  });
  if (payment && unapplied != null) next = write(next, 'account.payment', payment.id, { unapplied });
  next = write(next, 'account.move', invoice.id, { ...invoiceValues, payments: paymentsFinal });
  if (options.partialReconcileId == null) {
    const partialIds = new Set([
      ...rowPartialIds(row),
      ...(discounts ?? []).flatMap((d) => rowPartialIds(d)),
    ]);
    next = deactivateSettlementPartials(next, partialIds, date);
  }
  return next;
}

/** Remove a credit-note / invoice settlement pair cleanly, reversing any exchange or cash-basis entries it created. */
export function unapplyCreditNoteSettlement(db, docId, otherId, date = today(), { rowId = null, otherRowId = null, lineIndex = null, ctx = null } = {}) {
  const doc = read(db, 'account.move', docId);
  const other = read(db, 'account.move', otherId);
  if (!isInvoice(doc) || doc?.state !== 'posted' || !isInvoice(other) || other?.state !== 'posted' || doc.id === other.id) {
    throw new Error('Select a posted invoice and credit note settlement to unreconcile');
  }
  const rowA = (doc.payments ?? []).find((r) => !r.reversed
    && (rowId != null ? r.id === rowId : true)
    && r.move_id === otherId
    && (!Number.isInteger(lineIndex) || r.line_index === lineIndex));
  if (!rowA || rowA.discount) throw new Error('This settlement must be reversed from its originating document workflow');
  const targetOtherRowId = otherRowId ?? rowA.reciprocal_row_id ?? null;
  const sameDatePool = (other.payments ?? []).filter((r) => !r.reversed && !r.discount && r.move_id === docId && Number(r.amount) === Number(rowA.amount) && (!r.date || !rowA.date || r.date === rowA.date));
  const docSameDatePool = (doc.payments ?? []).filter((r) => !r.reversed && !r.discount && r.move_id === otherId && Number(r.amount) === Number(rowA.amount) && (!r.date || !rowA.date || r.date === rowA.date));
  const occ = Math.max(0, docSameDatePool.indexOf(rowA));
  const rowB = (targetOtherRowId != null
    ? (other.payments ?? []).find((r) => !r.reversed && r.id === targetOtherRowId && r.move_id === docId && Number(r.amount) === Number(rowA.amount))
    : null)
    ?? sameDatePool[occ]
    ?? sameDatePool[0]
    ?? (other.payments ?? []).find((r) => !r.reversed && r.move_id === docId && Number(r.amount) === Number(rowA.amount));
  if (!rowB || rowB.discount) throw new Error('This settlement must be reversed from its originating document workflow');
  if (!validDate(date) || date < (rowA.date ?? '') || date < (rowB.date ?? '')) {
    throw new Error('Enter an unapplication date on or after the application date');
  }
  for (const m of [doc, other]) {
    const lock = recordLockDate(db, m, ctx);
    if (lock && date <= lock) throw new Error(`The period up to ${lock} is locked`);
  }
  let next = db;
  const fxIds = settlementOwnedFxIds(next, doc, rowA, { counterpart: other, reciprocalRow: rowB });
  for (const fxId of fxIds) {
    const fx = read(next, 'account.move', fxId);
    if (fx && fx.state === 'posted' && !fx.reversed_entry_id && !search(next, 'account.move').some((m) => m.state !== 'cancel' && m.reversed_entry_id === fx.id)) {
      next = reverseEntry(next, fx, date, { reconciliation_reversal: true }).db;
    }
  }
  next = reverseCashBasis(next, rowA, doc, date);
  next = reverseCashBasis(next, rowB, other, date);

  const unapplyOnDoc = (m, targetRow) => {
    const fresh = read(next, 'account.move', m.id);
    const paymentsAfter = (fresh.payments ?? []).map((p) => (p.id != null ? p.id === targetRow.id : p === targetRow)
      ? { ...p, reversed: true, unapplied: true, reversal_date: date }
      : p);
    const vals = {
      amount_paid: Math.max(0, roundCurrency(Number(fresh.amount_paid) - Number(targetRow.amount), documentCurrency(next, fresh))),
      payments: paymentsAfter,
      payment_date: paymentsAfter.filter((p) => !p.reversed).at(-1)?.date ?? null,
    };
    const lockErr = lockedSettlementInvariant(next, { ...fresh, ...vals }, fresh, ctx);
    if (lockErr) throw new Error(lockErr);
    return write(next, 'account.move', fresh.id, vals);
  };
  next = unapplyOnDoc(doc, rowA);
  next = unapplyOnDoc(other, rowB);
  const partialIds = new Set([
    ...rowPartialIds(rowA),
    ...rowPartialIds(rowB),
  ]);
  return deactivateSettlementPartials(next, partialIds, date);
}

/**
 * Unreconcile one applied payment from one invoice or bill (invoice form, payments tab). The payment stays posted and its
 * credit is released through unapplyPaymentCredit, as unreconciling from journal items does: a bank match or a posted
 * batch stays on the payment, which simply becomes outstanding again. Nothing dated inside a lock period changes.
 */
export function unreconcileInvoicePayment(db, invoiceId, paymentMoveId, { date = null, lineIndex = null, rowId = null, ctx = null, allowBankOwned = false } = {}) {
  const invoice = read(db, 'account.move', invoiceId);
  if (!isInvoice(invoice) || invoice.state !== 'posted') throw new Error('Only posted invoices and bills have payments to unreconcile');
  const row = (invoice.payments ?? []).find((r) => !r.reversed
    && (rowId != null ? r.id === rowId : true)
    && (paymentMoveId != null ? r.move_id === paymentMoveId : true)
    && (!Number.isInteger(lineIndex) || r.line_index === lineIndex));
  if (!row) throw new Error('Select one active application of a posted payment');
  if (!allowBankOwned && bankStatementAllocationForRow(db, invoiceId, row.move_id)) {
    throw new Error('Bank statement matches must be unreconciled from the bank transaction');
  }
  const on = date ?? [today(), row.date].filter(Boolean).sort().at(-1);
  const firstPartialId = rowPartialIds(row)[0];
  if (firstPartialId != null) {
    return unreconcilePartialReconcile(db, firstPartialId, { date: on, rowId: row.id });
  }
  for (const move of [invoice, read(db, 'account.move', paymentMoveId)].filter(Boolean)) {
    const lock = recordLockDate(db, move, ctx);
    if (lock && on <= lock) throw new Error(`The period up to ${lock} is locked`);
  }
  return unapplyPaymentCredit(db, invoiceId, paymentMoveId, on, { lineIndex: Number.isInteger(lineIndex) ? lineIndex : null, rowId: row.id, ctx });
}

/** Open documents a grouped or single Register Payment can settle: customer invoices/refunds or vendor bills/refunds. */
const REGISTERABLE_TYPES = ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'];

/** Resolve the selected invoices or bills for Register Payment, or refuse the selection with a clear message. */
export function paymentDocuments(db, ids) {
  const docs = [...new Set(ids ?? [])].map((id) => read(db, 'account.move', id));
  if (!docs.length || docs.some((d) => !d)) throw new Error('Select posted invoices or bills to register a payment');
  if (docs.some((d) => !REGISTERABLE_TYPES.includes(d.move_type))) throw new Error('Only customer invoices, credit notes and vendor bills can be paid together');
  if (new Set(docs.map((d) => isPurchase(d))).size > 1) throw new Error('Customer invoices and vendor bills cannot be paid together');
  if (docs.some((d) => d.state !== 'posted')) throw new Error('Only posted invoices and bills can be paid; remove drafts and cancelled documents from the selection');
  if (new Set(docs.map((d) => d.company_id ?? 1)).size > 1) throw new Error('Documents of different companies cannot be paid together');
  if (docs.some((d) => !(residual(d, db) > 0))) throw new Error('Remove fully paid documents from the selection');
  if (docs.some((d) => pendingNoEntryPayments(db, d).length)) throw new Error('Remove documents whose payments are waiting for the bank from the selection');
  return docs;
}

/** Group documents according to the payment's partner and accounting constraints. */
export function paymentDocumentGroups(db, docs, grouped = true) {
  const groups = new Map();
  for (const doc of docs) {
    const key = grouped
      ? JSON.stringify([doc.partner_id, invoiceCounterpartAccount(db, doc), doc.currency_id ?? companyCurrencyRecord(db, doc.company_id)?.id ?? null, doc.partner_bank_id ?? null])
      : doc.id;
    groups.set(key, [...(groups.get(key) ?? []), doc]);
  }
  return groups;
}

/** Compute cash specs and requirements for a payment group after applying any selected credit notes. */
export function groupPaymentRequirement(db, group, date = today()) {
  const invoices = group.filter((d) => !isRefund(d));
  const creditNotes = group.filter((d) => isRefund(d));
  let next = db;
  for (const note of creditNotes) {
    const candidateInvoices = note.reversed_entry_id
      ? [...invoices.filter((i) => i.id === note.reversed_entry_id), ...invoices.filter((i) => i.id !== note.reversed_entry_id)]
      : invoices;
    for (const inv of candidateInvoices) {
      const noteOpen = residual(read(next, 'account.move', note.id), next);
      if (!(noteOpen > 0)) break;
      const invOpen = residual(read(next, 'account.move', inv.id), next);
      if (!(invOpen > 0)) continue;
      const take = Math.min(noteOpen, invOpen);
      next = applyCreditNote(next, note.id, inv.id, date, take);
    }
  }
  const openInvoices = invoices.filter((d) => residual(read(next, 'account.move', d.id), next) > 0);
  const invSpecs = openInvoices.map((inv) => {
    const currentInv = read(next, 'account.move', inv.id);
    const openAmount = residual(currentInv, next);
    const discount = Math.min(openAmount, discountAvailable(next, currentInv, date));
    const docCurr = documentCurrency(next, currentInv);
    const cash = roundCurrency(openAmount - discount, docCurr);
    return { id: inv.id, openAmount, discount, cash };
  });
  const unappliedNotes = creditNotes.reduce((sum, n) => sum + residual(read(next, 'account.move', n.id), next), 0);
  const leadDoc = openInvoices[0] || invoices[0] || group[0];
  const docCurr = leadDoc ? documentCurrency(next, leadDoc) : null;
  const totalCashAmount = roundCurrency(invSpecs.reduce((sum, s) => sum + s.cash, 0), docCurr);
  const net = totalCashAmount - unappliedNotes;
  return { db: next, invSpecs, totalCashAmount, net };
}

/** Net cash due for selected documents on a payment date. */
export function paymentDocumentsNetAmount(db, docs, date = today()) {
  const groups = paymentDocumentGroups(db, docs);
  let total = 0;
  for (const group of groups.values()) {
    total += groupPaymentRequirement(db, group, date).net;
  }
  return total;
}

/**
 * Register payments for several invoices or bills. Grouped: one payment per partner, receivable/payable account, currency
 * and recipient bank, paying all of that group's documents in full; ungrouped: one payment per document. Every payment is
 * created by the single-document registerPayment on the first document of its group; the others receive its credit
 * through applyPaymentCredit. Returns the new database, or throws without changing the given one.
 */
export function registerPayments(db, ids, values = {}) {
  const docs = paymentDocuments(db, ids);
  const grouped = values.group_payment !== false;
  if (!grouped && docs.some((d) => isRefund(d))) {
    throw new Error('Credit notes can only be paid when Group Payments is enabled');
  }
  const groups = paymentDocumentGroups(db, docs, grouped);
  const requestedAmount = groups.size === 1 && values.amount != null ? promptedAmount(values.amount) : null;
  if (groups.size === 1 && values.amount != null && requestedAmount == null) throw new Error('Enter a payment amount greater than zero');
  let next = db;
  for (const group of groups.values()) {
    const paymentDate = values.date || today();
    const { db: afterNotesDb, invSpecs, totalCashAmount, net } = groupPaymentRequirement(next, group, paymentDate);
    if (!(net > 0)) throw new Error('The net payment amount must be greater than zero');
    next = afterNotesDb;
    if (!invSpecs.length) continue;

    const [leadSpec, ...restSpecs] = invSpecs;
    const lead = read(next, 'account.move', leadSpec.id);
    const leadCurr = documentCurrency(next, lead);
    const groupDocs = group.map((d) => read(next, 'account.move', d.id));
    const whRes = roundCurrency(groupDocs.reduce((s, d) => s + moveWithholdingResidual(d, next), 0), leadCurr);
    const netRes = roundCurrency(groupDocs.reduce((s, d) => s + moveWithholdingNetResidual(d, next, residual(d, next)), 0), leadCurr);
    const groupWithhold = values.withhold ?? (whRes > 0 ? (netRes > 0 ? 'withhold_pay' : 'withhold') : 'payment');
    const noEntryJournal = groupWithhold === 'payment' && restSpecs.length && values.journal_id ? read(next, 'account.journal', values.journal_id) : null;
    if (noEntryJournal && noEntryPaymentAllowed(next, noEntryJournal, lead.company_id ?? 1, isInbound(lead), values.payment_method_line_id ?? defaultPaymentMethodLineId(next, noEntryJournal.id, isInbound(lead) ? 'inbound' : 'outbound'))) {
      // Without an outstanding account one payment cannot be split over documents: each document gets its own.
      if (amountMismatch(requestedAmount ?? totalCashAmount, totalCashAmount)) throw new Error('Register a partial payment without a journal entry one document at a time');
      for (const spec of invSpecs) {
        const doc = read(next, 'account.move', spec.id);
        next = registerPayment(next, doc, {
          amount: String(spec.cash), date: values.date, journal_id: values.journal_id, currency_id: doc.currency_id ?? undefined,
          partner_bank_id: values.partner_bank_id ?? null, payment_method_line_id: values.payment_method_line_id,
          settleAmount: spec.cash, excessAmount: 0, withhold: 'payment', withholding_line_ids: [],
          ...(values.memo ? { memo: values.memo } : {}),
        }).db;
      }
      continue;
    }
    const defaultWithholdAmt = groupWithhold === 'withhold' ? whRes : null;
    const amount = requestedAmount ?? (defaultWithholdAmt > 0 ? defaultWithholdAmt : totalCashAmount);
    const partial = amount < totalCashAmount;
    const leadCash = Math.min(amount, leadSpec.cash);
    const restCash = roundCurrency(Math.max(0, amount - leadCash), leadCurr);
    const memo = values.memo || (group.length > 1 ? group.map((d) => d.name).join(', ') : undefined);
    const leadCurrId = lead.currency_id ?? companyCurrencyRecord(next, lead.company_id)?.id;
    const hasExplicitLines = groups.size === 1 && values.withholding_line_ids !== undefined;
    const groupWhLines = groupWithhold === 'payment'
      ? []
      : (hasExplicitLines
        ? values.withholding_line_ids
        : prepareDefaultWithholdingLines(next, groupDocs, { paymentAmount: amount, payCurrencyId: leadCurrId, date: paymentDate, withhold: groupWithhold }));
    next = registerPayment(next, lead, {
      amount: String(amount),
      date: values.date,
      journal_id: values.journal_id,
      currency_id: lead.currency_id ?? undefined,
      partner_bank_id: values.partner_bank_id ?? null,
      payment_method_line_id: values.payment_method_line_id,
      settleAmount: leadCash,
      excessAmount: restCash,
      withhold: groupWithhold,
      withholding_line_ids: groupWhLines,
      ...(memo !== undefined ? { memo } : {}),
    }).db;
    if (restSpecs.length) {
      const moveId = read(next, 'account.move', lead.id).payments.filter((p) => !p.discount).at(-1).move_id;
      const payment = search(next, 'account.payment').find((p) => p.move_id === moveId && p.state === 'posted');
      for (const spec of restSpecs) {
        const paymentRec = read(next, 'account.payment', payment.id);
        const available = Number(paymentRec?.unapplied) || 0;
        let allocated = 0;
        const inv = read(next, 'account.move', spec.id);
        const docCurr = documentCurrency(next, inv);
        if (spec.cash > 0 && available > 0) {
          const rate = rateAt(next, inv.currency_id, paymentDate, inv.company_id);
          const step = Number(docCurr?.rounding ?? 0.01);
          if (Math.floor((available * rate / step) + 1e-9) * step > 0) {
            const openBefore = residual(inv, next);
            next = applyPaymentCredit(next, payment.id, spec.id, paymentDate, spec.cash);
            const openAfter = residual(read(next, 'account.move', spec.id), next);
            allocated = roundCurrency(openBefore - openAfter, docCurr);
          }
        }
        if (spec.discount > 0 && allocated >= spec.cash) {
          next = bookEarlyDiscount(next, spec.id, spec.discount, paymentDate, payment.move_id);
        }
      }
    }
    for (const doc of partial ? [] : group) {
      if (residual(read(next, 'account.move', doc.id), next) > 0) throw new Error('The payment could not settle every selected document; nothing was registered');
    }
  }
  return { db: next };
}

/** Reconcile each open line of a source entry on a reconcilable account with its mirror line on the reversal. */
export function reconcileReversalLines(db, sourceId, reversalId, date) {
  const source = read(db, 'account.move', sourceId);
  const reversal = read(db, 'account.move', reversalId);
  const reconciled = reconciledJournalItems(db, source);
  return source.line_ids.reduce((acc, line, i) => {
    const mirror = reversal.line_ids?.[i];
    const expected = stornoLine({ debit: line.credit, credit: line.debit }, reversal.is_storno);
    if (!mirror || mirror.account_id !== line.account_id || (Number(mirror.debit) || 0) !== (Number(expected.debit) || 0) || (Number(mirror.credit) || 0) !== (Number(expected.credit) || 0)) return acc;
    if (!isReconcilableAccount(read(acc, 'account.account', line.account_id)) || reconciled[i]?.reconciled) return acc;
    if (!(Number(line.debit) || Number(line.credit))) return acc;
    return reconcileLedgerItems(acc, [
      { move_id: source.id, line_index: i, line_identity: journalItemIdentity(line) },
      { move_id: reversal.id, line_index: i, line_identity: journalItemIdentity(mirror) },
    ], { date });
  }, db);
}

/** Marks the one trusted creator of a flagged unreconciliation reversal; callers and synced diffs cannot supply it. */
export const reconciliationReversalToken = Symbol('unreconciliation reversal');

/** Post a linked mirror of an existing entry (optionally in a chosen journal/date, or reverse-and-create a new draft). */
export function reverseEntry(db, source, dateOrOptions = today(), extraOptions = {}) {
  const opts = typeof dateOrOptions === 'object' && dateOrOptions !== null && !Array.isArray(dateOrOptions)
    ? dateOrOptions
    : { ...(extraOptions ?? {}), ...(typeof dateOrOptions === 'string' ? { date: dateOrOptions } : {}) };
  const date = opts.date ?? opts.invoice_date ?? today();
  const sourceDate = source?.invoice_date ?? source?.date ?? '';
  if (!source || source.state !== 'posted' || source.move_type !== 'entry' || !validDate(date) || date < sourceDate) {
    throw new Error('A posted entry and valid reversal date are required');
  }
  const reachesSettlementFx = isExchangeEntry(db, source);
  if (reachesSettlementFx) {
    if (source.reversed_entry_id || !opts.reconciliation_reversal) {
      throw new Error('An exchange difference entry linked to a settlement cannot be reversed independently');
    }
  }
  if (isOpeningDeferralMove(db, source)) {
    throw new Error('Opening deferral entries cannot be reversed independently; reset or credit the source document instead');
  }
  if (search(db, 'account.move').some((m) => m.state !== 'cancel' && m.reversed_entry_id === source.id)) {
    throw new Error('This entry has already been reversed');
  }
  const mode = opts.mode ?? (opts.reverse_and_create ? 'modify' : 'reverse');
  if (!['reverse', 'modify'].includes(mode)) throw new Error('Choose a valid reversal mode');
  const companyId = source.company_id ?? 1;
  let targetJournalId = opts.journal_id ?? source.journal_id ?? null;
  if (!targetJournalId && opts.journal) {
    targetJournalId = typeof opts.journal === 'number' ? opts.journal : (journalId(db, opts.journal, companyId) ?? journalId(db, opts.journal));
  }
  if (!targetJournalId) targetJournalId = paymentJournal(db, null, companyId).id;
  const journalRec = read(db, 'account.journal', targetJournalId);
  if (targetJournalId && !journalRec) throw new Error('Selected journal does not exist');
  if (journalRec?.company_id && journalRec.company_id !== companyId) throw new Error('Journal belongs to another company');
  const code = journalRec.code;
  const reason = String(opts.reason ?? '').trim();
  const ref = opts.reversalRef ?? (reason ? `Reversal of ${source.name}, ${reason}` : `Reversal of ${source.name}`);
  const created = create(db, 'account.move', {
    move_type: 'entry',
    state: opts.scheduled ? 'draft' : 'posted',
    ...(opts.scheduled ? { auto_post: 'at_date' } : {}),
    journal_id: targetJournalId,
    invoice_date: date,
    date,
    ref,
    reversed_entry_id: source.id,
    is_storno: Boolean(read(db, 'res.company', companyId)?.account_storno),
    ...(opts.scheduled && opts.reconciliation_reversal ? { reconciliation_reversal: true } : {}),
    ...(source.cash_basis_origin_move_id ? { cash_basis_origin_move_id: source.cash_basis_origin_move_id } : {}),
    ...(source.tax_origin_move_id ? { tax_origin_move_id: source.tax_origin_move_id } : {}),
    ...(source.cash_basis_base_grid ? { cash_basis_base_grid: true } : {}),
    partner_id: source.partner_id ?? null,
    ...(source.currency_id ? { currency_id: source.currency_id } : {}),
    name: opts.scheduled ? '/' : nextName(db, 'account.move', `${code}/${date.slice(0, 4)}/`),
    company_id: companyId,
    line_ids: (source.line_ids ?? []).map((l) => stornoLine({
      ...l,
      debit: l.credit,
      credit: l.debit,
      ...(l.currency_id ? { amount_currency: -(Number(l.amount_currency) || 0) } : {}),
      ...(l.tax_zero || l.tax_base_signed ? { tax_base: -(Number(l.tax_base) || 0) } : {}),
      name: `Reversal: ${l.name ?? ''}`.trim(),
    }, Boolean(read(db, 'res.company', companyId)?.account_storno))),
  }, { archivedOriginIds: [source.id], ...(opts.scheduled && opts.reconciliation_reversal ? { reconciliationReversalToken } : {}) });
  let next = opts.scheduled ? created.db : postAnalytic(created.db, created.id);
  const currentSource = read(next, 'account.move', source.id);
  if (currentSource && !currentSource.inalterable_hash) {
    next = write(next, 'account.move', source.id, { reversal_move_id: created.id });
  }
  next = postNote(next, 'account.move', source.id, opts.scheduled ? `Reversal scheduled for ${date}` : `Reversed by ${read(next, 'account.move', created.id).name}`);
  if (!opts.scheduled && !reachesSettlementFx && !opts.reconciliation_reversal) next = reconcileReversalLines(next, source.id, created.id, date);
  if (mode === 'modify') {
    const draft = create(next, 'account.move', {
      move_type: 'entry',
      state: 'draft',
      name: '/',
      journal_id: targetJournalId,
      invoice_date: date,
      date,
      ref: source.ref ?? '',
      partner_id: source.partner_id ?? null,
      company_id: companyId,
      ...(source.currency_id ? { currency_id: source.currency_id } : {}),
      line_ids: (source.line_ids ?? []).map((l) => ({ ...l })),
    });
    return { db: draft.db, id: draft.id, reversal_id: created.id, go: `#/accounting/entries/${draft.id}` };
  }
  return { db: next, id: created.id, go: `#/accounting/entries/${created.id}` };
}

/** Reverse the exact cash-basis entry released by a settlement. */
function reverseCashBasis(db, allocation, invoice, date) {
  if (!allocation.cash_basis_move_id) return db;
  const original = read(db, 'account.move', allocation.cash_basis_move_id);
  if (!original) throw new Error('Cash-basis release for payment not found');
  const lines = original.line_ids.map((l) => ({
    ...l, debit: l.credit, credit: l.debit,
    tax_base: (l.tax_base_signed || !(Number(l.debit) || Number(l.credit)) ? -1 : 1) * (Number(l.tax_base) || 0),
  }));
  const company = read(db, 'res.company', invoice.company_id ?? 1) ? (invoice.company_id ?? 1) : null;
  const reversal = postEntry(db, { journal: original.journal_id ?? 'MISC', date, ref: `Cash basis taxes ${invoice.name}`, lines, company, archivedOriginIds: [original.id, invoice.id], includeCashBasisTargets: true, tax_origin_move_id: invoice.id, cash_basis_origin_move_id: invoice.id, reversed_entry_id: original.id });
  return write(reversal.db, 'account.move', reversal.id, {
    reversed_entry_id: original.id,
    cash_basis_origin_move_id: invoice.id,
    ...(original.cash_basis_base_grid ? { cash_basis_base_grid: true } : {}),
  });
}

/** Reverse a write-off settlement without changing unrelated invoice applications. */
export function reverseWriteoff(db, invoiceId, moveId, date, { lineIndex = null } = {}) {
  const invoice = read(db, 'account.move', invoiceId);
  const row = (invoice?.payments ?? []).find((p) => p.move_id === moveId && !p.reversed && (!Number.isInteger(lineIndex) || p.line_index === lineIndex));
  if (!row) throw new Error('The linked write-off settlement is missing');
  const deactivated = deactivateSettlementPartials(db, new Set(rowPartialIds(row)), date);
  const reversed = reverseEntry(deactivated, read(deactivated, 'account.move', moveId), date);
  const released = reverseCashBasis(reversed.db, row, invoice, date);
  const payments = invoice.payments.map((p) => p === row ? { ...p, reversed: true, reversal_move_id: reversed.id, reversal_date: date } : p);
  return write(released, 'account.move', invoiceId, { amount_paid: roundCurrency((Number(invoice.amount_paid) || 0) - Number(row.amount), documentCurrency(db, invoice)), payments, payment_date: payments.filter((p) => !p.reversed).at(-1)?.date ?? null });
}

/**
 * Reverse a posted payment (FLOW-017): a mirror entry is posted on `date`, and what the payment settled becomes due
 * again, cash-basis taxes included. Payments made by a bank reconciliation stay, since the bank line still matches them.
 */
export function reversePayment(db, p, date = today(), options = {}) {
  if (isNoEntryPayment(p)) throw new Error('A payment without a journal entry has nothing to reverse; reset it to draft or cancel it');
  if (!p || p.state !== 'posted' || !p.move_id) throw new Error('Only posted payments can be reversed');
  if (p.return_id || p.is_tax_payment) throw new Error('Tax return payments cannot be reversed independently');

  if (p.is_internal_transfer) {
    if (!p.destination_move_id) throw new Error('Internal transfer destination entry is missing');
    const sourceEntry = read(db, 'account.move', p.move_id);
    const destEntry = read(db, 'account.move', p.destination_move_id);
    if (!sourceEntry || !destEntry) throw new Error('Transfer entries not found');

    const paired = p.paired_internal_transfer_payment_id ? read(db, 'account.payment', p.paired_internal_transfer_payment_id) : null;
    const fromBank = isPaymentMatched(db, p, options?.excludeLineId)
      || (paired && isPaymentMatched(db, paired, options?.excludeLineId))
      || bookedByBank(db, p.move_id)
      || bookedByBank(db, p.destination_move_id);
    if (fromBank) throw new Error('This payment is linked to a reconciled bank transaction; unreconcile the transaction before reversing it');
    if (date < (p.date ?? sourceEntry.invoice_date)) throw new Error('Reversal date cannot be before the payment date');

    const moveIds = new Set([sourceEntry.id, destEntry.id]);
    const partials = (db.records['account.partial.reconcile'] ?? []).filter(
      (g) => g && g.active !== false && !g.reversed
        && moveIds.has(g.debit_move_id) && moveIds.has(g.credit_move_id),
    );
    let next = db;
    for (const g of partials) {
      next = write(next, 'account.partial.reconcile', g.id, {
        reversed: true,
        active: false,
        reversal_date: date,
      });
    }

    const reversedSource = reverseEntry(next, sourceEntry, date);
    next = reversedSource.db;
    const reversedDest = reverseEntry(next, destEntry, date);
    next = reversedDest.db;

    next = write(next, 'account.payment', p.id, { state: 'reversed', unapplied: 0 });
    if (paired) {
      next = write(next, 'account.payment', paired.id, { state: 'reversed', unapplied: 0 });
      next = postNote(next, 'account.payment', paired.id, `Internal transfer reversed by ${read(next, 'account.move', reversedSource.id).name} and ${read(next, 'account.move', reversedDest.id).name}`);
    }
    return postNote(next, 'account.payment', p.id, `Internal transfer reversed by ${read(next, 'account.move', reversedSource.id).name} and ${read(next, 'account.move', reversedDest.id).name}`);
  }

  const entry = read(db, 'account.move', p.move_id);
  const fromBank = isPaymentMatched(db, p, options?.excludeLineId);
  const missingBankLink = p.invoice_id && search(db, 'account.bank.statement.line').some((l) => l.state === 'reconciled' && l.move_id === p.invoice_id && !l.payment_move_id && (!options?.excludeLineId || l.id !== options.excludeLineId));
  if (missingBankLink) throw new Error('Cannot reverse payment: the reconciled bank transaction is missing its payment link; repair it first');
  if (fromBank) throw new Error('This payment is linked to a reconciled bank transaction; unreconcile the transaction before reversing it');
  // A posted legacy line without payment identity could represent any payment of its linked invoice.
  // Do not guess from amount or reference; require the missing link to be repaired first.
  const missingBatchLink = (db.records['account.batch.payment'] ?? []).some((batch) => batch.state === 'posted'
    && (batch.lines ?? []).some((line) => !line.cancelled && !line.payment_id
      && p.invoice_id && line.move_id === p.invoice_id));
  if (missingBatchLink) throw new Error('Cannot reverse payment: a posted batch line is missing its payment_id; repair the payment link first');
  if (date < (p.date ?? entry.invoice_date)) throw new Error('Reversal date cannot be before the payment date');
  for (const m of search(db, 'account.move')) for (const x of m.payments ?? []) {
    if (x.move_id === entry.id && !x.reversed) {
      const error = settlementFxError(db, m, x);
      if (error) throw new Error(error);
    }
  }
  const sources = new Set([entry.id]);
  for (const m of search(db, 'account.move')) for (const x of m.payments ?? []) {
    if (x.discount && !x.reversed && x.payment_move_id === p.move_id) sources.add(x.move_id);
    if (!x.reversed && x.move_id === p.move_id && x.payment_fx_move_id) sources.add(x.payment_fx_move_id);
  }
  if (search(db, 'account.move').some((m) => (m.payments ?? []).some((x) => sources.has(x.move_id) && !x.reversed && x.date > date))) throw new Error('Reversal date cannot be before an application date');
  let booked = db;
  const reversals = new Map();
  for (const id of sources) {
    const source = read(booked, 'account.move', id);
    const made = reverseEntry(booked, source, date, { reconciliation_reversal: true });
    booked = made.db;
    reversals.set(id, made.id);
  }
  const partialIds = new Set();
  const settled = search(booked, 'account.move').filter((m) => (m.payments ?? []).some((x) => sources.has(x.move_id) && !x.reversed));
  const reopened = settled.reduce((acc, m) => {
    const active = (m.payments ?? []).filter((x) => sources.has(x.move_id) && !x.reversed);
    for (const x of active) {
      for (const pid of rowPartialIds(x)) partialIds.add(pid);
    }
    const docCurrency = documentCurrency(acc, m);
    const amount = roundCurrency(active.reduce((sum, x) => sum + Number(x.amount), 0), docCurrency);
    const payments = m.payments.map((x) => sources.has(x.move_id) && !x.reversed ? { ...x, reversed: true, reversal_move_id: reversals.get(x.move_id), reversal_date: date } : x);
    let released = acc;
    for (const allocation of active) {
      if (Object.hasOwn(allocation, 'cash_basis_move_id')) {
        released = reverseCashBasis(released, allocation, m, date);
      }
    }
    const legacy = active.filter((x) => !Object.hasOwn(x, 'cash_basis_move_id') && !x.discount);
    const legacyAmount = roundCurrency(legacy.reduce((sum, x) => sum + Number(x.amount), 0), docCurrency);
    if (legacy.length && m.amount_total) {
      released = releaseCashBasis(released, m, -legacyAmount / m.amount_total, date).db;
    }
    const next = write(released, 'account.move', m.id, { amount_paid: roundCurrency((Number(m.amount_paid) || 0) - amount, docCurrency), payments, payment_date: payments.filter((x) => !x.reversed).at(-1)?.date ?? null });
    return postNote(next, 'account.move', m.id, `Payment ${p.name} reversed: ${amount}`);
  }, booked);
  const reversal = read(reopened, 'account.move', reversals.get(entry.id));
  let next = write(reopened, 'account.payment', p.id, { state: 'reversed', unapplied: 0 });
  if (p.sale_id) {
    const remaining = round(search(next, 'account.payment').filter((x) => x.sale_id === p.sale_id && x.state === 'posted').reduce((sum, x) => sum + Number(x.amount), 0));
    next = write(next, 'sale.order', p.sale_id, { amount_paid: remaining, payment_state: remaining > 0 ? 'paid' : 'pending' });
  }
  for (const batch of (next.records['account.batch.payment'] ?? []).filter((b) => b.state === 'posted' && b.lines?.some((l) => l.payment_id === p.id))) {
    next = write(next, 'account.batch.payment', batch.id, { lines: batch.lines.map((l) => l.payment_id === p.id ? { ...l, cancelled: true } : l) });
  }
  next = deactivateSettlementPartials(next, partialIds, date);
  return postNote(next, 'account.payment', p.id, `Reversed by ${reversal.name}`);
}

const inPostedBatch = (db, payment) => (db.records['account.batch.payment'] ?? [])
  .some((b) => b.state === 'posted' && (b.lines ?? []).some((l) => !l.cancelled && l.payment_id === payment.id));

/** Entries of a payment that a reset to draft would undo. */
const paymentEntries = (db, payment) => [payment.move_id, payment.destination_move_id].filter(Boolean)
  .map((id) => read(db, 'account.move', id)).filter(Boolean);

/**
 * Why a payment cannot go back to draft, or null. Cancelled and rejected payments with no posted entries
 * always can; posted ones only while nothing is matched, batched, bank-matched, hashed or locked.
 * Reconciled payments keep only Reverse.
 */
export function resetToDraftError(db, payment, ctx = null) {
  if (!payment) return 'Payment not found';
  const paired = payment.paired_internal_transfer_payment_id ? read(db, 'account.payment', payment.paired_internal_transfer_payment_id) : null;
  const isUnvoidedCheck = (p) => p && p.check_number != null && !isCheckNumberVoided(p);
  if (isUnvoidedCheck(payment) || (paired && isUnvoidedCheck(paired))) {
    return 'Void the check before resetting the payment to draft';
  }
  const entries = paymentEntries(db, payment);
  if ((payment.state === 'cancel' || payment.state === 'rejected') && entries.every((m) => m.state !== 'posted')) return null;
  if (payment.state === 'reversed') return 'Reversed payments cannot be reset to draft';
  if (payment.state !== 'posted' && payment.state !== 'cancel' && payment.state !== 'rejected') return 'Only posted, cancelled, or rejected payments can be reset to draft';
  if (isPaymentMatched(db, payment) || (paired && isPaymentMatched(db, paired)) || entries.some((m) => bookedByBank(db, m.id))) {
    return 'A payment linked to a reconciled bank transaction cannot be reset to draft';
  }
  if (inPostedBatch(db, payment) || (paired && inPostedBatch(db, paired))) {
    return 'A payment in a posted batch cannot be reset to draft';
  }
  const lock = recordLockDate(db, payment, ctx);
  if (lock && String(payment.date ?? today()) <= lock) return `The period up to ${lock} is locked`;
  for (const move of entries) {
    if (move.inalterable_hash) return 'Secured entries cannot be reset to draft or cancelled';
    const moveLock = recordLockDate(db, move, ctx);
    if (moveLock && moveDate(move) <= moveLock) return `The period up to ${moveLock} is locked`;
  }
  const settling = settlingEntries(db);
  const ids = new Set(entries.map((m) => m.id));

  const isSelfPartial = (g) =>
    payment.is_internal_transfer
    && ids.has(g.debit_move_id)
    && ids.has(g.credit_move_id);

  const hasExternalPartial = (db.records['account.partial.reconcile'] ?? []).some(
    (g) => g && g.active !== false && !g.reversed
      && (ids.has(g.debit_move_id) || ids.has(g.credit_move_id))
      && !isSelfPartial(g),
  );

  const co = read(db, 'res.company', payment.company_id ?? 1);
  const transferAccId = co?.transfer_account_id;

  const hasExternalReconciledItem = entries.some((m) => {
    if (!payment.is_internal_transfer && settling.has(m.id)) return true;
    const items = reconciledJournalItems(db, m);
    return items.some((l) => {
      if (!l.reconciled) return false;
      if (payment.is_internal_transfer && transferAccId && l.account_id === transferAccId && !hasExternalPartial) {
        return false;
      }
      return true;
    });
  });

  const reconciled = paymentSettledMoves(db, payment).length > 0
    || hasExternalReconciledItem
    || hasExternalPartial;

  return reconciled ? 'Reconciled payments cannot be reset to draft' : null;
}

const detachedPaymentValues = (state) => ({ state, move_id: null, destination_move_id: null, unapplied: 0, is_sent: false });

/** Undo posted entries of a payment (and paired transfer) and move the payment to `draft` or `cancel`. */
function undoPaymentToState(db, paymentOrId, targetState, ctx = null) {
  const payment = typeof paymentOrId === 'object' && paymentOrId !== null ? paymentOrId : read(db, 'account.payment', paymentOrId);
  if (!payment) throw new Error('Payment not found');
  if (payment.state === targetState) return db;
  const error = resetToDraftError(db, payment, ctx);
  if (error) throw new Error(error);

  const paired = payment.paired_internal_transfer_payment_id ? read(db, 'account.payment', payment.paired_internal_transfer_payment_id) : null;
  if (paired && paired.state !== targetState) {
    const pairedError = resetToDraftError(db, paired, ctx);
    if (pairedError) throw new Error(pairedError);
  }

  let next = db;

  if (payment.is_internal_transfer) {
    const moveIds = new Set([payment.move_id, payment.destination_move_id].filter(Boolean));
    const partials = (next.records['account.partial.reconcile'] ?? []).filter(
      (g) => g && g.active !== false && !g.reversed && moveIds.has(g.debit_move_id) && moveIds.has(g.credit_move_id),
    );
    for (const g of partials) {
      next = write(next, 'account.partial.reconcile', g.id, {
        reversed: true,
        active: false,
        reversal_date: today(),
      });
      next = unlink(next, 'account.partial.reconcile', [g.id]);
    }
  }

  const movesToUndo = [payment.move_id, payment.destination_move_id].filter(Boolean);
  for (const moveId of movesToUndo) {
    const move = read(next, 'account.move', moveId);
    if (move && move.state === 'posted') {
      next = write(next, 'account.move', move.id, { state: 'draft' });
    }
  }

  next = write(next, 'account.payment', payment.id, detachedPaymentValues(targetState));
  if (paired && paired.state !== targetState) {
    next = write(next, 'account.payment', paired.id, detachedPaymentValues(targetState));
  }

  for (const moveId of movesToUndo) {
    const move = read(next, 'account.move', moveId);
    if (!move) continue;
    const delErr = moveDeleteGuard(next, move, next, ctx);
    if (!delErr) {
      next = unlink(next, 'account.move', [move.id]);
    } else {
      next = write(next, 'account.move', move.id, { state: 'cancel' });
    }
  }

  const note = targetState === 'cancel' ? 'Payment cancelled' : 'Reset to draft';
  next = postNote(next, 'account.payment', payment.id, note);
  if (paired && paired.state !== targetState) {
    next = postNote(next, 'account.payment', paired.id, note);
  }
  return next;
}

/** Reset a payment back to draft: its entries are deleted, or cancelled where the move rules keep them. */
export function resetPaymentToDraft(db, paymentOrId, ctx = null) {
  return undoPaymentToState(db, paymentOrId, 'draft', ctx);
}

/** Cancel a draft payment, or a sent paid payment (cancelling/unlinking its entry as in Odoo 20). */
export function cancelPayment(db, paymentOrId, ctx = null) {
  const payment = typeof paymentOrId === 'object' && paymentOrId !== null ? paymentOrId : read(db, 'account.payment', paymentOrId);
  if (!payment) throw new Error('Payment not found');
  if (payment.state === 'draft') {
    return write(db, 'account.payment', payment.id, { state: 'cancel', is_sent: false });
  }
  if (payment.state === 'posted' && !isPaymentMatched(db, payment) && payment.is_sent) {
    return undoPaymentToState(db, payment, 'cancel', ctx);
  }
  throw new Error('Only draft or sent paid payments can be cancelled');
}

/** Cancel the obsolete payment while preserving the statement's posted bank entry. */
export function detachLegacyStatementPayment(db, payment, ctx) {
  return write(db, 'account.payment', payment.id, detachedPaymentValues('cancel'), ctx);
}

/** True when `payment` is in Odoo's paid (not bank-matched) state. */
const isPaidUnmatched = (db, payment) => Boolean(payment && payment.state === 'posted' && !(db && isPaymentMatched(db, payment)));

/** Propagate `is_sent` onto a paired manual internal-transfer payment when eligible. */
function syncPairedSentFlag(db, payment, sent) {
  if (!payment?.paired_internal_transfer_payment_id) return db;
  const paired = read(db, 'account.payment', payment.paired_internal_transfer_payment_id);
  if (!paired || Boolean(paired.is_sent) === sent) return db;
  if (!isPaidUnmatched(db, paired) || paymentMethodCode(db, paired) !== 'manual') return db;
  return write(db, 'account.payment', paired.id, { is_sent: sent });
}

/** Mark a manual, paid, unreconciled payment as sent (Odoo 20 `mark_as_sent`). */
export function markAsSent(db, paymentOrId) {
  const payment = typeof paymentOrId === 'object' && paymentOrId !== null ? paymentOrId : read(db, 'account.payment', paymentOrId);
  if (!isPaidUnmatched(db, payment)) throw new Error('Only paid, unreconciled payments can be marked as sent');
  if (paymentMethodCode(db, payment) !== 'manual') throw new Error('Only manual payments can be marked as sent');
  let next = payment.is_sent ? db : write(db, 'account.payment', payment.id, { is_sent: true });
  return syncPairedSentFlag(next, payment, true);
}

/** Unmark a manual, paid, unreconciled payment as sent (Odoo 20 `unmark_as_sent`). */
export function unmarkAsSent(db, paymentOrId) {
  const payment = typeof paymentOrId === 'object' && paymentOrId !== null ? paymentOrId : read(db, 'account.payment', paymentOrId);
  if (!isPaidUnmatched(db, payment)) throw new Error('Only paid, unreconciled payments can be unmarked as sent');
  if (paymentMethodCode(db, payment) !== 'manual') throw new Error('Only manual payments can be unmarked as sent');
  let next = !payment.is_sent ? db : write(db, 'account.payment', payment.id, { is_sent: false });
  return syncPairedSentFlag(next, payment, false);
}

/** Reject a sent, paid, unreconciled payment (Odoo 20 `action_reject`). */
export function rejectPayment(db, paymentOrId, ctx = null) {
  const payment = typeof paymentOrId === 'object' && paymentOrId !== null ? paymentOrId : read(db, 'account.payment', paymentOrId);
  if (!isPaidUnmatched(db, payment)) throw new Error('Only paid, unreconciled payments can be rejected');
  if (!payment.is_sent) throw new Error('Only sent payments can be rejected');
  const err = resetToDraftError(db, payment, ctx);
  if (err) throw new Error(err);
  const paired = payment.paired_internal_transfer_payment_id ? read(db, 'account.payment', payment.paired_internal_transfer_payment_id) : null;
  if (paired && paired.state === 'posted') {
    const pairedErr = resetToDraftError(db, paired, ctx);
    if (pairedErr) throw new Error(pairedErr);
  }
  let next = write(db, 'account.payment', payment.id, { state: 'rejected' });
  next = postNote(next, 'account.payment', payment.id, 'Payment rejected');
  if (paired && paired.state === 'posted') {
    next = write(next, 'account.payment', paired.id, { state: 'rejected' });
    next = postNote(next, 'account.payment', paired.id, 'Payment rejected');
  }
  return next;
}

/** Every check number a journal has ever consumed: issued, printed on a batch line, or voided by a reprint. */
const consumedCheckNumbers = (db, journalId) => {
  const payments = (db.records['account.payment'] ?? []).filter((p) => p.journal_id === journalId);
  const ids = new Set(payments.map((p) => p.id));
  const fromBatches = (db.records['account.batch.payment'] ?? [])
    .filter((b) => b.journal_id === journalId || (b.lines ?? []).some((l) => ids.has(l.payment_id)))
    .flatMap((b) => (b.lines ?? []).map((l) => l.check_number));
  return [...payments.map((p) => p.check_number), ...payments.flatMap((p) => (p.voided_check_numbers ?? []).map((v) => v.check_number)), ...fromBatches]
    .filter((n) => Number.isSafeInteger(n) && n > 0);
};

/** First check number a journal may print next: its "Next Check Number" setting, pushed past every number already consumed. */
export function nextCheckNumber(db, journalId, requested = 0) {
  const journal = read(db, 'account.journal', journalId);
  return consumedCheckNumbers(db, journalId).reduce((next, n) => Math.max(next, n + 1), Math.max(Number(requested || 1), Number(journal?.check_next_number || 1)));
}

/** Canonical method code ('manual', 'check_printing', ...) of a payment's method line, or null. */
export function paymentMethodCode(db, payment) {
  if (!payment?.payment_method_line_id || !db) return null;
  const line = read(db, 'account.payment.method.line', payment.payment_method_line_id);
  if (!line?.payment_method_id) return null;
  return read(db, 'account.payment.method', line.payment_method_id)?.code ?? null;
}

/** True when payment pays by check (method code 'check_printing'). Never infer from names. */
export function paymentPaysByCheck(db, payment) {
  return paymentMethodCode(db, payment) === 'check_printing';
}

/** Check whether check number is already used on this journal by another payment or voided check. */
export function isCheckNumberUsedOnJournal(db, journalId, checkNumber, excludePaymentId = null) {
  if (!checkNumber || !journalId || !db) return false;
  const payments = search(db, 'account.payment', { includeArchived: true }).filter((p) => p.journal_id === journalId);
  for (const p of payments) {
    if (p.id !== excludePaymentId && p.check_number === checkNumber) return true;
    if ((p.voided_check_numbers ?? []).some((v) => v.check_number === checkNumber)) return true;
  }
  const batches = search(db, 'account.batch.payment', { includeArchived: true }).filter((b) => b.journal_id === journalId);
  for (const b of batches) {
    for (const l of b.lines ?? []) {
      if (l.payment_id !== excludePaymentId && l.check_number === checkNumber) return true;
    }
  }
  return false;
}

/**
 * Canonical helper for check numbering: assigns check number at print or reprint time,
 * advances the journal sequence (unless manual), marks payment as printed,
 * and maintains void history on reprints.
 */
export function issueCheckNumber(db, payment, { number = null, isReprint = false } = {}) {
  const p = read(db, 'account.payment', typeof payment === 'object' && payment !== null ? payment.id : payment);
  if (!p || p.state !== 'posted' || p.payment_type !== 'outbound') {
    throw new Error(isReprint ? 'Only posted checks can be reprinted' : 'Only posted outbound payments can be printed');
  }
  if (!paymentPaysByCheck(db, p)) {
    throw new Error('Payment does not pay by check');
  }
  const journal = read(db, 'account.journal', p.journal_id);
  const isManual = Boolean(journal?.check_manual_sequencing);
  const isVoided = isCheckNumberVoided(p);

  if (isReprint) {
    if (p.check_number == null || (p.check_printed === false && !isVoided)) throw new Error('Only issued checks can be reprinted');
  } else {
    if (p.check_number != null && p.check_printed !== false && !isVoided) {
      throw new Error('Check has already been printed');
    }
    if (p.check_number != null && !isVoided && !isManual && number == null) {
      throw new Error('Check has already been printed');
    }
  }

  let finalNumber;
  if (isManual) {
    if (isReprint) {
      finalNumber = number;
      if (!Number.isSafeInteger(finalNumber) || finalNumber < 1) {
        throw new Error('Check number is required for manual numbering');
      }
      if (finalNumber === p.check_number || (p.voided_check_numbers ?? []).some((v) => v.check_number === finalNumber)) {
        throw new Error('The replacement check number must differ from the current and voided numbers');
      }
    } else {
      finalNumber = number != null ? Number(number) : (p.check_number != null && !isVoided ? p.check_number : null);
      if (finalNumber == null || !Number.isSafeInteger(finalNumber) || finalNumber < 1) {
        throw new Error('Check number is required for manual numbering');
      }
    }
  } else {
    finalNumber = number != null ? nextCheckNumber(db, p.journal_id, Number(number)) : nextCheckNumber(db, p.journal_id);
  }

  if (isCheckNumberUsedOnJournal(db, p.journal_id, finalNumber, p.id)) {
    throw new Error(`Check number ${finalNumber} is already used on this journal`);
  }

  let next = db;
  if (!isManual) {
    next = write(next, 'account.journal', p.journal_id, { check_next_number: finalNumber + 1 });
  }

  let voided_check_numbers = p.voided_check_numbers ?? [];
  if (isReprint) {
    const isAlreadyVoided = voided_check_numbers.some((v) => v.check_number === p.check_number);
    if (!isAlreadyVoided) {
      voided_check_numbers = [...voided_check_numbers, { check_number: p.check_number, date: today() }];
    }
  }

  next = write(next, 'account.payment', p.id, {
    check_number: finalNumber,
    check_printed: true,
    ...(isReprint ? { voided_check_numbers } : {}),
  });

  for (const batch of (next.records['account.batch.payment'] ?? []).filter((b) => b.lines?.some((l) => l.payment_id === p.id))) {
    next = write(next, 'account.batch.payment', batch.id, {
      lines: batch.lines.map((l) => (l.payment_id === p.id ? { ...l, check_number: finalNumber } : l)),
    });
  }

  const note = isReprint
    ? `Check ${p.check_number} voided, reprinted as ${finalNumber}`
    : `Check ${finalNumber} printed`;
  return postNote(next, 'account.payment', p.id, note);
}

/** Print single check on posted outbound payment: assigns next number from journal and increments check_next_number. */
export function printCheck(db, payment, requestedNumber = null) {
  return issueCheckNumber(db, payment, { number: requestedNumber, isReprint: false });
}

/** Void an issued check: records it in voided_check_numbers (number kept, visible in register). */
export function voidCheck(db, payment) {
  const p = typeof payment === 'object' && payment !== null ? payment : read(db, 'account.payment', payment);
  if (!p || p.state !== 'posted' || p.payment_type !== 'outbound' || p.check_number == null) {
    throw new Error('Only issued checks can be voided');
  }
  const isAlreadyVoided = isCheckNumberVoided(p);
  if (isAlreadyVoided) {
    throw new Error('Check is already voided');
  }
  const voided_check_numbers = [...(p.voided_check_numbers ?? []), { check_number: p.check_number, date: today() }];
  let next = write(db, 'account.payment', p.id, { voided_check_numbers, check_printed: false });
  return postNote(next, 'account.payment', p.id, `Check ${p.check_number} voided`);
}

/** Compute remittance stub lines for settled bills and credit notes with original, paid, and net amounts. */
export function paymentRemittanceLines(db, payment) {
  const p = typeof payment === 'object' && payment !== null ? payment : read(db, 'account.payment', payment);
  if (!p) return [];
  const settledMoves = paymentSettledMoves(db, p);
  if (!settledMoves.length) {
    if (p.invoice_id) {
      const inv = read(db, 'account.move', p.invoice_id);
      if (inv) {
        return [{
          move: inv,
          name: inv.name || inv.ref || '—',
          date: inv.invoice_date || inv.date,
          original_amount: Number(inv.amount_total) || 0,
          paid_amount: Number(p.amount) || 0,
          currency: documentCurrency(db, inv),
        }];
      }
    }
    return [];
  }
  return settledMoves.map((m) => {
    const isRefund = ['out_refund', 'in_refund'].includes(m.move_type);
    const sign = isRefund ? -1 : 1;
    const matchingRows = p.move_id
      ? (m.payments ?? []).filter((row) => !row.reversed && row.move_id === p.move_id)
      : [];
    const linePaid = matchingRows.length
      ? matchingRows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)
      : (p.amount ?? 0);
    return {
      move: m,
      name: m.name || m.ref || '—',
      date: m.invoice_date || m.date,
      original_amount: sign * (Number(m.amount_total) || 0),
      paid_amount: sign * (Number(linePaid) || 0),
      currency: documentCurrency(db, m),
    };
  });
}

/** Numbers check payments on an outbound batch payment when printed. */
export function printBatchChecks(db, batchOrId, requestedStartNumber = null) {
  const batch = typeof batchOrId === 'object' && batchOrId !== null ? batchOrId : read(db, 'account.batch.payment', batchOrId);
  if (!batch || batch.state !== 'posted' || batch.batch_type !== 'outbound') return db;
  // Batches posted before the batch kept its journal use their payments' journal.
  const journalId = batch.journal_id ?? (batch.lines?.[0]?.payment_id ? read(db, 'account.payment', batch.lines[0].payment_id)?.journal_id : null);
  const journal = journalId ? read(db, 'account.journal', journalId) : null;
  if (!journal) return db;

  let next = db;
  let nextLines = [...(batch.lines ?? [])];
  let changed = false;

  const isManual = Boolean(journal.check_manual_sequencing);
  let nextStartNumber = requestedStartNumber != null && typeof requestedStartNumber !== 'object' ? Number(requestedStartNumber) : null;

  for (let i = 0; i < nextLines.length; i++) {
    const line = nextLines[i];
    if (line.cancelled || !line.payment_id) continue;
    const payment = read(next, 'account.payment', line.payment_id);
    if (!payment || payment.state !== 'posted') continue;
    if (!paymentPaysByCheck(next, payment)) continue;

    const isVoided = isCheckNumberVoided(payment);
    if (isManual) {
      const num = isVoided ? requestedStartNumber?.[payment.id] : (payment.check_number ?? requestedStartNumber?.[payment.id] ?? line.check_number);
      if (num == null) {
        throw new Error('Check number is required for manual numbering');
      }
      if (payment.check_printed === false || payment.check_number == null || isVoided) {
        next = issueCheckNumber(next, payment, { number: num, isReprint: false });
      }
      if (line.check_number !== num) {
        nextLines[i] = { ...line, check_number: num };
        changed = true;
      }
    } else {
      if (payment.check_number == null || isVoided) {
        const number = nextStartNumber != null ? nextCheckNumber(next, journal.id, nextStartNumber) : nextCheckNumber(next, journal.id);
        next = issueCheckNumber(next, payment, { number, isReprint: false });
        nextStartNumber = number + 1;
        nextLines[i] = { ...line, check_number: number };
        changed = true;
      }
    }
  }

  if (changed) {
    next = write(next, 'account.batch.payment', batch.id, { lines: nextLines });
  }
  return next;
}

/** Reprint an issued check on a fresh number: the old number is voided (kept on the payment, never reused). */
export function reprintCheck(db, payment, replacementNumber = null) {
  return issueCheckNumber(db, payment, { number: replacementNumber, isReprint: true });
}

/** Validate draft payments in bulk. */
export function postPayments(db, ids) {
  if (!ids?.length) throw new Error('Select at least one payment');
  const uniqueIds = [...new Set(ids)];
  const payments = uniqueIds.map((id) => read(db, 'account.payment', id)).filter(Boolean);
  if (payments.length !== uniqueIds.length) throw new Error('Payment not found');
  if (payments.some((p) => p.state !== 'draft')) throw new Error('Only draft payments can be confirmed');
  const drafts = payments;
  let next = db;
  for (const draft of drafts) {
    next = postPayment(next, read(next, 'account.payment', draft.id));
  }
  return next;
}

/** Validate the selection consistently before opening or running the wizard. */
function checkPrintSelection(db, ids) {
  if (!ids?.length) throw new Error('Select at least one payment');
  const uniqueIds = [...new Set(ids)];
  const payments = uniqueIds.map((id) => read(db, 'account.payment', id)).filter(Boolean);
  if (payments.length !== uniqueIds.length) throw new Error('Payment not found');
  if (new Set(payments.map((p) => p.journal_id)).size > 1) throw new Error('Selected payments must belong to the same journal');
  if (payments.some((p) => p.payment_type !== 'outbound')) throw new Error('Only posted outbound payments can be printed');
  if (payments.some((p) => !paymentPaysByCheck(db, p))) throw new Error('Payment does not pay by check');
  return payments;
}

/** Post and print a selection using the existing check issuance logic. */
/** Whether the payment's current check number was voided. */
export const isCheckNumberVoided = (p) => (p?.voided_check_numbers ?? []).some((v) => v.check_number === p.check_number);

export function printPaymentsChecks(db, ids, values = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Invalid wizard values');
  const payments = checkPrintSelection(db, ids);
  for (const payment of payments) {
    if (!checkPaymentCurrency(db, payment, read(db, 'account.move', payment.invoice_id))) throw new Error('Configure the payment currency before printing this check');
  }
  let next = db;
  for (const payment of payments) {
    if (payment.state === 'draft') next = postPayment(next, read(next, 'account.payment', payment.id));
  }
  const journal = read(next, 'account.journal', payments[0].journal_id);
  if (!journal || journal.type !== 'bank') throw new Error('Checks require a bank journal');
  let start = values.next_check_number ?? null;
  for (const selected of payments) {
    const payment = read(next, 'account.payment', selected.id);
    if (payment.state !== 'posted') throw new Error('Only posted outbound payments can be printed');
    const voided = isCheckNumberVoided(payment);
    if (payment.check_number == null || voided || (journal.check_manual_sequencing && payment.check_printed === false)) {
      const number = journal.check_manual_sequencing
        ? (values[`check_number_${payment.id}`] ?? (voided ? null : payment.check_number)) : start;
      next = printCheck(next, payment, number);
      start = null;
    }
  }
  return { db: next, go: `#/print/account.payment/${payments.map((p) => p.id).join(',')}` };
}

/** Open the Payment Receipt report for the selected payments (Odoo 20 `action_print_receipt`). */
export function printPaymentReceipts(db, ids) {
  if (!ids?.length) throw new Error('Select at least one payment');
  const uniqueIds = [...new Set(ids)];
  const payments = uniqueIds.map((id) => read(db, 'account.payment', id)).filter(Boolean);
  if (payments.length !== uniqueIds.length) throw new Error('Payment not found');
  if (payments.some((p) => p.state !== 'posted')) {
    throw new Error('Payment receipts can only be printed for posted payments.');
  }
  return { db, go: `#/print/account.payment/${uniqueIds.join(',')}?report=receipt` };
}

export const printPaymentReceiptListAction = {
  label: 'Print Payment Receipt',
  requiresSelection: true,
  run: (db, ids) => printPaymentReceipts(db, ids),
};

export const validatePaymentsListAction = {
  label: 'Validate',
  requiresSelection: true,
  run: (db, ids) => postPayments(db, ids),
};

export const printChecksListAction = {
  label: 'Print Checks',
  requiresSelection: true,
  wizard: (db, ids) => {
    const payments = checkPrintSelection(db, ids);
    const journal = payments[0]?.journal_id ? read(db, 'account.journal', payments[0].journal_id) : null;
    if (journal?.check_manual_sequencing) {
      const missing = payments.filter((p) => p.check_number == null || isCheckNumberVoided(p));
      if (!missing.length) return null;
      return {
        title: 'Print Checks',
        fields: missing.map((p) => ({
          name: `check_number_${p.id}`,
          type: 'integer',
          label: 'Check Number',
          required: true,
        })),
      };
    }
    const nextNum = db && journal ? nextCheckNumber(db, journal.id) : 1;
    return {
      title: 'Print Checks',
      fields: [
        { name: 'next_check_number', type: 'integer', label: 'Next Check Number', default: nextNum, required: true },
      ],
    };
  },
  run: (db, ids, values = {}) => printPaymentsChecks(db, ids, values),
};

const STATES = [['draft', 'Draft'], ['posted', 'Paid'], ['cancel', 'Canceled'], ['reversed', 'Reversed'], ['rejected', 'Rejected']];
const DISPLAY_STATES = [['draft', 'Draft'], ['posted', 'Paid'], ['reconciled', 'Reconciled'], ['cancel', 'Canceled'], ['reversed', 'Reversed'], ['rejected', 'Rejected']];

/** True when a posted payment's counterpart/writeoff reconcilable items have zero residual (Odoo 20 `is_reconciled`). */
export function isPaymentReconciled(db, payment) {
  if (isNoEntryPayment(payment)) return Boolean(db) && isPaymentMatched(db, payment);
  if (!db || !payment || payment.state !== 'posted' || !payment.move_id) return false;
  const move = read(db, 'account.move', payment.move_id);
  if (!move || move.state !== 'posted') return false;
  if (Number(payment.amount) === 0) return true;
  const journal = payment.journal_id ? read(db, 'account.journal', payment.journal_id) : null;
  const liquidityId = payment.outstanding_account_id ?? journal?.default_account_id ?? null;
  const items = reconciledJournalItems(db, move);
  const reconcileLines = items.filter((line) => {
    if (line.account_id === liquidityId) return false;
    const account = read(db, 'account.account', line.account_id);
    return isReconcilableAccount(account);
  });
  if (!reconcileLines.length) return true;
  const companyCurr = companyCurrencyRecord(db, payment.company_id);
  const curr = documentCurrency(db, payment) ?? companyCurr;
  const isCompanyCurr = !curr || curr.id === companyCurr?.id;
  return reconcileLines.every((line) => {
    if (line.reconciled) return true;
    const rawResidual = isCompanyCurr ? line.amount_residual : (line.amount_residual_currency ?? line.amount_residual);
    if (rawResidual == null) return false;
    const lineCurr = isCompanyCurr
      ? companyCurr
      : ((line.currency_id ? read(db, 'res.currency', line.currency_id) : null) ?? curr);
    return isCurrencyZero(Number(rawResidual), lineCurr);
  });
}

/** Odoo 20 `_compute_payment_receipt_title`: Payment Receipt, Remittance Advice, or Refund Confirmation. */
export function paymentReceiptTitle(payment) {
  if (payment?.payment_type === 'outbound' && payment?.partner_type === 'supplier') return 'Remittance Advice';
  if ((payment?.payment_type === 'outbound' && payment?.partner_type === 'customer')
    || (payment?.payment_type === 'inbound' && payment?.partner_type === 'supplier')) {
    return 'Refund Confirmation';
  }
  return 'Payment Receipt';
}

/** Structured invoice/partial settlement rows for the Payment Receipt report (Odoo 20 `report_payment_receipt_document`). */
export function paymentReceiptData(db, payment) {
  const p = typeof payment === 'object' && payment !== null ? payment : read(db, 'account.payment', payment);
  if (!p) return null;
  const invoices = paymentSettledMoves(db, p);
  const companyCurr = companyCurrencyRecord(db, p.company_id);
  const invoiceRows = invoices.map((inv) => {
    const invCurr = documentCurrency(db, inv) ?? companyCurr;
    const rows = (inv.payments ?? []).filter((row) => !row.reversed).map((row) => {
      if (row.discount) {
        return {
          date: null,
          name: 'Early Payment Discount',
          ref: '',
          amountInvoice: Number(row.amount) || 0,
          currencyInvoice: invCurr,
          amountPayment: null,
          currencyPayment: null,
        };
      }
      const move = row.move_id ? read(db, 'account.move', row.move_id) : null;
      const linkedPay = row.move_id
        ? (db.records['account.payment'] ?? []).find((x) => x.move_id === row.move_id && x.state !== 'cancel')
        : null;
      const payCurr = linkedPay ? documentCurrency(db, linkedPay) : (move ? documentCurrency(db, move) : null);
      const amountInvoice = Number(row.amount) || 0;
      let amountPayment = amountInvoice;
      if (payCurr && invCurr && payCurr.id !== invCurr.id) {
        const convDate = row.date ?? inv.invoice_date;
        const companyToPayment = conversionRate(db, companyCurr.id, payCurr.id, convDate, inv.company_id);
        let companyAmt = null;
        if (linkedPay) {
          companyAmt = paymentCompanyAmount(db, inv, row);
        } else if (row.payment_company_amount != null) {
          companyAmt = Number.isFinite(Number(row.payment_company_amount)) ? Number(row.payment_company_amount) : null;
        } else {
          const invoiceToCompany = conversionRate(db, invCurr.id, companyCurr.id, convDate, inv.company_id);
          if (invoiceToCompany != null) {
            companyAmt = roundCurrency(amountInvoice * invoiceToCompany, companyCurr);
          }
        }
        // Without booked cash or a rate on the settlement date the receipt leaves "Amount In Currency" empty.
        amountPayment = companyAmt == null || companyToPayment == null
          ? null
          : roundCurrency(companyAmt * companyToPayment, payCurr);
      }
      return {
        date: row.date,
        name: move?.name || linkedPay?.name || '—',
        ref: linkedPay?.memo || move?.ref || '',
        amountInvoice,
        currencyInvoice: invCurr,
        amountPayment,
        currencyPayment: payCurr,
      };
    });
    return {
      invoice: inv,
      currency: invCurr,
      residual: residual(inv, db),
      rows,
    };
  });
  const otherCurrency = invoiceRows.some((entry) => entry.rows.some(
    (row) => row.currencyPayment && entry.currency && row.currencyPayment.id !== entry.currency.id,
  ));
  return {
    title: paymentReceiptTitle(p),
    invoices: invoiceRows,
    otherCurrency,
  };
}

/** True when `move` is an invoice/bill/credit note actively settled by `payment`. */
export const isMoveSettledByPayment = (move, payment) => Boolean(
  payment?.move_id && isInvoice(move) && (move?.payments ?? []).some((p) => !p.reversed && p.move_id === payment.move_id),
);

/** Settled documents a smart button can open: refunds/credit notes, or invoices/bills. */
const settledOfType = (db, payment, refunds) => paymentSettledMoves(db, payment)
  .filter((m) => ['out_refund', 'in_refund'].includes(m.move_type) === refunds);

/** Invoices/bills actively settled by `payment` in the visible company scope. */
export const paymentSettledMoves = (db, payment) => (
  payment?.move_id
    ? companyFilter(db, search(db, 'account.move').filter((m) => isMoveSettledByPayment(m, payment)), 'account.move')
    : []
);

const paymentBankLabel = (r) => (r?.payment_type === 'outbound'
  ? (r?.partner_type === 'supplier' ? 'Vendor Bank Account' : 'Customer Bank Account')
  : 'Company Bank Account');

/** Whether withholding controls should be shown on a payment form (active WH taxes on draft, or WH already applied). */
function paymentDisplaysWithholding(r, db) {
  if (!r || r.is_internal_transfer) return false;
  if (r.withholding_line_ids?.length || (r.withhold && r.withhold !== 'payment')) return true;
  if (r.state && r.state !== 'draft') return false;
  return Boolean(db && hasWithholdingTaxes(db, r.company_id ?? 1, r.partner_type ? withholdingTaxUseFor(r) : null));
}

/** Company-currency signed payment amount (outbound negative), reusing posted liquidity lines when booked. */
function paymentCompanySignedAmount(r, db) {
  if (!r) return 0;
  const companies = db?.records?.['res.company'] ?? [];
  const companyCurr = companies.length ? companyCurrencyRecord(db, r.company_id) : null;
  const roundCo = (n) => {
    // Display-only: an amount too large to round has no company value; Confirm still rejects it.
    if (!Number.isFinite(Math.abs(n) / Number(companyCurr?.rounding ?? 0.01))) return null;
    const rounded = companyCurr ? roundCurrency(n, companyCurr) : round(n);
    return rounded === 0 ? 0 : rounded;
  };
  if (r.move_id) {
    const move = (db?.records?.['account.move'] ?? []).find((m) => m.id === r.move_id);
    if (move) {
      const journalIdUsed = r.journal_id ?? move.journal_id;
      const journal = journalIdUsed ? (db.records['account.journal'] ?? []).find((j) => j.id === journalIdUsed) : null;
      const liquidity = r.outstanding_account_id ?? journal?.default_account_id;
      const lines = (move.line_ids ?? []).filter((l) => (liquidity ? l.account_id === liquidity : false));
      if (lines.length) {
        return roundCo(lines.reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0));
      }
    }
  }
  const raw = Number(r.amount) || 0;
  const sign = r.payment_type === 'outbound' ? -1 : 1;
  if (r.currency_id && companyCurr && r.currency_id !== companyCurr.id) {
    const at = r.date ?? today();
    const companyId = r.company_id ?? 1;
    const rate = conversionRate(db, r.currency_id, companyCurr.id, at, companyId);
    if (rate == null) return null;
    return roundCo(sign * toCompany(db, r.currency_id, raw, at, companyId));
  }
  return roundCo(sign * raw);
}

/** Signed payment amount in the payment's own currency (inbound positive, outbound negative). */
function paymentSignedAmount(r) {
  const signed = (r.payment_type === 'outbound' ? -1 : 1) * (Number(r.amount) || 0);
  return signed === 0 ? 0 : signed;
}

const PAYMENT_LIST = [
  'date', 'name', 'journal_id', 'company_id', 'payment_method_line_id', 'partner_id',
  'amount_signed', 'currency_id', 'activities', 'amount_company_currency_signed', 'display_state',
];

const PAYMENT_LIST_FIELDS = {
  company_id: { optional: 'hide', multiCompanyOnly: true },
  payment_method_line_id: { optional: 'hide' },
  amount_signed: { optional: (db) => (hasMultiCurrency(db) ? 'show' : 'hide'), sum: false },
  currency_id: { optional: 'hide', groupByWhen: hasMultiCurrency },
  activities: { optional: 'hide' },
  amount_company_currency_signed: { sum: 'Total' },
};

const PAYMENT_SEARCH_FIELDS = ['name', 'partner_id', 'memo', 'amount', 'journal_id'];

const PAYMENT_FILTERS = [
  [
    { id: 'customer', label: 'Customer Payments', fn: (r) => r.partner_type === 'customer' },
    { id: 'supplier', label: 'Vendor Payments', fn: (r) => r.partner_type === 'supplier' },
  ],
  [
    { id: 'draft', label: 'Draft', fn: (r) => r.state === 'draft' },
    { id: 'paid', label: 'Paid', fn: (r) => r.state === 'posted' },
    { id: 'rejected', label: 'Rejected', fn: (r) => r.state === 'rejected' },
  ],
  [
    { id: 'outstanding', label: 'Outstanding', fn: (r, db) => r.state === 'posted' && !(db && isPaymentMatched(db, r)) },
  ],
  monthFilters('date', 'Payment Date'),
];

const PAYMENT_GROUP_BYS = ['partner_id', 'journal_id', 'payment_method_line_id', 'display_state', 'date', 'currency_id', 'company_id'];
const PAYMENT_GROUP_BY_LABELS = { partner_id: 'Partner', payment_method_line_id: 'Payment Method Line', display_state: 'Status', date: 'Payment Date', currency_id: 'Currency' };

/** Highlight draft as info, cancelled as muted, and paid unreconciled payments as warning (Odoo 20). */
const paymentListDecoration = (r, db) => (
  r.state === 'draft' ? 'info'
    : ['cancel', 'rejected'].includes(r.state) ? 'muted'
      : r.state === 'posted' && !(db ? isPaymentMatched(db, r) : r.is_matched) ? 'warning'
        : null
);

export const customerPaymentView = {
  list: PAYMENT_LIST,
  listFields: PAYMENT_LIST_FIELDS,
  listLabels: { partner_id: 'Customer', currency_id: 'Payment Currency' },
  groupByLabels: PAYMENT_GROUP_BY_LABELS,
  listDecoration: paymentListDecoration,
  searchFields: PAYMENT_SEARCH_FIELDS,
  filters: PAYMENT_FILTERS,
  groupBys: PAYMENT_GROUP_BYS,
};

export const vendorPaymentView = {
  list: PAYMENT_LIST,
  listFields: PAYMENT_LIST_FIELDS,
  listLabels: { partner_id: 'Vendor', currency_id: 'Payment Currency' },
  groupByLabels: PAYMENT_GROUP_BY_LABELS,
  listDecoration: paymentListDecoration,
  searchFields: PAYMENT_SEARCH_FIELDS,
  filters: PAYMENT_FILTERS,
  groupBys: PAYMENT_GROUP_BYS,
};

const appendsVoidOf = (prior, next, number) => next.length === prior.length + 1
  && JSON.stringify(next.slice(0, prior.length)) === JSON.stringify(prior)
  && next.at(-1)?.check_number === number
  && Boolean(next.at(-1)?.date);

/**
 * Issued check numbers are append-only and readable from the diff alone: a number is set once on a posted outbound
 * payment, voiding keeps it (listed in voided_check_numbers), and only a voided number may be replaced by a new one
 * (reprint, or print again after a void). Uniqueness per journal and the check method are checked by the guard.
 */
const validCheckWrite = (db, before, after) => {
  const priorVoided = before?.voided_check_numbers ?? [];
  const nextVoided = after.voided_check_numbers ?? [];
  const voidedUnchanged = JSON.stringify(priorVoided) === JSON.stringify(nextVoided);
  if (!before) return !nextVoided.length && (after.check_printed !== true || (after.check_number != null && after.state === 'posted' && after.payment_type === 'outbound')) && (after.check_number == null || after.state === 'posted');
  if (before.check_printed !== after.check_printed) {
    if (after.check_printed === true) {
      if (after.check_number == null || after.state !== 'posted' || after.payment_type !== 'outbound') return false;
    } else if (after.check_printed === false) {
      if (before.check_number == null || after.check_number !== before.check_number || !appendsVoidOf(priorVoided, nextVoided, before.check_number)) return false;
    } else return false;
  }
  if (before.check_number == null) {
    return voidedUnchanged && (after.check_number == null || (after.state === 'posted' && after.payment_type === 'outbound'));
  }
  const journal = (after.journal_id ?? before.journal_id) ? read(db, 'account.journal', after.journal_id ?? before.journal_id) : null;
  const isManual = Boolean(journal?.check_manual_sequencing);
  if (isManual && before.check_printed === false && after.check_printed === false && !priorVoided.some((v) => v.check_number === before.check_number)) {
    if (before.journal_id !== after.journal_id) return false;
    return voidedUnchanged && after.payment_type === 'outbound';
  }
  if (after.check_number == null) return false;
  if (before.journal_id !== after.journal_id) return false;
  const beforeVoided = priorVoided.some((v) => v.check_number === before.check_number);
  if (after.state === 'draft') return beforeVoided && after.check_number === before.check_number && voidedUnchanged;
  if (before.check_number === after.check_number) {
    return voidedUnchanged || (!beforeVoided && appendsVoidOf(priorVoided, nextVoided, before.check_number));
  }
  if (before.state !== 'posted' || after.state !== 'posted' || after.payment_type !== 'outbound') return false;
  const validVoidTransition = (beforeVoided && voidedUnchanged) || (!beforeVoided && appendsVoidOf(priorVoided, nextVoided, before.check_number));
  if (!validVoidTransition) return false;
  // An automatic replacement is the number the journal sequence just issued; uniqueness is checked by the journal guard.
  if (!journal?.check_manual_sequencing && journal?.check_next_number !== after.check_number + 1) return false;
  return true;
};

const paymentMethodGuard = (db, before, after) => {
  const err = paymentMethodLineError(db, after);
  if (err) return err;
  if (after.state === 'posted') {
    const journal = after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
    const needsMethodLine = Boolean(journal && isMethodLineJournal(journal));
    const transitioningToPosted = !before || before.state !== 'posted';
    const clearedMethodLine = before?.payment_method_line_id != null && !after.payment_method_line_id;
    if (needsMethodLine && !after.payment_method_line_id && (transitioningToPosted || clearedMethodLine)) {
      return 'Please define a payment method line on your payment.';
    }
  }
  return null;
};

function isReciprocalInternalTransferPair(db, a, b) {
  if (!a || !b || a.id === b.id) return false;
  if (!a.is_internal_transfer || !b.is_internal_transfer) return false;
  if (a.paired_internal_transfer_payment_id !== b.id || b.paired_internal_transfer_payment_id !== a.id) return false;
  if ((a.company_id ?? 1) !== (b.company_id ?? 1)) return false;
  if (!['inbound', 'outbound'].includes(a.payment_type) || !['inbound', 'outbound'].includes(b.payment_type) || a.payment_type === b.payment_type) return false;
  if (!a.journal_id || !b.journal_id || a.journal_id !== b.destination_journal_id || b.journal_id !== a.destination_journal_id) return false;
  if (Number(a.amount) !== Number(b.amount) || (a.currency_id ?? null) !== (b.currency_id ?? null) || a.date !== b.date) return false;
  if (!a.move_id || !b.move_id || a.move_id === b.move_id) return false;
  if (a.move_id !== b.destination_move_id || b.move_id !== a.destination_move_id) return false;
  const moveA = read(db, 'account.move', a.move_id);
  const moveB = read(db, 'account.move', b.move_id);
  if (moveA?.state !== 'posted' || moveA.move_type !== 'entry' || (moveA.company_id ?? 1) !== (a.company_id ?? 1)) return false;
  if (moveB?.state !== 'posted' || moveB.move_type !== 'entry' || (moveB.company_id ?? 1) !== (b.company_id ?? 1)) return false;
  return true;
}

function validTransferPairingWrite(db, before, after) {
  if (!after.is_internal_transfer) {
    if (after.paired_internal_transfer_payment_id != null || after.destination_move_id != null) {
      return 'Only internal transfers can reference a paired transfer payment or destination entry';
    }
    return null;
  }
  const pairingChanged = !before || (before.paired_internal_transfer_payment_id ?? null) !== (after.paired_internal_transfer_payment_id ?? null);
  if (pairingChanged && after.paired_internal_transfer_payment_id != null) {
    if (after.state !== 'posted' || (before && before.state !== 'draft')) {
      return 'Paired internal transfer payment link does not match a valid reciprocal transfer';
    }
    const paired = read(db, 'account.payment', after.paired_internal_transfer_payment_id);
    if (!paired) return 'Paired internal transfer payment link does not match a valid reciprocal transfer';
    if (isReciprocalInternalTransferPair(db, after, paired)) return null;
    // Sequential postPayment creates/updates the inbound destination leg before updating the draft outbound leg.
    const moveA = after.move_id ? read(db, 'account.move', after.move_id) : null;
    const moveB = after.destination_move_id ? read(db, 'account.move', after.destination_move_id) : null;
    const sequentialDestLeg = paired.state === 'draft'
      && after.payment_type === 'inbound'
      && paired.is_internal_transfer === true
      && (paired.company_id ?? 1) === (after.company_id ?? 1)
      && Boolean(after.journal_id && paired.journal_id && paired.journal_id === after.destination_journal_id && after.journal_id === paired.destination_journal_id)
      && Number(paired.amount) === Number(after.amount)
      && (paired.currency_id ?? null) === (after.currency_id ?? null)
      && paired.date === after.date
      && (!paired.paired_internal_transfer_payment_id || paired.paired_internal_transfer_payment_id === after.id)
      && Boolean(moveA && moveB && moveA.id !== moveB.id && moveA.state === 'posted' && moveA.move_type === 'entry' && moveB.state === 'posted' && moveB.move_type === 'entry')
      && (moveA.company_id ?? 1) === (after.company_id ?? 1)
      && (moveB.company_id ?? 1) === (after.company_id ?? 1);
    if (!sequentialDestLeg) return 'Paired internal transfer payment link does not match a valid reciprocal transfer';
  }
  return null;
}

function internalTransferInvariant(db, after) {
  if (!['posted', 'rejected'].includes(after.state)) return null;
  if (after.state === 'posted') {
    if (!Number.isFinite(Number(after.amount)) || !(Number(after.amount) > 0)) {
      return 'An internal transfer needs a positive amount';
    }
    if (!after.move_id || !after.destination_move_id) {
      return 'A posted internal transfer needs source and destination journal entries';
    }
    const sourceEntry = (db.records['account.move'] ?? []).find((m) => m.id === after.move_id);
    const destEntry = (db.records['account.move'] ?? []).find((m) => m.id === after.destination_move_id);
    if (sourceEntry?.state !== 'posted' || sourceEntry.move_type !== 'entry' || destEntry?.state !== 'posted' || destEntry.move_type !== 'entry') {
      return 'A posted internal transfer needs its posted journal entries';
    }
    const co = read(db, 'res.company', after.company_id ?? 1);
    if (!co?.transfer_account_id) return 'Internal transfer account is not set for this company';
    const ta = read(db, 'account.account', co.transfer_account_id);
    if (!ta || ta.active === false || ta.account_type !== 'asset_current') {
      return 'Internal transfer account must be an active current-asset account of the company';
    }
    const partials = (db.records['account.partial.reconcile'] ?? []).filter(
      (g) => g && g.active !== false && !g.reversed
        && ((g.debit_move_id === sourceEntry.id && g.credit_move_id === destEntry.id)
          || (g.debit_move_id === destEntry.id && g.credit_move_id === sourceEntry.id)),
    );
    if (!partials.length) return 'Transfer account entries must be reconciled together';
  }
  const paired = after.paired_internal_transfer_payment_id
    ? read(db, 'account.payment', after.paired_internal_transfer_payment_id)
    : null;
  if (!paired || !isReciprocalInternalTransferPair(db, after, paired) || paired.state !== after.state) {
    return 'Paired internal transfer legs must match and share the same status';
  }
  if (after.state === 'rejected' && !after.is_sent && !paired.is_sent) {
    return 'Only sent, paid, unreconciled payments can be rejected';
  }
  return null;
}

export const payModels = {
  'account.payment': {
    label: 'Payments',
    auditDelete: true,
    guard: (db, before, after, ctx) => {
      if (before?.state === 'posted' && (before.iso20022_charge_bearer ?? null) !== (after.iso20022_charge_bearer ?? null)) {
        return 'The charge bearer of a posted payment cannot be changed.';
      }
      if (after.check_number != null && (!before || before.check_number !== after.check_number) && !paymentPaysByCheck(db, after)) {
        return 'Payments not paying by check cannot have a check number';
      }
      if (after.check_number != null && (!before || before.check_number !== after.check_number) && isCheckNumberUsedOnJournal(db, after.journal_id, after.check_number, after.id)) {
        return 'Check number must be unique per journal';
      }
      if (!validCheckWrite(db, before, after)) return 'Issued check numbers cannot be changed';
      if (before && before.state !== 'draft' && (after.state === 'draft' || (before.state === 'posted' && ['cancel', 'rejected'].includes(after.state)))) {
        const allowed = detachedPaymentValues('cancel');
        const legacyRelease = Object.entries(allowed).every(([key, value]) => (after[key] ?? null) === value)
          && [...new Set([...Object.keys(before), ...Object.keys(after)])].every((key) => key in allowed || JSON.stringify(before[key] ?? null) === JSON.stringify(after[key] ?? null))
          && isLegacyPaymentRelease(db, before, ctx);
        const resetError = legacyRelease ? null : resetToDraftError(db, before, ctx);
        if (resetError) return resetError;
      }
      if (!before && after.is_sent && after.state !== 'posted') {
        return 'Only paid payments can be marked as sent';
      }
      if (!before && after.state === 'rejected') {
        return 'Payments cannot be created in rejected state';
      }
      if (before && Boolean(before.is_sent) !== Boolean(after.is_sent)) {
        if (after.is_sent) {
          if (before.state !== 'posted' || after.state !== 'posted' || isPaymentMatched(db, after) || paymentMethodCode(db, after) !== 'manual') {
            return 'Only manual, paid, unreconciled payments can be marked as sent';
          }
        } else if (!['draft', 'cancel'].includes(after.state)) {
          if (before.state !== 'posted' || after.state !== 'posted' || isPaymentMatched(db, after) || paymentMethodCode(db, after) !== 'manual') {
            return 'Only manual, paid, unreconciled payments can be unmarked as sent';
          }
        }
      }
      const pairingErr = validTransferPairingWrite(db, before, after);
      if (pairingErr) return pairingErr;
      if (before && after.state === 'rejected' && before.state !== 'rejected') {
        const paired = before.paired_internal_transfer_payment_id
          ? read(db, 'account.payment', before.paired_internal_transfer_payment_id)
          : null;
        const pairedTransferRejected = Boolean(
          paired
          && paired.state === 'rejected'
          && paired.is_sent
          && isReciprocalInternalTransferPair(db, before, paired),
        );
        if (before.state !== 'posted' || (!before.is_sent && !pairedTransferRejected) || isPaymentMatched(db, before)) {
          return 'Only sent, paid, unreconciled payments can be rejected';
        }
      }
      if (before && before.state === 'posted' && after.state === 'cancel') {
        const linkedMove = after.move_id ? read(db, 'account.move', after.move_id) : null;
        if (linkedMove?.state === 'posted') {
          return 'A cancelled payment cannot be linked to a posted journal entry';
        }
      }
      if (after.state === 'draft' && after.move_id) {
        const m = read(db, 'account.move', after.move_id);
        if (m?.state === 'posted') return 'A draft payment cannot be linked to a posted journal entry';
      }
      if (before && before.state === 'posted' && ['posted', 'rejected'].includes(after.state) && (before.is_internal_transfer || after.is_internal_transfer)) {
        const transferFields = [
          'amount', 'currency_id', 'journal_id', 'destination_journal_id',
          'date', 'company_id', 'is_internal_transfer', 'move_id', 'destination_move_id',
          'paired_internal_transfer_payment_id',
        ];
        if (transferFields.some((f) => (
          f === 'amount'
            ? Number(before.amount) !== Number(after.amount)
            : (before[f] ?? null) !== (after[f] ?? null)
        ))) {
          return 'Accounting-defining fields of a posted transfer cannot be modified';
        }
      }
      if (isNoEntryPayment(before) && after.state === 'posted' && noEntryPaymentChanged(before, after) && isPaymentMatched(db, before)) {
        return 'A payment matched with the bank cannot be changed';
      }
      const noEntryErr = noEntryPaymentWriteError(db, before, after);
      if (noEntryErr) return noEntryErr;
      const lockErr = datedLockGuard([
        'name', 'amount', 'currency_id', 'date', 'state', 'partner_id', 'partner_bank_id',
        'partner_type', 'journal_id', 'payment_method_line_id', 'move_id', 'destination_move_id', 'destination_journal_id',
        'is_internal_transfer', 'invoice_id', 'payment_type', 'memo', 'unapplied', 'company_id', 'active',
        'paired_internal_transfer_payment_id', 'withhold', 'withholding_line_ids',
      ], (p) => p.state === 'posted' || p.state === 'rejected')(db, before, after, ctx);
      if (lockErr) return lockErr;

      if (after.currency_id) {
        const curr = read(db, 'res.currency', after.currency_id);
        if (!curr || curr.active === false) return 'The payment currency must be active';
      }
      if (after.withhold === 'withhold' || (after.withhold === 'withhold_pay' && (after.withholding_line_ids?.length || after.state === 'posted'))) {
        const whErr = withholdingPaymentError(db, after);
        if (whErr) return whErr;
      }
      return paymentInvoiceError(db, after, before) ?? paymentMethodGuard(db, before, after);
    },
    protectDelete: (db, payment, staged, ctx) => {
      const hasCheck = payment.check_number != null || (payment.voided_check_numbers ?? []).length > 0;
      return hasCheck
        ? 'Issued checks cannot be deleted'
        : datedLockDelete((p) => p.state === 'posted')(db, payment, staged, ctx);
    },
    invariant: (db, after, before, stored) => after.is_internal_transfer
      ? internalTransferInvariant(db, after)
      : paymentInvariant(db, after, before, stored) ?? (isNoEntryPayment(after) ? noEntryPaymentError(db, after, before) : null),
    fields: {
      name: { type: 'char', label: 'Number', readonly: true, tracking: true },
      payment_type: { type: 'selection', label: 'Payment Type', tracking: true, widget: 'radio', options: [['outbound', 'Send'], ['inbound', 'Receive']] },
      partner_type: { type: 'selection', label: 'Partner Type', tracking: true, options: [['customer', 'Customer'], ['supplier', 'Vendor']] },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner', tracking: true },
      partner_bank_id: { type: 'many2one', relation: 'res.partner.bank', label: 'Recipient Bank Account' },
      is_internal_transfer: { type: 'boolean', label: 'Internal Transfer', tracking: true },
      destination_journal_id: {
        type: 'many2one',
        relation: 'account.journal',
        label: 'Destination Journal',
        tracking: true,
        domain: (j, r) => ['bank', 'cash'].includes(j.type) && j.active !== false && (j.company_id ?? 1) === (r?.company_id ?? 1) && j.id !== r?.journal_id,
      },
      destination_move_id: { type: 'many2one', relation: 'account.move', label: 'Destination Entry', readonly: true },
      paired_internal_transfer_payment_id: { type: 'many2one', relation: 'account.payment', label: 'Paired Internal Transfer Payment', readonly: true },
      amount: { type: 'monetary', label: 'Amount', tracking: true },
      display_withholding: {
        type: 'boolean',
        label: 'Display Withholding',
        hidden: true,
        compute: paymentDisplaysWithholding,
      },
      withhold: {
        type: 'selection',
        label: 'Withhold',
        options: WITHHOLD_OPTIONS,
        tracking: true,
        hideWhen: (r, db) => !paymentDisplaysWithholding(r, db),
      },
      withholding_line_ids: {
        type: 'one2many',
        label: 'Withholding Lines',
        hideWhen: (r) => Boolean(r?.is_internal_transfer || (r?.withhold ?? 'payment') === 'payment'),
        fields: withholdingLineFieldsSpec((rec, db) => rec?.company_id ?? db?.settings?.current_company_id ?? 1, (rec) => withholdingTaxUseFor(rec)),
        newLine: (rec, db) => ({
          line_id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          tax_id: null,
          name: '',
          base_amount: 0,
          amount: 0,
          account_id: db ? (read(db, 'res.company', rec?.company_id ?? 1)?.withholding_tax_base_account_id ?? null) : null,
          analytic_distribution: {},
        }),
        onchange: onchangeWithholdingLine,
      },
      withholding_amount: {
        type: 'monetary',
        label: 'Withholding Amount',
        compute: (r, db) => {
          const mode = r?.withhold ?? 'payment';
          if (mode === 'payment' || !(r?.withholding_line_ids?.length)) return 0;
          const curr = db && (r?.currency_id ? read(db, 'res.currency', r.currency_id) : companyCurrencyRecord(db, r?.company_id ?? 1));
          return totalWithholdingLineAmount(r?.withholding_line_ids, curr, mode);
        },
      },
      withholding_net_amount: {
        type: 'monetary',
        label: 'Net Amount',
        help: 'The amount that will actually be paid after deducting withholding taxes.',
        hideWhen: (r) => Boolean(r?.is_internal_transfer || (r?.withhold ?? 'payment') === 'payment'),
        compute: (r, db) => {
          const mode = r?.withhold ?? 'payment';
          if (mode === 'withhold') return 0;
          const amt = Number(r?.amount) || 0;
          if (mode === 'payment' || !(r?.withholding_line_ids?.length)) return amt;
          const curr = db && (r?.currency_id ? read(db, 'res.currency', r.currency_id) : companyCurrencyRecord(db, r?.company_id ?? 1));
          const wh = totalWithholdingLineAmount(r?.withholding_line_ids, curr, mode);
          return curr ? roundCurrency(amt - wh, curr) : round(amt - wh);
        },
      },
      amount_signed: { type: 'monetary', label: 'Amount in Currency', compute: paymentSignedAmount },
      amount_company_currency_signed: { type: 'monetary', label: 'Amount', currency: 'company', compute: (r, db) => paymentCompanySignedAmount(r, db) },
      // A payment of an invoice can be made in any active currency.
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency', tracking: true, domain: (c) => c.active !== false },
      activities: { type: 'char', label: 'Activities', compute: (r, db) => openActivitiesText(db, 'account.payment', r.id) },
      journal_id: { type: 'many2one', relation: 'account.journal', label: 'Journal', tracking: true },
      payment_method_line_id: {
        type: 'many2one',
        relation: 'account.payment.method.line',
        label: 'Payment Method',
        domain: (line, r) => Boolean(r?.journal_id) && line.journal_id === r.journal_id && line.payment_type === r.payment_type,
        hideWhen: (r, db) => r?.withhold === 'withhold' || (Boolean(r?.journal_id) && db && !isMethodLineJournal(read(db, 'account.journal', r.journal_id))),
      },
      check_printed: { type: 'boolean', label: 'Check Printed', readonly: true },
      check_number: {
        type: 'integer',
        label: 'Check Number',
        readonly: (r, db) => {
          if (!r?.journal_id || !db) return true;
          if (r.check_printed === true || (r.check_number != null && r.check_printed !== false)) return true;
          const j = read(db, 'account.journal', r.journal_id);
          return !j?.check_manual_sequencing;
        },
      },
      voided_check_numbers: { type: 'one2many', label: 'Voided Checks', readonly: true, fields: { check_number: { type: 'integer', label: 'Check Number' }, date: { type: 'date', label: 'Date' } } },
      date: { type: 'date', label: 'Date', tracking: true },
      memo: { type: 'char', label: 'Memo', tracking: true },
      destination_account_id: { type: 'many2one', relation: 'account.account', label: 'Destination Account' },
      destination_account_code: { type: 'char', label: 'Destination Account Code', hidden: true },
      is_tax_payment: { type: 'boolean', label: 'Tax Payment', hidden: true },
      return_id: { type: 'many2one', relation: 'account.return', label: 'Tax Return', readonly: true },
      invoice_id: {
        type: 'many2one', relation: 'account.move', label: 'Invoice',
        // An open posted document of this payment's partner, company and direction that posting accepts.
        domain: (m, r, db) => m.state === 'posted' && isInvoice(m) && Number(m.amount_residual) > 0
          && (m.company_id ?? 1) === (r?.company_id ?? 1)
          && (!r?.partner_id || m.partner_id === r.partner_id)
          && Boolean(SETTLES[r?.partner_type]?.[r?.payment_type]?.includes(m.move_type))
          && !invoiceAfterPayment(m, r?.date ?? today())
          && !['exception', 'no'].includes(shouldBePaid(db, m)),
      },
      move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry', readonly: true },
      outstanding_account_id: { type: 'many2one', relation: 'account.account', label: 'Outstanding Account', readonly: true, hidden: true },
      sale_id: { type: 'many2one', relation: 'sale.order', label: 'Sales Order', readonly: true },
      unapplied: { type: 'monetary', label: 'Outstanding Credit', readonly: true, currency: 'company' },
      is_sent: { type: 'boolean', label: 'Is Sent', readonly: true, copy: false },
      iso20022_charge_bearer: { type: 'selection', label: 'Charge Bearer', options: CHARGE_BEARERS },
      is_reconciled: { type: 'boolean', label: 'Is Reconciled', compute: (r, db) => isPaymentReconciled(db, r) },
      state: { type: 'selection', label: 'Status', tracking: true, options: STATES, badge: { draft: 'muted', posted: 'ok', cancel: 'muted', reversed: 'muted', rejected: 'muted' } },
      display_state: {
        type: 'selection',
        label: 'Status',
        options: DISPLAY_STATES,
        badge: { draft: 'info', posted: 'warning', reconciled: 'success', cancel: 'muted', reversed: 'muted', rejected: 'muted' },
        compute: (r, db) => (r.state === 'posted' && db && isPaymentMatched(db, r) ? 'reconciled' : r.state),
      },
    },
    defaults: () => ({ name: '/', payment_type: 'inbound', partner_type: 'customer', date: today(), state: 'draft', amount: 0, is_internal_transfer: false, check_printed: false, is_sent: false, iso20022_charge_bearer: DEFAULT_CHARGE_BEARER, withhold: 'payment', withholding_line_ids: [] }),
    menuActions: [
      { label: 'Payment Receipt', when: (r) => Boolean(r?.id && r.state === 'posted'), run: (db, r) => printPaymentReceipts(db, [r.id]) },
    ],
    createDefaults: (db, vals = {}) => {
      const companyId = vals.company_id ?? getActiveCompany() ?? currentCompany(db);
      const paymentType = vals.payment_type ?? 'inbound';
      if (vals.partner_id && !vals.is_internal_transfer) {
        const payDefaults = partnerPaymentMethodDefaults(db, vals.partner_id, paymentType, companyId, {
          journalId: vals.journal_id ?? null,
        });
        return {
          ...(vals.journal_id === undefined && payDefaults.journal_id ? { journal_id: payDefaults.journal_id } : {}),
          ...(vals.payment_method_line_id === undefined && payDefaults.payment_method_line_id != null
            ? { payment_method_line_id: payDefaults.payment_method_line_id }
            : {}),
        };
      }
      const journalId = vals.journal_id !== undefined ? vals.journal_id : defaultPaymentJournalId(db, companyId);
      const lineId = vals.payment_method_line_id === undefined && journalId
        ? defaultPaymentMethodLineId(db, journalId, paymentType)
        : undefined;
      return {
        ...(vals.journal_id === undefined && journalId ? { journal_id: journalId } : {}),
        ...(lineId !== undefined ? { payment_method_line_id: lineId } : {}),
      };
    },
    onchange: (r, key, db) => {
      if (key === 'invoice_id' && r.invoice_id && db) {
        const inv = read(db, 'account.move', r.invoice_id);
        const currId = documentCurrency(db, inv)?.id ?? null;
        const whRes = moveWithholdingResidual(inv, db);
        const netRes = moveWithholdingNetResidual(inv, db, residual(inv, db));
        const mode = whRes > 0 ? (netRes > 0 ? 'withhold_pay' : 'withhold') : 'payment';
        const lines = mode !== 'payment'
          ? prepareDefaultWithholdingLines(db, [inv], {
            paymentAmount: Number(r.amount) || (mode === 'withhold' ? whRes : Number(inv?.amount_residual)) || 0,
            payCurrencyId: currId,
            date: r.date ?? today(),
            withhold: mode,
          })
          : [];
        return {
          currency_id: currId,
          ...(lines.length ? { withhold: mode, withholding_line_ids: lines } : {}),
        };
      }
      if (key === 'withhold' && db) {
        const companyId = r.company_id ?? getActiveCompany() ?? currentCompany(db);
        const mode = r.withhold ?? 'payment';
        const paymentType = r.payment_type ?? 'inbound';
        const generalJ = mode === 'withhold'
          ? search(db, 'account.journal').find((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === companyId))
          : null;
        const currentJ = r.journal_id ? read(db, 'account.journal', r.journal_id) : null;
        const restoreJ = mode !== 'withhold' && currentJ?.type === 'general'
          ? (() => {
            const pref = r.partner_id && !r.is_internal_transfer
              ? preferredPaymentMethodLine(db, r.partner_id, paymentType, companyId)
              : null;
            const jId = pref?.journal_id ?? defaultPaymentJournalId(db, companyId);
            const mlId = pref?.id ?? (jId ? defaultPaymentMethodLineId(db, jId, paymentType) : null);
            return jId ? { journal_id: jId, payment_method_line_id: mlId } : {};
          })()
          : {};
        const inv = r.invoice_id ? read(db, 'account.move', r.invoice_id) : null;
        const lines = mode !== 'payment' && inv && !r.withholding_line_ids?.length
          ? prepareDefaultWithholdingLines(db, [inv], {
            paymentAmount: Number(r.amount) || (mode === 'withhold' ? moveWithholdingResidual(inv, db) : Number(inv?.amount_residual)) || 0,
            payCurrencyId: r.currency_id ?? documentCurrency(db, inv)?.id,
            date: r.date ?? today(),
            withhold: mode,
          })
          : undefined;
        return {
          ...(generalJ ? { journal_id: generalJ.id, payment_method_line_id: null } : restoreJ),
          ...(lines?.length ? { withholding_line_ids: lines } : {}),
        };
      }
      if (key === 'amount' && r.withhold && r.withhold !== 'payment' && r.withholding_line_ids?.length && db) {
        return {
          withholding_line_ids: rescaleWithholdingLines(db, r.withholding_line_ids, {
            paymentAmount: Number(r.amount) || 0,
            payCurrencyId: r.currency_id,
            companyId: r.company_id ?? 1,
            withhold: r.withhold,
          }),
        };
      }
      if ((key === 'partner_id' || key === 'journal_id' || key === 'payment_type' || key === 'company_id') && db) {
        const paymentType = r.payment_type ?? 'inbound';
        const companyId = r.company_id ?? getActiveCompany() ?? currentCompany(db);
        const pref = r.partner_id && !r.is_internal_transfer
          ? preferredPaymentMethodLine(db, r.partner_id, paymentType, companyId)
          : null;
        if (pref) {
          if (key === 'journal_id') {
            return {
              payment_method_line_id: pref.journal_id === r.journal_id
                ? pref.id
                : defaultPaymentMethodLineId(db, r.journal_id, paymentType),
            };
          }
          return { journal_id: pref.journal_id, payment_method_line_id: pref.id };
        }
        if (key === 'journal_id' || key === 'payment_type') {
          return { payment_method_line_id: defaultPaymentMethodLineId(db, r.journal_id, paymentType) };
        }
      }
      return {};
    },
    groupBys: PAYMENT_GROUP_BYS,
    groupByLabels: PAYMENT_GROUP_BY_LABELS,
    searchFields: PAYMENT_SEARCH_FIELDS,
    filters: PAYMENT_FILTERS,
    views: ['list', 'kanban', 'graph'],
    kanban: { title: 'name', lines: ['partner_id', 'amount_company_currency_signed', 'date'], badge: 'display_state' },
    list: PAYMENT_LIST,
    listFields: PAYMENT_LIST_FIELDS,
    listLabels: { currency_id: 'Payment Currency' },
    listDecoration: paymentListDecoration,
    graph: { groupBy: 'date', measure: 'amount' },
    form: {
      statusbar: 'state',
      statusbarFor: 'display_state',
      statusbarHide: ['reconciled', 'cancel', 'reversed', 'rejected'],
      // Memo stays editable on posted payments, except inside a locked period (the dated lock rejects it).
      unlockedFields: (r, db) => {
        const lock = r && db ? recordLockDate(db, r) : null;
        if (lock && String(r.date ?? today()) <= lock) return [];
        const res = ['memo'];
        if (r && db && r.payment_type === 'outbound' && (r.check_printed === false || (r.check_printed == null && r.check_number == null)) && r.journal_id) {
          const j = read(db, 'account.journal', r.journal_id);
          if (j?.check_manual_sequencing && paymentPaysByCheck(db, r)) {
            res.push('check_number');
          }
        }
        return res;
      },
      lockedWhen: (r) => r.state !== 'draft',
      smart: [
        {
          label: 'Transaction',
          when: (r, db) => paymentStatementLines(db, r).length > 0,
          value: (db, r) => paymentStatementLines(db, r).length,
          target: (r, db) => `accounting/bank?view=list&rel=id:${paymentStatementLines(db, r).map((line) => line.id).join(',')}`,
        },
        {
          label: (r) => (r.partner_type === 'supplier' ? 'Bills' : 'Invoices'),
          when: (r, db) => settledOfType(db, r, false).length > 0,
          value: (db, r) => settledOfType(db, r, false).length,
          target: (r) => `${r.partner_type === 'supplier' ? 'accounting/bills' : 'accounting/invoices'}?view=list&rel=payment_id:${r.id}`,
        },
        {
          label: (r) => (r.partner_type === 'supplier' ? 'Refunds' : 'Credit Notes'),
          when: (r, db) => settledOfType(db, r, true).length > 0,
          value: (db, r) => settledOfType(db, r, true).length,
          target: (r) => `${r.partner_type === 'supplier' ? 'accounting/refunds' : 'accounting/credit-notes'}?view=list&rel=payment_id:${r.id}`,
        },
        {
          label: 'Journal Entry',
          when: (r) => Boolean(r.move_id),
          value: () => '',
          target: (r) => `accounting/entries/${r.move_id}`,
        },
        {
          label: 'Destination Entry',
          when: (r) => Boolean(r.destination_move_id),
          value: () => '',
          target: (r) => `accounting/entries/${r.destination_move_id}`,
        },
      ],
      buttons: [
        { label: 'Confirm', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: postPayment(db, read(db, 'account.payment', r.id)) }) },
        {
          label: 'Reject',
          when: (r, db) => isPaidUnmatched(db, r) && Boolean(r.is_sent),
          run: (db, r) => ({ db: rejectPayment(db, read(db, 'account.payment', r.id)) }),
        },
        {
          label: 'Reset to Draft',
          when: (r, db) => r.state !== 'draft' && Boolean(db) && !resetToDraftError(db, r),
          run: (db, r) => ({ db: resetPaymentToDraft(db, read(db, 'account.payment', r.id)) }),
        },
        {
          label: 'Apply Credit',
          when: (r) => r.state === 'posted' && Number(r.unapplied) > 0,
          wizard: (db, r) => ({
            title: 'Apply Credit to Invoice',
            fields: [
              {
                name: 'invoice_id',
                type: 'many2one',
                relation: 'account.move',
                label: 'Invoice / Bill',
                required: true,
                domain: (m) => m.state === 'posted'
                  && isInvoice(m)
                  && (m.company_id ?? 1) === (r.company_id ?? 1)
                  && sameCommercialPartner(db, m.partner_id, r.partner_id)
                  && SETTLES[r.partner_type]?.[r.payment_type]?.includes(m.move_type)
                  && residual(m, db) > 0
                  && !['exception', 'no'].includes(shouldBePaid(db, m))
                  && (!r.partner_bank_id || !m.partner_bank_id || r.partner_bank_id === m.partner_bank_id),
              },
              { name: 'date', type: 'date', label: 'Application Date', default: today(), required: true },
            ],
          }),
          run: (db, r, values = {}) => {
            if (!values.invoice_id) throw new Error('Select an invoice to apply credit to');
            return { db: applyPaymentCredit(db, r.id, values.invoice_id, values.date) };
          },
        },
        { label: 'Reverse', when: (r) => r.state === 'posted' && Boolean(r.move_id), run: (db, r) => ({ db: reversePayment(db, read(db, 'account.payment', r.id)) }) },
        {
          label: 'Mark as Sent',
          when: (r, db) => isPaidUnmatched(db, r) && !r.is_sent && paymentMethodCode(db, r) === 'manual',
          run: (db, r) => ({ db: markAsSent(db, read(db, 'account.payment', r.id)) }),
        },
        {
          label: 'Unmark as Sent',
          when: (r, db) => isPaidUnmatched(db, r) && Boolean(r.is_sent) && paymentMethodCode(db, r) === 'manual',
          run: (db, r) => ({ db: unmarkAsSent(db, read(db, 'account.payment', r.id)) }),
        },
        {
          label: 'Print Check',
          when: (r, db) => {
            if (r.state !== 'posted' || r.payment_type !== 'outbound') return false;
            if (!db || !paymentPaysByCheck(db, r)) return false;
            const isVoided = isCheckNumberVoided(r);
            if (r.check_number != null && r.check_printed !== false && !isVoided) return false;
            const journal = r.journal_id ? read(db, 'account.journal', r.journal_id) : null;
            if (journal?.check_manual_sequencing && isVoided) {
              return false;
            }
            if (r.check_number != null && !isVoided) {
              return Boolean(journal?.check_manual_sequencing);
            }
            return true;
          },
          wizard: (db, r) => {
            const journalId = r?.journal_id;
            const journal = db && journalId ? read(db, 'account.journal', journalId) : null;
            if (journal?.check_manual_sequencing && r?.check_number != null) {
              return null;
            }
            const nextNum = db && journalId ? nextCheckNumber(db, journalId, r?.check_number || 0) : 1;
            return {
              title: 'Print Check',
              fields: [
                { name: 'next_check_number', type: 'integer', label: 'Next Check Number', default: nextNum, required: true },
              ],
            };
          },
          run: (db, r, values = {}) => {
            const requested = values?.next_check_number ?? values?.check_number ?? null;
            const nextDb = printCheck(db, r, requested);
            return { db: nextDb, go: `#/print/account.payment/${r.id}` };
          },
        },
        {
          label: 'Void Check',
          when: (r) => r.state === 'posted' && r.payment_type === 'outbound' && r.check_number != null
            && !isCheckNumberVoided(r),
          run: (db, r) => ({ db: voidCheck(db, r) }),
        },
        {
          label: 'Reprint Check',
          when: (r, db) => r.state === 'posted' && r.payment_type === 'outbound' && r.check_number != null && r.check_printed !== false
            && !isCheckNumberVoided(r)
            && !(db && r.journal_id && read(db, 'account.journal', r.journal_id)?.check_manual_sequencing),
          run: (db, r) => ({ db: reprintCheck(db, r), go: `#/print/account.payment/${r.id}` }),
        },
        {
          label: 'Reprint Check',
          when: (r, db) => r.state === 'posted' && r.payment_type === 'outbound' && r.check_number != null && r.check_printed !== false
            && !isCheckNumberVoided(r)
            && Boolean(db && r.journal_id && read(db, 'account.journal', r.journal_id)?.check_manual_sequencing),
          ask: [{ label: 'New Check Number', type: 'number' }],
          run: (db, r, answers) => ({ db: reprintCheck(db, r, answers?.[0] ?? null), go: `#/print/account.payment/${r.id}` }),
        },
        {
          label: 'Cancel',
          when: (r, db) => Boolean(r?.id) && (r.state === 'draft' || (isPaidUnmatched(db, r) && Boolean(r.is_sent))),
          run: (db, r) => ({ db: cancelPayment(db, read(db, 'account.payment', r.id)) }),
        },
      ],
      title: 'name',
      groups: (r, db) => [
        [
          'payment_type',
          ...(!r?.state || r?.state === 'draft' ? ['is_internal_transfer'] : (r?.is_internal_transfer ? [{ field: 'is_internal_transfer', readonly: true }] : [])),
          ...(r?.is_internal_transfer ? [] : [{ field: 'partner_id', label: r?.partner_type === 'supplier' ? 'Vendor' : 'Customer' }]),
          { label: 'Amount', fields: ['amount', 'currency_id'] },
          'withhold',
          'withholding_net_amount',
          'date',
          'memo',
        ],
        [
          { label: 'Journal', fields: ['journal_id', 'payment_method_line_id', ...(paymentPaysByCheck(db, r) || r?.check_number != null ? ['check_number'] : [])] },
          'iso20022_charge_bearer',
          ...(r?.is_internal_transfer ? ['destination_journal_id'] : [{ field: 'partner_bank_id', label: paymentBankLabel(r) }]),
        ],
        ...(r?.invoice_id || r?.state === 'draft' || Number(r?.unapplied) > 0
          ? [[...(r?.invoice_id || r?.state === 'draft' ? ['invoice_id'] : []), ...(Number(r?.unapplied) > 0 ? ['unapplied'] : [])]]
          : []),
      ],
      tabs: [
        {
          label: 'Withholding',
          when: (r) => Boolean(!r?.is_internal_transfer && (r?.withhold ?? 'payment') !== 'payment'),
          groups: [{ fields: ['withholding_line_ids'] }],
        },
      ],
      chatter: true,
    },
  },
};
