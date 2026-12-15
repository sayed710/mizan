/** Resolve a legacy key only when it identifies one purchase line unambiguously. */
export function purchaseLineId(db, line, orderId = null) {
  if (line.purchase_line_id != null) return line.purchase_line_id;
  if (!line.purchase_line_key) return null;
  const lines = (db.records?.['purchase.order'] ?? []).filter((order) => !orderId || order.id === orderId)
    .flatMap((order) => (order.order_line ?? []).filter((item) => item.purchase_line_key === line.purchase_line_key));
  return lines.length === 1 ? lines[0].id : null;
}

/** The product's bill control. Without a stored choice services are billed on ordered quantities and goods on received ones. */
export const billPolicy = (product) => product?.purchase_method ?? (product?.type === 'service' ? 'purchase' : 'receive');

/** An order line as its bill line: receipt, pricing and billing bookkeeping stays on the order, the bill keeps the link. */
export function billLineOf({ qty_delivered, qty_invoiced, purchase_method, purchase_line_key, technical_price_unit, price_pending, id, date_planned, date_promised, qty_received_method, qty_received_manual, propagate_cancel, orderpoint_id, ...line }) {
  return { ...line, purchase_line_id: id };
}

/**
 * Whether the lines a confirmed, unlocked order gained all come from vendor bills in `db`: each is billed by a bill
 * line of the same product (or is the down payment of one); a Down Payments section may lead them.
 */
export function linesAddedByBill(db, before, after) {
  const added = (after.order_line ?? []).slice((before.order_line ?? []).length);
  if (before.state !== 'purchase' || after.state !== 'purchase' || before.locked || !added.length) return false;
  const billed = new Map((db.records?.['account.move'] ?? []).filter((m) => m.move_type === 'in_invoice' && m.state !== 'cancel')
    .flatMap((m) => (m.invoice_line_ids ?? []).filter((l) => l.purchase_line_id != null).map((l) => [l.purchase_line_id, l])));
  return added.every((l) => (l.display_type ? l.is_downpayment
    : billed.has(l.id) && (l.is_downpayment || (billed.get(l.id).product_id === l.product_id && Number(billed.get(l.id).qty) === Number(l.qty)))));
}
