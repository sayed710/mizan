import { computeLineTaxes, taxRepartitionSplits } from './taxes.js';
import { companyRoundingMethod, subtotal } from './common.js';
import { moveToCompany } from './ledger.js';
import { companyCurrencyRecord, documentCurrency, roundCurrency } from '../money.js';

/** Purchase tax allocated to an asset account from the saved bill-line snapshot. */
export function nonDeductibleBillLineTax(db, move, line, accountId) {
  if (!move || !line || move.move_type !== 'in_invoice') return 0;
  const currency = documentCurrency(db, move);
  const computed = computeLineTaxes(line, { currency, roundingMethod: companyRoundingMethod(db, move.company_id), side: 'invoice' });
  const amount = computed.taxes.reduce((sum, tax) => {
    const { explicit, splits } = taxRepartitionSplits(tax, line, 'invoice', currency);
    return sum + splits.reduce((total, split) => total + (explicit && (!split.row.account_id || split.row.account_id === accountId) ? split.amount : 0), 0);
  }, 0);
  return moveToCompany(db, move, amount);
}

/** Remaining tax share after posted refunds identifying this bill line. */
export function remainingBillLineTax(db, move, line, accountId) {
  const original = nonDeductibleBillLineTax(db, move, line, accountId);
  const base = Math.abs(subtotal(line, db));
  if (!base || !original || line.line_id == null) return original;
  const refunded = (db.records['account.move'] ?? []).filter((m) => m.state === 'posted' && m.move_type === 'in_refund' && m.reversed_entry_id === move.id).flatMap((m) => m.invoice_line_ids ?? []).filter((item) => item.source_line_id != null && String(item.source_line_id) === String(line.line_id)).reduce((sum, item) => sum + Math.abs(subtotal(item, db)), 0);
  return roundCurrency(original * Math.max(0, 1 - refunded / base), companyCurrencyRecord(db, move.company_id ?? 1));
}

// Durable references to journal items, which are embedded in account moves.
export function assetSourceItems(asset) {
  if (Array.isArray(asset.original_move_line_ids) && asset.original_move_line_ids.length) return asset.original_move_line_ids;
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
    const base = line ? Math.abs(subtotal(line, db)) : 0;
    if (!base || line.line_id == null) return sum;
    const refunded = refunds.flatMap((m) => m.invoice_line_ids ?? []).filter((l) => l.source_line_id != null && String(l.source_line_id) === String(line.line_id)).reduce((n, l) => n + Math.abs(subtotal(l, db)), 0);
    return sum + roundCurrency(Number(source.amount || 0) * Math.min(1, refunded / base), companyCurrencyRecord(db, move.company_id ?? 1));
  }, 0);
}
