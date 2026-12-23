// Correct done quantities on a completed transfer (Odoo 20 done-quantity correction).
import { getActiveCompany, postNote, read, setActiveCompany, write } from '../orm.js';
import { round } from '../money.js';
import { currentActor, employeeFor } from './actor.js';
import { today } from './common.js';
import { findLotByName, resolveLotId } from './lot-valuation.js';
import { doneQty } from './picking.js';
import { stockUnitName } from './line-unit.js';
import { freeTakenReservations } from './free-reservation.js';
import {
  CORRECTABLE_TYPES, checkChangesAllowed, checkTransferEligible, lotNameOf, updateNextSteps, updateOrderQuantities,
} from './picking-correct-done-checks.js';
import { productProperty } from './productconfig-helpers.js';
import { rootPickingType } from './return-chain.js';
import { lineDestination } from './putaway.js';
import { transferQuants } from './quant.js';
import { CONSIGNED_CORRECTION, consigned, lineOwner } from './consignment.js';
import { moveStock } from './sales.js';
import { defaultStockLocationId } from './stock-location.js';
import {
  addLayer, averageAfterIn, consume, costMethod, layers, ownedQuantity, prepare, settleCost, valueOf, writeCost,
} from './valuation.js';

const EPS = 1e-8;
const LOCKED_HEADER_KEYS = [
  'name', 'state', 'picking_type', 'company_id', 'partner_id', 'origin', 'scheduled_date', 'date_done',
  'location_id', 'location_dest_id', 'sale_id', 'purchase_id', 'return_of', 'backorder_id',
  'move_orig_picking_id', 'warehouse_id', 'warehouse_route', 'carrier_id', 'carrier_tracking_ref', 'user_id',
];
const stable = (v) => JSON.stringify(v ?? null, (_, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
const validDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
const currentUserId = (db) => (db ? employeeFor(db, currentActor()?.login)?.id ?? null : null);

function parseTargetQuantities(lines, quantities) {
  const rows = quantities && !Array.isArray(quantities) && Array.isArray(quantities.lines) ? quantities.lines : quantities;
  const targets = new Map();
  if (Array.isArray(rows)) {
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      if (item && typeof item === 'object') targets.set(item.index ?? i, item.new_qty ?? item.quantity ?? item.qty);
      else targets.set(i, item);
    }
  } else if (rows && typeof rows === 'object') {
    for (const [k, v] of Object.entries(rows)) targets.set(Number(k), v);
  }
  return lines.map((m, idx) => ({ idx, move: m, hasInput: targets.has(idx), raw: targets.get(idx) }));
}

function validateLineQuantities(db, lines, quantities) {
  const parsed = parseTargetQuantities(lines, quantities);
  const changes = [];
  for (const { idx, move, hasInput, raw } of parsed) {
    const oldQty = doneQty(move);
    if (!hasInput || raw === undefined) continue;
    if (raw === null || raw === '' || typeof raw === 'boolean' || !Number.isFinite(Number(raw))) {
      throw new Error('Quantity must be a valid number');
    }
    const newQty = Number(raw);
    if (newQty < 0) throw new Error('Quantities cannot be negative');
    const product = read(db, 'product', move.product_id);
    if (product?.tracking === 'serial' && newQty !== 0 && newQty !== 1) {
      throw new Error('Serial-tracked products only accept quantity 0 or 1');
    }
    if (Math.abs(newQty - oldQty) > EPS) changes.push({ idx, move, product, oldQty, newQty, delta: newQty - oldQty });
  }
  if (!changes.length) throw new Error('Change at least one quantity');
  return changes;
}

function updateLotQuantity(db, p, move, compId, signedDelta) {
  const name = lotNameOf(db, move);
  if (!p?.tracking || p.tracking === 'none' || !name) return db;
  const lot = move.lot_id ? read(db, 'stock.lot', move.lot_id) : findLotByName(db, p.id, name, compId);
  if (!lot) return db;
  const qty = (Number(lot.qty) || 0) + signedDelta;
  // As at validation, a lot may go negative and a serial number no further than -1.
  if (p.tracking === 'serial' && qty < -1 - EPS) throw new Error(`Serial ${name} is already out of stock`);
  if (p.tracking === 'serial' && qty > 1 + EPS) throw new Error(`Serial ${name} is already in stock`);
  return write(db, 'stock.lot', lot.id, { qty: Math.abs(qty) < EPS ? 0 : qty });
}

function stockLineFor(db, picking, move, qty, compId, sign) {
  const isIncoming = sign > 0;
  const loc = isIncoming ? (lineDestination(picking, move) ?? defaultStockLocationId(db, compId)) : (move.location_id ?? picking.location_id);
  const pkg = isIncoming ? (move.result_package_id || null) : (move.package_id || null);
  return { ...move, qty, location_id: loc, package_id: pkg, company_id: compId };
}

function counterpartRoleFor(db, picking, p, compId) {
  const customerSide = rootPickingType(db, picking) === 'outgoing';
  const hasOutput = Boolean(productProperty(db, p, 'property_stock_account_output_categ_id', compId));
  const anglo = Boolean(read(db, 'res.company', compId)?.anglo_saxon_accounting);
  return customerSide ? (hasOutput || anglo ? 'output' : 'cogs') : 'input';
}

function ownTransferLayers(db, picking, productId, compId, lotId, soLine) {
  return layers(db, productId, compId, lotId).filter((l) => (
    l.picking_id === picking.id && !l.opening && (soLine == null || l.so_line == null || l.so_line === soLine)
  ));
}

function receiptIncrease(db, picking, change, { date, compId, lotId, method, desc, role }, { firstIn, stdCost, effCost }) {
  const { move, product: p, delta } = change;
  const qty = Math.abs(delta);
  const cost = method === 'standard' ? stdCost : (firstIn ? (Number(firstIn.unit_cost) || 0) : stdCost);
  const value = round(qty * cost);
  let next = db;
  if (method === 'average' && !p.lot_valuated) next = writeCost(next, p.id, averageAfterIn(next, p, compId, value, qty));
  const sl = stockLineFor(next, picking, move, qty, compId, 1);
  next = moveStock(next, [{ ...sl, ...(lotId != null ? { lot_id: lotId } : {}) }], 1);
  next = updateLotQuantity(next, p, move, compId, qty);
  next = addLayer(next, {
    product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}), date, reference: picking.name, description: desc,
    quantity: qty, unit_cost: cost, value, remaining_qty: qty, remaining_value: value,
    price_difference: method === 'standard' ? round(qty * effCost) - value : 0,
    kind: 'in', picking_id: picking.id, picking_line: change.idx, so_line: move.so_line, location_id: sl.location_id ?? undefined, company_id: compId,
  }, role);
  return settleCost(next, p.id, lotId, compId, method);
}

/** The units an outgoing correction took beyond the stock on hand stay open on its layer, at the value they left with. */
function openShortfall(used, extra = 0) {
  if (!(used?.shortQty > EPS)) return {};
  return { remaining_qty: -used.shortQty, remaining_value: -round(used.shortValue + extra) };
}

function receiptDecrease(db, picking, change, { date, compId, lotId, method, desc, role }, { ownIn, stdCost, effCost }) {
  const { move, product: p, delta } = change;
  const qty = Math.abs(delta);
  // Taking back more than is on hand leaves the stock negative, as a delivery would (Odoo 20).
  let next = db, left = qty, value = 0, short = {};
  for (const l of ownIn.filter((l) => l.remaining_qty > EPS).sort((a, b) => a.id - b.id)) {
    if (left <= EPS) break;
    const take = Math.min(left, l.remaining_qty);
    const amount = take >= l.remaining_qty - EPS ? l.remaining_value : round(l.remaining_value * take / l.remaining_qty);
    next = write(next, 'stock.valuation.layer', l.id, { remaining_qty: Math.max(0, l.remaining_qty - take), remaining_value: round(l.remaining_value - amount) });
    value += amount;
    left -= take;
  }
  if (left > EPS) {
    const used = consume(next, p.id, left, method, compId, lotId);
    next = used.db;
    value += used.value;
    short = used;
  }
  const finalVal = method === 'standard' ? round(qty * stdCost) : round(value);
  const sl = stockLineFor(next, picking, move, qty, compId, 1);
  next = moveStock(next, [{ ...sl, ...(lotId != null ? { lot_id: lotId } : {}) }], -1);
  next = updateLotQuantity(next, p, move, compId, -qty);
  if (method === 'average' && !p.lot_valuated) {
    const newOwned = ownedQuantity(next, read(next, 'product', p.id), compId);
    if (newOwned > EPS) next = writeCost(next, p.id, round(valueOf(layers(next, p.id, compId)) - finalVal) / newOwned);
  }
  next = addLayer(next, {
    product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}), date, reference: picking.name, description: desc,
    quantity: -qty, unit_cost: qty ? finalVal / qty : 0, value: -finalVal, ...openShortfall(short, finalVal - value),
    price_difference: method === 'standard' ? -(round(qty * effCost) - finalVal) : 0,
    kind: 'out', picking_id: picking.id, picking_line: change.idx, so_line: move.so_line, location_id: sl.location_id ?? undefined, company_id: compId,
  }, role);
  return settleCost(next, p.id, lotId, compId, method);
}

function applyReceiptCorrection(db, picking, change, ctx) {
  const { move, product: p, delta } = change;
  const lot = ctx.lotId != null ? read(db, 'stock.lot', ctx.lotId) : null;
  const ownIn = ownTransferLayers(db, picking, p.id, ctx.compId, ctx.lotId, move.so_line).filter((l) => l.kind === 'in' && l.quantity > 0);
  const firstIn = ownIn[0];
  const stdCost = Number(lot ? lot.cost : p.cost) || 0;
  const effCost = firstIn ? (Number(firstIn.value) + Number(firstIn.price_difference || 0)) / firstIn.quantity : stdCost;
  const meta = { ownIn, firstIn, stdCost, effCost };
  return delta > 0 ? receiptIncrease(db, picking, change, ctx, meta) : receiptDecrease(db, picking, change, ctx, meta);
}

function applyDeliveryCorrection(db, picking, change, { date, compId, lotId, method, desc, role }) {
  const { move, product: p, delta } = change;
  const qty = Math.abs(delta);
  const lot = lotId != null ? read(db, 'stock.lot', lotId) : null;
  if (delta > 0) {
    const used = consume(db, p.id, qty, method, compId, lotId);
    const sl = stockLineFor(used.db, picking, move, qty, compId, -1);
    let next = moveStock(used.db, [{ ...sl, ...(lotId != null ? { lot_id: lotId } : {}) }], -1);
    next = updateLotQuantity(next, p, move, compId, -qty);
    next = addLayer(next, {
      product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}), date, reference: picking.name, description: desc,
      quantity: -qty, unit_cost: used.value / qty, value: -used.value, ...openShortfall(used),
      kind: 'out', picking_id: picking.id, picking_line: change.idx, so_line: move.so_line, location_id: sl.location_id ?? undefined, company_id: compId,
    }, role);
    return settleCost(next, p.id, lotId, compId, method);
  }
  const own = ownTransferLayers(db, picking, p.id, compId, lotId, move.so_line);
  const netQty = own.reduce((s, l) => s - Number(l.quantity), 0);
  const netVal = own.reduce((s, l) => s - Number(l.value), 0);
  const stdCost = Number(lot ? lot.cost : p.cost) || 0;
  const cost = method === 'standard' ? stdCost : (netQty > EPS ? netVal / netQty : stdCost);
  const value = round(qty * cost);
  let next = db;
  if (method === 'average' && !p.lot_valuated) next = writeCost(next, p.id, averageAfterIn(next, p, compId, value, qty));
  const sl = stockLineFor(next, picking, move, qty, compId, -1);
  next = moveStock(next, [{ ...sl, ...(lotId != null ? { lot_id: lotId } : {}) }], 1);
  next = updateLotQuantity(next, p, move, compId, qty);
  next = addLayer(next, {
    product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}), date, reference: picking.name, description: desc,
    quantity: qty, unit_cost: cost, value, remaining_qty: qty, remaining_value: value,
    kind: 'in', picking_id: picking.id, picking_line: change.idx, so_line: move.so_line, location_id: sl.location_id ?? undefined, company_id: compId,
  }, role);
  return settleCost(next, p.id, lotId, compId, method);
}

function applyInternalCorrection(db, picking, change) {
  const { move, delta } = change;
  const qty = Math.abs(delta);
  const src = move.location_id ?? picking.location_id;
  const dst = lineDestination(picking, move);
  const synthetic = delta > 0
    ? { ...picking, move_ids: [{ ...move, qty }] }
    : {
      ...picking,
      location_id: dst,
      location_dest_id: src,
      move_ids: [{ ...move, qty, location_id: dst, location_dest_id: src, package_id: move.result_package_id || null, result_package_id: move.package_id || null }],
    };
  return transferQuants(db, synthetic);
}

/** Wizard specification for correcting done quantities on a completed transfer. */
export function correctDoneWizard(db, picking) {
  const r = read(db, 'stock.picking', picking?.id) ?? picking;
  return {
    title: 'Correct Quantities',
    fields: [{
      name: 'lines', type: 'one2many', label: 'Operations', noAdd: true, noDelete: true,
      fields: {
        product_id: { type: 'many2one', relation: 'product', label: 'Product', readonly: true },
        lot_name: { type: 'char', label: 'Lot/Serial Number', readonly: true },
        done_qty: { type: 'float', label: 'Done', readonly: true, suffix: (r, d) => stockUnitName(d, r?.product_id) },
        new_qty: { type: 'float', label: 'New Quantity', suffix: (r, d) => stockUnitName(d, r?.product_id) },
      },
      default: (r.move_ids ?? []).map((m, index) => ({
        index, product_id: m.product_id ?? null, lot_name: lotNameOf(db, m), done_qty: doneQty(m), new_qty: doneQty(m),
      })),
    }],
  };
}

/** Correct the done quantities of a completed receipt, delivery, or internal transfer. */
export function correctDoneQuantities(db, picking, quantities, { date = today() } = {}) {
  const r = read(db, 'stock.picking', picking?.id ?? picking);
  if (!r) throw new Error('Transfer not found');
  const compId = r.company_id ?? 1;
  const prevCo = getActiveCompany();
  if (prevCo && prevCo !== compId) throw new Error('Transfer is not accessible in this company');
  setActiveCompany(compId);
  try {
    checkTransferEligible(db, r, compId);
    const lines = r.move_ids ?? [];
    const changes = validateLineQuantities(db, lines, quantities);
    checkChangesAllowed(db, r, lines, changes);
    // Mizan corrects receipts and deliveries through their valuation; goods owned by another partner have none.
    if (r.picking_type !== 'internal' && changes.some((c) => consigned(db, lineOwner(r, c.move), compId))) throw new Error(CONSIGNED_CORRECTION);
    let next = db;
    for (const change of changes) {
      const p = change.product;
      if (!p || p.type !== 'goods') continue;
      if (r.picking_type === 'internal') {
        next = applyInternalCorrection(next, r, change);
        continue;
      }
      next = prepare(next, p.id, date, compId);
      const method = costMethod(next, p.id);
      const lotId = p.lot_valuated ? resolveLotId(next, p, { lot_id: change.move.lot_id, lot_name: change.move.lot_name }, compId) : null;
      const desc = `Quantity corrected from ${change.oldQty} to ${change.newQty}`;
      const role = counterpartRoleFor(next, r, p, compId);
      const ctx = { date, compId, lotId, method, desc, role };
      next = r.picking_type === 'incoming'
        ? applyReceiptCorrection(next, r, change, ctx)
        : applyDeliveryCorrection(next, r, change, ctx);
    }
    const userId = currentUserId(next);
    const byIdx = new Map(changes.map((c) => [c.idx, c]));
    const move_ids = lines.map((m, idx) => (byIdx.has(idx) ? { ...m, quantity: byIdx.get(idx).newQty } : m));
    const corrections = [...(r.corrections ?? []), ...changes.map((c) => ({
      date, user_id: userId, line_index: c.idx, from_qty: c.oldQty, to_qty: c.newQty,
    }))];
    next = write(next, 'stock.picking', r.id, { move_ids, corrections });
    // A done quantity raised takes more stock: what other operations reserved of it is freed (Odoo's write on a done
    // move line calls `_free_reservation`). A lowered receipt frees nothing, as in Odoo: the write undoes the done line at
    // its destination without `_free_reservation`, which checks only the source, and re-reserves only the chained next
    // steps (updateNextSteps below).
    if (r.picking_type !== 'incoming') next = freeTakenReservations(db, next, { company: compId, exceptPickingId: r.id });
    next = updateOrderQuantities(next, r, changes);
    next = updateNextSteps(next, r, changes);
    const body = changes.map((c) => `${c.product?.name ?? `#${c.move.product_id}`}: ${c.oldQty} -> ${c.newQty}`).join('\n');
    const noted = postNote(next, 'stock.picking', r.id, body);
    const actorName = currentActor()?.name;
    if (!actorName) return noted;
    const msgs = noted.messages;
    return { ...noted, messages: [...msgs.slice(0, -1), { ...msgs[msgs.length - 1], author: actorName }] };
  } finally {
    setActiveCompany(prevCo);
  }
}

function doneCorrectionGuard(db, before, r, ctx) {
  const deny = 'Completed transfers cannot be changed; create a return instead';
  const oldCorr = before?.corrections ?? [];
  const newCorr = r?.corrections ?? [];
  if (before?.state !== 'done') {
    if (newCorr.length > oldCorr.length || (!before && newCorr.length > 0) || stable(newCorr) !== stable(oldCorr)) return deny;
    return undefined;
  }
  if (newCorr.length < oldCorr.length || stable(newCorr.slice(0, oldCorr.length)) !== stable(oldCorr)) return deny;
  if (newCorr.length === oldCorr.length) return undefined;
  if (LOCKED_HEADER_KEYS.some((k) => stable(before[k]) !== stable(r[k]))) return deny;
  const oldMoves = before.move_ids ?? [];
  const newMoves = r.move_ids ?? [];
  if (oldMoves.length !== newMoves.length) return deny;
  const added = newCorr.slice(oldCorr.length);
  const expectedUid = ctx?.login ? (employeeFor(db, ctx.login)?.id ?? null) : undefined;
  const byIdx = new Map();
  for (const row of added) {
    if (!row || !Number.isInteger(row.line_index) || row.line_index < 0 || row.line_index >= oldMoves.length) return deny;
    if (!validDate(row.date) || !Number.isFinite(Number(row.from_qty)) || !Number.isFinite(Number(row.to_qty)) || Number(row.to_qty) < 0) return deny;
    if (Math.abs(Number(row.to_qty) - Number(row.from_qty)) <= EPS) return deny;
    if (expectedUid !== undefined && (row.user_id ?? null) !== expectedUid) return deny;
    if (row.user_id != null && !read(db, 'hr.employee', row.user_id)) return deny;
    byIdx.set(row.line_index, [...(byIdx.get(row.line_index) ?? []), row]);
  }
  for (let i = 0; i < oldMoves.length; i++) {
    const { quantity: _bq, ...bRest } = oldMoves[i];
    const { quantity: _rq, ...rRest } = newMoves[i];
    if (stable(bRest) !== stable(rRest)) return deny;
    const prevQty = doneQty(oldMoves[i]);
    const nextQty = doneQty(newMoves[i]);
    const rows = byIdx.get(i);
    if (!rows) {
      if (Math.abs(nextQty - prevQty) > EPS || stable(oldMoves[i].quantity) !== stable(newMoves[i].quantity)) return deny;
      continue;
    }
    const prod = read(db, 'product', oldMoves[i].product_id);
    let cur = prevQty;
    for (const row of rows) {
      if (Math.abs(Number(row.from_qty) - cur) > EPS) return deny;
      cur = Number(row.to_qty);
      if (prod?.tracking === 'serial' && cur !== 0 && cur !== 1) return deny;
    }
    if (Math.abs(cur - nextQty) > EPS) return deny;
  }
  return null;
}

/** Whether a done transfer write is solely a valid quantity correction backed by appended correction rows. */
export const isDoneCorrection = (db, before, r, ctx) => before?.state === 'done' && doneCorrectionGuard(db, before, r, ctx) === null;

/** Wire the Correct Quantities button, corrections field, and done-correction guard onto stock.picking. */
export function extendPickingForCorrectDone(base) {
  const buttons = base.form?.buttons ?? [];
  const retIdx = buttons.findIndex((b) => b.label === 'Return');
  const btn = {
    label: 'Correct Quantities',
    app: 'inventory',
    when: (r) => r?.state === 'done' && CORRECTABLE_TYPES.has(r?.picking_type),
    wizard: (db, r) => correctDoneWizard(db, r),
    run: (db, r, values) => ({ db: correctDoneQuantities(db, r, values) }),
  };
  const nextButtons = retIdx >= 0 ? [...buttons.slice(0, retIdx + 1), btn, ...buttons.slice(retIdx + 1)] : [...buttons, btn];
  return {
    ...base,
    fields: {
      ...base.fields,
      corrections: {
        type: 'one2many', label: 'Quantity Corrections', readonly: true, hideWhen: (r) => !(r?.corrections?.length),
        fields: {
          date: { type: 'date', label: 'Date', readonly: true },
          user_id: { type: 'many2one', relation: 'hr.employee', label: 'User', readonly: true },
          line_index: { type: 'integer', label: 'Line Index', readonly: true },
          from_qty: { type: 'float', label: 'From', readonly: true },
          to_qty: { type: 'float', label: 'To', readonly: true },
        },
      },
    },
    guard: (db, before, r, ctx, vals) => {
      const corr = doneCorrectionGuard(db, before, r, ctx);
      if (corr) return corr;
      if (corr === null) return base.guard?.(db, before, { ...r, move_ids: before.move_ids }, ctx, vals) ?? null;
      return base.guard?.(db, before, r, ctx, vals);
    },
    form: { ...base.form, buttons: nextButtons },
  };
}
