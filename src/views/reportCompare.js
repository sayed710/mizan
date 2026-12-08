import { taxItemKey, taxesByTax, taxesByGrid } from '../models/finance.js';
import { genericTaxRows, taxReturnBoxes } from '../models/taxExport.js';
import { balanceSheet, journalItems, profitAndLoss } from '../models/ledger.js';
import { cashFlow, EXECUTIVE_SUMMARY_SECTIONS, executiveSummary, fiscalReport, reportReviewMode } from '../models/reports.js';
import { round } from '../money.js';
import { fiscalYearDates } from '../models/ledger.js';
import { groupBuckets, targetCompanyIds } from '../models/configurableReports.js';
import { shiftMonth, validDate } from '../models/common.js';
import { reportPeriodRange } from './reportNavigation.js';

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Practical upper bound for configurable UI previous-period columns to prevent unbounded array allocation.
export const MAX_PREVIOUS_PERIODS = 12;
const validatePreviousCount = (count) => {
  if (!Number.isInteger(count) || count < 1 || count > MAX_PREVIOUS_PERIODS) {
    throw new Error('Choose a valid previous period count');
  }
  return count;
};
const previousOffsets = (count, step = 1) => Array.from({ length: count + 1 }, (_, i) => (i - count) * step);
const iso = (date) => date.toISOString().slice(0, 10);
const addUtcDays = (isoStr, days) => {
  const date = new Date(`${isoStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return iso(date);
};
const isMonthEnd = (isoStr) => {
  const date = new Date(`${isoStr}T00:00:00Z`);
  return iso(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0))) === isoStr;
};

/** Parse selected numeric IDs from a multi-select change event (with single-value fallback). */
export const selectedOptionIds = (event) => (
  event?.target?.selectedOptions
    ? Array.from(event.target.selectedOptions).map((o) => Number(o.value)).filter((id) => Number.isSafeInteger(id) && id > 0)
    : (event?.target?.value ? [Number(event.target.value)].filter((id) => Number.isSafeInteger(id) && id > 0) : [])
);

/** Horizontal groups are defined only for the balance sheet and profit and loss comparisons. */
export const supportsHorizontalGroupComparison = (report) => ['pnl', 'balance'].includes(report);

function customRangePeriods(from, to, mode, count = 1) {
  if (!validDate(from) || !validDate(to) || from > to) throw new Error('Choose a valid period and date');
  if (!['none', 'previous', 'lastYear', 'last3'].includes(mode)) throw new Error('Choose a valid comparison');
  if (mode === 'previous') validatePreviousCount(count);
  const fmt = (f, t) => ({ from: f, to: t, label: `${f} → ${t}` });
  if (mode === 'none') return [fmt(from, to)];
  if (mode === 'lastYear') return [fmt(shiftMonth(from, -12), shiftMonth(to, -12)), fmt(from, to)];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const wholeMonths = start.getUTCDate() === 1 && isMonthEnd(to)
    ? (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth()) + 1
    : null;
  const spanDays = Math.round((end - start) / 864e5) + 1;
  const shiftBack = (steps) => {
    if (steps === 0) return fmt(from, to);
    if (wholeMonths) {
      const s = shiftMonth(from, -steps * wholeMonths);
      const sYear = Number(s.slice(0, 4));
      const sMonth = Number(s.slice(5, 7)) - 1;
      return fmt(s, iso(new Date(Date.UTC(sYear, sMonth + wholeMonths, 0))));
    }
    const pTo = addUtcDays(from, -((steps - 1) * spanDays + 1));
    return fmt(addUtcDays(pTo, -(spanDays - 1)), pTo);
  };
  const steps = mode === 'previous' ? previousOffsets(count, -1) : [2, 1, 0];
  return steps.map(shiftBack);
}

/** Full calendar, fiscal or custom periods, oldest first; modes are none, previous, lastYear and last3. */
export function periodsFor(periodKey, mode, anchor, { db = null, companyId = null, count = 1, useFiscalPeriods = true } = {}) {
  if (periodKey === 'all') return [{ from: '', to: '9999-12-31', label: 'All Dates' }];
  if (periodKey === 'custom') {
    const from = typeof anchor === 'object' && anchor !== null ? anchor.from : anchor;
    const to = typeof anchor === 'object' && anchor !== null ? anchor.to : anchor;
    return customRangePeriods(from, to, mode, count);
  }
  const anchorIso = typeof anchor === 'object' && anchor !== null ? (anchor.to || anchor.from || '') : anchor;
  const unit = { month: 1, quarter: 3, year: 12 }[periodKey];
  const date = new Date(`${anchorIso}T00:00:00Z`);
  if (!unit || !Number.isFinite(date.getTime()) || iso(date) !== anchorIso) throw new Error('Choose a valid period and date');
  if (!['none', 'previous', 'lastYear', 'last3'].includes(mode)) throw new Error('Choose a valid comparison');
  if (mode === 'previous') validatePreviousCount(count);
  if (db) {
    const stepOffsets = mode === 'previous'
      ? previousOffsets(count)
      : {
        none: [0],
        lastYear: [periodKey === 'month' ? -12 : periodKey === 'quarter' ? -4 : -1, 0],
        last3: [-2, -1, 0],
      }[mode];
    const resolvedCompanyId = companyId ?? db?.settings?.current_company_id ?? 1;
    return stepOffsets.map((step) => {
      const range = reportPeriodRange(db, periodKey, { companyId: resolvedCompanyId, date: anchorIso, offset: step, useFiscalPeriods });
      const y = range.from.slice(0, 4);
      const m = Number(range.from.slice(5, 7)) - 1;
      let label;
      if (periodKey === 'month') {
        label = `${months[m]} ${y}`;
      } else if (periodKey === 'year') {
        label = range.from.endsWith('-01-01') && range.to.endsWith('-12-31') && y === range.to.slice(0, 4)
          ? y
          : `${range.from} → ${range.to}`;
      } else if (!useFiscalPeriods) {
        label = `Q${Math.floor(m / 3) + 1} ${y}`;
      } else {
        const fy = fiscalYearDates(db, range.from, resolvedCompanyId);
        const isCalendarFy = fy.from.endsWith('-01-01') && fy.to.endsWith('-12-31') && fy.from.slice(0, 4) === fy.to.slice(0, 4);
        label = isCalendarFy ? `Q${Math.floor(m / 3) + 1} ${y}` : `${range.from} → ${range.to}`;
      }
      return { ...range, label };
    });
  }
  const year = date.getUTCFullYear();
  const month = Math.floor(date.getUTCMonth() / unit) * unit;
  const offsets = mode === 'previous'
    ? previousOffsets(count, unit)
    : {
      none: [0],
      lastYear: [-12, 0],
      last3: [-2 * unit, -unit, 0],
    }[mode];
  return offsets.map((offset) => {
    const start = new Date(Date.UTC(year, month + offset, 1));
    const y = start.getUTCFullYear();
    const m = start.getUTCMonth();
    const label = periodKey === 'year' ? String(y) : periodKey === 'quarter' ? `Q${Math.floor(m / 3) + 1} ${y}` : `${months[m]} ${y}`;
    return { from: iso(start), to: iso(new Date(Date.UTC(y, m + unit, 0))), label };
  });
}

function rowVariance(values) {
  const previous = values.at(-2);
  const current = values.at(-1);
  const amount = previous == null || current == null ? null : round(current - previous);
  return { amount, pct: amount == null || !previous ? null : round(amount / Math.abs(previous) * 100) };
}

function columns(periods, reports, sectionDefs, totalDefs, { showVariance = true } = {}) {
  const sections = sectionDefs.map(([title, value, detail]) => {
    const lists = reports.map((r) => detail ? detail(r) : []);
    const accounts = new Map(lists.flat().map((r) => [r.account.id, r.account]));
    return {
      title, totals: reports.map(value),
      rows: [...accounts.values()].sort((a, b) => a.code.localeCompare(b.code)).map((account) => ({
        account, values: lists.map((rows) => rows.find((r) => r.account.id === account.id)?.balance ?? 0),
      })),
    };
  });
  const totals = totalDefs.map(([label, value, strong = false, format = null]) => ({
    label, values: reports.map(value), strong, ...(format && { format }),
  }));
  // Variances follow sections, then totals, in their respective array order.
  const variance = showVariance ? [...sections.map((s) => s.totals), ...totals.map((r) => r.values)].map(rowVariance) : null;
  return { headers: periods.map((p) => p.label), sections, totals, variance };
}

const PNL_SECTIONS = [
  ['Revenue', (p) => p.revenue, (p) => p.detail.revenue],
  ['Cost of Revenue', (p) => p.cost, (p) => p.detail.cost],
  ['Expenses', (p) => p.expense, (p) => p.detail.expense],
  ['Other Income', (p) => p.otherIncome, (p) => p.detail.otherIncome],
  ['Other Expenses', (p) => p.otherExpense, (p) => p.detail.otherExpense],
];

const PNL_TOTALS = [
  ['Gross Profit', (p) => p.gross], ['Net Operating Income', (p) => p.operating], ['Net Income', (p) => p.net, true],
];

const BALANCE_SECTIONS = [
  ['Assets', (b) => b.totalAssets, (b) => b.assets],
  ['Liabilities', (b) => b.totalLiabilities, (b) => b.liabilities],
  ['Equity', (b) => round(b.totalEquity - b.earnings), (b) => b.equity],
  ['Current Year Earnings', (b) => b.earnings],
];

const BALANCE_TOTALS = [
  ['Total Assets', (b) => b.totalAssets, true], ['Liabilities + Equity', (b) => round(b.totalLiabilities + b.totalEquity), true],
];

const modeFilterFor = (reviewMode, includeUnposted) => {
  if (reviewMode == null && !includeUnposted) return {};
  return { reviewMode: reportReviewMode({ reviewMode, includeUnposted }) };
};
const hasCompanyRule = (group) => (group?.rule_ids ?? []).some((rule) => rule.field === 'company');

/** P&L sections and totals with account detail aligned across calendar periods. */
export function pnlColumns(db, periods, { analyticAccountIds, includeUnposted, reviewMode } = {}) {
  const modeFilter = modeFilterFor(reviewMode, includeUnposted);
  return columns(periods, periods.map((p) => profitAndLoss(db, { ...p, ...modeFilter }, { analyticAccountIds })), PNL_SECTIONS, PNL_TOTALS);
}

/** Cumulative balance sheets at each period end, retaining the displayed equity split. */
export function balanceColumns(db, periods, { analyticAccountIds, includeUnposted, reviewMode } = {}) {
  const modeFilter = modeFilterFor(reviewMode, includeUnposted);
  return columns(periods, periods.map((p) => balanceSheet(db, { to: p.to, ...modeFilter }, { analyticAccountIds })), BALANCE_SECTIONS, BALANCE_TOTALS);
}

/** Horizontal comparison columns partitioned by a horizontal group for Profit & Loss. */
export function pnlAnalyticColumns(db, group, period, { analyticAccountIds, includeUnposted, reviewMode } = {}) {
  const allowedCompanies = hasCompanyRule(group) ? new Set(targetCompanyIds(db, { company_id: group?.company_id ?? 1 }, group)) : null;
  const scopedDb = allowedCompanies
    ? { ...db, records: { ...db.records, 'account.move': (db.records?.['account.move'] ?? []).filter((m) => allowedCompanies.has(m.company_id ?? 1)) } }
    : db;
  const companyFilter = hasCompanyRule(group) ? {} : { company_id: group?.company_id ?? period?.company_id ?? 1 };
  const filter = { ...period, ...companyFilter, ...modeFilterFor(reviewMode, includeUnposted) };
  const buckets = groupBuckets(scopedDb, group, journalItems(scopedDb, filter), { analyticAccountIds });
  return columns(buckets, buckets.map((b) => profitAndLoss(scopedDb, filter, { weight: b.weight, analyticAccountIds })), PNL_SECTIONS, PNL_TOTALS, { showVariance: false });
}

/** Horizontal comparison columns partitioned by a horizontal group for the Balance Sheet. */
export function balanceAnalyticColumns(db, group, period, { analyticAccountIds, includeUnposted, reviewMode } = {}) {
  const periodObj = typeof period === 'object' && period !== null ? period : null;
  const allowedCompanies = hasCompanyRule(group) ? new Set(targetCompanyIds(db, { company_id: group?.company_id ?? 1 }, group)) : null;
  const scopedDb = allowedCompanies
    ? { ...db, records: { ...db.records, 'account.move': (db.records?.['account.move'] ?? []).filter((m) => allowedCompanies.has(m.company_id ?? 1)) } }
    : db;
  const companyFilter = hasCompanyRule(group) ? {} : { company_id: group?.company_id ?? periodObj?.company_id ?? 1 };
  const filter = {
    to: periodObj ? periodObj.to : period,
    ...companyFilter,
    ...modeFilterFor(reviewMode, includeUnposted),
  };
  const buckets = groupBuckets(scopedDb, group, journalItems(scopedDb, filter), { analyticAccountIds });
  return columns(buckets, buckets.map((b) => balanceSheet(scopedDb, filter, { weight: b.weight, analyticAccountIds })), BALANCE_SECTIONS, BALANCE_TOTALS, { showVariance: false });
}

const cashLines = (section) => (c) => c.lines.filter((l) => l.section === section).map((l) => ({ account: l.account, balance: l.amount }));
const CASHFLOW_SECTIONS = [['operating', 'Operating Activities'], ['investing', 'Investing Activities'], ['financing', 'Financing Activities'], ['unclassified', 'Unclassified']]
  .map(([section, title]) => [title, (c) => c[section], cashLines(section)]);
const CASHFLOW_TOTALS = [
  ['Net Change in Cash', (c) => c.net], ['Cash at Beginning', (c) => c.opening], ['Cash at End', (c) => c.closing, true],
];

/** Cash flow statement per calendar period, activity lines aligned by account. */
export function cashflowColumns(db, periods, { analyticAccountIds, company_id, includeUnposted, reviewMode } = {}) {
  return columns(periods, periods.map((p) => cashFlow(db, {
    ...p, company_id, analyticAccountIds, ...(includeUnposted != null && { includeUnposted }), ...(reviewMode && { reviewMode }),
  })), CASHFLOW_SECTIONS, CASHFLOW_TOTALS);
}

/** Horizontal comparison columns partitioned by a horizontal group for the Cash Flow Statement. */
export function cashflowAnalyticColumns(db, group, period, { analyticAccountIds, company_id, includeUnposted, reviewMode } = {}) {
  const allowedCompanies = hasCompanyRule(group) ? new Set(targetCompanyIds(db, { company_id: group?.company_id ?? 1 }, group)) : null;
  const scopedDb = allowedCompanies
    ? { ...db, records: { ...db.records, 'account.move': (db.records?.['account.move'] ?? []).filter((m) => allowedCompanies.has(m.company_id ?? 1)) } }
    : db;
  const companyFilter = hasCompanyRule(group) ? {} : { company_id: group?.company_id ?? company_id ?? 1 };
  const filter = {
    ...period,
    ...companyFilter,
    ...modeFilterFor(reviewMode, includeUnposted),
  };
  const discoveryFilter = {
    ...filter,
    from: '',
  };
  const buckets = groupBuckets(scopedDb, group, journalItems(scopedDb, discoveryFilter), { analyticAccountIds });
  return columns(buckets, buckets.map((b) => cashFlow(scopedDb, {
    ...filter, weight: b.weight, analyticAccountIds, includeUnposted, reviewMode,
  })), CASHFLOW_SECTIONS, CASHFLOW_TOTALS, { showVariance: false });
}

/** Executive Summary per calendar period, sections and KPI rows aligned with executiveSummary(). */
export function executiveColumns(db, periods, { analyticAccountIds, company_id, includeUnposted, reviewMode } = {}) {
  const modeFilter = modeFilterFor(reviewMode, includeUnposted);
  const reports = periods.map((p) => executiveSummary(db, {
    ...p, company_id, analyticAccountIds, ...modeFilter,
  }));
  const sections = EXECUTIVE_SUMMARY_SECTIONS.map((section) => ({
    key: section.key,
    title: section.title,
    rows: section.rows.map((row) => {
      const values = reports.map((r) => r[row.key]);
      return { ...row, values, variance: rowVariance(values) };
    }),
  }));
  return {
    headers: periods.map((p) => p.label),
    sections,
    totals: [],
    variance: sections.flatMap((s) => s.rows.map((r) => r.variance)),
  };
}

/** Align tax and fiscal report rows by their stable identities across periods. */
export function detailReportColumns(db, report, periods, { company_id = null, analyticAccountIds, includeUnposted, variant = 'generic', taxIds, fiscalPositionId = null } = {}) {
  const snapshots = periods.map((period) => {
    const options = { ...period, company_id, ...(taxIds?.length ? { taxIds } : {}), ...(fiscalPositionId && fiscalPositionId !== 'all' ? { fiscalPositionId } : {}) };
    if (report === 'fiscal') {
      const result = fiscalReport(db, { ...options, analyticAccountIds, includeUnposted });
      return [...result.rows.flatMap((row) => [
        { id: `category:${row.category?.id ?? 'none'}`, label: row.category?.name ?? 'Uncategorized', values: [row.debit, row.credit, row.balance], kind: 'section' },
        ...row.accounts.map((line) => ({ id: `account:${line.account.id}`, label: `${line.account.code} ${line.account.name}`, accountId: line.account.id, values: [line.debit, line.credit, line.balance], kind: 'detail' })),
      ]), { id: 'total', label: 'Total', values: [result.totals.debit, result.totals.credit, result.totals.balance], kind: 'total' }];
    }
    const boxes = taxReturnBoxes(db, { ...options, tax_return_template: variant }).boxes;
    if (variant !== 'generic') return boxes.map((box) => ({ id: `box:${box.code}`, label: box.label, code: box.code, values: [box.base, box.tax], kind: box.kind }));
    const taxRows = genericTaxRows(taxesByTax(db, options));
    const details = taxRows.map((row) => ({ id: `tax:${taxItemKey({ ...row, tax_name: row.name })}`, label: row.name, code: row.code, side: row.side, values: [row.base, row.tax], kind: 'detail' }));
    const grids = taxesByGrid(db, options).map((row) => ({ id: `grid:${row.id}`, label: row.name, values: [row.base, row.tax], kind: 'grid' }));
    const totals = boxes.filter((box) => box.kind === 'total').map((box) => ({ id: `total:${box.code}`, label: box.label, code: box.code, values: [box.base, box.tax], kind: 'total' }));
    return [...details, ...grids, ...totals];
  });
  if (report === 'tax' && variant === 'generic') {
    const saleRows = new Map();
    const purchaseRows = new Map();
    const gridRows = new Map();
    const totalRows = new Map();
    for (const rows of snapshots) {
      for (const row of rows) {
        if (row.side === 'sale') saleRows.set(row.id, row);
        else if (row.side === 'purchase') purchaseRows.set(row.id, row);
        else if (row.kind === 'grid') gridRows.set(row.id, row);
        else if (row.kind === 'total') totalRows.set(row.id, row);
      }
    }
    const combinedRows = [
      { id: 'section:sales', label: 'Sales', values: [null, null], kind: 'section' },
      ...saleRows.values(),
      { id: 'section:purchases', label: 'Purchases', values: [null, null], kind: 'section' },
      ...purchaseRows.values(),
      ...(gridRows.size > 0 ? [{ id: 'section:grids', label: 'Tax Grids', values: [null, null], kind: 'section' }, ...gridRows.values()] : []),
      ...totalRows.values(),
    ];
    return {
      periods,
      rows: combinedRows.map((row) => ({
        ...row,
        columns: snapshots.map((rows) => rows.find((item) => item.id === row.id) ?? (row.kind === 'section' ? { ...row, values: [null, null] } : null)),
      })),
    };
  }
  const identities = new Map();
  for (const rows of snapshots) for (const row of rows) if (!identities.has(row.id)) identities.set(row.id, row);
  return { periods, rows: [...identities.values()].map((row) => ({ ...row, columns: snapshots.map((rows) => rows.find((item) => item.id === row.id) ?? null) })) };
}
