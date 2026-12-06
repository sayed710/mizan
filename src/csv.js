// RFC 4180-style CSV: quoted fields, doubled quotes, CRLF/LF line breaks.
import { models } from './registry.js';
import { create, read, search, write } from './orm.js';
import { fieldReadonly } from './field-metadata.js';
import { cleanValue } from './validate.js';
import { t } from './i18n.js';

const sanitizeFormula = (s) => {
  const trimmed = s.trimStart();
  if (/^[=+\-@\t\r]/.test(trimmed)) {
    const isNumber = /^[-+]?(?:\d+(?:,\d+)*(?:\.\d+)?|\.\d+)$/.test(trimmed);
    if (!isNumber) return `'${s}`;
  }
  return s;
};

const quote = (v) => {
  const cleaned = String(v ?? '').replace(/[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g, '');
  return `"${(typeof v === 'number' && Number.isFinite(v) ? cleaned : sanitizeFormula(cleaned)).replace(/"/g, '""')}"`;
};

/** @param {Array<Array<unknown>>} rows */
export const toCsv = (rows) => rows.map((r) => r.map(quote).join(',')).join('\r\n');

/** @returns {string[][]} */
export function fromCsv(text) {
  const src = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === ';') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  if (!rows.length) throw new Error('Empty file');
  return rows;
}

const parseJsonCell = (raw, label) => {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Invalid value for ${label}`);
  }
};

const validateMany2One = (db, field, value, label = field.label) => {
  if (value == null || value === '') return null;
  let id = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if ((!Number.isSafeInteger(id) || id <= 0) && field.relation === 'res.country' && typeof value === 'string') {
    const found = search(db, 'res.country').find((record) => record.code && record.code.toUpperCase() === value.toUpperCase());
    if (found) id = found.id;
  }
  if (!Number.isSafeInteger(id) || id <= 0 || !search(db, field.relation).some((record) => record.id === id)) {
    throw new Error(`Enter an existing record ID for ${label}`);
  }
  return id;
};

const validateMany2Many = (db, field, tokens, label = field.label) => {
  if (!tokens.length) return [];
  const ids = [];
  const existing = search(db, field.relation);
  for (const token of tokens) {
    let id = typeof token === 'number' || typeof token === 'string' ? Number(token) : NaN;
    if ((!Number.isSafeInteger(id) || id <= 0) && field.relation === 'res.country.state' && typeof token === 'string') {
      const found = existing.find((record) => record.code && record.code.toUpperCase() === token.toUpperCase());
      if (found) id = found.id;
    }
    if (!Number.isSafeInteger(id) || id <= 0 || !existing.some((record) => record.id === id)) {
      throw new Error(`Enter existing record IDs for ${label}`);
    }
    ids.push(id);
  }
  return [...new Set(ids)];
};

/** Import rows whose headers match field labels (or technical names); many2one cells hold explicit record IDs. */
export function importCsvRows(db, model, defaults, rows, listLabels = null) {
  const fields = models[model].fields;
  // A menu's own column labels (what export writes, e.g. Customer / Invoice Date) are accepted next to the model labels.
  const labelsOf = (key) => [fields[key].label, listLabels?.[key]].filter(Boolean).flatMap((label) => [label, t(label)]).map((label) => label.toLowerCase());
  const keyOf = (header) => {
    const trimmed = (header ?? '').trim();
    const lower = trimmed.toLowerCase();
    const direct = Object.keys(fields).find((key) => key === trimmed || labelsOf(key).includes(lower));
    if (direct) return direct;
    if (lower === 'res.country.code' || lower === 'country_id/code' || lower === 'country_id.code' || lower === 'country code') {
      const countryField = Object.keys(fields).find((key) => fields[key].relation === 'res.country');
      if (countryField) return countryField;
    }
    if (lower === 'res.country.state.code' || lower === 'state_ids/code' || lower === 'state_ids.code' || lower === 'state code') {
      const stateField = Object.keys(fields).find((key) => fields[key].relation === 'res.country.state');
      if (stateField) return stateField;
    }
    return undefined;
  };
  const [header, ...body] = rows;
  const keys = header.map(keyOf);
  let next = db;
  let count = 0;
  for (const row of body.filter((cells) => cells.some((cell) => cell.trim()))) {
    const idIndex = header.indexOf('.id');
    const rawId = idIndex < 0 ? '' : (row[idIndex] ?? '').trim();
    const id = rawId ? Number(rawId) : null;
    if (rawId && (!Number.isSafeInteger(id) || id <= 0 || !search(next, model, { includeArchived: true }).some((record) => record.id === id))) throw new Error('Enter an existing record ID for update');
    const vals = id ? {} : { ...defaults };
    const current = id ? read(next, model, id) : null;
    keys.forEach((key, index) => {
      const field = fields[key];
      if (!key || fieldReadonly(field, { ...current, ...vals }, next)) return;
      const raw = (row[index] ?? '').trim();
      // A field may parse its own import text (e.g. legacy boolean exports of a now-selection field).
      if (field.parseImport) vals[key] = field.parseImport(raw);
      else if (field.type === 'many2one') {
        vals[key] = validateMany2One(next, field, raw);
      }
      else if (field.type === 'many2many') {
        const tokens = raw ? raw.split(/[;,]/).map((value) => value.trim()).filter(Boolean) : [];
        vals[key] = validateMany2Many(next, field, tokens);
      }
      else if (field.type === 'one2many') {
        if (!raw) {
          vals[key] = [];
          return;
        }
        const parsed = parseJsonCell(raw, field.label);
        if (!Array.isArray(parsed)) throw new Error(`Invalid value for ${field.label}`);
        if (!field.fields) {
          vals[key] = field.relation ? validateMany2Many(next, field, parsed) : parsed;
          return;
        }
        if (parsed.some((line) => line === null || typeof line !== 'object' || Array.isArray(line))) {
          throw new Error(`Invalid value for ${field.label}`);
        }
        const normalizedLines = parsed.map((line) => {
          const nextLine = { ...line };
          for (const [subKey, subField] of Object.entries(field.fields)) {
            const v = nextLine[subKey];
            if (v == null || v === '') continue;
            if (subField.type === 'many2one' && subField.relation) {
              nextLine[subKey] = validateMany2One(next, subField, v, subField.label ?? field.label);
            } else if (subField.type === 'many2many' && subField.relation) {
              if (!Array.isArray(v)) throw new Error(`Invalid value for ${subField.label ?? field.label}`);
              nextLine[subKey] = validateMany2Many(next, subField, v, subField.label ?? field.label);
            }
          }
          return nextLine;
        });
        vals[key] = cleanValue(field, normalizedLines, field.label);
      }
      else if (['json', 'distribution'].includes(field.type)) {
        if (!raw) {
          vals[key] = {};
          return;
        }
        vals[key] = cleanValue(field, parseJsonCell(raw, field.label), field.label);
      }
      else if (field.type === 'binary') {
        if (!raw) {
          vals[key] = null;
          return;
        }
        const parsed = parseJsonCell(raw, field.label);
        vals[key] = parsed === null ? null : cleanValue(field, parsed, field.label);
      }
      else if (['monetary', 'float', 'integer', 'priority'].includes(field.type)) vals[key] = raw === '' ? null : Number(raw);
      else if (field.type === 'boolean') vals[key] = /^(1|true|yes|نعم)$/i.test(raw);
      else if (field.type === 'tags') {
        if (!raw) {
          vals[key] = [];
          return;
        }
        if (raw.startsWith('[')) {
          const parsed = parseJsonCell(raw, field.label);
          if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
            throw new Error(`Invalid value for ${field.label}`);
          }
          vals[key] = cleanValue(field, parsed.map((value) => value.trim()).filter(Boolean), field.label);
          return;
        }
        vals[key] = cleanValue(field, raw.split(/[;,]/).map((value) => value.trim()).filter(Boolean), field.label);
      }
      else if (field.type === 'selection') vals[key] = field.options.find((option) => option[0] === raw || option[1].toLowerCase() === raw.toLowerCase())?.[0] ?? undefined;
      else vals[key] = raw;
    });
    if (model === 'account.bank.statement.line' && !id && vals.transaction_details === undefined) {
      const rawRow = {};
      header.forEach((h, i) => {
        const col = String(h ?? '').trim();
        if (col && !Object.hasOwn(rawRow, col)) rawRow[col] = row[i] ?? '';
      });
      vals.transaction_details = rawRow;
      // Generate unique_import_id for CSV imports: hash of key fields
      const date = vals.date ?? '';
      const amount = vals.amount ?? '';
      const paymentRef = vals.payment_ref ?? '';
      const partnerName = vals.partner_name ?? '';
      const uniqueStr = `${date}|${amount}|${paymentRef}|${partnerName}|${count}`;
      // Simple hash for uniqueness
      let hash = 0;
      for (let i = 0; i < uniqueStr.length; i++) {
        hash = ((hash << 5) - hash) + uniqueStr.charCodeAt(i);
        hash |= 0;
      }
      vals.unique_import_id = `CSV-${Math.abs(hash).toString(36)}-${count}`;
    }
    next = id ? write(next, model, id, vals) : create(next, model, vals).db;
    count += 1;
  }
  return { db: next, count };
}

/** Extract trimmed cell text from a TH/TD node, omitting UI-only carets and `.no-export` elements. */
export function extractTableCellText(cellNode) {
  let txt = '';
  const isIgnored = (node) => node?.nodeType === 1 && (
    node.tagName?.toUpperCase() === 'TABLE'
    || node.className === 'caret'
    || (typeof node.className === 'string' && node.className.split(' ').includes('no-export'))
    || (node.tagName?.toUpperCase() === 'BUTTON' && (node.textContent === '▾' || node.textContent === '▸')));
  const walk = (c) => {
    if (!c || isIgnored(c)) return;
    if (c.nodeType === 3) txt += c.nodeValue;
    else if (c.childNodes && c.childNodes.length) c.childNodes.forEach(walk);
    else if (c.textContent) txt += c.textContent;
  };
  walk(cellNode);
  return txt.trim();
}

// Named entities an HTML serializer (innerHTML) or XML writer emits; anything else is spelled as a numeric reference.
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** Decode HTML/XML entities in one pass (named and numeric), so "&amp;lt;" stays the literal text "&lt;". */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d+)|#x([0-9a-f]+));/gi, (match, name, dec, hex) => {
    if (name) return ENTITIES[name.toLowerCase()];
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
  });
}

/**
 * Plain text of an HTML fragment: tags removed until none are left, then entities decoded once. Like an HTML parser, a
 * "<" only opens a tag when a letter, "/", "!" or "?" follows it, so literal text such as "2 < 3 > 1" is kept.
 */
export function htmlToText(html) {
  let text = String(html ?? '');
  for (let prev = null; prev !== text;) { prev = text; text = text.replace(/<[a-zA-Z/!?][^>]*>/g, ''); }
  return decodeEntities(text);
}

const isNoExport = (node) => typeof node?.className === 'string' && node.className.split(' ').includes('no-export');

/** The rows that belong to `table` itself: nested tables (e.g. expanded detail panels) and no-export rows are left out. */
export function tableRows(table) {
  const rows = [];
  const walk = (node) => {
    for (const child of node?.childNodes ?? node?.children ?? []) {
      const tag = child.tagName?.toUpperCase();
      if (tag === 'TR') { if (!isNoExport(child)) rows.push(child); }
      else if (tag !== 'TABLE') walk(child);
    }
  };
  walk(table);
  return rows;
}

/** The TH/TD cells of a row, in order. */
export function rowCells(tr) {
  return Array.from(tr?.childNodes ?? tr?.children ?? []).filter((c) => ['TH', 'TD'].includes(c.tagName?.toUpperCase()));
}

/** Extracts 2D array of string cells from a table element or tree. */
export function tableToRows(table) {
  if (!table) return [];
  return tableRows(table).map((tr) => rowCells(tr).flatMap((cell) => [extractTableCellText(cell), ...Array(Math.max(1, Number(cell.colSpan) || Number(cell.getAttribute?.('colspan')) || 1) - 1).fill('')])).filter((cells) => cells.length > 0);
}

/** Downloads text content as a file via a dynamic link in browser, returns the text. */
export function downloadBlob(filename, text, mime = 'text/plain;charset=utf-8') {
  if (typeof document !== 'undefined') {
    const a = document.createElement('a');
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
      a.href = URL.createObjectURL(new Blob([text], { type: mime }));
      a.download = filename;
      a.click?.();
      if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(a.href);
    } else {
      a.download = filename;
      a.click?.();
    }
  }
  return text;
}

/** Downloads RFC 4180 CSV via a dynamic link in browser, returns CSV text. */
export function downloadCsv(filename, rows) {
  const text = typeof rows === 'string' ? rows : toCsv(rows);
  downloadBlob(filename, '\ufeff' + text, 'text/csv;charset=utf-8');
  return text;
}

/** Downloads XML text via a dynamic link in browser, returns XML text. */
export function downloadXml(filename, xml) {
  return downloadBlob(filename, String(xml ?? ''), 'application/xml;charset=utf-8');
}
