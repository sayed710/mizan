// Sales Analysis (Odoo 20 `sale.report`, with the sale_stock warehouse): a read-only model built from live sales
// order lines, one row per line, like Purchase Analysis (purchaseReport.js).
import { models } from '../registry.js';
import { read } from '../orm.js';
import { addDays, commercialPartnerId, monthFilters, today } from './common.js';
import { companyCurrencyRecord, documentCurrency, roundCurrency } from '../money.js';
import { conversionRate } from './currency.js';
import { invoiceConversionDate, invoiceCurrencyRate } from './ledger.js';
import { computeLineTaxes, isSectionOrNote } from './taxes.js';
import { qtyToInvoice } from './sale-invoicing.js';
import { consolidation, uomRatio } from './purchaseReport.js';

const number = (n) => Number(n) || 0;
const isConfirmed = (state) => !['draft', 'sent', 'cancel'].includes(state);

/** Units of `to` per unit of `from` on `date`; null when a currency or rate is missing. */
function rateOrNull(db, from, to, date, companyId) {
  if (!from || !to) return null;
  if (from.id === to.id) return 1;
  try { return conversionRate(db, from.id, to.id, date, companyId); } catch { return null; }
}

/**
 * Untaxed amount the posted invoices (less credit notes) hold per order line, in the order's currency, keyed by
 * line index; key -1 is the down payments, which Mizan keeps on invoices only. NaN marks a missing rate.
 */
function invoicedByLine(db, order, moves, orderCurrency, ownCurrency, companyId) {
  const amounts = new Map();
  if (!moves.length) return amounts;
  const add = (map, key, amount) => map.set(key, (map.get(key) ?? 0) + amount);
  const units = (line) => number(line.qty) * uomRatio(db, line.uom_id, read(db, 'product', line.product_id)?.uom_id);
  const lines = order.order_line ?? [];
  const byKey = new Map(lines.flatMap((l, i) => (l.sale_line_key ? [[l.sale_line_key, i]] : [])));
  const linkedQty = new Map();
  const unlinked = new Map();
  for (const move of moves) {
    let currency = null, rate = null;
    try {
      currency = documentCurrency(db, move);
      // Through the company currency at the invoice's own rate, which may be typed by hand.
      rate = currency?.id === orderCurrency?.id ? 1
        : rateOrNull(db, ownCurrency, orderCurrency, invoiceConversionDate(move), companyId) / invoiceCurrencyRate(db, move);
    } catch { /* the amount is unavailable */ }
    const sign = move.move_type === 'out_refund' ? -1 : 1;
    for (const line of move.invoice_line_ids ?? []) {
      if (isSectionOrNote(line)) continue;
      const at = line.down_payment_key ? -1 : byKey.get(line.sale_line_key);
      const amount = rate > 0 ? sign * computeLineTaxes(line, { currency, side: sign < 0 ? 'refund' : 'invoice' }).untaxed * rate : NaN;
      if (at !== undefined) {
        add(amounts, at, amount);
        if (at >= 0) add(linkedQty, at, sign * units(line));
      } else if (!line.sale_line_key && line.product_id) {
        const group = unlinked.get(line.product_id) ?? { amount: 0, qty: 0 };
        unlinked.set(line.product_id, { amount: group.amount + amount, qty: group.qty + sign * units(line) });
      }
    }
  }
  // Lines invoiced before sale_line_key existed fill the product's order lines in order, as invoiced quantities do.
  for (const [productId, { amount, qty }] of unlinked) {
    const own = lines.flatMap((l, i) => (l.product_id === productId && !l.is_downpayment ? [i] : []));
    let left = qty;
    own.forEach((i, n) => {
      const last = n === own.length - 1;
      const take = last ? left : Math.min(left, Math.max(0, units(lines[i]) - (linkedQty.get(i) ?? 0)));
      left -= take;
      const share = qty > 0 ? take / qty : Number(last);
      if (share) add(amounts, i, amount * share);
    });
  }
  return amounts;
}

/** Odoo's line invoice status; `ordered`, `delivered` and `invoiced` are in the line's unit. */
function lineInvoiceStatus({ confirmed, downPayment, amountLeft, qtyLeft, policy, ordered, delivered, invoiced }) {
  if (!confirmed) return 'no';
  if (downPayment && amountLeft === 0) return 'invoiced';
  if (Math.abs(qtyLeft) > 1e-9) return 'to_invoice';
  if (policy === 'order' && ordered >= 0 && delivered > ordered + 1e-9) return 'upselling';
  return invoiced >= ordered - 1e-9 ? 'invoiced' : 'no';
}

/**
 * Read-only rows of Odoo 20 `sale.report`: one per sales order line (sections and notes skipped), with quantities
 * in the product's unit and amounts in the company currency at the order date (consolidated into the current
 * company's currency when the selected companies use several). An amount that cannot be computed is null and the
 * totals of its group are then unavailable: a missing rate, or, for invoiced amounts, a user whose apps do not
 * give them the invoices. Posted down payments not yet deducted get a row of their own, as Odoo's down payment line.
 */
export function saleReportLines(db) {
  const books = db.records['account.move'];
  const movesByOrder = new Map();
  for (const move of books ?? []) {
    if (move.sale_id == null || move.state !== 'posted' || !['out_invoice', 'out_refund'].includes(move.move_type)) continue;
    if (!movesByOrder.has(move.sale_id)) movesByOrder.set(move.sale_id, []);
    movesByOrder.get(move.sale_id).push(move);
  }
  const consolidated = consolidation(db);
  const rows = [];
  for (const order of db.records['sale.order'] ?? []) {
    const companyId = order.company_id ?? 1;
    const state = order.state ?? 'draft';
    const confirmed = isConfirmed(state);
    let ownCurrency = null, orderCurrency = null;
    try {
      ownCurrency = companyCurrencyRecord(db, companyId);
      orderCurrency = documentCurrency(db, order);
    } catch {
      // No currency configured: the amounts are unavailable.
    }
    // Odoo moves the order date to the confirmation; Mizan keeps it in date_confirmed.
    const date = (confirmed && order.date_confirmed) || order.date_order || null;
    const rate = rateOrNull(db, ownCurrency, orderCurrency, date ?? today(), companyId);
    const factor = rate > 0 ? consolidated.factor(ownCurrency) : null;
    const valid = factor != null && factor > 0;
    const reportCurrency = consolidated.currency ?? ownCurrency;
    const converted = (amount) => (number(amount) / rate) * factor;
    const toCompany = (amount) => (valid && Number.isFinite(amount) ? roundCurrency(converted(amount), reportCurrency) : null);

    const partner = order.partner_id ? read(db, 'res.partner', order.partner_id) : null;
    const head = {
      order_id: order.id,
      nbr_orders: order.id,
      date,
      state,
      invoice_status: models['sale.order'].fields.invoice_status.compute(order, db),
      partner_id: order.partner_id ?? null,
      commercial_partner_id: order.partner_id ? commercialPartnerId(db, order.partner_id) : null,
      country_id: partner?.country_id ?? null,
      state_id: partner?.state_id ?? null,
      partner_zip: partner?.zip ?? '',
      industry_id: partner?.industry_id ?? null,
      partner_tag_ids: partner?.tag_ids ?? [],
      user: order.user ?? '',
      company_id: companyId,
      warehouse_id: order.warehouse_id ?? null,
      pricelist_id: order.pricelist_id ?? null,
      currency_id: reportCurrency?.id ?? null,
    };
    const invoiced = invoicedByLine(db, order, movesByOrder.get(order.id) ?? [], orderCurrency, ownCurrency, companyId);

    (order.order_line ?? []).forEach((line, index) => {
      if (isSectionOrNote(line)) return;
      const product = line.product_id ? read(db, 'product', line.product_id) : null;
      const unitId = product?.uom_id ?? line.uom_id ?? null;
      const ratio = uomRatio(db, line.uom_id, unitId);
      const downPayment = Boolean(line.is_downpayment);
      const policy = product?.invoice_policy === 'delivery' ? 'delivery' : 'order';
      const ordered = downPayment ? 0 : number(line.qty);
      const delivered = downPayment ? 0 : number(line.qty_delivered);
      const invoicedQty = downPayment ? 0 : number(line.qty_invoiced);
      const qtyLeft = confirmed && !downPayment ? qtyToInvoice(db, line, order) : 0;
      const taxed = (qty) => computeLineTaxes({ ...line, qty }, { currency: orderCurrency, side: 'invoice' });
      const { untaxed, total } = taxed(ordered);
      const billed = invoiced.get(index) ?? 0;
      const amountInvoiced = books ? toCompany(billed) : null;
      const amountLeft = !confirmed ? 0 : books ? toCompany(taxed(policy === 'delivery' ? delivered : ordered).untaxed - billed) : null;
      const qtyOrdered = ordered * ratio;
      rows.push({
        ...head,
        id: order.id * 10000 + index + 1,
        line_name: line.name?.trim() || product?.name || '',
        line_invoice_status: lineInvoiceStatus({ confirmed: state === 'sale', downPayment, amountLeft, qtyLeft, policy, ordered, delivered, invoiced: invoicedQty }),
        product_id: line.product_id ?? null,
        product_tmpl_id: product ? (product.variant_of ?? product.id) : null,
        categ_id: product?.categ_id ?? null,
        product_uom_id: unitId,
        product_uom_qty: qtyOrdered,
        qty_delivered: delivered * ratio,
        qty_to_deliver: (ordered - delivered) * ratio,
        qty_invoiced: invoicedQty * ratio,
        qty_to_invoice: qtyLeft * ratio,
        price_subtotal: toCompany(untaxed),
        price_total: toCompany(total),
        untaxed_amount_to_invoice: amountLeft,
        untaxed_amount_invoiced: amountInvoiced,
        // Per product unit. Two decimals, or the currency's when finer, so a whole-unit currency keeps the average.
        price_unit: qtyOrdered && valid ? roundCurrency(converted((ordered * number(line.price_unit)) / qtyOrdered), { rounding: Math.min(0.01, Number(reportCurrency.rounding) || 0.01) }) : null,
        discount: number(line.discount),
        discount_amount: toCompany((ordered * number(line.price_unit) * number(line.discount)) / 100),
        weight: number(product?.weight) * qtyOrdered,
        volume: number(product?.volume) * qtyOrdered,
        nbr: 1,
      });
    });

    const down = invoiced.get(-1) ?? 0;
    // NaN (no rate) is kept: the row then makes the totals unavailable.
    if (Number.isNaN(down) || (orderCurrency && roundCurrency(down, orderCurrency) !== 0)) {
      rows.push({
        ...head,
        id: order.id * 10000 + 9999,
        line_name: 'Down Payment',
        line_invoice_status: state === 'sale' ? 'to_invoice' : 'no',
        product_id: null, product_tmpl_id: null, categ_id: null, product_uom_id: null,
        product_uom_qty: 0, qty_delivered: 0, qty_to_deliver: 0, qty_invoiced: 0, qty_to_invoice: 0,
        price_subtotal: 0, price_total: 0,
        untaxed_amount_to_invoice: confirmed ? toCompany(-down) : 0,
        untaxed_amount_invoiced: toCompany(down),
        price_unit: null, discount: 0, discount_amount: 0, weight: 0, volume: 0,
        nbr: 1,
      });
    }
  }
  return rows;
}

const STATES = [['draft', 'Quotation'], ['sent', 'Quotation Sent'], ['sale', 'Sales Order'], ['cancel', 'Cancelled']];
const INVOICE_STATUS = [['upselling', 'Upselling Opportunity'], ['invoiced', 'Fully Invoiced'], ['to_invoice', 'To Invoice'], ['no', 'Nothing to Invoice']];
const ro = (def) => ({ ...def, readonly: true });
const rel = (relation, label, extra) => ro({ type: 'many2one', relation, label, ...extra });
// Amounts are already in the row's reporting currency (see purchaseReport.js).
const money = (label, extra) => ro({ type: 'monetary', label, currencyField: 'currency_id', consolidated: true, unavailableIfNull: true, ...extra });
const qty = (label, extra) => ro({ type: 'float', label, ...extra });

export const saleReportModels = {
  'sale.report': {
    label: 'Sales Analysis',
    readonly: true,
    records: saleReportLines,
    openHash: (r) => (r?.order_id ? `#/open/sale.order/${r.order_id}` : null),
    views: ['graph', 'pivot', 'list'],
    graph: { groupBy: 'date', measure: 'product_uom_qty' },
    pivot: { row: 'date', measure: 'product_uom_qty' },
    searchFields: ['order_id', 'line_name', 'partner_id', 'product_id', 'categ_id', 'user', 'country_id', 'industry_id', 'company_id'],
    filters: [
      [
        { id: 'quotations', label: 'Quotations', fn: (r) => ['draft', 'sent'].includes(r.state) },
        { id: 'sales', label: 'Sales Orders', fn: (r) => isConfirmed(r.state) },
      ],
      [
        ...monthFilters('date', 'Order Date'),
        { id: 'date_last_year', label: 'Order Date: Last 365 Days', fn: (r) => Boolean(r.date) && String(r.date).slice(0, 10) >= addDays(today(), -365) },
      ],
      [
        { id: 'to_invoice', label: 'To Invoice', fn: (r) => r.line_invoice_status === 'to_invoice' },
        { id: 'fully_invoiced', label: 'Fully Invoiced', fn: (r) => r.line_invoice_status === 'invoiced' },
      ],
    ],
    defaultFilters: ['sales', 'date_last_year'],
    groupBys: ['user', 'partner_id', 'country_id', 'state_id', 'industry_id', 'partner_tag_ids', 'commercial_partner_id', 'product_tmpl_id', 'product_id', 'categ_id', 'pricelist_id', 'warehouse_id', 'order_id', 'state', 'line_invoice_status', 'invoice_status', 'company_id', 'date'],
    list: ['date', 'order_id', 'product_id', 'line_name', 'partner_id', 'user', 'company_id', 'product_uom_qty', 'price_subtotal', 'price_unit', 'price_total', 'state', 'pricelist_id', 'line_invoice_status'],
    form: {
      title: 'order_id',
      lockedWhen: () => true,
      groups: [
        ['order_id', 'line_name', 'date', 'state', 'invoice_status', 'line_invoice_status', 'partner_id', 'commercial_partner_id', 'country_id', 'state_id', 'partner_zip', 'industry_id', 'partner_tag_ids', 'user', 'company_id', 'warehouse_id', 'pricelist_id'],
        ['product_id', 'product_tmpl_id', 'categ_id', 'product_uom_id', 'product_uom_qty', 'qty_delivered', 'qty_to_deliver', 'qty_invoiced', 'qty_to_invoice', 'price_unit', 'discount', 'discount_amount', 'price_subtotal', 'price_total', 'untaxed_amount_to_invoice', 'untaxed_amount_invoiced', 'weight', 'volume'],
      ],
    },
    fields: {
      order_id: rel('sale.order', 'Order', { optional: 'show' }),
      line_name: ro({ type: 'char', label: 'Order Line', optional: 'hide' }),
      date: ro({ type: 'date', label: 'Order Date' }),
      state: ro({ type: 'selection', label: 'Status', options: STATES, optional: 'hide' }),
      invoice_status: ro({ type: 'selection', label: 'Order Invoice Status', options: INVOICE_STATUS }),
      line_invoice_status: ro({ type: 'selection', label: 'Invoice Status', options: INVOICE_STATUS, optional: 'hide' }),
      partner_id: rel('res.partner', 'Customer'),
      commercial_partner_id: rel('res.partner', 'Customer Entity'),
      country_id: rel('res.country', 'Customer Country'),
      state_id: rel('res.country.state', 'Customer State'),
      partner_zip: ro({ type: 'char', label: 'Customer ZIP' }),
      industry_id: rel('res.partner.industry', 'Customer Industry'),
      partner_tag_ids: ro({ type: 'many2many', relation: 'res.partner.category', label: 'Customer Tags' }),
      user: ro({ type: 'char', label: 'Salesperson', optional: 'show' }),
      company_id: rel('res.company', 'Company', { multiCompanyOnly: true, optional: 'show' }),
      warehouse_id: rel('stock.warehouse', 'Warehouse'),
      pricelist_id: rel('product.pricelist', 'Pricelist', { optional: 'hide' }),
      currency_id: rel('res.currency', 'Currency', { hidden: true }),
      product_id: rel('product', 'Product Variant', { optional: 'show' }),
      product_tmpl_id: rel('product', 'Product'),
      categ_id: rel('product.category', 'Product Category'),
      product_uom_id: rel('uom.uom', 'Unit of Measure'),
      product_uom_qty: qty('Qty Ordered'),
      qty_delivered: qty('Qty Delivered'),
      qty_to_deliver: qty('Qty To Deliver'),
      qty_invoiced: qty('Qty Invoiced'),
      qty_to_invoice: qty('Qty To Invoice'),
      price_subtotal: money('Untaxed Total', { optional: 'hide' }),
      price_total: money('Total', { optional: 'show' }),
      untaxed_amount_to_invoice: money('Untaxed Amount To Invoice'),
      untaxed_amount_invoiced: money('Untaxed Amount Invoiced'),
      // Weighted by ordered quantity; a line with none has no price of its own, so availability follows the total.
      price_unit: money('Average Price', { groupOperator: 'avg', avgWeight: 'product_uom_qty', unavailableIfNull: 'price_subtotal' }),
      discount: ro({ type: 'float', label: 'Discount %', groupOperator: 'avg' }),
      discount_amount: money('Discount Amount'),
      weight: qty('Gross Weight'),
      volume: qty('Volume'),
      nbr: ro({ type: 'integer', label: '# of Lines', measure: true }),
      nbr_orders: ro({ type: 'integer', label: '# of Orders', measure: true, groupOperator: 'count_distinct' }),
    },
  },
};
