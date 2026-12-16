// Model definitions, guards, and transfer extension for storage categories and putaway rules.
import { getActiveCompany, read } from '../orm.js';
import { isLocationDescendantOrSelf, placePickingLines } from './putaway.js';
import { defaultStockLocationId } from './stock-location.js';

const ALLOWED_RULE_USAGES = new Set(['internal', 'view', 'transit']);

function lineKey(m) {
  return JSON.stringify([m.product_id ?? null, m.qty ?? null, m.lot_name ?? '', m.package_id ?? null, m.result_package_id ?? null, m.location_dest_id ?? null, m.so_line ?? null, m.po_line ?? null]);
}

const sameOrderLine = (a, b) => a.product_id === b.product_id && (a.so_line ?? null) === (b.so_line ?? null) && (a.po_line ?? null) === (b.po_line ?? null);

/** Lines the write adds: unchanged lines are matched first, then edited ones by product and place, then by product. */
function newLineIndicesOnWrite(beforeMoves, afterMoves) {
  const free = new Set(beforeMoves.keys());
  const added = new Set(afterMoves.keys());
  const same = [
    (a, b) => lineKey(a) === lineKey(b),
    (a, b) => sameOrderLine(a, b) && (a.location_dest_id ?? null) === (b.location_dest_id ?? null),
    sameOrderLine,
  ];
  for (const matches of same) for (const i of [...added]) {
    const found = [...free].find((bi) => matches(beforeMoves[bi], afterMoves[i]));
    if (found === undefined) continue;
    free.delete(found);
    added.delete(i);
  }
  return added;
}

/** Validate storage category assignment on `stock.location`. */
export function locationStorageCategoryGuard(db, r) {
  if (!r.storage_category_id) return null;
  if (r.usage !== 'internal') return 'Only internal locations can use a storage category';
  const cat = read(db, 'stock.storage.category', r.storage_category_id);
  if (!cat || (cat.company_id && cat.company_id !== (r.company_id ?? 1))) return 'Storage category must belong to the same company';
  return null;
}

/** Refuse forged line places outside the transfer's own (its Stock side defaults to the company's stock) or in another company. */
export function pickingPutawayGuard(db, _before, r) {
  const company = r.company_id ?? 1;
  const stockSide = (...types) => (types.includes(r.picking_type) ? defaultStockLocationId(db, company) : null);
  for (const l of r.move_ids ?? []) {
    if (l?.location_id != null) {
      const src = read(db, 'stock.location', l.location_id);
      if (!src) return 'Source location does not exist';
      if (src.company_id != null && src.company_id !== company) return 'Source location must belong to the same company';
      if (!isLocationDescendantOrSelf(db, src.id, r.location_id ?? stockSide('outgoing', 'internal'))) return 'Line source must be within the transfer source';
    }
    if (l?.location_dest_id == null) continue;
    const loc = read(db, 'stock.location', l.location_dest_id);
    if (!loc) return 'Destination location does not exist';
    if (loc.company_id != null && loc.company_id !== company) return 'Destination location must belong to the same company';
    if (!isLocationDescendantOrSelf(db, loc.id, r.location_dest_id ?? stockSide('incoming', 'internal'))) return 'Line destination must be within the transfer destination';
  }
  return null;
}

/** Wrap `stock.picking` so lines run putaway on ready / new-line addition and enforce line destination guards. */
export function extendPickingForPutaway(base) {
  return {
    ...base,
    prepareCreate: (db, vals) => {
      const prep = base.prepareCreate?.(db, vals);
      const nextDb = prep?.db ?? db;
      let nextVals = prep?.vals ?? vals;
      if (nextVals?.state === 'ready' && (nextVals.move_ids ?? []).some((m) => !m.location_dest_id && m.product_id)) {
        nextVals = { ...nextVals, move_ids: placePickingLines(nextDb, nextVals) };
      }
      return { db: nextDb, vals: nextVals };
    },
    prepareWrite: (db, vals, before) => {
      const prep = base.prepareWrite?.(db, vals, before);
      const nextDb = prep?.db ?? db;
      let nextVals = prep?.vals ?? vals;
      const merged = { ...before, ...nextVals };
      if (merged.state === 'ready') {
        const onlyIndices = before?.state === 'ready' && 'move_ids' in nextVals ? newLineIndicesOnWrite(before.move_ids ?? [], merged.move_ids ?? []) : null;
        if (before?.state !== 'ready' || onlyIndices?.size) {
          const placed = placePickingLines(nextDb, merged, { onlyIndices });
          if (JSON.stringify(placed) !== JSON.stringify(merged.move_ids ?? [])) nextVals = { ...nextVals, move_ids: placed };
        }
      }
      return { db: nextDb, vals: nextVals };
    },
    guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals) ?? pickingPutawayGuard(db, before, r),
  };
}

function storageCategoryGuard(db, _before, r) {
  if ((Number(r.max_weight) || 0) < 0) return 'Max weight should be a positive number.';
  const seenProd = new Set();
  for (const l of r.product_capacity_ids ?? []) {
    if ((Number(l.quantity) || 0) <= 0) return 'Quantity should be a positive number.';
    if (l.product_id && seenProd.has(l.product_id)) return 'Multiple capacity rules for one product.';
    seenProd.add(l.product_id);
  }
  const seenPkg = new Set();
  for (const l of r.package_capacity_ids ?? []) {
    if ((Number(l.quantity) || 0) <= 0) return 'Quantity should be a positive number.';
    if (l.package_type_id && seenPkg.has(l.package_type_id)) return 'Multiple capacity rules for one package type.';
    const ptype = l.package_type_id ? read(db, 'stock.package.type', l.package_type_id) : null;
    if (r.company_id && ptype && (ptype.company_id ?? 1) !== r.company_id) return 'Package type must belong to the same company';
    seenPkg.add(l.package_type_id);
  }
  if (r.company_id && (db.records['stock.location'] ?? []).some((l) => l.storage_category_id === r.id && (l.company_id ?? 1) !== r.company_id)) {
    return 'Storage category is used by a location in another company';
  }
  return null;
}

function putawayRuleGuard(db, before, r) {
  const company = r.company_id ?? 1;
  if (before && (before.company_id ?? 1) !== company) return 'Company cannot be changed on a putaway rule';
  if (r.product_id && r.category_id) return 'Set either Product or Product Category on a putaway rule';
  const locIn = r.location_in_id ? read(db, 'stock.location', r.location_in_id) : null;
  const locOut = r.location_out_id ? read(db, 'stock.location', r.location_out_id) : null;
  if (!locIn || (locIn.company_id != null && locIn.company_id !== company) || !ALLOWED_RULE_USAGES.has(locIn.usage)) return 'Select a valid arrival location in the rule company';
  if (!locOut || (locOut.company_id != null && locOut.company_id !== company) || !ALLOWED_RULE_USAGES.has(locOut.usage)) return 'Select a valid destination location in the rule company';
  if (!isLocationDescendantOrSelf(db, locOut.id, locIn.id)) return 'Store to location must be inside When product arrives in';
  if ((r.package_type_ids ?? []).some((id) => (read(db, 'stock.package.type', id)?.company_id ?? 1) !== company)) return 'Package type must belong to the same company';
  if (r.sublocation === 'closest_location' && !r.storage_category_id) return 'Having Category is required for Closest Location';
  if (r.sublocation !== 'closest_location' && r.storage_category_id) return 'Having Category must be empty unless Sublocation is Closest Location';
  if (r.storage_category_id) {
    const cat = read(db, 'stock.storage.category', r.storage_category_id);
    if (!cat || (cat.company_id && cat.company_id !== company)) return 'Storage category must belong to the same company';
  }
  return null;
}

export const putawayModels = {
  'stock.storage.category': {
    label: 'Storage Categories',
    fields: {
      name: { type: 'char', label: 'Storage Category', required: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
      max_weight: { type: 'float', label: 'Max Weight (kg)' },
      allow_new_product: {
        type: 'selection', label: 'Allow New Product',
        options: [['empty', 'If the location is empty'], ['same', 'If all products are same'], ['mixed', 'Allow mixed products']],
      },
      product_capacity_ids: {
        type: 'one2many', label: 'Capacity by Product',
        fields: { product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true }, quantity: { type: 'float', label: 'Quantity', required: true } },
        newLine: () => ({ product_id: null, quantity: 1 }),
      },
      package_capacity_ids: {
        type: 'one2many', label: 'Capacity by Package Type',
        fields: {
          package_type_id: { type: 'many2one', relation: 'stock.package.type', label: 'Package Type', required: true, domain: (pt, r) => !r?.company_id || (pt.company_id ?? 1) === r.company_id },
          quantity: { type: 'float', label: 'Quantity', required: true },
        },
        newLine: () => ({ package_type_id: null, quantity: 1 }),
      },
    },
    defaults: () => ({ max_weight: 0, allow_new_product: 'mixed', product_capacity_ids: [], package_capacity_ids: [] }),
    createDefaults: (_db, vals = {}) => (vals.company_id === undefined ? { company_id: null } : {}),
    guard: storageCategoryGuard,
    list: ['name', 'allow_new_product', 'max_weight', 'company_id'],
    form: {
      title: 'name',
      groups: [['name', 'company_id'], ['max_weight', 'allow_new_product']],
      tabs: [{ label: 'Capacity by Product', fields: ['product_capacity_ids'] }, { label: 'Capacity by Package Type', fields: ['package_capacity_ids'] }],
      smart: [{ label: 'Locations', model: 'stock.location', field: 'storage_category_id', target: 'inventory/locations' }],
    },
  },
  'stock.putaway.rule': {
    label: 'Putaway Rules',
    fields: {
      name: { type: 'char', label: 'Name', compute: (r, db) => [r.location_in_id, r.location_out_id].map((id) => read(db, 'stock.location', id)).filter(Boolean).map((l) => l.complete_name || l.name).join(' → ') },
      sequence: { type: 'integer', label: 'Sequence' },
      location_in_id: { type: 'many2one', relation: 'stock.location', label: 'When product arrives in', required: true, domain: (l, r) => l.active !== false && ALLOWED_RULE_USAGES.has(l.usage) && (l.company_id == null || l.company_id === (r?.company_id ?? 1)) },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', readonlyWhen: (r) => Boolean(r?.category_id), domain: (p, r) => !p.company_id || p.company_id === (r?.company_id ?? 1) },
      category_id: { type: 'many2one', relation: 'product.category', label: 'Product Category', readonlyWhen: (r) => Boolean(r?.product_id) },
      package_type_ids: { type: 'many2many', relation: 'stock.package.type', label: 'Package Type', widget: 'many2many_tags', domain: (pt, r) => (pt.company_id ?? 1) === (r?.company_id ?? 1) },
      location_out_id: { type: 'many2one', relation: 'stock.location', label: 'Store to', required: true, domain: (l, r, db) => l.active !== false && ALLOWED_RULE_USAGES.has(l.usage) && (l.company_id == null || l.company_id === (r?.company_id ?? 1)) && (!r?.location_in_id || isLocationDescendantOrSelf(db, l.id, r.location_in_id)) },
      sublocation: { type: 'selection', label: 'Sublocation', options: [['no', 'No'], ['last_used', 'Last Used'], ['closest_location', 'Closest Location']] },
      storage_category_id: { type: 'many2one', relation: 'stock.storage.category', label: 'Having Category', hideWhen: (r) => r?.sublocation !== 'closest_location', requiredWhen: (r) => r?.sublocation === 'closest_location', domain: (c, r) => !c.company_id || c.company_id === (r?.company_id ?? 1) },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true, readonlyWhen: (r) => Boolean(r?.id) },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ sequence: 10, sublocation: 'no', package_type_ids: [], active: true }),
    createDefaults: (_db, vals = {}) => ({ company_id: vals.company_id ?? getActiveCompany() ?? 1, ...(vals.location_in_id && vals.location_out_id === undefined ? { location_out_id: vals.location_in_id } : {}) }),
    prepareCreate: (db, vals = {}) => (vals.sublocation !== 'closest_location' && vals.storage_category_id ? { db, vals: { ...vals, storage_category_id: null } } : undefined),
    prepareWrite: (db, vals = {}, before) => {
      const nextSub = vals.sublocation ?? before?.sublocation;
      return nextSub !== 'closest_location' && (vals.storage_category_id || before?.storage_category_id) ? { db, vals: { ...vals, storage_category_id: null } } : undefined;
    },
    onchange: (r, key, db) => {
      if (key === 'location_in_id' && r.location_in_id && (!r.location_out_id || !isLocationDescendantOrSelf(db, r.location_out_id, r.location_in_id))) return { location_out_id: r.location_in_id };
      if (key === 'product_id' && r.product_id) return { category_id: null };
      if (key === 'category_id' && r.category_id) return { product_id: null };
      if (key === 'sublocation' && r.sublocation !== 'closest_location') return { storage_category_id: null };
      return {};
    },
    guard: putawayRuleGuard,
    list: ['sequence', 'location_in_id', 'product_id', 'category_id', 'location_out_id', 'sublocation', 'storage_category_id', 'company_id'],
    form: { title: 'name', groups: [['sequence', 'location_in_id', 'product_id', 'category_id', 'package_type_ids'], ['location_out_id', 'sublocation', 'storage_category_id', 'company_id', 'active']] },
  },
};
