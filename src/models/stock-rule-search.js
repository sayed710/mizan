// Rule search (Odoo 20 stock.rule _get_rule / _search_rule / _get_push_rule), kept apart from the stock.rule models
// (stock-rules.js) so procurement can read rules without loading the model definitions.
import { read } from '../orm.js';
import { locationWarehouseId } from './stock-location.js';

/** The company-wide routes Odoo ships as data records, one set per company here (routes carry a company in Mizan). */
export const GLOBAL_ROUTES = {
  mto: { name: 'Replenish on Order (MTO)', sequence: 5, active: false, product_selectable: true, product_categ_selectable: true, warehouse_selectable: false, sale_selectable: false },
  buy: { name: 'Buy', sequence: 10, active: true, product_selectable: false, product_categ_selectable: false, warehouse_selectable: true, sale_selectable: false },
  manufacture: { name: 'Manufacture', sequence: 5, active: true, product_selectable: false, product_categ_selectable: false, warehouse_selectable: true, sale_selectable: false },
  dropship: { name: 'Dropship', sequence: 20, active: true, product_selectable: true, product_categ_selectable: true, warehouse_selectable: false, sale_selectable: true },
};

const allRules = (db) => db.records['stock.rule'] ?? [];
const allRoutes = (db) => db.records['stock.route'] ?? [];

/** The rules of a route, in Odoo's order (sequence, id). */
export const routeRules = (db, routeId, { includeArchived = false } = {}) => allRules(db)
  .filter((r) => r.route_id === routeId && (includeArchived || r.active !== false))
  .sort((a, b) => Number(a.sequence ?? 20) - Number(b.sequence ?? 20) || a.id - b.id);


/** A location and its parents, nearest first. */
export function locationChain(db, locationId) {
  const chain = [];
  for (let loc = locationId && read(db, 'stock.location', locationId); loc && !chain.includes(loc.id); loc = loc.parent_id && read(db, 'stock.location', loc.parent_id)) chain.push(loc.id);
  return chain;
}

/** A product's own routes (Odoo route_ids). */
export const productRouteIds = (product) => (Array.isArray(product?.route_ids) ? product.route_ids : []);

/**
 * The routes searched for the goods of a package (Odoo 20 _get_rule's packaging group, packaging_uom_id.package_type_id
 * .route_ids): its package type's routes, after the package's own route (a Mizan extension).
 */
export function packageRouteIds(db, pkgOrId) {
  const pkg = typeof pkgOrId === 'number' ? read(db, 'stock.quant.package', pkgOrId) : pkgOrId;
  if (!pkg) return [];
  const type = pkg.package_type_id ? read(db, 'stock.package.type', pkg.package_type_id) : null;
  return [...new Set([pkg.route_id, ...(Array.isArray(type?.route_ids) ? type.route_ids : [])].filter(Boolean))];
}

/** A category's routes and its parents' routes, nearest first (Odoo total_route_ids). */
export function categoryRouteIds(db, categId) {
  const ids = [];
  const seen = new Set();
  // Stored records, not read(): the category's own total_route_ids is computed from this.
  const category = (id) => (id ? (db.records['product.category'] ?? []).find((c) => c.id === id) : null);
  for (let c = category(categId); c && !seen.has(c.id); c = category(c.parent_id)) {
    seen.add(c.id);
    for (const id of Array.isArray(c.route_ids) ? c.route_ids : []) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Odoo purchase_stock / mrp _filter_warehouse_routes: Buy serves a product with a vendor, Manufacture one with a BoM. */
function warehouseRouteServes(db, product, route, company) {
  const rules = routeRules(db, route.id);
  if (rules.some((r) => r.action === 'buy')) {
    return Boolean(product.vendor_id) || (db.records['product.supplierinfo'] ?? []).some((s) => s.product_id === product.id && (!s.company_id || s.company_id === company));
  }
  if (rules.some((r) => r.action === 'manufacture')) {
    // Odoo mrp: only a manufacturing (normal) bill of materials, not a kit.
    return (db.records['mrp.bom'] ?? []).some((b) => b.product_id === product.id && b.active !== false && !['phantom', 'kit'].includes(b.type) && (!b.company_id || b.company_id === company));
  }
  return true;
}

/**
 * The rule that meets a need of `productId` in `locationId` (Odoo stock.rule _get_rule): the location, then its parents,
 * are searched for an active pull, pull & push, buy or manufacture rule into them, in route groups tried in turn: the
 * explicit routes (`values.route_ids`, e.g. the sale line's route) with the company's warehouse-less Buy routes, the
 * package's routes (packageRouteIds), the product's and its categories' routes, then the warehouse's routes. Inside a group, explicit
 * routes come first, then the product's own, then route sequence; a rule of the warehouse beats one without a
 * warehouse. `values`: { route_ids, package_route_ids, warehouse_id, company_id, accept, product } (Mizan additions:
 * `accept` keeps only the rules it accepts, `product` is the product record to read routes from, e.g. one being
 * edited). Returns the rule or null.
 */
export function getRule(db, productId, locationId, values = {}) {
  const product = values.product?.id === productId ? values.product : read(db, 'product', productId);
  if (!product || !locationId) return null;
  const chain = locationChain(db, locationId);
  const company = values.company_id ?? read(db, 'stock.location', locationId)?.company_id ?? 1;
  // Odoo: values' warehouse, else the warehouse the location belongs to.
  const warehouseId = values.warehouse_id ?? locationWarehouseId(db, read(db, 'stock.location', locationId)) ?? null;
  const activeRoute = (id) => {
    const route = allRoutes(db).find((r) => r.id === id);
    return route && route.active !== false && (route.company_id == null || route.company_id === company) ? route : null;
  };
  const explicit = (values.route_ids ?? []).filter(activeRoute);
  // Odoo _get_routes_with_no_warehouse: warehouse routes with a buy rule that no warehouse of the company uses.
  const companyWarehouses = new Set((db.records['stock.warehouse'] ?? []).filter((w) => (w.company_id ?? 1) === company).map((w) => w.id));
  const noWarehouse = allRoutes(db).filter((r) => activeRoute(r.id) && r.warehouse_selectable && routeRules(db, r.id).some((x) => x.action === 'buy')
    && !(r.warehouse_ids ?? []).some((id) => companyWarehouses.has(id))).map((r) => r.id);
  const own = productRouteIds(product);
  const productRoutes = [...own, ...categoryRouteIds(db, product.categ_id)].filter(activeRoute);
  const wh = warehouseId && read(db, 'stock.warehouse', warehouseId);
  const whRoutes = wh ? allRoutes(db).filter((r) => activeRoute(r.id) && r.warehouse_selectable && (r.warehouse_ids ?? []).includes(wh.id) && warehouseRouteServes(db, product, r, company)).map((r) => r.id) : [];
  const groups = [[...new Set([...explicit, ...noWarehouse])], (values.package_route_ids ?? []).filter(activeRoute), [...new Set(productRoutes)], whRoutes];
  const rank = (id) => [explicit.includes(id) ? 0 : 1, own.includes(id) ? 0 : 1, Number(activeRoute(id)?.sequence ?? 0)];
  const before = (a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  };
  const candidates = allRules(db).filter((r) => r.active !== false && r.action !== 'push' && (r.company_id == null || r.company_id === company)
    && (!r.warehouse_id || !warehouseId || r.warehouse_id === warehouseId) && (!values.accept || values.accept(r)));
  const pick = (dest, routeId) => candidates.filter((r) => r.location_dest_id === dest && r.route_id === routeId)
    .sort((a, b) => Number(Boolean(warehouseId) && b.warehouse_id === warehouseId) - Number(Boolean(warehouseId) && a.warehouse_id === warehouseId)
      || Number(a.sequence ?? 20) - Number(b.sequence ?? 20) || a.id - b.id)[0] ?? null;
  for (const dest of chain) {
    for (const group of groups) {
      for (const routeId of [...group].sort(before)) {
        const rule = pick(dest, routeId);
        if (rule) return rule;
      }
    }
  }
  return null;
}

/**
 * Odoo stock.rule _search_rule: the first active rule `filter` accepts, looked for in the explicit routes
 * (`values.route_ids`), then the package's routes, then the product's and its categories' routes, then the warehouse's
 * routes (with no warehouse: every rule), each by route sequence then rule sequence. With a warehouse, only its rules
 * and rules without a warehouse are searched.
 */
export function searchRule(db, productId, values, filter) {
  const product = values.product?.id === productId ? values.product : read(db, 'product', productId);
  if (!product) return null;
  const warehouseId = values.warehouse_id ?? null;
  const company = values.company_id ?? null;
  const routeOf = (id) => allRoutes(db).find((r) => r.id === id);
  const activeRoute = (id) => {
    const route = routeOf(id);
    return Boolean(route && route.active !== false && (company == null || route.company_id == null || route.company_id === company));
  };
  const rules = allRules(db).filter((r) => r.active !== false && (!warehouseId || !r.warehouse_id || r.warehouse_id === warehouseId)
    && (company == null || r.company_id == null || r.company_id === company) && activeRoute(r.route_id) && filter(r))
    .sort((a, b) => Number(routeOf(a.route_id)?.sequence ?? 0) - Number(routeOf(b.route_id)?.sequence ?? 0)
      || Number(a.sequence ?? 20) - Number(b.sequence ?? 20) || a.id - b.id);
  const within = (ids) => (ids.length ? rules.find((r) => ids.includes(r.route_id)) ?? null : null);
  const productRoutes = [...productRouteIds(product), ...categoryRouteIds(db, product.categ_id)];
  const wh = warehouseId && read(db, 'stock.warehouse', warehouseId);
  const warehouseRoutes = wh ? allRoutes(db).filter((r) => r.warehouse_selectable && (r.warehouse_ids ?? []).includes(wh.id)).map((r) => r.id) : [];
  return within(values.route_ids ?? []) ?? within(values.package_route_ids ?? []) ?? within(productRoutes)
    ?? (warehouseId ? within(warehouseRoutes) : rules[0] ?? null);
}

/** Whether location `id` is `ancestorId` or below it (Odoo _child_of). */
export function locationChildOf(db, id, ancestorId) {
  return Boolean(id && ancestorId) && locationChain(db, id).includes(ancestorId);
}

/**
 * Odoo stock.rule _get_push_rule: the push (or pull & push) rule that moves goods on from `locationId`, looked for
 * from that location up through its parents.
 */
export function getPushRule(db, productId, locationId, values = {}) {
  for (const loc of locationChain(db, locationId)) {
    const rule = searchRule(db, productId, values, (r) => ['push', 'pull_push'].includes(r.action) && r.location_src_id === loc);
    if (rule) return rule;
  }
  return null;
}
