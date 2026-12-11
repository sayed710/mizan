import { create, read } from '../orm.js';

export function categoryPath(db, id) {
  const names = [], seen = new Set();
  const find = (key) => (db.records['product.category'] ?? []).find((c) => c.id === key);
  for (let c = find(id); c && !seen.has(c.id); c = find(c.parent_id)) {
    seen.add(c.id); names.unshift(c.name);
  }
  return names.join(' / ');
}

const PRODUCT_KEY_MAP = {
  property_cost_method: 'cost_method',
  property_valuation: 'valuation',
};

const CATEGORY_KEY_MAP = {
  property_account_income_id: 'property_account_income_categ_id',
  property_account_expense_id: 'property_account_expense_categ_id',
};

/**
 * Walk `product.category` upward from `categoryId` along `parent_id` and return the first set value for `key`.
 * Categories belonging to a different company are skipped when `companyId` is provided.
 */
export function categoryProperty(db, categoryId, key, companyId = null) {
  const categoryKey = CATEGORY_KEY_MAP[key] ?? key;
  const seen = new Set();
  for (let c = read(db, 'product.category', categoryId); c && !seen.has(c.id); c = read(db, 'product.category', c.parent_id)) {
    seen.add(c.id);
    if (companyId == null || c.company_id == null || c.company_id === companyId) {
      if (categoryKey !== key && c[key] != null && c[key] !== '') return c[key];
      if (c[categoryKey] != null && c[categoryKey] !== '') return c[categoryKey];
    }
  }
  return null;
}

/** Resolve a product property value, falling back to inherited settings on its category hierarchy. */
export function productProperty(db, product, key, companyId = null) {
  const productKey = PRODUCT_KEY_MAP[key] ?? key;
  if (product?.[productKey] != null && product[productKey] !== '') return product[productKey];
  return categoryProperty(db, product?.categ_id, key, companyId);
}

/** Product, then category, then company default determine valuation. */
export const isPeriodicValuation = (db, product, companyId = null) => ['manual_periodic', 'periodic'].includes(productProperty(db, product, 'property_valuation', companyId) ?? read(db, 'res.company', companyId ?? db.settings?.current_company_id ?? 1)?.inventory_valuation ?? 'real_time');

/** Refuse valuation-mode changes until the affected company's existing stock has been reconciled. */
export function valuationTransitionError(db, before, after, model) {
  if (!before) return null;
  const keys = model === 'product' ? ['valuation', 'categ_id', 'company_id'] : ['property_valuation', 'parent_id', 'company_id'];
  if (keys.every((key) => (before[key] ?? null) === (after[key] ?? null))) return null;
  const prior = { ...db, records: { ...db.records, [model]: (db.records[model] ?? []).map((row) => row.id === before.id ? before : row) } };
  const next = { ...db, records: { ...db.records, [model]: (db.records[model] ?? []).map((row) => row.id === after.id ? after : row) } };
  const products = model === 'product' ? [after] : (db.records.product ?? []);
  for (const company of db.records['res.company'] ?? []) for (const product of products) {
    if (product.type !== 'goods' || (product.company_id && product.company_id !== company.id)) continue;
    const oldProduct = model === 'product' ? before : product;
    if (isPeriodicValuation(prior, oldProduct, company.id) === isPeriodicValuation(next, product, company.id)) continue;
    const history = (db.records['stock.valuation.layer'] ?? []).some((layer) => layer.product_id === product.id && (layer.company_id ?? 1) === company.id);
    const stock = (db.records['stock.quant'] ?? []).some((quant) => quant.product_id === product.id && (quant.company_id ?? 1) === company.id && Number(quant.quantity));
    if (history || stock || ((product.company_id ?? 1) === company.id && Number(product.qty_available))) return 'Inventory valuation cannot change while affected stock or valuation history exists';
  }
  return null;
}

export function migrateProductCategories(db) {
  let next = db;
  for (const p of db.records.product ?? []) {
    if (p.categ_id || !String(p.categ ?? '').trim()) continue;
    let parent = null;
    for (const name of String(p.categ).split('/').map((s) => s.trim()).filter(Boolean)) {
      let category = (next.records['product.category'] ?? []).find((c) => c.name === name && (c.parent_id ?? null) === parent);
      if (!category) { const made = create(next, 'product.category', { name, parent_id: parent }); next = made.db; category = { id: made.id }; }
      parent = category.id;
    }
    next = { ...next, records: { ...next.records, product: next.records.product.map((r) => r.id === p.id ? { ...r, categ_id: parent } : r) } };
  }
  return next;
}

