import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFile } from 'node:fs/promises';
import { setupDom, find } from './test-support/dom.js';
import { create, read, unlink, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { postEntry } from './models/ledger.js';
import { today } from './models/common.js';
import { configurableReport } from './models/configurableReports.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { translate } from './i18n.js';
import { fromCsv } from './csv.js';
import { readXlsx } from './xlsx.js';
import { buildReportTable } from '../server/reportTables.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { ConfigurableReportPage, formatReportColumnValue, configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
const { reportPeriodRange } = await import('./views/reportNavigation.js');

const props = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
const findAll = (node, predicate, out = []) => {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.childNodes ?? []) findAll(child, predicate, out);
  return out;
};

test('variants: root_report_id, computed variant_report_ids, and diff-verifiable guards', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Branch Co' });
  db = branch.db;
  const root = create(db, 'account.report', { name: 'Tax Root', company_id: 1 }); db = root.db;
  const v1 = create(db, 'account.report', { name: 'Variant B', company_id: 1, root_report_id: root.id, sequence: 20 }); db = v1.db;
  const v2 = create(db, 'account.report', { name: 'Variant A', company_id: 1, root_report_id: root.id, sequence: 10 }); db = v2.db;

  const loadedRoot = read(db, 'account.report', root.id);
  assert.deepEqual(loadedRoot.variant_report_ids.map((v) => v.id), [v2.id, v1.id]);

  // Self-root guard (ORM + diff)
  assert.throws(() => write(db, 'account.report', root.id, { root_report_id: root.id }), /own root/);
  const selfRootDiffDb = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === v1.id ? { ...r, root_report_id: v1.id } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, selfRootDiffDb), { isAdmin: true }), /own root/);

  // Variant cannot have variants (ORM + diff)
  assert.throws(() => create(db, 'account.report', { name: 'Subvariant', company_id: 1, root_report_id: v1.id }), /without a root report/);
  const another = create(db, 'account.report', { name: 'Other Root', company_id: 1 }); db = another.db;
  assert.throws(
    () => write(db, 'account.report', root.id, { root_report_id: another.id }),
    /A report that already has variants cannot become a variant of another report\./,
  );
  const rootGivenRootDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === root.id ? { ...r, root_report_id: another.id } : r)) },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, rootGivenRootDiff), { isAdmin: true }),
    /A report that already has variants cannot become a variant of another report\./,
  );
  const nestedDiffDb = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === another.id ? { ...r, root_report_id: v1.id } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, nestedDiffDb), { isAdmin: true }), /without a root report/);

  // Same company guard (ORM + diff)
  assert.throws(() => create(db, 'account.report', { name: 'Foreign Variant', company_id: branch.id, root_report_id: root.id }), /same company/);
  const crossCompDiffDb = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === v1.id ? { ...r, company_id: branch.id } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, crossCompDiffDb), { isAdmin: true }), /same company/);

  // Cannot delete a report that has variants
  assert.throws(() => unlink(db, 'account.report', [root.id]), /has variants/);
  assert.throws(() => applyDiff(db, { deletes: { 'account.report': [root.id] } }, { isAdmin: true }), /has variants/);
});

test('sections: use_sections compute/editability and cycle guards', () => {
  let db = seed();
  const s1 = create(db, 'account.report', { name: 'Section 1', company_id: 1 }); db = s1.db;
  const s2 = create(db, 'account.report', { name: 'Section 2', company_id: 1 }); db = s2.db;

  // Computed true when section_report_ids is non-empty on create
  const comp = create(db, 'account.report', { name: 'Composite', company_id: 1, section_report_ids: [s1.id, s2.id] });
  db = comp.db;
  assert.equal(read(db, 'account.report', comp.id).use_sections, true);

  // Editable: user can turn use_sections off without clearing section_report_ids
  db = write(db, 'account.report', comp.id, { use_sections: false });
  assert.equal(read(db, 'account.report', comp.id).use_sections, false);
  assert.deepEqual(read(db, 'account.report', comp.id).section_report_ids, [s1.id, s2.id]);

  // Clearing section_report_ids computes use_sections back to false; re-adding computes true
  db = write(db, 'account.report', comp.id, { section_report_ids: [] });
  assert.equal(read(db, 'account.report', comp.id).use_sections, false);
  db = write(db, 'account.report', comp.id, { section_report_ids: [s1.id] });
  assert.equal(read(db, 'account.report', comp.id).use_sections, true);

  // Self-section guard (ORM + diff)
  assert.throws(() => write(db, 'account.report', comp.id, { section_report_ids: [comp.id] }), /section of itself/);
  const selfSecDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === s2.id ? { ...r, section_report_ids: [s2.id] } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, selfSecDiff), { isAdmin: true }), /section of itself/);

  // Cycle guard: comp -> s1 -> s2 -> comp (ORM + diff)
  db = write(db, 'account.report', s1.id, { section_report_ids: [s2.id] });
  assert.throws(() => write(db, 'account.report', s2.id, { section_report_ids: [comp.id] }), /cycle/i);
  const cycleDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === s2.id ? { ...r, section_report_ids: [comp.id] } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, cycleDiff), { isAdmin: true }), /cycle/i);
});

test('columns: account.report.column model, uniqueness guard, cascade delete, and formatting helper', () => {
  let db = seed();
  const rep = create(db, 'account.report', { name: 'Col Report', company_id: 1 }); db = rep.db;
  const c1 = create(db, 'account.report.column', { report_id: rep.id, name: 'Balance', expression_label: 'balance', sequence: 10 });
  db = c1.db;
  assert.equal(read(db, 'account.report.column', c1.id).figure_type, 'monetary');
  assert.equal(read(db, 'account.report.column', c1.id).blank_if_zero, false);

  // Unique (report_id, expression_label) guard (ORM + diff)
  assert.throws(() => create(db, 'account.report.column', { report_id: rep.id, name: 'Dup', expression_label: 'balance' }), /unique per account report/i);
  const c2 = create(db, 'account.report.column', { report_id: rep.id, name: 'Margin %', expression_label: 'margin', figure_type: 'percentage', sequence: 20 });
  db = c2.db;
  const dupDiff = {
    ...db,
    records: { ...db.records, 'account.report.column': db.records['account.report.column'].map((c) => (c.id === c2.id ? { ...c, expression_label: 'balance' } : c)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, dupDiff), { isAdmin: true }), /unique per account report/i);

  // Computed column_ids on account.report
  assert.deepEqual(read(db, 'account.report', rep.id).column_ids.map((c) => c.expression_label), ['balance', 'margin']);

  // Deleting a report deletes its columns (unlink + applyDiff)
  const rep2 = create(db, 'account.report', { name: 'Col Report 2', company_id: 1 }); db = rep2.db;
  const c3 = create(db, 'account.report.column', { report_id: rep2.id, name: 'Count', expression_label: 'cnt', figure_type: 'integer' }); db = c3.db;
  const afterUnlink = unlink(db, 'account.report', [rep.id]);
  assert.equal((afterUnlink.records['account.report.column'] ?? []).some((c) => c.report_id === rep.id), false);
  const afterDiffDel = applyDiff(db, { deletes: { 'account.report': [rep2.id] } }, { isAdmin: true });
  assert.equal((afterDiffDel.records['account.report.column'] ?? []).some((c) => c.report_id === rep2.id), false);

  // Column formatting helper across all figure_types + blank_if_zero
  assert.equal(formatReportColumnValue(1250.5, { figure_type: 'monetary' }), '$1,250.50');
  assert.equal(formatReportColumnValue(0, { figure_type: 'monetary', blank_if_zero: true }), '');
  assert.equal(formatReportColumnValue(0, { figure_type: 'monetary', blank_if_zero: false }), '$0.00');
  assert.equal(formatReportColumnValue(33.333, { figure_type: 'percentage' }), '33.33%');
  assert.equal(formatReportColumnValue(0, { figure_type: 'percentage', blank_if_zero: true }), '');
  assert.equal(formatReportColumnValue(42.6, { figure_type: 'integer' }), '43');
  assert.equal(formatReportColumnValue(0, { figure_type: 'integer', blank_if_zero: true }), '');
  assert.equal(formatReportColumnValue(12.345, { figure_type: 'float' }), '12.35');
  assert.equal(formatReportColumnValue('2026-05-15', { figure_type: 'date' }), 'May 15, 2026');
  assert.ok(formatReportColumnValue('2026-05-15T10:30:00Z', { figure_type: 'datetime' }).includes('2026'));
  assert.equal(formatReportColumnValue(true, { figure_type: 'boolean' }), 'Yes');
  assert.equal(formatReportColumnValue(false, { figure_type: 'boolean', blank_if_zero: false }), 'No');
  assert.equal(formatReportColumnValue(false, { figure_type: 'boolean', blank_if_zero: true }), '');
  assert.equal(formatReportColumnValue('OK', { figure_type: 'string' }), 'OK');
  assert.equal(formatReportColumnValue(null, { figure_type: 'monetary' }), '');
});

test('options: availability_condition, country_id, use_fiscal_periods, currency_translation, form tabs, and migration 94', () => {
  let db = seed();
  const eg = db.records['res.country'].find((c) => c.code === 'EG');
  assert.ok(eg);

  // Defaults
  const rep = create(db, 'account.report', { name: 'Options Report', company_id: 1 }); db = rep.db;
  const loaded = read(db, 'account.report', rep.id);
  assert.equal(loaded.availability_condition, 'always');
  assert.equal(loaded.use_fiscal_periods, true);
  assert.equal(loaded.currency_translation, 'cta');

  // Availability = country requires country_id (ORM + diff)
  assert.throws(() => write(db, 'account.report', rep.id, { availability_condition: 'country' }), /Country is not set/);
  const badAvailDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === rep.id ? { ...r, availability_condition: 'country', country_id: null } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, badAvailDiff), { isAdmin: true }), /Country is not set/);

  // Setting country_id works when availability_condition is country; switching away clears country_id via onchange
  db = write(db, 'account.report', rep.id, { availability_condition: 'country', country_id: eg.id });
  assert.equal(read(db, 'account.report', rep.id).country_id, eg.id);
  db = write(db, 'account.report', rep.id, { availability_condition: 'coa' });
  assert.equal(read(db, 'account.report', rep.id).country_id, null);

  // Root + country_id on create defaults availability_condition to 'country'
  const root = create(db, 'account.report', { name: 'Root', company_id: 1 }); db = root.db;
  const countryVar = create(db, 'account.report', { name: 'Egypt Var', company_id: 1, root_report_id: root.id, country_id: eg.id });
  db = countryVar.db;
  assert.equal(read(db, 'account.report', countryVar.id).availability_condition, 'country');

  // Invalid currency_translation rejected (ORM + diff)
  assert.throws(() => write(db, 'account.report', rep.id, { currency_translation: 'bogus' }), /currency translation/);
  const badFxDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === rep.id ? { ...r, currency_translation: 'bogus' } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, badFxDiff), { isAdmin: true }), /Invalid value/);

  // use_fiscal_periods controls fiscal vs calendar quarter/year presets
  const co = createCompany(db, { name: 'Fiscal Co', fiscalyear_last_day: 31, fiscalyear_last_month: 3 });
  assert.deepEqual(reportPeriodRange(co.db, 'year', { companyId: co.id, date: '2026-06-15', useFiscalPeriods: true }), { from: '2026-04-01', to: '2027-03-31' });
  assert.deepEqual(reportPeriodRange(co.db, 'year', { companyId: co.id, date: '2026-06-15', useFiscalPeriods: false }), { from: '2026-01-01', to: '2026-12-31' });

  // Form tabs layout
  const tabs = models['account.report'].form.tabs.map((tb) => tb.label);
  assert.ok(tabs.includes('Columns'));
  assert.ok(tabs.includes('Variants'));
  assert.ok(tabs.includes('Sections'));

  // Migration 94 fills defaults idempotently
  const legacy = {
    ...db,
    schema_version: 93,
    records: {
      ...db.records,
      'account.report': [{ id: 888, name: 'Legacy Report', company_id: 1, line_ids: [] }],
    },
  };
  const migrated = migrate(legacy);
  assert.equal(migrated.schema_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 104);
  assert.equal(migrated.records['account.report'][0].availability_condition, 'always');
  assert.equal(migrated.records['account.report'][0].use_fiscal_periods, true);
  assert.equal(migrated.records['account.report'][0].currency_translation, 'cta');
  assert.equal(migrated.records['account.report'][0].use_sections, false);
  assert.deepEqual(migrated.records['account.report'][0].section_report_ids, []);
  assert.equal(migrate(migrated), migrated);
});

test('viewer: variant selector, section tabs with parent options, column rendering, and unchanged no-column reports', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();

  let db = seed();
  const yr = today().slice(0, 4);
  const priorDate = `${Number(yr) - 1}-06-01`;
  const date = `${yr}-02-01`;
  const customAcc = create(db, 'account.account', { name: 'Section Beta Account', code: '879500', company_id: 1, account_type: 'expense' });
  db = customAcc.db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: priorDate,
    lines: [
      { account: customAcc.id, debit: 150 },
      { account: '301000', credit: 150 },
    ],
  }).db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date,
    lines: [
      { account: '400000', credit: 500 },
      { account: '600000', debit: 200 },
      { account: customAcc.id, debit: 250 },
      { account: '101401', debit: 50 },
    ],
  }).db;

  // Report without columns keeps exact existing behavior
  const plain = create(db, 'account.report', {
    name: 'Plain Report',
    company_id: 1,
    show_debit: true,
    line_ids: [{ code: 'EXP', name: 'Expenses', formula: '600000', sequence: 10 }],
  });
  db = plain.db;
  const plainData = configurableReport(db, read(db, 'account.report', plain.id), { from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.deepEqual(plainData.columns, ['balance', 'debit']);
  assert.equal(plainData.reportColumns, undefined);

  // Report with variants + sections + columns
  const rootRep = create(db, 'account.report', {
    name: 'Root Financial',
    company_id: 1,
    line_ids: [{ code: 'ROOT_REV', name: 'Root Sales', formula: '400000', sign: -1, sequence: 10 }],
  });
  db = rootRep.db;
  const activeVar = create(db, 'account.report', {
    name: 'Local Variant',
    company_id: 1,
    root_report_id: rootRep.id,
    sequence: 10,
    line_ids: [{ code: 'VAR_EXP', name: 'Variant Expense', formula: '600000', sequence: 10 }],
  });
  db = activeVar.db;
  const archivedVar = create(db, 'account.report', {
    name: 'Archived Variant',
    company_id: 1,
    root_report_id: rootRep.id,
    active: false,
    sequence: 20,
    line_ids: [{ code: 'ARC', name: 'Archived Line', formula: '600000', sequence: 10 }],
  });
  db = archivedVar.db;

  // Section A (stored lines with 2 expressions) and Section B (inline line without expressions)
  const secA = create(db, 'account.report', { name: 'Section Alpha', company_id: 1 }); db = secA.db;
  const secALine = create(db, 'account.report.line', { report_id: secA.id, name: 'Alpha Expense', code: 'AEXP', sequence: 10 }); db = secALine.db;
  db = create(db, 'account.report.expression', { report_line_id: secALine.id, label: 'balance', engine: 'account_codes', formula: '600000', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: secALine.id, label: 'pct', engine: 'aggregation', formula: 'AEXP.balance / 10', date_scope: 'strict_range' }).db;
  const secALineZero = create(db, 'account.report.line', { report_id: secA.id, name: 'Zero Line', code: 'ZLINE', sequence: 20 }); db = secALineZero.db;
  db = create(db, 'account.report.expression', { report_line_id: secALineZero.id, label: 'balance', engine: 'account_codes', formula: '999999', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.column', { report_id: secA.id, name: 'Amount', expression_label: 'balance', figure_type: 'monetary', blank_if_zero: true, sortable: true, sequence: 10 }).db;
  db = create(db, 'account.report.column', { report_id: secA.id, name: 'Share', expression_label: 'pct', figure_type: 'percentage', blank_if_zero: true, sequence: 20 }).db;

  const secB = create(db, 'account.report', {
    name: 'Section Beta',
    company_id: 1,
    date_scope: 'range',
    line_ids: [{ code: 'BCUST', name: 'Beta Custom', formula: '879500', sign: 1, sequence: 10 }],
  });
  db = secB.db;
  db = create(db, 'account.report.column', { report_id: secB.id, name: 'Bal', expression_label: 'balance', figure_type: 'float', sequence: 10 }).db;
  db = create(db, 'account.report.column', { report_id: secB.id, name: 'Missing', expression_label: 'other_lbl', figure_type: 'integer', sequence: 20 }).db;

  // Composite parent report with date_scope: 'cumulative' (overriding Section B's 'range' option)
  const composite = create(db, 'account.report', {
    name: 'Composite Main',
    company_id: 1,
    date_scope: 'cumulative',
    section_report_ids: [secA.id, secB.id],
    line_ids: [{ code: 'OWN', name: 'Own Parent Line', formula: '600000', sequence: 10 }],
  });
  db = composite.db;

  const host = makeEl('div');
  host.ownerDocument = document;
  const root = createRoot(host);
  try {
    // 1. Plain report without columns renders unchanged (no variant selector, no section tabs)
    await React.act(async () => {
      commit(db);
      root.render(React.createElement(ConfigurableReportPage, { key: 'plain', id: plain.id }));
    });
    assert.equal(find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Variant'), null);
    assert.equal(find(host, (n) => n.getAttribute?.('role') === 'tablist'), null);
    assert.ok(host.textContent.includes('Expenses'));
    assert.ok(host.textContent.includes('Debit'));

    // 2. Variant selector: active root + active variant only, switching updates content
    await React.act(async () => {
      root.render(React.createElement(ConfigurableReportPage, { key: 'var', id: rootRep.id }));
    });
    const varSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Variant');
    assert.ok(varSelect);
    const varTexts = findAll(varSelect, (n) => n.tagName === 'OPTION').map((o) => o.textContent);
    assert.deepEqual(varTexts, ['Root Financial', 'Local Variant']);
    assert.ok(host.textContent.includes('Root Sales'));
    await React.act(async () => props(varSelect).onChange({ target: { value: String(activeVar.id) } }));
    assert.ok(host.textContent.includes('Variant Expense'));

    // 3. Composite report with section tabs & columns & blank_if_zero & sorting
    await React.act(async () => {
      root.render(React.createElement(ConfigurableReportPage, { key: 'comp', id: composite.id }));
    });
    const tablist = find(host, (n) => n.getAttribute?.('role') === 'tablist');
    assert.ok(tablist);
    const tabs = findAll(tablist, (n) => n.getAttribute?.('role') === 'tab');
    assert.deepEqual(tabs.map((tb) => tb.textContent), ['Section Alpha', 'Section Beta']);
    assert.ok(host.textContent.includes('Alpha Expense'));
    assert.ok(host.textContent.includes('Amount'));
    assert.ok(host.textContent.includes('Share'));
    // Zero Line has blank_if_zero: true, so $0.00 must not appear
    assert.ok(!host.textContent.includes('$0.00'));

    // Sortable column header button toggles aria-sort
    const sortBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Amount'));
    assert.ok(sortBtn);
    await React.act(async () => props(sortBtn).onClick());
    assert.equal(find(host, (n) => n.tagName === 'TH' && n.getAttribute?.('aria-sort') === 'ascending') !== null, true);

    // Switch to Section Beta (inline line mapped via expression_label 'balance', float figure_type, inheriting parent's cumulative date_scope: 150 + 250 = 400.00)
    await React.act(async () => props(tabs[1]).onClick());
    assert.ok(host.textContent.includes('Beta Custom'));
    assert.ok(host.textContent.includes('400.00'));

    // Export rows for no-column report stay unchanged
    const expRows = configurableReportExportRows({ headers: ['Balance'], showVariance: false, rows: [{ name: 'Expenses', depth: 0, values: [200], accountRows: [] }] });
    assert.deepEqual(expRows, [['Report Lines', 'Balance'], ['Expenses', 200]]);

    // When use_sections is false, sections are ignored and parent line is shown
    const disabledComp = write(db, 'account.report', composite.id, { use_sections: false });
    await React.act(async () => {
      commit(disabledComp);
      root.render(React.createElement(ConfigurableReportPage, { key: 'comp-off', id: composite.id }));
    });
    assert.equal(find(host, (n) => n.getAttribute?.('role') === 'tablist'), null);
    assert.ok(host.textContent.includes('Own Parent Line'));
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('i18n: Arabic translations exist for all new report structure labels/errors without duplicate keys', async () => {
  const source = await readFile(new URL('./i18n.js', import.meta.url), 'utf8');
  const arBlock = source.slice(source.indexOf('const ar = {'), source.indexOf('/** Arabic for a label'));
  const keys = [...arBlock.matchAll(/^\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_]\w*))\s*:/gm)].map((m) => m[1] ?? m[2] ?? m[3]);
  const seen = new Set();
  const dups = [];
  for (const key of keys) {
    if (seen.has(key)) dups.push(key);
    seen.add(key);
  }
  assert.deepEqual(dups, [], `Duplicate i18n keys: ${dups.join(', ')}`);

  for (const text of [
    'Root Report', 'Variants', 'Sections', 'Composite Report', 'Columns',
    'Expression Label', 'Sortable', 'Figure Type', 'Blank if Zero',
    'Availability', 'Country Matches', 'Chart of Accounts Matches',
    'Use Fiscal Periods', 'Currency Translation', 'Use CTA',
    'Use the most recent rate at the date of the report',
    'Only a report without a root report of its own can be selected as root report.',
    'A report that already has variants cannot become a variant of another report.',
    'Report sections cannot contain cycles',
    'Section reports must belong to the same company',
    'This report is not available for the selected company.',
    'The Expression label must be unique per account report.',
    "You can't delete a report that has variants.",
    "The Availability is set to 'Country Matches' but the field Country is not set.",
  ]) {
    assert.notEqual(translate(text, 'ar'), text, `Missing Arabic translation for: ${text}`);
  }
});

test('regression 1 & 3: PDF export evaluates selected composite section with parent options, effective columns, and figure_type formatting', async () => {
  let db = seed();
  const yr = today().slice(0, 4);
  const priorDate = `${Number(yr) - 1}-06-01`;
  const customAcc = create(db, 'account.account', { name: 'Section PDF Account', code: '879600', company_id: 1, account_type: 'expense' });
  db = customAcc.db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: priorDate,
    lines: [
      { account: customAcc.id, debit: 150 },
      { account: '301000', credit: 150 },
    ],
  }).db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: `${yr}-03-01`,
    lines: [
      { account: customAcc.id, debit: 250 },
      { account: '101401', credit: 250 },
    ],
  }).db;

  // Section 1: stored report with multiple custom figure_types + blank_if_zero
  const sec1 = create(db, 'account.report', { name: 'PDF Section One', company_id: 1 }); db = sec1.db;
  const s1Line = create(db, 'account.report.line', { report_id: sec1.id, name: 'Expense Line', code: 'PEXP', sequence: 10 }); db = s1Line.db;
  db = create(db, 'account.report.expression', { report_line_id: s1Line.id, label: 'balance', engine: 'account_codes', formula: '879600', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: s1Line.id, label: 'pct', engine: 'aggregation', formula: 'PEXP.balance / 10', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: s1Line.id, label: 'cnt', engine: 'aggregation', formula: 'PEXP.balance / 100', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: s1Line.id, label: 'flt', engine: 'aggregation', formula: 'PEXP.balance / 100', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.expression', { report_line_id: s1Line.id, label: 'zero_bal', engine: 'account_codes', formula: '999999', date_scope: 'strict_range' }).db;
  db = create(db, 'account.report.column', { report_id: sec1.id, name: 'Monetary', expression_label: 'balance', figure_type: 'monetary', sequence: 10 }).db;
  db = create(db, 'account.report.column', { report_id: sec1.id, name: 'Pct', expression_label: 'pct', figure_type: 'percentage', sequence: 20 }).db;
  db = create(db, 'account.report.column', { report_id: sec1.id, name: 'Int', expression_label: 'cnt', figure_type: 'integer', sequence: 30 }).db;
  db = create(db, 'account.report.column', { report_id: sec1.id, name: 'Float', expression_label: 'flt', figure_type: 'float', sequence: 40 }).db;
  db = create(db, 'account.report.column', { report_id: sec1.id, name: 'ZeroBlank', expression_label: 'zero_bal', figure_type: 'monetary', blank_if_zero: true, sequence: 50 }).db;

  // Section 2: inline report with date_scope: 'range' and no own columns (inherits parent's columns)
  const sec2 = create(db, 'account.report', {
    name: 'PDF Section Two',
    company_id: 1,
    date_scope: 'range',
    line_ids: [{ code: 'S2_EXP', name: 'Section Two Line', formula: '879600', sequence: 10 }],
  }); db = sec2.db;

  const unrelated = create(db, 'account.report', {
    name: 'Unrelated Report',
    company_id: 1,
    line_ids: [{ code: 'UNREL', name: 'Unrelated Line', formula: '879600', sequence: 10 }],
  }); db = unrelated.db;

  const comp = create(db, 'account.report', {
    name: 'PDF Composite',
    company_id: 1,
    kind: 'pnl',
    date_scope: 'cumulative',
    section_report_ids: [sec1.id, sec2.id],
    line_ids: [{ code: 'PARENT', name: 'Parent Own Line', formula: '400000', sequence: 10 }],
  }); db = comp.db;
  db = create(db, 'account.report.column', { report_id: comp.id, name: 'Parent Float', expression_label: 'balance', figure_type: 'float', sequence: 10 }).db;

  // Section 1 evaluated with its own custom figure types and blank_if_zero
  const t1 = buildReportTable(db, { report: 'pnl', reportId: comp.id, sectionId: sec1.id, companyId: 1, from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.equal(t1.rows.length, 1);
  assert.deepEqual(t1.rows[0].cells, ['Expense Line', '$250.00', '25%', '3', '2.50', '']);

  // Section 2 inherits parent's cumulative date_scope (150 + 250 = 400) and parent's float column
  const t2 = buildReportTable(db, { report: 'pnl', reportId: comp.id, sectionId: sec2.id, companyId: 1, from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.deepEqual(t2.rows[0].cells, ['Section Two Line', '400.00']);

  // Non-member sectionId is ignored and evaluates the parent report
  const tBadSec = buildReportTable(db, { report: 'pnl', reportId: comp.id, sectionId: unrelated.id, companyId: 1, from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.equal(tBadSec.rows[0].cells[0], 'Parent Own Line');

  // When use_sections is false, sectionId is ignored and evaluates the parent report
  const compOffDb = write(db, 'account.report', comp.id, { use_sections: false });
  const tOff = buildReportTable(compOffDb, { report: 'pnl', reportId: comp.id, sectionId: sec1.id, companyId: 1, from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.equal(tOff.rows[0].cells[0], 'Parent Own Line');

  // ConfigurableReport.jsx downloadPdf payload includes sectionId
  const viewSource = await readFile(new URL('./views/ConfigurableReport.jsx', import.meta.url), 'utf8');
  assert.ok(viewSource.includes('sectionId: activeSection?.id ?? null'));

  // Non-numeric figure types (date, datetime, boolean, string) in PDF statementRows
  const secFmt = create(db, 'account.report', { name: 'Fmt Section', company_id: 1, kind: 'pnl', line_ids: [{ code: 'F', name: 'Row', formula: '879600', sequence: 10 }] });
  db = secFmt.db;
  db = create(db, 'account.report.column', { report_id: secFmt.id, name: 'BoolFalse', expression_label: 'b_false', figure_type: 'boolean', blank_if_zero: false, sequence: 10 }).db;
  db = create(db, 'account.report.column', { report_id: secFmt.id, name: 'BoolBlank', expression_label: 'b_blank', figure_type: 'boolean', blank_if_zero: true, sequence: 20 }).db;
  db = create(db, 'account.report.column', { report_id: secFmt.id, name: 'DateCol', expression_label: 'd_col', figure_type: 'date', sequence: 30 }).db;
  db = create(db, 'account.report.column', { report_id: secFmt.id, name: 'StrCol', expression_label: 's_col', figure_type: 'string', sequence: 40 }).db;
  const fmtTable = buildReportTable(db, { report: 'pnl', reportId: secFmt.id, companyId: 1, from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.deepEqual(fmtTable.columns.slice(1).map((c) => Boolean(c.text)), [true, true, true, true]);
});

test('regression 2: syncReportColumns avoids __swap_<id> collision during inline column rename/swap', () => {
  let db = seed();
  const rep = create(db, 'account.report', { name: 'Swap Report', company_id: 1 });
  db = rep.db;
  const c1 = create(db, 'account.report.column', { report_id: rep.id, name: 'Col 1', expression_label: 'a', sequence: 10 });
  db = c1.db;
  const swapLabel = `__swap_${c1.id}`;
  const c2 = create(db, 'account.report.column', { report_id: rep.id, name: 'Col 2', expression_label: swapLabel, sequence: 20 });
  db = c2.db;

  // Rename c1 -> __swap_<c1.id> and c2 -> a simultaneously via inline column_ids
  db = write(db, 'account.report', rep.id, {
    column_ids: [
      { id: c1.id, name: 'Col 1', expression_label: swapLabel, sequence: 10, figure_type: 'monetary' },
      { id: c2.id, name: 'Col 2', expression_label: 'a', sequence: 20, figure_type: 'monetary' },
    ],
  });
  const updated = read(db, 'account.report', rep.id).column_ids;
  assert.deepEqual(updated.map((c) => [c.id, c.expression_label]), [[c1.id, swapLabel], [c2.id, 'a']]);
});

test('regression 4: sections reject cross-company reports (ORM + diff) and domain filters by company', () => {
  let db = seed();
  const branch = createCompany(db, { name: 'Foreign Branch' });
  db = branch.db;
  const ownSec = create(db, 'account.report', { name: 'Own Sec', company_id: 1 }); db = ownSec.db;
  const foreignSec = create(db, 'account.report', { name: 'Foreign Sec', company_id: branch.id }); db = foreignSec.db;

  // Guard rejects cross-company section on create and write
  assert.throws(() => create(db, 'account.report', { name: 'Bad Comp', company_id: 1, section_report_ids: [foreignSec.id] }), /same company/);
  const comp = create(db, 'account.report', { name: 'Good Comp', company_id: 1, section_report_ids: [ownSec.id] }); db = comp.db;
  assert.throws(() => write(db, 'account.report', comp.id, { section_report_ids: [foreignSec.id] }), /same company/);

  // Diff guard rejects cross-company section (both adding foreign section and moving an attached section to another company)
  const addForeignDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === comp.id ? { ...r, section_report_ids: [foreignSec.id] } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, addForeignDiff), { isAdmin: true }), /same company/);
  const moveSecDiff = {
    ...db,
    records: { ...db.records, 'account.report': db.records['account.report'].map((r) => (r.id === ownSec.id ? { ...r, company_id: branch.id } : r)) },
  };
  assert.throws(() => applyDiff(db, diffDb(db, moveSecDiff), { isAdmin: true }), /same company/);

  // Domain only offers same-company non-self reports
  const secDomain = models['account.report'].fields.section_report_ids.domain;
  const compRec = read(db, 'account.report', comp.id);
  assert.equal(secDomain(read(db, 'account.report', ownSec.id), compRec), true);
  assert.equal(secDomain(compRec, compRec), false);
  assert.equal(secDomain(read(db, 'account.report', foreignSec.id), compRec), false);
});

test('regression 5: CSV and XLSX exports preserve the on-screen sort order of sortable columns', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();

  let db = seed();
  const yr = today().slice(0, 4);
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: `${yr}-04-01`,
    lines: [
      { account: '400000', credit: 500 },
      { account: '600000', debit: 120 },
      { account: '101401', debit: 380 },
    ],
  }).db;
  const rep = create(db, 'account.report', {
    name: 'Sortable Export',
    company_id: 1,
    line_ids: [
      { code: 'BIG', name: 'Big Line', formula: '400000', sign: -1, sequence: 10 },
      { code: 'SMALL', name: 'Small Line', formula: '600000', sign: 1, sequence: 20 },
    ],
  });
  db = rep.db;
  db = create(db, 'account.report.column', { report_id: rep.id, name: 'Amount', expression_label: 'balance', figure_type: 'monetary', sortable: true, sequence: 10 }).db;

  const downloads = [];
  const origCreateEl = globalThis.document.createElement;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  globalThis.document.createElement = (tag) => {
    const el = makeEl(tag);
    el.click = () => {
      if (tag.toLowerCase() === 'a') downloads.push({ filename: el.download, blob: downloads.at(-1)?.blob });
    };
    return el;
  };
  URL.createObjectURL = (blob) => { downloads.push({ filename: null, blob }); return 'blob:sort-test'; };
  URL.revokeObjectURL = () => {};

  const host = makeEl('div');
  host.ownerDocument = document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      commit(db);
      root.render(React.createElement(ConfigurableReportPage, { key: 'sort-exp', id: rep.id }));
    });
    const sortBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent.startsWith('Amount'));
    assert.ok(sortBtn);
    await React.act(async () => props(sortBtn).onClick());

    const csvBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Download CSV');
    const xlsxBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Export XLSX');
    props(csvBtn).onClick();
    const csvBlob = downloads.pop().blob;
    const csvRows = fromCsv(await csvBlob.text());
    assert.deepEqual(csvRows.slice(1).map((r) => r[0]), ['Small Line', 'Big Line']);

    props(xlsxBtn).onClick();
    const xlsxBlob = downloads.pop().blob;
    const xlsxRows = readXlsx(new Uint8Array(await xlsxBlob.arrayBuffer())).rows;
    assert.deepEqual(xlsxRows.slice(1).map((r) => r[0]), ['Small Line', 'Big Line']);
  } finally {
    globalThis.document.createElement = origCreateEl;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
    await React.act(async () => root.unmount());
  }
});

test('regression 6: variant selector filters by availability_condition and refuses direct open of unavailable variants', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();

  let db = seed();
  const eg = db.records['res.country'].find((c) => c.code === 'EG');
  const us = db.records['res.country'].find((c) => c.code === 'US');
  db = write(db, 'res.company', 1, { country: 'Egypt' });

  const rootRep = create(db, 'account.report', {
    name: 'Global Report',
    company_id: 1,
    line_ids: [{ code: 'G', name: 'Global Line', formula: '400000', sign: -1, sequence: 10 }],
  }); db = rootRep.db;
  const egVar = create(db, 'account.report', {
    name: 'Egypt Variant',
    company_id: 1,
    root_report_id: rootRep.id,
    availability_condition: 'country',
    country_id: eg.id,
    sequence: 10,
    line_ids: [{ code: 'E', name: 'Egypt Line', formula: '400000', sign: -1, sequence: 10 }],
  }); db = egVar.db;
  const usVar = create(db, 'account.report', {
    name: 'US Variant',
    company_id: 1,
    root_report_id: rootRep.id,
    availability_condition: 'country',
    country_id: us.id,
    sequence: 20,
    line_ids: [{ code: 'U', name: 'US Line', formula: '400000', sign: -1, sequence: 10 }],
  }); db = usVar.db;
  const coaVar = create(db, 'account.report', {
    name: 'COA Variant',
    company_id: 1,
    root_report_id: rootRep.id,
    availability_condition: 'coa',
    sequence: 30,
    line_ids: [{ code: 'C', name: 'COA Line', formula: '400000', sign: -1, sequence: 10 }],
  }); db = coaVar.db;

  const host = makeEl('div');
  host.ownerDocument = document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      commit(db);
      root.render(React.createElement(ConfigurableReportPage, { key: 'avail-root', id: rootRep.id }));
    });
    const varSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Variant');
    assert.ok(varSelect);
    const optionTexts = findAll(varSelect, (n) => n.tagName === 'OPTION').map((o) => o.textContent);
    assert.deepEqual(optionTexts, ['Global Report', 'Egypt Variant (EG)', 'COA Variant']);

    // Direct open of unavailable US variant is refused
    await React.act(async () => {
      root.render(React.createElement(ConfigurableReportPage, { key: 'avail-us', id: usVar.id }));
    });
    assert.ok(host.textContent.includes('This report is not available for the selected company.'));
    assert.equal(host.textContent.includes('US Line'), false);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('regression 7: inline legacy reports with custom columns evaluate balance, debit, and credit labels', () => {
  let db = seed();
  const yr = today().slice(0, 4);
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: `${yr}-05-01`,
    lines: [
      { account: '600000', debit: 300 },
      { account: '101401', credit: 300 },
    ],
  }).db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: `${yr}-05-02`,
    lines: [
      { account: '101401', debit: 80 },
      { account: '600000', credit: 80 },
    ],
  }).db;

  const rep = create(db, 'account.report', {
    name: 'Inline Custom Cols',
    company_id: 1,
    line_ids: [{ code: 'EXP', name: 'Expenses', formula: '600000', sequence: 10, foldable: true }],
  }); db = rep.db;
  db = create(db, 'account.report.column', { report_id: rep.id, name: 'Balance', expression_label: 'balance', sequence: 10 }).db;
  db = create(db, 'account.report.column', { report_id: rep.id, name: 'Debit', expression_label: 'debit', sequence: 20 }).db;
  db = create(db, 'account.report.column', { report_id: rep.id, name: 'Credit', expression_label: 'credit', sequence: 30 }).db;
  db = create(db, 'account.report.column', { report_id: rep.id, name: 'Custom', expression_label: 'other_lbl', sequence: 40 }).db;

  const data = configurableReport(db, read(db, 'account.report', rep.id), { from: `${yr}-01-01`, to: `${yr}-12-31` });
  assert.deepEqual(data.rows[0].values, [220, 300, 80, null]);
  assert.equal(data.rows[0].accountRows.length, 1);
  assert.deepEqual(data.rows[0].accountRows[0].values, [220, 300, 80, null]);
});
