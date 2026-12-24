// Sales and purchase order invoicing: invoiced quantities, down payments and the invoice or bill made from an order.
import { create, read, search, write } from '../orm.js';
import { accountInCompany } from './account-company.js';
import { billLineOf, purchaseLineId } from './purchase-links.js';
import { dueDate } from './terms.js';
import { amounts, parseAmount, today } from './common.js';
import { mapLineAccount, resolveDocumentJournal } from './ledger.js';
import { documentCurrency } from '../money.js';
// Function-only cycle with sales.js (the picking-to-order quantity sync it shares); nothing runs at import time.
import { addLineQty, fromStock, linesWithAddedQty, toStock } from './sales.js';

/** Recompute an order's invoiced quantities from its invoices/bills that are not cancelled (`move` is one of them). */
export function syncInvoicedQty(db, move) {
  const sale = Boolean(move.sale_id);
  const model = sale ? 'sale.order' : 'purchase.order';
  const orders = search(db, model).filter((order) => sale ? order.id === move.sale_id : order.id === move.purchase_id
    || (move.invoice_line_ids ?? []).some((line) => (order.order_line ?? []).some((item) => item.id === purchaseLineId(db, line, move.purchase_id))));
  let next = db;
  for (const order of orders) {
    const { lines, unlinked } = invoicedQtyParts(next, model, order);
    next = write(next, model, order.id, { order_line: lines });
    next = addLineQty(next, model, read(next, model, order.id), 'qty_invoiced', unlinked);
  }
  return next;
}

/**
 * Invoiced quantity per order line over the non-cancelled invoices and refunds of `order` that `include` accepts
 * (refunds count negative): `lines` carry what links to a line, `unlinked` what still fills lines by product.
 */
export function invoicedQtyParts(db, model, order, include = () => true) {
  const sale = model === 'sale.order';
  const field = sale ? 'sale_id' : 'purchase_id';
  const moves = search(db, 'account.move').filter((m) => m.state !== 'cancel' && include(m) && (m[field] === order.id || (!sale && (m.invoice_line_ids ?? []).some((line) => (order.order_line ?? []).some((item) => item.id === purchaseLineId(db, line, m.purchase_id))))));
  const lines = order.order_line.map((line) => ({ ...line, qty_invoiced: 0 }));
  const byKey = new Map(lines.map((line, i) => [sale ? line.sale_line_key : line.id, i]).filter(([key]) => key));
  const unlinked = [];
  for (const m of moves) for (const line of m.invoice_line_ids ?? []) {
    if (line.down_payment_key) continue;
    const qty = (['out_refund', 'in_refund'].includes(m.move_type) ? -1 : 1) * (Number(line.qty) || 0);
    const key = sale ? line.sale_line_key : purchaseLineId(db, line, m.purchase_id);
    const ix = key ? byKey.get(key) : undefined;
    // A down payment line has no product of its own: the bill line linked to it counts as it is.
    if (ix !== undefined && lines[ix].is_downpayment) { lines[ix].qty_invoiced += qty; continue; }
    if (ix !== undefined && lines[ix].product_id === line.product_id) lines[ix].qty_invoiced += fromStock(db, lines[ix], toStock(db, line, qty));
    else if (!key && m[field] === order.id) unlinked.push({ ...line, qty });
  }
  return { lines, unlinked };
}

/** Invoiced quantities of a purchase order's lines counting only the bills and refunds `include` accepts; changes nothing. */
export const purchaseLinesInvoicedOver = (db, order, include) => {
  const { lines, unlinked } = invoicedQtyParts(db, 'purchase.order', order, include);
  return linesWithAddedQty(db, { ...order, order_line: lines }, 'qty_invoiced', unlinked);
};

/** Undeducted posted advances, retaining their original tax and account snapshots. */
function advanceDeductions(db, order, exceptId = null) {
  const moves = search(db, 'account.move').filter((m) => m.sale_id === order.id && m.id !== exceptId && m.state !== 'cancel');
  const balances = new Map();
  for (const m of moves) for (const line of m.invoice_line_ids ?? []) {
    if (!line.down_payment_key) continue;
    if (m.move_type === 'out_invoice' && Number(line.qty) > 0 && m.state === 'posted') {
      balances.set(line.down_payment_key, { line, qty: Number(line.qty) });
    }
  }
  // A credit note made from the order (goods and the advance it pays back) holds that advance back while still a draft.
  const paysBack = (m, line) => Number(line.qty) > 0 && m.invoice_line_ids.some((l) => !l.down_payment_key);
  for (const m of moves) for (const line of m.invoice_line_ids ?? []) {
    const balance = balances.get(line.down_payment_key);
    if (!balance) continue;
    if (m.move_type === 'out_refund' && (m.state === 'posted' || paysBack(m, line))) balance.qty -= Number(line.qty) || 0;
    else if (m.move_type === 'out_invoice' && Number(line.qty) < 0) balance.qty += Number(line.qty);
  }
  return [...balances.values()].filter((b) => b.qty > 1e-9).map(({ line, qty }) => ({ ...line, qty: -qty }));
}

/** Whether advances or net billing exceed the order total. */
export function downPaymentOvercommitted(order, moves) {
  if (!order) return false;
  const billed = (select) => moves.reduce((sum, m) => {
    if (m.state === 'posted') return sum + (m.move_type === 'out_refund' ? -1 : 1) * amounts((m.invoice_line_ids ?? []).filter(select)).total;
    if (m.state === 'draft' && m.move_type === 'out_invoice') return sum + amounts((m.invoice_line_ids ?? []).filter((l) => l.down_payment_key && Number(l.qty) > 0 && select(l))).total;
    return sum;
  }, 0);
  const limit = Math.round(amounts(order.order_line).total * 100);
  return Math.round(billed(() => true) * 100) > limit || Math.round(billed((l) => l.down_payment_key) * 100) > limit;
}

function downPaymentLines(db, order, method, input) {
  const amount = parseAmount(input);
  const total = amounts(order.order_line).total;
  if (!(amount > 0) || !(total > 0) || (method === 'percentage' && amount > 100) || (method === 'fixed' && amount > total)) throw new Error('Enter a valid down payment amount');
  const ratio = method === 'percentage' ? amount / 100 : amount / total;
  const company = read(db, 'res.company', order.company_id ?? 1);
  const configured = company?.down_payment_account_id;
  const accountRecord = configured ? read(db, 'account.account', configured) : null;
  if (!accountRecord || accountRecord.active === false || !accountInCompany(accountRecord, order.company_id ?? 1)) throw new Error(`Configure the down payment account on company ${company?.name ?? order.company_id ?? 1}`);
  // The invoice copies the order's fiscal position, so the configured account is mapped once here and posts as stored.
  const account = mapLineAccount(db, order, accountRecord.id);
  const lines = order.order_line.filter((l) => Number(l.qty) > 0).map(({ qty_invoiced, qty_delivered, sale_line_key, purchase_method, purchase_price, product_id, uom_id, ...line }) => ({
    // The advance posts on its own account; the order line's product and unit stay aside so e-invoices can still name the item.
    ...line, name: 'Down Payment', down_payment_product_id: product_id ?? null, down_payment_uom_id: uom_id ?? null, account_id: account, account_fiscal_position_id: order.fiscal_position_id ?? null, qty: Number(line.qty) * ratio, down_payment_key: crypto.randomUUID(),
  }));
  const moves = search(db, 'account.move')
    .filter((m) => m.sale_id === order.id && ['out_invoice', 'out_refund'].includes(m.move_type));
  if (downPaymentOvercommitted(order, [...moves, { state: 'draft', move_type: 'out_invoice', invoice_line_ids: lines }])) {
    throw new Error('Down payment exceeds the remaining order amount');
  }
  return lines;
}

// Rebuild generated deductions against current credits and other invoices, preserving edited regular lines.
export function refreshAdvanceDeductions(db, order, lines, exceptId = null) {
  const regular = lines.filter((l) => !(l.down_payment_key && Number(l.qty) < 0));
  const deductions = advanceDeductions(db, order, exceptId);
  const total = amounts(regular).total;
  const available = -amounts(deductions).total;
  if (!(total > 0 && available > 0)) return regular;
  const scaled = (ratio) => deductions.map((l) => ({ ...l, qty: l.qty * ratio }));
  let ratio = Math.min(1, total / available);
  if (amounts([...regular, ...scaled(ratio)]).total < 0) {
    let low = 0; let high = ratio;
    for (let i = 0; i < 50; i++) {
      const mid = (low + high) / 2;
      if (amounts([...regular, ...scaled(mid)]).total < 0) high = mid; else low = mid;
    }
    ratio = low;
  }
  return [...regular, ...scaled(ratio)];
}

const invoiceableQty = (db, line) => (read(db, 'product', line.product_id)?.invoice_policy === 'delivery' ? Number(line.qty_delivered) || 0 : Number(line.qty) || 0);
export const qtyToInvoice = (db, line, order = null) => {
  if (order && read(db, 'product', line.product_id)?.type === 'combo') {
    const items = (order.order_line ?? []).filter((item) => line.sale_line_key && item.combo_parent_key === line.sale_line_key);
    if (!items.some((item) => Math.abs(qtyToInvoice(db, item)) > 1e-9)) return 0;
    // The parent follows its components: invoiceable in proportion to the least-invoiceable one.
    const ratio = Math.min(...items.map((item) => (Number(item.qty) ? invoiceableQty(db, item) / Number(item.qty) : 0)));
    return (Number(line.qty) || 0) * ratio - (Number(line.qty_invoiced) || 0);
  }
  return invoiceableQty(db, line) - (Number(line.qty_invoiced) || 0);
};
/** What a sales invoice takes from its order's header (Odoo sale.order _prepare_invoice). */
function orderInvoiceValues(db, order) {
  // The order keeps its salesperson as a login or a name; the invoice links the employee.
  const team = order.user ? (db.records['hr.employee'] ?? []).filter((e) => (e.company_id ?? 1) === (order.company_id ?? 1)) : [];
  const salesperson = team.find((e) => e.user_login === order.user) ?? team.find((e) => e.name === order.user);
  return {
    ref: order.client_order_ref || order.name,
    // Without terms of its own the order leaves the company's default on the invoice.
    ...(order.note ? { narration: order.note } : {}),
    ...(salesperson ? { invoice_user_id: salesperson.id } : {}),
  };
}

/** Invoice/bill what is not invoiced yet (ordered quantities) and return where to go. */
export function invoiceFrom(db, order, moveType, originField, options = {}) {
  const companyId = order.company_id ?? 1;
  const method = options.method ?? 'regular';
  if (!['regular', 'percentage', 'fixed'].includes(method)) throw new Error('Choose a valid invoicing method');
  if (moveType === 'out_invoice' && order.order_line.some((l) => !l.sale_line_key)) {
    db = write(db, 'sale.order', order.id, { order_line: order.order_line.map((l) => ({ ...l, sale_line_key: l.sale_line_key || crypto.randomUUID() })) });
    order = read(db, 'sale.order', order.id);
  }
  const invoiceable = (l) => invoiceableQty(db, l);
  let lines = order.order_line
    .map((l) => ({ ...l, qty: qtyToInvoice(db, l, order) }))
    // Goods taken back after invoicing are billed as a negative quantity; a vendor bill only takes what is left to bill.
    .filter((l) => (moveType === 'out_invoice' ? Math.abs(l.qty) > 1e-9 : l.qty > 0))
    // A line without its own description is labelled with the product, as when the product is picked on the invoice.
    .map(({ qty_invoiced, qty_delivered, purchase_method, purchase_price, ...l }) => (l.name?.trim() || !l.product_id ? l : { ...l, name: read(db, 'product', l.product_id)?.name || '' }))
    // A bill line keeps the link to its order line; receipt and billing bookkeeping stays on the order.
    .map((l) => (moveType === 'in_invoice' ? billLineOf(l) : l));
  if (method !== 'regular') lines = downPaymentLines(db, order, method, options.amount);
  else if (lines.length && moveType === 'out_invoice') {
    if (order.order_line.every((l) => invoiceable(l) >= (Number(l.qty) || 0)) && search(db, 'account.move').some((m) => m.sale_id === order.id && m.move_type === 'out_invoice' && m.state === 'draft' && (m.invoice_line_ids ?? []).some((l) => l.down_payment_key && Number(l.qty) > 0))) throw new Error('Post or cancel the draft down payment before creating the final invoice');
    // Odoo takes every advance not yet deducted off the regular invoice, even when that leaves it negative.
    lines = [...lines, ...advanceDeductions(db, order)];
  }
  if (!lines.length) throw new Error('Nothing left to invoice: everything ordered or delivered is already invoiced');
  // Odoo action_switch_move_type: a negative regular invoice (a return, or an advance above what was delivered) is a credit note.
  const credit = moveType === 'out_invoice' && method === 'regular' && amounts(lines, documentCurrency(db, order)).total < 0;
  if (credit) lines = lines.map((l) => ({ ...l, qty: -l.qty }));
  const type = credit ? 'out_refund' : moveType;
  const journal = resolveDocumentJournal(db, { move_type: type, company_id: companyId }, { required: true }).id;
  const term = read(db, 'account.payment.term', order.payment_term_id);
  const { db: next, id } = create(db, 'account.move', {
    company_id: companyId,
    journal_id: journal ?? null,
    move_type: type,
    partner_id: order.partner_invoice_id ?? order.partner_id,
    invoice_payment_term_id: term?.id ?? null,
    // Odoo: a draft made from a sales order has no date; posting sets the date, the due date and the currency rate.
    ...(moveType === 'out_invoice'
      ? { invoice_date: null, invoice_date_due: null }
      // No payment term: due on the invoice date (Odoo account.move).
      : { invoice_date: today(), invoice_date_due: term ? dueDate(term, today()) : today() }),
    invoice_origin: order.name,
    ...(moveType === 'out_invoice' ? orderInvoiceValues(db, order) : {}),
    fiscal_position_id: order.fiscal_position_id ?? null,
    ...(order.incoterm_id ? { incoterm_id: order.incoterm_id } : {}),
    incoterm_location: order.incoterm_location ?? null,
    ...(order.currency_id ? { currency_id: order.currency_id } : {}),
    [originField]: order.id,
    invoice_line_ids: lines,
  });
  return { db: syncInvoicedQty(next, read(next, 'account.move', id)), go: `#/accounting/${credit ? 'credit-notes' : moveType === 'out_invoice' ? 'invoices' : 'bills'}/${id}` };
}

export function invoiceSelectedSalesOrders(db, ids) {
  const uniqueIds = [...new Set(ids ?? [])];
  if (!uniqueIds.length) throw new Error('Select a confirmed sales order');
  let next = db;
  for (const id of uniqueIds) {
    const order = read(next, 'sale.order', id);
    if (!order || !['sale', 'done'].includes(order.state)) throw new Error('Select a confirmed sales order');
    next = invoiceFrom(next, order, 'out_invoice', 'sale_id').db;
  }
  return next;
}
