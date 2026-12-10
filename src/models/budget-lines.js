// Budget amounts of report lines, shared by the report screen and the PDF export.
import { round } from '../money.js';
import { accountCodePredicate, aggregationReferences, domainAccountPredicate, evaluateAggregation, matchesReportAccount, periodAccountBalances } from './reportEngine.js';
import { read } from '../orm.js';

/** Planned amount of a budget for the accounts of a report line. */
export function budgetAmount(budget, accountRows = []) {
  return accountRows.reduce((sum, row) => sum + (budget.byAccount.get(row.account.id) ?? 0), 0);
}

/** Resolve the saved balance expression for a displayed report line, if any. */
export function savedBalanceExpression(db, line) {
  if (line?.expression) return line.expression;
  if (!db || line?.id == null) return null;
  return (db.records?.['account.report.expression'] ?? []).find((expr) => expr.report_line_id === line.id && expr.label === 'balance') ?? null;
}

/** The account type a Profit and Loss leaf line selects, when it selects a single type. */
export function lineAccountType(line, db = null) {
  const expr = savedBalanceExpression(db, line);
  if (expr?.engine === 'domain') {
    try {
      const domain = JSON.parse(expr.formula);
      if (Array.isArray(domain) && domain.length === 1 && domain[0]?.[0] === 'account_type' && domain[0]?.[1] === '=') {
        return domain[0][2] ?? null;
      }
    } catch { return null; }
    return null;
  }
  const formula = String(line?.formula ?? '').trim();
  return /^type:[a-z_]+$/.test(formula) ? formula.slice(5) : null;
}

/** Resolve an account-level factor function from a displayed line's saved formula, or null for aggregation/other lines. */
export function lineAccountFactor(db, line) {
  const expr = savedBalanceExpression(db, line);
  if (expr) {
    if (expr.engine === 'domain') {
      try {
        const predicate = domainAccountPredicate(db, expr.formula);
        return predicate ? (account) => (predicate(account) ? 1 : 0) : null;
      } catch { return null; }
    }
    if (expr.engine === 'account_codes') {
      try {
        return accountCodePredicate(expr.formula);
      } catch { return null; }
    }
    return null;
  }
  const formula = String(line?.formula ?? '').trim();
  if (!/^(?:-?\d|tag:|-?type:)/i.test(formula)) return null;
  const selectors = formula.split(',').map((part) => part.trim()).filter(Boolean);
  return selectors.length ? (account) => (matchesReportAccount(db, account, selectors) ? 1 : 0) : null;
}

/** The signed terms of a report line formula, e.g. "OPINC - COR". */
export function formulaTerms(formula) {
  const parts = String(formula ?? '').split(/\s*([+-])\s*/);
  const terms = [];
  for (let index = 0; index < parts.length; index += 2) {
    const code = parts[index].trim();
    if (!code) continue;
    terms.push({ code, sign: index > 0 && parts[index - 1] === '-' ? -1 : 1 });
  }
  return terms;
}

export function linePercentage(value, base) {
  return value == null || base == null || base === 0 ? null : Math.round(value / base * 10000) / 100;
}

/**
 * Resolve the budget of report lines the way the report resolves their balances: the accounts a leaf line selects
 * (its own saved selector) weigh the planned amount per account, formula lines add their terms with their signs.
 * `rows` are the computed report lines (their codes resolve formula terms).
 */
export function budgetLineResolver({ db, filteredDb, report, period, rows = [], companyIds, analyticAccountIds, reviewMode, cashBasis }) {
  const rowsByCode = new Map();
  for (const line of rows) {
    for (const code of [line.code, line.inline_code].filter(Boolean)) if (!rowsByCode.has(code)) rowsByCode.set(code, line);
  }
  const referenceLine = (reference) => {
    const [code, label] = reference.split('.');
    const line = rowsByCode.get(code);
    if (!line || !label || label === 'balance') return line;
    const expression = (db.records?.['account.report.expression'] ?? []).find((item) => item.report_line_id === line.id && item.label === label);
    return expression ? { ...line, expression } : null;
  };
  const rawBalancesCache = new Map();
  const rawBalancesForLine = (line) => {
    const expr = savedBalanceExpression(db, line);
    if (expr?.engine !== 'account_codes') return null;
    const dateScope = expr.date_scope ?? (report.date_scope === 'cumulative' ? 'from_beginning' : 'strict_range');
    if (!rawBalancesCache.has(dateScope)) {
      rawBalancesCache.set(dateScope, periodAccountBalances(filteredDb, report, period, {
        companyIds, analyticAccountIds, reviewMode, dateScope, cashBasis,
      }));
    }
    return rawBalancesCache.get(dateScope);
  };
  /** Account weights for a leaf report line over a budget's planned accounts, using raw balances for C/D selectors. */
  const lineBudgetEntries = (budget, line) => {
    const factor = lineAccountFactor(db, line);
    if (!factor) return null;
    const rawBalances = rawBalancesForLine(line);
    const entries = [];
    for (const [id, amount] of budget.byAccount.entries()) {
      const account = read(db, 'account.account', id);
      const weight = account ? factor(account, rawBalances?.get(id) ?? 0) : 0;
      if (weight !== 0) entries.push([id, weight, amount]);
    }
    return entries;
  };
  /** The accounts a report line covers in a budget: its own saved selector, or the accounts of its terms. */
  const accountIds = (budget, line, seen = new Set()) => {
    if (!budget || !line) return [];
    const entries = lineBudgetEntries(budget, line);
    if (entries) return entries.map(([id]) => id);
    const expr = savedBalanceExpression(db, line);
    const terms = budget.financial && expr?.engine === 'aggregation'
      ? aggregationReferences(expr.formula).map((ref) => ({ code: ref }))
      : formulaTerms(line.formula);
    if (!terms.length) return [];
    const ids = new Set();
    for (const term of terms) {
      if (seen.has(term.code)) continue;
      const next = new Set(seen);
      next.add(term.code);
      for (const id of accountIds(budget, referenceLine(term.code), next)) ids.add(id);
    }
    return [...ids];
  };
  /** The planned amount of a budget for a report line, its formula terms keeping their signs. */
  const amountForLine = (budget, line, seen = new Set()) => {
    if (!budget || !line) return 0;
    const entries = lineBudgetEntries(budget, line);
    if (entries) {
      const expr = savedBalanceExpression(db, line);
      const sign = budget.financial ? (expr ? (expr.subformula === '-sum' ? -1 : 1) : (line.sign ?? 1)) : 1;
      return round(sign * entries.reduce((sum, [, weight, amount]) => sum + weight * amount, 0));
    }
    const expr = savedBalanceExpression(db, line);
    if (budget.financial && expr?.engine === 'aggregation') {
      return round(evaluateAggregation(expr.formula, (ref) => {
        if (seen.has(ref)) return { value: 0, linear: null };
        const next = new Set(seen).add(ref);
        return { value: amountForLine(budget, referenceLine(ref), next), linear: null };
      }, false).value);
    }
    const terms = formulaTerms(line.formula);
    if (!terms.length) return budgetAmount(budget, line.accountRows ?? []);
    return round((line.sign ?? 1) * terms.reduce((sum, term) => {
      if (seen.has(term.code)) return sum;
      const next = new Set(seen);
      next.add(term.code);
      return sum + term.sign * amountForLine(budget, rowsByCode.get(term.code), next);
    }, 0));
  };
  return { accountIds, amountForLine };
}
