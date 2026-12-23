// Transfer operations: availability/reservation, validation of done quantities with backorders, and returns.
import { queuedDeliveryMail } from './delivery-mail.js';
import { queuedDeliverySms } from './delivery-sms.js';
import { productSupplyKind } from './product-routes.js';
import { create, getActiveCompany, read, readStoredField, search, write } from '../orm.js';
import { addDays, dayOf, today } from './common.js';
import { lineToStockQty } from './uom.js';
import { defaultStockLocationId, effectivePickingType, mainWarehouse } from './stock-location.js';
import { childLocationIds, pastRemoval, removalOrder } from './location-strategy.js';
import { lineDestination } from './putaway.js';
import { freeTakenReservations } from './free-reservation.js';
import {
  applyPackageReservation, applyPackageValidationUpdates, isReusablePackage,
  prepareValidationPackageData, validatePackagesBeforeMove,
} from './package-ops.js';
import { lineOwner, sameOwner } from './consignment.js';
import { pendingSource } from './allocation.js';

const EPS = 1e-8;
const entered = (l) => l.quantity != null && l.quantity !== '';
/** Whether a partial reservation looked after this line: `auto_qty` is the part of its demand it holds. */
export const partlyHeld = (l) => l.auto_qty != null;
/** Whether the line's quantity is still the one the reservation wrote; the user's own edit makes it differ from `auto_qty`. */
export const autoQuantity = (l) => partlyHeld(l) && entered(l) && Number(l.quantity) === Number(l.auto_qty);
/** A quantity the reservation wrote never ships more than the demand, which may have been lowered since. */
export const doneQty = (l) => (!entered(l) ? Number(l.qty) || 0 : autoQuantity(l) ? Math.min(Number(l.quantity), Number(l.qty) || 0) : Number(l.quantity) || 0);
/** What an open line holds of the stock: all its demand once the transfer is ready, or the part a partial reservation found. */
export const heldQty = (picking, l) => {
  if (!partlyHeld(l)) return picking.state === 'ready' ? Number(l.qty) || 0 : 0;
  return Math.max(0, Math.min(Number(l.auto_qty) || 0, Number(l.qty) || 0, entered(l) ? Number(l.quantity) || 0 : Infinity));
};
const OPEN_STEPS = ['waiting', 'ready'];
/** A demand lowered below the part its line holds takes the held quantity down with it, so the line shows what will ship. */
export const withHoldsInDemand = (vals) => (vals.move_ids?.some((l) => autoQuantity(l) && Number(l.auto_qty) > (Number(l.qty) || 0))
  ? { ...vals, move_ids: vals.move_ids.map((l) => (autoQuantity(l) && Number(l.auto_qty) > (Number(l.qty) || 0) ? { ...l, quantity: Number(l.qty) || 0, auto_qty: Number(l.qty) || 0 } : l)) }
  : vals);
const RESERVING = ['outgoing', 'internal'];
/** A transfer's shipping policy; one made before the policy existed follows its operation type. */
export const shippingPolicy = (db, picking) => picking.move_type || effectivePickingType(db, picking)?.move_type || 'direct';
/** Whether Check Availability may still find stock for a transfer: it waits, or it holds only part of its demand. */
export const isShort = (picking) => picking.state === 'waiting' || (picking.state === 'ready' && (picking.move_ids ?? []).some(partlyHeld));
/** Changing the policy of a transfer that holds part of its goods moves it between Waiting and Ready at once. */
export function withPolicyState(db, vals, before) {
  const next = { ...before, ...vals };
  if (!before || (before.move_type ?? null) === (next.move_type ?? null) || before.state !== next.state || !OPEN_STEPS.includes(next.state)) return vals;
  const lines = next.move_ids ?? [];
  if (!lines.some(partlyHeld) || !lines.some((l) => heldQty(next, l) > EPS)) return vals;
  const state = shippingPolicy(db, next) === 'one' ? 'waiting' : 'ready';
  return state === next.state ? vals : { ...vals, state };
}
export const isGoods = (db, l) => read(db, 'product', l.product_id)?.type === 'goods';
/** How many of lot, package and location a demand fixes: the tighter ones choose their stock first. */
const constraints = (...values) => values.filter(Boolean).length;
/** The location itself before the shelves below it: goods on a shelf are left for the lines that name it. */
const ownFirst = (location, of) => (a, b) => Number(of(a) !== location) - Number(of(b) !== location);
/** How deep a line's place is: a line on a shelf chooses before one on the location above it, which can take from either. */
const depthOf = (db, place) => {
  const seen = new Set();
  for (let loc = place; loc && !seen.has(loc); loc = read(db, 'stock.location', loc)?.parent_id) seen.add(loc);
  return seen.size;
};
const deepestFirst = (db, place) => {
  const depths = new Map();
  const depth = (line) => {
    const id = place(line) ?? null;
    if (!depths.has(id)) depths.set(id, depthOf(db, id));
    return depths.get(id);
  };
  return (a, b) => depth(b) - depth(a);
};
const lotNameLookup = (db) => {
  const names = new Map();
  return (lotId) => {
    if (!lotId) return null;
    if (!names.has(lotId)) names.set(lotId, read(db, 'stock.lot', lotId)?.name ?? null);
    return names.get(lotId);
  };
};

/** Free stock of the default location and its shelves after reservations in the active company; lots past their removal date are not free. */
export function freeQty(db, productId, exceptPickingId = null, exceptMoId = null) {
  const company = getActiveCompany() ?? db.settings?.current_company_id ?? 1;
  return freeQtyAt(db, productId, { company, exceptPickingId, exceptMoId });
}

/** The quants of `productId` that are free to use in `locationId` and its shelves for `company` (lots past their removal date are not). */
const usableQuants = (db, productId, company, locationId) => {
  const places = childLocationIds(db, locationId);
  return (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId && (q.company_id ?? 1) === company && places.has(q.location_id) && !(q.lot_id && pastRemoval(db, q.lot_id)));
};

/**
 * Free stock of `productId` in `locationId` (default: the company's stock location) and its shelves for `company`,
 * after reservations, in the product's stock unit (Odoo product free_qty read with a location context, as the
 * Take From Stock, if unavailable, Trigger Another Rule method does at the rule's source).
 */
export function freeQtyAt(db, productId, { company = getActiveCompany() ?? db.settings?.current_company_id ?? 1, locationId = null, exceptPickingId = null, exceptMoId = null } = {}) {
  const location = defaultStockLocationId(db, company);
  if (locationId && locationId !== location) {
    // Another location: what its quants hold, less what is reserved on them (a database without quants keeps its
    // stock in the default location only).
    const usable = usableQuants(db, productId, company, locationId);
    if (!usable.length) return 0;
    const allocation = quantReservationMap(db, productId, company, { exceptPickingId, exceptMoId });
    return usable.reduce((sum, q) => sum + (Number(q.quantity) || 0) - (allocation.get(q.id) || 0), 0);
  }
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId);
  const usable = usableQuants(db, productId, company, location);
  const onHand = quants.length ? usable.reduce((sum, q) => sum + q.quantity, 0)
    : company === (read(db, 'product', productId)?.company_id ?? 1) ? Number(read(db, 'product', productId)?.qty_available) || 0 : 0;
  if (quants.length) {
    const allocation = quantReservationMap(db, productId, company, { exceptPickingId, exceptMoId });
    const held = usable.reduce((sum, q) => sum + (allocation.get(q.id) || 0), 0);
    return Math.min(onHand, Number(read(db, 'product', productId)?.qty_available) || 0) - held;
  }
  const reserved = (db.records['stock.picking'] ?? []).filter((p) => p.id !== exceptPickingId && (p.company_id ?? 1) === company && RESERVING.includes(p.picking_type) && OPEN_STEPS.includes(p.state) && (p.location_id ?? location) === location)
    .reduce((total, p) => (p.move_ids ?? []).filter((m) => m.product_id === productId).reduce((sum, m) => sum + heldQty(p, m), total), 0);
  const components = (db.records['mrp.production'] ?? []).filter((mo) => mo.id !== exceptMoId && (mo.company_id ?? 1) === company && ['confirmed', 'progress'].includes(mo.state) && mo.components_availability === 'available')
    .flatMap((mo) => mo.move_raw ?? []).filter((m) => m.product_id === productId).reduce((sum, m) => sum + (Number(m.to_consume) || 0), 0);
  return Math.min(onHand, Number(read(db, 'product', productId)?.qty_available) || 0) - reserved - components;
}

/**
 * Assign each open reservation once to matching company, location and lot quants. A reserved line without its own
 * location holds stock of the source itself before that of the shelves below it.
 */
export function quantReservationMap(db, productId, company, options = {}) {
  return allocateReservations(db, productId, company, options).reserved;
}

/**
 * What the open reservations of a product hold beyond its stock: the part of their demand no quant covers once each
 * has taken its share (quantReservationMap's order). Odoo keeps a move line's reservation within its quant, so stock
 * taken from under a reservation leaves a shortfall to free (stock.move.line `_free_reservation`).
 */
export function reservationShortfall(db, productId, company, options = {}) {
  return allocateReservations(db, productId, company, options).unmet;
}

function allocateReservations(db, productId, company, { exceptPickingId = null, exceptMoId = null } = {}) {
  const product = read(db, 'product', productId);
  const defaultLocation = defaultStockLocationId(db, company);
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId && (q.company_id ?? 1) === company).sort((a, b) => a.id - b.id);
  const reserved = new Map(quants.map((q) => [q.id, 0]));
  if (!quants.length) return { reserved, unmet: 0 };
  const orderedByLoc = new Map();
  const orderedFor = (loc) => {
    const key = loc ?? '';
    if (!orderedByLoc.has(key)) {
      const places = loc ? childLocationIds(db, loc) : null;
      const candidates = places ? quants.filter((q) => places.has(q.location_id)) : quants;
      orderedByLoc.set(key, candidates.length ? removalOrder(db, productId, loc, candidates)
        .sort(ownFirst(loc, (q) => q.location_id)) : []);
    }
    return orderedByLoc.get(key);
  };
  const lotNameOf = lotNameLookup(db);
  const demands = [];
  for (const picking of db.records['stock.picking'] ?? []) {
    if (picking.id === exceptPickingId || (picking.company_id ?? 1) !== company || !OPEN_STEPS.includes(picking.state) || !RESERVING.includes(picking.picking_type)) continue;
    const date = picking.scheduled_date || today();
    for (const line of picking.move_ids ?? []) if (line.product_id === productId && heldQty(picking, line) > 0) demands.push({ qty: heldQty(picking, line), location: line.location_id ?? picking.location_id ?? defaultLocation, place: line.location_id || null, lot: ['lot', 'serial'].includes(product?.tracking) ? line.lot_name : null, packageId: line.package_id || null, owner: lineOwner(picking, line), date });
  }
  for (const mo of db.records['mrp.production'] ?? []) {
    if (mo.id === exceptMoId || (mo.company_id ?? 1) !== company || !['confirmed', 'progress'].includes(mo.state) || mo.components_availability !== 'available') continue;
    for (const line of mo.move_raw ?? []) if (line.product_id === productId) demands.push({ qty: Number(line.to_consume) || 0, location: defaultLocation, lot: null, packageId: null, date: today() });
  }
  const deepest = deepestFirst(db, (d) => d.place);
  demands.sort((a, b) => constraints(b.lot, b.packageId, b.place, b.owner) - constraints(a.lot, a.packageId, a.place, a.owner) || deepest(a, b));
  let unmet = 0;
  for (const demand of demands) {
    let left = demand.qty;
    for (const q of orderedFor(demand.location)) {
      if (demand.lot && lotNameOf(q.lot_id) !== demand.lot) continue;
      if (demand.packageId && (q.package_id || null) !== demand.packageId) continue;
      // A held line holds stock of the owner its reservation found, none meaning stock without an owner.
      if (!sameOwner(q.owner_id, demand.owner)) continue;
      if (!demand.lot && q.lot_id && pastRemoval(db, q.lot_id, demand.date)) continue;
      const take = Math.min(left, Math.max(0, q.quantity - reserved.get(q.id)));
      reserved.set(q.id, reserved.get(q.id) + take); left -= take;
      if (left <= 1e-8) break;
    }
    if (left > 1e-8) unmet += left;
  }
  return { reserved, unmet };
}

const SALE_INDEX = new WeakMap();
/** The purchase orders, manufacturing orders or transfers of a sale; indexed once per table state, as transfer lists ask for every row. */
function ordersOfSale(db, model, saleId) {
  const rows = db.records[model];
  if (!rows) return [];
  if (!SALE_INDEX.has(rows)) SALE_INDEX.set(rows, Map.groupBy(rows, (r) => r.sale_id));
  return SALE_INDEX.get(rows).get(saleId) ?? [];
}

/**
 * What the sale's own resupply chain brought into its warehouse's stock for an order line: the done steps of that
 * chain (transfers of the sale whose moves of the line take the supplier's stock) that end in the stock, less what
 * their returns took back out (a return of a return brings it in again).
 */
function resuppliedQty(db, order, line) {
  const wh = read(db, 'stock.warehouse', order.warehouse_id) ?? mainWarehouse(db, order.company_id ?? 1);
  if (!wh?.lot_stock_id) return 0;
  const stock = childLocationIds(db, wh.lot_stock_id);
  const done = ordersOfSale(db, 'stock.picking', order.id).filter((p) => p.state === 'done');
  const moved = (p, counts = () => true) => (p.move_ids ?? []).filter((m) => m.so_line === line.so_line && m.product_id === line.product_id && counts(m))
    .reduce((sum, m) => sum + (Number(m.qty) || 0), 0);
  const returned = (p) => done.filter((r) => r.return_of === p.id).reduce((sum, r) => sum + moved(r) - returned(r), 0);
  return done.filter((p) => !p.return_of && stock.has(p.location_dest_id) && !stock.has(p.location_id))
    .reduce((sum, p) => { const qty = moved(p, (m) => m.procurement_route === 'stock'); return qty ? sum + qty - returned(p) : sum; }, 0);
}

/** Quantities on MTO moves must be supplied by this sale's own procurement. */
function procurementAvailable(db, picking, line) {
  if (!picking.sale_id || picking.return_of || !['outgoing', 'internal'].includes(picking.picking_type) || !Number.isInteger(line.so_line)) return Infinity;
  const order = read(db, 'sale.order', picking.sale_id);
  const saleLine = order?.order_line?.[line.so_line];
  const product = read(db, 'product', line.product_id);
  const route = line.procurement_route ?? (product ? productSupplyKind(db, product) : undefined);
  if (!saleLine || !['mto_buy', 'mto_make', 'mto_resupply'].includes(route)) return Infinity;
  const supplied = route === 'mto_resupply' ? resuppliedQty(db, order, line)
    : route === 'mto_buy'
    ? ordersOfSale(db, 'purchase.order', order.id).filter((po) => po.state === 'purchase').flatMap((po) => po.order_line ?? [])
      .filter((l) => l.so_line === line.so_line && l.product_id === product.id)
      .reduce((sum, l) => sum + lineToStockQty(db, { ...l, qty: Number(l.qty_delivered) || 0 }, product), 0)
    : ordersOfSale(db, 'mrp.production', order.id).filter((mo) => mo.so_line === line.so_line && mo.state === 'done').reduce((sum, mo) => sum + Number(mo.product_qty || 0), 0);
  const delivered = lineToStockQty(db, { ...saleLine, qty: Number(saleLine.qty_delivered) || 0 }, product);
  return Math.max(0, supplied - delivered);
}

/**
 * Allocate constrained lines (lot, package, location, owner) first, then unrestricted demand from non-past-removal stock.
 * `short` is the first line its free stock cannot cover; `blocked` the first of those whose stock is partly reserved
 * for other operations, so that covering it would take that reservation. A line short where nothing is reserved is not
 * blocked: what it takes beyond the stock on hand leaves it negative.
 * A line without an owner may use anyone's stock, as a reservation would; `strictOwner` (validation) limits it to stock
 * without an owner, which is what it moves.
 */
function pickingShortage(db, picking, moveLines, { strictOwner = false } = {}) {
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const defaultLocation = defaultStockLocationId(db, company);
  const source = picking.location_id ?? defaultLocation;
  const date = picking.scheduled_date || today();
  const demands = new Map();
  for (const l of moveLines.filter((l) => isGoods(db, l))) {
    const lotName = ['lot', 'serial'].includes(read(db, 'product', l.product_id)?.tracking) ? l.lot_name : null;
    const package_id = l.package_id || null;
    const location_id = l.location_id || null;
    const owner_id = lineOwner(picking, l);
    const key = `${l.product_id}|${lotName || ''}|${package_id || ''}|${location_id || ''}|${owner_id || ''}`;
    const demand = demands.get(key) ?? { product_id: l.product_id, lot_name: lotName, package_id, location_id, owner_id, places: location_id ? childLocationIds(db, location_id) : null, qty: 0 };
    demand.qty += Number(l.qty) || 0; demands.set(key, demand);
  }
  const deepest = deepestFirst(db, (d) => d.location_id);
  const lines = [...demands.values()].sort((a, b) => constraints(b.lot_name, b.package_id, b.location_id, b.owner_id) - constraints(a.lot_name, a.package_id, a.location_id, a.owner_id) || deepest(a, b));
  const sourcePlaces = childLocationIds(db, source);
  const state = new Map();
  const stateFor = (productId) => {
    if (state.has(productId)) return state.get(productId);
    const all = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId);
    if (!all.length) {
      const free = source === defaultLocation ? Math.max(0, freeQty(db, productId, picking.id)) : 0;
      const onHand = source === defaultLocation ? Math.max(0, Number(read(db, 'product', productId)?.qty_available) || 0) : 0;
      const entry = { quantBased: false, unquantFree: free, unquantHeld: Math.max(0, onHand - free) };
      state.set(productId, entry);
      return entry;
    }
    const reserved = quantReservationMap(db, productId, company, { exceptPickingId: picking.id });
    const buckets = all
      .filter((q) => (q.company_id ?? 1) === company && sourcePlaces.has(q.location_id))
      .map((q) => ({
        lotName: q.lot_id ? (read(db, 'stock.lot', q.lot_id)?.name ?? null) : null,
        packageId: q.package_id || null,
        locationId: q.location_id,
        ownerId: q.owner_id || null,
        past: q.lot_id ? pastRemoval(db, q.lot_id, date) : false,
        free: Math.max(0, q.quantity - (reserved.get(q.id) || 0)),
        held: Math.min(reserved.get(q.id) || 0, Math.max(0, q.quantity)),
      }));
    const entry = { quantBased: true, buckets };
    state.set(productId, entry);
    return entry;
  };
  let allocated = 0, short = null, blocked = null;
  for (const line of lines) {
    const st = stateFor(line.product_id);
    let take = 0;
    let held = 0;
    if (!st.quantBased) {
      const avail = line.lot_name ? 0 : st.unquantFree;
      take = Math.min(Math.max(0, line.qty), avail);
      st.unquantFree -= take;
      held = line.lot_name ? 0 : st.unquantHeld;
    } else {
      let left = Math.max(0, line.qty);
      for (const b of line.places ? [...st.buckets].sort(ownFirst(line.location_id, (x) => x.locationId)) : st.buckets) {
        if (line.lot_name ? b.lotName !== line.lot_name : b.past) continue;
        if (line.package_id && b.packageId !== line.package_id) continue;
        if ((line.owner_id || strictOwner) && !sameOwner(b.ownerId, line.owner_id)) continue;
        if (line.places && !line.places.has(b.locationId)) continue;
        held += b.held;
        const used = Math.min(left, b.free);
        b.free -= used;
        left -= used;
        take += used;
        if (left <= 1e-8) break;
      }
    }
    allocated += take;
    if (line.qty > take + 1e-8 && !short) short = line;
    if (line.qty > take + 1e-8 && held > 1e-8 && !blocked) blocked = line;
  }
  return { short, allocated, blocked };
}

/** Availability for outgoing and internal transfers at their source. */
export function pickingAvailability(db, picking) {
  if (!['outgoing', 'internal'].includes(picking.picking_type)) return 'available';
  if ((picking.move_ids ?? []).some((l) => Number(l.qty) > procurementAvailable(db, picking, l) + 1e-8)) return 'none';
  const { short, allocated } = pickingShortage(db, picking, picking.move_ids ?? []);
  return !short ? 'available' : allocated > 0 ? 'partial' : 'none';
}

function splitReservedLine(line, chunks, isSerial) {
  const expanded = isSerial
    ? chunks.flatMap((c) => (c.lotName && c.qty > 1 + 1e-8 ? Array.from({ length: Math.round(c.qty) }, () => ({ ...c, qty: 1 })) : [c]))
    : chunks;
  const hasDone = line.quantity != null && line.quantity !== '';
  let remDone = hasDone ? Number(line.quantity) || 0 : 0;
  return expanded.map((c) => {
    const chunkDone = hasDone ? Math.min(c.qty, remDone) : line.quantity;
    if (hasDone) remDone -= chunkDone;
    const out = {
      ...line,
      qty: c.qty,
      ...(c.lotName ? { lot_name: c.lotName } : {}),
      ...(c.locationId ? { location_id: c.locationId } : {}),
      ...(hasDone ? { quantity: chunkDone } : {}),
    };
    if (c.packageId) out.package_id = c.packageId;
    else if ('package_id' in out) delete out.package_id;
    if (c.ownerId) out.owner_id = c.ownerId;
    else if ('owner_id' in out) delete out.owner_id;
    return out;
  });
}

/**
 * One line again for what a reservation split over several places: each split line drops its place and joins the line
 * it only differed from by quantity (an Odoo move keeps one demand, however many move lines reserve it). A line whose
 * done quantity was entered stays as it is.
 */
export function releasePlaces(lines, { keepOwner = false } = {}) {
  const out = [];
  const byKey = new Map();
  for (const l of lines) {
    // The owner a reservation found goes with the place: the next reservation looks again (Odoo drops the move lines).
    // `keepOwner` (a later route step) keeps it: Odoo reserves a chained move from what the earlier step's lines brought,
    // owner by owner (stock.move _get_available_move_lines).
    const { location_id, owner_id, ...bare } = l;
    if (bare.quantity != null && bare.quantity !== '') { out.push(l); continue; }
    const line = keepOwner && owner_id ? { ...bare, owner_id } : bare;
    const { qty, ...rest } = line;
    const key = JSON.stringify(Object.entries(rest).filter(([, v]) => v != null && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)));
    const placed = location_id || owner_id;
    const at = placed ? byKey.get(key) : undefined;
    if (at !== undefined) { out[at] = { ...out[at], qty: (Number(out[at].qty) || 0) + (Number(qty) || 0) }; continue; }
    if (placed) byKey.set(key, out.length);
    out.push(line);
  }
  return out;
}

/** Packages whose whole content at `source` the lines take. */
export function wholePackages(db, lines, source, company) {
  const places = childLocationIds(db, source);
  const taken = new Map();
  for (const l of lines) if (l.package_id) taken.set(l.package_id, (taken.get(l.package_id) ?? 0) + (Number(l.qty) || 0));
  return new Set([...taken].filter(([id, qty]) => {
    const total = (db.records['stock.quant'] ?? [])
      .filter((q) => q.package_id === id && places.has(q.location_id) && (q.company_id ?? 1) === company && (Number(q.quantity) || 0) > 1e-8)
      .reduce((s, q) => s + Number(q.quantity), 0);
    return total > 1e-8 && Math.abs(qty - total) <= 1e-8;
  }).map(([id]) => id));
}

/** Stock the lines may still take, per product: its free quants in removal order, or the loose quantity of one without quants. */
function freeStock(db, picking, productId, { company, source, sourcePlaces }) {
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId);
  if (!quants.length) return { loose: source === defaultStockLocationId(db, company) ? Math.max(0, freeQty(db, productId, picking.id)) : 0 };
  const own = quants.filter((q) => (q.company_id ?? 1) === company && sourcePlaces.has(q.location_id)).sort((a, b) => a.id - b.id);
  const reservedByOthers = quantReservationMap(db, productId, company, { exceptPickingId: picking.id });
  return { ordered: removalOrder(db, productId, source, own), free: new Map(own.map((q) => [q.id, Math.max(0, q.quantity - (reservedByOthers.get(q.id) || 0))])) };
}

/** Where up to `want` of a line can come from, best place first; the stock is taken from `stock`. */
function takeStock(db, stock, line, want, { tracked, assignLots, sourcePlaces, date, lotNameOf, picking }) {
  if (stock.ordered === undefined) {
    const qty = tracked && line.lot_name ? 0 : Math.min(want, stock.loose);
    stock.loose -= qty;
    return qty > 0 ? [{ qty, lotName: null, packageId: null, locationId: null }] : [];
  }
  const wantLot = tracked && line.lot_name ? line.lot_name : null;
  const wantPkg = line.package_id || null;
  const wantOwner = lineOwner(picking, line);
  const wantPlaces = line.location_id ? childLocationIds(db, line.location_id) : null;
  const chunks = [];
  let left = want;
  for (const q of wantPlaces ? [...stock.ordered].sort(ownFirst(line.location_id, (x) => x.location_id)) : stock.ordered) {
    if (left <= EPS) break;
    if (wantLot && lotNameOf(q.lot_id) !== wantLot) continue;
    if (wantPkg && (q.package_id || null) !== wantPkg) continue;
    // Odoo's reservation gathers any owner's stock unless the line names one (stock.quant _get_gather_domain).
    if (wantOwner && !sameOwner(q.owner_id, wantOwner)) continue;
    if (wantPlaces && !wantPlaces.has(q.location_id)) continue;
    if (!wantLot && q.lot_id && pastRemoval(db, q.lot_id, date)) continue;
    const take = Math.min(left, stock.free.get(q.id) || 0);
    if (take <= EPS) continue;
    stock.free.set(q.id, stock.free.get(q.id) - take);
    left -= take;
    const chunk = { qty: take, lotName: tracked && assignLots ? (wantLot ?? lotNameOf(q.lot_id)) : null, packageId: q.package_id || null,
      // A source without shelves needs no place on its lines: all its stock is in one location.
      locationId: sourcePlaces.size > 1 ? q.location_id : null, ownerId: q.owner_id || null };
    const prev = chunks.at(-1);
    if (prev && prev.lotName === chunk.lotName && prev.packageId === chunk.packageId && prev.locationId === chunk.locationId && prev.ownerId === chunk.ownerId) prev.qty += take;
    else chunks.push(chunk);
  }
  return chunks;
}

const placed = (chunks) => chunks.length > 1 || chunks.some((c) => c.lotName || c.packageId || c.locationId || c.ownerId);
export const typedDone = (l) => entered(l) && !autoQuantity(l);
const unmarked = ({ auto_qty: _held, ...l }) => l;

/** A line the stock covers in part: what was found, held by quantity, and the rest of its demand still to come. */
function partlyReserved(line, chunks, isSerial) {
  const found = chunks.reduce((sum, c) => sum + c.qty, 0);
  const rest = (Number(line.qty) || 0) - found;
  const held = (l) => ({ ...l, quantity: Number(l.qty) || 0, auto_qty: Number(l.qty) || 0 });
  // The line keeps its whole demand when the stock found is where (and the lot) the line already asks for.
  const [only] = chunks;
  const asAsked = chunks.length === 1 && (only.lotName || null) === (line.lot_name || null) && (only.packageId || null) === (line.package_id || null) && (only.locationId || null) === (line.location_id || null) && sameOwner(only.ownerId, line.owner_id);
  if (asAsked || !placed(chunks)) return [{ ...line, quantity: found, auto_qty: found }];
  return [...splitReservedLine(line, chunks, isSerial).map(held), ...(rest > EPS ? [{ ...line, quantity: 0, auto_qty: 0, qty: rest }] : [])];
}

const SUPPLY_INDEX = new WeakMap();
/** The rows of a table by the transfer they were ordered for (`move_dest_picking_id`); indexed once per table state. */
function suppliesOf(db, model, linksOf, pickingId) {
  const rows = db.records[model];
  if (!rows) return [];
  if (!SUPPLY_INDEX.has(rows)) SUPPLY_INDEX.set(rows, Map.groupBy(rows.flatMap((row) => linksOf(row).filter((l) => l.move_dest_picking_id).map((link) => ({ row, link }))), ({ link }) => link.move_dest_picking_id));
  return SUPPLY_INDEX.get(rows).get(pickingId) ?? [];
}

/**
 * Whether the purchase or manufacturing order made for this transfer (supplyThroughPulls) has still to bring its goods:
 * Odoo's make-to-order move takes only what its origin move brings. A cancelled order, or one whose receipts were
 * cancelled, brings nothing more: the transfer then takes what there is in stock.
 */
function awaitsSupply(db, picking) {
  const bought = suppliesOf(db, 'purchase.order', (po) => po.order_line ?? [], picking.id);
  const made = suppliesOf(db, 'mrp.production', (mo) => [mo], picking.id);
  if (bought.some(({ link }) => Number(link.qty_delivered) > 0) || made.some(({ row }) => row.state === 'done')) return false;
  return made.some(({ row }) => row.state !== 'cancel') || bought.some(({ row }) => row.state !== 'cancel'
    && (row.state !== 'purchase' || (db.records['stock.picking'] ?? []).some((p) => p.purchase_id === row.id && !['done', 'cancel'].includes(p.state))));
}

/** Whether the transfer, or the order, that brings this one its goods is still to be done. */
const awaitsStep = (db, picking) => (picking.move_orig_picking_id != null
  ? readStoredField(db, 'stock.picking', picking.move_orig_picking_id, 'state') !== 'done' : awaitsSupply(db, picking));

/**
 * Odoo's state of one open line (stock.move): `waiting` ("Waiting Another Move") while the step before it or the order's
 * own purchase or manufacturing has not brought its goods, `assigned` or `partially_available` for what it holds, and
 * `confirmed` ("Waiting") when it waits for stock. A line that needs no stock is available at once.
 */
function lineState(db, picking, line) {
  const demand = Number(line.qty) || 0;
  if (!demand || !isGoods(db, line)) return 'assigned';
  const held = heldQty(picking, line);
  if (held >= demand - EPS) return 'assigned';
  if (held > EPS) return 'partially_available';
  if (pendingSource(db, line)) return 'waiting';
  return procurementAvailable(db, picking, line) < demand - EPS ? 'waiting' : 'confirmed';
}

/**
 * Whether a waiting transfer waits for another operation rather than for stock (Odoo's `waiting` against `confirmed`,
 * stock_picking.py `_compute_state` through stock_move.py `_get_relevant_state_among_moves`): a later step of a route
 * whose previous step is not done, or a transfer whose lines wait on the order's procurement. "When all products are
 * ready" waits for stock as soon as one line does; "As soon as possible" waits for another operation as soon as one
 * line does.
 */
export function waitsAnotherOperation(db, picking) {
  if (picking?.state !== 'waiting' || !RESERVING.includes(picking.picking_type)) return false;
  if (awaitsStep(db, picking)) return true;
  const states = (picking.move_ids ?? []).filter((l) => Number(l.qty) > 0).map((l) => lineState(db, picking, l)).filter((s) => s !== 'assigned');
  if (!states.includes('waiting')) return false;
  return shippingPolicy(db, picking) === 'one' ? !states.some((s) => s === 'confirmed' || s === 'partially_available') : true;
}

/** Odoo's transfer states in its order, with Mizan's keys: `waiting_another` is Odoo's `waiting`, `waiting` its `confirmed`. */
export const PICKING_DISPLAY_STATES = [['draft', 'Draft'], ['waiting_another', 'Waiting Another Operation'], ['waiting', 'Waiting'], ['ready', 'Ready'], ['done', 'Done'], ['cancel', 'Cancelled']];

/**
 * The status Odoo shows for a transfer. Mizan stores one `waiting` state; it reads as "Waiting Another Operation" while
 * another operation must bring the goods first, and as "Waiting" while the transfer waits for stock.
 */
export const pickingDisplayState = (db, picking) => (picking?.state === 'waiting' && db && waitsAnotherOperation(db, picking) ? 'waiting_another' : picking?.state ?? 'draft');

/** Lines that differ only by quantity become one: a later delivery of stock can add to a place the line already uses. */
export function joinHeld(lines) {
  const out = [];
  const at = new Map();
  for (const line of lines) {
    const { qty, quantity, auto_qty, ...rest } = line;
    const key = JSON.stringify(Object.entries({ ...rest, marked: auto_qty != null }).filter(([, v]) => v != null && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)));
    const same = typedDone(line) ? undefined : at.get(key);
    if (same === undefined) { if (!typedDone(line)) at.set(key, out.length); out.push(line); continue; }
    out[same] = { ...out[same], qty: (Number(out[same].qty) || 0) + (Number(qty) || 0), ...(quantity != null ? { quantity: (Number(out[same].quantity) || 0) + (Number(quantity) || 0) } : {}),
      ...(auto_qty != null ? { auto_qty: Number(out[same].auto_qty) + Number(auto_qty) } : {}) };
  }
  return out;
}

/**
 * Reserve a transfer's lines: { state, move_ids }. Each line takes what is free; a transfer is ready once it holds
 * something, or only when it holds everything if its shipping policy is "When all products are ready". Either way it
 * keeps what it found.
 */
export function reserveMoveLines(db, picking) {
  const given = picking.move_ids ?? [];
  if (!RESERVING.includes(picking.picking_type)) return { state: 'ready', move_ids: given };
  // A later step takes only what the step before it brings (Odoo's "Waiting Another Operation").
  if (awaitsStep(db, picking)) return { state: 'waiting', move_ids: given };
  const again = given.some(partlyHeld);
  const lines = given.map((line) => { const { quantity: _held, ...l } = unmarked(line); return autoQuantity(line) ? l : unmarked(line); });
  const type = effectivePickingType(db, picking);
  const assignLots = !(type && !type.use_existing_lots && !picking.return_of);
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const source = picking.location_id ?? defaultStockLocationId(db, company);
  const where = { company, source, sourcePlaces: childLocationIds(db, source), date: picking.scheduled_date || today(), lotNameOf: lotNameLookup(db), assignLots, picking };
  const deepest = deepestFirst(db, ({ l }) => l.location_id);
  const activeGoods = lines.map((l, i) => ({ l, i, tracked: ['lot', 'serial'].includes(read(db, 'product', l.product_id)?.tracking) })).filter(({ l }) => isGoods(db, l) && Number(l.qty) > 0);
  const isAllocated = ({ l }) => Boolean(pendingSource(db, l));
  const hasPending = activeGoods.some(isAllocated);
  const goods = activeGoods.filter((row) => !isAllocated(row));
  const fixed = ({ l, tracked }) => (tracked && l.lot_name) || l.package_id || l.location_id || lineOwner(picking, l);
  const found = new Map();
  const stocks = new Map();
  const supplies = new Map();
  for (const { l, i, tracked } of [...goods.filter(fixed).sort(deepest), ...goods.filter((row) => !fixed(row))]) {
    if (!stocks.has(l.product_id)) stocks.set(l.product_id, freeStock(db, picking, l.product_id, where));
    const supplyKey = `${l.product_id}|${l.so_line ?? ''}`;
    const supplied = supplies.get(supplyKey) ?? procurementAvailable(db, picking, l);
    const stock = stocks.get(l.product_id);
    const untouched = { ...stock, ...(stock.free ? { free: new Map(stock.free) } : {}) };
    const chunks = takeStock(db, stock, l, Math.min(Number(l.qty), supplied), { ...where, tracked });
    const qty = chunks.reduce((sum, c) => sum + c.qty, 0);
    const short = qty < Number(l.qty) - EPS;
    // Quantities the user entered stay as entered: such a line holds all of its demand or nothing, except one changed
    // after a partial reservation, which keeps holding what it ships.
    const refused = short && typedDone(l);
    let kept = 0;
    if (refused) {
      const back = { ...untouched, ...(untouched.free ? { free: new Map(untouched.free) } : {}) };
      stocks.set(l.product_id, back);
      if (partlyHeld(given[i])) kept = takeStock(db, back, l, Math.min(Number(l.quantity) || 0, qty), { ...where, tracked }).reduce((sum, c) => sum + c.qty, 0);
    }
    supplies.set(supplyKey, supplied - (refused ? kept : qty));
    found.set(i, { chunks: refused ? [] : chunks, kept, short, serial: tracked && assignLots && read(db, 'product', l.product_id)?.tracking === 'serial' });
  }
  const results = [...found.values()];
  const complete = !hasPending && !results.some((f) => f.short);
  if (!complete && !results.some((f) => f.chunks.length || f.kept)) return { state: 'waiting', move_ids: lines };
  let move_ids = lines.flatMap((l, i) => {
    const f = found.get(i);
    if (!f) return [!complete && isGoods(db, l) && Number(l.qty) > 0 && pendingSource(db, l) ? { ...l, ...(typedDone(l) ? { auto_qty: 0 } : { quantity: 0, auto_qty: 0 }) } : l];
    if (complete) return placed(f.chunks) ? splitReservedLine(l, f.chunks, f.serial) : [l];
    // Held in full, a typed quantity is marked with the whole demand: equal to the quantity it would read as the reservation's own.
    if (typedDone(l)) return f.short ? [{ ...l, auto_qty: f.kept >= Number(l.quantity) - EPS ? Number(l.qty) : f.kept }] : placed(f.chunks) ? splitReservedLine(l, f.chunks, f.serial) : [l];
    return partlyReserved(l, f.chunks, f.serial);
  });
  if (again) move_ids = joinHeld(move_ids);
  const whole = wholePackages(db, complete ? move_ids : move_ids.map((l) => ({ ...l, qty: heldQty({ state: 'ready' }, l) })), source, company);
  if (whole.size) move_ids = move_ids.map((l) => (whole.has(l.package_id) && !l.result_package_id && !isReusablePackage(db, l.package_id) ? { ...l, result_package_id: l.package_id } : l));
  return { state: complete || shippingPolicy(db, picking) !== 'one' ? 'ready' : 'waiting', move_ids, whole };
}

/** Mark as To Do / Check Availability: hold the stock there is, with its places and lots; ready when there is enough to ship. */
export function reservePicking(db, picking) {
  if (!['draft', 'waiting', 'ready'].includes(picking.state)) throw new Error('Only open transfers can be reserved');
  if (!(picking.move_ids ?? []).length) throw new Error('Add at least one product to the transfer');
  const { state, move_ids, whole } = reserveMoveLines(db, picking);
  const movesChanged = JSON.stringify(move_ids) !== JSON.stringify(picking.move_ids ?? []);
  const next = picking.state === state && !movesChanged ? db : write(db, 'stock.picking', picking.id, { state, ...(movesChanged ? { move_ids } : {}) });
  return whole ? applyPackageReservation(next, picking.id, picking.move_ids ?? [], whole) : next;
}

/** Whether `picking` should auto-reserve on `at` according to its operation type's reservation policy. */
export function shouldAutoReserve(db, picking, at = today()) {
  if (!['outgoing', 'internal'].includes(picking.picking_type)) return true;
  if (awaitsStep(db, picking)) return false;
  if (!(picking.move_ids ?? []).some((l) => isGoods(db, l) && (Number(l.qty) || 0) > EPS && heldQty(picking, l) < (Number(l.qty) || 0) - EPS && !pendingSource(db, l))) return false;
  const type = effectivePickingType(db, picking);
  const method = type?.reservation_method ?? 'at_confirm';
  if (method === 'at_confirm') return true;
  if (method === 'manual' || !picking.scheduled_date) return false;
  const days = (Number(picking.priority) > 0 ? type.reservation_days_before_priority : type.reservation_days_before) ?? 0;
  return at >= addDays(dayOf(picking.scheduled_date), -(Number(days) || 0));
}

/** Scheduled job: reserve waiting transfers whose type reserves automatically and whose reservation date has come (Odoo's scheduler).
 * `tolerant` wraps each reservation, so the scheduler skips one that fails and reserves the others; `only` limits the transfers. */
export function reserveDueTransfers(db, at = today(), tolerant = (step) => step, only = () => true) {
  const candidates = (db.records['stock.picking'] ?? [])
    .filter((p) => isShort(p) && RESERVING.includes(p.picking_type) && (p.move_ids ?? []).length > 0 && only(p))
    .filter((p) => shouldAutoReserve(db, p, at))
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || (a.scheduled_date ?? '').localeCompare(b.scheduled_date ?? '') || a.id - b.id);
  const reserveOne = tolerant(function reserveDueTransfer(acc, id) {
    const current = read(acc, 'stock.picking', id);
    return current && isShort(current) ? reservePicking(acc, current) : acc;
  });
  return candidates.reduce((acc, p) => reserveOne(acc, p.id), db);
}

/**
 * Goods that arrived go to the open transfers short of them, the most urgent first (Odoo's _trigger_assign). Call it once
 * the order or the next step the goods came for has taken its own. `arrived` has a { product_id, location_id } per line.
 */
export function reserveArrivals(db, company, arrived, at = today()) {
  const main = defaultStockLocationId(db, company);
  return reserveDueTransfers(db, at, undefined, (p) => {
    if ((p.company_id ?? 1) !== company) return false;
    const places = childLocationIds(db, p.location_id ?? main);
    return arrived.some((a) => places.has(a.location_id ?? main) && p.move_ids.some((l) => l.product_id === a.product_id));
  });
}

/** What a validated transfer brought to its destination, for reserveArrivals. */
export const arrivedWith = (picking, lines) => lines.map((l) => ({ product_id: l.product_id, location_id: lineDestination(picking, l) }));

/**
 * Validate with the done quantities (a line's `quantity`, else its demand). Anything left becomes a backorder
 * transfer when policy (or `backorder` for 'ask') wants one; otherwise the rest is dropped. Returns { db, done, backorderId }.
 * `apply(db, picking, sign)` moves stock and may return { db, move_ids } to supply updated done lines.
 */
export function validatePicking(db, picking, { backorder, apply, date = today() }) {
  if (!['ready', 'waiting', 'draft'].includes(picking.state)) throw new Error('This transfer is already processed');
  const lines = picking.move_ids ?? [];
  // Assign Owner goes on every line done (Odoo stock.picking _action_done writes it on the move lines).
  const done = lines.map((l) => ({ ...l, qty: doneQty(l), ...(picking.owner_id ? { owner_id: picking.owner_id } : {}) })).filter((l) => l.qty > 0);
  if (!done.length) throw new Error('Set the quantities done before validating (or cancel the transfer)');
  if (lines.some((l) => doneQty(l) < 0)) throw new Error('Quantities cannot be negative');
  if (done.some((l) => l.qty > procurementAvailable(db, picking, l) + 1e-8)) throw new Error('The order replenishment must be received or produced before delivery');
  const rest = releasePlaces(lines.map(({ result_package_id: _rp, location_dest_id: _ld, auto_qty: _auto, ...l }) => {
    const keepAlloc = Boolean(pendingSource(db, l));
    const { allocated_from: _af, ...bare } = l;
    return { ...(keepAlloc ? l : bare), qty: (Number(l.qty) || 0) - doneQty(l), quantity: null };
  }).filter((l) => l.qty > 0));
  const policy = effectivePickingType(db, picking)?.create_backorder ?? 'ask';
  const createBackorder = policy === 'always' ? true
    : policy === 'never' ? false
      : backorder !== undefined ? backorder
        : !rest.length || typeof confirm !== 'function' || confirm('Create a backorder for the remaining quantities?');
  const sign = picking.picking_type === 'incoming' ? 1 : picking.picking_type === 'outgoing' ? -1 : 0;
  const outgoing = sign < 0 || picking.picking_type === 'internal';
  if (outgoing) {
    // A quantity the user set beyond the free stock is shipped (Odoo 20): what is not on hand leaves the stock negative,
    // and the stock other operations reserved is taken from them (freeTakenReservations below). A line left at its
    // demand ships only what is reserved (Odoo's move quantity is the reserved one until the user sets it), so those
    // lines are weighed by themselves and refused when short.
    const { short: lacking } = pickingShortage(db, picking, done, { strictOwner: true });
    if (lacking && lacking.lot_name && ['lot', 'serial'].includes(read(db, 'product', lacking.product_id)?.tracking) && !(db.records['stock.lot'] ?? []).some((lot) => lot.name === lacking.lot_name && lot.product_id === lacking.product_id && (lot.company_id ?? 1) === (picking.company_id ?? 1))) throw new Error(`Lot ${lacking.lot_name} is not in stock`);
    const nameOf = (line) => read(db, 'product', line.product_id)?.name ?? 'a product';
    const set = (l) => entered(l) && !autoQuantity(l);
    const { short: unset, blocked } = lacking && done.some((l) => !set(l)) ? pickingShortage(db, picking, done.filter((l) => !set(l)), { strictOwner: true }) : {};
    if (blocked?.location_id) throw new Error(`Not enough free stock for ${nameOf(blocked)} in ${read(db, 'stock.location', blocked.location_id)?.name ?? 'its location'}: use Unreserve and Check Availability to take it from other locations`);
    if (blocked) throw new Error(`Not enough free stock for ${nameOf(blocked)}: the rest is reserved for other operations`);
    if (unset?.location_id) throw new Error(`Not enough stock for ${nameOf(unset)} in ${read(db, 'stock.location', unset.location_id)?.name ?? 'its location'}: set the quantity to ship beyond the stock on hand, or use Unreserve and Check Availability to take it from other locations`);
    if (unset) throw new Error(`Not enough stock for ${nameOf(unset)}: set the quantity to ship beyond the stock on hand`);
  }
  // A package keeps its name only when all of it leaves; a part of it arrives loose.
  const whole = sign > 0 ? null : wholePackages(db, done, picking.location_id ?? defaultStockLocationId(db, picking.company_id ?? 1), picking.company_id ?? 1);
  const moved = whole ? done.map((l) => (l.package_id && l.result_package_id === l.package_id && !whole.has(l.package_id) ? { ...l, result_package_id: null } : l)) : done;
  // Goods leave the named shelves first, so a line on the location above them takes what is left.
  const leaving = whole && moved.some((l) => l.location_id) ? [...moved].sort(deepestFirst(db, (l) => l.location_id)) : moved;
  validatePackagesBeforeMove(db, picking, leaving);
  const pkgPrep = prepareValidationPackageData(db, picking, leaving);
  const applied = apply(db, { ...picking, move_ids: leaving }, sign);
  const appliedDone = applied.move_ids ?? leaving;
  let next = write(applied.db ?? applied, 'stock.picking', picking.id, {
    state: 'done', date_done: date, move_ids: appliedDone.map(({ quantity, auto_qty, ...l }) => l),
    package_history_ids: pkgPrep.historyRows, ...queuedDeliveryMail(db, picking), ...queuedDeliverySms(db, picking),
  });
  next = applyPackageValidationUpdates(next, pkgPrep, picking.id);
  // Other operations give back the stock this one took from under their reservation, before a backorder reserves.
  if (outgoing) next = freeTakenReservations(db, next, { company: picking.company_id ?? getActiveCompany() ?? 1, exceptPickingId: picking.id });
  let backorderId = null;
  if (rest.length && createBackorder) {
    // Odoo's _compute_scheduled_date: the earliest date of the moves left (a move without its own date has the transfer's).
    const scheduled = rest.map((l) => l.date ?? picking.scheduled_date).filter(Boolean).sort()[0];
    const res = create(next, 'stock.picking', {
      company_id: picking.company_id ?? 1, picking_type: picking.picking_type,
      picking_type_id: picking.picking_type_id ?? null,
      ...(picking.warehouse_id != null ? { warehouse_id: picking.warehouse_id } : {}),
      ...(picking.move_type ? { move_type: picking.move_type } : {}),
      partner_id: picking.partner_id ?? null, origin: picking.origin ?? '', scheduled_date: scheduled ?? date,
      sale_id: picking.sale_id ?? null, purchase_id: picking.purchase_id ?? null, carrier_id: picking.carrier_id ?? null,
      location_id: picking.location_id ?? null, location_dest_id: picking.location_dest_id ?? null, backorder_id: picking.id, return_of: picking.return_of ?? null, user_id: null, ...(picking.date_deadline ? { date_deadline: picking.date_deadline } : {}), move_ids: rest, state: 'draft',
      ...(picking.owner_id ? { owner_id: picking.owner_id } : {}),
    });
    const createdBo = read(res.db, 'stock.picking', res.id);
    const boMethod = effectivePickingType(res.db, createdBo)?.reservation_method ?? 'at_confirm';
    next = boMethod === 'at_confirm' || !['outgoing', 'internal'].includes(createdBo.picking_type)
      ? reservePicking(res.db, createdBo)
      : write(res.db, 'stock.picking', createdBo.id, { state: 'waiting' });
    backorderId = res.id;
  }
  return { db: next, done: appliedDone, backorderId };
}

const lotKey = (l) => `${l.product_id}|${l.lot_name ?? ''}`;
const returnsOf = (db, picking, excludePickingId = null) => search(db, 'stock.picking')
  .filter((p) => p.return_of === picking.id && p.state !== 'cancel' && p.id !== excludePickingId);

/**
 * Per product, what a done transfer still has to return: its quantities minus those of its other returns. A return is
 * itself returned within what it moved (Odoo 20 `_create_return` on a return, `action_return_all`): each transfer of a
 * chain of returns is limited by its own quantities and its own returns.
 */
export function returnableQty(db, picking, excludePickingId = null) {
  const left = new Map();
  for (const l of picking.move_ids ?? []) left.set(l.product_id, (left.get(l.product_id) ?? 0) + doneQty(l));
  for (const p of returnsOf(db, picking, excludePickingId)) {
    for (const l of p.move_ids ?? []) left.set(l.product_id, (left.get(l.product_id) ?? 0) - (p.state === 'done' ? doneQty(l) : (Number(l.qty) || 0)));
  }
  return left;
}

/** Build the return operation type and returnable move lines for a done transfer. */
export function buildReturnSpec(db, picking, { excludePickingId = null, allowEmpty = false } = {}) {
  if (picking.state !== 'done') throw new Error('Only done transfers can be returned');
  const left = returnableQty(db, picking, excludePickingId);
  const byLot = new Map();
  for (const p of returnsOf(db, picking, excludePickingId)) {
    for (const l of p.move_ids ?? []) {
      byLot.set(lotKey(l), (byLot.get(lotKey(l)) ?? 0) + (p.state === 'done' ? doneQty(l) : (Number(l.qty) || 0)));
    }
  }
  const company = picking.company_id ?? 1;
  const lotNameOf = lotNameLookup(db);
  const move_ids = (picking.move_ids ?? []).map((l) => {
    const moved = doneQty(l);
    const free = Math.max(0, moved - (byLot.get(lotKey(l)) ?? 0));
    byLot.set(lotKey(l), Math.max(0, (byLot.get(lotKey(l)) ?? 0) - moved));
    const qty = Math.max(0, Math.min(free, left.get(l.product_id) ?? 0));
    left.set(l.product_id, (left.get(l.product_id) ?? 0) - qty);
    const lineSource = lineDestination(picking, l) ?? picking.location_dest_id ?? null;
    const destInternal = lineSource ? read(db, 'stock.location', lineSource)?.usage === 'internal' : false;
    const held = destInternal && l.result_package_id && qty > 0 && (db.records['stock.quant'] ?? []).some((q) => (
      (q.company_id ?? 1) === company && q.location_id === lineSource && q.product_id === l.product_id
      && q.package_id === l.result_package_id && (!l.lot_name || lotNameOf(q.lot_id) === l.lot_name) && (Number(q.quantity) || 0) >= qty - 1e-8
    ));
    return {
      product_id: l.product_id, qty, lot_name: l.lot_name ?? '', lot_id: l.lot_id ?? null,
      ...(l.unit_id ? { unit_id: l.unit_id } : {}),
      ...(held ? { package_id: l.result_package_id } : {}),
      // Goods owned by another partner go back as theirs.
      ...(l.owner_id ? { owner_id: l.owner_id } : {}),
      ...(destInternal && lineSource !== picking.location_dest_id ? { location_id: lineSource } : {}),
      ...(Number.isInteger(l.so_line) ? { so_line: l.so_line } : {}),
      ...(Number.isInteger(l.po_line) ? { po_line: l.po_line } : {}),
    };
  }).filter((l) => l.qty > 0);
  if (!move_ids.length && !allowEmpty) throw new Error('Everything in this transfer has already been returned');
  const type = picking.picking_type === 'dropship' ? 'dropship' : picking.picking_type === 'outgoing' ? 'incoming' : picking.picking_type === 'incoming' ? 'outgoing' : 'internal';
  return { type, move_ids };
}

/** Create a draft return transfer from a done transfer, filled or at demand 0 for the UI Return button. */
export function createReturnDraft(db, picking, { zero = false } = {}) {
  const { type, move_ids } = buildReturnSpec(db, picking);
  const lines = zero ? move_ids.map((m) => ({ ...m, qty: 0 })) : move_ids;
  return create(db, 'stock.picking', {
    company_id: picking.company_id ?? 1, picking_type: type, partner_id: picking.partner_id ?? null, origin: `Return of ${picking.name}`, scheduled_date: today(),
    location_id: picking.location_dest_id ?? null, location_dest_id: picking.location_id ?? null, return_of: picking.id, user_id: null,
    sale_id: picking.sale_id ?? null, purchase_id: picking.purchase_id ?? null, move_ids: lines, state: 'draft',
    // Odoo copies the transfer into its return, Assign Owner included.
    ...(picking.owner_id ? { owner_id: picking.owner_id } : {}),
  });
}

/**
 * Reverse a done transfer: what is not returned yet, the other way, ready to process. It stays linked to the
 * order, so validating it takes the quantities back off the order's delivered quantities.
 */
export function returnPicking(db, picking) {
  const res = createReturnDraft(db, picking);
  return { db: reservePicking(res.db, read(res.db, 'stock.picking', res.id)), id: res.id };
}
