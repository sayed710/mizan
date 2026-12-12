// Shared PDF 1.4 drawing kit: Noto Sans / Noto Sans Arabic variable fonts, UAX #9 bidi layout and A4 page geometry.
// Used by the invoice PDF (server/invoicePdf.js) and the report PDFs (server/reportPdf.js) so both share one
// font/RTL implementation instead of two copies that can drift apart.
import { createRequire } from 'node:module';
import { inflateSync } from 'node:zlib';
import PDFDocument from 'pdfkit';
import bidiFactory from 'bidi-js';

export const PAGE_W = 595.28;
export const PAGE_H = 841.89;
export const MARGIN_X = 40;
export const MARGIN_TOP = 48;
export const MARGIN_BOTTOM = 48;
export const CONTENT_W = PAGE_W - MARGIN_X * 2;

const ARABIC_FEATURES = ['calt', 'liga', 'rlig'];
const BIDI_CONTROL_CPS = new Set([0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff]);

const req = createRequire(import.meta.url);
const FONT_PATHS = {
  Ar: req.resolve('@fontsource-variable/noto-sans-arabic/files/noto-sans-arabic-arabic-wght-normal.woff2'),
  La: req.resolve('@fontsource-variable/noto-sans-arabic/files/noto-sans-arabic-latin-wght-normal.woff2'),
  Le: req.resolve('@fontsource-variable/noto-sans-arabic/files/noto-sans-arabic-latin-ext-wght-normal.woff2'),
  Ma: req.resolve('@fontsource-variable/noto-sans-arabic/files/noto-sans-arabic-math-wght-normal.woff2'),
  Sy: req.resolve('@fontsource-variable/noto-sans-arabic/files/noto-sans-arabic-symbols-wght-normal.woff2'),
  Cy: req.resolve('@fontsource-variable/noto-sans/files/noto-sans-cyrillic-wght-normal.woff2'),
  Ce: req.resolve('@fontsource-variable/noto-sans/files/noto-sans-cyrillic-ext-wght-normal.woff2'),
  Gr: req.resolve('@fontsource-variable/noto-sans/files/noto-sans-greek-wght-normal.woff2'),
  Ge: req.resolve('@fontsource-variable/noto-sans/files/noto-sans-greek-ext-wght-normal.woff2'),
};

const bidi = bidiFactory();

export const UNSUPPORTED_UNICODE_PDF_ERROR = 'The invoice PDF cannot render some characters. Attach a PDF or remove the generated attachment.';

/** Reject oversized or unsupported raster files before PDFKit decodes them. */
export function validPdfImage(bytes) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > 512 * 1024) return false;
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      let p = 2;
      while (p + 4 <= bytes.length) {
        if (bytes[p++] !== 0xff) return false;
        while (bytes[p] === 0xff) p++;
        const marker = bytes[p++];
        if (marker === 0xd9 || marker === 0xda) return false;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const len = bytes.readUInt16BE(p);
        if (len < 2 || p + len > bytes.length) return false;
        if ([0xc0, 0xc1, 0xc2].includes(marker)) {
          if (len < 8) return false;
          const h = bytes.readUInt16BE(p + 3), w = bytes.readUInt16BE(p + 5);
          return w > 0 && h > 0 && w <= 2000 && h <= 2000 && bytes.includes(Buffer.from([0xff, 0xd9]), p + len);
        }
        p += len;
      }
      return false;
    }
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || bytes.length < 45) return false;
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return false;
    const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20), depth = bytes[24], type = bytes[25];
    const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 4: [8, 16], 6: [8, 16] };
    if (!w || !h || w > 2000 || h > 2000 || !depths[type]?.includes(depth) || bytes[26] || bytes[27] || bytes[28]) return false;
    const parts = []; let p = 8; let ended = false;
    while (p + 12 <= bytes.length) {
      const len = bytes.readUInt32BE(p), end = p + 12 + len;
      if (end > bytes.length) return false;
      const tag = bytes.toString('ascii', p + 4, p + 8);
      if (tag === 'IDAT') parts.push(bytes.subarray(p + 8, p + 8 + len));
      if (tag === 'IEND') { ended = true; break; }
      p = end;
    }
    if (!ended || !parts.length) return false;
    const stride = Math.ceil(w * ({ 0: 1, 2: 3, 4: 2, 6: 4 }[type]) * depth / 8);
    const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (stride + 1) * h });
    if (raw.length !== (stride + 1) * h) return false;
    for (let y = 0; y < h; y++) if (raw[y * (stride + 1)] > 4) return false;
    return true;
  } catch { return false; }
}

export const toHexColor = ([r, g, b]) =>
  '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0')).join('');

export const normalizeText = (value) =>
  String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\t/g, ' ');

const isSurrogateHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isSurrogateLow = (c) => c >= 0xdc00 && c <= 0xdfff;

/** Read one visual token (handling surrogate pairs regardless of sweep direction) from reordered indices. */
function collectVisualChars(text, embed, order) {
  const mirrored = bidi.getMirroredCharactersMap(text, embed.levels);
  const items = [];
  for (let k = 0; k < order.length; k++) {
    const idx = order[k];
    const cu = text.charCodeAt(idx);
    let ch = text[idx];
    let end = idx;
    let level = embed.levels[idx];
    if (k + 1 < order.length) {
      const nextIdx = order[k + 1];
      if (isSurrogateHigh(cu) && isSurrogateLow(text.charCodeAt(nextIdx))) {
        ch = text[idx] + text[nextIdx];
        end = nextIdx;
        k++;
      } else if (isSurrogateLow(cu) && isSurrogateHigh(text.charCodeAt(nextIdx))) {
        ch = text[nextIdx] + text[idx];
        end = nextIdx;
        k++;
      }
    }
    if (ch.length === 1 && mirrored.has(idx)) ch = mirrored.get(idx);
    const cp = ch.codePointAt(0);
    if (BIDI_CONTROL_CPS.has(cp) || cp < 0x20) continue;
    items.push({ ch, cp, rtl: (level % 2) === 1, start: idx, end });
  }
  return items;
}

/**
 * Create a PDFKit builder with lazy Noto Sans Arabic variable-font subsets and UAX #9 bidi layout.
 * `unsupportedFallback` replaces a character the font set cannot render (a stray symbol, for example);
 * without it an unsupported character throws, so a document never ships with missing glyphs.
 */
export function createPdfBuilder(footerLeft, isRtl, tr, { unsupportedFallback = null } = {}) {
  const doc = new PDFDocument({
    size: 'A4',
    margin: 0,
    compress: true,
    pdfVersion: '1.4',
    bufferPages: true,
  });

  const chunks = [];
  const done = new Promise((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const loadedFonts = new Map();
  const ensureFont = (key, bold = false) => {
    const id = `${key}${bold ? 'Bold' : 'Reg'}`;
    if (!loadedFonts.has(id)) {
      if (bold) {
        const reg = ensureFont(key, false);
        const varied = reg.raw.variationAxes?.wght ? reg.raw.getVariation({ wght: 700 }) : reg.raw;
        if (varied !== reg.raw) {
          Object.defineProperty(varied, 'postscriptName', {
            value: `${reg.raw.postscriptName.replace(/-Regular$/, '')}-Bold`,
            configurable: true,
          });
        }
        doc.registerFont(id, varied);
      } else {
        doc.registerFont(id, FONT_PATHS[key], 'Regular');
      }
      doc.font(id);
      loadedFonts.set(id, { id, raw: doc._font.font });
    }
    return loadedFonts.get(id);
  };

  // Preload Regular primary Latin & Arabic subsets for fast glyph lookup.
  ensureFont('Ar', false);
  ensureFont('La', false);

  const pickFontKey = (cp, rtl) => {
    if (cp === 0x20) return rtl ? 'Ar' : 'La';
    if (cp === 0x200c || cp === 0x200d) return 'Ar';
    const order = rtl
      ? ['Ar', 'La', 'Le', 'Cy', 'Ce', 'Gr', 'Ge', 'Ma', 'Sy']
      : ['La', 'Ar', 'Le', 'Cy', 'Ce', 'Gr', 'Ge', 'Ma', 'Sy'];
    for (const key of order) {
      if (ensureFont(key, false).raw.hasGlyphForCodePoint(cp)) return key;
    }
    // No installed font carries this character: the caller decides whether to show the fallback or fail.
    throw new Error(UNSUPPORTED_UNICODE_PDF_ERROR);
  };

  /** Split one logical line into visually left-to-right positioned segments with resolved fonts and widths. */
  const layoutVisualLine = (rawText, size, bold = false, baseDir = isRtl ? 'auto' : 'ltr') => {
    const text = normalizeText(rawText);
    if (!text) return { segments: [], width: 0, text: '' };
    const embed = bidi.getEmbeddingLevels(text, baseDir);
    const order = bidi.getReorderedIndices(text, embed);
    const items = collectVisualChars(text, embed, order);
    const grouped = [];
    const substitutions = [];
    for (const item of items) {
      let ch = item.ch;
      let font;
      try {
        font = pickFontKey(item.cp, item.rtl);
      } catch (err) {
        if (!unsupportedFallback) throw err;
        // The font set cannot render this character: show the fallback instead of a missing glyph.
        ch = unsupportedFallback;
        font = pickFontKey(ch.codePointAt(0), item.rtl);
        substitutions.push({ start: item.start, end: item.end, ch });
      }
      const isEasternDigit = (item.cp >= 0x0660 && item.cp <= 0x0669) || (item.cp >= 0x06f0 && item.cp <= 0x06f9);
      const mode = item.rtl && font === 'Ar' ? 'ar-rtl' : font === 'Ar' && isEasternDigit ? 'ar-digit' : 'ltr';
      const prev = grouped[grouped.length - 1];
      if (mode !== 'ar-digit' && prev && prev.mode === mode && prev.font === font) {
        prev.chars.push(ch);
      } else {
        grouped.push({ mode, font, chars: [ch] });
      }
    }
    let totalW = 0;
    const segments = grouped.map((g) => {
      const segText = g.mode === 'ar-rtl' ? g.chars.reverse().join('') : g.chars.join('');
      const features = g.font === 'Ar' ? ARABIC_FEATURES : undefined;
      const { id } = ensureFont(g.font, bold);
      const w = doc.font(id).fontSize(size).widthOfString(segText, features ? { features } : {});
      totalW += w;
      return { fontId: id, text: segText, features, width: w };
    });
    // The text as printed: a character the fonts lack shows the fallback, so the marked content matches the page.
    let printed = text;
    if (substitutions.length) {
      const sorted = [...substitutions].sort((a, b) => a.start - b.start);
      let out = '';
      let cursor = 0;
      for (const sub of sorted) {
        out += text.slice(cursor, sub.start) + sub.ch;
        cursor = sub.end + 1;
      }
      printed = out + text.slice(cursor);
    }
    return { segments, width: totalW, text: printed };
  };

  const measureText = (text, size, bold = false, baseDir = isRtl ? 'auto' : 'ltr') =>
    layoutVisualLine(text, size, bold, baseDir).width;

  const wrapText = (text, maxWidth, size, bold = false, baseDir = isRtl ? 'auto' : 'ltr') => {
    const paragraphs = normalizeText(text).split(/\r?\n/);
    const lines = [];
    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) {
        lines.push('');
        continue;
      }
      const words = trimmed.split(/\s+/);
      let current = '';
      for (const word of words) {
        const candidate = current ? `${current} ${word}` : word;
        if (measureText(candidate, size, bold, baseDir) <= maxWidth) {
          current = candidate;
        } else if (!current) {
          let chunk = '';
          for (const ch of word) {
            if (measureText(chunk + ch, size, bold, baseDir) > maxWidth && chunk) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        } else {
          lines.push(current);
          current = word;
        }
      }
      if (current) lines.push(current);
    }
    return lines.length ? lines : [''];
  };

  let y = MARGIN_TOP;

  const newPage = () => {
    doc.addPage({ size: 'A4', margin: 0 });
    y = MARGIN_TOP;
  };

  const ensureSpace = (height, onNewPage = null) => {
    if (y + height > PAGE_H - MARGIN_BOTTOM) {
      newPage();
      onNewPage?.();
    }
  };

  const drawText = (x, baselineY, text, { size = 10, bold = false, color = [0.07, 0.09, 0.13], align = isRtl ? 'right' : 'left', baseDir = isRtl ? 'auto' : 'ltr' } = {}) => {
    const clean = normalizeText(text);
    const layout = layoutVisualLine(clean, size, bold, baseDir);
    if (!layout.segments.length) return;
    let cursorX = align === 'right' ? x - layout.width : align === 'center' ? x - layout.width / 2 : x;
    doc.fillColor(toHexColor(color));
    doc.markContent('Span', { actual: layout.text, lang: isRtl ? 'ar' : 'en' });
    for (const seg of layout.segments) {
      doc.font(seg.fontId).fontSize(size).text(seg.text, cursorX, baselineY, {
        baseline: 'alphabetic',
        lineBreak: false,
        ...(seg.features ? { features: seg.features } : {}),
      });
      cursorX += seg.width;
    }
    doc.endMarkedContent();
  };

  const drawLine = (x1, y1, x2, y2, { width = 0.5, color = [0.82, 0.85, 0.89] } = {}) => {
    doc.save().lineWidth(width).strokeColor(toHexColor(color)).moveTo(x1, y1).lineTo(x2, y2).stroke().restore();
  };

  const fillRect = (x, rectY, w, h, color = [0.95, 0.96, 0.98]) => {
    doc.save().fillColor(toHexColor(color)).rect(x, rectY, w, h).fill().restore();
  };

  const drawImage = (bytes, x, imageY, width, height) => {
    if (!validPdfImage(bytes)) return false;
    try { doc.image(bytes, x, imageY, { fit: [width, height] }); return true; }
    catch { return false; }
  };

  const finish = () => {
    const range = doc.bufferedPageRange();
    const total = range.count;
    const footerColor = [0.42, 0.45, 0.5];
    const lineY = PAGE_H - 38;
    const textY = PAGE_H - 24;
    for (let i = 0; i < total; i++) {
      doc.switchToPage(range.start + i);
      drawLine(MARGIN_X, lineY, PAGE_W - MARGIN_X, lineY, { width: 0.5, color: [0.85, 0.87, 0.91] });
      const pageLabel = tr('Page {page} of {pages}', { page: i + 1, pages: total });
      if (isRtl) {
        drawText(PAGE_W - MARGIN_X, textY, footerLeft, { size: 8, color: footerColor, align: 'right' });
        drawText(MARGIN_X, textY, pageLabel, { size: 8, color: footerColor, align: 'left' });
      } else {
        drawText(MARGIN_X, textY, footerLeft, { size: 8, color: footerColor, align: 'left' });
        drawText(PAGE_W - MARGIN_X, textY, pageLabel, { size: 8, color: footerColor, align: 'right' });
      }
    }
    doc.end();
    return done;
  };

  return {
    get y() { return y; },
    set y(v) { y = v; },
    newPage,
    ensureSpace,
    measureText,
    wrapText,
    drawText,
    drawLine,
    fillRect,
    drawImage,
    finish,
  };
}
