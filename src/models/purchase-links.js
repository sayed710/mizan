import { documentCurrency, roundCurrency } from '../money.js';
import { conversionRate } from './currency.js';
import { today } from './common.js';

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
export function billLineOf({ qty_delivered, qty_invoiced, purchase_method, purchase_line_key, technical_price_unit, price_pending, id, date_planned, date_promised, qty_received_method, qty_received_manual, propagate_cancel, orderpoint_id, move_dest_picking_id, so_line, ...line }) {
  return { ...line, purchase_line_id: id };
}

/** A bill line's unit price in the order's currency, at the order date. */
export function billedPrice(db, bill, order, price) {
  const from = documentCurrency(db, bill);
  const to = documentCurrency(db, order);
  if (from.id === to.id) return Number(price) || 0;
  const rate = conversionRate(db, from.id, to.id, order.date_order ?? today(), order.company_id ?? 1);
  if (!rate) throw new Error('Set an exchange rate between the bill and purchase order currencies first');
  return roundCurrency((Number(price) || 0) * rate, to);
}

/**
 * Whether the lines a confirmed, unlocked order gained all come from vendor bills in `db`: each carries the price,
 * discount and taxes of the bill line linked to it and, unless it is that line's down payment, its product, quantity
 * and unit. A Down Payments section may lead the down payments.
 */
export function linesAddedByBill(db, before, after) {
  const added = (after.order_line ?? []).slice((before.order_line ?? []).length);
  if (before.state !== 'purchase' || after.state !== 'purchase' || before.locked || !added.length) return false;
  const billed = new Map((db.records?.['account.move'] ?? []).filter((m) => m.move_type === 'in_invoice' && m.state !== 'cancel')
    .flatMap((m) => (m.invoice_line_ids ?? []).filter((l) => l.purchase_line_id != null).map((l) => [l.purchase_line_id, { bill: m, line: l }])));
  const fromBill = (l) => {
    const { bill, line } = billed.get(l.id) ?? {};
    if (!line || Math.abs(billedPrice(db, bill, after, line.price_unit) - (Number(l.price_unit) || 0)) > 1e-6
      || (Number(line.discount) || 0) !== (Number(l.discount) || 0) || (Number(line.tax) || 0) !== (Number(l.tax) || 0)
      || JSON.stringify(line.tax_ids ?? []) !== JSON.stringify(l.tax_ids ?? [])) return false;
    return l.is_downpayment ? line.is_downpayment === true
      : line.product_id === l.product_id && Number(line.qty) === Number(l.qty) && (!line.uom_id || line.uom_id === l.uom_id);
  };
  const charges = added.filter((l) => !l.display_type);
  return charges.length > 0 && charges.every(fromBill)
    && added.filter((l) => l.display_type).every((l) => l.display_type === 'line_section' && l.is_downpayment && charges.some((c) => c.is_downpayment));
}
