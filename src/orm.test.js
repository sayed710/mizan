import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, applyFilters, create, formatTrackingChange, groupRecords, matches, messagesOf, read, search, unlink, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { postEntry } from './models/ledger.js';
import { collectAuditTrailRows } from './models/auditTrail.js';

const runButton = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));

test('create assigns sequence and defaults', () => {
  const db0 = seed();
  const { db, id } = create(db0, 'sale.order', { partner_id: 1 });
  const so = read(db, 'sale.order', id);
  assert.equal(so.name, 'S00004');
  assert.equal(so.state, 'draft');
  assert.equal(so.amount_total, 0);
});

test('required fields are enforced', () => {
  assert.throws(() => create(seed(), 'crm.lead', { name: '' }), /Opportunity is required/);
});

test('order totals include tax', () => {
  const so = read(seed(), 'sale.order', 1);
  const untaxed = 40 * 210 + 8 * 45;
  assert.equal(so.amount_untaxed, untaxed);
  assert.equal(Math.round(so.amount_total * 100), Math.round(untaxed * 1.14 * 100));
});

test('stage change writes a tracking message and does not mutate input', () => {
  const db0 = seed();
  const db1 = write(db0, 'crm.lead', 1, { stage_id: 2 });
  assert.equal(read(db0, 'crm.lead', 1).stage_id, 1);
  assert.equal(read(db1, 'crm.lead', 1).stage_id, 2);
  assert.match(messagesOf(db1, 'crm.lead', 1)[0].body, /Stage: New → Qualified/);
});

test('archived records are hidden, unlink removes', () => {
  let db = write(seed(), 'crm.lead', 2, { active: false });
  assert.ok(!search(db, 'crm.lead').some((r) => r.id === 2));
  db = unlink(db, 'crm.lead', [1]);
  assert.equal(read(db, 'crm.lead', 1), undefined);
});

test('text search matches related partner names and tags', () => {
  const db = seed();
  const lead = read(db, 'crm.lead', 1);
  assert.ok(matches(db, 'crm.lead', lead, ['nile']));
  assert.ok(matches(db, 'crm.lead', lead, ['product']));
  assert.ok(!matches(db, 'crm.lead', lead, ['zzz']));
});

test('groupRecords keeps selection order and empty stages', () => {
  const db = seed();
  const groups = groupRecords(db, 'crm.lead', search(db, 'crm.lead'), 'stage_id');
  assert.deepEqual(groups.map((g) => g.key), [1, 2, 3, 4]);
  assert.deepEqual(groups.map((g) => g.label), ['New', 'Qualified', 'Proposition', 'Won']);
  assert.equal(aggregate(groups[0].records, '__count'), 2);
  assert.equal(aggregate(groups[0].records, 'expected_revenue'), 50500);
});

test('filters OR within a group and AND across groups', () => {
  const db = seed();
  const leads = search(db, 'crm.lead');
  assert.equal(applyFilters('crm.lead', leads, ['won']).length, 1);
  assert.equal(applyFilters('crm.lead', leads, ['won', 'ongoing']).length, leads.length);
  assert.equal(applyFilters('crm.lead', leads, ['unassigned', 'won']).length, 0);
});

test('confirming a sale creates a delivery; stock leaves only when it is validated (same for PO receipts)', () => {
  let db = seed();
  const before = read(db, 'product', 1).qty_available;
  db = runButton(db, 'sale.order', 1, 'Confirm').db;
  assert.equal(read(db, 'product', 1).qty_available, before);
  const delivery = search(db, 'stock.picking').find((p) => p.sale_id === 1);
  assert.deepEqual(delivery.move_ids, [{ product_id: 1, qty: 40, so_line: 0 }]); // service line (installation) is not shipped
  db = runButton(db, 'stock.picking', delivery.id, 'Validate').db;
  assert.equal(read(db, 'product', 1).qty_available, before - 40);
  const { db: db2, id } = create(db, 'purchase.order', { partner_id: 7, order_line: [{ product_id: 1, qty: 10, price_unit: 120, tax: 14 }] });
  let db3 = runButton(db2, 'purchase.order', id, 'Confirm Order').db;
  const receipt = search(db3, 'stock.picking').find((p) => p.purchase_id === id);
  db3 = runButton(db3, 'stock.picking', receipt.id, 'Validate').db;
  assert.equal(read(db3, 'product', 1).qty_available, before - 30);
  assert.equal(read(db3, 'purchase.order', id).receipt_done, true);
});

test('line discounts reduce the untaxed amount', () => {
  const { db, id } = create(seed(), 'sale.order', { partner_id: 1, order_line: [{ product_id: 1, qty: 10, price_unit: 100, discount: 10, tax: 14 }] });
  const so = read(db, 'sale.order', id);
  assert.equal(so.amount_untaxed, 900);
  assert.equal(Math.round(so.amount_total * 100), 102600);
});

test('invoice from sale order, posting numbers it, payment state follows amount paid', () => {
  let db = seed();
  const res = runButton(db, 'sale.order', 3, 'Create Invoice');
  db = res.db;
  const inv = search(db, 'account.move').find((m) => m.sale_id === 3);
  assert.match(res.go, new RegExp(`/invoices/${inv.id}$`));
  assert.equal(inv.state, 'draft');
  db = runButton(db, 'account.move', inv.id, 'Confirm').db;
  const posted = read(db, 'account.move', inv.id);
  // INV uses invoice_sequence_next_number across years unless sequence_override_regex is configured.
  const year = posted.invoice_date.slice(0, 4);
  const numbered = search(db, 'account.move').filter((m) => m.id !== inv.id && /^INV\/\d{4}\//.test(m.name ?? '')).length;
  assert.equal(posted.name, `INV/${year}/${String(numbered + 1).padStart(5, '0')}`);
  assert.equal(posted.payment_state, 'not_paid');
  const settled = postEntry(db, { journal: 'BNK1', ref: 'pay', lines: [{ account: '101401', debit: posted.amount_total }, { account: '121000', credit: posted.amount_total, partner_id: posted.partner_id }] });
  db = write(settled.db, 'account.move', inv.id, { amount_paid: posted.amount_total, payments: [{ date: read(settled.db, 'account.move', settled.id).invoice_date, amount: posted.amount_total, move_id: settled.id }] });
  assert.equal(read(db, 'account.move', inv.id).payment_state, 'paid');
  assert.equal(read(db, 'account.move', inv.id).amount_residual, 0);
});

test('account.tax repartition line tracking formats ordinals, invoice/refund labels, additions/removals, reorder, and mixed Based On/factor', () => {
  const db = seed();
  const baseLine = { repartition_type: 'base', factor_percent: 100 };
  const taxLine = { repartition_type: 'tax', factor_percent: 100 };

  const sameOrdinal = formatTrackingChange(
    db,
    'account.tax',
    'invoice_repartition_line_ids',
    [baseLine, taxLine],
    [baseLine, { ...taxLine, factor_percent: 50 }],
  );
  assert.match(sameOrdinal.body, /\[invoice #2\].*100 → 50/);

  const refundEdit = formatTrackingChange(
    db,
    'account.tax',
    'refund_repartition_line_ids',
    [baseLine, taxLine],
    [baseLine, { ...taxLine, factor_percent: 50 }],
  );
  assert.match(refundEdit.body, /\[refund #2\].*100 → 50/);

  const added = formatTrackingChange(
    db,
    'account.tax',
    'invoice_repartition_line_ids',
    [baseLine],
    [baseLine, taxLine],
  );
  assert.match(added.body, /added \(.*Line 2.*\)/);

  const removed = formatTrackingChange(
    db,
    'account.tax',
    'refund_repartition_line_ids',
    [baseLine, taxLine],
    [baseLine],
  );
  assert.match(removed.body, /removed \(.*Line 2.*\)/);

  const reordered = formatTrackingChange(
    db,
    'account.tax',
    'invoice_repartition_line_ids',
    [baseLine, taxLine],
    [taxLine, baseLine],
  );
  assert.match(reordered.body, /\[invoice #1\]/);
  assert.match(reordered.body, /\[invoice #2\]/);

  const mixed = formatTrackingChange(
    db,
    'account.tax',
    'invoice_repartition_line_ids',
    [baseLine, taxLine],
    [baseLine, { repartition_type: 'base', factor_percent: 50 }],
  );
  assert.match(mixed.body, /\[invoice #2\]/);
  assert.match(mixed.body, /Based On/);
  assert.match(mixed.body, /100 → 50/);

  const tax = db.records['account.tax'][0];
  const serverLog = [{
    id: 9001,
    at: '2026-11-30 10:00:00',
    actor: 'Admin',
    model: 'account.tax',
    res_id: tax.id,
    company_id: tax.company_id,
    action: 'write',
    changes: {
      invoice_repartition_line_ids: [[baseLine, taxLine], [baseLine, { ...taxLine, factor_percent: 50 }]],
    },
  }];
  const rows = collectAuditTrailRows(db, db, null, serverLog);
  const row = rows.find((r) => r.fieldKey === 'invoice_repartition_line_ids');
  assert.ok(row, 'expected server audit trail row for invoice_repartition_line_ids');
  assert.match(row.body || row.newValue || '', /\[invoice #2\]/);
});
