import { models } from '../models/index.js';
import { currentCompany } from '../models/company.js';
import { nextId, read } from '../orm.js';
import { onchangePropertiesForParent, prepareCreateProperties } from '../properties.js';

/** Resolve values for the new-record form in the same order as the action context. */
export function newDefaults(db, model, leaf, params, rel) {
  const def = models[model];
  const fromUrl = Object.fromEntries(
    [...params].filter(([k]) => k.startsWith('default_') && def.fields[k.slice(8)]).map(([k, v]) => [k.slice(8), v]),
  );
  const context = { ...leaf.defaults, ...(rel ? { [rel.field]: rel.id } : {}), ...fromUrl };
  if (model === 'account.move' && context.move_type === 'entry' && rel?.field === 'journal_id' && context.company_id == null) {
    const journalId = Number(context.journal_id);
    const journal = Number.isInteger(journalId) ? read(db, 'account.journal', journalId) : null;
    if (journal && journal.type === 'general' && journal.active !== false && journal.company_id != null) {
      const journalCompanyId = Number(journal.company_id);
      const allowed = db?.settings?.allowed_company_ids;
      const isAllowed = Array.isArray(allowed)
        ? allowed.map(Number).includes(journalCompanyId)
        : journalCompanyId === Number(currentCompany(db));
      if (isAllowed) {
        context.company_id = journalCompanyId;
      }
    }
  }
  return prepareCreateProperties(db, model, { ...(def.defaults?.(nextId(db, model), db) ?? {}), ...(def.createDefaults?.(db, context) ?? {}), ...context }, context);
}

/** Apply the same field onchange used by the form before saving. */
export function changeFormValue(model, base, changes, key, value, db, stageExplicit, editedFields) {
  if (editedFields instanceof Set) editedFields.add(key);
  const prev = { ...base, ...changes };
  const next = { ...changes, [key]: value };
  const extra = models[model].onchange?.({ ...base, ...next }, key, db, { stageExplicit, previous: prev, editedFields }) ?? {};
  const combined = { ...next, ...extra };
  const propExtra = onchangePropertiesForParent(db, model, prev, { ...base, ...combined }, [key, ...Object.keys(extra)], models[model]?.fields?.[key]?.type === 'properties' ? { [key]: value } : {});
  return { ...combined, ...propExtra };
}
