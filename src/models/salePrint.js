// What a quotation or sales order shows its customer (Odoo report_saleorder), shared by the printout and the emailed PDF.
import { read } from '../orm.js';
import { invoiceTaxTotals } from './ledger.js';

const open = (r) => ['draft', 'sent'].includes(r.state);

export const saleTitle = (r, proforma = false) => (proforma ? 'Proforma Invoice' : open(r) ? 'Quotation' : 'Sales Order');

/** Header values as [label, value, type], the empty ones left out. */
export function saleDocumentInfo(db, r, proforma = false) {
  const term = r.payment_term_id ? read(db, 'account.payment.term', r.payment_term_id) : null;
  const incoterm = r.incoterm_id ? read(db, 'account.incoterm', r.incoterm_id) : null;
  return [
    ['Customer Reference', r.client_order_ref],
    // A confirmed order is dated by its confirmation, which Mizan keeps beside the quotation's date.
    [proforma ? 'Issued Date' : open(r) ? 'Quotation Date' : 'Order Date', (r.state === 'sale' && r.date_confirmed) || r.date_order, 'date'],
    ['Expiration', open(r) ? r.validity_date : null, 'date'],
    ['Payment Terms', term?.name],
    ['Delivery Date', r.commitment_date, 'date'],
    ['Incoterm', incoterm && [incoterm.code || incoterm.name, r.incoterm_location].filter(Boolean).join(' ')],
    ['Salesperson', r.user],
  ].filter(([, value]) => value);
}

/** The invoice and delivery addresses that are not simply the customer, as [label, partner]. */
export function saleAddresses(db, r) {
  const bill = r.partner_invoice_id ?? r.partner_id;
  const ship = r.partner_shipping_id ?? r.partner_id;
  const rows = bill === ship ? [['Invoicing and Shipping Address', bill]] : [['Invoice Address', bill], ['Delivery Address', ship]];
  return rows.filter(([, id]) => id && id !== r.partner_id)
    .map(([label, id]) => [label, read(db, 'res.partner', id)])
    .filter(([, partner]) => partner);
}

/** The totals by tax group, computed over the order lines the way an invoice of them would be. */
export const saleTaxTotals = (db, r) => invoiceTaxTotals(db, { ...r, move_type: 'out_invoice', state: 'draft', invoice_line_ids: r.order_line ?? [] });

/** The order's terms and conditions, then what its payment term says. */
export function saleTerms(db, r) {
  const term = r.payment_term_id ? read(db, 'account.payment.term', r.payment_term_id) : null;
  return [r.note, term?.note].map((text) => text?.trim()).filter(Boolean);
}
