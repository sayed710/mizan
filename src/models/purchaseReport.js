// Purchase Analysis (Odoo 20 `purchase.report`, with the purchase_stock additions): a read-only model built from
// live purchase order lines, one row per line, like Mizan's Invoice Analysis (invoiceReport.js).
import { read } from '../orm.js';
import { addDays, commercialPartnerId, monthFilters, today } from './common.js';
import { companyCurrencyRecord, documentCurrency, round, roundCurrency } from '../money.js';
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

/**
 * Services are billed on ordered quantities; goods follow the product's current bill control, as billing itself
 * does (billcontrol.js) and as Odoo's report reads product_tmpl_id.purchase_method.
 */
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

/** The company currency, or null when it is not configured. */
function companyCurrencyOrNull(db, companyId) {
  try { return companyCurrencyRecord(db, companyId); } catch { return null; }
}

/**
 * Odoo's consolidation_rate (res.currency.rate.consolidation.mixin): when the selected companies keep books in
 * more than one currency, each company's amounts are converted to the current company's currency at today's
 * rate, so totals never add unlike currencies. Returns the currency amounts are reported in and, per company
 * currency, the factor to apply (null when no rate is available: the amounts are then unavailable).
 */
function consolidation(db) {
  const current = db.settings?.current_company_id ?? 1;
  const allowed = db.settings?.allowed_company_ids ?? [current];
  const target = companyCurrencyOrNull(db, current);
  const currencies = new Set(allowed.map((id) => companyCurrencyOrNull(db, id)?.id ?? null));
  if (currencies.size <= 1) return { currency: null, factor: () => 1 };
  const date = today();
  return {
    currency: target,
    factor: (own) => {
      if (!target || !own) return null;
      if (own.id === target.id) return 1;
      try { return conversionRate(db, own.id, target.id, date, current); } catch { return null; }
    },
  };
}

/**
 * Read-only rows of Odoo 20 `purchase.report`: one per purchase order line (sections and notes skipped), with
 * quantities in the product's reference unit and amounts in the company currency at the order date (consolidated
 * into the current company's currency when the selected companies use several). An amount that cannot be
 * converted (a currency or rate is missing) is null, and the report's totals for its group are then unavailable.
 * The confirmation date `date_approve` is stamped when an order is confirmed (purchaseVendor.js). Fields owned by
 * other purchase modules (buyer `user_id`, `effective_date`) are read when the order carries them, null otherwise.
 */
export function purchaseReportLines(db) {
  const rows = [];
  const pickingsByOrder = new Map();
  for (const p of db.records['stock.picking'] ?? []) {
    if (p.purchase_id == null) continue;
    if (!pickingsByOrder.has(p.purchase_id)) pickingsByOrder.set(p.purchase_id, []);
    pickingsByOrder.get(p.purchase_id).push(p);
  }
  const consolidated = consolidation(db);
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
    // A rate of 1 only once both currencies are known and equal: without them the amounts are unavailable.
    let rate = null;
    if (ownCurr && docCurr) {
      if (docCurr.id === ownCurr.id) rate = 1;
      else {
        try { rate = conversionRate(db, ownCurr.id, docCurr.id, date, companyId); } catch { rate = null; }
      }
    }
    const factor = rate > 0 ? consolidated.factor(ownCurr) : null;
    const valid = factor != null && factor > 0;
    const converted = (amount) => (valid ? (number(amount) / rate) * factor : null);
    const toCompany = (amount) => (valid ? roundCurrency(converted(amount), consolidated.currency ?? ownCurr) : null);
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
      const policy = product ? billPolicy(product) : (line.purchase_method ?? 'receive');
      const taxes = computeLineTaxes(line, { currency: docCurr, side: 'invoice' });
      const planned = line.date_planned ?? order.date_planned ?? null;
      // Two decimals as in Odoo, or the currency's when finer: a whole-unit currency would distort a group's weighted average.
      const average = qtyOrdered && valid ? roundCurrency(converted((number(line.qty) * number(line.price_unit)) / qtyOrdered), { rounding: Math.min(0.01, Number((consolidated.currency ?? ownCurr).rounding) || 0.01) }) : null;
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
        currency_id: (consolidated.currency ?? ownCurr)?.id ?? null,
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
    // Charted by order deadline: unlike the confirmation date, every row (RFQs included) has one.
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
        // Odoo's domain is [('date_order', '>=', 'today -365d')]: a lower bound only, so an order whose deadline
        // is still ahead stays in the default view on purpose.
        { id: 'order_date_last_year', label: 'Order Deadline: Last 365 Days', fn: (r) => Boolean(r.date_order) && String(r.date_order).slice(0, 10) >= addDays(today(), -365) },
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
      // Amounts are already in the row's reporting currency (`currency_id`, the same on every row): shown in it and
      // totalled as they are (`consolidated`), never converted again from the originating company's currency.
      // `unavailableIfNull`: a group holding an amount that could not be converted shows no total (aggregate
      // returns null, drawn as a dash) instead of a partial one; a real zero stays zero.
      price_total: ro({ type: 'monetary', label: 'Total', currencyField: 'currency_id', consolidated: true, optional: 'show', unavailableIfNull: true }),
      untaxed_total: ro({ type: 'monetary', label: 'Untaxed Total', currencyField: 'currency_id', consolidated: true, optional: 'hide', unavailableIfNull: true }),
      // Odoo averages the cost weighted by ordered quantity, not row by row. A line with no ordered quantity has
      // no average of its own (weight 0), so availability follows the untaxed total.
      price_average: ro({ type: 'monetary', label: 'Average Cost', currencyField: 'currency_id', consolidated: true, groupOperator: 'avg', avgWeight: 'qty_ordered', unavailableIfNull: 'untaxed_total' }),
      weight: ro({ type: 'float', label: 'Gross Weight' }),
      volume: ro({ type: 'float', label: 'Volume' }),
      qty_ordered: ro({ type: 'float', label: 'Qty Ordered', optional: 'hide' }),
      qty_received: ro({ type: 'float', label: 'Qty Received', optional: 'hide' }),
      qty_billed: ro({ type: 'float', label: 'Qty Billed', optional: 'hide' }),
      qty_to_be_billed: ro({ type: 'float', label: 'Qty to be Billed', optional: 'hide' }),
    },
  },
};
