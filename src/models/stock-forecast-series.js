// The forecast chart: what a product's stock was on each past day and will be on each coming one.
import { getActiveCompany, read } from '../orm.js';
import { addUtcDays, dayOf, shiftMonth, today } from './common.js';
import { boundarySign, collectForecastFlows, forecastScope } from './stock-forecast-flows.js';
import { productQuantities } from './stock-forecast-report.js';

const MONTHS_AROUND = 3;
const clean = (n) => Number(n.toPrecision(12)) || 0;
const doneQty = (l) => (l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0);
const add = (map, day, qty) => { if (qty) map.set(day, (map.get(day) ?? 0) + qty); };

/**
 * What entered or left the scope per day. Transfers say where; stock moved without one (production, unbuild, point of
 * sale) left a valuation layer, in the main stock unless it names a place. Opening layers only value what was there.
 */
function doneMoves(db, productId, company, scope) {
  const byDay = new Map();
  const own = (r) => (r.company_id ?? 1) === company;
  for (const p of db.records['stock.picking'] ?? []) {
    if (p.state !== 'done' || !own(p)) continue;
    for (const m of p.move_ids ?? []) {
      if (m.product_id === productId) add(byDay, dayOf(p.date_done || p.scheduled_date || today()), boundarySign(p, m, scope) * doneQty(m));
    }
  }
  for (const l of db.records['stock.valuation.layer'] ?? []) {
    if (l.product_id !== productId || l.picking_id || l.opening || !Number(l.quantity) || !own(l)) continue;
    if (l.location_id ? scope.places.has(l.location_id) : scope.holdsMain) add(byDay, dayOf(l.moved_on ?? l.date), Number(l.quantity));
  }
  return byDay;
}

/** What is planned per day; a move planned before the chart starts counts from its first day, one without a date from today. */
function plannedMoves(db, productId, company, scope, asOf, first) {
  const byDay = new Map();
  const { demands, supplies } = collectForecastFlows(db, productId, company, scope);
  for (const [moves, sign] of [[demands, -1], [supplies, 1]]) for (const m of moves) {
    const day = m.date ? dayOf(m.date) : asOf;
    add(byDay, day < first ? first : day, sign * m.qty);
  }
  return byDay;
}

/**
 * One { date, qty } per day, from three months before `asOf` to three months after, for the company or one warehouse.
 * `asOf` is the day the caller calls today; like the report's numbers, the stock on that day is the stock on hand now.
 */
export function forecastSeries(db, productId, { warehouseId = null, companyId, asOf = today() } = {}) {
  if (read(db, 'product', productId)?.type !== 'goods') return [];
  const company = companyId ?? getActiveCompany() ?? db.settings?.current_company_id ?? 1;
  const first = shiftMonth(asOf, -MONTHS_AROUND);
  const last = shiftMonth(asOf, MONTHS_AROUND);
  const scope = forecastScope(db, company, warehouseId);
  const done = doneMoves(db, productId, company, scope);
  const planned = plannedMoves(db, productId, company, scope, asOf, first);
  let stock = productQuantities(db, productId, { companyId: company, asOf, warehouseId }).onHand;
  for (const [day, qty] of done) if (day > first && day <= asOf) stock -= qty;
  let expected = 0;
  const series = [];
  for (let date = first; date <= last; date = addUtcDays(date, 1)) {
    if (date > first && date <= asOf) stock += done.get(date) ?? 0;
    expected += planned.get(date) ?? 0;
    series.push({ date, qty: clean(stock + expected) });
  }
  return series;
}
