import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { create, read, write, setActiveCompany, getActiveCompany } from './orm.js';
import { cashBasisEnabled } from './models/cash-basis-setting.js';
import { applyDiff, diffDb } from './sync.js';

function cleanSeed() {
  const base = seed();
  return {
    ...base,
    records: {
      ...base.records,
      'account.tax': base.records['account.tax'].map((tax) =>
        tax.tax_exigibility === 'on_payment' ? { ...tax, active: false } : tax,
      ),
    },
  };
}

function withLegacyCompany(base, companyId, patch) {
  return {
    ...base,
    records: {
      ...base.records,
      'res.company': base.records['res.company'].map((c) => (c.id === companyId ? { ...c, ...patch } : c)),
    },
  };
}

function makeOnPaymentTax(db, { companyId = 1, active = true, name = 'CB Tax' } = {}) {
  let targetDb = db;
  let acc = targetDb.records['account.account'].find((a) => (a.company_id ?? 1) === companyId);
  if (!acc) {
    const createdAcc = create(targetDb, 'account.account', {
      name: `Co${companyId} Trans`,
      code: `2511${String(companyId).padStart(2, '0')}`,
      account_type: 'liability_current',
      company_id: companyId,
    });
    targetDb = createdAcc.db;
    acc = read(targetDb, 'account.account', createdAcc.id);
  }
  return create(targetDb, 'account.tax', {
    name,
    company_id: companyId,
    type_tax_use: 'sale',
    amount: 14,
    amount_type: 'percent',
    tax_exigibility: 'on_payment',
    active,
    cash_basis_transition_account_id: acc.id,
  });
}

test('cashBasisEnabled: numeric company lookup, legacy inference, and explicit false precedence', () => {
  let db = cleanSeed();
  const c2 = create(db, 'res.company', { name: 'Second Co' });
  db = c2.db;

  // Legacy missing flag (undefined) with no journal and no on_payment tax -> false
  db = withLegacyCompany(db, 1, { tax_exigibility: undefined, tax_cash_basis_journal_id: null });
  db = withLegacyCompany(db, c2.id, { tax_exigibility: undefined, tax_cash_basis_journal_id: null });
  assert.equal(cashBasisEnabled(db, 1), false);
  assert.equal(cashBasisEnabled(db, c2.id), false);

  // Legacy missing flag inferred true from matching existing journal
  const journal = db.records['account.journal'].find((j) => (j.company_id ?? 1) === 1);
  const withJournal = withLegacyCompany(db, 1, { tax_exigibility: undefined, tax_cash_basis_journal_id: journal.id });
  assert.equal(cashBasisEnabled(withJournal, 1), true);
  assert.equal(cashBasisEnabled(withJournal, c2.id), false);

  // Explicit false overrides legacy journal
  const explicitFalseWithJournal = withLegacyCompany(withJournal, 1, { tax_exigibility: false });
  assert.equal(cashBasisEnabled(explicitFalseWithJournal, 1), false);

  // Legacy missing flag inferred true from active same-company on_payment tax, not archived or other-company
  const archivedTax = makeOnPaymentTax(db, { companyId: 1, active: false, name: 'Archived CB' });
  assert.equal(cashBasisEnabled(archivedTax.db, 1), false);

  const otherCoAcc = create(db, 'account.account', { name: 'Co2 Acc', code: '251109', account_type: 'liability_current', company_id: c2.id });
  const otherCoTax = create(otherCoAcc.db, 'account.tax', {
    name: 'Co2 CB',
    company_id: c2.id,
    type_tax_use: 'sale',
    amount: 10,
    amount_type: 'percent',
    tax_exigibility: 'on_payment',
    active: true,
    cash_basis_transition_account_id: otherCoAcc.id,
  });
  assert.equal(cashBasisEnabled(otherCoTax.db, 1), false);
  assert.equal(cashBasisEnabled(otherCoTax.db, c2.id), true);

  // Explicit false overrides active same-company on_payment tax
  const explicitFalseWithTax = withLegacyCompany(otherCoTax.db, c2.id, { tax_exigibility: false });
  assert.equal(cashBasisEnabled(explicitFalseWithTax, c2.id), false);
});

test('disabling Cash Basis guards active same-company tax but permits archived or other-company tax', () => {
  let db = cleanSeed();
  const c2 = create(db, 'res.company', { name: 'Other Co' });
  db = c2.db;
  db = write(db, 'res.company', 1, { tax_exigibility: true });

  // Active same-company on_payment tax blocks disabling via write and applyDiff
  const activeTax = makeOnPaymentTax(db, { companyId: 1, active: true, name: 'Active CB' });
  assert.throws(
    () => write(activeTax.db, 'res.company', 1, { tax_exigibility: false }),
    /Disable or change cash-basis taxes before turning off Cash Basis/,
  );
  const afterDb = withLegacyCompany(activeTax.db, 1, { tax_exigibility: false });
  const actualDiff = diffDb(activeTax.db, afterDb);
  assert.throws(
    () => applyDiff(activeTax.db, actualDiff, { isAdmin: true }),
    /Disable or change cash-basis taxes before turning off Cash Basis/,
  );

  // Archived same-company tax permits disabling
  const archivedDb = write(activeTax.db, 'account.tax', activeTax.id, { active: false });
  const disabledAfterArchive = write(archivedDb, 'res.company', 1, { tax_exigibility: false });
  assert.equal(read(disabledAfterArchive, 'res.company', 1).tax_exigibility, false);

  // Active other-company tax permits disabling company 1
  let db2 = write(db, 'res.company', c2.id, { tax_exigibility: true });
  const c2Acc = create(db2, 'account.account', { name: 'Co2 Trans', code: '251108', account_type: 'liability_current', company_id: c2.id });
  db2 = create(c2Acc.db, 'account.tax', {
    name: 'Co2 Active CB',
    company_id: c2.id,
    type_tax_use: 'sale',
    amount: 10,
    amount_type: 'percent',
    tax_exigibility: 'on_payment',
    active: true,
    cash_basis_transition_account_id: c2Acc.id,
  }).db;
  const disabledCo1 = write(db2, 'res.company', 1, { tax_exigibility: false });
  assert.equal(read(disabledCo1, 'res.company', 1).tax_exigibility, false);
});

test('admin-only persisted option and on_payment tax blocked on explicit false while legacy missing flag works', () => {
  let db = cleanSeed();
  // Admin can persist tax_exigibility
  db = write(db, 'res.company', 1, { tax_exigibility: true });
  assert.equal(read(db, 'res.company', 1).tax_exigibility, true);

  // Non-admin cannot change tax_exigibility
  const proposed = withLegacyCompany(db, 1, { tax_exigibility: false });
  const actualDiff = diffDb(db, proposed);
  assert.throws(
    () => applyDiff(db, actualDiff, { isAdmin: false }),
    /admin|permission|allowed/i,
  );

  // Explicit false blocks creating new on_payment tax
  const explicitFalseDb = write(db, 'res.company', 1, { tax_exigibility: false });
  assert.throws(
    () => makeOnPaymentTax(explicitFalseDb, { companyId: 1, active: true, name: 'Blocked CB' }),
    /Enable Cash Basis for the tax company first/,
  );

  // Legacy missing flag (undefined) still allows creating on_payment tax
  const legacyDb = withLegacyCompany(explicitFalseDb, 1, { tax_exigibility: undefined });
  const created = makeOnPaymentTax(legacyDb, { companyId: 1, active: true, name: 'Legacy Allowed CB' });
  assert.equal(read(created.db, 'account.tax', created.id).tax_exigibility, 'on_payment');
});

test('shared on_payment tax: legacy inference, disable guard for second company, and explicit false rejection', () => {
  let db = cleanSeed();
  const c2 = create(db, 'res.company', { name: 'Second Co' });
  db = c2.db;

  const sharedAcc = create(db, 'account.account', {
    name: 'Shared Trans',
    code: '251199',
    account_type: 'liability_current',
    company_id: null,
  });
  db = sharedAcc.db;

  // Archived shared on_payment tax does not infer legacy mode or block disable for second company
  const archivedShared = create(db, 'account.tax', {
    name: 'Archived Shared CB',
    company_id: null,
    type_tax_use: 'sale',
    amount: 14,
    amount_type: 'percent',
    tax_exigibility: 'on_payment',
    active: false,
    cash_basis_transition_account_id: sharedAcc.id,
  });
  const legacyC2Archived = withLegacyCompany(archivedShared.db, c2.id, {
    tax_exigibility: undefined,
    tax_cash_basis_journal_id: null,
  });
  assert.equal(cashBasisEnabled(legacyC2Archived, c2.id), false);
  const disabledAfterArchived = write(
    write(archivedShared.db, 'res.company', c2.id, { tax_exigibility: true }),
    'res.company',
    c2.id,
    { tax_exigibility: false },
  );
  assert.equal(read(disabledAfterArchived, 'res.company', c2.id).tax_exigibility, false);

  // Active shared on_payment tax infers legacy mode for second company and blocks disable
  const activeShared = write(archivedShared.db, 'account.tax', archivedShared.id, { active: true });
  const legacyC2Active = withLegacyCompany(activeShared, c2.id, {
    tax_exigibility: undefined,
    tax_cash_basis_journal_id: null,
  });
  assert.equal(cashBasisEnabled(legacyC2Active, c2.id), true);
  assert.throws(
    () => write(write(activeShared, 'res.company', c2.id, { tax_exigibility: true }), 'res.company', c2.id, { tax_exigibility: false }),
    /Disable or change cash-basis taxes before turning off Cash Basis/,
  );

  // Company 2 explicitly false rejects new shared on_payment and converting company-1 tax to shared,
  // while owned company-1 on_payment tax remains valid (even when active company is 1)
  let dbCo2False = write(db, 'res.company', 1, { tax_exigibility: true });
  dbCo2False = write(dbCo2False, 'res.company', c2.id, { tax_exigibility: false });

  const prevActiveCompany = getActiveCompany();
  setActiveCompany(1);
  try {
    assert.throws(
      () => create(dbCo2False, 'account.tax', {
        name: 'New Shared CB',
        company_id: null,
        type_tax_use: 'sale',
        amount: 14,
        amount_type: 'percent',
        tax_exigibility: 'on_payment',
        active: true,
        cash_basis_transition_account_id: sharedAcc.id,
      }),
      /Enable Cash Basis for the tax company first/,
    );

    const ownedCo1 = makeOnPaymentTax(dbCo2False, { companyId: 1, active: true, name: 'Owned Co1 CB' });
    assert.equal(read(ownedCo1.db, 'account.tax', ownedCo1.id).tax_exigibility, 'on_payment');
    assert.throws(
      () => write(ownedCo1.db, 'account.tax', ownedCo1.id, { company_id: null }),
      /Enable Cash Basis for the tax company first/,
    );
  } finally {
    setActiveCompany(prevActiveCompany);
  }
});
