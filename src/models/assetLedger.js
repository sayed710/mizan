import { allocateJournalSources, invoiceCurrencyRate, invoiceLines, invoiceTaxGroups } from './ledger.js';
import { companyCurrencyRecord, roundCurrency } from '../money.js';

/** Allocate the posted tax-group amount using the same grouped rounding as the ledger. */
function postedTaxByLine(db, move, accountId) {
  if (!move || move.state !== 'posted' || !['in_invoice', 'in_refund'].includes(move.move_type)) return new Map();
  const taxItems = (move.line_ids ?? []).filter((item) => item.account_id === accountId && item.tax_name && !item.tax_zero && !item.tax_grid_base);
  const totals = new Map();
  for (const item of taxItems) if (Array.isArray(item.asset_tax_sources)) {
    for (const source of item.asset_tax_sources) totals.set(source.index, (totals.get(source.index) ?? 0) + Number(source.amount || 0));
  }
  const available = taxItems.filter((item) => !Array.isArray(item.asset_tax_sources));
  if (!available.length) return totals;
  const groups = invoiceTaxGroups(db, move);
  const used = new Set();
  for (const group of groups) {
    if (group.account_id !== accountId) continue;
    const index = available.findIndex((item, i) => !used.has(i) && (item.tax_id ?? null) === (group.tax_id ?? null) && (item.group_tax_id ?? null) === (group.group_tax_id ?? null) && item.tax_name === group.tax_name && JSON.stringify([...(item.tax_tag_ids ?? [])].sort((a, b) => a - b)) === JSON.stringify(group.tax_tag_ids));
    if (index < 0) continue;
    used.add(index);
    const line = available[index];
    const amount = move.move_type === 'in_refund' ? Number(line.credit || 0) - Number(line.debit || 0) : Number(line.debit || 0) - Number(line.credit || 0);
    const shares = allocateJournalSources(amount, group.asset_sources ?? [], 1 / invoiceCurrencyRate(db, move), companyCurrencyRecord(db, move.company_id ?? 1));
    for (const share of shares) totals.set(share.index, (totals.get(share.index) ?? 0) + share.amount);
  }
  return totals;
}

export function nonDeductibleBillLineTax(db, move, line, accountId) {
  if (!move || !line || move.move_type !== 'in_invoice') return 0;
  const index = (move.invoice_line_ids ?? []).indexOf(line);
  return postedTaxByLine(db, move, accountId).get(index) ?? 0;
}

export function remainingBillLineTax(db, move, line, accountId) {
  const original = nonDeductibleBillLineTax(db, move, line, accountId);
  if (!original || line.line_id == null) return original;
  let credited = 0;
  for (const refund of (db.records['account.move'] ?? []).filter((m) => m.state === 'posted' && m.move_type === 'in_refund' && m.reversed_entry_id === move.id)) {
    const allocation = postedTaxByLine(db, refund, accountId);
    for (const [index, refundLine] of (refund.invoice_line_ids ?? []).entries()) {
      if (refundLine.source_line_id != null && String(refundLine.source_line_id) === String(line.line_id)) credited += allocation.get(index) ?? 0;
    }
  }
  return roundCurrency(Math.max(0, original - credited), companyCurrencyRecord(db, move.company_id ?? 1));
}

/** Posted base and tax credit attributed to one original invoice line. */
function refundLineCredits(db, billLine, refund, accountId) {
  if (!billLine || billLine.line_id == null || refund?.state !== 'posted' || refund.move_type !== 'in_refund') return { base: 0, tax: 0 };
  const taxes = postedTaxByLine(db, refund, accountId);
  let base = 0;
  let tax = 0;
  for (const [index, line] of (refund.invoice_line_ids ?? []).entries()) {
    if (line.source_line_id == null || String(line.source_line_id) !== String(billLine.line_id)) continue;
    for (const item of refund.line_ids ?? []) {
      if (item.account_id !== accountId || Number(item.credit || 0) <= 0) continue;
      base += (item.invoice_sources ?? []).filter((source) => source.index === index).reduce((sum, source) => sum + Number(source.amount || 0), 0);
    }
    tax += taxes.get(index) ?? 0;
  }
  return { base, tax };
}

export function refundLineAssetCredit(db, billLine, refund, accountId) {
  const { base, tax } = refundLineCredits(db, billLine, refund, accountId);
  return roundCurrency(base + tax, companyCurrencyRecord(db, refund?.company_id ?? 1));
}

// Durable references to journal items, which are embedded in account moves.
export function assetSourceItems(asset) {
  if (Array.isArray(asset.original_move_line_ids) && asset.original_move_line_ids.length) return asset.original_move_line_ids.filter((source) => source && typeof source === 'object' && Number.isSafeInteger(source.move_id) && source.move_id > 0 && typeof source.line_identity === 'string' && source.line_identity.length > 0);
  return asset.source_move_id && asset.source_line_identity
    ? [{ move_id: asset.source_move_id, line_identity: asset.source_line_identity }] : [];
}

export function sameAssetSource(a, b) {
  return a.move_id === b.move_id && a.line_identity === b.line_identity;
}

/** Tax for all invoice lines represented by one posted base journal item. */
export function sourceJournalItemTax(db, move, item) {
  if (move?.move_type !== 'in_invoice') return 0;
  return (item.invoice_sources ?? []).reduce((sum, source) => {
    const line = move.invoice_line_ids?.[source.index];
    return sum + (line ? remainingBillLineTax(db, move, line, item.account_id) : 0);
  }, 0);
}

/** Refunded company-currency base attributable to a posted source item. */
export function sourceJournalItemRefundedBase(db, move, item) {
  if (move?.move_type !== 'in_invoice') return 0;
  const refunds = (db.records['account.move'] ?? []).filter((m) => m.state === 'posted' && m.move_type === 'in_refund' && m.reversed_entry_id === move.id);
  return (item.invoice_sources ?? []).reduce((sum, source) => {
    const line = move.invoice_line_ids?.[source.index];
    if (!line || line.line_id == null) return sum;
    const refunded = refunds.reduce((n, refund) => n + refundLineCredits(db, line, refund, item.account_id).base, 0);
    return sum + roundCurrency(Math.min(Number(source.amount || 0), refunded), companyCurrencyRecord(db, move.company_id ?? 1));
  }, 0);
}

/** Posted credit notes already reflected in a source item's acquisition value. */
export function sourceJournalItemRefundMoveIds(db, move, item) {
  if (move?.move_type !== 'in_invoice') return [];
  const lines = (item.invoice_sources ?? []).map((source) => move.invoice_line_ids?.[source.index]).filter(Boolean);
  return (db.records['account.move'] ?? []).filter((refund) => refund.state === 'posted' && refund.move_type === 'in_refund' && refund.reversed_entry_id === move.id && lines.some((line) => refundLineAssetCredit(db, line, refund, item.account_id) > 0)).map((refund) => refund.id);
}

export const assetHasSourceMove = (asset, moveId) => asset?.source_move_id === moveId || assetSourceItems(asset ?? {}).some((source) => source.move_id === moveId);

export const ledgerModelAccounts = (model, main) => ({ account_depreciation_id: model?.account_depreciation_id ?? main?.account_depreciation_id ?? null, account_depreciation_expense_id: model?.account_depreciation_expense_id ?? main?.account_depreciation_expense_id ?? main?.account_expense_id ?? null });

/** Model-owned ledger schedule and accounting settings. */
export function ledgerModelSettings(model, main, defaultDate) {
  const period = model.method_period ?? '12';
  const computation = model.prorata_computation_type ?? (model.prorata ? 'daily_computation' : 'none');
  return {
    ...ledgerModelAccounts(model, main),
    ledger_group_id: model.ledger_group_id,
    ledger_journal_id: model.ledger_journal_id,
    method: model.method ?? 'linear', method_mode: model.method_mode ?? 'duration', method_rate: model.method_rate ?? 0.2,
    method_number: model.method_number ?? 5, method_period: period, method_progress_factor: model.method_progress_factor ?? 0.3,
    prorata_computation_type: computation, prorata: computation !== 'none',
    prorata_date: model.prorata_date || defaultDate(main.acquisition_date, period, computation),
    analytic_distribution: model.analytic_distribution ?? null,
  };
}

/** Verify freshly posted tax allocations against server-derived journal lines. */
export function assetTaxSourceError(db, before, move) {
  if (move?.state !== 'posted' || before?.state === 'posted' || !['in_invoice', 'in_refund'].includes(move.move_type)) return null;
  const signature = (lines) => JSON.stringify(lines.filter((line) => Array.isArray(line.asset_tax_sources)).map((line) => ({
    account_id: line.account_id, tax_id: line.tax_id ?? null, group_tax_id: line.group_tax_id ?? null,
    debit: Number(line.debit) || 0, credit: Number(line.credit) || 0, sources: line.asset_tax_sources,
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  return signature(move.line_ids ?? []) === signature(invoiceLines(db, move)) ? null : 'Invalid asset tax source allocation';
}
