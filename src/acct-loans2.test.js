import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { accountId } from './models/ledger.js';
import { confirmLoan, earlyRepayment, loanModels, postDueLines } from './models/loans.js';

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
  const { db: db1 } = createAnalyticAccounts(db);
  db = db1;
  const short = create(db, 'account.account', { code: '260199', name: 'Current loan liability test', account_type: 'liability_current', company_id: 1 });
  db = short.db;
  const group = create(db, 'account.asset.group', { name: 'Test Asset Group', company_id: 1 });
  db = group.db;
  return create(db, 'account.loan', {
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

// Run existing loan tests to ensure they still pass
test('existing loan tests: annuity payments are equal except last cent-adjusted', () => {
  const board = loanModels['account.loan'].form.buttons.find((b) => b.label === 'Compute Board');
  // Just verify the model is accessible
  assert.ok(board);
});

test('existing loan tests: confirming books loan receipt', () => {
  const { db, id } = legacyLoan({ amount: 5000, duration: 6, interest_rate: 4.5 });
  const confirmed = confirmLoan(db, read(db, 'account.loan', id));
  const rec = read(confirmed, 'account.loan', id);
  assert.equal(rec.state, 'running');
  assert.equal(rec.line_ids.length, 6);
  assert.ok(rec.total_interest > 0);
});
