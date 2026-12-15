// Vendor bill → purchase order (Odoo purchase: Bill Matching and its "Add to Purchase Order" dialog). An existing
// draft bill is matched with an order's lines, adds its own lines to an order, or becomes the order's down payment.
import { create, read, write } from '../orm.js';
import { purchaseAccountingModels } from './purchaseaccounting.js';
import { billedPrice, purchaseLineId } from './purchase-links.js';
import { sameCommercialPartner } from './reconcile.js';
import { createPicking } from './sales.js';
import { t } from '../i18n.js';

const companyOf = (r) => r.company_id ?? 1;

/** The bill's own lines: not a section or note, and not on an order yet. */
const openLines = (db, bill) => (bill.invoice_line_ids ?? []).map((line, index) => ({ line, index }))
  .filter(({ line }) => !line.display_type && purchaseLineId(db, line, bill.purchase_id) == null);

/** Whether the bill can still be put on an order: a draft vendor bill with at least one line outside any order. */
export const canLinkBill = (db, bill) => bill?.move_type === 'in_invoice' && bill.state === 'draft' && Boolean(bill.partner_id) && openLines(db, bill).length > 0;

const orderFits = (db, bill, order) => order.state !== 'cancel' && companyOf(order) === companyOf(bill)
  && (!bill.purchase_id || bill.purchase_id === order.id) && sameCommercialPartner(db, order.partner_id, bill.partner_id);

export function linkBillWizard(db, bill) {
  const hasProducts = openLines(db, bill).some(({ line }) => line.product_id);
  return {
    title: 'Add to Purchase Order',
    confirmLabel: 'Add to Purchase Order',
    fields: [
      { name: 'mode', type: 'selection', label: 'Action', required: true, default: !hasProducts ? 'downpayment' : bill.purchase_id ? 'match' : 'add',
        options: [['match', 'Match with the order lines'], ['add', 'Add the bill lines to the order'], ['downpayment', 'Add as Down Payment']] },
      { name: 'purchase_order_id', type: 'many2one', relation: 'purchase.order', label: 'Purchase Order', default: bill.purchase_id ?? null,
        ...(bill.purchase_id ? { required: true } : { help: 'Leave empty to create a new purchase order.' }), domain: (order) => orderFits(db, bill, order) },
    ],
  };
}

/** The bill line's whole tax snapshot, so an included price or a group of taxes computes the same on the order. */
const taxesOf = (line) => Object.fromEntries(Object.entries(line).filter(([k]) => k.startsWith('tax') || k.endsWith('_repartition_line_ids')));

const orderLineOf = (db, bill, order, line) => ({
  ...taxesOf(line), name: line.name ?? '', uom_id: line.uom_id ?? null, price_unit: billedPrice(db, bill, order, line.price_unit), discount: Number(line.discount) || 0,
  ...(line.analytic_distribution ? { analytic_distribution: line.analytic_distribution } : {}),
});

/** Append lines to the order and return their ids, in order. */
function appendLines(db, orderId, added, vals = {}) {
  const before = read(db, 'purchase.order', orderId).order_line ?? [];
  const next = write(db, 'purchase.order', orderId, { ...vals, order_line: [...before, ...added] });
  return { db: next, ids: read(next, 'purchase.order', orderId).order_line.slice(before.length).map((l) => l.id) };
}

/** Pair the bill lines with the order lines of the same product, in order; extra bill lines go to the product's last one (Odoo). */
function matchLines(db, bill, order, rows) {
  const links = new Map();
  for (const { line, index } of rows.filter((row) => row.line.product_id)) {
    const targets = (order.order_line ?? []).filter((l) => !l.display_type && l.product_id === line.product_id);
    if (!targets.length) continue;
    const taken = new Set([...links.values(), ...(bill.invoice_line_ids ?? []).map((l) => purchaseLineId(db, l, order.id))]);
    links.set(index, (targets.find((l) => !taken.has(l.id)) ?? targets[targets.length - 1]).id);
  }
  if (!links.size) throw new Error('No line of the purchase order has a product of this bill');
  return { db, links };
}

function addLines(db, bill, order, rows) {
  const products = rows.filter(({ line }) => line.product_id);
  if (!products.length) throw new Error('There are no products to add to the Purchase Order. Are these Down Payments?');
  const goods = products.some(({ line }) => read(db, 'product', line.product_id)?.type === 'goods');
  const confirmed = order.state === 'purchase';
  if (confirmed && goods && order.dropship_partner_id) throw new Error('Goods cannot be added to a confirmed dropship order');
  const out = appendLines(db, order.id, products.map(({ line }) => ({ ...orderLineOf(db, bill, order, line), product_id: line.product_id, qty: Number(line.qty) || 0 })),
    confirmed && goods ? { receipt_done: false } : {});
  const links = new Map(products.map(({ index }, i) => [index, out.ids[i]]));
  const current = read(out.db, 'purchase.order', order.id);
  if (!confirmed) {
    const button = purchaseAccountingModels['purchase.order'].form.buttons.find((b) => b.label === 'Confirm Order');
    return { db: button.when(current, out.db) ? button.run(out.db, current).db : out.db, links };
  }
  if (!goods) return { db: out.db, links };
  // The lines already on the order have their own receipt: only the added ones get a new one.
  const added = new Set(out.ids);
  return { db: createPicking(out.db, { type: 'incoming', partner_id: current.partner_id, origin: current.name, link: { purchase_id: current.id },
    lines: current.order_line.flatMap((l, order_line_index) => (added.has(l.id) ? [{ ...l, order_line_index }] : [])), scheduled_date: current.date_planned || undefined }), links };
}

/** Odoo's _create_downpayments: a Down Payments section, then a zero-quantity line per bill line, billed by this bill. */
function addDownPayments(db, bill, order, rows) {
  if (rows.some(({ line }) => read(db, 'product', line.product_id)?.type === 'goods')) throw new Error('A stored product cannot be a down payment. Use a service, or a line without a product.');
  if (rows.some(({ line }) => !(Number(line.qty) > 0))) throw new Error('The quantity of a down payment line must be positive');
  const sectioned = (order.order_line ?? []).some((l) => l.is_downpayment && l.display_type);
  const section = sectioned ? [] : [{ display_type: 'line_section', is_downpayment: true, name: t('Down Payments'), product_id: null, qty: 0, price_unit: 0, tax_ids: [] }];
  const reference = bill.ref || bill.name || '';
  const out = appendLines(db, order.id, [...section, ...rows.map(({ line }) => ({
    ...orderLineOf(db, bill, order, line), uom_id: null, product_id: null, qty: 0, is_downpayment: true,
    name: [t('Down Payment'), reference && `(${reference})`, line.name].filter(Boolean).join(' '),
  }))]);
  return { db: out.db, links: new Map(rows.map(({ index }, i) => [index, out.ids[section.length + i]])), downpayment: true };
}

/** Run the dialog: link the bill's open lines to the chosen order, or to a new one. */
export function linkBillToOrder(db, billId, { mode, purchase_order_id: orderId } = {}) {
  const bill = read(db, 'account.move', billId);
  if (!bill || !canLinkBill(db, bill)) throw new Error('Select a draft vendor bill with lines that are not on a purchase order yet');
  const run = { match: matchLines, add: addLines, downpayment: addDownPayments }[mode];
  if (!run) throw new Error('Choose how to add the bill to the purchase order');
  if (!orderId && mode === 'match') throw new Error('Select the purchase order to match');
  if (!orderId && bill.purchase_id) throw new Error('This bill is already on a purchase order. Select that order.');
  let next = db;
  let id = orderId;
  if (!id) {
    const out = create(db, 'purchase.order', { partner_id: bill.partner_id, company_id: companyOf(bill), currency_id: bill.currency_id ?? null,
      payment_term_id: bill.invoice_payment_term_id ?? null, fiscal_position_id: bill.fiscal_position_id ?? null, order_line: [] });
    next = out.db;
    id = out.id;
  }
  const order = read(next, 'purchase.order', id);
  if (!order || !orderFits(db, bill, order)) throw new Error('The purchase order must exist and belong to the bill vendor and company');
  if (order.locked && mode !== 'match') throw new Error('Unlock the purchase order before adding lines to it');
  const out = run(next, bill, order, openLines(db, bill));
  const lines = bill.invoice_line_ids.map((line, index) => (out.links.has(index)
    ? { ...line, purchase_line_id: out.links.get(index), ...(out.downpayment ? { is_downpayment: true } : {}) } : line));
  // Choosing an order on a bill takes over its terms; a bill that was already entered keeps its own.
  const own = Object.fromEntries(['partner_id', 'company_id', 'journal_id', 'currency_id', 'invoice_currency_rate', 'invoice_payment_term_id', 'invoice_date_due'].map((key) => [key, bill[key] ?? null]));
  return { db: write(out.db, 'account.move', bill.id, { ...own, purchase_id: id, invoice_origin: bill.invoice_origin || order.name, invoice_line_ids: lines }), go: `#/purchase/${order.state === 'purchase' || mode === 'add' ? 'po' : 'rfq'}/${id}` };
}

export const linkBillButton = {
  label: 'Add to Purchase Order',
  when: (r, db) => canLinkBill(db, r),
  wizard: (db, r) => linkBillWizard(db, r),
  run: (db, r, values) => linkBillToOrder(db, r.id, values),
};
