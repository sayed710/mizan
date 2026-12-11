// Guards for periodic inventory closing (Odoo 20 stock_account): the closing flag on a journal entry, and the
// variation/expense accounts the closing entry books against. Kept dependency-light so models can import it freely.
import { read } from '../orm.js';
import { accountInCompany, accountsShareCompany } from './account-company.js';
import { inventoryClosingPlan } from './inventory-closing.js';
import { closedYearLock, lockDateFor } from './finance.js';
import { accountCurrencyFields, journalId, resolveDocumentJournal } from './ledger.js';

/** Counterpart account the closing entry uses for a valuation account: variation first, then expense (as Odoo does). */
export const closingCounterpartId = (account) => account?.account_stock_variation_id || account?.account_stock_expense_id || null;

/** Variation/expense accounts must belong to the valuation account's company and cannot be the valuation account itself. */
export function stockClosingAccountError(db, before, after) {
  for (const field of ['account_stock_variation_id', 'account_stock_expense_id']) {
    const id = after?.[field];
    if (id == null || id === '' || id === false) continue;
    if (before && (before[field] ?? null) === id && after.company_id === before.company_id) continue;
    const target = read(db, 'account.account', id);
    if (!target) return (field === 'account_stock_variation_id' ? 'Variation Account: select an existing account' : 'Expense Account: select an existing account');
    if (after.id != null && target.id === after.id) return (field === 'account_stock_variation_id' ? 'The Variation Account cannot be the stock valuation account itself' : 'The Expense Account cannot be the stock valuation account itself');
    if (!accountsShareCompany(target, after)) return (field === 'account_stock_variation_id' ? 'The Variation Account must belong to the same company as the valuation account' : 'The Expense Account must belong to the same company as the valuation account');
  }
  return null;
}

/**
 * The Inventory Closing flag is system-owned: it can only be present from creation, never toggled on an existing
 * entry, and only on a miscellaneous entry whose every line is on a stock valuation account (one that names a
 * variation or expense account) or on the account it is booked against. Re-checked on every diff, so a client
 * cannot stamp an arbitrary move.
 */
export function inventoryClosingMoveError(db, before, after, ctx = null) {
  if (before && Boolean(before.inventory_closing) !== Boolean(after.inventory_closing)) return 'Inventory closing cannot be changed on an existing entry';
  if (!after.inventory_closing) return null;
  if (before) {
    if (before.state === 'posted' && after.state !== 'posted') return 'Inventory closing entries must be reversed instead of reset or cancelled';
    for (const field of ['company_id', 'date', 'invoice_date', 'journal_id', 'move_type', 'line_ids']) {
      if (JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null)) return 'Inventory closing accounting details cannot be changed';
    }
    return null;
  }
  if (after.move_type !== 'entry') return 'Inventory closing entries must be miscellaneous journal entries';
  const lines = after.line_ids ?? [];
  if (!lines.length) return 'Inventory closing entries need journal items';
  const companyId = after.company_id ?? 1;
  const journal = after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
  if (!journal || journal.type !== 'general') return 'Inventory closing entries must be posted in a general journal';
  if (after.state !== 'posted') return 'Inventory closing entries must be posted';
  const company = read(db, 'res.company', companyId);
  const expectedJournal = company?.account_stock_journal_id ?? resolveDocumentJournal(db, { move_type: 'entry', company_id: companyId })?.id ?? journalId(db, 'MISC', companyId) ?? journalId(db, 'MISC');
  if (!company || expectedJournal !== after.journal_id || after.invoice_date !== after.date) return 'Inventory closing journal does not match the company';
  const lock = [lockDateFor(company, { move_type: 'entry' }, journal), closedYearLock(db, companyId)].filter(Boolean).sort().at(-1);
  if (lock && after.date <= lock) return 'The closing date cannot be before the lock date';
  // Sync guards receive the staged database, which already contains this move. Exclude it before computing its balance.
  const originalIds = new Set((ctx?.originalDb?.records?.['account.move'] ?? []).map((move) => move.id));
  const base = { ...db, records: { ...db.records, 'account.move': (db.records['account.move'] ?? []).filter((move) => move.id !== after.id && !(ctx?.originalDb && move.inventory_closing && move.date > after.date && !originalIds.has(move.id))) } };
  let expected;
  try { expected = inventoryClosingPlan(base, companyId, after.date).lines; } catch (error) { return error.message; }
  const amounts = (rows) => rows.map((line) => [line.account_id, Number(line.debit) || 0, Number(line.credit) || 0].join(':')).sort();
  if (!expected.length || JSON.stringify(amounts(lines)) !== JSON.stringify(amounts(expected))) return 'Inventory closing does not match the computed valuation';
  for (const line of lines) {
    let currency;
    try { currency = accountCurrencyFields(base, read(base, 'account.account', line.account_id), {}, (Number(line.debit) || 0) - (Number(line.credit) || 0), companyId, after.date); } catch (error) { return error.message; }
    if ((line.currency_id ?? null) !== (currency.currency_id ?? null) || Number(line.amount_currency ?? 0) !== Number(currency.amount_currency ?? 0)) return 'Inventory closing does not match the computed valuation';
    if (line.partner_id || line.product_id || line.tax_id || line.tax_ids?.length || line.tax_tag_ids?.length || line.analytic_account_id || Object.keys(line.analytic_distribution ?? {}).length) return 'Inventory closing does not match the computed valuation';
  }
  const valuation = new Set();
  const targets = new Set();
  for (const line of lines) {
    const account = read(db, 'account.account', line.account_id);
    if (!account) return 'Inventory closing entries can only use stock valuation accounts';
    if (!accountInCompany(account, companyId)) return 'Inventory closing accounts must belong to the entry company';
    const counterpart = closingCounterpartId(account);
    if (counterpart) valuation.add(account.id);
    if (counterpart) targets.add(counterpart);
  }
  if (!valuation.size) return 'Inventory closing entries can only use stock valuation accounts';
  for (const line of lines) {
    const account = read(db, 'account.account', line.account_id);
    if (!valuation.has(account.id) && !targets.has(account.id)) return 'Inventory closing entries can only use stock valuation accounts';
  }
  return null;
}
