// Stock Rules Report (Odoo 20 stock.rules.report wizard and report.stock.report_stock_rule, with sale_stock's routes
// of sale lines and purchase_stock's / mrp's sources of Buy and Manufacture rules): for one product and some
// warehouses, the locations its routes go through, in flow order, and one row per rule from its source to its destination.
import { read } from '../orm.js';
import { locationCompleteName } from './location-fields.js';
import { externalLocationId, locationWarehouseId } from './stock-location.js';
import { categoryRouteIds, productRouteIds, routeRules } from './stock-rule-search.js';

/** Odoo _get_route_colors. */
export const ROUTE_COLORS = ['#FFA500', '#800080', '#228B22', '#008B8B', '#4682B4', '#FF0000', '#32CD32'];

const companyOf = (db) => db.settings?.current_company_id ?? 1;
const allRoutes = (db) => db.records['stock.route'] ?? [];

/** The company's warehouses (what the window offers), first one first. */
export const reportWarehouses = (db, companyId = companyOf(db)) => (db.records['stock.warehouse'] ?? [])
  .filter((w) => (w.company_id ?? 1) === companyId && w.active !== false).sort((a, b) => a.id - b.id);

/** Routes a sale line may take (Odoo sale_stock so_route_ids: routes selectable on sales order lines). */
export const saleLineRoutes = (db, companyId = companyOf(db)) => allRoutes(db)
  .filter((r) => r.active !== false && r.sale_selectable && (r.company_id == null || r.company_id === companyId));

/**
 * The routes shown (Odoo _get_routes, sale_stock first): the chosen sale line routes, the product's and its categories'
 * routes, the warehouse routes no warehouse of the company uses (Odoo _get_routes_with_no_warehouse) and the routes of
 * the chosen warehouses, each once, active and of the company.
 */
export function reportRoutes(db, product, warehouseIds, soRouteIds = [], companyId = companyOf(db)) {
  const usable = (r) => r && r.active !== false && (r.company_id == null || r.company_id === companyId);
  const byId = (id) => allRoutes(db).find((r) => r.id === id);
  const companyWarehouses = new Set(reportWarehouses(db, companyId).map((w) => w.id));
  const noWarehouse = allRoutes(db).filter((r) => r.warehouse_selectable && routeRules(db, r.id).some((x) => x.action === 'buy')
    && !(r.warehouse_ids ?? []).some((id) => companyWarehouses.has(id)));
  const warehouseRoutes = allRoutes(db).filter((r) => r.warehouse_selectable && (r.warehouse_ids ?? []).some((id) => warehouseIds.includes(id)))
    .sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0) || a.id - b.id);
  const ordered = [...soRouteIds.map(byId), ...[...productRouteIds(product), ...categoryRouteIds(db, product.categ_id)].map(byId), ...noWarehouse, ...warehouseRoutes];
  const seen = new Set();
  return ordered.filter((r) => usable(r) && !seen.has(r.id) && seen.add(r.id));
}

/**
 * Where a rule takes goods from and to (Odoo _get_rule_loc): a pull rule ends in its operation type's destination, a
 * Buy rule starts at the vendors (purchase_stock), a Manufacture rule at production (mrp). As in Odoo 20's report
 * (`rule.location_dest_id if rule.action != "pull" else rule.picking_type_id.default_location_dest_id`), the rule's
 * location_dest_from_rule setting is not read here, even where the moves themselves follow it (rule-steps.js). A rule of
 * no company takes the vendors and production of `companyId`, the company it is read for.
 */
export function ruleEnds(db, rule, companyId = companyOf(db)) {
  const company = rule.company_id ?? companyId;
  const type = rule.picking_type_id ? read(db, 'stock.picking.type', rule.picking_type_id) : null;
  const destination = rule.action === 'pull' ? (type?.default_location_dest_id ?? rule.location_dest_id) : rule.location_dest_id;
  const production = (db.records['stock.location'] ?? []).find((l) => l.usage === 'production' && (l.company_id ?? 1) === company && l.active !== false)?.id;
  const source = rule.action === 'buy' ? externalLocationId(db, 'supplier', company) : rule.action === 'manufacture' ? production : rule.location_src_id;
  return { source: source ?? null, destination: destination ?? null };
}

/**
 * Odoo _sort_locations: vendors and production first, then each warehouse's locations from where its flows start,
 * each location before the ones its rules lead to, then customers, then the rest.
 */
function sortLocations(db, ends, warehouseIds) {
  const locs = (ids) => [...new Set(ids.filter(Boolean))];
  const all = locs(ends.flatMap((e) => [e.source, e.destination]));
  const usage = (id) => read(db, 'stock.location', id)?.usage;
  const whOf = (id) => locationWarehouseId(db, read(db, 'stock.location', id));
  const ordered = all.filter((id) => ['supplier', 'production'].includes(usage(id)));
  const add = (id) => { if (!ordered.includes(id)) ordered.push(id); };
  const allDest = new Set(ends.map((e) => e.destination));
  const byWarehouse = (starts, warehouseId, used) => {
    // Odoo _sort_locations_by_warehouse: the starting locations, then where their rules lead that no other rule leads to.
    let current = starts.filter((id) => whOf(id) === warehouseId);
    const visited = new Set();
    while (current.length) {
      current.forEach(add);
      const from = ends.filter((e) => current.includes(e.source));
      if (!from.length) break;
      from.forEach((e) => used.add(e.rule.id));
      const pending = new Set(ends.filter((e) => !used.has(e.rule.id)).map((e) => e.destination));
      const key = current.join(',');
      if (visited.has(key)) break;
      visited.add(key);
      current = locs(from.map((e) => e.destination)).filter((id) => !ordered.includes(id) && !pending.has(id) && whOf(id) === warehouseId);
    }
  };
  for (const warehouseId of warehouseIds) {
    const own = all.filter((id) => whOf(id) === warehouseId);
    const starting = ends.filter((e) => !own.includes(e.source));
    const starts = starting.length ? locs(starting.map((e) => e.destination)) : locs(ends.filter((e) => !allDest.has(e.source)).map((e) => e.source));
    const used = new Set();
    byWarehouse(starts, warehouseId, used);
    if (own.some((id) => !ordered.includes(id))) byWarehouse(locs(ends.map((e) => e.source)).filter((id) => !ordered.includes(id)), warehouseId, used);
  }
  all.filter((id) => usage(id) === 'customer').forEach(add);
  all.forEach(add);
  return ordered;
}

/**
 * The marks a rule's row draws from left to right (Odoo report_stock_rule): a pull rule's arrow points at its
 * destination end, a push rule's arrow starts at its source end, dots at the source mean the rule triggers another rule
 * there (and a bar: only when the source has no stock).
 */
export function ruleSymbols(rule, direction) {
  const pull = ['pull', 'pull_push'].includes(rule.action);
  const push = ['push', 'pull_push'].includes(rule.action);
  if (direction === 'right') {
    return [
      ...(rule.procure_method === 'make_to_order' ? ['dots'] : []),
      ...(rule.procure_method === 'mts_else_mto' ? ['dots', 'bar'] : []),
      ...(push ? ['arrow-right'] : []), 'line', ...(pull ? ['arrow-right'] : []),
    ];
  }
  return [...(pull ? ['arrow-left'] : []), 'line', ...(push ? ['arrow-left'] : []), ...(rule.procure_method === 'make_to_order' ? ['dots'] : [])];
}

/**
 * Odoo report.stock.report_stock_rule _get_report_values for `productId` and `warehouseIds` (and sale_stock's
 * `soRouteIds`): `locations` in flow order, each with the product's putaway rules into it and reordering rules on it;
 * `rows` one per rule of the routes shown whose warehouse is one of them (or none), with the columns it spans, its
 * route's color, its operation type and the marks it draws.
 */
export function stockRulesReport(db, productId, { warehouseIds = [], soRouteIds = [], companyId = companyOf(db) } = {}) {
  const product = read(db, 'product', productId);
  if (!product) throw new Error('Select a product');
  const routes = reportRoutes(db, product, warehouseIds, soRouteIds, companyId);
  // Odoo: the routes' rules of no warehouse or a chosen one, among those its multi-company rule lets the report read
  // (a rule of no company or of the report's company), so a shared route never draws another company's rules.
  const relevant = (rule) => (!rule.warehouse_id || warehouseIds.includes(rule.warehouse_id)) && (rule.company_id == null || rule.company_id === companyId);
  const ends = routes.flatMap((route) => routeRules(db, route.id).filter(relevant).map((rule) => ({ rule, route, ...ruleEnds(db, rule, companyId) })))
    .filter((e) => e.source && e.destination);
  const ids = sortLocations(db, ends, warehouseIds);
  // Odoo searches the product's reordering rules whatever their warehouse; its multi-company rule keeps them to the
  // report's company.
  const opCompany = (op) => op.company_id ?? (op.warehouse_id ? read(db, 'stock.warehouse', op.warehouse_id)?.company_id : null) ?? 1;
  const orderpoints = (db.records['stock.warehouse.orderpoint'] ?? []).filter((op) => op.product_id === product.id && op.active !== false && opCompany(op) === companyId);
  for (const op of orderpoints) if (op.location_id && !ids.includes(op.location_id)) ids.push(op.location_id);
  const putaways = (db.records['stock.putaway.rule'] ?? []).filter((p) => p.product_id === product.id && p.active !== false && (p.company_id ?? 1) === companyId);
  const locations = ids.map((id) => ({
    id, name: locationCompleteName(db, read(db, 'stock.location', id)),
    putaways: putaways.filter((p) => p.location_in_id === id).map((p) => ({ id: p.id, location: locationCompleteName(db, read(db, 'stock.location', p.location_out_id)) })),
    orderpoints: orderpoints.filter((op) => op.location_id === id).map((op) => ({ id: op.id, name: op.name ?? '', min: Number(op.product_min_qty) || 0, max: Number(op.product_max_qty) || 0 })),
  }));
  const rows = [];
  routes.forEach((route, index) => {
    for (const e of ends.filter((x) => x.route.id === route.id)) {
      const from = ids.indexOf(e.source);
      const to = ids.indexOf(e.destination);
      if (from === to) continue;
      const direction = from < to ? 'right' : 'left';
      rows.push({
        rule_id: e.rule.id, rule_name: e.rule.name ?? '', route_id: route.id, route_name: route.name ?? '', color: ROUTE_COLORS[index % ROUTE_COLORS.length],
        action: e.rule.action, procure_method: e.rule.procure_method ?? 'make_to_stock',
        picking_type: e.rule.picking_type_id ? (read(db, 'stock.picking.type', e.rule.picking_type_id)?.name ?? '') : '',
        source_id: e.source, destination_id: e.destination, start: Math.min(from, to), end: Math.max(from, to), direction,
        symbols: ruleSymbols(e.rule, direction),
      });
    }
  });
  return { product, locations, rows };
}

/** The Stock Rules Report page of a product for some warehouses and sale line routes. */
export const stockRulesHref = (productId, warehouseIds = [], routeIds = []) => `#/inventory/stock-rules?product_id=${productId}${warehouseIds.length ? `&warehouse_ids=${warehouseIds.join(',')}` : ''}${routeIds.length ? `&route_ids=${routeIds.join(',')}` : ''}`;

/**
 * The product form's View Diagram (Odoo action_open_routes_diagram): with one warehouse the report opens at once, else
 * the Product Routes Report window asks for the warehouses and the sale line routes to apply.
 */
export function viewDiagramButton() {
  return {
    label: 'View Diagram',
    when: (r) => Boolean(r?.id) && r.type === 'goods',
    wizard: (db) => {
      const warehouses = reportWarehouses(db);
      if (warehouses.length < 2) return null;
      return {
        title: 'Product Routes Report', confirmLabel: 'Overview',
        fields: [
          { name: 'warehouse_ids', type: 'many2many', relation: 'stock.warehouse', label: 'Warehouses', required: true, default: [warehouses[0].id],
            help: 'Show the routes that apply on selected warehouses.', domain: (w) => warehouses.some((x) => x.id === w.id) },
          { name: 'so_route_ids', type: 'many2many', relation: 'stock.route', label: 'Apply specific routes', help: 'Choose to apply SO lines specific routes.',
            domain: (route) => saleLineRoutes(db).some((x) => x.id === route.id) },
        ],
      };
    },
    run: (db, r, values = {}) => {
      const warehouses = reportWarehouses(db);
      const ids = (key) => (Array.isArray(values?.[key]) ? values[key] : []).map(Number).filter((x) => Number.isInteger(x) && x > 0);
      const chosen = warehouses.length < 2 ? warehouses.slice(0, 1).map((w) => w.id) : ids('warehouse_ids');
      if (!chosen.length) throw new Error('Select at least one warehouse');
      return { db, go: stockRulesHref(r.id, chosen, ids('so_route_ids')) };
    },
  };
}
