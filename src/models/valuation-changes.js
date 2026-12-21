// Inventory valuation follows changes made outside stock moves (Odoo stock_account): a new cost revalues the
// stock, a new costing method values it again, and inventory-loss locations carry their own loss account.
import { read } from '../orm.js';
import { accountInCompany } from './account-company.js';
import { productConfigModels } from './productconfig.js';
import { purchaseOrderLineModels } from './purchase-order-lines.js';
import { productProperty } from './productconfig-helpers.js';
import { routeModels } from './routes.js';
import { correctCostMethodChange, lotValuatedSwitchGuard, revalueCostChange, revalueLotCostChange, switchLotValuated } from './valuation.js';

/** The fields whose edit values stock again, per model. */
export const COSTING_KEYS = {
  product: ['cost', 'cost_method', 'property_cost_method', 'categ_id', 'lot_valuated'],
  'product.category': ['property_cost_method', 'parent_id'],
  'stock.lot': ['cost'],
};

export const methodOf = (db, p) => productProperty(db, p, 'property_cost_method') ?? 'standard';
const withRecord = (db, model, rec) => ({ ...db, records: { ...db.records, [model]: (db.records[model] ?? []).map((row) => (row.id === rec.id ? rec : row)) } });

/** Correct every stocked product whose costing method changed between `prior` and `db`. */
function correctMethods(db, prior, products, options) {
  let next = db;
  for (const p of products) {
    if (p.type !== 'goods') continue;
    const from = methodOf(prior, read(prior, 'product', p.id) ?? p);
    if (from !== methodOf(next, read(next, 'product', p.id))) next = correctCostMethodChange(next, p.id, from, options);
  }
  return next;
}

/**
 * What an edit of a product or a category does to stock valuation. `db` already holds the edited record.
 * Odoo: product.product.write with standard_price, product.template.write changing the costing method, and
 * product.category.write with property_cost_method.
 */
function revalueForEdit(db, model, before, after, options) {
  if (model === 'stock.lot') return revalueLotCostChange(db, before, after, options);
  const prior = withRecord(db, model, before);
  if (model === 'product.category') return correctMethods(db, prior, db.records.product ?? [], options);
  if (after.type !== 'goods') return db;
  if (Boolean(before.lot_valuated) !== Boolean(after.lot_valuated)) {
    return switchLotValuated(db, before, after, options);
  }
  return revalueCostChange(correctMethods(db, prior, [after], options), before, after, options);
}

/** Make a costing edit and its valuation, on a given date: the server's replay of an edit it was sent. */
export function applyCostingEdit(db, model, id, vals, options) {
  const before = read(db, model, id);
  const after = { ...before, ...vals };
  return revalueForEdit(withRecord(db, model, after), model, before, after, options);
}

const revaluesOnWrite = (base, model) => (db, after, before, vals) => {
  const next = base.onWrite?.(db, after, before, vals) ?? db;
  const edited = before && COSTING_KEYS[model].some((key) => (before[key] ?? null) !== (after[key] ?? null));
  return edited ? revalueForEdit(next, model, before, after) : next;
};

const EXCLUDED_ACCOUNT_TYPES = ['asset_receivable', 'liability_payable', 'asset_cash', 'liability_credit_card'];

/** Choosing the loss account is ledger routing: for Accounting users and administrators. */
const mayRouteLedger = (ctx) => !ctx || ctx.isAdmin || !ctx.apps || ctx.apps.includes('accounting');

/** Locations whose own account books what leaves stock for them (Odoo stock.location `_get_valuation_account`). */
const ACCOUNT_USAGES = ['inventory', 'production'];

/** A chosen loss account must be one the location's company can post to, on an inventory-loss or production location. */
function locationAccountError(db, before, location, ctx) {
  const changed = ['valuation_account_id', 'usage', 'company_id'].some((key) => (before?.[key] ?? null) !== (location[key] ?? null));
  if (!changed) return null;
  const id = location.valuation_account_id ?? null;
  if ((before?.valuation_account_id ?? null) !== id && !mayRouteLedger(ctx)) return 'Only Accounting users can change the stock valuation account of a location';
  if (id == null) return null;
  if (!ACCOUNT_USAGES.includes(location.usage)) return 'Only inventory loss and production locations have a stock valuation account';
  const account = read(db, 'account.account', id);
  if (!account || account.active === false) return 'Select an active stock valuation account';
  if (EXCLUDED_ACCOUNT_TYPES.includes(account.account_type)) return 'Select an account that is not receivable, payable, cash or credit card';
  return accountInCompany(account, location.company_id ?? 1) ? null : 'The stock valuation account belongs to another company';
}

export const extendLotForValuation = (base) => ({
  ...base,
  onWrite: revaluesOnWrite(base, 'stock.lot'),
});

export const valuationChangeModels = {
  get product() {
    const base = purchaseOrderLineModels.product;
    return {
      ...base,
      onWrite: revaluesOnWrite(base, 'product'),
      guard: (db, before, after, ctx, vals) => base.guard?.(db, before, after, ctx, vals) ?? lotValuatedSwitchGuard(db, before, after),
    };
  },
  get 'product.category'() {
    const base = productConfigModels['product.category'];
    return { ...base, onWrite: revaluesOnWrite(base, 'product.category') };
  },
  get 'stock.location'() {
    const base = routeModels['stock.location'];
    return {
      ...base,
      fields: {
        ...base.fields,
        valuation_account_id: {
          type: 'many2one', relation: 'account.account', label: 'Stock Valuation Account',
          domain: (account, r) => account.active !== false && !EXCLUDED_ACCOUNT_TYPES.includes(account.account_type) && accountInCompany(account, r?.company_id ?? 1),
          hideWhen: (r) => !ACCOUNT_USAGES.includes(r?.usage),
          help: 'Account booked against stock that leaves for or comes back from this location: the loss account of an inventory loss location, the cost of production account of a production location',
        },
      },
      onchange: (r, key, db, ctx) => ({ ...base.onchange?.(r, key, db, ctx), ...(key === 'usage' && !ACCOUNT_USAGES.includes(r.usage) && r.valuation_account_id ? { valuation_account_id: null } : {}) }),
      guard: (db, before, after, ctx, vals) => base.guard?.(db, before, after, ctx, vals) ?? locationAccountError(db, before, after, ctx),
      form: { ...base.form, groups: [...base.form.groups, ['valuation_account_id']] },
    };
  },
};
