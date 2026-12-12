import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { payMove, postMove, registerPayment, residual } from './models/accounting.js';
import { matchPayment, unreconcile } from './models/bank.js';
import { foreignBalanceReport, revalueForeignBalances } from './models/closing.js';
import { createCompany } from './models/company.js';
import { cancelPayment, markAsSent, postPayment, reversePayment } from './models/pay.js';
import { isBalanced } from './models/ledger.js';

function fxSetup({ companyCurrencyName = 'EGP', foreignCurrencyName = 'USD', rates = [{ date: '2026-01-01', rate: 50 }, { date: '2026-02-01', rate: 48 }, { date: '2026-02-28', rate: 52 }] } = {}) {
  let db = seed();
  const findCurr = (name) => search(db, 'res.currency').find((c) => c.name === name);
  let compCurr = findCurr(companyCurrencyName);
  if (!compCurr) {
    const made = create(db, 'res.currency', { name: companyCurrencyName, full_name: companyCurrencyName, symbol: companyCurrencyName, active: true, rounding: 0.01 });
    db = made.db;
    compCurr = read(db, 'res.currency', made.id);
  } else if (compCurr.active === false) {
    db = write(db, 'res.currency', compCurr.id, { active: true });
    compCurr = read(db, 'res.currency', compCurr.id);
  }
  const foreignCurr = findCurr(foreignCurrencyName);
  if (foreignCurr.active === false) {
    db = write(db, 'res.currency', foreignCurr.id, { active: true });
  }
  db = write(db, 'res.currency', compCurr.id, {
    rate_ids: rates.map((r) => ({ ...r, company_id: null })),
  });
  const res = createCompany(db, { name: `FX Co (${companyCurrencyName})`, chart_template: 'eg', currency_id: compCurr.id });
  db = res.db;
  const co = res.id;
  const company = read(db, 'res.company', co);
  const bank = search(db, 'account.journal').find((j) => j.company_id === co && j.type === 'bank');
  const partner = create(db, 'res.partner', { name: 'FX Partner', is_company: true });
  db = partner.db;
  return {
    db,
    co,
    company,
    compCurrId: compCurr.id,
    foreignCurrId: foreignCurr.id,
    bankId: bank.id,
    bankAccountId: bank.default_account_id,
    outInId: company.outstanding_receipts_account_id,
    outOutId: company.outstanding_payments_account_id,
    partnerId: partner.id,
  };
}

const postInvoice = (db, { co, partnerId, currencyId, moveType = 'out_invoice', date = '2026-01-16', priceUnit = 1000, tax = 0 }) => {
  const created = create(db, 'account.move', {
    move_type: moveType,
    company_id: co,
    partner_id: partnerId,
    currency_id: currencyId,
    invoice_date: date,
    date,
    invoice_line_ids: [{ name: 'Item', qty: 1, price_unit: priceUnit, tax }],
  });
  return { db: postMove(created.db, created.id), id: created.id };
};

const createAndMatchStatement = (db, { co, bankId, date, amount, paymentId = null, paymentIds = null, partnerId = null, ref = 'Bank Match', writeoff = null }) => {
  const created = create(db, 'account.bank.statement.line', {
    company_id: co,
    journal_id: bankId,
    date,
    amount,
    payment_ref: ref,
    ...(partnerId ? { partner_id: partnerId } : {}),
    ...(paymentId ? { payment_id: paymentId } : {}),
    ...(paymentIds ? { payment_ids: paymentIds } : {}),
    ...(writeoff ?? {}),
  });
  const matched = matchPayment(created.db, read(created.db, 'account.bank.statement.line', created.id));
  return { db: matched.db, lineId: created.id };
};

const accountForeignSums = (db, accountId, companyId) => {
  const byCurr = new Map();
  let companyNet = 0;
  for (const move of search(db, 'account.move')) {
    if (move.state !== 'posted' || (move.company_id ?? 1) !== companyId) continue;
    for (const line of move.line_ids ?? []) {
      if (line.account_id !== accountId) continue;
      companyNet += (Number(line.debit) || 0) - (Number(line.credit) || 0);
      if (line.currency_id) {
        byCurr.set(line.currency_id, (byCurr.get(line.currency_id) ?? 0) + (Number(line.amount_currency) || 0));
      }
    }
  }
  return { companyNet: Math.round(companyNet * 100) / 100, byCurr };
};

test('foreign invoice paid in full through a company-currency journal keeps paid currency on outstanding line, clears on match, and leaves nothing to revalue', () => {
  const ctx = fxSetup();
  const inv = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  const paidDb = payMove(inv.db, inv.id, 1000, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  assert.equal(residual(read(paidDb, 'account.move', inv.id), paidDb), 0);

  const payment = search(paidDb, 'account.payment').find((p) => p.invoice_id === inv.id);
  const payEntry = read(paidDb, 'account.move', payment.move_id);
  const outLine = payEntry.line_ids.find((l) => l.account_id === ctx.outInId);
  assert.equal(outLine.debit, 48000);
  assert.equal(outLine.currency_id, ctx.foreignCurrId);
  assert.equal(outLine.amount_currency, 1000);

  // Match on company-currency bank statement (48,000 EGP)
  const { db: matchedDb, lineId } = createAndMatchStatement(paidDb, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: 48000, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  const stmtLine = read(matchedDb, 'account.bank.statement.line', lineId);
  assert.equal(stmtLine.state, 'reconciled');
  const bankMove = read(matchedDb, 'account.move', stmtLine.bank_move_id);
  const bankLine = bankMove.line_ids.find((l) => l.account_id === ctx.bankAccountId);
  const clearLine = bankMove.line_ids.find((l) => l.account_id === ctx.outInId);

  // Bank line stays in company currency; clearing line reverses USD 1000
  assert.equal(bankLine.debit, 48000);
  assert.equal(bankLine.currency_id, undefined);
  assert.equal(clearLine.credit, 48000);
  assert.equal(clearLine.currency_id, ctx.foreignCurrId);
  assert.equal(clearLine.amount_currency, -1000);

  // Sync guard accepts the matched move and statement line
  const synced = applyDiff(paidDb, diffDb(paidDb, matchedDb), { isAdmin: true });
  assert.equal(read(synced, 'account.bank.statement.line', lineId).state, 'reconciled');

  // Outstanding account is zero in both company and foreign currency
  const sums = accountForeignSums(matchedDb, ctx.outInId, ctx.co);
  assert.equal(sums.companyNet, 0);
  assert.equal(sums.byCurr.get(ctx.foreignCurrId), 0);

  // Period-end revaluation sees nothing on the outstanding account
  const report = foreignBalanceReport(matchedDb, '2026-02-28', { companyId: ctx.co });
  assert.equal(report.some((r) => r.account_id === ctx.outInId), false);
  const revalued = revalueForeignBalances(matchedDb, '2026-02-28', { companyId: ctx.co });
  assert.equal(revalued, matchedDb);
});

test('partial foreign payments keep paid currency on each outstanding line and clear completely when matched', () => {
  const ctx = fxSetup();
  const inv = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  let db = payMove(inv.db, inv.id, 400, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  assert.equal(residual(read(db, 'account.move', inv.id), db), 600);
  db = payMove(db, inv.id, 600, '2026-02-12', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  assert.equal(residual(read(db, 'account.move', inv.id), db), 0);

  const payments = search(db, 'account.payment').filter((p) => p.invoice_id === inv.id);
  assert.equal(payments.length, 2);
  for (const [p, expectedAmt] of [[payments[0], 400], [payments[1], 600]]) {
    const line = read(db, 'account.move', p.move_id).line_ids.find((l) => l.account_id === ctx.outInId);
    assert.equal(line.currency_id, ctx.foreignCurrId);
    assert.equal(line.amount_currency, expectedAmt);
  }

  // Match both partial payments together to a single EGP statement line
  const { db: matchedDb } = createAndMatchStatement(db, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: 48000, paymentIds: payments.map((p) => p.id), partnerId: ctx.partnerId,
  });
  const sums = accountForeignSums(matchedDb, ctx.outInId, ctx.co);
  assert.equal(sums.companyNet, 0);
  assert.equal(sums.byCurr.get(ctx.foreignCurrId), 0);
  assert.equal(foreignBalanceReport(matchedDb, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outInId), false);
});

test('open (unmatched) foreign payment on outstanding account is revalued at period end, then clears with nothing open after matching', () => {
  const ctx = fxSetup({
    rates: [{ date: '2026-01-01', rate: 50 }, { date: '2026-02-01', rate: 48 }, { date: '2026-02-28', rate: 52 }, { date: '2026-03-31', rate: 55 }],
  });
  const inv = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  let db = payMove(inv.db, inv.id, 1000, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);

  // At 2026-02-28 (rate 52): USD 1000 booked at 48,000 EGP is worth 52,000 EGP -> +4,000 EGP gain
  const openRows = foreignBalanceReport(db, '2026-02-28', { companyId: ctx.co });
  const outRow = openRows.find((r) => r.account_id === ctx.outInId);
  assert.ok(outRow, 'open outstanding line should appear in foreignBalanceReport');
  assert.deepEqual([outRow.residual, outRow.booked, outRow.value, outRow.difference], [1000, 48000, 52000, 4000]);

  db = revalueForeignBalances(db, '2026-02-28', { companyId: ctx.co });
  const adjMove = search(db, 'account.move').find((m) => m.company_id === ctx.co && m.revaluation_date === '2026-02-28');
  assert.ok(adjMove);
  assert.equal(adjMove.line_ids.find((l) => l.account_id === ctx.outInId).debit, 4000);
  const revMove = read(db, 'account.move', adjMove.reversal_move_id);
  assert.equal(revMove.date, '2026-03-01');
  assert.equal(revMove.line_ids.find((l) => l.account_id === ctx.outInId).credit, 4000);

  // Now match on 2026-03-05 -> at 2026-03-31 nothing remains open on outstanding account
  const { db: matchedDb } = createAndMatchStatement(db, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-03-05', amount: 48000, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  assert.equal(foreignBalanceReport(matchedDb, '2026-03-31', { companyId: ctx.co }).some((r) => r.account_id === ctx.outInId), false);
  assert.equal(revalueForeignBalances(matchedDb, '2026-03-31', { companyId: ctx.co }), matchedDb);
});

test('payment reversal and cancellation clear the outstanding foreign position', () => {
  const ctx = fxSetup();
  // 1. Invoice payment reversed
  const inv = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  let db = payMove(inv.db, inv.id, 1000, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);
  db = reversePayment(db, payment, '2026-02-12');

  assert.equal(residual(read(db, 'account.move', inv.id), db), 1000);
  const sumsAfterRev = accountForeignSums(db, ctx.outInId, ctx.co);
  assert.equal(sumsAfterRev.companyNet, 0);
  assert.equal(sumsAfterRev.byCurr.get(ctx.foreignCurrId), 0);
  assert.equal(foreignBalanceReport(db, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outInId), false);

  // 2. Sent standalone foreign payment cancelled
  const p = create(db, 'account.payment', {
    company_id: ctx.co,
    partner_id: ctx.partnerId,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: ctx.bankId,
    currency_id: ctx.foreignCurrId,
    amount: 250,
    date: '2026-02-14',
  });
  db = postPayment(p.db, read(p.db, 'account.payment', p.id));
  assert.equal(foreignBalanceReport(db, '2026-02-28', { companyId: ctx.co }).find((r) => r.account_id === ctx.outInId).residual, 250);
  db = markAsSent(db, p.id);
  db = cancelPayment(db, p.id);
  assert.equal(read(db, 'account.payment', p.id).state, 'cancel');
  assert.equal(foreignBalanceReport(db, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outInId), false);
});

test('foreign customer refund paid back and matched clears outstanding payments', () => {
  const ctx = fxSetup();
  const refund = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, moveType: 'out_refund', date: '2026-01-16', priceUnit: 300 });
  let db = payMove(refund.db, refund.id, 300, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  assert.equal(residual(read(db, 'account.move', refund.id), db), 0);

  const payment = search(db, 'account.payment').find((p) => p.invoice_id === refund.id);
  const outLine = read(db, 'account.move', payment.move_id).line_ids.find((l) => l.account_id === ctx.outOutId);
  assert.equal(outLine.credit, 14400);
  assert.equal(outLine.currency_id, ctx.foreignCurrId);
  assert.equal(outLine.amount_currency, -300);

  const { db: matchedDb, lineId } = createAndMatchStatement(db, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: -14400, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  const clearLine = read(matchedDb, 'account.move', read(matchedDb, 'account.bank.statement.line', lineId).bank_move_id)
    .line_ids.find((l) => l.account_id === ctx.outOutId);
  assert.equal(clearLine.debit, 14400);
  assert.equal(clearLine.currency_id, ctx.foreignCurrId);
  assert.equal(clearLine.amount_currency, 300);
  assert.equal(foreignBalanceReport(matchedDb, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outOutId), false);
});

test('vendor bill paid in foreign currency revalues before match and clears outstanding payments after match', () => {
  const ctx = fxSetup();
  const bill = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, moveType: 'in_invoice', date: '2026-01-16', priceUnit: 500 });
  let db = payMove(bill.db, bill.id, 500, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  assert.equal(residual(read(db, 'account.move', bill.id), db), 0);

  const payment = search(db, 'account.payment').find((p) => p.invoice_id === bill.id);
  const outLine = read(db, 'account.move', payment.move_id).line_ids.find((l) => l.account_id === ctx.outOutId);
  assert.equal(outLine.credit, 24000);
  assert.equal(outLine.currency_id, ctx.foreignCurrId);
  assert.equal(outLine.amount_currency, -500);

  // Before match at rate 52: liability/outflow increases from 24,000 to 26,000 -> -2,000 loss
  const openRow = foreignBalanceReport(db, '2026-02-28', { companyId: ctx.co }).find((r) => r.account_id === ctx.outOutId);
  assert.deepEqual([openRow.residual, openRow.booked, openRow.value, openRow.difference], [-500, -24000, -26000, -2000]);
  const revalDb = revalueForeignBalances(db, '2026-02-28', { companyId: ctx.co });
  const adj = search(revalDb, 'account.move').find((m) => m.company_id === ctx.co && m.revaluation_date === '2026-02-28');
  assert.equal(adj.line_ids.find((l) => l.account_id === ctx.outOutId).credit, 2000);

  // After match on 2026-02-15 -> nothing open on outstanding payments
  const { db: matchedDb } = createAndMatchStatement(db, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: -24000, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  const sums = accountForeignSums(matchedDb, ctx.outOutId, ctx.co);
  assert.equal(sums.companyNet, 0);
  assert.equal(sums.byCurr.get(ctx.foreignCurrId), 0);
  assert.equal(foreignBalanceReport(matchedDb, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outOutId), false);
});

test('journal with its own currency keeps existing behaviour for both foreign and company-currency journals', () => {
  const ctx = fxSetup();
  const eur = search(ctx.db, 'res.currency').find((c) => c.name === 'EUR');
  let db = write(ctx.db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.9, company_id: null }] });
  const eurBank = create(db, 'account.account', { code: '160200', name: 'EUR Bank', account_type: 'asset_cash', company_id: ctx.co });
  const eurJournal = create(eurBank.db, 'account.journal', {
    name: 'EUR Bank', code: 'BNKE', type: 'bank', company_id: ctx.co, currency_id: eur.id, default_account_id: eurBank.id,
  });
  db = eurJournal.db;

  const inv = postInvoice(db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  // Paid USD 1000 through a EUR journal -> outstanding line uses journal currency (EUR), not USD
  db = payMove(inv.db, inv.id, 1000, '2026-02-10', { journalId: eurJournal.id, currencyId: ctx.foreignCurrId });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);
  const outLine = read(db, 'account.move', payment.move_id).line_ids.find((l) => l.account_id === ctx.outInId);
  assert.equal(outLine.currency_id, eur.id);
  assert.notEqual(outLine.currency_id, ctx.foreignCurrId);

  // Company-currency payment on a journal with no currency stays in company currency
  const inv2 = postInvoice(db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 100 });
  db = payMove(inv2.db, inv2.id, 100, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.compCurrId });
  const p2 = search(db, 'account.payment').find((p) => p.invoice_id === inv2.id);
  const outLine2 = read(db, 'account.move', p2.move_id).line_ids.find((l) => l.account_id === ctx.outInId);
  assert.equal(outLine2.currency_id, undefined);
  assert.equal(outLine2.amount_currency, undefined);
});

test('multi-company: second company in EUR keeps USD on its outstanding account and clears on statement match', () => {
  const ctx1 = fxSetup({ companyCurrencyName: 'EGP', foreignCurrencyName: 'USD' });
  const eur = search(ctx1.db, 'res.currency').find((c) => c.name === 'EUR');
  let db = write(ctx1.db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8, company_id: null }, { date: '2026-02-28', rate: 0.75, company_id: null }] });
  const co2Res = createCompany(db, { name: 'Euro Sub', chart_template: 'eg', currency_id: eur.id });
  db = co2Res.db;
  const co2 = co2Res.id;
  const co2Rec = read(db, 'res.company', co2);
  const co2Bank = search(db, 'account.journal').find((j) => j.company_id === co2 && j.type === 'bank');

  const inv = postInvoice(db, { co: co2, partnerId: ctx1.partnerId, currencyId: ctx1.foreignCurrId, date: '2026-01-16', priceUnit: 400 });
  db = payMove(inv.db, inv.id, 400, '2026-02-10', { journalId: co2Bank.id, currencyId: ctx1.foreignCurrId });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);
  const outLine = read(db, 'account.move', payment.move_id).line_ids.find((l) => l.account_id === co2Rec.outstanding_receipts_account_id);
  assert.equal(outLine.debit, 320); // 400 USD * 0.8 = 320 EUR
  assert.equal(outLine.currency_id, ctx1.foreignCurrId);
  assert.equal(outLine.amount_currency, 400);

  // Revalue company 2 before matching -> revalues EUR 320 to 300 (-20 EUR loss)
  const revalBefore = revalueForeignBalances(db, '2026-02-28', { companyId: co2 });
  const adj = search(revalBefore, 'account.move').find((m) => m.company_id === co2 && m.revaluation_date === '2026-02-28');
  assert.equal(adj.line_ids.find((l) => l.account_id === co2Rec.outstanding_receipts_account_id).credit, 20);

  // Match in company 2 and verify nothing left on company 2's outstanding account
  const { db: matchedDb } = createAndMatchStatement(db, {
    co: co2, bankId: co2Bank.id, date: '2026-02-15', amount: 320, paymentId: payment.id, partnerId: ctx1.partnerId,
  });
  assert.equal(foreignBalanceReport(matchedDb, '2026-02-28', { companyId: co2 }).some((r) => r.account_id === co2Rec.outstanding_receipts_account_id), false);
});

test('account currency guard accepts outstanding account carrying payment currency across payment, matching, sync, and revaluation', () => {
  const ctx = fxSetup();
  let db = write(ctx.db, 'account.account', ctx.outInId, { currency_id: ctx.foreignCurrId });
  const inv = postInvoice(db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  db = payMove(inv.db, inv.id, 1000, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);

  // Revaluation before match is idempotent even when outstanding account enforces USD
  const reval1 = revalueForeignBalances(db, '2026-02-28', { companyId: ctx.co });
  assert.equal(revalueForeignBalances(reval1, '2026-02-28', { companyId: ctx.co }), reval1);

  const { db: matchedDb, lineId } = createAndMatchStatement(db, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: 48000, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  const synced = applyDiff(db, diffDb(db, matchedDb), { isAdmin: true });
  assert.equal(read(synced, 'account.bank.statement.line', lineId).state, 'reconciled');
  assert.equal(foreignBalanceReport(synced, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outInId), false);
});

test('withholding on a foreign payment clears the net outstanding foreign amount on statement match', () => {
  const ctx = fxSetup();
  const baseAcc = create(ctx.db, 'account.account', { code: '251900', name: 'WH Base', account_type: 'liability_current', company_id: ctx.co });
  let db = write(baseAcc.db, 'res.company', ctx.co, { withholding_tax_base_account_id: baseAcc.id });
  if (!search(db, 'account.tax').some((t) => t.company_id === ctx.co && t.is_withholding_tax && t.type_tax_use === 'sale')) {
    db = create(db, 'account.tax', { name: 'WH 10%', amount: -10, type_tax_use: 'sale', is_withholding_tax: true, company_id: ctx.co }).db;
  }
  const whTaxRec = search(db, 'account.tax').find((t) => t.company_id === ctx.co && t.is_withholding_tax && t.type_tax_use === 'sale');

  const inv = postInvoice(db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  const reg = registerPayment(inv.db, read(inv.db, 'account.move', inv.id), {
    amount: '1000',
    date: '2026-02-10',
    journal_id: ctx.bankId,
    currency_id: ctx.foreignCurrId,
    withhold: 'withhold_pay',
    withholding_line_ids: [{ tax_id: whTaxRec.id, base_amount: 1000, amount: 100, account_id: baseAcc.id, name: 'WHS/001' }],
  });
  db = reg.db;
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);
  const outLine = read(db, 'account.move', payment.move_id).line_ids.find((l) => l.account_id === ctx.outInId);
  assert.equal(outLine.debit, 43200);
  assert.equal(outLine.currency_id, ctx.foreignCurrId);
  assert.equal(outLine.amount_currency, 900);

  const { db: matchedDb, lineId } = createAndMatchStatement(db, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: 43200, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  const clearLine = read(matchedDb, 'account.move', read(matchedDb, 'account.bank.statement.line', lineId).bank_move_id)
    .line_ids.find((l) => l.account_id === ctx.outInId);
  assert.equal(clearLine.credit, 43200);
  assert.equal(clearLine.currency_id, ctx.foreignCurrId);
  assert.equal(clearLine.amount_currency, -900);
  assert.equal(foreignBalanceReport(matchedDb, '2026-02-28', { companyId: ctx.co }).some((r) => r.account_id === ctx.outInId), false);
  assert.ok(isBalanced(read(matchedDb, 'account.move', read(matchedDb, 'account.bank.statement.line', lineId).bank_move_id).line_ids));
});

test('legacy payments without foreign metadata on the outstanding line still match cleanly and forged clearing lines are rejected', () => {
  const ctx = fxSetup();
  const inv = postInvoice(ctx.db, { co: ctx.co, partnerId: ctx.partnerId, currencyId: ctx.foreignCurrId, date: '2026-01-16', priceUnit: 1000 });
  let db = payMove(inv.db, inv.id, 1000, '2026-02-10', { journalId: ctx.bankId, currencyId: ctx.foreignCurrId });
  const payment = search(db, 'account.payment').find((p) => p.invoice_id === inv.id);

  // Simulate a pre-change payment whose outstanding line only recorded company currency
  const legacyDb = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === payment.move_id
        ? {
            ...m,
            line_ids: m.line_ids.map((l) => {
              if (l.account_id !== ctx.outInId) return l;
              const { currency_id: _c, amount_currency: _a, ...rest } = l;
              return rest;
            }),
          }
        : m)),
    },
  };
  const { db: legacyMatched, lineId: legacyLineId } = createAndMatchStatement(legacyDb, {
    co: ctx.co, bankId: ctx.bankId, date: '2026-02-15', amount: 48000, paymentId: payment.id, partnerId: ctx.partnerId,
  });
  const legacyClear = read(legacyMatched, 'account.move', read(legacyMatched, 'account.bank.statement.line', legacyLineId).bank_move_id)
    .line_ids.find((l) => l.account_id === ctx.outInId);
  assert.equal(legacyClear.credit, 48000);
  assert.equal(legacyClear.currency_id, undefined);
  assert.equal(legacyClear.amount_currency, undefined);

  // Forging a match on a foreign-metadata payment without reversing its foreign amount_currency is rejected on sync
  const stmtCreated = create(db, 'account.bank.statement.line', {
    company_id: ctx.co, journal_id: ctx.bankId, date: '2026-02-15', amount: 48000, payment_ref: 'Forged check', partner_id: ctx.partnerId, payment_id: payment.id,
  });
  const realMatch = matchPayment(stmtCreated.db, read(stmtCreated.db, 'account.bank.statement.line', stmtCreated.id));
  const bankMoveId = read(realMatch.db, 'account.bank.statement.line', stmtCreated.id).bank_move_id;
  const forged = {
    ...realMatch.db,
    records: {
      ...realMatch.db.records,
      'account.move': realMatch.db.records['account.move'].map((m) => (m.id === bankMoveId
        ? {
            ...m,
            line_ids: m.line_ids.map((l) => {
              if (l.account_id !== ctx.outInId) return l;
              const { currency_id: _c, amount_currency: _a, ...rest } = l;
              return rest;
            }),
          }
        : m)),
    },
  };
  assert.throws(() => applyDiff(stmtCreated.db, diffDb(stmtCreated.db, forged), { isAdmin: true }), /matched counterpart must match the selected payment/i);
  assert.ok(unreconcile(realMatch.db, read(realMatch.db, 'account.bank.statement.line', stmtCreated.id)));
});
