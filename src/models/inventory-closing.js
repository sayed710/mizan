// Periodic inventory closing (Odoo 20 stock_account "Inventory Valuation Closing"): for each stock valuation account of a
// company, book the difference between the value of its periodic products at the closing date and the account's booked
// balance, against the account's Variation Account (Expense Account when none is set).
import { getActiveCompany, read, setActiveCompany } from '../orm.js';
import { balances, journalItems, postEntry, resolveDocumentJournal } from './ledger.js';
import { closedYearLock, lockDateFor } from './finance.js';
import { configuredAccount } from './configured-account.js';
import { resolveStockAccount } from './stock-accounts.js';
import { isPeriodicValuation, valuationReport } from './valuation.js';
import { validDate } from './common.js';
import { findCompanyCurrencyRecord, roundCurrency } from '../money.js';
import { closingCounterpartId } from './inventory-closing-guard.js';

export const NOTHING_TO_CLOSE = 'Nothing to close: the inventory value already matches the booked balance';

const monthEnd = (date) => { const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1, 0); return d.toISOString().slice(0, 10); };

/** Run `fn` with the company as the active ORM company (reports and layers are company scoped), restoring it after. */
function inCompany(companyId, fn) {
  const previous = getActiveCompany();
  setActiveCompany(companyId);
  try { return fn(); } finally { setActiveCompany(previous); }
}

/** Per valuation account: periodic inventory value at `date`, booked balance, and the difference to book. */
export function inventoryClosingPlan(db, companyId, date) {
  if (!validDate(date)) throw new Error('Enter a valid closing date');
  const company = read(db, 'res.company', companyId);
  if (!company) throw new Error('Company does not exist');
  const currency = findCompanyCurrencyRecord(db, companyId);
  const report = inCompany(companyId, () => valuationReport(db, { at: date, companyId }));
  const periodic = new Map();
  const realTime = new Map();
  for (const [id, row] of Object.entries(report)) {
    const product = read(db, 'product', Number(id));
    if (!product || product.type !== 'goods') continue;
    const isPeriodic = isPeriodicValuation(db, product, companyId);
    if (row.qty === null || row.value === null) {
      if (isPeriodic) throw new Error('Historical stock valuation is unavailable for a periodic product');
      continue;
    }
    const { account, error } = resolveStockAccount(db, product, 'valuation', companyId);
    if (error) {
      if (isPeriodic) throw new Error(error);
      continue;
    }
    const target = isPeriodic ? periodic : realTime;
    target.set(account, (target.get(account) ?? 0) + (Number(row.value) || 0));
  }
  if (!periodic.size) return { company, date, lines: [], total: 0, rows: [] };
  const scoped = (db.settings?.current_company_id ?? 1) === companyId ? db : { ...db, settings: { ...db.settings, current_company_id: companyId } };
  const items = inCompany(companyId, () => journalItems(scoped, { to: date, company_id: companyId, reviewMode: 'posted' }).filter((l) => periodic.has(l.account_id)));
  const balanceOf = new Map(balances(scoped, items).map((b) => [b.account.id, b.balance]));
  const rows = [...periodic.entries()].map(([accountId, value]) => {
    const account = read(db, 'account.account', accountId);
    const booked = roundCurrency((balanceOf.get(accountId) ?? 0) - (realTime.get(accountId) ?? 0), currency);
    const inventory = roundCurrency(value, currency);
    const difference = roundCurrency(inventory - booked, currency);
    const counterpart = closingCounterpartId(account);
    return { account: accountId, inventory, booked, difference, counterpart };
  }).sort((a, b) => a.account - b.account);
  const lines = [];
  for (const row of rows.filter((r) => r.difference !== 0)) {
    const account = read(db, 'account.account', row.account);
    const owner = account.name || account.code || 'the valuation account';
    if (!row.counterpart) throw new Error('Configure the Variation Account on the stock valuation account');
    const counterpart = configuredAccount(db, row.counterpart, companyId, 'stock variation', owner);
    if (counterpart === row.account) throw new Error('The stock variation account cannot be the valuation account itself');
    const amount = Math.abs(row.difference);
    lines.push(
      { account_id: row.account, ...(row.difference > 0 ? { debit: amount } : { credit: amount }), name: 'Inventory closing' },
      { account_id: counterpart, ...(row.difference > 0 ? { credit: amount } : { debit: amount }), name: 'Inventory closing' },
    );
  }
  return { company, date, lines, rows, total: roundCurrency(rows.reduce((s, r) => s + r.difference, 0), currency) };
}

/** Post the closing entry of one company at `date`; zero difference books nothing and says so. */
export function postInventoryClosing(db, { companyId = getActiveCompany() ?? db.settings?.current_company_id ?? 1, date } = {}) {
  const plan = inventoryClosingPlan(db, companyId, date);
  const journal = plan.company.account_stock_journal_id
    ?? resolveDocumentJournal(db, { move_type: 'entry', company_id: companyId })?.id
    ?? 'MISC';
  const lock = [lockDateFor(plan.company, { move_type: 'entry' }, typeof journal === 'number' ? read(db, 'account.journal', journal) : null), closedYearLock(db, companyId)].filter(Boolean).sort().at(-1);
  if (lock && date <= lock) throw new Error('The closing date cannot be before the lock date');
  if (!plan.lines.length) return { db, id: null, message: NOTHING_TO_CLOSE };
  const entry = inCompany(companyId, () => postEntry(db, {
    ...(typeof journal === 'number' ? { journal_id: journal } : { journal }),
    company: companyId,
    date,
    ref: `Inventory closing ${date}`,
    lines: plan.lines,
    system_generated: true,
    inventory_closing: true,
  }));
  return { db: entry.db, id: entry.id, message: 'Inventory closing posted' };
}

/** Closing date a scheduled run books on `at` for the company's period, or null when `at` is not a period end. */
export function scheduledClosingDate(company, at) {
  if (company?.inventory_period === 'daily') return at;
  if (company?.inventory_period === 'monthly' && at === monthEnd(at)) return at;
  return null;
}

/** Scheduled action "Account: Inventory Valuation Closing": companies on a daily or monthly period close their stock. */
export function postScheduledInventoryClosings(db, at, { onError = () => {} } = {}) {
  let next = db;
  for (const company of db.records['res.company'] ?? []) {
    const date = scheduledClosingDate(company, at);
    if (!date) continue;
    try {
      next = postInventoryClosing(next, { companyId: company.id, date }).db;
    } catch (e) {
      onError('postInventoryClosing', e);
    }
  }
  return next;
}
