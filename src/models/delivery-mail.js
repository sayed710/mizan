// The delivery confirmation email (Odoo's "Confirmation Email" setting): a done delivery queues it, the server sends it once.
import { read } from '../orm.js';

export const DELIVERY_MAIL_STATES = [['pending', 'Waiting to be sent'], ['sending', 'Sending'], ['sent', 'Sent'], ['failed', 'Not sent']];
// Which state may follow which: an email that was started is never queued again, so a customer cannot get it twice.
const NEXT = { pending: ['sending', 'failed'], sending: ['sent', 'failed'] };

/** The address a delivery is confirmed to: its contact's, else the contact's company's. */
export function deliveryMailRecipient(db, picking) {
  const partner = picking.partner_id ? read(db, 'res.partner', picking.partner_id) : null;
  const parent = partner?.parent_id ? read(db, 'res.partner', partner.parent_id) : null;
  const to = [partner, parent].find((p) => p?.email?.trim());
  return to ? { partner, email: to.email.trim() } : null;
}

/** What a transfer being validated records: its email waits to be sent when the company asks for it. */
export function queuedDeliveryMail(db, picking) {
  const company = read(db, 'res.company', picking.company_id ?? 1);
  return picking.picking_type === 'outgoing' && company?.stock_move_email_validation === true && deliveryMailRecipient(db, picking)
    ? { delivery_email: 'pending' } : {};
}

/** A delivery is confirmed once its goods left: validating writes a valuation layer for each product it ships. */
export function goodsLeft(db, picking) {
  const shipped = new Set((db.records['stock.valuation.layer'] ?? []).filter((l) => l.picking_id === picking.id && Number(l.quantity) < 0).map((l) => l.product_id));
  return (picking.move_ids ?? []).every((l) => !(Number(l.qty) > 0) || read(db, 'product', l.product_id)?.type !== 'goods' || shipped.has(l.product_id));
}

export function deliveryMailGuard(db, before, r) {
  const was = before?.delivery_email ?? null;
  const now = r.delivery_email ?? null;
  if (was === now) return null;
  if (now === 'pending' && !was && before?.state !== 'done' && r.state === 'done' && queuedDeliveryMail(db, r).delivery_email && goodsLeft(db, r)) return null;
  return NEXT[was]?.includes(now) ? null : 'The confirmation email is sent only when a delivery is validated';
}
