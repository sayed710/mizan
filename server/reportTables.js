// Server-side report tables: the same accounting model functions the report screens use, shaped for the PDF renderer.
import { read } from '../src/orm.js';
import { formatCurrency, findCompanyCurrencyRecord } from '../src/money.js';
import { translate } from '../src/i18n.js';
import { documentCompany } from '../src/models/company.js';
import { annualReportSections } from '../src/models/auditreport.js';
import { agedBalance } from '../src/models/finance.js';
import { cashFlow, generalLedger, partnerLedger, trialBalance } from '../src/models/reports.js';
import {
  NUMERIC_FIGURE_TYPES,
  compareConfigurableReport,
  formatReportColumnValue,
  isReportAvailable,
  resolveCompositeSectionTarget,
} from '../src/models/configurableReports.js';
import { findStatementReport } from '../src/models/statementReports.js';
import { taxReturnBoxes } from '../src/models/taxExport.js';
import { reportMaxValueColumns } from './reportPdf.js';

/** Report kinds the PDF route can render. */
export const REPORT_PDF_KINDS = [
  'pnl',
  'balance',
  'ledger',
  'trial',
  'partnerLedger',
  'agedReceivable',
  'agedPayable',
  'tax',
  'cashflow',
  'annualReport',
];

const TITLES = {
  pnl: 'Profit and Loss',
  balance: 'Balance Sheet',
  ledger: 'General Ledger',
  trial: 'Trial Balance',
  partnerLedger: 'Partner Ledger',
  agedReceivable: 'Aged Receivable',
  agedPayable: 'Aged Payable',
  tax: 'Tax Report',
  cashflow: 'Cash Flow',
  annualReport: 'Annual Report',
};

const VALUE_COLUMN_LABELS = { balance: 'Balance', debit: 'Debit', credit: 'Credit' };
const COMPARISON_COLUMN_WIDTH = 92;

/** One amount in the company currency format; blank when there is no number to show. */
const amount = (value, currency) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  if (currency) return formatCurrency(n, currency);
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

/** The period as a single line: an arrow and a "before or equal" sign are not in the PDF fonts. */
const periodLabel = (from, to) => (from ? `${from} - ${to}` : `<= ${to}`);

/** A label the PDF fonts can render: the arrow and the "before or equal" sign are replaced. */
const cleanLabel = (value) => String(value ?? '').replace(/\u2192/g, '-').replace(/\u2264/g, '<=').trim();

/**
 * Rows of one configurable statement (Profit and Loss, Balance Sheet) with its account breakdown.
 * `targetColumns` names the output columns: a value is placed under the column of the same name,
 * so reports with different value columns can share one table without mixing their amounts up.
 */
function statementRows(data, currency, targetColumns = null, lang = 'en') {
  const sourceColumns = data.columns ?? ['balance'];
  const columnMeta = data.columnMeta ?? [];
  const formatCell = (value, index) => {
    const col = columnMeta[index];
    return col ? formatReportColumnValue(value, col, { currency, lang }) : amount(value, currency);
  };
  const cells = (values) => (targetColumns
    ? targetColumns.map((column) => {
        const index = sourceColumns.indexOf(column);
        return index >= 0 ? formatCell(values?.[index], index) : '';
      })
    : (values ?? []).map((value, index) => formatCell(value, index)));
  const rows = [];
  for (const line of data.rows ?? []) {
    const indent = (Number(line.depth) || 0) * 8;
    rows.push({
      kind: line.strong ? 'total' : 'detail',
      indent: indent + 4,
      cells: [line.name ?? '', ...cells(line.values ?? [])],
    });
    for (const account of line.accountRows ?? []) {
      const label = account.account ? `${account.account.code ?? ''} ${account.account.name ?? ''}`.trim() : '';
      rows.push({
        kind: 'detail',
        indent: indent + 14,
        cells: [label, ...cells(account.values ?? [])],
      });
    }
  }
  return rows;
}

/** Rows of the general ledger: one account block with its lines, then the grand totals. */
function generalLedgerRows(report, currency) {
  const columns = [
    { label: 'Account' },
    { label: 'Date', width: 44, text: true },
    { label: 'Entry', width: 54, text: true },
    { label: 'Label', width: 70, text: true },
    { label: 'Initial Balance', width: 58 },
    { label: 'Debit', width: 58 },
    { label: 'Credit', width: 58 },
    { label: 'Balance', width: 58 },
  ];
  const rows = [];
  for (const account of report.rows ?? []) {
    const label = `${account.account.code ?? ''} ${account.account.name ?? ''}`.trim();
    rows.push({
      kind: 'section',
      cells: [label, '', '', '', amount(account.initial, currency), amount(account.debit, currency), amount(account.credit, currency), amount(account.end, currency)],
    });
    for (const partner of account.partners ?? []) {
      rows.push({
        kind: 'detail',
        indent: 14,
        cells: [partner.name || 'No Partner', '', '', '', amount(partner.initial, currency), amount(partner.debit, currency), amount(partner.credit, currency), amount(partner.end, currency)],
      });
    }
    for (const line of account.lines ?? []) {
      rows.push({
        kind: 'detail',
        indent: 26,
        cells: [
          '',
          line.date ?? '',
          line.move_name ?? '',
          line.name ?? '',
          '',
          line.debit ? amount(line.debit, currency) : '',
          line.credit ? amount(line.credit, currency) : '',
          amount(line.balance, currency),
        ],
      });
    }
  }
  const totals = report.totals ?? {};
  rows.push({
    kind: 'total',
    cells: ['Total', '', '', '', amount(totals.initial, currency), amount(totals.debit, currency), amount(totals.credit, currency), amount(totals.end, currency)],
  });
  return { rows, columns };
}

/** Rows of the trial balance: one row per account plus the totals line. */
function trialBalanceRows(report, currency) {
  const columns = [
    { label: 'Account' },
    { label: 'Initial Balance', width: 76 },
    { label: 'Debit', width: 66 },
    { label: 'Credit', width: 66 },
    { label: 'Balance', width: 72 },
  ];
  const rows = [];
  for (const row of report.rows ?? []) {
    const label = `${row.account.code ?? ''} ${row.account.name ?? ''}`.trim();
    rows.push({
      kind: 'detail',
      cells: [label, amount(row.initial, currency), amount(row.debit, currency), amount(row.credit, currency), amount(row.end, currency)],
    });
  }
  const totals = report.totals ?? {};
  rows.push({
    kind: 'total',
    cells: ['Total', amount(totals.initial, currency), amount(totals.debit, currency), amount(totals.credit, currency), amount(totals.end, currency)],
  });
  return { rows, columns };
}

/** Rows of the partner ledger: one block per partner with its entries. */
function partnerLedgerRows(entries, currency) {
  const columns = [
    { label: 'Partner' },
    { label: 'Date', width: 44, text: true },
    { label: 'Entry', width: 54, text: true },
    { label: 'Reference', width: 50, text: true },
    { label: 'Label', width: 58, text: true },
    { label: 'Initial Balance', width: 54 },
    { label: 'Debit', width: 54 },
    { label: 'Credit', width: 54 },
    { label: 'Balance', width: 56 },
  ];
  const rows = [];
  for (const entry of entries ?? []) {
    rows.push({
      kind: 'section',
      cells: [entry.name || 'No Partner', '', '', '', '', amount(entry.initial, currency), amount(entry.debit, currency), amount(entry.credit, currency), amount(entry.end, currency)],
    });
    for (const line of entry.lines ?? []) {
      rows.push({
        kind: 'detail',
        indent: 14,
        cells: [
          '',
          line.date ?? '',
          line.move_name ?? '',
          line.ref ?? '',
          line.label ?? '',
          '',
          line.debit ? amount(line.debit, currency) : '',
          line.credit ? amount(line.credit, currency) : '',
          amount(line.balance, currency),
        ],
      });
    }
  }
  return { rows, columns };
}

/** Rows of the aged receivable / payable report: one row per partner with the aging buckets. */
function agedRows(db, data, currency) {
  const buckets = data.buckets ?? [];
  const columns = [
    { label: 'Partner' },
    ...buckets.map(([, label]) => ({ label, width: 56 })),
    { label: 'Total', width: 66 },
  ];
  const rows = [];
  for (const row of data.rows ?? []) {
    const name = read(db, 'res.partner', row.partner_id)?.name ?? '';
    rows.push({
      kind: 'detail',
      cells: [name, ...buckets.map(([key]) => amount(row[key], currency)), amount(row.total, currency)],
    });
  }
  const sum = (key) => (data.rows ?? []).reduce((total, row) => total + (Number(row[key]) || 0), 0);
  rows.push({
    kind: 'total',
    cells: ['Total', ...buckets.map(([key]) => amount(sum(key), currency)), amount(sum('total'), currency)],
  });
  return { rows, columns };
}

/** Rows of the tax report: one row per return box with its base and tax. */
function taxRows(db, period, currency) {
  const boxes = taxReturnBoxes(db, period);
  const columns = [
    { label: 'Description' },
    { label: 'Base', width: 84 },
    { label: 'Tax', width: 84 },
  ];
  const rows = [];
  for (const box of boxes.boxes ?? []) {
    rows.push({
      kind: box.kind === 'total' ? 'total' : 'detail',
      cells: [box.label ?? '', amount(box.base, currency), amount(box.tax, currency)],
    });
  }
  return { rows, columns };
}

/** Rows of the cash flow statement: one section per activity with its accounts, then the cash totals. */
function cashFlowRows(data, currency) {
  const columns = [
    { label: 'Description' },
    { label: 'Amount', width: 92 },
  ];
  const sections = [
    ['operating', 'Operating Activities'],
    ['investing', 'Investing Activities'],
    ['financing', 'Financing Activities'],
    ['unclassified', 'Unclassified'],
  ];
  const rows = [];
  for (const [key, title] of sections) {
    const lines = (data.lines ?? []).filter((line) => line.section === key);
    if (!lines.length && !data[key]) continue;
    rows.push({ kind: 'section', cells: [title, amount(data[key], currency)] });
    for (const line of lines) {
      const label = `${line.account.code ?? ''} ${line.account.name ?? ''}`.trim();
      rows.push({ kind: 'detail', indent: 14, cells: [label, amount(line.amount, currency)] });
    }
  }
  rows.push({ kind: 'detail', cells: ['Cash at Beginning', amount(data.opening, currency)] });
  rows.push({ kind: 'total', cells: ['Net Change in Cash', amount(data.net, currency)] });
  rows.push({ kind: 'total', cells: ['Cash at End', amount(data.closing, currency)] });
  return { rows, columns };
}

/**
 * The report definition the PDF shows: the one the screen displayed, or the company's standard statement.
 * A definition of another company, or an inactive one, is refused.
 */
function resolveStatement(db, kind, reportId, companyId, scopeCompanies) {
  if (reportId == null) return findStatementReport(db, kind, companyId) ?? findStatementReport(db, kind);
  const record = read(db, 'account.report', Number(reportId));
  if (!record) throw new Error('Record not found');
  if (record.active === false) throw new Error('Select an active report');
  if (record.kind && record.kind !== kind) throw new Error('Record not found');
  const owner = record.company_id ?? 1;
  if (companyId != null && owner !== Number(companyId)) throw new Error('The report belongs to another company');
  if (companyId == null && scopeCompanies?.length && !scopeCompanies.includes(owner)) {
    throw new Error('The report belongs to another company');
  }
  if (!isReportAvailable(db, record, companyId ?? owner)) {
    throw new Error('This report is not available for the selected company.');
  }
  return record;
}

/**
 * Build the report table (title, columns and rows) for one report kind.
 * The rows come from the same accounting model functions the report screens use.
 */
export function buildReportTable(db, options = {}) {
  const {
    report = 'pnl',
    from = '',
    to = '',
    companyId = null,
    companyIds = null,
    analyticAccountIds = [],
    includeUnposted = false,
    reviewMode = undefined,
    lang = 'en',
    partnerIds = null,
    unreconciledOnly = false,
    partnerKind = 'receivable',
    agingInterval = 30,
    agingBasis = 'base_on_maturity_date',
    annualReportId = null,
    periods = null,
    journalIds = null,
    ledgerCompanyId = null,
    reportId = null,
    sectionId = null,
    groupId = null,
    hideZeroLines = false,
    includeZeroRows = false,
    groupByPartner = false,
  } = options;
  if (!REPORT_PDF_KINDS.includes(report)) throw new Error('Unknown report');
  const tr = (label, vars) => translate(label, lang, vars);
  const currency = findCompanyCurrencyRecord(db, companyId ?? null);
  const period = { from, to };
  // The screen narrows the entries to the selected journals before it computes the report; the PDF does the same.
  const scoped = Array.isArray(journalIds)
    ? {
        ...db,
        unfilteredDb: db.unfilteredDb ?? db,
        records: {
          ...db.records,
          'account.move': (db.records?.['account.move'] ?? []).filter((move) => (
            journalIds.includes(move.journal_id)
            && (ledgerCompanyId == null || (move.company_id ?? 1) === Number(ledgerCompanyId))
          )),
        },
      }
    : db;
  // A PDF over several companies aggregates them, like the screen does for the "All companies" selection.
  const scopeCompanies = Array.isArray(companyIds) && companyIds.length ? companyIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : null;
  const filters = [];
  if (scopeCompanies) {
    filters.push(`${tr('Company')}: ${scopeCompanies.map((id) => read(db, 'res.company', id)?.name ?? id).join(', ')}`);
  } else if (companyId) {
    const company = read(db, 'res.company', companyId);
    filters.push(`${tr('Company')}: ${company?.name ?? companyId}`);
  }
  filters.push(`${tr('Entries')}: ${includeUnposted ? tr('Include Unposted Entries') : tr('Posted entries only')}`);
  if (analyticAccountIds?.length) filters.push(`${tr('Analytic Account')}: ${analyticAccountIds.length}`);

  let built;
  let title = TITLES[report];
  let subtitle = periodLabel(from, to);
  let company = companyId ? documentCompany(db, { company_id: companyId }) : documentCompany(db);

  if (report === 'pnl' || report === 'balance') {
    const statement = resolveStatement(scoped, report, reportId, companyId, scopeCompanies);
    if (!statement) {
      throw new Error(report === 'balance'
        ? 'Configure the Balance Sheet report for this company'
        : 'Configure the Profit and Loss report for this company');
    }
    const requestedSectionId = sectionId != null && sectionId !== '' ? Number(sectionId) : null;
    const sectionCandidate = requestedSectionId != null
      && statement.use_sections
      && (statement.section_report_ids ?? []).includes(requestedSectionId)
      ? read(scoped, 'account.report', requestedSectionId)
      : null;
    const activeSection = sectionCandidate
      && sectionCandidate.active !== false
      && (sectionCandidate.company_id ?? 1) === (statement.company_id ?? 1)
      ? sectionCandidate
      : null;
    const { effectiveReport, effectiveColumns } = resolveCompositeSectionTarget(scoped, statement, activeSection);
    const reportOptions = {
      ...(scopeCompanies ? { companyIds: scopeCompanies } : { companyId }),
      analyticAccountIds,
      includeUnposted,
      reviewMode,
      hideZeroLines,
      includeZeroRows,
      reportColumns: effectiveColumns,
      parentReportId: statement.id,
      parentKind: statement.kind,
    };
    // Comparison columns: the same periods the screen shows, one column each.
    const compared = (Array.isArray(periods) ? periods : []).filter((entry) => entry && (entry.from || entry.to));
    const maxColumns = reportMaxValueColumns();
    const shown = compared.length > maxColumns ? compared.slice(0, maxColumns) : compared;
    if (shown.length < compared.length) {
      filters.push(`${tr('Comparison')}: ${shown.length} / ${compared.length}`);
    }
    const evalPeriods = shown.length ? shown : [{ from: period.from, to: period.to, label: '' }];
    // The horizontal group the screen shows splits the report into columns; the PDF keeps it.
    const group = groupId != null && groupId !== '' ? read(scoped, 'account.report.horizontal.group', Number(groupId)) : null;
    if (groupId != null && groupId !== '' && !group) throw new Error('Horizontal group is not available for this report');
    const data = compareConfigurableReport(scoped, effectiveReport, evalPeriods, period, group, reportOptions);
    const headers = (data.headers ?? []).map((label) => cleanLabel(label));
    const columnMeta = data.columnMeta ?? [];
    built = {
      rows: statementRows(data, currency, null, lang),
      columns: [
        { label: 'Account' },
        ...headers.map((label, idx) => {
          const meta = columnMeta[idx];
          const isText = meta && !NUMERIC_FIGURE_TYPES.has(meta.figure_type ?? 'monetary');
          return { label, width: COMPARISON_COLUMN_WIDTH, ...(isText ? { text: true } : {}) };
        }),
      ],
    };
    if (reportId != null && statement.name && statement.name !== TITLES[report]) title = statement.name;
  } else if (report === 'ledger') {
    const data = generalLedger(scoped, { ...period, company_id: companyId, analyticAccountIds, includeUnposted, reviewMode, groupByPartner });
    built = generalLedgerRows(data, currency);
  } else if (report === 'trial') {
    const data = trialBalance(scoped, { ...period, company_id: companyId, analyticAccountIds, includeUnposted, reviewMode });
    built = trialBalanceRows(data, currency);
  } else if (report === 'partnerLedger') {
    const data = partnerLedger(scoped, {
      ...period,
      company_id: companyId,
      analyticAccountIds,
      partnerIds,
      unreconciledOnly,
      includeUnposted,
      reviewMode,
    }, partnerKind);
    built = partnerLedgerRows(
      data.map((entry) => ({
        ...entry,
        name: read(db, 'res.partner', entry.partner_id)?.name ?? '',
      })),
      currency,
    );
  } else if (report === 'agedReceivable' || report === 'agedPayable') {
    const kind = report === 'agedReceivable' ? 'receivable' : 'payable';
    const data = agedBalance(scoped, kind, to, companyId, {
      aging_interval: agingInterval,
      aging_based_on: agingBasis,
      reviewMode,
    });
    // The screen shows only the selected partners; the PDF shows the same partners and the same totals.
    const filtered = partnerIds?.length
      ? { ...data, rows: (data.rows ?? []).filter((row) => partnerIds.includes(row.partner_id)) }
      : data;
    built = agedRows(scoped, filtered, currency);
  } else if (report === 'tax') {
    built = taxRows(scoped, { ...period, company_id: companyId }, currency);
  } else if (report === 'cashflow') {
    const data = cashFlow(scoped, { ...period, company_id: companyId, analyticAccountIds, includeUnposted, reviewMode });
    built = cashFlowRows(data, currency);
  } else {
    // Annual report: the saved sections, each rendered with its own statement columns.
    const record = read(db, 'audit.report', annualReportId);
    if (!record) throw new Error('Record not found');
    const sections = annualReportSections(db, {
      start_date: record.start_date,
      end_date: record.end_date,
      company_id: record.company_id ?? companyId ?? 1,
      section_ids: record.section_ids,
    });
    // Every section has its own value columns: the table shows their union, each amount under its own column.
    const valueColumns = [...new Set(sections.flatMap((section) => (section.type === 'report' ? (section.data.columns ?? ['balance']) : [])))];
    const sharedColumns = valueColumns.length ? valueColumns : ['balance'];
    const columns = [
      { label: 'Account' },
      ...sharedColumns.map((column) => ({ label: VALUE_COLUMN_LABELS[column] ?? column, width: 82 })),
    ];
    const rows = [];
    for (const section of sections) {
      if (section.type === 'note') {
        rows.push({ kind: 'detail', cells: [section.note] });
        continue;
      }
      rows.push({ kind: 'section', cells: [section.name] });
      for (const row of statementRows(section.data, currency, sharedColumns, lang)) rows.push(row);
    }
    title = record.title || TITLES[report];
    subtitle = periodLabel(record.start_date, record.end_date);
    company = documentCompany(db, { company_id: record.company_id ?? companyId ?? 1 });
    return { title, subtitle, filters, columns, rows, currency, company };
  }

  return { title, subtitle, filters, columns: built.columns, rows: built.rows, currency, company };
}
