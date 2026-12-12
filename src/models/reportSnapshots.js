import { create } from '../orm.js';
import { isReportAvailable } from './configurableReports.js';

const copy = (value) => JSON.parse(JSON.stringify(value));
const allowedCompany = (db, companyId, ctx) => {
  const ids = ctx?.companies ?? db.settings?.allowed_company_ids ?? [db.settings?.current_company_id ?? 1];
  return new Set(ids).has(companyId);
};

export function snapshotCompanies(snapshot) {
  const ids = snapshot.options?.companyIds;
  return Array.isArray(ids) && ids.length ? ids : [snapshot.company_id];
}

export function reportSnapshotsFor(db, reportId, companyId, ctx) {
  if (!allowedCompany(db, companyId, ctx)) return [];
  return (db.records['account.report.snapshot'] ?? [])
    .filter((snapshot) => snapshot.report_id === reportId && snapshot.company_id === companyId
      && snapshotCompanies(snapshot).every((id) => allowedCompany(db, id, ctx)))
    .sort((a, b) => String(b.create_date).localeCompare(String(a.create_date)) || b.id - a.id);
}

function validTimestamp(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value ?? '');
  if (!match) return false;
  const [, year, month, day] = match;
  const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === `${year}-${month}-${day}`
    && Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now() + 300000;
}

function snapshotGuard(db, before, after, ctx) {
  const original = ctx?.originalDb ?? db;
  if (!String(after.name ?? '').trim()) return 'Name is required';
  const scope = snapshotCompanies(after);
  if (!allowedCompany(original, after.company_id, ctx) || !scope.every((id) => allowedCompany(original, id, ctx))) return 'No access to that company';
  if (before) {
    if (Object.keys({ ...before, ...after }).some((key) => key !== 'name' && JSON.stringify(before[key]) !== JSON.stringify(after[key]))) return 'Snapshots are immutable except for their name';
    return null;
  }
  const report = (original.records['account.report'] ?? []).find((item) => item.id === after.report_id);
  if (!report) return 'Select an existing report';
  if (!report.enable_snapshots) return 'Snapshots are disabled for this report';
  if (!after.options || typeof after.options !== 'object' || Array.isArray(after.options)
      || !(Array.isArray(after.lines) || (after.lines && Array.isArray(after.lines.rows) && Array.isArray(after.lines.headers) && Array.isArray(after.lines.exportRows)))) return 'Snapshot data is invalid';
  if (after.options.companyIds != null && (!Array.isArray(after.options.companyIds) || !after.options.companyIds.length)) return 'Snapshot data is invalid';
  if (!scope.includes(after.company_id) || scope.some((id) => !Number.isSafeInteger(id) || !(original.records['res.company'] ?? []).some((company) => company.id === id))) return 'No access to that company';
  if (scope.some((id) => !isReportAvailable(original, report, id))) return 'Report is not available for this company';
  if (after.create_uid !== (ctx?.login ?? 'local')) return 'Snapshot author must be the current user';
  if (!validTimestamp(after.create_date)) return 'Snapshot date must be a valid timestamp';
  if (after.options.date_from && after.options.date_to && after.options.date_from > after.options.date_to) return 'Start date must not be after end date';
  return null;
}

/** Preserve the visible cells and the structural metadata used by the report layout. */
export function structuredSnapshotLines(exportRows, reportRows = [], translate = (value) => value, displayRows = null) {
  const metadata = new Map();
  for (const line of reportRows) {
    metadata.set(String(translate(line.name ?? '')), { code: line.code ?? '', level: Number(line.depth) || 0, strong: Boolean(line.strong) });
    for (const account of line.accountRows ?? []) {
      const label = `${account.account?.code ?? ''} ${account.account?.name ?? ''}`.trim();
      if (label) metadata.set(label, { code: account.account?.code ?? '', strong: false });
    }
  }
  return {
    headers: displayRows?.[0] ?? exportRows[0] ?? [],
    ...(displayRows ? { displayFormatted: true } : {}),
    rows: exportRows.slice(1).map((cells, index) => {
      const raw = String(cells[0] ?? '');
      const label = raw.trimStart();
      const info = metadata.get(label) ?? {};
      return { label, code: info.code ?? '', level: info.level ?? Math.floor((raw.length - label.length) / 2), strong: Boolean(info.strong), cells: (displayRows?.[index + 1] ?? cells).slice(1) };
    }),
    exportRows,
  };
}

/** Read old array snapshots without changing their immutable contents. */
export function snapshotTableData(lines) {
  if (!Array.isArray(lines)) return lines;
  if (!lines.length || Array.isArray(lines[0])) return structuredSnapshotLines(lines);
  const rows = lines.map((line) => ({ label: line.name ?? line.label ?? '', code: line.code ?? '', level: line.depth ?? line.level ?? 0, strong: Boolean(line.strong), cells: line.values ?? line.cells ?? [] }));
  const headers = ['Report Lines'];
  return { headers, rows, exportRows: [headers, ...rows.map((row) => [row.label, ...row.cells])] };
}

export function createReportSnapshot(db, report, data, options, ctx = {}) {
  const companyId = options.company_id ?? db.settings?.current_company_id ?? 1;
  const current = (db.records['account.report'] ?? []).find((item) => item.id === report?.id);
  return create(db, 'account.report.snapshot', {
    report_id: report?.id, name: options.name ?? `${current?.name ?? ''} ${options.date_to ?? ''}`.trim(),
    company_id: companyId, date_from: options.date_from ?? '', date_to: options.date_to ?? '',
    options: copy(options), lines: copy(data), currency_id: options.currency_id ?? null,
    create_uid: ctx.login ?? 'local', create_date: new Date().toISOString(),
  }, ctx);
}

export const reportSnapshotModels = {
  'account.report.snapshot': {
    label: 'Report Snapshots',
    fields: {
      report_id: { type: 'many2one', relation: 'account.report', label: 'Report', required: true },
      name: { type: 'char', label: 'Name', required: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      date_from: { type: 'date', label: 'Start Date' }, date_to: { type: 'date', label: 'End Date' },
      options: { type: 'json', label: 'Options', required: true }, lines: { type: 'json', label: 'Report Lines', required: true },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' },
      create_uid: { type: 'char', label: 'Created By', required: true }, create_date: { type: 'datetime', label: 'Created on', required: true },
    },
    guard: snapshotGuard,
    protectDelete: (db, snapshot, _staged, ctx) => snapshotCompanies(snapshot).every((id) => allowedCompany(db, id, ctx)) && allowedCompany(db, snapshot.company_id, ctx) ? null : 'No access to that company',
    list: ['name', 'report_id', 'company_id', 'date_from', 'date_to', 'create_uid', 'create_date'],
    form: { title: 'name', groups: [['report_id', 'company_id', 'date_from', 'date_to', 'create_uid', 'create_date']] },
  },
};
