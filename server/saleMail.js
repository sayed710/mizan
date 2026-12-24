// The customer's mail about a quotation or sales order, with its PDF (Odoo's sale mail templates): Send by Email, and the
// confirmation that follows a signature, a payment or the quotation template's own "Confirmation Email".
import { translate } from '../src/i18n.js';
import { postNote, read } from '../src/orm.js';
import { addressLines, documentCompany } from '../src/models/company.js';
import { addDays, subtotal, today } from '../src/models/common.js';
import { prepareOrderPrintLines } from '../src/models/invoicePrint.js';
import { saleAddresses, saleDocumentInfo, saleTaxTotals, saleTerms, saleTitle } from '../src/models/salePrint.js';
import { lineTaxDisplay } from '../src/models/taxes.js';
import { safeInvoicePdfFilename } from '../src/models/vendorBillMail.js';
import { documentCurrency, formatCurrency } from '../src/money.js';
import { renderReportPdf } from './reportPdf.js';
import { sendMail } from './smtp.js';

const MODEL = 'sale.order';
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const quantity = (value) => Number(value ?? 0).toLocaleString('en-US', { maximumFractionDigits: 3 });

/** The quotation template's own confirmation text, when the order has one. */
const confirmationText = (db, order) => (order.sale_order_template_id
  ? read(db, 'sale.order.template', order.sale_order_template_id)?.mail_template?.trim() || null
  : null);

/** Paid online, or by a back office prepayment, which books a payment and leaves payment_state alone. */
const isPaid = (db, order) => order.payment_state === 'paid'
  || (db.records['account.payment'] ?? []).some((p) => p.sale_id === order.id && p.state === 'posted');

/** The customer's language and the order's money. */
function context(db, order) {
  const company = documentCompany(db, order);
  if (!company) throw new Error('Configure the document company before emailing.');
  const currency = documentCurrency(db, order);
  if (!currency) throw new Error('Configure the document or company currency before emailing.');
  const partner = read(db, 'res.partner', order.partner_id);
  const lang = partner?.lang === 'ar' ? 'ar' : 'en';
  return {
    company, partner, lang,
    tr: (label, vars) => translate(label, lang, vars),
    amount: (value) => formatCurrency(value, currency, ''),
    money: (value) => `${formatCurrency(value, currency, '')} ${currency.name}`,
  };
}

/** The order as a PDF table: what the printout shows, in the customer's language. */
export function orderPdfSpec(db, order) {
  const { company, partner, lang, tr, amount, money } = context(db, order);
  const lines = prepareOrderPrintLines(order.order_line).map((item) => item.line);
  const discounted = lines.some((l) => Number(l.discount));
  const columns = [
    { label: 'Description' }, { label: 'Quantity', text: true }, { label: 'Unit Price' },
    ...(discounted ? [{ label: 'Disc.%' }] : []), { label: 'Taxes', text: true }, { label: 'Amount' },
  ];
  const row = (first, last = '', extra = {}) => ({ cells: [first, ...columns.slice(2).map(() => ''), last], ...extra });
  const body = lines.map((l) => {
    if (l.display_type === 'line_section' || l.display_type === 'line_subsection') return row(l.name ?? '', '', { kind: 'section' });
    if (l.display_type === 'line_note') return row(l.name ?? '', '', { muted: true });
    const product = read(db, 'product', l.product_id)?.name;
    const unit = read(db, 'uom.uom', l.uom_id)?.name;
    return { cells: [
      [...new Set([product, l.name].filter(Boolean))].join(' - '),
      `${quantity(l.qty)}${unit ? ` ${tr(unit)}` : ''}`,
      amount(l.price_unit),
      ...(discounted ? [Number(l.discount) ? quantity(l.discount) : ''] : []),
      lineTaxDisplay(db, l),
      amount(subtotal(l)),
    ] };
  });
  const totals = saleTaxTotals(db, order);
  const sums = [
    ...totals.subtotals.flatMap((s) => [[tr(s.name), s.amount], ...s.groups.map((g) => [tr(g.name), g.amount])]),
    ...(totals.subtotals.some((s) => s.groups.length) ? [] : [[tr('Taxes'), order.amount_tax]]),
    [tr('Total'), totals.total],
  ].map(([label, value], i, all) => row(label, money(value), i === all.length - 1 ? { kind: 'total' } : {}));
  const terms = saleTerms(db, order);
  return {
    title: `${tr(saleTitle(order))} ${order.name}`, company, lang,
    subtitle: [partner?.name, ...addressLines(partner, tr('Tax ID'))].filter(Boolean).join(', '),
    filters: [
      ...saleDocumentInfo(db, order).map(([label, value]) => `${tr(label)}: ${value}`),
      ...saleAddresses(db, order).map(([label, contact]) => `${tr(label)}: ${[contact.name, ...addressLines(contact, tr('Tax ID'))].join(', ')}`),
    ],
    columns,
    rows: [
      ...body,
      ...sums,
      ...(terms.length ? [row(tr('Terms and Conditions'), '', { kind: 'section' }), ...terms.flatMap((text) => text.split(/\r?\n/)).map((text) => row(text))] : []),
      ...(order.signed_by ? [row(`${tr('Signed by')}: ${order.signed_by} (${order.signed_on ?? ''})`, '', { kind: 'section' }), row(order.signature ?? '')] : []),
    ],
  };
}

/** Recipient, subject, both bodies and the PDF. `url` is the customer's own page of this order, when one can be built. */
export async function orderEmail(db, order, { url = null } = {}) {
  const { company, partner, lang, tr, money } = context(db, order);
  const open = order.state !== 'sale';
  const greeting = `${tr('Hello')} ${partner?.name ?? ''},`;
  const message = open
    ? tr('Your quotation {name} is ready for review.', { name: order.name })
    : confirmationText(db, order) ?? tr('Your order {name} has been confirmed. Thank you for your trust.', { name: order.name });
  const total = `${tr('Total')}: ${money(order.amount_total)}`;
  const link = url ? tr(open ? 'View your quotation online' : 'View your order online') : null;
  const terms = saleTerms(db, order);
  const closing = [tr('Do not hesitate to contact us if you have any questions.'), company.name];
  const line = (text) => `<p style="white-space:pre-line" dir="auto">${escapeHtml(text)}</p>`;
  const reference = order.client_order_ref ? ` (${order.client_order_ref})` : '';
  return {
    to: partner?.email,
    subject: `${company.name} - ${tr(saleTitle(order))} ${order.name}${reference}`.replace(/[\r\n]+/g, ' '),
    text: [greeting, '', message, total, ...(url ? ['', `${link}: ${url}`] : []),
      ...(terms.length ? ['', tr('Terms and Conditions'), ...terms] : []), '', ...closing].join('\n'),
    html: `<!doctype html><html dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><body style="font-family:Arial,sans-serif;color:#111">${
      [greeting, message, total].map(line).join('')}${
      url ? `<p><a href="${escapeHtml(url)}">${escapeHtml(link)}</a></p>` : ''}${
      terms.length ? `<h3>${escapeHtml(tr('Terms and Conditions'))}</h3>${terms.map(line).join('')}` : ''}${
      closing.map(line).join('')}</body></html>`,
    attachments: [{ filename: safeInvoicePdfFilename(order.name, order.id), contentType: 'application/pdf', content: await renderReportPdf(orderPdfSpec(db, order)) }],
  };
}

/** The orders this change signed or confirmed, told from the records alone so that every way of saving them counts. */
export function saleMailEvents(before, after) {
  if (!before || before.records[MODEL] === after.records[MODEL]) return [];
  const old = new Map((before.records[MODEL] ?? []).map((r) => [r.id, r]));
  // An imported or long offline confirmation is old news to the customer.
  const recent = addDays(today(), -1);
  return (after.records[MODEL] ?? []).flatMap((r) => {
    const was = old.get(r.id);
    if (was === r) return [];
    const signed = Boolean(r.signed_by) && !was?.signed_by && (r.signed_on ?? '') >= recent;
    const confirmed = r.state === 'sale' && was?.state !== 'sale' && (r.date_confirmed ?? '') >= recent;
    return signed || confirmed ? [{ id: r.id, signed, confirmed }] : [];
  });
}

/**
 * Note a signature and mail the confirmation. Like Odoo, a customer who signed or paid gets one; a back office Confirm
 * sends only when the quotation template has its own text.
 * ponytail: the events live in memory, so a restart between the save and the send drops that email; queue it on the
 * order (as delivery_email is on transfers) if that must not happen.
 */
export async function sendSaleMails(cfg, store, events, { portalUrl = () => null, send = sendMail, onError = () => {} } = {}) {
  // A failed note is reported on its own: it must not relabel a delivered email or drop the other orders' emails.
  const note = (id, text) => {
    try { store.commit(postNote(store.get(), MODEL, id, text)); } catch (error) { onError(error); }
  };
  // The order may be cancelled between the save and the send.
  const stillSale = (id) => read(store.get(), MODEL, id)?.state === 'sale';
  for (const { id, signed, confirmed } of events) {
    const db = store.get();
    const order = read(db, MODEL, id);
    if (!order) continue;
    if (signed) note(id, `Order signed by ${order.signed_by}`);
    if (!confirmed || !cfg || !stillSale(id) || !read(db, 'res.partner', order.partner_id)?.email) continue;
    if (!(order.signed_by || isPaid(db, order) || confirmationText(db, order))) continue;
    try {
      const fresh = read(store.get(), MODEL, id);
      const mail = await orderEmail(store.get(), fresh, { url: portalUrl(fresh) });
      if (!stillSale(id)) continue; // cancelled while the PDF was being made
      await send(cfg, mail);
      note(id, `Confirmation email sent to ${mail.to}`);
    } catch (error) {
      onError(error);
      note(id, 'The confirmation email could not be sent.');
    }
  }
}
