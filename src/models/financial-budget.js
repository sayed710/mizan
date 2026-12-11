// Financial budgets (Odoo 20 account.report.budget): planned amounts per general-ledger account and date,
// compared with the actuals of the accounting reports. Separate from the analytic budgets (account.budget).
import { create, read, search, unlink, writeManyAtomic } from '../orm.js';
import { conversionRate } from './currency.js';
import { accountInCompany } from './account-company.js';
import { today } from './common.js';
import { companyCurrencyRecord, round, roundCurrency } from '../money.js';

const ITEM_MODEL = 'account.report.budget.item';
const BUDGET_MODEL = 'account.report.budget';
const ITEM_FIELDS = ['account_id', 'date', 'amount'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Prefix of a financial budget id in the report's budget selector, so it never collides with an analytic budget id. */
export const FINANCIAL_BUDGET_PREFIX = 'fin:';

const validDate = (value) => ISO_DATE.test(String(value ?? '')) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** The items of one budget, in date then account order. */
export function budgetItems(db, budgetId) {
  return (db.records[ITEM_MODEL] ?? [])
    .filter((item) => item.budget_id === budgetId)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || (a.account_id ?? 0) - (b.account_id ?? 0) || a.id - b.id);
}

/** The budget items that target an account (the account's budget_item_ids). */
const itemsByAccount = new WeakMap();
export function accountBudgetItems(db, accountId) {
  if (accountId == null) return [];
  const items = db.records[ITEM_MODEL];
  if (!items) return [];
  let index = itemsByAccount.get(items);
  if (!index) {
    index = new Map();
    for (const item of items) {
      if (!index.has(item.account_id)) index.set(item.account_id, []);
      index.get(item.account_id).push(item);
    }
    itemsByAccount.set(items, index);
  }
  return index.get(accountId) ?? [];
}

/** Validate one budget item against the final state of the database; runs for forms and for synced changes alike. */
export function budgetItemGuard(db, before, item) {
  const budget = item.budget_id ? read(db, BUDGET_MODEL, item.budget_id) : null;
  if (!budget) return 'Select a financial budget for the item';
  if (!item.account_id) return 'Select an account for the budget item';
  const account = read(db, 'account.account', item.account_id);
  if (!account) return 'Select an existing account for the budget item';
  if (!accountInCompany(account, budget.company_id ?? 1)) return 'The account of a budget item must be available to the budget company';
  if (!validDate(item.date)) return 'The date of a budget item must be a valid date';
  if (typeof item.amount !== 'number' || !Number.isFinite(item.amount)) return 'The amount of a budget item must be a number';
  if ((item.company_id ?? 1) !== (budget.company_id ?? 1)) return 'A budget item belongs to the company of its budget';
  return null;
}

/** A budget cannot move to another company while its items point at accounts of the first one. */
export function budgetGuard(db, before, budget, ctx = {}) {
  if (before && (before.company_id ?? 1) !== (budget.company_id ?? 1) && budgetItems(ctx.originalDb ?? db, budget.id).length) {
    return 'Remove the budget items before changing the company of the budget';
  }
  return null;
}

function itemValues(line) {
  return Object.fromEntries(ITEM_FIELDS.filter((field) => Object.hasOwn(line, field) && line[field] !== undefined).map((field) => [field, line[field]]));
}

/** Write the inline item lines of a budget form as budget item records: update, add and remove. */
export function syncBudgetItems(db, budgetId, lines) {
  if (!Array.isArray(lines)) return db;
  const existing = budgetItems(db, budgetId);
  const byId = new Map(existing.map((item) => [item.id, item]));
  const seen = new Set();
  for (const line of lines) {
    if (!line || typeof line !== 'object') throw new Error('The budget items are invalid');
    if (line.id == null) continue;
    if (!byId.has(line.id) || seen.has(line.id)) throw new Error('The budget item does not belong to this budget');
    seen.add(line.id);
  }
  const drop = existing.filter((item) => !seen.has(item.id)).map((item) => item.id);
  let next = drop.length ? unlink(db, ITEM_MODEL, drop) : db;
  const updates = new Map(lines.filter((line) => line.id != null).map((line) => [line.id, itemValues(line)]));
  next = writeManyAtomic(next, ITEM_MODEL, updates);
  for (const line of lines) if (line.id == null) next = create(next, ITEM_MODEL, { ...itemValues(line), budget_id: budgetId }).db;
  return next;
}

/** After a budget write: apply the inline items and drop the transient form field from the stored record. */
export function budgetOnWrite(db, after, _before, vals) {
  let next = syncBudgetItems(db, after.id, vals?.item_ids);
  const stored = (next.records[BUDGET_MODEL] ?? []).find((record) => record.id === after.id);
  if (stored && Object.hasOwn(stored, 'item_ids')) {
    const { item_ids: _items, ...rest } = stored;
    next = { ...next, records: { ...next.records, [BUDGET_MODEL]: next.records[BUDGET_MODEL].map((record) => (record.id === after.id ? rest : record)) } };
  }
  return next;
}

/** Deleting a budget deletes its items. */
export function budgetOnUnlink(db, budget) {
  const ids = budgetItems(db, budget.id).map((item) => item.id);
  return ids.length ? unlink(db, ITEM_MODEL, ids) : db;
}

/** The financial budgets of the given companies (every company for null), in their sequence. */
export function availableFinancialBudgets(db, { companyIds = null } = {}) {
  const wanted = Array.isArray(companyIds) && companyIds.length ? new Set(companyIds.map(Number)) : null;
  return search(db, BUDGET_MODEL)
    .filter((budget) => !wanted || wanted.has(budget.company_id ?? 1))
    .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || a.id - b.id);
}

const inPeriod = (date, period) => (!period.from || date >= period.from) && (!period.to || date <= period.to);

/**
 * Budget columns of a report, in the shape the analytic budget columns have: the planned amount of every account
 * is the sum of the budget's items dated inside the report period (no proration), converted to the currency of the
 * reporting company. Only budgets of the selected companies take part.
 */
export function financialBudgetColumns(db, { budgetIds = [], period = {}, companyIds = null, reportingCompanyId = null, atDate = today() } = {}) {
  const wanted = Array.isArray(companyIds) ? new Set(companyIds.map(Number)) : null;
  reportingCompanyId = reportingCompanyId ?? (wanted?.size ? [...wanted][0] : null);
  return budgetIds.map((rawId) => {
    const budgetId = Number(String(rawId).replace(FINANCIAL_BUDGET_PREFIX, ''));
    const budget = read(db, BUDGET_MODEL, budgetId);
    if (!budget || (wanted && !wanted.has(budget.company_id ?? 1))) return null;
    const budgetCompanyId = budget.company_id ?? 1;
    const column = { id: `${FINANCIAL_BUDGET_PREFIX}${budgetId}`, name: budget.name ?? '', companyId: budgetCompanyId, financial: true, planned: 0, byAccount: new Map(), unmatched: 0, error: null };
    try {
      const reportingCurrency = companyCurrencyRecord(db, reportingCompanyId ?? budgetCompanyId);
      const budgetCurrency = companyCurrencyRecord(db, budgetCompanyId);
      const rateDate = period.to || atDate;
      const rate = budgetCurrency.id === reportingCurrency.id ? 1 : conversionRate(db, budgetCurrency.id, reportingCurrency.id, rateDate, reportingCompanyId ?? budgetCompanyId);
      if (rate == null) throw new Error(`Configure an exchange rate for ${budgetCurrency.name} and ${reportingCurrency.name} on or before ${rateDate}`);
      column.datedItems = [];
      column.rate = rate;
      column.reportingCurrency = reportingCurrency;
      for (const item of budgetItems(db, budgetId)) {
        if (!period.to || item.date <= period.to) {
          column.datedItems.push({ account_id: item.account_id, date: item.date, amount: item.amount });
          if (!column.byAccount.has(item.account_id)) column.byAccount.set(item.account_id, 0);
        }
        if (!inPeriod(item.date, period)) continue;
        const amount = Number(item.amount) || 0;
        column.byAccount.set(item.account_id, round((column.byAccount.get(item.account_id) ?? 0) + amount));
      }
      if (rate !== 1) for (const [id, value] of column.byAccount) column.byAccount.set(id, roundCurrency(value * rate, reportingCurrency));
      column.planned = round([...column.byAccount.values()].reduce((sum, value) => sum + value, 0));
    } catch (error) {
      return { ...column, byAccount: new Map(), planned: 0, error: error?.message || 'Could not compute the budget' };
    }
    return column;
  }).filter(Boolean);
}

export const financialBudgetModels = {
  [BUDGET_MODEL]: {
    label: 'Financial Budgets',
    fields: {
      name: { type: 'char', label: 'Budget Name', required: true },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      item_ids: {
        type: 'one2many',
        relation: ITEM_MODEL,
        label: 'Budget Items',
        compute: (r, db) => (r?.id ? budgetItems(db, r.id).map((item) => read(db, ITEM_MODEL, item.id)) : []),
        fields: {
          account_id: { type: 'many2one', relation: 'account.account', label: 'Account', required: true },
          date: { type: 'date', label: 'Date', required: true },
          amount: { type: 'float', label: 'Amount' },
        },
        newLine: () => ({ account_id: null, date: today(), amount: 0 }),
      },
    },
    defaults: () => ({ sequence: 10 }),
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.id ?? 0) - (b.id ?? 0),
    guard: budgetGuard,
    onCreate: budgetOnWrite,
    onWrite: budgetOnWrite,
    onUnlink: budgetOnUnlink,
    list: ['sequence', 'name', 'company_id'],
    form: { title: 'name', groups: [['company_id'], []], tabs: [{ label: 'Budget Items', fields: ['item_ids'] }] },
  },
  [ITEM_MODEL]: {
    label: 'Financial Budget Items',
    views: ['list'],
    // Items point at their budget and account, so they are validated after those records of the same change set.
    guardLast: true,
    fields: {
      budget_id: { type: 'many2one', relation: BUDGET_MODEL, label: 'Budget', required: true },
      account_id: { type: 'many2one', relation: 'account.account', label: 'Account', required: true },
      date: { type: 'date', label: 'Date', required: true },
      amount: { type: 'float', label: 'Amount' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true, hidden: true },
    },
    defaults: () => ({ amount: 0 }),
    createDefaults: (db, vals) => {
      const budget = vals?.budget_id ? read(db, BUDGET_MODEL, vals.budget_id) : null;
      return budget ? { company_id: budget.company_id ?? 1 } : {};
    },
    prepareWrite: (db, vals, before) => {
      const budget = read(db, BUDGET_MODEL, vals.budget_id ?? before.budget_id);
      return { db, vals: budget ? { ...vals, company_id: budget.company_id ?? 1 } : vals };
    },
    guard: budgetItemGuard,
    list: ['budget_id', 'account_id', 'date', 'amount'],
  },
};
