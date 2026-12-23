// What will take a product out of a company's stock, or of one warehouse, and what will bring it in.
import { read } from '../orm.js';
import { warehouseOfLocation } from './forecast-pool.js';
import { childLocationIds } from './location-strategy.js';
import { componentMoves } from './orderpoint-forecast.js';
import { heldQty } from './picking.js';
import { forecastDestination } from './putaway.js';
import { defaultStockLocationId } from './stock-location.js';

const EPS = 1e-8;
export const OPEN_PICKING = new Set(['waiting', 'ready']);
export const RESERVING_TYPES = new Set(['outgoing', 'internal']);
export const OPEN_MO = new Set(['confirmed', 'progress']);
const compareDate = (a, b) => (a || '9999-12-31').localeCompare(b || '9999-12-31');

/** The warehouse goods go to when a document names none: the one of the company's own stock location. */
export const mainWarehouseId = (db, company) => warehouseOfLocation(db, defaultStockLocationId(db, company));

/**
 * The places a forecast is about: every internal location of the company database, or those of one warehouse, or the
 * given locations with everything below them (`locationIds`, Odoo's `location` context). A line without a place uses
 * the company's main stock.
 */
export function forecastScope(db, company, warehouseId = null, locationIds = null) {
  const internal = (db.records['stock.location'] ?? []).filter((l) => l.usage === 'internal');
  const main = defaultStockLocationId(db, company);
  if (locationIds) {
    // Odoo 20 parity: a selected location counts itself and every location below it WHATEVER
    // their usage (transit included); only the no-location scopes below keep to internal ones.
    // stock `product.product._get_domain_locations_new` (saas-20.1) builds the child-location
    // domain (`location_id.parent_path =like ...`) with no usage filter, and
    // `_compute_quantities_dict` reads quants (On Hand, Free to Use) through it. So
    // `internal` is deliberately not applied here. Pinned in src/product-stock-figures.test.js.
    const places = new Set();
    for (const id of locationIds) for (const child of childLocationIds(db, id)) places.add(child);
    const mainWarehouse = mainWarehouseId(db, company);
    // A manufacturing order makes and consumes in the main stock of its warehouse.
    const stockOf = (mo) => {
      const warehouse = mo.warehouse_id ?? mainWarehouse;
      return (warehouse ? read(db, 'stock.warehouse', warehouse)?.lot_stock_id : null) ?? main;
    };
    return { warehouseId: null, main, places, holdsMain: places.has(main), makesHere: (mo) => places.has(stockOf(mo)) };
  }
  if (!warehouseId) return { warehouseId: null, main, places: new Set(internal.map((l) => l.id)), holdsMain: true, makesHere: () => true };
  const places = new Set(internal.filter((l) => warehouseOfLocation(db, l.id) === warehouseId).map((l) => l.id));
  const mainWarehouse = mainWarehouseId(db, company);
  return { warehouseId, main, places, holdsMain: places.has(main), makesHere: (mo) => (mo.warehouse_id ?? mainWarehouse) === warehouseId };
}

/** 1 for a transfer line that brings goods into the scope, -1 for one that takes them out, 0 for any other. */
export function boundarySign(picking, line, scope) {
  const fromId = line.location_id ?? picking.location_id ?? null;
  const toId = forecastDestination(picking, line);
  const fromIn = fromId ? scope.places.has(fromId) : scope.holdsMain && ['outgoing', 'internal'].includes(picking.picking_type);
  const toIn = toId ? scope.places.has(toId) : scope.holdsMain && ['incoming', 'internal'].includes(picking.picking_type);
  return Number(toIn) - Number(fromIn);
}

/** The earlier open step that holds the goods of a later one, if any; `here` tells the steps that start in the scope. */
function holdingStep(picking, pickingById, productId, here) {
  const seen = new Set([picking.id]);
  for (let id = picking.move_orig_picking_id; id && !seen.has(id);) {
    seen.add(id);
    const step = pickingById.get(id);
    if (!step || !OPEN_PICKING.has(step.state) || !here(step)) return null;
    if ((step.move_ids ?? []).some((m) => m.product_id === productId && heldQty(step, m) > EPS)) return step;
    id = step.move_orig_picking_id;
  }
  return null;
}

/** The first step still open on the way to a transfer: the goods it needs are taken from where that step starts. */
function firstOpenStep(picking, pickingById, here) {
  let first = picking;
  for (const seen = new Set([picking.id]); ;) {
    const step = pickingById.get(first.move_orig_picking_id);
    if (!step || seen.has(step.id) || !OPEN_PICKING.has(step.state) || !here(step)) return first;
    seen.add(step.id);
    first = step;
  }
}

/** Whether a step can take stock now: it ships or moves goods, and no step before it still has to bring them. */
const reservable = (step, pickingById) => RESERVING_TYPES.has(step.picking_type)
  && (step.move_orig_picking_id == null || pickingById.get(step.move_orig_picking_id)?.state === 'done');

/** What each demand line of a transfer has reserved: its own, or its share of what an earlier step holds for it. */
function reservedPerLine(picking, step, productId) {
  let held = step ? step.move_ids.filter((m) => m.product_id === productId).reduce((sum, m) => sum + heldQty(step, m), 0) : 0;
  return (line) => {
    if (!step) return RESERVING_TYPES.has(picking.picking_type) ? heldQty(picking, line) : 0;
    const take = Math.min(held, Number(line.qty) || 0);
    held -= take;
    return take;
  };
}

function collectPickingFlows(db, productId, company, scope, demands, supplies) {
  const companyPickings = (db.records['stock.picking'] ?? []).filter((p) => (p.company_id ?? 1) === company);
  const pickingById = new Map(companyPickings.map((p) => [p.id, p]));
  const mainStock = scope.main;
  const here = (step) => !scope.warehouseId || scope.places.has(step.location_id ?? mainStock);
  const poSaleById = new Map((db.records['purchase.order'] ?? []).map((po) => [po.id, po.sale_id ?? null]));
  for (const p of companyPickings) {
    if (!OPEN_PICKING.has(p.state)) continue;
    const step = RESERVING_TYPES.has(p.picking_type) ? holdingStep(p, pickingById, productId, here) : null;
    const reservedOf = reservedPerLine(p, step, productId);
    const first = firstOpenStep(p, pickingById, here);
    const docName = p.name || p.origin || `#${p.id}`;
    (p.move_ids ?? []).forEach((m, lineIndex) => {
      const qty = Number(m.qty) || 0;
      if (m.product_id !== productId || qty <= EPS) return;
      const sign = boundarySign(p, m, scope);
      const from = m.location_id ?? p.location_id ?? mainStock;
      const fromWarehouse = warehouseOfLocation(db, from);
      const toWarehouse = warehouseOfLocation(db, forecastDestination(p, m));
      // Goods on their way between two warehouses leave one and arrive in the other.
      const between = !scope.warehouseId && !sign && fromWarehouse && toWarehouse && fromWarehouse !== toWarehouse;
      if (!sign && !between) return;
      const base = { kind: 'picking', id: p.id, lineIndex, docName, docHref: `#/inventory/transfers/${p.id}`, qty, so_line: Number.isInteger(m.so_line) ? m.so_line : null };
      const at = (of) => ({ location: of === p ? from : of.location_id ?? mainStock, lot: m.lot_name || null, packageId: of === p ? m.package_id || null : null, warehouse: fromWarehouse });
      if (sign < 0 || between) demands.push({ ...base, priority: Number(p.priority) || 0, date: p.scheduled_date || m.date || '', reserved: reservedOf(m), holderId: (step ?? p).id, sourceId: reservable(first, pickingById) ? first.id : null, heldAt: at(step ?? p), takenFrom: at(first), sale_id: p.sale_id ?? null });
      if (sign > 0 || between) supplies.push({ ...base, warehouse: toWarehouse, date: m.date || p.scheduled_date || '', remaining: qty, sale_id: p.sale_id ?? (p.purchase_id ? poSaleById.get(p.purchase_id) ?? null : null) });
    });
  }
}

function collectMoFlows(db, productId, company, scope, demands, supplies) {
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company || !OPEN_MO.has(mo.state) || !scope.makesHere(mo)) continue;
    const docName = mo.name || `#${mo.id}`;
    const docHref = `#/manufacturing/orders/${mo.id}`;
    const at = { warehouse: mo.warehouse_id ?? null };
    if (mo.product_id === productId && (Number(mo.product_qty) || 0) > EPS) {
      const qty = Number(mo.product_qty) || 0;
      supplies.push({ kind: 'mo', warehouse: mo.warehouse_id ?? null, id: mo.id, lineIndex: 0, docName, docHref, date: mo.date_finished || mo.date_deadline || mo.date_start || '', qty, remaining: qty, sale_id: mo.sale_id ?? null, so_line: Number.isInteger(mo.so_line) ? mo.so_line : null });
    }
    componentMoves(db, mo).forEach((m, lineIndex) => {
      const qty = Number(m.to_consume) || 0;
      if (m.product_id === productId && qty > EPS) demands.push({ kind: 'mo', id: mo.id, lineIndex, docName, docHref, priority: Number(mo.priority) || 0, date: mo.date_start || mo.date_deadline || '', qty, reserved: mo.components_availability === 'available' ? qty : 0, heldAt: at, takenFrom: at, sale_id: null, so_line: null });
    });
  }
}

/** Open transfers and manufacturing orders that take the product out of the scope (`demands`) or bring it in (`supplies`). */
export function collectForecastFlows(db, productId, company, scope = forecastScope(db, company)) {
  const demands = [];
  const supplies = [];
  collectPickingFlows(db, productId, company, scope, demands, supplies);
  collectMoFlows(db, productId, company, scope, demands, supplies);
  demands.sort((a, b) => (b.priority - a.priority) || compareDate(a.date, b.date) || (a.id - b.id) || (a.lineIndex - b.lineIndex));
  supplies.sort((a, b) => compareDate(a.date, b.date) || (a.id - b.id) || (a.lineIndex - b.lineIndex));
  return { demands, supplies };
}
