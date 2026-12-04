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
 * cash legs of the source moves with the amount every move contributes to the clicked amount.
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
  const cashItems = journalItems(db, { from, to, company_id, reviewMode })
    .filter((item) => moveAmounts.has(item.move_id) && read(db, 'account.account', item.account_id)?.account_type === 'asset_cash');
  const legsByMove = new Map();
  for (const item of cashItems) {
    if (!legsByMove.has(item.move_id)) legsByMove.set(item.move_id, []);
    legsByMove.get(item.move_id).push(item);
  }
  const items = [];
  for (const [moveId, legs] of legsByMove) {
    const weights = legs.map((leg) => Math.abs((Number(leg.debit) || 0) - (Number(leg.credit) || 0)));
    const shares = splitAmount(moveAmounts.get(moveId) ?? 0, weights);
    legs.forEach((leg, index) => items.push({ ...leg, drill_amount: shares[index] }));
  }
  // The drill totals exactly the clicked amount, so the last item carries the rounding remainder.
  const reportTotal = round(lines.reduce((sum, line) => sum + line.amount, 0));
  if (items.length) {
    const before = round(items.slice(0, -1).reduce((sum, item) => sum + item.drill_amount, 0));
    items[items.length - 1].drill_amount = round(reportTotal - before);
  }
  return {
    items,
    moveIds: [...moveAmounts.keys()],
    total: round(items.reduce((sum, item) => sum + item.drill_amount, 0)),
    reportTotal,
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
