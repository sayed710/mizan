import { updateSettings } from '../orm.js';
import { visibleAccountingMenus } from './analytic-setting.js';

export const INVENTORY_FEATURE_DEFAULTS = {
  group_stock_tracking_lot: true,
  group_stock_picking_batch: true,
  group_warning_stock: false,
  group_stock_production_lot: true,
  group_lot_on_delivery_slip: false,
  group_lot_on_invoice: false,
  group_stock_multi_locations: true,
  group_stock_adv_location: true,
  // Odoo's "Expiration Dates" (module_product_expiry): off in a new Odoo database, on here so that databases saved
  // before the setting keep the expiry dates they always showed.
  module_product_expiry: true,
  group_stock_tracking_owner: false,
};

export const INVENTORY_FEATURE_KEYS = Object.keys(INVENTORY_FEATURE_DEFAULTS);

export const MULTI_LOCATION_WAREHOUSE_ERROR = "You can't deactivate the multi-location feature if you have more than one warehouse per company";

/** Whether a company has several active warehouses. */
function manyWarehouses(db) {
  const seen = new Set();
  return (db?.records?.['stock.warehouse'] ?? []).some((w) => {
    if (w?.active === false) return false;
    const company = w?.company_id ?? 1;
    if (seen.has(company)) return true;
    seen.add(company);
    return false;
  });
}

/** Whether an Inventory feature is on. Existing features default to on; several warehouses always need storage locations. */
export function inventoryFeature(db, key) {
  const val = db?.settings?.[key];
  const on = typeof val === 'boolean' ? val : Boolean(INVENTORY_FEATURE_DEFAULTS[key]);
  return on || (key === 'group_stock_multi_locations' && manyWarehouses(db));
}

/** Resolve dependency rules and multi-warehouse guard for Inventory feature changes. */
export function resolveInventoryFeaturePatch(db, patch, { checkWarehouses = true } = {}) {
  const next = {};
  for (const key of INVENTORY_FEATURE_KEYS) {
    if (typeof patch?.[key] === 'boolean') next[key] = patch[key];
  }
  if (next.group_stock_multi_locations === false && checkWarehouses && manyWarehouses(db)) throw new Error(MULTI_LOCATION_WAREHOUSE_ERROR);
  if (next.group_stock_adv_location === true && next.group_stock_multi_locations === undefined) {
    next.group_stock_multi_locations = true;
  }
  const multi = next.group_stock_multi_locations ?? inventoryFeature(db, 'group_stock_multi_locations');
  if (!multi) next.group_stock_adv_location = false;
  // Expiration dates are kept on lots: switching them on switches lots on (product_expiry's _enable_tracking_numbers),
  // switching lots off switches them off (stock's _onchange_group_stock_production_lot).
  if (next.module_product_expiry === true && next.group_stock_production_lot === undefined) next.group_stock_production_lot = true;
  const lots = next.group_stock_production_lot ?? inventoryFeature(db, 'group_stock_production_lot');
  if (!lots) {
    next.group_lot_on_delivery_slip = false;
    next.module_product_expiry = false;
  }
  return next;
}

/** Update db.settings with validated Inventory feature flags and dependency cascades. */
export function applyInventoryFeatureSettings(db, patch) {
  return updateSettings(db, resolveInventoryFeaturePatch(db, patch));
}

/** Filter menu tree by feature flags and app-specific menu visibility. */
export function visibleMenus(menus, db, appId = null) {
  const base = appId === 'accounting' ? visibleAccountingMenus(menus, db) : menus;
  return (base ?? []).reduce((out, item) => {
    if (item.feature && !inventoryFeature(db, item.feature)) return out;
    if (!item.children) {
      out.push(item);
      return out;
    }
    const children = visibleMenus(item.children, db);
    if (children.length) out.push({ ...item, children });
    return out;
  }, []);
}
