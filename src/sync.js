import { INVENTORY_FEATURE_KEYS, resolveInventoryFeaturePatch } from './models/inventory-features.js';
import { countedLocationsInDiff, locationStampedByCount } from './models/inventory-schedule.js';
import { validSignatureImage } from './models/signatureImage.js';
import { canSeeCost } from './access.js';
import { keepStoredCosts, withoutLineCosts } from './models/saleMargin.js';
import { assetHasSourceMove } from './models/assetLedger.js';
import { enableDeliveredInterimReconciliation } from './models/angloSaxonAccounts.js';
import { returnSourceLayers } from './models/valuation.js';
import { forgedDeliveryError, verifySyncedValuation } from './syncStockValuation.js';
// @ts-check
import { distributionKeyAccounts, projectPlanId, projectPlanSettingError } from './analytic_distribution.js';
// Record-level diff between two db snapshots, applied server-side so concurrent edits
// to different records don't overwrite each other.
import { models } from './registry.js';
import { formatTrackingChange, postTracking, read, referenceTo, validate, SHARED_MODELS } from './orm.js';
import { itemCurrencyId } from './models/glReconcile.js';
import { cleanCustomField, installCustomFields } from './models/studio.js';
import { cleanFavorites, cleanMessage, cleanRecord, cleanValue } from './validate.js';
import { propagateShippingPolicy, scopeNestedCompanyArrays, setCompanies, visibleTo } from './models/company.js';
import { authorityDeleteRules, authorityRules } from './models/authority.js';
import { commercialPartnerId, total } from './models/common.js';
import { intercompanyBill, journalInvoiceSequence, postedInvoiceLines, recomputeAccountGroups, releaseCashBasis, residual, selfBillingSequenceName } from './models/accounting.js';
import { moveDate } from './models/finance.js';
import { isIncomeOrExpenseAccount, isReconcilableAccount, isValidAccrualAccount } from './models/ledger.js';
import { batchSequencePrefix, generateSepaFile } from './models/payments.js';
import { checkMandatoryPlans } from './models/analyticplus.js';
import { companyCurrencyRecord, isCurrencyZero, roundCurrency } from './money.js';
import { isRevaluationMovePair } from './models/closing.js';
import { isProtectedAuditMessage, messageKind, partnerAuditMeta } from './models/auditRules.js';
import { syncJournalMethodLines, unlinkJournalMethodLines } from './models/paymentmethod.js';
import { assetStepCents, partialBookingDate, partialDepreciationCents, partialLineBalances } from './models/assets.js';
import { bankStatementRewriteAllowed, ensureFollowUpLevels, freezeLegacyClosingRefs, isDocumentNumberLine, taxClosingSpec } from './models/finance.js';
import { authorizeSyncCashDifferenceLines, syncStatementLines } from './models/bankstatement.js';
import { syncLinkedPartnerBanks } from './models/resbank.js';
import { propagatePurchaseCurrency } from './models/purchaseVendor.js';
import { propagatePurchaseDeadlines, propagateSaleDeadlines } from './models/picking-corrections.js';
import { syncWarehouseResupplyRoutes } from './models/resupply.js';
import { ensureWarehouseRoutes, legacyRouteChanges } from './models/stock-rules.js';
import { legacyProductRouteChanges } from './models/product-routes.js';
import { legacyOrderpointChanges } from './models/orderpoint-route.js';
import { transitStockError } from './syncTransit.js';
import { isVerifiedGeneratedDeferralMove } from './models/deferred.js';
import {
  dropMissingStoredLinks,
  finalizeWriteProperties,
  keepOmittedPropertyValues,
  propertiesGuard,
  remapPropertyDefinitions,
  remapPropertyValues,
} from './properties.js';

const byId = (list = []) => new Map(list.map((r) => [r.id, r]));
const same = (v) => JSON.stringify(v ?? null);

function depreciationMoveMatches(seen, asset, boardLine, move) {
  if (!move || move.move_type !== 'entry' || move.state !== 'posted'
    || (move.company_id ?? 1) !== (asset.company_id ?? 1) || (move.date ?? move.invoice_date) !== boardLine.date) return false;
  const moveLines = move.line_ids ?? [];
  if (moveLines.length !== 2) return false;
  const expenseLines = moveLines.filter((entry) => entry.account_id === asset.account_depreciation_expense_id);
  const depreciationLines = moveLines.filter((entry) => entry.account_id === asset.account_depreciation_id);
  if (expenseLines.length !== 1 || depreciationLines.length !== 1) return false;
  const currency = companyCurrencyRecord(seen, asset.company_id ?? 1);
  const amount = roundCurrency(Number(boardLine.amount), currency);
  const expense = expenseLines[0];
  const depreciation = depreciationLines[0];
  if (roundCurrency(Number(expense.debit) || 0, currency) !== amount || Number(expense.credit) !== 0
    || Number(depreciation.debit) !== 0 || roundCurrency(Number(depreciation.credit) || 0, currency) !== amount) return false;
  const distribution = (value) => JSON.stringify(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return distribution(expense.analytic_distribution) === distribution(asset.analytic_distribution)
    && !depreciation.analytic_distribution;
}

function linesByDate(lines) {
  const indexed = new Map();
  for (const line of lines) {
    if (!line.date || indexed.has(line.date)) return null;
    indexed.set(line.date, line);
  }
  return indexed;
}

function generatedAssetMove(seen, original, move, changed) {
  const links = (seen.records['account.asset'] ?? []).flatMap((asset) => (asset.depreciation_ids ?? [])
    .filter((line) => line.posted && line.move_id === move.id).map((line) => ({ asset, line })));
  if (links.length !== 1) return false;
  const { asset, line } = links[0];
  if (!changed.some(([model, record]) => model === 'account.asset' && record.id === asset.id)) return false;
  const before = (original.records['account.asset'] ?? []).find((record) => record.id === asset.id);
  const isDisposal = Boolean(asset.disposal_date && !before?.disposal_date && asset.state === 'close');
  const isPausedPartialDisposal = isDisposal && before?.state === 'paused' && Boolean(before.pause_date);
  if (!before || (before.state !== 'open' && !isPausedPartialDisposal)) return false;

  const unchangedFields = new Set([
    'id', 'state', 'depreciation_ids', 'cancelled_depreciation_ids',
    'disposal_date', 'sale_value', 'sale_invoice_id', 'sale_invoice_line', 'sale_invoice_line_ids',
    'disposal_move_id', 'refund_disposal_move_id', 'recovery_adjustment_move_id',
  ]);
  const root = asset.main_variant_id ? (seen.records['account.asset'] ?? []).find((item) => item.id === asset.main_variant_id) : asset;
  const refund = (seen.records['account.move'] ?? []).find((item) => item.id === root?.refund_disposal_move_id);
  const refundDisposal = Boolean(asset.disposal_date && !before.disposal_date && asset.state === 'close' && refund?.state === 'posted' && refund.move_type === 'in_refund' && (root?.bill_id === refund.reversed_entry_id || assetHasSourceMove(root, refund.reversed_entry_id)));
  const fields = new Set([...Object.keys(before), ...Object.keys(asset)]);
  for (const field of fields) {
    if (refundDisposal && field === 'non_deductible_tax_value' && Number(asset[field] ?? 0) === 0) continue;
    if (refundDisposal && field === 'refund_move_ids' && same(asset[field]) === same([...(before[field] ?? []), refund.id])) continue;
    if (unchangedFields.has(field) || same(before[field]) === same(asset[field])) continue;
    if (field === 'asset_properties') {
      const prunedBefore = finalizeWriteProperties(seen, 'account.asset', { ...before }, before, {}, { checkTargets: true });
      if (same(prunedBefore.asset_properties) === same(asset.asset_properties)) continue;
    }
    return false;
  }
  const derivedChild = !isDisposal && !before.disposal_date && !asset.disposal_date && asset.state === 'close'
    ? (seen.records['account.asset'] ?? []).find((candidate) => candidate.origin_asset_id === (asset.main_variant_id || asset.id) && candidate.state !== 'cancel')
    : null;
  const cutoffDate = isDisposal ? asset.disposal_date : (derivedChild?.acquisition_date ?? null);
  const allowDroppedFuture = Boolean(cutoffDate);
  const beforeLines = linesByDate(before.depreciation_ids ?? []);
  const afterLines = linesByDate(asset.depreciation_ids ?? []);
  if (!beforeLines || !afterLines || (!allowDroppedFuture && beforeLines.size !== afterLines.size)) return false;
  const extraDates = [...afterLines.keys()].filter((date) => !beforeLines.has(date));
  // A paused asset's partial line is dated at its pause date (the disposal date when that is locked), others at the disposal date.
  const partialDate = isPausedPartialDisposal ? partialBookingDate(original, before, cutoffDate) : cutoffDate;
  if (extraDates.length > 1 || (extraDates.length === 1 && (!isDisposal || extraDates[0] !== partialDate))) return false;
  // A locked pause accrual moves to the disposal date; on a pending installment's date it takes that installment's place.
  const replacedLine = isPausedPartialDisposal && !extraDates.length && partialDate === cutoffDate ? beforeLines.get(partialDate) : null;
  const partialReplaces = Boolean(replacedLine && !replacedLine.posted && !replacedLine.move_id && partialDate > before.pause_date);

  const dueCutoff = isPausedPartialDisposal && before.pause_date < cutoffDate ? before.pause_date : cutoffDate;
  let linkedMoveCount = 0;
  for (const [date, previous] of beforeLines) {
    const current = afterLines.get(date);
    if (partialReplaces && date === partialDate) continue;
    if (!current) {
      if (!allowDroppedFuture || previous.posted || previous.move_id || date <= dueCutoff) return false;
      continue;
    }
    if (same(previous) === same(current)) continue;
    if (isPausedPartialDisposal || previous.posted || previous.move_id || !current.posted || !current.move_id) return false;
    const expected = { ...previous, posted: true, move_id: current.move_id };
    if (same(expected) !== same(current)) return false;
    const linkedMove = (seen.records['account.move'] ?? []).find((record) => record.id === current.move_id);
    if (!changed.some(([model, record]) => model === 'account.move' && record.id === current.move_id)
      || !depreciationMoveMatches(seen, asset, current, linkedMove)) return false;
    if (current.move_id === move.id) linkedMoveCount++;
  }
  if (extraDates.length === 1 || partialReplaces) {
    const afterDueLines = (before.depreciation_ids ?? []).map((entry) => (
      !entry.posted && !isPausedPartialDisposal && entry.date <= cutoffDate ? { ...entry, posted: true } : entry
    ));
    const dueAsset = { ...before, depreciation_ids: afterDueLines };
    const expectedPartialCents = partialDepreciationCents(dueAsset, cutoffDate, assetStepCents(seen, before));
    if (!(expectedPartialCents > 0)) return false;
    const partialLine = afterLines.get(partialDate);
    if (!partialLine?.posted || !partialLine.move_id || Math.round(Number(partialLine.amount) * 100) !== expectedPartialCents) return false;
    // The board row's running balances follow from the posted lines and the partial amount, as the local disposal writes them.
    const balances = partialLineBalances(dueAsset, expectedPartialCents);
    if (Math.round(Number(partialLine.cumulated) * 100) !== Math.round(balances.cumulated * 100)
      || Math.round(Number(partialLine.remaining) * 100) !== Math.round(balances.remaining * 100)) return false;
    const linkedMove = (seen.records['account.move'] ?? []).find((record) => record.id === partialLine.move_id);
    if (!changed.some(([model, record]) => model === 'account.move' && record.id === partialLine.move_id)
      || !depreciationMoveMatches(seen, asset, partialLine, linkedMove)) return false;
    if (partialLine.move_id === move.id) linkedMoveCount++;
  }
  if (linkedMoveCount !== 1 || !depreciationMoveMatches(seen, asset, line, move)) return false;
  const expectedState = isDisposal || (asset.depreciation_ids ?? []).every((candidate) => candidate.posted) ? 'close' : 'open';
  return asset.state === expectedState;
}

function generatedAssetCancellationReversal(seen, original, move, changed) {
  const source = (original.records['account.move'] ?? []).find((entry) => entry.id === move.reversed_entry_id);
  if (!source || source.state !== 'posted' || (move.company_id ?? 1) !== (source.company_id ?? 1)) return false;
  const links = (original.records['account.asset'] ?? []).flatMap((asset) => (asset.depreciation_ids ?? [])
    .filter((line) => line.posted && line.move_id === source.id).map((line) => ({ asset, line })));
  if (links.length !== 1) return false;
  const { asset, line } = links[0];
  const isDisposed = Boolean(asset.disposal_date || asset.disposal_move_id || asset.refund_disposal_move_id || asset.recovery_adjustment_move_id);
  const validState = !isDisposed && (asset.state === 'open' || (Boolean(asset.main_variant_id) && ['paused', 'close'].includes(asset.state)));
  if (!validState || !depreciationMoveMatches(original, asset, line, source)
    || !changed.some(([model, record]) => model === 'account.asset' && record.id === asset.id && record.state === 'cancel')) return false;
  const signature = (entry, reverse = false) => JSON.stringify([
    entry.account_id, Number(reverse ? entry.credit : entry.debit) || 0, Number(reverse ? entry.debit : entry.credit) || 0,
    Object.entries(entry.analytic_distribution ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  return same((source.line_ids ?? []).map((entry) => signature(entry, true)).sort())
    === same((move.line_ids ?? []).map((entry) => signature(entry)).sort());
}

/** Resolve both sides of a newly created revaluation pair through their explicit workflow links. */
function generatedRevaluationMoves(seen, original, changed) {
  const allMoves = byId(seen.records['account.move']);
  const originalMoves = byId(original.records['account.move']);
  const changedIds = new Set(changed.filter(([model]) => model === 'account.move').map(([, move]) => move.id));
  const checked = new Set();
  const generated = new Set();
  for (const [model, move] of changed) {
    if (model !== 'account.move' || originalMoves.has(move.id)) continue;
    const adjustment = move.revaluation_date ? move : allMoves.get(move.reversed_entry_id);
    const reversal = adjustment?.reversal_move_id ? allMoves.get(adjustment.reversal_move_id) : null;
    if (!adjustment || !reversal) continue;
    const key = `${adjustment.id}:${reversal.id}`;
    if (checked.has(key)) continue;
    checked.add(key);
    if (originalMoves.has(adjustment.id) || originalMoves.has(reversal.id)
      || !changedIds.has(adjustment.id) || !changedIds.has(reversal.id)
      || adjustment.reversal_move_id !== reversal.id || reversal.reversed_entry_id !== adjustment.id) continue;
    const reversalLinks = (seen.records['account.move'] ?? []).filter((candidate) => (
      candidate.move_type === 'entry' && candidate.state === 'posted' && candidate.reversed_entry_id === adjustment.id
    ));
    const adjustmentLinks = (seen.records['account.move'] ?? []).filter((candidate) => (
      candidate.move_type === 'entry' && candidate.revaluation_date === adjustment.revaluation_date
      && candidate.reversal_move_id === reversal.id
    ));
    if (reversalLinks.length !== 1 || reversalLinks[0].id !== reversal.id
      || adjustmentLinks.length !== 1 || adjustmentLinks[0].id !== adjustment.id) continue;
    // isRevaluationMovePair recomputes the pair from the staged snapshot without the submitted pair itself.
    if (!isRevaluationMovePair(seen, adjustment, reversal)) continue;
    generated.add(adjustment.id);
    generated.add(reversal.id);
  }
  return generated;
}

/** Only a validated closing/reopening, revaluation pair, or posted asset board line may carry the internal marker. */
function generatedCashBasisMove(seen, original, move) {
  const originId = move.cash_basis_origin_move_id;
  if (!originId || move.tax_origin_move_id !== originId) return false;
  const after = read(seen, 'account.move', originId);
  const stored = read(original, 'account.move', originId);
  const before = stored ?? (after ? { ...after, payments: [], amount_paid: 0 } : null);
  const payments = after?.payments ?? [];
  const rowIndex = payments.findIndex((payment) => payment.cash_basis_move_id === move.id && !payment.reversed);
  const row = payments[rowIndex];
  if (!before || !row || row.date !== move.date || (before.company_id ?? 1) !== (move.company_id ?? 1)) return false;
  const amount = Number(row.amount) || 0;
  const newPriorRows = payments.slice((stored?.payments ?? []).length, rowIndex).filter((payment) => !payment.reversed);
  const priorMoveIds = new Set(newPriorRows.map((payment) => payment.cash_basis_move_id).filter(Boolean));
  const priorDoc = { ...before, amount_paid: (Number(before.amount_paid) || 0) + newPriorRows.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0) };
  const originalIds = new Set((original.records['account.move'] ?? []).map((entry) => entry.id));
  const replayMoves = (seen.records['account.move'] ?? []).filter((entry) => originalIds.has(entry.id) || entry.id === originId || priorMoveIds.has(entry.id)).map((entry) => entry.id === originId ? priorDoc : entry);
  const nextMoveId = (seen.records['account.move'] ?? []).reduce((max, entry) => Math.max(max, Number(entry.id) || 0), 0);
  const replay = { ...seen, records: { ...seen.records, 'account.move': replayMoves }, seq: { ...seen.seq, 'account.move': Math.max(nextMoveId, Number(seen.seq?.['account.move']) || 0) } };
  const docTotal = total(priorDoc, replay);
  if (!(amount > 0) || !(docTotal > 0)) return false;
  try {
    const regenerated = releaseCashBasis(replay, priorDoc, amount / docTotal, row.date, { final: amount >= residual(priorDoc, replay) });
    const expected = read(regenerated.db, 'account.move', regenerated.id);
    const lines = (record) => (record?.line_ids ?? []).map(({ line_id: _lineId, id: _id, ...line }) => JSON.stringify(line)).sort();
    return Boolean(expected && expected.journal_id === move.journal_id && JSON.stringify(lines(expected)) === JSON.stringify(lines(move)));
  } catch {
    return false;
  }
}

function isTaxOriginReversal(db, move) {
  const source = read(db, 'account.move', move.reversed_entry_id);
  if (!source || source.state !== 'posted' || (source.company_id ?? 1) !== (move.company_id ?? 1)) return false;
  const origin = read(db, 'account.move', move.tax_origin_move_id);
  const legacyOrigin = source.tax_origin_move_id == null && source.cash_basis_origin_move_id === move.tax_origin_move_id
    && origin && (origin.company_id ?? 1) === (source.company_id ?? 1)
    && (origin.payments ?? []).some((payment) => payment.cash_basis_move_id === source.id);
  if (source.tax_origin_move_id !== move.tax_origin_move_id && !legacyOrigin) return false;
  const key = (line, reverse) => JSON.stringify([
    line.account_id ?? null, line.partner_id ?? null, line.tax_id ?? null, line.group_tax_id ?? null,
    Number(reverse ? (move.is_storno ? -line.debit : line.credit) : line.debit) || 0, Number(reverse ? (move.is_storno ? -line.credit : line.debit) : line.credit) || 0,
    line.currency_id ?? null, (Number(line.amount_currency) || 0) * (reverse ? -1 : 1),
    [...(line.tax_ids ?? [])].sort(), [...(line.tax_tag_ids ?? [])].sort(), line.tax_side ?? null, line.use_in_tax_closing ?? null,
    Boolean(line.tax_zero), Boolean(line.tax_base_signed), Boolean(line.tax_grid_base), Boolean(line.tax_grid_release),
    (Number(line.tax_base) || 0) * (reverse && (line.tax_base_signed || !(Number(line.debit) || Number(line.credit))) ? -1 : 1),
  ]);
  return JSON.stringify((source.line_ids ?? []).map((line) => key(line, true)).sort()) === JSON.stringify((move.line_ids ?? []).map((line) => key(line, false)).sort());
}

function generatedMoveOrigin(seen, original, move, changed, revaluationMoves) {
  if (move.move_type !== 'entry' || move.state !== 'posted') return false;
  const fiscalOrigin = move.is_closing === true && (seen.records['account.fiscal.year'] ?? []).some((year) => (
    changed.some(([model, record]) => model === 'account.fiscal.year' && record.id === year.id)
    && (year.closing_move_id === move.id || year.opening_move_id === move.id)
  ));
  return fiscalOrigin || generatedCashBasisMove(seen, original, move) || (move.inventory_closing === true && !models['account.move'].guard(seen, null, move, { originalDb: original })) || revaluationMoves.has(move.id) || generatedAssetMove(seen, original, move, changed)
    || generatedAssetCancellationReversal(seen, original, move, changed) || isVerifiedGeneratedDeferralMove(seen, original, move);
}

/** Fields the server keeps (computed and undeclared ones are dropped, so they never conflict). */
const persisted = (model, k) => k === 'active' || k === 'company_id' || Boolean(models[model]?.fields[k] && !models[model].fields[k].compute);

/** Thrown when an edit was made on top of a value someone else has changed since. */
export class ConflictError extends Error {
  conflict = true;
}

/**
 * `bases` holds, for each edited record, the values its changed fields had before the edit, so the server can
 * keep other users' changes to other fields and refuse an edit made on top of an outdated value.
 * @returns {{upserts: Record<string, object[]>, deletes: Record<string, number[]>, created: Record<string, number[]>, bases: Record<string, Record<number, object>>, messages: object[], removedMessages: string[], seq: object, settings: object}} */
export function diffDb(prev, next) {
  /** @type {Record<string, object[]>} */
  const upserts = {};
  /** @type {Record<string, number[]>} */
  const deletes = {};
  /** @type {Record<string, Record<number, object>>} */
  const bases = {};
  /** @type {Record<string, number[]>} */
  const created = {};
  for (const model of new Set([...Object.keys(prev.records), ...Object.keys(next.records)])) {
    // Untouched models keep the same array, so a save costs what changed rather than the whole database.
    if (prev.records[model] === next.records[model]) continue;
    const before = byId(prev.records[model]);
    const after = byId(next.records[model]);
    const changed = [...after.values()].filter((r) => before.get(r.id) !== r);
    const removed = [...before.keys()].filter((id) => !after.has(id));
    const added = changed.filter((r) => !before.has(r.id)).map((r) => r.id);
    if (changed.length) upserts[model] = changed;
    if (added.length) created[model] = added;
    for (const r of changed) {
      const b = before.get(r.id);
      if (!b) continue;
      // A model may pin fields an edit depends on without changing them (a purchase confirmation pins its lines).
      const pinned = models[model]?.syncPinnedFields?.(b, r) ?? [];
      // Pinned fields are compared even when neither snapshot has them, so a link added by someone else conflicts too.
      const fields = [...new Set([...Object.keys(b), ...Object.keys(r), ...pinned])].filter((k) => persisted(model, k) && (pinned.includes(k) || same(b[k]) !== same(r[k])));
      (bases[model] ??= {})[r.id] = Object.fromEntries(fields.map((k) => [k, b[k] ?? null]));
    }
    if (removed.length) deletes[model] = removed;
  }
  const prevMsg = new Set(prev.messages.map((m) => m.id));
  const nextMsg = new Set(next.messages.map((m) => m.id));
  return {
    upserts,
    deletes,
    created,
    bases,
    messages: next.messages.filter((m) => !prevMsg.has(m.id)),
    removedMessages: [...prevMsg].filter((id) => !nextMsg.has(id)),
    seq: next.seq,
    settings: prev.settings === next.settings
      ? null
      : (next.settings && typeof next.settings === 'object'
          && same(prev.settings?.analytic_project_plan_id) === same(next.settings.analytic_project_plan_id)
          && Object.hasOwn(next.settings, 'analytic_project_plan_id')
        ? Object.fromEntries(Object.entries(next.settings).filter(([k]) => k !== 'analytic_project_plan_id'))
        : next.settings),
  };
}

/**
 * The first many2one (top level or in lines) of an upserted record that points at a missing record, as an error
 * message, or null. Only values that differ from the stored record are checked, so old data never blocks an edit.
 */
function danglingLink(records, upserts, stored) {
  const ids = new Map();
  const exists = (model, id) => {
    if (!models[model]) return true;
    if (model === 'account.move.line' && typeof id === 'string') {
      return (records['account.move'] ?? []).some((move) => (move.invoice_line_ids ?? []).some((line) => line.line_id === id));
    }
    // A model listed from other records (purchase.order.line from the orders' lines) is checked against that list.
    if (!ids.has(model)) ids.set(model, new Set((typeof models[model].records === 'function' ? models[model].records({ records }) : records[model] ?? []).map((r) => r.id)));
    return ids.get(model).has(id);
  };
  const before = (model, id) => (stored[model] ?? []).find((r) => r.id === id);
  for (const [model, recs] of Object.entries(upserts)) {
    const fields = models[model]?.fields ?? {};
    for (const raw of Array.isArray(recs) ? recs : []) {
      const old = before(model, raw?.id);
      for (const [key, f] of Object.entries(fields)) {
        const value = raw?.[key];
        if (f.compute || value == null || value === '' || JSON.stringify(value) === JSON.stringify(old?.[key])) continue;
        if (f.type === 'many2one' && !exists(f.relation, value)) return `${f.label}: ${models[f.relation].label} #${value} does not exist`;
        if (f.type === 'many2many' && Array.isArray(value)) for (const id of value) {
          // account.account keeps a legacy `company_id` that was never a validated reference; its `company_ids`
          // mirror must not be rejected as a dangling link when unchanged on an existing stored record.
          if (model === 'account.account' && id === old?.company_id) continue;
          if (!(old?.[key] ?? []).includes(id) && !exists(f.relation, id)) return `${f.label}: ${models[f.relation].label} #${id} does not exist`;
        }
        if (f.type !== 'one2many' || !Array.isArray(value) || !f.fields) continue;
        // Lines have no ids: a link is unchanged only if some stored line holds the same value in the same field.
        const known = new Set((old?.[key] ?? []).flatMap((l) => Object.entries(l ?? {}).map(([k, v]) => `${k}:${v}`)));
        for (const line of value) {
          for (const [sub, sf] of Object.entries(f.fields)) {
            const v = line?.[sub];
            if (sf.type === 'many2one' && v != null && v !== '' && !known.has(`${sub}:${v}`) && !exists(sf.relation, v)) return `${f.label} › ${sf.label}: ${models[sf.relation].label} #${v} does not exist`;
            if (sf.type === 'many2many' && Array.isArray(v)) for (const id of v) if (!exists(sf.relation, id)) return `${f.label} › ${sf.label}: ${models[sf.relation].label} #${id} does not exist`;
          }
        }
      }
    }
  }
  return null;
}

export const isEmptyDiff = (d) =>
  !Object.keys(d.upserts).length && !Object.keys(d.deletes).length && !d.messages.length && !d.removedMessages.length && !d.settings;

/**
 * Rebase concurrently posted invoices onto the current explicit journal sequence counter, or — for
 * self-billing journals, which carry no counter — onto the next free number of their partner/month bucket.
 */
function rebaseConcurrentInvoiceSequence(db, diff) {
  const existingMoves = byId(db.records['account.move']);
  const posted = (diff.upserts?.['account.move'] ?? []).filter((move) => {
    if (!['out_invoice', 'out_refund', 'in_invoice', 'in_refund'].includes(move?.move_type) || move.state !== 'posted') return false;
    return existingMoves.get(move.id)?.state !== 'posted';
  });
  if (!posted.length) return diff;

  const nextDiff = {
    ...diff,
    upserts: { ...diff.upserts, 'account.move': [...(diff.upserts['account.move'] ?? [])] },
    bases: { ...diff.bases, 'account.journal': { ...(diff.bases?.['account.journal'] ?? {}) } },
    sequenceRenamed: [],
  };
  const journalUpserts = [...(diff.upserts?.['account.journal'] ?? [])];
  if (journalUpserts.length) nextDiff.upserts['account.journal'] = journalUpserts;
  const renameIncomingMove = (moveId, newName) => {
    const index = nextDiff.upserts['account.move'].findIndex((record) => record.id === moveId);
    if (index === -1) return null;
    const incoming = nextDiff.upserts['account.move'][index];
    const previousName = incoming.name;
    if (previousName === newName) return incoming;
    const updated = {
      ...incoming,
      name: newName,
      ...(Array.isArray(incoming.line_ids)
        ? { line_ids: incoming.line_ids.map((line) => (line?.name === previousName ? { ...line, name: newName } : line)) }
        : {}),
    };
    nextDiff.upserts['account.move'][index] = updated;
    nextDiff.sequenceRenamed.push(['account.move', updated.id, previousName, newName]);
    return updated;
  };
  const journalsById = byId(db.records['account.journal']);
  const groups = new Map();
  let sbDb = null;
  for (const move of posted) {
    const storedJournal = journalsById.get(move.journal_id);
    if (!storedJournal) continue;
    // A journal changed in the same change set — a new code, or the self-billing flag itself — is the journal
    // this move is numbered by: the client computed its number against the updated record, so the rebased
    // number has to use it too, or the issued number would disagree with the journal validated later.
    const journalUpdate = journalUpserts.find((record) => record.id === move.journal_id);
    const journal = journalUpdate ? { ...storedJournal, ...journalUpdate } : storedJournal;
    if (journal.is_self_billing) {
      // No journal counter backs these numbers: rescan the partner/month bucket of the merged db, so two
      // clients posting from one snapshot land on two different numbers instead of a duplicate conflict.
      if (!sbDb) {
        const partners = byId(db.records['res.partner']);
        for (const p of diff.upserts?.['res.partner'] ?? []) {
          if (p?.id == null) continue;
          partners.set(p.id, partners.has(p.id) ? { ...partners.get(p.id), ...p } : p);
        }
        const journals = byId(db.records['account.journal']);
        for (const j of journalUpserts) {
          if (j?.id == null) continue;
          journals.set(j.id, journals.has(j.id) ? { ...journals.get(j.id), ...j } : j);
        }
        sbDb = {
          ...db,
          records: {
            ...db.records,
            'account.move': [...(db.records['account.move'] ?? [])],
            'res.partner': [...partners.values()],
            'account.journal': [...journals.values()],
          },
        };
      }
      const incoming = nextDiff.upserts['account.move'].find((record) => record.id === move.id);
      if (!incoming || !incoming.partner_id || !commercialPartnerId(sbDb, incoming.partner_id)) continue;
      const staged = sbDb.records['account.move'];
      const rebased = renameIncomingMove(incoming.id, selfBillingSequenceName(sbDb, journal, incoming)) ?? incoming;
      // Later moves of this change set scan what the earlier ones already took.
      const at = staged.findIndex((m) => m.id === rebased.id);
      if (at === -1) staged.push(rebased);
      else staged[at] = rebased;
      continue;
    }
    // The explicit-counter branch keeps reading the stored journal: the base check below detects another
    // client's concurrent posting against it, so the sequence the client sent must not feed the comparison.
    if (storedJournal.is_self_billing) continue;
    const sequence = journalInvoiceSequence(storedJournal, move, db);
    if (!sequence.numberField) continue;
    const key = `${storedJournal.id}:${sequence.numberField}`;
    if (!groups.has(key)) groups.set(key, { journal: storedJournal, sequence, moves: [] });
    groups.get(key).moves.push(move);
  }

  for (const { journal, sequence, moves } of groups.values()) {
    const journalBase = nextDiff.bases['account.journal'][journal.id];
    const journalUpdate = journalUpserts.find((record) => record.id === journal.id);
    if (!journalBase || !journalUpdate || !(sequence.numberField in journalBase)) continue;
    const baseValue = journalBase[sequence.numberField];
    const currentValue = journal[sequence.numberField];
    if (same(baseValue) === same(currentValue)) continue;
    const sentValue = Number(journalUpdate[sequence.numberField]);
    const expectedValue = Number(baseValue) + moves.length;
    if (!Number.isSafeInteger(sentValue) || sentValue !== expectedValue) {
      throw new ConflictError('Journal sequence changed while this document was being posted; reload and try again');
    }
    if (moves.length !== 1) {
      throw new ConflictError('Post one invoice or refund per journal sequence update, then reload and continue');
    }

    const currentSequence = journalInvoiceSequence(journal, moves[0], db);
    renameIncomingMove(moves[0].id, currentSequence.name);
    journalUpdate[sequence.numberField] = currentSequence.nextNumber + 1;
    journalBase[sequence.numberField] = currentValue;
  }
  return nextDiff;
}

/** A new id this far out is always refused on a fresh database (kept for callers and tests). */
export const MAX_ID = 2 ** 40;
/** How far past a model's counter a client may pick a new id (queued offline creates), so one record can't burn the id space. */
export const ID_WINDOW = 1_000_000;
/**
 * Apply only the fields an edit changed onto the stored record, refusing it when one of them no longer has the value
 * the edit started from. Without a base the record is taken as sent, preserving omitted fields on locked records.
 */
function merge(model, stored, raw, base, visibleStored = stored) {
  const keyOf = (k) => models[model].fields?.[k]?.mergeKey;
  if (!base || typeof base !== 'object' || Array.isArray(base)) {
    // A create (or an edit without a base) may not bring two rows for one key of a `mergeKey` array.
    for (const k of Object.keys(raw)) if (keyOf(k)) refuseDuplicateKeys(keyOf(k), keyedRows(model, k, raw[k]), stored?.[k], `${model}.${k}`);
    // Legacy partial updates must not erase the state or content of a locked record.
    return stored && models[model].form?.lockedWhen?.(stored) ? { ...stored, ...raw } : raw;
  }
  const label = models[model].label ?? model;
  if (!stored) throw new ConflictError(`${label} #${raw.id} was deleted by someone else; reload and try again`);
  const conflict = (k) => new ConflictError(`${label} #${raw.id} was changed by someone else (${k}); your edit was not saved, reload and try again`);
  // `mergeKey` arrays (one row per company) are merged row by row: only the rows this edit changed must be unchanged.
  const stale = Object.keys(base).find((k) => !keyOf(k) && same(visibleStored[k]) !== same(base[k]));
  if (stale) throw conflict(stale);
  const out = { ...stored };
  for (const k of Object.keys(base)) {
    if (keyOf(k)) out[k] = mergeKeyedRows(keyOf(k), stored[k], visibleStored[k], keyedRows(model, k, base[k]), k in raw ? keyedRows(model, k, raw[k]) : [], () => conflict(k), `${model}.${k}`);
    else if (k in raw) out[k] = raw[k];
    else delete out[k];
  }
  return out;
}

/**
 * Rows the edit added, changed or removed (by `keyOf`) replace the stored ones; a row someone else changed meanwhile
 * conflicts. An edit with two rows for one key is refused. When older data holds two rows for one key, the first is
 * kept, as the model reads the first (vendorPurchaseCurrency), so an edit of another key cannot change its value.
 */
function mergeKeyedRows(keyOf, stored, visibleStored, base, raw, conflict, where) {
  refuseDuplicateKeys(keyOf, raw, base, where);
  const index = (rows) => {
    const out = new Map();
    for (const row of Array.isArray(rows) ? rows : []) if (!out.has(keyOf(row))) out.set(keyOf(row), row);
    return out;
  };
  const [before, after, current] = [index(base), index(raw), index(visibleStored)];
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => same(before.get(key)) !== same(after.get(key)));
  if (changed.some((key) => same(current.get(key)) !== same(before.get(key)))) throw conflict();
  const out = index(stored);
  for (const key of changed) {
    if (after.has(key)) out.set(key, after.get(key));
    else out.delete(key);
  }
  return [...out.values()];
}
/**
 * A client-sent `mergeKey` array, checked like the saved field (an array of plain rows within the row limit) before
 * it is indexed: an omitted or empty value is the explicit clear `cleanValue` allows, anything else is refused, so a
 * malformed value can never be read as "every row removed".
 */
function keyedRows(model, k, value) {
  const cleaned = cleanValue(models[model].fields[k], value, `${model}.${k}`);
  return cleaned ? value : [];
}
/** Rows by key, in one pass. */
function groupByKey(keyOf, rows) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = keyOf(row);
    if (out.has(key)) out.get(key).push(row);
    else out.set(key, [row]);
  }
  return out;
}
/** Refuses `rows` holding two rows for one key, unless those rows came unchanged from `prior` (older stored data). */
function refuseDuplicateKeys(keyOf, rows, prior, where) {
  let priorGroups;
  for (const [key, group] of groupByKey(keyOf, rows)) {
    if (group.length < 2) continue;
    priorGroups ??= groupByKey(keyOf, prior);
    if (same(group) !== same(priorGroups.get(key) ?? [])) throw new Error(`Invalid value for ${where}: only one row per company is allowed`);
  }
}
/** Models whose `name` is a legal document number from `nextName`. */
const SEQUENCED = ['account.move', 'account.payment', 'account.batch.payment', 'pos.session', 'stock.picking', 'stock.inventory.count', 'stock.picking.batch', 'hr.expense.sheet', 'stock.landed.cost'];
const SEQUENCE_NAME = /^(.*\D)(\d+)$/;
const sequencedName = (model, name) => (
  model === 'hr.expense.sheet' && !/^EXP\/\d+$/.test(name ?? '') ? null
    : model === 'stock.landed.cost' && !/^LC\/\d{4}\/\d+$/.test(name ?? '') ? null
      : SEQUENCE_NAME.exec(name ?? '')
);
// Serialized size per db snapshot, measured once and then carried forward by what each diff adds or removes.
const sizes = new WeakMap();
const json = (v) => (v === undefined ? 0 : JSON.stringify(v).length);
export const dbSize = (db) => {
  if (!sizes.has(db)) sizes.set(db, json(db));
  return sizes.get(db);
};

/** Models numbered per company: their marks are kept under `${company}:${prefix}`. */
const COMPANY_SEQUENCED = ['account.batch.payment', 'stock.landed.cost'];
const companyKey = (model, r, text) => (COMPANY_SEQUENCED.includes(model) ? `${r.company_id ?? 1}:${text}` : text);

/** Highest number ever seen per model and prefix: the stored mark, raised by the records now in `records`. */
function highWater(numbering = {}, records) {
  const out = {};
  for (const model of SEQUENCED) {
    const marks = { ...numbering[model] };
    const journalPrefixes = model === 'account.move'
      ? (records['account.journal'] ?? []).flatMap((journal) => [journal.invoice_sequence_prefix, journal.refund_sequence_prefix].filter(Boolean))
      : [];
    if (journalPrefixes.length) {
      for (const prefix of Object.keys(marks)) if (journalPrefixes.some((configured) => prefix.startsWith(configured))) delete marks[prefix];
    }
    const candidates = (records[model] ?? []).filter((record) => model !== 'account.move' || record.move_type === 'entry');
    for (const r of candidates) {
      const m = sequencedName(model, r.name);
      if (m && Number.isSafeInteger(Number(m[2]))) {
        const key = companyKey(model, r, m[1]);
        marks[key] = Math.max(marks[key] ?? 0, Number(m[2]));
      }
    }
    if (Object.keys(marks).length) out[model] = marks;
  }
  return out;
}

/**
 * Two browsers numbering from the same snapshot pick the same next number. Keep the stored record's number and give
 * an incoming record that collides with another one the next free number of its sequence.
 */
function uniqueNumbers(records, upserts = {}, stored = {}, marks = {}) {
  let out = records;
  const renamed = [];
  for (const model of SEQUENCED.filter((m) => m !== 'account.batch.payment' && Array.isArray(upserts[m]))) {
    const all = [...out[model] ?? []];
    const storedById = byId(stored[model]);
    if (model === 'account.move') {
      const newInvoices = upserts[model].filter((move) => move?.move_type !== 'entry' && move?.state === 'posted'
        && storedById.get(move.id)?.state !== 'posted');
      for (const move of newInvoices) {
        if (all.some((other) => other.id !== move.id && other.move_type !== 'entry' && other.state === 'posted'
          && (other.company_id ?? 1) === (move.company_id ?? 1) && other.name === move.name)) {
          throw new ConflictError('This invoice number is already assigned; reload and post again to use the journal sequence');
        }
      }
    }
    const list = model === 'account.move' ? all.filter((record) => record.move_type === 'entry') : all;
    const was = new Map((stored[model] ?? []).map((r) => [r.id, r.name]));
    // Only numbers this change set hands out can move; a record keeps the number it already had (unless explicitly resequenced).
    const genericUpserts = model === 'account.move'
      ? upserts[model].filter((record) => record.move_type === 'entry' && !(storedById.get(record.id)?.state === 'posted' && record.state === 'posted'))
      : upserts[model];
    const incoming = new Set(genericUpserts.map((r) => r?.id).filter((id) => was.get(id) !== list.find((x) => x.id === id)?.name));
    const owner = new Map();
    // Records keeping their number claim it first.
    for (const r of [...list.filter((r) => !incoming.has(r.id)), ...list.filter((r) => incoming.has(r.id))]) {
      const m = sequencedName(model, r.name);
      const key = companyKey(model, r, r.name);
      if (!m || !owner.has(key) || !incoming.has(r.id)) {
        if (!owner.has(key)) owner.set(key, r.id);
        continue;
      }
      const [, prefix, digits] = m;
      const top = Math.max(0, marks[model]?.[companyKey(model, r, prefix)] ?? 0, ...list.filter((x) => x.name?.startsWith(prefix) && companyKey(model, x, '') === companyKey(model, r, '')).map((x) => Number(x.name.slice(prefix.length))).filter(Number.isSafeInteger));
      const name = prefix + String(top + 1).padStart(digits.length, '0');
      const i = list.findIndex((x) => x.id === r.id);
      // Lines booked under the provisional number carry the final one.
      const renameLines = (ls) => (Array.isArray(ls) ? ls.map((l) => (isDocumentNumberLine(l, r.name) ? { ...l, name } : l)) : ls);
      list[i] = { ...r, name, ...(r.line_ids ? { line_ids: renameLines(r.line_ids) } : {}) };
      renamed.push([model, r.id, r.name, name]);
      owner.set(companyKey(model, r, name), r.id);
    }
    const numbered = new Map(list.map((record) => [record.id, record]));
    out = { ...out, [model]: model === 'account.move' ? all.map((record) => numbered.get(record.id) ?? record) : list };
  }
  return { records: out, renamed };
}

/** The valuation layers of a renumbered transfer, and their entries, quote its reference: they follow the new one. */
function renameTransferReferences(records, renamed) {
  const names = new Map(renamed.filter(([model]) => model === 'stock.picking').map(([, id, from, to]) => [id, { from, to }]));
  if (!names.size) return records;
  const entries = new Map();
  const layers = (records['stock.valuation.layer'] ?? []).map((layer) => {
    const name = names.get(layer.picking_id);
    if (!name || layer.reference !== name.from) return layer;
    if (layer.move_id) entries.set(layer.move_id, name);
    return { ...layer, reference: name.to, ...(layer.description === name.from ? { description: name.to } : {}) };
  });
  const moves = (records['account.move'] ?? []).map((move) => {
    const name = entries.get(move.id);
    return name && move.ref === name.from ? { ...move, ref: name.to } : move;
  });
  return { ...records, 'stock.valuation.layer': layers, 'account.move': moves };
}

/** Highest id in a list of records, without spreading the list into Math.max (argument limits on large models). */
export const maxId = (recs = []) => { let top = 0; for (const r of recs) if (r.id > top) top = r.id; return top; };

/** Repair corrupt or lagging counters without losing the historical high-water mark after deletions. */
export function repairSeq(db) {
  if (!db) return db;
  let changed = false;
  const seq = { ...db.seq };
  for (const [model, n] of Object.entries(seq)) {
    const top = maxId(db.records[model]);
    if (!Number.isSafeInteger(n) || n < top) { seq[model] = top; changed = true; }
  }
  return changed ? { ...db, seq } : db;
}

/** Validate original keys before remapping, and never overwrite an allocation. */
function remapDistribution(distribution, remapped) {
  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution)) return distribution;
  const result = {};
  for (const [key, share] of Object.entries(distribution)) {
    const targets = distributionKeyAccounts(key).map((id) => {
      const target = remapped['account.analytic.account']?.[id] ?? id;
      if (!Number.isSafeInteger(target) || target < 1) throw new Error('Select a valid analytic account');
      return target;
    });
    if (new Set(targets).size !== targets.length) throw new Error('Analytic distribution account remapping collision');
    const nextKey = targets.join(',');
    if (Object.hasOwn(result, nextKey)) throw new Error('Analytic distribution account remapping collision');
    result[nextKey] = share;
  }
  return result;
}

function remapTaxSnapshot(snap, to) {
  if (!snap || typeof snap !== 'object') return snap;
  const remapRepartition = (rows) => (Array.isArray(rows)
    ? rows.map((r) => (!r || typeof r !== 'object' ? r : {
      ...r,
      ...(Number.isInteger(r.account_id) ? { account_id: to('account.account', r.account_id) } : {}),
      ...(Array.isArray(r.tag_ids) ? { tag_ids: r.tag_ids.map((id) => to('account.account.tag', id)) } : {}),
    }))
    : rows);
  return {
    ...snap,
    ...(Number.isInteger(snap.tax_id) ? { tax_id: to('account.tax', snap.tax_id) } : {}),
    ...(Array.isArray(snap.invoice_repartition_line_ids) ? { invoice_repartition_line_ids: remapRepartition(snap.invoice_repartition_line_ids) } : {}),
    ...(Array.isArray(snap.refund_repartition_line_ids) ? { refund_repartition_line_ids: remapRepartition(snap.refund_repartition_line_ids) } : {}),
    ...(Array.isArray(snap.tax_breakdown) ? { tax_breakdown: snap.tax_breakdown.map((c) => remapTaxSnapshot(c, to)) } : {}),
  };
}

/** Point many2one, line and res_model/res_id references in a record at remapped ids. */
function remapRefs(model, rec, remapped, resolveParentDefs = null, recId = rec?.id) {
  const to = (relation, v) => (Number.isInteger(v) && remapped[relation]?.[v]) || v;
  const out = { ...rec };
  if (model === 'account.analytic.line' && out.plan_accounts && typeof out.plan_accounts === 'object' && !Array.isArray(out.plan_accounts)) {
    out.plan_accounts = Object.fromEntries(Object.entries(out.plan_accounts).map(([root, account]) => [/^[1-9]\d*$/.test(root) ? to('account.analytic.plan', Number(root)) : root, to('account.analytic.account', account)]));
  }
  for (const [key, f] of Object.entries(models[model]?.fields ?? {})) {
    if (!(key in out)) continue;
    if (f.type === 'properties_definition' && Array.isArray(out[key])) out[key] = remapPropertyDefinitions(out[key], remapped);
    else if (f.type === 'properties' && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key]) && resolveParentDefs) {
      out[key] = remapPropertyValues(resolveParentDefs(model, key, rec, f, recId), out[key], remapped);
    }
    else if (f.type === 'distribution' && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) out[key] = remapDistribution(out[key], remapped);
    else if (f.type === 'many2one' && f.relation) out[key] = to(f.relation, out[key]);
    else if (f.type === 'many2many' && Array.isArray(out[key])) out[key] = out[key].map((id) => to(f.relation, id));
    else if (f.type === 'one2many' && Array.isArray(out[key])) {
      out[key] = out[key].map((line) => {
        if (f.relation && !f.fields) return to(f.relation, line);
        if (!line || typeof line !== 'object') return line;
        const target = (s) => (['many2one', 'many2many'].includes(s.type) ? s.relation : s.ref);
        const subs = Object.entries(f.fields ?? {}).filter(([k, s]) => target(s) && k in line);
        const dists = Object.entries(f.fields ?? {})
          .filter(([k, s]) => s.type === 'distribution' && line[k] && typeof line[k] === 'object' && !Array.isArray(line[k]))
          .map(([k]) => [k, remapDistribution(line[k], remapped)]);
        // JSON rows (e.g. tax repartition snapshots) declare which of their keys hold record ids.
        const rows = Object.entries(f.fields ?? {}).filter(([k, s]) => s.type === 'json' && s.refs && Array.isArray(line[k]))
          .map(([k, s]) => [k, line[k].map((row) => (row && typeof row === 'object' ? { ...row, ...Object.fromEntries(Object.entries(s.refs).filter(([rk]) => rk in row)
            .map(([rk, rel]) => [rk, Array.isArray(row[rk]) ? row[rk].map((id) => to(rel, id)) : to(rel, row[rk])])) } : row))]);
        const breakdown = Array.isArray(line.tax_breakdown)
          ? { tax_breakdown: line.tax_breakdown.map((s) => remapTaxSnapshot(s, to)) }
          : null;
        return subs.length || dists.length || rows.length || breakdown ? { ...line, ...Object.fromEntries(subs.map(([k, s]) => [k, s.type === 'many2many' && Array.isArray(line[k]) ? line[k].map((id) => to(target(s), id)) : to(target(s), line[k])])), ...Object.fromEntries(rows), ...Object.fromEntries(dists), ...breakdown } : line;
      });
    }
  }
  if (Array.isArray(out.tax_breakdown)) out.tax_breakdown = out.tax_breakdown.map((s) => remapTaxSnapshot(s, to));
  if (typeof out.res_model === 'string') out.res_id = to(out.res_model, out.res_id);
  return out;
}

/**
 * The server owns record ids: a record the client marks as created, or one the store does not hold yet, gets the
 * next free id for its model, so two users creating from the same snapshot cannot overwrite each
 * other. References inside the same change set follow the new ids.
 * @returns {{ diff: object, remapped: Record<string, Record<number, number>> }}
 */
export function assignIds(db, d) {
  if (!d || typeof d !== 'object' || !d.upserts || typeof d.upserts !== 'object') return { diff: d, remapped: /** @type {Record<string, Record<number, number>>} */ ({}) };
  /** @type {Record<string, Record<number, number>>} */
  const remapped = {};
  for (const [model, recs] of Object.entries(d.upserts)) {
    if (!models[model] || !Array.isArray(recs)) continue;
    const stored = new Set((db.records[model] ?? []).map((r) => r.id));
    const flagged = new Set(Array.isArray(d.created?.[model]) ? d.created[model] : []);
    const fresh = [...new Set(recs.filter((r) => Number.isSafeInteger(r?.id) && r.id > 0 && (flagged.has(r.id) || (!stored.has(r.id) && !d.bases?.[model]?.[r.id]))).map((r) => r.id))].sort((a, b) => a - b);
    let next = db.seq?.[model] ?? 0;
    for (const id of stored) if (id > next) next = id;
    for (const id of fresh) {
      next += 1;
      if (next !== id) (remapped[model] ??= {})[id] = next;
    }
  }
  return { diff: remapDiff(d, remapped, db), remapped };
}

/** Rewrite a change set's record ids and references through `remapped` ({ model: { oldId: newId } }). */
export function remapDiff(d, remapped, dbOrResolver = null) {
  if (!d || typeof d !== 'object' || !Object.keys(remapped ?? {}).length) return d;
  const db = typeof dbOrResolver === 'function' ? null : dbOrResolver;
  const resolveParentDefs = typeof dbOrResolver === 'function'
    ? dbOrResolver
    : (childModel, _propKey, rec, propField, recId = null) => {
        const parentKey = propField.definition_record;
        const parentRel = models[childModel]?.fields?.[parentKey]?.relation;
        if (!parentRel) return null;
        const hasOwnParent = rec?.[parentKey] != null && rec[parentKey] !== false && rec[parentKey] !== '';
        const upsertChild = !hasOwnParent && recId != null
          ? (d.upserts?.[childModel] ?? []).find((u) => u && String(u.id) === String(recId))
          : null;
        const rawParentId = hasOwnParent ? rec[parentKey] : upsertChild?.[parentKey];
        let parentId = rawParentId != null && rawParentId !== false && rawParentId !== ''
          ? (remapped?.[parentRel]?.[rawParentId] ?? rawParentId)
          : null;
        if (parentId == null && recId != null && db?.records?.[childModel]) {
          const newChildId = remapped?.[childModel]?.[recId] ?? Number(recId);
          const storedChild = db.records[childModel].find((r) => r.id === newChildId);
          if (storedChild?.[parentKey] != null && storedChild[parentKey] !== false && storedChild[parentKey] !== '') {
            parentId = storedChild[parentKey];
          }
        }
        if (parentId == null) return null;
        const parentRec = (d.upserts?.[parentRel] ?? []).find((p) => p && (remapped?.[parentRel]?.[p.id] ?? p.id) === parentId)
          ?? (db?.records?.[parentRel] ?? []).find((p) => p.id === parentId);
        return Array.isArray(parentRec?.[propField.definition_record_field]) ? parentRec[propField.definition_record_field] : null;
      };
  const upserts = Object.fromEntries(Object.entries(d.upserts ?? {}).map(([model, recs]) => [model, !Array.isArray(recs) ? recs
    : recs.map((r) => (r && typeof r === 'object' ? remapRefs(model, { ...r, id: remapped[model]?.[r.id] ?? r.id }, remapped, resolveParentDefs, r.id) : r))]));
  const deletes = Object.fromEntries(Object.entries(d.deletes ?? {}).map(([model, ids]) => [model,
    Array.isArray(ids) ? ids.map((id) => remapped[model]?.[id] ?? id) : ids]));
  const messages = Array.isArray(d.messages)
    ? d.messages.map((m) => (m ? { ...m, res_id: remapped[m.model]?.[m.res_id] ?? m.res_id, ...(m.source_model ? { source_id: remapped[m.source_model]?.[m.source_id] ?? m.source_id } : {}) } : m)) : d.messages;
  const created = Object.fromEntries(Object.entries(d.created ?? {}).map(([model, ids]) => [model,
    Array.isArray(ids) ? ids.map((id) => remapped[model]?.[id] ?? id) : ids]));
  const company = (id) => remapped['res.company']?.[id] ?? id;
  const s = d.settings;
  const settings = s && typeof s === 'object' && (remapped['res.company'] || remapped['account.analytic.plan']) ? {
    ...s,
    ...('analytic_project_plan_id' in s ? { analytic_project_plan_id: remapped['account.analytic.plan']?.[s.analytic_project_plan_id] ?? s.analytic_project_plan_id } : {}),
    ...('current_company_id' in s ? { current_company_id: company(s.current_company_id) } : {}),
    ...(Array.isArray(s.allowed_company_ids) ? { allowed_company_ids: s.allowed_company_ids.map(company) } : {}),
  } : s;
  const bases = Object.fromEntries(Object.entries(d.bases ?? {}).map(([model, rows]) => [model,
    Object.fromEntries(Object.entries(rows).map(([id, base]) => [remapped[model]?.[id] ?? id, remapRefs(model, base, remapped, resolveParentDefs, Number(id))]))]));
  return { ...d, upserts, deletes, created, bases, messages, settings };
}

/**
 * Rewrite a change set that was queued before an earlier save came back with `remapped`. Its own new records may
 * have picked ids that the earlier remap now uses for other records; those move out of the way first, so a
 * reference to the earlier record and the queued record's own id never end up as the same number.
 */
/** One simultaneous identity map for every queued snapshot, reserving all later creates before moving collisions. */
export function queuedRemap(diffs, remapped) {
  const map = Object.fromEntries(Object.entries(remapped ?? {}).map(([model, ids]) => [model, { ...ids }]));
  const created = new Map();
  for (const d of diffs) for (const [model, ids] of Object.entries(d.created ?? {})) {
    const all = created.get(model) ?? new Set();
    for (const id of ids) all.add(id);
    created.set(model, all);
  }
  for (const [model, ids] of created) {
    const taken = new Set(Object.values(remapped?.[model] ?? {}));
    let free = Math.max(0, ...taken, ...ids);
    for (const id of ids) if (taken.has(id)) (map[model] ??= {})[id] = ++free;
  }
  return map;
}

/** `db` with the records upserted by `d` laid over it (a pending save's view of the data). */
export function overlayUpserts(db, d) {
  const records = { ...db.records };
  for (const [model, recs] of Object.entries(d?.upserts ?? {})) {
    if (!Array.isArray(recs)) continue;
    const byId = new Map((records[model] ?? []).map((r) => [r.id, r]));
    for (const r of recs) if (r && r.id != null) byId.set(r.id, { ...byId.get(r.id), ...r });
    records[model] = [...byId.values()];
  }
  return { ...db, records };
}

export function rebaseDiff(d, remapped, db = null) {
  if (!d || !Object.keys(remapped ?? {}).length) return d;
  const map = Object.fromEntries(Object.entries(remapped).map(([model, m]) => [model, { ...m }]));
  for (const [model, ids] of Object.entries(d.created ?? {})) {
    const taken = new Set(Object.values(remapped[model] ?? {}));
    if (!Array.isArray(ids) || !ids.some((id) => taken.has(id))) continue;
    let free = Math.max(0, ...taken, ...ids);
    for (const id of ids) if (taken.has(id)) map[model] = { ...map[model], [id]: ++free };
  }
  return remapDiff(d, map, db);
}

const MAX_DB_CHARS =200 * 1024 * 1024; // ponytail: whole-db size cap for the single JSON blob; move to per-model tables beyond this

/**
 * Whether every line of `rec` on an archived account copies a line of the posted origin move on that account:
 * opposite side (reversal, credit note, correction) or same side (debit note), never for a larger amount.
 */
function mirrorsOriginOnArchived(db, rec, originId, opposite) {
  return Number.isInteger(originId) && mirrorsOriginsOnArchived(db, rec, [originId], opposite);
}

/** Whether `rec`'s archived-account lines stay within what the posted origins booked there (summed across distinct origins). */
function mirrorsOriginsOnArchived(db, rec, originIds, opposite) {
  if (!Array.isArray(originIds) || !originIds.length || originIds.some((id) => !Number.isInteger(id) || id === rec.id)) return false;
  if (new Set(originIds).size !== originIds.length) return false;
  const origins = originIds.map((id) => (db.records['account.move'] ?? []).find((m) => m.id === id));
  if (origins.some((m) => m?.state !== 'posted' || (m.company_id ?? 1) !== (rec.company_id ?? 1))) return false;
  const origin = { line_ids: origins.flatMap((m) => m.line_ids ?? []), invoice_line_ids: origins.flatMap((m) => m.invoice_line_ids ?? []) };
  const archived = (id) => (db.records['account.account'] ?? []).find((a) => a.id === id)?.active === false;
  // Totals per archived account: the new move may not post more on an account than the origin booked on the matching side.
  const totals = (lines, keep) => {
    const out = new Map();
    for (const l of lines ?? []) {
      if (!keep(l.account_id)) continue;
      const [d, c] = out.get(l.account_id) ?? [0, 0];
      out.set(l.account_id, [d + (Number(l.debit) || 0), c + (Number(l.credit) || 0)]);
    }
    return out;
  };
  const originTotals = totals(origin.line_ids, () => true);
  const journalOk = [...totals(rec.line_ids, archived)].every(([accountId, [debit, credit]]) => {
    if (!originTotals.has(accountId)) return false;
    const [od, oc] = originTotals.get(accountId);
    return opposite ? debit <= oc + 1e-9 && credit <= od + 1e-9 : debit <= od + 1e-9 && credit <= oc + 1e-9;
  });
  const originInvoiceAccounts = new Set((origin.invoice_line_ids ?? []).map((l) => l.account_id));
  return journalOk && (rec.invoice_line_ids ?? []).filter((l) => archived(l.account_id)).every((l) => originInvoiceAccounts.has(l.account_id));
}

function isAutomaticEntryCandidate(seen, original, rec) {
  if (!rec || rec.move_type !== 'entry' || rec.state !== 'posted') return false;
  if ((original.records['account.move'] ?? []).some((m) => m.id === rec.id)) return false;
  const companyId = rec.company_id ?? 1;
  const journal = rec.journal_id ? read(seen, 'account.journal', rec.journal_id) : null;
  if (!journal || journal.active === false || journal.type !== 'general' || (journal.company_id ?? 1) !== companyId) return false;
  const sourceIds = rec.automatic_entry_source_move_ids;
  if (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.some((id) => !Number.isInteger(id) || id < 1 || id === rec.id)) return false;
  if (new Set(sourceIds).size !== sourceIds.length) return false;
  return sourceIds.every((id) => {
    const src = read(seen, 'account.move', id);
    return src?.state === 'posted' && (src.company_id ?? 1) === companyId;
  });
}

function isMoveToAccountEntry(seen, original, rec, changed) {
  if (!isAutomaticEntryCandidate(seen, original, rec) || rec.reversed_entry_id || rec.reversal_move_id) return false;
  const sourceIds = rec.automatic_entry_source_move_ids;
  if (!mirrorsOriginsOnArchived(seen, rec, sourceIds, true)) return false;
  const ownCurr = companyCurrencyRecord(seen, rec.company_id ?? 1);
  const sourceIdSet = new Set(sourceIds);
  const origPartialIds = new Set((original.records['account.partial.reconcile'] ?? []).map((p) => p.id));
  const newPartials = changed.filter(([model, p]) => model === 'account.partial.reconcile' && !origPartialIds.has(p.id) && p.active !== false && !p.reversed).map(([, p]) => p);
  return (rec.line_ids ?? []).every((line, idx) => {
    const acc = line?.account_id ? read(seen, 'account.account', line.account_id) : null;
    if (!acc || acc.active !== false || !isReconcilableAccount(acc)) return true;
    const bal = (Number(line.debit) || 0) - (Number(line.credit) || 0);
    if (isCurrencyZero(bal, ownCurr)) return true;
    return reconcilesLineWithSources(seen, ownCurr, rec, idx, line, bal > 0, sourceIdSet, newPartials);
  });
}

/**
 * Whether the new partial reconciliations between line `idx` of the transfer `rec` and its source moves clear the whole line:
 * their company-currency amounts (plus the exchange-difference gap partials settling them) cover its balance, and for a
 * foreign-currency line their amounts in that currency cover its amount_currency too.
 */
function reconcilesLineWithSources(seen, ownCurr, rec, idx, line, isDebit, sourceIdSet, newPartials) {
  const [side, other] = isDebit ? ['debit', 'credit'] : ['credit', 'debit'];
  const onLine = newPartials.filter((p) => p[`${side}_move_id`] === rec.id && p[`${side}_line_index`] === idx && p.account_id === line.account_id);
  const toSources = onLine.filter((p) => sourceIdSet.has(p[`${other}_move_id`]));
  const exchangeIds = new Set(toSources.map((p) => p.exchange_move_id).filter(Boolean));
  const gaps = onLine.filter((p) => p.exchange_move_id != null && p[`${other}_move_id`] === p.exchange_move_id && exchangeIds.has(p.exchange_move_id));
  const covers = (applied, needed, currency) => {
    const short = roundCurrency(needed - roundCurrency(applied, currency), currency);
    return short <= 0 || isCurrencyZero(short, currency);
  };
  const sum = (partials, field) => partials.reduce((total, p) => total + (Number(p[field]) || 0), 0);
  if (!covers(sum([...toSources, ...gaps], 'amount'), Math.abs((Number(line.debit) || 0) - (Number(line.credit) || 0)), ownCurr)) return false;
  const foreignId = foreignCurrencyOf(line, ownCurr);
  if (!foreignId) return true;
  return covers(sum(toSources, `${side}_amount_currency`), Math.abs(Number(line.amount_currency) || 0), read(seen, 'res.currency', foreignId));
}

/** Foreign currency id of a journal item, or null when it is in the company currency. */
function foreignCurrencyOf(line, ownCurr) {
  return line?.currency_id && line.currency_id !== (ownCurr?.id ?? null) ? line.currency_id : null;
}

/** Direction of a journal item: the sign of its company-currency balance, else of its amount_currency. */
function lineDirection(line) {
  return Math.sign((Number(line.debit) || 0) - (Number(line.credit) || 0)) || Math.sign(Number(line.amount_currency) || 0);
}

/**
 * Whether every income/expense line of a Change Period adjustment reverses part of a distinct line of its source moves:
 * same account, partner and currency, opposite direction, within the source amounts in both currencies, and with the
 * company and foreign amounts at the same share of the source line (up to the rounding of each currency).
 */
function adjustmentLinesMatchSources(seen, adj) {
  const ownCurr = companyCurrencyRecord(seen, adj.company_id ?? 1);
  const isProfitLoss = (line) => isIncomeOrExpenseAccount(line?.account_id ? read(seen, 'account.account', line.account_id) : null);
  const sources = adj.automatic_entry_source_move_ids.flatMap((id) => read(seen, 'account.move', id)?.line_ids ?? []).filter(isProfitLoss);
  const adjusted = (adj.line_ids ?? []).filter(isProfitLoss);
  if (!adjusted.length) return false;
  const step = (currency) => Number(currency?.rounding ?? 0.01);
  const amounts = (line) => ({
    company: Math.abs((Number(line.debit) || 0) - (Number(line.credit) || 0)),
    foreign: Math.abs(Number(line.amount_currency) || 0),
  });
  const fits = (a, s) => {
    const foreignId = foreignCurrencyOf(s, ownCurr);
    if (a.account_id !== s.account_id || (a.partner_id ?? null) !== (s.partner_id ?? null) || foreignCurrencyOf(a, ownCurr) !== foreignId) return false;
    if (!lineDirection(s) || lineDirection(a) !== -lineDirection(s)) return false;
    const [adjAmounts, srcAmounts] = [amounts(a), amounts(s)];
    const companyStep = step(ownCurr);
    if (adjAmounts.company > srcAmounts.company + companyStep / 2) return false;
    if (isCurrencyZero(srcAmounts.company, ownCurr) && !isCurrencyZero(adjAmounts.company, ownCurr)) return false;
    if (!foreignId) return !(Number(a.amount_currency) || 0);
    const foreignCurr = read(seen, 'res.currency', foreignId);
    const foreignStep = step(foreignCurr);
    const srcCurrency = Number(s.amount_currency) || 0;
    const amountCurrency = Number(a.amount_currency) || 0;
    if (isCurrencyZero(srcCurrency, foreignCurr)) return isCurrencyZero(amountCurrency, foreignCurr);
    if (adjAmounts.foreign > srcAmounts.foreign + foreignStep / 2) return false;
    if (amountCurrency && Math.sign(amountCurrency) !== -Math.sign(srcCurrency)) return false;
    // company = round(source * share) and foreign = round(source_foreign * share): the shares agree up to each rounding.
    return Math.abs(adjAmounts.company * srcAmounts.foreign - adjAmounts.foreign * srcAmounts.company)
      <= (companyStep * srcAmounts.foreign + foreignStep * srcAmounts.company) / 2 + 1e-9;
  };
  // Each adjustment line needs its own source line: bipartite matching, so the order of equal-looking lines is irrelevant.
  const owner = new Array(sources.length).fill(-1);
  const assign = (i, tried) => sources.some((s, j) => {
    if (tried.has(j) || !fits(adjusted[i], s)) return false;
    tried.add(j);
    if (owner[j] !== -1 && !assign(owner[j], tried)) return false;
    owner[j] = i;
    return true;
  });
  return adjusted.every((_, i) => assign(i, new Set()));
}

function isChangePeriodAdjustment(seen, original, adj) {
  if (!isAutomaticEntryCandidate(seen, original, adj) || adj.reversed_entry_id) return false;
  const sourceIds = adj.automatic_entry_source_move_ids;
  if (!sourceIds.every((id) => moveDate(read(seen, 'account.move', id)) === adj.date)) return false;
  if (!mirrorsOriginsOnArchived(seen, adj, sourceIds, true)) return false;
  if (!adjustmentLinesMatchSources(seen, adj)) return false;
  let hasAccrual = false;
  for (const line of adj.line_ids ?? []) {
    const acc = line?.account_id ? read(seen, 'account.account', line.account_id) : null;
    if (!acc) return false;
    if (acc.active === false && !isIncomeOrExpenseAccount(acc)) return false;
    if (isValidAccrualAccount(acc)) hasAccrual = true;
  }
  return hasAccrual;
}

function changePeriodLineSignature(seen, companyId, line, reverse = false) {
  const ownCurr = companyCurrencyRecord(seen, companyId);
  const debit = roundCurrency(Number(reverse ? line.credit : line.debit) || 0, ownCurr);
  const credit = roundCurrency(Number(reverse ? line.debit : line.credit) || 0, ownCurr);
  const currId = line.currency_id ?? null;
  const fCurr = currId ? read(seen, 'res.currency', currId) : null;
  const amtCurr = currId && fCurr ? roundCurrency((Number(line.amount_currency) || 0) * (reverse ? -1 : 1), fCurr) : 0;
  return JSON.stringify([line.account_id, line.partner_id ?? null, debit, credit, currId, amtCurr]);
}

function pairedChangePeriodAdjustments(seen, original, rec, changed) {
  if (!isAutomaticEntryCandidate(seen, original, rec)) return null;
  const sourceIds = rec.automatic_entry_source_move_ids;
  if (!mirrorsOriginsOnArchived(seen, rec, sourceIds, false)) return null;
  if ((rec.line_ids ?? []).some((line) => {
    const acc = line?.account_id ? read(seen, 'account.account', line.account_id) : null;
    return acc?.active === false && !isIncomeOrExpenseAccount(acc);
  })) return null;
  const sourceSet = new Set(sourceIds);
  const changedMoves = changed.filter(([m]) => m === 'account.move').map(([, m]) => m);
  let adjMoves;
  if (rec.reversed_entry_id) {
    const adj = changedMoves.find((m) => m.id === rec.reversed_entry_id);
    if (!adj || adj.reversal_move_id !== rec.id || adj.journal_id !== rec.journal_id || !isChangePeriodAdjustment(seen, original, adj)) return null;
    const adjSet = new Set(adj.automatic_entry_source_move_ids);
    if (adjSet.size !== sourceSet.size || [...adjSet].some((id) => !sourceSet.has(id))) return null;
    adjMoves = [adj];
  } else {
    adjMoves = changedMoves.filter((m) => (
      m.id !== rec.id
      && !m.reversal_move_id
      && m.journal_id === rec.journal_id
      && isChangePeriodAdjustment(seen, original, m)
      && m.automatic_entry_source_move_ids.every((id) => sourceSet.has(id))
    ));
    if (adjMoves.length < 2) return null;
    if (new Set(adjMoves.map((m) => m.date)).size !== adjMoves.length) return null;
    const covered = new Set(adjMoves.flatMap((m) => m.automatic_entry_source_move_ids));
    if (covered.size !== sourceSet.size || [...sourceSet].some((id) => !covered.has(id))) return null;
  }
  const companyId = rec.company_id ?? 1;
  const expected = adjMoves.flatMap((m) => m.line_ids ?? []).map((l) => changePeriodLineSignature(seen, companyId, l, true)).sort();
  const actual = (rec.line_ids ?? []).map((l) => changePeriodLineSignature(seen, companyId, l, false)).sort();
  return same(expected) === same(actual) ? adjMoves : null;
}

/**
 * Authorize archived-account origins for automatic entries only when the diff matches Move to Account
 * (opposite-side transfer with partial reconciliation on reconcilable accounts) or a paired Change Period run.
 */
/** A new customer-return valuation entry may reuse accounts of the stored delivery entries it reverses. */
function returnValuationOrigins(seen, original, move) {
  const layer = (seen.records['stock.valuation.layer'] ?? []).find((item) => item.move_id === move.id);
  if (!layer || !read(seen, 'res.company', layer.company_id ?? 1)?.anglo_saxon_accounting) return [];
  return returnSourceLayers(seen, layer, original).map((source) => source.move_id);
}

function verifiedAutomaticEntryOrigins(seen, original, rec, changed) {
  const sourceIds = rec?.automatic_entry_source_move_ids;
  if (!Array.isArray(sourceIds) || !sourceIds.length) return [];
  if (isMoveToAccountEntry(seen, original, rec, changed)) return sourceIds;
  if (pairedChangePeriodAdjustments(seen, original, rec, changed)) return sourceIds;
  if (isChangePeriodAdjustment(seen, original, rec)) {
    const hasRecognition = changed.some(([model, candidate]) => {
      if (model !== 'account.move' || candidate.id === rec.id) return false;
      const paired = pairedChangePeriodAdjustments(seen, original, candidate, changed);
      return Boolean(paired?.some((m) => m.id === rec.id));
    });
    if (hasRecognition) return sourceIds;
  }
  return [];
}

/** Strip structured tracking fields unless the same diff really changes that tracked field from old_value to new_value. */
function stripUnverifiedTrackingFields(m, db, afterDb, finalRec, storedRec, wasUpserted) {
  if (!m.field) return m;
  const { field, old_value: oldValue, new_value: newValue, ...rest } = m;
  const fieldDef = models[m.model]?.fields?.[field];
  if (fieldDef?.shouldTrack) {
    if (m.kind !== 'tracking' || !wasUpserted || !storedRec || !finalRec) return null;
    if (JSON.stringify(storedRec[field]) === JSON.stringify(finalRec[field])) return null;
    const eligible = Boolean(
      fieldDef.shouldTrack(db, storedRec, finalRec, storedRec[field], finalRec[field])
      || fieldDef.shouldTrack(afterDb, storedRec, finalRec, storedRec[field], finalRec[field]),
    );
    if (!eligible) return null;
    const formatted = formatTrackingChange(db, m.model, field, storedRec[field], finalRec[field], afterDb);
    if (!formatted) {
      return null;
    }
    const { company_id: _clientCompanyId, ...cleanM } = m;
    const ownedCompanyId = Number.isInteger(finalRec.company_id) && finalRec.company_id > 0 && storedRec.company_id === finalRec.company_id
      ? finalRec.company_id
      : null;
    return {
      ...cleanM,
      ...(ownedCompanyId ? { company_id: ownedCompanyId } : {}),
      old_value: formatted.old_value.slice(0, 1000),
      new_value: formatted.new_value.slice(0, 1000),
      body: formatted.body.slice(0, 10000),
    };
  }
  if (m.kind !== 'tracking' || !wasUpserted || !storedRec || !finalRec) return rest;
  const audited = Boolean(models[m.model]?.audited?.(db, storedRec) || models[m.model]?.audited?.(afterDb, finalRec));
  if (!fieldDef || !(fieldDef.tracking || audited)) return rest;
  if (JSON.stringify(storedRec[field]) === JSON.stringify(finalRec[field])) return rest;
  const formatted = formatTrackingChange(db, m.model, field, storedRec[field], finalRec[field], afterDb);
  if (!formatted || formatted.old_value.slice(0, 1000) !== oldValue || formatted.new_value.slice(0, 1000) !== newValue) {
    return rest;
  }
  return m;
}

/** Whether every entry a user without access to entries sends is new and comes with the valuation layer that posted it. */
function bookedByValuation(d, allowed, storedRecord) {
  const booked = new Set((d.upserts?.['stock.valuation.layer'] ?? []).filter((layer) => !storedRecord('stock.valuation.layer', layer?.id)).map((layer) => layer?.move_id));
  const moves = d.upserts?.['account.move'] ?? [];
  return allowed.has('stock.valuation.layer') && moves.length > 0 && !d.deletes?.['account.move']?.length
    && moves.every((move) => booked.has(move?.id) && !storedRecord('account.move', move.id));
}

/**
 * Apply an untrusted diff to the authoritative db. Throws on invalid input. `login` is the acting user, used with
 * `author` (their name) by the approval rules in authority.js.
 * @param {object} db
 * @param {any} d
 * @param {{ author?: string, isAdmin?: boolean, allowed?: Set<string> | null, login?: string | null, companies?: any, readOnly?: Set<string> | null, readable?: Set<string> | null, apps?: string[] | null, uninstalled?: Set<string> | null, invoicePdfToken?: symbol | null }} [options]
 */
export function applyDiff(db, d, { author, isAdmin = false, allowed = null, login = null, companies = null, readOnly = null, readable = null, apps = null, uninstalled = null, invoicePdfToken = null } = {}) {
  isAdmin = isAdmin === true;
  if (!d || typeof d !== 'object') throw new Error('Invalid change set');
  // Renumbering events are produced here by the server only; a client-sent list is discarded (Qodo 5).
  d = rebaseConcurrentInvoiceSequence(db, { ...d, sequenceRenamed: [] });
  // Route supply lines an older client sends as rule_ids (stock-rules.js legacyLines, as the ORM hooks do).
  d = legacyRouteChanges(d);
  // Product and category routes an older client sends as route / route_id (product-routes.js, as the ORM hooks do).
  ({ db, d } = legacyProductRouteChanges(db, d, companies));
  // Reordering rule routes an older client sends as the old selection (orderpoint-route.js, as migration 118 does).
  ({ db, d } = legacyOrderpointChanges(db, d));
  const companyError = (model, ...recs) => (recs.some((r) => r && !visibleTo(companies, model, r, db)) ? `No access to this company's ${model} records` : null);
  const storedRecord = (model, id) => (db.records[model] ?? []).find((r) => r.id === id);
  const check = (model) => {
    if (!models[model]) throw new Error(`Unknown model ${model}`);
    if (allowed && !allowed.has(model) && !(model === 'account.move' && bookedByValuation(d, allowed, storedRecord)) && !(model === 'stock.location' && locationStampedByCount(d, db, allowed, storedRecord))) throw new Error(`No access to ${model}`);
    if (readOnly?.has(model)) throw new Error(`Only Accounting users can change ${models[model].label}`);
  };
  installCustomFields(db.settings?.customFields);
  const hideCosts = !canSeeCost(db, { isAdmin, apps });
  // Apply every upsert first, then validate each record against the complete result: a change spanning models
  // (an expense and the report it joins) must not be judged against a half-applied diff.
  let records = { ...db.records };
  let growth = 0;
  /** @type {[string, any][]} */
  const changed = [];
  const submittedByRecord = new Map();
  const requestedGeneratedMoves = new Set();
  const requestedCashDiffLines = new Set();
  // Models that point at other records (guardLast) are validated after those records of the same change set.
  const upserts = Object.entries(d.upserts ?? {}).sort(([a], [b]) => (models[b]?.guardFirst ? 1 : 0) - (models[a]?.guardFirst ? 1 : 0) || (models[a]?.guardLast ? 1 : 0) - (models[b]?.guardLast ? 1 : 0));
  for (const [model, recs] of upserts) {
    check(model);
    if (!Array.isArray(recs)) throw new Error(`Invalid ${model} records`);
    const current = byId(records[model]);
    const newIdLimit = Math.min(Number.MAX_SAFE_INTEGER, Math.max(db.seq?.[model] ?? 0, maxId(db.records[model])) + ID_WINDOW);
    if (!(model in records)) growth += json(model) + 4;
    const list = [...current.values()];
    const position = new Map(list.map((r, i) => [r.id, i]));
    const sent = new Set();
    for (const raw of recs) {
      if (sent.has(raw?.id)) throw new Error(`${model} #${raw.id} appears twice in one change set`);
      sent.add(raw?.id);
      if (!raw || !Number.isSafeInteger(raw.id) || raw.id < 1) throw new Error(`Invalid ${model} record`);
      if (!current.has(raw.id) && raw.id > newIdLimit) throw new Error(`Invalid ${model} record`);
      const prior = current.get(raw.id);
      // Issued legal numbers belong to the server, even when an old client explicitly resubmits its provisional one.
      // Explicit resequencing of already-posted account moves (with matching base name) is validated in invariant.
      const issued = SEQUENCED.includes(model) && sequencedName(model, prior?.name);
      const provisional = sequencedName(model, raw.name);
      const isExplicitResequence = model === 'account.move' && prior?.state === 'posted' && raw.state === 'posted'
        && d.bases?.[model]?.[raw.id]?.name === prior.name && raw.name !== prior.name;
      const submitted = issued && !isExplicitResequence && provisional?.[1] === issued[1] && raw.name !== prior.name ? {
        ...raw, name: prior.name,
        ...(Array.isArray(raw.line_ids) ? { line_ids: raw.line_ids.map((l) => (isDocumentNumberLine(l, raw.name) ? { ...l, name: prior.name } : l)) } : {}),
      } : raw;
      // FX provenance is server-derived from a newly staged settlement, never from submitted fields.
      if (model === 'account.move' && prior && (submitted.fx_payment_move_id !== prior.fx_payment_move_id || submitted.fx_invoice_id !== prior.fx_invoice_id)) {
        if (submitted.fx_payment_move_id != null || submitted.fx_invoice_id != null) throw new Error('Exchange provenance cannot be changed');
      }
      if (model === 'account.move') {
        if (!prior) {
          if (submitted.digitized_document != null || submitted.digitized_vendor_id != null || submitted.digitized_unedited != null) {
            throw new Error('Digitization provenance cannot be changed');
          }
        } else {
          if ((submitted.digitized_document !== undefined && submitted.digitized_document !== prior.digitized_document) ||
              (submitted.digitized_vendor_id !== undefined && submitted.digitized_vendor_id !== prior.digitized_vendor_id)) {
            throw new Error('Digitization provenance cannot be changed');
          }
          if (submitted.digitized_unedited !== undefined && submitted.digitized_unedited !== prior.digitized_unedited) {
            if (!(prior.digitized_unedited === true && submitted.digitized_unedited === false)) {
              throw new Error('Digitization provenance cannot be changed');
            }
          }
        }
        if (prior && submitted.system_generated !== undefined && submitted.system_generated !== prior.system_generated) {
          throw new Error('System-generated status cannot be changed');
        }
        if (prior && submitted.deferred_source_move_id !== undefined && (submitted.deferred_source_move_id ?? null) !== (prior.deferred_source_move_id ?? null)) {
          throw new Error('Deferred source provenance cannot be changed');
        }
        if (!prior && submitted.system_generated === true) requestedGeneratedMoves.add(submitted.id);
      }
      if (model === 'hr.employee' && submitted.sign_signature != null
        && JSON.stringify(submitted.sign_signature) !== JSON.stringify(prior?.sign_signature ?? null)
        && !validSignatureImage(submitted.sign_signature)) throw new Error('Signature must be a PNG or JPEG image');
      if (model === 'account.bank.statement.line') {
        if (prior && submitted.is_cash_difference !== undefined && Boolean(submitted.is_cash_difference) !== Boolean(prior.is_cash_difference)) {
          throw new Error('Cash difference provenance cannot be changed');
        }
        if (!prior && submitted.is_cash_difference === true) requestedCashDiffLines.add(submitted.id);
      }
      const input = model === 'account.move' && !prior
        ? (({ fx_payment_move_id, fx_invoice_id, system_generated, ...rest }) => rest)(submitted)
        : model === 'account.bank.statement.line' && !prior
          ? (({ is_cash_difference, ...rest }) => rest)(submitted)
          : submitted;
      const visiblePrior = companies && prior ? scopeNestedCompanyArrays(model, prior, companies) : prior;
      // A user who may not see costs works on orders without them: what they send is compared and merged that way, so
      // a missing cost is no change, and the costs are put back below.
      const seenAs = model === 'sale.order' && hideCosts ? withoutLineCosts : (record) => record;
      const cleaned = cleanRecord(model, merge(model, prior, seenAs(input), seenAs(d.bases?.[model]?.[raw.id]), seenAs(visiblePrior)));
      if (model === 'account.move' && cleaned.state === 'draft' && cleaned.posting_order != null && (!submitted || submitted.posting_order === undefined)) delete cleaned.posting_order;
      if (companies) scopeNestedCompanyArrays(model, cleaned, companies, { prior, submitted, write: true });
      // Server-owned values (e.g. currency rate write_date) are recomputed from the stored record, never trusted from the client.
      const finalized = models[model]?.finalizeWrite?.(db, cleaned, prior) ?? cleaned;
      // Who changed a cost is the signed-in user, whatever name the client sent.
      const rec = model === 'stock.valuation.layer' && !prior && author && finalized.new_value != null ? { ...finalized, done_by: author } : finalized;
      const denied = companyError(model, rec, current.get(rec.id), storedRecord(model, rec.id));
      if (denied) throw new Error(denied);
      const old = current.get(rec.id);
      growth += json(rec) - json(old) + (old ? 0 : 1);
      current.set(rec.id, rec);
      if (position.has(rec.id)) list[position.get(rec.id)] = rec;
      else position.set(rec.id, list.push(rec) - 1);
      changed.push([model, rec]);
      submittedByRecord.set(`${model}:${rec.id}`, submitted);
    }
    records = { ...records, [model]: list.sort((a, b) => a.id - b.id) };
  }
  // A change that re-decides other records (a stage switched to won) also reaches those this client had not received yet.
  for (const [model, rec] of [...changed]) {
    const { model: target, changes } = models[model]?.syncEffect ?? {};
    const updates = target ? changes({ ...db, records }, rec, (db.records[model] ?? []).find((r) => r.id === rec.id) ?? null) : null;
    if (!updates?.size) continue;
    records = { ...records, [target]: records[target].map((old) => {
      if (!updates.has(old.id)) return old;
      const next = { ...old, ...updates.get(old.id) };
      growth += json(next) - json(old);
      const at = changed.findIndex(([name, r]) => name === target && r.id === next.id);
      if (at < 0) changed.push([target, next]); else changed[at] = [target, next];
      return next;
    }) };
  }
  // Once every upsert is in (a delivery's valuation layers included), orders get the costs their author may not set.
  if (hideCosts) {
    for (let i = 0; i < changed.length; i += 1) {
      const [model, order] = changed[i];
      if (model !== 'sale.order') continue;
      const before = (db.records[model] ?? []).find((r) => r.id === order.id);
      records = keepStoredCosts({ ...db, records }, order.id, before).records;
      const kept = records[model].find((r) => r.id === order.id);
      growth += json(kept) - json(order);
      changed[i] = [model, kept];
    }
  }
  // Reconstruct provenance only for new exchange entries referenced by newly added application rows.
  const oldMoves = byId(db.records['account.move']);
  const provenance = new Map();
  for (const [model, record] of changed) {
    if (model !== 'account.move') continue;
    const oldRows = oldMoves.get(record.id)?.payments ?? [];
    for (const row of (record.payments ?? []).slice(oldRows.length)) {
      if (!row.payment_fx_move_id || oldMoves.has(row.payment_fx_move_id)) continue;
      if (provenance.has(row.payment_fx_move_id)) throw new Error('Exchange entry is already used by another settlement');
      provenance.set(row.payment_fx_move_id, { fx_payment_move_id: row.move_id, fx_invoice_id: record.id });
    }
    if (['out_refund', 'in_refund'].includes(record.move_type) && record.reversed_entry_id && record.state === 'posted') {
      const submittedFx = (d.upserts?.['account.move'] ?? []).find((m) => m.fx_payment_move_id === record.id && m.fx_invoice_id === record.reversed_entry_id);
      if (submittedFx && !oldMoves.has(submittedFx.id)) {
        provenance.set(submittedFx.id, { fx_payment_move_id: record.id, fx_invoice_id: record.reversed_entry_id });
      }
    }
  }
  if (provenance.size) {
    records = { ...records, 'account.move': (records['account.move'] ?? []).map((m) => provenance.has(m.id) ? { ...m, ...provenance.get(m.id) } : m) };
    for (let i = 0; i < changed.length; i++) if (changed[i][0] === 'account.move' && provenance.has(changed[i][1].id)) changed[i] = ['account.move', records['account.move'].find((m) => m.id === changed[i][1].id)];
  }
  const stored = (model, id) => (db.records[model] ?? []).find((r) => r.id === id) ?? null;
  const effectiveReadable = readable ?? allowed ?? null;
  // `deleting`: the ids this save deletes, so a guard can accept the cleanup a delete makes (locks.js, agreement links).
  const baseCtx = { isAdmin, login, name: author, companies, allowed, readable: effectiveReadable, apps, uninstalled, originalDb: db, deleting: d.deletes ?? {}, ...(invoicePdfToken ? { invoicePdfToken } : {}) };
  const preSeen = { ...db, records };
  for (let i = 0; i < changed.length; i += 1) {
    const [model] = changed[i];
    let rec = changed[i][1];
    const before = stored(model, rec.id);
    const base = d.bases?.[model]?.[rec.id];
    const kept = dropMissingStoredLinks(preSeen, model, before, keepOmittedPropertyValues(preSeen, model, before, rec, baseCtx), db);
    if (kept !== rec) {
      growth += json(kept) - json(rec);
      changed[i] = [model, kept];
      records = { ...records, [model]: (records[model] ?? []).map((r) => (r.id === kept.id ? kept : r)) };
      preSeen.records = records;
      rec = kept;
    }
    // A restricted client may not receive the frozen image while signing is disabled.
    // Clear a missing or null image on reset; non-null submissions remain guarded.
    if (model === 'account.move' && before?.state === 'posted' && rec.state === 'draft'
      && (submittedByRecord.get(`${model}:${rec.id}`)?.signing_signature == null)) {
      const cleared = { ...rec, signing_signature: null };
      growth += json(cleared) - json(rec);
      changed[i] = [model, cleared];
      records = { ...records, [model]: (records[model] ?? []).map((r) => (r.id === rec.id ? cleared : r)) };
      preSeen.records = records;
      rec = cleared;
    }
    if (before && base && typeof base === 'object' && !Array.isArray(base)) {
      const companyChanged = (before.company_id ?? 1) !== (rec.company_id ?? 1);
      const pruned = finalizeWriteProperties(preSeen, model, rec, before, base, { checkTargets: !companyChanged, originalDb: db });
      if (pruned !== rec) {
        growth += json(pruned) - json(rec);
        changed[i] = [model, pruned];
        records = { ...records, [model]: (records[model] ?? []).map((r) => (r.id === pruned.id ? pruned : r)) };
        preSeen.records = records;
      }
    }
  }
  const provisioningChanged = changed.some(([model, rec]) => (model === 'product.category' && rec.property_stock_account_output_categ_id !== stored(model, rec.id)?.property_stock_account_output_categ_id)
    || (model === 'res.company' && rec.anglo_saxon_accounting && (!stored(model, rec.id)?.anglo_saxon_accounting || rec.account_stock_output_id !== stored(model, rec.id)?.account_stock_output_id)));
  const newlyAngloSaxon = provisioningChanged ? (records['res.company'] ?? []).filter((company) => company.anglo_saxon_accounting && visibleTo(companies, 'res.company', company, db)) : [];
  const accountRecords = enableDeliveredInterimReconciliation(records, newlyAngloSaxon);
  if (accountRecords !== records) {
    for (const account of accountRecords['account.account'] ?? []) {
      const prior = (records['account.account'] ?? []).find((item) => item.id === account.id);
      if (prior !== account) {
        check('account.account');
        const denied = companyError('account.account', account, prior);
        if (denied) throw new Error(denied);
      }
    }
    records = accountRecords;
    for (let i = 0; i < changed.length; i += 1) {
      const [model, account] = changed[i];
      if (model === 'account.account') changed[i] = [model, records['account.account'].find((item) => item.id === account.id) ?? account];
    }
    preSeen.records = records;
  }
  let stagedSeq = { ...db.seq };
  for (const model of Object.keys(d.upserts ?? {})) stagedSeq[model] = Math.max(stagedSeq[model] ?? 0, maxId(records[model]));
  const staged = { ...db, records, seq: stagedSeq };
  const valuation = verifySyncedValuation(db, staged, changed, { companies, postsEntries: !allowed || allowed.has('account.move') });
  if (valuation.error) throw new Error(valuation.error);
  // Only an admin may set delivered quantities by hand; for anyone else they follow the transfers the server replayed.
  if (!isAdmin) {
    const forged = forgedDeliveryError(db, staged, changed, valuation.replay);
    if (forged) throw new Error(forged);
  }
  // Stock users post no entries of their own: only those of the valuation the server has just computed itself.
  if (allowed && !allowed.has('account.move') && changed.some(([model, rec]) => model === 'account.move' && !valuation.verified.has(rec.id))) throw new Error('No access to account.move');
  const revaluationMoves = generatedRevaluationMoves(staged, db, changed);
  for (const [model, counterpart] of changed) {
    if (model !== 'account.move' || stored(model, counterpart.id) || !['in_invoice', 'in_refund'].includes(counterpart.move_type) || !counterpart.intercompany_move_id) continue;
    const source = (records['account.move'] ?? []).find((move) => move.id === counterpart.intercompany_move_id);
    if (!source || source.state !== 'posted' || source.intercompany_move_id !== counterpart.id || !changed.some(([kind, move]) => kind === 'account.move' && move.id === source.id)) {
      throw new Error('Invalid inter-company counterpart: source link does not match');
    }
    const values = intercompanyBill(staged, { ...source, intercompany_move_id: null });
    if (!values) throw new Error('Invalid inter-company counterpart: rule is not configured');
    if (!['draft', 'posted'].includes(counterpart.state)) {
      throw new Error('Invalid inter-company counterpart: contents do not match the source');
    }
    const isPosted = counterpart.state === 'posted';
    if (isPosted && (!counterpart.name || counterpart.name === '/')) {
      throw new Error('Invalid inter-company counterpart: contents do not match the source');
    }
    const linesWithIds = (values.invoice_line_ids ?? []).map((line, i) => ({
      ...line,
      ...(counterpart.invoice_line_ids?.[i]?.line_id ? { line_id: counterpart.invoice_line_ids[i].line_id } : {}),
    }));
    const { line_ids: expectedLineIds, resolvedLines } = isPosted
      ? postedInvoiceLines(staged, { ...values, id: counterpart.id, invoice_line_ids: linesWithIds }, counterpart.name)
      : { line_ids: [], resolvedLines: values.invoice_line_ids };
    const expected = cleanRecord('account.move', {
      ...(models['account.move'].defaults?.(counterpart.id) ?? {}),
      ...values,
      id: counterpart.id,
      ...(isPosted ? {
        state: 'posted',
        name: counterpart.name,
        line_ids: expectedLineIds,
        invoice_line_ids: resolvedLines,
      } : {}),
    });
    const actual = cleanRecord('account.move', counterpart);
    const stripVolatiles = (val) => {
      if (val == null || typeof val !== 'object') return val;
      if (Array.isArray(val)) return val.map(stripVolatiles);
      const { line_id: _ignoredLineId, payments: _ignoredPayments, amount_paid: _ignoredAmountPaid, payment_date: _ignoredPaymentDate, posting_order: _ignoredPostingOrder, ...rest } = val;
      return Object.fromEntries(Object.keys(rest).filter((k) => rest[k] !== undefined).sort().map((k) => [k, stripVolatiles(rest[k])]));
    };
    if (JSON.stringify(stripVolatiles(expected)) !== JSON.stringify(stripVolatiles(actual))) {
      throw new Error('Invalid inter-company counterpart: contents do not match the source');
    }
  }
  const generatedMoves = new Set(changed.flatMap(([model, rec]) => (
    model === 'account.move' && !stored(model, rec.id) && generatedMoveOrigin(staged, db, rec, changed, revaluationMoves) ? [rec.id] : []
  )));
  for (const id of requestedGeneratedMoves) {
    if (!generatedMoves.has(id)) throw new Error('System-generated status can only come from a generated accounting workflow');
  }
  const cashDiffSync = authorizeSyncCashDifferenceLines(staged, db, changed, requestedCashDiffLines);
  for (const id of requestedCashDiffLines) {
    if (!cashDiffSync.verifiedIds.has(id)) {
      throw new Error('Cash difference provenance can only be set when closing a cash statement');
    }
  }
  const settlementOrigins = new Map();
  for (const [model, record] of changed) {
    if (model === 'account.partial.reconcile' && record.exchange_move_id && !oldMoves.has(record.exchange_move_id)) {
      const isGap = record.debit_move_id === record.exchange_move_id || record.credit_move_id === record.exchange_move_id;
      const debitMove = read(staged, 'account.move', record.debit_move_id);
      const creditMove = read(staged, 'account.move', record.credit_move_id);
      const ownCurr = companyCurrencyRecord(staged, record.company_id ?? 1);
      const ownId = ownCurr?.id ?? null;
      const currD = debitMove && itemCurrencyId(staged, { move: debitMove, line: debitMove.line_ids?.[record.debit_line_index] }, ownCurr);
      const currC = creditMove && itemCurrencyId(staged, { move: creditMove, line: creditMove.line_ids?.[record.credit_line_index] }, ownCurr);
      const isForeignReconcile = !isGap
        ? Boolean(currD && currC && currD !== ownId && currD === currC && record.debit_amount_currency != null && record.credit_amount_currency != null)
        : Boolean(isGap && ((record.debit_move_id === record.exchange_move_id && currC && currC !== ownId) || (record.credit_move_id === record.exchange_move_id && currD && currD !== ownId)));

      if (isForeignReconcile) {
        const ids = settlementOrigins.get(record.exchange_move_id) ?? [];
        for (const mId of [record.debit_move_id, record.credit_move_id]) {
          if (mId && !ids.includes(mId)) ids.push(mId);
        }
        settlementOrigins.set(record.exchange_move_id, ids);
      }
    }
    if (model !== 'account.move') continue;
    const oldRows = oldMoves.get(record.id)?.payments ?? [];
    for (const row of (record.payments ?? []).slice(oldRows.length)) {
      for (const moveId of [row.move_id, row.payment_fx_move_id, row.cash_basis_move_id]) {
        if (!moveId || oldMoves.has(moveId)) continue;
        const ids = settlementOrigins.get(moveId) ?? [];
        if (!ids.includes(record.id)) ids.push(record.id);
        settlementOrigins.set(moveId, ids);
      }
    }
  }
  const marks = highWater(db.numbering, db.records);
  const batchRenamed = [];
  const incomingBatchIds = new Set(
    changed
      .filter(([model, rec]) => model === 'account.batch.payment' && rec.state === 'posted' && stored('account.batch.payment', rec.id)?.state !== 'posted')
      .map(([, rec]) => rec.id),
  );
  if (incomingBatchIds.size) {
    const batchList = [...(records['account.batch.payment'] ?? [])];
    const ownerByCompany = new Map();
    const companyOwnerSet = (companyId) => {
      if (!ownerByCompany.has(companyId)) ownerByCompany.set(companyId, new Set());
      return ownerByCompany.get(companyId);
    };
    for (const b of batchList) {
      if (!incomingBatchIds.has(b.id) && b.name && b.name !== 'New') {
        companyOwnerSet(b.company_id ?? 1).add(b.name);
      }
    }
    const snapshotForBatch = { ...db, records };
    for (let i = 0; i < changed.length; i += 1) {
      const [model, rec] = changed[i];
      if (model !== 'account.batch.payment' || !incomingBatchIds.has(rec.id)) continue;
      const companyId = rec.company_id ?? 1;
      const taken = companyOwnerSet(companyId);
      const expectedPrefix = batchSequencePrefix(snapshotForBatch, companyId, rec.batch_type);
      const tail = rec.name?.startsWith(expectedPrefix) ? rec.name.slice(expectedPrefix.length) : null;
      if (!tail || !/^\d{5,}$/.test(tail)) continue;
      if (!taken.has(rec.name)) {
        taken.add(rec.name);
        continue;
      }
      const mark = marks['account.batch.payment']?.[`${companyId}:${expectedPrefix}`] ?? 0;
      const usedMax = [...taken]
        .filter((name) => name.startsWith(expectedPrefix))
        .map((name) => {
          const t = name.slice(expectedPrefix.length);
          return /^\d+$/.test(t) ? Number(t) : NaN;
        })
        .filter(Number.isSafeInteger)
        .reduce((m, n) => Math.max(m, n), 0);
      let seqNum = Math.max(0, mark, usedMax) + 1;
      let newName = `${expectedPrefix}${String(seqNum).padStart(5, '0')}`;
      while (taken.has(newName)) {
        seqNum += 1;
        newName = `${expectedPrefix}${String(seqNum).padStart(5, '0')}`;
      }
      taken.add(newName);
      let updated = { ...rec, name: newName };
      if (rec.sepa_file) {
        const timestamp = rec.sepa_file.match(/<CreDtTm>([^<]+)<\/CreDtTm>/)?.[1];
        if (timestamp && Number.isFinite(Date.parse(timestamp))) {
          try {
            updated = { ...updated, sepa_file: generateSepaFile(snapshotForBatch, updated, timestamp).content };
          } catch {
            // Leave invalid SEPA content as-is so sepaBatchGuard reports the validation error.
          }
        }
      }
      growth += json(updated) - json(rec);
      changed[i] = [model, updated];
      const idx = batchList.findIndex((b) => b.id === updated.id);
      if (idx !== -1) batchList[idx] = updated;
      batchRenamed.push([model, updated.id, rec.name, newName]);
    }
    records = { ...records, 'account.batch.payment': batchList };
    snapshotForBatch.records = records;
  }
  const seen = { ...db, records };
  // Convert historical coverage only for bank rewrites independently validated against the original transaction.
  const legacySources = [];
  let frozenOriginal = db;
  for (const [model, rec] of changed) {
    const before = model === 'account.move' && stored(model, rec.id);
    if (!before || JSON.stringify(before.line_ids ?? []) === JSON.stringify(rec.line_ids ?? [])
      || !bankStatementRewriteAllowed(seen, before, rec, baseCtx)) continue;
    const oldLine = (db.records['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === rec.id);
    const nextLine = oldLine && read(seen, 'account.bank.statement.line', oldLine.id);
    const checkedLine = nextLine && { ...nextLine, running_balance: oldLine.running_balance };
    if (!checkedLine || validate('account.bank.statement.line', checkedLine, seen, false, oldLine)
      || models['account.bank.statement.line'].guard?.(seen, oldLine, checkedLine, { ...baseCtx, ...cashDiffSync.ctx })) continue;
    legacySources.push(before);
    frozenOriginal = freezeLegacyClosingRefs(frozenOriginal, before);
  }
  const frozenMoves = new Map((frozenOriginal.records['account.move'] ?? []).map((move) => [move.id, move]));
  for (let i = 0; i < changed.length; i += 1) {
    const [model, rec] = changed[i];
    if (model !== 'account.move') continue;
    const before = stored(model, rec.id);
    const expected = before && frozenMoves.get(rec.id);
    if (!before || !expected || JSON.stringify(expected.tax_closing_lines) === JSON.stringify(before.tax_closing_lines)
      || JSON.stringify(rec.tax_closing_lines) !== JSON.stringify(expected.tax_closing_lines)) continue;
    const restored = { ...rec, tax_closing_lines: before.tax_closing_lines };
    changed[i] = [model, restored];
    growth += json(restored) - json(rec);
    records = { ...records, 'account.move': records['account.move'].map((move) => move.id === rec.id ? restored : move) };
    seen.records = records;
  }
  // Validate and persist the same server-derived historical coverage. The original
  // closing record remains the guard's `before` and any submitted edits remain in `rec`.
  for (const source of legacySources) {
    const frozen = freezeLegacyClosingRefs({ ...db, records }, source, { originalDb: db }).records;
    if (frozen !== records) growth += json(frozen['account.move']) - json(records['account.move']);
    records = frozen;
    seen.records = records;
  }
  const countedLocationDates = changed.some(([m]) => m === 'stock.location') ? countedLocationsInDiff(db, seen, changed) : null;
  for (const [model, rec] of changed) {
    const before = stored(model, rec.id);
    if (model === 'account.move' && !before && rec.reversed_entry_id) {
      const source = read(seen, 'account.move', rec.reversed_entry_id);
      if (source?.cash_basis_origin_move_id) {
        if (rec.cash_basis_origin_move_id !== source.cash_basis_origin_move_id) throw new Error('Cash-basis reversal requires its source origin');
        const oldInvoice = read(db, 'account.move', rec.cash_basis_origin_move_id);
        const newInvoice = read(seen, 'account.move', rec.cash_basis_origin_move_id);
        const active = (oldInvoice?.payments ?? []).filter((row) => row.cash_basis_move_id === source.id && !row.reversed);
        const undone = active.some((row) => (newInvoice?.payments ?? []).some((updated) => updated.id === row.id && updated.cash_basis_move_id === source.id && updated.reversed));
        const reversals = (seen.records['account.move'] ?? []).filter((entry) => entry.state === 'posted' && entry.reversed_entry_id === source.id);
        if (!undone || reversals.length !== 1) throw new Error('Cash-basis reversal requires one reversed settlement and one reversing entry');
      }
    }
    if (model === 'account.move' && !before && rec.cash_basis_origin_move_id && rec.tax_origin_move_id
      && !generatedMoves.has(rec.id) && !isTaxOriginReversal(seen, rec)) {
      throw new Error('System-generated status can only come from a generated accounting workflow');
    }
    if (model === 'account.move' && !before && rec.tax_origin_move_id != null
      && !(settlementOrigins.get(rec.id) ?? []).includes(rec.tax_origin_move_id) && !isTaxOriginReversal(seen, rec)) {
      throw new Error('Originator group of taxes must match the group tax that produced the tax line');
    }
    // An origin link only unlocks archived accounts for verified workflows: generated moves, server-rebuilt exchange
    // provenance, settlements recorded in this diff, and notes/reversals whose archived-account lines mirror the origin.
    const verifiedGenerated = generatedMoves.has(rec.id);
    const archivedOriginIds = model === 'account.move' ? [
      // Exchange provenance on new moves is rebuilt by the server above, never taken from the client.
      rec.fx_invoice_id,
      rec.fx_payment_move_id,
      ...(verifiedGenerated ? [
        rec.reversed_entry_id,
        rec.cash_basis_origin_move_id,
        rec.deferred_adjustment_of_id,
        rec.deferred_source_move_id,
        ...(rec.deferred_source_move_id ? [read(seen, 'account.move', rec.deferred_source_move_id)?.reversed_entry_id] : []),
      ] : []),
      ...(mirrorsOriginOnArchived(seen, rec, rec.reversed_entry_id, true) ? [rec.reversed_entry_id] : []),
      ...(mirrorsOriginOnArchived(seen, rec, rec.correction_of_id, true) ? [rec.correction_of_id] : []),
      ...(mirrorsOriginOnArchived(seen, rec, rec.debit_origin_id, false) ? [rec.debit_origin_id] : []),
      ...(settlementOrigins.get(rec.id) ?? []),
      // Move to Account / Change Period entries may book on a source account archived since only when verified against the workflow.
      ...(!before ? verifiedAutomaticEntryOrigins(seen, db, rec, changed) : []),
      ...(!before ? returnValuationOrigins(seen, db, rec) : []),
      ...((seen.records['account.fiscal.year'] ?? []).filter((y) => y.opening_move_id === rec.id).map((y) => y.closing_move_id)),
    ].filter(Number.isInteger) : [];
    const includeCashBasisTargets = model === 'account.move' && Boolean(rec.cash_basis_origin_move_id);
    // Keep specific authorization failures ahead of the generic locked-form error.
    let verifiedBankRewrite = false;
    if (model === 'account.move' && before && bankStatementRewriteAllowed(seen, before, rec, baseCtx)) {
      const oldLine = (db.records['account.bank.statement.line'] ?? []).find((line) => line.bank_move_id === rec.id);
      const newLine = oldLine && read(seen, 'account.bank.statement.line', oldLine.id);
      const checkedLine = newLine && { ...newLine, running_balance: oldLine.running_balance };
      verifiedBankRewrite = Boolean(checkedLine && !validate('account.bank.statement.line', checkedLine, seen, false, oldLine)
        && !models['account.bank.statement.line'].guard?.(seen, oldLine, checkedLine, { ...baseCtx, ...cashDiffSync.ctx }));
    }
    const err = validate(model, rec, seen, !before, before) ?? propertiesGuard(seen, model, before, rec, baseCtx)
      ?? authorityRules[model]?.(seen, before, rec, { isAdmin, login, name: author })
      ?? models[model].guard?.(seen, before, rec, { ...baseCtx, ...cashDiffSync.ctx, settings: isAdmin ? d.settings : null, archivedOriginIds, includeCashBasisTargets, verifiedBankRewrite, countedLocationDates }, submittedByRecord.get(`${model}:${rec.id}`));
    if (err) throw new Error(err);
    if (model === 'account.return' && before && ['new', 'reviewed'].includes(before.state) && ['submitted', 'paid'].includes(rec.state)) {
      const closingIds = new Set(rec.closing_move_ids ?? []);
      records = { ...records, 'account.move': (records['account.move'] ?? []).map((move) => {
        if (!closingIds.has(move.id)) return move;
        const open = taxClosingSpec(seen, { ...rec, state: 'reviewed', closing_advance_snapshot: null, closing_advance_account_id: null, closing_advance_amount: 0 }, move.company_id ?? 1);
        const canonical = { ...move, tax_closing_lines: open.sourceRefs };
        growth += json(canonical) - json(move);
        return canonical;
      }) };
      seen.records = records;
    }
    if (model === 'account.journal') {
      const submitted = submittedByRecord.get(`${model}:${rec.id}`);
      const nextDb = syncJournalMethodLines({ ...db, records, seq: stagedSeq }, rec, submitted, before);
      records = nextDb.records;
      stagedSeq = nextDb.seq;
      seen.records = records;
    }
    if (model === 'account.bank.statement') {
      const submitted = submittedByRecord.get(`${model}:${rec.id}`);
      if (submitted && Object.hasOwn(submitted, 'line_ids')) {
        const nextDb = syncStatementLines({ ...db, records, seq: stagedSeq }, rec, submitted.line_ids, before);
        records = nextDb.records;
        stagedSeq = nextDb.seq;
        seen.records = records;
      }
    }
    if (model === 'res.bank') {
      const nextDb = syncLinkedPartnerBanks({ ...db, records, seq: stagedSeq }, rec, before);
      growth += json(nextDb.records['res.partner.bank']) - json(records['res.partner.bank']);
      records = nextDb.records;
      stagedSeq = nextDb.seq;
      seen.records = records;
    }
    // A vendor's purchase currency moves its pricelist rows on the server too, as the ORM write does (rows the
    // client already sent with the new currency are left as they are).
    if (model === 'res.partner' && rec.purchase_currency_lines !== before?.purchase_currency_lines) {
      const nextDb = propagatePurchaseCurrency({ ...db, records, seq: stagedSeq }, rec, before);
      if (nextDb.records !== records) {
        growth += json(nextDb.records['product.supplierinfo']) - json(records['product.supplierinfo']);
        records = nextDb.records;
        seen.records = records;
      }
    }
    // A company's shipping policy reaches its operation types on the server too, except those sent with their own.
    if (model === 'res.company' && before && rec.picking_policy !== before.picking_policy) {
      const sent = new Set((d.upserts?.['stock.picking.type'] ?? []).map((type) => type?.id));
      const nextDb = propagateShippingPolicy({ ...db, records, seq: stagedSeq }, rec, before, sent);
      if (nextDb.records !== records) {
        growth += json(nextDb.records['stock.picking.type']) - json(records['stock.picking.type']);
        records = nextDb.records;
        seen.records = records;
      }
    }
    if ((model === 'sale.order' || model === 'purchase.order') && before) {
      const sent = new Set((d.upserts?.['stock.picking'] ?? []).map((p) => p?.id));
      const curDb = { ...db, records, seq: stagedSeq };
      const nextDb = model === 'sale.order'
        ? propagateSaleDeadlines(curDb, rec, before, sent)
        : propagatePurchaseDeadlines(curDb, rec, before, sent, { moveScheduled: true });
      if (nextDb.records !== records) {
        growth += json(nextDb.records['stock.picking']) - json(records['stock.picking']);
        records = nextDb.records;
        seen.records = records;
      }
    }
    if (model === 'res.company' && !before && !uninstalled?.has('account.followup.level') && !uninstalled?.has('mail.template')) {
      const nextDb = ensureFollowUpLevels({ ...db, records, seq: stagedSeq }, rec.id);
      if (nextDb.records !== records) {
        for (const provisionedModel of ['mail.template', 'account.followup.level']) {
          const added = (nextDb.records[provisionedModel] ?? []).filter(
            (r) => !(records[provisionedModel] ?? []).some((prev) => prev.id === r.id),
          );
          growth += added.reduce((sum, r) => sum + json(r) + 1, 0);
        }
        records = nextDb.records;
        stagedSeq = nextDb.seq;
        seen.records = records;
      }
    }
    if (model === 'account.return' && before && (rec.company_id ?? 1) !== (before.company_id ?? 1) && records['account.audit.account.status']) {
      const targetCompanyId = rec.company_id ?? 1;
      let statusUpdated = false;
      let statusDelta = 0;
      const nextStatuses = records['account.audit.account.status'].map((s) => {
        if (s.audit_id !== rec.id || (s.company_id ?? 1) === targetCompanyId) return s;
        const updated = { ...s, company_id: targetCompanyId };
        statusDelta += json(updated) - json(s);
        statusUpdated = true;
        return updated;
      });
      if (statusUpdated) {
        growth += statusDelta;
        records = { ...records, 'account.audit.account.status': nextStatuses };
        seen.records = records;
      }
    }
    if (model === 'account.move') {
      const generated = generatedMoves.has(rec.id);
      if (rec.state === 'posted' && before?.state !== 'posted') {
        checkMandatoryPlans(seen, rec, { systemGenerated: generated });
      }
    }
  }
  const sentRoutes = Array.isArray(d.upserts?.['stock.route']) ? d.upserts['stock.route'] : [];
  for (const [model, rec] of changed) {
    if (model !== 'stock.warehouse') continue;
    const currentWh = (records['stock.warehouse'] ?? []).find((w) => w.id === rec.id);
    if (!currentWh) continue;
    const nextDb = syncWarehouseResupplyRoutes({ ...db, records, seq: stagedSeq }, currentWh, stored(model, rec.id), sentRoutes);
    if (nextDb.records !== records) {
      growth += ['stock.route', 'stock.rule', 'stock.location'].reduce((sum, m) => sum + json(nextDb.records[m]) - json(records[m]), 0);
      records = nextDb.records;
      stagedSeq = nextDb.seq;
      seen.records = records;
    }
  }
  // A warehouse's generated routes and rules follow its steps on the server too, for a client that did not send them.
  for (const [model, rec] of changed) {
    if (model !== 'stock.warehouse') continue;
    const nextDb = ensureWarehouseRoutes({ ...db, records, seq: stagedSeq }, rec.id, stored(model, rec.id));
    if (nextDb.records !== records) {
      growth += ['stock.route', 'stock.rule', 'stock.warehouse', 'stock.location'].reduce((sum, m) => sum + json(nextDb.records[m]) - json(records[m]), 0);
      records = nextDb.records;
      stagedSeq = nextDb.seq;
      seen.records = records;
    }
  }
  const transitError = changed.some(([model]) => model === 'stock.quant' || model === 'stock.picking') ? transitStockError(db, { ...db, records }) : null;
  if (transitError) throw new Error(transitError);
  if (generatedMoves.size) {
    const generatedRecords = new Map((records['account.move'] ?? []).filter((move) => generatedMoves.has(move.id)).map((move) => [move.id, { ...move, system_generated: true }]));
    for (const [id, marked] of generatedRecords) {
      const before = (records['account.move'] ?? []).find((move) => move.id === id);
      growth += json(marked) - json(before);
    }
    records = { ...records, 'account.move': (records['account.move'] ?? []).map((move) => generatedRecords.get(move.id) ?? move) };
  }
  if (cashDiffSync.verifiedIds.size) {
    const cashDiffRecords = new Map((records['account.bank.statement.line'] ?? []).filter((line) => cashDiffSync.verifiedIds.has(line.id)).map((line) => [line.id, { ...line, is_cash_difference: true }]));
    for (const [id, marked] of cashDiffRecords) {
      const before = (records['account.bank.statement.line'] ?? []).find((line) => line.id === id);
      growth += json(marked) - json(before);
    }
    records = { ...records, 'account.bank.statement.line': (records['account.bank.statement.line'] ?? []).map((line) => cashDiffRecords.get(line.id) ?? line) };
  }
  const numbered = uniqueNumbers(records, d.upserts, db.records, marks);
  for (const [model, id] of numbered.renamed) {
    growth += json(numbered.records[model].find((r) => r.id === id)) - json(records[model].find((r) => r.id === id));
  }
  records = renameTransferReferences(numbered.records, numbered.renamed);
  for (const model of ['stock.valuation.layer', 'account.move']) {
    if (records[model] !== numbered.records[model]) growth += json(records[model]) - json(numbered.records[model]);
  }
  const allDeletes = Object.fromEntries(
    Object.entries(d.deletes ?? {}).map(([m, ids]) => [m, new Set(Array.isArray(ids) ? ids : [])])
  );
  const stagedRecords = Object.fromEntries(
    Object.entries(records).map(([m, recs]) => [m, recs.filter((r) => !allDeletes[m]?.has(r.id))])
  );
  for (const [model, ids] of Object.entries(d.deletes ?? {})) {
    check(model);
    if (!Array.isArray(ids)) throw new Error(`Invalid ${model} ids`);
    const drop = new Set(ids);
    // Judge deletes on the stored version too, so a diff cannot first rewrite a record into a deletable one.
    const blocked = [...(db.records[model] ?? []), ...(records[model] ?? [])].filter((r) => drop.has(r.id)).map((r) => companyError(model, r) ?? models[model].protectDelete?.(db, r, { ...db, records: stagedRecords }, { ...baseCtx, finalRecords: stagedRecords })).find(Boolean);
    if (blocked) throw new Error(blocked);
    const unauthorized = (db.records[model] ?? []).filter((r) => drop.has(r.id)).map((r) => authorityDeleteRules[model]?.(db, r, { isAdmin, login, name: author })).find(Boolean);
    if (unauthorized) throw new Error(unauthorized);
    growth -= (records[model] ?? []).filter((r) => drop.has(r.id)).reduce((n, r) => n + json(r) + 1, 0);
    if (model === 'account.journal') {
      for (const id of ids) {
        const journal = (db.records['account.journal'] ?? []).find((j) => j.id === id);
        if (journal) {
          const nextDb = unlinkJournalMethodLines({ ...db, records, seq: stagedSeq }, journal);
          records = nextDb.records;
          stagedSeq = nextDb.seq;
        }
      }
    }
    if (model === 'account.account' && records['account.account.fiscal.rate']) {
      const removedRates = records['account.account.fiscal.rate'].filter((r) => drop.has(r.account_id));
      if (removedRates.length) {
        growth -= removedRates.reduce((n, r) => n + json(r) + 1, 0);
        records = {
          ...records,
          'account.account.fiscal.rate': records['account.account.fiscal.rate'].filter((r) => !drop.has(r.account_id)),
        };
      }
    }
    if ((model === 'account.account' || model === 'account.return') && (db.records['account.audit.account.status'] || records['account.audit.account.status'])) {
      const fk = model === 'account.account' ? 'account_id' : 'audit_id';
      const candidateStatuses = [...(db.records['account.audit.account.status'] ?? []), ...(records['account.audit.account.status'] ?? [])]
        .filter((r) => drop.has(r[fk]));
      const statusBlocked = candidateStatuses.map((r) => (
        companyError('account.audit.account.status', r)
        ?? models['account.audit.account.status'].protectDelete?.(db, r, { ...db, records: stagedRecords }, { ...baseCtx, finalRecords: stagedRecords })
        ?? authorityDeleteRules['account.audit.account.status']?.(db, r, { isAdmin, login, name: author })
      )).find(Boolean);
      if (statusBlocked) throw new Error(statusBlocked);
      const removedStatuses = (records['account.audit.account.status'] ?? []).filter((r) => drop.has(r[fk]));
      if (removedStatuses.length) {
        growth -= removedStatuses.reduce((n, r) => n + json(r) + 1, 0);
        records = {
          ...records,
          'account.audit.account.status': records['account.audit.account.status'].filter((r) => !drop.has(r[fk])),
        };
      }
    }
    if (model === 'account.report') {
      const droppedLineIds = new Set((records['account.report.line'] ?? []).filter((line) => drop.has(line.report_id)).map((line) => line.id));
      records = {
        ...records,
        ...(records['account.report.line'] ? { 'account.report.line': records['account.report.line'].filter((line) => !drop.has(line.report_id)) } : {}),
        ...(records['account.report.expression'] ? { 'account.report.expression': records['account.report.expression'].filter((expr) => !droppedLineIds.has(expr.report_line_id)) } : {}),
        ...(records['account.report.column'] ? { 'account.report.column': records['account.report.column'].filter((col) => !drop.has(col.report_id)) } : {}),
        ...(records['account.report.filter'] ? { 'account.report.filter': records['account.report.filter'].filter((flt) => !drop.has(flt.report_id)) } : {}),
      };
    }
    if (model in records) records = { ...records, [model]: records[model].filter((r) => !drop.has(r.id)) };
  }
  if (d.upserts?.['account.account'] || d.upserts?.['account.group'] || d.deletes?.['account.group']) {
    records = recomputeAccountGroups({ ...db, records }).records;
  }
  // Whole-record rules that look across models run once every change is in place.
  const final = { ...db, records };
  const invariantCtx = { ...baseCtx, secureOwnershipCache: {} };
  for (const [model, recs] of Object.entries(d.upserts ?? {})) {
    const stored = byId(db.records[model]);
    const kept = byId(records[model]);
    for (const raw of recs) {
      const rec = kept.get(raw.id);
      const err = rec && models[model].invariant?.(final, rec, stored.get(rec.id) ?? null, db, invariantCtx);
      if (err) throw new Error(err);
    }
  }
  // Referential integrity, on the result: nothing may still point at a deleted record, and changed links must
  // point at records that exist.
  for (const [model, ids] of Object.entries(d.deletes ?? {})) {
    const used = referenceTo({ records }, model, ids, baseCtx);
    if (used) throw new Error(`Cannot delete ${models[model].label}: still used by ${used}`);
  }
  const missing = danglingLink(records, d.upserts ?? {}, db.records);
  if (missing) throw new Error(missing);
  // Id counters follow the records actually stored; the client's own counters (d.seq) are ignored so they cannot be poisoned.
  const seq = { ...db.seq, ...stagedSeq };
  for (const model of new Set([...Object.keys(d.upserts ?? {}), 'account.payment.method.line', 'account.bank.statement.line'])) seq[model] = Math.max(seq[model] ?? 0, maxId(records[model]));
  const known = new Set(db.messages.map((m) => m.id));
  const afterDb = { ...db, records };
  const protectedPartnerMsgIds = new Set(
    db.messages
      .filter((m) => m.model === 'res.partner' && (isProtectedAuditMessage(m, db) || isProtectedAuditMessage(m, afterDb)))
      .map((m) => m.id),
  );
  const auditRecords = new Map();
  const kept = new Set(db.messages.filter((m) => {
    if (m.model === 'res.partner') return protectedPartnerMsgIds.has(m.id);
    if (isProtectedAuditMessage(m, db) && (m.model !== 'account.move' || !isAdmin)) return true;
    if (!models[m.model]?.audited) return false;
    if (!auditRecords.has(m.model)) auditRecords.set(m.model, byId(db.records[m.model]));
    const record = auditRecords.get(m.model).get(m.res_id);
    // Deleted moves retain their original company on each chatter message.
    return models[m.model].audited(db, record ?? { company_id: m.company_id });
  }).map((m) => m.id));
  // A limited user may only comment on a record that exists in the result and that they can see.
  const onVisibleRecord = (m) => {
    if (!companies) return true;
    const now = (records[m.model] ?? []).find((r) => r.id === m.res_id);
    return !!now && !companyError(m.model, storedRecord(m.model, m.res_id), now);
  };
  const removedVisibleRecord = (m) => {
    const old = storedRecord(m.model, m.res_id);
    return old && (d.deletes?.[m.model] ?? []).includes(m.res_id) && !companyError(m.model, old);
  };
  const hiddenMessages = new Set(db.messages.filter((m) => !onVisibleRecord(m) && !removedVisibleRecord(m)).map((m) => m.id));
  if (companies) {
    for (const m of db.messages) {
      if ((m.company_id && !companies.has(m.company_id))
        || (Array.isArray(m.company_ids) && m.company_ids.length && !m.company_ids.some((id) => companies.has(id)))) {
        hiddenMessages.add(m.id);
      }
    }
  }
  const modelOf = new Map(db.messages.map((m) => [m.id, m.model]));
  const removedCandidates = (Array.isArray(d.removedMessages) ? d.removedMessages : [])
    .filter((id) => !hiddenMessages.has(id) && (!allowed || allowed.has(modelOf.get(id))));
  if (removedCandidates.some((id) => protectedPartnerMsgIds.has(id))) {
    throw new Error('Tracking messages of audited partners cannot be edited or deleted');
  }
  const removed = new Set(removedCandidates.filter((id) => !kept.has(id)));
  const incoming = (Array.isArray(d.messages) ? d.messages : [])
    .map(cleanMessage)
    .filter((m) => m && !known.has(m.id) && (!allowed || allowed.has(m.model)) && (onVisibleRecord(m) || removedVisibleRecord(m)))
    // Who and when come from the server: a client cannot backdate a chatter entry or sign it as someone else.
    .map((m) => {
      const storedRec = storedRecord(m.model, m.res_id);
      const finalRec = (records[m.model] ?? []).find((r) => r.id === m.res_id);
      const record = finalRec ?? storedRec;
      const source = m.source_model && (records[m.source_model] ?? []).find((r) => r.id === m.source_id);
      if (m.source_model && (!source || m.model !== 'res.partner' || source.partner_id !== m.res_id || companyError(m.source_model, storedRecord(m.source_model, m.source_id), source))) throw new Error('Invalid message source');
      const wasUpserted = Boolean((d.upserts?.[m.model] ?? []).some((u) => u.id === m.res_id));
      const verified = stripUnverifiedTrackingFields(m, db, afterDb, finalRec, storedRec, wasUpserted);
      if (!verified) return null;
      const partnerAudit = m.model === 'res.partner' && messageKind(verified.kind) === 'tracking' && !source
        ? partnerAuditMeta(db, m.res_id, afterDb)
        : null;
      return { ...verified, ...(source ? { company_id: source.company_id ?? 1 } : partnerAudit ? partnerAudit : record && !SHARED_MODELS.has(m.model) ? { company_id: record.company_id || 1 } : m.model === 'account.account' && Number.isInteger(record?.company_id) && record.company_id > 0 ? { company_id: record.company_id } : {}), author: author ?? m.author, date: author ? new Date().toISOString() : m.date };
    })
    .filter(Boolean);
  // Company details, installed apps and Studio fields are admin-only; selections and favorites are not.
  const s = d.settings && typeof d.settings === 'object' ? d.settings : null;
  if (isAdmin && s && s.analytic_project_plan_id != null && s.analytic_project_plan_id !== db.settings?.analytic_project_plan_id) {
    const error = projectPlanSettingError({ ...db, records }, s.analytic_project_plan_id);
    if (error) throw new Error(error);
  }
  const company = s && ('current_company_id' in s || 'allowed_company_ids' in s)
    ? setCompanies({ ...db, records }, { current: s.current_company_id, allowed: s.allowed_company_ids }).settings : null;
  const invFeaturePatch = isAdmin && s ? Object.fromEntries(INVENTORY_FEATURE_KEYS.filter((k) => typeof s[k] === 'boolean').map((k) => [k, s[k]])) : {};
  const resolvedInvFeatures = Object.keys(invFeaturePatch).length ? resolveInventoryFeaturePatch({ ...db, records }, invFeaturePatch, { checkWarehouses: db.settings.group_stock_multi_locations !== false }) : {};
  let settings = !s ? db.settings : {
    ...db.settings,
    ...(company ? { current_company_id: company.current_company_id, allowed_company_ids: company.allowed_company_ids } : {}),
    favorites: s.favorites === undefined ? db.settings.favorites : cleanFavorites(s.favorites, db.settings.favorites),
    ...(isAdmin ? {
      ...(Number.isSafeInteger(s.analytic_project_plan_id) ? { analytic_project_plan_id: s.analytic_project_plan_id } : {}),
      company: String(s.company ?? db.settings.company).slice(0, 200),
      currency: /^[A-Z]{3}$/.test(s.currency ?? '') ? s.currency : (() => {
        try {
          return companyCurrencyRecord(db, null).name;
        } catch {
          return db.settings.currency;
        }
      })(),
      ...(typeof s.group_warning_purchase === 'boolean' ? { group_warning_purchase: s.group_warning_purchase } : {}),
      ...(typeof s.group_send_reminder === 'boolean' ? { group_send_reminder: s.group_send_reminder } : {}),
      companies: Array.isArray(s.companies)
        ? s.companies.filter((c) => c && Number.isInteger(c.id) && c.id > 0 && typeof c.name === 'string').slice(0, 20)
          .map((c) => ({ id: c.id, name: c.name.slice(0, 200), currency: /^[A-Z]{3}$/.test(c.currency ?? '') ? c.currency : 'USD' }))
        : db.settings.companies,
      uninstalled: Array.isArray(s.uninstalled) ? s.uninstalled.filter((x) => typeof x === 'string').slice(0, 200) : db.settings.uninstalled,
      customFields: Array.isArray(s.customFields) ? s.customFields.map(cleanCustomField).filter(Boolean).slice(0, 500) : db.settings.customFields,
      ...(typeof s.group_warning_sale === 'boolean' ? { group_warning_sale: s.group_warning_sale } : {}),
      ...(typeof s.invoice_cash_rounding_enabled === 'boolean' ? { invoice_cash_rounding_enabled: s.invoice_cash_rounding_enabled } : {}),
      ...resolvedInvFeatures,
    } : {}),
  };
  if (!settings.analytic_project_plan_id) {
    const autoProjectId = projectPlanId(db) ?? projectPlanId({ ...db, records, settings });
    if (autoProjectId) settings = { ...settings, analytic_project_plan_id: autoProjectId };
  }
  installCustomFields(settings.customFields);
  const deletedAccountCompany = new Map(
    (d.deletes?.['account.account'] ?? [])
      .map((id) => [id, storedRecord('account.account', id)?.company_id])
      .filter(([, cid]) => Number.isInteger(cid) && cid > 0),
  );
  const existingMessages = db.messages
    .filter((m) => !removed.has(m.id))
    .map((m) => {
      if (m.model === 'account.account' && !(Number.isInteger(m.company_id) && m.company_id > 0) && deletedAccountCompany.has(m.res_id)) {
        const nextMessage = { ...m, company_id: deletedAccountCompany.get(m.res_id) };
        growth += json(nextMessage) - json(m);
        return nextMessage;
      }
      return m;
    });
  let next = { ...db, records, seq, settings, numbering: highWater(marks, records), messages: [...existingMessages, ...incoming] };
  // The audit trail shows the number the server finally gave, not only the one the browser proposed.
  for (const [model, id, from, to] of [...numbered.renamed, ...batchRenamed, ...(d.sequenceRenamed ?? [])]) {
    const record = (next.records[model] ?? []).find((r) => r.id === id);
    if (models[model].audited?.(next, record)) next = postTracking(next, model, id, `Number: ${from} → ${to} (assigned by the server)`, author);
  }
  growth += next.messages.slice(db.messages.length - db.messages.filter((m) => removed.has(m.id)).length).reduce((n, m) => n + json(m) + 1, 0) - db.messages.filter((m) => removed.has(m.id)).reduce((n, m) => n + json(m) + 1, 0);
  if (settings !== db.settings) growth += json(settings) - json(db.settings);
  if (seq !== db.seq) growth += json(seq) - json(db.seq);
  growth += json(next.numbering) - json(db.numbering) + (db.numbering === undefined ? json('numbering') + 1 : 0);
  const size = dbSize(db) + growth;
  if (size > MAX_DB_CHARS) throw new Error('Database size limit reached');
  sizes.set(next, size);
  return next;
}
