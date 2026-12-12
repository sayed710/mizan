import { accountInCompany } from './account-company.js';

/** Configured delivered-interim accounts visible to a company, including its company default. */
export function deliveredInterimAccountIds(records, company) {
  const ids = new Set();
  if (company?.account_stock_output_id) ids.add(company.account_stock_output_id);
  for (const category of records['product.category'] ?? []) {
    if ((!category.company_id || category.company_id === company?.id) && category.property_stock_account_output_categ_id) {
      ids.add(category.property_stock_account_output_categ_id);
    }
  }
  return ids;
}

/** Return records with selected companies' configured interim accounts made reconcilable. */
export function enableDeliveredInterimReconciliation(records, companies) {
  const ids = new Set(companies.flatMap((company) => [...deliveredInterimAccountIds(records, company)]
    .filter((id) => accountInCompany((records['account.account'] ?? []).find((account) => account.id === id), company.id))));
  if (!ids.size || !(records['account.account'] ?? []).some((account) => ids.has(account.id) && account.reconcile !== true)) return records;
  return { ...records, 'account.account': records['account.account'].map((account) => ids.has(account.id) && account.reconcile !== true ? { ...account, reconcile: true } : account) };
}
