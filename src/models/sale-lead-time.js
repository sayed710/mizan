// Customer lead time (Odoo 20 sale / sale_stock): a product's Delivery Time (product.template sale_delay), each sale
// line's Lead Time (sale.order.line customer_lead), the order's expected date (sale.order _compute_expected_date) and the
// company's Security Lead Time for Sales (res.company security_lead), which plan the delivery of a confirmed order
// (sale_stock sale.order.line _prepare_procurement_values).
import { read } from '../orm.js';
import { addDays, today } from './common.js';
import { isSectionOrNote } from './taxes.js';

const wholeDays = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const set = (value) => value != null && value !== '';

/** A product's Delivery Time in days (Odoo sale_delay). */
export const productSaleDelay = (db, productId) => wholeDays(productId ? read(db, 'product', productId)?.sale_delay : 0);

/**
 * A sale line's Lead Time in days (Odoo customer_lead): what the line says, else its product's Delivery Time (Odoo
 * computes the stored value from the product; a line sent without one, from the shop or an import, takes it here).
 */
export const lineLeadDays = (db, line) => (set(line?.customer_lead) ? wholeDays(line.customer_lead) : productSaleDelay(db, line?.product_id));

/** Lines the expected date counts: goods, not sections or notes (Odoo: consumable products, no display type). */
const deliveredLine = (db, line) => Boolean(line?.product_id) && !isSectionOrNote(line) && read(db, 'product', line.product_id)?.type === 'goods';

/** Odoo sale.order.line _expected_date: the order date of a confirmed order (else today), plus the line's lead time. */
export const expectedBase = (order) => (order?.state === 'sale' && order.date_order ? order.date_order : today());

/** The company's Security Lead Time for Sales in days (Odoo security_lead; 0 while the setting is off). */
export function securityLeadDays(db, companyId) {
  const company = read(db, 'res.company', companyId ?? 1);
  return company?.use_security_lead ? Math.max(0, wholeDays(company.security_lead)) : 0;
}

/**
 * The order's expected date (Odoo sale.order _compute_expected_date with sale_stock's _select_expected_date): each goods
 * line's expected date, the earliest when shipping as soon as possible, the latest when shipping all at once. Null on a
 * cancelled order or one without goods.
 */
export function orderExpectedDate(db, order, base = expectedBase(order)) {
  if (!order || order.state === 'cancel') return null;
  const dates = (order.order_line ?? []).filter((l) => deliveredLine(db, l)).map((l) => addDays(base, lineLeadDays(db, l))).sort();
  if (!dates.length) return null;
  return order.picking_policy === 'one' ? dates.at(-1) : dates[0];
}

/**
 * What the delivery of an order confirmed on `base` is planned on (Odoo sale_stock _prepare_procurement_values): each
 * goods line is due on the promised date, else on its expected date (the order's when shipping all at once), and
 * planned that many Security Lead Time days earlier. `scheduled` is the transfer's date (the promised date, else the
 * order's expected date, less the security lead time); `lineDates[i]` the planned date of line i (null for other lines).
 */
export function saleProcurementDates(db, order, base = today()) {
  const security = securityLeadDays(db, order?.company_id);
  const expected = orderExpectedDate(db, { ...order, state: 'draft' }, base);
  const promised = order?.commitment_date || null;
  const deadline = (line) => promised || (order.picking_policy === 'one' ? expected : addDays(base, lineLeadDays(db, line)));
  const lineDates = (order?.order_line ?? []).map((l) => (deliveredLine(db, l) ? addDays(deadline(l), -security) : null));
  const due = promised || expected;
  return { scheduled: due ? addDays(due, -security) : null, lineDates };
}

/** Odoo sale.order _onchange_commitment_date: a promised date before the expected date may not be kept. */
export function commitmentWarning(db, order) {
  if (!order?.commitment_date || !['draft', 'sent'].includes(order.state ?? 'draft')) return null;
  const expected = orderExpectedDate(db, order);
  return expected && order.commitment_date < expected
    ? 'Requested date is too soon. The delivery date is sooner than the expected date. You may be unable to honor the delivery date.'
    : null;
}
