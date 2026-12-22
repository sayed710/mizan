import { create, read, search, write } from '../orm.js';
import { locationWarehouseId, transitLocationId } from './stock-location.js';
import { createChain, ensureWarehouseLocations, warehouseStepPath } from './warehouse.js';
import { ruleChain, stepForecast } from './rule-steps.js';
import { addDays, today } from './common.js';

export { transitLocationId };

/** Ensure the company's single active inter-warehouse transit location exists and return `{ db, id }`. */
export function ensureTransitLocation(db, company = 1) {
  const id = transitLocationId(db, company);
  if (id) return { db, id };
  return create(db, 'stock.location', {
    name: 'Inter-warehouse transit',
    usage: 'transit',
    company_id: company,
    active: true,
  });
}

/** Standard Odoo name for a warehouse resupply route. */
export const resupplyRouteName = (suppliedName, supplierName) => `${suppliedName}: Supply Product from ${supplierName}`;

/** Validate `wh.resupply_wh_ids` against company, self-resupply, existence and active state on add. */
export function resupplyWarehouseError(db, wh, before = null) {
  const prev = new Set(before?.resupply_wh_ids ?? []);
  for (const id of wh.resupply_wh_ids ?? []) {
    if (!Number.isInteger(id)) return 'Select an existing warehouse';
    if (id === wh.id) return 'A warehouse cannot resupply itself';
    const supplier = read(db, 'stock.warehouse', id);
    if (!supplier) return 'Select an existing warehouse';
    if ((supplier.company_id ?? 1) !== (wh.company_id ?? 1)) return 'Resupply warehouses must belong to the same company';
    if (!prev.has(id) && supplier.active === false) return 'Select an active warehouse';
  }
  return null;
}

const findResupplyRoute = (db, suppliedId, supplierId) => search(db, 'stock.route', { includeArchived: true })
  .find((r) => r.supplied_wh_id === suppliedId && r.supplier_wh_id === supplierId);

/** Odoo _get_inter_warehouse_route_values: a resupply route applies on products, categories and warehouses, not on order lines. */
export const RESUPPLY_ROUTE_FLAGS = Object.freeze({ product_selectable: true, product_categ_selectable: true, warehouse_selectable: true, sale_selectable: false });

function upsertResupplyRoute(db, supplied, supplier, active, sentRoutes) {
  const name = resupplyRouteName(supplied.name, supplier.name);
  const existing = findResupplyRoute(db, supplied.id, supplier.id);
  if (existing) {
    const patch = {};
    if (existing.name !== name) patch.name = name;
    if ((existing.active !== false) !== active) patch.active = active;
    return Object.keys(patch).length ? write(db, 'stock.route', existing.id, patch) : db;
  }
  if (!active) return db;
  if (sentRoutes.some((r) => r?.supplied_wh_id === supplied.id && r?.supplier_wh_id === supplier.id && !read(db, 'stock.route', r.id))) {
    return db;
  }
  return create(db, 'stock.route', {
    name,
    active: true,
    company_id: supplied.company_id ?? 1,
    supplied_wh_id: supplied.id,
    supplier_wh_id: supplier.id,
    ...RESUPPLY_ROUTE_FLAGS,
    supply_rule_ids: [{ sequence: 10, action: 'stock' }],
  }).db;
}

/** Keep auto-managed resupply `stock.route` records synchronized when warehouse `wh` changes. */
export function syncWarehouseResupplyRoutes(db, wh, _before = null, sentRoutes = []) {
  let next = db;
  const selected = new Set(wh.resupply_wh_ids ?? []);
  const whActive = wh.active !== false;
  for (const supplierId of selected) {
    const supplier = read(next, 'stock.warehouse', supplierId);
    if (!supplier) continue;
    next = upsertResupplyRoute(next, wh, supplier, whActive && supplier.active !== false, sentRoutes);
  }
  const allRoutes = search(next, 'stock.route', { includeArchived: true });
  for (const r of allRoutes) {
    if (r.supplied_wh_id === wh.id && !selected.has(r.supplier_wh_id) && r.active !== false) {
      next = write(next, 'stock.route', r.id, { active: false });
    } else if (r.supplier_wh_id === wh.id && r.supplied_wh_id) {
      const supplied = read(next, 'stock.warehouse', r.supplied_wh_id);
      if (!supplied) continue;
      const desiredName = resupplyRouteName(supplied.name, wh.name);
      const shouldBeActive = whActive && supplied.active !== false && (supplied.resupply_wh_ids ?? []).includes(wh.id);
      const patch = {};
      if (r.name !== desiredName) patch.name = desiredName;
      if ((r.active !== false) !== shouldBeActive) patch.active = shouldBeActive;
      if (Object.keys(patch).length) next = write(next, 'stock.route', r.id, patch);
    }
  }
  return next;
}

const stepSpecs = (wh, path, lines, isOutgoing) => path.slice(1).map((location_dest_id, i) => ({
  warehouse_id: wh.id,
  location_id: path[i],
  location_dest_id,
  picking_type: 'internal',
  ...(isOutgoing && i === path.length - 2 && wh.out_type_id ? { picking_type_id: wh.out_type_id } : {}),
  ...(!isOutgoing && i === 0 && wh.in_type_id ? { picking_type_id: wh.in_type_id } : {}),
  move_ids: lines.map((l) => ({ ...l })),
}));

/**
 * Create a linked `S -> transit -> W` resupply transfer chain reusing warehouse step paths and `createChain`. `link`
 * adds values to every transfer (e.g. the sale it serves), `move` to the move of `product_id` (e.g. its order line).
 */
export function resupplyChain(db, opts = {}) {
  const routeRec = typeof opts.route === 'number' ? read(db, 'stock.route', opts.route) : opts.route;
  if (opts.route && (!routeRec?.supplied_wh_id || !routeRec?.supplier_wh_id)) throw new Error('Select a resupply route');
  const supplierId = routeRec?.supplier_wh_id ?? opts.fromWarehouseId;
  const suppliedId = routeRec?.supplied_wh_id ?? opts.toWarehouseId;
  let next = db;
  let s = read(next, 'stock.warehouse', supplierId);
  let w = read(next, 'stock.warehouse', suppliedId);
  if (!s || !w) throw new Error('Select existing warehouses');
  if (s.id === w.id) throw new Error('Select two different warehouses');
  if ((s.company_id ?? 1) !== (w.company_id ?? 1)) throw new Error('Resupply warehouses must belong to the same company');
  const lines = opts.lines?.length ? opts.lines : opts.product_id && Number(opts.qty) > 0 ? [{ product_id: opts.product_id, qty: Number(opts.qty), ...(opts.move ?? {}) }] : [];
  if (!lines.length) throw new Error('Add at least one move line');
  if (!s.lot_stock_id || !w.lot_stock_id) {
    next = ensureWarehouseLocations(ensureWarehouseLocations(next, s.id), w.id);
    s = read(next, 'stock.warehouse', s.id);
    w = read(next, 'stock.warehouse', w.id);
  }
  const company = w.company_id ?? 1;
  const ensured = ensureTransitLocation(next, company);
  next = ensured.db;
  const sPath = warehouseStepPath(next, s, 'outgoing', ensured.id);
  const wPath = warehouseStepPath(next, w, 'incoming', ensured.id);
  const fixed = [...stepSpecs(s, sPath, [], true), ...stepSpecs(w, wPath, [], false)];
  const route = routeRec ?? search(next, 'stock.route').find((r) => r.supplied_wh_id === w.id && r.supplier_wh_id === s.id);
  const groups = new Map();
  for (const line of lines) {
    const specs = (route && resupplyRuleSpecs(next, route, w, line.product_id, opts.date)) || fixed.map(({ move_ids: _none, ...spec }) => spec);
    const key = JSON.stringify(specs);
    if (!groups.has(key)) groups.set(key, { specs, lines: [] });
    groups.get(key).lines.push(line);
  }
  const vals = {
    company_id: company,
    origin: opts.origin ?? routeRec?.name ?? '',
    ...(opts.date ? { scheduled_date: opts.date } : {}),
    ...(opts.orderpoint_id ? { orderpoint_id: opts.orderpoint_id } : {}),
    ...(opts.link ?? {}),
  };
  return [...groups.values()].reduce((acc, group) => createChain(acc, group.specs.map(({ date_offset: offset, ...spec }) => ({
    ...spec, move_ids: group.lines.map((l) => ({ ...l, ...(offset && l.date ? { date: addDays(l.date, offset) } : {}) })),
  })), vals), next);
}

/**
 * The steps of a resupply read from the route's rules (Odoo create_resupply_routes): the need in the supplied
 * warehouse's stock pulls from transit, which pulls from the supplier warehouse's stock; each side's push rules add
 * its other steps once the step before is done (push-steps.js). Every step is an internal transfer (transit stock is no company stock). Null when the rules do
 * not lead from the supplier's stock through transit.
 */
function resupplyRuleSpecs(db, route, w, productId, date) {
  const chain = ruleChain(db, productId, w.lot_stock_id, { route_ids: [route.id], warehouse_id: w.id, company_id: w.company_id ?? 1 });
  if (!chain?.steps.length || chain.supply || !chain.reached || !chain.steps.some((step) => read(db, 'stock.location', step.location_id)?.usage === 'transit')) return null;
  const shifted = chain.steps.some((step) => step.offset);
  return chain.steps.map((step) => {
    const wh = step.warehouse_id ?? locationWarehouseId(db, read(db, 'stock.location', step.location_id)) ?? w.id;
    return {
      warehouse_id: wh, location_id: step.location_id, location_dest_id: step.location_dest_id, picking_type: 'internal',
      ...(step.picking_type_id ? { picking_type_id: step.picking_type_id } : {}),
      ...stepForecast(db, step),
      ...(shifted ? { scheduled_date: addDays(date ?? today(), step.offset), date_offset: step.offset } : {}),
    };
  });
}

const isTransit = (db, id) => Boolean(id && read(db, 'stock.location', id)?.usage === 'transit');

function transitSourceAllowed(db, p, src, dest) {
  if (p.picking_type !== 'internal' || !dest || dest.usage !== 'internal') return false;
  if ((dest.company_id ?? 1) !== (src.company_id ?? 1)) return false;
  if (p.backorder_id) {
    const parent = read(db, 'stock.picking', p.backorder_id);
    if (!parent || parent.picking_type !== 'internal' || parent.location_id !== src.id || parent.state !== 'done') return false;
    const dup = (db.records['stock.picking'] ?? []).some(
      (x) => x.id !== p.id && x.backorder_id === parent.id && x.state !== 'cancel',
    );
    return p.state === 'cancel' || !dup;
  }
  if (p.move_orig_picking_id) {
    const orig = read(db, 'stock.picking', p.move_orig_picking_id);
    // An open step whose goods are needed in transit (its forecasted location) brings them there through the step its
    // push rule adds once it is done; the receipt then waits for that step instead (push-steps.js).
    const origDest = orig?.location_dest_id === src.id || (orig?.move_ids ?? []).some((l) => l.location_dest_id === src.id)
      || (orig && orig.state !== 'done' && orig.forecasted_location_id === src.id);
    if (!orig || !origDest) return false;
    const dup = (db.records['stock.picking'] ?? []).some(
      (x) => x.id !== p.id && !x.backorder_id && x.move_orig_picking_id === orig.id && x.state !== 'cancel',
    );
    return p.state === 'cancel' || !dup;
  }
  if (p.return_of) {
    const orig = read(db, 'stock.picking', p.return_of);
    return Boolean(orig && orig.state === 'done' && orig.location_dest_id === src.id && orig.location_id === dest.id);
  }
  return false;
}

const moved = (p) => (p.move_ids ?? []).map((l) => [l.product_id, l.lot_name || '', Number(p.state === 'done' ? l.qty : l.quantity ?? l.qty) || 0]);

/** A receipt and its backorders take no more of a product (or of a named lot) out of transit than their delivery put there. */
function exceedsDelivery(db, p) {
  const orig = p.move_orig_picking_id && p.state !== 'cancel' ? read(db, 'stock.picking', p.move_orig_picking_id) : null;
  if (orig?.state !== 'done') return false;
  const taken = [p, ...(db.records['stock.picking'] ?? []).filter((x) => x.id !== p.id && x.move_orig_picking_id === orig.id && x.state === 'done')].flatMap(moved);
  const delivered = moved(orig);
  const sum = (rows, productId, lot) => rows.reduce((total, [id, name, qty]) => total + (id === productId && (!lot || name === lot) ? qty : 0), 0);
  return moved(p).some(([productId, lot]) => sum(taken, productId) > sum(delivered, productId) + 1e-6
    || (lot && sum(taken, productId, lot) > sum(delivered, productId, lot) + 1e-6));
}

/** Reject any transfer moving stock out of a transit location except its valid chain receipt, backorder, or return. */
export function transitTransferError(db, picking) {
  const dest = picking.location_dest_id ? read(db, 'stock.location', picking.location_dest_id) : null;
  if (picking.state === 'done' && picking.origin === 'Physical Inventory' && dest?.usage === 'inventory'
    && ['incoming', 'outgoing'].includes(picking.picking_type)) return null;
  const lineTransit = (picking.move_ids ?? []).some((l) => l.location_id && isTransit(db, l.location_id) && l.location_id !== picking.location_id);
  if (lineTransit) return 'Transit stock can only move through its receipt';
  if (!isTransit(db, picking.location_id)) return null;
  const src = read(db, 'stock.location', picking.location_id);
  if (!transitSourceAllowed(db, picking, src, dest)) return 'Transit stock can only move through its receipt';
  return exceedsDelivery(db, picking) ? 'A receipt cannot take more than its delivery sent' : null;
}
