// Product recall from a lot/serial number (Odoo 20 stock.move.line.action_send_recall_email and the
// "Transfer: Product Recall" mail template): one email per delivery that took the lot to a customer, written from a
// template the user reviews before anything is sent. The server sends it (server/mail.js) only when the user confirms.
import { read } from '../orm.js';
import { documentCompany } from './company.js';
import { deliveryMailRecipient } from './delivery-mail.js';
import { isValidEmailAddress } from './invoiceSend.js';
import { lotDeliveryLines } from './lot-expiry.js';
import { renderTemplate } from './mailing.js';
import { LANGUAGES, lang as currentUiLang } from '../i18n.js';

export const RECALL_TEMPLATE_MODEL = 'stock.picking';

/** Odoo stock.mail_template_data_stock_picking_recall, as plain text in Mizan's placeholder syntax. */
export const RECALL_DEFAULTS = {
  en: {
    subject: 'Product recall for Delivery {{ object.name }}',
    body: [
      'Dear {{ object.partner_id.name }}',
      '',
      'We would like to issue a product recall regarding the following items from your delivery {{ object.name }}:',
      '',
      'Product(s):',
      '{{ object.recalled_products }}',
      '',
      'Lot / Serial Number(s):',
      '{{ object.recalled_lots }}',
      '',
      'We apologize for the inconvenience caused.',
      '',
      'Best wishes,',
      '{{ object.company_id.name }}',
    ].join('\n'),
  },
  ar: {
    subject: 'استدعاء منتج بخصوص التسليم {{ object.name }}',
    body: [
      'عزيزي {{ object.partner_id.name }}',
      '',
      'نود الإعلان عن استدعاء المنتجات التالية من تسليمكم {{ object.name }}:',
      '',
      'المنتج (المنتجات):',
      '{{ object.recalled_products }}',
      '',
      'رقم (أرقام) الدفعة / التسلسل:',
      '{{ object.recalled_lots }}',
      '',
      'نعتذر عن الإزعاج.',
      '',
      'مع أطيب التمنيات،',
      '{{ object.company_id.name }}',
    ].join('\n'),
  },
};

const productLabel = (product) => (product?.default_code ? `[${product.default_code}] ${product.name}` : product?.name ?? '');
const uniq = (values) => [...new Set(values.filter(Boolean))];

/**
 * Deliveries a recall can be sent for, one entry per transfer (Odoo groups the selected delivery move lines by picking):
 * the lot's delivery lines that went to a customer or transit location (the list the lot's Transfers button opens)
 * and whose transfer has a contact. Each entry lists the products and lots of those lines.
 */
export function lotRecallDeliveries(db, lot) {
  const byPicking = new Map();
  for (const entry of lotDeliveryLines(db, lot)) {
    if (!['customer', 'transit'].includes(entry.usage)) continue;
    const picking = read(db, 'stock.picking', entry.picking_id);
    if (!picking?.partner_id) continue;
    const group = byPicking.get(picking.id) ?? { picking, partner_id: picking.partner_id, product_ids: [], lot_ids: [] };
    group.product_ids.push(entry.product_id);
    group.lot_ids.push(entry.lot_id);
    byPicking.set(picking.id, group);
  }
  return [...byPicking.values()].map((group) => ({
    picking: group.picking,
    partner_id: group.partner_id,
    products: uniq(uniq(group.product_ids).map((id) => productLabel(read(db, 'product', id)))),
    lots: uniq(uniq(group.lot_ids).map((id) => read(db, 'stock.lot', id)?.name)),
  }));
}

/** The values a recall template is rendered with: the delivery, its contact and company, and what is recalled. */
export function recallTemplateContext(db, entry) {
  const picking = entry.picking;
  const partner = read(db, 'res.partner', picking.partner_id);
  const company = documentCompany(db, picking) ?? read(db, 'res.company', picking.company_id ?? 1);
  return {
    ...picking,
    partner_id: partner ? { ...partner, display_name: partner.name } : {},
    company_id: company ?? {},
    recalled_products: entry.products.join(', '),
    recalled_lots: entry.lots.join(', '),
  };
}

/** Subject and body of one delivery's recall email. */
export function renderRecallMail(db, entry, subject, body) {
  const ctx = recallTemplateContext(db, entry);
  return { subject: renderTemplate(subject, ctx).replace(/[\r\n]+/g, ' ').trim(), body: renderTemplate(body, ctx).trim() };
}

/** Recall templates offered for the lot: transfer templates shared or of the lot's company. */
export function recallMailTemplates(db, lot) {
  const company = lot?.company_id ?? 1;
  return (db?.records?.['mail.template'] ?? []).filter((tpl) => tpl.model === RECALL_TEMPLATE_MODEL && (!tpl.company_id || Number(tpl.company_id) === Number(company)));
}

function templateText(template, langCode) {
  if (!template) return RECALL_DEFAULTS[langCode === 'ar' ? 'ar' : 'en'];
  return langCode === 'ar'
    ? { subject: template.subject_ar || template.subject || '', body: template.body_ar || template.body || '' }
    : { subject: template.subject || '', body: template.body || '' };
}

const defaultLang = () => (LANGUAGES.some(([code]) => code === currentUiLang) ? currentUiLang : 'en');

/** Contacts of the chosen deliveries without a usable address, as warnings (the email skips nobody silently). */
export function recallAlerts(db, entries) {
  const alerts = [];
  for (const entry of entries) {
    const recipient = deliveryMailRecipient(db, entry.picking);
    const name = read(db, 'res.partner', entry.partner_id)?.name ?? `#${entry.partner_id}`;
    if (!recipient) alerts.push({ level: 'warning', code: `missing_email_${entry.picking.id}`, message: `${name} (${entry.picking.name}) has no email address.` });
    else if (!isValidEmailAddress(recipient.email)) alerts.push({ level: 'warning', code: `invalid_email_${entry.picking.id}`, message: `${name} (${entry.picking.name}) has an invalid email address.` });
  }
  return alerts;
}

const chosen = (db, lot, ids) => {
  const all = lotRecallDeliveries(db, lot);
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(Number));
  return all.filter((entry) => wanted.has(entry.picking.id));
};

/**
 * The Send Recall Email wizard (Odoo's mail composer in mass mode on the deliveries): which deliveries, the template,
 * and its subject and body with placeholders, filled in per delivery when sent; a preview shows the first delivery.
 */
export function lotRecallWizard(db, lot) {
  // The button shows only for a delivered lot; with no delivery left the wizard opens empty and Send explains why.
  const entries = lotRecallDeliveries(db, lot);
  // Odoo opens the composer on its own recall template (stock.mail_template_data_stock_picking_recall), never on
  // whichever transfer template comes first: the wizard starts from the built-in recall text with no saved template,
  // and a saved transfer template replaces it only when the user picks one (clearing it brings the recall text back).
  const langCode = defaultLang();
  const text = templateText(null, langCode);
  const offered = new Set(entries.map((entry) => entry.picking.id));
  const preview = (vals, currentDb) => {
    const activeDb = currentDb ?? db;
    const first = chosen(activeDb, lot, vals?.picking_ids)[0];
    if (!first) return '';
    const mail = renderRecallMail(activeDb, first, vals?.subject ?? '', vals?.body ?? '');
    return `${mail.subject}\n\n${mail.body}`;
  };
  return {
    title: 'Send Recall Email',
    confirmLabel: 'Send',
    fields: [
      { name: 'alerts', type: 'alerts', label: 'Alerts', readonly: true, compute: (vals, currentDb) => recallAlerts(currentDb ?? db, chosen(currentDb ?? db, lot, vals?.picking_ids)) },
      {
        name: 'picking_ids',
        type: 'many2many',
        widget: 'many2many_tags',
        relation: 'stock.picking',
        label: 'Deliveries',
        required: true,
        default: entries.map((entry) => entry.picking.id),
        domain: (picking) => offered.has(picking.id),
      },
      {
        name: 'template_id',
        type: 'many2one',
        relation: 'mail.template',
        label: 'Mail Template',
        default: null,
        domain: (tpl) => recallMailTemplates(db, lot).some((t) => t.id === tpl.id),
      },
      { name: 'lang', type: 'selection', label: 'Language', options: LANGUAGES, default: langCode },
      { name: 'subject', type: 'char', label: 'Subject', required: true, default: text.subject },
      { name: 'body', type: 'text', label: 'Body', required: true, default: text.body, help: 'Placeholders such as {{ object.partner_id.name }} and {{ object.recalled_lots }} are filled in for each delivery.' },
      { name: 'preview', type: 'text', label: 'Preview', readonly: true, compute: (vals, currentDb) => preview(vals, currentDb) },
    ],
    onchange: (vals, key, currentDb) => {
      if (key !== 'template_id' && key !== 'lang') return {};
      const activeDb = currentDb ?? db;
      const candidate = vals.template_id ? read(activeDb, 'mail.template', vals.template_id) : null;
      const tpl = candidate && recallMailTemplates(activeDb, lot).some((t) => t.id === candidate.id) ? candidate : null;
      return templateText(tpl, vals.lang || langCode);
    },
  };
}

/** Check the wizard's choices and build what the server sends; nothing is sent here. */
export function runLotRecall(db, lot, values = {}) {
  const ids = Array.isArray(values.picking_ids) ? values.picking_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : [];
  if (!ids.length) throw new Error('Select at least one delivery');
  const entries = chosen(db, lot, ids);
  if (entries.length !== new Set(ids).size) throw new Error('Only deliveries of this lot/serial number can be recalled');
  const subject = String(values.subject ?? '');
  const body = String(values.body ?? '');
  if (!subject.trim()) throw new Error('Enter a subject');
  if (!body.trim()) throw new Error('Enter the email body');
  const alert = recallAlerts(db, entries)[0];
  if (alert) throw new Error(alert.message);
  return {
    db,
    emailPayloads: { [lot.id]: { picking_ids: entries.map((entry) => entry.picking.id), subject, body, lang: values.lang === 'ar' ? 'ar' : 'en' } },
  };
}

/**
 * The emails of a confirmed recall, for the server: each chosen delivery of the lot, its contact's address and its
 * rendered subject and body. `canSee` lets the server refuse a delivery or contact the sender may not see.
 */
export function recallMails(db, lot, send, { canSee = () => true } = {}) {
  if (!send || typeof send !== 'object') throw new Error('Select at least one delivery');
  const ids = Array.isArray(send.picking_ids) ? send.picking_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : [];
  if (!ids.length) throw new Error('Select at least one delivery');
  const entries = chosen(db, lot, ids);
  if (entries.length !== new Set(ids).size || entries.some((entry) => !canSee('stock.picking', entry.picking))) {
    throw new Error('Only deliveries of this lot/serial number can be recalled');
  }
  const subject = typeof send.subject === 'string' ? send.subject : '';
  const body = typeof send.body === 'string' ? send.body : '';
  if (!subject.trim()) throw new Error('Enter a subject');
  if (!body.trim()) throw new Error('Enter the email body');
  return entries.map((entry) => {
    const recipient = deliveryMailRecipient(db, entry.picking);
    if (!recipient || !canSee('res.partner', recipient.partner)) throw new Error('The customer has no email address');
    if (!isValidEmailAddress(recipient.email)) throw new Error('Enter a valid email address');
    const company = documentCompany(db, entry.picking);
    return {
      picking: entry.picking,
      to: recipient.email,
      replyTo: company?.email && isValidEmailAddress(company.email) ? company.email.trim() : null,
      ...renderRecallMail(db, entry, subject, body),
    };
  });
}

/** The Send Recall Email button of the lot form; the email itself goes through /api/mail/document. */
export const lotRecallButton = {
  label: 'Send Recall Email',
  email: 'document',
  when: (r, db) => Boolean(r?.id) && lotRecallDeliveries(db, r).length > 0,
  wizard: lotRecallWizard,
  run: runLotRecall,
};
