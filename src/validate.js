// @ts-check
// Type checks for untrusted record values, so one bad write can't break rendering for every user.
import { models } from './registry.js';
import { messageKind } from './models/auditRules.js';
import { cleanPropertyDefinitions, cleanPropertyValues, isValidPropertyColumnKey } from './properties.js';

export const MAX_BINARY_BYTES = 2 * 1024 * 1024;
const MAX_TEXT = 20000;
const MAX_ITEMS = 500;
const MAX_FILE = 3 * 1024 * 1024; // data URL of a ≤ 2 MB file
const utf8Encoder = new TextEncoder();

/** Decoded byte length of a validated `{ blob }` or `{ data }` binary payload, or null when invalid. */
export function binaryByteLength(value, maxFile = MAX_FILE) {
  if (!isPlain(value)) return null;
  const declared = Number(value.size);
  if (typeof value.blob === 'string' && /^[0-9a-f]{32}$/.test(value.blob)) {
    return Number.isFinite(declared) && declared >= 0 ? declared : 0;
  }
  if (typeof value.data !== 'string' || !value.data.startsWith('data:') || value.data.length > maxFile) return null;
  const comma = value.data.indexOf(',');
  if (comma < 0) return null;
  const header = value.data.slice(0, comma);
  const payload = value.data.slice(comma + 1);
  let decodedLen;
  if (/;base64$/i.test(header)) {
    const clean = payload.replace(/\s+/g, '');
    if (!clean) decodedLen = 0;
    else {
      const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
      decodedLen = Math.floor((clean.length * 3) / 4) - pad;
    }
  } else {
    try {
      decodedLen = utf8Encoder.encode(decodeURIComponent(payload)).length;
    } catch {
      return null;
    }
  }
  if (decodedLen < 0) return null;
  return Number.isFinite(declared) && declared > decodedLen ? declared : decodedLen;
}
/** True when `v` survives a JSON round trip unchanged: finite numbers, strings, booleans, null, arrays, plain objects. */
function losslessJson(v, depth = 0) {
  if (depth > 20) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => losslessJson(x, depth + 1));
  return isPlain(v) && Object.values(v).every((x) => losslessJson(x, depth + 1));
}
/** The calendar day exists (Date.parse would roll 2026-02-30 over into March). */
const realDay = (day) => new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fail = (where) => { throw new Error(`Invalid value for ${where}`); };

/** Returns a clean copy of `value` for `field`, or throws. null/undefined/'' are always allowed (empty). */
export function cleanValue(field, value, where) {
  if (field.type === 'distribution' && value === '') fail(where);
  if (value === null || value === undefined || value === '') return value ?? null;
  switch (field.type) {
    case 'char': case 'text': case 'html':
      if (typeof value !== 'string') fail(where);
      return value.slice(0, field.type === 'char' ? 1000 : field.type === 'html' ? 100000 : MAX_TEXT);
    case 'selection':
      if (typeof value !== 'string' || !field.options.some((o) => o[0] === value)) fail(where);
      return value;
    case 'integer': case 'float': case 'monetary': case 'priority':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(where);
      if (field.type === 'monetary' && !Number.isFinite(value * 100)) fail(where);
      return value;
    case 'many2one':
      if (typeof value === 'string') {
        if (field.identityReference && value.length <= 1000) return value;
        if (field.relation === 'crm.stage' && ['new', 'qualified', 'proposition', 'won'].includes(value)) return value;
        if (field.relation === 'project.task.type' && ['todo', 'progress', 'review', 'done'].includes(value)) return value;
        fail(where);
      }
      if (!Number.isInteger(value) || value < 1) fail(where);
      return value;
    case 'many2many':
      if (!Array.isArray(value) || value.length > MAX_ITEMS || !value.every((id) => Number.isSafeInteger(id) && id > 0) || new Set(value).size !== value.length) fail(where);
      return [...value];
    case 'boolean':
      if (typeof value !== 'boolean') fail(where);
      return value;
    case 'date':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(where);
      return value;
    case 'datetime':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.test(value) || !Number.isFinite(Date.parse(value)) || !realDay(value.slice(0, 10))) fail(where);
      return value;
    case 'tags':
      if (!Array.isArray(value) || value.length > 50 || !value.every((x) => typeof x === 'string')) fail(where);
      return value.map((x) => x.slice(0, 50));
    case 'binary': {
      // Inline upload (data URL) or a file the server already stored ({ blob: id }).
      const maxBytes = field.maxBytes ?? MAX_BINARY_BYTES;
      const bytes = binaryByteLength(value, Math.max(MAX_FILE, Math.ceil(maxBytes / 3) * 4 + 128));
      if (bytes === null) fail(where);
      if (bytes > maxBytes) throw new Error(maxBytes === MAX_BINARY_BYTES ? `Invalid value for ${where}: file exceeds 2 MiB` : `Invalid value for ${where}: file exceeds size limit`);
      if (typeof value.blob === 'string' && /^[0-9a-f]{32}$/.test(value.blob)) return { name: String(value.name ?? 'file').slice(0, 200), type: String(value.type ?? '').slice(0, 100), size: Number(value.size) || 0, blob: value.blob };
      return { name: String(value.name ?? 'file').slice(0, 200), type: String(value.type ?? '').slice(0, 100), size: Number(value.size) || 0, data: value.data };
    }
    case 'distribution': {
      // { [analytic account id]: percentage }
      const entries = isPlain(value) ? Object.entries(value) : null;
      if (!entries || entries.length > 50 || !entries.every(([k, n]) => /^[1-9]\d*(,[1-9]\d*)*$/.test(k) && typeof n === 'number' && n >= 0 && n <= 100)) fail(where);
      return Object.fromEntries(entries);
    }
    case 'json': {
      // Structured workflow data (costs, applied programs, distributions): plain JSON, bounded in size.
      // Rejected rather than converted: JSON.stringify would turn NaN into null and drop undefined members, so the
      // client's local copy and the synchronized one would disagree.
      if (!(isPlain(value) || Array.isArray(value)) || !losslessJson(value)) fail(where);
      const text = JSON.stringify(value);
      if (text.length > (field.maxLength ?? MAX_TEXT * 5)) fail(where);
      return JSON.parse(text);
    }
    case 'properties_definition':
      return cleanPropertyDefinitions(value, where);
    case 'properties':
      return cleanPropertyValues(value, where);
    case 'one2many':
      if (!Array.isArray(value) || value.length > (field.maxItems ?? MAX_ITEMS) || !value.every(isPlain)) fail(where);
      return value.map((line, i) => Object.fromEntries(
        Object.entries(line).filter(([k]) => field.fields[k]).map(([k, v]) => [k, cleanValue(field.fields[k], v, `${where}[${i}].${k}`)]),
      ));
    default:
      fail(where);
  }
  return null;
}

/** Declared, non-computed fields only, each type-checked. */
export function cleanRecord(model, rec) {
  const fields = models[model].fields;
  const out = { id: rec.id };
  if ('active' in rec) {
    if (typeof rec.active !== 'boolean') fail(`${model}.active`);
    out.active = rec.active;
  }
  if (rec.company_id != null) {
    if (!Number.isInteger(rec.company_id) || rec.company_id < 1) fail(`${model}.company_id`);
    out.company_id = rec.company_id;
  }
  for (const [k, v] of Object.entries(rec)) {
    const f = fields[k];
    if (f && !f.compute) out[k] = cleanValue(f, v, `${model}.${k}`);
  }
  return out;
}

const DELIVERY_STATES = new Set(['sent', 'failed', 'outbox_only']);

/** Sanitize an incoming chatter/tracking message, preserving tracked field metadata only on declared fields of tracking messages. */
export const cleanMessage = (m) => {
  if (!isPlain(m) || typeof m.id !== 'string' || !models[m.model] || !Number.isInteger(m.res_id)) return null;
  const kind = messageKind(m.kind);
  const validField = kind === 'tracking' && typeof m.field === 'string' && m.field.length > 0 && m.field.length <= 100
    && Object.hasOwn(models[m.model].fields ?? {}, m.field);
  return {
    id: m.id.slice(0, 64), model: m.model, res_id: m.res_id, body: String(m.body ?? '').slice(0, 10000),
    kind, author: String(m.author ?? '').slice(0, 100), date: String(m.date ?? '').slice(0, 40),
    ...(m.source_model === 'account.move' && Number.isSafeInteger(m.source_id) && m.source_id > 0 ? { source_model: m.source_model, source_id: m.source_id } : {}),
    ...(validField ? {
      field: m.field,
      ...(typeof m.old_value === 'string' ? { old_value: m.old_value.slice(0, 1000) } : {}),
      ...(typeof m.new_value === 'string' ? { new_value: m.new_value.slice(0, 1000) } : {}),
    } : {}),
    ...(DELIVERY_STATES.has(m.delivery_state) ? { delivery_state: m.delivery_state } : {}),
    ...(typeof m.delivery_channel === 'string' && m.delivery_channel ? { delivery_channel: m.delivery_channel.slice(0, 32) } : {}),
    ...(typeof m.delivery_error === 'string' && m.delivery_error ? { delivery_error: m.delivery_error.slice(0, 1000) } : {}),
    ...(Array.isArray(m.attachments) && m.attachments.length ? {
      attachments: m.attachments
        .filter((a) => isPlain(a) && typeof a.name === 'string' && a.name.trim())
        .slice(0, 50)
        .map((a) => ({
          name: a.name.trim().slice(0, 200),
          ...(typeof a.type === 'string' && a.type ? { type: a.type.slice(0, 100) } : {}),
          ...(Number.isFinite(Number(a.size)) && Number(a.size) >= 0 ? { size: Number(a.size) } : {}),
        })),
    } : {}),
  };
};

/** favorites: { model: [{ name, search }] } with bounded size. */
export function cleanFavorites(v, fallback) {
  if (!isPlain(v)) return fallback;
  const out = {};
  for (const [model, list] of Object.entries(v)) {
    if (!models[model] || !Array.isArray(list)) continue;
    out[model] = list.filter((f) => isPlain(f) && typeof f.name === 'string' && isPlain(f.search)).slice(0, 50).map((f) => ({
      name: f.name.slice(0, 80),
      search: {
        terms: (Array.isArray(f.search.terms) ? f.search.terms : []).filter((x) => typeof x === 'string').slice(0, 20),
        filters: (Array.isArray(f.search.filters) ? f.search.filters : []).filter((x) => typeof x === 'string').slice(0, 20),
        groupBy: (Array.isArray(f.search.groupBy) ? f.search.groupBy : []).filter((x) => typeof x === 'string' && (models[model].fields[x] || isValidPropertyColumnKey(model, x) || (model === 'account.analytic.line' && /^(analytic_line_account|analytic_plan_[1-9]\d*)$/.test(x)))).slice(0, 5),
        archived: !!f.search.archived,
        rel: null,
      },
    }));
  }
  return out;
}
