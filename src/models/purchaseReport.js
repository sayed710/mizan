// Purchase Analysis (Odoo 20 `purchase.report`, with the purchase_stock additions): a read-only model built from
// live purchase order lines, one row per line, like Mizan's Invoice Analysis (invoiceReport.js).
import { read } from '../orm.js';
import { commercialPartnerId, monthFilters, today } from './common.js';
import { companyCurrencyRecord, documentCurrency, round } from '../money.js';
import { conversionRate } from './currency.js';
import { computeLineTaxes, isSectionOrNote } from './taxes.js';

const number = (n) => Number(n) || 0;

/** A date or datetime string as epoch milliseconds (a zone-less value is read as UTC), or null. */
function epoch(value) {
  if (!value) return null;
  const text = String(value);
  const iso = text.length === 10 ? `${text}T00:00:00Z` : /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** Days from `from` to `to`, two decimals (Odoo's EXTRACT(epoch FROM AGE(to, from)) / 86400); null when either is missing. */
export function daysBetween(to, from) {
  const a = epoch(to), b = epoch(from);
  return a == null || b == null ? null : round((a - b) / 86400000);
}

/** Units of the product's reference unit per unit of the line's unit (Odoo's COALESCE factor ratio: 1 when unknown). */
function uomRatio(db, lineUomId, refUomId) {
  if (!lineUomId || !refUomId || lineUomId === refUomId) return 1;
  const from = read(db, 'uom.uom', lineUomId);
  const to = read(db, 'uom.uom', refUomId);
  if (!from || !to || from.category_id !== to.category_id || !(Number(from.ratio) > 0) || !(Number(to.ratio) > 0)) return 1;
  return Number(from.ratio) / Number(to.ratio);
}

/** Services are billed on ordered quantities; goods follow the product's bill control (billcontrol.js). */
const billPolicy = (product) => (product?.type === 'service' ? 'purchase' : product?.purchase_method ?? 'receive');

/**
 * When the goods of an order first arrived: the order's own `effective_date` when another module stores it,
 * else the earliest done receipt of the order that is not a return.
 */
export function orderEffectiveDate(db, order, pickingsByOrder = null) {
  if (order.effective_date) return order.effective_date;
  const pickings = pickingsByOrder ? (pickingsByOrder.get(order.id) ?? []) : (db.records['stock.picking'] ?? []).filter((p) => p.purchase_id === order.id);
  const dates = pickings.filter((p) => p.state === 'done' && !p.return_of && p.date_done).map((p) => p.date_done);
  return dates.length ? dates.reduce((min, d) => (epoch(d) < epoch(min) ? d : min)) : null;
}

/**
 * Read-only rows of Odoo 20 `purchase.report`: one per purchase order line (sections and notes skipped), with
 * quantities in the product's reference unit and amounts in the company currency at the order date.
 * Fields owned by other purchase modules (buyer `user_id`, confirmation date `date_approve`, `effective_date`)
 * are read when the order carries them and are null otherwise.
 */
export function purchaseReportLines(db) {
  const rows = [];
  const pickingsByOrder = new Map();
  for (const p of db.records['stock.picking'] ?? []) {
    if (p.purchase_id == null) continue;
    if (!pickingsByOrder.has(p.purchase_id)) pickingsByOrder.set(p.purchase_id, []);
    pickingsByOrder.get(p.purchase_id).push(p);
  }
  for (const order of db.records['purchase.order'] ?? []) {
    const companyId = order.company_id ?? 1;
    let ownCurr, docCurr;
    try {
      ownCurr = companyCurrencyRecord(db, companyId);
      docCurr = documentCurrency(db, order);
    } catch {
      ownCurr = null;
      docCurr = null;
    }
    const date = order.date_order ?? today();
    let rate = 1;
    if (ownCurr && docCurr && docCurr.id !== ownCurr.id) {
      try { rate = conversionRate(db, ownCurr.id, docCurr.id, date, companyId); } catch { rate = null; }
    }
    const toCompany = (amount) => (rate == null || !(rate > 0) ? null : round(number(amount) / rate));
    const partner = order.partner_id ? read(db, 'res.partner', order.partner_id) : null;
    const commercialId = order.partner_id ? commercialPartnerId(db, order.partner_id) : null;
    const effectiveDate = orderEffectiveDate(db, order, pickingsByOrder);
    const delay = order.date_approve ? daysBetween(order.date_approve, order.date_order) : null;

    (order.order_line ?? []).forEach((line, index) => {
      if (isSectionOrNote(line)) return;
      const product = line.product_id ? read(db, 'product', line.product_id) : null;
      const refUomId = product?.uom_id ?? line.uom_id ?? null;
      const ratio = uomRatio(db, line.uom_id, refUomId);
      const qtyOrdered = number(line.qty) * ratio;
      const qtyReceived = number(line.qty_delivered) * ratio;
      const qtyBilled = number(line.qty_invoiced) * ratio;
      const policy = line.purchase_method ?? billPolicy(product);
      const taxes = computeLineTaxes(line, { currency: docCurr, side: 'invoice' });
      const planned = line.date_planned ?? order.date_planned ?? null;
      const average = qtyOrdered && rate > 0 ? round((number(line.qty) * number(line.price_unit)) / rate / qtyOrdered) : null;
      rows.push({
        id: order.id * 10000 + index + 1,
        order_id: order.id,
        date_order: order.date_order ?? null,
        date_approve: order.date_approve ?? null,
        effective_date: effectiveDate,
        state: order.state ?? 'draft',
        partner_id: order.partner_id ?? null,
        commercial_partner_id: commercialId,
        country_id: partner?.country_id ?? null,
        user_id: order.user_id ?? null,
        company_id: companyId,
        fiscal_position_id: order.fiscal_position_id ?? null,
        product_id: line.product_id ?? null,
        category_id: product?.categ_id ?? null,
        uom_id: refUomId,
        currency_id: ownCurr?.id ?? null,
        delay,
        delay_pass: daysBetween(planned, order.date_order),
        days_to_arrival: daysBetween(effectiveDate ?? planned, order.date_order),
        nbr_lines: 1,
        price_total: toCompany(taxes.total),
        untaxed_total: toCompany(taxes.untaxed),
        price_average: average,
        weight: number(product?.weight) * qtyOrdered,
        volume: number(product?.volume) * qtyOrdered,
        qty_ordered: qtyOrdered,
        qty_received: qtyReceived,
        qty_billed: qtyBilled,
        qty_to_be_billed: (policy === 'purchase' ? qtyOrdered : qtyReceived) - qtyBilled,
      });
    });
  }
  return rows;
}

const STATES = [['draft', 'Draft RFQ'], ['sent', 'RFQ Sent'], ['to approve', 'To Approve'], ['purchase', 'Purchase Order'], ['cancel', 'Cancelled']];
const ro = (def) => ({ ...def, readonly: true });

export const purchaseReportModels = {
  'purchase.report': {
    label: 'Purchase Analysis',
    readonly: true,
    records: purchaseReportLines,
    openHash: (r) => (r?.order_id ? `#/open/purchase.order/${r.order_id}` : null),
    views: ['graph', 'pivot', 'list'],
    // Odoo charts untaxed totals by confirmation date; the order date is used here because the confirmation
    // date is only set on orders confirmed once a module stores it.
    graph: { groupBy: 'date_order', measure: 'untaxed_total' },
    pivot: { row: 'category_id', measure: 'untaxed_total' },
    searchFields: ['order_id', 'partner_id', 'product_id', 'user_id', 'category_id', 'company_id'],
    filters: [
      [
        { id: 'quotes', label: 'Requests for Quotation', fn: (r) => ['draft', 'sent'].includes(r.state) },
        { id: 'orders', label: 'Purchase Orders', fn: (r) => !['draft', 'sent', 'cancel'].includes(r.state) },
      ],
      [
        ...monthFilters('date_order', 'Order Deadline'),
        { id: 'order_date_last_year', label: 'Order Deadline: Last 365 Days', fn: (r) => daysBetween(today(), r.date_order) != null && daysBetween(today(), r.date_order) <= 365 },
      ],
      monthFilters('date_approve', 'Confirmation Date', (r) => (r.date_approve ? String(r.date_approve) : null)),
    ],
    defaultFilters: ['orders', 'order_date_last_year'],
    groupBys: ['partner_id', 'country_id', 'user_id', 'order_id', 'product_id', 'category_id', 'state', 'company_id', 'date_order', 'date_approve'],
    list: ['date_order', 'order_id', 'partner_id', 'product_id', 'category_id', 'user_id', 'company_id', 'qty_ordered', 'qty_received', 'qty_billed', 'qty_to_be_billed', 'untaxed_total', 'price_total', 'state'],
    form: {
      title: 'order_id',
      lockedWhen: () => true,
      groups: [
        ['order_id', 'state', 'date_order', 'date_approve', 'effective_date', 'partner_id', 'commercial_partner_id', 'country_id', 'user_id', 'company_id', 'fiscal_position_id'],
        ['product_id', 'category_id', 'uom_id', 'qty_ordered', 'qty_received', 'qty_billed', 'qty_to_be_billed', 'untaxed_total', 'price_total', 'price_average', 'delay', 'delay_pass', 'days_to_arrival', 'weight', 'volume'],
      ],
    },
    fields: {
      order_id: ro({ type: 'many2one', relation: 'purchase.order', label: 'Order', optional: 'show' }),
      date_order: ro({ type: 'date', label: 'Order Deadline' }),
      date_approve: ro({ type: 'datetime', label: 'Confirmation Date', optional: 'hide' }),
      effective_date: ro({ type: 'datetime', label: 'Effective Date', optional: 'hide' }),
      state: ro({ type: 'selection', label: 'Status', options: STATES, optional: 'show' }),
      partner_id: ro({ type: 'many2one', relation: 'res.partner', label: 'Vendor', optional: 'show' }),
      commercial_partner_id: ro({ type: 'many2one', relation: 'res.partner', label: 'Commercial Entity' }),
      country_id: ro({ type: 'many2one', relation: 'res.country', label: 'Partner Country', optional: 'hide' }),
      user_id: ro({ type: 'many2one', relation: 'hr.employee', label: 'Buyer', optional: 'show' }),
      company_id: ro({ type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, optional: 'show' }),
      fiscal_position_id: ro({ type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' }),
      product_id: ro({ type: 'many2one', relation: 'product', label: 'Product', optional: 'show' }),
      category_id: ro({ type: 'many2one', relation: 'product.category', label: 'Product Category', optional: 'show' }),
      uom_id: ro({ type: 'many2one', relation: 'uom.uom', label: 'Reference Unit of Measure' }),
      currency_id: ro({ type: 'many2one', relation: 'res.currency', label: 'Currency', hidden: true }),
      delay: ro({ type: 'float', label: 'Days to Confirm', groupOperator: 'avg', help: 'Amount of time between purchase approval and order by date.' }),
      delay_pass: ro({ type: 'float', label: 'Days to Receive', groupOperator: 'avg', help: 'Amount of time between date planned and order by date for each purchase order line.' }),
      days_to_arrival: ro({ type: 'float', label: 'Effective Days To Arrival', groupOperator: 'avg' }),
      nbr_lines: ro({ type: 'integer', label: '# of Lines', measure: true }),
      price_total: ro({ type: 'monetary', label: 'Total', currency: 'company', optional: 'show' }),
      untaxed_total: ro({ type: 'monetary', label: 'Untaxed Total', currency: 'company', optional: 'hide' }),
      // Odoo averages the cost weighted by ordered quantity, not row by row.
      price_average: ro({ type: 'monetary', label: 'Average Cost', currency: 'company', groupOperator: 'avg', avgWeight: 'qty_ordered' }),
      weight: ro({ type: 'float', label: 'Gross Weight' }),
      volume: ro({ type: 'float', label: 'Volume' }),
      qty_ordered: ro({ type: 'float', label: 'Qty Ordered', optional: 'hide' }),
      qty_received: ro({ type: 'float', label: 'Qty Received', optional: 'hide' }),
      qty_billed: ro({ type: 'float', label: 'Qty Billed', optional: 'hide' }),
      qty_to_be_billed: ro({ type: 'float', label: 'Qty to be Billed', optional: 'hide' }),
    },
  },
};
