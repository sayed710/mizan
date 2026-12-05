import { test } from 'node:test';
import assert from 'node:assert/strict';

const { create, read, search, updateSettings, write } = await import('./orm.js');
const { seed } = await import('./seed.js');
const { accountInCompany, companyFilter, createCompany, setCompanies, visibleTo } = await import('./models/company.js');
const { accountCompanyIds } = await import('./models/account-company.js');
const { accountBalance, journalId, journalItems, postEntry, profitAndLoss } = await import('./models/ledger.js');
const { generalLedger, trialBalance } = await import('./models/reports.js');
const { models } = await import('./models/index.js');
const { applyDiff, diffDb } = await import('./sync.js');
const { migrate, SCHEMA_VERSION } = await import('./migrations.js');
const { translate } = await import('./i18n.js');

function setupTwoCompanies() {
  let db = seed();
  const c2Res = createCompany(db, { name: 'Branch Two' });
  db = c2Res.db;
  const c2Id = c2Res.id;
  const c1Misc = journalId(db, 'MISC', 1);
  const c2Misc = (db.records['account.journal'] ?? []).find((j) => j.company_id === c2Id && j.type === 'general').id;
  const c1Cash = search(db, 'account.account').find((a) => a.code === '101401' && accountInCompany(a, 1))?.id;
  const c2Cash = search(db, 'account.account').find((a) => a.code === '101401' && accountInCompany(a, c2Id))?.id;
  return { db, c2Id, c1Misc, c2Misc, c1Cash, c2Cash };
}

test('shared account with company_ids [1, 2] is selectable and postable in both companies, and derives company_id', () => {
  let { db, c2Id, c1Misc, c2Misc, c1Cash, c2Cash } = setupTwoCompanies();

  const created = create(db, 'account.account', {
    code: '651000',
    name: 'Group Shared Expense',
    account_type: 'expense',
    company_ids: [1, c2Id],
  });
  db = created.db;
  const sharedAcc = read(db, 'account.account', created.id);

  assert.deepEqual(sharedAcc.company_ids, [1, c2Id]);
  assert.equal(sharedAcc.company_id, 1);
  assert.deepEqual(accountCompanyIds(sharedAcc), [1, c2Id]);
  assert.equal(accountInCompany(sharedAcc, 1), true);
  assert.equal(accountInCompany(sharedAcc, c2Id), true);
  assert.equal(accountInCompany(sharedAcc, 999), false);

  // Selectable in both company 1 and company 2 via companyFilter, visibleTo, and move line domains
  const dbC1 = setCompanies(db, { current: 1, allowed: [1] });
  const dbC2 = setCompanies(db, { current: c2Id, allowed: [c2Id] });
  assert.ok(companyFilter(dbC1, dbC1.records['account.account'], 'account.account').some((a) => a.id === sharedAcc.id));
  assert.ok(companyFilter(dbC2, dbC2.records['account.account'], 'account.account').some((a) => a.id === sharedAcc.id));
  assert.equal(visibleTo(new Set([1]), 'account.account', sharedAcc, db), true);
  assert.equal(visibleTo(new Set([c2Id]), 'account.account', sharedAcc, db), true);

  const lineAccountDomain = models['account.move'].fields.line_ids.fields.account_id.domain;
  const invLineAccountDomain = models['account.move'].fields.invoice_line_ids.fields.account_id.domain;
  assert.equal(lineAccountDomain(sharedAcc, { company_id: 1 }, db), true);
  assert.equal(lineAccountDomain(sharedAcc, { company_id: c2Id }, db), true);
  assert.equal(invLineAccountDomain(sharedAcc, { company_id: c2Id }, db), true);

  // Postable in both companies while journal items keep their own company_id
  const entry1 = postEntry(db, {
    journal: c1Misc,
    company: 1,
    date: '2026-04-05',
    ref: 'Group Expense C1',
    lines: [{ account: sharedAcc.id, debit: 100 }, { account: c1Cash, credit: 100 }],
  });
  db = entry1.db;

  const entry2 = postEntry(db, {
    journal: c2Misc,
    company: c2Id,
    date: '2026-04-06',
    ref: 'Group Expense C2',
    lines: [{ account: sharedAcc.id, debit: 250 }, { account: c2Cash, credit: 250 }],
  });
  db = entry2.db;

  // Reports scoped to company 2 show only company 2's 250 item on the shared account
  const c2Items = journalItems(db, { company_id: c2Id }).filter((l) => l.account_id === sharedAcc.id);
  assert.equal(c2Items.length, 1);
  assert.equal(c2Items[0].debit, 250);
  assert.equal(c2Items[0].company_id, c2Id);

  const c2ActiveDb = updateSettings(db, { current_company_id: c2Id, allowed_company_ids: [c2Id] });
  const tb2 = trialBalance(c2ActiveDb, { company_id: c2Id });
  const tbRow2 = tb2.rows.find((r) => r.account.id === sharedAcc.id);
  assert.ok(tbRow2, 'company 2 trial balance must include shared account');
  assert.equal(tbRow2.debit, 250);
  assert.equal(tbRow2.end, 250);

  const gl2 = generalLedger(c2ActiveDb, { company_id: c2Id });
  const glAcc2 = gl2.rows.find((r) => r.account.id === sharedAcc.id);
  assert.ok(glAcc2);
  assert.equal(glAcc2.lines.length, 1);
  assert.equal(glAcc2.end, 250);

  const pnl2 = profitAndLoss(c2ActiveDb, { company_id: c2Id });
  assert.equal(pnl2.detail.expense.find((r) => r.account.id === sharedAcc.id)?.balance, 250);

  assert.equal(accountBalance(c2ActiveDb, sharedAcc), 250);
  const c1ActiveDb = updateSettings(db, { current_company_id: 1, allowed_company_ids: [1] });
  assert.equal(accountBalance(c1ActiveDb, sharedAcc), 100);
});

test('legacy shared and single-company accounts behave as before', () => {
  let { db, c2Id, c1Misc, c2Misc, c1Cash, c2Cash } = setupTwoCompanies();

  const legacyRes = create(db, 'account.account', {
    code: '652000',
    name: 'Legacy Shared Expense',
    account_type: 'expense',
  });
  db = legacyRes.db;
  const legacyAcc = read(db, 'account.account', legacyRes.id);
  assert.deepEqual(legacyAcc.company_ids, []);
  assert.equal('company_id' in legacyAcc, false);
  assert.equal(accountInCompany(legacyAcc, 1), true);
  assert.equal(accountInCompany(legacyAcc, c2Id), true);
  assert.equal(accountInCompany(legacyAcc, c2Id, { allowShared: false }), false);

  db = postEntry(db, {
    journal: c2Misc,
    company: c2Id,
    date: '2026-04-07',
    ref: 'Legacy Shared C2',
    lines: [{ account: legacyAcc.id, debit: 75 }, { account: c2Cash, credit: 75 }],
  }).db;
  assert.equal(journalItems(db, { company_id: c2Id }).filter((l) => l.account_id === legacyAcc.id).length, 1);

  const singleRes = create(db, 'account.account', {
    code: '653000',
    name: 'Company 1 Only Expense',
    account_type: 'expense',
    company_id: 1,
  });
  db = singleRes.db;
  const singleAcc = read(db, 'account.account', singleRes.id);
  assert.deepEqual(singleAcc.company_ids, [1]);
  assert.equal(singleAcc.company_id, 1);
  assert.equal(accountInCompany(singleAcc, c2Id), false);
  const dbC2 = setCompanies(db, { current: c2Id, allowed: [c2Id] });
  assert.equal(companyFilter(dbC2, dbC2.records['account.account'], 'account.account').some((a) => a.id === singleAcc.id), false);

  // Company 1 can post to singleAcc; company 2 cannot
  db = postEntry(db, {
    journal: c1Misc,
    company: 1,
    date: '2026-04-08',
    ref: 'Single C1',
    lines: [{ account: singleAcc.id, debit: 50 }, { account: c1Cash, credit: 50 }],
  }).db;
  assert.throws(
    () => postEntry(db, {
      journal: c2Misc,
      company: c2Id,
      date: '2026-04-08',
      ref: 'Single C2 Forbidden',
      lines: [{ account: singleAcc.id, debit: 50 }, { account: c2Cash, credit: 50 }],
    }),
    /belongs to another company/,
  );
});

test('removing a company from company_ids is refused when it has journal items and allowed when unused', () => {
  let { db, c2Id, c1Misc, c2Misc, c1Cash, c2Cash } = setupTwoCompanies();
  const c3 = createCompany(db, { name: 'Branch Three' });
  db = c3.db;
  const unusedCompanyId = c3.id;
  assert.notEqual(unusedCompanyId, c2Id);

  const created = create(db, 'account.account', {
    code: '654000',
    name: 'Shared Multi Entry',
    account_type: 'expense',
    company_ids: [1, c2Id, unusedCompanyId],
  });
  db = created.db;
  db = postEntry(db, {
    journal: c1Misc,
    company: 1,
    date: '2026-04-09',
    ref: 'Entry C1',
    lines: [{ account: created.id, debit: 30 }, { account: c1Cash, credit: 30 }],
  }).db;
  db = postEntry(db, {
    journal: c2Misc,
    company: c2Id,
    date: '2026-04-09',
    ref: 'Entry C2',
    lines: [{ account: created.id, debit: 40 }, { account: c2Cash, credit: 40 }],
  }).db;

  // Removing unused company succeeds
  const pruned = write(db, 'account.account', created.id, { company_ids: [1, c2Id] });
  assert.deepEqual(read(pruned, 'account.account', created.id).company_ids, [1, c2Id]);

  // Removing company 2 (which has journal items on the account) is refused via write and applyDiff
  assert.throws(
    () => write(pruned, 'account.account', created.id, { company_ids: [1] }),
    /You can't unlink this company from this account since there are some journal items linked to it/,
  );
  const editedC2Removed = write({ ...pruned }, 'account.account', created.id, { company_ids: [1, c2Id] });
  const forcedRemove = {
    upserts: {
      'account.account': [{ ...read(editedC2Removed, 'account.account', created.id), company_ids: [1] }],
    },
  };
  assert.throws(
    () => applyDiff(pruned, forcedRemove, { isAdmin: true }),
    /You can't unlink this company from this account since there are some journal items linked to it/,
  );
});

test('non-admin cannot change company_ids via sync and field metadata marks Companies adminOnly with Arabic labels', () => {
  let { db, c2Id } = setupTwoCompanies();
  const accRes = create(db, 'account.account', {
    code: '655000',
    name: 'Admin Managed Shared',
    account_type: 'expense',
    company_ids: [1],
  });
  db = accRes.db;

  // Non-admin trying to add company 2 via diffDb + applyDiff is refused
  const clientEdited = write(db, 'account.account', accRes.id, { company_ids: [1, c2Id] });
  const diff = diffDb(db, clientEdited);
  assert.throws(
    () => applyDiff(db, diff, { isAdmin: false, author: 'Bookkeeper' }),
    /Only administrators can change account companies/,
  );

  // Admin applying the exact same diff succeeds
  const adminApplied = applyDiff(db, diff, { isAdmin: true, author: 'Admin' });
  assert.deepEqual(read(adminApplied, 'account.account', accRes.id).company_ids, [1, c2Id]);

  // Non-admin trying to remove a company is also refused
  const clientRemoved = write(adminApplied, 'account.account', accRes.id, { company_ids: [1] });
  assert.throws(
    () => applyDiff(adminApplied, diffDb(adminApplied, clientRemoved), { isAdmin: false, author: 'Bookkeeper' }),
    /Only administrators can change account companies/,
  );

  // Non-admin creating a multi-company account directly via sync is refused
  const newMultiClient = create(adminApplied, 'account.account', {
    code: '656000',
    name: 'Forged Multi Account',
    account_type: 'expense',
    company_ids: [1, c2Id],
  }).db;
  assert.throws(
    () => applyDiff(adminApplied, diffDb(adminApplied, newMultiClient), { isAdmin: false, author: 'Bookkeeper' }),
    /Only administrators can change account companies/,
  );

  // Company-restricted admin cannot add or remove companies outside their allowed company set
  const restrictedClient = write(adminApplied, 'account.account', accRes.id, { company_ids: [1] });
  assert.throws(
    () => applyDiff(adminApplied, diffDb(adminApplied, restrictedClient), { isAdmin: true, companies: new Set([1]), author: 'C1Admin' }),
    /No access to this company's account\.account records/,
  );

  // Non-admin editing an unrelated field still succeeds
  const renamed = write(adminApplied, 'account.account', accRes.id, { name: 'Renamed By Staff' });
  const renamedApplied = applyDiff(adminApplied, diffDb(adminApplied, renamed), { isAdmin: false, author: 'Bookkeeper' });
  assert.equal(read(renamedApplied, 'account.account', accRes.id).name, 'Renamed By Staff');

  // Form metadata & Arabic translations
  const companyIdsField = models['account.account'].fields.company_ids;
  assert.equal(companyIdsField.label, 'Companies');
  assert.equal(companyIdsField.adminOnly, true);
  assert.equal(companyIdsField.multiCompanyOnly, true);
  assert.equal(translate('Companies', 'ar'), 'الشركات');
  assert.notEqual(translate('Only administrators can change account companies', 'ar'), 'Only administrators can change account companies');
  assert.notEqual(
    translate("You can't unlink this company from this account since there are some journal items linked to it.", 'ar'),
    "You can't unlink this company from this account since there are some journal items linked to it.",
  );
});

test('migration 95 account-company-ids populates company_ids for owned accounts and leaves shared empty', () => {
  assert.equal(SCHEMA_VERSION, 95);
  const base = seed();
  const pre95 = {
    ...base,
    schema_version: 90,
    records: {
      ...base.records,
      'account.account': [
        { id: 1, code: '101401', name: 'Bank C1', account_type: 'asset_cash', company_id: 1, active: true, tax_ids: [] },
        { id: 2, code: '101401', name: 'Bank C2', account_type: 'asset_cash', company_id: 2, active: true, tax_ids: [] },
        { id: 3, code: '400000', name: 'Shared Sales', account_type: 'income', active: true, tax_ids: [] },
        { id: 4, code: '600000', name: 'Legacy Null', account_type: 'expense', company_id: null, active: true, tax_ids: [] },
      ],
    },
  };
  const migrated = migrate(pre95, SCHEMA_VERSION);
  assert.equal(migrated.schema_version, 95);

  const byId = new Map(migrated.records['account.account'].map((a) => [a.id, a]));
  assert.deepEqual(byId.get(1).company_ids, [1]);
  assert.equal(byId.get(1).company_id, 1);
  assert.deepEqual(byId.get(2).company_ids, [2]);
  assert.equal(byId.get(2).company_id, 2);
  assert.deepEqual(byId.get(3).company_ids, []);
  assert.equal('company_id' in byId.get(3), false);
  assert.deepEqual(byId.get(4).company_ids, []);
  assert.equal('company_id' in byId.get(4), false);

  const again = migrate(migrated, SCHEMA_VERSION);
  assert.equal(again, migrated);
});
