import './models/index.js';
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
import { applyFilters, create, read, search, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './registry.js';
import { accountId, journalId } from './models/ledger.js';
import { postMove, reverseDepreciation } from './models/accounting.js';
import { setCompanies } from './models/company.js';
import {
  activateDepreciation,
  assetModels,
  confirmAsset,
  createLedgerVariant,
  cancelAsset,
  depreciationReport,
  disposeAsset,
  modifyAsset,
  postDepreciation,
} from './models/assets.js';
import { assetAccounts } from './test-support/asset-accounts.js';
import { setupDom, find } from './test-support/dom.js';
const findAll = (node, pred) => [...(pred(node) ? [node] : []), ...(node?.childNodes ?? []).flatMap((c) => findAll(c, pred))];
import { applyDiff, diffDb } from './sync.js';

function setupLedgerEnv(base = seed()) {
  const accounts = assetAccounts(base);
  const comp2 = create(base, 'res.company', { name: 'Second Co' });
  const ifrsJournal = create(comp2.db, 'account.journal', {
    name: 'IFRS Depreciation',
    code: 'IFRS',
    type: 'general',
    company_id: 1,
  });
  const taxJournal = create(ifrsJournal.db, 'account.journal', {
    name: 'Tax Depreciation',
    code: 'TAXD',
    type: 'general',
    company_id: 1,
  });
  const otherCoJournal = create(taxJournal.db, 'account.journal', {
    name: 'Other Co Journal',
    code: 'OTHJ',
    type: 'general',
    company_id: comp2.id,
  });
  const ifrsGroup = create(otherCoJournal.db, 'account.journal.group', {
    name: 'IFRS',
    company_id: 1,
    journal_ids: [ifrsJournal.id],
  });
  const taxGroup = create(ifrsGroup.db, 'account.journal.group', {
    name: 'Tax',
    company_id: 1,
    journal_ids: [taxJournal.id],
  });
  const otherCoGroup = create(taxGroup.db, 'account.journal.group', {
    name: 'Other IFRS',
    company_id: comp2.id,
    journal_ids: [otherCoJournal.id],
  });
  const varDepAcc = create(otherCoGroup.db, 'account.account', {
    code: '152100',
    name: 'IFRS Accumulated Depreciation',
    account_type: 'asset_fixed',
    company_id: 1,
  });
  const varExpAcc = create(varDepAcc.db, 'account.account', {
    code: '680100',
    name: 'IFRS Depreciation Expense',
    account_type: 'expense_depreciation',
    company_id: 1,
  });
  const varRecAcc = create(varExpAcc.db, 'account.account', {
    code: '750100',
    name: 'IFRS Depreciation Recovery',
    account_type: 'income',
    company_id: 1,
  });
  const main = create(varRecAcc.db, 'account.asset', {
    ...accounts,
    name: 'CNC Machine',
    acquisition_date: '2026-01-01',
    original_value: 1000,
    salvage_value: 0,
    method: 'linear',
    method_number: 5,
    method_period: '12',
    company_id: 1,
  });
  return {
    db: main.db,
    mainId: main.id,
    comp2Id: comp2.id,
    ifrsGroupId: ifrsGroup.id,
    taxGroupId: taxGroup.id,
    otherCoGroupId: otherCoGroup.id,
    ifrsJournalId: ifrsJournal.id,
    taxJournalId: taxJournal.id,
    otherCoJournalId: otherCoJournal.id,
    varDepAccId: varDepAcc.id,
    varExpAccId: varExpAcc.id,
    varRecAccId: varRecAcc.id,
  };
}

test('1. account.asset declares Multi-Ledgers fields, labels, tabs, smart buttons, and list filters', () => {
  const def = models['account.asset'];
  assert.equal(def.fields.ledger_group_id.label, 'Multi-Ledgers');
  assert.equal(def.fields.ledger_group_id.relation, 'account.journal.group');
  assert.equal(def.fields.main_variant_id.label, 'Main Asset');
  assert.equal(def.fields.main_variant_id.relation, 'account.asset');
  assert.equal(def.fields.variant_ids.label, 'Ledger Variants');
  assert.equal(def.fields.variant_ids.type, 'one2many');
  assert.equal(def.fields.ledger_journal_id.label, 'Ledger Journal');
  assert.equal(def.fields.ledger_journal_id.relation, 'account.journal');
  assert.equal(def.fields.account_recovery_id.label, 'Recovery Account');
  assert.equal(def.fields.account_recovery_id.relation, 'account.account');

  assert.equal(def.fields.variant_ids.fields.account_depreciation_id.label, 'Accumulated Account');
  assert.equal(def.fields.variant_ids.fields.account_depreciation_expense_id.label, 'Expense Account');
  assert.equal(def.fields.variant_ids.fields.account_recovery_id.label, 'Recovery Account');

  assert.ok(def.form.tabs.some((tab) => tab.label === 'Multi-Ledgers'));
  assert.ok(def.form.buttons.some((btn) => btn.label === 'Create Ledger Variant'));
  const smartVariants = def.form.smart.find((s) => s.label === 'Ledger Variants');
  assert.ok(smartVariants);
  assert.equal(smartVariants.field, 'main_variant_id');
  assert.equal(smartVariants.filter, 'ledger_variants');
  assert.deepEqual(def.defaultFilters, ['main_assets']);
  assert.ok(def.filters.flat().some((f) => f.id === 'ledger_variants' && f.label === 'Ledger Variants'));
});

test('2. Create Ledger Variant action copies core values, leaves method/duration editable while draft, and computes variant_ids', () => {
  const env = setupLedgerEnv();
  let db = env.db;
  const createBtn = assetModels['account.asset'].form.buttons.find((b) => b.label === 'Create Ledger Variant');
  assert.equal(createBtn.when(read(db, 'account.asset', env.mainId)), true);

  const wizard = createBtn.wizard(db, read(db, 'account.asset', env.mainId));
  assert.equal(wizard.title, 'Create Ledger Variant');
  assert.deepEqual(wizard.fields.map((f) => f.name), ['ledger_group_id', 'ledger_journal_id']);
  assert.deepEqual(
    wizard.onchange({ ledger_group_id: env.ifrsGroupId }, 'ledger_group_id', db),
    { ledger_journal_id: env.ifrsJournalId },
  );

  const actionRes = createBtn.run(db, read(db, 'account.asset', env.mainId), {
    ledger_group_id: env.ifrsGroupId,
    ledger_journal_id: env.ifrsJournalId,
  });
  db = actionRes.db;

  const main = read(db, 'account.asset', env.mainId);
  assert.equal(main.variant_ids.length, 1);
  const variant = read(db, 'account.asset', main.variant_ids[0].id);
  assert.equal(actionRes.go, `#/accounting/assets/${variant.id}`);
  assert.equal(variant.main_variant_id, main.id);
  assert.equal(variant.ledger_group_id, env.ifrsGroupId);
  assert.equal(variant.ledger_journal_id, env.ifrsJournalId);
  assert.equal(variant.company_id, main.company_id);
  assert.equal(variant.original_value, main.original_value);
  assert.equal(variant.acquisition_date, main.acquisition_date);
  assert.equal(variant.account_asset_id, main.account_asset_id);
  assert.equal(variant.account_depreciation_id, main.account_depreciation_id);
  assert.equal(variant.account_depreciation_expense_id, main.account_depreciation_expense_id);
  assert.equal(variant.state, 'draft');
  assert.equal(createBtn.when(variant), false, 'variants cannot create nested variants');

  // Variant method/duration and accounts are editable while draft
  db = write(db, 'account.asset', variant.id, {
    method: 'degressive',
    method_number: 2,
    method_progress_factor: 0.4,
    account_depreciation_id: env.varDepAccId,
    account_depreciation_expense_id: env.varExpAccId,
    account_recovery_id: env.varRecAccId,
  });
  const edited = read(db, 'account.asset', variant.id);
  assert.equal(edited.method, 'degressive');
  assert.equal(edited.method_number, 2);
  assert.equal(edited.account_depreciation_id, env.varDepAccId);
  assert.equal(edited.account_depreciation_expense_id, env.varExpAccId);
  assert.equal(edited.account_recovery_id, env.varRecAccId);

  // Confirming main allows creating variant from running main too
  db = confirmAsset(db, read(db, 'account.asset', env.mainId));
  assert.equal(createBtn.when(read(db, 'account.asset', env.mainId)), true);
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.taxGroupId,
    ledgerJournalId: env.taxJournalId,
  });
  assert.equal(read(db, 'account.asset', env.mainId).variant_ids.length, 2);
});

test('3. Guards reject mismatched journal/group/company/value/date, duplicates, chains, immutability, and premature confirm/delete/cancel (ORM + diffDb/applyDiff)', () => {
  const env = setupLedgerEnv();
  let db = env.db;
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
  });
  const variant = read(db, 'account.asset', env.mainId).variant_ids[0];

  const assertRejectedEverywhere = (mutate, pattern) => {
    const forged = structuredClone(db);
    mutate(forged);
    assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), pattern);
  };

  // Ledger journal must belong to variant's ledger group and same company
  assert.throws(
    () => write(db, 'account.asset', variant.id, { ledger_journal_id: env.taxJournalId }),
    /selected multi-ledger/i,
  );
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === variant.id).ledger_journal_id = env.taxJournalId;
  }, /selected multi-ledger/i);
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === variant.id).ledger_journal_id = env.otherCoJournalId;
  }, /asset company/i);
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === variant.id).ledger_group_id = env.otherCoGroupId;
  }, /asset company/i);

  // Variant company, original_value, acquisition_date must match main asset
  assert.throws(
    () => write(db, 'account.asset', variant.id, { company_id: env.comp2Id }),
    /match the main asset|asset company|accounts must be active/i,
  );
  assert.throws(
    () => write(db, 'account.asset', variant.id, { original_value: 2000 }),
    /original value must match/i,
  );
  assert.throws(
    () => write(db, 'account.asset', variant.id, { acquisition_date: '2026-02-01' }),
    /acquisition date must match/i,
  );
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === variant.id).original_value = 999;
  }, /original value must match/i);
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === variant.id).acquisition_date = '2026-03-01';
  }, /acquisition date must match/i);
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === env.mainId).original_value = 1500;
  }, /original value must match/i);

  // One variant per (main asset, ledger group)
  assert.throws(
    () => createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
      ledgerGroupId: env.ifrsGroupId,
      ledgerJournalId: env.ifrsJournalId,
    }),
    /already exists/i,
  );

  // No chains: variant cannot be a main asset
  assert.throws(
    () => create(db, 'account.asset', {
      ...assetAccounts(db),
      name: 'Chain Variant',
      main_variant_id: variant.id,
      ledger_group_id: env.taxGroupId,
      ledger_journal_id: env.taxJournalId,
      acquisition_date: '2026-01-01',
      original_value: 1000,
    }),
    /cannot be the main asset of another variant/i,
  );
  assertRejectedEverywhere((f) => {
    const mainRec = f.records['account.asset'].find((a) => a.id === env.mainId);
    mainRec.main_variant_id = variant.id;
    mainRec.ledger_group_id = env.taxGroupId;
    mainRec.ledger_journal_id = env.taxJournalId;
  }, /cannot be the main asset of another variant/i);

  // Confirming variant requires main asset confirmed
  assert.throws(
    () => confirmAsset(db, read(db, 'account.asset', variant.id)),
    /Confirm the main asset/i,
  );
  assertRejectedEverywhere((f) => {
    const varRec = f.records['account.asset'].find((a) => a.id === variant.id);
    varRec.state = 'open';
  }, /Confirm the main asset/i);

  // Confirm main, then confirm variant
  db = confirmAsset(db, read(db, 'account.asset', env.mainId));
  db = confirmAsset(db, read(db, 'account.asset', variant.id));

  // main_variant_id and ledger_group_id immutable once not draft
  assert.throws(
    () => write(db, 'account.asset', variant.id, { ledger_group_id: env.taxGroupId, ledger_journal_id: env.taxJournalId }),
    /core asset fields/i,
  );
  assert.throws(
    () => write(db, 'account.asset', variant.id, { main_variant_id: null }),
    /Select a main asset|core asset fields/i,
  );
  assertRejectedEverywhere((f) => {
    const v = f.records['account.asset'].find((a) => a.id === variant.id);
    v.ledger_group_id = env.taxGroupId;
    v.ledger_journal_id = env.taxJournalId;
  }, /core asset fields/i);

  // Variant cannot be deleted or cancelled on its own while main asset is running
  assert.throws(
    () => unlink(db, 'account.asset', [variant.id]),
    /while its main asset is running/i,
  );
  assert.throws(
    () => cancelAsset(db, read(db, 'account.asset', variant.id)),
    /while its main asset is running/i,
  );
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === variant.id).state = 'cancel';
  }, /while its main asset is running/i);

  // Forged direct diff deleting main without cancelling/deleting variant or cancelling main without variant fails
  assertRejectedEverywhere((f) => {
    f.records['account.asset'].find((a) => a.id === env.mainId).state = 'cancel';
  }, /Cancel all ledger variants/i);
});

test('4. Posting: variant depreciation uses ledger_journal_id & variant accounts; cost never re-posted; forged journal rejected', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    methodNumber: 2,
  });
  const variantId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', variantId));

  // Variant cannot link a bill or source_move_id (asset cost belongs to main only)
  const forgedCost = structuredClone(db);
  forgedCost.records['account.asset'].find((a) => a.id === variantId).bill_id = 999999;
  assert.throws(() => applyDiff(db, diffDb(db, forgedCost), { isAdmin: true }), /re-post asset cost/i);

  const movesBefore = (db.records['account.move'] ?? []).length;
  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', variantId), '2026-12-31');
  assert.equal((db.records['account.move'] ?? []).length, movesBefore + 2);

  const mainMoveId = read(db, 'account.asset', env.mainId).depreciation_ids.find((l) => l.posted).move_id;
  const varMoveId = read(db, 'account.asset', variantId).depreciation_ids.find((l) => l.posted).move_id;
  const mainMove = read(db, 'account.move', mainMoveId);
  const varMove = read(db, 'account.move', varMoveId);

  assert.equal(mainMove.journal_id, journalId(db, 'MISC', 1));
  assert.equal(varMove.journal_id, env.ifrsJournalId);
  assert.equal(varMove.line_ids.find((l) => l.debit > 0).account_id, env.varExpAccId);
  assert.equal(varMove.line_ids.find((l) => l.debit > 0).debit, 500);
  assert.equal(varMove.line_ids.find((l) => l.credit > 0).account_id, env.varDepAccId);
  assert.equal(varMove.line_ids.find((l) => l.credit > 0).credit, 500);

  // Sync round-trip succeeds for legitimate variant depreciation posting
  const postStep = postDepreciation(db, read(db, 'account.asset', variantId), '2027-12-31');
  const synced = applyDiff(db, diffDb(db, postStep), { isAdmin: false });
  assert.equal(read(synced, 'account.asset', variantId).state, 'close');
  assert.equal(read(synced, 'account.asset', variantId).depreciation_ids.filter((l) => l.posted).length, 2);

  // Forged variant depreciation move on wrong journal is rejected by applyDiff
  const badJournalMove = structuredClone(postStep);
  const secondMoveId = read(postStep, 'account.asset', variantId).depreciation_ids[1].move_id;
  badJournalMove.records['account.move'].find((m) => m.id === secondMoveId).journal_id = env.taxJournalId;
  assert.throws(
    () => applyDiff(db, diffDb(db, badJournalMove), { isAdmin: true }),
    /must be posted on its ledger journal/i,
  );
});

test('5. Cancel of main asset cascades to draft and running variants with diffDb+applyDiff round trip', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    methodNumber: 2,
  });
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.taxGroupId,
    ledgerJournalId: env.taxJournalId,
  });
  const variants = read(db, 'account.asset', env.mainId).variant_ids;
  const openVarId = variants.find((v) => v.ledger_group_id === env.ifrsGroupId).id;
  const draftVarId = variants.find((v) => v.ledger_group_id === env.taxGroupId).id;

  db = confirmAsset(db, read(db, 'account.asset', openVarId));
  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', openVarId), '2026-12-31');

  const cancelled = cancelAsset(db, read(db, 'account.asset', env.mainId));
  const synced = applyDiff(db, diffDb(db, cancelled), { isAdmin: false });

  assert.equal(read(synced, 'account.asset', env.mainId).state, 'cancel');
  assert.equal(read(synced, 'account.asset', openVarId).state, 'cancel');
  assert.equal(read(synced, 'account.asset', draftVarId).state, 'cancel');
  const openVarMoveId = read(synced, 'account.asset', openVarId).depreciation_ids[0].move_id;
  const reversal = search(synced, 'account.move').find((m) => m.reversed_entry_id === openVarMoveId);
  assert.ok(reversal);
  assert.equal(reversal.journal_id, env.ifrsJournalId);
});

test('6. Disposal of main cascades and reverses excess variant depreciation through account_recovery_id (required when excess > 0)', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  // IFRS variant depreciates faster (2 years -> 500/yr vs main 200/yr): excess on 2027-06-30 = 750 - 300 = 450 (half-year partial on both)
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    methodNumber: 2,
  });
  // Tax variant depreciates slower (10 years -> 100/yr vs main 200/yr): excess = 0, no recovery account needed
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.taxGroupId,
    ledgerJournalId: env.taxJournalId,
    methodNumber: 10,
  });
  const variants = read(db, 'account.asset', env.mainId).variant_ids;
  const ifrsVarId = variants.find((v) => v.ledger_group_id === env.ifrsGroupId).id;
  const taxVarId = variants.find((v) => v.ledger_group_id === env.taxGroupId).id;
  db = confirmAsset(db, read(db, 'account.asset', ifrsVarId));
  db = confirmAsset(db, read(db, 'account.asset', taxVarId));

  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', ifrsVarId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', taxVarId), '2026-12-31');

  // Disposal without account_recovery_id fails when variant has excess depreciation
  assert.throws(
    () => disposeAsset(db, read(db, 'account.asset', env.mainId), { date: '2027-06-30' }),
    /recovery account/i,
  );
  assert.throws(
    () => disposeAsset(db, read(db, 'account.asset', ifrsVarId), { date: '2027-06-30' }),
    /recovery account/i,
  );

  // Set recovery account on IFRS variant (still allowed before disposal) and dispose main
  db = write(db, 'account.asset', ifrsVarId, { account_recovery_id: env.varRecAccId });
  const disposed = disposeAsset(db, read(db, 'account.asset', env.mainId), { date: '2027-06-30' });
  const synced = applyDiff(db, diffDb(db, disposed), { isAdmin: false });

  const mainAfter = read(synced, 'account.asset', env.mainId);
  const ifrsAfter = read(synced, 'account.asset', ifrsVarId);
  const taxAfter = read(synced, 'account.asset', taxVarId);
  assert.equal(mainAfter.state, 'close');
  assert.equal(mainAfter.disposal_date, '2027-06-30');
  assert.equal(ifrsAfter.state, 'close');
  assert.equal(ifrsAfter.disposal_date, '2027-06-30');
  assert.equal(taxAfter.state, 'close');
  assert.equal(taxAfter.disposal_date, '2027-06-30');

  // IFRS variant posted recovery entry for (500 + 250) - (200 + 100) = 450 on IFRS journal
  assert.ok(ifrsAfter.disposal_move_id);
  const recMove = read(synced, 'account.move', ifrsAfter.disposal_move_id);
  assert.equal(recMove.journal_id, env.ifrsJournalId);
  assert.equal(recMove.line_ids.find((l) => l.debit > 0).account_id, env.varDepAccId);
  assert.equal(recMove.line_ids.find((l) => debitAmount(l) > 0).debit, 450);
  assert.equal(recMove.line_ids.find((l) => l.credit > 0).account_id, env.varRecAccId);
  assert.equal(recMove.line_ids.find((l) => l.credit > 0).credit, 450);

  // Tax variant had no excess (100 < 200), so no recovery move or recovery account required
  assert.equal(taxAfter.disposal_move_id ?? null, null);

  // Forging disposal of main without disposing variant is rejected by applyDiff
  const forged = structuredClone(disposed);
  const forgedTax = forged.records['account.asset'].find((a) => a.id === taxVarId);
  forgedTax.state = 'open';
  delete forgedTax.disposal_date;
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Dispose or cancel all ledger variants|System-generated status/i);
});

const debitAmount = (l) => Number(l.debit) || 0;

test('7. depreciationReport ledger filter and assets list default/Ledger Variants filters work end-to-end', async () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  const secondMain = create(db, 'account.asset', {
    ...assetAccounts(db),
    name: 'Forklift',
    acquisition_date: '2026-01-01',
    original_value: 2000,
    method: 'linear',
    method_number: 4,
    method_period: '12',
    company_id: 1,
  });
  db = confirmAsset(secondMain.db, read(secondMain.db, 'account.asset', secondMain.id));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    methodNumber: 2,
  });
  const ifrsVarId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', ifrsVarId));

  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', secondMain.id), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', ifrsVarId), '2026-12-31');

  // Default depreciationReport shows main assets only
  const defaultRep = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1);
  assert.deepEqual(defaultRep.rows.map((r) => r.a.id).sort((a, b) => a - b), [env.mainId, secondMain.id].sort((a, b) => a - b));
  assert.equal(defaultRep.totals.depreciation_additions, 700); // 200 + 500

  // With IFRS ledger selected: shows IFRS variant instead of CNC Machine main, plus Forklift main (no IFRS variant)
  const ifrsRep = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { ledger: env.ifrsGroupId });
  assert.deepEqual(ifrsRep.rows.map((r) => r.a.id).sort((a, b) => a - b), [secondMain.id, ifrsVarId].sort((a, b) => a - b));
  assert.equal(ifrsRep.totals.depreciation_additions, 1000); // 500 + 500

  // With Tax ledger selected (no variants in Tax ledger): shows both main assets
  const taxRep = depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { ledger: env.taxGroupId });
  assert.deepEqual(taxRep.rows.map((r) => r.a.id).sort((a, b) => a - b), [env.mainId, secondMain.id].sort((a, b) => a - b));

  // Assets list defaultFilters hides variants; "Ledger Variants" filter shows them
  const allAssets = search(db, 'account.asset');
  const defaultList = applyFilters('account.asset', allAssets, models['account.asset'].defaultFilters, db);
  assert.equal(defaultList.some((a) => a.id === ifrsVarId), false);
  assert.equal(defaultList.some((a) => a.id === env.mainId), true);
  const variantList = applyFilters('account.asset', allAssets, ['ledger_variants'], db);
  assert.deepEqual(variantList.map((a) => a.id), [ifrsVarId]);

  // Reports UI renders Depreciation Schedule and filters variants by selected ledger
  const { makeEl } = setupDom();
  globalThis.location = { hash: '#/accounting/depreciation-schedule' };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  await React.act(async () => commit(db));
  const { Reports } = await import('./views/Reports.jsx');
  const propsOf = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : (node.childNodes ?? []).map(textOf).join(''));
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(Reports, {
      leaf: { report: 'depreciation', label: 'Depreciation Schedule' },
      params: new URLSearchParams(),
    })));
    const defaultText = textOf(host);
    assert.ok(defaultText.includes('CNC Machine'));
    assert.ok(!defaultText.includes(`#/open/account.asset/${ifrsVarId}`));
    const ledgerSelect = find(host, (node) => node.tagName === 'SELECT' && propsOf(node)?.['aria-label'] === 'Ledger');
    assert.ok(ledgerSelect);
    await React.act(async () => propsOf(ledgerSelect).onChange({ target: { value: String(env.ifrsGroupId) } }));
    const ifrsLink = find(host, (node) => node.tagName === 'A' && propsOf(node)?.href === `#/open/account.asset/${ifrsVarId}`);
    const mainLink = find(host, (node) => node.tagName === 'A' && propsOf(node)?.href === `#/open/account.asset/${env.mainId}`);
    assert.ok(ifrsLink, 'IFRS ledger shows variant link instead of main asset');
    assert.equal(mainLink, null, 'IFRS ledger hides main asset replaced by variant');
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('8. Finding 1: disposing a main asset disposes live variants of gross-increase descendants atomically', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 2,
  });
  const mainVarId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', mainVarId));

  // Add a gross-increase child asset and attach a live ledger variant to that descendant
  db = modifyAsset(db, read(db, 'account.asset', env.mainId), {
    date: '2026-06-01',
    value_change: 600,
    accountId: accountId(db, '450300'),
  });
  const child = search(db, 'account.asset').find((a) => a.parent_id === env.mainId);
  assert.ok(child);
  db = createLedgerVariant(db, child, {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 2,
  });
  const childVarId = read(db, 'account.asset', child.id).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', childVarId));

  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', mainVarId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', child.id), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', childVarId), '2026-12-31');

  const disposed = disposeAsset(db, read(db, 'account.asset', env.mainId), { date: '2027-06-30' });
  const synced = applyDiff(db, diffDb(db, disposed), { isAdmin: false });
  assert.equal(read(synced, 'account.asset', child.id).state, 'close');
  assert.equal(read(synced, 'account.asset', child.id).disposal_date, '2027-06-30');
  assert.equal(read(synced, 'account.asset', childVarId).state, 'close');
  assert.equal(read(synced, 'account.asset', childVarId).disposal_date, '2027-06-30');
  assert.ok(read(synced, 'account.asset', childVarId).disposal_move_id);

  // Forging disposal of main+descendant without disposing the descendant's variant must be rejected
  const forged = structuredClone(disposed);
  const forgedChildVar = forged.records['account.asset'].find((a) => a.id === childVarId);
  forgedChildVar.state = 'open';
  delete forgedChildVar.disposal_date;
  delete forgedChildVar.disposal_move_id;
  // The open variant's partial accrual is refused first, as a generated entry with no disposal behind it.
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Dispose or cancel all ledger variants|System-generated status/i);
});

test('9. Finding 2: standalone variant disposal catches up main depreciation; subsequent main disposal reconciles recovery', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 2,
  });
  const varId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', varId));

  // Neither main nor variant has posted 2026-12-31 yet; dispose variant standalone at 2027-06-30
  const varDisposed = disposeAsset(db, read(db, 'account.asset', varId), { date: '2027-06-30' });
  const syncedVar = applyDiff(db, diffDb(db, varDisposed), { isAdmin: false });
  const mainAfterVarDisp = read(syncedVar, 'account.asset', env.mainId);
  const varAfterDisp = read(syncedVar, 'account.asset', varId);

  // Main accrues to 2027-06-30 (200 + 100), variant too (500 + 250) -> recovery is 750 - 300 = 450
  assert.equal(mainAfterVarDisp.depreciation_ids.filter((l) => l.posted).length, 1);
  assert.equal(varAfterDisp.state, 'close');
  assert.equal(varAfterDisp.disposal_date, '2027-06-30');
  const recMove = read(syncedVar, 'account.move', varAfterDisp.disposal_move_id);
  assert.equal(recMove.line_ids.find((l) => l.account_id === env.varRecAccId).credit, 450);

  // Now main posts 2027-12-31 (total 400) and is disposed on 2028-01-15 with a 15/31-month accrual (408.06): 408.06 - 300 reconciled = 108.06
  const afterMain2027 = postDepreciation(syncedVar, mainAfterVarDisp, '2027-12-31');
  const mainDisposed = disposeAsset(afterMain2027, read(afterMain2027, 'account.asset', env.mainId), { date: '2028-01-15' });
  const syncedMain = applyDiff(afterMain2027, diffDb(afterMain2027, mainDisposed), { isAdmin: false });
  const varFinal = read(syncedMain, 'account.asset', varId);
  assert.ok(varFinal.recovery_adjustment_move_id, 'main disposal posts recovery adjustment for extra main depreciation');
  const adjMove = read(syncedMain, 'account.move', varFinal.recovery_adjustment_move_id);
  assert.equal(adjMove.journal_id, env.ifrsJournalId);
  assert.equal(adjMove.line_ids.find((l) => l.account_id === env.varRecAccId).debit, 108.06);
  assert.equal(adjMove.line_ids.find((l) => l.account_id === env.varDepAccId).credit, 108.06);

  // Forged main disposal without reconciling the already-disposed variant recovery is rejected
  const forged = structuredClone(mainDisposed);
  const forgedVar = forged.records['account.asset'].find((a) => a.id === varId);
  delete forgedVar.recovery_adjustment_move_id;
  assert.throws(() => applyDiff(afterMain2027, diffDb(afterMain2027, forged), { isAdmin: true }), /recovery account/i);
});

test('10. Finding 3: variant disposal with due + future installments syncs via diffDb+applyDiff', () => {
  const env = setupLedgerEnv();
  let db = write(env.db, 'account.asset', env.mainId, { acquisition_date: '2025-01-01' });
  db = confirmAsset(db, read(db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 3,
  });
  const varId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', varId));

  // At 2027-06-30, variant has TWO due lines (2025-12-31, 2026-12-31), then a half-year partial on the disposal date; the 2027-12-31 line is dropped
  const disposed = disposeAsset(db, read(db, 'account.asset', env.mainId), { date: '2027-06-30' });
  const synced = applyDiff(db, diffDb(db, disposed), { isAdmin: false });
  const varAfter = read(synced, 'account.asset', varId);
  assert.equal(varAfter.depreciation_ids.length, 3);
  assert.ok(varAfter.depreciation_ids.every((l) => l.posted));
  assert.equal(varAfter.cancelled_depreciation_ids.length, 1);
  assert.equal(read(synced, 'account.move', varAfter.depreciation_ids[0].move_id).system_generated, true);

  // Dropping a due (<= disposal_date) unposted line while another generated depreciation move syncs is rejected
  const forged = structuredClone(disposed);
  const forgedVar = forged.records['account.asset'].find((a) => a.id === varId);
  const droppedDueLine = forgedVar.depreciation_ids[1];
  forgedVar.depreciation_ids = [forgedVar.depreciation_ids[0]];
  forged.records['account.move'] = forged.records['account.move'].filter((m) => m.id !== droppedDueLine.move_id);
  assert.throws(
    () => applyDiff(db, diffDb(db, forged), { isAdmin: true }),
    /System-generated status/i,
  );
});

test('11. Finding 4: activateDepreciation closes old variants and carries matching variants onto the transferred asset', () => {
  const env = setupLedgerEnv();
  const newFixedAcc = create(env.db, 'account.account', {
    code: '151500',
    name: 'Active Equipment',
    account_type: 'asset_fixed',
    company_id: 1,
  });
  let db = confirmAsset(newFixedAcc.db, read(newFixedAcc.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 4,
  });
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.taxGroupId,
    ledgerJournalId: env.taxJournalId,
    methodNumber: 5,
  });
  const vars = read(db, 'account.asset', env.mainId).variant_ids;
  const openVarId = vars.find((v) => v.ledger_group_id === env.ifrsGroupId).id;
  const draftVarId = vars.find((v) => v.ledger_group_id === env.taxGroupId).id;
  db = confirmAsset(db, read(db, 'account.asset', openVarId));

  // Transfer at 2027-01-15: catches up 2026-12-31 on main + openVar, closes old openVar, cancels old draftVar, creates replacements on new main
  const transferred = activateDepreciation(db, read(db, 'account.asset', env.mainId), {
    date: '2027-01-15',
    newAccountAssetId: newFixedAcc.id,
  });
  const synced = applyDiff(db, diffDb(db, transferred), { isAdmin: false });

  const oldOpenVar = read(synced, 'account.asset', openVarId);
  const oldDraftVar = read(synced, 'account.asset', draftVarId);
  assert.equal(oldOpenVar.state, 'close');
  assert.equal(oldOpenVar.depreciation_ids.length, 1);
  assert.equal(oldOpenVar.cancelled_depreciation_ids.length, 3);
  assert.equal(oldDraftVar.state, 'cancel');

  const newMain = search(synced, 'account.asset').find((a) => a.origin_asset_id === env.mainId);
  assert.ok(newMain);
  assert.equal(newMain.original_value, 800);
  assert.equal(newMain.variant_ids.length, 2);
  const newIfrsVar = read(synced, 'account.asset', newMain.variant_ids.find((v) => v.ledger_group_id === env.ifrsGroupId).id);
  const newTaxVar = read(synced, 'account.asset', newMain.variant_ids.find((v) => v.ledger_group_id === env.taxGroupId).id);
  assert.equal(newIfrsVar.state, 'open');
  assert.equal(newIfrsVar.original_value, 800);
  assert.equal(newIfrsVar.ledger_journal_id, env.ifrsJournalId);
  assert.equal(newIfrsVar.account_asset_id, newFixedAcc.id);
  assert.equal(newIfrsVar.account_depreciation_id, env.varDepAccId);
  assert.equal(newIfrsVar.account_depreciation_expense_id, env.varExpAccId);
  assert.equal(newIfrsVar.account_recovery_id, env.varRecAccId);
  assert.equal(newTaxVar.state, 'draft');

  // Old variant cannot be reopened or posted after transfer
  assert.throws(() => write(synced, 'account.asset', openVarId, { state: 'open' }), /Close or cancel all ledger variants|transferred/i);
  const forgedReopen = structuredClone(synced);
  forgedReopen.records['account.asset'].find((a) => a.id === openVarId).state = 'open';
  assert.throws(() => applyDiff(synced, diffDb(synced, forgedReopen), { isAdmin: true }), /Close or cancel all ledger variants|transferred/i);

  // Schedule for IFRS ledger shows zero book value on old variant and replacement value on new variant
  const rep = depreciationReport(synced, { from: '2027-01-01', to: '2027-12-31' }, 1, { ledger: env.ifrsGroupId });
  const oldRow = rep.rows.find((r) => r.a.id === openVarId);
  const newRow = rep.rows.find((r) => r.a.id === newIfrsVar.id);
  assert.equal(oldRow?.book ?? 0, 0);
  assert.ok(newRow && newRow.assets_additions === 800);
});

test('12. Finding 5: main original_value/acquisition_date changes propagate to live variants and ignore cancelled ones', () => {
  const env = setupLedgerEnv();
  let db = createLedgerVariant(env.db, read(env.db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    methodNumber: 2,
  });
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.taxGroupId,
    ledgerJournalId: env.taxJournalId,
  });
  const vars = read(db, 'account.asset', env.mainId).variant_ids;
  const liveVarId = vars.find((v) => v.ledger_group_id === env.ifrsGroupId).id;
  const cancelledVarId = vars.find((v) => v.ledger_group_id === env.taxGroupId).id;
  db = write(db, 'account.asset', cancelledVarId, { state: 'cancel' });

  // Draft edit on main propagates to live variant and ignores cancelled variant
  const draftEdited = write(db, 'account.asset', env.mainId, {
    original_value: 1500,
    acquisition_date: '2026-02-01',
  });
  db = applyDiff(db, diffDb(db, draftEdited), { isAdmin: false });
  assert.equal(read(db, 'account.asset', liveVarId).original_value, 1500);
  assert.equal(read(db, 'account.asset', liveVarId).acquisition_date, '2026-02-01');
  assert.equal(read(db, 'account.asset', cancelledVarId).original_value, 1000);

  // Forged diff changing main without live variant is rejected
  const forgedDraft = structuredClone(db);
  forgedDraft.records['account.asset'].find((a) => a.id === env.mainId).original_value = 1800;
  assert.throws(() => applyDiff(db, diffDb(db, forgedDraft), { isAdmin: true }), /original value must match/i);

  // Confirm main and live variant, post 2026, then impair main via modifyAsset
  db = confirmAsset(db, read(db, 'account.asset', env.mainId));
  db = confirmAsset(db, read(db, 'account.asset', liveVarId));
  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', liveVarId), '2026-12-31');

  const impaired = modifyAsset(db, read(db, 'account.asset', env.mainId), {
    date: '2027-06-30',
    value_change: -300,
  });
  const syncedImpaired = applyDiff(db, diffDb(db, impaired), { isAdmin: false });
  assert.equal(read(syncedImpaired, 'account.asset', env.mainId).original_value, 1200);
  const liveVarAfter = read(syncedImpaired, 'account.asset', liveVarId);
  assert.equal(liveVarAfter.original_value, 1200);
  assert.equal(liveVarAfter.revaluation_ids.length, 1);
  assert.equal(liveVarAfter.revaluation_ids[0].amount, -300);
  assert.equal(liveVarAfter.depreciation_ids.reduce((s, l) => s + l.amount, 0), 1200);
});

test('13. Finding 6: vendor credit notes cancel, dispose, and partially reduce main assets together with live variants', () => {
  const env = setupLedgerEnv();
  let db = env.db;
  const fixedAcc = read(db, 'account.account', assetAccounts(db).account_asset_id);
  db = write(db, 'account.account', fixedAcc.id, { create_asset: 'draft' });

  const makeBillAndVariant = (startDb, price = 1000) => {
    const bill = create(startDb, 'account.move', {
      move_type: 'in_invoice',
      partner_id: 2,
      invoice_date: '2026-01-01',
      invoice_line_ids: [{
        line_id: `bill_line_${Date.now()}_${Math.random()}`,
        name: 'Asset Equipment',
        qty: 1,
        price_unit: price,
        tax: 0,
        account_id: fixedAcc.id,
      }],
    });
    let next = postMove(bill.db, bill.id);
    const main = search(next, 'account.asset').find((a) => a.bill_id === bill.id);
    next = write(next, 'account.asset', main.id, {
      ...assetAccounts(next),
      method: 'linear',
      method_number: 5,
      method_period: '12',
    });
    next = createLedgerVariant(next, read(next, 'account.asset', main.id), {
      ledgerGroupId: env.ifrsGroupId,
      ledgerJournalId: env.ifrsJournalId,
      accountDepreciationId: env.varDepAccId,
      accountExpenseId: env.varExpAccId,
      accountRecoveryId: env.varRecAccId,
      methodNumber: 2,
    });
    const varId = read(next, 'account.asset', main.id).variant_ids[0].id;
    return { db: next, billId: bill.id, lineId: read(next, 'account.move', bill.id).invoice_line_ids[0].line_id, mainId: main.id, varId };
  };

  // 1) Partial refund while open
  const p = makeBillAndVariant(db, 1000);
  db = confirmAsset(p.db, read(p.db, 'account.asset', p.mainId));
  db = confirmAsset(db, read(db, 'account.asset', p.varId));
  db = postDepreciation(db, read(db, 'account.asset', p.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', p.varId), '2026-12-31');
  const partRefund = create(db, 'account.move', {
    move_type: 'in_refund',
    partner_id: 2,
    invoice_date: '2027-02-01',
    reversed_entry_id: p.billId,
    invoice_line_ids: [{
      name: 'Partial Refund',
      qty: 1,
      price_unit: 600,
      tax: 0,
      account_id: fixedAcc.id,
      source_line_id: p.lineId,
    }],
  });
  const afterPart = postMove(partRefund.db, partRefund.id);
  const syncedPart = applyDiff(db, diffDb(db, afterPart), { isAdmin: false });
  assert.equal(read(syncedPart, 'account.asset', p.mainId).original_value, 400);
  const partVar = read(syncedPart, 'account.asset', p.varId);
  assert.equal(partVar.original_value, 400);
  assert.equal(partVar.state, 'close');
  assert.ok(partVar.depreciation_ids.some((l) => l.amount === -100 && l.posted));

  // 2) Full refund before depreciation -> cancels main and live variant
  const c = makeBillAndVariant(syncedPart, 1000);
  db = confirmAsset(c.db, read(c.db, 'account.asset', c.mainId));
  db = confirmAsset(db, read(db, 'account.asset', c.varId));
  const cancelRefund = create(db, 'account.move', {
    move_type: 'in_refund',
    partner_id: 2,
    invoice_date: '2026-02-01',
    reversed_entry_id: c.billId,
    invoice_line_ids: [{
      name: 'Full Cancel Refund',
      qty: 1,
      price_unit: 1000,
      tax: 0,
      account_id: fixedAcc.id,
      source_line_id: c.lineId,
    }],
  });
  const afterCancel = postMove(cancelRefund.db, cancelRefund.id);
  const syncedCancel = applyDiff(db, diffDb(db, afterCancel), { isAdmin: false });
  assert.equal(read(syncedCancel, 'account.asset', c.mainId).state, 'cancel');
  assert.equal(read(syncedCancel, 'account.asset', c.varId).state, 'cancel');

  // 3) Full refund after depreciation -> disposes main and live variant with recovery
  const d = makeBillAndVariant(syncedCancel, 1000);
  db = confirmAsset(d.db, read(d.db, 'account.asset', d.mainId));
  db = confirmAsset(db, read(db, 'account.asset', d.varId));
  db = postDepreciation(db, read(db, 'account.asset', d.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', d.varId), '2026-12-31');
  const dispRefund = create(db, 'account.move', {
    move_type: 'in_refund',
    partner_id: 2,
    invoice_date: '2027-06-30',
    reversed_entry_id: d.billId,
    invoice_line_ids: [{
      name: 'Full Disposal Refund',
      qty: 1,
      price_unit: 1000,
      tax: 0,
      account_id: fixedAcc.id,
      source_line_id: d.lineId,
    }],
  });
  const afterDisp = postMove(dispRefund.db, dispRefund.id);
  const syncedDisp = applyDiff(db, diffDb(db, afterDisp), { isAdmin: false });
  assert.equal(read(syncedDisp, 'account.asset', d.mainId).state, 'close');
  assert.equal(read(syncedDisp, 'account.asset', d.mainId).disposal_date, '2027-06-30');
  assert.equal(read(syncedDisp, 'account.asset', d.varId).state, 'close');
  assert.equal(read(syncedDisp, 'account.asset', d.varId).disposal_date, '2027-06-30');
  assert.ok(read(syncedDisp, 'account.asset', d.varId).disposal_move_id);
});

test('14. Finding 7: Create Ledger Variant wizard opens the newly created variant id even when a cancelled variant exists', () => {
  const env = setupLedgerEnv();
  const createBtn = assetModels['account.asset'].form.buttons.find((b) => b.label === 'Create Ledger Variant');
  const firstRes = createBtn.run(env.db, read(env.db, 'account.asset', env.mainId), {
    ledger_group_id: env.ifrsGroupId,
    ledger_journal_id: env.ifrsJournalId,
  });
  const firstId = read(firstRes.db, 'account.asset', env.mainId).variant_ids[0].id;
  const cancelledDb = write(firstRes.db, 'account.asset', firstId, { state: 'cancel' });

  const secondRes = createBtn.run(cancelledDb, read(cancelledDb, 'account.asset', env.mainId), {
    ledger_group_id: env.ifrsGroupId,
    ledger_journal_id: env.ifrsJournalId,
  });
  const variants = read(secondRes.db, 'account.asset', env.mainId).variant_ids;
  const newDraft = variants.find((v) => v.state === 'draft');
  assert.ok(newDraft && newDraft.id !== firstId);
  assert.equal(secondRes.go, `#/accounting/assets/${newDraft.id}`);
});

test('15. Finding 8: ledger_journal_id rejects non-miscellaneous journals in ORM and applyDiff', () => {
  const env = setupLedgerEnv();
  const saleJournal = create(env.db, 'account.journal', {
    name: 'IFRS Sales Journal',
    code: 'IFSL',
    type: 'sale',
    company_id: 1,
    default_account_id: accountId(env.db, '400000'),
    journal_group_id: env.ifrsGroupId,
  });
  let db = saleJournal.db;
  assert.throws(
    () => createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
      ledgerGroupId: env.ifrsGroupId,
      ledgerJournalId: saleJournal.id,
    }),
    /miscellaneous journal/i,
  );

  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
  });
  const varId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  assert.throws(
    () => write(db, 'account.asset', varId, { ledger_journal_id: saleJournal.id }),
    /miscellaneous journal/i,
  );
  const forged = structuredClone(db);
  forged.records['account.asset'].find((a) => a.id === varId).ledger_journal_id = saleJournal.id;
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /miscellaneous journal/i);
});

test('16. Finding 9: reverseDepreciation requires the variant ledger_journal_id in ORM and applyDiff', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    methodNumber: 2,
  });
  const varId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', varId));
  db = postDepreciation(db, read(db, 'account.asset', varId), '2026-12-31');
  const depMoveId = read(db, 'account.asset', varId).depreciation_ids[0].move_id;
  const depMove = read(db, 'account.move', depMoveId);

  assert.throws(
    () => reverseDepreciation(db, depMove, { date: '2026-12-31', journal_id: env.taxJournalId }),
    /ledger journal/i,
  );

  // Forged diff posting reversal on taxJournalId and reopening variant line is rejected
  const forged = reverseDepreciation(db, depMove, { date: '2026-12-31' });
  const revMove = search(forged, 'account.move').find((m) => m.reversed_entry_id === depMoveId);
  forged.records['account.move'].find((m) => m.id === revMove.id).journal_id = env.taxJournalId;
  assert.throws(
    () => applyDiff(db, diffDb(db, forged), { isAdmin: true }),
    /Posted depreciation lines cannot be modified/i,
  );

  // Legitimate reversal without journal_id (or matching ledger_journal_id) succeeds and syncs
  const reversed = reverseDepreciation(db, depMove, { date: '2026-12-31' });
  const synced = applyDiff(db, diffDb(db, reversed), { isAdmin: false });
  const finalRev = search(synced, 'account.move').find((m) => m.reversed_entry_id === depMoveId);
  assert.equal(finalRev.journal_id, env.ifrsJournalId);
  assert.equal(read(synced, 'account.asset', varId).depreciation_ids[0].posted, false);
});

test('17. Finding 10: a variant disposed before the reporting period still replaces its main in depreciationReport', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 2,
  });
  const varId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', varId));
  db = disposeAsset(db, read(db, 'account.asset', varId), { date: '2026-12-31' });
  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2027-12-31');

  // Default ledger still shows main asset in 2027
  const default2027 = depreciationReport(db, { from: '2027-01-01', to: '2027-12-31' }, 1);
  assert.equal(default2027.rows.some((r) => r.a.id === env.mainId), true);

  // IFRS ledger must NOT fall back to main asset in 2027 because the IFRS variant was disposed in 2026
  const ifrs2027 = depreciationReport(db, { from: '2027-01-01', to: '2027-12-31' }, 1, { ledger: env.ifrsGroupId });
  assert.equal(ifrs2027.rows.some((r) => r.a.id === env.mainId), false);
  assert.equal(ifrs2027.rows.some((r) => r.a.id === varId), false);
});

test('18. Finding 11: depreciation schedule only offers and accepts ledgers of the report company', async () => {
  const env = setupLedgerEnv();
  let db = setCompanies(env.db, { current: 1, allowed: [1, env.comp2Id] });
  db = confirmAsset(db, read(db, 'account.asset', env.mainId));
  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');

  assert.throws(
    () => depreciationReport(db, { from: '2026-01-01', to: '2026-12-31' }, 1, { ledger: env.otherCoGroupId }),
    /report company/i,
  );

  const { makeEl } = setupDom();
  globalThis.location = { hash: '#/accounting/depreciation-schedule' };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  await React.act(async () => commit(db));
  const { Reports } = await import('./views/Reports.jsx');
  const propsOf = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : (node.childNodes ?? []).map(textOf).join(''));
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(Reports, {
      leaf: { report: 'depreciation', label: 'Depreciation Schedule' },
      params: new URLSearchParams('company=1'),
    })));
    const companySel = find(host, (node) => node.tagName === 'SELECT' && propsOf(node)?.['aria-label'] === 'Company');
    const ledgerSel = () => find(host, (node) => node.tagName === 'SELECT' && propsOf(node)?.['aria-label'] === 'Ledger');
    const optionTexts = (sel) => findAll(sel, (node) => node.tagName === 'OPTION').map(textOf);
    assert.ok(optionTexts(ledgerSel()).includes('IFRS'));
    assert.equal(optionTexts(ledgerSel()).includes('Other IFRS'), false);

    // Switching to Company 2 lists only Company 2's ledger and clears any prior ledger selection
    await React.act(async () => propsOf(ledgerSel()).onChange({ target: { value: String(env.ifrsGroupId) } }));
    assert.equal(propsOf(ledgerSel()).value, String(env.ifrsGroupId));
    await React.act(async () => propsOf(companySel).onChange({ target: { value: String(env.comp2Id) } }));
    assert.equal(propsOf(ledgerSel()).value, '');
    assert.ok(optionTexts(ledgerSel()).includes('Other IFRS'));
    assert.equal(optionTexts(ledgerSel()).includes('IFRS'), false);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('19. Finding 12: sync rejects close -> cancel and system-generated cancellation reversals for disposed variants', () => {
  const env = setupLedgerEnv();
  let db = confirmAsset(env.db, read(env.db, 'account.asset', env.mainId));
  db = createLedgerVariant(db, read(db, 'account.asset', env.mainId), {
    ledgerGroupId: env.ifrsGroupId,
    ledgerJournalId: env.ifrsJournalId,
    accountDepreciationId: env.varDepAccId,
    accountExpenseId: env.varExpAccId,
    accountRecoveryId: env.varRecAccId,
    methodNumber: 2,
  });
  const varId = read(db, 'account.asset', env.mainId).variant_ids[0].id;
  db = confirmAsset(db, read(db, 'account.asset', varId));
  db = postDepreciation(db, read(db, 'account.asset', env.mainId), '2026-12-31');
  db = postDepreciation(db, read(db, 'account.asset', varId), '2026-12-31');
  db = disposeAsset(db, read(db, 'account.asset', varId), { date: '2027-06-30' });

  // Main closes normally at end of life while variant is already disposed
  let closedDb = db;
  for (const year of ['2027', '2028', '2029', '2030']) {
    closedDb = postDepreciation(closedDb, read(closedDb, 'account.asset', env.mainId), `${year}-12-31`);
  }
  assert.equal(read(closedDb, 'account.asset', env.mainId).state, 'close');

  const varRec = read(closedDb, 'account.asset', varId);
  const depMoveId = varRec.depreciation_ids[0].move_id;
  const depMove = read(closedDb, 'account.move', depMoveId);

  // Offline client forges close -> cancel on disposed variant without reversal
  const forgedNoRev = structuredClone(closedDb);
  forgedNoRev.records['account.asset'].find((a) => a.id === varId).state = 'cancel';
  assert.throws(
    () => applyDiff(closedDb, diffDb(closedDb, forgedNoRev), { isAdmin: true }),
    /Cannot cancel a disposed asset/i,
  );

  // Offline client forges close -> cancel WITH a system-generated reversal of the variant's depreciation move
  const maxMoveId = Math.max(...closedDb.records['account.move'].map((m) => m.id));
  const forgedWithRev = structuredClone(forgedNoRev);
  forgedWithRev.records['account.move'].push({
    id: maxMoveId + 1,
    name: 'REV/2027/0001',
    move_type: 'entry',
    state: 'posted',
    company_id: 1,
    journal_id: env.ifrsJournalId,
    date: '2027-06-30',
    reversed_entry_id: depMoveId,
    system_generated: true,
    line_ids: depMove.line_ids.map((l) => ({
      account_id: l.account_id,
      debit: l.credit || 0,
      credit: l.debit || 0,
      analytic_distribution: l.analytic_distribution ?? null,
    })),
  });
  assert.throws(
    () => applyDiff(closedDb, diffDb(closedDb, forgedWithRev), { isAdmin: true }),
    /System-generated status|Cannot cancel a disposed asset/i,
  );
});
