// Product and category routes (Odoo 20 product.template route_ids, product.category route_ids / total_route_ids) and
// the supply a sale line gets from the rules (Odoo sale_stock _action_launch_stock_rule then stock.rule run): what
// the customer location's rule does, and for a make-to-order rule what the rule at its source does.
// Kept light (orm, locations and the rule search only) so the product and sale models can use it.
import { create, read, write } from '../orm.js';
import { GLOBAL_ROUTES, categoryRouteIds, getRule, productRouteIds } from './stock-rule-search.js';

export { categoryRouteIds, productRouteIds };
import { externalLocationId } from './stock-location.js';

/** The supply a product's old route selection gave, and the global routes (stock-rules.js GLOBAL_ROUTES) that give it now. */
export const LEGACY_SUPPLY_ROUTES = { stock: [], mto_buy: ['mto', 'buy'], mto_make: ['mto', 'manufacture'], dropship: ['dropship'] };
const GLOBAL_KEYS = ['mto', 'buy', 'manufacture', 'dropship'];

const allRoutes = (db) => db.records?.['stock.route'] ?? [];
const routeById = (db, id) => allRoutes(db).find((r) => r.id === id) ?? null;

/** The global routes of `key` for the companies a product belongs to (a shared product: every company's). */
function globalRouteIds(db, key, company) {
  return allRoutes(db).filter((r) => r.global_route === key && (company == null || (r.company_id ?? 1) === company)).map((r) => r.id);
}

/**
 * The company's global route of `key`, created as Odoo ships it when the company has none yet (its warehouses add
 * their rules to it; stock-rules.js ensureWarehouseRoutes finds it there).
 */
function ensureGlobalRoute(db, company, key) {
  if (allRoutes(db).some((r) => r.global_route === key && (r.company_id ?? 1) === company)) return db;
  return create(db, 'stock.route', { ...GLOBAL_ROUTES[key], global_route: key, company_id: company, warehouse_ids: [], supply_rule_ids: [] }).db;
}

/** The company's global route of `key` (buy, manufacture, mto, dropship), created when it has none yet. Returns { db, id }. */
export function globalRouteId(db, company, key) {
  const next = ensureGlobalRoute(db, company, key);
  return { db: next, id: allRoutes(next).find((r) => r.global_route === key && (r.company_id ?? 1) === company)?.id ?? null };
}

/**
 * The route the old single field stood for among `custom` routes: the one the edit started from (`previous`), or the
 * only one there is. With several and none named, no route is known to be it, so none is replaced.
 */
const oldSingle = (custom, previous) => new Set(custom.length === 1 ? custom : custom.filter((id) => id === previous));

/**
 * Product routes for the old `route` selection and `route_id` (the migration and clients older than route_ids):
 * the global routes that supply as the selection did (Replenish on Order with Buy or Manufacture, or Dropship) for
 * the product's company (every company for a shared product), and the old single route. The other routes the product
 * holds are kept, except the old global ones a new selection replaces. `previous`: the single route the edit started
 * from, when known; `allowed`: the companies the caller works in (null: all), the only ones whose global routes a
 * shared product's selection changes, creates or restores. Archived Replenish on Order routes this needs
 * are restored, as Odoo's MTO route must be active to be used. Returns { db, ids }.
 */
export function legacyRouteIds(db, { route, route_id: routeId, company = null, current = [], previous = null, allowed = null } = {}) {
  let next = db;
  const mine = (id) => !allowed || allowed.has(routeById(next, id)?.company_id ?? 1);
  const replaced = route !== undefined ? new Set(GLOBAL_KEYS.flatMap((key) => globalRouteIds(next, key, null)).filter(mine)) : new Set();
  const singles = routeId !== undefined ? oldSingle(current.filter((id) => !routeById(next, id)?.global_route), previous) : new Set();
  const ids = current.filter((id) => !replaced.has(id) && !singles.has(id));
  const add = (id) => { if (id && !ids.includes(id)) ids.push(id); };
  if (routeId) add(routeId);
  const companies = company != null ? [company] : (next.records?.['res.company'] ?? [{ id: 1 }]).map((c) => c.id).filter((id) => !allowed || allowed.has(id));
  for (const key of LEGACY_SUPPLY_ROUTES[route] ?? []) {
    for (const c of companies) next = ensureGlobalRoute(next, c, key);
    for (const id of globalRouteIds(next, key, company).filter(mine)) {
      add(id);
      if (routeById(next, id)?.active === false) next = write(next, 'stock.route', id, { active: true });
    }
  }
  return { db: next, ids };
}

/** The keys clients older than route_ids send for a product's or a category's routes. */
const LEGACY_ROUTE_KEYS = { product: ['route', 'route_id'], 'product.category': ['route_id'] };
const isRow = (r) => Boolean(r) && typeof r === 'object' && !Array.isArray(r);
const sentLegacy = (model, r) => isRow(r) && LEGACY_ROUTE_KEYS[model].some((k) => k in r);
const withoutLegacy = (model, r) => Object.fromEntries(Object.entries(r).filter(([k]) => !LEGACY_ROUTE_KEYS[model].includes(k)));
const sameIds = (a, b) => a.length === b.length && a.every((id) => b.includes(id));

/**
 * The routes `vals`' old keys give over `current`: a product's as its ORM write does (sales.js productRouteVals), a
 * category's old single route replacing the one it stood for (oldSingle). Routes equal to `current`
 * (the stored value, which may be unset) are `current` itself, in its order. Returns { db, ids }.
 */
function legacyIds(db, model, vals, current, { company = null, previous = null, allowed = null } = {}) {
  const old = oldSingle(current ?? [], previous);
  const res = model === 'product.category' ? { db, ids: [...new Set([...(current ?? []).filter((id) => !old.has(id)), ...(vals.route_id ? [vals.route_id] : [])])] }
    : legacyRouteIds(db, { route: vals.route ?? undefined, route_id: 'route_id' in vals ? vals.route_id ?? null : undefined, company, current: current ?? [], previous, allowed });
  return { db: res.db, ids: sameIds(res.ids, current ?? []) ? current : res.ids };
}

/**
 * A change set from a client older than route_ids sends products' `route` / `route_id` and categories' `route_id`,
 * which sync merges past the ORM hooks (and cleanRecord drops): those upserts become route_ids over the stored routes,
 * as a write would make them, and an edit base holding the old keys is compared through the same reading, so an edit
 * of the routes lands and a change someone else made meanwhile still conflicts. An edit whose base leaves the old keys
 * out did not touch the routes and keeps the stored ones. Returns { db (Replenish on Order routes the selection needs,
 * created or restored, in the companies the caller works in: `allowed`, null for all), d }.
 */
export function legacyProductRouteChanges(db, d, allowed = null) {
  let next = db;
  let upserts = d?.upserts;
  let bases = d?.bases;
  for (const model of Object.keys(LEGACY_ROUTE_KEYS)) {
    const recs = d?.upserts?.[model];
    const modelBases = isRow(d?.bases?.[model]) ? d.bases[model] : null;
    if (!Array.isArray(recs) || !recs.some((r) => sentLegacy(model, r) || sentLegacy(model, modelBases?.[r?.id]))) continue;
    const stored = new Map((db.records?.[model] ?? []).map((r) => [r.id, r]));
    const nextBases = modelBases ? { ...modelBases } : null;
    const converted = recs.map((raw) => {
      if (!isRow(raw)) return raw;
      const base = isRow(modelBases?.[raw.id]) ? modelBases[raw.id] : null;
      const legacyBase = sentLegacy(model, base) && !('route_ids' in base);
      if (!sentLegacy(model, raw) && !legacyBase) return raw;
      if (base && sentLegacy(model, base)) nextBases[raw.id] = withoutLegacy(model, base);
      const prior = stored.get(raw.id);
      const current = prior?.route_ids;
      const scope = { company: raw.company_id !== undefined ? raw.company_id : prior?.company_id ?? null, previous: base?.route_id ?? null, allowed };
      if (legacyBase) nextBases[raw.id] = { ...nextBases[raw.id], route_ids: legacyIds(db, model, base, current, scope).ids };
      // A new client's own route_ids win, as in the ORM hooks; an edit that left the routes alone keeps them.
      if ('route_ids' in raw || (base && !legacyBase)) return withoutLegacy(model, raw);
      // An edit changes only the old keys its base holds (one it dropped reads as cleared); a create or an edit
      // without a base sends them all.
      const vals = legacyBase ? Object.fromEntries(LEGACY_ROUTE_KEYS[model].filter((k) => k in base).map((k) => [k, raw[k] ?? null])) : raw;
      const res = legacyIds(next, model, vals, current, scope);
      next = res.db;
      return { ...withoutLegacy(model, raw), route_ids: res.ids };
    });
    upserts = { ...upserts, [model]: converted };
    if (nextBases) bases = { ...bases, [model]: nextBases };
  }
  return { db: next, d: upserts === d?.upserts && bases === d?.bases ? d : { ...d, upserts, bases } };
}

/** A product's supply as the old selection named it, read from its own routes (for code that still asks that). */
export function productSupplyKind(db, product) {
  const keys = new Set(productRouteIds(product).map((id) => routeById(db, id)).filter((r) => r && r.active !== false).map((r) => r.global_route));
  if (keys.has('dropship')) return 'dropship';
  if (!keys.has('mto')) return 'stock';
  if (keys.has('manufacture')) return 'mto_make';
  if (keys.has('buy')) return 'mto_buy';
  return (db.records['mrp.bom'] ?? []).some((b) => b.product_id === product.id && b.active !== false) ? 'mto_make' : 'mto_buy';
}

const usage = (db, id) => read(db, 'stock.location', id)?.usage;

/**
 * What a rule found for a sale line's need supplies (Odoo stock.rule run): a buy rule to the customer dropships, a
 * buy or manufacture rule buys or manufactures, and a make-to-order pull serves the line from what the rule at its
 * source gives. Take From Stock, if unavailable, Trigger Another Rule serves the line from stock while `available(src)`
 * covers it, and else asks for what is missing only (Odoo stock.move _prepare_procurement_qty). Returns { action:
 * stock | mto_buy | mto_make | mto_resupply | dropship, rule (the buy, manufacture or transit rule, if any), route
 * (the resupply route of mto_resupply), and for that supply method source_id, from_stock and missing: the rule's
 * source and how much of values.qty (in the product's unit) it covers and lacks }. `delay`: the make-to-order pull rule's
 * lead days, which the supply is due before the need (Odoo _get_stock_move_values dates the move that asks for it so).
 */
export function ruleSupply(db, productId, rule, values = {}, available = () => 0) {
  if (!rule) return { action: 'stock', rule: null };
  if (rule.action === 'buy') return { action: usage(db, rule.location_dest_id) === 'customer' ? 'dropship' : 'mto_buy', rule };
  if (rule.action === 'manufacture') return { action: 'mto_make', rule };
  if (!['pull', 'pull_push'].includes(rule.action) || rule.procure_method === 'make_to_stock') return { action: 'stock', rule: null };
  if (rule.procure_method === 'mts_else_mto') {
    const qty = Number(values.qty ?? 0);
    const from_stock = Math.min(qty, Math.max(0, available(rule.location_src_id)));
    const split = { source_id: rule.location_src_id, from_stock, missing: qty - from_stock };
    return split.missing > 1e-8 ? { ...ruleSupply(db, productId, { ...rule, procure_method: 'make_to_order' }, values), ...split } : { action: 'stock', rule: null, ...split };
  }
  const delay = Number(rule.delay) || 0;
  const source = getRule(db, productId, rule.location_src_id, { ...values, warehouse_id: rule.warehouse_id ?? values.warehouse_id ?? null });
  if (source && ['buy', 'manufacture'].includes(source.action)) return { action: source.action === 'buy' ? 'mto_buy' : 'mto_make', rule: source, delay };
  // A make-to-order pull through transit on a resupply route into the warehouse (Odoo create_resupply_routes): the
  // line is served through the resupply chain from the supplier warehouse.
  if (source && ['pull', 'pull_push'].includes(source.action) && source.procure_method === 'make_to_order' && usage(db, source.location_src_id) === 'transit') {
    const route = read(db, 'stock.route', source.route_id);
    if (route?.active !== false && route?.supplier_wh_id && route.supplied_wh_id) return { action: 'mto_resupply', rule: source, route, delay };
  }
  if (source) return { action: 'stock', rule: null };
  throw new Error('The selected route has no applicable rule');
}

/** The customer location a sale line's need is in. */
export const customerLocationId = (db, company) => externalLocationId(db, 'customer', company) ?? null;

/**
 * Migration to product and category route_ids: a product's old `route` selection and single `route_id` become its
 * routes (legacyRouteIds), a category's single `route_id` its routes; the old keys are dropped. Idempotent.
 */
export function migrateProductRoutes(db) {
  let next = db;
  const products = next.records?.product ?? [];
  if (products.some((p) => 'route' in p || 'route_id' in p)) {
    const rows = products.map((p) => {
      if (!('route' in p || 'route_id' in p)) return p;
      const { route, route_id: routeId, ...rest } = p;
      const res = legacyRouteIds(next, { route: route ?? undefined, route_id: routeId ?? null, company: p.company_id ?? null, current: Array.isArray(rest.route_ids) ? rest.route_ids : [] });
      next = res.db;
      return { ...rest, route_ids: res.ids };
    });
    next = { ...next, records: { ...next.records, product: rows } };
  }
  const categories = next.records?.['product.category'] ?? [];
  if (categories.some((c) => 'route_id' in c)) {
    next = { ...next, records: { ...next.records, 'product.category': categories.map((c) => {
      if (!('route_id' in c)) return c;
      const { route_id: routeId, ...rest } = c;
      const ids = Array.isArray(rest.route_ids) ? rest.route_ids : [];
      return { ...rest, route_ids: routeId && !ids.includes(routeId) ? [...ids, routeId] : ids };
    }) } };
  }
  return next;
}
