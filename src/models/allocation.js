// Allocation Report (Odoo 20 Reception Report): link waiting deliveries/internal transfers to incoming/internal transfers.
import { read, write } from '../orm.js';
import { ACTIVE, pendingSource } from './allocation-source.js';
import { childLocationIds } from './location-strategy.js';
import { applyPackageReservation, isReusablePackage } from './package-ops.js';
import {
  autoQuantity, doneQty, heldQty, isGoods, joinHeld, partlyHeld, releasePlaces,
  reserveMoveLines, reservePicking, shippingPolicy, typedDone, wholePackages,
} from './picking.js';
import { lineDestination } from './putaway.js';
import {
  defaultStockLocationId, effectivePickingType, locationWarehouseId, mainWarehouse, showAllocationReport,
} from './stock-location.js';
import { stockUomId, uomForLegacy } from './uom.js';

const EPS = 1e-8;
const OPEN = ['waiting', 'ready'];
const RESERVING = ['outgoing', 'internal'];
const SOURCES = ['incoming', 'internal'];
const MAX_NEEDS = 80;

const waitsPredecessor = (db, p) => p.move_orig_picking_id != null && read(db, 'stock.picking', p.move_orig_picking_id)?.state !== 'done';

/** Ancestor ids in `picking`'s backorder chain, including `picking.id` itself. */
function ancestorIds(db, picking) {
  const ids = new Set();
  for (let cur = picking; cur && !ids.has(cur.id); cur = cur.backorder_id ? read(db, 'stock.picking', cur.backorder_id) : null) {
    ids.add(cur.id);
  }
  return ids;
}

/** All non-cancelled transfers in the backorder tree containing `src`. */
export function backorderChain(db, src) {
  if (!src) return [];
  let root = src;
  const seenUp = new Set([src.id]);
  while (root.backorder_id && !seenUp.has(root.backorder_id)) {
    const parent = read(db, 'stock.picking', root.backorder_id);
    if (!parent) break;
    seenUp.add(parent.id);
    root = parent;
  }
  const all = db?.records?.['stock.picking'] ?? [];
  const out = [];
  const queue = [root];
  const seenDown = new Set([root.id]);
  while (queue.length) {
    const cur = queue.shift();
    if (cur.state !== 'cancel') out.push(cur);
    for (const child of all.filter((p) => p.backorder_id === cur.id && !seenDown.has(p.id)).sort((a, b) => a.id - b.id)) {
      seenDown.add(child.id);
      queue.push(child);
    }
  }
  return out;
}

/** Effective planned/done quantity of `picking` for `productId` (draft lines count 0). */
export function sourceProductQty(picking, productId) {
  if (!picking || picking.state === 'cancel' || picking.state === 'draft') return 0;
  return (picking.move_ids ?? []).filter((l) => l.product_id === productId)
    .reduce((sum, l) => sum + (picking.state === 'done' ? doneQty(l) : (Number(l.qty) || 0)), 0);
}

/** Quantity of `productId` on deliveries linked to `sourceIds`; what was already shipped keeps its share. */
function linkedQty(db, productId, sourceIds, pickings = db.records['stock.picking'] ?? []) {
  return pickings.filter((p) => p.state !== 'cancel').reduce((sum, p) => sum + (p.move_ids ?? [])
    .filter((l) => l.product_id === productId && sourceIds.has(l.allocated_from))
    .reduce((x, l) => x + (p.state === 'done' ? doneQty(l) : Number(l.qty) || 0), 0), 0);
}

/** What the source's whole backorder chain brings of `productId`, less what is linked to it. */
function chainRoom(db, source, productId) {
  const chain = backorderChain(db, source);
  return chain.reduce((sum, p) => sum + sourceProductQty(p, productId), 0) - linkedQty(db, productId, new Set(chain.map((p) => p.id)));
}

function warehouseOfSource(db, src) {
  const company = src.company_id ?? 1;
  if (src.location_dest_id) {
    const wh = locationWarehouseId(db, read(db, 'stock.location', src.location_dest_id));
    if (wh) return wh;
  }
  if (src.warehouse_id) return src.warehouse_id;
  const typeWh = src.picking_type_id ? read(db, 'stock.picking.type', src.picking_type_id)?.warehouse_id : null;
  return typeWh ?? mainWarehouse(db, company)?.id ?? null;
}

function warehouseOfNeed(db, out, line) {
  const company = out.company_id ?? 1;
  const fromLoc = line?.location_id ?? out.location_id;
  if (fromLoc) {
    const wh = locationWarehouseId(db, read(db, 'stock.location', fromLoc));
    if (wh) return wh;
  }
  if (out.warehouse_id) return out.warehouse_id;
  const typeWh = out.picking_type_id ? read(db, 'stock.picking.type', out.picking_type_id)?.warehouse_id : null;
  return typeWh ?? mainWarehouse(db, company)?.id ?? null;
}

const normalizeIds = (ids) => [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter((x) => Number.isInteger(x) && x > 0))];

function validateSourceSet(db, rawIds) {
  const ids = normalizeIds(rawIds);
  if (!ids.length) return { reason: 'No transfer selected', sources: [] };
  const sources = ids.map((id) => read(db, 'stock.picking', id)).filter(Boolean);
  if (sources.length !== ids.length) return { reason: 'Transfer not found', sources: [] };
  if (sources.some((p) => p.state === 'cancel')) return { reason: 'This report cannot be used for cancelled transfers', sources };
  if (sources.some((p) => !SOURCES.includes(p.picking_type))) return { reason: 'This report can only be used for incoming or internal transfers', sources };
  const allDone = sources.every((p) => p.state === 'done');
  const noneDone = sources.every((p) => p.state !== 'done');
  if (!allDone && !noneDone) return { reason: 'This report cannot be used for done and not done transfers at the same time', sources };
  if (new Set(sources.map((p) => p.company_id ?? 1)).size > 1) return { reason: 'All selected transfers must belong to the same company', sources };
  return { reason: null, allDone, sources };
}

function lineAssignment(db, out, line, sourceSet, allDone) {
  const qty = Number(line.qty) || 0;
  const held = heldQty(out, line);
  const unreserved = Math.max(0, qty - held);
  const pending = pendingSource(db, line);
  if (!allDone) {
    const assignedToUs = Boolean(pending && sourceSet.has(pending.id)) && unreserved > EPS;
    if (assignedToUs) return { demand: qty, reserved: held, assigned: unreserved };
    if (!pending && unreserved > EPS) return { demand: qty, reserved: held, assigned: 0 };
    return null;
  }
  const assignedToUs = sourceSet.has(line.allocated_from) && (held > EPS || !pending);
  const assignedToOther = Boolean(pending && !sourceSet.has(pending.id))
    || (Boolean(line.allocated_from) && !sourceSet.has(line.allocated_from) && held > EPS);
  if (assignedToUs) return { demand: qty, reserved: held, assigned: held > EPS ? Math.min(qty, held) : qty };
  return assignedToOther ? null : { demand: qty, reserved: held, assigned: 0 };
}

function productNeeds(db, sources, prodId, allDone) {
  const sourceSet = new Set(sources.map((s) => s.id));
  const company = sources[0].company_id ?? 1;
  const whs = new Set(sources.filter((s) => (s.move_ids ?? []).some((l) => l.product_id === prodId)).map((s) => warehouseOfSource(db, s)));
  const outTransfers = (db.records['stock.picking'] ?? []).filter((p) => OPEN.includes(p.state) && (p.company_id ?? 1) === company
    && RESERVING.includes(p.picking_type) && !sourceSet.has(p.id) && !waitsPredecessor(db, p)
    && !(p.move_orig_picking_id != null && sourceSet.has(p.move_orig_picking_id)) && !(p.return_of != null && sourceSet.has(p.return_of)));
  const needs = [];
  for (const out of outTransfers) {
    let demand = 0, reserved = 0, assigned = 0;
    for (const l of out.move_ids ?? []) {
      if (l.product_id !== prodId || (Number(l.qty) || 0) <= EPS || !whs.has(warehouseOfNeed(db, out, l))) continue;
      const hit = lineAssignment(db, out, l, sourceSet, allDone);
      if (!hit) continue;
      demand += hit.demand; reserved += hit.reserved; assigned += hit.assigned;
    }
    if (demand <= EPS) continue;
    needs.push({
      picking: out, sourceOrder: out.sale_id ? read(db, 'sale.order', out.sale_id) : null, origin: out.origin ?? '',
      partner: out.partner_id ? read(db, 'res.partner', out.partner_id) : null,
      date: out.scheduled_date ?? '', priority: Number(out.priority) || 0, demand, reserved, assigned,
    });
  }
  return needs.sort((a, b) => Number(b.assigned > EPS) - Number(a.assigned > EPS)
    || b.priority - a.priority || (a.date || '9999-12-31').localeCompare(b.date || '9999-12-31') || a.picking.id - b.picking.id);
}

/** Allocation report for one or more incoming/internal transfers of the same kind (done or not done), or of one product. */
export function allocationReport(db, ids, productId = null) {
  const { reason, allDone, sources } = validateSourceSet(db, ids);
  if (reason) return { reason, sources, products: [] };
  const seenProds = [];
  for (const s of sources) {
    for (const l of s.move_ids ?? []) {
      if (l.product_id && (!productId || l.product_id === productId) && !seenProds.includes(l.product_id) && isGoods(db, l)) seenProds.push(l.product_id);
    }
  }
  const sourceIds = new Set(sources.map((s) => s.id));
  const shippedPickings = (db.records['stock.picking'] ?? []).filter((p) => p.state === 'done');
  const products = seenProds.map((prodId) => {
    const product = read(db, 'product', prodId);
    const uomId = stockUomId(db, product);
    const uomName = (uomId ? read(db, 'uom.uom', uomId)?.name : uomForLegacy(db, product?.uom || 'unit')?.name) ?? product?.uom ?? '';
    const total = sources.reduce((sum, s) => sum + sourceProductQty(s, prodId), 0);
    const allNeeds = productNeeds(db, sources, prodId, allDone);
    const assigned = allNeeds.reduce((sum, n) => sum + n.assigned, 0) + linkedQty(db, prodId, sourceIds, shippedPickings);
    const free = Math.max(0, total - assigned);
    let rem = free;
    const needs = allNeeds.slice(0, MAX_NEEDS).map((n) => {
      const unassigned = allDone ? Math.max(0, n.demand - n.assigned) : Math.max(0, n.demand - n.reserved - n.assigned);
      const canAssign = Math.min(unassigned, rem);
      rem -= canAssign;
      return { ...n, canAssign, hidden: n.assigned <= EPS && canAssign <= EPS };
    });
    const warehouseId = warehouseOfSource(db, sources.find((s) => (s.move_ids ?? []).some((l) => l.product_id === prodId)) ?? sources[0]);
    return { product, uomName, warehouseId, total, assigned, free, needs };
  });
  return { reason: null, allDone, sources, warehouseId: warehouseOfSource(db, sources[0]), products };
}

/** Whether the 'Allocation' button should be shown for `pickings` (all incoming/internal with Show Allocation on). */
export function hasAllocationButton(db, pickings) {
  const list = (pickings ?? []).filter((p) => p?.id && p.state !== 'cancel');
  if (!list.length || list.some((p) => !SOURCES.includes(p.picking_type))) return false;
  if (list.some((p) => !showAllocationReport(db, effectivePickingType(db, p)))) return false;
  const rep = allocationReport(db, list.map((p) => p.id));
  if (rep.reason) return false;
  return rep.products.some((p) => p.needs.length > 0);
}

/** Whether anything is currently allocated to `picking` (including reserved lines on a done transfer). */
export function hasAllocatedGoods(db, picking) {
  if (!picking?.id || !SOURCES.includes(picking.picking_type) || picking.state === 'cancel') return false;
  const rep = allocationReport(db, [picking.id]);
  return !rep.reason && rep.products.some((p) => p.assigned > EPS);
}

function withHeld(db, l, held) {
  if (partlyHeld(l) || !isGoods(db, l)) return l;
  if (!typedDone(l)) return { ...l, quantity: held, auto_qty: held };
  const demand = Number(l.qty) || 0;
  const quantity = Number(l.quantity) || 0;
  if (held < Math.min(demand, quantity) - EPS) return { ...l, auto_qty: held };
  return quantity < demand - EPS ? { ...l, auto_qty: demand } : l;
}

function unmarked(line) {
  const { auto_qty: _held, ...l } = line;
  if (!autoQuantity(line)) return l;
  const { quantity: _quantity, ...rest } = l;
  return rest;
}

function releasedLine(line) {
  const l = unmarked(line);
  if ((l.quantity != null && l.quantity !== '') || (!l.lot_name && !l.package_id && !l.result_package_id)) return l;
  const out = { ...l };
  if (out.lot_name) out.lot_name = '';
  if ('package_id' in out) out.package_id = null;
  if ('result_package_id' in out) out.result_package_id = null;
  return out;
}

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

function settled(db, picking, marked) {
  const goods = marked.filter((l) => isGoods(db, l) && Number(l.qty) > 0);
  const holds = (l) => (partlyHeld(l) ? Number(l.auto_qty) || 0 : typedDone(l) ? Number(l.qty) || 0 : 0);
  if (goods.every((l) => holds(l) >= (Number(l.qty) || 0) - EPS)) return { state: 'ready', move_ids: marked.map(unmarked) };
  if (!goods.some((l) => holds(l) > EPS)) return { state: 'waiting', move_ids: marked.map(unmarked) };
  return { state: shippingPolicy(db, picking) === 'one' ? 'waiting' : 'ready', move_ids: marked };
}

function buildSubsetReplacement(db, orig, want, foundMoves, state, reservedByProd) {
  const built = [];
  let taken = 0;
  while (foundMoves.length && taken < want - EPS) {
    const m = foundMoves.shift();
    taken += Number(m.qty) || 0;
    const mHeld = heldQty({ state }, m);
    if (mHeld > EPS) {
      reservedByProd.set(orig.product_id, (reservedByProd.get(orig.product_id) ?? 0) + mHeld);
      built.push(withHeld(db, { ...m, ...(orig.allocated_from ? { allocated_from: orig.allocated_from } : {}) }, mHeld));
    } else {
      built.push(withHeld(db, { ...releasedLine(m), ...(orig.allocated_from ? { allocated_from: orig.allocated_from } : {}) }, 0));
    }
  }
  const leftover = (Number(orig.qty) || 0) - want;
  if (leftover > EPS) {
    const unheld = built.find((b) => heldQty({ state: 'ready' }, b) <= EPS);
    if (unheld && !unheld.lot_name && !unheld.package_id && !unheld.location_id) unheld.qty = (Number(unheld.qty) || 0) + leftover;
    else if (built.length === 1 && !built[0].lot_name && !built[0].package_id && !built[0].location_id && autoQuantity(built[0])) {
      built[0] = { ...built[0], qty: Number(orig.qty) || 0 };
    } else built.push(withHeld(db, { ...releasedLine(orig), qty: leftover }, 0));
  }
  return built;
}

/** Reserve up to `cap` on each line index in `lineCaps` (ignoring `pendingSource` during allocation validation). */
function reserveSubsetLines(db, pickingId, lineCaps) {
  const r = read(db, 'stock.picking', pickingId);
  if (!r || !OPEN.includes(r.state) || !lineCaps.size) return { db, reservedByProd: new Map() };
  const lines = r.move_ids ?? [];
  const probes = [], meta = [];
  for (const [idx, cap] of lineCaps) {
    const orig = lines[idx];
    const want = Math.min(Number(orig.qty) || 0, cap);
    if (want <= EPS) continue;
    const { allocated_from: _af, ...bare } = unmarked(orig);
    probes.push({ ...bare, qty: want });
    meta.push({ idx, orig, want });
  }
  if (!probes.length) return { db, reservedByProd: new Map() };
  const found = reserveMoveLines(db, { ...r, id: null, move_ids: probes });
  if (!('whole' in found) || !found.move_ids.some((l) => heldQty({ state: 'ready' }, l) > EPS)) {
    return { db, reservedByProd: new Map() };
  }
  const reservedByProd = new Map();
  const queue = [...found.move_ids];
  const replacement = new Map(meta.map(({ idx, orig, want }) => [idx, buildSubsetReplacement(db, orig, want, queue, found.state, reservedByProd)]));
  const marked = lines.flatMap((l, i) => (replacement.has(i) ? replacement.get(i) : [withHeld(db, l, heldQty(r, l))]));
  const { whole, lines: kept } = packaged(db, r, marked);
  const next = applyPackageReservation(write(db, 'stock.picking', r.id, settled(db, r, kept)), r.id, lines, whole);
  return { db: next, reservedByProd };
}

function sourceFreeShares(db, report, productId, qty) {
  const shares = [];
  let rem = qty;
  for (const s of report.sources) {
    if (rem <= EPS) break;
    const free = allocationReport(db, [s.id], productId).products[0]?.free ?? 0;
    const take = Math.min(rem, free);
    if (take > EPS) { shares.push({ sourceId: s.id, take }); rem -= take; }
  }
  return shares;
}

function splitLineForShares(db, out, line, shares, allDone, anyHeld) {
  const qty = Number(line.qty) || 0;
  const held = heldQty(out, line);
  const avail = allDone ? qty : Math.max(0, qty - held);
  if (avail <= EPS || !shares.length) return [line];
  const result = [];
  // A part of a line is counted in the stock unit, as in Odoo: a third of a pack reads badly.
  const splits = (!allDone && held > EPS) || shares[0].take < avail - EPS;
  const whole = line.unit_id && splits ? { ...line, unit_id: null } : line;
  if (!allDone && held > EPS) result.push(withHeld(db, { ...whole, qty: held }, held));
  const cleanBase = allDone ? whole : releasedLine(releasePlaces([whole])[0]);
  const unheld = (l) => (anyHeld ? { ...l, quantity: 0, auto_qty: 0 } : l);
  let left = avail;
  while (left > EPS && shares.length) {
    const share = shares[0];
    const take = Math.min(left, share.take);
    share.take -= take;
    if (share.take <= EPS) shares.shift();
    left -= take;
    const partHeld = allDone ? Math.min(take, Math.max(0, held - (avail - left - take))) : 0;
    const nextLine = allDone && partHeld > EPS
      ? { ...cleanBase, qty: take, ...(partlyHeld(line) ? { quantity: partHeld, auto_qty: partHeld } : {}), allocated_from: share.sourceId }
      : { ...(allDone ? cleanBase : unheld(cleanBase)), qty: take, allocated_from: share.sourceId };
    result.push(nextLine);
  }
  if (left > EPS) result.push(allDone && held > EPS ? { ...line, qty: left } : unheld({ ...cleanBase, qty: left }));
  return result;
}

/** Assign up to `quantity` of `productId` from `sourceIds` to `outPickingId`, splitting lines as needed. */
export function assign(db, sourceIds, outPickingId, productId, quantity) {
  const report = allocationReport(db, sourceIds, productId);
  if (report.reason) throw new Error(report.reason);
  const [entry] = report.products;
  if (!entry) throw new Error('Product not found in selected transfers');
  const need = entry.needs.find((n) => n.picking.id === outPickingId);
  if (!need) throw new Error('Transfer does not need this product');
  const unassigned = report.allDone ? Math.max(0, need.demand - need.assigned) : Math.max(0, need.demand - need.reserved - need.assigned);
  const qty = quantity === undefined ? Math.min(unassigned, entry.free) : Number(quantity);
  if (!Number.isFinite(qty) || qty <= EPS) throw new Error('Assign quantity must be positive');
  if (qty > entry.free + EPS) throw new Error('Not enough free quantity on the source transfer to allocate');
  if (qty > unassigned + EPS) throw new Error('Cannot assign more than the delivery needs');
  const shares = sourceFreeShares(db, report, productId, qty);
  const out = read(db, 'stock.picking', outPickingId);
  const sourceSet = new Set(report.sources.map((s) => s.id));
  const anyHeld = (out.move_ids ?? []).some((l) => isGoods(db, l) && heldQty(out, l) > EPS);
  const newLines = [];
  const toReserve = new Map();
  for (const line of out.move_ids ?? []) {
    const eligible = line.product_id === productId && !pendingSource(db, line)
      && !sourceSet.has(line.allocated_from) && !(report.allDone && line.allocated_from && heldQty(out, line) > EPS);
    if (!eligible || !shares.length) { newLines.push(line); continue; }
    for (const part of splitLineForShares(db, out, line, shares, report.allDone, anyHeld)) {
      const idx = newLines.length;
      newLines.push(part);
      if (report.allDone && sourceSet.has(part.allocated_from) && heldQty(out, part) < (Number(part.qty) || 0) - EPS) {
        toReserve.set(idx, Number(part.qty) || 0);
      }
    }
  }
  // Only what still waits for its source holds nothing: a link to a done transfer may have its goods already.
  const heldOf = (l) => (pendingSource(db, l) && !report.allDone ? 0 : heldQty(out, l));
  const hasHeld = newLines.some((l) => isGoods(db, l) && heldOf(l) > EPS);
  const marked = hasHeld ? newLines.map((l) => (isGoods(db, l) ? withHeld(db, l, heldOf(l)) : l)) : newLines.map(unmarked);
  const { state, move_ids } = hasHeld ? settled(db, out, marked) : { state: 'waiting', move_ids: marked };
  const next = write(db, 'stock.picking', out.id, { state, move_ids });
  return report.allDone && toReserve.size ? reserveSubsetLines(next, out.id, toReserve).db : next;
}

/** Unassign all lines of `productId` on `outPickingId` allocated to `sourceIds` and join split lines again. */
export function unassign(db, sourceIds, outPickingId, productId) {
  const sourceSet = new Set(normalizeIds(sourceIds));
  const out = read(db, 'stock.picking', outPickingId);
  if (!out) throw new Error('Transfer not found');
  const cleared = (out.move_ids ?? []).map((l) => {
    if (l.product_id !== productId) return l;
    const match = sourceSet.has(l.allocated_from) || sourceSet.has(pendingSource(db, l)?.id);
    if (!match) return l;
    const { allocated_from: _af, ...rest } = l;
    return rest;
  });
  const anyHeld = cleared.some((l) => isGoods(db, l) && heldQty(out, l) > EPS);
  const prepped = anyHeld ? cleared.map((l) => (isGoods(db, l) ? withHeld(db, l, heldQty(out, l)) : l)) : cleared.map(unmarked);
  const joined = joinHeld(prepped);
  const { state, move_ids } = anyHeld ? settled(db, out, joined) : { state: 'waiting', move_ids: joined };
  return write(db, 'stock.picking', out.id, { state, move_ids });
}

/** Assign all free quantities on `sourceIds` to waiting needs in report order. */
export function assignAll(db, sourceIds) {
  const report = allocationReport(db, sourceIds);
  if (report.reason) throw new Error(report.reason);
  let next = db;
  for (const entry of report.products) {
    let free = entry.free;
    if (free <= EPS) continue;
    for (const need of entry.needs) {
      const unassigned = report.allDone ? Math.max(0, need.demand - need.assigned) : Math.max(0, need.demand - need.reserved - need.assigned);
      const take = Math.min(free, unassigned);
      if (take <= EPS) continue;
      next = assign(next, sourceIds, need.picking.id, entry.product.id, take);
      free -= take;
      if (free <= EPS) break;
    }
  }
  return next;
}

function canTakeAt(db, picking, line, arrivalLocs) {
  if (!arrivalLocs.size) return true;
  const src = line.location_id ?? picking.location_id ?? defaultStockLocationId(db, picking.company_id ?? 1);
  if (!src) return true;
  const places = childLocationIds(db, src);
  return [...arrivalLocs].some((loc) => places.has(loc));
}

/** Reserve open OUT transfers allocated to `validatedPicking` (or its backorders) in id order before general arrivals. */
export function reserveAllocated(db, validatedPicking, doneLines) {
  if (!validatedPicking?.id || !SOURCES.includes(validatedPicking.picking_type)) return { db, reservedAtDest: false };
  const ancestors = ancestorIds(db, validatedPicking);
  const budget = new Map();
  for (const l of doneLines ?? []) {
    if (isGoods(db, l) && (Number(l.qty) || 0) > EPS) budget.set(l.product_id, (budget.get(l.product_id) ?? 0) + (Number(l.qty) || 0));
  }
  if (!budget.size) return { db, reservedAtDest: false };
  const arrivalLocs = new Set((doneLines ?? []).map((l) => lineDestination(validatedPicking, l) ?? validatedPicking.location_dest_id).filter(Boolean));
  const company = validatedPicking.company_id ?? 1;
  const candidates = (db.records['stock.picking'] ?? [])
    .filter((p) => OPEN.includes(p.state) && (p.company_id ?? 1) === company && RESERVING.includes(p.picking_type)
      && (p.move_ids ?? []).some((l) => ancestors.has(l.allocated_from) && (Number(l.qty) || 0) - heldQty(p, l) > EPS))
    .sort((a, b) => a.id - b.id);
  let next = db;
  let reservedAtDest = false;
  for (const cand of candidates) {
    const p = read(next, 'stock.picking', cand.id);
    const lineCaps = new Map();
    for (const [i, l] of (p.move_ids ?? []).entries()) {
      const rem = budget.get(l.product_id) ?? 0;
      const need = Math.max(0, (Number(l.qty) || 0) - heldQty(p, l));
      if (!ancestors.has(l.allocated_from) || rem <= EPS || need <= EPS || !canTakeAt(next, p, l, arrivalLocs)) continue;
      lineCaps.set(i, Math.min(need, rem));
    }
    if (!lineCaps.size) continue;
    const res = reserveSubsetLines(next, p.id, lineCaps);
    next = res.db;
    for (const [pid, qty] of res.reservedByProd) {
      if (qty > EPS) reservedAtDest = true;
      budget.set(pid, Math.max(0, (budget.get(pid) ?? 0) - qty));
    }
  }
  return { db: next, reservedAtDest };
}

function moveUnmetToStep(db, p, ancestors, step, stepCap, arrivalLocs) {
  let changed = false;
  const nextMoves = (p.move_ids ?? []).flatMap((l) => {
    const unreserved = Math.max(0, (Number(l.qty) || 0) - heldQty(p, l));
    const cap = stepCap.get(l.product_id) ?? 0;
    if (!ancestors.has(l.allocated_from) || unreserved <= EPS || cap <= EPS || canTakeAt(db, p, l, arrivalLocs)) return [l];
    changed = true;
    const take = Math.min(unreserved, cap);
    stepCap.set(l.product_id, cap - take);
    const held = heldQty(p, l);
    if (held <= EPS && take >= unreserved - EPS) return [{ ...l, allocated_from: step.id }];
    const parts = [];
    if (held > EPS) parts.push({ ...l, qty: held, quantity: held, auto_qty: held });
    parts.push({ ...releasedLine(l), qty: take, allocated_from: step.id });
    if (unreserved - take > EPS) parts.push({ ...releasedLine(l), qty: unreserved - take, allocated_from: l.allocated_from });
    return parts;
  });
  return changed ? write(db, 'stock.picking', p.id, { move_ids: nextMoves }) : db;
}

function clearUnmetAllocations(db, p, ancestors) {
  let changed = false;
  const nextMoves = (p.move_ids ?? []).flatMap((l) => {
    if (!ancestors.has(l.allocated_from) || pendingSource(db, l)) return [l];
    const unreserved = Math.max(0, (Number(l.qty) || 0) - heldQty(p, l));
    if (unreserved <= EPS) return [l];
    changed = true;
    const held = heldQty(p, l);
    const { allocated_from: _af, ...bare } = l;
    if (held <= EPS) return [bare];
    return [{ ...l, qty: held, quantity: held, auto_qty: held }, { ...releasedLine(bare), qty: unreserved, quantity: 0, auto_qty: 0 }];
  });
  return changed ? write(db, 'stock.picking', p.id, { move_ids: joinHeld(nextMoves) }) : db;
}

/** After validation pushes/releases next steps: prevent double reservation and carry unserved allocations onto storage steps. */
export function handoffAllocatedToSteps(db, validatedPicking, stepIds = [], { reservedAtDest = false } = {}) {
  let next = db;
  if (reservedAtDest) {
    for (const id of stepIds) {
      const step = read(next, 'stock.picking', id);
      if (step && RESERVING.includes(step.picking_type) && OPEN.includes(step.state)) next = reservePicking(next, step);
    }
  }
  const ancestors = ancestorIds(next, validatedPicking);
  const doneLines = validatedPicking.move_ids ?? [];
  const arrivalLocs = new Set(doneLines.map((l) => lineDestination(validatedPicking, l) ?? validatedPicking.location_dest_id).filter(Boolean));
  const stepSet = new Set(stepIds);
  const company = validatedPicking.company_id ?? 1;
  const openOut = () => (next.records['stock.picking'] ?? [])
    .filter((p) => OPEN.includes(p.state) && (p.company_id ?? 1) === company && RESERVING.includes(p.picking_type) && !stepSet.has(p.id))
    .sort((a, b) => a.id - b.id);
  for (const id of stepIds) {
    const step = read(next, 'stock.picking', id);
    if (!step || !RESERVING.includes(step.picking_type) || step.state === 'cancel') continue;
    const stepCap = new Map();
    for (const l of step.move_ids ?? []) stepCap.set(l.product_id, (stepCap.get(l.product_id) ?? 0) + (Number(l.qty) || 0));
    for (const p of openOut()) next = moveUnmetToStep(next, p, ancestors, step, stepCap, arrivalLocs);
  }
  for (const p of openOut()) next = clearUnmetAllocations(next, p, ancestors);
  return next;
}

/** Takes the link off up to `amount` of the unreserved quantity of the lines that match; a line keeps the rest of its link. */
function unlinkUpTo(picking, lines, amount, matches) {
  let left = amount;
  const out = lines.flatMap((l) => {
    const take = left > EPS && matches(l) ? Math.min(left, Math.max(0, (Number(l.qty) || 0) - heldQty(picking, l))) : 0;
    if (take <= EPS) return [l];
    left -= take;
    const { allocated_from: _af, ...bare } = l;
    if (take >= (Number(l.qty) || 0) - EPS) return [bare];
    return [{ ...l, qty: (Number(l.qty) || 0) - take }, { ...releasedLine(bare), qty: take }];
  });
  return { lines: out, left };
}

const linkKey = (l) => `${l.product_id}|${l.allocated_from}`;
/** Linked quantity per product and source on some lines. */
function linkTotals(lines) {
  const totals = new Map();
  for (const l of lines ?? []) {
    if (l?.allocated_from != null && Number(l.qty) > EPS) totals.set(linkKey(l), (totals.get(linkKey(l)) ?? 0) + Number(l.qty));
  }
  return totals;
}

/**
 * Someone may ask for more on a delivery that is allocated: what its source cannot bring becomes an ordinary part, and a
 * link that has nothing left to wait for is dropped.
 */
export function withinSource(db, vals, before) {
  const was = linkTotals(before?.move_ids);
  if (!vals.move_ids || !was.size) return vals;
  let move_ids = vals.move_ids;
  for (const [key, qty] of linkTotals(move_ids)) {
    const raise = was.has(key) ? qty - was.get(key) : 0;
    if (raise <= EPS) continue;
    const [productId, sourceId] = key.split('|').map(Number);
    const matches = (l) => linkKey(l) === key;
    if (!pendingSource(db, move_ids.find(matches))) {
      move_ids = move_ids.map((l) => { if (!matches(l)) return l; const { allocated_from: _af, ...bare } = l; return bare; });
      continue;
    }
    const excess = raise - Math.max(0, chainRoom(db, read(db, 'stock.picking', sourceId), productId));
    if (excess > EPS) move_ids = unlinkUpTo(before, move_ids, excess, matches).lines;
  }
  return move_ids === vals.move_ids ? vals : { ...vals, move_ids };
}

/** Trim excess allocations when a source transfer is cancelled or its quantities are lowered, without throwing. */
export function trimExcessAllocations(db, source) {
  if (!source?.id || source.state === 'done' || !SOURCES.includes(source.picking_type)) return db;
  const chain = backorderChain(db, source);
  const chainIds = new Set([...chain.map((p) => p.id), source.id]);
  const company = source.company_id ?? 1;
  let next = db;
  const openOut = () => (next.records['stock.picking'] ?? [])
    .filter((p) => ACTIVE.includes(p.state) && (p.company_id ?? 1) === company && RESERVING.includes(p.picking_type)
      && (p.move_ids ?? []).some((l) => chainIds.has(l.allocated_from)));
  if (!openOut().length) return db;
  if (source.state === 'cancel') {
    for (const p of openOut()) next = clearUnmetAllocations(next, p, chainIds);
    return next;
  }
  // The products that are linked, not those left on the source: a product may have been taken off it.
  const prodIds = new Set(openOut().flatMap((p) => p.move_ids.filter((l) => chainIds.has(l.allocated_from)).map((l) => l.product_id)));
  for (const prodId of prodIds) {
    const cap = chain.reduce((sum, s) => sum + sourceProductQty(s, prodId), 0);
    const holders = openOut().sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0)
      || (b.scheduled_date || '9999-12-31').localeCompare(a.scheduled_date || '9999-12-31') || b.id - a.id);
    let excess = linkedQty(next, prodId, chainIds) - cap;
    for (const p of holders) {
      if (excess <= EPS) break;
      const { lines, left } = unlinkUpTo(p, p.move_ids ?? [], excess, (l) => l.product_id === prodId && chainIds.has(l.allocated_from));
      if (left < excess) next = write(next, 'stock.picking', p.id, { move_ids: joinHeld(lines) });
      excess = left;
    }
  }
  return next;
}

/** Guard on `stock.picking`: verify new or increased `allocated_from` links from stored records alone. */
export function allocationGuard(db, before, r) {
  if (r.state === 'cancel' && before?.state !== 'cancel') return null;
  const moved = before && ((before.company_id ?? 1) !== (r.company_id ?? 1) || before.picking_type !== r.picking_type);
  if (moved && (db.records['stock.picking'] ?? []).some((p) => p.id !== r.id && ACTIVE.includes(p.state) && (p.move_ids ?? []).some((l) => l.allocated_from === r.id))) {
    return 'Unassign the goods allocated from this transfer before changing its company or operation type';
  }
  const afterTotals = linkTotals(r.move_ids);
  if (!afterTotals.size) return null;
  const beforeTotals = linkTotals(before?.move_ids);
  // Some callers check before the record is stored: its own lines count as they will be.
  const others = (db.records['stock.picking'] ?? []).filter((p) => p.id !== r.id);
  const seen = { ...db, records: { ...db.records, 'stock.picking': [...others, r] } };
  for (const [key, afterQty] of afterTotals) {
    const prevQty = beforeTotals.get(key) ?? 0;
    const kept = before && prevQty > EPS && afterQty <= prevQty + EPS;
    if (kept && !moved) continue;
    const [prodId, srcId] = key.split('|').map(Number);
    if (!RESERVING.includes(r.picking_type)) return 'Only outgoing or internal transfers can be allocated from another transfer';
    if (srcId === r.id) return 'A transfer cannot be allocated from itself';
    const src = read(db, 'stock.picking', srcId);
    if (!src) return 'Select an existing source transfer for the allocation';
    if ((src.company_id ?? 1) !== (r.company_id ?? 1)) return 'The allocated source transfer must belong to the same company';
    if (!SOURCES.includes(src.picking_type)) return 'Goods can only be allocated from an incoming or internal transfer';
    if (kept) continue;
    if (src.state === 'cancel') return 'Goods cannot be allocated from a cancelled transfer';
    if (!backorderChain(db, src).some((p) => (p.move_ids ?? []).some((l) => l.product_id === prodId && (Number(l.qty) || 0) > EPS))) {
      return 'The source transfer does not have this product';
    }
    if (chainRoom(seen, src, prodId) < -EPS) return 'Allocated quantity exceeds the available quantity on the source transfer';
  }
  return null;
}

/** Add allocation guard, excess-trim on source writes, and the Allocation button onto `stock.picking`. */
export function extendPickingForAllocation(base) {
  const buttons = base.form?.buttons ?? [];
  const printAt = buttons.findIndex((b) => b.label === 'Print Operations');
  const allocBtn = {
    label: 'Allocation',
    when: (r, db) => hasAllocationButton(db, [r]),
    run: (db, r) => ({ db, go: `#/inventory/allocation?ids=${r.id}` }),
  };
  const nextButtons = printAt >= 0 ? [...buttons.slice(0, printAt), allocBtn, ...buttons.slice(printAt)] : [...buttons, allocBtn];
  return {
    ...base,
    prepareWrite: (db, vals, before) => {
      const prepared = base.prepareWrite?.(db, vals, before) ?? { db, vals };
      return { ...prepared, vals: withinSource(prepared.db, prepared.vals, before) };
    },
    guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals) ?? allocationGuard(db, before, r),
    onWrite: (db, after, before, vals) => {
      const next = base.onWrite?.(db, after, before, vals) ?? db;
      return trimExcessAllocations(next, after);
    },
    form: { ...base.form, buttons: nextButtons },
  };
}
