// Reordering rule demand period calculation (daily_demand) and Compute Min/Max from Demand.
import { read, write } from '../orm.js';
import { addDays, shiftMonth, today } from './common.js';
import { supplierUomId } from './routes.js';
import { lineToStockQty } from './uom.js';
import { fromCustomer, reversesFlow, toCustomer } from './return-chain.js';
import {
  componentMoves,
  computeLeadDays,
  effectiveSupplierForRule,
  orderpointRoute,
  planDay,
  roundUpToMultiple,
} from './orderpoint-forecast.js';
import { effectiveResupplyRoute } from './orderpoint-resupply.js';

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

const demandFactor = (raw) => (raw == null || raw === '' || !Number.isFinite(Number(raw)) ? 100 : Number(raw));

const dayDiff = (fromIso, toIso) => Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);

/**
 * The measured period and the days its demand is divided by. As in Odoo, the day the period starts from counts as well
 * as its last day, so a period holds one day more than its length.
 */
export function demandPeriodRange(basedOn, at = today()) {
  const key = effectiveBasedOn(basedOn);
  const period = (start, end) => ({ start, end, days: dayDiff(start, end) });
  if (key === 'one_week') return period(addDays(at, -7), at);
  if (key === 'three_months') return period(shiftMonth(at, -3), at);
  if (key === 'one_year') return period(shiftMonth(at, -12), at);
  const sameMonthLastYear = `${Number(at.slice(0, 4)) - 1}-${at.slice(5, 7)}-01`;
  const months = (from, count) => period(shiftMonth(sameMonthLastYear, from), shiftMonth(sameMonthLastYear, from + count));
  if (key === 'last_year') return months(0, 1);
  if (key === 'last_year_m_plus_1') return months(1, 1);
  if (key === 'last_year_m_plus_2') return months(2, 1);
  if (key === 'last_year_quarter') return months(0, 3);
  return period(addDays(at, -30), at);
}

/**
 * Daily demand in stock units for `op`: the typed value when custom, else what the whole company shipped to customers and
 * used in production, less customer returns, per day of the period, times the factor. Like Odoo, not limited to the rule's warehouse.
 */
export function computeDailyDemand(db, op, at = today()) {
  const key = effectiveBasedOn(op.min_max_based_on);
  if (key === 'custom') return Number(op.daily_demand) || 0;

  const { start, end, days } = demandPeriodRange(key, at);
  const companyId = op.company_id ?? 1;
  const prod = read(db, 'product', op.product_id);
  const inPeriod = (date) => Boolean(date) && date >= start && date <= end;

  let net = 0;
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== companyId || !['done', 'ready', 'waiting'].includes(p.state)) continue;
    // A return of a customer return is demand again; a return of a vendor return is a receipt, not a customer return.
    const isDelivery = toCustomer(db, p) || (p.picking_type === 'dropship' && !reversesFlow(db, p));
    const isCustomerReturn = fromCustomer(db, p) || (p.picking_type === 'dropship' && reversesFlow(db, p));
    if (!isDelivery && !isCustomerReturn) continue;

    for (const m of p.move_ids ?? []) {
      if (m.product_id !== op.product_id) continue;
      if (!inPeriod(planDay(m.date || (p.state === 'done' ? p.date_done || p.scheduled_date : p.scheduled_date || p.date_done)))) continue;
      const raw = p.state === 'done' ? Number(m.quantity ?? m.qty) || 0 : Number(m.qty) || 0;
      net += (isDelivery ? 1 : -1) * lineToStockQty(db, { ...m, qty: raw }, prod);
    }
  }

  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== companyId || !['done', 'confirmed', 'progress'].includes(mo.state)) continue;
    if (!inPeriod(planDay(mo.state === 'done' ? (mo.date_finished || mo.date_start) : (mo.date_start || mo.date_deadline)))) continue;
    for (const r of componentMoves(db, mo)) {
      if (r.product_id !== op.product_id) continue;
      net += mo.state === 'done' ? Number(r.consumed ?? r.to_consume) || 0 : Number(r.to_consume) || 0;
    }
  }

  return Math.round((net / days) * (demandFactor(op.min_max_based_on_factor) / 100) * 1e6) / 1e6;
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
    const route = prod ? orderpointRoute(db, op, prod) : op.route_id;
    const noVendor = route === 'manufacture' || op.route_id === 'resupply' || Boolean(effectiveResupplyRoute(next, op, prod));
    const chosen = noVendor ? null : effectiveSupplierForRule(next, op, prod, Math.max(daily * leadDays, 0), at).seller;
    const multipleUnit = op.replenishment_uom_id ?? (!noVendor && chosen ? supplierUomId(next, prod, chosen) : null);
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
