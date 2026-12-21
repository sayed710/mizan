// Product form "Replenish" window (Odoo's product.replenish): one manual procurement through the reordering-rule
// code paths. Measured on Odoo 20 in rea_tmp/odoo-ref/replenish-window.md (R1-R5).
import { read, search } from '../orm.js';
import { addDays, today } from './common.js';
import { buyOrderpointOrder } from './orderpoint-buy.js';
import { effectiveSupplierForRule, resolvedRulePlan } from './orderpoint-forecast.js';
import { manufactureBom } from './rule-lead-days.js';
import { pullOrderpoint, resupplyOrderpoint } from './orderpoint-resupply.js';
import { isResupplyRouteFor, orderpointSupply, productBoms, productHasSeller } from './orderpoint-route.js';
import { categoryRouteIds, productRouteIds, routeRules } from './stock-rule-search.js';
import { locationWarehouseId } from './stock-location.js';
import { manufactureOrderpoint, supplyThroughPulls } from './orderpoint.js';
import { productQuantities } from './stock-forecast-report.js';

export const MANUAL_ORIGIN = 'Manual Replenishment';

const companyOf = (db) => db.settings?.current_company_id ?? 1;
const companyWarehouses = (db, companyId) => search(db, 'stock.warehouse').filter((w) => (w.company_id ?? 1) === companyId);

/** Odoo purchase_stock / mrp _is_valid_resupply_route_for_product: Buy needs vendors, Manufacture a bill of materials. */
function validForProduct(db, route, prod, companyId) {
  const rules = routeRules(db, route.id);
  if (rules.some((r) => r.action === 'buy')) return productHasSeller(db, prod, companyId);
  if (rules.some((r) => r.action === 'manufacture')) return productBoms(db, prod, companyId, { normal: true }).length > 0;
  return true;
}

/**
 * The routes the window offers (Odoo stock.replenish.mixin _get_allowed_route_domain, product.replenish
 * _compute_allowed_route_ids): active routes of the company that are selectable on products, the warehouse's routes
 * that can serve the product, and the product category's routes, with a rule into a warehouse location. Mizan also
 * leaves out resupply routes into another warehouse, which cannot replenish the chosen one.
 */
export function replenishRoutes(db, prod, whId, { warehouseRoutes = true } = {}) {
  const companyId = companyOf(db);
  const wh = whId ? read(db, 'stock.warehouse', whId) : null;
  const categRoutes = new Set(categoryRouteIds(db, prod?.categ_id));
  return search(db, 'stock.route').filter((route) => {
    if (route.active === false || (route.company_id != null && route.company_id !== companyId)) return false;
    const warehouseRoute = warehouseRoutes && wh && route.warehouse_selectable && (route.warehouse_ids ?? []).includes(wh.id) && validForProduct(db, route, prod, companyId);
    if (!route.product_selectable && !warehouseRoute && !categRoutes.has(route.id)) return false;
    if ((route.supplied_wh_id || route.supplier_wh_id) && !isResupplyRouteFor(db, route, whId)) return false;
    return routeRules(db, route.id).some((r) => r.location_dest_id && locationWarehouseId(db, read(db, 'stock.location', r.location_dest_id)));
  }).sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0) || a.id - b.id);
}

/**
 * The route the window starts with (Odoo product.replenish default_get with _get_route_domain, and purchase_stock's):
 * the warehouse's reordering rule route for the product, else the first route by sequence that is one of the product's
 * own routes (any route selectable on products when it has none), the Buy route when it has vendors or the Manufacture
 * route when it has a bill of materials, else its first own route of the company.
 */
export function defaultReplenishRouteId(db, prod, whId) {
  const companyId = companyOf(db);
  const rule = search(db, 'stock.warehouse.orderpoint').find((op) => op.product_id === prod.id && op.warehouse_id === whId && op.route_id);
  if (rule) return rule.route_id;
  const own = productRouteIds(prod);
  // Odoo searches the default before a warehouse is set: the warehouse's own routes are not in it.
  const allowed = replenishRoutes(db, prod, whId, { warehouseRoutes: false });
  const global = (key) => search(db, 'stock.route').filter((r) => r.global_route === key && (r.company_id == null || r.company_id === companyId)).map((r) => r.id);
  const extra = new Set([
    ...(productHasSeller(db, prod, companyId) ? global('buy') : []),
    ...(productBoms(db, prod, companyId, { normal: true }).length ? global('manufacture') : []),
  ]);
  const candidates = [...allowed.filter((r) => !own.length || own.includes(r.id)), ...search(db, 'stock.route').filter((r) => extra.has(r.id) && r.active !== false)]
    .sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0) || a.id - b.id);
  if (candidates.length) return candidates[0].id;
  return own.find((id) => {
    const route = read(db, 'stock.route', id);
    return route && route.active !== false && (route.company_id == null || route.company_id === companyId);
  }) ?? null;
}

/** The rule-like object the reordering-rule code orders from; a chosen vendor gets the order (procurement_partner). */
function ruleFor(db, prod, vals) {
  const companyId = companyOf(db);
  const wh = vals.warehouse_id ? read(db, 'stock.warehouse', vals.warehouse_id) : null;
  // Odoo launch_replenishment: a need in the warehouse's stock location, with the chosen route searched first.
  return {
    id: null, name: MANUAL_ORIGIN, origin: MANUAL_ORIGIN, product_id: prod.id, company_id: companyId, warehouse_id: vals.warehouse_id ?? null,
    location_id: wh?.lot_stock_id ?? null, route_id: vals.route_id || null, supplier_id: null, procurement_partner_id: vals.vendor_id || null,
  };
}

/** What confirming does with the chosen route: 'buy', 'manufacture', 'resupply' or 'pull' (orderpoint-route.js). */
const routeKind = (db, op, prod) => orderpointSupply(db, op, prod).kind;

const forecastOf = (db, prod, whId) => productQuantities(db, prod.id, { companyId: companyOf(db), warehouseId: whId }).forecasted;

/**
 * Scheduled date (Odoo product.replenish _get_date_planned with its purchase_stock and mrp overrides): today plus the
 * delays of the chosen route's rules, plus, for a purchase, the vendor line's lead time and the company's days to
 * purchase (the line is found as the order finds it, below its minimum too), or, for manufacturing, the bill of
 * materials' manufacturing lead time and days to prepare.
 */
function plannedDate(db, prod, op, qty) {
  // Odoo stock product.replenish _get_date_planned sums the delay of every rule of the chosen route (route_id.rule_ids:
  // push rules and other warehouses' rules too), not only those of the chain the procurement runs; kept as Odoo has it.
  const routeDelay = op.route_id ? routeRules(db, op.route_id).reduce((sum, r) => sum + (Number(r.delay) || 0), 0) : 0;
  const date = addDays(today(), routeDelay);
  const kind = routeKind(db, op, prod);
  if (kind === 'manufacture') {
    const bom = manufactureBom(db, prod, op.company_id);
    return bom ? addDays(date, (Number(bom.produce_delay) || 0) + (Number(bom.days_to_prepare_mo) || 0)) : date;
  }
  if (kind !== 'buy') return date;
  const { seller } = effectiveSupplierForRule(db, op, prod, qty);
  if (!seller) return date;
  return addDays(date, (Number(seller.delay) || 0) + (Number(read(db, 'res.company', op.company_id)?.days_to_purchase) || 0));
}

/** Values that follow the warehouse and the route: forecast, default quantity, vendor and date. */
function derived(db, prod, vals, { keepQty = true } = {}) {
  const forecast = forecastOf(db, prod, vals.warehouse_id ?? null);
  const quantity = keepQty && vals.quantity != null ? vals.quantity : (forecast < 0 ? -forecast : 1);
  const op = ruleFor(db, prod, { ...vals, vendor_id: null });
  const isBuy = routeKind(db, op, prod) === 'buy';
  const vendor_id = isBuy ? (vals.vendor_id ?? effectiveSupplierForRule(db, op, prod, quantity).partnerId ?? null) : null;
  return { forecast, quantity, vendor_id, date_planned: plannedDate(db, prod, ruleFor(db, prod, { ...vals, vendor_id }), quantity) };
}

export function replenishWizardSpec(db, prod) {
  const whs = companyWarehouses(db, companyOf(db));
  const whId = whs[0]?.id ?? null;
  const start = { warehouse_id: whId, route_id: defaultReplenishRouteId(db, prod, whId) };
  const first = { ...start, ...derived(db, prod, start, { keepQty: false }) };
  const vendorIds = new Set([prod.vendor_id, ...search(db, 'product.supplierinfo').filter((s) => s.product_id === prod.id).map((s) => s.partner_id)].filter(Boolean));
  return {
    title: 'Product Replenish',
    confirmLabel: 'Confirm',
    fields: [
      { name: 'quantity', type: 'float', label: 'Quantity', required: true, default: first.quantity },
      { name: 'date_planned', type: 'date', label: 'Scheduled Date', default: first.date_planned },
      { name: 'warehouse_id', type: 'many2one', relation: 'stock.warehouse', label: 'Warehouse', required: true, default: start.warehouse_id, domain: (w) => (w.company_id ?? 1) === companyOf(db), invisible: () => whs.length < 2 },
      { name: 'route_id', type: 'many2one', relation: 'stock.route', label: 'Preferred Route', default: start.route_id, domain: (route, v) => replenishRoutes(db, prod, v?.warehouse_id ?? null).some((r) => r.id === route.id) },
      { name: 'vendor_id', type: 'many2one', relation: 'res.partner', label: 'Vendor', default: first.vendor_id, domain: (p) => vendorIds.has(p.id), invisible: (v) => routeKind(db, ruleFor(db, prod, v ?? {}), prod) !== 'buy' },
      { name: 'forecast', type: 'float', label: 'Forecasted Quantity', readonly: true, default: first.forecast },
    ],
    onchange: (vals, changed, d = db) => {
      if (changed !== 'warehouse_id' && changed !== 'route_id' && changed !== 'vendor_id') return {};
      // A route the new warehouse cannot use gives way to that warehouse's default one.
      const keepRoute = changed !== 'warehouse_id' || !vals.route_id || replenishRoutes(d, prod, vals.warehouse_id ?? null).some((r) => r.id === vals.route_id);
      const route = keepRoute ? {} : { route_id: defaultReplenishRouteId(d, prod, vals.warehouse_id ?? null) };
      const next = derived(d, prod, changed === 'vendor_id' ? vals : { ...vals, ...route, vendor_id: null });
      return { ...route, forecast: next.forecast, vendor_id: next.vendor_id, date_planned: next.date_planned };
    },
  };
}

function replenishError(db, prod, vals) {
  if (prod.type !== 'goods') return 'Only goods can be replenished';
  if (!(Number(vals.quantity) > 0)) return 'The quantity to replenish must be greater than zero';
  const wh = read(db, 'stock.warehouse', vals.warehouse_id);
  if (!wh || (wh.company_id ?? 1) !== companyOf(db)) return 'Choose a warehouse of the current company';
  return null;
}

const newIds = (before, after, model) => {
  const known = new Set((before.records[model] ?? []).map((r) => r.id));
  return (after.records[model] ?? []).filter((r) => !known.has(r.id)).map((r) => r.id);
};

/** Make the procurement and open the made or changed document. */
export function runReplenish(db, prod, vals) {
  const error = replenishError(db, prod, vals);
  if (error) throw new Error(error);
  const qty = Number(vals.quantity);
  const op = ruleFor(db, prod, vals);
  const supply = orderpointSupply(db, op, prod);
  // The buy or manufacture step is due the pull rules' delays before the need (Odoo _run_pull moves' dates); the RFQ is
  // ordered the vendor's lead time before its line's date (Odoo _prepare_purchase_order).
  const pullDelay = resolvedRulePlan(db, op).lead?.pull ?? 0;
  const supplyDate = vals.date_planned ? addDays(vals.date_planned, -pullDelay) : null;
  const vendorDelay = supply.kind === 'buy' ? Number(effectiveSupplierForRule(db, op, prod, qty).seller?.delay) || 0 : 0;
  const orderDate = supplyDate ? addDays(supplyDate, -vendorDelay) : null;
  const buyRule = { ...op, line_date: supplyDate, ...(orderDate && orderDate > today() ? { order_date: orderDate } : {}) };
  const throughPulls = supplyThroughPulls(db, buyRule, prod, supply, qty, vals.date_planned || today(), { date: supplyDate, buyAt: today() });
  if (throughPulls) {
    if (!throughPulls.id) throw new Error(`There is no vendor to buy ${prod.name} from: add one on the product's Purchase tab`);
    return { db: throughPulls.db, go: supply.kind === 'manufacture' ? `#/manufacturing/orders/${throughPulls.id}` : `#/purchase/rfq/${throughPulls.id}` };
  }
  if (supply.kind === 'resupply' || supply.kind === 'pull') {
    const date = vals.date_planned || today();
    const next = supply.kind === 'resupply' ? resupplyOrderpoint(db, op, supply.route, qty, date) : pullOrderpoint(db, op, supply.chain, qty, date);
    return { db: next, go: `#/inventory/transfers/${newIds(db, next, 'stock.picking')[0]}` };
  }
  if (supply.kind === 'manufacture') {
    const made = manufactureOrderpoint(db, op, prod, qty, { date: supplyDate });
    return { db: made.db, go: `#/manufacturing/orders/${made.id}` };
  }
  const { db: next, orderId } = buyOrderpointOrder(db, buyRule, prod, qty);
  if (!orderId) throw new Error(`There is no vendor to buy ${prod.name} from: add one on the product's Purchase tab`);
  return { db: next, go: `#/purchase/rfq/${orderId}` };
}

/** Adds the Replenish button to the product form. */
export function extendProductForReplenish(base) {
  return {
    ...base,
    form: {
      ...base.form,
      buttons: [
        ...(base.form.buttons ?? []),
        {
          label: 'Replenish',
          app: 'inventory',
          when: (r) => Boolean(r?.id) && r.type === 'goods',
          wizard: (db, r) => replenishWizardSpec(db, r),
          run: (db, r, vals) => runReplenish(db, r, vals),
        },
      ],
    },
  };
}
