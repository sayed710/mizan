// ZPL II label generation with ^CI28 UTF-8 encoding and ^FH hex escaping.
import { code128 } from '../code128.js';
import { ZPL_SIZES, shortCode } from './labels.js';
import { qrMatrix } from './qr.js';

const encoder = new TextEncoder();
const HEX_BYTES = new Set([0x5E, 0x7E, 0x5F, 0x5C]); // ^ ~ _ \

/** Escape text for ZPL ^FH^FD using UTF-8 hex bytes for ^, ~, _, \, control and non-ASCII bytes. */
export function zplEscape(text) {
  let out = '';
  for (const b of encoder.encode(String(text ?? ''))) {
    if (b < 0x20 || b >= 0x7F || HEX_BYTES.has(b)) {
      out += `_${b.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

// The printer's default font has Latin letters only; its Swiss 721 Unicode font (on Link-OS printers) has Arabic too.
const NON_LATIN_RE = /[^\u0000-\u024F\u20A0-\u20CF]/;
const fontFor = (text, height) => (NON_LATIN_RE.test(String(text)) ? `^A@N,${height},${height},E:TT0003M_.FNT` : `^A0N,${height},${height}`);

/** Whether any printed text field in `labels` needs the Zebra Swiss 721 Unicode font. */
export function zplNeedsUnicodeFont(labels, size = 'normal', type = 'barcode') {
  const showText = size !== 'jewelry' && type !== 'qr';
  return (labels ?? []).some((l) => {
    if (!l) return false;
    const fields = [l.name, l.reference, l.packaging, l.price];
    if (showText && l.barcode) fields.push(l.text);
    return fields.some((v) => v && NON_LATIN_RE.test(String(v)));
  });
}

const fieldLine = (x, y, width, height, text, maxLines = 1, align = 'L') => (
  `^FO${x},${y}${fontFor(text, height)}^FB${width},${maxLines},0,${align}^FH^FD${zplEscape(text)}^FS`
);

function distinctLabels(labels) {
  const seen = new Map();
  for (const label of labels ?? []) {
    if (!label) continue;
    const key = JSON.stringify([label.name ?? '', label.barcode ?? '', label.text ?? '', label.reference ?? '', label.packaging ?? '', label.price ?? '', label.extra ?? '']);
    const prior = seen.get(key);
    const copies = Math.max(1, Number(label.copies) || 1);
    seen.set(key, prior ? { ...prior, copies: prior.copies + copies } : { ...label, copies });
  }
  return [...seen.values()];
}

/** Barcode data: `>` starts a Code 128 control sequence on these printers, and `>0` is the character itself. */
const barcodeData = (code) => zplEscape(code).replaceAll('>', '>0');

function qrCommand(code, x, yPos, width, height) {
  let modules;
  try {
    modules = qrMatrix(code).length;
  } catch {
    throw new Error(`The QR code of ${shortCode(code)} is too large for this label size.`);
  }
  const maxMag = height <= 120 ? 2 : height <= 210 ? 3 : 4;
  const avail = Math.min(width - 24, height - yPos);
  let mag = maxMag;
  while (mag > 1 && modules * mag > avail) mag -= 1;
  if (modules * mag > avail) {
    throw new Error(`The QR code of ${shortCode(code)} is too large for this label size.`);
  }
  return [`^FO${x},${yPos}^BQN,2,${mag}^FH^FDMA,${zplEscape(code)}^FS`];
}

function barcodeCommands(label, type, width, height, yPos) {
  const code = String(label.barcode ?? '');
  if (!code) return [];
  const x = 12;
  if (type === 'qr') return qrCommand(code, x, yPos, width, height);
  const widths = code128(code);
  if (!widths) {
    throw new Error(`The barcode ${shortCode(code)} has characters a barcode cannot hold. Choose QR code.`);
  }
  const modules = widths.reduce((sum, w) => sum + w, 0) + 20;
  const availWidth = width - 24;
  const moduleWidth = modules * 2 <= availWidth ? 2 : modules <= availWidth ? 1 : 0;
  if (!moduleWidth) {
    throw new Error(`The barcode ${shortCode(code)} is too long for this label size. Choose a larger label or QR code.`);
  }
  const barHeight = Math.max(28, Math.min(70, Math.floor(height * 0.32)));
  const cmds = [`^FO${x},${yPos}^BY${moduleWidth},2,${barHeight}^BCN,${barHeight},N,N,N^FH^FD${barcodeData(code)}^FS`];
  if (label.text) {
    cmds.push(fieldLine(x, yPos + barHeight + 4, width - 24, 18, label.text, 1, 'C'));
  }
  return cmds;
}

/** A jewelry tag is too low for lines above the code: the code takes one half, the texts the other. */
function jewelryLines(label, type, width, height) {
  const half = Math.floor(width / 2);
  const texts = [label.name, [label.reference, label.packaging].filter(Boolean).join(' - '), label.price].filter(Boolean);
  return [...barcodeCommands({ ...label, text: '' }, type, half, height, 14), ...texts.map((text, i) => fieldLine(half + 8, 10 + i * 28, half - 20, 20, text))];
}

function formatZplLabel(label, sizeSpec, type) {
  const width = Math.round(sizeSpec.widthIn * sizeSpec.dpi);
  const height = Math.round(sizeSpec.heightIn * sizeSpec.dpi);
  const innerW = Math.max(80, width - 24);
  const fontH = height <= 120 ? 18 : 22;
  const lines = ['^XA', '^CI28', '^PA0,1,1,0', `^PW${width}`, `^LL${height}`, '^LH0,0'];

  if (sizeSpec.id === 'jewelry') return [...lines, ...jewelryLines(label, type, width, height), `^PQ${label.copies}`, '^XZ'].join('\n');
  if (label.name) lines.push(fieldLine(12, 10, innerW, fontH, label.name, 1));
  const meta = [label.reference, label.packaging].filter(Boolean).join(' - ');
  if (meta) lines.push(fieldLine(12, 12 + fontH, innerW, 18, meta, 1));

  const codeY = meta ? 16 + fontH + 20 : 14 + fontH;
  lines.push(...barcodeCommands(label, type, width, height, codeY));

  if (label.price) {
    lines.push(fieldLine(12, Math.max(codeY, height - 28), innerW, 20, label.price, 1, 'R'));
  }
  lines.push(`^PQ${label.copies}`, '^XZ');
  return lines.join('\n');
}

/** Generate ZPL II text for `labels` at `size` ('normal'|'small'|'alternative'|'jewelry') and `type` ('barcode'|'qr'). */
export function labelsToZpl(labels, size = 'normal', type = 'barcode') {
  const sizeSpec = ZPL_SIZES[size] ?? ZPL_SIZES.normal;
  const codeType = type === 'qr' ? 'qr' : 'barcode';
  return distinctLabels(labels).map((label) => formatZplLabel(label, sizeSpec, codeType)).join('\n');
}
