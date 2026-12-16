// Reordering rule demand period calculation (daily_demand) and Compute Min/Max from Demand.
import { read, write } from '../orm.js';
import { addDays, dayOf, daysInMonth, pad, shiftMonth, today } from './common.js';
import { supplierUomId } from './routes.js';
import { lineToStockQty } from './uom.js';
import { locationWarehouseId } from './stock-location.js';
import { mainWarehouse } from './warehouse.js';
import {
  childLocationIds,
  computeLeadDays,
  effectiveSupplierForRule,
  orderpointRoute,
  roundUpToMultiple,
} from './orderpoint-forecast.js';

export const MIN_MAX_BASED_ON_OPTIONS = [
  ['one_week', 'Last 7 days'],
  ['thirty_days', 'Last 30 days'],
  ['three_months', 'Last 3 months'],
  ['one_year', 'Last 12 months'],
  ['last_year', 'Same month last year'],
  ['last_year_m_plus_1', 'Next month last year'],
  ['last_year_m_plus_2', 'After next month last year'],
  ['last_year_quarter', 'Last year quarter'],
  ['custom', 'Custom Demand'],
  ['one_month', 'Last 30 days'],
];

export const LEGACY_MIN_MAX_BASED_ON = ['one_month'];

export const effectiveBasedOn = (key) => (!key || key === 'one_month' ? 'thirty_days' : key);

// Legacy records stored factor = 1 (the unused old default); treat exact 1 as 100%.
export function effectiveDemandFactor(raw) {
  if (raw == null || raw === '') return 100;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 100;
  return n === 1 ? 100 : n;
}

const dayDiff = (fromIso, toIso) => Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);

const monthRange = (ymDay, count = 1) => {
  const start = `${ymDay.slice(0, 7)}-01`;
  const endMonth = count > 1 ? shiftMonth(start, count - 1) : start;
  const ey = Number(endMonth.slice(0, 4));
  const em = Number(endMonth.slice(5, 7));
  const end = `${ey}-${pad(em, 2)}-${pad(daysInMonth(ey, em), 2)}`;
  return { start, end, days: dayDiff(start, end) + 1 };
};

export function demandPeriodRange(basedOn, at = today()) {
  const key = effectiveBasedOn(basedOn);
  if (key === 'one_week') return { start: addDays(at, -7), end: at, days: 7 };
  if (key === 'thirty_days') return { start: addDays(at, -30), end: at, days: 30 };
  if (key === 'three_months') {
    const start = shiftMonth(at, -3);
    return { start, end: at, days: Math.max(1, dayDiff(start, at)) };
  }
  if (key === 'one_year') {
    const start = shiftMonth(at, -12);
    return { start, end: at, days: Math.max(1, dayDiff(start, at)) };
  }
  const sameMonthLastYear = `${Number(at.slice(0, 4)) - 1}-${at.slice(5, 7)}-01`;
  if (key === 'last_year') return monthRange(sameMonthLastYear, 1);
  if (key === 'last_year_m_plus_1') return monthRange(shiftMonth(sameMonthLastYear, 1), 1);
  if (key === 'last_year_m_plus_2') return monthRange(shiftMonth(sameMonthLastYear, 2), 1);
  if (key === 'last_year_quarter') return monthRange(sameMonthLastYear, 3);
  return { start: addDays(at, -30), end: at, days: 30 };
}

/** Daily demand in stock units for `op`: stored value when custom, else measured net demand / days * factor%. */
export function computeDailyDemand(db, op, at = today()) {
  const key = effectiveBasedOn(op.min_max_based_on);
  if (key === 'custom') return Number(op.daily_demand) || 0;

  const { start, end, days } = demandPeriodRange(key, at);
  const companyId = op.company_id ?? 1;
  const childIds = childLocationIds(db, op.location_id);
  const wh = op.warehouse_id ? read(db, 'stock.warehouse', op.warehouse_id) : null;
  const mainWh = mainWarehouse(db, companyId);
  const isWhStockLoc = Boolean(wh && wh.lot_stock_id === op.location_id);
  const prod = read(db, 'product', op.product_id);

  const matchesPicking = (p, locField) => {
    const loc = p[locField];
    // A rule on the warehouse stock also counts deliveries shipped from (and returns received at) its other areas.
    if (loc) return childIds.has(loc) || (isWhStockLoc && locationWarehouseId(db, read(db, 'stock.location', loc)) === wh.id);
    if (!isWhStockLoc) return false;
    const pWh = p.warehouse_id ?? mainWh?.id ?? null;
    return !op.warehouse_id || !pWh || pWh === op.warehouse_id;
  };

  let outgoing = 0;
  let customerReturns = 0;
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== companyId || !['done', 'ready', 'waiting'].includes(p.state)) continue;
    const isDelivery = p.picking_type === 'outgoing' && !p.return_of && matchesPicking(p, 'location_id');
    const isCustomerReturn = p.picking_type === 'incoming' && Boolean(p.return_of) && matchesPicking(p, 'location_dest_id');
    if (!isDelivery && !isCustomerReturn) continue;

    for (const m of p.move_ids ?? []) {
      if (m.product_id !== op.product_id) continue;
      const moveDate = dayOf(m.date || (p.state === 'done' ? p.date_done || p.scheduled_date : p.scheduled_date || p.date_done));
      if (!moveDate || moveDate < start || moveDate > end) continue;
      const raw = p.state === 'done' ? Number(m.quantity ?? m.qty) || 0 : Number(m.qty) || 0;
      const stockQty = lineToStockQty(db, { ...m, qty: raw }, prod);
      if (isDelivery) outgoing += stockQty;
      else customerReturns += stockQty;
    }
  }

  let moConsumed = 0;
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== companyId || !['done', 'confirmed', 'progress'].includes(mo.state)) continue;
    const moWhOk = (!isWhStockLoc && op.warehouse_id)
      ? false
      : (mo.warehouse_id ? (!op.warehouse_id || mo.warehouse_id === op.warehouse_id) : (!op.warehouse_id || !mainWh || op.warehouse_id === mainWh.id));
    if (!moWhOk) continue;
    const moDate = dayOf(mo.state === 'done' ? (mo.date_finished || mo.date_start) : (mo.date_start || mo.date_deadline));
    if (!moDate || moDate < start || moDate > end) continue;

    let rawMoves = mo.move_raw;
    if (!rawMoves?.length && mo.bom_id) {
      const bom = read(db, 'mrp.bom', mo.bom_id);
      const factor = bom ? (Number(mo.product_qty) || 1) / (Number(bom.product_qty) || 1) : 1;
      rawMoves = (bom?.components ?? []).map((c) => ({
        product_id: c.product_id,
        to_consume: lineToStockQty(db, { ...c, qty: (Number(c.qty) || 0) * factor }, read(db, 'product', c.product_id)),
      }));
    }
    for (const r of rawMoves ?? []) {
      if (r.product_id !== op.product_id) continue;
      const qty = mo.state === 'done' ? Number(r.consumed ?? r.to_consume) || 0 : Number(r.to_consume) || 0;
      moConsumed += qty;
    }
  }

  const net = Math.max(0, outgoing + moConsumed - customerReturns);
  const factor = effectiveDemandFactor(op.min_max_based_on_factor);
  return Math.round(((net / days) * (factor / 100)) * 1e6) / 1e6;
}

/** Action "Compute Min/Max from Demand": writes min = demand * lead_days, max = min + demand * 30, rounded up to Multiple. */
export function computeMinMaxFromDemand(db, ids, at = today()) {
  let next = db;
  for (const id of ids) {
    const op = read(next, 'stock.warehouse.orderpoint', id);
    if (!op) continue;
    const prod = read(next, 'product', op.product_id);
    const daily = computeDailyDemand(next, op, at);
    const leadDays = computeLeadDays(next, op, at);
    const route = prod ? orderpointRoute(op, prod) : op.route_id;
    const chosen = route === 'manufacture' ? null : effectiveSupplierForRule(next, op, prod, Math.max(daily * leadDays, 0), at).seller;
    const multipleUnit = op.replenishment_uom_id ?? (route !== 'manufacture' && chosen ? supplierUomId(next, prod, chosen) : null);
    const minRaw = Math.max(0, daily * leadDays);
    const minQty = minRaw > 0 ? roundUpToMultiple(next, prod, minRaw, multipleUnit) : 0;
    const maxRaw = minQty + Math.max(0, daily * 30);
    const maxQty = maxRaw > 0 ? roundUpToMultiple(next, prod, maxRaw, multipleUnit) : 0;
    next = write(next, 'stock.warehouse.orderpoint', id, {
      product_min_qty: minQty,
      product_max_qty: Math.max(maxQty, minQty),
    });
  }
  return next;
}
