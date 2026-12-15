// Received, billed and accrued quantities of purchase order lines at a date, split out of purchase-accrual.js so
// that modules which only read these quantities (analyticplus.js for budget commitments) need not import
// purchase-accrual.js, which imports accounting.js. analyticplus.js sits in the deferred.js -> analyticplus.js ->
// ... -> accounting.js -> deferred.js import cycle; pulling accounting.js in from analyticplus.js made accounting.js
// evaluate before deferred.js and lost the posting and hash-chain hooks it registers there. Keep this module a leaf:
// it must not import accounting.js, deferred.js, company.js, analyticplus.js or purchase-accrual.js.
import { read } from '../orm.js';
import { today } from './common.js';
import { linesWithAddedQty, linesWithRemovedQty, purchaseLinesInvoicedOver } from './sales.js';
import { isSectionOrNote } from './taxes.js';

const records = (db, model) => db.records?.[model] ?? [];
const moveDate = (m) => m?.date ?? m?.invoice_date ?? null;

/** A product line of the order, not a section or a note. */
export const productLine = (line) => Boolean(line?.product_id) && !line.display_type && !isSectionOrNote(line);

/**
 * A line whose received quantity is entered by hand (Odoo `qty_received_method` 'manual'): a service. Goods are
 * received through receipts (purchase_stock's 'stock_moves'), so their received quantity is never typed.
 */
export const receivedManually = (db, line) => productLine(line) && read(db, 'product', line.product_id)?.type === 'service';

/**
 * Received quantity of each order line as of `date`, in the line's unit. On or after today it is the stored
 * received quantity, a receipt validated with a later effective date included: as Odoo 20 (`_date_in_the_past`),
 * only a past date is replayed, so today's close sees every validated receipt. Before today the order's done
 * receipts (and their returns) dated up to `date` are replayed
 * exactly as validating them filled the lines. Services are never received through a receipt: their received
 * quantity is the one set on the line (Odoo's manual `qty_received_manual`), whatever the date and whether they are
 * billed on ordered or received quantities, so a service billed before anything is recorded as received is billed
 * not received.
 *
 * Deliberately as Odoo 20, a service's received quantity is undated: `_prepare_qty_received` returns
 * `qty_received_manual` for a past date too, so a close at any date, earlier ones included, sees the quantity set on
 * the line now (live evidence E086: the buyer edits the Received cell, no date is kept). Mizan keeps no history to
 * replay either.
 *
 * The buyer types that quantity in the Received cell of the service line on the confirmed order, as in Odoo 20
 * (purchase_views.xml: `qty_received` readonly unless `qty_received_method == 'manual'`, shown once the order is
 * confirmed); see purchaseaccounting.js for the editable cell and the server-side guard.
 */
export function receivedQtyAt(db, order, date = today()) {
  const stored = order.order_line ?? [];
  let lines = stored;
  if (date < today()) {
    lines = lines.map((l) => ({ ...l, qty_delivered: 0 }));
    const done = records(db, 'stock.picking')
      .filter((p) => p.purchase_id === order.id && p.state === 'done' && (!p.sale_id || p.picking_type === 'dropship') && p.date_done && p.date_done <= date)
      .sort((a, b) => a.date_done.localeCompare(b.date_done) || a.id - b.id);
    for (const p of done) {
      const moves = p.picking_type === 'dropship' ? (p.move_ids ?? []).map((m) => ({ ...m, so_line: m.po_line })) : (p.move_ids ?? []);
      lines = (p.return_of ? linesWithRemovedQty : linesWithAddedQty)(db, { ...order, order_line: lines }, 'qty_delivered', moves);
    }
  }
  return lines.map((l, i) => Number((receivedManually(db, l) ? stored[i] : l)?.qty_delivered) || 0);
}

/**
 * Billed quantity of each order line as of `date`: bills less refunds that are not cancelled and whose bill date
 * is on or before `date` (Odoo `qty_invoiced_at_date`); on or after today, the stored billed quantity.
 *
 * Deliberately as Odoo 20, confirmed on a live Odoo (parity evidence E080/E081) and in its source
 * (purchase/models/purchase_order_line.py `_prepare_qty_invoiced`: every bill line whose move is `not in ['cancel']`):
 * draft bills and refunds count as billed, so a received line covered by a draft bill is no longer "to receive" and is not accrued; and the
 * quantity goes by the bill date (`invoice_date`) while the billed value of a prepaid line goes by the accounting
 * date of posted bills (postedBilledValue), as Odoo's `_get_invoice_lines` and `_get_purchase_accrual_qty_and_price_unit` do.
 */
export function invoicedQtyAt(db, order, date = today()) {
  const lines = date < today()
    ? purchaseLinesInvoicedOver(db, order, (m) => Boolean(m.invoice_date) && m.invoice_date <= date)
    : order.order_line ?? [];
  return lines.map((l) => Number(l.qty_invoiced) || 0);
}

/**
 * Quantity of each order line (by index) that its automatic accrual entries put into the actuals of the period
 * `[from, to]`: entries posted on a date in the period whose reversal has not posted by `to`. It is the quantity the
 * entry accrued (received minus billed then, negative for billed not received), stored on the line when the entry is
 * created; an entry made before that was stored falls back to the quantities at its date. Budgets take it out of the
 * order's open commitment so an accrued cost is not counted both as achieved and as committed.
 */
export function accruedQtyInPeriod(db, order, { from = null, to = null } = {}) {
  const atDate = new Map();
  const quantitiesAt = (date) => {
    if (!atDate.has(date)) atDate.set(date, [receivedQtyAt(db, order, date), invoicedQtyAt(db, order, date)]);
    return atDate.get(date);
  };
  const moves = records(db, 'account.move');
  return (order.order_line ?? []).map((line, index) => (line.accrual_move_ids ?? []).reduce((sum, id) => {
    const move = read(db, 'account.move', id);
    const date = moveDate(move);
    if (move?.state !== 'posted' || !date || (from && date < from) || (to && date > to)) return sum;
    if (moves.some((m) => m.reversed_entry_id === move.id && m.state === 'posted' && (!to || moveDate(m) <= to))) return sum;
    const stored = Number(line.accrual_qty?.[id]);
    if (Number.isFinite(stored)) return sum + stored;
    const [received, invoiced] = quantitiesAt(date);
    return sum + (received[index] - invoiced[index]);
  }, 0));
}
