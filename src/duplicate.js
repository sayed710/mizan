import { models } from './models/index.js';
import { fieldReadonly } from './field-metadata.js';
import { parentPropertyDefinitions, prunePropertyValues } from './properties.js';
import { moveDate, recordLockDate } from './models/finance.js';
import { addDays, today } from './models/common.js';
import { taxSnapshotField } from './models/purchase-order-control.js';
import { accountCode, accountCompanyIds, activeDbCompanyId, codeForUniqueness, explicitAccountCode, hasNonEmptyCodeMap, rootCompanyId } from './models/account-company.js';
import { isRewardLine } from './models/loyalty.js';

const ACCOUNT_CODE_NUMBER_REGEX = /^(.*?)(\d*)(\D*?)$/;

function searchNewAccountCode(db, startCode, companyId, cache = new Set([startCode])) {
  if (!startCode) return startCode;
  const accounts = db?.records?.['account.account'] ?? [];
  const isAvailable = (candidate) => {
    if (cache.has(candidate)) return false;
    return !accounts.some((acc) => {
      const ids = accountCompanyIds(acc);
      if (companyId == null) {
        return ids.length === 0 && (acc.code === candidate);
      }
      if (ids.length === 0) {
        return hasNonEmptyCodeMap(acc) && codeForUniqueness(db, acc, companyId) === candidate;
      }
      return ids.some((cid) => cid === companyId && codeForUniqueness(db, acc, cid) === candidate);
    });
  };
  if (isAvailable(startCode)) return startCode;
  const [, startStr = '', digitsStr = '', endStr = ''] = ACCOUNT_CODE_NUMBER_REGEX.exec(startCode) ?? [];
  if (digitsStr !== '') {
    const d = digitsStr.length;
    const n = Number(digitsStr);
    const limit = Math.min(10 ** d, n + accounts.length + cache.size + 1000);
    for (let num = n + 1; num < limit; num += 1) {
      const candidate = `${startStr}${String(num).padStart(d, '0')}${endStr}`;
      if (isAvailable(candidate)) return candidate;
    }
  }
  for (let num = 0; num < 99; num += 1) {
    const candidate = `${startCode}.copy${num ? num + 1 : ''}`;
    if (isAvailable(candidate)) return candidate;
  }
  throw new Error('Cannot generate an unused account code.');
}

// Readonly fields are left to the model defaults unless the field is marked `copy: true` (it defines what the record is).
const editable = (fields, vals, target) => Object.fromEntries(Object.entries(vals).filter(([k]) => fields[k]?.copy !== false && (!fieldReadonly(fields[k], target) || fields[k]?.copy)));
/** A copied order line keeps the taxes stored on it, which are read-only: without them its totals, or its tax check, would differ. */
const copyLine = (model, fields, line) => ({
  ...editable(fields, line, line),
  ...(['sale.order', 'purchase.order'].includes(model) ? Object.fromEntries(Object.entries(line).filter(([k]) => taxSnapshotField(k))) : {}),
});
const generated = { 'mrp.production': ['workorders', 'move_raw'], 'maintenance.request': ['stage', 'stage_id', 'kanban_state', 'close_date'], 'sale.order': ['loyalty_uses'] };

/** Values for a copy of `rec`: readonly and workflow fields are left out so the model defaults apply, as on a new record. */
export function duplicateValues(model, rec, db = null) {
  const def = models[model];
  if (def.duplicate === false) throw new Error(`${def.label} cannot be duplicated; use its payment workflow`);
  const excluded = new Set(model === 'account.move' && rec.move_type !== 'entry' ? ['line_ids'] : generated[model] ?? []);
  const { id: _id, ...vals } = rec;
  const target = { ...(def.defaults ? def.defaults(0) : {}), ...vals, state: 'draft' };
  const kept = Object.fromEntries(Object.entries(editable(def.fields, vals, target))
    .filter(([k]) => k !== def.form?.statusbar && !excluded.has(k))
    .map(([k, v]) => {
      if (def.fields[k]?.type === 'one2many' && Array.isArray(v)) {
        // Odoo sale_loyalty: a copied order gets no reward lines, which would discount it without using the code again.
        const rows = model === 'sale.order' && k === 'order_line' ? v.filter((line) => !isRewardLine(line)) : v;
        return [k, rows.map((line) => copyLine(model, def.fields[k].fields ?? {}, line))];
      }
      if (def.fields[k]?.type === 'properties' && v && typeof v === 'object') {
        const cloned = structuredClone(v);
        if (!db) return [k, cloned];
        const defs = parentPropertyDefinitions(db, model, k, rec);
        return [k, prunePropertyValues(defs, cloned)];
      }
      if (def.fields[k]?.type === 'properties_definition' && Array.isArray(v)) {
        return [k, structuredClone(v)];
      }
      return [k, v];
    }));
  if (model === 'account.account' && db) {
    const companies = accountCompanyIds(rec);
    const hasMap = Boolean(rec.code_by_company && Object.keys(rec.code_by_company).length > 0);
    if (companies.length > 1 || hasMap) {
      const mappedCompanies = Object.keys(rec.code_by_company ?? {}).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
      const targetCompanies = companies.length > 0 ? companies : mappedCompanies;
      const orderedCompanies = [
        ...targetCompanies.filter((cid) => rootCompanyId(db, cid) === cid),
        ...targetCompanies.filter((cid) => rootCompanyId(db, cid) !== cid),
      ];
      const nextMap = {};
      for (const cid of orderedCompanies) {
        const direct = rec.code_by_company?.[String(cid)];
        const hasDirect = direct != null && direct !== '';
        const rootId = rootCompanyId(db, cid);
        if (!hasDirect && rootId !== cid && Object.hasOwn(nextMap, String(rootId))) {
          const rootCode = nextMap[String(rootId)];
          const resolved = searchNewAccountCode(db, rootCode, cid, new Set());
          if (resolved !== rootCode) nextMap[String(cid)] = resolved;
          continue;
        }
        const startCode = (hasDirect ? String(direct) : explicitAccountCode(db, rec, cid))
          ?? explicitAccountCode(db, rec, targetCompanies[0])
          ?? rec.code
          ?? '';
        if (!startCode) continue;
        nextMap[String(cid)] = searchNewAccountCode(db, startCode, cid, new Set([startCode]));
      }
      kept.code_by_company = nextMap;
      const activeCid = activeDbCompanyId(db);
      kept.code = accountCode(db, { ...kept, code_by_company: nextMap }, activeCid)
        || Object.values(nextMap).find(Boolean)
        || rec.code;
    } else if (rec.code) {
      kept.code = searchNewAccountCode(db, rec.code, companies[0] ?? null, new Set([rec.code]));
    }
  }
  if (model === 'account.move' && db) {
    const lock = recordLockDate(db, rec);
    const original = moveDate(rec);
    if (lock && original <= lock) {
      // The first open day: today, unless the lock covers today too.
      const date = [today(), addDays(lock, 1)].sort().at(-1);
      kept.date = date;
      if (rec.move_type === 'entry' && 'invoice_date' in kept) kept.invoice_date = date;
      // An automatic reversal keeps its distance from the entry, so it still falls after the new date.
      if (kept.reverse_date) kept.reverse_date = addDays(date, Math.round((Date.parse(kept.reverse_date) - Date.parse(original)) / 86400000));
    }
  }
  return def.fields.name && !fieldReadonly(def.fields.name, target) ? { ...kept, name: `${rec.name ?? ''} (copy)` } : kept;
}
