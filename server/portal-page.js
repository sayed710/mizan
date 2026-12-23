// HTML of the customer pages, in the customer's language. portal.js decides what each page may offer.
import { translate } from '../src/i18n.js';
import { read } from '../src/orm.js';
import { companyRoundingMethod } from '../src/models/common.js';
import { preparePrintInvoiceLines, prepareOrderPrintLines } from '../src/models/invoicePrint.js';
import { lineUnitId, shownQty } from '../src/models/line-unit.js';
import { computeLineTaxes, taxLabel } from '../src/models/taxes.js';
import { residual } from '../src/models/accounting.js';
import { models } from '../src/models/index.js';
import { documentCurrency, formatCurrency } from '../src/money.js';

export const escape = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const langOf = (db, partnerId) => (read(db, 'res.partner', partnerId)?.lang === 'ar' ? 'ar' : 'en');
/** Escaped text in `lang`; `{name}` placeholders take `vars`. */
const translator = (lang) => (text, vars) => escape(translate(text, lang, vars));
// Amounts, dates and numbers keep their own reading order inside a right-to-left line.
const isolator = (lang) => (v) => (lang === 'ar' ? `<bdi>${escape(v)}</bdi>` : escape(v));

export const page = (title, content, lang = 'en') => `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>
body{margin:0;background:#f5f6f7;color:#20252b;font:1rem/1.6 system-ui,sans-serif}main{max-width:56rem;margin:2rem auto;padding:1.5rem;background:white}h1{line-height:1.2;overflow-wrap:anywhere}a{color:#174f87}table{width:100%;border-collapse:collapse}th,td{text-align:start;padding:.7rem;border-bottom:1px solid #ddd;overflow-wrap:anywhere}.section th{background:#eef0f2}.note td{font-style:italic;white-space:pre-wrap}label{display:block;margin-block:1rem}input,textarea{font:inherit;max-width:100%;box-sizing:border-box}textarea{display:block;width:100%;padding:.7rem}summary{cursor:pointer;padding-block:.7rem}input,button{padding:.7rem;min-height:48px}button{font:inherit;cursor:pointer}form{margin-block:1rem}dl{display:grid;grid-template-columns:1fr 1fr}dd{text-align:end}p{white-space:pre-wrap;overflow-wrap:anywhere}.alert{padding:.7rem;border:1px solid #9a6700;background:#fff8e5}.scroll{overflow-x:auto}:focus-visible{outline:3px solid #174f87;outline-offset:3px}@media(max-width:40rem){main{margin:0;padding:1rem}th,td{padding:.4rem}}@media print{body{background:white}main{margin:0;max-width:none}.no-print{display:none}}
</style></head><body><main>${content}</main></body></html>`;

const form = (url, action, content) => {
  const [path, query] = url.split('?');
  return `<form method="post" action="${escape(`${path}/${action}`)}"><input type="hidden" name="access_token" value="${escape(new URLSearchParams(query).get('access_token'))}">${content}</form>`;
};

/**
 * The line table, as Odoo's portal shows it: sections and notes as their own rows, discount and tax columns when a line
 * has one, the unit beside the quantity. When every tax is included in the price, amounts include it, so a row adds up.
 */
function lineTable(db, isOrder, r, currency, tr, ltr) {
  const money = (v) => ltr(formatCurrency(v, currency, ''));
  const lines = r[isOrder ? 'order_line' : 'invoice_line_ids'] ?? [];
  const roundingMethod = companyRoundingMethod(db, r.company_id);
  const side = r.move_type === 'out_refund' ? 'refund' : 'invoice';
  const rows = (isOrder ? prepareOrderPrintLines(lines) : preparePrintInvoiceLines(lines, { db, move: r, currency }))
    .filter((row) => row.visible)
    .map((row) => (row.isSection || row.isSubsection || row.isNote ? row : { ...row, ...computeLineTaxes(row.line, { currency, roundingMethod, side }) }));
  const priced = rows.filter((row) => row.taxes);
  const names = (row) => row.taxes.filter((t) => t.tax_name || Number(t.tax)).map(taxLabel).join(', ');
  const taxed = priced.flatMap((row) => row.taxes.filter((t) => t.amount));
  // Section subtotals are untaxed, so a page that shows one stays untaxed throughout.
  const included = taxed.length > 0 && taxed.every((t) => t.tax_include) && !rows.some((row) => row.showSubtotal);
  const discounts = priced.some((row) => !row.hidePrices && Number(row.line.discount));
  const taxes = priced.some((row) => !row.hidePrices && names(row));
  const columns = 4 + discounts + taxes;
  const body = rows.map((row) => {
    const { line } = row;
    const label = escape(line.name || read(db, 'product', line.product_id)?.name);
    if (row.isSection || row.isSubsection) {
      return `<tr class="section"><th scope="colgroup" colspan="${row.showSubtotal ? columns - 1 : columns}">${label}</th>${row.showSubtotal ? `<td>${money(row.subtotalAmount)}</td>` : ''}</tr>`;
    }
    if (row.isNote) return `<tr class="note"><td colspan="${columns}">${label}</td></tr>`;
    const unit = line.uom_id ? read(db, 'uom.uom', line.uom_id)?.name : null;
    const price = (html) => (row.hidePrices ? '' : html);
    return `<tr><td>${label}</td><td>${ltr(line.qty)}${unit ? ` ${tr(unit)}` : ''}</td><td>${price(money(line.price_unit))}</td>${discounts ? `<td>${price(Number(line.discount) ? ltr(`${Number(line.discount)}%`) : '')}</td>` : ''}${taxes ? `<td>${price(escape(names(row)))}</td>` : ''}<td>${price(money(included ? row.total : row.lineAmount))}</td></tr>`;
  }).join('');
  const head = ['Description', 'Quantity', 'Unit Price', discounts && 'Disc.%', taxes && 'Taxes', included ? 'Amount (tax included)' : 'Amount']
    .filter(Boolean).map((h) => `<th scope="col">${tr(h)}</th>`).join('');
  return `<div class="scroll"><table><caption>${tr('Document lines')}</caption><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

const linkList = (heading, items) => (items.length ? `<h2>${heading}</h2><ul>${items.join('')}</ul>` : '');

/**
 * A quotation, order, invoice or credit note. `view` says what portal.js allows now: options to add, a signature, a
 * prepayment or an online payment, and the order's invoices and deliveries.
 */
export function documentPage(db, model, r, view) {
  const isOrder = model === 'sale.order';
  const isCreditNote = !isOrder && r.move_type === 'out_refund';
  const lang = langOf(db, r.partner_id);
  const tr = translator(lang);
  const ltr = isolator(lang);
  const money = (v, own) => ltr(formatCurrency(v, own, ''));
  const currency = documentCurrency(db, r);
  if (!currency) throw new Error('Configure the document or company currency before viewing portal.');
  const documentMoney = (value) => money(value, currency);
  const title = isOrder ? r.state === 'sale' ? 'Sales Order' : 'Quotation' : isCreditNote ? 'Credit Note' : 'Invoice';
  const state = models[model].fields.state.options.find(([key]) => key === r.state)?.[1] ?? r.state;
  const company = read(db, 'res.company', r.company_id ?? 1);
  const companyName = company?.name ?? (typeof db.settings?.company === 'object' ? db.settings?.company?.name : db.settings?.company) ?? 'My Company';

  const { url, printing } = view;
  let controls = '';
  if (!printing) {
    controls += view.options.map((o) => form(url, 'option', `<input type="hidden" name="option" value="${o.index}"><span>${escape(o.name)} — ${documentMoney(o.price)}</span> <button type="submit">${tr('Add')}</button>`)).join('');
    if (view.canSign) {
      controls += form(url, 'sign', `<h2>${tr('Sign quotation')}</h2><label>${tr('Your name')} <input name="name" autocomplete="name" required maxlength="120"></label><label>${tr('Typed signature')} <input name="signature" required maxlength="2000"></label><button type="submit">${tr('Sign and accept')}</button>`);
      controls += `<details><summary>${tr('Decline this quotation')}</summary>${form(url, 'decline', `<label>${tr('Reason')} <textarea name="reason" rows="4" required maxlength="1000"></textarea></label><button type="submit">${tr('Decline')}</button>`)}</details>`;
    }
    if (view.due) {
      controls += `<h2>${tr('Payment required')}</h2><p>${tr('Prepayment')}: ${documentMoney(view.due)}</p>`;
      controls += view.demo ? form(url, 'pay', `<p>${tr('Demo only: no real money is transferred.')}</p><button type="submit">${tr('Pay with demo provider')}</button>`)
        : `<p>${tr('Pay by bank transfer.')} ${tr(view.bankMessage || 'Contact us for bank details and use the document number as your payment reference.')}</p>`;
    }
    if (view.providers.length) {
      const picker = view.providers.length === 1
        ? `<input type="hidden" name="provider_id" value="${view.providers[0].id}"><p>${tr('Pay online via {name}.', { name: view.providers[0].name })}</p>`
        : `<label>${tr('Payment provider')} <select name="provider_id">${view.providers.map((p) => `<option value="${p.id}">${escape(p.name)}</option>`).join('')}</select></label>`;
      controls += form(url, 'pay', `<h2>${tr('Online payment')}</h2>${picker}<button type="submit">${tr('Pay online')}</button>`);
    }
  }

  const dateLabel = isOrder ? 'Valid until' : isCreditNote ? 'Credit note date' : 'Due date';
  const dateValue = isOrder ? r.validity_date : isCreditNote ? r.invoice_date : r.invoice_date_due;
  const invoices = view.invoices.map(({ move, href }) => `<li><a href="${escape(href)}">${ltr(move.name)}</a> — ${money(move.amount_total, documentCurrency(db, move))}</li>`);
  const deliveries = view.deliveries.map(({ picking, href }) => `<li><a href="${escape(href)}">${ltr(picking.name)}</a> ${ltr(deliveryDate(picking))} — ${tr(deliveryState(picking))}</li>`);
  const message = view.query.get('message');
  return page(`${translate(title, lang)} ${r.name}`, `<nav class="no-print" aria-label="${tr('My documents')}"><a href="/my">${tr('My documents')}</a></nav><h1>${tr(title)} ${ltr(r.name)}</h1><p>${escape(companyName)} · ${ltr(currency.name)}</p><p>${escape(read(db, 'res.partner', r.partner_id)?.name)}</p><p>${tr('Status')}: ${tr(state)}</p><p>${tr(dateLabel)}: ${ltr(dateValue)}</p>
    ${view.expired ? `<p class="alert" role="alert">${tr('This offer has expired. Contact us to get a new quotation.')}</p>` : ''}${message ? `<p role="status">${tr(message)}</p>` : ''}
    ${lineTable(db, isOrder, r, currency, tr, ltr)}
    <dl><dt>${tr('Untaxed Amount')}</dt><dd>${documentMoney(r.amount_untaxed)}</dd><dt>${tr('Tax')}</dt><dd>${documentMoney(r.amount_tax)}</dd><dt>${tr('Total')}</dt><dd>${documentMoney(r.amount_total)}</dd>${isOrder ? '' : `<dt>${tr(isCreditNote ? 'Remaining credit' : 'Amount due')}</dt><dd>${documentMoney(r.amount_residual ?? residual(r, db))}</dd>`}</dl><p>${escape(r.note)}</p>
    ${r.signed_by ? `<p>${tr('Signed by')} ${escape(r.signed_by)}</p>` : ''}${linkList(tr('Invoices'), invoices)}${linkList(tr('Deliveries'), deliveries)}<div class="no-print"><a href="${escape(`${url}&print=1`)}">${tr('Printable document')}</a> · <a href="${escape(`${url}&download=1`)}">${tr('Download document (HTML)')}</a><p>${tr('Use your browser’s Print command to print or save as PDF.')}</p>${controls}</div>`, lang);
}

const deliveryState = (picking) => (picking.state === 'done' ? 'Shipped' : picking.state === 'cancel' ? 'Cancelled' : 'Preparation');
const deliveryDate = (picking) => String((picking.state === 'done' ? picking.date_done : picking.scheduled_date) ?? '').slice(0, 10);

/** The delivery slip behind the order's link: what was asked for and what left. */
export function deliveryPage(db, order, picking, back) {
  const lang = langOf(db, order.partner_id);
  const tr = translator(lang);
  const ltr = isolator(lang);
  const rows = (picking.move_ids ?? []).map((line) => {
    const unit = read(db, 'uom.uom', lineUnitId(db, line))?.name;
    const delivered = picking.state === 'done' ? shownQty(db, line, line.quantity ?? line.qty) : 0;
    return `<tr><td>${escape(read(db, 'product', line.product_id)?.name)}</td><td>${ltr(shownQty(db, line, line.qty))}</td><td>${ltr(delivered)}</td><td>${unit ? tr(unit) : ''}</td></tr>`;
  }).join('');
  return page(`${translate('Delivery', lang)} ${picking.name}`, `<nav class="no-print"><a href="${escape(back)}">${tr('Back to the order')}</a></nav><h1>${tr('Delivery')} ${ltr(picking.name)}</h1><p>${ltr(order.name)}</p><p>${tr('Status')}: ${tr(deliveryState(picking))}</p><p>${tr('Date')}: ${ltr(deliveryDate(picking))}</p>
    <div class="scroll"><table><thead><tr>${['Product', 'Ordered', 'Delivered', 'Unit'].map((h) => `<th scope="col">${tr(h)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`, lang);
}

/** The demo provider's landing page after an invoice checkout. */
export function demoCheckoutPage(db, invoice, tx, back) {
  const lang = langOf(db, invoice.partner_id);
  const tr = translator(lang);
  const ltr = isolator(lang);
  return page(`${translate('Demo Payment Checkout', lang)} ${tx.reference}`, `<h1>${tr('Demo Payment Checkout')}</h1><p>${tr('Reference')}: ${ltr(tx.reference)}</p><p>${tr('Amount')}: ${ltr(tx.amount)}</p><p>${tr('Status')}: ${tr(tx.state.charAt(0).toUpperCase() + tx.state.slice(1))}</p><p><a href="${escape(back)}">${tr('Back to invoice')}</a></p>`, lang);
}

/** `groups` are [label, [{ record, href }]] of one verified portal customer; `partnerId` is null for everyone else. */
export function homePage(db, partnerId, groups) {
  const lang = partnerId ? langOf(db, partnerId) : 'en';
  const tr = translator(lang);
  const ltr = isolator(lang);
  return page(translate('My documents', lang), `<h1>${tr('My documents')}</h1>${partnerId ? '' : `<p>${tr('Open the secure link provided by your salesperson to view a document. Portal login is not configured.')}</p>`}${groups.map(([label, items]) => `<h2>${tr(label)} (${items.length})</h2><ul>${items.map(({ record, href }) => `<li><a href="${escape(href)}">${ltr(record.name)}</a> — ${ltr(formatCurrency(record.amount_total, documentCurrency(db, record), ''))}</li>`).join('')}</ul>`).join('')}`, lang);
}
