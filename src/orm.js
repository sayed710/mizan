// @ts-check
// Pure ORM over a plain db object: { records: {model: [rec]}, seq: {model: n}, messages: [] }.
// Every function returns a new db; nothing is mutated.
import { models } from './registry.js';
import { distributionError, analyticPlanField, projectPlanSettingError } from './analytic_distribution.js';
import { fieldRequired } from './field-metadata.js';
import { dateLocale } from './i18n.js';
import { partnerAuditMeta } from './models/auditRules.js';
import { OPTIONAL_COMPANY_MODELS, recordReadableBy, visibleTo } from './company-visibility.js';
import {
  finalizeWriteProperties,
  onchangePropertiesForParent,
  prepareCreateProperties,
  propertiesGuard,
  propertyListFields,
  propertyReferencesTarget,
  propertySearchText,
} from './properties.js';

export const emptyDb = () => ({ records: {}, seq: {}, messages: [], settings: { company: 'My Company', currency: 'USD', currency_unit: 'Dollars', currency_unit_currency: 'USD', invoice_cash_rounding_enabled: false } });

export const nextId = (db, model) => (db.seq[model] ?? 0) + 1;

/** Next sequence number so a new record goes last in list order. */
export const nextSequence = (db, model, step = 10) =>
  Math.max(0, ...(db?.records?.[model] ?? []).map((r) => Number(r.sequence) || 0)) + step;

// ---- multi-company: records of company-scoped models carry company_id (missing = company 1) ----
/** Master data shared by all companies (Odoo shares these by default). */
export const SHARED_MODELS = new Set(['res.bank', 'res.partner', 'res.partner.category', 'res.partner.industry', 'product', 'product.combo', 'account.account', 'account.journal', 'res.currency', 'product.pricelist', 'discuss.channel',
  'mail.activity', 'mail.activity.type', 'mail.template', 'sms.template', 'hr.department', 'website.page', 'mailing.list', 'mailing.contact', 'lunch.product', 'room.room', 'appointment.type',
  'account.tax', 'account.cash.rounding', 'uom.category', 'uom.uom', 'product.packaging', 'account.payment.term', 'account.fiscal.position', 'delivery.carrier', 'crm.team', 'hr.payroll.structure', 'hr.payslip.input.type', 'product.public.category',
  'account.incoterm', 'account.account.tag', 'account.asset.model', 'account.analytic.plan', 'account.analytic.account', 'account.payment.method', 'payment.method', 'res.country.group', 'account.return.audit.cycle', 'ir.sequence']);
let activeCompany = null; // null = no filtering (server, tests)
export const setActiveCompany = (id) => { activeCompany = Number(id) || null; };
export const getActiveCompany = () => activeCompany;
// Company that company-dependent (Odoo company_dependent) fields are read and written for when it is not the active
// company: a REST call runs as its caller's selected company without filtering records by it.
let propertyCompany = null;
/** Run `fn` with company-dependent fields read and written for `companyId` (Odoo's env.company). */
export function withPropertyCompany(companyId, fn) {
  const previous = propertyCompany;
  propertyCompany = Number(companyId) || null;
  try { return fn(); } finally { propertyCompany = previous; }
}
/** The company company-dependent fields belong to in this call, or null to use the database's current company. */
export const getPropertyCompany = () => propertyCompany ?? activeCompany;
let activeAudit = null; // audit return ID in context for account.account.audit_status
export const setActiveAudit = (id) => { activeAudit = Number(id) || null; };
export const getActiveAudit = () => activeAudit;
// A record of an optional-company model (product.supplierinfo, crm.team) is shared by every company while it has none.
const inCompany = (model, r) => !activeCompany || (OPTIONAL_COMPANY_MODELS.has(model) ? !r.company_id : SHARED_MODELS.has(model)) || (r.company_id ?? 1) === activeCompany;

const computedFieldsCache = new WeakMap();
const getComputedFields = (fields) => {
  let cached = computedFieldsCache.get(fields);
  if (!cached) {
    cached = Object.entries(fields).filter(([, f]) => f.compute);
    computedFieldsCache.set(fields, cached);
  }
  return cached;
};

/**
 * Computed fields are evaluated on read, except `lazy` ones (expensive, rarely shown): those are non-enumerable
 * getters evaluated on first access, so ordinary lookups never pay for them and spreads/serialisation skip them.
 */
const withComputed = (fields, r, db, onRead = null) => {
  const computed = getComputedFields(fields);
  if (!computed.length && !onRead) return r;
  let out = { ...r };
  if (onRead) out = onRead(out, db, activeCompany) ?? out;
  for (const [k, f] of computed) {
    if (!f.lazy) { out[k] = f.compute(out, db); continue; }
    Object.defineProperty(out, k, {
      configurable: true,
      enumerable: false,
      get() {
        const value = f.compute(out, db);
        Object.defineProperty(out, k, { value, enumerable: false, writable: true, configurable: true });
        return value;
      },
    });
  }
  return out;
};

/** Source records for a model, computing virtual report rows when declared by `models[model].records`. */
const rawRecords = (db, model, def = models[model]) => (def?.records ? def.records(db) : (db.records[model] ?? []));

/** Guard write operations against read-only virtual models. */
function assertWritable(model) {
  if (models[model]?.readonly) throw new Error(`${models[model].label ?? model} is read-only`);
}

/** Records of a model in the active company, with computed fields. Archived (active === false) hidden by default. */
export function search(db, model, { includeArchived = false, includeInactiveParents = false } = {}) {
  const def = models[model];
  const fields = def.fields;
  const list = rawRecords(db, model, def);
  let activeParents = null;
  if (includeInactiveParents && !includeArchived && model === 'account.account') {
    activeParents = new Set();
    const byId = new Map(list.map((r) => [r.id, r]));
    for (const r of list) {
      if (r.active === false) continue;
      let cur = r.parent_id ? byId.get(r.parent_id) : null;
      const seen = new Set([r.id]);
      while (cur && !seen.has(cur.id)) {
        activeParents.add(cur.id);
        seen.add(cur.id);
        cur = cur.parent_id ? byId.get(cur.parent_id) : null;
      }
    }
  }
  return list
    .filter((r) => (includeArchived || r.active !== false || Boolean(activeParents?.has(r.id))) && inCompany(model, r))
    .map((r) => withComputed(fields, r, db, def.onRead));
}

// id -> position per records array. Arrays are never mutated (writes copy them), so an index stays valid for the
// array it was built from; it is built on the second lookup so one-off reads after a write stay a plain scan.
const positions = new WeakMap();
function locate(list, id) {
  const seen = positions.get(list);
  if (seen instanceof Map) {
    const at = seen.get(id);
    // The position is checked against the array, so even an in-place change can only cost a scan, never a wrong record.
    if (at !== undefined && list[at]?.id === id) return list[at];
    return list.find((x) => x.id === id);
  }
  if (seen) positions.set(list, new Map(list.map((x, i) => [x.id, i])));
  else positions.set(list, true);
  return list.find((x) => x.id === id);
}

/** One stored field by id without running unrelated compute callbacks. */
export function readStoredField(db, model, id, field) {
  return locate(rawRecords(db, model), id)?.[field];
}

/** One record by id regardless of company (cross-company links still display). */
export function read(db, model, id) {
  const def = models[model];
  const r = locate(rawRecords(db, model, def), id);
  return r && withComputed(def.fields, r, db, def.onRead);
}

const isEmpty = (v) => v == null || v === '';

/**
 * @returns {string|null} error message when a required field is empty.
 * A conditional (function) requirement is a form rule: an update that leaves an already-empty field untouched passes,
 * so records stored before the condition existed keep working until a user edits that field.
 */
export function validate(model, vals, db, isNew = false, before = null) {
  const missing = Object.entries(models[model].fields).find(
    ([k, f]) => fieldRequired(f, vals, db, isNew) && isEmpty(vals[k])
      && !(before && typeof f.required === 'function' && isEmpty(before[k])),
  );
  return missing ? `${missing[1].label} is required` : distributionError(models[model].fields, vals, db);
}

/**
 * Field paths in `rec` that the server's sanitizer (validate.js cleanRecord) would silently drop: keys the model does
 * not declare, top level or inside one2many lines. Logic must only write declared fields, or client and server diverge.
 */
export function undeclaredFields(model, rec) {
  const fields = models[model].fields;
  const out = Object.keys(rec).filter((k) => !['id', 'active', 'company_id'].includes(k) && !fields[k]);
  for (const [k, f] of Object.entries(fields)) {
    if (f.type !== 'one2many' || !Array.isArray(rec[k]) || !f.fields) continue;
    for (const line of rec[k]) out.push(...Object.keys(line ?? {}).filter((sub) => !f.fields[sub]).map((sub) => `${k}.${sub}`));
  }
  return [...new Set(out)];
}
const STRICT_FIELDS = globalThis.process?.env?.MIZAN_STRICT_FIELDS;
const checkDeclared = (model, rec) => {
  if (!STRICT_FIELDS) return;
  const bad = undeclaredFields(model, rec);
  if (!bad.length) return;
  if (STRICT_FIELDS === 'log') globalThis.process.stderr.write(`UNDECLARED ${model}: ${bad.join(',')} @ ${new Error().stack.split('\n').slice(3).find((l) => !l.includes('orm.js'))?.trim()}\n`);
  else throw new Error(`Undeclared fields on ${model}: ${bad.join(', ')}`);
};

function stripComputed(model, vals) {
  const fields = models[model].fields;
  return Object.fromEntries(Object.entries(vals).filter(([k]) => !fields[k]?.compute || fields[k]?.type === 'one2many'));
}

let author = 'Admin';
/** Name stamped on chatter messages created by this client/process. */
export const setAuthor = (name) => { author = name; };
export const currentAuthor = () => author;

const message = (model, resId, body, kind, record, source, meta = null) => ({
  id: crypto.randomUUID(),
  model,
  res_id: resId,
  body,
  kind,
  author,
  date: new Date().toISOString(),
  ...(source ? { source_model: source.model, source_id: source.id, company_id: source.company_id ?? 1 } : record && !SHARED_MODELS.has(model) ? { company_id: record.company_id || 1 } : model === 'account.account' && Number.isInteger(record?.company_id) && record.company_id > 0 ? { company_id: record.company_id } : {}),
  ...(meta && typeof meta === 'object' ? meta : {}),
});

export function create(db, model, vals, ctx = undefined) {
  assertWritable(model);
  const prepared = models[model].prepareCreate?.(db, vals);
  if (prepared) ({ db, vals } = prepared);
  const id = nextId(db, model);
  const rec = prepareCreateProperties(db, model, {
    ...(models[model].defaults?.(id) ?? {}),
    ...(SHARED_MODELS.has(model) ? {} : { company_id: activeCompany ?? 1 }),
    ...(models[model].createDefaults?.(db, vals) ?? {}),
    ...stripComputed(model, vals),
    id,
  }, vals);
  const err = validate(model, rec, db, true) ?? propertiesGuard(db, model, null, rec, ctx) ?? models[model].guard?.(db, null, rec, ctx, vals);
  if (err) throw new Error(err);
  checkDeclared(model, rec);
  const moveTypeOptions = model === 'account.move' ? models[model]?.fields?.move_type?.options : null;
  const moveTypeLabel = Array.isArray(moveTypeOptions) ? moveTypeOptions.find(([value]) => value === rec.move_type)?.[1] : null;
  const createdLabel = moveTypeLabel ?? models[model].label;
  const res = {
    db: {
      ...db,
      records: { ...db.records, [model]: [...(db.records[model] ?? []), rec] },
      seq: { ...db.seq, [model]: id },
      messages: [...db.messages, message(model, id, `${createdLabel}: record created`, 'tracking', rec)],
    },
    id,
  };
  return (models[model].onCreate || model === 'res.partner')
    ? { ...res, db: (models[model].onCreate ?? models[model].onWrite)?.(res.db, rec, null, vals) ?? res.db }
    : res;
}

// Hidden line fields that still matter in an audit: the taxes behind a line's amounts.
const AUDITED_HIDDEN_LINE_FIELDS = ['tax_id', 'tax_ids', 'tax_name'];
// Stable line identities, used only when the line schema declares them (the server drops undeclared fields).
const LINE_IDENTITY_FIELDS = ['line_id', 'id', 'line_identity', 'sale_line_key', 'purchase_line_key'];

/**
 * Per-line description of a one2many change. Lines are matched by their stable identity
 * (line_id, id, line_identity, etc.), never by position; lines without one are matched
 * by identical detail values, leftovers show as removed/added.
 * Returns null when no described field changed.
 */
function lineChangeDetail(oldDb, newDb, field, oldLines, newLines) {
  // Every stored field the user can see on the line, in schema order, plus the audited hidden ones.
  const keys = Object.entries(field.fields ?? {})
    .filter(([k, f]) => f.type !== 'one2many' && !f.compute && !LINE_IDENTITY_FIELDS.includes(k) && (!f.hidden || AUDITED_HIDDEN_LINE_FIELDS.includes(k)))
    .map(([k]) => k);
  const identityKeys = LINE_IDENTITY_FIELDS.filter((k) => field.fields?.[k]);
  if (!keys.length) return null;

  const show = (k, v, sourceDb) => {
    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return '—';
    const sub = field.fields?.[k];
    if (!sub) return String(v);
    if (sub.options) return String(sub.options.find((o) => o[0] === v)?.[1] ?? v);
    if (sub.type === 'many2one' && sub.relation) {
      const relRec = (sourceDb?.records?.[sub.relation] ?? []).find((r) => r.id === v || r.name?.toLowerCase() === String(v).toLowerCase());
      return String(relRec?.name ?? v);
    }
    if ((sub.type === 'many2many' || Array.isArray(v)) && sub.relation) {
      const arr = Array.isArray(v) ? v : [v];
      return arr.map((x) => {
        const relRec = (sourceDb?.records?.[sub.relation] ?? []).find((r) => r.id === x || r.name?.toLowerCase() === String(x).toLowerCase());
        return String(relRec?.name ?? x);
      }).join(', ');
    }
    if (Array.isArray(v)) return v.join(', ');
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  };

  const labelOf = (k) => field.fields?.[k]?.label ?? k;

  const describe = (line, sourceDb) => keys
    .filter((k) => line[k] !== null && line[k] !== undefined && line[k] !== '' && !(Array.isArray(line[k]) && !line[k].length))
    .map((k) => `${labelOf(k)} ${show(k, line[k], sourceDb)}`)
    .join(', ');

  const sig = (line) => JSON.stringify(keys.map((k) => line[k] ?? null));
  const idOf = (line) => {
    const id = identityKeys.map((k) => line?.[k]).find((v) => v !== null && v !== undefined && v !== '');
    return id === undefined ? null : String(id);
  };

  const newById = new Map(newLines.filter((l) => idOf(l) !== null).map((l) => [idOf(l), l]));
  const oldById = new Map(oldLines.filter((l) => idOf(l) !== null).map((l) => [idOf(l), l]));

  const removed = oldLines.filter((l) => idOf(l) === null || !newById.has(idOf(l)));
  const added = newLines.filter((l) => idOf(l) === null || !oldById.has(idOf(l)));

  // Anonymous lines that are identical on both sides are unchanged.
  for (const l of [...removed]) {
    if (idOf(l) !== null) continue;
    const i = added.findIndex((a) => idOf(a) === null && sig(a) === sig(l));
    if (i >= 0) {
      added.splice(i, 1);
      removed.splice(removed.indexOf(l), 1);
    }
  }

  const changed = [...oldById]
    .filter(([id]) => newById.has(id))
    .map(([id, o]) => ({
      id,
      o,
      n: newById.get(id),
      ks: keys.filter((k) => JSON.stringify(o[k] ?? null) !== JSON.stringify(newById.get(id)[k] ?? null)),
    }))
    .filter((c) => c.ks.length > 0);

  const sortedAdded = added.map((l) => describe(l, newDb)).filter(Boolean).sort();
  const sortedRemoved = removed.map((l) => describe(l, oldDb)).filter(Boolean).sort();

  if (!sortedRemoved.length && !sortedAdded.length && !changed.length) return null;

  const out = { parts: [], old: [], new: [] };
  for (const d of sortedAdded) {
    out.parts.push(`added (${d})`);
    out.new.push(`+ ${d}`);
  }
  for (const d of sortedRemoved) {
    out.parts.push(`removed (${d})`);
    out.old.push(`- ${d}`);
  }
  for (const c of changed.sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    const pair = (ks, line, sourceDb) => ks.map((k) => `${labelOf(k)} ${show(k, line[k], sourceDb)}`).join(', ');
    // Lines are matched by id, but shown by what the user sees: label, then account (ids are often UUIDs).
    const ref = `[${c.o.name || c.o.label || (c.o.account_id != null && keys.includes('account_id') ? show('account_id', c.o.account_id, oldDb) : c.id)}] `;
    out.parts.push(`changed ${ref}${c.ks.map((k) => `${labelOf(k)} ${show(k, c.o[k], oldDb)} → ${show(k, c.n[k], newDb)}`).join(', ')}`);
    out.old.push(`~ ${ref}${pair(c.ks, c.o, oldDb)}`);
    out.new.push(`~ ${ref}${pair(c.ks, c.n, newDb)}`);
  }

  return out;
}

/** Format a tracked field transition using the same display rules as `write()` tracking messages. */
export function formatTrackingChange(oldDb, model, fieldKey, oldVal, newVal, newDb = oldDb) {
  const field = models[model]?.fields?.[fieldKey];
  if (!field) return null;
  if (
    model === 'account.tax'
    && (fieldKey === 'invoice_repartition_line_ids' || fieldKey === 'refund_repartition_line_ids')
    && (Array.isArray(newVal) || Array.isArray(oldVal))
  ) {
    const kind = fieldKey === 'invoice_repartition_line_ids' ? 'invoice' : 'refund';
    const withPos = (lines) => (Array.isArray(lines) ? lines : []).map((l, i) => ({
      ...l,
      line_id: `${kind}:${i + 1}`,
      name: `${kind} #${i + 1}`,
      ordinal: i + 1,
    }));
    // Synthetic keys (line_id, name, ordinal) reflect the order of stored arrays and aren't persisted.
    const repartField = {
      ...field,
      fields: {
        ...field.fields,
        line_id: { type: 'char' },
        ordinal: { type: 'integer', label: 'Line' },
      },
    };
    const detail = lineChangeDetail(oldDb, newDb, repartField, withPos(oldVal), withPos(newVal));
    if (detail) {
      return {
        body: `${field.label}: ${detail.parts.join('; ')}`,
        old_value: detail.old.join('; ') || '—',
        new_value: detail.new.join('; ') || '—',
      };
    }
  }
  if ((typeof newVal === 'object' && newVal !== null) || (newVal === null && Array.isArray(oldVal))) {
    const detail = field.type === 'one2many' && field.fields && (Array.isArray(newVal) || Array.isArray(oldVal))
      ? lineChangeDetail(oldDb, newDb, field, oldVal ?? [], newVal ?? []) : null;
    if (detail) {
      return {
        body: `${field.label}: ${detail.parts.join('; ')}`,
        old_value: detail.old.join('; ') || '—',
        new_value: detail.new.join('; ') || '—',
      };
    }
    return { body: `${field.label}: updated`, old_value: '', new_value: 'updated' };
  }
  const label = (x, sourceDb) => {
    if (x === null || x === undefined || x === '') return '—';
    if (field.options) return field.options.find((o) => o[0] === x)?.[1] ?? x;
    if (field.type === 'many2one' && field.relation) {
      const relRec = (sourceDb?.records?.[field.relation] ?? []).find((r) => r.id === x || r.name?.toLowerCase() === String(x).toLowerCase());
      if (relRec?.name) return relRec.name;
    }
    return x;
  };
  const oldValue = String(label(oldVal, oldDb));
  const newValue = String(label(newVal, newDb));
  return {
    body: `${field.label}: ${oldValue} → ${newValue}`,
    old_value: oldValue,
    new_value: newValue,
  };
}

/** Build tracking messages for changed tracked fields, stamping structural field/old_value/new_value metadata. */
function trackingMessages(db, model, before, after, vals) {
  const fields = models[model].fields;
  const audited = models[model].audited?.(db, before) || models[model].audited?.(db, after);
  const partnerAudit = model === 'res.partner' ? partnerAuditMeta(db, before.id) : null;
  const prevVal = (k, field) => (before[k] === undefined && field.compute && field.type === 'one2many'
    ? field.compute(before, db)
    : before[k]);
  return Object.entries(vals)
    .flatMap(([k, v]) => {
      const field = fields[k];
      if (!field || (!field.shouldTrack && !field.tracking && !audited)) return [];
      const oldVal = prevVal(k, field);
      if (JSON.stringify(oldVal) === JSON.stringify(v)) return [];
      if (field.shouldTrack && !field.shouldTrack(db, before, after, oldVal, v)) return [];
      if (field.type === 'one2many' && field.fields && field.compute && (Array.isArray(oldVal) || Array.isArray(v))
        && !lineChangeDetail(db, db, field, oldVal ?? [], v ?? [])) {
        return [];
      }
      const { body, old_value, new_value } = formatTrackingChange(db, model, k, oldVal, v, db);
      const ownedCompanyId = fields[k]?.shouldTrack
        && Number.isInteger(after?.company_id)
        && after.company_id > 0
        && before?.company_id === after.company_id
        ? after.company_id
        : null;
      return [message(model, before.id, body, 'tracking', after, null, {
        field: k,
        old_value,
        new_value,
        ...(ownedCompanyId ? { company_id: ownedCompanyId } : {}),
        ...(partnerAudit ?? {}),
      })];
    });
}

/** Apply onchange without mutating the original record. */
function writeValues(db, model, before, vals) {
  const fields = models[model].fields;
  const base = stripComputed(model, vals);
  const onchangeInput = Object.fromEntries(
    Object.entries(vals).filter(([k]) => !fields[k]?.compute || fields[k]?.type === 'one2many' || fields[k]?.editable),
  );
  // Model onchange also runs for programmatic writes (kanban drag, status bar), so dependent fields stay consistent.
  const derived = Object.fromEntries(
    Object.keys(onchangeInput)
      .flatMap((k) => Object.entries(models[model].onchange?.({ ...before, ...onchangeInput }, k, db, { previous: before }) ?? {}))
      .filter(([k]) => !(k in onchangeInput)),
  );
  const cleanBase = { ...base, ...stripComputed(model, derived) };
  const propDerived = onchangePropertiesForParent(db, model, before, { ...before, ...cleanBase }, Object.keys(onchangeInput), vals);
  const clean = { ...cleanBase, ...propDerived };
  const modelFinalClean = models[model].finalizeWrite?.(db, clean, before) ?? clean;
  const finalClean = finalizeWriteProperties(db, model, modelFinalClean, before, vals);
  return { after: { ...before, ...finalClean }, clean: finalClean };
}

/** Onchange, validation and guard for one write; returns the updated record and the values actually written. */
function prepareWrite(db, model, before, vals, ctx = undefined) {
  const prepared = models[model].prepareWrite?.(db, vals, before);
  if (prepared) ({ db, vals } = prepared);
  const result = writeValues(db, model, before, vals);
  const err = validate(model, result.after, db, false, before) ?? propertiesGuard(db, model, before, result.after, ctx) ?? models[model].guard?.(db, before, result.after, ctx, vals);
  if (err) throw new Error(err);
  checkDeclared(model, result.after);
  return { ...result, db, vals };
}

export function write(db, model, id, vals, ctx = undefined) {
  assertWritable(model);
  const before = (db.records[model] ?? []).find((r) => r.id === id);
  if (!before) throw new Error(`${model} #${id} not found`);
  const { after, clean, db: nextDb = db, vals: nextVals = vals } = prepareWrite(db, model, before, vals, ctx);
  const next = {
    ...nextDb,
    records: { ...nextDb.records, [model]: nextDb.records[model].map((r) => (r.id === id ? after : r)) },
    messages: [...nextDb.messages, ...trackingMessages(nextDb, model, before, after, clean)],
  };
  return models[model].onWrite?.(next, after, before, { ...clean, ...nextVals }) ?? next;
}

/** Validate simultaneous updates against their complete final state, then apply them immutably. */
export function writeManyAtomic(db, model, updates) {
  assertWritable(model);
  if (!updates.size) return db;
  const list = db.records[model] ?? [];
  const byId = new Map(list.map((record) => [record.id, record]));
  const changes = new Map();
  for (const [id, vals] of updates) {
    const before = byId.get(id);
    if (!before) throw new Error(`${model} #${id} not found`);
    let nextVals = vals;
    const prepared = models[model].prepareWrite?.(db, vals, before);
    if (prepared) ({ db, vals: nextVals } = prepared);
    changes.set(id, { before, vals: nextVals, ...writeValues(db, model, before, nextVals) });
  }
  let next = { ...db, records: { ...db.records, [model]: list.map((record) => changes.get(record.id)?.after ?? record) } };
  for (const { before, after, vals } of changes.values()) {
    const error = validate(model, after, next, false, before) ?? propertiesGuard(next, model, before, after, undefined) ?? models[model].guard?.(next, before, after, undefined, vals);
    if (error) throw new Error(error);
    checkDeclared(model, after);
  }
  next = { ...next, messages: [...db.messages, ...[...changes.values()].flatMap(({ before, after, clean }) => trackingMessages(db, model, before, after, clean))] };
  for (const { before, after, vals } of changes.values()) {
    next = models[model].onWrite?.(next, after, before, vals) ?? next;
  }
  return next;
}

/**
 * Write several records of one model in one pass: `updates` maps id -> vals. Each record gets the same onchange,
 * validation, guard and tracking as write(), checked against `db`; the array and the chatter are copied once, so
 * batch jobs stay linear instead of copying everything per record.
 */
export function writeMany(db, model, updates) {
  assertWritable(model);
  if (!updates.size) return db;
  const list = db.records[model] ?? [];
  const byId = new Map(list.map((r) => [r.id, r]));
  const written = new Map();
  const tracked = [];
  for (const [id, vals] of updates) {
    const before = byId.get(id);
    if (!before) throw new Error(`${model} #${id} not found`);
    const { after, clean, db: nextDb = db } = prepareWrite(db, model, before, vals);
    db = nextDb;
    written.set(id, after);
    tracked.push(...trackingMessages(db, model, before, after, clean));
  }
  const next = {
    ...db,
    records: { ...db.records, [model]: list.map((r) => written.get(r.id) ?? r) },
    messages: tracked.length ? [...db.messages, ...tracked] : db.messages,
  };
  return [...written].reduce((acc, [id, after]) => models[model].onWrite?.(acc, after, byId.get(id), updates.get(id)) ?? acc, next);
}

/** Add several chatter notes at once: `notes` are [model, id, body]. */
export const postNotes = (db, notes) => (notes.length
  ? { ...db, messages: [...db.messages, ...notes.map(([model, id, body, source]) => message(model, id, body, 'note', (db.records[model] ?? []).find((r) => r.id === id), source))] } : db);

/**
 * The first record that still points at one of `ids` of `model` (a many2one, or a many2one inside one2many lines),
 * described for an error message, or null. Records being deleted themselves don't count.
 * When `ctx` restricts companies or readable models, hidden references never disclose record names.
 */
export function referenceTo(db, model, ids, ctx = null) {
  const drop = new Set(ids);
  let hiddenCompany = false;
  let hiddenModel = false;
  const formatHit = (source, rec) => {
    if (ctx?.companies && !visibleTo(ctx.companies, source, rec, db)) {
      hiddenCompany = true;
      return null;
    }
    if (!recordReadableBy(ctx, source, rec, db)) {
      hiddenModel = true;
      return null;
    }
    return `${models[source].label} ${rec.name ?? `#${rec.id}`}`;
  };
  if (model === 'account.analytic.account') {
    for (const item of db.records['account.analytic.line'] ?? []) {
      if (Object.values(item.plan_accounts ?? {}).some((id) => drop.has(id))) {
        const shown = formatHit('account.analytic.line', item);
        if (shown) return shown;
      }
    }
  }
  for (const [source, def] of Object.entries(models)) {
    const hasPropRefs = Object.values(def.fields).some((f) => f.type === 'properties' || f.type === 'properties_definition');
    if (hasPropRefs) {
      for (const r of db.records[source] ?? []) {
        if (!(source === model && drop.has(r.id)) && propertyReferencesTarget(db, source, r, model, drop)) {
          const shown = formatHit(source, r);
          if (shown) return shown;
        }
      }
    }
    for (const [key, f] of Object.entries(def.fields)) {
      const direct = f.type === 'many2one' && f.relation === model && !f.compute;
      const multiple = f.type === 'many2many' && f.relation === model && !f.compute;
      const sub = f.type === 'one2many' && f.fields ? Object.keys(f.fields).filter((k) => ['many2one', 'many2many'].includes(f.fields[k].type) && f.fields[k].relation === model) : [];
      if (!direct && !multiple && !sub.length) continue;
      for (const r of db.records[source] ?? []) {
        if (source === model && drop.has(r.id)) continue;
        const matched = direct ? drop.has(r[key]) : multiple ? (r[key] ?? []).some((id) => drop.has(id)) : Array.isArray(r[key]) && r[key].some((l) => sub.some((k) => Array.isArray(l?.[k]) ? l[k].some((id) => drop.has(id)) : drop.has(l?.[k])));
        if (matched) {
          const shown = formatHit(source, r);
          if (shown) return shown;
        }
      }
    }
  }
  if (hiddenCompany) return 'a record in another company';
  if (hiddenModel) return 'another record';
  return null;
}

export function unlink(db, model, ids, ctx = null) {
  assertWritable(model);
  const drop = new Set(ids);
  const afterDeleteDb = model === 'account.account'
    ? { ...db, records: { ...db.records, [model]: (db.records[model] ?? []).filter((r) => !drop.has(r.id)) } }
    : undefined;
  const blocked = (db.records[model] ?? []).filter((r) => drop.has(r.id)).map((r) => models[model].protectDelete?.(db, r, afterDeleteDb, ctx)).find(Boolean);
  if (blocked) throw new Error(blocked);
  const removed = (db.records[model] ?? []).filter((r) => drop.has(r.id));
  const retainAuditOnDelete = Boolean(models[model].auditDelete);
  const removedAccountCompany = model === 'account.account'
    ? new Map(removed.filter((r) => Number.isInteger(r.company_id) && r.company_id > 0).map((r) => [r.id, r.company_id]))
    : null;
  const baseMessages = removedAccountCompany?.size
    ? db.messages.map((m) => (m.model === 'account.account' && !(Number.isInteger(m.company_id) && m.company_id > 0) && removedAccountCompany.has(m.res_id)
      ? { ...m, company_id: removedAccountCompany.get(m.res_id) }
      : m))
    : db.messages;
  const next = {
    ...db,
    records: { ...db.records, [model]: (db.records[model] ?? []).filter((r) => !drop.has(r.id)) },
    messages: retainAuditOnDelete ? [...baseMessages, ...removed.map((r) => message(model, r.id, 'Record deleted', 'tracking', r))] : db.messages.filter((m) => !(m.model === model && drop.has(m.res_id) && m.audited !== true)),
  };
  const result = removed.reduce((acc, r) => models[model].onUnlink?.(acc, r) ?? acc, next);
  // Checked after onUnlink, so records it removes along with these don't block the delete.
  const used = referenceTo(result, model, ids, ctx);
  if (used) throw new Error(`This record is still used by ${used}; archive it instead`);
  return result;
}

const noteMeta = (meta) => {
  if (!meta || typeof meta !== 'object') return null;
  const { kind, field, old_value, new_value, ...rest } = meta;
  return rest;
};

/** A tracking (audit) message, as `write` posts for a changed tracked field. */
export const postTracking = (db, model, id, body, by = author) => {
  const rec = (db.records[model] ?? []).find((r) => r.id === id);
  const partnerAudit = model === 'res.partner' ? partnerAuditMeta(db, id) : null;
  return { ...db, messages: [...db.messages, { ...message(model, id, body, 'tracking', rec, null, partnerAudit), author: by }] };
};
export const postNote = (db, model, id, body, source, meta = null) => ({ ...db, messages: [...db.messages, message(model, id, body, 'note', (db.records[model] ?? []).find((r) => r.id === id), source, noteMeta(meta))] });

export const messagesOf = (db, model, id) =>
  db.messages.filter((m) => m.model === model && m.res_id === id).sort((a, b) => b.date.localeCompare(a.date));

export const updateSettings = (db, vals) => {
  let cleanVals = vals;
  if (Object.hasOwn(vals, 'analytic_project_plan_id')) {
    if (vals.analytic_project_plan_id == null) {
      if (db.settings?.analytic_project_plan_id != null) {
        const error = projectPlanSettingError(db, vals.analytic_project_plan_id);
        if (error) throw new Error(error);
      }
      cleanVals = Object.fromEntries(Object.entries(vals).filter(([k]) => k !== 'analytic_project_plan_id'));
    } else if (vals.analytic_project_plan_id !== db.settings?.analytic_project_plan_id) {
      const error = projectPlanSettingError(db, vals.analytic_project_plan_id);
      if (error) throw new Error(error);
    }
  }
  const companyAccountingSettings = [
    'lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'tax_lock_dates', 'hard_lock_date',
    'audit_trail', 'three_way_matching', 'invoice_qr', 'company_vat', 'vat', 'company_iban',
    'tax_periodicity', 'tax_start_date',
  ];
  if (companyAccountingSettings.some((key) => Object.hasOwn(vals, key))) {
    throw new Error('Accounting lock dates must be set on the company; other accounting settings must also be set on the company');
  }
  return { ...db, settings: { ...db.settings, ...cleanVals } };
};

/** ISO 8601 week of a `YYYY-MM-DD` day as a sortable key, e.g. `2026-W05` (Odoo's `date:week` grouping). */
export function isoWeekKey(day) {
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  const thursday = new Date(d);
  thursday.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7));
  const year = thursday.getUTCFullYear();
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / 604800000);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

// Dates group by month unless the field asks for another interval (`groupInterval: 'day' | 'week'`).
const groupKey = (field, v) => {
  if (field.type === 'date' || field.type === 'datetime') {
    if (!v) return false;
    if (field.groupInterval === 'day') return String(v).slice(0, 10);
    if (field.groupInterval === 'week') return isoWeekKey(v);
    return String(v).slice(0, 7);
  }
  if (field.type === 'boolean') return !!v;
  return v ?? false;
};

export function groupLabel(db, field, key) {
  if (key === false || key == null || key === '') return field.type === 'boolean' ? 'No' : 'None';
  switch (field.type) {
    case 'date': case 'datetime':
      if (field.groupInterval === 'day') return new Date(`${key}T00:00`).toLocaleDateString(dateLocale, { day: 'numeric', month: 'short', year: 'numeric' });
      if (field.groupInterval === 'week') return `W${Number(String(key).slice(6))} ${String(key).slice(0, 4)}`;
      return new Date(key + '-01T00:00').toLocaleDateString(dateLocale, { month: 'long', year: 'numeric' });
    case 'selection': return field.options.find((o) => o[0] === key)?.[1] ?? key;
    case 'many2one': case 'many2many': {
      const rec = read(db, field.relation, key);
      return rec?.display_name ?? rec?.name ?? 'None';
    }
    case 'boolean': return 'Yes';
    default: return String(key);
  }
}

/**
 * Group records by a field. Selection groups follow option order and include empty options;
 * dates group by month (chronological); others sort by label with "None" last. A record with several many2many values
 * is in the group of each (as Odoo), so such groups can add up to more than the total.
 * @returns {{key: any, label: string, records: object[]}[]}
 */
export function groupRecords(db, model, records, name, context = {}) {
  const field = models[model].fields[name] ?? (model === 'account.analytic.line' ? analyticPlanField(db, name) : null) ?? propertyListFields(db, model)[name];
  if (!field) return records.length ? [{ key: false, label: 'None', records: [...records] }] : [];
  const isStageRel = field.type === 'many2one' && ['crm.stage', 'project.task.type'].includes(field.relation);
  let stageList = isStageRel
    ? (db?.records?.[field.relation] ?? []).slice().sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id)
    : null;
  if (isStageRel && stageList) {
    if (model === 'crm.lead' && context.team_id) {
      stageList = stageList.filter((s) => !s.team_ids?.length || s.team_ids.includes(context.team_id));
    } else if (model === 'project.task' && context.project_id) {
      stageList = stageList.filter((s) => !s.project_ids?.length || s.project_ids.includes(context.project_id));
    }
  }
  const buckets = new Map(
    field.type === 'selection'
      ? field.options.map(([k]) => [k, []])
      : isStageRel
        ? stageList.map((s) => [s.id, []])
        : [],
  );
  for (const r of records) {
    // A lazy field read through the ORM carries its own getter that keeps the first value: grouping reuses it.
    const value = !field.compute ? r[name] : field.lazy && Object.getOwnPropertyDescriptor(r, name)?.get ? r[name] : field.compute(r, db);
    if (field.type === 'many2many') {
      for (const id of value?.length ? new Set(value) : [false]) buckets.set(id, [...(buckets.get(id) ?? []), r]);
      continue;
    }
    let k = groupKey(field, value);
    if (isStageRel && typeof k === 'string') {
      const match = stageList.find((s) => s.name.toLowerCase() === k.toLowerCase() || (k === 'won' && s.is_won));
      if (match) k = match.id;
    }
    const bucket = buckets.get(k);
    if (bucket) bucket.push(r);
    else buckets.set(k, [r]);
  }
  const groups = [...buckets].map(([key, recs]) => ({ key, label: groupLabel(db, field, key), records: recs }));
  if (field.type === 'selection' || isStageRel) return groups;
  const rank = (g) => (g.key === false ? '￿' : ['date', 'datetime'].includes(field.type) ? String(g.key) : g.label.toLowerCase());
  return groups.sort((a, b) => rank(a).localeCompare(rank(b)));
}

/** Aggregate a numeric field (sum, or mean of available numeric values when `groupOperator: 'avg'`, or number of different values when 'count_distinct'), or the record count for "__count". */
export function aggregate(records, measure, model = null) {
  if (measure === '__count') return records.length;
  if (model && (models[model]?.fields?.[measure]?.groupOperator === false || models[model]?.fields?.[measure]?.measure === false)) return null;
  // `unavailableIfNull` (true, or the name of the field to check): one unavailable row makes the group unavailable.
  const guard = model ? models[model]?.fields?.[measure]?.unavailableIfNull : null;
  if (guard && records.some((r) => r[guard === true ? measure : guard] == null)) return null;
  if (model && models[model]?.fields?.[measure]?.groupOperator === 'count_distinct') return new Set(records.map((r) => r[measure]).filter((v) => v != null)).size;
  if (model && models[model]?.fields?.[measure]?.groupOperator === 'avg') {
    // `avgWeight`: weight each value by another numeric field (e.g. an average cost by ordered quantity).
    const weight = models[model].fields[measure].avgWeight;
    if (weight) {
      const rows = records.filter((r) => r[measure] != null && r[measure] !== '' && Number.isFinite(Number(r[measure])));
      const total = rows.reduce((s, r) => s + (Number(r[weight]) || 0), 0);
      return total ? rows.reduce((s, r) => s + Number(r[measure]) * (Number(r[weight]) || 0), 0) / total : null;
    }
    const values = records
      .map((r) => r[measure])
      .filter((v) => v != null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)));
    return values.length ? values.reduce((s, v) => s + Number(v), 0) / values.length : null;
  }
  return records.reduce((s, r) => s + (Number(r[measure]) || 0), 0);
}

/**
 * The active filter ids that count: a filter hidden by a setting (`hiddenWhen`, e.g. Expired without Expiration Dates)
 * stays in the search or a favourite but neither filters nor shows until the setting is back.
 */
export function effectiveFilterIds(filterGroups, activeIds, db = null) {
  if (!db) return activeIds;
  const hidden = new Set(filterGroups.flat().filter((f) => f.hiddenWhen?.(db)).map((f) => f.id));
  return hidden.size ? activeIds.filter((id) => !hidden.has(id)) : activeIds;
}

/** Filters in the same group are OR-ed, groups are AND-ed (search-panel semantics). */
export function applyFilters(model, records, activeIds, db = null, filterGroups = null) {
  const all = filterGroups ?? models[model].filters ?? [];
  const active = effectiveFilterIds(all, activeIds, db);
  const groups = all
    .map((g) => g.filter((f) => active.includes(f.id)))
    .filter((g) => g.length);
  return records.filter((r) => groups.every((g) => g.some((f) => f.fn(r, db))));
}

/** The active filter ids by group, in the groups' order; ids no group declares (an old favourite) come last, one each. */
export function activeFilterGroups(filterGroups, activeIds) {
  const known = filterGroups.map((g) => g.filter((f) => activeIds.includes(f.id)).map((f) => f.id)).filter((g) => g.length);
  return [...known, ...activeIds.filter((id) => !known.flat().includes(id)).map((id) => [id])];
}

/** Whether more than one active company exists (company records, else the settings list). */
export function isMultiCompany(db) {
  const recs = (db?.records?.['res.company'] ?? []).filter((c) => c.active !== false);
  return (recs.length || (db?.settings?.companies?.length ?? 1)) > 1;
}

const mergedFieldsCache = new WeakMap();
const hasOwnKeys = (obj) => {
  for (const k in obj) if (Object.hasOwn(obj, k)) return true;
  return false;
};
function resolveSearchFields(model, extraFields) {
  const baseFields = models[model].fields;
  if (!extraFields || !hasOwnKeys(extraFields)) return baseFields;
  const cached = mergedFieldsCache.get(extraFields);
  if (cached && cached.base === baseFields) return cached.fields;
  const fields = { ...baseFields, ...Object.fromEntries(Object.entries(extraFields).map(([k, v]) => [k, { ...baseFields[k], ...v }])) };
  mergedFieldsCache.set(extraFields, { base: baseFields, fields });
  return fields;
}

/** Text search: every term must match some searchable field value on the record. */
export function matches(db, model, rec, terms, searchFields = null, extraFields = null) {
  if (!terms?.length) return true;
  const fields = resolveSearchFields(model, extraFields);
  const keys = searchFields ?? models[model].searchFields ?? Object.keys(fields);
  const explicitSearch = Boolean(searchFields ?? models[model].searchFields);
  const multiCompany = isMultiCompany(db);
  const relationText = (relation, ids, numeric = false) => ids
    .filter((id) => id != null)
    .map((id) => (db ? read(db, relation, numeric ? Number(id) : id) : null))
    .filter(Boolean)
    .map((target) => `${target.name ?? ''} ${target.display_name ?? ''}`.trim())
    .filter(Boolean)
    .join(' ');
  const haystack = keys
    .map((k) => {
      const f = fields[k];
      if (!f || (f.multiCompanyOnly && !multiCompany)) return '';
      if (model === 'account.analytic.line' && k === 'plan_accounts') {
        return relationText('account.analytic.account', Object.values(rec.plan_accounts ?? {}), true);
      }
      if (f.type === 'many2one') {
        const val = db && f.compute ? f.compute(rec, db) : rec[k];
        const ids = model === 'account.analytic.line' && k === 'account_id'
          ? [...new Set([val, ...Object.values(rec.plan_accounts ?? {})].filter((id) => id != null))]
          : [val];
        return relationText(f.relation, ids);
      }
      if (f.type === 'many2many') {
        return relationText(f.relation, Array.isArray(rec[k]) ? rec[k] : [], true);
      }
      if (f.type === 'tags') return (rec[k] ?? []).join(' ');
      if (f.type === 'properties') return propertySearchText(db, model, k, rec);
      if (explicitSearch && (f.type === 'date' || f.type === 'datetime')) return String(rec[k] ?? '');
      if (explicitSearch && ['monetary', 'float', 'integer'].includes(f.type)) {
        const val = f.compute ? f.compute(rec, db) : rec[k];
        if (val == null || val === '') return '';
        return f.type === 'integer' || !Number.isFinite(Number(val)) ? String(val) : `${val} ${Number(val).toFixed(2)}`;
      }
      return ['char', 'text', 'selection'].includes(f.type) ? String(rec[k] ?? '') : '';
    })
    .join(' ')
    .toLowerCase();
  return terms.every((t) => haystack.includes(t.toLowerCase()));
}
