import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { find, setupDom } from './test-support/dom.js';
import { create, read, search, write } from './orm.js';
import { models, menusFor } from './models/index.js';
import { createCompany } from './models/company.js';
import { seed } from './seed.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

function collect(node, predicate, out = []) {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.childNodes ?? []) collect(child, predicate, out);
  return out;
}

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

async function renderSettings(setupDb) {
  const { makeEl } = setupDom();
  const prevConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { Settings } = await import('./views/Settings.jsx');
  await initStore();
  const initialDb = setupDb ? setupDb(seed()) : seed();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    await commit(initialDb);
    root.render(React.createElement(Settings));
  });
  return {
    React,
    host,
    getDb,
    commit,
    control: (id) => find(host, (n) => props(n)?.id === id),
    cleanup: async () => {
      await React.act(async () => root.unmount());
      globalThis.confirm = prevConfirm;
    },
  };
}

test('Accounting Settings renders Odoo block order with descriptions, currency link and no duplicated moved items', async () => {
  const ctx = await renderSettings();
  try {
    const accountingSection = find(ctx.host, (n) => n.tagName === 'SECTION' && props(n)?.className === 'settings-accounting');
    assert.ok(accountingSection, 'Accounting section renders');
    const h2 = find(accountingSection, (n) => n.tagName === 'H2');
    assert.equal(h2?.textContent, 'Accounting');

    const blocks = collect(accountingSection, (n) => props(n)?.['data-block']);
    assert.deepEqual(
      blocks.map((b) => props(b)['data-block']),
      ['taxes', 'currencies', 'customer_invoices', 'customer_payments', 'credit_limit', 'vendor_bills', 'quick_encoding', 'default_accounts', 'fiscal_periods', 'deferred_revenues', 'deferred_expenses', 'storno'],
    );
    assert.deepEqual(
      blocks.map((b) => find(b, (n) => n.tagName === 'H3')?.textContent),
      ['Taxes', 'Currencies', 'Customer Invoices', 'Customer Payments', 'Credit Limit', 'Vendor Bills', 'Quick Encoding', 'Default Accounts', 'Fiscal Periods', 'Deferred Revenues', 'Deferred Expenses', 'Storno Accounting'],
    );

    const rows = collect(accountingSection, (n) => props(n)?.['data-setting']);
    assert.ok(rows.length >= 16);
    for (const row of rows) {
      const label = find(row, (n) => n.tagName === 'LABEL');
      const desc = find(row, (n) => n.tagName === 'P' && String(props(n)?.className ?? '').includes('setting-desc'));
      assert.ok(label?.textContent, `Setting ${props(row)['data-setting']} has title`);
      assert.ok(desc?.textContent, `Setting ${props(row)['data-setting']} has description`);
    }

    const curLink = find(accountingSection, (n) => n.tagName === 'A' && props(n)?.href === '#/accounting/currencies');
    assert.ok(curLink, 'Currencies link is present');

    const movedIds = ['currency', 'lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'hard_lock_date', 'invoice_qr', 'company_vat', 'company_iban', 'three_way_matching', 'audit_trail'];
    for (const id of movedIds) {
      const matches = collect(ctx.host, (n) => props(n)?.id === id);
      assert.equal(matches.length, 1, `Moved setting ${id} rendered exactly once`);
      assert.ok(find(accountingSection, (n) => props(n)?.id === id), `Moved setting ${id} lives inside Accounting section`);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('Accounting Settings writes every shown setting to the active res.company record and rejects invalid writes', async () => {
  let secondCompanyId;
  const ctx = await renderSettings((base) => {
    const second = createCompany(base, { name: 'Second Branch Co' });
    secondCompanyId = second.id;
    // Switch active company to verify edits target active company only, not hardcoded company 1.
    return { ...second.db, settings: { ...second.db.settings, current_company_id: secondCompanyId } };
  });
  try {
    const db0 = ctx.getDb();
    const saleTax = search(db0, 'account.tax').find((x) => x.type_tax_use === 'sale' && x.active !== false && !x.company_id);
    const purchTax = search(db0, 'account.tax').find((x) => x.type_tax_use === 'purchase' && x.active !== false && !x.company_id);
    assert.ok(saleTax && purchTax);

    const change = async (id, value, key = 'value') => {
      const el = ctx.control(id);
      assert.ok(el, `Control #${id} exists`);
      await ctx.React.act(async () => props(el).onChange({ target: { [key]: value } }));
    };

    await change('account_sale_tax_id', String(saleTax.id));
    await change('account_purchase_tax_id', String(purchTax.id));
    await change('tax_calculation_rounding_method', 'round_globally');
    await change('tax_periodicity', 'trimester');
    await change('tax_start_date', '2026-01-01');
    await change('company_vat', '300012345600003');
    await change('invoice_qr', 'zatca');
    await change('company_iban', 'SA0380000000608010167519');
    await change('three_way_matching', true, 'checked');
    await change('lock_date', '2026-03-31');
    await change('sale_lock_date', '2026-04-30');
    await change('purchase_lock_date', '2026-05-31');
    await change('tax_lock_date', '2026-06-30');
    await change('hard_lock_date', '2026-02-28');
    await change('audit_trail', true, 'checked');

    const updated = read(ctx.getDb(), 'res.company', secondCompanyId);
    assert.equal(updated.account_sale_tax_id, saleTax.id);
    assert.equal(updated.account_purchase_tax_id, purchTax.id);
    assert.equal(updated.tax_calculation_rounding_method, 'round_globally');
    assert.equal(updated.tax_periodicity, 'trimester');
    assert.equal(updated.tax_start_date, '2026-01-01');
    assert.equal(updated.vat, '300012345600003');
    assert.equal(updated.invoice_qr, 'zatca');
    assert.equal(updated.company_iban, 'SA0380000000608010167519');
    assert.equal(updated.three_way_matching, true);
    assert.equal(updated.lock_date, '2026-03-31');
    assert.equal(updated.sale_lock_date, '2026-04-30');
    assert.equal(updated.purchase_lock_date, '2026-05-31');
    assert.equal(updated.tax_lock_date, '2026-06-30');
    assert.equal(updated.hard_lock_date, '2026-02-28');
    assert.equal(updated.audit_trail, true);

    // Company 1 stays untouched by active-company edits.
    const co1 = read(ctx.getDb(), 'res.company', 1);
    assert.notEqual(co1.vat, '300012345600003');
    assert.equal(co1.tax_calculation_rounding_method, undefined);

    // Clearing optional tax/method/date fields works cleanly too.
    await change('account_sale_tax_id', '');
    await change('account_purchase_tax_id', '');
    await change('tax_calculation_rounding_method', 'round_per_line');
    await change('invoice_qr', 'epc');
    await change('three_way_matching', false, 'checked');
    const cleared = read(ctx.getDb(), 'res.company', secondCompanyId);
    assert.equal(cleared.account_sale_tax_id, null);
    assert.equal(cleared.account_purchase_tax_id, null);
    assert.equal(cleared.tax_calculation_rounding_method, 'round_per_line');
    assert.equal(cleared.invoice_qr, 'epc');
    assert.equal(cleared.three_way_matching, false);

    // Invalid input is rejected before writing without corrupting res.company.
    await change('tax_start_date', 'not-a-date');
    assert.equal(read(ctx.getDb(), 'res.company', secondCompanyId).tax_start_date, '2026-01-01');
    const status = find(ctx.host, (n) => props(n)?.role === 'status');
    assert.match(status?.textContent ?? '', /valid date/i);

    await change('tax_calculation_rounding_method', 'bogus_rounding');
    assert.equal(read(ctx.getDb(), 'res.company', secondCompanyId).tax_calculation_rounding_method, 'round_per_line');
    const status2 = find(ctx.host, (n) => props(n)?.role === 'status');
    assert.match(status2?.textContent ?? '', /rounding method/i);

    // Creating a tax with wrong type cannot bypass companyGuard.
    const wrongTax = create(ctx.getDb(), 'account.tax', { name: 'Wrong', type_tax_use: 'purchase', amount: 5 });
    assert.throws(() => write(wrongTax.db, 'res.company', secondCompanyId, { account_sale_tax_id: wrongTax.id }), /Default Sales Tax/);
  } finally {
    await ctx.cleanup();
  }
});

test('With a company record, the Currencies block shows the currency read-only and offers no select', async () => {
  const ctx = await renderSettings();
  try {
    const currenciesBlock = find(ctx.host, (n) => props(n)?.['data-block'] === 'currencies');
    assert.ok(currenciesBlock, 'Currencies block renders');
    assert.equal(find(currenciesBlock, (n) => n.tagName === 'SELECT'), null, 'No select rendered when company record exists');
    const ro = find(currenciesBlock, (n) => n.tagName === 'SPAN' && props(n)?.id === 'currency' && props(n)?.className === 'readonly');
    assert.ok(ro, 'Read-only currency display renders');
    const companyCurrency = read(ctx.getDb(), 'res.currency', read(ctx.getDb(), 'res.company', 1).currency_id).name;
    assert.equal(ro.textContent, companyCurrency);
    assert.ok(currenciesBlock.textContent.includes('The company currency is part of its accounting: amounts are not converted, so it is set on the company record before posting.'));
    assert.ok(find(currenciesBlock, (n) => n.tagName === 'A' && props(n)?.href === '#/accounting/currencies'));
    assert.ok(find(currenciesBlock, (n) => n.tagName === 'A' && props(n)?.href === '#/open/res.company/1' && n.textContent === 'Open the company'));
  } finally {
    await ctx.cleanup();
  }
});

test('Cash Basis toggle defaults off, reveals journal when enabled, and hides it when disabled', async () => {
  const ctx = await renderSettings((base) => ({
    ...base,
    records: {
      ...base.records,
      'account.tax': base.records['account.tax'].map((tax) =>
        tax.tax_exigibility === 'on_payment' ? { ...tax, active: false } : tax,
      ),
    },
  }));
  try {
    const toggle = () => ctx.control('tax_exigibility');
    assert.equal(props(toggle()).checked, false, 'Cash Basis defaults off');
    assert.equal(ctx.control('tax_cash_basis_journal_id'), null, 'Cash Basis Journal hidden when off');

    await ctx.React.act(async () => {
      await props(toggle()).onChange({ target: { checked: true } });
    });
    assert.equal(props(toggle()).checked, true, 'Cash Basis turns on for selected company');
    assert.ok(ctx.control('tax_cash_basis_journal_id'), 'Cash Basis Journal visible when on');

    await ctx.React.act(async () => {
      await props(toggle()).onChange({ target: { checked: false } });
    });
    assert.equal(props(toggle()).checked, false, 'Cash Basis turns off again');
    assert.equal(ctx.control('tax_cash_basis_journal_id'), null, 'Cash Basis Journal hidden again when off');
  } finally {
    await ctx.cleanup();
  }
});

test('Settings omits skipped Odoo features and omits any setting whose res.company field is missing', async () => {
  const companyFields = models['res.company'].fields;
  const savedVat = companyFields.vat;
  const savedThreeWay = companyFields.three_way_matching;
  const savedAutopost = companyFields.autopost_bills;
  delete companyFields.vat;
  delete companyFields.three_way_matching;
  delete companyFields.autopost_bills;
  const ctx = await renderSettings();
  try {
    const labels = collect(ctx.host, (n) => ['LABEL', 'H2', 'H3'].includes(n.tagName)).map((n) => n.textContent);
    for (const omitted of [
      'Fiscal Localization', 'Verify VAT Numbers',
      'Snail Mail', 'Sale Credit Limit', 'Units & Packagings',
      'Invoice Online Payment', 'Batch Payments', 'Vendor Payments',
      'Digitization', 'Accounting Firms Mode',
    ]) {
      assert.equal(labels.includes(omitted), false, `Skipped Odoo setting "${omitted}" is not rendered`);
    }
    assert.equal(ctx.control('company_vat'), null, 'Setting with missing vat field is not rendered');
    assert.equal(ctx.control('three_way_matching'), null, 'Setting with missing three_way_matching field is not rendered');
    assert.equal(find(ctx.host, (n) => props(n)?.['data-block'] === 'vendor_bills'), null, 'Block with no available fields is not rendered');
  } finally {
    companyFields.vat = savedVat;
    companyFields.three_way_matching = savedThreeWay;
    companyFields.autopost_bills = savedAutopost;
    await ctx.cleanup();
  }
});

test('Settings Accounting labels and descriptions have Arabic translations in i18n.js', () => {
  const i18nSrc = fs.readFileSync('src/i18n.js', 'utf8');
  for (const key of [
    'Taxes', 'Default Sales Tax', 'Default Purchase Tax', 'Rounding Method',
    'Round per Line', 'Round Globally', 'Tax Periodicity', 'Tax Period Start',
    'Company Tax ID', 'Currencies', 'Main Currency', 'Customer Payments',
    'Payment QR Codes', 'Bank Account (IBAN)', 'Vendor Bills', 'Three-Way Matching',
    'Fiscal Periods', 'Lock Date', 'Sales Lock Date', 'Purchase Lock Date',
    'Tax Return Lock Date', 'Hard Lock Date', 'Restrictive Audit Trail',
    'Default tax applied automatically to new customer invoice and sales order lines.',
    'Default tax applied automatically to new vendor bill and purchase order lines.',
    'Round tax amounts per invoice line or globally per tax group on the document.',
    'How often periodic tax returns are generated for the company.',
    'First date from which periodic tax return periods are scheduled.',
    'Company VAT registration number printed on invoices, tax reports and ZATCA QR codes.',
    'The company currency is part of its accounting: amounts are not converted, so it is set on the company record before posting.',
    'Open the company',
    'Add a scannable payment QR code to printed customer invoices.',
    'Company IBAN encoded into SEPA (EPC) payment QR codes on customer invoices.',
    'Verify that vendor bill quantities match the purchase order and receipt before marking bills ready to pay.',
    'Prevent creating, editing or deleting accounting entries on or before this date.',
    'Prevent creating or modifying customer invoices and credit notes on or before this date.',
    'Prevent creating or modifying vendor bills and refunds on or before this date.',
    'Lock tax-impacting entries up to the submitted tax return period.',
    'Permanent closing date that cannot be moved back or removed once set.',
    'Prevent altering posted entries, logs and sequences once permanently enabled.',
  ]) {
    assert.ok(i18nSrc.includes(key), `i18n includes translation for "${key}"`);
  }
});

test('Default Accounts options are scoped to the active company, eligible defaults persist via onChange, exchange journal stays present, and transfer picker accepts same-currency reconcilable current assets but rejects foreign forced currency', async () => {
  const { create: createRec, read: readRec } = await import('./orm.js');
  const ctx = await renderSettings((base) => {
    // Ensure a reconcilable asset_current account with same currency exists for transfer picker tests
    const company = (base.records['res.company'] ?? []).find((c) => c.id === (base.settings?.current_company_id ?? 1));
    const companyCurrencyId = company?.currency_id ?? null;
    // Add a reconcilable transfer account (same currency as company)
    const withTransfer = createRec(base, 'account.account', {
      code: '101500',
      name: 'Internal Transfer Clearing',
      account_type: 'asset_current',
      reconcile: true,
      currency_id: companyCurrencyId,
      company_id: company?.id ?? 1,
      active: true,
    });
    return withTransfer.db;
  });
  try {
    const db0 = ctx.getDb();
    const accounts = (db0.records['account.account'] ?? []);
    const company = (db0.records['res.company'] ?? []).find((c) => c.id === (db0.settings?.current_company_id ?? 1));
    assert.ok(company, 'Active company record exists');

    // 1. Options in Default Accounts pickers must be scoped to the active company (no other-company-only accounts)
    const transferSelect = ctx.control('transfer_account_id');
    assert.ok(transferSelect, 'transfer_account_id select renders');
    // All rendered option values must correspond to accounts visible to this company
    const optionValues = collect(transferSelect, (n) => n.tagName === 'OPTION')
      .map((o) => Number(props(o)?.value))
      .filter((id) => Number.isInteger(id) && id > 0);
    for (const id of optionValues) {
      const acct = accounts.find((a) => a.id === id);
      assert.ok(acct, `Option account ${id} exists`);
      assert.ok(!acct.company_id || acct.company_id === company.id, `Option account ${id} belongs to active company or is shared`);
    }

    // 2. A known eligible transfer account (asset_current, reconcile, same currency) persists via onChange
    const eligibleTransfer = accounts.find(
      (a) => a.account_type === 'asset_current' && a.reconcile === true &&
        (!a.company_id || a.company_id === company.id) &&
        (!a.currency_id || a.currency_id === company.currency_id) &&
        a.active !== false,
    );
    assert.ok(eligibleTransfer, 'An eligible transfer account exists in setup db');
    assert.ok(optionValues.includes(eligibleTransfer.id), 'Eligible transfer account appears in picker options');
    await ctx.React.act(async () => props(transferSelect).onChange({ target: { value: String(eligibleTransfer.id) } }));
    assert.equal(readRec(ctx.getDb(), 'res.company', company.id).transfer_account_id, eligibleTransfer.id,
      'Eligible transfer account persists to active company');

    // 3. Currency Exchange Difference Journal remains present in the Currencies block
    const exchSelect = ctx.control('currency_exchange_journal_id');
    assert.ok(exchSelect, 'currency_exchange_journal_id select renders');

    // 4. Transfer picker must reject accounts with a foreign forced currency (currency_id pointing to a different currency)
    const companyCurrencyId = company.currency_id ?? null;
    const foreignForcedCurrencyAcct = accounts.find(
      (a) => a.account_type === 'asset_current' && a.reconcile === true &&
        (!a.company_id || a.company_id === company.id) &&
        a.currency_id && a.currency_id !== companyCurrencyId &&
        a.active !== false,
    );
    if (foreignForcedCurrencyAcct) {
      const optionIds = collect(transferSelect, (n) => n.tagName === 'OPTION').map((o) => Number(props(o)?.value));
      assert.ok(!optionIds.includes(foreignForcedCurrencyAcct.id),
        'Foreign forced-currency account must not appear in transfer picker options');
    }
  } finally {
    await ctx.cleanup();
  }
});

test('Vendor Bills block remains visible when only auto-post is available', async () => {
  const fields = models['res.company'].fields;
  const saved = fields.three_way_matching;
  delete fields.three_way_matching;
  const ctx = await renderSettings();
  try {
    assert.ok(find(ctx.host, (n) => props(n)?.['data-block'] === 'vendor_bills'));
    assert.ok(ctx.control('autopost_bills'));
  } finally {
    fields.three_way_matching = saved;
    await ctx.cleanup();
  }
});

test('Total Rounding checkbox is off in fresh seed, writes global settings, and toggles Rounding Methods link', async () => {
  const ctx = await renderSettings();
  try {
    const checkbox = ctx.control('invoice_cash_rounding_enabled');
    assert.ok(checkbox, 'Total Rounding checkbox renders');
    assert.equal(props(checkbox).checked, false);
    assert.equal(ctx.getDb().settings.invoice_cash_rounding_enabled, false);

    const findRoundingLink = () => collect(ctx.host, (n) => n.tagName === 'A' && props(n)?.href === '#/accounting/cash-roundings');
    assert.equal(findRoundingLink().length, 0, 'Rounding Methods link hidden while off');

    await ctx.React.act(async () => {
      props(checkbox).onChange({ target: { checked: true } });
    });
    assert.equal(ctx.getDb().settings.invoice_cash_rounding_enabled, true);
    assert.equal(props(ctx.control('invoice_cash_rounding_enabled')).checked, true);
    assert.equal(findRoundingLink().length, 1, 'Rounding Methods link appears while on');

    await ctx.React.act(async () => {
      props(ctx.control('invoice_cash_rounding_enabled')).onChange({ target: { checked: false } });
    });
    assert.equal(ctx.getDb().settings.invoice_cash_rounding_enabled, false);
    assert.equal(props(ctx.control('invoice_cash_rounding_enabled')).checked, false);
    assert.equal(findRoundingLink().length, 0, 'Rounding Methods link disappears after turning off');
  } finally {
    await ctx.cleanup();
  }
});

test('Total Rounding syncs via diffDb/applyDiff for admin booleans, ignores non-admin/invalid, defaults absent key enabled, and keeps selected invoice method visible', async () => {
  const { diffDb, applyDiff } = await import('./sync.js');
  const { invoiceCashRoundingEnabled } = await import('./models/configured-account.js');

  const before = seed();
  const after = { ...before, settings: { ...before.settings, invoice_cash_rounding_enabled: true } };
  const diff = diffDb(before, after);
  assert.equal(diff.settings.invoice_cash_rounding_enabled, true);

  const applied = applyDiff(before, diff, { isAdmin: true });
  assert.equal(applied.settings.invoice_cash_rounding_enabled, true);

  const nonAdmin = applyDiff(before, diff, { isAdmin: false });
  assert.equal(nonAdmin.settings.invoice_cash_rounding_enabled, false);

  const invalidPayload = applyDiff(before, { settings: { invoice_cash_rounding_enabled: 'yes' } }, { isAdmin: true });
  assert.equal(invalidPayload.settings.invoice_cash_rounding_enabled, false);

  const absentKeyDb = { ...before, settings: { ...before.settings } };
  delete absentKeyDb.settings.invoice_cash_rounding_enabled;
  assert.equal(invoiceCashRoundingEnabled(absentKeyDb), true);

  const roundingRes = create(before, 'account.cash.rounding', {
    name: 'Half-Up 0.05',
    rounding: 0.05,
    rounding_method: 'HALF-UP',
    strategy: 'biggest_tax',
  });
  const inv = create(roundingRes.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_cash_rounding_id: roundingRes.id,
  });
  const invRec = read(inv.db, 'account.move', inv.id);
  assert.equal(invRec.invoice_cash_rounding_id, roundingRes.id);
  const cashRoundingField = models['account.move'].fields.invoice_cash_rounding_id;
  assert.equal(cashRoundingField.hideWhen(invRec, inv.db), false);
});

test('Accounting rounding menu hides while disabled even with analytic accounting on, while analytic menus and POS leaf remain', async () => {
  const { visibleAccountingMenus } = await import('./models/analytic-setting.js');

  const db = seed();
  const company = search(db, 'res.company')[0];
  const dbAnalyticOn = write(db, 'res.company', company.id, { group_analytic_accounting: true });

  const accountingMenus = menusFor('accounting');
  const posMenus = menusFor('pos');
  const leafKeys = (menus) => menus.flatMap((m) => (m.children ? leafKeys(m.children) : [m.key]));

  const visibleDisabled = leafKeys(visibleAccountingMenus(accountingMenus, dbAnalyticOn));
  assert.ok(!visibleDisabled.includes('cash-roundings'), 'Accounting cash-roundings hidden when disabled');
  assert.ok(visibleDisabled.includes('analytic-items'), 'Analytic menus remain when analytic accounting is on');

  const dbRoundingOn = { ...dbAnalyticOn, settings: { ...dbAnalyticOn.settings, invoice_cash_rounding_enabled: true } };
  const visibleEnabled = leafKeys(visibleAccountingMenus(accountingMenus, dbRoundingOn));
  assert.ok(visibleEnabled.includes('cash-roundings'), 'Accounting cash-roundings visible when enabled');

  const posLeaves = leafKeys(posMenus);
  assert.ok(posLeaves.includes('cash-roundings'), 'POS cash-rounding leaf exists regardless');
});
