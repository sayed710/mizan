// Automatic replenishment rule creation and cleanup for manual zero-min/max rules.
import { create, read, unlink } from '../orm.js';
import { today } from './common.js';
import {
  computeQtyToOrder,
  defaultRuleRoute,
  effectiveSupplierForRule,
  getForecast,
  getForecastIndex,
  orderpointRoute,
  resolvedRulePlan,
} from './orderpoint-forecast.js';
import { effectiveResupplyRoute } from './orderpoint-resupply.js';

export const hasManualQty = (op) => op?.qty_to_order_manual != null
  && op.qty_to_order_manual !== ''
  && Number.isFinite(Number(op.qty_to_order_manual))
  && Number(op.qty_to_order_manual) !== 0;

const currentCompanyId = (db) => db?.settings?.current_company_id ?? 1;

export function effectiveToOrder(db, op, at = today()) {
  if (hasManualQty(op)) return Number(op.qty_to_order_manual);
  return computeQtyToOrder(db, op, at);
}

export function deleteUnusedAutoOrderpoints(db, ids, at = today()) {
  // Stored rows first: reading a rule computes its whole plan, which only the report's own rules need here.
  const wanted = new Set(ids);
  const toDelete = (db.records['stock.warehouse.orderpoint'] ?? [])
    .filter((r) => wanted.has(r.id) && r.auto_created && r.trigger === 'manual')
    .filter((r) => effectiveToOrder(db, read(db, 'stock.warehouse.orderpoint', r.id), at) <= 0)
    .map((r) => r.id);
  return toDelete.length ? unlink(db, 'stock.warehouse.orderpoint', toDelete) : db;
}

const ruleKey = (productId, locationId, companyId) => `${productId}|${locationId}|${companyId ?? 1}`;

function replenishLocations(db, companyId) {
  const byLoc = new Map();
  for (const w of db.records['stock.warehouse'] ?? []) {
    if (w.active === false || (w.company_id ?? 1) !== companyId || !w.lot_stock_id) continue;
    const loc = read(db, 'stock.location', w.lot_stock_id);
    if (!loc || loc.active === false || loc.usage !== 'internal') continue;
    if (!byLoc.has(w.lot_stock_id)) byLoc.set(w.lot_stock_id, w);
  }
  return byLoc;
}

/** Notice summarizing purchase/manufacturing orders and resupply transfers created or updated by a replenishment action. */
export function replenishmentOrderNotice(before, after) {
  const links = [];
  for (const model of ['purchase.order', 'mrp.production', 'stock.picking']) {
    const prevById = new Map((before?.records?.[model] ?? []).map((r) => [r.id, r]));
    for (const rec of after?.records?.[model] ?? []) {
      if (model === 'stock.picking') {
        if (!prevById.has(rec.id) && !rec.move_orig_picking_id) {
          links.push({ label: rec.name || `${model} #${rec.id}`, href: `#/open/${model}/${rec.id}` });
        }
      } else if (prevById.get(rec.id) !== rec) {
        links.push({ label: rec.name || `${model} #${rec.id}`, href: `#/open/${model}/${rec.id}` });
      }
    }
  }
  if (!links.length) return { message: 'Nothing to order.', links: [] };
  const message = links.length === 1
    ? 'The following replenishment order has been generated'
    : 'The following replenishment orders have been generated';
  return { message, links };
}

/** Run a replenishment DB transform and return `{ db, notice }` for list/form actions. */
export function orderWithNotice(db, fn) {
  const next = fn(db);
  return { db: next, notice: replenishmentOrderNotice(db, next) };
}

function autoRuleCandidate(p, locId, wh, companyId, route) {
  return {
    id: null, product_id: p.id, location_id: locId, warehouse_id: wh.id, company_id: companyId,
    trigger: 'manual', product_min_qty: 0, product_max_qty: 0, route_id: route,
    replenishment_uom_id: null, supplier_id: null,
  };
}

function findMissingAutoRules(db, companyId, at) {
  const locWh = replenishLocations(db, companyId);
  if (!locWh.size) return [];
  const existingKeys = new Set(
    (db.records['stock.warehouse.orderpoint'] ?? []).map((r) => ruleKey(r.product_id, r.location_id, r.company_id)),
  );
  // mrp.bom declares no `type` (Mizan has no kit BoMs). Older local or imported records may still carry a stored
  // type of 'phantom'/'kit'; such a BoM is not a manufacturing BoM, so its product keeps the 'buy' default.
  const isKitBom = (b) => b.type === 'phantom' || b.type === 'kit';
  const bomProducts = new Set(
    (db.records['mrp.bom'] ?? [])
      .filter((b) => b.active !== false && !isKitBom(b) && (!b.company_id || b.company_id === companyId))
      .map((b) => b.product_id),
  );
  const storableProducts = (db.records.product ?? []).filter(
    (p) => p.active !== false && p.type === 'goods' && p.is_storable !== false && (!p.company_id || p.company_id === companyId),
  );
  getForecastIndex(db);
  const toCreate = [];
  for (const [locId, wh] of locWh) {
    for (const p of storableProducts) {
      if (existingKeys.has(ruleKey(p.id, locId, companyId))) continue;
      const route = effectiveResupplyRoute(db, { warehouse_id: wh.id, route_id: null }, p)
        ? null
        : defaultRuleRoute(p, bomProducts.has(p.id));
      const cand = autoRuleCandidate(p, locId, wh, companyId, route);
      if (!(getForecast(db, cand) < 0)) continue;
      const plan = resolvedRulePlan(db, cand, at);
      if (!(plan.forecastAtHorizon < 0 && plan.forecastAtHorizon + plan.inProgress < 0)) continue;
      toCreate.push({
        name: 'Replenishment Report', product_id: p.id, location_id: locId, warehouse_id: wh.id,
        company_id: companyId, trigger: 'manual', route_id: route, product_min_qty: 0, product_max_qty: 0, auto_created: true,
      });
    }
  }
  return toCreate;
}

/** Row warnings shown in the replenishment list. */
export function orderpointWarnings(r, db, at = today()) {
  const prod = read(db, 'product', r.product_id);
  if (!prod) return [];
  const warnings = [];
  const companyId = r.company_id ?? 1;
  const route = orderpointRoute(r, prod);
  const toOrder = effectiveToOrder(db, r, at);
  const resupplyRoute = effectiveResupplyRoute(db, r, prod);
  const hasWay = resupplyRoute
    ? true
    : r.route_id === 'resupply'
      ? false
      : route === 'manufacture'
        ? Boolean(r.bom_id) || (db.records['mrp.bom'] ?? []).some((b) => b.active !== false && b.product_id === r.product_id && (!b.company_id || b.company_id === companyId))
        : Boolean(effectiveSupplierForRule(db, r, prod, Math.max(toOrder, 1), at).partnerId);
  if (!hasWay) {
    warnings.push({ key: 'missing_way', message: 'Your product is missing a way to be replenished (Route, Vendor, Bill of Materials).' });
  }
  const max = Number(r.product_max_qty ?? 0);
  if (toOrder !== 0 && max >= 0 && getForecast(db, r) + toOrder > max) {
    warnings.push({ key: 'excessive_stock', message: 'Due to receipts scheduled in the future, you might end up with excessive stock. Check the Forecast Report before reordering.' });
  }
  return warnings;
}

export function refreshReplenishment(db, { at = today() } = {}) {
  const companyId = currentCompanyId(db);
  if (!companyId) return db;
  let next = db;
  const deleteIds = (db.records['stock.warehouse.orderpoint'] ?? [])
    .filter((r) => r.auto_created && r.trigger === 'manual' && (r.company_id ?? 1) === companyId)
    .filter((r) => effectiveToOrder(db, r, at) <= 0)
    .map((r) => r.id);
  if (deleteIds.length) next = unlink(next, 'stock.warehouse.orderpoint', deleteIds);
  const toCreate = findMissingAutoRules(next, companyId, at);
  if (!toCreate.length) return next;
  return toCreate.reduce((d, vals) => create(d, 'stock.warehouse.orderpoint', vals).db, next);
}
