import { analyticLineAccountIds } from '../analytic_distribution.js';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { read, search } from '../orm.js';
import { models } from '../registry.js';
import { today, validDate } from '../models/common.js';
import { categoryPath } from '../models/productconfig-helpers.js';
import { depreciationReport } from '../models/assets.js';
import { deferredReport, generalLedger } from '../models/reports.js';
import { deferredSettings, generateGroupedEntries } from '../models/deferred.js';
import { FollowUpBatchResultModal, FollowUpWizard, runBatchFollowUpsAction } from './FollowUpLetter.jsx';
import { Wizard } from './Wizard.jsx';
import { agedBalance, agedReportDate, analyticActualLines, analyticActuals, analyticReportAmount, BUCKETS, followUpEmail, followUpLevel, followUpReportData, isPartnerFollowUpPostponed, levelChannel, levelChannels, logManualFollowUp, openManualFollowUp, postponeFollowUp, postponeFollowUpWizardSpec, resolveAgedAsOfDate, returnCompanies, taxesByGrid, taxesByTax, taxItemKey, taxReport, unpostponeFollowUp } from '../models/finance.js';
import { AgedDetailRow } from './aged-detail-row.js';
import { budgetReport, filterReportBudgets, groupBudgetReportEntries, rootPlanMap, rootAnalyticPlans } from '../models/analyticplus.js';
import { addressLines, currentCompany, documentCompany } from '../models/company.js';
import { checkInalterability } from '../models/hash_chain.js';
import { journalAudit, journalAuditTotals } from '../models/journal_audit.js';
import { journalAuditExportRows } from '../models/journal_audit_export.js';
import { commit, companiesOf, getDb, getUser, isServer, listAuditAll, serverAction, useDb } from '../store.js';
import { appOpen } from '../access.js';
import { AUDIT_MODELS, auditTrailToCsv, collectAuditTrailRows } from '../models/auditTrail.js';
import { PAGE_SIZE, pageWindow } from './paging.js';
import { valuationAccountingComparison, valuationByCategory, valuationProductLayers, valuationReport } from '../models/valuation.js';
import { postInventoryClosing } from '../models/inventory-closing.js';
import { inventoryClosingAccess } from './inventoryClosingAccess.js';
import { CashFlow, CustomerStatement, ExecutiveSummary, FiscalReport, fiscalReportExportRows, PartnerLedger, partnerLedgerExportRows, TrialBalance } from './FinanceReports.jsx';
import { CashFlowIndirect } from './CashFlowIndirect.jsx';
import { dateLocale, lang as uiLang, t } from '../i18n.js';
import { downloadReportPdf } from '../reportPdf.js';
import { formatDate, money, PagerButtons } from '../ui.jsx';
import { companyCurrencyRecord, findCompanyCurrencyRecord, formatCurrency, round, roundCurrency } from '../money.js';
import { downloadCsv, downloadXml, tableToRows } from '../csv.js';
import { downloadXlsx } from '../xlsx.js';
import { ReportPrintView, ReportFoldAll } from './FinancialReportPrint.jsx';
import { toggleReportFold, toggleAllReportFolds } from './reportFold.js';
import { GENERIC_TAX_TOTALS, TAX_RETURN_TEMPLATES, resolveTaxReturnTemplate, genericTaxRows, taxBoxItems, taxReturnBoxes, taxReturnToCsv, taxReturnToXml } from '../models/taxExport.js';
import { isUaeCompany, uaeAuditFileToCsv, uaeAuditFileToXml, uaeAuditPeriodError } from '../models/uaeAuditFile.js';
import { budgetCurrency, BudgetMoneyCell } from './budget-currency.js';
import { cashflowAnalyticColumns, cashflowColumns, detailReportColumns, executiveColumns, periodsFor, selectedOptionIds } from './reportCompare.js';
import { customPeriodError, DEFAULT_REPORT_PERIOD, PERIODS, reportPage, reportPeriodRange, updateReportParam } from './reportNavigation.js';
import { statementUrl } from '../statementNavigation.js';
import { reportJournalItemsHref } from './reportDrill.js';
export { PERIODS };
import { UnrealizedCurrencies } from './UnrealizedCurrencies.jsx';
import { SalesReview } from './SalesReview.jsx';
import { JournalItems } from './JournalItems.jsx';
import { LoansAnalysis } from './LoansAnalysis.jsx';
import { Checks } from './Checks.jsx';
import { CashflowAnalysis } from './CashflowAnalysis.jsx';
import { CompanySelect, companyNegativeFormat, reportCompanyScope, reportMoney } from './reportCompany.jsx';
import { foreignVatFiscalPositions } from '../models/finance.js';
import { SavedReportFilters } from './reportSavedFilters.jsx';
import { SnapshotPage } from './SnapshotView.jsx';
import { ConfigurableReportPage, configurableReportExportRows } from './ConfigurableReport.jsx';
import { formatReportColumnValue, NUMERIC_FIGURE_TYPES } from '../models/configurableReports.js';
import { evaluateReturnCustomReport, resolveReturnCustomReport, sectionXlsxColumnTypes } from '../models/taxreturn.js';

// Periods are defined in reportNavigation.js and re-exported above.

function ComparisonCells({ values, variance, showVariance = true, format = null, money: fmtMoney = money }) {
  const formatVal = (v) => {
    if (v == null) return '—';
    if (format === 'ratio') return Number(v).toFixed(2);
    if (format === 'pct') return `${v}${t('%')}`;
    if (format === 'int') return String(v);
    return fmtMoney(v);
  };
  const formatDiff = (amt) => {
    if (amt == null) return '';
    if (format === 'ratio') return `${amt > 0 ? '+' : ''}${Number(amt).toFixed(2)}`;
    if (format === 'pct') return `${amt > 0 ? '+' : ''}${amt}${t('%')}`;
    if (format === 'int') return `${amt > 0 ? '+' : ''}${amt}`;
    return fmtMoney(amt);
  };
  const cells = values.map((value, i) => <td key={i} className="num">{formatVal(value)}</td>);
  if (!showVariance) return <>{cells}</>;
  const previous = values.at(-2);
  const current = values.at(-1);
  const amount = variance?.amount ?? (previous == null || current == null ? null : Math.round((current - previous) * 100) / 100);
  const pct = variance ? variance.pct : (amount != null && previous ? Math.round(amount / Math.abs(previous) * 10000) / 100 : null);
  return <>{cells}<td className="num">{formatDiff(amount)}</td><td className="num">{pct == null ? t('n/a') : `${pct}${t('%')}`}</td></>;
}

function Section({ title, total, rows, sign = 1, totals, variance, showVariance = true, preserveRows = false, isOpen, onToggle, money: fmtMoney = money }) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = isOpen !== undefined ? isOpen : localOpen;
  const toggle = () => {
    if (onToggle) onToggle();
    else setLocalOpen(!localOpen);
  };
  return (
    <>
      <tr className="rep-section" onClick={toggle} aria-expanded={open}>
        <td><span className="caret">{rows?.length ? (open ? '▾' : '▸') : ''}</span> {t(title)}</td>
        {totals ? <ComparisonCells values={totals} variance={variance} showVariance={showVariance} money={fmtMoney} /> : <td className="num">{fmtMoney(sign * total)}</td>}
      </tr>
      {(open || preserveRows) && rows?.map((r) => (
        <tr key={r.account.id} className={!open && preserveRows ? "rep-detail report-folded-row" : "rep-detail"}>
          <td><a href={`#/open/account.account/${r.account.id}`}>{r.account.code} {r.account.name}</a></td>
          {totals ? <ComparisonCells values={r.values} showVariance={showVariance} money={fmtMoney} /> : <td className="num">{fmtMoney(r.balance)}</td>}
        </tr>
      ))}
    </>
  );
}

const Total = ({ label, value, strong, values, variance, showVariance = true, format = null, money: fmtMoney = money }) => (
  <tr className={`rep-total ${strong ? 'strong' : ''}`}>
    <td>{t(label)}</td>
    {values ? <ComparisonCells values={values} variance={variance} showVariance={showVariance} format={format} money={fmtMoney} /> : <td className="num">{fmtMoney(value)}</td>}
  </tr>
);

function Comparison({ data, report, money: fmtMoney = money }) {
  const isCashFlow = report === 'cashflow';
  const showVariance = Boolean(data.variance);
  const [open, setOpen] = useState(() => new Set());
  const keys = isCashFlow ? data.sections.map((s) => s.title) : [];
  const colCount = (data.headers?.length ?? 0) + (showVariance ? 2 : 0);
  const colSpan = 1 + colCount;
  const section = (i) => {
    const s = data.sections[i];
    if (!s.totals) {
      return (
        <Fragment key={s.key ?? s.title}>
          <tr className="rep-section">
            <td>{t(s.title)}</td>
            {Array.from({ length: colCount }, (_, j) => <td key={j} />)}
          </tr>
          {s.rows.map((r) => (
            <tr key={r.key ?? r.label} className={r.strong ? 'rep-detail rep-total' : 'rep-detail'}>
              <td>{t(r.label)}</td>
              <ComparisonCells values={r.values} variance={r.variance} showVariance={showVariance} format={r.format} money={fmtMoney} />
            </tr>
          ))}
        </Fragment>
      );
    }
    return (
      <Section
        key={s.title}
        {...s}
        variance={data.variance?.[i]}
        showVariance={showVariance}
        preserveRows={isCashFlow}
        isOpen={isCashFlow ? open.has(s.title) : undefined}
        onToggle={isCashFlow ? () => setOpen((prev) => toggleReportFold(prev, s.title)) : undefined}
        money={fmtMoney}
      />
    );
  };
  const total = (i) => <Total key={data.totals[i].label} {...data.totals[i]} variance={data.variance?.[data.sections.length + i]} showVariance={showVariance} money={fmtMoney} />;
  return (
    <tbody>
      {isCashFlow && keys.length > 0 && (
        <tr className="no-export">
          <td colSpan={colSpan}>
            <ReportFoldAll keys={keys} open={open} onToggle={() => setOpen((prev) => toggleAllReportFolds(prev, keys))} />
          </td>
        </tr>
      )}
      {data.sections.map((_, i) => section(i))}
      {data.totals.map((_, i) => total(i))}
    </tbody>
  );
}

/** Build full unpaged, unfolded export rows and column types for General Ledger CSV/XLSX export. */
export function generalLedgerExportRows(db, { period, companyId, analyticAccountIds, groupByPartner = false, hideZeroLines = false, money: moneyProp } = {}) {
  const targetCompanyId = companyId && companyId !== 'all' ? Number(companyId) : null;
  const fmtMoney = moneyProp ?? reportMoney(db, targetCompanyId ?? period?.company_id);
  const negativeFormat = companyNegativeFormat(db, targetCompanyId ?? period?.company_id);
  const report = generalLedger(db, {
    ...period,
    company_id: targetCompanyId,
    analyticAccountIds,
    reviewMode: period?.reviewMode,
    groupByPartner,
    hideZeroLines,
  });
  const headers = ['Account', 'Date', 'Entry', 'Ref', 'Label', 'Partner', 'Currency', 'Initial Balance', 'Debit', 'Credit', 'Balance'].map((c) => t(c));
  const columnTypes = ['text', 'text', 'text', 'text', 'text', 'text', 'text', 'number', 'number', 'number', 'number'];
  const rows = [headers];
  const initialRow = (amount) => [t('Initial Balance'), '', '', '', '', '', '', fmtMoney(amount), '', '', fmtMoney(amount)];
  const lineRow = (l) => {
    const linePartner = l.partner_id ? (read(db, 'res.partner', l.partner_id)?.name ?? '') : '';
    const lineCurrency = l.currency_id && l.amount_currency != null
      ? formatCurrency(l.amount_currency, read(db, 'res.currency', l.currency_id), null, { negativeFormat })
      : '';
    return ['', l.date, l.move_name, l.ref || '', l.name || '', linePartner, lineCurrency, '', l.debit ? fmtMoney(l.debit) : '', l.credit ? fmtMoney(l.credit) : '', fmtMoney(l.balance)];
  };
  for (const r of report.rows) {
    rows.push([`${r.account.code} ${r.account.name}`, '', '', '', '', '', '', fmtMoney(r.initial), fmtMoney(r.debit), fmtMoney(r.credit), fmtMoney(r.end)]);
    if (groupByPartner) {
      if (r.initial) rows.push(initialRow(r.initial));
      for (const p of r.partners) {
        rows.push([p.partner_id ? p.name : t('No Partner'), '', '', '', '', '', '', fmtMoney(p.initial), fmtMoney(p.debit), fmtMoney(p.credit), fmtMoney(p.end)]);
        if (p.initial) rows.push(initialRow(p.initial));
        for (const l of p.lines) rows.push(lineRow(l));
      }
    } else {
      rows.push(initialRow(r.initial));
      for (const l of r.lines) rows.push(lineRow(l));
    }
  }
  rows.push([t('Total'), '', '', '', '', '', '', fmtMoney(report.totals.initial), fmtMoney(report.totals.debit), fmtMoney(report.totals.credit), fmtMoney(report.totals.end)]);
  return { rows, columnTypes };
}

function Ledger({ db, period, companyId, analyticAccountIds, groupByPartner = false, hideZeroLines = false, isPrinting = false, money: moneyProp }) {
  const targetCompanyId = companyId && companyId !== 'all' ? Number(companyId) : null;
  const fmtMoney = moneyProp ?? reportMoney(db, targetCompanyId ?? period?.company_id);
  const report = generalLedger(db, {
    ...period,
    company_id: targetCompanyId,
    analyticAccountIds,
    reviewMode: period?.reviewMode,
    groupByPartner,
    hideZeroLines,
  });
  const [open, setOpen] = useState(() => new Set());
  const [openPartners, setOpenPartners] = useState(() => new Set());
  const [limits, setLimits] = useState({});
  const limitOf = (key) => limits[key] ?? 80;
  const more = (key) => setLimits((prev) => ({ ...prev, [key]: (prev[key] ?? 80) + 80 }));
  const toggle = (id) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const togglePartner = (id) => setOpenPartners((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const renderInitialRow = (key, amount, indent = 0) => (
    <tr key={key} className="rep-detail">
      <td style={indent ? { paddingInlineStart: indent } : undefined}>{t('Initial Balance')}</td>
      <td /><td /><td /><td /><td /><td />
      <td className="num">{fmtMoney(amount)}</td>
      <td /><td />
      <td className="num">{fmtMoney(amount)}</td>
    </tr>
  );

  const renderLineRow = (l, key, indent = 0) => {
    const linePartner = l.partner_id ? (read(db, 'res.partner', l.partner_id)?.name ?? '') : '';
    const lineCurrency = l.currency_id && l.amount_currency != null
      ? formatCurrency(l.amount_currency, read(db, 'res.currency', l.currency_id))
      : '';
    return (
      <tr key={key} className="rep-detail">
        <td style={indent ? { paddingInlineStart: indent } : undefined} />
        <td>{l.date}</td>
        <td><a href={`#/open/account.move/${l.move_id}`}>{l.move_name}</a></td>
        <td>{l.ref || ''}</td>
        <td>{l.name || ''}</td>
        <td>{linePartner}</td>
        <td className="num">{lineCurrency}</td>
        <td />
        <td className="num">{l.debit ? fmtMoney(l.debit) : ''}</td>
        <td className="num">{l.credit ? fmtMoney(l.credit) : ''}</td>
        <td className="num">{fmtMoney(l.balance)}</td>
      </tr>
    );
  };

  return (
    <tbody>
      {report.rows.map((r) => {
        const a = r.account;
        const accountExpanded = isPrinting || open.has(a.id);
        return [
          <tr key={a.id} className="rep-section" onClick={() => toggle(a.id)} aria-expanded={open.has(a.id)}>
            <td><span className="caret">{open.has(a.id) ? '▾' : '▸'}</span> {a.code} {a.name}</td>
            <td /><td /><td /><td /><td /><td />
            {['initial', 'debit', 'credit', 'end'].map((column) => <td key={column} className="num"><a onClick={(e) => e.stopPropagation()} href={reportJournalItemsHref({ accountId: a.id, period: { ...period, analyticAccountIds }, companyId, column, trialOpening: column === 'initial' || column === 'end' })}>{fmtMoney(r[column])}</a></td>)}
          </tr>,
          ...(accountExpanded ? (
            groupByPartner ? [
              ...(r.initial ? [renderInitialRow(`${a.id}-open`, r.initial, 28)] : []),
              ...r.partners.flatMap((p) => {
                const pKey = `${a.id}-${p.partner_id ?? 'none'}`;
                const pName = p.partner_id ? p.name : t('No Partner');
                const partnerExpanded = isPrinting || openPartners.has(pKey);
                const visibleLines = isPrinting ? p.lines : p.lines.slice(0, limitOf(pKey));
                return [
                  <tr key={pKey} className="rep-partner rep-section-sub" onClick={() => togglePartner(pKey)} aria-expanded={openPartners.has(pKey)} style={{ cursor: 'pointer' }}>
                    <td style={{ paddingInlineStart: 28 }}><span className="caret">{openPartners.has(pKey) ? '▾' : '▸'}</span> {pName}</td>
                    <td /><td /><td /><td /><td /><td />
                    {['initial', 'debit', 'credit', 'end'].map((column) => <td key={column} className="num"><a onClick={(e) => e.stopPropagation()} href={reportJournalItemsHref({ accountId: a.id, partnerId: p.partner_id, period: { ...period, analyticAccountIds }, companyId, column, trialOpening: column === 'initial' || column === 'end' })}>{fmtMoney(p[column])}</a></td>)}
                  </tr>,
                  ...(partnerExpanded ? [
                    ...(p.initial ? [renderInitialRow(`${pKey}-open`, p.initial, 44)] : []),
                    ...visibleLines.map((l, i) => renderLineRow(l, `${pKey}-${i}`, 44)),
                    ...(!isPrinting && p.lines.length > limitOf(pKey) ? [<tr key={`${pKey}-more`} className="no-export"><td colSpan={11}><button type="button" className="btn sm" onClick={() => more(pKey)}>{t('Load more...')}</button></td></tr>] : []),
                  ] : []),
                ];
              }),
            ] : [
              renderInitialRow(`${a.id}-open`, r.initial, 0),
              ...(isPrinting ? r.lines : r.lines.slice(0, limitOf(a.id))).map((l, i) => renderLineRow(l, `${a.id}-${i}`, 0)),
              ...(!isPrinting && r.lines.length > limitOf(a.id) ? [<tr key={`${a.id}-more`} className="no-export"><td colSpan={11}><button type="button" className="btn sm" onClick={() => more(a.id)}>{t('Load more...')}</button></td></tr>] : []),
            ]
          ) : []),
        ];
      })}
      <tr className="rep-total strong">
        <td>{t('Total')}</td>
        <td /><td /><td /><td /><td /><td />
        <td className="num">{fmtMoney(report.totals.initial)}</td>
        <td className="num">{fmtMoney(report.totals.debit)}</td>
        <td className="num">{fmtMoney(report.totals.credit)}</td>
        <td className="num">{fmtMoney(report.totals.end)}</td>
      </tr>
    </tbody>
  );
}

const partnerName = (db, id) => read(db, 'res.partner', id)?.name ?? '—';

/** Box-based statutory return templates (side/scope boxes or tax-grid boxes), as opposed to the generic per-tax return. */
const isStatutoryTaxTemplate = (key) => ['boxes', 'grids'].includes(TAX_RETURN_TEMPLATES[key]?.mode);

export function resolveTaxReportTemplate(db, companyId, companies = null) {
  if (companyId && companyId !== 'all') {
    const template = resolveTaxReturnTemplate(db, { company_id: Number(companyId) });
    return isStatutoryTaxTemplate(template) ? template : null;
  }
  const scopeCompanies = companies ?? (db.settings?.allowed_company_ids
    ? companiesOf(db).filter((c) => db.settings.allowed_company_ids.includes(c.id))
    : companiesOf(db));
  const templates = new Set(scopeCompanies.map((c) => resolveTaxReturnTemplate(db, { company_id: c.id })));
  if (templates.size === 1) {
    const single = [...templates][0];
    return isStatutoryTaxTemplate(single) ? single : null;
  }
  return null;
}

const exportTaxReturnXml = (db, retOrSpec, baseName = retOrSpec?.name || 'tax-return') => {
  const safeBase = String(baseName).replace(/[^a-zA-Z0-9_-]+/g, '-');
  downloadXml(`${safeBase}.xml`, taxReturnToXml(db, retOrSpec));
};

const runUaeFafDownload = (format, db, retOrSpec, baseName, setError) => {
  const safeBase = String(baseName || 'faf').replace(/[^a-zA-Z0-9_-]+/g, '-');
  setError?.('');
  try {
    if (format === 'csv') {
      downloadCsv(`${safeBase}-faf.csv`, uaeAuditFileToCsv(db, retOrSpec));
    } else {
      downloadXml(`${safeBase}-faf.xml`, uaeAuditFileToXml(db, retOrSpec));
    }
  } catch (err) {
    setError?.(err?.message ?? '');
  }
};

export function TaxReportTable({ db, period, returnRecord = null }) {
  const [fafError, setFafError] = useState('');
  const safeBase = String(returnRecord?.name || 'tax-return').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const fmtMoney = reportMoney(db, returnRecord?.company_id ?? period?.company_id);
  const negativeFormat = companyNegativeFormat(db, returnRecord?.company_id ?? period?.company_id);
  const customReport = resolveReturnCustomReport(db, returnRecord || { company_id: period?.company_id });
  if (customReport) {
    let companyIds = [returnRecord?.company_id ?? period?.company_id ?? 1];
    try {
      companyIds = returnCompanies(db, returnRecord || period);
    } catch { /* fallback */ }
    const sections = evaluateReturnCustomReport(db, customReport, period, companyIds);
    const csvRows = [];
    const exportRows = [];
    const exportCellTypes = [];
    sections.forEach((sec, idx) => {
      const secCsvRows = configurableReportExportRows(sec.data, undefined, 'decimals', { negativeFormat, formatCsvNegatives: true });
      const secRows = configurableReportExportRows(sec.data, undefined, 'decimals', { negativeFormat });
      const secColTypes = sectionXlsxColumnTypes(sec.data);
      const head = sections.length === 1
        ? (secRows[0] ?? [])
        : [t(sec.section?.name ?? customReport.name), ...(secRows[0]?.slice(1) ?? [])];
      if (sections.length > 1 && idx > 0) {
        csvRows.push([]);
        exportRows.push([]);
        exportCellTypes.push([]);
      }
      csvRows.push(head);
      exportRows.push(head);
      exportCellTypes.push(head.map(() => 'text'));
      for (const dataRow of secCsvRows.slice(1)) csvRows.push(dataRow);
      for (const dataRow of secRows.slice(1)) {
        exportRows.push(dataRow);
        exportCellTypes.push(dataRow.map((_, cIdx) => secColTypes[cIdx] ?? 'text'));
      }
    });
    return (
      <div className="list-wrap">
        <div className="row" style={{ marginBottom: 8 }}>
          <button type="button" className="btn sm" onClick={() => downloadCsv(`${safeBase}.csv`, csvRows)}>{t('Export CSV')}</button>
          <button type="button" className="btn sm" onClick={() => downloadXlsx(`${safeBase}.xlsx`, exportRows, { sheetName: safeBase, cellTypes: exportCellTypes, negativeFormat })}>{t('Export XLSX')}</button>
        </div>
        {sections.map((sec, sIdx) => {
          const data = sec.data;
          const sectionTitle = sec.section?.name ?? customReport.name;
          return (
            <div key={sec.section?.id ?? `sec-${sIdx}`} style={sIdx > 0 ? { marginTop: 16 } : undefined}>
              {sections.length > 1 && <h4>{t(sectionTitle)}</h4>}
              <table className="list report">
                <thead>
                  <tr>
                    <th>{t(sectionTitle)}</th>
                    {(data.headers ?? []).map((h, idx) => {
                      const col = data.columnMeta?.[idx];
                      const isNum = !col || NUMERIC_FIGURE_TYPES.has(col.figure_type ?? 'monetary');
                      return <th key={idx} className={isNum ? 'num' : undefined}>{t(h)}</th>;
                    })}
                  </tr>
                </thead>
                <tbody>
                  {(data.rows ?? []).map((row, idx) => (
                    <tr key={row.code || row.id || idx} className={row.strong ? 'rep-total strong' : 'rep-detail'}>
                      <td style={{ paddingInlineStart: `${(Number(row.depth) || 0) * 16 + 8}px` }}>{t(row.name)}</td>
                      {(row.values ?? []).map((val, vIdx) => {
                        const col = data.columnMeta?.[vIdx];
                        const isNum = !col || NUMERIC_FIGURE_TYPES.has(col.figure_type ?? 'monetary');
                        const formatted = formatReportColumnValue(val, col ?? { figure_type: 'monetary' }, {
                          lang: uiLang,
                          formatMonetary: fmtMoney,
                          negativeFormat,
                        });
                        return <td key={vIdx} className={isNum ? 'num' : undefined}>{formatted}</td>;
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        })}
      </div>
    );
  }
  // Same resolution as the return's downloads: the return's own template, else its company's.
  const template = returnRecord ? resolveTaxReturnTemplate(db, returnRecord) : null;
  const isStatutory = Boolean(template && isStatutoryTaxTemplate(template));
  const adjusted = isStatutory && TAX_RETURN_TEMPLATES[template].boxes.some((b) => b.adjustment);
  const variant = isStatutory ? template : 'generic';
  const fafCompanyId = returnRecord?.company_id ?? period?.company_id ?? null;
  const isUaeReturn = template === 'ae_vat' && fafCompanyId != null && isUaeCompany(db, fafCompanyId);
  return (
    <div className="list-wrap">
      {returnRecord && (
        <div className="row" style={{ marginBottom: 8 }}>
          <button type="button" className="btn sm" onClick={() => downloadCsv(`${safeBase}.csv`, taxReturnToCsv(db, returnRecord))}>{t('Export CSV')}</button>
          <button type="button" className="btn sm" onClick={() => downloadXlsx(`${safeBase}.xlsx`, taxReturnToCsv(db, returnRecord), { sheetName: safeBase, columnTypes: ['text', 'text', 'number', 'number', ...(adjusted ? ['number'] : [])], negativeFormat })}>{t('Export XLSX')}</button>
          <button type="button" className="btn sm" onClick={() => exportTaxReturnXml(db, returnRecord, safeBase)}>{t('Export XML')}</button>
          {isUaeReturn && (
            <>
              <button type="button" className="btn sm" onClick={() => runUaeFafDownload('csv', db, returnRecord, safeBase, setFafError)}>{t('Export FAF (CSV)')}</button>
              <button type="button" className="btn sm" title={t('Application data export, not the FTA filing format')} onClick={() => runUaeFafDownload('xml', db, returnRecord, safeBase, setFafError)}>{t('Export Data (XML)')}</button>
            </>
          )}
          {fafError && <span role="alert">{t(fafError)}</span>}
        </div>
      )}
      <table className="list report">
        <thead>
          {isStatutory ? (
            <tr>
              <th>{t('Box')}</th>
              <th>{t('Description')}</th>
              <th className="num">{t('Base')}</th>
              <th className="num">{t('Tax')}</th>
              {adjusted && <th className="num">{t('Adjustment')}</th>}
            </tr>
          ) : (
            <tr>
              <th />
              <th className="num">{t('Base')}</th>
              <th className="num">{t('Tax')}</th>
            </tr>
          )}
        </thead>
        <Tax key={variant} db={db} period={period} variant={variant} money={fmtMoney} />
      </table>
    </div>
  );
}

/** The posted journal items behind one tax return box, shown under its row. */
function TaxBoxDetailRow({ db, returnOrPeriod, code, colSpan, money: fmtMoney = money }) {
  const { items, tax, base, adjustment } = taxBoxItems(db, returnOrPeriod, code);
  const adjusted = adjustment !== undefined;
  const accountDisplay = (accId) => {
    const acc = read(db, 'account.account', accId);
    return acc ? `${acc.code} ${acc.name}` : '—';
  };
  return (
    <tr className="tax-drill no-export">
      <td colSpan={colSpan}>
        <table className="list report">
          <thead>
            <tr>
              <th>{t('Date')}</th>
              <th>{t('Journal Entry')}</th>
              <th>{t('Account')}</th>
              <th>{t('Partner')}</th>
              <th>{t('Label')}</th>
              <th className="num">{t('Tax')}</th>
              {adjusted && <th className="num">{t('Adjustment')}</th>}
            </tr>
          </thead>
          <tbody>
            {items.length === 0
              ? <tr><td colSpan={adjusted ? 7 : 6}>{t('No records found.')}</td></tr>
              : items.map((it, idx) => (
                <tr key={`${it.move_id}-${it.account_id}-${idx}`}>
                  <td>
                    {it.date}
                    {it.taxable_supply_date && it.taxable_supply_date !== it.date
                      ? <>{' '}<span className="muted">{t('Taxable: {date}', { date: it.taxable_supply_date })}</span></>
                      : null}
                  </td>
                  <td><a href={`#/open/account.move/${it.move_id}`}>{it.move_name}</a></td>
                  <td>{accountDisplay(it.account_id)}</td>
                  <td>{partnerName(db, it.partner_id)}</td>
                  <td>{it.name || '—'}</td>
                  <td className="num">{fmtMoney(it.tax)}</td>
                  {adjusted && <td className="num">{fmtMoney(it.adjustment ?? 0)}</td>}
                </tr>
              ))}
          </tbody>
          <tfoot>
            <tr className="rep-total"><td colSpan={5}>{t('Total')}</td><td className="num">{fmtMoney(tax)}</td>{adjusted && <td className="num">{fmtMoney(adjustment)}</td>}</tr>
            <tr><td colSpan={5}>{t('Base')}</td><td className="num">{fmtMoney(base)}</td></tr>
          </tfoot>
        </table>
      </td>
    </tr>
  );
}

/** Statutory boxes for `spec`, or the model's error (e.g. a scope mixing company currencies) for the report to show. */
function statutoryReturn(db, spec) {
  try {
    return { ...taxReturnBoxes(db, spec), error: null };
  } catch (error) {
    return { boxes: [], totals: {}, error: error.message };
  }
}

/** A report body row that explains why the statutory boxes could not be built. */
const StatutoryError = ({ message, colSpan }) => <tbody><tr><td colSpan={colSpan} className="text-warning">{t(message)}</td></tr></tbody>;

/** A box amount that toggles its drill-down row. */
function TaxAmountToggle({ value, open, onToggle, money: fmtMoney = money }) {
  return <button type="button" className="tax-drill-toggle" aria-expanded={open} onClick={onToggle}>{fmtMoney(value)}</button>;
}

export function Tax({ db, period, periods, companyId = 'all', variant = null, money: moneyProp }) {
  const effectiveCompanyId = companyId && companyId !== 'all' ? Number(companyId) : (period?.company_id ?? null);
  const fmtMoney = moneyProp ?? reportMoney(db, effectiveCompanyId);
  const effectivePeriod = effectiveCompanyId ? { ...period, company_id: effectiveCompanyId } : period;
  const countryTemplateKey = resolveTaxReportTemplate(db, companyId);
  const activeVariant = variant ?? (countryTemplateKey ?? 'generic');
  const [openBoxes, setOpenBoxes] = useState(() => new Set());
  const toggleBox = (code) => setOpenBoxes((prev) => {
    const next = new Set(prev);
    if (next.has(code)) next.delete(code);
    else next.add(code);
    return next;
  });

  if (periods) {
    const taxFilter = {
      ...(period?.taxIds?.length ? { taxIds: period.taxIds } : {}),
      ...(period?.fiscalPositionId && period.fiscalPositionId !== 'all' ? { fiscalPositionId: period.fiscalPositionId } : {}),
    };
    const specs = periods.map((p) => ({ ...p, reviewMode: period?.reviewMode, journalIds: period?.journalIds, ...(effectiveCompanyId ? { company_id: effectiveCompanyId } : {}), ...taxFilter, tax_return_template: activeVariant }));
    const statutory = activeVariant === 'generic' ? [] : specs.map((spec) => statutoryReturn(db, spec));
    const failed = statutory.find((r) => r.error);
    if (failed) return <StatutoryError message={failed.error} colSpan={2 + specs.length * 2} />;
    const reports = activeVariant === 'generic' ? specs.map((spec) => genericTaxRows(taxesByTax(db, spec))) : statutory.map((r) => r.boxes);
    const rowKey = (row) => activeVariant === 'generic' ? taxItemKey({ ...row, tax_name: row.name }) : row.code;
    const rowsByReport = reports.map((rows) => new Map(rows.map((row) => [rowKey(row), row])));
    const keys = new Map(reports.flatMap((rows) => rows.map((row) => [rowKey(row), row])));
    const gridReports = activeVariant === 'generic' ? specs.map((spec) => taxesByGrid(db, spec)) : [];
    const gridsByReport = gridReports.map((rows) => new Map(rows.map((row) => [row.id, row])));
    const grids = new Map(gridReports.flatMap((rows) => rows.map((row) => [row.id, row])));
    const totals = specs.map((spec) => taxReport(db, spec));
    const renderRows = (rows) => rows.map((row) => <tr key={rowKey(row)} className="rep-detail">{activeVariant !== 'generic' && <td>{row.code}</td>}<td>{t(row.label ?? row.name)}</td>{rowsByReport.flatMap((byKey, index) => { const value = byKey.get(rowKey(row)); return ['base', 'tax'].map((key) => <td key={`${index}-${key}`} className="num">{activeVariant === 'generic' && row.tax_id ? <a href={reportJournalItemsHref({ period: specs[index], companyId: effectiveCompanyId, taxId: row.tax_id, taxKind: key, taxSide: row.side })}>{fmtMoney(value?.[key] ?? 0)}</a> : fmtMoney(value?.[key] ?? 0)}</td>); })}</tr>);
    const section = (title) => <tr className="rep-section"><td>{t(title)}</td>{periods.flatMap((_, index) => [<td key={`${index}-base`} />, <td key={`${index}-tax`} />])}</tr>;
    const mergedRows = [...keys.values()];
    return <tbody>
      {activeVariant === 'generic' ? <>{section('Sales')}{renderRows(mergedRows.filter((row) => row.side === 'sale'))}{section('Purchases')}{renderRows(mergedRows.filter((row) => row.side === 'purchase'))}</> : renderRows(mergedRows)}
      {grids.size > 0 && section('Tax Grids')}
      {[...grids.values()].map((row) => <tr key={`grid-${row.id}`} className="rep-detail"><td>{row.name}</td>{gridsByReport.flatMap((byId, index) => { const value = byId.get(row.id); return ['base', 'tax'].map((key) => <td key={`${index}-${key}`} className="num">{fmtMoney(value?.[key] ?? 0)}</td>); })}</tr>)}
      {activeVariant === 'generic' && GENERIC_TAX_TOTALS.map(({ key, label, strong }) => <tr key={key} className={`rep-total ${strong ? 'strong' : ''}`}><td>{t(label)}</td>{totals.flatMap((total, index) => [<td key={`${index}-base`} />, <td key={`${index}-tax`} className="num">{fmtMoney(total[key])}</td>])}</tr>)}
    </tbody>;
  }

  if (activeVariant !== 'generic') {
    const returnSpec = { ...effectivePeriod, tax_return_template: activeVariant };
    const { boxes, totals: returnTotals, error } = statutoryReturn(db, returnSpec);
    if (error) return <StatutoryError message={error} colSpan={4} />;
    const templateSpec = TAX_RETURN_TEMPLATES[activeVariant];
    const payableCode = templateSpec?.boxes?.find((b) => b.kind === 'net_payable' || b.netPayable)?.code;
    const adjusted = boxes.some((b) => b.adjustment !== undefined);
    const unreported = returnTotals.unreported ?? 0;
    return (
      <tbody>
        {unreported !== 0 && (
          <tr className="rep-detail"><td colSpan={adjusted ? 5 : 4} className="text-warning">{t('Booked tax of {amount} is on no return box; fix the taxes or tax grids of those journal items.', { amount: fmtMoney(unreported) })}</td></tr>
        )}
        {boxes.map((b) => (
          <Fragment key={b.code}>
            <tr className={b.kind === 'total' ? `rep-total ${b.code === payableCode ? 'strong' : ''}` : 'rep-detail'}>
              <td>{b.code}</td>
              <td>{t(b.label)}</td>
              <td className="num">
                <TaxAmountToggle value={b.base} open={openBoxes.has(b.code)} onToggle={() => toggleBox(b.code)} money={fmtMoney} />
              </td>
              <td className="num">
                <TaxAmountToggle value={b.tax} open={openBoxes.has(b.code)} onToggle={() => toggleBox(b.code)} money={fmtMoney} />
              </td>
              {adjusted && <td className="num">{b.adjustment === undefined ? '' : <TaxAmountToggle value={b.adjustment} open={openBoxes.has(b.code)} onToggle={() => toggleBox(b.code)} money={fmtMoney} />}</td>}
            </tr>
            {openBoxes.has(b.code) && (
              <TaxBoxDetailRow db={db} returnOrPeriod={returnSpec} code={b.code} colSpan={adjusted ? 5 : 4} money={fmtMoney} />
            )}
          </Fragment>
        ))}
      </tbody>
    );
  }

  const r = taxReport(db, effectivePeriod);
  const byTax = taxesByTax(db, effectivePeriod);
  const grids = taxesByGrid(db, effectivePeriod);
  const genericReturnSpec = { ...effectivePeriod, tax_return_template: 'generic' };

  const rows = genericTaxRows(byTax);

  const renderSection = (title, rows) => (
    <>
      <tr className="rep-section"><td>{t(title)}</td><td /><td /></tr>
      {rows.map((x) => (
        <Fragment key={x.code}>
          <tr className="rep-detail">
            <td>{x.name}</td>
            <td className="num">
              {x.tax_id ? <><a href={reportJournalItemsHref({ period: effectivePeriod, companyId: effectiveCompanyId, taxId: x.tax_id, taxKind: 'base', taxSide: x.side })}>{fmtMoney(x.base)}</a>{' '}<button type="button" className="tax-drill-toggle no-export" aria-label={t('Details')} aria-expanded={openBoxes.has(x.code)} onClick={() => toggleBox(x.code)}>{openBoxes.has(x.code) ? '▾' : '▸'}</button></> : <TaxAmountToggle value={x.base} open={openBoxes.has(x.code)} onToggle={() => toggleBox(x.code)} money={fmtMoney} />}
            </td>
            <td className="num">
              {x.tax_id ? <a href={reportJournalItemsHref({ period: effectivePeriod, companyId: effectiveCompanyId, taxId: x.tax_id, taxKind: 'tax', taxSide: x.side })}>{fmtMoney(x.tax)}</a> : <TaxAmountToggle value={x.tax} open={openBoxes.has(x.code)} onToggle={() => toggleBox(x.code)} money={fmtMoney} />}
            </td>
          </tr>
          {openBoxes.has(x.code) && (
            <TaxBoxDetailRow db={db} returnOrPeriod={genericReturnSpec} code={x.code} colSpan={3} money={fmtMoney} />
          )}
        </Fragment>
      ))}
    </>
  );

  const renderTotalLine = (label, code, value, strong) => (
    <Fragment key={code}>
      <tr className={`rep-total ${strong ? 'strong' : ''}`}>
        <td>{t(label)}</td>
        <td />
        <td className="num">
          <TaxAmountToggle value={value} open={openBoxes.has(code)} onToggle={() => toggleBox(code)} money={fmtMoney} />
        </td>
      </tr>
      {openBoxes.has(code) && (
        <TaxBoxDetailRow db={db} returnOrPeriod={genericReturnSpec} code={code} colSpan={3} money={fmtMoney} />
      )}
    </Fragment>
  );

  return (
    <tbody>
      {renderSection('Sales', rows.filter((x) => x.side === 'sale'))}
      {renderSection('Purchases', rows.filter((x) => x.side === 'purchase'))}
      {grids.length > 0 && <tr className="rep-section"><td>{t('Tax Grids')}</td><td /><td /></tr>}
      {grids.map((x) => <tr key={x.id} className="rep-detail"><td>{x.name}</td><td className="num">{fmtMoney(x.base)}</td><td className="num">{fmtMoney(x.tax)}</td></tr>)}
      {GENERIC_TAX_TOTALS.map(({ key, code, label, strong }) => renderTotalLine(label, code, r[key], strong))}
    </tbody>
  );
}

function DetailComparison({ db, data, report, companyId, variant, taxIds, fiscalPositionId = null, money: fmtMoney = money }) {
  const [open, setOpen] = useState(null);
  const isStatutoryTax = report === 'tax' && variant !== 'generic';
  const width = (isStatutoryTax ? 2 : 1) + data.periods.length * (report === 'tax' ? 2 : 3);
  return <tbody>{data.rows.map((row) => <Fragment key={row.id}>
    <tr className={row.kind === 'total' ? 'rep-total' : row.kind === 'section' ? 'rep-section' : 'rep-detail'}>
      {isStatutoryTax && <td>{row.code ?? ''}</td>}
      <td>{row.accountId ? <a href={`#/open/account.account/${row.accountId}`}>{row.label}</a> : t(row.label)}</td>
      {row.kind === 'section' && row.columns.every((c) => !c?.values || c.values.every((v) => v == null))
        ? data.periods.flatMap((_, index) => (report === 'tax' ? [<td key={`${index}-0`} />, <td key={`${index}-1`} />] : [<td key={`${index}-0`} />, <td key={`${index}-1`} />, <td key={`${index}-2`} />]))
        : row.columns.flatMap((column, index) => (column?.values ?? Array(report === 'tax' ? 2 : 3).fill(0)).map((value, j) => (
            <td key={`${index}-${j}`} className="num">
              {report === 'tax' && column?.code ? (
                <TaxAmountToggle value={value} open={open === `${row.id}:${index}`} onToggle={() => setOpen(open === `${row.id}:${index}` ? null : `${row.id}:${index}`)} money={fmtMoney} />
              ) : (
                value == null ? '' : fmtMoney(value)
              )}
            </td>
          ))
      )}
    </tr>
    {report === 'tax' && row.columns.map((column, index) => column?.code && open === `${row.id}:${index}` ? (
      <TaxBoxDetailRow key={index} db={db} returnOrPeriod={{ ...data.periods[index], company_id: companyId === 'all' ? null : Number(companyId), tax_return_template: variant, ...(taxIds?.length ? { taxIds } : {}), ...(fiscalPositionId && fiscalPositionId !== 'all' ? { fiscalPositionId } : {}) }} code={column.code} colSpan={width} money={fmtMoney} />
    ) : null)}
  </Fragment>)}</tbody>;
}

const Aged = (kind) => function AgedBody({ db, period, companyId, agingOptions, partnerIds, agedData = null, money: moneyProp }) {
  const fmtMoney = moneyProp ?? reportMoney(db, companyId);
  const company = companyId && companyId !== 'all' ? Number(companyId) : null;
  const cutoff = agedReportDate(period.to);
  const result = agedData ?? agedBalance(db, kind, cutoff, company, { ...agingOptions, reviewMode: period.reviewMode });
  const { buckets } = result;
  const allRows = result.rows;
  const rows = partnerIds?.length ? allRows.filter((row) => partnerIds.includes(row.partner_id)) : allRows;
  const [open, setOpen] = useState(() => new Set());
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  return (
    <tbody>
      {rows.map((r) => <Fragment key={r.partner_id ?? 'unknown'}>
        <tr className="rep-detail">
          <td>
            <button type="button" className="btn sm" aria-expanded={open.has(r.partner_id)} onClick={() => setOpen((prev) => { const next = new Set(prev); if (next.has(r.partner_id)) next.delete(r.partner_id); else next.add(r.partner_id); return next; })}>{open.has(r.partner_id) ? '▾' : '▸'}</button>{' '}
            {r.partner_id != null ? (
              <a href={`#/open/res.partner/${r.partner_id}`}>{partnerName(db, r.partner_id)}</a>
            ) : (
              <span>{t('Unknown Partner')}</span>
            )}{' '}
            {kind === 'receivable' && r.partner_id && company && <a href={statementUrl([r.partner_id], { companyId: company, ...period })}>{t('Customer Statement')}</a>}
          </td>
          <td />
          <td /><td /><td /><td />
          {buckets.map(([k]) => <td key={k} className="num">{r[k] ? <a href={reportJournalItemsHref({ partnerId: r.partner_id, companyId: company, period: { ...period, from: null, to: cutoff }, agedKind: kind, agedBucket: k, agingInterval: agingOptions?.aging_interval ?? 30, agingBasedOn: agingOptions?.aging_based_on ?? 'base_on_maturity_date' })}>{fmtMoney(r[k])}</a> : ''}</td>)}
          <td className="num">{fmtMoney(r.total)}</td>
        </tr>
        {open.has(r.partner_id) && r.invoices.map((detail) => (
          <AgedDetailRow key={detail.move_id} db={db} buckets={buckets} detail={detail} money={fmtMoney} />
        ))}
      </Fragment>)}
      <tr className="rep-total strong"><td>{t('Total')}</td><td /><td /><td /><td /><td />{buckets.map(([k]) => <td key={k} className="num">{fmtMoney(sum(k))}</td>)}<td className="num">{fmtMoney(sum('total'))}</td></tr>
    </tbody>
  );
};

const FOLLOWUP_FILTER_LABELS = {
  all: 'All Overdue',
  in_need_of_action: 'In need of action',
  postponed: 'Postponed',
};

const formatSummaryTotals = (totalsList, key) => (
  totalsList.length === 1
    ? formatCurrency(totalsList[0][key], totalsList[0].currency)
    : totalsList.map((x) => `${formatCurrency(x[key], x.currency, '')} ${x.currency.name}`).join(', ')
);

/** Build structured export rows for Follow-up Reports with company header, customer lines, and level/status summary. */
export function followUpReportExportRows(db, sourceDb, { allowed, statusFilter = 'all', at = today() } = {}) {
  const reportData = followUpReportData(db, allowed, statusFilter, at);
  const rows = [];
  if (allowed.length === 1) {
    const comp = documentCompany(sourceDb ?? db, { company_id: allowed[0] }) ?? read(sourceDb ?? db, 'res.company', allowed[0]);
    if (comp?.name) rows.push([comp.name]);
    if (comp) {
      for (const line of addressLines(comp, t('Tax ID'))) rows.push([line]);
    }
  } else if (allowed.length > 1) {
    const names = allowed.map((cId) => read(sourceDb ?? db, 'res.company', cId)?.name ?? `Company ${cId}`);
    rows.push([names.join(', ')]);
  }
  rows.push([t('Follow-up Reports')]);
  rows.push([t('As of Date'), reportData.at, t('Follow-up Status'), t(FOLLOWUP_FILTER_LABELS[statusFilter] ?? 'All Overdue')]);
  rows.push([]);
  const headerRowCount = rows.length + 1;
  rows.push([t('Customer'), t('Follow-up Level'), t('Follow-up Status'), t('Oldest Due'), t('Total Due'), t('Total Overdue')]);

  const multiCompany = allowed.length > 1;
  for (const cId of allowed) {
    const items = reportData.companyGroups.get(cId) ?? [];
    if (!items.length) continue;
    if (multiCompany) {
      const compName = read(sourceDb ?? db, 'res.company', cId)?.name ?? `Company ${cId}`;
      rows.push([compName]);
    }
    for (const item of items) {
      const statusText = item.postponed
        ? `${t('Postponed')} (${item.compLine.followup_next_action_date})`
        : t(item.displayStatusLabel);
      rows.push([
        partnerName(db, item.partner_id),
        item.levelName ?? '—',
        statusText,
        item.oldest ?? '—',
        formatCurrency(item.info.total_due, item.compCurr),
        formatCurrency(item.info.total_overdue, item.compCurr),
      ]);
    }
  }

  rows.push([]);
  rows.push([t('Follow-up Status Summary'), t('Customers'), '', '', t('Total Due'), t('Total Overdue')]);
  for (const s of reportData.statusSummary) {
    rows.push([t(s.label), String(s.count), '', '', formatSummaryTotals(s.totals, 'due'), formatSummaryTotals(s.totals, 'overdue')]);
  }
  rows.push([t('Follow-up Level Summary'), t('Customers'), '', '', t('Total Due'), t('Total Overdue')]);
  for (const l of reportData.levelSummary) {
    rows.push([l.key === 'none' ? t(l.label) : l.label, String(l.count), '', '', formatSummaryTotals(l.totals, 'due'), formatSummaryTotals(l.totals, 'overdue')]);
  }
  rows.push([t('Total'), String(reportData.totalCount), '', '', formatSummaryTotals(reportData.grandTotals, 'due'), formatSummaryTotals(reportData.grandTotals, 'overdue')]);

  return {
    rows,
    headerRowCount,
    columnTypes: ['text', 'text', 'text', 'text', 'number', 'number'],
  };
}

function FollowUpActions({ db, reminder, companyId, at = today(), onPostpone = null, onUnpostpone = null }) {
  const [open, setOpen] = useState(false);
  const [postponeState, setPostponeState] = useState(null);
  const liveAt = today();
  const partner = read(db, 'res.partner', reminder.partner_id);
  const email = partner?.email?.trim();
  const lvl = followUpLevel(db, reminder, at);
  const channels = levelChannels(lvl);
  const channel = levelChannel(lvl);
  const isManual = partner?.followup_reminder_type === 'manual';
  const fallbackChannel = partner?.phone?.trim() ? 'phone' : 'letter';
  const manualChannel = ['sms', 'phone', 'letter'].includes(channel) ? channel : (isManual && !email ? fallbackChannel : 'email');
  const hasSms = channels.includes('sms');
  const isDual = hasSms && channels.includes('email');
  const hasPhone = Boolean(partner?.mobile?.trim() || partner?.phone?.trim());
  const confirmChannel = isDual && email ? 'email' : manualChannel;
  const postponed = isPartnerFollowUpPostponed(db, partner, companyId, liveAt);
  const pendingLetter = Boolean(partner?.followup_lines?.find((l) => l.company_id === companyId)?.followup_pending_letter);
  const mailDraft = email ? followUpEmail(db, reminder, lvl, partner) : null;

  return <>
    <button type="button" className="btn sm" onClick={() => setOpen(true)}>{t('Send')}</button>{' '}
    {open && <FollowUpWizard partnerId={reminder.partner_id} companyId={companyId} onClose={() => setOpen(false)} />}
    {mailDraft && <><a className="btn sm" href={`mailto:${mailDraft.to}?subject=${encodeURIComponent(mailDraft.subject)}&body=${encodeURIComponent(mailDraft.text)}`}
      onClick={() => commit(openManualFollowUp(getDb(), reminder.partner_id, liveAt, { scope: getDb(), companyId }))}>{t('Open Reminder in Mail App')}</a>{' '}</>}
    {(confirmChannel !== 'email' || email) &&
      <button type="button" className="btn sm" onClick={() => commit(logManualFollowUp(getDb(), reminder.partner_id, liveAt, { scope: getDb(), companyId, channel: confirmChannel }))}>{t('Confirm Sent')}</button>}
    {isDual && hasPhone && <>
      {' '}<button type="button" className="btn sm" onClick={() => commit(logManualFollowUp(getDb(), reminder.partner_id, liveAt, { scope: getDb(), companyId, channel: 'sms' }))}>{t('Send SMS')}</button>
    </>}
    {pendingLetter && <>
      {' '}<a className="btn sm" href={`#/print/followup/${reminder.partner_id}?company=${companyId}`}>{t('Print Letter')}</a>
      {' '}<button type="button" className="btn sm" onClick={() => commit(logManualFollowUp(getDb(), reminder.partner_id, liveAt, { scope: getDb(), companyId, channel: 'letter', ignoreNextActionDate: true }))}>{t('Mark letter as printed')}</button>
    </>}
    {' '}<button type="button" className="btn sm" onClick={() => (onPostpone ? onPostpone(reminder.partner_id, companyId) : setPostponeState({ spec: postponeFollowUpWizardSpec(), error: '' }))}>{t('Postpone')}</button>
    {postponed && <>
      {' '}<button type="button" className="btn sm" onClick={() => (onUnpostpone ? onUnpostpone(reminder.partner_id, companyId) : commit(unpostponeFollowUp(getDb(), [reminder.partner_id], { companyId, at: liveAt })))}>{t('Unpostpone')}</button>
    </>}
    {!onPostpone && postponeState && (
      <Wizard
        db={db}
        spec={postponeState.spec}
        error={postponeState.error}
        onConfirm={(values) => {
          try {
            const next = postponeFollowUp(getDb(), [reminder.partner_id], values.date, { companyId });
            commit(next);
            setPostponeState(null);
          } catch (e) {
            setPostponeState((prev) => (prev ? { ...prev, error: t(e.message) } : prev));
          }
        }}
        onCancel={() => setPostponeState(null)}
      />
    )}
  </>;
}

export function FollowUps({ db, sourceDb, period, companyId = 'all', statusFilter = 'all', selectedKeys = null, onToggle = null, onPostpone = null, onUnpostpone = null, isPrinting = false }) {
  const settingsAllowed = (sourceDb ?? db).settings?.allowed_company_ids ?? [currentCompany(sourceDb ?? db)];
  const allowed = companyId === 'all'
    ? settingsAllowed
    : settingsAllowed.filter((id) => id === Number(companyId));
  const multiCompany = allowed.length > 1;
  const at = (period?.to && validDate(period.to)) ? period.to : today();
  const reportData = followUpReportData(db, allowed, statusFilter, at);
  const { companyGroups } = reportData;

  const renderCustomerLines = (f, cId) => {
    const { compCurr, info, compLine, postponed, levelName, displayStatusLabel } = f;
    const rowKey = `${cId}:${f.partner_id}`;
    return (
      <Fragment key={`${cId}-${f.partner_id}`}>
        <tr className="rep-detail">
          <td>
            {onToggle && !isPrinting && (
              <span className="no-export">
                <input
                  type="checkbox"
                  aria-label={partnerName(db, f.partner_id)}
                  checked={Boolean(selectedKeys?.has(rowKey))}
                  onChange={() => onToggle(rowKey)}
                />{' '}
              </span>
            )}
            <a href={`#/open/res.partner/${f.partner_id}`}>{partnerName(db, f.partner_id)}</a>{' '}
            {levelName && (
              <>
                <span className="badge">{levelName}</span>{' '}
              </>
            )}
            {postponed ? (
              <>
                <span className="badge badge-info">{t('Postponed')} ({compLine.followup_next_action_date})</span>{' '}
              </>
            ) : (
              <>
                <span className="badge">{t(displayStatusLabel)}</span>{' '}
              </>
            )}
            {compLine?.followup_pending_letter && (
              <>
                <span className="badge">{t('Pending Letter')}</span>{' '}
              </>
            )}
            {!isPrinting && (
              <span className="no-export">
                <FollowUpActions db={db} reminder={f} companyId={cId} at={at} onPostpone={onPostpone} onUnpostpone={onUnpostpone} />
              </span>
            )}
          </td>
          <td className="num">{f.oldest ?? '—'}</td>
          <td className="num">{formatCurrency(info.total_due, compCurr)}</td>
          <td className="num">{formatCurrency(info.total_overdue, compCurr)}</td>
        </tr>
        {info.lines.length > 0 && (
          <tr className="rep-detail no-export">
            <td colSpan={4} style={{ paddingLeft: '1.5rem', paddingBottom: '1rem' }}>
              <table className="list report" style={{ margin: '0.25rem 0', width: '100%' }}>
                <thead>
                  <tr>
                    <th>{t('Invoice Date')}</th>
                    <th>{t('Due Date')}</th>
                    <th>{t('Number')}</th>
                    <th>{t('Reference')}</th>
                    <th className="num">{t('Residual Amount')}</th>
                    <th>{t('Overdue')}</th>
                  </tr>
                </thead>
                <tbody>
                  {info.lines.map((l, i) => (
                    <tr key={l.move_id ? `${l.move_id}-${i}` : i}>
                      <td>{l.invoice_date}</td>
                      <td>{l.due_date}</td>
                      <td><a href={`#/open/account.move/${l.move_id}`}>{l.number}</a></td>
                      <td>{l.reference}</td>
                      <td className="num">{formatCurrency(l.residual_amount, compCurr)}</td>
                      <td>{l.is_credit ? '—' : (l.is_overdue ? t('Overdue') : '—')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </td>
          </tr>
        )}
      </Fragment>
    );
  };

  const summaryRows = reportData.totalCount > 0 ? (
    <>
      <tr className="rep-section">
        <td colSpan={4}><strong>{t('Follow-up Status Summary')}</strong></td>
      </tr>
      {reportData.statusSummary.map((s) => (
        <tr key={`status-${s.key}`} className="rep-detail">
          <td>{t(s.label)}</td>
          <td className="num">{s.count}</td>
          <td className="num">{formatSummaryTotals(s.totals, 'due')}</td>
          <td className="num">{formatSummaryTotals(s.totals, 'overdue')}</td>
        </tr>
      ))}
      <tr className="rep-section">
        <td colSpan={4}><strong>{t('Follow-up Level Summary')}</strong></td>
      </tr>
      {reportData.levelSummary.map((l) => (
        <tr key={`level-${l.key}`} className="rep-detail">
          <td>{l.key === 'none' ? t(l.label) : l.label}</td>
          <td className="num">{l.count}</td>
          <td className="num">{formatSummaryTotals(l.totals, 'due')}</td>
          <td className="num">{formatSummaryTotals(l.totals, 'overdue')}</td>
        </tr>
      ))}
      <tr className="rep-total strong">
        <td>{t('Total')}</td>
        <td className="num">{reportData.totalCount}</td>
        <td className="num">{formatSummaryTotals(reportData.grandTotals, 'due')}</td>
        <td className="num">{formatSummaryTotals(reportData.grandTotals, 'overdue')}</td>
      </tr>
    </>
  ) : null;

  if (multiCompany) {
    const sections = allowed
      .map((cId) => ({
        company: read(sourceDb ?? db, 'res.company', cId) ?? { id: cId, name: `Company ${cId}` },
        items: companyGroups.get(cId) ?? [],
      }))
      .filter((sec) => sec.items.length > 0);

    return (
      <tbody>
        {sections.map(({ company, items }) => (
          <Fragment key={company.id}>
            <tr className="rep-section">
              <td colSpan={4}><strong>{company.name}</strong></td>
            </tr>
            {items.map((f) => renderCustomerLines(f, company.id))}
          </Fragment>
        ))}
        {summaryRows}
      </tbody>
    );
  }

  const singleCompanyId = allowed[0] ?? currentCompany(db);
  const singleItems = companyGroups.get(singleCompanyId) ?? [];

  return (
    <tbody>
      {singleItems.map((f) => renderCustomerLines(f, singleCompanyId))}
      {summaryRows}
    </tbody>
  );
}

export function Budget({ db, period, periods = null, companyId = 'all', analyticAccountIds = [], budgetId = '', groupBy = '', includeDraft = false, money: moneyProp }) {
  const fmtMoney = moneyProp ?? money;
  const lineLabel = (l) => {
    const analytic = read(db, 'account.analytic.account', l.analytic_account_id)?.name;
    const acc = read(db, 'account.account', l.account_id);
    const general = acc ? `${acc.code} ${acc.name}` : l.general_account;
    return [analytic, general].filter(Boolean).join(' · ') || '—';
  };
  const targetPeriods = periods?.length ? periods : [period];
  const minFrom = targetPeriods.map((p) => p.from).filter(Boolean).sort()[0];
  const maxTo = targetPeriods.map((p) => p.to).filter(Boolean).sort().at(-1);
  const datesOverlap = (from1, to1, from2, to2) =>
    (!to1 || !from2 || to1 >= from2) && (!from1 || !to2 || from1 <= to2);
  const zeroBudgetLine = (line) => ({
    ...line,
    planned_amount: 0,
    achieved_amount: 0,
    committed_amount: 0,
    budget_variance: 0,
    achievement: 0,
    budget_achievement: 0,
    budget_theoretical: 0,
    analytic_lines: [],
    commitment_lines: [],
    incomplete_lines: [],
    unresolved_stock_lines: [],
  });
  const colSpan = 1 + targetPeriods.length * 5;
  const budgets = filterReportBudgets(db, { companyId, from: minFrom, to: maxTo, budgetId, includeDraft }).map((b) => {
    const company = b.company_id ? read(db, 'res.company', b.company_id) : null;
    const companyMissing = !company;
    let currency = null;
    const periodReports = [];
    let reportError = null;
    const baseBudgetLines = (b.lines ?? []).filter((line) => {
      if (!analyticAccountIds?.length) return true;
      return line.analytic_account_id && analyticAccountIds.includes(line.analytic_account_id);
    });
    if (!companyMissing) {
      try {
        currency = budgetCurrency(db, company.id);
      } catch (error) {
        reportError = error instanceof Error ? error.message : String(error);
      }
      if (currency) {
        for (const p of targetPeriods) {
          const budgetOverlaps = datesOverlap(b.date_from, b.date_to, p.from, p.to);
          if (!budgetOverlaps) {
            periodReports.push({ period: p, lines: baseBudgetLines.map(zeroBudgetLine), error: null });
          } else {
            try {
              const asOfDate = p.to && p.to < today() ? p.to : today();
              const rawLines = b.lines?.length
                ? budgetReport(db, b.id, asOfDate, { period: p, company_id: company.id, analyticAccountIds })
                : [];
              const lines = rawLines.map((line) => {
                const lineFrom = line.date_from || b.date_from;
                const lineTo = line.date_to || b.date_to;
                return !datesOverlap(lineFrom, lineTo, p.from, p.to) ? zeroBudgetLine(line) : line;
              });
              periodReports.push({ period: p, lines, error: null });
            } catch (error) {
              const pErr = error instanceof Error ? error.message : String(error);
              if (!reportError) reportError = pErr;
              periodReports.push({ period: p, lines: [], error: pErr });
            }
          }
        }
      }
    }
    const hiddenByAnalytic = !companyMissing && !reportError && analyticAccountIds?.length && periodReports.every((pr) => pr.lines.length === 0);
    const firstReportLines = periodReports.find((pr) => !pr.error && pr.lines.length > 0)?.lines ?? baseBudgetLines;
    return { b, company, companyMissing, currency, periodReports, reportError, firstReportLines, hiddenByAnalytic };
  }).filter((item) => !item.hiddenByAnalytic);

  const renderLineRows = (key, label, periodLines, currency) => {
    const detailLine = periodLines[0]?.line;
    // Migrated analytic items whose financial account is unresolved cannot be classified: say so, with a link to each.
    const incomplete = [...new Map(periodLines.flatMap((pl) => pl.line?.incomplete_lines ?? []).map((item) => [item.id, item])).values()];
    // Order-linked bill lines on balance sheet accounts posted before billed stock was marked: listed, not counted.
    const unresolvedStock = [...new Map(periodLines.flatMap((pl) => pl.line?.unresolved_stock_lines ?? []).map((item) => [item.id, item])).values()];
    return (
      <Fragment key={key}>
        <tr className="rep-detail">
          <td>{label}</td>
          {periodLines.flatMap((pl, pIdx) => {
            if (pl.error || !pl.line) {
              return [
                <td key={`${pIdx}-pl`} className="num">—</td>,
                <td key={`${pIdx}-pr`} className="num">—</td>,
                <td key={`${pIdx}-c`} className="num">—</td>,
                <td key={`${pIdx}-v`} className="num">—</td>,
                <td key={`${pIdx}-a`} className="num">—</td>,
              ];
            }
            const pLine = pl.line;
            return [
              <BudgetMoneyCell key={`${pIdx}-pl`} value={pLine.planned_amount ?? pLine.planned} currency={currency} money={fmtMoney} />,
              <BudgetMoneyCell key={`${pIdx}-pr`} value={pLine.achieved_amount} currency={currency} money={fmtMoney} />,
              <BudgetMoneyCell key={`${pIdx}-c`} value={pLine.committed_amount} currency={currency} money={fmtMoney} />,
              <BudgetMoneyCell key={`${pIdx}-v`} value={pLine.budget_variance} currency={currency} money={fmtMoney} />,
              <td key={`${pIdx}-a`} className="num">{(pLine.planned_amount ?? pLine.planned) ? `${pLine.budget_achievement ?? pLine.achievement}%` : ''}</td>,
            ];
          })}
        </tr>
        {targetPeriods.length === 1 && !periodLines[0]?.error && (detailLine?.analytic_lines ?? []).map((item) => <tr className="rep-detail" key={`${key}-a-${item.id}`}>
          <td>{Number.isInteger(item.id) ? <a href={`#/open/account.analytic.line/${item.id}`}>{item.name || item.date}</a> : item.handoff ? `${t(item.name)}: ${read(db, 'product', item.product_id)?.name ?? ''}` : (item.name || item.date)}{item.move_id && <>{' · '}<a href={`#/open/account.move/${item.move_id}`}>{read(db, 'account.move', item.move_id)?.name ?? item.move_id}</a></>}</td>
          <td /><BudgetMoneyCell value={item.amount * (detailLine.budgetSign ?? 1)} currency={currency} money={fmtMoney} /><td /><td /><td />
        </tr>)}
        {targetPeriods.length === 1 && !periodLines[0]?.error && (detailLine?.commitment_lines ?? []).map((item, index) => <tr className="rep-detail" key={`${key}-p-${item.purchase_id}-${index}`}>
          <td><a href={`#/open/purchase.order/${item.purchase_id}`}>{read(db, 'purchase.order', item.purchase_id)?.name}</a></td>
          <td /><td /><BudgetMoneyCell value={item.amount * (detailLine.budgetSign ?? 1)} currency={currency} money={fmtMoney} /><td /><td />
        </tr>)}
        {incomplete.length > 0 && <tr className="rep-detail" key={`${key}-incomplete`}>
          <td colSpan={colSpan} className="muted" role="alert">
            {t('Achieved leaves out analytic items whose financial account could not be resolved after an upgrade. Select the General Account of each:')}{' '}
            {incomplete.map((item, index) => <Fragment key={item.id}>{index > 0 && ', '}<a href={`#/open/account.analytic.line/${item.id}`}>{item.name || item.date}</a> ({item.legacy_general_account})</Fragment>)}
          </td>
        </tr>}
        {unresolvedStock.length > 0 && <tr className="rep-detail" key={`${key}-unresolved-stock`}>
          <td colSpan={colSpan} className="muted" role="alert">
            {t('Achieved leaves out order-linked bill lines on balance sheet accounts posted before Mizan recorded whether a bill line is stock:')}{' '}
            {unresolvedStock.map((item, index) => <Fragment key={item.id}>{index > 0 && ', '}<a href={`#/open/account.move/${item.move_id}`}>{read(db, 'account.move', item.move_id)?.name ?? item.move_id}</a> ({currency ? fmtMoney(item.amount * (detailLine?.budgetSign ?? 1), currency.name, currency) : item.amount})</Fragment>)}
          </td>
        </tr>}
      </Fragment>
    );
  };

  if (groupBy) {
    const entries = budgets.flatMap(({ b, company, companyMissing, reportError, currency, periodReports, firstReportLines }) => (
      firstReportLines.map((line, i) => ({
        key: `${b.id}-${i}`,
        budget: b,
        company,
        currency,
        line,
        periodLines: targetPeriods.map((_, index) => ({ error: periodReports[index]?.error || (companyMissing || !periodReports[index] ? reportError || true : null), line: periodReports[index]?.lines?.[i] ?? null })),
      }))
    ));
    const grouped = groupBudgetReportEntries(db, entries, groupBy);
    return (
      <tbody>
        {budgets.filter(({ companyMissing, reportError }) => companyMissing || reportError).map(({ b, companyMissing, reportError }) => <Fragment key={`diagnostic-${b.id}`}>
          {companyMissing && <tr><td colSpan={colSpan} className="muted">{b.name}: {t('Select a company on the budget record to show this budget report.')} {t('Select a company to show this budget report.')}</td></tr>}
          {reportError && <tr><td colSpan={colSpan} className="muted" role="alert">{b.name}: {t(reportError)}</td></tr>}
        </Fragment>)}
        {grouped.map((group) => (
          <Fragment key={group.key}>
            <tr className="rep-section">
              <td>{group.label === 'Undefined' ? t('Undefined') : group.label}</td>
              {group.periodTotals ? group.periodTotals.flatMap((pt, pIdx) => (pt ? [
                <BudgetMoneyCell key={`${pIdx}-pl`} value={pt.planned} currency={group.currency} money={fmtMoney} />,
                <BudgetMoneyCell key={`${pIdx}-pr`} value={pt.achieved} currency={group.currency} money={fmtMoney} />,
                <BudgetMoneyCell key={`${pIdx}-c`} value={pt.committed} currency={group.currency} money={fmtMoney} />,
                <BudgetMoneyCell key={`${pIdx}-v`} value={pt.variance} currency={group.currency} money={fmtMoney} />,
                <td key={`${pIdx}-a`} className="num">{pt.planned ? `${pt.achievement}%` : ''}</td>,
              ] : [<td key={`${pIdx}-pl`} className="num">—</td>, <td key={`${pIdx}-pr`} className="num">—</td>, <td key={`${pIdx}-c`} className="num">—</td>, <td key={`${pIdx}-v`} className="num">—</td>, <td key={`${pIdx}-a`} className="num">—</td>])) : targetPeriods.map((_, pIdx) => <td key={pIdx} colSpan={5} className="num">{group.items.some((item) => !item.periodLines[pIdx] || item.periodLines[pIdx].error || !item.periodLines[pIdx].line) ? '—' : ''}</td>)}
            </tr>
            {group.items.map((item) => renderLineRows(item.key, `${item.budget.name} · ${lineLabel(item.line)}`, item.periodLines, item.currency))}
          </Fragment>
        ))}
      </tbody>
    );
  }

  return (
    <tbody>
      {budgets.flatMap(({ b, company, companyMissing, currency, periodReports, reportError, firstReportLines }) => [
        <tr key={b.id} className="rep-section"><td colSpan={colSpan}>
          <a href={`#/open/account.budget/${b.id}`}>{b.name}</a>
          {company && <span className="muted"> · {company.name}</span>}
        </td></tr>,
        ...(companyMissing ? [<tr key={`${b.id}-company-required`}><td colSpan={colSpan} className="muted">{t('Select a company on the budget record to show this budget report.')} {t('Select a company to show this budget report.')}</td></tr>] : []),
        ...(reportError ? [<tr key={`${b.id}-report-error`}><td colSpan={colSpan} className="muted" role="alert">{t(reportError)}</td></tr>] : []),
        ...firstReportLines.map((l, i) => renderLineRows(
          `${b.id}-${i}`,
          lineLabel(l),
          periodReports.map((pr) => ({ error: pr.error, line: pr.lines?.[i] ?? null })),
          currency,
        )),
      ])}
    </tbody>
  );
}

function Analytic({ db, period, companyId = 'all', money: moneyProp, rootPlans: rootPlansProp, hasUnassigned: hasUnassignedProp }) {
  const fmtMoney = moneyProp ?? reportMoney(db, period?.company_id);
  // Analytic drill-down: the journal items carrying the analytic allocation of the clicked amount.
  const drillHref = (analyticAccountId, moveId = null, analyticLineId = null) => reportJournalItemsHref({
    period: { ...period, analyticAccountIds: [analyticAccountId] },
    companyId,
    ...(moveId ? { moveId } : {}),
    ...(analyticLineId ? { analyticLine: analyticLineId } : {}),
  });
  const actual = analyticActuals(db, period);
  const lines = analyticActualLines(db, period);
  const rootPlans = rootPlansProp ?? rootAnalyticPlans(db);
  const hasRootPlans = rootPlans.length > 0;
  const rootPlanIds = useMemo(() => new Set(rootPlans.map((p) => p.id)), [rootPlans]);
  const rootPlanByPlanId = useMemo(() => rootPlanMap(db), [db]);
  const movesById = useMemo(() => {
    const map = new Map();
    for (const m of db.records?.['account.move'] ?? []) {
      map.set(m.id, m);
    }
    return map;
  }, [db]);
  const displayedAccounts = useMemo(() => {
    return (db.records?.['account.analytic.account'] ?? [])
      .filter((a) => a.active !== false || actual.has(a.id));
  }, [db, actual]);
  const hasUnassigned = hasUnassignedProp ?? (hasRootPlans && displayedAccounts.some((a) => !a.plan_id || !rootPlanIds.has(rootPlanByPlanId.get(a.plan_id))));

  return (
    <tbody>
      {displayedAccounts.map((a) => {
        const rootId = a.plan_id ? (rootPlanByPlanId.get(a.plan_id) ?? null) : null;
        const isAssigned = rootId != null && rootPlanIds.has(rootId);
        const accountLines = lines.filter((line) => analyticLineAccountIds(line).includes(a.id));
        // A line without a journal entry has no journal item to drill to: it keeps its own record.
        const detailHref = (line) => (line.move_id ? drillHref(a.id, line.move_id, line.id) : `#/open/account.analytic.line/${line.id}`);
        // A total mixing journal and move-free lines cannot be drilled to journal items only.
        const totalHref = accountLines.some((line) => !line.move_id) ? null : drillHref(a.id);
        return (
          <Fragment key={a.id}>
            <tr className="rep-total">
              <td>{a.name}</td>
              {hasRootPlans ? (
                <>
                  {rootPlans.map((rp) => (
                    <td key={rp.id} className="num">
                      {isAssigned && rootId === rp.id ? (totalHref ? <a href={totalHref}>{fmtMoney(actual.get(a.id) ?? 0)}</a> : fmtMoney(actual.get(a.id) ?? 0)) : ''}
                    </td>
                  ))}
                  {hasUnassigned && (
                    <td key="unassigned" className="num">
                      {!isAssigned ? (totalHref ? <a href={totalHref}>{fmtMoney(actual.get(a.id) ?? 0)}</a> : fmtMoney(actual.get(a.id) ?? 0)) : ''}
                    </td>
                  )}
                </>
              ) : (
                <td className="num">{totalHref ? <a href={totalHref}>{fmtMoney(actual.get(a.id) ?? 0)}</a> : fmtMoney(actual.get(a.id) ?? 0)}</td>
              )}
            </tr>
            {accountLines.map((line) => (
              <tr key={line.id} className="rep-detail">
                <td>
                  <a href={`#/open/account.analytic.line/${line.id}`}>{line.name || line.date}</a>
                  {line.move_id && (
                    <>
                      {' · '}
                      <a href={`#/open/account.move/${line.move_id}`}>
                        {movesById.get(line.move_id)?.name ?? line.move_id}
                      </a>
                    </>
                  )}
                </td>
                {hasRootPlans ? (
                  <>
                    {rootPlans.map((rp) => (
                      <td key={rp.id} className="num">
                        {isAssigned && rootId === rp.id ? <a href={detailHref(line)}>{fmtMoney(analyticReportAmount(db, line))}</a> : ''}
                      </td>
                    ))}
                    {hasUnassigned && (
                      <td key="unassigned" className="num">
                        {!isAssigned ? <a href={detailHref(line)}>{fmtMoney(analyticReportAmount(db, line))}</a> : ''}
                      </td>
                    )}
                  </>
                ) : (
                  <td className="num"><a href={detailHref(line)}>{fmtMoney(analyticReportAmount(db, line))}</a></td>
                )}
              </tr>
            ))}
          </Fragment>
        );
      })}
    </tbody>
  );
}

function AuditTrail({ db, rows, loading, denied, error }) {
  if (loading) return <tbody><tr><td className="muted">{t('Loading…')}</td></tr></tbody>;
  if (denied) return <tbody><tr><td className="muted">{t('Only administrators can read the audit trail')}</td></tr></tbody>;
  if (error) return <tbody><tr><td className="muted" role="alert">{t(error)}</td></tr></tbody>;
  return <AuditRows db={db} rows={rows} />;
}

function AuditRows({ db, rows }) {
  return (
    <tbody>
      {rows.map((m, i) => {
        const showGroup = m.groupKey != null && (i === 0 || rows[i - 1].groupKey !== m.groupKey);
        return (
          <Fragment key={m.id}>
            {showGroup && (
              <tr className="rep-section">
                <td colSpan={3}>{m.groupLabel}{m.groupCount != null ? ` (${m.groupCount})` : ''}</td>
              </tr>
            )}
            <tr className="rep-detail">
              <td><a href={`#/open/${m.model || 'account.move'}/${m.res_id}`}>{m.recordName ?? read(db, m.model || 'account.move', m.res_id)?.name ?? `#${m.res_id}`}</a> <span className="muted">{m.body}</span></td>
              <td className="num">{m.author}</td>
              <td className="num">{String(m.date ?? '').slice(0, 16).replace('T', ' ')}</td>
            </tr>
          </Fragment>
        );
      })}
    </tbody>
  );
}

const VALUATION_COMPARISON_REASONS = {
  multi_company: 'Select a single company to view accounting comparison',
  unconfigured_accounts: 'Stock valuation accounts are not configured or ambiguous',
  unreconcilable_layer: 'Historical valuation posting could not be reconciled',
  filtered_scope: 'Filtered stock cannot be compared with whole-book balance',
  historical_unavailable: 'Historical stock valuation is unavailable',
  periodic_stock: 'Periodic valuation stock has no comparable booked balance',
  time_basis_mismatch: 'Stock layer and journal entry dates cannot be reconciled',
};

// Opening-stock layers carry the sentinel date 0001-01-01; it reads as "Opening" instead of a date.
const OPENING_LAYER_DATE = '0001-01-01';
const layerDateLabel = (date) => {
  if (!date) return '—';
  if (date === OPENING_LAYER_DATE) return t('Opening');
  return formatDate(date);
};

/** Stock value per product from its valuation layers (revaluations and landed costs included), largest first. */
function Valuation({ db, period, companyId, categoryId, productId, warehouseId, locationId, groupBy = '', money: moneyProp }) {
  const [openProducts, setOpenProducts] = useState(() => new Set());
  const [closingNote, setClosingNote] = useState(null);
  const closingAccess = inventoryClosingAccess({ user: getUser(), server: isServer(), categoryId, productId, warehouseId, locationId });
  const closeInventory = async () => {
    if (!closingAccess.allowed || closingAccess.filtered || companyId === 'all') return;
    const company = read(db, 'res.company', Number(companyId) || currentCompany(db));
    if (!globalThis.confirm(t('Close inventory for {company} on {date}?', { company: company?.name ?? '', date: period.to || today() }))) return;
    setClosingNote(null);
    try {
      const res = postInventoryClosing(getDb(), { companyId: Number(companyId) || undefined, date: period.to || today() });
      if (res.id) {
        const saved = await commit(res.db, { quiet: true });
        if (saved && saved.ok === false) { setClosingNote({ error: true, text: saved.error ?? 'Could not save changes' }); return; }
      }
      setClosingNote({ error: false, text: res.message });
    } catch (err) {
      setClosingNote({ error: true, text: err?.message ?? 'Action failed' });
    }
  };
  const toggleProduct = (id) => setOpenProducts((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const fmtMoney = moneyProp ?? reportMoney(db, companyId);
  const report = valuationReport(db, {
    at: period.to || today(),
    companyId,
    categoryId,
    productId,
    warehouseId,
    locationId,
  });
  const at = period.to || today();
  const unavailable = Object.values(report).some((v) => v.qty === null);
  const rows = Object.entries(report).filter(([, v]) => v.qty === null || Math.abs(v.qty) > 1e-8 || Math.abs(Number(v.value) || 0) > 1e-8)
    .map(([id, v]) => ({ p: { ...read(db, 'product', Number(id)), qty_available: v.qty, cost: v.unitCost }, value: v.value })).sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  const groups = groupBy === 'categ_id' ? valuationByCategory(report, db) : null;
  const comparison = valuationAccountingComparison(db, {
    at,
    companyId,
    categoryId,
    productId,
    warehouseId,
    locationId,
    report,
  });
  const drillHref = comparison.canShowPosted
    ? reportJournalItemsHref({
        accountIds: comparison.accountIds,
        companyId: comparison.companyId,
        period: { to: at, reviewMode: 'posted' },
        column: 'end',
      })
    : null;
  const accountLabels = comparison.accounts.map((a) => (a.code ? `${a.code} ${a.name}` : a.name)).join(', ');
  const comparisonNote = comparison.reason ? VALUATION_COMPARISON_REASONS[comparison.reason] : null;
  const currency = companyId && companyId !== 'all' ? findCompanyCurrencyRecord(db, Number(companyId)) : null;
  const rawStockTotal = rows.reduce((s, r) => s + (Number(r.value) || 0), 0);
  const fallbackStockTotal = unavailable ? null : (currency ? roundCurrency(rawStockTotal, currency) : round(rawStockTotal));
  const stockTotal = comparison.stockTotal ?? fallbackStockTotal;
  const allowedCompanies = db.settings?.allowed_company_ids ?? [currentCompany(db)];
  const canLinkEndingStock = Boolean(
    comparison.companyId === 1
    && currentCompany(db) === 1
    && allowedCompanies.length === 1
    && allowedCompanies[0] === 1
    && at === today()
    && !unavailable
    && !comparison.hasSubsetFilter
    && appOpen(db, getUser(), 'inventory'),
  );
  const renderProductRow = ({ p, value }) => {
    const zeroQty = p.qty_available != null && Math.abs(p.qty_available) <= 1e-8;
    const isOpen = openProducts.has(p.id);
    const productLayers = isOpen
      ? valuationProductLayers(db, p.id, { at, companyId, warehouseId, locationId })
      : [];
    const rawLayerTotal = productLayers.reduce((s, l) => s + (Number(l.value) || 0), 0);
    const layerTotal = currency ? roundCurrency(rawLayerTotal, currency) : round(rawLayerTotal);
    const rowValue = value == null ? null : (currency ? roundCurrency(value, currency) : round(value));
    // A warehouse or location filter values the selected quantity at the company-wide layer cost, so the
    // layers listed below do not add up to the row value: show the row value and say how it is built.
    const scopedToPlaces = Boolean(warehouseId || locationId);
    const layersMatchRow = rowValue != null && Math.abs(layerTotal - rowValue) <= 0.005;
    const showRowValue = scopedToPlaces && productLayers.length > 0 && rowValue != null && !layersMatchRow;
    return (
      <Fragment key={p.id}>
        <tr className="rep-detail">
          <td>
            <button
              type="button"
              className={`tax-drill-toggle no-export caret fold-caret${isOpen ? ' open' : ''}`}
              aria-label={t('Valuation Layers')}
              aria-expanded={isOpen}
              onClick={() => toggleProduct(p.id)}
              style={{ textDecoration: 'none', marginInlineEnd: 4 }}
            />
            <a href={`#/open/product/${p.id}`}>{p.default_code ? `[${p.default_code}] ` : ''}{p.name}</a>
          </td>
          <td className="num">{p.qty_available ?? t('Historical valuation unavailable')}</td>
          <td className="num">{zeroQty ? '' : (p.cost == null ? '-' : fmtMoney(p.cost))}</td>
          <td className="num">{value == null ? '-' : fmtMoney(value)}</td>
        </tr>
        {isOpen && (
          <tr className="tax-drill no-export">
            <td colSpan={4}>
              <table className="list report" aria-label={t('Valuation Layers')}>
                <thead>
                  <tr>
                    <th>{t('Date')}</th>
                    <th>{t('Reference')}</th>
                    <th className="num">{t('Quantity')}</th>
                    <th className="num">{t('Value')}</th>
                  </tr>
                </thead>
                <tbody>
                  {productLayers.length === 0 ? (
                    <tr><td colSpan={4} className="muted">{t('No records found.')}</td></tr>
                  ) : productLayers.map((l) => (
                    <tr key={l.id}>
                      <td>{layerDateLabel(l.date)}</td>
                      <td>{l.reference || l.description || '—'}</td>
                      <td className="num">{l.quantity}</td>
                      <td className="num">{fmtMoney(l.value)}</td>
                    </tr>
                  ))}
                </tbody>
                {productLayers.length > 0 && (
                  <tfoot>
                    <tr className="rep-total">
                      <td colSpan={3}>{t('Total')}</td>
                      <td className="num">{fmtMoney(layerTotal)}</td>
                    </tr>
                    {showRowValue && (
                      <tr className="rep-total">
                        <td colSpan={3}>{t('Product value')}</td>
                        <td className="num">{fmtMoney(rowValue)}</td>
                      </tr>
                    )}
                  </tfoot>
                )}
              </table>
              {showRowValue && (
                <p className="muted" style={{ margin: '4px 0 0' }}>
                  {t('Product value = selected quantity valued at the company-wide average layer cost')}
                </p>
              )}
            </td>
          </tr>
        )}
      </Fragment>
    );
  };
  return (
    <tbody>
      {groups
        ? groups.map((group) => {
            const hasUnavailable = group.products.some((item) => item.qty === null);
            const groupValue = group.value == null ? null : (currency ? roundCurrency(group.value, currency) : group.value);
            return (
              <Fragment key={group.categ_id ?? 'none'}>
                <tr className="rep-section">
                  <td colSpan={4}>{group.categ_id == null ? t('Undefined') : group.name}</td>
                </tr>
                {group.products.map((item) => renderProductRow({
                  p: {
                    ...read(db, 'product', item.product_id),
                    id: item.product_id,
                    name: item.name,
                    default_code: item.default_code,
                    qty_available: item.qty,
                    cost: item.unitCost,
                  },
                  value: item.value,
                }))}
                <tr className="rep-total">
                  <td>{t('Subtotal')}</td>
                  <td className="num">{hasUnavailable ? t('Historical valuation unavailable') : (group.qty ?? '')}</td>
                  <td />
                  <td className="num">{groupValue == null ? '-' : fmtMoney(groupValue)}</td>
                </tr>
              </Fragment>
            );
          })
        : rows.map(renderProductRow)}
      <tr className="rep-total strong"><td>{t('Total')}</td><td /><td /><td className="num">{unavailable ? t('Historical valuation unavailable') : fmtMoney(stockTotal)}</td></tr>
      <tr className="rep-section"><td>{t('Accounting Comparison')}</td><td /><td /><td /></tr>
      <tr className="rep-detail">
        <td>
          {t('Initial Balance')}
          {accountLabels ? <span className="muted"> ({accountLabels})</span> : null}
        </td>
        <td />
        <td />
        <td className="num">
          {comparison.canShowPosted ? <a href={drillHref}>{fmtMoney(comparison.postedBalance)}</a> : t('Unavailable')}
        </td>
      </tr>
      <tr className="rep-detail">
        <td>
          {canLinkEndingStock ? <a href="#/inventory/stock">{t('Ending Stock')}</a> : t('Ending Stock')}
          {comparison.hasSubsetFilter ? <span className="muted"> ({t('Filtered')})</span> : null}
        </td>
        <td />
        <td />
        <td className="num">{unavailable ? t('Historical valuation unavailable') : fmtMoney(stockTotal)}</td>
      </tr>
      <tr className="rep-total">
        <td>
          {t('Stock Variation')}
          {comparisonNote ? <span className="muted"> — {t(comparisonNote)}</span> : null}
        </td>
        <td />
        <td />
        <td className="num">{comparison.comparable ? fmtMoney(comparison.variation) : t('Not comparable')}</td>
      </tr>
      {companyId !== 'all' && closingAccess.allowed && (
        <tr className="no-export">
          <td colSpan={4}>
            <button type="button" className="btn sm primary" disabled={closingAccess.filtered} onClick={closeInventory}>{t('Closing')}</button>
            {closingAccess.filtered && <span className="muted"> {t('Clear report filters to close inventory for the entire company')}</span>}
            {closingNote && <span className={closingNote.error ? 'muted valuation-closing-error' : 'muted'} role="status" style={{ marginInlineStart: 8, color: closingNote.error ? 'var(--danger)' : undefined }}>{t(closingNote.text)}</span>}
          </td>
        </tr>
      )}
    </tbody>
  );
}

const DEPRECIATION_VALUE_KEYS = [
  'assets_opening', 'assets_additions', 'assets_disposals', 'assets_closing',
  'depreciation_opening', 'depreciation_additions', 'depreciation_disposals', 'depreciation_closing',
  'book',
];

function formatDepreciationDuration(duration) {
  if (!duration) return '';
  if (duration.endsWith(' Years')) return `${duration.slice(0, -6)} ${t('Years')}`;
  if (duration.endsWith(' Months')) return `${duration.slice(0, -7)} ${t('Months')}`;
  return duration;
}

// Per asset: Odoo 20 schedule columns with Assets & Depreciation movement blocks and resulting book value.
function Depreciation({ db, period, companyId, analyticAccountIds, groupBy = '', includeDraft = false, ledgerId = null, money: moneyProp }) {
  const fmtMoney = moneyProp ?? reportMoney(db, companyId);
  const { rows, totals, groups } = depreciationReport(db, period, companyId, { groupBy, includeDraft, analyticAccountIds, ledger: ledgerId });
  const renderRow = (row, idx) => (
    <tr key={`${row.analytic_account_id ?? 'all'}-${row.a.id}-${idx}`} className="rep-detail">
      <td><a href={`#/open/account.asset/${row.a.id}`}>{row.a.name}</a></td>
      <td>{row.a.acquisition_date ? formatDate(row.a.acquisition_date) : ''}</td>
      <td>{row.first_depreciation ? formatDate(row.first_depreciation) : ''}</td>
      <td>{row.method ? t(row.method) : ''}</td>
      <td>{formatDepreciationDuration(row.duration)}</td>
      {DEPRECIATION_VALUE_KEYS.map((key) => <td key={key} className="num">{fmtMoney(row[key])}</td>)}
    </tr>
  );
  const totalRow = (label, values) => (
    <tr className="rep-total strong">
      <td>{label}</td><td /><td /><td /><td />
      {DEPRECIATION_VALUE_KEYS.map((key) => <td key={key} className="num">{fmtMoney(values[key])}</td>)}
    </tr>
  );
  return (
    <tbody>
      {groupBy ? groups.map((group) => <Fragment key={group.id ?? 'none'}><tr className="rep-section"><td colSpan={14}>{group.name === 'Undefined' || !group.name ? t('Undefined') : group.name}</td></tr>{group.rows.map(renderRow)}{totalRow(t('Subtotal'), group.totals)}</Fragment>) : rows.map(renderRow)}
      {totalRow(t('Total'), totals)}
    </tbody>
  );
}

function JournalAudit({ db, period, companyId, sort = 'date', includeDraft = false, includePayments = true, isPrinting = false, money: moneyProp }) {
  const [expanded, setExpanded] = useState({});
  const groups = journalAudit(db, { ...period, companyId: companyId === 'all' ? null : Number(companyId), sort, includeDraft, includePayments });
  const multiCurrency = groups.some((g) => g.items.some(({ move, line }) => line.currency_id && line.currency_id !== (read(db, 'res.company', move.company_id ?? 1)?.currency_id)));
  const { totals, companyTotals, multipleCurrencies, representedCompanyId } = journalAuditTotals(db, groups);
  const fmtMoney = (companyId === 'all' && representedCompanyId != null)
    ? reportMoney(db, representedCompanyId)
    : (moneyProp ?? reportMoney(db, companyId));
  const summary = (g, formatFn, omitMoney = false) => (
    <>
      <td className="num">{g.count}</td>
      <td className="num">{g.to_review}</td>
      <td className="num">{omitMoney ? '' : g.incomplete ? t('Unavailable') : formatFn(g.debit)}</td>
      <td className="num">{omitMoney ? '' : g.incomplete ? t('Unavailable') : formatFn(g.credit)}</td>
      <td className="num">{omitMoney ? '' : g.incomplete ? t('Unavailable') : formatFn(g.balance)}</td>
    </>
  );
  if (!groups.length) return <tbody><tr><td colSpan={6} className="muted">{t('No entries for this period.')}</td></tr></tbody>;
  return <tbody>{groups.map((g) => {
    const groupCurrencies = new Set((g.company_totals ?? [{ company_id: g.split_company_id ?? g.journal.company_id ?? g.items[0]?.move?.company_id ?? 1 }]).map((ct) => findCompanyCurrencyRecord(db, ct.company_id)?.id ?? null));
    const groupMixed = groupCurrencies.size > 1;
    const groupCompanyId = g.split_company_id ?? g.company_totals?.[0]?.company_id ?? g.journal.company_id ?? g.items[0]?.move?.company_id ?? null;
    const groupMoney = groupCompanyId ? reportMoney(db, groupCompanyId) : fmtMoney;
    const groupKey = g.split_company_id != null ? `${g.journal.id}-${g.split_company_id}` : String(g.journal.id);
    const splitCompany = g.split_company_id != null ? read(db, 'res.company', g.split_company_id) : null;
    const splitCurrency = g.split_company_id != null ? findCompanyCurrencyRecord(db, g.split_company_id) : null;
    const groupTitle = splitCompany
      ? `${g.journal.name} (${g.journal.code}) — ${splitCompany.name}${splitCurrency?.name ? ` (${splitCurrency.name})` : ''}`
      : `${g.journal.name} (${g.journal.code})`;
    return <Fragment key={groupKey}>
    <tr className="rep-section"><td><button type="button" aria-expanded={expanded[groupKey] !== false} onClick={() => setExpanded((old) => ({ ...old, [groupKey]: old[groupKey] === false }))}>{groupTitle}</button></td>{summary(g, groupMoney, groupMixed)}</tr>
    {(isPrinting || expanded[groupKey] !== false) && <tr><td colSpan={6}><table><thead><tr>{['Date', 'Number', 'Partner', 'Account', 'Label', 'Debit', 'Credit', ...(multiCurrency ? ['Currency'] : [])].map((label) => <th key={label}>{t(label)}</th>)}</tr></thead><tbody>
      {g.items.map(({ move, line, date }, i) => { const account = read(db, 'account.account', line.account_id); const moveCompanyId = move.company_id ?? groupCompanyId ?? 1; const foreign = line.currency_id && line.currency_id !== read(db, 'res.company', moveCompanyId)?.currency_id; const lineMoney = multipleCurrencies ? reportMoney(db, moveCompanyId) : groupMoney; const lineNegFmt = companyNegativeFormat(db, moveCompanyId); return <tr key={`${move.id}-${i}`} className="rep-detail"><td>{date}</td><td><a href={`#/open/account.move/${move.id}`}>{move.name}</a></td><td>{read(db, 'res.partner', line.partner_id ?? move.partner_id)?.name ?? ''}</td><td>{account ? `${account.code} ${account.name}` : ''}</td><td>{line.name}</td><td className="num">{line.debit ? lineMoney(line.debit) : ''}</td><td className="num">{line.credit ? lineMoney(line.credit) : ''}</td>{multiCurrency && <td className="num">{foreign && line.amount_currency != null ? formatCurrency(line.amount_currency, read(db, 'res.currency', line.currency_id), null, { negativeFormat: lineNegFmt }) : ''}</td>}</tr>; })}
      {(g.incomplete_moves ?? []).map(({ move, date, error }) => (
        <tr key={`incomplete-${move.id}`} className="rep-detail">
          <td>{date}</td>
          <td><a href={`#/open/account.move/${move.id}`}>{move.name || '/'}</a></td>
          <td>{read(db, 'res.partner', move.partner_id)?.name ?? ''}</td>
          <td colSpan={multiCurrency ? 5 : 4} className="muted" role="alert">{`${t('Incomplete')}: ${t(error)}`}</td>
        </tr>
      ))}
      {!groupMixed && g.taxes.length > 0 && <><tr className="rep-section"><td colSpan={3}>{t('Tax Summary')} - {g.journal.name}</td><td>{t('Tax')}</td><td>{t('Base')}</td><td colSpan={multiCurrency ? 3 : 2}>{t('Tax Amount')}</td></tr>{g.taxes.map((tax) => <tr key={tax.tax_id ?? `unidentified-tax-${tax.name}`}><td colSpan={3} /><td>{tax.name}</td><td className="num">{groupMoney(tax.base)}</td><td colSpan={multiCurrency ? 3 : 2} className="num">{groupMoney(tax.tax)}</td></tr>)}</>}
      {!groupMixed && g.grids.length > 0 && <><tr className="rep-section"><td colSpan={5}>{t('Tax Grids')} - {g.journal.name}</td><td colSpan={multiCurrency ? 3 : 2}>{t('Balance')}</td></tr>{g.grids.map((grid) => <tr key={grid.id}><td colSpan={5}>{grid.name}</td><td colSpan={multiCurrency ? 3 : 2} className="num">{groupMoney(grid.amount)}</td></tr>)}</>}
    </tbody></table></td></tr>}
  </Fragment>;
  })}
  {multipleCurrencies
    ? <>
        {companyTotals.map((ct) => {
          const ctMoney = reportMoney(db, ct.company_id);
          const label = `${t('Total')} - ${ct.company?.name ?? ct.company_id}${ct.currency?.name ? ` (${ct.currency.name})` : ''}`;
          return <tr key={`total-${ct.company_id}`} className="rep-total"><td>{label}</td>{summary(ct, ctMoney)}</tr>;
        })}
        <tr className="rep-total strong"><td>{t('Total')}</td>{summary(totals, fmtMoney, true)}</tr>
      </>
    : <tr className="rep-total strong"><td>{t('Total')}</td>{summary(totals, fmtMoney)}</tr>}
  </tbody>;
}

function InalterabilityCheck({ db, companyId, journalId }) {
  const allowed = db.settings?.allowed_company_ids ?? [currentCompany(db)];
  const selected = companyId === 'all' ? allowed : allowed.filter((id) => id === Number(companyId));
  const targetJournal = journalId ? Number(journalId) : null;
  const results = selected.flatMap((id) => checkInalterability(db, { companyId: id, journalId: targetJournal }));

  if (!results.length) {
    return <tbody><tr><td colSpan={4} className="muted">{t('No restricted journals configured.')}</td></tr></tbody>;
  }

  return (
    <tbody>
      {results.map((r) => (
        <tr key={`${r.journal_id}-${r.company_id}`} className={`rep-detail ${r.status === 'corrupted' ? 'rep-corrupted' : ''}`}>
          <td><strong>{r.journal_name} ({r.journal_code})</strong>{r.company_id && companiesOf(db).length > 1 ? ` \u2014 ${read(db, 'res.company', r.company_id)?.name ?? r.company_id}` : ''}</td>
          <td>{r.first_move ?? '—'}</td>
          <td>{r.last_move ?? '—'}</td>
          <td>
            {r.status === 'ok' ? (
              <span className="badge badge-success" style={{ color: '#16a34a', fontWeight: 600 }}>{t(r.message)}</span>
            ) : (
              <span className="badge badge-danger" style={{ color: '#dc2626', fontWeight: 600 }}>{r.status === 'unanchored' ? t('Secure chain has no independent head') : t('Corrupted at entry {name}', { name: r.corrupted_move?.name ?? r.last_move ?? '' })}</span>
            )}
          </td>
        </tr>
      ))}
    </tbody>
  );
}

export function DeferredBody({ db, period, companyId, kind }) {
  const rows = deferredReport(db, { ...period, company_id: Number(companyId) }, kind);
  const currency = findCompanyCurrencyRecord(db, Number(companyId)) ?? companyCurrencyRecord(db, Number(companyId));
  const fmtMoney = reportMoney(db, Number(companyId));
  return <tbody>{rows.map((row) => {
    const account = read(db, 'account.account', row.account_id);
    return <tr key={row.account_id}><td><a href={`#/accounting/journal-items?account=${row.account_id}${companyId ? `&company=${companyId}` : ''}`}>{account ? `${account.code} ${account.name}` : row.account_id} - {t('Journal Items')}</a></td>{['total', 'not_started', 'before', 'current', 'recognized', 'within_year', 'after_year'].map((key) => <td className="num" key={key}>{fmtMoney(row[key], currency?.name, currency)}</td>)}</tr>;
  })}</tbody>;
}

const AUDIT_MODEL_LABELS = { 'res.partner': 'Partners' };

export const REPORTS = {
  deferredRevenue: { title: 'Deferred Revenue', Body: DeferredBody, firstCol: 'Account', cols: ['Total', 'Not Started', 'Before', 'Current', 'Recognized', '<= 12 Months', '> 12 Months'] },
  deferredExpense: { title: 'Deferred Expense', Body: DeferredBody, firstCol: 'Account', cols: ['Total', 'Not Started', 'Before', 'Current', 'Recognized', '<= 12 Months', '> 12 Months'] },
  trial: { title: 'Trial Balance', Body: TrialBalance, cols: ['Initial Balance', 'Debit', 'Credit', 'End Balance'] },
  fiscal: { title: 'Fiscal Report', Body: FiscalReport, cols: ['Debit', 'Credit', 'Balance', 'Base', 'Fiscal Rate (%)', 'Fiscal Amount'] },
  partnerReceivable: { title: 'Partner Ledger', Body: PartnerLedger, cols: ['Due Date', 'Matching', 'Label', 'Initial Balance', 'Debit', 'Credit', 'End Balance', 'Amount Currency'] },
  customerStatement: { title: 'Customer Statement', Body: CustomerStatement, cols: ['Due Date', 'Debit', 'Credit', 'Balance'] },
  partnerPayable: { title: 'Partner Ledger (Payable)', Body: PartnerLedger, cols: ['Due Date', 'Matching', 'Label', 'Initial Balance', 'Debit', 'Credit', 'End Balance', 'Amount Currency'] },
  cashflow: { title: 'Cash Flow Statement', Body: CashFlow, cols: ['Balance'] },
  executive: { title: 'Executive Summary', Body: ExecutiveSummary, cols: ['Value'] },
  depreciation: {
    title: 'Depreciation Schedule',
    Body: Depreciation,
    cols: [
      'Acquisition Date', 'First Depreciation', 'Method', 'Duration / Rate',
      'Opening', 'Additions', 'Disposals', 'Closing Balance',
      'Opening', 'Additions', 'Disposals', 'Closing Balance',
      'Book Value',
    ],
  },
  valuation: { title: 'Stock Valuation', Body: Valuation, cols: ['On Hand', 'Unit Cost', 'Total Value'] },
  audit: { title: 'Audit Trail', Body: AuditTrail, firstCol: 'Updated Data', cols: ['Author', 'Date'] },
  tax: { title: 'Tax Report', Body: Tax, cols: ['Base', 'Tax'] },
  agedReceivable: { title: 'Aged Receivable', Body: Aged('receivable'), cols: [] },
  agedPayable: { title: 'Aged Payable', Body: Aged('payable'), cols: [] },
  followups: { title: 'Follow-up Reports', Body: FollowUps, cols: ['Oldest Due', 'Total Due', 'Total Overdue'] },
  budget: { title: 'Budget vs Actual', Body: Budget, cols: ['Planned', 'Actual', 'Committed', 'Variance', 'Achievement'] },
  analytic: { title: 'Analytic Report', Body: Analytic, cols: ['Balance'] },
  pnl: { title: 'Profit and Loss', cols: ['Balance'] },
  balance: { title: 'Balance Sheet', cols: ['Balance'] },
  ledger: { title: 'General Ledger', Body: Ledger, firstCol: 'Account', cols: ['Date', 'Entry', 'Ref', 'Label', 'Partner', 'Currency', 'Initial Balance', 'Debit', 'Credit', 'Balance'] },
  journalAudit: { title: 'Journal Audit', Body: JournalAudit, firstCol: 'Journal', cols: ['Documents', 'To Review', 'Debit', 'Credit', 'Balance'] },
  inalterability: { title: 'Data Inalterability Check', Body: InalterabilityCheck, firstCol: 'Journal', cols: ['First Secured Entry', 'Last Secured Entry', 'Status'] },
};

export const PERIODIC_BODY_REPORTS = new Set(['trial', 'fiscal', 'tax', 'budget']);
export const COMPARABLE_REPORTS = new Set([...PERIODIC_BODY_REPORTS, 'pnl', 'balance', 'cashflow', 'executive']);

/** Financial reports computed live from posted journal items. */
export function Reports({ leaf, id, params }) {
  if (leaf.report === 'snapshot') return <SnapshotPage id={id} />;
  if (leaf.report === 'configurable') return <ConfigurableReportPage id={id} params={params} />;
  if (leaf.report === 'pnl' || leaf.report === 'balance') {
    return <ConfigurableReportPage key={leaf.report} statementKind={leaf.report} title={REPORTS[leaf.report].title} params={params} />;
  }
  const component = ['journalItems', 'unreconciledItems'].includes(leaf.report) ? JournalItems
    : leaf.report === 'unrealizedCurrencies' ? UnrealizedCurrencies
    : leaf.report === 'checks' ? Checks
    : leaf.report === 'loansAnalysis' ? LoansAnalysis
    : leaf.report === 'cashflowAnalysis' ? CashflowAnalysis
      : ['invoicesToBeIssued', 'invoicedNotDelivered'].includes(leaf.report) ? SalesReview : ReportPage;
  return reportPage(leaf, component, params);
}

const LEDGER_REPORTS = ['pnl', 'balance', 'ledger', 'trial', 'journalAudit', 'cashflow', 'executive', 'partnerReceivable', 'partnerPayable', 'agedReceivable', 'agedPayable', 'tax', 'fiscal', 'depreciation'];

/** Reports the server can export as PDF: the report kind it builds and the file name the download uses. */
export const PDF_REPORTS = {
  pnl: { kind: 'pnl', file: 'profit-and-loss.pdf' },
  balance: { kind: 'balance', file: 'balance-sheet.pdf' },
  ledger: { kind: 'ledger', file: 'general-ledger.pdf' },
  trial: { kind: 'trial', file: 'trial-balance.pdf' },
  partnerReceivable: { kind: 'partnerLedger', file: 'partner-ledger.pdf' },
  partnerPayable: { kind: 'partnerLedger', file: 'partner-ledger-payable.pdf' },
  agedReceivable: { kind: 'agedReceivable', file: 'aged-receivable.pdf' },
  agedPayable: { kind: 'agedPayable', file: 'aged-payable.pdf' },
  tax: { kind: 'tax', file: 'tax-report.pdf' },
  cashflow: { kind: 'cashflow', file: 'cash-flow.pdf' },
};

function ReportPage({ leaf, params }) {
  const sourceDb = useDb();
  const isDeferred = ['deferredRevenue', 'deferredExpense'].includes(leaf.report);
  const deferredKind = leaf.report === 'deferredRevenue' ? 'revenue' : 'expense';
  const [generationError, setGenerationError] = useState('');
  const [generateWizard, setGenerateWizard] = useState(null);
  const generateWizardSeqRef = useRef(0);
  const latestGenerateIdRef = useRef(0);
  const pendingGenerateIdsRef = useRef(new Set());
  const [companyId, setCompanyId] = useState(params?.get('company') || 'all');
  const allowAllCompanies = !isDeferred && !['customerStatement', 'valuation'].includes(leaf.report);
  const { companyDb, availableCompanies, companies, selectedCompany } = useMemo(
    () => reportCompanyScope(sourceDb, companyId, { allowAll: allowAllCompanies }),
    [sourceDb, companyId, allowAllCompanies],
  );
  const [periodKey, setPeriodKey] = useState(params?.has('from') && params?.get('to') ? 'custom' : DEFAULT_REPORT_PERIOD);
  const [periodOffset, setPeriodOffset] = useState(0);
  const asOfErrorId = useId();
  const [asOfState, setAsOfState] = useState(() => {
    const paramTo = params?.get('to');
    const initial = paramTo && validDate(paramTo) ? paramTo : today();
    return { input: initial, date: initial, error: '' };
  });
  const isAged = ['agedReceivable', 'agedPayable'].includes(leaf.report);
  const isValuation = leaf.report === 'valuation';
  const isFollowUps = leaf.report === 'followups';
  const [valuationCategoryId, setValuationCategoryId] = useState('');
  const [valuationProductId, setValuationProductId] = useState('');
  const [valuationWarehouseId, setValuationWarehouseId] = useState('');
  const [valuationLocationId, setValuationLocationId] = useState('');
  const [valuationGroupBy, setValuationGroupBy] = useState('');
  const [valuationCompany, setValuationCompany] = useState(selectedCompany);
  if (valuationCompany !== selectedCompany) {
    setValuationCompany(selectedCompany);
    setValuationProductId('');
    setValuationWarehouseId('');
    setValuationLocationId('');
  }
  const [comparison, setComparison] = useState('none');
  const [cashflowVariant, setCashflowVariant] = useState('direct');
  const isIndirectCashFlow = leaf.report === 'cashflow' && cashflowVariant === 'indirect';
  const [ledgerId, setLedgerId] = useState('');
  const [journalIds, setJournalIds] = useState([]);
  const [includeUnposted, setIncludeUnposted] = useState(false);
  const [cashBasis, setCashBasis] = useState(false);
  const [fiscalPositionId, setFiscalPositionId] = useState('all');
  const [selectedFilterId, setSelectedFilterId] = useState('');
  const [hideZeroLines, setHideZeroLines] = useState(false);
  const [horizontalGroupId, setHorizontalGroupId] = useState('');
  const [analyticAccountIds, setAnalyticAccountIds] = useState([]);
  const [partnerFilterIds, setPartnerFilterIds] = useState([]);
  const [unreconciledOnly, setUnreconciledOnly] = useState(false);
  const [accountType, setAccountType] = useState(() => {
    const param = params?.get('accountType');
    if (param && ['both', 'receivable', 'payable'].includes(param)) return param;
    return leaf.report === 'partnerPayable' ? 'payable' : 'both';
  });
  const [groupByPartner, setGroupByPartner] = useState(false);
  const [showJournalAccount, setShowJournalAccount] = useState(false);
  const [showInitialBalance, setShowInitialBalance] = useState(true);
  const [showEndBalance, setShowEndBalance] = useState(true);
  const [auditSort, setAuditSort] = useState('date');
  const [auditDraft, setAuditDraft] = useState(false);
  const [auditPayments, setAuditPayments] = useState(true);
  const [depreciationGroupBy, setDepreciationGroupBy] = useState('');
  const [trialGroupBy, setTrialGroupBy] = useState('');
  const [budgetId, setBudgetId] = useState('');
  const [budgetGroupBy, setBudgetGroupBy] = useState('');
  const [includeDraftBudgets, setIncludeDraftBudgets] = useState(false);
  const [agingInterval, setAgingInterval] = useState(30);
  const [agingBasis, setAgingBasis] = useState('base_on_maturity_date');
  const agingOptions = useMemo(() => ({ aging_interval: agingInterval, aging_based_on: agingBasis }), [agingInterval, agingBasis]);
  const [inalterabilityJournalId, setInalterabilityJournalId] = useState('');
  const [inalterabilityCompany, setInalterabilityCompany] = useState(selectedCompany);
  if (inalterabilityCompany !== selectedCompany) {
    setInalterabilityCompany(selectedCompany);
    setInalterabilityJournalId('');
  }
  const inalterabilityJournals = useMemo(() => {
    if (leaf.report !== 'inalterability') return [];
    return search(companyDb, 'account.journal', { includeArchived: true })
      .filter((j) => selectedCompany === 'all' || !j.company_id || j.company_id === Number(selectedCompany));
  }, [companyDb, leaf.report, selectedCompany]);
  const activeInalterabilityJournalId = inalterabilityJournals.some((j) => j.id === Number(inalterabilityJournalId)) ? inalterabilityJournalId : '';
  const [ledgerCompany, setLedgerCompany] = useState(selectedCompany);
  if (ledgerCompany !== selectedCompany) {
    setLedgerCompany(selectedCompany);
    setLedgerId('');
    setJournalIds([]);
  }
  const { ledgers, ledger, availableJournals, selectedJournalIds, targetJournalIds } = useMemo(() => {
    const allLedgers = search(companyDb, 'account.journal.group')
      .filter((item) => selectedCompany === 'all' || !item.company_id || item.company_id === Number(selectedCompany))
      .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10));
    const activeLedger = LEDGER_REPORTS.includes(leaf.report) && !isIndirectCashFlow ? allLedgers.find((item) => item.id === Number(ledgerId)) : null;
    const journals = (activeLedger
      ? search(companyDb, 'account.journal', { includeArchived: leaf.report === 'inalterability' }).filter((j) => j.journal_group_id === activeLedger.id || (activeLedger.journal_ids ?? []).includes(j.id))
      : search(companyDb, 'account.journal', { includeArchived: leaf.report === 'inalterability' }))
      .filter((j) => selectedCompany === 'all' || !j.company_id || j.company_id === Number(selectedCompany));
    const chosenIds = LEDGER_REPORTS.includes(leaf.report) && !isIndirectCashFlow
      ? journalIds.filter((jId) => journals.some((j) => j.id === jId))
      : [];
    const targetIds = chosenIds.length
      ? chosenIds
      : activeLedger
        ? journals.map((j) => j.id)
        : null;
    return { ledgers: allLedgers, ledger: activeLedger, availableJournals: journals, selectedJournalIds: chosenIds, targetJournalIds: targetIds };
  }, [companyDb, leaf.report, isIndirectCashFlow, ledgerId, selectedCompany, journalIds]);
  const selectedCompanyId = selectedCompany !== 'all' ? Number(selectedCompany) : null;
  const scopedCompanyDb = useMemo(() => (
    selectedCompanyId != null
      ? reportCompanyScope({
          ...sourceDb,
          settings: {
            ...sourceDb.settings,
            current_company_id: selectedCompanyId,
            allowed_company_ids: [selectedCompanyId],
          },
        }, selectedCompany).companyDb
      : companyDb
  ), [sourceDb, selectedCompanyId, selectedCompany, companyDb]);
  const { valuationProducts, valuationWarehouses, valuationLocations } = useMemo(() => {
    if (!isValuation) return { valuationProducts: [], valuationWarehouses: [], valuationLocations: [] };
    const targetCompId = selectedCompany === 'all' ? null : Number(selectedCompany);
    const products = search(scopedCompanyDb, 'product')
      .filter((p) => p.type === 'goods' && (selectedCompany === 'all' || p.company_id === targetCompId || !p.company_id))
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
    const warehouses = search(scopedCompanyDb, 'stock.warehouse')
      .filter((w) => selectedCompany === 'all' || !w.company_id || w.company_id === targetCompId);
    const locations = search(scopedCompanyDb, 'stock.location')
      .filter((l) => l.usage === 'internal' && (selectedCompany === 'all' || !l.company_id || l.company_id === targetCompId));
    return { valuationProducts: products, valuationWarehouses: warehouses, valuationLocations: locations };
  }, [isValuation, scopedCompanyDb, selectedCompany]);
  const companyChanged = valuationCompany !== selectedCompany;
  const activeValuationProductId = !companyChanged && valuationProducts.some((p) => p.id === Number(valuationProductId)) ? valuationProductId : '';
  const activeValuationWarehouseId = !companyChanged && valuationWarehouses.some((w) => w.id === Number(valuationWarehouseId)) ? valuationWarehouseId : '';
  const activeValuationLocationId = !companyChanged && valuationLocations.some((l) => l.id === Number(valuationLocationId)) ? valuationLocationId : '';
  const fmtMoney = useMemo(() => reportMoney(scopedCompanyDb, selectedCompany), [scopedCompanyDb, selectedCompany]);
  const negativeFormat = companyNegativeFormat(scopedCompanyDb, selectedCompany);
  const isCashBasisReport = ['ledger', 'trial'].includes(leaf.report);
  const isSavedFilterReport = ['ledger', 'trial', 'partnerReceivable', 'partnerPayable', 'tax'].includes(leaf.report);
  const foreignVatFps = useMemo(
    () => (leaf.report === 'tax'
      ? (selectedCompanyId != null
          ? foreignVatFiscalPositions(scopedCompanyDb, selectedCompanyId)
          : foreignVatFiscalPositions(scopedCompanyDb).filter((fp) => companies.every((c) => !fp.company_id || fp.company_id === c.id)))
      : []),
    [leaf.report, scopedCompanyDb, selectedCompanyId, companies],
  );
  const activeFiscalPositionId = foreignVatFps.some((fp) => String(fp.id) === String(fiscalPositionId)) || fiscalPositionId === 'domestic'
    ? String(fiscalPositionId)
    : 'all';
  const db = useMemo(() => (
    targetJournalIds && leaf.report !== 'journalAudit'
      ? {
          ...scopedCompanyDb,
          unfilteredDb: scopedCompanyDb,
          records: {
            ...scopedCompanyDb.records,
            'account.move': (scopedCompanyDb.records['account.move'] ?? []).filter((move) =>
              (!ledger || (move.company_id ?? 1) === ledger.company_id) && targetJournalIds.includes(move.journal_id)
            ),
          },
        }
      : scopedCompanyDb
  ), [scopedCompanyDb, targetJournalIds, ledger, leaf.report]);
  const [customPeriod, setCustomPeriod] = useState({ from: params?.get('from') ?? today().slice(0, 4) + '-01-01', to: params?.get('to') || today() });
  const { title, Body, cols, firstCol } = REPORTS[leaf.report];
  const reportTitle = isIndirectCashFlow ? 'Indirect Cash Flow Statement' : title;
  const countryTemplateKey = leaf.report === 'tax' ? resolveTaxReportTemplate(companyDb, selectedCompany, companies) : null;
  const countryTemplate = countryTemplateKey ? TAX_RETURN_TEMPLATES[countryTemplateKey] : null;
  const [taxVariant, setTaxVariant] = useState(null);
  const [taxIds, setTaxIds] = useState([]);
  const [taxVariantCompany, setTaxVariantCompany] = useState(selectedCompany);
  if (taxVariantCompany !== selectedCompany) {
    setTaxVariantCompany(selectedCompany);
    setTaxVariant(null);
  }
  const availableTaxes = useMemo(() => {
    if (leaf.report !== 'tax') return [];
    return search(scopedCompanyDb, 'account.tax')
      .filter((tax) => selectedCompany === 'all' || !tax.company_id || tax.company_id === Number(selectedCompany))
      .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.name ?? '').localeCompare(b.name ?? '') || (a.id ?? 0) - (b.id ?? 0));
  }, [leaf.report, scopedCompanyDb, selectedCompany]);
  const selectedTaxIds = useMemo(
    () => taxIds.filter((taxId) => availableTaxes.some((tax) => tax.id === taxId)),
    [taxIds, availableTaxes],
  );
  const activeTaxVariant = (taxVariant && (taxVariant === 'generic' || taxVariant === countryTemplateKey))
    ? taxVariant
    : (countryTemplateKey ?? 'generic');
  const isTaxBoxes = leaf.report === 'tax' && activeTaxVariant !== 'generic';
  const xmlCompanyId = selectedCompanyId ?? (companies.length === 1 ? companies[0].id : null);
  const isUaeTaxReport = isTaxBoxes && activeTaxVariant === 'ae_vat' && xmlCompanyId != null && isUaeCompany(companyDb, xmlCompanyId);
  const period = useMemo(
    () => (isAged || isValuation || isFollowUps
      ? { from: '', to: agedReportDate(asOfState.date) }
      : periodKey === 'custom'
        ? customPeriod
        : reportPeriodRange(scopedCompanyDb, periodKey, { companyId: selectedCompanyId, offset: periodOffset })),
    [isAged, isValuation, isFollowUps, asOfState.date, periodKey, customPeriod, scopedCompanyDb, selectedCompanyId, periodOffset],
  );
  const comparable = COMPARABLE_REPORTS.has(leaf.report) && periodKey !== 'all' && !isIndirectCashFlow;
  const periodError = !isAged && !['inalterability', 'valuation', 'followups'].includes(leaf.report)
    ? customPeriodError(periodKey, period, { requireFrom: comparable && comparison !== 'none' })
    : null;
  // Why the FTA audit file cannot be offered for this screen: an open-ended period or a tax filter.
  const fafBlock = isUaeTaxReport
    ? (selectedTaxIds.length > 0 ? 'Clear the Taxes filter to export the FTA Audit File' : uaeAuditPeriodError(period))
    : null;
  const deferredCompanyId = Number(selectedCompany) || 1;
  const deferredGrouped = isDeferred && deferredSettings(db, deferredCompanyId, deferredKind).isGrouped;
  const generateContextKey = `${deferredKind}:${deferredCompanyId}:${period.to}`;
  const activeGenerateWizard = generateWizard?.key === generateContextKey ? generateWizard : null;
  const openGenerateWizard = () => {
    if (periodError) return;
    if (!deferredSettings(getDb(), deferredCompanyId, deferredKind).isGrouped) {
      setGenerationError('Grouped deferral generation requires a company configured for grouped posting');
      return;
    }
    if (activeGenerateWizard?.pending || (activeGenerateWizard && pendingGenerateIdsRef.current.has(activeGenerateWizard.id))) return;
    const wizardId = ++generateWizardSeqRef.current;
    latestGenerateIdRef.current = wizardId;
    setGenerationError('');
    setGenerateWizard({
      id: wizardId,
      key: generateContextKey,
      companyId: deferredCompanyId,
      kind: deferredKind,
      pending: false,
      spec: {
        title: 'Generate Entries',
        fields: [
          {
            name: 'date',
            type: 'date',
            label: 'Period End Date',
            required: true,
            default: period.to,
            help: 'Grouped recognition entries and their next-day reversals will be generated for this date.',
          },
        ],
      },
      error: '',
    });
  };
  const cancelGenerateWizard = () => {
    if (!activeGenerateWizard) return;
    const wizardId = activeGenerateWizard.id;
    if (activeGenerateWizard.pending || pendingGenerateIdsRef.current.has(wizardId)) return;
    setGenerateWizard((w) => (w?.id === wizardId && !w.pending ? null : w));
  };
  const confirmGenerateWizard = async (values) => {
    const wizardInstance = activeGenerateWizard;
    if (!wizardInstance) return;
    const wizardId = wizardInstance.id;
    if (wizardInstance.pending || pendingGenerateIdsRef.current.has(wizardId)) return;
    pendingGenerateIdsRef.current.add(wizardId);
    setGenerateWizard((w) => (w?.id === wizardId ? { ...w, pending: true, error: '' } : w));
    try {
      const nextDb = generateGroupedEntries(getDb(), {
        date: values.date,
        company_id: wizardInstance.companyId,
        kind: wizardInstance.kind,
      });
      const res = await commit(nextDb, { quiet: true });
      if (res && res.ok === false) {
        setGenerateWizard((w) => (w?.id === wizardId ? { ...w, pending: false, error: res.error ?? t('Could not save changes') } : w));
        return;
      }
      if (latestGenerateIdRef.current === wizardId) setGenerationError('');
      setGenerateWizard((w) => (w?.id === wizardId ? null : w));
    } catch (error) {
      setGenerateWizard((w) => (w?.id === wizardId ? { ...w, pending: false, error: t(error.message) } : w));
    } finally {
      pendingGenerateIdsRef.current.delete(wizardId);
    }
  };
  const periodName = periodKey === 'month'
    ? new Intl.DateTimeFormat(dateLocale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${period.to}T00:00:00Z`))
    : periodKey === 'year' && period.from.endsWith('-01-01') && period.to.endsWith('-12-31') && period.from.slice(0, 4) === period.to.slice(0, 4)
      ? period.to.slice(0, 4)
      : `${period.from} - ${period.to}`;
  const isTrial = leaf.report === 'trial';
  const isBudget = leaf.report === 'budget';
  const isPartnerLedger = ['partnerReceivable', 'partnerPayable'].includes(leaf.report);
  const availableBudgets = useMemo(
    () => (isBudget ? filterReportBudgets(db, { companyId: selectedCompany, includeDraft: includeDraftBudgets }) : []),
    [isBudget, db, selectedCompany, includeDraftBudgets],
  );
  const activeBudgetId = availableBudgets.some((b) => String(b.id) === String(budgetId)) ? String(budgetId) : '';
  const showUnpostedOption = ['pnl', 'balance', 'cashflow', 'executive', 'ledger', 'trial', 'fiscal', 'partnerReceivable', 'partnerPayable', 'customerStatement', 'depreciation', 'tax', 'analytic', 'agedReceivable', 'agedPayable'].includes(leaf.report);
  const effectivePeriod = useMemo(
    () => ({
      ...period,
      ...(showUnpostedOption && includeUnposted ? { reviewMode: 'all' } : {}),
      ...(isCashBasisReport && cashBasis ? { cashBasis: true } : {}),
      ...(targetJournalIds ? { journalIds: targetJournalIds } : {}),
      ...(leaf.report === 'journalAudit' && ledger ? { ledgerCompanyId: ledger.company_id ?? 1 } : {}),
      ...(leaf.report === 'tax' && selectedTaxIds.length > 0 ? { taxIds: selectedTaxIds } : {}),
      ...(leaf.report === 'tax' && foreignVatFps.length > 0 && activeFiscalPositionId ? { fiscalPositionId: activeFiscalPositionId } : {}),
    }),
    [showUnpostedOption, includeUnposted, isCashBasisReport, cashBasis, period, leaf.report, selectedTaxIds, foreignVatFps.length, activeFiscalPositionId, targetJournalIds, ledger]
  );
  const rootPlans = useMemo(() => {
    if (leaf.report !== 'analytic') return [];
    return rootAnalyticPlans(db);
  }, [db, leaf.report]);
  const hasUnassigned = useMemo(() => {
    if (leaf.report !== 'analytic' || rootPlans.length === 0 || periodError) return false;
    const actual = analyticActuals(db, effectivePeriod);
    const rootPlanIds = new Set(rootPlans.map((p) => p.id));
    const planRoots = rootPlanMap(db);
    const accounts = (db.records?.['account.analytic.account'] ?? [])
      .filter((a) => a.active !== false || actual.has(a.id));
    return accounts.some((a) => !a.plan_id || !rootPlanIds.has(planRoots.get(a.plan_id)));
  }, [db, leaf.report, rootPlans, effectivePeriod, periodError]);
  const reportCols = isTaxBoxes
    ? ['Description', 'Base', 'Tax', ...(TAX_RETURN_TEMPLATES[activeTaxVariant]?.boxes?.some((b) => b.adjustment) ? ['Adjustment'] : [])]
    : isAged
      ? ['Date', 'Currency', 'Amount in Currency', 'Account', 'Expected Date', ...BUCKETS(agingInterval).map(([, label]) => label), 'Total']
    : isDeferred
      ? cols.map((col) => col === 'Current' ? periodName : col)
      : leaf.report === 'analytic' && rootPlans.length > 0
        ? [...rootPlans.map((p) => ({ label: p.name, raw: true })), ...(hasUnassigned ? ['Unassigned'] : [])]
        : isPartnerLedger && showJournalAccount
          ? ['Journal', 'Account', ...cols]
          : isTrial
            ? [
                ...(showInitialBalance ? ['Initial Balance'] : []),
                'Debit',
                'Credit',
                ...(showEndBalance ? ['End Balance'] : []),
              ]
            : cols;
  const reportFirstCol = isTaxBoxes ? 'Box' : firstCol;
  const showAnalyticFilter = ['pnl', 'balance', 'cashflow', 'ledger', 'partnerReceivable', 'partnerPayable', 'trial', 'fiscal', 'executive', 'budget', 'depreciation'].includes(leaf.report);
  const primaryCompanyId = selectedCompany === 'all' ? (companyDb.settings?.current_company_id ?? 1) : Number(selectedCompany);
  // Like the statement reports, the cash flow offers the groups not limited to specific reports.
  const horizontalGroups = leaf.report === 'cashflow' && !isIndirectCashFlow
    ? search(companyDb, 'account.report.horizontal.group').filter((g) => (g.company_id ?? 1) === primaryCompanyId && !(g.report_ids ?? []).length)
    : [];
  const canComputePeriods = !periodError;
  const periods = comparable && comparison !== 'none' && canComputePeriods
    ? periodsFor(periodKey, comparison, period, { db: scopedCompanyDb, companyId: selectedCompanyId })
    : null;
  const analyticAccounts = showAnalyticFilter ? search(companyDb, 'account.analytic.account') : [];
  const agedKind = leaf.report === 'agedPayable' ? 'payable' : 'receivable';
  const agedData = useMemo(
    () => (isAged ? agedBalance(db, agedKind, period.to, selectedCompanyId, { ...agingOptions, reviewMode: effectivePeriod.reviewMode }) : null),
    [isAged, db, agedKind, period.to, selectedCompanyId, agingOptions, effectivePeriod.reviewMode],
  );
  const agedPartnerIds = agedData ? new Set(agedData.rows.map((row) => row.partner_id)) : null;
  const partnerChoices = isPartnerLedger || isAged ? search(scopedCompanyDb, 'res.partner', { includeArchived: true }).filter((p) => !isAged || !agedPartnerIds || agedPartnerIds.has(p.id)).sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')) : [];
  const horizontalGroup = horizontalGroups.find((g) => g.id === Number(horizontalGroupId));
  const data = periodError ? null : (
    periods && leaf.report === 'cashflow' && !isIndirectCashFlow
      ? cashflowColumns(db, periods, {
        analyticAccountIds, ...(selectedCompany !== 'all' ? { company_id: Number(selectedCompany) } : {}), includeUnposted,
      })
      : periods && leaf.report === 'executive'
        ? executiveColumns(db, periods, {
          analyticAccountIds, ...(selectedCompany !== 'all' ? { company_id: Number(selectedCompany) } : {}), includeUnposted,
        })
        : horizontalGroup && leaf.report === 'cashflow' && !isIndirectCashFlow
          ? cashflowAnalyticColumns(db, horizontalGroup, period, {
            analyticAccountIds, ...(selectedCompany !== 'all' ? { company_id: Number(selectedCompany) } : {}), includeUnposted,
          })
          : null
  );
  // A comparison the model rejects (e.g. companies in different currencies) falls back to the tax body, which shows why.
  const detailComparison = (() => {
    if (periodError || !periods || leaf.report !== 'tax') return null;
    try {
      return detailReportColumns(db, leaf.report, periods, { company_id: selectedCompany === 'all' ? null : Number(selectedCompany), analyticAccountIds, includeUnposted, variant: activeTaxVariant, taxIds: selectedTaxIds, fiscalPositionId: foreignVatFps.length > 0 ? activeFiscalPositionId : null });
    } catch {
      return null;
    }
  })();
  const tableRef = useRef(null);
  const isAudit = leaf.report === 'audit';
  const [auditUser, setAuditUser] = useState('');
  const [auditModel, setAuditModel] = useState('');
  const [auditRecord, setAuditRecord] = useState('');
  const [auditField, setAuditField] = useState('');
  const [auditRestricted, setAuditRestricted] = useState(false);
  const [auditGroupBy, setAuditGroupBy] = useState('');
  const [serverAuditLog, setServerAuditLog] = useState(undefined);
  const [auditError, setAuditError] = useState(null);
  const [auditPage, setAuditPage] = useState({ key: '', offset: 0 });
  const [isPrinting, setIsPrinting] = useState(false);
  const [sentState, setSentState] = useState({ key: '', ids: [] });
  const [sendError, setSendError] = useState('');
  const [sending, setSending] = useState(false);
  const [followupStatusFilter, setFollowupStatusFilter] = useState('all');
  const [selectedFollowUps, setSelectedFollowUps] = useState(() => new Set());
  const [followupBatchReport, setFollowupBatchReport] = useState(null);
  const [followupPostpone, setFollowupPostpone] = useState(null);
  const [followupBusy, setFollowupBusy] = useState(false);
  const [followupError, setFollowupError] = useState('');
  const [pdfError, setPdfError] = useState('');
  const [pdfBusy, setPdfBusy] = useState(false);
  const [fafError, setFafError] = useState('');
  const followupAllowed = useMemo(() => {
    if (!isFollowUps) return [];
    const settingsAllowed = sourceDb.settings?.allowed_company_ids ?? [currentCompany(sourceDb)];
    return selectedCompany === 'all'
      ? settingsAllowed
      : settingsAllowed.filter((id) => id === Number(selectedCompany));
  }, [isFollowUps, sourceDb, selectedCompany]);
  const visibleFollowUpTargets = useMemo(() => {
    if (!isFollowUps) return [];
    const { companyGroups } = followUpReportData(db, followupAllowed, followupStatusFilter, period.to);
    return followupAllowed.flatMap((cId) => (companyGroups.get(cId) ?? []).map((f) => ({
      key: `${cId}:${f.partner_id}`,
      partnerId: f.partner_id,
      companyId: cId,
    })));
  }, [isFollowUps, db, followupAllowed, followupStatusFilter, period.to]);
  const allFollowUpsSelected = visibleFollowUpTargets.length > 0 && visibleFollowUpTargets.every((item) => selectedFollowUps.has(item.key));
  const toggleFollowUpKey = (key) => setSelectedFollowUps((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const toggleSelectAllFollowUps = () => setSelectedFollowUps((prev) => {
    const next = new Set(prev);
    for (const item of visibleFollowUpTargets) {
      if (allFollowUpsSelected) next.delete(item.key);
      else next.add(item.key);
    }
    return next;
  });
  const selectedFollowUpTargets = () => visibleFollowUpTargets.filter((item) => selectedFollowUps.has(item.key));
  const handleProcessFollowUps = async () => {
    const targets = selectedFollowUpTargets();
    if (!targets.length) { setFollowupError('Select at least one customer first'); return; }
    setFollowupError('');
    setFollowupBusy(true);
    try {
      const report = await runBatchFollowUpsAction(targets);
      setFollowupBatchReport(report);
      setSelectedFollowUps(new Set());
    } catch (err) {
      setFollowupError(err?.message ?? 'Action failed');
    } finally {
      setFollowupBusy(false);
    }
  };
  const handleOpenPostpone = () => {
    const targets = selectedFollowUpTargets();
    if (!targets.length) { setFollowupError('Select at least one customer first'); return; }
    setFollowupError('');
    setFollowupPostpone({ targets, spec: postponeFollowUpWizardSpec(), error: '' });
  };
  const handleUnpostponeTargets = async (targets) => {
    if (!targets.length) { setFollowupError('Select at least one customer first'); return; }
    setFollowupError('');
    setFollowupBusy(true);
    try {
      const byCompany = new Map();
      for (const item of targets) {
        if (!byCompany.has(item.companyId)) byCompany.set(item.companyId, []);
        byCompany.get(item.companyId).push(item.partnerId);
      }
      let nextDb = getDb();
      for (const [cId, partnerIds] of byCompany.entries()) {
        nextDb = unpostponeFollowUp(nextDb, partnerIds, { companyId: cId, at: today() });
      }
      const res = await commit(nextDb, { quiet: true });
      if (res && res.ok === false) {
        setFollowupError(res.error ?? 'Could not save changes');
        return;
      }
      setSelectedFollowUps(new Set());
    } catch (err) {
      setFollowupError(err?.message ?? 'Action failed');
    } finally {
      setFollowupBusy(false);
    }
  };
  const handleUnpostpone = () => handleUnpostponeTargets(selectedFollowUpTargets());
  const confirmFollowupPostpone = async (values) => {
    if (!followupPostpone) return;
    try {
      const byCompany = new Map();
      for (const item of followupPostpone.targets) {
        if (!byCompany.has(item.companyId)) byCompany.set(item.companyId, []);
        byCompany.get(item.companyId).push(item.partnerId);
      }
      let nextDb = getDb();
      for (const [cId, partnerIds] of byCompany.entries()) {
        nextDb = postponeFollowUp(nextDb, partnerIds, values.date, { companyId: cId });
      }
      const res = await commit(nextDb, { quiet: true });
      if (res && res.ok === false) {
        setFollowupPostpone((prev) => (prev ? { ...prev, error: res.error ?? t('Could not save changes') } : prev));
        return;
      }
      setFollowupPostpone(null);
      setSelectedFollowUps(new Set());
    } catch (err) {
      setFollowupPostpone((prev) => (prev ? { ...prev, error: t(err.message) } : prev));
    }
  };
  const requestedIds = leaf.report === 'customerStatement' ? (params?.get('partners') ?? '').split(',').filter((id) => /^[1-9]\d*$/.test(id)).map(Number) : [];
  const [selectedStatementId, setSelectedStatementId] = useState(null);
  const requestedStatementIds = [...new Set(requestedIds)].filter((id) => read(db, 'res.partner', id));
  const statementIds = requestedStatementIds.length ? requestedStatementIds : (selectedStatementId && read(db, 'res.partner', selectedStatementId) ? [selectedStatementId] : []);
  const auditScopeKey = JSON.stringify(sourceDb.settings?.allowed_company_ids ?? [sourceDb.settings?.current_company_id ?? 1]);
  const auditFiltersKey = `${auditUser}:${auditModel}:${auditRecord}:${auditField}:${auditRestricted}:${auditGroupBy}:${period.from ?? ''}:${period.to ?? ''}`;
  useEffect(() => {
    let active = true;
    if (isAudit && isServer() && !periodError) {
      setServerAuditLog(undefined);
      setAuditError(null);
      const rawRec = auditRecord ? auditRecord.replace(/^#/, '').trim() : '';
      const isNumericRecord = /^\d+$/.test(rawRec) && Number.isSafeInteger(Number(rawRec));
      const filters = {
        user: auditUser,
        model: auditModel,
        ...(isNumericRecord ? { record: rawRec } : {}),
        field: auditField,
        date_from: period.from,
        date_to: period.to,
      };
      listAuditAll(auditModel ? [auditModel] : AUDIT_MODELS, filters)
        .then((rows) => {
          if (active) {
            setServerAuditLog(rows);
            setAuditError(null);
          }
        })
        .catch((err) => {
          if (active) {
            setServerAuditLog([]);
            setAuditError(err.message || 'Could not load audit trail');
          }
        });
    }
    return () => { active = false; };
  }, [isAudit, auditScopeKey, auditUser, auditModel, auditRecord, auditField, period.from, period.to, periodError]);
  const auditFilters = useMemo(() => ({
    user: auditUser,
    model: auditModel,
    record: auditRecord ? auditRecord.replace(/^#/, '').trim() : '',
    field: auditField,
    restricted: auditRestricted,
    groupBy: auditGroupBy,
  }), [auditUser, auditModel, auditRecord, auditField, auditRestricted, auditGroupBy]);
  const auditAllRows = isAudit && !periodError && (!isServer() || Array.isArray(serverAuditLog))
    ? collectAuditTrailRows(db, sourceDb, period, isServer() ? serverAuditLog : null, auditFilters)
    : [];
  const auditPageKey = `${auditScopeKey}:${periodKey}:${period.from ?? ''}:${period.to ?? ''}:${auditFiltersKey}`;
  const auditOffset = auditPage.key === auditPageKey ? auditPage.offset : 0;
  const auditWin = pageWindow(auditAllRows.length, auditOffset, PAGE_SIZE);
  const auditPagedRows = auditAllRows.slice(auditWin.start, auditWin.end);
  const ledgerExport = () => (
    leaf.report === 'ledger'
      ? generalLedgerExportRows(db, { period: effectivePeriod, companyId: selectedCompany, analyticAccountIds, groupByPartner, hideZeroLines, money: fmtMoney })
      : isPartnerLedger
        ? partnerLedgerExportRows(db, { period: effectivePeriod, companyId: selectedCompany, analyticAccountIds, partnerIds: partnerFilterIds, unreconciledOnly, showJournalAccount, accountType, firstCol, money: fmtMoney })
        : leaf.report === 'fiscal' && !detailComparison
          ? fiscalReportExportRows(db, { period: effectivePeriod, periods, companyId: selectedCompany, analyticAccountIds, money: fmtMoney })
          : null
  );
  const auditExport = () => journalAuditExportRows(db, { period: effectivePeriod, companyId: selectedCompany, sort: auditSort, includeDraft: auditDraft, includePayments: auditPayments, translate: t });
  const exportCsv = () => {
    if (periodError) return;
    if (leaf.report === 'journalAudit') {
      downloadCsv('journalAudit.csv', auditExport().rows);
      return;
    }
    if (isAudit) {
      downloadCsv('audit.csv', auditTrailToCsv(auditAllRows));
      return;
    }
    if (isFollowUps) {
      downloadCsv('followups.csv', followUpReportExportRows(db, sourceDb, { allowed: followupAllowed, statusFilter: followupStatusFilter, at: period.to }).rows);
      return;
    }
    const fullExport = ledgerExport();
    if (fullExport) {
      downloadCsv(`${leaf.report || 'report'}.csv`, fullExport.rows);
      return;
    }
    downloadCsv(`${leaf.report || 'report'}.csv`, tableToRows(tableRef.current));
  };
  const exportXlsx = () => {
    if (periodError) return;
    if (leaf.report === 'journalAudit') {
      const { rows, columnTypes } = auditExport();
      downloadXlsx('journalAudit.xlsx', rows, { sheetName: t(title), headerRowCount: 1, columnTypes, negativeFormat });
      return;
    }
    if (isAudit) {
      const groupedAudit = auditAllRows.some((r) => r?.groupKey != null);
      downloadXlsx('audit.xlsx', auditTrailToCsv(auditAllRows), {
        sheetName: 'Audit Trail',
        columnTypes: groupedAudit ? ['text', 'integer', ...Array(8).fill('text')] : Array(8).fill('text'),
        negativeFormat,
      });
      return;
    }
    if (isFollowUps) {
      const { rows, headerRowCount, columnTypes } = followUpReportExportRows(db, sourceDb, { allowed: followupAllowed, statusFilter: followupStatusFilter, at: period.to });
      downloadXlsx('followups.xlsx', rows, { sheetName: t(title), headerRowCount, columnTypes, negativeFormat });
      return;
    }
    const name = leaf.report || 'report';
    const sheetName = reportTitle || name;
    const fullExport = ledgerExport();
    if (fullExport) {
      downloadXlsx(`${name}.xlsx`, fullExport.rows, { sheetName, headerRowCount: 1, columnTypes: fullExport.columnTypes, negativeFormat });
      return;
    }
    downloadXlsx(`${name}.xlsx`, tableRef.current, { sheetName, negativeFormat });
  };
  const activeCompanyId = selectedCompany === 'all' ? currentCompany(companyDb) : Number(selectedCompany);
  // The PDF covers the companies the screen aggregates: every allowed company for the "All companies" selection.
  const pdfCompanyIds = selectedCompany === 'all' ? companies.map((company) => company.id) : null;
  const pdfReport = PDF_REPORTS[leaf.report] ?? null;
  // The server builds the same rows the screen shows, from the same model functions and filters.
  const downloadPdf = async () => {
    if (!pdfReport || periodError) return;
    setPdfBusy(true);
    setPdfError('');
    try {
      await downloadReportPdf({
        report: pdfReport.kind,
        from: period.from,
        to: period.to,
        company_id: pdfCompanyIds ? null : activeCompanyId,
        company_ids: pdfCompanyIds,
        analyticAccountIds,
        includeUnposted,
        reviewMode: includeUnposted ? 'all' : undefined,
        cashBasis: Boolean(isCashBasisReport && cashBasis),
        fiscalPositionId: leaf.report === 'tax' && foreignVatFps.length > 0 ? activeFiscalPositionId : null,
        partnerIds: partnerFilterIds,
        unreconciledOnly,
        partnerKind: accountType,
        agingInterval,
        agingBasis,
        journalIds: targetJournalIds,
        ledgerCompanyId: ledger?.company_id ?? null,
        groupByPartner,
        lang: uiLang,
      }, pdfReport.file);
    } catch (error) {
      setPdfError(error?.message ?? t('Could not generate the PDF'));
    } finally {
      setPdfBusy(false);
    }
  };
  const sendKey = JSON.stringify([statementIds, activeCompanyId, period.from, period.to, includeUnposted]);
  const sentPartners = sentState.key === sendKey ? sentState.ids : [];
  const printCompany = isPrinting ? documentCompany(companyDb, { company_id: activeCompanyId }) : null;
  const printCompanies = isPrinting
    ? (selectedCompany === 'all'
        ? companies.map((c) => documentCompany(companyDb, { company_id: c.id }) || c)
        : (printCompany ? [printCompany] : []))
    : null;
  const valuationFiltersList = [];
  if (isValuation) {
    valuationFiltersList.push(`≤ ${period.to}`);
    if (selectedCompany !== 'all') {
      const c = read(companyDb, 'res.company', Number(selectedCompany));
      if (c) valuationFiltersList.push(`${t('Company')}: ${c.name}`);
    }
    if (valuationCategoryId) {
      const cat = read(companyDb, 'product.category', Number(valuationCategoryId));
      if (cat) valuationFiltersList.push(`${t('Product Category')}: ${categoryPath(companyDb, cat.id) || cat.name}`);
    }
    if (activeValuationProductId) {
      const prod = read(scopedCompanyDb, 'product', Number(activeValuationProductId));
      const label = prod ? `${prod.default_code ? `[${prod.default_code}] ` : ''}${prod.name}` : activeValuationProductId;
      valuationFiltersList.push(`${t('Product')}: ${label}`);
    }
    if (activeValuationWarehouseId) {
      const wh = read(scopedCompanyDb, 'stock.warehouse', Number(activeValuationWarehouseId));
      if (wh) valuationFiltersList.push(`${t('Warehouse')}: ${wh.name}`);
    }
    if (activeValuationLocationId) {
      const loc = read(scopedCompanyDb, 'stock.location', Number(activeValuationLocationId));
      if (loc) valuationFiltersList.push(`${t('Location')}: ${loc.name}`);
    }
  }
  const valuationFilterSummary = valuationFiltersList.join(' · ');

  const subtitle = isAged
    ? `${t('As of Date')}: ${period.to} · ${t('Aging period length (days)')}: ${agingInterval} · ${t('Based on')}: ${t(agingBasis === 'base_on_invoice_date' ? 'Invoice Date' : 'Due Date')}`
    : isFollowUps
      ? `${t('As of Date')}: ${period.to} · ${t('Follow-up Status')}: ${t(FOLLOWUP_FILTER_LABELS[followupStatusFilter] ?? 'All Overdue')}`
    : leaf.report === 'inalterability'
      ? t('Chain verification always covers all secured entries.')
      : periodError
        ? ''
        : isValuation
          ? valuationFilterSummary
        : (period.from ? `${period.from} → ${period.to}` : `≤ ${period.to}`);
  const controls = (
    <>
      <div className="control-panel">
        <h1 className="cp-title">{t(reportTitle)}</h1>
      {(isAged || isFollowUps) && <>
        <label>{t('As of Date')}<input aria-label={t('As of')} aria-invalid={Boolean(asOfState.error)} aria-describedby={asOfState.error ? asOfErrorId : undefined} type="date" value={asOfState.input} onChange={(e) => setAsOfState((prev) => resolveAgedAsOfDate(e.target.value, prev.date))} /></label>
        {asOfState.error && <span id={asOfErrorId} className="alert" role="alert">{t(asOfState.error)}</span>}
        {isAged && <>
          <label className="inline-select">{t('Aging period length (days)')}<input type="number" min="1" step="1" value={agingInterval} onChange={(e) => { const n = Number(e.target.value); if (Number.isSafeInteger(n) && n > 0) setAgingInterval(n); }} /></label>
          <label className="inline-select">{t('Based on')}<select value={agingBasis} onChange={(e) => setAgingBasis(e.target.value)}><option value="base_on_maturity_date">{t('Due Date')}</option><option value="base_on_invoice_date">{t('Invoice Date')}</option></select></label>
        </>}
      </>}
      {isValuation && <>
        <label>{t('As of')}<input aria-label={t('As of')} aria-invalid={Boolean(asOfState.error)} aria-describedby={asOfState.error ? asOfErrorId : undefined} type="date" value={asOfState.input} onChange={(e) => setAsOfState((prev) => resolveAgedAsOfDate(e.target.value, prev.date))} /></label>
        {asOfState.error && <span id={asOfErrorId} className="alert" role="alert">{t(asOfState.error)}</span>}
      </>}
      {leaf.report !== 'inalterability' && !isAged && !isValuation && !isFollowUps && (
        <>
          <label className="inline-select">
            {t('Period')}
            <select value={periodKey} onChange={(e) => { setPeriodKey(e.target.value); setPeriodOffset(0); }}>
              <option value="month">{t('This Month')}</option>
              <option value="quarter">{t('This Quarter')}</option>
              <option value="year">{t('This Year')}</option>
              {!isDeferred && <option value="all">{t('All Dates')}</option>}
              {['journalAudit', 'customerStatement', 'fiscal', 'pnl', 'balance', 'ledger', 'trial', 'tax', 'cashflow', 'executive', 'depreciation', 'analytic', 'budget', 'deferredRevenue', 'deferredExpense', 'audit'].includes(leaf.report) && <option value="custom">{t('Custom Period')}</option>}
            </select>
          </label>
          {['month', 'quarter', 'year'].includes(periodKey) && (
            <PagerButtons
              prevLabel={t('Previous Period')}
              nextLabel={t('Next Period')}
              onPrev={() => setPeriodOffset((o) => o - 1)}
              onNext={() => setPeriodOffset((o) => o + 1)}
            />
          )}
        </>
      )}
      {!isAged && !isValuation && !isFollowUps && periodKey === 'custom' && <><label>{t('From')}<input aria-label={t('From')} type="date" value={customPeriod.from} onChange={(e) => setCustomPeriod({ ...customPeriod, from: e.target.value })} /></label><label>{t('To')}<input aria-label={t('To')} type="date" value={customPeriod.to} onChange={(e) => setCustomPeriod({ ...customPeriod, to: e.target.value })} /></label></>}
      {isAudit && (
        <>
          <label className="inline-select">
            {t('User')}
            <input
              aria-label={t('User')}
              type="text"
              value={auditUser}
              onChange={(e) => { setAuditUser(e.target.value); setAuditPage({ key: '', offset: 0 }); }}
              placeholder={t('All Users')}
            />
          </label>
          <label className="inline-select">
            {t('Model')}
            <select
              aria-label={t('Model')}
              value={auditModel}
              onChange={(e) => { setAuditModel(e.target.value); setAuditPage({ key: '', offset: 0 }); }}
            >
              <option value="">{t('All Models')}</option>
              {AUDIT_MODELS.map((m) => (
                <option key={m} value={m}>{t(AUDIT_MODEL_LABELS[m] ?? models[m]?.label ?? m)}</option>
              ))}
            </select>
          </label>
          <label className="inline-select">
            {t('Record')}
            <input
              aria-label={t('Record')}
              type="text"
              value={auditRecord}
              onChange={(e) => { setAuditRecord(e.target.value); setAuditPage({ key: '', offset: 0 }); }}
              placeholder={t('Record ID')}
            />
          </label>
          <label className="inline-select">
            {t('Field Changed')}
            <input
              aria-label={t('Field Changed')}
              type="text"
              value={auditField}
              onChange={(e) => { setAuditField(e.target.value); setAuditPage({ key: '', offset: 0 }); }}
              placeholder={t('Field name')}
            />
          </label>
          <label className="inline-select">
            <input
              aria-label={t('Restricted')}
              type="checkbox"
              checked={auditRestricted}
              onChange={(e) => { setAuditRestricted(e.target.checked); setAuditPage({ key: '', offset: 0 }); }}
            /> {t('Restricted')}
          </label>
          <label className="inline-select">
            {t('Group By')}
            <select
              aria-label={t('Group By')}
              value={auditGroupBy}
              onChange={(e) => { setAuditGroupBy(e.target.value); setAuditPage({ key: '', offset: 0 }); }}
            >
              <option value="">{t('None')}</option>
              <option value="date">{t('Date')}</option>
              <option value="record">{t('Record')}</option>
            </select>
          </label>
        </>
      )}
      {LEDGER_REPORTS.includes(leaf.report) && !isIndirectCashFlow && <label className="inline-select">{t('Ledger')}
        <select aria-label={t('Ledger')} value={ledger ? String(ledger.id) : ''} onChange={(e) => { setLedgerId(e.target.value); setJournalIds([]); }}>
          <option value="">{t('All Ledgers')}</option>
          {ledgers.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      {LEDGER_REPORTS.includes(leaf.report) && !isIndirectCashFlow && <label className="inline-select">{t('Journals')}
        <select aria-label={t('Journals')} multiple value={selectedJournalIds.map(String)} onChange={(e) => setJournalIds(selectedOptionIds(e))}>
          {availableJournals.map((item) => <option key={item.id} value={item.id}>{item.name} ({item.code})</option>)}
        </select>
      </label>}
      {leaf.report === 'inalterability' && (
        <label className="inline-select">{t('Journal')}
          <select aria-label={t('Journal')} value={activeInalterabilityJournalId} onChange={(e) => setInalterabilityJournalId(e.target.value)}>
            <option value="">{t('All Journals')}</option>
            {inalterabilityJournals.map((item) => <option key={item.id} value={item.id}>{item.name} ({item.code})</option>)}
          </select>
        </label>
      )}
      {leaf.report === 'journalAudit' && <><label><input type="checkbox" checked={auditDraft} onChange={(e) => setAuditDraft(e.target.checked)} /> {t('Draft Entries')}</label><label><input type="checkbox" checked={auditPayments} onChange={(e) => setAuditPayments(e.target.checked)} /> {t('Include Payments')}</label></>}
      {leaf.report === 'journalAudit' && <label className="inline-select">{t('Sort by')}
        <select aria-label={t('Sort by')} value={auditSort} onChange={(e) => setAuditSort(e.target.value)}>
          <option value="date">{t('Date')}</option>
          <option value="number">{t('Journal Entry Number')}</option>
        </select>
      </label>}
      {leaf.report === 'depreciation' && <label className="inline-select">{t('Group By')}
        <select aria-label={t('Group By')} value={depreciationGroupBy} onChange={(e) => setDepreciationGroupBy(e.target.value)}>
          <option value="">{t('None')}</option>
          <option value="asset_group_id">{t('Asset Group')}</option>
          <option value="model_id">{t('Depreciation Model')}</option>
          <option value="account_asset_id">{t('Asset Account')}</option>
          <option value="company_id">{t('Company')}</option>
          <option value="analytic">{t('Analytic Account')}</option>
        </select>
      </label>}
      {(isDeferred || ['ledger', 'trial', 'partnerReceivable', 'partnerPayable', 'agedReceivable', 'agedPayable', 'fiscal', 'analytic', 'valuation'].includes(leaf.report) ? companies.length > 1 : ['journalAudit', 'inalterability', 'cashflow', 'executive', 'depreciation', 'tax', 'budget'].includes(leaf.report) ? availableCompanies.length > 1 : leaf.report === 'customerStatement' && companies.length > 1) && (
        <CompanySelect companies={companies} value={selectedCompany} onChange={setCompanyId} allowAll={allowAllCompanies} />
      )}
      {isValuation && (
        <>
          <label className="inline-select">
            {t('Product Category')}
            <select
              aria-label={t('Product Category')}
              value={valuationCategoryId}
              onChange={(e) => setValuationCategoryId(e.target.value)}
            >
              <option value="">{t('All Categories')}</option>
              {search(companyDb, 'product.category').map((c) => (
                <option key={c.id} value={c.id}>
                  {categoryPath(companyDb, c.id) || c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-select">
            {t('Product')}
            <select
              aria-label={t('Product')}
              value={activeValuationProductId}
              onChange={(e) => setValuationProductId(e.target.value)}
            >
              <option value="">{t('All Products')}</option>
              {valuationProducts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.default_code ? `[${p.default_code}] ` : ''}{p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-select">
            {t('Warehouse')}
            <select
              aria-label={t('Warehouse')}
              value={activeValuationWarehouseId}
              onChange={(e) => {
                setValuationWarehouseId(e.target.value);
                setValuationLocationId('');
              }}
            >
              <option value="">{t('All Warehouses')}</option>
              {valuationWarehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.code})
                </option>
              ))}
            </select>
          </label>
          <label className="inline-select">
            {t('Location')}
            <select
              aria-label={t('Location')}
              value={activeValuationLocationId}
              onChange={(e) => setValuationLocationId(e.target.value)}
            >
              <option value="">{t('All Locations')}</option>
              {valuationLocations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          <label className="inline-select">
            {t('Group By')}
            <select aria-label={t('Group By')} value={valuationGroupBy} onChange={(e) => setValuationGroupBy(e.target.value)}>
              <option value="">{t('None')}</option>
              <option value="categ_id">{t('Product Category')}</option>
            </select>
          </label>
        </>
      )}
      {leaf.report === 'cashflow' && (
        <label className="inline-select">
          {t('Variant')}
          <select aria-label={t('Variant')} value={cashflowVariant} onChange={(e) => setCashflowVariant(e.target.value)}>
            <option value="direct">{t('Cash Flow Statement')}</option>
            <option value="indirect">{t('Indirect Cash Flow Statement')}</option>
          </select>
        </label>
      )}
      {leaf.report === 'tax' && countryTemplate && (
        <label className="inline-select">
          {t('Variant')}
          <select aria-label={t('Variant')} value={activeTaxVariant} onChange={(e) => setTaxVariant(e.target.value)}>
            <option value={countryTemplateKey}>{t(countryTemplate.label)}</option>
            <option value="generic">{t('Generic')}</option>
          </select>
        </label>
      )}
      {leaf.report === 'tax' && (
        <label className="inline-select">
          {t('Taxes')}
          <select aria-label={t('Taxes')} multiple value={selectedTaxIds.map(String)} onChange={(e) => setTaxIds(selectedOptionIds(e))}>
            {availableTaxes.map((tax) => <option key={tax.id} value={tax.id}>{tax.name}</option>)}
          </select>
        </label>
      )}
      {leaf.report === 'tax' && foreignVatFps.length > 0 && (
        <label className="inline-select">
          {t('Fiscal Position')}
          <select aria-label={t('Fiscal Position')} value={activeFiscalPositionId} onChange={(e) => setFiscalPositionId(e.target.value)}>
            <option value="all">{t('All')}</option>
            <option value="domestic">{t('Domestic')}</option>
            {foreignVatFps.map((fp) => <option key={fp.id} value={fp.id}>{fp.name} ({fp.foreign_vat})</option>)}
          </select>
        </label>
      )}
      {showAnalyticFilter && analyticAccounts.length > 0 && (
        <label className="inline-select">
          {t('Analytic Accounts')}
          <select aria-label={t('Analytic Accounts')} multiple value={analyticAccountIds} onChange={(e) => {
            const selected = Array.from(e.target.selectedOptions).map((o) => Number(o.value));
            setAnalyticAccountIds(selected);
          }}>
            {analyticAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      )}
      {['trial', 'ledger'].includes(leaf.report) && <label className="inline-select">
        <input type="checkbox" checked={hideZeroLines} onChange={(e) => setHideZeroLines(e.target.checked)} /> {t('Hide lines at 0')}
      </label>}
      {leaf.report === 'ledger' && (
        <label className="inline-select">
          <input type="checkbox" checked={groupByPartner} onChange={(e) => setGroupByPartner(e.target.checked)} /> {t('Group by Partner')}
        </label>
      )}
      {isPartnerLedger && <>
        <label className="inline-select">
          {t('Account Type')}
          <select
            aria-label={t('Account Type')}
            value={accountType}
            onChange={(e) => {
              const val = e.target.value;
              setAccountType(val);
              updateReportParam('accountType', val, leaf);
            }}
          >
            <option value="both">{t('Both')}</option>
            <option value="receivable">{t('Receivable')}</option>
            <option value="payable">{t('Payable')}</option>
          </select>
        </label>
        <label className="inline-select">
          <input type="checkbox" checked={unreconciledOnly} onChange={(e) => setUnreconciledOnly(e.target.checked)} /> {t('Unreconciled entries only')}
        </label>
        <label className="inline-select">
          <input type="checkbox" checked={showJournalAccount} onChange={(e) => setShowJournalAccount(e.target.checked)} /> {t('Show Journal and Account')}
        </label>
      </>}
      {isTrial && <>
        <label className="inline-select">
          <input type="checkbox" checked={showInitialBalance} onChange={(e) => setShowInitialBalance(e.target.checked)} /> {t('Initial Balance')}
        </label>
        <label className="inline-select">
          <input type="checkbox" checked={showEndBalance} onChange={(e) => setShowEndBalance(e.target.checked)} /> {t('End Balance')}
        </label>
        <label className="inline-select">
          {t('Group By')}
          <select aria-label={t('Group By')} value={trialGroupBy} onChange={(e) => setTrialGroupBy(e.target.value)}>
            <option value="">{t('None')}</option>
            <option value="account_type">{t('Account Type')}</option>
            <option value="account_group">{t('Account Group')}</option>
          </select>
        </label>
      </>}
      {isBudget && <>
        <label className="inline-select">
          {t('Budget')}
          <select aria-label={t('Budget')} value={activeBudgetId} onChange={(e) => setBudgetId(e.target.value)}>
            <option value="">{t('All Budgets')}</option>
            {availableBudgets.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label className="inline-select">
          {t('Group By')}
          <select aria-label={t('Group By')} value={budgetGroupBy} onChange={(e) => setBudgetGroupBy(e.target.value)}>
            <option value="">{t('Budget')}</option>
            <option value="analytic_account_id">{t('Analytic Account')}</option>
            <option value="account_id">{t('Account')}</option>
            <option value="company_id">{t('Company')}</option>
          </select>
        </label>
        <label className="inline-select">
          <input type="checkbox" checked={includeDraftBudgets} onChange={(e) => setIncludeDraftBudgets(e.target.checked)} /> {t('Include draft budgets')}
        </label>
      </>}
      {(isPartnerLedger || isAged) && <>
        <label className="inline-select">
          {t('Partners')}
          <select aria-label={t('Partners')} multiple value={partnerFilterIds} onChange={(e) => setPartnerFilterIds(Array.from(e.target.selectedOptions).map((o) => Number(o.value)))}>
            {partnerChoices.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      </>}
      {comparable && <label className="inline-select">
        {t('Comparison')}
        <select value={comparison} onChange={(e) => { setComparison(e.target.value); if (e.target.value !== 'none') setHorizontalGroupId(''); }}>
          <option value="none">{t('No comparison')}</option>
          <option value="previous">{t('Previous Period')}</option>
          <option value="lastYear">{t('Same Period Last Year')}</option>
          <option value="last3">{t('Last 3 Periods')}</option>
        </select>
      </label>}
      {horizontalGroups.length > 0 && <label className="inline-select">
        {t('Horizontal Group')}
        <select aria-label={t('Horizontal Group')} value={horizontalGroupId} onChange={(e) => { setHorizontalGroupId(e.target.value); if (e.target.value) setComparison('none'); }}>
          <option value="">{t('None')}</option>
          {horizontalGroups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>}
      {showUnpostedOption && <label className="inline-select">
        <input type="checkbox" aria-label={t(leaf.report === 'depreciation' ? 'Include Draft Assets' : 'Include Unposted Entries')} checked={includeUnposted} onChange={(e) => setIncludeUnposted(e.target.checked)} /> {t(leaf.report === 'depreciation' ? 'Include Draft Assets' : 'Include Unposted Entries')}
      </label>}
      {isCashBasisReport && (
        <label className="inline-select">
          <input type="checkbox" checked={cashBasis} onChange={(e) => setCashBasis(e.target.checked)} /> {t('Cash Basis')}
        </label>
      )}
      {isSavedFilterReport && (
        <SavedReportFilters
          db={sourceDb}
          reportKey={leaf.report}
          companyId={selectedCompany}
          selectedFilterId={selectedFilterId}
          onSelectedChange={setSelectedFilterId}
          currentOptions={{
            periodKey,
            customPeriod,
            comparison,
            includeUnposted,
            hideZeroLines,
            cashBasis,
            ledgerId,
            journalIds,
            analyticAccountIds,
            partnerFilterIds,
            accountType,
            taxIds,
            taxVariant,
            groupByPartner,
            unreconciledOnly,
            showJournalAccount,
            showInitialBalance,
            showEndBalance,
            trialGroupBy,
            fiscalPositionId: activeFiscalPositionId,
          }}
          onApply={(opts) => {
            if (!opts || typeof opts !== 'object') return;
            if (opts.periodKey) setPeriodKey(opts.periodKey);
            if (opts.customPeriod) setCustomPeriod(opts.customPeriod);
            if (opts.comparison != null) setComparison(String(opts.comparison));
            if (opts.includeUnposted != null) setIncludeUnposted(Boolean(opts.includeUnposted));
            if (opts.hideZeroLines != null) setHideZeroLines(Boolean(opts.hideZeroLines));
            if (opts.cashBasis != null) setCashBasis(Boolean(opts.cashBasis));
            if (opts.ledgerId != null) setLedgerId(String(opts.ledgerId));
            if (Array.isArray(opts.journalIds)) setJournalIds(opts.journalIds);
            if (Array.isArray(opts.analyticAccountIds)) setAnalyticAccountIds(opts.analyticAccountIds);
            if (Array.isArray(opts.partnerFilterIds)) setPartnerFilterIds(opts.partnerFilterIds);
            if (opts.accountType != null) setAccountType(String(opts.accountType));
            if (Array.isArray(opts.taxIds)) setTaxIds(opts.taxIds);
            if ('taxVariant' in opts) setTaxVariant(opts.taxVariant ?? null);
            if (opts.groupByPartner != null) setGroupByPartner(Boolean(opts.groupByPartner));
            if (opts.unreconciledOnly != null) setUnreconciledOnly(Boolean(opts.unreconciledOnly));
            if (opts.showJournalAccount != null) setShowJournalAccount(Boolean(opts.showJournalAccount));
            if (opts.showInitialBalance != null) setShowInitialBalance(Boolean(opts.showInitialBalance));
            if (opts.showEndBalance != null) setShowEndBalance(Boolean(opts.showEndBalance));
            if (opts.trialGroupBy != null) setTrialGroupBy(String(opts.trialGroupBy));
            if (opts.fiscalPositionId) setFiscalPositionId(String(opts.fiscalPositionId));
          }}
        />
      )}
      {isFollowUps && (
        <label className="inline-select">
          {t('Follow-up Status')}
          <select
            aria-label={t('Follow-up Status')}
            value={followupStatusFilter}
            onChange={(e) => { setFollowupStatusFilter(e.target.value); setSelectedFollowUps(new Set()); setFollowupError(''); }}
          >
            <option value="all">{t('All Overdue')}</option>
            <option value="in_need_of_action">{t('In need of action')}</option>
            <option value="postponed">{t('Postponed')}</option>
          </select>
        </label>
      )}
      {subtitle && <span className="muted">{subtitle}</span>}
      <span className="spacer" />
      {isFollowUps && (
        <>
          <button type="button" className="btn sm" disabled={followupBusy} onClick={handleProcessFollowUps}>{t('Process follow-ups')}</button>
          <button type="button" className="btn sm" disabled={followupBusy} onClick={handleOpenPostpone}>{t('Postpone')}</button>
          <button type="button" className="btn sm" disabled={followupBusy} onClick={handleUnpostpone}>{t('Unpostpone')}</button>
          {followupError && <span role="alert">{t(followupError)}</span>}
        </>
      )}
      {isDeferred && <a className="btn sm" href={`#/accounting/${deferredKind === 'revenue' ? 'deferred-revenues' : 'deferred-expenses'}`}>{t('Deferrals')}</a>}
      {isDeferred && <button type="button" className="btn sm" disabled={Boolean(periodError) || !deferredGrouped || Boolean(activeGenerateWizard?.pending)} title={!deferredGrouped ? t('Grouped deferral generation requires a company configured for grouped posting') : undefined} onClick={openGenerateWizard}>{t('Generate Entries')}</button>}
      {generationError && <span role="alert">{t(generationError)}</span>}
      {isAudit && (
        <span className="pager" role="group" aria-label={t('Pager')}>
          <span aria-live="polite">{auditWin.label} / {auditWin.total}</span>
          <PagerButtons prevLabel={t('Previous page')} nextLabel={t('Next page')} prevDisabled={auditWin.prev == null} nextDisabled={auditWin.next == null} onPrev={() => setAuditPage({ key: auditPageKey, offset: auditWin.prev })} onNext={() => setAuditPage({ key: auditPageKey, offset: auditWin.next })} />
        </span>
      )}
      {statementIds.length > 0 && <button type="button" className="btn sm" disabled={Boolean(periodError) || sending || sentPartners.length === statementIds.length} onClick={async () => {
        if (periodError) return;
        setSending(true); setSendError('');
        try {
          if (!isServer()) throw new Error('Email requires the server.');
          for (const id of statementIds.filter((value) => !sentPartners.includes(value))) {
            const result = await serverAction('/api/mail/statement', { partnerId: id, companyId: activeCompanyId, from: period.from, to: period.to, reviewMode: includeUnposted ? 'all' : 'posted' });
            if (!result.ok) throw new Error(result.error ?? 'Action failed');
            setSentState((previous) => ({ key: sendKey, ids: [...(previous.key === sendKey ? previous.ids : []), id] }));
            if (result.refreshError) throw new Error(result.refreshError);
          }
        } catch (error) { setSendError(error.message ?? ''); } finally { setSending(false); }
      }}>{t('Send')}</button>}
      {sentPartners.length > 0 && <span aria-live="polite">{t('Sent')}: {sentPartners.length} / {statementIds.length}</span>}
      {sendError && <span role="alert">{t(sendError)}</span>}
      {pdfReport && <button type="button" className="btn sm" disabled={Boolean(periodError) || pdfBusy} onClick={downloadPdf}>{t('PDF')}</button>}
      {pdfError && <span role="alert">{t(pdfError)}</span>}
      <button type="button" className="btn sm" disabled={Boolean(periodError)} onClick={() => setIsPrinting(true)}>{t('Print')}</button>
      <button type="button" className="btn sm" disabled={Boolean(periodError)} onClick={exportCsv}>{t('Download CSV')}</button>
      <button type="button" className="btn sm" disabled={Boolean(periodError)} onClick={exportXlsx}>{t('Export XLSX')}</button>
      {isTaxBoxes && xmlCompanyId != null && (
        <button
          type="button"
          className="btn sm"
          disabled={Boolean(periodError) || selectedTaxIds.length > 0}
          title={selectedTaxIds.length > 0 ? t('Clear the Taxes filter to export the statutory XML return') : undefined}
          onClick={() => {
            if (periodError || selectedTaxIds.length > 0) return;
            exportTaxReturnXml(db, {
              ...period,
              company_id: xmlCompanyId,
              ...(foreignVatFps.length > 0 && activeFiscalPositionId !== 'all' ? { fiscalPositionId: activeFiscalPositionId } : {}),
              tax_return_template: activeTaxVariant,
              name: TAX_RETURN_TEMPLATES[activeTaxVariant].label,
            }, `tax-return-${activeTaxVariant}`);
          }}
        >
          {t('Export XML')}
        </button>
      )}
      {isUaeTaxReport && (
        <>
          <button
            type="button"
            className="btn sm"
            disabled={Boolean(periodError) || Boolean(fafBlock)}
            title={fafBlock ? t(fafBlock) : undefined}
            onClick={() => {
              if (periodError || fafBlock) return;
              // The audit file is company-wide: never the report's journal-filtered view.
              runUaeFafDownload('csv', scopedCompanyDb, {
                ...period,
                company_id: xmlCompanyId,
                tax_return_template: activeTaxVariant,
              }, `uae-faf-${period.from || 'all'}-${period.to || ''}`, setFafError);
            }}
          >
            {t('Export FAF (CSV)')}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={Boolean(periodError) || Boolean(fafBlock)}
            title={fafBlock ? t(fafBlock) : t('Application data export, not the FTA filing format')}
            onClick={() => {
              if (periodError || fafBlock) return;
              runUaeFafDownload('xml', scopedCompanyDb, {
                ...period,
                company_id: xmlCompanyId,
                tax_return_template: activeTaxVariant,
              }, `uae-faf-${period.from || 'all'}-${period.to || ''}`, setFafError);
            }}
          >
            {t('Export Data (XML)')}
          </button>
        </>
      )}
      {fafBlock && !periodError && <span role="note">{t(fafBlock)}</span>}
      {fafError && <span role="alert">{t(fafError)}</span>}
      </div>
      {periodError && (
        <div className="alert" role="alert" style={{ margin: '0 16px 12px' }}>
          {t(periodError)}
        </div>
      )}
    </>
  );
  return (
    <ReportPrintView
      active={isPrinting && !periodError}
      company={printCompany}
      companies={printCompanies}
      title={t(reportTitle)}
      subtitle={subtitle}
      controls={controls}
      onBack={() => setIsPrinting(false)}
      documents={isPrinting && !periodError && statementIds.length ? statementIds.map((partnerId) => ({ key: partnerId, content: <table className="list report"><thead><tr><th /><th>{t('Due Date')}</th><th>{t('Debit')}</th><th>{t('Credit')}</th><th>{t('Balance')}</th></tr></thead><CustomerStatement db={db} period={effectivePeriod} companyId={selectedCompany} initialPartnerId={partnerId} fixedPartner money={fmtMoney} /></table> })) : null}
    >
      {!periodError && (
        <div className="list-wrap">
          <table className="list report" ref={tableRef}>
            <thead>
              {isValuation && (
                <tr className="rep-filter-header">
                  <th colSpan={reportCols.length + 1} className="rep-active-filters">
                    {valuationFilterSummary}
                  </th>
                </tr>
              )}
              {leaf.report === 'depreciation' ? (
                <>
                  <tr>
                    <th colSpan={5} />
                    <th colSpan={4} className="num">{t('Assets')}</th>
                    <th colSpan={4} className="num">{t('Depreciation')}</th>
                    <th />
                  </tr>
                  <tr>
                    <th>{t(reportFirstCol ?? '')}</th>
                    <th>{t('Acquisition Date')}</th>
                    <th>{t('First Depreciation')}</th>
                    <th>{t('Method')}</th>
                    <th>{t('Duration / Rate')}</th>
                    <th className="num">{t('Opening')}</th>
                    <th className="num">{t('Additions')}</th>
                    <th className="num">{t('Disposals')}</th>
                    <th className="num">{t('Closing Balance')}</th>
                    <th className="num">{t('Opening')}</th>
                    <th className="num">{t('Additions')}</th>
                    <th className="num">{t('Disposals')}</th>
                    <th className="num">{t('Closing Balance')}</th>
                    <th className="num">{t('Book Value')}</th>
                  </tr>
                </>
              ) : (
                <tr>
                  <th>
                    {isFollowUps && !isPrinting && (
                      <>
                        <input type="checkbox" aria-label={t('Select all')} checked={allFollowUpsSelected} onChange={toggleSelectAllFollowUps} />{' '}
                      </>
                    )}
                    {t(reportFirstCol ?? '')}
                  </th>
                  {isTaxBoxes && detailComparison && <th>{t('Description')}</th>}
                  {(detailComparison
                    ? periods.flatMap((p) => (leaf.report === 'tax' ? ['Base', 'Tax'] : ['Debit', 'Credit', 'Balance']).map((label) => `${p.label} - ${t(label)}`))
                    : periods && PERIODIC_BODY_REPORTS.has(leaf.report)
                      ? (isTaxBoxes ? ['Description', ...periods.flatMap((p) => ['Base', 'Tax'].map((c) => `${p.label} - ${t(c)}`))] : periods.flatMap((p) => reportCols.map((c) => `${p.label} - ${t(typeof c === 'object' && c ? c.label : c)}`)))
                      : data
                        ? [...data.headers, ...(data.variance ? ['Variance', '%'] : [])]
                        : reportCols
                  ).map((c) => {
                    const isRaw = typeof c === 'object' && c !== null && c.raw;
                    const label = typeof c === 'object' && c !== null ? c.label : c;
                    const text = isRaw ? label : (data ? label.split(' ').map((part) => t(part)).join(' ') : t(label));
                    const nonNum = ['Description', 'Date', 'Entry', 'Ref', 'Label', 'Partner', 'Account'].includes(label);
                    return <th key={label} className={nonNum ? undefined : 'num'}>{text}</th>;
                  })}
                </tr>
              )}
            </thead>
            {detailComparison ? (
              <DetailComparison db={db} data={detailComparison} report={leaf.report} companyId={selectedCompany} variant={activeTaxVariant} taxIds={selectedTaxIds} fiscalPositionId={foreignVatFps.length > 0 ? activeFiscalPositionId : null} money={fmtMoney} />
            ) : periods && PERIODIC_BODY_REPORTS.has(leaf.report) ? (
              <Body db={db} period={effectivePeriod} periods={periods} companyId={selectedCompany} analyticAccountIds={analyticAccountIds} variant={activeTaxVariant} groupBy={isTrial ? trialGroupBy : isBudget ? budgetGroupBy : undefined} budgetId={isBudget ? activeBudgetId : undefined} includeDraft={isBudget ? includeDraftBudgets : undefined} showInitialBalance={showInitialBalance} showEndBalance={showEndBalance} hideZeroLines={hideZeroLines} money={fmtMoney} />
            ) : data ? (
              <Comparison key={leaf.report} data={data} report={leaf.report} money={fmtMoney} />
            ) : isAudit ? (
              <AuditTrail db={db} rows={auditPagedRows} loading={isServer() && serverAuditLog === undefined} denied={isServer() && serverAuditLog === null} error={auditError} />
            ) : requestedStatementIds.length ? (
              requestedStatementIds.map((partnerId) => <CustomerStatement key={partnerId} db={db} period={effectivePeriod} companyId={selectedCompany} initialPartnerId={partnerId} fixedPartner money={fmtMoney} />)
            ) : isIndirectCashFlow ? (
              <CashFlowIndirect
                db={db}
                period={effectivePeriod}
                companyId={selectedCompany}
                analyticAccountIds={analyticAccountIds}
                money={fmtMoney}
              />
            ) : (
              <Body
                db={leaf.report === 'valuation' ? companyDb : db}
                sourceDb={sourceDb}
                period={effectivePeriod}
                companyId={selectedCompany}
                categoryId={valuationCategoryId}
                productId={activeValuationProductId}
                warehouseId={activeValuationWarehouseId}
                locationId={activeValuationLocationId}
                analyticAccountIds={analyticAccountIds}
                partnerIds={partnerFilterIds}
                unreconciledOnly={unreconciledOnly}
                variant={activeTaxVariant}
                sort={auditSort}
                includePayments={auditPayments}
                kind={deferredKind}
                groupBy={isTrial ? trialGroupBy : isBudget ? budgetGroupBy : isValuation ? valuationGroupBy : depreciationGroupBy}
                budgetId={isBudget ? activeBudgetId : undefined}
                journalId={leaf.report === 'inalterability' ? activeInalterabilityJournalId : undefined}
                agedData={agedData}
                agingOptions={agingOptions}
                rootPlans={rootPlans}
                hasUnassigned={hasUnassigned}
                money={fmtMoney}
                hideZeroLines={hideZeroLines}
                includeDraft={leaf.report === 'depreciation' ? includeUnposted : isBudget ? includeDraftBudgets : leaf.report === 'journalAudit' ? auditDraft : false}
                ledgerId={leaf.report === 'depreciation' ? (ledger ? ledger.id : null) : undefined}
                accountType={accountType}
                groupByPartner={groupByPartner}
                showJournalAccount={showJournalAccount}
                onPartnerChange={setSelectedStatementId}
                showInitialBalance={showInitialBalance}
                showEndBalance={showEndBalance}
                statusFilter={isFollowUps ? followupStatusFilter : undefined}
                isPrinting={isPrinting}
                selectedKeys={isFollowUps && !isPrinting ? selectedFollowUps : undefined}
                onToggle={isFollowUps && !isPrinting ? toggleFollowUpKey : undefined}
                onPostpone={isFollowUps && !isPrinting ? (partnerId, cId) => { setFollowupError(''); setFollowupPostpone({ targets: [{ partnerId, companyId: cId }], spec: postponeFollowUpWizardSpec(), error: '' }); } : undefined}
                onUnpostpone={isFollowUps && !isPrinting ? (partnerId, cId) => handleUnpostponeTargets([{ partnerId, companyId: cId }]) : undefined}
              />
            )}
          </table>
        </div>
      )}
      {!isPrinting && activeGenerateWizard && (
        <Wizard
          key={activeGenerateWizard.id}
          db={db}
          spec={activeGenerateWizard.spec}
          error={activeGenerateWizard.error}
          pending={Boolean(activeGenerateWizard.pending)}
          onConfirm={confirmGenerateWizard}
          onCancel={cancelGenerateWizard}
        />
      )}
      {!isPrinting && followupPostpone && (
        <Wizard
          db={db}
          spec={followupPostpone.spec}
          error={followupPostpone.error}
          onConfirm={confirmFollowupPostpone}
          onCancel={() => setFollowupPostpone(null)}
        />
      )}
      {!isPrinting && followupBatchReport && (
        <FollowUpBatchResultModal report={followupBatchReport} onClose={() => setFollowupBatchReport(null)} />
      )}
    </ReportPrintView>
  );
}
