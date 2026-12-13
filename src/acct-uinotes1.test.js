import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create } from './orm.js';
import { payMove, postMove } from './models/accounting.js';
import { journalItems } from './models/ledger.js';
import { seed } from './seed.js';

function invoice() {
  const inv = create(seed(), 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 1000, tax_ids: [] }] });
  return { db: postMove(inv.db, inv.id), id: inv.id };
}

const numbers = (db, moveIds) => journalItems(db, {})
  .filter((line) => moveIds.includes(line.move_id) && line.matching_number)
  .map((line) => [line.move_id, line.matching_number]);

test('a partially paid invoice and its payment share a partial matching number', () => {
  const { db: posted, id } = invoice();
  const db = payMove(posted, id, 400, '2026-12-05');
  const payment = db.records['account.move'].at(-1).id;
  const found = numbers(db, [id, payment]);
  assert.equal(found.length, 2, 'the invoice and payment receivable lines are numbered');
  assert.match(found[0][1], /^PM\d+\.\d+$/);
  assert.equal(found[0][1], found[1][1]);
});

test('paying the rest turns the group into a full matching number for every line', () => {
  const { db: posted, id } = invoice();
  let db = payMove(posted, id, 400, '2026-12-05');
  const first = db.records['account.move'].at(-1).id;
  db = payMove(db, id, 600, '2026-12-06');
  const second = db.records['account.move'].at(-1).id;
  const found = numbers(db, [id, first, second]);
  assert.equal(found.length, 3);
  assert.ok(found.every(([, code]) => code.startsWith(`AM${first}.`) && code === found[0][1]));
});

test('an invoice created from a sale order labels its lines with the product', async () => {
  const { models } = await import('./models/index.js');
  const { read, search } = await import('./orm.js');
  let db = seed();
  const product = search(db, 'product').find((p) => p.type === 'service' && p.sale_ok !== false) ?? search(db, 'product')[0];
  const order = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 1, price_unit: 50, tax: 0 }] });
  db = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(order.db, read(order.db, 'sale.order', order.id)).db;
  const invoiced = models['sale.order'].form.buttons.find((b) => b.label === 'Create Invoice').run(db, read(db, 'sale.order', order.id));
  const move = search(invoiced.db, 'account.move').find((m) => m.invoice_origin === read(db, 'sale.order', order.id).name);
  assert.equal(move.invoice_line_ids[0].name, product.name);
});

function installmentInvoice() {
  const inv = create(seed(), 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, invoice_payment_term_id: 3, invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 1000, tax_ids: [] }] });
  return { db: postMove(inv.db, inv.id), id: inv.id };
}

test('a payment of the first installment leaves the unpaid installment out of its group', () => {
  const { db: posted, id } = installmentInvoice();
  const receivables = posted.records['account.move'].find((m) => m.id === id).line_ids.map((l, i) => [l, i]).filter(([l]) => l.debit > 0);
  assert.equal(receivables.length, 2, 'two installments');
  const first = Math.min(...receivables.map(([l]) => l.debit));
  const db = payMove(posted, id, first, '2026-12-05');
  const lines = journalItems(db, {}).filter((l) => l.move_id === id && l.debit > 0);
  assert.equal(lines.filter((l) => l.matching_number).length, 1, 'only the paid installment is numbered');
  assert.match(lines.find((l) => l.matching_number).matching_number, /^AM/);
});

/** Post an entry with the given receivable credit lines and record it on invoices as applied credit. */
function applyEntry(db, lines, applications) {
  const id = Math.max(...db.records['account.move'].map((m) => m.id)) + 1;
  const misc = db.records['account.journal'].find((j) => j.type === 'general');
  const credit = lines.reduce((s, l) => s + l.credit, 0);
  const entry = { id, name: `MISC/TEST/${id}`, move_type: 'entry', state: 'posted', company_id: 1, journal_id: misc.id, date: '2026-12-05',
    line_ids: [...lines, { account_id: misc.default_account_id ?? lines[0].account_id, debit: credit, credit: 0 }] };
  const moves = db.records['account.move'].map((m) => {
    const apply = applications.find((a) => a.invoice === m.id);
    return apply ? { ...m, amount_paid: (Number(m.amount_paid) || 0) + apply.amount, payments: [...(m.payments ?? []), { id: 1, date: '2026-12-05', amount: apply.amount, company_amount: apply.amount, move_id: id }] } : m;
  });
  return { db: { ...db, records: { ...db.records, 'account.move': [...moves, entry] } }, id };
}

const receivableOf = (db, id) => db.records['account.move'].find((m) => m.id === id).line_ids.find((l) => l.debit > 0).account_id;

test('only the entry line an application reached joins the invoice group, and it is fully matched', () => {
  const { db: posted, id } = invoice();
  const ar = receivableOf(posted, id);
  const { db, id: entry } = applyEntry(posted, [{ account_id: ar, partner_id: 1, debit: 0, credit: 1000 }, { account_id: ar, partner_id: 1, debit: 0, credit: 200 }], [{ invoice: id, amount: 1000 }]);
  const found = numbers(db, [id, entry]);
  assert.equal(found.length, 2, 'the invoice and the applied line, not the excess');
  assert.ok(found.every(([, code]) => code === `AM${entry}.0`));
});

test('two invoices settled by different lines of one entry keep separate numbers', () => {
  let { db, id: a } = invoice();
  const second = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 2, invoice_date: '2026-12-01', date: '2026-12-01', company_id: 1, invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 500, tax_ids: [] }] });
  db = postMove(second.db, second.id);
  const ar = receivableOf(db, a);
  const applied = applyEntry(db, [{ account_id: ar, partner_id: 1, debit: 0, credit: 1000 }, { account_id: ar, partner_id: 2, debit: 0, credit: 500 }], [{ invoice: a, amount: 1000 }, { invoice: second.id, amount: 500 }]);
  const codes = new Map(numbers(applied.db, [a, second.id]));
  assert.notEqual(codes.get(a), codes.get(second.id));
});

test('a line of a contact under the invoice partner joins the group', () => {
  const { db: posted, id } = invoice();
  const contact = create(posted, 'res.partner', { name: 'Billing Contact', parent_id: 1 });
  const ar = receivableOf(contact.db, id);
  const { db, id: entry } = applyEntry(contact.db, [{ account_id: ar, partner_id: contact.id, debit: 0, credit: 1000 }], [{ invoice: id, amount: 1000 }]);
  assert.equal(numbers(db, [id, entry]).length, 2);
});

test('the asset board shows its entry without an input but keeps it an ordinary field', async () => {
  const { models } = await import('./models/index.js');
  const board = models['account.asset'].fields.depreciation_ids.fields;
  assert.equal(board.move_id.displayOnly, true);
  assert.equal(board.move_id.readonly, undefined);
});
