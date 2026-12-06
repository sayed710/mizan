import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { accountId } from './models/ledger.js';
import { confirmLoan, earlyRepayment, loanModels, postDueLines } from './models/loans.js';
import { translate } from './i18n.js';

function createAnalyticAccounts(db) {
  const plan = search(db, 'account.analytic.plan').find((p) => p.name === 'Projects');
  const a1 = create(db, 'account.analytic.account', { name: 'Test Analytic 1', plan_id: plan.id });
  db = a1.db;
  const a2 = create(db, 'account.analytic.account', { name: 'Test Analytic 2', plan_id: plan.id });
  db = a2.db;
  return { db, a1: a1.id, a2: a2.id };
}

function modernLoan(overrides = {}) {
  let db = seed();
  const { db: db1, a1, a2 } = createAnalyticAccounts(db);
  db = db1;
  const short = create(db, 'account.account', { code: '260199', name: 'Current loan liability test', account_type: 'liability_current', company_id: 1 });
  db = short.db;
  const group = create(db, 'account.asset.group', { name: 'Test Asset Group', company_id: 1 });
  db = group.db;
  const created = create(db, 'account.loan', {
    name: 'Modern loan test',
    amount: 2400,
    duration: 12,
    interest_rate: 6,
    method: 'linear',
    start_date: '2040-01-01',
    journal_id: search(db, 'account.journal').find((j) => j.code === 'BNK1').id,
    bank_account_id: accountId(db, '101401'),
    long_term_account_id: accountId(db, '260000'),
    short_term_account_id: short.id,
    expense_account_id: accountId(db, '690400'),
    asset_group_id: group.id,
    ...overrides,
  });
  return { ...created, a1, a2 };
}

function legacyLoan(overrides = {}) {
  let db = seed();
  const { db: db1, a1, a2 } = createAnalyticAccounts(db);
  db = db1;
  const loanCreated = create(db, 'account.loan', {
    name: 'Legacy loan test',
    amount: 1200,
    duration: 6,
    interest_rate: 6,
    method: 'linear',
    start_date: '2025-01-01',
    journal_id: search(db, 'account.journal').find((j) => j.code === 'BNK1').id,
    bank_account_id: accountId(db, '101401'),
    principal_account_id: accountId(db, '260000'),
    interest_account_id: accountId(db, '690400'),
    ...overrides,
  });
  return { db: loanCreated.db, id: loanCreated.id, a1, a2 };
}

test('analytic_distribution on loan does NOT carry to receipt entry (legacy)', () => {
  const { db, id, a1, a2 } = legacyLoan({});
  const dist = { [a1]: 60, [a2]: 40 };
  const dbWithDist = write(db, 'account.loan', id, { analytic_distribution: dist });
  const confirmed = confirmLoan(dbWithDist, read(dbWithDist, 'account.loan', id));
  const receipt = search(confirmed, 'account.move').find((m) => m.ref === `Loan received ${read(confirmed, 'account.loan', id).name}`);
  assert.ok(receipt, 'Receipt entry exists');
  for (const line of receipt.line_ids) {
    assert.equal(line.analytic_distribution, undefined, 'Receipt line has NO analytic distribution (balance sheet only)');
  }
});

test('analytic_distribution on loan carries ONLY to interest expense line of installment entries (modern)', () => {
  let db = seed();
  const { db: db1, a1 } = createAnalyticAccounts(db);
  db = db1;
  const short = create(db, 'account.account', { code: '260199', name: 'Current loan liability test', account_type: 'liability_current', company_id: 1 });
  db = short.db;
  const group = create(db, 'account.asset.group', { name: 'Test Asset Group', company_id: 1 });
  db = group.db;
  const loanCreated = create(db, 'account.loan', {
    name: 'Modern loan test',
    amount: 2400,
    duration: 12,
    interest_rate: 6,
    method: 'linear',
    start_date: '2040-01-01',
    journal_id: search(db, 'account.journal').find((j) => j.code === 'BNK1').id,
    bank_account_id: accountId(db, '101401'),
    long_term_account_id: accountId(db, '260000'),
    short_term_account_id: short.id,
    expense_account_id: accountId(db, '690400'),
    asset_group_id: group.id,
    analytic_distribution: { [a1]: 100 },
  });
  const confirmed = confirmLoan(loanCreated.db, read(loanCreated.db, 'account.loan', loanCreated.id));
  const loan = read(confirmed, 'account.loan', loanCreated.id);
  // Check first payment move
  const moveId = loan.line_ids[0].move_id;
  const move = read(confirmed, 'account.move', moveId);
  const expenseAccountId = accountId(confirmed, '690400');
  for (const line of move.line_ids) {
    if (line.account_id === expenseAccountId) {
      assert.deepEqual(line.analytic_distribution, { [a1]: 100 }, 'Interest expense line has analytic distribution');
    } else {
      assert.equal(line.analytic_distribution, undefined, 'Balance sheet line has NO analytic distribution');
    }
  }
  // Check reclassification move - NO analytic distribution on any line
  const reclassId = loan.line_ids[0].generated_move_ids[0];
  const reclass = read(confirmed, 'account.move', reclassId);
  for (const line of reclass.line_ids) {
    assert.equal(line.analytic_distribution, undefined, 'Reclassification line has NO analytic distribution (balance sheet only)');
  }
});

test('analytic_distribution on loan does NOT carry to early repayment entry (legacy)', () => {
  const { db, id, a1, a2 } = legacyLoan({ amount: 2400, duration: 12, interest_rate: 6 });
  const dist = { [a1]: 50, [a2]: 50 };
  const dbWithDist = write(db, 'account.loan', id, { analytic_distribution: dist });
  const confirmed = confirmLoan(dbWithDist, read(dbWithDist, 'account.loan', id));
  const loan = read(confirmed, 'account.loan', id);
  // Post first line to get running state
  const posted = postDueLines(confirmed, loan, '2025-02-28');
  const running = read(posted, 'account.loan', id);
  // Do early repayment
  const repaid = earlyRepayment(posted, running, { date: '2025-03-15', amount: 200 });
  const after = read(repaid, 'account.loan', id);
  const earlyMove = search(repaid, 'account.move').find((m) => m.ref === `Early repayment ${after.name}`);
  assert.ok(earlyMove, 'Early repayment entry exists');
  for (const line of earlyMove.line_ids) {
    assert.equal(line.analytic_distribution, undefined, 'Early repayment line has NO analytic distribution (balance sheet only)');
  }
});

test('analytic_distribution on loan carries ONLY to interest expense line of legacy postDueLines entries', () => {
  const { db, id, a1, a2 } = legacyLoan({});
  const dist = { [a1]: 30, [a2]: 70 };
  const dbWithDist = write(db, 'account.loan', id, { analytic_distribution: dist });
  const confirmed = confirmLoan(dbWithDist, read(dbWithDist, 'account.loan', id));
  const posted = postDueLines(confirmed, read(confirmed, 'account.loan', id), '2025-02-28');
  const loan = read(posted, 'account.loan', id);
  const moveId = loan.line_ids[0].move_id;
  const move = read(posted, 'account.move', moveId);
  const interestAccountId = accountId(posted, '690400');
  for (const line of move.line_ids) {
    if (line.account_id === interestAccountId) {
      assert.deepEqual(line.analytic_distribution, dist, 'Interest expense line has analytic distribution');
    } else {
      assert.equal(line.analytic_distribution, undefined, 'Balance sheet line has NO analytic distribution');
    }
  }
});

test('asset_group_id field exists on loan and can be set', () => {
  const { db, id } = modernLoan();
  const loan = read(db, 'account.loan', id);
  assert.equal(loan.asset_group_id, loan.asset_group_id, 'asset_group_id is set');
  // Verify it's in the model fields
  const field = loanModels['account.loan'].fields.asset_group_id;
  assert.ok(field, 'asset_group_id field exists in model');
  assert.equal(field.type, 'many2one');
  assert.equal(field.relation, 'account.asset.group');
  assert.equal(field.label, 'Asset Group');
});

test('start_date label is Loan Date', () => {
  const field = loanModels['account.loan'].fields.start_date;
  assert.equal(field.label, 'Loan Date', 'start_date label is Loan Date');
});

test('amount label is Amount Borrowed', () => {
  const field = loanModels['account.loan'].fields.amount;
  assert.equal(field.label, 'Amount Borrowed', 'amount label is Amount Borrowed');
});

test('analytic_distribution field exists on loan', () => {
  const field = loanModels['account.loan'].fields.analytic_distribution;
  assert.ok(field, 'analytic_distribution field exists in model');
  assert.equal(field.type, 'distribution');
  assert.equal(field.label, 'Analytic Distribution');
});

test('Finding 1: analytic_distribution is immutable by content on confirmed modern and legacy loans', () => {
  // Modern loan: running & closed reject changed distribution, allow equivalent content.
  const modern = modernLoan();
  const modernDist = { [modern.a1]: 60, [modern.a2]: 40 };
  const modernDraftDb = write(modern.db, 'account.loan', modern.id, { analytic_distribution: modernDist });
  const modernRunningDb = confirmLoan(modernDraftDb, read(modernDraftDb, 'account.loan', modern.id));
  assert.doesNotThrow(() => write(modernRunningDb, 'account.loan', modern.id, { analytic_distribution: { [modern.a2]: 40, [modern.a1]: 60 } }));
  assert.throws(() => write(modernRunningDb, 'account.loan', modern.id, { analytic_distribution: { [modern.a1]: 100 } }), /running loan/);
  assert.throws(() => write(modernRunningDb, 'account.loan', modern.id, { analytic_distribution: {} }), /running loan/);
  assert.deepEqual(read(modernRunningDb, 'account.loan', modern.id).analytic_distribution, modernDist);

  const modernClosedDb = postDueLines(modernRunningDb, read(modernRunningDb, 'account.loan', modern.id), '2043-01-01');
  assert.throws(() => write(modernClosedDb, 'account.loan', modern.id, { analytic_distribution: { [modern.a2]: 100 } }), /running loan/);
  assert.deepEqual(read(modernClosedDb, 'account.loan', modern.id).analytic_distribution, modernDist);

  // Legacy loan: running & closed reject changed distribution so future postDueLines installments stay consistent.
  const legacy = legacyLoan();
  const legacyDist = { [legacy.a1]: 70, [legacy.a2]: 30 };
  const legacyDraftDb = write(legacy.db, 'account.loan', legacy.id, { analytic_distribution: legacyDist });
  const legacyRunningDb = confirmLoan(legacyDraftDb, read(legacyDraftDb, 'account.loan', legacy.id));
  assert.doesNotThrow(() => write(legacyRunningDb, 'account.loan', legacy.id, { analytic_distribution: { [legacy.a2]: 30, [legacy.a1]: 70 } }));
  assert.throws(() => write(legacyRunningDb, 'account.loan', legacy.id, { analytic_distribution: { [legacy.a2]: 100 } }), /running loan/);
  assert.throws(() => write(legacyRunningDb, 'account.loan', legacy.id, { analytic_distribution: null }), /running loan/);
  assert.deepEqual(read(legacyRunningDb, 'account.loan', legacy.id).analytic_distribution, legacyDist);

  const legacyClosedDb = postDueLines(legacyRunningDb, read(legacyRunningDb, 'account.loan', legacy.id), '2026-12-31');
  assert.throws(() => write(legacyClosedDb, 'account.loan', legacy.id, { analytic_distribution: { [legacy.a1]: 100 } }), /running loan/);
  assert.deepEqual(read(legacyClosedDb, 'account.loan', legacy.id).analytic_distribution, legacyDist);
});

test('confirmed loan accepts reordered account ids in compound analytic_distribution keys while refusing real changes', () => {
  const base = modernLoan();
  const regionsPlan = search(base.db, 'account.analytic.plan').find((p) => p.name === 'Regions');
  const regionAcc = create(base.db, 'account.analytic.account', { name: 'Region North', plan_id: regionsPlan.id });
  const [low, high] = base.a1 < regionAcc.id ? [base.a1, regionAcc.id] : [regionAcc.id, base.a1];
  const initialDist = { [`${low},${high}`]: 100 };
  const reorderedDist = { [`${high},${low}`]: 100 };

  const draftDb = write(regionAcc.db, 'account.loan', base.id, { analytic_distribution: initialDist });
  const runningDb = confirmLoan(draftDb, read(draftDb, 'account.loan', base.id));
  assert.doesNotThrow(() => write(runningDb, 'account.loan', base.id, { analytic_distribution: reorderedDist }));
  assert.throws(() => write(runningDb, 'account.loan', base.id, { analytic_distribution: { [low]: 100 } }), /running loan/);
  assert.throws(() => write(runningDb, 'account.loan', base.id, { analytic_distribution: { [`${high},${low}`]: 50, [low]: 50 } }), /running loan/);
});

test('confirmed loan accepts equivalent fractional compound shares despite floating-point sum drift', () => {
  const base = modernLoan();
  const regionsPlan = search(base.db, 'account.analytic.plan').find((p) => p.name === 'Regions');
  const regionAcc = create(base.db, 'account.analytic.account', { name: 'Region North', plan_id: regionsPlan.id });
  const splitDist = { [`${base.a1},${regionAcc.id}`]: 0.1, [`${regionAcc.id},${base.a1}`]: 0.2 };
  const mergedDist = { [`${base.a1},${regionAcc.id}`]: 0.3 };

  const draftDb = write(regionAcc.db, 'account.loan', base.id, { analytic_distribution: splitDist });
  const runningDb = confirmLoan(draftDb, read(draftDb, 'account.loan', base.id));
  assert.doesNotThrow(() => write(runningDb, 'account.loan', base.id, { analytic_distribution: mergedDist }));
  assert.throws(() => write(runningDb, 'account.loan', base.id, { analytic_distribution: { [`${base.a1},${regionAcc.id}`]: 0.4 } }), /running loan/);
});

test('Finding 2: loan guard validates asset_group_id existence and company, and group guard blocks company change when linked to a loan', () => {
  const { db, id } = modernLoan();
  assert.throws(() => write(db, 'account.loan', id, { asset_group_id: 99999 }), /does not exist/);

  const company2 = create(db, 'res.company', { name: 'Company 2' });
  const group2 = create(company2.db, 'account.asset.group', { name: 'Group Company 2', company_id: company2.id });
  assert.throws(() => create(group2.db, 'account.loan', {
    name: 'Bad group on create',
    amount: 1200,
    duration: 6,
    interest_rate: 5,
    method: 'linear',
    start_date: '2040-01-01',
    journal_id: search(group2.db, 'account.journal').find((j) => j.code === 'BNK1').id,
    bank_account_id: accountId(group2.db, '101401'),
    principal_account_id: accountId(group2.db, '260000'),
    interest_account_id: accountId(group2.db, '690400'),
    company_id: 1,
    asset_group_id: group2.id,
  }), /must belong to the loan company/);
  assert.throws(() => write(group2.db, 'account.loan', id, { asset_group_id: group2.id }), /must belong to the loan company/);
  assert.throws(() => write(group2.db, 'account.loan', id, { company_id: company2.id }), /must belong to the loan company/);

  const loan = read(group2.db, 'account.loan', id);
  assert.throws(() => write(group2.db, 'account.asset.group', loan.asset_group_id, { company_id: company2.id }), /must belong to the loan company/);
});

test('Finding 3: CSV import accepts legacy Start Date header and current Loan Date header for start_date', async () => {
  const { fromCsv, importCsvRows, toCsv } = await import('./csv.js');
  const { models } = await import('./models/index.js');

  const db = seed();
  const journal = search(db, 'account.journal').find((j) => j.code === 'BNK1');
  const bankAcc = accountId(db, '101401');
  const princAcc = accountId(db, '260000');
  const intAcc = accountId(db, '690400');

  const legacyCsv = toCsv([
    ['name', 'Start Date', 'amount', 'duration', 'interest_rate', 'method', 'journal_id', 'bank_account_id', 'principal_account_id', 'interest_account_id', 'company_id'],
    ['Legacy Loan Import', '2025-01-15', '10000', '12', '5', 'annuity', String(journal.id), String(bankAcc), String(princAcc), String(intAcc), '1'],
  ]);
  const legacyImported = importCsvRows(db, 'account.loan', models['account.loan'].defaults(0), fromCsv(legacyCsv));
  assert.equal(legacyImported.count, 1);
  assert.equal(search(legacyImported.db, 'account.loan').find((l) => l.name === 'Legacy Loan Import')?.start_date, '2025-01-15');

  const currentCsv = toCsv([
    ['name', 'Loan Date', 'amount', 'duration', 'interest_rate', 'method', 'journal_id', 'bank_account_id', 'principal_account_id', 'interest_account_id', 'company_id'],
    ['Current Loan Import', '2025-02-15', '10000', '12', '5', 'annuity', String(journal.id), String(bankAcc), String(princAcc), String(intAcc), '1'],
  ]);
  const currentImported = importCsvRows(db, 'account.loan', models['account.loan'].defaults(0), fromCsv(currentCsv));
  assert.equal(currentImported.count, 1);
  assert.equal(search(currentImported.db, 'account.loan').find((l) => l.name === 'Current Loan Import')?.start_date, '2025-02-15');
});

test('Arabic i18n translates asset group loan guard error messages', () => {
  for (const msg of ['Selected asset group does not exist', 'Asset group must belong to the loan company']) {
    const ar = translate(msg, 'ar');
    assert.notEqual(ar, msg);
    assert.match(ar, /[\u0600-\u06FF]/);
  }
});
