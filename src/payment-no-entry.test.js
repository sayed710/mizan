import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { agedBalance } from './models/finance.js';
import { cashflowAnalysis, partnerLedger } from './models/reports.js';
import { payMove, postMove, registerPayment } from './models/accounting.js';
import { candidates, eligiblePayments, matchPayment, reconcileWith, unreconcile } from './models/bank.js';
import { cancelPayment, markAsSent, postPayment, registerPayments, resetPaymentToDraft, reversePayment } from './models/pay.js';
import { createCompany } from './models/company.js';
import { isNoEntryPayment, outstandingAccount } from './models/ledger.js';

const LINE = 'account.bank.statement.line';
const BANK = 3;
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;
const enable = (db, company = 1) => write(db, 'res.company', company, { payments_without_entry: true });
const forge = (db, model, id, patch) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...patch } : r)) } });

/** A posted open document: a customer invoice by default. */
function document(db, { type = 'out_invoice', amount = 1000, company = 1, partner = 3, currency, date = '2026-01-01' } = {}) {
  const made = create(db, 'account.move', {
    move_type: type, partner_id: partner, invoice_date: date, company_id: company, ...(currency ? { currency_id: currency } : {}),
    invoice_line_ids: [{ qty: 1, price_unit: amount, tax: 0 }],
  });
  return { db: postMove(made.db, made.id), id: made.id };
}

/** Register a payment the way the Confirm button of a draft payment does. */
function pay(db, inv, { amount, date = '2026-01-02', journal = BANK, company = 1, currency } = {}) {
  const doc = read(db, 'account.move', inv);
  const outbound = ['in_invoice', 'out_refund'].includes(doc.move_type);
  const draft = create(db, 'account.payment', {
    invoice_id: inv, partner_id: doc.partner_id, company_id: company, journal_id: journal,
    payment_type: outbound ? 'outbound' : 'inbound', partner_type: ['in_invoice', 'in_refund'].includes(doc.move_type) ? 'supplier' : 'customer',
    amount: amount ?? doc.amount_residual, date, ...(currency ? { currency_id: currency } : {}),
  });
  return { db: run(draft.db, 'account.payment', draft.id, 'Confirm'), id: draft.id };
}

const statementLine = (db, { amount, date = '2026-01-03', journal = BANK, partner = 3, company = 1 } = {}) => {
  const made = create(db, LINE, { journal_id: journal, date, payment_ref: 'bank', amount, partner_id: partner, company_id: company });
  return { db: made.db, id: made.id };
};

const lineOf = (db, id) => read(db, LINE, id);
const sumLines = (entry, accountId, side) => (entry.line_ids ?? []).filter((l) => l.account_id === accountId).reduce((s, l) => s + (Number(l[side]) || 0), 0);

test('MEASURED Odoo 20: 1000 invoice, payment without entry, bank match settles it', () => {
  let db = enable(seed());
  const company = read(db, 'res.company', 1);
  const bankJournal = read(db, 'account.journal', BANK);
  assert.equal(company.outstanding_receipts_account_id, null);
  assert.equal(outstandingAccount(db, bankJournal, 1, true, null), null);

  const inv = document(db);
  db = inv.db;
  const paid = pay(db, inv.id, { amount: 1000 });
  db = paid.db;
  const payment = read(db, 'account.payment', paid.id);
  assert.equal(payment.state, 'posted');
  assert.equal(payment.move_id, null);
  assert.equal(payment.outstanding_account_id, null);
  assert.equal(payment.display_state, 'posted');
  assert.equal(payment.is_reconciled, false);
  assert.equal(payment.invoice_id, inv.id);
  assert.equal(isNoEntryPayment(payment), true);
  let invoice = read(db, 'account.move', inv.id);
  assert.equal(invoice.payment_state, 'in_payment');
  assert.equal(invoice.status_in_payment, 'in_payment');
  assert.equal(invoice.amount_residual, 1000);
  assert.deepEqual(invoice.matched_payment_ids, [paid.id]);
  assert.equal(search(db, 'account.move').filter((m) => m.move_type === 'entry' && (m.ref ?? '').includes(payment.name)).length, 0);

  const stmt = statementLine(db, { amount: 1000 });
  db = stmt.db;
  const bankAccount = bankJournal.default_account_id;
  const suspense = company.account_journal_suspense_account_id;
  let line = lineOf(db, stmt.id);
  const suspenseEntry = read(db, 'account.move', line.bank_move_id);
  assert.equal(sumLines(suspenseEntry, bankAccount, 'debit'), 1000);
  assert.equal(sumLines(suspenseEntry, suspense, 'credit'), 1000);
  assert.equal(line.state, 'to_check');

  assert.ok(candidates(db, line).some((m) => m.id === inv.id), 'the invoice is offered');
  assert.deepEqual(eligiblePayments(db, line).filter((p) => p.id === paid.id).map((p) => p.id), [paid.id], 'the payment itself is offered');

  db = reconcileWith(db, line, inv.id);
  line = lineOf(db, stmt.id);
  const bankEntry = read(db, 'account.move', line.bank_move_id);
  assert.equal(line.state, 'reconciled');
  assert.equal(sumLines(bankEntry, bankAccount, 'debit'), 1000);
  assert.equal(sumLines(bankEntry, invoice.counterpart_account_id ?? read(db, 'account.move', inv.id).line_ids.find((l) => l.debit > 0).account_id, 'credit'), 1000);
  assert.equal(sumLines(bankEntry, suspense, 'credit'), 0);
  invoice = read(db, 'account.move', inv.id);
  assert.equal(invoice.payment_state, 'paid');
  assert.equal(invoice.amount_residual, 0);
  const matched = read(db, 'account.payment', paid.id);
  assert.equal(matched.display_state, 'reconciled');
  assert.equal(matched.is_reconciled, true);
  assert.equal(matched.move_id, null);
  assert.equal(matched.state, 'posted');
});

test('without the company setting or with an outstanding account the payment is booked as before', () => {
  let db = seed();
  const inv = document(db);
  const direct = pay(inv.db, inv.id, { amount: 1000 });
  assert.ok(read(direct.db, 'account.payment', direct.id).move_id, 'seed company without the setting books to the bank');

  const outstanding = search(db, 'account.account').find((a) => a.code === '101402');
  const configured = write(enable(db), 'res.company', 1, { outstanding_receipts_account_id: outstanding.id });
  const inv2 = document(configured);
  const withOutstanding = pay(inv2.db, inv2.id, { amount: 1000 });
  const p = read(withOutstanding.db, 'account.payment', withOutstanding.id);
  assert.ok(p.move_id);
  assert.equal(p.outstanding_account_id, outstanding.id);
  assert.equal(read(withOutstanding.db, 'account.move', inv2.id).amount_residual, 0);
  assert.equal(read(withOutstanding.db, 'account.move', inv2.id).matched_payment_ids.length, 0);
});

test('partial payment keeps the document in payment; the bank line settles only its amount', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 400 });
  db = paid.db;
  let invoice = read(db, 'account.move', inv.id);
  assert.equal(invoice.payment_state, 'in_payment');
  assert.equal(invoice.amount_residual, 1000);
  assert.equal(models['account.move'].form.ribbon(invoice, db), 'In Payment');
  const stmt = statementLine(db, { amount: 400 });
  db = matchPayment(stmt.db, { ...lineOf(stmt.db, stmt.id), payment_id: paid.id }).db;
  invoice = read(db, 'account.move', inv.id);
  assert.equal(invoice.amount_residual, 600);
  assert.equal(invoice.payment_state, 'partial');
  assert.equal(models['account.move'].form.ribbon(invoice, db), 'Partial');
  assert.equal(read(db, 'account.payment', paid.id).display_state, 'reconciled');
  assert.equal(lineOf(db, stmt.id).state, 'reconciled');
  assert.throws(() => pay(db, inv.id, { amount: 700 }), /exceed|amount/i);
});

test('a second payment is refused while the first one waits for the bank', () => {
  let db = enable(seed());
  const inv = document(db);
  db = pay(inv.db, inv.id, { amount: 400 }).db;
  assert.throws(() => pay(db, inv.id, { amount: 300 }), /waiting|Match the payments/i);
  assert.throws(() => registerPayments(db, [inv.id], { date: '2026-01-04', journal_id: BANK }), /waiting for the bank/);
});

test('a bank line smaller than the payment settles the document but leaves the payment waiting', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 400 });
  const stmt = statementLine(paid.db, { amount: 300 });
  db = reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), inv.id);
  assert.equal(read(db, 'account.move', inv.id).amount_residual, 700);
  assert.equal(read(db, 'account.move', inv.id).payment_state, 'in_payment');
  assert.equal(read(db, 'account.payment', paid.id).display_state, 'posted');
});

test('vendor bill: an outbound payment without entry is settled by the negative bank line', () => {
  let db = enable(seed());
  const bill = document(db, { type: 'in_invoice', amount: 600 });
  const paid = pay(bill.db, bill.id, { amount: 600 });
  db = paid.db;
  const payment = read(db, 'account.payment', paid.id);
  assert.equal(payment.payment_type, 'outbound');
  assert.equal(payment.move_id, null);
  assert.equal(read(db, 'account.move', bill.id).payment_state, 'in_payment');
  const stmt = statementLine(db, { amount: -600 });
  db = reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), bill.id);
  assert.equal(read(db, 'account.move', bill.id).payment_state, 'paid');
  assert.equal(read(db, 'account.payment', paid.id).display_state, 'reconciled');
  const wrongDirection = statementLine(enable(seed()), { amount: 600 });
  assert.equal(eligiblePayments(wrongDirection.db, lineOf(wrongDirection.db, wrongDirection.id)).length, eligiblePayments(seed(), { ...lineOf(wrongDirection.db, wrongDirection.id) }).length);
});

test('customer refund: money paid out settles the credit note', () => {
  let db = enable(seed());
  const refund = document(db, { type: 'out_refund', amount: 250 });
  const paid = pay(refund.db, refund.id, { amount: 250 });
  db = paid.db;
  assert.equal(read(db, 'account.payment', paid.id).payment_type, 'outbound');
  assert.equal(read(db, 'account.move', refund.id).payment_state, 'in_payment');
  const stmt = statementLine(db, { amount: -250 });
  const line = lineOf(stmt.db, stmt.id);
  assert.deepEqual(eligiblePayments(stmt.db, line).filter((p) => p.id === paid.id).map((p) => p.id), [paid.id]);
  db = matchPayment(stmt.db, { ...line, payment_id: paid.id }).db;
  assert.equal(read(db, 'account.move', refund.id).payment_state, 'paid');
  assert.equal(read(db, 'account.payment', paid.id).display_state, 'reconciled');
});

test('matching the payment itself settles its document and the payment is reconciled', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  const stmt = statementLine(paid.db, { amount: 1000 });
  db = matchPayment(stmt.db, { ...lineOf(stmt.db, stmt.id), payment_id: paid.id }).db;
  assert.equal(read(db, 'account.move', inv.id).payment_state, 'paid');
  assert.equal(read(db, 'account.payment', paid.id).display_state, 'reconciled');
  const again = statementLine(db, { amount: 1000 });
  assert.equal(eligiblePayments(again.db, lineOf(again.db, again.id)).some((p) => p.id === paid.id), false);
});

test('the payment picked on the bank transaction form and saved there is matched through the Match Payment button', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  const stmt = statementLine(paid.db, { amount: 1000 });
  const picked = write(stmt.db, LINE, stmt.id, { payment_id: paid.id });
  db = run(picked, LINE, stmt.id, 'Match Payment');
  assert.equal(read(db, 'account.move', inv.id).payment_state, 'paid');
  assert.equal(lineOf(db, stmt.id).state, 'reconciled');
  assert.equal(read(db, 'account.payment', paid.id).display_state, 'reconciled');
  const server = applyDiff(picked, diffDb(picked, db), { isAdmin: true });
  assert.equal(lineOf(server, stmt.id).state, 'reconciled');
  const undone = unreconcile(db, lineOf(db, stmt.id)).db;
  assert.equal(read(undone, 'account.move', inv.id).payment_state, 'in_payment');
});

test('cancel and reset to draft remove the link and reopen the document', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 400 });
  const reset = resetPaymentToDraft(paid.db, paid.id);
  let payment = read(reset, 'account.payment', paid.id);
  assert.equal(payment.state, 'draft');
  assert.equal(payment.move_id, null);
  let invoice = read(reset, 'account.move', inv.id);
  assert.equal(invoice.payment_state, 'not_paid');
  assert.deepEqual(invoice.matched_payment_ids, []);

  const sent = markAsSent(paid.db, paid.id);
  const cancelled = cancelPayment(sent, paid.id);
  payment = read(cancelled, 'account.payment', paid.id);
  assert.equal(payment.state, 'cancel');
  invoice = read(cancelled, 'account.move', inv.id);
  assert.equal(invoice.payment_state, 'not_paid');
  assert.equal(invoice.amount_residual, 1000);

  const again = run(reset, 'account.payment', paid.id, 'Confirm');
  assert.equal(read(again, 'account.move', inv.id).payment_state, 'in_payment');
});

test('a no-entry payment cannot be reversed, reset or cancelled once the bank matched it', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  assert.throws(() => reversePayment(paid.db, read(paid.db, 'account.payment', paid.id)), /nothing to reverse/);
  const stmt = statementLine(paid.db, { amount: 1000 });
  db = reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), inv.id);
  assert.throws(() => resetPaymentToDraft(db, paid.id), /reconciled bank transaction/);
  assert.throws(() => cancelPayment(markAsSent(paid.db, paid.id), paid.id) && cancelPayment(db, paid.id), /sent|cancelled/);
});

test('the document of a waiting payment cannot be reset to draft', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  assert.throws(() => write(paid.db, 'account.move', inv.id, { state: 'draft' }), /Cancel or reset the payments registered without a journal entry/);
  const released = resetPaymentToDraft(paid.db, paid.id);
  assert.doesNotThrow(() => write(released, 'account.move', inv.id, { state: 'draft' }));
});

test('undoing the bank match puts the document back in payment and the payment back to paid', () => {
  let db = enable(seed());
  const inv = document(db);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  const stmt = statementLine(paid.db, { amount: 1000 });
  db = reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), inv.id);
  db = unreconcile(db, lineOf(db, stmt.id)).db;
  const invoice = read(db, 'account.move', inv.id);
  assert.equal(invoice.amount_residual, 1000);
  assert.equal(invoice.payment_state, 'in_payment');
  const payment = read(db, 'account.payment', paid.id);
  assert.equal(payment.display_state, 'posted');
  assert.equal(payment.is_reconciled, false);
  assert.equal(lineOf(db, stmt.id).state, 'to_check');
  assert.deepEqual(lineOf(db, stmt.id).allocations, []);
});

test('Register Payment wizard action and multi-document registration give each document its own payment', () => {
  let db = enable(seed());
  const a = document(db, { amount: 300 });
  const b = document(a.db, { amount: 500 });
  db = registerPayments(b.db, [a.id, b.id], { date: '2026-01-04', journal_id: BANK }).db;
  const payments = search(db, 'account.payment').filter((p) => [a.id, b.id].includes(p.invoice_id));
  assert.equal(payments.length, 2);
  assert.ok(payments.every((p) => p.move_id == null && p.state === 'posted'));
  assert.deepEqual(payments.map((p) => p.amount).sort(), [300, 500]);
  assert.equal(read(db, 'account.move', a.id).payment_state, 'in_payment');
  assert.equal(read(db, 'account.move', b.id).payment_state, 'in_payment');

  const single = document(db, { amount: 120 });
  const viaWizard = registerPayment(single.db, read(single.db, 'account.move', single.id), { amount: '120', date: '2026-01-05', journal_id: BANK, payment_method_line_id: 1 }).db;
  assert.equal(read(viaWizard, 'account.move', single.id).payment_state, 'in_payment');
  assert.equal(read(viaWizard, 'account.move', single.id).matched_payment_ids.length, 1);
});

test('multi-company: each company follows its own setting, journals and outstanding accounts', () => {
  const base = seed();
  const branch = createCompany(base, { name: 'Branch', chart_template: 'eg', currency_id: base.records['res.company'][0].currency_id });
  let db = branch.db;
  const branchCompany = read(db, 'res.company', branch.id);
  assert.ok(branchCompany.outstanding_receipts_account_id, 'a chart company comes with outstanding accounts');
  const branchBank = search(db, 'account.journal').find((j) => j.company_id === branch.id && j.type === 'bank');

  // Main company opts in (no outstanding accounts); the branch opts in but keeps its outstanding account.
  db = enable(enable(db, 1), branch.id);
  const mainDoc = document(db);
  const mainPay = pay(mainDoc.db, mainDoc.id, { amount: 1000 });
  assert.equal(read(mainPay.db, 'account.payment', mainPay.id).move_id, null);

  const branchDoc = document(mainPay.db, { company: branch.id });
  const branchPay = pay(branchDoc.db, branchDoc.id, { amount: 1000, company: branch.id, journal: branchBank.id });
  const bp = read(branchPay.db, 'account.payment', branchPay.id);
  assert.ok(bp.move_id, 'an outstanding account resolves, so the payment is booked as usual');
  assert.equal(bp.outstanding_account_id, branchCompany.outstanding_receipts_account_id);

  // The branch drops its outstanding account: its payments now wait for the bank, with the branch journals.
  const cleared = write(write(branchPay.db, 'res.company', branch.id, { outstanding_receipts_account_id: null, outstanding_payments_account_id: null }), 'res.company', branch.id, {});
  const branchDoc2 = document(cleared, { company: branch.id });
  const branchPay2 = pay(branchDoc2.db, branchDoc2.id, { amount: 1000, company: branch.id, journal: branchBank.id });
  const bp2 = read(branchPay2.db, 'account.payment', branchPay2.id);
  assert.equal(bp2.move_id, null);
  assert.equal(bp2.company_id, branch.id);
  // The main company's bank line cannot offer a branch payment or settle a branch document.
  const stmt = statementLine(branchPay2.db, { amount: 1000 });
  assert.equal(eligiblePayments(stmt.db, lineOf(stmt.db, stmt.id)).some((p) => p.id === branchPay2.id), false);
  assert.throws(() => reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), branchDoc2.id), /another company/);
  // The branch statement settles it.
  const branchStmt = statementLine(branchPay2.db, { amount: 1000, journal: branchBank.id, company: branch.id });
  const settled = matchPayment(branchStmt.db, { ...lineOf(branchStmt.db, branchStmt.id), payment_id: branchPay2.id }).db;
  assert.equal(read(settled, 'account.move', branchDoc2.id).payment_state, 'paid');
  assert.equal(read(settled, 'account.payment', branchPay2.id).display_state, 'reconciled');
});

function foreignSetup() {
  let db = seed();
  const find = (name) => search(db, 'res.currency').find((c) => c.name === name);
  let egp = find('EGP');
  if (!egp) {
    const made = create(db, 'res.currency', { name: 'EGP', full_name: 'EGP', symbol: 'EGP', active: true, rounding: 0.01 });
    db = made.db;
    egp = read(db, 'res.currency', made.id);
  } else if (egp.active === false) db = write(db, 'res.currency', egp.id, { active: true });
  const usd = find('USD');
  if (usd.active === false) db = write(db, 'res.currency', usd.id, { active: true });
  db = write(db, 'res.currency', egp.id, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }, { date: '2026-02-01', rate: 48, company_id: null }] });
  const res = createCompany(db, { name: 'FX Co', chart_template: 'eg', currency_id: egp.id });
  db = write(res.db, 'res.company', res.id, { outstanding_receipts_account_id: null, outstanding_payments_account_id: null, payments_without_entry: true });
  const bank = search(db, 'account.journal').find((j) => j.company_id === res.id && j.type === 'bank');
  const partner = create(db, 'res.partner', { name: 'FX Partner', is_company: true });
  return { db: partner.db, partner: partner.id, co: res.id, bank, usd: usd.id, egp: egp.id };
}

test('foreign currency: the payment keeps its amount and currency; the bank match books the exchange difference', () => {
  const ctx = foreignSetup();
  const inv = document(ctx.db, { company: ctx.co, partner: ctx.partner, currency: ctx.usd, amount: 1000, date: '2026-01-16' });
  const paid = pay(inv.db, inv.id, { amount: 1000, company: ctx.co, journal: ctx.bank.id, currency: ctx.usd, date: '2026-02-10' });
  const payment = read(paid.db, 'account.payment', paid.id);
  assert.equal(payment.move_id, null);
  assert.equal(payment.currency_id, ctx.usd);
  assert.equal(payment.amount, 1000);
  assert.equal(read(paid.db, 'account.move', inv.id).payment_state, 'in_payment');
  assert.equal(read(paid.db, 'account.move', inv.id).amount_residual, 1000);

  const stmt = statementLine(paid.db, { amount: 48000, date: '2026-02-10', journal: ctx.bank.id, company: ctx.co, partner: ctx.partner });
  const db = reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), inv.id);
  assert.equal(read(db, 'account.move', inv.id).payment_state, 'paid');
  const matched = read(db, 'account.payment', paid.id);
  assert.equal(matched.display_state, 'reconciled');
  assert.equal(matched.currency_id, ctx.usd);
  assert.equal(matched.amount, 1000);
  const bankEntry = read(db, 'account.move', lineOf(db, stmt.id).bank_move_id);
  const company = read(db, 'res.company', ctx.co);
  const exchange = [company.income_currency_exchange_account_id, company.expense_currency_exchange_account_id];
  assert.equal(bankEntry.line_ids.filter((l) => exchange.includes(l.account_id)).reduce((s, l) => s + l.debit - l.credit, 0), 2000);
});

test('reports do not count a payment without entry as a ledger amount', () => {
  let db = enable(seed());
  const inv = document(db, { amount: 1000, date: '2026-01-01' });
  const before = {
    aged: agedBalance(inv.db, 'receivable', '2026-03-01', 1),
    ledger: partnerLedger(inv.db, { from: '2026-01-01', to: '2026-12-31', company_id: 1 }),
    flow: cashflowAnalysis(inv.db, { from: '2026-01-01', to: '2026-12-31', company_id: 1 }),
  };
  const paid = pay(inv.db, inv.id, { amount: 1000, date: '2026-01-05' });
  db = paid.db;
  const after = {
    aged: agedBalance(db, 'receivable', '2026-03-01', 1),
    ledger: partnerLedger(db, { from: '2026-01-01', to: '2026-12-31', company_id: 1 }),
    flow: cashflowAnalysis(db, { from: '2026-01-01', to: '2026-12-31', company_id: 1 }),
  };
  assert.deepEqual(after.aged, before.aged, 'the receivable stays open until the bank matches');
  assert.deepEqual(after.ledger, before.ledger);
  assert.deepEqual(after.flow, before.flow);
  const stmt = statementLine(db, { amount: 1000, date: '2026-01-06' });
  db = reconcileWith(stmt.db, lineOf(stmt.db, stmt.id), inv.id);
  assert.notDeepEqual(agedBalance(db, 'receivable', '2026-03-01', 1), before.aged, 'the match closes the receivable');
});

test('direct writes cannot raise a waiting payment above the amount due or give it an account, under a lock date too', () => {
  const base = enable(seed());
  const inv = document(base);
  const paid = pay(inv.db, inv.id, { amount: 600 });
  const account = search(paid.db, 'account.account').find((a) => a.code === '101402');
  assert.throws(() => write(paid.db, 'account.payment', paid.id, { amount: 5000 }), /cannot exceed the amount due/);
  assert.throws(() => write(paid.db, 'account.payment', paid.id, { destination_account_id: account.id }), /cannot withhold, keep a credit or name an account/);
  assert.equal(read(write(paid.db, 'account.payment', paid.id, { amount: 1000 }), 'account.payment', paid.id).amount, 1000, 'up to the amount due stays editable');
  assert.equal(read(write(paid.db, 'account.payment', paid.id, { memo: 'note' }), 'account.payment', paid.id).memo, 'note');
  const locked = write(paid.db, 'res.company', 1, { lock_date: '2026-01-31' });
  assert.throws(() => write(locked, 'account.payment', paid.id, { destination_account_id: account.id }), /cannot withhold, keep a credit or name an account/);
  const line = statementLine(paid.db, { amount: 600 });
  const matched = reconcileWith(line.db, lineOf(line.db, line.id), inv.id);
  assert.throws(() => write(matched, 'account.payment', paid.id, { destination_account_id: account.id }), /cannot withhold, keep a credit or name an account/);
  assert.equal(read(matched, 'account.payment', paid.id).display_state, 'reconciled', 'posting and the bank match still go through the write guard');
});

// --- Sync: the server re-derives everything and never trusts the client -------------------------------------------

test('sync accepts a genuine payment without entry and its bank match', () => {
  const base = enable(seed());
  const inv = document(base);
  const draft = create(inv.db, 'account.payment', { invoice_id: inv.id, partner_id: 3, payment_type: 'inbound', partner_type: 'customer', amount: 1000, date: '2026-01-02', journal_id: BANK });
  const posted = run(draft.db, 'account.payment', draft.id, 'Confirm');
  const synced = applyDiff(draft.db, diffDb(draft.db, posted), { isAdmin: true });
  assert.equal(read(synced.db ?? synced, 'account.payment', draft.id).state, 'posted');
  const withLine = statementLine(posted, { amount: 1000 });
  const matched = reconcileWith(withLine.db, lineOf(withLine.db, withLine.id), inv.id);
  const server = applyDiff(withLine.db, diffDb(withLine.db, matched), { isAdmin: true });
  const serverDb = server.db ?? server;
  assert.deepEqual(lineOf(serverDb, withLine.id).allocations[0].no_entry_payment_ids, [draft.id], 'the server keeps the payment coverage');
  assert.equal(read(serverDb, 'account.payment', draft.id).display_state, 'reconciled');
  assert.equal(read(serverDb, 'account.move', inv.id).payment_state, 'paid');
});

test('sync refuses a payment without entry when an outstanding account resolves for it', () => {
  const outstanding = search(seed(), 'account.account').find((a) => a.code === '101402');
  const base = write(enable(seed()), 'res.company', 1, { outstanding_receipts_account_id: outstanding.id });
  const inv = document(base);
  const draft = create(inv.db, 'account.payment', { invoice_id: inv.id, partner_id: 3, payment_type: 'inbound', partner_type: 'customer', amount: 1000, date: '2026-01-02', journal_id: BANK });
  const forged = forge(draft.db, 'account.payment', draft.id, { state: 'posted', move_id: null, outstanding_account_id: null, name: 'PBNK1/2026/00099' });
  assert.throws(() => applyDiff(draft.db, diffDb(draft.db, forged), { isAdmin: true }), /posted journal entry/);
});

test('sync refuses a payment without entry when the company did not enable it, or that withholds or keeps a credit', () => {
  const base = seed();
  const inv = document(base);
  const draft = create(inv.db, 'account.payment', { invoice_id: inv.id, partner_id: 3, payment_type: 'inbound', partner_type: 'customer', amount: 1000, date: '2026-01-02', journal_id: BANK });
  const forged = forge(draft.db, 'account.payment', draft.id, { state: 'posted', move_id: null, name: 'PBNK1/2026/00099' });
  assert.throws(() => applyDiff(draft.db, diffDb(draft.db, forged), { isAdmin: true }), /posted journal entry/);

  const enabled = enable(draft.db);
  for (const patch of [{ unapplied: 50 }, { withhold: 'withhold_pay' }, { destination_account_id: 5 }]) {
    const bad = forge(enabled, 'account.payment', draft.id, { state: 'posted', move_id: null, name: 'PBNK1/2026/00099', ...patch });
    assert.throws(() => applyDiff(enabled, diffDb(enabled, bad), { isAdmin: true }), /cannot withhold|journal entry|withhold/i, JSON.stringify(patch));
  }
  const tooMuch = forge(enabled, 'account.payment', draft.id, { state: 'posted', move_id: null, name: 'PBNK1/2026/00099', amount: 5000 });
  assert.throws(() => applyDiff(enabled, diffDb(enabled, tooMuch), { isAdmin: true }), /cannot exceed the amount due/);
});

test('sync refuses to switch the company setting from a non-admin client', () => {
  const base = seed();
  const forged = enable(base);
  assert.throws(() => applyDiff(base, diffDb(base, forged), { isAdmin: false }));
  assert.doesNotThrow(() => applyDiff(base, diffDb(base, forged), { isAdmin: true }));
});

test('sync refuses an invoice marked paid without a bank match', () => {
  const base = enable(seed());
  const inv = document(base);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  const forged = forge(paid.db, 'account.move', inv.id, { amount_paid: 1000, payments: [{ id: 1, date: '2026-01-02', amount: 1000, move_id: null, company_amount: 1000 }] });
  assert.throws(() => applyDiff(paid.db, diffDb(paid.db, forged), { isAdmin: true }));
  const justPaid = forge(paid.db, 'account.move', inv.id, { amount_paid: 1000 });
  assert.throws(() => applyDiff(paid.db, diffDb(paid.db, justPaid), { isAdmin: true }), /recorded payments/);
});

test('sync refuses forged matched links on a statement line and on a payment', () => {
  const base = enable(seed());
  const other = document(base, { partner: 4, amount: 700 });
  const inv = document(other.db);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  const stmt = statementLine(paid.db, { amount: 1000 });
  const db = stmt.db;
  const genuine = reconcileWith(db, lineOf(db, stmt.id), inv.id);
  const line = lineOf(genuine, stmt.id);
  assert.deepEqual(line.allocations[0].no_entry_payment_ids, [paid.id]);

  // A reconciled line that names a payment while its allocation settled another document.
  const wrongDoc = document(db, { amount: 1000 });
  const otherPay = pay(wrongDoc.db, wrongDoc.id, { amount: 1000 });
  const stmt2 = statementLine(otherPay.db, { amount: 1000 });
  const settledOther = reconcileWith(stmt2.db, lineOf(stmt2.db, stmt2.id), wrongDoc.id);
  const crossed = forge(settledOther, LINE, stmt2.id, {
    allocations: lineOf(settledOther, stmt2.id).allocations.map((a) => ({ ...a, no_entry_payment_ids: [paid.id] })),
  });
  assert.throws(() => applyDiff(stmt2.db, diffDb(stmt2.db, crossed), { isAdmin: true }), /without a journal entry of the matched document/);

  // A payment claimed by two bank lines.
  const first = genuine;
  const second = statementLine(first, { amount: 1000, date: '2026-01-04' });
  const secondDoc = document(second.db, { amount: 1000 });
  const bank = reconcileWith(secondDoc.db, lineOf(secondDoc.db, second.id), secondDoc.id);
  const doubled = forge(bank, LINE, second.id, { allocations: lineOf(bank, second.id).allocations.map((a) => ({ ...a, no_entry_payment_ids: [paid.id] })) });
  assert.throws(() => applyDiff(secondDoc.db, diffDb(secondDoc.db, doubled), { isAdmin: true }), /without a journal entry of the matched document|already matched/);

  // A payment pointed at an invoice of another partner.
  const relinked = forge(paid.db, 'account.payment', paid.id, { invoice_id: other.id });
  assert.throws(() => applyDiff(paid.db, diffDb(paid.db, relinked), { isAdmin: true }), /commercial partner|cannot be changed/);

  // A claim larger than what the bank line settled.
  const inflated = forge(genuine, LINE, stmt.id, { allocations: line.allocations.map((a) => ({ ...a, no_entry_payment_ids: [paid.id, 9999] })) });
  assert.throws(() => applyDiff(stmt.db, diffDb(stmt.db, inflated), { isAdmin: true }));
  assert.doesNotThrow(() => applyDiff(stmt.db, diffDb(stmt.db, genuine), { isAdmin: true }));
});

test('payments through postPayment of a draft record and the wizard share the same rule', () => {
  let db = enable(seed());
  const inv = document(db);
  const draft = create(inv.db, 'account.payment', { invoice_id: inv.id, partner_id: 3, payment_type: 'inbound', partner_type: 'customer', amount: 1000, date: '2026-01-02', journal_id: BANK });
  db = postPayment(draft.db, read(draft.db, 'account.payment', draft.id));
  assert.equal(read(db, 'account.payment', draft.id).move_id, null);
  const unrelated = create(db, 'account.payment', { partner_id: 3, payment_type: 'inbound', partner_type: 'customer', amount: 50, date: '2026-01-02', journal_id: BANK });
  const standalone = postPayment(unrelated.db, read(unrelated.db, 'account.payment', unrelated.id));
  assert.ok(read(standalone, 'account.payment', unrelated.id).move_id, 'a payment without a document is booked as before');
  assert.ok(payMove);
});

// --- Review findings: every route into a payment without entry is limited the same way -----------------------------

const forgePosted = (db, id, patch = {}) => forge(db, 'account.payment', id, { state: 'posted', move_id: null, name: 'PBNK1/2026/00099', ...patch });
const draftPayment = (db, inv, extra = {}) => create(db, 'account.payment', { invoice_id: inv, partner_id: 3, payment_type: 'inbound', partner_type: 'customer', amount: 1000, date: '2026-01-02', journal_id: BANK, ...extra });
const syncAdmin = (base, next) => { const r = applyDiff(base, diffDb(base, next), { isAdmin: true }); return r.db ?? r; };

test('sync limits a payment without entry in another currency to the amount due', () => {
  const ctx = foreignSetup();
  const inv = document(ctx.db, { company: ctx.co, partner: ctx.partner, currency: ctx.usd, amount: 1000, date: '2026-01-16' });
  // 1000 USD is 50 000 EGP at the January rate of 50.
  const draft = (amount) => draftPayment(inv.db, inv.id, { partner_id: ctx.partner, company_id: ctx.co, currency_id: ctx.egp, journal_id: ctx.bank.id, amount, date: '2026-01-20' });
  const over = draft(50100);
  assert.throws(() => syncAdmin(over.db, forgePosted(over.db, over.id)), /cannot exceed the amount due/);
  const exact = draft(50000);
  assert.equal(read(syncAdmin(exact.db, forgePosted(exact.db, exact.id)), 'account.payment', exact.id).state, 'posted');
});

test('sync freezes a matched payment without entry, and re-checks a changed waiting one', () => {
  const base = enable(seed());
  const inv = document(base);
  const paid = pay(inv.db, inv.id, { amount: 600 });
  assert.throws(() => syncAdmin(paid.db, forge(paid.db, 'account.payment', paid.id, { amount: 5000 })), /cannot exceed the amount due/);
  assert.equal(read(syncAdmin(paid.db, forge(paid.db, 'account.payment', paid.id, { amount: 700 })), 'account.payment', paid.id).amount, 700, 'reset to draft, edited and confirmed offline');
  const line = statementLine(paid.db, { amount: 600 });
  const matched = reconcileWith(line.db, lineOf(line.db, line.id), inv.id);
  for (const patch of [{ amount: 500 }, { date: '2026-01-01' }, { partner_id: 4 }, { payment_method_line_id: 999 }]) {
    assert.throws(() => syncAdmin(matched, forge(matched, 'account.payment', paid.id, patch)), /matched with the bank cannot be changed/, JSON.stringify(patch));
  }
});

test('sync refuses a reconciled line that links a payment without entry no allocation settled', () => {
  const base = enable(seed());
  const inv = document(base);
  const paid = pay(inv.db, inv.id, { amount: 1000 });
  const other = document(paid.db, { amount: 1000 });
  const line = statementLine(other.db, { amount: 1000 });
  const matched = reconcileWith(line.db, lineOf(line.db, line.id), other.id);
  assert.equal(lineOf(matched, line.id).state, 'reconciled');
  assert.doesNotThrow(() => syncAdmin(line.db, matched));
  for (const patch of [{ payment_id: paid.id }, { payment_ids: [paid.id] }]) {
    assert.throws(() => syncAdmin(line.db, forge(matched, LINE, line.id, patch)), /without a journal entry of the matched document/, JSON.stringify(patch));
  }
});

test('sync keeps one waiting payment per document, and accepts pay, match and pay again in one diff', () => {
  const base = enable(seed());
  const inv = document(base);
  const first = draftPayment(inv.db, inv.id, { amount: 300 });
  const second = draftPayment(first.db, inv.id, { amount: 200 });
  const both = forgePosted(forgePosted(second.db, first.id), second.id, { name: 'PBNK1/2026/00100' });
  assert.throws(() => syncAdmin(second.db, both), /before registering another/);

  let offline = pay(inv.db, inv.id, { amount: 400 });
  const line = statementLine(offline.db, { amount: 400 });
  offline = pay(reconcileWith(line.db, lineOf(line.db, line.id), inv.id), inv.id, { amount: 600 });
  const server = syncAdmin(inv.db, offline.db);
  assert.equal(read(server, 'account.move', inv.id).amount_residual, 600);
  assert.equal(read(server, 'account.payment', offline.id).state, 'posted');

  const whole = pay(inv.db, inv.id, { amount: 1000 });
  const wholeLine = statementLine(whole.db, { amount: 1000 });
  assert.equal(read(syncAdmin(inv.db, reconcileWith(wholeLine.db, lineOf(wholeLine.db, wholeLine.id), inv.id)), 'account.move', inv.id).payment_state, 'paid');
});

test('the note of a payment without entry gives the amount in the currency paid, not the invoice one', () => {
  const ctx = foreignSetup();
  const inv = document(ctx.db, { company: ctx.co, partner: ctx.partner, currency: ctx.usd, amount: 1000, date: '2026-01-16' });
  const paid = pay(inv.db, inv.id, { amount: 50000, company: ctx.co, journal: ctx.bank.id, currency: ctx.egp, date: '2026-01-20' });
  const note = paid.db.messages.map((m) => m.body).find((body) => /registered without a journal entry/.test(body));
  assert.match(note, /EGP/);
  assert.match(note, /50,000\.00/);
});
