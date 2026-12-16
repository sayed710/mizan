// Transfer operations: availability/reservation, validation of done quantities with backorders, and returns.
import { queuedDeliveryMail } from './delivery-mail.js';
import { create, getActiveCompany, read, search, write } from '../orm.js';
import { addDays, dayOf, today } from './common.js';
import { lineToStockQty } from './uom.js';
import { defaultStockLocationId, effectivePickingType } from './stock-location.js';
import { childLocationIds, pastRemoval, removalOrder } from './location-strategy.js';
import { lineDestination } from './putaway.js';

const doneQty = (l) => (l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0);
const isGoods = (db, l) => read(db, 'product', l.product_id)?.type === 'goods';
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
  const location = defaultStockLocationId(db, company);
  const places = childLocationIds(db, location);
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId);
  const usable = quants.filter((q) => (q.company_id ?? 1) === company && places.has(q.location_id) && !(q.lot_id && pastRemoval(db, q.lot_id)));
  const onHand = quants.length ? usable.reduce((sum, q) => sum + q.quantity, 0)
    : company === (read(db, 'product', productId)?.company_id ?? 1) ? Number(read(db, 'product', productId)?.qty_available) || 0 : 0;
  if (quants.length) {
    const allocation = quantReservationMap(db, productId, company, { exceptPickingId, exceptMoId });
    const held = usable.reduce((sum, q) => sum + (allocation.get(q.id) || 0), 0);
    return Math.min(onHand, Number(read(db, 'product', productId)?.qty_available) || 0) - held;
  }
  const reserved = (db.records['stock.picking'] ?? []).filter((p) => p.id !== exceptPickingId && (p.company_id ?? 1) === company && ['outgoing', 'internal'].includes(p.picking_type) && p.state === 'ready' && (p.location_id ?? location) === location)
    .flatMap((p) => p.move_ids ?? []).filter((m) => m.product_id === productId).reduce((sum, m) => sum + (Number(m.qty) || 0), 0);
  const components = (db.records['mrp.production'] ?? []).filter((mo) => mo.id !== exceptMoId && (mo.company_id ?? 1) === company && ['confirmed', 'progress'].includes(mo.state) && mo.components_availability === 'available')
    .flatMap((mo) => mo.move_raw ?? []).filter((m) => m.product_id === productId).reduce((sum, m) => sum + (Number(m.to_consume) || 0), 0);
  return Math.min(onHand, Number(read(db, 'product', productId)?.qty_available) || 0) - reserved - components;
}

/**
 * Assign each open reservation once to matching company, location and lot quants. A reserved line without its own
 * location holds stock of the source itself before that of the shelves below it.
 */
export function quantReservationMap(db, productId, company, { exceptPickingId = null, exceptMoId = null } = {}) {
  const product = read(db, 'product', productId);
  const defaultLocation = defaultStockLocationId(db, company);
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId && (q.company_id ?? 1) === company).sort((a, b) => a.id - b.id);
  const reserved = new Map(quants.map((q) => [q.id, 0]));
  if (!quants.length) return reserved;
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
    if (picking.id === exceptPickingId || (picking.company_id ?? 1) !== company || picking.state !== 'ready' || !['outgoing', 'internal'].includes(picking.picking_type)) continue;
    const date = picking.scheduled_date || today();
    for (const line of picking.move_ids ?? []) if (line.product_id === productId) demands.push({ qty: Number(line.qty) || 0, location: line.location_id ?? picking.location_id ?? defaultLocation, place: line.location_id || null, lot: ['lot', 'serial'].includes(product?.tracking) ? line.lot_name : null, packageId: line.package_id || null, date });
  }
  for (const mo of db.records['mrp.production'] ?? []) {
    if (mo.id === exceptMoId || (mo.company_id ?? 1) !== company || !['confirmed', 'progress'].includes(mo.state) || mo.components_availability !== 'available') continue;
    for (const line of mo.move_raw ?? []) if (line.product_id === productId) demands.push({ qty: Number(line.to_consume) || 0, location: defaultLocation, lot: null, packageId: null, date: today() });
  }
  const deepest = deepestFirst(db, (d) => d.place);
  demands.sort((a, b) => constraints(b.lot, b.packageId, b.place) - constraints(a.lot, a.packageId, a.place) || deepest(a, b));
  for (const demand of demands) {
    let left = demand.qty;
    for (const q of orderedFor(demand.location)) {
      if (demand.lot && lotNameOf(q.lot_id) !== demand.lot) continue;
      if (demand.packageId && (q.package_id || null) !== demand.packageId) continue;
      if (!demand.lot && q.lot_id && pastRemoval(db, q.lot_id, demand.date)) continue;
      const take = Math.min(left, Math.max(0, q.quantity - reserved.get(q.id)));
      reserved.set(q.id, reserved.get(q.id) + take); left -= take;
      if (left <= 1e-8) break;
    }
  }
  return reserved;
}

/** Quantities on MTO moves must be supplied by this sale's own procurement. */
function procurementAvailable(db, picking, line) {
  if (!picking.sale_id || picking.return_of || !['outgoing', 'internal'].includes(picking.picking_type) || !Number.isInteger(line.so_line)) return Infinity;
  const order = read(db, 'sale.order', picking.sale_id);
  const saleLine = order?.order_line?.[line.so_line];
  const product = read(db, 'product', line.product_id);
  const route = line.procurement_route ?? product?.route;
  if (!saleLine || !['mto_buy', 'mto_make'].includes(route)) return Infinity;
  const supplied = route === 'mto_buy'
    ? (db.records['purchase.order'] ?? []).filter((po) => po.sale_id === order.id && po.state === 'purchase').flatMap((po) => po.order_line ?? [])
      .filter((l) => l.so_line === line.so_line && l.product_id === product.id)
      .reduce((sum, l) => sum + lineToStockQty(db, { ...l, qty: Number(l.qty_delivered) || 0 }, product), 0)
    : (db.records['mrp.production'] ?? []).filter((mo) => mo.sale_id === order.id && mo.so_line === line.so_line && mo.state === 'done').reduce((sum, mo) => sum + Number(mo.product_qty || 0), 0);
  const delivered = lineToStockQty(db, { ...saleLine, qty: Number(saleLine.qty_delivered) || 0 }, product);
  return Math.max(0, supplied - delivered);
}

/** Allocate constrained lines (lot, package, location) first, then unrestricted demand from non-past-removal stock. */
function pickingShortage(db, picking, moveLines) {
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const defaultLocation = defaultStockLocationId(db, company);
  const source = picking.location_id ?? defaultLocation;
  const date = picking.scheduled_date || today();
  const demands = new Map();
  for (const l of moveLines.filter((l) => isGoods(db, l))) {
    const lotName = ['lot', 'serial'].includes(read(db, 'product', l.product_id)?.tracking) ? l.lot_name : null;
    const package_id = l.package_id || null;
    const location_id = l.location_id || null;
    const key = `${l.product_id}|${lotName || ''}|${package_id || ''}|${location_id || ''}`;
    const demand = demands.get(key) ?? { product_id: l.product_id, lot_name: lotName, package_id, location_id, places: location_id ? childLocationIds(db, location_id) : null, qty: 0 };
    demand.qty += Number(l.qty) || 0; demands.set(key, demand);
  }
  const deepest = deepestFirst(db, (d) => d.location_id);
  const lines = [...demands.values()].sort((a, b) => constraints(b.lot_name, b.package_id, b.location_id) - constraints(a.lot_name, a.package_id, a.location_id) || deepest(a, b));
  const sourcePlaces = childLocationIds(db, source);
  const state = new Map();
  const stateFor = (productId) => {
    if (state.has(productId)) return state.get(productId);
    const all = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === productId);
    if (!all.length) {
      const entry = { quantBased: false, unquantFree: source === defaultLocation ? Math.max(0, freeQty(db, productId, picking.id)) : 0 };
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
        past: q.lot_id ? pastRemoval(db, q.lot_id, date) : false,
        free: Math.max(0, q.quantity - (reserved.get(q.id) || 0)),
      }));
    const entry = { quantBased: true, buckets };
    state.set(productId, entry);
    return entry;
  };
  let allocated = 0, short = null;
  for (const line of lines) {
    const st = stateFor(line.product_id);
    let take = 0;
    if (!st.quantBased) {
      const avail = line.lot_name ? 0 : st.unquantFree;
      take = Math.min(Math.max(0, line.qty), avail);
      st.unquantFree -= take;
    } else {
      let left = Math.max(0, line.qty);
      for (const b of line.places ? [...st.buckets].sort(ownFirst(line.location_id, (x) => x.locationId)) : st.buckets) {
        if (line.lot_name ? b.lotName !== line.lot_name : b.past) continue;
        if (line.package_id && b.packageId !== line.package_id) continue;
        if (line.places && !line.places.has(b.locationId)) continue;
        const used = Math.min(left, b.free);
        b.free -= used;
        left -= used;
        take += used;
        if (left <= 1e-8) break;
      }
    }
    allocated += take;
    if (line.qty > take + 1e-8 && !short) short = line;
  }
  return { short, allocated };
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
    return out;
  });
}

/**
 * One line again for what a reservation split over several places: each split line drops its place and joins the line
 * it only differed from by quantity (an Odoo move keeps one demand, however many move lines reserve it). A line whose
 * done quantity was entered stays as it is.
 */
export function releasePlaces(lines) {
  const out = [];
  const byKey = new Map();
  for (const l of lines) {
    const { location_id, ...line } = l;
    if (line.quantity != null && line.quantity !== '') { out.push(l); continue; }
    const { qty, ...rest } = line;
    const key = JSON.stringify(Object.entries(rest).filter(([, v]) => v != null && v !== '').sort(([a], [b]) => (a < b ? -1 : 1)));
    const at = location_id ? byKey.get(key) : undefined;
    if (at !== undefined) { out[at] = { ...out[at], qty: (Number(out[at].qty) || 0) + (Number(qty) || 0) }; continue; }
    if (location_id) byKey.set(key, out.length);
    out.push(line);
  }
  return out;
}

/** Packages whose whole content at `source` the lines take. */
function wholePackages(db, lines, source, company) {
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

function reserveMoveLines(db, picking) {
  const lines = picking.move_ids ?? [];
  if (!['outgoing', 'internal'].includes(picking.picking_type)) return { available: true, move_ids: lines };
  if (pickingAvailability(db, picking) !== 'available') return { available: false, move_ids: lines };
  const type = effectivePickingType(db, picking);
  const assignLots = !(type && !type.use_existing_lots && !picking.return_of);
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const source = picking.location_id ?? defaultStockLocationId(db, company);
  const sourcePlaces = childLocationIds(db, source);
  const lotNameOf = lotNameLookup(db);
  const replacements = new Map();
  const deepest = deepestFirst(db, ({ l }) => l.location_id);
  const productIds = [...new Set(lines.filter((l) => isGoods(db, l) && Number(l.qty) > 0).map((l) => l.product_id))];
  const date = picking.scheduled_date || today();
  for (const productId of productIds) {
    const product = read(db, 'product', productId);
    const isTracked = ['lot', 'serial'].includes(product?.tracking);
    const sourceQuants = (db.records['stock.quant'] ?? [])
      .filter((q) => q.product_id === productId && (q.company_id ?? 1) === company && sourcePlaces.has(q.location_id))
      .sort((a, b) => a.id - b.id);
    if (!sourceQuants.length) continue;
    const reservedByOthers = quantReservationMap(db, productId, company, { exceptPickingId: picking.id });
    const ordered = removalOrder(db, productId, source, sourceQuants);
    const free = new Map(ordered.map((q) => [q.id, Math.max(0, q.quantity - (reservedByOthers.get(q.id) || 0))]));
    const indexed = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.product_id === productId && Number(l.qty) > 0);
    const constrainedFirst = [
      ...indexed.filter(({ l }) => (isTracked && l.lot_name) || l.package_id || l.location_id).sort(deepest),
      ...indexed.filter(({ l }) => !((isTracked && l.lot_name) || l.package_id || l.location_id)),
    ];
    for (const { l, i } of constrainedFirst) {
      const wantLot = isTracked && l.lot_name ? l.lot_name : null;
      const wantPkg = l.package_id || null;
      const wantPlaces = l.location_id ? childLocationIds(db, l.location_id) : null;
      let left = Number(l.qty) || 0;
      const chunks = [];
      for (const q of wantPlaces ? [...ordered].sort(ownFirst(l.location_id, (x) => x.location_id)) : ordered) {
        if (wantLot && lotNameOf(q.lot_id) !== wantLot) continue;
        if (wantPkg && (q.package_id || null) !== wantPkg) continue;
        if (wantPlaces && !wantPlaces.has(q.location_id)) continue;
        if (!wantLot && q.lot_id && pastRemoval(db, q.lot_id, date)) continue;
        const avail = free.get(q.id) || 0;
        if (avail <= 1e-8) continue;
        const take = Math.min(left, avail);
        free.set(q.id, avail - take);
        left -= take;
        const lotName = isTracked && assignLots ? (wantLot ?? lotNameOf(q.lot_id)) : null;
        const pkgId = q.package_id || null;
        // A source without shelves needs no place on its lines: all its stock is in one location.
        const locationId = sourcePlaces.size > 1 ? q.location_id : null;
        const prev = chunks.at(-1);
        if (prev && prev.lotName === lotName && prev.packageId === pkgId && prev.locationId === locationId) prev.qty += take;
        else chunks.push({ qty: take, lotName, packageId: pkgId, locationId });
        if (left <= 1e-8) break;
      }
      if (left <= 1e-8 && (chunks.length > 1 || chunks.some((c) => c.lotName || c.packageId || c.locationId))) {
        replacements.set(i, splitReservedLine(l, chunks, isTracked && assignLots && product.tracking === 'serial'));
      }
    }
  }
  let move_ids = replacements.size ? lines.flatMap((l, i) => replacements.get(i) ?? [l]) : lines;
  const whole = wholePackages(db, move_ids, source, company);
  if (whole.size) move_ids = move_ids.map((l) => (whole.has(l.package_id) && !l.result_package_id ? { ...l, result_package_id: l.package_id } : l));
  return { available: true, move_ids };
}

/** Mark as To Do / Check Availability: ready when the stock is there (assigning reserved lots), otherwise waiting. */
export function reservePicking(db, picking) {
  if (!['draft', 'waiting', 'ready'].includes(picking.state)) throw new Error('Only open transfers can be reserved');
  if (!(picking.move_ids ?? []).length) throw new Error('Add at least one product to the transfer');
  const { available, move_ids } = reserveMoveLines(db, picking);
  const state = available ? 'ready' : 'waiting';
  const movesChanged = JSON.stringify(move_ids) !== JSON.stringify(picking.move_ids ?? []);
  if (picking.state === state && !movesChanged) return db;
  return write(db, 'stock.picking', picking.id, { state, ...(movesChanged ? { move_ids } : {}) });
}

/** Whether `picking` should auto-reserve on `at` according to its operation type's reservation policy. */
export function shouldAutoReserve(db, picking, at = today()) {
  if (!['outgoing', 'internal'].includes(picking.picking_type)) return true;
  if (picking.move_orig_picking_id && read(db, 'stock.picking', picking.move_orig_picking_id)?.state !== 'done') return false;
  const type = effectivePickingType(db, picking);
  const method = type?.reservation_method ?? 'at_confirm';
  if (method === 'at_confirm') return true;
  if (method === 'manual' || !picking.scheduled_date) return false;
  const days = (Number(picking.priority) > 0 ? type.reservation_days_before_priority : type.reservation_days_before) ?? 0;
  return at >= addDays(dayOf(picking.scheduled_date), -(Number(days) || 0));
}

/** Scheduled job: reserve waiting transfers whose type reserves automatically and whose reservation date has come (Odoo's scheduler).
 * `tolerant` wraps each reservation, so the scheduler skips one that fails and reserves the others. */
export function reserveDueTransfers(db, at = today(), tolerant = (step) => step) {
  const candidates = (db.records['stock.picking'] ?? [])
    .filter((p) => p.state === 'waiting' && ['outgoing', 'internal'].includes(p.picking_type) && (p.move_ids ?? []).length > 0)
    .filter((p) => shouldAutoReserve(db, p, at))
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0) || (a.scheduled_date ?? '').localeCompare(b.scheduled_date ?? '') || a.id - b.id);
  const reserveOne = tolerant(function reserveDueTransfer(acc, id) {
    const current = read(acc, 'stock.picking', id);
    return current?.state === 'waiting' ? reservePicking(acc, current) : acc;
  });
  return candidates.reduce((acc, p) => reserveOne(acc, p.id), db);
}

/**
 * Validate with the done quantities (a line's `quantity`, else its demand). Anything left becomes a backorder
 * transfer when policy (or `backorder` for 'ask') wants one; otherwise the rest is dropped. Returns { db, done, backorderId }.
 * `apply(db, picking, sign)` moves stock and may return { db, move_ids } to supply updated done lines.
 */
export function validatePicking(db, picking, { backorder, apply, date = today() }) {
  if (!['ready', 'waiting', 'draft'].includes(picking.state)) throw new Error('This transfer is already processed');
  const lines = picking.move_ids ?? [];
  const done = lines.map((l) => ({ ...l, qty: doneQty(l) })).filter((l) => l.qty > 0);
  if (!done.length) throw new Error('Set the quantities done before validating (or cancel the transfer)');
  if (lines.some((l) => doneQty(l) < 0)) throw new Error('Quantities cannot be negative');
  if (done.some((l) => l.qty > procurementAvailable(db, picking, l) + 1e-8)) throw new Error('The order replenishment must be received or produced before delivery');
  const rest = releasePlaces(lines.map(({ result_package_id: _rp, location_dest_id: _ld, ...l }) => ({ ...l, qty: (Number(l.qty) || 0) - doneQty(l), quantity: null })).filter((l) => l.qty > 0));
  const policy = effectivePickingType(db, picking)?.create_backorder ?? 'ask';
  const createBackorder = policy === 'always' ? true
    : policy === 'never' ? false
      : backorder !== undefined ? backorder
        : !rest.length || typeof confirm !== 'function' || confirm('Create a backorder for the remaining quantities?');
  const sign = picking.picking_type === 'incoming' ? 1 : picking.picking_type === 'outgoing' ? -1 : 0;
  // Stock reserved for other transfers or manufacturing orders cannot be shipped by this one.
  if (sign < 0 || picking.picking_type === 'internal') {
    const { short } = pickingShortage(db, picking, done);
    if (short && short.lot_name && ['lot', 'serial'].includes(read(db, 'product', short.product_id)?.tracking) && !(db.records['stock.lot'] ?? []).some((lot) => lot.name === short.lot_name && lot.product_id === short.product_id && (lot.company_id ?? 1) === (picking.company_id ?? 1))) throw new Error(`Lot ${short.lot_name} is not in stock`);
    if (short?.location_id) throw new Error(`Not enough free stock for ${read(db, 'product', short.product_id)?.name ?? 'a product'} in ${read(db, 'stock.location', short.location_id)?.name ?? 'its location'}: use Unreserve and Check Availability to take it from other locations`);
    if (short) throw new Error(`Not enough free stock for ${read(db, 'product', short.product_id)?.name ?? 'a product'}: the rest is reserved for other operations`);
  }
  // A package keeps its name only when all of it leaves; a part of it arrives loose.
  const whole = sign > 0 ? null : wholePackages(db, done, picking.location_id ?? defaultStockLocationId(db, picking.company_id ?? 1), picking.company_id ?? 1);
  const moved = whole ? done.map((l) => (l.package_id && l.result_package_id === l.package_id && !whole.has(l.package_id) ? { ...l, result_package_id: null } : l)) : done;
  // Goods leave the named shelves first, so a line on the location above them takes what is left.
  const leaving = whole && moved.some((l) => l.location_id) ? [...moved].sort(deepestFirst(db, (l) => l.location_id)) : moved;
  const applied = apply(db, { ...picking, move_ids: leaving }, sign);
  const appliedDone = applied.move_ids ?? leaving;
  let next = write(applied.db ?? applied, 'stock.picking', picking.id, {
    state: 'done', date_done: date, move_ids: appliedDone.map(({ quantity, ...l }) => l), ...queuedDeliveryMail(db, picking),
  });
  let backorderId = null;
  if (rest.length && createBackorder) {
    // Odoo's _compute_scheduled_date: the earliest date of the moves left (a move without its own date has the transfer's).
    const scheduled = rest.map((l) => l.date ?? picking.scheduled_date).filter(Boolean).sort()[0];
    const res = create(next, 'stock.picking', {
      company_id: picking.company_id ?? 1, picking_type: picking.picking_type,
      picking_type_id: picking.picking_type_id ?? null,
      ...(picking.warehouse_id != null ? { warehouse_id: picking.warehouse_id } : {}),
      partner_id: picking.partner_id ?? null, origin: picking.origin ?? '', scheduled_date: scheduled ?? date,
      sale_id: picking.sale_id ?? null, purchase_id: picking.purchase_id ?? null, carrier_id: picking.carrier_id ?? null,
      location_id: picking.location_id ?? null, location_dest_id: picking.location_dest_id ?? null, backorder_id: picking.id, return_of: picking.return_of ?? null, move_ids: rest, state: 'draft',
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

/** Per product, what a done transfer still has to return: its quantities minus those of its other returns. */
export function returnableQty(db, picking) {
  const left = new Map();
  for (const l of picking.move_ids ?? []) left.set(l.product_id, (left.get(l.product_id) ?? 0) + (Number(l.qty) || 0));
  for (const l of returnsOf(db, picking).flatMap((p) => p.move_ids ?? [])) left.set(l.product_id, (left.get(l.product_id) ?? 0) - (Number(l.qty) || 0));
  return left;
}
const returnsOf = (db, picking) => search(db, 'stock.picking').filter((p) => p.return_of === picking.id && p.state !== 'cancel');

/**
 * Reverse a done transfer: what is not returned yet, the other way, ready to process. It stays linked to the
 * order, so validating it takes the quantities back off the order's delivered quantities.
 */
export function returnPicking(db, picking) {
  if (picking.state !== 'done') throw new Error('Only done transfers can be returned');
  if (picking.return_of) throw new Error('A return cannot be returned; create a new transfer instead');
  const left = returnableQty(db, picking);
  // What earlier returns took, by product and lot, so a lot that was returned is not offered again.
  const byLot = new Map();
  for (const l of returnsOf(db, picking).flatMap((p) => p.move_ids ?? [])) byLot.set(lotKey(l), (byLot.get(lotKey(l)) ?? 0) + (Number(l.qty) || 0));
  const company = picking.company_id ?? 1;
  const lotNameOf = lotNameLookup(db);
  const move_ids = (picking.move_ids ?? []).map((l) => {
    const free = Math.max(0, (Number(l.qty) || 0) - (byLot.get(lotKey(l)) ?? 0));
    byLot.set(lotKey(l), Math.max(0, (byLot.get(lotKey(l)) ?? 0) - (Number(l.qty) || 0)));
    const qty = Math.max(0, Math.min(free, left.get(l.product_id) ?? 0));
    left.set(l.product_id, (left.get(l.product_id) ?? 0) - qty);
    const lineSource = lineDestination(picking, l) ?? picking.location_dest_id ?? null;
    const destInternal = lineSource ? read(db, 'stock.location', lineSource)?.usage === 'internal' : false;
    let package_id = null;
    if (destInternal && l.result_package_id && qty > 0) {
      const held = (db.records['stock.quant'] ?? []).some((q) => (
        (q.company_id ?? 1) === company
        && q.location_id === lineSource
        && q.product_id === l.product_id
        && q.package_id === l.result_package_id
        && (!l.lot_name || lotNameOf(q.lot_id) === l.lot_name)
        && (Number(q.quantity) || 0) >= qty - 1e-8
      ));
      if (held) package_id = l.result_package_id;
    }
    return {
      product_id: l.product_id,
      qty,
      lot_name: l.lot_name ?? '',
      lot_id: l.lot_id ?? null,
      ...(package_id ? { package_id } : {}),
      // The goods come back from where this transfer put them, not from other stock of the same location.
      ...(destInternal && lineSource !== picking.location_dest_id ? { location_id: lineSource } : {}),
      ...(Number.isInteger(l.so_line) ? { so_line: l.so_line } : {}),
      ...(Number.isInteger(l.po_line) ? { po_line: l.po_line } : {}),
    };
  }).filter((l) => l.qty > 0);
  if (!move_ids.length) throw new Error('Everything in this transfer has already been returned');
  const type = picking.picking_type === 'dropship' ? 'dropship' : picking.picking_type === 'outgoing' ? 'incoming' : picking.picking_type === 'incoming' ? 'outgoing' : 'internal';
  const res = create(db, 'stock.picking', {
    company_id: picking.company_id ?? 1, picking_type: type, partner_id: picking.partner_id ?? null, origin: `Return of ${picking.name}`, scheduled_date: today(),
    location_id: picking.location_dest_id ?? null, location_dest_id: picking.location_id ?? null, return_of: picking.id,
    sale_id: picking.sale_id ?? null, purchase_id: picking.purchase_id ?? null, move_ids, state: 'draft',
  });
  return { db: reservePicking(res.db, read(res.db, 'stock.picking', res.id)), id: res.id };
}
