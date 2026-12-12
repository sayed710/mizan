import { Fragment, useState } from 'react';
import { read, search, unlink } from '../orm.js';
import { createReportSnapshot, reportSnapshotsFor, structuredSnapshotLines } from '../models/reportSnapshots.js';
import { SnapshotView } from './SnapshotView.jsx';
import {
  NUMERIC_FIGURE_TYPES,
  accountJournalItemsHref,
  compareConfigurableReport,
  filterReportLinesBySearch,
  findStatementReport,
  formatReportColumnValue as formatColumnValue,
  isExpandableLine,
  isReportAvailable,
  reportAccountHierarchy,
  reportLineKey,
  reportReviewMode,
  resolveCompositeSectionTarget,
  scaledReportAmount,
  splitReportRows,
  targetCompanyIds,
} from '../models/configurableReports.js';
import { filterDbByFiscalPosition, foreignVatFiscalPositions } from '../models/finance.js';
import { currentCompany, documentCompany } from '../models/company.js';
import { today } from '../models/common.js';
import { commit, getDb, getUser, useDb } from '../store.js';
import { AUDIT_ACCOUNT_STATUSES, accountAuditStatus, isAuditReturn, setAccountAuditStatus } from '../models/taxreturn.js';
import { lang as uiLang, t } from '../i18n.js';
import { downloadReportPdf } from '../reportPdf.js';
import { display, formatDate, money, unconfiguredMoney } from '../ui.jsx';
import { findCompanyCurrencyRecord } from '../money.js';
import { downloadCsv } from '../csv.js';
import { downloadXlsx } from '../xlsx.js';
import { CompanySelect, companyNegativeFormat, reportCompanyScope } from './reportCompany.jsx';
import { SavedReportFilters } from './reportSavedFilters.jsx';
import { MAX_PREVIOUS_PERIODS, periodsFor, selectedOptionIds } from './reportCompare.js';
import { customPeriodError, reportPeriodRange } from './reportNavigation.js';
import { ReportPrintView, ReportFoldAll } from './FinancialReportPrint.jsx';
import { toggleReportFold, toggleAllReportFolds } from './reportFold.js';
import { filterReportBudgets, profitAndLossBudgetColumns } from '../models/analyticplus.js';
import { availableFinancialBudgets, financialBudgetColumns, FINANCIAL_BUDGET_PREFIX } from '../models/financial-budget.js';
import { augmentBudgetAccounts, budgetAmount, budgetForAccounts, budgetLineResolver, lineAccountFactor, lineAccountType, formulaTerms, linePercentage } from '../models/budget-lines.js';
import { budgetActualFor, budgetActuals } from '../models/budget-actuals.js';

export { scaledReportAmount };

export { budgetAmount, lineAccountType, lineAccountFactor, formulaTerms, linePercentage };

/** Format a scaled numeric cell value honoring negative number formatting. */
function formatScaledNumber(value, negativeFormat = 'minus') {
  if (value == null) return '';
  const n = Number(value);
  if (negativeFormat === 'parentheses' && Number.isFinite(n) && n < 0) {
    return `(${Math.abs(n).toLocaleString()})`;
  }
  return n.toLocaleString();
}

/** Format a report cell value according to its account.report.column figure_type and blank_if_zero setting. */
export function formatReportColumnValue(value, column = {}, options = {}) {
  const negativeFormat = options.negativeFormat ?? 'minus';
  const formatMonetary = options.formatMonetary ?? ((v, code, curr) => money(v, code, curr, { negativeFormat }));
  return formatColumnValue(value, column, { lang: uiLang, ...options, negativeFormat, formatMonetary });
}

const reportMoney = (value, currency, negativeFormat) => currency
  ? money(value, currency.name, currency, { negativeFormat })
  : unconfiguredMoney(value, { negativeFormat });

function RowCells({ values, columnMeta = null, variance, showVariance, showGrowth, growthDisplay, lineComparison, baseValue, unit, greenOnPositive, currency, negativeFormat = 'minus' }) {
  const fmtMoney = (v) => reportMoney(v, currency, negativeFormat);
  return (
    <>
      {values.map((value, index) => {
        const col = columnMeta?.[index];
        const isNum = !col || NUMERIC_FIGURE_TYPES.has(col.figure_type ?? 'monetary');
        const text = col
          ? formatReportColumnValue(value, col, { unit, negativeFormat, currency, currencyCode: currency?.name, formatMonetary: fmtMoney })
          : (value == null ? '' : unit === 'decimals' ? fmtMoney(value) : formatScaledNumber(scaledReportAmount(value, unit), negativeFormat));
        return <td className={isNum ? 'num' : undefined} key={index}>{text}</td>;
      })}
      {lineComparison && <td className="num">{linePercentage(values[0], baseValue) == null ? '' : `${linePercentage(values[0], baseValue)}${t('%')}`}</td>}
      {showVariance && (
        <>
          <td className="num">{variance?.amount == null ? '' : unit === 'decimals' ? fmtMoney(variance.amount) : formatScaledNumber(scaledReportAmount(variance.amount, unit), negativeFormat)}</td>
          {showGrowth && <td className="num" style={variance?.amount == null || greenOnPositive == null ? undefined : { color: (variance.amount >= 0) === greenOnPositive ? 'green' : 'red' }}>{growthDisplay === 'amount' ? (variance?.amount == null ? '' : unit === 'decimals' ? fmtMoney(variance.amount) : formatScaledNumber(scaledReportAmount(variance.amount, unit), negativeFormat)) : (variance?.pct == null ? '' : `${variance.pct}${t('%')}`)}</td>}
        </>
      )}
    </>
  );
}

/** Resolve the company IDs covered by a CompanySelect value. */
function selectedCompanyIds(companies, selectedCompany) {
  return selectedCompany === 'all' ? companies.map((c) => c.id) : [Number(selectedCompany)];
}

/** Filter ledgers (account.journal.group) to those belonging to the given company IDs. */
function scopedLedgers(db, companyIds) {
  return search(db, 'account.journal.group')
    .filter((item) => companyIds.includes(item.company_id ?? 1))
    .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10));
}

/** Filter journals to the selected company scope and optional active ledger. */
function scopedJournals(db, companyIds, ledger) {
  return search(db, 'account.journal').filter(
    (j) => (!j.company_id || companyIds.includes(j.company_id)) && (!ledger || j.journal_group_id === ledger.id),
  );
}

export { reportLineKey };

export function reportHierarchyRows(db, line, openCodes) {
  const rows = [];
  const visit = (nodes, depth) => {
    for (const node of nodes) {
      if (node.group) {
        const key = `${reportLineKey(line)}:group:${node.group.id}`;
        const previous = node.values.at(-2);
        const current = node.values.at(-1);
        const variance = node.values.length > 1 ? { amount: current - previous, pct: previous ? Math.round((current - previous) / Math.abs(previous) * 10000) / 100 : null } : null;
        rows.push({ ...node, key, depth, variance });
        if (openCodes.has(key)) visit(node.children, depth + 1);
      } else rows.push({ ...node, depth });
    }
  };
  visit(reportAccountHierarchy(db, line.accountRows), 1);
  return rows;
}

export function displayPeriodArray(items, reverse = false) {
  return reverse ? [...items].reverse() : items;
}

function displayPeriodChunks(items, reverse = false, chunkSize = 1) {
  if (!reverse || !Array.isArray(items) || chunkSize <= 1) return displayPeriodArray(items, reverse);
  const out = [];
  for (let i = items.length; i > 0; i -= chunkSize) {
    out.push(...items.slice(Math.max(0, i - chunkSize), i));
  }
  return out;
}

function sortReportRows(rows, colIdx, dir) {
  if (colIdx == null || !dir) return rows;
  const cmp = (a, b) => {
    const va = a.values?.[colIdx];
    const vb = b.values?.[colIdx];
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    const base = typeof va === 'number' && typeof vb === 'number'
      ? va - vb
      : String(va).localeCompare(String(vb));
    return dir === 'asc' ? base : -base;
  };
  const byId = new Map(rows.filter((r) => r.id != null).map((r) => [r.id, r]));
  const byCode = new Map(rows.filter((r) => r.code).map((r) => [r.code, r]));
  const children = new Map(rows.map((r) => [r, []]));
  const roots = [];
  for (const row of rows) {
    const parent = row.id != null
      ? (row.parent_id != null ? byId.get(row.parent_id) : null)
      : (row.parent_code ? byCode.get(row.parent_code) : null);
    if (parent && children.has(parent)) children.get(parent).push(row);
    else roots.push(row);
  }
  const out = [];
  const visit = (list) => {
    for (const item of [...list].sort(cmp)) {
      out.push(item);
      visit(children.get(item) ?? []);
    }
  };
  visit(roots);
  return out;
}

/** The accounts a hierarchy group covers, its descendants included. */
const groupAccountIds = (node) => {
  if (!node.group) return node.account ? [node.account.id] : [];
  return (node.children ?? []).flatMap((child) => groupAccountIds(child));
};

/** Build structured CSV/XLSX rows from computed report data (preserving hierarchy indentation and numeric values). */
export function configurableReportExportRows(data, openCodes = new Set(), unit = 'decimals', options = {}) {
  if (!data) return [];
  const negativeFormat = options.negativeFormat ?? 'minus';
  const formatCsvNegatives = Boolean(options.formatCsvNegatives);
  const displayCells = Boolean(options.displayCells);
  const formatAmount = (value) => value == null ? '' : unit === 'decimals' ? reportMoney(value, options.currency, negativeFormat) : formatScaledNumber(scaledReportAmount(value, unit), negativeFormat);
  const formatCsvNumber = (num, hasDecimals = true) => {
    if (formatCsvNegatives && negativeFormat === 'parentheses' && Number.isFinite(num) && num < 0) {
      return hasDecimals ? `(${Math.abs(num).toFixed(2)})` : `(${Math.abs(num)})`;
    }
    return num;
  };
  const reversePeriods = Boolean(data.reversePeriods);
  const chunkSize = data.reportColumns?.length > 1 ? data.reportColumns.length : 1;
  const headers = displayPeriodChunks(data.headers, reversePeriods, chunkSize);
  const columnMeta = data.columnMeta?.length ? displayPeriodChunks(data.columnMeta, reversePeriods, chunkSize) : null;
  const headerLabels = [...headers, ...(data.lineComparison ? ['%'] : []), ...(data.showVariance ? ['Variance', ...(data.showGrowth !== false ? [data.growthDisplay === 'amount' ? 'Amount' : '%'] : [])] : [])]
    .map((header) => (data.rawHeaders ? t(header) : header.split(' ').map((part) => t(part)).join(' ')));
  if (data.unitLabel && !displayCells) for (let index = 0; index < headers.length; index++) {
    const col = columnMeta?.[index];
    if (!col || (col.figure_type ?? 'monetary') === 'monetary') headerLabels[index] += ` (${data.unitLabel})`;
  }
  const budgets = options.budgetColumns ?? [];
  const budgetAmountForLine = options.budgetAmountForLine;
  const budgetCells = (line, actual, accountIds = null) => budgets.flatMap((budget) => {
    const value = accountIds ? budgetAmountForLine(budgetForAccounts(budget, accountIds), line) : budgetAmountForLine(budget, line);
    const percent = linePercentage(actual, value);
    return [displayCells ? (value ? formatAmount(value) : '') : (value == null ? '' : formatCsvNumber(scaledReportAmount(value, unit), unit === 'decimals')), percent == null ? '' : `${percent}${t('%')}`];
  });
  const rows = [[t('Report Lines'), ...headerLabels, ...budgets.flatMap((budget) => [`${t('Budget')} ${budget.name}`, t('% of Budget')])]];
  const formatExportCell = (v, index) => {
    if (v == null || v === '') return '';
    const col = columnMeta?.[index];
    if (displayCells) return col ? formatReportColumnValue(v, col, { unit, negativeFormat, currency: options.currency, currencyCode: options.currency?.name, formatMonetary: (value) => reportMoney(value, options.currency, negativeFormat) }) : formatAmount(v);
    if (!col) {
      const num = Number(v);
      return Number.isFinite(num) ? formatCsvNumber(scaledReportAmount(num, unit), unit === 'decimals') : String(v);
    }
    const figureType = col.figure_type ?? 'monetary';
    if (col.blank_if_zero) {
      if (NUMERIC_FIGURE_TYPES.has(figureType) && Number(v) === 0) return '';
      if (figureType === 'boolean' && !v) return '';
    }
    if (figureType === 'monetary') {
      const num = Number(v);
      return Number.isFinite(num) ? formatCsvNumber(scaledReportAmount(num, unit), unit === 'decimals') : String(v);
    }
    if (figureType === 'integer') {
      const num = Number(v);
      return Number.isFinite(num) ? formatCsvNumber(Math.round(num), false) : String(v);
    }
    if (figureType === 'float') {
      const num = Number(v);
      return Number.isFinite(num) ? formatCsvNumber(num, true) : String(v);
    }
    return formatReportColumnValue(v, col, { unit, negativeFormat });
  };
  const formatVariance = (variance) => (
    data.showVariance
      ? [
          variance?.amount == null ? '' : displayCells ? formatAmount(variance.amount) : formatCsvNumber(scaledReportAmount(variance.amount, unit), unit === 'decimals'),
          ...(data.showGrowth !== false ? [data.growthDisplay === 'amount' ? (variance?.amount == null ? '' : displayCells ? formatAmount(variance.amount) : formatCsvNumber(scaledReportAmount(variance.amount, unit), unit === 'decimals')) : (variance?.pct == null ? '' : `${variance.pct}${t('%')}`)] : []),
        ]
      : []
  );
  const indent = (depth, label) => `${'  '.repeat(Math.max(0, Number(depth) || 0))}${label}`;
  for (const line of data.rows) {
    const depth = Number(line.depth) || 0;
    const lineValues = displayPeriodChunks(line.values, reversePeriods, chunkSize);
    options.rowMetadata?.push({ code: line.code ?? '', level: depth, strong: Boolean(line.strong), side: line.snapshotSide });
    rows.push([
      indent(depth, t(line.name)),
      ...lineValues.map((v, idx) => formatExportCell(v, idx)),
      ...(data.lineComparison ? [linePercentage(lineValues[0], data.baseValue) == null ? '' : `${linePercentage(lineValues[0], data.baseValue)}${t('%')}`] : []),
      ...formatVariance(line.variance),
      ...budgetCells(line, budgetActualFor(data.budgetActuals, line)),
    ]);
    if (isExpandableLine(line) && openCodes?.has(reportLineKey(line))) {
      for (const acc of data.hierarchyDb ? reportHierarchyRows(data.hierarchyDb, line, openCodes) : line.accountRows.map((item) => ({ ...item, depth: 1 }))) {
        const accValues = displayPeriodChunks(acc.values, reversePeriods, chunkSize);
        options.rowMetadata?.push({ code: acc.account?.code ?? acc.group?.code_prefix_start ?? '', level: depth + acc.depth, strong: false, side: line.snapshotSide });
        rows.push([
          indent(depth + acc.depth, acc.group ? `${acc.group.code_prefix_start ?? ''} ${acc.group.name}` : `${acc.account.code} ${acc.account.name}`),
          ...accValues.map((v, idx) => formatExportCell(v, idx)),
          ...(data.lineComparison ? [linePercentage(accValues[0], data.baseValue) == null ? '' : `${linePercentage(accValues[0], data.baseValue)}${t('%')}`] : []),
          ...formatVariance(acc.variance),
          ...budgetCells(line, budgetActualFor(data.budgetActuals, line, acc.group ? groupAccountIds(acc) : [acc.account.id]), acc.group ? groupAccountIds(acc) : [acc.account.id]),
        ]);
      }
    }
  }
  const blankActuals = Array(headerLabels.length).fill('');
  if (budgets.some((budget) => budget.unmatched)) rows.push([
    t('Plans without a profit and loss account'), ...blankActuals,
    ...budgets.flatMap((budget) => [budget.unmatched ? (displayCells ? formatAmount(budget.unmatched) : formatCsvNumber(scaledReportAmount(budget.unmatched, unit), unit === 'decimals')) : '', '']),
  ]);
  if (budgets.length) rows.push([
    t('Total'), ...blankActuals,
    ...budgets.flatMap((budget) => [displayCells ? formatAmount(budget.planned) : formatCsvNumber(scaledReportAmount(budget.planned, unit), unit === 'decimals'), '']),
  ]);
  return rows;
}

/** Render an editable account.report either by record ID or by standard statement kind ('pnl' / 'balance'). */
export function ConfigurableReportPage({ id, statementKind = null, title = null, params = null, auditId = null }) {
  const sourceDb = useDb();
  const requestedAuditId = Number(auditId ?? params?.get?.('audit_id') ?? 0) || null;
  const candidateAudit = requestedAuditId ? read(sourceDb, 'account.return', requestedAuditId) : null;
  const auditRecord = candidateAudit && isAuditReturn(candidateAudit, sourceDb) ? candidateAudit : null;
  const initialReport = statementKind ? findStatementReport(sourceDb, statementKind) : (sourceDb.records['account.report'] ?? []).find((item) => item.id === Number(id));
  const initialFilter = initialReport?.default_opening_date_filter ?? (statementKind === 'balance' ? 'today' : 'this_year');
  const initialPeriodKey = ({ this_year: 'year', this_quarter: 'quarter', this_month: 'month', today: 'today', previous_month: 'previous_month', previous_quarter: 'previous_quarter', previous_year: 'previous_year' })[initialFilter] ?? 'year';
  const [companyId, setCompanyId] = useState(() => (auditRecord ? String(auditRecord.company_id ?? 1) : 'all'));
  const [selectedReportId, setSelectedReportId] = useState(null);
  const [selectedSectionId, setSelectedSectionId] = useState(null);
  const [sortState, setSortState] = useState(null);
  const [periodKey, setPeriodKey] = useState(() => (auditRecord ? 'custom' : initialPeriodKey));
  const [comparison, setComparison] = useState('none');
  const [previousPeriods, setPreviousPeriods] = useState('1');
  const [periodOrder, setPeriodOrder] = useState('desc');
  const [roundingUnit, setRoundingUnit] = useState('decimals');
  const [hierarchy, setHierarchy] = useState(initialReport?.filter_hierarchy === 'by_default');
  const [baseLine, setBaseLine] = useState('');
  const [growthDisplay, setGrowthDisplay] = useState('percent');
  const [ledgerId, setLedgerId] = useState('');
  const [journalIds, setJournalIds] = useState([]);
  const [includeUnposted, setIncludeUnposted] = useState(false);
  const [hideZeroLines, setHideZeroLines] = useState(initialReport?.filter_hide_0_lines === 'by_default');
  const [analyticAccountIds, setAnalyticAccountIds] = useState([]);
  const [from, setFrom] = useState(() => auditRecord?.date_from || `${today().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(() => auditRecord?.date_to || (statementKind ? today() : `${today().slice(0, 4)}-12-31`));
  const [groupId, setGroupId] = useState('');
  const [openCodes, setOpenCodes] = useState(() => new Set());
  const [isPrinting, setIsPrinting] = useState(false);
  const [budgetIds, setBudgetIds] = useState([]);
  const [cashBasis, setCashBasis] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [fiscalPositionId, setFiscalPositionId] = useState('all');
  const [selectedFilterId, setSelectedFilterId] = useState('');
  const [pdfError, setPdfError] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [snapshotId, setSnapshotId] = useState(null);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');

  const { companyDb, availableCompanies, companies, selectedCompany } = reportCompanyScope(sourceDb, companyId, { allowAll: true });
  const primaryCompanyId = selectedCompany === 'all' ? currentCompany(companyDb) : Number(selectedCompany);
  const companyIds = auditRecord ? [auditRecord.company_id ?? 1] : (statementKind ? selectedCompanyIds(companies, selectedCompany) : null);

  const baseReport = statementKind
    ? (findStatementReport(companyDb, statementKind, primaryCompanyId) ?? findStatementReport(companyDb, statementKind))
    : (companyDb.records['account.report'] ?? []).find((r) => r.id === Number(id) && r.active !== false);
  if (!baseReport) {
    return (
      <main className="action">
        <h1>{t(title || 'Accounting Report')}</h1>
        <p>{t('Report not found')}</p>
      </main>
    );
  }
  const availabilityCompanyId = statementKind ? primaryCompanyId : (baseReport.company_id ?? primaryCompanyId);
  if (!isReportAvailable(companyDb, baseReport, availabilityCompanyId)) {
    return (
      <main className="action">
        <h1>{t(title || baseReport.name || 'Accounting Report')}</h1>
        <p role="alert">{t('This report is not available for the selected company.')}</p>
      </main>
    );
  }
  const allActiveReports = (companyDb.records['account.report'] ?? []).filter((r) => r.active !== false);
  const baseRootId = baseReport.root_report_id || baseReport.id;
  const familyRoot = allActiveReports.find((r) => r.id === baseRootId) ?? null;
  const familyVariants = allActiveReports
    .filter((r) => r.root_report_id === baseRootId)
    .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || a.id - b.id);
  const availableVariants = familyVariants.filter((r) => isReportAvailable(companyDb, r, availabilityCompanyId));
  const variantOptions = [
    ...(familyRoot && isReportAvailable(companyDb, familyRoot, availabilityCompanyId) ? [familyRoot] : []),
    ...availableVariants,
  ].filter((item, idx, arr) => arr.findIndex((other) => other.id === item.id) === idx);
  const report = (selectedReportId != null && variantOptions.find((r) => r.id === selectedReportId)) || baseReport;
  const snapshotCompanyId = statementKind ? primaryCompanyId : (report.company_id ?? auditRecord?.company_id ?? 1);
  const snapshots = reportSnapshotsFor(sourceDb, report.id, snapshotCompanyId);
  const snapshot = snapshots.find((item) => item.id === snapshotId);
  if (snapshot) return <SnapshotView snapshot={snapshot} db={sourceDb} onBack={() => setSnapshotId(null)} />;
  const showVariantSelector = Boolean((baseReport.root_report_id && variantOptions.length > 1) || availableVariants.length > 0);
  const variantLabel = (r) => {
    const country = r.country_id ? read(companyDb, 'res.country', r.country_id) : null;
    return country?.code ? `${r.name} (${country.code})` : r.name;
  };
  const sections = report.use_sections
    ? (report.section_report_ids ?? [])
        .map((secId) => allActiveReports.find((r) => r.id === secId))
        .filter(Boolean)
    : [];
  const activeSection = sections.length
    ? (sections.find((s) => s.id === selectedSectionId) ?? sections[0])
    : null;
  const { effectiveReport, effectiveColumns } = resolveCompositeSectionTarget(companyDb, report, activeSection);

  const ledgers = statementKind ? scopedLedgers(companyDb, companyIds) : [];
  const ledger = statementKind ? (ledgers.find((item) => item.id === Number(ledgerId)) ?? null) : null;
  const availableJournals = statementKind ? scopedJournals(companyDb, companyIds, ledger) : [];
  const selectedJournalIds = statementKind ? journalIds.filter((jId) => availableJournals.some((j) => j.id === jId)) : [];
  const targetJournalIds = statementKind && (selectedJournalIds.length || ledger)
    ? (selectedJournalIds.length ? selectedJournalIds : availableJournals.map((journal) => journal.id))
    : null;
  const onCompanyChange = (nextCompany) => {
    setCompanyId(nextCompany);
    setSelectedReportId(null);
    setSelectedSectionId(null);
    setSortState(null);
    if (!statementKind) return;
    const nextIds = selectedCompanyIds(companies, nextCompany);
    const nextPrimaryId = nextCompany === 'all' ? currentCompany(companyDb) : Number(nextCompany);
    const nextReport = findStatementReport(companyDb, statementKind, nextPrimaryId) ?? findStatementReport(companyDb, statementKind);
    setHierarchy(nextReport?.filter_hierarchy === 'by_default');
    setHideZeroLines(nextReport?.filter_hide_0_lines === 'by_default');
    setComparison('none');
    setBaseLine('');
    const nextLedger = scopedLedgers(companyDb, nextIds).find((item) => item.id === Number(ledgerId)) ?? null;
    if (!nextLedger && ledgerId) setLedgerId('');
    const allowedJournalIds = new Set(scopedJournals(companyDb, nextIds, nextLedger).map((j) => j.id));
    setJournalIds((prev) => prev.filter((jId) => allowedJournalIds.has(jId)));
    const nextAnalytic = search(companyDb, 'account.analytic.account').filter((a) => !a.company_id || nextIds.includes(a.company_id));
    const allowedAnalyticIds = new Set(nextAnalytic.map((a) => a.id));
    setAnalyticAccountIds((prev) => prev.filter((id) => allowedAnalyticIds.has(id)));
    if (groupId && nextReport) {
      const nextGroups = search(companyDb, 'account.report.horizontal.group').filter((g) => (
        (g.company_id ?? 1) === nextPrimaryId
        && ((g.report_ids ?? []).includes(nextReport.id) || !(g.report_ids ?? []).length)
      ));
      if (!nextGroups.some((g) => g.id === Number(groupId))) setGroupId('');
    }
  };
  const db = targetJournalIds
    ? {
        ...companyDb,
        records: {
          ...companyDb.records,
          'account.move': (companyDb.records['account.move'] ?? []).filter((move) =>
            (!ledger || (move.company_id ?? 1) === ledger.company_id) && targetJournalIds.includes(move.journal_id),
          ),
        },
      }
    : companyDb;

  const reportCompany = report.company_id ?? auditRecord?.company_id ?? 1;
  const periodCompanyId = statementKind ? primaryCompanyId : reportCompany;
  const currency = findCompanyCurrencyRecord(companyDb, periodCompanyId);
  const activeCashBasis = Boolean(report.filter_cash_basis && cashBasis);
  const negativeFormat = companyNegativeFormat(companyDb, statementKind ? selectedCompany : reportCompany);
  const fmtMoney = (v) => reportMoney(v, currency, negativeFormat);
  const fmtBudget = (v) => roundingUnit === 'decimals' ? fmtMoney(v) : formatScaledNumber(scaledReportAmount(v, roundingUnit), negativeFormat);
  const foreignVatFps = report.allow_foreign_vat
    ? (statementKind && selectedCompany === 'all'
        ? foreignVatFiscalPositions(companyDb).filter((fp) => companyIds.every((cId) => !fp.company_id || fp.company_id === cId))
        : foreignVatFiscalPositions(companyDb, periodCompanyId))
    : [];
  const activeFiscalPositionId = foreignVatFps.some((fp) => String(fp.id) === String(fiscalPositionId)) || fiscalPositionId === 'domestic'
    ? String(fiscalPositionId)
    : 'all';
  const filteredDb = report.allow_foreign_vat && foreignVatFps.length > 0 && activeFiscalPositionId !== 'all'
    ? filterDbByFiscalPosition(db, { company_id: periodCompanyId, fiscalPositionId: activeFiscalPositionId })
    : db;
  const useFiscalPeriods = report.use_fiscal_periods !== false;
  const preset = periodKey.startsWith('previous_') ? periodKey.slice(9) : periodKey;
  const period = periodKey === 'custom' ? { from: report.filter_date_range === false ? '' : from, to }
    : periodKey === 'today' ? { from: today(), to: today() }
      : reportPeriodRange(companyDb, preset, { companyId: periodCompanyId, offset: periodKey.startsWith('previous_') ? -1 : 0, useFiscalPeriods });
  const comparable = periodKey !== 'all';
  const activePeriodKey = ['month', 'quarter', 'year'].includes(periodKey) ? periodKey : 'custom';
  const hasDateComparison = comparable && comparison !== 'none' && comparison !== 'report_line';
  const parsedPreviousPeriods = Number(previousPeriods);
  const isValidPreviousPeriods = previousPeriods !== '' && Number.isInteger(parsedPreviousPeriods) && parsedPreviousPeriods >= 1 && parsedPreviousPeriods <= MAX_PREVIOUS_PERIODS;
  const previousPeriodError = hasDateComparison && comparison === 'previous' && !isValidPreviousPeriods
    ? 'Choose a valid previous period count'
    : null;
  const reversePeriods = hasDateComparison && periodOrder === 'desc';
  const periodError = customPeriodError(activePeriodKey, period, { requireFrom: report.filter_date_range !== false && hasDateComparison });
  const canComputePeriods = !periodError && !previousPeriodError;
  const groups = comparable
    ? search(companyDb, 'account.report.horizontal.group').filter((g) => (
      (g.company_id ?? 1) === (statementKind ? primaryCompanyId : reportCompany)
      && ((g.report_ids ?? []).includes(report.id) || (statementKind && !(g.report_ids ?? []).length))
    ))
    : [];
  const hasGroupSelection = comparable && String(groupId ?? '').trim() !== '';
  const group = hasGroupSelection ? (groups.find((g) => g.id === Number(groupId)) ?? null) : null;
  const groupSelectionError = hasGroupSelection && !group ? 'Horizontal group is not available for this report' : null;
  const budgetCompanyIds = targetCompanyIds(db, report, group, { companyIds });
  const analyticAccounts = search(companyDb, 'account.analytic.account').filter(
    (a) => !a.company_id || (companyIds ? companyIds.includes(a.company_id) : a.company_id === reportCompany),
  );
  // Odoo's Profit and Loss "Budgets" option: budget and achievement columns next to the report amounts.
  // The budgets follow the selected companies: an all-company report shows every selected budget.
  const availableBudgets = [
    ...(statementKind === 'pnl' && budgetCompanyIds.length ? filterReportBudgets(companyDb, { companyIds: budgetCompanyIds, includeDraft: false }) : []),
    ...(report.filter_budgets && budgetCompanyIds.length ? availableFinancialBudgets(companyDb, { companyIds: budgetCompanyIds }).map((budget) => ({ ...budget, id: `${FINANCIAL_BUDGET_PREFIX}${budget.id}` })) : []),
  ];
  const activeBudgetIds = availableBudgets.filter((budget) => budgetIds.includes(budget.id)).map((budget) => budget.id);
  let data = null;
  let computeError = null;
  // The comparison periods the screen shows; the PDF export sends the same ones.
  const comparisonPeriod = period.from ? period : { ...period, from: period.to };
  let periods = [{ ...period, label: '' }];
  if (hasDateComparison && canComputePeriods) {
    try {
      periods = activePeriodKey !== 'custom'
        ? periodsFor(activePeriodKey, comparison, comparisonPeriod, { db: companyDb, companyId: periodCompanyId, count: parsedPreviousPeriods, useFiscalPeriods })
        : periodsFor(activePeriodKey, comparison, comparisonPeriod, { count: parsedPreviousPeriods });
    } catch {
      periods = [{ ...period, label: '' }];
    }
  }
  if (!periodError && !previousPeriodError && !groupSelectionError) {
    try {
      data = compareConfigurableReport(
        filteredDb,
        effectiveReport,
        periods,
        period,
        group,
        {
          companyIds,
          reportingCompanyId: periodCompanyId,
          analyticAccountIds,
          includeUnposted,
          hideZeroLines,
          includeZeroRows: Boolean(statementKind),
          cashBasis: activeCashBasis,
          reportColumns: effectiveColumns,
          parentReportId: report.id,
          parentKind: report.kind,
        },
      );
      data.showGrowth = report.filter_growth_comparison !== false && data.showVariance;
      data.growthDisplay = growthDisplay;
      data.lineComparison = comparison === 'report_line';
      data.reversePeriods = reversePeriods;
      data.baseValue = data.rows.find((line) => reportLineKey(line) === baseLine)?.values[0] ?? null;
      if (hierarchy && report.filter_hierarchy !== 'never') data.hierarchyDb = filteredDb;
    } catch (error) {
      console.error('Could not compute configurable report:', error, {
        reportId: report.id,
        statementKind,
        period,
        comparison,
      });
      computeError = error?.message || 'Could not compute report';
    }
  }
  // A broken budget never takes the report down: it is reported on its own column.
  let budgetColumns = [];
  let budgetError = null;
  if (activeBudgetIds.length && data) {
    try {
      const financialIds = activeBudgetIds.filter((id) => String(id).startsWith(FINANCIAL_BUDGET_PREFIX));
      const analyticIds = activeBudgetIds.filter((id) => !String(id).startsWith(FINANCIAL_BUDGET_PREFIX));
      budgetColumns = [
        ...profitAndLossBudgetColumns(db, { budgetIds: analyticIds, period, company_id: primaryCompanyId, analyticAccountIds }),
        ...financialBudgetColumns(db, { budgetIds: financialIds, period, companyIds: budgetCompanyIds, reportingCompanyId: periodCompanyId }),
      ];
    } catch (error) {
      console.error('Could not compute the budget columns:', error, { budgetIds: activeBudgetIds, period });
      budgetError = error?.message || 'Could not compute the budget';
    }
    budgetError = budgetError ?? budgetColumns.find((budget) => budget.error)?.error ?? null;
  }
  const allowAuditStatus = Boolean(auditRecord && (effectiveReport.allow_account_audit_status_on_lines || report.allow_account_audit_status_on_lines));
  const auditPeriodMatches = Boolean(
    auditRecord
    && (!auditRecord.date_to || period.to === auditRecord.date_to)
    && (report.filter_date_range === false || !auditRecord.date_from || period.from === auditRecord.date_from)
    && (!statementKind || selectedCompany === String(auditRecord.company_id ?? 1))
  );
  let budgetActualError = null;
  if (data && budgetColumns.length) {
    try {
      data.budgetActuals = budgetActuals(filteredDb, effectiveReport, period, { companyIds: budgetCompanyIds, reportingCompanyId: periodCompanyId, analyticAccountIds, includeUnposted, cashBasis: activeCashBasis, parentReportId: report.id, parentKind: report.kind });
    } catch (error) {
      console.error('Could not compute the budget actuals:', error);
      budgetActualError = error?.message || 'Could not compute the budget';
      data.budgetActuals = new Map();
    }
  }
  const inlineError = periodError ?? previousPeriodError ?? groupSelectionError ?? computeError ?? budgetError ?? budgetActualError ?? (auditError || null);
  const { accountIds: budgetAccountIds, amountForLine: budgetAmountForLine } = budgetLineResolver({
    db,
    filteredDb,
    report: effectiveReport,
    period,
    rows: data?.rows ?? [],
    companyIds: budgetCompanyIds,
    analyticAccountIds,
    reviewMode: reportReviewMode(period, { includeUnposted }),
    cashBasis: activeCashBasis,
  });
  if (data) data.rows = data.rows.map((line) => augmentBudgetAccounts(db, line, budgetColumns, budgetAccountIds));
  const expandableCodes = data ? data.rows.filter(isExpandableLine).flatMap((line) => {
    const keys = [reportLineKey(line)];
    const visit = (nodes) => nodes.forEach((node) => { if (node.group) { keys.push(`${reportLineKey(line)}:group:${node.group.id}`); visit(node.children); } });
    if (data.hierarchyDb) visit(reportAccountHierarchy(db, line.accountRows));
    return keys;
  }) : [];
  const toggle = (code) => setOpenCodes((prev) => toggleReportFold(prev, code));

  const chunkSize = data?.reportColumns?.length > 1 ? data.reportColumns.length : 1;
  const displayedHeaders = data ? displayPeriodChunks(data.headers, reversePeriods, chunkSize) : [];
  const displayedColumnMeta = data?.columnMeta?.length ? displayPeriodChunks(data.columnMeta, reversePeriods, chunkSize) : null;
  const canonicalColIndices = data
    ? displayPeriodChunks(data.headers.map((_, idx) => idx), reversePeriods, chunkSize)
    : [];
  const activeSort = sortState && displayedColumnMeta?.[sortState.index]?.sortable
    ? { ...sortState, canonicalIndex: canonicalColIndices[sortState.index] }
    : null;
  const sortedRows = data
    ? (activeSort ? sortReportRows(data.rows, activeSort.canonicalIndex, activeSort.dir) : data.rows)
    : [];
  const displayedRows = report.search_bar ? filterReportLinesBySearch(sortedRows, searchQuery, t) : sortedRows;
  const searchOpenCodes = (() => {
    const q = report.search_bar ? String(searchQuery ?? '').trim().toLowerCase() : '';
    if (!q || !data) return new Set();
    const matched = new Set();
    const matchesAccount = (acc) => `${acc.account?.code ?? ''} ${acc.account?.name ?? ''}`.toLowerCase().includes(q);
    for (const line of displayedRows) {
      if (!isExpandableLine(line)) continue;
      const lineKey = reportLineKey(line);
      if ((line.accountRows ?? []).some(matchesAccount)) {
        matched.add(lineKey);
        if (data.hierarchyDb) {
          const visit = (nodes) => {
            let hasMatch = false;
            for (const node of nodes) {
              if (node.group) {
                const groupMatch = visit(node.children);
                if (groupMatch || `${node.group.code_prefix_start ?? ''} ${node.group.name ?? ''}`.toLowerCase().includes(q)) {
                  matched.add(`${lineKey}:group:${node.group.id}`);
                  hasMatch = true;
                }
              } else if (matchesAccount(node)) {
                hasMatch = true;
              }
            }
            return hasMatch;
          };
          visit(reportAccountHierarchy(data.hierarchyDb, line.accountRows));
        }
      }
    }
    return matched;
  })();
  const effectiveOpenCodes = searchOpenCodes.size ? new Set([...openCodes, ...searchOpenCodes]) : openCodes;
  const splitRowsResult = splitReportRows(displayedRows);
  const toggleSort = (index) => {
    setSortState((prev) => {
      if (!prev || prev.index !== index) return { index, dir: 'asc' };
      if (prev.dir === 'asc') return { index, dir: 'desc' };
      return null;
    });
  };

  const exportCsv = () => {
    if (!data) return;
    const baseName = statementKind || report.code || report.name || 'report';
    downloadCsv(`${String(baseName).toLowerCase().replace(/\s+/g, '_')}.csv`, configurableReportExportRows({ ...data, rows: displayedRows }, effectiveOpenCodes, roundingUnit, { negativeFormat, formatCsvNegatives: true, budgetColumns, budgetAmountForLine }));
  };

  const xlsxCols = displayedColumnMeta;
  const columnTypes = data ? [
      'text',
      ...(xlsxCols
        ? xlsxCols.map((col) => (['monetary', 'integer', 'float'].includes(col.figure_type ?? 'monetary') ? 'number' : 'text'))
        : data.headers.map(() => 'number')),
      ...(data.lineComparison ? ['text'] : []),
      ...(data.showVariance ? ['number', ...(data.showGrowth ? [growthDisplay === 'amount' ? 'number' : 'text'] : [])] : []),
      ...budgetColumns.flatMap(() => ['number', 'text']),
    ] : [];

  const exportXlsx = () => {
    if (!data) return;
    const baseName = statementKind || report.code || report.name || 'report';
    const sheetName = title || report.name || baseName;
    downloadXlsx(
      `${String(baseName).toLowerCase().replace(/\s+/g, '_')}.xlsx`,
      configurableReportExportRows({ ...data, rows: displayedRows }, effectiveOpenCodes, roundingUnit, { negativeFormat, budgetColumns, budgetAmountForLine }),
      { sheetName, columnTypes, negativeFormat },
    );
  };

  // The server builds the same rows the screen shows, from the same model functions and filters.
  const pdfKind = statementKind ?? (['pnl', 'balance'].includes(report.kind) ? report.kind : 'configurable');
  // The "All companies" selection aggregates the same companies the screen shows.
  const pdfCompanyIds = !statementKind && group ? [reportCompany, ...companies.map((company) => company.id).filter((id) => id !== reportCompany)] : statementKind && selectedCompany === 'all' ? [primaryCompanyId, ...companyIds.filter((id) => id !== primaryCompanyId)] : null;
  const downloadPdf = async () => {
    if (!pdfKind || !data) return;
    setPdfBusy(true);
    setPdfError('');
    try {
      await downloadReportPdf({
        report: pdfKind,
        // The definition shown on screen, so the PDF shows that report and not another one of the same kind.
        reportId: report.id,
        sectionId: activeSection?.id ?? null,
        from: period.from,
        to: period.to,
        company_id: statementKind ? (pdfCompanyIds ? null : primaryCompanyId) : reportCompany,
        company_ids: pdfCompanyIds,
        analyticAccountIds,
        includeUnposted,
        reviewMode: includeUnposted ? 'all' : undefined,
        cashBasis: activeCashBasis,
        fiscalPositionId: report.allow_foreign_vat && foreignVatFps.length > 0 ? activeFiscalPositionId : null,
        periods: hasDateComparison ? periods : null,
        journalIds: targetJournalIds,
        hideZeroLines,
        includeZeroRows: Boolean(statementKind),
        groupId: group?.id ?? null,
        budgetIds: activeBudgetIds,
        lang: uiLang,
      }, `${pdfKind === 'balance' ? 'balance-sheet' : pdfKind === 'pnl' ? 'profit-and-loss' : String(report.code || report.name || 'report').toLowerCase().replace(/\s+/g, '-')}.pdf`);
    } catch (error) {
      setPdfError(error?.message ?? t('Could not generate the PDF'));
    } finally {
      setPdfBusy(false);
    }
  };

  const printCompany = isPrinting ? documentCompany(companyDb, { company_id: statementKind ? primaryCompanyId : reportCompany }) : null;
  const currencySymbol = currency?.symbol || currency?.name || '';
  const unitLabel = ({ decimals: currencySymbol ? `.${currencySymbol}` : '', units: currencySymbol, thousands: `k${currencySymbol}`, millions: `M${currencySymbol}` })[roundingUnit];
  if (data) data.unitLabel = unitLabel;
  const scopedCompanyIds = isPrinting
    ? targetCompanyIds(companyDb, { ...report, company_id: reportCompany }, group, { companyIds })
    : [];
  const printCompanies = isPrinting
    ? (scopedCompanyIds.length
        ? scopedCompanyIds.map((cId) => documentCompany(companyDb, { company_id: cId }) || companies.find((c) => c.id === cId)).filter(Boolean)
        : (printCompany ? [printCompany] : []))
    : null;
  const periodComparisonControls = (
    <>
      {hasDateComparison && comparison === 'previous' && (
        <label className="inline-select">
          {t('Periods')}
          <input aria-label={t('Periods')} type="number" min={1} max={MAX_PREVIOUS_PERIODS} step={1} value={previousPeriods} onChange={(e) => setPreviousPeriods(e.target.value)} style={{ width: '4.5rem' }} />
        </label>
      )}
      {hasDateComparison && (
        <label className="inline-select">
          {t('Period order')}
          <select aria-label={t('Period order')} value={periodOrder} onChange={(e) => setPeriodOrder(e.target.value)}>
            <option value="desc">{t('Descending')}</option>
            <option value="asc">{t('Ascending')}</option>
          </select>
        </label>
      )}
    </>
  );
  const budgetControl = availableBudgets.length > 0 && (
    <label className="inline-select">
      {t('Budgets')}
      <select
        aria-label={t('Budgets')}
        multiple
        value={activeBudgetIds}
        onChange={(e) => setBudgetIds(Array.from(e.target.selectedOptions).map((option) => option.value.startsWith(FINANCIAL_BUDGET_PREFIX) ? option.value : Number(option.value)))}
      >
        {availableBudgets.map((budget) => <option key={budget.id} value={budget.id}>{budget.name}</option>)}
      </select>
    </label>
  );
  const controls = (
    <>
      <div className="control-panel">
        <h1 className="cp-title">{statementKind ? t(title || report.name) : report.name}</h1>
        {showVariantSelector && (
          <label className="inline-select">
            {t('Variant')}
            <select
              aria-label={t('Variant')}
              value={String(report.id)}
              onChange={(e) => {
                setSelectedReportId(Number(e.target.value));
                setSelectedSectionId(null);
                setOpenCodes(new Set());
                setBaseLine('');
                setSortState(null);
              }}
            >
              {variantOptions.map((item) => <option key={item.id} value={item.id}>{variantLabel(item)}</option>)}
            </select>
          </label>
        )}
        {statementKind ? (
          <>
            <label className="inline-select">
              {t('Period')}
              <select value={periodKey} disabled={Boolean(auditRecord)} onChange={(e) => setPeriodKey(e.target.value)}>
                <option value="month">{t('This Month')}</option>
                <option value="quarter">{t('This Quarter')}</option>
                <option value="year">{t('This Year')}</option>
                <option value="today">{t('Today')}</option>
                <option value="previous_month">{t('Last Month')}</option>
                <option value="previous_quarter">{t('Last Quarter')}</option>
                <option value="previous_year">{t('Last Year')}</option>
                <option value="all">{t('All Dates')}</option>
                <option value="custom">{t('Custom Period')}</option>
              </select>
            </label>
            {periodKey === 'custom' && (
              <>
                {report.filter_date_range !== false && <label>{t('From')}<input aria-label={t('From')} type="date" value={from} disabled={Boolean(auditRecord)} onChange={(e) => setFrom(e.target.value)} /></label>}
                <label>{t('To')}<input aria-label={t('To')} type="date" value={to} disabled={Boolean(auditRecord)} onChange={(e) => setTo(e.target.value)} /></label>
              </>
            )}
            <label className="inline-select">
              {t('Ledger')}
              <select aria-label={t('Ledger')} value={ledger ? String(ledger.id) : ''} onChange={(e) => { setLedgerId(e.target.value); setJournalIds([]); }}>
                <option value="">{t('All Ledgers')}</option>
                {ledgers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className="inline-select">
              {t('Journals')}
              <select aria-label={t('Journals')} multiple value={selectedJournalIds.map(String)} onChange={(e) => setJournalIds(selectedOptionIds(e))}>
                {availableJournals.map((item) => <option key={item.id} value={item.id}>{item.name} ({item.code})</option>)}
              </select>
            </label>
            {availableCompanies.length > 1 && (
              <CompanySelect companies={companies} value={selectedCompany} onChange={onCompanyChange} allowAll disabled={Boolean(auditRecord)} />
            )}
            {analyticAccounts.length > 0 && (
              <label className="inline-select">
                {t('Analytic Accounts')}
                <select
                  aria-label={t('Analytic Accounts')}
                  multiple
                  value={analyticAccountIds}
                  onChange={(e) => setAnalyticAccountIds(Array.from(e.target.selectedOptions).map((o) => Number(o.value)))}
                >
                  {analyticAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            )}
            {budgetControl}
            {comparable && (report.filter_period_comparison !== false || report.filter_line_comparison) && (
              <label className="inline-select">
                {t('Comparison')}
                <select value={comparison} onChange={(e) => { setComparison(e.target.value); if (e.target.value !== 'none') setGroupId(''); }}>
                  <option value="none">{t('No comparison')}</option>
                  {report.filter_period_comparison !== false && <><option value="previous">{t('Previous Period')}</option><option value="lastYear">{t('Same Period Last Year')}</option><option value="last3">{t('Last 3 Periods')}</option></>}
                  {report.filter_line_comparison && <option value="report_line">{t('Percentage of')}</option>}
                </select>
              </label>
            )}
            {periodComparisonControls}
            {comparable && (groups.length > 0 || hasGroupSelection) && (
              <label className="inline-select">
                {t('Horizontal Group')}
                <select aria-label={t('Horizontal Group')} value={group ? String(group.id) : String(groupId)} onChange={(e) => { setGroupId(e.target.value); if (e.target.value) setComparison('none'); }}>
                  <option value="">{t('None')}</option>
                  {groups.map((g) => <option value={g.id} key={g.id}>{g.name}</option>)}
                </select>
              </label>
            )}
            {!periodError && <span className="muted">{period.from ? `${period.from} → ${period.to}` : `≤ ${period.to}`}</span>}
          </>
        ) : (
          <>
            <label>
              {t('Horizontal Group')}
              <select aria-label={t('Horizontal Group')} value={group ? String(group.id) : String(groupId)} onChange={(e) => { setGroupId(e.target.value); if (e.target.value) setComparison('none'); }}>
                <option value="">{t('No Group')}</option>
                {groups.map((g) => <option value={g.id} key={g.id}>{g.name}</option>)}
              </select>
            </label>
            <label>{t('Period')}<select value={periodKey} disabled={Boolean(auditRecord)} onChange={(e) => setPeriodKey(e.target.value)}>
              <option value="year">{t('This Year')}</option><option value="quarter">{t('This Quarter')}</option><option value="month">{t('This Month')}</option><option value="today">{t('Today')}</option><option value="previous_month">{t('Last Month')}</option><option value="previous_quarter">{t('Last Quarter')}</option><option value="previous_year">{t('Last Year')}</option><option value="custom">{t('Custom Period')}</option>
            </select></label>
            {report.filter_date_range !== false && <label>{t('From')}<input aria-label={t('From')} type="date" value={periodKey === 'custom' ? from : period.from} disabled={Boolean(auditRecord)} onChange={(e) => { setFrom(e.target.value); setTo(period.to); setPeriodKey('custom'); }} /></label>}
            <label>{t('To')}<input aria-label={t('To')} type="date" value={periodKey === 'custom' ? to : period.to} disabled={Boolean(auditRecord)} onChange={(e) => { setFrom(period.from); setTo(e.target.value); setPeriodKey('custom'); }} /></label>
            {comparable && (report.filter_period_comparison !== false || report.filter_line_comparison) && (
              <label className="inline-select">
                {t('Comparison')}
                <select aria-label={t('Comparison')} value={comparison} onChange={(e) => { setComparison(e.target.value); if (e.target.value !== 'none') setGroupId(''); }}>
                  <option value="none">{t('No comparison')}</option>
                  {report.filter_period_comparison !== false && <><option value="previous">{t('Previous Period')}</option><option value="lastYear">{t('Same Period Last Year')}</option><option value="last3">{t('Last 3 Periods')}</option></>}
                  {report.filter_line_comparison && <option value="report_line">{t('Percentage of')}</option>}
                </select>
              </label>
            )}
            {periodComparisonControls}
            {budgetControl}
            {analyticAccounts.length > 0 && (
              <label className="inline-select">
                {t('Analytic Accounts')}
                <select
                  aria-label={t('Analytic Accounts')}
                  multiple
                  value={analyticAccountIds}
                  onChange={(e) => setAnalyticAccountIds(Array.from(e.target.selectedOptions).map((o) => Number(o.value)))}
                >
                  {analyticAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              </label>
            )}
          </>
        )}
        <label className="inline-select">
          <input type="checkbox" checked={includeUnposted} onChange={(e) => setIncludeUnposted(e.target.checked)} /> {t('Include Unposted Entries')}
        </label>
        <label>{t('Rounding Unit')}<select value={roundingUnit} onChange={(e) => setRoundingUnit(e.target.value)}>
          <option value="decimals">{t('Decimals')} (.{currencySymbol})</option><option value="units">{t('Units')} ({currencySymbol})</option><option value="thousands">{t('Thousands')} (k{currencySymbol})</option><option value="millions">{t('Millions')} (M{currencySymbol})</option>
        </select></label>
        {report.filter_hierarchy !== 'never' && <label><input type="checkbox" checked={hierarchy} onChange={(event) => setHierarchy(event.target.checked)} /> {t('Account Parents')}</label>}
        {comparison === 'report_line' && data && <label>{t('Percentage of')}<select aria-label={t('Percentage of')} value={baseLine} onChange={(event) => setBaseLine(event.target.value)}><option value="">{t('None')}</option>{data.rows.map((line) => <option key={reportLineKey(line)} value={reportLineKey(line)}>{t(line.name)}</option>)}</select></label>}
        {data?.showGrowth && <label>{t('Comparison in')}<select aria-label={t('Comparison in')} value={growthDisplay} onChange={(event) => setGrowthDisplay(event.target.value)}><option value="percent">{t('Percentage')}</option><option value="amount">{t('Amount')}</option></select></label>}
        {report.filter_hide_0_lines !== 'never' && <label className="inline-select">
          <input type="checkbox" checked={hideZeroLines} onChange={(e) => setHideZeroLines(e.target.checked)} /> {t('Hide lines at 0')}
        </label>}
        {report.filter_cash_basis && <label className="inline-select">
          <input type="checkbox" checked={cashBasis} onChange={(e) => setCashBasis(e.target.checked)} /> {t('Cash Basis')}
        </label>}
        {report.allow_foreign_vat && foreignVatFps.length > 0 && (
          <label className="inline-select">
            {t('Fiscal Position')}
            <select aria-label={t('Fiscal Position')} value={activeFiscalPositionId} onChange={(e) => setFiscalPositionId(e.target.value)}>
              <option value="all">{t('All')}</option>
              <option value="domestic">{t('Domestic')}</option>
              {foreignVatFps.map((fp) => (
                <option key={fp.id} value={fp.id}>{fp.name} ({fp.foreign_vat})</option>
              ))}
            </select>
          </label>
        )}
        {report.search_bar && (
          <input
            type="search"
            className="no-export"
            aria-label={t('Search')}
            placeholder={t('Search...')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        )}
        {report.filter_aml_ir_filters && (
          <SavedReportFilters
            db={sourceDb}
            reportId={report.id}
            companyId={statementKind ? selectedCompany : reportCompany}
            selectedFilterId={selectedFilterId}
            onSelectedChange={setSelectedFilterId}
            currentOptions={{
              periodKey,
              from,
              to,
              includeUnposted,
              hideZeroLines,
              hierarchy,
              cashBasis,
              roundingUnit,
              comparison,
              previousPeriods,
              periodOrder,
              growthDisplay,
              baseLine,
              ledgerId,
              journalIds,
              analyticAccountIds,
              groupId,
              budgetIds,
              selectedReportId,
              selectedSectionId,
              fiscalPositionId: activeFiscalPositionId,
            }}
            onApply={(opts) => {
              if (!opts || typeof opts !== 'object') return;
              if (!auditRecord && opts.periodKey) setPeriodKey(opts.periodKey);
              if (!auditRecord && opts.from != null) setFrom(opts.from);
              if (!auditRecord && opts.to != null) setTo(opts.to);
              if (opts.includeUnposted != null) setIncludeUnposted(Boolean(opts.includeUnposted));
              if (opts.hideZeroLines != null) setHideZeroLines(Boolean(opts.hideZeroLines));
              if (opts.hierarchy != null) setHierarchy(Boolean(opts.hierarchy));
              if (opts.cashBasis != null) setCashBasis(Boolean(opts.cashBasis));
              if (opts.roundingUnit) setRoundingUnit(opts.roundingUnit);
              if (opts.comparison) setComparison(opts.comparison);
              if (opts.previousPeriods != null) setPreviousPeriods(String(opts.previousPeriods));
              if (opts.periodOrder) setPeriodOrder(opts.periodOrder);
              if (opts.growthDisplay) setGrowthDisplay(opts.growthDisplay);
              if (opts.baseLine != null) setBaseLine(String(opts.baseLine));
              if (opts.ledgerId != null) setLedgerId(String(opts.ledgerId));
              if (Array.isArray(opts.journalIds)) setJournalIds(opts.journalIds);
              if (Array.isArray(opts.analyticAccountIds)) setAnalyticAccountIds(opts.analyticAccountIds);
              if (opts.groupId != null) setGroupId(String(opts.groupId));
              if (Array.isArray(opts.budgetIds)) setBudgetIds(opts.budgetIds);
              if ('selectedReportId' in opts) setSelectedReportId(opts.selectedReportId ?? null);
              if ('selectedSectionId' in opts) setSelectedSectionId(opts.selectedSectionId ?? null);
              if (opts.fiscalPositionId) setFiscalPositionId(String(opts.fiscalPositionId));
            }}
          />
        )}
        {(report.enable_snapshots || snapshots.length > 0) && <button type="button" className="btn sm" onClick={() => setSnapshotsOpen(!snapshotsOpen)}>{t('Snapshots')}</button>}
        {report.enable_snapshots && <button type="button" className="btn sm" disabled={!data} onClick={async () => {
          try {
            const options = { company_id: snapshotCompanyId, unitLabel, columnTypes, date_from: period.from, date_to: period.to, periods, comparison, periodOrder, roundingUnit, negativeFormat, hierarchy, openCodes: [...effectiveOpenCodes], hideZeroLines, includeUnposted, cashBasis: activeCashBasis, analyticAccountIds, companyIds: [...new Set([snapshotCompanyId, ...budgetCompanyIds])], budgetIds: activeBudgetIds, groupId, ledgerId, journalIds: targetJournalIds, fiscalPositionId: activeFiscalPositionId, searchQuery, currency_id: currency?.id ?? null };
            const rowMetadata = [];
            const snapshotRows = splitRowsResult.hasSplit ? [...splitRowsResult.left.map((line) => ({ ...line, snapshotSide: 'left' })), ...splitRowsResult.unsplit.map((line) => ({ ...line, snapshotSide: 'left' })), ...splitRowsResult.right.map((line) => ({ ...line, snapshotSide: 'right' }))] : displayedRows;
            const rows = configurableReportExportRows({ ...data, rows: snapshotRows }, effectiveOpenCodes, roundingUnit, { negativeFormat, budgetColumns, budgetAmountForLine, rowMetadata });
            const visibleRows = configurableReportExportRows({ ...data, rows: snapshotRows }, effectiveOpenCodes, roundingUnit, { negativeFormat, budgetColumns, budgetAmountForLine, currency, displayCells: true });
            const result = createReportSnapshot(getDb(), report, structuredSnapshotLines(rows, displayedRows, t, visibleRows, rowMetadata, { compact: true }), options, { login: getUser()?.login ?? 'local' });
            const saved = await commit(result.db);
            if (saved?.ok === false) throw new Error(saved.error);
            setSnapshotError('');
          } catch (error) { setSnapshotError(error.message); }
        }}>{t('Save Snapshot')}</button>}
        {snapshotError && <span role="alert">{t(snapshotError)}</span>}
        <span className="spacer" />
        {report.filter_unfold_all !== false && <ReportFoldAll keys={expandableCodes} open={openCodes} onToggle={() => setOpenCodes((prev) => toggleAllReportFolds(prev, expandableCodes))} />}
        {pdfKind && <button type="button" className="btn sm" disabled={!data || pdfBusy} onClick={downloadPdf}>{t('PDF')}</button>}
        {pdfError && <span role="alert">{t(pdfError)}</span>}
        <button type="button" className="btn sm" disabled={!data} onClick={() => setIsPrinting(true)}>{t('Print')}</button>
        <button type="button" className="btn sm" disabled={!data} onClick={exportCsv}>{t('Download CSV')}</button>
        <button type="button" className="btn sm" disabled={!data} onClick={exportXlsx}>{t('Export XLSX')}</button>
      </div>
      {snapshotsOpen && <div className="list-wrap"><table className="list"><thead><tr><th>{t('Name')}</th><th>{t('Period')}</th><th>{t('Created By')}</th><th>{t('Created on')}</th><th /></tr></thead><tbody>{snapshots.map((item) => <tr key={item.id}><td>{item.name}</td><td>{item.date_from ? formatDate(item.date_from) : ''} - {item.date_to ? formatDate(item.date_to) : ''}</td><td>{item.create_uid}</td><td>{display(sourceDb, { type: 'datetime' }, item.create_date)}</td><td><button type="button" onClick={() => setSnapshotId(item.id)}>{t('Open')}</button> <button type="button" onClick={async () => { if (!window.confirm(t('Delete this snapshot?'))) return; try { const result = await commit(unlink(getDb(), 'account.report.snapshot', [item.id])); if (result?.ok === false) throw new Error(result.error); } catch (error) { setSnapshotError(error.message); } }}>{t('Delete')}</button></td></tr>)}</tbody></table></div>}
      {inlineError && (
        <div className="alert" role="alert" style={{ margin: '0 16px 12px' }}>
          {t(inlineError)}
        </div>
      )}
    </>
  );

  return (
    <ReportPrintView
      active={isPrinting && Boolean(data)}
      company={printCompany}
      companies={printCompanies}
      title={statementKind ? t(title || report.name) : report.name}
      subtitle={periodError ? '' : `${period.from ? `${period.from} → ${period.to}` : `≤ ${period.to}`} · ${unitLabel}`}
      controls={controls}
      onBack={() => setIsPrinting(false)}
    >
      {auditRecord && (
        <div className="audit-report-banner no-print">
          <span>
            <strong>{auditRecord.name}</strong>
            {auditRecord.date_from && auditRecord.date_to ? ` · ${auditRecord.date_from} → ${auditRecord.date_to}` : ''}
          </span>
          <a className="btn sm" href={`#/open/account.return/${auditRecord.id}`}>{t('Back to Working File')}</a>
        </div>
      )}
      {sections.length > 0 && (
        <div className="tabs no-print" role="tablist" aria-label={t('Sections')}>
          {sections.map((section) => (
            <button
              key={section.id}
              type="button"
              role="tab"
              aria-selected={activeSection?.id === section.id}
              onClick={() => {
                setSelectedSectionId(section.id);
                setOpenCodes(new Set());
                setBaseLine('');
                setSortState(null);
              }}
            >
              {section.name}
            </button>
          ))}
        </div>
      )}
      {data && (() => {
        const renderReportTable = (tableRows, tableKey = 'main') => (
          <div className="list-wrap" key={tableKey}>
            <table className="list report">
              <thead>
                <tr>
                  <th>{t('Report Lines')}</th>
                  {displayedHeaders.map((header, index) => {
                    const col = displayedColumnMeta?.[index];
                    const isNum = !col || NUMERIC_FIGURE_TYPES.has(col.figure_type ?? 'monetary');
                    const label = data.rawHeaders ? t(header) : header.split(' ').map((part) => t(part)).join(' ');
                    const sortedDir = activeSort?.index === index ? activeSort.dir : null;
                    return (
                      <th className={isNum ? 'num' : undefined} key={index} aria-sort={col?.sortable ? (sortedDir === 'asc' ? 'ascending' : sortedDir === 'desc' ? 'descending' : 'none') : undefined}>
                        {col?.sortable
                          ? <button type="button" className="link" onClick={() => toggleSort(index)}>{label}{sortedDir === 'asc' ? ' ↑' : sortedDir === 'desc' ? ' ↓' : ''}</button>
                          : label}
                      </th>
                    );
                  })}
                  {[...(data.lineComparison ? ['%'] : []), ...(data.showVariance ? ['Variance', ...(data.showGrowth ? [growthDisplay === 'amount' ? 'Amount' : '%'] : [])] : [])].map((header, index) => (
                    <th className="num" key={`extra-${index}`}>{header.split(' ').map((part) => t(part)).join(' ')}</th>
                  ))}
                  {budgetColumns.map((budget) => (
                    <Fragment key={`budget-${budget.id}`}>
                      <th className="num">{t('Budget')} {budget.name}</th>
                      <th className="num">{t('% of Budget')}</th>
                    </Fragment>
                  ))}
                  {allowAuditStatus && !isPrinting && <th className="no-export">{t('Audit Status')}</th>}
                </tr>
              </thead>
              <tbody>
                {tableRows.map((line) => {
                  const lineKey = reportLineKey(line);
                  const canExpand = isExpandableLine(line);
                  const isOpen = canExpand && effectiveOpenCodes.has(lineKey);
                  const hasAction = Boolean(line.action_id);
                  const rowClass = [line.strong ? 'rep-total strong' : canExpand ? 'rep-section' : '', hasAction ? 'rep-action' : ''].filter(Boolean).join(' ');
                  const handleRowClick = !isPrinting
                    ? (hasAction ? () => { globalThis.location.hash = line.action_id; } : (canExpand ? () => toggle(lineKey) : undefined))
                    : undefined;
                  return (
                    <Fragment key={lineKey}>
                      <tr
                        className={rowClass || undefined}
                        onClick={handleRowClick}
                        aria-expanded={canExpand && !isPrinting ? isOpen : undefined}
                      >
                        <td style={{ paddingInlineStart: `${line.depth * 1.5 + 0.75}rem` }}>
                          {canExpand && !isPrinting && (hasAction
                            ? <button type="button" className={isOpen ? 'caret fold-caret fold-caret-btn no-export open' : 'caret fold-caret fold-caret-btn no-export'} aria-label={t(isOpen ? 'Collapse' : 'Expand')} aria-expanded={isOpen} onClick={(e) => { e.stopPropagation(); toggle(lineKey); }} />
                            : <span className={isOpen ? 'caret fold-caret open' : 'caret fold-caret'} aria-hidden="true" />)}
                          {hasAction && !isPrinting
                            ? <a href={line.action_id} onClick={(e) => e.stopPropagation()}>{t(line.name)}</a>
                            : t(line.name)}
                        </td>
                        <RowCells values={displayPeriodChunks(line.values, reversePeriods, chunkSize)} columnMeta={displayedColumnMeta} variance={line.variance} showVariance={data.showVariance} showGrowth={data.showGrowth} growthDisplay={growthDisplay} lineComparison={data.lineComparison} baseValue={data.baseValue} unit={roundingUnit} greenOnPositive={line.green_on_positive} currency={currency} negativeFormat={negativeFormat} />
                        {budgetColumns.map((budget) => {
                          const amount = budgetAmountForLine(budget, line);
                          const percentage = linePercentage(budgetActualFor(data.budgetActuals, line), amount);
                          return (
                            <Fragment key={`budget-${budget.id}`}>
                              <td className="num">{amount ? fmtBudget(amount) : ''}</td>
                              <td className="num">{percentage == null ? '' : `${percentage}${t('%')}`}</td>
                            </Fragment>
                          );
                        })}
                        {allowAuditStatus && !isPrinting && <td className="no-export" />}
                      </tr>
                      {isOpen && (data.hierarchyDb ? reportHierarchyRows(data.hierarchyDb, line, effectiveOpenCodes) : line.accountRows.map((item) => ({ ...item, depth: 1 }))).map((acc) => acc.group ? (
                        <tr key={acc.key} className="rep-section" onClick={isPrinting ? undefined : () => toggle(acc.key)} aria-expanded={effectiveOpenCodes.has(acc.key)}>
                          <td style={{ paddingInlineStart: `${(line.depth + acc.depth) * 1.5 + 0.75}rem` }}>{acc.group.code_prefix_start} {acc.group.name}</td>
                          <RowCells values={displayPeriodChunks(acc.values, reversePeriods, chunkSize)} columnMeta={displayedColumnMeta} variance={acc.variance} showVariance={data.showVariance} showGrowth={data.showGrowth} growthDisplay={growthDisplay} lineComparison={data.lineComparison} baseValue={data.baseValue} unit={roundingUnit} currency={currency} negativeFormat={negativeFormat} />
                          {budgetColumns.map((budget) => {
                            const amount = budget.financial ? budgetAmountForLine(budgetForAccounts(budget, groupAccountIds(acc)), line) : groupAccountIds(acc).reduce((sum, id) => sum + (budget.byAccount.get(id) ?? 0), 0);
                            const percentage = linePercentage(budgetActualFor(data.budgetActuals, line, groupAccountIds(acc)), amount);
                            return (
                              <Fragment key={`budget-${budget.id}`}>
                                <td className="num">{amount ? fmtBudget(amount) : ''}</td>
                                <td className="num">{percentage == null ? '' : `${percentage}${t('%')}`}</td>
                              </Fragment>
                            );
                          })}
                          {allowAuditStatus && !isPrinting && <td className="no-export" />}
                        </tr>
                      ) : (
                        <tr
                          key={`${lineKey}:${acc.account.id}`}
                          className="rep-detail"
                          onClick={isPrinting ? undefined : () => { globalThis.location.hash = accountJournalItemsHref(acc.account.id); }}
                        >
                          <td style={{ paddingInlineStart: `${(line.depth + acc.depth) * 1.5 + 0.75}rem` }}>
                            {isPrinting ? `${acc.account.code} ${acc.account.name}` : (
                              <>
                                <a href={accountJournalItemsHref(acc.account.id)}>{acc.account.code} {acc.account.name}</a>
                                {' '}<a className="muted no-export" href={`#/open/account.account/${acc.account.id}`} aria-label={t('Open Account')} title={t('Open Account')} onClick={(e) => e.stopPropagation()}>↗</a>
                              </>
                            )}
                          </td>
                          <RowCells values={displayPeriodChunks(acc.values, reversePeriods, chunkSize)} columnMeta={displayedColumnMeta} variance={acc.variance} showVariance={data.showVariance} showGrowth={data.showGrowth} growthDisplay={growthDisplay} lineComparison={data.lineComparison} baseValue={data.baseValue} unit={roundingUnit} currency={currency} negativeFormat={negativeFormat} />
                          {budgetColumns.map((budget) => {
                            const amount = budget.financial ? budgetAmountForLine(budgetForAccounts(budget, [acc.account.id]), line) : (budget.byAccount.get(acc.account.id) ?? 0);
                            const percentage = linePercentage(budgetActualFor(data.budgetActuals, line, [acc.account.id]), amount);
                            return (
                              <Fragment key={`budget-${budget.id}`}>
                                <td className="num">{amount ? fmtBudget(amount) : ''}</td>
                                <td className="num">{percentage == null ? '' : `${percentage}${t('%')}`}</td>
                              </Fragment>
                            );
                          })}
                          {allowAuditStatus && !isPrinting && (() => {
                            const currentStatus = accountAuditStatus(sourceDb, acc.account.id, auditRecord.id);
                            return (
                              <td className="no-export" onClick={(e) => e.stopPropagation()}>
                                <select
                                  className={`audit-status-select audit-status-${currentStatus}`}
                                  aria-label={t('Audit Status')}
                                  disabled={auditRecord.audit_status === 'done' || !auditPeriodMatches}
                                  value={currentStatus}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    e.stopPropagation();
                                    setAuditError('');
                                    try {
                                      commit(setAccountAuditStatus(sourceDb, auditRecord.id, acc.account.id, e.target.value));
                                    } catch (err) {
                                      setAuditError(err.message);
                                    }
                                  }}
                                >
                                  {AUDIT_ACCOUNT_STATUSES.map(([value, label]) => (
                                    <option key={value} value={value}>{t(label)}</option>
                                  ))}
                                </select>
                              </td>
                            );
                          })()}
                        </tr>
                      ))}
                    </Fragment>
                  );
                })}
                {tableKey !== 'left' && budgetColumns.some((budget) => budget.unmatched) && (
                  <tr className="rep-detail">
                    <td>{t('Plans without a profit and loss account')}</td>
                    {Array.from({ length: data.headers.length + (data.lineComparison ? 1 : 0) + (data.showVariance ? 1 + (data.showGrowth ? 1 : 0) : 0) }, (_, index) => <td key={index} className="num" />)}
                    {budgetColumns.map((budget) => (
                      <Fragment key={`budget-unmatched-${budget.id}`}>
                        <td className="num">{budget.unmatched ? fmtBudget(budget.unmatched) : ''}</td>
                        <td className="num" />
                      </Fragment>
                    ))}
                    {allowAuditStatus && !isPrinting && <td className="no-export" />}
                  </tr>
                )}
              </tbody>
              {budgetColumns.length > 0 && tableKey !== 'left' && (
                <tfoot>
                  <tr>
                    <td>{t('Total')}</td>
                    {Array.from({ length: data.headers.length + (data.lineComparison ? 1 : 0) + (data.showVariance ? 1 + (data.showGrowth ? 1 : 0) : 0) }, (_, index) => <td key={index} className="num" />)}
                    {budgetColumns.map((budget) => (
                      <Fragment key={`budget-total-${budget.id}`}>
                        <td className="num">{fmtBudget(budget.planned)}</td>
                        <td className="num" />
                      </Fragment>
                    ))}
                    {allowAuditStatus && !isPrinting && <td className="no-export" />}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        );
        return splitRowsResult.hasSplit ? (
          <div className="report-split-grid">
            {renderReportTable([...splitRowsResult.left, ...splitRowsResult.unsplit], 'left')}
            {renderReportTable(splitRowsResult.right, 'right')}
          </div>
        ) : renderReportTable(displayedRows, 'main');
      })()}
    </ReportPrintView>
  );
}
