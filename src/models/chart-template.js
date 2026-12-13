import { accountCode, accountInCompany, codeForUniqueness } from './account-company.js';
import { create, read, write } from '../orm.js';
import { CHART, JOURNALS, isLiquidityJournal, nextPrefixedAccountCode } from './ledger.js';
import { defaultCashFlowActivity } from './reports.js';
import { ensurePaymentMethods } from './paymentmethod.js';
import { countryIdFor } from './country.js';
import { ensureIndirectCashFlowTags, indirectTagIdsByName } from './cashFlowIndirect.js';
import { UAE_EMIRATES, UAE_GRID_NAMES, UAE_TAX_SPECS, uaeEmirateTaxName, uaeGrid } from './uaeTaxes.js';

export const CHART_TEMPLATE_OPTIONS = [
  ['eg', 'Egypt (Standard)'],
  ['sa', 'Saudi Arabia (ZATCA)'],
  ['ae', 'United Arab Emirates'],
  ['generic_coa', 'Generic Chart of Accounts'],
];

// Egyptian Tax Authority codes of the Egyptian sales taxes: VAT on general item sales, and zero-rated exports.
const ETA_GENERAL = { eta_tax_type: 'T1', eta_sub_type: 'V009' };
const ETA_EXPORT = { eta_tax_type: 'T1', eta_sub_type: 'V001' };
const ETA_STAMP = { eta_tax_type: 'T6', eta_sub_type: 'ST02' };

const CHART_TEMPLATE_CONFIG = {
  eg: {
    countryCode: 'EG',
    vatRate: 14,
    vatSaleName: 'VAT 14%',
    vatPurchaseName: 'VAT 14%',
    taxReturnTemplate: 'eg_vat',
    includeStamp: true,
    includeWithholding: true,
  },
  sa: {
    countryCode: 'SA',
    vatRate: 15,
    vatSaleName: 'VAT 15%',
    vatPurchaseName: 'VAT 15%',
    taxReturnTemplate: 'sa_vat',
    invoiceQr: 'zatca',
    includeStamp: false,
  },
  ae: {
    countryCode: 'AE',
    vatRate: 5,
    vatSaleName: '5% DU',
    vatPurchaseName: '5%',
    taxReturnTemplate: 'ae_vat',
    includeStamp: false,
    currencyCode: 'AED',
    uae: true,
  },
  generic_coa: {
    countryCode: null,
    vatRate: 15,
    vatSaleName: 'Sales Tax 15%',
    vatPurchaseName: 'Purchase Tax 15%',
    taxReturnTemplate: 'generic',
    includeStamp: false,
  },
};

export const isValidChartTemplate = (code) => Object.hasOwn(CHART_TEMPLATE_CONFIG, code);

/** The package's own currency, activated when needed (Odoo sets it when a chart loads on a company without entries). */
export function templateCurrency(db, template) {
  const code = CHART_TEMPLATE_CONFIG[template]?.currencyCode;
  const currency = code && (db.records['res.currency'] ?? []).find((c) => c.name === code);
  if (!currency) return { db, id: null };
  return { db: currency.active === false ? write(db, 'res.currency', currency.id, { active: true }) : db, id: currency.id };
}

function templateTaxSpecs(template) {
  const cfg = CHART_TEMPLATE_CONFIG[template];
  if (!cfg) return [];
  if (cfg.uae) return UAE_TAX_SPECS.map(({ name, type_tax_use }) => ({ name, type_tax_use }));
  const specs = [
    { name: cfg.vatSaleName, type_tax_use: 'sale' },
    { name: cfg.vatPurchaseName, type_tax_use: 'purchase' },
    { name: '0% Exports', type_tax_use: 'sale' },
    { name: '0% Imports', type_tax_use: 'purchase' },
  ];
  if (template !== 'generic_coa') {
    specs.push(
      { name: `VAT ${cfg.vatRate}% Included`, type_tax_use: 'sale' },
      { name: `VAT ${cfg.vatRate}% (Cash Basis)`, type_tax_use: 'sale' },
    );
  }
  if (cfg.includeStamp) {
    specs.push({ name: 'Stamp Duty', type_tax_use: 'sale' });
  }
  if (cfg.includeWithholding) {
    specs.push(
      { name: '1% WH C D', type_tax_use: 'purchase' },
      { name: '3% WH S D', type_tax_use: 'purchase' },
      { name: '5% WH CB D', type_tax_use: 'purchase' },
    );
  }
  return specs;
}

/** Verify a company chart_template transition matches an installed package configuration. */
export function chartTemplateInvariantError(db, rec, before) {
  if (!before || (before.chart_template ?? null) === (rec.chart_template ?? null)) return null;
  const cfg = CHART_TEMPLATE_CONFIG[rec.chart_template];
  if (!cfg) return 'Select a valid fiscal localization package';
  if (rec.tax_return_template !== cfg.taxReturnTemplate) {
    return 'Changing the fiscal localization package must install the package tax return template';
  }
  const saleTax = rec.account_sale_tax_id ? read(db, 'account.tax', rec.account_sale_tax_id) : null;
  // The UAE package defaults to the company emirate's sales tax.
  const saleName = cfg.uae ? uaeDefaultSaleTaxName(db, rec, cfg) : cfg.vatSaleName;
  if (!saleTax || saleTax.active === false || saleTax.type_tax_use !== 'sale' || saleTax.name !== saleName
    || (rec.id != null && saleTax.company_id != null && saleTax.company_id !== rec.id)) {
    return 'Changing the fiscal localization package must install the package sales tax';
  }
  const purchaseTax = rec.account_purchase_tax_id ? read(db, 'account.tax', rec.account_purchase_tax_id) : null;
  if (!purchaseTax || purchaseTax.active === false || purchaseTax.type_tax_use !== 'purchase' || purchaseTax.name !== cfg.vatPurchaseName) {
    return 'Changing the fiscal localization package must install the package purchase tax';
  }
  return null;
}

/** True when `companyId` already has at least one active posted journal entry. */
export function hasPostedEntries(db, companyId) {
  return Boolean((db?.records?.['account.move'] ?? []).some(
    (m) => m.active !== false && m.state === 'posted' && (m.company_id ?? 1) === companyId,
  ));
}

const INDIRECT_CHART_TAGS = {
  '680000': ['Adjustment - Depreciation and amortization'],
  '450300': ['Adjustment - PPE Sale'],
  '690300': ['Adjustment - PPE Sale'],
  '690400': ['Adjustment - Net Financial Result', 'Operating - Interest Paid'],
  '121000': ['Working Capital - Trade Receivable'],
  '132000': ['Working Capital - Other Receivable'],
  '131100': ['Working Capital - Other Receivable'],
  '211000': ['Working Capital - Trade Payable'],
  '230000': ['Working Capital - Other Payable'],
  '230100': ['Working Capital - Other Payable'],
  '240000': ['Working Capital - Other Payable'],
  '250100': ['Working Capital - Other Payable'],
  '251100': ['Working Capital - Other Payable'],
  '110200': ['Working Capital - Other Payable'],
  '110100': ['Working Capital - Inventory'],
  '212000': ['Working Capital - Deferred Revenue'],
  '151000': ['Investment - PPE Purchase'],
  '301000': ['Financing - Share Issuance'],
  '260000': ['Financing - Borrowings Short Term'],
};

/**
 * Install the chart-of-accounts template (accounts, journals, tax groups, taxes,
 * fiscal positions, and payment terms) on `companyId`.
 * When `legacy` is true, reproduces the exact initial seed data for company 1.
 */
export function installChartTemplate(db, companyId = 1, { legacy = false, includeChart = true, includeTerms = true, template = 'eg', previousTemplate = undefined, bankCodePrefix = null, cashCodePrefix = null } = {}) {
  if (!isValidChartTemplate(template)) throw new Error('Select a valid fiscal localization package');
  const cfg = CHART_TEMPLATE_CONFIG[template];
  const scopedModels = new Set(['account.account', 'account.journal', 'account.tax', 'account.tax.group', 'account.fiscal.position', 'account.payment.term']);
  const add = (model, vals) => {
    const res = create(db, model, legacy ? vals : { ...vals, ...(scopedModels.has(model) ? { company_id: companyId } : {}) });
    db = res.db;
    return res.id;
  };

  let installedAccountIds = {};
  let installedByCode = {};
  let companyJournals = {};
  let demoBankJournal = null;
  let vatSale = null;
  let vatPurchase = null;
  let domesticFpId = null;

  if (includeChart) {
    const ensureTag = (name, cash_flow_activity) => {
      if (!legacy) {
        const existing = (db.records['account.account.tag'] ?? []).find((tag) => tag.name === name && tag.cash_flow_activity === cash_flow_activity);
        if (existing) return existing.id;
      }
      return add('account.account.tag', { name, cash_flow_activity });
    };
    const cashFlowTags = {
      operating: ensureTag('Operating Activities', 'operating'),
      investing: ensureTag('Investing Activities', 'investing'),
      financing: ensureTag('Financing Activities', 'financing'),
    };
    db = ensureIndirectCashFlowTags(db);
    const indirectTagsByName = indirectTagIdsByName(db);
    // The demo chart tags loans payable as financing explicitly; every other account follows its type.
    const chartActivity = { '260000': 'financing' };
    const chartCodes = new Set(CHART.map(([c]) => c));
    const createdInRun = new Set();
    const createdIdsInRun = new Set();
    const liquidityJournalByCode = new Map(
      JOURNALS.filter((j) => j.account && isLiquidityJournal(j)).map((j) => [j.account, j.code]),
    );
    CHART.forEach(([code, name, account_type, key]) => {
      const customPrefix = !legacy && key === 'liquidity_bank' && bankCodePrefix
        ? String(bankCodePrefix).trim()
        : !legacy && key === 'liquidity_cash' && cashCodePrefix
          ? String(cashCodePrefix).trim()
          : '';
      let existing = !legacy
        ? (db.records['account.account'] ?? []).find((a) => (
            !createdIdsInRun.has(a.id)
            && a.account_type === account_type
            && (codeForUniqueness(db, a, companyId) ?? accountCode(db, a, companyId)) === code
            && accountInCompany(a, companyId, { allowShared: false })
          ))
        : null;
      if (!existing && !legacy && (key === 'liquidity_bank' || key === 'liquidity_cash')) {
        const tplJournalCode = liquidityJournalByCode.get(code);
        const tplJournal = tplJournalCode
          ? (db.records['account.journal'] ?? []).find((j) => j.code === tplJournalCode && j.company_id === companyId)
          : null;
        const linked = tplJournal?.default_account_id ? read(db, 'account.account', tplJournal.default_account_id) : null;
        if (linked && !createdIdsInRun.has(linked.id) && linked.account_type === account_type && accountInCompany(linked, companyId, { allowShared: false })) {
          existing = linked;
        }
      }
      let resolvedCode = code;
      if (!existing && customPrefix) {
        const reserved = new Set([...chartCodes, '302000', '101405', ...createdInRun]);
        reserved.delete(code);
        resolvedCode = nextPrefixedAccountCode(db, companyId, customPrefix, reserved);
      }
      const indirectIds = (INDIRECT_CHART_TAGS[code] ?? []).flatMap((tagName) => indirectTagsByName.get(tagName) ?? []);
      const id = existing ? existing.id : add('account.account', {
        code: resolvedCode, name, account_type,
        ...(account_type === 'asset_fixed' ? { create_asset: 'draft' } : {}),
        // The outstanding receipts/payments accounts back the company control fields that must be reconcilable;
        // a company created from the template also gets a reconcilable bank suspense account.
        reconcile: ['asset_receivable', 'liability_payable'].includes(account_type)
          || ['101402', '101403'].includes(code)
          || (!legacy && code === '101404'),
        tag_ids: [cashFlowTags[chartActivity[code] ?? defaultCashFlowActivity(account_type)], ...indirectIds],
      });
      if (!existing) {
        createdInRun.add(resolvedCode);
        createdIdsInRun.add(id);
      }
      installedByCode[code] = id;
      if (key) installedAccountIds[key] = id;
    });
    db = ensurePaymentMethods(db);
    demoBankJournal = !legacy
      ? ((db.records['account.journal'] ?? []).find((j) => j.company_id === companyId && j.default_for_payments === true)?.id ?? null)
      : null;
    const usedPrefixes = !legacy
      ? new Set((db.records['account.journal'] ?? [])
          .filter((j) => !j.company_id || !companyId || j.company_id === companyId)
          .flatMap((j) => [j.invoice_sequence_prefix, ...(j.refund_sequence ? [j.refund_sequence_prefix] : [])])
          .filter(Boolean))
      : new Set();
    const uniquePrefix = (base) => {
      if (!base || legacy || !usedPrefixes.has(base)) return base;
      const stem = base.endsWith('/') ? base.slice(0, -1) : base;
      const slash = base.endsWith('/') ? '/' : '';
      let candidate = `${stem}-${companyId}${slash}`;
      let n = 2;
      while (usedPrefixes.has(candidate)) {
        candidate = `${stem}-${companyId}-${n}${slash}`;
        n += 1;
      }
      return candidate;
    };
    JOURNALS.forEach((journal, idx) => {
      const existing = !legacy && (db.records['account.journal'] ?? []).find((j) => j.code === journal.code && j.company_id === companyId);
      const wantsDefaultPayment = journal.default_for_payments === true;
      const isDefaultPayment = wantsDefaultPayment && (legacy || !demoBankJournal);
      const invoicePrefix = existing ? null : uniquePrefix(journal.invoice_sequence_prefix);
      if (invoicePrefix) usedPrefixes.add(invoicePrefix);
      const refundPrefix = existing ? null : uniquePrefix(journal.refund_sequence_prefix);
      if (!existing && journal.refund_sequence && refundPrefix) usedPrefixes.add(refundPrefix);
      const id = existing ? existing.id : add('account.journal', {
        code: journal.code, name: journal.name, type: journal.type,
        sequence: (idx + 1) * 10, active: true,
        default_account_id: journal.account ? installedByCode[journal.account] : null,
        ...(isLiquidityJournal(journal) ? { company_id: companyId } : {}),
        ...(['bank', 'cash', 'credit'].includes(journal.type) ? { suspense_account_id: installedByCode['101404'] } : {}),
        ...(journal.type === 'cash' ? { profit_account_id: installedByCode['450000'], loss_account_id: installedByCode['690000'] } : {}),
        default_for_payments: isDefaultPayment,
        ...(journal.refund_sequence != null ? { refund_sequence: journal.refund_sequence } : {}),
        ...(journal.payment_sequence != null ? { payment_sequence: journal.payment_sequence } : {}),
        ...(journal.bank_statements_source ? { bank_statements_source: journal.bank_statements_source } : {}),
        ...(journal.sepa_pain_version ? { sepa_pain_version: journal.sepa_pain_version } : {}),
        ...(journal.invoice_reference_type ? { invoice_reference_type: journal.invoice_reference_type } : {}),
        ...(journal.invoice_reference_model ? { invoice_reference_model: journal.invoice_reference_model } : {}),
        ...(invoicePrefix ? { invoice_sequence_prefix: invoicePrefix } : {}),
        ...(journal.invoice_sequence_next_number != null ? { invoice_sequence_next_number: journal.invoice_sequence_next_number } : {}),
        ...(refundPrefix ? { refund_sequence_prefix: refundPrefix } : {}),
        ...(journal.refund_sequence_next_number != null ? { refund_sequence_next_number: journal.refund_sequence_next_number } : {}),
      });
      if (journal.company_default) companyJournals[journal.company_default] = id;
      if (isDefaultPayment) {
        if (demoBankJournal) throw new Error('Demo setup needs exactly one default payment journal');
        demoBankJournal = id;
      }
    });
    if (!demoBankJournal) throw new Error('Demo setup needs a default payment journal');
    const ensureGroup = (name, sequence) => {
      const existing = !legacy && (db.records['account.tax.group'] ?? []).find((g) => g.name === name && g.company_id === companyId);
      return existing ? existing.id : add('account.tax.group', { name, sequence, company_id: companyId });
    };
    const vatGroupId = ensureGroup('VAT', 10);
    const stampGroupId = ensureGroup('Stamp', 20);
    const whGroupId = cfg.includeWithholding || legacy ? ensureGroup('Withholding', 30) : null;
    const installedTaxIds = new Set();
    const otherVatSpecs = Object.entries(CHART_TEMPLATE_CONFIG)
      .filter(([key]) => key !== template)
      .flatMap(([, c]) => [
        { name: c.vatSaleName, type_tax_use: 'sale' },
        { name: c.vatPurchaseName, type_tax_use: 'purchase' },
      ]);
    const otherPackageVatIds = !legacy
      ? new Set(
          (db.records['account.tax'] ?? [])
            .filter((t) => t.company_id === companyId && otherVatSpecs.some((s) => s.name === t.name && s.type_tax_use === t.type_tax_use))
            .map((t) => t.id),
        )
      : new Set();
    const tax = (name, type_tax_use, amount, account, vals = {}) => {
      const existing = !legacy && (db.records['account.tax'] ?? []).find((t) => t.name === name && t.type_tax_use === type_tax_use && t.company_id === companyId);
      if (existing) {
        installedTaxIds.add(existing.id);
        const patch = {};
        if (existing.active === false) patch.active = true;
        if (Object.hasOwn(vals, 'original_tax_ids')) {
          const kept = (existing.original_tax_ids ?? []).filter((id) => !otherPackageVatIds.has(id));
          const nextOrig = [...new Set([...kept, ...vals.original_tax_ids])];
          if (JSON.stringify(existing.original_tax_ids ?? []) !== JSON.stringify(nextOrig)) {
            patch.original_tax_ids = nextOrig;
          }
        }
        if (Object.hasOwn(vals, 'fiscal_position_ids')) {
          const nextFps = [...new Set([...(existing.fiscal_position_ids ?? []), ...vals.fiscal_position_ids])];
          if (JSON.stringify(existing.fiscal_position_ids ?? []) !== JSON.stringify(nextFps)) {
            patch.fiscal_position_ids = nextFps;
          }
        }
        if (Object.hasOwn(vals, 'uae_tax_category') && existing.uae_tax_category !== vals.uae_tax_category) {
          patch.uae_tax_category = vals.uae_tax_category;
        }
        // Reinstalling fills missing ETA codes but keeps codes the user chose.
        for (const key of ['eta_tax_type', 'eta_sub_type']) if (vals[key] && !existing[key]) patch[key] = vals[key];
        if (Object.keys(patch).length) db = write(db, 'account.tax', existing.id, patch);
        return existing.id;
      }
      const accId = account ? installedByCode[account] : null;
      const id = add('account.tax', {
        name,
        type_tax_use,
        amount,
        amount_type: 'percent',
        tax_exigibility: 'on_invoice',
        active: true,
        tax_group_id: vatGroupId,
        invoice_repartition_line_ids: [
          { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [] },
          { repartition_type: 'tax', factor_percent: 100, account_id: accId, tag_ids: [] },
        ],
        refund_repartition_line_ids: [
          { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [] },
          { repartition_type: 'tax', factor_percent: 100, account_id: accId, tag_ids: [] },
        ],
        ...vals,
      });
      installedTaxIds.add(id);
      return id;
    };
    const ensureFp = (name, vals, { syncCountry = false } = {}) => {
      const existing = !legacy && (db.records['account.fiscal.position'] ?? []).find((fp) => fp.name === name && fp.company_id === companyId);
      if (existing) {
        if (syncCountry && Object.hasOwn(vals, 'country_id') && (existing.country_id ?? null) !== (vals.country_id ?? null)) {
          db = write(db, 'account.fiscal.position', existing.id, { country_id: vals.country_id ?? null });
        }
        return existing.id;
      }
      return add('account.fiscal.position', { name, auto_apply: false, account_ids: [], ...vals });
    };
    const domesticCountryId = legacy ? countryIdFor(db, 'EG') : (cfg.countryCode ? countryIdFor(db, cfg.countryCode) : null);
    domesticFpId = ensureFp('Domestic', { country_id: domesticCountryId }, { syncCountry: !legacy });
    const exportFp = ensureFp('Export', { note: 'Export of goods: zero-rated VAT.' });
    const whRepartition = (accountCode) => {
      const accId = installedByCode[accountCode] ?? null;
      return {
        invoice_repartition_line_ids: [
          { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [], use_in_tax_closing: false },
          { repartition_type: 'tax', factor_percent: 100, account_id: accId, tag_ids: [], use_in_tax_closing: false },
        ],
        refund_repartition_line_ids: [
          { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: [], use_in_tax_closing: false },
          { repartition_type: 'tax', factor_percent: 100, account_id: accId, tag_ids: [], use_in_tax_closing: false },
        ],
      };
    };
    if (legacy) {
      vatSale = tax('VAT 14%', 'sale', 14, '251000');
      vatPurchase = tax('VAT 14%', 'purchase', 14, '131000');
      tax('0% Exports', 'sale', 0, null, { fiscal_position_ids: [exportFp], original_tax_ids: [vatSale] });
      tax('0% Imports', 'purchase', 0, null, { fiscal_position_ids: [exportFp], original_tax_ids: [vatPurchase] });
      tax('VAT 14% Included', 'sale', 14, '251000', { price_include: true });
      tax('VAT 14% (Cash Basis)', 'sale', 14, '251000', { tax_exigibility: 'on_payment', cash_basis_transition_account_id: installedByCode['251100'] });
      tax('Stamp Duty', 'sale', 5, '251000', { amount_type: 'fixed', tax_group_id: stampGroupId });
      tax('1% WH C D', 'purchase', -1, '251200', { is_withholding_tax: true, price_include_override: 'tax_excluded', tax_group_id: whGroupId, ...whRepartition('251200') });
      tax('3% WH S D', 'purchase', -3, '251200', { is_withholding_tax: true, price_include_override: 'tax_excluded', tax_group_id: whGroupId, ...whRepartition('251200') });
      tax('5% WH CB D', 'purchase', -5, '251200', { is_withholding_tax: true, price_include_override: 'tax_excluded', tax_group_id: whGroupId, ...whRepartition('251200') });
    } else if (cfg.uae) {
      ({ vatSale, vatPurchase } = installUaeTaxes(cfg, { db: () => db, add, writeRec: (model, id, vals) => { db = write(db, model, id, vals); }, tax, installedByCode, companyId, exportFp }));
    } else {
      const eta = (codes) => (cfg.countryCode === 'EG' ? codes : {});
      vatSale = tax(cfg.vatSaleName, 'sale', cfg.vatRate, '251000', eta(ETA_GENERAL));
      vatPurchase = tax(cfg.vatPurchaseName, 'purchase', cfg.vatRate, '131000');
      tax('0% Exports', 'sale', 0, null, { fiscal_position_ids: [exportFp], original_tax_ids: [vatSale], ...eta(ETA_EXPORT) });
      tax('0% Imports', 'purchase', 0, null, { fiscal_position_ids: [exportFp], original_tax_ids: [vatPurchase] });
      if (template !== 'generic_coa') {
        tax(`VAT ${cfg.vatRate}% Included`, 'sale', cfg.vatRate, '251000', { price_include: true, ...eta(ETA_GENERAL) });
        tax(`VAT ${cfg.vatRate}% (Cash Basis)`, 'sale', cfg.vatRate, '251000', { tax_exigibility: 'on_payment', cash_basis_transition_account_id: installedByCode['251100'], ...eta(ETA_GENERAL) });
      }
      if (cfg.includeStamp) {
        tax('Stamp Duty', 'sale', 5, '251000', { amount_type: 'fixed', tax_group_id: stampGroupId, ...eta(ETA_STAMP) });
      }
      if (cfg.includeWithholding) {
        tax('1% WH C D', 'purchase', -1, '251200', { is_withholding_tax: true, price_include_override: 'tax_excluded', tax_group_id: whGroupId, ...whRepartition('251200') });
        tax('3% WH S D', 'purchase', -3, '251200', { is_withholding_tax: true, price_include_override: 'tax_excluded', tax_group_id: whGroupId, ...whRepartition('251200') });
        tax('5% WH CB D', 'purchase', -5, '251200', { is_withholding_tax: true, price_include_override: 'tax_excluded', tax_group_id: whGroupId, ...whRepartition('251200') });
      }
    }
    if (!legacy) {
      // Archive the previous package's taxes that this package did not (re)install.
      const prevCode = previousTemplate !== undefined
        ? previousTemplate
        : (read(db, 'res.company', companyId)?.chart_template ?? null);
      const candidateSpecs = prevCode && isValidChartTemplate(prevCode)
        ? templateTaxSpecs(prevCode)
        : Object.keys(CHART_TEMPLATE_CONFIG).filter((k) => k !== template).flatMap(templateTaxSpecs);
      for (const t of db.records['account.tax'] ?? []) {
        if (t.company_id !== companyId || t.active === false || installedTaxIds.has(t.id)) continue;
        if (candidateSpecs.some((s) => s.name === t.name && s.type_tax_use === t.type_tax_use)) {
          db = write(db, 'account.tax', t.id, { active: false });
        }
      }
    }
  }

  let t30 = null;
  if (includeTerms) {
    const addTerm = (vals) => {
      if (!legacy) {
        const existing = (db.records['account.payment.term'] ?? []).find((r) => r.name === vals.name && r.company_id === companyId);
        if (existing) return existing.id;
      }
      return add('account.payment.term', vals);
    };
    const line = (value, nb_days, value_type = 'percent', delay_type = 'days_after', extra = {}) => ({ value, value_type, nb_days, delay_type, ...extra });
    addTerm({ name: 'Immediate Payment', sequence: 1, line_ids: [line(100, 0)] });
    t30 = addTerm({ name: '30 Days', sequence: 4, line_ids: [line(100, 30)] });
    addTerm({ name: '30% Now, Balance 60 Days', sequence: 8, line_ids: [line(30, 0), line(70, 60)] });
    addTerm({ name: '2/7 Net 30', sequence: 9, early_discount: true, discount_percent: 2, discount_days: 7, discount_tax_computation: 'included', line_ids: [line(100, 30)] });
    addTerm({ name: '15 Days', sequence: 2, line_ids: [line(100, 15)] });
    addTerm({ name: '21 Days', sequence: 3, line_ids: [line(100, 21)] });
    addTerm({ name: '45 Days', sequence: 5, line_ids: [line(100, 45)] });
    addTerm({ name: 'End of Following Month', sequence: 6, line_ids: [line(100, 0, 'percent', 'days_after_end_of_next_month')] });
    addTerm({ name: '10 Days after End of Next Month', sequence: 7, line_ids: [line(100, 10, 'percent', 'days_after_end_of_next_month')] });
    addTerm({ name: '90 days, on the 10th', sequence: 10, line_ids: [line(100, 90, 'percent', 'days_end_of_month_on_the', { days_next_month: 10 })] });
  }

  return {
    db,
    installedAccountIds,
    installedByCode,
    companyJournals,
    demoBankJournal,
    vatSale,
    vatPurchase,
    domesticFpId,
    taxReturnTemplate: cfg.taxReturnTemplate,
    invoiceQr: cfg.invoiceQr,
    t30,
  };
}

const RC_INPUT_CODE = '131300';
const CUSTOMS_CODE = '420400';

/** The company's account holding a UAE package code: an active account of the expected type, or a new one. */
function uaePackageAccount(db, add, companyId, { code, name, account_type }) {
  const holder = (db.records['account.account'] ?? []).find((a) => (
    (codeForUniqueness(db, a, companyId) ?? accountCode(db, a, companyId)) === code && accountInCompany(a, companyId, { allowShared: false })
  ));
  if (!holder) return add('account.account', { code, name, account_type, reconcile: false });
  if (holder.account_type !== account_type || holder.active === false || holder.deprecated) {
    throw new Error(account_type === 'expense'
      ? `Account ${code} must be an active expense for customs VAT of non-registered importers; change or free that code before installing the UAE package.`
      : `Account ${code} must be an active current asset for recoverable reverse-charge VAT; change or free that code before installing the UAE package.`);
  }
  return holder.id;
}

/** Comparable shape of a tax's repartition rows (type, factor, account, closing flag, sorted grid tags). */
const repartitionShape = (rows) => JSON.stringify((rows ?? []).map((r) => [
  r.repartition_type, Number(r.factor_percent), r.account_id ?? null,
  r.use_in_tax_closing ?? r.repartition_type === 'tax', [...(r.tag_ids ?? [])].sort((a, b) => a - b),
]));

/** The UAE package default sales tax name for a company: its emirate's, else the package default (Dubai). */
function uaeDefaultSaleTaxName(db, company, cfg) {
  const stateId = company?.state_id ?? (company?.partner_id ? read(db, 'res.partner', company.partner_id)?.state_id : null);
  return uaeEmirateTaxName(stateId ? read(db, 'res.country.state', stateId)?.code : null) ?? cfg.vatSaleName;
}

/** Whether an existing tax computes and reports exactly like a UAE package tax (rate, method, timing, both repartitions). */
const matchesUaeSpec = (t, spec, rows) => Number(t.amount) === spec.amount
  && (t.amount_type ?? 'percent') === (spec.amount_type ?? 'percent')
  && (spec.priceIncluded ? t.price_include_override === 'tax_included' : !t.price_include && t.price_include_override !== 'tax_included')
  && (t.tax_exigibility ?? 'on_invoice') === 'on_invoice'
  && repartitionShape(t.invoice_repartition_line_ids) === repartitionShape(rows)
  && repartitionShape(t.refund_repartition_line_ids) === repartitionShape(rows);

/** UAE tax set with VAT201 grids on its repartition lines; returns the package default sale and purchase taxes. */
function installUaeTaxes(cfg, { db, add, writeRec, tax, installedByCode, companyId, exportFp }) {
  const aeCountryId = countryIdFor(db(), 'AE');
  const gridIds = Object.fromEntries(UAE_GRID_NAMES.map((key) => {
    const tags = (db().records['account.account.tag'] ?? []).filter((t) => t.applicability === 'taxes' && t.country_id === aeCountryId);
    const existing = tags.find((t) => t.grid_key === key);
    if (existing) return [key, existing.id];
    // A same-named tag without a grid key (an earlier install) is adopted rather than duplicated.
    const unkeyed = tags.find((t) => !t.grid_key && t.name === key);
    if (unkeyed) {
      writeRec('account.account.tag', unkeyed.id, { grid_key: key });
      return [key, unkeyed.id];
    }
    return [key, add('account.account.tag', { name: key, grid_key: key, applicability: 'taxes', country_id: aeCountryId })];
  }));
  const roleAccount = {
    output: installedByCode['251000'],
    input: installedByCode['131000'],
    rc_input: uaePackageAccount(db(), add, companyId, { code: RC_INPUT_CODE, name: 'Recoverable VAT (Reverse Charge)', account_type: 'asset_current' }),
    customs: uaePackageAccount(db(), add, companyId, { code: CUSTOMS_CODE, name: 'Customs', account_type: 'expense' }),
  };
  const ids = {};
  for (const spec of UAE_TAX_SPECS) {
    const rows = [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: spec.base.map((box) => gridIds[uaeGrid(box, 'base')]), use_in_tax_closing: false },
      // Customs VAT of a non-registered importer is a cost, not VAT due or recoverable.
      ...spec.tax.map(([factor, role, box]) => ({
        repartition_type: 'tax', factor_percent: factor, account_id: role ? roleAccount[role] : null,
        tag_ids: box ? [gridIds[uaeGrid(box, 'tax')]] : [], use_in_tax_closing: role !== 'customs',
      })),
    ];
    const clash = (db().records['account.tax'] ?? []).find((t) => t.company_id === companyId && t.name === spec.name && t.type_tax_use === spec.type_tax_use
      && !matchesUaeSpec(t, spec, rows));
    if (clash) {
      throw new Error(`Tax "${spec.name}" (${spec.type_tax_use}) already exists with a different setup; rename it before installing the UAE package.`);
    }
    const exportMap = spec.name === '0% EX' && exportFp
      ? { fiscal_position_ids: [exportFp], original_tax_ids: UAE_EMIRATES.map(([code]) => ids[`sale|5% ${code}`]) }
      : {};
    ids[`${spec.type_tax_use}|${spec.name}`] = tax(spec.name, spec.type_tax_use, spec.amount, null, {
      invoice_label: spec.label, invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows, ...exportMap,
      ...(spec.taxCategory ? { uae_tax_category: spec.taxCategory } : {}),
      ...(spec.amount_type ? { amount_type: spec.amount_type } : {}),
      ...(spec.priceIncluded ? { price_include_override: 'tax_included', include_base_amount: true } : {}),
    });
  }
  // The default sale tax follows the company's emirate (Odoo's package default, Dubai, otherwise).
  const saleName = uaeDefaultSaleTaxName(db(), read(db(), 'res.company', companyId), cfg);
  return { vatSale: ids[`sale|${saleName}`], vatPurchase: ids[`purchase|${cfg.vatPurchaseName}`] };
}

/**
 * Install or switch the fiscal localization chart template on `companyId` while no posted entries exist.
 */
export function installCompanyChartTemplate(db, companyId, template, { previousTemplate = undefined } = {}) {
  const company = read(db, 'res.company', companyId);
  if (!company) throw new Error('Company not found');
  if (!isValidChartTemplate(template)) throw new Error('Select a valid fiscal localization package');
  if (hasPostedEntries(db, companyId)) {
    throw new Error('Cannot change the fiscal localization package after accounting entries have been posted.');
  }
  const prevTpl = previousTemplate !== undefined ? previousTemplate : (company.chart_template ?? null);
  const chart = installChartTemplate(db, companyId, {
    template,
    previousTemplate: prevTpl,
    bankCodePrefix: company.bank_account_code_prefix,
    cashCodePrefix: company.cash_account_code_prefix,
  });
  // Like createCompany, a package currency only applies to a standalone company with no journal entries at all.
  const isBranchTree = company.parent_id || (chart.db.records['res.company'] ?? []).some((c) => c.parent_id === companyId);
  const hasEntries = (chart.db.records['account.move'] ?? []).some((m) => m.company_id === companyId);
  const currency = isBranchTree || hasEntries ? { db: chart.db, id: null } : templateCurrency(chart.db, template);
  const qrPatch = chart.invoiceQr !== undefined
    ? { invoice_qr: chart.invoiceQr }
    : (company.invoice_qr === 'zatca' ? { invoice_qr: null } : {});
  const nextDb = write(currency.db, 'res.company', companyId, {
    chart_template: template,
    ...(currency.id ? { currency_id: currency.id } : {}),
    account_sale_tax_id: chart.vatSale,
    account_purchase_tax_id: chart.vatPurchase,
    tax_return_template: chart.taxReturnTemplate,
    ...(chart.domesticFpId ? { domestic_fiscal_position_id: chart.domesticFpId } : {}),
    ...qrPatch,
  });
  return { db: nextDb, chart };
}
