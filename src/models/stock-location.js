// Read-only lookup shared by stock availability, valuation, operation types and scrap.
import { getActiveCompany, read } from '../orm.js';

/** Warehouse stock location, or the first internal location of the company. */
export function defaultStockLocationId(db, company, { requireExisting = false } = {}) {
  const warehouse = (db.records['stock.warehouse'] ?? []).find((w) => (w.company_id ?? 1) === company && w.lot_stock_id);
  const id = warehouse?.lot_stock_id;
  // Quant initialization historically falls back if a warehouse references a missing location.
  if (id && (!requireExisting || read(db, 'stock.location', id))) return id;
  return (db.records['stock.location'] ?? []).find((l) => l.usage === 'internal' && (l.company_id ?? 1) === company)?.id;
}

const LEGACY_EXTERNAL = { supplier: 'Vendors', customer: 'Customers' };

/**
 * The company's partner location for `usage` 'supplier' (Vendors) or 'customer' (Customers). Locations stored
 * before these usages existed are the 'view' locations named Vendors / Customers; inactive records are ignored.
 */
export function externalLocationId(db, usage, company) {
  const all = (db.records['stock.location'] ?? []).filter((l) => (l.company_id ?? 1) === company && l.active !== false);
  return (all.find((l) => l.usage === usage) ?? all.find((l) => l.usage === 'view' && l.name === LEGACY_EXTERNAL[usage]))?.id;
}

/** Active company-scoped scrap location (distinct from inventory adjustment locations). */
export function scrapLocationId(db, company) {
  return (db.records['stock.location'] ?? [])
    .filter((l) => l.active !== false && l.usage === 'inventory' && (l.company_id ?? 1) === company && l.name === 'Scrap')
    .sort((a, b) => a.id - b.id)[0]?.id ?? null;
}

const locById = (db, id) => (db.records['stock.location'] ?? []).find((l) => l.id === id);

/** Warehouse whose locations contain this one: its stock location's parent (the warehouse view) or one of its locations. */
export function locationWarehouseId(db, loc) {
  if (!loc) return null;
  const chain = new Set([loc.id]);
  let cur = loc.parent_id ? locById(db, loc.parent_id) : null;
  while (cur && !chain.has(cur.id)) {
    chain.add(cur.id);
    cur = cur.parent_id ? locById(db, cur.parent_id) : null;
  }
  for (const wh of db.records['stock.warehouse'] ?? []) {
    const root = locById(db, wh.lot_stock_id)?.parent_id;
    const own = [root, wh.lot_stock_id, wh.wh_input_stock_loc_id, wh.wh_qc_stock_loc_id, wh.wh_pack_stock_loc_id, wh.wh_output_stock_loc_id].filter(Boolean);
    if (own.some((id) => chain.has(id))) return wh.id;
  }
  return null;
}

/** Company's active inter-warehouse transit location id, or null if not yet created. */
export function transitLocationId(db, company = 1) {
  return (db.records['stock.location'] ?? []).find(
    (l) => l.usage === 'transit' && l.name === 'Inter-warehouse transit' && l.active !== false && (l.company_id ?? 1) === company,
  )?.id ?? null;
}

/** Expected operation type code for an internal transfer crossing the transit location boundary. */
export function transitEdgeCode(db, vals) {
  if ((vals?.picking_type ?? 'outgoing') !== 'internal') return null;
  const src = vals.location_id ? read(db, 'stock.location', vals.location_id) : null;
  const dest = vals.location_dest_id ? read(db, 'stock.location', vals.location_dest_id) : null;
  if (src?.usage === 'transit' && dest?.usage !== 'transit') return 'incoming';
  if (dest?.usage === 'transit' && src?.usage !== 'transit') return 'outgoing';
  return null;
}

/** Active main warehouse of `company` (preferring code 'WH'). */
export function mainWarehouse(db, company = 1) {
  const eligible = (db.records['stock.warehouse'] ?? []).filter((w) => (w.company_id ?? 1) === company && w.active !== false);
  return eligible.find((w) => w.code === 'WH') ?? eligible[0];
}

/** Which of a warehouse's operation types a transfer is, from its code and locations. */
export function warehouseTypeField(wh, code, src, dest) {
  if (code === 'incoming') return 'in_type_id';
  if (code === 'outgoing') return 'out_type_id';
  if (src === wh.lot_stock_id && src && [wh.wh_pack_stock_loc_id, wh.wh_output_stock_loc_id].includes(dest)) return 'pick_type_id';
  if (src && src === wh.wh_pack_stock_loc_id && dest === wh.wh_output_stock_loc_id) return 'pack_type_id';
  if (src && src === wh.wh_input_stock_loc_id && dest === wh.wh_qc_stock_loc_id) return 'qc_type_id';
  if (src && [wh.wh_input_stock_loc_id, wh.wh_qc_stock_loc_id].includes(src) && dest === wh.lot_stock_id) return 'store_type_id';
  return 'int_type_id';
}

/** Warehouse a transfer belongs to: its own, the one holding its locations, else the company's main warehouse. */
export function transferWarehouse(db, vals, company, { activeOnly = false } = {}) {
  const own = vals.warehouse_id && read(db, 'stock.warehouse', vals.warehouse_id);
  if (own) return (own.company_id ?? 1) === company && (!activeOnly || own.active !== false) ? own : null;
  const order = vals.picking_type === 'incoming' ? [vals.location_dest_id, vals.location_id] : [vals.location_id, vals.location_dest_id];
  for (const id of order) {
    const wh = read(db, 'stock.warehouse', locationWarehouseId(db, read(db, 'stock.location', id)));
    if (wh && (wh.company_id ?? 1) === company) return !activeOnly || wh.active !== false ? wh : null;
  }
  return mainWarehouse(db, company) ?? null;
}

const isTypeSelectable = (db, type) => {
  if (!type || type.active === false) return false;
  const wh = type.warehouse_id && read(db, 'stock.warehouse', type.warehouse_id);
  return !wh || wh.active !== false;
};

/** Resolve the operation type id for transfer `vals` without mutating `db`. */
export function resolvePickingTypeId(db, vals, { activeOnly = false, seen = new Set() } = {}) {
  const code = vals.picking_type ?? 'outgoing';
  const expectedCode = transitEdgeCode(db, vals) ?? code;
  const company = vals.company_id ?? getActiveCompany() ?? 1;
  const types = db.records['stock.picking.type'] ?? [];
  if (code === 'dropship') {
    return types.find((t) => t.code === 'dropship' && !t.warehouse_id && (t.company_id ?? 1) === company && (!activeOnly || t.active !== false))?.id ?? null;
  }
  if (vals.return_of && !seen.has(vals.return_of)) {
    const nextSeen = new Set(seen);
    if (vals.id != null) nextSeen.add(vals.id);
    nextSeen.add(vals.return_of);
    const original = read(db, 'stock.picking', vals.return_of);
    if (original) {
      const origTypeId = original.picking_type_id ?? resolvePickingTypeId(db, original, { activeOnly: false, seen: nextSeen });
      const backId = origTypeId && read(db, 'stock.picking.type', origTypeId)?.return_picking_type_id;
      const back = backId && read(db, 'stock.picking.type', backId);
      if (back && back.code === expectedCode && (back.company_id ?? 1) === company && (!activeOnly || isTypeSelectable(db, back))) return back.id;
    }
  }
  if (vals.backorder_id && !seen.has(vals.backorder_id)) {
    const nextSeen = new Set(seen);
    if (vals.id != null) nextSeen.add(vals.id);
    nextSeen.add(vals.backorder_id);
    const parent = read(db, 'stock.picking', vals.backorder_id);
    if (parent) {
      const parentTypeId = parent.picking_type_id ?? resolvePickingTypeId(db, parent, { activeOnly: false, seen: nextSeen });
      const parentType = parentTypeId && read(db, 'stock.picking.type', parentTypeId);
      if (parentType && parentType.code === expectedCode && (parentType.company_id ?? 1) === company && (!activeOnly || isTypeSelectable(db, parentType))) return parentType.id;
    }
  }
  const wh = transferWarehouse(db, vals, company, { activeOnly });
  if (!wh?.lot_stock_id) return null;
  const field = warehouseTypeField(wh, expectedCode, vals.location_id ?? null, vals.location_dest_id ?? null);
  const id = wh[field] ?? null;
  if (!id) return null;
  return !activeOnly || isTypeSelectable(db, read(db, 'stock.picking.type', id)) ? id : null;
}

/** Effective operation type record for `picking`, or null for untyped/already-done scrap/inventory moves. */
export function effectivePickingType(db, picking) {
  if (!picking || (!picking.picking_type_id && !picking.picking_type && picking.id == null)) return null;
  if (picking.picking_type_id) return read(db, 'stock.picking.type', picking.picking_type_id) ?? null;
  if (picking.state === 'done') return null;
  const id = resolvePickingTypeId(db, picking);
  return id ? (read(db, 'stock.picking.type', id) ?? null) : null;
}

/** Whether Show Allocation is active for an operation type (ON by default for a warehouse's Receipts type only). */
export function showAllocationReport(db, type) {
  if (!type || !['incoming', 'internal'].includes(type.code)) return false;
  if (type.auto_show_allocation_report !== undefined && type.auto_show_allocation_report !== null) {
    return Boolean(type.auto_show_allocation_report);
  }
  return (db?.records?.['stock.warehouse'] ?? []).some((w) => w.in_type_id === type.id);
}

/** Next unused transfer reference for `prefix`, keeping existing counters and never reusing an existing name. */
export function nextPickingName(db, prefix) {
  const all = db.records['stock.picking'] ?? [];
  const used = all.filter((r) => r.name?.startsWith(prefix)).map((r) => Number(r.name.slice(prefix.length)));
  const mark = db.numbering?.['stock.picking']?.[prefix] ?? 0;
  let n = Math.max(0, mark, ...used.filter(Number.isSafeInteger)) + 1;
  const taken = new Set(all.map((p) => p.name).filter(Boolean));
  const format = (v) => `${prefix}${String(v).padStart(5, '0')}`;
  while (taken.has(format(n))) n += 1;
  return format(n);
}

/**
 * The company's active inventory-loss location for physical counts, or null before its first count. The Scrap
 * location is an inventory-loss location too, but counts never use it. A product may name its own place.
 */
export function inventoryAdjustmentLocation(db, company, product = null) {
  const own = product?.property_stock_inventory ? read(db, 'stock.location', product.property_stock_inventory) : null;
  if (own?.usage === 'inventory' && own.active !== false && (own.company_id ?? 1) === company) return own;
  const rows = (db.records['stock.location'] ?? []).filter((l) => l.usage === 'inventory' && l.active !== false && l.name !== 'Scrap' && (l.company_id ?? 1) === company);
  return rows.find((l) => l.name === 'Inventory Adjustment') ?? rows[0] ?? null;
}
