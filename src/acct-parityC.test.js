// Odoo 20 number parity (batch C): Mizan reproduces entries and reports captured from a real Odoo 20 instance (src/fixtures/odoo-parity/batchC.json).
// Accounts are compared by role, since Mizan's chart codes differ from Odoo's l10n_eg codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { postMove, registerPayment, statusInPayment } from './models/accounting.js';
import { confirmAsset, postDepreciation } from './models/assets.js';
import { matchPayment } from './models/bank.js';
import { createCompany } from './models/company.js';
import { evaluateStoredReport } from './models/reportEngine.js';
import { findStatementReport } from './models/statementReports.js';
import { salesModels } from './models/sales.js';
import { models } from './models/index.js';

const BATCH_C = JSON.parse(readFileSync(new URL('./fixtures/odoo-parity/batchC.json', import.meta.url), 'utf8'));

const ODOO_ROLE = {
  '150100': 'receivable',
  '220100': 'payable',
  '220300': 'output',
  '151100': 'input',
  '500100': 'income',
  '424800': 'expense',
  '150800': 'outstanding_in',
  '160100': 'bank',
  '160103': 'suspense',
  '110900': 'dep_account',
  '424000': 'dep_expense',
  '230100': 'deferred_revenue',
  '120100': 'stock_valuation',
  '400400': 'stock_variation',
};

// Known difference (C1): Odoo's depreciation expense account (424000) has account_type 'expense_depreciation',
// whereas Mizan's EG chart depreciation expense account (680000, src/models/ledger.js:87) has account_type 'expense'.
// Known difference (C6): Odoo seeds 3 follow-up levels (7, 15, 30 days after) linked to mail templates ('Kind Reminder',
// 'Second Reminder', 'Last Reminder'); Mizan seeds 2 levels (15 and 30 days after) with inline message text and no
// linked mail templates (src/seed.js:464-465).
// Known difference (C7): Odoo 20 removed stock.valuation.layer and stock interim accounts, posting no entries on receipt
// or delivery (receipt_and_delivery_entries: []), crediting stock valuation (120100) directly on invoice COGS and
// debiting it on vendor bills, and creating a draft stock closing entry under real_time valuation. Mizan retains
// stock.valuation.layer (src/models/valuation.js:170-174) and stock interim 110200 (src/models/stock-accounts.js:7-8),
// posts valuation/interim entries on receipt and delivery (src/models/valuation.js:122-168), uses interim on invoice
// COGS (src/models/angloSaxon.js:216) and vendor bills, and only closes periodic stock (src/models/inventory-closing.js:43).

function egCompany() {
  let db = seed();
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  db = write(db, 'res.currency', egp.id, { active: true });
  const res = createCompany(db, { name: 'Parity EG', chart_template: 'eg', currency_id: egp.id });
  db = res.db;
  const co = res.id;
  db = { ...db, settings: { ...db.settings, current_company_id: co } };
  const company = read(db, 'res.company', co);
  const code = (c) => search(db, 'account.account').find((a) => a.company_id === co && a.code === c)?.id;
  const roles = {
    [company.account_default_receivable_id]: 'receivable',
    [company.account_default_payable_id]: 'payable',
    [code('251000')]: 'output',
    [code('131000')]: 'input',
    [company.outstanding_receipts_account_id]: 'outstanding_in',
    [company.account_journal_suspense_account_id]: 'suspense',
    [company.deferred_revenue_account_id]: 'deferred_revenue',
    [code('152000')]: 'dep_account',
    [code('680000')]: 'dep_expense',
    [company.account_stock_valuation_id]: 'stock_valuation',
    [company.account_stock_input_id]: 'stock_interim',
    [company.account_cogs_id]: 'cogs',
  };
  const tax = (use, name) => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name && t.active !== false).id;
  const bank = search(db, 'account.journal').find((j) => j.company_id === co && j.type === 'bank');
  const misc = search(db, 'account.journal').find((j) => j.company_id === co && j.type === 'general');
  const partner = create(db, 'res.partner', { name: 'Parity Partner', is_company: true });
  db = partner.db;
  return { get db() { return db; }, set db(v) { db = v; }, co, roles, code, tax, bank, misc, partner: partner.id };
}

function role(ctx, accountId) {
  if (ctx.roles[accountId]) return ctx.roles[accountId];
  const acc = read(ctx.db, 'account.account', accountId);
  if (acc.account_type === 'asset_cash' || ctx.bank.default_account_id === accountId) return 'bank';
  if (acc.account_type.startsWith('income')) return 'income';
  if (acc.account_type.startsWith('expense')) return 'expense';
  return acc.code;
}

const sorted = (rows) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const mizanLines = (ctx, id) => sorted(read(ctx.db, 'account.move', id).line_ids
  .filter((l) => (l.debit || 0) || (l.credit || 0))
  .map((l) => [role(ctx, l.account_id), l.debit || 0, l.credit || 0]));
const odooLines = (lines) => sorted(lines.map(([code, , d, c]) => [ODOO_ROLE[code], d, c]));

function createAndConfirmAsset(ctx, settings) {
  const r = create(ctx.db, 'account.asset', {
    name: `Asset ${settings.original_value}`,
    company_id: ctx.co,
    journal_id: ctx.misc.id,
    account_asset_id: ctx.code('151000'),
    account_depreciation_id: ctx.code('152000'),
    account_depreciation_expense_id: ctx.code('680000'),
    acquisition_date: settings.prorata_date,
    original_value: settings.original_value,
    method: settings.method,
    method_number: settings.number,
    method_period: settings.period.startsWith('12') ? '12' : '1',
    prorata: true,
    prorata_computation_type: settings.prorata,
    prorata_date: settings.prorata_date,
  });
  ctx.db = confirmAsset(r.db, read(r.db, 'account.asset', r.id));
  return read(ctx.db, 'account.asset', r.id);
}

function postInvoice(ctx, moveType, date, priceUnit, { taxName = 'VAT 14%', extraLine = {}, extraMove = {} } = {}) {
  const taxIds = taxName ? [ctx.tax(moveType.startsWith('out') ? 'sale' : 'purchase', taxName)] : [];
  const line = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Item', qty: 1, price_unit: priceUnit, tax_ids: taxIds, ...extraLine },
    'tax_ids',
    ctx.db,
    { move_type: moveType, company_id: ctx.co },
  );
  const r = create(ctx.db, 'account.move', {
    move_type: moveType,
    partner_id: ctx.partner,
    invoice_date: date,
    date,
    company_id: ctx.co,
    invoice_line_ids: [line],
    ...extraMove,
  });
  ctx.db = postMove(r.db, r.id);
  return r.id;
}

function balanceSheetEquityMap(ctx, toDate) {
  const report = findStatementReport(ctx.db, 'balance', ctx.co);
  const rows = evaluateStoredReport(ctx.db, report, { to: toDate }, { companyIds: [ctx.co] });
  return Object.fromEntries(rows.map((r) => [r.inline_code ?? r.code, r.expressions.balance]));
}

function createStatementLine(ctx, date, amount, paymentRef = 'Bank tx') {
  const stmt = create(ctx.db, 'account.bank.statement', {
    name: `STMT/${date}`,
    journal_id: ctx.bank.id,
    company_id: ctx.co,
    date,
    balance_start: 0,
    balance_end_real: amount,
    line_ids: [{ date, payment_ref: paymentRef, amount }],
  });
  ctx.db = stmt.db;
  return search(ctx.db, 'account.bank.statement.line').find((l) => l.statement_id === stmt.id);
}

function createAnalyticProjects(ctx, names) {
  const plan = search(ctx.db, 'account.analytic.plan')[0];
  const map = {};
  for (const name of names) {
    const res = create(ctx.db, 'account.analytic.account', { name, plan_id: plan.id, company_id: ctx.co });
    ctx.db = res.db;
    map[name] = res.id;
  }
  return map;
}

function runButton(ctx, model, id, label) {
  ctx.db = salesModels[model].form.buttons.find((b) => b.label === label).run(ctx.db, read(ctx.db, model, id)).db;
}

test('parity C1/C1b/C1c: asset depreciation boards and first depreciation entry match Odoo', () => {
  const ctx = egCompany();
  for (const key of ['C1', 'C1b', 'C1c']) {
    const spec = BATCH_C[key];
    const asset = createAndConfirmAsset(ctx, spec.settings);
    assert.deepEqual(
      asset.depreciation_ids.map((l) => [l.date, l.amount, l.remaining]),
      spec.schedule,
      `${key} schedule`,
    );
    if (spec.first_entry_lines) {
      const firstDate = spec.schedule[0][0];
      ctx.db = postDepreciation(ctx.db, asset, firstDate);
      const after = read(ctx.db, 'account.asset', asset.id);
      assert.deepEqual(
        mizanLines(ctx, after.depreciation_ids[0].move_id),
        odooLines(spec.first_entry_lines),
        `${key} first entry lines`,
      );
    }
  }
});

test('parity C2: deferred revenue invoice, invoice-date deferral entry, and monthly recognition match Odoo', () => {
  const ctx = egCompany();
  ctx.db = write(ctx.db, 'res.company', ctx.co, {
    generate_deferred_revenue_entries_method: 'on_validation',
    deferred_revenue_amount_computation_method: 'month',
    deferred_revenue_periodicity: 'month',
  });
  const invId = postInvoice(ctx, 'out_invoice', '2026-01-10', 1200, {
    extraLine: { deferred_start_date: '2026-01-01', deferred_end_date: '2026-12-31' },
  });
  assert.deepEqual(mizanLines(ctx, invId), odooLines(BATCH_C.C2.invoice), 'C2 invoice keeps income line');
  const sched = search(ctx.db, 'account.deferral').find((s) => s.source_move_id === invId);
  assert.ok(sched.deferral_move_id, 'C2 creates invoice-date deferral entry');
  const deferralMove = read(ctx.db, 'account.move', sched.deferral_move_id);
  assert.deepEqual(mizanLines(ctx, deferralMove.id), odooLines(BATCH_C.C2.first), 'C2 invoice-date deferral entry lines');
  const recognitionMoves = sched.board.map((b) => read(ctx.db, 'account.move', b.move_id));
  const wantEntries = BATCH_C.C2.deferral_entries.slice(1);
  assert.deepEqual(
    [deferralMove, ...recognitionMoves].map((m) => [m.date, m.line_ids.reduce((s, l) => s + (l.debit || 0), 0)]),
    BATCH_C.C2.deferral_entries,
    'C2 deferral and monthly recognition schedule',
  );
  // Every monthly recognition entry: deferred revenue debit and income credit of that month's fixture amount
  // (Odoo's `second` lines, scaled to the month).
  const monthly = BATCH_C.C2.second.reduce((sum, [, , d]) => sum + d, 0);
  recognitionMoves.forEach((move, i) => {
    const [date, amount] = wantEntries[i];
    const want = BATCH_C.C2.second.map(([code, type, d, c]) => [code, type, d * amount / monthly, c * amount / monthly]);
    assert.deepEqual(mizanLines(ctx, move.id), odooLines(want), `C2 recognition lines on ${date}`);
  });
});

test('parity C3: next-year balance sheet reports prior-year profit as previous years earnings without closing entry', () => {
  const ctx = egCompany();
  // Replicate the exact 2026 posted P&L present when Odoo captured C3 (52380 + 1100 + 666.67 = 54146.67), with no closing entry.
  postInvoice(ctx, 'out_invoice', '2026-01-10', 53480, { taxName: '0% Exports' });
  postInvoice(ctx, 'out_invoice', '2026-01-15', 1000, { taxName: '0% Exports' });
  postInvoice(ctx, 'in_invoice', '2026-01-16', 333.33, { taxName: '0% Imports' });
  const equity = balanceSheetEquityMap(ctx, '2027-01-31');
  const expected = Object.fromEntries(BATCH_C.C3.bs_2027_01_31_equity);
  assert.deepEqual(
    [equity.EQUITY, equity.RET, equity.UNALLOC, equity.CUR_UNALLOC, equity.PYE],
    [
      expected['EQUITY (& EARNINGS)'],
      expected.Equity,
      expected.Earnings,
      expected['Current Year Unallocated Earnings'],
      expected['Previous Years Earnings'],
    ],
  );
});

test('parity C4: bank statement line matched to outstanding receipt updates lines and settles invoice to paid', () => {
  const ctx = egCompany();
  const invId = postInvoice(ctx, 'out_invoice', '2026-01-10', 1000);
  const payRes = registerPayment(ctx.db, read(ctx.db, 'account.move', invId), {
    amount: '1140',
    date: '2026-01-20',
    journal_id: ctx.bank.id,
  });
  ctx.db = payRes.db ?? payRes;
  const payment = search(ctx.db, 'account.payment').find((p) => p.company_id === ctx.co);
  assert.equal(statusInPayment(read(ctx.db, 'account.move', invId), ctx.db), 'in_payment');

  const stLine = createStatementLine(ctx, '2026-01-25', 1140, 'A3 Receipt');
  assert.deepEqual(mizanLines(ctx, stLine.bank_move_id), odooLines(BATCH_C.C4.statement_before), 'C4 statement before');
  assert.equal(read(ctx.db, 'account.bank.statement.line', stLine.id).state, 'to_check', 'C4 statement line open before matching');

  ctx.db = write(ctx.db, 'account.bank.statement.line', stLine.id, { payment_id: payment.id });
  ctx.db = matchPayment(ctx.db, read(ctx.db, 'account.bank.statement.line', stLine.id)).db;
  const matched = read(ctx.db, 'account.bank.statement.line', stLine.id);
  assert.equal(matched.state, 'reconciled', 'C4 statement line reconciled');
  assert.equal(Number(matched.open_amount) || 0, 0, 'C4 statement line has nothing open');
  assert.deepEqual(mizanLines(ctx, matched.bank_move_id), odooLines(BATCH_C.C4.statement_after), 'C4 statement after');
  assert.equal(statusInPayment(read(ctx.db, 'account.move', invId), ctx.db), BATCH_C.C4.invoice_A1_payment_state_after);
});

test('parity C5: analytic distribution splits invoice and bill with rounding remainder', () => {
  const ctx = egCompany();
  const proj = createAnalyticProjects(ctx, ['Parity Project A', 'Parity Project B']);
  const invDist = { [proj['Parity Project A']]: BATCH_C.C5.invoice_distribution.A, [proj['Parity Project B']]: BATCH_C.C5.invoice_distribution.B };
  const billDist = { [proj['Parity Project A']]: BATCH_C.C5.bill_distribution.A, [proj['Parity Project B']]: BATCH_C.C5.bill_distribution.B };
  const invId = postInvoice(ctx, 'out_invoice', '2026-01-10', 1000, { extraLine: { analytic_distribution: invDist } });
  const billId = postInvoice(ctx, 'in_invoice', '2026-01-11', BATCH_C.C5.bill_price, { extraLine: { analytic_distribution: billDist } });

  const actual = search(ctx.db, 'account.analytic.line')
    .filter((l) => l.move_id === invId || l.move_id === billId)
    .map((l) => [read(ctx.db, 'account.analytic.account', l.account_id).name, l.amount, role(ctx, l.general_account)]);
  const expected = BATCH_C.C5.analytic_lines.map(([name, amount, code]) => [name, amount, ODOO_ROLE[code]]);
  assert.deepEqual(sorted(actual), sorted(expected));
});

test('parity C6: seeded 15-day and 30-day follow-up levels match Odoo configuration fields', () => {
  const db = seed();
  const seeded = search(db, 'account.followup.level').sort((a, b) => a.delay - b.delay);
  const levels = seeded.map((l) => ({ delay: l.display_delay, timing: l.reminder_timing, send_email: l.send_email, send_sms: l.send_sms }));
  const expected15And30 = BATCH_C.C6.followup_levels
    .slice(1)
    .map(({ delay, timing, send_email, send_sms }) => ({ delay, timing, send_email, send_sms }));
  assert.deepEqual(levels, expected15And30);
  // The stored signed delay is what selects a level: Odoo's 'after' N days is +N.
  assert.deepEqual(seeded.map((l) => Number(l.delay)), expected15And30.map(({ delay, timing }) => (timing === 'before' ? -delay : delay)));
});

test('parity C7: storable inventory flow matches Odoo net balances per role and invoice AR/income/COGS-expense', () => {
  const ctx = egCompany();
  ctx.db = write(ctx.db, 'res.company', ctx.co, {
    anglo_saxon_accounting: true,
    inventory_valuation: 'real_time',
    inventory_period: 'manual',
  });
  const prod = create(ctx.db, 'product', {
    name: 'Storable Widget',
    type: 'goods',
    cost: 10,
    list_price: 20,
    cost_method: 'fifo',
    valuation: 'real_time',
    qty_available: 0,
    company_id: ctx.co,
  });
  ctx.db = prod.db;

  const po = create(ctx.db, 'purchase.order', {
    partner_id: ctx.partner,
    company_id: ctx.co,
    order_line: [{ product_id: prod.id, qty: 4, price_unit: 10, tax: 0 }],
  });
  ctx.db = po.db;
  runButton(ctx, 'purchase.order', po.id, 'Confirm Order');
  const inPick = search(ctx.db, 'stock.picking').find((p) => p.purchase_id === po.id);
  runButton(ctx, 'stock.picking', inPick.id, 'Validate');

  const so = create(ctx.db, 'sale.order', {
    partner_id: ctx.partner,
    company_id: ctx.co,
    order_line: [{ product_id: prod.id, qty: 4, price_unit: 20, tax: 0 }],
  });
  ctx.db = so.db;
  runButton(ctx, 'sale.order', so.id, 'Confirm');
  const outPick = search(ctx.db, 'stock.picking').find((p) => p.sale_id === so.id);
  runButton(ctx, 'stock.picking', outPick.id, 'Validate');

  runButton(ctx, 'sale.order', so.id, 'Create Invoice');
  const inv = search(ctx.db, 'account.move').find((m) => m.sale_id === so.id);
  ctx.db = write(ctx.db, 'account.move', inv.id, {
    invoice_date: '2026-01-21',
    date: '2026-01-21',
    invoice_line_ids: inv.invoice_line_ids.map((l) => ({ ...l, tax_ids: [], tax: 0 })),
  });
  ctx.db = postMove(ctx.db, inv.id);

  runButton(ctx, 'purchase.order', po.id, 'Create Bill');
  const bill = search(ctx.db, 'account.move').find((m) => m.purchase_id === po.id);
  ctx.db = write(ctx.db, 'account.move', bill.id, {
    invoice_date: '2026-01-21',
    date: '2026-01-21',
    invoice_line_ids: bill.invoice_line_ids.map((l) => ({ ...l, tax_ids: [], tax: 0 })),
  });
  ctx.db = postMove(ctx.db, bill.id);

  // Each document's own postings. Receivable, income and COGS match Odoo's invoice; where Odoo posts the stock side
  // straight to valuation (and nothing on receipt or delivery), Mizan goes through its stock interim account (known difference).
  const pickingEntry = (pickingId) => {
    const ids = [...new Set(search(ctx.db, 'stock.valuation.layer').filter((l) => l.picking_id === pickingId && l.move_id).map((l) => l.move_id))];
    assert.equal(ids.length, 1, `one valuation entry for picking ${pickingId}`);
    return ids[0];
  };
  assert.deepEqual(mizanLines(ctx, pickingEntry(inPick.id)), sorted([['stock_interim', 0, 40], ['stock_valuation', 40, 0]]), 'C7 receipt entry');
  assert.deepEqual(mizanLines(ctx, pickingEntry(outPick.id)), sorted([['stock_interim', 40, 0], ['stock_valuation', 0, 40]]), 'C7 delivery entry');
  const odooInvoice = odooLines(BATCH_C.C7.invoice).filter(([r]) => r !== 'stock_valuation');
  assert.deepEqual(mizanLines(ctx, inv.id), sorted([...odooInvoice.map(([r, d, c]) => [r === 'expense' ? 'cogs' : r, d, c]), ['stock_interim', 0, 40]]), 'C7 invoice entry');
  const odooBill = odooLines(BATCH_C.C7.vendor_bill_storable).filter(([r]) => r !== 'stock_valuation');
  assert.deepEqual(mizanLines(ctx, bill.id), sorted([...odooBill, ['stock_interim', 40, 0]]), 'C7 vendor bill entry');

  // Net GL balance across all moves matches Odoo (receivable +80, income -80, expense/cogs +40, payable -40, stock_valuation 0).
  const net = {};
  for (const m of search(ctx.db, 'account.move').filter((m) => m.company_id === ctx.co && m.state === 'posted')) {
    for (const [r, d, c] of mizanLines(ctx, m.id)) {
      const normalized = r === 'cogs' ? 'expense' : r;
      net[normalized] = Math.round(((net[normalized] ?? 0) + d - c) * 100) / 100;
    }
  }
  const odooNet = {};
  for (const [code, , d, c] of [...BATCH_C.C7.invoice, ...BATCH_C.C7.vendor_bill_storable]) {
    const r = ODOO_ROLE[code];
    odooNet[r] = Math.round(((odooNet[r] ?? 0) + d - c) * 100) / 100;
  }
  const nonZero = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v).sort());
  assert.deepEqual(nonZero(net), nonZero(odooNet));
});
