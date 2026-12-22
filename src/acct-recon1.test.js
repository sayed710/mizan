import { test } from 'node:test';
import assert from 'node:assert/strict';
import './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import {
  applyCreditNote,
  canUnreconcilePaymentRow,
  payMove,
  payWithDiscount,
  postMove,
  resetMove,
  residual,
  settleWriteoff,
} from './models/accounting.js';
import { createCompanyWithDefaultInvoiceJournals } from './test-support/accounting-company.js';
import { bookBankMovement, reconcileWith, unreconcile as unreconcileBankLine } from './models/bank.js';
import { salesModels } from './models/sales.js';
import { receive } from './models/valuation.js';
import {
  applyPaymentCredit,
  postPayment,
  registerPayments,
  reversePayment,
  unapplyPaymentCredit,
  unreconcileInvoicePayment,
} from './models/pay.js';
import { unreconcileLedgerItems } from './models/glReconcile.js';
import { invoiceCounterpartAccount, reconciledJournalItems } from './models/ledger.js';
import { agedBalance } from './models/finance.js';
import { partnerLedger } from './models/reports.js';
import { applyDiff, diffDb } from './sync.js';

const sync = (base, next) => applyDiff(base, diffDb(base, next));

const makeInv = (db, {
  move_type = 'out_invoice',
  partner_id = 3,
  company_id = 1,
  invoice_date = '2026-04-01',
  price_unit = 1000,
  currency_id = null,
  ...extra
} = {}) => {
  const { db: d, id } = create(db, 'account.move', {
    move_type,
    partner_id,
    company_id,
    invoice_date,
    ...(currency_id ? { currency_id } : {}),
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit, tax: 0 }],
    ...extra,
  });
  return { db: postMove(d, id), id };
};

const counterpartLineIndex = (db, move) => {
  const cpAcc = invoiceCounterpartAccount(db, move);
  return (move.line_ids ?? []).findIndex((l) => l.account_id === cpAcc);
};

test('1. invoice paid in full from Register Payment shares one A number and preserves residual/payment_state/reports', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Full Inv Partner' });
  db = partner.db;
  const { db: invDb, id: invId } = makeInv(db, { partner_id: partner.id, price_unit: 400, invoice_date: '2026-04-01' });
  const bnk = search(invDb, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);

  const paidDb = sync(invDb, registerPayments(invDb, [invId], { date: '2026-04-05', journal_id: bnk.id }).db);
  const inv = read(paidDb, 'account.move', invId);
  assert.equal(inv.amount_residual, 0);
  assert.ok(['paid', 'in_payment'].includes(inv.payment_state));
  assert.equal(inv.payments.length, 1);

  const linkId = inv.payments[0].partial_reconcile_id;
  assert.ok(linkId, 'payments row carries partial_reconcile_id');
  const link = read(paidDb, 'account.partial.reconcile', linkId);
  assert.equal(link.amount, 400);
  assert.equal(link.active, true);
  assert.equal(link.reversed, false);

  const pmtMove = read(paidDb, 'account.move', inv.payments[0].move_id);
  const invLineIdx = link.debit_move_id === inv.id ? link.debit_line_index : link.credit_line_index;
  const pmtLineIdx = link.debit_move_id === pmtMove.id ? link.debit_line_index : link.credit_line_index;

  const invItems = reconciledJournalItems(paidDb, inv, { partialMatching: true });
  const pmtItems = reconciledJournalItems(paidDb, pmtMove, { partialMatching: true });
  assert.match(invItems[invLineIdx].matching_number, /^A\d+$/);
  assert.equal(invItems[invLineIdx].matching_number, pmtItems[pmtLineIdx].matching_number);

  // No double counting in aged balance or partner ledger
  const aged = agedBalance(paidDb, 'receivable', '2026-04-10', 1);
  assert.equal(aged.rows.some((r) => r.partner_id === partner.id && Math.abs(r.total) > 1e-6), false);
  const ledger = partnerLedger(paidDb, { from: '2026-04-01', to: '2026-04-30', company_id: 1, partnerIds: [partner.id], unreconciledOnly: true }, 'receivable');
  assert.equal(ledger.length, 0);
});

test('2. partial payment then the rest: P then A on all lines without double counting', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Partial Partner' });
  db = partner.db;
  const { db: invDb, id: invId } = makeInv(db, { partner_id: partner.id, price_unit: 300, invoice_date: '2026-04-01' });

  // First partial payment (100 of 300)
  const step1 = sync(invDb, payMove(invDb, invId, 100, '2026-04-05'));
  const inv1 = read(step1, 'account.move', invId);
  assert.equal(inv1.amount_residual, 200);
  assert.equal(inv1.payment_state, 'partial');
  assert.equal(inv1.payments.length, 1);

  const link1 = read(step1, 'account.partial.reconcile', inv1.payments[0].partial_reconcile_id);
  assert.equal(link1.amount, 100);
  const pmt1 = read(step1, 'account.move', inv1.payments[0].move_id);

  const inv1ItemsDefault = reconciledJournalItems(step1, inv1);
  const inv1Items = reconciledJournalItems(step1, inv1, { partialMatching: true });
  const pmt1Items = reconciledJournalItems(step1, pmt1, { partialMatching: true });
  const invCpIdx = counterpartLineIndex(step1, inv1);
  const pmt1CpIdx = link1.debit_move_id === pmt1.id ? link1.debit_line_index : link1.credit_line_index;
  assert.equal(inv1ItemsDefault[invCpIdx].matching_number ?? null, null);
  assert.match(inv1Items[invCpIdx].matching_number, /^P\d+$/);
  assert.equal(inv1Items[invCpIdx].matching_number, pmt1Items[pmt1CpIdx].matching_number);
  assert.equal(agedBalance(step1, 'receivable', '2026-04-10', 1).rows.find((r) => r.partner_id === partner.id)?.total, 200);

  // Second payment settles remaining 200
  const step2 = sync(step1, payMove(step1, invId, 200, '2026-04-10'));
  const inv2 = read(step2, 'account.move', invId);
  assert.equal(inv2.amount_residual, 0);
  assert.ok(['paid', 'in_payment'].includes(inv2.payment_state));
  const pmt1After = read(step2, 'account.move', inv2.payments[0].move_id);
  const pmt2After = read(step2, 'account.move', inv2.payments[1].move_id);
  const link2 = read(step2, 'account.partial.reconcile', inv2.payments[1].partial_reconcile_id);
  const pmt2CpIdx = link2.debit_move_id === pmt2After.id ? link2.debit_line_index : link2.credit_line_index;

  const inv2Items = reconciledJournalItems(step2, inv2, { partialMatching: true });
  const pmt1Final = reconciledJournalItems(step2, pmt1After, { partialMatching: true });
  const pmt2Final = reconciledJournalItems(step2, pmt2After, { partialMatching: true });
  assert.match(inv2Items[invCpIdx].matching_number, /^A\d+$/);
  assert.equal(pmt1Final[pmt1CpIdx].matching_number, inv2Items[invCpIdx].matching_number);
  assert.equal(pmt2Final[pmt2CpIdx].matching_number, inv2Items[invCpIdx].matching_number);
  assert.equal(agedBalance(step2, 'receivable', '2026-04-15', 1).rows.some((r) => r.partner_id === partner.id && Math.abs(r.total) > 1e-6), false);
});

test('3. two-installment payment term, pay first installment: only that installment and payment carry the number', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Installment Partner' });
  db = partner.db;
  const term = create(db, 'account.payment.term', {
    name: '40/60 Split',
    line_ids: [
      { value_type: 'percent', value: 40, nb_days: 0, delay_type: 'days_after' },
      { value_type: 'percent', value: 60, nb_days: 30, delay_type: 'days_after' },
    ],
  });
  db = term.db;
  const { db: invDb, id: invId } = makeInv(db, {
    partner_id: partner.id,
    price_unit: 500,
    invoice_date: '2026-04-01',
    invoice_payment_term_id: term.id,
  });

  const invBefore = read(invDb, 'account.move', invId);
  const cpAcc = invoiceCounterpartAccount(invDb, invBefore);
  const cpIndices = invBefore.line_ids.flatMap((l, idx) => (l.account_id === cpAcc ? [idx] : []));
  assert.equal(cpIndices.length, 2, 'invoice has 2 installment receivable lines');
  const [firstIdx, secondIdx] = cpIndices;

  const paidDb = sync(invDb, payMove(invDb, invId, 200, '2026-04-05', { lineIndex: firstIdx }));
  const inv = read(paidDb, 'account.move', invId);
  assert.equal(inv.amount_residual, 300);
  const link = read(paidDb, 'account.partial.reconcile', inv.payments[0].partial_reconcile_id);
  assert.equal(link.debit_line_index, firstIdx);
  assert.equal(link.amount, 200);

  const pmtMove = read(paidDb, 'account.move', inv.payments[0].move_id);
  const invItems = reconciledJournalItems(paidDb, inv, { partialMatching: true });
  const pmtItems = reconciledJournalItems(paidDb, pmtMove, { partialMatching: true });

  assert.match(invItems[firstIdx].matching_number, /^A\d+$/);
  assert.equal(invItems[firstIdx].amount_residual, 0);
  assert.equal(invItems[firstIdx].matching_number, pmtItems[link.credit_line_index].matching_number);
  assert.equal(invItems[secondIdx].matching_number ?? null, null);
  assert.equal(invItems[secondIdx].partial_number ?? null, null);
  assert.equal(invItems[secondIdx].amount_residual, 300);
});

test('4. two equal invoices of one customer paid by one bank transaction: each invoice number is on its own bank counterpart line', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Bank Two Equal Partner' });
  db = partner.db;
  const invA = makeInv(db, { partner_id: partner.id, price_unit: 250, invoice_date: '2026-04-01' });
  const invB = makeInv(invA.db, { partner_id: partner.id, price_unit: 250, invoice_date: '2026-04-02' });
  const bnk = search(invB.db, 'account.journal').find((j) => j.code === 'BNK1');
  const st = create(invB.db, 'account.bank.statement.line', {
    journal_id: bnk.id,
    company_id: 1,
    date: '2026-04-05',
    payment_ref: 'Batch of 500 for 2x250',
    partner_id: partner.id,
    amount: 500,
    state: 'to_check',
  });
  const afterBook = bookBankMovement(st.db, read(st.db, 'account.bank.statement.line', st.id), 1, { date: '2026-04-05', openAmount: 500 }).db;
  const reconciledDb = sync(afterBook, reconcileWith(afterBook, read(afterBook, 'account.bank.statement.line', st.id), [invA.id, invB.id]));

  const recLine = read(reconciledDb, 'account.bank.statement.line', st.id);
  assert.equal(recLine.state, 'reconciled');
  const bankMove = read(reconciledDb, 'account.move', recLine.bank_move_id);
  const inv1 = read(reconciledDb, 'account.move', invA.id);
  const inv2 = read(reconciledDb, 'account.move', invB.id);
  assert.equal(inv1.amount_residual, 0);
  assert.equal(inv2.amount_residual, 0);

  const link1 = read(reconciledDb, 'account.partial.reconcile', inv1.payments[0].partial_reconcile_id);
  const link2 = read(reconciledDb, 'account.partial.reconcile', inv2.payments[0].partial_reconcile_id);
  assert.notEqual(link1.credit_line_index, link2.credit_line_index, 'each invoice links to its own bank counterpart line');

  const bankItems = reconciledJournalItems(reconciledDb, bankMove, { partialMatching: true });
  const inv1Items = reconciledJournalItems(reconciledDb, inv1, { partialMatching: true });
  const inv2Items = reconciledJournalItems(reconciledDb, inv2, { partialMatching: true });

  const num1 = inv1Items[link1.debit_line_index].matching_number;
  const num2 = inv2Items[link2.debit_line_index].matching_number;
  assert.match(num1, /^A\d+$/);
  assert.match(num2, /^A\d+$/);
  assert.notEqual(num1, num2);
  assert.equal(bankItems[link1.credit_line_index].matching_number, num1);
  assert.equal(bankItems[link2.credit_line_index].matching_number, num2);
});

test('5. credit note applied to an invoice and to the second installment of a two-installment invoice', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Credit Note Partner' });
  db = partner.db;
  const term = create(db, 'account.payment.term', {
    name: 'Half Now Half Later',
    line_ids: [
      { value_type: 'percent', value: 50, nb_days: 0, delay_type: 'days_after' },
      { value_type: 'percent', value: 50, nb_days: 30, delay_type: 'days_after' },
    ],
  });
  db = term.db;

  // Part A: standalone invoice + credit note
  const singleInv = makeInv(db, { partner_id: partner.id, price_unit: 300, invoice_date: '2026-04-01' });
  const singleCn = makeInv(singleInv.db, { move_type: 'out_refund', partner_id: partner.id, price_unit: 300, invoice_date: '2026-04-02' });
  const afterSingle = sync(singleCn.db, applyCreditNote(singleCn.db, singleCn.id, singleInv.id, '2026-04-05'));
  const sInv = read(afterSingle, 'account.move', singleInv.id);
  const sCn = read(afterSingle, 'account.move', singleCn.id);
  assert.equal(sInv.payments[0].partial_reconcile_id, sCn.payments[0].partial_reconcile_id);
  const sLink = read(afterSingle, 'account.partial.reconcile', sInv.payments[0].partial_reconcile_id);
  const sInvItems = reconciledJournalItems(afterSingle, sInv, { partialMatching: true });
  const sCnItems = reconciledJournalItems(afterSingle, sCn, { partialMatching: true });
  assert.match(sInvItems[sLink.debit_line_index].matching_number, /^A\d+$/);
  assert.equal(sInvItems[sLink.debit_line_index].matching_number, sCnItems[sLink.credit_line_index].matching_number);

  // Part B: credit note applied specifically to second installment of 2-installment invoice
  const instInv = makeInv(afterSingle, {
    partner_id: partner.id,
    price_unit: 400,
    invoice_date: '2026-04-03',
    invoice_payment_term_id: term.id,
  });
  const instCn = makeInv(instInv.db, { move_type: 'out_refund', partner_id: partner.id, price_unit: 200, invoice_date: '2026-04-04' });
  const invRec = read(instCn.db, 'account.move', instInv.id);
  const cpAcc = invoiceCounterpartAccount(instCn.db, invRec);
  const [firstIdx, secondIdx] = invRec.line_ids.flatMap((l, idx) => (l.account_id === cpAcc ? [idx] : []));

  const afterInst = sync(instCn.db, applyCreditNote(instCn.db, instCn.id, instInv.id, '2026-04-06', 200, { lineIndex: secondIdx }));
  const iInv = read(afterInst, 'account.move', instInv.id);
  const iCn = read(afterInst, 'account.move', instCn.id);
  assert.equal(iInv.amount_residual, 200);
  const iLink = read(afterInst, 'account.partial.reconcile', iInv.payments[0].partial_reconcile_id);
  assert.equal(iLink.debit_line_index, secondIdx);

  const iInvItems = reconciledJournalItems(afterInst, iInv, { partialMatching: true });
  const iCnItems = reconciledJournalItems(afterInst, iCn, { partialMatching: true });
  assert.equal(iInvItems[firstIdx].matching_number ?? null, null);
  assert.equal(iInvItems[firstIdx].amount_residual, 200);
  assert.match(iInvItems[secondIdx].matching_number, /^A\d+$/);
  assert.equal(iInvItems[secondIdx].amount_residual, 0);
  assert.equal(iInvItems[secondIdx].matching_number, iCnItems[iLink.credit_line_index].matching_number);
});

test('6. write-off and early payment discount settlements link exact lines and share matching numbers', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Writeoff Discount Partner' });
  db = partner.db;
  const woAcc = create(db, 'account.account', { code: '659001', name: 'Bad Debt WO', account_type: 'expense', company_id: 1 });
  const discExpAcc = create(woAcc.db, 'account.account', { code: '449001', name: 'Early Discount', account_type: 'expense', company_id: 1 });
  db = write(discExpAcc.db, 'res.company', 1, { expense_early_payment_discount_account_id: discExpAcc.id });
  const term = create(db, 'account.payment.term', {
    name: '2% 10d Net 30',
    early_discount: true,
    discount_percent: 2,
    discount_days: 10,
    discount_tax_computation: 'included',
    line_ids: [{ value_type: 'percent', value: 100, nb_days: 30, delay_type: 'days_after' }],
  });
  db = term.db;

  // Write-off settlement
  const woInv = makeInv(db, { partner_id: partner.id, price_unit: 200, invoice_date: '2026-04-01' });
  const partPaid = payMove(woInv.db, woInv.id, 180, '2026-04-05');
  const afterWo = sync(partPaid, settleWriteoff(partPaid, woInv.id, 20, 20, '2026-04-05', { accountId: woAcc.id, label: 'Writeoff 20' }).db);
  const invWo = read(afterWo, 'account.move', woInv.id);
  assert.equal(invWo.amount_residual, 0);
  assert.equal(invWo.payments.length, 2);
  const woRow = invWo.payments[1];
  const woLink = read(afterWo, 'account.partial.reconcile', woRow.partial_reconcile_id);
  const woMove = read(afterWo, 'account.move', woRow.move_id);
  const invWoItems = reconciledJournalItems(afterWo, invWo, { partialMatching: true });
  const woItems = reconciledJournalItems(afterWo, woMove, { partialMatching: true });
  assert.match(invWoItems[woLink.debit_line_index].matching_number, /^A\d+$/);
  assert.equal(invWoItems[woLink.debit_line_index].matching_number, woItems[woLink.credit_line_index].matching_number);

  // Early-payment discount settlement
  const discInv = makeInv(afterWo, {
    partner_id: partner.id,
    price_unit: 500,
    invoice_date: '2026-04-01',
    invoice_payment_term_id: term.id,
  });
  const afterDisc = sync(discInv.db, payWithDiscount(discInv.db, discInv.id, 490, '2026-04-05'));
  const invDisc = read(afterDisc, 'account.move', discInv.id);
  assert.equal(invDisc.amount_residual, 0);
  assert.equal(invDisc.payments.length, 2);
  const discRow = invDisc.payments.find((p) => p.discount);
  assert.ok(discRow?.partial_reconcile_id, 'discount settlement row carries partial_reconcile_id');
  const discLink = read(afterDisc, 'account.partial.reconcile', discRow.partial_reconcile_id);
  const discMove = read(afterDisc, 'account.move', discRow.move_id);
  const invDiscItems = reconciledJournalItems(afterDisc, invDisc, { partialMatching: true });
  const discItems = reconciledJournalItems(afterDisc, discMove, { partialMatching: true });
  assert.match(invDiscItems[discLink.debit_line_index].matching_number, /^A\d+$/);
  assert.equal(invDiscItems[discLink.debit_line_index].matching_number, discItems[discLink.credit_line_index].matching_number);

  // Unapplying / unreconciling the discounted payment also reverses the discount partial link
  const unrecDisc = sync(afterDisc, unreconcileInvoicePayment(afterDisc, discInv.id, invDisc.payments[0].move_id, { date: '2026-04-06' }));
  assert.equal(read(unrecDisc, 'account.move', discInv.id).amount_residual, 500);
  assert.equal(read(unrecDisc, 'account.partial.reconcile', discLink.id).active, false);
  assert.equal(read(unrecDisc, 'account.partial.reconcile', discLink.id).reversed, true);
  assert.equal(reconciledJournalItems(unrecDisc, read(unrecDisc, 'account.move', discInv.id), { partialMatching: true })[discLink.debit_line_index].matching_number ?? null, null);
});

test('7. unapply and reverse a payment: matching numbers disappear and residuals restore', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Unapply Reverse Partner' });
  db = partner.db;
  const inv1 = makeInv(db, { partner_id: partner.id, price_unit: 300, invoice_date: '2026-04-01' });
  const bnk = search(inv1.db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const pmt1 = create(inv1.db, 'account.payment', {
    partner_id: partner.id, partner_type: 'customer', payment_type: 'inbound',
    journal_id: bnk.id, amount: 300, date: '2026-04-05',
  });
  const postedPmt1 = postPayment(pmt1.db, read(pmt1.db, 'account.payment', pmt1.id));
  const appliedDb = sync(postedPmt1, applyPaymentCredit(postedPmt1, pmt1.id, inv1.id, '2026-04-06'));

  const paidInv = read(appliedDb, 'account.move', inv1.id);
  const pmtMoveId = paidInv.payments[0].move_id;
  const linkId = paidInv.payments[0].partial_reconcile_id;
  assert.match(reconciledJournalItems(appliedDb, paidInv, { partialMatching: true })[counterpartLineIndex(appliedDb, paidInv)].matching_number, /^A\d+$/);

  // 7a. Unapply standalone payment credit
  const unappliedDb = sync(appliedDb, unapplyPaymentCredit(appliedDb, inv1.id, pmtMoveId, '2026-04-07'));
  const invAfterUnapply = read(unappliedDb, 'account.move', inv1.id);
  const linkAfterUnapply = read(unappliedDb, 'account.partial.reconcile', linkId);
  assert.equal(invAfterUnapply.amount_residual, 300);
  assert.equal(linkAfterUnapply.reversed, true);
  assert.equal(linkAfterUnapply.active, false);
  assert.equal(reconciledJournalItems(unappliedDb, invAfterUnapply, { partialMatching: true })[counterpartLineIndex(unappliedDb, invAfterUnapply)].matching_number ?? null, null);
  assert.equal(read(unappliedDb, 'account.payment', pmt1.id).unapplied, 300);

  // 7b. Reverse direct invoice payment
  const inv2 = makeInv(unappliedDb, { partner_id: partner.id, price_unit: 200, invoice_date: '2026-04-01' });
  const paidInv2Db = payMove(inv2.db, inv2.id, 200, '2026-04-05');
  const pmt2 = search(paidInv2Db, 'account.payment').find((p) => p.invoice_id === inv2.id);
  const link2Id = read(paidInv2Db, 'account.move', inv2.id).payments[0].partial_reconcile_id;
  const reversedDb = sync(paidInv2Db, reversePayment(paidInv2Db, pmt2, '2026-04-08'));
  const inv2AfterRev = read(reversedDb, 'account.move', inv2.id);
  const link2AfterRev = read(reversedDb, 'account.partial.reconcile', link2Id);
  assert.equal(inv2AfterRev.amount_residual, 200);
  assert.equal(link2AfterRev.reversed, true);
  assert.equal(link2AfterRev.active, false);
  assert.equal(reconciledJournalItems(reversedDb, inv2AfterRev, { partialMatching: true })[counterpartLineIndex(reversedDb, inv2AfterRev)].matching_number ?? null, null);
});

test('8. foreign-currency invoice paid with exchange difference entry shares matching number and cleans up on unapply', () => {
  let db = seed();
  const eur = create(db, 'res.currency', {
    name: 'RECONEUR',
    symbol: '€',
    rounding: 0.01,
    rate_ids: [
      { date: '2026-04-01', rate: 0.5 }, // 100 EUR = 200 company
      { date: '2026-04-10', rate: 0.4 }, // 100 EUR = 250 company (FX 50)
    ],
  });
  db = eur.db;
  const partner = create(db, 'res.partner', { name: 'Recon1 FX Partner' });
  db = partner.db;
  const bnk = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);

  const fxInv = makeInv(db, { partner_id: partner.id, currency_id: eur.id, price_unit: 100, invoice_date: '2026-04-01' });
  const pmt = create(fxInv.db, 'account.payment', {
    partner_id: partner.id, partner_type: 'customer', payment_type: 'inbound',
    journal_id: bnk.id, currency_id: eur.id, amount: 100, date: '2026-04-10',
  });
  const postedPmt = postPayment(pmt.db, read(pmt.db, 'account.payment', pmt.id));
  const settled = sync(postedPmt, applyPaymentCredit(postedPmt, pmt.id, fxInv.id, '2026-04-10'));

  const inv = read(settled, 'account.move', fxInv.id);
  const pmtMove = read(settled, 'account.move', inv.payments[0].move_id);
  const fxMove = read(settled, 'account.move', inv.payments[0].payment_fx_move_id);
  assert.ok(fxMove, 'FX difference entry created');
  assert.equal(inv.amount_residual, 0);

  const mainLink = read(settled, 'account.partial.reconcile', inv.payments[0].partial_reconcile_id);
  assert.equal(mainLink.exchange_move_id, fxMove.id);
  assert.equal(mainLink.amount, 200);

  const invItems = reconciledJournalItems(settled, inv, { partialMatching: true });
  const pmtItems = reconciledJournalItems(settled, pmtMove, { partialMatching: true });
  const fxItems = reconciledJournalItems(settled, fxMove, { partialMatching: true });

  const matchNum = invItems[mainLink.debit_line_index].matching_number;
  assert.match(matchNum, /^A\d+$/);
  assert.equal(pmtItems[mainLink.credit_line_index].matching_number, matchNum);
  const fxCpIdx = fxMove.line_ids.findIndex((l) => l.account_id === mainLink.account_id);
  assert.equal(fxItems[fxCpIdx].matching_number, matchNum);

  // Unapply via unreconcileLedgerItems -> reverses FX, clears matching numbers, restores EUR & company residual
  const unrec = sync(settled, unreconcileLedgerItems(settled, [{
    move_id: inv.id,
    line_index: mainLink.debit_line_index,
  }], { date: '2026-04-12' }));
  assert.equal(read(unrec, 'account.move', inv.id).amount_residual, 100);
  assert.equal(reconciledJournalItems(unrec, read(unrec, 'account.move', inv.id), { partialMatching: true })[mainLink.debit_line_index].matching_number ?? null, null);
  assert.equal(read(unrec, 'account.payment', pmt.id).unapplied, 250);
});

test('9. vendor bill paid (payable side) sets partial link and shares matching number', () => {
  let db = seed();
  const vendor = create(db, 'res.partner', { name: 'Recon1 Vendor' });
  db = vendor.db;
  const bill = makeInv(db, { move_type: 'in_invoice', partner_id: vendor.id, price_unit: 350, invoice_date: '2026-04-01' });
  const paidDb = sync(bill.db, payMove(bill.db, bill.id, 350, '2026-04-05'));

  const billAfter = read(paidDb, 'account.move', bill.id);
  assert.equal(billAfter.amount_residual, 0);
  assert.equal(billAfter.payment_state, 'paid');
  const link = read(paidDb, 'account.partial.reconcile', billAfter.payments[0].partial_reconcile_id);
  assert.equal(link.credit_move_id, billAfter.id);
  const pmtMove = read(paidDb, 'account.move', link.debit_move_id);

  const billItems = reconciledJournalItems(paidDb, billAfter, { partialMatching: true });
  const pmtItems = reconciledJournalItems(paidDb, pmtMove, { partialMatching: true });
  assert.match(billItems[link.credit_line_index].matching_number, /^A\d+$/);
  assert.equal(billItems[link.credit_line_index].matching_number, pmtItems[link.debit_line_index].matching_number);
  assert.equal(agedBalance(paidDb, 'payable', '2026-04-10', 1).rows.some((r) => r.partner_id === vendor.id && Math.abs(r.total) > 1e-6), false);
});

test('10. multi-company: settlements in two companies stay isolated and never share a number', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 MultiCo Partner' });
  db = partner.db;
  const co2Res = createCompanyWithDefaultInvoiceJournals(db, { name: 'Recon Co2', currency_id: 1 });
  db = co2Res.db;
  const co2 = co2Res.id;
  const co2Bank = search(db, 'account.journal').find((j) => j.company_id === co2 && j.type === 'bank');
  if (!co2Bank) throw new Error('Co2 bank journal missing');

  const inv1 = makeInv(db, { partner_id: partner.id, company_id: 1, price_unit: 100, invoice_date: '2026-04-01' });
  const inv2 = makeInv(inv1.db, { partner_id: partner.id, company_id: co2, price_unit: 100, invoice_date: '2026-04-01' });
  const p1 = payMove(inv2.db, inv1.id, 100, '2026-04-05');
  const p2 = sync(p1, payMove(p1, inv2.id, 100, '2026-04-05', { journalId: co2Bank.id }));

  const m1 = read(p2, 'account.move', inv1.id);
  const m2 = read(p2, 'account.move', inv2.id);
  const link1 = read(p2, 'account.partial.reconcile', m1.payments[0].partial_reconcile_id);
  const link2 = read(p2, 'account.partial.reconcile', m2.payments[0].partial_reconcile_id);
  assert.equal(link1.company_id, 1);
  assert.equal(link2.company_id, co2);

  const n1 = reconciledJournalItems(p2, m1, { partialMatching: true })[link1.debit_line_index].matching_number;
  const n2 = reconciledJournalItems(p2, m2, { partialMatching: true })[link2.debit_line_index].matching_number;
  assert.match(n1, /^A\d+$/);
  assert.match(n2, /^A\d+$/);
  assert.notEqual(n1, n2);
});

test('11. legacy payments rows without partial_reconcile_id show no matching number and keep existing behavior', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Legacy Partner' });
  db = partner.db;
  const inv = makeInv(db, { partner_id: partner.id, price_unit: 250, invoice_date: '2026-04-01' });
  const paidDb = payMove(inv.db, inv.id, 250, '2026-04-05');

  // Simulate legacy snapshot row (paid row without partial_reconcile_id and without account.partial.reconcile record)
  const linkId = read(paidDb, 'account.move', inv.id).payments[0].partial_reconcile_id;
  const legacyDb = {
    ...paidDb,
    records: {
      ...paidDb.records,
      'account.partial.reconcile': (paidDb.records['account.partial.reconcile'] ?? []).filter((g) => g.id !== linkId),
      'account.move': (paidDb.records['account.move'] ?? []).map((m) => (m.id === inv.id
        ? { ...m, payments: m.payments.map(({ partial_reconcile_id, partial_reconcile_ids, ...rest }) => rest) }
        : m)),
    },
  };

  const legacyInv = read(legacyDb, 'account.move', inv.id);
  assert.equal(residual(legacyInv, legacyDb), 0);
  assert.equal(legacyInv.payment_state, 'paid');
  const cpIdx = counterpartLineIndex(legacyDb, legacyInv);
  const invItems = reconciledJournalItems(legacyDb, legacyInv, { partialMatching: true });
  assert.equal(invItems[cpIdx].reconciled, true);
  assert.equal(invItems[cpIdx].amount_residual, 0);
  assert.equal(invItems[cpIdx].matching_number ?? null, null);
  assert.equal(invItems[cpIdx].partial_number ?? null, null);

  // Legacy payment can still be unreconciled via unreconcileInvoicePayment cleanly
  const pmtMoveId = legacyInv.payments[0].move_id;
  const reopenedDb = sync(legacyDb, unreconcileInvoicePayment(legacyDb, inv.id, pmtMoveId, { date: '2026-04-06' }));
  assert.equal(read(reopenedDb, 'account.move', inv.id).amount_residual, 250);
});

test('12. bank-owned payment and write-off rows cannot be unlinked from invoice alone; bank undo releases cleanly', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Bank Guard Partner' });
  db = partner.db;
  const woAcc = create(db, 'account.account', { code: '659099', name: 'Bank WO Guard', account_type: 'expense', company_id: 1 });
  db = woAcc.db;
  const { db: invDb, id: invId } = makeInv(db, { partner_id: partner.id, price_unit: 300, invoice_date: '2026-04-01' });
  const bnk = search(invDb, 'account.journal').find((j) => j.code === 'BNK1');
  const st = create(invDb, 'account.bank.statement.line', {
    journal_id: bnk.id,
    company_id: 1,
    date: '2026-04-05',
    payment_ref: 'Bank payment 250 + WO 50',
    partner_id: partner.id,
    amount: 250,
    writeoff_account_id: woAcc.id,
    writeoff_label: 'Short pay WO',
    writeoff_amount: 50,
    state: 'to_check',
  });
  const afterBook = bookBankMovement(st.db, read(st.db, 'account.bank.statement.line', st.id), 1, { date: '2026-04-05', openAmount: 250 }).db;
  const matchedDb = sync(afterBook, reconcileWith(afterBook, read(afterBook, 'account.bank.statement.line', st.id), invId));

  const inv = read(matchedDb, 'account.move', invId);
  const stLine = read(matchedDb, 'account.bank.statement.line', st.id);
  assert.equal(stLine.state, 'reconciled');
  assert.equal(inv.amount_residual, 0);
  assert.equal(inv.payments.length, 2);

  // Invoice-level Unreconcile must hide and refuse bank-owned payment and write-off rows
  for (const row of inv.payments) {
    assert.equal(canUnreconcilePaymentRow(matchedDb, inv, row), false);
    assert.throws(() => unreconcileInvoicePayment(matchedDb, inv.id, row.move_id, { date: '2026-04-06', rowId: row.id }), /bank/i);
  }

  // Diff/applyDiff must also reject unapplying a bank-owned row without releasing the statement allocation
  const bankRow = inv.payments.find((r) => r.move_id === stLine.bank_move_id);
  const forgedUnapply = {
    ...matchedDb,
    records: {
      ...matchedDb.records,
      'account.partial.reconcile': (matchedDb.records['account.partial.reconcile'] ?? []).map((g) => (
        g.id === bankRow.partial_reconcile_id ? { ...g, active: false, reversed: true, reversal_date: '2026-04-06' } : g
      )),
      'account.move': (matchedDb.records['account.move'] ?? []).map((m) => (
        m.id === inv.id
          ? {
              ...m,
              amount_paid: 50,
              payments: m.payments.map((r) => (r.id === bankRow.id ? { ...r, reversed: true, unapplied: true, reversal_date: '2026-04-06' } : r)),
            }
          : m
      )),
    },
  };
  assert.throws(() => sync(matchedDb, forgedUnapply), /bank/i);

  // Bank statement's own Unreconcile action releases both the allocation and write-off cleanly
  const releasedDb = applyDiff(matchedDb, diffDb(matchedDb, unreconcileBankLine(matchedDb, stLine, '2026-04-06').db), { isAdmin: true });
  assert.equal(read(releasedDb, 'account.bank.statement.line', st.id).state, 'to_check');
  assert.equal(read(releasedDb, 'account.bank.statement.line', st.id).allocations.length, 0);
  assert.equal(read(releasedDb, 'account.move', invId).amount_residual, 300);
});

test('13. multi-installment credit note spans installments for full and partial applications', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 MultiInst CN Partner' });
  db = partner.db;
  const term = create(db, 'account.payment.term', {
    name: '50/50 Split',
    line_ids: [
      { value_type: 'percent', value: 50, nb_days: 0, delay_type: 'days_after' },
      { value_type: 'percent', value: 50, nb_days: 30, delay_type: 'days_after' },
    ],
  });
  db = term.db;

  // Part A: Full application of $100 two-installment ($50 + $50) credit note to $100 invoice
  const invA = makeInv(db, { partner_id: partner.id, price_unit: 100, invoice_date: '2026-04-01' });
  const cnA = makeInv(invA.db, {
    move_type: 'out_refund',
    partner_id: partner.id,
    price_unit: 100,
    invoice_date: '2026-04-02',
    invoice_payment_term_id: term.id,
  });
  const afterFull = sync(cnA.db, applyCreditNote(cnA.db, cnA.id, invA.id, '2026-04-05'));
  const invARec = read(afterFull, 'account.move', invA.id);
  const cnARec = read(afterFull, 'account.move', cnA.id);
  assert.equal(invARec.amount_residual, 0);
  assert.equal(cnARec.amount_residual, 0);
  assert.equal(invARec.payments[0].partial_reconcile_ids.length, 2);
  assert.deepEqual(invARec.payments[0].partial_reconcile_ids, cnARec.payments[0].partial_reconcile_ids);
  const cnACpIndices = cnARec.line_ids.flatMap((l, idx) => (l.account_id === invoiceCounterpartAccount(afterFull, cnARec) ? [idx] : []));
  assert.equal(cnACpIndices.length, 2);
  const fullLinks = invARec.payments[0].partial_reconcile_ids.map((id) => read(afterFull, 'account.partial.reconcile', id));
  assert.deepEqual(fullLinks.map((l) => l.amount), [50, 50]);
  assert.deepEqual(fullLinks.map((l) => l.credit_line_index), cnACpIndices);

  const cnAItems = reconciledJournalItems(afterFull, cnARec, { partialMatching: true });
  assert.match(cnAItems[cnACpIndices[0]].matching_number, /^A\d+$/);
  assert.equal(cnAItems[cnACpIndices[0]].matching_number, cnAItems[cnACpIndices[1]].matching_number);

  // Part B: Partial application ($75) crossing credit-note installment boundary ($50 + $50) on a 2-installment invoice ($60 + $40)
  const term6040 = create(afterFull, 'account.payment.term', {
    name: '60/40 Split',
    line_ids: [
      { value_type: 'percent', value: 60, nb_days: 0, delay_type: 'days_after' },
      { value_type: 'percent', value: 40, nb_days: 30, delay_type: 'days_after' },
    ],
  });
  const invB = makeInv(term6040.db, {
    partner_id: partner.id,
    price_unit: 100,
    invoice_date: '2026-04-03',
    invoice_payment_term_id: term6040.id,
  });
  const cnB = makeInv(invB.db, {
    move_type: 'out_refund',
    partner_id: partner.id,
    price_unit: 100,
    invoice_date: '2026-04-04',
    invoice_payment_term_id: term.id,
  });
  const afterPartial = sync(cnB.db, applyCreditNote(cnB.db, cnB.id, invB.id, '2026-04-06', 75));
  const invBRec = read(afterPartial, 'account.move', invB.id);
  const cnBRec = read(afterPartial, 'account.move', cnB.id);
  assert.equal(invBRec.amount_residual, 25);
  assert.equal(cnBRec.amount_residual, 25);
  assert.equal(invBRec.payments[0].partial_reconcile_ids.length, 3);
  assert.deepEqual(invBRec.payments[0].partial_reconcile_ids, cnBRec.payments[0].partial_reconcile_ids);
  const partialLinks = invBRec.payments[0].partial_reconcile_ids.map((id) => read(afterPartial, 'account.partial.reconcile', id));
  assert.deepEqual(partialLinks.map((l) => l.amount), [50, 10, 15]);
  const cnBCpIndices = cnBRec.line_ids.flatMap((l, idx) => (l.account_id === invoiceCounterpartAccount(afterPartial, cnBRec) ? [idx] : []));
  const cnBItems = reconciledJournalItems(afterPartial, cnBRec, { partialMatching: true });
  assert.equal(cnBItems[cnBCpIndices[0]].amount_residual, 0);
  assert.equal(cnBItems[cnBCpIndices[1]].amount_residual, -25);
  assert.match(cnBItems[cnBCpIndices[0]].matching_number, /^P\d+$/);
});

test('14. cumulative rounding across three foreign-currency installments allows full payment via sync', () => {
  let db = seed();
  const eur = create(db, 'res.currency', {
    name: 'RND3EUR',
    symbol: '€',
    rounding: 0.01,
    rate_ids: [
      { date: '2026-04-01', rate: 100 / 100.02 },
      { date: '2026-04-10', rate: 100 / 105 },
    ],
  });
  db = eur.db;
  const partner = create(db, 'res.partner', { name: 'Recon1 CumulRound Partner' });
  db = partner.db;
  const term = create(db, 'account.payment.term', {
    name: 'Thirds 33.33/33.33/33.34',
    line_ids: [
      { value_type: 'percent', value: 33.33, nb_days: 0, delay_type: 'days_after' },
      { value_type: 'percent', value: 33.33, nb_days: 30, delay_type: 'days_after' },
      { value_type: 'percent', value: 33.34, nb_days: 60, delay_type: 'days_after' },
    ],
  });
  db = term.db;

  // Same-rate full payment: 100 EUR booked at 100.02 USD across installments (33.34, 33.33, 33.35)
  const inv = makeInv(db, {
    partner_id: partner.id,
    currency_id: eur.id,
    price_unit: 100,
    invoice_date: '2026-04-01',
    invoice_payment_term_id: term.id,
  });
  const invRec = read(inv.db, 'account.move', inv.id);
  const cpAcc = invoiceCounterpartAccount(inv.db, invRec);
  const cpLines = invRec.line_ids.filter((l) => l.account_id === cpAcc);
  assert.deepEqual(cpLines.map((l) => l.debit), [33.34, 33.33, 33.35]);

  const paidDb = sync(inv.db, payMove(inv.db, inv.id, 100, '2026-04-01'));
  const paidInv = read(paidDb, 'account.move', inv.id);
  assert.equal(paidInv.amount_residual, 0);
  assert.ok(['paid', 'in_payment'].includes(paidInv.payment_state));
  assert.equal(paidInv.payments[0].partial_reconcile_ids.length, 3);
  const links = paidInv.payments[0].partial_reconcile_ids.map((id) => read(paidDb, 'account.partial.reconcile', id));
  assert.deepEqual(links.map((l) => l.amount), [33.34, 33.33, 33.35]);
  const paidItems = reconciledJournalItems(paidDb, paidInv, { partialMatching: true });
  for (const l of links) {
    assert.match(paidItems[l.debit_line_index].matching_number, /^A\d+$/);
  }

  // Different-rate full payment with FX entry across the same 3 cumulatively rounded installments
  const invFx = makeInv(paidDb, {
    partner_id: partner.id,
    currency_id: eur.id,
    price_unit: 100,
    invoice_date: '2026-04-01',
    invoice_payment_term_id: term.id,
  });
  const paidFxDb = sync(invFx.db, payMove(invFx.db, invFx.id, 100, '2026-04-10'));
  const paidFxInv = read(paidFxDb, 'account.move', invFx.id);
  assert.equal(paidFxInv.amount_residual, 0);
  const fxLinks = paidFxInv.payments[0].partial_reconcile_ids.map((id) => read(paidFxDb, 'account.partial.reconcile', id));
  assert.deepEqual(fxLinks.map((l) => l.amount), [33.34, 33.33, 33.35]);
});

test('15. moveInvariant rejects array-only unrelated partial_reconcile_ids and mismatched singular/array links', () => {
  let db = seed();
  const partner = create(db, 'res.partner', { name: 'Recon1 Link Validation Partner' });
  db = partner.db;
  const inv1 = makeInv(db, { partner_id: partner.id, price_unit: 100, invoice_date: '2026-04-01' });
  const paid1 = payMove(inv1.db, inv1.id, 100, '2026-04-02');
  const unrelatedPartialId = read(paid1, 'account.move', inv1.id).payments[0].partial_reconcile_id;

  const inv2 = makeInv(paid1, { partner_id: partner.id, price_unit: 100, invoice_date: '2026-04-03' });
  const bnk = search(inv2.db, 'account.journal').find((j) => j.code === 'BNK1');
  const pmt2 = create(inv2.db, 'account.payment', {
    partner_id: partner.id,
    partner_type: 'customer',
    payment_type: 'inbound',
    journal_id: bnk.id,
    amount: 100,
    date: '2026-04-04',
  });
  const postedPmt2 = postPayment(pmt2.db, read(pmt2.db, 'account.payment', pmt2.id));
  const pmt2MoveId = read(postedPmt2, 'account.payment', pmt2.id).move_id;

  // 15a: array-only partial_reconcile_ids pointing to unrelated partial must fail sync
  const arrayOnlyForged = {
    ...postedPmt2,
    records: {
      ...postedPmt2.records,
      'account.move': postedPmt2.records['account.move'].map((m) => (
        m.id === inv2.id
          ? {
              ...m,
              amount_paid: 100,
              payment_date: '2026-04-04',
              payments: [{ id: 1, date: '2026-04-04', amount: 100, move_id: pmt2MoveId, company_amount: 100, partial_reconcile_ids: [unrelatedPartialId] }],
            }
          : m
      )),
    },
  };
  assert.throws(() => sync(postedPmt2, arrayOnlyForged), /partial reconciliation/i);

  // 15b: valid partial_reconcile_id paired with mismatched or duplicate partial_reconcile_ids must fail sync
  const applied = applyPaymentCredit(postedPmt2, pmt2.id, inv2.id, '2026-04-04');
  const validPartialId = read(applied, 'account.move', inv2.id).payments[0].partial_reconcile_id;

  const mismatchedForged = {
    ...postedPmt2,
    records: {
      ...applied.records,
      'account.move': applied.records['account.move'].map((m) => (
        m.id === inv2.id
          ? {
              ...m,
              payments: m.payments.map((r) => ({
                ...r,
                partial_reconcile_id: validPartialId,
                partial_reconcile_ids: [unrelatedPartialId, validPartialId],
              })),
            }
          : m
      )),
    },
  };
  assert.throws(() => sync(postedPmt2, mismatchedForged), /partial reconciliation/i);

  const duplicateForged = {
    ...postedPmt2,
    records: {
      ...applied.records,
      'account.move': applied.records['account.move'].map((m) => (
        m.id === inv2.id
          ? {
              ...m,
              payments: m.payments.map((r) => ({
                ...r,
                partial_reconcile_id: validPartialId,
                partial_reconcile_ids: [validPartialId, validPartialId],
              })),
            }
          : m
      )),
    },
  };
  assert.throws(() => sync(postedPmt2, duplicateForged), /partial reconciliation|partial_reconcile_ids/i);
});

test('16. direct reset of unpaid invoice with active stock interim partial fails sync; atomic resetMove succeeds', () => {
  let db = write(seed(), 'res.company', 1, { anglo_saxon_accounting: true });
  const product = create(db, 'product', { name: 'Recon1 Interim Item', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 });
  db = receive(product.db, product.id, 4, 10);
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 4, price_unit: 20, tax: 0 }] });
  const runSaleBtn = (d, label) => salesModels['sale.order'].form.buttons.find((b) => b.label === label).run(d, read(d, 'sale.order', sale.id)).db;
  db = runSaleBtn(sale.db, 'Confirm');
  const pick = search(db, 'stock.picking').find((item) => item.sale_id === sale.id);
  db = salesModels['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', pick.id)).db;
  db = runSaleBtn(db, 'Create Invoice');
  const inv = search(db, 'account.move').find((m) => m.sale_id === sale.id);
  db = postMove(db, inv.id);

  const postedInv = read(db, 'account.move', inv.id);
  assert.equal(postedInv.amount_paid, 0);
  assert.equal((postedInv.payments ?? []).length, 0);
  const interimPartial = (db.records['account.partial.reconcile'] ?? []).find(
    (g) => g && g.active !== false && !g.reversed && (g.debit_move_id === inv.id || g.credit_move_id === inv.id),
  );
  assert.ok(interimPartial, 'stock interim reconciliation link exists on unpaid invoice');

  // 16a: direct forged reset to draft without deactivating the active partial must fail sync
  const forgedReset = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === inv.id ? { ...m, state: 'draft', line_ids: [] } : m)),
    },
  };
  assert.throws(() => sync(db, forgedReset), /unreconciled|settlement|reconcil/i);

  // 16b: atomic release + reset via resetMove succeeds through sync
  const resetDb = sync(db, resetMove(db, inv.id).db);
  assert.equal(read(resetDb, 'account.move', inv.id).state, 'draft');
  assert.equal(read(resetDb, 'account.move', inv.id).line_ids.length, 0);
  assert.equal(read(resetDb, 'account.partial.reconcile', interimPartial.id).active, false);
  assert.equal(read(resetDb, 'account.partial.reconcile', interimPartial.id).reversed, true);
});
