import { read } from '../orm.js';
import { findCompanyCurrencyRecord, roundCurrency } from '../money.js';
import { isPeriodicValuation } from './productconfig-helpers.js';
import { stockAccount } from './stock-accounts.js';

const number = (value) => Number(value) || 0;
const origin = (line, index) => line.line_id ?? line.id ?? `index:${index}`;

function saleLink(db, line, move) {
  const order = read(db, 'sale.order', move.sale_id);
  if (!order) return null;
  const ids = Array.isArray(line.sale_line_ids) ? line.sale_line_ids : [];
  const index = (order.order_line ?? []).findIndex((item) => item.product_id === line.product_id
    && ((line.sale_line_key && item.sale_line_key === line.sale_line_key)
      || (line.sale_line_id != null && item.id === line.sale_line_id) || ids.includes(item.id)));
  return index < 0 ? null : { order, index };
}

function layerTotals(db, line, move, link) {
  const company = move.company_id ?? 1;
  let qty = 0, value = 0;
  for (const layer of db.records['stock.valuation.layer'] ?? []) {
    if (layer.product_id !== line.product_id || (layer.company_id ?? 1) !== company) continue;
    const picking = read(db, 'stock.picking', layer.picking_id);
    const original = picking?.return_of && read(db, 'stock.picking', picking.return_of);
    if (picking?.state !== 'done' || (picking.sale_id ?? original?.sale_id) !== link.order.id) continue;
    const isDelivery = !picking.return_of && picking.picking_type === 'outgoing' && layer.kind === 'out';
    const isReturn = Boolean(picking.return_of && original?.picking_type === 'outgoing' && layer.kind === 'in');
    if (!isDelivery && !isReturn) continue;
    // Older layers lack an order-line index; their only available attribution is the product on the order.
    if (layer.so_line != null && layer.so_line !== link.index) continue;
    qty -= number(layer.quantity);
    value -= number(layer.value);
  }
  return { qty, value };
}

function consumed(db, line, move, link) {
  let qty = 0, value = 0;
  for (const other of db.records['account.move'] ?? []) {
    if (other.id === move.id || other.state !== 'posted' || !['out_invoice', 'out_refund'].includes(other.move_type)
      || (other.company_id ?? 1) !== (move.company_id ?? 1)) continue;
    for (const [index, item] of (other.invoice_line_ids ?? []).entries()) {
      const itemLink = saleLink(db, item, other);
      if (!itemLink || itemLink.order.id !== link.order.id || itemLink.index !== link.index) continue;
      const expense = (other.line_ids ?? []).find((entry) => entry.display_type === 'cogs'
        && entry.cogs_origin_id === origin(item, index) && entry.cogs_role === 'expense');
      if (!expense) continue;
      const sign = other.move_type === 'out_refund' ? -1 : 1;
      qty += sign * number(item.qty);
      value += number(expense.debit) - number(expense.credit);
    }
  }
  return { qty, value };
}

/** Company-currency cost per invoice unit, including current cost for quantities not yet delivered. */
export function angloSaxonUnitCost(db, invoiceLine, move) {
  const product = read(db, 'product', invoiceLine.product_id);
  const current = number(product?.standard_price ?? product?.cost);
  const quantity = Math.abs(number(invoiceLine.qty));
  if (!quantity) return current;
  const link = saleLink(db, invoiceLine, move);
  if (move.move_type === 'out_refund' && move.reversed_entry_id && invoiceLine.source_line_id) {
    const source = read(db, 'account.move', move.reversed_entry_id);
    const index = (source?.invoice_line_ids ?? []).findIndex((item) => item.line_id === invoiceLine.source_line_id);
    const item = source?.invoice_line_ids?.[index];
    const expense = (source?.line_ids ?? []).find((entry) => entry.display_type === 'cogs'
      && entry.cogs_role === 'expense' && entry.cogs_origin_id === origin(item ?? {}, index));
    if (item && expense && number(item.qty)) return Math.abs((number(expense.debit) - number(expense.credit)) / number(item.qty));
  }
  if (!link) return current;
  const delivered = layerTotals(db, invoiceLine, move, link);
  const used = consumed(db, invoiceLine, move, link);
  const remainingQty = Math.max(0, delivered.qty - used.qty);
  const take = Math.min(quantity, remainingQty);
  const remainingValue = delivered.value - used.value;
  return (take * (remainingQty ? remainingValue / remainingQty : 0) + (quantity - take) * current) / quantity;
}

/** Build balanced, company-currency cost lines without mutating the move or database. */
export function cogsLinesFor(db, move) {
  const company = move.company_id ?? 1;
  if (!['out_invoice', 'out_refund'].includes(move.move_type) || !read(db, 'res.company', company)?.anglo_saxon_accounting) return [];
  const currency = findCompanyCurrencyRecord(db, company);
  const earlierLines = [];
  const earlierItems = [];
  return (move.invoice_line_ids ?? []).flatMap((line, index) => {
    const product = read(db, 'product', line.product_id);
    if (product?.type !== 'goods' || (line.display_type && line.display_type !== 'product') || isPeriodicValuation(db, product, company)) return [];
    const qty = number(line.qty);
    const context = earlierItems.length ? { ...db, records: { ...db.records, 'account.move': [
      ...(db.records['account.move'] ?? []), { ...move, id: Symbol('earlier lines'), state: 'posted', invoice_line_ids: earlierItems, line_ids: earlierLines },
    ] } } : db;
    const amount = roundCurrency(qty * angloSaxonUnitCost(context, line, move), currency);
    const source = move.move_type === 'out_refund' && move.reversed_entry_id && line.source_line_id
      ? read(db, 'account.move', move.reversed_entry_id) : null;
    const originalLines = (source?.line_ids ?? []).filter((item) => item.display_type === 'cogs' && item.cogs_origin_id === line.source_line_id);
    const expense = originalLines.find((item) => item.cogs_role === 'expense')?.account_id ?? stockAccount(db, product, 'cogs', company);
    const output = originalLines.find((item) => item.cogs_role === 'interim')?.account_id ?? stockAccount(db, product, 'output', company);
    const signed = move.move_type === 'out_refund' ? -amount : amount;
    const common = { display_type: 'cogs', cogs_origin_id: origin(line, index), product_id: product.id, partner_id: move.partner_id ?? null };
    const result = [
      { ...common, cogs_role: 'expense', account_id: expense, debit: Math.max(0, signed), credit: Math.max(0, -signed), ...(line.analytic_distribution ? { analytic_distribution: line.analytic_distribution } : {}) },
      { ...common, cogs_role: 'interim', account_id: output, debit: Math.max(0, -signed), credit: Math.max(0, signed) },
    ];
    earlierItems.push({ ...line, line_id: origin(line, index) });
    earlierLines.push(...result);
    return result;
  });
}

/** Validate generated cost lines at posting and preserve them for the life of a posted move. */
export function cogsLineError(db, before, move, originalDb = null) {
  const lines = (record) => (record?.line_ids ?? []).filter((line) => line.display_type === 'cogs');
  const stable = (value) => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
  const signature = (recordLines) => JSON.stringify(recordLines.map(stable));
  const actual = lines(move);
  if (move.state !== 'posted') return actual.length ? 'COGS lines are only allowed on posted customer invoices' : null;
  if (before?.state === 'posted') return signature(lines(before)) === signature(actual) ? null : 'Posted COGS lines cannot be changed';
  const matches = (source) => {
    try { return signature(actual) === signature(cogsLinesFor(source, move)); } catch { return false; }
  };
  const companyId = move.company_id ?? 1;
  const priorComparable = originalDb && read(originalDb, 'res.company', companyId)
    && Boolean(read(originalDb, 'res.company', companyId)?.anglo_saxon_accounting) === Boolean(read(db, 'res.company', companyId)?.anglo_saxon_accounting)
    && (move.invoice_line_ids ?? []).every((line) => !line.product_id || read(originalDb, 'product', line.product_id));
  return matches(db) || (priorComparable && matches(originalDb)) ? null : 'Invalid generated COGS lines';
}
