import { models } from './models/index.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { correctCreditNote, creditNote, postAutoPostMoves, postMove, resetMove } from './models/accounting.js';
import { salesModels } from './models/sales.js';
import { receive, postValuation } from './models/valuation.js';
import { enableDeliveredInterimReconciliation } from './models/angloSaxonAccounts.js';
import { checkInalterability, computeMoveHash, secureEntries } from './models/hash_chain.js';
import { analyticLinesForMove } from './models/analyticplus.js';
import { amounts } from './models/common.js';
import { preparePrintInvoiceLines } from './models/invoicePrint.js';
import { duplicateValues } from './duplicate.js';
import { applyDiff, diffDb } from './sync.js';
import { reconciledJournalItems } from './models/ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { angloSaxonUnitCost, cogsLineError, cogsLinesFor } from './models/angloSaxon.js';
import { migrate } from './migrations.js';
import { cleanValue } from './validate.js';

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
  assert.equal(result.schema_version, 108);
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


test('linked legacy credit does not invent a COGS reversal', () => {
  const { db, line, move } = fixture();
  db.records['account.move'].push({ ...move, id: 4, state: 'posted', line_ids: [] });
  const refund = { ...move, id: 6, move_type: 'out_refund', reversed_entry_id: 4, invoice_line_ids: [{ ...line, line_id: 'refund', source_line_id: 'line' }] };
  assert.deepEqual(cogsLinesFor(db, refund), []);
});

test('interim provisioning does not alter accounts restricted to another company', () => {
  const records = { 'account.account': [{ id: 11, company_id: 2, reconcile: false }], 'product.category': [{ property_stock_account_output_categ_id: 11 }] };
  const result = enableDeliveredInterimReconciliation(records, [{ id: 1, anglo_saxon_accounting: true }]);
  assert.equal(result['account.account'][0].reconcile, false);
});

test('periodic and zero value layers do not require an interim account', () => {
  const { db } = fixture();
  delete db.records['res.company'][0].account_stock_output_id;
  db.records.product[0].valuation = 'manual_periodic';
  const layer = db.records['stock.valuation.layer'][0];
  assert.equal(postValuation(db, layer.id), db);
  layer.kind = 'in';
  db.records['stock.picking'].push({ id: 2, state: 'done', return_of: 1, picking_type: 'incoming' });
  layer.picking_id = 2;
  assert.equal(postValuation(db, layer.id), db);
  db.records.product[0].valuation = 'real_time';
  layer.value = 0;
  assert.equal(postValuation(db, layer.id), db);
});

test('version 5 hashes authenticate cost line semantics without changing version 4', () => {
  const move = { line_ids: [{ display_type: 'cogs', cogs_role: 'expense', cogs_origin_id: 'a', product_id: 1, debit: 10 }] };
  for (const [field, value] of Object.entries({ display_type: 'product', cogs_role: 'interim', cogs_origin_id: 'b', product_id: 2 })) {
    const changed = { ...move, line_ids: [{ ...move.line_ids[0], [field]: value }] };
    assert.notEqual(computeMoveHash(move, '', 5), computeMoveHash(changed, '', 5));
    assert.equal(computeMoveHash(move, '', 4), computeMoveHash(changed, '', 4));
  }
});


test('a dozen invoice consumes twelve stock units and a partial refund mirrors the cost', () => {
  const { db, line, move } = fixture();
  db.records['uom.uom'] = [{ id: 1, category_id: 1, ratio: 1, rounding: 0.01 }, { id: 2, category_id: 1, ratio: 12, rounding: 0.01 }];
  db.records.product[0].uom_id = 1;
  db.records['stock.valuation.layer'][0].quantity = -12;
  db.records['stock.valuation.layer'][0].value = -120;
  line.uom_id = 2;
  line.qty = 1;
  assert.equal(cogsLinesFor(db, move)[0].debit, 120);
  db.records['account.move'].push({ ...move, id: 4, state: 'posted', line_ids: cogsLinesFor(db, move) });
  const refund = { ...move, id: 6, move_type: 'out_refund', reversed_entry_id: 4, invoice_line_ids: [{ ...line, line_id: 'refund', source_line_id: 'line', qty: 0.5 }] };
  assert.equal(cogsLinesFor(db, refund)[0].credit, 60);
});


test('analytic allocations include signed cost expense but not interim', () => {
  const { db, move } = fixture();
  db.records['account.analytic.account'] = [{ id: 7, name: 'Project', plan_id: 1 }];
  move.line_ids = cogsLinesFor(db, move);
  const allocations = analyticLinesForMove(db, move, { historical: true });
  assert.deepEqual(allocations.filter((line) => line.general_account === 10).map((line) => [line.general_account, line.amount, line.move_line_index]), [[10, -40, 0]]);
});


test('posting guard rejects stale product eligibility despite pre-diff state', () => {
  const { db, move } = fixture();
  db.records.product[0].type = 'service';
  const before = { ...move, state: 'draft' };
  const posted = { ...move, state: 'posted', line_ids: [] };
  const staged = structuredClone(db);
  staged.records.product[0].type = 'goods';
  assert.match(cogsLineError(staged, before, posted, db), /COGS/);
});


test('large invoices retain all cost origins when posted and synced', () => {
  const f = postingFixture();
  let draft = run(f.db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(draft, 'account.move').find((move) => move.sale_id === f.sale);
  const line = invoice.invoice_line_ids[0];
  draft = write(draft, 'account.move', invoice.id, { invoice_line_ids: Array.from({ length: 500 }, (_, i) => ({ ...line, line_id: `large-${i}`, qty: 1 })) });
  const posted = postMove(draft, invoice.id);
  assert.equal(read(posted, 'account.move', invoice.id).line_ids.filter((item) => item.display_type === 'cogs').length, 1000);
  const synced = applyDiff(draft, diffDb(draft, posted));
  assert.equal(read(synced, 'account.move', invoice.id).line_ids.filter((item) => item.display_type === 'cogs').length, 1000);
});


test('a mixed sale does not create stock COGS for its drop-shipped line', () => {
  const { db, line, move } = fixture();
  db.records.product.push({ id: 2, type: 'goods', cost: 12, valuation: 'real_time' });
  db.records['sale.order'][0].order_line.push({ product_id: 2, sale_line_key: 'drop', procurement_route: 'dropship' });
  move.invoice_line_ids = [line, { line_id: 'drop-line', product_id: 2, sale_line_key: 'drop', qty: 1 }];
  assert.deepEqual(cogsLinesFor(db, move).map((entry) => entry.product_id), [1, 1]);
});


test('advance invoicing does not subtract estimated expense from later delivery cost', () => {
  const { db, line, move } = fixture();
  const prior = { ...line, line_id: 'prior', qty: 6 };
  const priorMove = { ...move, id: 4, invoice_line_ids: [prior] };
  db.records['account.move'].push({ ...priorMove, state: 'posted', line_ids: cogsLinesFor(db, priorMove) });
  db.records['stock.valuation.layer'].push({ id: 2, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -4, value: -40 });
  line.qty = 2;
  assert.equal(cogsLinesFor(db, move)[0].debit, 20);
});


test('delivery expensed before enabling is not costed again by its invoice', () => {
  const f = postingFixture();
  let db = write(f.db, 'res.company', 1, { anglo_saxon_accounting: false });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  db = write(db, 'res.company', 1, { anglo_saxon_accounting: true });
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  const posted = postMove(db, invoice.id);
  assert.equal(read(posted, 'account.move', invoice.id).line_ids.filter((item) => item.display_type === 'cogs').length, 0);
});


test('correcting a credit preserves its booked cost and accounts', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  let invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  db = postMove(db, invoice.id);
  invoice = read(db, 'account.move', invoice.id);
  const credit = creditNote(db, invoice, { reason: 'Correction' });
  const creditId = credit.id ?? credit.credit_note_id;
  db = postMove(credit.db, creditId);
  const note = read(db, 'account.move', creditId);
  const original = note.line_ids.filter((item) => item.display_type === 'cogs');
  db = write(db, 'product', f.product, { cost: 99 });
  const account = create(db, 'account.account', { code: '119983', name: 'New interim', account_type: 'asset_current', company_id: 1, reconcile: false });
  db = write(account.db, 'res.company', 1, { account_stock_output_id: account.id });
  const replacement = correctCreditNote(db, note);
  const draft = search(replacement.db, 'account.move').find((item) => item.correction_of_id === note.id);
  const expected = cogsLinesFor(replacement.db, draft);
  assert.deepEqual(expected.map((item) => [item.account_id, item.debit, item.credit]), original.map((item) => [item.account_id, item.credit, item.debit]));
  const posted = postMove(replacement.db, draft.id);
  assert.equal(read(applyDiff(replacement.db, diffDb(replacement.db, posted)), 'account.move', draft.id).state, 'posted');
});


test('replacing delivered interim accounts provisions reconciliation locally and in sync', () => {
  let db = write(seed(), 'res.company', 1, { anglo_saxon_accounting: true });
  const a = create(db, 'account.account', { code: '119981', name: 'Company output', account_type: 'asset_current', company_id: 1, reconcile: false });
  const b = create(a.db, 'account.account', { code: '119982', name: 'Category output', account_type: 'asset_current', company_id: 1, reconcile: false });
  const cat = create(b.db, 'product.category', { name: 'Replacement category', company_id: 1 });
  db = cat.db;
  let changed = write(db, 'res.company', 1, { account_stock_output_id: a.id });
  changed = write(changed, 'product.category', cat.id, { property_stock_account_output_categ_id: b.id });
  assert.equal(read(changed, 'account.account', a.id).reconcile, true);
  assert.equal(read(changed, 'account.account', b.id).reconcile, true);
  const synced = applyDiff(db, diffDb(db, changed), { isAdmin: true });
  assert.equal(read(synced, 'account.account', a.id).reconcile, true);
  assert.equal(read(synced, 'account.account', b.id).reconcile, true);
});


test('legacy delivery pool is shared between duplicate sale lines', () => {
  const { db, line, move } = fixture();
  delete db.records['stock.valuation.layer'][0].so_line;
  db.records['sale.order'][0].order_line.push({ product_id: 1, sale_line_key: 'two' });
  move.invoice_line_ids = [{ ...line, qty: 3 }, { ...line, line_id: 'second', sale_line_key: 'two', qty: 3 }];
  assert.deepEqual(cogsLinesFor(db, move).filter((entry) => entry.cogs_role === 'expense').map((entry) => entry.debit), [30, 60]);
});


test('mixed indexed and legacy layers reserve the shared legacy quantity once', () => {
  const { db, line, move } = fixture();
  delete db.records['stock.valuation.layer'][0].so_line;
  db.records['stock.valuation.layer'].push({ id: 2, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -2, value: -20 });
  db.records['sale.order'][0].order_line.push({ product_id: 1, sale_line_key: 'two' });
  move.invoice_line_ids = [{ ...line, qty: 3 }, { ...line, line_id: 'second', sale_line_key: 'two', qty: 4 }];
  assert.deepEqual(cogsLinesFor(db, move).filter((entry) => entry.cogs_role === 'expense').map((entry) => entry.debit), [30, 55]);
});


test('posted sale and refund persist signed analytic costs and reset removes them', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  const analytic = search(db, 'account.analytic.account')[0];
  db = write(db, 'account.move', invoice.id, { invoice_line_ids: invoice.invoice_line_ids.map((line) => ({ ...line, analytic_distribution: { [analytic.id]: 100 } })) });
  db = postMove(db, invoice.id);
  const posted = read(db, 'account.move', invoice.id);
  const costIndex = posted.line_ids.findIndex((line) => line.cogs_role === 'expense');
  assert.equal(search(db, 'account.analytic.line').find((line) => line.move_id === invoice.id && line.move_line_index === costIndex)?.amount, -40);
  const credit = creditNote(db, posted, { reason: 'Refund' });
  db = postMove(credit.db, credit.id ?? credit.credit_note_id);
  const note = read(db, 'account.move', credit.id ?? credit.credit_note_id);
  const refundIndex = note.line_ids.findIndex((line) => line.cogs_role === 'expense');
  assert.equal(search(db, 'account.analytic.line').find((line) => line.move_id === note.id && line.move_line_index === refundIndex)?.amount, 40);
  db = resetMove(db, note.id).db;
  assert.equal(search(db, 'account.analytic.line').some((line) => line.move_id === note.id), false);
});


test('migration-enabled company credits a legacy invoice without inventing cost, including sync', () => {
  const f = postingFixture();
  let db = write(f.db, 'res.company', 1, { anglo_saxon_accounting: false });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  db = postMove(db, invoice.id);
  const output = read(db, 'res.company', 1).account_stock_output_id;
  const category = create(db, 'product.category', { name: 'Legacy output', company_id: 1, property_stock_account_output_categ_id: output });
  const old = structuredClone(category.db);
  old.schema_version = 104;
  delete old.records['res.company'].find((company) => company.id === 1).anglo_saxon_accounting;
  db = migrate(old);
  assert.equal(read(db, 'res.company', 1).anglo_saxon_accounting, true);
  const credit = creditNote(db, read(db, 'account.move', invoice.id), { reason: 'Legacy' });
  const id = credit.id ?? credit.credit_note_id;
  const posted = postMove(credit.db, id);
  assert.equal(read(posted, 'account.move', id).line_ids.some((line) => line.display_type === 'cogs'), false);
  const full = diffDb(credit.db, posted);
  assert.equal(read(applyDiff(credit.db, full), 'account.move', id).state, 'posted');
  const forged = structuredClone(posted);
  forged.records['account.move'].find((item) => item.id === invoice.id).payments.at(-1).amount += 1;
  assert.throws(() => applyDiff(credit.db, diffDb(credit.db, forged)), /payment|amount|settle|credit|reconcil/i);
});


test('periodic customer delivery and return validate without an output account or valuation entry', () => {
  let db = write(seed(), 'res.company', 1, { anglo_saxon_accounting: true, account_stock_output_id: null });
  const product = create(db, 'product', { name: 'Periodic delivery', type: 'goods', cost: 10, valuation: 'manual_periodic', qty_available: 0 });
  db = receive(product.db, product.id, 4, 10);
  const sale = create(db, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 2, price_unit: 20, tax: 0 }] });
  db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  const picking = search(db, 'stock.picking').find((item) => item.sale_id === sale.id);
  db = run(db, 'stock.picking', picking.id, 'Validate');
  db = run(db, 'stock.picking', picking.id, 'Return');
  const returned = search(db, 'stock.picking').find((item) => item.return_of === picking.id);
  db = run(db, 'stock.picking', returned.id, 'Validate');
  assert.ok(search(db, 'stock.valuation.layer').filter((layer) => [picking.id, returned.id].includes(layer.picking_id)).every((layer) => !layer.move_id));
});


test('plain posted documents skip the general-entry matching scan', () => {
  const db = seed();
  for (const moveType of ['out_invoice', 'in_invoice']) {
    const lines = [{ account_id: 1, debit: 0, credit: 1 }];
    const move = { id: 9999, company_id: 1, move_type: moveType, state: 'posted', line_ids: lines, invoice_line_ids: [] };
    const originalMap = Array.prototype.map;
    let calls = 0;
    Array.prototype.map = function (...args) {
      if (this === lines) calls += 1;
      return originalMap.apply(this, args);
    };
    try { reconciledJournalItems(db, move); } finally { Array.prototype.map = originalMap; }
    assert.equal(calls, moveType === 'out_invoice' ? 2 : 1);
  }
});


test('mixed stocked and dropship order posts and syncs cost only for stocked goods', () => {
  const f = postingFixture();
  let db = receive(f.db, f.product, 1, 10);
  db = write(db, 'product', 3, { route: 'dropship', vendor_id: 7, invoice_policy: 'delivery' });
  const sale = create(db, 'sale.order', { partner_id: 6, order_line: [{ product_id: f.product, qty: 1, price_unit: 20, tax: 0 }, { product_id: 3, qty: 1, price_unit: 1250, tax: 0 }] });
  db = run(sale.db, 'sale.order', sale.id, 'Confirm');
  const po = search(db, 'purchase.order').find((item) => item.sale_id === sale.id);
  db = run(db, 'purchase.order', po.id, 'Confirm Order');
  const direct = search(db, 'stock.picking').find((item) => item.purchase_id === po.id);
  const stocked = search(db, 'stock.picking').find((item) => item.sale_id === sale.id && item.picking_type === 'outgoing');
  db = run(db, 'stock.picking', direct.id, 'Validate');
  db = run(db, 'stock.picking', stocked.id, 'Validate');
  db = run(db, 'sale.order', sale.id, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === sale.id);
  const posted = postMove(db, invoice.id);
  assert.deepEqual(read(posted, 'account.move', invoice.id).line_ids.filter((line) => line.display_type === 'cogs').map((line) => line.product_id), [f.product, f.product]);
  assert.equal(read(applyDiff(db, diffDb(db, posted)), 'account.move', invoice.id).state, 'posted');
});


test('shared category provisioning respects another company account and actor scope', () => {
  let db = seed();
  const other = create(db, 'res.company', { name: 'Other company', anglo_saxon_accounting: false });
  const account = create(other.db, 'account.account', { code: '119984', name: 'Other output', account_type: 'asset_current', company_id: other.id, reconcile: false });
  const category = create(account.db, 'product.category', { name: 'Shared output' });
  db = structuredClone(category.db);
  Object.assign(db.records['product.category'].find((item) => item.id === category.id), { company_id: null, property_stock_account_output_categ_id: account.id });
  const local = write(db, 'res.company', 1, { anglo_saxon_accounting: true });
  assert.equal(read(local, 'account.account', account.id).reconcile, false);
  const submitted = { ...db, records: { ...db.records, 'res.company': db.records['res.company'].map((company) => company.id === 1 ? { ...company, anglo_saxon_accounting: true } : company) } };
  const synced = applyDiff(db, diffDb(db, submitted), { isAdmin: true, companies: new Set([1]) });
  assert.equal(read(synced, 'account.account', account.id).reconcile, false);
});


test('replacing the configured output does not reclassify an earlier interim delivery as expensed', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  const account = create(db, 'account.account', { code: '119985', name: 'Replacement interim', account_type: 'asset_current', company_id: 1, reconcile: false });
  db = write(account.db, 'res.company', 1, { account_stock_output_id: account.id });
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  const posted = postMove(db, invoice.id);
  assert.equal(read(posted, 'account.move', invoice.id).line_ids.find((line) => line.cogs_role === 'expense')?.debit, 40);
});


test('invoice and refund split interim cost across the delivery accounts and reconcile each', () => {
  const f = postingFixture();
  const originalOutput = read(f.db, 'res.company', 1).account_stock_output_id;
  const picking = read(f.db, 'stock.picking', f.pick);
  let db = write(f.db, 'stock.picking', f.pick, { move_ids: picking.move_ids.map((line) => ({ ...line, quantity: 2 })) });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  const replacement = create(db, 'account.account', { code: '119986', name: 'Second output', account_type: 'asset_current', company_id: 1, reconcile: false });
  db = write(replacement.db, 'res.company', 1, { account_stock_output_id: replacement.id });
  const backorder = search(db, 'stock.picking').find((item) => item.backorder_id === f.pick);
  db = run(db, 'stock.picking', backorder.id, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  const posted = postMove(db, invoice.id);
  const costs = read(posted, 'account.move', invoice.id).line_ids.filter((line) => line.display_type === 'cogs');
  assert.deepEqual(costs.filter((line) => line.cogs_role === 'interim').map((line) => [line.account_id, line.credit]).sort((a, b) => a[0] - b[0]), [[originalOutput, 20], [replacement.id, 20]].sort((a, b) => a[0] - b[0]));
  for (const account of [originalOutput, replacement.id]) assert.equal((posted.records['account.partial.reconcile'] ?? []).filter((item) => item.account_id === account && item.active !== false && !item.reversed && (item.debit_move_id === invoice.id || item.credit_move_id === invoice.id)).reduce((sum, item) => sum + item.amount, 0), 20);
  assert.equal(read(applyDiff(db, diffDb(db, posted)), 'account.move', invoice.id).state, 'posted');
  const forged = structuredClone(posted);
  const invalidMove = forged.records['account.move'].find((item) => item.id === invoice.id);
  const split = invalidMove.line_ids.filter((item) => item.cogs_role === 'interim');
  split[0].credit += 1;
  split[1].credit -= 1;
  assert.throws(() => applyDiff(db, diffDb(db, forged)), /COGS/);
  assert.throws(() => write(db, 'account.move', invoice.id, { state: 'posted', name: invalidMove.name, journal_id: invalidMove.journal_id, invoice_line_ids: invalidMove.invoice_line_ids, line_ids: invalidMove.line_ids }), /COGS/);
  const credit = creditNote(posted, read(posted, 'account.move', invoice.id), { reason: 'Refund' });
  const refundId = credit.id ?? credit.credit_note_id;
  const refunded = postMove(credit.db, refundId);
  assert.deepEqual(read(refunded, 'account.move', refundId).line_ids.filter((line) => line.cogs_role === 'interim').map((line) => [line.account_id, line.debit]).sort((a, b) => a[0] - b[0]), [[originalOutput, 20], [replacement.id, 20]].sort((a, b) => a[0] - b[0]));
  assert.equal(read(applyDiff(credit.db, diffDb(credit.db, refunded)), 'account.move', refundId).state, 'posted');
});


test('later invoice allocates to the remaining delivery interim account', () => {
  const { db, line, move } = fixture();
  db.records['account.account'].push({ id: 12, company_id: 1, account_type: 'asset_current' });
  db.records['stock.valuation.layer'][0] = { ...db.records['stock.valuation.layer'][0], quantity: -2, value: -20, move_id: 100 };
  db.records['account.move'].push({ id: 100, line_ids: [{ account_id: 11, debit: 20, credit: 0 }] });
  const prior = { ...move, id: 4, invoice_line_ids: [{ ...line, line_id: 'prior', qty: 2 }] };
  db.records['account.move'].push({ ...prior, state: 'posted', line_ids: cogsLinesFor(db, prior) });
  db.records['stock.valuation.layer'].push({ id: 2, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -2, value: -20, move_id: 101 });
  db.records['account.move'].push({ id: 101, line_ids: [{ account_id: 12, debit: 20, credit: 0 }] });
  line.qty = 2;
  assert.deepEqual(cogsLinesFor(db, move).filter((entry) => entry.cogs_role === 'interim').map((entry) => [entry.account_id, entry.credit]), [[12, 20]]);
});


test('expanded journal item limit remains bounded for sync input', () => {
  const field = models['account.move'].fields.line_ids;
  assert.equal(cleanValue(field, Array.from({ length: 10000 }, () => ({})), 'account.move.line_ids').length, 10000);
  assert.throws(() => cleanValue(field, Array.from({ length: 10001 }, () => ({})), 'account.move.line_ids'), /Invalid value/);
});


test('securing a COGS invoice uses version 5 and detects changes to its source semantics', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((item) => item.sale_id === f.sale);
  db = postMove(db, invoice.id);
  const secured = secureEntries(db, { throughMoveId: invoice.id, moveIds: [invoice.id] });
  const move = read(secured, 'account.move', invoice.id);
  assert.equal(move.inalterable_hash_version, 5);
  assert.ok(checkInalterability(secured, { journalId: move.journal_id, companyId: 1 }).every((entry) => entry.status === 'ok'));
  for (const [field, value] of Object.entries({ display_type: 'product', cogs_role: 'interim', cogs_origin_id: 'other', product_id: 1234 })) {
    const changed = structuredClone(secured);
    changed.records['account.move'].find((item) => item.id === invoice.id).line_ids.find((line) => line.cogs_role === 'expense')[field] = value;
    assert.ok(checkInalterability(changed, { journalId: move.journal_id, companyId: 1 }).some((entry) => entry.status === 'corrupted'));
  }
});


test('return after an output account change reverses and reconciles the delivery account', () => {
  const f = postingFixture();
  const output = read(f.db, 'res.company', 1).account_stock_output_id;
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  const account = create(db, 'account.account', { code: '119989', name: 'New output for return', account_type: 'asset_current', company_id: 1, reconcile: false });
  db = write(account.db, 'res.company', 1, { account_stock_output_id: account.id });
  db = run(db, 'stock.picking', f.pick, 'Return');
  const picking = search(db, 'stock.picking').find((item) => item.return_of === f.pick);
  const returned = run(db, 'stock.picking', picking.id, 'Validate');
  const layer = search(returned, 'stock.valuation.layer').find((item) => item.picking_id === picking.id);
  const entry = read(returned, 'account.move', layer.move_id);
  assert.equal(entry.line_ids.find((line) => line.credit > 0).account_id, output);
  assert.equal(read(applyDiff(db, diffDb(db, returned), { isAdmin: true }), 'stock.picking', picking.id).state, 'done');
  const credit = creditNote(returned, read(returned, 'account.move', invoice.id), { reason: 'Return' });
  const id = credit.id ?? credit.credit_note_id;
  const refunded = postMove(credit.db, id);
  assert.equal(read(refunded, 'account.move', id).line_ids.find((line) => line.cogs_role === 'interim').account_id, output);
  assert.ok((refunded.records['account.partial.reconcile'] ?? []).some((item) => item.account_id === output && item.active !== false && !item.reversed && (item.debit_move_id === id || item.credit_move_id === id)));
  assert.equal(read(applyDiff(credit.db, diffDb(credit.db, refunded)), 'account.move', id).state, 'posted');
});

test('a later partial invoice costs the next delivered units, not a blended average', () => {
  const { db, line, move } = fixture();
  db.records['stock.valuation.layer'][0] = { ...db.records['stock.valuation.layer'][0], quantity: -1, value: -10, move_id: 100 };
  db.records['account.move'].push({ id: 100, line_ids: [{ account_id: 11, debit: 10, credit: 0 }] });
  const prior = { ...move, id: 4, invoice_line_ids: [{ ...line, line_id: 'prior', qty: 1 }] };
  const priorLines = cogsLinesFor(db, prior);
  assert.equal(priorLines.find((entry) => entry.cogs_role === 'expense').debit, 10);
  db.records['account.move'].push({ ...prior, state: 'posted', line_ids: priorLines });
  db.records['stock.valuation.layer'].push({ id: 2, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -1, value: -30, move_id: 101 });
  db.records['account.move'].push({ id: 101, line_ids: [{ account_id: 11, debit: 30, credit: 0 }] });
  line.qty = 1;
  const lines = cogsLinesFor(db, move);
  assert.equal(lines.find((entry) => entry.cogs_role === 'expense').debit, 30);
  // Both deliveries (10 + 30) are fully cleared from interim once both units are billed.
  assert.equal(lines.filter((entry) => entry.cogs_role === 'interim').reduce((sum, entry) => sum + entry.credit, 0) + 10, 40);
});

test('scheduler posting two partial invoices for one line validates in posting order through sync', () => {
  const f = postingFixture();
  const picking = read(f.db, 'stock.picking', f.pick);
  let db = write(f.db, 'stock.picking', f.pick, { move_ids: picking.move_ids.map((line) => ({ ...line, quantity: 2 })) });
  db = run(db, 'stock.picking', f.pick, 'Validate');
  db = write(db, 'product', f.product, { cost: 25, standard_price: 25 });
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const first = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  const lines = first.invoice_line_ids.map((line) => ({ ...line, qty: 2 }));
  db = write(db, 'account.move', first.id, { invoice_line_ids: lines, invoice_date: '2026-01-10', auto_post: 'at_date' });
  const { id: _id, name: _name, ...copy } = read(db, 'account.move', first.id);
  const second = create(db, 'account.move', { ...copy, invoice_line_ids: lines.map(({ id: _lineId, line_id: _key, ...line }) => line), invoice_date: '2026-01-11' });
  const draft = second.db;
  const posted = postAutoPostMoves(draft, '2026-01-31');
  const expense = (id) => read(posted, 'account.move', id).line_ids.find((line) => line.cogs_role === 'expense')?.debit;
  assert.equal(read(posted, 'account.move', first.id).state, 'posted');
  assert.equal(read(posted, 'account.move', second.id).state, 'posted');
  assert.deepEqual([expense(first.id), expense(second.id)], [20, 50]);
  const synced = applyDiff(draft, diffDb(draft, posted));
  assert.deepEqual([read(synced, 'account.move', first.id).state, read(synced, 'account.move', second.id).state], ['posted', 'posted']);
});

test('returning an earlier shipment leaves the later shipment cost for the next invoice', () => {
  const { db, line, move } = fixture();
  db.records['stock.picking'].push({ id: 2, sale_id: 1, state: 'done', picking_type: 'outgoing' }, { id: 3, sale_id: 1, state: 'done', picking_type: 'incoming', return_of: 1 });
  db.records['stock.valuation.layer'] = [
    { id: 1, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -1, value: -50 },
    { id: 2, company_id: 1, product_id: 1, picking_id: 2, so_line: 0, kind: 'out', quantity: -1, value: -100 },
    { id: 3, company_id: 1, product_id: 1, picking_id: 3, so_line: 0, kind: 'in', quantity: 1, value: 50 },
  ];
  line.qty = 1;
  assert.equal(cogsLinesFor(db, move).find((entry) => entry.cogs_role === 'expense').debit, 100);
});

test('an older shared delivery and a newer line delivery are each costed once across two lines', () => {
  const { db, line, move } = fixture();
  db.records['stock.valuation.layer'] = [
    { id: 1, company_id: 1, product_id: 1, picking_id: 1, kind: 'out', quantity: -1, value: -10 },
    { id: 2, company_id: 1, product_id: 1, picking_id: 1, so_line: 0, kind: 'out', quantity: -1, value: -30 },
  ];
  db.records['sale.order'][0].order_line.push({ product_id: 1, sale_line_key: 'two' });
  move.invoice_line_ids = [{ ...line, qty: 1 }, { ...line, line_id: 'second', sale_line_key: 'two', qty: 1 }];
  assert.deepEqual(cogsLinesFor(db, move).filter((entry) => entry.cogs_role === 'expense').map((entry) => entry.debit), [30, 10]);
});

test('catch-up posting costs a spawned recurrence before a later due invoice, also through sync', () => {
  const f = postingFixture();
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = write(db, 'product', f.product, { cost: 25, standard_price: 25 });
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const first = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  const lines = first.invoice_line_ids.map((line) => ({ ...line, qty: 2 }));
  db = write(db, 'account.move', first.id, { invoice_line_ids: lines, invoice_date: '2026-01-10', auto_post: 'monthly', auto_post_until: '2026-02-28' });
  const { id: _id, name: _name, ...copy } = read(db, 'account.move', first.id);
  const later = create(db, 'account.move', { ...copy, auto_post: 'at_date', auto_post_until: null, invoice_line_ids: lines.map(({ id: _lineId, line_id: _key, ...line }) => line), invoice_date: '2026-02-15' });
  const draft = later.db;
  const posted = postAutoPostMoves(draft, '2026-02-28');
  const recurrence = search(posted, 'account.move').find((move) => move.sale_id === f.sale && move.invoice_date === '2026-02-10');
  assert.ok(recurrence, 'monthly recurrence was generated');
  const expense = (id) => read(posted, 'account.move', id).line_ids.find((line) => line.cogs_role === 'expense')?.debit;
  assert.deepEqual([expense(first.id), expense(recurrence.id), expense(later.id)], [20, 20, 50]);
  const synced = applyDiff(draft, diffDb(draft, posted));
  assert.equal(read(synced, 'account.move', later.id).state, 'posted');
});

test('return reuses the original delivery account after it is archived, locally and through sync', () => {
  const f = postingFixture();
  const output = read(f.db, 'res.company', 1).account_stock_output_id;
  let db = run(f.db, 'stock.picking', f.pick, 'Validate');
  db = run(db, 'sale.order', f.sale, 'Create Invoice');
  const invoice = search(db, 'account.move').find((move) => move.sale_id === f.sale);
  db = postMove(db, invoice.id);
  const account = create(db, 'account.account', { code: '119988', name: 'Replacement output', account_type: 'asset_current', company_id: 1, reconcile: true });
  db = write(account.db, 'res.company', 1, { account_stock_output_id: account.id });
  db = write(db, 'account.account', output, { active: false });
  db = run(db, 'stock.picking', f.pick, 'Return');
  const picking = search(db, 'stock.picking').find((item) => item.return_of === f.pick);
  const returned = run(db, 'stock.picking', picking.id, 'Validate');
  const layer = search(returned, 'stock.valuation.layer').find((item) => item.picking_id === picking.id);
  assert.equal(read(returned, 'account.move', layer.move_id).line_ids.find((line) => line.credit > 0).account_id, output);
  assert.equal(read(applyDiff(db, diffDb(db, returned), { isAdmin: true }), 'stock.picking', picking.id).state, 'done');
});
