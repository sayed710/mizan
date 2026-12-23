// Located stock is maintained by the same quantity path as valuation; counts never write on-hand directly.
import { annualInventoryDate, locationNextInventoryDate, nextQuantInventoryDate, withInventoryCountApply } from './inventory-schedule.js';
import { inventoryFeature } from './inventory-features.js';
import { create, getActiveCompany, read, search, setActiveCompany, write } from '../orm.js';
export { annualInventoryDate, locationNextInventoryDate, nextQuantInventoryDate };
import { dayOf, today } from './common.js';
import { applyCount, startCount, valuationModels } from './valuation.js';
import { applyLots, checkTrackedLine } from './logistics.js';
import { closedYearLock, lockDateFor } from './finance.js';
import { uomForLegacy } from './uom.js';
import { arrivalOrder, childLocationIds, removalOrder } from './location-strategy.js';
import { quantReservationMap, reserveArrivals } from './picking.js';
import { freeTakenReservations } from './free-reservation.js';
import { defaultStockLocationId, inventoryAdjustmentLocation, locationWarehouseId } from './stock-location.js';
import { isPeriodicValuation } from './productconfig-helpers.js';
import { lineDestination } from './putaway.js';
import { quantContainerGuard } from './package-tree.js';
import { CONSIGNMENT_OFF, consigned, consignmentOn, lineOwner, ownerError, sameOwner } from './consignment.js';

const companyOf = (db) => getActiveCompany() ?? db.settings?.current_company_id ?? 1;
const records = (db, model) => db.records[model] ?? [];
const companyRows = (db, model, company) => records(db, model).filter((r) => (r.company_id ?? 1) === company);

/** The earliest of ISO datetimes (Odoo takes min() of the incoming dates). */
const oldestDate = (dates) => dates.reduce((min, d) => (min == null || Date.parse(d) < Date.parse(min) ? d : min), null);
/** When a done transfer's goods came in, as a datetime (a date alone is taken at the start of that local day); null if not recorded. */
const doneDate = (picking) => {
  const d = picking.date_done;
  if (!d) return null;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T00:00`) : new Date(d);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
};

function defaultLocation(db, company) {
  const id = defaultStockLocationId(db, company, { requireExisting: true });
  if (id) return { db, id };
  return create(db, 'stock.location', { name: 'Stock', usage: 'internal', company_id: company });
}

/**
 * Add `delta` to the quant of a product, place, lot, package and owner. Goods coming in date it as Odoo's _update_available_quantity:
 * the oldest of what is there and what comes (`arrival` and `arrivalDate`, for goods moved from another place), else a new
 * arrival. `arrival_order` keeps removal strategies the same on every replay; `in_date` is the Incoming Date users see.
 * `arrivalDate`: undefined for goods new to the company (dated now, as Odoo); a datetime for goods that came in then; null
 * for goods whose arrival is unknown (stock saved before the Incoming Date). Unknown stock is older than any dated arrival,
 * so a quant holding any of it stays undated rather than taking today's date.
 */
function change(db, product_id, location_id, lot_id, company_id, delta, package_id = null, arrival = null, arrivalDate = undefined, owner_id = null) {
  const pkgId = package_id || null;
  const q = companyRows(db, 'stock.quant', company_id).find((r) => r.product_id === product_id && r.location_id === location_id && (r.lot_id || null) === (lot_id || null) && (r.package_id || null) === pkgId && sameOwner(r.owner_id, owner_id));
  const stocked = q && q.quantity > EPS;
  const known = [...(stocked ? [arrivalOrder(q)] : []), ...(arrival != null ? [arrival] : [])];
  const dates = [...(stocked ? [q.in_date || null] : []), ...(arrivalDate !== undefined ? [arrivalDate || null] : [])];
  const dated = delta > 0 ? { arrival_order: known.length ? Math.min(...known)
    : records(db, 'stock.quant').reduce((last, r) => (r.product_id === product_id ? Math.max(last, arrivalOrder(r)) : last), 0) + 1,
  in_date: dates.includes(null) ? null : oldestDate(dates) ?? new Date().toISOString() } : {};
  return q ? write(db, 'stock.quant', q.id, { quantity: q.quantity + delta, ...dated })
    : create(db, 'stock.quant', { product_id, location_id, lot_id: lot_id || null, package_id: pkgId, ...(owner_id ? { owner_id } : {}), company_id, quantity: delta, ...dated }).db;
}

/** One-time upgrade: preserve located done-move history and allocate unlocated legacy opening stock. */
export function ensureQuants(db, productIds) {
  let next = db;
  for (const p of records(db, 'product').filter((p) => p.type === 'goods' && (!productIds || productIds.includes(p.id)))) {
    if (records(next, 'stock.quant').some((q) => q.product_id === p.id)) continue;
    const done = records(next, 'stock.picking').filter((r) => r.state === 'done');
    for (const picking of done) for (const line of (picking.move_ids ?? []).filter((l) => l.product_id === p.id)) {
      const company = picking.company_id ?? 1;
      const lot = companyRows(next, 'stock.lot', company).find((l) => l.product_id === p.id && l.name === line.lot_name);
      // Replayed history keeps its dates: goods from outside came in when the transfer was done, goods moved inside keep
      // the date of the stock they were taken from; a transfer without a done date leaves them undated.
      let arrivalDate = doneDate(picking);
      for (const [loc, sign] of [[line.location_id ?? picking.location_id, -1], [lineDestination(picking, line), 1]]) {
        if (!['internal', 'transit'].includes(read(next, 'stock.location', loc)?.usage)) continue;
        const before = next;
        next = change(next, p.id, loc, lot?.id, company, sign * Number(line.qty), (sign < 0 ? line.package_id : line.result_package_id) || null, null, sign > 0 ? arrivalDate : undefined);
        if (sign < 0) {
          const taken = takenArrival(before, next, p.id).arrival_in_date;
          if (taken !== undefined) arrivalDate = taken;
        }
      }
    }
    const located = records(next, 'stock.quant').filter((q) => q.product_id === p.id).reduce((s, q) => s + q.quantity, 0);
    let residual = Number(p.qty_available || 0) - located;
    // Legacy lot balances may predate located moves. Preserve their identities without inventing more stock.
    if (p.tracking && p.tracking !== 'none') for (const lot of records(next, 'stock.lot').filter((l) => l.product_id === p.id)) {
      const assigned = records(next, 'stock.quant').filter((q) => q.product_id === p.id && q.lot_id === lot.id).reduce((s, q) => s + q.quantity, 0);
      const missing = Math.min(Math.max(0, residual), Math.max(0, Number(lot.qty || 0) - assigned));
      if (!missing) continue;
      const loc = defaultLocation(next, lot.company_id ?? 1);
      // Opening balances saved before quants have no known arrival: they stay undated.
      next = change(loc.db, p.id, loc.id, lot.id, lot.company_id ?? 1, missing, null, null, null);
      residual -= missing;
    }
    if (residual || !records(next, 'stock.quant').some((q) => q.product_id === p.id)) {
      const company = p.company_id || 1;
      const loc = defaultLocation(next, company);
      next = change(loc.db, p.id, loc.id, null, company, residual, null, null, null);
    }
  }
  return next;
}

/**
 * Quantity primitive for valuation, manufacturing, rentals and legacy callers. Goods leave the location itself first, then
 * the shelves below it. What they cannot cover leaves the location itself, whose quant goes negative (Odoo's
 * `stock.quant._update_available_quantity` has no floor). A serial number cannot go below -1 in a location
 * (`check_quantity`).
 * A line's `owner_id` names whose stock moves; without one only stock without an owner moves (Odoo gathers the quants of
 * a done move line strictly on its owner).
 */
export function moveQuantStock(db, lines, sign) {
  let next = ensureQuants(db, lines.map((l) => l.product_id));
  for (const l of lines) {
    const p = read(next, 'product', l.product_id);
    if (!p || p.type !== 'goods') continue;
    const company = l.company_id ?? companyOf(next);
    const loc = l.location_id ? { db: next, id: l.location_id } : defaultLocation(next, company);
    const location = read(loc.db, 'stock.location', loc.id);
    const validUsage = location?.usage === 'internal' || (Boolean(l.location_id) && location?.usage === 'transit');
    if (!validUsage || (location.company_id ?? 1) !== company) throw new Error('Select an internal location in the same company');
    next = loc.db;
    const lot = l.lot_id || (['lot', 'serial'].includes(p.tracking) && l.lot_name ? companyRows(next, 'stock.lot', company).find((r) => r.product_id === p.id && r.name === l.lot_name)?.id : null);
    const selectedLot = lot && read(next, 'stock.lot', lot);
    if (['lot', 'serial'].includes(p.tracking) && l.lot_name && !lot) throw new Error(`Lot ${l.lot_name} is not in stock for this company`);
    if (lot && (!selectedLot || selectedLot.product_id !== p.id || (selectedLot.company_id ?? 1) !== company || (l.lot_name && selectedLot.name !== l.lot_name))) throw new Error('Select a lot for this product and company');
    const pkgId = l.package_id || null;
    if (pkgId) {
      const pkg = read(next, 'stock.quant.package', pkgId);
      if (!pkg) throw new Error('The package does not exist');
      if ((pkg.company_id ?? 1) !== company) throw new Error('Package must belong to the same company');
    }
    const delta = sign * Number(l.qty || 0);
    const owner = l.owner_id || null;
    const places = delta < 0
      ? new Set([...childLocationIds(next, loc.id)].filter((id) => id === loc.id || read(next, 'stock.location', id)?.usage !== 'transit'))
      : new Set([loc.id]);
    if (delta >= 0 || pkgId) {
      const q = companyRows(next, 'stock.quant', company).find((r) => r.product_id === p.id && places.has(r.location_id) && (r.lot_id || null) === (lot || null) && (r.package_id || null) === pkgId && sameOwner(r.owner_id, owner));
      // `arrival_in_date` dates goods moved from elsewhere in stock (null: their arrival is unknown); without it they are new.
      next = change(next, p.id, q?.location_id ?? loc.id, lot, company, delta, pkgId, l.arrival_order ?? null, l.arrival_in_date, owner);
    } else {
      const candidates = companyRows(next, 'stock.quant', company).filter((r) => r.product_id === p.id && places.has(r.location_id) && (r.lot_id || null) === (lot || null) && sameOwner(r.owner_id, owner) && (Number(r.quantity) || 0) > EPS);
      const need = -delta;
      const loose = candidates.filter((r) => !r.package_id).sort((a, b) => a.id - b.id);
      const packaged = removalOrder(next, p.id, loc.id, candidates.filter((r) => r.package_id));
      let left = need;
      const nearest = [...loose, ...packaged].sort((a, b) => Number(a.location_id !== loc.id) - Number(b.location_id !== loc.id));
      for (const cand of nearest) {
        const take = Math.min(left, Number(cand.quantity) || 0);
        if (take <= EPS) continue;
        next = change(next, p.id, cand.location_id, lot, company, -take, cand.package_id || null, null, undefined, owner);
        left -= take;
        if (left <= EPS) break;
      }
      if (left > EPS) next = change(next, p.id, loc.id, lot, company, -left, null, null, undefined, owner);
    }
    if (lot && p.tracking === 'serial' && delta < 0 && serialShortBeyondOne(next, p.id, lot, company)) {
      throw new Error(`Serial ${read(next, 'stock.lot', lot)?.name ?? ''} is already out of stock`);
    }
    const total = records(next, 'stock.quant').filter((q) => q.product_id === p.id).reduce((s, q) => s + q.quantity, 0);
    next = write(next, 'product', p.id, { qty_available: total });
  }
  return next;
}

/**
 * Whether a serial number is short by more than its one unit in some location: Odoo's `stock.quant.check_quantity`
 * sums the serial's quants per location, whatever package holds them.
 */
function serialShortBeyondOne(db, productId, lotId, company) {
  const perPlace = new Map();
  for (const q of companyRows(db, 'stock.quant', company)) {
    if (q.product_id !== productId || q.lot_id !== lotId) continue;
    perPlace.set(q.location_id, (perPlace.get(q.location_id) ?? 0) + (Number(q.quantity) || 0));
  }
  return [...perPlace.values()].some((qty) => qty < -1 - EPS);
}

/**
 * The oldest arrival (order and Incoming Date) among the goods that left between two states of a product's quants. The date
 * is null when any of them has no known date (stock saved before the Incoming Date), undefined when nothing left. Only
 * goods on hand count (Odoo `_update_available_quantity`): what a short transfer moves from an empty place is new there.
 */
function takenArrival(before, after, productId) {
  const taken = records(before, 'stock.quant')
    .filter((q) => q.product_id === productId && q.quantity > EPS && (read(after, 'stock.quant', q.id)?.quantity ?? 0) < q.quantity - EPS);
  return {
    arrival_order: taken.length ? Math.min(...taken.map(arrivalOrder)) : null,
    arrival_in_date: !taken.length ? undefined : taken.some((q) => !q.in_date) ? null : oldestDate(taken.map((q) => q.in_date)),
  };
}

/** Internal transfers have no boundary valuation or lot-total change. */
export function transferQuants(db, picking) {
  let next = db;
  const moves = [];
  for (const line of picking.move_ids ?? []) {
    const product = read(next, 'product', line.product_id);
    checkTrackedLine(product, line);
    const before = ensureQuants(next, [line.product_id]);
    next = moveQuantStock(before, [{ ...line, owner_id: lineOwner(picking, line), package_id: line.package_id || null, location_id: line.location_id ?? picking.location_id, company_id: picking.company_id }], -1);
    moves.push({ ...line, owner_id: lineOwner(picking, line), ...takenArrival(before, next, line.product_id) });
  }
  for (const line of moves) {
    next = moveQuantStock(next, [{ ...line, package_id: line.result_package_id || null, location_id: lineDestination(picking, line), company_id: picking.company_id }], 1);
  }
  return next;
}

function selectedRows(db, ids) {
  const visible = search(db, 'stock.quant').filter((q) => q.company_id === companyOf(db));
  if (ids?.length && ids.some((id) => !visible.some((q) => q.id === id))) throw new Error('Quant is not accessible in this company');
  return ids?.length ? visible.filter((q) => ids.includes(q.id)) : visible;
}
/** Odoo action_clear_inventory_quantity: forget the count and who was asked to make it. */
export function clearInventory(db, ids) {
  return selectedRows(db, ids).reduce((next, q) => write(next, 'stock.quant', q.id, { inventory_quantity: null, inventory_quantity_set: false, inventory_revision: null, inventory_count_diff: null, accounting_date: null, user_id: null }), db);
}
function validDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
}
export function requestCount(db, ids, { date = today(), user_id = null } = {}) {
  if (!validDate(date)) throw new Error('Enter a valid count date');
  if (user_id && !companyRows(db, 'hr.employee', companyOf(db)).some((u) => u.id === user_id)) throw new Error('Select an existing counter');
  return selectedRows(db, ids).reduce((next, q) => write(next, 'stock.quant', q.id, { inventory_date: date, user_id }), db);
}

const EPS = 1e-8;
/** Odoo stock.inventory.adjustment.name default reason. */
export const INVENTORY_REASON = 'Physical Inventory';
/** Odoo stock.move reference of an inventory move applied without a reason. */
export const QUANTITY_UPDATED = 'Product Quantity Updated';
export const INVENTORY_CONFLICT = 'Stock changed since this count was recorded; keep the counted quantity or the difference';
const CONFLICT_HELP = 'Due to some stock moves done between your initial update of the quantity and now, the difference of quantity is not consistent anymore.';
export const CONFLICT_OPTIONS = [['counted', 'Keep Counted Quantity'], ['difference', 'Keep Difference']];

/**
 * Odoo is_outdated: the on-hand quantity is no longer the one the count was compared with. The difference stored
 * when the count was entered says which quantity that was, so Keep Difference can restore it.
 */
export function isOutdated(q) {
  if (!q?.inventory_quantity_set) return false;
  // Mizan also counts movements that offset each other (the revision), which Odoo's quantity comparison misses.
  if (q.inventory_revision == null || q.inventory_revision !== (q.stock_revision ?? 0)) return true;
  return q.inventory_count_diff != null && Math.abs(Number(q.inventory_quantity) - Number(q.inventory_count_diff) - Number(q.quantity)) > EPS;
}

/** Odoo action_set_inventory_quantity: counted = on hand, for the rows that have no count yet. */
export function setInventoryQuantity(db, ids) {
  return selectedRows(db, ids).filter((q) => !q.inventory_quantity_set)
    .reduce((next, q) => write(next, 'stock.quant', q.id, { inventory_quantity: read(next, 'stock.quant', q.id).quantity }), db);
}

/** Odoo stock.inventory.conflict: keep the counted quantity (the difference follows) or keep the difference (the count follows). */
function resolveConflicts(db, rows, conflict) {
  let next = db;
  for (const row of rows) {
    const q = read(next, 'stock.quant', row.id);
    if (!isOutdated(q)) continue;
    if (conflict === 'counted') continue;
    if (q.inventory_count_diff == null) throw new Error('Stock changed since this count was recorded; count it again');
    const resolved = q.quantity + Number(q.inventory_count_diff);
    if (resolved !== q.inventory_quantity) next = write(next, 'stock.quant', q.id, { inventory_quantity: resolved });
  }
  return next;
}

/** Counted quants of the active company that Apply All takes (Odoo: every quant in the Physical Inventory list). */
export const countedQuantIds = (db) => selectedRows(db).filter((q) => q.inventory_quantity_set).map((q) => q.id);

/**
 * Apply counts through one located, valued adjustment per quant (Odoo _apply_inventory). `name` is the reason
 * (stock.inventory.adjustment.name); `accounting_date` dates the valuation and its journal entry (stock_account's
 * force_period_date), and a quant's own accounting date wins over it. A count whose stock moved since it was
 * entered needs `conflict`: 'counted' or 'difference' (stock.inventory.conflict).
 */
export function applyInventory(db, ids, { date = today(), name, accounting_date = null, conflict, sheetId = null } = {}) {
  if (!validDate(date)) throw new Error('Enter a valid count date');
  if (accounting_date && !validDate(accounting_date)) throw new Error('Enter a valid accounting date');
  if (conflict && !CONFLICT_OPTIONS.some(([key]) => key === conflict)) throw new Error('Choose to keep the counted quantity or the difference');
  const comp = (db.records['res.company'] ?? []).find((c) => c.id === companyOf(db)) ?? {};
  const lock = [lockDateFor(comp), closedYearLock(db, companyOf(db))].sort().at(-1);
  const rows = selectedRows(db, ids).filter((q) => q.inventory_quantity_set);
  const accountedOn = (q) => (isPeriodicValuation(db, read(db, 'product', q.product_id), q.company_id) ? null : (q.accounting_date || accounting_date || null));
  if (rows.some((q) => (accountedOn(q) || date) <= lock)) throw new Error('The accounting period is locked');
  if (!conflict && rows.some(isOutdated)) throw new Error(INVENTORY_CONFLICT);
  const previousCompany = getActiveCompany();
  setActiveCompany(companyOf(db));
  try {
    return withInventoryCountApply(() => {
      let next = resolveConflicts(db, rows, conflict);
      const updatedLocs = new Set();
      const found = [];
      for (const row of rows) {
        const q = read(next, 'stock.quant', row.id);
        const difference = q.inventory_quantity - q.quantity;
        const accounted = accountedOn(q);
        if (difference) {
          const reference = String(name ?? '').trim() || (accounted ? `${QUANTITY_UPDATED} [Accounted on ${accounted}]` : QUANTITY_UPDATED);
          let adjustment = inventoryAdjustmentLocation(next, q.company_id, read(next, 'product', q.product_id));
          if (!adjustment) {
            const loc = create(next, 'stock.location', { name: 'Inventory Adjustment', usage: 'inventory', company_id: q.company_id });
            next = loc.db;
            adjustment = read(next, 'stock.location', loc.id);
          }
          const lot = read(next, 'stock.lot', q.lot_id);
          const move = create(next, 'stock.picking', { picking_type: difference > 0 ? 'incoming' : 'outgoing', state: 'done', date_done: date,
            // syncStockValuation.js recognises a count's own transfer by this origin; the reason goes on the valuation.
            origin: 'Physical Inventory', company_id: q.company_id,
            location_id: difference > 0 ? adjustment.id : q.location_id, location_dest_id: difference > 0 ? q.location_id : adjustment.id,
            move_ids: [{ product_id: q.product_id, qty: Math.abs(difference), lot_name: lot?.name || '', ...(q.owner_id ? { owner_id: q.owner_id } : {}), ...(difference > 0 ? { result_package_id: q.package_id || null } : { package_id: q.package_id || null }) }] });
          next = applyLots(move.db, read(move.db, 'stock.picking', move.id), Math.sign(difference));
          if (consigned(next, q.owner_id, q.company_id)) {
            // Odoo: the inventory move of stock owned by another partner keeps its owner and is not valued (stock_account).
            next = moveQuantStock(next, [{ product_id: q.product_id, qty: Math.abs(difference), location_id: q.location_id, lot_id: q.lot_id || null, package_id: q.package_id || null, owner_id: q.owner_id, company_id: q.company_id }], Math.sign(difference));
          } else {
            // The valuation is dated on the accounting date; the count keeps its own sequence number once the reason is booked.
            const count = startCount(next, { productIds: [q.product_id], date: accounted || date });
            const p = read(count.db, 'product', q.product_id);
            const number = read(count.db, 'stock.inventory.count', count.id).name;
            next = write(count.db, 'stock.inventory.count', count.id, { name: reference, line_ids: [{ product_id: p.id, theoretical_qty: p.qty_available, counted_qty: p.qty_available + difference }] });
            next = applyCount(next, count.id, { stockLine: { location_id: q.location_id, lot_id: q.lot_id, package_id: q.package_id || null, owner_id: q.owner_id || null, company_id: q.company_id }, pickingId: move.id, movedOn: date });
            next = write(next, 'stock.inventory.count', count.id, { name: number, ...(sheetId ? { sheet_id: sheetId } : {}) });
          }
        }
        if (q.location_id && !updatedLocs.has(q.location_id)) {
          const loc = read(next, 'stock.location', q.location_id);
          if (loc && ['internal', 'transit'].includes(loc.usage) && loc.last_inventory_date !== date) {
            next = write(next, 'stock.location', q.location_id, { last_inventory_date: date });
          }
          updatedLocs.add(q.location_id);
        }
        next = clearInventory(next, [q.id]);
        next = write(next, 'stock.quant', q.id, { last_count_date: date, inventory_date: nextQuantInventoryDate(next, q.location_id, q.company_id, date) });
        if (difference > 0) found.push(q);
      }
      // A count below what operations reserved takes the stock from under them: they give back what it no longer covers.
      next = freeTakenReservations(db, next, { company: companyOf(db) });
      return found.length ? reserveArrivals(next, companyOf(db), found) : next;
    });
  } finally { setActiveCompany(previousCompany); }
}

function untrackedStockQuant(db, productId, company) {
  const p = read(db, 'product', productId);
  if (!p || p.type !== 'goods') throw new Error('Select a stockable product');
  if (['lot', 'serial'].includes(p.tracking)) throw new Error('Count lots and serial numbers in Physical Inventory');
  const loc = defaultLocation(ensureQuants(db, [productId]), company);
  const q = companyRows(loc.db, 'stock.quant', company).find((r) => r.product_id === productId && r.location_id === loc.id && !r.lot_id && !r.package_id);
  if (q) return { db: loc.db, quant: q };
  const created = create(loc.db, 'stock.quant', { product_id: productId, location_id: loc.id, lot_id: null, package_id: null, company_id: company, quantity: 0 });
  return { db: created.db, quant: read(created.db, 'stock.quant', created.id) };
}

function quickCountResolution(db, productId, company) {
  const p = read(db, 'product', productId);
  if (!p || p.type !== 'goods') return { error: 'Select a stockable product' };
  if (['lot', 'serial'].includes(p.tracking)) return { error: 'Count lots and serial numbers in Physical Inventory' };
  const ensured = ensureQuants(db, [productId]);
  const quants = companyRows(ensured, 'stock.quant', company).filter((q) => q.product_id === productId);
  if (quants.some((q) => q.inventory_quantity_set)) return { error: 'This product already has a count to apply in Physical Inventory' };
  if (quants.some((q) => q.owner_id && Math.abs(q.quantity) > EPS)) return { error: 'Count this product per location in Physical Inventory' };
  const stocked = quants.filter((q) => Math.abs(q.quantity) > EPS);
  if (stocked.length > 1) return { error: 'Count this product per location in Physical Inventory' };
  if (stocked.length === 1) {
    if (stocked[0].lot_id) return { error: 'Count lots and serial numbers in Physical Inventory' };
    return { target: { db: ensured, quant: stocked[0] } };
  }
  return { target: untrackedStockQuant(ensured, productId, company) };
}

/**
 * Product Update Quantity: the counted quantity of the company's sole stocked untracked quant (or the
 * company's default stock location when there is no stock yet), applied through the quant (Odoo product
 * _inverse_qty_available). Returns null when stock is spread, tracked, or has a pending count, where Odoo
 * opens the Physical Inventory of the product instead.
 */
export function quantityUpdateQuant(db, productId) {
  return quickCountResolution(db, productId, companyOf(db)).target ?? null;
}
export function updateProductQuantity(db, productId, qty, { date = today() } = {}) {
  if (typeof qty !== 'number' || !Number.isFinite(qty) || qty < 0) throw new Error('Counted quantity must be a nonnegative number');
  const res = quickCountResolution(db, productId, companyOf(db));
  if (res.error) throw new Error(res.error);
  const counted = write(res.target.db, 'stock.quant', res.target.quant.id, { inventory_quantity: qty });
  return applyInventory(counted, [res.target.quant.id], { date });
}

/**
 * Inventory Counts (Mizan's count sheet): each counted difference goes to the product's only stocked quant, or to the
 * company's stock location when there is no stock, and is applied there, with the sheet's reference as the reason, so there is one counting flow.
 */
export function applyCountSheet(db, countId) {
  const count = read(db, 'stock.inventory.count', countId);
  if (!count || count.state !== 'in_progress') throw new Error('Only an inventory in progress can be applied');
  if (!count.line_ids.length || new Set(count.line_ids.map((l) => l.product_id)).size !== count.line_ids.length) throw new Error('Select distinct stockable products');
  const company = companyOf(db);
  let next = db;
  const ids = [];
  for (const l of count.line_ids) {
    if (typeof l.counted_qty !== 'number' || !Number.isFinite(l.counted_qty) || l.counted_qty < 0) throw new Error('Counted quantity must be a nonnegative number');
    const p = read(next, 'product', l.product_id);
    if (!p || p.type !== 'goods') throw new Error('Select a stockable product');
    if (p.qty_available !== l.theoretical_qty) throw new Error('Stock changed since this count started; start a fresh count');
    const difference = l.counted_qty - l.theoretical_qty;
    if (!difference) continue;
    const { target, error } = quickCountResolution(next, p.id, company);
    if (error) throw new Error(error);
    const counted = target.quant.quantity + difference;
    if (counted < -EPS) throw new Error('Count this product per location in Physical Inventory');
    next = write(target.db, 'stock.quant', target.quant.id, { inventory_quantity: Math.max(0, counted) });
    ids.push(target.quant.id);
  }
  if (ids.length) next = applyInventory(next, ids, { date: count.date || today(), name: count.name, sheetId: countId });
  return write(next, 'stock.inventory.count', countId, { state: 'done' });
}

const conflictFields = (db, rows) => {
  const conflicts = rows.filter(isOutdated);
  const line = (q) => `${read(db, 'product', q.product_id)?.name ?? ''} @ ${read(db, 'stock.location', q.location_id)?.name ?? ''}: on hand ${q.quantity}, counted ${q.inventory_quantity}, difference ${q.inventory_count_diff ?? ''}`;
  return conflicts.length ? [
    { name: 'conflict_warning', type: 'alerts', label: 'Conflict in Inventory Adjustment', default: [{ code: 'conflict', level: 'warning', message: CONFLICT_HELP }, ...conflicts.map((q) => ({ code: `quant-${q.id}`, level: 'warning', message: line(q) }))] },
    { name: 'conflict', type: 'selection', label: 'Conflicts', options: CONFLICT_OPTIONS, required: true, default: 'counted' },
  ] : [];
};
/** Odoo stock.inventory.adjustment.name (reason, counting date, stock_account accounting date) with the conflict choice. */
export function applyWizard(db, ids, { captureIds = false } = {}) {
  const rows = Array.isArray(ids) && !ids.length ? [] : selectedRows(db, ids).filter((q) => q.inventory_quantity_set);
  const perpetual = rows.some((q) => !isPeriodicValuation(db, read(db, 'product', q.product_id), q.company_id));
  return { title: 'Inventory Adjustment', confirmLabel: 'Update Quantities', fields: [
    ...conflictFields(db, rows),
    ...(captureIds ? [{ name: 'quant_ids', type: 'json', label: 'Selected Counts', default: rows.map((q) => q.id), invisible: () => true }] : []),
    { name: 'inventory_adjustment_name', type: 'char', label: 'Inventory Reason', default: INVENTORY_REASON },
    { name: 'counting_date', type: 'date', label: 'Counting Date', required: true, default: today(), help: 'Date at which the resulting moves will be dated.' },
    { name: 'accounting_date', type: 'date', label: 'Accounting Date', invisible: () => !perpetual, help: ACCOUNTING_DATE_HELP },
  ] };
}
const wizardOptions = (values) => (values && !Array.isArray(values) ? {
  date: values.counting_date || today(), name: values.inventory_adjustment_name ?? undefined,
  accounting_date: values.accounting_date || null, conflict: values.conflict || undefined,
} : {});
const ACCOUNTING_DATE_HELP = 'Date at which the accounting entries will be created in case of automated inventory valuation. If empty, the inventory date will be used.';
/** Odoo stock.inventory.warning: Set skips rows that already have a count; Clear discards every unapplied count. */
const setWarning = (db, ids) => selectedRows(db, ids).some((q) => q.inventory_quantity_set)
  ? { title: 'Quantities Already Set', confirmLabel: 'Continue', fields: [{ name: 'warning', type: 'alerts', label: 'Warning', default: [{ code: 'set', level: 'warning', message: 'Some selected lines already have quantities set, they will be ignored.' }] }] }
  : null;
const resetWarning = () => ({ title: 'Quantities To Reset', confirmLabel: 'Continue', fields: [{ name: 'warning', type: 'alerts', label: 'Warning', default: [{ code: 'reset', level: 'warning', message: 'This will discard all unapplied counts, do you want to proceed?' }] }] });

function reserved(db, q) {
  return quantReservationMap(db, q.product_id, q.company_id ?? 1).get(q.id) || 0;
}
/** Whether the user works with several warehouses (Odoo stock.group_stock_multi_warehouses). */
const multiWarehouse = (db) => records(db, 'stock.warehouse').filter((w) => w.active !== false).length > 1;
const relation = (relation, label, readonly = false) => ({ type: 'many2one', relation, label, readonly });
export const quantModels = {
  'stock.quant': {
    label: 'Physical Inventory', views: ['list'],
    fields: {
      name: { type: 'char', label: 'Product', compute: (q, db) => read(db, 'product', q.product_id)?.name || '' },
      product_id: { ...relation('product', 'Product'), required: true },
      location_id: { ...relation('stock.location', 'Location'), required: true },
      lot_id: {
        ...relation('stock.lot', 'Lot/Serial Number'),
        hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_production_lot') && !r?.lot_id,
        hideColumnWhen: (db, recs) => !inventoryFeature(db, 'group_stock_production_lot') && !(recs ?? []).some((r) => r?.lot_id),
      },
      package_id: {
        ...relation('stock.quant.package', 'Package'),
        hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_tracking_lot') && !r?.package_id,
        hideColumnWhen: (db, recs) => !inventoryFeature(db, 'group_stock_tracking_lot') && !(recs ?? []).some((r) => r?.package_id),
      },
      // Odoo stock.quant owner_id (Consignment): whose goods these are; stock owned by another partner is not valued.
      owner_id: {
        ...relation('res.partner', 'Owner'),
        hideWhen: (r, db) => !consignmentOn(db) && !r?.owner_id,
        hideColumnWhen: (db, recs) => !consignmentOn(db) && !(recs ?? []).some((r) => r?.owner_id),
        groupByWhen: (db) => consignmentOn(db),
      },
      quantity: { type: 'float', label: 'On Hand', readonly: true },
      reserved_quantity: { type: 'float', label: 'Reserved Quantity', readonly: true, compute: (q, db) => reserved(db, q) },
      available_quantity: { type: 'float', label: 'Available Quantity', compute: (q, db) => q.quantity - reserved(db, q) },
      uom_id: { ...relation('uom.uom', 'Unit of Measure', true), compute: (q, db) => {
        const p = read(db, 'product', q.product_id);
        return p?.uom_id ?? uomForLegacy(db, p?.uom || 'unit')?.id;
      } },
      company_id: relation('res.company', 'Company', true),
      tracking: { type: 'selection', label: 'Tracking', options: [['none', 'No Tracking'], ['lot', 'By Lots'], ['serial', 'By Unique Serial Number']], compute: (q, db) => read(db, 'product', q.product_id)?.tracking || 'none' },
      inventory_quantity: { type: 'float', label: 'Counted Quantity' },
      // Odoo keeps the difference of the moment the count was entered, so a later move shows as a conflict.
      inventory_diff_quantity: { type: 'float', label: 'Difference', compute: (q) => q.inventory_quantity_set ? (q.inventory_count_diff ?? Number(q.inventory_quantity) - q.quantity) : 0 },
      inventory_count_diff: { type: 'float', label: 'Difference', readonly: true, hidden: true },
      is_outdated: { type: 'boolean', label: 'Quantity has been moved since last count', hidden: true, compute: (q) => isOutdated(q) },
      accounting_date: { type: 'date', label: 'Accounting Date', optional: 'hide', help: ACCOUNTING_DATE_HELP },
      inventory_date: { type: 'date', label: 'Scheduled Count Date' },
      last_count_date: { type: 'date', label: 'Last Count Date', readonly: true },
      user_id: relation('hr.employee', 'Counter'),
      inventory_quantity_set: { type: 'boolean', label: 'Count Set', readonly: true },
      stock_revision: { type: 'integer', label: 'On Hand', readonly: true, hidden: true },
      arrival_order: { type: 'integer', label: 'Incoming Date', readonly: true, hidden: true },
      // Odoo in_date: when the goods came in (the oldest arrival when stock joins a quant); blank on quants saved before it.
      in_date: { type: 'datetime', label: 'Incoming Date', readonly: true, optional: 'hide' },
      // Odoo related location_id.warehouse_id; grouping by it shows only with several warehouses (stock.group_stock_multi_warehouses).
      warehouse_id: { ...relation('stock.warehouse', 'Warehouse', true), compute: (q, db) => locationWarehouseId(db, read(db, 'stock.location', q.location_id)), optional: 'hide', groupByWhen: multiWarehouse },
      inventory_revision: { type: 'integer', label: 'Count Set', readonly: true, hidden: true },
    },
    defaults: () => ({ package_id: null, quantity: 0, stock_revision: 0, inventory_quantity: null, inventory_quantity_set: false, inventory_revision: null, inventory_count_diff: null, accounting_date: null }),
    prepareCreate: (db, vals) => {
      if (vals?.inventory_date !== undefined || !vals?.location_id) return undefined;
      return { db, vals: { ...vals, inventory_date: nextQuantInventoryDate(db, vals.location_id, vals.company_id ?? companyOf(db)) } };
    },
    onchange: (r, key) => {
      if (key === 'quantity') return { stock_revision: (r.stock_revision ?? 0) + 1 };
      if (key !== 'inventory_quantity') return {};
      const set = r.inventory_quantity != null && r.inventory_quantity !== '';
      return { inventory_quantity_set: set, inventory_revision: set ? (r.stock_revision ?? 0) : null, inventory_count_diff: set ? Number(r.inventory_quantity) - Number(r.quantity ?? 0) : null };
    },
    guard: (db, before, q, ctx) => {
      const loc = read(db, 'stock.location', q.location_id);
      if (!loc || !['internal', 'transit'].includes(loc.usage) || (loc.company_id ?? 1) !== q.company_id) return 'Select an internal location in the same company';
      if (read(db, 'product', q.product_id)?.type !== 'goods') return 'Select a stockable product';
      const lot = read(db, 'stock.lot', q.lot_id);
      if (q.lot_id && (!lot || lot.product_id !== q.product_id || (lot.company_id ?? 1) !== q.company_id)) return 'Select a lot for this product and company';
      if (q.user_id && !companyRows(db, 'hr.employee', q.company_id).some((u) => u.id === q.user_id)) return 'Select an existing counter';
      if (records(db, 'stock.quant').some((r) => r.id !== q.id && (r.company_id ?? 1) === (q.company_id ?? 1) && r.product_id === q.product_id && r.location_id === q.location_id && (r.lot_id || null) === (q.lot_id || null) && (r.package_id || null) === (q.package_id || null) && sameOwner(r.owner_id, q.owner_id))) return 'A quant already exists for this product, location, lot and package';
      // The owner decides whether the stock is valued, so it is part of the quant's identity like its place and lot.
      if (before && (['product_id', 'location_id', 'lot_id', 'company_id'].some((k) => before[k] !== q[k]) || (before.package_id || null) !== (q.package_id || null) || !sameOwner(before.owner_id, q.owner_id))) return 'Quant identity cannot change';
      const badOwner = ownerError(db, q.owner_id);
      if (badOwner) return badOwner;
      // A new owner needs the setting; stock already kept for that owner still moves to new places, packages and returns
      // with the setting off (Odoo's group only hides the owner fields), as pickingOwnerGuard allows its transfers.
      if (!before && q.owner_id && !consignmentOn(db)
        && !records(db, 'stock.quant').some((r) => r.id !== q.id && r.product_id === q.product_id && (r.company_id ?? 1) === (q.company_id ?? 1) && r.owner_id === q.owner_id)) return CONSIGNMENT_OFF;
      if (q.package_id) {
        const pkg = read(db, 'stock.quant.package', q.package_id);
        // An emptied quant may outlive its deleted package.
        if (!pkg && (!before || (Number(q.quantity) || 0) > EPS)) return 'The package does not exist';
        if (pkg && (pkg.company_id ?? 1) !== (q.company_id ?? 1)) return 'Package must belong to the same company';
        if ((Number(q.quantity) || 0) > EPS) {
          const conflict = records(db, 'stock.quant').find(
            (r) => r.id !== q.id && r.package_id === q.package_id && r.location_id !== q.location_id && (Number(r.quantity) || 0) > EPS,
          );
          if (conflict) return `Package ${pkg?.name ?? `#${q.package_id}`} cannot have stock in two locations at once`;
        }
        if (ctx?.originalDb) {
          const contErr = quantContainerGuard(db, q);
          if (contErr) return contErr;
        }
      }
      if (!Number.isFinite(q.quantity)) return 'On-hand quantity must be finite';
      if (q.inventory_quantity != null && (typeof q.inventory_quantity !== 'number' || !Number.isFinite(q.inventory_quantity) || q.inventory_quantity < 0)) return 'Counted quantity must be a nonnegative number';
      if (q.inventory_date && !validDate(q.inventory_date)) return 'Enter a valid count date';
      if (q.last_count_date && !validDate(q.last_count_date)) return 'Enter a valid count date';
      if (q.accounting_date && !validDate(q.accounting_date)) return 'Enter a valid accounting date';
      if (q.inventory_quantity_set) {
        if (q.inventory_quantity == null) return 'Enter a counted quantity';
        if (before && before.inventory_quantity_set && (before.inventory_quantity ?? null) === (q.inventory_quantity ?? null)) {
          if ((q.inventory_count_diff ?? null) !== (before.inventory_count_diff ?? null)
            || (q.inventory_revision ?? null) !== (before.inventory_revision ?? null)) {
            return 'Count difference can only change when the counted quantity changes';
          }
        } else {
          const matchesAt = (rev, qty) => q.inventory_revision === rev && q.inventory_count_diff != null
            && Math.abs(Number(q.inventory_count_diff) - (Number(q.inventory_quantity) - Number(qty))) <= EPS;
          const matchesBefore = before && matchesAt(before.stock_revision ?? 0, before.quantity);
          const matchesCurrent = matchesAt(q.stock_revision ?? 0, q.quantity);
          if (before && q.quantity === before.quantity) {
            if (!matchesBefore) return 'Count difference must match the counted quantity and on-hand stock';
          } else if (!matchesCurrent && !(before && (q.stock_revision ?? 0) > (before.stock_revision ?? 0) && matchesBefore)) {
            return 'Count difference must match the counted quantity and on-hand stock';
          }
        }
      } else if (q.inventory_quantity != null || q.inventory_count_diff != null || q.inventory_revision != null) {
        return 'Clear the count difference and revision when no count is set';
      }
      return null;
    },
    protectDelete: () => 'Quants are maintained by stock movements',
    invariant: (db, q) => Math.abs(records(db, 'stock.quant').filter((r) => r.product_id === q.product_id).reduce((s, r) => s + r.quantity, 0)
      - Number(read(db, 'product', q.product_id)?.qty_available || 0)) > 1e-8 ? 'Quants must match the product on-hand quantity' : null,
    list: ['product_id', 'location_id', 'warehouse_id', 'lot_id', 'package_id', 'owner_id', 'in_date', 'quantity', 'inventory_quantity', 'inventory_diff_quantity', 'inventory_date', 'user_id', 'accounting_date'],
    editableList: ['inventory_quantity', 'inventory_date', 'user_id', 'accounting_date'],
    groupBys: ['location_id', 'warehouse_id', 'product_id', 'package_id', 'owner_id', 'in_date'],
    filters: [
      [{ id: 'to_count', label: 'To Count', fn: (q) => !!q.inventory_date && q.inventory_date <= today() }], [{ id: 'to_apply', label: 'To Apply', fn: (q) => !!q.inventory_quantity_set }],
      // Odoo's Incoming Date filter (filter_in_date), by period of the user's calendar.
      [{ id: 'in_date_month', label: 'Incoming This Month', fn: (q) => !!q.in_date && dayOf(q.in_date).slice(0, 7) === today().slice(0, 7) },
        { id: 'in_date_year', label: 'Incoming This Year', fn: (q) => !!q.in_date && dayOf(q.in_date).slice(0, 4) === today().slice(0, 4) }],
    ],
    listActions: [
      {
        label: 'Apply All', noSelection: true,
        wizard: (db) => applyWizard(db, countedQuantIds(db), { captureIds: true }),
        run: (db, ids, values) => {
          const captured = values && !Array.isArray(values) && Array.isArray(values.quant_ids) ? values.quant_ids : null;
          if (captured && !captured.length) return db;
          return applyInventory(db, captured ?? countedQuantIds(db), wizardOptions(values));
        },
      },
      { label: 'Apply', wizard: (db, ids) => applyWizard(db, ids), run: (db, ids, values) => applyInventory(db, ids, wizardOptions(values)) },
      { label: 'Set to quantity on hand', wizard: (db, ids) => setWarning(db, ids), run: (db, ids) => setInventoryQuantity(db, ids) },
      { label: 'Clear', wizard: () => resetWarning(), run: (db, ids) => clearInventory(db, ids) },
      { label: 'Request a count', run: (db, ids, options) => requestCount(db, ids, options) },
    ],
    form: { title: 'name', groups: [['product_id', 'location_id', 'warehouse_id', 'lot_id', 'package_id', 'owner_id', 'in_date'], ['quantity', 'reserved_quantity', 'available_quantity'], ['inventory_quantity', 'inventory_diff_quantity', 'inventory_date', 'last_count_date', 'user_id', 'accounting_date']], buttons: [
      // A row's Apply takes no reason (Odoo action_apply_inventory); it asks only when stock moved since the count.
      { label: 'Apply', wizard: (db, q) => (isOutdated(read(db, 'stock.quant', q.id) ?? q) ? { title: 'Conflict in Inventory Adjustment', fields: conflictFields(db, [read(db, 'stock.quant', q.id) ?? q]) } : null),
        run: (db, q, values) => ({ db: applyInventory(db, [q.id], { conflict: values && !Array.isArray(values) ? values.conflict || undefined : undefined }) }) },
      { label: 'Set to quantity on hand', when: (q) => !q.inventory_quantity_set, run: (db, q) => ({ db: setInventoryQuantity(db, [q.id]) }) },
      { label: 'Clear', run: (db, q) => ({ db: clearInventory(db, [q.id]) }) },
      { label: 'Request a count', run: (db, q) => ({ db: requestCount(db, [q.id], { date: q.inventory_date || today(), user_id: q.user_id }) }) },
    ] },
  },
  // One counting flow: the count sheet applies its differences through the quants (see applyCountSheet).
  get 'stock.inventory.count'() {
    const base = valuationModels['stock.inventory.count'];
    return {
      ...base,
      fields: {
        ...base.fields,
        sheet_id: { type: 'many2one', relation: 'stock.inventory.count', label: 'Count Sheet', readonly: true, hidden: true },
      },
      form: { ...base.form, buttons: base.form.buttons.map((b) => (b.label === 'Apply' ? { ...b, run: (db, r) => ({ db: applyCountSheet(db, r.id) }) } : b)) },
    };
  },
};
