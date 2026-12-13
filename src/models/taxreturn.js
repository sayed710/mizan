// Tax Returns and Return Types (Odoo 20 parity).
import { create, getActiveCompany, read, search, write } from '../orm.js';
import { round } from '../money.js';
import { accountInCompany } from './account-company.js';
import { AUDIT_ACCOUNT_STATUSES, accountAuditStatus, auditAccountStatusDeleteGuard } from './auditRules.js';
import { addDays, today } from './common.js';
import { postPayment } from './pay.js';
import { journalItems, postEntry, resolveDocumentJournal } from './ledger.js';
import { closableTaxPayable, moveDate, postTaxReturnClosing, returnCompanies, returnTaxLock, taxClosingMatchesReturn, taxClosingSpec, taxItems, taxPeriodWithDrafts, taxReport, taxUnitMemberTypeValidation, taxUnitPaymentEntryError, taxUnitSettlementSpec, validateTaxReturnPeriod } from './finance.js';
import { checkInalterability, sha256 } from './hash_chain.js';
import { TAX_RETURN_TEMPLATE_OPTIONS } from './taxTemplates.js';
import { countryIdFor, countryReferenceError } from './country.js';
import { isAccountingManager } from './lockexception.js';
import { lineTaxIds } from './taxes.js';
import { taxReturnBoxes } from './taxExport.js';
import { compareConfigurableReport, findStatementReport, formatReportColumnValue, isReportAvailable, resolveCompositeSectionTarget } from './configurableReports.js';
import { isEligibleRecipientBank, resolveAndValidateRecipientBank } from './partnerbank.js';
import { downloadXlsx } from '../xlsx.js';
import { lang as uiLang, t, translate } from '../i18n.js';

export { AUDIT_ACCOUNT_STATUSES, accountAuditStatus };

/**
 * Submitting a return raises the company tax lock to its period end; resetting it lowers the lock only when that return set it.
 * A stricter lock set by an administrator is never lowered by the return workflow.
 */
const syncTaxLockDate = (db, ret, excludeId = null) => {
  let next = db;
  for (const companyId of returnCompanies(db, ret)) {
    const current = read(next, 'res.company', companyId)?.tax_lock_date || null;
    const floor = returnTaxLock(next, companyId, excludeId) || null;
    const lock = excludeId != null
      ? (current === ret.date_to ? floor : current)
      : [current, floor].filter(Boolean).sort().at(-1) ?? null;
    if (lock !== current) next = write(next, 'res.company', companyId, { tax_lock_date: lock });
  }
  return next;
};

/** A working file being created or edited: audit by status, category or type. */
const isNewAudit = (db, vals) => (vals?.type_id ? isAuditReturn(vals, db) : Boolean(vals?.audit_status || vals?.category === 'audit'));
const returnCompany = (db, vals) => Number(vals?.company_id ?? getActiveCompany() ?? db.settings?.current_company_id ?? 1);

export function isAuditReturn(r, db) {
  return !!(r?.type_id && db && read(db, 'account.return.type', r.type_id)?.category === 'audit');
}

/** Resolve whether the tax return name is required (audit working files, returns without full type and dates, or saved records). */
const isReturnNameRequired = (r, db, ctx = {}) => Boolean(
  (ctx && !ctx.isNew && (!r || r.id))
  || isNewAudit(db, r)
  || !r?.type_id
  || !r?.date_from
  || !r?.date_to
);

// A new working-file form has no persisted type until its first save.
export const isAuditReturnForm = (r, db, context) => isAuditReturn(r, db)
  || (!!context?.isNew && context.leaf?.key === 'working-files' && !r?.type_id);
const auditForm = isAuditReturnForm;

export const CHECK_REVIEW_STATUSES = [
  ['todo', 'To review'],
  ['reviewed', 'Reviewed'],
  ['supervised', 'Supervised'],
  ['anomaly', 'Anomaly'],
];

/** Map automatic check result (`passed` / `failed` / `warning` / `pending`) to initial review status. */
export function defaultCheckReviewStatus(status) {
  if (status === 'passed') return 'reviewed';
  if (status === 'failed' || status === 'warning') return 'anomaly';
  return 'todo';
}

function safeReturnCompanies(db, ret) {
  if (!ret) return [1];
  if (!db || !ret.tax_unit_id) return [ret.company_id ?? 1];
  try {
    return returnCompanies(db, ret);
  } catch {
    return [ret.company_id ?? 1];
  }
}

function documentHasFile(doc) {
  if (!doc || doc.active === false || doc.is_request) return false;
  const f = doc.file;
  if (!f) return false;
  if (typeof f === 'string') return f.trim().length > 0;
  if (typeof f === 'object') return Boolean(f.data || f.blob || (f.name && Number(f.size) > 0));
  return false;
}

function hasSourceFile(file) {
  if (!file) return false;
  if (typeof file === 'string') return file.trim().length > 0;
  if (typeof file === 'object') return Boolean(file.data || file.blob || file.name);
  return false;
}

function hasMoveAttachment(db, move) {
  if (!move) return false;
  if (hasSourceFile(move.vendor_bill_source_file)) return true;
  if (Array.isArray(move.attachment_ids) && move.attachment_ids.some((entry) => (
    typeof entry === 'object' ? documentHasFile(entry) : documentHasFile(read(db, 'documents.document', entry))
  ))) {
    return true;
  }
  if ((db.records?.['documents.document'] ?? []).some((doc) => doc.res_model === 'account.move' && doc.res_id === move.id && documentHasFile(doc))) {
    return true;
  }
  return (db.messages ?? []).some(
    (msg) => msg.model === 'account.move' && msg.res_id === move.id && Array.isArray(msg.attachments) && msg.attachments.length > 0,
  );
}

function companyFiscalCountryId(db, company) {
  if (!company) return null;
  if (company.country_id != null && company.country_id !== false && company.country_id !== '') {
    return countryIdFor(db, company.country_id);
  }
  const fromName = countryIdFor(db, company.country);
  if (fromName) return fromName;
  if (company.domestic_fiscal_position_id) {
    const fp = read(db, 'account.fiscal.position', company.domestic_fiscal_position_id);
    if (fp) {
      if (fp.country_id != null && fp.country_id !== false && fp.country_id !== '') {
        return countryIdFor(db, fp.country_id);
      }
      return countryIdFor(db, fp.country);
    }
  }
  return null;
}

/** Format a return check's stored English template and params at display/export time. */
export function formatCheckMessage(check, langCode = null) {
  if (!check?.message) return '';
  const params = check.params && typeof check.params === 'object' ? check.params : undefined;
  return langCode != null ? translate(check.message, langCode, params) : t(check.message, params);
}

function sameCheckResult(a, b, { requireEvidenceKey = false } = {}) {
  if (!a || !b) return false;
  const evidenceMatches = requireEvidenceKey
    ? Boolean(a.evidence_key && b.evidence_key && a.evidence_key === b.evidence_key)
    : (a.evidence_key ?? null) === (b.evidence_key ?? null);
  return (a.name ?? '') === (b.name ?? '')
    && (a.status ?? '') === (b.status ?? '')
    && (a.message ?? '') === (b.message ?? '')
    && JSON.stringify(a.params ?? null) === JSON.stringify(b.params ?? null)
    && evidenceMatches;
}

function matchPreviousCheck(previousChecks, chk, idx, used) {
  if (!Array.isArray(previousChecks)) return null;
  if (!used.has(idx) && previousChecks[idx] && previousChecks[idx].name === chk.name) {
    used.add(idx);
    return previousChecks[idx];
  }
  const foundIdx = previousChecks.findIndex((bc, i) => !used.has(i) && bc && bc.name === chk.name);
  if (foundIdx >= 0) {
    used.add(foundIdx);
    return previousChecks[foundIdx];
  }
  return null;
}

function mergeCheckReviewStatuses(computedChecks, existingChecks = []) {
  const existing = Array.isArray(existingChecks) ? existingChecks : [];
  const used = new Set();
  return computedChecks.map((chk, idx) => {
    const prev = matchPreviousCheck(existing, chk, idx, used);
    if (prev && sameCheckResult(prev, chk, { requireEvidenceKey: true }) && ['reviewed', 'supervised'].includes(prev.review_status)) {
      return { ...chk, review_status: prev.review_status };
    }
    return { ...chk, review_status: defaultCheckReviewStatus(chk.status) };
  });
}

const normalizeCheckLines = (checks, beforeChecks = null) => {
  if (!Array.isArray(checks)) return checks;
  const used = new Set();
  return checks.map((c, idx) => {
    if (!c || typeof c !== 'object') return c;
    if (Array.isArray(beforeChecks)) {
      const prev = matchPreviousCheck(beforeChecks, c, idx, used);
      if (!prev || !sameCheckResult(prev, c)) {
        return { ...c, review_status: defaultCheckReviewStatus(c.status) };
      }
    }
    return c.review_status == null ? { ...c, review_status: defaultCheckReviewStatus(c.status) } : c;
  });
};

/** Resolve an available custom account.report configured on a return's type for the return's company. */
export function resolveReturnCustomReport(db, ret) {
  const type = ret?.type_id ? read(db, 'account.return.type', ret.type_id) : null;
  if (!type?.report_id) return null;
  const customReport = read(db, 'account.report', type.report_id);
  const companyId = ret?.company_id ?? 1;
  if (!customReport || !isReportAvailable(db, customReport, companyId)) return null;
  return customReport;
}

/** Evaluate a single or composite custom return report using the VAT report's taxable supply date and closing exclusions. */
export function evaluateReturnCustomReport(db, report, period, companyIds) {
  const scopedPeriod = taxPeriodWithDrafts({
    from: period?.from ?? period?.date_from ?? '',
    to: period?.to ?? period?.date_to ?? '',
  });
  const activeReports = (db.records?.['account.report'] ?? []).filter((r) => r.active !== false);
  const sections = report.use_sections
    ? (report.section_report_ids ?? [])
        .map((secId) => activeReports.find((r) => r.id === secId))
        .filter(Boolean)
    : [];
  const targets = sections.length > 0 ? sections : [null];
  return targets.map((section) => {
    const { effectiveReport, effectiveColumns } = resolveCompositeSectionTarget(db, report, section);
    const label = section?.name ?? report.name;
    const data = compareConfigurableReport(
      db,
      effectiveReport,
      [{ from: scopedPeriod.from, to: scopedPeriod.to, label }],
      scopedPeriod,
      null,
      {
        companyIds,
        reportColumns: effectiveColumns,
        parentReportId: report.id,
        parentKind: report.kind,
        useTaxableSupplyDate: true,
        excludeTaxClosing: true,
        cashBasis: Boolean(period?.cashBasis),
      },
    );
    return { section, effectiveReport, effectiveColumns, data };
  });
}

const compareStable = (a, b) => {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1;
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
};

const canonicalEvidence = (v) => (
  Array.isArray(v)
    ? v.map(canonicalEvidence)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort(compareStable).map((k) => [k, canonicalEvidence(v[k])]))
      : v ?? null
);

const checkEvidenceKey = (scope, checkName, details) => (
  `v1:${sha256(JSON.stringify(canonicalEvidence({ scope, check: checkName, details })))}`
);

/** Compute standard automatic verification checks for a tax or audit return across all covered companies. */
export function computeReturnChecks(db, ret, { forceAudit = false } = {}) {
  const isAudit = forceAudit || isAuditReturn(ret, db);
  const companyIds = safeReturnCompanies(db, ret);
  const companySet = new Set(companyIds);
  const from = ret?.date_from;
  const to = ret?.date_to;
  const scope = {
    isAudit,
    companyIds: [...companyIds].map(Number).sort((a, b) => a - b),
    taxUnitId: ret?.tax_unit_id ?? null,
    from: from ?? '',
    to: to ?? '',
  };
  const checks = [];

  // 1. Bank Matching
  const unreconciledBank = search(db, 'account.bank.statement.line').filter(
    (l) => l.active !== false
      && l.state !== 'reconciled'
      && l.is_reconciled !== true
      && companySet.has(l.company_id ?? 1)
      && (!from || (l.date && l.date >= from))
      && (!to || (l.date && l.date <= to)),
  );
  checks.push({
    name: 'Bank Matching',
    status: unreconciledBank.length === 0 ? 'passed' : (isAudit ? 'failed' : 'warning'),
    evidence_key: checkEvidenceKey(scope, 'Bank Matching', {
      lines: unreconciledBank
        .map((l) => [l.id, round(Number(l.amount) || 0)])
        .sort((a, b) => compareStable(a[0], b[0])),
    }),
    ...(unreconciledBank.length === 0
      ? { message: 'All bank statement lines are matched' }
      : { message: '{count} unreconciled bank statement line(s) found', params: { count: unreconciledBank.length } }),
  });

  // 2. Bill attachments
  const billsWithoutAttachment = search(db, 'account.move').filter(
    (m) => m.state === 'posted'
      && m.active !== false
      && m.move_type === 'in_invoice'
      && companySet.has(m.company_id ?? 1)
      && (!from || moveDate(m) >= from)
      && (!to || moveDate(m) <= to)
      && !hasMoveAttachment(db, m),
  );
  checks.push({
    name: 'Bill attachments',
    status: billsWithoutAttachment.length === 0 ? 'passed' : 'failed',
    evidence_key: checkEvidenceKey(scope, 'Bill attachments', {
      ids: billsWithoutAttachment.map((m) => m.id).sort(compareStable),
    }),
    ...(billsWithoutAttachment.length === 0
      ? { message: 'All posted vendor bills have attachments' }
      : { message: '{count} posted vendor bill(s) without attachment', params: { count: billsWithoutAttachment.length } }),
  });

  // 3. Company data (company VAT and country resolved to a real res.country)
  const missingCompanyDetails = [];
  const missingCompanyData = companyIds.filter((cid) => {
    const comp = read(db, 'res.company', cid);
    const hasVat = Boolean(String(comp?.vat ?? '').trim());
    const hasCountry = Boolean(companyFiscalCountryId(db, comp));
    if (!comp || !hasVat || !hasCountry) {
      missingCompanyDetails.push([cid, Boolean(comp), hasVat, hasCountry]);
      return true;
    }
    return false;
  });
  checks.push({
    name: 'Company data',
    status: missingCompanyData.length === 0 ? 'passed' : 'failed',
    evidence_key: checkEvidenceKey(scope, 'Company data', {
      missing: missingCompanyDetails.sort((a, b) => compareStable(a[0], b[0])),
    }),
    ...(missingCompanyData.length === 0
      ? { message: 'Company VAT and country are set' }
      : { message: '{count} company(ies) missing VAT or country', params: { count: missingCompanyData.length } }),
  });

  // 4. Draft entries check
  const drafts = search(db, 'account.move').filter((m) => {
    if (m.state !== 'draft' || m.active === false) return false;
    if (!companySet.has(m.company_id ?? 1)) return false;
    const d = !isAudit ? (m.taxable_supply_date || moveDate(m)) : moveDate(m);
    return (!from || d >= from) && (!to || d <= to);
  });
  checks.push({
    name: 'Draft Entries',
    status: drafts.length === 0 ? 'passed' : 'warning',
    evidence_key: checkEvidenceKey(scope, 'Draft Entries', {
      ids: drafts.map((m) => m.id).sort(compareStable),
    }),
    ...(drafts.length === 0
      ? { message: 'No draft entries in the period' }
      : { message: '{count} draft entries found', params: { count: drafts.length } }),
  });

  // 5. No negative amount in VAT report (for VAT returns, monetary columns only)
  if (!isAudit) {
    let negCount = 0;
    let negEvidence;
    const customReport = resolveReturnCustomReport(db, ret);
    if (customReport) {
      const sections = evaluateReturnCustomReport(db, customReport, { from, to }, companyIds);
      const negativeLines = [];
      for (const sec of sections) {
        const secId = sec.effectiveReport?.id ?? sec.section?.id ?? customReport.id;
        for (const row of sec.data.rows ?? []) {
          const rowNegs = [];
          (row.values ?? []).forEach((v, idx) => {
            const figureType = sec.data.columnMeta?.[idx]?.figure_type ?? 'monetary';
            if (figureType === 'monetary' && v != null && v !== '' && Number.isFinite(Number(v)) && Number(v) < 0) {
              rowNegs.push([idx, round(Number(v))]);
            }
          });
          if (rowNegs.length) {
            negCount += 1;
            negativeLines.push([secId, row.id ?? row.code ?? row.name ?? '', rowNegs]);
          }
        }
      }
      negativeLines.sort((a, b) => compareStable(a[0], b[0]) || compareStable(a[1], b[1]));
      negEvidence = { reportId: customReport.id, negativeLines };
    } else {
      const { boxes } = taxReturnBoxes(db, ret);
      const negBoxes = boxes.filter((b) => b.kind !== 'total' && (Number(b.base) < 0 || Number(b.tax) < 0));
      negCount = negBoxes.length;
      negEvidence = {
        template: ret?.tax_return_template ?? 'generic',
        boxes: negBoxes
          .map((b) => [b.code ?? b.label ?? '', round(Number(b.base) || 0), round(Number(b.tax) || 0)])
          .sort((a, b) => compareStable(a[0], b[0])),
      };
    }
    checks.push({
      name: 'No negative amount in VAT report',
      status: negCount === 0 ? 'passed' : 'failed',
      evidence_key: checkEvidenceKey(scope, 'No negative amount in VAT report', negEvidence),
      ...(negCount === 0
        ? { message: 'No negative amounts in VAT report' }
        : { message: '{count} negative amount line(s) in VAT report', params: { count: negCount } }),
    });
  }

  // 6. Taxes and countries matching
  const mismatchedTaxes = new Set();
  const mismatchedDetails = [];
  for (const cid of companyIds) {
    const comp = read(db, 'res.company', cid);
    const fiscalCountryId = companyFiscalCountryId(db, comp);
    if (!fiscalCountryId) continue;
    const usedTaxIds = new Set();
    for (const item of taxItems(db, { from, to, company_id: cid })) {
      if (item.tax_id) usedTaxIds.add(Number(item.tax_id));
    }
    for (const m of search(db, 'account.move')) {
      if (m.state !== 'posted' || m.active === false || (m.company_id ?? 1) !== cid) continue;
      const d = !isAudit ? (m.taxable_supply_date || moveDate(m)) : moveDate(m);
      if ((from && d < from) || (to && d > to)) continue;
      for (const l of [...(m.invoice_line_ids ?? []), ...(m.line_ids ?? [])]) {
        for (const tid of lineTaxIds(l)) usedTaxIds.add(tid);
      }
    }
    for (const taxId of usedTaxIds) {
      const tax = read(db, 'account.tax', taxId);
      if (!tax) continue;
      const taxCountryId = (tax.country_id != null && tax.country_id !== false && tax.country_id !== '')
        ? countryIdFor(db, tax.country_id)
        : countryIdFor(db, tax.country);
      if (taxCountryId && taxCountryId !== fiscalCountryId) {
        const key = `${cid}:${taxId}`;
        if (!mismatchedTaxes.has(key)) {
          mismatchedTaxes.add(key);
          mismatchedDetails.push([cid, taxId, taxCountryId, fiscalCountryId]);
        }
      }
    }
  }
  checks.push({
    name: 'Taxes and countries matching',
    status: mismatchedTaxes.size === 0 ? 'passed' : 'failed',
    evidence_key: checkEvidenceKey(scope, 'Taxes and countries matching', {
      mismatches: mismatchedDetails.sort((a, b) => compareStable(a[0], b[0]) || compareStable(a[1], b[1])),
    }),
    ...(mismatchedTaxes.size === 0
      ? { message: 'All taxes used match the company fiscal country' }
      : { message: '{count} tax(es) used with a different country than the company fiscal country', params: { count: mismatchedTaxes.size } }),
  });

  if (isAudit) {
    // Balanced journal entries check
    const postedMoves = search(db, 'account.move').filter(
      (m) => m.state === 'posted'
        && (!from || moveDate(m) >= from)
        && (!to || moveDate(m) <= to)
        && companySet.has(m.company_id ?? 1),
    );
    const unbalancedEvidence = [];
    const unbalanced = postedMoves.filter((m) => {
      const sumDebit = (m.line_ids ?? []).reduce((s, l) => s + (Number(l.debit) || 0), 0);
      const sumCredit = (m.line_ids ?? []).reduce((s, l) => s + (Number(l.credit) || 0), 0);
      const diff = round(sumDebit - sumCredit);
      if (diff !== 0) {
        unbalancedEvidence.push([m.id, diff]);
        return true;
      }
      return false;
    });
    checks.push({
      name: 'Balanced Entries',
      status: unbalanced.length === 0 ? 'passed' : 'failed',
      evidence_key: checkEvidenceKey(scope, 'Balanced Entries', {
        entries: unbalancedEvidence.sort((a, b) => compareStable(a[0], b[0])),
      }),
      ...(unbalanced.length === 0
        ? { message: 'All journal entries are balanced' }
        : { message: '{count} unbalanced entries found', params: { count: unbalanced.length } }),
    });

    // Inalterability hash chain check
    const corrupted = companyIds.flatMap((cid) => checkInalterability(db, { companyId: cid })).filter((r) => r.status !== 'ok');
    checks.push({
      name: 'Data Inalterability',
      status: corrupted.length === 0 ? 'passed' : 'failed',
      evidence_key: checkEvidenceKey(scope, 'Data Inalterability', {
        issues: corrupted
          .map((c) => [c.company_id ?? 1, c.journal_id, c.status, c.corrupted_move?.id ?? null, c.last_move ?? null])
          .sort((a, b) => compareStable(a[0], b[0]) || compareStable(a[1], b[1])),
      }),
      ...(corrupted.length === 0
        ? { message: 'All journal hash chains are valid' }
        : { message: 'Hash chain issues in {journals}', params: { journals: corrupted.map((c) => c.journal_name).join(', ') } }),
    });
  }

  return checks.map((c) => ({ ...c, review_status: defaultCheckReviewStatus(c.status) }));
}

/** Compute audit verification checks for an audit return. */
export function computeAuditChecks(db, ret) {
  return computeReturnChecks(db, ret, { forceAudit: true });
}

const hasAnomalyCheck = (checks = []) => checks.some(
  (c) => (c?.review_status ?? defaultCheckReviewStatus(c?.status)) === 'anomaly',
);

function evaluateReturnChecksForTransition(db, ret, storedChecks = ret?.checks) {
  const computed = mergeCheckReviewStatuses(computeReturnChecks(db, ret), storedChecks);
  const autoNames = new Set(computed.map((c) => c.name));
  const extra = (Array.isArray(storedChecks) ? storedChecks : [])
    .filter((c) => c && !autoNames.has(c.name))
    .map((c) => (c.review_status == null ? { ...c, review_status: defaultCheckReviewStatus(c.status) } : c));
  return [...computed, ...extra];
}

/** Recompute and store checks on an account.return record while keeping review statuses on unchanged checks. */
export function refreshReturnChecks(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  return write(db, 'account.return', ret.id, {
    checks: mergeCheckReviewStatuses(computeReturnChecks(db, ret), ret.checks),
  });
}

/** Set review_status ('reviewed' or 'supervised') on a single check line of a return. */
export function setReturnCheckReviewStatus(db, returnId, checkIndex, reviewStatus, ctx = undefined) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  if (!['reviewed', 'supervised'].includes(reviewStatus)) {
    throw new Error('Invalid check review status');
  }
  if (reviewStatus === 'supervised' && !isAccountingManager(ctx)) {
    throw new Error('Only accounting managers can supervise checks');
  }
  const checks = Array.isArray(ret.checks) ? ret.checks : [];
  if (!Number.isInteger(checkIndex) || checkIndex < 0 || checkIndex >= checks.length) {
    throw new Error('Check line not found');
  }
  const nextChecks = checks.map((c, idx) => (idx === checkIndex ? { ...c, review_status: reviewStatus } : c));
  return write(db, 'account.return', ret.id, { checks: nextChecks }, ctx);
}

export const AUDIT_CYCLES_SEED = [
  { name: 'Regulatory compliance', code: 'regulatory_compliance' },
  { name: 'Treasury and financing', code: 'treasury_financing' },
  { name: 'Purchases', code: 'purchases' },
  { name: 'Operating expenses', code: 'operating_expenses' },
  { name: 'Sales', code: 'sales' },
  { name: 'Inventory', code: 'inventory' },
  { name: 'Fixed assets', code: 'fixed_assets' },
  { name: 'Payroll', code: 'payroll' },
  { name: 'Government', code: 'state' },
  { name: 'Equity', code: 'equity' },
  { name: 'Others', code: 'other' },
];

/** Idempotently seed the standard Odoo 20 audit cycles. */
export function ensureAuditCycles(db) {
  let next = db;
  const existingCodes = new Set((next.records?.['account.return.audit.cycle'] ?? []).map((c) => c.code));
  for (const cycle of AUDIT_CYCLES_SEED) {
    if (!existingCodes.has(cycle.code)) {
      next = create(next, 'account.return.audit.cycle', cycle).db;
      existingCodes.add(cycle.code);
    }
  }
  return next;
}

const auditBalanceCountCache = new WeakMap();

/** Count accounts with non-zero balance in the audit report (including opening balances) and how many are reviewed or supervised. */
export function auditBalanceCounts(db, ret) {
  if (!ret || !isAuditReturn(ret, db) || !ret.date_from || !ret.date_to) {
    return { total: 0, completed: 0 };
  }
  const companyId = ret.company_id ?? 1;
  const cacheKey = `${ret.id ?? ''}:${ret.type_id ?? ''}:${ret.date_from}:${ret.date_to}:${companyId}`;
  const recordsCache = db?.records ? auditBalanceCountCache.get(db.records) : null;
  if (recordsCache?.has(cacheKey)) return recordsCache.get(cacheKey);

  const type = ret.type_id ? read(db, 'account.return.type', ret.type_id) : null;
  const custom = type?.report_id ? read(db, 'account.report', type.report_id) : null;
  const report = (custom && custom.active !== false && isReportAvailable(db, custom, companyId))
    ? custom
    : findStatementReport(db, 'balance', companyId);

  const balancedAccountIds = new Set();
  if (report) {
    const allowedIds = Array.isArray(db?.settings?.allowed_company_ids)
      ? [...new Set([...db.settings.allowed_company_ids.map(Number), companyId])]
      : [companyId];
    const evalDb = {
      ...db,
      settings: { ...db.settings, current_company_id: companyId, allowed_company_ids: allowedIds },
    };
    const activeReports = (evalDb.records?.['account.report'] ?? []).filter((r) => r.active !== false);
    const sections = report.use_sections
      ? (report.section_report_ids ?? []).map((secId) => activeReports.find((r) => r.id === secId)).filter(Boolean)
      : [];
    const targets = sections.length > 0 ? sections : [null];
    for (const section of targets) {
      const { effectiveReport, effectiveColumns } = resolveCompositeSectionTarget(evalDb, report, section);
      const period = { from: effectiveReport.filter_date_range === false ? '' : ret.date_from, to: ret.date_to };
      const data = compareConfigurableReport(
        evalDb,
        effectiveReport,
        [{ ...period, label: '' }],
        period,
        null,
        {
          companyIds: [companyId],
          includeUnposted: false,
          hideZeroLines: effectiveReport.filter_hide_0_lines === 'by_default',
          includeZeroRows: false,
          reportColumns: effectiveColumns,
          parentReportId: report.id,
          parentKind: report.kind,
        },
      );
      for (const row of data.rows ?? []) {
        for (const accRow of row.accountRows ?? []) {
          if (accRow.account?.id && (accRow.values ?? []).some((v) => round(Number(v) || 0) !== 0)) {
            balancedAccountIds.add(accRow.account.id);
          }
        }
      }
    }
  } else {
    for (const cid of safeReturnCompanies(db, ret)) {
      const balancesByAccount = new Map();
      for (const line of journalItems(db, { to: ret.date_to, company_id: cid })) {
        const net = (Number(line.debit) || 0) - (Number(line.credit) || 0);
        balancesByAccount.set(line.account_id, (balancesByAccount.get(line.account_id) ?? 0) + net);
      }
      for (const [accId, bal] of balancesByAccount) {
        if (round(bal) !== 0) balancedAccountIds.add(accId);
      }
    }
  }

  const total = balancedAccountIds.size;
  let completed = 0;
  if (total && ret.id != null) {
    const completedIds = new Set();
    for (const row of db?.records?.['account.audit.account.status'] ?? []) {
      if (row.audit_id === ret.id && balancedAccountIds.has(row.account_id) && ['reviewed', 'supervised'].includes(row.status)) {
        completedIds.add(row.account_id);
      }
    }
    completed = completedIds.size;
  }
  const counts = { total, completed };
  if (db?.records) {
    const nextCache = recordsCache ?? new Map();
    nextCache.set(cacheKey, counts);
    auditBalanceCountCache.set(db.records, nextCache);
  }
  return counts;
}

/** Create or update the audit status row for `(auditId, accountId)`. */
export function setAccountAuditStatus(db, auditId, accountId, status, ctx = undefined) {
  const audit = read(db, 'account.return', auditId);
  if (!audit) throw new Error('Tax return not found');
  const existing = (db.records?.['account.audit.account.status'] ?? []).find(
    (s) => s.audit_id === auditId && s.account_id === accountId,
  );
  if (existing) {
    return write(db, 'account.audit.account.status', existing.id, { status }, ctx);
  }
  return create(db, 'account.audit.account.status', {
    audit_id: auditId,
    account_id: accountId,
    status,
    company_id: audit.company_id ?? 1,
  }, ctx).db;
}

/** Own-period tax payable for a non-audit return, before carry-over and advance payments. */
export function computePeriodAmountToPay(db, ret) {
  if (!ret || isAuditReturn(ret, db) || !ret.date_from || !ret.date_to) return 0;
  try {
    const validTaxUnit = ret.tax_unit_id && read(db, 'account.tax.unit', ret.tax_unit_id);
    return taxReport(db, {
      from: ret.date_from,
      to: ret.date_to,
      company_id: ret.company_id ?? 1,
      ...(validTaxUnit ? { tax_unit_id: ret.tax_unit_id } : {}),
    }).payable;
  } catch {
    return 0;
  }
}

function resolveCompanyAdvanceAccountId(db, type) {
  if (!type?.advance_tax_payment_account_id) return null;
  const acc = read(db, 'account.account', type.advance_tax_payment_account_id);
  if (!acc) return null;
  const cid = getActiveCompany() ?? type.company_id ?? db?.settings?.current_company_id ?? 1;
  return accountInCompany(acc, cid) ? acc.id : null;
}

/** Mark a submitted tax return in the payment step as completed without a payment (paid externally). */
export function markReturnAsCompleted(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  if (isAuditReturn(ret, db)) throw new Error('Only tax returns can be marked as completed');
  if (ret.state !== 'submitted') {
    throw new Error('Only submitted tax returns in the payment step can be marked as completed');
  }
  return write(db, 'account.return', ret.id, { is_completed: true });
}

function formatExportCellValue(value, col) {
  if (value == null || value === '') return '';
  return formatReportColumnValue(value, col ?? { figure_type: 'monetary' }, {
    lang: uiLang,
    formatMonetary: (num) => round(num).toFixed(2),
  });
}

export function xlsxColumnTypeFor(col) {
  const figureType = col?.figure_type ?? 'monetary';
  return ['monetary', 'integer', 'float'].includes(figureType) ? 'number' : 'text';
}

/** Return XLSX column types for one evaluated custom report section (`['text', ...columns]`). */
export function sectionXlsxColumnTypes(data) {
  return [
    'text',
    ...(data?.columnMeta
      ? data.columnMeta.map(xlsxColumnTypeFor)
      : (data?.headers ?? []).map(() => 'number')),
  ];
}

/** Build 2D rows and per-cell types for "Export All" XLSX (report lines + checks). */
export function buildReturnAllXlsxRows(db, ret) {
  const current = ret?.id ? (read(db, 'account.return', ret.id) ?? ret) : ret;
  const isAudit = isAuditReturn(current, db);
  const rows = [];
  const cellTypes = [];
  let columnTypes = ['text', 'text', 'text', 'text'];

  if (!isAudit && current?.date_from && current?.date_to) {
    const customReport = resolveReturnCustomReport(db, current);
    if (customReport) {
      const companyIds = safeReturnCompanies(db, current);
      const sections = evaluateReturnCustomReport(db, customReport, { from: current.date_from, to: current.date_to }, companyIds);
      sections.forEach((sec, secIdx) => {
        if (secIdx > 0) {
          rows.push([]);
          cellTypes.push([]);
        }
        const headerLabel = sections.length > 1 ? (sec.section?.name ?? customReport.name) : 'Report Lines';
        const headerRow = [t(headerLabel), ...(sec.data.headers ?? []).map((h) => t(h))];
        const secColTypes = sectionXlsxColumnTypes(sec.data);
        rows.push(headerRow);
        cellTypes.push(headerRow.map(() => 'text'));
        for (const line of sec.data.rows ?? []) {
          const indent = '  '.repeat(Math.max(0, Number(line.depth) || 0));
          const dataRow = [
            `${indent}${t(line.name)}`,
            ...(line.values ?? []).map((v, vIdx) => formatExportCellValue(v, sec.data.columnMeta?.[vIdx])),
          ];
          rows.push(dataRow);
          cellTypes.push(dataRow.map((_, cIdx) => secColTypes[cIdx] ?? 'text'));
        }
      });
      columnTypes = sectionXlsxColumnTypes(sections[0]?.data);
    } else {
      const { boxes } = taxReturnBoxes(db, current);
      const adjusted = boxes.some((b) => b.adjustment !== undefined);
      const boxHeader = [t('Box Code'), t('Label'), t('Base'), t('Tax'), ...(adjusted ? [t('Adjustment')] : [])];
      rows.push(boxHeader);
      cellTypes.push(boxHeader.map(() => 'text'));
      columnTypes = ['text', 'text', 'number', 'number', ...(adjusted ? ['number'] : [])];
      for (const b of boxes) {
        rows.push([b.code, t(b.label), round(b.base).toFixed(2), round(b.tax).toFixed(2), ...(adjusted ? [b.adjustment === undefined ? '' : round(b.adjustment).toFixed(2)] : [])]);
        cellTypes.push(columnTypes);
      }
    }
    rows.push([]);
    cellTypes.push([]);
  }

  const checkHeader = [t('Check'), t('Status'), t('Review Status'), t('Details')];
  rows.push(checkHeader);
  cellTypes.push(checkHeader.map(() => 'text'));
  const statusLabels = { passed: 'Passed', failed: 'Failed', warning: 'Warning', pending: 'Pending' };
  const reviewLabels = Object.fromEntries(CHECK_REVIEW_STATUSES);
  for (const chk of current?.checks ?? []) {
    const rev = chk.review_status ?? defaultCheckReviewStatus(chk.status);
    rows.push([
      t(chk.name ?? ''),
      t(statusLabels[chk.status] ?? chk.status ?? ''),
      t(reviewLabels[rev] ?? rev ?? ''),
      formatCheckMessage(chk),
    ]);
    cellTypes.push(['text', 'text', 'text', 'text']);
  }
  return { rows, cellTypes, columnTypes };
}

/** Export a tax or audit return's report lines and checks as an XLSX download. */
export function exportReturnAllXlsx(db, ret) {
  const current = ret?.id ? (read(db, 'account.return', ret.id) ?? ret) : ret;
  const safeBase = String(current?.name || 'tax-return').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const { rows, cellTypes } = buildReturnAllXlsxRows(db, current);
  const company = current?.company_id != null ? read(db, 'res.company', current.company_id) : null;
  const negativeFormat = company?.account_reports_negative_format === 'parentheses' ? 'parentheses' : 'minus';
  return downloadXlsx(`${safeBase}.xlsx`, rows, { sheetName: safeBase, cellTypes, negativeFormat });
}

/** Ensure a VAT return type exists for each company, matching its periodicity setting. */
export function ensureReturnTypes(db) {
  let next = db;
  const companies = next.records?.['res.company'] ?? [];

  for (const company of companies) {
    const rawPer = company.tax_periodicity || company.account_tax_periodicity;
    const periodicity = ['quarterly', 'trimester'].includes(rawPer) ? 'trimester' : ['semester', 'year'].includes(rawPer) ? rawPer : 'monthly';
    const startDate = company.tax_start_date || company.fiscalyear_start_date || null;

    const existing = (next.records?.['account.return.type'] ?? []).find((t) => (t.company_id ?? 1) === company.id && t.name === 'VAT Return');
    if (existing) {
      const updates = {};
      if (existing.deadline_periodicity !== periodicity) {
        updates.deadline_periodicity = periodicity;
      }
      if (existing.deadline_start_date !== startDate) {
        updates.deadline_start_date = startDate;
      }
      if (Object.keys(updates).length > 0) {
        next = write(next, 'account.return.type', existing.id, updates);
      }
    } else {
      const made = create(next, 'account.return.type', {
        name: 'VAT Return',
        category: 'account_return',
        states_workflow: 'generic_state_review_submit',
        deadline_periodicity: periodicity,
        deadline_start_date: startDate,
        deadline_days_delay: 20,
        auto_generate: true,
        company_id: company.id,
      });
      next = made.db;
    }
  }

  return next;
}

/** Ensure an audit return type exists for the given company. */
export function ensureAuditReturnType(db, companyId = 1) {
  const currentTypes = db.records?.['account.return.type'] ?? [];
  const existingAudit = currentTypes.find((t) => (t.company_id ?? 1) === companyId && t.category === 'audit');
  if (existingAudit) return { db, typeId: existingAudit.id };
  const made = create(db, 'account.return.type', {
    name: 'Audit File',
    category: 'audit',
    states_workflow: 'generic_state_review_submit',
    deadline_periodicity: 'year',
    deadline_days_delay: 0,
    auto_generate: false,
    company_id: companyId,
  });
  return { db: made.db, typeId: made.id };
}

/** Calculate inclusive end date of a month (YYYY-MM-DD). */
function monthEnd(year, month) {
  const d = new Date(year, month, 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Step through periods from `startDate` up to `atDate` (honoring start day and historical periods). */
export function periodsUpTo(periodicity = 'monthly', startDate = `${today().slice(0, 4)}-01-01`, atDate = today()) {
  const periods = [];
  const [, startM] = startDate.split('-').map(Number);
  const monthsStep = periodicity === 'year' ? 12 : periodicity === 'semester' ? 6 : periodicity === 'trimester' ? 3 : 1;

  let [y, m] = startDate.slice(0, 7).split('-').map(Number);
  let isFirst = true;

  while (true) {
    let from;
    let endMonth;
    if (isFirst) {
      from = startDate;
      if (periodicity === 'trimester') {
        endMonth = Math.floor((startM - 1) / 3) * 3 + 3;
      } else if (periodicity === 'semester') {
        endMonth = startM <= 6 ? 6 : 12;
      } else if (periodicity === 'year') {
        endMonth = 12;
      } else {
        endMonth = startM;
      }
      isFirst = false;
    } else {
      from = `${y}-${String(m).padStart(2, '0')}-01`;
      endMonth = m + monthsStep - 1;
    }

    if (from > atDate) break;
    const to = monthEnd(y, endMonth);
    periods.push({ from, to });

    m = endMonth + 1;
    if (m > 12) {
      y += Math.floor((m - 1) / 12);
      m = ((m - 1) % 12) + 1;
    }
  }
  return periods;
}

/** Derive the first complete period from the company's earliest accounting activity when no start was configured. */
function historicalStart(db, companyId, periodicity, atDate) {
  const earliest = (db.records['account.move'] ?? [])
    .filter((move) => move.state !== 'cancel' && (move.company_id ?? 1) === companyId)
    .map(moveDate)
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= atDate)
    .sort()[0];
  if (!earliest) return `${atDate.slice(0, 4)}-01-01`;
  const [year, month] = earliest.split('-').map(Number);
  const step = periodicity === 'year' ? 12 : periodicity === 'semester' ? 6 : periodicity === 'trimester' ? 3 : 1;
  const firstMonth = Math.floor((month - 1) / step) * step + 1;
  return `${year}-${String(firstMonth).padStart(2, '0')}-01`;
}

/** Remove already covered dates from a planned period, preserving uncovered contiguous intervals. */
function uncoveredPeriods(period, covered) {
  let cursor = period.from;
  const gaps = [];
  for (const existing of covered) {
    if (existing.date_to < cursor) continue;
    if (existing.date_from > period.to) break;
    if (existing.date_from > cursor) gaps.push({ from: cursor, to: addDays(existing.date_from, -1) });
    if (existing.date_to >= cursor) cursor = addDays(existing.date_to, 1);
    if (cursor > period.to) break;
  }
  if (cursor <= period.to) gaps.push({ from: cursor, to: period.to });
  return gaps;
}

/** Build the canonical tax return name from return type name, date from, and date to. */
export function formatTaxReturnName(typeName, dateFrom, dateTo) {
  if (typeName && dateFrom && dateTo) return `${typeName} (${dateFrom} - ${dateTo})`;
  return typeName || '';
}

/** Compute the tax-return reminder due date in the month following `dateTo` using `reminderDay` (1-28). */
export function taxReturnReminderDeadline(dateTo, reminderDay) {
  const [year, month] = String(dateTo).split('-').map(Number);
  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;
  return `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(reminderDay).padStart(2, '0')}`;
}

function taxReturnReminderAssignee(db, companyId) {
  const cid = companyId ?? 1;
  const employees = (db.records?.['hr.employee'] ?? []).filter((e) => e.active !== false && (e.company_id ?? 1) === cid);
  if (!employees.length) return null;
  const deptName = (e) => (e.department_id ? read(db, 'hr.department', e.department_id)?.name ?? '' : '');
  const isAccountingOwner = (e) => /account|finance|tax|audit|bookkeep/i.test(`${e.job_title ?? ''} ${deptName(e)}`);
  return (
    employees.find((e) => isAccountingOwner(e) && e.user_login)
    ?? employees.find(isAccountingOwner)
    ?? employees.find((e) => e.user_login)
    ?? employees[0]
  ).id;
}

/** Create missing returns for each period up to today for return type `typeId`. */
export function generateReturns(db, typeId) {
  let nextDb = ensureReturnTypes(db);
  const type = read(nextDb, 'account.return.type', typeId);
  if (!type) throw new Error('Return type not found');
  const companyId = type.company_id ?? 1;
  const company = read(nextDb, 'res.company', companyId);
  const reminderDay = Number.isInteger(company?.account_return_reminder_day)
    && company.account_return_reminder_day >= 1
    && company.account_return_reminder_day <= 28
    ? company.account_return_reminder_day
    : null;
  const periodicity = type.deadline_periodicity || 'monthly';
  const atDate = today();
  const start = type.deadline_start_date || historicalStart(nextDb, companyId, periodicity, atDate);
  const periods = periodsUpTo(periodicity, start, atDate);

  // Archived and submitted returns still cover their dates; never recreate or overlap them.
  const existing = (nextDb.records['account.return'] ?? [])
    .filter((r) => r.type_id === typeId && (r.company_id ?? 1) === companyId && r.date_from && r.date_to)
    .sort((a, b) => a.date_from.localeCompare(b.date_from));
  const missing = periods.flatMap((period) => uncoveredPeriods(period, existing)).filter((period) => period.from <= atDate);

  const created = [];
  for (const p of missing) {
    const isAudit = type.category === 'audit';
    const rep = isAudit ? { payable: 0 } : taxReport(nextDb, { from: p.from, to: p.to, company_id: companyId });
    const toPay = rep.payable;
    const deadline = !isAudit && reminderDay
      ? taxReturnReminderDeadline(p.to, reminderDay)
      : addDays(p.to, type.deadline_days_delay ?? 0);
    const name = formatTaxReturnName(type.name, p.from, p.to);

    const res = create(nextDb, 'account.return', {
      name,
      name_auto: true,
      type_id: typeId,
      date_from: p.from,
      date_to: p.to,
      company_id: companyId,
      state: 'new',
      ...(isAudit ? { audit_status: 'ongoing' } : {}),
      date_deadline: deadline,
      date_lock: null,
      date_submission: null,
      total_amount_to_pay: toPay,
      closing_move_ids: [],
      closing_advance_account_id: null,
      closing_advance_amount: 0,
      closing_advance_snapshot: null,
      is_completed: false,
      attachment_ids: [],
      ...(isAudit ? { checks: computeAuditChecks(nextDb, { date_from: p.from, date_to: p.to, company_id: companyId }) } : {}),
    });
    nextDb = res.db;
    if (!isAudit && reminderDay) {
      const assignee = taxReturnReminderAssignee(nextDb, companyId);
      nextDb = create(nextDb, 'mail.activity', {
        res_model: 'account.return',
        res_id: res.id,
        res_name: name,
        activity_type: 'todo',
        summary: `Tax Return: ${name}`,
        date_deadline: deadline,
        user_id: assignee,
        company_id: companyId,
        is_tax_return_reminder: true,
      }).db;
    }
    created.push(read(nextDb, 'account.return', res.id));
  }

  return { db: nextDb, created };
}

/** Why a grid-template return (VAT201) is incomplete: booked tax on no tax or adjustment box; null when complete. */
function returnBoxesIncompleteError(db, ret) {
  const { totals } = taxReturnBoxes(db, ret);
  return totals.unreported
    ? `Booked tax of ${round(totals.unreported).toFixed(2)} is on no return box; fix the taxes or tax grids of those journal items before exporting`
    : null;
}

function assertReturnBoxesComplete(db, ret) {
  const error = returnBoxesIncompleteError(db, ret);
  if (error) throw new Error(error);
}

/** Review a draft return: checks for anomalies, draft entries, and unbalanced tax accounts. */

export function reviewReturn(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  if (ret.state !== 'new') {
    throw new Error(`Cannot review a tax return in state ${ret.state}`);
  }
  const checks = evaluateReturnChecksForTransition(db, ret);
  validateTaxReturnPeriod(db, ret);
  assertReturnBoxesComplete(db, ret);
  if (hasAnomalyCheck(checks)) {
    throw new Error('Resolve or approve all anomaly checks before validating the return');
  }

  return write(db, 'account.return', ret.id, {
    state: 'reviewed',
    checks,
    total_amount_to_pay: closableTaxPayable(db, ret),
  });
}

/** Submit a tax return: re-validates anomalies, posts closing move, locks period, updates date_lock. */
export function submitReturn(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  const type = read(db, 'account.return.type', ret.type_id);
  const workflow = type?.states_workflow ?? 'generic_state_review_submit';

  let currentDb = db;
  if (workflow === 'generic_state_review_submit') {
    if (ret.state !== 'reviewed') {
      throw new Error(`Cannot submit a return in status "${ret.state}"; review it first`);
    }
  } else {
    if (!['new', 'reviewed'].includes(ret.state)) {
      throw new Error(`Cannot submit a return in status "${ret.state}"`);
    }
    if (ret.state === 'new') {
      currentDb = reviewReturn(currentDb, returnId);
    }
  }

  const currentRet = read(currentDb, 'account.return', returnId);
  const checks = evaluateReturnChecksForTransition(currentDb, currentRet);
  validateTaxReturnPeriod(currentDb, currentRet);
  assertReturnBoxesComplete(currentDb, currentRet);
  if (hasAnomalyCheck(checks)) {
    throw new Error('Resolve or approve all anomaly checks before validating the return');
  }
  const closing = postTaxReturnClosing(currentDb, currentRet.id);
  let nextDb = closing.db;
  const moveIds = closing.ids;
  const finalPayable = closing.payable;

  nextDb = write(nextDb, 'account.return', currentRet.id, {
    state: 'submitted',
    checks,
    date_lock: currentRet.date_to,
    date_submission: today(),
    total_amount_to_pay: finalPayable,
    closing_move_ids: moveIds,
    closing_advance_account_id: closing.mainAdvanceAccountId ?? null,
    closing_advance_amount: closing.mainAdvanceAmount ?? 0,
    closing_advance_snapshot: closing.advanceSnapshot ?? null,
    is_completed: false,
  });

  for (const act of nextDb.records?.['mail.activity'] ?? []) {
    if (act.res_model === 'account.return' && act.res_id === currentRet.id && act.is_tax_return_reminder === true && !act.done) {
      nextDb = write(nextDb, 'mail.activity', act.id, { done: true, date_done: today() });
    }
  }

  return syncTaxLockDate(nextDb, currentRet);
}

function moveLinesMatch(move, expectedLines) {
  const norm = (line) => {
    const net = round((Number(line.debit) || 0) - (Number(line.credit) || 0));
    return `${line.account_id}:${line.partner_id ?? ''}:${Math.max(0, net)}:${Math.max(0, -net)}`;
  };
  const exp = expectedLines.map(norm).sort();
  const act = (move.line_ids ?? []).map(norm).sort();
  return JSON.stringify(act) === JSON.stringify(exp);
}

/** Pay a submitted tax return: registers outbound payment or inbound refund to payment_partner_id. */
export function payReturn(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  const type = read(db, 'account.return.type', ret.type_id);
  const workflow = type?.states_workflow ?? 'generic_state_review_submit';

  if (workflow === 'generic_state_only_pay') {
    if (!['new', 'reviewed', 'submitted'].includes(ret.state)) {
      throw new Error(`Cannot pay a tax return in state ${ret.state}`);
    }
    if (ret.state !== 'submitted') return payReturn(submitReturn(db, returnId), returnId);
  } else {
    if (ret.state !== 'submitted') {
      throw new Error(`Cannot pay a tax return in state ${ret.state}`);
    }
  }

  if (ret.is_completed) {
    throw new Error('Tax return is already completed');
  }
  let nextDb = db;
  const paymentIds = [];

  if (ret.tax_unit_id) {
    const { mainCompanyId, mainSpec, destinationAccount, netPayable, entries } = taxUnitSettlementSpec(nextDb, ret);
    const settlementDate = today();
    if (netPayable !== 0) {
      const inbound = netPayable < 0;
      const bankId = !inbound && type?.payment_partner_bank_id
        ? resolveAndValidateRecipientBank(nextDb, mainSpec.partner, type.payment_partner_bank_id, { companyId: mainCompanyId })
        : null;
      const created = create(nextDb, 'account.payment', {
        partner_id: mainSpec.partner,
        ...(bankId ? { partner_bank_id: bankId } : {}),
        partner_type: 'supplier',
        payment_type: inbound ? 'inbound' : 'outbound',
        amount: Math.abs(netPayable),
        date: today(),
        memo: inbound ? `Tax Return Refund: ${ret.name}` : `Tax Return Payment: ${ret.name}`,
        company_id: mainCompanyId,
        state: 'draft',
        destination_account_id: destinationAccount.id,
        destination_account_code: destinationAccount.code,
      });
      nextDb = postPayment(created.db, read(created.db, 'account.payment', created.id));
      nextDb = write(nextDb, 'account.payment', created.id, {
        is_tax_payment: true,
        return_id: ret.id,
      });
      paymentIds.push(created.id);
    }
    for (const entry of entries) {
      const journal = resolveDocumentJournal(nextDb, { move_type: 'entry', company_id: entry.companyId }, { required: true });
      nextDb = postEntry(nextDb, {
        journal: journal.code,
        journal_id: journal.id,
        date: settlementDate,
        ref: `Tax Unit Settlement: ${ret.name}`,
        lines: entry.lines,
        company: entry.companyId,
        is_tax_payment: true,
        tax_return_id: ret.id,
      }).db;
    }
  } else {
    const specs = returnCompanies(db, ret).map((companyId) => ({ companyId, spec: taxClosingSpec(db, ret, companyId) }));

    for (const { companyId, spec } of specs) {
      for (const obligation of spec.obligations ?? []) {
        if (!obligation.amount) continue;
        const inbound = obligation.amount < 0;
        const targetAccount = obligation.account;
        const bankId = !inbound && type?.payment_partner_bank_id
          ? resolveAndValidateRecipientBank(nextDb, obligation.partner_id, type.payment_partner_bank_id, { companyId })
          : null;
        const created = create(nextDb, 'account.payment', {
          partner_id: obligation.partner_id,
          ...(bankId ? { partner_bank_id: bankId } : {}),
          partner_type: 'supplier',
          payment_type: inbound ? 'inbound' : 'outbound',
          amount: Math.abs(obligation.amount),
          date: today(),
          memo: inbound ? `Tax Return Refund: ${ret.name}` : `Tax Return Payment: ${ret.name}`,
          company_id: companyId,
          state: 'draft',
          destination_account_id: targetAccount.id,
          destination_account_code: targetAccount.code,
          is_tax_payment: true,
          return_id: ret.id,
        });
        paymentIds.push(created.id);
        nextDb = postPayment(created.db, read(created.db, 'account.payment', created.id));
      }
    }
  }

  const mainPaymentId = paymentIds.find((id) => (read(nextDb, 'account.payment', id)?.company_id ?? 1) === (ret.company_id ?? 1)) ?? paymentIds[0] ?? null;
  return syncTaxLockDate(write(nextDb, 'account.return', ret.id, {
    state: 'paid',
    is_completed: true,
    payment_id: mainPaymentId,
    payment_ids: paymentIds,
  }), ret);
}

/** Check whether a later submitted or paid return exists for any company covered by `ret`. */
export function hasLaterClosedReturn(db, ret) {
  if (!ret?.date_to) return false;
  const companies = returnCompanies(db, ret);
  const returns = db.records?.['account.return'] ?? [];
  return returns.some((r) => {
    if (r.id === ret.id) return false;
    if (!['submitted', 'paid'].includes(r.state)) return false;
    if (!r.date_to || r.date_to < ret.date_to) return false;
    if (r.date_to === ret.date_to && (r.date_from ?? '') <= (ret.date_from ?? '')) return false;
    const rCompanies = returnCompanies(db, r);
    return rCompanies.some((c) => companies.includes(c));
  });
}

/** Reset to draft: cancels closing move and unlocks period, forbidden after pay. */
export function resetReturnToDraft(db, returnId) {
  const ret = read(db, 'account.return', returnId);
  if (!ret) throw new Error('Tax return not found');
  if (ret.state === 'paid') {
    throw new Error('Paid returns cannot be reset to draft');
  }
  if (ret.state === 'submitted' && hasLaterClosedReturn(db, ret)) {
    throw new Error('Cannot reset tax return: the period is locked by a later closed return');
  }

  let nextDb = syncTaxLockDate(db, ret, ret.id);

  // Cancel closing moves after removing this return's tax lock.
  for (const moveId of ret.closing_move_ids ?? []) {
    const m = read(nextDb, 'account.move', moveId);
    if (m && m.state !== 'cancel') {
      if (m.state === 'posted') {
        nextDb = write(nextDb, 'account.move', moveId, { state: 'draft' });
      }
      nextDb = write(nextDb, 'account.move', moveId, { state: 'cancel' });
    }
  }

  nextDb = write(nextDb, 'account.return', ret.id, {
    state: 'new',
    date_lock: null,
    date_submission: null,
    closing_advance_account_id: null,
    closing_advance_amount: 0,
    closing_advance_snapshot: null,
    is_completed: false,
  });

  for (const act of nextDb.records?.['mail.activity'] ?? []) {
    if (act.res_model === 'account.return' && act.res_id === ret.id && act.is_tax_return_reminder === true && act.done) {
      nextDb = write(nextDb, 'mail.activity', act.id, { done: false, date_done: null });
    }
  }

  return syncTaxLockDate(nextDb, ret);
}

function taxPaymentsMatchReturn(db, after) {
  if (!after.is_completed || !taxClosingMatchesReturn(db, after)) return false;
  const staged = { ...db, records: { ...db.records, 'account.return': (db.records['account.return'] ?? []).map((r) => r.id === after.id ? after : r) } };
  const ids = after.payment_ids?.length ? after.payment_ids : (after.payment_id ? [after.payment_id] : []);
  if ((after.payment_id && !ids.includes(after.payment_id)) || new Set(ids).size !== ids.length) return false;
  const type = after.type_id ? read(staged, 'account.return.type', after.type_id) : null;
  if (after.tax_unit_id) {
    const { mainCompanyId, mainSpec, destinationAccount, netPayable, entries } = taxUnitSettlementSpec(staged, after);
    if (netPayable === 0) {
      if (ids.length !== 0) return false;
    } else {
      if (ids.length !== 1) return false;
      const payment = read(db, 'account.payment', ids[0]);
      const payMove = payment?.move_id ? read(db, 'account.move', payment.move_id) : null;
      if (!payment || payment.state !== 'posted' || (payment.company_id ?? 1) !== mainCompanyId
        || payment.partner_id !== mainSpec.partner
        || !payment.is_tax_payment || payment.return_id !== after.id
        || payment.destination_account_id !== destinationAccount.id
        || payment.payment_type !== (netPayable < 0 ? 'inbound' : 'outbound')
        || round(Number(payment.amount) || 0) !== Math.abs(netPayable)
        || (netPayable > 0 && type?.payment_partner_bank_id && (
          payment.partner_bank_id !== type.payment_partner_bank_id
          || !isEligibleRecipientBank(db, read(db, 'res.partner.bank', type.payment_partner_bank_id), mainSpec.partner, mainCompanyId)
        ))
        || !payMove
        || taxUnitPaymentEntryError(db, payment, payMove, { mainCompanyId, mainSpec, destinationAccount, netPayable })) {
        return false;
      }
    }
    const closingIds = new Set(after.closing_move_ids ?? []);
    const paymentMoveIds = new Set(ids.map((id) => read(db, 'account.payment', id)?.move_id).filter(Boolean));
    const settlementMoves = (db.records['account.move'] ?? []).filter((m) =>
      m.state === 'posted' && m.move_type === 'entry' && m.is_tax_payment && m.tax_return_id === after.id && !closingIds.has(m.id) && !paymentMoveIds.has(m.id));
    if (settlementMoves.length !== entries.length) return false;
    return entries.every((entry) =>
      settlementMoves.some((m) => (m.company_id ?? 1) === entry.companyId && moveLinesMatch(m, entry.lines)));
  }
  const payments = ids.map((id) => read(db, 'account.payment', id));
  if (payments.some((p) => !p || p.state !== 'posted' || !p.is_tax_payment || p.return_id !== after.id)) return false;
  let required = 0;
  for (const companyId of returnCompanies(staged, after)) {
    const spec = taxClosingSpec(staged, after, companyId);
    const closing = (after.closing_move_ids ?? []).map((id) => read(db, 'account.move', id)).find((m) => (m?.company_id ?? 1) === companyId);
    for (const obligation of spec.obligations ?? []) {
      if (!obligation.amount) continue;
      required += 1;
      const payment = payments.find((p) => (p.company_id ?? 1) === companyId
        && p.destination_account_id === obligation.account_id
        && p.partner_id === obligation.partner_id);
      if (!payment || !closing || payment.payment_type !== (obligation.amount < 0 ? 'inbound' : 'outbound')
        || (obligation.amount > 0 && type?.payment_partner_bank_id && (
          payment.partner_bank_id !== type.payment_partner_bank_id
          || !isEligibleRecipientBank(db, read(db, 'res.partner.bank', type.payment_partner_bank_id), obligation.partner_id, companyId)
        ))
        || round(Number(payment.amount) || 0) !== Math.abs(obligation.amount)
        || !(closing.payments ?? []).some((p) => (
          !p.reversed
          && p.move_id === payment.move_id
          && round(Number(p.amount) || 0) === Math.abs(obligation.amount)
          && Number.isInteger(p.line_index)
          && closing.line_ids?.[p.line_index]?.account_id === obligation.account_id
        ))) {
        return false;
      }
    }
  }
  return ids.length === required;
}

function returnGuard(db, before, after, ctx) {
  const isAudit = isAuditReturn(after, db);
  if (before && isAuditReturn(before, db) !== isAudit) return 'Cannot change a return between tax and audit workflows';
  if (!isAudit && after.audit_status != null) return 'Audit status requires an audit return type';
  if (after.checks != null) {
    if (!Array.isArray(after.checks)) return 'Invalid checks list';
    const beforeChecks = Array.isArray(before?.checks) ? before.checks : [];
    const usedBefore = new Set();
    for (const [idx, chk] of after.checks.entries()) {
      if (!chk || typeof chk !== 'object') return 'Invalid check entry';
      if (chk.status != null && !['passed', 'failed', 'warning', 'pending'].includes(chk.status)) {
        return 'Invalid check status';
      }
      if (chk.review_status != null && !['todo', 'reviewed', 'supervised', 'anomaly'].includes(chk.review_status)) {
        return 'Invalid check review status';
      }
      const beforeCheck = before ? matchPreviousCheck(beforeChecks, chk, idx, usedBefore) : null;
      const unchanged = Boolean(before && beforeCheck && sameCheckResult(beforeCheck, chk));
      if (chk.review_status === 'supervised' && (!unchanged || beforeCheck?.review_status !== 'supervised')) {
        if (!isAccountingManager(ctx)) return 'Only accounting managers can supervise checks';
      }
      if (before && !unchanged) {
        const expectedDefault = defaultCheckReviewStatus(chk.status);
        const actualReview = chk.review_status ?? expectedDefault;
        if (actualReview !== expectedDefault) {
          return 'Changed or added checks must use the default review status';
        }
      }
    }
  }
  if (!isAudit && after.tax_unit_id) {
    const unit = read(db, 'account.tax.unit', after.tax_unit_id);
    if (!unit) return 'Tax unit not found';
    const companies = Array.isArray(unit.company_ids) ? unit.company_ids : [];
    if (!companies.includes(after.company_id ?? 1)) return 'Tax unit must contain the return company';
    const mainType = read(db, 'account.return.type', after.type_id);
    const { error } = taxUnitMemberTypeValidation(db, unit, mainType ? [mainType] : []);
    if (error) return error;
  }
  if (isAudit) {
    if (before?.audit_status === 'done') {
      const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
      if (!['done', 'ongoing'].includes(after.audit_status)
        || [...fields].some((k) => k !== 'audit_status' && JSON.stringify(before[k]) !== JSON.stringify(after[k]))) {
        return 'Done audit files cannot be modified';
      }
    }
    if (after.audit_status && !['ongoing', 'paused', 'done'].includes(after.audit_status)) {
      return 'Invalid audit status';
    }
    if (before && (before.company_id ?? 1) !== (after.company_id ?? 1)) {
      const targetCompany = after.company_id ?? 1;
      for (const row of db.records?.['account.audit.account.status'] ?? []) {
        if (row.audit_id !== after.id) continue;
        const acc = read(db, 'account.account', row.account_id);
        if (!acc || !accountInCompany(acc, targetCompany)) {
          return 'Account must belong to the audit company';
        }
      }
    }
    return null;
  }
  if (before?.state === 'paid' && after.state !== 'paid') {
    return 'Paid returns cannot be reset to draft';
  }
  const transitions = { new: ['reviewed'], reviewed: ['new', 'submitted'], submitted: ['new', 'paid'], paid: [] };
  const directPay = before && ['new', 'reviewed'].includes(before.state) && after.state === 'paid'
    && read(db, 'account.return.type', after.type_id)?.states_workflow === 'generic_state_only_pay'
    && taxClosingMatchesReturn(db, after, true);
  if (!before && ['submitted', 'paid'].includes(after.state)) return 'Tax return transition is not allowed';
  if (before && before.state !== after.state && !transitions[before.state]?.includes(after.state) && !directPay) {
    return 'Tax return transition is not allowed';
  }
  if ((!before && after.state !== 'new')
    || (before && ['new', 'reviewed'].includes(before.state) && after.state !== before.state && after.state !== 'new')) {
    const stagedForChecks = before
      ? { ...db, records: { ...db.records, 'account.return': (db.records['account.return'] ?? []).map((r) => (r.id === after.id ? after : r)) } }
      : { ...db, records: { ...db.records, 'account.return': [...(db.records['account.return'] ?? []), after] } };
    const effectiveChecks = evaluateReturnChecksForTransition(stagedForChecks, after, after.checks);
    if (hasAnomalyCheck(effectiveChecks)) {
      return 'Resolve or approve all anomaly checks before validating the return';
    }
    const incomplete = returnBoxesIncompleteError(stagedForChecks, after);
    if (incomplete) return incomplete;
  }
  if (after.is_completed && !['submitted', 'paid'].includes(after.state)) {
    return 'Only submitted or paid tax returns can be marked as completed';
  }
  if ((before?.state === 'reviewed' && after.state === 'submitted') || directPay) {
    if (!taxClosingMatchesReturn(db, after, true) || after.date_lock !== after.date_to || !after.date_submission) {
      return 'Tax return submission requires a posted linked closing move with matching amounts';
    }
  }
  if (directPay && !taxPaymentsMatchReturn(db, after)) {
    return 'Tax return payment requires a posted payment';
  }
  if (before && ['submitted', 'paid'].includes(before.state)) {
    const LOCKED = [
      'type_id', 'date_from', 'date_to', 'company_id', 'tax_unit_id', 'total_amount_to_pay', 'checks',
      ...(after.state !== 'new' ? ['closing_advance_account_id', 'closing_advance_amount', 'closing_advance_snapshot'] : []),
      ...(before.state === 'paid' ? ['payment_id', 'payment_ids', 'is_completed'] : []),
    ];
    if (LOCKED.some((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))) {
      return 'Submitted or paid tax returns cannot be modified';
    }
    if (before.state === 'submitted' && after.state === 'submitted' && before.is_completed && !after.is_completed) {
      return 'Submitted or paid tax returns cannot be modified';
    }
    if (JSON.stringify(before.closing_move_ids ?? []) !== JSON.stringify(after.closing_move_ids ?? [])) {
      return 'Submitted or paid tax return closing links cannot be modified';
    }
    if (before.state === 'submitted' && after.state === 'new') {
      if (hasLaterClosedReturn(db, before)) {
        return 'Cannot reset tax return: the period is locked by a later closed return';
      }
      if ((before.closing_move_ids ?? []).some((id) => read(db, 'account.move', id)?.state !== 'cancel')) {
        return 'Tax return closing moves must be cancelled before reset';
      }
    } else if (before.state === 'submitted' && after.state === 'paid') {
      if (!taxPaymentsMatchReturn(db, after)) {
        return 'Tax return payment requires a posted payment';
      }
    }
  }
  return null;
}

export const CHECK_TEMPLATE_CYCLES = [
  ['regulatory_compliance', 'Regulatory Compliance'],
  ['treasury_and_financing', 'Treasury and Financing'],
  ['equity', 'Equity'],
  ['fixed_assets', 'Fixed Assets'],
  ['inventory', 'Inventory'],
  ['receivables', 'Receivables'],
  ['payables', 'Payables'],
  ['taxes', 'Taxes'],
  ['provisions', 'Provisions'],
  ['income_expenses', 'Income and Expenses'],
  ['other', 'Other'],
];

export const CHECK_TEMPLATE_TYPES = [
  ['automate', 'Automated'],
  ['check', 'Manual'],
];

export const CHECK_TEMPLATE_MODELS = [
  ['account.move', 'Journal Entry'],
  ['account.move.line', 'Journal Item'],
  ['account.bank.statement.line', 'Bank Statement Line'],
  ['account.payment', 'Payment'],
  ['account.account', 'Account'],
  ['res.company', 'Company'],
];

function auditCycleDuplicateError(db, row) {
  const code = String(row?.code ?? '').trim();
  if (!code) return null;
  const dup = (db.records?.['account.return.audit.cycle'] ?? []).some(
    (c) => c.id !== row.id && String(c.code ?? '').trim() === code,
  );
  return dup ? 'Audit cycle code must be unique' : null;
}

function auditAccountStatusDuplicateError(db, row) {
  if (!row?.audit_id || !row?.account_id) return null;
  const dup = (db.records?.['account.audit.account.status'] ?? []).some(
    (s) => s.id !== row.id && s.audit_id === row.audit_id && s.account_id === row.account_id,
  );
  return dup ? 'An audit status already exists for this account in this working file' : null;
}

export const taxReturnModels = {
  'account.return.audit.cycle': {
    label: 'Audit Cycles',
    fields: {
      name: { type: 'char', label: 'Cycle', required: true },
      code: { type: 'char', label: 'Code', required: true },
    },
    guard: (db, before, after, ctx) => {
      if (!String(after?.name ?? '').trim()) return 'Cycle name is required';
      if (!String(after?.code ?? '').trim()) return 'Cycle code is required';
      return ctx?.originalDb ? null : auditCycleDuplicateError(db, { ...after, id: before?.id ?? after.id });
    },
    invariant: (db, rec) => auditCycleDuplicateError(db, rec),
    list: ['name', 'code'],
    form: { title: 'name', groups: [['name', 'code']] },
  },

  'account.audit.account.status': {
    label: 'Audit Account Statuses',
    guardLast: true,
    fields: {
      audit_id: { type: 'many2one', relation: 'account.return', label: 'Audit', required: true },
      account_id: { type: 'many2one', relation: 'account.account', label: 'Account', required: true },
      status: { type: 'selection', label: 'Status', required: true, options: AUDIT_ACCOUNT_STATUSES },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
    },
    defaults: () => ({ status: 'todo' }),
    createDefaults: (db, vals) => {
      const audit = vals?.audit_id ? read(db, 'account.return', vals.audit_id) : null;
      return audit ? { company_id: audit.company_id ?? 1 } : {};
    },
    prepareWrite: (db, vals) => {
      if (vals && 'audit_id' in vals && !('company_id' in vals)) {
        const audit = vals.audit_id ? read(db, 'account.return', vals.audit_id) : null;
        if (audit) return { db, vals: { ...vals, company_id: audit.company_id ?? 1 } };
      }
      return null;
    },
    finalizeWrite: (db, vals, before) => {
      if (!before && vals && !('company_id' in vals) && vals.audit_id) {
        const audit = read(db, 'account.return', vals.audit_id);
        if (audit) return { ...vals, company_id: audit.company_id ?? 1 };
      }
      return vals;
    },
    guard: (db, before, after, ctx) => {
      const audit = after.audit_id ? read(db, 'account.return', after.audit_id) : null;
      if (!audit || !isAuditReturn(audit, db)) return 'Account status rows are only allowed on audit working files';
      const prevDb = ctx?.originalDb ?? db;
      const prevAudit = before?.audit_id ? read(prevDb, 'account.return', before.audit_id) : null;
      const currPrevAudit = before?.audit_id ? read(db, 'account.return', before.audit_id) : null;
      if (audit.audit_status === 'done' || prevAudit?.audit_status === 'done' || currPrevAudit?.audit_status === 'done') {
        return 'Done audit files cannot be modified';
      }
      if ((after.company_id ?? 1) !== (audit.company_id ?? 1)) return 'Status row company must match the audit company';
      const account = after.account_id ? read(db, 'account.account', after.account_id) : null;
      if (!account) return 'Select an existing account';
      if (!accountInCompany(account, audit.company_id ?? 1)) return 'Account must belong to the audit company';
      if (!AUDIT_ACCOUNT_STATUSES.some(([value]) => value === after.status)) return 'Select a valid audit account status';
      return ctx?.originalDb ? null : auditAccountStatusDuplicateError(db, { ...after, id: before?.id ?? after.id });
    },
    invariant: (db, rec) => {
      const dupErr = auditAccountStatusDuplicateError(db, rec);
      if (dupErr) throw Object.assign(new Error(dupErr), { conflict: true });
      const audit = rec.audit_id ? read(db, 'account.return', rec.audit_id) : null;
      if (!audit || !isAuditReturn(audit, db)) return 'Account status rows are only allowed on audit working files';
      if ((rec.company_id ?? 1) !== (audit.company_id ?? 1)) return 'Status row company must match the audit company';
      const account = rec.account_id ? read(db, 'account.account', rec.account_id) : null;
      if (!account || !accountInCompany(account, audit.company_id ?? 1)) return 'Account must belong to the audit company';
      return null;
    },
    protectDelete: (db, r, pending) => auditAccountStatusDeleteGuard(db, r, pending),
    list: ['audit_id', 'account_id', 'status', 'company_id'],
    form: { title: 'account_id', groups: [['audit_id', 'account_id', 'status', 'company_id']] },
  },

  'account.return.type': {
    label: 'Return Types',
    // The tax/audit category decides which workflow and guards a return follows, so it is fixed once returns use the type.
    guard: (db, before, after) => {
      if (before && before.category !== after.category
        && (db.records['account.return'] ?? []).some((r) => r.type_id === after.id)) {
        return 'Cannot change the category of a return type that has returns';
      }
      const countryErr = countryReferenceError(db, after);
      if (countryErr) return countryErr;
      if (after.report_id) {
        const rep = read(db, 'account.report', after.report_id);
        if (!rep) return 'Select an existing report';
        if (after.company_id && rep.company_id && rep.company_id !== after.company_id) {
          return 'Report must belong to the return type company';
        }
        if (!isReportAvailable(db, rep, after.company_id ?? rep.company_id ?? 1)) {
          return 'Report is not available for the return type company';
        }
      }
      const typeCompanyId = after.company_id ?? 1;
      if (after.advance_tax_payment_account_id) {
        const advAccount = read(db, 'account.account', after.advance_tax_payment_account_id);
        if (!advAccount) return 'Select an existing advance account';
        if (!accountInCompany(advAccount, typeCompanyId)) {
          return 'Advance account must belong to the return type company';
        }
      }
      if (after.payment_partner_bank_id) {
        const bank = read(db, 'res.partner.bank', after.payment_partner_bank_id);
        if (!bank) return 'Select an existing payment partner bank';
        if (after.payment_partner_id && bank.partner_id !== after.payment_partner_id) {
          return 'Payment partner bank must belong to the payment partner';
        }
        if (bank.company_id && bank.company_id !== typeCompanyId) {
          return 'Payment partner bank must belong to the return type company';
        }
      }
      return null;
    },
    onchange: (r, key, db) => {
      if (key === 'payment_partner_id' && r.payment_partner_bank_id) {
        const bank = read(db, 'res.partner.bank', r.payment_partner_bank_id);
        if (bank && bank.partner_id !== r.payment_partner_id) {
          return { payment_partner_bank_id: null };
        }
      }
      return {};
    },
    fields: {
      name: { type: 'char', label: 'Return Type', required: true },
      category: {
        type: 'selection',
        label: 'Category',
        required: true,
        options: [['account_return', 'Tax Return'], ['audit', 'Audit']],
      },
      states_workflow: {
        type: 'selection',
        label: 'Workflow',
        required: true,
        options: [
          ['generic_state_review_submit', 'Review and Submit'],
          ['generic_state_tax_report', 'Tax Report'],
          ['generic_state_only_pay', 'Direct Pay'],
        ],
      },
      report_id: {
        type: 'many2one',
        relation: 'account.report',
        label: 'Report',
        domain: (rep, rt, db) => rep.active !== false
          && (!rt?.company_id || !rep.company_id || rep.company_id === rt.company_id)
          && (!db || isReportAvailable(db, rep, rt?.company_id ?? null)),
      },
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country' },
      deadline_periodicity: {
        type: 'selection',
        label: 'Periodicity',
        options: [
          ['monthly', 'Monthly'],
          ['trimester', 'Trimester'],
          ['semester', 'Semester'],
          ['year', 'Year'],
        ],
      },
      deadline_start_date: { type: 'date', label: 'First Period Start' },
      deadline_days_delay: { type: 'integer', label: 'Deadline Delay (days)' },
      auto_generate: { type: 'boolean', label: 'Auto Generate' },
      payment_partner_id: { type: 'many2one', relation: 'res.partner', label: 'Payment Partner' },
      payment_partner_bank_id: {
        type: 'many2one',
        relation: 'res.partner.bank',
        label: 'Payment Partner Bank',
        help: "The tax authority's bank account used for the payment.",
        domain: (bank, rt) => bank.active !== false
          && (!rt?.payment_partner_id || bank.partner_id === rt.payment_partner_id)
          && (!bank.company_id || !rt?.company_id || bank.company_id === rt.company_id),
      },
      tax_payable_account_id: { type: 'many2one', relation: 'account.account', label: 'Tax Payable Account' },
      tax_receivable_account_id: { type: 'many2one', relation: 'account.account', label: 'Tax Receivable Account' },
      advance_tax_payment_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Advance Account',
        help: 'Downpayments posted on this account will be considered by the Tax Closing Entry.',
        domain: (acc, rt) => acc.active !== false && accountInCompany(acc, rt?.company_id ?? 1),
      },
      company_advance_tax_payment_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Company Advance Account',
        readonly: true,
        compute: (r, db) => resolveCompanyAdvanceAccountId(db, r),
      },
      rounding_profit_account_id: { type: 'many2one', relation: 'account.account', label: 'Rounding Profit Account' },
      rounding_loss_account_id: { type: 'many2one', relation: 'account.account', label: 'Rounding Loss Account' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
    },
    defaults: () => ({
      category: 'account_return',
      states_workflow: 'generic_state_review_submit',
      deadline_periodicity: 'monthly',
      deadline_days_delay: 20,
      auto_generate: true,
    }),
    list: ['name', 'category', 'states_workflow', 'deadline_periodicity', 'deadline_days_delay', 'auto_generate'],
    kanban: { title: 'name', lines: ['category', 'deadline_periodicity'] },
    form: {
      title: 'name',
      groups: [
        ['category', 'states_workflow', 'report_id', 'country_id', 'deadline_periodicity', 'deadline_start_date', 'deadline_days_delay', 'auto_generate'],
        ['payment_partner_id', 'payment_partner_bank_id', 'tax_payable_account_id', 'tax_receivable_account_id', 'advance_tax_payment_account_id', 'rounding_profit_account_id', 'rounding_loss_account_id', 'company_id'],
      ],
      buttons: [
        { label: 'Generate Returns', primary: true, run: (db, r) => generateReturns(db, r.id) },
      ],
      chatter: true,
    },
  },

  'account.return.check.template': {
    label: 'Check Templates',
    // Only administrators may change these templates: the guard below refuses every other user, so the UI
    // offers the same rights (everyone may read them, only administrators may create, edit or delete them).
    adminOnly: true,
    adminOnlyMessage: 'Only administrators can modify return check templates',
    guard: (db, _before, after, ctx) => {
      if (ctx && ctx.isAdmin === false) return 'Only administrators can modify return check templates';
      if (!String(after?.name ?? '').trim()) return 'Check template title is required';
      const companyId = after.company_id ?? 1;
      if (!read(db, 'res.company', companyId)) return 'Select an existing company';
      if (after.return_type) {
        const returnType = read(db, 'account.return.type', after.return_type);
        if (!returnType) return 'Select an existing return type';
        if (returnType.company_id && returnType.company_id !== companyId) {
          return 'Return type must belong to the check template company';
        }
      }
      if (after.type && !CHECK_TEMPLATE_TYPES.some(([value]) => value === after.type)) {
        return 'Select a valid check type';
      }
      if (after.cycle && !CHECK_TEMPLATE_CYCLES.some(([value]) => value === after.cycle)) {
        return 'Select a valid audit cycle';
      }
      if (after.model && !CHECK_TEMPLATE_MODELS.some(([value]) => value === after.model)) {
        return 'Select a valid check model';
      }
      return null;
    },
    protectDelete: (_db, _r, _staged, ctx) => (
      ctx && ctx.isAdmin === false ? 'Only administrators can delete return check templates' : null
    ),
    fields: {
      name: { type: 'char', label: 'Title', required: true },
      code: { type: 'char', label: 'Code' },
      return_type: {
        type: 'many2one',
        relation: 'account.return.type',
        label: 'Tax Return/Audit',
        domain: (type, r) => !type.company_id || type.company_id === (r?.company_id ?? 1),
      },
      cycle: { type: 'selection', label: 'Cycle', options: CHECK_TEMPLATE_CYCLES },
      type: { type: 'selection', label: 'Type', options: CHECK_TEMPLATE_TYPES },
      model: { type: 'selection', label: 'Model', options: CHECK_TEMPLATE_MODELS },
      domain: { type: 'char', label: 'Domain' },
      description: { type: 'text', label: 'Description' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
    },
    defaults: () => ({ type: 'check', cycle: 'regulatory_compliance' }),
    searchFields: ['name', 'code', 'description'],
    groupBys: ['return_type', 'cycle', 'type'],
    list: ['name', 'return_type', 'cycle'],
    form: {
      title: 'name',
      groups: [
        ['code', 'return_type', 'cycle', 'type'],
        ['model', 'domain', 'company_id'],
      ],
      tabs: [
        { label: 'Description', fields: ['description'] },
      ],
    },
  },

  'account.return': {
    label: 'Tax Returns',
    guardFirst: true,
    guard: returnGuard,
    prepareCreate: (db, vals) => {
      const companyId = returnCompany(db, vals);
      if (Array.isArray(vals?.checks)) vals = { ...vals, checks: normalizeCheckLines(vals.checks) };
      if (isAuditReturn(vals, db)) vals = { ...vals, audit_status: vals?.audit_status || 'ongoing', company_id: companyId };
      const hasText = Boolean(vals?.name && String(vals.name).trim());
      if (!isNewAudit(db, vals)) {
        if (!hasText && vals?.type_id && vals?.date_from && vals?.date_to) {
          const type = read(db, 'account.return.type', vals.type_id);
          const autoName = formatTaxReturnName(type?.name, vals.date_from, vals.date_to);
          if (autoName) vals = { ...vals, name: autoName, name_auto: true };
        } else if (hasText && vals.name_auto == null) {
          vals = { ...vals, name_auto: false };
        }
      }
      if (!isNewAudit(db, vals)) return { db, vals };
      if (vals.type_id) return { db, vals: { ...vals, company_id: companyId } };
      const ensured = ensureAuditReturnType(db, companyId);
      return { db: ensured.db, vals: { ...vals, company_id: companyId, type_id: ensured.typeId } };
    },
    prepareWrite: (db, vals, before) => {
      if (Array.isArray(vals?.checks)) vals = { ...vals, checks: normalizeCheckLines(vals.checks, before?.checks ?? []) };
      const combined = { ...before, ...vals };
      if (!isNewAudit(db, combined)) {
        if (vals.name !== undefined) {
          const hasText = Boolean(vals.name && String(vals.name).trim());
          if (!hasText) {
            if (combined.type_id && combined.date_from && combined.date_to) {
              const type = read(db, 'account.return.type', combined.type_id);
              const autoName = formatTaxReturnName(type?.name, combined.date_from, combined.date_to);
              if (autoName) return { db, vals: { ...vals, name: autoName, name_auto: true } };
            }
            return { db, vals: { ...vals, name_auto: true } };
          }
          const isAuto = vals.name_auto !== undefined
            ? Boolean(vals.name_auto)
            : (vals.name === before?.name ? Boolean(before?.name_auto) : false);
          if (isAuto) {
            const datesOrTypeChanged = combined.type_id !== before?.type_id
              || combined.date_from !== before?.date_from
              || combined.date_to !== before?.date_to;
            if (datesOrTypeChanged && combined.type_id && combined.date_from && combined.date_to) {
              const type = read(db, 'account.return.type', combined.type_id);
              const autoName = formatTaxReturnName(type?.name, combined.date_from, combined.date_to);
              if (autoName) return { db, vals: { ...vals, name: autoName, name_auto: true } };
            }
            return { db, vals: { ...vals, name_auto: true } };
          }
          return { db, vals: { ...vals, name_auto: false } };
        }
        if (before?.name_auto) {
          const datesOrTypeChanged = (vals.type_id !== undefined && vals.type_id !== before?.type_id)
            || (vals.date_from !== undefined && vals.date_from !== before?.date_from)
            || (vals.date_to !== undefined && vals.date_to !== before?.date_to);
          if (datesOrTypeChanged && combined.type_id && combined.date_from && combined.date_to) {
            const type = read(db, 'account.return.type', combined.type_id);
            const autoName = formatTaxReturnName(type?.name, combined.date_from, combined.date_to);
            if (autoName) return { db, vals: { ...vals, name: autoName, name_auto: true } };
          }
        }
      }
      return { db, vals };
    },
    fields: {
      name: { type: 'char', label: 'Return', required: isReturnNameRequired },
      name_auto: { type: 'boolean', label: 'Automatic Name', hidden: true, copy: false },
      // Working files (audit_status set) pick audit types, tax returns pick tax types, both in the record's company.
      type_id: { type: 'many2one', relation: 'account.return.type', label: 'Return Type', required: true, domain: (type, r) => (type.company_id ?? 1) === (r?.company_id ?? 1) && (type.category === 'audit') === Boolean(r?.audit_status) },
      date_from: { type: 'date', label: 'Start Date', required: true },
      date_to: { type: 'date', label: 'End Date', required: true },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true },
      company_ids: {
        type: 'many2many',
        relation: 'res.company',
        label: 'Companies',
        readonly: true,
        multiCompanyOnly: true,
        compute: (r, db) => safeReturnCompanies(db, r),
      },
      tax_unit_id: { type: 'many2one', relation: 'account.tax.unit', label: 'Tax Unit', domain: (unit, ret) => (unit.company_ids ?? []).includes(ret?.company_id ?? 1) },
      state: {
        type: 'selection',
        label: 'Status',
        tracking: true,
        options: [
          ['new', 'Draft'],
          ['reviewed', 'Reviewed'],
          ['submitted', 'Submitted'],
          ['paid', 'Paid'],
        ],
      },
      date_deadline: { type: 'date', label: 'Deadline' },
      date_lock: { type: 'date', label: 'Lock Date', readonly: true },
      date_submission: { type: 'date', label: 'Submission Date', readonly: true },
      period_amount_to_pay: {
        type: 'monetary',
        label: 'Period Amount to Pay',
        readonly: true,
        lazy: true,
        compute: (r, db) => computePeriodAmountToPay(db, r),
      },
      total_amount_to_pay: { type: 'monetary', label: 'Amount to Pay' },
      closing_move_ids: { type: 'many2many', relation: 'account.move', label: 'Closing Moves', readonly: true },
      closing_advance_account_id: { type: 'many2one', relation: 'account.account', label: 'Closing Advance Account', readonly: true, hidden: true },
      closing_advance_amount: { type: 'monetary', label: 'Closing Advance Amount', readonly: true, hidden: true },
      closing_advance_snapshot: { type: 'json', label: 'Closing Advance Snapshot', readonly: true, hidden: true },
      payment_id: { type: 'many2one', relation: 'account.payment', label: 'Payment', readonly: true },
      payment_ids: { type: 'many2many', relation: 'account.payment', label: 'Payments', readonly: true },
      is_completed: { type: 'boolean', label: 'Completed', readonly: true },
      tax_return_template: { type: 'selection', label: 'Tax Return Template', options: TAX_RETURN_TEMPLATE_OPTIONS },
      attachment_ids: { type: 'many2many', relation: 'documents.document', label: 'Attachments' },
      cycle_ids: { type: 'many2many', relation: 'account.return.audit.cycle', label: 'Audit Cycles', widget: 'many2many_tags' },
      audit_account_status_ids: {
        type: 'one2many',
        label: 'Account Statuses',
        relation: 'account.audit.account.status',
        readonly: true,
        fields: {
          account_id: { type: 'many2one', relation: 'account.account', label: 'Account' },
          status: { type: 'selection', label: 'Status', options: AUDIT_ACCOUNT_STATUSES },
        },
        compute: (r, db) => (r?.id == null ? [] : (db?.records?.['account.audit.account.status'] ?? []).filter((s) => s.audit_id === r.id)),
      },
      audit_balances_count: {
        type: 'integer',
        label: 'Balances Count',
        readonly: true,
        lazy: true,
        compute: (r, db) => auditBalanceCounts(db, r).total,
      },
      audit_balances_completed_count: {
        type: 'integer',
        label: 'Completed Balances',
        readonly: true,
        lazy: true,
        compute: (r, db) => auditBalanceCounts(db, r).completed,
      },
      audit_status: {
        type: 'selection',
        label: 'Audit Status',
        tracking: true,
        options: [
          ['ongoing', 'Ongoing'],
          ['paused', 'Paused'],
          ['done', 'Done'],
        ],
      },
      checks: {
        type: 'one2many',
        label: 'Checks',
        readonly: true,
        fields: {
          name: { type: 'char', label: 'Check', format: (v) => t(v ?? '') },
          status: { type: 'selection', label: 'Status', options: [['passed', 'Passed'], ['failed', 'Failed'], ['warning', 'Warning'], ['pending', 'Pending']] },
          review_status: { type: 'selection', label: 'Review Status', options: CHECK_REVIEW_STATUSES },
          message: { type: 'char', label: 'Details', format: (_v, rec) => formatCheckMessage(rec) },
          params: { type: 'json', label: 'Parameters', hidden: true },
          evidence_key: { type: 'char', label: 'Evidence Key', hidden: true },
        },
        newLine: () => ({ name: '', status: 'pending', review_status: 'todo', message: '' }),
      },
    },
    defaults: () => ({ name_auto: true, state: 'new', is_completed: false, closing_move_ids: [], closing_advance_account_id: null, closing_advance_amount: 0, closing_advance_snapshot: null, payment_ids: [], attachment_ids: [], cycle_ids: [], checks: [] }),
    protectDelete: (db, r) => (isAuditReturn(r, db) && r.audit_status === 'done' ? 'Done audit files cannot be modified' : null),
    onWrite: (db, after, before) => {
      if (before && (before.company_id ?? 1) !== (after.company_id ?? 1) && db.records?.['account.audit.account.status']) {
        const cid = after.company_id ?? 1;
        return {
          ...db,
          records: {
            ...db.records,
            'account.audit.account.status': db.records['account.audit.account.status'].map((s) => (
              s.audit_id === after.id && (s.company_id ?? 1) !== cid ? { ...s, company_id: cid } : s
            )),
          },
        };
      }
      return db;
    },
    onUnlink: (db, ret) => (db.records?.['account.audit.account.status']
      ? {
          ...db,
          records: {
            ...db.records,
            'account.audit.account.status': db.records['account.audit.account.status'].filter((s) => s.audit_id !== ret.id),
          },
        }
      : db),
    createDefaults: (db, vals) => {
      const companyId = returnCompany(db, vals);
      if (isNewAudit(db, vals)) {
        let typeId = vals?.type_id;
        if (!typeId) {
          const auditType = (db.records?.['account.return.type'] ?? []).find(
            (t) => (t.company_id ?? 1) === companyId && t.category === 'audit',
          );
          if (auditType) typeId = auditType.id;
        }
        return {
          company_id: companyId,
          audit_status: vals?.audit_status || 'ongoing',
          ...(typeId ? { type_id: typeId } : {}),
          checks: (vals?.checks && vals.checks.length > 0) ? vals.checks : computeAuditChecks(db, { ...vals, company_id: companyId }),
        };
      }
      return { company_id: companyId };
    },
    // Audit checks follow the working file's period and company.
    onchange: (r, key, db) => {
      const next = {};
      if (key === 'name') {
        const hasText = Boolean(r.name && String(r.name).trim());
        if (hasText) {
          next.name_auto = false;
        } else {
          next.name_auto = true;
          if (!isNewAudit(db, r) && r.type_id && r.date_from && r.date_to) {
            const type = read(db, 'account.return.type', r.type_id);
            const autoName = formatTaxReturnName(type?.name, r.date_from, r.date_to);
            if (autoName) next.name = autoName;
          }
        }
      }
      if (!isNewAudit(db, r) && ['type_id', 'date_from', 'date_to'].includes(key) && (!r.name || r.name_auto)) {
        const type = r.type_id ? read(db, 'account.return.type', r.type_id) : null;
        if (type && r.date_from && r.date_to) {
          next.name = formatTaxReturnName(type.name, r.date_from, r.date_to);
          next.name_auto = true;
        }
      }
      if (key === 'type_id') {
        const isAudit = isAuditReturn(r, db);
        return { ...next, ...(isAudit ? { audit_status: r.audit_status || 'ongoing' } : { audit_status: null }) };
      }
      const auditUpdates = ['date_from', 'date_to', 'company_id', 'tax_unit_id'].includes(key) && isNewAudit(db, r)
        ? { checks: mergeCheckReviewStatuses(computeAuditChecks(db, r), r.checks) }
        : {};
      Object.assign(next, auditUpdates);
      if (key === 'company_id' && r.tax_unit_id && (!r.id || read(db, 'res.company', r.company_id))) {
        const unit = read(db, 'account.tax.unit', r.tax_unit_id);
        if (!unit || !(unit.company_ids ?? []).includes(r.company_id ?? 1)) next.tax_unit_id = null;
      }
      return next;
    },
    groupBys: ['type_id', 'state', 'company_id'],
    filters: [
      [
        { id: 'ongoing', label: 'Ongoing', fn: (r) => r.audit_status === 'ongoing' },
        { id: 'paused', label: 'Paused', fn: (r) => r.audit_status === 'paused' },
        { id: 'done', label: 'Done', fn: (r) => r.audit_status === 'done' },
      ],
      [
        { id: 'draft', label: 'Draft', fn: (r) => r.state === 'new' },
        { id: 'reviewed', label: 'Reviewed', fn: (r) => r.state === 'reviewed' },
        { id: 'submitted', label: 'Submitted', fn: (r) => r.state === 'submitted' },
        { id: 'paid', label: 'Paid', fn: (r) => r.state === 'paid' },
      ],
    ],
    list: ['name', 'type_id', 'date_from', 'date_to', 'date_deadline', 'total_amount_to_pay', 'state', 'audit_status'],
    kanban: { title: 'name', lines: ['date_from', 'date_to', 'total_amount_to_pay'], badge: 'state' },
    form: {
      statusbar: 'state',
      statusbarFor: (r, db, context) => (auditForm(r, db, context) ? 'audit_status' : 'state'),
      statusbarClickable: false,
      lockedWhen: (r, db) => (isAuditReturn(r, db) ? r?.audit_status === 'done' : ['submitted', 'paid'].includes(r?.state)),
      smart: [
        {
          id: 'audit-balances',
          label: 'Balances',
          when: (r, db) => isAuditReturn(r, db) && Boolean(r?.id),
          value: (_db, r) => `${r.audit_balances_completed_count ?? 0} / ${r.audit_balances_count ?? 0}`,
          target: (r, db) => {
            const type = r.type_id ? read(db, 'account.return.type', r.type_id) : null;
            const custom = type?.report_id ? read(db, 'account.report', type.report_id) : null;
            if (custom && custom.active !== false && isReportAvailable(db, custom, r.company_id ?? 1)) {
              return `accounting/configurable-report-view/${custom.id}?audit_id=${r.id}`;
            }
            const bs = findStatementReport(db, 'balance', r.company_id ?? 1);
            return bs
              ? `accounting/configurable-report-view/${bs.id}?audit_id=${r.id}`
              : `accounting/balance-sheet?audit_id=${r.id}`;
          },
        },
      ],
      title: 'name',
      groups: (r, db, context) => (auditForm(r, db, context) ? [
        ['type_id', 'date_from', 'date_to', 'company_id', 'company_ids'],
        ['audit_status', 'date_deadline', 'cycle_ids', 'audit_balances_completed_count', 'audit_balances_count'],
      ] : [
        ['type_id', 'date_from', 'date_to', 'company_id', 'company_ids', 'tax_unit_id', 'tax_return_template'],
        ['date_deadline', 'date_lock', 'date_submission', 'period_amount_to_pay', 'total_amount_to_pay', 'is_completed'],
      ]),
      tabs: (r, db, context) => (auditForm(r, db, context) ? [
        {
          label: 'Checks',
          fields: ['checks'],
        },
        {
          label: 'Account Statuses',
          fields: ['audit_account_status_ids'],
        },
        {
          label: 'Attachments',
          fields: ['attachment_ids'],
        },
      ] : [
        {
          label: 'Tax Report',
          fields: [],
        },
        {
          label: 'Checks',
          fields: ['checks'],
        },
        {
          label: 'Closing Moves',
          fields: ['closing_move_ids', 'attachment_ids'],
        },
      ]),
      buttons: [
        {
          label: 'Refresh Checks',
          when: (r, db) => (isAuditReturn(r, db) ? r.audit_status !== 'done' : !['submitted', 'paid'].includes(r.state)),
          run: (db, r) => ({ db: refreshReturnChecks(db, r.id) }),
        },
        {
          label: 'Pause',
          when: (r, db) => isAuditReturn(r, db) && r.audit_status === 'ongoing',
          run: (db, r) => ({ db: write(db, 'account.return', r.id, { audit_status: 'paused' }) }),
        },
        {
          label: 'Resume',
          when: (r, db) => isAuditReturn(r, db) && r.audit_status === 'paused',
          run: (db, r) => ({ db: write(db, 'account.return', r.id, { audit_status: 'ongoing' }) }),
        },
        {
          label: 'Mark as Done',
          primary: true,
          when: (r, db) => isAuditReturn(r, db) && r.audit_status !== 'done',
          run: (db, r) => ({
            db: write(db, 'account.return', r.id, {
              audit_status: 'done',
              checks: mergeCheckReviewStatuses(computeAuditChecks(db, r), r.checks),
            }),
          }),
        },
        {
          label: 'Review',
          primary: true,
          when: (r, db) => !isAuditReturn(r, db) && r.state === 'new' && (read(db, 'account.return.type', r.type_id)?.states_workflow ?? 'generic_state_review_submit') === 'generic_state_review_submit',
          run: (db, r) => ({ db: reviewReturn(db, r.id) }),
        },
        {
          label: 'Submit',
          primary: true,
          posts: true,
          when: (r, db) => !isAuditReturn(r, db) && (r.state === 'reviewed' || (r.state === 'new' && (read(db, 'account.return.type', r.type_id)?.states_workflow ?? 'generic_state_review_submit') !== 'generic_state_review_submit')),
          run: (db, r) => ({ db: submitReturn(db, r.id) }),
        },
        {
          label: 'Pay',
          primary: true,
          posts: true,
          when: (r, db) => !isAuditReturn(r, db) && ((r.state === 'submitted' && !r.is_completed) || (['new', 'reviewed'].includes(r.state) && read(db, 'account.return.type', r.type_id)?.states_workflow === 'generic_state_only_pay')),
          run: (db, r) => ({ db: payReturn(db, r.id) }),
        },
        {
          label: 'Mark as Completed',
          when: (r, db) => !isAuditReturn(r, db) && r.state === 'submitted' && !r.is_completed,
          run: (db, r) => ({ db: markReturnAsCompleted(db, r.id) }),
        },
        {
          label: 'Export All',
          when: (r) => Boolean(r?.id),
          run: (db, r) => {
            exportReturnAllXlsx(db, r);
            return { db };
          },
        },
        {
          label: 'Reset to Draft',
          when: (r, db) => (isAuditReturn(r, db) ? r.audit_status === 'done' : ['reviewed', 'submitted'].includes(r.state)),
          run: (db, r) => ({ db: isAuditReturn(r, db) ? write(db, 'account.return', r.id, { audit_status: 'ongoing' }) : resetReturnToDraft(db, r.id) }),
        },
      ],
      chatter: true,
    },
  },
};
