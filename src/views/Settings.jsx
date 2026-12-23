import { useEffect, useRef, useState } from 'react';
import { updateSettings, write } from '../orm.js';
import { accountCode } from '../models/account-company.js';
import { companiesOf, currentCompany, addUser, commit, createKey, getDb, getUser, isServer, listKeys, listUsers, logout, resetDemo, restoreBackup, revokeKey, changePassword, revokeOtherSessions, revokeUser, useDb, withRollbackNotice } from '../store.js';
import { LANGUAGES, lang, setLang, setTheme, t, theme } from '../i18n.js';
import { CURRENCIES } from '../ui.jsx';
import { accountInCompany, BILL_DIGITIZATION_MODES, INVENTORY_PERIOD_OPTIONS, INVENTORY_VALUATION_OPTIONS, INVOICE_PDF_REPORTS, createCompany, ensureCurrencyRecord, renameCompany, setCompanyCurrency } from '../models/company.js';
import { CHART_TEMPLATE_OPTIONS, hasPostedEntries, installCompanyChartTemplate, isValidChartTemplate } from '../models/chart-template.js';
import { onlineSyncProviders, syncableOnlineAccountForJournal } from '../models/onlineSync.js';
import { models } from '../models/index.js';
import { migrate } from '../migrations.js';
import { appOpen } from '../access.js';
import { cashBasisEnabled } from '../models/cash-basis-setting.js';
import { invoiceCashRoundingEnabled } from '../models/configured-account.js';
import { CASH_DIFF_EXPENSE_TYPES, CASH_DIFF_INCOME_TYPES, ensureTransferAccount, isValidAccrualAccount, isValidTransferAccount } from '../models/ledger.js';
import { InventorySection } from './InventorySettings.jsx';
import { ANNUAL_MONTH_OPTIONS } from '../models/inventory-schedule.js';

const isDb = (x) => x && typeof x === 'object' && x.records && typeof x.records === 'object' && x.seq && Array.isArray(x.messages);

function Users() {
  const [users, setUsers] = useState([]);
  const [form, setForm] = useState({ login: '', name: '', password: '', apps: '', companies: '' });
  const [error, setError] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const refresh = () => listUsers().then(setUsers);
  useEffect(() => { refresh(); }, []);
  const submit = async (e) => {
    e.preventDefault();
    try {
      await addUser(form);
      setForm({ login: '', name: '', password: '', apps: '', companies: '' });
      setError(null);
      refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error');
    }
  };
  const revokeAccess = async (e) => {
    e.preventDefault();
    try {
      await revokeUser(revoking.id, revoking.password);
      setError(null);
      if (revoking.id === getUser()?.id) return logout(); // the admin's own session is gone: leave no data on screen
      setRevoking(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error');
    }
  };
  const input = (key, extra = {}) => (
    <input aria-label={t(extra.label)} placeholder={t(extra.label)} required value={form[key]} type={extra.type ?? 'text'}
      autoComplete="off" onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
  );
  return (
    <>
      <h3>{t('Users')}</h3>
      <table className="list">
        <tbody>
          {users.map((u) => <tr key={u.id}><td>{u.name}</td><td>{u.login}</td><td>{u.isAdmin ? t('Administrator') : ''}</td><td className="muted">{u.apps || t('All apps')}</td><td className="muted">{u.companies || t('All companies')}</td>
            <td>{revoking?.id === u.id
              ? <form className="row" onSubmit={revokeAccess}>
                <input aria-label={t('New Password')} placeholder={t('New password (leave empty to keep it)')} type="password" minLength={8} autoComplete="new-password" autoFocus
                  value={revoking.password} onChange={(e) => setRevoking({ ...revoking, password: e.target.value })} />
                <button className="btn danger">{t('Revoke Access')}</button>
              </form>
              : <button type="button" className="link danger" onClick={() => setRevoking({ id: u.id, password: '' })}>{t('Revoke Access')}</button>}</td></tr>)}
        </tbody>
      </table>
      <form className="row user-form" onSubmit={submit}>
        {input('name', { label: 'Name' })}
        {input('login', { label: 'Login' })}
        {input('password', { label: 'Password', type: 'password' })}
        <input aria-label={t('Allowed apps')} placeholder={t('Allowed apps (e.g. crm,sales) — empty = all')} value={form.apps} onChange={(e) => setForm({ ...form, apps: e.target.value })} />
        <input aria-label={t('Allowed companies')} placeholder={t('Allowed company ids (e.g. 1,2) — empty = all')} value={form.companies} onChange={(e) => setForm({ ...form, companies: e.target.value })} />
        <button type="submit" className="btn primary">{t('Add user')}</button>
      </form>
      {error && <div className="alert" role="alert">{error}</div>}
    </>
  );
}

function Companies({ db }) {
  const list = companiesOf(db);
  const mainCurrency = list.find((c) => c.id === 1)?.currency ?? list[0]?.currency ?? CURRENCIES[0];
  const [newCurrency, setNewCurrency] = useState(mainCurrency);
  const [newName, setNewName] = useState('');
  useEffect(() => {
    if (mainCurrency) setNewCurrency(mainCurrency);
  }, [mainCurrency]);
  const add = (e) => {
    e?.preventDefault?.();
    const name = newName.trim() || prompt(t('Company Name'))?.trim();
    if (!name) return;
    const current = getDb();
    const currency = newCurrency || mainCurrency;
    if (current.records['res.company']?.length) {
      const curRec = currency ? ensureCurrencyRecord(current, currency) : null;
      const dbWithCurr = curRec ? curRec.db : current;
      const currencyId = curRec?.id ?? null;
      const created = createCompany(dbWithCurr, { name, ...(currencyId ? { currency_id: currencyId } : {}) });
      commit(created.db);
      setNewName('');
      return;
    }
    const next = [...list, { id: Math.max(...list.map((c) => c.id), 0) + 1, name, currency }];
    commit(updateSettings(current, { companies: next }));
    setNewName('');
  };
  const setCurrencyOf = (id, currency) => commit(getDb().records['res.company']?.length ? setCompanyCurrency(getDb(), id, currency)
    : updateSettings(getDb(), { companies: list.map((c) => (c.id === id ? { ...c, currency } : c)) }));
  return (
    <>
      <h3>{t('Companies')}</h3>
      <table className="list">
        <tbody>
          {list.map((c) => (
            <tr key={c.id}>
              <td>{c.name}</td>
              <td>
                <select aria-label={t('Currency')} value={c.currency} onChange={(e) => setCurrencyOf(c.id, e.target.value)}>
                  {CURRENCIES.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="row user-form" onSubmit={add}>
        <input aria-label={t('Company Name')} placeholder={t('Company Name')} value={newName} onChange={(e) => setNewName(e.target.value)} />
        <select aria-label={t('Currency')} value={newCurrency} onChange={(e) => setNewCurrency(e.target.value)}>
          {CURRENCIES.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
        <button type="submit" className="btn">{t('Add Company')}</button>
      </form>
    </>
  );
}

function Security() {
  const [form, setForm] = useState({ current: '', password: '' });
  const [status, setStatus] = useState(null);
  const run = async (action, done) => {
    try {
      await action();
      setStatus({ ok: true, text: t(done) });
      return true;
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : 'Error' });
      return false;
    }
  };
  const submit = async (e) => {
    e.preventDefault();
    if (await run(() => changePassword(form.current, form.password), 'Password changed; other sessions were signed out')) setForm({ current: '', password: '' });
  };
  return (
    <>
      <h3>{t('Password & Sessions')}</h3>
      <form className="row user-form" onSubmit={submit}>
        <input aria-label={t('Current Password')} placeholder={t('Current Password')} type="password" required autoComplete="current-password" value={form.current} onChange={(e) => setForm({ ...form, current: e.target.value })} />
        <input aria-label={t('New Password')} placeholder={t('New Password')} type="password" required minLength={8} autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        <button className="btn">{t('Change Password')}</button>
      </form>
      <button type="button" className="btn" onClick={() => run(revokeOtherSessions, 'Other sessions were signed out')}>{t('Sign Out Other Sessions')}</button>
      {status && <div className={`alert ${status.ok ? 'info-box' : ''}`} role={status.ok ? 'status' : 'alert'}>{status.text}</div>}
    </>
  );
}

function ApiKeys() {
  const [keys, setKeys] = useState([]);
  const [fresh, setFresh] = useState(null);
  const refresh = () => listKeys().then(setKeys);
  useEffect(() => { refresh(); }, []);
  const add = async () => {
    const name = prompt(t('Key name'), 'Integration');
    if (!name) return;
    setFresh(await createKey(name));
    refresh();
  };
  return (
    <>
      <h3>{t('API Keys')}</h3>
      <p className="muted">{t('Use with')} <code>Authorization: Bearer &lt;key&gt;</code> {t('on')} <code>/api/v1/&lt;model&gt;</code></p>
      <ul>{keys.map((k) => <li key={k.created}>{k.name} · {new Date(k.created).toLocaleDateString()} <button type="button" className="link danger" onClick={() => revokeKey(k.created).then(refresh)}>{t('Revoke')}</button></li>)}</ul>
      {fresh && <div className="alert info-box" role="status">{t('Copy this key now, it will not be shown again')}: <code>{fresh}</code></div>}
      <button type="button" className="btn" onClick={add}>{t('New API Key')}</button>
    </>
  );
}

const ACCOUNTING_LOCK_FIELDS = [
  ['lock_date', 'Global Lock Date', 'Prevent creating, editing or deleting accounting entries on or before this date.'],
  ['sale_lock_date', 'Sales Lock Date', 'Prevent creating or modifying customer invoices and credit notes on or before this date.'],
  ['purchase_lock_date', 'Purchase Lock Date', 'Prevent creating or modifying vendor bills and refunds on or before this date.'],
  ['tax_lock_date', 'Tax Return Lock Date', 'Lock tax-impacting entries up to the submitted tax return period.'],
];

export function SettingRow({ id, label, description, children }) {
  return (
    <div className="field" data-setting={id}>
      <label htmlFor={id}>{t(label)}</label>
      <div className="field-value">
        {children}
        {description && <p className="muted setting-desc">{t(description)}</p>}
      </div>
    </div>
  );
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validate company accounting setting values before passing them to ORM write. */
export function validateCompanySettingWrite(db, company, vals) {
  if (vals.chart_template !== undefined) {
    if (!vals.chart_template || !isValidChartTemplate(vals.chart_template)) {
      return 'Select a valid fiscal localization package';
    }
    if ((company.chart_template ?? null) !== vals.chart_template && hasPostedEntries(db, company.id)) {
      return 'Cannot change the fiscal localization package after accounting entries have been posted.';
    }
  }
  if (vals.invoice_send_by_email !== undefined && typeof vals.invoice_send_by_email !== 'boolean') {
    return 'Default Send by Email setting must be a boolean';
  }
  if (vals.invoice_send_attach_pdf !== undefined && typeof vals.invoice_send_attach_pdf !== 'boolean') {
    return 'Attach Invoice PDF setting must be a boolean';
  }
  if (vals.sign_invoice !== undefined && typeof vals.sign_invoice !== 'boolean') return 'Signature on Invoices setting must be a boolean';
  if (vals.display_invoice_amount_total_words !== undefined && typeof vals.display_invoice_amount_total_words !== 'boolean') {
    return 'Total amount in words setting must be a boolean';
  }
  if (vals.display_invoice_tax_company_currency !== undefined && typeof vals.display_invoice_tax_company_currency !== 'boolean') {
    return 'Taxes in company currency setting must be a boolean';
  }
  if (vals.invoice_pdf_report_id !== undefined && vals.invoice_pdf_report_id !== null && !['invoices', 'invoices_without_payment'].includes(vals.invoice_pdf_report_id)) {
    return 'Select a valid default invoice report';
  }
  if (vals.invoice_mail_template_id !== undefined && vals.invoice_mail_template_id !== null) {
    const tpl = (db.records['mail.template'] ?? []).find((x) => x.id === vals.invoice_mail_template_id);
    if (!tpl || (tpl.model && tpl.model !== 'account.move') || (tpl.company_id && tpl.company_id !== company.id)) {
      return 'Select a valid invoice mail template belonging to this company';
    }
  }
  if (vals.extract_in_invoice_digitalization_mode !== undefined && !['no_send', 'manual_send', 'auto_send'].includes(vals.extract_in_invoice_digitalization_mode)) {
    return 'Select a valid bill digitization mode';
  }
  for (const [field, use, label] of [['account_sale_tax_id', 'sale', 'Default Sales Tax'], ['account_purchase_tax_id', 'purchase', 'Default Purchase Tax']]) {
    if (vals[field] === undefined || vals[field] === null) continue;
    const tax = (db.records['account.tax'] ?? []).find((x) => x.id === vals[field]);
    if (!tax || tax.active === false || tax.type_tax_use !== use || (tax.company_id && tax.company_id !== company.id)) {
      return `${label} must be an active ${use} tax shared with or belonging to this company`;
    }
  }
  if (vals.tax_calculation_rounding_method !== undefined && !['round_per_line', 'round_globally'].includes(vals.tax_calculation_rounding_method)) {
    return 'Select a valid tax rounding method';
  }
  if (vals.account_price_include !== undefined && !['tax_included', 'tax_excluded'].includes(vals.account_price_include)) {
    return 'Select a valid default sales price include setting';
  }
  if (vals.tax_periodicity !== undefined && !['monthly', 'trimester', 'semester', 'year'].includes(vals.tax_periodicity)) {
    return 'Select a valid tax periodicity';
  }
  if (vals.invoice_qr !== undefined && vals.invoice_qr !== null && !['zatca', 'epc'].includes(vals.invoice_qr)) {
    return 'Select a valid payment QR format';
  }
  if (vals.quick_edit_mode !== undefined && vals.quick_edit_mode !== null && vals.quick_edit_mode !== '' && !['out_invoices', 'in_invoices', 'out_and_in_invoices'].includes(vals.quick_edit_mode)) {
    return 'Select a valid quick encoding mode';
  }
  if (vals.account_check_printing_layout !== undefined && vals.account_check_printing_layout !== null && !['none', 'top', 'middle', 'bottom'].includes(vals.account_check_printing_layout)) {
    return 'Select a valid check layout';
  }
  if (vals.account_reports_negative_format !== undefined && vals.account_reports_negative_format !== null && vals.account_reports_negative_format !== '' && !['minus', 'parentheses'].includes(vals.account_reports_negative_format)) {
    return 'Select a valid negative number format';
  }
  if (vals.inventory_valuation !== undefined && !INVENTORY_VALUATION_OPTIONS.some(([key]) => key === vals.inventory_valuation)) return 'Select a valid inventory valuation';
  if (vals.inventory_period !== undefined && !INVENTORY_PERIOD_OPTIONS.some(([key]) => key === vals.inventory_period)) return 'Select a valid inventory period';
  for (const field of ['deferred_revenue_journal_id', 'deferred_expense_journal_id', 'tax_cash_basis_journal_id', 'account_revaluation_journal_id', 'account_tax_return_journal_id', 'automatic_entry_default_journal_id', 'account_stock_journal_id', 'lc_journal_id']) {
    if (vals[field] === undefined || vals[field] === null) continue;
    const journal = (db.records['account.journal'] ?? []).find((x) => x.id === vals[field]);
    if (!journal || journal.active === false || journal.type !== 'general' || (journal.company_id && journal.company_id !== company.id)) {
      return 'Select an active general journal belonging to this company';
    }
  }
  for (const field of ['deferred_revenue_account_id', 'deferred_expense_account_id', 'account_revaluation_expense_provision_account_id', 'account_revaluation_income_provision_account_id', 'withholding_tax_base_account_id', 'account_discount_income_allocation_id', 'account_discount_expense_allocation_id']) {
    if (vals[field] === undefined || vals[field] === null) continue;
    const account = (db.records['account.account'] ?? []).find((x) => x.id === vals[field]);
    if (!account || account.active === false || !accountInCompany(account, company.id)) {
      return 'Select an active account belonging to this company';
    }
  }
  for (const field of ['expense_accrual_account_id', 'revenue_accrual_account_id', 'account_bills_to_receive_id', 'account_billed_not_received_id']) {
    if (vals[field] === undefined || vals[field] === null) continue;
    const account = (db.records['account.account'] ?? []).find((x) => x.id === vals[field]);
    if (!isValidAccrualAccount(account) || !accountInCompany(account, company.id)) {
      return `Select an active balance sheet ${models['res.company']?.fields?.[field]?.label ?? field} belonging to this company`;
    }
  }
  if (vals.default_cash_difference_income_account_id !== undefined && vals.default_cash_difference_income_account_id !== null) {
    const account = (db.records['account.account'] ?? []).find((x) => x.id === vals.default_cash_difference_income_account_id);
    if (!account || account.active === false || !accountInCompany(account, company.id) || !CASH_DIFF_INCOME_TYPES.includes(account.account_type)) {
      return 'Cash Difference Gain Account must be an active income account belonging to this company';
    }
  }
  if (vals.default_cash_difference_expense_account_id !== undefined && vals.default_cash_difference_expense_account_id !== null) {
    const account = (db.records['account.account'] ?? []).find((x) => x.id === vals.default_cash_difference_expense_account_id);
    if (!account || account.active === false || !accountInCompany(account, company.id) || !CASH_DIFF_EXPENSE_TYPES.includes(account.account_type)) {
      return 'Cash Difference Loss Account must be an active expense account belonging to this company';
    }
  }
  if (vals.account_purchase_receipt_fiscal_position_id !== undefined && vals.account_purchase_receipt_fiscal_position_id !== null) {
    const fp = (db.records['account.fiscal.position'] ?? []).find((x) => x.id === vals.account_purchase_receipt_fiscal_position_id);
    if (!fp || fp.active === false || (fp.company_id && fp.company_id !== company.id)) {
      return 'Purchase Receipt Fiscal Position must be an active fiscal position shared with or belonging to this company';
    }
  }
  if (vals.account_return_reminder_day !== undefined && vals.account_return_reminder_day !== null) {
    const day = typeof vals.account_return_reminder_day === 'boolean' ? NaN : Number(vals.account_return_reminder_day);
    if (!Number.isInteger(day) || day < 1 || day > 28) {
      return 'Tax Return Reminder Day must be an integer between 1 and 28';
    }
  }
  for (const field of ['bank_account_code_prefix', 'cash_account_code_prefix', 'transfer_account_code_prefix']) {
    const val = vals[field];
    if (val === undefined || val === null || val === '') continue;
    if (typeof val !== 'string' || !val.trim() || val.trim() !== val || /[^A-Za-z0-9.-]/.test(val)) {
      return 'Account code prefix can only contain alphanumeric characters, dots, and dashes';
    }
  }
  if (vals.batch_payment_sequence_prefix !== undefined && vals.batch_payment_sequence_prefix !== null && vals.batch_payment_sequence_prefix !== '') {
    if (typeof vals.batch_payment_sequence_prefix !== 'string' || !vals.batch_payment_sequence_prefix.trim() || vals.batch_payment_sequence_prefix.trim() !== vals.batch_payment_sequence_prefix) {
      return 'Batch payment sequence prefix cannot be empty or start or end with spaces';
    }
    if (vals.batch_payment_sequence_prefix.length > 30) {
      return 'Batch payment sequence prefix cannot exceed 30 characters';
    }
  }
  for (const [field, label] of [['outstanding_receipts_account_id', 'Outstanding Receipts'], ['outstanding_payments_account_id', 'Outstanding Payments']]) {
    if (vals[field] === undefined || vals[field] === null) continue;
    const account = (db.records['account.account'] ?? []).find((x) => x.id === vals[field]);
    if (!account || account.active === false || account.account_type !== 'asset_current' || account.reconcile !== true || (account.company_id && account.company_id !== company.id)) {
      return `${label} must be an active, reconcilable current-asset account shared with or belonging to this company`;
    }
  }
  for (const field of ['generate_deferred_revenue_entries_method', 'generate_deferred_expense_entries_method']) {
    if (vals[field] !== undefined && vals[field] !== null && !['on_validation', 'manual'].includes(vals[field])) {
      return 'Select a valid deferred entry generation method';
    }
  }
  for (const field of ['deferred_revenue_amount_computation_method', 'deferred_expense_amount_computation_method']) {
    if (vals[field] !== undefined && vals[field] !== null && !['day', 'month', 'full_months'].includes(vals[field])) {
      return 'Select a valid deferred amount computation method';
    }
  }
  for (const field of ['deferred_revenue_periodicity', 'deferred_expense_periodicity']) {
    if (vals[field] !== undefined && vals[field] !== null && !['month', 'year'].includes(vals[field])) {
      return 'Select a valid deferred periodicity';
    }
  }
  for (const dateField of ['tax_start_date', 'lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'hard_lock_date']) {
    if (vals[dateField] !== undefined && vals[dateField] !== null && !DATE_RE.test(vals[dateField])) {
      return 'Enter a valid date';
    }
  }
  if (vals.account_use_credit_limit !== undefined && typeof vals.account_use_credit_limit !== 'boolean') {
    return 'Invalid Sales Credit Limit setting';
  }
  if (vals.account_default_credit_limit !== undefined && vals.account_default_credit_limit !== null) {
    const n = Number(vals.account_default_credit_limit);
    if (!Number.isFinite(n) || n < 0) {
      return 'Default Credit Limit must be non-negative';
    }
  }
  if (vals.horizon_days !== undefined && vals.horizon_days !== null && (!Number.isInteger(vals.horizon_days) || vals.horizon_days < 0)) {
    return 'Replenishment horizon days must be a nonnegative integer';
  }
  if (vals.days_to_purchase !== undefined && vals.days_to_purchase !== null && (!Number.isInteger(vals.days_to_purchase) || vals.days_to_purchase < 0)) {
    return 'Days to purchase must be a nonnegative integer';
  }
  if (vals.security_lead !== undefined && vals.security_lead !== null && (!Number.isInteger(vals.security_lead) || vals.security_lead < 0)) {
    return 'Security lead time must be a nonnegative integer';
  }
  if (vals.annual_inventory_month !== undefined && vals.annual_inventory_month !== null && vals.annual_inventory_month !== '' && !ANNUAL_MONTH_OPTIONS.some(([key]) => key === vals.annual_inventory_month)) {
    return 'Select a valid annual inventory month';
  }
  if (vals.annual_inventory_day !== undefined && vals.annual_inventory_day !== null && (!Number.isInteger(vals.annual_inventory_day) || vals.annual_inventory_day < 0 || vals.annual_inventory_day > 31)) {
    return 'Annual inventory day must be between 0 and 31';
  }
  return null;
}

/** Odoo-ordered Accounting settings blocks editing active res.company fields via the ORM write path. */
function AccountingSection({ db, company, readOnly, onWriteCompany, onInstallChartTemplate, onEnsureTransferAccount }) {
  const [rateError, setRateError] = useState(null);
  const fields = models['res.company']?.fields ?? {};
  const hasField = (name) => Boolean(fields[name]);
  const taxesByUse = (use) => (db.records['account.tax'] ?? [])
    .filter((tax) => tax.active !== false && tax.type_tax_use === use && (!tax.company_id || !company || tax.company_id === company.id));
  const showFiscalLocalization = hasField('chart_template');
  const postedEntriesExist = company ? hasPostedEntries(db, company.id) : false;
  const chartOptions = fields.chart_template?.options ?? CHART_TEMPLATE_OPTIONS;
  const showTaxes = ['account_sale_tax_id', 'account_purchase_tax_id', 'account_price_include', 'tax_calculation_rounding_method', 'tax_exigibility', 'tax_cash_basis_journal_id', 'withholding_tax_base_account_id', 'tax_periodicity', 'tax_start_date', 'account_return_reminder_day', 'account_tax_return_journal_id', 'account_purchase_receipt_fiscal_position_id', 'vat'].some(hasField);
  const cashBasis = cashBasisEnabled(db, company);
  const showCurrencies = hasField('currency_id') || !company;
  const showCustomerPayments = hasField('invoice_qr') || hasField('company_iban');
  const showVendorBills = hasField('three_way_matching') || hasField('autopost_bills') || hasField('extract_in_invoice_digitalization_mode');
  const showFiscalPeriods = ['lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'hard_lock_date', 'audit_trail'].some(hasField);
  const priceIncludeOptions = fields.account_price_include?.options ?? [['tax_included', 'Tax Included'], ['tax_excluded', 'Tax Excluded']];
  const roundingOptions = fields.tax_calculation_rounding_method?.options ?? [['round_per_line', 'Round per Line'], ['round_globally', 'Round Globally']];
  const periodicityOptions = fields.tax_periodicity?.options ?? [['monthly', 'Monthly'], ['trimester', 'Trimester'], ['semester', 'Semester'], ['year', 'Year']];
  const quickEditOptions = fields.quick_edit_mode?.options ?? [['out_invoices', 'Customer Invoices'], ['in_invoices', 'Vendor Bills'], ['out_and_in_invoices', 'Customer Invoices and Vendor Bills']];
  const invoiceMailTemplates = (db.records['mail.template'] ?? [])
    .filter((tpl) => tpl.active !== false && (!tpl.model || tpl.model === 'account.move') && (!tpl.company_id || !company || tpl.company_id === company.id));
  const providers = onlineSyncProviders();
  const providerNames = providers.map((p) => t(p.label)).join(', ') || t('Demo / Sandbox');
  const companyLinks = (db.records['account.online.link'] ?? [])
    .filter((l) => l.active !== false && (!company || (l.company_id ?? 1) === company.id));
  const connectedLinks = companyLinks.filter((l) => l.state === 'connected').length;
  const syncedJournals = (db.records['account.journal'] ?? [])
    .filter((j) => (!company || (j.company_id ?? 1) === company.id) && Boolean(syncableOnlineAccountForJournal(db, j)))
    .length;
  const bankFeedStatus = companyLinks.length > 0
    ? t('{provider} — {connected}/{total} connection(s) connected, {journals} journal(s) synced', { provider: providerNames, connected: connectedLinks, total: companyLinks.length, journals: syncedJournals })
    : t('{provider} — Ready (demo provider, no connections yet)', { provider: providerNames });
  const generalJournals = (db.records['account.journal'] ?? [])
    .filter((j) => j.active !== false && j.type === 'general' && (!j.company_id || !company || j.company_id === company.id));
  const companyFiscalPositions = (db.records['account.fiscal.position'] ?? [])
    .filter((fp) => fp.active !== false && (!fp.company_id || !company || fp.company_id === company.id));
  const companyAccounts = (db.records['account.account'] ?? [])
    .filter((a) => a.active !== false && (!company || accountInCompany(a, company.id)));
  const deferredBlocks = [
    {
      block: 'deferred_revenues',
      title: 'Deferred Revenues',
      journalField: 'deferred_revenue_journal_id',
      journalLabel: 'Deferred Revenue Journal',
      journalDesc: 'Journal used for deferred revenue recognition entries.',
      accountField: 'deferred_revenue_account_id',
      accountLabel: 'Deferred Revenue Account',
      accountDesc: 'Default account where deferred revenues are booked until recognition.',
      generateField: 'generate_deferred_revenue_entries_method',
      generateDesc: 'Choose whether deferred revenue entries are generated on invoice validation or manually in grouped batches.',
      computationField: 'deferred_revenue_amount_computation_method',
      computationDesc: 'Choose how deferred revenue amounts are prorated across recognition periods.',
      periodicityField: 'deferred_revenue_periodicity',
      periodicityDesc: 'Periodicity used for deferred revenue boards and grouped entry generation.',
    },
    {
      block: 'deferred_expenses',
      title: 'Deferred Expenses',
      journalField: 'deferred_expense_journal_id',
      journalLabel: 'Deferred Expense Journal',
      journalDesc: 'Journal used for deferred expense recognition entries.',
      accountField: 'deferred_expense_account_id',
      accountLabel: 'Deferred Expense Account',
      accountDesc: 'Default account where prepaid expenses are booked until recognition.',
      generateField: 'generate_deferred_expense_entries_method',
      generateDesc: 'Choose whether deferred expense entries are generated on bill validation or manually in grouped batches.',
      computationField: 'deferred_expense_amount_computation_method',
      computationDesc: 'Choose how deferred expense amounts are prorated across recognition periods.',
      periodicityField: 'deferred_expense_periodicity',
      periodicityDesc: 'Periodicity used for deferred expense boards and grouped entry generation.',
    },
  ];

  return (
    <section className="settings-accounting" aria-label={t('Accounting')}>
      <h2>{t('Accounting')}</h2>
      <div className="settings-block">
        <label><input type="checkbox" checked={Boolean(company?.group_analytic_accounting)} disabled={readOnly || !company} onChange={(e) => onWriteCompany({ group_analytic_accounting: e.target.checked })} /> {t('Analytic Accounting')}</label>
      </div>

      {showFiscalLocalization && (
        <div className="settings-block" data-block="fiscal_localization">
          <h3>{t('Fiscal Localization')}</h3>
          <SettingRow id="chart_template" label="Localization Package" description="Taxes, fiscal positions, chart of accounts & legal statements for your country">
            <select
              id="chart_template"
              disabled={readOnly || !company || postedEntriesExist}
              value={company?.chart_template ?? ''}
              onChange={(e) => {
                if (e.target.value) onInstallChartTemplate?.(e.target.value);
              }}
            >
              {!company?.chart_template && <option value="">{t('Select a package')}</option>}
              {chartOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
            </select>
            {postedEntriesExist && (
              <p className="muted">
                {t('The fiscal localization package cannot be changed because accounting entries have already been posted for this company.')}
              </p>
            )}
          </SettingRow>
        </div>
      )}

      {showTaxes && (
        <div className="settings-block" data-block="taxes">
          <h3>{t('Taxes')}</h3>
          {[['account_sale_tax_id', 'Default Sales Tax', 'sale', 'Default tax applied automatically to new customer invoice and sales order lines.'],
            ['account_purchase_tax_id', 'Default Purchase Tax', 'purchase', 'Default tax applied automatically to new vendor bill and purchase order lines.']]
            .filter(([key]) => hasField(key))
            .map(([key, label, use, desc]) => (
              <SettingRow key={key} id={key} label={label} description={desc}>
                <select id={key} disabled={readOnly || !company} value={company?.[key] ?? ''} onChange={(e) => onWriteCompany({ [key]: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">{t('None')}</option>
                  {taxesByUse(use).map((tax) => <option key={tax.id} value={tax.id}>{tax.name}</option>)}
                </select>
              </SettingRow>
            ))}
          {hasField('account_price_include') && (
            <SettingRow id="account_price_include" label="Default Sales Price Include" description="Default price-include behaviour for taxes without an explicit override.">
              <select id="account_price_include" disabled={readOnly || !company} value={company?.account_price_include ?? 'tax_excluded'}
                onChange={(e) => onWriteCompany({ account_price_include: e.target.value })}>
                {priceIncludeOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('tax_calculation_rounding_method') && (
            <SettingRow id="tax_calculation_rounding_method" label="Rounding Method" description="Round tax amounts per invoice line or globally per tax group on the document.">
              <select id="tax_calculation_rounding_method" disabled={readOnly || !company} value={company?.tax_calculation_rounding_method ?? 'round_per_line'}
                onChange={(e) => onWriteCompany({ tax_calculation_rounding_method: e.target.value })}>
                {roundingOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('tax_exigibility') && (
            <SettingRow id="tax_exigibility" label="Cash Basis" description="Allow taxes to be configured on a cash basis.">
              <input id="tax_exigibility" type="checkbox" checked={cashBasis} disabled={readOnly || !company}
                onChange={(e) => onWriteCompany({ tax_exigibility: e.target.checked })} />
            </SettingRow>
          )}
          {hasField('tax_cash_basis_journal_id') && (!hasField('tax_exigibility') || cashBasis) && (
            <SettingRow id="tax_cash_basis_journal_id" label="Cash Basis Journal" description="General journal used for cash-basis tax release entries.">
              <select id="tax_cash_basis_journal_id" disabled={readOnly || !company} value={company?.tax_cash_basis_journal_id ?? ''}
                onChange={(e) => onWriteCompany({ tax_cash_basis_journal_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t('None')}</option>
                {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('withholding_tax_base_account_id') && (
            <SettingRow id="withholding_tax_base_account_id" label="Withholding Tax Base" description="Account used for counterpart and base lines when recording withholding taxes on payment.">
              <select id="withholding_tax_base_account_id" disabled={readOnly || !company} value={company?.withholding_tax_base_account_id ?? ''}
                onChange={(e) => onWriteCompany({ withholding_tax_base_account_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t('None')}</option>
                {companyAccounts.filter((a) => !['asset_cash', 'liability_credit_card', 'off_balance'].includes(a.account_type)).map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} ${a.name}` : a.name}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('tax_periodicity') && (
            <SettingRow id="tax_periodicity" label="Tax Periodicity" description="How often periodic tax returns are generated for the company.">
              <select id="tax_periodicity" disabled={readOnly || !company} value={company?.tax_periodicity ?? 'monthly'}
                onChange={(e) => onWriteCompany({ tax_periodicity: e.target.value })}>
                {periodicityOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('tax_start_date') && (
            <SettingRow id="tax_start_date" label="Tax Period Start" description="First date from which periodic tax return periods are scheduled.">
              <input id="tax_start_date" type="date" disabled={readOnly || !company} value={company?.tax_start_date ?? ''}
                onChange={(e) => onWriteCompany({ tax_start_date: e.target.value || null })} />
            </SettingRow>
          )}
          {hasField('account_return_reminder_day') && (
            <SettingRow id="account_return_reminder_day" label="Tax Return Reminder Day" description="Day of the following month (1-28) when tax return deadlines and reminders are due.">
              <input id="account_return_reminder_day" type="number" min="1" max="28" step="1" disabled={readOnly || !company} value={company?.account_return_reminder_day ?? ''}
                onChange={(e) => onWriteCompany({ account_return_reminder_day: e.target.value === '' ? null : Number(e.target.value) })} />
            </SettingRow>
          )}
          {hasField('account_tax_return_journal_id') && (
            <SettingRow id="account_tax_return_journal_id" label="Tax Return Journal" description="General journal used for periodic tax return closing entries.">
              <select id="account_tax_return_journal_id" disabled={readOnly || !company} value={company?.account_tax_return_journal_id ?? ''}
                onChange={(e) => onWriteCompany({ account_tax_return_journal_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t('None')}</option>
                {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('account_purchase_receipt_fiscal_position_id') && (() => {
            const currentFpId = company?.account_purchase_receipt_fiscal_position_id ?? null;
            const inFps = companyFiscalPositions.some((fp) => fp.id === currentFpId);
            const ghostFp = company && currentFpId && !inFps
              ? (db.records['account.fiscal.position'] ?? []).find((fp) => fp.id === currentFpId && (!fp.company_id || fp.company_id === company.id))
              : null;
            return (
              <SettingRow id="account_purchase_receipt_fiscal_position_id" label="Purchase Receipt Fiscal Position" description="Default fiscal position applied automatically to purchase receipts.">
                <select id="account_purchase_receipt_fiscal_position_id" disabled={readOnly || !company} value={ghostFp || inFps ? (currentFpId ?? '') : ''}
                  onChange={(e) => onWriteCompany({ account_purchase_receipt_fiscal_position_id: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">{t('None')}</option>
                  {ghostFp && (
                    <option value={currentFpId} disabled>
                      {ghostFp.name}{ghostFp.active === false ? ` (${t('Archived')})` : ''}
                    </option>
                  )}
                  {companyFiscalPositions.map((fp) => <option key={fp.id} value={fp.id}>{fp.name}</option>)}
                </select>
              </SettingRow>
            );
          })()}
          {hasField('vat') && (
            <SettingRow id="company_vat" label="Company Tax ID" description="Company VAT registration number printed on invoices, tax reports and ZATCA QR codes.">
              <input id="company_vat" disabled={readOnly || !company} value={company?.vat ?? ''}
                onChange={(e) => onWriteCompany({ vat: e.target.value })} />
            </SettingRow>
          )}
        </div>
      )}

      {showCurrencies && (
        <>
          <div className="settings-block" data-block="currencies">
            <h3>{t('Currencies')}</h3>
            <SettingRow id="currency" label="Main Currency" description="The company currency is part of its accounting: amounts are not converted, so it is set on the company record before posting.">
              {company
                ? <span id="currency" className="readonly">{currentCompany(db).currency}</span>
                : (
                  <select id="currency" disabled={readOnly} value={currentCompany(db).currency ?? CURRENCIES[0]} onChange={(e) => {
                    const currency = e.target.value;
                    const curId = db.settings?.current_company_id ?? 1;
                    const companies = (db.settings?.companies ?? []).map((c) => (c.id === curId ? { ...c, currency } : c));
                    commit(updateSettings(getDb(), { currency, ...(db.settings?.companies?.length ? { companies } : {}) }));
                  }}>
                    {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                )}
              <p className="muted setting-links">
                {appOpen(db, getUser(), 'accounting') ? <a href="#/accounting/currencies">{t('Currencies')}</a> : <span>{t('Currencies')}</span>}
                {company && <> {' · '} <a href={`#/open/res.company/${company.id}`}>{t('Open the company')}</a></>}
              </p>
            </SettingRow>
          </div>
          {isServer() && (hasField('currency_provider') || hasField('currency_interval_unit') || hasField('currency_next_execution_date')) && (
            <div className="settings-block">
              {hasField('currency_provider') && (
                <SettingRow id="currency_provider" label="Currency Provider" description="Service used to automatically download exchange rates.">
                  <select id="currency_provider" disabled={readOnly || !company} value={company?.currency_provider ?? 'none'}
                    onChange={(e) => onWriteCompany({ currency_provider: e.target.value })}>
                    <option value="none">{t('None')}</option>
                    <option value="ecb">{t('European Central Bank')}</option>
                  </select>
                </SettingRow>
              )}
              {hasField('currency_interval_unit') && (
                <SettingRow id="currency_interval_unit" label="Currency Interval Unit" description="Frequency of automatic exchange rate updates.">
                  <select id="currency_interval_unit" disabled={readOnly || !company} value={company?.currency_interval_unit ?? 'manually'}
                    onChange={(e) => onWriteCompany({ currency_interval_unit: e.target.value })}>
                    <option value="manually">{t('Manually')}</option>
                    <option value="daily">{t('Daily')}</option>
                    <option value="weekly">{t('Weekly')}</option>
                    <option value="monthly">{t('Monthly')}</option>
                  </select>
                </SettingRow>
              )}
              {hasField('currency_next_execution_date') && (
                <SettingRow id="currency_next_execution_date" label="Next Execution Date" description="Next scheduled execution date for automatic rate update.">
                  <input id="currency_next_execution_date" type="date" disabled={readOnly || !company} value={company?.currency_next_execution_date ?? ''}
                    onChange={(e) => onWriteCompany({ currency_next_execution_date: e.target.value || null })} />
                </SettingRow>
              )}
              {hasField('currency_provider') && (
                <>
                  <div className="row" style={{ marginTop: '8px' }}>
                    <button
                      type="button"
                      id="update_currency_rates"
                      className="btn"
                      disabled={readOnly || !company}
                      onClick={async () => {
                        if (!company) return;
                        setRateError(null);
                        try {
                          const res = await fetch('/api/currency-rates/update', {
                            method: 'POST',
                            credentials: 'same-origin',
                            headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'mizan' },
                            body: JSON.stringify({ company_id: company.id }),
                          });
                          const data = await res.json().catch(() => ({}));
                          if (!res.ok) {
                            setRateError(data.error ? t(data.error) : t('Could not update currency rates'));
                            return;
                          }
                          const { reloadDb } = await import('../store.js');
                          await reloadDb();
                        } catch (err) {
                          setRateError(err instanceof Error ? t(err.message) : t('Could not update currency rates'));
                        }
                      }}
                    >
                      {t('Update Now')}
                    </button>
                  </div>
                  {rateError && <div className="alert" role="alert" style={{ marginTop: '8px' }}>{rateError}</div>}
                </>
              )}
            </div>
          )}
          {hasField('currency_exchange_journal_id') && (
            <div className="settings-block">
              <SettingRow id="currency_exchange_journal_id" label="Exchange Difference Journal" description="Journal used to record realized foreign exchange gains and losses.">
                <select id="currency_exchange_journal_id" disabled={readOnly || !company} value={company?.currency_exchange_journal_id ?? ''}
                  onChange={(e) => onWriteCompany({ currency_exchange_journal_id: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">{t('Default general journal')}</option>
                  {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name || j.code}</option>)}
                </select>
              </SettingRow>
            </div>
          )}
          {['account_revaluation_journal_id', 'account_revaluation_expense_provision_account_id', 'account_revaluation_income_provision_account_id'].some(hasField) && (
            <div className="settings-block">
              <h3>{t('Revaluation')}</h3>
              {[['account_revaluation_journal_id', 'Revaluation Journal', generalJournals, false], ['account_revaluation_expense_provision_account_id', 'Expense Provision Account', companyAccounts, true], ['account_revaluation_income_provision_account_id', 'Income Provision Account', companyAccounts, true]].filter(([field]) => hasField(field)).map(([field, label, choices, isAccount]) => (
                <SettingRow key={field} id={field} label={label} description="Default for currency adjustment entries.">
                  <select id={field} disabled={readOnly || !company} value={company?.[field] ?? ''} onChange={(e) => onWriteCompany({ [field]: e.target.value ? Number(e.target.value) : null })}>
                    <option value="">{t('None')}</option>{choices.map((choice) => <option key={choice.id} value={choice.id}>{isAccount && choice.code ? `${choice.code} ${choice.name}` : choice.name}</option>)}
                  </select>
                </SettingRow>
              ))}
            </div>
          )}
        </>
      )}

      <div className="settings-block" data-block="customer_invoices">
        <h3>{t('Customer Invoices')}</h3>
        <SettingRow id="use_invoice_terms" label="Default Terms & Conditions" description="Terms printed on new customer invoices and credit notes.">
          <input id="use_invoice_terms" type="checkbox" checked={!!company?.use_invoice_terms} disabled={readOnly || !company}
            onChange={(e) => onWriteCompany({ use_invoice_terms: e.target.checked })} />
          {company?.use_invoice_terms && <textarea aria-label={t('Terms and Conditions')} disabled={readOnly || !company} value={company?.invoice_terms ?? ''}
            onChange={(e) => onWriteCompany({ invoice_terms: e.target.value })} />}
        </SettingRow>
        <SettingRow id="incoterm_id" label="Default Incoterm" description="Trade term set on new customer invoices.">
          <select id="incoterm_id" disabled={readOnly || !company} value={company?.incoterm_id ?? ''}
            onChange={(e) => onWriteCompany({ incoterm_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">{t('None')}</option>
            {(db.records['account.incoterm'] ?? []).filter((item) => item.active !== false || item.id === company?.incoterm_id).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </SettingRow>
        <SettingRow id="invoice_cash_rounding_enabled" label="Total Rounding" description="Enable rounding methods for invoice totals.">
          <input id="invoice_cash_rounding_enabled" type="checkbox" checked={invoiceCashRoundingEnabled(db)} disabled={readOnly}
            onChange={(e) => commit(updateSettings(getDb(), { invoice_cash_rounding_enabled: e.target.checked }))} />
          {invoiceCashRoundingEnabled(db) && (appOpen(db, getUser(), 'accounting') ? <a href="#/accounting/cash-roundings">{t('Rounding Methods')}</a> : <span>{t('Rounding Methods')}</span>)}
        </SettingRow>
        {hasField('invoice_send_by_email') && (
          <SettingRow id="invoice_send_by_email" label="Default Send by Email" description="Preselect Email when opening the invoice Send wizard for customers without an explicit sending preference.">
            <input id="invoice_send_by_email" type="checkbox" checked={company?.invoice_send_by_email !== false} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ invoice_send_by_email: e.target.checked })} />
          </SettingRow>
        )}
        {hasField('invoice_send_attach_pdf') && (
          <SettingRow id="invoice_send_attach_pdf" label="Attach Invoice PDF" description="Include the generated invoice PDF attachment by default when sending customer invoices by email.">
            <input id="invoice_send_attach_pdf" type="checkbox" checked={company?.invoice_send_attach_pdf !== false} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ invoice_send_attach_pdf: e.target.checked })} />
          </SettingRow>
        )}
        {hasField('invoice_pdf_report_id') && company?.invoice_send_attach_pdf !== false && (
          <SettingRow id="invoice_pdf_report_id" label="Default Invoice Report" description="Default PDF layout attached when sending customer invoices.">
            <select id="invoice_pdf_report_id" disabled={readOnly || !company} value={company?.invoice_pdf_report_id ?? 'invoices'}
              onChange={(e) => onWriteCompany({ invoice_pdf_report_id: e.target.value })}>
              {(fields.invoice_pdf_report_id?.options ?? INVOICE_PDF_REPORTS).map(([val, label]) => (
                <option key={val} value={val}>{t(label)}</option>
              ))}
            </select>
          </SettingRow>
        )}
        {hasField('invoice_mail_template_id') && (
          <SettingRow id="invoice_mail_template_id" label="Invoice Mail Template" description="Default email template used when sending customer invoices.">
            <select id="invoice_mail_template_id" disabled={readOnly || !company} value={company?.invoice_mail_template_id ?? ''}
              onChange={(e) => onWriteCompany({ invoice_mail_template_id: e.target.value ? Number(e.target.value) : null })}>
              <option value="">{t('Default (Invoice: Sending)')}</option>
              {invoiceMailTemplates.map((tpl) => (
                <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
              ))}
            </select>
          </SettingRow>
        )}
        {hasField('sign_invoice') && (
          <SettingRow id="sign_invoice" label="Signature on Invoices" description="Show the signing employee's signature on customer invoices and credit notes.">
            <input id="sign_invoice" type="checkbox" checked={Boolean(company?.sign_invoice)} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ sign_invoice: e.target.checked })} />
          </SettingRow>
        )}
        {hasField('display_invoice_amount_total_words') && (
          <SettingRow id="display_invoice_amount_total_words" label="Total amount in words" description="Display the total amount spelled out in words on invoice and bill PDFs.">
            <input id="display_invoice_amount_total_words" type="checkbox" checked={Boolean(company?.display_invoice_amount_total_words)} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ display_invoice_amount_total_words: e.target.checked })} />
          </SettingRow>
        )}
        {hasField('display_invoice_tax_company_currency') && (
          <SettingRow id="display_invoice_tax_company_currency" label="Taxes in company currency" description="Display tax amounts converted to company currency on foreign-currency invoice PDFs.">
            <input id="display_invoice_tax_company_currency" type="checkbox" checked={Boolean(company?.display_invoice_tax_company_currency)} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ display_invoice_tax_company_currency: e.target.checked })} />
          </SettingRow>
        )}
          {hasField('account_check_printing_layout') && (
            <SettingRow id="account_check_printing_layout" label="Check Layout" description="Select the layout used when printing checks.">
              <select
                id="account_check_printing_layout"
                disabled={readOnly || !company}
                value={company?.account_check_printing_layout ?? 'top'}
                onChange={(e) => onWriteCompany({ account_check_printing_layout: e.target.value })}
              >
                {(fields.account_check_printing_layout?.options ?? [
                  ['none', 'None'],
                  ['top', 'Check on top'],
                  ['middle', 'Check in middle'],
                  ['bottom', 'Check in bottom'],
                ]).map(([val, label]) => (
                  <option key={val} value={val}>{t(label)}</option>
                ))}
              </select>
            </SettingRow>
          )}
      </div>

      {showCustomerPayments && (
        <div className="settings-block" data-block="customer_payments">
          <h3>{t('Customer Payments')}</h3>
          {hasField('invoice_qr') && (
            <SettingRow id="invoice_qr" label="Payment QR Codes" description="Add a scannable payment QR code to printed customer invoices.">
              <select id="invoice_qr" disabled={readOnly || !company} value={company?.invoice_qr ?? ''} onChange={(e) => onWriteCompany({ invoice_qr: e.target.value || null })}>
                <option value="">{t('None')}</option>
                <option value="zatca">{t('ZATCA phase 1 QR (Saudi)')}</option>
                <option value="epc">{t('SEPA Credit Transfer (EPC)')}</option>
              </select>
              {company?.invoice_qr === 'zatca' && <p className="muted">{t('Prints the phase 1 QR only. ZATCA phase 2 (XML, cryptographic stamp, clearance) and Egypt or UAE e-invoicing are not supported yet.')}</p>}
            </SettingRow>
          )}
          {hasField('company_iban') && (
            <SettingRow id="company_iban" label="Bank Account (IBAN)" description="Company IBAN encoded into SEPA (EPC) payment QR codes on customer invoices.">
              <input id="company_iban" disabled={readOnly || !company} value={company?.company_iban ?? ''}
                onChange={(e) => onWriteCompany({ company_iban: e.target.value })} />
            </SettingRow>
          )}
        </div>
      )}

      <div className="settings-block">
        <SettingRow id="group_warning_sale" label="Sale Warnings" description="Show customer and product warnings on quotations, sales orders, and customer invoices.">
          <input
            id="group_warning_sale"
            type="checkbox"
            checked={db.settings?.group_warning_sale === true}
            disabled={readOnly}
            onChange={(e) => commit(updateSettings(getDb(), { group_warning_sale: e.target.checked }))}
          />
        </SettingRow>
      </div>

      {(hasField('account_use_credit_limit') || hasField('account_default_credit_limit')) && (
        <div className="settings-block" data-block="credit_limit">
          <h3>{t('Credit Limit')}</h3>
          {hasField('account_use_credit_limit') && (
            <SettingRow id="account_use_credit_limit" label="Sales Credit Limit" description="Trigger a warning when creating invoices and sales orders for partners whose total receivable exceeds the credit limit.">
              <input
                id="account_use_credit_limit"
                type="checkbox"
                checked={!!company?.account_use_credit_limit}
                disabled={readOnly || !company}
                onChange={(e) => onWriteCompany({ account_use_credit_limit: e.target.checked })}
              />
            </SettingRow>
          )}
          {hasField('account_default_credit_limit') && !!company?.account_use_credit_limit && (
            <SettingRow id="account_default_credit_limit" label="Default Credit Limit" description="Default credit limit applied to partners without an individual limit.">
              <input
                id="account_default_credit_limit"
                type="number"
                min="0"
                step="any"
                disabled={readOnly || !company}
                value={company?.account_default_credit_limit ?? 0}
                onChange={(e) => onWriteCompany({ account_default_credit_limit: e.target.value === '' ? 0 : Number(e.target.value) })}
              />
            </SettingRow>
          )}
        </div>
      )}

      {showVendorBills && (
        <div className="settings-block" data-block="vendor_bills">
          <h3>{t('Vendor Bills')}</h3>
          {hasField('extract_in_invoice_digitalization_mode') && (
            <SettingRow id="extract_in_invoice_digitalization_mode" label="Bill Digitization" description="Choose whether uploaded vendor bills are digitized automatically, on demand, or not at all.">
              <select id="extract_in_invoice_digitalization_mode" disabled={readOnly || !company} value={company?.extract_in_invoice_digitalization_mode ?? 'auto_send'}
                onChange={(e) => onWriteCompany({ extract_in_invoice_digitalization_mode: e.target.value })}>
                {(fields.extract_in_invoice_digitalization_mode?.options ?? BILL_DIGITIZATION_MODES).map(([val, label]) => (
                  <option key={val} value={val}>{t(label)}</option>
                ))}
              </select>
            </SettingRow>
          )}
          {hasField('autopost_bills') && (
            <SettingRow id="autopost_bills" label="Auto-post bills" description="Automatically post eligible digitized vendor bills.">
              <input id="autopost_bills" type="checkbox" checked={!!company?.autopost_bills} disabled={readOnly || !company}
                onChange={(e) => onWriteCompany({ autopost_bills: e.target.checked })} />
            </SettingRow>
          )}
          {hasField('three_way_matching') && (
            <SettingRow id="three_way_matching" label="Three-Way Matching" description="Verify that vendor bill quantities match the purchase order and receipt before marking bills ready to pay.">
              <input id="three_way_matching" type="checkbox" checked={!!company?.three_way_matching} disabled={readOnly || !company}
                onChange={(e) => onWriteCompany({ three_way_matching: e.target.checked })} />
            </SettingRow>
          )}
          <SettingRow id="group_warning_purchase" label="Vendor Warnings" description="Show vendor warnings on purchase orders and vendor bills.">
            <input id="group_warning_purchase" type="checkbox" checked={db.settings?.group_warning_purchase === true} disabled={readOnly}
              onChange={(e) => { const { checked } = e.target; commit(updateSettings(getDb(), { group_warning_purchase: checked })); }} />
          </SettingRow>
          <SettingRow id="group_send_reminder" label="Receipt Reminder" description="Keep receipt reminder preferences on vendors and purchase orders.">
            <input id="group_send_reminder" type="checkbox" checked={db.settings?.group_send_reminder !== false} disabled={readOnly}
              onChange={(e) => { const { checked } = e.target; commit(updateSettings(getDb(), { group_send_reminder: checked })); }} />
          </SettingRow>
        </div>
      )}

      {hasField('quick_edit_mode') && (
        <div className="settings-block" data-block="quick_encoding">
          <h3>{t('Quick Encoding')}</h3>
          <SettingRow id="quick_edit_mode" label="Quick encoding" description="Enter the tax-included total on draft invoices and bills to prefill new lines with the remaining amount.">
            <select id="quick_edit_mode" disabled={readOnly || !company} value={company?.quick_edit_mode ?? ''}
              onChange={(e) => onWriteCompany({ quick_edit_mode: e.target.value || null })}>
              <option value="">{t('None')}</option>
              {quickEditOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
            </select>
          </SettingRow>
        </div>
      )}

      {hasField('account_reports_negative_format') && (
        <div className="settings-block" data-block="financial_reports">
          <h3>{t('Financial Reports')}</h3>
          <SettingRow
            id="account_reports_negative_format"
            label="Negative Number Format"
            description="Display negative amounts with a minus sign or in parentheses across accounting reports and exports."
          >
            <select
              id="account_reports_negative_format"
              disabled={readOnly || !company}
              value={company?.account_reports_negative_format ?? 'minus'}
              onChange={(e) => onWriteCompany({ account_reports_negative_format: e.target.value || 'minus' })}
            >
              {(fields.account_reports_negative_format?.options ?? [
                ['minus', 'Minus (-1,234.56)'],
                ['parentheses', 'Parentheses ((1,234.56))'],
              ]).map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
            </select>
          </SettingRow>
        </div>
      )}

      {['inventory_valuation', 'inventory_period', 'account_stock_journal_id', 'anglo_saxon_accounting'].some(hasField) && (
        <div className="settings-block" data-block="inventory_valuation">
          <h3>{t('Inventory Valuation')}</h3>
          {hasField('anglo_saxon_accounting') && (
            <SettingRow id="anglo_saxon_accounting" label="Use Anglo-Saxon accounting" description="Recognize the cost of delivered goods when invoicing customers.">
              <input id="anglo_saxon_accounting" type="checkbox" checked={!!company?.anglo_saxon_accounting} disabled={readOnly || !company}
                onChange={(e) => onWriteCompany({ anglo_saxon_accounting: e.target.checked })} />
            </SettingRow>
          )}
          {hasField('inventory_valuation') && (
            <SettingRow id="inventory_valuation" label="Valuation" description="Periodic books the stock value only when the inventory is closed; perpetual books it with every receipt and delivery.">
              <select id="inventory_valuation" disabled={readOnly || !company} value={company?.inventory_valuation ?? 'real_time'}
                onChange={(e) => onWriteCompany({ inventory_valuation: e.target.value })}>
                {INVENTORY_VALUATION_OPTIONS.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('inventory_period') && (
            <SettingRow id="inventory_period" label="Inventory Period" description="How often the periodic inventory is closed automatically; Manual closes only from the Stock Valuation report.">
              <select id="inventory_period" disabled={readOnly || !company} value={company?.inventory_period ?? 'manual'}
                onChange={(e) => onWriteCompany({ inventory_period: e.target.value })}>
                {INVENTORY_PERIOD_OPTIONS.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
              </select>
            </SettingRow>
          )}
          {hasField('account_stock_journal_id') && (
            <SettingRow id="account_stock_journal_id" label="Stock Journal" description="General journal that receives the inventory closing entries.">
              <select id="account_stock_journal_id" disabled={readOnly || !company} value={company?.account_stock_journal_id ?? ''}
                onChange={(e) => onWriteCompany({ account_stock_journal_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">{t('Default general journal')}</option>
                {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name || j.code}</option>)}
              </select>
            </SettingRow>
          )}
        </div>
      )}

      {/** Default Accounts block – rows defined once, rendered with inline selects (no nested component). */
        (() => {
          /** Company currency id from the currency_id FK on the company record. */
          const companyCurrencyId = company?.currency_id ?? null;

          const defaultAccountRows = [
            {
              field: 'income_currency_exchange_account_id',
              label: fields['income_currency_exchange_account_id']?.label ?? 'Currency Exchange Gain Account',
              description: 'Default income account for realized foreign-currency exchange gains.',
              candidateFn: (a) => ['income', 'income_other'].includes(a.account_type),
            },
            {
              field: 'expense_currency_exchange_account_id',
              label: fields['expense_currency_exchange_account_id']?.label ?? 'Currency Exchange Loss Account',
              description: 'Default expense account for realized foreign-currency exchange losses.',
              candidateFn: (a) => ['expense', 'expense_other'].includes(a.account_type),
            },
            {
              field: 'account_journal_suspense_account_id',
              label: fields['account_journal_suspense_account_id']?.label ?? 'Bank Suspense Account',
              description: 'Default suspense account for journals without their own. Set a suspense account on a journal to override it.',
              candidateFn: (a) => ['asset_current', 'liability_current'].includes(a.account_type),
            },
            {
              field: 'outstanding_receipts_account_id',
              label: fields['outstanding_receipts_account_id']?.label ?? 'Outstanding Receipts',
              description: 'Default account for incoming payments before bank reconciliation.',
              candidateFn: (a) => a.account_type === 'asset_current' && a.reconcile === true,
            },
            {
              field: 'outstanding_payments_account_id',
              label: fields['outstanding_payments_account_id']?.label ?? 'Outstanding Payments',
              description: 'Default account for outgoing payments before bank reconciliation.',
              candidateFn: (a) => a.account_type === 'asset_current' && a.reconcile === true,
            },
            {
              field: 'transfer_account_id',
              label: fields['transfer_account_id']?.label ?? 'Internal Transfer Account',
              description: 'Reconcilable current-asset account used as the transit counterpart for internal bank transfers.',
              candidateFn: (a) =>
                a.account_type === 'asset_current' &&
                a.reconcile === true &&
                (!a.currency_id || a.currency_id === companyCurrencyId),
            },
            {
              field: 'income_early_payment_discount_account_id',
              label: fields['income_early_payment_discount_account_id']?.label ?? 'Early Payment Discount Income Account',
              description: 'Account for discounts received on vendor bills.',
              candidateFn: (a) => ['income', 'income_other', 'expense', 'expense_other'].includes(a.account_type),
            },
            {
              field: 'expense_early_payment_discount_account_id',
              label: fields['expense_early_payment_discount_account_id']?.label ?? 'Early Payment Discount Expense Account',
              description: 'Account for discounts granted on customer invoices.',
              candidateFn: (a) => ['income', 'income_other', 'expense', 'expense_other'].includes(a.account_type),
            },
            {
              field: 'account_discount_income_allocation_id',
              label: fields['account_discount_income_allocation_id']?.label ?? 'Discount Income Account',
              description: 'Account receiving early-payment discount allocations on customer invoices when tax reduction is mixed or never.',
              candidateFn: (a) => ['income', 'income_other', 'expense', 'expense_other'].includes(a.account_type),
            },
            {
              field: 'account_discount_expense_allocation_id',
              label: fields['account_discount_expense_allocation_id']?.label ?? 'Discount Expense Account',
              description: 'Account receiving early-payment discount allocations on vendor bills when tax reduction is mixed or never.',
              candidateFn: (a) => ['income', 'income_other', 'expense', 'expense_other'].includes(a.account_type),
            },
            {
              field: 'default_cash_difference_income_account_id',
              label: fields['default_cash_difference_income_account_id']?.label ?? 'Cash Difference Gain Account',
              description: 'Default profit account copied to new cash journals for positive cash count differences.',
              candidateFn: (a) => CASH_DIFF_INCOME_TYPES.includes(a.account_type),
            },
            {
              field: 'default_cash_difference_expense_account_id',
              label: fields['default_cash_difference_expense_account_id']?.label ?? 'Cash Difference Loss Account',
              description: 'Default loss account copied to new cash journals for negative cash count differences.',
              candidateFn: (a) => CASH_DIFF_EXPENSE_TYPES.includes(a.account_type),
            },
            {
              field: 'expense_accrual_account_id',
              label: fields['expense_accrual_account_id']?.label ?? 'Expense Accrual Account',
              description: 'Default balance sheet account preselected for accrued expense cut-off entries.',
              candidateFn: (a) => isValidAccrualAccount(a),
            },
            {
              field: 'revenue_accrual_account_id',
              label: fields['revenue_accrual_account_id']?.label ?? 'Revenue Accrual Account',
              description: 'Default balance sheet account preselected for accrued revenue cut-off entries.',
              candidateFn: (a) => isValidAccrualAccount(a),
            },
            {
              field: 'account_bills_to_receive_id',
              label: fields['account_bills_to_receive_id']?.label ?? 'Bills to Receive Account',
              description: 'Counterpart of purchase accrual entries for what was received but not billed yet, when the product category sets none.',
              candidateFn: (a) => isValidAccrualAccount(a),
            },
            {
              field: 'account_billed_not_received_id',
              label: fields['account_billed_not_received_id']?.label ?? 'Billed Not Received Account',
              description: 'Counterpart of purchase accrual entries for what was billed but not received yet, when the product category sets none.',
              candidateFn: (a) => isValidAccrualAccount(a),
            },
          ].filter(({ field }) => hasField(field));

          if (!defaultAccountRows.length && !hasField('automatic_entry_default_journal_id')) return null;

          const acctLabel = (a) => {
            const code = accountCode(db, a, company?.id);
            return code ? `${code} ${a.name}` : a.name;
          };

          return (
            <div className="settings-block" data-block="default_accounts">
              <h3>{t('Default Accounts')}</h3>
              {defaultAccountRows.map(({ field, label, description, candidateFn }) => {
                const currentId = company?.[field] ?? null;
                const candidates = company ? companyAccounts.filter(candidateFn) : [];
                const inCandidates = candidates.some((a) => a.id === currentId);
                // Show a disabled ghost option only when company exists and the stored account
                // is shared/owned by the company (no foreign-company name exposure).
                const ghostAccount = company && currentId && !inCandidates
                  ? (db.records['account.account'] ?? []).find(
                      (a) => a.id === currentId && accountInCompany(a, company.id)
                    )
                  : null;
                const selectedValue = ghostAccount
                  ? currentId
                  : (currentId && inCandidates
                    ? currentId
                    : (currentId && !ghostAccount ? 'unavailable' : ''));
                return (
                  <SettingRow key={field} id={field} label={label} description={description}>
                    <select
                      id={field}
                      disabled={readOnly || !company}
                      value={selectedValue}
                      onChange={(e) => onWriteCompany({ [field]: e.target.value ? (e.target.value === 'unavailable' ? null : Number(e.target.value)) : null })}
                    >
                      <option value="">{t('None')}</option>
                      {ghostAccount && (
                        <option value={currentId} disabled>
                          {acctLabel(ghostAccount)}{ghostAccount.active === false ? ` (${t('Archived')})` : ` (${t('Current')})`}
                        </option>
                      )}
                      {currentId && !inCandidates && !ghostAccount && (
                        <option value="unavailable" disabled>{t('Unavailable')}</option>
                      )}
                      {candidates.map((a) => (
                        <option key={a.id} value={a.id}>{acctLabel(a)}</option>
                      ))}
                    </select>
                  </SettingRow>
                );
              })}
              {hasField('automatic_entry_default_journal_id') && (
                <SettingRow id="automatic_entry_default_journal_id" label="Automatic Entry Journal" description="Default general journal preselected in automatic cut-off and account transfer wizards.">
                  <select
                    id="automatic_entry_default_journal_id"
                    disabled={readOnly || !company}
                    value={company?.automatic_entry_default_journal_id ?? ''}
                    onChange={(e) => onWriteCompany({ automatic_entry_default_journal_id: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">{t('None')}</option>
                    {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
                  </select>
                </SettingRow>
              )}
          </div>
        );
      })()}

      {/** Bank & Cash block */}
      <div className="settings-block" data-block="bank_cash">
        <h3>{t('Bank & Cash')}</h3>
        {hasField('payments_without_entry') && (
          <SettingRow id="payments_without_entry" label="Payments Without Journal Entry" description="Payments registered without an outstanding account post no journal entry; the bank match of the invoice settles it. Existing outstanding accounts keep booking as before.">
            <input id="payments_without_entry" type="checkbox" checked={!!company?.payments_without_entry} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ payments_without_entry: e.target.checked })} />
          </SettingRow>
        )}
        <SettingRow
          id="bank_feeds"
          label="Bank Feeds"
          description="Synchronize bank statements using the demo bank sync provider or configure feeds per bank journal."
        >
          <span id="bank_feeds" className="readonly">{bankFeedStatus}</span>
          <p className="muted setting-links">
            {appOpen(db, getUser(), 'accounting')
              ? (
                <>
                  <a href="#/accounting/journals?view=list&filter=liquidity">{t('Bank Journals')}</a>
                  {' · '}
                  <a href="#/accounting/online-sync">{t('Online Synchronization')}</a>
                </>
              )
              : (
                <>
                  <span>{t('Bank Journals')}</span>
                  {' · '}
                  <span>{t('Online Synchronization')}</span>
                </>
              )}
          </p>
        </SettingRow>
        {hasField('bank_account_code_prefix') && (
          <SettingRow id="bank_account_code_prefix" label="Bank Account Code Prefix" description="Prefix used when new bank journals automatically create their default liquidity account.">
            <input id="bank_account_code_prefix" type="text" disabled={readOnly || !company} value={company?.bank_account_code_prefix ?? ''}
              onChange={(e) => onWriteCompany({ bank_account_code_prefix: e.target.value.trim() || null })} />
          </SettingRow>
        )}
        {hasField('cash_account_code_prefix') && (
          <SettingRow id="cash_account_code_prefix" label="Cash Account Code Prefix" description="Prefix used when new cash journals automatically create their default liquidity account.">
            <input id="cash_account_code_prefix" type="text" disabled={readOnly || !company} value={company?.cash_account_code_prefix ?? ''}
              onChange={(e) => onWriteCompany({ cash_account_code_prefix: e.target.value.trim() || null })} />
          </SettingRow>
        )}
        {hasField('transfer_account_code_prefix') && (() => {
          const currentTransferAcc = company?.transfer_account_id
            ? (db.records['account.account'] ?? []).find((a) => a.id === company.transfer_account_id)
            : null;
          const hasValidTransfer = Boolean(company && isValidTransferAccount(db, company.id, currentTransferAcc));
          return (
            <SettingRow id="transfer_account_code_prefix" label="Transfer Account Code Prefix" description="Prefix used when creating a new internal transfer account for the company.">
              <div className="row gap-sm" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <input id="transfer_account_code_prefix" type="text" disabled={readOnly || !company} value={company?.transfer_account_code_prefix ?? ''}
                  onChange={(e) => onWriteCompany({ transfer_account_code_prefix: e.target.value.trim() || null })} />
                {hasField('transfer_account_id') && (
                  <button type="button" className="btn sm" id="provision_transfer_account" disabled={readOnly || !company || hasValidTransfer}
                    onClick={() => onEnsureTransferAccount?.()}>{t('Provision Transfer Account')}</button>
                )}
              </div>
            </SettingRow>
          );
        })()}
        {hasField('batch_payment_sequence_prefix') && (
          <SettingRow id="batch_payment_sequence_prefix" label="Batch Payment Sequence Prefix" description="Numbering prefix used when validating new batch payments for this company.">
            <input id="batch_payment_sequence_prefix" type="text" maxLength={30} disabled={readOnly || !company} value={company?.batch_payment_sequence_prefix ?? ''}
              onChange={(e) => onWriteCompany({ batch_payment_sequence_prefix: e.target.value.trim() || null })} />
          </SettingRow>
        )}
      </div>

      {showFiscalPeriods && (
        <div className="settings-block" data-block="fiscal_periods">
          <h3>{t('Fiscal Periods')}</h3>
          {(hasField('fiscalyear_last_day') || hasField('fiscalyear_last_month')) && (
            <SettingRow id="fiscal_year_end" label="Fiscal Year End" description="The last day and month of the fiscal year.">
              <div className="row gap-sm" style={{ display: 'flex', gap: '8px' }}>
                <input
                  id="fiscalyear_last_day"
                  type="number"
                  min="1"
                  max="31"
                  disabled={readOnly || !company}
                  value={company?.fiscalyear_last_day ?? 31}
                  onChange={(e) => onWriteCompany({ fiscalyear_last_day: e.target.value ? Number(e.target.value) : null })}
                />
                <select
                  id="fiscalyear_last_month"
                  disabled={readOnly || !company}
                  value={String(company?.fiscalyear_last_month ?? 12)}
                  onChange={(e) => {
                    const newMonth = Number(e.target.value);
                    const maxDays = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][newMonth] ?? 31;
                    const curDay = company?.fiscalyear_last_day ?? 31;
                    const clampedDay = Math.min(Math.max(1, curDay), maxDays);
                    onWriteCompany({
                      fiscalyear_last_month: newMonth,
                      fiscalyear_last_day: clampedDay,
                    });
                  }}
                >
                  <option value="1">{t('January')}</option>
                  <option value="2">{t('February')}</option>
                  <option value="3">{t('March')}</option>
                  <option value="4">{t('April')}</option>
                  <option value="5">{t('May')}</option>
                  <option value="6">{t('June')}</option>
                  <option value="7">{t('July')}</option>
                  <option value="8">{t('August')}</option>
                  <option value="9">{t('September')}</option>
                  <option value="10">{t('October')}</option>
                  <option value="11">{t('November')}</option>
                  <option value="12">{t('December')}</option>
                </select>
              </div>
            </SettingRow>
          )}
          {ACCOUNTING_LOCK_FIELDS.filter(([key]) => hasField(key)).map(([key, label, desc]) => (
            <SettingRow key={key} id={key} label={label} description={desc}>
              <input id={key} type="date" disabled={readOnly || !company} value={company?.[key] ?? ''}
                onChange={(e) => onWriteCompany({ [key]: e.target.value || null })} />
            </SettingRow>
          ))}
          {hasField('hard_lock_date') && (
            <SettingRow id="hard_lock_date" label="Hard Lock Date" description="Permanent closing date that cannot be moved back or removed once set.">
              <input id="hard_lock_date" type="date" disabled={readOnly || !company} min={company?.hard_lock_date ?? undefined} value={company?.hard_lock_date ?? ''}
                onChange={(e) => company && e.target.value && e.target.value > (company.hard_lock_date ?? '') && confirm(t('The hard lock date cannot be moved back or removed. Continue?')) && onWriteCompany({ hard_lock_date: e.target.value })} />
            </SettingRow>
          )}
          {hasField('audit_trail') && (
            <SettingRow id="audit_trail" label="Restrictive Audit Trail" description="Prevent altering posted entries, logs and sequences once permanently enabled.">
              <input id="audit_trail" type="checkbox" checked={!!company?.audit_trail} disabled={readOnly || !company || !!company?.audit_trail}
                onChange={(e) => company && e.target.checked && confirm(t('The audit trail cannot be disabled once enabled. Continue?')) && onWriteCompany({ audit_trail: true })} />
            </SettingRow>
          )}
        </div>
      )}

      {deferredBlocks.map((cfg) => {
        const showBlock = [cfg.journalField, cfg.accountField, cfg.generateField, cfg.computationField, cfg.periodicityField].some(hasField);
        if (!showBlock) return null;
        const generateOptions = fields[cfg.generateField]?.options ?? [];
        const computationOptions = fields[cfg.computationField]?.options ?? [];
        const deferredPeriodicityOptions = fields[cfg.periodicityField]?.options ?? [];
        return (
          <div key={cfg.block} className="settings-block" data-block={cfg.block}>
            <h3>{t(cfg.title)}</h3>
            {hasField(cfg.journalField) && (
              <SettingRow id={cfg.journalField} label={cfg.journalLabel} description={cfg.journalDesc}>
                <select id={cfg.journalField} disabled={readOnly || !company} value={company?.[cfg.journalField] ?? ''}
                  onChange={(e) => onWriteCompany({ [cfg.journalField]: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">{t('None')}</option>
                  {generalJournals.map((j) => <option key={j.id} value={j.id}>{j.name}</option>)}
                </select>
              </SettingRow>
            )}
            {hasField(cfg.accountField) && (
              <SettingRow id={cfg.accountField} label={cfg.accountLabel} description={cfg.accountDesc}>
                <select id={cfg.accountField} disabled={readOnly || !company} value={company?.[cfg.accountField] ?? ''}
                  onChange={(e) => onWriteCompany({ [cfg.accountField]: e.target.value ? Number(e.target.value) : null })}>
                  <option value="">{t('None')}</option>
                  {companyAccounts.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} ${a.name}` : a.name}</option>)}
                </select>
              </SettingRow>
            )}
            {hasField(cfg.generateField) && (
              <SettingRow id={cfg.generateField} label="Generate Entries" description={cfg.generateDesc}>
                <select id={cfg.generateField} disabled={readOnly || !company} value={company?.[cfg.generateField] ?? ''}
                  onChange={(e) => onWriteCompany({ [cfg.generateField]: e.target.value || null })}>
                  {generateOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
                </select>
              </SettingRow>
            )}
            {hasField(cfg.computationField) && (
              <SettingRow id={cfg.computationField} label="Amount Computation" description={cfg.computationDesc}>
                <select id={cfg.computationField} disabled={readOnly || !company} value={company?.[cfg.computationField] ?? ''}
                  onChange={(e) => onWriteCompany({ [cfg.computationField]: e.target.value || null })}>
                  {computationOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
                </select>
              </SettingRow>
            )}
            {hasField(cfg.periodicityField) && (
              <SettingRow id={cfg.periodicityField} label="Periodicity" description={cfg.periodicityDesc}>
                <select id={cfg.periodicityField} disabled={readOnly || !company} value={company?.[cfg.periodicityField] ?? ''}
                  onChange={(e) => onWriteCompany({ [cfg.periodicityField]: e.target.value || null })}>
                  {deferredPeriodicityOptions.map(([val, label]) => <option key={val} value={val}>{t(label)}</option>)}
                </select>
              </SettingRow>
            )}
          </div>
        );
      })}
      {hasField('account_storno') && (
        <div className="settings-block" data-block="storno">
          <h3>{t('Storno Accounting')}</h3>
          <SettingRow id="account_storno" label="Storno accounting" description="Use negative numbers to reverse original entries">
            <input id="account_storno" type="checkbox" checked={!!company?.account_storno} disabled={readOnly || !company}
              onChange={(e) => onWriteCompany({ account_storno: e.target.checked })} />
          </SettingRow>
        </div>
      )}
    </section>
  );
}

/** Purchase settings kept on the company, as Odoo's res.config.settings shows them: approval levels and locking. */
// Odoo Sales settings: what new quotations and templates ask of the customer, and how long they stay valid.
function SalesSection({ company, readOnly, onWriteCompany }) {
  const disabled = readOnly || !company;
  const number = (value) => (value === '' ? 0 : Number(value));
  return (
    <section className="settings-sales" aria-label={t('Sales')}>
      <h2>{t('Sales')}</h2>
      <div className="settings-block" data-block="quotations">
        <h3>{t('Quotations')}</h3>
        <SettingRow id="portal_confirmation_sign" label="Online Signature" description="Request an online signature to confirm quotations">
          <input id="portal_confirmation_sign" type="checkbox" checked={!!company?.portal_confirmation_sign} disabled={disabled}
            onChange={(e) => onWriteCompany({ portal_confirmation_sign: e.target.checked })} />
        </SettingRow>
        <SettingRow id="portal_confirmation_pay" label="Online Payment" description="Request an online payment to confirm quotations">
          <input id="portal_confirmation_pay" type="checkbox" checked={!!company?.portal_confirmation_pay} disabled={disabled}
            onChange={(e) => onWriteCompany({ portal_confirmation_pay: e.target.checked, ...(e.target.checked && !company.prepayment_percent ? { prepayment_percent: 100 } : {}) })} />
        </SettingRow>
        {company?.portal_confirmation_pay && (
          <SettingRow id="prepayment_percent" label="Prepayment %" description="Share of the total the customer pays to confirm the quotation">
            <input id="prepayment_percent" type="number" min="0" max="100" step="any" disabled={disabled}
              value={company.prepayment_percent ?? 100} onChange={(e) => onWriteCompany({ prepayment_percent: number(e.target.value) })} />
          </SettingRow>
        )}
        <SettingRow id="quotation_validity_days" label="Default Quotation Validity" description="Days a new quotation stays valid. 0 means it never expires.">
          <input id="quotation_validity_days" type="number" min="0" step="1" disabled={disabled}
            value={company?.quotation_validity_days ?? 30} onChange={(e) => onWriteCompany({ quotation_validity_days: number(e.target.value) })} />
        </SettingRow>
      </div>
    </section>
  );
}

function PurchaseSection({ company, readOnly, onWriteCompany }) {
  const fields = models['res.company']?.fields ?? {};
  if (!fields.po_double_validation || !fields.po_lock) return null;
  const twoStep = company?.po_double_validation === 'two_step';
  return (
    <section className="settings-purchase" aria-label={t('Purchase')}>
      <h2>{t('Purchase')}</h2>
      <div className="settings-block" data-block="purchase_orders">
        <h3>{t('Orders')}</h3>
        <SettingRow id="po_order_approval" label="Purchase Order Approval" description="Request managers to approve orders above a minimum amount">
          <input id="po_order_approval" type="checkbox" checked={twoStep} disabled={readOnly || !company}
            onChange={(e) => onWriteCompany({ po_double_validation: e.target.checked ? 'two_step' : 'one_step' })} />
        </SettingRow>
        {twoStep && (
          <SettingRow id="po_double_validation_amount" label="Minimum Amount" description="Minimum amount for which a double validation is required">
            <input id="po_double_validation_amount" type="number" min="0" step="any" disabled={readOnly || !company}
              value={company?.po_double_validation_amount ?? 5000}
              onChange={(e) => onWriteCompany({ po_double_validation_amount: e.target.value === '' ? 0 : Number(e.target.value) })} />
          </SettingRow>
        )}
        <SettingRow id="lock_confirmed_po" label="Lock Confirmed Orders" description="Automatically lock confirmed orders to prevent editing">
          <input id="lock_confirmed_po" type="checkbox" checked={company?.po_lock === 'lock'} disabled={readOnly || !company}
            onChange={(e) => onWriteCompany({ po_lock: e.target.checked ? 'lock' : 'edit' })} />
        </SettingRow>
      </div>
    </section>
  );
}

export function Settings({ leaf } = {}) {
  const db = useDb();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  // An app's Configuration > Settings entry opens the shared page at that app's block (e.g. Purchase: vendor bills).
  useEffect(() => {
    if (leaf?.block) document.querySelector(`.settings-block[data-block="${leaf.block}"]`)?.scrollIntoView?.({ block: 'start' });
  }, [leaf?.block]);
  const company = (db.records['res.company'] ?? []).find((c) => c.id === currentCompany(db).id);
  const total = Object.values(db.records).reduce((s, recs) => s + recs.length, 0);
  // The server keeps company-wide settings for administrators; others see them read-only instead of edits that vanish.
  const readOnly = isServer() && !getUser()?.isAdmin;

  // On a server the backup is the server's full database (admins only); the browser copy may be filtered.
  const download = () => {
    const a = document.createElement('a');
    a.href = isServer() ? '/api/backup' : URL.createObjectURL(new Blob([JSON.stringify(getDb(), null, 2)], { type: 'application/json' }));
    a.download = `mizan-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    if (!isServer()) URL.revokeObjectURL(a.href);
  };
  const restore = async (file) => {
    setStatus(null);
    setError(null);
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      setError(t('Invalid backup file.'));
      return;
    }
    if (!isServer()) {
      if (!isDb(data)) { setError(t('Invalid backup file.')); return; }
      if (confirm(t('Replace all data in this browser with the backup?'))) { commit(migrate(data)); setStatus(t('Backup restored.')); }
      return;
    }
    try {
      // Ask the server what would change, then require a typed confirmation before anything is replaced.
      const plan = await restoreBackup(data);
      const typed = prompt(`${t('Restoring replaces all data for every user.')}\n${t('Now')}: ${plan.current} · ${t('Backup')}: ${plan.restored} (${t('removed')}: ${plan.removed}, ${t('added')}: ${plan.added}, ${t('changed')}: ${plan.changed})\n${t('Messages')}: ${plan.messages.current} → ${plan.messages.restored} · ${t('Settings')}: ${plan.settingsChanged ? t('replaced') : t('unchanged')}\n${t('Type RESTORE to continue.')}`);
      if (typed !== 'RESTORE') return;
      await restoreBackup(data, 'RESTORE');
      setStatus(t('Backup restored.'));
    } catch (e) {
      setError(`${t('Backup not restored')}: ${e.message}`);
    }
  };
  const canReplaceData = !isServer() || getUser()?.isAdmin;
  const writeStateRef = useRef({ seq: 0, failedGen: null, minSeq: 0 });
  const commitCompanyChange = (vals, produceNextDb) => {
    if (!company) return;
    const currentDb = getDb();
    const validationError = validateCompanySettingWrite(currentDb, company, vals);
    if (validationError) { setError(t(validationError)); return; }
    try {
      const seq = ++writeStateRef.current.seq;
      if (writeStateRef.current.failedGen !== null) {
        writeStateRef.current.minSeq = seq;
        writeStateRef.current.failedGen = null;
      }
      setError(null);
      commit(produceNextDb(currentDb), { quiet: true })?.then?.((r) => {
        if (!r || r.ok || seq < writeStateRef.current.minSeq) return;
        writeStateRef.current.failedGen = r.generation ?? null;
        const reason = r.cause ?? r.error;
        if (!reason) return;
        setError(withRollbackNotice(reason, { subsequentSkipped: Boolean(r.skipped) }));
      });
    } catch (e) {
      setError(t(e.message));
    }
  };
  const writeCompany = (vals) => commitCompanyChange(vals, (currentDb) => write(currentDb, 'res.company', company.id, vals));
  const installChart = (template) => commitCompanyChange(
    { chart_template: template },
    (currentDb) => installCompanyChartTemplate(currentDb, company.id, template).db,
  );
  const provisionTransferAccount = () => commitCompanyChange(
    {},
    (currentDb) => ensureTransferAccount(currentDb, company.id).db,
  );

  return (
    <main className="action settings">
      <div className="control-panel"><h1 className="cp-title">{t('General Settings')}</h1></div>
      <section className="sheet settings-sheet">
        {error && (
          <div className="alert settings-alert" role="alert">
            <span>{error}</span>
            <button type="button" className="settings-alert-close" aria-label={t('Close')} onClick={() => setError(null)}>×</button>
          </div>
        )}
        {readOnly && <p className="muted">{t('Only administrators can change company settings.')}</p>}
        <div className="field">
          <label htmlFor="company">{t('Company Name')}</label>
          <div className="field-value">
            {/* One source of truth: the current company record, which the navbar, documents and QR codes all read. */}
            {company
              ? <input id="company" disabled={readOnly} key={company.id} defaultValue={company.name}
                  onBlur={(e) => { const name = e.target.value.trim(); if (!name) e.target.value = company.name; else if (name !== company.name) commit(renameCompany(getDb(), company.id, name)); }} />
              : <input id="company" disabled={readOnly} value={currentCompany(db).name} onChange={(e) => {
                  const name = e.target.value;
                  const curId = db.settings?.current_company_id ?? 1;
                  const companies = (db.settings?.companies ?? []).map((c) => (c.id === curId ? { ...c, name } : c));
                  commit(updateSettings(getDb(), { company: name, ...(db.settings?.companies?.length ? { companies } : {}) }));
                }} />}
          </div>
        </div>
        <div className="field">
          <label htmlFor="theme">{t('Theme')}</label>
          <div className="field-value">
            <select id="theme" value={theme} onChange={(e) => setTheme(e.target.value)}>
              <option value="auto">{t('Auto')}</option>
              <option value="light">{t('Light')}</option>
              <option value="dark">{t('Dark')}</option>
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="lang">{t('Language')}</label>
          <div className="field-value">
            <select id="lang" value={lang} onChange={(e) => setLang(e.target.value)}>
              {LANGUAGES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
            </select>
          </div>
        </div>
        <AccountingSection db={db} company={company} readOnly={readOnly} onWriteCompany={writeCompany} onInstallChartTemplate={installChart} onEnsureTransferAccount={provisionTransferAccount} />
        <SalesSection company={company} readOnly={readOnly} onWriteCompany={writeCompany} />
        <PurchaseSection company={company} readOnly={readOnly} onWriteCompany={writeCompany} />
        <InventorySection db={db} company={company} readOnly={readOnly} onWriteCompany={writeCompany} onError={setError} />
        <h3>{t('Data')}</h3>
        <p className="muted">{t('Records stored')}: {total}</p>
        <div className="row">
          {canReplaceData && <button type="button" className="btn" onClick={download}>⬇ {t('Download backup')}</button>}
          {canReplaceData && (
            <label className="btn">
              ⬆ {t('Restore backup')}
              <input type="file" accept="application/json" hidden onChange={(e) => { const f = e.target.files[0]; e.target.value = ''; if (f) restore(f); }} />
            </label>
          )}
          {(!isServer() || getUser()?.canReset) && <button type="button" className="btn danger" onClick={() => { if (prompt(t('This deletes all data and loads the demo database. Type RESET to continue.')) === 'RESET') resetDemo(); }}>
            {t('Reset demo')}
          </button>}
        </div>
        {status && <p role="status">{status}</p>}
        {!isServer() && <p className="muted">{t('Browser-only demo mode: data is stored in this browser.')}</p>}
        {(!isServer() || getUser()?.isAdmin) && <Companies db={db} />}
        {isServer() && getUser()?.isAdmin && <Users />}
        {isServer() && <Security />}
        {isServer() && <ApiKeys />}
        {isServer() && <p><button type="button" className="btn" onClick={logout}>{t('Log out')}</button></p>}
      </section>
    </main>
  );
}
