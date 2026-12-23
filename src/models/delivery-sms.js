// The delivery confirmation text message (Odoo stock_sms, "Text Confirmation" in Inventory Settings): a done delivery
// queues it like the confirmation email (delivery-mail.js), and the server sends it through the SMS campaign queue (sms.js).
import { read } from '../orm.js';
import { translate } from '../i18n.js';
import { goodsLeft } from './delivery-mail.js';
import { renderTemplate } from './mailing.js';
import { normalizePhone } from './sms.js';

// Which state may follow which: a message that was started is never queued again, so a customer cannot get it twice.
const NEXT = { pending: ['sending', 'failed'], sending: ['sent', 'failed'] };

/** Whether the company sends a text when a delivery is done (Odoo res.company._get_text_validation('sms')). */
export const textConfirmationOn = (company) => company?.stock_text_confirmation === true && (company.stock_confirmation_type ?? 'sms') === 'sms';

/** The customer's number for the text: the delivery contact's phone (Odoo partner_id.phone; a mobile kept by older data first, as SMS campaigns pick it). */
export function deliverySmsPhone(db, picking) {
  const partner = picking.partner_id ? read(db, 'res.partner', picking.partner_id) : null;
  const phone = normalizePhone(partner?.mobile || partner?.phone);
  return phone.replace('+', '').length >= 6 ? { partner, phone } : null;
}

/** What a transfer being validated records: its text waits to be sent when the company asks for one and the customer has a number. */
export function queuedDeliverySms(db, picking) {
  const company = read(db, 'res.company', picking.company_id ?? 1);
  return picking.picking_type === 'outgoing' && textConfirmationOn(company) && deliverySmsPhone(db, picking) ? { delivery_sms: 'pending' } : {};
}

/**
 * The text of a delivery's message: the company's SMS template rendered on the transfer (`{{ object.origin }}`,
 * `{{ object.company_id.name }}`, `{{ object.partner_id.name }}`...), else Odoo's default message in the customer's language.
 */
export function deliverySmsText(db, picking) {
  const company = read(db, 'res.company', picking.company_id ?? 1);
  const partner = picking.partner_id ? read(db, 'res.partner', picking.partner_id) : null;
  const template = company?.stock_sms_confirmation_template_id ? read(db, 'sms.template', company.stock_sms_confirmation_template_id) : null;
  if (template?.body?.trim()) {
    const object = { ...picking, company_id: company ?? {}, partner_id: partner ?? {} };
    const text = renderTemplate(template.body, object).trim();
    if (text) return text;
  }
  const lang = partner?.lang === 'ar' ? 'ar' : 'en';
  const origin = String(picking.origin ?? '').trim();
  const ref = String(picking.carrier_tracking_ref ?? '').trim();
  const shipped = origin
    ? translate('We are glad to inform you that your order n° {origin} has been shipped.', lang, { origin })
    : translate('We are glad to inform you that your order has been shipped.', lang);
  const tracking = ref ? ` ${translate('Your tracking reference is {ref}.', lang, { ref })}` : '';
  return `${company?.name ?? ''}: ${shipped}${tracking}`;
}

export function deliverySmsGuard(db, before, r) {
  const was = before?.delivery_sms ?? null;
  const now = r.delivery_sms ?? null;
  if (was === now) return null;
  if (now === 'pending' && !was && before?.state !== 'done' && r.state === 'done' && queuedDeliverySms(db, r).delivery_sms && goodsLeft(db, r)) return null;
  return NEXT[was]?.includes(now) ? null : 'The confirmation SMS is sent only when a delivery is validated';
}
