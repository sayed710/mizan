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
  assert.match(found[0][1], /^PM\d+$/);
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
  assert.ok(found.every(([, code]) => code === `AM${first}`));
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
