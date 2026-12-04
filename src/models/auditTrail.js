// Complete Audit Trail collection, lock-date filtering, and CSV export across financial models.
import { read, formatTrackingChange } from '../orm.js';
import { toCsv } from '../csv.js';
import { scopeAuditRows } from '../companyView.js';
import { auditSummary } from '../audit.js';
import { models } from '../registry.js';
import { AUDIT_MODELS, LOCK_DATE_FIELDS, auditedPartnerIds, isAuditedPartner, isAuditTrackingMessage } from './auditRules.js';

export { AUDIT_MODELS, LOCK_DATE_FIELDS, auditedPartnerIds, isAuditedPartner, isAuditTrackingMessage };

/** True when `date` falls within the inclusive `[period.from, period.to]` bounds. */
const inPeriod = (date, period) => (!period?.from || String(date ?? '').slice(0, 10) >= period.from)
  && (!period?.to || String(date ?? '').slice(0, 10) <= period.to);

/** Old/new display values and summary for a server-logged change; line collections get per-line detail. */
const changeDetailOf = (db, model, key, oldVal, newVal) => {
  const field = fieldLabelOf(model, key);
  if (
    model === 'account.account'
    && key === 'tag_ids'
    && (oldVal === null || Array.isArray(oldVal))
    && (newVal === null || Array.isArray(newVal))
  ) {
    const formatTags = (ids) => (ids?.length ? ids.map((id) => recordTitleOf(db, 'account.account.tag', id)).join(', ') : '—');
    const oldValue = formatTags(oldVal);
    const newValue = formatTags(newVal);
    return { oldValue, newValue, body: `${field}: ${oldValue} → ${newValue}` };
  }
  if ((newVal && typeof newVal === 'object') || Array.isArray(oldVal)) {
    const d = formatTrackingChange(db, model, key, oldVal, newVal);
    if (d && d.new_value !== 'updated') {
      return {
        oldValue: d.old_value || '—',
        newValue: d.new_value || '—',
        body: d.body,
      };
    }
  }
  const a = shownValue(oldVal);
  const b = shownValue(newVal);
  return {
    oldValue: a,
    newValue: b,
    body: `${field}: ${a} → ${b}`,
  };
};

/** Format a tracked field value for audit-trail display. */
const shownValue = (v) => (v === null || v === undefined || v === '' ? '—' : typeof v === 'object' ? JSON.stringify(v).slice(0, 60) : String(v));

/** Display label for field `key` on `model`, falling back to the raw key. */
const fieldLabelOf = (model, key) => models[model]?.fields?.[key]?.label ?? key;

/** Display title for a record referenced by an audit entry. */
const recordTitleOf = (db, model, id) => {
  const rec = read(db, model, id);
  return rec?.name ?? rec?.code ?? `#${id}`;
};

/**
 * Collect all matching Audit Trail rows without any 500-row cap, normalizing server audit entries
 * or local tracking messages into `{ id, model, res_id, recordName, field, oldValue, newValue, body, author, date }`.
 */
export function collectAuditTrailRows(db, sourceDb, period, serverLog = null, filters = {}) {
  const auditedDb = db ?? sourceDb;
  const auditedCompanies = new Set(
    (auditedDb?.records?.['res.company'] ?? [])
      .filter((c) => c?.audit_trail === true)
      .map((c) => c.id),
  );
  const isRestrictedRow = (model, resId, raw) => {
    if (!auditedCompanies.size) return false;
    if (model === 'res.company') return auditedCompanies.has(resId);
    if (model === 'res.partner') {
      if (isAuditedPartner(auditedDb, resId)) return true;
      if (raw?.audited !== true) return false;
      if (Array.isArray(raw.company_ids) && raw.company_ids.length) {
        return raw.company_ids.some((id) => auditedCompanies.has(id));
      }
      return !raw.company_id || auditedCompanies.has(raw.company_id);
    }
    const rec = read(auditedDb, model, resId);
    const cid = rec?.company_id ?? raw?.company_id ?? 1;
    return auditedCompanies.has(cid);
  };

  const groupRows = (rows) => {
    const mode = filters.groupBy;
    if (!mode || mode === 'none') return rows;
    const buckets = new Map();
    for (const r of rows) {
      const key = mode === 'date'
        ? (String(r.date ?? '').slice(0, 10) || '—')
        : `${r.model}:${r.res_id}`;
      const label = mode === 'date'
        ? key
        : (r.recordName ?? `#${r.res_id}`);
      if (!buckets.has(key)) buckets.set(key, { key, label, rows: [] });
      buckets.get(key).rows.push(r);
    }
    const grouped = [];
    for (const { key, label, rows: items } of buckets.values()) {
      for (const r of items) grouped.push({ ...r, groupKey: key, groupLabel: label, groupCount: items.length });
    }
    return grouped;
  };

  const matchRow = (r) => {
    if (filters.user) {
      const u = String(filters.user).trim().toLowerCase();
      if (u && !String(r.author ?? '').toLowerCase().includes(u)) return false;
    }
    if (filters.model && r.model !== filters.model) return false;
    if (filters.record != null && filters.record !== '') {
      const rec = String(filters.record).trim();
      const recClean = rec.replace(/^#/, '');
      if (rec && String(r.res_id) !== rec && String(r.res_id) !== recClean && !String(r.recordName ?? '').toLowerCase().includes(rec.toLowerCase())) return false;
    }
    if (filters.field) {
      const f = String(filters.field).trim().toLowerCase();
      if (f) {
        const match = String(r.fieldKey ?? '').toLowerCase().includes(f)
          || String(r.field ?? '').toLowerCase().includes(f)
          || String(r.body ?? '').toLowerCase().includes(f)
          || String(r.oldValue ?? '').toLowerCase().includes(f)
          || String(r.newValue ?? '').toLowerCase().includes(f);
        if (!match) return false;
      }
    }
    return true;
  };

  if (serverLog !== null) {
    if (!Array.isArray(serverLog)) return [];
    const scoped = scopeAuditRows(sourceDb, serverLog).filter(
      (e) => AUDIT_MODELS.includes(e.model)
        && (e.model !== 'res.partner' || e.audited === true || isAuditedPartner(auditedDb, e.res_id))
        && (!filters.restricted || isRestrictedRow(e.model, e.res_id, e))
        && inPeriod(e.at, period),
    );
    const rows = [];
    for (const e of scoped) {
      const recordName = recordTitleOf(db, e.model, e.res_id);
      const entries = Object.entries(e.changes ?? {});
      if (e.model === 'res.company') {
        const lockChanges = entries.filter(([k]) => LOCK_DATE_FIELDS.includes(k));
        for (const [k, [oldVal, newVal]] of lockChanges) {
          const field = fieldLabelOf(e.model, k);
          const { oldValue, newValue, body } = changeDetailOf(db, e.model, k, oldVal, newVal);
          const row = {
            id: `${e.id}:${k}`,
            model: e.model,
            res_id: e.res_id,
            recordName,
            fieldKey: k,
            field,
            oldValue,
            newValue,
            body,
            author: e.actor,
            date: e.at,
          };
          if (matchRow(row)) rows.push(row);
        }
        continue;
      }
      if (e.action === 'write' && entries.length) {
        for (const [k, [oldVal, newVal]] of entries) {
          const field = fieldLabelOf(e.model, k);
          const { oldValue, newValue, body } = changeDetailOf(db, e.model, k, oldVal, newVal);
          const row = {
            id: `${e.id}:${k}`,
            model: e.model,
            res_id: e.res_id,
            recordName,
            fieldKey: k,
            field,
            oldValue,
            newValue,
            body,
            author: e.actor,
            date: e.at,
          };
          if (matchRow(row)) rows.push(row);
        }
      } else {
        const body = auditSummary(e);
        const row = {
          id: e.id,
          model: e.model,
          res_id: e.res_id,
          recordName,
          field: e.action === 'create' ? 'Created' : e.action === 'delete' ? 'Deleted' : '',
          oldValue: '',
          newValue: body,
          body,
          author: e.actor,
          date: e.at,
        };
        if (matchRow(row)) rows.push(row);
      }
    }
    return groupRows(rows);
  }

  return groupRows(
    (db.messages ?? [])
      .filter((m) => isAuditTrackingMessage(m, auditedDb) && (!filters.restricted || isRestrictedRow(m.model, m.res_id, m)) && inPeriod(m.date, period))
      .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
      .map((m) => ({
        id: m.id,
        model: m.model,
        res_id: m.res_id,
        recordName: recordTitleOf(db, m.model, m.res_id),
        fieldKey: m.field ?? '',
        field: m.field ? fieldLabelOf(m.model, m.field) : '',
        oldValue: m.old_value ?? '',
        newValue: m.new_value ?? (m.field ? '' : (m.body ?? '')),
        body: m.body,
        author: m.author,
        date: m.date,
      }))
      .filter(matchRow),
  );
}

/** Build RFC 4180 CSV text for ALL matching Audit Trail rows, preserving group labels and counts when grouped. */
export function auditTrailToCsv(rows) {
  const list = rows ?? [];
  const grouped = list.some((r) => r?.groupKey != null);
  return toCsv([
    grouped
      ? ['Group', 'Group Count', 'Record', 'Model', 'Field', 'Old Value', 'New Value', 'Summary', 'Author', 'Date']
      : ['Record', 'Model', 'Field', 'Old Value', 'New Value', 'Summary', 'Author', 'Date'],
    ...list.map((r) => [
      ...(grouped ? [r.groupLabel ?? '', r.groupCount ?? ''] : []),
      r.recordName ?? `#${r.res_id}`,
      r.model ?? '',
      r.field ?? '',
      r.oldValue ?? '',
      r.newValue ?? '',
      r.body ?? '',
      r.author ?? '',
      String(r.date ?? '').slice(0, 19).replace('T', ' '),
    ]),
  ]);
}
