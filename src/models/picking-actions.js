// Transfer lifecycle actions (Odoo stock.picking action_cancel and do_unreserve). Extends purchase-receipts.js's
// stock.picking (the last definition before it): its Cancel button replaces the plain state write, and Unreserve is new.
import { read, search, write } from '../orm.js';
import { orderPickings, propagateCancel, purchaseReceiptModels } from './purchase-receipts.js';
import { autoQuantity, joinHeld, partlyHeld, releasePlaces } from './picking.js';
import { openPickingScrap } from './scrap.js';
import { clearTransferPlannedLinks } from './package-ops.js';
import { reversesFlow } from './return-chain.js';

const OPEN = ['draft', 'waiting', 'ready'];
// Only deliveries and internal transfers hold stock while ready (picking.js quantReservationMap); a receipt reserves nothing.
const RESERVING = ['outgoing', 'internal'];

/**
 * Odoo's action_cancel (stock.picking, stock.move _action_cancel).
 * - The moves are unreserved and cancelled: here the transfer's state, which is what holds its reservation.
 * - Later warehouse steps that wait for this transfer are cancelled with it. In Odoo 20 those steps are push moves made only
 *   when this step is done (stock.move _action_done → _push_apply), so a step cancelled before it is done never has them;
 *   Mizan creates them in advance as waiting placeholders fed only by this step, so no sibling can still feed them.
 * - A sale delivery bought on order (the purchase line's move_dest_ids in Odoo) follows PR #411's propagateCancel rule:
 *   once no other receipt still brings the goods, a line that propagates the cancellation cancels the delivery move,
 *   any other line releases it to be served from stock (make_to_stock).
 * - Each cancelled transfer, those of the sale delivery included, leaves its batch (settleBatches).
 * Odoo also sets is_locked, which Mizan does not model: a cancelled transfer is read-only (form lockedWhen) as before.
 */
export function cancelPicking(db, picking) {
  const start = read(db, 'stock.picking', picking.id);
  if (!start) throw new Error('Transfer not found');
  if (start.state === 'done') throw new Error("You cannot cancel a stock move that has been set to 'Done'. Create a return in order to reverse the moves which took place.");
  let next = db;
  const cancelled = []; // this transfer and the later steps it feeds
  const seen = new Set();
  const cancel = (id) => {
    const p = read(next, 'stock.picking', id);
    if (!p || seen.has(p.id) || !OPEN.includes(p.state)) return;
    seen.add(p.id);
    next = write(next, 'stock.picking', p.id, { state: 'cancel' });
    cancelled.push(p);
    for (const later of search(next, 'stock.picking').filter((x) => x.move_orig_picking_id === p.id
      && OPEN.includes(x.state) && read(next, 'stock.location', x.location_id)?.usage !== 'transit')) cancel(later.id);
  };
  cancel(start.id);
  for (const p of cancelled) next = clearTransferPlannedLinks(next, p);
  // Purchase lines bought for a sale: the cancelled receipts no longer supply it. The order itself still counts as a
  // supplier through its other transfers (a done receipt, an open backorder), so it is judged as one of the "other" orders.
  const orders = new Set(cancelled.map((p) => p.purchase_id).filter((id) => id != null));
  for (const id of orders) {
    const order = read(next, 'purchase.order', id);
    if (order?.sale_id && order.state === 'purchase' && orderPickings(next, order).length) next = propagateCancel(next, { ...order, id: null });
  }
  return settleBatches(db, next);
}

/**
 * Odoo: transfers cancelled between `before` and `db` leave their open batch when one of its other transfers is not
 * cancelled, and the batch state follows what is left (stock.picking.batch _compute_state): cancelled when every
 * transfer is, done when the rest are done. A batch already done or cancelled keeps its history.
 */
function settleBatches(before, db) {
  const stateOf = (line) => read(db, 'stock.picking', line.picking_id)?.state;
  const justCancelled = (line) => stateOf(line) === 'cancel' && read(before, 'stock.picking', line.picking_id)?.state !== 'cancel';
  return search(db, 'stock.picking.batch')
    .filter((batch) => ['draft', 'in_progress'].includes(batch.state) && (batch.picking_lines ?? []).some(justCancelled))
    .reduce((next, batch) => {
      const live = batch.picking_lines.filter((line) => stateOf(line) !== 'cancel');
      if (!live.length) return write(next, 'stock.picking.batch', batch.id, { state: 'cancel' });
      const done = live.every((line) => stateOf(line) === 'done');
      return write(next, 'stock.picking.batch', batch.id, { picking_lines: batch.picking_lines.filter((line) => !justCancelled(line)), ...(done ? { state: 'done' } : {}) });
    }, db);
}

/** A ready transfer holds its goods; one still waiting for the rest ("When all products are ready") holds what it found. */
export const holdsStock = (r) => RESERVING.includes(r.picking_type) && (r.state === 'ready' || (r.state === 'waiting' && (r.move_ids ?? []).some(partlyHeld)));

/** A line without what its reservation put on it: the quantity, the lot and the packages, unless its done quantity was entered. */
export function releasedLine(line) {
  const { auto_qty: _part, ...kept } = line;
  const { quantity: _held, ...released } = kept;
  const l = autoQuantity(line) ? released : kept;
  if ((l.quantity != null && l.quantity !== '') || (!l.lot_name && !l.package_id && !l.result_package_id)) return l;
  const nextLine = { ...l };
  if (nextLine.lot_name) nextLine.lot_name = '';
  if ('package_id' in nextLine) nextLine.package_id = null;
  if ('result_package_id' in nextLine) nextLine.result_package_id = null;
  return nextLine;
}

/**
 * Odoo's do_unreserve: the reserved stock goes back to free stock and the transfer waits for availability again
 * ("Waiting"), until Check Availability reserves it anew. The lots it held are released with it, so the next reservation
 * can take whichever are free then; a line whose done quantity was entered keeps its lot, as Odoo keeps picked move lines.
 */
export function unreservePicking(db, picking) {
  const r = read(db, 'stock.picking', picking.id);
  if (!r) throw new Error('Transfer not found');
  if (r.state === 'done') throw new Error("You cannot unreserve a stock move that has been set to 'Done'.");
  if (!holdsStock(r)) return db;
  const move_ids = releasePlaces((r.move_ids ?? []).map(releasedLine));
  const next = write(db, 'stock.picking', r.id, { state: 'waiting', move_ids: r.move_ids?.some(partlyHeld) ? joinHeld(move_ids) : move_ids });
  return clearTransferPlannedLinks(next, r, move_ids);
}

const printLink = (ids, report) => `#/print/stock.picking/${ids.join(',')}?report=${report}`;
/** Odoo's Print menu of a transfer; a return slip is for goods that can still come back, a return of a return included. */
const PRINTS = [
  { label: 'Print Operations', report: 'operations', when: (r) => r.state !== 'cancel' },
  { label: 'Print Delivery Slip', report: 'slip', when: (r) => r.state !== 'cancel' },
  { label: 'Print Return Slip', report: 'return', when: (r, db) => r.state === 'done' && !reversesFlow(db, r) && r.picking_type !== 'internal' },
];
const printButtons = PRINTS.map(({ label, report, when }) => ({ label, when, run: (db, r) => ({ db, go: printLink([r.id], report) }) }));
const printListActions = PRINTS.slice(0, 2).map(({ label, report }) => ({ label, requiresSelection: true, run: (db, ids) => ({ db, go: printLink(ids, report) }) }));

export const pickingActionModels = {
  get 'stock.picking'() {
    const picking = purchaseReceiptModels['stock.picking'];
    const buttons = picking.form.buttons.map((b) => (b.label !== 'Cancel' ? b : {
      label: 'Cancel', when: (r) => OPEN.includes(r.state), run: (db, r) => ({ db: cancelPicking(db, r) }),
    }));
    const at = buttons.findIndex((b) => b.label === 'Cancel');
    const unreserve = { label: 'Unreserve', when: holdsStock, run: (db, r) => ({ db: unreservePicking(db, r) }) };
    const scrap = { label: 'Scrap', when: (r) => ['ready', 'done'].includes(r.state), run: (db, r) => openPickingScrap(db, r) };
    return { ...picking, listActions: [...(picking.listActions ?? []), ...printListActions], form: { ...picking.form, buttons: [...buttons.slice(0, at), unreserve, scrap, ...buttons.slice(at), ...printButtons] } };
  },
};
