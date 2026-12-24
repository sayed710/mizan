import { ANNUAL_MONTH_OPTIONS } from './inventory-schedule.js';
import { accountCode, accountCompanyIds, accountInCompany, codeForUniqueness } from './account-company.js';
import { CHART_TEMPLATE_OPTIONS, chartTemplateInvariantError, hasPostedEntries, installChartTemplate, installCompanyChartTemplate, isValidChartTemplate, templateCurrency } from './chart-template.js';
import { create, read, updateSettings, write } from '../orm.js';
import { fiscalPositionFor, lineTaxOf, productTax, taxAmount, taxGroups, taxSnapshot } from './taxes.js';
import { DEFERRED_COMPUTATION_OPTIONS, DEFERRED_EXPENSE_GENERATION_OPTIONS, DEFERRED_PERIODICITY_OPTIONS, DEFERRED_REVENUE_GENERATION_OPTIONS, mapLegacyDeferredGenerationMethod, normalizeDeferredComputationMethod, postCompanyDeferrals } from './deferred.js';
import { SHIPPING_POLICIES, STOCK_CONFIRMATION_TYPES, companyRoundingMethod, today, validDate } from './common.js';
import { companyCurrencyRecord, documentCurrency } from '../money.js';
import { ensureReturnTypes } from './taxreturn.js';
import { ensureStatementReports } from './statementReports.js';
import { defaultPayrollRules } from './payroll.js';
import { STOCK_CHART_ROLES } from './stock-accounts.js';
import { ensureFollowUpLevels, moveDate, returnCompanies, returnTaxLock } from './finance.js';
import { TAX_RETURN_TEMPLATE_OPTIONS } from './taxTemplates.js';
import { LOCK_DATE_FIELDS } from './auditRules.js';
import { productProperty } from './productconfig-helpers.js';
import { inventoryCompletionError } from './inventory-closing.js';
import { refreshDraftEntryTaxes, taxUnitCompatibilityError } from './accounting.js';
import { CASH_DIFF_EXPENSE_TYPES, CASH_DIFF_INCOME_TYPES, createCompanyFreeCodeAccount, fiscalYearStart, invoiceTaxDisplayGroups, isValidAccrualAccount, journalBooksCompanySuspense, nextPrefixedAccountCode, suspenseAccountNeedsRepair, usableSuspenseAccount } from './ledger.js';
import { deliveredInterimAccountIds } from './angloSaxonAccounts.js';
import { hasCashBasisTaxes } from './cash-basis-setting.js';
import { effectiveInvoicePdfReportId, INVOICE_PDF_REPORTS } from './invoiceReports.js';
import { INVOICE_QR_OPTIONS } from './qr.js';
import { scrapLocationId } from './stock-location.js';
import { countryReferenceError } from './country.js';

// Integration: initialize with ensureMainCompany(seed()) so existing partner/currency IDs stay stable.
// After Confirm returns its new database, call interCompanyRules(next, saleId).
// Apply companyFilter to list data and many2one candidates before rendering.
// A switcher needs active res.company records, a current ID and checked allowed IDs; persist setCompanies' result.
// The legacy ORM lacks database-aware defaults/create hooks: use createForCompany and createCompany until extended.
// Keep its process-global setActiveCompany(null) when using allowed-company filtering.

const scoped = new Set(['account.budget', 'account.fiscal.category', 'account.report', 'account.report.filter', 'account.report.horizontal.group', 'account.return.check.template', 'account.partial.reconcile', 'sale.order', 'purchase.order', 'account.move', 'account.payment', 'account.payment.method.line', 'account.journal', 'account.online.link', 'account.online.account', 'account.asset', 'payment.transaction', 'stock.picking', 'stock.quant', 'stock.warehouse.orderpoint', 'hr.employee', 'project.project', 'crm.lead', 'helpdesk.ticket', 'product', 'product.supplierinfo', 'purchase.requisition']);
// Mirrors the ORM's shared master data (importing SHARED_MODELS here would be circular: orm.js loads this registry).
const sharedScoped = new Set(['product', 'account.journal']);
const companyField = { type: 'many2one', relation: 'res.company', label: 'Company' };
const record = (db, model, id) => (db.records[model] ?? []).find((r) => r.id === id);
import { COMPANY_CONFIG, CONFIG_MODELS, OPTIONAL_COMPANY_MODELS, sharedCompanyValue as shared, visibleTo } from '../company-visibility.js';
export { visibleTo };

/** Whether `journal` is a valid company journal of `type` (optionally requiring active). */
export const isValidCompanyJournal = (journal, companyId, type = 'general', { requireActive = true } = {}) => Boolean(
  journal
  && (!requireActive || journal.active !== false)
  && journal.type === type
  && (shared(journal.company_id) || journal.company_id === companyId),
);

export { accountCompanyIds, accountInCompany };

/** Whether `account` is a valid account for `companyId` (optionally requiring active). */
export const isValidCompanyAccount = (account, companyId, { requireActive = true } = {}) => Boolean(
  account
  && (!requireActive || account.active !== false)
  && accountInCompany(account, companyId),
);

/** Current company ID, defaulting to the main company before initialization. */
export const currentCompany = (db) => db.settings?.current_company_id ?? 1;

/** Resolve the company for a document or a single-company batch without consulting the active UI company. */
export function documentCompany(db, document) {
  if (!document) return null;
  let companyIds;
  if (document.company_id != null) {
    companyIds = new Set([document.company_id]);
  } else if (Array.isArray(document.lines)) {
    companyIds = new Set(document.lines.map((line) => {
      const move = line.move_id ? read(db, 'account.move', line.move_id) : null;
      const payment = line.payment_id ? read(db, 'account.payment', line.payment_id) : null;
      return move?.company_id ?? payment?.company_id ?? 1;
    }));
  } else {
    companyIds = new Set([1]);
  }
  if (companyIds.size !== 1) return null;
  const company = read(db, 'res.company', [...companyIds][0]);
  if (!company) return null;
  const currency = company.currency_id ? read(db, 'res.currency', company.currency_id) : null;
  return { ...company, currency: currency?.name ?? null };
}

/** Postal address lines for a company or contact, in print order; blank parts are omitted. */
export function addressLines(record, taxIdLabel = 'Tax ID') {
  if (!record) return [];
  return [
    record.street,
    [record.zip, record.city].filter(Boolean).join(' '),
    record.country,
    record.vat ? `${taxIdLabel}: ${record.vat}` : '',
  ].filter(Boolean);
}

/**
 * Per-tax base and amount for a document's lines, from their stored tax snapshots.
 * Shared by the printed document and the emailed copy so both show the same detail.
 */
export function documentTaxBreakdown(db, record, lines = []) {
  const currency = documentCurrency(db, record);
  const roundingMethod = companyRoundingMethod(db, record?.company_id);
  const side = ['out_refund', 'in_refund'].includes(record?.move_type) ? 'refund' : 'invoice';
  if (db && ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'].includes(record?.move_type)) {
    return invoiceTaxDisplayGroups(db, record, lines, { roundingMethod })
      .rows.map(({ invoice_label, tax_name, document_base, document_amount }) => ({
        label: invoice_label || tax_name,
        base: document_base,
        amount: document_amount,
      }));
  }
  return taxGroups(lines, () => null, 1, currency, currency, { roundingMethod, side })
    .map(({ invoice_label, tax_name, base, amount }) => ({ label: invoice_label || tax_name, base, amount }));
}

/** Select active companies without changing the caller's database or selection. */
export function setCompanies(db, { current, allowed }) {
  if (!Array.isArray(allowed) || !allowed.length || !allowed.includes(current)) throw new Error('Select at least one company including the current company');
  const ids = [...new Set(allowed)];
  if (ids.some((id) => !Number.isInteger(id) || !record(db, 'res.company', id) || record(db, 'res.company', id).active === false)) throw new Error('Select existing active companies');
  return updateSettings(db, { current_company_id: current, allowed_company_ids: ids });
}

// Configuration/visibility sets and visibleTo are shared via ../company-visibility.js.

export const NESTED_COMPANY_FIELDS = {
  'account.journal': ['secure_chain_heads'],
  'res.partner': ['followup_lines', 'purchase_currency_lines'],
  'consolidation.chart': ['company_ids'],
  'consolidation.period': ['rate_ids'],
};

// In these arrays a row without a company is company 1's, the rule their models read them with, so the access check
// and the hidden-row merge treat it as company 1's too.
const COMPANY_ONE_ROWS = { 'res.partner': new Set(['followup_lines', 'purchase_currency_lines']) };
const nestedCompany = (model, field, line) => line?.company_id ?? (line && COMPANY_ONE_ROWS[model]?.has(field) ? 1 : null);

/**
 * Scopes nested per-company arrays within a record:
 * - When reading (write=false): filters nested arrays to only entries belonging to allowed companies.
 * - When writing (write=true): rejects writes that include entries for foreign companies, and preserves hidden entries from `prior`.
 */
export function scopeNestedCompanyArrays(model, rec, companies, { prior = null, submitted = null, write = false } = {}) {
  const fields = NESTED_COMPANY_FIELDS[model];
  if (!companies || !fields || !rec) return rec;

  if (write) {
    const checkSource = submitted ?? rec;
    for (const field of fields) {
      if (submitted && !(field in submitted)) continue;
      const lines = checkSource[field];
      if (Array.isArray(lines)) {
        for (const line of lines) {
          const company = nestedCompany(model, field, line);
          if (company != null && !companies.has(company)) {
            throw new Error(`No access to this company's ${model} records`);
          }
        }
      }
    }

    if (prior) {
      for (const field of fields) {
        if (Array.isArray(prior[field])) {
          const hidden = prior[field].filter((line) => nestedCompany(model, field, line) != null && !companies.has(nestedCompany(model, field, line)));
          if (hidden.length) {
            const userLines = Array.isArray(rec[field])
              ? rec[field].filter((line) => companies.has(nestedCompany(model, field, line)))
              : (prior[field] ?? []).filter((line) => companies.has(nestedCompany(model, field, line)));
            rec[field] = [...hidden, ...userLines];
          }
        }
      }
    }
    return rec;
  }

  let modified = false;
  const out = { ...rec };
  for (const field of fields) {
    if (Array.isArray(rec[field])) {
      out[field] = rec[field].filter((line) => companies.has(nestedCompany(model, field, line)));
      modified = true;
    }
  }
  return modified ? out : rec;
}

/**
 * Scopes an audit entry's changes dictionary: filters nested per-company arrays in old and new values.
 */
export function scopeAuditChanges(model, changes, companies) {
  if (!companies || !NESTED_COMPANY_FIELDS[model] || !changes) return changes;
  const oldVals = {};
  const newVals = {};
  for (const [k, v] of Object.entries(changes)) {
    if (Array.isArray(v) && v.length === 2) {
      oldVals[k] = v[0];
      newVals[k] = v[1];
    }
  }
  const scopedOld = scopeNestedCompanyArrays(model, oldVals, companies);
  const scopedNew = scopeNestedCompanyArrays(model, newVals, companies);
  const out = {};
  for (const [k, v] of Object.entries(changes)) {
    if (Array.isArray(v) && v.length === 2) {
      out[k] = [
        scopedOld[k] === undefined ? null : scopedOld[k],
        scopedNew[k] === undefined ? null : scopedNew[k],
      ];
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** A records view that filters each model to the user's companies only when that model is first read. */
export function lazyRestrictedRecords(db, companies) {
  const cache = new Map();
  const view = (model) => {
    if (!cache.has(model)) {
      const list = db.records[model];
      cache.set(model, list && list.filter((r) => visibleTo(companies, model, r, db)).map((r) => scopeNestedCompanyArrays(model, r, companies)));
    }
    return cache.get(model);
  };
  return new Proxy(db.records, {
    get: (target, model) => (typeof model === 'string' && Object.hasOwn(target, model) ? view(model) : target[model]),
    getOwnPropertyDescriptor: (target, model) => {
      const desc = Reflect.getOwnPropertyDescriptor(target, model);
      return desc && typeof model === 'string' ? { configurable: true, enumerable: desc.enumerable, writable: false, value: view(model) } : desc;
    },
  });
}

/** The records of `db` a user limited to `companies` may see (everything for null), and the `model:id` keys left out. */
export function restrictRecords(db, companies) {
  if (!companies) return { records: db.records, hidden: new Set() };
  const records = {};
  const hidden = new Set();
  for (const [model, list] of Object.entries(db.records)) {
    const filtered = list
      .filter((r) => visibleTo(companies, model, r, db))
      .map((r) => scopeNestedCompanyArrays(model, r, companies));
    records[model] = filtered;
    if (records[model].length < list.length) list.filter((r) => !visibleTo(companies, model, r, db)).forEach((r) => hidden.add(`${model}:${r.id}`));
  }
  return { records, hidden };
}

/** Keep shared records and records belonging to an allowed company. */
export function companyFilter(db, records, model = null) {
  const allowed = db.settings?.allowed_company_ids ?? [currentCompany(db)];
  if (model === 'account.account') {
    return records.filter((r) => allowed.some((cid) => accountInCompany(r, cid)));
  }
  if (CONFIG_MODELS.has(model)) return COMPANY_CONFIG.has(model) ? records.filter((r) => shared(r.company_id) || allowed.includes(r.company_id)) : records;
  return records.filter((r) => shared(r.company_id) || allowed.includes(r.company_id));
}

const RECIPIENT_BANK_FIELDS = {
  partner_bank_id: { type: 'many2one', relation: 'res.partner.bank', label: 'Recipient Bank Account' },
};

export function recipientBankCompanyError(db, record, company = record?.company_id ?? 1) {
  if (!record?.partner_bank_id) return null;
  return checkCompany(db, RECIPIENT_BANK_FIELDS, record, company);
}

function checkCompany(db, fields, r, company) {
  if (shared(company)) return null;
  for (const [key, field] of Object.entries(fields)) {
    if (field.type === 'one2many') {
      for (const line of r[key] ?? []) {
        const error = checkCompany(db, field.fields ?? {}, line, company);
        if (error) return error;
      }
    }
    if (field.type !== 'many2one' || !['res.partner', 'product', 'account.journal', 'res.partner.bank'].includes(field.relation)) continue;
    const linked = record(db, field.relation, r[key]);
    if (linked && !shared(linked.company_id) && linked.company_id !== company) return `${field.label}: select a record shared with or belonging to this company`;
  }
  return null;
}

/**
 * A record without a company shared by every company (OPTIONAL_COMPANY_MODELS: a vendor price line) may link only
 * vendors and products without a company, as Odoo's _check_company_domain gives company_id = False for a record without
 * one (odoo/orm/models.py). Checked on create and when a link or the company changes, so older lines stay editable.
 */
function sharedLinkError(db, fields, before, r) {
  for (const [key, field] of Object.entries(fields)) {
    if (field.type !== 'many2one' || !['res.partner', 'product'].includes(field.relation) || !r[key]) continue;
    if (before && before[key] === r[key] && shared(before.company_id)) continue;
    if (!shared(record(db, field.relation, r[key])?.company_id)) return `${field.label}: select a record shared by every company, or set a company on this line`;
  }
  return null;
}

/** A product cannot move to a company while a quotation template of another one, or a shared one, holds it. */
function templateProductMoveError(db, before, r) {
  if (!before || shared(r.company_id) || before.company_id === r.company_id) return null;
  const held = (db.records['sale.order.template'] ?? []).some((template) => template.company_id !== r.company_id
    && [...(template.line_ids ?? []), ...(template.option_ids ?? [])].some((line) => line.product_id === r.id));
  return held ? 'This product is on a quotation template that is shared or belongs to another company' : null;
}

/** Add company fields and consistency checks while preserving model behavior. */
export function withCompany(models) {
  return Object.fromEntries(Object.entries(models).map(([name, model]) => {
    if (!scoped.has(name)) return [name, model];
    const link = name === 'sale.order' ? { auto_purchase_id: { type: 'many2one', relation: 'purchase.order', label: 'Inter-Company Purchase', readonly: true } }
      : name === 'purchase.order' ? { auto_sale_id: { type: 'many2one', relation: 'sale.order', label: 'Inter-Company Sale', readonly: true } } : {};
    return [name, {
      ...model,
      fields: { ...model.fields, ...link, company_id: { ...companyField, ...model.fields.company_id, ...(sharedScoped.has(name) ? {} : { default: currentCompany }) } },
      defaults: sharedScoped.has(name) ? model.defaults : (id, db) => ({ ...model.defaults?.(id, db), company_id: db ? currentCompany(db) : 1 }),
      guard: (db, before, r, ctx, vals) => model.guard?.(db, before, r, ctx, vals) ?? checkCompany(db, model.fields, r, r.company_id)
        ?? (OPTIONAL_COMPANY_MODELS.has(name) && shared(r.company_id) ? sharedLinkError(db, model.fields, before, r) : null)
        ?? (name === 'product' ? templateProductMoveError(db, before, r) : null),
    }];
  }));
}

// Accounting settings shown in General Settings are company controls and can only be changed by administrators over sync.
const CONTROL_FIELDS = [
  'lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'hard_lock_date',
  'group_analytic_accounting', 'audit_trail', 'payments_without_entry', 'three_way_matching', 'autopost_bills', 'invoice_qr', 'quick_edit_mode', 'vat', 'tax_agency_name', 'tan', 'tax_agent_name', 'taan', 'company_iban', 'tax_periodicity', 'tax_start_date', 'account_return_reminder_day', 'account_tax_return_journal_id', 'tax_return_template',
  'fiscalyear_last_day', 'fiscalyear_last_month',
  'po_lock', 'po_double_validation', 'po_double_validation_amount',
  'currency_id', 'currency_provider', 'currency_interval_unit', 'currency_next_execution_date',
  'account_sale_tax_id', 'account_purchase_tax_id', 'account_price_include', 'tax_calculation_rounding_method', 'tax_exigibility', 'tax_cash_basis_journal_id', 'domestic_fiscal_position_id', 'account_purchase_receipt_fiscal_position_id',
  'default_sale_journal_id', 'default_purchase_journal_id', 'default_general_journal_id', 'automatic_entry_default_journal_id',
  'currency_exchange_journal_id', 'intercompany_journal_id', 'intercompany_rule',
  'account_revaluation_journal_id',
  'account_revaluation_expense_provision_account_id',
  'account_revaluation_income_provision_account_id',
  'deferred_revenue_journal_id', 'deferred_expense_journal_id',
  'deferred_revenue_account_id', 'deferred_expense_account_id',
  'expense_accrual_account_id', 'revenue_accrual_account_id', 'account_bills_to_receive_id', 'account_billed_not_received_id',
  'generate_deferred_revenue_entries_method', 'generate_deferred_expense_entries_method',
  'deferred_revenue_amount_computation_method', 'deferred_expense_amount_computation_method',
  'deferred_revenue_periodicity', 'deferred_expense_periodicity',
  'deferred_generation_method', 'deferred_amount_computation_method',
  'account_default_receivable_id', 'account_default_payable_id',
  'outstanding_receipts_account_id', 'outstanding_payments_account_id',
  'account_journal_suspense_account_id', 'transfer_account_id',
  'bank_account_code_prefix', 'cash_account_code_prefix', 'transfer_account_code_prefix',
  'batch_payment_sequence_prefix',
  'income_currency_exchange_account_id', 'expense_currency_exchange_account_id',
  'income_early_payment_discount_account_id', 'expense_early_payment_discount_account_id',
  'account_discount_income_allocation_id', 'account_discount_expense_allocation_id',
  'default_cash_difference_income_account_id', 'default_cash_difference_expense_account_id',
  'withholding_tax_base_account_id',
  'current_year_earnings_account_id', 'opening_equity_account_id',
  'down_payment_account_id', 'gain_account_id', 'loss_account_id',
  'rental_deposit_account_id', 'rental_withheld_deposit_account_id',
  ...Object.keys(STOCK_CHART_ROLES),
  'inventory_valuation', 'inventory_period', 'account_stock_journal_id', 'lc_journal_id', 'horizon_days', 'days_to_purchase', 'annual_inventory_month', 'annual_inventory_day', 'stock_move_email_validation', 'stock_text_confirmation', 'stock_confirmation_type', 'stock_sms_confirmation_template_id', 'picking_policy', 'anglo_saxon_accounting', 'use_security_lead', 'security_lead',
  'default_payroll_structure_id',
  'account_storno', 'account_check_printing_layout',
  'account_use_credit_limit', 'account_default_credit_limit',
  'use_invoice_terms', 'invoice_terms', 'incoterm_id',
  'chart_template',
  'invoice_send_by_email', 'invoice_send_attach_pdf', 'invoice_pdf_report_id', 'invoice_mail_template_id',
  'display_invoice_amount_total_words', 'display_invoice_tax_company_currency', 'sign_invoice',
  'extract_in_invoice_digitalization_mode',
  'account_reports_negative_format',
  'portal_confirmation_sign', 'portal_confirmation_pay', 'prepayment_percent', 'quotation_validity_days',
];

export { effectiveInvoicePdfReportId, INVOICE_PDF_REPORTS };

export const INVENTORY_VALUATION_OPTIONS = [['periodic', 'Periodic (at closing)'], ['real_time', 'Perpetual (at invoicing)']];
export const INVENTORY_PERIOD_OPTIONS = [['manual', 'Manual'], ['daily', 'Daily'], ['monthly', 'Monthly']];
export const PO_LOCK_OPTIONS = [['edit', 'Allow to edit purchase orders'], ['lock', 'Confirmed purchase orders are not editable']];
export const PO_DOUBLE_VALIDATION_OPTIONS = [['one_step', 'Confirm purchase orders in one step'], ['two_step', 'Get 2 levels of approvals to confirm a purchase order']];

export const BILL_DIGITIZATION_MODES = [
  ['no_send', 'Do not digitize'],
  ['manual_send', 'Digitize on demand only'],
  ['auto_send', 'Digitize automatically'],
];

/**
 * A tax-lock change the return workflow makes for a non-admin: raising the lock to the submitted-return floor,
 * or lowering it to that floor from the period end of a return that has been reset.
 */
function returnLockChange(db, companyId, from, to) {
  const floor = returnTaxLock(db, companyId) || null;
  if (to !== floor) return false;
  if (!from || (to && to > from)) return true;
  return (db.records['account.return'] ?? []).some((ret) => ret.date_to === from && !['submitted', 'paid'].includes(ret.state) && returnCompanies(db, ret).includes(companyId));
}

/** Validate Odoo 20 draft and unreconciled statement line lock preconditions. */
function hardLockValidationError(db, companyId, hardLockDate, fiscalLockDate) {
  const hasDraftEntries = hardLockDate && (db.records?.['account.move'] ?? []).some((m) => m.active !== false
    && m.state === 'draft'
    && (m.company_id ?? 1) === companyId
    && moveDate(m) <= hardLockDate);
  if (hasDraftEntries) {
    return 'There are still draft entries in the period you want to hard lock. You should either post or delete them.';
  }
  const hasUnreconciledBank = (db.records?.['account.bank.statement.line'] ?? []).some((l) => {
    if (l.active === false || l.state === 'reconciled' || l.is_reconciled === true) return false;
    if ((l.company_id ?? 1) !== companyId) return false;
    if (!fiscalLockDate || !l.date || l.date > fiscalLockDate) return false;
    const moveId = l.bank_move_id || l.move_id;
    if (!moveId) return l.state === 'to_check';
    const move = read(db, 'account.move', moveId);
    return move?.state === 'draft' || move?.state === 'posted';
  });
  if (hasUnreconciledBank) {
    return 'There are still unreconciled bank transactions in the period you want to lock. You should either reconcile or delete them.';
  }
  return null;
}

/** Canonical account reference check for res.company fields (active, company scope, type, reconcilability). */
function companyAccountError(db, accountId, companyId, message, { type = null, types = null, reconcile = false, allowShared = true, checkActive = true } = {}) {
  const account = record(db, 'account.account', accountId);
  const companyOk = account && accountInCompany(account, companyId, { allowShared });
  const typeOk = account && (!type || account.account_type === type) && (!types || types.includes(account.account_type));
  const activeOk = account && (!checkActive || account.active !== false);
  const reconcileOk = account && (!reconcile || Boolean(account.reconcile));
  return !account || !activeOk || !companyOk || !typeOk || !reconcileOk ? message : null;
}

/**
 * Whether a non-admin write fills or repairs the company's bank suspense account with a valid company-owned,
 * reconcilable asset_current account: an empty field is filled, and a stored account that became unusable for bank
 * booking (missing, archived, another company's, or the default account of an active journal that books through the
 * company suspense account) is replaced the way ensureBankSuspense replaces it. Replacing an account that is still
 * usable stays admin-only, and the replacement must stay usable for the journals that book through the company
 * suspense account.
 */
function canFillSuspenseAccount(db, before, r) {
  if (!before || !r.account_journal_suspense_account_id) return false;
  const previousId = before.account_journal_suspense_account_id;
  if (!shared(previousId) && !suspenseAccountNeedsRepair(db, r.id, previousId)) return false;
  if (companyAccountError(db, r.account_journal_suspense_account_id, r.id, 'Invalid suspense account', {
    type: 'asset_current',
    reconcile: true,
    allowShared: false,
  })) return false;
  // The replacement must stay usable for every journal that books through the company's suspense account.
  return (db.records['account.journal'] ?? [])
    .filter((journal) => journalBooksCompanySuspense(r.id, journal))
    .every((journal) => usableSuspenseAccount(db, r.id, r.account_journal_suspense_account_id, journal));
}

/**
 * A company address must point at an existing country and state, and the state must belong to the country (the
 * res.country / res.country.state foreign keys Odoo stores through the company partner, and the state field's
 * country domain).
 */
function companyAddressError(db, r) {
  const countryError = countryReferenceError(db, r);
  if (countryError) return countryError;
  if (r.state_id == null) return null;
  const state = Number.isInteger(r.state_id) ? record(db, 'res.country.state', r.state_id) : null;
  if (!state) return 'Selected state does not exist';
  if (r.country_id != null && state.country_id !== r.country_id) return 'Select a state belonging to the selected country';
  return null;
}

/**
 * Keep the company address consistent when one side changes, like Odoo: picking a state sets its country
 * (res.company._onchange_state), and changing the country clears a state of another country (the company address
 * lives on its partner, whose _onchange_country_id does this).
 */
function companyAddressOnchange(r, key, db) {
  if (!db) return {};
  if (key === 'state_id') {
    const state = r.state_id ? record(db, 'res.country.state', r.state_id) : null;
    return state?.country_id && state.country_id !== r.country_id ? { country_id: state.country_id } : {};
  }
  if (key === 'country_id' && r.state_id) {
    const state = record(db, 'res.country.state', r.state_id);
    return !r.country_id || !state || state.country_id !== r.country_id ? { state_id: null } : {};
  }
  return {};
}

function companyGuard(db, before, r, ctx) {
  const completionError = inventoryCompletionError(db, before, r);
  if (completionError) return completionError;
  if (r.account_check_printing_layout != null && r.account_check_printing_layout !== '' && !['none', 'top', 'middle', 'bottom'].includes(r.account_check_printing_layout)) return 'Select a valid check layout';
  if (r.account_reports_negative_format != null && r.account_reports_negative_format !== '' && !['minus', 'parentheses'].includes(r.account_reports_negative_format)) {
    return 'Select a valid negative number format';
  }
  if (r.inventory_valuation != null && r.inventory_valuation !== '' && !INVENTORY_VALUATION_OPTIONS.some(([key]) => key === r.inventory_valuation)) return 'Select a valid inventory valuation';
  if (before && (before.inventory_valuation ?? 'real_time') !== (r.inventory_valuation ?? 'real_time')) {
    const affected = (db.records.product ?? []).filter((product) => product.type === 'goods' && (!product.company_id || product.company_id === r.id) && !productProperty(db, product, 'property_valuation', r.id));
    if (affected.some((product) => (db.records['stock.valuation.layer'] ?? []).some((layer) => layer.product_id === product.id && (layer.company_id ?? 1) === r.id) || (db.records['stock.quant'] ?? []).some((quant) => quant.product_id === product.id && (quant.company_id ?? 1) === r.id && Number(quant.quantity)) || ((product.company_id ?? 1) === r.id && Number(product.qty_available)))) return 'Inventory valuation cannot change while affected stock or valuation history exists';
  }
  const isDays = (value) => value == null || value === '' || (Number.isInteger(value) && value >= 0);
  if (!isDays(r.horizon_days)) return 'Replenishment horizon days must be a nonnegative integer';
  if (!isDays(r.days_to_purchase)) return 'Days to purchase must be a nonnegative integer';
  if (!isDays(r.security_lead)) return 'Security lead time must be a nonnegative integer';
  if (r.annual_inventory_month != null && r.annual_inventory_month !== '' && !ANNUAL_MONTH_OPTIONS.some(([key]) => key === r.annual_inventory_month)) {
    return 'Select a valid annual inventory month';
  }
  if (r.annual_inventory_day != null && r.annual_inventory_day !== '' && (!Number.isInteger(r.annual_inventory_day) || r.annual_inventory_day < 0 || r.annual_inventory_day > 31)) {
    return 'Annual inventory day must be between 0 and 31';
  }
  if (r.inventory_period != null && r.inventory_period !== '' && !INVENTORY_PERIOD_OPTIONS.some(([key]) => key === r.inventory_period)) return 'Select a valid inventory period';
  if (r.po_lock != null && !PO_LOCK_OPTIONS.some(([key]) => key === r.po_lock)) return 'Select a valid purchase order modification setting';
  if (r.po_double_validation != null && !PO_DOUBLE_VALIDATION_OPTIONS.some(([key]) => key === r.po_double_validation)) return 'Select a valid level of approvals';
  if (r.po_double_validation_amount != null && r.po_double_validation_amount !== '' && !(Number(r.po_double_validation_amount) >= 0)) return 'The double validation amount must be zero or more';
  if (r.account_stock_journal_id && (before?.account_stock_journal_id ?? null) !== r.account_stock_journal_id) {
    const journal = record(db, 'account.journal', r.account_stock_journal_id);
    if (!isValidCompanyJournal(journal, r.id, 'general', { requireActive: true })) return 'Stock Journal must be an active general journal shared with or belonging to this company';
  }
  if (r.lc_journal_id && (before?.lc_journal_id ?? null) !== r.lc_journal_id) {
    const journal = record(db, 'account.journal', r.lc_journal_id);
    if (!isValidCompanyJournal(journal, r.id, 'general', { requireActive: true })) return 'Default Landed Cost Journal must be an active general journal belonging to this company';
  }
  for (const field of LOCK_DATE_FIELDS) {
    if (r[field] != null && r[field] !== '' && !validDate(r[field])) return `${companyModels['res.company'].fields[field].label} must be a valid date`;
  }
  if (r.tax_start_date != null && r.tax_start_date !== '' && !validDate(r.tax_start_date)) return 'Tax Period Start must be a valid date';
  if (r.account_return_reminder_day != null && r.account_return_reminder_day !== '') {
    const day = typeof r.account_return_reminder_day === 'boolean' ? NaN : Number(r.account_return_reminder_day);
    if (!Number.isInteger(day) || day < 1 || day > 28) {
      return 'Tax Return Reminder Day must be an integer between 1 and 28';
    }
  }
  for (const field of ['bank_account_code_prefix', 'cash_account_code_prefix', 'transfer_account_code_prefix']) {
    const val = r[field];
    if (val == null || val === '') continue;
    if (typeof val !== 'string' || !val.trim() || val.trim() !== val || /[^A-Za-z0-9.-]/.test(val)) {
      return 'Account code prefix can only contain alphanumeric characters, dots, and dashes';
    }
  }
  if (r.batch_payment_sequence_prefix != null && r.batch_payment_sequence_prefix !== '') {
    if (typeof r.batch_payment_sequence_prefix !== 'string' || !r.batch_payment_sequence_prefix.trim() || r.batch_payment_sequence_prefix.trim() !== r.batch_payment_sequence_prefix) {
      return 'Batch payment sequence prefix cannot be empty or start or end with spaces';
    }
    if (r.batch_payment_sequence_prefix.length > 30) {
      return 'Batch payment sequence prefix cannot exceed 30 characters';
    }
  }
  if (r.tax_periodicity != null && r.tax_periodicity !== '' && !['monthly', 'trimester', 'semester', 'year'].includes(r.tax_periodicity)) return 'Select a valid tax periodicity';
  if (r.tax_calculation_rounding_method != null && r.tax_calculation_rounding_method !== '' && !['round_per_line', 'round_globally'].includes(r.tax_calculation_rounding_method)) return 'Select a valid tax rounding method';
  if (r.account_price_include != null && r.account_price_include !== '' && !['tax_included', 'tax_excluded'].includes(r.account_price_include)) return 'Select a valid default sales price include setting';
  if (r.invoice_qr != null && r.invoice_qr !== '' && !['zatca', 'epc'].includes(r.invoice_qr)) return 'Select a valid payment QR format';
  if (r.quick_edit_mode != null && r.quick_edit_mode !== '' && !['out_invoices', 'in_invoices', 'out_and_in_invoices'].includes(r.quick_edit_mode)) {
    return 'Select a valid quick encoding mode';
  }
  const lastMonth = r.fiscalyear_last_month != null && r.fiscalyear_last_month !== '' ? Number(r.fiscalyear_last_month) : null;
  const lastDay = r.fiscalyear_last_day != null && r.fiscalyear_last_day !== '' ? Number(r.fiscalyear_last_day) : null;
  if (lastMonth != null) {
    if (!Number.isInteger(lastMonth) || lastMonth < 1 || lastMonth > 12) {
      return 'Fiscal year end month must be between 1 and 12';
    }
  }
  if (lastDay != null) {
    const month = lastMonth ?? 12;
    const maxDays = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 31;
    if (!Number.isInteger(lastDay) || lastDay < 1 || lastDay > maxDays) {
      return 'Fiscal year end day is invalid for the selected month';
    }
  }
  if (r.currency_provider != null && r.currency_provider !== '' && !['none', 'ecb'].includes(r.currency_provider)) {
    return 'Select a valid currency provider';
  }
  if (r.currency_interval_unit != null && r.currency_interval_unit !== '' && !['manually', 'daily', 'weekly', 'monthly'].includes(r.currency_interval_unit)) {
    return 'Select a valid currency interval unit';
  }
  if (r.currency_next_execution_date != null && r.currency_next_execution_date !== '' && !validDate(r.currency_next_execution_date)) {
    return 'Currency next execution date must be a valid date';
  }
  if (r.prepayment_percent != null && r.prepayment_percent !== '' && !(Number(r.prepayment_percent) >= 0 && Number(r.prepayment_percent) <= 100)) return 'Prepayment percentage must be between 0 and 100';
  if (r.quotation_validity_days != null && r.quotation_validity_days !== '' && !(Number.isInteger(r.quotation_validity_days) && r.quotation_validity_days >= 0)) return 'Validity must be a non-negative number of days';
  if (r.account_default_credit_limit != null && r.account_default_credit_limit !== '') {
    const n = Number(r.account_default_credit_limit);
    if (!Number.isFinite(n) || n < 0) return 'Default Credit Limit must be non-negative';
  }
  if (before?.hard_lock_date && (!r.hard_lock_date || r.hard_lock_date < before.hard_lock_date)) return 'The hard lock date cannot be moved back or removed';
  if (before?.audit_trail && !r.audit_trail) return 'The audit trail cannot be disabled once enabled';
  if (r.tax_exigibility != null && typeof r.tax_exigibility !== 'boolean') return 'Cash Basis setting must be a boolean';
  if (before?.tax_exigibility !== false && r.tax_exigibility === false) {
    if (hasCashBasisTaxes(db, r.id)) return 'Disable or change cash-basis taxes before turning off Cash Basis';
  }
  if (ctx && !ctx.isAdmin && CONTROL_FIELDS.some((field) => (
    JSON.stringify(before?.[field] ?? null) !== JSON.stringify(r[field] ?? null)
    && !(field === 'tax_lock_date' && returnLockChange(db, r.id, before?.tax_lock_date || null, r.tax_lock_date || null))
    && !(field === 'account_journal_suspense_account_id' && canFillSuspenseAccount(db, before, r))
  ))) {
    return 'Only administrators can change lock dates or the audit trail or other company accounting settings';
  }
  if (r.chart_template != null && r.chart_template !== '' && !isValidChartTemplate(r.chart_template)) {
    return 'Select a valid fiscal localization package';
  }
  if (before?.chart_template && (r.chart_template === null || r.chart_template === '')) {
    return 'Fiscal Localization package cannot be cleared once installed';
  }
  if (before && r.chart_template !== undefined && (before.chart_template ?? null) !== (r.chart_template ?? null) && hasPostedEntries(db, r.id)) {
    return 'Cannot change the fiscal localization package after accounting entries have been posted.';
  }
  if (r.invoice_send_by_email != null && typeof r.invoice_send_by_email !== 'boolean') {
    return 'Default Send by Email setting must be a boolean';
  }
  if (r.invoice_send_attach_pdf != null && typeof r.invoice_send_attach_pdf !== 'boolean') {
    return 'Attach Invoice PDF setting must be a boolean';
  }
  if (r.sign_invoice != null && typeof r.sign_invoice !== 'boolean') return 'Signature on Invoices setting must be a boolean';
  if (r.display_invoice_amount_total_words != null && typeof r.display_invoice_amount_total_words !== 'boolean') {
    return 'Total amount in words setting must be a boolean';
  }
  if (r.display_invoice_tax_company_currency != null && typeof r.display_invoice_tax_company_currency !== 'boolean') {
    return 'Taxes in company currency setting must be a boolean';
  }
  if (r.invoice_pdf_report_id != null && r.invoice_pdf_report_id !== '' && !['invoices', 'invoices_without_payment'].includes(r.invoice_pdf_report_id)) {
    return 'Select a valid default invoice report';
  }
  if (r.invoice_mail_template_id) {
    const tpl = record(db, 'mail.template', r.invoice_mail_template_id);
    if (!tpl || (tpl.model && tpl.model !== 'account.move') || (!shared(tpl.company_id) && tpl.company_id !== r.id)) {
      return 'Select a valid invoice mail template belonging to this company';
    }
  }
  if (r.extract_in_invoice_digitalization_mode != null && r.extract_in_invoice_digitalization_mode !== '' && !['no_send', 'manual_send', 'auto_send'].includes(r.extract_in_invoice_digitalization_mode)) {
    return 'Select a valid bill digitization mode';
  }
  const changedHardLock = (before?.hard_lock_date || null) !== (r.hard_lock_date || null) ? r.hard_lock_date : null;
  const changedGlobalLock = (before?.lock_date || null) !== (r.lock_date || null) ? r.lock_date : null;
  if (changedHardLock || changedGlobalLock) {
    const err = hardLockValidationError(db, r.id, changedHardLock, [changedHardLock, changedGlobalLock].filter(Boolean).sort().at(-1));
    if (err) return err;
  }
  const parent = r.parent_id && record(db, 'res.company', r.parent_id);
  if (r.parent_id && !parent) return 'Select an existing parent company';
  const visited = new Set([r.id]);
  for (let p = parent; p; p = record(db, 'res.company', p.parent_id)) {
    if (visited.has(p.id)) return 'A company cannot be its own ancestor';
    visited.add(p.id);
  }
  if (parent && r.currency_id !== parent.currency_id) return 'A branch must use its parent company currency';
  if ((db.records['res.company'] ?? []).some((c) => c.parent_id === r.id && c.currency_id !== r.currency_id)) return 'Branches must share their parent company currency';
  if (r.currency_id && !record(db, 'res.currency', r.currency_id)) return 'Select an existing currency';
  if (r.incoterm_id) {
    const incoterm = record(db, 'account.incoterm', r.incoterm_id);
    if (!incoterm) return 'Select an active incoterm';
    const incotermChanged = !before || (before.incoterm_id ?? null) !== (r.incoterm_id ?? null);
    if (incotermChanged && incoterm.active === false) return 'Select an active incoterm';
  }
  const countryIdChanged = !before || (r.country_id ?? null) !== (before.country_id ?? null);
  const stateIdChanged = !before || (r.state_id ?? null) !== (before.state_id ?? null);
  const addressError = (countryIdChanged || stateIdChanged) && companyAddressError(db, r);
  if (addressError) return addressError;
  const countryChanged = before && ((r.country ?? '') !== (before.country ?? '') || countryIdChanged);
  const currencyChanged = before && (r.currency_id ?? null) !== (before.currency_id ?? null);
  if (countryChanged || currencyChanged) {
    const staged = {
      ...db,
      records: {
        ...db.records,
        'res.company': (db.records['res.company'] ?? []).map((c) => (c.id === r.id ? r : c)),
      },
    };
    const units = (db.records['account.tax.unit'] ?? []).filter((u) => (u.company_ids ?? []).includes(r.id));
    for (const unit of units) {
      const err = taxUnitCompatibilityError(staged, unit);
      if (err) return err;
    }
  }
  for (const [field, type, label] of [
    ['default_sale_journal_id', 'sale', 'Default Sales Journal'],
    ['default_purchase_journal_id', 'purchase', 'Default Purchase Journal'],
    ['default_general_journal_id', 'general', 'Default General Journal'],
    ['automatic_entry_default_journal_id', 'general', 'Automatic Entry Journal'],
    ['account_tax_return_journal_id', 'general', 'Tax Return Journal'],
    ['currency_exchange_journal_id', 'general', 'Exchange Difference Journal'],
    ['account_revaluation_journal_id', 'general', 'Revaluation Journal'],
    ['deferred_revenue_journal_id', 'general', 'Deferred Revenue Journal'],
    ['deferred_expense_journal_id', 'general', 'Deferred Expense Journal'],
    ['tax_cash_basis_journal_id', 'general', 'Cash Basis Journal'],
  ]) {
    if (!r[field]) continue;
    const journal = record(db, 'account.journal', r[field]);
    const requireActive = field.startsWith('deferred_') || field === 'tax_cash_basis_journal_id' || field === 'currency_exchange_journal_id' || field === 'account_revaluation_journal_id' || field === 'account_tax_return_journal_id' || field === 'automatic_entry_default_journal_id';
    if (!isValidCompanyJournal(journal, r.id, type, { requireActive })) {
      return `${label} must be ${requireActive ? 'an active ' : 'a '}${type} journal shared with or belonging to this company`;
    }
  }
  for (const field of ['generate_deferred_revenue_entries_method', 'generate_deferred_expense_entries_method']) {
    if (r[field] != null && r[field] !== '' && !['on_validation', 'manual'].includes(r[field])) {
      return `Select a valid ${companyModels['res.company'].fields[field]?.label ?? field}`;
    }
  }
  for (const field of ['deferred_revenue_amount_computation_method', 'deferred_expense_amount_computation_method']) {
    if (r[field] != null && r[field] !== '' && !['day', 'month', 'full_months'].includes(r[field])) {
      return `Select a valid ${companyModels['res.company'].fields[field]?.label ?? field}`;
    }
  }
  for (const field of ['deferred_revenue_periodicity', 'deferred_expense_periodicity']) {
    if (r[field] != null && r[field] !== '' && !['month', 'year'].includes(r[field])) {
      return `Select a valid ${companyModels['res.company'].fields[field]?.label ?? field}`;
    }
  }
  for (const [field, use, label] of [
    ['account_sale_tax_id', 'sale', 'Default Sales Tax'],
    ['account_purchase_tax_id', 'purchase', 'Default Purchase Tax'],
  ]) {
    // Only a default being set in this write is validated; one already stored may have aged (archived, retyped) without blocking other edits.
    if (!r[field] || (before && (before[field] ?? null) === (r[field] ?? null))) continue;
    const tax = record(db, 'account.tax', r[field]);
    if (!tax || tax.active === false || tax.type_tax_use !== use || (!shared(tax.company_id) && tax.company_id !== r.id)) {
      return `${label} must be an active ${use} tax shared with or belonging to this company`;
    }
  }
  for (const [field, type, label] of [['account_default_receivable_id', 'asset_receivable', 'receivable'], ['account_default_payable_id', 'liability_payable', 'payable']]) {
    if (!r[field]) continue;
    const err = companyAccountError(db, r[field], r.id, `Select an active ${label} account belonging to this company`, { type, allowShared: false });
    if (err) return err;
  }
  if (r.transfer_account_id) {
    const err = companyAccountError(db, r.transfer_account_id, r.id, 'Internal Transfer Account must be an active, reconcilable current-asset account belonging to this company', { type: 'asset_current', reconcile: true });
    if (err) return err;
    const account = record(db, 'account.account', r.transfer_account_id);
    const companyCurrencyId = r.currency_id ?? record(db, 'res.company', r.id)?.currency_id;
    if (account.currency_id && account.currency_id !== companyCurrencyId) {
      return 'Internal Transfer Account currency must match the company currency';
    }
  }
  for (const [field, label] of [
    ['outstanding_receipts_account_id', 'Outstanding Receipts'],
    ['outstanding_payments_account_id', 'Outstanding Payments'],
  ]) {
    // Only validate a value changed by this write so existing stored references never block unrelated edits.
    if (!r[field] || (before && (before[field] ?? null) === (r[field] ?? null))) continue;
    const err = companyAccountError(db, r[field], r.id, `${label} must be an active, reconcilable current-asset account shared with or belonging to this company`, { type: 'asset_current', reconcile: true });
    if (err) return err;
  }
  if (r.down_payment_account_id) {
    const err = companyAccountError(db, r.down_payment_account_id, r.id, 'Select an active down payment account for this company');
    if (err) return err;
  }
  const receiptFpChanged = !before || (before.account_purchase_receipt_fiscal_position_id ?? null) !== (r.account_purchase_receipt_fiscal_position_id ?? null);
  if (r.account_purchase_receipt_fiscal_position_id && receiptFpChanged) {
    const fp = record(db, 'account.fiscal.position', r.account_purchase_receipt_fiscal_position_id);
    if (!fp || fp.active === false || (!shared(fp.company_id) && fp.company_id !== r.id)) {
      return 'Purchase Receipt Fiscal Position must be an active fiscal position shared with or belonging to this company';
    }
  }
  for (const field of ['account_revaluation_expense_provision_account_id', 'account_revaluation_income_provision_account_id', 'account_journal_suspense_account_id', 'deferred_revenue_account_id', 'deferred_expense_account_id', 'gain_account_id', 'loss_account_id', 'income_currency_exchange_account_id', 'expense_currency_exchange_account_id', 'income_early_payment_discount_account_id', 'expense_early_payment_discount_account_id', 'account_discount_income_allocation_id', 'account_discount_expense_allocation_id', 'withholding_tax_base_account_id', 'rental_deposit_account_id', 'rental_withheld_deposit_account_id']) {
    if (!r[field]) continue;
    const err = companyAccountError(db, r[field], r.id, `Select an active ${companyModels['res.company'].fields[field]?.label ?? field} belonging to this company`);
    if (err) return err;
  }
  // Accrual counterparts, the purchase accrual defaults included, must be balance sheet accounts.
  for (const field of ['expense_accrual_account_id', 'revenue_accrual_account_id', 'account_bills_to_receive_id', 'account_billed_not_received_id']) {
    if (!r[field]) continue;
    const acc = record(db, 'account.account', r[field]);
    if (!isValidAccrualAccount(acc) || !accountInCompany(acc, r.id)) {
      return `Select an active balance sheet ${companyModels['res.company'].fields[field]?.label ?? field} belonging to this company`;
    }
  }
  if (r.default_cash_difference_income_account_id) {
    const err = companyAccountError(db, r.default_cash_difference_income_account_id, r.id, 'Cash Difference Gain Account must be an active income account belonging to this company', { types: CASH_DIFF_INCOME_TYPES });
    if (err) return err;
  }
  if (r.default_cash_difference_expense_account_id) {
    const err = companyAccountError(db, r.default_cash_difference_expense_account_id, r.id, 'Cash Difference Loss Account must be an active expense account belonging to this company', { types: CASH_DIFF_EXPENSE_TYPES });
    if (err) return err;
  }
  if (r.current_year_earnings_account_id) {
    const err = companyAccountError(db, r.current_year_earnings_account_id, r.id, 'Select an equity earnings account shared with or belonging to this company', { types: ['equity', 'equity_unaffected'], checkActive: false });
    if (err) return err;
  }
  if (r.default_payroll_structure_id) {
    const structure = record(db, 'hr.payroll.structure', r.default_payroll_structure_id);
    if (!structure || (structure.company_id && structure.company_id !== r.id)) return 'Select a payroll structure belonging to this company';
  }
  if (r.partner_id && !record(db, 'res.partner', r.partner_id)) return 'Select an existing company contact';
  if (r.partner_id && (db.records['res.company'] ?? []).some((c) => c.id !== r.id && c.partner_id === r.partner_id)) return 'Each company needs its own contact';
  // Whether a partner's stock is valued depends on the company's contact (consignment.js), so it stays while that stock is there.
  if (before && (before.partner_id ?? null) !== (r.partner_id ?? null)
    && (db.records['stock.quant'] ?? []).some((q) => q.owner_id && [before.partner_id, r.partner_id].includes(q.owner_id) && (q.company_id ?? 1) === r.id && Math.abs(Number(q.quantity) || 0) > 1e-9)) {
    return 'The company contact cannot change while it owns stock, or the new contact does';
  }
  // Guard account_opening_move_id: once set, cannot change or be cleared (except back to same id).
  if (before?.account_opening_move_id && r.account_opening_move_id !== before.account_opening_move_id) {
    return 'The opening entry cannot be changed or cleared';
  }
  if (r.account_opening_move_id) {
    const move = record(db, 'account.move', r.account_opening_move_id);
    if (!move) return 'Select an existing opening entry';
    if (move.move_type !== 'entry') return 'The opening entry must be a journal entry';
    if ((move.company_id ?? 1) !== r.id) return 'The opening entry must belong to this company';

    if (move.state === 'posted') {
      if (before && (before.account_opening_date ?? null) !== (r.account_opening_date ?? null)) {
        return 'The opening move is posted; reset it to draft to change the opening date';
      }
      if (before && before.opening_equity_account_id !== r.opening_equity_account_id) {
        return 'The opening move is posted; reset it to draft to change the opening equity account';
      }
    } else {
      const effectiveDate = r.account_opening_date || fiscalYearStart(db, today(), r.id);
      if (move.date !== effectiveDate) {
        return 'The opening move date must match the company opening date';
      }
      const balLine = (move.line_ids ?? []).find((l) => l.is_opening_balancing);
      if (balLine && r.opening_equity_account_id && balLine.account_id !== r.opening_equity_account_id) {
        return 'The opening balancing line must use the company opening equity account';
      }
    }
  }
  return null;
}

/** Prepare res.company writes: update draft opening move on date or equity account changes. */
function prepareCompanyWrite(db, vals, before) {
  let nextDb = db;
  if (vals && 'account_opening_date' in vals && before.account_opening_move_id) {
    const move = record(nextDb, 'account.move', before.account_opening_move_id);
    if (move && move.state !== 'posted') {
      const effectiveDate = vals.account_opening_date || fiscalYearStart(nextDb, today(), before.id);
      nextDb = write(nextDb, 'account.move', move.id, { date: effectiveDate });
    }
  }
  if (vals && 'opening_equity_account_id' in vals && vals.opening_equity_account_id !== before.opening_equity_account_id && before.account_opening_move_id) {
    const move = record(nextDb, 'account.move', before.account_opening_move_id);
    if (move && move.state !== 'posted') {
      const balLine = (move.line_ids ?? []).find((l) => l.is_opening_balancing);
      if (balLine && vals.opening_equity_account_id) {
        const nextLines = move.line_ids.map((l) =>
          l.is_opening_balancing ? { ...l, account_id: vals.opening_equity_account_id } : l,
        );
        nextDb = write(nextDb, 'account.move', move.id, { line_ids: nextLines });
      }
    }
  }
  return { db: nextDb, vals };
}

/** Build per-kind deferred field overrides when legacy shared deferred fields are provided without explicit per-kind values. */
function legacyDeferredFieldPatch(after, vals = {}) {
  const patch = {};
  if ('deferred_generation_method' in vals) {
    const mapped = mapLegacyDeferredGenerationMethod(after.deferred_generation_method);
    for (const field of ['generate_deferred_revenue_entries_method', 'generate_deferred_expense_entries_method']) {
      if (!(field in vals) && (after[field] ?? null) !== mapped) patch[field] = mapped;
    }
  }
  if ('deferred_amount_computation_method' in vals) {
    const mapped = normalizeDeferredComputationMethod(after.deferred_amount_computation_method);
    for (const field of ['deferred_revenue_amount_computation_method', 'deferred_expense_amount_computation_method']) {
      if (!(field in vals) && (after[field] ?? null) !== mapped) patch[field] = mapped;
    }
  }
  return patch;
}

/** The company's shipping policy is the one of its operation types (one can still be set apart afterwards: `except`). */
export function propagateShippingPolicy(db, company, before, except = new Set()) {
  const move_type = company.picking_policy;
  if (!move_type || move_type === before?.picking_policy) return db;
  return (db.records['stock.picking.type'] ?? [])
    .filter((type) => (type.company_id ?? 1) === company.id && type.move_type !== move_type && !except.has(type.id))
    .reduce((next, type) => write(next, 'stock.picking.type', type.id, { move_type }), db);
}

/** Sync legacy shared deferred fields, localization packages, and tax return types after writing `res.company`. */
function onCompanyWrite(db, after, before, vals) {
  let next = db;
  if (vals?.picking_policy) next = propagateShippingPolicy(next, after, before);
  if (after.anglo_saxon_accounting && (!before?.anglo_saxon_accounting || after.account_stock_output_id !== before?.account_stock_output_id)) {
    for (const id of deliveredInterimAccountIds(next.records, after)) {
      const account = record(next, 'account.account', id);
      if (account && accountInCompany(account, after.id) && !account.reconcile) next = write(next, 'account.account', id, { reconcile: true });
    }
  }
  if (
    before
    && vals
    && Object.hasOwn(vals, 'chart_template')
    && (before.chart_template ?? null) !== (after.chart_template ?? null)
    && chartTemplateInvariantError(next, after, before) !== null
  ) {
    next = installCompanyChartTemplate(next, after.id, after.chart_template, {
      previousTemplate: before.chart_template ?? null,
    }).db;
    after = read(next, 'res.company', after.id);
  }
  if (vals && (vals.tax_periodicity !== undefined || vals.tax_start_date !== undefined)) {
    next = ensureReturnTypes(next);
  }
  if (vals) {
    const patch = legacyDeferredFieldPatch(after, vals);
    if (Object.keys(patch).length) next = write(next, 'res.company', after.id, patch);
  }
  if (vals && vals.account_price_include !== undefined && vals.account_price_include !== before?.account_price_include) {
    next = refreshDraftEntryTaxes(next, after.id);
  }
  return next;
}

/** Run standard company write sync and provision default follow-up levels for newly created companies. */
function onCompanyCreate(db, after, before, vals) {
  const next = onCompanyWrite(db, after, before, vals);
  return ensureFollowUpLevels(next, after.id);
}

/** UAE-only company fields (FTA Audit File): shown when the company uses the UAE chart or VAT return. */
const notUaeCompany = (r) => !(r?.chart_template === 'ae' || r?.tax_return_template === 'ae_vat');
const notEgyptCompany = (r) => !(r?.chart_template === 'eg' || r?.tax_return_template === 'eg_vat');

/** Create a company and its shared contact, inheriting the parent's currency. */
export function createCompany(db, vals, legacyMain = false) {
  if (!vals.name?.trim()) throw new Error('Company name is required');
  let next = db;
  const parent = vals.parent_id && record(next, 'res.company', vals.parent_id);
  let currencyId = parent ? parent.currency_id : (vals.currency_id ?? null);
  if (!currencyId && vals.chart_template) {
    const currency = templateCurrency(next, vals.chart_template);
    next = currency.db;
    currencyId = currency.id;
  }
  if (!currencyId) {
    try {
      currencyId = companyCurrencyRecord(next, null)?.id;
    } catch {
      throw new Error('Configure the company currency before creating a company');
    }
  }
  if (!currencyId) throw new Error('Configure the company currency before creating a company');
  const baseValues = { ...vals, currency_id: currencyId };
  const legacyPatch = legacyDeferredFieldPatch(baseValues, vals);
  const values = { ...baseValues, ...legacyPatch };
  if (!values.partner_id) {
    const partner = create(next, 'res.partner', { name: values.name, is_company: true,
      ...Object.fromEntries(['email', 'phone', 'vat', 'street', 'city', 'country', 'country_id', 'state_id'].filter((k) => k in values).map((k) => [k, values[k]])) });
    next = partner.db;
    values.partner_id = partner.id;
  }
  const res = create(next, 'res.company', values);
  next = res.db;
  if (!legacyMain) {
    const chartTemplate = vals.chart_template ?? 'eg';
    const chart = installChartTemplate(next, res.id, {
      template: chartTemplate,
      bankCodePrefix: values.bank_account_code_prefix,
      cashCodePrefix: values.cash_account_code_prefix,
    });
    next = chart.db;
    const byCode = chart.installedByCode;
    const ensureAccount = (code, vals) => {
      const existing = (next.records['account.account'] ?? []).find((a) => (codeForUniqueness(next, a, res.id) ?? accountCode(next, a, res.id)) === code && accountInCompany(a, res.id, { allowShared: false }));
      if (existing) return existing.id;
      const created = create(next, 'account.account', { code, ...vals, company_id: res.id });
      next = created.db;
      return created.id;
    };
    const earningsId = ensureAccount('302000', { name: 'Retained Earnings', account_type: 'equity' });
    const transferCode = values.transfer_account_code_prefix
      ? nextPrefixedAccountCode(next, res.id, values.transfer_account_code_prefix, new Set(['302000']))
      : '101405';
    const transferId = ensureAccount(transferCode, { name: 'Internal Transfers', account_type: 'asset_current', reconcile: true });
    const existingPayroll = (next.records['hr.payroll.structure'] ?? []).find((s) => s.name === 'Employees' && s.company_id === res.id);
    const payrollId = values.default_payroll_structure_id ?? (existingPayroll ? existingPayroll.id : (() => {
      const salJournal = (next.records['account.journal'] ?? []).find((j) => j.company_id === res.id && j.code === 'SAL');
      const created = create(next, 'hr.payroll.structure', { name: 'Employees', company_id: res.id, journal_id: salJournal.id, salary_expense_account_id: byCode['620000'], salary_payable_account_id: byCode['230000'], rules: defaultPayrollRules({ insurance: byCode['240000'], tax: byCode['250100'] }) });
      next = created.db;
      return created.id;
    })());
    const defaults = {
      current_year_earnings_account_id: earningsId, transfer_account_id: transferId, currency_exchange_journal_id: chart.companyJournals.general,
      account_default_receivable_id: byCode['121000'], account_default_payable_id: byCode['211000'],
      opening_equity_account_id: byCode['301000'], deferred_revenue_account_id: byCode['212000'], deferred_expense_account_id: byCode['132000'], down_payment_account_id: byCode['212000'],
      gain_account_id: byCode['450300'], loss_account_id: byCode['690300'], income_currency_exchange_account_id: byCode['450100'], expense_currency_exchange_account_id: byCode['690100'], income_early_payment_discount_account_id: byCode['450200'], expense_early_payment_discount_account_id: byCode['690200'], rental_deposit_account_id: byCode['230100'], rental_withheld_deposit_account_id: byCode['450000'], account_journal_suspense_account_id: byCode['101404'],
      outstanding_receipts_account_id: byCode['101402'], outstanding_payments_account_id: byCode['101403'],
      default_sale_journal_id: chart.companyJournals.sales, default_purchase_journal_id: chart.companyJournals.purchases, default_general_journal_id: chart.companyJournals.general, deferred_revenue_journal_id: chart.companyJournals.general, deferred_expense_journal_id: chart.companyJournals.general,
      account_sale_tax_id: chart.vatSale, account_purchase_tax_id: chart.vatPurchase, default_payroll_structure_id: payrollId,
      chart_template: chartTemplate,
      ...(vals.chart_template ? {
        tax_return_template: chart.taxReturnTemplate,
        ...(chart.invoiceQr !== undefined ? { invoice_qr: chart.invoiceQr } : {}),
      } : {}),
      ...Object.fromEntries(Object.entries(STOCK_CHART_ROLES).map(([field, [code]]) => [field, byCode[code]])),
    };
    // A field the caller wrote is kept as written, including an explicit null that clears a default.
    const missing = Object.fromEntries(Object.entries(defaults).filter(([field]) => values[field] === undefined));
    return { ...res, db: ensureFollowUpLevels(ensureStatementReports(ensureReturnTypes(write(next, 'res.company', res.id, missing)), res.id), res.id) };
  }
  const accounts = {};
  for (const [field, code, name, account_type] of [['current_year_earnings_account_id', '302000', 'Retained Earnings', 'equity'], ['account_default_receivable_id', '121000', 'Account Receivable', 'asset_receivable'], ['account_default_payable_id', '211000', 'Account Payable', 'liability_payable'], ['deferred_revenue_account_id', '212000', 'Deferred Revenue', 'liability_current'], ['deferred_expense_account_id', '132000', 'Prepaid Expenses', 'asset_current']]) {
    if (values[field]) continue;
    const account = create(next, 'account.account', { code, name, account_type, company_id: res.id, reconcile: ['asset_receivable', 'liability_payable'].includes(account_type) });
    next = account.db;
    accounts[field] = account.id;
  }
  const installed = new Map();
  installed.set('212000:liability_current', accounts.deferred_revenue_account_id ?? values.deferred_revenue_account_id);
  for (const [field, [code, account_type, name]] of Object.entries(STOCK_CHART_ROLES)) {
    if (values[field]) continue;
    const key = `${code}:${account_type}`;
    if (!installed.has(key)) {
      const account = create(next, 'account.account', { code, name, account_type, company_id: res.id });
      next = account.db;
      installed.set(key, account.id);
    }
    accounts[field] = installed.get(key);
  }
  for (const [field, code, name, account_type] of [
    ['gain_account_id', '450300', 'Gain on Asset Disposal', 'income_other'], ['loss_account_id', '690300', 'Loss on Asset Disposal', 'expense_other'],
    ['income_currency_exchange_account_id', '450100', 'Foreign Exchange Gain', 'income_other'], ['expense_currency_exchange_account_id', '690100', 'Foreign Exchange Loss', 'expense_other'],
    ['income_early_payment_discount_account_id', '450200', 'Cash Discount Gain', 'income_other'], ['expense_early_payment_discount_account_id', '690200', 'Cash Discount Loss', 'expense_other'],
    ['rental_deposit_account_id', '230100', 'Rental Deposits', 'liability_current'], ['rental_withheld_deposit_account_id', '450000', 'Other Income', 'income_other'],
    ['down_payment_account_id', '212000', 'Deferred Revenue', 'liability_current'],
  ]) {
    if (values[field]) continue;
    const key = `${code}:${account_type}`;
    if (!installed.get(key)) {
      const account = create(next, 'account.account', { code, name, account_type, company_id: res.id });
      next = account.db;
      installed.set(key, account.id);
    }
    accounts[field] = installed.get(key);
  }
  if (!values.opening_equity_account_id) accounts.opening_equity_account_id = accounts.current_year_earnings_account_id ?? values.current_year_earnings_account_id;
  for (const [field, startCode, name] of [
    ['outstanding_receipts_account_id', 101402, 'Outstanding Receipts'],
    ['outstanding_payments_account_id', 101403, 'Outstanding Payments'],
    ['account_journal_suspense_account_id', 101404, 'Bank Suspense Account'],
  ]) {
    if (values[field] !== undefined) continue;
    const account = createCompanyFreeCodeAccount(next, res.id, { startCode, name, account_type: 'asset_current', reconcile: true });
    next = account.db;
    accounts[field] = account.id;
  }
  const incomeExchangeId = accounts.income_currency_exchange_account_id ?? values.income_currency_exchange_account_id;
  if (!values.account_revaluation_income_provision_account_id && incomeExchangeId) {
    const account = record(next, 'account.account', incomeExchangeId);
    if (isValidCompanyAccount(account, res.id)) accounts.account_revaluation_income_provision_account_id = account.id;
  }
  const expenseExchangeId = accounts.expense_currency_exchange_account_id ?? values.expense_currency_exchange_account_id;
  if (!values.account_revaluation_expense_provision_account_id && expenseExchangeId) {
    const account = record(next, 'account.account', expenseExchangeId);
    if (isValidCompanyAccount(account, res.id)) accounts.account_revaluation_expense_provision_account_id = account.id;
  }
  if (!values.account_revaluation_journal_id && values.default_general_journal_id) {
    const journal = record(next, 'account.journal', values.default_general_journal_id);
    if (isValidCompanyJournal(journal, res.id, 'general')) accounts.account_revaluation_journal_id = journal.id;
  }
  if (!values.default_payroll_structure_id) {
    const payroll = {};
    for (const [role, code, name, account_type] of [['expense', '620000', 'Salaries & Wages', 'expense'], ['payable', '230000', 'Salaries Payable', 'liability_current'], ['insurance', '240000', 'Social Insurance Payable', 'liability_current'], ['tax', '250100', 'Payroll Tax Payable', 'liability_current']]) {
      const account = create(next, 'account.account', { code, name, account_type, company_id: res.id });
      next = account.db; payroll[role] = account.id;
    }
    const journal = create(next, 'account.journal', { name: 'Salaries', code: 'SAL', type: 'general', company_id: res.id, default_account_id: payroll.expense });
    const structure = create(journal.db, 'hr.payroll.structure', { name: 'Employees', company_id: res.id, journal_id: journal.id, salary_expense_account_id: payroll.expense, salary_payable_account_id: payroll.payable, rules: defaultPayrollRules({ insurance: payroll.insurance, tax: payroll.tax }) });
    next = structure.db;
    accounts.default_payroll_structure_id = structure.id;
  }
  return { ...res, db: ensureFollowUpLevels(ensureStatementReports(ensureReturnTypes(write(next, 'res.company', res.id, accounts)), res.id), res.id) };
}

/** A company's quotation settings. One made before they existed keeps 30 days, no signature and no payment. */
export function companySalesDefaults(db, companyId) {
  const company = record(db, 'res.company', companyId ?? 1);
  const pay = !!company?.portal_confirmation_pay;
  return {
    require_signature: !!company?.portal_confirmation_sign, require_payment: pay,
    prepayment_percent: pay ? Number(company.prepayment_percent ?? 100) : 0,
    validity_days: Number(company?.quotation_validity_days ?? 30),
  };
}

/** Create a business record with database-local company defaults using the current ORM. */
export function createForCompany(db, model, vals) {
  return create(db, model, { ...(scoped.has(model) ? { company_id: currentCompany(db) } : {}), ...vals });
}

/** Initialize the demo's main company once; call after seed to preserve existing IDs. */
export function ensureMainCompany(db, accounts = {}) {
  if (record(db, 'res.company', 1)) return ensureFollowUpLevels(ensureStatementReports(ensureReturnTypes(db), 1), 1);
  if ((db.seq['res.company'] ?? 0) !== 0) throw new Error('Cannot initialize main company: company ID 1 is already reserved');
  const currencyId = accounts.currency_id ?? db.settings?.base_currency_id;
  const currency = currencyId ? (db.records['res.currency'] ?? []).find((c) => c.id === currencyId) : null;
  if (!currency) throw new Error('Configure the base currency before initializing the company');
  const configured = updateSettings(db, { base_currency_id: currency.id });
  const created = createCompany(configured, { name: 'Mizan Demo Co', currency_id: currency.id, ...accounts }, true).db;
  return ensureFollowUpLevels(ensureStatementReports(ensureReturnTypes(created), 1), 1);
}

/** Rename a company; the main company's name is mirrored into the legacy setting older screens still read. */
export function renameCompany(db, companyId, name) {
  const company = read(db, 'res.company', companyId);
  const partner = read(db, 'res.partner', company?.partner_id);
  let next = write(db, 'res.company', companyId, { name });
  if (partner?.name === company.name) next = write(next, 'res.partner', partner.id, { name });
  return companyId === 1 ? { ...next, settings: { ...next.settings, company: name } } : next;
}

/** Ensure a currency record exists by code, creating it when missing. */
export function ensureCurrencyRecord(db, code) {
  if (!code) return { db, id: null };
  const found = (db.records['res.currency'] ?? []).find((c) => c.name === code);
  return found ? { db, id: found.id } : create(db, 'res.currency', { name: code, rate_ids: [] });
}

/** Set a company's currency by code, creating the currency record when missing. */
export function setCompanyCurrency(db, companyId, code) {
  const currency = ensureCurrencyRecord(db, code);
  return write(currency.db, 'res.company', companyId, { currency_id: currency.id });
}

const TAX_KEYS = [...Object.keys(taxSnapshot(null)), 'tax_source_id', 'tax_ids', 'tax_include_base_amount', 'tax_is_base_affected', 'tax_sequence', 'tax_breakdown'];

/**
 * The buyer's purchase line for a sold line: same product, quantity, discount and net price,
 * but the buyer's purchase tax (through the seller's fiscal position) instead of the seller's output VAT.
 */
function purchaseLine(db, line, fpId, companyId) {
  const { qty_delivered, qty_invoiced, ...rest } = line;
  const kept = Object.fromEntries(Object.entries(rest).filter(([k]) => !TAX_KEYS.includes(k)));
  const qty = Number(line.qty) || 0;
  const factor = qty * (1 - (Number(line.discount) || 0) / 100);
  const included = line.tax_include && factor ? lineTaxOf(line) / factor : 0;
  const net = Math.round(((Number(line.price_unit) || 0) - included) * 1e6) / 1e6;
  const tax = productTax(db, read(db, 'product', line.product_id), 'purchase', fpId, companyId) ?? taxSnapshot(null);
  // A price-included tax is part of the price: a percentage or division tax adds its amount on the net price, a fixed amount per unit is added back (it sits
  // inside the discounted price, so the discount is undone for it).
  const kept_share = 1 - (Number(line.discount) || 0) / 100;
  // A 100% price-included tax (customs VAT only) makes the whole price tax, so no gross keeps the net: the transferred amount is kept as the price.
  const fullPrice = tax.tax_type === 'division' && Number(tax.tax) === 100;
  const price_unit = !tax.tax_include || fullPrice ? net
    : tax.tax_type === 'fixed' ? Math.round((net + (kept_share > 0 ? (Number(tax.tax) || 0) / kept_share : 0)) * 1e6) / 1e6
      : Math.round((net + taxAmount(net, tax)) * 1e6) / 1e6;
  return { ...kept, price_unit, ...tax };
}

/** Draft one linked purchase in the enabled customer company after sale confirmation. */
export function interCompanyRules(db, saleOrderId) {
  const sale = read(db, 'sale.order', saleOrderId);
  if (!sale) throw new Error('Sales order not found');
  if (sale.state !== 'sale') throw new Error('Confirm the sales order before applying inter-company rules');
  if (sale.auto_purchase_id) return db;
  const seller = record(db, 'res.company', sale.company_id);
  const buyer = (db.records['res.company'] ?? []).find((c) => c.partner_id === sale.partner_id && c.id !== sale.company_id && c.active !== false);
  if (!buyer || buyer.intercompany_rule !== 'sale_purchase') return db;
  if (!seller?.partner_id) throw new Error('Set the selling company and its contact first');
  const existing = (db.records['purchase.order'] ?? []).find((p) => p.auto_sale_id === sale.id);
  if (existing) return write(db, 'sale.order', sale.id, { auto_purchase_id: existing.id });
  const fpId = fiscalPositionFor(db, seller.partner_id, buyer.id);
  const purchase = create(db, 'purchase.order', {
    company_id: buyer.id, partner_id: seller.partner_id, auto_sale_id: sale.id, origin: sale.name, fiscal_position_id: fpId ?? null,
    order_line: (sale.order_line ?? []).map((line) => purchaseLine(db, line, fpId, buyer.id)),
    ...(sale.currency_id ? { currency_id: sale.currency_id } : {}),
  });
  return write(purchase.db, 'sale.order', sale.id, { auto_purchase_id: purchase.id });
}

export const companyModels = {
  'res.company': {
    label: 'Companies',
    fields: {
      name: { type: 'char', label: 'Company Name', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      chart_template: { type: 'selection', label: 'Fiscal Localization', options: CHART_TEMPLATE_OPTIONS },
      group_analytic_accounting: { type: 'boolean', label: 'Analytic Accounting' },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Company Contact' },
      account_default_receivable_id: { type: 'many2one', relation: 'account.account', label: 'Default Receivable Account' },
      account_default_payable_id: { type: 'many2one', relation: 'account.account', label: 'Default Payable Account' },
      transfer_account_id: { type: 'many2one', relation: 'account.account', label: 'Internal Transfer Account' },
      ...Object.fromEntries(Object.entries({ account_stock_valuation_id: 'Stock Valuation Account', account_stock_input_id: 'Stock Input Account', account_stock_output_id: 'Stock Output Account', account_cogs_id: 'Cost of Goods Sold Account', account_price_difference_id: 'Price Difference Account', account_production_id: 'Production Cost Account' }).map(([field, label]) => [field, { type: 'many2one', relation: 'account.account', label }])),
      inventory_valuation: { type: 'selection', label: 'Valuation', options: INVENTORY_VALUATION_OPTIONS },
      anglo_saxon_accounting: { type: 'boolean', label: 'Use Anglo-Saxon accounting', default: false },
      inventory_period: { type: 'selection', label: 'Inventory Period', options: INVENTORY_PERIOD_OPTIONS },
      inventory_closing_last_date: { type: 'date', label: 'Inventory Closing Date', readonly: true, hidden: true },
      account_stock_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Stock Journal' },
      lc_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Default Landed Cost Journal' },
      horizon_days: { type: 'integer', label: 'Replenishment Horizon (Days)' }, // unset: 365
      days_to_purchase: { type: 'integer', label: 'Days to Purchase' },
      // Odoo 20 sale_stock res.company security_lead, used while the Security Lead Time for Sales setting is on.
      use_security_lead: { type: 'boolean', label: 'Security Lead Time for Sales', default: false, help: 'Margin of error for dates promised to customers. Products will be scheduled for delivery that many days earlier than the promised date, to cope with unexpected delays in the supply chain.' },
      security_lead: { type: 'integer', label: 'Sales Safety Days', help: 'Margin of error for dates promised to customers. Products will be scheduled for procurement and delivery that many days earlier than the promised date, to cope with unexpected delays in the supply chain.' },
      annual_inventory_month: { type: 'selection', label: 'Annual Inventory Month', options: ANNUAL_MONTH_OPTIONS },
      annual_inventory_day: { type: 'integer', label: 'Annual Inventory Day' },
      stock_move_email_validation: { type: 'boolean', label: 'Confirmation Email', default: false },
      stock_text_confirmation: { type: 'boolean', label: 'Text Confirmation', default: false },
      stock_confirmation_type: { type: 'selection', label: 'Confirmation Type', options: STOCK_CONFIRMATION_TYPES, default: 'sms' },
      stock_sms_confirmation_template_id: { type: 'many2one', relation: 'sms.template', label: 'SMS Template', help: 'SMS sent to the customer once the order is delivered.', domain: (tpl) => tpl.model === 'stock.picking' },
      picking_policy: { type: 'selection', label: 'Shipping Policy', options: SHIPPING_POLICIES, default: 'direct' },
      scrap_location_id: { type: 'many2one', relation: 'stock.location', label: 'Scrap Location', readonly: true, lazy: true, compute: (c, db) => scrapLocationId(db, c.id) },
      intercompany_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Inter-company Purchase Journal' },
      domestic_fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Domestic Fiscal Position' },
      account_purchase_receipt_fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Purchase Receipt Fiscal Position' },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' },
      default_sale_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Default Sales Journal' },
      default_purchase_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Default Purchase Journal' },
      default_general_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Default General Journal' },
      automatic_entry_default_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Automatic Entry Journal' },
      account_tax_return_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Tax Return Journal' },
      currency_exchange_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Exchange Difference Journal' },
      account_revaluation_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Revaluation Journal' },
      account_revaluation_expense_provision_account_id: { type: 'many2one', relation: 'account.account', label: 'Expense Provision Account' },
      account_revaluation_income_provision_account_id: { type: 'many2one', relation: 'account.account', label: 'Income Provision Account' },
      default_payroll_structure_id: { type: 'many2one', relation: 'hr.payroll.structure', label: 'Default Payroll Structure' },
      current_year_earnings_account_id: { type: 'many2one', relation: 'account.account', label: 'Current Year Earnings Account' },
      opening_equity_account_id: { type: 'many2one', relation: 'account.account', label: 'Opening Balance Equity Account' },
      account_opening_date: { type: 'date', label: 'Opening Date' },
      account_opening_move_id: { type: 'many2one', relation: 'account.move', label: 'Opening Entry', readonly: true },
      outstanding_receipts_account_id: { type: 'many2one', relation: 'account.account', label: 'Outstanding Receipts' },
      outstanding_payments_account_id: { type: 'many2one', relation: 'account.account', label: 'Outstanding Payments' },
      account_journal_suspense_account_id: { type: 'many2one', relation: 'account.account', label: 'Bank Suspense Account' },
      bank_account_code_prefix: { type: 'char', label: 'Bank Account Code Prefix' },
      cash_account_code_prefix: { type: 'char', label: 'Cash Account Code Prefix' },
      transfer_account_code_prefix: { type: 'char', label: 'Transfer Account Code Prefix' },
      batch_payment_sequence_prefix: { type: 'char', label: 'Batch Payment Sequence Prefix' },
      company_iban: { type: 'char', label: 'Company IBAN for Payment QR' },
      use_invoice_terms: { type: 'boolean', label: 'Default Terms & Conditions' },
      invoice_terms: { type: 'text', label: 'Terms and Conditions' },
      invoice_send_by_email: { type: 'boolean', label: 'Default Send by Email' },
      invoice_send_attach_pdf: { type: 'boolean', label: 'Attach Invoice PDF' },
      invoice_pdf_report_id: { type: 'selection', label: 'Default Invoice Report', options: INVOICE_PDF_REPORTS },
      invoice_mail_template_id: { type: 'many2one', relation: 'mail.template', label: 'Invoice Mail Template' },
      sign_invoice: { type: 'boolean', label: 'Signature on Invoices' },
      display_invoice_amount_total_words: { type: 'boolean', label: 'Total amount in words' },
      display_invoice_tax_company_currency: { type: 'boolean', label: 'Taxes in company currency' },
      incoterm_id: { type: 'many2one', relation: 'account.incoterm', label: 'Default Incoterm', domain: (r) => r.active !== false },
      invoice_qr: { type: 'selection', label: 'Invoice Payment QR', options: INVOICE_QR_OPTIONS },
      quick_edit_mode: {
        type: 'selection',
        label: 'Quick encoding',
        options: [
          ['out_invoices', 'Customer Invoices'],
          ['in_invoices', 'Vendor Bills'],
          ['out_and_in_invoices', 'Customer Invoices and Vendor Bills'],
        ],
      },
      account_check_printing_layout: {
        type: 'selection',
        label: 'Check Layout',
        options: [
          ['none', 'None'],
          ['top', 'Check on top'],
          ['middle', 'Check in middle'],
          ['bottom', 'Check in bottom'],
        ],
      },
      down_payment_account_id: { type: 'many2one', relation: 'account.account', label: 'Down Payment Account' },
      gain_account_id: { type: 'many2one', relation: 'account.account', label: 'Asset Disposal Gain Account' },
      loss_account_id: { type: 'many2one', relation: 'account.account', label: 'Asset Disposal Loss Account' },
      rental_deposit_account_id: { type: 'many2one', relation: 'account.account', label: 'Rental Deposit Liability Account' },
      rental_withheld_deposit_account_id: { type: 'many2one', relation: 'account.account', label: 'Withheld Deposit Income Account' },
      deferred_revenue_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Deferred Revenue Journal' },
      deferred_expense_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Deferred Expense Journal' },
      deferred_revenue_account_id: { type: 'many2one', relation: 'account.account', label: 'Deferred Revenue Account' },
      deferred_expense_account_id: { type: 'many2one', relation: 'account.account', label: 'Deferred Expense Account' },
      expense_accrual_account_id: { type: 'many2one', relation: 'account.account', label: 'Expense Accrual Account' },
      // Company defaults for the product categories' purchase accrual accounts (Odoo 20 purchase/models/res_company.py).
      account_bills_to_receive_id: { type: 'many2one', relation: 'account.account', label: 'Bills to Receive Account' },
      account_billed_not_received_id: { type: 'many2one', relation: 'account.account', label: 'Billed Not Received Account' },
      revenue_accrual_account_id: { type: 'many2one', relation: 'account.account', label: 'Revenue Accrual Account' },
      generate_deferred_revenue_entries_method: { type: 'selection', label: 'Generate Revenue Entries', options: DEFERRED_REVENUE_GENERATION_OPTIONS },
      generate_deferred_expense_entries_method: { type: 'selection', label: 'Generate Expense Entries', options: DEFERRED_EXPENSE_GENERATION_OPTIONS },
      deferred_revenue_amount_computation_method: { type: 'selection', label: 'Revenue Amount Computation', options: DEFERRED_COMPUTATION_OPTIONS },
      deferred_expense_amount_computation_method: { type: 'selection', label: 'Expense Amount Computation', options: DEFERRED_COMPUTATION_OPTIONS },
      deferred_revenue_periodicity: { type: 'selection', label: 'Revenue Periodicity', options: DEFERRED_PERIODICITY_OPTIONS },
      deferred_expense_periodicity: { type: 'selection', label: 'Expense Periodicity', options: DEFERRED_PERIODICITY_OPTIONS },
      deferred_generation_method: { type: 'selection', label: 'Deferred Entry Generation', hidden: true, options: [['on_validation', 'On Validation'], ['manual', 'Manual'], ['manual_grouped', 'Manually & Grouped']] },
      deferred_amount_computation_method: { type: 'selection', label: 'Based on', hidden: true, options: [['months', 'Months'], ['full_months', 'Full Months'], ['days', 'Days']] },
      income_currency_exchange_account_id: { type: 'many2one', relation: 'account.account', label: 'Currency Exchange Gain Account' },
      expense_currency_exchange_account_id: { type: 'many2one', relation: 'account.account', label: 'Currency Exchange Loss Account' },
      expense_early_payment_discount_account_id: { type: 'many2one', relation: 'account.account', label: 'Early Payment Discount Expense Account' },
      income_early_payment_discount_account_id: { type: 'many2one', relation: 'account.account', label: 'Early Payment Discount Income Account' },
      account_discount_income_allocation_id: { type: 'many2one', relation: 'account.account', label: 'Discount Income Account' },
      account_discount_expense_allocation_id: { type: 'many2one', relation: 'account.account', label: 'Discount Expense Account' },
      default_cash_difference_income_account_id: { type: 'many2one', relation: 'account.account', label: 'Cash Difference Gain Account' },
      default_cash_difference_expense_account_id: { type: 'many2one', relation: 'account.account', label: 'Cash Difference Loss Account' },
      withholding_tax_base_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Withholding Tax Base',
        domain: (a) => !['asset_cash', 'liability_credit_card', 'off_balance'].includes(a.account_type),
      },
      resource_calendar_id: { type: 'many2one', relation: 'resource.calendar', label: 'Default Working Calendar' },
      parent_id: { type: 'many2one', relation: 'res.company', label: 'Parent Company' },
      email: { type: 'char', label: 'Email' }, phone: { type: 'char', label: 'Phone' },
      lock_date: { type: 'date', label: 'Global Lock Date', tracking: true },
      sale_lock_date: { type: 'date', label: 'Sales Lock Date', tracking: true },
      purchase_lock_date: { type: 'date', label: 'Purchase Lock Date', tracking: true },
      tax_lock_date: { type: 'date', label: 'Tax Return Lock Date', tracking: true },
      hard_lock_date: { type: 'date', label: 'Hard Lock Date', readonly: true, tracking: true },
      vat: { type: 'char', label: 'Tax ID' }, street: { type: 'char', label: 'Street' },
      name_ar: { type: 'char', label: 'Arabic Name', hideWhen: notUaeCompany },
      tax_agency_name: { type: 'char', adminOnly: true, label: 'Tax Agency Name', hideWhen: notUaeCompany },
      tan: { type: 'char', adminOnly: true, label: 'Tax Agency Number (TAN)', hideWhen: notUaeCompany },
      tax_agent_name: { type: 'char', adminOnly: true, label: 'Tax Agent Name', hideWhen: notUaeCompany },
      taan: { type: 'char', adminOnly: true, label: 'Tax Agent Approval Number (TAAN)', hideWhen: notUaeCompany },
      // PINT AE seller legal registration (IBT-030) and its type (BTAE-15) and issuing authority (BTAE-12).
      company_registry: { type: 'char', label: 'Company Registry' },
      pint_ae_legal_id_type: { type: 'selection', label: 'Registration Type (UAE)', options: [['TL', 'Commercial/Trade license'], ['EID', 'Emirates ID'], ['PAS', 'Passport'], ['CD', 'Cabinet decision']] },
      pint_ae_legal_authority: { type: 'char', label: 'Issuing Authority (UAE)' },
      // Tax Identification Number of a seller that has no TRN (IBT-032).
      pint_ae_tin: { type: 'char', label: 'TIN (UAE)' },
      // Egyptian Tax Authority issuer details for e-invoices: activity code, branch, and the address parts ETA requires.
      eta_activity_code: { type: 'char', label: 'ETA Activity Code', help: 'Taxpayer activity code registered with the Egyptian Tax Authority' },
      eta_branch_id: { type: 'char', label: 'ETA Branch ID', help: '0 for the head office' },
      eta_governate: { type: 'char', label: 'Governorate' },
      eta_building_number: { type: 'char', label: 'Building Number' },
      eta_person_threshold: { type: 'float', label: 'ETA Person Buyer Threshold', default: 50000, help: 'Invoices to individuals at or above this EGP total need the buyer national ID and address' },
      city: { type: 'char', label: 'City' }, country: { type: 'char', label: 'Country' },
      // The company address's country and state (Odoo's res.company.country_id/state_id); tax, report and e-invoicing
      // logic reads them, falling back to the free-text country.
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country' },
      state_id: { type: 'many2one', relation: 'res.country.state', label: 'State', domain: (s, r) => !r?.country_id || s.country_id === r.country_id },
      report_footer: { type: 'text', label: 'Report Footer' },
      logo: { type: 'text', label: 'Logo' }, active: { type: 'boolean', label: 'Active' },
      intercompany_rule: { type: 'selection', label: 'Inter-Company Rule', options: [['none', 'None'], ['sale_purchase', 'Create Purchase from Sale'], ['invoice_bill', 'Synchronize invoices/bills']] },
      tax_calculation_rounding_method: { type: 'selection', label: 'Tax Calculation Rounding Method', options: [['round_per_line', 'Round per Line'], ['round_globally', 'Round Globally']] },
      tax_periodicity: { type: 'selection', label: 'Tax Periodicity', options: [['monthly', 'Monthly'], ['trimester', 'Trimester'], ['semester', 'Semester'], ['year', 'Year']] },
      tax_start_date: { type: 'date', label: 'Tax Period Start' },
      account_return_reminder_day: { type: 'integer', label: 'Tax Return Reminder Day' },
      tax_return_template: { type: 'selection', label: 'Tax Return Template', options: TAX_RETURN_TEMPLATE_OPTIONS },
      account_sale_tax_id: { type: 'many2one', relation: 'account.tax', label: 'Default Sales Tax' },
      account_purchase_tax_id: { type: 'many2one', relation: 'account.tax', label: 'Default Purchase Tax' },
      account_price_include: { type: 'selection', label: 'Default Sales Price Include', options: [['tax_included', 'Tax Included'], ['tax_excluded', 'Tax Excluded']] },
      tax_exigibility: { type: 'boolean', label: 'Cash Basis' },
      tax_cash_basis_journal_id: { type: 'many2one', relation: 'account.journal', label: 'Cash Basis Journal' },
      account_storno: { type: 'boolean', label: 'Storno accounting', default: false },
      three_way_matching: { type: 'boolean', label: 'Three-Way Matching' },
      payments_without_entry: { type: 'boolean', label: 'Payments Without Journal Entry', help: 'Odoo 20 behaviour: a payment whose method line has no outstanding account posts no journal entry; the bank match settles the invoice.' },
      // Purchase approval and lock settings (purchase-order-control.js); unset means one step and editable orders.
      po_lock: { type: 'selection', label: 'Purchase Order Modification', options: PO_LOCK_OPTIONS, help: 'Purchase Order Modification used when you want to purchase order editable after confirm' },
      po_double_validation: { type: 'selection', label: 'Levels of Approvals', options: PO_DOUBLE_VALIDATION_OPTIONS, help: 'Provide a double validation mechanism for purchases' },
      po_double_validation_amount: { type: 'monetary', label: 'Double validation amount', help: 'Minimum amount for which a double validation is required' },
      autopost_bills: { type: 'boolean', label: 'Auto-post bills', default: false },
      extract_in_invoice_digitalization_mode: { type: 'selection', label: 'Bill Digitization', options: BILL_DIGITIZATION_MODES },
      audit_trail: { type: 'boolean', label: 'Restrictive Audit Trail' },
      account_use_credit_limit: { type: 'boolean', label: 'Sales Credit Limit' },
      account_default_credit_limit: { type: 'monetary', label: 'Default Credit Limit' },
      // Quotation settings (Odoo sale res.company): new quotations and templates take them.
      portal_confirmation_sign: { type: 'boolean', label: 'Online Signature' },
      portal_confirmation_pay: { type: 'boolean', label: 'Online Payment' },
      prepayment_percent: { type: 'float', label: 'Prepayment %' },
      quotation_validity_days: { type: 'integer', label: 'Default Quotation Validity', help: 'Days between quotation proposal and expiration. 0 days means automatic expiration is disabled.' },
      fiscalyear_last_day: { type: 'integer', label: 'Fiscal Year End Day' },
      fiscalyear_last_month: { type: 'integer', label: 'Fiscal Year End Month' },
      currency_provider: {
        type: 'selection',
        label: 'Currency Provider',
        options: [['none', 'None'], ['ecb', 'European Central Bank']],
      },
      currency_interval_unit: {
        type: 'selection',
        label: 'Currency Interval Unit',
        options: [['manually', 'Manually'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']],
      },
      currency_next_execution_date: { type: 'date', label: 'Next Currency Rates Execution Date' },
      account_reports_negative_format: {
        type: 'selection',
        label: 'Negative Number Format',
        options: [['minus', 'Minus (-1,234.56)'], ['parentheses', 'Parentheses ((1,234.56))']],
      },
    },
    defaults: () => ({
      active: true,
      chart_template: 'eg',
      group_analytic_accounting: false,
      fiscalyear_last_day: 31,
      fiscalyear_last_month: 12,
      currency_provider: 'none',
      currency_interval_unit: 'manually',
      currency_next_execution_date: null,
      intercompany_rule: 'none',
      account_price_include: 'tax_excluded',
      tax_periodicity: 'monthly',
      sign_invoice: false,
      invoice_send_by_email: true,
      invoice_send_attach_pdf: true,
      invoice_pdf_report_id: 'invoices',
      invoice_mail_template_id: null,
      extract_in_invoice_digitalization_mode: 'auto_send',
      deferred_amount_computation_method: 'days',
      generate_deferred_revenue_entries_method: 'on_validation',
      generate_deferred_expense_entries_method: 'on_validation',
      deferred_revenue_amount_computation_method: 'day',
      deferred_expense_amount_computation_method: 'day',
      deferred_revenue_periodicity: 'month',
      deferred_expense_periodicity: 'month',
      account_reports_negative_format: 'minus',
      portal_confirmation_sign: true,
      portal_confirmation_pay: false,
      prepayment_percent: 100,
      quotation_validity_days: 30,
      inventory_valuation: 'real_time',
      anglo_saxon_accounting: false,
      inventory_period: 'manual',
      annual_inventory_month: '12',
      annual_inventory_day: 31,
    }),
    prepareWrite: prepareCompanyWrite,
    guard: companyGuard,
    invariant: (db, rec, before) => chartTemplateInvariantError(db, rec, before),
    onCreate: onCompanyCreate,
    onWrite: onCompanyWrite,
    onchange: (r, key, db) => key === 'parent_id' && r.parent_id ? { currency_id: record(db, 'res.company', r.parent_id)?.currency_id } : companyAddressOnchange(r, key, db),
    list: ['name', 'parent_id', 'currency_id', 'email', 'active'],
    kanban: { title: 'name', lines: ['parent_id', 'currency_id', 'email'] },
    form: {
      buttons: [{ label: 'Generate Company Deferrals', wizard: () => ({ title: 'Generate Company Deferrals', fields: [
        { name: 'date', type: 'date', label: 'Period End Date', required: true, default: today() },
      ] }), run: (db, r, values = {}) => {
        const date = values.date;
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Set a valid period end date');
        return { db: postCompanyDeferrals(db, r.id, date) };
      } }],
      title: 'name', groups: [['partner_id', 'parent_id', 'currency_id', 'default_sale_journal_id', 'default_purchase_journal_id', 'default_general_journal_id', 'currency_exchange_journal_id', 'default_payroll_structure_id', 'current_year_earnings_account_id', 'opening_equity_account_id', 'account_opening_date', 'account_opening_move_id', 'account_default_receivable_id', 'account_default_payable_id', 'transfer_account_id', 'resource_calendar_id', 'down_payment_account_id', 'income_currency_exchange_account_id', 'expense_currency_exchange_account_id', 'expense_early_payment_discount_account_id', 'income_early_payment_discount_account_id', 'active'], Object.keys(STOCK_CHART_ROLES), ['inventory_valuation', 'inventory_period', 'account_stock_journal_id', 'horizon_days', 'days_to_purchase', 'annual_inventory_month', 'annual_inventory_day'], ['deferred_revenue_journal_id', 'deferred_revenue_account_id', 'generate_deferred_revenue_entries_method', 'deferred_revenue_amount_computation_method', 'deferred_revenue_periodicity', 'deferred_expense_journal_id', 'deferred_expense_account_id', 'generate_deferred_expense_entries_method', 'deferred_expense_amount_computation_method', 'deferred_expense_periodicity'], ['email', 'phone', 'vat', 'company_iban', 'invoice_qr', 'quick_edit_mode', 'tax_periodicity', 'tax_start_date', 'tax_return_template', 'account_sale_tax_id', 'account_purchase_tax_id', 'tax_cash_basis_journal_id', 'domestic_fiscal_position_id'], ['street', 'city', 'country', 'report_footer']],
      tabs: [{ label: 'Inter-Company', fields: ['intercompany_rule', 'intercompany_journal_id'] }, { label: 'UAE Tax', when: (r) => !notUaeCompany(r), fields: ['name_ar', 'tax_agency_name', 'tan', 'tax_agent_name', 'taan'] }, { label: 'UAE E-Invoicing', when: (r) => r?.chart_template === 'ae' || r?.tax_return_template === 'ae_vat', fields: ['company_registry', 'pint_ae_legal_id_type', 'pint_ae_legal_authority', 'pint_ae_tin'] }, { label: 'Egypt E-Invoicing', when: (r) => !notEgyptCompany(r), fields: ['eta_activity_code', 'eta_branch_id', 'eta_governate', 'eta_building_number', 'eta_person_threshold'] }, { label: 'Logo', fields: ['logo'] }],
      smart: [{ label: 'Branches', model: 'res.company', field: 'parent_id' }], chatter: true,
    },
  },
};
