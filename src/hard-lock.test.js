import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { payMove } from './models/accounting.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';

const LOCK = '2026-12-31';
const clearOpenItemsThrough = (db, lockDate) => ({
  ...db,
  records: {
    ...db.records,
    'account.move': (db.records['account.move'] ?? []).filter((m) => !(m.state === 'draft' && (m.date ?? m.invoice_date ?? '') <= lockDate)),
    'account.bank.statement.line': (db.records['account.bank.statement.line'] ?? []).filter((l) => !(l.state !== 'reconciled' && (l.date ?? '') <= lockDate)),
  },
});
const locked = () => {
  let db = clearOpenItemsThrough(seed(), LOCK);
  const usd = db.records['res.currency'].find((c) => c.name === 'USD');
  db = create(db, 'res.company', { id: 2, name: 'Second Co', currency_id: usd.id }).db;
  return write({ ...db, settings: { ...db.settings, lock_date: LOCK, hard_lock_date: LOCK } }, 'res.company', 1, { lock_date: LOCK, hard_lock_date: LOCK });
};
const invoiceIn = (db) => db.records['account.move'].map((m) => read(db, 'account.move', m.id))
  .find((m) => m.state === 'posted' && m.move_type === 'out_invoice' && m.invoice_date <= LOCK && m.amount_residual > 0);
const save = (db, next) => applyDiff(db, diffDb(db, next), { author: 'clerk', isAdmin: false });

test('a hard-locked entry cannot be marked paid, archived, or moved to another company or journal', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-15T12:00:00Z') });
  try {
  const db = locked();
  const inv = invoiceIn(db);
  assert.ok(inv, 'seed has a posted invoice in the locked period');
  for (const vals of [
    { amount_paid: inv.amount_total },
    { amount_paid: inv.amount_total, payments: [...(inv.payments ?? []), { date: '2026-06-01', amount: inv.amount_total }], payment_date: '2026-06-01' },
    { active: false },
    { company_id: 2 },
    { journal_id: 99 },
    { fiscal_position_id: 1 },
  ]) {
    assert.throws(() => save(db, write(db, 'account.move', inv.id, vals)), /locked/, JSON.stringify(vals));
  }
  } finally {
    t.mock.timers.reset();
  }
});

test('a payment dated after the lock still settles a locked invoice', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-15T12:00:00Z') });
  try {
  const db = locked();
  const inv = invoiceIn(db);
  const paid = payMove(db, inv.id, inv.amount_residual, '2027-01-05');
  const saved = save(db, paid);
  assert.equal(read(saved, 'account.move', inv.id).payment_state, 'paid');
  } finally {
    t.mock.timers.reset();
  }
});

test('a payment cannot be booked into, or changed inside, the locked period', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-15T12:00:00Z') });
  try {
  const db = locked();
  const inv = invoiceIn(db);
  assert.throws(() => save(db, payMove(db, inv.id, inv.amount_residual, '2026-06-01')), /locked/);
  const vals = { state: 'posted', amount: 10, date: '2026-06-01', payment_type: 'inbound' };
  assert.throws(() => create(db, 'account.payment', vals), /locked/);
  const forged = { upserts: { 'account.payment': [{ id: 900, ...vals }] }, deletes: {}, messages: [], removedMessages: [] };
  assert.throws(() => applyDiff(db, forged, { author: 'clerk', isAdmin: false }), /locked/);
  const draft = create(db, 'account.payment', { state: 'draft', amount: 10, date: '2026-06-01', payment_type: 'inbound' });
  assert.doesNotThrow(() => save(db, draft.db));
  } finally {
    t.mock.timers.reset();
  }
});

test('a forged payment object cannot mark a locked invoice paid', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-15T12:00:00Z') });
  try {
  const db = locked();
  const inv = invoiceIn(db);
  const other = db.records['account.move'].find((m) => m.state === 'posted' && m.id !== inv.id && !(m.line_ids ?? []).some((l) => l.partner_id === inv.partner_id));
  for (const forged of [{ date: '2027-01-05', amount: inv.amount_residual }, { date: '2027-01-05', amount: inv.amount_residual, move_id: other?.id ?? 999999 }]) {
    const vals = { amount_paid: (Number(inv.amount_paid) || 0) + inv.amount_residual, payment_date: '2027-01-05', payments: [...(inv.payments ?? []), forged] };
    const next = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, ...vals } : m) } };
    assert.throws(() => save(db, next), /locked|posted journal entry/, JSON.stringify(forged));
  }
  } finally {
    t.mock.timers.reset();
  }
});

test('an early-payment discount after the lock settles a locked invoice', async () => {
  const { payWithDiscount } = await import('./models/accounting.js');
  const { search } = await import('./orm.js');
  const base = seed();
  const term = search(base, 'account.payment.term').find((t) => t.name === '2/7 Net 30').id;
  const made = create(base, 'account.move', { move_type: 'out_invoice', partner_id: 3, invoice_date: '2026-12-30', invoice_payment_term_id: term, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  const { models } = await import('./models/index.js');
  const posted = models['account.move'].form.buttons.find((b) => b.label === 'Confirm').run(made.db, read(made.db, 'account.move', made.id)).db;
  const db = write({ ...clearOpenItemsThrough(posted, LOCK), settings: { ...posted.settings, lock_date: LOCK, hard_lock_date: LOCK } }, 'res.company', 1, { lock_date: LOCK, hard_lock_date: LOCK });
  const saved = save(db, payWithDiscount(db, made.id, 98, '2027-01-02'));
  assert.equal(read(saved, 'account.move', made.id).amount_residual, 0);
});

test('posted payments and reconciled bank lines inside the lock cannot be deleted or renumbered', () => {
  const db = locked();
  const pay = { id: 9001, name: 'PBNK1/2026/9001', state: 'posted', amount: 10, date: '2026-06-01', payment_type: 'inbound', partner_type: 'customer' };
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const line = { id: 9002, journal_id: bankJournal.id, payment_ref: 'Old', state: 'reconciled', amount: 10, date: '2026-06-01', unique_import_id: 'abc' };
  const withThem = { ...db, records: { ...db.records, 'account.payment': [...(db.records['account.payment'] ?? []), pay], 'account.bank.statement.line': [...(db.records['account.bank.statement.line'] ?? []), line] } };
  const opts = { author: 'clerk', isAdmin: false };
  assert.throws(() => applyDiff(withThem, { upserts: {}, deletes: { 'account.payment': [pay.id] } }, opts), /locked/);
  assert.throws(() => applyDiff(withThem, { upserts: {}, deletes: { 'account.bank.statement.line': [line.id] } }, opts), /locked/);
  assert.throws(() => applyDiff(withThem, { upserts: { 'account.payment': [{ ...pay, name: 'X' }] } }, opts), /locked/);
  assert.throws(() => applyDiff(withThem, { upserts: { 'account.payment': [{ ...pay, partner_type: 'supplier' }] } }, opts), /locked/);
  assert.throws(() => applyDiff(withThem, { upserts: { 'account.bank.statement.line': [{ ...line, unique_import_id: 'xyz' }] } }, opts), /locked/);
});
