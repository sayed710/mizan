import { test } from 'node:test';
import { register } from 'node:module';
import { setupDom, find, waitFor } from './test-support/dom.js';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { create, read, unlink, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { createReportSnapshot, reportSnapshotsFor, structuredSnapshotLines } from './models/reportSnapshots.js';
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
