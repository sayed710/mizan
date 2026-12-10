import './models/index.js';
import { afterEach, test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setActor } from './models/authority.js';

afterEach(() => { setActor(null); });

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { applyFilters, create, groupRecords, matches, read, referenceTo, search, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { models, canEditPropertyDefinitions, modelsForApps, writableModelsForApps } from './models/index.js';
import { accountId, isBalanced, journalId } from './models/ledger.js';
import { assetDraftValues, postMove } from './models/accounting.js';
import {
  activateDepreciation,
  confirmAsset,
  createLedgerVariant,
  disposeAsset,
  modifyAsset,
  pauseAsset,
  postDepreciation,
} from './models/assets.js';
import { computeLoan, confirmLoan, postDueLines } from './models/loans.js';
import { createCompany, setCompanies } from './models/company.js';
import { duplicateValues } from './duplicate.js';
import { applyDiff, assignIds, diffDb, queuedRemap, rebaseDiff, remapDiff } from './sync.js';
import { checkBackup } from './backup.js';
import { cleanFavorites } from './validate.js';
import { toCsv, fromCsv } from './csv.js';
import { buildXlsx, readXlsx } from './xlsx.js';
import {
  cleanPropertyDefinitions,
  newPropertyKey,
  propertyColumnKey,
  propertyFilters,
  propertyListFields,
  propertyOptionalColumns,
} from './properties.js';
import { assetAccounts } from './test-support/asset-accounts.js';
import { find, setupDom } from './test-support/dom.js';

const findAll = (node, pred) => [
  ...(pred(node) ? [node] : []),
  ...(node?.childNodes ?? []).flatMap((c) => findAll(c, pred)),
];
const reactProps = (node) => node && node[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const setupTestDom = () => {
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_, tag) => makeEl(tag);
  return { makeEl };
};

function assetEnv(base = seed()) {
  const accounts = assetAccounts(base);
  const acc2 = create(base, 'account.account', {
    code: '151100',
    name: 'Fleet Vehicles',
    account_type: 'asset_fixed',
    company_id: 1,
  });
  const accDepExp = accounts.account_depreciation_expense_id;
  const accDep = accounts.account_depreciation_id;
  const partnerA = create(acc2.db, 'res.partner', { name: 'Supplier Alpha', company_id: 1 });
  const partnerB = create(partnerA.db, 'res.partner', { name: 'Supplier Beta', company_id: 1 });
  return {
    db: partnerB.db,
    acc1Id: accounts.account_asset_id,
    acc2Id: acc2.id,
    accDepId: accDep,
    accDepExpId: accDepExp,
    partnerAId: partnerA.id,
    partnerBId: partnerB.id,
  };
}

// ---------------------------------------------------------------------------
// 1. Asset properties definitions, all 10 types, parent change, rename & remove
// ---------------------------------------------------------------------------
test('asset properties support all 10 types, apply defaults, drop unknown keys on account change, and hide/drop removed definitions', async () => {
  const { changeFormValue, newDefaults } = await import('./views/formDefaults.js');
  const env = assetEnv();

  const kChar = newPropertyKey('Serial');
  const kText = newPropertyKey('Notes');
  const kBool = newPropertyKey('GPS');
  const kInt = newPropertyKey('Warranty');
  const kFloat = newPropertyKey('Power');
  const kDate = newPropertyKey('Inspected');
  const kDt = newPropertyKey('Checked At');
  const kSel = newPropertyKey('Condition');
  const kM2o = newPropertyKey('Custodian');
  const kTags = newPropertyKey('Badges');
  const kOldOnly = newPropertyKey('Old Only');

  const defsAcc1 = [
    { name: kChar, string: 'Serial No', type: 'char', default: 'SN-001' },
    { name: kText, string: 'Detailed Notes', type: 'text', default: 'Factory new' },
    { name: kBool, string: 'GPS Installed', type: 'boolean', default: true },
    { name: kInt, string: 'Warranty Months', type: 'integer', default: 24 },
    { name: kFloat, string: 'Engine kW', type: 'float', default: 120.5 },
    { name: kDate, string: 'Inspection Date', type: 'date', default: '2026-01-05' },
    { name: kDt, string: 'Last Check', type: 'datetime', default: '2026-01-05T09:30' },
    {
      name: kSel,
      string: 'Condition',
      type: 'selection',
      selection: [['new', 'New'], ['good', 'Good'], ['fair', 'Fair']],
      default: 'new',
    },
    { name: kM2o, string: 'Vendor Contact', type: 'many2one', comodel: 'res.partner', default: env.partnerAId },
    { name: kTags, string: 'Badges', type: 'tags', tags: ['HQ', 'Field', 'Leased'], default: ['HQ'] },
    { name: kOldOnly, string: 'Rack Code', type: 'char', default: 'RACK-9' },
  ];

  const defsAcc2 = [
    { name: kChar, string: 'Serial Number', type: 'char', default: 'ACC2-DEF' },
    { name: newPropertyKey('License Plate'), string: 'License Plate', type: 'char', default: 'ABC-123' },
  ];

  let db = write(env.db, 'account.account', env.acc1Id, { asset_properties_definition: defsAcc1 });
  db = write(db, 'account.account', env.acc2Id, { asset_properties_definition: defsAcc2 });

  // Defaults apply on newDefaults and on ORM create
  const dflt = newDefaults(db, 'account.asset', { defaults: { account_asset_id: env.acc1Id } }, new URLSearchParams());
  assert.equal(dflt.asset_properties[kChar], 'SN-001');
  assert.equal(dflt.asset_properties[kM2o], env.partnerAId);

  const created = create(db, 'account.asset', {
    name: 'Delivery Van',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 24000,
    method_number: 4,
    method_period: '12',
    asset_properties: {
      [kChar]: 'VIN-777',
      [kText]: 'Diesel turbo',
      [kBool]: true,
      [kInt]: 36,
      [kFloat]: 145.75,
      [kDate]: '2026-01-11',
      [kDt]: '2026-01-11T14:15',
      [kSel]: 'good',
      [kM2o]: env.partnerBId,
      [kTags]: ['HQ', 'Field'],
      [kOldOnly]: 'LEGACY',
    },
  });
  db = created.db;
  const asset = read(db, 'account.asset', created.id);
  assert.equal(asset.asset_properties[kSel], 'good');
  assert.deepEqual(asset.asset_properties[kTags], ['HQ', 'Field']);
  assert.ok(checkBackup({ records: { 'account.account': [read(db, 'account.account', env.acc1Id)], 'account.asset': [asset] }, messages: [] }));

  // Rename property label on parent -> stable key preserves value
  const renamedDefs = defsAcc1.map((d) => (d.name === kChar ? { ...d, string: 'VIN Serial' } : d));
  db = write(db, 'account.account', env.acc1Id, { asset_properties_definition: renamedDefs });
  assert.equal(read(db, 'account.asset', created.id).asset_properties[kChar], 'VIN-777');

  // Remove a definition on parent -> missing from propertyListFields & display, dropped on next write
  const trimmedDefs = renamedDefs.filter((d) => d.name !== kOldOnly);
  db = write(db, 'account.account', env.acc1Id, { asset_properties_definition: trimmedDefs });
  assert.equal(Boolean(propertyListFields(db, 'account.asset')[`asset_properties.${kOldOnly}:char`]), false);
  // Next unrelated write on asset drops kOldOnly
  db = write(db, 'account.asset', created.id, { name: 'Delivery Van Renamed' });
  assert.equal(kOldOnly in read(db, 'account.asset', created.id).asset_properties, false);
  assert.equal(read(db, 'account.asset', created.id).asset_properties[kChar], 'VIN-777');

  // Onchange switching parent account in FormView (changeFormValue) drops old keys & applies new defaults
  const switchedChanges = changeFormValue('account.asset', read(db, 'account.asset', created.id), {}, 'account_asset_id', env.acc2Id, db);
  assert.equal(switchedChanges.asset_properties[kChar], 'VIN-777'); // kept because kChar exists on acc2!
  assert.equal(switchedChanges.asset_properties[defsAcc2[1].name], 'ABC-123'); // new default applied
  assert.equal(kInt in switchedChanges.asset_properties, false); // dropped because not on acc2

  // Direct ORM write changing account_asset_id drops undefined keys too
  db = write(db, 'account.asset', created.id, { account_asset_id: env.acc2Id });
  const afterSwitch = read(db, 'account.asset', created.id);
  assert.equal(afterSwitch.asset_properties[kChar], 'VIN-777');
  assert.equal(kInt in afterSwitch.asset_properties, false);
});

// ---------------------------------------------------------------------------
// 2. Asset lifecycle: confirm, depreciate, dispose/sell, asset model, ledger variants, duplicate
// ---------------------------------------------------------------------------
test('asset lifecycle preserves properties across confirm, depreciate, dispose/sell, asset model, ledger variants, modify/transfer, and duplicate', () => {
  const env = assetEnv();
  const kAssetTag = newPropertyKey('Tag');
  const kFloor = newPropertyKey('Floor');
  const defs = [
    { name: kAssetTag, string: 'Asset Tag', type: 'char', default: 'AT-0' },
    { name: kFloor, string: 'Floor', type: 'integer', default: 1 },
  ];
  let db = write(env.db, 'account.account', env.acc1Id, { asset_properties_definition: defs });
  const misc = journalId(db, 'MISC', 1);

  // Asset model & bill assetDraftValues
  const modelRec = create(db, 'account.asset.model', {
    name: 'IT Hardware',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    method: 'linear',
    method_number: 3,
    method_period: '12',
  });
  db = modelRec.db;
  db = write(db, 'account.account', env.acc1Id, {
    create_asset: 'draft',
    asset_model_id: modelRec.id,
  });
  const billDraft = assetDraftValues(db, { invoice_date: '2026-01-15', date: '2026-01-15' }, { name: 'Laptop' }, {
    amount: 3000,
    accountId: env.acc1Id,
    date: '2026-01-15',
  });
  const billAsset = create(db, 'account.asset', billDraft);
  assert.deepEqual(read(billAsset.db, 'account.asset', billAsset.id).asset_properties, { [kAssetTag]: 'AT-0', [kFloor]: 1 });

  // Create main asset with properties
  const aRes = create(db, 'account.asset', {
    name: 'Server Rack A',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    acquisition_date: '2026-01-01',
    original_value: 12000,
    method: 'linear',
    method_number: 4,
    method_period: '12',
    asset_properties: { [kAssetTag]: 'SRV-101', [kFloor]: 3 },
  });
  db = aRes.db;

  // Confirm
  db = confirmAsset(db, read(db, 'account.asset', aRes.id));
  assert.equal(read(db, 'account.asset', aRes.id).state, 'open');
  assert.deepEqual(read(db, 'account.asset', aRes.id).asset_properties, { [kAssetTag]: 'SRV-101', [kFloor]: 3 });

  // Depreciate
  db = postDepreciation(db, read(db, 'account.asset', aRes.id), '2026-12-31');
  assert.deepEqual(read(db, 'account.asset', aRes.id).asset_properties, { [kAssetTag]: 'SRV-101', [kFloor]: 3 });

  // Ledger variant copies asset_properties
  const ifrsJournal = create(db, 'account.journal', { name: 'IFRS Dep', code: 'IFRS', type: 'general', company_id: 1 });
  const ifrsGroup = create(ifrsJournal.db, 'account.journal.group', {
    name: 'IFRS',
    company_id: 1,
    journal_ids: [ifrsJournal.id],
  });
  db = ifrsGroup.db;
  db = createLedgerVariant(db, read(db, 'account.asset', aRes.id), {
    ledgerGroupId: ifrsGroup.id,
    ledgerJournalId: ifrsJournal.id,
  });
  const variant = search(db, 'account.asset').find((a) => a.main_variant_id === aRes.id);
  assert.ok(variant, 'Ledger variant asset must exist');
  assert.deepEqual(variant.asset_properties, { [kAssetTag]: 'SRV-101', [kFloor]: 3 });

  // Duplicate asset copies values cleanly (and drops removed keys if definition removed)
  const dupVals = duplicateValues('account.asset', read(db, 'account.asset', aRes.id), db);
  assert.deepEqual(dupVals.asset_properties, { [kAssetTag]: 'SRV-101', [kFloor]: 3 });

  // Modify asset gross increase child copies properties (date must be >= last posted depreciation '2026-12-31')
  db = modifyAsset(db, read(db, 'account.asset', aRes.id), {
    date: '2027-01-15',
    value_change: 4000,
    accountId: env.acc1Id,
  });
  const incChild = search(db, 'account.asset').find((a) => a.parent_id === aRes.id && a.id !== variant.id);
  assert.ok(incChild, 'Gross increase child asset must exist');
  assert.deepEqual(incChild.asset_properties, { [kAssetTag]: 'SRV-101', [kFloor]: 3 });

  // Confirm variant & child before disposing, then sell/dispose main asset — properties remain intact
  const lossAcc = accountId(db, '680000', 1);
  const gainAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && (!a.company_id || a.company_id === 1 || a.company_ids?.includes(1))).id;
  db = confirmAsset(db, read(db, 'account.asset', variant.id));
  db = disposeAsset(db, read(db, 'account.asset', variant.id), {
    date: '2026-12-31',
    saleValue: 0,
    lossAccountId: lossAcc,
  });
  db = confirmAsset(db, read(db, 'account.asset', incChild.id));
  db = disposeAsset(db, read(db, 'account.asset', incChild.id), {
    date: '2026-12-31',
    saleValue: 0,
    lossAccountId: lossAcc,
  });
  const sellPartner = create(db, 'res.partner', { name: 'Buyer Corp', company_id: 1 });
  const saleInv = create(sellPartner.db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: sellPartner.id,
    company_id: 1,
    invoice_date: '2026-12-31',
    date: '2026-12-31',
    invoice_line_ids: [{ qty: 1, price_unit: 9500, tax: 0, account_id: gainAcc }],
  });
  db = postMove(saleInv.db, saleInv.id);
  db = disposeAsset(db, read(db, 'account.asset', aRes.id), {
    date: '2026-12-31',
    saleValue: 9500,
    invoiceId: saleInv.id,
    lossAccountId: lossAcc,
    gainAccountId: gainAcc,
  });
  const disposed = read(db, 'account.asset', aRes.id);
  assert.equal(disposed.state, 'close');
  assert.deepEqual(disposed.asset_properties, { [kAssetTag]: 'SRV-101', [kFloor]: 3 });

  // Transfer depreciation account via activateDepreciation copies properties to new asset
  db = write(db, 'account.account', env.acc2Id, { asset_properties_definition: [{ name: kAssetTag, string: 'Asset Tag', type: 'char' }] });
  const transSrc = create(db, 'account.asset', {
    name: 'Transferrable Machine',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    acquisition_date: '2026-01-01',
    original_value: 6000,
    method_number: 3,
    method_period: '12',
    asset_properties: { [kAssetTag]: 'MCH-9', [kFloor]: 2 },
  });
  db = confirmAsset(transSrc.db, read(transSrc.db, 'account.asset', transSrc.id));
  db = activateDepreciation(db, read(db, 'account.asset', transSrc.id), {
    date: '2026-07-01',
    newAccountAssetId: env.acc2Id,
  });
  const transferred = search(db, 'account.asset').find((a) => a.account_asset_id === env.acc2Id);
  assert.ok(transferred, 'Transferred asset must exist');
  // kFloor is not on acc2Id so it was pruned; kAssetTag survives!
  assert.deepEqual(transferred.asset_properties, { [kAssetTag]: 'MCH-9' });
});

// ---------------------------------------------------------------------------
// 3. Loans: define on journal, create loan, change journal, generate entries
// ---------------------------------------------------------------------------
test('loan properties work across journal definition, journal switch, confirmation and posted instalments', () => {
  let db = seed();
  const bnk1 = search(db, 'account.journal').find((j) => j.code === 'BNK1');
  const bnk2 = create(db, 'account.journal', { name: 'Bank Loan J2', code: 'BNK2', type: 'bank', company_id: 1 });
  db = bnk2.db;

  const kFacility = newPropertyKey('Facility Ref');
  const kSecured = newPropertyKey('Collateral');
  const kBankRate = newPropertyKey('Bank Only');

  db = write(db, 'account.journal', bnk1.id, {
    loan_properties_definition: [
      { name: kFacility, string: 'Facility Ref', type: 'char', default: 'FAC-1' },
      { name: kSecured, string: 'Collateralized', type: 'boolean', default: true },
      { name: kBankRate, string: 'Covenant Tier', type: 'selection', selection: [['a', 'Tier A'], ['b', 'Tier B']], default: 'a' },
    ],
  });
  db = write(db, 'account.journal', bnk2.id, {
    loan_properties_definition: [
      { name: kFacility, string: 'Facility Reference', type: 'char', default: 'FAC-2' },
    ],
  });

  const loan = create(db, 'account.loan', {
    journal_id: bnk1.id,
    bank_account_id: accountId(db, '101401'),
    principal_account_id: accountId(db, '260000'),
    interest_account_id: accountId(db, '690400'),
    name: 'Working Capital Loan',
    lender_id: 2,
    amount: 6000,
    start_date: '2026-01-10',
    duration: 6,
    interest_rate: 4,
    method: 'annuity',
    loan_properties: { [kFacility]: 'WC-2026', [kSecured]: true, [kBankRate]: 'b' },
  });
  db = loan.db;

  // Switch journal -> drops kSecured and kBankRate, keeps kFacility
  db = write(db, 'account.loan', loan.id, { journal_id: bnk2.id });
  assert.deepEqual(read(db, 'account.loan', loan.id).loan_properties, { [kFacility]: 'WC-2026' });

  // Switch back to bnk1 and confirm + post due entries
  db = write(db, 'account.loan', loan.id, {
    journal_id: bnk1.id,
    loan_properties: { [kFacility]: 'WC-2026', [kSecured]: true, [kBankRate]: 'a' },
  });
  db = confirmLoan(db, read(db, 'account.loan', loan.id));
  db = postDueLines(db, read(db, 'account.loan', loan.id), '2026-04-30');
  const runningLoan = read(db, 'account.loan', loan.id);
  assert.equal(runningLoan.state, 'running');
  assert.deepEqual(runningLoan.loan_properties, { [kFacility]: 'WC-2026', [kSecured]: true, [kBankRate]: 'a' });
  const moves = search(db, 'account.move').filter((m) => m.ref?.includes(runningLoan.name) && m.state === 'posted');
  assert.ok(moves.length >= 2);
  assert.ok(moves.every((m) => isBalanced(m.line_ids)));
});

// ---------------------------------------------------------------------------
// 4. Guards & multi-company validation (ORM + sync applyDiff)
// ---------------------------------------------------------------------------
test('guards enforce property types, keys, selections, tags, definitions, and multi-company m2o visibility', () => {
  const env = assetEnv();
  const co2 = create(env.db, 'res.company', { name: 'Branch Co' });
  const partnerCo2 = create(co2.db, 'res.partner', { name: 'Co2 Only Partner', company_id: co2.id });
  const assetAccCo2 = create(partnerCo2.db, 'account.account', {
    code: '151200',
    name: 'Co2 Equipment',
    account_type: 'asset_fixed',
    company_id: co2.id,
  });
  const sharedAcc = create(assetAccCo2.db, 'account.account', {
    code: '151300',
    name: 'Shared Machinery',
    account_type: 'asset_fixed',
    company_id: 1,
    company_ids: [1, co2.id],
  });
  let db = sharedAcc.db;

  const kPartner = newPropertyKey('Maintainer');
  const kSel = newPropertyKey('Grade');
  const kTag = newPropertyKey('Zone');
  const kNum = newPropertyKey('Seats');
  const defs = [
    { name: kPartner, string: 'Maintainer', type: 'many2one', comodel: 'res.partner' },
    { name: kSel, string: 'Grade', type: 'selection', selection: [['a', 'A'], ['b', 'B']] },
    { name: kTag, string: 'Zone', type: 'tags', tags: ['North', 'South'] },
    { name: kNum, string: 'Seats', type: 'integer' },
  ];
  db = write(db, 'account.account', sharedAcc.id, { asset_properties_definition: defs });

  // Invalid definition shapes rejected
  assert.throws(() => write(db, 'account.account', env.acc1Id, {
    asset_properties_definition: [{ name: 'dup', string: 'One', type: 'char' }, { name: 'dup', string: 'Two', type: 'char' }],
  }), /duplicate|Invalid value/i);
  assert.throws(() => write(db, 'account.account', env.acc1Id, {
    asset_properties_definition: [{ name: 'bad', string: 'Missing Model', type: 'many2one' }],
  }), /related model|comodel/i);
  assert.throws(() => write(db, 'account.account', env.acc1Id, {
    asset_properties_definition: Array.from({ length: 55 }, (_, i) => ({ name: `p_${i}`, string: `P${i}`, type: 'char' })),
  }), /too many|Invalid value/i);
  assert.throws(() => write(db, 'account.account', env.acc2Id, {
    asset_properties_definition: [{ name: kPartner, string: 'Foreign Default', type: 'many2one', comodel: 'res.partner', default: partnerCo2.id }],
  }), /another company/i);

  // Co1 asset on shared account: partnerA (co1) succeeds, partnerCo2 (co2 only) is rejected
  const baseAsset = {
    name: 'Shared Asset 1',
    company_id: 1,
    account_asset_id: sharedAcc.id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 5000,
    method_number: 5,
    method_period: '12',
  };
  assert.throws(() => create(db, 'account.asset', {
    ...baseAsset,
    asset_properties: { [kPartner]: partnerCo2.id },
  }), /another company/i);

  assert.throws(() => create(db, 'account.asset', {
    ...baseAsset,
    asset_properties: { [kSel]: 'invalid_opt' },
  }), /Invalid value for Grade/i);

  assert.throws(() => create(db, 'account.asset', {
    ...baseAsset,
    asset_properties: { [kTag]: ['East'] },
  }), /Invalid value for Zone/i);

  assert.throws(() => create(db, 'account.asset', {
    ...baseAsset,
    asset_properties: { [kNum]: 12.5 },
  }), /Invalid value for Seats/i);

  assert.throws(() => create(db, 'account.asset', {
    ...baseAsset,
    asset_properties: { unknown_key: 'hack' },
  }), /Unknown property/i);

  // Valid co1 asset and co2 asset on the SAME shared account stay valid!
  const aCo1 = create(db, 'account.asset', {
    ...baseAsset,
    asset_properties: { [kPartner]: env.partnerAId, [kSel]: 'a', [kTag]: ['North'], [kNum]: 4 },
  });
  db = aCo1.db;

  const co2Journal = create(db, 'account.journal', { name: 'Co2 Misc', code: 'M2', type: 'general', company_id: co2.id });
  const co2Dep = create(co2Journal.db, 'account.account', { code: '152200', name: 'Co2 Dep', account_type: 'asset_fixed', company_id: co2.id });
  const co2Exp = create(co2Dep.db, 'account.account', { code: '680200', name: 'Co2 Exp', account_type: 'expense_depreciation', company_id: co2.id });
  db = co2Exp.db;
  const aCo2 = create(db, 'account.asset', {
    name: 'Shared Asset 2',
    company_id: co2.id,
    account_asset_id: sharedAcc.id,
    account_depreciation_id: co2Dep.id,
    account_depreciation_expense_id: co2Exp.id,
    journal_id: co2Journal.id,
    acquisition_date: '2026-01-10',
    original_value: 7000,
    method_number: 5,
    method_period: '12',
    asset_properties: { [kPartner]: partnerCo2.id, [kSel]: 'b', [kTag]: ['South'], [kNum]: 8 },
  });
  db = aCo2.db;
  assert.equal(read(db, 'account.asset', aCo2.id).asset_properties[kPartner], partnerCo2.id);

  // Sync applyDiff rejects forged unknown key or cross-company m2o
  const badLocal = structuredClone(db);
  badLocal.records['account.asset'] = badLocal.records['account.asset'].map((r) =>
    r.id === aCo1.id ? { ...r, asset_properties: { ...r.asset_properties, [kPartner]: partnerCo2.id } } : r,
  );
  const badDiff = diffDb(db, badLocal);
  assert.throws(() => applyDiff(db, badDiff, { isAdmin: true }), /another company/i);
  assert.ok(setCompanies); // ensure company helper imported cleanly
});

// ---------------------------------------------------------------------------
// 5. Offline sync via diffDb + applyDiff (non-admin accounting user vs non-accounting user, temp id remap)
// ---------------------------------------------------------------------------
test('offline sync diffDb + applyDiff syncs parent definitions and child property values for non-admin accounting user and remaps m2o ids', () => {
  const env = assetEnv();
  let serverDb = env.db;

  // Non-admin user with accounting access edits definitions + creates asset with new partner in one offline batch
  const acctUser = { id: 77, isAdmin: false, apps: ['accounting'], company_id: 1, company_ids: [1] };
  assert.equal(canEditPropertyDefinitions(acctUser, 'account.account', { server: true }), true);
  const salesUser = { id: 78, isAdmin: false, apps: ['sales'], company_id: 1, company_ids: [1] };
  assert.equal(canEditPropertyDefinitions(salesUser, 'account.account', { server: true }), false);

  // Rival partner created on server so client's new partner id collides and must be remapped by assignIds!
  const kOwner = newPropertyKey('Owner');
  const kCode = newPropertyKey('Asset Code');
  const clientBase = structuredClone(serverDb);
  serverDb = create(serverDb, 'res.partner', { name: 'Rival Partner', company_id: 1 }).db;

  // Offline client (non-admin accounting user) edits account definitions, creates a new partner, and creates an asset referencing that partner in properties
  let clientDb = write(clientBase, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kCode, string: 'Asset Code', type: 'char' },
      { name: kOwner, string: 'Owner Contact', type: 'many2one', comodel: 'res.partner' },
    ],
  });
  const localPartner = create(clientDb, 'res.partner', { name: 'Offline Created Custodian', company_id: 1 });
  clientDb = localPartner.db;
  const localAsset = create(clientDb, 'account.asset', {
    name: 'OfflineSynced Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(clientDb, 'MISC', 1),
    acquisition_date: '2026-02-01',
    original_value: 4500,
    method_number: 3,
    method_period: '12',
    asset_properties: { [kCode]: 'OFF-1', [kOwner]: localPartner.id },
  });

  const rawDiff = diffDb(clientBase, localAsset.db);
  const { diff, remapped } = assignIds(serverDb, rawDiff);
  const appliedDb = applyDiff(serverDb, diff, { allowed: writableModelsForApps(['accounting']) });
  const movedPartnerId = remapped['res.partner']?.[localPartner.id];
  assert.ok(movedPartnerId && movedPartnerId !== localPartner.id);
  const syncedPartner = read(appliedDb, 'res.partner', movedPartnerId);
  const syncedAsset = search(appliedDb, 'account.asset').find((a) => a.name === 'OfflineSynced Asset');
  assert.equal(syncedPartner.name, 'Offline Created Custodian');
  assert.ok(syncedAsset && syncedAsset.id > 0);
  assert.equal(syncedAsset.asset_properties[kCode], 'OFF-1');
  assert.equal(syncedAsset.asset_properties[kOwner], movedPartnerId);
  assert.equal(read(appliedDb, 'account.account', env.acc1Id).asset_properties_definition.length, 2);

  // Non-accounting user cannot write account.account property definitions via applyDiff
  assert.throws(() => applyDiff(serverDb, diff, { allowed: writableModelsForApps(['sales']) }), /No access to/i);
});

// ---------------------------------------------------------------------------
// 6. List columns, search/filter, CSV & XLSX exports
// ---------------------------------------------------------------------------
test('list optional columns, property search/filter, and CSV/XLSX exports include property values', async () => {
  const { exportFields, exportTable } = await import('./views/ExportDialog.jsx');
  const { visibleListColumns } = await import('./views/List.jsx');
  const env = assetEnv();
  const kSerial = newPropertyKey('Serial');
  const kTier = newPropertyKey('Tier');
  const kTags = newPropertyKey('Labels');

  let db = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kSerial, string: 'Serial', type: 'char' },
      { name: kTier, string: 'Tier', type: 'selection', selection: [['gold', 'Gold'], ['silver', 'Silver']] },
      { name: kTags, string: 'Labels', type: 'tags', tags: ['HQ', 'Field'] },
    ],
  });

  const misc = journalId(db, 'MISC', 1);
  const a1 = create(db, 'account.asset', {
    name: 'Generator One',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    acquisition_date: '2026-01-01',
    original_value: 2000,
    method_number: 2,
    method_period: '12',
    asset_properties: { [kSerial]: 'GEN-8899', [kTier]: 'gold', [kTags]: ['HQ'] },
  });
  const a2 = create(a1.db, 'account.asset', {
    name: 'Generator Two',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    acquisition_date: '2026-01-01',
    original_value: 3000,
    method_number: 2,
    method_period: '12',
    asset_properties: { [kSerial]: 'GEN-1122', [kTier]: 'silver', [kTags]: ['Field'] },
  });
  db = a2.db;

  // Optional columns on List
  const colSerial = `asset_properties.${kSerial}:char`;
  const colTier = `asset_properties.${kTier}:selection`;
  const colTags = `asset_properties.${kTags}:tags`;
  const propListFields = propertyListFields(db, 'account.asset');
  const optCols = propertyOptionalColumns(db, 'account.asset');
  assert.ok(optCols.includes(colSerial));
  assert.equal(propListFields[colSerial]?.label, 'Serial');
  const visCols = visibleListColumns(
    models['account.asset'],
    db,
    { [colSerial]: true, [colTier]: true },
    {
      list: ['name'],
      optionalList: [...(models['account.asset'].listOptional ?? []), ...optCols],
      listFields: propListFields,
    },
  );
  assert.deepEqual(visCols.cols, ['name', colSerial, colTier]);

  // Search by property value in asset list (matches expects array of lowercase search terms)
  assert.equal(matches(db, 'account.asset', read(db, 'account.asset', a1.id), ['gen-8899']), true);
  assert.equal(matches(db, 'account.asset', read(db, 'account.asset', a2.id), ['gen-8899']), false);
  assert.equal(matches(db, 'account.asset', read(db, 'account.asset', a1.id), ['gold']), true);

  // Filter & groupRecords on property columns
  const propFilterGroups = propertyFilters(db, 'account.asset');
  const goldFilter = propFilterGroups.flat().find((f) => f.label === 'Tier: Gold');
  assert.ok(goldFilter);
  const filtered = applyFilters(
    'account.asset',
    [read(db, 'account.asset', a1.id), read(db, 'account.asset', a2.id)],
    [goldFilter.id],
    db,
    [...(models['account.asset'].filters ?? []), ...propFilterGroups],
  );
  assert.deepEqual(filtered.map((r) => r.id), [a1.id]);

  const grouped = groupRecords(db, 'account.asset', [read(db, 'account.asset', a1.id), read(db, 'account.asset', a2.id)], colTier, propListFields);
  assert.deepEqual(grouped.map((g) => g.label), ['Gold', 'Silver']);

  // Export CSV and XLSX including chosen property columns
  const expFields = exportFields('account.asset', propListFields, false, db);
  assert.ok(expFields.some((e) => e.path === colSerial));
  const table = exportTable(
    db,
    'account.asset',
    [read(db, 'account.asset', a1.id), read(db, 'account.asset', a2.id)],
    ['name', colSerial, colTier, colTags],
    false,
    {},
    propListFields,
  );
  assert.deepEqual(table.rows[0], ['Asset Name', 'Serial', 'Tier', 'Labels']);
  assert.deepEqual(table.rows[1], ['Generator One', 'GEN-8899', 'Gold', 'HQ']);
  assert.deepEqual(table.rows[2], ['Generator Two', 'GEN-1122', 'Silver', 'Field']);

  const csvRound = fromCsv(toCsv(table.rows));
  assert.deepEqual(csvRound[1], ['Generator One', 'GEN-8899', 'Gold', 'HQ']);

  const xlsxBytes = buildXlsx(table.rows, { sheetName: 'Assets', columnTypes: table.columnTypes });
  const parsedXlsx = readXlsx(xlsxBytes);
  assert.deepEqual(parsedXlsx.rows[1], ['Generator One', 'GEN-8899', 'Gold', 'HQ']);

  // Loan list search + filter works identically
  const bnk1 = search(db, 'account.journal').find((j) => j.code === 'BNK1');
  const kLoanTag = newPropertyKey('Portfolio');
  db = write(db, 'account.journal', bnk1.id, {
    loan_properties_definition: [{ name: kLoanTag, string: 'Portfolio', type: 'selection', selection: [['core', 'Core'], ['green', 'Green']] }],
  });
  const loanRec = create(db, 'account.loan', {
    journal_id: bnk1.id,
    bank_account_id: accountId(db, '101401'),
    principal_account_id: accountId(db, '260000'),
    interest_account_id: accountId(db, '690400'),
    name: 'Solar Loan',
    lender_id: 2,
    amount: 1000,
    start_date: '2026-01-10',
    duration: 4,
    interest_rate: 3,
    method: 'annuity',
    loan_properties: { [kLoanTag]: 'green' },
  });
  assert.equal(matches(loanRec.db, 'account.loan', read(loanRec.db, 'account.loan', loanRec.id), ['green']), true);
  const loanPropFilterGroups = propertyFilters(loanRec.db, 'account.loan');
  const loanGreenFilter = loanPropFilterGroups.flat().find((f) => f.label === 'Portfolio: Green');
  assert.ok(loanGreenFilter);
  assert.equal(
    applyFilters(
      'account.loan',
      [read(loanRec.db, 'account.loan', loanRec.id)],
      [loanGreenFilter.id],
      loanRec.db,
      [...(models['account.loan'].filters ?? []), ...loanPropFilterGroups],
    ).length,
    1,
  );
});

// ---------------------------------------------------------------------------
// 7. FormView UI: gear / "Add a property" add/rename/reorder/remove saves on parent & hides without edit rights
// ---------------------------------------------------------------------------
test('FormView properties gear UI adds, renames, reorders, removes definitions on parent and hides gear when readonly or unauthorized', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { PropertiesField } = await import('./ui.jsx');
  const { FormView } = await import('./views/FormView.jsx');
  const { initStore, commit, getDb } = await import('./store.js');

  await initStore();
  const baseEnv = assetEnv(getDb());
  const kAlpha = newPropertyKey('Alpha');
  const kBeta = newPropertyKey('Beta');
  let db = write(baseEnv.db, 'account.account', baseEnv.acc1Id, {
    asset_properties_definition: [
      { name: kAlpha, string: 'Alpha', type: 'char' },
      { name: kBeta, string: 'Beta', type: 'integer' },
    ],
  });
  const assetRes = create(db, 'account.asset', {
    name: 'CNC Mill',
    company_id: 1,
    account_asset_id: baseEnv.acc1Id,
    account_depreciation_id: baseEnv.accDepId,
    account_depreciation_expense_id: baseEnv.accDepExpId,
    journal_id: journalId(db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 8000,
    method_number: 4,
    method_period: '12',
    asset_properties: { [kAlpha]: 'A1', [kBeta]: 42 },
  });
  commit(assetRes.db);
  db = getDb();

  // Check gear visibility when user lacks parent edit rights vs has edit rights
  const noEditEl = makeEl('div');
  noEditEl.ownerDocument = globalThis.document;
  const noEditRoot = createRoot(noEditEl);
  await React.act(async () => {
    noEditRoot.render(React.createElement(PropertiesField, {
      db,
      model: 'account.asset',
      fieldName: 'asset_properties',
      field: models['account.asset'].fields.asset_properties,
      value: read(db, 'account.asset', assetRes.id).asset_properties,
      onChange: () => {},
      id: 'f-asset_properties',
      readonly: false,
      record: read(db, 'account.asset', assetRes.id),
      canEditParent: false,
      onSaveDefinitions: () => {},
    }));
  });
  assert.equal(find(noEditEl, (n) => n.tagName === 'BUTTON' && n.textContent?.includes('Add a property')), null);

  // Full FormView test: click gear ("Add a property"), add a third property, rename Alpha, reorder, remove Beta, Save
  globalThis.location = { hash: `#/accounting/assets/${assetRes.id}` };
  const rootEl = makeEl('div');
  rootEl.ownerDocument = globalThis.document;
  const root = createRoot(rootEl);

  await React.act(async () => {
    root.render(React.createElement(FormView, {
      leaf: { model: 'account.asset', key: 'assets', label: 'Assets' },
      id: assetRes.id,
      base: '#/accounting/assets',
      params: new URLSearchParams(),
    }));
  });

  const gearBtn = find(rootEl, (n) => n.tagName === 'BUTTON' && n.className?.includes('properties-gear-btn'));
  assert.ok(gearBtn, 'Gear button ("Add a property") must render for parent-editable user');
  await React.act(async () => {
    reactProps(gearBtn).onClick();
  });

  const modal = find(rootEl, (n) => n.className?.includes('properties-modal'));
  assert.ok(modal, 'Properties definition modal must open');

  // Add a property inside the modal
  const addDefBtn = find(modal, (n) => n.tagName === 'BUTTON' && n.textContent?.includes('Add a property'));
  assert.ok(addDefBtn);
  await React.act(async () => {
    reactProps(addDefBtn).onClick();
  });

  const labelInputs = () => findAll(modal, (n) => n.tagName === 'INPUT' && n.className?.includes('properties-def-label'));
  assert.equal(labelInputs().length, 3);

  // Rename first property ("Alpha" -> "Alpha Renamed") and new third property ("Property" -> "Gamma")
  await React.act(async () => {
    reactProps(labelInputs()[0]).onChange({ target: { value: 'Alpha Renamed' } });
  });
  await React.act(async () => {
    reactProps(labelInputs()[2]).onChange({ target: { value: 'Gamma' } });
  });

  // Reorder: move first item down one slot -> [Beta, Alpha Renamed, Gamma] and Save
  const row0 = findAll(modal, (n) => n.className?.includes('properties-def-row'))[0];
  const downBtn = find(row0, (n) => n.tagName === 'BUTTON' && n.textContent === '↓');
  assert.ok(downBtn);
  await React.act(async () => {
    reactProps(downBtn).onClick();
  });

  const saveModalBtn = findAll(modal, (n) => n.tagName === 'BUTTON').find((b) => b.textContent === 'Save');
  assert.ok(saveModalBtn);
  await React.act(async () => {
    reactProps(saveModalBtn).onClick();
  });

  const reorderedDefs = read(getDb(), 'account.account', baseEnv.acc1Id).asset_properties_definition;
  assert.deepEqual(reorderedDefs.map((d) => d.string), ['Beta', 'Alpha Renamed', 'Gamma']);

  // Reopen gear modal and remove Beta (first item), then Save
  const gearBtn2 = find(rootEl, (n) => n.tagName === 'BUTTON' && n.className?.includes('properties-gear-btn'));
  await React.act(async () => {
    reactProps(gearBtn2).onClick();
  });
  const modal2 = find(rootEl, (n) => n.className?.includes('properties-modal'));
  const removeBtn0 = findAll(modal2, (n) => n.tagName === 'BUTTON' && n.className?.includes('properties-def-remove'))[0];
  await React.act(async () => {
    reactProps(removeBtn0).onClick();
  });
  const saveModalBtn2 = findAll(modal2, (n) => n.tagName === 'BUTTON').find((b) => b.textContent === 'Save');
  await React.act(async () => {
    reactProps(saveModalBtn2).onClick();
  });

  const updatedDefs = read(getDb(), 'account.account', baseEnv.acc1Id).asset_properties_definition;
  assert.deepEqual(updatedDefs.map((d) => d.string), ['Alpha Renamed', 'Gamma']);
  assert.equal(updatedDefs[0].name, kAlpha);
  // Beta disappears from display (verify cleanly on fresh render to avoid dom.js insertBefore duplicate child artifact)
  const freshEl = makeEl('div');
  freshEl.ownerDocument = globalThis.document;
  const freshRoot = createRoot(freshEl);
  await React.act(async () => {
    freshRoot.render(React.createElement(FormView, {
      leaf: { model: 'account.asset', key: 'assets', label: 'Assets' },
      id: assetRes.id,
      base: '#/accounting/assets',
      params: new URLSearchParams(),
    }));
  });
  const grid = find(freshEl, (n) => n.className?.includes('properties-grid'));
  const gridLabels = findAll(grid, (n) => n.tagName === 'LABEL').map((l) => l.textContent);
  assert.deepEqual(gridLabels, ['Alpha Renamed', 'Gamma']);
  // Stored asset retains alpha value and drops removed beta key on next write
  const afterNextWrite = write(getDb(), 'account.asset', assetRes.id, { name: 'CNC Mill Updated' });
  assert.equal(read(afterNextWrite, 'account.asset', assetRes.id).asset_properties[kAlpha], 'A1');
  assert.equal(kBeta in read(afterNextWrite, 'account.asset', assetRes.id).asset_properties, false);
});

// ---------------------------------------------------------------------------
// 8. Dark mode CSS check: properties rules use CSS variables only (no hardcoded colors)
// ---------------------------------------------------------------------------
test('properties CSS uses CSS variables only without hardcoded colors', () => {
  const css = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const start = css.indexOf('.properties-block');
  assert.ok(start >= 0, '.properties-block CSS rules must exist');
  const propCss = css.slice(start);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(propCss), false, 'must not contain hex colors');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(propCss), false, 'must not contain rgb/hsl colors');
  assert.ok(propCss.includes('var(--surface)'));
  assert.ok(propCss.includes('var(--border)'));
  assert.ok(propCss.includes('var(--text)'));
});

// ---------------------------------------------------------------------------
// 9. Qodo Finding (1): queued saves remap property many2one ids via remapDiff
// ---------------------------------------------------------------------------
test('Qodo 1: remapDiff and queued client commits remap property many2one references without an external resolver', async () => {
  const env = assetEnv();
  const kOwner = newPropertyKey('Owner');
  let baseDb = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [{ name: kOwner, string: 'Owner Contact', type: 'many2one', comodel: 'res.partner' }],
  });
  // Occupy temp partner id on server so first client request's new partner gets reassigned
  const rival = create(baseDb, 'res.partner', { name: 'Rival Partner', company_id: 1 });
  const serverDbAfterRival = rival.db;

  // Client 1 creates a local partner (takes rival.id locally) then queues an asset referencing that local partner
  const localPartner = create(baseDb, 'res.partner', { name: 'Queued Custodian', company_id: 1 });
  const diff1 = diffDb(baseDb, localPartner.db);
  const { diff: assigned1, remapped: remapped1 } = assignIds(serverDbAfterRival, diff1);
  const savedAfter1 = applyDiff(serverDbAfterRival, assigned1, { isAdmin: true });
  const movedPartnerId = remapped1['res.partner']?.[localPartner.id];
  assert.ok(movedPartnerId && movedPartnerId !== localPartner.id);

  // Second save was queued from localPartner.db before diff1's remap arrived
  const localAsset = create(localPartner.db, 'account.asset', {
    name: 'Queued Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(localPartner.db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 3000,
    method_number: 3,
    method_period: '12',
    asset_properties: { [kOwner]: localPartner.id },
  });
  const queuedDiff = diffDb(localPartner.db, localAsset.db);
  const identities = queuedRemap([queuedDiff], remapped1);
  const remappedQueued = remapDiff(queuedDiff, identities, savedAfter1);
  assert.equal(remappedQueued.upserts['account.asset'][0].asset_properties[kOwner], movedPartnerId);

  const { diff: finalAssigned } = assignIds(savedAfter1, remappedQueued);
  const savedAfter2 = applyDiff(savedAfter1, finalAssigned, { isAdmin: true });
  const syncedAsset = search(savedAfter2, 'account.asset').find((a) => a.name === 'Queued Asset');
  assert.equal(syncedAsset.asset_properties[kOwner], movedPartnerId);

  // rebaseDiff also remaps property relations when given db
  const rebased = rebaseDiff(queuedDiff, remapped1, savedAfter1);
  assert.equal(rebased.upserts['account.asset'][0].asset_properties[kOwner], movedPartnerId);

  // Also verify store.js queued commit() path with mocked server fetch
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origSetInterval = globalThis.setInterval;
  try {
    globalThis.setInterval = () => 0;
    globalThis.window = globalThis.window ?? { dispatchEvent: () => {} };
    let serverSnapshot = structuredClone(serverDbAfterRival);
    let resolveReq1;
    let reqCount = 0;
    globalThis.fetch = async (path, opts) => {
      if (path === '/api/session') {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ id: 1, login: 'admin', name: 'Admin', isAdmin: true }) };
      }
      if (path === '/api/db') {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json', etag: '"e1"' }), json: async () => structuredClone(baseDb) };
      }
      if (path === '/api/diff') {
        reqCount += 1;
        const body = JSON.parse(opts.body);
        if (reqCount === 1) {
          await new Promise((r) => { resolveReq1 = r; });
        }
        const { diff: d, remapped } = assignIds(serverSnapshot, body);
        serverSnapshot = applyDiff(serverSnapshot, d, { isAdmin: true });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ ...structuredClone(serverSnapshot), remapped }),
        };
      }
      throw new Error(`Unexpected fetch ${path}`);
    };
    const { initStore, commit, getDb } = await import('./store.js');
    await initStore();
    const pRes = create(getDb(), 'res.partner', { name: 'Store Queued Partner', company_id: 1 });
    const p1 = commit(pRes.db);
    const aRes = create(getDb(), 'account.asset', {
      name: 'Store Queued Asset',
      company_id: 1,
      account_asset_id: env.acc1Id,
      account_depreciation_id: env.accDepId,
      account_depreciation_expense_id: env.accDepExpId,
      journal_id: journalId(getDb(), 'MISC', 1),
      acquisition_date: '2026-01-10',
      original_value: 2000,
      method_number: 2,
      method_period: '12',
      asset_properties: { [kOwner]: pRes.id },
    });
    const p2 = commit(aRes.db);
    // Let req1 resolve after p2 was already queued
    await new Promise((r) => setTimeout(r, 10));
    resolveReq1();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    const finalPartnerId = r1.remapped['res.partner'][pRes.id];
    assert.ok(finalPartnerId && finalPartnerId !== pRes.id);
    const finalAsset = search(getDb(), 'account.asset').find((a) => a.name === 'Store Queued Asset');
    assert.equal(finalAsset.asset_properties[kOwner], finalPartnerId);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.window = origWindow;
    globalThis.setInterval = origSetInterval;
    setActor(null);
    const { initStore } = await import('./store.js');
    await initStore();
  }
});

// ---------------------------------------------------------------------------
// 10. Qodo Findings (2, 3): delete errors hide foreign names & guards block probing
// ---------------------------------------------------------------------------
test('Qodo 2 & 3: referenceTo hides foreign asset names and propertiesGuard rejects unreadable targets with uniform messages', () => {
  const env = assetEnv();
  const co2 = createCompany(env.db, { name: 'Branch Two', currency_id: env.db.records['res.company'][0].currency_id });
  const sharedPartner = create(co2.db, 'res.partner', { name: 'Shared Vendor' });
  const partnerCo2 = create(sharedPartner.db, 'res.partner', { name: 'Secret Co2 Vendor', company_id: co2.id });
  const sharedAcc = create(partnerCo2.db, 'account.account', {
    code: '151900',
    name: 'Shared Asset Account',
    account_type: 'asset_fixed',
    company_id: 1,
    company_ids: [1, co2.id],
  });
  const co2Journal = create(sharedAcc.db, 'account.journal', { name: 'Co2 J', code: 'C2J', type: 'general', company_id: co2.id });
  const co2Dep = create(co2Journal.db, 'account.account', { code: '152900', name: 'Co2 Dep', account_type: 'asset_fixed', company_id: co2.id });
  const co2Exp = create(co2Dep.db, 'account.account', { code: '680900', name: 'Co2 Exp', account_type: 'expense_depreciation', company_id: co2.id });
  const kVendor = newPropertyKey('Vendor');
  let db = write(co2Exp.db, 'account.account', sharedAcc.id, {
    asset_properties_definition: [{ name: kVendor, string: 'Vendor', type: 'many2one', comodel: 'res.partner' }],
  });
  const co2Asset = create(db, 'account.asset', {
    name: 'Confidential Branch Asset',
    company_id: co2.id,
    account_asset_id: sharedAcc.id,
    account_depreciation_id: co2Dep.id,
    account_depreciation_expense_id: co2Exp.id,
    journal_id: co2Journal.id,
    acquisition_date: '2026-01-10',
    original_value: 5000,
    method_number: 4,
    method_period: '12',
    asset_properties: { [kVendor]: sharedPartner.id },
  });
  db = co2Asset.db;

  // (2) Company-1-limited user deletes sharedPartner -> must NOT disclose "Confidential Branch Asset"
  const co1DeleteDiff = { upserts: {}, deletes: { 'res.partner': [sharedPartner.id] } };
  const co1Opts = {
    isAdmin: false,
    companies: new Set([1]),
    allowed: writableModelsForApps(['accounting']),
    readable: modelsForApps(['accounting']),
    apps: ['accounting'],
  };
  let deleteErr = null;
  try {
    applyDiff(db, co1DeleteDiff, co1Opts);
  } catch (e) {
    deleteErr = e.message;
  }
  assert.ok(deleteErr, 'deletion must be blocked');
  assert.match(deleteErr, /still used by a record in another company/i);
  assert.equal(deleteErr.includes('Confidential Branch Asset'), false);
  assert.equal(referenceTo(db, 'res.partner', [sharedPartner.id], { companies: new Set([1]) }), 'a record in another company');
  assert.throws(() => unlink(db, 'res.partner', [sharedPartner.id], { companies: new Set([1]) }), /a record in another company/);
  // Unrestricted caller still gets full reference name
  assert.match(referenceTo(db, 'res.partner', [sharedPartner.id]), /Confidential Branch Asset/);

  // (3) Same error message for missing vs company-hidden target on both child properties and parent default
  const tryChildPartner = (targetId) => {
    const cleanChild = create(db, 'account.asset', {
      name: 'Probe Asset',
      company_id: 1,
      account_asset_id: sharedAcc.id,
      account_depreciation_id: env.accDepId,
      account_depreciation_expense_id: env.accDepExpId,
      journal_id: journalId(db, 'MISC', 1),
      acquisition_date: '2026-01-10',
      original_value: 1000,
      method_number: 2,
      method_period: '12',
    });
    const forgedDb = {
      ...cleanChild.db,
      records: {
        ...cleanChild.db.records,
        'account.asset': cleanChild.db.records['account.asset'].map((r) => (
          r.id === cleanChild.id ? { ...r, asset_properties: { [kVendor]: targetId } } : r
        )),
      },
    };
    try {
      applyDiff(db, diffDb(db, forgedDb), co1Opts);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const missingErr = tryChildPartner(999999);
  const co2Err = tryChildPartner(partnerCo2.id);
  assert.ok(missingErr && co2Err);
  assert.equal(co2Err.replace(String(partnerCo2.id), 'ID'), missingErr.replace('999999', 'ID'));
  assert.doesNotMatch(co2Err, /another company/i);

  // Same on definition default
  const tryDefDefault = (targetId) => {
    const forgedAccDb = {
      ...db,
      records: {
        ...db.records,
        'account.account': db.records['account.account'].map((a) => (
          a.id === env.acc1Id
            ? { ...a, asset_properties_definition: [{ name: kVendor, string: 'Vendor', type: 'many2one', comodel: 'res.partner', default: targetId }] }
            : a
        )),
      },
    };
    try {
      applyDiff(db, diffDb(db, forgedAccDb), co1Opts);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const defMissingErr = tryDefDefault(999999);
  const defCo2Err = tryDefDefault(partnerCo2.id);
  assert.ok(defMissingErr && defCo2Err);
  assert.equal(defCo2Err.replace(String(partnerCo2.id), 'ID'), defMissingErr.replace('999999', 'ID'));
  assert.doesNotMatch(defCo2Err, /another company/i);

  // Model read rule: accounting user cannot create definition or store link to unreadable model (hr.payslip in company 1)
  const payslip = create(db, 'hr.payslip', { employee_id: 1, company_id: 1, date_from: '2026-01-01', date_to: '2026-01-31' });
  db = payslip.db;
  const kSlip = newPropertyKey('Slip');
  const slipDefDiff = diffDb(db, write(db, 'account.account', env.acc1Id, {
    asset_properties_definition: [{ name: kSlip, string: 'Payslip', type: 'many2one', comodel: 'hr.payslip' }],
  }));
  assert.throws(() => applyDiff(db, slipDefDiff, co1Opts), /no access to model/i);

  // Even if admin created the definition, accounting user cannot probe/link hr.payslip records
  db = applyDiff(db, slipDefDiff, { isAdmin: true });
  const trySlipChild = (targetId) => {
    const cleanChild = create(db, 'account.asset', {
      name: 'Probe Slip',
      company_id: 1,
      account_asset_id: env.acc1Id,
      account_depreciation_id: env.accDepId,
      account_depreciation_expense_id: env.accDepExpId,
      journal_id: journalId(db, 'MISC', 1),
      acquisition_date: '2026-01-10',
      original_value: 1000,
      method_number: 2,
      method_period: '12',
    });
    const forgedDb = {
      ...cleanChild.db,
      records: {
        ...cleanChild.db.records,
        'account.asset': cleanChild.db.records['account.asset'].map((r) => (
          r.id === cleanChild.id ? { ...r, asset_properties: { [kSlip]: targetId } } : r
        )),
      },
    };
    try {
      applyDiff(db, diffDb(db, forgedDb), co1Opts);
      return null;
    } catch (e) {
      return e.message;
    }
  };
  const slipRealErr = trySlipChild(payslip.id);
  const slipMissErr = trySlipChild(999999);
  assert.ok(slipRealErr && slipMissErr);
  assert.equal(slipRealErr.replace(String(payslip.id), 'ID'), slipMissErr.replace('999999', 'ID'));
});

// ---------------------------------------------------------------------------
// 11. Qodo Finding (4): definition edits never lock existing children
// ---------------------------------------------------------------------------
test('Qodo 4: editing property definitions does not lock children on depreciation, pause/close, modify/activate, or sync; incompatible values display/search/group/export as empty and drop on next write', async () => {
  const { exportTable } = await import('./views/ExportDialog.jsx');
  const env = assetEnv();
  const kType = newPropertyKey('Metric');
  const kSel = newPropertyKey('Grade');
  const kTags = newPropertyKey('Zone');
  const kRel = newPropertyKey('GroupRef');

  let db = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kType, string: 'Metric', type: 'char' },
      { name: kSel, string: 'Grade', type: 'selection', selection: [['old', 'Old'], ['kept', 'Kept']] },
      { name: kTags, string: 'Zone', type: 'tags', tags: ['Legacy', 'Active'] },
      { name: kRel, string: 'GroupRef', type: 'many2one', comodel: 'res.partner' },
    ],
  });
  const grp = create(db, 'account.asset.group', { name: 'Machinery Group', company_id: 1 });
  db = grp.db;
  const misc = journalId(db, 'MISC', 1);
  const mkAsset = (curDb, name) => {
    const res = create(curDb, 'account.asset', {
      name,
      company_id: 1,
      account_asset_id: env.acc1Id,
      account_depreciation_id: env.accDepId,
      account_depreciation_expense_id: env.accDepExpId,
      journal_id: misc,
      acquisition_date: '2026-01-01',
      original_value: 6000,
      method: 'linear',
      method_number: 3,
      method_period: '12',
      asset_properties: {
        [kType]: 'not-an-integer',
        [kSel]: 'old',
        [kTags]: ['Legacy'],
        [kRel]: 999999 - 999999 + env.partnerBId, // partnerBId; after switching comodel to account.asset.group (only id 1 exists if >1), use partnerBId > grp.id
      },
    });
    return { db: confirmAsset(res.db, read(res.db, 'account.asset', res.id)), id: res.id };
  };

  // Ensure partnerBId does not exist in account.asset.group
  assert.equal(read(db, 'account.asset.group', env.partnerBId), undefined);
  const a1 = mkAsset(db, 'Asset Depreciate & Sync');
  const a2 = mkAsset(a1.db, 'Asset Pause & Dispose');
  const a3 = mkAsset(a2.db, 'Asset Modify');
  const a4 = mkAsset(a3.db, 'Asset Activate');
  const a5 = mkAsset(a4.db, 'Untouched For Sync');
  db = a5.db;

  // Admin changes definitions without touching children:
  // - kType: char -> integer
  // - kSel: removes 'old' option
  // - kTags: removes 'Legacy' tag
  // - kRel: switches comodel res.partner -> account.asset.group
  db = write(db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kType, string: 'Metric', type: 'integer' },
      { name: kSel, string: 'Grade', type: 'selection', selection: [['kept', 'Kept']] },
      { name: kTags, string: 'Zone', type: 'tags', tags: ['Active'] },
      { name: kRel, string: 'GroupRef', type: 'many2one', comodel: 'account.asset.group' },
    ],
  });

  // Untouched a1: incompatible values treated as empty in search, groupRecords, and export
  const untouched = read(db, 'account.asset', a1.id);
  assert.equal(matches(db, 'account.asset', untouched, ['not-an-integer']), false);
  assert.equal(matches(db, 'account.asset', untouched, ['old']), false);
  assert.equal(matches(db, 'account.asset', untouched, ['legacy']), false);
  assert.equal(matches(db, 'account.asset', untouched, ['supplier beta']), false);

  const propFields = propertyListFields(db, 'account.asset');
  const selGroups = groupRecords(db, 'account.asset', [untouched], `asset_properties.${kSel}:selection`, propFields);
  assert.equal(selGroups.find((g) => g.key === false)?.records.length, 1);
  const exp = exportTable(
    db,
    'account.asset',
    [untouched],
    ['name', `asset_properties.${kType}:integer`, `asset_properties.${kSel}:selection`, `asset_properties.${kTags}:tags`, `asset_properties.${kRel}:many2one:account.asset.group`, 'asset_properties'],
    false,
    {},
    propFields,
  );
  assert.deepEqual(exp.rows[1], ['Asset Depreciate & Sync', '', '', '', '', '']);

  // 1) Depreciation posting + sync diff must succeed
  const afterDepLocal = postDepreciation(db, read(db, 'account.asset', a1.id), '2026-12-31');
  const depSync = applyDiff(db, diffDb(db, afterDepLocal), { isAdmin: true });
  assert.equal(read(depSync, 'account.asset', a1.id).depreciation_ids[0].posted, true);
  assert.deepEqual(read(depSync, 'account.asset', a1.id).asset_properties, {});
  db = depSync;

  // 2) Pause and close (dispose) must succeed
  db = pauseAsset(db, read(db, 'account.asset', a2.id), '2026-06-01');
  assert.equal(read(db, 'account.asset', a2.id).state, 'paused');
  const lossAcc = accountId(db, '680000', 1);
  db = disposeAsset(db, read(db, 'account.asset', a2.id), { date: '2026-06-15', saleValue: 0, lossAccountId: lossAcc });
  assert.equal(read(db, 'account.asset', a2.id).state, 'close');

  // 3) Modify (gross increase + decrease via writeManyAtomic) must succeed
  db = modifyAsset(db, read(db, 'account.asset', a3.id), { date: '2027-01-10', value_change: 1500, accountId: env.acc1Id });
  assert.equal(read(db, 'account.asset', a3.id).state, 'open');
  const grossChild = search(db, 'account.asset').find((a) => a.parent_id === a3.id);
  assert.ok(grossChild, 'gross increase child created');
  assert.deepEqual(grossChild.asset_properties ?? {}, {});
  db = modifyAsset(db, read(db, 'account.asset', a3.id), { date: '2027-01-10', value_change: -4000, accountId: env.acc1Id });
  assert.equal(read(db, 'account.asset', a3.id).state, 'close');
  // The client cannot tell a deleted target from one it may not see, so only the server drops the stale link.
  assert.deepEqual(Object.keys(read(db, 'account.asset', a3.id).asset_properties ?? {}).filter((k) => k !== kRel), []);

  // 4) Activate depreciation (uses writeManyAtomic) must succeed
  db = activateDepreciation(db, read(db, 'account.asset', a4.id), { date: '2027-01-10', newAccountAssetId: env.acc2Id });
  assert.equal(read(db, 'account.asset', a4.id).state, 'close');

  // 5) Sync of an untouched child (e.g. client renaming a child with stale stored values) succeeds and drops incompatible values
  const staleClientRename = {
    ...db,
    records: {
      ...db.records,
      'account.asset': db.records['account.asset'].map((r) => (r.id === a5.id ? { ...r, name: 'Synced Rename' } : r)),
    },
  };
  const syncedUntouched = applyDiff(db, diffDb(db, staleClientRename), { isAdmin: true });
  const a5After = read(syncedUntouched, 'account.asset', a5.id);
  assert.equal(a5After.name, 'Synced Rename');
  assert.deepEqual(a5After.asset_properties, {});
});

// ---------------------------------------------------------------------------
// 12. Qodo Findings (5, 6): badShape rejects null/non-object defs & cleanPropertyDefinitions rejects inherited comodel
// ---------------------------------------------------------------------------
test('Qodo 5 & 6: checkBackup rejects null/non-object property definitions and cleanPropertyDefinitions rejects inherited comodel keys', () => {
  const db = seed();
  const acc = db.records['account.account'][0];
  const jrn = db.records['account.journal'][0];
  assert.throws(() => checkBackup({
    records: { 'account.account': [{ ...acc, asset_properties_definition: [null] }] },
    messages: [],
  }), /wrong structure/);
  assert.throws(() => checkBackup({
    records: { 'account.journal': [{ ...jrn, loan_properties_definition: ['bad'] }] },
    messages: [],
  }), /wrong structure/);

  // Downstream readers ignore stray null entries if present
  const dirtyDb = {
    ...db,
    records: { ...db.records, 'account.account': db.records['account.account'].map((a, i) => (i === 0 ? { ...a, asset_properties_definition: [null, { name: 'ok', string: 'Ok', type: 'char' }] } : a)) },
  };
  assert.ok(propertyListFields(dirtyDb, 'account.asset')['asset_properties.ok:char']);

  for (const inherited of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => cleanPropertyDefinitions([{ name: 'rel', string: 'Rel', type: 'many2one', comodel: inherited }]), /Invalid value/);
  }
});

// ---------------------------------------------------------------------------
// 13. Qodo Finding (7): cleared defaults are stored explicitly (null/false) and stay cleared on save
// ---------------------------------------------------------------------------
test('Qodo 7: clearing one or all defaulted properties stores null/false explicitly so defaults do not return on save', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { PropertiesField } = await import('./ui.jsx');
  const { newDefaults } = await import('./views/formDefaults.js');

  const env = assetEnv();
  const kA = newPropertyKey('Alpha');
  const kB = newPropertyKey('Beta');
  const kFlag = newPropertyKey('Flag');
  const db = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kA, string: 'Alpha', type: 'char', default: 'DEF-A' },
      { name: kB, string: 'Beta', type: 'char', default: 'DEF-B' },
      { name: kFlag, string: 'Flag', type: 'boolean', default: true },
    ],
  });

  const draft = newDefaults(db, 'account.asset', { defaults: { account_asset_id: env.acc1Id } }, new URLSearchParams());
  assert.deepEqual(draft.asset_properties, { [kA]: 'DEF-A', [kB]: 'DEF-B', [kFlag]: true });

  let latestProps = draft.asset_properties;
  const el = makeEl('div');
  el.ownerDocument = globalThis.document;
  const root = createRoot(el);
  const renderWith = (propsMap) => React.act(async () => {
    root.render(React.createElement(PropertiesField, {
      db,
      model: 'account.asset',
      fieldName: 'asset_properties',
      field: models['account.asset'].fields.asset_properties,
      value: propsMap,
      onChange: (next) => { latestProps = next; },
      id: 'f-asset_properties',
      record: { ...draft, asset_properties: propsMap },
    }));
  });

  await renderWith(latestProps);
  const inputA = find(el, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === `f-asset_properties-${kA}`);
  await React.act(async () => { reactProps(inputA).onChange({ target: { value: '' } }); });
  assert.equal(Object.hasOwn(latestProps, kA), true);
  assert.equal(latestProps[kA], null);
  assert.equal(latestProps[kB], 'DEF-B');

  // Re-render and clear the remaining properties as well
  await renderWith(latestProps);
  const inputB = find(el, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === `f-asset_properties-${kB}`);
  await React.act(async () => { reactProps(inputB).onChange({ target: { value: '' } }); });
  await renderWith(latestProps);
  const inputFlag = find(el, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === `f-asset_properties-${kFlag}`);
  await React.act(async () => { reactProps(inputFlag).onChange({ target: { checked: false } }); });

  assert.deepEqual(latestProps, { [kA]: null, [kB]: null, [kFlag]: false });

  // Saving the new asset keeps every cleared property empty instead of restoring defaults
  const saved = create(db, 'account.asset', {
    name: 'Cleared Defaults Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 2000,
    method_number: 2,
    method_period: '12',
    asset_properties: latestProps,
  });
  const storedAsset = read(saved.db, 'account.asset', saved.id);
  assert.deepEqual(storedAsset.asset_properties, { [kA]: null, [kB]: null, [kFlag]: false });

  // Unset keys still get defaults on create
  const partialSaved = create(db, 'account.asset', {
    name: 'Partial Clear Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 2000,
    method_number: 2,
    method_period: '12',
    asset_properties: { [kA]: null },
  });
  assert.deepEqual(read(partialSaved.db, 'account.asset', partialSaved.id).asset_properties, { [kA]: null, [kB]: 'DEF-B', [kFlag]: true });
});

// ---------------------------------------------------------------------------
// 14. Qodo Findings (8, 9): missing groupBy descriptor falls back ungrouped; favorites keep property groupBy keys
// ---------------------------------------------------------------------------
test('Qodo 8 & 9: vanished property groupBy falls back to ungrouped without crashing and cleanFavorites keeps valid property keys', async () => {
  const { makeEl } = setupTestDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { List } = await import('./views/List.jsx');
  const { ActionView } = await import('./views/ActionView.jsx');
  const { initStore, commit, getDb } = await import('./store.js');

  await initStore();
  const env = assetEnv(getDb());
  const kTier = newPropertyKey('Tier');
  const kPartner = newPropertyKey('Custodian');
  let db = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kTier, string: 'Tier', type: 'selection', selection: [['a', 'Tier A']] },
      { name: kPartner, string: 'Custodian', type: 'many2one', comodel: 'res.partner' },
    ],
  });
  const asset = create(db, 'account.asset', {
    name: 'Grouped Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 2000,
    method_number: 2,
    method_period: '12',
    asset_properties: { [kTier]: 'a', [kPartner]: env.partnerAId },
  });
  db = asset.db;

  const tierCol = propertyColumnKey('asset_properties', { name: kTier, type: 'selection' });
  const partnerCol = propertyColumnKey('asset_properties', { name: kPartner, type: 'many2one', comodel: 'res.partner' });
  const loanCol = propertyColumnKey('loan_properties', { name: 'prop_rate', type: 'float' });

  // (9) cleanFavorites and applyDiff preserve valid property groupBy keys
  const favInput = {
    'account.asset': [{ name: 'By Tier', search: { terms: [], filters: [], groupBy: [tierCol, partnerCol, 'bogus.key'], archived: false } }],
    'account.loan': [{ name: 'By Rate', search: { terms: [], filters: [], groupBy: [loanCol], archived: false } }],
  };
  const cleanedFavs = cleanFavorites(favInput, {});
  assert.deepEqual(cleanedFavs['account.asset'][0].search.groupBy, [tierCol, partnerCol]);
  assert.deepEqual(cleanedFavs['account.loan'][0].search.groupBy, [loanCol]);

  const favApplied = applyDiff(db, { upserts: {}, deletes: {}, settings: { favorites: favInput } }, { isAdmin: true });
  assert.deepEqual(favApplied.settings.favorites['account.asset'][0].search.groupBy, [tierCol, partnerCol]);

  // (8) Remove definition -> groupRecords and List/ActionView fall back to ungrouped without crashing
  const withoutDef = write(db, 'account.account', env.acc1Id, { asset_properties_definition: [] });
  const fallbackGroups = groupRecords(withoutDef, 'account.asset', [read(withoutDef, 'account.asset', asset.id)], tierCol);
  assert.equal(fallbackGroups.length, 1);
  assert.equal(fallbackGroups[0].records.length, 1);

  commit(db);
  const avEl = makeEl('div');
  avEl.ownerDocument = globalThis.document;
  const avRoot = createRoot(avEl);
  await React.act(async () => {
    avRoot.render(React.createElement(ActionView, {
      leaf: { model: 'account.asset', key: 'assets', label: 'Assets', groupBy: [tierCol] },
      base: '#/accounting/assets',
      params: new URLSearchParams('view=list'),
    }));
  });
  assert.ok(find(avEl, (n) => n.className?.includes('group-row') && n.textContent?.includes('Tier A')));

  // Now remove the definition while ActionView is mounted with groupBy = [tierCol] -> falls back ungrouped cleanly
  await React.act(async () => { commit(withoutDef); });
  assert.ok(find(avEl, (n) => n.textContent === 'Grouped Asset'));
  await React.act(async () => { avRoot.unmount(); });

  const el = makeEl('div');
  el.ownerDocument = globalThis.document;
  const root = createRoot(el);
  await React.act(async () => {
    root.render(React.createElement(List, {
      db: getDb(),
      model: 'account.asset',
      records: [read(getDb(), 'account.asset', asset.id)],
      open: () => {},
      selected: new Set(),
      setSelected: () => {},
      groupBy: [tierCol],
    }));
  });
  assert.ok(find(el, (n) => n.textContent === 'Grouped Asset'));
  await React.act(async () => { root.unmount(); });
});

// ---------------------------------------------------------------------------
// 15. Qodo Finding (10): same key with different types/comodels/labels becomes separate columns & per-parent display
// ---------------------------------------------------------------------------
test('Qodo 10: incompatible same-key definitions become separate columns and each record interprets its value using its own parent definition', async () => {
  const { exportTable } = await import('./views/ExportDialog.jsx');
  const { display } = await import('./ui.jsx');
  const env = assetEnv();
  const emp = create(env.db, 'hr.employee', { name: 'Employee Alice', company_id: 1 });
  let db = emp.db;

  const kShared = newPropertyKey('SharedKey');
  const kM2o = newPropertyKey('SharedRel');
  const kSel = newPropertyKey('SharedSel');

  db = write(db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kShared, string: 'Serial', type: 'char' },
      { name: kM2o, string: 'Partner Owner', type: 'many2one', comodel: 'res.partner' },
      { name: kSel, string: 'Status', type: 'selection', selection: [['x', 'Gold Tier']] },
    ],
  });
  db = write(db, 'account.account', env.acc2Id, {
    asset_properties_definition: [
      { name: kShared, string: 'Unit Count', type: 'integer' },
      { name: kM2o, string: 'Staff Owner', type: 'many2one', comodel: 'hr.employee' },
      { name: kSel, string: 'Status', type: 'selection', selection: [['x', 'Platinum Tier']] },
    ],
  });

  const misc = journalId(db, 'MISC', 1);
  const a1 = create(db, 'account.asset', {
    name: 'Acc1 Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    acquisition_date: '2026-01-10',
    original_value: 2000,
    method_number: 2,
    method_period: '12',
    asset_properties: { [kShared]: 'SER-99', [kM2o]: env.partnerAId, [kSel]: 'x' },
  });
  const a2 = create(a1.db, 'account.asset', {
    name: 'Acc2 Asset',
    company_id: 1,
    account_asset_id: env.acc2Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: misc,
    acquisition_date: '2026-01-10',
    original_value: 3000,
    method_number: 2,
    method_period: '12',
    asset_properties: { [kShared]: 42, [kM2o]: emp.id, [kSel]: 'x' },
  });
  db = a2.db;

  const fields = propertyListFields(db, 'account.asset');
  const cChar = `asset_properties.${kShared}:char`;
  const cInt = `asset_properties.${kShared}:integer`;
  const cPartner = `asset_properties.${kM2o}:many2one:res.partner`;
  const cEmp = `asset_properties.${kM2o}:many2one:hr.employee`;
  const cSel = `asset_properties.${kSel}:selection`;

  assert.equal(fields[cChar]?.label, 'Serial');
  assert.equal(fields[cInt]?.label, 'Unit Count');
  assert.equal(fields[cPartner]?.label, 'Partner Owner');
  assert.equal(fields[cEmp]?.label, 'Staff Owner');

  const r1 = read(db, 'account.asset', a1.id);
  const r2 = read(db, 'account.asset', a2.id);

  assert.equal(fields[cChar].compute(r1, db), 'SER-99');
  assert.equal(fields[cChar].compute(r2, db), null);
  assert.equal(fields[cInt].compute(r1, db), null);
  assert.equal(fields[cInt].compute(r2, db), 42);
  assert.equal(fields[cPartner].compute(r1, db), env.partnerAId);
  assert.equal(fields[cPartner].compute(r2, db), null);
  assert.equal(fields[cEmp].compute(r1, db), null);
  assert.equal(fields[cEmp].compute(r2, db), emp.id);

  // Selection display uses each record's own parent option label
  assert.equal(display(db, fields[cSel], 'x', r1), 'Gold Tier');
  assert.equal(display(db, fields[cSel], 'x', r2), 'Platinum Tier');

  // Grouping separates r1 and r2 properly
  const charGroups = groupRecords(db, 'account.asset', [r1, r2], cChar, fields);
  assert.deepEqual(charGroups.map((g) => g.label), ['SER-99', 'None']);
  const empGroups = groupRecords(db, 'account.asset', [r1, r2], cEmp, fields);
  assert.deepEqual(empGroups.map((g) => g.label), ['Employee Alice', 'None']);

  // Export uses separate columns and each record's own parent definition
  const table = exportTable(db, 'account.asset', [r1, r2], ['name', cChar, cInt, cPartner, cEmp, cSel], false, {}, fields);
  assert.deepEqual(table.rows[0], ['Asset Name', 'Serial', 'Unit Count', 'Partner Owner', 'Staff Owner', 'Status']);
  assert.deepEqual(table.rows[1], ['Acc1 Asset', 'SER-99', '', 'Supplier Alpha', '', 'Gold Tier']);
  assert.deepEqual(table.rows[2], ['Acc2 Asset', '', 42, '', 'Employee Alice', 'Platinum Tier']);
});

// ---------------------------------------------------------------------------
// 16. Qodo Findings (11, 12): definition conflict check & preserve drafts/dialog on rejection
// ---------------------------------------------------------------------------
test('Qodo 11 & 12: gear modal detects concurrent definition changes and keeps dialog + child drafts intact on commit rejection', async () => {
  const { makeEl } = setupTestDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { FormView } = await import('./views/FormView.jsx');
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origSetInterval = globalThis.setInterval;

  try {
    globalThis.setInterval = () => 0;
    const env = assetEnv();
    const kAlpha = newPropertyKey('Alpha');
    const kBeta = newPropertyKey('Beta');
    let serverSnapshot = write(env.db, 'account.account', env.acc1Id, {
      asset_properties_definition: [
        { name: kAlpha, string: 'Alpha', type: 'char' },
        { name: kBeta, string: 'Beta', type: 'integer' },
      ],
    });
    const assetRes = create(serverSnapshot, 'account.asset', {
      name: 'Conflict Test Asset',
      company_id: 1,
      account_asset_id: env.acc1Id,
      account_depreciation_id: env.accDepId,
      account_depreciation_expense_id: env.accDepExpId,
      journal_id: journalId(serverSnapshot, 'MISC', 1),
      acquisition_date: '2026-01-10',
      original_value: 5000,
      method_number: 4,
      method_period: '12',
      asset_properties: { [kAlpha]: 'Orig', [kBeta]: 7 },
    });
    serverSnapshot = assetRes.db;

    let rejectParentSave = true;
    globalThis.window = globalThis.window ?? { dispatchEvent: () => {} };
    globalThis.fetch = async (path, opts) => {
      if (path === '/api/session') {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ id: 1, login: 'admin', name: 'Admin', isAdmin: true }) };
      }
      if (path === '/api/db') {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json', etag: '"e1"' }), json: async () => structuredClone(serverSnapshot) };
      }
      if (path === '/api/diff') {
        if (rejectParentSave) {
          return { ok: false, status: 403, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ error: 'Server rejected parent save', db: structuredClone(serverSnapshot) }) };
        }
        const body = JSON.parse(opts.body);
        serverSnapshot = applyDiff(serverSnapshot, body, { isAdmin: true });
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => structuredClone(serverSnapshot) };
      }
      throw new Error(`Unexpected fetch ${path}`);
    };

    const { initStore, getDb, reloadDb } = await import('./store.js');
    await initStore();
    globalThis.location = { hash: `#/accounting/assets/${assetRes.id}` };
    const rootEl = makeEl('div');
    rootEl.ownerDocument = globalThis.document;
    const root = createRoot(rootEl);

    try {
      await React.act(async () => {
        root.render(React.createElement(FormView, {
          leaf: { model: 'account.asset', key: 'assets', label: 'Assets' },
          id: assetRes.id,
          base: '#/accounting/assets',
          params: new URLSearchParams(),
        }));
      });

      // User makes unsaved child property edits before opening the gear modal
      const alphaInput = find(rootEl, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === `f-asset_properties-${kAlpha}`);
      await React.act(async () => { reactProps(alphaInput).onChange({ target: { value: 'Unsaved Child Draft' } }); });

      // Open gear modal, remove Beta, add a 3rd property, and attempt Save while server rejects
      const gearBtn = find(rootEl, (n) => n.tagName === 'BUTTON' && n.className?.includes('properties-gear-btn'));
      await React.act(async () => { reactProps(gearBtn).onClick(); });

      const modal = find(rootEl, (n) => n.className?.includes('properties-modal'));
      const removeBetaBtn = findAll(modal, (n) => n.tagName === 'BUTTON' && n.className?.includes('properties-def-remove'))[1];
      await React.act(async () => { reactProps(removeBetaBtn).onClick(); });
      const addBtn = find(modal, (n) => n.tagName === 'BUTTON' && n.textContent?.includes('Add a property'));
      await React.act(async () => { reactProps(addBtn).onClick(); });

      const saveModalBtn = findAll(modal, (n) => n.tagName === 'BUTTON').find((b) => b.textContent === 'Save');
      await React.act(async () => { await reactProps(saveModalBtn).onClick(); });

      // (12) Modal MUST stay open with error, its 2-row draft preserved, and child inputs (both Alpha draft & Beta!) preserved
      const stillOpenModal = find(rootEl, (n) => n.className?.includes('properties-modal'));
      assert.ok(stillOpenModal, 'Modal must stay open when parent commit is rejected');
      assert.match(find(stillOpenModal, (n) => n.getAttribute?.('role') === 'alert')?.textContent ?? '', /Server rejected parent save/);
      assert.equal(findAll(stillOpenModal, (n) => n.className?.includes('properties-def-row')).length, 2);
      const alphaAfterReject = find(rootEl, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === `f-asset_properties-${kAlpha}`);
      assert.equal(reactProps(alphaAfterReject)?.value, 'Unsaved Child Draft');
      assert.ok(find(rootEl, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === `f-asset_properties-${kBeta}`), 'Beta child input must not be discarded when parent save fails');

      // (11) Simulate another user modifying the parent definition on the server and a poll refreshing getDb() while modal is open
      rejectParentSave = false;
      const kConcurrent = newPropertyKey('Concurrent');
      serverSnapshot = write(serverSnapshot, 'account.account', env.acc1Id, {
        asset_properties_definition: [
          { name: kAlpha, string: 'Alpha', type: 'char' },
          { name: kBeta, string: 'Beta', type: 'integer' },
          { name: kConcurrent, string: 'Concurrent Prop', type: 'char' },
        ],
      });
      await React.act(async () => { await reloadDb(); });

      // Saving the stale draft from the still-open modal MUST show a conflict error and NOT overwrite kConcurrent
      const saveAfterPoll = findAll(find(rootEl, (n) => n.className?.includes('properties-modal')), (n) => n.tagName === 'BUTTON').find((b) => b.textContent === 'Save');
      await React.act(async () => { await reactProps(saveAfterPoll).onClick(); });
      const conflictModal = find(rootEl, (n) => n.className?.includes('properties-modal'));
      assert.ok(conflictModal, 'Modal must stay open on definition conflict');
      assert.match(find(conflictModal, (n) => n.getAttribute?.('role') === 'alert')?.textContent ?? '', /modified by another user/i);
      assert.equal(read(getDb(), 'account.account', env.acc1Id).asset_properties_definition.length, 3);
    } finally {
      await React.act(async () => { root.unmount(); });
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.window = origWindow;
    globalThis.setInterval = origSetInterval;
    setActor(null);
    const { initStore } = await import('./store.js');
    await initStore();
  }
});

// ---------------------------------------------------------------------------
// 17. Qodo Finding (13): default-value picker on account filters by accountCompanyIds
// ---------------------------------------------------------------------------
test('Qodo 13: account default-value picker filters candidates by accountCompanyIds matching propertiesGuard', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { PropertiesDefinitionEditor } = await import('./ui.jsx');

  const env = assetEnv();
  const co2 = createCompany(env.db, { name: 'Co2 Branch', currency_id: env.db.records['res.company'][0].currency_id });
  const sharedP = create(co2.db, 'res.partner', { name: 'Shared Pick Partner' });
  const co1P = create(sharedP.db, 'res.partner', { name: 'Co1 Only Partner', company_id: 1 });
  const co2P = create(co1P.db, 'res.partner', { name: 'Co2 Only Partner', company_id: co2.id });
  const co2Acc = create(co2P.db, 'account.account', {
    code: '151800',
    name: 'Co2 Only Account',
    account_type: 'asset_fixed',
    company_ids: [co2.id],
  });
  const multiAcc = create(co2Acc.db, 'account.account', {
    code: '151801',
    name: 'Multi Co Account',
    account_type: 'asset_fixed',
    company_ids: [1, co2.id],
  });
  // User is currently in Company 1 with both companies allowed
  const db = setCompanies(multiAcc.db, { current: 1, allowed: [1, co2.id] });
  const kPartner = newPropertyKey('Custodian');
  const defList = [{ name: kPartner, string: 'Custodian', type: 'many2one', comodel: 'res.partner', default: null }];

  const optionIdsFor = async (accRec) => {
    const el = makeEl('div');
    el.ownerDocument = globalThis.document;
    const root = createRoot(el);
    await React.act(async () => {
      root.render(React.createElement(PropertiesDefinitionEditor, {
        db,
        model: 'account.account',
        value: defList,
        onChange: () => {},
        record: accRec,
      }));
    });
    const defaultSelect = find(el, (n) => n.tagName === 'SELECT' && n.getAttribute?.('aria-label') === `Default Value: Custodian`);
    assert.ok(defaultSelect);
    return findAll(defaultSelect, (n) => n.tagName === 'OPTION').map((o) => Number(reactProps(o)?.value ?? o.getAttribute?.('value') ?? o.value)).filter((n) => Number.isInteger(n) && n > 0);
  };

  // On Co2-only account (even when current_company_id is 1): offers Co2 & Shared partners, excludes Co1-only partner
  const co2Options = await optionIdsFor(read(db, 'account.account', co2Acc.id));
  assert.equal(co2Options.includes(co2P.id), true);
  assert.equal(co2Options.includes(sharedP.id), true);
  assert.equal(co2Options.includes(co1P.id), false);

  // On Multi-company [1, 2] account: offers Shared partner only, excludes both Co1-only and Co2-only partners
  const multiOptions = await optionIdsFor(read(db, 'account.account', multiAcc.id));
  assert.equal(multiOptions.includes(sharedP.id), true);
  assert.equal(multiOptions.includes(co1P.id), false);
  assert.equal(multiOptions.includes(co2P.id), false);
});

// ---------------------------------------------------------------------------
// 18. Loan compute & two-user offline sync & Arabic i18n check
// ---------------------------------------------------------------------------
test('loan compute, two-user offline sync, and Arabic i18n work cleanly with properties', async () => {
  let db = seed();
  const bnk1 = search(db, 'account.journal').find((j) => j.code === 'BNK1');
  const kLoanCode = newPropertyKey('Facility');
  db = write(db, 'account.journal', bnk1.id, {
    loan_properties_definition: [{ name: kLoanCode, string: 'Facility Ref', type: 'char', default: 'LN-DEF' }],
  });
  const loanRes = create(db, 'account.loan', {
    journal_id: bnk1.id,
    bank_account_id: accountId(db, '101401'),
    principal_account_id: accountId(db, '260000'),
    interest_account_id: accountId(db, '690400'),
    name: 'Compute Loan',
    lender_id: 2,
    amount: 12000,
    start_date: '2026-01-10',
    duration: 4,
    interest_rate: 6,
    method: 'annuity',
  });
  db = loanRes.db;
  db = computeLoan(db, read(db, 'account.loan', loanRes.id));
  const loan = read(db, 'account.loan', loanRes.id);
  assert.deepEqual(loan.loan_properties, { [kLoanCode]: 'LN-DEF' });
  assert.equal(loan.line_ids.length, 4);

  // Two users offline: User A updates journal definition, User B creates loan offline -> sync succeeds
  const userABase = structuredClone(db);
  const userBBase = structuredClone(db);
  const kTag = newPropertyKey('Segment');
  const userADb = write(userABase, 'account.journal', bnk1.id, {
    loan_properties_definition: [
      { name: kLoanCode, string: 'Facility Ref', type: 'char', default: 'LN-DEF' },
      { name: kTag, string: 'Segment', type: 'char' },
    ],
  });
  const userBLoan = create(userBBase, 'account.loan', {
    journal_id: bnk1.id,
    bank_account_id: accountId(userBBase, '101401'),
    principal_account_id: accountId(userBBase, '260000'),
    interest_account_id: accountId(userBBase, '690400'),
    name: 'User B Offline Loan',
    lender_id: 2,
    amount: 4000,
    start_date: '2026-02-01',
    duration: 4,
    interest_rate: 5,
    method: 'linear',
    loan_properties: { [kLoanCode]: 'LN-B' },
  });

  const acctOpts = { isAdmin: false, allowed: writableModelsForApps(['accounting']), readable: modelsForApps(['accounting']), apps: ['accounting'] };
  const afterA = applyDiff(db, assignIds(db, diffDb(userABase, userADb)).diff, acctOpts);
  const afterB = applyDiff(afterA, assignIds(afterA, diffDb(userBBase, userBLoan.db)).diff, acctOpts);
  const syncedLoan = search(afterB, 'account.loan').find((l) => l.name === 'User B Offline Loan');
  assert.equal(syncedLoan.loan_properties[kLoanCode], 'LN-B');
  assert.equal(read(afterB, 'account.journal', bnk1.id).loan_properties_definition.length, 2);

  // Arabic translations exist for property strings
  const i18nSrc = fs.readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  assert.ok(i18nSrc.includes("'Asset Properties'"));
  assert.ok(i18nSrc.includes("'Loan Properties'"));
  assert.ok(i18nSrc.includes("'Properties definition was modified by another user; reopen the editor to see the latest changes.'"));
});

// ---------------------------------------------------------------------------
// 11. Review: queued saves resolve definitions added by earlier pending saves
// ---------------------------------------------------------------------------
test('queued commit remaps a property link through a definition added by an earlier pending save', async () => {
  const env = assetEnv();
  const kOwner = newPropertyKey('Owner');
  const baseDb = env.db;
  const serverAfterRival = create(baseDb, 'res.partner', { name: 'Rival Partner', company_id: 1 }).db;
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origSetInterval = globalThis.setInterval;
  try {
    globalThis.setInterval = () => 0;
    globalThis.window = globalThis.window ?? { dispatchEvent: () => {} };
    let serverSnapshot = structuredClone(serverAfterRival);
    let release;
    let reqCount = 0;
    const json = (body) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body });
    globalThis.fetch = async (path, opts) => {
      if (path === '/api/session') return json({ id: 1, login: 'admin', name: 'Admin', isAdmin: true });
      if (path === '/api/db') return json(structuredClone(baseDb));
      if (path === '/api/diff') {
        reqCount += 1;
        const body = JSON.parse(opts.body);
        if (reqCount === 1) await new Promise((r) => { release = r; });
        const { diff, remapped } = assignIds(serverSnapshot, body);
        serverSnapshot = applyDiff(serverSnapshot, diff, { isAdmin: true });
        return json({ ...structuredClone(serverSnapshot), remapped });
      }
      throw new Error(`Unexpected fetch ${path}`);
    };
    const { initStore, commit, getDb } = await import('./store.js');
    await initStore();
    const partner = create(getDb(), 'res.partner', { name: 'Pending Custodian', company_id: 1 });
    const p1 = commit(partner.db);
    const withDef = write(getDb(), 'account.account', env.acc1Id, {
      asset_properties_definition: [{ name: kOwner, string: 'Owner Contact', type: 'many2one', comodel: 'res.partner' }],
    });
    const p2 = commit(withDef);
    const asset = create(getDb(), 'account.asset', {
      name: 'Definition Queued Asset',
      company_id: 1,
      account_asset_id: env.acc1Id,
      account_depreciation_id: env.accDepId,
      account_depreciation_expense_id: env.accDepExpId,
      journal_id: journalId(getDb(), 'MISC', 1),
      acquisition_date: '2026-01-10',
      original_value: 2000,
      method_number: 2,
      method_period: '12',
      asset_properties: { [kOwner]: partner.id },
    });
    const p3 = commit(asset.db);
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.deepEqual([r1.ok, r2.ok, r3.ok], [true, true, true]);
    const moved = r1.remapped['res.partner'][partner.id];
    assert.ok(moved && moved !== partner.id);
    const saved = search(serverSnapshot, 'account.asset').find((a) => a.name === 'Definition Queued Asset');
    assert.equal(saved.asset_properties[kOwner], moved);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.window = origWindow;
    globalThis.setInterval = origSetInterval;
    setActor(null);
    const { initStore } = await import('./store.js');
    await initStore();
  }
});

// ---------------------------------------------------------------------------
// 12. Review: routine edits keep property links the caller cannot see
// ---------------------------------------------------------------------------
test('accounting-only rename keeps a property link to a non-followup sms campaign, also when a forged diff omits it', async () => {
  const { redactForApps } = await import('./models/index.js');
  const env = assetEnv();
  const kCampaign = newPropertyKey('Campaign');
  const kNote = newPropertyKey('Note');
  let db = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [
      { name: kCampaign, string: 'Campaign', type: 'many2one', comodel: 'sms.campaign' },
      { name: kNote, string: 'Note', type: 'char' },
    ],
  });
  const campaign = create(db, 'sms.campaign', { name: 'Promo', mailing_model: 'res.partner', body: 'Hello', company_id: 1 });
  const otherCampaign = create(campaign.db, 'sms.campaign', { name: 'Promo 2', mailing_model: 'res.partner', body: 'Hi', company_id: 1 });
  const asset = create(otherCampaign.db, 'account.asset', {
    name: 'Linked Asset',
    company_id: 1,
    account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId,
    account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(otherCampaign.db, 'MISC', 1),
    acquisition_date: '2026-01-10',
    original_value: 3000,
    method_number: 3,
    method_period: '12',
    asset_properties: { [kCampaign]: campaign.id, [kNote]: 'keep me' },
  });
  const serverDb = asset.db;
  const opts = { isAdmin: false, companies: new Set([1]), allowed: writableModelsForApps(['accounting']), readable: modelsForApps(['accounting']), apps: ['accounting'] };
  const clientDb = redactForApps(serverDb, ['accounting']);
  assert.equal(search(clientDb, 'sms.campaign').some((c) => c.id === campaign.id), false);

  // Honest client: the rename leaves the hidden link in place.
  const local = write(clientDb, 'account.asset', asset.id, { name: 'Renamed Asset' });
  const diff = diffDb(clientDb, local);
  const saved = applyDiff(serverDb, diff, opts);
  const after = search(saved, 'account.asset').find((a) => a.id === asset.id);
  assert.equal(after.name, 'Renamed Asset');
  assert.equal(after.asset_properties[kCampaign], campaign.id);

  // Editing another property as accounting-only user also keeps the hidden link.
  const editedNote = write(clientDb, 'account.asset', asset.id, {
    asset_properties: { [kCampaign]: campaign.id, [kNote]: 'updated' },
  });
  const savedNote = applyDiff(serverDb, diffDb(clientDb, editedNote), opts);
  const afterNote = search(savedNote, 'account.asset').find((a) => a.id === asset.id);
  assert.equal(afterNote.asset_properties[kCampaign], campaign.id);
  assert.equal(afterNote.asset_properties[kNote], 'updated');

  // Older client that already dropped the key: the server keeps the stored value.
  const forged = structuredClone(diff);
  forged.bases['account.asset'][asset.id].asset_properties = { [kCampaign]: campaign.id, [kNote]: 'keep me' };
  forged.upserts['account.asset'][0].asset_properties = {};
  const savedForged = applyDiff(serverDb, forged, opts);
  assert.equal(search(savedForged, 'account.asset').find((a) => a.id === asset.id).asset_properties[kCampaign], campaign.id);

  // Forged diff setting asset_properties: null without explicitly clearing the hidden key also keeps the hidden link.
  const forgedNull = structuredClone(diff);
  forgedNull.bases['account.asset'][asset.id].asset_properties = { [kCampaign]: campaign.id, [kNote]: 'keep me' };
  forgedNull.upserts['account.asset'][0].asset_properties = null;
  const savedNull = applyDiff(serverDb, forgedNull, opts);
  assert.equal(search(savedNull, 'account.asset').find((a) => a.id === asset.id).asset_properties[kCampaign], campaign.id);

  // Changing the hidden key to another unreadable campaign is refused.
  const swapped = structuredClone(diff);
  swapped.bases['account.asset'][asset.id].asset_properties = { [kCampaign]: campaign.id, [kNote]: 'keep me' };
  swapped.upserts['account.asset'][0].asset_properties = { [kCampaign]: otherCampaign.id, [kNote]: 'keep me' };
  assert.throws(() => applyDiff(serverDb, swapped, opts), /does not exist/);

  // An explicit clear still removes it.
  const cleared = structuredClone(diff);
  cleared.bases['account.asset'][asset.id].asset_properties = { [kCampaign]: campaign.id, [kNote]: 'keep me' };
  cleared.upserts['account.asset'][0].asset_properties = { [kCampaign]: null, [kNote]: 'keep me' };
  const savedCleared = applyDiff(serverDb, cleared, opts);
  assert.equal(search(savedCleared, 'account.asset').find((a) => a.id === asset.id).asset_properties[kCampaign] ?? null, null);

  // A caller who CAN read the target (admin) can remove it by omitting the key.
  const adminRemoved = applyDiff(serverDb, forged, { isAdmin: true });
  assert.equal(search(adminRemoved, 'account.asset').find((a) => a.id === asset.id).asset_properties[kCampaign] ?? null, null);
});

test('sync validates retained loan links when the company changes', () => {
  const base = seed();
  const co2 = createCompany(base, { name: 'Branch', currency_id: base.records['res.company'][0].currency_id });
  const target = create(co2.db, 'res.partner', { name: 'Company One Target', company_id: 1 });
  const link = newPropertyKey('Link');
  const note = newPropertyKey('Note');
  const journal = create(target.db, 'account.journal', {
    name: 'Shared Loan Journal', code: 'SLJ', type: 'bank', company_id: null,
    loan_properties_definition: [
      { name: link, string: 'Link', type: 'many2one', comodel: 'res.partner' },
      { name: note, string: 'Note', type: 'char' },
    ],
  });
  const loan = create(journal.db, 'account.loan', {
    journal_id: journal.id, company_id: 1, bank_account_id: accountId(journal.db, '101401'),
    principal_account_id: accountId(journal.db, '260000'), interest_account_id: accountId(journal.db, '690400'),
    name: 'Draft Loan', lender_id: 2, amount: 4000, start_date: '2026-02-01', duration: 4,
    interest_rate: 5, method: 'linear', loan_properties: { [link]: target.id, [note]: 'before' },
  });
  const offline = { ...loan.db, records: { ...loan.db.records, 'account.loan': loan.db.records['account.loan'].map((r) => r.id === loan.id
    ? { ...r, company_id: co2.id, loan_properties: { ...r.loan_properties, [note]: 'after' } } : r) } };
  assert.throws(() => applyDiff(loan.db, diffDb(loan.db, offline), { isAdmin: true }), /belongs to another company/);
  const companyOnly = { ...loan.db, records: { ...loan.db.records, 'account.loan': loan.db.records['account.loan'].map((r) => r.id === loan.id
    ? { ...r, company_id: co2.id } : r) } };
  assert.throws(() => applyDiff(loan.db, diffDb(loan.db, companyOnly), { isAdmin: true }), /belongs to another company/);
});

test('sync rejects a deleted new-model selection with the same numeric ID after a parent switch', () => {
  const env = assetEnv();
  const key = newPropertyKey('Related');
  const note = newPropertyKey('Note');
  let db = write(env.db, 'account.account', env.acc1Id, {
    asset_properties_definition: [{ name: key, string: 'Related', type: 'many2one', comodel: 'res.partner' }, { name: note, string: 'Note', type: 'char' }],
  });
  db = write(db, 'account.account', env.acc2Id, {
    asset_properties_definition: [{ name: key, string: 'Related', type: 'many2one', comodel: 'sms.campaign' }, { name: note, string: 'Note', type: 'char' }],
  });
  const campaign = create(db, 'sms.campaign', { name: 'Campaign', mailing_model: 'res.partner', body: 'Hi', company_id: 1 });
  const partner = create(campaign.db, 'res.partner', { name: 'Partner', company_id: 1 });
  // Different models can legitimately contain the same numeric ID.
  const oldId = campaign.id;
  assert.ok(search(partner.db, 'res.partner').some((r) => r.id === oldId));
  const asset = create(partner.db, 'account.asset', {
    name: 'Asset', company_id: 1, account_asset_id: env.acc1Id,
    account_depreciation_id: env.accDepId, account_depreciation_expense_id: env.accDepExpId,
    journal_id: journalId(partner.db, 'MISC', 1), acquisition_date: '2026-01-10', original_value: 3000,
    method_number: 3, method_period: '12', asset_properties: { [key]: oldId, [note]: 'before' },
  });
  const offline = { ...asset.db, records: { ...asset.db.records, 'account.asset': asset.db.records['account.asset'].map((r) => r.id === asset.id
    ? { ...r, account_asset_id: env.acc2Id, asset_properties: { ...r.asset_properties, [note]: 'after' } } : r) } };
  const diff = diffDb(asset.db, offline);
  const server = unlink(asset.db, 'sms.campaign', [campaign.id]);
  assert.throws(() => applyDiff(server, diff, { isAdmin: true }), /does not exist/);
  const parentOnly = { ...asset.db, records: { ...asset.db.records, 'account.asset': asset.db.records['account.asset'].map((r) => r.id === asset.id
    ? { ...r, account_asset_id: env.acc2Id } : r) } };
  assert.throws(() => applyDiff(server, diffDb(asset.db, parentOnly), { isAdmin: true }), /does not exist/);

  const definitionAndChild = { ...asset.db, records: { ...asset.db.records,
    'account.account': asset.db.records['account.account'].map((r) => r.id === env.acc1Id
      ? { ...r, asset_properties_definition: [{ name: key, string: 'Related', type: 'many2one', comodel: 'sms.campaign' }, { name: note, string: 'Note', type: 'char' }] } : r),
    'account.asset': asset.db.records['account.asset'].map((r) => r.id === asset.id ? { ...r, name: 'Edited Asset' } : r),
  } };
  assert.throws(() => applyDiff(server, diffDb(asset.db, definitionAndChild), { isAdmin: true }), /does not exist/);
});
