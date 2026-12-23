// Lots and serial numbers printed on a customer invoice (Odoo 20 stock_account "Display Lots & Serial Numbers on
// Invoices", group_lot_on_invoice; the values come from sale_stock account.move._get_invoiced_lot_values).
import { read } from '../orm.js';
import { statusInPayment } from './accounting.js';
import { inventoryFeature } from './inventory-features.js';
import { findLotByName } from './lot-valuation.js';
import { convert, stockUomId } from './uom.js';

const EPS = 1e-8;
const CUSTOMER_DOCS = ['out_invoice', 'out_refund'];
const sign = (move) => (move.move_type === 'out_refund' ? -1 : 1);

/** The sale order line an invoice line was made from, as its index in the order (sale_line_key, or an older id link). */
function orderLineIndex(order, line) {
  if (!order || !line?.product_id) return -1;
  const ids = Array.isArray(line.sale_line_ids) ? line.sale_line_ids : [];
  return (order.order_line ?? []).findIndex((item) => item.product_id === line.product_id
    && ((line.sale_line_key && item.sale_line_key === line.sale_line_key)
      || (line.sale_line_id != null && item.id === line.sale_line_id) || (item.id != null && ids.includes(item.id))));
}

/** A product line of goods with a quantity: the invoice lines Odoo counts (display_type product, type consu, quantity). */
function goodsLine(db, line) {
  if (!line?.product_id || line.display_type || line.down_payment_key || !(Math.abs(Number(line.qty) || 0) > EPS)) return false;
  return read(db, 'product', line.product_id)?.type === 'goods';
}

/** An invoice line's quantity in the product's stock unit (Odoo product_uom_id._compute_quantity to the product unit). */
function stockQty(db, line) {
  const qty = Number(line.qty) || 0;
  const product = read(db, 'product', line.product_id);
  const unit = stockUomId(db, product);
  if (!line.uom_id || !unit || line.uom_id === unit || (line.uom_implicit && line.uom_id === unit)) return qty;
  return convert(db, qty, line.uom_id, unit);
}

/** Invoiced quantity per product, invoices counting up and credit notes down (account.move.line _get_invoiced_qty_per_product). */
function qtyPerProduct(db, entries) {
  const out = new Map();
  for (const { move, line } of entries) out.set(line.product_id, (out.get(line.product_id) ?? 0) + sign(move) * stockQty(db, line));
  return out;
}

/** Usage of a transfer's source or destination; a transfer without the location falls back on what its type says. */
function usage(db, picking, side) {
  const id = side === 'src' ? picking.location_id : picking.location_dest_id;
  const found = id ? read(db, 'stock.location', id)?.usage : null;
  if (found) return found;
  const original = picking.return_of ? read(db, 'stock.picking', picking.return_of) : null;
  const type = (original ?? picking).picking_type;
  const ends = type === 'outgoing' ? ['internal', 'customer'] : type === 'dropship' ? ['supplier', 'customer'] : type === 'incoming' ? ['supplier', 'internal'] : ['internal', 'internal'];
  const [from, to] = original ? [ends[1], ends[0]] : ends;
  return side === 'src' ? from : to;
}

/** Done lines with a lot or serial number of the order's transfers, oldest first, with the order line each came from. */
function deliveredLotLines(db, order) {
  const rows = [];
  for (const picking of db.records['stock.picking'] ?? []) {
    if (picking.state !== 'done') continue;
    const original = picking.return_of ? read(db, 'stock.picking', picking.return_of) : null;
    if ((picking.sale_id ?? original?.sale_id) !== order.id) continue;
    (picking.move_ids ?? []).forEach((line, index) => {
      if (!line.product_id || !(line.lot_id || line.lot_name) || !(Number(line.qty) > EPS)) return;
      rows.push({ picking, line, index, src: usage(db, picking, 'src'), dest: usage(db, picking, 'dest') });
    });
  }
  return rows.sort((a, b) => String(a.picking.date_done ?? '').localeCompare(String(b.picking.date_done ?? '')) || a.picking.id - b.picking.id || a.index - b.index);
}

const lotKey = (line) => (line.lot_id ? `id:${line.lot_id}` : `name:${line.product_id}|${line.lot_name}`);
const roundTo = (qty, rounding) => {
  const step = Number(rounding);
  return step > 0 ? Number((Math.round(qty / step) * step).toPrecision(15)) : qty;
};

/**
 * Rows of the invoice's lots table: { product_name, quantity, uom_name, lot_name, lot_id }, one per lot (Odoo
 * _get_invoiced_lot_values). A customer invoice or credit note with a date that is not a draft has them: like Odoo,
 * which tests only for draft, a cancelled one still prints its lots, counted as if no earlier invoice billed any. The lots
 * delivered for the invoiced order lines are spread over the invoices in date order: what earlier posted invoices of
 * the same lines billed is taken from the first deliveries, a return gives units back to the lot it returns, and the
 * rest goes to this invoice up to the quantity it bills per product. A credit note counts the other way round.
 */
export function invoicedLotValues(db, move) {
  if (!move || move.state === 'draft' || !move.invoice_date || !CUSTOMER_DOCS.includes(move.move_type)) return [];
  const order = move.sale_id ? read(db, 'sale.order', move.sale_id) : null;
  const current = (move.invoice_line_ids ?? []).filter((line) => goodsLine(db, line)).map((line, i) => ({ move, line, i }));
  if (!current.length) return [];
  const invoicedQties = qtyPerProduct(db, current);
  const linked = new Set(current.map(({ line }) => orderLineIndex(order, line)).filter((ix) => ix >= 0));
  if (!order || !linked.size) return [];

  // Posted invoice lines of the same order lines, by accounting date then invoice (Odoo sorts by date, move, line).
  const all = [];
  for (const m of db.records['account.move'] ?? []) {
    if (!CUSTOMER_DOCS.includes(m.move_type) || m.state !== 'posted') continue;
    (m.invoice_line_ids ?? []).forEach((line, i) => {
      // An order line's key is unique, so a credit note linked to the order only through its lines still counts; an
      // older line linked by the order line's id counts too unless its document belongs to another order (Odoo reads
      // the order lines' invoice_lines, whatever the document says).
      if (!line.product_id || line.down_payment_key || (m.sale_id != null && m.sale_id !== order.id && !line.sale_line_key)) return;
      if (linked.has(orderLineIndex(order, line))) all.push({ move: m, line, i });
    });
  }
  all.sort((a, b) => String(a.move.date ?? a.move.invoice_date ?? '').localeCompare(String(b.move.date ?? b.move.invoice_date ?? '')) || a.move.id - b.move.id || a.i - b.i);
  const firstOwn = all.findIndex((entry) => entry.move.id === move.id);
  let previous = all.slice(0, Math.max(0, firstOwn));
  if (move.move_type === 'out_invoice') {
    // A reversed invoice is left out only if the credit note that reversed it also comes before this invoice.
    const earlier = new Set(previous.map((entry) => entry.move.id));
    previous = previous.filter(({ move: m }) => statusInPayment(m, db) !== 'reversed'
      || !(db.records['account.move'] ?? []).some((r) => r.reversed_entry_id === m.id && earlier.has(r.id)));
  }
  const previousInvoiced = qtyPerProduct(db, previous);
  if (move.move_type === 'out_refund') {
    // Swapped because it is a credit note, so the table does not print negative numbers.
    for (const [p, q] of previousInvoiced) previousInvoiced.set(p, -q);
    for (const [p, q] of invoicedQties) invoicedQties.set(p, -q);
  }

  const perLot = new Map();
  const lotInfo = new Map();
  const previousDelivered = new Map();
  for (const { line, src, dest } of deliveredLotLines(db, order)) {
    const fromLine = Number.isInteger(line.so_line) && order.order_line?.[line.so_line]?.product_id === line.product_id;
    if (fromLine ? !linked.has(line.so_line) : ![...linked].some((ix) => order.order_line[ix]?.product_id === line.product_id)) continue;
    if (!invoicedQties.has(line.product_id) || !(src === 'customer' || dest === 'customer')) continue;
    const key = lotKey(line);
    if (!lotInfo.has(key)) lotInfo.set(key, line);
    let quantity = Number(line.qty) || 0;
    // A return counts against the invoice (goods back from the customer on an invoice, sent to them on a credit note).
    const isReturn = (move.move_type === 'out_invoice' && src === 'customer' && ['internal', 'supplier'].includes(dest))
      || (move.move_type === 'out_refund' && dest === 'customer' && ['internal', 'supplier'].includes(src));
    if (isReturn) {
      const returned = Math.min(perLot.get(key) ?? 0, quantity);
      perLot.set(key, (perLot.get(key) ?? 0) - returned);
      quantity = returned - quantity;
    }
    const prevInvoiced = previousInvoiced.get(line.product_id) ?? 0;
    const prevDelivered = previousDelivered.get(line.product_id) ?? 0;
    // A return beyond what was delivered comes off what was delivered before; a delivery first makes up what earlier
    // invoices billed.
    if (quantity < -EPS || prevDelivered < prevInvoiced - EPS) {
      const previouslyDone = isReturn ? quantity : Math.min(prevInvoiced - prevDelivered, quantity);
      previousDelivered.set(line.product_id, prevDelivered + previouslyDone);
      quantity -= previouslyDone;
    }
    perLot.set(key, (perLot.get(key) ?? 0) + quantity);
  }

  const rows = [];
  for (const [key, qty] of perLot) {
    const line = lotInfo.get(key);
    const product = read(db, 'product', line.product_id);
    const unit = read(db, 'uom.uom', stockUomId(db, product));
    const left = invoicedQties.get(line.product_id) ?? 0;
    if (Math.abs(left) <= EPS || qty <= EPS) continue;
    const take = Math.min(qty, left);
    invoicedQties.set(line.product_id, left - take);
    const lot = line.lot_id ? read(db, 'stock.lot', line.lot_id) : findLotByName(db, line.product_id, line.lot_name, order.company_id ?? 1);
    rows.push({
      product_name: product?.default_code ? `[${product.default_code}] ${product.name ?? ''}` : product?.name ?? '',
      quantity: roundTo(take, unit?.rounding),
      uom_name: unit?.name ?? '',
      lot_name: lot?.name ?? line.lot_name ?? '',
      lot_id: lot?.id ?? null,
    });
  }
  return rows;
}

/** The lots table of a printed invoice: rows only when the Inventory setting is on (Odoo groups="stock_account.group_lot_on_invoice"). */
export function invoiceLotTable(db, move) {
  return inventoryFeature(db, 'group_lot_on_invoice') ? invoicedLotValues(db, move) : [];
}
