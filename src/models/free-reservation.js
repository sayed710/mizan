// Odoo 20 stock.move.line `_free_reservation`: a done move that takes stock other operations had reserved (a quantity
// set beyond the free stock, a scrap, a count, a manufacturing consumption) unreserves those operations, as far as they
// are short, and lets them reserve again what is still free, instead of leaving their reservations above the stock.
import { getActiveCompany, read, setActiveCompany, write } from '../orm.js';
import { childLocationIds } from './location-strategy.js';
import { defaultStockLocationId } from './stock-location.js';
import { applyPackageReservation, clearTransferPlannedLinks, isReusablePackage } from './package-ops.js';
import {
  autoQuantity, freeQty, heldQty, isGoods, joinHeld, partlyHeld, releasePlaces, reservationShortfall, reserveMoveLines,
  reservePicking, shippingPolicy, typedDone, wholePackages,
} from './picking.js';

const EPS = 1e-8;
const RESERVING = ['outgoing', 'internal'];
const recorded = (value) => value !== null && value !== undefined && value !== '';

/**
 * Per product, the company's locations whose stock went down between two states of the database. A product without
 * quants before kept its stock on the product, in the company's stock location.
 */
function takenStock(before, after, company) {
  const sums = (db) => {
    const byProduct = new Map();
    for (const q of db.records['stock.quant'] ?? []) {
      if ((q.company_id ?? 1) !== company) continue;
      const places = byProduct.get(q.product_id) ?? new Map();
      places.set(q.location_id, (places.get(q.location_id) ?? 0) + (Number(q.quantity) || 0));
      byProduct.set(q.product_id, places);
    }
    return byProduct;
  };
  const was = sums(before);
  const now = sums(after);
  const main = defaultStockLocationId(before, company);
  const taken = new Map();
  for (const [productId, places] of now) {
    let had = was.get(productId);
    if (!had) {
      const p = read(before, 'product', productId);
      had = new Map(p && (p.company_id ?? 1) === company ? [[main, Number(p.qty_available) || 0]] : []);
    }
    const lower = [...new Set([...had.keys(), ...places.keys()])].filter((loc) => (places.get(loc) ?? 0) < (had.get(loc) ?? 0) - EPS);
    if (lower.length) taken.set(productId, new Set(lower));
  }
  return taken;
}

/**
 * The operations holding a product where stock was taken, in the order Odoo unreserves them
 * (`_get_outdated_candidate_sort_key`): the transfer of the move itself first, then the latest scheduled, then the
 * newest. Lines whose quantity the user set are left alone, as Odoo leaves picked move lines, and so are manufacturing
 * orders whose consumption of the product is recorded.
 */
function candidates(db, productId, company, places, { exceptPickingId, exceptMoId, first }) {
  const main = defaultStockLocationId(db, company);
  const reach = new Map();
  const touches = (loc) => {
    const at = loc ?? main;
    if (!reach.has(at)) reach.set(at, [...childLocationIds(db, at)].some((id) => places.has(id)));
    return reach.get(at);
  };
  const found = [];
  for (const p of db.records['stock.picking'] ?? []) {
    if (p.id === exceptPickingId || (p.company_id ?? 1) !== company || !RESERVING.includes(p.picking_type) || !['waiting', 'ready'].includes(p.state)) continue;
    const holds = (p.move_ids ?? []).some((l) => l.product_id === productId && !typedDone(l) && heldQty(p, l) > EPS && touches(l.location_id ?? p.location_id));
    if (holds) found.push({ kind: 'picking', id: p.id, date: String(p.scheduled_date ?? ''), first: p.id === first });
  }
  for (const mo of db.records['mrp.production'] ?? []) {
    if (mo.id === exceptMoId || (mo.company_id ?? 1) !== company || !['confirmed', 'progress'].includes(mo.state) || mo.components_availability !== 'available') continue;
    const holds = (mo.move_raw ?? []).some((m) => m.product_id === productId && Number(m.to_consume) > EPS && !recorded(m.consumed));
    if (holds && touches(main)) found.push({ kind: 'mo', id: mo.id, date: String(mo.date_start ?? ''), first: false });
  }
  return found.sort((a, b) => Number(b.first) - Number(a.first) || b.date.localeCompare(a.date) || b.id - a.id);
}

/** A line that says itself how much it holds, so that a transfer can hold some of its lines and not the others. */
function withHeld(db, l, held) {
  if (partlyHeld(l) || !isGoods(db, l)) return l;
  return typedDone(l) ? { ...l, auto_qty: held } : { ...l, quantity: held, auto_qty: held };
}

/** A line without the marks a reservation put on it. */
function unmarked(line) {
  const { auto_qty: _held, ...l } = line;
  if (!autoQuantity(line)) return l;
  const { quantity: _quantity, ...rest } = l;
  return rest;
}

/** A line without what its reservation put on it (picking-actions.js `releasedLine`): its quantity, lot and packages. */
function released(line) {
  const l = unmarked(line);
  if ((l.quantity != null && l.quantity !== '') || (!l.lot_name && !l.package_id && !l.result_package_id)) return l;
  const out = { ...l };
  if (out.lot_name) out.lot_name = '';
  if ('package_id' in out) out.package_id = null;
  if ('result_package_id' in out) out.result_package_id = null;
  return out;
}

/** The packages the lines take whole, and the lines with those going out in their own package and no others. */
function packaged(db, r, marked) {
  const company = r.company_id ?? 1;
  const whole = wholePackages(db, marked.map((l) => ({ ...l, qty: heldQty({ state: 'ready' }, l) })), r.location_id ?? defaultStockLocationId(db, company), company);
  const lines = marked.map((l) => {
    if (!l.package_id || isReusablePackage(db, l.package_id)) return l;
    if (whole.has(l.package_id)) return l.result_package_id ? l : { ...l, result_package_id: l.package_id };
    return l.result_package_id === l.package_id ? { ...l, result_package_id: null } : l;
  });
  return { whole, lines };
}

/** The state and lines of a transfer from lines that each say what they hold. */
function settled(db, picking, marked) {
  const goods = marked.filter((l) => isGoods(db, l) && Number(l.qty) > 0);
  const holds = (l) => (partlyHeld(l) ? Number(l.auto_qty) || 0 : 0);
  if (goods.every((l) => holds(l) >= (Number(l.qty) || 0) - EPS)) return { state: 'ready', move_ids: marked.map(unmarked) };
  if (!goods.some((l) => holds(l) > EPS)) return { state: 'waiting', move_ids: marked.map(unmarked) };
  return { state: shippingPolicy(db, picking) === 'one' ? 'waiting' : 'ready', move_ids: marked };
}

/** Give back what a transfer holds of a product; its other products, and lines the user set, keep what they hold. */
function releasePicking(db, id, productId) {
  const r = read(db, 'stock.picking', id);
  const lines = r.move_ids ?? [];
  const freed = (l) => l.product_id === productId && isGoods(db, l) && !typedDone(l);
  const at = lines.findIndex(freed);
  if (at < 0) return db;
  const given = joinHeld(releasePlaces(lines.filter(freed).map(released))).map((l) => withHeld(db, l, 0));
  const marked = lines.flatMap((l, i) => (i === at ? given : freed(l) ? [] : [withHeld(db, l, heldQty(r, l))]));
  const { lines: move_ids } = packaged(db, r, marked);
  return clearTransferPlannedLinks(write(db, 'stock.picking', id, settled(db, r, move_ids)), r, move_ids);
}

/** Reserve again what is free for a product of a transfer (Odoo's `_action_assign` on the freed moves). */
function reservePickingProduct(db, id, productId) {
  const r = read(db, 'stock.picking', id);
  if (!r || !['waiting', 'ready'].includes(r.state)) return db;
  const lines = r.move_ids ?? [];
  if (lines.every((l) => l.product_id === productId)) return reservePicking(db, r);
  const found = reserveMoveLines(db, { ...r, move_ids: lines.filter((l) => l.product_id === productId) });
  if (!('whole' in found) || !found.move_ids.some((l) => heldQty({ state: 'ready' }, l) > EPS)) return db;
  const now = found.move_ids.map((l) => withHeld(db, l, Number(l.qty) || 0));
  const at = lines.findIndex((l) => l.product_id === productId);
  const marked = lines.flatMap((l, i) => (i === at ? now : l.product_id === productId ? [] : [withHeld(db, l, heldQty(r, l))]));
  const { whole, lines: kept } = packaged(db, r, marked);
  return applyPackageReservation(write(db, 'stock.picking', id, settled(db, r, kept)), id, lines, whole);
}

/** An MO holds its components all together (more.js `availability`): freed, it waits for them again. */
const releaseMo = (db, id) => write(db, 'mrp.production', id, { components_availability: 'waiting' });

function reserveMo(db, id) {
  const mo = read(db, 'mrp.production', id);
  const previous = getActiveCompany();
  setActiveCompany(mo.company_id ?? 1);
  try {
    const free = (mo.move_raw ?? []).every((m) => read(db, 'product', m.product_id)?.type !== 'goods' || freeQty(db, m.product_id, null, mo.id) >= (Number(m.to_consume) || 0) - EPS);
    return free ? write(db, 'mrp.production', id, { components_availability: 'available' }) : db;
  } finally {
    setActiveCompany(previous);
  }
}

/**
 * After a move is done (`before` → `after`), free the reservations its stock was under: for each product whose stock
 * went down where open operations hold it beyond what the stock now covers, unreserve them in Odoo's order until the
 * rest fits, then let them reserve again, the earliest first, whatever is still free (other locations or lots).
 * `exceptPickingId`/`exceptMoId` name the operation that was done; `first` a transfer to unreserve before any other
 * (the transfer a scrap came from, as Odoo puts the move's own transfer first).
 */
export function freeTakenReservations(before, after, { company, exceptPickingId = null, exceptMoId = null, first = null } = {}) {
  const comp = company ?? getActiveCompany() ?? after.settings?.current_company_id ?? 1;
  const taken = takenStock(before, after, comp);
  let db = after;
  for (const [productId, places] of taken) {
    if (read(db, 'product', productId)?.type !== 'goods') continue;
    const allowed = reservationShortfall(before, productId, comp, { exceptPickingId, exceptMoId });
    const over = () => reservationShortfall(db, productId, comp, { exceptPickingId, exceptMoId }) > allowed + EPS;
    if (!over()) continue;
    const freed = [];
    for (const c of candidates(db, productId, comp, places, { exceptPickingId, exceptMoId, first })) {
      db = c.kind === 'mo' ? releaseMo(db, c.id) : releasePicking(db, c.id, productId);
      freed.push(c);
      if (!over()) break;
    }
    for (const c of freed.reverse()) db = c.kind === 'mo' ? reserveMo(db, c.id) : reservePickingProduct(db, c.id, productId);
  }
  return db;
}
