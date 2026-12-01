import { invoiceCashRoundingEnabled } from './configured-account.js';

export const analyticAccountingEnabled = (db, companyId = null) => Boolean(
  db?.records?.['res.company']?.find((company) => company.id === (companyId ?? db?.settings?.current_company_id ?? 1))?.group_analytic_accounting,
);

export const anyAnalyticAccountingEnabled = (db, companyIds) => {
  const ids = [...(companyIds ?? [])].filter((id) => id != null);
  return ids.length ? ids.some((id) => analyticAccountingEnabled(db, id)) : analyticAccountingEnabled(db);
};

const analyticMenuKeys = new Set(['analytic-items', 'analytic-report', 'analytic-distribution-models', 'analytic', 'analytic-plans']);
export function visibleAccountingMenus(menus, db) {
  const showAnalytics = analyticAccountingEnabled(db);
  const showRounding = invoiceCashRoundingEnabled(db);
  if (showAnalytics && showRounding) return menus;
  const filter = (items) =>
    items
      .filter((item) => (showAnalytics || !analyticMenuKeys.has(item.key)) && (showRounding || item.key !== 'cash-roundings'))
      .map((item) => (item.children ? { ...item, children: filter(item.children) } : item))
      .filter((item) => !item.children || item.children.length);
  return filter(menus);
}
