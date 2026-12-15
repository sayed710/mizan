// Purchase ↔ Accounting (audit package 1): the month-end "Bill to Receive" /
// "Prepaid Expense" filters, the Accrued Expense Entry action and the Bills smart button counting refunds.
// Last of the purchase.order chain: extends purchaseOrderLineModels['purchase.order'].
import { purchaseOrderLineModels } from './purchase-order-lines.js';
import { purchaseLineId } from './purchase-links.js';
import { accrualWizardSpec, createAccrualEntry, hasAccrualRows, receivedManually } from './purchase-accrual.js';

/** Bills and refunds of an order (Odoo `invoice_ids`): linked by the order itself or by one of its lines. */
export function orderBills(db, order) {
  const lineIds = new Set((order.order_line ?? []).map((l) => l.id).filter((id) => id != null));
  return (db.records['account.move'] ?? []).filter((m) => ['in_invoice', 'in_refund'].includes(m.move_type)
    && (m.purchase_id === order.id || (m.invoice_line_ids ?? []).some((l) => lineIds.has(purchaseLineId(db, l, m.purchase_id)))));
}

/** Where the Bills smart button opens: the one bill, or the list of the order's bills and refunds. */
const billsTarget = (order, db) => {
  const bills = orderBills(db, order);
  if (bills.length === 1) return `accounting/${bills[0].move_type === 'in_refund' ? 'refunds' : 'bills'}/${bills[0].id}`;
  const leaf = bills.every((m) => m.move_type === 'in_invoice') ? 'bills' : bills.every((m) => m.move_type === 'in_refund') ? 'refunds' : 'entries';
  return bills.length ? `accounting/${leaf}?view=list&rel=id:${bills.map((m) => m.id).join(',')}` : `accounting/bills?view=list&rel=purchase_id:${order.id}`;
};

/**
 * Server-side rule of a service's received quantity, recorded with the order's Received Quantities button (Odoo 20
 * purchase_views.xml: `qty_received` is shown once the order is confirmed and is readonly unless
 * `qty_received_method == 'manual'`): a service line's received quantity is
 * recorded by hand, as a number, never below zero, and only on an order that is confirmed before and after the
 * change, so neither an RFQ nor the write that confirms it can bring one in. An order created already confirmed (an
 * import, or a sync of an order confirmed offline) may carry its services' quantities; an RFQ is created without.
 * A value left unchanged is never refused, so cancelling, setting to draft and confirming again keep it, as in Odoo.
 * Goods lines are filled by their receipts, which write the same field, so they are not checked here; the form never
 * offers them for editing.
 */
export function receivedQtyError(db, before, after) {
  const confirmed = after.state === 'purchase' && (!before || before.state === 'purchase');
  const previous = before?.order_line ?? [];
  const byId = new Map(previous.filter((l) => l.id != null).map((l) => [l.id, l]));
  for (const [index, line] of (after.order_line ?? []).entries()) {
    if (!receivedManually(db, line)) continue;
    const old = !before ? undefined : line.id != null && byId.size ? byId.get(line.id) : previous[index];
    const raw = line.qty_delivered;
    if (raw === old?.qty_delivered) continue;
    if (raw != null && (typeof raw !== 'number' || !Number.isFinite(raw))) return 'The received quantity must be a number';
    const qty = raw ?? 0;
    if (qty < 0) return 'Received quantities cannot be negative';
    if (qty === (Number(old?.qty_delivered) || 0)) continue;
    if (!confirmed) return 'The received quantity of a service can only be recorded on a confirmed purchase order';
  }
  return null;
}

/** A down payment line only tracks what its bill charged in advance: it orders nothing and names no product. */
const downPaymentError = (after) => ((after.order_line ?? []).some((l) => l.is_downpayment && (Number(l.qty) || l.product_id))
  ? 'A down payment line has no product and no ordered quantity' : null);

export const purchaseAccountingModels = {
  get 'purchase.order'() {
    const purchase = purchaseOrderLineModels['purchase.order'];
    return {
      ...purchase,
      guard: (db, before, after, ctx, vals) => purchase.guard?.(db, before, after, ctx, vals) ?? receivedQtyError(db, before, after) ?? downPaymentError(after),
      fields: { ...purchase.fields, note: { type: 'text', label: 'Terms and Conditions', showLabel: true, placeholder: 'Define your terms and conditions …' } },
      filters: [
        ...(purchase.filters ?? []),
        [
          { id: 'bill_to_receive', label: 'Bill to Receive', fn: (r, db) => Boolean(db) && hasAccrualRows(db, r, 'bill_to_receive') },
          { id: 'prepaid_expense', label: 'Prepaid Expense', fn: (r, db) => Boolean(db) && hasAccrualRows(db, r, 'prepaid_expense') },
        ],
      ],
      listActions: [
        ...(purchase.listActions ?? []),
        {
          label: 'Accrued Expense Entry', requiresSelection: true, app: 'accounting',
          wizard: (db, ids) => accrualWizardSpec(db, ids),
          run: (db, ids, values) => createAccrualEntry(db, ids, values),
        },
      ],
      form: {
        ...purchase.form,
        tabs: purchase.form.tabs.map((tab, i) => (i ? tab : { ...tab, fields: [...tab.fields, 'note'] })),
        smart: (purchase.form.smart ?? []).map((s) => (s.label === 'Bills'
          ? { id: 'bills', label: 'Bills', value: (db, r) => (r.id == null ? 0 : orderBills(db, r).length), target: (r, db) => billsTarget(r, db) }
          : s)),
      },
    };
  },
};

