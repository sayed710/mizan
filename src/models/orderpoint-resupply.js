// Reordering rule inter-warehouse resupply resolution, ordering, and info-window options.
import { read, search, write } from '../orm.js';
import { today } from './common.js';
import { childLocationIds, pastRemoval } from './location-strategy.js';
import { computeQtyToOrder, defaultRuleRoute } from './orderpoint-forecast.js';
import { quantReservationMap } from './picking.js';
import { resupplyChain } from './resupply.js';
import { defaultStockLocationId } from './stock-location.js';
import { uomForLegacy } from './uom.js';

/** Whether `route` is an active resupply route into `warehouseId` from a supplier warehouse that is still active. */
export const isResupplyRouteFor = (db, route, warehouseId) => Boolean(
  route
  && route.active !== false
  && warehouseId
  && route.supplied_wh_id === warehouseId
  && route.supplier_wh_id
  && read(db, 'stock.warehouse', route.supplier_wh_id)?.active !== false,
);

const categoryRouteIds = (db, categoryId) => {
  const ids = [];
  const seen = new Set();
  for (let c = categoryId ? read(db, 'product.category', categoryId) : null; c && !seen.has(c.id); c = c.parent_id ? read(db, 'product.category', c.parent_id) : null) {
    seen.add(c.id);
    if (c.route_id) ids.push(c.route_id);
  }
  return ids;
};

/** Resolve the active resupply route an orderpoint uses, keeping an empty `route_id` empty on the rule. */
export function effectiveResupplyRoute(db, op, prod) {
  if (!op?.warehouse_id || op.route_id === 'buy' || op.route_id === 'manufacture') return null;
  if (op.route_id === 'resupply' && op.resupply_route_id) {
    const chosen = read(db, 'stock.route', op.resupply_route_id);
    return isResupplyRouteFor(db, chosen, op.warehouse_id) ? chosen : null;
  }
  if (op.route_id && op.route_id !== 'resupply') return null;
  if (prod?.route_id) {
    const pr = read(db, 'stock.route', prod.route_id);
    if (isResupplyRouteFor(db, pr, op.warehouse_id)) return pr;
  }
  const firstCatRouteId = categoryRouteIds(db, prod?.categ_id)[0];
  if (!firstCatRouteId) return null;
  const cr = read(db, 'stock.route', firstCatRouteId);
  return isResupplyRouteFor(db, cr, op.warehouse_id) ? cr : null;
}

/** Default rule route: empty when product/category has a resupply route for `r.warehouse_id`, else manufacture/buy. */
export function defaultOrderpointRoute(db, r, prod) {
  if (!prod) return r?.route_id ?? 'buy';
  if (effectiveResupplyRoute(db, { ...r, route_id: null }, prod)) return null;
  const bom = search(db, 'mrp.bom').find((b) => b.product_id === prod.id);
  return defaultRuleRoute(prod, Boolean(bom));
}

/** Validate `op.resupply_route_id` against warehouse ownership and active status on change. */
export function orderpointResupplyError(db, before, r) {
  if (!r.resupply_route_id) return null;
  const route = read(db, 'stock.route', r.resupply_route_id);
  if (!route) return 'Select an existing resupply route for this warehouse';
  if (!route.supplied_wh_id || !route.supplier_wh_id || route.supplied_wh_id !== r.warehouse_id) {
    return 'Resupply route must belong to this warehouse';
  }
  const changed = !before || before.resupply_route_id !== r.resupply_route_id || before.warehouse_id !== r.warehouse_id;
  if (changed && route.active === false) return 'Select an active resupply route for this warehouse';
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
  const routeIds = [...new Set([op.route_id === 'resupply' ? op.resupply_route_id : null, prod.route_id, ...categoryRouteIds(db, prod.categ_id)].filter(Boolean))];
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
      lead_days: 0,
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
  const patch = { route_id: 'resupply', resupply_route_id: route.id };
  if (available) {
    const supplier = read(db, 'stock.warehouse', route.supplier_wh_id);
    const prod = read(db, 'product', op.product_id);
    patch.qty_to_order_manual = supplierFreeQty(db, op, supplier, prod);
  }
  return write(db, 'stock.warehouse.orderpoint', op.id, patch);
}
