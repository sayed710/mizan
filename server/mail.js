// Email actions: send a business document to its partner, or a mailing to its list.
import { models, modelsForApps, readOnlyForApps, uninstalledModels, writableModelsForApps } from '../src/models/index.js';
import { postNote, read, write } from '../src/orm.js';
import { randomBytes } from 'node:crypto';
import { ConflictError, applyDiff, diffDb } from '../src/sync.js';
import { sendMail } from './smtp.js';
import { deliverMailing } from './mailtrack.js';
import { addressLines, documentCompany, documentTaxBreakdown, effectiveInvoicePdfReportId, restrictRecords, visibleTo } from '../src/models/company.js';
import { subtotal, today, validDate } from '../src/models/common.js';
import { customerStatement } from '../src/models/reports.js';
import { followUpEmail, followUpLetter, levelChannels, logManualFollowUp, partnerFollowUp } from '../src/models/finance.js';
import { defaultInvoiceMailTemplate, isValidEmailAddress, renderInvoiceMailTemplate } from '../src/models/invoiceSend.js';
import { invoicePdfRewriteToken } from '../src/models/accounting.js';
import { recallMails } from '../src/models/lot-recall.js';
import { BLOB_ID_RE, safeInvoicePdfFilename } from '../src/models/vendorBillMail.js';
import { findCompanyCurrencyRecord, formatCurrency } from '../src/money.js';
import { generateInvoicePdf, invoicePdfFingerprint } from './invoicePdf.js';
import { buildReportTable } from './reportTables.js';
import { renderReportPdf } from './reportPdf.js';
import { orderEmail } from './saleMail.js';

// A resent RFQ is written as sent again, as the Send RFQ button does, so its pending prices are retried (or the send
// refused) before the mail is rendered (purchase-order-lines.js prepareWrite).
const DOCUMENTS = { 'sale.order': { draft: 'sent' }, 'purchase.order': { draft: 'sent', sent: 'sent' }, 'account.move': {}, 'audit.report': {}, 'stock.lot': {} };

const docCurrency = (db, rec) => {
  const company = read(db, 'res.company', rec.company_id ?? 1);
  const currency = read(db, 'res.currency', rec.currency_id ?? company?.currency_id);
  if (!currency) throw new Error('Configure the document or company currency before emailing.');
  return currency.name;
};

const money = (db, rec, n) => {
  const curr = docCurrency(db, rec);
  const num = Number(n) || 0;
  if (typeof curr === 'string' && /^[A-Za-z]{3}$/.test(curr)) {
    try {
      return num.toLocaleString('en-US', { style: 'currency', currency: curr.toUpperCase() });
    } catch { /* fallback */ }
  }
  return `${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${curr ?? ''}`.trim();
};

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

/** Resolve the document's company, or explain what to configure; email content must never guess it from a global setting. */
function emailCompany(db, rec, company) {
  const resolved = company ?? documentCompany(db, rec);
  if (!resolved) throw new Error('Configure the document company before emailing.');
  return resolved;
}

const documentLines = (rec) => rec.order_line ?? rec.invoice_line_ids ?? [];

/** Header values shared by the text and HTML renderings, in display order. */
const documentDetails = (rec) => [
  ['Date', rec.invoice_date ?? rec.date_order],
  ['Due date', rec.invoice_date_due ?? rec.date_planned],
  ['Reference', rec.ref ?? rec.invoice_origin],
].filter(([, value]) => value);

const partnerLabel = (model, rec) => (model === 'purchase.order' || (model === 'account.move' && ['in_invoice', 'in_refund', 'in_receipt'].includes(rec.move_type))) ? 'Vendor' : 'Customer';

/** Plain-text rendering of a document: parties, header, lines, tax breakdown and totals. */
export function documentText(db, model, rec, company = null) {
  const docCompany = emailCompany(db, rec, company);
  const lines = documentLines(rec);
  const product = (id) => read(db, 'product', id)?.name ?? '';
  const partner = read(db, 'res.partner', rec.partner_id);
  const breakdown = documentTaxBreakdown(db, rec, lines);
  return [
    docCompany.name,
    ...addressLines(docCompany),
    '',
    `${models[model].label.replace(/s$/, '')} ${rec.name}`,
    ...(partner ? [`${partnerLabel(model, rec)}: ${partner.name}`, ...addressLines(partner).map((line) => `  ${line}`)] : []),
    ...documentDetails(rec).map(([label, value]) => `${label}: ${value}`),
    '',
    ...lines.map((l) => `- ${product(l.product_id)}  ×${l.qty}  ${money(db, rec, l.price_unit)}  ${money(db, rec, subtotal(l))}`),
    '',
    ...breakdown.map((row) => `${row.label}: base ${money(db, rec, row.base)}, tax ${money(db, rec, row.amount)}`),
    `Total: ${money(db, rec, rec.amount_total)}`,
    rec.amount_residual ? `Amount due: ${money(db, rec, rec.amount_residual)}` : '',
  ].filter((l, i, all) => l !== '' || all[i - 1] !== '').join('\n');
}

/** HTML rendering of the same content, sent as the text/html alternative. */
export function documentHtml(db, model, rec, company = null) {
  const docCompany = emailCompany(db, rec, company);
  const lines = documentLines(rec);
  const product = (id) => read(db, 'product', id)?.name ?? '';
  const partner = read(db, 'res.partner', rec.partner_id);
  const breakdown = documentTaxBreakdown(db, rec, lines);
  const details = documentDetails(rec);
  const address = (record) => addressLines(record).map((line) => `<div>${escapeHtml(line)}</div>`).join('');
  const totals = ['amount_untaxed', 'amount_tax', 'amount_total']
    .filter((field) => rec[field] != null)
    .map((field) => [models[model].fields[field]?.label ?? field, rec[field]]);
  if (rec.amount_residual) totals.push(['Amount due', rec.amount_residual]);
  return `<!doctype html>
<html><body style="font-family:Arial,sans-serif;color:#111">
<header>
<h1 style="margin:0">${escapeHtml(docCompany.name)}</h1>
${address(docCompany)}
</header>
${partner ? `<section><h2 style="margin-bottom:0">${escapeHtml(partner.name)}</h2>${address(partner)}</section>` : ''}
<p><strong>${escapeHtml(models[model].label.replace(/s$/, ''))} ${escapeHtml(rec.name)}</strong></p>
${details.length ? `<dl>${details.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>` : ''}
<table style="width:100%;border-collapse:collapse" border="1" cellpadding="6">
<thead><tr><th align="left">${escapeHtml('Product')}</th><th align="right">${escapeHtml('Quantity')}</th><th align="right">${escapeHtml('Unit Price')}</th><th align="right">${escapeHtml('Amount')}</th></tr></thead>
<tbody>${lines.map((l) => `<tr><td>${escapeHtml(product(l.product_id))}</td><td align="right">${escapeHtml(l.qty)}</td><td align="right">${escapeHtml(money(db, rec, l.price_unit))}</td><td align="right">${escapeHtml(money(db, rec, subtotal(l)))}</td></tr>`).join('')}</tbody>
</table>
${breakdown.length ? `<table style="width:100%;border-collapse:collapse" border="1" cellpadding="6">
<thead><tr><th align="left">${escapeHtml('Tax')}</th><th align="right">${escapeHtml('Base')}</th><th align="right">${escapeHtml('Amount')}</th></tr></thead>
<tbody>${breakdown.map((row) => `<tr><td>${escapeHtml(row.label)}</td><td align="right">${escapeHtml(money(db, rec, row.base))}</td><td align="right">${escapeHtml(money(db, rec, row.amount))}</td></tr>`).join('')}</tbody>
</table>` : ''}
<table style="margin-left:auto;border-collapse:collapse" cellpadding="6">
<tbody>${totals.map(([label, value]) => `<tr><td>${escapeHtml(label)}</td><td align="right">${escapeHtml(money(db, rec, value))}</td></tr>`).join('')}</tbody>
</table>
</body></html>`;
}

/** The subject and both bodies for a document email, using the document's own company. */
export function documentEmail(db, model, rec, company = null) {
  const docCompany = emailCompany(db, rec, company);
  return {
    subject: `${docCompany.name} — ${rec.name}`,
    text: documentText(db, model, rec, docCompany),
    html: documentHtml(db, model, rec, docCompany),
  };
}

const DATA_URL_RE = /^data:([^;,]*)(?:;[^;,=]+=[^;,]*)*(;base64)?,(.*)$/s;
const safeAttachmentFilename = (name) => String(name || 'attachment').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 200) || 'attachment';
export const MAX_SEND_ATTACHMENTS_BYTES = 3 * 1024 * 1024;
const VALID_INVOICE_REPORTS = new Set(['invoices', 'invoices_without_payment', 'without_payment']);
const PDF_MAGIC = Buffer.from('%PDF', 'latin1');
const trustedSentDbs = new WeakSet();
const sentPdfContext = new WeakMap();
const documentSendLocks = new Map();

/** Number of documents with a send queued or running (test hook for the lock map's cleanup). */
export const documentSendLockCount = () => documentSendLocks.size;

/** Serialize concurrent sends for the same document so the first issuance wins and subsequent sends reuse it. */
export async function withDocumentSendLock(model, id, fn) {
  const numId = Number(id);
  if (!model || !Number.isSafeInteger(numId) || numId < 1) return fn();
  const key = `${model}:${numId}`;
  const prev = documentSendLocks.get(key) ?? Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => next, () => next);
  documentSendLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    // Compare with the exact stored tail: an earlier waiter must not delete a newer queue tail.
    if (documentSendLocks.get(key) === tail) documentSendLocks.delete(key);
  }
}

const preSmtpTransitionError = (err) => ({
  status: err?.status ?? (/No access|not allowed|read.?only/i.test(String(err?.message ?? '')) ? 403 : 400),
  body: { error: err?.message || 'Invalid transition' },
});

function decodeDataUrlAttachment(att, authorizedTemplate = null, blobs = null) {
  if (!att || typeof att !== 'object') return null;
  if (att.content != null) {
    return {
      filename: safeAttachmentFilename(att.filename || att.name),
      contentType: att.contentType || att.type || 'application/octet-stream',
      content: att.content,
    };
  }
  if (typeof att.data === 'string') {
    const match = DATA_URL_RE.exec(att.data);
    if (!match) return null;
    let bytes;
    try {
      bytes = match[2] ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8');
    } catch {
      return null;
    }
    return {
      filename: safeAttachmentFilename(att.name || att.filename),
      contentType: att.type || match[1] || 'application/octet-stream',
      content: bytes,
    };
  }
  if (typeof att.blob === 'string') {
    if (!/^[0-9a-f]{32}$/.test(att.blob) || !blobs) return null;
    const isTemplateBlob = (authorizedTemplate?.attachments ?? []).some((tplAtt) => tplAtt?.file?.blob === att.blob);
    if (!isTemplateBlob) {
      throw Object.assign(new Error('No access to attachment'), { status: 403 });
    }
    const stored = blobs.get(att.blob);
    if (!stored) return null;
    return {
      filename: safeAttachmentFilename(att.name || att.filename),
      contentType: att.type || stored.type || 'application/octet-stream',
      content: Buffer.from(stored.data),
    };
  }
  return null;
}

function storedInvoicePdfAttachment(rec, blobs = null) {
  const file = rec?.invoice_pdf_report_file;
  if (!file || typeof file !== 'object') return null;
  if (typeof file.blob !== 'string' || !BLOB_ID_RE.test(file.blob) || !blobs) return null;
  const stored = blobs.get(file.blob);
  if (!stored || stored.type !== 'application/pdf') return null;
  const content = Buffer.from(stored.data);
  if (content.length === 0 || !content.subarray(0, 4).equals(PDF_MAGIC)) return null;
  return {
    filename: safeInvoicePdfFilename(file.name || rec.name, rec.id),
    contentType: 'application/pdf',
    content,
  };
}

/**
 * @returns {Promise<{status: number, body: object, db?: object}>}
 */
export async function sendDocument(cfg, db, user, { model, id, send = null }, { blobs = null, writeOptions = null, readable = null, generatePdf = generateInvoicePdf, deliver = sendMail, portalUrl = () => null } = {}) {
  const effectiveReadable = readable ?? (user && !user.isAdmin && user.apps?.length ? modelsForApps(user.apps) : null);
  const effectiveCompanies = writeOptions?.companies ?? (user?.companies ? new Set(user.companies) : null);
  const effectiveWriteOpts = writeOptions ?? {
    author: user?.name ?? user?.author ?? 'User',
    isAdmin: Boolean(user?.isAdmin),
    ...(user?.login ? { login: user.login } : {}),
    ...(!user?.isAdmin && user?.apps?.length && user.allowed === undefined
      ? { allowed: writableModelsForApps(user.apps), readOnly: readOnlyForApps(user.apps) }
      : {}),
    ...(user?.allowed !== undefined ? { allowed: user.allowed } : {}),
    ...(user?.readOnly !== undefined ? { readOnly: user.readOnly } : {}),
    ...(effectiveCompanies ? { companies: effectiveCompanies } : {}),
    ...(effectiveReadable ? { readable: effectiveReadable } : {}),
    ...(user?.apps ? { apps: user.apps } : {}),
    uninstalled: uninstalledModels(db.settings?.uninstalled),
  };

  if (effectiveReadable && !effectiveReadable.has(model)) {
    return { status: 403, body: { error: `No access to ${model}` } };
  }
  if (!DOCUMENTS[model]) return { status: 400, body: { error: 'This document cannot be emailed' } };
  const rec = read(db, model, Number(id));
  if (!rec || !visibleTo(effectiveCompanies, model, rec, db)) return { status: 404, body: { error: 'Record not found' } };
  if (model === 'account.move' && rec.state !== 'posted') return { status: 400, body: { error: 'Only posted invoices can be emailed.' } };
  const company = documentCompany(db, rec);
  if (!company) return { status: 400, body: { error: 'Configure the document company before emailing.' } };

  if (model === 'stock.lot') return sendLotRecall(cfg, db, rec, send, { readable: effectiveReadable, companies: effectiveCompanies, writeOptions: effectiveWriteOpts, deliver });

  if (model === 'account.move' && send && typeof send === 'object') {
    const partnerIds = Array.isArray(send.mail_partner_ids)
      ? send.mail_partner_ids.map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      : (rec.partner_id ? [rec.partner_id] : []);
    if (!partnerIds.length) return { status: 400, body: { error: 'Select at least one recipient' } };
    const recipients = [];
    let primaryPartner = null;
    for (const pid of partnerIds) {
      const p = read(db, 'res.partner', pid);
      if (!primaryPartner) primaryPartner = p;
      const addr = String(p?.email ?? '').trim();
      if (!p || !visibleTo(effectiveCompanies, 'res.partner', p, db) || !addr) {
        return { status: 400, body: { error: 'The customer has no email address' } };
      }
      if (!isValidEmailAddress(addr)) return { status: 400, body: { error: 'Enter a valid email address' } };
      if (!recipients.includes(addr)) recipients.push(addr);
    }

    const canReadTemplates = !effectiveReadable || effectiveReadable.has('mail.template');
    const hasExplicitTemplate = send.template_id != null && send.template_id !== '';
    let tpl = null;
    if (hasExplicitTemplate) {
      if (!canReadTemplates) return { status: 403, body: { error: 'No access to mail.template' } };
      const candidate = read(db, 'mail.template', Number(send.template_id));
      if (
        !candidate
        || !visibleTo(effectiveCompanies, 'mail.template', candidate, db)
        || (candidate.model && candidate.model !== model)
        || (candidate.company_id && rec.company_id && Number(candidate.company_id) !== Number(rec.company_id))
      ) {
        return { status: 400, body: { error: 'Invalid mail template' } };
      }
      tpl = candidate;
    } else if (canReadTemplates) {
      const candidate = defaultInvoiceMailTemplate(db, rec);
      if (
        candidate
        && visibleTo(effectiveCompanies, 'mail.template', candidate, db)
        && (!candidate.company_id || !rec.company_id || Number(candidate.company_id) === Number(rec.company_id))
      ) {
        tpl = candidate;
      }
    }

    const langCode = send.lang || primaryPartner?.lang || 'en';
    const fallback = tpl ? renderInvoiceMailTemplate(db, tpl, rec, langCode) : null;
    const baseEmail = fallback?.subject || fallback?.body ? null : documentEmail(db, model, rec, company);
    const subject = typeof send.subject === 'string' && send.subject.trim()
      ? send.subject
      : (fallback?.subject || baseEmail?.subject || `${company.name} — ${rec.name}`);
    const text = typeof send.body === 'string'
      ? send.body
      : (fallback?.body || baseEmail?.text || '');
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111"><p style="white-space:pre-line">${escapeHtml(text)}</p></body></html>`;

    const rawAttachments = Array.isArray(send.attachments) ? send.attachments : [];
    if (rawAttachments.filter((att) => att?.kind === 'invoice_pdf').length > 1) {
      return { status: 400, body: { error: 'Only one generated invoice PDF attachment is allowed' } };
    }
    const smtpAttachments = [];
    let decodedAttachmentBytes = 0;
    let pendingGeneratedPdf = null;
    let generatedPdfContext = null;
    for (const att of rawAttachments) {
      if (att?.kind === 'invoice_pdf') {
        const existingStored = storedInvoicePdfAttachment(rec, blobs);
        let pdfBytes;
        let filename;
        if (existingStored) {
          pdfBytes = existingStored.content;
          filename = existingStored.filename;
        } else {
          const pdfReportId = att.pdf_report_id || send.pdf_report_id || effectiveInvoicePdfReportId(db, rec);
          if (!VALID_INVOICE_REPORTS.has(pdfReportId)) {
            return { status: 400, body: { error: 'Invalid invoice report' } };
          }
          try {
            pdfBytes = await generatePdf(db, rec, { pdfReportId, company, lang: langCode, blobs });
          } catch (err) {
            return { status: 400, body: { error: err.message } };
          }
          filename = safeInvoicePdfFilename(att.name || rec.name, rec.id);
          pendingGeneratedPdf = { name: filename, bytes: pdfBytes };
          generatedPdfContext = { pdfReportId, lang: langCode };
        }
        decodedAttachmentBytes += pdfBytes.length;
        if (decodedAttachmentBytes > MAX_SEND_ATTACHMENTS_BYTES) {
          return { status: 400, body: { error: 'Attachments exceed the 3 MB limit' } };
        }
        smtpAttachments.push({
          filename,
          contentType: 'application/pdf',
          content: pdfBytes,
        });
      } else {
        let decoded;
        try {
          decoded = decodeDataUrlAttachment(att, tpl, blobs);
        } catch (err) {
          return { status: err.status ?? 400, body: { error: err.message || 'Invalid attachment' } };
        }
        if (!decoded) {
          return { status: 400, body: { error: 'Invalid attachment' } };
        }
        decodedAttachmentBytes += Buffer.isBuffer(decoded.content)
          ? decoded.content.length
          : Buffer.byteLength(String(decoded.content ?? ''), 'utf8');
        if (decodedAttachmentBytes > MAX_SEND_ATTACHMENTS_BYTES) {
          return { status: 400, body: { error: 'Attachments exceed the 3 MB limit' } };
        }
        smtpAttachments.push(decoded);
      }
    }

    // The bytes are only staged here: they reach the blobs table in the transaction that commits the sent invoice.
    let generatedInvoicePdfFile = null;
    let pendingBlob = null;
    if (pendingGeneratedPdf && blobs) {
      pendingBlob = { id: randomBytes(16).toString('hex'), type: 'application/pdf', bytes: pendingGeneratedPdf.bytes };
      generatedInvoicePdfFile = {
        name: pendingGeneratedPdf.name,
        type: 'application/pdf',
        size: pendingGeneratedPdf.bytes.length,
        blob: pendingBlob.id,
      };
    }

    const attMeta = smtpAttachments.map((a) => ({
      name: a.filename,
      type: a.contentType,
      size: Buffer.isBuffer(a.content) ? a.content.length : Buffer.byteLength(String(a.content ?? ''), 'utf8'),
    }));
    const attNote = attMeta.length ? `\nAttachments: ${attMeta.map((a) => a.name).join(', ')}` : '';
    const noteBody = `Sent by email to ${recipients.join(', ')}${subject ? ` — ${subject}` : ''}${attNote}`;
    const pdfWriteCtx = generatedInvoicePdfFile ? { invoicePdfToken: invoicePdfRewriteToken } : undefined;
    let next = write(db, model, rec.id, {
      is_move_sent: true,
      ...(generatedInvoicePdfFile ? { invoice_pdf_report_file: generatedInvoicePdfFile } : {}),
    }, pdfWriteCtx);
    next = postNote(next, model, rec.id, noteBody, null, attMeta.length ? { attachments: attMeta } : null);
    let validated;
    try {
      validated = applyDiff(db, diffDb(db, next), generatedInvoicePdfFile ? { ...effectiveWriteOpts, invoicePdfToken: invoicePdfRewriteToken } : effectiveWriteOpts);
    } catch (err) {
      return preSmtpTransitionError(err);
    }
    if (generatedInvoicePdfFile) {
      trustedSentDbs.add(validated);
      if (generatedPdfContext) sentPdfContext.set(validated, generatedPdfContext);
    }

    await sendMail(cfg, {
      to: recipients,
      subject,
      text,
      html,
      ...(smtpAttachments.length ? { attachments: smtpAttachments } : {}),
    });
    return { status: 200, body: { ok: true }, db: validated, ...(pendingBlob ? { pendingBlob } : {}) };
  }

  if (model === 'audit.report' && send && typeof send === 'object') {
    const partnerIds = Array.isArray(send.mail_partner_ids)
      ? send.mail_partner_ids.map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      : [];
    if (!partnerIds.length) return { status: 400, body: { error: 'Select at least one recipient' } };
    const recipients = [];
    for (const pid of partnerIds) {
      const partner = read(db, 'res.partner', pid);
      const address = String(partner?.email ?? '').trim();
      if (!partner || !visibleTo(effectiveCompanies, 'res.partner', partner, db) || !address) {
        return { status: 400, body: { error: 'The customer has no email address' } };
      }
      if (!isValidEmailAddress(address)) return { status: 400, body: { error: 'Enter a valid email address' } };
      if (!recipients.includes(address)) recipients.push(address);
    }
    // The template must be one the sender may read, of this document's kind and company, like the invoice branch asks.
    const canReadTemplates = !effectiveReadable || effectiveReadable.has('mail.template');
    let template = null;
    if (send.template_id != null && send.template_id !== '') {
      if (!canReadTemplates) return { status: 403, body: { error: 'No access to mail.template' } };
      const candidate = read(db, 'mail.template', Number(send.template_id));
      if (
        !candidate
        || !visibleTo(effectiveCompanies, 'mail.template', candidate, db)
        || (candidate.model && candidate.model !== 'audit.report')
        || (candidate.company_id && (rec.company_id ?? company.id) && Number(candidate.company_id) !== Number(rec.company_id ?? company.id))
      ) {
        return { status: 400, body: { error: 'Invalid mail template' } };
      }
      template = candidate;
    }
    const langCode = send.lang === 'ar' ? 'ar' : 'en';
    const subject = typeof send.subject === 'string' && send.subject.trim()
      ? send.subject
      : `${company.name} - ${rec.title ?? ''}`;
    const text = typeof send.body === 'string' ? send.body : '';
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111"><p style="white-space:pre-line">${escapeHtml(text)}</p></body></html>`;

    const rawAttachments = Array.isArray(send.attachments) ? send.attachments : [];
    const smtpAttachments = [];
    let decodedAttachmentBytes = 0;
    for (const att of rawAttachments) {
      if (att?.kind === 'annual_report_pdf') {
        let pdfBytes;
        try {
          const table = buildReportTable(db, {
            report: 'annualReport',
            annualReportId: rec.id,
            companyId: rec.company_id ?? 1,
            lang: langCode,
          });
          pdfBytes = await renderReportPdf({
            title: table.title,
            subtitle: table.subtitle,
            filters: table.filters,
            columns: table.columns,
            rows: table.rows,
            company: table.company,
            lang: langCode,
          });
        } catch (err) {
          return { status: 400, body: { error: err.message } };
        }
        decodedAttachmentBytes += pdfBytes.length;
        if (decodedAttachmentBytes > MAX_SEND_ATTACHMENTS_BYTES) {
          return { status: 400, body: { error: 'Attachments exceed the 3 MB limit' } };
        }
        const rawBase = String(att.name || rec.title || 'annual-report').replace(/\.html?$/i, '');
        const filename = safeAttachmentFilename(rawBase.toLowerCase().endsWith('.pdf') ? rawBase : `${rawBase}.pdf`);
        smtpAttachments.push({ filename, contentType: 'application/pdf', content: pdfBytes });
      } else {
        let decoded;
        try {
          decoded = decodeDataUrlAttachment(att, template, blobs);
        } catch (err) {
          return { status: err.status ?? 400, body: { error: err.message || 'Invalid attachment' } };
        }
        if (!decoded) {
          return { status: 400, body: { error: 'Invalid attachment' } };
        }
        decodedAttachmentBytes += Buffer.isBuffer(decoded.content)
          ? decoded.content.length
          : Buffer.byteLength(String(decoded.content ?? ''), 'utf8');
        if (decodedAttachmentBytes > MAX_SEND_ATTACHMENTS_BYTES) {
          return { status: 400, body: { error: 'Attachments exceed the 3 MB limit' } };
        }
        smtpAttachments.push(decoded);
      }
    }

    const attMeta = smtpAttachments.map((a) => ({
      name: a.filename,
      type: a.contentType,
      size: Buffer.isBuffer(a.content) ? a.content.length : Buffer.byteLength(String(a.content ?? ''), 'utf8'),
    }));
    const attNote = attMeta.length ? `\nAttachments: ${attMeta.map((a) => a.name).join(', ')}` : '';
    const noteBody = `Sent by email to ${recipients.join(', ')}${subject ? ` — ${subject}` : ''}${attNote}`;
    const next = postNote(db, model, rec.id, noteBody, null, attMeta.length ? { attachments: attMeta } : null);
    let validated;
    try {
      validated = applyDiff(db, diffDb(db, next), effectiveWriteOpts);
    } catch (err) {
      return preSmtpTransitionError(err);
    }

    await sendMail(cfg, {
      to: recipients,
      subject,
      text,
      html,
      ...(smtpAttachments.length ? { attachments: smtpAttachments } : {}),
    });
    return { status: 200, body: { ok: true }, db: validated };
  }

  const partner = read(db, 'res.partner', rec.partner_id);
  if (!partner || !visibleTo(effectiveCompanies, 'res.partner', partner, db) || !partner.email) {
    return { status: 400, body: { error: 'The customer has no email address' } };
  }
  const nextState = DOCUMENTS[model][rec.state];
  let validated;
  try {
    // The state write can change the document (an RFQ's pending prices are repriced) or refuse it, so it runs first
    // and the mail is rendered from the stored result.
    let next = nextState ? write(db, model, rec.id, { state: nextState }) : db;
    if (model === 'account.move' && rec.state === 'posted') next = write(next, model, rec.id, { is_move_sent: true });
    next = postNote(next, model, rec.id, `Sent by email to ${partner.email}`);
    validated = applyDiff(db, diffDb(db, next), effectiveWriteOpts);
  } catch (err) {
    return preSmtpTransitionError(err);
  }
  const stored = read(validated, model, rec.id);
  const email = model === 'sale.order'
    ? await orderEmail(validated, stored, { url: portalUrl(stored) })
    : { to: partner.email, ...documentEmail(validated, model, stored, company) };
  await deliver(cfg, email);
  return { status: 200, body: { ok: true }, db: validated };
}

/**
 * Product recall of a lot (Odoo stock.move.line.action_send_recall_email): one email per chosen delivery, to its
 * contact, with the subject and body the user reviewed. Each delivery notes the email it got and the lot lists them;
 * when the mail server refuses some after others went out, the ones sent are still recorded and the rest reported.
 */
async function sendLotRecall(cfg, db, lot, send, { readable, companies, writeOptions, deliver }) {
  const canSee = (model, record) => (!readable || readable.has(model)) && visibleTo(companies, model, record, db);
  let mails;
  try {
    mails = recallMails(db, lot, send, { canSee });
  } catch (err) {
    return { status: 400, body: { error: err.message } };
  }
  const record = (sent, failed = []) => {
    let next = db;
    for (const mail of sent) next = postNote(next, 'stock.picking', mail.picking.id, `Product recall email sent to ${mail.to} for lot/serial number ${lot.name}`);
    if (sent.length) next = postNote(next, 'stock.lot', lot.id, `Product recall email sent to ${sent.map((mail) => `${mail.to} (${mail.picking.name})`).join(', ')}`);
    if (failed.length) next = postNote(next, 'stock.lot', lot.id, `Product recall email not sent to ${failed.map(({ mail, error }) => `${mail.to} (${mail.picking.name}): ${error.message}`).join('; ')}`);
    return applyDiff(db, diffDb(db, next), writeOptions);
  };
  // The notes are checked before anything goes out, so a sender who may not record them sends nothing.
  try {
    record(mails);
  } catch (err) {
    return preSmtpTransitionError(err);
  }
  const sent = [];
  const failed = [];
  for (const mail of mails) {
    const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111"><p style="white-space:pre-line">${escapeHtml(mail.body)}</p></body></html>`;
    try {
      await deliver(cfg, { to: mail.to, subject: mail.subject, text: mail.body, html, ...(mail.replyTo ? { replyTo: mail.replyTo } : {}) });
      sent.push(mail);
    } catch (error) {
      failed.push({ mail, error });
    }
  }
  if (!sent.length) throw failed[0].error;
  let validated;
  try {
    validated = record(sent, failed);
  } catch (err) {
    // Some emails are already out: the caller must not offer to send them again.
    throw Object.assign(new Error(err.message), { delivered: true });
  }
  const message = failed.length
    ? `Recall email sent for ${sent.length} of ${mails.length} deliveries. Not sent: ${failed.map(({ mail }) => mail.picking.name).join(', ')}`
    : null;
  return { status: 200, body: { ok: true, ...(message ? { message } : {}) }, db: validated };
}

/** Deliver one company-scoped customer statement using the accounting report calculation. */
export async function sendCustomerStatement(cfg, db, { partnerId, companyId, from, to, reviewMode }, deliver = sendMail) {
  // Input problems are the caller's, not the mail server's: answer 400 with the bare message so the client can translate it.
  const invalid = (error) => ({ status: 400, body: { error } });
  const company = Number(companyId);
  if (!Number.isSafeInteger(company) || !read(db, 'res.company', company)
    || !(db.settings?.allowed_company_ids ?? [db.settings?.current_company_id ?? 1]).includes(company)) {
    return invalid('Configure the document company before emailing.');
  }
  if ((from && !validDate(from)) || !validDate(to) || (from && from > to)) return invalid('Invalid statement period');
  const partner = read(db, 'res.partner', Number(partnerId));
  if (!partner) return invalid('Record not found');
  if (!partner.email?.trim()) return invalid('The customer has no email address');
  const statementDb = (db.settings?.current_company_id ?? 1) === company ? db : { ...db, settings: { ...db.settings, current_company_id: company } };
  const currency = findCompanyCurrencyRecord(statementDb, company);
  if (!currency) return invalid('Configure the document or company currency before emailing.');
  const docCompany = documentCompany(statementDb, { company_id: company });
  if (!docCompany) return invalid('Configure the document company before emailing.');
  const report = customerStatement(statementDb, partner.id, { from, to, company_id: company, reviewMode: reviewMode === 'all' ? 'all' : 'posted' });
  const amount = (value) => formatCurrency(value, currency);
  const rows = report.lines.map((line) => [line.date, line.move_name, line.ref ?? '', amount(line.debit), amount(line.credit), amount(line.balance)]);
  const headings = ['Date', 'Journal Entry', 'Reference', 'Debit', 'Credit', 'Balance'];
  const header = [docCompany.name, partner.name, 'Customer Statement', `${from || ''} – ${to}`];
  const opening = `Opening Balance: ${amount(report.opening)}`;
  const closing = `Closing Balance: ${amount(report.closing)}`;
  const text = [...header, opening, headings.join(' | '), ...rows.map((row) => row.join(' | ')), closing].join('\n');
  const html = `<h1>${escapeHtml(docCompany.name)}</h1><h2>${escapeHtml(partner.name)} – Customer Statement</h2><p>${escapeHtml(header[3])}</p><p>${escapeHtml(opening)}</p><table border="1"><thead><tr>${headings.map((value) => `<th>${escapeHtml(value)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((value) => `<td>${escapeHtml(value)}</td>`).join('')}</tr>`).join('')}</tbody></table><p>${escapeHtml(closing)}</p>`;
  await deliver(cfg, { to: partner.email.trim(), subject: `${docCompany.name} – Customer Statement`, text, html });
  return { status: 200, body: { ok: true } };
}

/** Render eligible overdue invoice attachments for a follow-up email. */
export function followUpAttachments(db, message) {
  if (!db || !message?.joinInvoices) return [];
  return (message.invoiceIds ?? [])
    .map((invId) => read(db, 'account.move', invId))
    .filter((inv) => inv && documentCompany(db, inv))
    .map((inv) => ({
      filename: `${String(inv.name || `invoice-${inv.id}`).replace(/[^A-Za-z0-9._-]+/g, '_')}.html`,
      contentType: 'text/html; charset=utf-8',
      content: documentHtml(db, 'account.move', inv),
    }));
}

/** Send a follow-up and persist its existing manual reminder transition after delivery. */
export async function sendFollowUp(cfg, db, user, { partnerId, companyId, at = today(), joinInvoices, pendingLetter = false }, deliver = sendMail, writeOptions = { author: user.name, isAdmin: user.isAdmin }) {
  if (!validDate(at)) throw new Error('Enter a valid As of Date');
  const partner = read(db, 'res.partner', Number(partnerId));
  if (!partner?.email?.trim()) throw new Error('A customer email address is required to send an email reminder');
  const company = Number(companyId);
  const letter = followUpLetter(db, partner.id, company, at);
  const hasPendingLetter = Boolean(pendingLetter) && levelChannels(letter.level).includes('letter');
  const next = logManualFollowUp(db, partner.id, at, {
    companyId: company,
    channel: 'email',
    ignoreNextActionDate: true,
    advanceLevel: !hasPendingLetter,
    pendingLetter: hasPendingLetter,
    sentContent: letter.message,
  });
  const amount = (n, currency) => `${formatCurrency(n, currency, '')} ${currency.name}`;
  const rows = letter.invoices.map((m) => [m.name, m.invoice_date ?? '', m.invoice_date_due ?? '', amount(m.amount_residual, m.followup_currency), m.overdue ? 'Overdue' : '']);
  const totals = (list) => list.map(({ amount: value, currency }) => amount(value, currency)).join(', ') || '0';
  const headers = ['Invoice', 'Invoice Date', 'Due Date', 'Residual', 'Overdue'];
  const base = followUpEmail(db, letter.reminder, letter.level, partner, { joinInvoices });
  const text = `${base.text}\n\n${headers.join(' | ')}\n${rows.map((row) => row.join(' | ')).join('\n')}\nTotal Due: ${totals(letter.due)}\nTotal Overdue: ${totals(letter.overdue)}`;
  const html = `<p style="white-space:pre-line">${escapeHtml(base.text)}</p><table border="1"><thead><tr>${headers.map((v) => `<th>${escapeHtml(v)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((v) => `<td>${escapeHtml(v)}</td>`).join('')}</tr>`).join('')}</tbody></table><p>Total Due: ${escapeHtml(totals(letter.due))}<br>Total Overdue: ${escapeHtml(totals(letter.overdue))}</p>`;
  const attachments = followUpAttachments(db, base);
  const validated = applyDiff(db, diffDb(db, next), writeOptions);
  await deliver(cfg, { ...base, text, html, ...(attachments.length ? { attachments } : {}) });
  return {
    status: 200,
    body: { ok: true },
    db: validated,
    reconcile: (current, snapshot, sent, opts) => reconcileFollowUp(current, snapshot, sent, opts, partner.id, company),
  };
}

/**
 * Reconcile follow-up bookkeeping into fresh db on concurrent send conflict.
 */
export function reconcileFollowUp(current, snapshot, sent, opts, partnerId, companyId) {
  const snapshotMsgs = snapshot.messages ?? [];
  const sentMsgs = sent.messages ?? [];
  const newMessages = sentMsgs.slice(snapshotMsgs.length);

  const snapshotActs = new Set((snapshot.records?.['mail.activity'] ?? []).map((a) => a.id));
  const newActivities = (sent.records?.['mail.activity'] ?? []).filter((a) => !snapshotActs.has(a.id));

  const freshPartner = read(current, 'res.partner', partnerId);
  const originalPartner = read(snapshot, 'res.partner', partnerId);
  const sentPartner = read(sent, 'res.partner', partnerId);
  const sentLine = sentPartner ? partnerFollowUp(sentPartner, companyId) : null;

  if (!freshPartner) {
    const notesOnly = { ...current, messages: [...(current.messages ?? []), ...newMessages] };
    const saved = applyDiff(current, diffDb(current, notesOnly), opts);
    return {
      db: saved,
      notice: 'The email was sent, but the contact was deleted meanwhile, so partner follow-up progression could not be recorded.',
    };
  }

  const originalLine = originalPartner ? partnerFollowUp(originalPartner, companyId) : null;
  const currentLine = partnerFollowUp(freshPartner, companyId);
  if (JSON.stringify(currentLine ?? null) !== JSON.stringify(originalLine ?? null)) {
    const notesOnly = { ...current, messages: [...(current.messages ?? []), ...newMessages] };
    return {
      db: applyDiff(current, diffDb(current, notesOnly), opts),
      notice: 'The email was sent, but the company follow-up changed meanwhile, so progression could not be recorded.',
    };
  }

  const currentActivities = current.records?.['mail.activity'] ?? [];
  const usedIds = new Set(currentActivities.map((activity) => activity.id));
  let nextActivityId = Math.max(current.seq?.['mail.activity'] ?? 0, ...usedIds, 0);
  const incomingActivities = newActivities.map((activity) => {
    let id = activity.id;
    if (usedIds.has(id)) {
      do { id = ++nextActivityId; } while (usedIds.has(id));
    }
    usedIds.add(id);
    return id === activity.id ? activity : { ...activity, id };
  });

  const existingLines = (freshPartner.followup_lines ?? []).filter((l) => l.company_id !== companyId);
  const updatedLines = sentLine ? [...existingLines, sentLine] : existingLines;
  const updatedPartner = {
    ...freshPartner,
    followup_lines: updatedLines,
  };

  const reconciled = {
    ...current,
    records: {
      ...current.records,
      'res.partner': (current.records?.['res.partner'] ?? []).map((p) => (p.id === partnerId ? updatedPartner : p)),
      ...(incomingActivities.length ? {
        'mail.activity': [...currentActivities, ...incomingActivities],
      } : {}),
    },
    messages: [...(current.messages ?? []), ...newMessages],
  };

  try {
    const diff = diffDb(current, reconciled);
    const saved = applyDiff(current, diff, opts);
    return { db: saved };
  } catch (err) {
    const notesOnly = { ...current, messages: [...(current.messages ?? []), ...newMessages] };
    const fallback = applyDiff(current, diffDb(current, notesOnly), opts);
    return {
      db: fallback,
      notice: `The email was sent, but concurrent edits prevented recording follow-up progression: ${err.message}`,
    };
  }
}

/**
 * Store the result of a delivered email. The message is already out, so a concurrent edit of the document must not
 * turn the send into a failure: on a conflict only the "sent" note is recorded and the newer state is kept.
 * A generated invoice PDF is archived only when the live invoice is still the version it was rendered from;
 * `keptBlob` is the staged PDF when the stored result references it (the caller writes it with that commit).
 * @returns {{db: object, notice?: string, keptBlob?: {id: string, type: string, bytes: Buffer}}}
 */
export function recordSent(current, snapshot, sent, opts, { document = null, reconcile = null, pendingBlob = null } = {}) {
  const applyOpts = trustedSentDbs.has(sent) ? { ...opts, invoicePdfToken: invoicePdfRewriteToken } : opts;
  const original = document?.model === 'account.move' ? read(snapshot, document.model, Number(document.id)) : null;
  const sentMove = original ? read(sent, 'account.move', original.id) : null;
  const issuingPdf = Boolean(pendingBlob) || (original != null && sentMove?.invoice_pdf_report_file?.blob !== original.invoice_pdf_report_file?.blob);
  const pdfAtt = Array.isArray(document?.send?.attachments) ? document.send.attachments.find((a) => a?.kind === 'invoice_pdf') : null;
  const pdfCtx = sentPdfContext.get(sent) ?? {
    pdfReportId: pdfAtt?.pdf_report_id || document?.send?.pdf_report_id || null,
    lang: document?.send?.lang || null,
  };
  const scopedCurrent = opts?.companies ? { ...current, records: restrictRecords(current, opts.companies).records } : current;
  const stale = issuingPdf && original != null && invoicePdfFingerprint(scopedCurrent, original.id, pdfCtx) !== invoicePdfFingerprint(snapshot, original.id, pdfCtx);
  const keep = (out) => {
    const ref = document?.model === 'account.move' ? read(out.db, document.model, Number(document.id))?.invoice_pdf_report_file : null;
    return pendingBlob && ref?.blob === pendingBlob.id ? { ...out, keptBlob: pendingBlob } : out;
  };
  const notesOnly = (notice) => {
    const only = { ...snapshot, messages: sent.messages };
    return { db: applyDiff(current, diffDb(snapshot, only), opts), notice };
  };
  if (stale) return notesOnly('The email was sent, but the invoice changed meanwhile, so its PDF was not stored.');
  const diff = diffDb(snapshot, sent);
  if (original?.state === 'posted') {
    const rows = (diff.upserts['account.move'] ??= []);
    if (!rows.some((row) => row.id === original.id)) rows.push(read(sent, 'account.move', original.id));
    const base = ((diff.bases['account.move'] ??= {})[original.id] ??= {});
    base.state = original.state;
    base.is_move_sent = original.is_move_sent ?? null;
    base.invoice_pdf_report_file = original.invoice_pdf_report_file ?? null;
  }
  try {
    return keep({ db: applyDiff(current, diff, applyOpts) });
  } catch (e) {
    if (!(e instanceof ConflictError)) throw e;
    if (typeof reconcile === 'function') {
      return keep(reconcile(current, snapshot, sent, applyOpts, e));
    }
    const notes = { ...snapshot, messages: sent.messages };
    return { db: applyDiff(current, diffDb(snapshot, notes), applyOpts), notice: 'The email was sent, but the document changed meanwhile, so its status was left as it is.' };
  }
}

/** Send a mailing now: one tracked email per recipient (see mailtrack.js); `store` commits through normal validation. */
export async function sendMailing(cfg, store, { id }, baseUrl) {
  const mailing = read(store.get(), 'mailing.mailing', Number(id));
  if (!mailing) return { status: 404, body: { error: 'Mailing not found' } };
  if (mailing.state === 'sent') return { status: 400, body: { error: 'Already sent' } };
  try {
    const out = await deliverMailing(cfg, store, mailing.id, baseUrl);
    return { status: 200, body: { ok: true, sent: out.sent, delivered: out.delivered } };
  } catch (e) {
    return { status: 400, body: { error: e.message } };
  }
}
