// Reordering rule routes as Odoo 20 has them (stock.warehouse.orderpoint route_id, effective_route_id, rule_ids,
// _get_default_route and the procurement _procure_orderpoint_confirm hands to stock.rule run): the rule found for the
// rule's location, with its own route searched first, decides whether the need is bought, manufactured, resupplied
// from another warehouse through transit, or pulled from another location.
// Kept light (orm, rule search, rule steps) so the forecast, the reordering rule model and the Replenish window share it.
import { read } from '../orm.js';
import { categoryRouteIds, getRule, locationChildOf, productRouteIds, routeRules } from './stock-rule-search.js';
import { ruleChain } from './rule-steps.js';
import { globalRouteId, productSupplyKind } from './product-routes.js';

const SUPPLY_CACHE = new WeakMap();
const PULLING = ['pull', 'pull_push'];
const MAX_STEPS = 20;

/** What a rule's supply depends on besides the database: its product, location, warehouse, route and company. */
const supplyKey = (op, prod) => `${op.product_id ?? ''}|${op.location_id ?? ''}|${op.warehouse_id ?? ''}|${op.route_id ?? ''}|${op.company_id ?? ''}|${prod?.id ?? ''}|${prod?.categ_id ?? ''}|${prod?.vendor_id ?? ''}|${productRouteIds(prod).join(',')}`;

/** `compute()` once per database state (its records object) and key. */
function cached(db, key, compute) {
  if (!db?.records) return compute();
  let perDb = SUPPLY_CACHE.get(db.records);
  if (!perDb) {
    perDb = new Map();
    SUPPLY_CACHE.set(db.records, perDb);
  }
  if (!perDb.has(key)) perDb.set(key, compute());
  return perDb.get(key);
}

const routeOf = (db, id) => (id ? read(db, 'stock.route', id) : null);
const usage = (db, id) => (id ? read(db, 'stock.location', id)?.usage : null);

/** Whether `route` is an active resupply route into `warehouseId` from a supplier warehouse that is still active. */
export const isResupplyRouteFor = (db, route, warehouseId) => Boolean(
  route
  && route.active !== false
  && warehouseId
  && route.supplied_wh_id === warehouseId
  && route.supplier_wh_id
  && read(db, 'stock.warehouse', route.supplier_wh_id)?.active !== false,
);

/** A product's bills of materials of a company (Odoo bom_ids); `normal` keeps manufacturing ones (no kits). */
export function productBoms(db, product, companyId = null, { normal = false } = {}) {
  return (db.records['mrp.bom'] ?? []).filter((b) => b.product_id === product?.id && b.active !== false
    && (companyId == null || !b.company_id || b.company_id === companyId) && (!normal || !['phantom', 'kit'].includes(b.type)));
}

/** Odoo purchase_stock: the product has vendors (seller_ids, or Mizan's own vendor) or a confirmed purchase. */
export function productHasSeller(db, product, companyId = null) {
  if (!product) return false;
  if (product.vendor_id) return true;
  if ((db.records['product.supplierinfo'] ?? []).some((s) => s.product_id === product.id && (companyId == null || !s.company_id || s.company_id === companyId))) return true;
  return (db.records['purchase.order'] ?? []).some((po) => ['purchase', 'done'].includes(po.state) && (companyId == null || (po.company_id ?? 1) === companyId)
    && (po.order_line ?? []).some((l) => l.product_id === product.id));
}

/**
 * The rules a need of `product` in `locationId` goes through (Odoo product _get_rules_from_location): the rule found for
 * the location, then, while it is a make-to-order pull, the rule found for its source, each searched in the warehouse
 * the location belongs to.
 */
export function rulesFromLocation(db, product, locationId, { routeIds = [], companyId = null } = {}) {
  const rules = [];
  for (let loc = locationId; loc && rules.length < MAX_STEPS;) {
    const rule = getRule(db, product.id, loc, { route_ids: routeIds, product, ...(companyId != null ? { company_id: companyId } : {}) });
    if (!rule || rules.some((r) => r.id === rule.id)) break;
    rules.push(rule);
    if (rule.procure_method !== 'make_to_order' || !PULLING.includes(rule.action)) break;
    loc = rule.location_src_id;
  }
  return rules;
}

/**
 * The route a reordering rule without its own route uses (Odoo _get_default_route with its mrp and purchase_stock
 * overrides): the Manufacture route found for the location when the product has a bill of materials, the Buy route
 * when it has vendors, else the first route of the product or its categories with a pull rule into the location.
 * Returns a route id or null.
 */
export function defaultOrderpointRouteId(db, op, prod = op?.product_id ? read(db, 'product', op.product_id) : null) {
  if (!prod || !op?.location_id) return null;
  return cached(db, `default|${supplyKey(op, prod)}`, () => computeDefaultRouteId(db, op, prod));
}

function computeDefaultRouteId(db, op, prod) {
  const companyId = op.company_id ?? 1;
  const rules = rulesFromLocation(db, prod, op.location_id, { routeIds: op.route_id ? [op.route_id] : [], companyId });
  if (productBoms(db, prod, companyId).length) {
    const rule = rules.find((r) => r.action === 'manufacture');
    if (rule) return rule.route_id;
  }
  if (productHasSeller(db, prod, companyId)) {
    const rule = rules.find((r) => r.action === 'buy');
    if (rule) return rule.route_id;
  }
  return [...productRouteIds(prod), ...categoryRouteIds(db, prod.categ_id)].find((id) => routeOf(db, id)?.active !== false
    && routeRules(db, id).some((r) => PULLING.includes(r.action) && r.location_dest_id === op.location_id)) ?? null;
}

/** Odoo effective_route_id: the rule's own route, else its default route. */
export const effectiveRouteId = (db, op) => op?.route_id || defaultOrderpointRouteId(db, op);

/**
 * Whether a reordering rule may use `route` (its Route list): an active route of its company that Odoo's list offers
 * (one selectable on products, or one with a buy or manufacture rule), with a rule that can supply the rule's location
 * (a pull, buy or manufacture rule into it or a location above it).
 */
export function orderpointRouteFits(db, route, op) {
  if (!route || route.active === false) return false;
  const companyId = op?.company_id ?? 1;
  if (route.company_id != null && route.company_id !== companyId) return false;
  const rules = routeRules(db, route.id);
  if (!route.product_selectable && !rules.some((r) => ['buy', 'manufacture'].includes(r.action))) return false;
  if (!op?.location_id) return true;
  return rules.some((r) => r.action !== 'push' && r.location_dest_id && locationChildOf(db, op.location_id, r.location_dest_id)
    && (r.company_id == null || r.company_id === companyId));
}

/**
 * What ordering a reordering rule does when no rule serves its location (a database without rules, or an own route
 * that can no longer be used and nothing else found): the rule's own route (Buy, Manufacture or a resupply route,
 * none when that route cannot resupply its warehouse), else a resupply route of the product or its categories, else
 * the product's buy or manufacture choice, then its bill of materials.
 */
function fallbackSupply(db, op, prod) {
  const route = routeOf(db, op.route_id);
  // A resupply route the rule can no longer use (unticked, archived, another warehouse's) leaves it without a way: no route.
  if (route && (route.supplied_wh_id || route.supplier_wh_id)) return { kind: 'resupply', route: isResupplyRouteFor(db, route, op.warehouse_id) ? route : null, chain: null };
  if (route?.global_route === 'manufacture' || route?.global_route === 'buy') return { kind: route.global_route, route: null, chain: null };
  if (!route && prod) {
    for (const id of [...productRouteIds(prod), ...categoryRouteIds(db, prod.categ_id)]) {
      const candidate = routeOf(db, id);
      if (isResupplyRouteFor(db, candidate, op.warehouse_id)) return { kind: 'resupply', route: candidate, chain: null };
    }
  }
  const kind = prod ? productSupplyKind(db, prod) : 'stock';
  const make = kind === 'mto_make' || (prod && kind !== 'mto_buy' && productBoms(db, prod, op.company_id ?? 1, { normal: true }).length > 0);
  return { kind: make ? 'manufacture' : 'buy', route: null, chain: null };
}

function computeSupply(db, op, prod) {
  if (!prod || !op.location_id) return fallbackSupply(db, op, prod);
  const values = { route_ids: op.route_id ? [op.route_id] : [], warehouse_id: op.warehouse_id ?? null, company_id: op.company_id ?? 1, product: prod };
  const chain = ruleChain(db, prod.id, op.location_id, values);
  if (!chain) return fallbackSupply(db, op, prod);
  if (chain.supply?.action === 'buy' || chain.supply?.action === 'manufacture') return { kind: chain.supply.action, route: null, chain, rule: chain.supply };
  if (!chain.steps.length) return fallbackSupply(db, op, prod);
  // A pull through transit on a resupply route into the rule's warehouse is an inter-warehouse resupply.
  const transitStep = chain.steps.find((s) => usage(db, s.location_id) === 'transit');
  const transitRule = transitStep && read(db, 'stock.rule', transitStep.rule_id);
  const route = routeOf(db, transitRule?.route_id ?? chain.rule.route_id);
  if (transitStep && isResupplyRouteFor(db, route, op.warehouse_id)) return { kind: 'resupply', route, chain, rule: chain.rule };
  return { kind: 'pull', route: routeOf(db, chain.rule.route_id), chain, rule: chain.rule };
}

/**
 * How ordering a reordering rule supplies its location (Odoo _procure_orderpoint_confirm then stock.rule run with
 * route_ids = the rule's route and its warehouse): { kind: 'buy' | 'manufacture' | 'resupply' | 'pull', route (the
 * resupply route, or the pull rule's route), chain (rule-steps.js ruleChain, null when the rules gave nothing) }.
 */
export function orderpointSupply(db, op, prod = op?.product_id ? read(db, 'product', op.product_id) : null) {
  if (!op) return computeSupply(db, {}, prod);
  return cached(db, `supply|${supplyKey(op, prod)}`, () => computeSupply(db, op, prod));
}

/** The company's global route of `key` ('buy', 'manufacture', 'mto', 'dropship'), or null when it has none. */
export const companyRouteId = (db, key, company = 1) => (db.records?.['stock.route'] ?? [])
  .find((r) => r.global_route === key && (r.company_id ?? 1) === (company ?? 1))?.id ?? null;

/** What a reordering rule does when ordered: 'buy', 'manufacture', 'resupply' or 'pull'. */
export const orderpointKind = (db, op, prod) => orderpointSupply(db, op, prod).kind;

const isRow = (r) => Boolean(r) && typeof r === 'object' && !Array.isArray(r);
const sentLegacy = (r) => isRow(r) && (typeof r.route_id === 'string' || 'resupply_route_id' in r);

/**
 * A reordering rule's values with the old route selection (`route_id` 'buy', 'manufacture' or 'resupply' with
 * `resupply_route_id`) as a stock.route: the company's Buy or Manufacture route, or the chosen resupply route (none
 * when it no longer exists). Values without the old keys come back as they are. Returns { db, vals }.
 */
export function legacyOrderpointVals(db, vals, company = 1) {
  if (!sentLegacy(vals)) return { db, vals };
  const { resupply_route_id: resupplyId, ...rest } = vals;
  const old = rest.route_id;
  const existing = (id) => (id && (db.records?.['stock.route'] ?? []).some((r) => r.id === id) ? id : null);
  if (old === 'buy' || old === 'manufacture') {
    const res = globalRouteId(db, company ?? 1, old);
    return { db: res.db, vals: { ...rest, route_id: res.id } };
  }
  if (typeof old === 'string') return { db, vals: { ...rest, route_id: old === 'resupply' ? existing(resupplyId) : null } };
  // Only resupply_route_id sent: it is the rule's route when set.
  if (!('route_id' in rest) && resupplyId) return { db, vals: { ...rest, route_id: existing(resupplyId) } };
  return { db, vals: rest };
}

/** Migration to stock.route reordering rule routes (legacyOrderpointVals on every stored rule). Idempotent. */
export function migrateOrderpointRoutes(db) {
  const rows = db.records?.['stock.warehouse.orderpoint'] ?? [];
  if (!rows.some(sentLegacy)) return db;
  let next = db;
  const converted = rows.map((op) => {
    const res = legacyOrderpointVals(next, op, op.company_id ?? 1);
    next = res.db;
    return res.vals;
  });
  return { ...next, records: { ...next.records, 'stock.warehouse.orderpoint': converted } };
}

/**
 * Reordering rules a client older than stock.route routes sends (upserts, and the edit bases sync compares with the
 * stored rules), with their old route values converted as the migration converts them. Returns { db, d }.
 */
export function legacyOrderpointChanges(db, d) {
  const model = 'stock.warehouse.orderpoint';
  const recs = d?.upserts?.[model];
  const bases = isRow(d?.bases?.[model]) ? d.bases[model] : null;
  if (!(Array.isArray(recs) && recs.some(sentLegacy)) && !(bases && Object.values(bases).some(sentLegacy))) return { db, d };
  let next = db;
  const stored = new Map((db.records?.[model] ?? []).map((r) => [r.id, r]));
  const companyOf = (r) => r.company_id ?? stored.get(r.id)?.company_id ?? 1;
  const convert = (r) => {
    if (!sentLegacy(r)) return r;
    const res = legacyOrderpointVals(next, r, companyOf(r));
    next = res.db;
    return res.vals;
  };
  const upserts = Array.isArray(recs) ? { ...d.upserts, [model]: recs.map(convert) } : d.upserts;
  const nextBases = bases ? { ...d.bases, [model]: Object.fromEntries(Object.entries(bases).map(([id, b]) => [id, convert(b)])) } : d.bases;
  return { db: next, d: { ...d, upserts, bases: nextBases } };
}
