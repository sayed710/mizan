import { read } from '../orm.js';
import { addDays, today } from './common.js';
import { appliedCounts, isCountAdjustment } from '../syncStockCounts.js';
import { consigned, lineOwner } from './consignment.js';

let applyingCountDepth = 0;

export const ANNUAL_MONTH_OPTIONS = [
  ['1', 'January'], ['2', 'February'], ['3', 'March'], ['4', 'April'],
  ['5', 'May'], ['6', 'June'], ['7', 'July'], ['8', 'August'],
  ['9', 'September'], ['10', 'October'], ['11', 'November'], ['12', 'December'],
];

/** Run `fn` while physical inventory count application is allowed to update location `last_inventory_date`. */
export function withInventoryCountApply(fn) {
  applyingCountDepth += 1;
  try { return fn(); } finally { applyingCountDepth -= 1; }
}

export const isApplyingInventoryCount = () => applyingCountDepth > 0;

const pad2 = (n) => String(n).padStart(2, '0');
export const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const formatYmd = (y, m, d) => `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;

/** Next annual inventory date for `company` strictly after `refDate`, clamping day to 1..lastDayOfMonth. */
export function annualInventoryDate(company, refDate = today()) {
  // A company saved before this setting existed uses the default the settings show; a cleared month means no annual date.
  const monthRaw = company && company.annual_inventory_month === undefined ? '12' : company?.annual_inventory_month;
  if (monthRaw == null || monthRaw === '') return null;
  const month = Number(monthRaw);
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  const rawDay = company?.annual_inventory_day == null || company.annual_inventory_day === '' ? 31 : Number(company.annual_inventory_day);
  if (!Number.isFinite(rawDay)) return null;
  const year = Number(refDate.slice(0, 4));
  let candidate = formatYmd(year, month, Math.max(1, Math.min(Math.trunc(rawDay), daysInMonth(year, month))));
  if (candidate <= refDate) {
    const nextYear = year + 1;
    candidate = formatYmd(nextYear, month, Math.max(1, Math.min(Math.trunc(rawDay), daysInMonth(nextYear, month))));
  }
  return candidate;
}

/** Next cyclic inventory date for an internal or transit location relative to `refDate`. */
export function locationNextInventoryDate(location, refDate = today()) {
  if (!location || !['internal', 'transit'].includes(location.usage)) return null;
  const freq = Number(location.cyclic_inventory_frequency) || 0;
  if (freq <= 0) return null;
  if (!location.last_inventory_date) return addDays(refDate, freq);
  const candidate = addDays(location.last_inventory_date, freq);
  return candidate <= refDate ? addDays(refDate, 1) : candidate;
}

/** Next count date for a quant in `locationId`: earlier of company annual date and location cyclic date. */
export function nextQuantInventoryDate(db, locationId, companyId = null, refDate = today()) {
  const loc = read(db, 'stock.location', locationId);
  if (!loc || !['internal', 'transit'].includes(loc.usage)) return null;
  const cid = companyId ?? loc.company_id ?? db?.settings?.current_company_id ?? 1;
  const company = (db?.records?.['res.company'] ?? []).find((c) => c.id === cid) ?? null;
  const dates = [annualInventoryDate(company, refDate), locationNextInventoryDate(loc, refDate)].filter(Boolean).sort();
  return dates[0] ?? null;
}

/**
 * Whether the stock line `after` proves a count without difference applied on the date `loc` now carries. Applying a count
 * writes the line's last count date; a count with a difference is proved by its stock move instead.
 */
function zeroCountStamps(before, after, loc) {
  if (!before || after.inventory_quantity_set || !loc?.last_inventory_date) return false;
  const same = (a, b) => Math.abs(Number(a) - Number(b)) <= 1e-8;
  return after.last_count_date === loc.last_inventory_date && before.last_count_date !== after.last_count_date && same(after.quantity, before.quantity)
    && (!before.inventory_quantity_set || same(before.inventory_quantity, before.quantity) || (before.inventory_count_diff != null && same(before.inventory_count_diff, 0)));
}

/** Map locationId -> the count date it may be stamped with, for the counts applied in a synced diff. */
export function countedLocationsInDiff(original, staged, changed) {
  const out = new Map();
  const layers = changed.filter(([m]) => m === 'stock.valuation.layer').map(([, l]) => l);
  for (const { count, inbound } of appliedCounts(original, staged, changed, layers)) {
    const locId = inbound ? count.location_dest_id : count.location_id;
    if (locId) out.set(locId, count.date_done);
  }
  // A count of goods owned by another partner books no valuation layer (applyInventory); syncConsignment.js checks its quant.
  for (const [model, rec] of changed) {
    if (model !== 'stock.picking' || rec.state !== 'done' || read(original, 'stock.picking', rec.id) || !isCountAdjustment(staged, rec)) continue;
    if (!(rec.move_ids ?? []).length || !(rec.move_ids ?? []).every((line) => consigned(staged, lineOwner(rec, line), rec.company_id ?? 1))) continue;
    const inbound = read(staged, 'stock.location', rec.location_id)?.usage === 'inventory';
    const locId = inbound ? rec.location_dest_id : rec.location_id;
    if (locId && !out.has(locId)) out.set(locId, rec.date_done);
  }
  for (const [model, rec] of changed) {
    if (model !== 'stock.quant' || !rec.location_id) continue;
    const loc = read(staged, 'stock.location', rec.location_id);
    if (!out.has(rec.location_id) && zeroCountStamps(read(original, 'stock.quant', rec.id), rec, loc)) out.set(rec.location_id, loc.last_inventory_date);
  }
  return out;
}

/** Allow stock.location writes from users without general location access when only last_inventory_date reflects an applied count. */
export function locationStampedByCount(d, original, allowed, storedRecord) {
  if (!allowed.has('stock.quant') || d.deletes?.['stock.location']?.length) return false;
  const locUpserts = d.upserts?.['stock.location'] ?? [];
  if (!locUpserts.length) return false;
  const pickings = d.upserts?.['stock.picking'] ?? [];
  const quants = d.upserts?.['stock.quant'] ?? [];
  const isLoss = (id) => (d.upserts?.['stock.location']?.find((l) => l.id === id) ?? storedRecord('stock.location', id))?.usage === 'inventory';
  return locUpserts.every((loc) => {
    const before = storedRecord('stock.location', loc?.id);
    if (!before) return false;
    const beforeRest = { ...before, last_inventory_date: null };
    const afterRest = { ...loc, last_inventory_date: null };
    if (JSON.stringify(beforeRest) !== JSON.stringify(afterRest)) return false;
    const hasCountMove = pickings.some((p) => p?.state === 'done' && !storedRecord('stock.picking', p.id) && p.origin === 'Physical Inventory'
      && (isLoss(p.location_id) ? p.location_dest_id : p.location_id) === loc.id && (!loc.last_inventory_date || loc.last_inventory_date === p.date_done));
    const hasZeroClear = quants.some((q) => q?.location_id === loc.id && zeroCountStamps(storedRecord('stock.quant', q.id), q, loc));
    return hasCountMove || hasZeroClear;
  });
}
