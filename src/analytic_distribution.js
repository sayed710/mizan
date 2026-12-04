import { round } from './money.js';

export function analyticAccountKey(id) {
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('Select a valid analytic account');
  return Number(id);
}

/** Resolve an account's top-level plan without depending on model initialization. */
export function analyticRootPlanId(db, account) {
  let id = account?.plan_id;
  const plans = db?.records?.['account.analytic.plan'] ?? [];
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const plan = plans.find((item) => item.id === id);
    if (!plan?.parent_id) return id;
    id = plan.parent_id;
  }
  return id ?? null;
}

export function distributionKeyAccounts(key) {
  return key.split(',').map(analyticAccountKey);
}

export function analyticLineAccountIds(line) {
  return [...new Set([line.account_id, ...Object.values(line.plan_accounts ?? {})].filter(Boolean))];
}

/** Virtual view fields use the stored map without changing the model schema. */
export function analyticPlanField(db, name) {
  if (name === 'analytic_line_account') return { type: 'many2one', relation: 'account.analytic.account', label: 'Analytic Account', compute: (line) => analyticLineAccountIds(line)[0] ?? null };
  const match = /^analytic_plan_(\d+)$/.exec(name);
  if (!match) return null;
  const id = Number(match[1]);
  const plan = (db?.records?.['account.analytic.plan'] ?? []).find((p) => p.id === id && !p.parent_id);
  if (!plan) return null;
  return { type: 'many2one', relation: 'account.analytic.account', label: plan.name,
    compute: (line, data) => line.plan_accounts?.[id] ?? (analyticRootPlanId(data, (data.records['account.analytic.account'] ?? []).find((a) => a.id === line.account_id)) === id ? line.account_id : null) };
}

/** Whether `id` identifies an existing top-level analytic plan. */
export function isRootAnalyticPlan(db, id) {
  return Number.isSafeInteger(id) && id > 0 && (db?.records?.['account.analytic.plan'] ?? []).some((p) => p.id === id && !p.parent_id);
}

/** Stable project plan setting, with the pre-migration ordering as a legacy fallback. */
export function projectPlanId(db) {
  if (db?.settings?.analytic_project_plan_id) return db.settings.analytic_project_plan_id;
  return (db?.records?.['account.analytic.plan'] ?? []).filter((p) => !p.parent_id)
    .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || a.id - b.id)[0]?.id ?? null;
}

export function projectPlanSettingError(db, id) {
  if (!isRootAnalyticPlan(db, id)) return 'Select an existing root analytic plan for Projects';
  if (id !== projectPlanId(db) && (db.records['account.analytic.line'] ?? []).length) return 'Cannot change the Project analytic plan while analytic items exist';
  return null;
}

/** Validate analytic account allocations against their independent plan totals. */
export function normalizeDistribution(distribution, db) {
  if (distribution == null) return {};
  if (typeof distribution !== 'object' || Array.isArray(distribution) || (Object.getPrototypeOf(distribution) !== Object.prototype && Object.getPrototypeOf(distribution) !== null)) throw new Error('Analytic distribution must be an object');
  const totals = new Map();
  const entries = Object.entries(distribution).map(([id, percent]) => {
    const ids = distributionKeyAccounts(id);
    if (new Set(ids).size !== ids.length) throw new Error('Only one analytic account per root plan is allowed in a distribution key');
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) throw new Error('Analytic percentages must be non-negative numbers');
    const keyPlans = new Set();
    for (const accountId of ids) {
      const account = db && (db.records['account.analytic.account'] ?? []).find((r) => r.id === accountId);
      if (db && !account) throw new Error('Analytic account not found');
      const plan = db ? `plan:${analyticRootPlanId(db, account)}` : (ids.length === 1 ? 'all' : `account:${accountId}`);
      if (keyPlans.has(plan)) throw new Error('Only one analytic account per root plan is allowed in a distribution key');
      keyPlans.add(plan);
      totals.set(plan, (totals.get(plan) ?? 0) + percent);
    }
    return [id, percent];
  });
  if ([...totals.values()].some((n) => n > 100 + 1e-9)) throw new Error('Analytic distribution cannot exceed 100% per plan');
  return Object.fromEntries(entries);
}

/** Invalid editor text marks the pending value invalid so the normal save path rejects it. */
export function parseDistributionInput(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : NaN;
  } catch { return NaN; }
}

/** A line's stored allocation: its distribution, else its legacy single analytic account at 100%. */
export function storedLineDistribution(line) {
  if (line?.analytic_distribution != null) return line.analytic_distribution;
  return line?.analytic_account_id ? { [line.analytic_account_id]: 100 } : null;
}

/** Canonical plan key for an analytic account (`plan:<plan_id>`). */
export function planOf(account) {
  if (!account?.plan_id) throw new Error('Analytic Plan is required');
  return `plan:${account.plan_id}`;
}

/**
 * Allocate a base amount across analytic shares, grouping them by plan the way analytic
 * posting does: every share is rounded on its own, and each plan then reconciles the
 * difference between its rounded shares and its expected total on its largest share. The
 * percentages of two plans therefore stay independent instead of competing for 100%.
 */
export function allocateAnalyticShares(base, shares) {
  const amounts = shares.map((share) => round(base * share.pct / 100));
  const plans = new Map();
  shares.forEach((share, index) => {
    const group = plans.get(share.plan) ?? [];
    group.push({ index, pct: share.pct });
    plans.set(share.plan, group);
  });
  for (const group of plans.values()) {
    const largest = group.reduce((a, b) => (b.pct > a.pct ? b : a));
    const expected = round(base * group.reduce((sum, item) => sum + item.pct, 0) / 100);
    const total = group.reduce((sum, item) => sum + amounts[item.index], 0);
    amounts[largest.index] = round(amounts[largest.index] + expected - total);
  }
  return amounts;
}

/** Convert a distribution object { [accountId]: percent } to ordered editor rows. */
export function distributionToRows(distribution) {
  if (!distribution || typeof distribution !== 'object' || Array.isArray(distribution)) return [];
  return Object.entries(distribution).map(([id, percent]) => ({
    accountId: Number.isSafeInteger(Number(id)) ? Number(id) : id,
    percent,
  }));
}

/** Check editor rows for canonical validation errors before writing. */
export function distributionRowsError(rows, db = null) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const seenAccounts = new Set();
  const obj = {};
  for (const row of rows) {
    if (!row || row.accountId == null || row.accountId === '') {
      return 'Select a valid analytic account';
    }
    try {
      distributionKeyAccounts(String(row.accountId));
    } catch (e) {
      return e.message;
    }
    const accId = String(row.accountId);
    if (seenAccounts.has(accId)) {
      return 'Select a valid analytic account';
    }
    seenAccounts.add(accId);

    const percent = typeof row.percent === 'string' ? (row.percent.trim() === '' ? NaN : Number(row.percent)) : row.percent;
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) {
      return 'Analytic percentages must be non-negative numbers';
    }
    obj[accId] = percent;
  }
  try {
    normalizeDistribution(obj, db);
  } catch (e) {
    return e.message;
  }
  return null;
}

/** Convert editor rows to a stored distribution object, or NaN on validation error. */
export function rowsToDistribution(rows, db = null) {
  if (!Array.isArray(rows) || rows.length === 0) return {};
  const error = distributionRowsError(rows, db);
  if (error) return NaN;
  const entries = rows.map((r) => [
    String(r.accountId),
    typeof r.percent === 'string' ? Number(r.percent) : r.percent,
  ]);
  return normalizeDistribution(Object.fromEntries(entries), db);
}

/** Per-plan totals of the editor rows that have an account, in first-seen order; `account` names the plan. */
export function planTotals(rows, db) {
  const totals = new Map();
  const accounts = db.records['account.analytic.account'] ?? [];
  for (const row of rows ?? []) {
    if (row?.accountId == null || row.accountId === '') continue;
    let ids;
    try {
      ids = distributionKeyAccounts(String(row.accountId));
    } catch {
      continue;
    }
    const seenPlans = new Set();
    for (const id of ids) {
      const account = accounts.find((r) => r.id === id);
      if (!account) continue;
      const rootId = analyticRootPlanId(db, account);
      const key = rootId ? `plan:${rootId}` : planOf(account);
      if (seenPlans.has(key)) continue;
      seenPlans.add(key);
      const current = totals.get(key) ?? { key, account, total: 0, rows: [] };
      current.total += Number.isFinite(row.percent) ? row.percent : 0;
      current.rows.push(row);
      current.over = current.total > 100 + 1e-9;
      totals.set(key, current);
    }
  }
  return [...totals.values()];
}

/** What is left of `account`'s plan after the other rows: the default for a row that just picked it. */
export function remainingInPlan(otherRows, account, db) {
  const rootId = analyticRootPlanId(db, account);
  const key = rootId ? `plan:${rootId}` : planOf(account);
  const used = planTotals(otherRows, db).find((g) => g.key === key)?.total ?? 0;
  return Math.max(0, Number((100 - used).toFixed(2)));
}

/** Check every declared distribution, including invoice and journal item subfields. */
export function distributionError(fields, record, db) {
  for (const [key, field] of Object.entries(fields ?? {})) {
    const value = record?.[key];
    if (key === 'analytic_distribution' && value != null) {
      try { normalizeDistribution(value, db); } catch (e) { return e.message; }
    }
    if (field.type === 'one2many' && Array.isArray(value)) {
      for (const line of value) {
        const error = distributionError(field.fields, line, db);
        if (error) return error;
      }
    }
  }
  return null;
}
