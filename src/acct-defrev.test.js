// Focused tests for Odoo 20 parity on deferred revenue & deferred expense:
// invoice/bill keeps income/expense, validation creates a document-date deferral entry,
// monthly recognition entries amortize back, plus lifecycle, credit notes, FX, and multi-company.
import test from 'node:test';
import assert from 'node:assert/strict';

import { seed } from './seed.js';
import { create, read, search, unlink, write } from './orm.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { checkInalterability, computeMoveHash, secureEntries } from './models/hash_chain.js';
import { reverseEntry } from './models/pay.js';
import { createInvoiceDeferrals } from './models/deferred.js';
import { assetAccounts } from './test-support/asset-accounts.js';

const clickButton = (model, label, db, id) => {
  const btn = (models[model].form?.buttons ?? []).find((b) => b.label === label && (!b.when || b.when(read(db, model, id), db)));
  const res = btn.run(db, read(db, model, id));
  return res?.db ?? res;
};
import { creditNote, postMove, resetMove } from './models/accounting.js';
import { postDueEntries } from './models/deferred.js';
const journalItems = (db, { company_id = null, to = null } = {}) => search(db, 'account.move')
  .filter((m) => m.state === 'posted'
    && (company_id == null || (m.company_id ?? 1) === company_id)
    && (!to || (m.date ?? m.invoice_date) <= to))
  .flatMap((m) => m.line_ids ?? []);

const balance = (items, accountId) => items
  .filter((line) => line.account_id === accountId)
  .reduce((sum, line) => sum + ((Number(line.debit) || 0) - (Number(line.credit) || 0)), 0);

function createAccount(db, { code, name, account_type, company_id }) {
  return create(db, 'account.account', { code, name, account_type, company_id });
}

function createTax(db, { name, type_tax_use, amount, tax_account_id, company_id }) {
  return create(db, 'account.tax', {
    name,
    type_tax_use,
    amount_type: 'percent',
    amount,
    tax_account_id,
    company_id,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: tax_account_id },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: tax_account_id },
    ],
  });
}

function buildTaxedLine(db, moveSpec, lineSpec) {
  const lineField = models['account.move'].fields.invoice_line_ids;
  return lineField.onchange(lineSpec, 'tax_ids', db, moveSpec);
}

/** Setup an isolated EGP-like company mirroring Odoo 20 chart roles for C2 and expense bill flows. */
function setupOdooParityCompany() {
  let db = seed();
  const baseCur = search(db, 'res.currency')[0];
  const coRes = create(db, 'res.company', {
    name: 'Parity Egypt LLC',
    currency_id: baseCur.id,
    generate_deferred_revenue_entries_method: 'on_validation',
    deferred_revenue_amount_computation_method: 'month',
    deferred_revenue_periodicity: 'month',
    generate_deferred_expense_entries_method: 'on_validation',
    deferred_expense_amount_computation_method: 'month',
    deferred_expense_periodicity: 'month',
  });
  db = coRes.db;
  const companyId = coRes.id;

  const mkAcc = (spec) => {
    const r = createAccount(db, { ...spec, company_id: companyId });
    db = r.db;
    return r.id;
  };

  const receivableId = mkAcc({ code: '150100', name: 'Accounts Receivable', account_type: 'asset_receivable' });
  const vatOutId = mkAcc({ code: '220300', name: 'VAT Output 14%', account_type: 'liability_current' });
  const defRevId = mkAcc({ code: '230100', name: 'Deferred Revenue', account_type: 'liability_current' });
  const incomeId = mkAcc({ code: '500100', name: 'Product Sales', account_type: 'income' });

  const payableId = mkAcc({ code: '200100', name: 'Accounts Payable', account_type: 'liability_payable' });
  const vatInId = mkAcc({ code: '120300', name: 'VAT Input 14%', account_type: 'asset_current' });
  const defExpId = mkAcc({ code: '132100', name: 'Prepaid Expenses', account_type: 'asset_current' });
  const expenseId = mkAcc({ code: '600100', name: 'Operating Expense', account_type: 'expense' });

  const partnerRes = create(db, 'res.partner', {
    name: 'Parity Partner',
    company_id: companyId,
    property_account_receivable_id: receivableId,
    property_account_payable_id: payableId,
  });
  db = partnerRes.db;
  const partnerId = partnerRes.id;

  const mkJournal = (spec) => {
    const r = create(db, 'account.journal', { ...spec, company_id: companyId });
    db = r.db;
    return r.id;
  };

  const saleJournalId = mkJournal({
    name: 'Customer Invoices',
    code: 'INV',
    type: 'sale',
    default_account_id: incomeId,
    invoice_sequence_prefix: 'INV/2026/',
    invoice_sequence_next_number: 1,
  });
  const billJournalId = mkJournal({
    name: 'Vendor Bills',
    code: 'BILL',
    type: 'purchase',
    default_account_id: expenseId,
    invoice_sequence_prefix: 'BILL/2026/',
    invoice_sequence_next_number: 1,
  });
  const miscJournalId = mkJournal({
    name: 'Miscellaneous Operations',
    code: 'MISC',
    type: 'general',
    invoice_sequence_prefix: 'MISC/2026/',
    invoice_sequence_next_number: 1,
  });

  db = write(db, 'res.company', companyId, {
    deferred_revenue_account_id: defRevId,
    deferred_revenue_journal_id: miscJournalId,
    deferred_expense_account_id: defExpId,
    deferred_expense_journal_id: miscJournalId,
  });

  const saleTaxRes = createTax(db, {
    name: '14% Output VAT',
    type_tax_use: 'sale',
    amount: 14,
    tax_account_id: vatOutId,
    company_id: companyId,
  });
  db = saleTaxRes.db;
  const purchaseTaxRes = createTax(db, {
    name: '14% Input VAT',
    type_tax_use: 'purchase',
    amount: 14,
    tax_account_id: vatInId,
    company_id: companyId,
  });
  db = purchaseTaxRes.db;

  return {
    db,
    companyId,
    partnerId,
    saleJournalId,
    billJournalId,
    miscJournalId,
    receivableId,
    vatOutId,
    defRevId,
    incomeId,
    payableId,
    vatInId,
    defExpId,
    expenseId,
    saleTaxId: saleTaxRes.id,
    purchaseTaxId: purchaseTaxRes.id,
  };
}

/** Project posted move lines onto [account_type, debit, credit] in stable order for role assertions. */
function linesByRole(db, moveId) {
  const move = read(db, 'account.move', moveId);
  return (move.line_ids ?? [])
    .map((line) => {
      const account = read(db, 'account.account', line.account_id);
      return [account.account_type, Number(line.debit) || 0, Number(line.credit) || 0];
    })
    .sort((a, b) => a[0].localeCompare(b[0]) || b[1] - a[1] || b[2] - a[2]);
}

const EXPECTED_C2_MONTH_DATES = [
  '2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30',
  '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31',
  '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31',
];

test('deferred revenue C2: invoice keeps income, invoice-date deferral moves 1200 to deferred revenue, and 12 monthly entries recognize 100 each', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T12:00:00Z') });
  const env = setupOdooParityCompany();
  const invLine = buildTaxedLine(
    env.db,
    { move_type: 'out_invoice', company_id: env.companyId, journal_id: env.saleJournalId },
    {
      name: 'Annual Subscription',
      qty: 1,
      price_unit: 1200,
      tax_ids: [env.saleTaxId],
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    },
  );
  const inv = create(env.db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [invLine],
  });
  const db = postMove(inv.db, inv.id);

  // Invoice books the line directly to the income account (not deferred revenue)
  assert.deepEqual(
    linesByRole(db, inv.id),
    [
      ['asset_receivable', 1368, 0],
      ['income', 0, 1200],
      ['liability_current', 0, 168],
    ],
  );
  const postedInv = read(db, 'account.move', inv.id);
  assert.equal(postedInv.line_ids.some((l) => l.account_id === env.defRevId), false);

  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);
  assert.ok(sched, 'deferred revenue schedule created');
  assert.ok(sched.deferral_move_id, 'invoice-date deferral entry linked on schedule');
  assert.equal(sched.deferred_account_id, env.defRevId);
  assert.equal(sched.recognition_account_id, env.incomeId);

  // Invoice-date deferral entry dated 2026-01-10 moves 1200 out of income into deferred revenue
  const deferralMove = read(db, 'account.move', sched.deferral_move_id);
  assert.equal(deferralMove.date, '2026-01-10');
  assert.equal(deferralMove.state, 'posted');
  assert.equal(deferralMove.journal_id, env.miscJournalId);
  assert.deepEqual(
    linesByRole(db, deferralMove.id),
    [
      ['income', 1200, 0],
      ['liability_current', 0, 1200],
    ],
  );
  assert.equal(deferralMove.line_ids.find((l) => l.account_id === env.incomeId)?.debit, 1200);
  assert.equal(deferralMove.line_ids.find((l) => l.account_id === env.defRevId)?.credit, 1200);

  // 12 monthly recognition entries dated each month end, 100 each
  assert.equal(sched.board.length, 12);
  const recognitionMoves = sched.board.map((row) => read(db, 'account.move', row.move_id));
  assert.deepEqual(
    [deferralMove, ...recognitionMoves].map((m) => [
      m.date,
      m.line_ids.reduce((sum, l) => sum + (Number(l.debit) || 0), 0),
    ]),
    [
      ['2026-01-10', 1200],
      ...EXPECTED_C2_MONTH_DATES.map((date) => [date, 100]),
    ],
  );

  // First and second monthly entries match Odoo C2 second structure by role and account
  for (const idx of [0, 1]) {
    assert.deepEqual(
      linesByRole(db, recognitionMoves[idx].id),
      [
        ['income', 0, 100],
        ['liability_current', 100, 0],
      ],
    );
    assert.equal(recognitionMoves[idx].line_ids.find((l) => l.account_id === env.defRevId)?.debit, 100);
    assert.equal(recognitionMoves[idx].line_ids.find((l) => l.account_id === env.incomeId)?.credit, 100);
  }

  // Ledger cutoff at Jan 31 shows 100 recognized income and 1100 deferred liability
  const janItems = journalItems(db, { company_id: env.companyId, to: '2026-01-31' });
  assert.equal(balance(janItems, env.incomeId), -100);
  assert.equal(balance(janItems, env.defRevId), -1100);
  assert.equal(balance(janItems, env.receivableId), 1368);
  assert.equal(balance(janItems, env.vatOutId), -168);

  // Ledger at Dec 31 shows full 1200 income recognized and deferred liability settled to 0
  const decItems = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  assert.equal(balance(decItems, env.incomeId), -1200);
  assert.equal(balance(decItems, env.defRevId), 0);
});

test('deferred expense bill: bill keeps expense, bill-date deferral moves 1200 to deferred expense, and 12 monthly entries amortize 100 each', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T12:00:00Z') });
  const env = setupOdooParityCompany();
  const billLine = buildTaxedLine(
    env.db,
    { move_type: 'in_invoice', company_id: env.companyId, journal_id: env.billJournalId },
    {
      name: 'Annual Prepaid Rent',
      qty: 1,
      price_unit: 1200,
      tax_ids: [env.purchaseTaxId],
      account_id: env.expenseId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    },
  );
  const bill = create(env.db, 'account.move', {
    move_type: 'in_invoice',
    company_id: env.companyId,
    journal_id: env.billJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [billLine],
  });
  const db = postMove(bill.db, bill.id);

  // Vendor bill keeps the expense account directly
  assert.deepEqual(
    linesByRole(db, bill.id),
    [
      ['asset_current', 168, 0],
      ['expense', 1200, 0],
      ['liability_payable', 0, 1368],
    ],
  );
  const postedBill = read(db, 'account.move', bill.id);
  assert.equal(postedBill.line_ids.some((l) => l.account_id === env.defExpId), false);

  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === bill.id);
  assert.ok(sched?.deferral_move_id);
  assert.equal(sched.kind, 'expense');
  assert.equal(sched.deferred_account_id, env.defExpId);
  assert.equal(sched.recognition_account_id, env.expenseId);

  // Bill-date deferral entry dated 2026-01-10 moves 1200 out of expense into deferred expense
  const deferralMove = read(db, 'account.move', sched.deferral_move_id);
  assert.equal(deferralMove.date, '2026-01-10');
  assert.equal(deferralMove.state, 'posted');
  assert.deepEqual(
    linesByRole(db, deferralMove.id),
    [
      ['asset_current', 1200, 0],
      ['expense', 0, 1200],
    ],
  );
  assert.equal(deferralMove.line_ids.find((l) => l.account_id === env.defExpId)?.debit, 1200);
  assert.equal(deferralMove.line_ids.find((l) => l.account_id === env.expenseId)?.credit, 1200);

  // 12 monthly expense entries dated each month end, 100 each
  const recognitionMoves = sched.board.map((row) => read(db, 'account.move', row.move_id));
  assert.deepEqual(
    [deferralMove, ...recognitionMoves].map((m) => [
      m.date,
      m.line_ids.reduce((sum, l) => sum + (Number(l.debit) || 0), 0),
    ]),
    [
      ['2026-01-10', 1200],
      ...EXPECTED_C2_MONTH_DATES.map((date) => [date, 100]),
    ],
  );
  for (const idx of [0, 1]) {
    assert.deepEqual(
      linesByRole(db, recognitionMoves[idx].id),
      [
        ['asset_current', 0, 100],
        ['expense', 100, 0],
      ],
    );
    assert.equal(recognitionMoves[idx].line_ids.find((l) => l.account_id === env.expenseId)?.debit, 100);
    assert.equal(recognitionMoves[idx].line_ids.find((l) => l.account_id === env.defExpId)?.credit, 100);
  }

  // Q1 cutoff shows 300 recognized expense and 900 prepaid asset
  const q1Items = journalItems(db, { company_id: env.companyId, to: '2026-03-31' });
  assert.equal(balance(q1Items, env.expenseId), 300);
  assert.equal(balance(q1Items, env.defExpId), 900);
  assert.equal(balance(q1Items, env.vatInId), 168);
  assert.equal(balance(q1Items, env.payableId), -1368);

  // Year-end settles prepaid asset to 0 and expense to 1200
  const yearEndItems = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  assert.equal(balance(yearEndItems, env.expenseId), 1200);
  assert.equal(balance(yearEndItems, env.defExpId), 0);
});

test('reset to draft and cancel deferred invoice reverses posted deferral moves and cancels future drafts', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  let db = env.db;

  const plan = create(db, 'account.analytic.plan', { name: 'Department', company_id: env.companyId });
  db = plan.db;
  const dept = create(db, 'account.analytic.account', { name: 'SaaS Unit', code: 'SAAS', plan_id: plan.id, company_id: env.companyId });
  db = dept.db;

  const resetLine = buildTaxedLine(
    db,
    { move_type: 'out_invoice', company_id: env.companyId, journal_id: env.saleJournalId },
    {
      name: 'Deferred SaaS',
      qty: 1,
      price_unit: 1200,
      tax_ids: [env.saleTaxId],
      account_id: env.incomeId,
      analytic_distribution: { [dept.id]: 100 },
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    },
  );
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [resetLine],
  });
  db = postMove(inv.db, inv.id);

  const schedBefore = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);
  const initialDeferralId = schedBefore.deferral_move_id;
  // On 2026-02-15, Jan is posted while Feb..Dec remain future drafts
  const janMoveId = schedBefore.board[0].move_id;
  assert.equal(read(db, 'account.move', janMoveId).state, 'posted');
  assert.equal(read(db, 'account.move', schedBefore.board[1].move_id).state, 'draft');

  // Reset invoice to draft
  db = clickButton('account.move', 'Reset to Draft', db, inv.id);
  assert.equal(read(db, 'account.move', inv.id).state, 'draft');
  assert.equal(read(db, 'account.deferral', schedBefore.id).state, 'cancel');

  // Posted initial deferral entry and posted Jan entry stay immutable and receive posted reversals
  const initialAfter = read(db, 'account.move', initialDeferralId);
  assert.equal(initialAfter.state, 'posted');
  const initialRev = search(db, 'account.move').find((m) => m.reversed_entry_id === initialDeferralId);
  assert.ok(initialRev && initialRev.state === 'posted', 'initial deferral entry reversed by a posted reversal');

  const janAfter = read(db, 'account.move', janMoveId);
  assert.equal(janAfter.state, 'posted');
  const janRev = search(db, 'account.move').find((m) => m.reversed_entry_id === janMoveId);
  assert.ok(janRev && janRev.state === 'posted', 'posted January entry reversed cleanly');

  // Future Feb..Dec drafts are cancelled and won't auto-post
  for (let i = 1; i < schedBefore.board.length; i++) {
    const draftMove = read(db, 'account.move', schedBefore.board[i].move_id);
    assert.equal(draftMove.state, 'cancel');
    assert.equal(draftMove.auto_post, 'no');
  }

  // Posted ledger and analytic lines net to zero after reset
  const resetItems = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  for (const accId of [env.receivableId, env.vatOutId, env.incomeId, env.defRevId]) {
    assert.equal(balance(resetItems, accId), 0, `account ${accId} nets to zero after reset`);
  }
  const analyticTotal = search(db, 'account.analytic.line')
    .filter((l) => l.account_id === dept.id && l.company_id === env.companyId)
    .reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  assert.equal(analyticTotal, 0, 'analytic lines offset to zero after reset');

  // Cancelling a reset invoice stays clean and leaves no active schedules
  db = clickButton('account.move', 'Cancel', db, inv.id);
  assert.equal(read(db, 'account.move', inv.id).state, 'cancel');
  assert.equal(search(db, 'account.deferral').filter((s) => s.source_move_id === inv.id && s.state !== 'cancel').length, 0);

  // A fresh deferred invoice confirmed and cancelled via Confirm -> Reset -> Cancel yields zero posted balances too
  const inv2 = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Second SaaS',
      qty: 1,
      price_unit: 600,
      tax_id: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    }],
  });
  db = clickButton('account.move', 'Confirm', inv2.db, inv2.id);
  db = clickButton('account.move', 'Reset to Draft', db, inv2.id);
  db = clickButton('account.move', 'Cancel', db, inv2.id);
  assert.equal(read(db, 'account.move', inv2.id).state, 'cancel');
  const inv2Sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv2.id);
  assert.equal(inv2Sched.state, 'cancel');
  assert.equal(balance(journalItems(db, { company_id: env.companyId, to: '2026-12-31' }), env.defRevId), 0);
  assert.equal(balance(journalItems(db, { company_id: env.companyId, to: '2026-12-31' }), env.incomeId), 0);
});

test('credit note on a deferred invoice posts its invoice-date deferral entry, rescales/cancels recognition, and keeps net deferred settled', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  let db = env.db;

  // Part A: Partial linked credit note (300 against 1200 invoice after Jan=100 posted)
  const cnSourceLine = buildTaxedLine(
    db,
    { move_type: 'out_invoice', company_id: env.companyId, journal_id: env.saleJournalId },
    {
      name: 'Annual License',
      qty: 1,
      price_unit: 1200,
      tax_ids: [env.saleTaxId],
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    },
  );
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [cnSourceLine],
  });
  db = postMove(inv.db, inv.id);
  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);

  const cnRes = creditNote(db, read(db, 'account.move', inv.id), { date: '2026-02-10' });
  const cnId = cnRes.credit_note_id ?? cnRes.id;
  const cnDraft = read(cnRes.db, 'account.move', cnId);
  db = write(cnRes.db, 'account.move', cnId, {
    journal_id: env.saleJournalId,
    invoice_line_ids: [{ ...cnDraft.invoice_line_ids[0], price_unit: 300 }],
  });
  db = postMove(db, cnId);

  // Credit note keeps the income account directly
  assert.deepEqual(
    linesByRole(db, cnId),
    [
      ['asset_receivable', 0, 342],
      ['income', 300, 0],
      ['liability_current', 42, 0],
    ],
  );

  // Credit note creates an invoice-date deferral entry on 2026-02-10 removing 300 from deferred revenue -> income
  const cnDeferral = search(db, 'account.move').find((m) => m.deferred_source_move_id === cnId);
  assert.ok(cnDeferral, 'credit note creates its invoice-date deferral entry');
  assert.equal(cnDeferral.date, '2026-02-10');
  assert.deepEqual(
    linesByRole(db, cnDeferral.id),
    [
      ['income', 0, 300],
      ['liability_current', 300, 0],
    ],
  );

  // Linked credit note adjusts the source schedule rather than creating a second schedule
  assert.equal(search(db, 'account.deferral').filter((s) => s.source_move_id === cnId).length, 0);
  const adjustedSched = read(db, 'account.deferral', sched.id);
  assert.equal(adjustedSched.amount, 1200);
  // Jan (already posted at 100) stays untouched; an interim adjustment (-25) and rescaled Feb..Dec (11 * 75 = 825) net to 900
  assert.equal(adjustedSched.board[0].posted, true);
  assert.equal(adjustedSched.board[0].amount, 100);
  assert.equal(adjustedSched.board[1].amount, 75);
  assert.equal(adjustedSched.board.reduce((sum, row) => sum + (Number(row.amount) || 0), 0), 925);
  assert.equal(adjustedSched.credit_adjustments.length, 1);
  assert.equal(adjustedSched.credit_adjustments[0].note_id, cnId);
  assert.equal(adjustedSched.credit_adjustments[0].move_ids.length, 1, 'interim adjustment entry created for already-posted January');

  // Post all remaining future recognition entries through Dec 2026
  t.mock.timers.setTime(new Date('2026-12-31T12:00:00Z').getTime());
  db = postDueEntries(db, adjustedSched, '2026-12-31');

  const finalItems = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  assert.equal(balance(finalItems, env.defRevId), 0, 'deferred revenue settles cleanly to zero after partial CN');
  assert.equal(balance(finalItems, env.incomeId), -900, 'net recognized income equals 900');
  assert.equal(balance(finalItems, env.receivableId), 1368 - 342);
  assert.equal(balance(finalItems, env.vatOutId), -(168 - 42));

  // Part B: Resetting the partial credit note back to draft reverses its deferral entry and restores full 1200 schedule
  db = clickButton('account.move', 'Reset to Draft', db, cnId);
  const cnRevDeferral = search(db, 'account.move').find((m) => m.reversed_entry_id === cnDeferral.id);
  assert.ok(cnRevDeferral && cnRevDeferral.state === 'posted', 'resetting credit note reverses its initial deferral entry');
  const restoredSched = read(db, 'account.deferral', sched.id);
  assert.equal(restoredSched.amount, 1200);
  db = postDueEntries(db, restoredSched, '2026-12-31');
  const restoredItems = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  assert.equal(balance(restoredItems, env.defRevId), 0);
  assert.equal(balance(restoredItems, env.incomeId), -1200);

  // Part C: Full credit note against a second deferred invoice settles income & deferred revenue to zero
  const invFull = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Full Refund SaaS',
      qty: 1,
      price_unit: 600,
      tax_id: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    }],
  });
  db = postMove(invFull.db, invFull.id);
  const schedFull = search(db, 'account.deferral').find((s) => s.source_move_id === invFull.id);
  const fullCn = creditNote(db, read(db, 'account.move', invFull.id), { date: '2026-02-10' });
  const fullCnId = fullCn.credit_note_id ?? fullCn.id;
  db = write(fullCn.db, 'account.move', fullCnId, { journal_id: env.saleJournalId });
  db = postMove(db, fullCnId);
  db = postDueEntries(db, read(db, 'account.deferral', schedFull.id), '2026-12-31');

  const settledAfterFull = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  assert.equal(balance(settledAfterFull, env.defRevId), 0, 'full credit note leaves zero deferred revenue');
  assert.equal(balance(settledAfterFull, env.incomeId), -1200, 'full credit note on second invoice leaves net income from invFull at zero');
});

test('foreign currency deferred invoice keeps income line in document currency and posts deferral/recognition in company currency', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T12:00:00Z') });
  const env = setupOdooParityCompany();
  let db = env.db;

  // Create foreign currency with rate 0.5 per 1 unit of company currency (600 EUR = 1200 company currency)
  const eurRes = create(db, 'res.currency', {
    name: 'FXR',
    symbol: 'FX',
    rounding: 0.01,
    rate_ids: [{ date: '2026-01-01', rate: 0.5 }],
  });
  db = eurRes.db;

  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    currency_id: eurRes.id,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'FX Annual Contract',
      qty: 1,
      price_unit: 600,
      tax_id: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    }],
  });
  db = postMove(inv.db, inv.id);

  // Invoice keeps income account with converted company currency (1200) and foreign currency (-600)
  const postedInv = read(db, 'account.move', inv.id);
  const incLine = postedInv.line_ids.find((l) => l.account_id === env.incomeId);
  const arLine = postedInv.line_ids.find((l) => l.account_id === env.receivableId);
  assert.equal(incLine.credit, 1200);
  assert.equal(incLine.amount_currency, -600);
  assert.equal(incLine.currency_id, eurRes.id);
  assert.equal(arLine.debit, 1200);
  assert.equal(arLine.amount_currency, 600);
  assert.equal(postedInv.line_ids.some((l) => l.account_id === env.defRevId), false);

  // Deferral entry dated 2026-01-10 moves 1200 company currency to deferred revenue
  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);
  assert.equal(sched.amount, 1200);
  const deferralMove = read(db, 'account.move', sched.deferral_move_id);
  assert.equal(deferralMove.date, '2026-01-10');
  assert.deepEqual(
    linesByRole(db, deferralMove.id),
    [
      ['income', 1200, 0],
      ['liability_current', 0, 1200],
    ],
  );

  // 12 monthly recognition entries recognize 100 company currency each (1200 total)
  assert.equal(sched.board.length, 12);
  for (const row of sched.board) {
    assert.equal(row.amount, 100);
    assert.deepEqual(
      linesByRole(db, row.move_id),
      [
        ['income', 0, 100],
        ['liability_current', 100, 0],
      ],
    );
  }

  const decItems = journalItems(db, { company_id: env.companyId, to: '2026-12-31' });
  assert.equal(balance(decItems, env.incomeId), -1200);
  assert.equal(balance(decItems, env.defRevId), 0);
  assert.equal(balance(decItems, env.receivableId), 1200);
});

test('second company deferred revenue and deferred expense follow Odoo booking in complete isolation from company 1', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T12:00:00Z') });
  let db = seed();
  const baseCur = search(db, 'res.currency')[0];
  const co2Cur = create(db, 'res.currency', {
    name: 'SEC',
    symbol: 'S$',
    rounding: 0.01,
    rate_ids: [{ date: '2026-01-01', rate: 1 }],
  });
  db = co2Cur.db;

  const co2 = create(db, 'res.company', {
    name: 'Subsidiary Two Ltd',
    currency_id: co2Cur.id,
    generate_deferred_revenue_entries_method: 'on_validation',
    deferred_revenue_amount_computation_method: 'month',
    deferred_revenue_periodicity: 'month',
    generate_deferred_expense_entries_method: 'on_validation',
    deferred_expense_amount_computation_method: 'month',
    deferred_expense_periodicity: 'month',
  });
  db = co2.db;

  const mkAcc = (spec) => {
    const r = createAccount(db, { ...spec, company_id: co2.id });
    db = r.db;
    return r.id;
  };
  const ar2 = mkAcc({ code: '110002', name: 'Co2 Receivable', account_type: 'asset_receivable' });
  const ap2 = mkAcc({ code: '210002', name: 'Co2 Payable', account_type: 'liability_payable' });
  const inc2 = mkAcc({ code: '410002', name: 'Co2 Income', account_type: 'income' });
  const exp2 = mkAcc({ code: '610002', name: 'Co2 Expense', account_type: 'expense' });
  const defRev2 = mkAcc({ code: '230002', name: 'Co2 Def Rev', account_type: 'liability_current' });
  const defExp2 = mkAcc({ code: '132002', name: 'Co2 Def Exp', account_type: 'asset_current' });

  const partner2 = create(db, 'res.partner', {
    name: 'Co2 Counterparty',
    company_id: co2.id,
    property_account_receivable_id: ar2,
    property_account_payable_id: ap2,
  });
  db = partner2.db;

  const mkJnl = (spec) => {
    const r = create(db, 'account.journal', { ...spec, company_id: co2.id });
    db = r.db;
    return r.id;
  };
  const saleJ2 = mkJnl({
    name: 'Co2 Sales',
    code: 'S2',
    type: 'sale',
    default_account_id: inc2,
    invoice_sequence_prefix: 'INV2/',
    invoice_sequence_next_number: 1,
  });
  const billJ2 = mkJnl({
    name: 'Co2 Purchases',
    code: 'P2',
    type: 'purchase',
    default_account_id: exp2,
    invoice_sequence_prefix: 'BILL2/',
    invoice_sequence_next_number: 1,
  });
  const miscJ2 = mkJnl({
    name: 'Co2 Misc',
    code: 'M2',
    type: 'general',
    invoice_sequence_prefix: 'MISC2/',
    invoice_sequence_next_number: 1,
  });

  db = write(db, 'res.company', co2.id, {
    deferred_revenue_account_id: defRev2,
    deferred_revenue_journal_id: miscJ2,
    deferred_expense_account_id: defExp2,
    deferred_expense_journal_id: miscJ2,
  });

  // Post deferred invoice (600, Jan..Jun) and deferred bill (300, Jan..Mar) in Company 2
  const co1ItemsBefore = journalItems(db, { company_id: 1, to: '2026-12-31' }).length;
  const inv2 = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: co2.id,
    journal_id: saleJ2,
    partner_id: partner2.id,
    currency_id: co2Cur.id,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Co2 Retainer',
      qty: 1,
      price_unit: 600,
      tax_id: 0,
      account_id: inc2,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    }],
  });
  db = postMove(inv2.db, inv2.id);

  const bill2 = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: co2.id,
    journal_id: billJ2,
    partner_id: partner2.id,
    currency_id: co2Cur.id,
    invoice_date: '2026-01-12',
    invoice_line_ids: [{
      name: 'Co2 Insurance',
      qty: 1,
      price_unit: 300,
      tax_id: 0,
      account_id: exp2,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-03-31',
    }],
  });
  db = postMove(bill2.db, bill2.id);

  // Both documents keep their own income/expense accounts and create Company 2 deferral moves
  assert.deepEqual(linesByRole(db, inv2.id), [['asset_receivable', 600, 0], ['income', 0, 600]]);
  assert.deepEqual(linesByRole(db, bill2.id), [['expense', 300, 0], ['liability_payable', 0, 300]]);

  const inv2Sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv2.id);
  const bill2Sched = search(db, 'account.deferral').find((s) => s.source_move_id === bill2.id);
  assert.equal(inv2Sched.company_id, co2.id);
  assert.equal(bill2Sched.company_id, co2.id);

  const inv2Def = read(db, 'account.move', inv2Sched.deferral_move_id);
  const bill2Def = read(db, 'account.move', bill2Sched.deferral_move_id);
  assert.equal(inv2Def.company_id, co2.id);
  assert.equal(inv2Def.journal_id, miscJ2);
  assert.equal(inv2Def.date, '2026-01-10');
  assert.deepEqual(linesByRole(db, inv2Def.id), [['income', 600, 0], ['liability_current', 0, 600]]);

  assert.equal(bill2Def.company_id, co2.id);
  assert.equal(bill2Def.journal_id, miscJ2);
  assert.equal(bill2Def.date, '2026-01-12');
  assert.deepEqual(linesByRole(db, bill2Def.id), [['asset_current', 300, 0], ['expense', 0, 300]]);

  assert.equal(inv2Sched.board.length, 6);
  assert.equal(bill2Sched.board.length, 3);
  assert.equal(read(db, 'account.move', inv2Sched.board[0].move_id).company_id, co2.id);
  assert.equal(read(db, 'account.move', bill2Sched.board[0].move_id).company_id, co2.id);

  // Company 2 Q1 cutoff: 300 income (-300 remaining deferred revenue) and all 300 expense recognized
  const co2Q1 = journalItems(db, { company_id: co2.id, to: '2026-03-31' });
  assert.equal(balance(co2Q1, inc2), -300);
  assert.equal(balance(co2Q1, defRev2), -300);
  assert.equal(balance(co2Q1, exp2), 300);
  assert.equal(balance(co2Q1, defExp2), 0);

  // Company 1 has zero additional items from Company 2 transactions
  assert.equal(journalItems(db, { company_id: 1, to: '2026-12-31' }).length, co1ItemsBefore);
  assert.ok(baseCur);
});

test('Finding 1: deferred_source_move_id is immutable after post, validated on create/sync, and covered by hash v6', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  const invLine = buildTaxedLine(
    env.db,
    { move_type: 'out_invoice', company_id: env.companyId, journal_id: env.saleJournalId },
    {
      name: 'Annual License',
      qty: 1,
      price_unit: 600,
      tax_ids: [env.saleTaxId],
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    },
  );
  const inv = create(env.db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [invLine],
  });
  let db = applyDiff(env.db, diffDb(env.db, postMove(inv.db, inv.id)), { isAdmin: true });
  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);
  const invDefId = sched.deferral_move_id;

  // Linked credit note without its own schedule persists deferred_source_move_id through sync and reverses cleanly on reset
  const cnRes = creditNote(db, read(db, 'account.move', inv.id), { date: '2026-02-10' });
  const cnId = cnRes.credit_note_id ?? cnRes.id;
  const cnDraft = read(cnRes.db, 'account.move', cnId);
  const cnDrafted = write(cnRes.db, 'account.move', cnId, {
    journal_id: env.saleJournalId,
    invoice_line_ids: [{ ...cnDraft.invoice_line_ids[0], price_unit: 200 }],
  });
  const cnPosted = postMove(cnDrafted, cnId);
  db = applyDiff(db, diffDb(db, cnPosted), { isAdmin: true });
  assert.equal(search(db, 'account.deferral').filter((s) => s.source_move_id === cnId).length, 0);
  const cnDef = search(db, 'account.move').find((m) => m.deferred_source_move_id === cnId);
  assert.ok(cnDef && cnDef.state === 'posted');

  // Direct ORM write and sync diff cannot mutate or clear deferred_source_move_id on posted opening entries
  assert.throws(() => write(db, 'account.move', cnDef.id, { deferred_source_move_id: inv.id }), /Deferred source provenance|Posted entries/);
  assert.throws(() => write(db, 'account.move', cnDef.id, { deferred_source_move_id: null }), /Deferred source provenance|Posted entries/);
  const tamperedSync = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === cnDef.id ? { ...m, deferred_source_move_id: inv.id } : m)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, tamperedSync), { isAdmin: true }), /Deferred source provenance|Posted entries/);

  // Forged new entry with deferred_source_move_id is rejected on both create() and sync when mismatched or duplicate
  const forgedSpec = {
    move_type: 'entry',
    state: 'posted',
    company_id: env.companyId,
    journal_id: env.miscJournalId,
    date: '2026-02-10',
    invoice_date: '2026-02-10',
    name: 'MISC/2026/999',
    deferred_entry_type: 'revenue',
    deferred_source_move_id: cnId,
    line_ids: cnDef.line_ids,
  };
  assert.throws(() => create(db, 'account.move', forgedSpec), /already has an active opening deferral/i);
  const forgedSyncNew = {
    ...db,
    records: {
      ...db.records,
      'account.move': [...db.records['account.move'], { ...forgedSpec, id: (db.seq['account.move'] ?? 0) + 10 }],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedSyncNew), { isAdmin: true }), /already has an active opening deferral/i);

  // Wrong company or wrong lines on a fresh un-deferred source document is rejected
  const plainInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-12',
    invoice_line_ids: [{ name: 'Non-deferred', qty: 1, price_unit: 100, tax_id: 0, account_id: env.incomeId }],
  });
  const plainPosted = postMove(plainInv.db, plainInv.id);
  assert.throws(
    () => create(plainPosted, 'account.move', { ...forgedSpec, deferred_source_move_id: plainInv.id, date: '2026-01-12', invoice_date: '2026-01-12' }),
    /does not require an opening deferral/i,
  );

  // Hash v6 covers deferred_source_move_id while v5 stays backward compatible
  const postedMiscIds = search(db, 'account.move')
    .filter((m) => (m.company_id ?? 1) === env.companyId && m.journal_id === env.miscJournalId && m.state === 'posted')
    .map((m) => m.id);
  const secured = secureEntries(db, { companyId: env.companyId, moveIds: postedMiscIds });
  const securedCnDef = read(secured, 'account.move', cnDef.id);
  assert.equal(securedCnDef.inalterable_hash_version, 6);
  assert.equal(checkInalterability(secured, { journalId: env.miscJournalId, companyId: env.companyId })[0].status, 'ok');
  assert.notEqual(
    computeMoveHash(securedCnDef, '', 6),
    computeMoveHash({ ...securedCnDef, deferred_source_move_id: inv.id }, '', 6),
  );
  assert.equal(
    computeMoveHash(securedCnDef, '', 5),
    computeMoveHash({ ...securedCnDef, deferred_source_move_id: inv.id }, '', 5),
  );
  const storageTampered = {
    ...secured,
    records: {
      ...secured.records,
      'account.move': secured.records['account.move'].map((m) => (m.id === cnDef.id ? { ...m, deferred_source_move_id: inv.id } : m)),
    },
  };
  assert.equal(checkInalterability(storageTampered, { journalId: env.miscJournalId, companyId: env.companyId })[0].status, 'corrupted');
  assert.throws(() => write(secured, 'account.move', invDefId, { deferred_source_move_id: null }), /Secured entries cannot be modified/);

  // Resetting the linked credit note (without its own schedule) reverses its opening deferral cleanly via sync
  const cnReset = resetMove(db, cnId).db;
  const syncedReset = applyDiff(db, diffDb(db, cnReset), { isAdmin: true });
  const cnRev = search(syncedReset, 'account.move').find((m) => m.reversed_entry_id === cnDef.id);
  assert.ok(cnRev && cnRev.state === 'posted', 'linked credit note opening deferral is reversed on reset');
  assert.equal(read(syncedReset, 'account.move', cnId).state, 'draft');
});

test('Finding 2: opening deferral entries cannot be reset, reversed, or deleted independently of their source document', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  const inv = create(env.db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Annual Hosting',
      qty: 1,
      price_unit: 1200,
      tax: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    }],
  });
  const db = postMove(inv.db, inv.id);
  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);
  const defMove = read(db, 'account.move', sched.deferral_move_id);

  const resetBtn = models['account.move'].form.buttons.find((b) => b.label === 'Reset to Draft');
  const revBtn = models['account.move'].form.buttons.find((b) => b.label === 'Reverse Entry');
  assert.equal(resetBtn.when(defMove, db), false);
  assert.equal(revBtn.when(defMove, db), false);

  assert.throws(() => resetMove(db, defMove.id), /opening deferral/i);
  assert.throws(() => revBtn.run(db, defMove), /not available|opening deferral/i);
  assert.throws(() => reverseEntry(db, defMove, '2026-02-15'), /opening deferral/i);
  assert.throws(() => write(db, 'account.move', defMove.id, { state: 'draft' }), /opening deferral/i);
  assert.throws(() => write(db, 'account.move', defMove.id, { state: 'cancel' }), /Posted entries go back to draft|opening deferral/i);
  assert.throws(() => unlink(db, 'account.move', [defMove.id]), /opening deferral/i);

  // Sync cannot reset, delete, or independently reverse the opening entry while source/schedule remain active
  const syncResetAttempt = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === defMove.id ? { ...m, state: 'draft' } : m)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, syncResetAttempt), { isAdmin: true }), /opening deferral/i);

  const syncDeleteAttempt = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].filter((m) => m.id !== defMove.id),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, syncDeleteAttempt), { isAdmin: true }), /opening deferral/i);

  assert.throws(() => create(db, 'account.move', {
    move_type: 'entry',
    state: 'posted',
    name: 'MISC/2026/9999',
    company_id: env.companyId,
    journal_id: env.miscJournalId,
    date: '2026-02-15',
    invoice_date: '2026-02-15',
    reversed_entry_id: defMove.id,
    line_ids: defMove.line_ids.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
  }), /source document is posted|opening deferral/i);
  const forgedSyncRev = {
    ...db,
    records: {
      ...db.records,
      'account.move': [
        ...db.records['account.move'],
        {
          id: (db.seq['account.move'] ?? 0) + 10,
          move_type: 'entry',
          state: 'posted',
          name: 'MISC/2026/9999',
          company_id: env.companyId,
          journal_id: env.miscJournalId,
          date: '2026-02-15',
          invoice_date: '2026-02-15',
          reversed_entry_id: defMove.id,
          line_ids: defMove.line_ids.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
        },
      ],
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedSyncRev), { isAdmin: true }), /source document is posted|opening deferral/i);

  // Coordinated source reset succeeds locally and via sync, cancelling schedule and reversing opening entry
  const reset = resetMove(db, inv.id).db;
  const synced = applyDiff(db, diffDb(db, reset), { isAdmin: true });
  assert.equal(read(synced, 'account.move', inv.id).state, 'draft');
  assert.equal(read(synced, 'account.deferral', sched.id).state, 'cancel');
  const rev = search(synced, 'account.move').find((m) => m.reversed_entry_id === defMove.id);
  assert.ok(rev && rev.state === 'posted');
});

test('Finding 3: opening deferrals and their reset reversals are immediately sealed in hash-restricted journals', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  let db = write(env.db, 'account.journal', env.miscJournalId, { restrict_mode_hash_table: true });
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Secured SaaS',
      qty: 1,
      price_unit: 1200,
      tax_id: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-12-31',
    }],
  });
  db = postMove(inv.db, inv.id);

  const sched = search(db, 'account.deferral').find((s) => s.source_move_id === inv.id);
  const defMove = read(db, 'account.move', sched.deferral_move_id);
  assert.ok(defMove.inalterable_hash, 'opening deferral move is immediately hashed');
  assert.equal(defMove.inalterable_hash_version, 6);
  assert.equal(defMove.secure_sequence_number, 1);

  // Due January recognition entry is also immediately hashed in sequence
  const janMove = read(db, 'account.move', sched.board[0].move_id);
  assert.ok(janMove.inalterable_hash, 'due recognition entry is immediately hashed');
  assert.equal(janMove.secure_sequence_number, 2);
  assert.equal(checkInalterability(db, { journalId: env.miscJournalId, companyId: env.companyId })[0].status, 'ok');

  // Resetting the invoice seals the reversal of the opening deferral (and recognition reversal) in the chain
  db = resetMove(db, inv.id).db;
  const defRev = search(db, 'account.move').find((m) => m.reversed_entry_id === defMove.id);
  const janRev = search(db, 'account.move').find((m) => m.reversed_entry_id === janMove.id);
  assert.ok(defRev?.inalterable_hash, 'opening deferral reversal is immediately hashed');
  assert.ok(janRev?.inalterable_hash, 'recognition reversal is immediately hashed');
  assert.equal(defRev.reversed_entry_id, defMove.id);
  assert.equal(checkInalterability(db, { journalId: env.miscJournalId, companyId: env.companyId })[0].status, 'ok');
});

test('Finding 4: invoice_sources preserves custom deferred_account_id across sync and keeps legacy fallback', () => {
  const env = setupOdooParityCompany();
  const customDefRev = createAccount(env.db, {
    code: '230999',
    name: 'Custom Deferred Revenue',
    account_type: 'liability_current',
    company_id: env.companyId,
  });
  let db = write(customDefRev.db, 'account.account', env.incomeId, { deferred_account_id: customDefRev.id });
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Custom Deferred Line',
      qty: 1,
      price_unit: 300,
      tax: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-03-31',
    }],
  });
  db = inv.db;
  const posted = postMove(db, inv.id);
  const synced = applyDiff(db, diffDb(db, posted), { isAdmin: true });
  const saved = read(synced, 'account.move', inv.id);
  const srcLine = saved.line_ids.find((l) => l.invoice_sources?.length)?.invoice_sources[0];
  assert.equal(srcLine.deferred_account_id, customDefRev.id);

  // Legacy source without deferred_account_id falls back cleanly when createInvoiceDeferrals runs
  const stripped = {
    ...saved,
    records: undefined,
  };
  void stripped;
  const legacyBase = write(db, 'account.account', env.incomeId, { deferred_account_id: null });
  const legacyDb = {
    ...legacyBase,
    records: {
      ...legacyBase.records,
      'account.move': legacyBase.records['account.move'].map((m) => (m.id === inv.id
        ? {
            ...saved,
            line_ids: saved.line_ids.map((l) => (l.invoice_sources
              ? { ...l, invoice_sources: l.invoice_sources.map(({ deferred_account_id: _drop, ...rest }) => rest) }
              : l)),
          }
        : m)),
      'account.deferral': [],
    },
  };
  const legacyResult = createInvoiceDeferrals(legacyDb, read(legacyDb, 'account.move', inv.id));
  const fallbackSched = search(legacyResult, 'account.deferral').find((s) => s.source_move_id === inv.id);
  assert.equal(fallbackSched.deferred_account_id, env.defRevId);
});

test('Finding 5: deferral dates are rejected on bill lines whose account creates draft or validated assets', () => {
  let db = seed();
  const accounts = assetAccounts(db);
  const model = create(db, 'account.asset.model', {
    name: 'Server Asset Model',
    method: 'linear',
    method_number: 3,
    method_period: '12',
    account_depreciation_id: accounts.account_depreciation_id,
    account_depreciation_expense_id: accounts.account_depreciation_expense_id,
  });
  db = model.db;

  for (const mode of ['draft', 'validate']) {
    const acc = create(db, 'account.account', {
      name: `Fixed Asset (${mode})`,
      code: mode === 'draft' ? '159101' : '159102',
      account_type: 'asset_fixed',
      asset_model_id: model.id,
      create_asset: mode,
    });
    db = acc.db;

    const bill = create(db, 'account.move', {
      move_type: 'in_invoice',
      partner_id: 2,
      invoice_date: '2026-01-10',
      invoice_line_ids: [{
        name: 'Asset with deferral dates',
        qty: 1,
        price_unit: 1000,
        tax: 0,
        account_id: acc.id,
        deferred_start_date: '2026-01-01',
        deferred_end_date: '2026-12-31',
      }],
    });
    assert.throws(() => postMove(bill.db, bill.id), /creates assets/i);
    assert.throws(
      () => applyDiff(bill.db, diffDb(bill.db, {
        ...bill.db,
        records: {
          ...bill.db.records,
          'account.move': bill.db.records['account.move'].map((m) => (m.id === bill.id ? { ...m, state: 'posted', name: 'BILL/2026/999' } : m)),
        },
      }), { isAdmin: true }),
      /creates assets/i,
    );
    assert.equal(search(bill.db, 'account.asset').filter((a) => a.bill_id === bill.id).length, 0);
  }
});

test('Finding 6: general-only mandatory analytic plan and defaults do not block or alter deferred bills locally or on sync', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  let db = write(env.db, 'res.company', env.companyId, {
    generate_deferred_expense_entries_method: 'manual',
  });

  const plan = create(db, 'account.analytic.plan', {
    name: 'General Only Mandatory Plan',
    company_id: env.companyId,
    default_applicability: 'optional',
    applicability_ids: [
      { business_domain: 'general', account_prefix: '600', applicability: 'mandatory', company_id: env.companyId },
    ],
  });
  db = plan.db;
  const analyticAcc = create(db, 'account.analytic.account', {
    name: 'General Cost Center',
    code: 'GCC',
    plan_id: plan.id,
    company_id: env.companyId,
  });
  db = analyticAcc.db;

  // Add an analytic distribution model for the expense prefix to ensure opening deferral does NOT pick up unrelated defaults
  const distModel = create(db, 'account.analytic.distribution.model', {
    company_id: env.companyId,
    account_prefix: '600',
    analytic_distribution: { [analyticAcc.id]: 100 },
  });
  db = distModel.db;

  // Bill line explicitly has empty analytic distribution (allowed under bill domain)
  const bill = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: env.companyId,
    journal_id: env.billJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Prepaid Software',
      qty: 1,
      price_unit: 600,
      tax: 0,
      account_id: env.expenseId,
      analytic_distribution: {},
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    }],
  });
  db = bill.db;
  const postedLocal = postMove(db, bill.id);
  const synced = applyDiff(db, diffDb(db, postedLocal), { isAdmin: true });

  const sched = search(synced, 'account.deferral').find((s) => s.source_move_id === bill.id);
  assert.ok(sched);
  const defMove = read(synced, 'account.move', sched.deferral_move_id);
  assert.equal(defMove.state, 'posted');
  assert.equal(defMove.system_generated, true);
  assert.deepEqual(defMove.line_ids.find((l) => l.account_id === env.expenseId)?.analytic_distribution ?? {}, {});

  // Resetting under on_validation mode also succeeds under the general-only mandatory plan
  let dbOnVal = write(synced, 'res.company', env.companyId, {
    generate_deferred_expense_entries_method: 'on_validation',
  });
  const bill2 = create(dbOnVal, 'account.move', {
    move_type: 'in_invoice',
    company_id: env.companyId,
    journal_id: env.billJournalId,
    partner_id: env.partnerId,
    invoice_date: '2026-01-10',
    invoice_line_ids: [{
      name: 'Prepaid Support',
      qty: 1,
      price_unit: 600,
      tax: 0,
      account_id: env.expenseId,
      analytic_distribution: {},
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    }],
  });
  const postedOnVal = postMove(bill2.db, bill2.id);
  const syncedOnVal = applyDiff(bill2.db, diffDb(bill2.db, postedOnVal), { isAdmin: true });
  const resetOnVal = resetMove(syncedOnVal, bill2.id).db;
  const syncedResetOnVal = applyDiff(syncedOnVal, diffDb(syncedOnVal, resetOnVal), { isAdmin: true });
  assert.equal(read(syncedResetOnVal, 'account.move', bill2.id).state, 'draft');
});

test('Finding 7: mixed ordinary and deferred lines rounded to zero company units post cleanly in both orders and handle linked credits', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-02-15T12:00:00Z') });
  const env = setupOdooParityCompany();
  const fx = create(env.db, 'res.currency', {
    name: 'TINY',
    symbol: 'T',
    rounding: 0.01,
    rate_ids: [{ date: '2026-01-01', rate: 3 }],
  });

  const makeLines = (deferredFirst) => {
    const ordinary = { name: 'Ordinary 0.02', qty: 1, price_unit: 0.02, tax_id: 0, account_id: env.incomeId };
    const deferred = {
      name: 'Deferred 0.02',
      qty: 1,
      price_unit: 0.02,
      tax_id: 0,
      account_id: env.incomeId,
      deferred_start_date: '2026-01-01',
      deferred_end_date: '2026-06-30',
    };
    return deferredFirst ? [deferred, ordinary] : [ordinary, deferred];
  };

  // Order 1: ordinary first (gets the 0.01 cent), deferred second (gets 0.00 company units)
  const inv1 = create(fx.db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    currency_id: fx.id,
    invoice_date: '2026-01-10',
    invoice_line_ids: makeLines(false),
  });
  let db1 = postMove(inv1.db, inv1.id);
  assert.equal(search(db1, 'account.deferral').filter((s) => s.source_move_id === inv1.id).length, 0);
  assert.equal(search(db1, 'account.move').filter((m) => m.deferred_source_move_id === inv1.id).length, 0);

  // Subsequent linked credit note crediting ONLY the rounded-to-zero deferred line posts cleanly and keeps deferred revenue 0
  const inv1Saved = read(db1, 'account.move', inv1.id);
  const cn1 = creditNote(db1, inv1Saved, { date: '2026-01-20' });
  const cn1Id = cn1.credit_note_id ?? cn1.id;
  const cn1Draft = read(cn1.db, 'account.move', cn1Id);
  db1 = write(cn1.db, 'account.move', cn1Id, {
    journal_id: env.saleJournalId,
    invoice_line_ids: [cn1Draft.invoice_line_ids[1]],
  });
  db1 = postMove(db1, cn1Id);
  assert.equal(search(db1, 'account.move').filter((m) => m.deferred_source_move_id === cn1Id).length, 0);
  assert.equal(balance(journalItems(db1, { company_id: env.companyId }), env.defRevId), 0);

  // Order 2: deferred first (gets 0.01 cent), ordinary second (gets 0.00)
  const inv2 = create(fx.db, 'account.move', {
    move_type: 'out_invoice',
    company_id: env.companyId,
    journal_id: env.saleJournalId,
    partner_id: env.partnerId,
    currency_id: fx.id,
    invoice_date: '2026-01-10',
    invoice_line_ids: makeLines(true),
  });
  let db2 = postMove(inv2.db, inv2.id);
  const sched2 = search(db2, 'account.deferral').find((s) => s.source_move_id === inv2.id);
  assert.ok(sched2);
  assert.equal(sched2.amount, 0.01);

  const inv2Saved = read(db2, 'account.move', inv2.id);
  const cn2 = creditNote(db2, inv2Saved, { date: '2026-01-20' });
  const cn2Id = cn2.credit_note_id ?? cn2.id;
  const cn2Draft = read(cn2.db, 'account.move', cn2Id);
  db2 = write(cn2.db, 'account.move', cn2Id, {
    journal_id: env.saleJournalId,
    invoice_line_ids: [cn2Draft.invoice_line_ids[0]],
  });
  db2 = postMove(db2, cn2Id);
  assert.equal(read(db2, 'account.deferral', sched2.id).state, 'cancel');
  assert.equal(balance(journalItems(db2, { company_id: env.companyId }), env.defRevId), 0);
  assert.equal(balance(journalItems(db2, { company_id: env.companyId }), env.incomeId), 0);
});
