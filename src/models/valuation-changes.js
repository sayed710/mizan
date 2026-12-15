// Inventory valuation follows changes made outside stock moves (Odoo stock_account): a new cost revalues the
// stock, a new costing method values it again, and inventory-loss locations carry their own loss account.
import { read } from '../orm.js';
import { accountInCompany } from './account-company.js';
import { productConfigModels } from './productconfig.js';
import { purchaseOrderLineModels } from './purchase-order-lines.js';
import { productProperty } from './productconfig-helpers.js';
import { routeModels } from './routes.js';
import { correctCostMethodChange, revalueCostChange } from './valuation.js';

const methodOf = (db, p) => productProperty(db, p, 'property_cost_method') ?? 'standard';
const withRecord = (db, model, rec) => ({ ...db, records: { ...db.records, [model]: (db.records[model] ?? []).map((row) => (row.id === rec.id ? rec : row)) } });

/** Correct every stocked product whose costing method changed between `prior` and `db`. */
function correctMethods(db, prior, products) {
  let next = db;
  for (const p of products) {
    if (p.type !== 'goods') continue;
    const from = methodOf(prior, read(prior, 'product', p.id) ?? p);
    if (from !== methodOf(next, read(next, 'product', p.id))) next = correctCostMethodChange(next, p.id, from);
  }
  return next;
}

/** Odoo: product.product.write with standard_price, and product.template.write changing the costing method. */
function productOnWrite(base) {
  return (db, after, before, vals) => {
    let next = base.onWrite?.(db, after, before, vals) ?? db;
    if (!before || after.type !== 'goods') return next;
    next = correctMethods(next, withRecord(next, 'product', before), [after]);
    return revalueCostChange(next, before, after);
  };
}

/** Odoo: product.category.write with property_cost_method corrects the valuation of the category's products. */
function categoryOnWrite(base) {
  return (db, after, before, vals) => {
    const next = base.onWrite?.(db, after, before, vals) ?? db;
    if (!before || ['property_cost_method', 'parent_id'].every((key) => (before[key] ?? null) === (after[key] ?? null))) return next;
    return correctMethods(next, withRecord(next, 'product.category', before), next.records.product ?? []);
  };
}

const EXCLUDED_ACCOUNT_TYPES = ['asset_receivable', 'liability_payable', 'asset_cash', 'liability_credit_card'];

/** The loss account must be usable by the location's company and must not be a receivable, payable or cash account. */
function locationAccountError(db, location) {
  const account = location.valuation_account_id && read(db, 'account.account', location.valuation_account_id);
  if (!account) return null;
  if (EXCLUDED_ACCOUNT_TYPES.includes(account.account_type)) return 'Select an account that is not receivable, payable, cash or credit card';
  if (location.company_id && !accountInCompany(account, location.company_id)) return 'The stock valuation account belongs to another company';
  return null;
}

export const valuationChangeModels = {
  get product() {
    const base = purchaseOrderLineModels.product;
    return { ...base, onWrite: productOnWrite(base) };
  },
  get 'product.category'() {
    const base = productConfigModels['product.category'];
    return { ...base, onWrite: categoryOnWrite(base) };
  },
  get 'stock.location'() {
    const base = routeModels['stock.location'];
    return {
      ...base,
      fields: {
        ...base.fields,
        valuation_account_id: {
          type: 'many2one', relation: 'account.account', label: 'Stock Valuation Account',
          domain: (account) => !EXCLUDED_ACCOUNT_TYPES.includes(account.account_type),
          hideWhen: (r) => r?.usage !== 'inventory',
          help: 'Expense account used to re-qualify products removed from stock and sent to this location',
        },
      },
      guard: (db, before, after, ...rest) => base.guard?.(db, before, after, ...rest) ?? locationAccountError(db, after),
      form: { ...base.form, groups: [...base.form.groups, ['valuation_account_id']] },
    };
  },
};
