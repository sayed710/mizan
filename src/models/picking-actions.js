// Transfer lifecycle actions (Odoo stock.picking action_cancel and do_unreserve). Extends purchase-receipts.js's
// stock.picking (the last definition before it): its Cancel button replaces the plain state write, and Unreserve is new.
import { read, search, write } from '../orm.js';
import { orderPickings, propagateCancel, purchaseReceiptModels } from './purchase-receipts.js';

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
 * - Each cancelled transfer leaves its batch when the batch still has a transfer that is not cancelled.
 * Odoo also sets is_locked, which Mizan does not model: a cancelled transfer is read-only (form lockedWhen) as before.
 */
export function cancelPicking(db, picking) {
  const start = read(db, 'stock.picking', picking.id);
  if (!start) throw new Error('Transfer not found');
  if (start.state === 'done') throw new Error("You cannot cancel a stock move that has been set to 'Done'. Create a return in order to reverse the moves which took place.");
  let next = db;
  const cancelled = [];
  const seen = new Set();
  const cancel = (id) => {
    const p = read(next, 'stock.picking', id);
    if (!p || seen.has(p.id) || !OPEN.includes(p.state)) return;
    seen.add(p.id);
    next = write(next, 'stock.picking', p.id, { state: 'cancel' });
    cancelled.push(p);
    for (const later of search(next, 'stock.picking').filter((x) => x.move_orig_picking_id === p.id && OPEN.includes(x.state))) cancel(later.id);
  };
  cancel(start.id);
  for (const p of cancelled) next = leaveBatch(next, p.id);
  // Purchase lines bought for a sale: the cancelled receipts no longer supply it. The order itself still counts as a
  // supplier through its other transfers (a done receipt, an open backorder), so it is judged as one of the "other" orders.
  const orders = new Set(cancelled.map((p) => p.purchase_id).filter((id) => id != null));
  for (const id of orders) {
    const order = read(next, 'purchase.order', id);
    if (order?.sale_id && order.state === 'purchase' && orderPickings(next, order).length) next = propagateCancel(next, { ...order, id: null });
  }
  return next;
}

/** Odoo: a cancelled transfer leaves its batch when some other transfer of the batch is not cancelled. */
function leaveBatch(db, pickingId) {
  let next = db;
  for (const batch of search(next, 'stock.picking.batch')) {
    const lines = batch.picking_lines ?? [];
    if (!lines.some((l) => l.picking_id === pickingId)) continue;
    const others = lines.filter((l) => l.picking_id !== pickingId);
    if (others.some((l) => { const p = read(next, 'stock.picking', l.picking_id); return p && p.state !== 'cancel'; })) {
      next = write(next, 'stock.picking.batch', batch.id, { picking_lines: others });
    }
  }
  return next;
}

/**
 * Odoo's do_unreserve: the reserved stock goes back to free stock and the transfer waits for availability again
 * ("Waiting"), until Check Availability reserves it anew. Quantities already entered stay on the lines, as Odoo keeps
 * picked move lines.
 */
export function unreservePicking(db, picking) {
  const r = read(db, 'stock.picking', picking.id);
  if (!r) throw new Error('Transfer not found');
  if (r.state === 'done') throw new Error("You cannot unreserve a stock move that has been set to 'Done'.");
  if (r.state !== 'ready' || !RESERVING.includes(r.picking_type)) return db;
  return write(db, 'stock.picking', r.id, { state: 'waiting' });
}

export const pickingActionModels = {
  get 'stock.picking'() {
    const picking = purchaseReceiptModels['stock.picking'];
    const buttons = picking.form.buttons.map((b) => (b.label !== 'Cancel' ? b : {
      label: 'Cancel', when: (r) => OPEN.includes(r.state), run: (db, r) => ({ db: cancelPicking(db, r) }),
    }));
    const at = buttons.findIndex((b) => b.label === 'Cancel');
    const unreserve = { label: 'Unreserve', when: (r) => r.state === 'ready' && RESERVING.includes(r.picking_type), run: (db, r) => ({ db: unreservePicking(db, r) }) };
    return { ...picking, form: { ...picking.form, buttons: [...buttons.slice(0, at), unreserve, ...buttons.slice(at)] } };
  },
};
