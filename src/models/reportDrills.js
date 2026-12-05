// Drill-downs turning a clicked report amount into the journal items that make it up.
import { read } from '../orm.js';
import { round } from '../money.js';
import { cashFlow } from './reports.js';
import { cashFlowIndirect } from './cashFlowIndirect.js';
import { journalItems } from './ledger.js';

/** Split an amount over the items of one move, keeping the sum exact. */
function splitAmount(amount, weights) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let assigned = 0;
  return weights.map((weight, index) => {
    const share = index === weights.length - 1
      ? round(amount - assigned)
      : (total ? round((weight / total) * amount) : 0);
    assigned = round(assigned + share);
    return share;
  });
}

/**
 * Journal items behind a direct cash flow amount.
 *
 * The direct method attributes each cash movement to its counterpart accounts, so the drill lists the
 * cash legs of the source moves with the amount every move contributes to the clicked amount. A source
 * move without a cash leg of its own stays unmatched: the drill reports it instead of hiding it.
 */
export function cashFlowDirectDrill(db, { from, to, company_id, analyticAccountIds, reviewMode, accountId, section } = {}) {
  const report = cashFlow(db, { from, to, company_id, analyticAccountIds, reviewMode, includeSources: true });
  const lines = report.lines.filter((line) => (!accountId || line.account.id === accountId) && (!section || line.section === section));
  const moveAmounts = new Map();
  for (const line of lines) {
    for (const [moveId, amount] of Object.entries(line.sourceMoveAmounts ?? {})) {
      const id = Number(moveId);
      moveAmounts.set(id, round((moveAmounts.get(id) ?? 0) + Number(amount)));
    }
  }
  // The cash legs are the ones of the attributed moves, without the report date range: an advance
  // posted before the period can be applied inside it, and its cash leg still explains the amount.
  const cashItems = journalItems(db, { company_id, reviewMode })
    .filter((item) => moveAmounts.has(item.move_id) && read(db, 'account.account', item.account_id)?.account_type === 'asset_cash');
  const legsByMove = new Map();
  for (const item of cashItems) {
    // A cash line without movement explains no contribution of its move.
    if (Math.abs((Number(item.debit) || 0) - (Number(item.credit) || 0)) <= 1e-9) continue;
    if (!legsByMove.has(item.move_id)) legsByMove.set(item.move_id, []);
    legsByMove.get(item.move_id).push(item);
  }
  const items = [];
  for (const [moveId, legs] of legsByMove) {
    const weights = legs.map((leg) => Math.abs((Number(leg.debit) || 0) - (Number(leg.credit) || 0)));
    const shares = splitAmount(moveAmounts.get(moveId) ?? 0, weights);
    legs.forEach((leg, index) => items.push({ ...leg, drill_amount: shares[index] }));
  }
  const reportTotal = round(lines.reduce((sum, line) => sum + line.amount, 0));
  const computedTotal = round(items.reduce((sum, item) => sum + item.drill_amount, 0));
  const unmatchedMoveIds = [...moveAmounts.keys()].filter((moveId) => !legsByMove.has(moveId));
  // Only a rounding remainder of a cent or less is absorbed when every source move has a cash leg.
  const difference = round(reportTotal - computedTotal);
  if (unmatchedMoveIds.length === 0 && items.length && Math.abs(difference) > 0 && Math.abs(difference) <= 0.01) {
    items[items.length - 1].drill_amount = round(items[items.length - 1].drill_amount + difference);
  }
  const total = round(items.reduce((sum, item) => sum + item.drill_amount, 0));
  return {
    items,
    moveIds: [...moveAmounts.keys()],
    total,
    reportTotal,
    exact: Math.abs(round(reportTotal - total)) <= 0.01 && unmatchedMoveIds.length === 0,
    unmatchedMoveIds,
  };
}

/**
 * Journal items behind an indirect cash flow amount, with the amount each item contributes.
 *
 * Only lines whose items add up to the displayed amount are drillable: a residual line without items
 * (unreconciled cash movements) keeps its amount out of the drill.
 */
export function cashFlowIndirectDrill(db, { from, to, company_id, analyticAccountIds, reviewMode, code } = {}) {
  const report = cashFlowIndirect(db, { from, to, company_id, analyticAccountIds, reviewMode, includeSources: true });
  const drill = report.drills?.get(code) ?? null;
  if (!drill) return { items: [], total: 0, exact: false, amount: report.byCode[code] ?? 0 };
  return {
    items: drill.items.map((entry) => ({ ...entry.item, drill_amount: entry.amount })),
    total: drill.total,
    exact: drill.exact,
    amount: report.byCode[code] ?? 0,
  };
}
