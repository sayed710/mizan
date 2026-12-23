// Reordering rule inter-warehouse resupply resolution, ordering, and info-window options.
import { read, write } from '../orm.js';
import { categoryRouteIds, productRouteIds } from './product-routes.js';
import { addDays, today } from './common.js';
import { childLocationIds, pastRemoval } from './location-strategy.js';
import { computeQtyToOrder } from './orderpoint-forecast.js';
import { isResupplyRouteFor, orderpointSupply, rulesFromLocation } from './orderpoint-route.js';
import { ruleLeadDays } from './rule-lead-days.js';
import { quantReservationMap } from './picking.js';
import { resupplyChain } from './resupply.js';
import { createChain } from './warehouse.js';
import { stepForecast } from './rule-steps.js';
import { defaultStockLocationId } from './stock-location.js';
import { uomForLegacy } from './uom.js';

export { isResupplyRouteFor };

/** The resupply route a reordering rule's ordering goes through (orderpoint-route.js orderpointSupply), else null. */
export function effectiveResupplyRoute(db, op, prod) {
  if (!op?.warehouse_id) return null;
  const supply = orderpointSupply(db, op, prod);
  return supply.kind === 'resupply' ? supply.route : null;
}

/**
 * Check a reordering rule's route when it is set or the rule moves: it exists, and is active, of the rule's company
 * and, for a resupply route, one into the rule's warehouse.
 */
export function orderpointRouteError(db, before, r) {
  if (!r.route_id) return null;
  const route = read(db, 'stock.route', r.route_id);
  if (!route) return 'Select an existing route';
  const changed = !before || before.route_id !== r.route_id || before.warehouse_id !== r.warehouse_id || (before.company_id ?? 1) !== (r.company_id ?? 1);
  if (!changed) return null;
  if (route.supplied_wh_id || route.supplier_wh_id) {
    if (route.supplied_wh_id !== r.warehouse_id) return 'Resupply route must belong to this warehouse';
    if (!isResupplyRouteFor(db, route, r.warehouse_id)) return 'Select an active resupply route for this warehouse';
  }
  if (route.active === false) return 'Select an active route';
  if (route.company_id != null && route.company_id !== (r.company_id ?? 1)) return 'Select a route of the same company';
  return null;
}

/** Create the linked `S -> transit -> W` resupply chain for an orderpoint. */
export function resupplyOrderpoint(db, op, route, qty, at) {
  if (!route) throw new Error('Select an active resupply route for this warehouse');
  return resupplyChain(db, {
    route,
    product_id: op.product_id,
    qty,
    origin: op.name,
    date: at,
    orderpoint_id: op.id,
  });
}

const CODE_KIND = { incoming: 'incoming', outgoing: 'outgoing' };

/**
 * The transfers a pull rule creates for a reordering rule (Odoo stock.rule _run_pull for the rule's location): each
 * step of the chain the rules give, from the rule's source to its location, dated by the rules' lead times. With
 * `supplied` (the chain starts from a buy or manufacture rule) the first step waits for what that order brings, as
 * Odoo's make-to-order move waits for its origin move, instead of taking stock already there.
 */
export function pullOrderpoint(db, op, chain, qty, at, { supplied = false } = {}) {
  if (!chain?.steps.length) throw new Error('No rule has been found to replenish this product');
  const shifted = chain.steps.some((s) => s.offset);
  const specs = chain.steps.map((s, i) => ({
    ...(supplied && i === 0 ? { reserve: false } : {}),
    warehouse_id: s.warehouse_id ?? op.warehouse_id, location_id: s.location_id, location_dest_id: s.location_dest_id,
    picking_type: CODE_KIND[read(db, 'stock.picking.type', s.picking_type_id)?.code] ?? 'internal',
    ...(s.picking_type_id ? { picking_type_id: s.picking_type_id } : {}),
    ...stepForecast(db, s),
    ...(shifted ? { scheduled_date: addDays(at, s.offset) } : {}),
    move_ids: [{ product_id: op.product_id, qty }],
  }));
  return createChain(db, specs, { company_id: op.company_id ?? 1, origin: op.name, scheduled_date: at, ...(op.id ? { orderpoint_id: op.id } : {}) });
}

/** Unreserved stock of `prod` in `supplier`'s Stock location and its internal shelves. */
export function supplierFreeQty(db, op, supplier, prod) {
  if (!supplier?.lot_stock_id || !prod) return 0;
  const company = op.company_id ?? supplier.company_id ?? 1;
  const places = new Set(
    [...childLocationIds(db, supplier.lot_stock_id)].filter((id) => read(db, 'stock.location', id)?.usage === 'internal'),
  );
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === prod.id);
  if (!quants.length) {
    const defLoc = defaultStockLocationId(db, company);
    if (supplier.lot_stock_id !== defLoc || (prod.company_id && prod.company_id !== company)) return 0;
    return Math.max(0, Number(prod.qty_available) || 0);
  }
  const usable = quants.filter((q) => (q.company_id ?? 1) === company && places.has(q.location_id) && !(q.lot_id && pastRemoval(db, q.lot_id)));
  const onHand = usable.reduce((sum, q) => sum + (Number(q.quantity) || 0), 0);
  const allocation = quantReservationMap(db, prod.id, company);
  const held = usable.reduce((sum, q) => sum + (allocation.get(q.id) || 0), 0);
  return Math.max(0, onHand - held);
}

const formatQty = (n) => (Number.isInteger(Number(n)) ? Number(n).toFixed(1) : String(Math.round(Number(n) * 1e6) / 1e6));

/** Resupply options for the orderpoint info window across active warehouse routes on the product or its category. */
export function resupplyOptions(db, orderpoint, { at = today() } = {}) {
  const op = typeof orderpoint === 'number' ? read(db, 'stock.warehouse.orderpoint', orderpoint) : orderpoint;
  const prod = op?.product_id ? read(db, 'product', op.product_id) : null;
  if (!op || !prod || !op.warehouse_id) return [];
  const routeIds = [...new Set([op.route_id, ...productRouteIds(prod), ...categoryRouteIds(db, prod.categ_id)].filter(Boolean))];
  const toOrder = op.qty_to_order_manual != null && op.qty_to_order_manual !== ''
    ? Number(op.qty_to_order_manual)
    : computeQtyToOrder(db, op, at);
  const uomName = (prod.uom_id ? read(db, 'uom.uom', prod.uom_id)?.name : uomForLegacy(db, prod.uom || 'unit')?.name) ?? 'Units';
  return routeIds.flatMap((id) => {
    const route = read(db, 'stock.route', id);
    if (!isResupplyRouteFor(db, route, op.warehouse_id)) return [];
    const supplier = read(db, 'stock.warehouse', route.supplier_wh_id);
    if (!supplier?.lot_stock_id) return [];
    const free_qty = supplierFreeQty(db, op, supplier, prod);
    const warning = free_qty < toOrder - 1e-8
      ? `${supplier.name} can only provide ${formatQty(free_qty)} ${uomName}, while the quantity to order is ${formatQty(toOrder)} ${uomName}.`
      : null;
    return [{
      route_id: route.id,
      warehouse_id: supplier.id,
      location_id: supplier.lot_stock_id,
      free_qty,
      // Odoo stock.replenishment.option _compute_lead_time: the lead days of the rules found with this route.
      lead_days: ruleLeadDays(db, rulesFromLocation(db, prod, op.location_id, { routeIds: [route.id], companyId: op.company_id ?? 1 }), prod, { daysToOrder: 0 }).total,
      warning,
    }];
  });
}

/** Choose a resupply route on `orderpointId` and optionally cap manual quantity to available stock in S. */
export function chooseResupply(db, orderpointId, routeId, { available = false } = {}) {
  const op = read(db, 'stock.warehouse.orderpoint', orderpointId);
  if (!op) throw new Error('Reordering rule not found');
  const route = read(db, 'stock.route', routeId);
  if (!isResupplyRouteFor(db, route, op.warehouse_id)) {
    throw new Error('Select an active resupply route for this warehouse');
  }
  const patch = { route_id: route.id };
  if (available) {
    const supplier = read(db, 'stock.warehouse', route.supplier_wh_id);
    const prod = read(db, 'product', op.product_id);
    patch.qty_to_order_manual = supplierFreeQty(db, op, supplier, prod);
  }
  return write(db, 'stock.warehouse.orderpoint', op.id, patch);
}
