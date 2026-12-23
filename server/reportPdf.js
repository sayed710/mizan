// Generic financial-report PDF renderer: one table layout reused by every accounting report PDF.
import { translate } from '../src/i18n.js';
import { addressLines } from '../src/models/company.js';
import { CONTENT_W, MARGIN_X, PAGE_W, createPdfBuilder } from './pdfKit.js';

const DARK = [0.07, 0.09, 0.13];
const MUTED = [0.38, 0.42, 0.49];
const HEADER_BG = [0.94, 0.95, 0.97];
const SECTION_BG = [0.96, 0.97, 0.98];
const RULE = [0.12, 0.14, 0.19];

const ROW_H = 13;
/** From a row's top to its text baseline: the rule above the row and its band stay clear of the letters. */
const BASELINE = 8;
const ROW_GAP = 4;
const HEADER_H = 20;
const MIN_LABEL_W = 90;
const AMOUNT_W = 62;
const MIN_AMOUNT_W = 34;
const CELL_PAD_X = 8;

/** Fit one contiguous slice of value columns into `room` without shrinking any column below its floor. */
function fitColumnSlice(wanted, mins, room) {
  const desired = wanted.map((w, i) => Math.max(w, mins[i]));
  const desiredTotal = desired.reduce((sum, w) => sum + w, 0);
  if (desiredTotal <= room) return desired;
  const minTotal = mins.reduce((sum, w) => sum + w, 0);
  const slackAvailable = Math.max(0, room - minTotal);
  const slackDesired = desiredTotal - minTotal;
  if (slackDesired <= 0) return mins.map((m) => Math.min(room, m));
  return desired.map((w, i) => mins[i] + Math.floor(((w - mins[i]) * slackAvailable) / slackDesired));
}

/** Build drawing coordinates and alignments for one section's columns. */
function buildColumnSlots(columns, labelW, widths, isRtl) {
  return columns.map((col, index) => {
    if (index === 0) {
      return isRtl
        ? { x: PAGE_W - MARGIN_X - 4, align: 'right', width: labelW }
        : { x: MARGIN_X + 4, align: 'left', width: labelW };
    }
    const width = widths[index - 1] ?? AMOUNT_W;
    if (!isRtl) {
      const offset = widths.slice(0, index - 1).reduce((sum, value) => sum + value, 0);
      const left = MARGIN_X + labelW + offset;
      return { x: left + width - 4, align: 'right', width };
    }
    const offset = widths.slice(index).reduce((sum, value) => sum + value, 0);
    const left = MARGIN_X + offset;
    return { x: left + 4, align: 'left', width };
  });
}

/**
 * Split a table's columns into page-wide sections so every value column is rendered
 * with at least its minimum width and the label column repeated on each section.
 * @param {{label: string, width?: number, minWidth?: number}[]} columns
 * @param {{isRtl?: boolean, minWidths?: number[]}} options
 * @returns {{indices: number[], columns: object[], labelW: number, widths: number[], slots: {x: number, align: string, width: number}[]}[]}
 */
export function reportColumnSections(columns, { isRtl = false, minWidths = [] } = {}) {
  const allCols = columns ?? [];
  const labelCol = allCols[0] ?? { label: '' };
  const valueCols = allCols.slice(1);
  const room = CONTENT_W - MIN_LABEL_W;
  if (!valueCols.length) {
    const labelW = CONTENT_W;
    return [{
      indices: [],
      columns: [labelCol],
      labelW,
      widths: [],
      slots: buildColumnSlots([labelCol], labelW, [], isRtl),
    }];
  }
  const wanted = valueCols.map((col) => col.width ?? AMOUNT_W);
  const mins = valueCols.map((col, idx) => Math.min(room, Math.max(MIN_AMOUNT_W, col.minWidth ?? minWidths[idx] ?? MIN_AMOUNT_W)));
  const sections = [];
  let cursor = 0;
  while (cursor < valueCols.length) {
    let end = cursor + 1;
    let minSum = mins[cursor];
    while (end < valueCols.length && minSum + mins[end] <= room) {
      minSum += mins[end];
      end += 1;
    }
    const indices = [];
    for (let i = cursor; i < end; i += 1) indices.push(i + 1);
    const widths = fitColumnSlice(wanted.slice(cursor, end), mins.slice(cursor, end), room);
    const used = widths.reduce((sum, w) => sum + w, 0);
    const labelW = Math.max(MIN_LABEL_W, CONTENT_W - used);
    const sectionCols = [labelCol, ...valueCols.slice(cursor, end)];
    const slots = buildColumnSlots(sectionCols, labelW, widths, isRtl);
    sections.push({ indices, columns: sectionCols, labelW, widths, slots });
    cursor = end;
  }
  return sections;
}

/**
 * The column widths of one table: the label column keeps what the amount columns leave,
 * and amount columns too many or too wide for one page are split across sections rather than dropped.
 * @param {{label: string, width?: number, minWidth?: number}[]} columns
 * @param {{minWidths?: number[]}} options
 * @returns {{label: number, widths: number[], dropped: number, sections: {label: number, widths: number[], indices: number[]}[]}}
 */
export function reportColumnLayout(columns, options = {}) {
  const sections = reportColumnSections(columns, options);
  const first = sections[0];
  return {
    label: first.labelW,
    widths: first.widths,
    dropped: 0,
    sections: sections.map((s) => ({ label: s.labelW, widths: s.widths, indices: s.indices })),
  };
}

/**
 * How many value columns of the given width still fit the printable page next to a usable label column.
 * @param {number} width the width one value column asks for
 * @returns {number} the number of columns the page holds
 */
export function reportMaxValueColumns(width = MIN_AMOUNT_W * 2) {
  return Math.max(1, Math.floor((CONTENT_W - MIN_LABEL_W) / Math.max(MIN_AMOUNT_W, width)));
}

/**
 * The drawing slot of every column in the first section, plus all paginated column sections.
 * RTL mirrors the order: the first amount column is the rightmost one.
 * @param {{label: string, width?: number, minWidth?: number}[]} columns
 * @param {{isRtl?: boolean, minWidths?: number[]}} options
 * @returns {{slots: {x: number, align: string, width: number}[], labelW: number, widths: number[], kept: object[], sections: object[]}}
 */
export function reportColumnSlots(columns, { isRtl = false, minWidths = [] } = {}) {
  const sections = reportColumnSections(columns, { isRtl, minWidths });
  const first = sections[0];
  return {
    slots: first.slots,
    labelW: first.labelW,
    widths: first.widths,
    kept: first.columns,
    sections,
  };
}

/** Measure minimum widths for value columns so formatted amounts fit without overflowing neighboring columns. */
function measureValueColumnWidths(columns, rows, tr, pdf) {
  return (columns ?? []).slice(1).map((col, offset) => {
    if (col.minWidth != null) return col.minWidth;
    let maxW = MIN_AMOUNT_W;
    if (!col.text) {
      const colIndex = offset + 1;
      const headerCap = Math.min(AMOUNT_W, col.width ?? AMOUNT_W);
      const headerText = tr(col.label ?? '');
      for (const word of String(headerText).split(/\s+/).filter(Boolean)) {
        maxW = Math.max(maxW, Math.min(headerCap, Math.ceil(pdf.measureText(word, 8.5, true)) + CELL_PAD_X));
      }
      for (const row of rows ?? []) {
        const value = row?.cells?.[colIndex];
        if (value == null || value === '') continue;
        const kind = row.kind ?? 'detail';
        const bold = kind === 'section' || kind === 'total';
        maxW = Math.max(maxW, Math.ceil(pdf.measureText(String(value), 9, bold)) + CELL_PAD_X);
      }
    }
    return maxW;
  });
}

/**
 * Render a report table to PDF.
 * @param {{ title: string, subtitle?: string, filters?: string[], columns: {label: string, align?: string, width?: number}[],
 *           rows: {kind?: string, cells: string[]}[], company?: object, lang?: string, footerLeft?: string }} spec
 * @returns {Promise<Buffer>} the PDF bytes
 */
export async function renderReportPdf(spec, builderFactory = createPdfBuilder) {
  const {
    title = '',
    subtitle = '',
    filters = [],
    columns = [],
    rows = [],
    split = null,
    company = null,
    lang = 'en',
    footerLeft = null,
  } = spec ?? {};
  const isRtl = lang === 'ar';
  const tr = (label, vars) => translate(label, lang, vars);

  const pdf = builderFactory(
    footerLeft ?? `${company?.name ?? ''} · ${tr('Generated by Mizan')}`,
    isRtl,
    tr,
    // A report must still print when a name carries a character the font set lacks.
    { unsupportedFallback: '?' },
  );
  const minWidths = measureValueColumnWidths(columns, rows, tr, pdf);
  const sections = reportColumnSections(columns, { isRtl, minWidths });

  // ---- Header: company identity, report title, period and filters ----
  const textAlign = isRtl ? 'right' : 'left';
  const headerX = isRtl ? PAGE_W - MARGIN_X : MARGIN_X;
  let y = pdf.y + 12;
  if (company) {
    pdf.drawText(headerX, y, company.name, { size: 13, bold: true, color: DARK, align: textAlign });
    y += 16;
    const companyLines = [...addressLines(company, tr('Tax ID')), company.currency ?? ''].filter(Boolean);
    for (const line of companyLines) {
      for (const wrapped of pdf.wrapText(line, 240, 9)) {
        pdf.drawText(headerX, y, wrapped, { size: 9, color: MUTED, align: textAlign });
        y += 12;
      }
    }
    y += 4;
    pdf.drawLine(MARGIN_X, y, PAGE_W - MARGIN_X, y, { width: 0.75 });
    y += 22;
  }

  pdf.drawText(headerX, y, tr(title), { size: 16, bold: true, color: DARK, align: textAlign });
  y += 20;
  if (subtitle) {
    for (const wrapped of pdf.wrapText(subtitle, CONTENT_W, 10)) {
      pdf.drawText(headerX, y, wrapped, { size: 10, color: MUTED, align: textAlign });
      y += 13;
    }
  }
  if (filters.length) {
    for (const wrapped of pdf.wrapText(filters.filter(Boolean).join(' · '), CONTENT_W, 9)) {
      pdf.drawText(headerX, y, wrapped, { size: 9, color: MUTED, align: textAlign });
      y += 12;
    }
  }
  pdf.y = y + 6;

  // ---- Two-column split layout (e.g. balance sheet Assets | Liabilities) ----
  const gutter = 12;
  const halfW = (CONTENT_W - gutter) / 2;
  const splitMinLabelW = 75;
  const splitValCols = columns.slice(1);
  const splitRoom = halfW - splitMinLabelW;
  const splitWanted = splitValCols.map((col) => Math.min(col.width ?? AMOUNT_W, 92));
  const splitMins = splitValCols.map((col, idx) => Math.max(MIN_AMOUNT_W, col.minWidth ?? minWidths[idx] ?? MIN_AMOUNT_W));
  const splitFits = Boolean(split && (split.leftRows?.length || split.rightRows?.length))
    && (!splitValCols.length || splitMins.reduce((sum, w) => sum + w, 0) <= splitRoom);
  if (splitFits) {
    const leftBoxLeft = isRtl ? MARGIN_X + halfW + gutter : MARGIN_X;
    const rightBoxLeft = isRtl ? MARGIN_X : MARGIN_X + halfW + gutter;
    const valWidths = splitValCols.length ? fitColumnSlice(splitWanted, splitMins, splitRoom) : [];
    const usedValW = valWidths.reduce((sum, w) => sum + w, 0);
    const labelW = halfW - usedValW;
    const halfSlots = (boxLeft) => [
      isRtl
        ? { x: boxLeft + halfW - 4, align: 'right', width: labelW }
        : { x: boxLeft + 4, align: 'left', width: labelW },
      ...valWidths.map((w, idx) => {
        if (!isRtl) {
          const offset = valWidths.slice(0, idx).reduce((sum, v) => sum + v, 0);
          return { x: boxLeft + labelW + offset + w - 4, align: 'right', width: w };
        }
        const offset = valWidths.slice(idx + 1).reduce((sum, v) => sum + v, 0);
        return { x: boxLeft + offset + 4, align: 'left', width: w };
      }),
    ];
    const leftSlots = halfSlots(leftBoxLeft);
    const rightSlots = halfSlots(rightBoxLeft);
    const headerCellLines = (boxSlots) => columns.map((col, cIdx) => {
      const slot = boxSlots[cIdx];
      if (!slot) return [];
      return pdf.wrapText(tr(col.label ?? ''), Math.max(20, slot.width - CELL_PAD_X), 8, true);
    });
    const leftHeaderLines = headerCellLines(leftSlots);
    const rightHeaderLines = headerCellLines(rightSlots);
    const maxLines = Math.max(1, ...leftHeaderLines.map((l) => l.length), ...rightHeaderLines.map((l) => l.length));
    const bandH = Math.max(HEADER_H - 2, maxLines * 9 + 8);
    const drawSplitHeaders = () => {
      pdf.ensureSpace(bandH + ROW_H);
      for (const [boxLeft, boxSlots, headerLines] of [[leftBoxLeft, leftSlots, leftHeaderLines], [rightBoxLeft, rightSlots, rightHeaderLines]]) {
        pdf.fillRect(boxLeft, pdf.y - 4, halfW, bandH, HEADER_BG);
        columns.forEach((_, cIdx) => {
          const slot = boxSlots[cIdx];
          if (!slot) return;
          headerLines[cIdx].forEach((lineText, lIdx) => {
            pdf.drawText(slot.x, pdf.y + 4 + lIdx * 9, lineText, { size: 8, bold: true, color: DARK, align: slot.align });
          });
        });
        pdf.drawLine(boxLeft, pdf.y + bandH - 5, boxLeft + halfW, pdf.y + bandH - 5, { width: 1, color: RULE });
      }
      pdf.y += bandH + 2;
    };
    const prepareHalfRow = (row, boxSlots) => {
      if (!row) return null;
      const kind = row.kind ?? 'detail';
      const bold = kind === 'section' || kind === 'total';
      const indent = Math.min(20, row.indent ?? (kind === 'detail' ? 6 : 0));
      const labelSlot = boxSlots[0];
      const labelX = isRtl ? labelSlot.x - indent : labelSlot.x + indent;
      const labelLines = pdf.wrapText(String(row.cells?.[0] ?? ''), Math.max(20, labelW - indent - 4), 8.5, bold);
      const textWraps = columns.map((col, vIdx) => {
        if (vIdx === 0 || !col.text) return null;
        const value = row.cells?.[vIdx];
        if (value == null || value === '') return null;
        const text = String(value);
        const maxTextW = Math.max(14, boxSlots[vIdx].width - CELL_PAD_X);
        const measured = pdf.measureText(text, 8.5, bold);
        if (measured <= maxTextW) return { lines: [text], size: 8.5 };
        const fitted = (8.5 * maxTextW) / measured;
        if (fitted >= 6) return { lines: [text], size: fitted };
        return { lines: pdf.wrapText(text, maxTextW, 7.5, bold), size: 7.5 };
      });
      const lineCount = Math.max(1, labelLines.length, ...textWraps.map((w) => w?.lines.length ?? 0));
      return { row, kind, bold, labelSlot, labelX, labelLines, textWraps, lineCount };
    };
    const drawHalfRowLine = (info, boxLeft, boxSlots, rowY, lineIdx) => {
      if (!info) return;
      const { row, kind, bold, labelSlot, labelX, labelLines, textWraps } = info;
      if (kind === 'section') pdf.fillRect(boxLeft, rowY - 3, halfW, ROW_H + 3, SECTION_BG);
      if (kind === 'total' && lineIdx === 0) pdf.drawLine(boxLeft, rowY - 3, boxLeft + halfW, rowY - 3, { width: 0.75, color: RULE });
      if (lineIdx < labelLines.length) {
        pdf.drawText(labelX, rowY + BASELINE, labelLines[lineIdx], {
          size: 8.5,
          bold,
          color: bold ? DARK : (row.muted ? MUTED : DARK),
          align: labelSlot.align,
        });
      }
      for (let vIdx = 1; vIdx < boxSlots.length; vIdx += 1) {
        const wrapped = textWraps[vIdx];
        const slot = boxSlots[vIdx];
        if (wrapped) {
          if (lineIdx < wrapped.lines.length) {
            pdf.drawText(slot.x, rowY + BASELINE, wrapped.lines[lineIdx], { size: wrapped.size, bold, color: DARK, align: slot.align });
          }
          continue;
        }
        if (lineIdx !== 0) continue;
        const value = row.cells?.[vIdx];
        if (value == null || value === '') continue;
        const text = String(value);
        const maxTextW = Math.max(14, slot.width - CELL_PAD_X);
        const measured = pdf.measureText(text, 8.5, bold);
        const size = measured > maxTextW && measured > 0 ? Math.max(5.5, (8.5 * maxTextW) / measured) : 8.5;
        pdf.drawText(slot.x, rowY + BASELINE, text, { size, bold, color: DARK, align: slot.align });
      }
    };
    drawSplitHeaders();
    const leftRows = split.leftRows ?? [];
    const rightRows = split.rightRows ?? [];
    const count = Math.max(leftRows.length, rightRows.length);
    for (let i = 0; i < count; i += 1) {
      const leftInfo = prepareHalfRow(leftRows[i], leftSlots);
      const rightInfo = prepareHalfRow(rightRows[i], rightSlots);
      const pairLines = Math.max(1, leftInfo?.lineCount ?? 0, rightInfo?.lineCount ?? 0);
      for (let lineIdx = 0; lineIdx < pairLines; lineIdx += 1) {
        pdf.ensureSpace(ROW_H, drawSplitHeaders);
        const rowY = pdf.y;
        drawHalfRowLine(leftInfo, leftBoxLeft, leftSlots, rowY, lineIdx);
        drawHalfRowLine(rightInfo, rightBoxLeft, rightSlots, rowY, lineIdx);
        pdf.y = rowY + ROW_H;
      }
      pdf.y += ROW_GAP;
    }
    return pdf.finish();
  }

  // ---- Table ----

  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex += 1) {
    if (sectionIndex > 0) pdf.newPage();
    const { slots, labelW, columns: sectionColumns, indices } = sections[sectionIndex];

    // Compute wrapping once: page breaks reuse the same column widths and labels.
    const headerCells = sectionColumns.map((col, index) => ({
      slot: slots[index],
      lines: pdf.wrapText(tr(col.label ?? ''), Math.max(24, slots[index].width - CELL_PAD_X), 8.5, true).slice(0, 3),
    }));
    const bandH = Math.max(HEADER_H - 2, Math.max(...headerCells.map((cell) => cell.lines.length)) * 9 + 8);
    const drawTableHeader = () => {
      pdf.ensureSpace(bandH + ROW_H);
      pdf.fillRect(MARGIN_X, pdf.y - 4, CONTENT_W, bandH, HEADER_BG);
      for (const cell of headerCells) {
        cell.lines.forEach((line, index) => {
          pdf.drawText(cell.slot.x, pdf.y + 5 + index * 9, line, { size: 8.5, bold: true, color: DARK, align: cell.slot.align });
        });
      }
      pdf.drawLine(MARGIN_X, pdf.y + bandH - 5, PAGE_W - MARGIN_X, pdf.y + bandH - 5, { width: 1, color: RULE });
      pdf.y += bandH + 4;
    };

    drawTableHeader();

    for (const row of rows ?? []) {
      const kind = row.kind ?? 'detail';
      const bold = kind === 'section' || kind === 'total';
      const cells = row.cells ?? [];
      const labelText = String(cells[0] ?? '');
      const indent = row.indent ?? (kind === 'detail' ? 8 : 0);
      const labelWidth = Math.max(20, labelW - indent - 6);
      const labelLines = pdf.wrapText(labelText, labelWidth, 9, kind !== 'detail');
      const labelSlot = slots[0];
      const labelX = isRtl ? labelSlot.x - indent : labelSlot.x + indent;
      const textWraps = sectionColumns.map((col, sIdx) => {
        if (sIdx === 0 || !col.text) return null;
        const value = cells[indices[sIdx - 1]];
        if (value == null || value === '') return null;
        const text = String(value);
        const maxTextW = Math.max(16, slots[sIdx].width - CELL_PAD_X);
        const measured = pdf.measureText(text, 9, bold);
        if (measured <= maxTextW) return { lines: [text], size: 9 };
        const fittedSize = (9 * maxTextW) / measured;
        if (fittedSize >= 6) return { lines: [text], size: fittedSize };
        return { lines: pdf.wrapText(text, maxTextW, 8, bold), size: 8 };
      });
      const lineCount = Math.max(1, labelLines.length, ...textWraps.map((w) => w?.lines.length ?? 0));
      // A long note is drawn line by line: a line that does not fit starts a new page with the table header.
      for (let line = 0; line < lineCount; line += 1) {
        pdf.ensureSpace(ROW_H, drawTableHeader);
        const rowY = pdf.y;
        if (kind === 'section') pdf.fillRect(MARGIN_X, rowY - 3, CONTENT_W, ROW_H + 3, SECTION_BG);
        if (kind === 'total' && line === 0) pdf.drawLine(MARGIN_X, rowY - 3, PAGE_W - MARGIN_X, rowY - 3, { width: 0.75, color: RULE });
        if (line < labelLines.length) {
          pdf.drawText(labelX, rowY + BASELINE, labelLines[line] ?? '', {
            size: 9,
            bold,
            color: bold ? DARK : (row.muted ? MUTED : DARK),
            align: labelSlot.align,
          });
        }
        for (let sIndex = 0; sIndex < indices.length; sIndex += 1) {
          const wrapped = textWraps[sIndex + 1];
          const slot = slots[sIndex + 1];
          if (wrapped) {
            if (line < wrapped.lines.length) {
              pdf.drawText(slot.x, rowY + BASELINE, wrapped.lines[line], { size: wrapped.size, bold, color: DARK, align: slot.align });
            }
            continue;
          }
          if (line !== 0) continue;
          const value = cells[indices[sIndex]];
          if (value == null || value === '') continue;
          const text = String(value);
          const maxTextW = Math.max(16, slot.width - CELL_PAD_X);
          const measured = pdf.measureText(text, 9, bold);
          const size = measured > maxTextW && measured > 0 ? Math.max(2, (9 * maxTextW) / measured) : 9;
          pdf.drawText(slot.x, rowY + BASELINE, text, {
            size,
            bold,
            color: DARK,
            align: slot.align,
          });
        }
        pdf.y = rowY + ROW_H;
      }
      pdf.y += ROW_GAP;
      if (kind === 'detail') pdf.drawLine(MARGIN_X, pdf.y - ROW_GAP + 1, PAGE_W - MARGIN_X, pdf.y - ROW_GAP + 1, { width: 0.4, color: [0.89, 0.91, 0.94] });
    }
  }

  return pdf.finish();
}
