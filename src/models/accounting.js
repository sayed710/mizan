import { assetHasSourceMove, assetTaxSourceError, ledgerModelSettings, nonDeductibleBillLineTax } from './assetLedger.js';
import { cogsLineError, cogsLinesFor } from './angloSaxon.js';
import { reconcileSaleInterim } from './cogsReconcile.js';
import {
  accountCode,
  accountCodeMappings,
  accountCompanyIds,
  accountCoversCompanies,
  accountFieldPath,
  accountHierarchyDepth,
  accountInCompany,
  accountParentPath,
  accountPlaceholderCode,
  accountsShareCompanyWithHierarchy,
  activeDbCompanyId,
  codeForUniqueness,
  explicitAccountCode,
  hasNonEmptyCodeMap,
  isAccountDescendant,
  normalizeCodeByCompany,
  userCompaniesForMapping,
} from './account-company.js';
import { accountBudgetItems } from './financial-budget.js';
import { analyticAccountingEnabled } from './analytic-setting.js';
import { incrementPartnerRank, vendorWarnings } from './crm.js';
import { billLineOf, purchaseLineId } from './purchase-links.js';
import { withOrderSections } from './purchase-layout.js';
import { journalSequenceName, journalSequenceRegex } from './journal-sequence.js';
import { countryIdFor, countryReferenceError } from './country.js';
import { create, getActiveAudit, postNote, read, readStoredField, search, unlink, write, writeManyAtomic } from '../orm.js';
import { reversesFlow, toCustomer } from './return-chain.js';
import { AUDIT_ACCOUNT_STATUSES, accountAuditStatus } from './auditRules.js';
import { addDays, amounts, commercialPartnerId, companyRoundingMethod, invoiceTaxAmount, isFieldEdited, monthFilters, nextName, productLines, promptedAmount, sameCommercialPartner, shiftMonth, today, total, validDate, withTaxIds } from './common.js';
import { ACCOUNT_TYPES, CASH_DIFF_EXPENSE_TYPES, CASH_DIFF_INCOME_TYPES, CURRENCY_AMOUNT_SIGN_ERROR, accountBalance, accountCreateAssetMode, analyticEligibleAccount, badCurrencyAmountSign, badLineSign, defaultInvoiceCurrencyRate, exchangeJournal, fiscalYearDates, historicalOriginAccounts, retiredLineAccountError, installmentDueSummary, installmentSettlementState, invoiceConversionDate, invoiceCounterpartAccount, invoiceCurrencyRate, invoiceLineAccount, invoiceLineAccountResult, invoiceLineOriginalAccount, invoiceLines, isBalanced, isIncomeOrExpenseAccount, noEntryPaymentAllowed, noEntryPaymentsOf, pendingNoEntryPayments, isLiquidityJournal, isOnlineFeedJournal, isPaymentMatched, journalItemIdentity, journalItems, mapLineAccount, nextPrefixedAccountCode, outstandingAccount, paymentJournal, paymentName, postedBillLine, postEntry, reconciledJournalItems, resolveCompanyAccount, resolveDocumentJournal, reversalLine, STORNO_TAX_MISMATCH, stornoTaxMismatch, validStornoMove, valueOnlyCurrencyFields } from './ledger.js';
import { currentActor, employeeFor } from './authority.js';
import { accountCurrencyChangeError, accountDeleteGuard, accountingDateForPost, bankStatementAllocationForRow, bankStatementRewriteAllowed, bookedByBank, creditNotePairError, creditWarning, duplicateBillWarning, fxProvenanceError, hardBlockingLockDate, isCashRoundingLine, isDocumentNumberLine, isExchangeEntry, lockedSettlementInvariant, moveDate, moveDeleteGuard, moveGuard, moveInvariant, parseSequenceNumberFormat, recordLockDate, resequenceAllowed, rowPartialIds, taxUnitMemberTypeValidation } from './finance.js';
import { createDocumentPartialLinks, unreconcileLedgerItems } from './glReconcile.js';
import { applyPaymentCredit, groupPaymentRequirement, paymentDocumentGroups, paymentDocuments, paymentDocumentsNetAmount, postPayment, reconcileReversalLines, reconciliationReversalToken, registerPayments, reverseEntry, SETTLES, unreconcileInvoicePayment } from './pay.js';
import { conversionRate, rateAt, toCompany } from './currency.js';
import { bookedShareForPayment, eligibleCounterpart } from './bank.js';
import { cashRoundingApplies, cashRoundingError, configuredAccount, invoiceCashRoundingEnabled } from './configured-account.js';
import { inventoryClosingMoveError, stockClosingAccountError } from './inventory-closing-guard.js';
import { accountDefaultTaxIds, accountTax, cashBasisTransitionAccount, cashBasisGroups, postedCashBasis, computeLineTaxes, entryTaxRepartitionSide, expandTaxIdsWithGroup, fiscalPositionFor, isLegacyCashBasisRelease, isSectionOrNote, lineTaxIds, mapAccount, productTax, replaceTaxSnapshot, resolveLineTaxes, sameTaxIds, taxBaseTags, taxLabel, taxRepartitionSplits, taxRowsFactor, taxSnapshot, validateTaxCompany } from './taxes.js';
import { discountTaxComputation, dueDate, earlyDiscount, mixedDiscountFactor } from './terms.js';
import { downPaymentOvercommitted, refreshAdvanceDeductions, syncInvoicedQty } from './sale-invoicing.js';
import { saleCustomerWarnings } from './sales.js';
import { availableDistribution, checkMandatoryPlans, defaultDistributionForLine, distributionOfLine, findAnalyticDistribution, normalizeDistribution, postAnalytic, removeAnalytic, syncDeferredAnalyticDistribution } from './analyticplus.js';
import { billableLines, checkBillMatch, priceDifferenceLines, shouldBePaid } from './billcontrol.js';
import { allocateCents, companyCurrencyRecord, documentCurrency, documentMoney, findCompanyCurrencyRecord, formatCurrency, isCurrencyZero, roundCurrency, round as round2 } from '../money.js';
import { hasMultiCurrency } from './money.js';
import { settlementCompanyAllocations, settlementCompanyAmount } from './settlement.js';
import { analyzeJournalChains, secureEntries, secureMoveInvariant, secureHeadsGuard, postedBeforeSecuredChain, SECURED_ORDER_ERROR } from './hash_chain.js';
import { t } from '../i18n.js';
import { adjustInvoiceDeferralsForCreditNote, createInvoiceDeferrals, deferralLinksMove, deferredMoveGuard, isOpeningDeferralMove, isVerifiedBoardRecognitionDraft, registerDeferredPostMoveHook, registerDeferredSecureHook, reverseInvoiceDeferrals, revertInvoiceDeferralCreditAdjustment, syncDeferralOnMoveStateChange, validateInvoiceDeferralCredit } from './deferred.js';
import { isEligibleRecipientBank, resolveAndValidateRecipientBank } from './partnerbank.js';
import { exchangeAccount } from './exchange-account.js';
import { ASSET_DEPRECIATION_DEFAULTS, adjustAssetsForCreditNote, assetAccountGuard, assetProrataComputation, assetReferencesUnlinkedCompany, confirmAsset, createLedgerVariant, defaultProrataDate, syncMethodRateAndDuration } from './assets.js';
import { WITHHOLD_OPTIONS, buildWithholdingJournalItems, hasWithholdingTaxes, moveWithholdingDeducted, moveWithholdingNetResidual, moveWithholdingResidual, moveWithholdingTotal, onchangeWithholdingLine, prepareDefaultWithholdingLines, rescaleWithholdingLines, totalWithholdingLineAmount, withholdingLineFieldsSpec, withholdingTaxUseFor } from './withholding.js';
import { productProperty } from './productconfig-helpers.js';
import { companyModels, currentCompany, recipientBankCompanyError, visibleTo } from './company.js';
import { INVOICE_PDF_REPORTS } from './invoiceReports.js';
import { openActivitiesText } from './mail.js';
import {
  batchSendAlerts,
  batchSendSummary,
  defaultInvoiceMailTemplate,
  ensureInvoiceMailTemplates,
  invoicePdfAttachment,
  isSendableInvoice,
  moveTemplateContext,
  renderInvoiceMailTemplate,
  resolveMoveSelection,
  resolveStoredInvoiceDownloads,
  runSendMoves,
  sendMovesBatchWizard,
  sendMoveSingleWizard,
  sendMovesWizard,
  singleSendAlerts,
  templateAttachments,
} from './invoiceSend.js';
import { onlineAccountForJournal } from './onlineSync.js';
import { openingAmounts, openingCompanyId, setOpeningBalance } from './opening.js';
import { DEFAULT_SEPA_PAIN_VERSION, SEPA_PAIN_VERSIONS, isValidSepaPainVersion } from './sepa.js';
import { INVOICE_QR_OPTIONS, qrMethodAllowedForMoveType } from './qr.js';
import { downloadPintAeXml, isUaeCompany } from './pintAe.js';
import { canRefreshEta, canSubmitToEta, downloadEtaJson, etaResetPatch, isEgyptCompany, recordEtaAcceptance } from './etaEg.js';
import { canRefreshFlick, canSubmitToFlick, flickResetPatch } from './flickAe.js';
import { validateInvoicePdfFile, validateVendorBillSourceFile } from './vendorBillMail.js';
import { isAccountingManager } from './lockexception.js';
import {
  computeJournalMethodLines,
  defaultJournalLinesForForm,
  defaultNewJournalMethodLine,
  defaultPaymentMethodLineId,
  isMethodLineJournal,
  journalMethodLineGuard,
  journalMethodLines,
  partnerPaymentMethodDefaults,
  paymentMethodLineError,
  METHOD_LINE_FIELDS,
  methodLineAccountDomain,
  methodLineOnchange,
  protectMethodLineDelete,
  syncJournalMethodLines,
  unlinkJournalMethodLines,
} from './paymentmethod.js';

export const invoicePdfRewriteToken = Symbol('invoice pdf issuance');

export {
  invoiceTaxAmount,
  isLegacyCashBasisRelease,
  total,
  applyPaymentCredit,
  computeEntryTaxLines,
  refreshDraftEntryTaxes,
  ensureInvoiceMailTemplates,
  defaultInvoiceMailTemplate,
  renderInvoiceMailTemplate,
  moveTemplateContext,
  invoicePdfAttachment,
  templateAttachments,
  singleSendAlerts,
  batchSendAlerts,
  batchSendSummary,
  sendMoveSingleWizard,
  sendMovesBatchWizard,
  sendMovesWizard,
  runSendMoves,
};

/** Document MIME types accepted by the AI bill digitizer (/api/integrations/digitize). */
export const BILL_DIGITIZE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']);

/** Move-type selection options and display label map for account.move. */
const MOVE_TYPE_OPTIONS = [
  ['out_invoice', 'Customer Invoice'],
  ['out_refund', 'Credit Note'],
  ['in_invoice', 'Vendor Bill'],
  ['in_refund', 'Vendor Refund'],
  ['out_receipt', 'Sales Receipt'],
  ['in_receipt', 'Purchase Receipt'],
  ['entry', 'Journal Entry'],
];
const MOVE_TYPE_LABELS = Object.fromEntries(MOVE_TYPE_OPTIONS);

/** Display label of the single origin move when an automatic entry links to exactly one origin. */
function adjustingEntryOriginLabel(r, db) {
  const ids = r?.automatic_entry_source_move_ids;
  if (!db || !Array.isArray(ids) || ids.length !== 1) return '';
  const moveType = readStoredField(db, 'account.move', ids[0], 'move_type');
  if (!moveType) return '';
  const journalId = readStoredField(db, 'account.move', ids[0], 'journal_id');
  return moveDocumentBaseTitle({ move_type: moveType, journal_id: journalId }, db);
}

/** Base document title for an account.move, accounting for self-billing purchase journals. */
export function moveDocumentBaseTitle(move, db = null) {
  if (!move) return '';
  const journal = db && move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  if (journal?.is_self_billing) {
    if (move.move_type === 'in_invoice') return 'Self Billing';
    if (move.move_type === 'in_refund') return 'Self Billing Credit Note';
  }
  return MOVE_TYPE_LABELS[move.move_type] ?? 'Customer Invoice';
}

/** Full print/PDF title prefix (including Draft/Cancelled state) for an account.move. */
export function moveDocumentTitle(move, db = null) {
  if (!move) return '';
  const journal = db && move.journal_id ? read(db, 'account.journal', move.journal_id) : null;
  if (journal?.is_self_billing && ['in_invoice', 'in_refund'].includes(move.move_type)) {
    if (move.state === 'draft') {
      return move.move_type === 'in_refund' ? 'Draft Self Billing Credit Note' : 'Draft Self Billing';
    }
    if (move.state === 'cancel') {
      return move.move_type === 'in_refund' ? 'Cancelled Self Billing Credit Note' : 'Cancelled Self Billing';
    }
    return moveDocumentBaseTitle(move, db);
  }
  const stateTitles = {
    draft: { out_invoice: 'Draft Invoice', out_refund: 'Draft Credit Note', in_invoice: 'Draft Bill', in_refund: 'Draft Refund' },
    cancel: { out_invoice: 'Cancelled Invoice', out_refund: 'Cancelled Credit Note', in_invoice: 'Cancelled Bill', in_refund: 'Cancelled Refund' },
  };
  return stateTitles[move.state]?.[move.move_type] ?? moveDocumentBaseTitle(move, db);
}

/** Expected journal type for an invoice/bill/refund move_type, or null for miscellaneous entries. */
export function expectedMoveJournalType(moveType) {
  if (['in_invoice', 'in_refund'].includes(moveType)) return 'purchase';
  if (['out_invoice', 'out_refund'].includes(moveType)) return 'sale';
  return null;
}

/** Validate that `move.journal_id` exists, matches `move.company_id` and `move.move_type`, and (when newly set or required) is active. */
export function moveJournalError(db, move, before = null, { requireActive = false, companyMessage = 'Journal belongs to another company' } = {}) {
  if (!move?.journal_id) return null;
  const journal = read(db, 'account.journal', move.journal_id);
  if (!journal) return 'Selected journal does not exist';
  const companyId = move.company_id ?? 1;
  if (journal.company_id && journal.company_id !== companyId) return companyMessage;
  const expectedType = expectedMoveJournalType(move.move_type ?? 'out_invoice');
  if (expectedType && journal.type !== expectedType) return `Journal must be of type ${expectedType}`;
  if ((requireActive || !before || before.journal_id !== move.journal_id) && journal.active === false) {
    return 'Select an active journal for this company and document type';
  }
  return null;
}

function invoiceQrCompanyDefault(db, move, previous, context = {}) {
  if (!['out_invoice', 'out_refund'].includes(move?.move_type)) return {};
  if (isFieldEdited('qr_code_method', context)) return {};
  const company = read(db, 'res.company', move.company_id);
  const oldCompany = previous?.company_id ? read(db, 'res.company', previous.company_id) : null;
  const oldDefault = oldCompany?.invoice_qr && qrMethodAllowedForMoveType(oldCompany.invoice_qr, previous?.move_type ?? move.move_type)
    ? oldCompany.invoice_qr
    : null;
  const matchesOldDefault = move.qr_code_method === undefined || (previous && oldDefault === (move.qr_code_method ?? null));
  if (!matchesOldDefault) return {};
  if (company?.invoice_qr && qrMethodAllowedForMoveType(company.invoice_qr, move.move_type)) {
    return { qr_code_method: company.invoice_qr };
  }
  if (previous && (oldDefault || move.qr_code_method)) {
    return { qr_code_method: null };
  }
  return {};
}

function companyPurchaseReceiptFiscalPositionId(db, company) {
  const fp = company?.account_purchase_receipt_fiscal_position_id
    ? read(db, 'account.fiscal.position', company.account_purchase_receipt_fiscal_position_id)
    : null;
  return fp && fp.active !== false && (!fp.company_id || fp.company_id === company?.id) ? fp.id : null;
}

function defaultMoveFiscalPositionId(db, move) {
  const companyId = move?.company_id ?? 1;
  if (move?.move_type === 'in_receipt') {
    const receiptFpId = companyPurchaseReceiptFiscalPositionId(db, read(db, 'res.company', companyId));
    if (receiptFpId != null) return receiptFpId;
  }
  return fiscalPositionFor(db, move?.partner_id, companyId);
}

function invoiceCompanyDefaults(db, move, previous, context = {}) {
  const company = read(db, 'res.company', move.company_id);
  const oldCompany = previous?.company_id ? read(db, 'res.company', previous.company_id) : null;
  const termsEligible = ['out_invoice', 'out_refund'].includes(move.move_type);
  const result = {};

  const isEdited = (field) => isFieldEdited(field, context);

  const oldTerms = oldCompany?.use_invoice_terms ? (oldCompany.invoice_terms ?? '') : null;
  const termsUntouched = context?.editedFields ? !isEdited('narration') : (move.narration === undefined || (previous && oldTerms !== null && move.narration === oldTerms));

  if (termsEligible && termsUntouched) {
    if (company?.use_invoice_terms) result.narration = company.invoice_terms ?? '';
    else if (previous) result.narration = '';
  }

  const companyIncoterm = company?.incoterm_id ? read(db, 'account.incoterm', company.incoterm_id) : null;
  const companyIncotermId = companyIncoterm && companyIncoterm.active !== false ? companyIncoterm.id : null;
  const incotermUntouched = context?.editedFields ? !isEdited('incoterm_id') : (move.incoterm_id === undefined || (previous && oldCompany?.incoterm_id != null && move.incoterm_id === oldCompany.incoterm_id));

  if (move.move_type === 'out_invoice' && incotermUntouched) {
    if (companyIncotermId != null) result.incoterm_id = companyIncotermId;
    else if (previous) result.incoterm_id = null;
  }

  const receiptFpId = companyPurchaseReceiptFiscalPositionId(db, company);
  const oldReceiptFpId = oldCompany ? companyPurchaseReceiptFiscalPositionId(db, oldCompany) : null;
  const fpUntouched = context?.editedFields ? !isEdited('fiscal_position_id') : (move.fiscal_position_id === undefined || (previous && oldReceiptFpId != null && move.fiscal_position_id === oldReceiptFpId));
  if (move.move_type === 'in_receipt' && fpUntouched) {
    if (receiptFpId != null) result.fiscal_position_id = receiptFpId;
    else if (previous && move.fiscal_position_id === oldReceiptFpId) {
      result.fiscal_position_id = fiscalPositionFor(db, move.partner_id, move.company_id ?? 1);
    }
  }
  return {
    ...result,
    ...invoiceQrCompanyDefault(db, move, previous, context),
  };
}
export const includeInitialBalance = (account) => !['income', 'income_other', 'expense', 'expense_depreciation', 'expense_direct_cost', 'expense_other', 'off_balance'].includes(account?.account_type);
const canBeNonTrade = (account) => ['asset_receivable', 'liability_payable'].includes(account?.account_type);

function accountTypeGuard(db, before, after) {
  if (before && before.account_type !== after.account_type
    && (db.records['account.move'] ?? []).some((move) => move.state === 'posted'
      && (move.line_ids ?? []).some((line) => line.account_id === before.id))) {
    return 'An account type cannot change after journal items have been posted to it';
  }
  return null;
}

export { accountCompanyIds, accountInCompany };

function sameCompanyList(a, b) {
  return a.length === b.length && a.every((id, idx) => id === b[idx]);
}

function accountCodeGuard(db, before, after) {
  if (after.code && /[^A-Za-z0-9.-]/.test(after.code)) {
    return `The account code can only contain alphanumeric characters, dots, and dashes. (account code: ${after.code})`;
  }
  if (after.code_by_company != null) {
    if (typeof after.code_by_company !== 'object' || Array.isArray(after.code_by_company)) {
      return 'Invalid per-company account code mapping';
    }
    const companies = db.records['res.company'] ?? [];
    for (const [k, v] of Object.entries(after.code_by_company)) {
      const cid = Number(k);
      if (!Number.isSafeInteger(cid) || cid < 1) return 'Select an existing company';
      const unchangedFromBefore = before?.code_by_company && before.code_by_company[k] === v;
      if (!unchangedFromBefore && companies.length && !companies.some((c) => c.id === cid)) return 'Select an existing company';
      if (v != null && typeof v !== 'string') return 'Invalid account code';
      if (v && /[^A-Za-z0-9.-]/.test(v)) {
        return `The account code can only contain alphanumeric characters, dots, and dashes. (account code: ${v})`;
      }
    }
  }
  const beforeIds = accountCompanyIds(before);
  const afterIds = accountCompanyIds(after);
  const codeMapChanged = JSON.stringify(before?.code_by_company ?? {}) !== JSON.stringify(after?.code_by_company ?? {});
  const codeOrCompanyChanged = !before || before.code !== after.code || !sameCompanyList(beforeIds, afterIds) || codeMapChanged;
  if (!codeOrCompanyChanged) return null;
  const afterMapIds = Object.keys(after.code_by_company ?? {}).map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1);
  const hasMapA = hasNonEmptyCodeMap(after);
  const duplicates = new Set();
  for (const account of db.records['account.account'] ?? []) {
    if (account.id === after.id) continue;
    const otherIds = accountCompanyIds(account);
    const otherMapIds = Object.keys(account.code_by_company ?? {}).map(Number).filter((n) => Number.isSafeInteger(n) && n >= 1);
    const hasMapB = hasNonEmptyCodeMap(account);
    if (afterIds.length === 0 && otherIds.length === 0) {
      if ((!hasMapA || !hasMapB) && after.code && account.code === after.code) duplicates.add(after.code);
      for (const cid of new Set([...afterMapIds, ...otherMapIds])) {
        const codeA = codeForUniqueness(db, after, cid);
        if (!codeA) continue;
        const codeB = codeForUniqueness(db, account, cid);
        if (codeB && codeA === codeB) duplicates.add(codeA);
      }
      continue;
    }
    const checkIdsA = afterIds.length > 0 ? afterIds : afterMapIds;
    const checkIdsB = otherIds.length > 0 ? otherIds : otherMapIds;
    if (checkIdsA.length > 0 && checkIdsB.length > 0) {
      for (const cidA of checkIdsA) {
        if (!checkIdsB.includes(cidA)) continue;
        const codeA = codeForUniqueness(db, after, cidA);
        if (!codeA) continue;
        const codeB = codeForUniqueness(db, account, cidA);
        if (codeB && codeA === codeB) duplicates.add(codeA);
      }
    }
  }
  if (duplicates.size > 0) {
    return `Account codes must be unique. You can't create accounts with these duplicate codes: ${[...duplicates].join(', ')}`;
  }
  return null;
}

const accountLineCounts = (lines = []) => {
  const counts = new Map();
  for (const line of lines) {
    if (!line?.account_id || isSectionOrNote(line)) continue;
    counts.set(line.account_id, (counts.get(line.account_id) ?? 0) + 1);
  }
  return counts;
};

function archivedLineAccountGuard(db, before, after, ctx = {}) {
  const allowedArchived = ctx?.archivedOriginIds?.length
    ? historicalOriginAccounts(db, ctx.archivedOriginIds, { includeCashBasisTargets: Boolean(ctx.includeCashBasisTargets) })
    : null;
  const isAllowedArchived = (accId) => Boolean(allowedArchived?.has(accId));
  const newlySelectedError = (accId) => (isAllowedArchived(accId) ? null : retiredLineAccountError(read(db, 'account.account', accId)));
  const invCounts = accountLineCounts(before?.invoice_line_ids);
  for (const [accId, count] of accountLineCounts(after.invoice_line_ids)) {
    const err = count > (invCounts.get(accId) ?? 0) ? newlySelectedError(accId) : null;
    if (err) return err;
  }
  // Posting a draft invoice materializes its journal items from invoice_line_ids.
  const postingDraftInvoice = isInvoice(after) && before?.state === 'draft' && after.state === 'posted';
  const beforeLineCounts = accountLineCounts(before?.line_ids);
  for (const [accId, count] of accountLineCounts(after.line_ids)) {
    const allowed = postingDraftInvoice ? Math.max(beforeLineCounts.get(accId) ?? 0, invCounts.get(accId) ?? 0) : (beforeLineCounts.get(accId) ?? 0);
    const err = count > allowed ? newlySelectedError(accId) : null;
    if (err) return err;
  }
  return null;
}

/**
 * Odoo gives sale and purchase journals their own credit note sequence ("R" + the invoice prefix);
 * any journal given a distinct refund prefix uses it too.
 */
function derivedRefundSequence(j) {
  const own = ['sale', 'purchase'].includes(j.type) && j.invoice_sequence_prefix && !j.refund_sequence_prefix;
  if (own) return { refund_sequence: true, refund_sequence_prefix: `R${j.invoice_sequence_prefix}`, refund_sequence_next_number: j.refund_sequence_next_number ?? 1 };
  return j.refund_sequence_prefix && j.refund_sequence_prefix !== j.invoice_sequence_prefix ? { refund_sequence: true } : {};
}

function journalSequenceGuard(db, before, after) {
  const useRefund = Boolean(after.refund_sequence);
  const sequences = [
    ['invoice_sequence_prefix', 'invoice_sequence_next_number'],
    ...(useRefund ? [['refund_sequence_prefix', 'refund_sequence_next_number']] : []),
  ];
  const allPrefixes = sequences.map(([prefixField]) => after[prefixField]);
  if (allPrefixes.some((prefix) => prefix != null && (!String(prefix).trim() || String(prefix).trim() !== prefix))) {
    return 'Invoice sequence prefixes cannot be empty or start or end with spaces';
  }
  const prefixes = allPrefixes.filter((prefix) => prefix != null && String(prefix).trim() !== '');
  for (const [prefixField, numberField] of sequences) {
    const prefix = after[prefixField];
    const nextNumber = after[numberField];
    if (nextNumber != null && (!Number.isSafeInteger(Number(nextNumber)) || Number(nextNumber) < 1)) {
      return 'Journal sequence next numbers must be positive integers';
    }
    if (nextNumber != null && (!prefix || !String(prefix).trim())) {
      return 'Configure a sequence prefix before its next number';
    }
    if (before?.[numberField] != null && nextNumber != null && Number(nextNumber) < Number(before[numberField])) {
      return 'Journal sequence next numbers cannot move backwards';
    }
    const sequenceUsed = before && (db.records['account.move'] ?? []).some((move) => move.state === 'posted'
      && move.journal_id === before.id && move.move_type != null && move.move_type !== 'entry'
      && (prefixField === 'refund_sequence_prefix') === (isRefund(move) && Boolean(before.refund_sequence)));
    if (sequenceUsed && before[prefixField] !== prefix) {
      return 'A journal sequence prefix cannot change after a document is posted in that sequence';
    }
    // Self-billing journals number by scanning, so they carry no counter to freeze: nothing is frozen
    // before one is configured either, and setting one later is setup rather than a backward move.
    if (sequenceUsed && before?.[numberField] != null && (nextNumber == null || Number(nextNumber) < Number(before[numberField]))) {
      return 'A used journal sequence next number cannot be removed or moved backwards';
    }
  }
  if (new Set(prefixes).size !== prefixes.length) return 'Invoice and refund sequence prefixes must be different';
  const configured = new Set(prefixes);
  const duplicates = (db.records['account.journal'] ?? []).some((journal) => journal.id !== after.id
    && (!journal.company_id || !after.company_id || journal.company_id === after.company_id)
    && [journal.invoice_sequence_prefix, ...(journal.refund_sequence ? [journal.refund_sequence_prefix] : [])].some((prefix) => configured.has(prefix)));
  return duplicates ? 'Each journal sequence prefix must be unique' : null;
}

/** Starting sequence for a self-billing journal move ("<CODE><partnerId5>/<YYYY>/<MM>/0000", prefixed with "R" for dedicated refund sequences). */
export function selfBillingStartingSequence(db, journal, move) {
  if (!journal?.code?.trim()) {
    throw new Error('Set a short code on the journal');
  }
  const partnerId = move?.partner_id;
  const commPartnerId = partnerId ? (db ? commercialPartnerId(db, partnerId) : partnerId) : null;
  if (!commPartnerId) {
    throw new Error('A partner is required to compute the sequence number on a self-billing journal');
  }
  const seqDate = move.date ?? move.invoice_date ?? today();
  const year = seqDate.slice(0, 4);
  const month = seqDate.slice(5, 7);
  const refund = isRefund(move) && Boolean(journal.refund_sequence);
  const partnerPart = String(commPartnerId).padStart(5, '0');
  return `${refund ? 'R' : ''}${journal.code}${partnerPart}/${year}/${month}/0000`;
}

/** Compute the next sequence name on a self-billing journal, isolated per commercial partner and month. */
export function selfBillingSequenceName(db, journal, move) {
  const starting = selfBillingStartingSequence(db, journal, move);
  const basePrefix = starting.slice(0, -4);
  const seqDate = move.date ?? move.invoice_date ?? today();
  const commPartnerId = db ? commercialPartnerId(db, move.partner_id) : move.partner_id;
  const refund = isRefund(move) && Boolean(journal.refund_sequence);
  const companyId = move.company_id ?? 1;
  const matchesBucket = (candidate) => (
    candidate.id !== move.id
    && candidate.journal_id === journal.id
    && (candidate.company_id ?? 1) === companyId
    && (isInvoice(move) ? isInvoice(candidate) && (isRefund(candidate) && Boolean(journal.refund_sequence)) === refund : candidate.move_type === 'entry')
    && (db ? sameCommercialPartner(db, candidate.partner_id, commPartnerId) : candidate.partner_id === commPartnerId)
  );
  if (journal.sequence_override_regex && db) {
    const regex = journalSequenceRegex(journal.sequence_override_regex);
    const hasYear = regex.source.includes('(?<year>');
    const hasMonth = regex.source.includes('(?<month>');
    const partnerPrefix = basePrefix.slice(0, -8);
    const year = seqDate.slice(0, 4);
    const month = seqDate.slice(5, 7);
    const buildFallback = (yearDigits) => `${partnerPrefix}${[
      ...(hasYear ? [yearDigits] : []),
      ...(hasMonth ? [month] : []),
      '0001',
    ].join('/')}`;
    let fallback = buildFallback(year);
    if (!regex.test(fallback) && hasYear) {
      const shortFallback = buildFallback(year.slice(-2));
      if (regex.test(shortFallback)) fallback = shortFallback;
    }
    return journalSequenceName(db, journal, seqDate, fallback, matchesBucket, { companyId, excludeId: move.id });
  }
  const moves = db?.records?.['account.move'] ?? [];
  const existingNames = new Set(
    moves
      .filter((m) => m.id !== move.id && (m.company_id ?? 1) === companyId && m.name && m.name !== '/')
      .map((m) => m.name),
  );
  let maxSeq = 0;
  for (const candidate of moves) {
    if (!candidate.name || candidate.name === '/' || !matchesBucket(candidate)) continue;
    if (!candidate.name.startsWith(basePrefix)) continue;
    const suffix = candidate.name.slice(basePrefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    const seqNum = Number(suffix);
    if (Number.isSafeInteger(seqNum) && seqNum > maxSeq) maxSeq = seqNum;
  }
  let nextSeq = maxSeq + 1;
  let result = `${basePrefix}${String(nextSeq).padStart(4, '0')}`;
  while (existingNames.has(result)) {
    nextSeq += 1;
    result = `${basePrefix}${String(nextSeq).padStart(4, '0')}`;
  }
  return result;
}

/** Extract the commercial partner id encoded in a self-billing move name, falling back to the move partner. */
function selfBillingIssuedPartnerId(db, journal, move) {
  const name = move?.name;
  const beforePartner = commercialPartnerId(db, move?.partner_id);
  if (name && name !== '/') {
    const headMatch = /^(.*?)\/(?:\d{4}\/(?:\d{2}\/)?)?\d+$/.exec(name);
    const slashIdx = name.indexOf('/');
    const head = headMatch ? headMatch[1] : (slashIdx > 0 ? name.slice(0, slashIdx) : '');
    const beforePad = beforePartner ? String(beforePartner).padStart(5, '0') : null;
    // If the move's current commercial partner still matches the trailing partner digits in the issued name,
    // trust that partner regardless of later journal code edits (e.g. SB -> SB1).
    if (beforePad && head.length > beforePad.length && head.endsWith(beforePad)) {
      return beforePartner;
    }
    if (journal?.code) {
      const refund = isRefund(move) && Boolean(journal.refund_sequence);
      const prefixes = refund
        ? [`R${journal.code}`, journal.code]
        : (isRefund(move) ? [journal.code, `R${journal.code}`] : [journal.code]);
      for (const prefix of prefixes) {
        if (!name.startsWith(prefix)) continue;
        const match = /^(\d{5,})\//.exec(name.slice(prefix.length));
        if (match) {
          const id = Number(match[1]);
          if (Number.isSafeInteger(id) && id > 0) return id;
        }
      }
    }
  }
  return beforePartner;
}

/** Resolve the sequence prefix and next number field to use for posting an invoice or credit note. */
export function journalInvoiceSequence(journal, move, db = null) {
  if (journal?.is_self_billing) {
    return {
      name: selfBillingSequenceName(db, journal, move),
      numberField: null,
      nextNumber: null,
    };
  }
  const refund = isRefund(move) && Boolean(journal.refund_sequence);
  const prefixField = refund ? 'refund_sequence_prefix' : 'invoice_sequence_prefix';
  const numberField = refund ? 'refund_sequence_next_number' : 'invoice_sequence_next_number';
  const prefix = journal[prefixField];
  const nextNumber = Number(journal[numberField]);
  if (!prefix || !String(prefix).trim()) {
    throw new Error(`Configure the ${refund ? 'refund' : 'invoice'} sequence prefix on the selected journal`);
  }
  if (!Number.isSafeInteger(nextNumber) || nextNumber < 1) {
    throw new Error(`Configure a positive next ${refund ? 'refund' : 'invoice'} sequence number on the selected journal`);
  }
  const seqDate = move.date ?? move.invoice_date ?? today();
  const year = seqDate.slice(0, 4);
  return {
    name: db ? journalSequenceName(db, journal, seqDate, `${prefix}${year}/${String(nextNumber).padStart(5, '0')}`, (candidate) => isInvoice(candidate) && (isRefund(candidate) && Boolean(journal.refund_sequence)) === refund) : `${prefix}${year}/${String(nextNumber).padStart(5, '0')}`,
    numberField,
    nextNumber,
  };
}

/** Compute MOD 97-10 check digits per ISO 11649 for an alphanumeric reference. */
function iso11649CheckDigits(alnum) {
  const rearranged = `${alnum}RF00`;
  let rem = 0;
  for (const ch of rearranged) {
    const digits = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
  }
  return String(98 - rem).padStart(2, '0');
}

/** Compute invoice payment_reference on posting according to journal communication settings. */
export function computePaymentReference(db, move, journal, moveName) {
  if (!journal || journal.type !== 'sale') return null;
  const refType = journal.invoice_reference_type ?? 'invoice';
  if (refType === 'none') return null;
  const model = journal.invoice_reference_model ?? 'odoo';
  const partner = refType === 'partner' ? read(db, 'res.partner', move.partner_id) : null;
  const rawBase = refType === 'partner'
    ? ((partner?.ref && String(partner.ref).trim()) || String(partner?.id ?? move.partner_id ?? ''))
    : String(moveName ?? move.name ?? '');
  if (!rawBase) return null;
  if (model === 'number') {
    const digits = rawBase.replace(/\D/g, '');
    return digits || rawBase;
  }
  if (model === 'euro') {
    const alnum = rawBase.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    return alnum ? `RF${iso11649CheckDigits(alnum)}${alnum}` : null;
  }
  return rawBase;
}

const exchangeLines = (db, companyId, difference) => {
  if (!difference) return [];
  const account = exchangeAccount(db, companyId, difference);
  return difference > 0
    ? [{ account, credit: difference }]
    : [{ account, debit: -difference }];
};

export const isInvoice = (r) => Boolean(r && r.move_type !== 'entry');
/** Whether a move is a customer credit note or vendor refund. */
export const isRefund = (r) => ['out_refund', 'in_refund'].includes(r?.move_type);
export const isPurchase = (r) => ['in_invoice', 'in_refund'].includes(r?.move_type);
/** Money comes in for customer invoices and vendor refunds, goes out for bills and credit notes. */
export const isInbound = (r) => ['out_invoice', 'in_refund'].includes(r?.move_type);
/** Whether an invoice/bill uses a currency different from its company currency. */
const isForeignCurrencyInvoice = (r, db) => {
  if (!r || !isInvoice(r) || !r.currency_id) return false;
  const companyId = r.company_id ?? db?.settings?.current_company_id ?? 1;
  const ownId = findCompanyCurrencyRecord(db, companyId)?.id;
  return Boolean(ownId && r.currency_id !== ownId);
};
/** Latest completed delivery date among outgoing/dropship pickings linked to `saleId`. */
function saleOrderDeliveryDate(db, saleId) {
  if (!db || !saleId) return null;
  const dates = (db.records?.['stock.picking'] ?? [])
    .filter((p) => p.sale_id === saleId && p.state === 'done' && (toCustomer(db, p) || (p.picking_type === 'dropship' && !reversesFlow(db, p))))
    .map((p) => (typeof p.date_done === 'string' && /^\d{4}-\d{2}-\d{2}/.test(p.date_done) ? p.date_done.slice(0, 10) : null))
    .filter(validDate);
  return dates.length ? dates.sort().at(-1) : null;
}
const recipientBankDomain = (b, r, db) => {
  if (b.active === false) return false;
  const companyId = r?.company_id ?? db?.settings?.current_company_id ?? 1;
  if (b.company_id && b.company_id !== companyId) return false;
  if (isInbound(r)) {
    const companyPartnerId = db ? read(db, 'res.company', companyId)?.partner_id : null;
    return Boolean(b.partner_id && companyPartnerId && b.partner_id === companyPartnerId);
  }
  return !b.partner_id || (db ? sameCommercialPartner(db, b.partner_id, r?.partner_id) : b.partner_id === r?.partner_id);
};
export const residual = (r, db) => {
  if (!isInvoice(r)) return 0;
  let curr;
  try {
    curr = documentCurrency(db, r);
  } catch (err) {
    if (/configure.*currency/i.test(err?.message)) return null;
    throw err;
  }
  return db ? Math.max(0, roundCurrency(total(r, db) - (Number(r.amount_paid) || 0), curr)) : (r.amount_residual ?? round2(total(r) - (Number(r.amount_paid) || 0)));
};
/** Payment status (`paid`, `partial`, `not_paid`, or `unavailable`) of an invoice or bill. */
export const paymentState = (r, db) => {
  if (r.state !== 'posted' || !isInvoice(r)) return 'not_paid';
  const res = residual(r, db);
  // Without a resolvable currency the open amount is unknown; say so rather than guess paid or partial.
  if (res == null) return 'unavailable';
  if (res === 0) return 'paid';
  // Odoo 20: payments that booked no entry wait for the bank match; the amount due stays until then.
  if (db && pendingNoEntryPayments(db, r).length) return 'in_payment';
  return (Number(r.amount_paid) || 0) > 0 ? 'partial' : 'not_paid';
};

/** Resolve the signed-in user's linked employee id from hr.employee.user_login, or null when unlinked. */
const currentUserId = (db) => (db ? employeeFor(db, currentActor()?.login)?.id ?? null : null);

const postingSigner = (db, move, ctx) => {
  if (typeof ctx?.login !== 'string' || !ctx.login.trim()) return null;
  const companyId = move.company_id ?? 1;
  const eligible = (employee) => employee && (employee.company_id ?? 1) === companyId && visibleTo(ctx?.companies, 'hr.employee', employee, db);
  const salesperson = (db.records['hr.employee'] ?? []).find((employee) => employee.id === move.invoice_user_id);
  if (eligible(salesperson) && (salesperson.user_login && salesperson.user_login === ctx?.login || (ctx?.isAdmin === true && isAccountingManager(ctx)))) return salesperson.id;
  const employee = employeeFor(db, ctx?.login);
  return eligible(employee) ? employee.id : null;
};

/** Compute the unsigned untaxed subtotal in the document's own currency, or null if unconfigured. */
const untaxedAmount = (r, db) => {
  let curr;
  try {
    curr = documentCurrency(db, r);
  } catch (err) {
    if (/configure.*currency/i.test(err?.message)) return null;
    throw err;
  }
  const side = ['out_refund', 'in_refund'].includes(r.move_type) ? 'refund' : 'invoice';
  return amounts(r.invoice_line_ids, curr, { roundingMethod: companyRoundingMethod(db, r?.company_id), side }).untaxed;
};

/** Sign a document-currency amount with the same inbound/outbound convention as signedCompanyTotal, avoiding -0. */
const signedDocumentAmount = (r, value) => {
  if (value == null) return null;
  if (value === 0) return 0;
  if (!r || r.move_type === 'entry' || !r.move_type) return value;
  return (isInbound(r) ? 1 : -1) * value;
};

const moveByIdCache = new WeakMap();
const paymentByMoveCache = new WeakMap();

/** Build and cache a Map over an immutable records array once per array instance. */
const recordIndex = (cache, records, keyOf) => {
  if (!records?.length) return null;
  let index = cache.get(records);
  if (!index) {
    index = new Map();
    for (const rec of records) {
      const key = keyOf(rec);
      if (key != null) index.set(key, rec);
    }
    cache.set(records, index);
  }
  return index;
};

/**
 * Compute Odoo 20 `status_in_payment` for an invoice, credit note, bill, or refund:
 * distinguishes `reversed` (settled solely by reversing credit notes), `in_payment` (settled via an outstanding
 * payment not yet matched to a bank statement), `blocked` (three-way matching exception), and `cancel`/`draft`.
 */
export const statusInPayment = (r, db) => {
  if (r.state === 'draft') return 'draft';
  if (r.state === 'cancel') return 'cancel';
  if (!isInvoice(r)) return r.state ?? 'draft';
  const payState = paymentState(r, db);
  if (payState === 'unavailable') return 'unavailable';
  if (payState === 'paid') {
    const active = (r.payments ?? []).filter((p) => !p.reversed);
    if (db && active.length) {
      const moveById = recordIndex(moveByIdCache, db.records?.['account.move'], (m) => m.id);
      const paymentByMove = recordIndex(paymentByMoveCache, db.records?.['account.payment'], (p) => p.move_id || null);
      const allReversals = active.every((p) => {
        const m = moveById?.get(p.move_id);
        return m && isRefund(m) && m.reversed_entry_id === r.id;
      });
      if (allReversals) return 'reversed';
      const hasOutstanding = active.some((p) => {
        const payment = paymentByMove?.get(p.payment_move_id ?? p.move_id);
        return payment && payment.state === 'posted' && payment.outstanding_account_id && !isPaymentMatched(db, payment);
      });
      if (hasOutstanding) return 'in_payment';
    }
    return 'paid';
  }
  if (db && ['exception', 'no'].includes(shouldBePaid(db, r))) return 'blocked';
  return payState;
};

/** Ids of the entries that settle invoices (payments, early-payment discounts, and reconciliation exchange entries). */
export const settlingEntries = (db) => {
  const moves = db.records['account.move'] ?? [];
  const partials = db.records['account.partial.reconcile'] ?? [];
  const fromPayments = moves.flatMap((m) => (m.payments ?? []).flatMap((p) => [p.move_id, p.payment_fx_move_id]));
  const fromGl = partials.filter((g) => g && g.active !== false && !g.reversed).flatMap((g) => [g.debit_move_id, g.credit_move_id, g.exchange_move_id]);
  const fromFx = moves.filter((m) => m.move_type === 'entry' && m.fx_payment_move_id && m.fx_invoice_id).map((m) => m.id);
  return new Set([...fromPayments, ...fromGl, ...fromFx].filter(Boolean));
};

/**
 * The paid amount is the sum of the recorded payments and never above the total; a paid invoice and the
 * entries that pay it stay posted, so the books and the payment status cannot drift apart.
 */
export function paymentGuard(db, before, after, ctx) {
  const cogsError = cogsLineError(db, before, after, ctx?.originalDb);
  if (cogsError) return cogsError;
  const assetTaxError = assetTaxSourceError(db, before, after);
  if (assetTaxError) return assetTaxError;
  const docRound = (n) => roundCurrency(n, documentCurrency(db, after));
  if (!before && (after.fx_payment_move_id || after.fx_invoice_id)) return ctx ? fxProvenanceError(db, after) : 'Exchange provenance cannot be supplied on creation';
  if (after.correction_of_id && after.state !== 'cancel') {
    const note = read(db, 'account.move', after.correction_of_id);
    if (!note || note.state !== 'posted' || !isRefund(note) || after.move_type !== (note.move_type === 'out_refund' ? 'out_invoice' : 'in_invoice')
      || after.partner_id !== note.partner_id || after.company_id !== note.company_id || (after.currency_id ?? null) !== (note.currency_id ?? null)) return 'A correction must match its posted credit note';
    if ((db.records['account.move'] ?? []).some((m) => m.id !== after.id && m.correction_of_id === note.id && m.state !== 'cancel')) return 'This credit note already has a correction';
    if (after.state === 'posted' && docRound(total(after, db)) !== docRound(total(note, db))) return 'A correction must restore the full credit note amount';
  }
  if (after.state === 'posted' && isInvoice(after) && !validInvoiceTotal(after, db)) return invoiceTotalError(after, db);
  // Any sales invoice can overcommit an order with advances, not just an advance itself.
  if (after.state === 'posted' && before?.state !== 'posted' && after.move_type === 'out_invoice' && after.sale_id
    && [after, ...(db.records['account.move'] ?? []).filter((m) => m.sale_id === after.sale_id && m.state === 'posted')]
      .some((m) => (m.invoice_line_ids ?? []).some((l) => l.down_payment_key && Number(l.qty) > 0))) {
    const order = read(db, 'sale.order', after.sale_id);
    if (order) {
      const moves = [...(db.records['account.move'] ?? []).filter((m) => m.id !== after.id && m.sale_id === after.sale_id
        && m.state === 'posted' && ['out_invoice', 'out_refund'].includes(m.move_type)), after];
      if (downPaymentOvercommitted(order, moves)) return 'Down payment exceeds the remaining order amount';
    }
  }
  const leavesPosted = before?.state === 'posted' && after.state !== 'posted';
  if (leavesPosted && before.move_type === 'in_refund' && ((ctx?.originalDb ?? db).records['account.asset'] ?? []).some((asset) => (asset.refund_move_ids ?? []).includes(before.id) || asset.refund_disposal_move_id === before.id || (asset.revaluation_ids ?? []).some((entry) => entry.move_id === before.id))) return 'Handle linked asset refunds before resetting this credit note';
  if (leavesPosted && before.move_type === 'in_invoice') {
    const assets = (ctx?.originalDb ?? db).records['account.asset'] ?? [];
    const mains = assets.filter((asset) => asset.bill_id === before.id);
    const mainIds = new Set(mains.map((asset) => asset.id));
    if (assets.some((asset) => (mainIds.has(asset.id) || mainIds.has(asset.main_variant_id)) && (['open', 'paused', 'close'].includes(asset.state) || (asset.depreciation_ids ?? []).some((line) => line.posted)))) return 'Handle the bill\'s running or depreciated assets before resetting it';
  }
  if (leavesPosted && ((ctx?.originalDb ?? db).records['account.asset'] ?? []).some((asset) => assetHasSourceMove(asset, before.id)
    && (['open', 'paused', 'close'].includes(asset.state) || (asset.depreciation_ids ?? []).some((line) => line.posted)))) return 'Handle the entry\'s running or depreciated assets before resetting it';
  // A posted credit may have enabled an advance; resetting it must not undo that protection.
  if (leavesPosted && before.move_type === 'out_refund' && before.sale_id) {
    const order = read(db, 'sale.order', before.sale_id);
    const moves = (db.records['account.move'] ?? []).filter((m) => m.id !== before.id && m.sale_id === before.sale_id
      && m.state === 'posted' && ['out_invoice', 'out_refund'].includes(m.move_type));
    if (order && moves.some((m) => m.move_type === 'out_invoice' && (m.invoice_line_ids ?? []).some((l) => l.down_payment_key && Number(l.qty) > 0))) {
      if (downPaymentOvercommitted(order, moves)) return 'Down payment exceeds the remaining order amount';
    }
  }
  if (leavesPosted && !isInvoice(before) && (Number(before.amount_paid) > 0)) return 'Paid invoices cannot be reset or cancelled; reverse the payment with a credit note instead';
  if (leavesPosted && isInvoice(before) && (Number(after.amount_paid) > 0 || (after.payments ?? []).some((p) => !p?.reversed))) {
    return 'Paid invoices cannot be reset or cancelled until their settlements are unreconciled';
  }
  if (leavesPosted && isInvoice(before) && noEntryPaymentsOf(db, before.id).length) return 'Cancel or reset the payments registered without a journal entry before resetting or cancelling this document';
  if (leavesPosted && !isInvoice(before) && settlingEntries(db).has(before.id)) return 'This entry settles an invoice payment and cannot be reset or cancelled';
  // The books of a settlement entry are fixed once an invoice records it as a payment.
  if (before && ['fx_payment_move_id', 'fx_invoice_id'].some((k) => (before[k] ?? null) !== (after[k] ?? null))) return 'Exchange entry linkage cannot be changed';
  const settlementLineVal = (r, k) => (k === 'line_ids'
    ? (r?.line_ids ?? []).map((l) => Object.fromEntries(Object.entries(l ?? {}).filter(([f]) => f !== 'blocked')))
    : (r?.[k] ?? null));
  if (before?.state === 'posted' && settlingEntries(db).has(before.id)
    && !(isInvoice(before) && leavesPosted && after.state === 'draft')
    && ['line_ids', 'journal_id', 'partner_id'].some((k) => JSON.stringify(settlementLineVal(before, k)) !== JSON.stringify(settlementLineVal(after, k)))
    && !bankStatementRewriteAllowed(db, before, after, ctx)) {
    return 'This entry settles an invoice payment and cannot be changed';
  }
  const unchanged = before && JSON.stringify(before.payments ?? []) === JSON.stringify(after.payments ?? []) && Number(before.amount_paid || 0) === Number(after.amount_paid || 0);
  // Older data is left alone while its payments are untouched, unless the total moved below what was paid.
  if (unchanged) {
    const reduced = isInvoice(after) && docRound(total(after, db)) !== docRound(total(before, db)) && docRound(Number(after.amount_paid) || 0) > docRound(total(after, db));
    return reduced ? 'The paid amount cannot exceed the invoice total' : null;
  }
  const payments = after.payments ?? [];
  if (!Array.isArray(payments) || payments.some((p) => !p || !(Number(p.amount) > 0))) return 'Invalid payments';
  const paid = Number(after.amount_paid) || 0;
  // Compare deltas against the previous state so legacy/drifted rows (where
  // amount_paid and payments[] already disagree) can still be paid or discounted.
  // For new records there is no previous state, so the baseline is 0 and the full invariant applies.
  const prevPayments = Array.isArray(before?.payments) ? before.payments : [];
  const prevPaid = Number(before?.amount_paid) || 0;
  const activeSum = (list) => list.filter((p) => !p?.reversed).reduce((s, p) => s + (Number(p?.amount) || 0), 0);
  const paymentsSum = activeSum(payments);
  const prevPaymentsSum = activeSum(prevPayments);
  if (docRound(paymentsSum - prevPaymentsSum) !== docRound(paid - prevPaid)) return 'The change in paid amount must equal the change in recorded payments';
  if (isInvoice(after) && paid > 0 && docRound(paid) > docRound(total(after, db))) return 'The paid amount cannot exceed the invoice total';
  // A recorded payment keeps pointing at its posted settlement entry (so that entry stays protected); new ones must name one.
  const old = before?.payments ?? [];
  if (old.some((p, i) => p?.move_id && payments[i]?.move_id !== p.move_id)) return 'A recorded payment cannot be removed or re-linked';
  for (const [i, p] of payments.entries()) {
    const prior = old[i];
    if (prior?.reversed && (!p.reversed || p.reversal_move_id !== prior.reversal_move_id || p.reversal_date !== prior.reversal_date || p.unapplied !== prior.unapplied)) return 'A reversed payment cannot be restored';
    if (prior && Object.keys({ ...prior, ...p }).some((k) => !['reversed', 'reversal_move_id', 'reversal_date', 'unapplied'].includes(k) && JSON.stringify(p[k]) !== JSON.stringify(prior[k]))) return 'A recorded payment cannot be changed';
    // An unapplied credit leaves its payment entry posted; it only needs the date the matching was removed.
    if (p.unapplied && (!p.reversed || p.reversal_move_id || !p.reversal_date || (p.date && p.reversal_date < p.date))) return 'An unapplied payment needs its unapplication date and no reversing entry';
    if (p.reversed && !p.unapplied) {
      const original = read(db, 'account.move', p.move_id);
      const reversal = read(db, 'account.move', p.reversal_move_id);
      if (!original || reversal?.state !== 'posted' || reversal.reversed_entry_id !== original.id
        || JSON.stringify((original.line_ids ?? []).map((l) => [l.account_id, l.partner_id, reversal.is_storno ? -(l.debit || 0) || 0 : l.credit || 0, reversal.is_storno ? -(l.credit || 0) || 0 : l.debit || 0]))
        !== JSON.stringify((reversal.line_ids ?? []).map((l) => [l.account_id, l.partner_id, l.debit || 0, l.credit || 0]))) return 'A reversed payment needs a posted reversing journal entry';
      if (p.date && p.date > reversal.invoice_date) return 'Reversal date cannot be before the application date';
      if (p.reversal_date && p.reversal_date !== reversal?.invoice_date) return 'Reversal date must match the posted reversal entry';
    }
  }
  if (payments.slice(old.length).some((p) => (!p.date || !/^\d{4}-\d{2}-\d{2}$/.test(p.date) || !Number.isFinite(Date.parse(p.date)) || new Date(p.date).toISOString().slice(0, 10) !== p.date) || ['amount', 'company_amount', 'payment_company_amount'].some((key) => p[key] != null && (!Number.isFinite(Number(p[key])) || Number(p[key]) < 0)))) return 'Invalid payment date or amount';
  const invalidDate = payments.slice(old.length).some((p) => {
    const source = read(db, 'account.move', p.move_id);
    const reversal = p.move_id && (db.records['account.move'] ?? []).find((m) => m.move_type === 'entry' && m.state === 'posted' && m.reversed_entry_id === p.move_id);
    const validSide = source?.move_type === 'entry' && (source.line_ids ?? []).some((l) => (l.partner_id === after.partner_id || sameCommercialPartner(db, l.partner_id, after.partner_id)) && ['asset_receivable', 'liability_payable'].includes(read(db, 'account.account', l.account_id)?.account_type));
    return (validSide && source.state === 'posted' && p.date && p.date < source.invoice_date) || (reversal && p.date > reversal.invoice_date);
  });
  if (invalidDate) return 'Payment application date must be after payment and before reversal';
  const bad = payments.slice(old.length).find((p) => read(db, 'account.move', p.move_id)?.state !== 'posted');
  if (bad) return 'A payment must point at a posted journal entry';
  if (before?.state === 'posted' && payments.length > old.length) {
    const staged = { ...db, records: { ...db.records, 'account.move': (db.records['account.move'] ?? []).map((m) => m.id === after.id ? after : m) } };
    return moveInvariant(staged, after, before);
  }
  return null;
}

const validInvoiceTotal = (r, db) => total(r, db) > 0 || (total(r, db) === 0 && r.move_type === 'in_invoice' && (r.invoice_line_ids ?? []).some((l) => l.is_downpayment && Number(l.qty) < 0)) || (total(r, db) === 0 && r.move_type === 'out_invoice' && r.sale_id && (r.invoice_line_ids ?? []).some((l) => l.down_payment_key && Number(l.qty) < 0));
const invoiceTotalError = (r, db) => total(r, db) < 0 ? 'You cannot validate an invoice with a negative total amount. You should create a credit note instead. Use the action menu to transform it into a credit note or refund.' : 'The total must be positive; use a credit note or refund instead';
const RECURRENCE_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };
const RECURRING_EXCLUDED_FIELDS = new Set([
  'id', 'name', 'ref', 'payment_reference', 'state', 'line_ids', 'payments', 'amount_paid', 'payment_date',
  'fx_payment_move_id', 'fx_invoice_id', 'reversed_entry_id', 'reversal_move_id', 'correction_of_id', 'debit_origin_id',
  'inalterable_hash', 'inalterable_hash_version', 'secure_sequence_number', 'auto_post_origin_id',
  'is_closing', 'is_tax_closing', 'is_tax_payment', 'tax_return_id', 'revaluation_date', 'revaluation_options', 'inventory_closing',
  'deferral_date', 'deferral_kind', 'deferred_entry_type', 'deferred_source_move_id', 'is_deferred_grouped', 'deferred_contributions', 'force_post',
  'intercompany_move_id', // each occurrence gets its own counterpart bill (Qodo 6)
  'to_check', // a review flag belongs to the reviewed entry only
  'is_storno',
  'signing_user', 'signing_user_name', 'signing_signature',
  'pint_ae_uuid', 'eta_uuid', 'eta_state', 'eta_long_id', 'eta_submission_uuid', 'eta_env', 'eta_error', 'eta_attempt_id', 'eta_attempt_meta', 'eta_accepted_parties', 'eta_exported_parties', // e-invoice identities belong to one issuance
  'flick_state', 'flick_document_id', 'flick_exchange_status', 'flick_reporting_status', 'flick_message_id', 'flick_error', 'flick_env', 'flick_attempt_id', 'flick_attempt_meta',
  'posting_order',
]);
function recurringReversalDate(origin, nextDate) {
  const start = origin.invoice_date ?? origin.date;
  const end = origin.reverse_date;
  if (!validDate(start) || !validDate(end) || end <= start) throw new Error('Reversal date must be after the accounting date');
  const days = (Date.parse(end) - Date.parse(start)) / 86400000;
  return addDays(nextDate, days);
}

function spawnRecurringMove(db, move) {
  const months = RECURRENCE_MONTHS[move.auto_post];
  if (!months) return db;
  const current = move.move_type === 'entry' && move.date ? move.date : move.invoice_date ?? move.date ?? today();
  if (!validDate(current)) throw new Error('Enter a valid date');
  if (move.auto_post_until && !validDate(move.auto_post_until)) throw new Error('Enter a valid recurring end date');
  const nextDate = shiftMonth(current, months);
  if (move.auto_post_until && nextDate > move.auto_post_until) return db;
  const origin = move.auto_post_origin_id ?? move.id;
  if ((db.records['account.move'] ?? []).some((m) => m.id !== move.id && (m.auto_post_origin_id ?? m.id) === origin && (m.invoice_date ?? m.date) === nextDate && m.state !== 'cancel')) return db;
  const term = move.invoice_payment_term_id && read(db, 'account.payment.term', move.invoice_payment_term_id);
  const nextDue = isInvoice(move) ? (term ? dueDate(term, nextDate) : move.invoice_date_due ? shiftMonth(move.invoice_date_due, months) : nextDate) : undefined;
  const raw = (db.records['account.move'] ?? []).find((m) => m.id === move.id) ?? move;
  const base = Object.fromEntries(Object.entries(raw).filter(([k]) => !RECURRING_EXCLUDED_FIELDS.has(k)));
  return create(db, 'account.move', {
    ...base,
    name: '/',
    state: 'draft',
    amount_paid: 0,
    payments: [],
    invoice_date: nextDate,
    date: nextDate,
    ...(nextDue ? { invoice_date_due: nextDue } : {}),
    ...(move.auto_reverse ? { reverse_date: recurringReversalDate(read(db, 'account.move', origin), nextDate) } : {}),
    auto_post_origin_id: origin,
    invoice_line_ids: isInvoice(move) ? copyInvoiceLines(raw.invoice_line_ids, { months, preserveSourceLineId: Boolean(move.reversed_entry_id && !move.is_storno) }) : [],
    line_ids: !isInvoice(move) ? (raw.line_ids ?? []).map((l) => ({
      ...l,
      ...(l.date_maturity ? { date_maturity: shiftMonth(l.date_maturity, months) } : {}),
    })) : [],
  }).db;
}

function attemptAutoPostMove(db, moveId, onError = null, { anonymous = false } = {}) {
  try {
    return postMove(db, moveId, { autoPost: true, anonymous });
  } catch (e) {
    onError?.(`auto-post move ${moveId}`, e);
    const body = `Auto-post failed: ${e.message}`;
    return (db.messages ?? []).some((message) => message.model === 'account.move' && message.res_id === moveId && message.body === body)
      ? db
      : postNote(db, 'account.move', moveId, body);
  }
}

/** Auto-post draft entries scheduled on or before `at`, generating each next recurring entry once up to its end date. */
export function postAutoPostMoves(db, at = today(), { onError = null } = {}) {
  if (!validDate(at)) throw new Error('Enter a valid date');
  let next = db;
  const attempted = new Set();
  while (true) {
    const due = (next.records['account.move'] ?? [])
      .filter((m) => m.active !== false && m.state === 'draft' && m.auto_post && m.auto_post !== 'no' && !attempted.has(m.id))
      .map((m) => ({ move: m, date: m.move_type === 'entry' && m.date ? m.date : m.invoice_date ?? m.date ?? today() }))
      .filter(({ move, date }) => date <= at && (!move.auto_post_until || date <= move.auto_post_until))
      .sort((a, b) => a.date.localeCompare(b.date) || a.move.id - b.move.id);
    if (!due.length) break;
    // One at a time: a recurrence spawned by this posting may be due before the rest (sync replays this order).
    // ponytail: rescans drafts per posting; batch by date if catch-up runs get large.
    const { move } = due[0];
    attempted.add(move.id);
    next = attemptAutoPostMove(next, move.id, onError, { anonymous: true });
  }
  return next;
}

export function intercompanyBill(db, move) {
  if (!['out_invoice', 'out_refund'].includes(move.move_type)) return null;
  const buyer = (db.records['res.company'] ?? []).find((c) => c.id !== (move.company_id ?? 1) && c.partner_id === move.partner_id && c.active !== false);
  const sale = move.sale_id && read(db, 'sale.order', move.sale_id);
  const purchase = sale?.auto_purchase_id && read(db, 'purchase.order', sale.auto_purchase_id);
  if (!buyer || !(buyer.intercompany_rule === 'invoice_bill' || (buyer.intercompany_rule === 'sale_purchase' && purchase?.auto_sale_id === sale.id && purchase.company_id === buyer.id))) return null;
  if (move.intercompany_move_id && read(db, 'account.move', move.intercompany_move_id)?.state !== 'cancel') return null;
  const seller = read(db, 'res.company', move.company_id ?? 1);
  if (!seller?.partner_id) throw new Error('Configure the selling company contact');
  const journal = read(db, 'account.journal', buyer.intercompany_journal_id);
  if (!journal || journal.type !== 'purchase' || journal.company_id !== buyer.id) throw new Error(`Configure the inter-company purchase journal for ${buyer.name}`);
  const payable = read(db, 'account.account', buyer.account_default_payable_id);
  if (!payable || !accountInCompany(payable, buyer.id, { allowShared: false }) || payable.account_type !== 'liability_payable') throw new Error(`Configure the default payable account for ${buyer.name}`);
  const fpId = fiscalPositionFor(db, seller.partner_id, buyer.id);
  const invoice_line_ids = (move.invoice_line_ids ?? []).map((line) => {
    if (isSectionOrNote(line)) return line;
    const product = line.product_id ? read(db, 'product', line.product_id) : null;
    if (!product) throw new Error(`Configure a product for line "${line.name || 'unnamed'}"`);
    // Product accounts are shared across companies, so one that belongs to another company falls through to the buyer's category.
    const ownAccount = read(db, 'account.account', product.property_account_expense_id);
    const source = ownAccount && !accountInCompany(ownAccount, buyer.id) ? { ...product, property_account_expense_id: null } : product;
    const rawAccount = read(db, 'account.account', productProperty(db, source, 'property_account_expense_id', buyer.id));
    if (!rawAccount || !accountInCompany(rawAccount, buyer.id)) throw new Error(`Configure an expense account for ${product.name}`);
    const mappedAccountId = mapLineAccount(db, { fiscal_position_id: fpId }, rawAccount.id);
    const account = read(db, 'account.account', mappedAccountId);
    if (!account || !accountInCompany(account, buyer.id)) {
      throw new Error(`Configure an expense account for ${product.name}`);
    }
    const sourceUntaxed = !line.tax_id && !line.tax_ids?.length && !(Number(line.tax) || 0);
    let tax;
    try {
      tax = productTax(db, product, 'purchase', fpId, buyer.id);
      if (sourceUntaxed && !tax?.tax_id && !tax?.tax_ids?.length) tax = { tax: 0 };
      if (tax?.tax_id) validateTaxCompany(db, [tax.tax_id, ...(tax.tax_ids ?? [])], buyer.id);
    } catch {
      throw new Error(`Configure purchase taxes for ${buyer.name} on ${product.name}`);
    }
    return {
      name: line.name,
      product_id: line.product_id,
      qty: line.qty,
      price_unit: line.price_unit,
      discount: line.discount,
      account_id: account.id,
      account_fiscal_position_id: fpId ?? null,
      ...(tax ?? { tax: 0 }),
    };
  });
  const original = move.move_type === 'out_refund' && move.reversed_entry_id ? read(db, 'account.move', move.reversed_entry_id) : null;
  const originalBill = original?.intercompany_move_id && read(db, 'account.move', original.intercompany_move_id);
  if (originalBill && (originalBill.move_type !== 'in_invoice' || originalBill.company_id !== buyer.id || originalBill.intercompany_move_id !== original.id)) {
    throw new Error('The original inter-company bill link is invalid');
  }
  const billVals = {
    company_id: buyer.id,
    move_type: move.move_type === 'out_invoice' ? 'in_invoice' : 'in_refund',
    partner_id: seller.partner_id,
    journal_id: journal.id,
    invoice_date: move.invoice_date,
    invoice_date_due: move.invoice_date_due ?? move.invoice_date,
    ...(move.taxable_supply_date ? { taxable_supply_date: move.taxable_supply_date } : {}),
    currency_id: move.currency_id,
    invoice_line_ids,
    intercompany_move_id: move.id,
    ...(originalBill ? { reversed_entry_id: originalBill.id } : {}),
  };
  const rate = defaultInvoiceCurrencyRate(db, billVals);
  return { ...billVals, ...(rate != null ? { invoice_currency_rate: rate } : {}) };
}

const newInvoiceLineId = () => {
  if (typeof globalThis.crypto?.randomUUID !== 'function') throw new Error('Secure ID generation is required to identify invoice lines');
  return globalThis.crypto.randomUUID();
};

/** Give each embedded invoice line a stable unique identity without deriving it from its content or position. */
export function ensureInvoiceLineIds(db, move, reservedIds = null) {
  const used = reservedIds ?? new Set((db.records['account.move'] ?? [])
    .filter((record) => record.id !== move.id)
    .flatMap((record) => record.invoice_line_ids ?? [])
    .map((line) => line.line_id)
    .filter((lineId) => lineId != null && lineId !== '')
    .map(String));
  const seen = new Set();
  const lines = (move.invoice_line_ids ?? []).map((line) => {
    let lineId = line.line_id == null || line.line_id === '' ? null : String(line.line_id);
    if (!lineId || used.has(lineId) || seen.has(lineId)) {
      do { lineId = newInvoiceLineId(); } while (used.has(lineId) || seen.has(lineId));
    }
    seen.add(lineId);
    reservedIds?.add(lineId);
    return line.line_id === lineId ? line : { ...line, line_id: lineId };
  });
  return lines;
}

function storeInvoiceLineIds(db, move) {
  const invoiceLineIds = ensureInvoiceLineIds(db, move);
  if ((move.invoice_line_ids ?? []).every((line, index) => line === invoiceLineIds[index])) return { db, move };
  const nextMove = { ...move, invoice_line_ids: invoiceLineIds };
  const moves = (db.records['account.move'] ?? []).map((record) => record.id === move.id ? nextMove : record);
  return { db: { ...db, records: { ...db.records, 'account.move': moves } }, move: nextMove };
}

/** Copy invoice lines as new records, optionally linking each one to its source line. */
function copyInvoiceLines(lines, {
  sourceCredit = false,
  preserveSourceLineId = false,
  months = null,
  stripOrderLinks = false,
} = {}) {
  return (lines ?? []).map((line) => {
    const sourceLineId = line.line_id;
    if (sourceCredit && (sourceLineId == null || sourceLineId === '')) {
      throw new Error('The source invoice line is missing its stable ID; update the database before creating a credit note');
    }
    const { line_id: ignoredLineId, source_line_id: ignoredSourceLineId, ...copy } = line;
    void ignoredLineId;
    void ignoredSourceLineId;

    if (stripOrderLinks) {
      delete copy.sale_line_key;
      delete copy.purchase_line_key;
      delete copy.purchase_line_id;
      delete copy.down_payment_key;
      delete copy.is_downpayment;
      delete copy.rental_id;
      delete copy.rental_charge;
      delete copy.sale_line_id;
    }

    return {
      ...copy,
      line_id: newInvoiceLineId(),
      ...(sourceCredit ? { source_line_id: String(sourceLineId) } : {}),
      ...(!sourceCredit && preserveSourceLineId && line.source_line_id ? { source_line_id: line.source_line_id } : {}),
      ...(months != null && line.deferred_start_date ? { deferred_start_date: shiftMonth(line.deferred_start_date, months) } : {}),
      ...(months != null && line.deferred_end_date ? { deferred_end_date: shiftMonth(line.deferred_end_date, months) } : {}),
    };
  });
}

/** Generate balanced journal lines and resolve analytic distributions for a posted invoice or vendor bill. */
export function postedInvoiceLines(db, move, name = move.name) {
  const journalRecord = resolveDocumentJournal(db, move, { required: true });
  const journal = journalRecord.id;
  const postingMove = { ...move, journal_id: journal };
  const resolvedLines = (move.invoice_line_ids ?? []).map((line) => {
    if (line.analytic_distribution && Object.keys(line.analytic_distribution).length > 0) return line;
    const dist = distributionOfLine(line, db, postingMove);
    return Object.keys(dist).length ? { ...line, analytic_distribution: dist } : line;
  });
  const updatedR = { ...move, journal_id: journal, invoice_line_ids: resolvedLines };
  let line_ids = [...invoiceLines(db, { ...updatedR, name }), ...priceDifferenceLines(db, { ...updatedR, name }), ...cogsLinesFor(db, updatedR)];
  if (line_ids.some((line) => {
    const account = read(db, 'account.account', line.account_id);
    return account && !accountInCompany(account, move.company_id ?? 1);
  })) throw new Error('Journal account belongs to another company');
  line_ids = line_ids.map((line) => ['asset_receivable', 'liability_payable'].includes(read(db, 'account.account', line.account_id)?.account_type)
    ? { ...line, name } : line);
  return { line_ids, resolvedLines, journalRecord, journal };
}

const digitizedFields = ['partner_id', 'ref', 'invoice_date', 'invoice_date_due', 'invoice_payment_term_id', 'fiscal_position_id', 'company_id', 'invoice_line_ids'];
const digitizedChanged = (before, after) => digitizedFields.some((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
const digitizedPostingChanged = (before, after) => {
  const fields = ['partner_id', 'ref', 'invoice_date'];
  if (fields.some((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null))) return true;
  if (before.invoice_date_due && before.invoice_date_due !== after.invoice_date_due && !before.invoice_payment_term_id) return true;
  const projection = (line) => Object.fromEntries(['product_id', 'name', 'qty', 'price_unit', 'discount', 'tax'].map((key) => [key, line[key] ?? null]));
  return JSON.stringify((before.invoice_line_ids ?? []).map(projection)) !== JSON.stringify((after.invoice_line_ids ?? []).map(projection));
};
const sameSourceDocument = (a, b) => {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  return (a.name ?? null) === (b.name ?? null)
    && (a.type ?? null) === (b.type ?? null)
    && (a.size ?? null) === (b.size ?? null)
    && (a.data ?? null) === (b.data ?? null)
    && (a.blob ?? null) === (b.blob ?? null);
};
export const nextPostingOrder = (db) => 1 + (db.records['account.move'] ?? []).reduce((max, m) => {
  const o = Number(m.posting_order);
  return Number.isFinite(o) && o > max ? o : max;
}, 0);
/** Whether this draft qualifies for the vendor auto-post suggestion. */
export function suggestBillAutopost(db, bill) {
  if (bill?.state !== 'draft' || bill.move_type !== 'in_invoice' || !bill.digitized_document || !bill.partner_id || bill.partner_id !== bill.digitized_vendor_id) return false;
  if (!read(db, 'res.company', bill.company_id ?? 1)?.autopost_bills || (read(db, 'res.partner', bill.partner_id)?.autopost_bills ?? 'ask') !== 'ask') return false;
  const postedBills = (db.records['account.move'] ?? []).filter((m) =>
    m.id !== bill.id &&
    m.state === 'posted' &&
    m.move_type === 'in_invoice' &&
    Boolean(m.digitized_document) &&
    (m.partner_id === bill.partner_id || m.digitized_vendor_id === bill.partner_id) &&
    (m.company_id ?? 1) === (bill.company_id ?? 1)
  ).sort((a, b) => (Number(b.posting_order) || 0) - (Number(a.posting_order) || 0) || b.id - a.id);
  return postedBills.length >= 3 && postedBills.slice(0, 3).every((m) => Boolean(m.digitized_unedited));
}

/** Post a draft move: invoices get their journal items generated; manual entries must balance. */
export function postMove(db, id, { autoPost = false, anonymous = false, login = currentActor()?.login ?? null, isAdmin = currentActor() ? currentActor().isAdmin : true, reversalRef = null } = {}) {
  const postingContext = anonymous ? { login: null, isAdmin: false } : { login, isAdmin };
  let r = read(db, 'account.move', id);
  const scheduledDate = r?.move_type === 'entry' && r.date ? r.date : (r?.invoice_date ?? r?.date ?? today());
  if (!autoPost && r?.state === 'draft' && r.auto_post === 'at_date' && scheduledDate > today()) {
    throw new Error(t('This entry is scheduled to post automatically on {date}', { date: scheduledDate }));
  }
  const bankError = recipientBankCompanyError(db, r);
  if (bankError) throw new Error(bankError);
  const order = r.move_type === 'out_invoice' && r.sale_id && !r.correction_of_id && read(db, 'sale.order', r.sale_id);
  if (order && (r.invoice_line_ids ?? []).some((l) => !l.down_payment_key)
    && !(r.invoice_line_ids ?? []).some((l) => l.down_payment_key && Number(l.qty) > 0)) {
    r = { ...r, invoice_line_ids: refreshAdvanceDeductions(db, order, r.invoice_line_ids, id) };
  }
  if (isInvoice(r)) {
    const invoiceLines = (r.invoice_line_ids ?? []).map((line) => {
      if (!Array.isArray(line.tax_breakdown)) return line;
      const selected = line.tax_ids?.length ? line.tax_ids : [line.tax_id];
      const expanded = expandTaxIdsWithGroup(db, selected);
      const breakdown = line.tax_breakdown.map((tax) => {
        if (tax.group_tax_id != null) return tax;
        const candidates = expanded.filter((entry) => entry.tax.id === tax.tax_id);
        return candidates.length === 1 && candidates[0].group_tax_id != null ? { ...tax, group_tax_id: candidates[0].group_tax_id } : tax;
      });
      return { ...line, tax_breakdown: breakdown };
    });
    r = { ...r, invoice_line_ids: ensureInvoiceLineIds(db, { ...r, invoice_line_ids: invoiceLines }) };
  }
  validateInvoiceDeferralCredit(db, r);
  const enteredName = r.name && r.name !== '/' ? r.name : null;
  const journalRecord = resolveDocumentJournal(db, r, { required: true });
  const journal = journalRecord.id;
  if (!isInvoice(r)) {
    if (r.move_type === 'entry') {
      r = { ...r, line_ids: computeEntryTaxLines(r.line_ids, r, db) };
    }
    if (r.fiscal_position_id) {
      const fp = read(db, 'account.fiscal.position', r.fiscal_position_id);
      if (fp?.company_id && fp.company_id !== (r.company_id ?? 1)) {
        throw new Error('Fiscal position belongs to another company');
      }
    }
    for (const line of r.line_ids ?? []) {
      const taxIds = (line.tax_ids ?? []).filter(Boolean);
      if (line.tax_id) taxIds.push(line.tax_id);
      if (taxIds.length) {
        validateTaxCompany(db, taxIds, r.company_id ?? 1, r.fiscal_position_id);
      }
    }
    const journalErr = moveJournalError(db, { ...r, journal_id: journal }, r);
    if (journalErr) throw new Error(journalErr);
    if (!journalRecord.code?.trim()) throw new Error('Set a short code on the journal');
    if (journalRecord.is_self_billing && (!r.partner_id || !commercialPartnerId(db, r.partner_id))) {
      throw new Error('A partner is required to compute the sequence number on a self-billing journal');
    }
    const year = (r.invoice_date ?? r.date ?? today()).slice(0, 4);
    const name = enteredName ?? (journalRecord.is_self_billing
      ? selfBillingSequenceName(db, journalRecord, r)
      : journalSequenceName(db, journalRecord, r.invoice_date ?? r.date ?? today(), nextName(db, 'account.move', `${journalRecord.code}/${year}/`), (candidate) => candidate.move_type === 'entry'));
    if (postedBeforeSecuredChain(db, { ...r, state: 'posted', name, journal_id: journal }, r)) throw new Error(SECURED_ORDER_ERROR);
    if ((r.line_ids ?? []).some((line) => {
      const account = read(db, 'account.account', line.account_id);
      return account && !accountInCompany(account, r.company_id ?? 1);
    })) throw new Error('Journal account belongs to another company');
    if (badLineSign(r.line_ids) && !validStornoMove(db, r)) throw new Error(stornoTaxMismatch(db, r) ? STORNO_TAX_MISMATCH : 'Debits and credits cannot be negative');
    const companyCurrency = companyCurrencyRecord(db, r.company_id);
    if (badCurrencyAmountSign(r.line_ids, companyCurrency)) throw new Error(CURRENCY_AMOUNT_SIGN_ERROR);
    if (!isBalanced(r.line_ids, companyCurrency)) throw new Error((r.line_ids ?? []).length ? 'The entry is not balanced.' : "Even magicians can't post nothing!");
    const entryDate = r.invoice_date ?? r.date ?? today();
    if (r.auto_reverse) {
      const revDate = r.reverse_date;
      if (!validDate(revDate) || revDate <= entryDate) {
        throw new Error('Reversal date must be after the accounting date');
      }
      if (r.reverse_journal_id) {
        const revJournal = read(db, 'account.journal', r.reverse_journal_id);
        if (!revJournal) throw new Error('Selected journal does not exist');
        if (revJournal.company_id && revJournal.company_id !== (r.company_id ?? 1)) throw new Error('Journal belongs to another company');
      }
    }
    const systemGenerated = isVerifiedBoardRecognitionDraft(db, r);
    const line_ids = (r.line_ids ?? []).map((line) => {
      const eligible = analyticEligibleAccount(read(db, 'account.account', line.account_id));
      const distribution = line.analytic_distribution ?? (line.analytic_account_id ? { [line.analytic_account_id]: 100 } : (!systemGenerated && eligible) ? findAnalyticDistribution(db, {
        partner_id: line.partner_id ?? r.partner_id, product_id: line.product_id, account_id: line.account_id, company_id: r.company_id ?? 1,
      }) : null);
      if (distribution == null || (!Object.hasOwn(line, 'analytic_distribution') && !Object.keys(distribution).length)) return line;
      return { ...line, analytic_distribution: normalizeDistribution(distribution, db) };
    });
    checkMandatoryPlans(db, { ...r, line_ids }, { systemGenerated });
    let posted = postAnalytic(write(db, 'account.move', id, { state: 'posted', name, journal_id: journal, line_ids }, postingContext), id);
    if (r.reversed_entry_id && !isExchangeEntry(posted, id) && !r.reconciliation_reversal) {
      const source = read(posted, 'account.move', r.reversed_entry_id);
      if (source?.state === 'posted') {
        posted = reconcileReversalLines(posted, source.id, id, r.date ?? entryDate);
      }
    }
    let reversed = posted;
    let revMove = null;
    if (r.auto_reverse) {
      const revResult = reverseEntry(posted, read(posted, 'account.move', id), r.reverse_date, {
        journal_id: r.reverse_journal_id ?? r.journal_id,
        scheduled: r.reverse_date > today(),
        ...(reversalRef ? { reversalRef } : {}),
      });
      reversed = revResult.db;
      revMove = read(reversed, 'account.move', revResult.id);
    }
    if (journalRecord.restrict_mode_hash_table) reversed = secureEntries(reversed, { throughMoveId: id });
    if (revMove && revMove.state === 'posted') {
      const revJournal = read(reversed, 'account.journal', revMove.journal_id);
      if (revJournal?.restrict_mode_hash_table) {
        reversed = secureEntries(reversed, { throughMoveId: revMove.id });
      }
    }
    return spawnRecurringMove(reversed, read(reversed, 'account.move', id));
  }
  if (journalRecord.is_self_billing && (!r.partner_id || !commercialPartnerId(db, r.partner_id))) {
    throw new Error('A partner is required to compute the sequence number on a self-billing journal');
  }
  if (!r.partner_id) throw new Error(isPurchase(r) ? "The field 'Vendor' is required, please complete it to validate the Vendor Bill." : "The 'Customer' field is required to validate the invoice.\nYou probably don't want to explain to your auditor that you invoiced an invisible man :)");
  if (!(r.invoice_line_ids ?? []).length) throw new Error("Even magicians can't post nothing!");
  if (!validInvoiceTotal(r, db)) throw new Error(invoiceTotalError(r, db));
  if (isRefund(r) && r.reversed_entry_id) creditCheck(db, r);
  const journalErr = moveJournalError(db, { ...r, journal_id: journal }, r);
  if (journalErr) throw new Error(journalErr);
  if (r.sale_id) {
    const sale = read(db, 'sale.order', r.sale_id);
    if (sale && (sale.company_id ?? 1) !== (r.company_id ?? 1)) throw new Error('Invoice and sales order must belong to the same company');
  }
  if (r.purchase_id) {
    const po = read(db, 'purchase.order', r.purchase_id);
    if (po && (po.company_id ?? 1) !== (r.company_id ?? 1)) throw new Error('Bill and purchase order must belong to the same company');
  }
  if (r.fiscal_position_id) {
    const fp = read(db, 'account.fiscal.position', r.fiscal_position_id);
    if (fp?.company_id && fp.company_id !== (r.company_id ?? 1)) throw new Error('Fiscal position belongs to another company');
  }
  if (r.invoice_payment_term_id) {
    const term = read(db, 'account.payment.term', r.invoice_payment_term_id);
    if (term?.company_id && term.company_id !== (r.company_id ?? 1)) throw new Error('Payment terms belong to another company');
  }
  for (const line of r.invoice_line_ids ?? []) {
    if (isSectionOrNote(line)) continue;
    validateTaxCompany(db, [line.tax_source_id, ...lineTaxIds(line)], r.company_id ?? 1);
  }
  checkMandatoryPlans(db, r);
  // Vendor bills are matched against the PO and receipts; price differences leave the interim account.
  const matchWarnings = checkBillMatch(db, r);
  const moveWithJournal = { ...r, journal_id: journal };
  const currentAccountingDate = moveDate(moveWithJournal);
  const hardLock = hardBlockingLockDate(db, moveWithJournal, postingContext);
  if (hardLock && currentAccountingDate <= hardLock) throw new Error(`The period up to ${hardLock} is locked`);
  const effectiveAccountingDate = accountingDateForPost(db, moveWithJournal, { ctx: postingContext });
  const dateUpdate = effectiveAccountingDate !== currentAccountingDate ? { date: effectiveAccountingDate } : {};
  if (dateUpdate.date) r = { ...r, ...dateUpdate };
  const sequence = journalInvoiceSequence(journalRecord, r, db);
  const name = enteredName ?? sequence.name;
  if (postedBeforeSecuredChain(db, { ...r, state: 'posted', name, journal_id: journal }, r)) throw new Error(SECURED_ORDER_ERROR);
  if (isRefund(r) && r.reversed_entry_id) creditCheck(db, r);
  const invoiceDateUpdate = !r.invoice_date ? { invoice_date: today() } : {};
  const effectiveMove = invoiceDateUpdate.invoice_date ? { ...r, ...invoiceDateUpdate } : r;
  const term = r.invoice_payment_term_id ? read(db, 'account.payment.term', r.invoice_payment_term_id) : null;
  const dueDateValue = term
    ? termDue(db, effectiveMove).invoice_date_due
    : (r.invoice_date_due || effectiveMove.invoice_date);
  const dueUpdate = { invoice_date_due: dueDateValue };
  const rateUpdate = !r.invoice_date || r.invoice_currency_rate == null || r.invoice_currency_rate === ''
    ? (() => {
        const rate = invoiceCurrencyRate(db, { ...effectiveMove, invoice_currency_rate: null });
        return rate != null ? { invoice_currency_rate: rate } : {};
      })()
    : {};
  const counterpart = intercompanyBill(db, { ...effectiveMove, ...dueUpdate });
  const { line_ids, resolvedLines } = postedInvoiceLines(db, { ...effectiveMove, journal_id: journal, ...dueUpdate, ...rateUpdate }, name);
  const originIds = [r.reversed_entry_id, r.debit_origin_id, r.correction_of_id].filter(Boolean);
  const paymentReferenceUpdate = !r.payment_reference?.trim() && r.move_type === 'out_invoice' && journalRecord.type === 'sale'
    ? (() => {
        const ref = computePaymentReference(db, r, journalRecord, name);
        return ref ? { payment_reference: ref } : {};
      })()
    : (!r.payment_reference?.trim() && isPurchase(r) && r.ref?.trim()
        ? { payment_reference: r.ref.trim() }
        : {});
  const postingOrderUpdate = r.move_type === 'in_invoice' && !r.posting_order ? { posting_order: nextPostingOrder(db) } : {};
  const deliveryDateUpdate = ['out_invoice', 'out_refund'].includes(r.move_type) && !r.delivery_date && r.sale_id
    ? (() => {
        const deliveryDate = saleOrderDeliveryDate(db, r.sale_id);
        return deliveryDate ? { delivery_date: deliveryDate } : {};
      })()
    : {};
  const signerId = ['out_invoice', 'out_refund'].includes(r.move_type) ? postingSigner(db, r, postingContext) : null;
  const signer = signerId ? read(db, 'hr.employee', signerId) : null;
  let posted = postAnalytic(write(db, 'account.move', id, { state: 'posted', name, journal_id: journal, ...invoiceDateUpdate, ...dateUpdate, ...deliveryDateUpdate, ...paymentReferenceUpdate, ...dueUpdate, ...rateUpdate, ...postingOrderUpdate, ...(['out_invoice', 'out_refund'].includes(r.move_type) ? { signing_user: signerId, signing_user_name: signer?.name ?? null, signing_signature: signer?.sign_signature ? structuredClone(signer.sign_signature) : null } : {}), line_ids, invoice_line_ids: resolvedLines }, { ...postingContext, ...(originIds.length ? { archivedOriginIds: originIds } : {}) }), id);
  if (['out_invoice', 'out_refund'].includes(r.move_type)) posted = reconcileSaleInterim(posted, r.sale_id);
  if (r.move_type === 'out_invoice' || r.move_type === 'in_invoice') posted = incrementPartnerRank(posted, r.partner_id, r.move_type === 'out_invoice' ? 'customer_rank' : 'supplier_rank');
  if (counterpart) {
    const bill = create(posted, 'account.move', counterpart);
    posted = write(bill.db, 'account.move', id, { intercompany_move_id: bill.id });
  }
  if (matchWarnings.length) posted = postNote(posted, 'account.move', id, `Purchase price mismatch: ${matchWarnings.map((line) => `${read(db, 'product', line.product_id)?.name ?? 'Unknown product'}, difference ${line.priceDifference}`).join('; ')}`);
  if (sequence.numberField) {
    posted = write(posted, 'account.journal', journal, { [sequence.numberField]: sequence.nextNumber + 1 });
  }
  if (journalRecord.restrict_mode_hash_table) posted = secureEntries(posted, { throughMoveId: id });
  const deferred = createInvoiceDeferrals(posted, read(posted, 'account.move', id));
  if (isRefund(r) && r.reversed_entry_id) {
    const adjusted = adjustInvoiceDeferralsForCreditNote(deferred, read(deferred, 'account.move', id), reverseEntry);
    const withAssets = adjustAssetsForCreditNote(adjusted, read(adjusted, 'account.move', id));
    return spawnRecurringMove(offsetCreditNote(withAssets, id), read(withAssets, 'account.move', id));
  }
  const withAssets = r.move_type === 'in_invoice' ? draftAssetsFromBill(deferred, read(deferred, 'account.move', id)) : deferred;
  return spawnRecurringMove(withAssets, read(withAssets, 'account.move', id));
}

registerDeferredPostMoveHook(postMove);
registerDeferredSecureHook(secureEntries);

/** Reverse an asset depreciation entry and make its board line available again. */
export function reverseDepreciation(db, move, options = {}) {
  const asset = (db.records['account.asset'] ?? []).find((a) => (a.depreciation_ids ?? []).some((line) => line.posted && line.move_id === move.id));
  if (!asset || move.state !== 'posted' || asset.disposal_date) throw new Error('Select an active posted depreciation entry');
  if ((db.records['account.move'] ?? []).some((m) => m.state === 'posted' && m.reversed_entry_id === move.id)) throw new Error('This depreciation has already been reversed');
  // A paused asset posts nothing, so a reopened installment could neither be posted again nor disposed of, and resuming
  // would shift it onto a later posted date. The asset is resumed first; its reopened installment then posts as usual.
  if (asset.state === 'paused') throw new Error('Resume the asset before reversing its depreciation');
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const revDate = opts.date ?? today();
  // A reversal cannot be booked before the depreciation it reverses (Qodo 52).
  if (!validDate(revDate) || revDate < (move.date ?? move.invoice_date)) throw new Error('The reversal date cannot be before the depreciation entry date');
  if (asset.main_variant_id && asset.ledger_journal_id && opts.journal_id != null && opts.journal_id !== asset.ledger_journal_id) {
    throw new Error('Variant depreciation reversal must be posted on its ledger journal');
  }
  const revJournal = opts.journal_id ?? (asset.main_variant_id ? asset.ledger_journal_id : null) ?? move.journal_id;
  const reason = String(opts.reason ?? '').trim();
  const ref = reason ? `Reversal of ${move.name}, ${reason}` : `Reversal of ${move.name}`;
  const reversed = postEntry(db, { journal: revJournal, company: move.company_id ?? 1, date: revDate, ref, archivedOriginIds: [move.id], lines: move.line_ids.map(reversalLine) });
  const linked = postAnalytic(write(reversed.db, 'account.move', reversed.id, { reversed_entry_id: move.id }), reversed.id);
  return write(linked, 'account.asset', asset.id, { state: 'open', depreciation_ids: asset.depreciation_ids.map((l) => l.move_id === move.id ? { ...l, posted: false, move_id: null } : l) });
}

/** Reverse one posted journal entry: the action behind the form button and the list action. */
function reverseOneEntry(db, r, wizardValues = {}) {
  // The unreconciliation flag belongs to reconciliation flows only, never to the Reverse Entry wizard.
  const { reconciliation_reversal: _internal, ...values } = wizardValues ?? {};
  // A reversed entry is reconciled with its reversal, so report the reversal before the settlement.
  if (r && search(db, 'account.move').some((m) => m.state !== 'cancel' && m.reversed_entry_id === r.id)) throw new Error('This entry has already been reversed');
  if (settlingEntries(db).has(r.id)) throw new Error('A settlement entry cannot be reversed directly');
  if (isOpeningDeferralMove(db, r)) throw new Error('Opening deferral entries cannot be reversed independently; reset or credit the source document instead');
  if (search(db, 'account.asset').some((a) => (a.depreciation_ids ?? []).some((l) => l.posted && l.move_id === r.id))) {
    // Depreciation reversals reopen the board line at once, so they cannot be scheduled or turned into a new draft.
    if (String(values.date ?? '') > today() || (values.mode ?? 'reverse') !== 'reverse') {
      throw new Error('A depreciation entry is reversed immediately: use today or an earlier date and the Reverse mode');
    }
    return { db: reverseDepreciation(db, r, values) };
  }
  const scheduled = values.scheduled ?? (String(values.date ?? '') > today());
  return reverseEntry(db, r, scheduled ? { ...values, scheduled: true } : values);
}

/** Fields of the reversal wizard, shared by the single and the batch reversal. */
const reversalWizardFields = (journalId, companyId) => [
  { name: 'date', type: 'date', label: 'Reversal Date', required: true, default: today() },
  { name: 'journal_id', type: 'many2one', relation: 'account.journal', label: 'Use Specific Journal', default: journalId, domain: (j) => !j.company_id || j.company_id === companyId },
  { name: 'mode', type: 'selection', label: 'Reversal Mode', options: [['reverse', 'Reverse'], ['modify', 'Reverse and Create Draft']], default: 'reverse' },
  { name: 'reason', type: 'char', label: 'Reason', default: '' },
];

/** Reverse several entries at once; any refused entry aborts the whole batch, since nothing is committed until the end. */
export function reverseEntries(db, ids, values = {}) {
  const createdIds = [];
  const next = [...new Set(Array.isArray(ids) ? ids : [ids])].reduce((current, id) => {
    const res = reverseOneEntry(current, read(current, 'account.move', id), values);
    if (res.id) createdIds.push(res.id);
    return res.db;
  }, db);
  return { db: next, ids: createdIds };
}

/** Issued credit notes of an invoice, other than `exceptId`; drafts do not consume credit. */
const creditNotesOf = (db, invoiceId, exceptId = null) => (db.records['account.move'] ?? [])
  .filter((m) => m.reversed_entry_id === invoiceId && m.id !== exceptId && m.state === 'posted');

/** A credit note that settled its invoice (and the invoice it settled) stays: deleting either would leave the other falsely paid. */
function settledByCreditNote(db, m) {
  if (m.reversed_entry_id && (m.payments ?? []).some((p) => p.move_id)) return `${m.name} settled ${read(db, 'account.move', m.reversed_entry_id)?.name ?? 'its invoice'} and cannot be deleted; cancel it instead`;
  if (creditNotesOf(db, m.id).some((n) => n.state === 'posted')) return `${m.name} was credited by a posted credit note and cannot be deleted`;
  return null;
}

/** An invoice is credited at most once in total: its posted credit notes together cannot exceed it. */
function creditCheck(db, note) {
  const invoice = read(db, 'account.move', note.reversed_entry_id);
  if (!invoice || invoice.state !== 'posted') throw new Error('A credit note must reverse a posted invoice');
  // It must be the matching kind of document for the same partner and currency, and a real (positive) credit.
  if (invoice.move_type !== (note.move_type === 'out_refund' ? 'out_invoice' : 'in_invoice')) throw new Error(`A ${note.move_type === 'out_refund' ? 'credit note' : 'refund'} can only reverse a ${note.move_type === 'out_refund' ? 'customer invoice' : 'vendor bill'}`);
  if (invoice.partner_id !== note.partner_id) throw new Error(`The partner must be the one of ${invoice.name}`);
  if ((invoice.currency_id ?? null) !== (note.currency_id ?? null)) throw new Error(`The currency must be the one of ${invoice.name}`);
  if ((invoice.company_id ?? 1) !== (note.company_id ?? 1)) throw new Error('The credit note must belong to the invoice company');
  const docRound = (n) => roundCurrency(n, documentCurrency(db, invoice));
  if (!(total(note, db) > 0)) throw new Error('A credit note must have a positive total');
  const credited = creditNotesOf(db, invoice.id, note.id).filter((m) => m.state === 'posted').reduce((s, m) => s + total(m, db), 0);
  if (docRound(credited + total(note, db)) > docRound(total(invoice, db))) throw new Error(`Credit notes would exceed ${invoice.name}: ${documentMoney(db, invoice, docRound(total(invoice, db) - credited))} is left to credit`);
}

/** Apply an open credit note (reversed_entry_id-linked or standalone) against an open invoice or bill. */
export function applyCreditNote(db, noteId, invoiceId, date = null, amount = null, { lineIndex = null } = {}) {
  const note = read(db, 'account.move', noteId);
  const invoice = read(db, 'account.move', invoiceId);
  const pairError = creditNotePairError(db, note, invoice);
  if (pairError) throw new Error(pairError);
  if (amount != null && (!Number.isFinite(Number(amount)) || Number(amount) <= 0)) throw new Error('The applied amount must be a positive number');
  const appDate = date ?? note.invoice_date ?? today();
  if (!validDate(appDate)) throw new Error('Enter a valid reconciliation date');
  if (appDate < (invoice.invoice_date ?? '') || appDate < (note.invoice_date ?? '')) {
    throw new Error('Reconciliation date cannot be before the invoice or credit note date');
  }
  const invResidual = residual(invoice, db);
  const noteResidual = residual(note, db);
  const available = Math.min(noteResidual, invResidual);
  if (!(available > 0)) throw new Error('The invoice or credit note has no remaining open balance');
  const currency = documentCurrency(db, invoice);
  const value = roundCurrency(amount != null ? Math.min(Number(amount), available) : available, currency);
  if (!(value > 0)) return db;
  const invoicePortion = settlementCompanyAmount(db, invoice, value);
  const notePortion = settlementCompanyAmount(db, note, value);
  // Each document booked the amount at its own date's rate: the company-currency gap is an exchange difference.
  const sale = !isPurchase(invoice);
  const gap = roundCurrency(invoicePortion - notePortion, companyCurrencyRecord(db, invoice.company_id));
  let next = db;
  let fxMoveId = null;
  if (gap) {
    const account = invoiceCounterpartAccount(next, invoice);
    const forced = valueOnlyCurrencyFields(next, account, invoice.company_id, invoice.currency_id);
    const fxAmount = Math.abs(gap);
    // The receivable/payable balance left by the two rates is cleared against the exchange gain or loss.
    const clearsDebit = sale ? gap < 0 : gap > 0;
    const open = clearsDebit ? { account, debit: fxAmount, partner_id: invoice.partner_id, ...forced } : { account, credit: fxAmount, partner_id: invoice.partner_id, ...forced };
    const fxLines = exchangeLines(next, invoice.company_id, clearsDebit ? fxAmount : -fxAmount);
    const fxJournalId = exchangeJournal(next, invoice.company_id).id;
    const fx = postEntry(next, { journal_id: fxJournalId, journal: fxJournalId, company: invoice.company_id ?? 1, date: appDate, ref: `Exchange difference ${note.name}`, lines: [open, ...fxLines], archivedOriginIds: [invoice.id, note.id] });
    fxMoveId = fx.id;
    next = { ...fx.db, records: { ...fx.db.records, 'account.move': fx.db.records['account.move'].map((entry) => entry.id === fx.id ? { ...entry, fx_payment_move_id: note.id, fx_invoice_id: invoice.id } : entry) } };
  }
  const noteCounterpart = invoiceCounterpartAccount(next, note);
  const noteCounterpartIndices = (note.line_ids ?? []).flatMap((l, idx) => (
    l.account_id === noteCounterpart
    && ['asset_receivable', 'liability_payable'].includes(read(next, 'account.account', l.account_id)?.account_type)
      ? [idx]
      : []
  ));
  if (!noteCounterpartIndices.length) throw new Error('Credit note has no receivable or payable counterpart line');
  const linked = createDocumentPartialLinks(next, {
    docId: invoice.id,
    lineIndex,
    settleMoveId: note.id,
    settleLineIndex: noteCounterpartIndices.length === 1 ? noteCounterpartIndices[0] : null,
    docAmount: value,
    companyAmount: invoicePortion,
    settleCompanyAmount: notePortion,
    fxMoveId,
    fxLineIndex: 0,
    date: appDate,
  });
  next = linked.db;
  const nextRowId = (doc) => (doc?.payments ?? []).reduce((max, r) => (typeof r.id === 'number' && r.id > max ? r.id : max), 0) + 1;
  const invRowId = nextRowId(read(next, 'account.move', invoice.id));
  const noteRowId = nextRowId(read(next, 'account.move', note.id));
  next = appendDocumentSettlement(next, note.id, {
    amount: value,
    moveId: invoice.id,
    date: appDate,
    reciprocalRowId: invRowId,
    partialReconcileId: linked.partialIds[0],
    partialReconcileIds: linked.partialIds,
  }).db;
  next = appendDocumentSettlement(next, invoice.id, {
    amount: value,
    moveId: note.id,
    date: appDate,
    lineIndex,
    paymentFxMoveId: fxMoveId,
    reciprocalRowId: noteRowId,
    partialReconcileId: linked.partialIds[0],
    partialReconcileIds: linked.partialIds,
  }).db;
  return postNote(next, 'account.move', invoice.id, `${documentMoney(next, invoice, value)} settled by credit note ${note.name}`);
}

/**
 * A posted credit note settles what is still due on its invoice: both record the other in their payments and paid
 * amount, as a reconciliation would. Their receivable/payable lines already offset in the ledger.
 */
function offsetCreditNote(db, noteId) {
  const note = read(db, 'account.move', noteId);
  const invoice = read(db, 'account.move', note.reversed_entry_id);
  const value = Math.min(total(note, db), residual(invoice, db));
  if (!(value > 0)) return db;
  const noteDate = note.invoice_date ?? today();
  const settlementDate = invoice.invoice_date && invoice.invoice_date > noteDate ? invoice.invoice_date : noteDate;
  return applyCreditNote(db, noteId, invoice.id, settlementDate, value);
}

/** Bill lines booked on an account configured to create assets generate draft or validated assets (once per bill line). */
export function assetDraftValues(db, move, line, { amount, accountId, date }) {
  const account = read(db, 'account.account', accountId);
  const model = account?.asset_model_id ? read(db, 'account.asset.model', account.asset_model_id) : null;
  const company = move.company_id ?? 1;
  if (model?.company_id && model.company_id !== company) {
    throw new Error('Asset model must belong to the bill company');
  }
  const defaultJournal = read(db, 'res.company', company)?.default_general_journal_id ?? null;
  const rawModelJournal = model?.journal_id ? read(db, 'account.journal', model.journal_id) : null;
  const modelJournal = rawModelJournal?.type === 'general' && (!rawModelJournal.company_id || rawModelJournal.company_id === company)
    ? model.journal_id
    : null;
  const product = read(db, 'product', line.product_id);
  const acquisitionDate = date;
  const modelComputation = model ? assetProrataComputation(model) : ASSET_DEPRECIATION_DEFAULTS.prorata_computation_type;
  const modelPeriod = model ? (model.method_period ?? '12') : ASSET_DEPRECIATION_DEFAULTS.method_period;
  const modelNumber = model ? (model.method_number ?? 5) : ASSET_DEPRECIATION_DEFAULTS.method_number;
  return {
    name: line.name || product?.name || move.name, original_value: amount, acquisition_date: date,
    partner_id: line.partner_id ?? move.partner_id ?? null, company_id: company,
    account_asset_id: accountId,
      ...(model ? {
        model_id: model.id,
        method: model.method ?? 'linear',
        method_number: modelNumber,
        method_period: modelPeriod,
        method_progress_factor: model.method_progress_factor ?? 0.3,
        method_mode: model.method_mode ?? 'duration',
        method_rate: model.method_rate ?? (Number(modelNumber) > 0 ? 1 / Number(modelNumber) : 0.2),
        prorata_computation_type: modelComputation,
        prorata_date: model.prorata_date || defaultProrataDate(acquisitionDate, modelPeriod, modelComputation),
        prorata: modelComputation !== 'none',
        account_depreciation_id: model.account_depreciation_id ?? null,
        account_depreciation_expense_id: model.account_depreciation_expense_id ?? null,
        journal_id: modelJournal ?? defaultJournal,
        analytic_distribution: model.analytic_distribution ?? null,
      } : {
        model_id: null,
        ...ASSET_DEPRECIATION_DEFAULTS,
        prorata_date: defaultProrataDate(acquisitionDate, modelPeriod, modelComputation),
        // Without a model the account's own depreciation accounts are the defaults (Odoo 20 parity).
        account_depreciation_id: account?.asset_depreciation_account_id ?? null,
        account_depreciation_expense_id: account?.asset_expense_account_id ?? null,
        journal_id: defaultJournal,
        analytic_distribution: null,
      }),
    };
}

function draftAssetsFromBill(db, bill) {
  const billAssets = (db.records['account.asset'] ?? []).filter((a) => a.bill_id === bill.id);
  const existing = billAssets.filter((a) => a.state === 'draft');
  // A line whose asset was already confirmed keeps it; reposting must not create a second one.
  const confirmedLines = new Set(billAssets.filter((a) => a.state !== 'draft').map((a) => a.bill_line));
  const retained = new Set();
  // Without a model journal, assets use the company's configured general journal.
  const result = (bill.invoice_line_ids ?? []).reduce((next, line, index) => {
    const booked = postedBillLine(bill, index);
    if (!booked || booked.amount === 0 || confirmedLines.has(index) || line.deferred_start_date || line.deferred_end_date) return next;
    const account = read(next, 'account.account', booked.account);
    // Odoo decides by the account's explicit "Create Asset" setting (a linked model without one means draft); the model supplies the values.
    const mode = accountCreateAssetMode(account);
    if (mode === 'no') return next;
    const nonDeductibleTax = nonDeductibleBillLineTax(next, bill, line, booked.account);
    const values = { ...assetDraftValues(next, bill, { ...line, partner_id: bill.partner_id }, { amount: booked.amount + nonDeductibleTax, accountId: booked.account, date: bill.invoice_date ?? today() }), non_deductible_tax_value: nonDeductibleTax, bill_id: bill.id, bill_line: index };
    const asset = existing.find((a) => a.bill_line === index);
    let assetId;
    let nextDb;
    if (asset) {
      retained.add(asset.id);
      assetId = asset.id;
      nextDb = write(next, 'account.asset', asset.id, { ...values, depreciation_ids: [] });
    } else {
      const created = create(next, 'account.asset', values);
      assetId = created.id;
      nextDb = created.db;
    }
    const selectedModels = new Set((account?.ledger_depreciation_model_ids ?? []).filter((id) => {
      const model = read(nextDb, 'account.asset.model', id);
      if (!model) throw new Error('Invalid ledger depreciation model');
      return (model.company_id ?? 1) === (bill.company_id ?? 1);
    }));
    const staleVariants = (nextDb.records['account.asset'] ?? []).filter((v) => v.main_variant_id === assetId && v.state === 'draft' && v.ledger_model_id && (!selectedModels.has(v.ledger_model_id) || read(nextDb, 'account.asset.model', v.ledger_model_id)?.ledger_group_id !== v.ledger_group_id)).map((v) => v.id);
    if (staleVariants.length) nextDb = unlink(nextDb, 'account.asset', staleVariants);
    for (const modelId of selectedModels) {
      const model = read(nextDb, 'account.asset.model', modelId);
      if (!model?.ledger_group_id || !model.ledger_journal_id || (model.company_id ?? 1) !== (bill.company_id ?? 1)) throw new Error('Invalid ledger depreciation model');
      const main = read(nextDb, 'account.asset', assetId);
      const currentVariant = (nextDb.records['account.asset'] ?? []).find((v) => v.main_variant_id === assetId && v.ledger_group_id === model.ledger_group_id && v.state !== 'cancel');
      if (currentVariant?.state === 'draft' && currentVariant.ledger_model_id === model.id) {
        const settings = ledgerModelSettings(model, main, defaultProrataDate);
        nextDb = write(nextDb, 'account.asset', currentVariant.id, {
          name: main.name, account_asset_id: main.account_asset_id, partner_id: main.partner_id ?? null,
          non_deductible_tax_value: main.non_deductible_tax_value ?? 0,
          journal_id: model.ledger_journal_id, ...settings, depreciation_ids: [],
        });
      } else if (!currentVariant) {
        const settings = ledgerModelSettings(model, main, defaultProrataDate);
        nextDb = createLedgerVariant(nextDb, main, { ledgerModelId: model.id, ledgerGroupId: settings.ledger_group_id, ledgerJournalId: settings.ledger_journal_id, accountDepreciationId: settings.account_depreciation_id, accountExpenseId: settings.account_depreciation_expense_id, method: settings.method, methodNumber: settings.method_number, methodPeriod: settings.method_period, methodMode: settings.method_mode, methodRate: settings.method_rate, methodProgressFactor: settings.method_progress_factor, prorata: settings.prorata, prorataComputationType: settings.prorata_computation_type, prorataDate: settings.prorata_date, analyticDistribution: settings.analytic_distribution });
      }
    }
    if (mode === 'validate') {
      const assetRec = read(nextDb, 'account.asset', assetId);
      if (assetRec && assetRec.state === 'draft') {
        nextDb = confirmAsset(nextDb, assetRec);
      }
      for (const variant of (nextDb.records['account.asset'] ?? []).filter((a) => a.main_variant_id === assetId && a.state === 'draft')) {
        nextDb = confirmAsset(nextDb, variant);
      }
    }
    return nextDb;
  }, db);
  const obsolete = existing.filter((asset) => !retained.has(asset.id)).map((asset) => asset.id);
  const obsoleteIds = new Set(obsolete);
  const obsoleteVariants = (result.records['account.asset'] ?? []).filter((v) => obsoleteIds.has(v.main_variant_id) && v.state === 'draft').map((v) => v.id);
  return obsolete.length ? unlink(result, 'account.asset', [...obsoleteVariants, ...obsolete]) : result;
}

/**
 * Currency to book on a payment's liquidity/outstanding line: a fixed journal currency always wins; otherwise
 * use `payCurrencyId` when allowed unless the target account fixes a different currency (so the ledger converts it).
 */
export function liquidityLineCurrencyId(db, journal, accountId, payCurrencyId, companyId, { allowPayCurrency = true } = {}) {
  if (journal?.currency_id) return journal.currency_id;
  if (!allowPayCurrency || !payCurrencyId) return null;
  const companyCurrId = companyCurrencyRecord(db, companyId)?.id;
  if (payCurrencyId === companyCurrId) return null;
  const account = accountId ? read(db, 'account.account', accountId) : null;
  return !account?.currency_id || account.currency_id === payCurrencyId ? payCurrencyId : null;
}

/**
 * Currency metadata of a liquidity journal item in `currencyId` (the bank journal's currency, or the payment's when the
 * journal has none): `docAmount` when known in that currency, otherwise the signed company amount converted at `date`.
 */
export function liquidityForeignFields(db, { currencyId, companyAmount, docAmount = null, date, companyId }) {
  if (!currencyId || currencyId === companyCurrencyRecord(db, companyId)?.id) return {};
  const amount = docAmount ?? companyAmount * rateAt(db, currencyId, date, companyId);
  return { currency_id: currencyId, amount_currency: roundCurrency(amount, read(db, 'res.currency', currencyId)) };
}

/**
 * Express an invoice-currency amount in the payment currency at `date`.
 * Reused by the wizard (default amount, difference) and by payMove (payValue).
 */
export function paymentCurrencyAmount(db, r, amount, date = today(), currencyId = null) {
  const invCurrId = r.currency_id ?? companyCurrencyRecord(db, r.company_id)?.id;
  const targetId = currencyId ?? invCurrId;
  if (!targetId || targetId === invCurrId) {
    return roundCurrency(amount, documentCurrency(db, r));
  }
  const rate = conversionRate(db, invCurrId, targetId, date, r.company_id);
  if (rate == null) throw new Error('Configure currency conversion rate');
  return roundCurrency(Number(amount) * rate, read(db, 'res.currency', targetId));
}

/**
 * Express an entered payment-currency amount in the invoice currency at `date`.
 * Snaps to the open amount only when converting the open amount into the payment currency gives `amount` exactly.
 */
export function invoiceCurrencyAmount(db, r, amount, date = today(), currencyId = null) {
  const invCurrId = r.currency_id ?? companyCurrencyRecord(db, r.company_id)?.id;
  const sourceId = currencyId ?? invCurrId;
  const docCurr = documentCurrency(db, r);
  if (!sourceId || sourceId === invCurrId) {
    return roundCurrency(amount, docCurr);
  }
  const rate = conversionRate(db, sourceId, invCurrId, date, r.company_id);
  if (rate == null) throw new Error('Configure currency conversion rate');
  const sourceCurr = read(db, 'res.currency', sourceId);
  const entered = roundCurrency(amount, sourceCurr);
  const openAmount = roundCurrency(residual(r, db) - discountAvailable(db, r, date), docCurr);
  if (paymentCurrencyAmount(db, r, openAmount, date, sourceId) === entered) {
    return openAmount;
  }
  return roundCurrency(Number(amount) * rate, docCurr);
}

/**
 * Record a payment: bank entry against receivable/payable, paid amount on the invoice, and a posted
 * payment record (or `paymentId`, an existing draft payment, gets posted with that entry).
 */
export function payMove(db, id, amount, date = today(), { paymentId, journalId: payJournal, statementLineId, directBank = false, liquidityAccountId = null, checkNumber, memo, currencyId, paymentAmount, partnerBankId, paymentMethodLineId, settleAmount = null, excessAmount = null, withhold = undefined, withholdingLines = undefined, noEntry = false } = {}) {
  const r = read(db, 'account.move', id);
  if (!Number.isFinite(Number(amount))) throw new Error('Payment amount must be finite');
  if (r?.state !== 'posted' || !isInvoice(r)) throw new Error('Only posted invoices and bills can be paid');
  const moveBankError = recipientBankCompanyError(db, r);
  if (moveBankError) throw new Error(moveBankError);
  const payRec = paymentId ? read(db, 'account.payment', paymentId) : null;
  const payBankError = recipientBankCompanyError(db, payRec);
  if (payBankError) throw new Error(payBankError);
  const effectiveWithhold = withhold ?? payRec?.withhold ?? 'payment';
  const rawWhLines = effectiveWithhold === 'payment'
    ? []
    : (withholdingLines !== undefined ? withholdingLines : (payRec?.withholding_line_ids ?? []));
  const withholdOnly = effectiveWithhold === 'withhold';
  if (['exception', 'no'].includes(shouldBePaid(db, r))) throw new Error('Resolve or approve the three-way matching exception before registering payment');
  const invCurrId = r.currency_id ?? companyCurrencyRecord(db, r.company_id)?.id;
  const payCurrId = currencyId ?? invCurrId;
  const isForeignPayment = payCurrId !== invCurrId;
  const payCurr = isForeignPayment ? read(db, 'res.currency', payCurrId) : documentCurrency(db, r);
  const payAmount = isForeignPayment
    ? (paymentAmount != null ? roundCurrency(paymentAmount, payCurr) : paymentCurrencyAmount(db, r, amount, date, payCurrId))
    : null;
  const docRound = (n) => roundCurrency(n, documentCurrency(db, r));
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, r.company_id));
  amount = docRound(amount);
  const value = settleAmount != null ? docRound(settleAmount) : Math.min(amount, residual(r, db));
  if (!(value > 0)) return db;
  if (paymentId && (!payRec || payRec.partner_id !== r.partner_id || payRec.payment_type !== (isInbound(r) ? 'inbound' : 'outbound') || payRec.partner_type !== (isPurchase(r) ? 'supplier' : 'customer'))) {
    throw new Error('Payment must match the invoice partner and direction');
  }
  // Matching an existing bank statement records money already sent, rather than authorizing a new payout.
  const statement = statementLineId ? read(db, 'account.bank.statement.line', statementLineId) : null;
  // A booked statement in the invoice currency settles its share of the booked company amount, not a fresh conversion.
  const bookedShare = bookedShareForPayment(db, statement, r.currency_id, value);
  if (statementLineId && (!statement || statement.state !== 'to_check' || (statement.amount > 0) !== isInbound(r)
    || (statement.date ?? today()) !== date || (statement.company_id ?? 1) !== (r.company_id ?? 1)
    || (bookedShare ?? toCompany(db, r.currency_id, amount, date, r.company_id)) > companyRound(statement.open_amount ?? Math.abs(Number(statement.amount))))) {
    throw new Error('Invalid bank statement settlement');
  }
  if (statementLineId && directBank) throw new Error('Statement lines cannot use direct bank settlement');
  if (liquidityAccountId && (!statement?.bank_move_id || directBank)) throw new Error('A bank suspense settlement requires a posted statement entry');
  let recipientBankId = null;
  if (isPurchase(r) && !isInbound(r) && !statement && !withholdOnly) {
    // The bank is only read for the payment record; the posted bill's own (locked) bank field is never written here.
    const candidateBankId = partnerBankId ?? payRec?.partner_bank_id;
    recipientBankId = resolveAndValidateRecipientBank(db, r.partner_id, candidateBankId, {
      invoiceBankId: r.partner_bank_id,
      companyId: r.company_id ?? 1,
      allowOverride: !paymentId && partnerBankId != null,
    });
  }
  // Anything paid above the amount due stays on the partner's account as an outstanding credit.
  const excess = excessAmount != null ? docRound(excessAmount) : docRound(amount - value);
  const sale = isInbound(r);
  const counterpartCode = invoiceCounterpartAccount(db, r);
  const companyId = r.company_id ?? 1;
  const payDefaults = partnerPaymentMethodDefaults(db, r.partner_id, sale ? 'inbound' : 'outbound', companyId);
  const resolvedPayJournal = payJournal ?? (!paymentId && !directBank && !liquidityAccountId && !statementLineId ? (withholdOnly ? search(db, 'account.journal').find((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === companyId))?.id ?? payDefaults.journal_id : payDefaults.journal_id) : undefined);
  const selectedJ = resolvedPayJournal ? read(db, 'account.journal', resolvedPayJournal) : null;
  const via = withholdOnly && selectedJ?.type === 'general' && selectedJ.active !== false && (!selectedJ.company_id || selectedJ.company_id === companyId)
    ? { id: selectedJ.id, code: selectedJ.code, accountId: null }
    : paymentJournal(db, resolvedPayJournal, companyId);
  const journal = read(db, 'account.journal', via.id);
  const chosenMethodLineId = paymentMethodLineId ?? null;
  const methodLineId = withholdOnly && journal?.type === 'general'
    ? null
    : (payRec?.payment_method_line_id
      ?? chosenMethodLineId
      ?? (via.id === payDefaults.journal_id
        ? payDefaults.payment_method_line_id
        : partnerPaymentMethodDefaults(db, r.partner_id, sale ? 'inbound' : 'outbound', companyId, { journalId: via.id }).payment_method_line_id));
  // Odoo 20: no outstanding account means no entry; the payment waits for the bank match of the document.
  if (noEntry && !withholdOnly && !directBank && !liquidityAccountId && !statementLineId
    && effectiveWithhold === 'payment' && !rawWhLines.length && noEntryPaymentAllowed(db, journal, companyId, sale, methodLineId)) {
    if (excess > 0) throw new Error('A payment without a journal entry cannot exceed the amount due');
    if (pendingNoEntryPayments(db, r).length) throw new Error('Match the payments of this document with the bank, or cancel them, before registering another');
    const enteredTotal = isForeignPayment ? roundCurrency(payAmount, payCurr) : value;
    const draftName = paymentId ? read(db, 'account.payment', paymentId)?.name : null;
    const noEntryName = draftName && draftName !== '/' ? draftName : nextName(db, 'account.payment', `P${journal.code}/${date.slice(0, 4)}/`);
    const record = { state: 'posted', company_id: companyId, currency_id: isForeignPayment ? payCurrId : (r.currency_id ?? null), move_id: null, outstanding_account_id: null, journal_id: via.id, ...(methodLineId ? { payment_method_line_id: methodLineId } : {}), invoice_id: r.id, partner_id: r.partner_id, amount: enteredTotal, unapplied: 0, date, payment_type: sale ? 'inbound' : 'outbound', partner_type: isPurchase(r) ? 'supplier' : 'customer', memo: memo !== undefined ? memo : (r.name || ''), withhold: 'payment', withholding_line_ids: [], name: noEntryName, ...(checkNumber != null ? { check_number: checkNumber } : {}), ...(recipientBankId ? { partner_bank_id: recipientBankId } : {}) };
    const saved = paymentId ? write(db, 'account.payment', paymentId, record) : create(db, 'account.payment', record).db;
    return postNote(saved, 'account.move', id, `Payment ${noEntryName} of ${documentMoney(db, record, enteredTotal)} registered without a journal entry`);
  }
  const outstanding = withholdOnly || directBank || liquidityAccountId ? null : outstandingAccount(db, journal, companyId, sale, methodLineId);
  const liquidity = withholdOnly ? null : (liquidityAccountId ?? outstanding ?? via.accountId);
  const allocatedPay = isForeignPayment ? paymentCurrencyAmount(db, r, value, date, payCurrId) : value;
  const payOverpayment = isForeignPayment && excess > 0
    ? roundCurrency(Math.max(0, payAmount - allocatedPay), payCurr)
    : 0;
  const extra = excess > 0
    ? (isForeignPayment
      ? (payOverpayment > 0 ? toCompany(db, payCurrId, payOverpayment, date, r.company_id) : 0)
      : companyRound(toCompany(db, r.currency_id, value + excess, date, r.company_id) - (bookedShare ?? toCompany(db, r.currency_id, value, date, r.company_id))))
    : 0;
  // Bank moves at today's rate from the entered payment amount; the receivable/payable moves at the invoice rate.
  const totalBank = bookedShare ?? (isForeignPayment
    ? toCompany(db, payCurrId, payAmount, date, r.company_id)
    : toCompany(db, r.currency_id, value + excess, date, r.company_id));
  const bank = bookedShare ?? companyRound(totalBank - extra);
  // The last payment clears exactly what is left on the receivable/payable, so no cent stays behind.
  const final = value >= residual(r, db);
  const open = settlementCompanyAmount(db, r, value);
  const diff = companyRound(sale ? bank - open : open - bank);
  const fx = exchangeLines(db, r.company_id, diff);
  const enteredPayTotal = isForeignPayment ? roundCurrency(payAmount, payCurr) : docRound(value + excess);
  const { db: dbAfterWh, entryLines: whEntryLines, resolvedLines: resolvedWhLines, whTotalDoc, whTotalComp } = buildWithholdingJournalItems(db, {
    companyId,
    date,
    partnerId: r.partner_id,
    partnerType: isPurchase(r) ? 'supplier' : 'customer',
    inbound: sale,
    isRefund: isRefund(r),
    currencyId: payCurrId,
    journal,
    liquidityAccountId: liquidity,
    outstandingAccountId: outstanding,
    withhold: effectiveWithhold,
    lines: rawWhLines,
    consumeSequences: true,
  });
  const payStep = Number(payCurr?.rounding ?? 0.01);
  if (withholdOnly) {
    if (!resolvedWhLines.length) throw new Error('Withhold Only requires at least one withholding line');
    if (Math.abs(whTotalDoc - enteredPayTotal) > payStep + 1e-9) {
      throw new Error('In Withhold Only mode, total withheld amount must equal the payment amount');
    }
  } else if (whTotalDoc > enteredPayTotal + payStep + 1e-9) {
    throw new Error('Total withholding amount cannot exceed the payment amount');
  }
  const netBankComp = withholdOnly ? 0 : Math.max(0, companyRound((bank + extra) - whTotalComp));
  const netDocTotal = withholdOnly
    ? 0
    : Math.max(0, roundCurrency(enteredPayTotal - whTotalDoc, payCurr));
  const netInvDocTotal = withholdOnly
    ? 0
    : Math.max(0, docRound((value + excess) - (isForeignPayment ? invoiceCurrencyAmount(dbAfterWh, r, whTotalDoc, date, payCurrId) : whTotalDoc)));
  const companyCurrId = companyCurrencyRecord(dbAfterWh, r.company_id)?.id;
  const foreign = !!r.currency_id && r.currency_id !== companyCurrId;
  const foreignAmount = (val) => foreign ? { currency_id: r.currency_id, amount_currency: docRound(val) } : {};
  const liquidityCurrId = liquidityLineCurrencyId(dbAfterWh, journal, liquidity, payCurrId, r.company_id, {
    allowPayCurrency: Boolean(outstanding && liquidity === outstanding),
  });
  const usePayCurrOnOutstanding = Boolean(!journal?.currency_id && liquidityCurrId && liquidityCurrId === payCurrId);
  const liquidityForeignAmount = (sign, docVal) => liquidityForeignFields(dbAfterWh, {
    currencyId: liquidityCurrId,
    companyAmount: netBankComp * sign,
    date,
    companyId: r.company_id,
    docAmount: (usePayCurrOnOutstanding || isForeignPayment) && liquidityCurrId === payCurrId
      ? roundCurrency(sign * netDocTotal, payCurr)
      : (foreign && liquidityCurrId === r.currency_id ? docRound(sign * docVal) : null),
  });
  const credit = excess > 0 ? [sale ? { account: counterpartCode, credit: extra, partner_id: r.partner_id, name: 'Outstanding credit', ...foreignAmount(-excess) } : { account: counterpartCode, debit: extra, partner_id: r.partner_id, name: 'Outstanding credit', ...foreignAmount(excess) }] : [];
  const liquidityLines = (withholdOnly || netBankComp <= 0)
    ? []
    : (sale
      ? [{ account: liquidity, debit: netBankComp, partner_id: r.partner_id, ...liquidityForeignAmount(1, netInvDocTotal) }]
      : [{ account: liquidity, credit: netBankComp, partner_id: r.partner_id, ...liquidityForeignAmount(-1, netInvDocTotal) }]);
  const { db: withEntry, id: paymentMove } = postEntry(dbAfterWh, {
    journal: via.code, journal_id: journal?.id, date, ref: `Payment ${r.name}`, company: read(dbAfterWh, 'res.company', companyId) ? companyId : null,
    archivedOriginIds: [r.id],
    lines: sale
      ? [...liquidityLines, { account: counterpartCode, credit: open, partner_id: r.partner_id, ...foreignAmount(-value) }, ...credit, ...whEntryLines, ...fx]
      : [{ account: counterpartCode, debit: open, partner_id: r.partner_id, ...foreignAmount(value) }, ...credit, ...liquidityLines, ...whEntryLines, ...fx],
  });
  const paymentMemo = memo !== undefined ? memo : (r.name || '');
  const record = { state: 'posted', company_id: companyId, currency_id: isForeignPayment ? payCurrId : (r.currency_id ?? null), move_id: paymentMove, outstanding_account_id: liquidityAccountId ?? outstanding, journal_id: via.id, ...(methodLineId ? { payment_method_line_id: methodLineId } : {}), invoice_id: r.id, partner_id: r.partner_id, amount: enteredPayTotal, unapplied: extra, date, payment_type: sale ? 'inbound' : 'outbound', partner_type: isPurchase(r) ? 'supplier' : 'customer', memo: paymentMemo, withhold: effectiveWithhold, withholding_line_ids: resolvedWhLines, ...(checkNumber != null ? { check_number: checkNumber } : {}), ...(recipientBankId ? { partner_bank_id: recipientBankId } : {}) };
  const draftName = paymentId ? read(withEntry, 'account.payment', paymentId)?.name : null;
  const moveName = read(withEntry, 'account.move', paymentMove).name;
  const name = draftName && draftName !== '/' ? draftName : paymentName(withEntry, journal, date, moveName);
  const withPayment = paymentId
    ? write(withEntry, 'account.payment', paymentId, { ...record, name })
    : create(withEntry, 'account.payment', { ...record, name }).db;
  const payLineIndex = sale ? liquidityLines.length : 0;
  const linked = createDocumentPartialLinks(withPayment, {
    docId: id,
    settleMoveId: paymentMove,
    settleLineIndex: payLineIndex,
    docAmount: value,
    companyAmount: open,
    settleCompanyAmount: open,
    date,
  });
  const next = appendDocumentSettlement(linked.db, id, {
    amount: value,
    moveId: paymentMove,
    date,
    companyAmount: open,
    paymentCompanyAmount: bank,
    partialReconcileId: linked.partialIds[0],
    partialReconcileIds: linked.partialIds,
    final,
    note: `Payment of ${documentMoney(linked.db, r, value)} registered`,
  }).db;
  return excess > 0 ? postNote(next, 'account.move', id, `${documentMoney(next, r, excess)} paid above the amount due kept as an outstanding credit`) : next;
}

/**
 * Append a settlement row onto a posted document (`account.move`), releasing cash-basis taxes,
 * updating `amount_paid` and `payment_date`, and optionally consuming an unapplied payment credit.
 */
export function appendDocumentSettlement(db, docId, {
  amount,
  moveId,
  date,
  companyAmount,
  paymentCompanyAmount = null,
  paymentMoveId = null,
  paymentFxMoveId = null,
  reciprocalRowId = null,
  lineIndex = null,
  partialReconcileId = null,
  partialReconcileIds = null,
  partnerBankId = null,
  discount = false,
  final = null,
  releaseCashBasisTaxes = true,
  consumePayment = false,
  note = null,
} = {}) {
  const doc = read(db, 'account.move', docId);
  const docCurr = documentCurrency(db, doc);
  const docRound = (n) => roundCurrency(n, docCurr);
  const value = docRound(amount);
  const openDoc = residual(doc, db);
  const docTotal = total(doc, db);
  const isFinal = final ?? (value >= openDoc);
  let next = db;
  let cashBasisMoveId = null;
  if (releaseCashBasisTaxes) {
    const release = releaseCashBasis(next, doc, docTotal ? value / docTotal : 0, date, { final: isFinal });
    next = release.db;
    cashBasisMoveId = release.id;
  }
  const resolvedCompanyAmount = companyAmount !== undefined && companyAmount !== null
    ? companyAmount
    : (consumePayment ? settlementCompanyAmount(next, doc, value) : undefined);
  let resolvedPayCompanyAmount = paymentCompanyAmount;
  if (consumePayment) {
    const linkedPay = search(next, 'account.payment').find((p) => p.move_id === moveId && p.state === 'posted');
    if (linkedPay && Number(linkedPay.unapplied) > 0) {
      const ownCurr = companyCurrencyRecord(next, doc.company_id);
      const roundOwn = (n) => roundCurrency(n, ownCurr);
      const taken = Math.min(roundOwn(Number(linkedPay.unapplied)), roundOwn(resolvedCompanyAmount));
      if (resolvedPayCompanyAmount == null) resolvedPayCompanyAmount = taken;
      next = write(next, 'account.payment', linkedPay.id, {
        unapplied: Math.max(0, roundOwn(Number(linkedPay.unapplied) - taken)),
      });
    }
  }
  const freshDoc = read(next, 'account.move', docId);
  const existingRows = freshDoc.payments ?? [];
  const maxId = existingRows.reduce((max, r) => (typeof r.id === 'number' && r.id > max ? r.id : max), 0);
  const rowId = maxId + 1;
  const row = {
    id: rowId,
    date,
    amount: value,
    move_id: moveId,
    ...(paymentMoveId != null ? { payment_move_id: paymentMoveId } : {}),
    ...(resolvedCompanyAmount !== undefined ? { company_amount: resolvedCompanyAmount } : {}),
    ...(resolvedPayCompanyAmount != null ? { payment_company_amount: resolvedPayCompanyAmount } : {}),
    ...(paymentFxMoveId != null ? { payment_fx_move_id: paymentFxMoveId } : {}),
    ...(reciprocalRowId != null ? { reciprocal_row_id: reciprocalRowId } : {}),
    cash_basis_move_id: cashBasisMoveId,
    ...(Number.isInteger(lineIndex) ? { line_index: lineIndex } : {}),
    ...(partialReconcileId != null ? { partial_reconcile_id: partialReconcileId } : {}),
    ...(Array.isArray(partialReconcileIds) && partialReconcileIds.length > 1 ? { partial_reconcile_ids: partialReconcileIds } : {}),
    ...(discount ? { discount: true } : {}),
  };
  next = write(next, 'account.move', docId, {
    amount_paid: docRound((Number(freshDoc.amount_paid) || 0) + value),
    payment_date: date,
    payments: [...(freshDoc.payments ?? []), row],
    ...(!freshDoc.partner_bank_id && partnerBankId ? { partner_bank_id: partnerBankId } : {}),
  });
  if (note) next = postNote(next, 'account.move', docId, note);
  return { db: next, cashBasisMoveId, rowId };
}

/** Settle a document with an explicitly chosen company-currency write-off. */
export function settleWriteoff(db, invoiceId, amount, companyAmount, date, { accountId: writeoffAccount, label, journalId: journal, lineIndex = null, analyticDistribution = null, acceptBookedRatio = false } = {}) {
  const invoice = read(db, 'account.move', invoiceId);
  if (!invoice || invoice.state !== 'posted' || !isInvoice(invoice) || !Number.isFinite(Number(amount)) || !(amount > 0) || amount > residual(invoice, db)) throw new Error('Write-off exceeds the remaining invoice');
  const docRound = (n) => roundCurrency(n, documentCurrency(db, invoice));
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, invoice.company_id));
  amount = docRound(amount);
  if (!acceptBookedRatio && (!Number.isFinite(Number(companyAmount)) || !(companyAmount > 0) || toCompany(db, invoice.currency_id, amount, date, invoice.company_id) !== companyRound(companyAmount))) throw new Error('Invalid write-off amount in company currency');
  if (acceptBookedRatio && (!Number.isFinite(Number(companyAmount)) || !(companyAmount > 0))) throw new Error('Invalid write-off amount in company currency');
  const account = read(db, 'account.account', writeoffAccount);
  if (!eligibleCounterpart(account, invoice.company_id ?? 1)) {
    if (!account || !accountInCompany(account, invoice.company_id ?? 1)) throw new Error('Write-off account belongs to another company or does not exist');
    const retired = retiredLineAccountError(account);
    if (retired) throw new Error(retired);
    throw new Error('Select a valid counterpart account for this company');
  }
  if (!String(label ?? '').trim()) throw new Error('Set a write-off label');
  const incoming = isInbound(invoice);
  const counterpart = invoiceCounterpartAccount(db, invoice);
  const open = settlementCompanyAmount(db, invoice, amount);
  const diff = companyRound(incoming ? companyAmount - open : open - companyAmount);
  const fx = exchangeLines(db, invoice.company_id, diff);
  const partner_id = invoice.partner_id;
  const via = paymentJournal(db, journal, invoice.company_id ?? 1);
  const analytic = analyticDistribution ? { analytic_distribution: analyticDistribution } : {};
  const booked = postEntry(db, { journal: via.code, journal_id: via.id, company: invoice.company_id ?? 1, date, ref: label, archivedOriginIds: [invoice.id],
    lines: incoming
      ? [{ account: writeoffAccount, debit: companyAmount, partner_id, name: label, ...analytic }, { account: counterpart, credit: open, partner_id }, ...fx]
      : [{ account: counterpart, debit: open, partner_id }, { account: writeoffAccount, credit: companyAmount, partner_id, name: label, ...analytic }, ...fx] });
  const woLineIndex = incoming ? 1 : 0;
  const linked = createDocumentPartialLinks(booked.db, {
    docId: invoiceId,
    lineIndex,
    settleMoveId: booked.id,
    settleLineIndex: woLineIndex,
    docAmount: amount,
    companyAmount: open,
    settleCompanyAmount: open,
    date,
  });
  const settled = appendDocumentSettlement(linked.db, invoiceId, {
    amount,
    moveId: booked.id,
    date,
    companyAmount: open,
    lineIndex,
    partialReconcileId: linked.partialIds[0],
    partialReconcileIds: linked.partialIds,
  });
  return { db: settled.db, id: booked.id };
}

// useInTaxClosing is true, false, or null for releases posted before the closing flag existed.
const releasedTaxKey = (account, taxId, name, tags = [], useInTaxClosing = true, origin = null) => taxId != null
  ? JSON.stringify([account, taxId, [...tags].sort((a, b) => a - b), useInTaxClosing, origin])
  : `${account}:${name ?? ''}${tags.length ? `:${[...tags].sort((a, b) => a - b).join(',')}` : ''}${useInTaxClosing == null ? '' : `:${useInTaxClosing ? 1 : 0}`}`;

/** Tax and base already released for an invoice. */
const releasedTaxes = (db, r, excludeMoveId = null) => {
  const taxes = new Map();
  const bases = new Map();
  const legacyTagBases = new Map();
  for (const m of db.records['account.move'] ?? []) {
    if (m.id === excludeMoveId || m.cash_basis_origin_move_id !== r.id || (m.company_id ?? 1) !== (r.company_id ?? 1) || m.state !== 'posted') continue;
    const isLegacyMove = isLegacyCashBasisRelease(m);
    for (const l of m.line_ids ?? []) {
      const code = l.account_id;
      const zeroTax = !(Number(l.debit) || Number(l.credit));
      // Signed bases (and older zero-amount bases) include the refund direction.
      // Legacy nonzero reversals retain the original unsigned base, so undo it here.
      const base = (Number(l.tax_base) || 0) * ((l.tax_base_signed || zeroTax) && isRefund(r) ? -1 : 1)
        * (!l.tax_base_signed && !zeroTax && m.reversed_entry_id ? -1 : 1);
      if (l.tax_grid_base) {
        for (const tagId of l.tax_tag_ids ?? []) {
          const key = `${code}:${tagId}`;
          bases.set(key, (bases.get(key) ?? 0) + base);
        }
      } else {
        const key = releasedTaxKey(code, l.tax_id, l.tax_name, l.tax_tag_ids, l.use_in_tax_closing ?? null, Object.hasOwn(l, 'group_tax_id') ? l.group_tax_id : 'unclassified');
        const previous = taxes.get(key) ?? { amount: 0, base: 0 };
        const amount = ((!isPurchase(r) !== isRefund(r)) ? 1 : -1) * ((Number(l.credit) || 0) - (Number(l.debit) || 0));
        taxes.set(key, { amount: previous.amount + amount, base: previous.base + base });
        if (isLegacyMove && l.tax_grid_release && l.tax_name && !l.tax_zero && l.tax_side) {
          for (const tagId of l.tax_tag_ids ?? []) {
            legacyTagBases.set(tagId, (legacyTagBases.get(tagId) ?? 0) + base);
          }
        }
      }
    }
  }
  return { taxes, bases, legacyTagBases };
};

/**
 * Cash-basis taxes become due in proportion to what was paid: moved from the transition account to the tax account.
 * The final payment releases whatever is left, so the transition account ends at zero.
 */
export function releaseCashBasis(db, r, share, date, { final = false } = {}) {
  const sale = !isPurchase(r);
  // A refund carries the tax the other way round: its release reverses the invoice's.
  const refund = isRefund(r);
  const released = final ? releasedTaxes(db, r) : null;
  const companyCurrency = companyCurrencyRecord(db, r.company_id);
  const companyRound = (n) => roundCurrency(n, companyCurrency);
  const roundingMethod = companyRoundingMethod(db, r.company_id);
  const side = refund ? 'refund' : 'invoice';
  const cashBasisRate = r.invoice_currency_rate != null && Number(r.invoice_currency_rate) > 0
    ? Number(r.invoice_currency_rate)
    : rateAt(db, r.currency_id, r.taxable_supply_date || r.invoice_date || date, r.company_id);
  const { taxes: rawTaxGroups, bases: baseGroups } = cashBasisGroups(r.invoice_line_ids, cashBasisRate, documentCurrency(db, r), companyCurrency, {
    roundingMethod,
    side,
    lineAccount: (line) => invoiceLineAccount(db, r, line),
    mapAccount: (id) => mapAccount(db, r.fiscal_position_id, id),
  });
  const groups = rawTaxGroups.map((g) => ({ ...g, account: configuredAccount(db, g.account_id, r.company_id, 'tax repartition', g.tax_name || 'the tax', { allowArchived: true }) }));
  // The posted transition line combines repartition accounts. Allocate its actual amount back to
  // the release accounts, preserving each child, originator and tag bucket independently.
  // Unpaid tax sits on the account the document was posted with: its cash basis tax lines carry no tax side.
  // Releases clear that account even if the tax's transition account changed since (Odoo releases the posted lines).
  const postedTransition = (taxId) => (postedCashBasis(r, taxId) ? (r.line_ids ?? []).find((line) => line.tax_name && !line.tax_side && line.tax_id === taxId)?.account_id : null)
    ?? cashBasisTransitionAccount(db, taxId, r.company_id, { allowArchived: true });
  const bucket = (item) => JSON.stringify([item.tax_id ?? null, item.group_tax_id ?? null, [...(item.tax_tag_ids ?? [])].sort((a, b) => a - b)]);
  const buckets = new Map();
  for (const group of groups) {
    const key = bucket(group);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(group);
  }
  for (const [key, entries] of buckets) {
    const transition = postedTransition(entries[0].tax_id);
    const posted = (r.line_ids ?? []).filter((line) => line.account_id === transition && line.tax_name && bucket(line) === key);
    if (!posted.length) continue;
    const target = companyRound(posted.reduce((sum, line) => sum + ((sale !== refund) ? 1 : -1) * ((Number(line.credit) || 0) - (Number(line.debit) || 0)), 0));
    // Allocate positive and negative shares separately so offsetting repartitions retain their signs.
    const positive = entries.filter((entry) => entry.raw_document_amount > 0);
    const negative = entries.filter((entry) => entry.raw_document_amount < 0);
    let positiveTotal = companyRound(positive.reduce((sum, entry) => sum + entry.raw_document_amount, 0) / cashBasisRate);
    let negativeTotal = companyRound(-negative.reduce((sum, entry) => sum + entry.raw_document_amount, 0) / cashBasisRate);
    const residual = companyRound(target - positiveTotal + negativeTotal);
    if (residual > 0) {
      if (positive.length) positiveTotal = companyRound(positiveTotal + residual);
      else negativeTotal = companyRound(negativeTotal - residual);
    } else if (residual < 0) {
      if (negative.length) negativeTotal = companyRound(negativeTotal - residual);
      else positiveTotal = companyRound(positiveTotal + residual);
    }
    for (const [items, amount] of [[positive, positiveTotal], [negative, -negativeTotal]]) {
      if (!items.length) continue;
      const portions = allocateCents(amount, items.map((entry) => Math.abs(entry.raw_document_amount)), companyCurrency);
      items.forEach((entry, index) => { entry.amount = portions[index]; });
    }
  }
  const allocatePrior = (value, matches, current) => {
    const candidates = groups.filter(matches);
    const totalAmount = candidates.reduce((sum, item) => sum + item.amount, 0);
    if (!totalAmount) return candidates[0] === current ? value : 0;
    let prefix = 0;
    for (const item of candidates) {
      const previous = prefix;
      prefix += item.amount;
      if (item === current) return companyRound(companyRound(value * prefix / totalAmount) - companyRound(value * previous / totalAmount));
    }
    return 0;
  };
  const due = groups.map((g) => {
    // Older releases were not tagged; allocate their account total across its taxes.
    const origin = g.group_tax_id ?? null;
    const tagged = final ? released.taxes.get(releasedTaxKey(g.account, g.tax_id, g.tax_name, g.tax_tag_ids, g.use_in_tax_closing === true, origin)) : null;
    // Releases posted before the closing flag existed carry no flag; share them across the groups that differ only by the flag.
    const unflaggedKey = releasedTaxKey(g.account, g.tax_id, g.tax_name, g.tax_tag_ids, null, origin);
    const unflagged = final && unflaggedKey !== `${g.account}:` ? released.taxes.get(unflaggedKey) : null;
    const sameTax = (x) => releasedTaxKey(x.account, x.tax_id, x.tax_name, x.tax_tag_ids, null, x.group_tax_id ?? null) === unflaggedKey;
    const sameChild = (x) => releasedTaxKey(x.account, x.tax_id, x.tax_name, x.tax_tag_ids, null, 'unclassified') === releasedTaxKey(g.account, g.tax_id, g.tax_name, g.tax_tag_ids, null, 'unclassified');
    const sameFlag = (x) => sameChild(x) && (x.use_in_tax_closing === true) === (g.use_in_tax_closing === true);
    const unclassified = final && g.tax_id != null ? released.taxes.get(releasedTaxKey(g.account, g.tax_id, g.tax_name, g.tax_tag_ids, g.use_in_tax_closing === true, 'unclassified')) : null;
    const unclassifiedUnflagged = final && g.tax_id != null ? released.taxes.get(releasedTaxKey(g.account, g.tax_id, g.tax_name, g.tax_tag_ids, null, 'unclassified')) : null;
    const legacy = final ? released.taxes.get(`${g.account}:`) : null;
    const accountMatch = (x) => x.account === g.account;
    const priorOf = (key) => (tagged?.[key] ?? 0) + allocatePrior(unflagged?.[key] ?? 0, sameTax, g) + allocatePrior(unclassified?.[key] ?? 0, sameFlag, g) + allocatePrior(unclassifiedUnflagged?.[key] ?? 0, sameChild, g) + allocatePrior(legacy?.[key] ?? 0, accountMatch, g);
    const prior = priorOf('amount');
    const priorBase = priorOf('base');
    return { ...g, amount: companyRound(final ? g.amount - prior : g.amount * Math.abs(share)), base: companyRound(final ? g.base - priorBase : g.base * share) };
  })
    .filter((g) => g.amount || g.base);
  if (!due.length && !baseGroups.length) return { db, id: null };
  // The released tax lands on the tax account tagged with its tax and base, so the return counts it when paid.
  const lines = due.flatMap(({ account, amount, base, tax_id, group_tax_id, tax_name, tax_tag_ids, use_in_tax_closing }) => {
    // The base is signed independently of the tax amount, including reversals and refunds.
    const transition = postedTransition(tax_id);
    const tax = { account_id: account, partner_id: r.partner_id, name: tax_name, tax_id, group_tax_id: group_tax_id ?? null, tax_name, tax_tag_ids, tax_grid_release: true, tax_base: refund ? -base : base, tax_base_signed: true, tax_side: sale ? 'sale' : 'purchase', use_in_tax_closing: use_in_tax_closing === true };
    const value = Math.abs(amount);
    return ((sale !== refund) === (share > 0)) !== (amount < 0)
      ? [{ account: transition, debit: value, partner_id: r.partner_id, use_in_tax_closing: false }, { ...tax, credit: value }]
      : [{ ...tax, debit: value }, { account: transition, credit: value, partner_id: r.partner_id, use_in_tax_closing: false }];
  });
  const remainingLegacyByTag = final ? new Map(released.legacyTagBases) : null;
  const dueBases = final
    ? baseGroups.flatMap((bg) => {
        const baseAccount = bg.account_id ?? (bg.tax_id ? postedTransition(bg.tax_id) : null);
        const byAmount = new Map();
        for (const tagId of bg.tax_tag_ids ?? []) {
          const priorGrid = released.bases.get(`${baseAccount}:${tagId}`) ?? 0;
          const remainingAfterGrid = companyRound(bg.base - priorGrid);
          const legacyAvailable = remainingLegacyByTag.get(tagId) ?? 0;
          const consumed = remainingAfterGrid > 0 && legacyAvailable > 0
            ? Math.min(remainingAfterGrid, legacyAvailable)
            : remainingAfterGrid < 0 && legacyAvailable < 0
              ? Math.max(remainingAfterGrid, legacyAvailable)
              : 0;
          remainingLegacyByTag.set(tagId, companyRound(legacyAvailable - consumed));
          const dueBase = companyRound(remainingAfterGrid - consumed);
          if (!dueBase) continue;
          if (!byAmount.has(dueBase)) byAmount.set(dueBase, []);
          byAmount.get(dueBase).push(tagId);
        }
        return [...byAmount.entries()].map(([base, tax_tag_ids]) => ({ ...bg, account_id: baseAccount, tax_tag_ids, base }));
      })
    : baseGroups.map((bg) => {
        const baseAccount = bg.account_id ?? (bg.tax_id ? postedTransition(bg.tax_id) : null);
        return { ...bg, account_id: baseAccount, base: companyRound(bg.base * share) };
      }).filter((bg) => bg.base);
  if (!lines.length && !dueBases.length) return { db, id: null };
  const baseLines = dueBases.map((bg) => ({
    account_id: bg.account_id,
    partner_id: r.partner_id,
    name: bg.tax_name || 'Cash basis base',
    tax_id: bg.tax_id ?? null,
    ...(bg.tax_ids?.length ? { tax_ids: bg.tax_ids } : {}),
    tax_name: bg.tax_name || 'Cash basis base',
    tax_tag_ids: bg.tax_tag_ids,
    tax_grid_base: true,
    tax_grid_release: true,
    tax_base: refund ? -bg.base : bg.base,
    tax_base_signed: true,
    tax_side: sale ? 'sale' : 'purchase',
    debit: 0,
    credit: 0,
  }));
  const company = read(db, 'res.company', r.company_id ?? 1);
  const companyId = company ? company.id : null;
  // Configured cash basis journal, then the company's default general journal; companies with neither keep the legacy MISC journal.
  const cashBasisJournalId = company?.tax_cash_basis_journal_id
    || resolveDocumentJournal(db, { move_type: 'entry', company_id: companyId ?? 1 })?.id
    || 'MISC';
  const posted = postEntry(db, {
    journal: cashBasisJournalId,
    date,
    ref: `Cash basis taxes ${r.name}`,
    lines: [...lines, ...baseLines],
    company: companyId,
    system_generated: true,
    archivedOriginIds: [r.id],
    includeCashBasisTargets: true,
    tax_origin_move_id: r.id,
    cash_basis_origin_move_id: r.id,
  });
  return { ...posted, db: write(posted.db, 'account.move', posted.id, { cash_basis_origin_move_id: r.id, cash_basis_base_grid: true }) };
}

/** Draft, full refund, or full refund + new draft copy reversing a posted invoice or bill. */
export function creditNote(db, r, options = {}) {
  if (!r || r.state !== 'posted' || !['out_invoice', 'in_invoice'].includes(r.move_type)) {
    throw new Error('Only posted invoices and vendor bills can be credited');
  }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const method = opts.refund_method ?? opts.method ?? 'refund';
  if (!['refund', 'cancel', 'modify'].includes(method)) {
    throw new Error('Choose a valid credit note method');
  }
  const purchase = isPurchase(r);
  const docCurr = documentCurrency(db, r);
  const credited = creditNotesOf(db, r.id).reduce((s, m) => s + total(m, db), 0);
  if (roundCurrency(credited, docCurr) >= roundCurrency(total(r, db), docCurr)) throw new Error(`${r.name} is already fully credited`);
  if (['cancel', 'modify'].includes(method) && roundCurrency(credited, docCurr) > 0) {
    throw new Error('Full refund and modify require an invoice with no existing credit notes');
  }
  const date = opts.date ?? opts.invoice_date ?? today();
  if (!validDate(date)) {
    throw new Error('Enter a valid credit note date');
  }
  if (date < (r.invoice_date ?? '')) {
    throw new Error('Credit note date cannot be before the invoice date');
  }
  const journalIdVal = opts.journal_id ?? null;
  if (journalIdVal) {
    const journalErr = moveJournalError(db, { move_type: purchase ? 'in_refund' : 'out_refund', company_id: r.company_id, journal_id: journalIdVal }, { journal_id: journalIdVal });
    if (journalErr) throw new Error(journalErr);
  }
  ({ db, move: r } = storeInvoiceLineIds(db, r));
  const reason = String(opts.reason ?? '').trim();
  const ref = reason ? `Reversal of ${r.name}, ${reason}` : `Reversal of ${r.name}`;
  const { db: next, id } = create(db, 'account.move', {
    move_type: purchase ? 'in_refund' : 'out_refund',
    partner_id: r.partner_id,
    ...(journalIdVal ? { journal_id: journalIdVal } : {}),
    invoice_origin: r.name,
    invoice_date: date,
    invoice_date_due: date,
    reversed_entry_id: r.id,
    is_storno: Boolean(read(db, 'res.company', r.company_id ?? 1)?.account_storno),
    sale_id: r.sale_id ?? null,
    purchase_id: r.purchase_id ?? null,
    company_id: r.company_id,
    invoice_line_ids: copyInvoiceLines(r.invoice_line_ids, { sourceCredit: true }),
    ref,
    currency_id: r.currency_id ?? null,
    fiscal_position_id: r.fiscal_position_id ?? null,
    ...(r.invoice_cash_rounding_id ? { invoice_cash_rounding_id: r.invoice_cash_rounding_id } : {}),
    ...(r.delivery_date ? { delivery_date: r.delivery_date } : {}),
  }, { archivedOriginIds: [r.id] });
  let synced = syncInvoicedQty(next, read(next, 'account.move', id));
  if (method === 'refund') {
    return { db: synced, id, go: `#/accounting/${purchase ? 'refunds' : 'credit-notes'}/${id}` };
  }
  synced = postMove(synced, id);
  const origNow = read(synced, 'account.move', r.id);
  if (origNow && !origNow.inalterable_hash) {
    synced = write(synced, 'account.move', r.id, { reversal_move_id: id });
  }
  if (method === 'cancel') {
    return { db: synced, id, go: `#/accounting/${purchase ? 'refunds' : 'credit-notes'}/${id}` };
  }
  const term = r.invoice_payment_term_id ? read(synced, 'account.payment.term', r.invoice_payment_term_id) : null;
  const due = term ? dueDate(term, date) : date;
  const draft = create(synced, 'account.move', {
    move_type: r.move_type,
    partner_id: r.partner_id,
    ...(journalIdVal ? { journal_id: journalIdVal } : {}),
    invoice_origin: r.invoice_origin || r.name,
    invoice_date: date,
    invoice_date_due: due,
    ...(r.invoice_payment_term_id ? { invoice_payment_term_id: r.invoice_payment_term_id } : {}),
    ...(r.invoice_cash_rounding_id ? { invoice_cash_rounding_id: r.invoice_cash_rounding_id } : {}),
    ...(r.incoterm_id ? { incoterm_id: r.incoterm_id } : {}),
    ...(r.incoterm_location ? { incoterm_location: r.incoterm_location } : {}),
    ...(r.delivery_date ? { delivery_date: r.delivery_date } : {}),
    sale_id: r.sale_id ?? null,
    purchase_id: r.purchase_id ?? null,
    company_id: r.company_id,
    currency_id: r.currency_id ?? null,
    fiscal_position_id: r.fiscal_position_id ?? null,
    ref: r.ref ?? '',
    invoice_line_ids: copyInvoiceLines(r.invoice_line_ids),
  }, { archivedOriginIds: [r.id] });
  const finalDb = syncInvoicedQty(draft.db, read(draft.db, 'account.move', draft.id));
  return { db: finalDb, id: draft.id, credit_note_id: id, go: `#/accounting/${purchase ? 'bills' : 'invoices'}/${draft.id}` };
}

/** Correct an issued credit with a fresh debit invoice; never reopen or erase its historical settlement. */
export function correctCreditNote(db, note) {
  if (note.state !== 'posted' || !isRefund(note)) throw new Error('Only posted credit notes can be corrected');
  if ((db.records['account.move'] ?? []).some((m) => m.correction_of_id === note.id && m.state !== 'cancel')) throw new Error('This credit note already has a correction');
  const purchase = isPurchase(note);
  const out = create(db, 'account.move', {
    move_type: purchase ? 'in_invoice' : 'out_invoice', correction_of_id: note.id, company_id: note.company_id,
    partner_id: note.partner_id, currency_id: note.currency_id ?? null, fiscal_position_id: note.fiscal_position_id ?? null,
    invoice_origin: note.name, ref: `Correction of ${note.name}`, invoice_date: today(), invoice_date_due: today(),
    invoice_line_ids: copyInvoiceLines(note.invoice_line_ids, {
      sourceCredit: true, stripOrderLinks: true,
    }),
  }, { archivedOriginIds: [note.id] });
  return { db: postNote(out.db, 'account.move', note.id, `Correction invoice drafted for ${note.name}`), go: `#/accounting/${purchase ? 'bills' : 'invoices'}/${out.id}` };
}

/**
 * Draft debit note documenting additional debt on a posted customer invoice or vendor bill:
 * the reason, date, journal and whether the invoice lines are copied are all the caller's choice.
 * The note stays a draft for the user to adjust and confirm; order-line links are stripped so the
 * original's invoiced quantities are never double-counted.
 */
export function debitNote(db, r, options = {}) {
  if (!r || r.state !== 'posted' || !['out_invoice', 'in_invoice'].includes(r.move_type)) {
    throw new Error('Only posted invoices and vendor bills can be debited');
  }
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const copyLines = opts.copy_lines ?? true;
  const date = opts.date ?? today();
  if (!validDate(date)) {
    throw new Error('Enter a valid debit note date');
  }
  const journalIdVal = opts.journal_id ?? null;
  if (journalIdVal) {
    const journalErr = moveJournalError(db, { move_type: r.move_type, company_id: r.company_id, journal_id: journalIdVal }, { journal_id: journalIdVal });
    if (journalErr) throw new Error(journalErr);
  }
  const reason = String(opts.reason ?? '').trim();
  const ref = reason ? `Debit of ${r.name}, ${reason}` : `Debit of ${r.name}`;
  const { db: next, id } = create(db, 'account.move', {
    move_type: r.move_type,
    partner_id: r.partner_id,
    ...(journalIdVal ? { journal_id: journalIdVal } : {}),
    invoice_origin: r.name,
    invoice_date: date,
    invoice_date_due: date,
    debit_origin_id: r.id,
    company_id: r.company_id,
    currency_id: r.currency_id ?? null,
    fiscal_position_id: r.fiscal_position_id ?? null,
    ...(r.invoice_cash_rounding_id ? { invoice_cash_rounding_id: r.invoice_cash_rounding_id } : {}),
    // Order and rental links stay on the source: a debit note never counts as a billed rental charge (Qodo 62).
    invoice_line_ids: copyLines
      ? copyInvoiceLines(r.invoice_line_ids, {
          stripOrderLinks: true,
        })
      : [],
    ref,
  }, { archivedOriginIds: copyLines ? [r.id] : [] });
  return { db: next, id, go: `#/accounting/${isPurchase(r) ? 'bills' : 'invoices'}/${id}` };
}

/**
 * Customer preview action for account.move: renders the customer-facing view
 * without opening the browser print dialog or mutating the record.
 */
export function previewInvoice(db, r) {
  const move = typeof r === 'object' ? r : read(db, 'account.move', r);
  if (!move?.id) throw new Error('Save the document before previewing');
  if (!['out_invoice', 'out_refund'].includes(move?.move_type)) {
    throw new Error('Only customer invoices and credit notes can be previewed');
  }
  return { db, go: `#/preview/account.move/${move.id}` };
}

/** Early-payment discount available on `date` for an unpaid invoice (0 when its term has none or the window passed). */
export function discountAvailable(db, r, date = today()) {
  const term = read(db, 'account.payment.term', r.invoice_payment_term_id);
  const currency = documentCurrency(db, r);
  const roundingMethod = companyRoundingMethod(db, r?.company_id);
  const base = ['excluded', 'mixed'].includes(discountTaxComputation(term)) ? amounts(r.invoice_line_ids, currency, { roundingMethod }).untaxed : total(r, db);
  return term && !(Number(r.amount_paid) > 0) ? earlyDiscount(term, base, r.invoice_date, date, currency) : 0;
}

/** Early-payment discount applied when settling `docAmount` (in invoice currency) on `date`. */
export function appliedEarlyDiscount(db, r, docAmount, date = today()) {
  const docRound = (n) => roundCurrency(n, documentCurrency(db, r));
  const due = residual(r, db);
  const gap = docRound(due - docAmount);
  const available = discountAvailable(db, r, date);
  return gap > 0 && available > 0 && available >= gap ? docRound(gap) : 0;
}

/** Reverse the discounted share of invoice-basis taxes using their posted accounts and bases. */
function discountTaxLines(db, invoice, term, discount) {
  if (discountTaxComputation(term) !== 'included') return [];
  const share = discount / (total(invoice, db) || 1);
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, invoice.company_id));
  return (invoice.line_ids ?? []).filter((line) => line.tax_name && !line.tax_zero).map((line) => ({
    account_id: line.account_id, partner_id: invoice.partner_id, name: line.tax_name,
    debit: companyRound((Number(line.credit) || 0) * share), credit: companyRound((Number(line.debit) || 0) * share),
    tax_id: line.tax_id, ...(line.group_tax_id != null ? { group_tax_id: line.group_tax_id } : {}), tax_name: line.tax_name, tax_base: companyRound((isRefund(invoice) ? 1 : -1) * (Number(line.tax_base) || 0) * share), tax_base_signed: true,
    ...(line.tax_tag_ids?.length ? { tax_tag_ids: line.tax_tag_ids } : {}),
    ...(line.tax_side ? { tax_side: line.tax_side } : {}),
  }));
}

/** Resolve the early-payment discount account for `move`, using allocation accounts for mixed/excluded terms when configured. */
function earlyPaymentDiscountAccount(company, move, term) {
  const sale = isInbound(move);
  const fallback = sale ? company?.expense_early_payment_discount_account_id : company?.income_early_payment_discount_account_id;
  if (['mixed', 'excluded'].includes(discountTaxComputation(term))) {
    const alloc = isPurchase(move) || move?.move_type === 'in_receipt'
      ? company?.account_discount_expense_allocation_id
      : company?.account_discount_income_allocation_id;
    if (alloc) return alloc;
  }
  return fallback ?? null;
}

/** Book early payment discount for an invoice against a payment entry. */
export function bookEarlyDiscount(db, id, discount, date = today(), paymentMoveId = null) {
  const r = read(db, 'account.move', id);
  if (!(discount > 0)) return db;
  const sale = isInbound(r);
  const company = read(db, 'res.company', r.company_id ?? 1);
  const term = read(db, 'account.payment.term', r.invoice_payment_term_id);
  const discountAccount = earlyPaymentDiscountAccount(company, r, term);
  if (!discountAccount) throw new Error(`Configure the early payment discount ${sale ? 'expense' : 'income'} account on company ${company?.name ?? r.company_id ?? 1}`);
  const docRound = (n) => roundCurrency(n, documentCurrency(db, r));
  const companyRound = (n) => roundCurrency(n, companyCurrencyRecord(db, r.company_id));
  const value = settlementCompanyAmount(db, r, discount);
  const counterpart = invoiceCounterpartAccount(db, r);
  const taxes = discountTaxLines(db, r, term, discount);
  const taxValue = companyRound(taxes.reduce((sum, line) => sum + (sale ? line.debit - line.credit : line.credit - line.debit), 0));
  const share = discount / (total(r, db) || 1);
  const bases = discountTaxComputation(term) === 'included'
    ? (r.line_ids ?? []).filter((line) => line.tax_grid_base && line.tax_tag_ids?.length).map((line) => ({
      account: discountAccount, partner_id: r.partner_id, tax_tag_ids: line.tax_tag_ids,
      ...(line.tax_ids?.length ? { tax_ids: line.tax_ids } : (line.tax_id != null ? { tax_ids: [line.tax_id] } : {})),
      tax_grid_base: true, tax_side: isPurchase(r) ? 'purchase' : 'sale',
      debit: companyRound((Number(line.credit) || 0) * share), credit: companyRound((Number(line.debit) || 0) * share),
    })) : [];
  const baseValue = companyRound(bases.reduce((sum, line) => sum + (sale ? line.debit - line.credit : line.credit - line.debit), 0));
  const foreign = !!r.currency_id && r.currency_id !== companyCurrencyRecord(db, r.company_id)?.id;
  const foreignAmount = (val) => (foreign ? { currency_id: r.currency_id, amount_currency: docRound(val) } : {});
  const { db: booked, id: discountMove } = postEntry(db, {
    journal: 'MISC', date, ref: `Early payment discount ${r.name}`, company: company?.id ?? null, archivedOriginIds: [r.id], tax_origin_move_id: r.id,
    lines: sale
      ? [{ account: discountAccount, debit: value - taxValue - baseValue, partner_id: r.partner_id }, ...bases, ...taxes, { account: counterpart, credit: value, partner_id: r.partner_id, ...foreignAmount(-discount) }]
      : [{ account: counterpart, debit: value, partner_id: r.partner_id, ...foreignAmount(discount) }, ...bases, ...taxes, { account: discountAccount, credit: value - taxValue - baseValue, partner_id: r.partner_id }],
  });
  const after = read(booked, 'account.move', id);
  // Recorded like a payment (dated, pointing at its entry), so locked-period checks can verify it.
  const paymentMove = paymentMoveId ?? after.payments.filter((p) => !p.discount).at(-1)?.move_id;
  const discountLineIndex = sale ? 1 + bases.length + taxes.length : 0;
  const linked = createDocumentPartialLinks(booked, {
    docId: id,
    settleMoveId: discountMove,
    settleLineIndex: discountLineIndex,
    docAmount: discount,
    companyAmount: value,
    settleCompanyAmount: value,
    date,
  });
  return appendDocumentSettlement(linked.db, id, {
    amount: discount,
    moveId: discountMove,
    date,
    companyAmount: value,
    paymentMoveId: paymentMove,
    partialReconcileId: linked.partialIds[0],
    partialReconcileIds: linked.partialIds,
    discount: true,
    releaseCashBasisTaxes: false,
    note: `Early payment discount of ${documentMoney(linked.db, after, discount)} applied`,
  }).db;
}

/** Pay `amount`; when it settles the invoice net of an early-payment discount, book the discount too. */
export function payWithDiscount(db, id, amount, date = today(), options = {}) {
  const r = read(db, 'account.move', id);
  if (!validDate(date)) throw new Error('Enter a valid payment date');
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const journalIdVal = opts.journalId ?? opts.journal_id ?? null;
  const docRound = (n) => roundCurrency(n, documentCurrency(db, r));
  const invCurrId = r.currency_id ?? companyCurrencyRecord(db, r.company_id)?.id;
  const payCurrId = opts.currencyId ?? invCurrId;
  const isForeign = payCurrId !== invCurrId;
  const paymentAmount = isForeign ? Number(amount) : null;
  const docAmount = isForeign
    ? invoiceCurrencyAmount(db, r, amount, date, payCurrId)
    : docRound(amount);
  const settleAmount = opts.settleAmount != null ? docRound(opts.settleAmount) : null;
  const discount = opts.withhold === 'withhold' ? 0 : appliedEarlyDiscount(db, r, settleAmount != null ? settleAmount : docAmount, date);
  const sale = isInbound(r);
  const company = read(db, 'res.company', r.company_id ?? 1);
  const term = read(db, 'account.payment.term', r.invoice_payment_term_id);
  const discountAccount = earlyPaymentDiscountAccount(company, r, term);
  if (discount > 0 && !discountAccount) throw new Error(`Configure the early payment discount ${sale ? 'expense' : 'income'} account on company ${company?.name ?? r.company_id ?? 1}`);
  const paid = payMove(db, id, docAmount, date, {
    journalId: journalIdVal,
    ...(opts.paymentId ? { paymentId: opts.paymentId } : {}),
    ...(opts.checkNumber != null ? { checkNumber: opts.checkNumber } : {}),
    ...(opts.memo !== undefined ? { memo: opts.memo } : {}),
    ...(opts.currencyId ? { currencyId: opts.currencyId } : {}),
    ...(paymentAmount != null ? { paymentAmount } : {}),
    ...(opts.partnerBankId ? { partnerBankId: opts.partnerBankId } : {}),
    ...(opts.paymentMethodLineId ? { paymentMethodLineId: opts.paymentMethodLineId } : {}),
    ...(opts.settleAmount != null ? { settleAmount: opts.settleAmount } : {}),
    ...(opts.excessAmount != null ? { excessAmount: opts.excessAmount } : {}),
    ...(opts.withhold !== undefined ? { withhold: opts.withhold } : {}),
    ...(opts.withholdingLines !== undefined ? { withholdingLines: opts.withholdingLines } : {}),
    ...(opts.noEntry ? { noEntry: true } : {}),
  });
  if (!(discount > 0)) return paid;
  return bookEarlyDiscount(paid, id, discount, date);
}

const invoicePaymentMemo = (r) => r?.payment_reference?.trim() || r?.name || '';

function isInstallmentModeActive(db, r, date, installmentsMode) {
  if (installmentsMode === 'full') return false;
  const d = date || today();
  if (discountAvailable(db, r, d) > 0) return false;
  return installmentDueSummary(db, r, d).hasInstallmentSwitch;
}

function registerPayment(db, r, values = {}) {
  if (['exception', 'no'].includes(shouldBePaid(db, r))) throw new Error('Resolve or approve the three-way matching exception before registering payment');
  const amount = promptedAmount(values.amount);
  if (amount == null) throw new Error('Enter a payment amount greater than zero');
  const date = values.date;
  if (!validDate(date)) throw new Error('Enter a valid payment date');
  const companyId = r.company_id ?? 1;
  const payCurrencyId = values.currency_id ?? r.currency_id ?? companyCurrencyRecord(db, companyId)?.id;
  const effectiveWithhold = values.withhold ?? 'payment';
  const withholdingLines = effectiveWithhold === 'payment'
    ? []
    : (values.withholding_line_ids ?? prepareDefaultWithholdingLines(db, [r], { paymentAmount: amount, payCurrencyId, date, withhold: effectiveWithhold }));
  const withholdOnly = effectiveWithhold === 'withhold';
  const journalIdVal = values.journal_id
    ?? (withholdOnly ? search(db, 'account.journal').find((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === companyId))?.id : null);
  if (!journalIdVal) throw new Error('Select a payment journal');
  const selectedJournalRec = read(db, 'account.journal', journalIdVal);
  const payment = withholdOnly && selectedJournalRec?.type === 'general' && selectedJournalRec.active !== false && (!selectedJournalRec.company_id || selectedJournalRec.company_id === companyId)
    ? { id: selectedJournalRec.id }
    : paymentJournal(db, journalIdVal, companyId);
  if (!(withholdOnly && selectedJournalRec?.type === 'general')) {
    const methodError = paymentMethodLineError(db, { journal_id: payment.id, payment_type: isInbound(r) ? 'inbound' : 'outbound', payment_method_line_id: values.payment_method_line_id }, { requireActive: true });
    if (methodError) throw new Error(methodError);
  }
  const memo = values.memo !== undefined ? values.memo : invoicePaymentMemo(r);

  const installmentActive = isInstallmentModeActive(db, r, date, values.installments_mode);
  const isReconcile = !withholdOnly && !installmentActive && values.payment_difference_handling === 'reconcile';
  if (isReconcile && !values.writeoff_account_id) throw new Error('Select a write-off account');

  const paid = payWithDiscount(db, r.id, amount, date, {
    journalId: payment.id,
    memo,
    currencyId: payCurrencyId,
    partnerBankId: values.partner_bank_id ?? null,
    paymentMethodLineId: values.payment_method_line_id,
    withhold: effectiveWithhold,
    withholdingLines,
    noEntry: true,
    ...(values.settleAmount != null ? { settleAmount: values.settleAmount } : {}),
    ...(values.excessAmount != null ? { excessAmount: values.excessAmount } : {}),
  });
  let nextDb = paid;

  if (isReconcile) {
    const docRound = (n) => roundCurrency(n, documentCurrency(nextDb, r));
    const payDocAmount = invoiceCurrencyAmount(db, r, amount, date, payCurrencyId);
    const remaining = docRound(Math.max(0, residual(r, db) - payDocAmount - appliedEarlyDiscount(db, r, payDocAmount, date)));
    if (remaining > 0) {
      const writeoffLabel = values.writeoff_label || 'Write-Off';
      const companyRem = toCompany(nextDb, r.currency_id, remaining, date, r.company_id);
      const writeoffRes = settleWriteoff(nextDb, r.id, remaining, companyRem, date, {
        accountId: values.writeoff_account_id,
        label: writeoffLabel,
        journalId: payment.id,
      });
      nextDb = writeoffRes.db;
    }
  }
  return { db: nextDb };
}

export { registerPayment };
export { isOutstandingCreditFor, isOutstandingCreditNoteFor, outstandingCreditNotes, outstandingCredits, outstandingPaymentCredits };

/** A posted payment with unapplied credit that can settle `r`: same company, same commercial partner, matching direction. */
function isOutstandingCreditFor(db, r, p) {
  return p?.state === 'posted'
    && Number(p.unapplied) > 0
    && !p.destination_account_id
    && !p.destination_account_code
    && !p.is_tax_payment
    && !p.return_id
    && (p.company_id ?? 1) === (r.company_id ?? 1)
    && sameCommercialPartner(db, p.partner_id, r.partner_id)
    && Boolean(SETTLES[p.partner_type]?.[p.payment_type]?.includes(r.move_type))
    && (!p.partner_bank_id || !r.partner_bank_id || p.partner_bank_id === r.partner_bank_id)
    && shouldBePaid(db, r) !== 'exception'
    && shouldBePaid(db, r) !== 'no';
}

/** A posted credit note with open balance that can settle `r`: matching pair, positive residual, bill payable. */
function isOutstandingCreditNoteFor(db, r, note) {
  return !creditNotePairError(db, note, r)
    && residual(note, db) > 0
    && shouldBePaid(db, r) !== 'exception'
    && shouldBePaid(db, r) !== 'no';
}

/** Outstanding (unapplied) payment credits for a posted open invoice or vendor bill, in record order. */
function outstandingPaymentCredits(db, r) {
  if (!r || r.state !== 'posted' || !isInvoice(r) || !(residual(r, db) > 0)) return [];
  return (db?.records['account.payment'] ?? []).filter((p) => isOutstandingCreditFor(db, r, p));
}

/** Outstanding posted credit notes for a posted open invoice or vendor bill, in record order. */
function outstandingCreditNotes(db, r) {
  if (!r || r.state !== 'posted' || !isInvoice(r) || isRefund(r) || !(residual(r, db) > 0)) return [];
  return (db?.records['account.move'] ?? []).filter((m) => isOutstandingCreditNoteFor(db, r, m));
}

/** Whether a settlement row on an invoice/bill can be unreconciled. */
export function canUnreconcilePaymentRow(db, r, row) {
  if (!row || row.reversed || row.discount) return false;
  if (r && (r.state !== 'posted' || !isInvoice(r))) return false;
  if (row.move_id != null && isInvoice(read(db, 'account.move', row.move_id))) return false;
  if (bankStatementAllocationForRow(db, r?.id, row.move_id)) return false;
  const partialIds = rowPartialIds(row);
  if (partialIds.length) {
    return partialIds.some((id) => {
      const partial = read(db, 'account.partial.reconcile', id);
      return Boolean(partial && partial.active !== false && !partial.reversed);
    });
  }
  if (row.move_id != null) {
    return search(db, 'account.payment').some((p) => (p.move_id === row.move_id || (row.payment_move_id && p.move_id === row.payment_move_id)) && p.state === 'posted');
  }
  return false;
}

/** Active applied payments of a posted invoice or bill, for the form's Unreconcile list (early-payment discounts follow their payment). */
function appliedPayments(db, r) {
  if (r?.state !== 'posted' || !isInvoice(r)) return [];
  return (r.payments ?? []).filter((row) => canUnreconcilePaymentRow(db, r, row)).map((row) => ({
    id: row.id ?? `${row.move_id}:${row.line_index ?? ''}`,
    row_id: row.id,
    move_id: row.move_id,
    line_index: Number.isInteger(row.line_index) ? row.line_index : null,
    name: search(db, 'account.payment').find((p) => p.move_id === row.move_id && p.state === 'posted')?.name ?? read(db, 'account.move', row.move_id)?.name ?? '',
    date: row.date,
    amount: row.amount,
    company_id: r.company_id,
    display_currency_id: documentCurrency(db, r)?.id ?? null,
  }));
}

/** All outstanding credit rows (unapplied payments + open credit notes) formatted for the invoice form widget. */
function outstandingCredits(db, r) {
  return [
    // Payment credits are kept in company currency; credit-note residuals in the note's own currency.
    ...outstandingPaymentCredits(db, r).map((p) => ({ ...p, display_currency_id: companyCurrencyRecord(db, p.company_id ?? 1)?.id ?? null })),
    ...outstandingCreditNotes(db, r).map((note) => ({
      id: `move:${note.id}`,
      move_id: note.id,
      name: note.name,
      date: note.invoice_date ?? note.date,
      unapplied: residual(note, db),
      company_id: note.company_id,
      currency_id: note.currency_id,
      display_currency_id: note.currency_id,
    })),
  ];
}

const termDue = (db, r, { clear = false, defaultToDate = false } = {}) => {
  const term = read(db, 'account.payment.term', r.invoice_payment_term_id);
  if (term && r.invoice_date) return { invoice_date_due: dueDate(term, r.invoice_date) };
  if (clear) return { invoice_date_due: null };
  if (!term && r.invoice_date && defaultToDate) return { invoice_date_due: r.invoice_date };
  return {};
};

const invoiceLineBase = productLines('Invoice Lines', 'list_price');
const billLineBase = productLines('Invoice Lines', 'cost');
const {
  product_id: invoiceLineProduct,
  uom_id: invoiceLineUom,
  qty: invoiceLineQty,
  price_unit: invoiceLinePrice,
  discount: invoiceLineDiscount,
  tax_id: invoiceLineTaxId,
  tax_ids: invoiceLineTaxIds,
  tax: invoiceLineTaxPct,
  analytic_account_id: invoiceLineAnalytic,
  analytic_distribution: invoiceLineAnalyticDist,
  ...invoiceLineExtraBase
} = invoiceLineBase.fields;

const invoiceLineProductDomain = (product, line) => {
  if (product.active === false) return false;
  return isPurchase(line) ? product.purchase_ok !== false : product.sale_ok !== false;
};

const invoiceLineTaxDomain = (tax, line, db) => {
  if (tax.active === false) return false;
  const docCompany = line?.company_id ?? (db ? currentCompany(db) : 1);
  if (tax.company_id && tax.company_id !== docCompany) return false;
  const expectedUse = isPurchase(line) ? 'purchase' : 'sale';
  return tax.type_tax_use === expectedUse;
};

const invoiceLineField = {
  ...invoiceLineBase,
  columnsFor: (record, db) => Object.entries(invoiceLineField.fields).filter(([key]) => key !== 'analytic_distribution' || analyticAccountingEnabled(db, record?.company_id)),
  newLine: (move, db) => {
    const baseLine = (isPurchase(move ?? {}) ? billLineBase : invoiceLineBase).newLine(move, db);
    const mismatch = move && db ? quickEditMismatch(db, move) : null;
    if (!mismatch) return baseLine;
    return { ...baseLine, price_unit: quickEditLinePriceUnit(db, move, baseLine, mismatch.remaining, mismatch.docCurr) };
  },
  onchange: (line, key, db, move, context = {}) => {
    const moveWithJournal = move?.journal_id ? move : (move && db ? { ...move, journal_id: resolveDocumentJournal(db, move)?.id } : move);
    const base = (isPurchase(moveWithJournal ?? {}) ? billLineBase : invoiceLineBase).onchange(line, key, db, moveWithJournal);
    const isDoc = db && ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'].includes(moveWithJournal?.move_type);
    let updated = base;
    if (base.purchase_line_id != null && updated.purchase_line_id == null) {
      updated = { ...updated, purchase_line_id: base.purchase_line_id };
    }
    if (db && key === 'purchase_line_id') {
      const poLines = search(db, 'purchase.order').filter((po) => (po.company_id ?? 1) === (moveWithJournal.company_id ?? 1) && (!moveWithJournal.partner_id || sameCommercialPartner(db, po.partner_id, moveWithJournal.partner_id))).flatMap((po) => po.order_line ?? []);
      const pid = updated.purchase_line_id ?? line.purchase_line_id;
      if (key === 'purchase_line_id' && pid != null) {
        // Sections and notes of the order are layout, not billable lines: their zero amounts are never copied onto a product row.
        const poLine = poLines.find((p) => p.id === pid && !p.display_type);
        if (poLine) {
          const prod = poLine.product_id ? read(db, 'product', poLine.product_id) : null;
          updated = {
            ...updated,
            purchase_line_id: poLine.id ?? pid,
            product_id: poLine.product_id ?? updated.product_id,
            name: poLine.name || prod?.name || updated.name,
            qty: poLine.qty ?? updated.qty,
            price_unit: poLine.price_unit ?? updated.price_unit,
            discount: poLine.discount ?? updated.discount ?? 0,
            uom_id: poLine.uom_id ?? updated.uom_id,
            tax_id: poLine.tax_id ?? updated.tax_id,
            tax_ids: poLine.tax_ids ?? updated.tax_ids,
            tax: poLine.tax ?? updated.tax,
          };
        }
      }
    }
    if (isDoc && key === 'product_id' && base.product_id) {
      const product = read(db, 'product', base.product_id);
      if (product && !line.name?.trim()) {
        updated = { ...updated, name: product.name || '' };
      }
      // Show the account the line will post to, before any deferred-account substitution.
      // Ignore any account already on the line so the product's own resolution wins, and never fail here:
      // an unresolved or incomplete setup belongs to posting.
      const journal = resolveDocumentJournal(db, moveWithJournal);
      if (journal) {
        const resolved = invoiceLineOriginalAccount(db, moveWithJournal, { ...updated, account_id: null, income_account_id: null }, journal);
        if (!resolved.error && resolved.account) {
          updated = { ...updated, account_id: resolved.account, account_fiscal_position_id: moveWithJournal?.fiscal_position_id ?? null };
        }
      }
    }
    if (isDoc && key === 'account_id') {
      updated = { ...updated, account_fiscal_position_id: null };
      if (!base.product_id && !isSectionOrNote(base)) {
        const account = base.account_id ? read(db, 'account.account', base.account_id) : null;
        const side = isPurchase(moveWithJournal) ? 'purchase' : 'sale';
        // An account without a default tax for this side keeps the line's current tax.
        const accTax = account ? accountTax(db, account, side, moveWithJournal.fiscal_position_id, moveWithJournal.company_id) : null;
        if (accTax) updated = { ...updated, tax_source_id: null, tax_ids: [], ...replaceTaxSnapshot(accTax) };
      }
    }
    if (isDoc && ['product_id', 'account_id'].includes(key)) {
      // As in Odoo, a distribution model replaces the line's distribution; without one the line keeps its own, less plans the edit made unavailable.
      return withTaxIds({ ...updated, analytic_distribution: defaultDistributionForLine(db, updated, moveWithJournal, () => availableDistribution(db, updated.analytic_distribution, updated, moveWithJournal)) });
    }
    if (isDoc && ['deferred_start_date', 'deferred_end_date'].includes(key)) {
      const prevLine = context?.previous ?? (context && !Array.isArray(context.invoice_line_ids) && (context.product_id || context.account_id) ? context : null) ?? (move?.invoice_line_ids?.find((l) => (line.line_id && l.line_id === line.line_id) || (line.id && l.id === line.id))) ?? null;
      return withTaxIds(syncDeferredAnalyticDistribution(db, updated, line, prevLine, moveWithJournal));
    }
    return withTaxIds(updated);
  },
  fields: {
    line_id: { type: 'char', label: 'Reference', readonly: true, hidden: true },
    source_line_id: { type: 'char', label: 'Source Document', readonly: true, hidden: true },
    product_id: { ...invoiceLineProduct, domain: invoiceLineProductDomain },
    name: { type: 'char', label: 'Label' },
    account_id: {
      type: 'many2one',
      relation: 'account.account',
      label: 'Account',
      optional: 'hide',
      domain: (candidate, line, db) => candidate.active !== false && !candidate.deprecated && accountInCompany(candidate, line?.company_id ?? (db ? currentCompany(db) : 1)),
    },
    analytic_account_id: { ...invoiceLineAnalytic, hidden: true },
    analytic_distribution: { ...invoiceLineAnalyticDist, label: 'Analytic', hidden: false, optional: 'hide' },
    deferred_start_date: { type: 'date', label: 'Deferred Start Date', optional: 'hide' },
    deferred_end_date: { type: 'date', label: 'Deferred End Date', optional: 'hide' },
    qty: invoiceLineQty,
    uom_id: { ...invoiceLineUom, optional: 'hide' },
    price_unit: invoiceLinePrice,
    discount: { ...invoiceLineDiscount, optional: 'hide' },
    // A numeric rate without a tax record (e.g. a digitized bill) still taxes the line: show it rather than an empty selector.
    // The Taxes tags (tax_ids) are the editable field; tax_id is kept as the first tax and stays hidden.
    tax_id: { ...invoiceLineTaxId, domain: invoiceLineTaxDomain },
    tax_ids: { ...invoiceLineTaxIds, domain: invoiceLineTaxDomain, rateOnlyText: (line) => (!line.tax_id && Number.isFinite(Number(line.tax)) && Number(line.tax) !== 0 ? `${Number(line.tax)}%` : null) },
    tax: { ...invoiceLineTaxPct, hidden: true },
    ...invoiceLineExtraBase,
    invoice_legal_notes: { type: 'text', label: 'Legal Notes', hidden: true },
    permit_no: { type: 'char', label: 'Import Permit No', hidden: true },
    display_type: { type: 'selection', label: 'Display Type', hidden: true, options: [['line_section', 'Section'], ['line_subsection', 'Subsection'], ['line_note', 'Note']] },
    collapse_composition: { type: 'boolean', label: 'Hide Composition', hidden: true },
    collapse_prices: { type: 'boolean', label: 'Hide Prices', hidden: true },
    sale_line_key: { type: 'char', label: 'Order Line', readonly: true, hidden: true },
    procurement_route: { type: 'selection', label: 'Route', readonly: true, hidden: true, options: [['stock', 'From Stock'], ['mto_buy', 'Buy on Order'], ['mto_make', 'Manufacture on Order'], ['mto_resupply', 'Resupply on Order'], ['dropship', 'Dropship']] },
    combo_parent_key: { type: 'char', label: 'Order Line', readonly: true, hidden: true },
    combo_choice_id: { type: 'many2one', relation: 'product.combo', label: 'Combo Choices', readonly: true, hidden: true },
    purchase_line_id: { type: 'many2one', relation: 'purchase.order.line', label: 'Purchase Order Line', optional: 'hide', domain: (line, row, db) => { const po = !line.display_type && db && read(db, 'purchase.order', line.purchase_id); return Boolean(po && (po.company_id ?? 1) === (row?.company_id ?? 1) && (!row?.parent_partner_id || sameCommercialPartner(db, po.partner_id, row.parent_partner_id))); } },

    is_downpayment: { type: 'boolean', label: 'Down Payment', readonly: true, hidden: true },
    down_payment_key: { type: 'char', label: 'Down Payment', readonly: true, hidden: true },
    down_payment_product_id: { type: 'many2one', relation: 'product', label: 'Down Payment Product', readonly: true, hidden: true },
    down_payment_uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Down Payment Unit', readonly: true, hidden: true },
    rental_id: { type: 'many2one', relation: 'sale.rental', label: 'Rental', readonly: true, hidden: true },
    rental_charge: { type: 'char', label: 'Type', readonly: true, hidden: true },
    account_fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position', readonly: true, hidden: true },
  },
};

/** Determine base repartition tags for a manual entry line based on debit/credit side. */
function updateBaseLineTags(line, move, db) {
  const taxIds = (line?.tax_ids ?? []).filter(Boolean);
  if (!taxIds.length || !db) return { ...line, tax_tag_ids: [] };
  const debit = Number(line.debit) || 0;
  const credit = Number(line.credit) || 0;
  const baseSide = debit >= credit ? 'debit' : 'credit';
  const allBaseTags = new Set();
  let firstTax = null;
  for (const id of taxIds) {
    const tax = read(db, 'account.tax', id);
    if (!tax || tax.is_withholding_tax) continue;
    if (!firstTax) firstTax = tax;
    const side = entryTaxRepartitionSide(tax, baseSide);
    for (const tagId of taxBaseTags(tax, side)) allBaseTags.add(tagId);
  }
  const reportingTaxSide = (firstTax?.type_tax_use === 'sale' || firstTax?.type_tax_use === 'purchase')
    ? firstTax.type_tax_use
    : (baseSide === 'credit' ? 'sale' : 'purchase');
  return { ...line, tax_tag_ids: [...allBaseTags].sort((a, b) => a - b), tax_side: reportingTaxSide };
}

/** Compute and sync tax lines on manual journal entry lines (move_type 'entry'). */
/** The originator group of a tax line is derived: it must be the group a child tax of the move's own taxes came from. */
function groupTaxLineError(db, move, before) {
  const taxLines = (m) => (m?.line_ids ?? []).filter((line) => line.tax_name && !line.tax_zero && !line.tax_grid_base && line.tax_id != null);
  const tuples = (m, lines) => {
    const companyCurrency = companyCurrencyRecord(db, m.company_id);
    const currency = documentCurrency(db, m);
    return lines.map((line) => JSON.stringify([
      line.account_id ?? null, line.tax_id ?? null, line.group_tax_id ?? null,
      roundCurrency(Number(line.debit) || 0, companyCurrency), roundCurrency(Number(line.credit) || 0, companyCurrency),
      roundCurrency(Number(line.amount_currency) || 0, currency),
    ])).sort();
  };
  const incoming = taxLines(move);
  const previous = taxLines(before);
  const sourceFields = ['invoice_line_ids', 'company_id', 'currency_id', 'invoice_currency_rate', 'fiscal_position_id', 'move_type', 'invoice_payment_term_id', 'invoice_cash_rounding_id', 'is_storno', 'date', 'invoice_date', 'journal_id', 'partner_id', 'tax_origin_move_id', 'cash_basis_origin_move_id'];
  if (isInvoice(move) && before && JSON.stringify(incoming) === JSON.stringify(previous)
    && sourceFields.every((field) => JSON.stringify(move[field] ?? null) === JSON.stringify(before[field] ?? null))) return null;
  if (!isInvoice(move) && before && JSON.stringify(move.line_ids ?? []) === JSON.stringify(before.line_ids ?? [])
    && sourceFields.every((field) => JSON.stringify(move[field] ?? null) === JSON.stringify(before[field] ?? null))) return null;
  const tagged = (move.line_ids ?? []).filter((line) => line.group_tax_id != null);
  const allowed = new Set();
  const source = [...(move.invoice_line_ids ?? []), ...(move.line_ids ?? [])];
  let hasGroup = tagged.length > 0 || previous.some((line) => line.group_tax_id != null);
  for (const line of source) {
    const expanded = expandTaxIdsWithGroup(db, lineTaxIds(line), isInvoice(move) ? null : move.fiscal_position_id);
    if (expanded.some((entry) => entry.group_tax_id != null)) hasGroup = true;
    if ((move.invoice_line_ids ?? []).includes(line) && Array.isArray(line.tax_breakdown)
      && (expanded.some((entry) => entry.group_tax_id != null) || line.tax_breakdown.some((entry) => entry.group_tax_id != null))) {
      const pairs = (items) => items.map(({ tax_id, group_tax_id }) => JSON.stringify([tax_id ?? null, group_tax_id ?? null])).sort();
      const actual = pairs(line.tax_breakdown);
      const selected = line.tax_ids?.length ? line.tax_ids : [line.tax_id];
      const selections = [null, ...(line.tax_source_id ? [] : [move.fiscal_position_id])];
      const matches = selections.some((fp) => JSON.stringify(actual) === JSON.stringify(pairs(expandTaxIdsWithGroup(db, selected, fp).map(({ tax, group_tax_id }) => ({ tax_id: tax.id, group_tax_id })))));
      if (!matches) return 'Originator group of taxes must match the group tax that produced the tax line';
      for (const entry of line.tax_breakdown) if (entry.group_tax_id != null) allowed.add(`${entry.tax_id}|${entry.group_tax_id}`);
    }
    for (const entry of expanded) {
      if (entry.group_tax_id != null) allowed.add(`${entry.tax.id}|${entry.group_tax_id}`);
    }
  }
  if (move.tax_origin_move_id != null) {
    const origin = read(db, 'account.move', move.tax_origin_move_id);
    if (!origin || !isInvoice(origin) || origin.state !== 'posted' || (origin.company_id ?? 1) !== (move.company_id ?? 1) || (move.partner_id != null && move.partner_id !== origin.partner_id)) return 'Originator group of taxes must match the group tax that produced the tax line';
    const inherited = new Set();
    for (const line of origin.invoice_line_ids ?? []) {
      const selected = line.tax_ids?.length ? line.tax_ids : [line.tax_id];
      for (const tax of line.tax_breakdown ?? []) {
        if (tax.group_tax_id == null || !selected.includes(tax.group_tax_id)) continue;
        if ((origin.line_ids ?? []).some((item) => item.tax_id === tax.tax_id && item.group_tax_id === tax.group_tax_id)) inherited.add(`${tax.tax_id}|${tax.group_tax_id}`);
      }
    }
    const nettedRelease = (item) => {
      if (move.cash_basis_origin_move_id !== origin.id || !item.tax_grid_release || item.tax_grid_base) return false;
      const snapshots = (origin.invoice_line_ids ?? []).filter((line) => (line.tax_ids?.length ? line.tax_ids : [line.tax_id]).includes(item.group_tax_id)
        && (line.tax_breakdown ?? []).some((tax) => tax.tax_id === item.tax_id && tax.group_tax_id === item.group_tax_id && tax.tax_cash_basis));
      if (!snapshots.length) return false;
      const posted = (origin.line_ids ?? []).filter((line) => line.tax_id === item.tax_id && line.group_tax_id === item.group_tax_id);
      const currency = companyCurrencyRecord(db, origin.company_id);
      if (roundCurrency(posted.reduce((sum, line) => sum + (Number(line.debit) || 0) - (Number(line.credit) || 0), 0), currency)
        || roundCurrency(posted.reduce((sum, line) => sum + (Number(line.tax_base) || 0), 0), currency)) return false;
      const refund = isRefund(origin);
      const rate = origin.invoice_currency_rate != null && Number(origin.invoice_currency_rate) > 0 ? Number(origin.invoice_currency_rate)
        : rateAt(db, origin.currency_id, origin.taxable_supply_date || origin.invoice_date || move.date, origin.company_id);
      const groups = cashBasisGroups(snapshots, rate, documentCurrency(db, origin), currency, {
        roundingMethod: companyRoundingMethod(db, origin.company_id), side: refund ? 'refund' : 'invoice',
        lineAccount: (line) => invoiceLineAccount(db, origin, line), mapAccount: (id) => mapAccount(db, origin.fiscal_position_id, id),
      }).taxes;
      const original = move.reversed_entry_id && read(db, 'account.move', move.reversed_entry_id);
      if (original?.state === 'posted' && original.cash_basis_origin_move_id === origin.id && (original.company_id ?? 1) === (move.company_id ?? 1)) {
        const signature = (line, reverse) => JSON.stringify([
          line.account_id ?? null, line.partner_id ?? null, line.tax_id ?? null, line.group_tax_id ?? null,
          Number(reverse ? line.credit : line.debit) || 0, Number(reverse ? line.debit : line.credit) || 0,
          line.currency_id ?? null, (Number(line.amount_currency) || 0) * (reverse ? -1 : 1),
          [...(line.tax_ids ?? [])].sort(), [...(line.tax_tag_ids ?? [])].sort(), line.tax_side ?? null, line.use_in_tax_closing ?? null,
          Boolean(line.tax_zero), Boolean(line.tax_base_signed), Boolean(line.tax_grid_base), Boolean(line.tax_grid_release),
          (Number(line.tax_base) || 0) * (reverse && (line.tax_base_signed || !(Number(line.debit) || Number(line.credit))) ? -1 : 1),
        ]);
        if (JSON.stringify((original.line_ids ?? []).map((line) => signature(line, true)).sort()) === JSON.stringify((move.line_ids ?? []).map((line) => signature(line, false)).sort())) return true;
      }
      const direction = (!isPurchase(origin) !== refund) ? 1 : -1;
      const amount = roundCurrency(direction * ((Number(item.credit) || 0) - (Number(item.debit) || 0)), currency);
      return amount !== 0 && groups.some((group) => {
        if (group.tax_id !== item.tax_id || group.group_tax_id !== item.group_tax_id || group.account_id !== item.account_id
          || JSON.stringify([...(group.tax_tag_ids ?? [])].sort()) !== JSON.stringify([...(item.tax_tag_ids ?? [])].sort())
          || (group.use_in_tax_closing === true) !== (item.use_in_tax_closing === true)) return false;
        const prior = releasedTaxes(db, origin, move.id).taxes.get(releasedTaxKey(group.account_id, group.tax_id, group.tax_name, group.tax_tag_ids, group.use_in_tax_closing === true, group.group_tax_id ?? null));
        const remaining = roundCurrency(group.amount - (prior?.amount ?? 0), currency);
        return (remaining !== 0 && amount === remaining)
          || (Math.sign(amount) === Math.sign(group.raw_document_amount) && Math.abs(amount) <= Math.abs(group.amount));
      });
    };
    if (tagged.some((line) => !inherited.has(`${line.tax_id}|${line.group_tax_id}`) && !nettedRelease(line))) return 'Originator group of taxes must match the group tax that produced the tax line';
    for (const line of tagged) if (nettedRelease(line)) inherited.add(`${line.tax_id}|${line.group_tax_id}`);
    for (const pair of inherited) allowed.add(pair);
  }
  const forged = tagged.some((line) => !line.tax_name || !allowed.has(`${line.tax_id}|${line.group_tax_id}`));
  if (forged) return 'Originator group of taxes must match the group tax that produced the tax line';
  if (!hasGroup) return null;
  if (!isInvoice(move)) {
    const generated = (m) => (m?.line_ids ?? []).filter((line) => line.tax_base_line_key && (line.tax_id != null || line.tax_repartition_line_id != null));
    const actual = generated(move);
    if (!actual.length) return null;
    const expected = generated({ line_ids: computeEntryTaxLines(move.line_ids, move, db) });
    return JSON.stringify(tuples(move, actual)) === JSON.stringify(tuples(move, expected))
      ? null : 'Originator group of taxes must match the group tax that produced the tax line';
  }
  if (!incoming.length && move.state === 'draft' && !(move.line_ids ?? []).length) return null;
  const expected = taxLines({ line_ids: invoiceLines(db, move) });
  return JSON.stringify(tuples(move, incoming)) === JSON.stringify(tuples(move, expected))
    ? null : 'Originator group of taxes must match the group tax that produced the tax line';
}

function computeEntryTaxLines(lines = [], move = {}, db = null) {
  if (!db || !Array.isArray(lines)) return lines;
  // A verified storno reversal mirrors its posted source line by line (tax splits included, negated), so recomputing
  // its taxes would only re-orient those negative amounts.
  if (move.move_type === 'entry' && validStornoMove(db, { ...move, line_ids: lines })) return lines;

  const companyId = move.company_id ?? db?.settings?.current_company_id ?? 1;
  const companyCurrencyRec = companyCurrencyRecord(db, companyId);
  const roundingMethod = companyRoundingMethod(db, companyId);
  const entryDate = moveDate(move);

  if (move.fiscal_position_id) {
    const fp = read(db, 'account.fiscal.position', move.fiscal_position_id);
    if (fp?.company_id && fp.company_id !== companyId) {
      throw new Error('Fiscal position belongs to another company');
    }
  }

  const existingTaxLinesByBaseKey = new Map();
  for (const l of lines) {
    if (l.tax_base_line_key && (l.tax_repartition_line_id != null || l.tax_id != null)) {
      const k = String(l.tax_base_line_key);
      if (!existingTaxLinesByBaseKey.has(k)) existingTaxLinesByBaseKey.set(k, []);
      existingTaxLinesByBaseKey.get(k).push(l);
    }
  }

  const resultLines = [];
  let baseCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];

    // Case 1: Generated tax line - skip; will be regenerated with its base line
    if (l.tax_base_line_key && (l.tax_repartition_line_id != null || l.tax_id != null)) {
      continue;
    }

    // Case 2: Manual tax item (Finding 4) - preserve as-is
    if (!l.tax_base_line_key && (l.tax_repartition_line_id != null || (l.tax_id != null && !Array.isArray(l.tax_ids)))) {
      resultLines.push(l);
      continue;
    }

    // Case 3: Base line
    baseCount += 1;
    let baseLine = { ...l };

    const baseKey = baseLine.line_id
      || (baseLine.id != null ? String(baseLine.id) : null)
      || (baseLine.tax_base_line_key ? String(baseLine.tax_base_line_key) : null)
      || `b_${baseCount}`;

    baseLine.tax_base_line_key = baseKey;

    const existingForBase = existingTaxLinesByBaseKey.get(baseKey) ?? [];
    const taxIds = (baseLine.tax_ids ?? []).filter(Boolean);
    if (taxIds.length) {
      validateTaxCompany(db, taxIds, companyId, move.fiscal_position_id);
    }
    const activeTaxIds = taxIds.filter((id) => !read(db, 'account.tax', id)?.is_withholding_tax);

    const debit = Number(baseLine.debit) || 0;
    const credit = Number(baseLine.credit) || 0;
    const isForeign = Boolean(baseLine.currency_id && companyCurrencyRec && baseLine.currency_id !== companyCurrencyRec.id);
    const isIncludedLine = (el) => (el.tax_include !== undefined ? Boolean(el.tax_include) : Boolean(read(db, 'account.tax', el.tax_id)?.price_include));
    const includedLines = existingForBase.filter(isIncludedLine);
    // A line whose whole price is a 100% included tax keeps a zero base, so its side comes from its included tax lines.
    const includedSide = includedLines.reduce((sum, el) => sum + (Number(el.debit) || 0) - (Number(el.credit) || 0), 0);
    const baseSide = debit !== credit ? (debit > credit ? 'debit' : 'credit') : (includedSide < 0 ? 'credit' : 'debit');
    const baseAmount = Math.max(debit, credit);

    const docCurrency = (isForeign && baseLine.currency_id) ? read(db, 'res.currency', baseLine.currency_id) : companyCurrencyRec;
    const foreignAmount = isForeign && baseLine.amount_currency != null ? Math.abs(Number(baseLine.amount_currency) || 0) : null;
    const docAmount = (isForeign && foreignAmount != null) ? foreignAmount : baseAmount;
    // Included tax amounts already split off this base are added back to rebuild the entered gross: their signed net,
    // oriented to the base side, so offsetting splits (e.g. +150% / -50%) cancel instead of adding up.
    const includedNet = includedLines.reduce((sum, el) => sum + (isForeign
      ? Number(el.amount_currency) || 0
      : (Number(el.debit) || 0) - (Number(el.credit) || 0)), 0);
    // A zero base is a recomputation only when the last tax computation itself left it at zero (`tax_zero_base`: a
    // 100% included tax, an included fixed levy equal to the price...); otherwise the user cleared the amount, so its
    // old splits are dropped rather than added back.
    // ponytail: a line the computation zeroed keeps its amount until its tax or tax line is removed.
    const keepZeroBase = docAmount === 0 && baseLine.tax_zero_base === true;
    const existingPriceInclDoc = docAmount === 0 && !keepZeroBase ? 0 : (baseSide === 'debit' ? includedNet : -includedNet);
    const grossDocAmount = docAmount + existingPriceInclDoc;

    if (!activeTaxIds.length || grossDocAmount === 0) {
      const hadTaxGeneratedTags = existingForBase.length > 0;
      const updatedBase = {
        ...baseLine,
        tax_tag_ids: hadTaxGeneratedTags ? [] : (baseLine.tax_tag_ids ?? []),
        tax_grid_base: hadTaxGeneratedTags ? false : (baseLine.tax_grid_base ?? false),
        tax_zero_base: false,
      };
      resultLines.push(updatedBase);
      continue;
    }

    // Finding 9: group taxes by resolved side
    const taxesBySide = new Map();
    for (const id of activeTaxIds) {
      const tax = read(db, 'account.tax', id);
      if (!tax) continue;
      const s = entryTaxRepartitionSide(tax, baseSide);
      if (!taxesBySide.has(s)) taxesBySide.set(s, []);
      taxesBySide.get(s).push(id);
    }

    const allBaseTags = new Set();
    const rawSplits = [];
    let totalUntaxedDoc = grossDocAmount;
    let hasPriceInclude = false;

    for (const [side, groupTaxIds] of taxesBySide) {
      const expanded = expandTaxIdsWithGroup(db, groupTaxIds, move.fiscal_position_id);
      const lineObj = {
        qty: 1,
        price_unit: grossDocAmount,
        discount: 0,
        tax_ids: groupTaxIds,
        tax_breakdown: expanded.map(({ tax: t, group_tax_id }) => ({
          ...taxSnapshot(t, db, move.fiscal_position_id, companyId),
          ...(group_tax_id != null ? { group_tax_id } : {}),
        })),
      };

      const computed = computeLineTaxes(lineObj, { currency: docCurrency, roundingMethod, side });

      if (computed.untaxed < grossDocAmount) {
        hasPriceInclude = true;
        totalUntaxedDoc -= (grossDocAmount - computed.untaxed);
      }

      for (const t of computed.taxes) {
        const taxRec = read(db, 'account.tax', t.tax_id);
        for (const tagId of taxBaseTags(t, side, lineObj)) {
          allBaseTags.add(tagId);
        }

        const { splits } = taxRepartitionSplits(t, lineObj, side, docCurrency);
        for (const split of splits) {
          const { row, amount: splitDocAmount, base: splitDocBase } = split;

          let taxAccountId;
          if (t.tax_cash_basis) {
            taxAccountId = cashBasisTransitionAccount(db, t.tax_id, companyId);
          } else if (row.account_id) {
            const mapped = mapAccount(db, move.fiscal_position_id, row.account_id);
            taxAccountId = resolveCompanyAccount(db, mapped, companyId) ?? mapped;
          } else {
            taxAccountId = baseLine.account_id;
          }

          const taxTagIds = [...(row.tag_ids ?? [])].sort((a, b) => a - b);
          const analytic = (taxRec?.analytic && baseLine.analytic_distribution)
            ? baseLine.analytic_distribution
            : null;

          // Finding 11: neutral tax reporting tax_side follows base direction
          const reportingTaxSide = (t.type_tax_use === 'sale' || t.type_tax_use === 'purchase')
            ? t.type_tax_use
            : (baseSide === 'credit' ? 'sale' : 'purchase');

          rawSplits.push({
            t,
            taxRec,
            row,
            taxAccountId,
            taxTagIds,
            analytic,
            splitDocAmount,
            splitDocBase, // Finding 1: direct base, including zero
            reportingTaxSide,
          });
        }
      }
    }

    // Finding 5 & 11: update base line
    const baseTags = [...allBaseTags].sort((a, b) => a - b);
    const firstTax = read(db, 'account.tax', taxIds[0]);
    const baseReportingSide = (firstTax?.type_tax_use === 'sale' || firstTax?.type_tax_use === 'purchase')
      ? firstTax.type_tax_use
      : (baseSide === 'credit' ? 'sale' : 'purchase');

    const roundedUntaxedDoc = roundCurrency(totalUntaxedDoc, docCurrency);
    // The base is rewritten only when a tax is included in price now, or when included tax amounts were added back to it.
    const rewriteBase = hasPriceInclude || grossDocAmount !== docAmount;
    const untaxedCompany = rewriteBase
      ? (isForeign ? toCompany(db, baseLine.currency_id, roundedUntaxedDoc, entryDate, companyId) : roundCurrency(roundedUntaxedDoc, companyCurrencyRec))
      : baseAmount;

    const updatedBase = {
      ...baseLine,
      debit: baseSide === 'debit' ? (rewriteBase ? untaxedCompany : baseLine.debit) : 0,
      credit: baseSide === 'credit' ? (rewriteBase ? untaxedCompany : baseLine.credit) : 0,
      tax_tag_ids: baseTags,
      tax_grid_base: baseTags.length > 0,
      tax_side: baseReportingSide,
      tax_zero_base: rewriteBase && roundedUntaxedDoc === 0,
      ...(isForeign && rewriteBase ? {
        amount_currency: baseSide === 'debit' ? roundedUntaxedDoc : -roundedUntaxedDoc,
      } : {}),
    };
    resultLines.push(updatedBase);

    // Finding 10: aggregate splits sharing taxAccountId, tax_id, taxTagIds, reportingTaxSide
    const splitGroups = new Map();
    for (const split of rawSplits) {
      const key = `${split.taxAccountId}|${split.t.tax_id ?? ''}|${split.t.group_tax_id ?? ''}|${split.taxTagIds.join(',')}|${split.reportingTaxSide}|${split.row.use_in_tax_closing !== false}`;
      if (!splitGroups.has(key)) {
        splitGroups.set(key, {
          ...split,
          docAmount: 0,
          docBase: 0,
          rows: [],
        });
      }
      const g = splitGroups.get(key);
      g.docAmount += split.splitDocAmount;
      g.docBase += split.splitDocBase;
      g.rows.push(split.row);
    }

    const matchedIndexesForBase = new Set();

    for (const g of splitGroups.values()) {
      const taxAmount = isForeign
        ? toCompany(db, baseLine.currency_id, g.docAmount, entryDate, companyId)
        : roundCurrency(g.docAmount, companyCurrencyRec);

      const taxBase = isForeign
        ? (g.docBase === 0 ? 0 : toCompany(db, baseLine.currency_id, g.docBase, entryDate, companyId))
        : (g.docBase === 0 ? 0 : roundCurrency(g.docBase, companyCurrencyRec));

      // Finding 6: debit/credit choice uses base direction and split sign; amounts non-negative
      const splitSign = Math.sign(g.docAmount) < 0 ? -1 : 1;
      const effectiveSide = splitSign === 1
        ? baseSide
        : (baseSide === 'debit' ? 'credit' : 'debit');

      const absTaxAmount = Math.abs(taxAmount);
      const absDocAmount = roundCurrency(Math.abs(g.docAmount), docCurrency);

      const existingIdx = existingForBase.findIndex((cand, idx) => {
        if (matchedIndexesForBase.has(idx)) return false;
        return cand.tax_id === g.t.tax_id && (cand.tax_repartition_line_id == null || g.row.id == null || cand.tax_repartition_line_id === g.row.id);
      });
      const existing = existingIdx >= 0 ? existingForBase[existingIdx] : null;
      if (existingIdx >= 0) matchedIndexesForBase.add(existingIdx);

      const cleanExisting = { ...(existing ?? {}) };
      // Finding 8: clear stale currency fields
      delete cleanExisting.currency_id;
      delete cleanExisting.amount_currency;

      const taxLine = {
        ...cleanExisting,
        account_id: g.taxAccountId,
        partner_id: baseLine.partner_id ?? move.partner_id ?? null,
        name: g.t.name || g.t.tax_name || taxLabel(g.t),
        debit: effectiveSide === 'debit' ? absTaxAmount : 0,
        credit: effectiveSide === 'credit' ? absTaxAmount : 0,
        tax_id: g.t.tax_id,
        ...(g.t.group_tax_id != null ? { group_tax_id: g.t.group_tax_id } : {}),
        tax_include: Boolean(g.t.tax_include),
        tax_name: g.t.name || g.t.tax_name || taxLabel(g.t),
        tax_repartition_line_id: g.row.id ?? null,
        tax_base: taxBase,
        tax_tag_ids: g.taxTagIds,
        tax_side: g.reportingTaxSide,
        tax_base_line_key: baseKey, // Finding 4: explicit provenance
        use_in_tax_closing: g.row.use_in_tax_closing !== false,
        ...(g.analytic && Object.keys(g.analytic).length ? { analytic_distribution: g.analytic } : {}),
        ...(isForeign ? {
          currency_id: baseLine.currency_id,
          amount_currency: effectiveSide === 'debit' ? absDocAmount : -absDocAmount,
        } : {}),
      };
      if (g.t.group_tax_id == null) {
        delete taxLine.group_tax_id;
      }
      if (!g.analytic || !Object.keys(g.analytic).length) {
        delete taxLine.analytic_distribution;
      }
      if (!isForeign) {
        delete taxLine.currency_id;
        delete taxLine.amount_currency;
      }
      resultLines.push(taxLine);
    }
  }

  return resultLines;
}

/** Recompute tax lines on all draft manual entries of a company (e.g. after default sales price inclusion changes). */
function refreshDraftEntryTaxes(db, companyId) {
  if (!db?.records?.['account.move']) return db;
  const targetCompany = companyId ?? db.settings?.current_company_id ?? 1;
  const draftMoves = (db.records['account.move'] ?? []).filter((m) =>
    m.move_type === 'entry' &&
    m.state === 'draft' &&
    (m.company_id ?? 1) === targetCompany &&
    Array.isArray(m.line_ids) &&
    m.line_ids.some((l) => (l.tax_ids?.length || l.tax_id != null))
  );
  if (!draftMoves.length) return db;
  let next = db;
  for (const m of draftMoves) {
    const refreshedLines = computeEntryTaxLines(m.line_ids, m, next);
    next = write(next, 'account.move', m.id, { line_ids: refreshedLines });
  }
  return next;
}

/** A journal item tied to one tax (tax_id or repartition line): its tags come from that tax, so base-line tag updates must skip it. */
export const isEntryTaxLine = (l) => Boolean(l && (l.tax_repartition_line_id != null || l.tax_id != null));

export function revalueForeignLine(db, line, entryDate, companyId) {
  if (!db || !line) return line;
  const companyCurr = companyCurrencyRecord(db, companyId);
  const account = line.account_id ? read(db, 'account.account', line.account_id) : null;
  const lineCurrencyId = line.currency_id ?? (account?.currency_id && account.currency_id !== companyCurr?.id ? account.currency_id : null);
  const isForeign = Boolean(lineCurrencyId && companyCurr && lineCurrencyId !== companyCurr.id);
  if (!isForeign) {
    if (!line.currency_id) {
      return { ...line, amount_currency: 0 };
    }
    if (line.currency_id === companyCurr?.id) {
      return {
        ...line,
        amount_currency: roundCurrency((Number(line.debit) || 0) - (Number(line.credit) || 0), companyCurr),
      };
    }
    return line;
  }
  const amt = Number(line.amount_currency) || 0;
  if (amt !== 0) {
    if (amt > 0) {
      return {
        ...line,
        currency_id: line.currency_id ?? lineCurrencyId,
        debit: toCompany(db, lineCurrencyId, amt, entryDate, companyId),
        credit: 0,
      };
    }
    return {
      ...line,
      currency_id: line.currency_id ?? lineCurrencyId,
      debit: 0,
      credit: toCompany(db, lineCurrencyId, -amt, entryDate, companyId),
    };
  }
  const debit = Number(line.debit) || 0;
  const credit = Number(line.credit) || 0;
  if (debit > 0 || credit > 0) {
    const rate = rateAt(db, lineCurrencyId, entryDate, companyId);
    const foreignCurrency = read(db, 'res.currency', lineCurrencyId);
    return {
      ...line,
      currency_id: line.currency_id ?? lineCurrencyId,
      amount_currency: debit > 0 ? roundCurrency(debit * rate, foreignCurrency) : -roundCurrency(credit * rate, foreignCurrency),
    };
  }
  return {
    ...line,
    currency_id: line.currency_id ?? lineCurrencyId,
    debit: 0,
    credit: 0,
    amount_currency: 0,
  };
}

const lineItem = {
  type: 'one2many', maxItems: 10000,
  label: 'Journal Items',
  fields: {
    account_id: {
      type: 'many2one',
      relation: 'account.account',
      label: 'Account',
      domain: (candidate, line, db) => candidate.active !== false && !candidate.deprecated && accountInCompany(candidate, line?.company_id ?? (db ? currentCompany(db) : 1)),
    },
    partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner' },
    cogs_origin_id: { type: 'many2one', relation: 'account.move.line', label: 'COGS Origin', readonly: true, hidden: true, identityReference: true },
    cogs_role: { type: 'selection', label: 'COGS Role', hidden: true, options: [['expense', 'Expense'], ['interim', 'Interim']] },
    display_type: { type: 'selection', label: 'Display Type', hidden: true, options: [['product', 'Product'], ['tax', 'Tax'], ['payment_term', 'Payment Term'], ['rounding', 'Rounding'], ['cogs', 'COGS'], ['line_section', 'Section'], ['line_subsection', 'Subsection'], ['line_note', 'Note']] },
    product_id: { type: 'many2one', relation: 'product', label: 'Product', hidden: true },
    name: { type: 'char', label: 'Label' },
    debit: { type: 'monetary', label: 'Debit', currency: 'company' },
    credit: { type: 'monetary', label: 'Credit', currency: 'company' },
    currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' },
    amount_currency: { type: 'monetary', label: 'Amount in Currency' },
    date_maturity: { type: 'date', label: 'Due Date' },
    discount_date: { type: 'date', label: 'Discount Date', hidden: true },
    discount_amount_currency: { type: 'monetary', label: 'Discount Amount Currency', hidden: true },
    discount_balance: { type: 'monetary', label: 'Discount Balance', currency: 'company', hidden: true },
    discount_percentage: { type: 'float', label: 'Discount Percentage', hidden: true },
    // How the early-payment discount applied to tax when posted; the FTA Audit File reads it instead of the live term.
    discount_tax_computation: { type: 'selection', label: 'Discount Tax Computation', hidden: true, readonly: true, options: [['included', 'On early payment'], ['excluded', 'Never'], ['mixed', 'Always (upon invoice)']] },
    blocked: { type: 'boolean', label: 'Blocked / In Dispute', hidden: true },
    invoice_sources: { type: 'one2many', label: 'Invoice Sources', hidden: true, fields: {
      index: { type: 'integer', label: 'Line' }, line_id: { type: 'char', label: 'Reference' }, amount: { type: 'monetary', label: 'Amount' },
      original_account_id: { type: 'many2one', relation: 'account.account', label: 'Recognition Account' },
      deferred_account_id: { type: 'many2one', relation: 'account.account', label: 'Deferred Account' },
    } },
    asset_tax_sources: { type: 'one2many', label: 'Invoice Sources', hidden: true, fields: {
      index: { type: 'integer', label: 'Line' }, line_id: { type: 'char', label: 'Reference' }, amount: { type: 'monetary', label: 'Amount' },
    } },
    // Tax lines name their tax and the base it was charged on (company currency) for the tax return.
    tax_name: { type: 'char', label: 'Tax', hidden: true },
    tax_base: { type: 'monetary', label: 'Tax Base', currency: 'company', hidden: true },
    tax_base_signed: { type: 'boolean', label: 'Tax Base', hidden: true },
    tax_zero: { type: 'boolean', label: 'Tax', hidden: true },
    // What the invoice's cash rounding added to its taxes when posted (document currency), kept on the first counterpart.
    cash_rounding_tax_doc: { type: 'monetary', label: 'Cash Rounding', hidden: true, readonly: true },
    tax_side: { type: 'selection', label: 'Tax', hidden: true, options: [['sale', 'Sales'], ['purchase', 'Purchases']] },
    tax_id: { type: 'many2one', relation: 'account.tax', label: 'Tax', hidden: true },
    group_tax_id: { type: 'many2one', relation: 'account.tax', label: 'Originator Group of Taxes', readonly: true, hidden: true },
    tax_group_id: { type: 'many2one', relation: 'account.tax.group', label: 'Tax Group', hidden: true },
    tax_include: { type: 'boolean', label: 'Included in Price', hidden: true },
    tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Taxes', widget: 'many2many_tags', hidden: true },
    tax_tag_ids: { type: 'many2many', relation: 'account.account.tag', label: 'Tax Tags', hidden: true },
    tax_grid_base: { type: 'boolean', label: 'Tax Grid Base', hidden: true },
    tax_zero_base: { type: 'boolean', label: 'Tax Zero Base', hidden: true },
    tax_grid_release: { type: 'boolean', label: 'Tax Grid Release', hidden: true },
    use_in_tax_closing: { type: 'boolean', label: 'Use in Tax Closing', hidden: true },
    tag_ids: { type: 'many2many', relation: 'account.account.tag', label: 'Tags', hidden: true },
    is_opening_balancing: { type: 'boolean', label: 'Opening Balancing Line', hidden: true },
    analytic_distribution: { type: 'distribution', label: 'Analytic Distribution', hidden: true },
    tax_repartition_line_id: { type: 'integer', label: 'Tax Repartition Line', hidden: true },
    tax_base_line_key: { type: 'char', label: 'Base Line Key', hidden: true },
  },
  onchange: (line, key, db, move, _context = {}) => {
    let updated = { ...line };
    const companyId = move?.company_id ?? db?.settings?.current_company_id ?? 1;
    const companyCurr = db ? companyCurrencyRecord(db, companyId) : null;
    const account = updated.account_id && db ? read(db, 'account.account', updated.account_id) : null;
    const lineCurrencyId = updated.currency_id ?? (account?.currency_id && account.currency_id !== companyCurr?.id ? account.currency_id : null);
    const isForeign = Boolean(lineCurrencyId && companyCurr && lineCurrencyId !== companyCurr.id);
    const entryDate = moveDate(move);

    if (key === 'account_id') {
      updated = { ...updated, tax_ids: accountDefaultTaxIds(db, account, companyId) };
      if (account?.currency_id && account.currency_id !== companyCurr?.id && !updated.currency_id) {
        updated.currency_id = account.currency_id;
      }
      if (db && !isEntryTaxLine(updated)) {
        updated = updateBaseLineTags(updated, move, db);
      }
    } else if (key === 'tax_ids' || key === 'debit' || key === 'credit') {
      if (db && !isEntryTaxLine(updated)) {
        updated = updateBaseLineTags(updated, move, db);
      }
    }

    if (isForeign && db && (!move || move.move_type === 'entry')) {
      if (key === 'currency_id') {
        updated = revalueForeignLine(db, updated, entryDate, companyId);
        if (!isEntryTaxLine(updated)) {
          updated = updateBaseLineTags(updated, move, db);
        }
      } else if (key === 'amount_currency') {
        const amt = Number(updated.amount_currency) || 0;
        if (amt === 0) {
          updated.debit = 0;
          updated.credit = 0;
        } else {
          updated = revalueForeignLine(db, updated, entryDate, companyId);
        }
        if (!isEntryTaxLine(updated)) {
          updated = updateBaseLineTags(updated, move, db);
        }
      } else if (key === 'debit' || key === 'credit') {
        if (Number(updated.amount_currency || 0) === 0) {
          updated = revalueForeignLine(db, updated, entryDate, companyId);
        }
      }
    } else if (key === 'currency_id' && (!lineCurrencyId || lineCurrencyId === companyCurr?.id)) {
      updated.amount_currency = 0;
      if (updated.currency_id === companyCurr?.id) updated.currency_id = null;
    } else if (updated.currency_id && updated.currency_id === companyCurr?.id && (key === 'debit' || key === 'credit')) {
      updated.amount_currency = roundCurrency((Number(updated.debit) || 0) - (Number(updated.credit) || 0), companyCurr);
    }
    return updated;
  },
  columnsFor: (record, db) => (record?.move_type === 'entry'
    ? [
      ['account_id', lineItem.fields.account_id],
      ['partner_id', lineItem.fields.partner_id],
      ['name', lineItem.fields.name],
      ['currency_id', { ...lineItem.fields.currency_id, optional: 'hide' }],
      ['amount_currency', { ...lineItem.fields.amount_currency, optional: 'hide' }],
      ['date_maturity', lineItem.fields.date_maturity],
      ['tax_ids', { ...lineItem.fields.tax_ids, widget: 'many2many_tags', hidden: false }],
      ['debit', lineItem.fields.debit],
      ['credit', lineItem.fields.credit],
      ...(db && analyticAccountingEnabled(db, record?.company_id) && search(db, 'account.analytic.plan').length
        ? [['analytic_distribution', { ...lineItem.fields.analytic_distribution, hidden: false }]]
        : []),
      ['tax_tag_ids', { ...lineItem.fields.tax_tag_ids, label: 'Tax Grids', hidden: false, optional: 'hide' }],
      ['discount_date', { ...lineItem.fields.discount_date, hidden: false, optional: 'hide' }],
    ]
    : null),
  totalColumns: (record) => (record?.move_type === 'entry' ? ['debit', 'credit'] : null),
  newLine: () => ({ account_id: null, partner_id: null, name: '', debit: 0, credit: 0 }),
};

/** Reversal entries linked to `r` via `reversed_entry_id`. */
const moveReversalEntries = (db, r) => (db && r?.id ? search(db, 'account.move').filter((m) => m.reversed_entry_id === r.id) : []);

/** Payments reconciled with a move, including legacy settlement rows. */
const movePayments = (db, r) => {
  if (!db || !r?.id) return [];
  const moveIds = new Set((r.payments ?? []).filter((row) => !row.reversed && !row.unapplied)
    .flatMap((row) => [row.move_id, row.payment_move_id]).filter(Boolean));
  for (const link of db.records['account.partial.reconcile'] ?? []) {
    if (!link || link.active === false || link.reversed || !(Number(link.amount) > 0)) continue;
    const otherId = link.debit_move_id === r.id ? link.credit_move_id : link.credit_move_id === r.id ? link.debit_move_id : null;
    if (!otherId || otherId === r.id) continue;
    const other = read(db, 'account.move', otherId);
    const index = link.debit_move_id === otherId ? link.debit_line_index : link.credit_line_index;
    const account = read(db, 'account.account', other?.line_ids?.[index]?.account_id);
    if (other?.state === 'posted' && ['asset_receivable', 'liability_payable'].includes(account?.account_type)) moveIds.add(otherId);
  }
  return (db.records['account.payment'] ?? []).filter((p) => moveIds.has(p.move_id));
};

/** The payment whose journal entry is this move. */
const originPayment = (db, r) => (db && r?.id ? (db.records['account.payment'] ?? []).find((p) => p.move_id === r.id) : null);

/** Cash basis entries created from this move. */
const moveCashBasisEntries = (db, r) => (db && r?.id ? search(db, 'account.move').filter((m) => m.cash_basis_origin_move_id === r.id) : []);

/** Adjusting entries linked to `r` via `deferred_adjustment_of_id`. */
const moveAdjustingEntries = (db, r) => (db && r?.id ? search(db, 'account.move').filter((m) => m.deferred_adjustment_of_id === r.id) : []);

/** Automatic entries generated from `r` via Move to Account or Change Period. */
const moveAutomaticEntries = (db, r) => (db && r?.id
  ? search(db, 'account.move').filter((m) => m.state !== 'cancel' && (m.automatic_entry_source_move_ids ?? []).includes(r.id))
  : []);

/** Validate automatic entry origin links, company isolation, and journal company membership. */
function automaticEntryMoveError(db, before, after) {
  const links = (m) => JSON.stringify(m?.automatic_entry_source_move_ids ?? []);
  const linksChanged = !before || links(before) !== links(after);
  // Origin links are set when the wizard creates the entry; a posted entry never gains or loses one.
  if (before?.state === 'posted' && linksChanged) return 'Posted entries cannot be edited; reset them to draft first';
  const sourceIds = after?.automatic_entry_source_move_ids;
  if (!Array.isArray(sourceIds) || !sourceIds.length) return null;
  if (after.move_type !== 'entry') return 'Automatic entries must be miscellaneous journal entries';
  const companyId = after.company_id ?? 1;
  const journal = after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
  if (journal?.company_id && journal.company_id !== companyId) return 'Journal and entry must belong to the same company';
  // Sources are checked when linked; resetting a source later must not freeze the entries made from it.
  if (!linksChanged) return null;
  if (!journal || journal.active === false || journal.type !== 'general') return 'Select an active miscellaneous journal for this company';
  if (sourceIds.some((id) => !Number.isInteger(id) || id < 1 || id === after.id)) {
    return 'Automatic entries can only reference posted journal entries';
  }
  if (new Set(sourceIds).size !== sourceIds.length) {
    return 'Automatic entries cannot reference the same origin entry more than once';
  }
  for (const srcId of sourceIds) {
    const src = read(db, 'account.move', srcId);
    if (!src || src.state !== 'posted') return 'Automatic entries can only reference posted journal entries';
    if ((src.company_id ?? 1) !== companyId) return 'Automatic entries cannot be created for items from different companies';
  }
  return null;
}

/** Deferral schedules referencing journal entry or invoice/bill `r`. */
const moveDeferrals = (db, r) => {
  if (!db || !r?.id) return [];
  const ids = [r.id, r.reversed_entry_id].filter(Boolean);
  return search(db, 'account.deferral').filter((d) => ids.some((mid) => deferralLinksMove(d, mid)));
};

/** Assets linked to bill or refund `r`. */
const moveAssets = (db, r) => {
  if (!db || !r?.id) return [];
  const ids = new Set([r.id, r.reversed_entry_id].filter(Boolean));
  return search(db, 'account.asset').filter((a) => ids.has(a.bill_id));
};

/** Purchase orders linked to bill or refund `r` (via purchase_id or purchase_line_id). */
const movePurchaseOrders = (db, r) => {
  if (!db || !r) return [];
  const poRecords = search(db, 'purchase.order');
  const poIds = new Set();
  const movesToCheck = [r];
  if (r.reversed_entry_id) {
    const orig = read(db, 'account.move', r.reversed_entry_id);
    if (orig) movesToCheck.push(orig);
  }
  for (const m of movesToCheck) {
    if (m.purchase_id) poIds.add(m.purchase_id);
    const lines = m.invoice_line_ids ?? [];
    const pkeys = new Set(lines.map((l) => purchaseLineId(db, l, m.purchase_id)).filter((id) => id != null));
    if (pkeys.size > 0) {
      for (const po of poRecords) {
        if (poIds.has(po.id)) continue;
        const poLines = po.order_line ?? [];
        if (poLines.some((pol) => pkeys.has(pol.id))) {
          poIds.add(po.id);
        }
      }
    }
  }
  return poRecords.filter((po) => poIds.has(po.id));
};

/** Tax return that lists `r` among its closing moves. */
const closingTaxReturn = (db, r) => (db && r?.id
  ? (db.records?.['account.return'] ?? []).find((ret) => (!r.tax_return_id || ret.id === r.tax_return_id) && (ret.closing_move_ids ?? []).includes(r.id))
  : null);

/** Bank statement line that created or wrote off entry `r`. */
const bankStatementLineForMove = (db, r) => (db && r?.id
  ? search(db, 'account.bank.statement.line').find((l) => l.bank_move_id === r.id || l.writeoff_move_id === r.id)
  : null);

/** Visible warning banner on a manual entry form when its non-zero lines do not balance. */
function unbalancedEntryWarning(db, r) {
  if (!r || r.move_type !== 'entry') return '';
  const lines = r.line_ids ?? [];
  const own = db ? companyCurrencyRecord(db, r.company_id ?? 1) : null;
  const hasAmounts = lines.some((l) => (Number(l.debit) || 0) !== 0 || (Number(l.credit) || 0) !== 0);
  if (!hasAmounts || ((!badLineSign(lines) || validStornoMove(db, r)) && isBalanced(lines, own))) return '';
  return t('The entry is not balanced.');
}

/** Whether Quick Encoding applies to `r` under its company's `quick_edit_mode` (draft covered invoices/bills only). */
export function isQuickEditEnabled(r, db) {
  if (!r || !isInvoice(r) || (r.state && r.state !== 'draft') || !db) return false;
  const companyId = r.company_id ?? currentCompany(db);
  const mode = read(db, 'res.company', companyId)?.quick_edit_mode;
  if (mode === 'out_invoices') return ['out_invoice', 'out_refund'].includes(r.move_type);
  if (mode === 'in_invoices') return ['in_invoice', 'in_refund'].includes(r.move_type);
  if (mode === 'out_and_in_invoices') return true;
  return false;
}

/** Compute quick-edit remaining amount and document currency when quick encoding is active with a non-zero target. */
function quickEditMismatch(db, r) {
  if (!isQuickEditEnabled(r, db)) return null;
  const target = Number(r.quick_edit_total_amount);
  if (r.quick_edit_total_amount == null || r.quick_edit_total_amount === '' || !Number.isFinite(target) || target === 0) return null;
  // A company without a configured currency has no total to compare yet.
  const docCurr = (db.records['res.currency'] ?? []).find((c) => c.id === r.currency_id) ?? findCompanyCurrencyRecord(db, r.company_id ?? null);
  if (!docCurr) return null;
  const currentTotal = total(r, db);
  if (currentTotal == null) return null;
  const expected = roundCurrency(target, docCurr);
  const actual = roundCurrency(currentTotal, docCurr);
  const remaining = roundCurrency(expected - actual, docCurr);
  if (isCurrencyZero(remaining, docCurr)) return null;
  return { docCurr, expected, actual, remaining };
}

/** Convert a tax-included remaining amount to the line's `price_unit` via `computeLineTaxes`. */
function quickEditLinePriceUnit(db, move, line, remaining, docCurr) {
  const specs = resolveLineTaxes(line);
  const term = db && move?.invoice_payment_term_id ? read(db, 'account.payment.term', move.invoice_payment_term_id) : null;
  const discountFactor = mixedDiscountFactor(term);
  if (!specs.length || (specs.every((t) => t.tax_include) && discountFactor === 1)) {
    return roundCurrency(remaining, docCurr);
  }
  const side = isRefund(move) ? 'refund' : 'invoice';
  const roundingMethod = companyRoundingMethod(db, move?.company_id);
  const forcedBreakdown = Array.isArray(line.tax_breakdown) && line.tax_breakdown.length
    ? line.tax_breakdown.map((t) => ({ ...t, tax_include: true }))
    : line.tax_breakdown;
  const probe = {
    ...line,
    qty: 1,
    price_unit: remaining,
    discount: 0,
    tax_include: true,
    ...(forcedBreakdown ? { tax_breakdown: forcedBreakdown } : {}),
  };
  const computed = computeLineTaxes(probe, { currency: docCurr, roundingMethod, side });
  const includedTax = specs.some((t) => t.tax_include)
    ? computed.taxes.filter((t) => t.tax_include).reduce((s, t) => s + t.amount * taxRowsFactor(t, side), 0)
    : 0;
  const baseRawPrice = computed.untaxed + includedTax;
  const effectiveTotal = discountFactor !== 1
    ? computed.untaxed + discountFactor * computed.tax
    : remaining;
  const rawPrice = Math.abs(effectiveTotal) > 1e-12 && Number.isFinite(effectiveTotal)
    ? (baseRawPrice * remaining) / effectiveTotal
    : baseRawPrice;
  const rounded = roundCurrency(rawPrice, docCurr);
  const expectedTotal = roundCurrency((Number(total(move, db)) || 0) + remaining, docCurr);
  const totalWith = (price) => total({ ...move, invoice_line_ids: [...(move.invoice_line_ids ?? []), { ...line, qty: 1, discount: 0, price_unit: price }] }, db);
  if (totalWith(rounded) === expectedTotal) return rounded;
  const precise = Math.round(rawPrice * 1e6) / 1e6;
  if (totalWith(precise) === expectedTotal) return precise;
  const step = Number(docCurr?.rounding ?? 0.01);
  let low = rawPrice - step * 2;
  let high = rawPrice + step * 2;
  for (let i = 0; i < 20; i++) {
    const mid = Math.round(((low + high) / 2) * 1e6) / 1e6;
    const roundedMid = roundCurrency(mid, docCurr);
    if (totalWith(roundedMid) === expectedTotal) return roundedMid;
    const t = totalWith(mid);
    if (t === expectedTotal) return mid;
    if (t < expectedTotal) low = mid;
    else high = mid;
  }
  return rounded;
}

/** Non-blocking form warning when Quick Encoding target differs from the computed invoice total. */
function quickEditWarning(db, r) {
  const mismatch = quickEditMismatch(db, r);
  if (!mismatch) return '';
  return t('The entered total ({entered}) does not match the computed total ({computed}).', {
    entered: formatCurrency(mismatch.expected, mismatch.docCurr),
    computed: formatCurrency(mismatch.actual, mismatch.docCurr),
  });
}

/** Whether a move can be reset back to draft under Mizan's settlement, hash, bank, and lock rules. */
function canResetMove(r, db, ctx = null) {
  if (!r || r.state === 'draft' || r.inalterable_hash || r.inventory_closing) return false;
  if (db && isOpeningDeferralMove(db, r)) return false;
  if (!isInvoice(r) && Number(r.amount_paid) > 0) return false;
  if (db && !isInvoice(r) && settlingEntries(db).has(r.id)) return false;
  if (r.move_type === 'entry' && db && bookedByBank(db, r.id)) return false;
  if (db) {
    const lock = recordLockDate(db, r, ctx);
    if (lock && moveDate(r) <= lock) return false;
  }
  return true;
}

/** Collect all reconciled counterpart item selections on a posted invoice/bill/refund before resetting it to draft. */
function invoiceSettlementSelections(db, move) {
  const activePartials = (db.records['account.partial.reconcile'] ?? []).filter((g) => g && g.active !== false && !g.reversed);
  const activePartialIds = new Set(activePartials.map((g) => g.id));
  const nonGlRows = (move.payments ?? []).filter((p) => !p.reversed && !rowPartialIds(p).some((pid) => activePartialIds.has(pid)));
  const byIndex = new Map();
  const addSelection = (lineIndex) => {
    const line = (move.line_ids ?? [])[lineIndex];
    if (!line || byIndex.has(lineIndex)) return;
    byIndex.set(lineIndex, { move_id: move.id, line_index: lineIndex, line_identity: journalItemIdentity(line) });
  };
  for (const g of activePartials) {
    if (g.debit_move_id === move.id && Number.isInteger(g.debit_line_index)) addSelection(g.debit_line_index);
    if (g.credit_move_id === move.id && Number.isInteger(g.credit_line_index)) addSelection(g.credit_line_index);
  }
  if (nonGlRows.length) {
    const counterpartIndices = (move.line_ids ?? []).flatMap((line, index) => {
      const accountType = read(db, 'account.account', line.account_id)?.account_type;
      return ['asset_receivable', 'liability_payable'].includes(accountType) ? [index] : [];
    });
    if (counterpartIndices.length === 1) {
      addSelection(counterpartIndices[0]);
    } else if (counterpartIndices.length > 1) {
      const { untargetedTouched } = installmentSettlementState(db, { ...move, payments: nonGlRows });
      for (const index of counterpartIndices) {
        if (nonGlRows.some((p) => !p.discount && p.line_index === index) || untargetedTouched.has(index)) {
          addSelection(index);
        }
      }
    }
  }
  return [...byIndex.values()];
}

/** Reset a posted or cancelled move to draft, unreconciling any settlements on invoices/bills/refunds first. */
export function resetMove(db, moveOrId, { date = null } = {}) {
  const id = typeof moveOrId === 'object' && moveOrId !== null ? moveOrId.id : moveOrId;
  const r = read(db, 'account.move', id);
  if (!r || r.state === 'draft') throw new Error('Only posted or cancelled entries can be reset to draft');
  if (r.inalterable_hash) throw new Error('Secured entries cannot be reset to draft or cancelled');
  if (isOpeningDeferralMove(db, r)) throw new Error('Cannot reset an opening deferral entry; reset or credit its source document instead');
  const lock = recordLockDate(db, r);
  if (lock && moveDate(r) <= lock) throw new Error(`The period up to ${lock} is locked`);

  let nextDb = db;
  if (isInvoice(r) && r.state === 'posted') {
    const selections = invoiceSettlementSelections(nextDb, r);
    if (selections.length) {
      const activePartials = (nextDb.records['account.partial.reconcile'] ?? []).filter(
        (g) => g && g.active !== false && !g.reversed && (g.debit_move_id === r.id || g.credit_move_id === r.id),
      );
      const unrecDate = date ?? [
        today(),
        moveDate(r),
        ...(r.payments ?? []).filter((p) => !p.reversed).map((p) => p.date),
        ...activePartials.map((g) => g.max_date ?? g.date),
      ].filter(Boolean).sort().at(-1);
      nextDb = unreconcileLedgerItems(nextDb, selections, { date: unrecDate });
    }
  }

  const fresh = read(nextDb, 'account.move', r.id);
  const draftReversals = (nextDb.records['account.move'] ?? []).filter(
    (m) => m.state === 'draft' && m.auto_post && m.auto_post !== 'no' && (m.reversed_entry_id === fresh.id || m.id === fresh.reversal_move_id),
  );
  const cancelledDb = draftReversals.reduce((acc, m) => write(cancelMove(acc, m).db, 'account.move', m.id, { auto_post: 'no' }), nextDb);
  const draftedDb = write(cancelledDb, 'account.move', fresh.id, {
    state: 'draft',
    is_move_sent: false,
    invoice_pdf_report_file: null,
    signing_user: null,
    signing_user_name: null,
    signing_signature: null,
    ...etaResetPatch(fresh),
    ...flickResetPatch(fresh),
    ...(draftReversals.some((m) => m.id === fresh.reversal_move_id) ? { reversal_move_id: null } : {}),
    ...(isInvoice(fresh) ? { line_ids: [] } : {}),
  });
  return { db: removeAnalytic(draftedDb, fresh.id) };
}

function parseResequenceName(name) {
  const value = String(name ?? '');
  const format = parseSequenceNumberFormat(value);
  const g = format.groups;
  let seq = g.seq ?? '';
  let suffix = g.suffix ?? '';
  if (format.reset === 'never' && !seq) {
    const match = value.match(/^(.*\D)?(\d+)(\D*)$/);
    if (!match) return null;
    const prefix = match[1] ?? '';
    seq = match[2];
    suffix = match[3] ?? '';
    return { prefix, seq, suffix, padding: seq.length, start: Number(seq), format: { reset: 'never', groups: { prefix1: prefix, seq, suffix } } };
  }
  if (!seq) return null;
  const prefix = value.slice(0, value.length - seq.length - suffix.length);
  return { prefix, seq, suffix, padding: seq.length, start: Number(seq), format };
}

function periodKeyForDate(db, dateStr, resetMode, companyId) {
  if (resetMode === 'never') return 'all';
  if (!validDate(dateStr)) throw new Error('Enter a valid accounting date for every resequenced entry');
  if (resetMode === 'month') return dateStr.slice(0, 7);
  if (resetMode === 'year') return dateStr.slice(0, 4);
  if (resetMode === 'year_range' || resetMode === 'year_range_month') {
    const fy = fiscalYearDates(db, dateStr, companyId);
    return resetMode === 'year_range' ? `${fy.from}:${fy.to}` : `${fy.from}:${fy.to}:${dateStr.slice(5, 7)}`;
  }
  throw new Error('Cannot derive sequence period for this format');
}

const formatSequenceYear = (yearNum, width) => String(yearNum).padStart(width, '0').slice(-width);

function prefixForPeriod(db, format, dateStr, companyId) {
  const { reset, groups: g } = format;
  if (reset === 'never') return g.prefix1 ?? '';
  if (!validDate(dateStr) || !g.year) throw new Error('Cannot derive sequence prefix for this period');
  const calYear = Number(dateStr.slice(0, 4));
  const month = dateStr.slice(5, 7);
  if (reset === 'year') {
    return `${g.prefix1 ?? ''}${formatSequenceYear(calYear, g.year.length)}${g.prefix2 ?? ''}`;
  }
  if (reset === 'month') {
    return `${g.prefix1 ?? ''}${formatSequenceYear(calYear, g.year.length)}${g.prefix2 ?? ''}${month}${g.prefix3 ?? ''}`;
  }
  if ((reset === 'year_range' || reset === 'year_range_month') && g.year_end) {
    const fy = fiscalYearDates(db, dateStr, companyId);
    const fyStartYear = Number(fy.from.slice(0, 4));
    const startYear = formatSequenceYear(fyStartYear, g.year.length);
    const endYear = formatSequenceYear(fyStartYear + 1, g.year_end.length);
    if (reset === 'year_range') {
      return `${g.prefix1 ?? ''}${startYear}${g.prefix2 ?? ''}${endYear}${g.prefix3 ?? ''}`;
    }
    return `${g.prefix1 ?? ''}${startYear}${g.prefix2 ?? ''}${endYear}${g.prefix3 ?? ''}${month}${g.prefix4 ?? ''}`;
  }
  throw new Error('Cannot derive sequence prefix for this period');
}

/** Enforce manager access, hash immutability, audit trail, and lock dates for resequencing a posted move. */
function resequenceMovePolicyError(db, move, ctx = null) {
  if (!isAccountingManager(ctx)) return 'Only accounting managers can resequence journal entries';
  if (move.inalterable_hash) return 'Secured entries cannot be resequenced';
  const companyId = move.company_id ?? 1;
  if (read(db, 'res.company', companyId)?.audit_trail) {
    return 'Posted entries keep their number while the audit trail is active';
  }
  const lock = recordLockDate(db, move, ctx);
  if (lock && moveDate(move) <= lock) return `The period up to ${lock} is locked`;
  return null;
}

function validateResequenceMoves(db, ids, ctx = null) {
  if (!isAccountingManager(ctx)) throw new Error('Only accounting managers can resequence journal entries');
  const uniqueIds = [...new Set((ids ?? []).map(Number).filter(Boolean))];
  if (!uniqueIds.length) throw new Error('Select at least one journal entry to resequence');
  const selected = uniqueIds.map((id) => read(db, 'account.move', id)).filter(Boolean);
  if (selected.length !== uniqueIds.length) throw new Error('Some selected entries were not found');
  if (selected.some((m) => m.state !== 'posted')) throw new Error('Only posted entries can be resequenced');
  if (new Set(selected.map((m) => `${m.company_id ?? 1}:${m.journal_id ?? ''}`)).size > 1) {
    throw new Error('Only entries from the same journal can be resequenced together');
  }
  for (const m of selected) {
    const err = resequenceMovePolicyError(db, m, ctx);
    if (err) throw new Error(err);
  }
  return selected;
}

/** Validate per-move and cross-move resequence constraints (used by both `resequenceMoves` and `applyDiff`). */
export function resequenceError(db, after, before, stored = null, ctx = null) {
  if (before?.state !== 'posted' || after?.state !== 'posted' || before.name === after.name) return null;
  if (!resequenceAllowed(before, after)) return 'Posted entries cannot be edited; reset them to draft first';
  const policyErr = resequenceMovePolicyError(db, after, ctx);
  if (policyErr) return policyErr;
  const companyId = after.company_id ?? 1;
  if ((db.records['account.move'] ?? []).some((m) => m.id !== after.id && m.state === 'posted' && (m.company_id ?? 1) === companyId && m.name === after.name)) {
    return 'Sequence numbers must be unique per posted entry';
  }
  if (stored) {
    const storedById = new Map((stored.records?.['account.move'] ?? []).map((m) => [m.id, m]));
    const resequenced = (db.records['account.move'] ?? []).filter((m) => {
      const old = storedById.get(m.id);
      return old?.state === 'posted' && m.state === 'posted' && old.name !== m.name;
    });
    if (resequenced.length > 1 && new Set(resequenced.map((m) => `${m.company_id ?? 1}:${m.journal_id ?? ''}`)).size > 1) {
      return 'Only entries from the same journal can be resequenced together';
    }
  }
  return null;
}

/** Preview old -> new names for a resequence selection without writing records. */
export function resequencePreview(db, ids, values = {}, ctx = null) {
  const selected = validateResequenceMoves(db, ids, ctx);
  const ordering = values.ordering ?? 'keep';
  if (!['keep', 'date'].includes(ordering)) throw new Error('Choose a valid sequence ordering');
  const sorted = [...selected].sort((a, b) => (ordering === 'date'
    ? ((moveDate(a) ?? '').localeCompare(moveDate(b) ?? '') || (a.name ?? '').localeCompare(b.name ?? '') || a.id - b.id)
    : ((a.name ?? '').localeCompare(b.name ?? '') || a.id - b.id)));
  const firstName = values.first_name ?? sorted[0].name;
  const parsed = parseResequenceName(firstName);
  if (!parsed) throw new Error('Enter a valid starting sequence number');

  const companyId = selected[0].company_id ?? 1;
  const journalId = selected[0].journal_id ?? null;
  const resetMode = parsed.format.reset;
  const periodOffsets = new Map();
  let periodIndex = 0;
  const preview = sorted.map((m) => {
    const date = moveDate(m);
    const periodKey = periodKeyForDate(db, date, resetMode, companyId);
    if (!periodOffsets.has(periodKey)) {
      periodOffsets.set(periodKey, { index: periodIndex++, count: 0 });
    }
    const info = periodOffsets.get(periodKey);
    const num = (info.index === 0 ? parsed.start : 1) + info.count;
    info.count += 1;
    const prefix = info.index === 0 ? parsed.prefix : prefixForPeriod(db, parsed.format, date, companyId);
    if (info.index > 0 && prefix === parsed.prefix) {
      throw new Error('Cannot derive sequence prefix for this period');
    }
    const newName = `${prefix}${String(num).padStart(parsed.padding, '0')}${parsed.suffix}`;
    return { id: m.id, current_name: m.name, new_name: newName, date };
  });

  const selectedIds = new Set(selected.map((m) => m.id));
  const assigned = new Set();
  const existingPosted = new Set((db.records['account.move'] ?? [])
    .filter((m) => m.state === 'posted' && (m.company_id ?? 1) === companyId && !selectedIds.has(m.id))
    .map((m) => m.name));
  const securedMoves = (db.records['account.move'] ?? [])
    .filter((m) => m.state === 'posted' && (m.company_id ?? 1) === companyId && m.inalterable_hash && (m.journal_id ?? null) === journalId && !selectedIds.has(m.id));
  for (const row of preview) {
    if (assigned.has(row.new_name) || existingPosted.has(row.new_name)) {
      throw new Error('Sequence numbers must be unique per posted entry');
    }
    assigned.add(row.new_name);
    if (securedMoves.some((sm) => (sm.name ?? '').localeCompare(row.new_name) >= 0)) {
      throw new Error(SECURED_ORDER_ERROR);
    }
  }
  return preview;
}

/** Apply resequencing to selected posted entries from the same journal. */
export function resequenceMoves(db, ids, values = {}, ctx = null) {
  const preview = resequencePreview(db, ids, values, ctx);
  let nextDb = db;
  for (const row of preview) {
    if (row.current_name === row.new_name) continue;
    const move = read(nextDb, 'account.move', row.id);
    const renamedLines = (move.line_ids ?? []).map((line) => (isDocumentNumberLine(line, row.current_name) ? { ...line, name: row.new_name } : line));
    nextDb = write(nextDb, 'account.move', move.id, {
      name: row.new_name,
      line_ids: renamedLines,
      ...(move.invoice_pdf_report_file != null ? { invoice_pdf_report_file: null } : {}),
    });
    nextDb = postNote(nextDb, 'account.move', move.id, `Resequenced from ${row.current_name} to ${row.new_name}`);
  }
  return { db: nextDb };
}

/** Wizard specification for Resequence list action (Odoo `account.resequence.wizard` parity). */
export function resequenceWizard(db, ids = [], ctx = null) {
  const selected = validateResequenceMoves(db, ids, ctx);
  const byName = [...selected].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.id - b.id);
  const dates = selected.map((m) => moveDate(m)).filter(Boolean).sort();
  const defaultFirstName = byName[0].name;
  const initialPreview = resequencePreview(db, ids, { first_name: defaultFirstName, ordering: 'keep' }, ctx);
  return {
    title: 'Resequence',
    fields: [
      { name: 'first_date', type: 'date', label: 'First Date', readonly: true, default: dates[0] ?? null },
      { name: 'end_date', type: 'date', label: 'End Date', readonly: true, default: dates.at(-1) ?? null },
      { name: 'first_name', type: 'char', label: 'First New Sequence', required: true, default: defaultFirstName },
      {
        name: 'ordering',
        type: 'selection',
        label: 'Ordering',
        required: true,
        default: 'keep',
        options: [
          ['keep', 'Keep current order'],
          ['date', 'Reorder by accounting date'],
        ],
      },
      {
        name: 'preview_moves',
        type: 'one2many',
        label: 'Preview Modifications',
        readonly: true,
        fields: {
          current_name: { type: 'char', label: 'Current Number' },
          new_name: { type: 'char', label: 'New Number' },
          date: { type: 'date', label: 'Date' },
        },
        default: initialPreview,
      },
    ],
    onchange: (vals, _key, currentDb) => {
      if (!vals?.first_name) return { preview_moves: [] };
      return { preview_moves: resequencePreview(currentDb ?? db, ids, vals, ctx) };
    },
  };
}

export const resequenceListAction = {
  label: 'Resequence',
  requiresSelection: true,
  admin: true,
  when: (_db, user) => isAccountingManager(user),
  wizard: (db, ids, opts) => resequenceWizard(db, ids, opts?.user ?? null),
  run: (db, ids, values = {}, opts) => resequenceMoves(db, ids, values, opts?.user ?? null),
};

/** Whether a posted manual entry is in an unhashed restricted journal and can be hash-locked. */
function canLockEntry(r, db) {
  if (!r || r.move_type !== 'entry' || r.state !== 'posted' || r.inalterable_hash || !r.journal_id || !db) return false;
  return Boolean(read(db, 'account.journal', r.journal_id)?.restrict_mode_hash_table);
}

/** Cancel a draft move and clear any dangling reversal link on its source entry. */
function cancelMove(db, r) {
  let next = write(db, 'account.move', r.id, { state: 'cancel', line_ids: (r.line_ids ?? []).filter((line) => line.display_type !== 'cogs') });
  const source = r.reversed_entry_id && read(next, 'account.move', r.reversed_entry_id);
  if (source?.reversal_move_id === r.id) next = write(next, 'account.move', source.id, { reversal_move_id: null });
  return { db: syncInvoicedQty(removeAnalytic(next, r.id), r) };
}

/** Convert a document-currency amount on `r` to company currency at its invoice rate (null without rate or company currency). */
function convertDocumentAmountToCompany(r, db, amount) {
  if (amount == null || !db) return amount;
  const own = findCompanyCurrencyRecord(db, r.company_id ?? 1);
  if (!own) return null;
  const doc = documentCurrency(db, r);
  if (!doc || doc.id === own.id) return roundCurrency(amount, own);
  const rate = r.invoice_currency_rate != null && Number(r.invoice_currency_rate) > 0
    ? 1 / Number(r.invoice_currency_rate)
    : conversionRate(db, doc.id, own.id, invoiceConversionDate(r), r.company_id ?? 1);
  return rate == null ? null : roundCurrency(amount * rate, own);
}

/** Company-currency signed total: posted lines when booked, else the document total at its rate (null without one). */
function signedCompanyTotal(r, db) {
  if (!r || r.move_type === 'entry' || !r.move_type) return total(r, db);
  const sign = isInbound(r) ? 1 : -1;
  if (r.state === 'posted' && (r.line_ids ?? []).length && db) {
    // Receivable/payable lines carry the document total; a zero-total invoice has none and totals 0.
    const own = findCompanyCurrencyRecord(db, r.company_id ?? 1);
    const counterpartType = ['in_invoice', 'in_refund', 'in_receipt'].includes(r.move_type) ? 'liability_payable' : 'asset_receivable';
    const net = (r.line_ids ?? []).filter((l) => read(db, 'account.account', l.account_id)?.account_type === counterpartType).reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
    return (sign * (own ? roundCurrency(Math.abs(net), own) : round2(Math.abs(net)))) || 0;
  }
  const base = total(r, db);
  if (base == null || !db) return base == null ? null : sign * base;
  const converted = convertDocumentAmountToCompany(r, db, base);
  return converted == null ? null : ((sign * converted) || 0);
}

/** Company-currency signed untaxed amount: posted base lines when booked, else document untaxed at invoice rate. */
function signedCompanyUntaxed(r, db) {
  if (!r || r.move_type === 'entry' || !r.move_type) return untaxedAmount(r, db);
  const sign = isInbound(r) ? 1 : -1;
  if (r.state === 'posted' && (r.line_ids ?? []).length && db) {
    const own = findCompanyCurrencyRecord(db, r.company_id ?? 1);
    const baseLines = (r.line_ids ?? []).filter((l) => {
      const accType = read(db, 'account.account', l.account_id)?.account_type;
      if (accType === 'asset_receivable' || accType === 'liability_payable') return false;
      if (l.display_type === 'tax' || l.display_type === 'non_deductible_tax' || isCashRoundingLine(l) || (l.tax_name && !l.tax_grid_base && !l.tax_zero)) return false;
      return true;
    });
    const balance = baseLines.reduce((sum, l) => sum + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
    return (own ? roundCurrency(balance, own) : round2(balance)) || 0;
  }
  const base = untaxedAmount(r, db);
  if (base == null) return null;
  if (!db) return base === 0 ? 0 : sign * base;
  const converted = convertDocumentAmountToCompany(r, db, base);
  return converted == null ? null : ((sign * converted) || 0);
}

/** Company-currency signed residual amount due, following booked receivable/payable balances and company-currency settlements. */
function signedCompanyResidual(r, db) {
  if (!r || r.move_type === 'entry' || !r.move_type) return residual(r, db);
  if (r.state === 'cancel') return 0;
  const resDoc = residual(r, db);
  if (resDoc == null) return null;
  if (resDoc === 0) return 0;
  const sign = isInbound(r) ? 1 : -1;
  if (r.state === 'posted' && (r.line_ids ?? []).length && db) {
    const own = findCompanyCurrencyRecord(db, r.company_id ?? 1);
    if (!own) return null;
    const roundOwn = (n) => roundCurrency(n, own);
    const counterpartType = ['in_invoice', 'in_refund', 'in_receipt'].includes(r.move_type) ? 'liability_payable' : 'asset_receivable';
    const booked = roundOwn(Math.abs((r.line_ids ?? [])
      .filter((l) => read(db, 'account.account', l.account_id)?.account_type === counterpartType)
      .reduce((s, l) => s + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0)));
    if (booked === 0) return 0;
    const activeRows = (r.payments ?? []).filter((p) => !p.reversed);
    const allocations = settlementCompanyAllocations(db, r).filter(({ row }) => !row.reversed);
    const companyAllocated = roundOwn(allocations.reduce((sum, item) => sum + item.value, 0));
    const activeDocPaid = activeRows.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const legacyDocPaid = Math.max(0, (Number(r.amount_paid) || 0) - activeDocPaid);
    const docTotal = Number(r.amount_total) || total(r, db) || 0;
    const legacyCompanyPaid = legacyDocPaid > 1e-9 && docTotal > 0 ? roundOwn(booked * legacyDocPaid / docTotal) : 0;
    const remaining = Math.max(0, roundOwn(booked - companyAllocated - legacyCompanyPaid));
    return remaining === 0 ? 0 : ((sign * remaining) || 0);
  }
  if (!db) return sign * resDoc;
  const converted = convertDocumentAmountToCompany(r, db, resDoc);
  return converted == null ? null : ((sign * converted) || 0);
}

/** Comma-separated open activity labels on an account move. */
function moveActivities(r, db) {
  return openActivitiesText(db, 'account.move', r.id);
}

const moveJournalType = (db, r) => (db && r?.journal_id ? read(db, 'account.journal', r.journal_id)?.type ?? null : null);

/** Mark the selected journal entries as reviewed. */
export function markAsReviewed(db, moveIds) {
  const ids = Array.isArray(moveIds) ? moveIds : [moveIds];
  return ids.reduce((next, id) => read(next, 'account.move', id)?.to_check
    ? write(next, 'account.move', id, { to_check: false }) : next, db);
}

const notSecuredFilter = { id: 'not_secured', label: 'Not Secured', fn: (r) => !r.inalterable_hash && r.state === 'posted' };

export const journalEntriesView = {
  defaults: { move_type: 'entry' },
  list: ['accounting_date', 'display_name', 'partner_id', 'ref', 'journal_id', 'amount_total_signed', 'state'],
  optionalList: ['invoice_date', 'activities'],
  listLabels: { display_name: 'Number', accounting_date: 'Date', invoice_date: 'Invoice Date', amount_total_signed: 'Total', state: 'Status' },
  searchFields: ['name', 'display_name', 'ref', 'partner_id', 'journal_id', 'amount_total'],
  listActions: [
    {
      label: 'Reverse Entries',
      requiresSelection: true,
      wizard: (db) => ({ title: 'Reverse Entries', fields: reversalWizardFields(null, db?.settings?.current_company_id ?? 1) }),
      run: (db, ids, values = {}) => reverseEntries(db, ids, values),
    },
    {
      label: 'Mark as reviewed',
      requiresSelection: true,
      run: (db, ids) => markAsReviewed(db, ids),
    },
    resequenceListAction,
  ],
  filters: [
    [{ id: 'unposted', label: 'Unposted', fn: (r) => r.state === 'draft' }, { id: 'posted', label: 'Posted', fn: (r) => r.state === 'posted' }],
    [
      { id: 'reversed', label: 'Reversed', fn: (r, db) => Boolean(r.reversed_entry_id || r.reversal_move_id || (db?.records?.['account.move'] ?? []).some((m) => m.state !== 'cancel' && m.reversed_entry_id === r.id)) },
      { id: 'manual', label: 'Manual', fn: (r) => !((r.auto_post && r.auto_post !== 'no') || r.auto_post_origin_id) },
      { id: 'recurring', label: 'Recurring', fn: (r) => Boolean(RECURRENCE_MONTHS[r.auto_post] || r.auto_post_origin_id) },
      { id: 'inventory_closing', label: 'Inventory Closing', fn: (r) => r.inventory_closing === true },
    ],
    [notSecuredFilter],
    [{ id: 'to_check', label: 'To Check', fn: (r) => r.to_check === true }],
    [
      { id: 'sales', label: 'Sales', fn: (r, db) => moveJournalType(db, r) === 'sale' },
      { id: 'purchases', label: 'Purchases', fn: (r, db) => moveJournalType(db, r) === 'purchase' },
      { id: 'bank', label: 'Bank', fn: (r, db) => moveJournalType(db, r) === 'bank' },
      { id: 'cash', label: 'Cash', fn: (r, db) => moveJournalType(db, r) === 'cash' },
      { id: 'credit', label: 'Credit', fn: (r, db) => moveJournalType(db, r) === 'credit' },
      { id: 'misc', label: 'Miscellaneous', fn: (r, db) => moveJournalType(db, r) === 'general' },
    ],
    monthFilters('accounting_date', 'Date', (r) => r.date ?? r.invoice_date),
    monthFilters('invoice_date', 'Invoice Date'),
  ],
  groupBys: ['partner_id', 'journal_id', 'state', 'accounting_date', 'invoice_date', 'company_id'],
};

const INVOICE_LIST_FIELDS = {
  display_name: { bold: true },
  journal_id: { optional: 'hide' },
  invoice_date: { optional: 'show' },
  date: { optional: 'hide' },
  invoice_date_due: {
    optional: 'show',
    widget: 'remaining_days',
    hideWhen: (r, db) => ['paid', 'in_payment', 'reversed', 'cancel'].includes(statusInPayment(r, db)),
  },
  invoice_origin: { optional: 'hide' },
  payment_reference: { optional: 'hide' },
  ref: { optional: 'hide' },
  invoice_user_id: { optional: 'hide' },
  activities: { optional: 'hide' },
  company_id: { optional: 'hide', multiCompanyOnly: true },
  amount_untaxed_in_currency_signed: { optional: 'show', sum: 'Total' },
  amount_untaxed_signed: { optional: 'hide', sum: 'Total' },
  amount_tax_signed: { optional: 'hide', sum: 'Total' },
  move_sent_values: { optional: 'hide' },
  amount_total_in_currency_signed: { optional: 'show', bold: true, sum: 'Total' },
  amount_residual_in_currency_signed: { optional: 'show', sum: 'Total' },
  amount_residual_signed: { optional: 'hide', sum: 'Total' },
  currency_id: { optional: 'hide' },
};

/** Highlight draft documents as info and cancelled documents as muted on invoice/bill lists. */
const invoiceListDecoration = (r) => (r.state === 'draft' ? 'info' : r.state === 'cancel' ? 'muted' : null);

/** Build Odoo 20 search panel filter groups for sales or purchase invoice/refund lists. */
const invoiceSearchFilters = ({ purchases = false } = {}) => [
  ...(!purchases ? [[
    { id: 'myinvoices', label: 'My Invoices', fn: (r, db) => Boolean(r.invoice_user_id && r.invoice_user_id === currentUserId(db)) },
  ]] : []),
  [
    { id: 'draft', label: 'Draft', fn: (r) => r.state === 'draft' },
    { id: 'posted', label: 'Posted', fn: (r) => r.state === 'posted' },
    { id: 'cancel', label: 'Cancelled', fn: (r) => r.state === 'cancel' },
  ],
  [
    notSecuredFilter,
  ],
  ...(!purchases ? [[
    { id: 'sent', label: 'Sent', fn: (r) => Boolean(r.is_move_sent) },
    { id: 'is_not_sent', label: 'Not Sent', fn: (r) => !r.is_move_sent },
  ]] : []),
  purchases
    ? [
      { id: 'in_invoice', label: 'Bills', fn: (r) => r.move_type === 'in_invoice' },
      { id: 'in_receipt', label: 'Receipt', fn: (r) => r.move_type === 'in_receipt' },
      { id: 'in_refund', label: 'Refunds', fn: (r) => r.move_type === 'in_refund' },
    ]
    : [
      { id: 'out_invoice', label: 'Invoices', fn: (r) => r.move_type === 'out_invoice' },
      { id: 'out_receipt', label: 'Receipts', fn: (r) => r.move_type === 'out_receipt' },
      { id: 'out_refund', label: 'Credit Notes', fn: (r) => r.move_type === 'out_refund' },
    ],
  [
    {
      id: 'to_check',
      label: 'To Review',
      fn: (r) => r.state === 'posted' && ['todo', 'anomaly'].includes(r.review_state),
    },
  ],
  [
    { id: 'unpaid', label: 'To Pay', fn: (r, db) => r.state !== 'cancel' && isInvoice(r) && ['not_paid', 'partial'].includes(paymentState(r, db)) },
    { id: 'in_payment', label: 'In Payment', fn: (r, db) => r.state === 'posted' && statusInPayment(r, db) === 'in_payment' },
    { id: 'overdue', label: 'Overdue', fn: (r, db) => r.state === 'posted' && isInvoice(r) && ['not_paid', 'partial'].includes(paymentState(r, db)) && Boolean(r.invoice_date_due) && r.invoice_date_due < today() },
  ],
  monthFilters('invoice_date', purchases ? 'Bill Date' : 'Invoice Date'),
  ...(purchases ? [monthFilters('date', 'Accounting Date')] : []),
  monthFilters('invoice_date_due', 'Due Date'),
];

function downloadMoves(db, moveOrIds) {
  const moves = resolveMoveSelection(db, moveOrIds);
  if (moves.some((m) => !isInvoice(m))) {
    throw new Error('Only invoices, credit notes, bills, and refunds can be downloaded');
  }
  return { db, ...resolveStoredInvoiceDownloads(moves) };
}

const sendMovesListAction = {
  label: 'Send',
  email: 'document',
  requiresSelection: true,
  wizard: sendMovesWizard,
  run: runSendMoves,
};

const downloadMovesListAction = {
  label: 'Download',
  requiresSelection: true,
  run: downloadMoves,
};

function resolvePartners(db, partnerOrIds) {
  const ids = Array.isArray(partnerOrIds) ? partnerOrIds : [partnerOrIds?.id].filter(Boolean);
  if (!ids.length) throw new Error('Select at least one partner first');
  return ids.map((id) => {
    const partner = read(db, 'res.partner', id);
    if (!partner || partner.active === false) throw new Error('Select active partners');
    return partner;
  });
}

/** Create a draft customer invoice or vendor bill for each selected partner. */
export function createPartnerInvoices(db, partnerOrIds, moveType = 'out_invoice') {
  if (!['out_invoice', 'in_invoice'].includes(moveType)) {
    throw new Error('Unsupported document type');
  }
  const partners = resolvePartners(db, partnerOrIds);
  const companyId = currentCompany(db);
  let nextDb = db;
  const createdIds = [];
  for (const partner of partners) {
    const commId = commercialPartnerId(nextDb, partner.id);
    const commercial = commId && commId !== partner.id ? read(nextDb, 'res.partner', commId) : null;
    const termField = moveType === 'in_invoice' ? 'property_supplier_payment_term_id' : 'property_payment_term_id';
    const termId = (partner[termField] ?? commercial?.[termField]) ?? null;
    const invoiceDate = today();
    const dueFields = termDue(nextDb, { partner_id: partner.id, company_id: companyId, invoice_date: invoiceDate, invoice_payment_term_id: termId }, { clear: true });
    const eligibleVendorBank = moveType === 'in_invoice'
      ? search(nextDb, 'res.partner.bank')
        .find((b) => isEligibleRecipientBank(nextDb, b, partner.id, companyId))?.id ?? null
      : null;
    const created = create(nextDb, 'account.move', {
      move_type: moveType,
      partner_id: partner.id,
      company_id: companyId,
      invoice_date: invoiceDate,
      date: invoiceDate,
      invoice_payment_term_id: termId,
      fiscal_position_id: fiscalPositionFor(nextDb, partner.id, companyId),
      ...(eligibleVendorBank ? { partner_bank_id: eligibleVendorBank } : {}),
      ...dueFields,
    });
    nextDb = created.db;
    createdIds.push(created.id);
  }
  const route = moveType === 'in_invoice' ? 'accounting/bills' : 'accounting/invoices';
  return {
    db: nextDb,
    ids: createdIds,
    go: createdIds.length === 1 ? `#/${route}/${createdIds[0]}` : `#/${route}?view=list&rel=id:${createdIds.join(',')}`,
  };
}

function partnerOpenResidual(db, partnerId, direction, companyId, date = today()) {
  if (!direction) return 0;
  if (!validDate(date)) return null;
  const invoiceType = direction === 'outbound' ? 'in_invoice' : 'out_invoice';
  const refundType = direction === 'outbound' ? 'in_refund' : 'out_refund';
  const companyCurr = companyCurrencyRecord(db, companyId);
  const docs = search(db, 'account.move').filter(
    (m) => m.state === 'posted'
      && (m.move_type === invoiceType || m.move_type === refundType)
      && (m.company_id ?? 1) === companyId
      && sameCommercialPartner(db, m.partner_id, partnerId),
  );
  let sum = 0;
  for (const m of docs) {
    const res = residual(m, db);
    if (res == null) return null;
    if (!(res > 0)) continue;
    let companyAmount;
    if (!m.currency_id || m.currency_id === companyCurr.id) {
      companyAmount = roundCurrency(res, companyCurr);
    } else {
      try {
        companyAmount = toCompany(db, m.currency_id, res, date, companyId);
      } catch {
        return null;
      }
    }
    sum += m.move_type === refundType ? -companyAmount : companyAmount;
  }
  return roundCurrency(sum, companyCurr);
}

function partnerPaymentDirection(partners, defaults = {}) {
  if (defaults.supplier_rank && !defaults.customer_rank) return 'outbound';
  if (defaults.customer_rank && !defaults.supplier_rank) return 'inbound';
  if (partners.length && partners.every((p) => (p.supplier_rank ?? 0) > 0 && !((p.customer_rank ?? 0) > 0))) {
    return 'outbound';
  }
  return null;
}

/** Build the Register Payment wizard spec for one or more selected partners. */
export function partnerRegisterPaymentWizard(db, partnerOrIds, context = {}) {
  const partners = resolvePartners(db, partnerOrIds);
  const companyId = currentCompany(db);
  const multi = partners.length > 1;
  const singlePartner = multi ? null : partners[0];
  const defaults = context?.defaults ?? {};
  const defaultDirection = partnerPaymentDirection(partners, defaults);
  const payDefaults = defaultDirection
    ? partnerPaymentMethodDefaults(db, singlePartner?.id ?? null, defaultDirection, companyId)
    : { journal_id: partnerPaymentMethodDefaults(db, null, 'inbound', companyId).journal_id, payment_method_line_id: null };
  const initialDate = today();
  const defaultAmountFor = (dir, date = initialDate) => {
    if (!singlePartner || !dir) return '';
    const open = partnerOpenResidual(db, singlePartner.id, dir, companyId, date);
    return open != null && open > 0 ? String(open) : '';
  };
  const defaultBankFor = () => (singlePartner
    ? (search(db, 'res.partner.bank').find((b) => isEligibleRecipientBank(db, b, singlePartner.id, companyId))?.id ?? null)
    : null);
  return {
    title: 'Register Payment',
    ...(multi ? { confirmLabel: 'Create Draft Payments' } : {}),
    fields: [
      {
        name: 'payment_type',
        type: 'selection',
        label: 'Payment Type',
        required: true,
        options: [['inbound', 'Receive'], ['outbound', 'Send']],
        default: defaultDirection,
      },
      {
        name: 'amount',
        type: 'monetary',
        label: multi ? 'Amount per partner' : 'Payment Amount',
        required: true,
        default: defaultAmountFor(defaultDirection, initialDate),
        ...(multi ? { help: 'Multi-partner payments are created as drafts for review before posting.' } : {}),
      },
      { name: 'date', type: 'date', label: 'Payment Date', required: true, default: initialDate },
      {
        name: 'journal_id',
        type: 'many2one',
        relation: 'account.journal',
        label: 'Payment Journal',
        required: true,
        default: payDefaults.journal_id,
        domain: (j) => (!j.company_id || j.company_id === companyId) && isLiquidityJournal(j),
      },
      {
        name: 'payment_method_line_id',
        type: 'many2one',
        relation: 'account.payment.method.line',
        label: 'Payment Method',
        default: payDefaults.payment_method_line_id,
        domain: (line, values) => {
          const dir = values && Object.hasOwn(values, 'payment_type') ? values.payment_type : defaultDirection;
          return dir ? journalMethodLines(db, values?.journal_id, dir).some((candidate) => candidate.id === line.id) : false;
        },
      },
      ...(singlePartner ? [{
        name: 'partner_bank_id',
        type: 'many2one',
        relation: 'res.partner.bank',
        label: 'Recipient Bank Account',
        default: defaultDirection === 'outbound' ? defaultBankFor() : null,
        domain: (b) => isEligibleRecipientBank(db, b, singlePartner.id, companyId),
        invisible: (vals) => vals?.payment_type !== 'outbound',
      }] : []),
      { name: 'memo', type: 'char', label: 'Memo', default: '' },
    ],
    onchange: (vals, key) => {
      const dir = vals && Object.hasOwn(vals, 'payment_type') ? vals.payment_type : defaultDirection;
      const effectiveDate = vals?.date || initialDate;
      if (key === 'payment_type') {
        if (!dir) {
          const prevIn = defaultAmountFor('inbound', effectiveDate);
          const prevOut = defaultAmountFor('outbound', effectiveDate);
          return {
            payment_method_line_id: null,
            ...(singlePartner ? { partner_bank_id: null } : {}),
            ...(singlePartner && (!vals.amount || vals.amount === prevIn || vals.amount === prevOut) ? { amount: '' } : {}),
          };
        }
        const nextDefaults = partnerPaymentMethodDefaults(db, singlePartner?.id ?? null, dir, companyId);
        const otherDir = dir === 'outbound' ? 'inbound' : 'outbound';
        return {
          ...nextDefaults,
          ...(singlePartner ? { partner_bank_id: dir === 'outbound' ? defaultBankFor() : null } : {}),
          ...(singlePartner && (!vals.amount || vals.amount === defaultAmountFor(otherDir, effectiveDate))
            ? { amount: defaultAmountFor(dir, effectiveDate) }
            : {}),
        };
      }
      if (key === 'date') {
        return singlePartner ? { amount: defaultAmountFor(dir, effectiveDate) } : {};
      }
      if (key === 'journal_id') {
        return {
          payment_method_line_id: dir
            ? partnerPaymentMethodDefaults(db, singlePartner?.id ?? null, dir, companyId, { journalId: vals.journal_id }).payment_method_line_id
            : null,
        };
      }
      return {};
    },
  };
}

/** Create a customer or vendor payment for each selected partner (posted for one partner, drafts for multiple). */
export function registerPartnerPayments(db, partnerOrIds, values = {}, context = {}) {
  const partners = resolvePartners(db, partnerOrIds);
  const companyId = currentCompany(db);
  const defaults = context?.defaults ?? {};
  const paymentType = values.payment_type ?? partnerPaymentDirection(partners, defaults);
  if (!paymentType) throw new Error('Select a payment type');
  if (!['inbound', 'outbound'].includes(paymentType)) throw new Error('Unsupported payment type');
  const partnerType = paymentType === 'outbound' ? 'supplier' : 'customer';
  const amount = promptedAmount(values.amount);
  if (!(amount > 0)) throw new Error('Enter a payment amount greater than zero');
  const date = values.date || today();
  if (!validDate(date)) throw new Error('A valid payment date is required');
  const multi = partners.length > 1;
  const defaultJournal = partnerPaymentMethodDefaults(db, multi ? null : partners[0].id, paymentType, companyId).journal_id;
  const via = paymentJournal(db, values.journal_id ?? defaultJournal, companyId);
  let nextDb = db;
  const createdIds = [];
  for (const partner of partners) {
    const methodLineId = values.payment_method_line_id && journalMethodLines(nextDb, via.id, paymentType).some((l) => l.id === values.payment_method_line_id)
      ? values.payment_method_line_id
      : partnerPaymentMethodDefaults(nextDb, partner.id, paymentType, companyId, { journalId: via.id }).payment_method_line_id;
    const created = create(nextDb, 'account.payment', {
      payment_type: paymentType,
      partner_type: partnerType,
      partner_id: partner.id,
      company_id: companyId,
      amount,
      date,
      journal_id: via.id,
      payment_method_line_id: methodLineId,
      memo: values.memo ?? '',
      ...(!multi && paymentType === 'outbound' && values.partner_bank_id ? { partner_bank_id: values.partner_bank_id } : {}),
    });
    nextDb = multi ? created.db : postPayment(created.db, read(created.db, 'account.payment', created.id));
    createdIds.push(created.id);
  }
  const route = partnerType === 'supplier' ? 'accounting/vendor-payments' : 'accounting/payments';
  return {
    db: nextDb,
    ids: createdIds,
    go: createdIds.length === 1 ? `#/${route}/${createdIds[0]}` : `#/${route}?view=list&rel=id:${createdIds.join(',')}`,
  };
}

export const partnerCreateInvoiceAction = {
  label: 'Create Invoice',
  app: 'accounting',
  requiresSelection: true,
  run: (db, ids) => createPartnerInvoices(db, ids, 'out_invoice'),
};

export const partnerCreateBillAction = {
  label: 'Create Bill',
  app: 'accounting',
  requiresSelection: true,
  run: (db, ids) => createPartnerInvoices(db, ids, 'in_invoice'),
};

export const partnerRegisterPaymentAction = {
  label: 'Register Payment',
  app: 'accounting',
  requiresSelection: true,
  wizard: partnerRegisterPaymentWizard,
  run: registerPartnerPayments,
};

export const partnerMenuActions = [
  {
    label: 'Create Invoice',
    app: 'accounting',
    when: (r) => Boolean(r?.id && r.active !== false),
    run: (db, r) => createPartnerInvoices(db, r, 'out_invoice'),
  },
  {
    label: 'Create Bill',
    app: 'accounting',
    when: (r) => Boolean(r?.id && r.active !== false),
    run: (db, r) => createPartnerInvoices(db, r, 'in_invoice'),
  },
  {
    label: 'Register Payment',
    app: 'accounting',
    when: (r) => Boolean(r?.id && r.active !== false),
    wizard: partnerRegisterPaymentWizard,
    run: registerPartnerPayments,
  },
];

const registerMethodField = (db, journalId, direction, defaultLineId = null) => ({
  name: 'payment_method_line_id', type: 'many2one', relation: 'account.payment.method.line', label: 'Payment Method',
  default: defaultLineId ?? defaultPaymentMethodLineId(db, journalId, direction),
  domain: (line, values) => journalMethodLines(db, values?.journal_id, direction).some((candidate) => candidate.id === line.id),
  invisible: (values) => {
    if (values?.withhold === 'withhold') return true;
    const j = values?.journal_id ? read(db, 'account.journal', values.journal_id) : null;
    return Boolean(j && !isMethodLineJournal(j));
  },
});

/** List action: pay every selected invoice or bill at once, one payment per partner group or one per document. */
const registerPaymentsListAction = {
  label: 'Register Payment',
  requiresSelection: true,
  wizard: (db, ids) => {
    const docs = paymentDocuments(db, ids);
    const partnerGroups = paymentDocumentGroups(db, docs);
    for (const group of partnerGroups.values()) {
      if (!(paymentDocumentsNetAmount(db, group, today()) > 0)) throw new Error('The net payment amount must be greater than zero');
    }
    const companyId = docs[0].company_id ?? 1;
    const direction = isInbound(docs[0]) ? 'inbound' : 'outbound';
    const commercialIds = new Set(docs.map((d) => commercialPartnerId(db, d.partner_id) ?? d.partner_id ?? null).filter(Boolean));
    const sharedPartnerId = commercialIds.size === 1 ? docs[0].partner_id : null;
    const payDefaults = partnerPaymentMethodDefaults(db, sharedPartnerId, direction, companyId);
    const journalId = payDefaults.journal_id;
    const generalJournalId = search(db, 'account.journal').find((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === companyId))?.id ?? null;
    const singleGroup = (vals) => {
      const groups = paymentDocumentGroups(db, docs, vals?.group_payment !== false);
      return groups.size === 1 ? groups.values().next().value : null;
    };
    const singlePayment = (vals) => Boolean(singleGroup(vals));
    const singleCurrency = (vals) => {
      const grp = singleGroup(vals);
      return grp?.[0] ? documentCurrency(db, grp[0]) : companyCurrencyRecord(db, companyId);
    };
    const totalWhResidual = (vals) => {
      const grp = singleGroup(vals) ?? [];
      const curr = singleCurrency(vals);
      return roundCurrency(grp.reduce((s, d) => s + moveWithholdingResidual(d, db), 0), curr) || 0;
    };
    const totalNetResidual = (vals) => {
      const grp = singleGroup(vals) ?? [];
      const curr = singleCurrency(vals);
      return roundCurrency(grp.reduce((s, d) => s + moveWithholdingNetResidual(d, db, residual(d, db)), 0), curr) || 0;
    };
    const defaultAmount = (vals) => {
      const group = singleGroup(vals);
      if (!group) return '';
      const curr = singleCurrency(vals);
      const baseAmt = groupPaymentRequirement(db, group, vals?.date || today()).totalCashAmount;
      if (vals?.withhold === 'withhold') return String(totalWhResidual(vals));
      if (vals?.withhold === 'payment') {
        const whRes = totalWhResidual(vals);
        return whRes > 0 ? String(Math.max(0, roundCurrency(baseAmt - whRes, curr))) : String(baseAmt);
      }
      return String(baseAmt);
    };
    const singleTaxUse = docs[0] ? withholdingTaxUseFor(docs[0]) : null;
    const singleWhEligible = (vals) => singlePayment(vals) && (
      hasWithholdingTaxes(db, companyId, singleTaxUse)
      || (singleGroup(vals) ?? []).some((d) => moveWithholdingResidual(d, db) !== 0)
    );
    const initialGroup = singleGroup({ group_payment: true });
    const initialWhRes = totalWhResidual({ group_payment: true });
    const initialNetRes = totalNetResidual({ group_payment: true });
    const initialWithhold = initialGroup ? (initialWhRes > 0 ? (initialNetRes > 0 ? 'withhold_pay' : 'withhold') : 'payment') : null;
    const initialAmtStr = defaultAmount({ group_payment: true, withhold: initialWithhold });
    const initialWhLines = initialGroup
      ? prepareDefaultWithholdingLines(db, initialGroup, { paymentAmount: Number(initialAmtStr) || 0, payCurrencyId: singleCurrency({ group_payment: true })?.id, date: today(), withhold: initialWithhold })
      : [];
    const initialJournalId = initialWithhold === 'withhold' && generalJournalId ? generalJournalId : journalId;
    return {
      title: 'Register Payment',
      fields: [
        ...(docs.length > 1 ? [{ name: 'group_payment', type: 'boolean', label: 'Group Payments', default: true }] : []),
        {
          name: 'withhold',
          type: 'selection',
          label: 'Withhold',
          options: WITHHOLD_OPTIONS,
          default: initialWithhold,
          invisible: (vals) => !singleWhEligible(vals),
        },
        {
          name: 'amount',
          type: 'monetary',
          label: 'Payment Amount',
          default: initialAmtStr,
          readonly: (vals) => !singlePayment(vals),
          invisible: (vals) => !singlePayment(vals),
        },
        {
          name: 'withholding_net_amount',
          type: 'monetary',
          label: 'Net Amount',
          readonly: true,
          default: 0,
          invisible: (vals) => !singleWhEligible(vals) || vals?.withhold === 'payment',
          compute: (vals) => {
            if (vals?.withhold === 'withhold') return 0;
            const curr = singleCurrency(vals);
            const wh = totalWithholdingLineAmount(vals?.withholding_line_ids, curr, vals?.withhold ?? initialWithhold);
            return roundCurrency((Number(vals?.amount) || 0) - wh, curr);
          },
        },
        { name: 'date', type: 'date', label: 'Payment Date', required: true, default: today() },
        {
          name: 'journal_id',
          type: 'many2one',
          relation: 'account.journal',
          label: 'Payment Journal',
          required: true,
          default: initialJournalId,
          domain: (j, vals) => (!j.company_id || j.company_id === companyId) && (vals?.withhold === 'withhold' ? (j.type === 'general' || isLiquidityJournal(j)) : isLiquidityJournal(j)),
        },
        registerMethodField(db, initialJournalId, direction, initialWithhold === 'withhold' ? null : payDefaults.payment_method_line_id),
        { name: 'memo', type: 'char', label: 'Memo', default: '' },
        {
          name: 'withholding_line_ids',
          type: 'one2many',
          label: 'Withholding Lines',
          default: initialWhLines,
          invisible: (vals) => !singleWhEligible(vals) || vals?.withhold === 'payment',
          fields: withholdingLineFieldsSpec(() => companyId, () => singleTaxUse),
          newLine: (_rec, curDb) => ({
            line_id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            tax_id: null,
            name: '',
            base_amount: 0,
            amount: 0,
            account_id: read(curDb, 'res.company', companyId)?.withholding_tax_base_account_id ?? null,
            analytic_distribution: {},
          }),
          onchange: (line, key, curDb, rec) => onchangeWithholdingLine(line, key, curDb, { ...rec, company_id: companyId, currency_id: singleCurrency(rec)?.id }),
        },
      ],
      onchange: (vals, key) => {
        if (key === 'journal_id') {
          return {
            payment_method_line_id: partnerPaymentMethodDefaults(db, sharedPartnerId, direction, companyId, { journalId: vals.journal_id }).payment_method_line_id,
          };
        }
        const curr = singleCurrency(vals);
        const grp = singleGroup(vals);
        if (key === 'date' || key === 'group_payment' || key === 'withhold') {
          const nextAmt = defaultAmount(vals);
          const nextMode = vals?.withhold ?? initialWithhold;
          const nextLines = nextMode === 'payment' || !grp
            ? (vals?.withholding_line_ids ?? [])
            : ((vals?.withholding_line_ids?.length)
              ? rescaleWithholdingLines(db, vals.withholding_line_ids, { paymentAmount: Number(nextAmt) || 0, payCurrencyId: curr?.id, companyId, withhold: nextMode })
              : prepareDefaultWithholdingLines(db, grp, { paymentAmount: Number(nextAmt) || 0, payCurrencyId: curr?.id, date: vals?.date || today(), withhold: nextMode }));
          const currentJournal = vals?.journal_id ? read(db, 'account.journal', vals.journal_id) : null;
          const journalChange = key === 'withhold'
            ? (nextMode === 'withhold' && generalJournalId
              ? { journal_id: generalJournalId, payment_method_line_id: null }
              : (nextMode !== 'withhold' && currentJournal?.type === 'general'
                ? { journal_id: journalId, payment_method_line_id: payDefaults.payment_method_line_id }
                : {}))
            : {};
          return {
            amount: nextAmt,
            withholding_line_ids: nextLines,
            ...journalChange,
          };
        }
        if (key === 'amount' && grp && (vals?.withhold ?? initialWithhold) !== 'payment') {
          return {
            withholding_line_ids: rescaleWithholdingLines(db, vals?.withholding_line_ids ?? [], { paymentAmount: Number(vals?.amount) || 0, payCurrencyId: curr?.id, companyId, withhold: vals?.withhold ?? initialWithhold }),
          };
        }
        return {};
      },
    };
  },
  run: (db, ids, values = {}) => {
    const docs = paymentDocuments(db, ids);
    const groups = paymentDocumentGroups(db, docs, values?.group_payment !== false);
    if (groups.size !== 1) {
      const { withhold: _w, withholding_line_ids: _wl, ...rest } = values ?? {};
      return registerPayments(db, ids, rest);
    }
    return registerPayments(db, ids, values);
  },
};

const INVOICE_GROUP_BYS = ['invoice_user_id', 'partner_id', 'status_in_payment', 'journal_id', 'company_id', 'invoice_date', 'invoice_date_due', 'date'];
const INVOICE_GROUP_BY_LABELS = { partner_id: 'Partner', invoice_date: 'Invoice Date', date: 'Accounting Date', status_in_payment: 'Status' };
const INVOICE_SEARCH_FIELDS = ['name', 'display_name', 'invoice_origin', 'ref', 'payment_reference', 'partner_id', 'journal_id', 'invoice_user_id'];

export const salesInvoiceView = {
  list: [
    'display_name', 'partner_id', 'journal_id', 'invoice_date', 'date', 'invoice_date_due', 'invoice_origin',
    'ref', 'invoice_user_id', 'activities', 'company_id',
    'amount_untaxed_in_currency_signed', 'amount_tax_signed', 'amount_total_in_currency_signed', 'amount_residual_in_currency_signed',
    'currency_id', 'status_in_payment', 'move_sent_values',
  ],
  listFields: INVOICE_LIST_FIELDS,
  optionalList: ['amount_untaxed_signed', 'amount_residual_signed'],
  listLabels: { display_name: 'Number', partner_id: 'Customer', invoice_date: 'Invoice Date', currency_id: 'Invoice Currency' },
  groupByLabels: INVOICE_GROUP_BY_LABELS,
  listDecoration: invoiceListDecoration,
  listActions: [sendMovesListAction, registerPaymentsListAction, downloadMovesListAction],
  searchFields: INVOICE_SEARCH_FIELDS,
  filters: invoiceSearchFilters({ purchases: false }),
  groupBys: INVOICE_GROUP_BYS,
};

export const creditNoteView = {
  ...salesInvoiceView,
  listLabels: { ...salesInvoiceView.listLabels, currency_id: 'Credit Note Currency' },
};

export const purchaseInvoiceView = {
  list: [
    'display_name', 'partner_id', 'journal_id', 'invoice_date', 'date', 'invoice_date_due', 'invoice_origin',
    'payment_reference', 'ref', 'activities', 'company_id',
    'amount_untaxed_in_currency_signed', 'amount_tax_signed', 'amount_total_in_currency_signed', 'amount_residual_in_currency_signed',
    'currency_id', 'status_in_payment', 'should_be_paid',
  ],
  listFields: INVOICE_LIST_FIELDS,
  optionalList: ['amount_untaxed_signed', 'amount_residual_signed'],
  listLabels: { display_name: 'Number', partner_id: 'Vendor', invoice_date: 'Bill Date', currency_id: 'Bill Currency' },
  groupByLabels: INVOICE_GROUP_BY_LABELS,
  listDecoration: invoiceListDecoration,
  listActions: [registerPaymentsListAction, downloadMovesListAction],
  searchFields: INVOICE_SEARCH_FIELDS,
  filters: invoiceSearchFilters({ purchases: true }),
  groupBys: INVOICE_GROUP_BYS,
};

export const vendorRefundView = {
  ...purchaseInvoiceView,
  listLabels: { ...purchaseInvoiceView.listLabels, currency_id: 'Refund Currency' },
};

/** Create a statement line for cash moved into or out of a cash journal. */
export function cashMove(db, journalId, { amount, label, date, statementId } = {}, sign = 1) {
  const journal = read(db, 'account.journal', journalId);
  if (!journal || journal.type !== 'cash') throw new Error('Cash operations are only available for cash journals');
  const num = typeof amount === 'number' ? amount : promptedAmount(amount);
  if (!Number.isFinite(num) || !(num > 0)) throw new Error('Enter a valid amount greater than 0');
  const moveLabel = (label ? String(label).trim() : '') || (sign >= 0 ? 'Put Money In' : 'Take Money Out');
  const moveDate = date || today();

  let resolvedStatementId = statementId ?? null;
  if (resolvedStatementId) {
    const stmt = read(db, 'account.bank.statement', resolvedStatementId);
    if (!stmt || stmt.journal_id !== journal.id || (stmt.company_id ?? 1) !== (journal.company_id ?? 1)) {
      throw new Error('Statement does not exist or belongs to another journal');
    }
    if (stmt.state === 'closed') throw new Error('Cannot add lines to a closed statement');
  } else {
    const openStmt = search(db, 'account.bank.statement').find(
      (s) => s.journal_id === journal.id && s.state === 'open' && s.active !== false
    );
    if (openStmt) resolvedStatementId = openStmt.id;
  }

  return create(db, 'account.bank.statement.line', {
    journal_id: journal.id,
    company_id: journal.company_id ?? 1,
    date: moveDate,
    payment_ref: moveLabel,
    amount: sign * Math.abs(num),
    state: 'to_check',
    ...(resolvedStatementId ? { statement_id: resolvedStatementId } : {}),
  });
}

export const putMoneyIn = (db, journalId, args) => cashMove(db, journalId, args, 1);
export const takeMoneyOut = (db, journalId, args) => cashMove(db, journalId, args, -1);

/** Foreign currency forced by a liquidity journal on its default account, or null for company-currency journals. */
function journalForcedCurrencyId(db, journal) {
  const currencyId = journal?.currency_id ?? null;
  if (!currencyId) return null;
  const companyCurrencyId = findCompanyCurrencyRecord(db, journal?.company_id ?? 1)?.id ?? null;
  return currencyId === companyCurrencyId ? null : currencyId;
}

/** Sync a liquidity journal's default account currency when it does not conflict with existing items or another forced currency. */
function syncLiquidityAccountCurrency(db, accountId, targetCurrencyId, { overwriteExisting = false, journalId = null } = {}) {
  const account = accountId ? read(db, 'account.account', accountId) : null;
  if (!account) return db;
  const nextCurrency = targetCurrencyId ?? null;
  const currentCurrency = account.currency_id ?? null;
  if (currentCurrency === nextCurrency) return db;
  if (currentCurrency && !overwriteExisting) return db;
  if (nextCurrency && accountCurrencyChangeError(db, account, { ...account, currency_id: nextCurrency })) {
    return db;
  }
  return write(db, 'account.account', accountId, { currency_id: nextCurrency }, journalId ? { syncFromJournalId: journalId } : undefined);
}

// Stored account groups and their parents are derived from company and code ranges.
function matchAccountGroup(groups, code, company, excluded = null, maxLength = Infinity, endCode = code) {
  return groups
    .filter((g) => {
      const start = String(g.code_prefix_start ?? '');
      const end = String(g.code_prefix_end ?? start) || start;
      const prefix = String(code ?? '').slice(0, start.length);
      const endPrefix = String(endCode ?? '').slice(0, start.length);
      return g.id !== excluded && (g.company_id ?? 1) === (company ?? 1) && start && end
        && start.length === end.length && start.length < maxLength && prefix.length === start.length && endPrefix.length === start.length
        && prefix >= start && endPrefix <= end;
    })
    .sort((a, b) => String(b.code_prefix_start).length - String(a.code_prefix_start).length || a.id - b.id)[0]?.id ?? null;
}

function recomputeAccountGroup(db, account, before) {
  const afterCode = accountCode(db, account, account.company_id);
  const beforeCode = before ? accountCode(db, before, before.company_id) : null;
  if (before && beforeCode === afterCode && before.company_id === account.company_id) return db;
  const groupId = matchAccountGroup(db.records['account.group'] ?? [], afterCode, account.company_id);
  if ((account.group_id ?? null) === groupId) return db;
  return { ...db, records: { ...db.records, 'account.account': db.records['account.account'].map((a) => a.id === account.id ? { ...a, group_id: groupId } : a) } };
}

export function recomputeAccountGroups(db) {
  const groups = db.records['account.group'] ?? [];
  const match = (...args) => matchAccountGroup(groups, ...args);
  const updatedGroups = groups.map((g) => {
    const parentId = match(g.code_prefix_start, g.company_id, g.id, String(g.code_prefix_start ?? '').length, g.code_prefix_end || g.code_prefix_start);
    return (g.parent_id ?? null) === parentId ? g : { ...g, parent_id: parentId };
  });
  const accounts = (db.records['account.account'] ?? []).map((a) => {
    const groupId = match(accountCode(db, a, a.company_id), a.company_id);
    return (a.group_id ?? null) === groupId ? a : { ...a, group_id: groupId };
  });
  return { ...db, records: { ...db.records,
    ...(db.records['account.group'] ? { 'account.group': updatedGroups } : {}),
    ...(db.records['account.account'] ? { 'account.account': accounts } : {}),
  } };
}

/**
 * Keep `company_ids` (authoritative many2many) and `company_id` (first company for backward compatibility) in sync.
 * When a legacy caller updates only `company_id` on an existing record without changing `company_ids`, adopt `[company_id]`.
 *
 * On create, `company_ids` wins whenever it agrees with an explicitly supplied `company_id`. A `company_id` that
 * contradicts `company_ids` means the caller copied a record and retargeted it (the legacy single-company API),
 * so the explicit `company_id` wins there. Legacy callers that only pass `company_id` keep their exact behaviour.
 */
function normalizeAccountCompanies(vals, before = null, { omitEmptyCompanyId = false } = {}) {
  const hasIds = vals && 'company_ids' in vals && vals.company_ids != null;
  const hasId = vals && 'company_id' in vals;
  const beforeIds = accountCompanyIds(before);
  const beforeSingle = before?.company_id ?? null;

  const explicitId = hasId && vals.company_id != null && vals.company_id !== false ? vals.company_id : null;

  let ids;
  if (!before) {
    const rawIds = hasIds ? accountCompanyIds({ company_ids: vals.company_ids }) : [];
    if (rawIds.length > 0) ids = explicitId != null && !rawIds.includes(explicitId) ? [explicitId] : rawIds;
    else if (explicitId != null) ids = [explicitId];
    else ids = [];
  } else if (hasIds) {
    const submittedIds = accountCompanyIds({ company_ids: vals.company_ids });
    if (sameCompanyList(submittedIds, beforeIds) && hasId && (vals.company_id ?? null) !== beforeSingle) {
      ids = vals.company_id != null && vals.company_id !== false ? [vals.company_id] : [];
    } else {
      ids = submittedIds;
    }
  } else if (hasId) {
    ids = vals.company_id != null && vals.company_id !== false ? [vals.company_id] : [];
  } else {
    return vals;
  }

  const primary = ids[0] ?? null;
  if (primary != null) return { ...vals, company_ids: ids, company_id: primary };
  if (omitEmptyCompanyId) {
    const { company_id: _omit, ...rest } = vals;
    return { ...rest, company_ids: [] };
  }
  return { ...vals, company_ids: [], company_id: null };
}

/** Account types whose accounts may carry asset defaults (fixed assets and other non-current assets). */
const ASSET_ACCOUNT_TYPES = ['asset_fixed', 'asset_non_current'];

/**
 * Many2one domain for a per-account account setting: an active, non-deprecated account of the same
 * company scope, never the account being edited itself.
 */
const companyAccountDomain = (candidate, account) => Boolean(
  candidate
  && candidate.id !== account?.id
  && candidate.active !== false
  && !candidate.deprecated
  && (!account || accountCoversCompanies(candidate, account)),
);

/** Per-account account settings validated as active, same-company target accounts. */
const ACCOUNT_TARGET_FIELDS = [
  ['account_stock_variation_id', 'stock variation'],
  ['account_stock_expense_id', 'stock expense'],
  ['asset_depreciation_account_id', 'depreciation'],
  ['asset_expense_account_id', 'depreciation expense'],
];

function applyCodeMappingRows(baseMap, rows) {
  const nextMap = { ...normalizeCodeByCompany(baseMap) };
  for (const row of rows) {
    if (!row || row.company_id == null || row.company_id === false) continue;
    const cid = Number(row.company_id);
    if (!Number.isSafeInteger(cid) || cid < 1) continue;
    if (row.code != null && String(row.code) !== '') nextMap[String(cid)] = String(row.code);
    else delete nextMap[String(cid)];
  }
  return nextMap;
}

function isValidRawCodeMap(db, map, before = null) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  const companies = db?.records?.['res.company'] ?? [];
  for (const [k, v] of Object.entries(map)) {
    const cid = Number(k);
    if (!Number.isSafeInteger(cid) || cid < 1) return false;
    const unchangedFromBefore = before?.code_by_company && before.code_by_company[k] === v;
    if (!unchangedFromBefore && companies.length && !companies.some((c) => c.id === cid)) return false;
    if (v != null && typeof v !== 'string') return false;
  }
  return true;
}

function normalizeAccountCodes(db, vals, before = null, { omitEmptyCompanyId = false, fullRecord = false } = {}) {
  const compVals = normalizeAccountCompanies(vals, before, { omitEmptyCompanyId });
  const { code_mapping_ids: mappingRows, ...restVals } = compVals;
  const hasMappings = Array.isArray(mappingRows);
  const hasCodeMap = 'code_by_company' in compVals;
  const effectiveIds = accountCompanyIds({ ...before, ...restVals });
  const activeCid = activeDbCompanyId(db, effectiveIds[0] ?? 1);
  const targetCid = effectiveIds.length > 0 ? (effectiveIds.includes(activeCid) ? activeCid : effectiveIds[0]) : null;

  let codeMap;
  let preserveRawMap = false;
  if (hasMappings) {
    const seedMap = hasCodeMap && isValidRawCodeMap(db, compVals.code_by_company, before)
      ? compVals.code_by_company
      : before?.code_by_company;
    codeMap = applyCodeMappingRows(seedMap, mappingRows);
  } else if (hasCodeMap) {
    if (compVals.code_by_company == null) {
      codeMap = {};
    } else if (isValidRawCodeMap(db, compVals.code_by_company, before)) {
      codeMap = normalizeCodeByCompany(compVals.code_by_company);
    } else {
      preserveRawMap = true;
      codeMap = compVals.code_by_company;
    }
  } else {
    codeMap = normalizeCodeByCompany(before?.code_by_company);
  }

  const hasExistingMap = Boolean(before?.code_by_company && Object.keys(before.code_by_company).length > 0);
  const isMultiCompanyAccount = effectiveIds.length > 1;
  // On direct `create`/`write` without explicit `code_by_company`, store `vals.code` under the active company
  // only when the account spans multiple companies or already uses per-company codes (keep single-company seeds clean).
  const touchedDirectCode = !hasCodeMap && !hasMappings && 'code' in restVals && restVals.code !== undefined && !fullRecord;
  if (touchedDirectCode && targetCid != null && !preserveRawMap && (isMultiCompanyAccount || hasExistingMap)) {
    if (String(restVals.code) !== '') codeMap[String(targetCid)] = String(restVals.code);
    else delete codeMap[String(targetCid)];
  }
  if (!before && !hasCodeMap && !hasMappings && fullRecord && targetCid != null && restVals.code && !preserveRawMap && isMultiCompanyAccount) {
    codeMap[String(targetCid)] = String(restVals.code);
  }

  // Keep stored fallback `code` populated with the primary/first company's code when mappings define per-company codes.
  let baseCode = restVals.code;
  if (!preserveRawMap && (hasMappings || hasCodeMap || (touchedDirectCode && (isMultiCompanyAccount || hasExistingMap)))) {
    const firstMapped = effectiveIds.map((id) => codeMap[String(id)]).find(Boolean)
      ?? Object.keys(codeMap).sort((a, b) => Number(a) - Number(b)).map((k) => codeMap[k]).find(Boolean);
    if (hasMappings) {
      baseCode = firstMapped ?? '';
    } else if (effectiveIds.length > 0) {
      baseCode = firstMapped ?? (String(restVals.code ?? '') === '' ? '' : (restVals.code ?? before?.code ?? ''));
    }
  }

  const out = { ...restVals };
  if (baseCode !== undefined) out.code = baseCode;
  if (preserveRawMap) {
    out.code_by_company = codeMap;
  } else if (Object.keys(codeMap).length > 0) {
    out.code_by_company = codeMap;
  } else if (before?.code_by_company || hasCodeMap || hasMappings) {
    out.code_by_company = {};
  }
  return out;
}

function compareAccountHierarchy(a, b) {
  const pa = String(a.code_path || a.code || '').split(' / ');
  const pb = String(b.code_path || b.code || '').split(' / ');
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    if (pa[i] !== pb[i]) return pa[i].localeCompare(pb[i]);
  }
  return String(a.account_type ?? '').localeCompare(String(b.account_type ?? ''))
    || String(a.name_path || a.name || '').localeCompare(String(b.name_path || b.name || ''))
    || (a.id ?? 0) - (b.id ?? 0);
}

const rateAccountCompanyId = (account) => account?.company_id ?? accountCompanyIds(account)[0] ?? null;

const fiscalRateIndexCache = new WeakMap();

function compareFiscalRatesDesc(a, b) {
  const ad = String(a?.date_from ?? '');
  const bd = String(b?.date_from ?? '');
  if (bd !== ad) return bd > ad ? 1 : -1;
  return (b?.id ?? 0) - (a?.id ?? 0);
}

/**
 * Shared per-account index of fiscal rates sorted by `date_from` desc, `id` desc.
 * Cached by the immutable `account.account.fiscal.rate` array for reuse across
 * `rate_ids` computation and report lookups.
 */
export function fiscalRateIndex(db) {
  const rows = db?.records?.['account.account.fiscal.rate'];
  if (!Array.isArray(rows) || rows.length === 0) {
    return { allByAccount: new Map(), finiteByAccount: new Map() };
  }
  const cached = fiscalRateIndexCache.get(rows);
  if (cached && cached.length === rows.length) return cached.index;
  const allByAccount = new Map();
  const finiteByAccount = new Map();
  for (const row of rows) {
    if (!row || row.account_id == null) continue;
    let list = allByAccount.get(row.account_id);
    if (!list) {
      list = [];
      allByAccount.set(row.account_id, list);
    }
    list.push(row);
    if (row.date_from && Number.isFinite(Number(row.rate))) {
      let finiteList = finiteByAccount.get(row.account_id);
      if (!finiteList) {
        finiteList = [];
        finiteByAccount.set(row.account_id, finiteList);
      }
      finiteList.push(row);
    }
  }
  for (const list of allByAccount.values()) list.sort(compareFiscalRatesDesc);
  for (const list of finiteByAccount.values()) list.sort(compareFiscalRatesDesc);
  const index = { allByAccount, finiteByAccount };
  fiscalRateIndexCache.set(rows, { length: rows.length, index });
  return index;
}

/** Binary search an account's finite rates (sorted `date_from` desc, `id` desc) for `date_from <= date`. */
export function lookupFiscalRate(rates, date) {
  if (!rates || !rates.length || !date) return null;
  let lo = 0;
  let hi = rates.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rates[mid].date_from <= date) hi = mid;
    else lo = mid + 1;
  }
  return lo < rates.length ? Number(rates[lo].rate) : null;
}

/** Fiscal rate lines belonging to one account, newest start date first. */
export function accountFiscalRatesFor(db, accountId) {
  if (accountId == null) return [];
  const list = fiscalRateIndex(db).allByAccount.get(accountId);
  return list ? [...list] : [];
}

/** Latest fiscal rate (0..100) for `account` with `date_from <= date`, else `null` (no disallowance). */
export function fiscalRateAt(db, account, date) {
  const accountId = typeof account === 'object' ? account?.id : account;
  if (accountId == null || !date) return null;
  let best = null;
  for (const row of db?.records?.['account.account.fiscal.rate'] ?? []) {
    if (row.account_id !== accountId || !row.date_from || row.date_from > date) continue;
    const rate = Number(row.rate);
    if (!Number.isFinite(rate)) continue;
    if (!best || row.date_from > best.date_from || (row.date_from === best.date_from && (row.id ?? 0) > (best.id ?? 0))) {
      best = row;
    }
  }
  return best ? Number(best.rate) : null;
}

function validateFiscalRate(line, seenDates = new Set()) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) return 'Invalid fiscal rate';
  if (!validDate(line.date_from)) return 'Start Date must be a valid date';
  if (line.rate == null || line.rate === '') return 'Fiscal Rate (%) is required';
  const rate = Number(line.rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) return 'Fiscal rate must be between 0 and 100';
  if (seenDates.has(line.date_from)) return 'A fiscal rate already exists for this account on this start date';
  seenDates.add(line.date_from);
  return null;
}

function fiscalRateDuplicateError(db, row) {
  const duplicate = (db.records['account.account.fiscal.rate'] ?? []).some(
    (r) => r.id !== row.id && r.account_id === row.account_id && r.date_from && r.date_from === row.date_from,
  );
  return duplicate ? 'A fiscal rate already exists for this account on this start date' : null;
}

function fiscalRateGuard(db, before, after, ctx) {
  const account = after.account_id ? read(db, 'account.account', after.account_id) : null;
  if (!account) return 'Select an existing account';
  if (after.company_id != null && !accountInCompany(account, after.company_id)) {
    return 'Fiscal rate company must match the account';
  }
  const err = validateFiscalRate(after);
  if (err) return err;
  // Sync re-runs uniqueness in `invariant` after authorized deletes are applied.
  return ctx?.originalDb ? null : fiscalRateDuplicateError(db, { ...after, id: before?.id ?? after.id });
}

function stripAccountComputedFields(db, accountId) {
  return {
    ...db,
    records: {
      ...db.records,
      'account.account': (db.records['account.account'] ?? []).map((a) => {
        if (a.id !== accountId || !Object.hasOwn(a, 'rate_ids')) return a;
        const { rate_ids: _omit, ...rest } = a;
        return rest;
      }),
    },
  };
}

function syncAccountRates(db, after, vals, before = null) {
  let next = stripAccountComputedFields(db, after.id);
  const companyId = rateAccountCompanyId(after);
  if (before && rateAccountCompanyId(before) !== companyId) {
    for (const row of (next.records['account.account.fiscal.rate'] ?? []).filter((r) => r.account_id === after.id)) {
      if ((row.company_id ?? null) !== companyId) {
        next = write(next, 'account.account.fiscal.rate', row.id, { company_id: companyId });
      }
    }
  }
  const hasRates = vals && Object.hasOwn(vals, 'rate_ids');
  if (!hasRates || !Array.isArray(vals.rate_ids)) return next;
  const existing = (next.records['account.account.fiscal.rate'] ?? []).filter((r) => r.account_id === after.id);
  const existingById = new Map(existing.map((r) => [r.id, r]));
  const keepIds = new Set(vals.rate_ids.map((r) => r.id).filter((id) => existingById.has(id)));
  const removeIds = existing.filter((r) => !keepIds.has(r.id)).map((r) => r.id);
  if (removeIds.length) next = unlink(next, 'account.account.fiscal.rate', removeIds);
  const updates = new Map();
  const additions = [];
  for (const row of vals.rate_ids) {
    const payload = {
      date_from: row.date_from,
      rate: Number(row.rate),
      company_id: companyId,
    };
    if (row.id && existingById.has(row.id)) {
      updates.set(row.id, payload);
    } else {
      additions.push({ ...payload, account_id: after.id });
    }
  }
  // Apply existing-row edits atomically so date swaps validate without temporary placeholder dates.
  if (updates.size) next = writeManyAtomic(next, 'account.account.fiscal.rate', updates);
  for (const payload of additions) {
    next = create(next, 'account.account.fiscal.rate', payload).db;
  }
  return next;
}

/** Resolve company default cash-difference profit/loss accounts for a new cash journal. */
function cashDifferenceAccountDefaults(db, companyId, current = {}) {
  const company = companyId ? read(db, 'res.company', companyId) : null;
  if (!company) return {};
  const validDiffAcc = (id, allowedTypes) => {
    const acc = id ? read(db, 'account.account', id) : null;
    return acc && acc.active !== false && accountInCompany(acc, companyId) && allowedTypes.includes(acc.account_type)
      ? acc.id
      : null;
  };
  const profitId = current.profit_account_id === undefined
    ? validDiffAcc(company.default_cash_difference_income_account_id, CASH_DIFF_INCOME_TYPES)
    : null;
  const lossId = current.loss_account_id === undefined
    ? validDiffAcc(company.default_cash_difference_expense_account_id, CASH_DIFF_EXPENSE_TYPES)
    : null;
  return {
    ...(profitId ? { profit_account_id: profitId } : {}),
    ...(lossId ? { loss_account_id: lossId } : {}),
  };
}

export const accountingModels = {
  'account.move.line': {
    label: 'Journal Item',
    readonly: true,
    records: (db) => (db.records['account.move'] ?? []).flatMap((move) => [
      ...(move.invoice_line_ids ?? []).filter((line) => line.line_id).map((line) => ({ ...line, id: line.line_id, move_id: move.id, company_id: move.company_id ?? 1 })),
      ...(move.line_ids ?? []).map((line, index) => ({ ...line, id: `move:${move.id}:${index}`, move_id: move.id, company_id: move.company_id ?? 1 })),
    ]),
    fields: {
      name: { type: 'char', label: 'Label' },
      move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry', readonly: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
      cogs_origin_id: { type: 'many2one', relation: 'account.move.line', label: 'COGS Origin', readonly: true },
    },
    form: { title: 'name', groups: [['move_id', 'company_id', 'cogs_origin_id']] },
  },
  'account.account': {
    label: 'Chart of Accounts',
    auditDelete: true,
    // Currency validation looks at the journal items of the whole change set, so it runs after move changes.
    guardLast: true,
    fields: {
      code: { type: 'char', label: 'Code', required: true, tracking: true, placeholder: 'e.g. 101000', placeholderField: 'placeholder_code' },
      name: { type: 'char', label: 'Account Name', required: true, tracking: true, placeholder: 'e.g. Current Assets' },
      display_name: { type: 'char', label: 'Display Name', compute: (r, db) => [r.code || accountPlaceholderCode(db, r), r.name].filter(Boolean).join(' ') },
      code_by_company: { type: 'json', label: 'Codes by Company', tracking: true },
      budget_item_ids: {
        type: 'one2many',
        relation: 'account.report.budget.item',
        label: 'Budget Items',
        readonly: true,
        lazy: true,
        compute: (r, db) => accountBudgetItems(db, r?.id).map((item) => read(db, 'account.report.budget.item', item.id)),
        fields: { budget_id: { type: 'many2one', relation: 'account.report.budget', label: 'Budget' }, date: { type: 'date', label: 'Date' }, amount: { type: 'float', label: 'Amount' } },
      },
      placeholder_code: { type: 'char', label: 'Display code', lazy: true, compute: (r, db) => accountPlaceholderCode(db, r) },
      parent_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Parent Account',
        placeholder: 'Root account',
        tracking: true,
        domain: (candidate, acc, db) => candidate.id !== acc?.id
          && (!acc || accountsShareCompanyWithHierarchy(db, candidate, acc))
          && (!acc?.id || !isAccountDescendant(db, candidate.id, acc.id)),
      },
      parent_path: { type: 'char', label: 'Parent Path', lazy: true, compute: (r, db) => accountParentPath(db, r) },
      code_path: { type: 'char', label: 'Code Path', lazy: true, compute: (r, db) => accountFieldPath(db, r, 'code') },
      name_path: { type: 'char', label: 'Name Path', lazy: true, compute: (r, db) => accountFieldPath(db, r, 'name') },
      display_mapping_tab: { type: 'boolean', label: 'Display Mapping Tab', lazy: true, compute: (_r, db) => userCompaniesForMapping(db).length > 1 },
      code_mapping_ids: {
        type: 'one2many',
        label: 'Consolidation',
        editable: true,
        noAdd: true,
        noDelete: true,
        lazy: true,
        compute: (r, db) => accountCodeMappings(db, r),
        fields: {
          company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
          code: { type: 'char', label: 'Code' },
        },
      },
      account_type: { type: 'selection', label: 'Type', options: ACCOUNT_TYPES, tracking: true },
      company_ids: {
        type: 'many2many',
        relation: 'res.company',
        label: 'Companies',
        multiCompanyOnly: true,
        adminOnly: true,
        tracking: true,
      },
      include_initial_balance: { type: 'boolean', label: 'Bring Accounts Balance Forward', readonly: true, compute: includeInitialBalance },
      non_trade: { type: 'boolean', label: 'Non Trade', hideWhen: (r) => !canBeNonTrade(r) },
      note: { type: 'text', label: 'Internal Notes' },
      currency_id: {
        type: 'many2one',
        relation: 'res.currency',
        label: 'Account Currency',
        tracking: true,
        hideWhen: (_r, db) => !hasMultiCurrency(db),
      },
      tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Default Taxes', tracking: true, domain: (r, acc) => !r.company_id || !acc || accountInCompany(acc, r.company_id) },
      fiscal_category_id: { type: 'many2one', relation: 'account.fiscal.category', label: 'Fiscal Category', tracking: true },
      rate_ids: {
        type: 'one2many',
        label: 'Fiscal Rates',
        relation: 'account.account.fiscal.rate',
        editable: true,
        tracking: true,
        fields: {
          id: { type: 'integer', label: 'ID', hidden: true, copy: false },
          date_from: { type: 'date', label: 'Start Date', required: true },
          rate: { type: 'float', label: 'Fiscal Rate (%)', required: true, help: 'Share of the expense that is not deductible' },
        },
        newLine: () => ({ date_from: today(), rate: 0 }),
        sort: (a, b) => String(b.date_from ?? '').localeCompare(String(a.date_from ?? '')) || (b.id ?? 0) - (a.id ?? 0),
        // Only the line's own fields: the account and company come from the account being saved.
        compute: (account, db) => (account?.id == null ? [] : accountFiscalRatesFor(db, account.id).map(({ id, date_from, rate }) => ({ id, date_from, rate }))),
      },
      group_id: { type: 'many2one', relation: 'account.group', label: 'Account Group', readonly: true },
      tag_ids: { type: 'many2many', relation: 'account.account.tag', label: 'Tags', domain: (r) => r.applicability === 'accounts' },
      // Stock closing (Odoo 20 parity): registered on the stock valuation account and read by the
      // inventory closing entries; hidden unless the account holds current assets, like Odoo.
      account_stock_variation_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Variation Account',
        help: 'At closing, register the inventory variation of the period into a specific account',
        hideWhen: (r) => r?.account_type !== 'asset_current',
        domain: companyAccountDomain,
      },
      account_stock_expense_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Expense Account',
        help: 'Counterpart used at closing for accounting adjustments to inventory valuation.',
        hideWhen: (r) => r?.account_type !== 'asset_current',
        domain: companyAccountDomain,
      },
      reconcile: { type: 'boolean', label: 'Allow Reconciliation', tracking: true },
      active: { type: 'boolean', label: 'Active', tracking: true },
      // Odoo 18's flag, kept for accounts that carry it: pickers, postings and account settings refuse it like an archived account.
      deprecated: { type: 'boolean', label: 'Deprecated', hidden: true, tracking: true },
      is_deferred: {
        type: 'boolean',
        label: 'Deferred',
        help: 'Check to enable deferred accounting, deferred dates will be required on invoice / bill',
        hideWhen: (r) => !isIncomeOrExpenseAccount(r),
      },
      deferred_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Deferred Account',
        help: 'Account automatically used for deferred entries on this account.',
        domain: (candidate, acc) => candidate.active !== false && candidate.id !== acc?.id && (!acc || accountCoversCompanies(candidate, acc)),
        hideWhen: (r) => !isIncomeOrExpenseAccount(r),
      },
      asset_model_id: {
        type: 'many2one',
        relation: 'account.asset.model',
        label: 'Depreciation Model',
        domain: (m, acc) => !m.company_id || (accountCompanyIds(acc).length ? accountInCompany(acc, m.company_id, { allowShared: false }) : m.company_id === 1),
      },
      ledger_depreciation_model_ids: { type: 'many2many', relation: 'account.asset.model', label: 'Ledger Depreciation Models', domain: (m, acc) => Boolean(m.ledger_group_id) && (!m.company_id || accountInCompany(acc, m.company_id, { allowShared: false })) },
      create_asset: {
        type: 'selection',
        label: 'Create Asset',
        options: [['no', 'No'], ['draft', 'Draft'], ['validate', 'Validated']],
        help: 'Create an asset in draft or validated status upon bill validation.',
      },
      // Depreciation accounts used by default when a bill line on this account creates an asset
      // without a depreciation model (Odoo 20 parity); only meaningful for fixed asset accounts.
      asset_depreciation_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Depreciation Account',
        help: 'Depreciation account used by an asset created from this account without a depreciation model.',
        hideWhen: (r) => !ASSET_ACCOUNT_TYPES.includes(r?.account_type),
        domain: companyAccountDomain,
      },
      asset_expense_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Depreciation Expense Account',
        help: 'Depreciation expense account used by an asset created from this account without a depreciation model.',
        hideWhen: (r) => !ASSET_ACCOUNT_TYPES.includes(r?.account_type),
        domain: companyAccountDomain,
      },
      asset_properties_definition: {
        type: 'properties_definition',
        label: 'Asset Properties',
        hideWhen: (r) => !ASSET_ACCOUNT_TYPES.includes(r?.account_type),
      },
      // Unrealized currency gains/losses: provision currencies this account is not revaluated in.
      exclude_provision_currency_ids: {
        type: 'many2many',
        relation: 'res.currency',
        label: 'Exclude from unrealized currency gains/losses',
        help: 'Currencies whose unrealized exchange differences on this account are not revaluated, in the report nor in the adjustment entry.',
        domain: (candidate) => candidate.active !== false,
      },
      description: { type: 'text', label: 'Description' },
      current_balance: { type: 'monetary', label: 'Balance', currency: 'company', readonly: true },
      opening_debit: {
        type: 'monetary',
        label: 'Opening Debit',
        currency: 'company',
        compute: (r, db) => openingAmounts(db, r).debit,
      },
      opening_credit: {
        type: 'monetary',
        label: 'Opening Credit',
        currency: 'company',
        compute: (r, db) => openingAmounts(db, r).credit,
      },
      account_status: {
        type: 'one2many',
        label: 'Audit Statuses',
        relation: 'account.audit.account.status',
        readonly: true,
        fields: {
          audit_id: { type: 'many2one', relation: 'account.return', label: 'Audit' },
          status: { type: 'selection', label: 'Status', options: AUDIT_ACCOUNT_STATUSES },
          company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
        },
        compute: (r, db) => (r?.id == null ? [] : (db?.records?.['account.audit.account.status'] ?? []).filter((s) => s.account_id === r.id)),
      },
      audit_status: {
        type: 'selection',
        label: 'Audit Status',
        options: AUDIT_ACCOUNT_STATUSES,
        readonly: true,
        compute: (r, db) => accountAuditStatus(db, r?.id, db?.context?.audit_id ?? db?.settings?.audit_id ?? getActiveAudit()),
      },
    },
    onRead: (r, db, activeCompany) => {
      if (!r?.code_by_company) return r;
      const resolved = accountCode(db, r, null, activeCompany);
      return resolved !== r.code ? { ...r, code: resolved } : r;
    },
    defaults: () => ({ account_type: 'expense', active: true, tax_ids: [], company_ids: [] }),
    prepareCreate: (db, vals) => ({ db, vals: normalizeAccountCodes(db, vals, null, { omitEmptyCompanyId: true }) }),
    prepareWrite: (db, vals, before) => {
      const hasOpeningDebit = vals && 'opening_debit' in vals;
      const hasOpeningCredit = vals && 'opening_credit' in vals;
      let nextDb = db;
      let nextVals = vals;
      if (hasOpeningDebit || hasOpeningCredit) {
        const companyId = openingCompanyId(db, before);
        const current = openingAmounts(db, before, companyId);
        const d = hasOpeningDebit ? (Number(vals.opening_debit) || 0) : current.debit;
        const c = hasOpeningCredit ? (Number(vals.opening_credit) || 0) : current.credit;
        nextDb = setOpeningBalance(db, before.id, { debit: d, credit: c, companyId });
        // The amounts live on the opening entry; the account only computes them.
        const { opening_debit: _debit, opening_credit: _credit, ...rest } = vals;
        nextVals = rest;
      }
      if (nextVals && ('code' in nextVals || 'code_by_company' in nextVals || 'code_mapping_ids' in nextVals || 'company_ids' in nextVals || 'company_id' in nextVals)) {
        nextVals = normalizeAccountCodes(nextDb, nextVals, before, { omitEmptyCompanyId: false });
      }
      if (nextDb === db && nextVals === vals) return null;
      return { db: nextDb, vals: nextVals };
    },
    finalizeWrite: (db, vals, before) => {
      const fullRecord = !before || ('id' in vals && vals.id === before.id);
      return normalizeAccountCodes(db, vals, before, { omitEmptyCompanyId: fullRecord, fullRecord });
    },
    guard: (db, before, after, ctx, vals) => {
      const beforeIds = accountCompanyIds(before);
      const afterIds = accountCompanyIds(after);
      const companiesChanged = before && (!sameCompanyList(beforeIds, afterIds) || (before.company_id ?? null) !== (after.company_id ?? null));
      if (ctx?.isAdmin === false && (companiesChanged || (!before && afterIds.length > 1))) {
        return 'Only administrators can change account companies';
      }
      if (ctx?.companies) {
        const touched = before
          ? [...beforeIds.filter((id) => !afterIds.includes(id)), ...afterIds.filter((id) => !beforeIds.includes(id))]
          : afterIds;
        if (touched.some((id) => !ctx.companies.has(id))) {
          return "No access to this company's account.account records";
        }
        const normMapValue = (v) => (v == null || v === '' ? null : v);
        const isPlainMap = (m) => m != null && typeof m === 'object' && !Array.isArray(m);
        const beforeMap = isPlainMap(before?.code_by_company) ? before.code_by_company : {};
        const afterMap = isPlainMap(after?.code_by_company) ? after.code_by_company : {};
        for (const k of new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)])) {
          if (normMapValue(beforeMap[k]) === normMapValue(afterMap[k])) continue;
          const cid = Number(k);
          if (Number.isSafeInteger(cid) && cid >= 1 && !ctx.companies.has(cid)) {
            return "No access to this company's account.account records";
          }
        }
      }
      if (after.non_trade && !canBeNonTrade(after)) return 'Non Trade requires a receivable or payable account';
      const stockClosingError = stockClosingAccountError(db, before, after);
      if (stockClosingError) return stockClosingError;
      const useError = accountTypeGuard(db, before, after);
      if (useError) return useError;
      const codeError = accountCodeGuard(db, before, after);
      if (codeError) return codeError;
      if (after.parent_id != null && after.parent_id !== false) {
        const parent = read(db, 'account.account', after.parent_id);
        if (!parent) return 'Select an existing parent account';
        if (after.id && parent.id === after.id) return 'An account cannot be its own parent';
        if (!accountsShareCompanyWithHierarchy(db, parent, after)) {
          return 'Parent account must belong to the same company';
        }
        if (after.id && isAccountDescendant(db, parent.id, after.id)) {
          return 'Parent account hierarchy cannot contain a cycle';
        }
      }
      if ((after.tag_ids ?? []).some((id) => read(db, 'account.account.tag', id)?.applicability !== 'accounts')) return 'Select only account tags';
      for (const taxId of after.tax_ids ?? []) {
        const tax = read(db, 'account.tax', taxId);
        if (!tax) return 'Select an existing default tax';
        if (tax.company_id && !accountInCompany(after, tax.company_id)) return 'Tax belongs to another company';
      }
      if (after.fiscal_category_id) {
        const category = read(db, 'account.fiscal.category', after.fiscal_category_id);
        if (!category) return 'Select an existing fiscal category';
        if (afterIds.length && category.company_id && !accountInCompany(after, category.company_id)) return 'Fiscal category must belong to the account company';
      }
      const hasInlineRates = vals
        ? Object.hasOwn(vals, 'rate_ids') && vals.rate_ids !== undefined
        : Object.hasOwn(after ?? {}, 'rate_ids') && after.rate_ids !== undefined;
      if (hasInlineRates) {
        const rateList = vals ? vals.rate_ids : after.rate_ids;
        if (!Array.isArray(rateList)) return 'Fiscal rates must be a list';
        const seenDates = new Set();
        for (const row of rateList) {
          const rateErr = validateFiscalRate(row, seenDates);
          if (rateErr) return rateErr;
        }
      }
      if (after.asset_model_id) {
        const model = read(db, 'account.asset.model', after.asset_model_id);
        if (!model) return 'Select an existing asset model';
        if (model.company_id && !(afterIds.length ? accountInCompany(after, model.company_id, { allowShared: false }) : model.company_id === 1)) {
          return 'Asset model must belong to the account company';
        }
      }
      const ledgerGroups = new Set();
      if (!Array.isArray(after.ledger_depreciation_model_ids ?? [])) return 'Select valid ledger depreciation models';
      for (const id of after.ledger_depreciation_model_ids ?? []) {
        const model = read(db, 'account.asset.model', id);
        if (!model?.ledger_group_id || !model.ledger_journal_id) return 'Select a ledger group and journal on each ledger depreciation model';
        if (model.company_id && !(afterIds.length ? accountInCompany(after, model.company_id, { allowShared: false }) : model.company_id === 1)) return 'Asset model must belong to the account company';
        if (ledgerGroups.has(model.ledger_group_id)) return 'Only one depreciation model per ledger group is allowed';
        ledgerGroups.add(model.ledger_group_id);
      }
      if (after.create_asset === 'validate') {
        const model = after.asset_model_id ? read(db, 'account.asset.model', after.asset_model_id) : null;
        if (!model?.account_depreciation_id || !model?.account_depreciation_expense_id) return 'Validated asset creation needs a depreciation model with depreciation accounts';
      }
      if (after.deferred_account_id) {
        const defAcc = read(db, 'account.account', after.deferred_account_id);
        if (!defAcc || defAcc.active === false) return 'Select an active deferred account';
        if (after.id && defAcc.id === after.id) return 'An account cannot defer to itself';
        if (!accountCoversCompanies(defAcc, after)) return 'Deferred account must belong to the account company';
      }
      // Per-account stock, asset and unrealized FX settings: same-company active targets, no self reference.
      for (const [field, label] of ACCOUNT_TARGET_FIELDS) {
        if (!after[field]) continue;
        const target = read(db, 'account.account', after[field]);
        const changed = !before || (before[field] ?? null) !== after[field];
        if (!target || (changed && (target.active === false || target.deprecated))) return `Select an active ${label} account`;
        if (after.id && target.id === after.id) return `An account cannot reference itself as its ${label} account`;
        if (!accountCoversCompanies(target, after)) return `The ${label} account must belong to the account company`;
      }
      for (const currencyId of after.exclude_provision_currency_ids ?? []) {
        const currency = read(db, 'res.currency', currencyId);
        if (!currency || (currency.active === false && !(before?.exclude_provision_currency_ids ?? []).includes(currencyId))) {
          return 'Select an active currency to exclude from unrealized currency gains/losses';
        }
      }
      if (after.currency_id) {
        const currency = read(db, 'res.currency', after.currency_id);
        if (!currency) return 'Select an existing account currency';
        if (currency.active === false) return 'Select an active account currency';
      }
      const currencyError = accountCurrencyChangeError(db, before, after);
      if (currencyError) return currencyError;
      if (before && (before.currency_id ?? null) !== (after.currency_id ?? null)) {
        const nextCurrency = after.currency_id ?? null;
        const linkedLiquidity = (db.records['account.journal'] ?? []).filter(
          (j) => j.id !== ctx?.syncFromJournalId
            && j.active !== false
            && isLiquidityJournal(j)
            && j.default_account_id === after.id,
        );
        const conflictsWithJournal = (j) => {
          if (j.currency_id) return j.currency_id !== nextCurrency;
          if (!nextCurrency) return false;
          const journalCompanyCurrencyId = findCompanyCurrencyRecord(db, j.company_id ?? after.company_id ?? 1)?.id ?? null;
          return nextCurrency !== journalCompanyCurrencyId;
        };
        if (linkedLiquidity.some(conflictsWithJournal)) {
          return 'Another journal uses this default account with a different currency';
        }
      }
      if (before && companiesChanged) {
        if (accountBudgetItems(db, before.id).some((item) => {
          const budget = read(db, 'account.report.budget', item.budget_id);
          return budget && !accountInCompany(after, budget.company_id);
        })) return 'The account of a budget item must be available to the budget company';
        const openingMoveIds = new Set((db.records['res.company'] ?? []).map((c) => c.account_opening_move_id).filter(Boolean));
        const isReferencedInOpeningMove = (db.records['account.move'] ?? []).some(
          (m) => openingMoveIds.has(m.id)
            && (m.line_ids ?? []).some((l) => l.account_id === before.id)
            && !accountInCompany(after, m.company_id ?? 1),
        );
        if (isReferencedInOpeningMove) {
          return 'An account referenced by an opening entry cannot be moved to another company';
        }
        if (afterIds.length > 0) {
          const hasMovesOutsideAfter = [...(db.records['account.move'] ?? []), ...(ctx?.finalRecords?.['account.move'] ?? [])].some(
            (m) => (m.line_ids ?? []).some((l) => l.account_id === before.id && !accountInCompany(after, l.company_id ?? m.company_id ?? 1)),
          );
          if (hasMovesOutsideAfter) {
            return "You can't unlink this company from this account since there are some journal items linked to it.";
          }
        }
        const journalFields = [
          'default_account_id',
          'suspense_account_id',
          'non_deductible_account_id',
          'profit_account_id',
          'loss_account_id',
          'outstanding_receipts_account_id',
          'outstanding_payments_account_id',
        ];
        const hasJournalRef = (db.records['account.journal'] ?? []).some((j) => {
          const jCompany = j.company_id ?? 1;
          return journalFields.some((field) => j[field] === before.id)
            && accountInCompany(before, jCompany)
            && !accountInCompany(after, jCompany);
        }) || (db.records['account.payment.method.line'] ?? []).some((line) => {
          if (line.payment_account_id !== before.id) return false;
          const j = line.journal_id ? read(db, 'account.journal', line.journal_id) : null;
          const lineCompany = j?.company_id ?? line.company_id ?? 1;
          return accountInCompany(before, lineCompany) && !accountInCompany(after, lineCompany);
        });
        if (hasJournalRef) {
          return "You can't unlink this company from this account because a journal still references it.";
        }
        const companyAccountFields = Object.entries(companyModels['res.company']?.fields ?? {})
          .filter(([, f]) => f.type === 'many2one' && f.relation === 'account.account')
          .map(([field]) => field);
        const hasCompanyRef = (db.records['res.company'] ?? []).some((c) => companyAccountFields.some((field) => {
          if (c[field] !== before.id) return false;
          const allowShared = !['account_default_receivable_id', 'account_default_payable_id'].includes(field);
          return (accountInCompany(before, c.id, { allowShared }) || accountInCompany(before, c.id))
            && !accountInCompany(after, c.id, { allowShared });
        }));
        if (hasCompanyRef) {
          return "You can't unlink this company from this account because company settings still reference it.";
        }
        const hasDeferredRef = (db.records['account.account'] ?? []).some(
          (a) => a.id !== before.id
            && a.deferred_account_id === before.id
            && accountCoversCompanies(before, a)
            && !accountCoversCompanies(after, a),
        );
        if (hasDeferredRef) {
          return "You can't unlink this company from this account because another account's deferred account references it.";
        }
        const hasLinkedAccountRef = (db.records['account.account'] ?? []).some(
          (a) => a.id !== before.id
            && ACCOUNT_TARGET_FIELDS.some(([field]) => a[field] === before.id)
            && accountCoversCompanies(before, a)
            && !accountCoversCompanies(after, a),
        );
        if (hasLinkedAccountRef) {
          return "You can't unlink this company from this account because another account still references it.";
        }
        const assetRecords = (ctx?.finalRecords ?? db.records)['account.asset'] ?? [];
        if (assetRecords.some((asset) => assetReferencesUnlinkedCompany(asset, before, after))) {
          return "You can't unlink this company from this account because an asset still references it.";
        }
        const assetModelRecords = (ctx?.finalRecords ?? db.records)['account.asset.model'] ?? [];
        if (assetModelRecords.some((model) => assetReferencesUnlinkedCompany(model, before, after))) {
          return "You can't unlink this company from this account because a depreciation model still references it.";
        }
        const hasChildRef = (db.records['account.account'] ?? []).some(
          (a) => a.id !== before.id
            && a.parent_id === before.id
            && !accountsShareCompanyWithHierarchy(db, after, a),
        );
        if (hasChildRef) {
          return "You can't unlink this company from this account because a child account references it.";
        }
      }
      const addedIds = before ? afterIds.filter((id) => !beforeIds.includes(id)) : afterIds;
      const addedSingle = after.company_id != null && after.company_id !== false
        && after.company_id !== before?.company_id && !beforeIds.includes(after.company_id)
        ? [after.company_id]
        : [];
      const hasCompanies = (db.records['res.company'] ?? []).length > 0;
      if ([...addedIds, ...addedSingle].some((id) => (hasCompanies || id !== 1) && !read(db, 'res.company', id))) {
        return 'Select an existing company';
      }
      return null;
    },
    onCreate: (db, account, _before, vals) => syncAccountRates(recomputeAccountGroup(db, account), account, vals),
    onWrite: (db, account, before, vals) => {
      let nextDb = recomputeAccountGroup(db, account, before);
      if ('company_id' in account && account.company_id == null) {
        nextDb = {
          ...nextDb,
          records: {
            ...nextDb.records,
            'account.account': (nextDb.records['account.account'] ?? []).map((a) => {
              if (a.id !== account.id || !('company_id' in a) || a.company_id != null) return a;
              const { company_id: _omit, ...rest } = a;
              return rest;
            }),
          },
        };
      }
      return syncAccountRates(nextDb, account, vals, before);
    },
    onUnlink: (db, account) => {
      if (!db.records['account.account.fiscal.rate'] && !db.records['account.audit.account.status']) return db;
      return {
        ...db,
        records: {
          ...db.records,
          ...(db.records['account.account.fiscal.rate']
            ? { 'account.account.fiscal.rate': db.records['account.account.fiscal.rate'].filter((r) => r.account_id !== account.id) }
            : {}),
          ...(db.records['account.audit.account.status']
            ? { 'account.audit.account.status': db.records['account.audit.account.status'].filter((r) => r.account_id !== account.id) }
            : {}),
        },
      };
    },
    invariant: (db, rec) => {
      if ((db.records?.['account.account.fiscal.rate'] ?? []).some(
        (r) => r.account_id === rec.id && r.company_id != null && !accountInCompany(rec, r.company_id),
      )) {
        return 'Fiscal rate company must match the account';
      }
      if ((db.records?.['account.audit.account.status'] ?? []).some(
        (r) => r.account_id === rec.id && !accountInCompany(rec, r.company_id ?? 1),
      )) {
        return 'Account must belong to the audit company';
      }
      return null;
    },
    protectDelete: accountDeleteGuard,
    sort: compareAccountHierarchy,
    listHierarchy: (r, db) => accountHierarchyDepth(db, r),
    listDecoration: (r) => (r.active === false ? 'muted' : ''),
    groupBys: ['account_type', 'group_id'],
    kanban: { title: 'name', lines: ['code', 'account_type'] },
    list: ['code', 'name', 'account_type', 'parent_id', 'opening_debit', 'opening_credit', 'reconcile', 'currency_id'],
    listFields: {
      parent_id: { optional: 'hide' },
      currency_id: { optional: (db) => (hasMultiCurrency(db) ? 'show' : 'hide') },
      opening_debit: { optional: 'hide' },
      opening_credit: { optional: 'hide' },
    },
    editableList: ['reconcile', 'opening_debit', 'opening_credit'],
    onchange: (r, key, db) => {
      if (key === 'account_type' && !canBeNonTrade(r)) return { non_trade: false };
      if (key === 'code') {
        const ids = accountCompanyIds(r);
        const currentMap = normalizeCodeByCompany(r.code_by_company);
        if (Object.keys(currentMap).length === 0 && ids.length <= 1) return {};
        const activeCid = activeDbCompanyId(db, ids[0] ?? 1);
        const cid = ids.length > 0 ? (ids.includes(activeCid) ? activeCid : ids[0]) : activeCid;
        const nextMap = { ...currentMap };
        if (r.code != null && String(r.code) !== '') nextMap[String(cid)] = String(r.code);
        else delete nextMap[String(cid)];
        return {
          code_by_company: nextMap,
          ...(Array.isArray(r.code_mapping_ids)
            ? { code_mapping_ids: accountCodeMappings(db, { ...r, code_by_company: nextMap }) }
            : {}),
        };
      }
      if (key === 'code_mapping_ids' && Array.isArray(r.code_mapping_ids)) {
        const nextMap = applyCodeMappingRows(r.code_by_company, r.code_mapping_ids);
        const cid = activeDbCompanyId(db, accountCompanyIds(r)[0] ?? 1);
        const ids = accountCompanyIds(r);
        const nextCode = (explicitAccountCode(db, { ...r, code_by_company: nextMap }, cid))
          ?? ids.map((id) => nextMap[String(id)]).find(Boolean)
          ?? Object.keys(nextMap).sort((a, b) => Number(a) - Number(b)).map((k) => nextMap[k]).find(Boolean)
          ?? r.code;
        return { code_by_company: nextMap, code: nextCode ?? '' };
      }
      return {};
    },
    views: ['list', 'kanban'],
    form: {
      title: 'display_name',
      titleFields: ['code', 'name'],
      smart: [{ label: 'Balance', valueField: 'current_balance', value: (db, r) => accountBalance(db, r), target: (r) => `accounting/journal-items?account=${r.id}` }],
      tabs: [
        {
          label: 'Accounting',
          groups: [
            ['account_type', 'group_id', 'company_ids', 'currency_id', 'tax_ids', 'fiscal_category_id', 'tag_ids', 'account_stock_variation_id', 'account_stock_expense_id', 'reconcile', 'non_trade', 'active', 'parent_id'],
            ['is_deferred', 'deferred_account_id', 'create_asset', 'asset_model_id', 'ledger_depreciation_model_ids', 'asset_depreciation_account_id', 'asset_expense_account_id', 'asset_properties_definition', 'exclude_provision_currency_ids'],
            ['description', 'note'],
          ],
        },
        {
          name: 'mapping',
          label: 'Consolidation',
          when: (r) => Boolean(r.display_mapping_tab),
          fields: ['code_mapping_ids'],
        },
        {
          label: 'Fiscal Rates',
          fields: ['rate_ids'],
        },
        { label: 'Budget Items', fields: ['budget_item_ids'], readonly: true },
      ],
    },
  },

  'account.group': {
    label: 'Account Groups',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      code_prefix_start: { type: 'char', label: 'Code Prefix Start' },
      code_prefix_end: { type: 'char', label: 'Code Prefix End' },
      parent_id: {
        type: 'many2one',
        relation: 'account.group',
        label: 'Parent Group',
        readonly: true,
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
    },
    defaults: () => ({}),
    createDefaults: (db) => ({ company_id: currentCompany(db) }),
    guard: (db, before, after) => {
      const start = String(after.code_prefix_start ?? '');
      const end = String(after.code_prefix_end ?? start) || start;
      if (start && end && start.length !== end.length) return 'Account group prefixes must have the same length';
      if (start && end && (db.records['account.group'] ?? []).some((g) => {
        const otherStart = String(g.code_prefix_start ?? '');
        const otherEnd = String(g.code_prefix_end ?? otherStart) || otherStart;
        return g.id !== (before?.id ?? after.id) && (g.company_id ?? 1) === (after.company_id ?? 1) && otherStart.length === start.length && otherEnd.length === start.length && start <= otherEnd && otherStart <= end;
      })) return 'Account Groups with the same granularity cannot overlap';
      if (after.code_prefix_start && after.code_prefix_end && String(after.code_prefix_start) > String(after.code_prefix_end)) {
        return 'Code Prefix Start must not be greater than Code Prefix End';
      }
      return null;
    },
    onCreate: recomputeAccountGroups,
    onWrite: recomputeAccountGroups,
    onUnlink: recomputeAccountGroups,
    sort: (a, b) => String(a.code_prefix_start ?? '').localeCompare(String(b.code_prefix_start ?? '')) || String(a.name ?? '').localeCompare(String(b.name ?? '')),
    list: ['code_prefix_start', 'code_prefix_end', 'name', 'parent_id', 'company_id'],
    form: { title: 'name', groups: [['name', 'parent_id', 'company_id'], ['code_prefix_start', 'code_prefix_end']] },
  },

  'account.account.fiscal.rate': {
    label: 'Fiscal Rates',
    fields: {
      account_id: { type: 'many2one', relation: 'account.account', label: 'Account', required: true },
      date_from: { type: 'date', label: 'Start Date', required: true, tracking: true },
      rate: { type: 'float', label: 'Fiscal Rate (%)', required: true, tracking: true, help: 'Share of the expense that is not deductible' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
    },
    defaults: () => ({}),
    createDefaults: (db, vals) => {
      const account = vals?.account_id ? read(db, 'account.account', vals.account_id) : null;
      return { company_id: account ? rateAccountCompanyId(account) : null };
    },
    prepareWrite: (db, vals) => {
      if (vals && 'account_id' in vals && !('company_id' in vals)) {
        const account = vals.account_id ? read(db, 'account.account', vals.account_id) : null;
        if (account) return { db, vals: { ...vals, company_id: rateAccountCompanyId(account) } };
      }
      return null;
    },
    finalizeWrite: (db, vals, before) => {
      if (!before && vals && !('company_id' in vals) && vals.account_id) {
        const account = read(db, 'account.account', vals.account_id);
        if (account) return { ...vals, company_id: rateAccountCompanyId(account) };
      }
      return vals;
    },
    guardLast: true,
    guard: fiscalRateGuard,
    invariant: (db, rec) => fiscalRateDuplicateError(db, rec),
    sort: (a, b) => String(b.date_from ?? '').localeCompare(String(a.date_from ?? '')) || (b.id ?? 0) - (a.id ?? 0),
    list: ['account_id', 'date_from', 'rate', 'company_id'],
    form: { title: 'date_from', groups: [['account_id', 'company_id'], ['date_from', 'rate']] },
  },

  'account.fiscal.category': {
    label: 'Fiscal Categories',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      code: { type: 'char', label: 'Code', copy: false },
      active: { type: 'boolean', label: 'Active' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      account_ids: {
        type: 'one2many', label: 'Accounts', readonly: true,
        compute: (r, db) => (db.records['account.account'] ?? []).filter((a) => a.fiscal_category_id === r.id && accountInCompany(a, r.company_id)),
        fields: { code: { type: 'char', label: 'Code' }, name: { type: 'char', label: 'Account Name' } },
      },
    },
    defaults: () => ({ active: true }),
    guard: (db, before, after) => {
      if (before && before.company_id !== after.company_id && (db.records['account.account'] ?? []).some((a) => a.fiscal_category_id === after.id && !accountInCompany(a, after.company_id))) {
        return 'Fiscal category must belong to the account company';
      }
      const code = String(after.code ?? '').trim();
      const companyId = after.company_id ?? 1;
      const keyChanged = !before || String(before.code ?? '').trim() !== code || (before.company_id ?? 1) !== companyId;
      if (code && keyChanged) {
        const duplicate = (db.records['account.fiscal.category'] ?? []).some(
          (c) => c.id !== (before?.id ?? after.id) && (c.company_id ?? 1) === companyId && String(c.code ?? '').trim() === code,
        );
        if (duplicate) return 'Fiscal category code must be unique per company';
      }
      return null;
    },
    list: ['name', 'code', 'company_id'],
    form: { title: 'name', groups: [['name', 'code'], ['company_id', 'active']], tabs: [{ label: 'Accounts', fields: ['account_ids'], readonly: true }] },
  },

  'account.journal': {
    label: 'Journals',
    views: ['list', 'kanban'],
    searchFields: ['name', 'code'],
    guard: (db, before, after, _ctx, vals) => {
      const companyId = after.company_id ?? 1;
      const currencyChanged = !before || (before.currency_id ?? null) !== (after.currency_id ?? null);
      const defaultAccountChanged = !before || (before.default_account_id ?? null) !== (after.default_account_id ?? null);
      const becameLiquidity = !before || (!isLiquidityJournal(before) && isLiquidityJournal(after));
      const unarchived = before?.active === false && after.active !== false;
      if (isLiquidityJournal(after) && after.default_account_id && (currencyChanged || defaultAccountChanged || becameLiquidity || unarchived)) {
        const account = read(db, 'account.account', after.default_account_id);
        if (account) {
          const accountCurrency = account.currency_id ?? null;
          const journalCurrency = after.currency_id ?? null;
          const companyCurrencyId = findCompanyCurrencyRecord(db, companyId)?.id ?? null;
          const effectiveJournalCurrency = journalCurrency ?? companyCurrencyId;
          const forcedJournalCurrency = journalForcedCurrencyId(db, after);
          if (accountCurrency && accountCurrency !== effectiveJournalCurrency && (before || journalCurrency)) {
            return 'The journal and its default account must use the same currency';
          }
          if (forcedJournalCurrency && !accountCurrency && !accountCurrencyChangeError(db, account, { ...account, currency_id: forcedJournalCurrency })) {
            return 'The journal and its default account must use the same currency';
          }
        }
      }
      if (after.sequence_override_regex) {
        try { journalSequenceRegex(after.sequence_override_regex); } catch (error) { return error.message; }
      }
      if (currencyChanged && after.currency_id) {
        const currency = read(db, 'res.currency', after.currency_id);
        if (!currency || currency.active === false) return 'The journal currency must be active';
      }
      if (after.journal_group_id) {
        const group = read(db, 'account.journal.group', after.journal_group_id);
        if (!group || (after.company_id && group.company_id && group.company_id !== after.company_id)) return 'The ledger must belong to the journal company';
      }
      if (before?.id) {
        const companies = db.records['res.company'] ?? [];
        for (const [field, label] of [
          ['tax_cash_basis_journal_id', 'Cash Basis Journal'],
          ['currency_exchange_journal_id', 'Exchange Difference Journal'],
          ['account_revaluation_journal_id', 'Revaluation Journal'],
          ['account_tax_return_journal_id', 'Tax Return Journal'],
          ['automatic_entry_default_journal_id', 'Automatic Entry Journal'],
        ]) {
          const blockedOwner = companies.find((c) => c[field] === before.id && (after.active === false || after.type !== 'general' || (after.company_id && after.company_id !== c.id)));
          if (blockedOwner) {
            return `Clear the ${label} of company ${blockedOwner.name} before archiving this journal or changing its type or company`;
          }
        }
        if ((before.currency_id ?? null) !== (after.currency_id ?? null)) {
          const statementLines = (db.records['account.bank.statement.line'] ?? []).filter((l) => l.journal_id === before.id);
          if (statementLines.some((l) => !l.currency_id || !read(db, 'res.currency', l.currency_id))) {
            return 'Cannot change journal currency when existing transactions cannot be safely interpreted in their original currency';
          }
        }
      }
      const linkedOnlineAccount = before?.id ? onlineAccountForJournal(db, before.id) : null;
      if (linkedOnlineAccount) {
        if (!isOnlineFeedJournal(after)) return 'A journal linked to an online account must remain a bank or credit card journal';
        if (after.company_id && after.company_id !== (linkedOnlineAccount.company_id ?? 1)) return 'Cannot change the company of a journal linked to an online account';
        if (before?.bank_statements_source === 'online_sync' && after.bank_statements_source !== 'online_sync') {
          return 'Cannot change the bank feeds source of a journal linked to an online account';
        }
      }
      if (after.previous_bank_statements_source != null && after.bank_statements_source !== 'online_sync') {
        return 'Previous bank feeds source can only be stored while online synchronization is active';
      }
      const checkAccount = (field, label, allowedTypes = null) => {
        if (!after[field]) return null;
        if (allowedTypes && !allowedTypes.includes(after.type)) {
          return `${label} is only valid for ${allowedTypes.join('/')} journals`;
        }
        const account = read(db, 'account.account', after[field]);
        if (!account || account.active === false || !accountInCompany(account, companyId)) {
          return `Select an active ${label.toLowerCase()} belonging to this journal company`;
        }
        return null;
      };
      const accountErr = checkAccount('default_account_id', 'Default account')
        ?? checkAccount('suspense_account_id', 'Suspense account', ['bank', 'cash', 'credit'])
        ?? checkAccount('non_deductible_account_id', 'Private share account', ['purchase'])
        ?? checkAccount('profit_account_id', 'Profit account', ['cash', 'bank'])
        ?? checkAccount('loss_account_id', 'Loss account', ['cash', 'bank'])
        ?? checkAccount('outstanding_receipts_account_id', 'Outstanding receipts account', ['bank', 'cash', 'credit'])
        ?? checkAccount('outstanding_payments_account_id', 'Outstanding payments account', ['bank', 'cash', 'credit']);
      if (accountErr) return accountErr;
      if (after.bank_account_id) {
        if (after.type !== 'bank') return 'Bank account number is only valid for bank journals';
        const bankAcc = read(db, 'res.partner.bank', after.bank_account_id);
        if (!bankAcc || bankAcc.active === false || (bankAcc.company_id && bankAcc.company_id !== companyId)) {
          return 'Select an active bank account belonging to this journal company';
        }
      }
      if (after.sepa_pain_version != null && after.sepa_pain_version !== '') {
        if (after.type !== 'bank') return 'SEPA Pain Version is only valid for bank journals';
        if (!isValidSepaPainVersion(after.sepa_pain_version)) return 'Select a valid SEPA Pain Version';
      }
      const alias = typeof after.vendor_bill_email_alias === 'string' ? after.vendor_bill_email_alias.trim() : '';
      if (alias) {
        if (after.type !== 'purchase') return 'Vendor bill email alias is only valid for purchase journals';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alias)) return 'Enter a valid email address for the vendor bill alias';
        const duplicate = (db.records['account.journal'] ?? []).find(
          (j) => j.id !== (before?.id ?? after.id) && j.active !== false &&
            typeof j.vendor_bill_email_alias === 'string' &&
            j.vendor_bill_email_alias.trim().toLowerCase() === alias.toLowerCase(),
        );
        if (duplicate) return 'This vendor bill email alias is already used by another active journal';
      }
      if (after.is_self_billing && !['sale', 'purchase'].includes(after.type)) {
        return 'Self Billing is only valid for sale and purchase journals';
      }
      if (before && Boolean(before.is_self_billing) !== Boolean(after.is_self_billing)
        && (db.records['account.move'] ?? []).some((move) => move.state === 'posted' && move.journal_id === before.id)) {
        return 'Self Billing cannot change after entries are posted in this journal';
      }
      if (after.invoice_template_pdf_report_id != null && after.invoice_template_pdf_report_id !== '') {
        if (!['sale', 'purchase'].includes(after.type)) {
          return 'Invoice report is only valid for sale and purchase journals';
        }
        const validReports = (accountingModels['account.journal']?.fields?.invoice_template_pdf_report_id?.options ?? INVOICE_PDF_REPORTS).map(([k]) => k);
        if (!validReports.includes(after.invoice_template_pdf_report_id)) {
          return 'Select a valid invoice report';
        }
      }
      return journalSequenceGuard(db, before, after) ?? secureHeadsGuard(db, before, after) ?? journalMethodLineGuard(db, before, after, vals);
    },
    protectDelete: (db, journal, staged) => ((journal.secure_chain_heads ?? []).length ? 'Journals with secure chains cannot be deleted' : null)
      ?? (db.records?.['account.payment.method.line'] ?? []).filter((l) => l.journal_id === journal.id).map((l) => protectMethodLineDelete(db, l, staged)).find(Boolean),
    fields: {
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      name: { type: 'char', label: 'Journal', required: true },
      code: { type: 'char', label: 'Sequence Prefix', required: true, optional: 'show' },
      type: {
        type: 'selection', label: 'Type', required: true,
        options: [['sale', 'Sales'], ['purchase', 'Purchase'], ['cash', 'Cash'], ['bank', 'Bank'], ['credit', 'Credit Card'], ['general', 'Miscellaneous']],
        help: 'Select "Sales" for customer invoices journals; "Purchase" for vendor bills journals; "Cash", "Bank" or "Credit Card" for customer or vendor payments; "Miscellaneous" for everything else.',
      },
      color: { type: 'integer', label: 'Color' },
      show_on_dashboard: { type: 'boolean', label: 'Show on Dashboard' },
      active: { type: 'boolean', label: 'Active', optional: 'hide' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, optional: 'hide' },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency', optional: 'hide', domain: (currency) => currency.active !== false },
      journal_group_id: { type: 'many2one', relation: 'account.journal.group', label: 'Ledger' },
      sequence_override_regex: { type: 'text', label: 'Sequence Override Regex', hidden: true },
      refund_sequence: {
        type: 'boolean', label: 'Dedicated Credit Note Sequence',
        help: 'Check this box if you don\'t want to share the same sequence for invoices and credit notes made from this journal',
      },
      is_self_billing: {
        type: 'boolean',
        label: 'Self Billing',
        help: 'This journal is for self-billing invoices. Invoices will be created using a different sequence per partner.',
      },
      invoice_template_pdf_report_id: {
        type: 'selection',
        label: 'Invoice report',
        options: INVOICE_PDF_REPORTS,
        hideWhen: () => (accountingModels['account.journal']?.fields?.invoice_template_pdf_report_id?.options ?? INVOICE_PDF_REPORTS).length <= 1,
      },
      payment_sequence: {
        type: 'boolean', label: 'Dedicated Payment Sequence',
        help: 'Check this box if you don\'t want to share the same sequence on payments and bank transactions posted on this journal',
      },
      invoice_sequence_prefix: { type: 'char', label: 'Invoice Sequence Prefix' },
      invoice_sequence_next_number: { type: 'integer', label: 'Next Invoice Number' },
      refund_sequence_prefix: { type: 'char', label: 'Refund Sequence Prefix' },
      refund_sequence_next_number: { type: 'integer', label: 'Next Refund Number' },
      default_account_id: {
        type: 'many2one', relation: 'account.account', label: 'Default Account', optional: 'show',
        required: (r, _db, { isNew } = {}) => ['sale', 'purchase'].includes(r?.type) || (!isNew && isLiquidityJournal(r)),
      },
      suspense_account_id: {
        type: 'many2one', relation: 'account.account', label: 'Suspense Account',
        help: 'Bank statements transactions will be posted on the suspense account until the final reconciliation allowing finding the right account.',
      },
      non_deductible_account_id: {
        type: 'many2one', relation: 'account.account', label: 'Private Share Account',
        help: 'Account used to register the private part of mixed expenses.',
      },
      profit_account_id: { type: 'many2one', relation: 'account.account', label: 'Profit Account' },
      loss_account_id: { type: 'many2one', relation: 'account.account', label: 'Loss Account' },
      default_for_payments: { type: 'boolean', label: 'Default Payment Journal' },
      outstanding_receipts_account_id: { type: 'many2one', relation: 'account.account', label: 'Outstanding Receipts' },
      outstanding_payments_account_id: { type: 'many2one', relation: 'account.account', label: 'Outstanding Payments' },
      inbound_payment_method_line_ids: {
        type: 'one2many',
        relation: 'account.payment.method.line',
        label: 'Incoming Payments',
        editable: true,
        copy: false,
        compute: (r, db) => computeJournalMethodLines(r, db, 'inbound'),
        fields: {
          id: { type: 'integer', label: 'ID', hidden: true },
          sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
          payment_method_id: {
            type: 'many2one',
            relation: 'account.payment.method',
            label: 'Payment Method',
            required: true,
            domain: (m) => m.payment_type === 'inbound',
          },
          name: { type: 'char', label: 'Name', required: true },
          payment_account_id: {
            type: 'many2one',
            relation: 'account.account',
            label: 'Outstanding Receipts Account',
            domain: methodLineAccountDomain,
          },
        },
        newLine: (_r, db) => defaultNewJournalMethodLine(db, 'inbound'),
        onchange: methodLineOnchange,
      },
      outbound_payment_method_line_ids: {
        type: 'one2many',
        relation: 'account.payment.method.line',
        label: 'Outgoing Payments',
        editable: true,
        copy: false,
        compute: (r, db) => computeJournalMethodLines(r, db, 'outbound'),
        fields: {
          id: { type: 'integer', label: 'ID', hidden: true },
          sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
          payment_method_id: {
            type: 'many2one',
            relation: 'account.payment.method',
            label: 'Payment Method',
            required: true,
            domain: (m) => m.payment_type === 'outbound',
          },
          name: { type: 'char', label: 'Name', required: true },
          payment_account_id: {
            type: 'many2one',
            relation: 'account.account',
            label: 'Outstanding Payments Account',
            domain: methodLineAccountDomain,
          },
        },
        newLine: (_r, db) => defaultNewJournalMethodLine(db, 'outbound'),
        onchange: methodLineOnchange,
      },
      check_next_number: { type: 'integer', label: 'Next Check Number' },
      check_manual_sequencing: { type: 'boolean', label: 'Manual Numbering' },
      check_printing_layout: {
        type: 'selection',
        label: 'Check Layout',
        options: [
          ['top', 'Top'],
          ['middle', 'Middle'],
          ['bottom', 'Bottom'],
        ],
      },
      sepa_pain_version: {
        type: 'selection',
        label: 'SEPA Pain Version',
        options: SEPA_PAIN_VERSIONS,
      },
      bank_account_id: {
        type: 'many2one', relation: 'res.partner.bank', label: 'Bank Account Number',
        domain: (b, j, db) => {
          const cid = j?.company_id ?? 1;
          const comp = db && read(db, 'res.company', cid);
          return (!b.company_id || b.company_id === cid) && (!comp?.partner_id || b.partner_id === comp.partner_id);
        },
      },
      bank_statements_source: {
        type: 'selection', label: 'Bank Feeds', widget: 'radio',
        options: [
          ['undefined', 'Undefined Yet'],
          ['file_import', 'Manual (or import CAMT, CSV, JPEG, OFX, PDF, PNG, XLS, XLSX)'],
          ['online_sync', 'Online Synchronization'],
        ],
        required: (r) => r?.type === 'bank',
      },
      previous_bank_statements_source: {
        type: 'selection', label: 'Previous Bank Feeds', hidden: true,
        options: [
          ['none', 'Not Set'],
          ['undefined', 'Undefined Yet'],
          ['file_import', 'Manual (or import CAMT, CSV, JPEG, OFX, PDF, PNG, XLS, XLSX)'],
          ['online_sync', 'Online Synchronization'],
        ],
      },
      restrict_mode_hash_table: { type: 'boolean', label: 'Secure Posted Entries with Hash' },
      disable_dashboard_graph: { type: 'boolean', label: 'Disable chart to speed up dashboard' },
      invoice_reference_type: {
        type: 'selection', label: 'Communication Type',
        options: [['none', 'None'], ['partner', 'Based on Customer'], ['invoice', 'Based on Invoice']],
      },
      invoice_reference_model: {
        type: 'selection', label: 'Communication Standard',
        options: [
          ['odoo', 'Full Reference (INV/2024/00001)'],
          ['euro', 'European (RF83INV202400001)'],
          ['number', 'Numbers only (202400001)'],
        ],
      },
      secure_chain_heads: { type: 'one2many', label: 'Secure Chain Heads', hidden: true, fields: {
        company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
        count: { type: 'integer', label: 'Count' }, last_sequence: { type: 'integer', label: 'Sequence' },
        last_hash: { type: 'char', label: 'Hash' }, last_move_id: { type: 'many2one', relation: 'account.move', label: 'Last Entry' },
        last_move_name: { type: 'char', label: 'Last Entry Number' },
      } },
      vendor_bill_email_alias: {
        type: 'char',
        label: 'Vendor Bills Email Alias',
        help: 'Full routing address (e.g. bills@example.com) where vendor invoices sent to this address are associated with this purchase journal. Leave blank if not used.',
      },
      loan_properties_definition: {
        type: 'properties_definition',
        label: 'Loan Properties',
      },
    },
    defaults: () => ({
      type: 'general', active: true, sequence: 10, color: 0, show_on_dashboard: true,
      refund_sequence: false, payment_sequence: false, restrict_mode_hash_table: false, disable_dashboard_graph: false,
      check_manual_sequencing: false, check_printing_layout: 'top',
    }),
    prepareCreate: (db, vals) => {
      let nextVals = { ...vals };
      if (nextVals.invoice_template_pdf_report_id === '') nextVals.invoice_template_pdf_report_id = null;
      // createDefaults gives liquidity journals the active company only after this hook runs.
      const company_id = vals.company_id === undefined && isLiquidityJournal(vals) ? currentCompany(db) : vals.company_id;
      const forcedCurrency = journalForcedCurrencyId(db, { ...vals, company_id });
      if (['bank', 'cash'].includes(nextVals.type) && !nextVals.default_account_id) {
        const company = company_id ? read(db, 'res.company', company_id) : null;
        const prefix = nextVals.type === 'bank' ? company?.bank_account_code_prefix : company?.cash_account_code_prefix;
        if (prefix && String(prefix).trim()) {
          const code = nextPrefixedAccountCode(db, company_id, String(prefix).trim());
          const createdAcc = create(db, 'account.account', {
            name: nextVals.name || (nextVals.type === 'bank' ? 'Bank' : 'Cash'),
            code,
            account_type: 'asset_cash',
            company_id,
            ...(forcedCurrency ? { currency_id: forcedCurrency } : {}),
          });
          db = createdAcc.db;
          nextVals.default_account_id = createdAcc.id;
        }
      }
      if (isLiquidityJournal(vals) && nextVals.default_account_id && forcedCurrency) {
        db = syncLiquidityAccountCurrency(db, nextVals.default_account_id, forcedCurrency);
      }
      for (const [field] of METHOD_LINE_FIELDS) {
        if (Array.isArray(nextVals[field]) && nextVals[field].some((l) => l?.id != null && l.id !== '')) {
          delete nextVals[field];
        }
      }
      return { db, vals: nextVals };
    },
    prepareWrite: (db, vals, before) => {
      let nextVals = { ...vals };
      if ('invoice_template_pdf_report_id' in nextVals && nextVals.invoice_template_pdf_report_id === '') {
        nextVals.invoice_template_pdf_report_id = null;
      }
      const nextRecord = { ...before, ...vals };
      const currencyChanged = 'currency_id' in vals && (vals.currency_id ?? null) !== (before?.currency_id ?? null);
      const defaultAccountChanged = 'default_account_id' in vals && (vals.default_account_id ?? null) !== (before?.default_account_id ?? null);
      const becameLiquidity = !isLiquidityJournal(before) && isLiquidityJournal(nextRecord);
      const unarchived = before?.active === false && nextRecord.active !== false;
      if ((currencyChanged || defaultAccountChanged || becameLiquidity || unarchived) && isLiquidityJournal(nextRecord) && nextRecord.default_account_id) {
        const targetAccountId = nextRecord.default_account_id;
        const targetCurrencyId = journalForcedCurrencyId(db, nextRecord);
        db = syncLiquidityAccountCurrency(db, targetAccountId, targetCurrencyId, {
          overwriteExisting: currencyChanged && !defaultAccountChanged && !becameLiquidity,
          journalId: before?.id ?? null,
        });
      }
      if (nextVals.type !== undefined) {
        if (nextVals.type === 'bank') {
          if (nextVals.sepa_pain_version === undefined && (before?.type !== 'bank' || !before?.sepa_pain_version)) {
            nextVals.sepa_pain_version = DEFAULT_SEPA_PAIN_VERSION;
          }
        } else if (nextVals.sepa_pain_version === undefined) {
          nextVals.sepa_pain_version = null;
        }
        if (nextVals.type !== 'purchase' && nextVals.vendor_bill_email_alias === undefined && before?.vendor_bill_email_alias) {
          nextVals.vendor_bill_email_alias = null;
        }
        if (!['sale', 'purchase'].includes(nextVals.type)) {
          if (nextVals.is_self_billing === undefined && before?.is_self_billing) nextVals.is_self_billing = false;
          if (nextVals.invoice_template_pdf_report_id === undefined && before?.invoice_template_pdf_report_id) nextVals.invoice_template_pdf_report_id = null;
        }
      }
      return { db, vals: nextVals };
    },
    createDefaults: (db, vals = {}) => {
      const companyId = vals.company_id ?? currentCompany(db);
      return {
        ...(isLiquidityJournal(vals) && vals.company_id === undefined ? { company_id: companyId } : {}),
        ...(vals.payment_sequence === undefined ? { payment_sequence: isLiquidityJournal(vals) } : {}),
        ...(vals.refund_sequence === undefined ? derivedRefundSequence(vals) : {}),
        ...(vals.type === 'bank' && vals.bank_statements_source === undefined ? { bank_statements_source: 'undefined' } : {}),
        ...(vals.type === 'bank' && vals.sepa_pain_version === undefined ? { sepa_pain_version: DEFAULT_SEPA_PAIN_VERSION } : {}),
        ...(vals.type === 'sale' && vals.invoice_reference_type === undefined ? { invoice_reference_type: 'invoice' } : {}),
        ...(vals.type === 'sale' && vals.invoice_reference_model === undefined ? { invoice_reference_model: 'odoo' } : {}),
        ...(vals.type === 'cash' ? cashDifferenceAccountDefaults(db, companyId, vals) : {}),
      };
    },
    onchange: (r, key, db, context = {}) => {
      if (key === 'type') {
        const cashOrBank = isMethodLineJournal(r);
        const companyId = r.company_id || (db ? currentCompany(db) : 1);
        const cashDefaults = db && !r.id ? cashDifferenceAccountDefaults(db, companyId) : {};
        const keepCashOrBank = ['cash', 'bank'].includes(r.type);
        const leavingCashToBank = !r.id && r.type === 'bank' && context?.previous?.type === 'cash';
        const clearProfit = (!keepCashOrBank && r.profit_account_id)
          || (leavingCashToBank && r.profit_account_id && !isFieldEdited('profit_account_id', context) && r.profit_account_id === cashDefaults.profit_account_id);
        const clearLoss = (!keepCashOrBank && r.loss_account_id)
          || (leavingCashToBank && r.loss_account_id && !isFieldEdited('loss_account_id', context) && r.loss_account_id === cashDefaults.loss_account_id);
        const methodLines = db && !r.id
          ? {
              inbound_payment_method_line_ids: cashOrBank ? defaultJournalLinesForForm(db, r.type, 'inbound') : [],
              outbound_payment_method_line_ids: cashOrBank ? defaultJournalLinesForForm(db, r.type, 'outbound') : [],
            }
          : {};
        return {
          ...(isLiquidityJournal(r) && !r.company_id ? { company_id: companyId } : {}),
          ...(r.type === 'bank' && !r.bank_statements_source ? { bank_statements_source: 'undefined' } : r.type !== 'bank' && r.bank_statements_source ? { bank_statements_source: null } : {}),
          ...(r.type !== 'bank' && r.bank_account_id ? { bank_account_id: null } : {}),
          ...(r.type === 'bank' && !r.sepa_pain_version ? { sepa_pain_version: DEFAULT_SEPA_PAIN_VERSION } : r.type !== 'bank' && r.sepa_pain_version ? { sepa_pain_version: null } : {}),
          ...(r.type !== 'purchase' && r.vendor_bill_email_alias ? { vendor_bill_email_alias: null } : {}),
          ...(r.type !== 'purchase' && r.non_deductible_account_id ? { non_deductible_account_id: null } : {}),
          ...(!isLiquidityJournal(r) && r.suspense_account_id ? { suspense_account_id: null } : {}),
          ...(!isLiquidityJournal(r) && r.outstanding_receipts_account_id ? { outstanding_receipts_account_id: null } : {}),
          ...(!isLiquidityJournal(r) && r.outstanding_payments_account_id ? { outstanding_payments_account_id: null } : {}),
          ...(!['sale', 'purchase'].includes(r.type) && r.is_self_billing ? { is_self_billing: false } : {}),
          ...(!['sale', 'purchase'].includes(r.type) && r.invoice_template_pdf_report_id ? { invoice_template_pdf_report_id: null } : {}),
          ...(r.type === 'sale' && !r.invoice_reference_type ? { invoice_reference_type: 'invoice' } : {}),
          ...(r.type === 'sale' && !r.invoice_reference_model ? { invoice_reference_model: 'odoo' } : {}),
          ...(clearProfit ? { profit_account_id: null } : {}),
          ...(clearLoss ? { loss_account_id: null } : {}),
          ...(db && !r.id && r.type === 'cash' ? cashDifferenceAccountDefaults(db, companyId, {
            profit_account_id: r.profit_account_id || undefined,
            loss_account_id: r.loss_account_id || undefined,
          }) : {}),
          payment_sequence: isLiquidityJournal(r),
          ...(r.refund_sequence ? {} : derivedRefundSequence(r)),
          ...methodLines,
        };
      }
      if (key === 'company_id' && db && !r.id && r.type === 'cash') {
        const nextCompanyId = r.company_id || currentCompany(db);
        const prevCompanyId = context?.previous?.company_id || currentCompany(db);
        const prevDefaults = cashDifferenceAccountDefaults(db, prevCompanyId);
        const nextDefaults = cashDifferenceAccountDefaults(db, nextCompanyId);
        const isValidCompanyAcc = (id) => {
          const acc = id ? read(db, 'account.account', id) : null;
          return Boolean(acc && acc.active !== false && accountInCompany(acc, nextCompanyId));
        };
        const out = {};
        for (const field of ['profit_account_id', 'loss_account_id']) {
          const fieldEdited = context?.editedFields ? isFieldEdited(field, context) : false;
          const curVal = r[field] || null;
          const curValid = curVal ? isValidCompanyAcc(curVal) : false;
          const wasAutoFilled = !fieldEdited && (!curVal || !curValid || (prevDefaults[field] != null && curVal === prevDefaults[field]));
          if (wasAutoFilled || (curVal && !curValid)) {
            out[field] = nextDefaults[field] ?? null;
          }
        }
        return out;
      }
      return {};
    },
    onCreate: (db, after, _before, vals) => syncJournalMethodLines(db, after, vals),
    onWrite: (db, after, before, vals) => syncJournalMethodLines(db, after, vals, before),
    onUnlink: (db, removed) => unlinkJournalMethodLines(db, removed),
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || a.id - b.id,
    filters: [[
      { id: 'sales', label: 'Sales', fn: (r) => r.type === 'sale' },
      { id: 'purchases', label: 'Purchases', fn: (r) => r.type === 'purchase' },
      { id: 'liquidity', label: 'Liquidity', fn: (r) => isLiquidityJournal(r) },
      { id: 'miscellaneous', label: 'Miscellaneous', fn: (r) => r.type === 'general' },
    ], [
      { id: 'archived', label: 'Archived', includeArchived: true, fn: (r) => r.active === false },
    ]],
    kanban: { title: 'name', lines: ['code', 'type'], counter: { label: 'Entries', model: 'account.move', field: 'journal_id' } },
    list: ['sequence', 'name', 'type', 'code', 'default_account_id', 'currency_id', 'active', 'company_id'],
    form: {
      title: 'name',
      chatter: true,
      buttons: [
        {
          label: 'Put Money In',
          when: (j) => j?.type === 'cash',
          ask: [{ label: 'Amount', type: 'number' }],
          run: (db, j, input) => {
            const amount = Array.isArray(input) ? input[0] : input;
            const res = putMoneyIn(db, j.id, { amount });
            return { db: res.db };
          },
        },
        {
          label: 'Take Money Out',
          when: (j) => j?.type === 'cash',
          ask: [{ label: 'Amount', type: 'number' }],
          run: (db, j, input) => {
            const amount = Array.isArray(input) ? input[0] : input;
            const res = takeMoneyOut(db, j.id, { amount });
            return { db: res.db };
          },
        },
      ],
      smart: [
        { label: 'Journal Items', value: (db, j) => journalItems(db).filter((line) => line.journal_id === j.id).length, target: (j) => `accounting/journal-items?journal=${j.id}` },
        { label: 'Entries', model: 'account.move', field: 'journal_id', target: 'accounting/entries' },
      ],
      groups: [['type', 'code', 'journal_group_id']],
      tabs: (j) => {
        const liquidity = isLiquidityJournal(j);
        const invoiced = ['sale', 'purchase'].includes(j.type);
        const cashOrBank = ['cash', 'bank'].includes(j.type);
        const accountLabel = {
          sale: 'Default Income Account',
          purchase: 'Default Expense Account',
          bank: 'Bank Account',
          cash: 'Cash Account',
          credit: 'Credit Card Account',
        }[j.type];
        const entries = [
          { field: 'default_account_id', label: accountLabel },
          'currency_id',
          ...(liquidity ? ['suspense_account_id'] : []),
          ...(j.type === 'purchase' ? ['non_deductible_account_id'] : []),
          ...(cashOrBank ? ['profit_account_id', 'loss_account_id'] : []),
          ...(invoiced ? [
            'refund_sequence',
            'is_self_billing',
            ...(j.is_self_billing ? [] : [
              'invoice_sequence_prefix',
              'invoice_sequence_next_number',
              ...(j.refund_sequence ? ['refund_sequence_prefix', 'refund_sequence_next_number'] : []),
            ]),
            'invoice_template_pdf_report_id',
          ] : []),
          ...(liquidity ? ['payment_sequence', 'default_for_payments'] : []),
          'loan_properties_definition',
        ];
        const entryGroups = [
          entries,
          ...(j.type === 'bank' ? [{ title: 'Bank Account', fields: ['bank_account_id', 'bank_statements_source'] }] : []),
        ];
        const advancedGroups = [
          ...(j.type !== 'bank' ? [{ title: 'Automation', fields: ['restrict_mode_hash_table'] }] : []),
          ...(j.type === 'sale' ? [{
            title: 'Payment Communications',
            fields: j.invoice_reference_type === 'none'
              ? ['invoice_reference_type']
              : ['invoice_reference_type', 'invoice_reference_model'],
          }] : []),
          ...(j.type === 'purchase' ? [{ title: 'Email Routing', fields: ['vendor_bill_email_alias'] }] : []),
          ...(['sale', 'purchase'].includes(j.type) ? [{ title: 'Dashboard', fields: ['disable_dashboard_graph'] }] : []),
        ];
        return [
          { label: 'Journal Entries', groups: entryGroups },
          ...(liquidity ? [
            { label: 'Incoming Payments', ...(cashOrBank ? { fields: ['inbound_payment_method_line_ids'] } : {}), groups: [['outstanding_receipts_account_id']] },
            { label: 'Outgoing Payments', ...(cashOrBank ? { fields: ['outbound_payment_method_line_ids'] } : {}), groups: [['outstanding_payments_account_id', ...(j.type === 'bank' ? ['sepa_pain_version'] : []), 'check_next_number', 'check_manual_sequencing', 'check_printing_layout']] },
          ] : []),
          ...(advancedGroups.length ? [{ label: 'Advanced Settings', groups: advancedGroups }] : []),
        ];
      },
    },
  },

  'account.move': {
    label: 'Invoices',
    auditDelete: true,
    actions: { postAutoPostMoves },
    prepareCreate: (db, vals) => {
      let nextVals = { ...vals };
      for (const field of ['taxable_supply_date', 'delivery_date']) {
        if (nextVals[field] === '') nextVals[field] = null;
      }
      if (nextVals.move_type !== 'entry' && (!nextVals.state || nextVals.state === 'draft') && (nextVals.invoice_currency_rate === null || nextVals.invoice_currency_rate === '')) {
        delete nextVals.invoice_currency_rate;
      }
      if (nextVals.move_type === 'entry' && (!nextVals.state || nextVals.state === 'draft') && Array.isArray(nextVals.line_ids)) {
        nextVals.line_ids = computeEntryTaxLines(nextVals.line_ids, nextVals, db);
      }
      if (['in_invoice', 'in_refund'].includes(nextVals.move_type) && Array.isArray(nextVals.invoice_line_ids)) {
        nextVals.invoice_line_ids = nextVals.invoice_line_ids.map(({ purchase_line_key, ...line }) => line);
      }
      return { db, vals: nextVals };
    },
    prepareWrite: (db, vals, before) => {
      let nextVals = { ...vals };
      if ('invoice_template_pdf_report_id' in nextVals && nextVals.invoice_template_pdf_report_id === '') {
        nextVals.invoice_template_pdf_report_id = null;
      }
      for (const field of ['taxable_supply_date', 'delivery_date']) {
        if (nextVals[field] === '') nextVals[field] = null;
      }
      const onchangeFn = accountingModels['account.move']?.onchange;
      const base = { ...nextVals };
      const onchangeUpdates = onchangeFn
        ? Object.fromEntries(
            Object.keys(base)
              .flatMap((k) => Object.entries(onchangeFn({ ...before, ...base }, k, db, { previous: before }) ?? {}))
              .filter(([k]) => !(k in base))
          )
        : {};
      const wouldBe = { ...before, ...base, ...onchangeUpdates };

      if (before.digitized_unedited && (nextVals.state ?? before.state) === before.state && digitizedChanged(before, wouldBe)) {
        nextVals.digitized_unedited = false;
      }
      const moveType = nextVals.move_type ?? before.move_type;
      const state = nextVals.state ?? before.state;
      const isDraftInvoice = isInvoice({ move_type: moveType }) && (!state || state === 'draft');
      if (isDraftInvoice && 'invoice_date' in vals && vals.invoice_date !== before.invoice_date && !('date' in vals)) {
        nextVals.date = vals.invoice_date;
      }
      const normRateDriver = (v) => (v === '' ? null : (v ?? null));
      const rateDriverChanged = ['currency_id', 'company_id', 'invoice_date', 'taxable_supply_date'].some(
        (k) => normRateDriver(wouldBe[k]) !== normRateDriver(before[k]),
      );
      if (isDraftInvoice) {
        if (!('invoice_currency_rate' in vals) && rateDriverChanged) {
          nextVals.invoice_currency_rate = defaultInvoiceCurrencyRate(db, wouldBe);
        } else if ('invoice_currency_rate' in nextVals && (nextVals.invoice_currency_rate === null || nextVals.invoice_currency_rate === '')) {
          const defaultRate = defaultInvoiceCurrencyRate(db, wouldBe);
          if (defaultRate != null) nextVals.invoice_currency_rate = defaultRate;
        }
        if (['out_invoice', 'out_refund'].includes(moveType) && 'company_id' in vals && (vals.company_id ?? null) !== (before.company_id ?? null) && !('qr_code_method' in vals)) {
          Object.assign(nextVals, invoiceQrCompanyDefault(db, { ...before, ...nextVals, move_type: moveType }, before));
        }
      }
      if (state === 'draft' && before.posting_order != null && vals.posting_order === undefined) {
        nextVals.posting_order = null;
      }
      if (moveType === 'entry' && state === 'draft') {
        const touches = ['line_ids', 'date', 'invoice_date', 'currency_id'].some((k) => k in nextVals);
        if (touches) {
          const effectiveMove = { ...before, ...nextVals };
          const lines = nextVals.line_ids ?? before.line_ids ?? [];
          nextVals.line_ids = computeEntryTaxLines(lines, effectiveMove, db);
        }
      }
      if (['in_invoice', 'in_refund'].includes(moveType) && Array.isArray(nextVals.invoice_line_ids)) {
        nextVals.invoice_line_ids = nextVals.invoice_line_ids.map(({ purchase_line_key, ...line }) => line);
      }
      return { db, vals: nextVals };
    },
    guard: (db, before, after, ctx) => {
      const customerMove = ['out_invoice', 'out_refund'].includes(after.move_type);
      const signerFields = ['signing_user', 'signing_user_name', 'signing_signature'];
      const signerChanged = signerFields.some((field) => JSON.stringify(after[field] ?? null) !== JSON.stringify(before?.[field] ?? null));
      if (before?.state === 'posted' && signerChanged && !(after.state === 'draft' && signerFields.every((field) => after[field] == null))) return 'Signing User cannot be changed after posting';
      if (after.state === 'draft' && before?.state !== 'posted' && signerChanged) return 'Signing User is managed automatically';
      // Only a scheduled unreconciliation reversal made by reverseEntry carries this flag; it skips matching on posting,
      // so no caller may set it on a new entry or set/clear it later (API, form or synced diff).
      if (before ? Boolean(before.reconciliation_reversal) !== Boolean(after.reconciliation_reversal)
        : (after.reconciliation_reversal && ctx?.reconciliationReversalToken !== reconciliationReversalToken)) return 'Unreconciliation reversal is set automatically';
      if (customerMove && after.state === 'posted' && before?.state !== 'posted') {
        const expected = postingSigner(ctx?.originalDb ?? db, after, ctx ?? currentActor());
        const person = expected ? read(ctx?.originalDb ?? db, 'hr.employee', expected) : null;
        if ((after.signing_user ?? null) !== expected || (after.signing_user_name ?? null) !== (person?.name ?? null)
          || JSON.stringify(after.signing_signature ?? null) !== JSON.stringify(person?.sign_signature ?? null)) return 'Signing User must match the salesperson or posting user';
      }
      if (before?.state === 'draft' && before.digitized_unedited && after.state === 'draft' && digitizedChanged(before, after) && after.digitized_unedited) return 'Edited digitized bill must be marked as changed';
      if (before?.state === 'draft' && before.digitized_unedited && after.state === 'posted' && after.digitized_unedited && digitizedPostingChanged(before, after)) return 'Edited digitized bill must be marked as changed';
      if (before?.state === 'posted' && before.digitized_unedited && after.state === 'posted' && digitizedChanged(before, after) && after.digitized_unedited) return 'Edited digitized bill must be marked as changed';
      if (before?.digitized_document && !after.digitized_document) return 'Digitization provenance cannot be changed';
      if (before?.digitized_document && before.digitized_vendor_id && after.digitized_vendor_id !== before.digitized_vendor_id) return 'Digitization provenance cannot be changed';
      if (!before && after.vendor_bill_source_file != null && after.vendor_bill_source_file !== '') {
        if (after.move_type !== 'in_invoice') return 'Source document is only valid on vendor bills';
        const sourceCheck = validateVendorBillSourceFile(after.vendor_bill_source_file);
        if (!sourceCheck.ok) return sourceCheck.error;
      }
      if (before && !sameSourceDocument(before.vendor_bill_source_file, after.vendor_bill_source_file)) return 'Source document cannot be changed after creation';
      const beforePdf = before?.invoice_pdf_report_file ?? null;
      const afterPdf = after.invoice_pdf_report_file === '' ? null : (after.invoice_pdf_report_file ?? null);
      const pdfChanged = !sameSourceDocument(beforePdf, afterPdf);
      if (afterPdf != null) {
        if (!isInvoice(after) || after.state !== 'posted') return 'Stored invoice PDF is only valid on posted invoices';
        const pdfCheck = validateInvoicePdfFile(afterPdf);
        if (!pdfCheck.ok) return pdfCheck.error;
      }
      if (pdfChanged) {
        if (afterPdf == null) {
          if (before?.state === 'posted' && after.state === 'posted' && !resequenceAllowed(before, after)) {
            return 'Stored invoice PDF cannot be removed while the invoice is posted';
          }
        } else {
          if (before?.state === 'posted' && beforePdf != null && ctx?.invoicePdfToken !== invoicePdfRewriteToken) {
            return 'Stored invoice PDF cannot be replaced while the invoice is posted';
          }
          if (ctx?.invoicePdfToken !== invoicePdfRewriteToken) {
            return 'Stored invoice PDF can only be generated by the server when sending';
          }
        }
      } else if (before?.state === 'posted' && after.state === 'posted' && beforePdf != null && before.name !== after.name) {
        return 'Renumbering a posted invoice must discard its stored invoice PDF';
      }
      if (['in_invoice', 'in_refund'].includes(after.move_type)) {
        const previous = before?.invoice_line_ids ?? [];
        for (const [index, line] of (after.invoice_line_ids ?? []).entries()) {
          if (!line.purchase_line_id || (previous[index]?.purchase_line_id === line.purchase_line_id && previous[index]?.product_id === line.product_id && before?.partner_id === after.partner_id && before?.company_id === after.company_id)) continue;
          const orders = (db.records['purchase.order'] ?? []).filter((po) => (po.order_line ?? []).some((pol) => pol.id === line.purchase_line_id));
          const po = orders[0];
          const source = po?.order_line.find((pol) => pol.id === line.purchase_line_id);
          if (orders.length !== 1 || (po.company_id ?? 1) !== (after.company_id ?? 1) || (after.partner_id && !sameCommercialPartner(db, po.partner_id, after.partner_id)) || (line.product_id && !source.is_downpayment && source.product_id !== line.product_id)) return 'Purchase order line must match the vendor, company, and product';
        }
      }
      const roundingTarget = (m) => ({ id: m.invoice_cash_rounding_id, companyId: m.company_id ?? 1, currencyId: m.currency_id ?? findCompanyCurrencyRecord(db, m.company_id ?? 1)?.id });
      const roundingErr = cashRoundingError(db, roundingTarget(after), before && roundingTarget(before));
      if (roundingErr) return roundingErr;
      if (after.invoice_payment_term_id) {
        const term = read(db, 'account.payment.term', after.invoice_payment_term_id);
        if (term?.company_id && term.company_id !== (after.company_id ?? 1)) return 'Payment terms belong to another company';
      }
      if (['out_invoice', 'out_refund', 'in_invoice', 'in_refund'].includes(after.move_type)) {
        const expectedUse = isPurchase(after) ? 'purchase' : 'sale';
        const beforeLines = before?.invoice_line_ids ?? [];
        const beforeMap = new Map();
        beforeLines.forEach((l, idx) => {
          const key = l.line_id ?? l.id;
          if (key != null) beforeMap.set(String(key), l);
          beforeMap.set(`idx:${idx}`, l);
        });

        const linesToCheck = [];
        if (!before) {
          linesToCheck.push(...(after.invoice_line_ids ?? []));
        } else {
          for (let i = 0; i < (after.invoice_line_ids ?? []).length; i++) {
            const line = after.invoice_line_ids[i];
            const key = line.line_id ?? line.id;
            const beforeLine = key != null ? beforeMap.get(String(key)) : beforeMap.get(`idx:${i}`);
            if (!beforeLine || !sameTaxIds(line, beforeLine)) {
              linesToCheck.push(line);
            }
          }
        }

        for (const line of linesToCheck) {
          if (isSectionOrNote(line)) continue;
          for (const taxId of lineTaxIds(line)) {
            const tax = read(db, 'account.tax', taxId);
            if (tax && tax.type_tax_use && tax.type_tax_use !== expectedUse) {
              return expectedUse === 'sale'
                ? 'Customer invoices and credit notes only accept sale taxes'
                : 'Vendor bills and refunds only accept purchase taxes';
            }
          }
        }
        const linesChanged = !before || JSON.stringify(before.invoice_line_ids ?? []) !== JSON.stringify(after.invoice_line_ids ?? []);
        const postingTransition = after.state === 'posted' && (before?.state !== 'posted' || linesChanged);
        const journal = postingTransition ? resolveDocumentJournal(db, after) : null;
        for (const line of after.invoice_line_ids ?? []) {
          if (isSectionOrNote(line)) {
            if (line.deferred_start_date || line.deferred_end_date) return 'Set valid deferred start and end dates';
            continue;
          }
          // Odoo _check_deferred_dates: a start date needs an end date on or after it on every save; an end date alone may wait for posting.
          const { deferred_start_date: start, deferred_end_date: end } = line;
          if ((start && (!validDate(start) || !end)) || (end && !validDate(end)) || (start && end && start > end)) {
            return 'Set valid deferred start and end dates';
          }
          if (journal) {
            const res = invoiceLineAccountResult(db, after, line, journal);
            if (res.deferred && res.error) return res.error;
          }
        }
      }
      const counterpart = before?.intercompany_move_id ? read(db, 'account.move', before.intercompany_move_id) : null;
      const counterpartBlocked = counterpart && (counterpart.state === 'posted' || Number(counterpart.amount_paid) > 0 || paymentState(counterpart, db) === 'paid');
      if (['out_invoice', 'out_refund'].includes(before?.move_type) && counterpartBlocked && ((before?.state === 'posted' && after.state !== 'posted') || (before?.state !== 'cancel' && after.state === 'cancel'))) {
        return 'The inter-company bill is posted or paid; issue a credit note instead';
      }
      if (after.delivery_date != null && after.delivery_date !== '') {
        if (!['out_invoice', 'out_refund'].includes(after.move_type)) return 'Delivery Date is only valid on customer invoices and credit notes';
        if (!validDate(after.delivery_date)) return 'Enter a valid delivery date';
      }
      if (after.qr_code_method != null && after.qr_code_method !== '') {
        if (!['out_invoice', 'out_refund'].includes(after.move_type)) return 'QR Code Method is only valid on customer invoices and credit notes';
        if (!qrMethodAllowedForMoveType(after.qr_code_method, after.move_type)) return 'Payment QR codes are only valid on customer invoices';
      }
      if (after.taxable_supply_date != null && after.taxable_supply_date !== '') {
        if (!isInvoice(after)) return 'Taxable Supply Date is only valid on invoices and vendor bills';
        if (!validDate(after.taxable_supply_date)) return 'Enter a valid taxable supply date';
      }
      if (after.invoice_currency_rate != null && after.invoice_currency_rate !== '') {
        if (!isInvoice(after)) return 'Currency rate is only valid on invoices and vendor bills';
        const rate = typeof after.invoice_currency_rate === 'boolean' ? NaN : Number(after.invoice_currency_rate);
        if (!Number.isFinite(rate) || rate <= 0) return 'Currency rate must be strictly positive';
        if (!isForeignCurrencyInvoice(after, db) && Math.abs(rate - 1) > 1e-9) {
          return 'Currency rate must be 1 for company-currency invoices';
        }
      }
      const baseErr = inventoryClosingMoveError(db, before, after, ctx) ?? archivedLineAccountGuard(db, before, after, ctx) ?? moveGuard(db, before, after, ctx) ?? deferredMoveGuard(db, before, after) ?? automaticEntryMoveError(db, before, after) ?? paymentGuard(db, before, after, ctx);
      if (baseErr) return baseErr;
      const journalErr = moveJournalError(db, after, before, { companyMessage: 'Journal: select a record shared with or belonging to this company' });
      if (journalErr) return journalErr;
      // A posted move keeps the partner it was numbered with: an entry posted before the journal became
      // self-billing may have none, but dropping one is refused since its issued name is derived from it.
      const dropsPartner = before?.partner_id != null && (after.partner_id == null || !commercialPartnerId(db, after.partner_id));
      const postingToSelfBilling = after.state === 'posted'
        && (before?.state !== 'posted' || (before.journal_id ?? null) !== (after.journal_id ?? null) || dropsPartner);
      const postedJournal = postingToSelfBilling && after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
      if (postedJournal?.is_self_billing && (!after.partner_id || !commercialPartnerId(db, after.partner_id))) {
        return 'A partner is required to compute the sequence number on a self-billing journal';
      }
      // A numbered self-billing move (or a numbered move moving onto a self-billing journal) cannot switch journals
      // while retaining its issued number, matching Odoo 20's posted_before journal lock.
      const hasIssuedName = Boolean(before?.name && before.name !== '/');
      const beforeJournal = before?.journal_id != null ? read(db, 'account.journal', before.journal_id) : null;
      const afterJournal = after?.journal_id != null ? read(db, 'account.journal', after.journal_id) : null;
      if (hasIssuedName && before?.journal_id != null && (after.journal_id ?? null) !== before.journal_id
        && (beforeJournal?.is_self_billing || afterJournal?.is_self_billing)) {
        return 'A self-billing bill cannot change journal once its number is issued';
      }
      // The issued number embeds the commercial partner it was computed for, so once a self-billing bill carries
      // one — posted, or reset to draft/cancelled with the number still on it — that partner is frozen: moving the
      // bill to another vendor would leave the number in the new vendor's bucket while naming the original one.
      // Contacts of the same commercial partner share the sequence and may still replace each other. A legacy entry
      // that carries a number without any partner keeps being editable, as before.
      const numberedSelfBillingJournal = (before?.state === 'posted' || hasIssuedName)
        && (before.journal_id ?? after.journal_id) != null ? read(db, 'account.journal', before.journal_id ?? after.journal_id) : null;
      if (numberedSelfBillingJournal?.is_self_billing && before?.partner_id != null && (after.partner_id ?? null) !== (before.partner_id ?? null)) {
        const numberedPartner = selfBillingIssuedPartnerId(db, numberedSelfBillingJournal, before);
        if (numberedPartner != null && commercialPartnerId(db, after.partner_id) !== numberedPartner) {
          return 'A self-billing bill cannot change partner once its number is issued';
        }
      }
      const groupTaxError = groupTaxLineError(db, after, before);
      if (groupTaxError) return groupTaxError;
      if (after.state === 'draft' && after.posting_order != null) return 'Draft move cannot have a posting order';
      if (before?.state === 'posted' && after.state === 'posted' && before.posting_order != null && after.posting_order !== before.posting_order) return 'Posting order cannot be changed';
      return (after.state === 'posted' && (badLineSign(after.line_ids) || after.is_storno) && !validStornoMove(db, after) ? (stornoTaxMismatch(db, after) ? STORNO_TAX_MISMATCH : 'Debits and credits cannot be negative') : null)
        ?? (after.state === 'posted' && badCurrencyAmountSign(after.line_ids, findCompanyCurrencyRecord(db, after.company_id)) ? CURRENCY_AMOUNT_SIGN_ERROR : null);
    },
    invariant: (db, after, before, stored, ctx) => {
      const err = secureMoveInvariant(db, after, before, ctx?.secureOwnershipCache)
        ?? lockedSettlementInvariant(db, after, before, ctx)
        ?? moveInvariant(db, after, before, stored)
        ?? resequenceError(db, after, before, stored, ctx);
      if (err) return err;
      if (before?.state === 'posted' && after.state !== 'posted' && before.move_type === 'in_invoice') {
        const originalAssets = stored.records['account.asset'] ?? [];
        const originalMains = originalAssets.filter((a) => a.bill_id === before.id);
        const mainIds = new Set(originalMains.map((a) => a.id));
        if (originalAssets.some((a) => (mainIds.has(a.id) || mainIds.has(a.main_variant_id)) && ['open', 'paused', 'close'].includes(a.state))) return 'Handle the bill\'s running or depreciated assets before resetting it';
      }
      if (before?.state === 'posted' && after.state !== 'posted'
        && (db.records['account.asset'] ?? []).some((a) => assetHasSourceMove(a, after.id) && a.state !== 'cancel')) {
        return "Handle the entry's draft assets before resetting it";
      }
      const hasActivePartial = before?.state === 'posted' && after.state !== 'posted'
        && (db.records['account.partial.reconcile'] ?? []).some((g) => (
          g && g.active !== false && !g.reversed
          && (g.debit_move_id === after.id || g.credit_move_id === after.id || g.exchange_move_id === after.id)
        ));
      if (before?.state === 'posted' && after.state !== 'posted'
        && ((isInvoice(before) && (Number(after.amount_paid) > 0 || (after.payments ?? []).some((p) => !p?.reversed))) || hasActivePartial)) {
        return 'Paid invoices cannot be reset or cancelled until their settlements are unreconciled';
      }
      return null;
    },
    protectDelete: (db, m, staged, ctx) => (m.inventory_closing ? 'Inventory closing entries cannot be deleted' : null) ?? ((db.records['res.company'] ?? []).some((c) => c.account_opening_move_id === m.id) || (staged?.records?.['res.company'] ?? []).some((c) => c.account_opening_move_id === m.id) ? 'Opening entries cannot be deleted' : null) ?? (isOpeningDeferralMove(db, m) || isOpeningDeferralMove(staged, m) ? 'Opening deferral entries cannot be deleted; reset or credit the source document instead' : null) ?? moveDeleteGuard(db, m, staged, ctx) ?? settledByCreditNote(db, m) ?? (settlingEntries(db).has(m.id) || Number(m.amount_paid) > 0 ? 'Entries tied to a payment cannot be deleted' : null),
    // The restrictive audit trail is a setting of the move's own company.
    audited: (db, move) => read(db, 'res.company', move?.company_id ?? 1)?.audit_trail === true,
    onCreate: (db, after) => ['in_invoice', 'in_refund'].includes(after.move_type) ? syncInvoicedQty(db, after) : db,
    onUnlink: (db, r) => syncInvoicedQty(db, r),
    onWrite: (db, after, before, vals) => {
      if (['out_invoice', 'out_refund'].includes(before.move_type) && ['posted', 'draft'].includes(before.state) && (after.state === 'draft' || after.state === 'cancel') && after.state !== before.state) {
        const bill = read(db, 'account.move', before.intercompany_move_id);
        if (bill?.state === 'draft') db = write(db, 'account.move', bill.id, { state: 'cancel' });
      }
      if (before.state === 'posted' && after.state !== 'posted') {
        db = reverseInvoiceDeferrals(db, before);
        db = revertInvoiceDeferralCreditAdjustment(db, before, reverseEntry, attemptAutoPostMove);
        const draftSourceAssets = (db.records['account.asset'] ?? []).filter((a) => assetHasSourceMove(a, before.id) && a.state === 'draft');
        for (const asset of draftSourceAssets) {
          const updates = new Map([[asset.id, { state: 'cancel' }]]);
          for (const variant of (db.records['account.asset'] ?? []).filter((a) => a.main_variant_id === asset.id && a.state === 'draft')) updates.set(variant.id, { state: 'cancel' });
          db = writeManyAtomic(db, 'account.asset', updates);
        }
      }
      if (after.state === 'cancel' && before?.state !== 'cancel') {
        const moveId = before?.id ?? after.id;
        const draftAssets = (db.records['account.asset'] ?? []).filter((a) => a.bill_id === moveId && a.state === 'draft').map((a) => a.id);
        if (draftAssets.length) {
          const draftIds = new Set(draftAssets);
          const variants = (db.records['account.asset'] ?? []).filter((a) => draftIds.has(a.main_variant_id) && a.state === 'draft').map((a) => a.id);
          db = unlink(db, 'account.asset', [...variants, ...draftAssets]);
        }
        const draftSourceAssets = (db.records['account.asset'] ?? []).filter((a) => assetHasSourceMove(a, moveId) && a.state === 'draft');
        for (const asset of draftSourceAssets) {
          const updates = new Map([[asset.id, { state: 'cancel' }]]);
          for (const variant of (db.records['account.asset'] ?? []).filter((a) => a.main_variant_id === asset.id && a.state === 'draft')) updates.set(variant.id, { state: 'cancel' });
          db = writeManyAtomic(db, 'account.asset', updates);
        }
      }
      if (before?.state !== after.state) {
        db = syncDeferralOnMoveStateChange(db, after, before?.state);
      }
      if (!['invoice_line_ids', 'state', 'sale_id', 'purchase_id'].some((key) => key in vals)) return db;
      return syncInvoicedQty(syncInvoicedQty(db, before), after);
    },
    // The partner's payment term becomes the default; the term and invoice date drive the due date.
    onchange: (r, key, db, context = {}) => {
      if (key === 'partner_id' && r.move_type === 'entry') return {};
      if (key === 'journal_id') {
        const currency = read(db, 'account.journal', r.journal_id)?.currency_id;
        if (currency) {
          const rate = isInvoice(r) && (!r.state || r.state === 'draft')
            ? defaultInvoiceCurrencyRate(db, { ...r, currency_id: currency })
            : null;
          return { currency_id: currency, ...(rate != null ? { invoice_currency_rate: rate } : {}) };
        }
      }
      if (key === 'move_type' && r.move_type === 'in_receipt' && !r.fiscal_position_id) {
        const receiptFpId = companyPurchaseReceiptFiscalPositionId(db, read(db, 'res.company', r.company_id ?? 1));
        if (receiptFpId != null) return { fiscal_position_id: receiptFpId };
      }
      if (['partner_id', 'fiscal_position_id', 'company_id'].includes(key)) {
        const partnerChange = key === 'partner_id';
        const partner = partnerChange && r.partner_id ? read(db, 'res.partner', r.partner_id) : null;
        const term = partner ? (isPurchase(r) ? partner.property_supplier_payment_term_id : partner.property_payment_term_id) : null;
        const fiscal = (partnerChange || key === 'company_id') ? { fiscal_position_id: defaultMoveFiscalPositionId(db, r) } : {};
        const isEligibleVendorBank = (b) => b.active !== false && (!b.company_id || b.company_id === (r.company_id ?? 1)) && sameCommercialPartner(db, b.partner_id, r.partner_id);
        const selectedBank = partnerChange && isPurchase(r) && r.partner_bank_id ? read(db, 'res.partner.bank', r.partner_bank_id) : null;
        const eligibleBanks = partnerChange && isPurchase(r) ? search(db, 'res.partner.bank').filter(isEligibleVendorBank).sort((a, b) => Number(Boolean(b.allow_out_payment)) - Number(Boolean(a.allow_out_payment))) : [];
        const partnerBank = isInbound(r) ? (selectedBank && recipientBankDomain(selectedBank, r, db) ? selectedBank.id : null) : selectedBank && isEligibleVendorBank(selectedBank) && (selectedBank.allow_out_payment || !eligibleBanks[0]?.allow_out_payment)
          ? selectedBank.id : (eligibleBanks[0]?.id ?? null);
        const journal = resolveDocumentJournal(db, r)?.id ?? null;
        const nextContext = { ...r, ...fiscal, journal_id: journal };
        // The state before this change: the form's previous values, else the stored record.
        const previous = context.previous ?? (r.id ? read(db, 'account.move', r.id) : null) ?? {};
        // Accounts filled by a product are already mapped for the fiscal position the document had before this change.
        const previousContext = {
          ...r,
          company_id: previous.company_id ?? r.company_id,
          journal_id: previous.journal_id ?? r.journal_id,
          fiscal_position_id: key === 'fiscal_position_id' ? (previous.fiscal_position_id ?? null) : (r.fiscal_position_id ?? null),
        };
        const previousJournal = resolveDocumentJournal(db, previousContext);
        const linesUpdate = Array.isArray(r.invoice_line_ids)
          ? { invoice_line_ids: r.invoice_line_ids.map((line) => {
            const remapKey = (key === 'fiscal_position_id' || partnerChange || key === 'company_id') && !isSectionOrNote(line)
              ? (line.product_id ? 'product_id' : (line.account_id && (read(db, 'account.account', line.account_id)?.tax_ids ?? []).length ? 'account_id' : null))
              : null;
            // A line account still equal to the one this document auto-computed before the change follows the new
            // fiscal position. Any other account was chosen by the user and is preserved.
            const autoBefore = line.product_id
              ? invoiceLineOriginalAccount(db, previousContext, { ...line, account_id: null, income_account_id: null }, previousJournal)
              : null;
            const autoFilled = Boolean(autoBefore?.account) && line.account_id === autoBefore.account;
            const autoAfter = autoFilled
              ? invoiceLineOriginalAccount(db, nextContext, { ...line, account_id: null, income_account_id: null }, resolveDocumentJournal(db, nextContext))
              : null;
            const accountId = autoFilled ? (autoAfter.error ? null : autoAfter.account) : (line.account_id ?? null);
            const accountFiscalPositionId = autoFilled ? (nextContext.fiscal_position_id ?? null) : (line.account_fiscal_position_id ?? null);
            const updated = remapKey ? invoiceLineField.onchange(line, remapKey, db, nextContext) : line;
            return { ...updated, account_id: accountId, account_fiscal_position_id: accountFiscalPositionId, ...(remapKey ? { price_unit: line.price_unit, qty: line.qty, discount: line.discount, ...(line.uom_id ? { uom_id: line.uom_id } : {}), ...(line.uom_implicit ? { uom_implicit: true } : {}) } : {}), analytic_distribution: defaultDistributionForLine(db, { ...updated, account_id: accountId }, nextContext, line.analytic_distribution ?? {}) };
          }) }
          : {};
        const companyChanged = (!context.previous && !r.id) || (r.company_id ?? null) !== (previous.company_id ?? null);
        const rateUpdate = key === 'company_id' && isInvoice(r) && (!r.state || r.state === 'draft') && (companyChanged || r.invoice_currency_rate == null)
          ? (() => {
              const rate = defaultInvoiceCurrencyRate(db, r);
              return rate != null ? { invoice_currency_rate: rate } : { invoice_currency_rate: null };
            })()
          : {};
        return {
          ...fiscal,
          ...(key === 'company_id'
            ? (!r.id
              ? invoiceCompanyDefaults(db, r, previous, context)
              : (companyChanged && (!r.state || r.state === 'draft') ? invoiceQrCompanyDefault(db, r, previous, context) : {}))
            : {}),
          ...(partnerChange && isPurchase(r) ? { partner_bank_id: partnerBank } : {}),
          ...rateUpdate,
          ...linesUpdate,
          ...(partnerChange ? {
            invoice_payment_term_id: term ?? null,
            ...termDue(db, { ...r, invoice_payment_term_id: term ?? null }, { clear: true }),
          } : {}),
        };
      }
      if (r.move_type === 'entry') {
        if (key === 'date') {
          const entryDate = moveDate(r);
          const companyId = r.company_id ?? db?.settings?.current_company_id ?? 1;
          const lines = (!r.state || r.state === 'draft')
            ? (r.line_ids ?? []).map((l) => revalueForeignLine(db, l, entryDate, companyId))
            : (r.line_ids ?? []);
          const updatedMove = { ...r, date: r.date, invoice_date: r.date, line_ids: lines };
          return { invoice_date: r.date, line_ids: computeEntryTaxLines(lines, updatedMove, db) };
        }
        if (key === 'line_ids' || key === 'currency_id') return { line_ids: computeEntryTaxLines(r.line_ids, r, db) };
      }
      if (key === 'invoice_date') {
        const prev = context.previous ?? (r.id ? read(db, 'account.move', r.id) : null);
        const accountingDate = r.move_type !== 'entry' && r.state === 'draft' && r.invoice_date !== prev?.invoice_date ? { date: r.invoice_date } : {};
        const dateChanged = !prev || (r.invoice_date || null) !== (prev.invoice_date || null);
        const rate = isInvoice(r) && (!r.state || r.state === 'draft') && (dateChanged || r.invoice_currency_rate == null) ? defaultInvoiceCurrencyRate(db, r) : undefined;
        const rateUpdate = rate !== undefined ? { invoice_currency_rate: rate } : {};
        if (r.invoice_payment_term_id) return { ...accountingDate, ...rateUpdate, ...termDue(db, r) };
        const prevDate = prev?.invoice_date;
        const shouldFollow = !r.invoice_date_due || Boolean(prevDate && r.invoice_date_due === prevDate);
        return { ...accountingDate, ...rateUpdate, ...(shouldFollow && r.invoice_date ? { invoice_date_due: r.invoice_date } : {}) };
      }
      if ((key === 'taxable_supply_date' || key === 'currency_id') && isInvoice(r) && (!r.state || r.state === 'draft')) {
        const prev = context.previous ?? (r.id ? read(db, 'account.move', r.id) : null);
        const fieldChanged = !prev || (r[key] || null) !== (prev[key] || null);
        if (fieldChanged || r.invoice_currency_rate == null) {
          const rate = defaultInvoiceCurrencyRate(db, r);
          return rate !== undefined ? { invoice_currency_rate: rate } : {};
        }
      }
      if (key === 'invoice_payment_term_id') return termDue(db, r);
      if (key === 'purchase_id') {
        const previous = context.previous ?? (r.id ? read(db, 'account.move', r.id) : null) ?? {};
        const prevPoId = previous.purchase_id ?? null;
        const clearing = !r.purchase_id;
        const changingPo = prevPoId != null && prevPoId !== r.purchase_id;
        const prevPo = prevPoId ? read(db, 'purchase.order', prevPoId) : null;
        const dropOrder = prevPo;
        const dropLineIds = new Set((dropOrder?.order_line ?? []).map((l) => l.id).filter((id) => id != null));
        const shouldKeepLine = (line) => {
          if (!clearing && !changingPo) return true;
          if (dropOrder) {
            const pid = purchaseLineId(db, line, dropOrder.id);
            return !(pid != null && dropLineIds.has(pid));
          }
          if (prevPoId != null) {
            const pid = purchaseLineId(db, line, prevPoId);
            if (pid == null) return !line.purchase_line_key;
            return search(db, 'purchase.order').some((order) => (order.order_line ?? []).some((pol) => pol.id === pid));
          }
          return line.purchase_line_id == null && !line.purchase_line_key;
        };
        const baseLines = (r.invoice_line_ids ?? []).filter(shouldKeepLine);
        if (clearing) {
          const clearOrigin = Boolean(dropOrder && r.invoice_origin === dropOrder.name);
          return {
            ...(Array.isArray(r.invoice_line_ids) ? { invoice_line_ids: baseLines } : {}),
            ...(clearOrigin ? { invoice_origin: null } : {}),
          };
        }
        const po = read(db, 'purchase.order', r.purchase_id);
        if (!po) return {};
        const eligible = billableLines(db, po.id);
        const companyChanged = (po.company_id ?? 1) !== (r.company_id ?? 1);
        const journal = resolveDocumentJournal(db, { ...r, ...(companyChanged ? { id: null, journal_id: null } : {}), partner_id: po.partner_id, company_id: po.company_id ?? 1, move_type: r.move_type ?? 'in_invoice' });
        const unbilledLines = (po.order_line ?? []).map((l, i) => {
          const toBill = eligible[i]?.toBill ?? Math.max(0, (Number(l.qty) || 0) - (Number(l.qty_invoiced) || 0));
          const lineData = { ...billLineOf(l), ...(eligible[i]?.account_id ? { account_id: eligible[i].account_id } : {}) };
          let accId = lineData.account_id ?? null;
          if (!accId && journal && lineData.product_id) {
            const resolved = invoiceLineOriginalAccount(db, { ...r, partner_id: po.partner_id, fiscal_position_id: po.fiscal_position_id ?? r.fiscal_position_id, company_id: po.company_id ?? r.company_id ?? 1, move_type: r.move_type ?? 'in_invoice' }, lineData, journal);
            if (!resolved.error && resolved.account) accId = resolved.account;
          }
          return {
            ...lineData,
            account_id: accId,
            qty: toBill,
          };
        }).filter((l) => !l.display_type && Number(l.qty));
        // The order's sections and notes come with the billed lines, laid out as the order's Create Bill does; they keep
        // their order line, so clearing or changing the order drops them and reselecting it does not repeat them.
        const orderLayout = withOrderSections(po, unbilledLines);
        const dueInfo = termDue(db, { ...r, partner_id: po.partner_id, invoice_payment_term_id: po.payment_term_id ?? null }, { clear: true });
        const rate = (!r.state || r.state === 'draft')
          ? defaultInvoiceCurrencyRate(db, { ...r, company_id: po.company_id ?? 1, currency_id: po.currency_id ?? null })
          : undefined;
        return {
          partner_id: po.partner_id ?? null,
          company_id: po.company_id ?? 1,
          ...(companyChanged ? { journal_id: journal?.id ?? null } : {}),
          currency_id: po.currency_id ?? null,
          ...(rate !== undefined ? { invoice_currency_rate: rate } : {}),
          invoice_payment_term_id: po.payment_term_id ?? null,
          invoice_origin: po.name ?? r.invoice_origin,
          invoice_line_ids: [...baseLines, ...orderLayout.filter((line) => !baseLines.some((existing) => existing.purchase_line_id === line.purchase_line_id))],
          ...dueInfo,
        };
      }
      // BILL-4: auto-populate payment_reference from ref on vendor bills
      if (key === 'ref' && isPurchase(r)) {
        const previous = context.previous ?? (r.id ? read(db, 'account.move', r.id) : null) ?? {};
        const prevRef = String(previous.ref ?? '').trim();
        const shouldUpdate = !r.payment_reference || r.payment_reference === prevRef;
        if (shouldUpdate) return { payment_reference: r.ref ?? '' };
      }
      return {};
    },
    fields: {
      tax_closing_lines: { type: 'json', label: 'Tax Closing Lines', readonly: true, hidden: true },
      name: { type: 'char', label: 'Number', readonly: true, tracking: true },
      display_name: { type: 'char', label: 'Display Name', compute: (r) => (r.name && r.name !== '/' ? r.name : t('Draft (* {id})', { id: r.id })) },
      move_type: { type: 'selection', label: 'Type', readonly: true, copy: true, options: MOVE_TYPE_OPTIONS },
      journal_id: {
        type: 'many2one',
        relation: 'account.journal',
        label: 'Journal',
        tracking: true,
        readonly: (r, db) => Boolean(db && r?.id && r?.name && r.name !== '/' && r?.journal_id && read(db, 'account.journal', r.journal_id)?.is_self_billing),
        domain: (j, r, db) => {
          const expectedType = expectedMoveJournalType(r?.move_type ?? 'out_invoice');
          return (!j.company_id || j.company_id === (r?.company_id ?? db?.settings?.current_company_id ?? 1)) && (!expectedType || j.type === expectedType);
        },
      },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Partner', tracking: true },
      invoice_user_id: { type: 'many2one', relation: 'hr.employee', label: 'Salesperson' },
      signing_user: { type: 'many2one', relation: 'hr.employee', label: 'Signing User', readonly: true, copy: false },
      signing_user_name: { type: 'char', label: 'Signing User', readonly: true, hidden: true, copy: false },
      signing_signature: { type: 'binary', label: 'Signature', readonly: true, hidden: true, copy: false, maxBytes: 512 * 1024 },
      partner_bank_id: {
        type: 'many2one',
        relation: 'res.partner.bank',
        label: 'Recipient Bank Account',
        domain: recipientBankDomain,
      },
      ref: { type: 'char', label: 'Reference', tracking: true },
      date: { type: 'date', label: 'Accounting Date', tracking: true },
      accounting_date: { type: 'date', label: 'Date', compute: (r) => r.date ?? r.invoice_date ?? null },
      invoice_date: { type: 'date', label: 'Date', tracking: true },
      taxable_supply_date: { type: 'date', label: 'Taxable Supply Date', tracking: true, readonly: (r) => r?.state !== 'draft', hideWhen: (r) => !isInvoice(r) },
      delivery_date: { type: 'date', label: 'Delivery Date', readonly: (r) => r?.state !== 'draft', hideWhen: (r) => !['out_invoice', 'out_refund'].includes(r?.move_type) },
      qr_code_method: {
        type: 'selection',
        label: 'QR Code Method',
        options: INVOICE_QR_OPTIONS,
        filterOptions: (k, rec) => qrMethodAllowedForMoveType(k, rec?.move_type),
        hideWhen: (r) => !['out_invoice', 'out_refund'].includes(r?.move_type),
      },
      invoice_date_due: { type: 'date', label: 'Due Date', tracking: true },
      invoice_origin: { type: 'char', label: 'Source Document', readonly: true },
      permit_no: {
        type: 'char',
        label: 'Import Permit No',
        readonly: (r) => r?.state !== 'draft',
        // FTA Audit File PermitNo: purchase documents of UAE companies only.
        hideWhen: (r, db) => !isPurchase(r) || !['ae', 'ae_vat'].some((v) => [read(db, 'res.company', r?.company_id ?? 1)?.chart_template, read(db, 'res.company', r?.company_id ?? 1)?.tax_return_template].includes(v)),
      },
      // PINT AE credit note reason (AE-CreditReason, BTAE-03); every reason but VD needs the original invoice.
      pint_ae_credit_reason: {
        type: 'selection',
        label: 'Credit Note Reason (UAE)',
        options: [
          ['DL8.61.1.A', 'Supply cancelled'],
          ['DL8.61.1.B', 'Tax treatment changed with the nature of the supply'],
          ['DL8.61.1.C', 'Agreed consideration altered'],
          ['DL8.61.1.D', 'Goods or services returned'],
          ['DL8.61.1.E', 'Tax charged or applied in error'],
          ['VD', 'Volume discount'],
        ],
        hideWhen: (r, db) => r?.move_type !== 'out_refund' || !isUaeCompany(db, r),
      },
      // Persisted electronic invoice identifier (BTAE-07): assigned on the first PINT AE export, never copied.
      pint_ae_uuid: { type: 'char', label: 'E-Invoice UUID', readonly: true, copy: false, hideWhen: (r) => !r?.pint_ae_uuid },
      // UUID the Egyptian Tax Authority returned when it accepted the document; credit notes reference it.
      eta_uuid: { type: 'char', label: 'ETA UUID', readonly: true, tracking: true, copy: false, help: 'UUID the Egyptian Tax Authority returned when it accepted this document', hideWhen: (r, db) => r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isEgyptCompany(db, r) },
      eta_state: {
        type: 'selection', label: 'ETA Status', readonly: true, copy: false,
        options: [
          ['submitting', 'Submitting'],
          ['submitted', 'Submitted'],
          ['valid', 'Valid'],
          ['invalid', 'Invalid'],
          ['rejected', 'Rejected'],
          ['cancelled', 'Cancelled'],
          ['unknown', 'Pending Reconciliation'],
        ],
        badge: { submitting: 'info', submitted: 'info', valid: 'success', invalid: 'danger', rejected: 'danger', cancelled: 'danger', unknown: 'warning' },
        help: 'Validation status reported by the Egyptian Tax Authority',
        hideWhen: (r, db) => !r?.eta_state || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isEgyptCompany(db, r),
      },
      eta_long_id: { type: 'char', label: 'ETA Long ID', readonly: true, copy: false, help: 'Long ID the Egyptian Tax Authority returned when it accepted this document', hideWhen: (r, db) => r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isEgyptCompany(db, r) },
      eta_submission_uuid: { type: 'char', label: 'ETA Submission UUID', readonly: true, copy: false, help: 'Submission UUID returned by the Egyptian Tax Authority', hideWhen: (r, db) => r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isEgyptCompany(db, r) },
      eta_env: { type: 'char', label: 'ETA Environment', readonly: true, copy: false, help: 'ETA API environment URL where this document was submitted', hideWhen: (r, db) => !r?.eta_env || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isEgyptCompany(db, r) },
      eta_error: { type: 'text', label: 'ETA Error', readonly: true, copy: false, help: 'Rejection details returned by the Egyptian Tax Authority', hideWhen: (r, db) => !r?.eta_error || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isEgyptCompany(db, r) },
      // Issuer, receiver and activity code as ETA accepted them; credit notes must repeat them unchanged.
      eta_accepted_parties: { type: 'text', hidden: true, readonly: true, copy: false },
      eta_exported_parties: { type: 'text', hidden: true, readonly: true, copy: false },
      eta_attempt_id: { type: 'char', hidden: true, readonly: true, copy: false },
      eta_attempt_meta: { type: 'text', hidden: true, readonly: true, copy: false },
      // UAE e-invoice exchange through Flick Network (server/flickAe.js); written by the server only.
      flick_state: {
        type: 'selection', label: 'Flick Status', readonly: true, copy: false,
        options: [
          ['submitting', 'Sending'],
          ['unknown', 'Not Confirmed'],
          ['processing', 'Processing'],
          ['completed', 'Completed'],
          ['failed', 'Delivery Failed'],
          ['rejected', 'Rejected'],
        ],
        badge: { submitting: 'info', unknown: 'warning', processing: 'info', completed: 'success', failed: 'danger', rejected: 'danger' },
        help: 'Status of the UAE e-invoice sent through Flick Network',
        hideWhen: (r, db) => !r?.flick_state || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r),
      },
      flick_document_id: { type: 'char', label: 'Flick Document ID', readonly: true, copy: false, help: 'Document ID Flick Network returned for this e-invoice', hideWhen: (r, db) => !r?.flick_document_id || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r) },
      flick_exchange_status: { type: 'char', label: 'Peppol Exchange Status', readonly: true, copy: false, help: 'Delivery status of the e-invoice over the Peppol network, as Flick reports it', hideWhen: (r, db) => !r?.flick_exchange_status || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r) },
      flick_reporting_status: { type: 'char', label: 'Tax Reporting Status', readonly: true, copy: false, help: 'Reporting status of the e-invoice to the UAE tax authority, as Flick reports it', hideWhen: (r, db) => !r?.flick_reporting_status || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r) },
      flick_message_id: { type: 'char', label: 'Peppol Message ID', readonly: true, copy: false, hideWhen: (r, db) => !r?.flick_message_id || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r) },
      flick_env: { type: 'char', label: 'Flick Environment', readonly: true, copy: false, help: 'Flick API address and participant this document was sent to', hideWhen: (r, db) => !r?.flick_env || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r) },
      flick_error: { type: 'text', label: 'Flick Error', readonly: true, copy: false, help: 'Errors Flick Network returned for this e-invoice', hideWhen: (r, db) => !r?.flick_error || r?.state !== 'posted' || !['out_invoice', 'out_refund'].includes(r?.move_type) || !isUaeCompany(db, r) },
      flick_attempt_id: { type: 'char', hidden: true, readonly: true, copy: false },
      flick_attempt_meta: { type: 'text', hidden: true, readonly: true, copy: false },
      payment_reference: { type: 'char', label: 'Payment Reference', tracking: true },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency', tracking: true, emptyAsCompanyCurrency: true },
      invoice_currency_rate: {
        type: 'float',
        label: 'Currency Rate',
        digits: [6, 6],
        copy: false,
        help: 'Currency rate from company currency to document currency.',
        readonly: (r) => r?.state !== 'draft',
        hideWhen: (r, db) => !isForeignCurrencyInvoice(r, db),
      },
      invoice_payment_term_id: { type: 'many2one', relation: 'account.payment.term', label: 'Payment Terms' },
      invoice_cash_rounding_id: {
        type: 'many2one', relation: 'account.cash.rounding', label: 'Cash Rounding',
        domain: (r, move, db) => r.active !== false && cashRoundingApplies(r, move?.company_id ?? 1, move?.currency_id ?? findCompanyCurrencyRecord(db, move?.company_id ?? 1)?.id),
        hideWhen: (move, db) => !move?.invoice_cash_rounding_id && !invoiceCashRoundingEnabled(db),
      },
      fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' },
      subscription_id: { type: 'many2one', relation: 'sale.subscription', label: 'Subscription', readonly: true },
      subscription_period: { type: 'date', label: 'Subscription Period', readonly: true },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['posted', 'Posted'], ['cancel', 'Cancelled']], badge: { draft: 'info', posted: 'success', cancel: 'muted' } },
      activities: { type: 'char', label: 'Activities', compute: moveActivities },
      invoice_line_ids: invoiceLineField,
      payments: {
        type: 'one2many', label: 'Payments', readonly: true,
        fields: { id: { type: 'integer', label: 'ID', hidden: true }, date: { type: 'date', label: 'Paid on' }, amount: { type: 'monetary', label: 'Amount' }, move_id: { type: 'many2one', relation: 'account.move', label: 'Payment' }, payment_move_id: { type: 'many2one', relation: 'account.move', label: 'Payment' }, company_amount: { type: 'monetary', label: 'Company Amount', currency: 'company' }, line_index: { type: 'integer', label: 'Closing Line Index', hidden: true }, payment_company_amount: { type: 'monetary', label: 'Payment Company Amount', currency: 'company' }, payment_fx_move_id: { type: 'many2one', relation: 'account.move', label: 'Exchange Entry' }, reciprocal_row_id: { type: 'integer', label: 'Reciprocal Row ID', hidden: true }, cash_basis_move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry' }, discount: { type: 'boolean', label: 'Early Payment Discount' }, partial_reconcile_id: { type: 'many2one', relation: 'account.partial.reconcile', label: 'Partial Reconcile', hidden: true }, partial_reconcile_ids: { type: 'many2many', relation: 'account.partial.reconcile', label: 'Partial Reconciles', hidden: true }, reversed: { type: 'boolean', label: 'Reversed' }, unapplied: { type: 'boolean', label: 'Unreconciled' }, reversal_move_id: { type: 'many2one', relation: 'account.move', label: 'Reversal Entry' }, reversal_date: { type: 'date', label: 'Reversal Date' } },
        newLine: () => ({ date: today(), amount: 0, move_id: null }),
      },
      line_ids: lineItem,
      amount_untaxed: {
        type: 'monetary',
        label: 'Tax Excluded',
        compute: untaxedAmount,
      },
      amount_untaxed_in_currency_signed: {
        type: 'monetary',
        label: 'Tax Excluded',
        compute: (r, db) => signedDocumentAmount(r, untaxedAmount(r, db)),
      },
      amount_untaxed_signed: {
        type: 'monetary',
        label: 'Untaxed Amount Signed',
        currency: 'company',
        compute: signedCompanyUntaxed,
      },
      amount_tax: { type: 'monetary', label: 'Taxes', compute: (r, db) => invoiceTaxAmount(r, db) },
      withholding_total_amount_currency: { type: 'monetary', label: 'Withholding Total', lazy: true, compute: (r, db) => moveWithholdingTotal(r, db) },
      withholding_deducted_amount_currency: { type: 'monetary', label: 'Withheld Amount', lazy: true, compute: (r, db) => moveWithholdingDeducted(r, db) },
      withholding_residual_amount_currency: { type: 'monetary', label: 'Remaining Withholding', lazy: true, compute: (r, db) => moveWithholdingResidual(r, db) },
      withholding_net_residual_amount_currency: { type: 'monetary', label: 'Net Due Amount', lazy: true, compute: (r, db) => moveWithholdingNetResidual(r, db, residual(r, db)) },
      amount_tax_in_currency_signed: {
        type: 'monetary',
        label: 'Tax',
        compute: (r, db) => signedDocumentAmount(r, invoiceTaxAmount(r, db)),
      },
      amount_tax_signed: {
        type: 'monetary', label: 'Tax', currency: 'company',
        compute: (r, db) => {
          const lines = (r.line_ids ?? []).filter((line) => line.display_type === 'tax' || line.display_type === 'non_deductible_tax' || (line.display_type === 'rounding' && line.tax_repartition_line_id) || (line.tax_name && !line.tax_grid_base && !line.tax_zero));
          const company = findCompanyCurrencyRecord(db, r.company_id ?? 1);
          if (lines.length) {
            const balance = -lines.reduce((sum, line) => sum + (Number(line.debit) || 0) - (Number(line.credit) || 0), 0);
            return (company ? roundCurrency(balance, company) : round2(balance)) || 0;
          }
          // Journal entries carry their tax only on lines; never convert a document amount for them.
          if (!isInvoice(r)) return 0;
          if (!company) return null;
          const doc = documentCurrency(db, r);
          const rate = !doc || doc.id === company.id
            ? 1
            : (r.invoice_currency_rate != null && Number(r.invoice_currency_rate) > 0
                ? 1 / Number(r.invoice_currency_rate)
                : conversionRate(db, doc.id, company.id, invoiceConversionDate(r), r.company_id ?? 1));
          return rate == null ? null : signedDocumentAmount(r, roundCurrency(invoiceTaxAmount(r, db) * rate, company));
        },
      },
      move_sent_values: { type: 'selection', label: 'Sent', compute: (r) => r.is_move_sent ? 'sent' : 'not_sent', options: [['sent', 'Sent'], ['not_sent', 'Not Sent']], badge: { sent: 'success', not_sent: 'danger' } },
      amount_total: { type: 'monetary', label: 'Total', compute: total },
      amount_total_in_currency_signed: {
        type: 'monetary',
        label: 'Total',
        compute: (r, db) => signedDocumentAmount(r, total(r, db)),
      },
      amount_total_signed: { type: 'monetary', label: 'Total', currency: 'company', compute: signedCompanyTotal },
      amount_paid: { type: 'monetary', label: 'Paid', readonly: true },
      amount_residual: { type: 'monetary', label: 'Amount Due', compute: residual },
      amount_residual_in_currency_signed: {
        type: 'monetary',
        label: 'Amount Due',
        compute: (r, db) => signedDocumentAmount(r, residual(r, db)),
      },
      amount_residual_signed: {
        type: 'monetary',
        label: 'Amount Due Signed',
        currency: 'company',
        compute: signedCompanyResidual,
      },
      payment_state: {
        type: 'selection',
        label: 'Payment Status',
        compute: paymentState,
        options: [['not_paid', 'Not Paid'], ['partial', 'Partially Paid'], ['in_payment', 'In Payment'], ['paid', 'Paid'], ['unavailable', 'Unavailable']],
      },
      matched_payment_ids: {
        type: 'many2many',
        relation: 'account.payment',
        label: 'Matched Payments',
        readonly: true,
        compute: (r, db) => (db ? noEntryPaymentsOf(db, r.id).map((p) => p.id) : []),
      },
      status_in_payment: {
        type: 'selection',
        label: 'Status',
        compute: statusInPayment,
        options: [
          ['draft', 'Draft'],
          ['posted', 'Posted'],
          ['sent', 'Sent'],
          ['cancel', 'Cancelled'],
          ['blocked', 'Blocked'],
          ['not_paid', 'Not Paid'],
          ['partial', 'Partially Paid'],
          ['in_payment', 'In Payment'],
          ['paid', 'Paid'],
          ['reversed', 'Reversed'],
          ['unavailable', 'Unavailable'],
        ],
        badge: {
          draft: 'info',
          cancel: 'danger',
          blocked: 'danger',
          posted: 'muted',
          sent: 'muted',
          not_paid: 'warning',
          partial: 'muted',
          in_payment: 'success',
          paid: 'success',
          reversed: 'success',
          unavailable: 'muted',
        },
      },
      digitized_document: { type: 'boolean', label: 'Digitized Document', hidden: true },
      digitized_unedited: { type: 'boolean', label: 'Digitized Unedited', hidden: true },
      digitized_vendor_id: { type: 'many2one', relation: 'res.partner', label: 'Digitized Vendor', hidden: true },
      // Source document received via the purchase-journal email alias (one per draft).
      // Written once at ingestion time; readonly thereafter so the original is preserved.
      vendor_bill_source_file: { type: 'binary', label: 'Source Document', readonly: true, hidden: true, copy: false },
      invoice_pdf_report_file: { type: 'binary', label: 'Invoice PDF', readonly: true, hidden: true, copy: false, maxBytes: 3 * 1024 * 1024 },
      posting_order: { type: 'integer', label: 'Posting Order', readonly: true, hidden: true, copy: false },
      should_be_paid: { type: 'selection', label: 'Should Be Paid', compute: (r, db) => shouldBePaid(db, r), options: [['yes', 'Yes'], ['no', 'No'], ['exception', 'Exception']] },
      payment_date: { type: 'date', label: 'Paid on', readonly: true },
      fx_payment_move_id: { type: 'many2one', relation: 'account.move', label: 'Payment Entry', readonly: true },
      fx_invoice_id: { type: 'many2one', relation: 'account.move', label: 'Settlement Invoice', readonly: true },
      cash_basis_origin_move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry', readonly: true, hidden: true },
      tax_origin_move_id: { type: 'many2one', relation: 'account.move', label: 'Journal Entry', readonly: true, hidden: true },
      cash_basis_base_grid: { type: 'boolean', label: 'Cash Basis Base Grid', readonly: true, hidden: true },
      is_storno: { type: 'boolean', label: 'Storno accounting', readonly: true },
      reversed_entry_id: { type: 'many2one', relation: 'account.move', label: 'Reversal of', readonly: true },
      // A scheduled reversal made by unreconciling (exchange difference, cash basis): posting it must not reconcile it with its source.
      reconciliation_reversal: { type: 'boolean', label: 'Unreconciliation Reversal', readonly: true, hidden: true, copy: false },
      automatic_entry_source_move_ids: { type: 'many2many', relation: 'account.move', label: 'Origin Entries', readonly: true, hidden: true },
      adjusting_entry_origin_label: { type: 'char', label: 'Adjusting Entry Origin Label', readonly: true, hidden: true, compute: adjustingEntryOriginLabel },
      deferred_adjustment_of_id: { type: 'many2one', relation: 'account.move', label: 'Reversal of', readonly: true, hidden: true },
      deferred_source_move_id: { type: 'many2one', relation: 'account.move', label: 'Deferred Source Document', readonly: true, hidden: true, copy: false },
      accrued_purchase_line_ids: { type: 'many2many', relation: 'purchase.order.line', label: 'Accrued Purchase Order Lines', readonly: true, hidden: true, copy: false,
        help: 'Purchase order lines this accrual entry covers, not accrued again while it stands.' },
      // Set by fiscal closing and exchange revaluation only.
      is_closing: { type: 'boolean', label: 'Closing Entry', readonly: true, hidden: true },
      inventory_closing: { type: 'boolean', label: 'Inventory Closing', readonly: true, copy: false },
      revaluation_date: { type: 'date', label: 'Revaluation Date', readonly: true },
      deferral_date: { type: 'date', label: 'Deferral Date', readonly: true },
      deferral_kind: { type: 'selection', label: 'Deferral Kind', readonly: true, options: [['revenue', 'Deferred Revenue'], ['expense', 'Deferred Expense']] },
      deferred_entry_type: { type: 'selection', label: 'Deferred Entry Type', readonly: true, hidden: true, options: [['expense', 'Expense'], ['revenue', 'Revenue'], ['misc', 'Misc']] },
      is_deferred_grouped: { type: 'boolean', label: 'Grouped Deferral Entry', readonly: true, hidden: true },
      reversal_move_id: { type: 'many2one', relation: 'account.move', label: 'Reversal Entry', readonly: true },
      auto_reverse: { type: 'boolean', label: 'Reverse Automatically' },
      reverse_date: { type: 'date', label: 'Reversal Date' },
      reverse_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Reversal Journal' },
      correction_of_id: { type: 'many2one', relation: 'account.move', label: 'Correction of', readonly: true },
      // Set by the Debit Note action: the issued document this debit note adds charges to.
      debit_origin_id: { type: 'many2one', relation: 'account.move', label: 'Debit Note of', readonly: true },
      intercompany_move_id: { type: 'many2one', relation: 'account.move', label: 'Inter-company Document', readonly: true },
      sale_id: { type: 'many2one', relation: 'sale.order', label: 'Sales Order', readonly: true },
      purchase_id: { type: 'many2one', relation: 'purchase.order', label: 'Purchase Order', readonly: (r) => r.state !== 'draft' },
      inalterable_hash: { type: 'char', label: 'Inalterability Hash', readonly: true },
      inalterable_hash_version: { type: 'integer', label: 'Hash Version', readonly: true, hidden: true },
      secure_sequence_number: { type: 'integer', label: 'Inalterability Sequence Number', readonly: true },
      incoterm_id: { type: 'many2one', relation: 'account.incoterm', label: 'Incoterm', domain: (r) => r.active !== false },
      incoterm_location: { type: 'char', label: 'Incoterm Location' },
      exclude_from_followup: { type: 'boolean', label: 'Exclude from Follow-up' },
      to_check: { type: 'boolean', label: 'To Check', copy: false },
      review_state: { type: 'selection', label: 'Review Status', readonly: true, compute: (r) => r.state !== 'posted' ? null : r.review_state === 'anomaly' ? 'anomaly' : r.to_check ? 'todo' : 'reviewed', options: [['todo', 'To Review'], ['anomaly', 'Anomaly'], ['reviewed', 'Reviewed']] },
      is_move_sent: { type: 'boolean', label: 'Is Move Sent', copy: false, readonly: true },
      auto_post: {
        type: 'selection',
        label: 'Auto-post',
        copy: false,
        options: [
          ['no', 'No'],
          ['at_date', 'At Date'],
          ['monthly', 'Monthly'],
          ['quarterly', 'Quarterly'],
          ['yearly', 'Yearly'],
        ],
      },
      auto_post_until: { type: 'date', label: 'Repeat Until', copy: false },
      auto_post_origin_id: { type: 'many2one', relation: 'account.move', label: 'Recurring Origin', readonly: true },
      quick_edit_total_amount: {
        type: 'monetary',
        label: 'Total (Tax inc.)',
        copy: false,
        hideWhen: (r, db) => !isQuickEditEnabled(r, db),
      },
      narration: { type: 'text', label: 'Terms and Conditions' },
    },
    defaults: () => ({ name: '/', move_type: 'out_invoice', state: 'draft', invoice_date: today(), auto_post: 'no', invoice_line_ids: [], line_ids: [], amount_paid: 0, is_move_sent: false }),
    listActions: [resequenceListAction],
    // Gear-menu Print, like Odoo's report binding: prints in any state (drafts as Draft Invoice); the header Print stays posted-only.
    menuActions: [
      { label: 'Print', when: (r) => isInvoice(r), run: downloadMoves },
      {
        label: 'Proforma Invoice',
        when: (r) => r.state === 'draft' && ['out_invoice', 'in_invoice'].includes(r.move_type),
        run: (db, r) => ({ db, go: `#/print/account.move/${r.id}?report=proforma` }),
      },
    ],
    createDefaults: (db, vals = {}) => {
      const moveType = vals.move_type ?? 'out_invoice';
      const companyId = vals.company_id ?? currentCompany(db);
      if (moveType !== 'entry') {
        const salesperson = vals.invoice_user_id == null ? currentUserId(db) : null;
        const defaultJournal = vals.journal_id == null && !vals.invoice_line_ids?.length && !vals.line_ids?.length
          ? resolveDocumentJournal(db, { move_type: moveType, company_id: companyId })?.id ?? null
          : null;
        const effectiveJournalId = vals.journal_id ?? defaultJournal;
        const journalCurrency = effectiveJournalId ? read(db, 'account.journal', effectiveJournalId)?.currency_id : null;
        const effectiveCurrencyId = vals.currency_id !== undefined ? vals.currency_id : (journalCurrency ?? null);
        const rate = vals.invoice_currency_rate === undefined || vals.invoice_currency_rate === null
          ? defaultInvoiceCurrencyRate(db, { ...vals, move_type: moveType, company_id: companyId, currency_id: effectiveCurrencyId, invoice_date: vals.invoice_date ?? today() })
          : null;
        const deliveryDate = ['out_invoice', 'out_refund'].includes(moveType) && vals.delivery_date === undefined && vals.sale_id
          ? saleOrderDeliveryDate(db, vals.sale_id)
          : null;
        return {
          ...invoiceCompanyDefaults(db, { ...vals, move_type: moveType, company_id: companyId }),
          ...(vals.currency_id === undefined && journalCurrency ? { currency_id: journalCurrency } : {}),
          ...(rate != null ? { invoice_currency_rate: rate } : {}),
          ...(deliveryDate ? { delivery_date: deliveryDate } : {}),
          ...(salesperson ? { invoice_user_id: salesperson } : {}),
          ...(defaultJournal ? { journal_id: defaultJournal } : {}),
        };
      }
      const date = vals.date ?? vals.invoice_date ?? today();
      const defaultJournal = vals.journal_id == null ? resolveDocumentJournal(db, { move_type: 'entry', company_id: companyId })?.id ?? null : null;
      const effectiveJournalId = vals.journal_id ?? defaultJournal;
      const journalCurrency = effectiveJournalId ? read(db, 'account.journal', effectiveJournalId)?.currency_id : null;
      return {
        ...(vals.currency_id === undefined && journalCurrency ? { currency_id: journalCurrency } : {}),
        ...(vals.date == null ? { date } : {}),
        ...(vals.invoice_date == null ? { invoice_date: date } : {}),
        ...(defaultJournal ? { journal_id: defaultJournal } : {}),
      };
    },
    searchFields: INVOICE_SEARCH_FIELDS,
    filters: invoiceSearchFilters({ purchases: true }),
    groupBys: INVOICE_GROUP_BYS,
    groupByLabels: INVOICE_GROUP_BY_LABELS,
    views: ['list', 'kanban', 'graph', 'pivot', 'calendar'],
    kanban: { title: 'display_name', lines: ['partner_id', 'amount_total', 'invoice_date_due'], badge: 'payment_state' },
    list: ['display_name', 'partner_id', 'invoice_date', 'invoice_date_due', 'amount_untaxed', 'amount_total', 'amount_residual', 'status_in_payment'],
    listLabels: { display_name: 'Number' },
    listDecoration: invoiceListDecoration,
    graph: { groupBy: 'invoice_date', measure: 'amount_total' },
    pivot: { row: 'partner_id', col: 'payment_state', measure: 'amount_total' },
    calendar: { date: 'invoice_date_due' },
    form: {
      prepare: (r, db) => {
        if (!isInvoice(r) || r.invoice_currency_rate != null) return r;
        const rate = defaultInvoiceCurrencyRate(db, r);
        return rate != null ? { ...r, invoice_currency_rate: rate } : r;
      },
      statusbar: 'state',
      statusbarHide: ['cancel'],
      lockedWhen: (r) => r.state !== 'draft' || Boolean(r.inalterable_hash),
      unlockedFields: ['to_check'],
      smart: [
        { id: 'journal_items', label: 'Journal Items', when: (r) => r.move_type !== 'entry', value: () => '', target: (r) => `accounting/journal-items?move=${r.id}` },
        {
          id: 'reversal_entries',
          label: (r) => ({ out_invoice: 'Credit Notes', in_invoice: 'Refunds', entry: 'Reversal Entries' }[r.move_type] ?? 'Reversal Entries'),
          when: (r, db) => moveReversalEntries(db, r).length > 0,
          value: (db, r) => moveReversalEntries(db, r).length,
          target: (r) => `accounting/entries?view=list&rel=reversed_entry_id:${r.id}`,
        },
        {
          id: 'reversed_entry',
          label: (r) => ({ out_refund: 'Invoice', in_refund: 'Vendor Bill', entry: 'Journal Entry' }[r.move_type] ?? 'Journal Entry'),
          when: (r) => Boolean(r.reversed_entry_id),
          value: () => '',
          target: (r) => `accounting/entries/${r.reversed_entry_id}`,
        },
        {
          id: 'origin_payment',
          label: 'Payment',
          when: (r, db) => r.move_type === 'entry' && Boolean(r.id && originPayment(db, r)),
          value: () => 1,
          target: (r, db) => {
            const payment = originPayment(db, r);
            return `${payment.partner_type === 'supplier' ? 'accounting/vendor-payments' : 'accounting/payments'}/${payment.id}`;
          },
        },
        {
          id: 'payments',
          label: 'Payments',
          when: (r, db) => movePayments(db, r).length > 0,
          value: (db, r) => movePayments(db, r).length,
          target: (r, db) => {
            const list = movePayments(db, r);
            if (list.length === 1) return `${list[0].partner_type === 'supplier' ? 'accounting/vendor-payments' : 'accounting/payments'}/${list[0].id}`;
            return `accounting/all-payments?view=list&rel=id:${list.map((p) => p.id).join(',')}`;
          },
        },
        {
          id: 'reconciled_items',
          label: 'Reconciled Items',
          when: (r, db) => r.move_type === 'entry' && Boolean(r.id) && r.state === 'posted' && reconciledJournalItems(db, r).some((l) => l.reconciled),
          value: () => '',
          target: (r) => `accounting/journal-items?reconciled_of=${r.id}`,
        },
        {
          id: 'cash_basis_entries',
          label: 'Cash Basis Entries',
          when: (r, db) => moveCashBasisEntries(db, r).length > 0,
          value: () => '',
          target: (r, db) => `accounting/entries?view=list&rel=id:${moveCashBasisEntries(db, r).map((m) => m.id).join(',')}`,
        },
        {
          id: 'adjusting_entries',
          label: 'Adjusting Entries',
          when: (r, db) => moveAdjustingEntries(db, r).length > 0,
          value: (db, r) => moveAdjustingEntries(db, r).length,
          target: (r) => `accounting/entries?view=list&rel=deferred_adjustment_of_id:${r.id}`,
        },
        {
          id: 'automatic_entries',
          label: 'Automatic Entries',
          when: (r, db) => moveAutomaticEntries(db, r).length > 0,
          value: (db, r) => moveAutomaticEntries(db, r).length,
          target: (r, db) => {
            const list = moveAutomaticEntries(db, r);
            return list.length === 1 ? `accounting/entries/${list[0].id}` : `accounting/entries?view=list&rel=id:${list.map((m) => m.id).join(',')}`;
          },
        },
        {
          id: 'automatic_entry_origins',
          label: (r, db) => r?.adjusting_entry_origin_label || adjustingEntryOriginLabel(r, db) || 'Invoices',
          when: (r) => Array.isArray(r?.automatic_entry_source_move_ids) && r.automatic_entry_source_move_ids.length > 0,
          value: (db, r) => (r.automatic_entry_source_move_ids.length === 1 ? '' : r.automatic_entry_source_move_ids.length),
          target: (r) => {
            const ids = r.automatic_entry_source_move_ids;
            return ids.length === 1 ? `accounting/entries/${ids[0]}` : `accounting/entries?view=list&rel=id:${ids.join(',')}`;
          },
        },
        {
          id: 'deferrals',
          label: (r) => (['in_invoice', 'in_refund'].includes(r?.move_type) ? 'Deferred Expenses' : 'Deferrals'),
          when: (r, db) => moveDeferrals(db, r).length > 0,
          value: (db, r) => moveDeferrals(db, r).length,
          target: (r, db) => {
            const list = moveDeferrals(db, r);
            const targetBase = ['in_invoice', 'in_refund'].includes(r?.move_type) ? 'accounting/deferred-expenses' : 'accounting/deferrals';
            return list.length === 1 ? `${targetBase}/${list[0].id}` : `${targetBase}?view=list&rel=${r.reversed_entry_id ? `id:${list.map((item) => item.id).join(',')}` : `move_id:${r.id}`}`;
          },
        },
        {
          id: 'tax_return',
          label: 'Tax Return',
          when: (r, db) => r.move_type === 'entry' && Boolean(closingTaxReturn(db, r)),
          value: () => '',
          target: (r, db) => `accounting/tax-returns/${closingTaxReturn(db, r).id}`,
        },
        {
          id: 'bank_transaction',
          label: 'Bank transaction',
          when: (r, db) => r.move_type === 'entry' && Boolean(bankStatementLineForMove(db, r)),
          value: () => '',
          target: (r, db) => `accounting/bank/${bankStatementLineForMove(db, r).id}`,
        },
        {
          id: 'assets',
          label: 'Assets',
          when: (r, db) => ['in_invoice', 'in_refund'].includes(r?.move_type) && moveAssets(db, r).length > 0,
          value: (db, r) => moveAssets(db, r).length,
          target: (r, db) => {
            const list = moveAssets(db, r);
            return list.length === 1 ? `accounting/assets/${list[0].id}` : `accounting/assets?view=list&rel=${r.reversed_entry_id ? `id:${list.map((item) => item.id).join(',')}` : `bill_id:${r.id}`}`;
          },
        },
        {
          id: 'purchase_orders',
          label: 'Purchase Orders', app: 'purchase',
          when: (r, db) => ['in_invoice', 'in_refund'].includes(r?.move_type) && movePurchaseOrders(db, r).length > 0,
          value: (db, r) => movePurchaseOrders(db, r).length,
          target: (r, db) => {
            const list = movePurchaseOrders(db, r);
            return list.length === 1 ? (list[0].state === 'purchase' ? `purchase/po/${list[0].id}` : `purchase/rfq/${list[0].id}`) : `purchase/rfq?view=list&rel=id:${list.map((po) => po.id).join(',')}`;
          },
        },
      ],
      buttons: [
        { label: 'Always', when: (r, db) => suggestBillAutopost(db, r), run: (db, r) => ({ db: write(db, 'res.partner', r.partner_id, { autopost_bills: 'always' }) }) },
        { label: 'Never', when: (r, db) => suggestBillAutopost(db, r), run: (db, r) => ({ db: write(db, 'res.partner', r.partner_id, { autopost_bills: 'never' }) }) },
        { label: 'Confirm', primary: true, when: (r) => r.state === 'draft', visible: (r) => isInvoice(r), run: (db, r) => ({ db: postMove(db, r.id) }) },
        { label: 'Post', primary: true, when: (r) => r.move_type === 'entry' && r.state === 'draft', run: (db, r) => ({ db: postMove(db, r.id) }) },
        {
          label: 'Reverse Entry',
          when: (r, db) => r.state === 'posted' && r.move_type === 'entry' && (!r.reversal_move_id || (db?.records['account.move'] ?? []).some((m) => m.id === r.reversal_move_id && m.state === 'cancel')) && !(db?.records['account.move'] ?? []).some((m) => m.state === 'posted' && m.reversed_entry_id === r.id) && !(db && settlingEntries(db).has(r.id)) && !(db && isOpeningDeferralMove(db, r)),
          wizard: (db, r) => ({ title: 'Reverse Entry', fields: reversalWizardFields(r.journal_id ?? null, r?.company_id ?? 1) }),
          run: (db, r, values = {}) => reverseOneEntry(db, r, values),
        },
        {
          label: 'Apply Outstanding Credit',
          when: (r, db) => outstandingPaymentCredits(db, r).length > 0,
          wizard: (db, r) => ({
            title: 'Apply Outstanding Credit',
            fields: [
              {
                name: 'payment_id',
                type: 'many2one',
                relation: 'account.payment',
                label: 'Outstanding Payment',
                required: true,
                domain: (p) => isOutstandingCreditFor(db, r, p),
              },
              { name: 'date', type: 'date', label: 'Application Date', default: today(), required: true },
            ],
          }),
          run: (db, r, values = {}) => {
            if (!values.payment_id) throw new Error('Select a payment to apply credit from');
            return { db: applyPaymentCredit(db, values.payment_id, r.id, values.date) };
          },
        },
        { label: 'Create Landed Costs', when: (r) => r.move_type === 'in_invoice' && r.state === 'posted', run: (db, r) => {
          if ((db.records['stock.landed.cost'] ?? []).some((lc) => lc.bill_id === r.id)) throw new Error('Landed costs have already been created for this bill');
          const warnings = [];
          const legacy = !(r.line_ids ?? []).some((line) => Array.isArray(line.invoice_sources));
          const lines = (r.invoice_line_ids ?? []).flatMap((l, index) => {
            const product = read(db, 'product', l.product_id);
            if (!product?.landed_cost_ok) return [];
            if (legacy) {
              warnings.push(`Bill line ${index + 1} (${product.name}): posted expense could not be identified unambiguously. Record it as a manual landed cost instead.`);
              return [];
            }
            const posted = postedBillLine(r, index);
            if (!posted) throw new Error('Bill line has no identifiable posted journal amount');
            const { amount, account } = posted;
            return [{
              product_id: product.id,
              name: product.name || 'Freight',
              amount,
              account_id: account,
              split_method: product.split_method_landed_cost || 'equal',
              apply_on_product_ids: [...(product.landed_cost_on_product_ids ?? [])],
              source_bill_line: index,
              source_bill_amount: amount,
              source_bill_account_id: account,
            }];
          });
          if (!lines.length) {
            if (warnings.length) throw new Error(warnings.join('\n'));
            throw new Error('Select a landed cost product on the vendor bill');
          }
          const source_warning = warnings.join('\n');
          const created = create(db, 'stock.landed.cost', { name: r.name, bill_id: r.id, company_id: r.company_id, cost_lines: lines, source_warning });
          return { db: source_warning ? postNote(created.db, 'stock.landed.cost', created.id, source_warning) : created.db, go: `#/inventory/landed/${created.id}` };
        } },
        { label: 'Approve for Payment', when: (r) => r.move_type === 'in_invoice' && r.state === 'posted' && r.should_be_paid === 'exception', run: (db, r) => ({ db: write(db, 'account.move', r.id, { force_post: true }) }) },
        { label: 'Reset Payment Review', when: (r) => r.move_type === 'in_invoice' && r.state === 'posted' && r.force_post, run: (db, r) => ({ db: write(db, 'account.move', r.id, { force_post: false }) }) },
        // Server-only: Claude reads an uploaded bill (image/PDF) into this draft.
        { label: 'Digitize Document', upload: 'image/*,application/pdf', server: '/api/integrations/digitize', requires: 'ai', when: (r, db) => r.state === 'draft' && r.move_type === 'in_invoice' && (db ? read(db, 'res.company', r.company_id ?? 1)?.extract_in_invoice_digitalization_mode : null) !== 'no_send' },
        {
          label: 'Register Payment', primary: true, when: (r, db) => r.state === 'posted' && isInvoice(r) && !['paid', 'in_payment'].includes(paymentState(r, db)),
          wizard: (db, r) => {
            const initialDate = today();
            const initialCurrId = r.currency_id ?? companyCurrencyRecord(db, r.company_id)?.id;
            const docRound = (n) => roundCurrency(n, documentCurrency(db, r));
            const installmentInfo = (date) => {
              const d = date || today();
              const fullDoc = docRound(residual(r, db));
              const disc = discountAvailable(db, r, d);
              if (disc > 0) {
                return { hasSwitch: false, docAmount: docRound(fullDoc - disc), fullDocAmount: fullDoc, modeLabel: null };
              }
              const summary = installmentDueSummary(db, r, d);
              return {
                hasSwitch: summary.hasInstallmentSwitch,
                docAmount: summary.hasInstallmentSwitch ? summary.installmentAmount : fullDoc,
                fullDocAmount: summary.fullResidual ?? fullDoc,
                modeLabel: summary.modeLabel,
              };
            };
            const openDocAmount = (date, installmentsMode = 'next') => {
              const info = installmentInfo(date);
              return installmentsMode === 'full' ? info.fullDocAmount : info.docAmount;
            };
            const whResidualInPayCurr = (date, currId) => {
              const resWh = moveWithholdingResidual(r, db);
              return resWh > 0 ? paymentCurrencyAmount(db, r, resWh, date || today(), currId ?? initialCurrId) : 0;
            };
            const installmentModeActive = (vals) => isInstallmentModeActive(db, r, vals?.date, vals?.installments_mode);
            const paymentAmountsFor = (d, c, instMode = 'next') => {
              const info = installmentInfo(d);
              const isInst = instMode !== 'full' && info.hasSwitch;
              const openAmt = paymentCurrencyAmount(db, r, openDocAmount(d, instMode), d, c);
              const fullAmt = paymentCurrencyAmount(db, r, info.fullDocAmount, d, c);
              const whTotalAmt = whResidualInPayCurr(d, c);
              const currRec = read(db, 'res.currency', c);
              const whForMode = isInst && fullAmt > 0 ? roundCurrency(whTotalAmt * (openAmt / fullAmt), currRec) : whTotalAmt;
              return { info, isInst, openAmt, fullAmt, whTotalAmt, whForMode, currRec };
            };
            const computeDiff = (vals) => {
              if (vals?.withhold === 'withhold') return 0;
              const d = vals?.date || today();
              const c = vals?.currency_id ?? initialCurrId;
              const entered = Number(vals?.amount);
              if (!Number.isFinite(entered)) return 0;
              const docAmount = invoiceCurrencyAmount(db, r, entered, d, c);
              // In installment mode the difference is measured against the installment, as in Odoo.
              const installment = installmentModeActive(vals) ? installmentInfo(d).docAmount : null;
              const target = installment ?? docRound(residual(r, db) - appliedEarlyDiscount(db, r, docAmount, d));
              const open = paymentCurrencyAmount(db, r, target, d, c);
              const currRec = read(db, 'res.currency', c);
              return roundCurrency(Math.max(0, open - entered), currRec);
            };
            const hasDiff = (vals) => {
              const diff = computeDiff(vals);
              if (!(diff > 0.000001)) return false;
              if (vals?.withhold === 'payment') {
                const { whForMode } = paymentAmountsFor(vals?.date || today(), vals?.currency_id ?? initialCurrId, vals?.installments_mode === 'full' ? 'full' : 'next');
                if (whForMode > 0 && Math.abs(diff - whForMode) < 0.000001) return false;
              }
              return true;
            };

            const direction = isInbound(r) ? 'inbound' : 'outbound';
            const companyId = r.company_id ?? 1;
            const taxUse = withholdingTaxUseFor(r);
            const displayWithholding = moveWithholdingResidual(r, db) !== 0 || hasWithholdingTaxes(db, companyId, taxUse);
            const payDefaults = partnerPaymentMethodDefaults(db, r.partner_id, direction, companyId);
            const generalJournalId = search(db, 'account.journal').find((j) => j.active !== false && j.type === 'general' && (!j.company_id || j.company_id === companyId))?.id ?? null;
            const init = paymentAmountsFor(initialDate, initialCurrId, 'next');
            const initialWhRes = init.whTotalAmt;
            const initialNetRes = roundCurrency(Math.max(0, init.openAmt - init.whForMode), init.currRec);
            const initialWithhold = displayWithholding && initialWhRes > 0 ? (initialNetRes > 0 || init.isInst ? 'withhold_pay' : 'withhold') : 'payment';
            const initialAmt = initialWithhold === 'withhold' ? initialWhRes : init.openAmt;
            const initialWhLines = displayWithholding && initialWithhold !== 'payment'
              ? prepareDefaultWithholdingLines(db, [r], { paymentAmount: initialAmt, payCurrencyId: initialCurrId, date: initialDate, withhold: initialWithhold })
              : [];
            const initialJournalId = initialWithhold === 'withhold' && generalJournalId ? generalJournalId : payDefaults.journal_id;
            const fields = [
              {
                name: 'withhold',
                type: 'selection',
                label: 'Withhold',
                options: WITHHOLD_OPTIONS,
                default: initialWithhold,
                invisible: () => !displayWithholding,
              },
              {
                name: 'amount',
                type: 'monetary',
                label: 'Payment Amount',
                required: true,
                default: String(initialAmt),
              },
              {
                name: 'installments_mode',
                type: 'selection',
                label: 'Installments',
                options: (_db, vals) => [
                  ['next', installmentInfo(vals?.date || today()).modeLabel || 'Next Installment'],
                  ['full', 'Full Amount'],
                ],
                default: 'next',
                invisible: (vals) => vals?.withhold === 'withhold' || !installmentInfo(vals?.date || today()).hasSwitch,
              },
              {
                name: 'withholding_net_amount',
                type: 'monetary',
                label: 'Net Amount',
                readonly: true,
                default: 0,
                invisible: (vals) => !displayWithholding || vals?.withhold === 'payment',
                compute: (vals) => {
                  if (vals?.withhold === 'withhold') return 0;
                  const c = vals?.currency_id ?? initialCurrId;
                  const currRec = read(db, 'res.currency', c);
                  const wh = totalWithholdingLineAmount(vals?.withholding_line_ids, currRec, vals?.withhold ?? initialWithhold);
                  return roundCurrency((Number(vals?.amount) || 0) - wh, currRec);
                },
              },
              {
                name: 'currency_id',
                type: 'many2one',
                relation: 'res.currency',
                label: 'Currency',
                required: true,
                default: initialCurrId,
                domain: (c) => c.active !== false,
              },
              { name: 'date', type: 'date', label: 'Payment Date', required: true, default: initialDate },
              {
                name: 'journal_id',
                type: 'many2one',
                relation: 'account.journal',
                label: 'Payment Journal',
                required: true,
                default: initialJournalId,
                domain: (j, vals) => (!j.company_id || j.company_id === companyId) && (vals?.withhold === 'withhold' ? (j.type === 'general' || isLiquidityJournal(j)) : isLiquidityJournal(j)),
              },
            ];

            fields.push(registerMethodField(db, initialJournalId, direction, initialWithhold === 'withhold' ? null : payDefaults.payment_method_line_id));

            if (isPurchase(r) && !isInbound(r)) {
              fields.push({
                name: 'partner_bank_id',
                type: 'many2one',
                relation: 'res.partner.bank',
                label: 'Recipient Bank Account',
                default: r.partner_bank_id ?? null,
                domain: (b) => isEligibleRecipientBank(db, b, r.partner_id, r.company_id ?? 1),
              });
            }

            fields.push(
              { name: 'memo', type: 'char', label: 'Memo', default: invoicePaymentMemo(r) },
              {
                name: 'withholding_line_ids',
                type: 'one2many',
                label: 'Withholding Lines',
                default: initialWhLines,
                invisible: (vals) => !displayWithholding || vals?.withhold === 'payment',
                fields: withholdingLineFieldsSpec(() => companyId, () => taxUse),
                newLine: (_rec, curDb) => ({
                  line_id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                  tax_id: null,
                  name: '',
                  base_amount: 0,
                  amount: 0,
                  account_id: read(curDb, 'res.company', companyId)?.withholding_tax_base_account_id ?? null,
                  analytic_distribution: {},
                }),
                onchange: (line, key, curDb, rec) => onchangeWithholdingLine(line, key, curDb, { ...rec, company_id: companyId, currency_id: rec?.currency_id ?? initialCurrId }),
              },
              {
                name: 'payment_difference',
                type: 'monetary',
                label: 'Payment Difference',
                readonly: true,
                default: 0,
                invisible: (vals) => !hasDiff(vals),
                compute: (vals) => computeDiff(vals),
              },
              {
                name: 'payment_difference_handling',
                type: 'selection',
                label: 'Payment Difference Handling',
                options: [['open', 'Keep open'], ['reconcile', 'Mark as fully paid']],
                default: 'open',
                // A write-off would settle the later installments too, so installment payments stay open.
                invisible: (vals) => !hasDiff(vals) || installmentModeActive(vals),
              },
              {
                name: 'writeoff_account_id',
                type: 'many2one',
                relation: 'account.account',
                label: 'Write-off Account',
                domain: (a) => eligibleCounterpart(a, r.company_id ?? 1),
                invisible: (vals) => !hasDiff(vals) || installmentModeActive(vals) || vals?.payment_difference_handling !== 'reconcile',
                required: (vals) => hasDiff(vals) && !installmentModeActive(vals) && vals?.payment_difference_handling === 'reconcile',
              },
              {
                name: 'writeoff_label',
                type: 'char',
                label: 'Label',
                default: 'Write-Off',
                invisible: (vals) => !hasDiff(vals) || installmentModeActive(vals) || vals?.payment_difference_handling !== 'reconcile',
              },
            );

            return {
              title: 'Register Payment',
              fields,
              onchange: (vals, key) => {
                if (key === 'journal_id') {
                  return {
                    payment_method_line_id: partnerPaymentMethodDefaults(db, r.partner_id, direction, companyId, { journalId: vals.journal_id }).payment_method_line_id,
                  };
                }
                const d = vals?.date || today();
                const c = vals?.currency_id ?? initialCurrId;
                const mode = vals?.withhold ?? initialWithhold;
                const instMode = vals?.installments_mode === 'full' ? 'full' : 'next';
                const computePayAmount = (targetInstMode = instMode) => {
                  const { openAmt, whTotalAmt, whForMode, currRec } = paymentAmountsFor(d, c, targetInstMode);
                  return mode === 'withhold'
                    ? whTotalAmt
                    : (mode === 'payment' && whForMode > 0 ? Math.max(0, roundCurrency(openAmt - whForMode, currRec)) : openAmt);
                };
                const isEdited = Boolean(vals?._amount_edited);
                if (key === 'installments_mode') {
                  const nextAmt = computePayAmount(instMode);
                  return {
                    installments_mode: instMode,
                    ...(instMode === 'full' ? {} : { payment_difference_handling: 'open' }),
                    amount: String(nextAmt),
                    _amount_edited: false,
                    ...(displayWithholding && mode !== 'payment'
                      ? { withholding_line_ids: rescaleWithholdingLines(db, vals?.withholding_line_ids ?? [], { paymentAmount: nextAmt, payCurrencyId: c, companyId, withhold: mode }) }
                      : {}),
                  };
                }
                if (key === 'withhold') {
                  const nextAmt = computePayAmount();
                  const nextLines = mode === 'payment'
                    ? (vals?.withholding_line_ids ?? [])
                    : ((vals?.withholding_line_ids?.length)
                      ? rescaleWithholdingLines(db, vals.withholding_line_ids, { paymentAmount: nextAmt, payCurrencyId: c, companyId, withhold: mode })
                      : prepareDefaultWithholdingLines(db, [r], { paymentAmount: nextAmt, payCurrencyId: c, date: d, withhold: mode }));
                  const currentJournal = vals?.journal_id ? read(db, 'account.journal', vals.journal_id) : null;
                  const journalChange = mode === 'withhold' && generalJournalId
                    ? { journal_id: generalJournalId, payment_method_line_id: null }
                    : (mode !== 'withhold' && currentJournal?.type === 'general'
                      ? { journal_id: payDefaults.journal_id, payment_method_line_id: payDefaults.payment_method_line_id }
                      : {});
                  return { amount: String(nextAmt), _amount_edited: false, withholding_line_ids: nextLines, ...journalChange };
                }
                if (key === 'date' || key === 'currency_id') {
                  const resetHandling = isInstallmentModeActive(db, r, d, instMode) ? { payment_difference_handling: 'open' } : {};
                  if (key === 'date' && isEdited) {
                    return {
                      ...resetHandling,
                      ...(displayWithholding && mode !== 'payment'
                        ? { withholding_line_ids: rescaleWithholdingLines(db, vals?.withholding_line_ids ?? [], { paymentAmount: Number(vals?.amount) || 0, payCurrencyId: c, companyId, withhold: mode }) }
                        : {}),
                    };
                  }
                  const nextAmt = computePayAmount();
                  return {
                    ...resetHandling,
                    amount: String(nextAmt),
                    _amount_edited: false,
                    ...(displayWithholding && mode !== 'payment'
                      ? { withholding_line_ids: rescaleWithholdingLines(db, vals?.withholding_line_ids ?? [], { paymentAmount: nextAmt, payCurrencyId: c, companyId, withhold: mode }) }
                      : {}),
                  };
                }
                if (key === 'amount') {
                  return {
                    _amount_edited: true,
                    ...(displayWithholding && mode !== 'payment'
                      ? { withholding_line_ids: rescaleWithholdingLines(db, vals?.withholding_line_ids ?? [], { paymentAmount: Number(vals?.amount) || 0, payCurrencyId: c, companyId, withhold: mode }) }
                      : {}),
                  };
                }
                return {};
              },
            };
          },
          run: registerPayment,
        },
        {
          label: 'Send',
          email: 'document',
          primary: (r) => !r.is_move_sent,
          when: (r, db) => r.state === 'posted' && isSendableInvoice(db, r),
          wizard: sendMovesWizard,
          run: runSendMoves,
        },
        {
          label: 'Credit Note',
          when: (r) => r.state === 'posted' && r.move_type === 'out_invoice',
          wizard: (db, r) => ({
            title: isPurchase(r) ? 'Refund' : 'Credit Note',
            fields: [
              { name: 'refund_method', type: 'selection', label: 'Credit Method', required: true, options: [['refund', 'Partial Refund'], ['cancel', 'Full Refund'], ['modify', 'Full Refund and New Draft Invoice']], default: 'refund' },
              { name: 'reason', type: 'char', label: 'Reason Displayed on Credit Note', default: '' },
              { name: 'date', type: 'date', label: 'Reversal Date', required: true, default: today() },
              { name: 'journal_id', type: 'many2one', relation: 'account.journal', label: 'Use Specific Journal', default: r.journal_id ?? null, domain: (j) => (!j.company_id || j.company_id === (r?.company_id ?? 1)) && j.type === (isPurchase(r) ? 'purchase' : 'sale') },
            ],
          }),
          run: creditNote,
        },
        {
          label: 'Refund',
          when: (r) => r.state === 'posted' && r.move_type === 'in_invoice',
          wizard: (db, r) => ({
            title: isPurchase(r) ? 'Refund' : 'Credit Note',
            fields: [
              { name: 'refund_method', type: 'selection', label: 'Credit Method', required: true, options: [['refund', 'Partial Refund'], ['cancel', 'Full Refund'], ['modify', 'Full Refund and New Draft Invoice']], default: 'refund' },
              { name: 'reason', type: 'char', label: 'Reason Displayed on Credit Note', default: '' },
              { name: 'date', type: 'date', label: 'Reversal Date', required: true, default: today() },
              { name: 'journal_id', type: 'many2one', relation: 'account.journal', label: 'Use Specific Journal', default: r.journal_id ?? null, domain: (j) => (!j.company_id || j.company_id === (r?.company_id ?? 1)) && j.type === (isPurchase(r) ? 'purchase' : 'sale') },
            ],
          }),
          run: creditNote,
        },
        {
          label: 'Debit Note',
          when: (r) => r.state === 'posted' && ['out_invoice', 'in_invoice'].includes(r.move_type),
          wizard: (db, r) => ({
            title: 'Debit Note',
            fields: [
              { name: 'copy_lines', type: 'boolean', label: 'Copy Lines', default: true },
              { name: 'reason', type: 'char', label: 'Reason Displayed on Debit Note', default: '' },
              { name: 'date', type: 'date', label: 'Debit Note Date', required: true, default: today() },
              { name: 'journal_id', type: 'many2one', relation: 'account.journal', label: 'Use Specific Journal', default: r.journal_id ?? null, domain: (j) => (!j.company_id || j.company_id === (r?.company_id ?? 1)) && j.type === (isPurchase(r) ? 'purchase' : 'sale') },
            ],
          }),
          run: debitNote,
        },
        { label: 'Correct Credit Note', when: (r) => r.state === 'posted' && isRefund(r), run: correctCreditNote },
        { label: 'Print', when: (r) => r.state === 'posted' && isInvoice(r), run: downloadMoves },
        { label: 'Download e-invoice XML', when: (r, db) => Boolean(db && r?.state === 'posted' && ['out_invoice', 'out_refund'].includes(r.move_type) && isUaeCompany(db, r)), run: downloadPintAeXml },
        {
          label: 'Send to Flick',
          server: '/api/integrations/flick-submit',
          requires: 'flick',
          when: (r, db, user) => Boolean(
            db && user?.integrations?.flick && r?.state === 'posted'
            && ['out_invoice', 'out_refund'].includes(r.move_type)
            && isUaeCompany(db, r)
            && canSubmitToFlick(r, user?.integrations?.flick_env).ok
          ),
        },
        {
          label: 'Refresh Flick Status',
          server: '/api/integrations/flick-status',
          requires: 'flick',
          when: (r, db, user) => Boolean(
            db && user?.integrations?.flick && r?.state === 'posted'
            && ['out_invoice', 'out_refund'].includes(r.move_type)
            && isUaeCompany(db, r)
            && canRefreshFlick(r, user?.integrations?.flick_env).ok
          ),
        },
        { label: 'Download ETA JSON', when: (r, db) => Boolean(db && r?.state === 'posted' && ['out_invoice', 'out_refund'].includes(r.move_type) && isEgyptCompany(db, r)), run: downloadEtaJson },
        {
          label: 'Send to ETA',
          server: '/api/integrations/eta-submit',
          requires: 'eta',
          when: (r, db, user) => Boolean(
            db && user?.integrations?.eta && r?.state === 'posted'
            && ['out_invoice', 'out_refund'].includes(r.move_type)
            && isEgyptCompany(db, r)
            && canSubmitToEta(r, user?.integrations?.eta_env).ok
          ),
        },
        {
          label: 'Refresh ETA Status',
          server: '/api/integrations/eta-status',
          requires: 'eta',
          when: (r, db, user) => Boolean(
            db && user?.integrations?.eta && r?.state === 'posted'
            && ['out_invoice', 'out_refund'].includes(r.move_type)
            && isEgyptCompany(db, r)
            && canRefreshEta(r, user?.integrations?.eta_env).ok
          ),
        },
        {
          label: 'Record ETA Acceptance',
          when: (r, db) => Boolean(db && r?.state === 'posted' && ['out_invoice', 'out_refund'].includes(r.move_type) && isEgyptCompany(db, r) && r.eta_state !== 'submitting'),
          wizard: (db, r) => ({ title: 'Record ETA Acceptance', fields: [{ name: 'eta_uuid', type: 'char', label: 'ETA UUID', default: r.eta_uuid ?? '' }] }),
          run: recordEtaAcceptance,
        },
        {
          label: 'Preview',
          name: 'preview_invoice',
          when: (r) => ['out_invoice', 'out_refund'].includes(r?.move_type),
          run: (db, r) => previewInvoice(db, r),
        },
        {
          label: 'Reset to Draft',
          when: (r, db) => canResetMove(r, db),
          run: (db, r) => resetMove(db, r),
        },
        { label: 'Lock', when: canLockEntry, run: (db, r) => ({ db: secureEntries(db, { throughMoveId: r.id }) }) },
        { label: 'Mark as reviewed', when: (r) => Boolean(r?.to_check), run: (db, r) => ({ db: markAsReviewed(db, r.id) }) },
        { label: 'Cancel Entry', when: (r) => r.move_type === 'entry' && r.state === 'draft' && Boolean(r.id) && !r.inalterable_hash, run: cancelMove },
        { label: 'Cancel', when: (r) => r.state === 'draft' && !r.inalterable_hash, visible: (r) => isInvoice(r), run: cancelMove },
      ],
      ribbon: (r, db) => (r.state === 'cancel' ? 'Cancelled' : ({ paid: 'Paid', partial: 'Partial', in_payment: 'In Payment' })[paymentState(r, db)] ?? null),
      subtitle: (r, db) => moveDocumentBaseTitle(r, db),
      title: 'name',
      // Evaluated for the record on screen only: it scans the partner's receivables or vendor bill duplicates.
      banner: (r, db) => suggestBillAutopost(db, r) ? 'Automatically post future digitized bills from this vendor?' : null,
      warning: (r, db) => {
        const base = r.move_type === 'out_invoice'
          ? ((!r.state || r.state === 'draft') ? creditWarning(db, r.partner_id, total(r, db), r) : '')
          : ['in_invoice', 'in_refund'].includes(r.move_type)
            ? duplicateBillWarning(db, r)
            : unbalancedEntryWarning(db, r);
        const saleWarnings = r.move_type === 'out_invoice' ? saleCustomerWarnings(db, r).map((w) => w.message) : [];
        return [base, quickEditWarning(db, r), ...saleWarnings].filter(Boolean).join(' · ') || '';
      },
      warnings: (r, db) => (r.move_type === 'in_invoice' ? vendorWarnings(db, r) : []),
      groups: (r) => (isInvoice(r)
        ? [
          [{ field: 'partner_id', label: isPurchase(r) ? 'Vendor' : 'Customer' }, ...(isPurchase(r) ? ['purchase_id', { field: 'ref', label: 'Bill Reference' }] : []), 'quick_edit_total_amount'],
          [
            { field: 'invoice_date', label: isPurchase(r) ? 'Bill Date' : 'Invoice Date' },
            'taxable_supply_date',
            { label: 'Due Date', fields: ['invoice_date_due', 'invoice_payment_term_id'], join: 'or' },
            'journal_id',
            { fields: ['currency_id', 'invoice_currency_rate'], inline: true },
          ],
        ]
        : [
          ['ref'],
          ['date', 'journal_id'],
        ]),
      tabs: (r, db) => (isInvoice(r)
        ? [
          { label: 'Invoice Lines', fields: ['invoice_line_ids'], aside: ['narration'] },
          { label: 'Journal Items', fields: ['line_ids'], readonly: true },
          { label: 'Payments', fields: ['payments'], readonly: true, widget: 'appliedPayments' },
          {
            label: 'Other Info',
            groups: [
              {
                title: 'Invoice',
                fields: [
                  ...(isPurchase(r) ? ['permit_no'] : [{ field: 'ref', label: 'Customer Reference' }]),
                  'partner_bank_id',
                  'payment_reference',
                  ...(r?.move_type === 'out_refund' ? ['pint_ae_credit_reason'] : []),
                  'pint_ae_uuid',
                  'eta_state',
                  'eta_uuid',
                  'eta_long_id',
                  'eta_submission_uuid',
                  'eta_env',
                  'eta_error',
                  'flick_state',
                  'flick_document_id',
                  'flick_exchange_status',
                  'flick_reporting_status',
                  'flick_message_id',
                  'flick_env',
                  'flick_error',
                  ...(['out_invoice', 'out_refund'].includes(r?.move_type) ? ['delivery_date', 'qr_code_method', ...(db && read(db, 'res.company', r.company_id ?? 1)?.sign_invoice ? ['signing_user'] : [])] : []),
                  ...(r?.move_type === 'in_invoice' && r?.vendor_bill_source_file ? ['vendor_bill_source_file'] : []),
                  ...(isInvoice(r) && r?.invoice_pdf_report_file ? ['invoice_pdf_report_file'] : []),
                ],
              },
              {
                title: 'Accounting',
                fields: [
                  'incoterm_id',
                  'incoterm_location',
                  'fiscal_position_id',
                  'auto_post',
                  'auto_post_until',
                  'invoice_origin',
                  'intercompany_move_id',
                  'auto_reverse',
                  'reverse_date',
                  'reverse_journal_id',
                  'invoice_cash_rounding_id',
                  'payment_date',
                  'should_be_paid',
                  'inalterable_hash',
                  'secure_sequence_number',
                ],
              },
            ],
          },
        ]
        : [
          { label: 'Journal Items', fields: ['line_ids'] },
          {
            label: 'Other Info',
            groups: [
              [
                'auto_post',
                ...(['monthly', 'quarterly', 'yearly'].includes(r?.auto_post) ? [{ field: 'auto_post_until', label: 'Auto-post until' }] : []),
                ...(r?.reversed_entry_id ? ['reversed_entry_id'] : []),
                'auto_reverse',
                ...(r?.auto_reverse ? ['reverse_date', 'reverse_journal_id'] : []),
                'fiscal_position_id',
                'currency_id',
                'to_check',
              ],
              ['narration'],
            ],
          },
        ]),
      footer: (r, db) => {
        if (!isInvoice(r)) return [];
        const whTotal = db ? moveWithholdingTotal(r, db) : 0;
        const whDeducted = db ? moveWithholdingDeducted(r, db) : 0;
        if (!(whTotal > 0 || whDeducted > 0)) return ['amount_untaxed', 'amount_tax', 'amount_total', 'amount_residual'];
        return [
          'amount_untaxed',
          'amount_tax',
          'amount_total',
          'withholding_total_amount_currency',
          'withholding_deducted_amount_currency',
          'withholding_residual_amount_currency',
          'amount_residual',
        ];
      },
      // The outstanding-credits widget lists unapplied payments and open credit notes and applies a chosen one.
      outstandingCredits: {
        title: 'Outstanding Credits',
        applyLabel: 'Add',
        fields: [
          { name: 'name', label: 'Payment' },
          { name: 'date', label: 'Paid on' },
          { name: 'unapplied', label: 'Available Credit', money: true },
        ],
        list: (db, r) => outstandingCredits(db, r),
        apply: (db, r, creditId) => {
          if (typeof creditId === 'string' && creditId.startsWith('move:')) {
            const noteId = Number(creditId.slice(5));
            const note = read(db, 'account.move', noteId);
            const appDate = [today(), r.invoice_date, note?.invoice_date].filter(Boolean).sort().at(-1);
            return { db: applyCreditNote(db, noteId, r.id, appDate) };
          }
          return { db: applyPaymentCredit(db, creditId, r.id, today()) };
        },
      },
      // The payments tab lists each active applied payment with an Unreconcile action that removes only that matching.
      appliedPayments: {
        title: 'Applied Payments',
        unreconcileLabel: 'Unreconcile',
        fields: [
          { name: 'name', label: 'Payment' },
          { name: 'date', label: 'Paid on' },
          { name: 'amount', label: 'Amount', money: true },
        ],
        list: (db, r) => appliedPayments(db, r),
        canUnreconcile: (db, r, row) => canUnreconcilePaymentRow(db, r, row),
        unreconcile: (db, r, row) => ({
          db: unreconcileInvoicePayment(db, r.id, row.move_id, {
            lineIndex: row.line_index,
            rowId: typeof row.row_id === 'number' ? row.row_id : (typeof row.id === 'number' ? row.id : null),
          }),
        }),
      },
      chatter: true,
    },
  },
};

export const INCOTERMS_2020 = [
  ['EXW', 'Ex Works'],
  ['FCA', 'Free Carrier'],
  ['FAS', 'Free Alongside Ship'],
  ['FOB', 'Free On Board'],
  ['CFR', 'Cost and Freight'],
  ['CIF', 'Cost, Insurance and Freight'],
  ['CPT', 'Carriage Paid To'],
  ['CIP', 'Carriage and Insurance Paid To'],
  ['DAP', 'Delivered at Place'],
  ['DPU', 'Delivered at Place Unloaded'],
  ['DDP', 'Delivered Duty Paid'],
];

/** Check compatibility of companies within a tax unit (same country, each has currency, same currency). */
export function taxUnitCompatibilityError(db, unit) {
  const companies = Array.isArray(unit?.company_ids) ? unit.company_ids : [];
  const companyRecords = companies.map((id) => read(db, 'res.company', id));
  if (companyRecords.some((c) => !c)) return null;
  const mainCompany = read(db, 'res.company', unit.main_company_id);
  const normCountry = (v) => String(v ?? '').trim().toLowerCase();
  const countryIdentity = (record) => {
    const id = record?.country_id != null ? countryIdFor(db, record.country_id) : countryIdFor(db, record?.country);
    if (id != null) return `id:${id}`;
    const text = normCountry(record?.country);
    return text ? `text:${text}` : null;
  };
  const unitCountry = countryIdentity(unit) || countryIdentity(mainCompany);
  const companyCountries = companyRecords.map((company) => countryIdentity(company));
  if (unitCountry && companyCountries.some(Boolean)) {
    if (companyCountries.some((c) => !c)) {
      return 'Set a country on every company in the tax unit';
    }
    if (companyCountries.some((c) => c !== unitCountry)) {
      return 'All companies in a tax unit must have the same country';
    }
  }
  const currencyRecords = companies.map((id) => findCompanyCurrencyRecord(db, id));
  if (currencyRecords.some((c) => !c?.id)) {
    return 'Set a currency on every company in the tax unit';
  }
  if (new Set(currencyRecords.map((c) => c.id)).size > 1) {
    return 'All companies in a tax unit must use the same currency';
  }
  return null;
}

function normalizeTaxUnitCountryVals(db, vals, before = null) {
  if (!vals || typeof vals !== 'object' || !db) return vals;
  const next = { ...vals };
  if ('country_id' in next) {
    const countryRec = next.country_id ? read(db, 'res.country', next.country_id) : null;
    if (countryRec || !next.country_id) {
      next.country = countryRec?.name ?? '';
    }
  } else if ('country' in next) {
    const cid = countryIdFor(db, next.country);
    if (cid != null) next.country_id = cid;
    else if (before?.country_id != null || !next.country) next.country_id = null;
  }
  return next;
}

Object.assign(accountingModels, {
  'account.incoterm': {
    label: 'Incoterms',
    fields: {
      name: {
        type: 'char',
        label: 'Name',
        required: true,
        help: 'Incoterms are series of sales terms. They are used to divide transaction costs and responsibilities between buyer and seller and reflect state-of-the-art transportation practices.',
      },
      code: { type: 'char', label: 'Code', required: true, help: 'Incoterm Standard Code' },
      active: { type: 'boolean', label: 'Active', help: 'By unchecking the active field, you may hide an INCOTERM you will not use.' },
      display_name: { type: 'char', label: 'Display Name', compute: (r) => (r.code && r.name ? `${r.code} - ${r.name}` : r.code || r.name || '') },
    },
    defaults: () => ({ active: true }),
    views: ['list'],
    list: ['code', 'name'],
    searchFields: ['code', 'name'],
    form: {
      title: 'name',
      hideTitle: true,
      groups: [['name', 'code']],
    },
  },

  'account.tax.unit': {
    label: 'Tax Units',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      country: { type: 'char', label: 'Country', hidden: true },
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country' },
      legacy_country: {
        type: 'char',
        label: 'Legacy Country',
        readonly: true,
        compute: (r) => r.country ?? '',
        hideWhen: (r) => Boolean(r.country_id) || !String(r.country ?? '').trim(),
      },
      vat: { type: 'char', label: 'Tax ID' },
      company_ids: { type: 'many2many', relation: 'res.company', label: 'Companies', required: true },
      main_company_id: { type: 'many2one', relation: 'res.company', label: 'Main Company', required: true },
      member_return_type_ids: {
        type: 'one2many',
        label: 'Member Return Types',
        fields: {
          company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
          type_id: { type: 'many2one', relation: 'account.return.type', label: 'Return Type', required: true },
        },
        newLine: () => ({ company_id: null, type_id: null }),
      },
    },
    defaults: () => ({ company_ids: [], member_return_type_ids: [] }),
    prepareCreate: (db, vals) => ({ db, vals: normalizeTaxUnitCountryVals(db, vals) }),
    prepareWrite: (db, vals, before) => ({ db, vals: normalizeTaxUnitCountryVals(db, vals, before) }),
    guard: (db, before, after) => {
      const countryError = countryReferenceError(db, after);
      if (countryError) return countryError;
      const companies = Array.isArray(after.company_ids) ? after.company_ids : [];
      const unitReturns = (db.records['account.return'] ?? []).filter((ret) => ret.tax_unit_id === (after.id ?? before?.id));
      const submittedReturns = unitReturns.filter((ret) => ['submitted', 'paid'].includes(ret.state));
      if (before && submittedReturns.length) {
        if (JSON.stringify([...new Set(before.company_ids ?? [])].sort()) !== JSON.stringify([...new Set(companies)].sort())) return 'Cannot change companies of a tax unit with submitted returns';
        if (before.main_company_id !== after.main_company_id) return 'Cannot change main company of a tax unit with submitted returns';
        if (JSON.stringify(before.member_return_type_ids ?? []) !== JSON.stringify(after.member_return_type_ids ?? [])) return 'Cannot change member return types of a tax unit with submitted returns';
      }
      if (new Set(companies).size < 2) return 'A tax unit must contain at least 2 companies';
      if (!after.main_company_id || !companies.includes(after.main_company_id)) return 'The main company must be one of the tax unit companies';
      if (companies.some((id) => !read(db, 'res.company', id))) return 'Select existing companies';
      const compatErr = taxUnitCompatibilityError(db, after);
      if (compatErr) return compatErr;
      const mainTypes = unitReturns.map((ret) => read(db, 'account.return.type', ret.type_id)).filter(Boolean);
      const { error } = taxUnitMemberTypeValidation(db, after, mainTypes);
      if (error) return error;
      return null;
    },
    list: ['name', 'country', 'vat', 'main_company_id'],
    form: {
      title: 'name',
      groups: [['name', 'country_id', 'legacy_country', 'vat'], ['main_company_id', 'company_ids']],
      tabs: [{ label: 'Member Return Types', fields: ['member_return_type_ids'] }],
    },
  },

  'account.account.tag': {
    label: 'Account Tags',
    guard: (db, before, after) => {
      const countryError = countryReferenceError(db, after);
      if (countryError) return countryError;
      const keyChanged = !before
        || before.name !== after.name
        || before.applicability !== after.applicability
        || (before.country_id ?? null) !== (after.country_id ?? null);
      const duplicate = keyChanged && Boolean(after.country_id) && (db.records['account.account.tag'] ?? []).some((r) =>
        r.id !== after.id
        && r.name === after.name
        && r.applicability === after.applicability
        && Boolean(r.country_id)
        && r.country_id === after.country_id,
      );
      if (duplicate) return 'A tag with the same name and applicability already exists in this country.';
      // A report grid key classifies posted items in every company's return: it is fixed once set, and only ever names the tag itself.
      if (before?.grid_key && (after.grid_key ?? null) !== before.grid_key) return 'The report grid of a tax tag cannot be changed';
      if (after.grid_key && !before?.grid_key && after.grid_key !== after.name) return 'A report grid must match the tag name when it is set';
      if (!before || before.applicability === after.applicability) return null;
      const inAccounts = (db.records['account.account'] ?? []).some((r) => (r.tag_ids ?? []).includes(after.id));
      const inTaxes = (db.records['account.tax'] ?? []).some((r) =>
        [...(r.invoice_repartition_line_ids ?? []), ...(r.refund_repartition_line_ids ?? [])].some((l) => (l.tag_ids ?? []).includes(after.id)),
      );
      return inAccounts || inTaxes ? 'A tag in use cannot change applicability' : null;
    },
    fields: {
      name: { type: 'char', label: 'Tag Name', required: true },
      applicability: {
        type: 'selection',
        label: 'Applicability',
        required: true,
        options: [
          ['accounts', 'Accounts'],
          ['taxes', 'Taxes'],
          ['products', 'Products'],
        ],
      },
      color: { type: 'integer', label: 'Color' },
      grid_key: { type: 'char', label: 'Report Grid', readonly: true, hidden: true, help: 'Stable tax report grid this tag feeds, set by the fiscal localization package.' },
      cash_flow_activity: { type: 'selection', label: 'Cash Flow Activity', options: [['operating', 'Operating'], ['investing', 'Investing'], ['financing', 'Financing']] },
      active: { type: 'boolean', label: 'Active', help: 'Set active to false to hide the Account Tag without removing it.' },
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country', help: 'Country for which this tag is available, when applied on taxes.' },
      balance_negate: { type: 'boolean', label: 'Negate Balance' },
    },
    defaults: () => ({ applicability: 'accounts', active: true, balance_negate: false, color: 0 }),
    views: ['list'],
    filters: [
      [
        { id: 'archived', label: 'Archived', includeArchived: true, fn: (r) => r.active === false },
      ],
    ],
    list: ['name', 'applicability', 'country_id', 'color'],
    searchFields: ['name'],
    form: {
      title: 'name',
      hideTitle: true,
      groups: (r) => [
        ['name', 'applicability', ...(r?.applicability === 'taxes' ? ['country_id'] : [])],
        ['cash_flow_activity'],
      ],
    },
  },

  'account.asset.model': {
    label: 'Depreciation Models',
    guard: (db, before, after, ctx) => {
      if (!after.company_id) return 'Company is required';
      if (after.ledger_group_id || after.ledger_journal_id) {
        const group = read(db, 'account.journal.group', after.ledger_group_id);
        const journal = read(db, 'account.journal', after.ledger_journal_id);
        if (!group || (group.company_id && group.company_id !== after.company_id) || !journal || journal.active === false || journal.type !== 'general' || (journal.company_id && journal.company_id !== after.company_id) || journal.journal_group_id !== group.id) return 'Select a ledger group and journal for the model company';
      }
      for (const account of db.records['account.account'] ?? []) {
        if (!(account.ledger_depreciation_model_ids ?? []).includes(after.id)) continue;
        if (!after.ledger_group_id || !after.ledger_journal_id || !(accountCompanyIds(account).length ? accountInCompany(account, after.company_id, { allowShared: false }) : after.company_id === 1)) return 'Invalid ledger depreciation model';
        if ((account.ledger_depreciation_model_ids ?? []).some((id) => id !== after.id && read(db, 'account.asset.model', id)?.ledger_group_id === after.ledger_group_id)) return 'Only one depreciation model per ledger group is allowed';
      }
      if (before && before.company_id !== after.company_id && after.company_id
        && (db.records['account.account'] ?? []).some((a) => a.asset_model_id === after.id && !(accountCompanyIds(a).length ? accountInCompany(a, after.company_id, { allowShared: false }) : after.company_id === 1))) {
        return 'Asset model must belong to the account company';
      }
      if (before && before.company_id !== after.company_id && after.company_id
        && (db.records['account.asset'] ?? []).some((a) => a.model_id === after.id && (a.company_id ?? 1) !== after.company_id)) {
        return 'Depreciation model must belong to the asset company';
      }
      if ((!after.account_depreciation_id || !after.account_depreciation_expense_id)
        && (db.records['account.account'] ?? []).some((a) => a.asset_model_id === after.id && a.create_asset === 'validate')) {
        return 'Validated asset creation needs a depreciation model with depreciation accounts';
      }
      if (after.method === 'linear' && after.method_mode === 'rate' && !(Number(after.method_rate) > 0 && Number(after.method_rate) <= 1)) {
        return 'Rate must be greater than zero and at most one';
      }
      if (after.method !== 'no_depreciation' && (!Number.isFinite(Number(after.method_number)) || Number(after.method_number) <= 0)) {
        return 'The duration must be positive';
      }
      return assetAccountGuard(db, before, after, ctx);
    },
    fields: {
      name: { type: 'char', label: 'Model Name', required: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      ledger_group_id: { type: 'many2one', relation: 'account.journal.group', label: 'Multi-Ledgers' },
      ledger_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Ledger Journal', domain: (j, r) => j.type === 'general' && j.journal_group_id === r?.ledger_group_id && (!j.company_id || j.company_id === r?.company_id) },
      method: {
        type: 'selection',
        label: 'Depreciation Method',
        required: true,
        options: [
          ['linear', 'Linear'],
          ['degressive', 'Degressive'],
          ['degressive_then_linear', 'Degressive Then Linear'],
          ['no_depreciation', 'No Depreciation'],
        ],
      },
      method_number: { type: 'float', label: 'Number of Depreciations', required: true },
      method_period: {
        type: 'selection',
        label: 'Period Length',
        required: true,
        options: [
          ['1', 'Monthly'],
          ['12', 'Yearly'],
        ],
      },
      method_progress_factor: { type: 'float', label: 'Degressive Factor' },
      method_mode: { type: 'selection', label: 'Based On', options: [['duration', 'Duration'], ['rate', 'Rate']] },
      method_rate: { type: 'float', label: 'Rate', widget: 'percentage' },
      prorata_computation_type: { type: 'selection', label: 'Computation', options: [['none', 'No Prorata'], ['constant_periods', 'Constant Periods'], ['daily_computation', 'Based on days per period']] },
      prorata_date: { type: 'date', label: 'Prorata Date' },
      prorata: { type: 'boolean', label: 'Prorata Temporis' },
      account_asset_id: { type: 'many2one', relation: 'account.account', label: 'Asset Account' },
      account_depreciation_id: { type: 'many2one', relation: 'account.account', label: 'Depreciation Account' },
      account_depreciation_expense_id: { type: 'many2one', relation: 'account.account', label: 'Depreciation Expense Account' },
      account_expense_id: { type: 'many2one', relation: 'account.account', label: 'Legacy Expense Account', readonly: true, compute: (r) => r.account_depreciation_expense_id ?? null },
      journal_id: { type: 'many2one', relation: 'account.journal', label: 'Journal' },
      analytic_distribution: { type: 'distribution', label: 'Analytic Distribution' },
      notes: { type: 'html', label: 'Notes' },
    },
    createDefaults: (db) => ({
      company_id: currentCompany(db),
    }),
    defaults: () => ({
      method: 'linear',
      method_mode: 'duration',
      method_number: 5,
      method_rate: 0.2,
      method_period: '12',
      method_progress_factor: 0.3,
      prorata: false,
    }),
    onchange: (r, key) => syncMethodRateAndDuration(r, key),
    list: ['name', 'method', 'method_number', 'method_period', 'account_asset_id', 'account_depreciation_id', 'account_depreciation_expense_id'],
    form: {
      title: 'name',
      groups: [
        ['name', 'company_id', 'journal_id', 'ledger_group_id', 'ledger_journal_id', 'account_asset_id', 'account_depreciation_id', 'account_depreciation_expense_id'],
        ['method', 'method_mode', 'method_rate', 'method_number', 'method_period', 'method_progress_factor', 'prorata_computation_type', 'prorata_date', 'analytic_distribution'],
      ],
      tabs: [
        { label: 'Notes', fields: ['notes'] },
      ],
    },
  },

  'account.secure.entries.wizard': {
    label: 'Secure Entries',
    fields: {
      company: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      hash_date: { type: 'date', label: 'Hash All Entries', placeholder: 'Not hashed', required: true },
      max_hash_date: { type: 'date', label: 'Max Hash Date', readonly: true },
      warnings: { type: 'text', label: 'Warnings', readonly: true },
      entries_count: { type: 'integer', label: 'Number of Entries to Secure', readonly: true },
      move_to_hash_ids: { type: 'many2many', relation: 'account.move', label: 'Entries to Secure', readonly: true },
      unreconciled_bank_statement_line_ids: { type: 'many2many', relation: 'account.bank.statement.line', label: 'Unreconciled Bank Transactions', readonly: true, openDirect: true },
      not_hashable_unlocked_move_ids: { type: 'many2many', relation: 'account.move', label: 'Draft Entries', readonly: true, openDirect: true },
      chains_to_hash_with_gaps: { type: 'char', label: 'Chains with Gaps', readonly: true },
    },
    onchange: (r, key, db) => {
      if (['hash_date', 'company'].includes(key)) {
        const analysis = analyzeJournalChains(db, { companyId: r.company, hashDate: r.hash_date });
        return {
          warnings: analysis.warnings,
          entries_count: analysis.entries_count,
          move_to_hash_ids: analysis.move_to_hash_ids,
          unreconciled_bank_statement_line_ids: analysis.unreconciled_bank_statement_line_ids,
          not_hashable_unlocked_move_ids: analysis.not_hashable_unlocked_move_ids,
          chains_to_hash_with_gaps: analysis.chains_to_hash_with_gaps,
          max_hash_date: analysis.max_hash_date,
        };
      }
      return {};
    },
    createDefaults: (db, vals) => {
      const analysis = analyzeJournalChains(db, { companyId: vals?.company, hashDate: vals?.hash_date });
      return {
        company: vals?.company ?? analysis.company,
        hash_date: vals?.hash_date ?? analysis.hash_date,
        max_hash_date: analysis.max_hash_date,
        warnings: analysis.warnings,
        entries_count: analysis.entries_count,
        move_to_hash_ids: analysis.move_to_hash_ids,
        unreconciled_bank_statement_line_ids: analysis.unreconciled_bank_statement_line_ids,
        not_hashable_unlocked_move_ids: analysis.not_hashable_unlocked_move_ids,
        chains_to_hash_with_gaps: analysis.chains_to_hash_with_gaps,
      };
    },
    defaults: () => ({ move_to_hash_ids: [], unreconciled_bank_statement_line_ids: [], not_hashable_unlocked_move_ids: [] }),
    list: ['company', 'hash_date', 'max_hash_date', 'chains_to_hash_with_gaps'],
    form: {
      title: 'hash_date',
      hideTitle: true,
      warnings: (r, db) => (r.hash_date ? analyzeJournalChains(db, { companyId: r.company, hashDate: r.hash_date }).warning_items : []),
      buttons: [
        {
          label: 'Secure Entries',
          primary: true,
          when: (r, db) => !r.hash_date || !analyzeJournalChains(db, { companyId: r.company, hashDate: r.hash_date }).not_hashable_unlocked_move_ids?.length,
          run: (db, r) => {
            if (!r.hash_date) {
              throw new Error('Set a date. The moves will be secured up to including this date.');
            }
            const analysis = analyzeJournalChains(db, { companyId: r.company, hashDate: r.hash_date });
            if (analysis.not_hashable_unlocked_move_ids?.length) {
              const hasDateDraft = analysis.not_hashable_unlocked_move_ids.some((id) => {
                const m = read(db, 'account.move', id);
                return moveDate(m) <= r.hash_date;
              });
              throw new Error(
                hasDateDraft
                  ? 'Cannot secure entries while draft entries exist on or before the secured date'
                  : 'Cannot secure entries while numbered draft entries precede entries to be secured',
              );
            }
            const count = analysis.entries_count;
            const securedDb = secureEntries(db, {
              companyId: r.company,
              hashDate: r.hash_date,
              moveIds: analysis.move_to_hash_ids,
            });
            return { db: securedDb, ...(count ? { go: '#/accounting/entries' } : { message: t('No entries were secured; the hard lock date was not changed.') }) };
          },
        },
        { label: 'Cancel', run: (db) => ({ db, go: '#/accounting/entries' }) },
      ],
      groups: [
        [
          'company',
          { label: 'Secure entries up to', fields: ['hash_date'], suffix: 'inclusive, to make them immutable', inline: true },
          'max_hash_date',
          'entries_count',
        ],
        ['chains_to_hash_with_gaps', 'warnings'],
      ],
      tabs: [
        { label: 'Entries to Secure', fields: ['move_to_hash_ids'] },
        { label: 'Draft Entries', fields: ['not_hashable_unlocked_move_ids'] },
        { label: 'Unreconciled Bank Transactions', fields: ['unreconciled_bank_statement_line_ids'] },
      ],
    },
  },
});
