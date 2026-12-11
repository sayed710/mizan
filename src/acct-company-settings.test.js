import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const { create, emptyDb, read, search, updateSettings, write } = await import('./orm.js');
const { seed } = await import('./seed.js');
const { ensureBankSuspense, postEntry } = await import('./models/ledger.js');
const { postMove } = await import('./models/accounting.js');
const { bookBankMovement, reconcileWith } = await import('./models/bank.js');
const { createCompany } = await import('./models/company.js');
const { rateAt, toCompany } = await import('./models/currency.js');
const { applyDiff, diffDb } = await import('./sync.js');
  const { migrate } = await import('./migrations.js');
const { validateCompanySettingWrite } = await import('./views/Settings.jsx');
await import('./models/index.js');

test('a company-2 move is blocked by company 2\'s lock and not by company 1\'s', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Company Two' });
  db = c2.db;
  const c2Id = c2.id;

  // Scenario 1: Company 2 has a lock_date, Company 1 has no lock_date.
  db = write(db, 'res.company', c2Id, { lock_date: '2026-03-31' });

  const c2Accounts = search(db, 'account.account').filter((a) => a.company_id === c2Id);
  const c2Cash = c2Accounts.find((a) => a.account_type === 'asset_cash') || search(db, 'account.account').find((a) => a.code === '101401');
  const c2Income = c2Accounts.find((a) => a.account_type === 'income') || search(db, 'account.account').find((a) => a.code === '400000');

  // Company 2 move dated inside Company 2 lock is blocked.
  assert.throws(
    () => postEntry(db, {
      company: c2Id,
      journal: 'MISC',
      date: '2026-03-15',
      lines: [{ account: c2Cash.id, debit: 100 }, { account: c2Income.id, credit: 100 }],
    }),
    /The period up to 2026-03-31 is locked/i,
  );

  // Company 1 move on the same date succeeds because Company 1 is not locked.
  const c1Posted = postEntry(db, {
    company: 1,
    journal: 'MISC',
    date: '2026-03-15',
    lines: [{ account: '101401', debit: 100 }, { account: '400000', credit: 100 }],
  });
  assert.equal(read(c1Posted.db, 'account.move', c1Posted.id).state, 'posted');
  db = c1Posted.db;

  // Scenario 2: Company 1 has a lock_date, Company 2's lock is cleared.
  db = write(db, 'res.company', 1, { lock_date: '2026-03-31' });
  db = write(db, 'res.company', c2Id, { lock_date: null });

  // Company 2 move on 2026-03-15 is NOT blocked by Company 1's lock.
  const c2Posted = postEntry(db, {
    company: c2Id,
    journal: 'MISC',
    date: '2026-03-15',
    lines: [{ account: c2Cash.id, debit: 100 }, { account: c2Income.id, credit: 100 }],
  });
  assert.equal(read(c2Posted.db, 'account.move', c2Posted.id).state, 'posted');
  db = c2Posted.db;

  // Company 1 move on 2026-03-15 IS blocked by Company 1's lock.
  assert.throws(
    () => postEntry(db, {
      company: 1,
      journal: 'MISC',
      date: '2026-03-15',
      lines: [{ account: '101401', debit: 100 }, { account: '400000', credit: 100 }],
    }),
    /The period up to 2026-03-31 is locked/i,
  );

  // Diff-verifiable sync check: draft move in Company 2 posted into Company 2's locked period fails applyDiff.
  db = write(db, 'res.company', c2Id, { lock_date: '2026-03-31' });
  const draftC2 = create(db, 'account.move', {
    company_id: c2Id,
    move_type: 'entry',
    state: 'draft',
    date: '2026-03-15',
    line_ids: [{ account_id: c2Cash.id, debit: 50, credit: 0 }, { account_id: c2Income.id, debit: 0, credit: 50 }],
  });
  db = draftC2.db;
  const postedAttempt = {
    ...read(db, 'account.move', draftC2.id),
    state: 'posted',
    name: 'MISC/2026/0888',
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === draftC2.id ? postedAttempt : m) } }), { isAdmin: true }),
    /period up to 2026-03-31 is locked/i,
  );
});

test('settings edit only the current company', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Subsidiary Branch' });
  db = c2.db;
  const c2Id = c2.id;

  // Set active company to Company 2.
  db = updateSettings(db, { current_company_id: c2Id, allowed_company_ids: [1, c2Id] });

  const comp2 = read(db, 'res.company', c2Id);
  const comp1Before = read(db, 'res.company', 1);

  // Validate and write settings for Company 2.
  const newVals = {
    lock_date: '2026-04-30',
    sale_lock_date: '2026-05-31',
    purchase_lock_date: '2026-06-30',
    tax_lock_date: '2026-07-31',
    tax_calculation_rounding_method: 'round_globally',
    vat: 'VAT-COMP2-999',
    three_way_matching: true,
  };
  assert.equal(validateCompanySettingWrite(db, comp2, newVals), null);

  db = write(db, 'res.company', c2Id, newVals);

  // Company 2 has the updated settings.
  const comp2After = read(db, 'res.company', c2Id);
  assert.equal(comp2After.lock_date, '2026-04-30');
  assert.equal(comp2After.sale_lock_date, '2026-05-31');
  assert.equal(comp2After.purchase_lock_date, '2026-06-30');
  assert.equal(comp2After.tax_lock_date, '2026-07-31');
  assert.equal(comp2After.tax_calculation_rounding_method, 'round_globally');
  assert.equal(comp2After.vat, 'VAT-COMP2-999');
  assert.equal(comp2After.three_way_matching, true);

  // Company 1 remains completely untouched.
  const comp1After = read(db, 'res.company', 1);
  assert.equal(comp1After.lock_date, comp1Before.lock_date);
  assert.equal(comp1After.sale_lock_date, comp1Before.sale_lock_date);
  assert.equal(comp1After.purchase_lock_date, comp1Before.purchase_lock_date);
  assert.equal(comp1After.tax_lock_date, comp1Before.tax_lock_date);
  assert.equal(comp1After.tax_calculation_rounding_method, comp1Before.tax_calculation_rounding_method);
  assert.equal(comp1After.vat, comp1Before.vat);
  assert.equal(comp1After.three_way_matching, comp1Before.three_way_matching);

  // updateSettings rejects writing accounting locks into db.settings.
  assert.throws(
    () => updateSettings(db, { lock_date: '2026-12-31' }),
    /Accounting lock dates must be set on the company/i,
  );
});

test('a company-specific rate wins over the shared one for that company only', () => {
  let db = seed();
  const baseCurrencyId = db.settings.base_currency_id;
  const eur = db.records['res.currency'].find((c) => c.name === 'EUR');

  const c2 = createCompany(db, { name: 'Company Two', currency_id: baseCurrencyId });
  db = c2.db;
  const c2Id = c2.id;

  const c3 = createCompany(db, { name: 'Company Three', currency_id: baseCurrencyId });
  db = c3.db;
  const c3Id = c3.id;

  // Configure rates for EUR:
  // - Shared (company_id: null): 1.0
  // - Company 1 specific (company_id: 1): 1.25
  // - Company 3 specific (company_id: c3Id): 2.0
  // Company 2 has no company-specific rate.
  const rateRows = [
    { date: '2026-01-01', rate: 1.0, company_id: null },
    { date: '2026-01-01', rate: 1.25, company_id: 1 },
    { date: '2026-01-01', rate: 2.0, company_id: c3Id },
  ];
  db = {
    ...db,
    records: {
      ...db.records,
      'res.currency': db.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: rateRows } : c)),
    },
  };

  // Company 1 uses company 1's specific rate (1.25).
  assert.equal(rateAt(db, eur.id, '2026-01-15', 1), 1.25);
  assert.equal(toCompany(db, eur.id, 125, '2026-01-15', 1), 100);

  // Company 2 has no specific rate, so it falls back to the shared rate (1.0).
  assert.equal(rateAt(db, eur.id, '2026-01-15', c2Id), 1.0);
  assert.equal(toCompany(db, eur.id, 125, '2026-01-15', c2Id), 125);

  // Company 3 uses its own specific rate (2.0).
  assert.equal(rateAt(db, eur.id, '2026-01-15', c3Id), 2.0);
  assert.equal(toCompany(db, eur.id, 200, '2026-01-15', c3Id), 100);

  // A later shared rate does not override earlier company-specific rate for Company 1.
  const rateRowsWithLaterShared = [
    ...rateRows,
    { date: '2026-02-01', rate: 1.1, company_id: null }, // shared rate updated later
  ];
  const dbLater = {
    ...db,
    records: {
      ...db.records,
      'res.currency': db.records['res.currency'].map((c) => (c.id === eur.id ? { ...c, rate_ids: rateRowsWithLaterShared } : c)),
    },
  };
  // As of 2026-02-15:
  // Company 1 still prefers its own company-1 rate on or before 2026-02-15 (1.25).
  assert.equal(rateAt(dbLater, eur.id, '2026-02-15', 1), 1.25);
  // Company 2 picks up the newer shared rate (1.1).
  assert.equal(rateAt(dbLater, eur.id, '2026-02-15', c2Id), 1.1);
});

test('the migration moves old global locks to company 1', () => {
  const db = seed();
  const legacyDb = {
    ...db,
    schema_version: 34,
    settings: {
      ...db.settings,
      lock_date: '2025-06-30',
      sale_lock_date: '2025-05-31',
      purchase_lock_date: '2025-04-30',
      hard_lock_date: '2025-03-31',
      tax_lock_dates: { 1: '2025-02-28' },
    },
  };

  const migrated = migrate(legacyDb);
  assert.equal(migrated.schema_version, 101);

  // Company 1 received the legacy global locks.
  const comp1 = read(migrated, 'res.company', 1);
  assert.equal(comp1.lock_date, '2025-06-30');
  assert.equal(comp1.sale_lock_date, '2025-05-31');
  assert.equal(comp1.purchase_lock_date, '2025-04-30');
  assert.equal(comp1.hard_lock_date, '2025-03-31');
  assert.equal(comp1.tax_lock_date, '2025-02-28');

  // Legacy lock keys were stripped from settings.
  assert.equal(migrated.settings.lock_date, undefined);
  assert.equal(migrated.settings.sale_lock_date, undefined);
  assert.equal(migrated.settings.purchase_lock_date, undefined);
  assert.equal(migrated.settings.hard_lock_date, undefined);
  assert.equal(migrated.settings.tax_lock_dates, undefined);
});

test('moving a draft entry into another company checks that company\'s closed fiscal year', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Closed-year company' });
  db = c2.db;
  const account = (code) => search(db, 'account.account').find((a) => a.code === code).id;
  const draft = { id: 9301, move_type: 'entry', company_id: 1, journal_id: null, date: '2025-06-01', state: 'draft',
    line_ids: [{ account_id: account('101401'), debit: 10, credit: 0 }, { account_id: account('400000'), debit: 0, credit: 10 }] };
  const year = { id: 9302, name: 'C2 2025', company_id: c2.id, date_from: '2025-01-01', date_to: '2025-12-31', state: 'closed' };
  db = { ...db, records: { ...db.records, 'account.move': [...db.records['account.move'], draft], 'account.fiscal.year': [...(db.records['account.fiscal.year'] ?? []), year] } };
  const after = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => (m.id === draft.id ? { ...m, company_id: c2.id, state: 'posted' } : m)) } };
  assert.throws(() => applyDiff(db, diffDb(db, after), { isAdmin: true }), /locked|closed/i);
});

test('a company rate stored with a text company id still wins for that company', () => {
  const c2 = createCompany(seed(), { name: 'Text id company' });
  const db = c2.db;
  const own = db.records['res.company'].find((c) => c.id === c2.id).currency_id;
  const foreign = db.records['res.currency'].find((c) => c.id !== own);
  const rate_ids = [{ date: '2026-01-01', rate: 2, company_id: null }, { date: '2026-01-01', rate: 5, company_id: String(c2.id) }];
  const next = { ...db, records: { ...db.records, 'res.currency': db.records['res.currency'].map((c) => (c.id === foreign.id ? { ...c, rate_ids } : c)) } };
  assert.notEqual(rateAt(next, foreign.id, '2026-02-01', c2.id), rateAt(next, foreign.id, '2026-02-01', 1));
});

test('non-admin sync cannot change newly protected accounting control fields on res.company while admin sync applies valid values', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Control Field Branch' });
  db = c2.db;

  const mkAccount = (code, account_type, extra = {}) => {
    const res = create(db, 'account.account', { code, name: `Test ${code}`, account_type, company_id: 1, ...extra });
    db = res.db;
    return res.id;
  };
  const mkJournal = (code, type, default_account_id = null) => {
    const res = create(db, 'account.journal', { code, name: `Test ${code}`, type, company_id: 1, ...(default_account_id ? { default_account_id } : {}) });
    db = res.db;
    return res.id;
  };
  const fpRes = create(db, 'account.fiscal.position', { name: 'Test Domestic FP', company_id: 1 });
  db = fpRes.db;
  const saleAcct = mkAccount('CTL-JINC', 'income');
  const purchAcct = mkAccount('CTL-JEXP', 'expense');
  const salPayable = mkAccount('CTL-SPAY', 'liability_current');
  const genJournalId = mkJournal('CTLG', 'general');
  const payrollRes = create(db, 'hr.payroll.structure', {
    name: 'Test Payroll', company_id: 1, journal_id: genJournalId,
    salary_expense_account_id: purchAcct, salary_payable_account_id: salPayable,
    rules: [{ sequence: 100, code: 'NET', name: 'Net Salary', category: 'net', amount_type: 'wage', base: '', value: 0, account_credit_id: salPayable }],
  });
  db = payrollRes.db;
  const eur = db.records['res.currency'].find((c) => c.name === 'EUR');
  assert.ok(eur, 'EUR currency exists in seed');

  const cases = [
    ['account_default_receivable_id', mkAccount('CTL-AR', 'asset_receivable', { reconcile: true })],
    ['account_default_payable_id', mkAccount('CTL-AP', 'liability_payable', { reconcile: true })],
    ['outstanding_receipts_account_id', mkAccount('CTL-OR', 'asset_current', { reconcile: true })],
    ['outstanding_payments_account_id', mkAccount('CTL-OP', 'asset_current', { reconcile: true })],
    ['account_journal_suspense_account_id', mkAccount('CTL-SUSP', 'asset_current', { reconcile: true })],
    ['income_currency_exchange_account_id', mkAccount('CTL-FXG', 'income_other')],
    ['expense_currency_exchange_account_id', mkAccount('CTL-FXL', 'expense_other')],
    ['income_early_payment_discount_account_id', mkAccount('CTL-EPDG', 'income_other')],
    ['expense_early_payment_discount_account_id', mkAccount('CTL-EPDL', 'expense_other')],
    ['account_stock_valuation_id', mkAccount('CTL-STKV', 'asset_current')],
    ['account_stock_input_id', mkAccount('CTL-STKI', 'asset_current')],
    ['account_stock_output_id', mkAccount('CTL-STKO', 'asset_current')],
    ['account_cogs_id', mkAccount('CTL-COGS', 'expense_direct_cost')],
    ['account_price_difference_id', mkAccount('CTL-PDIFF', 'expense')],
    ['account_production_id', mkAccount('CTL-PROD', 'expense')],
    ['default_sale_journal_id', mkJournal('CTLS', 'sale', saleAcct)],
    ['default_purchase_journal_id', mkJournal('CTLP', 'purchase', purchAcct)],
    ['default_general_journal_id', genJournalId],
    ['intercompany_journal_id', mkJournal('CTLIC', 'purchase', purchAcct)],
    ['intercompany_rule', 'invoice_bill'],
    ['domestic_fiscal_position_id', fpRes.id],
    ['current_year_earnings_account_id', mkAccount('CTL-CYE', 'equity')],
    ['opening_equity_account_id', mkAccount('CTL-OPEQ', 'equity')],
    ['down_payment_account_id', mkAccount('CTL-DP', 'liability_current')],
    ['gain_account_id', mkAccount('CTL-GAIN', 'income_other')],
    ['loss_account_id', mkAccount('CTL-LOSS', 'expense_other')],
    ['rental_deposit_account_id', mkAccount('CTL-RDEP', 'liability_current')],
    ['rental_withheld_deposit_account_id', mkAccount('CTL-RWTH', 'income_other')],
    ['deferred_generation_method', 'manual_grouped'],
    ['deferred_amount_computation_method', 'full_months'],
    ['default_payroll_structure_id', payrollRes.id],
  ];

  for (const [field, val] of cases) {
    const edited = write(db, 'res.company', 1, { [field]: val });
    const diff = diffDb(db, edited);
    assert.throws(
      () => applyDiff(db, diff, { isAdmin: false }),
      /Only administrators can change lock dates or the audit trail or other company accounting settings/,
      `Expected non-admin diff for ${field} to be rejected`,
    );
    const applied = applyDiff(db, diff, { isAdmin: true });
    assert.equal(read(applied, 'res.company', 1)[field], val, `Admin diff for ${field} should persist`);
  }

  // currency_id is also admin-protected on res.company (use branch c2 with no tax units or child branches)
  const currencyEdited = write(db, 'res.company', c2.id, { currency_id: eur.id });
  const currencyDiff = diffDb(db, currencyEdited);
  assert.throws(
    () => applyDiff(db, currencyDiff, { isAdmin: false }),
    /Only administrators can change lock dates or the audit trail or other company accounting settings/,
  );
  const currencyApplied = applyDiff(db, currencyDiff, { isAdmin: true });
  assert.equal(read(currencyApplied, 'res.company', c2.id).currency_id, eur.id);
});

test('companyGuard validates changed outstanding accounts via sync for active, company/shared, asset_current and reconcilable, without blocking legacy stored values', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Other Outstanding Co' });
  db = c2.db;

  const mkAcc = (code, vals) => {
    const res = create(db, 'account.account', { code, name: `Acc ${code}`, ...vals });
    db = res.db;
    return res.id;
  };

  const validOwn = mkAcc('OUT-OWN', { account_type: 'asset_current', reconcile: true, company_id: 1 });
  const validShared = mkAcc('OUT-SHR', { account_type: 'asset_current', reconcile: true, company_id: null });
  const wrongType = mkAcc('OUT-EXP', { account_type: 'expense', reconcile: true, company_id: 1 });
  const nonReconcilable = mkAcc('OUT-NOREC', { account_type: 'asset_current', reconcile: false, company_id: 1 });
  const archived = mkAcc('OUT-ARC', { account_type: 'asset_current', reconcile: true, active: false, company_id: 1 });
  const otherCompany = mkAcc('OUT-C2', { account_type: 'asset_current', reconcile: true, company_id: c2.id });

  const stageCompanyPatch = (base, patch) => ({
    ...base,
    records: {
      ...base.records,
      'res.company': base.records['res.company'].map((c) => (c.id === 1 ? { ...c, ...patch } : c)),
    },
  });

  for (const field of ['outstanding_receipts_account_id', 'outstanding_payments_account_id']) {
    for (const badId of [wrongType, nonReconcilable, archived, otherCompany]) {
      const forged = stageCompanyPatch(db, { [field]: badId });
      assert.throws(
        () => applyDiff(db, diffDb(db, forged), { isAdmin: true }),
        /active, reconcilable current-asset account/i,
        `Expected ${field}=${badId} to be rejected by companyGuard`,
      );
    }

    const appliedOwn = applyDiff(db, diffDb(db, stageCompanyPatch(db, { [field]: validOwn })), { isAdmin: true });
    assert.equal(read(appliedOwn, 'res.company', 1)[field], validOwn);

    const appliedShared = applyDiff(db, diffDb(db, stageCompanyPatch(db, { [field]: validShared })), { isAdmin: true });
    assert.equal(read(appliedShared, 'res.company', 1)[field], validShared);

    // Pre-existing legacy stored invalid value must not block unrelated edits on res.company
    const legacyDb = stageCompanyPatch(db, { [field]: nonReconcilable });
    const unrelatedEdit = stageCompanyPatch(legacyDb, { phone: '+201000000000' });
    const syncedUnrelated = applyDiff(legacyDb, diffDb(legacyDb, unrelatedEdit), { isAdmin: true });
    assert.equal(read(syncedUnrelated, 'res.company', 1).phone, '+201000000000');
    assert.equal(read(syncedUnrelated, 'res.company', 1)[field], nonReconcilable);
  }
});

test('createCompany provisions valid bank suspense and outstanding accounts on the new company chart', () => {
  const seeded = seed();
  const c2 = createCompany(seeded, { name: 'Bank Ready Co' });
  const comp2 = read(c2.db, 'res.company', c2.id);

  // The chart installed for the new company carries the outstanding and suspense accounts it controls.
  const expected = [
    ['outstanding_receipts_account_id', '101402'],
    ['outstanding_payments_account_id', '101403'],
    ['account_journal_suspense_account_id', '101404'],
  ];
  for (const [field, expectedCode] of expected) {
    assert.ok(comp2[field], `Expected ${field} to be set on newly created company`);
    const acc = read(c2.db, 'account.account', comp2[field]);
    assert.ok(acc, `Account for ${field} exists`);
    assert.equal(acc.company_id, c2.id);
    assert.equal(acc.account_type, 'asset_current');
    assert.equal(acc.reconcile, true);
    assert.notEqual(acc.active, false);
    assert.equal(acc.code, expectedCode);
  }

  // A company created on an empty database gets the same chart accounts.
  const curr = create(emptyDb(), 'res.currency', { name: 'USD', rounding: 0.01, rate_ids: [{ date: '0001-01-01', rate: 1, company_id: null }] });
  const cleanCo = createCompany(curr.db, { name: 'Clean Co', currency_id: curr.id });
  const cleanRec = read(cleanCo.db, 'res.company', cleanCo.id);
  assert.equal(read(cleanCo.db, 'account.account', cleanRec.outstanding_receipts_account_id).code, '101402');
  assert.equal(read(cleanCo.db, 'account.account', cleanRec.outstanding_payments_account_id).code, '101403');
  assert.equal(read(cleanCo.db, 'account.account', cleanRec.account_journal_suspense_account_id).code, '101404');
});

test('non-admin sync can fill a missing bank suspense account with a valid company account, but cannot change an existing one or use an invalid account', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Missing Suspense Co', account_journal_suspense_account_id: null });
  db = c2.db;
  assert.equal(read(db, 'res.company', c2.id).account_journal_suspense_account_id, null);

  // 1. ensureBankSuspense filling missing suspense account passes non-admin diffDb + applyDiff
  const ensured = ensureBankSuspense(db, c2.id);
  const syncedFill = applyDiff(db, diffDb(db, ensured.db), { isAdmin: false });
  const filledComp = read(syncedFill, 'res.company', c2.id);
  assert.equal(filledComp.account_journal_suspense_account_id, ensured.id);
  const filledAcc = read(syncedFill, 'account.account', ensured.id);
  assert.equal(filledAcc.company_id, c2.id);
  assert.equal(filledAcc.account_type, 'asset_current');
  assert.equal(filledAcc.reconcile, true);

  // 2. Non-admin cannot change an already-set suspense account (even to another valid company account) or clear it
  const anotherValid = create(syncedFill, 'account.account', {
    code: '101499',
    name: 'Alt Suspense',
    account_type: 'asset_current',
    reconcile: true,
    company_id: c2.id,
  });
  const changedExisting = write(anotherValid.db, 'res.company', c2.id, { account_journal_suspense_account_id: anotherValid.id });
  assert.throws(
    () => applyDiff(anotherValid.db, diffDb(anotherValid.db, changedExisting), { isAdmin: false }),
    /Only administrators/,
  );
  const clearedExisting = {
    ...syncedFill,
    records: {
      ...syncedFill.records,
      'res.company': syncedFill.records['res.company'].map((c) => (c.id === c2.id ? { ...c, account_journal_suspense_account_id: null } : c)),
    },
  };
  assert.throws(
    () => applyDiff(syncedFill, diffDb(syncedFill, clearedExisting), { isAdmin: false }),
    /Only administrators/,
  );

  // 3. Non-admin filling missing suspense with wrong-type, non-reconcilable, inactive, shared, or other-company account is rejected
  const mkAcc = (code, vals) => {
    const res = create(db, 'account.account', { code, name: `Bad ${code}`, ...vals });
    db = res.db;
    return res.id;
  };
  const wrongType = mkAcc('SUSP-EXP', { account_type: 'expense', reconcile: true, company_id: c2.id });
  const nonReconcilable = mkAcc('SUSP-NOREC', { account_type: 'asset_current', reconcile: false, company_id: c2.id });
  const inactive = mkAcc('SUSP-INACT', { account_type: 'asset_current', reconcile: true, active: false, company_id: c2.id });
  const otherCompany = mkAcc('SUSP-C1', { account_type: 'asset_current', reconcile: true, company_id: 1 });
  const sharedAcc = mkAcc('SUSP-SHR', { account_type: 'asset_current', reconcile: true, company_id: null });

  for (const badId of [wrongType, nonReconcilable, inactive, otherCompany, sharedAcc]) {
    const stagedBad = {
      ...db,
      records: {
        ...db.records,
        'res.company': db.records['res.company'].map((c) => (c.id === c2.id ? { ...c, account_journal_suspense_account_id: badId } : c)),
      },
    };
    assert.throws(
      () => applyDiff(db, diffDb(db, stagedBad), { isAdmin: false }),
      /Only administrators/,
      `Expected non-admin fill with invalid suspense account ${badId} to be rejected`,
    );
  }
});

test('non-admin sync accepts the automatic repair of an archived company suspense account during bank booking', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Archived Suspense Co' });
  db = c2.db;
  const companyId = c2.id;
  const staleId = read(db, 'res.company', companyId).account_journal_suspense_account_id;

  // The stored suspense account is archived, so booking through a journal without its own suspense account repairs it.
  db = write(db, 'account.account', staleId, { active: false });
  assert.equal(read(db, 'account.account', staleId).active, false);

  const bankAcc = create(db, 'account.account', { code: '101461', name: 'Co2 Bank', account_type: 'asset_cash', company_id: companyId });
  const bankJournal = create(bankAcc.db, 'account.journal', { name: 'Co2 Bank', code: 'B2', type: 'bank', company_id: companyId, default_account_id: bankAcc.id });
  db = bankJournal.db;

  const lineCreated = create(db, 'account.bank.statement.line', {
    company_id: companyId,
    journal_id: bankJournal.id,
    date: '2026-06-02',
    payment_ref: 'Deposit on an archived suspense account',
    amount: 100,
  });
  const afterLine = applyDiff(db, diffDb(db, lineCreated.db), { isAdmin: false });

  // Booking replaces the archived suspense account; the repair syncs as a non-admin.
  const booked = bookBankMovement(afterLine, read(afterLine, 'account.bank.statement.line', lineCreated.id), companyId, { date: '2026-06-02', openAmount: 100 });
  const repairedId = read(booked.db, 'res.company', companyId).account_journal_suspense_account_id;
  assert.notEqual(repairedId, staleId, 'The archived suspense account was replaced');
  const synced = applyDiff(afterLine, diffDb(afterLine, booked.db), { isAdmin: false });
  assert.equal(read(synced, 'res.company', companyId).account_journal_suspense_account_id, repairedId);
  const repaired = read(synced, 'account.account', repairedId);
  assert.equal(repaired.company_id, companyId);
  assert.equal(repaired.account_type, 'asset_current');
  assert.equal(repaired.reconcile, true);
  assert.notEqual(repaired.active, false);

  // The repaired account is usable again, so replacing it stays admin-only.
  const other = create(synced, 'account.account', { code: '101462', name: 'Alt Suspense', account_type: 'asset_current', reconcile: true, company_id: companyId });
  const changed = write(other.db, 'res.company', companyId, { account_journal_suspense_account_id: other.id });
  assert.throws(
    () => applyDiff(other.db, diffDb(other.db, changed), { isAdmin: false }),
    /Only administrators/,
    'Expected a non-admin to keep replacing a usable suspense account admin-only',
  );
});

test('non-admin sync cannot replace a usable company suspense account because an archived journal books on it', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Archived Journal Suspense Co' });
  db = c2.db;
  const companyId = c2.id;
  const storedId = read(db, 'res.company', companyId).account_journal_suspense_account_id;

  // The journal that books on the stored suspense account is archived, so it can never trigger a repair of it.
  const journal = create(db, 'account.journal', { name: 'Co2 Bank', code: 'BJ2', type: 'bank', company_id: companyId, default_account_id: storedId });
  db = write(journal.db, 'account.journal', journal.id, { active: false });
  assert.equal(read(db, 'account.journal', journal.id).active, false);

  // The stored account stays usable, so replacing it stays admin-only.
  const base = db;
  const replacement = create(db, 'account.account', { code: '101463', name: 'Alt Suspense', account_type: 'asset_current', reconcile: true, company_id: companyId });
  const changed = write(replacement.db, 'res.company', companyId, { account_journal_suspense_account_id: replacement.id });
  assert.throws(
    () => applyDiff(base, diffDb(base, changed), { isAdmin: false }),
    /Only administrators/,
    'Expected an archived journal to keep a usable suspense account admin-only',
  );
});

test('non-admin sync cannot replace a usable company suspense account because a journal books its own suspense account', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Journal Suspense Co' });
  db = c2.db;
  const companyId = c2.id;
  const storedId = read(db, 'res.company', companyId).account_journal_suspense_account_id;

  // The journal books its suspense entries on its own account, so it never falls back to the company suspense account.
  const own = create(db, 'account.account', { code: '101464', name: 'Journal Suspense', account_type: 'asset_current', reconcile: true, company_id: companyId });
  db = own.db;
  const journal = create(db, 'account.journal', { name: 'Co2 Bank', code: 'BJ3', type: 'bank', company_id: companyId, default_account_id: storedId, suspense_account_id: own.id });
  db = journal.db;

  // The stored account stays usable, so replacing it stays admin-only.
  const base = db;
  const replacement = create(db, 'account.account', { code: '101465', name: 'Alt Suspense', account_type: 'asset_current', reconcile: true, company_id: companyId });
  const changed = write(replacement.db, 'res.company', companyId, { account_journal_suspense_account_id: replacement.id });
  assert.throws(
    () => applyDiff(base, diffDb(base, changed), { isAdmin: false }),
    /Only administrators/,
    'Expected a journal with its own suspense account to keep the company suspense account admin-only',
  );
});

test('non-admin sync still replaces a company suspense account an active journal without its own suspense account books on', () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Active Journal Suspense Co' });
  db = c2.db;
  const companyId = c2.id;
  const storedId = read(db, 'res.company', companyId).account_journal_suspense_account_id;

  // The journal is active and has no suspense account of its own, so booking on it falls back to the company account.
  const journal = create(db, 'account.journal', { name: 'Co2 Bank', code: 'BJ4', type: 'bank', company_id: companyId, default_account_id: storedId });
  db = journal.db;

  const base = db;
  const replacement = create(db, 'account.account', { code: '101466', name: 'Alt Suspense', account_type: 'asset_current', reconcile: true, company_id: companyId });
  const changed = write(replacement.db, 'res.company', companyId, { account_journal_suspense_account_id: replacement.id });
  const synced = applyDiff(base, diffDb(base, changed), { isAdmin: false });
  assert.equal(read(synced, 'res.company', companyId).account_journal_suspense_account_id, replacement.id);
});

test('bank reconciliation by a non-admin in a company created by createCompany succeeds end to end through sync', () => {
  const setupCompanyForReconcile = (extraCompanyVals = {}) => {
    let db = seed();
    const c2 = createCompany(db, { name: 'Non-Admin Reconcile Co', ...extraCompanyVals });
    db = c2.db;
    const bankAcc = create(db, 'account.account', { code: '101410', name: 'Co2 Bank', account_type: 'asset_cash', company_id: c2.id });
    const incomeAcc = create(bankAcc.db, 'account.account', { code: '400010', name: 'Co2 Sales', account_type: 'income', company_id: c2.id });
    const saleJournal = create(incomeAcc.db, 'account.journal', { name: 'Co2 Sales', code: 'S2', type: 'sale', company_id: c2.id, default_account_id: incomeAcc.id, invoice_sequence_prefix: 'S2/', invoice_sequence_next_number: 1 });
    const bankJournal = create(saleJournal.db, 'account.journal', { name: 'Co2 Bank', code: 'B2', type: 'bank', company_id: c2.id, default_account_id: bankAcc.id });
    db = write(bankJournal.db, 'res.company', c2.id, { default_sale_journal_id: saleJournal.id });
    const inv = create(db, 'account.move', {
      company_id: c2.id,
      journal_id: saleJournal.id,
      move_type: 'out_invoice',
      partner_id: 3,
      invoice_date: '2026-06-01',
      invoice_line_ids: [{ qty: 1, price_unit: 100, tax: 0, account_id: incomeAcc.id }],
    });
    db = postMove(inv.db, inv.id);
    return { db, companyId: c2.id, bankJournalId: bankJournal.id, invoiceId: inv.id };
  };

  // Case A: default createCompany already has suspense account set
  {
    const { db: base, companyId, bankJournalId, invoiceId } = setupCompanyForReconcile();
    const lineCreated = create(base, 'account.bank.statement.line', {
      company_id: companyId,
      journal_id: bankJournalId,
      date: '2026-06-02',
      payment_ref: 'Customer deposit',
      amount: 100,
    });
    const afterLine = applyDiff(base, diffDb(base, lineCreated.db), { isAdmin: false });
    const reconciled = reconcileWith(afterLine, read(afterLine, 'account.bank.statement.line', lineCreated.id), invoiceId);
    const synced = applyDiff(afterLine, diffDb(afterLine, reconciled), { isAdmin: false });
    assert.equal(read(synced, 'account.bank.statement.line', lineCreated.id).state, 'reconciled');
    assert.equal(read(synced, 'account.bank.statement.line', lineCreated.id).open_amount, 0);
    assert.equal(read(synced, 'account.move', invoiceId).amount_residual, 0);
  }

  // Case B: company starts without a suspense account; non-admin booking + reconciliation creates/fills it and syncs cleanly
  {
    const { db: base, companyId, bankJournalId, invoiceId } = setupCompanyForReconcile({ account_journal_suspense_account_id: null });
    assert.equal(read(base, 'res.company', companyId).account_journal_suspense_account_id, null);
    const lineCreated = create(base, 'account.bank.statement.line', {
      company_id: companyId,
      journal_id: bankJournalId,
      date: '2026-06-02',
      payment_ref: 'Customer deposit auto-suspense',
      amount: 100,
    });
    const afterLine = applyDiff(base, diffDb(base, lineCreated.db), { isAdmin: false });
    assert.ok(read(afterLine, 'res.company', companyId).account_journal_suspense_account_id);
    const reconciled = reconcileWith(afterLine, read(afterLine, 'account.bank.statement.line', lineCreated.id), invoiceId);
    const synced = applyDiff(afterLine, diffDb(afterLine, reconciled), { isAdmin: false });
    assert.equal(read(synced, 'account.bank.statement.line', lineCreated.id).state, 'reconciled');
    assert.equal(read(synced, 'account.bank.statement.line', lineCreated.id).open_amount, 0);
    assert.equal(read(synced, 'account.move', invoiceId).amount_residual, 0);
  }
});
