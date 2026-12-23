import { accountInCompany } from './account-company.js';
import { read } from '../orm.js';

/** Whether the global invoice cash rounding feature is enabled. Absent/legacy keys default to true so existing UI is preserved. */
export const invoiceCashRoundingEnabled = (db) => db?.settings?.invoice_cash_rounding_enabled !== false;

/** Resolve an explicit account setting without interpreting its chart code. Deprecated accounts are rejected here only with `rejectDeprecated` (a newly selected account), so existing references still resolve and their records stay editable; any journal item booked on one is refused by the move guard, as in Odoo 18. */
export function configuredAccount(db, id, company, role, owner, { allowArchived = false, rejectDeprecated = false } = {}) {
  const account = Number.isInteger(id) && read(db, 'account.account', id);
  if (!account || (!allowArchived && account.active === false) || (rejectDeprecated && account.deprecated)) throw new Error(`Configure the ${role} account on ${owner}`);
  if (!accountInCompany(account, company ?? 1)) throw new Error(`The ${role} account on ${owner} belongs to another company`);
  return account.id;
}

export function roundingAccount(db, rounding, profit, company) {
  if (rounding?.company_id && rounding.company_id !== (company ?? 1)) throw new Error('The cash rounding method belongs to another company');
  const role = profit ? 'profit' : 'loss';
  return configuredAccount(db, rounding?.[`${role}_account_id`], company, role, rounding?.name ?? 'the cash rounding method');
}

/** Whether a cash rounding method may be used by a document of this company and currency (empty conditions apply everywhere). */
export function cashRoundingApplies(rounding, companyId, currencyId) {
  if (rounding?.company_id && rounding.company_id !== (companyId ?? 1)) return false;
  const currencies = rounding?.currency_ids ?? [];
  return !currencies.length || !currencyId || currencies.includes(currencyId);
}

/** Cash rounding method that applies to a POS configuration (Odoo POS only supports add_invoice_line). */
export function posCashRounding(db, config, companyId, currencyId) {
  if (!config?.cash_rounding || !config?.rounding_method_id) return null;
  const rounding = read(db, 'account.cash.rounding', config.rounding_method_id);
  if (!rounding || rounding.strategy !== 'add_invoice_line') return null;
  return cashRoundingApplies(rounding, companyId, currencyId) ? rounding : null;
}

/**
 * Reject a cash rounding method a document or POS config cannot use: a newly selected method must exist and be active,
 * and it must belong to the record's company and allow its currency. `next` and `prior` are { id, companyId, currencyId };
 * an unchanged selection on an unchanged company and currency is not re-checked, so later edits to the method never
 * block payments or other writes on records that already use it.
 */
export function cashRoundingError(db, next, prior = null, { posOnly = false } = {}) {
  const { id, companyId, currencyId, enabled = true } = next;
  if (!id) return null;
  const changed = id !== prior?.id || companyId !== prior?.companyId || currencyId !== prior?.currencyId || (posOnly && enabled && !prior?.enabled);
  if (!changed) return null;
  const rounding = read(db, 'account.cash.rounding', id);
  if (id !== prior?.id && (!rounding || rounding.active === false)) return 'Select an active cash rounding method';
  if (rounding?.company_id && rounding.company_id !== (companyId ?? 1)) return 'The cash rounding method belongs to another company';
  if (rounding && !cashRoundingApplies(rounding, companyId, currencyId)) return 'The cash rounding method does not apply to this currency';
  if (posOnly && enabled && rounding && rounding.strategy !== 'add_invoice_line') {
    return "The cash rounding strategy of a POS must be 'Add a rounding line'";
  }
  return null;
}
