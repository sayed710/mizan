import { models } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { creditNote, postMove, resetMove } from './models/accounting.js';
import { salesModels } from './models/sales.js';
import { receive } from './models/valuation.js';
import { amounts } from './models/common.js';
import { preparePrintInvoiceLines } from './models/invoicePrint.js';
import { duplicateValues } from './duplicate.js';
import { applyDiff, diffDb } from './sync.js';
import { reconciledJournalItems } from './models/ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { angloSaxonUnitCost, cogsLinesFor } from './models/angloSaxon.js';
import { migrate } from './migrations.js';

function fixture() {
  const db = { records: {
    'res.company': [{ id: 1, anglo_saxon_accounting: true, currency_id: 1, account_cogs_id: 10, account_stock_output_id: 11 }, { id: 2, anglo_saxon_accounting: false }],
    'res.currency': [{ id: 1, rounding: 0.01 }],
    'account.account': [{ id: 10, company_id: 1 }, { id: 11, company_id: 1 }],
    product: [{ id: 1, type: 'goods', cost: 25, valuation: 'real_time' }],
    'sale.order': [{ id: 1, order_line: [{ product_id: 1, sale_line_key: 'one' }] }],
    'stock.picking': [{ id: 1, sale_id: 1, state: 'done', picking_type: 'outgoing' }],
    'stock.valuation.layer': [{ id: 1, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -4, value: -40 }],
    'account.move': [],
  } };
  const line = { line_id: 'line', product_id: 1, sale_line_key: 'one', qty: 4, analytic_distribution: { 7: 100 } };
  const move = { id: 5, company_id: 1, sale_id: 1, move_type: 'out_invoice', invoice_line_ids: [line] };
  return { db, line, move };
}

test('migration 105 sets the flag by category company and preserves existing values', () => {
  const db = { schema_version: 104, records: { 'res.company': [{ id: 1, account_stock_output_id: 11 }, { id: 2, account_stock_output_id: 12 }, { id: 3, anglo_saxon_accounting: false }], 'product.category': [{ company_id: 1, property_stock_account_output_categ_id: 9 }, { company_id: 3, property_stock_account_output_categ_id: 10 }], 'account.account': [9, 10, 11, 12].map((id) => ({ id, reconcile: false })) } };
  const result = migrate(db);
  assert.equal(result.schema_version, 105);
  assert.deepEqual(result.records['res.company'].map((company) => company.anglo_saxon_accounting), [true, false, false]);
  assert.deepEqual(result.records['account.account'].map((account) => account.reconcile), [true, false, true, false]);
  assert.equal(models['res.company'].fields.anglo_saxon_accounting.label, 'Use Anglo-Saxon accounting');
  assert.equal(models['res.company'].defaults().anglo_saxon_accounting, false);
});

test('delivered quantity uses layer cost and produces balanced company-currency lines', () => {
  const { db, line, move } = fixture();
  line.display_type = 'product';
  assert.equal(angloSaxonUnitCost(db, line, move), 10);
  const [expense, interim] = cogsLinesFor(db, move);
  assert.deepEqual([expense.debit, expense.credit, interim.debit, interim.credit], [40, 0, 0, 40]);
  assert.deepEqual(expense.analytic_distribution, { 7: 100 });
  assert.equal(interim.analytic_distribution, undefined);
  assert.equal(expense.cogs_origin_id, 'line');
});

test('partial delivery and invoicing use the remaining delivered value', () => {
  const { db, line, move } = fixture();
  const priorLine = { ...line, line_id: 'prior', qty: 2 };
  db.records['account.move'].push({ ...move, id: 4, state: 'posted', invoice_line_ids: [priorLine], line_ids: [{ display_type: 'cogs', cogs_role: 'expense', cogs_origin_id: 'prior', debit: 20, credit: 0 }] });
  line.qty = 2;
  assert.equal(angloSaxonUnitCost(db, line, move), 10);
  assert.equal(cogsLinesFor(db, move)[0].debit, 20);
});

test('quantity beyond delivery uses the current cost', () => {
  const { db, line, move } = fixture();
  line.qty = 6;
  assert.equal(angloSaxonUnitCost(db, line, move), 15);
  assert.equal(cogsLinesFor(db, move)[0].debit, 90);
  delete line.sale_line_key;
  assert.equal(angloSaxonUnitCost(db, line, move), 25);
});

test('multiple lines on one invoice consume delivered value only once', () => {
  const { db, line, move } = fixture();
  move.invoice_line_ids = [{ ...line, qty: 3 }, { ...line, line_id: 'second', qty: 3 }];
  assert.deepEqual(cogsLinesFor(db, move).filter((item) => item.cogs_role === 'expense').map((item) => item.debit), [30, 60]);
});

test('refund with return mirrors the original posted cost', () => {
  const { db, line, move } = fixture();
  db.records['account.move'].push({ ...move, id: 4, state: 'posted', line_ids: cogsLinesFor(db, move) });
  db.records['stock.picking'].push({ id: 2, return_of: 1, sale_id: 1, state: 'done', picking_type: 'incoming' });
  db.records['stock.valuation.layer'].push({ id: 2, company_id: 1, product_id: 1, picking_id: 2, so_line: 0, kind: 'in', quantity: 1, value: 10 });
  const refundLine = { ...line, line_id: 'refund', source_line_id: 'line', qty: 1 };
  const refund = { ...move, id: 6, move_type: 'out_refund', reversed_entry_id: 4, invoice_line_ids: [refundLine] };
  assert.equal(angloSaxonUnitCost(db, refundLine, refund), 10);
  db.records['res.company'][0].account_cogs_id = 999;
  db.records['res.company'][0].account_stock_output_id = 998;
  assert.deepEqual(cogsLinesFor(db, refund).map((item) => [item.debit, item.credit]), [[0, 10], [10, 0]]);
  assert.deepEqual(cogsLinesFor(db, refund).map((item) => item.account_id), [10, 11]);
});

test('company setting off produces no lines', () => {
  const { db, move } = fixture();
  move.company_id = 2;
  assert.deepEqual(cogsLinesFor(db, move), []);
});

test('periodic and service products produce no lines', () => {
  const { db, move } = fixture();
  db.records.product[0].valuation = 'manual_periodic';
  assert.deepEqual(cogsLinesFor(db, move), []);
  db.records.product[0] = { id: 1, type: 'service', cost: 25 };
  assert.deepEqual(cogsLinesFor(db, move), []);
});

test('legacy layers without an order-line index fall back to product within the order', () => {
  const { db, line, move } = fixture();
  delete db.records['stock.valuation.layer'][0].so_line;
  assert.equal(angloSaxonUnitCost(db, line, move), 10);
});

const run = (db, model, id, label) => salesModels[model].form.buttons.find((button) => button.label === label).run(db, read(db, model, id)).db;
function postingFixture() {
  let db = write(seed(), 'res.company', 1, { anglo_saxon_accounting: true });
  const product = create(db, 'product', { name: 'COGS item', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 });
  db = receive(product.db, product.id, 4, 10);
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 4, price_unit: 20, tax: 0 }] });
  db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  const pick = search(db, 'stock.picking').find((item) => item.sale_id === sale.id);
  return { db, product: product.id, sale: sale.id, pick: pick.id };
}

test('posted customer invoice adds COGS and reset and repost do not duplicate it', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  let posted = read(db, 'account.move', invoice.id);
  assert.deepEqual(posted.line_ids.filter((line) => line.display_type === 'cogs').map((line) => [line.debit, line.credit]), [[40, 0], [0, 40]]);
  const output = read(db, 'res.company', 1).account_stock_output_id;
  const layer = search(db, 'stock.valuation.layer').find((item) => item.picking_id === f.pick);
  const delivery = read(db, 'account.move', layer.move_id);
  const net = [...delivery.line_ids, ...posted.line_ids].filter((line) => line.account_id === output).reduce((sum, line) => sum + (Number(line.debit) || 0) - (Number(line.credit) || 0), 0);
  assert.equal(net, 0);
  const active = db.records['account.partial.reconcile'].filter((partial) => partial.active !== false && !partial.reversed && (partial.debit_move_id === invoice.id || partial.credit_move_id === invoice.id));
  assert.equal(active.length, 1);
  assert.equal(active[0].amount, 40);
  assert.equal(models['account.move'].fields.line_ids.fields.cogs_origin_id.hidden, true);
  assert.equal(models['account.move.line'].fields.cogs_origin_id.readonly, true);
  assert.ok(models['account.move.line'].form.groups.flat().includes('cogs_origin_id'));
  const generated = posted.line_ids.find((line) => line.cogs_role === 'expense');
  assert.equal(read(db, 'account.move.line', generated.cogs_origin_id).product_id, f.product);
  db = resetMove(db, invoice.id).db;
  assert.equal(db.records['account.partial.reconcile'].find((partial) => partial.id === active[0].id).active, false);
  assert.equal(read(db, 'account.move', invoice.id).line_ids.length, 0);
  db = postMove(db, invoice.id);
  posted = read(db, 'account.move', invoice.id);
  assert.equal(posted.line_ids.filter((line) => line.display_type === 'cogs').length, 2);
});

test('invoicing before delivery uses current cost and delivery books interim', () => {
  const f = postingFixture();
  let db = run(f.db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  assert.equal(read(db, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense').debit, 40);
  db = run(db, 'stock.picking', f.pick, 'Validate');
  const layer = search(db, 'stock.valuation.layer').find((item) => item.picking_id === f.pick);
  const entry = read(db, 'account.move', layer.move_id);
  assert.equal(entry.line_ids.find((line) => line.debit > 0).account_id, read(db, 'res.company', 1).account_stock_output_id);
  assert.equal(db.records['account.partial.reconcile'].filter((partial) => partial.active !== false && !partial.reversed && (partial.debit_move_id === invoice.id || partial.credit_move_id === invoice.id))[0].amount, 40);
});

test('COGS technical lines are excluded from totals and printed invoice lines', () => {
  const lines = [{ name: 'Product', qty: 2, price_unit: 20, tax: 0 }, { display_type: 'cogs', name: 'Technical cost', qty: 2, price_unit: 999, tax: 14 }];
  assert.equal(amounts(lines).total, 40);
  assert.equal(preparePrintInvoiceLines(lines).length, 1);
});

test('refunds with and without a return mirror invoice COGS', () => {
  for (const withReturn of [false, true]) {
    const f = postingFixture();
    let db = run(f.db, 'stock.picking', f.pick, 'Validate');
    db = run(db, 'sale.order', f.sale, 'Create Invoice');
    const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
    db = postMove(db, invoice.id);
    if (withReturn) {
      db = run(db, 'stock.picking', f.pick, 'Return');
      const returned = search(db, 'stock.picking').find((picking) => picking.return_of === f.pick);
      db = run(db, 'stock.picking', returned.id, 'Validate');
    }
    const note = creditNote(db, read(db, 'account.move', invoice.id));
    db = postMove(note.db, note.id);
    assert.deepEqual(read(db, 'account.move', note.id).line_ids.filter((line) => line.display_type === 'cogs').map((line) => [line.debit, line.credit]), [[0, 40], [40, 0]]);
    const output = read(db, 'res.company', 1).account_stock_output_id;
    const matches = db.records['account.partial.reconcile'].filter((partial) => partial.active !== false && !partial.reversed && partial.account_id === output && (partial.debit_move_id === note.id || partial.credit_move_id === note.id));
    assert.equal(matches.length, withReturn ? 1 : 0);
  }
});

test('copy and cancel discard generated lines', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  assert.equal(duplicateValues('account.move', read(db, 'account.move', invoice.id), db).line_ids, undefined);
  db = resetMove(db, invoice.id).db;
  const cancel = models['account.move'].form.buttons.find((button) => button.label === 'Cancel');
  db = cancel.run(db, read(db, 'account.move', invoice.id)).db;
  assert.equal(read(db, 'account.move', invoice.id).line_ids.filter((line) => line.display_type === 'cogs').length, 0);
});

test('setting off retains direct delivery COGS and generates no invoice COGS', () => {
  const f = postingFixture();
  let db = write(f.db, 'res.company', 1, { anglo_saxon_accounting: false });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  const layer = search(db, 'stock.valuation.layer').find((item) => item.picking_id === f.pick);
  assert.equal(read(db, 'account.move', layer.move_id).line_ids.find((line) => line.debit > 0).account_id, read(db, 'res.company', 1).account_cogs_id);
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  assert.equal(read(db, 'account.move', invoice.id).line_ids.filter((line) => line.display_type === 'cogs').length, 0);
});

test('partial delivery and invoice use the delivered cost', () => {
  const f = postingFixture();
  const picking = read(f.db, 'stock.picking', f.pick);
  let db = write(f.db, 'stock.picking', f.pick, { move_ids: picking.move_ids.map((line) => ({ ...line, quantity: 2 })) });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = write(db, 'account.move', invoice.id, { invoice_line_ids: invoice.invoice_line_ids.map((line) => ({ ...line, qty: 2 })) });
  db = postMove(db, invoice.id);
  assert.equal(read(db, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense').debit, 20);
});

test('foreign currency invoice keeps COGS in company currency', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  const currency = create(db, 'res.currency', { name: 'FXC', rate_ids: [{ date: '2020-01-01', rate: 2 }] });
  db = run(currency.db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = write(db, 'account.move', invoice.id, { currency_id: currency.id });
  const expected = read(db, 'account.move', invoice.id).amount_total;
  db = postMove(db, invoice.id);
  const posted = read(db, 'account.move', invoice.id);
  assert.equal(posted.line_ids.find((line) => line.cogs_role === 'expense').debit, 40);
  assert.equal(posted.amount_total, expected);
});

test('delivery requires a configured interim account', () => {
  const f = postingFixture();
  const db = write(f.db, 'res.company', 1, { account_stock_output_id: null });
  assert.throws(() => run(db, 'stock.picking', f.pick, 'Validate'), /Configure a Stock Interim \(Delivered\) account for anglo-saxon accounting/);
});

test('posting validates generated COGS locally and through sync', () => {
  const f = postingFixture();
  let draft = run(f.db, 'stock.picking', f.pick, 'Validate');
  draft = run(draft, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(draft, 'account.move').find((move) => move.sale_id === f.sale);
  const posted = postMove(draft, invoice.id);
  const result = read(posted, 'account.move', invoice.id);
  assert.equal(read(applyDiff(draft, diffDb(draft, posted)), 'account.move', invoice.id).state, 'posted');
  for (const key of ['amount', 'account', 'origin', 'missing']) {
    const changed = structuredClone(posted);
    const submitted = changed.records['account.move'].find((move) => move.id === invoice.id);
    const target = submitted.line_ids.find((line) => line.cogs_role === 'expense');
    if (key === 'amount') { target.debit += 1; submitted.line_ids.find((line) => line.cogs_role === 'interim').credit += 1; }
    if (key === 'account') target.account_id = 1;
    if (key === 'origin') target.cogs_origin_id = 'forged';
    if (key === 'missing') submitted.line_ids = submitted.line_ids.filter((line) => line.display_type !== 'cogs');
    assert.throws(() => applyDiff(draft, diffDb(draft, changed)), /COGS/);
    assert.throws(() => write(draft, 'account.move', invoice.id, { state: 'posted', name: result.name, line_ids: submitted.line_ids, invoice_line_ids: result.invoice_line_ids }), /COGS/);
  }
});

test('partial reconciliation keeps the unmatched invoice interim open', () => {
  const f = postingFixture();
  let db = run(f.db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  const picking = read(db, 'stock.picking', f.pick);
  db = write(db, 'stock.picking', f.pick, { move_ids: picking.move_ids.map((line) => ({ ...line, quantity: 2 })) });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  const matches = db.records['account.partial.reconcile'].filter((partial) => partial.active !== false && !partial.reversed && (partial.debit_move_id === invoice.id || partial.credit_move_id === invoice.id));
  assert.equal(matches.length, 1);
  assert.equal(matches[0].amount, 20);
  assert.equal(reconciledJournalItems(db, read(db, 'account.move', invoice.id)).find((line) => line.cogs_role === 'interim').amount_residual, -20);
});

test('COGS lines cannot be added to drafts or changed after posting', () => {
  const f = postingFixture();
  let draft = run(f.db, 'stock.picking', f.pick, 'Validate');
  draft = run(draft, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(draft, 'account.move').find((move) => move.sale_id === f.sale);
  const posted = postMove(draft, invoice.id);
  const booked = read(posted, 'account.move', invoice.id);
  const forgedLines = structuredClone(booked.line_ids);
  forgedLines.find((line) => line.cogs_role === 'expense').cogs_origin_id = 'forged';
  assert.throws(() => write(posted, 'account.move', invoice.id, { line_ids: forgedLines }), /COGS|Posted entries/);
  const forged = structuredClone(posted);
  forged.records['account.move'].find((move) => move.id === invoice.id).line_ids = forgedLines;
  assert.throws(() => applyDiff(posted, diffDb(posted, forged)), /COGS|Posted entries/);
  const draftLines = booked.line_ids.filter((line) => line.display_type === 'cogs');
  assert.throws(() => write(draft, 'account.move', invoice.id, { line_ids: draftLines }), /COGS/);
});

test('delivery and posting in one diff derive COGS from staged valuation', () => {
  const f = postingFixture();
  let draft = write(f.db, 'product', f.product, { cost: 25 });
  draft = run(draft, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(draft, 'account.move').find((move) => move.sale_id === f.sale);
  let next = run(draft, 'stock.picking', f.pick, 'Validate');
  next = postMove(next, invoice.id);
  const synced = applyDiff(draft, diffDb(draft, next));
  assert.equal(read(synced, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense').debit, 40);
});

test('a same-diff later delivery preserves posting-time cost and rejects tampering', () => {
  const f = postingFixture();
  let draft = write(f.db, 'product', f.product, { cost: 25 });
  draft = run(draft, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(draft, 'account.move').find((move) => move.sale_id === f.sale);
  let next = postMove(draft, invoice.id);
  assert.equal(read(next, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense').debit, 100);
  next = run(next, 'stock.picking', f.pick, 'Validate');
  const synced = applyDiff(draft, diffDb(draft, next));
  assert.equal(read(synced, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense').debit, 100);
  const tampered = structuredClone(next);
  const items = tampered.records['account.move'].find((move) => move.id === invoice.id).line_ids;
  items.find((line) => line.cogs_role === 'expense').debit += 1;
  items.find((line) => line.cogs_role === 'interim').credit += 1;
  assert.throws(() => applyDiff(draft, diffDb(draft, tampered)), /COGS/);
});

test('enabling the setting makes configured output accounts reconcilable locally and on sync', () => {
  let base = seed();
  const output = read(base, 'res.company', 1).account_stock_output_id;
  base = write(base, 'account.account', output, { reconcile: false });
  const categoryAccount = create(base, 'account.account', { code: '119999', name: 'Category Interim', account_type: 'asset_current', company_id: 1, reconcile: false });
  const category = create(categoryAccount.db, 'product.category', { name: 'COGS Category', company_id: 1, property_stock_account_output_categ_id: categoryAccount.id });
  base = category.db;
  const local = write(base, 'res.company', 1, { anglo_saxon_accounting: true });
  assert.equal(read(local, 'account.account', output).reconcile, true);
  assert.equal(read(local, 'account.account', categoryAccount.id).reconcile, true);
  const submitted = structuredClone(base);
  submitted.records['res.company'].find((company) => company.id === 1).anglo_saxon_accounting = true;
  const synced = applyDiff(base, diffDb(base, submitted), { isAdmin: true });
  assert.equal(read(synced, 'account.account', output).reconcile, true);
  assert.equal(read(synced, 'account.account', categoryAccount.id).reconcile, true);
});

test('matching skips an output account that has subsequently become non-reconcilable', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  const output = read(db, 'res.company', 1).account_stock_output_id;
  db = write(db, 'account.account', output, { reconcile: false });
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  assert.equal(read(db, 'account.account', output).reconcile, false);
  assert.equal((db.records['account.partial.reconcile'] ?? []).filter((partial) => partial.account_id === output && partial.active !== false && !partial.reversed).length, 0);
});
