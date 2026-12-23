// Genuine Unicode/RTL-capable PDF 1.4 generator for account.move invoice/credit note reports.
import { read } from '../src/orm.js';
import { subtotal, today, validDate } from '../src/models/common.js';
import { addressLines, documentCompany, documentTaxBreakdown, effectiveInvoicePdfReportId } from '../src/models/company.js';
import { invoiceCompanyCurrencyTaxes, invoiceTotalInWords, preparePrintInvoiceLines, printableInvoiceSigner } from '../src/models/invoicePrint.js';
import { moveDocumentTitle } from '../src/models/accounting.js';
import { invoiceLotTable } from '../src/models/invoice-lots.js';
import { invoiceTaxTotals } from '../src/models/ledger.js';
import { invoiceQrPayload, invoiceQrSettingsForCompany, qrMatrix } from '../src/models/qr.js';
import { invoiceTaxLegalNotes, lineTaxDisplay } from '../src/models/taxes.js';
import { dueTermLinesError, installments, invoiceInstallments, invoiceTermNote, termScheduleError } from '../src/models/terms.js';
import { documentCurrency, formatCurrency } from '../src/money.js';
import { translate } from '../src/i18n.js';
import { CONTENT_W, MARGIN_BOTTOM, MARGIN_TOP, MARGIN_X, PAGE_H, PAGE_W, UNSUPPORTED_UNICODE_PDF_ERROR, createPdfBuilder } from './pdfKit.js';

export { UNSUPPORTED_UNICODE_PDF_ERROR };

/** Keep the signature image and its label inside the content area in either direction. */
export const invoiceSignaturePosition = (isRtl) => ({
  imageX: isRtl ? PAGE_W - MARGIN_X - 150 : MARGIN_X,
  textX: isRtl ? PAGE_W - MARGIN_X : MARGIN_X,
  align: isRtl ? 'right' : 'left',
});

const WITHOUT_PAYMENT_REPORTS = new Set(['without_payment', 'invoices_without_payment']);

const INVOICE_VERSION_FIELDS = [
  'name', 'state', 'move_type', 'company_id', 'journal_id', 'partner_id', 'currency_id', 'invoice_currency_rate',
  'invoice_date', 'invoice_date_due', 'delivery_date', 'invoice_payment_term_id', 'invoice_cash_rounding_id',
  'fiscal_position_id', 'qr_code_method', 'partner_bank_id', 'payment_reference', 'invoice_origin',
  'incoterm_id', 'incoterm_location', 'ref', 'narration', 'amount_untaxed', 'amount_tax', 'amount_total',
  'amount_paid', 'amount_residual', 'invoice_line_ids', 'line_ids',
];

/** Resolve the QR method and payload rendered on `move` for `pdfReportId` (or null when omitted/disabled). */
export function resolveInvoicePdfQr(db, move, { pdfReportId = null, company = null, currency = undefined } = {}) {
  const docCompany = company ?? documentCompany(db, move);
  const resolvedReportId = effectiveInvoicePdfReportId(db, move, pdfReportId);
  if (WITHOUT_PAYMENT_REPORTS.has(resolvedReportId)) {
    return { resolvedReportId, qrMethod: null, qrPayload: null, qrError: null };
  }
  const qrSettings = invoiceQrSettingsForCompany(db, docCompany, move);
  let resolvedCurrency = currency;
  if (resolvedCurrency === undefined) {
    try {
      resolvedCurrency = documentCurrency(db, move);
    } catch {
      resolvedCurrency = null;
    }
  }
  let qrPayload = null;
  let qrError = null;
  try {
    qrPayload = invoiceQrPayload(qrSettings, docCompany, move, resolvedCurrency?.name ?? null, db);
  } catch (err) {
    qrError = err?.message ?? 'QR error';
  }
  return { resolvedReportId, qrMethod: qrSettings.invoice_qr ?? null, qrPayload: qrPayload ?? null, qrError };
}

/**
 * Fingerprint of every invoice, company, partner, currency, tax, and payment-QR input that renders the PDF
 * for `pdfReportId`. Used to ensure an in-flight send never archives a PDF whose printed numbers or QR went stale.
 */
export function invoicePdfFingerprint(db, id, { pdfReportId = null, lang = null } = {}) {
  const rec = read(db, 'account.move', id);
  if (!rec) return null;
  const docCompany = documentCompany(db, rec);
  const partner = rec.partner_id ? read(db, 'res.partner', rec.partner_id) : null;
  const effectiveLang = lang ?? (partner?.lang === 'ar' ? 'ar' : 'en');
  let currency = null;
  let currencyError = null;
  try {
    currency = documentCurrency(db, rec);
  } catch (err) {
    currencyError = err?.message ?? 'currency error';
  }
  const qr = docCompany
    ? resolveInvoicePdfQr(db, rec, { pdfReportId, company: docCompany, currency })
    : { resolvedReportId: pdfReportId ?? null, qrMethod: null, qrPayload: null, qrError: null };
  const lines = (rec.invoice_line_ids ?? []).filter((line) => line.display_type !== 'cogs');
  let taxBreakdown;
  let companyTaxInfo = null;
  let taxTotals = null;
  try {
    taxBreakdown = documentTaxBreakdown(db, rec, lines);
    companyTaxInfo = docCompany ? invoiceCompanyCurrencyTaxes(db, rec, docCompany, taxBreakdown) : null;
    taxTotals = invoiceTaxTotals(db, rec);
  } catch {
    taxBreakdown = null;
  }
  const term = rec.invoice_payment_term_id ? read(db, 'account.payment.term', rec.invoice_payment_term_id) : null;
  const incotermName = rec.incoterm_id ? (read(db, 'account.incoterm', rec.incoterm_id)?.name ?? null) : null;
  return JSON.stringify({
    fields: INVOICE_VERSION_FIELDS.map((f) => rec[f] ?? null),
    effectiveLang,
    signer: printableInvoiceSigner(db, rec, docCompany),
    company: docCompany ? {
      id: docCompany.id,
      name: docCompany.name ?? null,
      street: docCompany.street ?? null,
      zip: docCompany.zip ?? null,
      city: docCompany.city ?? null,
      country: docCompany.country ?? null,
      vat: docCompany.vat ?? null,
      currency: docCompany.currency ?? null,
      display_invoice_amount_total_words: Boolean(docCompany.display_invoice_amount_total_words),
      display_invoice_tax_company_currency: Boolean(docCompany.display_invoice_tax_company_currency),
      tax_calculation_rounding_method: docCompany.tax_calculation_rounding_method ?? null,
    } : null,
    partner: partner ? {
      id: partner.id,
      name: partner.name ?? null,
      email: partner.email ?? null,
      work_email: partner.work_email ?? null,
      phone: partner.phone ?? null,
      work_phone: partner.work_phone ?? null,
      street: partner.street ?? null,
      zip: partner.zip ?? null,
      city: partner.city ?? null,
      country: partner.country ?? null,
      vat: partner.vat ?? null,
      lang: partner.lang ?? null,
    } : null,
    currency: currency ? {
      id: currency.id,
      name: currency.name ?? null,
      symbol: currency.symbol ?? null,
      decimal_places: currency.decimal_places ?? null,
      rounding: currency.rounding ?? null,
      position: currency.position ?? null,
    } : null,
    currencyError,
    incotermName,
    qr,
    lines: lines.map((l) => ({
      product: l.product_id ? (read(db, 'product', l.product_id)?.name ?? '') : '',
      tax: lineTaxDisplay(db, l),
    })),
    taxBreakdown,
    companyTaxInfo: companyTaxInfo ? {
      currency: companyTaxInfo.companyCurrency?.name ?? null,
      totalTaxCompany: companyTaxInfo.totalTaxCompany,
      breakdownCompany: companyTaxInfo.breakdownCompany,
    } : null,
    taxTotals,
    totalWords: docCompany ? invoiceTotalInWords(db, rec, docCompany, effectiveLang) : null,
    termNote: invoiceTermNote(db, rec),
    termDisplay: term?.display_on_invoice ? { note: term.note ?? null, line_ids: term.line_ids ?? null } : null,
    legalNotes: ['out_invoice', 'out_refund'].includes(rec.move_type) ? invoiceTaxLegalNotes(lines) : null,
    lots: invoiceLotTable(db, rec),
  });
}

function formatMoneyAmount(db, rec, currency, value) {
  const n = Number(value) || 0;
  if (currency) return formatCurrency(n, currency);
  const compCurrency = rec?.company_id ? read(db, 'res.company', rec.company_id)?.currency_id : null;
  const fallback = compCurrency ? read(db, 'res.currency', compCurrency) : null;
  if (fallback) return formatCurrency(n, fallback);
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function moveTitle(rec, tr = (s) => s, db = null) {
  const base = tr(moveDocumentTitle(rec, db));
  const showName = rec.name && rec.name !== '/' && !(rec.state === 'draft' && ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'].includes(rec.move_type));
  return showName ? `${base} ${rec.name}` : base;
}

/** Text wrapped to a column: whole words where they fit, a word wider than the column broken where it has to be. */
export function fitColumn(pdf, text, width, size) {
  const out = [];
  for (const line of pdf.wrapText(String(text ?? ''), width, size)) {
    if (pdf.measureText(line, size) <= width) { out.push(line); continue; }
    let chunk = '';
    for (const ch of line) {
      if (chunk && pdf.measureText(chunk + ch, size) > width) { out.push(chunk); chunk = ch; } else chunk += ch;
    }
    if (chunk) out.push(chunk);
  }
  return out.length ? out : [''];
}

const LOT_LINE_H = 12;

/**
 * The SN/LN table of a customer invoice (Odoo stock_account report_invoice): product, quantity and lot over half the
 * page. Each cell wraps within its column and a row is as tall as its tallest cell, starting on a new page (with the
 * header again) when it does not fit.
 */
export function drawInvoiceLotTable(pdf, rows, { isRtl = false, tr = (s) => s, color = [0.07, 0.09, 0.13] } = {}) {
  if (!rows?.length) return;
  const textAlign = isRtl ? 'right' : 'left';
  const numAlign = isRtl ? 'left' : 'right';
  const half = CONTENT_W / 2;
  const left = isRtl ? PAGE_W - MARGIN_X - half : MARGIN_X;
  const pad = 4;
  const gap = 8;
  // Columns from the reading start: product 45%, quantity 20%, lot 35% of the table.
  const productW = half * 0.45 - pad - gap / 2;
  const qtyW = half * 0.2 - gap;
  const lotW = half * 0.35 - pad - gap / 2;
  const productX = isRtl ? left + half - pad : left + pad;
  const qtyX = isRtl ? left + half * 0.35 + gap / 2 : left + half * 0.65 - gap / 2;
  const lotX = isRtl ? left + pad : left + half - pad;
  const drawHeader = () => {
    pdf.ensureSpace(24);
    pdf.fillRect(left, pdf.y - 4, half, 18, [0.94, 0.95, 0.97]);
    pdf.drawText(productX, pdf.y + 8, tr('Product'), { size: 8.5, bold: true, color, align: textAlign });
    pdf.drawText(qtyX, pdf.y + 8, tr('Quantity'), { size: 8.5, bold: true, color, align: numAlign });
    pdf.drawText(lotX, pdf.y + 8, tr('SN/LN'), { size: 8.5, bold: true, color, align: numAlign });
    pdf.drawLine(left, pdf.y + 15, left + half, pdf.y + 15, { width: 0.75, color: [0.12, 0.14, 0.19] });
    pdf.y += 28;
  };
  drawHeader();
  for (const row of rows) {
    const cells = [
      [productX, fitColumn(pdf, row.product_name, productW, 9), textAlign],
      [qtyX, fitColumn(pdf, `${row.quantity}${row.uom_name ? ` ${tr(row.uom_name)}` : ''}`, qtyW, 9), numAlign],
      [lotX, fitColumn(pdf, row.lot_name, lotW, 9), numAlign],
    ];
    const lines = Math.max(...cells.map(([, text]) => text.length));
    pdf.ensureSpace(lines * LOT_LINE_H + 4, drawHeader);
    for (const [x, text, align] of cells) text.forEach((line, i) => pdf.drawText(x, pdf.y + i * LOT_LINE_H, line, { size: 9, color, align }));
    pdf.y += lines * LOT_LINE_H + 4;
  }
  pdf.y += 8;
}

/** Generate a genuine Unicode/RTL-capable PDF binary for an `account.move` invoice/credit note and chosen `pdfReportId`. */
export async function generateInvoicePdf(db, move, { pdfReportId = null, company = null, lang = null, blobs = null } = {}) {
  const docCompany = company ?? documentCompany(db, move);
  if (!docCompany) throw new Error('Configure the document company before emailing.');
  const resolvedReportId = effectiveInvoicePdfReportId(db, move, pdfReportId);
  const partner = move.partner_id ? read(db, 'res.partner', move.partner_id) : null;
  const effectiveLang = lang ?? (partner?.lang === 'ar' ? 'ar' : 'en');
  const isRtl = effectiveLang === 'ar';
  const tr = (label, vars) => translate(label, effectiveLang, vars);
  const currency = documentCurrency(db, move);
  const money = (v) => formatMoneyAmount(db, move, currency, v);

  const pdf = createPdfBuilder(`${docCompany.name} · ${tr('Generated by Mizan')}`, isRtl, tr);
  const muted = [0.38, 0.42, 0.49];
  const dark = [0.07, 0.09, 0.13];

  // Header: Company (left in LTR, right in RTL) and Partner (right in LTR, left in RTL)
  const companyLines = [
    ...addressLines(docCompany, tr('Tax ID')),
    docCompany.currency ?? tr('Company currency is not configured'),
  ];
  const partnerLines = partner
    ? [
        ...[partner.email ?? partner.work_email, partner.phone ?? partner.work_phone].filter(Boolean),
        ...addressLines(partner, tr('Tax ID')),
      ]
    : [];

  const companyX = isRtl ? PAGE_W - MARGIN_X : MARGIN_X;
  const companyAlign = isRtl ? 'right' : 'left';
  let companyY = pdf.y + 12;
  pdf.drawText(companyX, companyY, docCompany.name, { size: 13, bold: true, color: dark, align: companyAlign });
  companyY += 16;
  for (const line of companyLines) {
    for (const wrapped of pdf.wrapText(line, 240, 9)) {
      pdf.drawText(companyX, companyY, wrapped, { size: 9, color: muted, align: companyAlign });
      companyY += 12;
    }
  }

  let partnerY = pdf.y + 11;
  if (partner) {
    const partnerX = isRtl ? MARGIN_X + 240 : MARGIN_X + 275;
    const partnerAlign = isRtl ? 'right' : 'left';
    pdf.drawText(partnerX, partnerY, partner.name, { size: 11, bold: true, color: dark, align: partnerAlign });
    partnerY += 14;
    for (const line of partnerLines) {
      for (const wrapped of pdf.wrapText(line, 240, 9)) {
        pdf.drawText(partnerX, partnerY, wrapped, { size: 9, color: dark, align: partnerAlign });
        partnerY += 12;
      }
    }
  }

  pdf.y = Math.max(companyY, partnerY) + 6;
  pdf.drawLine(MARGIN_X, pdf.y, PAGE_W - MARGIN_X, pdf.y, { width: 0.75 });
  pdf.y += 24;

  // Document Title
  const titleX = isRtl ? PAGE_W - MARGIN_X : MARGIN_X;
  const textAlign = isRtl ? 'right' : 'left';
  pdf.drawText(titleX, pdf.y, moveTitle(move, tr, db), { size: 16, bold: true, color: dark, align: textAlign });
  pdf.y += 22;

  // Header info fields (matching PrintDoc LAYOUTS['account.move'].info)
  const infoPairs = [
    [tr('Invoice Date'), move.invoice_date],
    [tr('Due Date'), move.invoice_date_due],
    ['out_invoice', 'out_refund'].includes(move.move_type) ? [tr('Delivery Date'), move.delivery_date] : null,
    [tr('Reference'), move.ref],
    [tr('Source Document'), move.invoice_origin],
    [tr('Payment Reference'), move.payment_reference],
    [tr('Incoterm'), move.incoterm_id ? read(db, 'account.incoterm', move.incoterm_id)?.name : null],
    [tr('Incoterm Location'), move.incoterm_location],
  ].filter((pair) => pair && pair[1]);

  if (infoPairs.length) {
    const colW = CONTENT_W / 2;
    for (let i = 0; i < infoPairs.length; i += 2) {
      pdf.ensureSpace(26);
      const rowY = pdf.y;
      for (let j = 0; j < 2 && i + j < infoPairs.length; j++) {
        const [label, value] = infoPairs[i + j];
        const x = isRtl ? PAGE_W - MARGIN_X - j * colW : MARGIN_X + j * colW;
        pdf.drawText(x, rowY, label, { size: 8, bold: true, color: muted, align: textAlign });
        pdf.drawText(x, rowY + 11, String(value), { size: 9.5, color: dark, align: textAlign });
      }
      pdf.y += 28;
    }
    pdf.y += 4;
  }

  // Invoice Lines Table
  const lines = (move.invoice_line_ids ?? []).filter((line) => line.display_type !== 'cogs');
  const hasDiscount = lines.some((l) => Number(l.discount) > 0);
  const numAlign = isRtl ? 'left' : 'right';
  const cols = isRtl
    ? hasDiscount
      ? [
          { key: 'desc', label: tr('Description'), x: PAGE_W - MARGIN_X - 4, w: 185, align: 'right' },
          { key: 'qty', label: tr('Quantity'), x: MARGIN_X + 270, w: 44, align: 'left' },
          { key: 'price', label: tr('Unit Price'), x: MARGIN_X + 198, w: 60, align: 'left' },
          { key: 'disc', label: tr('Disc %'), x: MARGIN_X + 150, w: 36, align: 'left' },
          { key: 'tax', label: tr('Taxes'), x: MARGIN_X + 132, w: 60, align: 'right' },
          { key: 'amt', label: tr('Amount'), x: MARGIN_X + 4, w: 60, align: 'left' },
        ]
      : [
          { key: 'desc', label: tr('Description'), x: PAGE_W - MARGIN_X - 4, w: 215, align: 'right' },
          { key: 'qty', label: tr('Quantity'), x: MARGIN_X + 240, w: 44, align: 'left' },
          { key: 'price', label: tr('Unit Price'), x: MARGIN_X + 160, w: 64, align: 'left' },
          { key: 'tax', label: tr('Taxes'), x: MARGIN_X + 136, w: 62, align: 'right' },
          { key: 'amt', label: tr('Amount'), x: MARGIN_X + 4, w: 62, align: 'left' },
        ]
    : hasDiscount
      ? [
          { key: 'desc', label: tr('Description'), x: MARGIN_X + 4, w: 190, align: 'left' },
          { key: 'qty', label: tr('Quantity'), x: MARGIN_X + 245, w: 45, align: 'right' },
          { key: 'price', label: tr('Unit Price'), x: MARGIN_X + 320, w: 70, align: 'right' },
          { key: 'disc', label: tr('Disc %'), x: MARGIN_X + 362, w: 36, align: 'right' },
          { key: 'tax', label: tr('Taxes'), x: MARGIN_X + 370, w: 65, align: 'left' },
          { key: 'amt', label: tr('Amount'), x: PAGE_W - MARGIN_X - 4, w: 70, align: 'right' },
        ]
      : [
          { key: 'desc', label: tr('Description'), x: MARGIN_X + 4, w: 225, align: 'left' },
          { key: 'qty', label: tr('Quantity'), x: MARGIN_X + 285, w: 50, align: 'right' },
          { key: 'price', label: tr('Unit Price'), x: MARGIN_X + 365, w: 75, align: 'right' },
          { key: 'tax', label: tr('Taxes'), x: MARGIN_X + 375, w: 65, align: 'left' },
          { key: 'amt', label: tr('Amount'), x: PAGE_W - MARGIN_X - 4, w: 68, align: 'right' },
        ];

  const drawLinesHeader = () => {
    pdf.ensureSpace(24);
    pdf.fillRect(MARGIN_X, pdf.y - 4, CONTENT_W, 18, [0.94, 0.95, 0.97]);
    for (const col of cols) {
      pdf.drawText(col.x, pdf.y + 8, col.label, { size: 8.5, bold: true, color: dark, align: col.align });
    }
    pdf.drawLine(MARGIN_X, pdf.y + 15, PAGE_W - MARGIN_X, pdf.y + 15, { width: 1, color: [0.12, 0.14, 0.19] });
    pdf.y += 28;
  };

  drawLinesHeader();
  const ROW_LINE_H = 12;
  const ROW_PAD_BOTTOM = 6;
  const finishLineRow = () => {
    // Draw separator 6pt below the row's last baseline; next row starts 12pt below the line.
    pdf.drawLine(MARGIN_X, pdf.y - ROW_LINE_H + 6, PAGE_W - MARGIN_X, pdf.y - ROW_LINE_H + 6, { width: 0.4, color: [0.89, 0.91, 0.94] });
    pdf.y += ROW_PAD_BOTTOM;
  };
  const singlePageLinesCap = PAGE_H - MARGIN_BOTTOM - (MARGIN_TOP + 34);
  const fullRowX = isRtl ? PAGE_W - MARGIN_X - 4 : MARGIN_X + 4;
  const preparedLines = preparePrintInvoiceLines(lines, { db, move });
  for (const item of preparedLines) {
    if (!item.visible) continue;
    const l = item.line;
    if (item.isSection || item.isSubsection || item.isNote) {
      const isHeading = item.isSection || item.isSubsection;
      const textWidth = item.showSubtotal ? CONTENT_W - 8 - 80 : CONTENT_W - 8;
      const wrapped = pdf.wrapText(l.name ?? '', textWidth, 9, isHeading);
      const rowH = Math.max(wrapped.length, 1) * ROW_LINE_H + ROW_PAD_BOTTOM;
      pdf.ensureSpace(rowH <= singlePageLinesCap ? rowH : ROW_LINE_H + ROW_PAD_BOTTOM, drawLinesHeader);
      const lineCount = Math.max(wrapped.length, 1);
      for (let i = 0; i < lineCount; i++) {
        pdf.ensureSpace(ROW_LINE_H, drawLinesHeader);
        if (i === 0 && item.showSubtotal) {
          pdf.drawText(cols.at(-1).x, pdf.y, money(item.subtotalAmount), { size: 9, bold: true, color: dark, align: numAlign });
        }
        if (i < wrapped.length) {
          pdf.drawText(fullRowX, pdf.y, wrapped[i], {
            size: 9,
            bold: isHeading,
            color: isHeading ? dark : muted,
            align: textAlign,
          });
        }
        pdf.y += ROW_LINE_H;
      }
      finishLineRow();
      continue;
    }

    const prodName = l.product_id ? (read(db, 'product', l.product_id)?.name ?? '') : '';
    const descText = prodName && l.name && l.name !== prodName ? `${prodName} - ${l.name}` : (prodName || l.name || '');
    const descWrapped = pdf.wrapText(descText, cols[0].w, 9);
    const taxCol = cols.find((c) => c.key === 'tax');
    const taxWrapped = item.hidePrices ? [] : pdf.wrapText(lineTaxDisplay(db, l), taxCol.w, 8.5);
    const lineCount = Math.max(descWrapped.length, taxWrapped.length, 1);
    const rowH = lineCount * ROW_LINE_H + ROW_PAD_BOTTOM;
    pdf.ensureSpace(rowH <= singlePageLinesCap ? rowH : ROW_LINE_H + ROW_PAD_BOTTOM, drawLinesHeader);

    for (let i = 0; i < lineCount; i++) {
      pdf.ensureSpace(ROW_LINE_H, drawLinesHeader);
      if (i === 0) {
        pdf.drawText(cols[1].x, pdf.y, String(l.qty ?? 0), { size: 9, color: dark, align: numAlign });
        if (!item.hidePrices) {
          pdf.drawText(cols[2].x, pdf.y, money(l.price_unit ?? 0), { size: 9, color: dark, align: numAlign });
          if (hasDiscount) {
            pdf.drawText(cols[3].x, pdf.y, `${Number(l.discount) || 0}%`, { size: 9, color: dark, align: numAlign });
          }
          pdf.drawText(cols.at(-1).x, pdf.y, money(item.lineAmount ?? subtotal(l)), { size: 9, color: dark, align: numAlign });
        }
      }
      if (i < descWrapped.length) {
        pdf.drawText(cols[0].x, pdf.y, descWrapped[i], { size: 9, color: dark, align: textAlign });
      }
      if (i < taxWrapped.length) {
        pdf.drawText(taxCol.x, pdf.y, taxWrapped[i], { size: 8.5, color: muted, align: textAlign });
      }
      pdf.y += ROW_LINE_H;
    }
    finishLineRow();
  }

  pdf.y += 8;

  // Tax Breakdown Table
  const taxBreakdown = documentTaxBreakdown(db, move, lines);
  const companyTaxInfo = invoiceCompanyCurrencyTaxes(db, move, docCompany, taxBreakdown);
  if (taxBreakdown.length > 0) {
    const tbTaxX = isRtl ? PAGE_W - MARGIN_X - 4 : MARGIN_X + 4;
    const tbBaseX = companyTaxInfo
      ? (isRtl ? MARGIN_X + 220 : MARGIN_X + 275)
      : (isRtl ? MARGIN_X + 130 : MARGIN_X + 380);
    const tbAmtX = companyTaxInfo
      ? (isRtl ? MARGIN_X + 115 : MARGIN_X + 395)
      : (isRtl ? MARGIN_X + 4 : PAGE_W - MARGIN_X - 4);
    const tbCoAmtX = isRtl ? MARGIN_X + 4 : PAGE_W - MARGIN_X - 4;
    const drawTaxHeader = () => {
      pdf.ensureSpace(24);
      pdf.fillRect(MARGIN_X, pdf.y - 4, CONTENT_W, 18, [0.94, 0.95, 0.97]);
      pdf.drawText(tbTaxX, pdf.y + 8, tr('Tax'), { size: 8.5, bold: true, color: dark, align: textAlign });
      pdf.drawText(tbBaseX, pdf.y + 8, tr('Base'), { size: 8.5, bold: true, color: dark, align: numAlign });
      pdf.drawText(tbAmtX, pdf.y + 8, tr('Amount'), { size: 8.5, bold: true, color: dark, align: numAlign });
      if (companyTaxInfo) {
        pdf.drawText(tbCoAmtX, pdf.y + 8, `${tr('Amount')} (${companyTaxInfo.companyCurrency.name})`, { size: 8.5, bold: true, color: dark, align: numAlign });
      }
      pdf.drawLine(MARGIN_X, pdf.y + 15, PAGE_W - MARGIN_X, pdf.y + 15, { width: 0.75, color: [0.12, 0.14, 0.19] });
      pdf.y += 28;
    };
    drawTaxHeader();
    for (let idx = 0; idx < taxBreakdown.length; idx++) {
      const row = taxBreakdown[idx];
      pdf.ensureSpace(16, drawTaxHeader);
      pdf.drawText(tbTaxX, pdf.y, row.label || tr('Tax'), { size: 9, color: dark, align: textAlign });
      pdf.drawText(tbBaseX, pdf.y, money(row.base), { size: 9, color: dark, align: numAlign });
      pdf.drawText(tbAmtX, pdf.y, money(row.amount), { size: 9, color: dark, align: numAlign });
      if (companyTaxInfo) {
        const coAmt = companyTaxInfo.breakdownCompany[idx]?.companyAmount ?? 0;
        pdf.drawText(tbCoAmtX, pdf.y, formatMoneyAmount(db, move, companyTaxInfo.companyCurrency, coAmt), { size: 9, color: dark, align: numAlign });
      }
      pdf.y += 16;
    }
    pdf.y += 8;
  }

  // Totals (matching PrintDoc invoiceTaxTotals)
  const taxTotals = invoiceTaxTotals(db, move);
  const totalRows = [];
  if (taxTotals) {
    const hasTaxGroups = taxTotals.subtotals.some((s) => s.groups.length > 0);
    for (const sub of taxTotals.subtotals) {
      totalRows.push([tr(sub.name), money(sub.amount), false]);
      for (const g of sub.groups) {
        totalRows.push([g.tax_group_id ? g.name : tr(g.name), money(g.amount), false]);
      }
    }
    if (!hasTaxGroups && move.amount_tax != null) {
      totalRows.push([tr('Taxes'), money(move.amount_tax), false]);
    }
    if (taxTotals.rounding_amount !== 0) {
      totalRows.push([tr('Cash Rounding'), money(taxTotals.rounding_amount), false]);
    }
  } else if (move.amount_untaxed != null) {
    totalRows.push([tr('Untaxed Amount'), money(move.amount_untaxed), false]);
    if (move.amount_tax != null) totalRows.push([tr('Taxes'), money(move.amount_tax), false]);
  }
  if (move.amount_total != null) totalRows.push([tr('Total'), money(taxTotals?.total ?? move.amount_total), true]);
  if (move.state === 'posted' && move.amount_residual != null) {
    totalRows.push([tr('Amount Due'), money(move.amount_residual), false]);
  }
  if (companyTaxInfo && ((move.amount_tax ?? 0) !== 0 || taxBreakdown.length > 0)) {
    totalRows.push([`${tr('Taxes')} (${companyTaxInfo.companyCurrency.name})`, formatMoneyAmount(db, move, companyTaxInfo.companyCurrency, companyTaxInfo.totalTaxCompany), false]);
  }

  if (totalRows.length) {
    const labelX = isRtl ? MARGIN_X + 220 : PAGE_W - MARGIN_X - 220;
    const valX = isRtl ? MARGIN_X + 4 : PAGE_W - MARGIN_X - 4;
    const lineStart = isRtl ? MARGIN_X : labelX;
    const lineEnd = isRtl ? labelX : PAGE_W - MARGIN_X;
    pdf.ensureSpace(totalRows.length * 16 + 16);
    for (const [label, val, strong] of totalRows) {
      if (strong) {
        pdf.drawLine(lineStart, pdf.y - 10, lineEnd, pdf.y - 10, { width: 0.75, color: [0.12, 0.14, 0.19] });
        pdf.y += 4;
      }
      pdf.drawText(labelX, pdf.y, label, { size: strong ? 10.5 : 9.5, bold: strong, color: dark, align: textAlign });
      pdf.drawText(valX, pdf.y, val, { size: strong ? 10.5 : 9.5, bold: strong, color: dark, align: numAlign });
      pdf.y += strong ? 18 : 15;
    }
    pdf.y += 8;
  }

  // Lots & serial numbers delivered for this invoice (Odoo stock_account report_invoice, group_lot_on_invoice).
  drawInvoiceLotTable(pdf, invoiceLotTable(db, move), { isRtl, tr, color: dark });

  // Total Amount in Words
  const totalWords = invoiceTotalInWords(db, move, docCompany, effectiveLang);
  if (totalWords) {
    for (const line of pdf.wrapText(`${tr('Total amount in words')}: ${totalWords}`, CONTENT_W, 9, true)) {
      pdf.ensureSpace(14);
      pdf.drawText(titleX, pdf.y, line, { size: 9, bold: true, color: dark, align: textAlign });
      pdf.y += 13;
    }
    pdf.y += 4;
  }

  // Payment QR Code (omitted for without_payment / invoices_without_payment reports, matching PrintDoc.jsx)
  const { qrMethod, qrPayload } = resolveInvoicePdfQr(db, move, { pdfReportId: resolvedReportId, company: docCompany, currency });
  if (qrPayload) {
    const grid = qrMatrix(qrPayload);
    const qrSize = 90;
    const cell = qrSize / grid.length;
    pdf.ensureSpace(qrSize + 24);
    const qrTop = pdf.y;
    const qrLeft = isRtl ? PAGE_W - MARGIN_X - qrSize : MARGIN_X;
    pdf.fillRect(qrLeft - 4, qrTop - 4, qrSize + 8, qrSize + 8, [1, 1, 1]);
    for (let r = 0; r < grid.length; r++) {
      for (let c = 0; c < grid[r].length; c++) {
        if (grid[r][c]) {
          pdf.fillRect(qrLeft + c * cell, qrTop + r * cell, cell, cell, [0, 0, 0]);
        }
      }
    }
    const caption = tr(qrMethod === 'zatca' ? 'Scan to verify this invoice' : 'Scan to pay');
    const captionX = isRtl ? PAGE_W - MARGIN_X : qrLeft;
    pdf.drawText(captionX, qrTop + qrSize + 14, caption, { size: 8, color: muted, align: textAlign });
    pdf.y = qrTop + qrSize + 26;
  }

  // Payment Terms & Installments
  const term = move.invoice_payment_term_id ? read(db, 'account.payment.term', move.invoice_payment_term_id) : null;
  const termNote = invoiceTermNote(db, move);
  if (termNote) {
    for (const line of pdf.wrapText(termNote, CONTENT_W, 9)) {
      pdf.ensureSpace(14);
      pdf.drawText(titleX, pdf.y, line, { size: 9, color: dark, align: textAlign });
      pdf.y += 13;
    }
  }
  if (term?.display_on_invoice) {
    const baseDate = validDate(move.invoice_date) ? move.invoice_date : today();
    const canCompute = !termScheduleError(term, move.amount_total, currency, baseDate) && !dueTermLinesError(term);
    const sched = move.state === 'posted'
      ? (invoiceInstallments(db, move, term) ?? (canCompute ? installments(term, move.amount_total, baseDate, currency) : null))
      : move.state === 'draft' && canCompute
        ? installments(term, move.amount_total, baseDate, currency)
        : null;
    if (sched?.length) {
      const schedDateX = titleX;
      const schedAmtX = isRtl ? PAGE_W - MARGIN_X - 180 : MARGIN_X + 180;
      pdf.ensureSpace(20 + sched.length * 14);
      pdf.drawText(schedDateX, pdf.y, tr('Due Date'), { size: 8.5, bold: true, color: muted, align: textAlign });
      pdf.drawText(schedAmtX, pdf.y, tr('Amount'), { size: 8.5, bold: true, color: muted, align: numAlign });
      pdf.y += 14;
      for (const row of sched) {
        pdf.ensureSpace(14);
        pdf.drawText(schedDateX, pdf.y, String(row.date ?? ''), { size: 9, color: dark, align: textAlign });
        pdf.drawText(schedAmtX, pdf.y, money(row.amount), { size: 9, color: dark, align: numAlign });
        pdf.y += 14;
      }
      pdf.y += 6;
    }
  }

  // Narration and Tax Legal Notes
  if (move.narration) {
    for (const line of pdf.wrapText(move.narration, CONTENT_W, 9)) {
      pdf.ensureSpace(14);
      pdf.drawText(titleX, pdf.y, line, { size: 9, color: muted, align: textAlign });
      pdf.y += 13;
    }
  }
  if (['out_invoice', 'out_refund'].includes(move.move_type)) {
    for (const note of invoiceTaxLegalNotes(lines)) {
      for (const line of pdf.wrapText(note, CONTENT_W, 8.5)) {
        pdf.ensureSpace(13);
        pdf.drawText(titleX, pdf.y, line, { size: 8.5, color: muted, align: textAlign });
        pdf.y += 12;
      }
    }
  }

  const signer = printableInvoiceSigner(db, move, docCompany);
  if (signer?.sign_signature) {
    const file = signer.sign_signature;
    let bytes = null;
    try {
      if (file.blob && file.size <= 512 * 1024) bytes = blobs?.get(file.blob)?.data ?? null;
      else if (typeof file.data === 'string' && file.data.length <= 700000 && /^data:image\/(?:png|jpeg);base64,/i.test(file.data)) bytes = Buffer.from(file.data.split(',')[1], 'base64');
      if (bytes && !Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
    } catch { bytes = null; }
    const position = invoiceSignaturePosition(isRtl);
    const nameLines = pdf.wrapText(signer.name ?? '', 150, 9);
    pdf.ensureSpace(65 + nameLines.length * 14);
    if (bytes && pdf.drawImage(bytes, position.imageX, pdf.y, 150, 60)) pdf.y += 65;
    else console.warn('Invoice signature image could not be embedded');
    for (const line of nameLines) {
      pdf.ensureSpace(14);
      pdf.drawText(position.textX, pdf.y + 10, line, { size: 9, color: dark, align: position.align });
      pdf.y += 14;
    }
  }
  return pdf.finish();
}
