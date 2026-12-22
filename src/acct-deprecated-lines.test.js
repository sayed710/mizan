// Odoo 18's account.account `deprecated` flag: once it survives sync, a deprecated account is refused on new
// journal items, invoice lines and write-off counterparts exactly like an archived one (Odoo 18
// account.move.line `_check_constrains_account_id_journal_id` and `write`, account.move `_post`), while the
// workflows that legitimately carry it from a posted origin (payments, reversals, credit notes) still post.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { creditNote, payMove, postMove, settleWriteoff } from './models/accounting.js';
import { eligibleCounterpart } from './models/bank.js';
import { accountId, postEntry } from './models/ledger.js';
import { reverseEntry } from './models/pay.js';
import { applyDiff, diffDb } from './sync.js';

const DEPRECATED = /Deprecated accounts cannot be selected on journal items or invoice lines/;
const move = (db, id) => read(db, 'account.move', id);

function setup() {
  let db = seed();
  const cash = accountId(db, '101401');
  const writeoff = accountId(db, '600000');
  const rec = create(db, 'account.account', { code: '121980', name: 'Old Receivable', account_type: 'asset_receivable', reconcile: true, company_id: 1 });
  const inc = create(rec.db, 'account.account', { code: '400980', name: 'Old Income', account_type: 'income', company_id: 1 });
  const misc = create(inc.db, 'account.account', { code: '699980', name: 'Old Expense', account_type: 'expense', company_id: 1 });
  const partner = create(misc.db, 'res.partner', { name: 'Old Customer', property_account_receivable_id: rec.id });
  db = partner.db;
  const postedInvoice = (base) => {
    const inv = create(base, 'account.move', {
      move_type: 'out_invoice', partner_id: partner.id, company_id: 1, invoice_date: '2026-01-10', invoice_date_due: '2026-01-10',
      invoice_line_ids: [{ name: 'Service', account_id: inc.id, qty: 1, price_unit: 100 }],
    });
    return { db: postMove(inv.db, inv.id), id: inv.id };
  };
  const forPay = postedInvoice(db);
  const forWriteoff = postedInvoice(forPay.db);
  const forCredit = postedInvoice(forWriteoff.db);
  const manual = postEntry(forCredit.db, { journal: 'MISC', company: 1, date: '2026-01-10', ref: 'Old entry', lines: [{ account: inc.id, debit: 25 }, { account: cash, credit: 25 }] });
  const before = manual.db;
  // Deprecate through a server sync so the flag is the one that survived sanitization.
  let after = before;
  for (const id of [rec.id, inc.id, misc.id]) after = write(after, 'account.account', id, { deprecated: true });
  db = applyDiff(before, diffDb(before, after), { isAdmin: true });
  for (const id of [rec.id, inc.id, misc.id]) assert.equal(read(db, 'account.account', id).deprecated, true, 'deprecated survives sync');
  return { db, cash, writeoff, rec: rec.id, inc: inc.id, misc: misc.id, partner: partner.id, forPay: forPay.id, forWriteoff: forWriteoff.id, forCredit: forCredit.id, manual: manual.id };
}

test('deprecated accounts that survived sync are refused on new journal items and invoice lines', () => {
  const s = setup();
  assert.throws(() => postEntry(s.db, { journal: 'MISC', company: 1, date: '2026-02-15', lines: [{ account_id: s.misc, debit: 50 }, { account_id: s.cash, credit: 50 }] }), DEPRECATED);
  assert.throws(() => create(s.db, 'account.move', {
    move_type: 'entry', company_id: 1, date: '2026-02-15',
    line_ids: [{ account_id: s.misc, debit: 50, credit: 0 }, { account_id: s.cash, debit: 0, credit: 50 }],
  }), DEPRECATED);
  assert.throws(() => create(s.db, 'account.move', {
    move_type: 'out_invoice', partner_id: s.partner, company_id: 1, invoice_date: '2026-02-15',
    invoice_line_ids: [{ name: 'New', account_id: s.inc, qty: 1, price_unit: 50 }],
  }), DEPRECATED);

  // A draft credit note keeps the lines copied from its posted origin, but a newly added deprecated line is refused.
  const cn = creditNote(s.db, move(s.db, s.forCredit), { date: '2026-02-15' });
  assert.throws(() => write(cn.db, 'account.move', cn.id, {
    invoice_line_ids: [...move(cn.db, cn.id).invoice_line_ids, { name: 'Added', account_id: s.misc, qty: 1, price_unit: 10 }],
  }), DEPRECATED);
  const cnPosted = postMove(cn.db, cn.id);
  assert.equal(move(cnPosted, cn.id).state, 'posted');
  assert.equal(move(applyDiff(s.db, diffDb(s.db, cnPosted)), cn.id).state, 'posted');

  // A client sync forging a manual entry on a deprecated account is refused by the server too.
  const forgedDb = create(s.db, 'account.move', { move_type: 'entry', company_id: 1, date: '2026-02-15', line_ids: [{ account_id: s.cash, debit: 5, credit: 0 }, { account_id: s.cash, debit: 0, credit: 5 }] });
  const forged = { ...move(forgedDb.db, forgedDb.id), line_ids: [{ account_id: s.misc, debit: 5, credit: 0 }, { account_id: s.cash, debit: 0, credit: 5 }] };
  const forgedState = { ...forgedDb.db, records: { ...forgedDb.db.records, 'account.move': forgedDb.db.records['account.move'].map((m) => (m.id === forged.id ? forged : m)) } };
  assert.throws(() => applyDiff(s.db, diffDb(s.db, forgedState), { isAdmin: true }), DEPRECATED);

  // Pickers hide them.
  const invoiceLineAccount = models['account.move'].fields.invoice_line_ids.fields.account_id;
  assert.equal(invoiceLineAccount.domain(read(s.db, 'account.account', s.inc), { company_id: 1 }, s.db), false);
  assert.equal(invoiceLineAccount.domain(read(s.db, 'account.account', s.cash), { company_id: 1 }, s.db), true);
});

test('deprecated accounts are refused as write-off and bank counterparts', () => {
  const s = setup();
  assert.equal(eligibleCounterpart(read(s.db, 'account.account', s.misc), 1), false);
  assert.equal(eligibleCounterpart(read(s.db, 'account.account', s.writeoff), 1), true);
  assert.throws(() => settleWriteoff(s.db, s.forWriteoff, 100, 100, '2026-02-15', { accountId: s.misc, label: 'Deprecated WO' }), DEPRECATED);
  const done = settleWriteoff(s.db, s.forWriteoff, 100, 100, '2026-02-15', { accountId: s.writeoff, label: 'WO' }).db;
  assert.equal(move(done, s.forWriteoff).payment_state, 'paid');
});

test('workflows carrying a deprecated account from a posted origin still post and sync', () => {
  const s = setup();
  const paid = payMove(s.db, s.forPay, 100, '2026-02-15');
  assert.equal(move(paid, s.forPay).payment_state, 'paid');
  assert.equal(move(applyDiff(s.db, diffDb(s.db, paid)), s.forPay).payment_state, 'paid');
  const reversed = reverseEntry(s.db, move(s.db, s.manual), '2026-02-15');
  assert.equal(move(reversed.db, reversed.id).reversed_entry_id, s.manual);
  assert.equal(move(reversed.db, reversed.id).state, 'posted');
});
