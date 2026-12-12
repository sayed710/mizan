import { reportSnapshotModels, reportSnapshotsFor } from './reportSnapshots.js';
import { accountInCompany } from './account-company.js';
import { evaluateStoredReport, matchesReportAccount } from './reportEngine.js';
import { FIGURE_TYPE_OPTIONS, isValidReportLineAction, REPORT_LINE_ACTION_OPTIONS, REPORT_LINE_SPLIT_SIDES, reportRecordModels, validateReportColumn } from './reportRecords.js';
import { create, read, unlink, write } from '../orm.js';
import { translate } from '../i18n.js';
import { countryIdFor, countryReferenceError } from './country.js';
import {
  ACCOUNT_TYPES,
  analyticDistributionForLines,
  analyticMoveItems,
  balances,
  filterByAnalytic,
  fiscalYearStart,
  isIncomeOrExpenseAccount,
  journalItems,
  profitAndLoss,
  weighted,
} from './ledger.js';
import { addDays, today } from './common.js';
import { isNonTaxSettlementItem } from './finance.js';
import { reportingBookedAmount } from './money.js';
import { distributionOfLine, normalizeDistribution } from './analyticplus.js';
import { companyFilter } from './company.js';
import { reportAmountsVisible, reportReviewMode } from './reports.js';
import {
  findStatementReport,
  STANDARD_BALANCE_LINES,
  STANDARD_PNL_LINES,
  STATEMENT_REPORT_SPECS,
  statementReportGuard,
  syncInlineStatementLines,
} from './statementReports.js';
import { formatCurrency, round } from '../money.js';

export {
  findStatementReport,
  reportReviewMode,
  STANDARD_BALANCE_LINES,
  STANDARD_PNL_LINES,
  STATEMENT_REPORT_SPECS,
};

const codePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KNOWN_ACCOUNT_TYPES = new Set(ACCOUNT_TYPES.map(([code]) => code));
const currentCompanyId = (db) => db?.settings?.current_company_id ?? 1;

/** Parse an unambiguous selector, earnings expression, or linear combination of line codes. */
function parseFormula(formula) {
  const text = String(formula ?? '').trim();
  if (!text) throw new Error('A report line formula is required');
  if (/^earnings:/i.test(text)) {
    const earnings = text.slice(9).trim().toLowerCase();
    if (!['current_year', 'prior_years'].includes(earnings)) throw new Error(`Unknown earnings expression: ${text}`);
    return { earnings };
  }
  if (/^(?:-?\d|tag:|-?type:)/i.test(text)) {
    const selectors = text.split(',').map((part) => part.trim());
    for (const part of selectors) {
      if (/^-?type:/i.test(part)) {
        const type = part.replace(/^-?type:/i, '').trim();
        if (!KNOWN_ACCOUNT_TYPES.has(type)) throw new Error(`Unknown account type selector: ${part}`);
      } else if (!/^-?\d[A-Za-z0-9_.]*$/.test(part) && !/^tag:[^,]+$/i.test(part)) {
        throw new Error(`Malformed account selector: ${text}`);
      }
    }
    if (!selectors.some((part) => !part.startsWith('-'))) throw new Error('An account selector needs an included prefix, type or tag');
    return { selectors };
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\s*[+-]\s*[A-Za-z_][A-Za-z0-9_]*)*$/.test(text)) throw new Error(`Malformed aggregation formula: ${text}`);
  const terms = text.match(/[+-]?\s*[A-Za-z_][A-Za-z0-9_]*/g).map((term) => ({ sign: term.trim().startsWith('-') ? -1 : 1, code: term.replace(/^[+\-\s]+/, '') }));
  return { terms };
}

/** Sorted account.report.column records belonging to one report. */
export function reportColumnsFor(db, reportId) {
  if (reportId == null) return [];
  return (db?.records?.['account.report.column'] ?? [])
    .filter((col) => col.report_id === reportId)
    .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || (a.id ?? 0) - (b.id ?? 0));
}

const REPORT_COMPUTED_O2M = ['stored_line_ids', 'variant_report_ids', 'column_ids'];

function stripReportComputedFields(db, reportId) {
  return {
    ...db,
    records: {
      ...db.records,
      'account.report': (db.records['account.report'] ?? []).map((r) => {
        if (r.id !== reportId || !REPORT_COMPUTED_O2M.some((k) => Object.hasOwn(r, k))) return r;
        const next = { ...r };
        for (const k of REPORT_COMPUTED_O2M) delete next[k];
        return next;
      }),
    },
  };
}

function syncReportColumns(db, after, vals, before = null) {
  let next = stripReportComputedFields(db, after.id);
  const companyId = after.company_id ?? 1;
  if (before && (before.company_id ?? 1) !== companyId) {
    for (const col of (next.records['account.report.column'] ?? []).filter((c) => c.report_id === after.id)) {
      if ((col.company_id ?? 1) !== companyId) next = write(next, 'account.report.column', col.id, { company_id: companyId });
    }
  }
  const hasCols = vals && Object.hasOwn(vals, 'column_ids');
  if (!hasCols || !Array.isArray(vals.column_ids)) return next;
  const existing = (next.records['account.report.column'] ?? []).filter((c) => c.report_id === after.id);
  const existingById = new Map(existing.map((c) => [c.id, c]));
  const keepIds = new Set(vals.column_ids.map((c) => c.id).filter((id) => existingById.has(id)));
  const removeIds = existing.filter((c) => !keepIds.has(c.id)).map((c) => c.id);
  if (removeIds.length) next = unlink(next, 'account.report.column', removeIds);
  // Park any kept column whose current label collides with another kept column's incoming label before updating.
  const incomingLabels = new Set(vals.column_ids.map((c) => c.expression_label));
  const usedLabels = new Set([
    ...existing.filter((c) => keepIds.has(c.id)).map((c) => c.expression_label),
    ...incomingLabels,
  ]);
  const nextTempLabel = (colId) => {
    let n = 0;
    let candidate = `__swap_${colId}`;
    while (usedLabels.has(candidate)) {
      n += 1;
      candidate = `__swap_${colId}_${n}`;
    }
    usedLabels.add(candidate);
    return candidate;
  };
  for (const col of vals.column_ids) {
    if (!col.id || !existingById.has(col.id)) continue;
    const prev = existingById.get(col.id);
    if (prev.expression_label !== col.expression_label && incomingLabels.has(prev.expression_label)) {
      next = write(next, 'account.report.column', col.id, { expression_label: nextTempLabel(col.id) });
    }
  }
  for (const col of vals.column_ids) {
    const payload = {
      name: col.name,
      expression_label: col.expression_label,
      sequence: col.sequence ?? 10,
      sortable: Boolean(col.sortable),
      figure_type: col.figure_type ?? 'monetary',
      blank_if_zero: Boolean(col.blank_if_zero),
    };
    if (col.id && existingById.has(col.id)) {
      next = write(next, 'account.report.column', col.id, payload);
    } else {
      next = create(next, 'account.report.column', {
        ...payload,
        report_id: after.id,
        company_id: companyId,
      }).db;
    }
  }
  return next;
}

/** Validate an account.report create or write, enforcing structure, options, formula integrity and statement report retention. */
function reportError(db, before, report, _ctx, vals) {
  if (!read(db, 'res.company', report.company_id)) return 'Select an existing report company';
  const statementErr = statementReportGuard(db, before, report);
  if (statementErr) return statementErr;
  const allReports = db.records?.['account.report'] ?? [];
  const companyId = report.company_id ?? 1;
  if (report.root_report_id != null && report.root_report_id !== '') {
    const root = read(db, 'account.report', report.root_report_id);
    if (!root) return 'Select an existing root report';
    if (report.id != null && root.id === report.id) return 'A report cannot be its own root report';
    if (root.root_report_id) return 'Only a report without a root report of its own can be selected as root report.';
    if ((root.company_id ?? 1) !== companyId) return 'Root report must belong to the same company';
    if (report.id != null && allReports.some((item) => item.id !== report.id && item.root_report_id === report.id)) {
      return 'A report that already has variants cannot become a variant of another report.';
    }
  }
  if (report.id != null && allReports.some((item) => item.id !== report.id && item.root_report_id === report.id && (item.company_id ?? 1) !== companyId)) {
    return 'Variants must belong to the same company as their root report';
  }
  if (report.id != null && allReports.some((item) => item.id !== report.id && (item.section_report_ids ?? []).includes(report.id) && (item.company_id ?? 1) !== companyId)) {
    return 'Section reports must belong to the same company';
  }
  if (report.section_report_ids != null && !Array.isArray(report.section_report_ids)) {
    return 'Report sections must be a list';
  }
  const sectionIds = report.section_report_ids ?? [];
  for (const secId of sectionIds) {
    const sec = read(db, 'account.report', secId);
    if (!sec) return 'Select an existing section report';
    if (report.id != null && sec.id === report.id) return 'A report cannot be a section of itself';
    if ((sec.company_id ?? 1) !== companyId) return 'Section reports must belong to the same company';
  }
  if (sectionIds.length) {
    const sectionsById = new Map(allReports.map((item) => [item.id, item.section_report_ids ?? []]));
    if (report.id != null) sectionsById.set(report.id, sectionIds);
    const visiting = new Set(report.id != null ? [report.id] : []);
    const visited = new Set();
    const hasCycle = (id) => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      for (const nextId of sectionsById.get(id) ?? []) {
        if (hasCycle(nextId)) return true;
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    for (const secId of sectionIds) {
      if (hasCycle(secId)) return 'Report sections cannot contain cycles';
    }
  }
  const availability = report.availability_condition ?? 'always';
  if (!['always', 'country', 'coa'].includes(availability)) return 'Select a valid availability condition';
  const translation = report.currency_translation ?? 'cta';
  if (!['current', 'cta'].includes(translation)) return 'Select a valid currency translation';
  const countryErr = countryReferenceError(db, report);
  if (countryErr) return countryErr;
  if (availability === 'country' && !report.country_id) {
    return "The Availability is set to 'Country Matches' but the field Country is not set.";
  }
  const checkInlineCols = vals ? Object.hasOwn(vals, 'column_ids') : (!before && Array.isArray(report.column_ids));
  if (checkInlineCols) {
    if (!Array.isArray(report.column_ids)) return 'Report columns must be a list';
    const seenLabels = new Set();
    for (const col of report.column_ids) {
      if (!col || typeof col !== 'object' || Array.isArray(col)) return 'Invalid report column';
      const colErr = validateReportColumn(col, seenLabels);
      if (colErr) return colErr;
    }
  }
  try {
    if (!Array.isArray(report.line_ids)) throw new Error('Report lines must be a list');
    const lines = new Map();
    for (const line of report.line_ids) {
      if (!String(line.name ?? '').trim() || !codePattern.test(line.code ?? '')) throw new Error('Each report line needs a name and a valid code');
      if (lines.has(line.code)) throw new Error(`Duplicate report line code: ${line.code}`);
      if (line.horizontal_split_side != null && line.horizontal_split_side !== '' && !['left', 'right'].includes(line.horizontal_split_side)) {
        throw new Error('Select a valid horizontal split side');
      }
      if (!isValidReportLineAction(line.action_id)) {
        throw new Error('Select an existing target route for the report line action');
      }
      lines.set(line.code, { ...line, parsed: parseFormula(line.formula) });
    }
    for (const line of lines.values()) {
      if (line.parent_code && !lines.has(line.parent_code)) throw new Error(`Unknown parent code: ${line.parent_code}`);
      for (const term of line.parsed.terms ?? []) if (!lines.has(term.code)) throw new Error(`Unknown report line code: ${term.code}`);
    }
    const visit = (code, path, done, dependencies) => {
      if (path.has(code)) throw new Error(`Report line cycle involving ${code}`);
      if (done.has(code)) return;
      path.add(code);
      for (const next of dependencies(lines.get(code))) visit(next, path, done, dependencies);
      path.delete(code); done.add(code);
    };
    for (const dependencies of [(line) => (line.parsed.terms ?? []).map((term) => term.code), (line) => line.parent_code ? [line.parent_code] : []]) {
      const done = new Set();
      for (const code of lines.keys()) visit(code, new Set(), done, dependencies);
    }
    return null;
  } catch (error) { return error.message; }
}

const HORIZONTAL_GROUP_RULES = {
  partner: { label: 'Partner', model: 'res.partner', fieldKey: 'partner_ids', idsLabel: 'Partners' },
  analytic: { label: 'Analytic Account', model: 'account.analytic.account', fieldKey: 'analytic_ids', idsLabel: 'Analytic Accounts' },
  journal: { label: 'Journal', model: 'account.journal', fieldKey: 'journal_ids', idsLabel: 'Journals' },
  company: { label: 'Company', model: 'res.company', fieldKey: 'company_ids', idsLabel: 'Companies' },
};
const HORIZONTAL_RULE_KEYS = Object.values(HORIZONTAL_GROUP_RULES).map((cfg) => cfg.fieldKey);
const parseLegacyRuleIds = (raw) => {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  if (!/^\d+(?:\s*,\s*\d+)*$/.test(text)) return null;
  const nums = [...new Set(text.split(',').map((id) => Number(id.trim())))];
  return nums.every((id) => Number.isSafeInteger(id) && id > 0) ? nums : null;
};
const idsFor = (rule) => {
  const cfg = HORIZONTAL_GROUP_RULES[rule?.field];
  const rel = cfg ? rule?.[cfg.fieldKey] : null;
  if (Array.isArray(rel) && rel.length) return [...new Set(rel.map(Number))];
  return parseLegacyRuleIds(rule?.ids) ?? [];
};
const emptyRuleArrays = () => Object.fromEntries(HORIZONTAL_RULE_KEYS.map((key) => [key, []]));
export function normalizeHorizontalGroupVals(vals) {
  if (!vals || !Array.isArray(vals.rule_ids)) return vals;
  return {
    ...vals,
    rule_ids: vals.rule_ids.map((rule) => {
      if (!rule || typeof rule !== 'object') return rule;
      const cfg = HORIZONTAL_GROUP_RULES[rule.field];
      if (!cfg) return rule;
      const raw = typeof rule.ids === 'string' ? rule.ids.trim() : '';
      const parsed = parseLegacyRuleIds(raw);
      if (parsed && parsed.length) {
        const existing = Array.isArray(rule[cfg.fieldKey]) ? rule[cfg.fieldKey] : [];
        const combined = [...new Set([...existing.map(Number), ...parsed])];
        return { ...rule, [cfg.fieldKey]: combined, ids: '' };
      }
      return rule;
    }),
  };
}
function groupError(db, before, group) {
  if (!read(db, 'res.company', group.company_id)) return 'Select an existing group company';
  if (!Array.isArray(group.rule_ids) || !group.rule_ids.length) return 'Add at least one horizontal group rule';
  for (const id of group.report_ids ?? []) {
    const report = read(db, 'account.report', id);
    if (!report || (report.company_id ?? 1) !== (group.company_id ?? 1)) return 'Reports must belong to the horizontal group company';
  }
  for (const rule of group.rule_ids) {
    const cfg = HORIZONTAL_GROUP_RULES[rule?.field];
    if (!cfg) return 'Select partner, analytic account, journal, or company';
    if (HORIZONTAL_RULE_KEYS.some((key) => key !== cfg.fieldKey && Array.isArray(rule[key]) && rule[key].length)) {
      return 'Rule IDs must match the selected grouping field';
    }
    const raw = String(rule.ids ?? '').trim();
    const parsedRaw = raw ? parseLegacyRuleIds(raw) : [];
    if (raw && !parsedRaw) return 'Rule IDs must be a comma-separated list of IDs';
    const relIds = rule[cfg.fieldKey];
    if (relIds != null && (!Array.isArray(relIds) || relIds.some((id) => !Number.isSafeInteger(id) || id < 1))) {
      return 'Rule IDs must identify records available to the group company';
    }
    if (idsFor(rule).some((id) => {
      const record = read(db, cfg.model, id);
      const companyId = group.company_id ?? 1;
      return !id || !record || (cfg.model === 'account.account' ? !accountInCompany(record, companyId) : (record.company_id && record.company_id !== companyId));
    })) return 'Rule IDs must identify records available to the group company';
  }
  // Archived records may keep the references they already had, but cannot gain new ones.
  const references = (rules) => {
    const counts = new Map();
    for (const rule of rules ?? []) {
      for (const id of idsFor(rule)) counts.set(`${rule.field}:${id}`, (counts.get(`${rule.field}:${id}`) ?? 0) + 1);
    }
    return counts;
  };
  const beforeRefs = references(before?.rule_ids);
  for (const [key, count] of references(group.rule_ids)) {
    const [field, id] = key.split(':');
    if (read(db, HORIZONTAL_GROUP_RULES[field].model, Number(id))?.active === false && count > (beforeRefs.get(key) ?? 0)) {
      return 'Rule IDs must identify records available to the group company';
    }
  }
  return null;
}

const matches = matchesReportAccount;

/** Preserve the posted invoice source allocations when one journal item combines invoice lines. */
function analyticWeights(db, item, analyticAccountIds) {
  const move = read(db, 'account.move', item.move_id);
  const lineContext = { ...move, company_id: move?.company_id ?? item.company_id ?? 1 };
  const sources = item.invoice_sources ?? [];
  const total = sources.reduce((sum, source) => sum + Math.abs(Number(source.amount) || 0), 0);
  const weights = new Map();
  const add = (line, share, ctxMove) => {
    for (const [id, percent] of Object.entries(normalizeDistribution(distributionOfLine(line, db, ctxMove), db))) {
      weights.set(Number(id), (weights.get(Number(id)) ?? 0) + share * percent / 100);
    }
  };
  if (total && sources.length) {
    for (const source of sources) {
      const line = move?.invoice_line_ids?.[source.index];
      if (line) add(line, Math.abs(Number(source.amount) || 0) / total, lineContext);
    }
  } else add(item, 1, lineContext);
  if (!weights.size && move) {
    for (const [id, percent] of Object.entries(analyticDistributionForLines(move.line_ids ?? [], analyticAccountIds))) {
      weights.set(Number(id), percent / 100);
    }
  }
  const selected = analyticAccountIds?.length ? new Set(analyticAccountIds.map(Number)) : null;
  if (selected) {
    const selectedTotal = [...weights].reduce((sum, [id, weight]) => sum + (selected.has(id) ? weight : 0), 0);
    if (!selectedTotal) return new Map();
    return new Map([...weights].filter(([id]) => selected.has(id)).map(([id, weight]) => [id, weight / selectedTotal]));
  }
  return weights;
}

function allowedCompanyRecords(db) {
  const activeCompanies = (db.records?.['res.company'] ?? [])
    .filter((c) => c.active !== false)
    .map((c) => ({ ...c, company_id: c.id }));
  return companyFilter(db, activeCompanies);
}

/** One column per matched partner, analytic account, journal, or company of each horizontal group rule, plus the unmatched share. */
export function groupBuckets(db, group, items, { analyticAccountIds } = {}) {
  const cache = new WeakMap();
  const analytic = (item) => cache.get(item) ?? cache.set(item, analyticWeights(db, item, analyticAccountIds)).get(item);
  const allowedCompanyIds = new Set(allowedCompanyRecords(db).map((c) => c.id));
  return group.rule_ids.flatMap((rule, index) => {
    const cfg = HORIZONTAL_GROUP_RULES[rule.field];
    if (!cfg) return [];
    const rawDomain = idsFor(rule);
    const domain = rule.field === 'company' ? rawDomain.filter((id) => allowedCompanyIds.has(id)) : rawDomain;
    const used = new Set();
    for (const item of items) {
      if (rule.field === 'partner' && item.partner_id) used.add(item.partner_id);
      else if (rule.field === 'analytic') for (const id of analytic(item).keys()) used.add(id);
      else if (rule.field === 'journal' && item.journal_id) used.add(item.journal_id);
      else if (rule.field === 'company') {
        const cId = item.company_id ?? 1;
        if (allowedCompanyIds.has(cId)) used.add(cId);
      }
    }
    const ids = (domain.length ? domain : [...used])
      .filter((id) => read(db, cfg.model, id) && (rule.field !== 'company' || allowedCompanyIds.has(id)))
      .sort((a, b) => String(read(db, cfg.model, a).name).localeCompare(String(read(db, cfg.model, b).name)) || a - b);
    const fraction = (item, id) => {
      if (rule.field === 'partner') return Number(item.partner_id === id);
      if (rule.field === 'analytic') return analytic(item).get(id) ?? 0;
      if (rule.field === 'journal') return Number(item.journal_id === id);
      if (rule.field === 'company') return Number((item.company_id ?? 1) === id);
      return 0;
    };
    return [...ids.map((id) => ({ key: `${index}:${id}`, label: read(db, cfg.model, id).name, weight: (item) => fraction(item, id) })),
      { key: `${index}:other`, label: 'Others', weight: (item) => Math.max(0, 1 - ids.reduce((sum, id) => sum + fraction(item, id), 0)) }];
  });
}

function effectiveReportPeriod(report, period) {
  if (report.date_scope !== 'cumulative') return { ...period };
  return { ...period, from: '', to: period?.to || today() };
}

export function targetCompanyIds(db, report, group, options) {
  const allowedCompanies = allowedCompanyRecords(db);
  const allowedCompanyIds = new Set(allowedCompanies.map((c) => c.id));
  if (group) {
    const companyRules = (group.rule_ids ?? []).filter((r) => r.field === 'company');
    if (companyRules.length) {
      const explicit = companyRules.flatMap((r) => idsFor(r));
      const baseCompanies = Array.isArray(options?.companyIds)
        ? options.companyIds.map(Number).filter((id) => allowedCompanyIds.has(id))
        : options?.companyId != null && allowedCompanyIds.has(Number(options.companyId))
          ? [Number(options.companyId)]
          : allowedCompanies.map((c) => c.id);
      // A rule naming companies stays restricted to them, even when none is allowed or selected any more.
      if (explicit.length) {
        const baseSet = new Set(baseCompanies);
        return [...new Set(explicit.filter((id) => baseSet.has(id)))];
      }
      return baseCompanies;
    }
    return [report.company_id];
  }
  if (Array.isArray(options?.companyIds)) {
    return options.companyIds.map(Number).filter((id) => allowedCompanyIds.has(id));
  }
  if (options?.companyId != null) {
    const cId = Number(options.companyId);
    return allowedCompanyIds.has(cId) ? [cId] : [report.company_id];
  }
  return [report.company_id];
}

function resolveReportItems(db, report, period, companies, { analyticAccountIds, reviewMode, useTaxableSupplyDate, excludeTaxClosing, cashBasis } = {}) {
  const effective = effectiveReportPeriod(report, period);
  const modeFilter = reviewMode ? { reviewMode } : {};
  const dateFilter = (useTaxableSupplyDate || period?.useTaxableSupplyDate) ? { useTaxableSupplyDate: true } : {};
  const cashFilter = (cashBasis || period?.cashBasis) ? { cashBasis: true } : {};
  const raw = companies.flatMap((companyId) => journalItems(db, { ...effective, company_id: companyId, ...modeFilter, ...dateFilter, ...cashFilter }));
  let scoped = report.exclude_closing ? raw.filter((item) => !item.is_closing) : raw;
  if (excludeTaxClosing || period?.excludeTaxClosing) scoped = scoped.filter(isNonTaxSettlementItem);
  if (!analyticAccountIds?.length) return scoped;
  return report.date_scope === 'cumulative'
    ? analyticMoveItems(scoped, analyticAccountIds, db)
    : filterByAnalytic(scoped, analyticAccountIds);
}

/** Sign with which each profitAndLoss detail group adds to net profit. */
const EARNINGS_DETAIL_SIGN = { revenue: 1, otherIncome: 1, cost: -1, expense: -1, otherExpense: -1 };

/** Accumulate each contributing account's raw (debit minus credit) balance, the convention of `accountRows`. */
function addEarningsAccounts(target, detail) {
  for (const [group, sign] of Object.entries(EARNINGS_DETAIL_SIGN)) {
    for (const row of detail[group]) {
      const entry = target.get(row.account.id) ?? { account: row.account, balance: 0 };
      target.set(row.account.id, { ...entry, balance: round(entry.balance - sign * row.balance) });
    }
  }
}

/** Collect weighted analytic P&L offset lines for a single fiscal earnings filter window. */
function pnlOffsetsForFilter(db, filter, { includeClosing, weight, analyticAccountIds, excludeTaxClosing = false }) {
  if (!analyticAccountIds?.length) return [];
  let rawItems = journalItems(db, { ...filter, includeClosing });
  if (excludeTaxClosing) rawItems = rawItems.filter(isNonTaxSettlementItem);
  const items = analyticMoveItems(rawItems, analyticAccountIds, db);
  return weighted(items, weight).filter(
    (item) => item.analytic_offset && isIncomeOrExpenseAccount(read(db, 'account.account', item.account_id)),
  );
}

/** Apply explicit P&L offset adjustments to the cumulative earnings net and account breakdown. */
function applyEarningsOffsets(db, offsets, net, targetAccounts) {
  for (const item of offsets) {
    const booked = reportingBookedAmount(db, item, (Number(item.debit) || 0) - (Number(item.credit) || 0));
    net = round(net - booked);
    const account = read(db, 'account.account', item.account_id);
    if (account) {
      const entry = targetAccounts.get(account.id) ?? { account, balance: 0 };
      targetAccounts.set(account.id, { ...entry, balance: round(entry.balance + booked) });
    }
  }
  return net;
}

function computeEarningsSummary(db, report, period, weight, companies, { analyticAccountIds, reviewMode, excludeTaxClosing = false, useTaxableSupplyDate = false, cashBasis = false } = {}) {
  const effective = effectiveReportPeriod(report, period);
  const reportDate = effective.to || today();
  const includeClosing = !report.exclude_closing;
  const modeFilter = reviewMode ? { reviewMode } : {};
  const dateFilter = (useTaxableSupplyDate || period?.useTaxableSupplyDate) ? { useTaxableSupplyDate: true } : {};
  const cashFilter = (cashBasis || period?.cashBasis) ? { cashBasis: true } : {};
  const excludeTax = Boolean(excludeTaxClosing || period?.excludeTaxClosing);
  let currentYear = 0;
  let priorYears = 0;
  const currentAccounts = new Map();
  const priorAccounts = new Map();
  const offsetOpts = { includeClosing, weight, analyticAccountIds, excludeTaxClosing: excludeTax };
  for (const cId of companies) {
    const yearStart = fiscalYearStart(db, reportDate, cId);
    const currentFilter = { ...effective, company_id: cId, from: yearStart, to: reportDate, ...modeFilter, ...dateFilter, ...cashFilter };
    const priorFilter = { ...effective, company_id: cId, from: '', to: addDays(yearStart, -1), ...modeFilter, ...dateFilter, ...cashFilter };
    const current = profitAndLoss(db, currentFilter, { includeClosing, weight, analyticAccountIds, excludeTaxClosing: excludeTax });
    const prior = profitAndLoss(db, priorFilter, { includeClosing, weight, analyticAccountIds, excludeTaxClosing: excludeTax });
    addEarningsAccounts(currentAccounts, current.detail);
    addEarningsAccounts(priorAccounts, prior.detail);
    currentYear = applyEarningsOffsets(db, pnlOffsetsForFilter(db, currentFilter, offsetOpts), round(currentYear + current.net), currentAccounts);
    priorYears = applyEarningsOffsets(db, pnlOffsetsForFilter(db, priorFilter, offsetOpts), round(priorYears + prior.net), priorAccounts);
  }
  return {
    current_year: currentYear,
    prior_years: priorYears,
    accounts: { current_year: [...currentAccounts.values()], prior_years: [...priorAccounts.values()] },
  };
}

/** Collect signed balance and debit/credit factors for every account contributing to a report line. */
function collectAccountContributions(db, definitions, lineCode, state, factor = 1, dcFactor = 1) {
  const def = definitions.get(lineCode);
  const lineFactor = factor * (Number(def.sign) || 1);
  const contributions = [];
  if (def.parsed.terms) {
    for (const term of def.parsed.terms) {
      contributions.push(...collectAccountContributions(db, definitions, term.code, state, lineFactor * term.sign, dcFactor * term.sign));
    }
    return contributions;
  }
  if (def.parsed.earnings) {
    for (const row of state.earnings.accounts[def.parsed.earnings]) {
      contributions.push({
        account: row.account,
        amount: lineFactor * row.balance,
        dcFactor,
        dc: { debit: Math.max(0, row.balance), credit: Math.max(0, -row.balance) },
      });
    }
    return contributions;
  }
  if (!def.parsed.selectors) return contributions;
  for (const row of state.accountRows) {
    if (matches(db, row.account, def.parsed.selectors)) {
      contributions.push({ account: row.account, amount: lineFactor * row.balance, dcFactor });
    }
  }
  return contributions;
}

/**
 * Evaluate a configurable or seeded statement report using ledger.js canonical items, balances, and P&L earnings.
 * Options may pass companyIds (or companyId) and analyticAccountIds.
 */
export function configurableReportLegacy(db, report, period, group = null, options = {}) {
  report = { ...report, company_id: report.company_id ?? currentCompanyId(db) };
  const error = reportError(db, null, report);
  if (error) throw new Error(error);
  if (group) {
    const matchIds = [report.id, ...(options.parentReportId != null ? [options.parentReportId] : [])];
    const matchesReport = (group.report_ids ?? []).length === 0 ? Boolean(report.kind || options.parentKind) : (group.report_ids ?? []).some((rid) => matchIds.includes(rid));
    if ((group.company_id ?? 1) !== (report.company_id ?? 1) || !matchesReport) {
      throw new Error('Horizontal group is not available for this report');
    }
  }
  const companies = targetCompanyIds(db, report, group, options);
  const evalDb = companies.length === 1 && db?.settings?.current_company_id !== companies[0]
    ? { ...db, settings: { ...db.settings, current_company_id: companies[0] } }
    : db;
  const reportingDb = options.reportingCompanyId == null ? evalDb : { ...evalDb, settings: { ...evalDb.settings, current_company_id: options.reportingCompanyId } };
  const analyticIds = options?.analyticAccountIds;
  const reviewMode = reportReviewMode(period, options);
  const useTaxableSupplyDate = Boolean(options.useTaxableSupplyDate || period?.useTaxableSupplyDate);
  const excludeTaxClosing = Boolean(options.excludeTaxClosing || period?.excludeTaxClosing);
  const cashBasis = Boolean(options.cashBasis || period?.cashBasis);
  const items = resolveReportItems(evalDb, report, period, companies, { analyticAccountIds: analyticIds, reviewMode, useTaxableSupplyDate, excludeTaxClosing, cashBasis });
  const reportColumns = options.reportColumns ?? (report.id != null ? reportColumnsFor(db, report.id) : []);
  const hasReportColumns = reportColumns.length > 0;
  const columns = hasReportColumns
    ? reportColumns.map((col) => col.expression_label)
    : ['balance', ...(report.show_debit ? ['debit'] : []), ...(report.show_credit ? ['credit'] : [])];
  const buckets = group ? groupBuckets(evalDb, group, items, { analyticAccountIds: analyticIds }) : [{ key: 'all', label: '', weight: () => 1 }];
  const needEarnings = report.line_ids.some((l) => /^earnings:/i.test(String(l.formula ?? '').trim()));
  const needDebitCredit = columns.includes('debit') || columns.includes('credit');
  const bucketState = buckets.map((bucket) => {
    const weight = group ? bucket.weight : null;
    const weightedItems = weighted(items, weight);
    const debitCreditByAccount = new Map();
    if (needDebitCredit) {
      for (const item of weightedItems) {
        const entry = debitCreditByAccount.get(item.account_id) ?? { debit: 0, credit: 0 };
        entry.debit += reportingBookedAmount(reportingDb, item, Number(item.debit) || 0);
        entry.credit += reportingBookedAmount(reportingDb, item, Number(item.credit) || 0);
        debitCreditByAccount.set(item.account_id, entry);
      }
    }
    const earnings = needEarnings ? computeEarningsSummary(reportingDb, report, period, weight, companies, { analyticAccountIds: analyticIds, reviewMode, excludeTaxClosing, useTaxableSupplyDate, cashBasis }) : null;
    if (earnings && reportingDb !== evalDb) {
      for (const rows of Object.values(earnings.accounts)) {
        for (const row of rows) row.account = read(evalDb, 'account.account', row.account.id);
      }
    }
    return {
      bucket,
      accountRows: balances(reportingDb, weightedItems).map((row) => ({ ...row, account: read(evalDb, 'account.account', row.account.id) })),
      debitCreditByAccount,
      earnings,
    };
  });
  const definitions = new Map(report.line_ids.map((line) => [line.code, { ...line, sign: Number(line.sign) || 1, parsed: parseFormula(line.formula) }]));
  const ordered = [];
  const appendChildren = (parent, depth) => {
    for (const line of [...definitions.values()].filter((item) => (item.parent_code || '') === parent).sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0))) {
      ordered.push({ ...line, depth });
      appendChildren(line.code, depth + 1);
    }
  };
  appendChildren('', 0);
  const rows = ordered.map((line) => {
    const memo = new Map();
    const evaluate = (code, stateIdx, column) => {
      const key = `${code}:${stateIdx}:${column}`;
      if (memo.has(key)) return memo.get(key);
      const def = definitions.get(code);
      const parsed = def.parsed;
      let raw;
      if (parsed.terms) {
        raw = parsed.terms.reduce((sum, term) => sum + term.sign * evaluate(term.code, stateIdx, column), 0);
      } else if (parsed.earnings) {
        if (column === 'balance') {
          const net = bucketState[stateIdx].earnings[parsed.earnings];
          raw = -net;
        } else {
          const accounts = bucketState[stateIdx].earnings.accounts[parsed.earnings] ?? [];
          raw = accounts.reduce((sum, row) => sum + (column === 'debit' ? Math.max(0, row.balance) : Math.max(0, -row.balance)), 0);
        }
      } else {
        raw = bucketState[stateIdx].accountRows
          .filter((row) => matches(db, row.account, parsed.selectors))
          .reduce((sum, row) => {
            if (column === 'balance') return sum + row.balance;
            const dc = bucketState[stateIdx].debitCreditByAccount.get(row.account.id);
            return sum + (column === 'debit' ? (dc?.debit ?? 0) : (dc?.credit ?? 0));
          }, 0);
      }
      const value = column === 'balance' ? def.sign * raw : raw;
      memo.set(key, value);
      return value;
    };
    const legacyColumnLabels = new Set(['balance', 'debit', 'credit']);
    const values = hasReportColumns
      ? buckets.flatMap((_bucket, stateIdx) => reportColumns.map((col) => (legacyColumnLabels.has(col.expression_label) ? round(evaluate(line.code, stateIdx, col.expression_label)) : null)))
      : buckets.flatMap((_bucket, stateIdx) => columns.map((column) => round(evaluate(line.code, stateIdx, column))));
    const accountRows = (() => {
      if (!line.foldable) return [];
      const accountMap = new Map();
      const totalCols = buckets.length * columns.length;
      if (hasReportColumns) {
        const balanceCols = reportColumns.map((col, idx) => (col.expression_label === 'balance' ? idx : -1)).filter((idx) => idx >= 0);
        const debitCols = reportColumns.map((col, idx) => (col.expression_label === 'debit' ? idx : -1)).filter((idx) => idx >= 0);
        const creditCols = reportColumns.map((col, idx) => (col.expression_label === 'credit' ? idx : -1)).filter((idx) => idx >= 0);
        if (!balanceCols.length && !debitCols.length && !creditCols.length) return [];
        bucketState.forEach((state, stateIdx) => {
          const baseIdx = stateIdx * reportColumns.length;
          for (const { account, amount, dcFactor, dc: earningsDc } of collectAccountContributions(db, definitions, line.code, state)) {
            const entry = accountMap.get(account.id) ?? { account, values: new Array(totalCols).fill(null) };
            for (const cIdx of balanceCols) entry.values[baseIdx + cIdx] = (entry.values[baseIdx + cIdx] ?? 0) + amount;
            if (debitCols.length || creditCols.length) {
              const dc = earningsDc ?? state.debitCreditByAccount.get(account.id);
              for (const cIdx of debitCols) entry.values[baseIdx + cIdx] = (entry.values[baseIdx + cIdx] ?? 0) + (dc ? dcFactor * dc.debit : 0);
              for (const cIdx of creditCols) entry.values[baseIdx + cIdx] = (entry.values[baseIdx + cIdx] ?? 0) + (dc ? dcFactor * dc.credit : 0);
            }
            accountMap.set(account.id, entry);
          }
        });
        return [...accountMap.values()]
          .map((entry) => ({ ...entry, values: entry.values.map((v) => (v == null ? null : round(v))) }))
          .filter((entry) => options.includeZeroRows || reportAmountsVisible(entry.values, true))
          .sort((a, b) => String(a.account.code ?? '').localeCompare(String(b.account.code ?? '')));
      }
      const dIdx = columns.indexOf('debit');
      const cIdx = columns.indexOf('credit');
      bucketState.forEach((state, stateIdx) => {
        const balIdx = stateIdx * columns.length;
        for (const { account, amount, dcFactor, dc: earningsDc } of collectAccountContributions(db, definitions, line.code, state)) {
          const entry = accountMap.get(account.id) ?? { account, values: new Array(totalCols).fill(0) };
          entry.values[balIdx] += amount;
          if (dIdx >= 0 || cIdx >= 0) {
            const dc = earningsDc ?? state.debitCreditByAccount.get(account.id);
            if (dc) {
              if (dIdx >= 0) entry.values[balIdx + dIdx] += dcFactor * dc.debit;
              if (cIdx >= 0) entry.values[balIdx + cIdx] += dcFactor * dc.credit;
            }
          }
          accountMap.set(account.id, entry);
        }
      });
      return [...accountMap.values()]
        .map((entry) => ({ ...entry, values: entry.values.map((v) => round(v)) }))
        .filter((entry) => options.includeZeroRows || reportAmountsVisible(entry.values, true))
        .sort((a, b) => String(a.account.code ?? '').localeCompare(String(b.account.code ?? '')));
    })();
    return { ...line, values, accountRows };
  });
  return hasReportColumns ? { columns, reportColumns, buckets, rows } : { columns, buckets, rows };
}

/** Evaluate stored lines when present, retaining the inline format for legacy reports. */
export function configurableReport(db, report, period, group = null, options = {}) {
  const reportColumns = options.reportColumns ?? (report.id != null ? reportColumnsFor(db, report.id) : []);
  const hasReportColumns = reportColumns.length > 0;
  const hasStored = (db.records['account.report.line'] ?? []).some((line) => line.report_id === report.id);
  if (!hasStored) return configurableReportLegacy(db, report, period, group, { ...options, reportColumns });
  report = { ...report, company_id: report.company_id ?? currentCompanyId(db) };
  if (group) {
    const matchIds = [report.id, ...(options.parentReportId != null ? [options.parentReportId] : [])];
    const matchesReport = (group.report_ids ?? []).length ? group.report_ids.some((rid) => matchIds.includes(rid)) : Boolean(report.kind || options.parentKind);
    if ((group.company_id ?? 1) !== report.company_id || !matchesReport) throw new Error('Horizontal group is not available for this report');
  }
  const companies = targetCompanyIds(db, report, group, options);
  const reviewMode = reportReviewMode(period, options);
  const useTaxableSupplyDate = Boolean(options.useTaxableSupplyDate || period?.useTaxableSupplyDate);
  const excludeTaxClosing = Boolean(options.excludeTaxClosing || period?.excludeTaxClosing);
  const cashBasis = Boolean(options.cashBasis || period?.cashBasis);
  const items = resolveReportItems(db, report, period, companies, { analyticAccountIds: options.analyticAccountIds, reviewMode, useTaxableSupplyDate, excludeTaxClosing, cashBasis });
  const columns = hasReportColumns
    ? reportColumns.map((col) => col.expression_label)
    : ['balance', ...(report.show_debit ? ['debit'] : []), ...(report.show_credit ? ['credit'] : [])];
  const evalColumns = hasReportColumns ? ['balance'] : columns;
  const buckets = group ? groupBuckets(db, group, items, { analyticAccountIds: options.analyticAccountIds }) : [{ key: 'all', label: '', weight: () => 1 }];
  const evalOptions = { companyIds: companies, reportingCompanyId: options.reportingCompanyId, analyticAccountIds: options.analyticAccountIds, reviewMode, useTaxableSupplyDate, excludeTaxClosing, cashBasis, deferHideIfZero: true, includeAccountBreakdown: true, allowUndefinedRatios: options.allowUndefinedRatios, ratioDiagnostics: options.ratioDiagnostics };
  const caches = buckets.map(() => new Map());
  const evaluated = buckets.map((bucket, index) => evalColumns.map((column, colIdx) => evaluateStoredReport(db, report, period, { ...evalOptions, column, itemCache: caches[index], weight: group ? bucket.weight : null, skipValidation: index > 0 || colIdx > 0 })));
  const rawLines = evaluated[0]?.[0] ?? evaluateStoredReport(db, report, period, evalOptions);
  const lineIndex = evaluated.map((bucket) => bucket.map((result) => new Map(result.map((item) => [item.id, item]))));
  const rawById = new Map(rawLines.map((candidate) => [candidate.id, candidate]));
  const exprByLineId = new Map();
  for (const expr of db.records['account.report.expression'] ?? []) {
    if (expr.label === 'balance') exprByLineId.set(expr.report_line_id, expr);
  }
  const accountsById = new Map();
  for (const cache of caches) {
    for (const entry of cache.values()) {
      for (const accEntry of entry.byAccount?.values() ?? []) {
        if (accEntry.account) accountsById.set(accEntry.account.id, accEntry.account);
      }
    }
  }
  const rows = rawLines.map((line) => {
    const parent = line.parent_id != null ? rawById.get(line.parent_id) : null;
    const expression = exprByLineId.get(line.id);
    const aggregation = expression?.engine === 'aggregation' ? String(expression.formula) : '';
    const inverted = /^-\((.*)\)$/.exec(aggregation);
    const formula = (inverted ? inverted[1] : aggregation).replace(/\.balance\b/g, '');
    const lineResults = lineIndex.map((bucket) => bucket.map((byLine) => byLine.get(line.id)));
    const values = hasReportColumns
      ? lineResults.flatMap((bucket) => reportColumns.map((col) => bucket[0]?.expressions?.[col.expression_label] ?? null))
      : lineResults.flatMap((bucket) => bucket.map((item) => item?.expressions.balance ?? null));
    let accountRows = [];
    if (line.foldable) {
      const accIds = new Set();
      for (const bucket of lineResults) {
        if (hasReportColumns) {
          for (const col of reportColumns) {
            const map = bucket[0]?.accountExpressions?.[col.expression_label];
            if (map) for (const accId of map.keys()) accIds.add(accId);
          }
        } else {
          for (const item of bucket) {
            const map = item?.accountExpressions?.balance;
            if (map) for (const accId of map.keys()) accIds.add(accId);
          }
        }
      }
      accountRows = [...accIds]
        .map((accId) => {
          const account = accountsById.get(accId);
          if (!account) return null;
          return {
            account,
            values: hasReportColumns
              ? lineResults.flatMap((bucket) => reportColumns.map((col) => {
                  const map = bucket[0]?.accountExpressions?.[col.expression_label];
                  return map ? (map.get(accId) ?? 0) : null;
                }))
              : lineResults.flatMap((bucket) => bucket.map((item) => item?.accountExpressions?.balance?.get(accId) ?? 0)),
          };
        })
        .filter((entry) => entry && (options.includeZeroRows || reportAmountsVisible(entry.values, true)))
        .sort((a, b) => String(a.account.code ?? '').localeCompare(String(b.account.code ?? '')));
    }
    return { ...line, parent_code: parent?.code ?? '', formula, sign: inverted ? -1 : 1, green_on_positive: expression?.green_on_positive, values, accountRows };
  });
  const storedCodes = new Set(rawLines.map((stored) => stored.code).filter(Boolean));
  const inlineRows = !report.kind && report.line_ids?.length ? configurableReportLegacy(db, report, period, group, { ...options, reportColumns }).rows.filter((line) => !storedCodes.has(line.code)) : [];
  const allRows = [...rows, ...inlineRows];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byCode = new Map(allRows.filter((row) => row.code).map((row) => [row.code, row]));
  const childMap = new Map(allRows.map((row) => [row, []]));
  const roots = [];
  for (const row of allRows) {
    const parent = row.id != null
      ? (row.parent_id != null ? byId.get(row.parent_id) : null)
      : (row.parent_code ? byCode.get(row.parent_code) : null);
    if (parent && childMap.has(parent)) childMap.get(parent).push(row);
    else roots.push(row);
  }
  const bySeq = (a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || (a.id != null && b.id != null ? a.id - b.id : 0);
  const orderedRows = [];
  const visitHierarchy = (list, depth, seen = new Set()) => {
    for (const row of [...list].sort(bySeq)) {
      if (seen.has(row)) continue;
      seen.add(row);
      orderedRows.push({ ...row, depth });
      visitHierarchy(childMap.get(row) ?? [], depth + 1, seen);
    }
  };
  visitHierarchy(roots, 0);
  const result = hasReportColumns ? { columns, reportColumns, buckets, rows: orderedRows } : { columns, buckets, rows: orderedRows };
  const hidden = new Set();
  const children = (line) => result.rows.filter((candidate) => (
    candidate.id != null ? line.id != null && candidate.parent_id === line.id : Boolean(line.code && candidate.parent_code === line.code)
  ));
  const isZero = (line) => line.values.every((value) => !value) && children(line).every(isZero);
  const hide = (line) => { hidden.add(line); children(line).forEach(hide); };
  if (!options.deferHideIfZero) for (const line of result.rows) if (line.hide_if_zero && isZero(line)) hide(line);
  return { ...result, rows: result.rows.filter((line) => !hidden.has(line)) };
}

export const NUMERIC_FIGURE_TYPES = new Set(['monetary', 'percentage', 'integer', 'float']);

/** Scale a monetary report amount according to the selected rounding unit. */
export function scaledReportAmount(value, unit = 'decimals') {
  if (value == null) return null;
  const divisor = unit === 'thousands' ? 1000 : unit === 'millions' ? 1000000 : 1;
  const precision = unit === 'decimals' ? 100 : 1;
  const scaled = Number(value) / divisor;
  return Math.sign(scaled) * Math.round((Math.abs(scaled) + Number.EPSILON) * precision) / precision;
}

/** Format a report cell value according to its account.report.column figure_type and blank_if_zero setting. */
export function formatReportColumnValue(value, column = {}, { unit = 'decimals', currency = null, currencyCode = null, lang = 'en', formatMonetary = null, negativeFormat = 'minus' } = {}) {
  if (value == null || value === '') return '';
  const figureType = column?.figure_type ?? 'monetary';
  if (column?.blank_if_zero) {
    if (NUMERIC_FIGURE_TYPES.has(figureType) && Number(value) === 0) return '';
    if (figureType === 'boolean' && !value) return '';
  }
  const tr = (label) => translate(label, lang);
  const locale = lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en-US';
  const formatNegative = (positiveText) => (negativeFormat === 'parentheses' ? `(${positiveText})` : `-${positiveText}`);
  switch (figureType) {
    case 'monetary': {
      const num = Number(value);
      if (!Number.isFinite(num)) return String(value);
      if (unit !== 'decimals') {
        const scaled = scaledReportAmount(num, unit);
        const absText = Math.abs(scaled).toLocaleString();
        return scaled < 0 ? formatNegative(absText) : absText;
      }
      return formatMonetary ? formatMonetary(num, currencyCode, currency) : formatCurrency(num, currency, currencyCode ?? currency?.name, { negativeFormat });
    }
    case 'percentage': {
      const num = Number(value);
      if (!Number.isFinite(num)) return String(value);
      const pct = Math.round(num * 100) / 100;
      const absText = `${Math.abs(pct).toLocaleString('en-US', { maximumFractionDigits: 2 })}${tr('%')}`;
      return pct < 0 ? formatNegative(absText) : absText;
    }
    case 'integer': {
      const num = Number(value);
      if (!Number.isFinite(num)) return String(value);
      const rounded = Math.round(num);
      const absText = Math.abs(rounded).toLocaleString('en-US');
      return rounded < 0 ? formatNegative(absText) : absText;
    }
    case 'float': {
      const num = Number(value);
      if (!Number.isFinite(num)) return String(value);
      const absText = Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      return num < 0 ? formatNegative(absText) : absText;
    }
    case 'date': {
      const iso = String(value).slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(iso)
        ? new Date(`${iso}T00:00`).toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' })
        : String(value);
    }
    case 'datetime': {
      const d = new Date(value);
      return Number.isFinite(d.getTime())
        ? d.toLocaleString(locale, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : String(value);
    }
    case 'boolean':
      return value ? tr('Yes') : tr('No');
    case 'string':
    default:
      return String(value);
  }
}

function companyCountryId(db, company) {
  if (!company) return null;
  if (company.country_id != null) return countryIdFor(db, company.country_id);
  const direct = countryIdFor(db, company.country);
  if (direct != null) return direct;
  const partner = company.partner_id ? read(db, 'res.partner', company.partner_id) : null;
  if (!partner) return null;
  return partner.country_id != null ? countryIdFor(db, partner.country_id) : countryIdFor(db, partner.country);
}

/** Whether a report or variant is available to `companyId` based on its availability_condition. */
export function isReportAvailable(db, report, companyId = null) {
  if (!report || report.active === false) return false;
  const condition = report.availability_condition ?? 'always';
  if (condition === 'always') return true;
  const targetCompanyId = companyId ?? report.company_id ?? currentCompanyId(db);
  const company = read(db, 'res.company', targetCompanyId);
  if (!company) return false;
  if (condition === 'country') {
    const compCountry = companyCountryId(db, company);
    return Boolean(report.country_id && compCountry && compCountry === report.country_id);
  }
  if (condition === 'coa') {
    if (report.chart_template) return company.chart_template === report.chart_template;
    return true;
  }
  return false;
}

/** Resolve the effective report definition and columns when viewing or exporting a composite section tab. */
export function resolveCompositeSectionTarget(db, report, activeSection = null) {
  const parentColumns = reportColumnsFor(db, report?.id);
  if (!activeSection) return { effectiveReport: report, effectiveColumns: parentColumns };
  const sectionColumns = reportColumnsFor(db, activeSection.id);
  const effectiveColumns = sectionColumns.length ? sectionColumns : parentColumns;
  const effectiveReport = {
    ...activeSection,
    company_id: report.company_id,
    date_scope: report.date_scope,
    exclude_closing: report.exclude_closing,
    show_debit: report.show_debit,
    show_credit: report.show_credit,
    filter_date_range: report.filter_date_range,
    filter_unfold_all: report.filter_unfold_all,
    filter_hide_0_lines: report.filter_hide_0_lines,
    filter_period_comparison: report.filter_period_comparison,
    filter_growth_comparison: report.filter_growth_comparison,
    filter_line_comparison: report.filter_line_comparison,
    filter_hierarchy: report.filter_hierarchy,
    filter_cash_basis: report.filter_cash_basis,
    filter_budgets: report.filter_budgets,
    search_bar: report.search_bar,
    filter_aml_ir_filters: report.filter_aml_ir_filters,
    allow_foreign_vat: report.allow_foreign_vat,
    use_fiscal_periods: report.use_fiscal_periods,
  };
  return { effectiveReport, effectiveColumns };
}

/** Filter displayed report lines by name/code (and account rows), keeping ancestor parents of matching lines visible. */
export function filterReportLinesBySearch(rows, query, translateFn = (s) => s) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q || !Array.isArray(rows)) return rows ?? [];
  const byId = new Map(rows.filter((r) => r.id != null).map((r) => [r.id, r]));
  const byCode = new Map(rows.filter((r) => r.code).map((r) => [r.code, r]));
  const kept = new Set();
  const matchedLineKeys = new Set();
  const markWithParents = (row) => {
    let cur = row;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      kept.add(cur);
      cur = cur.id != null && cur.parent_id != null
        ? byId.get(cur.parent_id)
        : (cur.parent_code ? byCode.get(cur.parent_code) : null);
    }
  };
  for (const row of rows) {
    const lineMatch = [row.name, translateFn(row.name ?? ''), row.code, row.inline_code]
      .some((v) => String(v ?? '').toLowerCase().includes(q));
    const accountMatches = (row.accountRows ?? []).some((acc) => (
      `${acc.account?.code ?? ''} ${acc.account?.name ?? ''}`.toLowerCase().includes(q)
    ));
    if (lineMatch || accountMatches) {
      if (lineMatch) matchedLineKeys.add(row.code || `line:${row.id}`);
      markWithParents(row);
    }
  }
  return rows
    .filter((row) => kept.has(row))
    .map((row) => {
      const key = row.code || `line:${row.id}`;
      if (matchedLineKeys.has(key) || !(row.accountRows ?? []).length) return row;
      return {
        ...row,
        accountRows: row.accountRows.filter((acc) => `${acc.account?.code ?? ''} ${acc.account?.name ?? ''}`.toLowerCase().includes(q)),
      };
    });
}

/** Group report rows into left/right horizontal split columns (inheriting parent split side when unset). */
export function splitReportRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return { hasSplit: false, left: [], right: [], unsplit: [] };
  const byId = new Map(rows.filter((r) => r.id != null).map((r) => [r.id, r]));
  const byCode = new Map(rows.filter((r) => r.code).map((r) => [r.code, r]));
  const sideOf = (row) => {
    let cur = row;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (cur.horizontal_split_side === 'left' || cur.horizontal_split_side === 'right') return cur.horizontal_split_side;
      cur = cur.id != null && cur.parent_id != null
        ? byId.get(cur.parent_id)
        : (cur.parent_code ? byCode.get(cur.parent_code) : null);
    }
    return null;
  };
  const left = [];
  const right = [];
  const unsplit = [];
  for (const row of rows) {
    const side = sideOf(row);
    if (side === 'left') left.push(row);
    else if (side === 'right') right.push(row);
    else unsplit.push(row);
  }
  return { hasSplit: left.length > 0 || right.length > 0, left, right, unsplit };
}

/** Saved report filters visible to `userLogin` for a report within `companyId`. */
export function savedReportFiltersFor(db, { reportId = null, reportKey = '', companyId = 1, userLogin = null } = {}) {
  const allCompanies = companyId === 'all' || companyId == null;
  const allowedCompanies = allCompanies && Array.isArray(db?.settings?.allowed_company_ids) && db.settings.allowed_company_ids.length
    ? new Set(db.settings.allowed_company_ids.map(Number))
    : null;
  const targetCompany = allCompanies ? null : Number(companyId);
  return (db?.records?.['account.report.filter'] ?? [])
    .filter((f) => {
      if (!f || f.active === false) return false;
      const rowCompany = f.company_id ?? 1;
      return allCompanies ? (!allowedCompanies || allowedCompanies.has(rowCompany)) : rowCompany === targetCompany;
    })
    .filter((f) => (reportId != null && f.report_id === reportId) || (reportKey && f.report_key === reportKey))
    .filter((f) => Boolean(f.is_shared) || !userLogin || f.user_login === userLogin)
    .sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')) || (a.id ?? 0) - (b.id ?? 0));
}

/** Compute period comparison columns, variances, and merged account drilldown rows for a configurable report. */
export function compareConfigurableReport(db, report, periods, baseFilter = {}, group = null, options = {}) {
  const filterRows = (rows) => {
    if (!options.hideZeroLines) return rows;
    const rowById = new Map(rows.filter((r) => r.id != null).map((r) => [r.id, r]));
    const rowByCode = new Map(rows.filter((r) => r.code).map((r) => [r.code, r]));
    const visibleRows = new Set();
    for (const row of rows) {
      if (row.strong || reportAmountsVisible(row.values, true)) {
        visibleRows.add(row);
        let current = row;
        while (current) {
          const parentRow = current.id != null && current.parent_id != null
            ? rowById.get(current.parent_id)
            : (current.parent_code ? rowByCode.get(current.parent_code) : null);
          if (!parentRow || visibleRows.has(parentRow)) break;
          visibleRows.add(parentRow);
          current = parentRow;
        }
      }
    }
    return rows.filter((row) => visibleRows.has(row))
      .map((row) => ({ ...row, accountRows: row.accountRows.filter((account) => reportAmountsVisible(account.values, true)) }));
  };
  const reportColumns = options.reportColumns ?? (report.id != null ? reportColumnsFor(db, report.id) : []);
  const hasReportColumns = reportColumns.length > 0;
  const effectivePeriods = periods?.length ? periods : [{ from: baseFilter.from ?? '', to: baseFilter.to ?? '', label: 'Balance' }];
  if (group || effectivePeriods.length === 1) {
    const period = { ...baseFilter, ...effectivePeriods[0] };
    const single = configurableReport(db, report, period, group, { ...options, reportColumns });
    if (hasReportColumns) {
      const headers = single.buckets.flatMap((bucket) => reportColumns.map((col) => (bucket.label ? `${bucket.label} - ${col.name}` : col.name)));
      const columnMeta = single.buckets.flatMap(() => reportColumns);
      return { ...single, headers, columnMeta, rawHeaders: true, showVariance: false, rows: filterRows(single.rows.map((r) => ({ ...r, variance: null, accountRows: r.accountRows.map((a) => ({ ...a, variance: null })) }))) };
    }
    const headers = single.buckets.flatMap((bucket) => single.columns.map((column) => {
      const colTitle = column === 'balance' ? 'Balance' : column === 'debit' ? 'Debit' : 'Credit';
      if (!bucket.label) return single.columns.length === 1 && effectivePeriods[0].label ? effectivePeriods[0].label : colTitle;
      return single.columns.length === 1 ? bucket.label : `${bucket.label} - ${colTitle}`;
    }));
    return { ...single, headers, showVariance: false, rows: filterRows(single.rows.map((r) => ({ ...r, variance: null, accountRows: r.accountRows.map((a) => ({ ...a, variance: null })) }))) };
  }
  const results = effectivePeriods.map((p) => configurableReport(db, report, { ...baseFilter, from: p.from, to: p.to }, null, { ...options, reportColumns, deferHideIfZero: true }));
  const varianceOf = (vals) => {
    const previous = vals.at(-2);
    if (previous == null || vals.at(-1) == null) return null;
    const amount = round(vals.at(-1) - previous);
    return { amount, pct: !previous ? null : round(amount / Math.abs(previous) * 100) };
  };
  const allRows = new Map(results.flatMap((res) => res.rows).map((row) => [row.id ?? row.code, row]));
  if (hasReportColumns && reportColumns.length > 1) {
    const colCount = reportColumns.length;
    const rows = [...allRows.values()].map((baseRow) => {
      const matching = results.map((res) => res.rows.find((row) => (row.id ?? row.code) === (baseRow.id ?? baseRow.code)));
      const values = matching.flatMap((row) => (row ? row.values : reportColumns.map(() => null)));
      const accountMap = new Map();
      results.forEach((_res, pIdx) => {
        for (const acc of matching[pIdx]?.accountRows ?? []) {
          const entry = accountMap.get(acc.account.id) ?? { account: acc.account, values: new Array(effectivePeriods.length * colCount).fill(null) };
          for (let c = 0; c < colCount; c++) entry.values[pIdx * colCount + c] = acc.values[c] ?? null;
          accountMap.set(acc.account.id, entry);
        }
      });
      const accountRows = [...accountMap.values()]
        .sort((a, b) => String(a.account.code ?? '').localeCompare(String(b.account.code ?? '')))
        .map((entry) => ({ ...entry, variance: null }));
      return { ...baseRow, values, variance: null, accountRows };
    });
    const hidden = new Set();
    const children = (line) => rows.filter((candidate) => (
      candidate.id != null ? line.id != null && candidate.parent_id === line.id : Boolean(line.code && candidate.parent_code === line.code)
    ));
    const isZero = (line) => line.values.every((value) => !value) && children(line).every(isZero);
    const hide = (line) => { hidden.add(line); children(line).forEach(hide); };
    for (const line of rows) if (line.hide_if_zero && isZero(line)) hide(line);
    const headers = effectivePeriods.flatMap((p) => reportColumns.map((col) => (p.label ? `${p.label} - ${col.name}` : col.name)));
    const columnMeta = effectivePeriods.flatMap(() => reportColumns);
    return { columns: reportColumns.map((c) => c.expression_label), reportColumns, columnMeta, rawHeaders: true, buckets: results[0].buckets, headers, showVariance: false, rows: filterRows(rows.filter((row) => !hidden.has(row))) };
  }
  const singleCol = hasReportColumns ? reportColumns[0] : null;
  const canVary = !singleCol || NUMERIC_FIGURE_TYPES.has(singleCol.figure_type ?? 'monetary');
  const rows = [...allRows.values()].map((baseRow) => {
    const matching = results.map((res) => res.rows.find((row) => (row.id ?? row.code) === (baseRow.id ?? baseRow.code)));
    const values = matching.map((row) => row ? row.values[0] : (singleCol ? null : 0));
    const accountMap = new Map();
    results.forEach((_res, pIdx) => {
      for (const acc of matching[pIdx]?.accountRows ?? []) {
        const entry = accountMap.get(acc.account.id) ?? { account: acc.account, values: new Array(effectivePeriods.length).fill(singleCol ? null : 0) };
        entry.values[pIdx] = acc.values[0];
        accountMap.set(acc.account.id, entry);
      }
    });
    const accountRows = [...accountMap.values()]
      .sort((a, b) => String(a.account.code ?? '').localeCompare(String(b.account.code ?? '')))
      .map((entry) => ({ ...entry, variance: canVary ? varianceOf(entry.values) : null }));
    return { ...baseRow, values, variance: canVary ? varianceOf(values) : null, accountRows };
  });
  const hidden = new Set();
  const children = (line) => rows.filter((candidate) => (
    candidate.id != null ? line.id != null && candidate.parent_id === line.id : Boolean(line.code && candidate.parent_code === line.code)
  ));
  const isZero = (line) => line.values.every((value) => !value) && children(line).every(isZero);
  const hide = (line) => { hidden.add(line); children(line).forEach(hide); };
  for (const line of rows) if (line.hide_if_zero && isZero(line)) hide(line);
  if (singleCol) {
    const headers = effectivePeriods.map((p) => p.label || singleCol.name);
    const columnMeta = effectivePeriods.map(() => singleCol);
    return { columns: [singleCol.expression_label], reportColumns, columnMeta, rawHeaders: true, buckets: results[0].buckets, headers, showVariance: canVary, rows: filterRows(rows.filter((row) => !hidden.has(row))) };
  }
  return { columns: ['balance'], buckets: results[0].buckets, headers: effectivePeriods.map((p) => p.label), showVariance: true, rows: filterRows(rows.filter((row) => !hidden.has(row))) };
}

/** Stable key identifying a report line even when a stored line has no code. */
export const reportLineKey = (line) => line.code || `line:${line.id}`;

/** Whether a computed report line can be unfolded into its contributing account rows. */
export const isExpandableLine = (line) => Boolean(line.foldable && line.accountRows.length);

/** Journal Items route scoped to one account: the only drill-down filter the Journal Items view reads from its URL. */
export const accountJournalItemsHref = (accountId, options = {}) => {
  const params = new URLSearchParams();
  if (accountId != null) params.set('account', String(accountId));
  for (const [key, value] of Object.entries(options)) if (value != null && value !== '') params.set(key, String(value));
  return `#/accounting/journal-items?${params}`;
};

export function reportAccountHierarchy(db, accounts) {
  const groups = new Map((db.records['account.group'] ?? []).map((group) => [group.id, group]));
  const nodes = new Map();
  const roots = [];
  const ensureGroup = (id, seen = new Set()) => {
    const group = groups.get(id);
    if (!group || seen.has(id)) return null;
    if (nodes.has(id)) return nodes.get(id);
    seen.add(id);
    const node = { group, children: [], values: [] };
    nodes.set(id, node);
    const parent = ensureGroup(group.parent_id, seen);
    (parent ? parent.children : roots).push(node);
    return node;
  };
  for (const account of accounts) {
    const parent = ensureGroup(account.account.group_id);
    (parent ? parent.children : roots).push(account);
  }
  const sum = (node) => {
    if (!node.group) return node.values;
    for (const child of node.children) {
      sum(child).forEach((value, index) => { node.values[index] = (node.values[index] ?? 0) + (value ?? 0); });
    }
    return node.values;
  };
  roots.forEach(sum);
  return roots;
}

const company = { type: 'many2one', relation: 'res.company', label: 'Company', required: true };
export const configurableReportModels = {
  ...reportRecordModels,
  ...reportSnapshotModels,
  'account.report': {
    label: 'Accounting Reports',
    fields: {
      name: { type: 'char', label: 'Name', required: true }, company_id: company,
      kind: { type: 'selection', label: 'Report Kind', options: [['', 'Custom'], ['pnl', 'Profit and Loss'], ['balance', 'Balance Sheet']] },
      date_scope: { type: 'selection', label: 'Date Scope', options: [['range', 'Period Range'], ['cumulative', 'As of Date']] },
      default_opening_date_filter: { type: 'selection', label: 'Default Opening Date Filter', options: [['this_year', 'This Year'], ['this_quarter', 'This Quarter'], ['this_month', 'This Month'], ['today', 'Today'], ['previous_month', 'Last Month'], ['previous_quarter', 'Last Quarter'], ['previous_year', 'Last Year']] },
      filter_date_range: { type: 'boolean', label: 'Date Range' },
      filter_unfold_all: { type: 'boolean', label: 'Unfold All' },
      filter_hide_0_lines: { type: 'selection', label: 'Hide lines at 0', options: [['by_default', 'By Default'], ['optional', 'Optional'], ['never', 'Never']] },
      filter_period_comparison: { type: 'boolean', label: 'Period Comparison' },
      filter_growth_comparison: { type: 'boolean', label: 'Growth Comparison' },
      filter_line_comparison: { type: 'boolean', label: 'Line Comparison' },
      filter_hierarchy: { type: 'selection', label: 'Account Parents', options: [['by_default', 'By Default'], ['optional', 'Optional'], ['never', 'Never']] },
      filter_cash_basis: { type: 'boolean', label: 'Cash Basis' },
      filter_budgets: { type: 'boolean', label: 'Budgets' },
      enable_snapshots: { type: 'boolean', label: 'Enable Snapshots' },
      search_bar: { type: 'boolean', label: 'Search Bar' },
      filter_aml_ir_filters: { type: 'boolean', label: 'Saved Filters' },
      allow_foreign_vat: { type: 'boolean', label: 'Allow Foreign VAT' },
      exclude_closing: { type: 'boolean', label: 'Exclude Closing Entries' },
      sequence: { type: 'integer', label: 'Sequence' }, active: { type: 'boolean', label: 'Active' },
      show_debit: { type: 'boolean', label: 'Debit' }, show_credit: { type: 'boolean', label: 'Credit' },
      allow_account_audit_status_on_lines: { type: 'boolean', label: 'Allow Account Audit Status on Lines' },
      snapshot_ids: { type: 'one2many', label: 'Report Snapshots', relation: 'account.report.snapshot', fields: { name: { type: 'char', label: 'Name' }, create_date: { type: 'datetime', label: 'Created on' } }, compute: (report, db) => reportSnapshotsFor(db, report.id, db.settings?.current_company_id ?? 1) },
      stored_line_ids: { type: 'one2many', label: 'Accounting Report Lines', relation: 'account.report.line', openRelated: true, fields: { name: { type: 'char', label: 'Name' }, code: { type: 'char', label: 'Code' } }, compute: (report, db) => (report?.id == null ? [] : (db.records['account.report.line'] ?? []).filter((line) => line.report_id === report.id)) },
      line_ids: { type: 'one2many', label: 'Report Lines', fields: {
        name: { type: 'char', label: 'Name' }, code: { type: 'char', label: 'Code' }, sequence: { type: 'integer', label: 'Sequence' },
        green_on_positive: { type: 'boolean', label: 'Is Growth Good when Positive' }, parent_code: { type: 'char', label: 'Parent Code' }, formula: { type: 'char', label: 'Formula' },
        sign: { type: 'integer', label: 'Sign' }, foldable: { type: 'boolean', label: 'Foldable' }, strong: { type: 'boolean', label: 'Emphasized' },
        action_id: { type: 'selection', label: 'Action', options: REPORT_LINE_ACTION_OPTIONS },
        horizontal_split_side: { type: 'selection', label: 'Horizontal Split Side', options: REPORT_LINE_SPLIT_SIDES },
      }, newLine: () => ({ name: '', code: '', sequence: 10, parent_code: '', formula: '', sign: 1, foldable: false, strong: false, action_id: null, horizontal_split_side: null }) },
      root_report_id: {
        type: 'many2one',
        relation: 'account.report',
        label: 'Root Report',
        domain: (rec, report) => (!report?.id || rec.id !== report.id) && !rec.root_report_id && (rec.company_id ?? 1) === (report?.company_id ?? 1),
      },
      variant_report_ids: {
        type: 'one2many',
        label: 'Variants',
        relation: 'account.report',
        openRelated: true,
        fields: {
          name: { type: 'char', label: 'Name' },
          country_id: { type: 'many2one', relation: 'res.country', label: 'Country' },
          sequence: { type: 'integer', label: 'Sequence' },
          active: { type: 'boolean', label: 'Active' },
        },
        compute: (report, db) => (report?.id == null ? [] : (db.records['account.report'] ?? [])
          .filter((item) => item.root_report_id === report.id)
          .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || a.id - b.id)),
      },
      section_report_ids: {
        type: 'many2many',
        relation: 'account.report',
        label: 'Sections',
        domain: (rec, report) => (!report?.id || rec.id !== report.id) && (rec.company_id ?? 1) === (report?.company_id ?? 1),
      },
      use_sections: { type: 'boolean', label: 'Composite Report' },
      column_ids: {
        type: 'one2many',
        label: 'Columns',
        relation: 'account.report.column',
        editable: true,
        openRelated: true,
        fields: {
          id: { type: 'integer', label: 'ID', hidden: true, copy: false },
          sequence: { type: 'integer', label: 'Sequence' },
          name: { type: 'char', label: 'Name', required: true },
          expression_label: { type: 'char', label: 'Expression Label', required: true },
          figure_type: { type: 'selection', label: 'Figure Type', required: true, options: FIGURE_TYPE_OPTIONS },
          sortable: { type: 'boolean', label: 'Sortable' },
          blank_if_zero: { type: 'boolean', label: 'Blank if Zero' },
        },
        newLine: () => ({ sequence: 10, name: '', expression_label: '', figure_type: 'monetary', sortable: false, blank_if_zero: false }),
        compute: (report, db) => (report?.id == null ? [] : reportColumnsFor(db, report.id)),
      },
      availability_condition: {
        type: 'selection',
        label: 'Availability',
        options: [['always', 'Always'], ['country', 'Country Matches'], ['coa', 'Chart of Accounts Matches']],
      },
      country_id: {
        type: 'many2one',
        relation: 'res.country',
        label: 'Country',
        required: (r) => r?.availability_condition === 'country',
        hideWhen: (r) => r?.availability_condition !== 'country',
      },
      use_fiscal_periods: { type: 'boolean', label: 'Use Fiscal Periods' },
      currency_translation: {
        type: 'selection',
        label: 'Currency Translation',
        options: [['current', 'Use the most recent rate at the date of the report'], ['cta', 'Use CTA']],
      },
    },
    defaults: () => ({
      active: true, kind: '', date_scope: 'range', default_opening_date_filter: 'this_year',
      filter_date_range: true, filter_unfold_all: true, filter_hide_0_lines: 'optional',
      filter_period_comparison: true, filter_growth_comparison: true, filter_line_comparison: true,
      filter_hierarchy: 'optional', filter_cash_basis: false, filter_budgets: false, search_bar: false, filter_aml_ir_filters: false, allow_foreign_vat: false, exclude_closing: false, sequence: 10, show_debit: false, show_credit: false,
      enable_snapshots: false, allow_account_audit_status_on_lines: false,
      line_ids: [], root_report_id: null, section_report_ids: [], use_sections: false,
      availability_condition: 'always', country_id: null, use_fiscal_periods: true, currency_translation: 'cta',
    }),
    createDefaults: (db) => ({ company_id: currentCompanyId(db) }),
    prepareCreate: (db, vals) => ({
      db,
      vals: {
        ...vals,
        ...(vals?.use_sections === undefined ? { use_sections: Boolean(vals?.section_report_ids?.length) } : {}),
        ...(vals?.availability_condition === undefined ? { availability_condition: vals?.root_report_id && vals?.country_id ? 'country' : 'always' } : {}),
      },
    }),
    onchange: (report, key) => {
      if (key === 'section_report_ids') return { use_sections: Boolean(report.section_report_ids?.length) };
      if (key === 'availability_condition') return report.availability_condition !== 'country' ? { country_id: null } : {};
      if (key === 'root_report_id' || key === 'country_id') return report.root_report_id && report.country_id ? { availability_condition: 'country' } : {};
      return {};
    },
    guard: reportError,
    invariant: (db, rec) => ((db.records?.['account.report.column'] ?? []).some((col) => col.report_id === rec.id && (col.company_id ?? 1) !== (rec.company_id ?? 1))
      ? 'Report column company must match the report'
      : null),
    onCreate: (db, after, _before, vals) => syncReportColumns(db, after, vals),
    onWrite: (db, after, before, vals) => syncReportColumns(syncInlineStatementLines(db, before, after), after, vals, before),
    protectDelete: (db, report, afterDeleteDb = null) => {
      const err = statementReportGuard(db, report);
      if (err) return err;
      if ((db.records['account.report.snapshot'] ?? []).some((snapshot) => snapshot.report_id === report.id)) return "You cannot delete a report with snapshots";
      const source = afterDeleteDb ?? db;
      if ((source.records?.['account.report'] ?? []).some((item) => item.root_report_id === report.id)) {
        return "You can't delete a report that has variants.";
      }
      return null;
    },
    onUnlink: (db, report) => {
      const err = statementReportGuard(db, report);
      if (err) throw new Error(err);
      const ids = new Set((db.records['account.report.line'] ?? []).filter((line) => line.report_id === report.id).map((line) => line.id));
      return { ...db, records: { ...db.records,
        'account.report.line': (db.records['account.report.line'] ?? []).filter((line) => !ids.has(line.id)),
        'account.report.expression': (db.records['account.report.expression'] ?? []).filter((expr) => !ids.has(expr.report_line_id)),
        'account.report.column': (db.records['account.report.column'] ?? []).filter((col) => col.report_id !== report.id),
        'account.report.filter': (db.records['account.report.filter'] ?? []).filter((flt) => flt.report_id !== report.id),
      } };
    },
    list: ['name', 'sequence', 'company_id'],
    form: {
      title: 'name',
      groups: [
        ['sequence', 'company_id', 'active'],
        ['root_report_id', 'availability_condition', 'country_id'],
        ['kind', 'date_scope', 'exclude_closing', 'use_fiscal_periods', 'currency_translation'],
        ['show_debit', 'show_credit', 'allow_account_audit_status_on_lines'],
        ['default_opening_date_filter', 'filter_date_range', 'filter_unfold_all', 'filter_hide_0_lines', 'filter_period_comparison', 'filter_growth_comparison', 'filter_line_comparison', 'filter_hierarchy', 'filter_cash_basis', 'filter_budgets', 'enable_snapshots', 'search_bar', 'filter_aml_ir_filters', 'allow_foreign_vat'],
      ],
      tabs: [
        { label: 'Report Lines', fields: ['line_ids'] },
        { label: 'Accounting Report Lines', fields: ['stored_line_ids'] },
        { label: 'Columns', fields: ['column_ids'] },
        { label: 'Report Snapshots', fields: ['snapshot_ids'] },
        { label: 'Variants', fields: ['variant_report_ids'] },
        { label: 'Sections', fields: ['use_sections', 'section_report_ids'] },
      ],
      buttons: [{ label: 'Open Report', run: (db, report) => ({ db, go: `#/accounting/configurable-report-view/${report.id}` }) }],
    },
  },
  'account.report.horizontal.group': {
    label: 'Horizontal Groups', fields: {
      name: { type: 'char', label: 'Name', required: true }, company_id: company,
      report_ids: { type: 'many2many', relation: 'account.report', label: 'Accounting Reports' },
      rule_ids: {
        type: 'one2many',
        label: 'Group Rules',
        fields: {
          field: { type: 'selection', label: 'Field', options: Object.entries(HORIZONTAL_GROUP_RULES).map(([k, cfg]) => [k, cfg.label]) },
          partner_ids: { type: 'many2many', relation: 'res.partner', label: 'Partners', hideWhen: (r) => r.field !== 'partner', domain: (rec, rule) => !rec.company_id || rec.company_id === (rule.company_id ?? 1) },
          analytic_ids: { type: 'many2many', relation: 'account.analytic.account', label: 'Analytic Accounts', hideWhen: (r) => r.field !== 'analytic', domain: (rec, rule) => !rec.company_id || rec.company_id === (rule.company_id ?? 1) },
          journal_ids: { type: 'many2many', relation: 'account.journal', label: 'Journals', hideWhen: (r) => r.field !== 'journal', domain: (rec, rule) => !rec.company_id || rec.company_id === (rule.company_id ?? 1) },
          company_ids: { type: 'many2many', relation: 'res.company', label: 'Companies', hideWhen: (r) => r.field !== 'company' },
          ids: { type: 'char', label: 'IDs (comma-separated)', hidden: true },
        },
        onchange: (line, key) => (key === 'field' ? { ...line, ...emptyRuleArrays(), ids: '' } : line),
        newLine: () => ({ field: 'partner', ...emptyRuleArrays() }),
      },
    },
    defaults: () => ({ report_ids: [], rule_ids: [{ field: 'partner', ...emptyRuleArrays() }] }),
    createDefaults: (db) => ({ company_id: currentCompanyId(db) }),
    prepareCreate: (db, vals) => ({ db, vals: normalizeHorizontalGroupVals(vals) }),
    prepareWrite: (db, vals) => ({ db, vals: normalizeHorizontalGroupVals(vals) }),
    guard: groupError,
    list: ['name', 'company_id'],
    form: { title: 'name', groups: [['company_id', 'report_ids']], tabs: [{ label: 'Group Rules', fields: ['rule_ids'] }] },
  },
};
