// Sends the confirmation email of validated deliveries, with the delivery slip attached (see src/models/delivery-mail.js).
import { translate } from '../src/i18n.js';
import { postNote, read, write } from '../src/orm.js';
import { addressLines, documentCompany } from '../src/models/company.js';
import { deliveryMailRecipient } from '../src/models/delivery-mail.js';
import { deliverySlip } from '../src/models/stock-print.js';
import { safeInvoicePdfFilename } from '../src/models/vendorBillMail.js';
import { renderReportPdf } from './reportPdf.js';
import { sendMail } from './smtp.js';

const MODEL = 'stock.picking';
// An email left waiting longer than this (a restored or imported database) is old news to the customer.
const MAX_AGE_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const webUrl = (value) => { try { return ['http:', 'https:'].includes(new URL(value).protocol) ? value : null; } catch { return null; } };

function trackingUrl(db, picking) {
  const template = read(db, 'delivery.carrier', picking.carrier_id)?.tracking_url;
  return template && picking.carrier_tracking_ref ? webUrl(template.replaceAll('{ref}', encodeURIComponent(picking.carrier_tracking_ref))) : null;
}

/** The delivery slip as a PDF table, in the customer's language. */
export function slipSpec(db, picking, company, lang) {
  const tr = (label) => translate(label, lang);
  const slip = deliverySlip(db, picking);
  const qty = (value, uom) => `${Number(value).toLocaleString('en-US', { maximumFractionDigits: 3 })} ${uom ? tr(uom) : ''}`.trim();
  const byPackage = slip.packages.some(Boolean);
  const rows = slip.packages.flatMap((name) => [
    ...(byPackage ? [{ kind: 'section', cells: [name || tr('Products with no package assigned'), '', ''] }] : []),
    ...slip.rows.filter((r) => r.package === name).map((r) => ({ cells: [r.product, slip.showLot ? r.lot : qty(r.ordered, r.uom), qty(r.delivered, r.uom)] })),
  ]);
  const remaining = slip.remaining.length ? [
    { kind: 'section', cells: [tr('Remaining quantities not yet delivered:'), '', ''] },
    // The other columns are headed Ordered (or Lot) and Delivered, so what is left stands beside the product.
    ...slip.remaining.map((r) => ({ cells: [`${r.product}: ${qty(r.qty, r.uom)}`, '', ''] })),
  ] : [];
  const contact = slip.contact?.partner;
  return {
    title: slip.title, subtitle: picking.name, company, lang,
    filters: [picking.origin && `${tr('Order')}: ${picking.origin}`, `${tr('Shipping Date')}: ${slip.date}`,
      contact && `${tr(slip.contact.label)}: ${[contact.name, ...addressLines(contact)].join(', ')}`],
    columns: [{ label: 'Product' }, { label: slip.showLot ? 'Lot/Serial Number' : 'Ordered' }, { label: 'Delivered' }],
    rows: [...rows, ...remaining],
  };
}

/** The email of one delivery: recipient, subject, both bodies and the slip. */
export async function deliveryEmail(db, picking) {
  const recipient = deliveryMailRecipient(db, picking);
  if (!recipient) throw new Error('The contact has no email address');
  const company = documentCompany(db, picking);
  if (!company) throw new Error('The company of the delivery was not found');
  const lang = recipient.partner.lang === 'ar' ? 'ar' : 'en';
  const tr = (label) => translate(label, lang);
  const ref = picking.carrier_tracking_ref?.trim();
  const url = trackingUrl(db, picking);
  const greeting = `${tr('Hello')} ${recipient.partner.name},`;
  const body = [tr('We are glad to inform you that your order has been shipped.')];
  const tracking = ref ? `${tr('Your tracking reference is')} ` : '';
  const closing = [tr('Please find your delivery order attached for more details.'), tr('Thank you,'), company.name];
  const line = (text) => `<p>${escapeHtml(text)}</p>`;
  const trackingHtml = url ? `<a href="${escapeHtml(url)}">${escapeHtml(ref)}</a>` : `<strong>${escapeHtml(ref)}</strong>`;
  const content = await renderReportPdf(slipSpec(db, picking, company, lang));
  return {
    to: recipient.email,
    subject: `${company.name} - ${tr('Delivery Order')} (${tr('Ref')} ${picking.name})`.replace(/[\r\n]+/g, ' '),
    text: [greeting, '', ...body, ...(ref ? [`${tracking}${ref}${url ? ` (${url})` : ''}`] : []), '', ...closing].join('\n'),
    html: `<!doctype html><html dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><body style="font-family:Arial,sans-serif;color:#111">${line(greeting)}${body.map(line).join('')}${ref ? `<p>${escapeHtml(tracking)}${trackingHtml}</p>` : ''}${closing.map(line).join('')}</body></html>`,
    attachments: [{ filename: safeInvoicePdfFilename(`${picking.name}`, picking.id), contentType: 'application/pdf', content }],
  };
}

const inState = (db, state) => (db.records[MODEL] ?? []).filter((p) => p.delivery_email === state);
export const hasDeliveryMails = (db) => (db.records[MODEL] ?? []).some((p) => p.delivery_email === 'pending');

/** Save one step of a delivery's email on the data as it is now, with the line shown in its log. */
function mark(store, id, state, note = null) {
  const db = store.get();
  if (!read(db, MODEL, id)) return;
  const next = write(db, MODEL, id, { delivery_email: state });
  store.commit(note ? postNote(next, MODEL, id, note) : next);
}

/**
 * Send every waiting confirmation email. Each is marked as started before it is sent, so one interrupted by a restart is
 * reported instead of reaching the customer twice. One caller at a time.
 */
export async function sendDeliveryMails(cfg, store, { send = sendMail, now = new Date(), onError = () => {} } = {}) {
  for (const { id } of inState(store.get(), 'sending')) mark(store, id, 'failed', 'The confirmation email was interrupted and may not have reached the customer.');
  const oldest = new Date(now.getTime() - MAX_AGE_DAYS * DAY_MS).toISOString().slice(0, 10);
  for (const { id } of inState(store.get(), 'pending')) {
    const picking = read(store.get(), MODEL, id);
    if (picking?.delivery_email !== 'pending') continue;
    if (!cfg) { mark(store, id, 'failed', 'The confirmation email was not sent: outgoing email is not configured.'); continue; }
    if ((picking.date_done ?? '') < oldest) { mark(store, id, 'failed', 'The confirmation email was not sent: the delivery is too old.'); continue; }
    mark(store, id, 'sending');
    try {
      const mail = await deliveryEmail(store.get(), read(store.get(), MODEL, id));
      await send(cfg, mail);
      mark(store, id, 'sent', `Confirmation email sent to ${mail.to}`);
    } catch (error) {
      onError(error);
      mark(store, id, 'failed', 'The confirmation email could not be sent.');
    }
  }
}
