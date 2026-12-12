import { test } from 'node:test';
import { register } from 'node:module';
import { setupDom, find, waitFor } from './test-support/dom.js';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { create, read, unlink, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { createReportSnapshot, reportSnapshotsFor, structuredSnapshotLines, reportSnapshotModels } from './models/reportSnapshots.js';
import { snapshotReportTable } from '../server/reportTables.js';
import { renderReportPdf } from '../server/reportPdf.js';
import { visibleTo } from './company-visibility.js';
import { configurableReport } from './models/configurableReports.js';
import { postMove } from './models/accounting.js';
import { postEntry } from './models/ledger.js';
import { createCompany } from './models/company.js';

const ctx = { login: 'alice', companies: new Set([1]) };
function fixture() {
  const created = create(seed(), 'account.report', { name: 'Snapshot report', company_id: 1, enable_snapshots: true });
  return { db: created.db, report: read(created.db, 'account.report', created.id) };
}
const options = { company_id: 1, date_from: '2026-01-01', date_to: '2026-12-31', periods: [{ from: '2025-01-01', to: '2025-12-31' }], budgetIds: [3] };
const rows = [['Report Lines', '2026'], ['Revenue', 100]];

test('snapshot freezes rows and options and sync accepts the same creation', () => {
  const { db, report } = fixture();
  const input = structuredClone(rows);
  const opts = structuredClone(options);
  const result = createReportSnapshot(db, report, input, opts, ctx);
  input[1][1] = 200; opts.budgetIds.push(4);
  const snapshot = read(result.db, 'account.report.snapshot', result.id);
  assert.equal(snapshot.lines[1][1], 100);
  assert.deepEqual(snapshot.options.budgetIds, [3]);
  const synced = applyDiff(db, diffDb(db, result.db), ctx);
  assert.deepEqual(read(synced, 'account.report.snapshot', result.id).lines, snapshot.lines);
});

test('immutable snapshots survive disabling, allow rename and block report deletion', () => {
  const { db, report } = fixture();
  const result = createReportSnapshot(db, report, rows, options, ctx);
  const disabled = write(result.db, 'account.report', report.id, { enable_snapshots: false });
  assert.equal(reportSnapshotsFor(disabled, report.id, 1, ctx).length, 1);
  assert.throws(() => createReportSnapshot(disabled, report, rows, options, ctx), /disabled/i);
  assert.throws(() => write(disabled, 'account.report.snapshot', result.id, { lines: [] }, ctx), /immutable/i);
  const renamed = write(disabled, 'account.report.snapshot', result.id, { name: 'Renamed' }, ctx);
  assert.equal(read(renamed, 'account.report.snapshot', result.id).name, 'Renamed');
  assert.throws(() => unlink(renamed, 'account.report', [report.id]), /snapshots/i);
  assert.doesNotThrow(() => unlink(renamed, 'account.report.snapshot', [result.id], ctx));
});

test('company and author are validated against stored state in local and sync paths', () => {
  const { db, report } = fixture();
  assert.throws(() => createReportSnapshot(db, report, rows, { ...options, company_id: 2 }, ctx), /company/i);
  const saved = createReportSnapshot(db, report, rows, options, ctx);
  assert.deepEqual(reportSnapshotsFor(saved.db, report.id, 2, ctx), []);
  const forged = { ...saved.db, records: { ...saved.db.records, 'account.report.snapshot': [{ ...read(saved.db, 'account.report.snapshot', saved.id), create_uid: 'bob' }] } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), /author/i);
  const tampered = { ...saved.db, records: { ...saved.db.records, 'account.report.snapshot': [{ ...read(saved.db, 'account.report.snapshot', saved.id), options: { ...options, budgetIds: [9] } }] } };
  assert.throws(() => applyDiff(saved.db, diffDb(saved.db, tampered), ctx), /immutable/i);
});

test('posted invoice and reclassification change live results without changing saved rows', () => {
  let db = seed();
  const created = create(db, 'account.report', { name: 'Income snapshot', company_id: 1, enable_snapshots: true, line_ids: [{ code: 'REV', name: 'Revenue', formula: '4', sequence: 10 }] });
  db = created.db;
  const report = read(db, 'account.report', created.id);
  const period = { from: '2090-01-01', to: '2090-12-31' };
  const current = () => configurableReport(db, report, period).rows;
  const before = current();
  const saved = createReportSnapshot(db, report, before, { ...options, date_from: period.from, date_to: period.to }, ctx);
  db = saved.db;
  const journal = db.records['account.journal'].find((item) => item.type === 'sale' && (item.company_id ?? 1) === 1);
  const income = db.records['account.account'].find((item) => item.account_type === 'income' && (item.company_id ?? 1) === 1);
  const invoice = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, journal_id: journal.id, invoice_date: '2090-03-01', date: '2090-03-01', company_id: 1, invoice_line_ids: [{ name: 'Snapshot invoice', account_id: income.id, qty: 1, price_unit: 100, tax_ids: [] }] });
  db = postMove(invoice.db, invoice.id);
  assert.notDeepEqual(current().map((row) => row.values), before.map((row) => row.values));
  assert.deepEqual(read(db, 'account.report.snapshot', saved.id).lines, before);
  const afterInvoice = current().map((row) => row.values);
  db = postEntry(db, { journal: 'MISC', company: 1, date: '2090-04-01', lines: [{ account: income.id, debit: 25 }, { account: '301000', credit: 25 }] }).db;
  assert.notDeepEqual(current().map((row) => row.values), afterInvoice);
  assert.deepEqual(read(db, 'account.report.snapshot', saved.id).lines, before);
});

test('company isolation and all key guards also apply to incoming diffs', () => {
  const base = createCompany(seed(), { name: 'Second company' });
  let db = { ...base.db, settings: { ...base.db.settings, allowed_company_ids: [1, base.id] } };
  const reportResult = create(db, 'account.report', { name: 'Second report', company_id: base.id, enable_snapshots: true });
  db = reportResult.db;
  const report = read(db, 'account.report', reportResult.id);
  const secondCtx = { login: 'alice', companies: new Set([base.id]) };
  const created = createReportSnapshot(db, report, rows, { ...options, company_id: base.id }, secondCtx);
  assert.equal(reportSnapshotsFor(created.db, report.id, base.id, ctx).length, 0);
  assert.throws(() => createReportSnapshot(db, report, rows, { ...options, company_id: base.id }, ctx), /company/i);
  assert.throws(() => applyDiff(db, diffDb(db, created.db), ctx), /company/i);
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, created.db), secondCtx));
  const disabled = write(db, 'account.report', report.id, { enable_snapshots: false });
  const forged = { ...disabled, records: { ...disabled.records, 'account.report.snapshot': created.db.records['account.report.snapshot'] } };
  assert.throws(() => applyDiff(disabled, diffDb(disabled, forged), secondCtx), /disabled/i);
  const rename = write(created.db, 'account.report.snapshot', created.id, { name: 'New name' }, secondCtx);
  assert.equal(read(applyDiff(created.db, diffDb(created.db, rename), secondCtx), 'account.report.snapshot', created.id).name, 'New name');
  const changed = { ...created.db, records: { ...created.db.records, 'account.report.snapshot': created.db.records['account.report.snapshot'].map((item) => ({ ...item, lines: [['changed']] })) } };
  assert.throws(() => applyDiff(created.db, diffDb(created.db, changed), secondCtx), /immutable/i);
  const deletedReport = { ...created.db, records: { ...created.db.records, 'account.report': created.db.records['account.report'].filter((item) => item.id !== report.id) } };
  assert.throws(() => applyDiff(created.db, diffDb(created.db, deletedReport), secondCtx), /snapshots/i);
});

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
test('snapshot UI saves, opens frozen rows and returns to the live report', async () => {
  const { makeEl } = setupDom();
  let confirmDelete = false;
  globalThis.window = Object.assign(new EventTarget(), { scrollTo() {}, confirm: () => confirmDelete, HTMLIFrameElement: class {} });
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  globalThis.location = { hash: '#/accounting/configurable-report-view' };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  await initStore();
  const { db, report } = fixture();
  await React.act(async () => commit(db));
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  const host = makeEl('div'); host.ownerDocument = document;
  const root = createRoot(host);
  const button = (label) => find(host, (node) => node.tagName === 'BUTTON' && node.textContent === label);
  const click = (label) => { const node = button(label); return node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))].onClick(); };
  try {
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { id: report.id })));
    await waitFor(React, () => Boolean(button('Save Snapshot')));
    await React.act(async () => click('Save Snapshot'));
    await waitFor(React, () => (getDb().records['account.report.snapshot'] ?? []).length === 1);
    await React.act(async () => click('Snapshots'));
    const { formatDate, display } = await import('./ui.jsx');
    const savedSnapshot = getDb().records['account.report.snapshot'][0];
    assert.ok(host.textContent.includes(display(getDb(), { type: 'datetime' }, savedSnapshot.create_date)));
    assert.ok(host.textContent.includes(formatDate(savedSnapshot.date_to)));
    await React.act(async () => click('Open'));
    assert.ok(host.textContent.includes('Back to live report'));
    assert.ok(host.textContent.includes('Snapshot:'));
    const nameInput = find(host, (node) => node.tagName === 'INPUT' && node.getAttribute('aria-label') === 'Name');
    const inputProps = nameInput[Object.keys(nameInput).find((key) => key.startsWith('__reactProps$'))];
    await React.act(async () => inputProps.onChange({ target: { value: 'Renamed snapshot' } }));
    await React.act(async () => click('Save'));
    assert.equal(getDb().records['account.report.snapshot'][0].name, 'Renamed snapshot');
    await React.act(async () => click('Back to live report'));
    assert.ok(button('Save Snapshot'));
    await React.act(async () => click('Delete'));
    assert.equal(getDb().records['account.report.snapshot'].length, 1);
    confirmDelete = true;
    await React.act(async () => click('Delete'));
    assert.equal(getDb().records['account.report.snapshot'].length, 0);
  } finally { await React.act(async () => root.unmount()); }
});

test('consolidated snapshots require every company locally and through sync', () => {
  const branch = createCompany(seed(), { name: 'Consolidated company' });
  const both = { login: 'alice', companies: new Set([1, branch.id]) };
  const created = create(branch.db, 'account.report', { name: 'Consolidated', company_id: 1, enable_snapshots: true });
  const db = created.db;
  const report = read(db, 'account.report', created.id);
  const opts = { ...options, company_id: branch.id, companyIds: [1, branch.id] };
  const saved = createReportSnapshot(db, report, rows, opts, both);
  const snapshot = read(saved.db, 'account.report.snapshot', saved.id);
  assert.equal(snapshot.company_id, branch.id);
  assert.equal(reportSnapshotsFor(saved.db, report.id, branch.id, both).length, 1);
  assert.equal(reportSnapshotsFor(saved.db, report.id, branch.id, { login: 'alice', companies: new Set([branch.id]) }).length, 0);
  assert.equal(visibleTo(new Set([branch.id]), 'account.report.snapshot', snapshot, saved.db), false);
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, saved.db), both));
  const restricted = { login: 'alice', companies: new Set([branch.id]) };
  assert.throws(() => createReportSnapshot(db, report, rows, opts, restricted), /company/i);
  assert.throws(() => applyDiff(db, diffDb(db, saved.db), restricted), /company/i);
  const wrongScope = { ...opts, company_id: branch.id, companyIds: [1] };
  assert.throws(() => createReportSnapshot(db, report, rows, wrongScope, both), /company/i);
});

test('snapshot name, timestamp and period are validated locally and by sync', () => {
  const { db, report } = fixture();
  const valid = createReportSnapshot(db, report, rows, options, ctx);
  const stored = read(valid.db, 'account.report.snapshot', valid.id);
  const variants = [
    [{ name: '   ' }, /Name is required/i],
    [{ create_date: 'not-a-date' }, /timestamp|Invalid value/i],
    [{ create_date: '2026-02-30T12:00:00Z' }, /timestamp|Invalid value/i],
    [{ create_date: new Date(Date.now() + 360000).toISOString() }, /timestamp|Invalid value/i],
    [{ options: { ...options, date_from: '2027-01-01', date_to: '2026-01-01' } }, /Start date/i],
  ];
  for (const [changes, expected] of variants) {
    const record = { ...stored, ...changes };
    assert.throws(() => create(db, 'account.report.snapshot', record, ctx), expected);
    const forged = { ...valid.db, records: { ...valid.db.records, 'account.report.snapshot': [record] } };
    assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), expected);
  }
  assert.throws(() => write(valid.db, 'account.report.snapshot', valid.id, { name: '  ' }, ctx), /Name is required/i);
  const blank = { ...valid.db, records: { ...valid.db.records, 'account.report.snapshot': [{ ...stored, name: ' ' }] } };
  assert.throws(() => applyDiff(valid.db, diffDb(valid.db, blank), ctx), /Name is required/i);
});

test('structured rows, export cells and PDF table remain frozen after a refund', async () => {
  let db = seed();
  const created = create(db, 'account.report', { name: 'Refund report', company_id: 1, enable_snapshots: true, line_ids: [{ code: 'REV', name: 'Revenue', formula: '4', sequence: 10, strong: true }] });
  db = created.db;
  const report = read(db, 'account.report', created.id);
  const period = { from: '2091-01-01', to: '2091-12-31' };
  const before = configurableReport(db, report, period).rows;
  const exportRows = [['Report Lines', '2091'], ...before.map((line) => [line.name, ...line.values])];
  const frozen = structuredSnapshotLines(exportRows, before);
  const saved = createReportSnapshot(db, report, frozen, { ...options, date_from: period.from, date_to: period.to }, ctx);
  db = saved.db;
  const journal = db.records['account.journal'].find((item) => item.type === 'sale' && (item.company_id ?? 1) === 1);
  const income = db.records['account.account'].find((item) => item.account_type === 'income' && (item.company_id ?? 1) === 1);
  const refund = create(db, 'account.move', { move_type: 'out_refund', partner_id: 1, journal_id: journal.id, invoice_date: '2091-03-01', date: '2091-03-01', company_id: 1, invoice_line_ids: [{ name: 'Refund', account_id: income.id, qty: 1, price_unit: 50, tax_ids: [] }] });
  db = postMove(refund.db, refund.id);
  assert.notDeepEqual(configurableReport(db, report, period).rows.map((line) => line.values), before.map((line) => line.values));
  const snapshot = read(db, 'account.report.snapshot', saved.id);
  assert.deepEqual(snapshot.lines, frozen);
  assert.deepEqual(snapshot.lines.exportRows, exportRows);
  assert.equal(snapshot.lines.rows[0].code, 'REV');
  assert.equal(snapshot.lines.rows[0].strong, true);
  const table = snapshotReportTable(snapshot, { name: 'Company' });
  assert.deepEqual(table.columns.map((column) => column.label), frozen.headers);
  assert.deepEqual(table.rows[0].cells, [frozen.rows[0].label, ...frozen.rows[0].cells]);
  assert.equal(table.rows[0].kind, 'total');
  const pdf = await renderReportPdf(table);
  assert.equal(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(snapshotReportTable({ ...snapshot, lines: exportRows }, null).rows[0].cells, exportRows[1]);
});

test('snapshot display cells match live currency formatting while exports stay numeric and legacy rows format on display', async () => {
  const { makeEl } = setupDom();
  globalThis.window = Object.assign(new EventTarget(), { scrollTo() {}, HTMLIFrameElement: class {} });
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const { SnapshotView } = await import('./views/SnapshotView.jsx');
  const { money, display } = await import('./ui.jsx');
  const { db, report } = fixture();
  const currency = read(db, 'res.currency', 1);
  const row = { name: 'Revenue', code: 'REV', depth: 0, strong: true, values: [8400], accountRows: [] };
  const data = { rows: [row], headers: ['Balance'], columnMeta: [{ figure_type: 'monetary' }], unitLabel: '.$', rawHeaders: true };
  const exports = configurableReportExportRows(data, new Set(), 'decimals');
  const visible = configurableReportExportRows(data, new Set(), 'decimals', { displayCells: true, currency });
  const expected = money(8400, currency.name, currency, { negativeFormat: 'minus' });
  assert.equal(exports[1][1], 8400);
  assert.equal(visible[1][1], expected);
  assert.equal(visible[0][1], 'Balance');
  const lines = structuredSnapshotLines(exports, [row], (value) => value, visible);
  assert.equal(lines.rows[0].cells[0], expected);
  assert.equal(lines.exportRows[1][1], 8400);
  const snapshot = { id: 42, report_id: report.id, company_id: 1, currency_id: 1, name: 'Frozen', create_uid: 'alice', create_date: '2026-06-10T09:15:00Z', options: {}, lines };
  const host = makeEl('div'); host.ownerDocument = document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(SnapshotView, { snapshot, db, onBack() {} })));
    assert.ok(host.textContent.includes(expected));
    const amountHeader = find(host, (node) => node.tagName === 'TH' && node.textContent === 'Balance');
    const headerProps = amountHeader[Object.keys(amountHeader).find((key) => key.startsWith('__reactProps$'))];
    assert.equal(headerProps.className, 'num');
    const banner = find(host, (node) => node.tagName === 'P' && node.textContent.includes('Snapshot:'));
    const bannerProps = banner[Object.keys(banner).find((key) => key.startsWith('__reactProps$'))];
    assert.equal(bannerProps.style.paddingInline, 16);
    assert.ok(host.textContent.includes(display(db, { type: 'datetime' }, snapshot.create_date)));
    assert.ok(!host.textContent.includes('Balance (.$)'));
    const old = { ...snapshot, lines: exports };
    await React.act(async () => root.render(React.createElement(SnapshotView, { snapshot: old, db, onBack() {} })));
    assert.ok(host.textContent.includes(expected));
    assert.ok(!host.textContent.includes('Balance (.$)'));
  } finally { await React.act(async () => root.unmount()); }
});

test('malformed structured snapshot rows are rejected locally and by sync', () => {
  const { db, report } = fixture();
  const valid = createReportSnapshot(db, report, structuredSnapshotLines(rows), options, ctx);
  const stored = read(valid.db, 'account.report.snapshot', valid.id);
  for (const lines of [
    { headers: ['Line', 'Value'], rows: [{ label: 'Bad' }], exportRows: rows },
    { headers: ['Line', {}], rows: [{ label: 'Bad', cells: [1] }], exportRows: rows },
    { headers: ['Line', 'Value'], rows: [{ label: 'Bad', cells: [{}] }], exportRows: rows },
  ]) {
    const record = { ...stored, lines };
    assert.throws(() => create(db, 'account.report.snapshot', record, ctx), /invalid/i);
    const forged = { ...valid.db, records: { ...valid.db.records, 'account.report.snapshot': [record] } };
    assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), /invalid/i);
  }
});

test('legacy object snapshot headers retain every balance', () => {
  const table = snapshotReportTable({ name: 'Old', lines: [{ name: 'Revenue', values: [12, 34] }] }, null);
  assert.equal(table.columns.length, 3);
  assert.deepEqual(table.rows[0].cells, ['Revenue', 12, 34]);
});

test('report and snapshots can be deleted together in a synchronized change', () => {
  const { db, report } = fixture();
  const saved = createReportSnapshot(db, report, rows, options, ctx);
  const withoutSnapshot = unlink(saved.db, 'account.report.snapshot', [saved.id], ctx);
  const withoutBoth = unlink(withoutSnapshot, 'account.report', [report.id], ctx);
  assert.doesNotThrow(() => applyDiff(saved.db, diffDb(saved.db, withoutBoth), ctx));
});

test('snapshot PDF preserves its frozen rounding unit', () => {
  for (const unitLabel of ['k$', 'M$']) {
    const table = snapshotReportTable({ name: 'Scaled', date_from: '2026-01-01', date_to: '2026-12-31', options: { unitLabel }, lines: structuredSnapshotLines(rows) }, null);
    assert.ok(table.subtitle.includes(unitLabel));
    assert.equal(table.rows[0].cells[1], 100);
  }
});

test('duplicate labels retain metadata by occurrence', () => {
  const data = structuredSnapshotLines([['Line', 'Value'], ['Same', 1], ['  Same', 2]], [
    { name: 'Same', code: 'FIRST', depth: 0, strong: true },
    { name: 'Same', code: 'SECOND', depth: 1, strong: false },
  ]);
  assert.deepEqual(data.rows.map(({ code, level, strong }) => [code, level, strong]), [['FIRST', 0, true], ['SECOND', 1, false]]);
});

test('snapshot PDF scope accepts matching single and consolidated requests only', async () => {
  const { snapshotPdfScopeMatches } = await import('../server/reportTables.js');
  const snapshot = { company_id: 1, options: { companyIds: [1, 2] } };
  assert.equal(snapshotPdfScopeMatches(snapshot, 1, null, [1, 2]), true);
  assert.equal(snapshotPdfScopeMatches(snapshot, null, [2, 1], [1, 2]), true);
  assert.equal(snapshotPdfScopeMatches(snapshot, null, [1], [1, 2]), false);
  assert.equal(snapshotPdfScopeMatches(snapshot, null, [1, 2], [1]), false);
});

test('aggregate availability follows presentation company, with access to all companies', () => {
  const second = createCompany(seed(), { name: 'Other country' });
  const countries = second.db.records['res.country'];
  const [countryA, countryB] = countries;
  const db0 = { ...second.db, records: { ...second.db.records, 'res.company': second.db.records['res.company'].map((c) => ({ ...c, country_id: c.id === second.id ? countryB.id : countryA.id })) } };
  const made = create(db0, 'account.report', { name: 'Country report', company_id: 1, enable_snapshots: true, availability_condition: 'country', country_id: countryA.id });
  const report = read(made.db, 'account.report', made.id);
  const both = { login: 'alice', companies: new Set([1, second.id]) };
  const saved = createReportSnapshot(made.db, report, rows, { ...options, companyIds: [1, second.id] }, both);
  assert.doesNotThrow(() => applyDiff(made.db, diffDb(made.db, saved.db), both));
  assert.throws(() => createReportSnapshot(made.db, report, rows, { ...options, companyIds: [1, second.id] }, ctx), /company/i);
  assert.throws(() => applyDiff(made.db, diffDb(made.db, saved.db), ctx), /company/i);
});

test('compact snapshots accept large tables and reject over-budget data in both paths', () => {
  const { db, report } = fixture();
  const headers = ['Report Lines', '2026', '2025'];
  const exports = [headers, ...Array.from({ length: 1400 }, (_, i) => [`Account ${i} ${'a'.repeat(60)}`, i, i + 1])];
  const compact = structuredSnapshotLines(exports, [], (v) => v, null, null, { compact: true });
  assert.equal(compact.exportRows, undefined);
  assert.ok(JSON.stringify(compact).length > 100000);
  const saved = createReportSnapshot(db, report, compact, options, ctx);
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, saved.db), ctx));
  const huge = { ...compact, rows: [{ label: 'x'.repeat(2000001), code: '', level: 0, strong: false, cells: [], rawCells: [] }] };
  assert.throws(() => createReportSnapshot(db, report, huge, options, ctx), /too large/i);
  const record = { ...read(saved.db, 'account.report.snapshot', saved.id), lines: huge };
  const forged = { ...saved.db, records: { ...saved.db.records, 'account.report.snapshot': [record] } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), /too large|Invalid value/i);
});

test('snapshot model opens an archived report through standalone route', () => {
  const { db, report } = fixture();
  const saved = createReportSnapshot(db, report, rows, options, ctx);
  const archived = write(saved.db, 'account.report', report.id, { active: false });
  const snapshot = read(archived, 'account.report.snapshot', saved.id);
  const action = reportSnapshotModels['account.report.snapshot'].form.buttons[0].run(archived, snapshot);
  assert.equal(action.go, `#/accounting/report-snapshot-view/${snapshot.id}`);
  assert.equal(reportSnapshotsFor(archived, report.id, 1, ctx).length, 1);
  const restored = write(archived, 'account.report', report.id, { active: true });
  const synced = applyDiff(archived, diffDb(archived, restored), ctx);
  assert.equal(reportSnapshotsFor(synced, report.id, 1, ctx).length, 1);
});


test('split snapshot table retains sides and deterministic export order', () => {
  const exported = [['Line', 'Value'], ['Left', 1], ['Right', 2]];
  const frozen = structuredSnapshotLines(exported, [], (v) => v, null, [
    { code: 'L', level: 0, strong: false, side: 'left' },
    { code: 'R', level: 0, strong: false, side: 'right' },
  ], { compact: true });
  const table = snapshotReportTable({ name: 'Split', lines: frozen }, null);
  assert.deepEqual(table.split.leftRows[0].cells, ['Left', 1]);
  assert.deepEqual(table.split.rightRows[0].cells, ['Right', 2]);
});

test('legacy snapshot periods label all value columns', async () => {
  const { snapshotTableData } = await import('./models/reportSnapshots.js');
  const legacy = [{ name: 'Revenue', values: [12, 34] }];
  const data = snapshotTableData(legacy, { periods: [{ label: 'Current' }, { label: 'Prior' }] });
  assert.deepEqual(data.headers, ['Report Lines', 'Current', 'Prior']);
  assert.deepEqual(snapshotReportTable({ name: 'Legacy', lines: legacy, options: { periods: [{ label: 'Current' }, { label: 'Prior' }] } }, null).columns.map((c) => c.label), data.headers);
});

test('legacy malformed rows are rejected locally and during sync', () => {
  const { db, report } = fixture();
  const saved = createReportSnapshot(db, report, rows, options, ctx);
  const stored = read(saved.db, 'account.report.snapshot', saved.id);
  for (const lines of [[{ name: { invalid: true }, values: [1] }], [{ name: 'x', values: [{}] }], [['x'], { name: 'y', values: [2] }]]) {
    const record = { ...stored, lines };
    assert.throws(() => create(db, 'account.report.snapshot', record, ctx), /invalid/i);
    const forged = { ...saved.db, records: { ...saved.db.records, 'account.report.snapshot': [record] } };
    assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), /invalid/i);
  }
});

test('standalone archived snapshot shows frozen unit and both print companies', async () => {
  const { makeEl } = setupDom();
  globalThis.window = Object.assign(new EventTarget(), { scrollTo() {}, print() {}, HTMLIFrameElement: class {} });
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { SnapshotPage } = await import('./views/SnapshotView.jsx');
  await initStore();
  const second = createCompany(seed(), { name: 'Snapshot Branch' });
  let db = { ...second.db, settings: { ...second.db.settings, allowed_company_ids: [1, second.id] } };
  const created = create(db, 'account.report', { name: 'Archived report', company_id: 1, enable_snapshots: true });
  db = created.db;
  const report = read(db, 'account.report', created.id);
  const saved = createReportSnapshot(db, report, structuredSnapshotLines(rows), { ...options, unitLabel: 'k$', companyIds: [1, second.id] }, { login: 'alice', companies: new Set([1, second.id]) });
  db = write(saved.db, 'account.report', report.id, { active: false });
  await React.act(async () => commit(db));
  const host = makeEl('div'); host.ownerDocument = document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(SnapshotPage, { id: saved.id })));
    assert.ok(host.textContent.includes('Revenue'));
    assert.ok(host.textContent.includes('k$'));
    const button = find(host, (node) => node.tagName === 'BUTTON' && node.textContent === 'Print');
    await React.act(async () => button[Object.keys(button).find((key) => key.startsWith('__reactProps$'))].onClick());
    assert.ok(host.textContent.includes('Snapshot Branch'));
    assert.ok(host.textContent.includes('k$'));
  } finally { await React.act(async () => root.unmount()); }
});

test('compact snapshot workbook preserves numeric-looking text and numeric cells', async () => {
  const { snapshotTableData } = await import('./models/reportSnapshots.js');
  const { buildXlsx, readXlsx } = await import('./xlsx.js');
  const lines = structuredSnapshotLines([['Line', 'Identifier', 'Balance'], ['Item', '123.00', 450]], [], (v) => v, null, null, { compact: true });
  const data = snapshotTableData(lines);
  const workbook = readXlsx(buildXlsx(data.exportRows, { columnTypes: ['text', 'text', 'number'] }));
  assert.equal(workbook.rows[1][1], '123.00');
  assert.equal(workbook.rows[1][2], 450);
});

test('custom report snapshots use the report presentation company', async () => {
  const { makeEl } = setupDom();
  globalThis.window = Object.assign(new EventTarget(), { scrollTo() {}, HTMLIFrameElement: class {} });
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  await initStore();
  const second = createCompany(seed(), { name: 'Presentation branch' });
  const base = { ...second.db, settings: { ...second.db.settings, current_company_id: 1, allowed_company_ids: [1, second.id] } };
  const created = create(base, 'account.report', { name: 'Branch report', company_id: second.id, enable_snapshots: true });
  await React.act(async () => commit(created.db));
  const host = makeEl('div'); host.ownerDocument = document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(ConfigurableReportPage, { id: created.id })));
    const button = find(host, (node) => node.tagName === 'BUTTON' && node.textContent === 'Save Snapshot');
    await React.act(async () => button[Object.keys(button).find((key) => key.startsWith('__reactProps$'))].onClick());
    const snapshot = getDb().records['account.report.snapshot'][0];
    assert.equal(snapshot.company_id, second.id);
    assert.ok(snapshot.options.companyIds.includes(second.id));
    assert.equal(reportSnapshotsFor(getDb(), created.id, second.id).length, 1);
    assert.equal(snapshotReportTable(snapshot, read(getDb(), 'res.company', snapshot.company_id)).company.name, 'Presentation branch');
  } finally { await React.act(async () => root.unmount()); }
});

test('expanded duplicate report and account labels preserve occurrence metadata', async () => {
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const accountRows = [{ account: { id: 1, code: '100', name: 'Shared' }, values: [2] }];
  const reportRows = [
    { name: 'Repeated', code: 'A', depth: 0, strong: true, foldable: true, accountRows, values: [1] },
    { name: 'Repeated', code: 'B', depth: 2, strong: false, foldable: true, accountRows, values: [3] },
  ];
  const meta = [];
  const table = configurableReportExportRows({ rows: reportRows, headers: ['Balance'] }, new Set(['A', 'B']), 'decimals', { rowMetadata: meta });
  const frozen = structuredSnapshotLines(table, reportRows, (v) => v, null, meta, { compact: true });
  assert.deepEqual(frozen.rows.map(({ code, level, strong }) => [code, level, strong]), [['A', 0, true], ['100', 1, false], ['B', 2, false], ['100', 3, false]]);
});

test('snapshot viewer renders split sections in frozen order', async () => {
  const { makeEl } = setupDom();
  globalThis.window = Object.assign(new EventTarget(), { scrollTo() {}, HTMLIFrameElement: class {} });
  document.createElementNS = (_namespace, tag) => document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { SnapshotView } = await import('./views/SnapshotView.jsx');
  const { db, report } = fixture();
  const lines = structuredSnapshotLines([['Line', 'Value'], ['Left', 1], ['Right', 2]], [], (v) => v, null, [{ side: 'left' }, { side: 'right' }], { compact: true });
  const snapshot = { id: 1, name: 'Split', report_id: report.id, company_id: 1, create_uid: 'alice', create_date: '2026-06-10T09:15:00Z', options: {}, lines };
  const host = makeEl('div'); host.ownerDocument = document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(SnapshotView, { snapshot, db, onBack() {} })));
    const grid = find(host, (node) => node.className === 'report-split-grid');
    assert.ok(grid);
    assert.equal(grid.childNodes.length, 2);
    assert.ok(grid.childNodes[0].textContent.includes('Left'));
    assert.ok(grid.childNodes[1].textContent.includes('Right'));
  } finally { await React.act(async () => root.unmount()); }
});


test('sparse snapshot tables exceeding PDF work limits are rejected locally, by sync, and on PDF export', () => {
  const { db, report } = fixture();
  const allowed = createReportSnapshot(db, report, rows, options, ctx);
  const stored = read(allowed.db, 'account.report.snapshot', allowed.id);
  const headers = ['Line', ...Array.from({ length: 200 }, (_, i) => `Column ${i}`)];
  const sparse = { headers, rows: Array.from({ length: 1100 }, (_, i) => ({ label: `Row ${i}`, cells: [] })) };
  const shapes = [sparse, [headers, ...sparse.rows.map((row) => [row.label])], sparse.rows.map((row, i) => ({ name: row.label, values: i === 0 ? Array(200).fill(0) : [] }))];
  for (const lines of shapes) {
    assert.ok(JSON.stringify(lines).length < 2000000);
    const record = { ...stored, lines };
    assert.throws(() => create(db, 'account.report.snapshot', record, ctx), /too large/i);
    const forged = { ...allowed.db, records: { ...allowed.db.records, 'account.report.snapshot': [record] } };
    assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), /too large/i);
    assert.throws(() => snapshotReportTable(record, null), /too large/i);
  }
});


test('snapshot work limit rejects excessive columns and permits a large ordinary PDF', async () => {
  const { db, report } = fixture();
  const wide = { headers: ['Line', ...Array.from({ length: 257 }, (_, i) => `Column ${i}`)], rows: [{ label: 'Row', cells: [] }] };
  assert.throws(() => createReportSnapshot(db, report, wide, options, ctx), /too large/i);
  const valid = createReportSnapshot(db, report, rows, options, ctx);
  const forged = { ...valid.db, records: { ...valid.db.records, 'account.report.snapshot': [{ ...read(valid.db, 'account.report.snapshot', valid.id), lines: wide }] } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), ctx), /too large/i);
  assert.throws(() => snapshotReportTable(read(forged, 'account.report.snapshot', valid.id), null), /too large/i);
  const normal = { headers: ['Line', 'Current', 'Prior'], rows: Array.from({ length: 1400 }, (_, i) => ({ label: `Account ${i}`, cells: [i, i + 1] })) };
  const saved = createReportSnapshot(db, report, normal, options, ctx);
  const synced = applyDiff(db, diffDb(db, saved.db), ctx);
  const table = snapshotReportTable(read(synced, 'account.report.snapshot', saved.id), null);
  assert.equal(table.rows.length, 1400);
  const pdf = await renderReportPdf(table);
  assert.equal(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-');
});


test('snapshot PDF bounds header text without altering stored structured or legacy snapshots', async () => {
  const longHeader = 'Snapshot header '.repeat(5000);
  const dataRows = Array.from({ length: 160 }, (_, i) => ({ label: `Row ${i}`, cells: [i] }));
  for (const lines of [
    { headers: ['Line', longHeader], rows: dataRows },
    [['Line', longHeader], ...dataRows.map((row) => [row.label, ...row.cells])],
    dataRows.map((row) => ({ name: row.label, values: row.cells })),
  ]) {
    const options = { periods: [{ label: longHeader }] };
    const before = structuredClone(lines);
    const table = snapshotReportTable({ name: 'Snapshot', lines, options }, null);
    assert.ok(table.columns[1].label.length <= 256);
    assert.deepEqual(lines, before);
    const pdf = await renderReportPdf(table);
    assert.equal(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-');
  }
});


test('PDF header wrapping is reused on every page in flat and split snapshots', async () => {
  const { createPdfBuilder } = await import('../server/pdfKit.js');
  const label = 'Unique snapshot header';
  const lines = { headers: ['Line', label], rows: Array.from({ length: 160 }, (_, i) => ({ label: `Row ${i}`, cells: [i] })) };
  for (const split of [false, true]) {
    const table = snapshotReportTable({ name: 'Snapshot', lines: split ? { ...lines, rows: lines.rows.map((row, i) => ({ ...row, side: i % 2 ? 'right' : 'left' })) } : lines }, null);
    let wraps = 0;
    const builderFactory = (...args) => {
      const pdf = createPdfBuilder(...args);
      const wrap = pdf.wrapText;
      pdf.wrapText = (text, ...rest) => { if (text === label) wraps += 1; return wrap(text, ...rest); };
      return pdf;
    };
    const pdf = await renderReportPdf(table, builderFactory);
    assert.ok(Buffer.from(pdf).length > 1000);
    assert.equal(wraps, split ? 2 : 1);
  }
});
