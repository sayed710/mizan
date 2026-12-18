// Eligibility checks, order updates, and route-step propagation for done-quantity corrections.
import { read, search, write } from '../orm.js';
import { doneQty, reservePicking, returnableQty, shouldAutoReserve, withHoldsInDemand } from './picking.js';
import { lineDestination } from './putaway.js';
import { reconcileSaleInterim } from './saleInterimHooks.js';
import { linesWithAddedQty, linesWithRemovedQty, toStock } from './sales.js';
import { convert, lineToStockQty, uomForLegacy } from './uom.js';

const EPS = 1e-8;
export const CORRECTABLE_TYPES = new Set(['incoming', 'outgoing', 'internal']);

const stockUnitId = (db, l) => {
  const p = read(db, 'product', l.product_id);
  return p?.uom_id ?? uomForLegacy(db, p?.uom ?? 'unit')?.id;
};
const fromStock = (db, l, qty) => (l.uom_id ? convert(db, qty, stockUnitId(db, l), l.uom_id, { round: false }) : qty);

/** Refuse transfers whose type, locations, or cross-company links disqualify done corrections. */
export function checkTransferEligible(db, picking, compId) {
  if (picking.state !== 'done') throw new Error('Only done transfers can be corrected');
  const locIds = [
    picking.location_id, picking.location_dest_id,
    ...(picking.move_ids ?? []).flatMap((m) => [m.location_id, lineDestination(picking, m)]),
  ].filter(Boolean);
  const locs = locIds.map((id) => read(db, 'stock.location', id)).filter(Boolean);
  if (picking.picking_type === 'mrp_operation' || picking.production_id != null || locs.some((l) => l.usage === 'production')) {
    throw new Error('Manufacturing transfers cannot be corrected');
  }
  if (!CORRECTABLE_TYPES.has(picking.picking_type)) throw new Error('This transfer type cannot be corrected');
  if (picking.origin === 'Physical Inventory' || locs.some((l) => l.usage === 'inventory')
    || (db.records['stock.scrap'] ?? []).some((s) => s.scrap_picking_id === picking.id)) {
    throw new Error('Scrap and inventory adjustment transfers cannot be corrected');
  }
  for (const loc of locs) {
    if (loc.usage === 'transit') throw new Error('Transit transfers cannot be corrected');
    if (loc.company_id != null && loc.company_id !== compId) throw new Error('Inter-company transfers cannot be corrected');
  }
  const so = picking.sale_id ? read(db, 'sale.order', picking.sale_id) : null;
  const po = picking.purchase_id ? read(db, 'purchase.order', picking.purchase_id) : null;
  if (so?.auto_purchase_id || po?.auto_sale_id) throw new Error('Inter-company transfers cannot be corrected');
}

function checkLandedCosts(db, picking, changes) {
  const activeLc = (db.records['stock.landed.cost'] ?? []).some((lc) => (
    lc.state === 'done' && (lc.picking_id === picking.id || (lc.picking_ids ?? []).includes(picking.id))
  ));
  for (const { product: p } of changes) {
    if (!p) continue;
    const hasLayer = (db.records['stock.valuation.layer'] ?? []).some((l) => (
      l.picking_id === picking.id && l.product_id === p.id && l.kind === 'landed'
    ));
    if (hasLayer || (p.type === 'goods' && activeLc)) {
      throw new Error('Transfers with validated landed costs cannot be corrected; use a return or a new receipt instead');
    }
  }
}

const addQty = (map, key, qty) => map.set(key, (map.get(key) ?? 0) + qty);

/** A line's lot by name, also when the line only carries the lot's id. */
export const lotNameOf = (db, line) => line.lot_name || (line.lot_id ? read(db, 'stock.lot', line.lot_id)?.name ?? '' : '');

function checkGroupTotals(db, newLines, existingLines, qtyOfNew, qtyOfOld, message) {
  const prodNew = new Map(), prodOld = new Map(), lotNew = new Map(), lotOld = new Map();
  for (const [i, m] of newLines.entries()) {
    const q = qtyOfNew(m, i);
    addQty(prodNew, m.product_id, q);
    const lot = lotNameOf(db, m);
    if (lot) addQty(lotNew, `${m.product_id}|${lot}`, q);
  }
  for (const l of existingLines) {
    const q = qtyOfOld(l);
    addQty(prodOld, l.product_id, q);
    const lot = lotNameOf(db, l);
    if (lot) addQty(lotOld, `${l.product_id}|${lot}`, q);
  }
  for (const [k, q] of lotOld) if ((lotNew.get(k) ?? 0) < q - EPS) throw new Error(message);
  for (const [k, q] of prodOld) if ((prodNew.get(k) ?? 0) < q - EPS) throw new Error(message);
}

function checkAlreadyReturned(db, picking, lines, changes) {
  if (picking.return_of || !changes.some((c) => c.delta < -EPS)) return;
  const doneReturns = search(db, 'stock.picking').filter((p) => p.return_of === picking.id && p.state === 'done');
  if (!doneReturns.length) return;
  const byIdx = new Map(changes.map((c) => [c.idx, c.newQty]));
  const retLines = doneReturns.flatMap((p) => p.move_ids ?? []);
  checkGroupTotals(db, lines, retLines, (m, i) => byIdx.get(i) ?? doneQty(m), (l) => doneQty(l), 'Cannot go below the quantity already returned');
}

function checkOrderOverDelivery(db, picking, changes) {
  const deltas = new Map();
  for (const c of changes) addQty(deltas, c.move.product_id, c.delta);
  if (picking.return_of) {
    const orig = read(db, 'stock.picking', picking.return_of);
    const left = orig ? returnableQty(db, orig) : new Map();
    for (const [id, d] of deltas) {
      if (d > EPS && d > (left.get(id) ?? 0) + EPS) {
        const name = read(db, 'product', id)?.name ?? `#${id}`;
        throw new Error(`Returning ${d} ${name} is more than ${orig?.name ?? 'the original transfer'} has left to return (${left.get(id) ?? 0})`);
      }
    }
    return;
  }
  if (picking.picking_type !== 'outgoing' || !picking.sale_id) return;
  const order = read(db, 'sale.order', picking.sale_id);
  if (!order) return;
  const left = new Map();
  for (const l of order.order_line ?? []) {
    const qty = Math.max(0, (Number(l.qty) || 0) - (Number(l.qty_delivered) || 0));
    addQty(left, l.product_id, lineToStockQty(db, { ...l, qty }, read(db, 'product', l.product_id)));
  }
  for (const [id, d] of deltas) {
    if (d > EPS && d > (left.get(id) ?? 0) + EPS) {
      const name = read(db, 'product', id)?.name ?? `#${id}`;
      throw new Error(`Delivering ${d} ${name} is more than ${order.name} still has to deliver (${left.get(id) ?? 0})`);
    }
  }
}

function checkDoneNextSteps(db, picking, lines, changes) {
  if (!changes.some((c) => c.delta < -EPS)) return;
  const doneNext = search(db, 'stock.picking').filter((p) => p.move_orig_picking_id === picking.id && p.state === 'done');
  if (!doneNext.length) return;
  const byIdx = new Map(changes.map((c) => [c.idx, c.newQty]));
  const nextLines = doneNext.flatMap((p) => p.move_ids ?? []);
  checkGroupTotals(db, lines, nextLines, (m, i) => byIdx.get(i) ?? doneQty(m), (l) => doneQty(l), 'The next transfer already took this quantity');
}

/** Run all business refusals for the requested quantity changes before mutating state. */
export function checkChangesAllowed(db, picking, lines, changes) {
  checkLandedCosts(db, picking, changes);
  checkAlreadyReturned(db, picking, lines, changes);
  checkOrderOverDelivery(db, picking, changes);
  checkDoneNextSteps(db, picking, lines, changes);
}

function addPurchaseQty(db, order, moves) {
  const lines = order.order_line.map((l) => ({ ...l }));
  const left = new Map();
  const put = (l, delta) => { l.qty_delivered = (Number(l.qty_delivered) || 0) + fromStock(db, l, delta); };
  for (const m of moves) {
    const qty = Number(m.qty) || 0;
    const ix = Number.isInteger(m.so_line) && lines[m.so_line]?.product_id === m.product_id ? m.so_line : null;
    if (ix != null) put(lines[ix], qty);
    else addQty(left, m.product_id, qty);
  }
  for (const l of lines) {
    const room = Math.max(0, toStock(db, l, (Number(l.qty) || 0) - (Number(l.qty_delivered) || 0)));
    const take = Math.min(room, left.get(l.product_id) ?? 0);
    if (take > EPS) { put(l, take); addQty(left, l.product_id, -take); }
  }
  for (const l of [...lines].reverse()) {
    const rem = left.get(l.product_id) ?? 0;
    if (rem > EPS) { put(l, rem); left.set(l.product_id, 0); }
  }
  return lines;
}

/** Update linked sale/purchase order lines' delivered/received quantities after a correction. */
export function updateOrderQuantities(db, picking, changes) {
  if (picking.picking_type === 'internal') return db;
  const signedSign = picking.return_of ? -1 : 1;
  const toMove = (c) => ({
    product_id: c.move.product_id, qty: Math.abs(c.delta),
    ...(Number.isInteger(c.move.so_line) ? { so_line: c.move.so_line } : {}),
    ...(Number.isInteger(c.move.po_line) ? { po_line: c.move.po_line } : {}),
  });
  const posMoves = changes.filter((c) => signedSign * c.delta > EPS).map(toMove);
  const negMoves = changes.filter((c) => signedSign * c.delta < -EPS).map(toMove);
  let next = db;
  if (picking.sale_id) {
    let so = read(next, 'sale.order', picking.sale_id);
    if (so && negMoves.length) {
      next = write(next, 'sale.order', so.id, { order_line: linesWithRemovedQty(next, so, 'qty_delivered', negMoves) });
      so = read(next, 'sale.order', so.id);
    }
    if (so && posMoves.length) next = write(next, 'sale.order', so.id, { order_line: linesWithAddedQty(next, so, 'qty_delivered', posMoves) });
    next = reconcileSaleInterim(next, picking.sale_id);
  }
  if (picking.purchase_id && (!picking.sale_id || picking.picking_type === 'dropship')) {
    const mapPo = (ms) => ms.map((m) => ({ ...m, so_line: Number.isInteger(m.po_line) ? m.po_line : m.so_line }));
    let po = read(next, 'purchase.order', picking.purchase_id);
    if (po && negMoves.length) {
      next = write(next, 'purchase.order', po.id, { order_line: linesWithRemovedQty(next, po, 'qty_delivered', mapPo(negMoves)) });
      po = read(next, 'purchase.order', po.id);
    }
    if (po && posMoves.length) next = write(next, 'purchase.order', po.id, { order_line: addPurchaseQty(next, po, mapPo(posMoves)) });
    const updated = read(next, 'purchase.order', picking.purchase_id);
    if (updated) {
      next = write(next, 'purchase.order', updated.id, {
        receipt_done: updated.order_line.every((l) => Number(l.qty_delivered || 0) >= Number(l.qty || 0)),
      });
    }
  }
  return next;
}

const sameLine = (m, move) => m.product_id === move.product_id
  && (move.so_line == null || m.so_line == null || m.so_line === move.so_line)
  && (move.po_line == null || m.po_line == null || m.po_line === move.po_line);
const demandOf = (m) => Number(m.qty) || 0;

/**
 * Spread each corrected difference once over the open steps after a transfer. A line with a lot changes the same lot
 * first, then lines without a lot, never another lot. Returns every step with its new lines and its own differences.
 */
function spreadOverSteps(db, steps, changes) {
  const plans = steps.map((step) => ({ step, moves: (step.move_ids ?? []).map((m) => ({ ...m })), changes: [] }));
  for (const { move, delta } of changes) {
    const lot = lotNameOf(db, move);
    const matches = plans.flatMap((plan) => plan.moves.filter((m) => sameLine(m, move)).map((m) => ({ plan, m })));
    const pool = lot
      ? [...matches.filter(({ m }) => lotNameOf(db, m) === lot), ...matches.filter(({ m }) => !lotNameOf(db, m))]
      : matches;
    let left = Math.abs(delta);
    if (delta > 0) {
      const { plan, m } = pool[0] ?? { plan: plans[0] };
      if (m) m.qty = demandOf(m) + delta;
      else {
        plan.moves.push({
          product_id: move.product_id, qty: delta, ...(lot ? { lot_name: lot } : {}),
          ...(Number.isInteger(move.so_line) ? { so_line: move.so_line } : {}),
          ...(Number.isInteger(move.po_line) ? { po_line: move.po_line } : {}),
        });
      }
      plan.changes.push({ move, delta });
      continue;
    }
    for (const { plan, m } of pool) {
      const take = Math.min(left, demandOf(m));
      if (take <= EPS) continue;
      m.qty = demandOf(m) - take;
      left -= take;
      plan.changes.push({ move, delta: -take });
    }
  }
  return plans.filter((plan) => plan.changes.length)
    .map((plan) => ({ ...plan, moves: withHoldsInDemand({ move_ids: plan.moves.filter((m) => demandOf(m) > EPS) }).move_ids }));
}

/** Keep waiting or ready later route steps aligned with the corrected quantities. */
export function updateNextSteps(db, picking, changes) {
  let next = db;
  // Depth-first over later route steps, kept as a loop rather than recursion.
  const pending = [{ from: picking, changes }];
  while (pending.length) {
    const { from, changes: fromChanges } = pending.pop();
    const open = search(next, 'stock.picking').filter((p) => p.move_orig_picking_id === from.id && ['waiting', 'ready'].includes(p.state));
    const children = [];
    for (const { step, moves, changes: own } of open.length ? spreadOverSteps(next, open, fromChanges) : []) {
      if (!moves.length) {
        next = write(next, 'stock.picking', step.id, { state: 'cancel', move_ids: [] });
      } else {
        next = write(next, 'stock.picking', step.id, { move_ids: moves });
        const updated = read(next, 'stock.picking', step.id);
        if (step.state === 'ready' || shouldAutoReserve(next, updated)) next = reservePicking(next, updated);
      }
      children.push({ from: step, changes: own });
    }
    pending.push(...children.reverse());
  }
  return next;
}
