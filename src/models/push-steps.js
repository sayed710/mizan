// Push rules applied once a transfer is validated, as Odoo 20 does (stock.move _action_done → _skip_push / _push_apply,
// stock.rule _get_push_rule / _push_prepare_move_copy_values / _get_push_new_date, stock.move _assign_picking /
// _search_picking_for_assignation_domain). The transfers a need creates hold only the pull steps (rule-steps.js); the
// steps a push rule adds (the storage step of a two- or three-step receipt, the pack and ship steps of a delivery, ...)
// are created here, from what was really done: their quantity is the done quantity, so a partial receipt pushes only
// what arrived and its backorder pushes the rest when it is done.
import { create, read, search, write } from '../orm.js';
import { getPushRule, locationChain, locationChildOf, packageRouteIds } from './stock-rule-search.js';
import { locationWarehouseId, nextPickingName } from './stock-location.js';
import { lineDestination, placePickingLines } from './putaway.js';
import { towardsFinal } from './rule-steps.js';
import { releasePlaces } from './picking.js';
import { handoffAllocatedToSteps } from './allocation.js';
import { addDays, today } from './common.js';

const MAX_STEPS = 20;
const CODE_KIND = { incoming: 'incoming', outgoing: 'outgoing' };
const OPEN = ['waiting', 'ready'];

const location = (db, id) => (id ? read(db, 'stock.location', id) : null);
const within = (db, a, b) => Boolean(a && b) && (a === b || locationChildOf(db, a, b));

/**
 * What the push rule search of a done line uses (Odoo _push_apply, _get_push_rule): the move's routes (here the sale
 * line's own route), the routes of its packaging (the sale line's package) and of the package it was put in, and the
 * transfer's warehouse, or none when the goods went to a place in no warehouse.
 */
function pushValues(db, picking, line, destId) {
  const order = picking.sale_id && !picking.purchase_id ? read(db, 'sale.order', picking.sale_id) : null;
  const orderLine = order && Number.isInteger(line.so_line) ? order.order_line?.[line.so_line] ?? null : null;
  const typeWarehouse = picking.picking_type_id ? read(db, 'stock.picking.type', picking.picking_type_id)?.warehouse_id ?? null : null;
  // The move's packaging (the sale line's package) and the packages the goods were put in bring their routes.
  const packages = [orderLine?.package_id, line.result_package_id].filter(Boolean);
  return {
    route_ids: orderLine?.route_id ? [orderLine.route_id] : [],
    package_route_ids: [...new Set(packages.flatMap((id) => packageRouteIds(db, id)))],
    warehouse_id: locationWarehouseId(db, location(db, destId)) ? picking.warehouse_id ?? typeWarehouse ?? null : null,
    company_id: picking.company_id ?? 1,
  };
}

/** Whether a push rule takes this done line on from where it was put. */
export const hasPushRule = (db, picking, line) => Boolean(pushRuleFor(db, picking, line, lineDestination(picking, line)));

const pushRuleFor = (db, picking, line, destId) => (destId ? getPushRule(db, line.product_id, destId, pushValues(db, picking, line, destId)) : null);

/**
 * Whether a later step of `picking` already takes this done line on (Odoo _skip_push, per move: a move whose next move
 * starts inside its destination, or around it, is not pushed). Moves carry no id across steps, so the later step must
 * hold a move of the same product and order line, starting where the line puts the goods. Transfers made before steps
 * were pushed, and pull steps that wait for this one at its very destination, go on as they were planned; a line no
 * later step asked for (another route, a product added by hand) is pushed on by its own rules.
 */
export function takesLine(db, picking, step, line) {
  const own = (step.move_ids ?? []).some((m) => m.product_id === line.product_id
    && (m.so_line ?? null) === (line.so_line ?? null) && (m.po_line ?? null) === (line.po_line ?? null));
  if (!own) return false;
  const dest = lineDestination(picking, line) ?? picking.location_dest_id;
  return [dest, picking.location_dest_id].filter(Boolean).some((d) => within(db, step.location_id, d) || within(db, d, step.location_id));
}

/**
 * The lines of a transfer about to be validated, sent on by the automatic push rules of their destination (Odoo:
 * auto = transparent moves the done move line itself to the rule's destination, through its putaway, and the rules of
 * that place apply in turn). Only `eligible` lines are pushed (a line a later step takes is not). Returns the picking
 * unchanged when no such rule applies.
 */
export function withTransparentPushes(db, picking, eligible = () => true) {
  let changed = false;
  const move_ids = (picking.move_ids ?? []).map((line) => {
    if (!eligible(line)) return line;
    let current = line;
    const seen = new Set();
    for (let i = 0; i < MAX_STEPS; i += 1) {
      const dest = lineDestination(picking, current);
      if (!dest || seen.has(dest)) break;
      seen.add(dest);
      const rule = pushRuleFor(db, picking, current, dest);
      if (!rule || rule.auto !== 'transparent' || !rule.location_dest_id || seen.has(rule.location_dest_id)) break;
      const placed = placePickingLines(db, { ...picking, location_dest_id: rule.location_dest_id, move_ids: [{ ...current, location_dest_id: null }] })[0];
      current = { ...current, location_dest_id: placed?.location_dest_id || rule.location_dest_id };
      changed = true;
    }
    return current;
  });
  if (!changed) return picking;
  // The moves now end where the rule sent them (Odoo writes the move's destination): the transfer goes to the place
  // that holds every line's destination, and a line at that place itself follows it.
  const dests = move_ids.map((l) => lineDestination(picking, l)).filter(Boolean);
  const [first, ...rest] = dests.map((id) => locationChain(db, id));
  const common = (first ?? []).find((id) => rest.every((chain) => chain.includes(id))) ?? picking.location_dest_id;
  return { ...picking, location_dest_id: common, move_ids: move_ids.map((l) => (l.location_dest_id === common ? { ...l, location_dest_id: null } : l)) };
}

/**
 * An open transfer the pushed moves join (Odoo _assign_picking: same order reference, places, operation type and
 * contact, not done; moves without an order reference always get a transfer of their own). A transfer something else
 * waits for, a return or a transfer in a batch is left alone. So is a transfer that still waits for an undone step (a
 * chain made up front, a pull step of a make-to-order need): Mizan links a transfer, not each move, to the step before,
 * and releasing it once that step is done gives it that step's done lines in place of its moves, the joined ones too.
 */
function joinable(db, picking, spec, waitedFor) {
  if (!picking.sale_id && !picking.purchase_id && !picking.orderpoint_id) return null;
  const ready = (p) => p.move_orig_picking_id == null || read(db, 'stock.picking', p.move_orig_picking_id)?.state === 'done';
  return search(db, 'stock.picking').find((p) => OPEN.includes(p.state) && p.warehouse_route && !p.return_of && !p.batch_id && !waitedFor.has(p.id) && ready(p)
    && p.location_id === spec.location_id && p.location_dest_id === spec.location_dest_id && (p.picking_type_id ?? null) === spec.picking_type_id
    && (p.partner_id ?? null) === (spec.partner_id ?? null) && (p.company_id ?? 1) === spec.company_id
    && (p.sale_id ?? null) === (picking.sale_id ?? null) && (p.purchase_id ?? null) === (picking.purchase_id ?? null)
    && (p.orderpoint_id ?? null) === (picking.orderpoint_id ?? null) && (p.forecasted_location_id ?? null) === (spec.forecasted_location_id ?? null)
    && (p.move_ids ?? []).every((m) => m.quantity == null || m.quantity === '')) ?? null;
}

/**
 * Create the transfers the push rules give the done lines of `picking` (already validated, read again), grouped as Odoo
 * groups pushed moves into pickings. Each new move goes from where the goods are (the done move's destination when it
 * is inside the rule's source) to the rule's destination, or to where the goods are needed once that is inside it,
 * dated the rule's delay after the validation, for the done quantity, with the transfer's order links, contact,
 * carrier and reordering rule. Its lines take the lots, packages and shelves the done lines put the goods in
 * (`release`, warehouse.js releaseStep). Returns { db, ids } with the transfers created or joined, in order.
 */
export function pushDoneLines(db, picking, doneLines, { date = today(), release } = {}) {
  if (picking.return_of) return { db, ids: [] };
  const company = picking.company_id ?? 1;
  const final = picking.forecasted_location_id ?? null;
  const groups = new Map();
  for (const line of doneLines) {
    if (!(Number(line.qty) > 0)) continue;
    const dest = lineDestination(picking, line);
    const rule = pushRuleFor(db, picking, line, dest);
    if (!rule || rule.auto === 'transparent' || !rule.location_dest_id) continue;
    // Odoo uses the done move's own destination, not the shelf a line was put on.
    const moveDest = picking.location_dest_id && within(db, dest, picking.location_dest_id) ? picking.location_dest_id : dest;
    const source = within(db, moveDest, rule.location_src_id) ? moveDest : rule.location_src_id;
    const target = towardsFinal(db, rule.location_dest_id, final, company);
    if (!source || !target || source === target) continue;
    const type = rule.picking_type_id ? read(db, 'stock.picking.type', rule.picking_type_id) : null;
    const spec = {
      location_id: source, location_dest_id: target, picking_type_id: rule.picking_type_id ?? null,
      // A step to or from transit moves stock between warehouses, never in or out of the company (resupply.js).
      picking_type: [source, target].some((id) => location(db, id)?.usage === 'transit') ? 'internal' : CODE_KIND[type?.code] ?? 'internal', partner_id: rule.partner_address_id ?? picking.partner_id ?? null, company_id: company,
      warehouse_id: rule.warehouse_id ?? type?.warehouse_id ?? locationWarehouseId(db, location(db, target)) ?? picking.warehouse_id ?? null,
      ...(final && !within(db, target, final) ? { forecasted_location_id: final } : {}),
    };
    const stepDate = addDays(date, Number(rule.delay) || 0);
    const key = JSON.stringify([spec, stepDate]);
    if (!groups.has(key)) groups.set(key, { spec, date: stepDate, lines: [] });
    groups.get(key).lines.push(line);
  }
  let next = db;
  const ids = [];
  const waitedFor = new Set(search(db, 'stock.picking').map((p) => (OPEN.includes(p.state) ? p.move_orig_picking_id : null)).filter(Boolean));
  for (const { spec, date: stepDate, lines } of groups.values()) {
    // The new moves: the done lines' demand, dated the rule's delay after the validation (Odoo _get_push_new_date).
    const template = releasePlaces(lines.map(({ quantity: _q, auto_qty: _a, location_id: _l, location_dest_id: _d, package_id: _p, result_package_id: _r, ...l }) => ({ ...l, date: stepDate })), { keepOwner: true });
    const existing = joinable(next, picking, spec, waitedFor);
    if (existing) {
      // Released on a copy of the joined transfer that holds only the new moves, then added to its own moves.
      const staged = release(write(next, 'stock.picking', existing.id, { move_ids: template, move_orig_picking_id: picking.id }), { ...existing, move_ids: template, move_orig_picking_id: picking.id }, lines);
      const added = read(staged, 'stock.picking', existing.id).move_ids;
      const due = [existing.scheduled_date, stepDate].filter(Boolean).sort()[0];
      next = write(staged, 'stock.picking', existing.id, { move_ids: [...existing.move_ids, ...added], move_orig_picking_id: existing.move_orig_picking_id ?? null,
        scheduled_date: due ?? null, manual_scheduled_date: existing.manual_scheduled_date ?? null });
      ids.push(existing.id);
      continue;
    }
    const typeRec = spec.picking_type_id ? read(next, 'stock.picking.type', spec.picking_type_id) : null;
    const fallbackPrefix = `${read(next, 'stock.warehouse', spec.warehouse_id)?.code ?? 'WH'}/${spec.picking_type === 'internal' ? 'INT' : spec.picking_type === 'incoming' ? 'IN' : 'OUT'}/`;
    const created = create(next, 'stock.picking', {
      ...spec, origin: picking.origin ?? '', sale_id: picking.sale_id ?? null, purchase_id: picking.purchase_id ?? null,
      carrier_id: picking.carrier_id ?? null, ...(picking.orderpoint_id ? { orderpoint_id: picking.orderpoint_id } : {}),
      warehouse_route: true, scheduled_date: stepDate, move_orig_picking_id: picking.id, state: 'waiting', move_ids: template,
      name: nextPickingName(next, typeRec?.sequence_code?.trim() ? typeRec.sequence_code : fallbackPrefix),
    });
    next = release(created.db, read(created.db, 'stock.picking', created.id), lines);
    ids.push(created.id);
  }
  return { db: next, ids };
}

/**
 * The moves the push rules would add for the done lines of `picking` (validated): for each, the transfer's places and
 * operation type, the product and the quantity. Nothing is kept; the server uses this to check that a client's synced
 * validation brought the steps its push rules make (`options.plannedPush`, called when `options.push` is false).
 */
export function plannedPushes(db, picking, lines, { date = today(), release } = {}) {
  // A repeated validation may hold transfers of the diff the sequence does not count yet: new ones go after them.
  const top = Math.max(db.seq?.['stock.picking'] ?? 0, ...search(db, 'stock.picking').map((p) => Number(p.id) || 0));
  const { db: after, ids } = pushDoneLines({ ...db, seq: { ...db.seq, 'stock.picking': top } }, picking, lines, { date, release });
  return ids.flatMap((id) => {
    const p = read(after, 'stock.picking', id);
    const before = read(db, 'stock.picking', id);
    const moves = (p?.move_ids ?? []).slice(before ? (before.move_ids ?? []).length : 0);
    return moves.map((m) => ({ location_id: p.location_id, location_dest_id: p.location_dest_id, picking_type_id: p.picking_type_id ?? null, product_id: m.product_id, qty: Number(m.qty) || 0 }));
  });
}

/**
 * Validate a transfer outside a warehouse route (a receipt or delivery made by hand) with `run`, then push its done
 * lines on as Odoo does for any done move. `release` is warehouse.js releaseStep. With `push` false (the server repeating
 * a client's validation) the steps are not made: `plannedPush` gets what pushing would add.
 */
export function validateThenPush(db, picking, run, { release, date, push = true, plannedPush } = {}) {
  if (picking.return_of) return run(db, picking);
  const sent = withTransparentPushes(db, picking);
  const start = sent === picking ? db : write(db, 'stock.picking', picking.id, { location_dest_id: sent.location_dest_id, move_ids: sent.move_ids });
  const out = run(start, sent === picking ? picking : read(start, 'stock.picking', picking.id));
  const validated = read(out.db, 'stock.picking', picking.id);
  if (validated?.state !== 'done') return out;
  const when = { date: validated.date_done ?? date ?? today(), release };
  if (push) {
    const pushed = pushDoneLines(out.db, validated, validated.move_ids ?? [], when);
    const nextDb = ['incoming', 'internal'].includes(validated.picking_type)
      ? handoffAllocatedToSteps(pushed.db, validated, pushed.ids, { reservedAtDest: pushed.ids.length > 0 })
      : pushed.db;
    return { ...out, db: nextDb };
  }
  plannedPush?.(plannedPushes(out.db, validated, validated.move_ids ?? [], when));
  return out;
}

/**
 * The pushed transfer a later step now waits for: the one that brings goods the step asks for to where it starts, or
 * carries them on towards it (its goods are needed there: the pack step of a resupply whose ship step then brings them
 * to transit), for the same order line where both name one. None when no pushed transfer does: the step is then
 * released from the step before, as it was planned.
 */
export function pushedFeeding(db, ids, step) {
  const reaches = (at) => within(db, step.location_id, at) || within(db, at, step.location_id);
  const same = (a, b) => a == null || b == null || a === b;
  return ids.find((id) => {
    const p = read(db, 'stock.picking', id);
    if (!p || !(reaches(p.location_dest_id) || reaches(p.forecasted_location_id))) return false;
    return (p.move_ids ?? []).some((l) => (step.move_ids ?? []).some((m) => m.product_id === l.product_id && same(m.so_line, l.so_line) && same(m.po_line, l.po_line)));
  }) ?? null;
}

