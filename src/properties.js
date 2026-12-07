// Generic Odoo-style Properties / PropertiesDefinition support.
import { models } from './registry.js';
import { visibleTo } from './company-visibility.js';
import { accountCompanyIds } from './models/account-company.js';

export const PROPERTY_TYPES = [
  'char', 'text', 'boolean', 'integer', 'float',
  'date', 'datetime', 'selection', 'many2one', 'tags',
];

export const PROPERTY_TYPE_LABELS = [
  ['char', 'Text'],
  ['text', 'Multiline Text'],
  ['boolean', 'Checkbox'],
  ['integer', 'Integer'],
  ['float', 'Decimal'],
  ['date', 'Date'],
  ['datetime', 'Date & Time'],
  ['selection', 'Selection'],
  ['many2one', 'Many2One'],
  ['tags', 'Tags'],
];

export const MAX_PROPERTIES = 50;
export const MAX_PROPERTY_OPTIONS = 100;
export const MAX_PROPERTY_TEXT = 20000;
export const MAX_PROPERTY_JSON = 100000;
export const PROPERTY_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const realDay = (day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
const fail = (where) => { throw new Error(`Invalid value for ${where}`); };
const cloneVal = (v) => (Array.isArray(v) ? [...v] : v);

const findRec = (db, model, id) => {
  if (!db?.records || id == null || id === '' || id === false) return null;
  const list = models[model]?.records ? models[model].records(db) : (db.records[model] ?? []);
  return list.find((r) => r.id === id) ?? null;
};

const allModelRecs = (db, model) => (models[model]?.records ? models[model].records(db) : (db?.records?.[model] ?? []));

/** Generate a stable unique property key from an optional label and existing definitions. */
export function newPropertyKey(existingDefs = [], label = '') {
  const taken = new Set((Array.isArray(existingDefs) ? existingDefs : []).map((d) => d?.name).filter(Boolean));
  const slug = String(label ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24);
  const prefix = slug ? `prop_${slug}` : 'prop';
  for (let i = 0; i < 100; i += 1) {
    const rand = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
    const candidate = `${prefix}_${rand}`.slice(0, 64);
    if (!taken.has(candidate)) return candidate;
  }
  let n = 1;
  while (taken.has(`${prefix}_${n}`)) n += 1;
  return `${prefix}_${n}`.slice(0, 64);
}

/** Validate and normalize one property value against its definition (without db lookup). */
export function cleanPropertySingleValue(def, value, where = def?.string || 'property') {
  if (value === null || value === undefined) return null;
  if (value === '') return (def.type === 'char' || def.type === 'text') ? '' : null;
  switch (def.type) {
    case 'char':
      if (typeof value !== 'string') fail(where);
      return value.slice(0, 1000);
    case 'text':
      if (typeof value !== 'string') fail(where);
      return value.slice(0, MAX_PROPERTY_TEXT);
    case 'boolean':
      if (typeof value !== 'boolean') fail(where);
      return value;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(where);
      return value;
    case 'float':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(where);
      return value;
    case 'date':
      if (typeof value !== 'string' || !realDay(value)) fail(where);
      return value;
    case 'datetime':
      if (typeof value !== 'string'
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.test(value)
        || !Number.isFinite(Date.parse(value))
        || !realDay(value.slice(0, 10))) {
        fail(where);
      }
      return value;
    case 'selection':
      if (typeof value !== 'string' || !Array.isArray(def.selection) || !def.selection.some((o) => o[0] === value)) {
        fail(where);
      }
      return value;
    case 'many2one':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(where);
      return value;
    case 'tags': {
      if (!Array.isArray(value) || value.length > 50 || !value.every((x) => typeof x === 'string' && x.trim().length > 0 && x.length <= 60)) {
        fail(where);
      }
      const cleaned = [...new Set(value.map((x) => x.trim()))];
      if (Array.isArray(def.tags) && def.tags.length > 0 && cleaned.some((x) => !def.tags.includes(x))) {
        fail(where);
      }
      return cleaned;
    }
    default:
      fail(where);
  }
  return null;
}

/** Validate and normalize a `properties_definition` array, or return null when empty/null. */
export function cleanPropertyDefinitions(value, where = 'properties_definition') {
  if (value === null || value === undefined || value === '') return null;
  if (!Array.isArray(value) || value.length > MAX_PROPERTIES) fail(where);
  const text = JSON.stringify(value);
  if (!text || text.length > MAX_PROPERTY_JSON) fail(where);

  const seenKeys = new Set();
  return value.map((raw, i) => {
    const itemWhere = `${where}[${i}]`;
    if (!isPlain(raw)) fail(itemWhere);
    if (typeof raw.name !== 'string') fail(`${itemWhere}.name`);
    const name = raw.name.trim();
    if (!PROPERTY_KEY_RE.test(name) || seenKeys.has(name)) fail(`${itemWhere}.name`);
    seenKeys.add(name);

    if (typeof raw.string !== 'string') fail(`${itemWhere}.string`);
    const string = raw.string.trim().slice(0, 120);
    if (!string) fail(`${itemWhere}.string`);

    if (typeof raw.type !== 'string' || !PROPERTY_TYPES.includes(raw.type)) fail(`${itemWhere}.type`);
    const type = raw.type;

    let selection;
    if (type === 'selection') {
      if (!Array.isArray(raw.selection) || raw.selection.length < 1 || raw.selection.length > MAX_PROPERTY_OPTIONS) {
        fail(`${itemWhere}.selection`);
      }
      const optKeys = new Set();
      selection = raw.selection.map((opt, j) => {
        if (!Array.isArray(opt) || opt.length < 2 || typeof opt[0] !== 'string' || typeof opt[1] !== 'string') {
          fail(`${itemWhere}.selection[${j}]`);
        }
        const k = opt[0].trim();
        const label = opt[1].trim().slice(0, 120);
        if (!k || k.length > 64 || !label || optKeys.has(k)) fail(`${itemWhere}.selection[${j}]`);
        optKeys.add(k);
        return [k, label];
      });
    }

    let comodel;
    if (type === 'many2one') {
      if (typeof raw.comodel !== 'string' || !models[raw.comodel] || models[raw.comodel].readonly) {
        fail(`${itemWhere}.comodel`);
      }
      comodel = raw.comodel;
    }

    let tags;
    if (type === 'tags' && raw.tags != null) {
      if (!Array.isArray(raw.tags) || raw.tags.length > MAX_PROPERTY_OPTIONS) fail(`${itemWhere}.tags`);
      const tagSet = new Set();
      tags = raw.tags.map((tag, j) => {
        if (typeof tag !== 'string') fail(`${itemWhere}.tags[${j}]`);
        const trimmed = tag.trim().slice(0, 60);
        if (!trimmed || tagSet.has(trimmed)) fail(`${itemWhere}.tags[${j}]`);
        tagSet.add(trimmed);
        return trimmed;
      });
    }

    const baseDef = {
      name,
      string,
      type,
      ...(selection ? { selection } : {}),
      ...(comodel ? { comodel } : {}),
      ...(tags ? { tags } : {}),
    };

    const defDefault = raw.default === undefined || raw.default === null || raw.default === ''
      ? null
      : cleanPropertySingleValue(baseDef, raw.default, `${itemWhere}.default`);

    return {
      ...baseDef,
      default: defDefault,
    };
  });
}

/** Structural validation of a `properties` value map (without parent definition lookup). */
export function cleanPropertyValues(value, where = 'properties') {
  if (value === null || value === undefined || value === '') return null;
  if (!isPlain(value)) fail(where);
  const entries = Object.entries(value);
  if (entries.length > MAX_PROPERTIES) fail(where);
  const text = JSON.stringify(value);
  if (!text || text.length > MAX_PROPERTY_JSON) fail(where);

  const out = {};
  for (const [k, v] of entries) {
    if (!PROPERTY_KEY_RE.test(k)) fail(`${where}.${k}`);
    if (v === null || v === undefined) {
      out[k] = null;
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, MAX_PROPERTY_TEXT);
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) fail(`${where}.${k}`);
      out[k] = v;
    } else if (Array.isArray(v)) {
      if (v.length > 50 || !v.every((x) => typeof x === 'string' && x.length <= 60)) fail(`${where}.${k}`);
      out[k] = [...v];
    } else {
      fail(`${where}.${k}`);
    }
  }
  return out;
}

/** Declared `properties` fields on `model`. */
export const propertyFieldsOf = (model) => Object.entries(models[model]?.fields ?? {}).filter(([, f]) => f?.type === 'properties');

/** Declared `properties_definition` fields on `model`. */
export const propertyDefFieldsOf = (model) => Object.entries(models[model]?.fields ?? {}).filter(([, f]) => f?.type === 'properties_definition');

/** Definitions array from the parent record referenced by `rec[field.definition_record]`. */
export function parentPropertyDefinitions(db, model, fieldName, rec) {
  const fields = models[model]?.fields;
  const field = fields?.[fieldName];
  if (!field || field.type !== 'properties' || !rec || !db) return [];
  const parentField = fields[field.definition_record];
  if (!parentField?.relation) return [];
  const parentId = rec[field.definition_record];
  if (parentId == null || parentId === '' || parentId === false) return [];
  const parent = findRec(db, parentField.relation, parentId);
  const defs = parent?.[field.definition_record_field];
  return Array.isArray(defs) ? defs : [];
}

/** Keep only keys defined in `defs` whose values pass validation for their definition. */
export function prunePropertyValues(defs, values) {
  if (!isPlain(values)) return {};
  const byName = new Map((Array.isArray(defs) ? defs : []).map((d) => [d.name, d]));
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    const def = byName.get(k);
    if (!def || v === null || v === undefined) continue;
    try {
      const cleaned = cleanPropertySingleValue(def, v);
      if (cleaned !== null && cleaned !== undefined) out[k] = cleaned;
    } catch {
      // Drop values incompatible with the new parent's definition.
    }
  }
  return out;
}

/** Build default property values from parent definitions, verifying many2one targets in `company`. */
export function propertyDefaultValues(db, model, fieldName, rec) {
  const defs = parentPropertyDefinitions(db, model, fieldName, rec);
  if (!defs.length) return {};
  const company = rec?.company_id ?? 1;
  const out = {};
  for (const def of defs) {
    if (def.default === null || def.default === undefined || def.default === '') continue;
    if (def.type === 'many2one') {
      const target = findRec(db, def.comodel, def.default);
      if (!target || !visibleTo(new Set([company]), def.comodel, target, db)) continue;
    }
    out[def.name] = cloneVal(def.default);
  }
  return out;
}

/** Populate missing property defaults when creating a record with a parent. */
export function prepareCreateProperties(db, model, rec, rawVals = null) {
  const propFields = propertyFieldsOf(model);
  if (!propFields.length || !db) return rec;
  let out = rec;
  for (const [fieldName] of propFields) {
    const defaults = propertyDefaultValues(db, model, fieldName, out);
    const existing = out[fieldName];
    if (rawVals && rawVals[fieldName] === null) continue;
    if (existing == null && Object.keys(defaults).length > 0) {
      out = out === rec ? { ...rec } : out;
      out[fieldName] = defaults;
    } else if (isPlain(existing) && Object.keys(defaults).length > 0) {
      const merged = { ...defaults, ...existing };
      if (JSON.stringify(merged) !== JSON.stringify(existing)) {
        out = out === rec ? { ...rec } : out;
        out[fieldName] = merged;
      }
    }
  }
  return out;
}

/** Update properties when a parent link changes via onchange (dropping undefined keys and applying new defaults). */
export function onchangePropertiesForParent(db, model, before, nextRec, changedKeys = [], explicitVals = {}) {
  const propFields = propertyFieldsOf(model);
  if (!propFields.length || !db) return {};
  const out = {};
  for (const [propField, f] of propFields) {
    if (propField in explicitVals) continue;
    const parentKey = f.definition_record;
    const parentChanged = (before?.[parentKey] ?? null) !== (nextRec?.[parentKey] ?? null)
      || changedKeys.includes(parentKey);
    if (!parentChanged) continue;
    const defs = parentPropertyDefinitions(db, model, propField, nextRec);
    const kept = prunePropertyValues(defs, nextRec?.[propField]);
    const defaults = propertyDefaultValues(db, model, propField, nextRec);
    const merged = { ...defaults, ...kept };
    out[propField] = merged;
  }
  return out;
}

/**
 * Drop stale property keys whose definitions were removed from the parent when a write leaves `propField` untouched.
 * Explicit writes to `propField` are left intact so the guard rejects invalid keys.
 */
export function finalizeWriteProperties(db, model, recordOrClean, before, explicitVals = null) {
  const propFields = propertyFieldsOf(model);
  if (!propFields.length || !before || !db) return recordOrClean;
  let out = recordOrClean;
  for (const [propField, f] of propFields) {
    if (explicitVals && propField in explicitVals) continue;
    const mergedParent = out[f.definition_record] !== undefined ? out[f.definition_record] : before[f.definition_record];
    const currentProps = propField in out ? out[propField] : before[propField];
    if (!isPlain(currentProps) || !Object.keys(currentProps).length) continue;
    const defs = parentPropertyDefinitions(db, model, propField, { ...before, ...out, [f.definition_record]: mergedParent });
    const defNames = new Set(defs.map((d) => d.name));
    const hasStale = Object.keys(currentProps).some((k) => !defNames.has(k));
    if (!hasStale) continue;
    const pruned = Object.fromEntries(Object.entries(currentProps).filter(([k]) => defNames.has(k)));
    out = out === recordOrClean ? { ...recordOrClean } : out;
    out[propField] = pruned;
  }
  return out;
}

function parentCompanySet(model, rec) {
  if (model === 'account.account') {
    const ids = accountCompanyIds(rec);
    return ids.length ? ids : null;
  }
  if (rec?.company_id != null && rec.company_id !== false) return [rec.company_id];
  return null;
}

/** Guard validation for `properties_definition` and `properties` fields on `model`. */
export function propertiesGuard(db, model, before, after, ctx = null) {
  for (const [fieldName, field] of propertyDefFieldsOf(model)) {
    const raw = after?.[fieldName];
    if (raw === null || raw === undefined) continue;
    let defs;
    try {
      defs = cleanPropertyDefinitions(raw, `${model}.${fieldName}`);
    } catch (e) {
      return e.message;
    }
    const parentCompanies = parentCompanySet(model, after);
    for (const def of defs ?? []) {
      if (def.type === 'many2one' && def.default != null) {
        const target = findRec(db, def.comodel, def.default);
        if (!target) return `${def.string}: ${models[def.comodel]?.label ?? def.comodel} #${def.default} does not exist`;
        if (parentCompanies && !parentCompanies.every((cid) => visibleTo(new Set([cid]), def.comodel, target, db))) {
          return `${def.string}: default record belongs to another company`;
        }
        if (ctx?.companies && !visibleTo(ctx.companies, def.comodel, target, db)) {
          return `${def.string}: no access to this company's record`;
        }
      }
    }
    // Reference check: ensure comodel exists (already verified in cleanPropertyDefinitions).
    void field;
  }

  for (const [fieldName, field] of propertyFieldsOf(model)) {
    const raw = after?.[fieldName];
    if (raw === null || raw === undefined) continue;
    if (!isPlain(raw)) return `Invalid value for ${field.label ?? fieldName}`;
    try {
      cleanPropertyValues(raw, `${model}.${fieldName}`);
    } catch (e) {
      return e.message;
    }
    const entries = Object.entries(raw);
    if (!entries.length) continue;

    const parentField = models[model]?.fields?.[field.definition_record];
    const parentId = after[field.definition_record];
    if (parentId == null || parentId === '' || parentId === false) {
      return `Invalid properties on ${field.label ?? fieldName}: no parent record selected`;
    }
    const parent = parentField?.relation ? findRec(db, parentField.relation, parentId) : null;
    if (!parent) {
      return `${parentField?.label ?? field.definition_record}: ${models[parentField?.relation]?.label ?? parentField?.relation} #${parentId} does not exist`;
    }
    const defs = Array.isArray(parent[field.definition_record_field]) ? parent[field.definition_record_field] : [];
    const byName = new Map(defs.map((d) => [d.name, d]));
    const childCompany = after.company_id ?? 1;

    for (const [k, v] of entries) {
      const def = byName.get(k);
      if (!def) {
        return `Unknown property "${k}" for ${field.label ?? fieldName}`;
      }
      if (v === null || v === undefined) continue;
      try {
        cleanPropertySingleValue(def, v, def.string);
      } catch (e) {
        return e.message;
      }
      if (def.type === 'many2one') {
        const target = findRec(db, def.comodel, v);
        if (!target) {
          return `${def.string}: ${models[def.comodel]?.label ?? def.comodel} #${v} does not exist`;
        }
        if (!visibleTo(new Set([childCompany]), def.comodel, target, db)) {
          return `${def.string}: selected record belongs to another company`;
        }
        if (ctx?.companies && !visibleTo(ctx.companies, def.comodel, target, db)) {
          return `${def.string}: no access to this company's record`;
        }
      }
    }
  }
  return null;
}

/** Build a synthetic field descriptor from a property definition for rendering, sorting, grouping, and exporting. */
export function propertyFieldDescriptor(def, childRec = null, db = null) {
  const base = {
    type: def.type,
    label: def.string,
    custom: true,
  };
  if (def.type === 'selection') base.options = def.selection ?? [];
  if (def.type === 'tags') base.tags = def.tags ?? [];
  if (def.type === 'many2one') {
    base.relation = def.comodel;
    base.domain = (candidate, rec = childRec, currentDb = db) => {
      const company = rec?.company_id ?? currentDb?.settings?.current_company_id ?? 1;
      return visibleTo(new Set([company]), def.comodel, candidate, currentDb);
    };
  }
  return base;
}

/** Value of a synthetic property list column for `rec` (null when not defined by `rec`'s current parent). */
export function propertyColumnValue(db, model, propFieldName, propKey, rec) {
  const defs = parentPropertyDefinitions(db, model, propFieldName, rec);
  if (!defs.some((d) => d.name === propKey)) return null;
  const val = rec?.[propFieldName]?.[propKey];
  return val === undefined ? null : val;
}

/** Build virtual list/export field descriptors (`<propField>.<key>`) for all properties defined across parent records. */
export function propertyListFields(db, model) {
  const propFields = propertyFieldsOf(model);
  if (!propFields.length || !db) return {};
  const allowedCompanies = db.settings?.allowed_company_ids?.length
    ? new Set(db.settings.allowed_company_ids)
    : null;
  const out = {};
  for (const [propFieldName, f] of propFields) {
    const parentModel = models[model]?.fields?.[f.definition_record]?.relation;
    if (!parentModel) continue;
    const parents = allModelRecs(db, parentModel)
      .filter((p) => p.active !== false && (!allowedCompanies || visibleTo(allowedCompanies, parentModel, p, db)));
    for (const parent of parents) {
      const defs = Array.isArray(parent[f.definition_record_field]) ? parent[f.definition_record_field] : [];
      for (const def of defs) {
        const colKey = `${propFieldName}.${def.name}`;
        if (out[colKey]) continue;
        out[colKey] = {
          ...propertyFieldDescriptor(def, null, db),
          optional: 'hide',
          propertyField: propFieldName,
          propertyKey: def.name,
          compute: (rec, currentDb) => propertyColumnValue(currentDb, model, propFieldName, def.name, rec),
        };
      }
    }
  }
  return out;
}

/** Optional list column keys for `model`'s properties. */
export const propertyOptionalColumns = (db, model) => Object.keys(propertyListFields(db, model));

/** Search-panel filter groups for boolean and selection properties on `model`. */
export function propertyFilters(db, model) {
  const fields = propertyListFields(db, model);
  const groups = [];
  for (const [colKey, f] of Object.entries(fields)) {
    if (f.type === 'boolean') {
      groups.push([{
        id: `prop:${colKey}`,
        label: f.label,
        fn: (r, currentDb) => f.compute(r, currentDb ?? db) === true,
      }]);
    } else if (f.type === 'selection' && Array.isArray(f.options) && f.options.length) {
      groups.push(f.options.map(([optKey, optLabel]) => ({
        id: `prop:${colKey}:${optKey}`,
        label: `${f.label}: ${optLabel}`,
        fn: (r, currentDb) => f.compute(r, currentDb ?? db) === optKey,
      })));
    }
  }
  return groups;
}

/** Searchable text for all currently defined properties on `rec`. */
export function propertySearchText(db, model, fieldName, rec) {
  const defs = parentPropertyDefinitions(db, model, fieldName, rec);
  const props = rec?.[fieldName];
  if (!defs.length || !isPlain(props)) return '';
  const parts = [];
  for (const def of defs) {
    const val = props[def.name];
    if (val === null || val === undefined || val === '') continue;
    if (def.type === 'boolean') {
      if (val === true) parts.push(def.string);
    } else if (def.type === 'selection') {
      const optLabel = def.selection?.find((o) => o[0] === val)?.[1];
      parts.push(val);
      if (optLabel) parts.push(optLabel);
    } else if (def.type === 'many2one') {
      const target = findRec(db, def.comodel, val);
      if (target) parts.push(`${target.name ?? ''} ${target.display_name ?? ''}`.trim());
    } else if (def.type === 'tags') {
      if (Array.isArray(val) && val.length) parts.push(val.join(' '));
    } else if (def.type === 'float') {
      parts.push(Number.isFinite(Number(val)) ? `${val} ${Number(val).toFixed(2)}` : String(val));
    } else {
      parts.push(String(val));
    }
  }
  return parts.join(' ');
}

/** Human-readable summary of active properties for display/export of the properties field itself. */
export function formatPropertiesSummary(db, field, value, rec) {
  if (!isPlain(value) || !db || !field || !rec) return '';
  let defs = [];
  for (const [mName, mDef] of Object.entries(models)) {
    const match = Object.entries(mDef.fields ?? {}).find(([, f]) => f === field || (f.type === 'properties' && f.definition_record === field.definition_record && f.definition_record_field === field.definition_record_field));
    if (match) {
      defs = parentPropertyDefinitions(db, mName, match[0], rec);
      break;
    }
  }
  if (!defs.length) return '';
  const parts = [];
  for (const def of defs) {
    const v = value[def.name];
    if (v === null || v === undefined || v === '') continue;
    let shown;
    if (def.type === 'boolean') shown = v ? 'Yes' : 'No';
    else if (def.type === 'selection') shown = def.selection?.find((o) => o[0] === v)?.[1] ?? v;
    else if (def.type === 'many2one') {
      const target = findRec(db, def.comodel, v);
      shown = target?.display_name ?? target?.name ?? `#${v}`;
    } else if (def.type === 'tags') {
      if (!Array.isArray(v) || !v.length) continue;
      shown = v.join(', ');
    } else {
      shown = String(v);
    }
    parts.push(`${def.string}: ${shown}`);
  }
  return parts.join(', ');
}

/** Check if any `properties` or `properties_definition` field on `records` points to `targetModel` in `dropIds`. */
export function propertyReferencesTarget(db, sourceModel, rec, targetModel, dropIds) {
  for (const [fieldName] of propertyFieldsOf(sourceModel)) {
    const props = rec?.[fieldName];
    if (!isPlain(props)) continue;
    const defs = parentPropertyDefinitions(db, sourceModel, fieldName, rec);
    for (const def of defs) {
      if (def.type === 'many2one' && def.comodel === targetModel && dropIds.has(props[def.name])) {
        return true;
      }
    }
  }
  for (const [fieldName] of propertyDefFieldsOf(sourceModel)) {
    const defs = rec?.[fieldName];
    if (!Array.isArray(defs)) continue;
    for (const def of defs) {
      if (def?.type === 'many2one' && def.comodel === targetModel && dropIds.has(def.default)) {
        return true;
      }
    }
  }
  return false;
}

/** Remap many2one defaults inside a `properties_definition` list. */
export function remapPropertyDefinitions(defs, remapped) {
  if (!Array.isArray(defs)) return defs;
  return defs.map((def) => {
    if (def?.type === 'many2one' && Number.isInteger(def.default) && remapped?.[def.comodel]?.[def.default]) {
      return { ...def, default: remapped[def.comodel][def.default] };
    }
    return def;
  });
}

/** Remap many2one property values using the resolved parent's definitions. */
export function remapPropertyValues(defs, values, remapped) {
  if (!isPlain(values) || !Array.isArray(defs)) return values;
  const byName = new Map(defs.map((d) => [d.name, d]));
  let changed = false;
  const out = { ...values };
  for (const [k, v] of Object.entries(values)) {
    const def = byName.get(k);
    if (def?.type === 'many2one' && Number.isInteger(v) && remapped?.[def.comodel]?.[v]) {
      out[k] = remapped[def.comodel][v];
      changed = true;
    }
  }
  return changed ? out : values;
}

/** Non-readonly registered models available as many2one targets in property definitions. */
export function comodelChoices() {
  return Object.entries(models)
    .filter(([, def]) => def && !def.readonly && def.label)
    .map(([name, def]) => [name, def.label])
    .sort((a, b) => a[1].localeCompare(b[1]));
}
