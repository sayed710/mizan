// Periodic inventory closing (Odoo 20 stock_account "Inventory Valuation Closing"): for each stock valuation account of a
// company, book the difference between the value of its periodic products at the closing date and the account's booked
// balance, against the account's Variation Account (Expense Account when none is set).
import { getActiveCompany, read, setActiveCompany, write } from '../orm.js';
import { balances, journalItems, postEntry, resolveDocumentJournal } from './ledger.js';
import { closedYearLock, lockDateFor } from './finance.js';
import { configuredAccount } from './configured-account.js';
import { resolveStockAccount } from './stock-accounts.js';
import { isPeriodicValuation, stockQuantity, valuationLayerPostingAccount, valuationReport } from './valuation.js';
import { today, validDate } from './common.js';
import { findCompanyCurrencyRecord, roundCurrency } from '../money.js';
import { closingCounterpartId } from './inventory-closing-guard.js';

export const NOTHING_TO_CLOSE = 'Nothing to close: the inventory value already matches the booked balance';

const monthEnd = (date) => { const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1, 0); return d.toISOString().slice(0, 10); };
const previousDay = (date) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const nextDay = (date) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
const nextPeriod = (period, date) => period === 'monthly' ? monthEnd(nextDay(date)) : nextDay(date);

/** Run `fn` with the company as the active ORM company (reports and layers are company scoped), restoring it after. */
function inCompany(companyId, fn) {
  const previous = getActiveCompany();
  setActiveCompany(companyId);
  try { return fn(); } finally { setActiveCompany(previous); }
}

/** Per valuation account: periodic inventory value at `date`, booked balance, and the difference to book. */
export function inventoryClosingPlan(db, companyId, date) {
  if (getActiveCompany() !== companyId) return inCompany(companyId, () => inventoryClosingPlan(db, companyId, date));
  if (!validDate(date)) throw new Error('Enter a valid closing date');
  const company = read(db, 'res.company', companyId);
  if (!company) throw new Error('Company does not exist');
  const currency = findCompanyCurrencyRecord(db, companyId);
  const report = inCompany(companyId, () => valuationReport(db, { at: date, companyId }));
  const periodic = new Map();
  const realTime = new Map();
  const perpetual = [];
  let unavailablePerpetual = false;
  for (const [id, row] of Object.entries(report)) {
    const product = read(db, 'product', Number(id));
    if (!product || product.type !== 'goods') continue;
    const isPeriodic = isPeriodicValuation(db, product, companyId);
    if (isPeriodic) {
      const history = (db.records['stock.valuation.layer'] ?? []).filter((layer) => layer.product_id === product.id && (layer.company_id ?? 1) === companyId);
      const owned = stockQuantity(db, product, companyId) + ((product.company_id || 1) === companyId ? Number(product.qty_rented || 0) : 0);
      if (history.length && Math.abs(history.reduce((sum, layer) => sum + (Number(layer.quantity) || 0), 0) - owned) > 1e-8) throw new Error('Stock changed outside valuation; reconcile quantities first');
    }
    if (row.qty === null || row.value === null) {
      if (isPeriodic) throw new Error('Historical stock valuation is unavailable for a periodic product');
      unavailablePerpetual = true;
      continue;
    }
    const { account, error } = resolveStockAccount(db, product, 'valuation', companyId);
    if (error) {
      if (isPeriodic) throw new Error(error);
      perpetual.push({ product, row, account: null });
      continue;
    }
    if (isPeriodic) periodic.set(account, (periodic.get(account) ?? 0) + (Number(row.value) || 0));
    else perpetual.push({ product, row, account });
  }
  if (!periodic.size) return { company, date, lines: [], total: 0, rows: [] };
  if (unavailablePerpetual) throw new Error('Historical stock valuation posting is unavailable');
  for (const { product, row, account } of perpetual) {
    const history = (db.records['stock.valuation.layer'] ?? []).filter((layer) => layer.product_id === product.id && (layer.company_id ?? 1) === companyId && layer.date <= date);
    if (!history.length && Number(row.value) && (!account || periodic.has(account))) throw new Error('Historical stock valuation posting is unavailable');
    for (const layer of history) {
      if (!Number(layer.value)) continue;
      const move = layer.move_id && read(db, 'account.move', layer.move_id);
      if (!move) throw new Error('Historical stock valuation posting is unavailable');
      if (!periodic.has(account) && !(move?.line_ids ?? []).some((line) => periodic.has(line.account_id))) continue;
      if (!move || move.state !== 'posted' || (move.company_id ?? 1) !== companyId || (move.date ?? move.invoice_date) > date) throw new Error('Historical stock valuation posting is unavailable');
      const resolved = valuationLayerPostingAccount(db, layer, move, companyId);
      if (!resolved.accountId || resolved.error) throw new Error('Historical stock valuation posting is unavailable');
      realTime.set(resolved.accountId, (realTime.get(resolved.accountId) ?? 0) + Number(layer.value));
    }
  }
  const moves = db.records['account.move'] ?? [];
  const laterClosing = moves.find((move) => move.inventory_closing === true && move.state === 'posted'
    && (move.company_id ?? 1) === companyId && move.date > date
    && (move.line_ids ?? []).some((line) => periodic.has(line.account_id))
    && !moves.some((reversal) => reversal.state === 'posted' && reversal.reversed_entry_id === move.id));
  if (laterClosing) throw new Error('A later inventory closing already exists for this valuation account');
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

/** The latest fully completed period as of the scheduler run. */
export function scheduledClosingDate(company, at) {
  if (!validDate(at)) return null;
  if (company?.inventory_period === 'daily') return previousDay(at);
  if (company?.inventory_period === 'monthly') return previousDay(`${at.slice(0, 7)}-01`);
  return null;
}

function firstScheduledDate(db, company, due) {
  const dates = (db.records['stock.valuation.layer'] ?? [])
    .filter((layer) => (layer.company_id ?? 1) === company.id && layer.date !== '0001-01-01' && validDate(layer.date) && layer.date <= due)
    .filter((layer) => isPeriodicValuation(db, read(db, 'product', layer.product_id), company.id))
    .map((layer) => company.inventory_period === 'monthly' ? monthEnd(layer.date) : layer.date)
    .filter((date) => date <= due).sort();
  return dates[0] ?? due;
}

/** A completion marker is accepted only when every period it advances is fully reconciled. */
export function inventoryCompletionError(db, before, after) {
  const old = before?.inventory_closing_last_date ?? null;
  const target = after.inventory_closing_last_date ?? null;
  if (old === target) return null;
  if (!target || !validDate(target) || target >= today() || !['daily', 'monthly'].includes(after.inventory_period)) return 'Invalid inventory closing completion date';
  let current = old ? nextPeriod(after.inventory_period, old) : firstScheduledDate(db, after, scheduledClosingDate(after, today()));
  if (!current || current > target) return 'Invalid inventory closing completion date';
  for (let count = 0; current <= target && count < 4000; count++, current = nextPeriod(after.inventory_period, current)) {
    const prior = { ...db, records: { ...db.records, 'account.move': (db.records['account.move'] ?? []).filter((move) => !move.inventory_closing || (move.date ?? '') <= current) } };
    try { if (inventoryClosingPlan(prior, after.id, current).lines.length) return 'Inventory closing completion does not match the ledger'; } catch (error) { return error.message; }
    if (current === target) return null;
  }
  return 'Invalid inventory closing completion date';
}

/** Scheduled action "Account: Inventory Valuation Closing": companies on a daily or monthly period close their stock. */
export function postScheduledInventoryClosings(db, at, { onError = () => {} } = {}) {
  let next = db;
  for (const company of db.records['res.company'] ?? []) {
    const due = scheduledClosingDate(company, at);
    if (!due) continue;
    let date = company.inventory_closing_last_date ? nextPeriod(company.inventory_period, company.inventory_closing_last_date) : firstScheduledDate(next, company, due);
    while (date <= due) {
      try {
        const closed = postInventoryClosing(next, { companyId: company.id, date }).db;
        next = write(closed, 'res.company', company.id, { inventory_closing_last_date: date });
        date = nextPeriod(company.inventory_period, date);
      } catch (e) {
        onError('postInventoryClosing', e);
        break;
      }
    }
  }
  return next;
}
