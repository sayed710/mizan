// Where manufacturing takes components to and brings finished goods from (Odoo 20 product
// `property_stock_production`, mrp.production `production_location_id`), and the account that location books to.
import { getActiveCompany, read } from '../orm.js';
import { configuredAccount } from './configured-account.js';
import { inventoryFeature } from './inventory-features.js';

/** A location a product may name for its manufacturing: an active production location of the product's company. */
const usable = (location, product) => location?.usage === 'production' && location.active !== false
  && (!product?.company_id || (location.company_id ?? 1) === product.company_id);

/**
 * The production location of `product` in `company` (Odoo `_compute_production_location`): the product's own, when it is
 * an active production location of that company, else the company's first production location, or null without one.
 */
export function productionLocationFor(db, product, company) {
  const own = product?.property_stock_production ? read(db, 'stock.location', product.property_stock_production) : null;
  if (usable(own, { company_id: company })) return own;
  return (db.records['stock.location'] ?? []).filter((l) => l.usage === 'production' && l.active !== false && (l.company_id ?? 1) === company)
    .sort((a, b) => a.id - b.id)[0] ?? null;
}

/**
 * The production location an order uses: the one stored when it was made. An order made before it was stored uses its
 * product's while still open; one already completed then used the company's production location, and keeps that, so a
 * product's location named afterwards does not rewrite its history.
 */
export function moProductionLocation(db, mo) {
  const company = mo?.company_id ?? 1;
  const stored = mo?.production_location_id ? read(db, 'stock.location', mo.production_location_id) : null;
  if (stored?.usage === 'production' && (stored.company_id ?? 1) === company) return stored;
  return productionLocationFor(db, mo?.state === 'done' ? null : read(db, 'product', mo?.product_id), company);
}

/**
 * How stock moved to or from a production location is booked (Odoo stock.location `_get_valuation_account`): against
 * the location's own stock valuation account when it has one, else the company's production cost account as before.
 */
export function productionCounterpart(db, location, company) {
  return location?.valuation_account_id
    ? { counterpart: configuredAccount(db, location.valuation_account_id, company, 'stock valuation', location.name || 'the location') }
    : { counterpart_role: 'production' };
}

const productField = {
  property_stock_production: {
    type: 'many2one', relation: 'stock.location', label: 'Production Location',
    help: 'Manufacturing orders of this product take components to and bring it from this location instead of the company\'s.',
    domain: (location, product) => usable(location, product ?? {}), hideWhen: (_r, db) => !inventoryFeature(db, 'group_stock_multi_locations'),
  },
};

export function extendProductForProductionLocation(base) {
  return {
    ...base,
    fields: { ...base.fields, ...productField },
    guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals)
      || (r.property_stock_production && ['property_stock_production', 'company_id'].some((key) => (r[key] ?? null) !== (before?.[key] ?? null)) && !usable(read(db, 'stock.location', r.property_stock_production), r)
        ? 'Select an active production location of the product\'s company' : null),
    form: { ...base.form, tabs: base.form.tabs.map((tab) => (tab.label !== 'Inventory' ? tab : {
      ...tab, groups: tab.groups.map((g) => (g.title !== 'Logistics' ? g : { ...g, fields: [...g.fields, 'property_stock_production'] })),
    })) },
  };
}

/**
 * Kept on the order as Odoo stores its computed field: set from the product and the company, and again when either
 * changes; a backorder goes on at the location of the order it continues (Odoo copies that order's moves). It is never chosen by hand: a submitted location is replaced by the one the order already uses (for an
 * order made before it was stored, the one it is completed with), so no caller can reroute its stock entries.
 */
const located = (db, vals, before = null) => {
  if (!vals) return vals;
  if (!before || ['product_id', 'company_id'].some((key) => key in vals && (vals[key] ?? null) !== (before[key] ?? null))) {
    const productId = 'product_id' in vals ? vals.product_id : before?.product_id;
    const company = ('company_id' in vals ? vals.company_id : before?.company_id) ?? (before ? 1 : getActiveCompany() ?? 1);
    const parent = !before && vals.backorder_of ? read(db, 'mrp.production', vals.backorder_of) : null;
    if (parent && parent.product_id === productId && (parent.company_id ?? 1) === company) return { ...vals, production_location_id: moProductionLocation(db, parent)?.id ?? null };
    return { ...vals, production_location_id: productionLocationFor(db, read(db, 'product', productId), company)?.id ?? null };
  }
  if (!('production_location_id' in vals)) return vals;
  return { ...vals, production_location_id: moProductionLocation(db, before)?.id ?? null };
};

export function extendProductionForLocation(base) {
  return {
    ...base,
    fields: { ...base.fields, production_location_id: { type: 'many2one', relation: 'stock.location', label: 'Production Location', readonly: true, hidden: true } },
    prepareCreate: (db, vals) => {
      const prepared = base.prepareCreate?.(db, vals) ?? { db, vals };
      return { db: prepared.db, vals: located(prepared.db, prepared.vals) };
    },
    prepareWrite: (db, vals, before) => {
      const prepared = base.prepareWrite?.(db, vals, before) ?? { db, vals };
      return { db: prepared.db, vals: located(prepared.db, prepared.vals, before) };
    },
  };
}
