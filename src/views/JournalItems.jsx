import { analyticLineAccountIds } from '../analytic_distribution.js';
import { analyticLineMoveLineIndex } from '../models/analyticplus.js';
import { anyAnalyticAccountingEnabled } from '../models/analytic-setting.js';
import { Fragment, useRef, useState } from 'react';
import { canCreateAssetFromJournalItem, createAssetsFromJournalItems } from '../models/assets.js';
import { companyViewDb } from '../companyView.js';
import { trialOpeningItems } from '../models/reports.js';
import { cashFlowDirectDrill, cashFlowIndirectDrill } from '../models/reportDrills.js';
import { agedBalance, agedReportDate, BUCKETS, isCashRoundingLine, openInstallments, taxItems } from '../models/finance.js';
import { analyticEligibleAccount, analyticMoveItems, filterByAnalytic, isLiquidityJournal, isReconcilableAccount, isValidAccrualAccount, journalItems, reconciledItemFilter } from '../models/ledger.js';
import { resolveLineTaxes } from '../models/taxes.js';
import { hasMultiCurrency, reportingBookedOrNull } from '../models/money.js';
import { RateNote } from './RateNote.jsx';
import { read } from '../orm.js';
import { models } from '../models/index.js';
import { commit, companiesOf, getDb, useDb } from '../store.js';
import { writeoffJournalItem } from '../models/pay.js';
import { reconcileLedgerItems, unreconcileLedgerItems } from '../models/glReconcile.js';
import { monthFilters, parseAmount, today } from '../models/common.js';
import { money, OptionalColsMenu, useOptionalColumns } from '../ui.jsx';
import { dateLocale, t } from '../i18n.js';
import { companyCurrencyRecord, companyNegativeFormat, findCompanyCurrencyRecord, roundCurrency } from '../money.js';
import { downloadXlsx } from '../xlsx.js';
import { downloadCsv } from '../csv.js';
import { ReportPrintView } from './FinancialReportPrint.jsx';
import { accountInCompany, currentCompany, documentCompany, isValidCompanyJournal } from '../models/company.js';
import { markAsReviewed } from '../models/accounting.js';
import { automaticEntryDefaults, canChangePeriod, canMoveToAccount, canPostJournalItems, changePeriod, moveToAccount, postJournalItems } from '../models/automaticEntry.js';

/** Account roots use only the explicit account code. */
export const accountCodeRoot = (account) => typeof account?.code === 'string' && account.code ? account.code.slice(0, 2) : null;

/** Only ledger-derived active reconciliation groups can be opened. */
export function matchingGroupKey(line) {
  return line.reconciliation_group ? `matching:${line.reconciliation_group}` : null;
}

export const matchesMatchingGroup = (line, key) => Boolean(key) && matchingGroupKey(line) === key;

const OPTIONAL_STORAGE_KEY = 'mizan-report-cols:journalItems';

const ITEM_COLUMNS = [
  { key: 'invoice_date', label: 'Invoice Date', optional: 'hide' },
  { key: 'date', label: 'Date', optional: false },
  { key: 'company_id', label: 'Company', optional: 'hide', multiCompanyOnly: true },
  { key: 'journal_id', label: 'Journal', optional: 'hide' },
  { key: 'move_id', label: 'Journal Entry', optional: false },
  { key: 'status', label: 'Status', optional: 'hide' },
  { key: 'account_id', label: 'Account', optional: false },
  { key: 'partner_id', label: 'Partner', optional: 'show' },
  { key: 'ref', label: 'Reference', optional: 'hide' },
  { key: 'product_id', label: 'Product', optional: 'hide' },
  { key: 'name', label: 'Label', optional: 'show' },
  { key: 'analytic_distribution', label: 'Analytic Distribution', optional: 'hide' },
  { key: 'taxes', label: 'Taxes', optional: 'hide' },
  { key: 'amount_currency', label: 'In Currency', numeric: true, optional: 'hide', multiCurrencyOnly: true },
  { key: 'currency_id', label: 'Currency', optional: 'hide', multiCurrencyOnly: true },
  { key: 'debit', label: 'Debit', numeric: true, optional: false, sum: 'Total Debit' },
  { key: 'credit', label: 'Credit', numeric: true, optional: false, sum: 'Total Credit' },
  { key: 'tax_grids', label: 'Tax Grids', optional: 'hide' },
  { key: 'discount_date', label: 'Discount Date', optional: 'hide' },
  { key: 'discount_amount_currency', label: 'Discount Amount', numeric: true, optional: 'hide' },
  { key: 'tax_line_id', label: 'Originator Tax', optional: 'hide' },
  { key: 'group_tax_id', label: 'Originator Group of Taxes', optional: 'hide' },
  { key: 'date_maturity', label: 'Due Date', optional: 'hide' },
  { key: 'balance', label: 'Balance', numeric: true, optional: 'hide', sum: 'Total Balance' },
  { key: 'matching', label: 'Matching', optional: 'show' },
  { key: 'amount_residual', label: 'Residual', numeric: true, optional: 'hide', sum: 'Total Residual' },
  { key: 'amount_residual_currency', label: 'Residual in Currency', numeric: true, optional: 'hide', multiCurrencyOnly: true },
];

const GROUP_OPTIONS = [
  { key: 'move', label: 'Journal Entry' },
  { key: 'account', label: 'Account' },
  { key: 'partner', label: 'Partner' },
  { key: 'journal', label: 'Journal' },
  { key: 'company', label: 'Company' },
  { key: 'status', label: 'Status' },
  { key: 'date', label: 'Date' },
  { key: 'invoice_date', label: 'Invoice Date' },
  { key: 'taxes', label: 'Taxes' },
  { key: 'tax_grids', label: 'Tax Grid' },
  { key: 'matching', label: 'Matching' },
];

const isProfitAndLoss = (account) => analyticEligibleAccount(account) || ['expense_depreciation'].includes(account?.account_type);

const ITEM_FILTER_GROUPS = [
  [
    { id: 'unposted', label: 'Unposted', fn: (line) => line.move_state === 'draft' },
    { id: 'posted', label: 'Posted', fn: (line) => line.move_state === 'posted' },
  ],
  [
    { id: 'to_check', label: 'To Check', fn: (line) => line.to_check === true },
  ],
  [
    { id: 'not_secured', label: 'Not Secured', fn: (line) => line.move_state === 'posted' && !line.inalterable_hash },
  ],
  [
    { id: 'unreconciled', label: 'Unreconciled', fn: (line) => isReconcilableAccount(line._account) && line.reconciled !== true && Math.abs(line.balance) > 1e-9 },
    { id: 'with_residual', label: 'With residual', fn: (line) => isReconcilableAccount(line._account) && Math.abs(line.amount_residual ?? 0) > 1e-9 },
  ],
  [
    { id: 'sales', label: 'Sales', fn: (line) => line._journal?.type === 'sale' },
    { id: 'purchases', label: 'Purchases', fn: (line) => line._journal?.type === 'purchase' },
    { id: 'bank', label: 'Bank', fn: (line) => line._journal?.type === 'bank' },
    { id: 'cash', label: 'Cash', fn: (line) => line._journal?.type === 'cash' },
    { id: 'credit', label: 'Credit', fn: (line) => line._journal?.type === 'credit' },
    { id: 'misc', label: 'Miscellaneous', fn: (line) => line._journal?.type === 'general' },
  ],
  [
    { id: 'payable', label: 'Payable', fn: (line) => line._account?.account_type === 'liability_payable' },
    { id: 'receivable', label: 'Receivable', fn: (line) => line._account?.account_type === 'asset_receivable' },
    { id: 'pl', label: 'P&L Accounts', fn: (line) => isProfitAndLoss(line._account) },
  ],
  monthFilters('date', 'Date'),
  monthFilters('invoice_date', 'Invoice Date'),
];

const defaultFiltersForMode = (mode) => (mode === 'draft' ? ['unposted'] : mode === 'unreconciled' ? ['posted', 'unreconciled'] : mode === 'to_check' ? ['to_check'] : ['posted']);

function formatMonthLabel(monthKey) {
  if (!monthKey) return t('Undefined');
  return new Date(`${monthKey}-01T00:00`).toLocaleDateString(dateLocale, { month: 'long', year: 'numeric' });
}

function lineIds(line, key, altKey = null) {
  const raw = line[key] ?? (altKey ? line[altKey] : null);
  return Array.isArray(raw) ? raw.filter(Boolean) : (raw ? [raw] : []);
}

function formatAnalyticDistribution(db, line) {
  const entries = line.analytic_distribution && typeof line.analytic_distribution === 'object'
    ? Object.entries(line.analytic_distribution)
    : line.analytic_account_id
      ? [[line.analytic_account_id, 100]]
      : [];
  return entries
    .map(([id, pct]) => {
      const acc = read(db, 'account.analytic.account', Number(id));
      const label = acc?.name ?? String(id);
      return `${label}: ${pct}%`;
    })
    .join(', ');
}

function resolveLineTaxInfo(db, line, move) {
  const isTaxLine = (line.tax_id != null || Boolean(line.tax_name)) && !line.tax_zero && !line.tax_grid_base;
  if (isTaxLine) {
    return {
      taxIds: [],
      taxes: '',
      originatorTax: read(db, 'account.tax', line.tax_id)?.name ?? line.tax_name ?? '',
    };
  }
  const explicitIds = lineIds(line, 'tax_ids', line.tax_zero ? 'tax_id' : null);
  const collected = new Set(explicitIds);
  if (!collected.size && line.invoice_sources?.length && move?.invoice_line_ids?.length) {
    const sourceSet = new Set(line.invoice_sources.map((s) => s.line_id).filter(Boolean));
    for (const invLine of move.invoice_line_ids) {
      if (sourceSet.size && !sourceSet.has(invLine.id)) continue;
      for (const tid of lineIds(invLine, 'tax_ids', 'tax_id')) collected.add(tid);
    }
  }
  const taxIds = [...collected];
  const resolvedNames = taxIds.map((id) => read(db, 'account.tax', id)?.name).filter(Boolean).join(', ');
  return {
    taxIds,
    taxes: resolvedNames || (line.tax_zero && line.tax_name ? line.tax_name : ''),
    originatorTax: '',
  };
}

/** Select journal item lines matching a generic tax report cell drill (base or tax). */
export function selectTaxDrillLines(db, reportDb, items, { taxId, taxKind, taxSide, from, to, companyId, reviewMode }) {
  if (!taxId) return null;
  const taxScope = taxItems(reportDb, {
    from,
    to,
    company_id: companyId,
    reviewMode,
    includeDraftInvoices: ['all', 'draft'].includes(reviewMode),
    taxIds: [taxId],
  }).filter((item) => !taxSide || item.side === taxSide);
  const taxMoveIds = new Set(taxScope.map((item) => item.move_id));
  const selected = new Set();
  const isTaxLine = (line) => (line.tax_id != null || Boolean(line.tax_name)) && !line.tax_zero && !line.tax_grid_base;
  if (taxKind !== 'base') {
    const scopeKeys = new Set(taxScope.filter((line) => (line.group_tax_id ?? line.tax_id) === taxId).map((line) => JSON.stringify([line.move_id, line.line_index])));
    for (const line of items) {
      if (isTaxLine(line) && scopeKeys.has(JSON.stringify([line.move_id, line.line_index]))) selected.add(line);
    }
    return selected;
  }
  const byMove = new Map();
  for (const line of items) {
    if (!taxMoveIds.has(line.move_id)) continue;
    if (!byMove.has(line.move_id)) byMove.set(line.move_id, []);
    byMove.get(line.move_id).push(line);
  }
  for (const [moveId, moveLines] of byMove) {
    const move = read(db, 'account.move', moveId);
    const invLines = move?.invoice_line_ids ?? [];
    const direct = moveLines.filter((line) => {
      if (isTaxLine(line)) return false;
      if ((line.tax_ids ?? []).includes(taxId) || (line.tax_zero && line.tax_id === taxId)) return true;
      if (!line.tax_ids?.length && line.invoice_sources?.length && invLines.length) {
        const sourceById = new Set(line.invoice_sources.map((s) => s.line_id).filter(Boolean));
        const sourceByIdx = new Set(line.invoice_sources.map((s) => s.index).filter(Number.isInteger));
        return invLines.some((invLine, idx) => (
          (sourceById.size ? sourceById.has(invLine.id) : sourceByIdx.has(idx))
          && (lineIds(invLine, 'tax_ids', 'tax_id').includes(taxId) || resolveLineTaxes(invLine).some((t) => Number(t.tax_id) === taxId))
        ));
      }
      return false;
    });
    if (direct.length) {
      direct.forEach((line) => selected.add(line));
      continue;
    }
    const baseLines = moveLines.filter((line) => {
      if (isTaxLine(line) || line.tax_line_id || ['line_section', 'line_subsection', 'line_note'].includes(line.display_type) || isCashRoundingLine(line)) return false;
      const accountType = read(db, 'account.account', line.account_id)?.account_type;
      return !['asset_receivable', 'liability_payable', 'asset_cash'].includes(accountType);
    });
    if (baseLines.length) {
      baseLines.forEach((line) => selected.add(line));
      continue;
    }
    for (const line of moveLines) {
      if ((line.tax_line_id ?? (isTaxLine(line) ? line.tax_id : null)) === taxId) selected.add(line);
    }
  }
  return selected;
}

export function matchesItemSearch(line, rawQuery) {
  const trimmed = rawQuery.trim();
  if (!trimmed) return true;
  const q = trimmed.toLowerCase();
  const parsedAmount = parseAmount(trimmed);
  if (Number.isFinite(parsedAmount)) {
    const d = Number(line.debit) || 0;
    const c = Number(line.credit) || 0;
    if (Math.abs(d - parsedAmount) < 1e-9 || Math.abs(c - parsedAmount) < 1e-9) return true;
  }
  return [line.name, line.ref, line.account, line._account?.display_name, line.partner, line.move_name, line.journal, line.product, line.taxes, line.company]
    .some((value) => String(value ?? '').toLowerCase().includes(q));
}

function groupKeyForLine(line, group) {
  if (group === 'date') return line.date ? line.date.slice(0, 7) : '';
  if (group === 'invoice_date') return line.invoice_date ? line.invoice_date.slice(0, 7) : '';
  if (group === 'taxes') return line.taxKey;
  if (group === 'tax_grids') return line.gridKey;
  if (group === 'matching') return line.matchingText;
  if (group === 'status') return line.move_state ?? null;
  if (group) return line[`${group}_id`] ?? null;
  return null;
}

function cellClassName(col, line, todayDate) {
  const classes = [];
  if (col.numeric) classes.push('num');
  if ((col.key === 'debit' || col.key === 'credit') && Math.abs(Number(line[col.key]) || 0) < 1e-9) classes.push('muted');
  if (col.key === 'date_maturity' && line.date_maturity && !line.reconciled && line.date_maturity < todayDate) classes.push('danger');
  return classes.length ? classes.join(' ') : undefined;
}

export function JournalItems({ leaf = {} } = {}) {
  const db = companyViewDb(useDb());
  const mode = leaf.reviewMode ?? 'posted';
  const initialParams = new URLSearchParams((globalThis.location?.hash ?? '').split('?')[1] ?? '');
  const [from, setFrom] = useState(() => initialParams.get('from') ?? '');
  const [to, setTo] = useState(() => initialParams.get('to') ?? '');
  const [query, setQuery] = useState('');
  const [accountRoot, setAccountRoot] = useState(null);
  const [matchingGroup, setMatchingGroup] = useState(null);
  const [group, setGroup] = useState(() => (leaf.groupBy?.[0] ? leaf.groupBy[0].replace('_id', '') : (mode === 'to_check' ? 'journal' : '')));
  const [activeFilters, setActiveFilters] = useState(() => initialParams.has('move') ? [] : initialParams.get('reviewMode') === 'all' ? ['posted', 'unposted'] : defaultFiltersForMode(mode));
  const [optionalState, isVisible, toggleCol] = useOptionalColumns(OPTIONAL_STORAGE_KEY);
  const [selected, setSelected] = useState([]);
  const [action, setAction] = useState('');
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState('');
  const [percentage, setPercentage] = useState('100');
  const [journalId, setJournalId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [accountEdited, setAccountEdited] = useState(false);
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);
  const tableRef = useRef(null);

  const keyOf = (line) => JSON.stringify([line.move_id, line.line_identity]);
  const toggleFilter = (id) => setActiveFilters((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const handlePost = async () => {
    setError('');
    setBusy(true);
    try {
      const visible = new Set(journalItems(companyViewDb(getDb()), { reviewMode: 'all' }).map(keyOf));
      if (selected.some((item) => !visible.has(keyOf(item)))) throw new Error('The selected items are no longer visible; refresh the selection');
      const result = postJournalItems(getDb(), selected);
      if ((await commit(result)).ok) { setSelected([]); setAction(''); }
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const run = async (event) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const visible = new Set(journalItems(companyViewDb(getDb()), { reviewMode: 'all' }).map(keyOf));
      if (selected.some((item) => !visible.has(keyOf(item)))) throw new Error('The selected items are no longer visible; refresh the selection');
      const execute = {
        Reconcile: (d, sel, opts) => reconcileLedgerItems(d, sel, { date: opts.date, amount: opts.amount }),
        'Reconcile with write-off': (d, sel, opts) => reconcileLedgerItems(d, sel, {
          date: opts.date,
          writeoff: { journalId: opts.journalId, accountId: opts.accountId, date: opts.date, label: opts.label },
        }),
        Unreconcile: (d, sel, opts) => unreconcileLedgerItems(d, sel, { date: opts.date }),
        'Write Off': writeoffJournalItem,
        'Create Asset': createAssetsFromJournalItems,
        'Move to Account': (d, sel, opts) => moveToAccount(d, sel, {
          destinationAccountId: opts.accountId,
          date: opts.date,
          journalId: opts.journalId || null,
        }),
        'Change Period': (d, sel, opts) => changePeriod(d, sel, {
          date: opts.date,
          percentage: opts.percentage,
          accountId: opts.accountId || null,
          journalId: opts.journalId || null,
        }),
      }[action];
      const result = execute(getDb(), selected, {
        date,
        amount: amount === '' ? null : Number(amount),
        percentage: percentage === '' ? 100 : Number(percentage),
        journalId: journalId ? Number(journalId) : null,
        accountId: accountId ? Number(accountId) : null,
        label,
      });
      if ((await commit(result)).ok) { setSelected([]); setAction(''); }
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const handleMarkReviewed = async () => {
    setError('');
    setBusy(true);
    try {
      const moveIds = [...new Set(selected.map((s) => s.move_id).filter(Boolean))];
      let nextDb = getDb();
      if (moveIds.length) nextDb = markAsReviewed(nextDb, moveIds);
      const res = await commit(nextDb);
      if (res.ok) setSelected([]);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const name = (model, id) => read(db, model, id)?.name ?? '';
  const names = (model, ids) => ids.map((id) => name(model, id)).filter(Boolean).join(', ');
  const title = mode === 'unreconciled' ? 'Unreconciled' : mode === 'draft' ? 'Draft Entries' : mode === 'to_check' ? 'To Check' : 'Journal Items';
  const baseName = mode === 'unreconciled' ? 'unreconciled' : mode === 'draft' ? 'draft_entries' : mode === 'to_check' ? 'to_check' : 'journal_items';

  // The account form's Balance button opens this report scoped to that account (#/...?account=ID),
  // and Reconciled items smart button scopes it to the matched reconciliation set (#/...?reconciled_of=ID).
  const hashParams = new URLSearchParams((globalThis.location?.hash ?? '').split('?')[1] ?? '');
  const accountFilter = Number(hashParams.get('account')) || null;
  const accountIdsFilter = (hashParams.get('accounts') ?? '').split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  const activeAccountIds = accountFilter ? [accountFilter] : [...new Set(accountIdsFilter)];
  const partnerParam = hashParams.get('partner');
  const partnerFilter = partnerParam === 'none' ? null : Number(partnerParam) || null;
  const hasPartnerFilter = partnerParam === 'none' || partnerFilter != null;
  const reportAccountType = hashParams.get('accountType');
  const reportTaxId = Number(hashParams.get('tax')) || null;
  const reportTaxKind = hashParams.get('taxKind');
  const reportTaxSide = hashParams.get('taxSide');
  const trialOpening = hashParams.get('trialOpening');
  const cashFlowAccount = Number(hashParams.get('cashFlowAccount')) || null;
  const cashFlowSection = hashParams.get('cashFlowSection') || null;
  const cashFlowLine = hashParams.get('cashFlowLine') || null;
  const agedKind = hashParams.get('agedKind');
  const agedBucket = hashParams.get('agedBucket');
  const journalFilter = Number(hashParams.get('journal')) || null;
  const reportJournalIds = (hashParams.get('journals') ?? '').split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  const moveFilter = Number(hashParams.get('move')) || null;
  const reconciledOf = Number(hashParams.get('reconciled_of')) || null;
  const companyParam = Number(hashParams.get('company')) || null;
  const allowedCompanies = new Set(db.settings?.allowed_company_ids ?? [db.settings?.current_company_id ?? 1]);
  const scopedCompanyParam = companyParam && allowedCompanies.has(companyParam) ? companyParam : null;
  // Same company scope as accountBalance: the account's company, else the reconciled move's, else current one.
  const filterAccount = accountFilter ? read(db, 'account.account', accountFilter) : null;
  const filterMove = reconciledOf ? read(db, 'account.move', reconciledOf) : null;
  const activeAccountCompany = scopedCompanyParam ?? db.settings?.current_company_id ?? 1;
  const reportCompany = filterAccount
    ? (accountInCompany(filterAccount, activeAccountCompany) ? activeAccountCompany : (filterAccount.company_id ?? activeAccountCompany))
    : filterMove
      ? (filterMove.company_id ?? scopedCompanyParam ?? db.settings?.current_company_id ?? 1)
      : (scopedCompanyParam ?? null);
  const filterCompany = matchingGroup ? null : reportCompany;
  const matchesReconciliation = filterMove ? reconciledItemFilter(db, filterMove) : null;
  const multiCompany = companiesOf(db).length > 1;
  const multiCurrency = hasMultiCurrency(db);
  const stateField = models['account.move'].fields.state;
  const reportDb = reportJournalIds.length ? { ...db, unfilteredDb: db, records: { ...db.records, 'account.move': (db.records['account.move'] ?? []).filter((move) => reportJournalIds.includes(move.journal_id)) } } : db;
  const reportMode = hashParams.get('reviewMode') === 'all' ? 'all' : 'posted';
  const reportCashBasis = hashParams.get('cashBasis') === '1';
  const analyticAccountIds = (hashParams.get('analytics') ?? '').split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  const sumCurrency = companyCurrencyRecord(db, db.settings?.current_company_id);
  const sumNegativeFormat = companyNegativeFormat(db, filterCompany ?? db.settings?.current_company_id);
  // Cash flow drill-downs: the direct method drills the cash legs of the source moves, the indirect
  // method drills the journal items behind a report line; both carry the amount each item contributes.
  const directDrill = (cashFlowAccount || cashFlowSection)
    ? cashFlowDirectDrill(reportDb, { from, to, company_id: filterCompany, analyticAccountIds, reviewMode: reportMode, accountId: cashFlowAccount, section: cashFlowSection })
    : null;
  const indirectDrill = cashFlowLine
    ? cashFlowIndirectDrill(reportDb, { from, to, company_id: filterCompany, analyticAccountIds, reviewMode: reportMode, code: cashFlowLine })
    : null;
  // A drill without source items keeps its filter active: the list stays empty instead of showing
  // every journal item of the period. Repeated contributions to the same underlying journal item
  // (e.g. depreciation in both net profit and adjustments) aggregate without collapsing distinct lines.
  const drillKeyOf = (line) => (
    line.line_index != null
      ? JSON.stringify([line.move_id, line.line_index, Boolean(line.analytic_offset)])
      : keyOf(line)
  );
  const drillItems = directDrill ? directDrill.items : (indirectDrill ? indirectDrill.items : null);
  const drillShares = drillItems ? new Map() : null;
  for (const item of drillItems ?? []) {
    const key = drillKeyOf(item);
    drillShares.set(key, (drillShares.get(key) ?? 0) + (Number(item.drill_amount) || 0));
  }
  const hasDrill = Boolean(drillShares);
  const drillShareFor = (line) => roundCurrency(drillShares?.get(drillKeyOf(line)) ?? 0, sumCurrency) || 0;
  // An analytic drill can point at one analytic line: only its own journal line is shown.
  const analyticLineId = Number(hashParams.get('analyticLine')) || null;
  const analyticLine = analyticLineId ? read(db, 'account.analytic.line', analyticLineId) : null;
  const lineCarriesAnalytic = (line, analyticAccountId) => {
    const distribution = line.analytic_distribution;
    return distribution && typeof distribution === 'object'
      ? Object.entries(distribution).some(([key, pct]) => (Number(pct) || 0) > 0 && key.split(',').some((id) => Number(id) === Number(analyticAccountId)))
      : Number(line.analytic_account_id) === Number(analyticAccountId);
  };
  const targetAnalyticIds = analyticAccountIds.length
    ? analyticAccountIds
    : (analyticLine ? analyticLineAccountIds(analyticLine) : []);
  const matchesAnalyticLine = (line) => {
    if (!analyticLineId) return true;
    if (!analyticLine) return false;
    const lineAnalyticIds = analyticLineAccountIds(analyticLine);
    if (analyticAccountIds.length && !analyticAccountIds.some((id) => lineAnalyticIds.includes(id))) return false;
    if (analyticLine.move_id && line.move_id !== analyticLine.move_id) return false;
    if (analyticLine.general_account != null && line.account_id !== analyticLine.general_account) return false;
    return targetAnalyticIds.some((id) => lineCarriesAnalytic(line, id));
  };
  const agingInterval = Number(hashParams.get('agingInterval')) || 30;
  const agingBasedOn = hashParams.get('agingBasedOn') ?? 'base_on_maturity_date';
  const ageRange = agedKind && agedBucket ? BUCKETS(agingInterval).find(([key]) => key === agedBucket) : null;
  const agedCutoff = ageRange ? agedReportDate(to) : null;
  const agedRow = ageRange ? agedBalance(reportDb, agedKind, agedCutoff, filterCompany, { aging_interval: agingInterval, aging_based_on: agingBasedOn, reviewMode: reportMode }).rows.find((row) => (row.partner_id ?? null) === partnerFilter) : null;
  const agedMoves = agedRow ? new Set(agedRow.invoices.filter((item) => item[agedBucket]).map((item) => item.move_id)) : new Set();
  const matchesAgedItem = (line) => {
    if (!ageRange) return true;
    const move = read(reportDb, 'account.move', line.move_id);
    if (!agedMoves.has(line.move_id) || read(db, 'account.account', line.account_id)?.account_type !== (agedKind === 'payable' ? 'liability_payable' : 'asset_receivable')) return false;
    const due = line.date_maturity ?? move?.invoice_date_due ?? line.date;
    if (['out_invoice', 'in_invoice', 'out_refund', 'in_refund'].includes(move?.move_type) && !openInstallments(reportDb, move, agedKind, agedCutoff).some((installment) => installment.date === due)) return false;
    const date = agingBasedOn === 'base_on_invoice_date' ? (line.invoice_date ?? line.date) : due;
    const days = Math.floor((new Date(agedCutoff) - new Date(date)) / 864e5);
    return days >= ageRange[2] && days <= ageRange[3];
  };
  const rawItems = journalItems(db, { ...(matchingGroup ? {} : { from: hasDrill ? undefined : from, to: agedCutoff ?? to }), reviewMode: !matchingGroup && moveFilter ? 'all_with_cancel' : 'all', includeDraftInvoices: Boolean(ageRange || (reportTaxId && reportMode === 'all')), useTaxableSupplyDate: Boolean(reportTaxId), ...(reportCashBasis ? { cashBasis: true } : {}), ...(filterCompany ? { company_id: filterCompany } : {}) });
  const sourceItems = !matchingGroup && analyticAccountIds.length
    ? ((cashFlowAccount || cashFlowSection || cashFlowLine) ? analyticMoveItems(rawItems, analyticAccountIds, db) : filterByAnalytic(rawItems, analyticAccountIds))
    : rawItems;
  const trialItems = trialOpening ? sourceItems.filter((line) => line.date < trialOpening || !line.is_closing) : sourceItems;
  const preTaxItems = trialOpening ? trialOpeningItems(db, trialItems, trialOpening) : trialItems;
  const taxDrillLines = !matchingGroup && reportTaxId
    ? selectTaxDrillLines(db, reportDb, preTaxItems, {
        taxId: reportTaxId,
        taxKind: reportTaxKind,
        taxSide: reportTaxSide,
        from,
        to: agedCutoff ?? to,
        companyId: filterCompany,
        reviewMode: reportMode,
      })
    : null;
  const filteredPreTax = preTaxItems
    .filter((line) => matchingGroup || ((!activeAccountIds.length || activeAccountIds.includes(line.account_id)) && (!hasPartnerFilter || (line.partner_id ?? null) === partnerFilter) && (!hasDrill || drillShares.has(drillKeyOf(line))) && matchesAnalyticLine(line) && matchesAgedItem(line) && (!taxDrillLines || taxDrillLines.has(line)) && (!reportAccountType || (reportAccountType === 'both' ? ['asset_receivable', 'liability_payable'] : [reportAccountType === 'payable' ? 'liability_payable' : 'asset_receivable']).includes(read(db, 'account.account', line.account_id)?.account_type)) && (hashParams.get('unreconciled') !== '1' || Math.abs(line.amount_residual ?? 0) > 1e-9) && (!journalFilter || line.journal_id === journalFilter) && (!reportJournalIds.length || reportJournalIds.includes(line.journal_id)) && (!moveFilter || (line.move_id === moveFilter && !['line_section', 'line_subsection', 'line_note'].includes(line.display_type))) && (!reconciledOf || (matchesReconciliation && matchesReconciliation(line)))));
  const narrowedPreTax = (() => {
    if (matchingGroup || !analyticLine || !analyticLine.move_id) return filteredPreTax;
    const targetLineIndex = analyticLineMoveLineIndex(db, analyticLine);
    return targetLineIndex != null
      ? filteredPreTax.filter((line) => line.line_index === targetLineIndex)
      : filteredPreTax;
  })();
  const enriched = narrowedPreTax
    .map((line) => {
      const move = read(db, 'account.move', line.move_id);
      const lineCompanyCurr = findCompanyCurrencyRecord(db, line.company_id);
      const isForeign = Boolean(line.currency_id && lineCompanyCurr && line.currency_id !== lineCompanyCurr.id);
      const { taxIds, taxes, originatorTax } = resolveLineTaxInfo(db, line, move);
      const gridIds = lineIds(line, 'tax_tag_ids', 'tag_ids');
      const matchingText = line.matching_number ?? (line.full_reconcile_id ? String(line.full_reconcile_id) : line.reconciled ? t('Reconciled') : '');
      return {
        ...line,
        _account: read(db, 'account.account', line.account_id),
        _journal: read(db, 'account.journal', line.journal_id),
        _companyCurrency: lineCompanyCurr,
        _isForeign: isForeign,
        _currency: isForeign ? read(db, 'res.currency', line.currency_id) : null,
        account: name('account.account', line.account_id),
        partner: name('res.partner', line.partner_id),
        journal: name('account.journal', line.journal_id),
        product: name('product', line.product_id),
        analytic_distribution_label: formatAnalyticDistribution(db, line),
        taxKey: taxIds.slice().sort((a, b) => a - b).join(','),
        taxes,
        originator_tax: originatorTax,
        group_tax: line.group_tax_id != null ? name('account.tax', line.group_tax_id) : '',
        gridKey: gridIds.slice().sort((a, b) => a - b).join(','),
        tax_grids: names('account.account.tag', gridIds),
        matchingText,
        company: name('res.company', line.company_id),
        to_check: move?.to_check === true,
        status: stateField.options.find(([value]) => value === line.move_state)?.[1] ?? '',
        balance: (Number(line.debit) || 0) - (Number(line.credit) || 0),
        ...(hasDrill ? { drill_amount: drillShareFor(line) } : {}),
        can_create_asset: canCreateAssetFromJournalItem(db, line, move),
      };
    });

  const activeGroups = ITEM_FILTER_GROUPS
    .map((g) => g.filter((f) => activeFilters.includes(f.id)))
    .filter((g) => g.length);
  const filteredRows = enriched
    .filter((line) => matchingGroup || activeGroups.every((g) => g.some((f) => mode === 'unreconciled' && f.id === 'unreconciled' ? isReconcilableAccount(line._account) && (line.amount_residual == null || Math.abs(line.amount_residual) > 1e-9) : f.fn(line))))
    .filter((line) => matchingGroup || matchesItemSearch(line, query))
    .filter((line) => !matchingGroup || matchesMatchingGroup(line, matchingGroup));
  const rootCounts = new Map();
  for (const line of filteredRows) {
    const root = accountCodeRoot(line._account);
    if (root) rootCounts.set(root, (rootCounts.get(root) ?? 0) + 1);
  }
  const rows = filteredRows.filter((line) => matchingGroup || !accountRoot || accountCodeRoot(line._account) === accountRoot);

  const groups = new Map();
  for (const line of rows) {
    const key = groupKeyForLine(line, group);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(line);
  }
  const groupTitle = (key, lines) => {
    if (group === 'move') return lines[0].move_name || t('Undefined');
    if (group === 'date' || group === 'invoice_date') return formatMonthLabel(key);
    if (group === 'taxes') return lines[0].taxes || t('Undefined');
    if (group === 'tax_grids') return lines[0].tax_grids || t('Undefined');
    if (group === 'matching') return lines[0].matchingText || t('Undefined');
    if (group === 'status') return t(lines[0].status) || t('Undefined');
    return lines[0][group] || t('Undefined');
  };

  const allowedIds = db.settings?.allowed_company_ids ?? [currentCompany(db)];
  const actualCompanyIds = [...new Set(rows.map((l) => l.company_id).filter(Boolean))];
  const scopedCompanyIds = filterCompany
    ? [filterCompany]
    : (actualCompanyIds.length > 0 ? actualCompanyIds : allowedIds);
  const availableCols = ITEM_COLUMNS.filter((c) => (c.key !== 'analytic_distribution' || anyAnalyticAccountingEnabled(db, scopedCompanyIds)) && (!c.multiCompanyOnly || multiCompany) && (!c.multiCurrencyOnly || multiCurrency));
  const drillCols = hasDrill ? [{ key: 'drill_amount', label: 'Drill Amount', numeric: true }] : [];
  const visibleCols = [...availableCols.filter((c) => !c.optional || isVisible(c.key, c.optional !== 'hide')), ...drillCols];
  const optionalCols = availableCols.filter((c) => c.optional);
  // Lines of a company whose currency has no rate to the reporting currency are left out of the totals and counted.
  const unratedLines = rows.filter((l) => reportingBookedOrNull(db, l, 1) == null).length;
  const sumField = (lines, field) => roundCurrency(lines.reduce((acc, l) => acc + (reportingBookedOrNull(db, l, Number(l[field]) || 0) ?? 0), 0), sumCurrency);
  const totalDebit = sumField(rows, 'debit');
  const totalCredit = sumField(rows, 'credit');
  const totalBalance = roundCurrency(totalDebit - totalCredit, sumCurrency);
  const totalResidual = sumField(rows, 'amount_residual');
  const totalDrill = hasDrill ? roundCurrency(rows.reduce((sum, l) => sum + (Number(l.drill_amount) || 0), 0), sumCurrency) : null;
  const todayDate = today();
  const enrichedByKey = new Map(enriched.map((line) => [keyOf(line), line]));
  const selectedRows = selected.map((item) => enrichedByKey.get(keyOf(item))).filter(Boolean);
  const canPostSelected = canPostJournalItems(selectedRows);
  const canMoveAccountSelected = canMoveToAccount(selectedRows, db);
  const canChangePeriodSelected = canChangePeriod(selectedRows, db);
  const selectedHasDraft = selectedRows.some((line) => line.move_state === 'draft');
  const selectedHasIneligibleAsset = selectedHasDraft || selectedRows.some((line) => !line.can_create_asset);
  const selectableRows = rows.filter((line) => action !== 'Create Asset' || line.can_create_asset);
  const wizardCompanyId = selectedRows.length === 1 || new Set(selectedRows.map((l) => l.company_id)).size === 1
    ? (selectedRows[0]?.company_id ?? currentCompany(db))
    : currentCompany(db);
  const openAction = (btn) => {
    if (btn === 'Move to Account' && !canMoveAccountSelected) return;
    if (btn === 'Change Period' && !canChangePeriodSelected) return;
    if (['Move to Account', 'Change Period'].includes(btn)) {
      const defaults = automaticEntryDefaults(db, selectedRows, btn);
      setDate(defaults.date);
      setJournalId(defaults.journalId ? String(defaults.journalId) : '');
      setAccountId(defaults.accountId ? String(defaults.accountId) : '');
      setAccountEdited(false);
      setPercentage(defaults.percentage);
    }
    setAction(btn);
    setError('');
  };
  const visibleKeys = new Set(selectableRows.map(keyOf));
  const selectedKeys = new Set(selected.map(keyOf));
  const allSelected = selectableRows.length > 0 && selectableRows.every((line) => selectedKeys.has(keyOf(line)));

  const cellValue = (line, col) => {
    switch (col.key) {
      case 'invoice_date': return line.invoice_date ?? '';
      case 'date': return line.date ?? '';
      case 'company_id': return line.company;
      case 'company_currency_id': return line._companyCurrency?.name ?? '';
      case 'journal_id': return line.journal;
      case 'move_id': return line.move_name ?? '';
      case 'status': return line.status ? t(line.status) : '';
      case 'account_id': return line.account;
      case 'partner_id': return line.partner;
      case 'ref': return line.ref ?? '';
      case 'product_id': return line.product;
      case 'name': return line.name ?? '';
      case 'analytic_distribution': return line.analytic_distribution_label;
      case 'taxes': return line.taxes;
      case 'amount_currency': return line._isForeign && line.amount_currency != null ? line.amount_currency : '';
      case 'currency_id': return line._isForeign ? (line._currency?.name ?? '') : '';
      case 'debit': return Number(line.debit) || 0;
      case 'credit': return Number(line.credit) || 0;
      case 'tax_grids': return line.tax_grids;
      case 'discount_date': return line.discount_date ?? '';
      case 'discount_amount_currency': return line.discount_amount_currency ?? '';
      case 'tax_line_id': return line.originator_tax;
      case 'group_tax_id': return line.group_tax;
      case 'date_maturity': return line.date_maturity ?? '';
      case 'balance': return line.balance;
      case 'drill_amount': return line.drill_amount ?? 0;
      case 'matching': return line.matchingText;
      case 'amount_residual': return line.amount_residual ?? '';
      case 'amount_residual_currency': return line._isForeign && line.amount_residual_currency != null ? line.amount_residual_currency : '';
      default: return '';
    }
  };

  const renderCell = (line, col) => {
    const lineNegFmt = companyNegativeFormat(db, line.company_id);
    const fmt = { negativeFormat: lineNegFmt };
    switch (col.key) {
      case 'matching': return matchingGroupKey(line)
        ? <a href="#" onClick={(event) => { event.preventDefault(); setMatchingGroup(matchingGroupKey(line)); setSelected([]); }}>{line.matchingText}</a>
        : line.matchingText;
      case 'move_id': return line.move_id ? <a href={`#/accounting/entries/${line.move_id}`}>{line.move_name}</a> : line.move_name;
      case 'name': return line.cogs_origin_id && line.move_id ? <>{line.name ?? ''} <a href={`#/accounting/invoices/${line.move_id}`}>{t('COGS Origin')}</a></> : line.name ?? '';
      case 'status': return line.status ? <span className={`badge badge-${stateField.badge[line.move_state] ?? 'info'}`}>{t(line.status)}</span> : '';
      case 'amount_currency': return line._isForeign && line.amount_currency != null ? money(line.amount_currency, null, line._currency, fmt) : '';
      case 'debit': return money(line.debit || 0, null, line._companyCurrency, fmt);
      case 'credit': return money(line.credit || 0, null, line._companyCurrency, fmt);
      case 'discount_amount_currency': return line.discount_amount_currency != null ? money(line.discount_amount_currency, null, line._isForeign ? line._currency : line._companyCurrency, fmt) : '';
      case 'balance': return money(line.balance, null, line._companyCurrency, fmt);
      case 'drill_amount': return money(line.drill_amount ?? 0, null, sumCurrency, { negativeFormat: sumNegativeFormat });
      case 'amount_residual': return line.amount_residual != null ? money(line.amount_residual, null, line._companyCurrency, fmt) : '';
      case 'amount_residual_currency': return line._isForeign && line.amount_residual_currency != null ? money(line.amount_residual_currency, null, line._currency, fmt) : '';
      default: return cellValue(line, col);
    }
  };

  const buildExportRows = () => {
    const displayedRows = [...groups.values()].flat();
    let exportCols = [...visibleCols];
    const needCompanyCurrency = multiCompany || new Set(displayedRows.map((l) => l._companyCurrency?.name).filter(Boolean)).size > 1;
    if (needCompanyCurrency && !exportCols.some((c) => c.key === 'company_currency_id')) {
      const currIdx = exportCols.findIndex((c) => c.key === 'currency_id');
      const debitIdx = exportCols.findIndex((c) => c.key === 'debit');
      const insertIdx = currIdx >= 0 ? currIdx + 1 : debitIdx >= 0 ? debitIdx : exportCols.length;
      exportCols.splice(insertIdx, 0, {
        key: 'company_currency_id',
        label: 'Company Currency',
        numeric: false,
      });
    }

    const exportRows = [
      exportCols.map((col) => t(col.label)),
      ...displayedRows.map((line) => exportCols.map((col) => cellValue(line, col))),
    ];

    if (displayedRows.length > 0) {
      const debitColIdx = exportCols.findIndex((c) => c.key === 'debit');
      const totalsRow = exportCols.map((col, idx) => {
        if (col.key === 'debit') return totalDebit;
        if (col.key === 'credit') return totalCredit;
        if (col.key === 'balance') return totalBalance;
        if (col.key === 'amount_residual') return totalResidual;
        if (idx === 0) return t('Total');
        if (unratedLines > 0 && debitColIdx > 0 && idx === debitColIdx - 1) {
          return t('Excludes {n} documents in a currency with no exchange rate', { n: unratedLines });
        }
        return '';
      });
      exportRows.push(totalsRow);
    }

    return { exportCols, exportRows };
  };

  const exportCsv = () => {
    const { exportRows } = buildExportRows();
    downloadCsv(`${baseName}.csv`, exportRows);
  };

  const exportXlsx = () => {
    const { exportCols, exportRows } = buildExportRows();
    downloadXlsx(
      `${baseName}.xlsx`,
      exportRows,
      {
        sheetName: t(title),
        columnTypes: exportCols.map((col) => (col.numeric ? 'number' : 'text')),
        negativeFormat: sumNegativeFormat,
      },
    );
  };

  const printCompanies = filterCompany
    ? null
    : (multiCompany
      ? (actualCompanyIds.length > 0 ? actualCompanyIds : allowedIds).map((cId) => documentCompany(db, { company_id: cId })).filter(Boolean)
      : null);
  const printCompany = isPrinting
    ? documentCompany(db, { company_id: filterCompany ?? actualCompanyIds[0] ?? currentCompany(db) })
    : null;

  const controls = (
    <>
      <div className="control-panel"><h1 className="cp-title">{t(title)}</h1>
        {!matchingGroup && activeAccountIds.length > 0 && <span className="facet">{t(activeAccountIds.length > 1 ? 'Accounts' : 'Account')}: {activeAccountIds.map((id) => read(db, 'account.account', id)?.display_name ?? read(db, 'account.account', id)?.name).filter(Boolean).join(', ')} <a href="#/accounting/journal-items" aria-label={t('Remove')}>×</a></span>}
        {!matchingGroup && journalFilter && <span className="facet">{t('Journal')}: {read(db, 'account.journal', journalFilter)?.name} <a href="#/accounting/journal-items" aria-label={t('Remove')}>×</a></span>}
        {!matchingGroup && <>
        <label>{t('From')} <input aria-label={t('From')} type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>{t('To')} <input aria-label={t('To')} type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label>{t('Search')} <input aria-label={t('Search')} placeholder={t('Journal Item')} value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        </>}
        <label>{t('Group By')} <select aria-label={t('Group By')} value={group} onChange={(e) => setGroup(e.target.value)}>
          <option value="">{t('None')}</option>{GROUP_OPTIONS.map((opt) => <option key={opt.key} value={opt.key}>{t(opt.label)}</option>)}
        </select></label>
        <span className="spacer" />
        <button type="button" className="btn sm" onClick={() => setIsPrinting(true)}>{t('Print')}</button>
        <button type="button" className="btn sm" onClick={exportCsv}>{t('Export CSV')}</button>
        <button type="button" className="btn sm" onClick={exportXlsx}>{t('Export XLSX')}</button>
      </div>
      {!matchingGroup && <div className="control-panel" role="group" aria-label={t('Filters')}>
        {ITEM_FILTER_GROUPS.map((grp, gi) => <Fragment key={gi}>
          {gi > 0 && <span className="filter-sep" aria-hidden="true">|</span>}
          {grp.map((f) => <button key={f.id} type="button" className={`btn sm${activeFilters.includes(f.id) ? ' active' : ''}`} aria-pressed={activeFilters.includes(f.id)} onClick={() => toggleFilter(f.id)}>{t(f.label)}</button>)}
        </Fragment>)}
      </div>}
      <div className="control-panel">
        <span>{t('{n} selected', { n: selected.length })}</span>
        {mode !== 'draft' && <button type="button" className="btn" disabled={!selected.length || busy} onClick={handleMarkReviewed}>{t('Mark as reviewed')}</button>}
        <button type="button" className="btn" disabled={!selected.length || busy || !canPostSelected} title={selected.length && !canPostSelected ? t('Select only draft journal items') : undefined} onClick={handlePost}>{t('Post')}</button>
        {['Reconcile', 'Reconcile with write-off', 'Unreconcile', 'Write Off', 'Create Asset', 'Move to Account', 'Change Period'].map((btn) => {
          const wizardDisabled = btn === 'Move to Account'
            ? !canMoveAccountSelected
            : btn === 'Change Period'
              ? !canChangePeriodSelected
              : selectedHasDraft;
          const disabled = !selected.length || busy || wizardDisabled || (btn === 'Create Asset' && selectedHasIneligibleAsset);
          const btnTitle = btn === 'Create Asset' && selected.length && selectedHasIneligibleAsset
            ? t('Select only posted debit journal items without an existing asset')
            : btn === 'Move to Account' && selected.length && !canMoveAccountSelected
              ? t('Select unreconciled posted journal items from a single company')
              : btn === 'Change Period' && selected.length && !canChangePeriodSelected
                ? t('Select posted income or expense journal items from a single company')
                : undefined;
          return <button type="button" className="btn" key={btn} disabled={disabled} title={btnTitle} onClick={() => openAction(btn)}>{t(btn)}</button>;
        })}
      </div>
      {action && <form onSubmit={run} className="control-panel" aria-label={t(action)}>
        <h2>{t(action)}</h2>
        {action === 'Unreconcile' && <p>{t('This removes the matching: payments stay posted with their credit available again, and GL entries (including write-offs created by Reconcile with write-off) stay posted with their open balance restored. Standalone Write Off entries and direct bank matches are reversed on the selected date.')}</p>}
        {action !== 'Create Asset' && <label>{t('Date')} <input required type="date" value={date} onChange={(e) => {
          const nextDate = e.target.value;
          setDate(nextDate);
          if (action === 'Change Period' && !accountEdited) {
            const nextDefault = automaticEntryDefaults(db, selectedRows, 'Change Period', { date: nextDate }).accountId;
            setAccountId(nextDefault ? String(nextDefault) : '');
          }
        }} /></label>}
        {action === 'Change Period' && <label>{t('Percentage')} <input required type="number" step="any" min="0.01" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} /></label>}
        {(action === 'Reconcile' || action === 'Write Off') && <label>{t('Amount in Invoice Currency')} <input required={action === 'Write Off'} type="number" step="any" min="0" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={t('Available balance')} /></label>}
        {['Move to Account', 'Change Period'].includes(action) && <>
          <label>{t(action === 'Move to Account' ? 'Destination Account' : 'Accrual Account')} <select required value={accountId} onChange={(e) => { setAccountId(e.target.value); setAccountEdited(true); }}><option value="">{t('Select an account')}</option>{(db.records['account.account'] ?? []).filter((a) => a.active !== false && !a.deprecated && accountInCompany(a, wizardCompanyId) && (action === 'Move to Account' || isValidAccrualAccount(a))).map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} ${a.name}` : a.name}</option>)}</select></label>
          <label>{t('Journal')} <select required value={journalId} onChange={(e) => setJournalId(e.target.value)}><option value="">{t('Select a journal')}</option>{(db.records['account.journal'] ?? []).filter((j) => isValidCompanyJournal(j, wizardCompanyId, 'general')).map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}</select></label>
        </>}
        {(action === 'Write Off' || action === 'Reconcile with write-off') && <>
          <label>{t('Journal')} <select required value={journalId} onChange={(e) => setJournalId(e.target.value)}><option value="">{t('Select a journal')}</option>{(db.records['account.journal'] ?? []).filter((j) => action === 'Write Off' ? isLiquidityJournal(j) : (j.active !== false && ['general', 'bank', 'cash', 'credit'].includes(j.type))).map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}</select></label>
          <label>{t('Write-off Account')} <select required value={accountId} onChange={(e) => setAccountId(e.target.value)}><option value="">{t('Select an account')}</option>{(db.records['account.account'] ?? []).filter((a) => a.active !== false && !a.deprecated && !['asset_receivable', 'liability_payable', 'off_balance'].includes(a.account_type)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
          <label>{t('Write-off Label')} <input required value={label} onChange={(e) => setLabel(e.target.value)} /></label>
        </>}
        <button className="btn primary" disabled={busy}>{t('Confirm')}</button><button type="button" className="btn" disabled={busy} onClick={() => setAction('')}>{t('Cancel')}</button>
        {error && <p role="alert">{t(error)}</p>}
      </form>}
      {directDrill && directDrill.exact === false && (
        <p className="control-panel muted" role="status">{t('This drill does not cover the whole amount')}</p>
      )}
      {!action && error && <p role="alert" className="control-panel">{t(error)}</p>}
    </>
  );

  return (
    <ReportPrintView
      active={isPrinting}
      company={printCompany}
      companies={printCompanies}
      title={t(title)}
      subtitle={!matchingGroup && (from || to) ? `${from || '...'} → ${to || '...'}` : ''}
      controls={controls}
      onBack={() => setIsPrinting(false)}
    >
      {matchingGroup && !isPrinting && <button type="button" className="btn sm" onClick={() => { setMatchingGroup(null); setSelected([]); }}>{t('Clear matching')}</button>}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '1rem' }}>
      {!isPrinting && !matchingGroup && <aside aria-label={t('Account Roots')} style={{ flex: '0 0 auto' }}>
        <strong>{t('Account Roots')}</strong>
        <div><button type="button" className="btn sm" aria-pressed={!accountRoot} onClick={() => { setAccountRoot(null); setSelected([]); }}>{t('All')}</button></div>
        {[...rootCounts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([root, count]) => <div key={root}><button type="button" className="btn sm" aria-pressed={accountRoot === root} onClick={() => { setAccountRoot(root); setSelected([]); }}>{root} ({count})</button></div>)}
      </aside>}
      <div className="list-wrap" style={{ flex: '1 1 auto', minWidth: 0 }}><table className="list report" ref={tableRef}><thead><tr><th className={isPrinting ? 'no-print' : undefined}><input type="checkbox" aria-label={t('Select all')} disabled={busy || !selectableRows.length} checked={allSelected} onChange={(e) => setSelected([...selected.filter((item) => !visibleKeys.has(keyOf(item))), ...(e.target.checked ? selectableRows.map((line) => ({ move_id: line.move_id, line_identity: line.line_identity })) : [])])} />{t('Select')}</th>{visibleCols.map((col) => <th key={col.key} className={col.numeric ? 'num' : undefined}>{t(col.label)}</th>)}<th className="o2m-cols-th no-print"><OptionalColsMenu items={optionalCols.map((c) => ({ key: c.key, label: c.label, defaultVisible: c.optional !== 'hide' }))} optionalState={optionalState} onToggle={toggleCol} /></th></tr></thead>
        <tbody>{[...groups.entries()].map(([key, lines]) => <Fragment key={String(key ?? 'none')}>
          {group && <tr className="group-row"><th className={isPrinting ? 'no-print' : undefined} /><th colSpan={visibleCols.length}>{groupTitle(key, lines)} <span className="count">({lines.length})</span></th><th className="no-print" /></tr>}
          {lines.map((line, lineIdx) => <tr key={`${keyOf(line)}:${lineIdx}`} className={line.move_state === 'draft' ? 'info' : undefined}>
            <td className={isPrinting ? 'no-print' : undefined}><input type="checkbox" aria-label={t('Select journal item {entry}: {account} — {label}', { entry: line.move_name, account: line.account, label: line.name })} disabled={busy || (action === 'Create Asset' && !line.can_create_asset)} checked={selected.some((item) => keyOf(item) === keyOf(line))} onChange={(e) => setSelected(e.target.checked ? [...selected, { move_id: line.move_id, line_identity: line.line_identity }] : selected.filter((item) => keyOf(item) !== keyOf(line)))} /></td>
            {visibleCols.map((col) => <td key={col.key} className={cellClassName(col, line, todayDate)}>{renderCell(line, col)}</td>)}
            <td className="o2m-cols-td no-print" />
          </tr>)}
        </Fragment>)}</tbody>
        {rows.length > 0 && <tfoot><tr>
          <td className={isPrinting ? 'no-print' : undefined} />
          {visibleCols.map((col) => {
            const sumValue = col.key === 'debit' ? totalDebit : col.key === 'credit' ? totalCredit : col.key === 'balance' ? totalBalance : col.key === 'amount_residual' ? totalResidual : col.key === 'drill_amount' ? totalDrill : null;
            const tip = col.numeric && unratedLines ? t('Excludes {n} documents in a currency with no exchange rate', { n: unratedLines }) : (col.sum ? t(col.sum) : undefined);
            return <td key={col.key} className={col.numeric ? 'num' : undefined} title={tip} aria-label={col.sum ? t(col.sum) : undefined}>
              {sumValue != null ? money(sumValue, null, sumCurrency, { negativeFormat: sumNegativeFormat }) : ''}
              {col.key === 'debit' && <RateNote count={unratedLines} />}
            </td>;
          })}
          <td className="o2m-cols-td no-print" />
        </tr></tfoot>}
      </table></div>
      </div>
    </ReportPrintView>
  );
}
