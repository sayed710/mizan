// Rule-based routes (Odoo 20 stock.rule, stock.route, and the routes and rules stock.warehouse generates).
// A route holds rules; a rule says how a need in a location is met: pull it from another location, push what arrives
// onward, buy it or manufacture it. Each warehouse generates its Receipt and Delivery routes from its step settings
// (stock_warehouse.py _create_or_update_route / _get_routes_values / get_rules_dict / _get_rule_values) and its rules
// in the company's global routes (_create_or_update_global_routes_rules: Replenish on Order (MTO), Buy, Manufacture),
// with Mizan always running Odoo's purchase_stock and mrp variants. Resupply routes get their transit rules
// (create_resupply_routes). Extends routes.js stock.route and picking-type.js stock.warehouse.
import { create, read, write } from '../orm.js';
import { routeModels } from './routes.js';
import { pickingTypeModels } from './picking-type.js';
import { externalLocationId, locationWarehouseId, transitLocationId } from './stock-location.js';
import { ensureTransitLocation, RESUPPLY_ROUTE_FLAGS } from './resupply.js';
import { t } from '../i18n.js';

const m2o = (relation, label, extra = {}) => ({ type: 'many2one', relation, label, ...extra });

export const RULE_ACTIONS = [['pull', 'Pull From'], ['push', 'Push To'], ['pull_push', 'Pull & Push'], ['buy', 'Buy'], ['manufacture', 'Manufacture']];
export const PROCURE_METHODS = [['make_to_stock', 'Take From Stock'], ['make_to_order', 'Trigger Another Rule'], ['mts_else_mto', 'Take From Stock, if unavailable, Trigger Another Rule']];
const AUTO = [['manual', 'Manual Operation'], ['transparent', 'Automatic No Step Added']];
const MOVING = ['pull', 'push', 'pull_push'];

/** Odoo stock_warehouse.py ROUTE_NAMES. */
export const ROUTE_NAMES = {
  one_step: 'Receive in 1 step (stock)',
  two_steps: 'Receive in 2 steps (input + stock)',
  three_steps: 'Receive in 3 steps (input + quality + stock)',
  ship_only: 'Deliver in 1 step (ship)',
  pick_ship: 'Deliver in 2 steps (pick + ship)',
  pick_pack_ship: 'Deliver in 3 steps (pick + pack + ship)',
};

/** The company-wide routes Odoo ships as data records, one set per company here (routes carry a company in Mizan). */
export const GLOBAL_ROUTES = {
  mto: { name: 'Replenish on Order (MTO)', sequence: 5, active: false, product_selectable: true, product_categ_selectable: true, warehouse_selectable: false, sale_selectable: false },
  buy: { name: 'Buy', sequence: 10, active: true, product_selectable: false, product_categ_selectable: false, warehouse_selectable: true, sale_selectable: false },
  manufacture: { name: 'Manufacture', sequence: 5, active: true, product_selectable: false, product_categ_selectable: false, warehouse_selectable: true, sale_selectable: false },
  dropship: { name: 'Dropship', sequence: 20, active: true, product_selectable: true, product_categ_selectable: true, warehouse_selectable: false, sale_selectable: true },
};

const allRules = (db) => db.records['stock.rule'] ?? [];
const allRoutes = (db) => db.records['stock.route'] ?? [];
const same = (a, b) => (a ?? null) === (b ?? null);
const changes = (rec, vals) => Object.fromEntries(Object.entries(vals).filter(([k, v]) => JSON.stringify(rec[k] ?? null) !== JSON.stringify(v ?? null)));
const locName = (db, wh, id) => {
  const name = id ? read(db, 'stock.location', id)?.name ?? '' : '';
  const prefix = `${wh.code}/`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
};

/** Odoo _format_rulename: "WH: Stock → Customers (MTO)". */
export function formatRuleName(db, wh, fromId, destId, suffix = '') {
  let name = `${wh.code}: ${locName(db, wh, fromId)}`;
  if (destId) name += ` → ${locName(db, wh, destId)}`;
  if (suffix) name += ` (${suffix})`;
  return name;
}

/** Odoo _format_routename. */
export const formatRouteName = (wh, routeType) => `${wh.name}: ${ROUTE_NAMES[routeType]}`;

/** The rules of a route, in Odoo's order (sequence, id). */
export const routeRules = (db, routeId, { includeArchived = false } = {}) => allRules(db)
  .filter((r) => r.route_id === routeId && (includeArchived || r.active !== false))
  .sort((a, b) => Number(a.sequence ?? 20) - Number(b.sequence ?? 20) || a.id - b.id);

/** The company's global route of `key` (mto, buy, manufacture, dropship), archived ones included. */
export const globalRoute = (db, company, key) => allRoutes(db).find((r) => r.global_route === key && (r.company_id ?? 1) === company) ?? null;

function ensureGlobalRoute(db, company, key) {
  const found = globalRoute(db, company, key);
  if (found) return { db, id: found.id };
  return create(db, 'stock.route', { ...GLOBAL_ROUTES[key], global_route: key, company_id: company, warehouse_ids: [], supply_rule_ids: [] });
}

/**
 * Odoo get_rules_dict with purchase_stock and mrp's _get_receive_rules_dict: receipts start from the Buy rule, so the
 * Receipt route only holds the push steps after it. Each routing is [from, dest, operation type field, action].
 */
function rulesDict(db, wh) {
  const company = wh.company_id ?? 1;
  const customer = externalLocationId(db, 'customer', company) ?? null;
  return {
    one_step: [],
    two_steps: [[wh.wh_input_stock_loc_id, wh.lot_stock_id, 'store_type_id', 'push']],
    three_steps: [[wh.wh_input_stock_loc_id, wh.wh_qc_stock_loc_id, 'qc_type_id', 'push'], [wh.wh_qc_stock_loc_id, wh.lot_stock_id, 'store_type_id', 'push']],
    ship_only: [[wh.lot_stock_id, customer, 'out_type_id', 'pull']],
    // The first Pick rule points at Customers on purpose, as in Odoo 20 (stock_warehouse.py get_rules_dict:
    // Routing(lot_stock_id, customer_loc, pick_type_id, 'pull') for both pick_ship and pick_pack_ship).
    // The rule keeps location_dest_from_rule false, so the Pick move lands at the Pick type's default
    // destination (Output or Packing Zone) and the push rules below carry it on from there.
    pick_ship: [[wh.lot_stock_id, customer, 'pick_type_id', 'pull'], [wh.wh_output_stock_loc_id, customer, 'out_type_id', 'push']],
    pick_pack_ship: [[wh.lot_stock_id, customer, 'pick_type_id', 'pull'], [wh.wh_pack_stock_loc_id, wh.wh_output_stock_loc_id, 'pack_type_id', 'push'], [wh.wh_output_stock_loc_id, customer, 'out_type_id', 'push']],
  };
}

/** Odoo _get_rule_values: the first rule takes from stock, the next ones are triggered; the last one stops a cancel. */
function ruleValues(db, wh, routing, values = {}, suffix = '') {
  const list = routing.map(([from, dest, typeField, action], i) => ({
    name: formatRuleName(db, wh, from, dest, suffix), location_src_id: from ?? null, location_dest_id: dest ?? null, action, auto: 'manual',
    picking_type_id: wh[typeField] ?? null, procure_method: i === 0 ? 'make_to_stock' : 'make_to_order', warehouse_id: wh.id,
    company_id: wh.company_id ?? 1, ...values,
  }));
  if (values.propagate_cancel && list.length) list[list.length - 1].propagate_cancel = false;
  return list;
}

/** Odoo _get_routes_values with purchase_stock's receipt route (_get_receive_routes_values): field → route data. */
function routesValues(wh) {
  const common = { product_categ_selectable: true, warehouse_selectable: true, product_selectable: false, sale_selectable: false, company_id: wh.company_id ?? 1 };
  return {
    reception_route_id: {
      key: wh.reception_steps ?? 'one_step', steps: 'reception_steps', create: { ...common, sequence: 9 },
      rules: { active: true, propagate_cancel: true, procure_method: 'make_to_order' },
    },
    delivery_route_id: {
      key: wh.delivery_steps ?? 'ship_only', steps: 'delivery_steps', create: { ...common, sequence: 60 },
      rules: { active: true, propagate_carrier: true },
    },
  };
}

const matches = (rule, vals) => same(rule.picking_type_id, vals.picking_type_id) && same(rule.location_src_id, vals.location_src_id)
  && same(rule.location_dest_id, vals.location_dest_id) && rule.route_id === vals.route_id && rule.action === vals.action;

/**
 * Odoo _create_or_update_route's rule part: the route's other rules are archived, a matching rule (operation type,
 * locations, route, action) is reactivated as it is, and a missing one is created (_find_existing_rule_or_create).
 */
const complete = (vals) => Boolean(vals.location_dest_id && (!MOVING.includes(vals.action) || (vals.location_src_id && vals.picking_type_id)));

function syncRouteRules(db, routeId, desired, { keep = () => false } = {}) {
  let next = db;
  const used = new Set();
  // A step whose location or operation type is missing yet (a warehouse being set up) gets its rule later.
  for (const vals of desired.filter(complete)) {
    const existing = routeRules(next, routeId, { includeArchived: true }).filter((r) => !used.has(r.id) && matches(r, vals))
      .sort((a, b) => Number(b.active !== false) - Number(a.active !== false))[0];
    if (existing) {
      used.add(existing.id);
      if (existing.active === false && vals.active !== false) next = write(next, 'stock.rule', existing.id, { active: true });
      else if (existing.active !== false && vals.active === false) next = write(next, 'stock.rule', existing.id, { active: false });
      continue;
    }
    const res = create(next, 'stock.rule', { ...vals, route_id: routeId });
    next = res.db;
    used.add(res.id);
  }
  for (const rule of routeRules(next, routeId)) {
    if (!used.has(rule.id) && !keep(rule)) next = write(next, 'stock.rule', rule.id, { active: false });
  }
  return next;
}

/** Odoo _generate_global_route_rules_values (stock, purchase_stock, mrp): rule field → create and update values. */
function globalRulesValues(db, wh, routeIds) {
  const deliveryFirst = rulesDict(db, wh)[wh.delivery_steps ?? 'ship_only'][0];
  const [from, dest, typeField] = deliveryFirst;
  const buy = wh.buy_to_resupply !== false;
  const make = wh.manufacture_to_resupply !== false;
  const company = wh.company_id ?? 1;
  return {
    mto_pull_id: {
      create: { active: true, procure_method: 'make_to_order', company_id: company, action: 'pull', auto: 'manual', propagate_carrier: true, route_id: routeIds.mto },
      update: { name: formatRuleName(db, wh, from, dest, 'MTO'), location_dest_id: dest ?? null, location_src_id: from ?? null, picking_type_id: wh[typeField] ?? null },
    },
    buy_pull_id: {
      create: { action: 'buy', picking_type_id: wh.in_type_id ?? null, company_id: company, route_id: routeIds.buy, propagate_cancel: wh.reception_steps !== 'one_step' },
      update: { active: buy, name: formatRuleName(db, wh, wh.lot_stock_id, null, 'Buy'), location_dest_id: wh.lot_stock_id, propagate_cancel: (wh.reception_steps ?? 'one_step') !== 'one_step' },
    },
    manufacture_pull_id: {
      create: { action: 'manufacture', procure_method: 'make_to_order', company_id: company, picking_type_id: null, route_id: routeIds.manufacture },
      update: { active: make, name: formatRuleName(db, wh, wh.lot_stock_id, null, 'Production'), location_dest_id: wh.lot_stock_id, propagate_cancel: false },
    },
  };
}

const ready = (wh) => Boolean(wh?.lot_stock_id && wh.in_type_id && wh.out_type_id);

/** Link or unlink a warehouse on a route's warehouse_ids. */
function linkWarehouse(db, routeId, whId, linked) {
  const route = read(db, 'stock.route', routeId);
  if (!route) return db;
  const ids = route.warehouse_ids ?? [];
  const has = ids.includes(whId);
  if (has === linked) return db;
  return write(db, 'stock.route', routeId, { warehouse_ids: linked ? [...ids, whId] : ids.filter((id) => id !== whId) });
}

/** The company's Dropship route and its Vendors → Customers buy rule (stock_dropshipping _create_dropship_rule). */
export function ensureDropshipRoute(db, company) {
  let next = db;
  const route = ensureGlobalRoute(next, company, 'dropship');
  next = route.db;
  const supplier = externalLocationId(next, 'supplier', company);
  const customer = externalLocationId(next, 'customer', company);
  if (!supplier || !customer) return next;
  // The company's Dropship operation type is created on first use (picking-type.js ensureDropshipType).
  const typeId = (next.records['stock.picking.type'] ?? []).find((type) => type.code === 'dropship' && !type.warehouse_id && (type.company_id ?? 1) === company)?.id ?? null;
  const rule = routeRules(next, route.id, { includeArchived: true })[0];
  const vals = { name: 'Vendors → Customers', action: 'buy', location_src_id: supplier, location_dest_id: customer, procure_method: 'make_to_stock', picking_type_id: typeId, company_id: company };
  if (!rule) return create(next, 'stock.rule', { ...vals, route_id: route.id }).db;
  // Only blanks are filled: the operation type once the company has one.
  return !rule.picking_type_id && typeId ? write(next, 'stock.rule', rule.id, { picking_type_id: typeId }) : next;
}

/**
 * The rules a warehouse owns, whatever their route: they follow its archiving (Odoo warehouse write on `active`; the
 * generation after it archives again the ones its steps no longer use) and carry its new code in their names.
 */
function syncOwnRules(db, wh, before, toggled) {
  const prefix = `${before.code}: `;
  let next = db;
  for (const rule of allRules(db).filter((r) => r.warehouse_id === wh.id)) {
    const diff = changes(rule, {
      ...(toggled ? { active: wh.active !== false } : {}),
      ...(before.code !== wh.code && String(rule.name).startsWith(prefix) ? { name: `${wh.code}: ${rule.name.slice(prefix.length)}` } : {}),
    });
    if (Object.keys(diff).length) next = write(next, 'stock.rule', rule.id, diff);
  }
  return next;
}

/**
 * Create or bring in step a warehouse's routes and rules (Odoo create / write of stock.warehouse): its Receipt and
 * Delivery routes, its rules in the global MTO, Buy and Manufacture routes, the company's Dropship route, and the
 * transit rules of the resupply routes it supplies or is supplied by. Needs the warehouse's locations and operation
 * types; idempotent. An archived warehouse archives its routes and every rule it owns, and brings them back with it.
 * `before` is the warehouse before the write that asks for it: a route the user archived stays archived unless that
 * write changed the warehouse's own activity or the route's steps (Odoo writes the route's `active` only then).
 */
export function ensureWarehouseRoutes(db, warehouseId, before = null) {
  let wh = read(db, 'stock.warehouse', warehouseId);
  if (!ready(wh)) return db;
  const company = wh.company_id ?? 1;
  const on = wh.active !== false;
  const toggled = Boolean(before) && (before.active !== false) !== on;
  let next = before ? syncOwnRules(db, wh, before, toggled) : db;
  const routeIds = {};
  for (const key of ['mto', 'buy', 'manufacture']) {
    const res = ensureGlobalRoute(next, company, key);
    next = res.db;
    routeIds[key] = res.id;
  }
  // Buy and Manufacture serve the warehouse while it resupplies that way (buy_to_resupply / manufacture_to_resupply).
  next = linkWarehouse(next, routeIds.buy, wh.id, wh.buy_to_resupply !== false);
  next = linkWarehouse(next, routeIds.manufacture, wh.id, wh.manufacture_to_resupply !== false);
  const dict = rulesDict(next, wh);
  const links = {};
  for (const [field, data] of Object.entries(routesValues(wh))) {
    const reopen = !before || toggled || (before[data.steps] ?? null) !== (wh[data.steps] ?? null);
    const update = { name: formatRouteName(wh, data.key), ...(reopen ? { active: on } : {}) };
    // Read the link again: a nested generation (a warehouse write the route writes trigger) may have set it meanwhile.
    const linkedId = links[field] ?? read(next, 'stock.warehouse', wh.id)?.[field];
    let route = linkedId && allRoutes(next).find((r) => r.id === linkedId);
    if (route) {
      const diff = changes(route, update);
      if (Object.keys(diff).length) next = write(next, 'stock.route', route.id, diff);
    } else {
      const res = create(next, 'stock.route', { ...data.create, ...update, active: on, warehouse_ids: [], supply_rule_ids: [] });
      next = res.db;
      links[field] = res.id;
      route = read(next, 'stock.route', res.id);
    }
    next = linkWarehouse(next, route.id, wh.id, true);
    const active = read(next, 'stock.route', route.id).active !== false;
    const desired = ruleValues(next, wh, dict[data.key], { ...data.rules, route_id: route.id }).map((v) => ({ ...v, active }));
    next = syncRouteRules(next, route.id, desired);
  }
  if (Object.keys(links).length) next = write(next, 'stock.warehouse', wh.id, links);
  wh = read(next, 'stock.warehouse', wh.id);
  const globalLinks = {};
  for (const [field, data] of Object.entries(globalRulesValues(next, wh, routeIds))) {
    const rule = wh[field] && allRules(next).find((r) => r.id === wh[field]);
    const update = on ? data.update : { ...data.update, active: false };
    if (rule) {
      const diff = changes(rule, update);
      if (Object.keys(diff).length && complete({ ...rule, ...diff })) next = write(next, 'stock.rule', rule.id, diff);
    } else if (complete({ ...data.create, ...update })) {
      const res = create(next, 'stock.rule', { ...data.create, ...update, warehouse_id: wh.id });
      next = res.db;
      globalLinks[field] = res.id;
    }
  }
  if (Object.keys(globalLinks).length) next = write(next, 'stock.warehouse', wh.id, globalLinks);
  next = ensureDropshipRoute(next, company);
  for (const route of allRoutes(next).filter((r) => r.supplied_wh_id === wh.id || r.supplier_wh_id === wh.id)) {
    next = ensureResupplyRules(next, route.id);
  }
  return next;
}

/**
 * The transit rules of a resupply route (Odoo create_resupply_routes): the supplier warehouse ships from its stock to
 * transit, the supplied warehouse pulls from transit into its stock, and returns go back from transit to the
 * supplier's receipt location; plus the supplier's MTO rule towards transit. Needs both warehouses ready and the
 * company transit location; idempotent.
 */
export function ensureResupplyRules(db, routeId) {
  const route = allRoutes(db).find((r) => r.id === routeId);
  if (!route?.supplied_wh_id || !route.supplier_wh_id) return db;
  const w = read(db, 'stock.warehouse', route.supplied_wh_id);
  const s = read(db, 'stock.warehouse', route.supplier_wh_id);
  if (!ready(w) || !ready(s)) return db;
  const company = w.company_id ?? 1;
  const transit = transitLocationId(db, company);
  if (!transit) return db;
  const outType = s.delivery_steps === 'ship_only' || !s.delivery_steps ? s.out_type_id : s.pick_type_id;
  const supplierReceipt = read(db, 'stock.picking.type', s.in_type_id)?.default_location_dest_id ?? s.lot_stock_id;
  const active = route.active !== false;
  const base = { auto: 'manual', company_id: company, route_id: route.id, active };
  const desired = [
    { ...base, name: formatRuleName(db, s, s.lot_stock_id, transit), location_src_id: s.lot_stock_id, location_dest_id: transit, action: 'pull', picking_type_id: outType, procure_method: 'make_to_stock', warehouse_id: s.id, partner_address_id: w.partner_id ?? null },
    { ...base, name: formatRuleName(db, w, transit, w.lot_stock_id), location_src_id: transit, location_dest_id: w.lot_stock_id, action: 'pull_push', picking_type_id: w.in_type_id, procure_method: 'make_to_order', warehouse_id: w.id, partner_address_id: s.partner_id ?? null },
    { ...base, name: formatRuleName(db, s, transit, supplierReceipt), location_src_id: transit, location_dest_id: supplierReceipt, action: 'push', picking_type_id: s.in_type_id, procure_method: 'make_to_stock', warehouse_id: s.id, partner_address_id: w.partner_id ?? null },
  ];
  let next = syncRouteRules(db, route.id, desired);
  // The supplier's MTO rule towards transit (Rule._create_mto_rule_if_not_exist), created once. Odoo keeps it when the
  // resupply route is archived; a change of the supplier's delivery steps moves it, and the resupply route's pull rule,
  // to the new first operation type in place (_check_delivery_resupply) rather than adding another rule.
  const mto = globalRoute(next, company, 'mto');
  if (!mto) return next;
  const towardsTransit = allRules(next).filter((r) => r.route_id === mto.id && r.action !== 'push' && same(r.location_src_id, s.lot_stock_id) && same(r.location_dest_id, transit));
  const generatedTypes = [s.out_type_id, s.pick_type_id].filter(Boolean);
  for (const rule of towardsTransit.filter((r) => !same(r.picking_type_id, outType) && generatedTypes.includes(r.picking_type_id))) {
    // The locations go with it: the operation type's onchange would otherwise move them to its own defaults.
    next = write(next, 'stock.rule', rule.id, { picking_type_id: outType, location_src_id: rule.location_src_id, location_dest_id: rule.location_dest_id });
  }
  if (!towardsTransit.some((r) => r.procure_method === 'make_to_order')) {
    next = create(next, 'stock.rule', { name: formatRuleName(next, s, s.lot_stock_id, transit, 'MTO'), action: 'pull', auto: 'manual', procure_method: 'make_to_order', propagate_carrier: true,
      location_src_id: s.lot_stock_id, location_dest_id: transit, picking_type_id: outType, warehouse_id: s.id, company_id: company, route_id: mto.id }).db;
  }
  return next;
}

/**
 * Migration to rule-based routes: routes stored before keep their supply lines (moved from rule_ids to supply_rule_ids)
 * and stay selectable wherever they could be chosen (products, categories, order lines; resupply routes take Odoo's
 * flags: products, categories and warehouses), then every initialized warehouse generates its routes and rules from its current steps and every resupply
 * route its transit rules. Idempotent.
 */
export function migrateStockRules(db) {
  const stored = db.records?.['stock.route'] ?? [];
  let next = stored.length ? {
    ...db,
    records: {
      ...db.records,
      'stock.route': stored.map((r) => {
        if (r.global_route || 'product_selectable' in r) return r;
        const { rule_ids: legacy, ...rest } = r;
        const lines = Array.isArray(legacy) ? legacy.filter(isSupplyLine) : [];
        // A resupply route takes the flags Odoo gives one (resupply.js RESUPPLY_ROUTE_FLAGS), as new ones get them.
        return { ...rest, supply_rule_ids: [...(r.supply_rule_ids ?? []), ...lines], sequence: r.sequence ?? 0,
          ...(r.supplied_wh_id ? RESUPPLY_ROUTE_FLAGS : { product_selectable: true, product_categ_selectable: true, sale_selectable: true, warehouse_selectable: false }),
          warehouse_ids: r.warehouse_ids ?? [] };
      }),
    },
  } : db;
  for (const wh of (next.records?.['stock.warehouse'] ?? []).filter((w) => w.lot_stock_id)) {
    if (wh.buy_to_resupply == null || wh.manufacture_to_resupply == null) {
      next = { ...next, records: { ...next.records, 'stock.warehouse': next.records['stock.warehouse'].map((w) => (w.id === wh.id ? { ...w, buy_to_resupply: w.buy_to_resupply ?? true, manufacture_to_resupply: w.manufacture_to_resupply ?? true } : w)) } };
    }
    next = ensureWarehouseRoutes(next, wh.id);
  }
  for (const route of (next.records?.['stock.route'] ?? []).filter((r) => r.supplied_wh_id && r.supplier_wh_id)) {
    const supplied = read(next, 'stock.warehouse', route.supplied_wh_id);
    if (!ready(supplied)) continue;
    next = ensureResupplyRules(ensureTransitLocation(next, supplied.company_id ?? 1).db, route.id);
  }
  return next;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rule search (Odoo stock.rule _get_rule / _search_rule_for_warehouses / _get_rule_domain)

/** A location and its parents, nearest first. */
function locationChain(db, locationId) {
  const chain = [];
  for (let loc = locationId && read(db, 'stock.location', locationId); loc && !chain.includes(loc.id); loc = loc.parent_id && read(db, 'stock.location', loc.parent_id)) chain.push(loc.id);
  return chain;
}

/** A category's routes and its parents' routes (Odoo total_route_ids). Mizan keeps one route per category. */
function categoryRoutes(db, categId) {
  const ids = [];
  const seen = new Set();
  for (let c = categId && read(db, 'product.category', categId); c && !seen.has(c.id); c = c.parent_id && read(db, 'product.category', c.parent_id)) {
    seen.add(c.id);
    if (c.route_id && !ids.includes(c.route_id)) ids.push(c.route_id);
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
    return (db.records['mrp.bom'] ?? []).some((b) => b.product_id === product.id && b.active !== false && (!b.company_id || b.company_id === company));
  }
  return true;
}

/**
 * The rule that meets a need of `productId` in `locationId` (Odoo stock.rule _get_rule): the location, then its parents,
 * are searched for an active pull, pull & push, buy or manufacture rule into them, in route groups tried in turn: the
 * explicit routes (`values.route_ids`, e.g. the sale line's route) with the company's warehouse-less Buy routes, the
 * package's route, the product's and its categories' routes, then the warehouse's routes. Inside a group, explicit
 * routes come first, then the product's own, then route sequence; a rule of the warehouse beats one without a
 * warehouse. `values`: { route_ids, package_route_ids, warehouse_id, company_id }. Returns the rule or null.
 */
export function getRule(db, productId, locationId, values = {}) {
  const product = read(db, 'product', productId);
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
  const own = product.route_id ? [product.route_id] : [];
  const productRoutes = [...own, ...categoryRoutes(db, product.categ_id)].filter(activeRoute);
  const wh = warehouseId && read(db, 'stock.warehouse', warehouseId);
  const whRoutes = wh ? allRoutes(db).filter((r) => activeRoute(r.id) && r.warehouse_selectable && (r.warehouse_ids ?? []).includes(wh.id) && warehouseRouteServes(db, product, r, company)).map((r) => r.id) : [];
  const groups = [[...new Set([...explicit, ...noWarehouse])], (values.package_route_ids ?? []).filter(activeRoute), [...new Set(productRoutes)], whRoutes];
  const rank = (id) => [explicit.includes(id) ? 0 : 1, own.includes(id) ? 0 : 1, Number(activeRoute(id)?.sequence ?? 0)];
  const before = (a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  };
  const candidates = allRules(db).filter((r) => r.active !== false && r.action !== 'push' && (r.company_id == null || r.company_id === company)
    && (!r.warehouse_id || !warehouseId || r.warehouse_id === warehouseId));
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

// ---------------------------------------------------------------------------------------------------------------------
// Models

const ruleMessage = (db, r) => {
  const loc = (id, fallback) => (id && read(db, 'stock.location', id)?.name) || fallback;
  const type = r.picking_type_id && read(db, 'stock.picking.type', r.picking_type_id);
  const source = loc(r.location_src_id, 'Source Location');
  const destination = loc(r.location_dest_id, 'Destination Location');
  const operation = type?.name || 'Operation Type';
  const pull = `When products are needed in ${destination}, ${operation} are created from ${source} to fulfill the need.`;
  const push = `When products arrive in ${source}, ${operation} are created to send them to ${destination}.`;
  if (r.action === 'pull') return pull;
  if (r.action === 'push') return push;
  if (r.action === 'pull_push') return `${pull}\n${push}`;
  if (r.action === 'buy') return `When products are needed in ${destination}, a request for quotation is created to fulfill the need.`;
  if (r.action === 'manufacture') return `When products are needed in ${destination}, a manufacturing order is created to fulfill the need.`;
  return '';
};

function ruleGuard(db, before, r) {
  const company = r.company_id ?? 1;
  if (!String(r.name ?? '').trim()) return 'Name is required';
  if (!RULE_ACTIONS.some(([v]) => v === r.action)) return 'Select a valid rule action';
  if (!PROCURE_METHODS.some(([v]) => v === (r.procure_method ?? 'make_to_stock')) || !AUTO.some(([v]) => v === (r.auto ?? 'manual'))) return 'Select a valid supply method and automatic move';
  if (r.delay != null && r.delay !== '' && !Number.isInteger(Number(r.delay))) return 'Lead time must be a whole number of days';
  const route = r.route_id && allRoutes(db).find((x) => x.id === r.route_id);
  if (!route) return 'Select an existing route';
  // Odoo _check_company_consistency: a rule belongs to its route's company.
  if (route.company_id != null && route.company_id !== company) return 'A rule must belong to the company of its route';
  if (!r.location_dest_id) return 'Destination Location is required';
  if (MOVING.includes(r.action) && !r.location_src_id) return 'Source Location is required for this action';
  if (MOVING.includes(r.action) && !r.picking_type_id) return 'Operation Type is required';
  // Links are checked on create and when they or the company change, so a rule stays editable after its data moved.
  const changed = (key) => !before || !same(before[key], r[key]) || (before.company_id ?? 1) !== company;
  for (const key of ['location_src_id', 'location_dest_id']) {
    const loc = r[key] && changed(key) && read(db, 'stock.location', r[key]);
    if (r[key] && changed(key) && (!loc || (loc.company_id != null && loc.company_id !== company))) return 'Select locations in the rule company';
  }
  const type = r.picking_type_id && changed('picking_type_id') && read(db, 'stock.picking.type', r.picking_type_id);
  if (r.picking_type_id && changed('picking_type_id') && (!type || (type.company_id ?? 1) !== company)) return 'Select an operation type in the rule company';
  const wh = r.warehouse_id && changed('warehouse_id') && read(db, 'stock.warehouse', r.warehouse_id);
  if (r.warehouse_id && changed('warehouse_id') && (!wh || (wh.company_id ?? 1) !== company)) return 'Select a warehouse in the rule company';
  if (r.partner_address_id && changed('partner_address_id') && !read(db, 'res.partner', r.partner_address_id)) return 'Select an existing partner';
  if (before && (before.company_id ?? 1) !== company) return 'Changing the company of this record is forbidden at this point, you should rather archive it and create a new one.';
  return null;
}

const LEGACY_ACTIONS = ['stock', 'mto_buy', 'mto_make', 'dropship'];
/** A Mizan supply line (the old rule_ids line): no route of its own, and a supply action or none. */
const isSupplyLine = (l) => Boolean(l) && typeof l === 'object' && !('route_id' in l) && (l.action == null || LEGACY_ACTIONS.includes(l.action));

/**
 * A route's supply lines sent as `rule_ids` lines, by code and clients older than stock.rule, move to supply_rule_ids;
 * anything else sent as rule_ids (the computed rules shown on the form) is dropped, as rules are records of their own.
 */
const legacyLines = (vals) => {
  if (!vals || !('rule_ids' in vals)) return vals;
  const { rule_ids: sent, ...rest } = vals;
  const lines = Array.isArray(sent) ? sent.filter(isSupplyLine) : [];
  return lines.length ? { ...rest, supply_rule_ids: [...(vals.supply_rule_ids ?? []), ...lines] } : rest;
};

/**
 * A change set from a client older than stock.rule sends a route's supply lines as `rule_ids`, which the server reads
 * past the ORM hooks (and drops as the computed rules): its stock.route upserts and their edit bases get the same
 * legacyLines treatment, so the lines land in supply_rule_ids and the edit is compared with what is stored.
 */
export function legacyRouteChanges(d) {
  const routes = d?.upserts?.['stock.route'];
  const bases = d?.bases?.['stock.route'];
  const sentLines = (rows) => (Array.isArray(rows) ? rows : Object.values(rows ?? {})).some((r) => r && typeof r === 'object' && 'rule_ids' in r);
  if (!sentLines(routes) && !sentLines(bases)) return d;
  return {
    ...d,
    ...(Array.isArray(routes) ? { upserts: { ...d.upserts, 'stock.route': routes.map((r) => (r && typeof r === 'object' ? legacyLines(r) : r)) } } : {}),
    ...(bases && typeof bases === 'object' ? { bases: { ...d.bases, 'stock.route': Object.fromEntries(Object.entries(bases).map(([id, b]) => [id, b && typeof b === 'object' && !Array.isArray(b) ? legacyLines(b) : b])) } } : {}),
  };
}

const globalOf = (db, route, key) => route?.global_route === key;

/**
 * Odoo creates a warehouse's Receipt and Delivery routes for that warehouse alone and shows the links read-only, and
 * ensureWarehouseRoutes renames such a route and syncs its rules from the warehouse's steps. So a link is only set (by
 * the warehouse's own generation, here or on a client) to a route generated for it: one of this warehouse's routes, no
 * global or resupply route, linked by no other warehouse or field, holding no rule of another warehouse; and a link to
 * a route that still exists is never moved.
 */
function generatedRouteError(db, wh, field, before) {
  if (before?.[field] && allRoutes(db).some((x) => x.id === before[field])) return 'Warehouse route links cannot be changed';
  const routeId = wh[field];
  const route = allRoutes(db).find((x) => x.id === routeId);
  const otherField = field === 'reception_route_id' ? 'delivery_route_id' : 'reception_route_id';
  const claimed = wh[otherField] === routeId
    || (db.records['stock.warehouse'] ?? []).some((w) => w.id !== wh.id && (w.reception_route_id === routeId || w.delivery_route_id === routeId));
  if (!route || route.global_route || route.supplied_wh_id || route.supplier_wh_id || claimed || !(route.warehouse_ids ?? []).includes(wh.id)
    || routeRules(db, routeId, { includeArchived: true }).some((x) => x.warehouse_id !== wh.id)) return 'Select the route generated for this warehouse';
  return null;
}

/** A warehouse's links to its rules in the global routes: field → [global route, action]. */
const RULE_LINKS = { mto_pull_id: ['mto', 'pull'], buy_pull_id: ['buy', 'buy'], manufacture_pull_id: ['manufacture', 'manufacture'] };

export const stockRuleModels = {
  'stock.rule': {
    label: 'Rules',
    fields: {
      name: { type: 'char', label: 'Name', required: true, help: 'This field will fill the packing origin and the name of its moves' },
      active: { type: 'boolean', label: 'Active' },
      action: { type: 'selection', label: 'Action', required: true, options: RULE_ACTIONS },
      sequence: { type: 'integer', label: 'Sequence' },
      company_id: m2o('res.company', 'Company'),
      location_dest_id: m2o('stock.location', 'Destination Location', { required: true }),
      location_src_id: m2o('stock.location', 'Source Location', { hideWhen: (r) => ['buy', 'manufacture'].includes(r?.action) }),
      location_dest_from_rule: { type: 'boolean', label: 'Destination location origin from rule', help: 'When set to True the destination location of the stock.move will be the rule.Otherwise, it takes it from the picking type.', hideWhen: (r) => !['pull', 'pull_push'].includes(r?.action) },
      route_id: m2o('stock.route', 'Route', { required: true }),
      route_sequence: { type: 'integer', label: 'Route Sequence', readonly: true, hidden: true, compute: (r, db) => Number(allRoutes(db).find((x) => x.id === r.route_id)?.sequence ?? 0) },
      procure_method: { type: 'selection', label: 'Supply Method', options: PROCURE_METHODS, hideWhen: (r) => !['pull', 'pull_push'].includes(r?.action),
        help: 'Take From Stock: the products will be taken from the available stock of the source location.\nTrigger Another Rule: the system will try to find a stock rule to bring the products in the source location. The available stock will be ignored.\nTake From Stock, if Unavailable, Trigger Another Rule: the products will be taken from the available stock of the source location.If there is no stock available, the system will try to find a  rule to bring the products in the source location.' },
      picking_type_id: m2o('stock.picking.type', 'Operation Type', { domain: (type, r) => (type.company_id ?? 1) === (r?.company_id ?? 1) }),
      delay: { type: 'integer', label: 'Lead Time', help: 'The expected date of the created transfer will be computed based on this lead time.' },
      partner_address_id: m2o('res.partner', 'Partner Address', { help: 'Address where goods should be delivered. Optional.' }),
      propagate_cancel: { type: 'boolean', label: 'Cancel Next Move', help: 'When ticked, if the move created by this rule is cancelled, the next move will be cancelled too.', hideWhen: (r) => r?.action === 'push' },
      propagate_carrier: { type: 'boolean', label: 'Propagation of carrier', help: 'When ticked, carrier of shipment will be propagated.', hidden: true },
      warehouse_id: m2o('stock.warehouse', 'Warehouse', { hideWhen: (r) => r?.action === 'push' }),
      auto: { type: 'selection', label: 'Automatic Move', options: AUTO, hideWhen: (r) => !['push', 'pull_push'].includes(r?.action),
        help: "The 'Manual Operation' value will create a stock move after the current one. With 'Automatic No Step Added', the location is replaced in the original move." },
      rule_message: { type: 'text', label: 'Rule Message', readonly: true, compute: (r, db) => ruleMessage(db, r), format: (value) => String(value ?? '').split('\n').map((line) => t(line)).join('\n') },
    },
    defaults: () => ({ active: true, action: 'pull', sequence: 20, procure_method: 'make_to_stock', delay: 0, location_dest_from_rule: false, propagate_cancel: false, propagate_carrier: false, auto: 'manual' }),
    // Odoo _onchange_picking_type / _onchange_route / purchase_stock _onchange_action.
    onchange: (r, key, db) => {
      if (key === 'picking_type_id') {
        const type = r.picking_type_id && read(db, 'stock.picking.type', r.picking_type_id);
        return type ? { location_src_id: type.default_location_src_id ?? null, location_dest_id: type.default_location_dest_id ?? null } : {};
      }
      if (key === 'route_id') {
        const route = r.route_id && allRoutes(db).find((x) => x.id === r.route_id);
        return route?.company_id != null ? { company_id: route.company_id } : {};
      }
      if (key === 'action' && r.action === 'buy') return { location_src_id: null };
      return {};
    },
    guard: ruleGuard,
    searchFields: ['name', 'route_id'],
    filters: [[{ id: 'pull', label: 'Pull From', fn: (r) => ['pull', 'pull_push'].includes(r.action) }, { id: 'push', label: 'Push To', fn: (r) => ['push', 'pull_push'].includes(r.action) }]],
    groupBys: ['route_id', 'location_dest_id', 'warehouse_id'],
    list: ['action', 'location_src_id', 'location_dest_id', 'route_id', 'company_id', 'name'],
    form: {
      title: 'name',
      groups: [['action', 'picking_type_id', 'location_src_id', 'location_dest_id', 'location_dest_from_rule', 'auto', 'procure_method'], ['rule_message']],
      tabs: [{ label: 'Applicability', fields: ['route_id', 'warehouse_id', 'company_id', 'sequence'] }, { label: 'Options', fields: ['partner_address_id', 'propagate_cancel', 'delay'] }],
    },
  },

  get 'stock.route'() {
    const base = routeModels['stock.route'];
    return {
      ...base,
      fields: {
        ...base.fields,
        sequence: { type: 'integer', label: 'Sequence' },
        company_id: m2o('res.company', 'Company', { help: 'Leave this field empty if this route is shared between all companies' }),
        rule_ids: { type: 'one2many', label: 'Rules', relation: 'stock.rule', openRelated: true, readonly: true, lazy: true,
          fields: { sequence: { type: 'integer', label: 'Sequence' }, action: { type: 'selection', label: 'Action', options: RULE_ACTIONS }, location_src_id: m2o('stock.location', 'Source Location'), location_dest_id: m2o('stock.location', 'Destination Location') },
          compute: (r, db) => (r?.id == null ? [] : routeRules(db, r.id)) },
        product_selectable: { type: 'boolean', label: 'Applicable on Product', help: 'When checked, the route will be selectable in the Inventory tab of the Product form.' },
        product_categ_selectable: { type: 'boolean', label: 'Applicable on Product Category', help: 'When checked, the route will be selectable on the Product Category.' },
        warehouse_selectable: { type: 'boolean', label: 'Applicable on Warehouse', help: 'When a warehouse is selected for this route, this route should be seen as the default route when products pass through this warehouse.' },
        warehouse_ids: { type: 'many2many', relation: 'stock.warehouse', label: 'Warehouses', widget: 'many2many_tags', domain: (w, r) => r?.company_id == null || (w.company_id ?? 1) === r.company_id, hideWhen: (r) => !r?.warehouse_selectable },
        sale_selectable: { type: 'boolean', label: 'Selectable on Sales Order Line' },
        global_route: { type: 'selection', label: 'Global Route', hidden: true, readonly: true, options: [['mto', 'Replenish on Order (MTO)'], ['buy', 'Buy'], ['manufacture', 'Manufacture'], ['dropship', 'Dropship']] },
      },
      defaults: (id, db) => ({ ...base.defaults?.(id, db), sequence: 0, product_selectable: true, product_categ_selectable: false, warehouse_selectable: false, sale_selectable: false, warehouse_ids: [] }),
      prepareCreate: (db, vals) => ({ db, vals: legacyLines(vals) }),
      prepareWrite: (db, vals) => ({ db, vals: legacyLines(vals) }),
      finalizeWrite: (_db, vals) => (Array.isArray(vals.warehouse_ids) ? { ...vals, warehouse_ids: [...new Set(vals.warehouse_ids)] } : vals),
      // Odoo _onchange / write: a route that stops applying on warehouses leaves them.
      onchange: (r, key) => (key === 'warehouse_selectable' && !r.warehouse_selectable ? { warehouse_ids: [] } : {}),
      guard: (db, before, r, ctx, vals) => {
        const err = base.guard?.(db, before, r, ctx, vals);
        if (err) return err;
        for (const id of r.warehouse_ids ?? []) {
          const wh = read(db, 'stock.warehouse', id);
          if (!wh) return 'Select an existing warehouse';
          if (r.company_id != null && (wh.company_id ?? 1) !== r.company_id) return 'Select warehouses in the route company';
        }
        if (before && !same(before.company_id, r.company_id) && routeRules(db, r.id, { includeArchived: true }).some((x) => (x.company_id ?? 1) !== (r.company_id ?? 1))) {
          return 'A rule must belong to the company of its route';
        }
        if (before && before.global_route !== r.global_route) return 'This route is managed by the warehouses and cannot change its kind';
        return null;
      },
      // A new resupply route gets its transit rules (Odoo create_resupply_routes), through the company transit location.
      onCreate: (db, after, before, vals) => {
        const next = base.onCreate?.(db, after, before, vals) ?? db;
        if (!after.supplied_wh_id || !after.supplier_wh_id) return next;
        const supplied = read(next, 'stock.warehouse', after.supplied_wh_id);
        if (!ready(supplied) || !ready(read(next, 'stock.warehouse', after.supplier_wh_id))) return next;
        return ensureResupplyRules(ensureTransitLocation(next, supplied.company_id ?? 1).db, after.id);
      },
      // Odoo stock.route write: archiving a route archives its rules (those going to an active location) and back;
      // a change to the warehouses of the Buy or Manufacture route sets their Buy / Manufacture to Resupply.
      onWrite: (db, after, before, vals) => {
        let next = base.onWrite?.(db, after, before, vals) ?? db;
        if (before && (before.active !== false) !== (after.active !== false)) {
          for (const rule of routeRules(next, after.id, { includeArchived: true })) {
            const dest = rule.location_dest_id && read(next, 'stock.location', rule.location_dest_id);
            if (dest && dest.active === false) continue;
            if ((rule.active !== false) !== (after.active !== false)) next = write(next, 'stock.rule', rule.id, { active: after.active !== false });
          }
          // A generated route comes back with the rules of the current steps only, not the ones a step change retired.
          if (after.active !== false) {
            const owner = (next.records['stock.warehouse'] ?? []).find((w) => w.active !== false && (w.reception_route_id === after.id || w.delivery_route_id === after.id));
            if (owner) next = ensureWarehouseRoutes(next, owner.id, owner);
            next = ensureResupplyRules(next, after.id);
          }
        }
        const flag = globalOf(next, after, 'buy') ? 'buy_to_resupply' : globalOf(next, after, 'manufacture') ? 'manufacture_to_resupply' : null;
        if (flag && before && JSON.stringify(before.warehouse_ids ?? []) !== JSON.stringify(after.warehouse_ids ?? [])) {
          // Only the warehouses this write added or removed: one not yet linked while its routes are being generated
          // (a migration, a new warehouse) keeps its setting.
          const was = new Set(before.warehouse_ids ?? []);
          const linked = new Set(after.warehouse_ids ?? []);
          for (const wh of (next.records['stock.warehouse'] ?? []).filter((w) => (w.company_id ?? 1) === (after.company_id ?? 1) && was.has(w.id) !== linked.has(w.id))) {
            if ((wh[flag] !== false) !== linked.has(wh.id)) next = write(next, 'stock.warehouse', wh.id, { [flag]: linked.has(wh.id) });
          }
        }
        return next;
      },
      // Odoo ondelete='cascade' on stock.rule.route_id.
      onUnlink: (db, r) => {
        const drop = new Set(allRules(db).filter((x) => x.route_id === r.id).map((x) => x.id));
        if (!drop.size) return db;
        // The warehouses' links to those rules go with them (Odoo many2one ondelete='set null').
        const unlinkRules = (w) => {
          const gone = Object.keys(RULE_LINKS).filter((field) => drop.has(w[field]));
          return gone.length ? { ...w, ...Object.fromEntries(gone.map((field) => [field, null])) } : w;
        };
        return { ...db, records: { ...db.records, 'stock.rule': allRules(db).filter((x) => !drop.has(x.id)), 'stock.warehouse': (db.records['stock.warehouse'] ?? []).map(unlinkRules) } };
      },
      searchFields: ['name'],
      list: ['sequence', 'name', 'company_id', 'active'],
      form: {
        title: 'name',
        groups: [['sequence', 'supplied_wh_id', 'supplier_wh_id', 'company_id', 'active'], ['product_categ_selectable', 'product_selectable', 'sale_selectable', 'warehouse_selectable', 'warehouse_ids']],
        tabs: [{ label: 'Rules', fields: ['rule_ids'] }, { label: 'Supply Rules', fields: ['supply_rule_ids'] }],
        smart: [{ label: 'Rules', model: 'stock.rule', field: 'route_id', target: 'inventory/rules' }],
      },
    };
  },

  get 'stock.warehouse'() {
    const base = pickingTypeModels['stock.warehouse'];
    // Odoo warehouse write: the fields behind the generated routes and rules ('depends'), plus missing links.
    const TRIGGERS = ['name', 'code', 'reception_steps', 'delivery_steps', 'active', 'lot_stock_id', 'wh_input_stock_loc_id', 'wh_qc_stock_loc_id', 'wh_pack_stock_loc_id', 'wh_output_stock_loc_id',
      'in_type_id', 'out_type_id', 'pick_type_id', 'pack_type_id', 'qc_type_id', 'store_type_id', 'buy_to_resupply', 'manufacture_to_resupply', 'partner_id', 'resupply_wh_ids'];
    const LINKS = ['reception_route_id', 'delivery_route_id', ...Object.keys(RULE_LINKS)];
    const sync = (db, after, before) => {
      const current = read(db, 'stock.warehouse', after.id) ?? after;
      if (!ready(current)) return db;
      const changed = !before || TRIGGERS.some((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(current[k] ?? null));
      return changed || LINKS.some((f) => !current[f]) ? ensureWarehouseRoutes(db, after.id, before) : db;
    };
    const ruleField = (label) => m2o('stock.rule', label, { readonly: true });
    return {
      ...base,
      fields: {
        ...base.fields,
        route_ids: { type: 'many2many', relation: 'stock.route', label: 'Routes', readonly: true, lazy: true, help: 'Defaults routes through the warehouse',
          compute: (r, db) => allRoutes(db).filter((route) => route.active !== false && route.warehouse_selectable && (route.warehouse_ids ?? []).includes(r.id)).map((route) => route.id) },
        reception_route_id: m2o('stock.route', 'Receipt Route', { readonly: true }),
        delivery_route_id: m2o('stock.route', 'Delivery Route', { readonly: true }),
        resupply_route_ids: { type: 'many2many', relation: 'stock.route', label: 'Resupply Routes', readonly: true, lazy: true,
          compute: (r, db) => allRoutes(db).filter((route) => route.supplied_wh_id === r.id).map((route) => route.id) },
        mto_pull_id: ruleField('MTO rule'),
        buy_pull_id: ruleField('Buy rule'),
        manufacture_pull_id: ruleField('Manufacture Rule'),
        buy_to_resupply: { type: 'boolean', label: 'Buy to Resupply', help: 'When products are bought, they can be delivered to this warehouse' },
        manufacture_to_resupply: { type: 'boolean', label: 'Manufacture to Resupply', help: 'When products are manufactured, they can be manufactured in this warehouse.' },
      },
      defaults: (id, db) => ({ ...base.defaults?.(id, db), buy_to_resupply: true, manufacture_to_resupply: true }),
      guard: (db, before, r, ctx, vals) => {
        const err = base.guard?.(db, before, r, ctx, vals);
        if (err) return err;
        for (const field of ['reception_route_id', 'delivery_route_id']) {
          if (before?.[field] && !r[field]) return 'Warehouse route links cannot be cleared';
          if (!r[field] || before?.[field] === r[field]) continue;
          const route = allRoutes(db).find((x) => x.id === r[field]);
          if (!route || (route.company_id ?? 1) !== (r.company_id ?? 1)) return 'Select a route in the warehouse company';
          const err = generatedRouteError(db, r, field, before);
          if (err) return err;
        }
        for (const [field, [key, action]] of Object.entries(RULE_LINKS)) {
          const rule = r[field] && allRules(db).find((x) => x.id === r[field]);
          if (r[field] && (!rule || rule.warehouse_id !== r.id)) return 'Select a rule belonging to this warehouse';
          // A new link must be that very rule: the generation rewrites whatever it points at.
          if (rule && before?.[field] !== r[field] && (rule.action !== action || rule.route_id !== globalRoute(db, r.company_id ?? 1, key)?.id)) return 'Select a rule belonging to this warehouse';
        }
        return null;
      },
      onCreate: (db, after, before, vals) => sync(base.onCreate?.(db, after, before, vals) ?? db, after, null),
      onWrite: (db, after, before, vals) => sync(base.onWrite?.(db, after, before, vals) ?? db, after, before),
      form: {
        ...base.form,
        groups: [...base.form.groups.slice(0, 2), ['buy_to_resupply', 'manufacture_to_resupply'], ...base.form.groups.slice(2)],
        smart: [...(base.form.smart ?? []), { id: 'routes', label: 'Routes', model: 'stock.route', field: 'id', target: 'inventory/routes',
          ids: (db, rec) => allRoutes(db).filter((route) => (route.warehouse_ids ?? []).includes(rec.id) || route.supplied_wh_id === rec.id).map((route) => route.id) }],
        tabs: (base.form.tabs ?? []).map((tab) => (tab.label === 'Technical Information' ? { ...tab, fields: [...tab.fields, 'reception_route_id', 'delivery_route_id', 'mto_pull_id', 'buy_pull_id', 'manufacture_pull_id', 'route_ids', 'resupply_route_ids'] } : tab)),
      },
    };
  },
};
