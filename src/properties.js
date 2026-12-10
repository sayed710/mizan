// Generic Odoo-style Properties / PropertiesDefinition support.
import { models } from './registry.js';
import { recordReadableBy, visibleTo } from './company-visibility.js';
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

const hasModel = (model) => typeof model === 'string' && Object.hasOwn(models, model);

const findRec = (db, model, id) => {
  if (!db?.records || !hasModel(model) || id == null || id === '' || id === false) return null;
  const list = models[model].records ? models[model].records(db) : (db.records[model] ?? []);
  return list.find((r) => r.id === id) ?? null;
};

const allModelRecs = (db, model) => (hasModel(model) && models[model].records ? models[model].records(db) : (db?.records?.[model] ?? []));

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
      if (typeof raw.comodel !== 'string' || !hasModel(raw.comodel) || models[raw.comodel].readonly) {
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
export const propertyFieldsOf = (model) => (hasModel(model) ? Object.entries(models[model].fields ?? {}).filter(([, f]) => f?.type === 'properties') : []);

/** Declared `properties_definition` fields on `model`. */
export const propertyDefFieldsOf = (model) => (hasModel(model) ? Object.entries(models[model].fields ?? {}).filter(([, f]) => f?.type === 'properties_definition') : []);

/** Definitions array from the parent record referenced by `rec[field.definition_record]`. */
export function parentPropertyDefinitions(db, model, fieldName, rec) {
  const fields = hasModel(model) ? models[model].fields : null;
  const field = fields?.[fieldName];
  if (!field || field.type !== 'properties' || !rec || !db) return [];
  const parentField = fields[field.definition_record];
  if (!parentField?.relation) return [];
  const parentId = rec[field.definition_record];
  if (parentId == null || parentId === '' || parentId === false) return [];
  const parent = findRec(db, parentField.relation, parentId);
  const defs = parent?.[field.definition_record_field];
  return Array.isArray(defs) ? defs.filter((d) => isPlain(d) && typeof d.name === 'string' && typeof d.type === 'string') : [];
}

/** Validate one property value against its current definition (and comodel existence/company visibility when `db` is given); returns null when empty or incompatible. */
export function compatiblePropertyValue(def, value, db = null, companyId = null) {
  if (!isPlain(def) || value === null || value === undefined || value === '') return null;
  if (def.type === 'boolean') return typeof value === 'boolean' ? value : null;
  let cleaned;
  try {
    cleaned = cleanPropertySingleValue(def, value);
  } catch {
    return null;
  }
  if (cleaned === null || cleaned === undefined || cleaned === '') return null;
  if (def.type === 'many2one' && db) {
    const target = findRec(db, def.comodel, cleaned);
    if (!target) return null;
    if (companyId != null && !visibleTo(new Set([companyId]), def.comodel, target, db)) return null;
  }
  return cleaned;
}

/** Keep only keys defined in `defs` whose values are explicitly cleared (`null`/`false`) or pass validation for their definition. */
export function prunePropertyValues(defs, values, db = null, companyId = null) {
  if (!isPlain(values)) return {};
  const byName = new Map((Array.isArray(defs) ? defs : []).filter((d) => isPlain(d) && typeof d.name === 'string').map((d) => [d.name, d]));
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    const def = byName.get(k);
    if (!def || v === undefined) continue;
    if (v === null) {
      out[k] = null;
      continue;
    }
    if (def.type === 'boolean' && v === false) {
      out[k] = false;
      continue;
    }
    const compatible = compatiblePropertyValue(def, v, db, companyId);
    if (compatible !== null) out[k] = compatible;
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

/** Populate missing property defaults when creating a record with a parent; explicitly cleared keys (`null`/`false`) stay cleared. */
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
      const merged = { ...existing };
      let changed = false;
      for (const [k, v] of Object.entries(defaults)) {
        if (!Object.hasOwn(merged, k) || merged[k] === undefined) {
          merged[k] = v;
          changed = true;
        }
      }
      if (changed) {
        out = out === rec ? { ...rec } : out;
        out[fieldName] = merged;
      }
    }
  }
  return out;
}

/** Update properties when a parent link changes via onchange (dropping undefined/incompatible keys and applying new defaults). */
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
    const kept = prunePropertyValues(defs, nextRec?.[propField], db, nextRec?.company_id ?? 1);
    const defaults = propertyDefaultValues(db, model, propField, nextRec);
    const merged = { ...defaults, ...kept };
    out[propField] = merged;
  }
  return out;
}

/**
 * Drop stale property keys (deleted from parent or incompatible with current type/selection/tags/comodel; with `checkTargets`, also targets missing from `db`) when a write leaves `propField` untouched.
 * Explicit writes to `propField` are left intact so the guard rejects invalid keys.
 */
export function finalizeWriteProperties(db, model, recordOrClean, before, explicitVals = null, { checkTargets = false, originalDb = db } = {}) {
  const propFields = propertyFieldsOf(model);
  if (!propFields.length || !before || !db) return recordOrClean;
  let out = recordOrClean;
  for (const [propField, f] of propFields) {
    if (explicitVals && propField in explicitVals) continue;
    const mergedParent = out[f.definition_record] !== undefined ? out[f.definition_record] : before[f.definition_record];
    const currentProps = propField in out ? out[propField] : before[propField];
    if (!isPlain(currentProps) || !Object.keys(currentProps).length) continue;
    const mergedRec = { ...before, ...out, [f.definition_record]: mergedParent };
    const defs = parentPropertyDefinitions(db, model, propField, mergedRec);
    const storedDefs = new Map(parentPropertyDefinitions(originalDb, model, propField, before).map((d) => [d.name, d]));
    const relationshipChanged = defs.some((d) => d.type === 'many2one' && storedDefs.get(d.name)?.comodel !== d.comodel);
    // Only the server (full database) may judge a target missing; a caller's filtered snapshot must not erase links it cannot see.
    const pruned = checkTargets && mergedParent === before[f.definition_record] && !relationshipChanged ? prunePropertyValues(defs, currentProps, db, mergedRec.company_id ?? 1) : prunePropertyValues(defs, currentProps);
    if (JSON.stringify(pruned) === JSON.stringify(currentProps)) continue;
    out = out === recordOrClean ? { ...recordOrClean } : out;
    out[propField] = pruned;
  }
  return out;
}

/**
 * Server side: when an incoming record omits a stored many2one property key (or clears the map to null) whose
 * target the caller cannot read, keep the stored value so routine edits or filtered clients cannot erase hidden links.
 * Explicit clears (`{ [key]: null }`) or changes to that key are preserved as submitted.
 */
export function keepOmittedPropertyValues(db, model, before, rec, ctx = null) {
  if (!before || !db) return rec;
  let out = rec;
  for (const [propField, field] of propertyFieldsOf(model)) {
    const stored = before[propField];
    const incoming = out[propField];
    if (!isPlain(stored)) continue;
    if (incoming !== null && incoming !== undefined && !isPlain(incoming)) continue;
    const mergedRec = { ...before, ...out };
    if ((before[field.definition_record] ?? null) !== (mergedRec[field.definition_record] ?? null)) continue;
    const defs = new Map(parentPropertyDefinitions(db, model, propField, mergedRec).map((d) => [d.name, d]));
    const incomingMap = isPlain(incoming) ? incoming : {};
    const kept = {};
    for (const [k, v] of Object.entries(stored)) {
      if (Object.hasOwn(incomingMap, k) || !defs.has(k)) continue;
      const def = defs.get(k);
      if (def.type !== 'many2one') continue;
      const valid = compatiblePropertyValue(def, v, db, mergedRec.company_id ?? 1);
      if (valid === null) continue;
      const target = findRec(db, def.comodel, valid);
      if (ctx && recordReadableBy(ctx, def.comodel, target, db)) continue;
      kept[k] = valid;
    }
    if (!Object.keys(kept).length) continue;
    out = out === rec ? { ...rec } : out;
    out[propField] = { ...incomingMap, ...kept };
  }
  return out;
}

/** Server side: drop stored many2one links whose target no longer exists in the full database (never judged on a caller's filtered view). */
export function dropMissingStoredLinks(db, model, before, rec, originalDb = db) {
  if (!before || !db) return rec;
  let out = rec;
  for (const [propField, field] of propertyFieldsOf(model)) {
    const stored = before[propField];
    const incoming = out[propField];
    if (!isPlain(stored) || !isPlain(incoming)) continue;
    if ((before[field.definition_record] ?? null) !== (({ ...before, ...out })[field.definition_record] ?? null)) continue;
    const storedDefs = new Map(parentPropertyDefinitions(originalDb, model, propField, before).map((d) => [d.name, d]));
    const defs = new Map(parentPropertyDefinitions(db, model, propField, { ...before, ...out }).map((d) => [d.name, d]));
    const missing = Object.keys(incoming).filter((k) => {
      const def = defs.get(k);
      return def?.type === 'many2one' && storedDefs.get(k)?.comodel === def.comodel && storedDefs.get(k)?.type === 'many2one' && incoming[k] === stored[k] && incoming[k] != null && !findRec(db, def.comodel, incoming[k]);
    });
    if (!missing.length) continue;
    out = out === rec ? { ...rec } : out;
    out[propField] = Object.fromEntries(Object.entries(incoming).filter(([k]) => !missing.includes(k)));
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
  const readableModels = ctx?.readable ?? (ctx?.allowed ?? null);
  for (const [fieldName, field] of propertyDefFieldsOf(model)) {
    const raw = after?.[fieldName];
    if (raw === null || raw === undefined) continue;
    let defs;
    try {
      defs = cleanPropertyDefinitions(raw, `${model}.${fieldName}`);
    } catch (e) {
      return e.message;
    }
    const defsChanged = !before || JSON.stringify(before[fieldName] ?? null) !== JSON.stringify(raw ?? null);
    const parentCompanies = parentCompanySet(model, after);
    const companiesChanged = !before || JSON.stringify(parentCompanySet(model, before)) !== JSON.stringify(parentCompanies);
    if (!defsChanged && !companiesChanged) {
      void field;
      continue;
    }
    for (const def of defs ?? []) {
      if (def.type === 'many2one') {
        if (defsChanged && ((readableModels && !readableModels.has(def.comodel)) || ctx?.uninstalled?.has(def.comodel))) {
          return `${def.string}: no access to model ${models[def.comodel]?.label ?? def.comodel}`;
        }
        if (def.default != null) {
          const target = findRec(db, def.comodel, def.default);
          if (!recordReadableBy(ctx, def.comodel, target, db)) {
            return `${def.string}: ${models[def.comodel]?.label ?? def.comodel} #${def.default} does not exist`;
          }
          if (parentCompanies && !parentCompanies.every((cid) => visibleTo(new Set([cid]), def.comodel, target, db))) {
            return `${def.string}: default record belongs to another company`;
          }
        }
      }
    }
    void field;
  }

  for (const [fieldName, field] of propertyFieldsOf(model)) {
    const raw = after?.[fieldName];
    if (raw === null || raw === undefined) continue;
    if (!isPlain(raw)) return `Invalid value for ${field.label ?? fieldName}`;
    // Company changes also require validating retained links against the destination.
    const propsChanged = !before || JSON.stringify(before[fieldName] ?? null) !== JSON.stringify(raw ?? null);
    const parentChanged = !before || (before[field.definition_record] ?? null) !== (after[field.definition_record] ?? null);
    const companyChanged = !before || (before.company_id ?? 1) !== (after.company_id ?? 1);
    const storedDefs = new Map(parentPropertyDefinitions(ctx?.originalDb ?? db, model, fieldName, before).map((d) => [d.name, d]));
    const incomingDefs = parentPropertyDefinitions(db, model, fieldName, after);
    const relationshipChanged = incomingDefs.some((d) => d.type === 'many2one' && storedDefs.get(d.name)?.comodel !== d.comodel);
    if (!propsChanged && !parentChanged && !companyChanged && !relationshipChanged) continue;

    try {
      cleanPropertyValues(raw, `${model}.${fieldName}`);
    } catch (e) {
      return e.message;
    }
    const entries = Object.entries(raw);
    if (!entries.length) continue;

    const parentField = hasModel(model) ? models[model].fields?.[field.definition_record] : null;
    const parentId = after[field.definition_record];
    if (parentId == null || parentId === '' || parentId === false) {
      return `Invalid properties on ${field.label ?? fieldName}: no parent record selected`;
    }
    const parent = parentField?.relation ? findRec(db, parentField.relation, parentId) : null;
    if (!recordReadableBy(ctx, parentField.relation, parent, db)) {
      return `${parentField?.label ?? field.definition_record}: ${models[parentField?.relation]?.label ?? parentField?.relation} #${parentId} does not exist`;
    }
    const defs = Array.isArray(parent[field.definition_record_field])
      ? parent[field.definition_record_field].filter((d) => isPlain(d) && typeof d.name === 'string')
      : [];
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
      // A link kept from before may point at a record this caller cannot see; only changed links are checked.
      const unchangedLink = !parentChanged && !companyChanged && before && storedDefs.get(k)?.type === def.type && storedDefs.get(k)?.comodel === def.comodel && JSON.stringify(before[fieldName]?.[k] ?? null) === JSON.stringify(v);
      if (def.type === 'many2one' && !unchangedLink) {
        const target = findRec(db, def.comodel, v);
        if (!recordReadableBy(ctx, def.comodel, target, db)) {
          return `${def.string}: ${models[def.comodel]?.label ?? def.comodel} #${v} does not exist`;
        }
        if (!visibleTo(new Set([childCompany]), def.comodel, target, db)) {
          return `${def.string}: selected record belongs to another company`;
        }
      }
    }
  }
  return null;
}

/** Build a synthetic field descriptor from a property definition for rendering, sorting, grouping, and exporting. */
export function propertyFieldDescriptor(def, childRec = null, db = null, recordModel = null) {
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
      const isAccount = recordModel === 'account.account'
        || (rec && !('company_id' in rec) && ('company_ids' in rec || 'code_by_company' in rec));
      if (isAccount) {
        const ids = accountCompanyIds(rec);
        if (!ids.length) return true;
        return ids.every((cid) => visibleTo(new Set([cid]), def.comodel, candidate, currentDb));
      }
      if (recordModel === 'account.journal' && rec && (rec.company_id == null || rec.company_id === false)) return true;
      const company = rec?.company_id ?? currentDb?.settings?.current_company_id ?? 1;
      return visibleTo(new Set([company]), def.comodel, candidate, currentDb);
    };
  }
  return base;
}

/** Canonical column key for a property definition (`<propField>.<key>:<type>[:<comodel>]`). */
export function propertyColumnKey(propFieldName, def) {
  return def?.type === 'many2one'
    ? `${propFieldName}.${def.name}:${def.type}:${def.comodel}`
    : `${propFieldName}.${def.name}:${def.type}`;
}

/** True when `key` is a valid synthetic property column/group-by key for `model`. */
export function isValidPropertyColumnKey(model, key) {
  if (typeof key !== 'string') return false;
  for (const [propFieldName] of propertyFieldsOf(model)) {
    const prefix = `${propFieldName}.`;
    if (!key.startsWith(prefix)) continue;
    const parts = key.slice(prefix.length).split(':');
    if (parts.length < 1 || parts.length > 3) return false;
    const [propKey, type, comodel] = parts;
    if (!PROPERTY_KEY_RE.test(propKey)) return false;
    if (type === undefined) return true;
    if (!PROPERTY_TYPES.includes(type)) return false;
    if (type === 'many2one') return Boolean(comodel && hasModel(comodel));
    return comodel === undefined;
  }
  return false;
}

/** Value of a synthetic property list column for `rec` (null when not defined or incompatible on `rec`'s current parent). */
export function propertyColumnValue(db, model, propFieldName, propKey, rec, expectedType = null, expectedComodel = null) {
  const defs = parentPropertyDefinitions(db, model, propFieldName, rec);
  const def = defs.find((d) => d.name === propKey);
  if (!def) return null;
  if (expectedType && def.type !== expectedType) return null;
  if (expectedComodel && def.comodel !== expectedComodel) return null;
  return compatiblePropertyValue(def, rec?.[propFieldName]?.[propKey], db, rec?.company_id ?? 1);
}

/** Build virtual list/export field descriptors (`<propField>.<key>:<type>[:<comodel>]`) for all properties defined across parent records. */
export function propertyListFields(db, model) {
  const propFields = propertyFieldsOf(model);
  if (!propFields.length || !db) return {};
  const allowedCompanies = db.settings?.allowed_company_ids?.length
    ? new Set(db.settings.allowed_company_ids)
    : null;
  const out = {};
  for (const [propFieldName, f] of propFields) {
    const parentModel = hasModel(model) ? models[model].fields?.[f.definition_record]?.relation : null;
    if (!parentModel) continue;
    const parents = allModelRecs(db, parentModel)
      .filter((p) => p && p.active !== false && (!allowedCompanies || visibleTo(allowedCompanies, parentModel, p, db)));
    for (const parent of parents) {
      const defs = Array.isArray(parent[f.definition_record_field]) ? parent[f.definition_record_field] : [];
      for (const def of defs) {
        if (!isPlain(def) || typeof def.name !== 'string' || !PROPERTY_TYPES.includes(def.type)) continue;
        if (def.type === 'many2one' && !hasModel(def.comodel)) continue;
        const colKey = propertyColumnKey(propFieldName, def);
        if (out[colKey]) {
          if (def.type === 'selection' && Array.isArray(def.selection)) {
            const seenOpts = new Set((out[colKey].options ?? []).map((o) => o[0]));
            const extraOpts = def.selection.filter((o) => Array.isArray(o) && !seenOpts.has(o[0]));
            if (extraOpts.length) out[colKey] = { ...out[colKey], options: [...(out[colKey].options ?? []), ...extraOpts] };
          } else if (def.type === 'tags' && Array.isArray(def.tags)) {
            out[colKey] = { ...out[colKey], tags: [...new Set([...(out[colKey].tags ?? []), ...def.tags])] };
          }
          continue;
        }
        out[colKey] = {
          ...propertyFieldDescriptor(def, null, db, model),
          optional: 'hide',
          model,
          propertyField: propFieldName,
          propertyKey: def.name,
          expectedType: def.type,
          ...(def.type === 'many2one' ? { expectedComodel: def.comodel } : {}),
          compute: (rec, currentDb) => propertyColumnValue(
            currentDb,
            model,
            propFieldName,
            def.name,
            rec,
            def.type,
            def.type === 'many2one' ? def.comodel : null,
          ),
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

/** Searchable text for all currently defined compatible properties on `rec`. */
export function propertySearchText(db, model, fieldName, rec) {
  const defs = parentPropertyDefinitions(db, model, fieldName, rec);
  const props = rec?.[fieldName];
  if (!defs.length || !isPlain(props)) return '';
  const parts = [];
  for (const def of defs) {
    const val = compatiblePropertyValue(def, props[def.name], db, rec?.company_id ?? 1);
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
    const v = compatiblePropertyValue(def, value[def.name], db, rec?.company_id ?? 1);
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
      if (isPlain(def) && def.type === 'many2one' && def.comodel === targetModel && dropIds.has(def.default)) {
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
    if (isPlain(def) && def.type === 'many2one' && Number.isInteger(def.default) && remapped?.[def.comodel]?.[def.default]) {
      return { ...def, default: remapped[def.comodel][def.default] };
    }
    return def;
  });
}

/** Remap many2one property values using the resolved parent's definitions. */
export function remapPropertyValues(defs, values, remapped) {
  if (!isPlain(values) || !Array.isArray(defs)) return values;
  const byName = new Map(defs.filter((d) => isPlain(d) && typeof d.name === 'string').map((d) => [d.name, d]));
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
export function comodelChoices(readable = null, uninstalled = null) {
  return Object.entries(models)
    .filter(([name, def]) => def && !def.readonly && def.label && (!readable || readable.has(name)) && (!uninstalled || !uninstalled.has(name)))
    .map(([name, def]) => [name, def.label])
    .sort((a, b) => a[1].localeCompare(b[1]));
}
