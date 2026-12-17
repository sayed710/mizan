// Automatic replenishment rule creation and cleanup for manual zero-min/max rules.
import { create, read, unlink, validate } from '../orm.js';
import { today } from './common.js';
import {
  computeQtyToOrder,
  getForecast,
  getForecastIndex,
  orderpointRoute,
  resolvedRulePlan,
} from './orderpoint-forecast.js';

export const hasManualQty = (op) => op?.qty_to_order_manual != null
  && op.qty_to_order_manual !== ''
  && Number(op.qty_to_order_manual) !== 0;

const currentCompanyId = (db) => db?.settings?.current_company_id ?? 1;

export function effectiveToOrder(db, op, at = today()) {
  if (hasManualQty(op)) return Number(op.qty_to_order_manual);
  return computeQtyToOrder(db, op, at);
}

export function deleteUnusedAutoOrderpoints(db, ids, at = today()) {
  const toDelete = ids.filter((id) => {
    const r = read(db, 'stock.warehouse.orderpoint', id);
    return r && r.auto_created && r.trigger === 'manual' && effectiveToOrder(db, r, at) <= 0;
  });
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

function batchCreateOrderpoints(db, items) {
  if (!items.length) return db;
  if (items.length <= 20) return items.reduce((d, v) => create(d, 'stock.warehouse.orderpoint', v).db, db);
  const existing = db.records['stock.warehouse.orderpoint'] ?? [];
  let seq = existing.reduce((m, r) => Math.max(m, r.id ?? 0), db.seq?.['stock.warehouse.orderpoint'] ?? 0);
  const now = new Date().toISOString();
  const created = [];
  const msgs = [];
  for (const vals of items) {
    seq += 1;
    const rec = {
      name: `OP/${String(seq).padStart(4, '0')}`,
      trigger: 'auto',
      product_min_qty: 0,
      product_max_qty: 0,
      qty_multiple: 1,
      min_max_based_on: 'thirty_days',
      min_max_based_on_factor: 100,
      daily_demand: 0,
      active: true,
      ...vals,
      id: seq,
    };
    const err = validate('stock.warehouse.orderpoint', rec, db, true);
    if (err) throw new Error(err);
    created.push(rec);
    msgs.push({
      id: crypto.randomUUID(),
      model: 'stock.warehouse.orderpoint',
      res_id: seq,
      body: 'Reordering Rule: record created',
      kind: 'tracking',
      author: 'Admin',
      date: now,
      company_id: rec.company_id || 1,
    });
  }
  return {
    ...db,
    records: { ...db.records, 'stock.warehouse.orderpoint': [...existing, ...created] },
    seq: { ...db.seq, 'stock.warehouse.orderpoint': seq },
    messages: [...db.messages, ...msgs],
  };
}

function findMissingAutoRules(db, companyId, at) {
  const locWh = replenishLocations(db, companyId);
  if (!locWh.size) return [];
  const existingKeys = new Set(
    (db.records['stock.warehouse.orderpoint'] ?? []).map((r) => ruleKey(r.product_id, r.location_id, r.company_id)),
  );
  const storableProducts = (db.records.product ?? []).filter(
    (p) => p.active !== false && p.type === 'goods' && p.is_storable !== false && (!p.company_id || p.company_id === companyId),
  );
  getForecastIndex(db);
  const toCreate = [];
  for (const [locId, wh] of locWh) {
    for (const p of storableProducts) {
      if (existingKeys.has(ruleKey(p.id, locId, companyId))) continue;
      const cand = {
        id: null,
        product_id: p.id,
        location_id: locId,
        warehouse_id: wh.id,
        company_id: companyId,
        trigger: 'manual',
        product_min_qty: 0,
        product_max_qty: 0,
        route_id: orderpointRoute({}, p),
        replenishment_uom_id: null,
        supplier_id: null,
      };
      if (!(getForecast(db, cand) < 0)) continue;
      const plan = resolvedRulePlan(db, cand, at);
      if (!(plan.forecastAtHorizon < 0 && plan.forecastAtHorizon + plan.inProgress < 0)) continue;
      toCreate.push({
        name: 'Replenishment Report',
        product_id: p.id,
        location_id: locId,
        warehouse_id: wh.id,
        company_id: companyId,
        trigger: 'manual',
        product_min_qty: 0,
        product_max_qty: 0,
        auto_created: true,
      });
    }
  }
  return toCreate;
}

export function refreshReplenishment(db, { at = today() } = {}) {
  const companyId = currentCompanyId(db);
  if (!companyId) return db;
  let next = db;
  const deleteIds = (db.records['stock.warehouse.orderpoint'] ?? [])
    .filter((r) => r.auto_created && r.trigger === 'manual' && (!r.company_id || r.company_id === companyId))
    .filter((r) => effectiveToOrder(db, r, at) <= 0)
    .map((r) => r.id);
  if (deleteIds.length) next = unlink(next, 'stock.warehouse.orderpoint', deleteIds);
  const toCreate = findMissingAutoRules(next, companyId, at);
  if (!toCreate.length) return next;
  return batchCreateOrderpoints(next, toCreate);
}
