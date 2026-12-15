// Odoo 20 location types and fields (stock.location usage, active, company, full name, warehouse, replenishment,
// removal strategy) and the product category's forced removal strategy (the company scrap location is in company.js).
// Extends routes.js stock.location and productconfig.js product.category.
import { write } from '../orm.js';
import { routeModels } from './routes.js';
import { productConfigModels } from './productconfig.js';
import { removalStrategyField, removalStrategyModels } from './location-strategy.js';

const USAGE_HELP = '* Vendor: Virtual location representing the source location for products coming from your vendors'
  + '\n* Virtual: Virtual location used to create a hierarchical structure for your warehouse by aggregating its child locations. Can\'t directly contain products'
  + '\n* Internal: Physical locations inside your warehouses,'
  + '\n* Customer: Virtual location representing the destination location for products sent to your customers'
  + '\n* Inventory Loss: Virtual location serving as the counterpart for inventory operations done to correct stock levels (Physical inventories)'
  + '\n* Production: Virtual counterpart location for production operations. I.e. This location consumes components and produces finished products'
  + '\n* Transit: Counterpart location that should be used for inter-company or inter-warehouses operations';

const locations = (db) => db.records['stock.location'] ?? [];
const byId = (db, id) => locations(db).find((l) => l.id === id);

/** Ancestors of a location, nearest first, stopping at a cycle. */
function ancestors(db, loc) {
  const out = [];
  const seen = new Set([loc.id]);
  for (let p = byId(db, loc.parent_id); p && !seen.has(p.id); p = byId(db, p.parent_id)) { seen.add(p.id); out.push(p); }
  return out;
}

/**
 * Full name: the parent's full name and the name (Odoo _compute_complete_name), except for a virtual location.
 * Mizan stores warehouse locations with their path already in the name ("WH/Stock"); such a name is kept as is.
 */
export function locationCompleteName(db, loc, seen = new Set()) {
  const parent = byId(db, loc.parent_id);
  if (!parent || loc.usage === 'view' || seen.has(parent.id)) return loc.name ?? '';
  seen.add(loc.id);
  const prefix = locationCompleteName(db, parent, seen);
  return !prefix || String(loc.name ?? '').startsWith(`${prefix}/`) ? (loc.name ?? '') : `${prefix}/${loc.name ?? ''}`;
}

/** Descendants of a location (itself included). */
function descendants(db, id) {
  const ids = new Set([id]);
  let size;
  do {
    size = ids.size;
    for (const l of locations(db)) if (ids.has(l.parent_id)) ids.add(l.id);
  } while (ids.size !== size);
  return ids;
}

/** Warehouse whose locations contain this one: its stock location's parent (the warehouse view) or one of its locations. */
export function locationWarehouseId(db, loc) {
  if (!loc) return null;
  const chain = new Set([loc.id, ...ancestors(db, loc).map((l) => l.id)]);
  for (const wh of db.records['stock.warehouse'] ?? []) {
    const root = byId(db, wh.lot_stock_id)?.parent_id;
    const own = [root, wh.lot_stock_id, wh.wh_input_stock_loc_id, wh.wh_qc_stock_loc_id, wh.wh_pack_stock_loc_id, wh.wh_output_stock_loc_id].filter(Boolean);
    if (own.some((id) => chain.has(id))) return wh.id;
  }
  return null;
}

const hasStock = (db, ids) => (db.records['stock.quant'] ?? []).some((q) => ids.has(q.location_id) && Math.abs(Number(q.quantity) || 0) > 1e-8);

function locationGuard(db, before, r) {
  if (before && (before.company_id ?? 1) !== (r.company_id ?? 1)) return 'Changing the company of this record is forbidden at this point, you should rather archive it and create a new one.';
  const parent = r.parent_id ? byId(db, r.parent_id) : null;
  if (r.parent_id && (parent?.id === r.id || (parent && ancestors(db, parent).some((l) => l.id === r.id)))) return 'Location hierarchy cannot contain a cycle';
  // Mizan stamps every location with a company, so a virtual (view) parent may group the locations of several companies.
  if (parent && parent.usage !== 'view' && (parent.company_id ?? 1) !== (r.company_id ?? 1)) return 'Select a parent location in the same company';
  if (before && before.usage !== r.usage && hasStock(db, new Set([r.id]))) {
    return r.usage === 'view' ? "This location's usage cannot be changed to view as it contains products." : "Internal locations having stock can't be converted";
  }
  if (before && before.active !== false && r.active === false) {
    const wh = (db.records['stock.warehouse'] ?? []).find((w) => w.active !== false && (w.lot_stock_id === r.id || byId(db, w.lot_stock_id)?.parent_id === r.id));
    if (wh) return `You cannot archive location ${r.name} because it is used by warehouse ${wh.name}`;
    const internal = new Set([...descendants(db, r.id)].filter((id) => byId(db, id)?.usage === 'internal' || id === r.id));
    if (hasStock(db, internal)) return `You can't disable locations ${r.name} because they still contain products.`;
  }
  if (r.barcode && locations(db).some((l) => l.id !== r.id && l.barcode === r.barcode && (l.company_id ?? 1) === (r.company_id ?? 1))) return 'The barcode for a location must be unique per company!';
  if (r.replenish_location) {
    const family = new Set([...descendants(db, r.id), ...ancestors(db, r).map((l) => l.id)]);
    const other = locations(db).find((l) => l.id !== r.id && l.replenish_location && l.usage === 'internal' && family.has(l.id));
    if (other) return `Another parent/sub replenish location ${other.name} exists, if you wish to change it, uncheck it first`;
  }
  return null;
}

/** Archiving or restoring a location does the same to the locations under it (Odoo stock.location.write). */
function cascadeActive(db, after, before) {
  if (!before || (before.active !== false) === (after.active !== false)) return db;
  let next = db;
  for (const id of descendants(db, after.id)) {
    const child = byId(next, id);
    if (id !== after.id && child && (child.active !== false) !== (after.active !== false)) next = write(next, 'stock.location', id, { active: after.active !== false });
  }
  return next;
}

export const locationFieldModels = {
  ...removalStrategyModels,
  get 'stock.location'() {
    const base = routeModels['stock.location'];
    return {
      ...base,
      fields: {
        ...base.fields,
        usage: { ...base.fields.usage, help: USAGE_HELP, options: [['supplier', 'Vendor'], ['view', 'Virtual'], ['internal', 'Internal'], ['customer', 'Customer'], ['inventory', 'Inventory Loss'], ['production', 'Production'], ['transit', 'Transit']] },
        complete_name: { type: 'char', label: 'Full Location Name', readonly: true, compute: (r, db) => locationCompleteName(db, r) },
        display_name: { type: 'char', label: 'Full Location Name', readonly: true, hidden: true, compute: (r, db) => locationCompleteName(db, r) },
        active: { type: 'boolean', label: 'Active', help: 'By unchecking the active field, you may hide a location without deleting it.' },
        company_id: { type: 'many2one', relation: 'res.company', label: 'Company', help: 'Let this field empty if this location is shared between companies' },
        warehouse_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Warehouse', readonly: true, compute: (r, db) => locationWarehouseId(db, r) },
        replenish_location: { type: 'boolean', label: 'Replenishments', help: 'Trigger replenishment suggestions for this location when required' },
        removal_strategy_id: removalStrategyField(),
      },
      defaults: (id, db) => ({ ...base.defaults?.(id, db), active: true, replenish_location: false }),
      // Only internal locations are replenished (Odoo _compute_replenish_location).
      prepareCreate: (db, vals) => (vals?.replenish_location && (vals.usage ?? 'internal') !== 'internal' ? { db, vals: { ...vals, replenish_location: false } } : undefined),
      onchange: (r, key, db, ctx) => ({ ...base.onchange?.(r, key, db, ctx), ...(key === 'usage' && r.usage !== 'internal' ? { replenish_location: false } : {}) }),
      guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals) ?? locationGuard(db, before, r),
      onWrite: (db, after, before, vals) => cascadeActive(base.onWrite?.(db, after, before, vals) ?? db, after, before),
      filters: [...(base.filters ?? []), [
        { id: 'internal', label: 'Internal', fn: (r) => r.usage === 'internal' },
        { id: 'customer', label: 'Customer', fn: (r) => r.usage === 'customer' },
        { id: 'supplier', label: 'Vendor', fn: (r) => r.usage === 'supplier' },
        { id: 'inventory', label: 'Inventory Loss', fn: (r) => r.usage === 'inventory' },
        { id: 'production', label: 'Production', fn: (r) => r.usage === 'production' },
        { id: 'transit', label: 'Transit', fn: (r) => r.usage === 'transit' },
      ]],
      groupBys: [...(base.groupBys ?? []), 'usage', 'warehouse_id'].filter((g, i, all) => all.indexOf(g) === i),
      searchFields: ['name', 'barcode'],
      kanban: { ...base.kanban, lines: ['complete_name', 'usage'] },
      list: ['complete_name', 'usage', 'warehouse_id', 'company_id', 'barcode'],
      form: { ...base.form, groups: [['parent_id', 'usage', 'company_id', 'warehouse_id'], ['barcode', 'replenish_location', 'removal_strategy_id', 'active']] },
    };
  },
  get 'product.category'() {
    const base = productConfigModels['product.category'];
    return {
      ...base,
      fields: {
        ...base.fields,
        // Stored before removal_strategy_id existed; still read as the forced strategy when the new field is empty.
        removal_strategy: { ...base.fields.removal_strategy, hidden: true },
        removal_strategy_id: { ...removalStrategyField('Force Removal Strategy'), help: 'Set a specific removal strategy that will be used regardless of the source location for this product category.' },
      },
      form: { ...base.form, tabs: base.form.tabs.map((tab) => (tab.label === 'Inventory' ? { ...tab, fields: tab.fields.map((f) => (f === 'removal_strategy' ? 'removal_strategy_id' : f)) } : tab)) },
    };
  },
};
