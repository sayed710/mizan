// Purchase ↔ Accounting (audit package 1): order currency on product lines, the month-end "Bill to Receive" /
// "Prepaid Expense" filters, the Accrued Expense Entry action and the Bills smart button counting refunds.
// Extends the latest purchase.order definition, billControlModels['purchase.order'].
import { today } from './common.js';
import { rateAt } from './currency.js';
import { billControlModels } from './billcontrol.js';
import { purchaseLineId } from './purchase-links.js';
import { vendorPrice } from './routes.js';
import { accrualWizardSpec, createAccrualEntry, hasAccrualRows } from './purchase-accrual.js';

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
 * Product cost in the order's currency (Odoo 20 `_compute_price_unit_and_date_planned_and_name`): without a vendor
 * pricelist row for the order's vendor, the line takes the product cost converted from the company currency at the
 * order date. Changing the order's currency later does not reprice existing lines, as in Odoo.
 */
function convertCost(line, key, db, record) {
  if (!['product_id', 'uom_id'].includes(key) || !line.product_id || !record?.currency_id) return line;
  const date = record.date_order || today();
  if (vendorPrice(db, line.product_id, { partnerId: record.partner_id, qty: line.qty, date, currencyId: record.currency_id, companyId: record.company_id, uomId: line.uom_id })) return line;
  const rate = rateAt(db, record.currency_id, date, record.company_id ?? 1);
  return rate === 1 ? line : { ...line, price_unit: (Number(line.price_unit) || 0) * rate };
}

export const purchaseAccountingModels = {
  get 'purchase.order'() {
    const purchase = billControlModels['purchase.order'];
    const lines = purchase.fields.order_line;
    return {
      ...purchase,
      fields: {
        ...purchase.fields,
        order_line: {
          ...lines,
          onchange: (line, key, db, record) => convertCost(lines.onchange ? lines.onchange(line, key, db, record) : line, key, db, record),
          fields: {
            ...lines.fields,
            accrual_move_ids: { type: 'many2many', relation: 'account.move', label: 'Accrual Entries', readonly: true, hidden: true, copy: false,
              help: "Accrual entries generated for this line, so it isn't accrued again while one is still standing (posted, not yet reversed or cancelled)." },
          },
        },
      },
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
        smart: (purchase.form.smart ?? []).map((s) => (s.label === 'Bills'
          ? { id: 'bills', label: 'Bills', value: (db, r) => (r.id == null ? 0 : orderBills(db, r).length), target: (r, db) => billsTarget(r, db) }
          : s)),
      },
    };
  },
};

