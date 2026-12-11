import { compareConfigurableReport } from './configurableReports.js';

const keyOf = (line) => line?.id != null ? `id:${line.id}` : `code:${line?.code ?? line?.inline_code ?? ''}`;

/** Evaluate balance for the selected period and whole company scope, independently of displayed columns and buckets. */
export function budgetActuals(db, report, period, options = {}) {
  const diagnostics = [];
  const result = compareConfigurableReport(db, report, [period], period, null, {
    ...options, reportColumns: [], hideZeroLines: false, includeZeroRows: true, deferHideIfZero: true, allowUndefinedRatios: true, ratioDiagnostics: diagnostics,
  });
  const expressions = db.records?.['account.report.expression'] ?? [];
  const values = new Map();
  values.diagnostics = diagnostics;
  for (const line of result.rows) {
    const expression = expressions.find((item) => item.report_line_id === line.id && item.label === 'balance');
    const supported = line.id == null || (expression && (expression.figure_type ?? 'monetary') === 'monetary');
    const value = supported && typeof line.values?.[0] === 'number' && Number.isFinite(line.values[0]) ? line.values[0] : null;
    const accounts = new Map((line.accountRows ?? []).map((row) => [row.account.id, typeof row.values?.[0] === 'number' && Number.isFinite(row.values[0]) ? row.values[0] : null]));
    const breakdown = value != null && [...accounts.values()].every((amount) => amount != null)
      && Math.abs([...accounts.values()].reduce((sum, amount) => sum + amount, 0) - value) < 0.01;
    values.set(keyOf(line), { value, accounts, breakdown });
  }
  return values;
}

export function budgetActualFor(actuals, line, accountIds = null) {
  const entry = actuals?.get(keyOf(line));
  if (!entry || entry.value == null) return null;
  if (!accountIds) return entry.value;
  if (!entry.breakdown) return null;
  let total = 0;
  for (const id of accountIds) {
    const value = entry.accounts.has(id) ? entry.accounts.get(id) : 0;
    if (value == null) return null;
    total += value;
  }
  return total;
}
