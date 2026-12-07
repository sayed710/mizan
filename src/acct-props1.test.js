import './models/index.js';
import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { applyFilters, create, groupRecords, matches, read, search, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { models, canEditPropertyDefinitions, writableModelsForApps } from './models/index.js';
import { accountId, isBalanced, journalId } from './models/ledger.js';
import { assetDraftValues, postMove } from './models/accounting.js';
import {
  activateDepreciation,
  confirmAsset,
  createLedgerVariant,
  disposeAsset,
  modifyAsset,
  postDepreciation,
} from './models/assets.js';
import { confirmLoan, postDueLines } from './models/loans.js';
import { setCompanies } from './models/company.js';
import { duplicateValues } from './duplicate.js';
import { cleanRecord } from './validate.js';
import { applyDiff, assignIds, diffDb } from './sync.js';
import { checkBackup } from './backup.js';
import { toCsv, fromCsv } from './csv.js';
import { buildXlsx, readXlsx } from './xlsx.js';
import {
  newPropertyKey,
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
  assert.equal(Boolean(propertyListFields(db, 'account.asset')[`asset_properties.${kOldOnly}`]), false);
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
  const propListFields = propertyListFields(db, 'account.asset');
  const optCols = propertyOptionalColumns(db, 'account.asset');
  assert.ok(optCols.includes(`asset_properties.${kSerial}`));
  assert.equal(propListFields[`asset_properties.${kSerial}`]?.label, 'Serial');
  const visCols = visibleListColumns(
    models['account.asset'],
    db,
    { [`asset_properties.${kSerial}`]: true, [`asset_properties.${kTier}`]: true },
    {
      list: ['name'],
      optionalList: [...(models['account.asset'].listOptional ?? []), ...optCols],
      listFields: propListFields,
    },
  );
  assert.deepEqual(visCols.cols, ['name', `asset_properties.${kSerial}`, `asset_properties.${kTier}`]);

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

  const grouped = groupRecords(db, 'account.asset', [read(db, 'account.asset', a1.id), read(db, 'account.asset', a2.id)], `asset_properties.${kTier}`, propListFields);
  assert.deepEqual(grouped.map((g) => g.label), ['Gold', 'Silver']);

  // Export CSV and XLSX including chosen property columns
  const expFields = exportFields('account.asset', propListFields, false, db);
  assert.ok(expFields.some((e) => e.path === `asset_properties.${kSerial}`));
  const table = exportTable(
    db,
    'account.asset',
    [read(db, 'account.asset', a1.id), read(db, 'account.asset', a2.id)],
    ['name', `asset_properties.${kSerial}`, `asset_properties.${kTier}`, `asset_properties.${kTags}`],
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
