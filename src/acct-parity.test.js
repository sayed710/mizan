// Odoo 20 number parity: Mizan reproduces entries captured from a real Odoo 20 instance (src/fixtures/odoo-parity).
// Accounts are compared by role, since Mizan's chart codes differ from Odoo's l10n_eg codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { creditNote, postMove, registerPayment, residual, reverseEntries, statusInPayment } from './models/accounting.js';
import { trialBalance } from './models/reports.js';
import { agedBalance, taxReport, taxesByTax } from './models/finance.js';
import { balanceSheet, profitAndLoss } from './models/ledger.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';

const BATCH_A = JSON.parse(readFileSync(new URL('./fixtures/odoo-parity/batchA.json', import.meta.url), 'utf8'));
const A = BATCH_A.scenarios;

const ODOO_ROLE = {
  '150100': 'receivable', '220100': 'payable', '220300': 'output', '151100': 'input', '500100': 'income', '424800': 'expense',
  '150800': 'outstanding_in', '150900': 'outstanding_out', '160100': 'bank', '430800': 'discount', '430700': 'fx_loss', '220399': 'caba_transition',
};

// Known difference: an early-payment discount is its own entry beside the payment (Odoo puts it in the payment
// entry), so payments compare the net per role over every entry the payment created.
// Known difference: Odoo dates the A8 exchange difference entry 2026-02-28 (month end); Mizan books the loss on the
// payment date (2026-02-10). The A8 test pins both dates so the difference cannot change unnoticed.
// Known difference: Odoo's cash-basis entry also books a net-zero 'Base Tax Received' (210802) debit/credit pair;
// Mizan does not, so that account is left out of the trial balance comparison.

function egCompany() {
  let db = seed();
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  db = write(db, 'res.currency', egp.id, { active: true });
  const res = createCompany(db, { name: 'Parity EG', chart_template: 'eg', currency_id: egp.id });
  db = res.db;
  const co = res.id;
  const company = read(db, 'res.company', co);
  const code = (c) => search(db, 'account.account').find((a) => a.company_id === co && a.code === c)?.id;
  const roles = {
    [company.account_default_receivable_id]: 'receivable', [company.account_default_payable_id]: 'payable',
    [code('251000')]: 'output', [code('131000')]: 'input', [code('251100')]: 'caba_transition',
    [company.expense_early_payment_discount_account_id]: 'discount', [company.expense_currency_exchange_account_id]: 'fx_loss',
    [company.outstanding_receipts_account_id]: 'outstanding_in', [company.outstanding_payments_account_id]: 'outstanding_out',
  };
  const tax = (use, name) => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name && t.active !== false).id;
  const term = (name) => search(db, 'account.payment.term').find((t) => t.company_id === co && t.name === name).id;
  const bank = search(db, 'account.journal').find((j) => j.company_id === co && j.type === 'bank');
  const partner = create(db, 'res.partner', { name: 'Parity Customer', is_company: true });
  db = partner.db;
  return { get db() { return db; }, set db(v) { db = v; }, co, roles, tax, term, bank, partner: partner.id };
}

function post(ctx, move_type, date, price_unit, extra = {}, taxName = 'VAT 14%') {
  const taxId = ctx.tax(move_type.startsWith('out') ? 'sale' : 'purchase', taxName);
  const line = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Service', qty: 1, price_unit, tax_ids: [taxId] }, 'tax_ids', ctx.db, { move_type, company_id: ctx.co },
  );
  const r = create(ctx.db, 'account.move', { move_type, partner_id: ctx.partner, invoice_date: date, date, company_id: ctx.co, invoice_line_ids: [line], ...extra });
  ctx.db = postMove(r.db, r.id);
  return r.id;
}

function pay(ctx, id, amount, date) {
  const r = registerPayment(ctx.db, read(ctx.db, 'account.move', id), { amount: String(amount), date, journal_id: ctx.bank.id });
  ctx.db = r.db ?? r;
}

/** Role of a Mizan journal item: mapped account, else bank/income/expense by account type. */
function role(ctx, accountId) {
  if (ctx.roles[accountId]) return ctx.roles[accountId];
  const acc = read(ctx.db, 'account.account', accountId);
  if (acc.account_type === 'asset_cash' || ctx.bank.default_account_id === accountId) return 'bank';
  if (acc.account_type.startsWith('income')) return 'income';
  if (acc.account_type.startsWith('expense')) return 'expense';
  return acc.code;
}

const sorted = (rows) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
const mizanLines = (ctx, id, { due = false } = {}) => sorted(read(ctx.db, 'account.move', id).line_ids
  .filter((l) => (l.debit || 0) || (l.credit || 0))
  .map((l) => [role(ctx, l.account_id), l.debit || 0, l.credit || 0, ...(due && l.date_maturity ? [l.date_maturity] : [])]));
const odooLines = (g, { due = false } = {}) => sorted(g.lines.map(([code, , d, c, ...rest]) => {
  const date = rest.find((v) => typeof v === 'string');
  return [ODOO_ROLE[code], d, c, ...(due && date ? [date] : [])];
}));

/** Net debit-credit per role over several Mizan moves, for entries Odoo books as one move. */
function roleNet(ctx, ids) {
  const net = {};
  for (const id of ids) for (const [r, d, c] of mizanLines(ctx, id)) net[r] = Math.round(((net[r] ?? 0) + d - c) * 100) / 100;
  return net;
}
const odooNet = (g) => Object.fromEntries(Object.entries(g.lines.reduce((acc, [code, , d, c]) => {
  acc[ODOO_ROLE[code]] = (acc[ODOO_ROLE[code]] ?? 0) + d - c;
  return acc;
}, {})).map(([k, v]) => [k, Math.round(v * 100) / 100]));

const newEntries = (ctx, before) => search(ctx.db, 'account.move').filter((m) => m.id > before && m.move_type === 'entry' && m.state === 'posted').map((m) => m.id);
const lastId = (ctx) => Math.max(0, ...search(ctx.db, 'account.move').map((m) => m.id));

test('parity A1/A2/A6: invoice and bill entries equal Odoo by role', () => {
  const ctx = egCompany();
  for (const [key, type, date, price] of [['A1', 'out_invoice', '2026-01-10', 1000], ['A2', 'in_invoice', '2026-01-11', 500], ['A6', 'out_invoice', '2026-01-12', 900]]) {
    const id = post(ctx, type, date, price);
    const move = read(ctx.db, 'account.move', id);
    assert.equal(move.amount_total, A[key].move.total, `${key} total`);
    assert.deepEqual(mizanLines(ctx, id, { due: true }), odooLines(A[key].move, { due: true }), `${key} lines`);
  }
});

test('parity A3/A4: full and two partial payments settle the invoice like Odoo', () => {
  const ctx = egCompany();
  const a3 = post(ctx, 'out_invoice', '2026-01-10', 1000);
  let before = lastId(ctx);
  pay(ctx, a3, 1140, '2026-01-20');
  assert.deepEqual(roleNet(ctx, newEntries(ctx, before)), odooNet(A.A3.payment));
  assert.equal(residual(read(ctx.db, 'account.move', a3), ctx.db), A.A3.invoice.residual);
  assert.equal(statusInPayment(read(ctx.db, 'account.move', a3), ctx.db), A.A3.invoice.ps);

  const a4 = post(ctx, 'out_invoice', '2026-01-12', 900);
  before = lastId(ctx);
  pay(ctx, a4, 600, '2026-01-20');
  assert.deepEqual(roleNet(ctx, newEntries(ctx, before)), odooNet(A.A4.payment1), 'A4 first payment');
  assert.equal(read(ctx.db, 'account.move', a4).payment_state, 'partial');
  assert.equal(residual(read(ctx.db, 'account.move', a4), ctx.db), 426);
  before = lastId(ctx);
  pay(ctx, a4, 426, '2026-01-25');
  assert.deepEqual(roleNet(ctx, newEntries(ctx, before)), odooNet(A.A4.payment2), 'A4 second payment');
  assert.equal(residual(read(ctx.db, 'account.move', a4), ctx.db), A.A4.invoice.residual);
  assert.equal(statusInPayment(read(ctx.db, 'account.move', a4), ctx.db), A.A4.invoice.ps);
});

test('parity A9: 30% now / balance 60 days splits the receivable with Odoo due dates', () => {
  const ctx = egCompany();
  const id = post(ctx, 'out_invoice', '2026-01-14', 1000, { invoice_payment_term_id: ctx.term('30% Now, Balance 60 Days') });
  assert.deepEqual(mizanLines(ctx, id, { due: true }), odooLines(A.A9.move, { due: true }));
});

test('parity A10: 2/7 Net 30 early payment books the same discount and tax adjustment as Odoo', () => {
  const ctx = egCompany();
  const id = post(ctx, 'out_invoice', '2026-01-15', 1000, { invoice_payment_term_id: ctx.term('2/7 Net 30') });
  assert.deepEqual(mizanLines(ctx, id, { due: true }), odooLines(A.A10.move, { due: true }));
  const before = lastId(ctx);
  pay(ctx, id, 1117.2, '2026-01-20');
  assert.deepEqual(roleNet(ctx, newEntries(ctx, before)), odooNet(A.A10.payment));
  assert.equal(residual(read(ctx.db, 'account.move', id), ctx.db), 0);
});

test('parity A5: a full credit note mirrors the invoice and settles it', () => {
  const ctx = egCompany();
  const a7 = post(ctx, 'out_invoice', '2026-01-13', 1000);
  const before = lastId(ctx);
  const res = creditNote(ctx.db, read(ctx.db, 'account.move', a7), { date: '2026-01-21', post: true });
  ctx.db = res.db ?? res;
  let refund = search(ctx.db, 'account.move').find((m) => m.id > before && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  refund = read(ctx.db, 'account.move', refund.id);
  assert.deepEqual(mizanLines(ctx, refund.id), odooLines(A.A5.credit));
  assert.equal(refund.amount_total, A.A5.credit.total);
  assert.equal(residual(refund, ctx.db), A.A5.credit.residual);
  assert.equal(residual(read(ctx.db, 'account.move', a7), ctx.db), A.A5.original.residual);
  assert.equal(statusInPayment(read(ctx.db, 'account.move', a7), ctx.db), A.A5.original.ps);
});

test('parity A12: a manual entry and its reversal equal Odoo', () => {
  const ctx = egCompany();
  const company = read(ctx.db, 'res.company', ctx.co);
  const expense = search(ctx.db, 'account.account').find((a) => a.company_id === ctx.co && a.account_type === 'expense').id;
  const cash = ctx.bank.default_account_id;
  const r = create(ctx.db, 'account.move', { move_type: 'entry', date: '2026-01-18', company_id: ctx.co, journal_id: company.default_general_journal_id,
    line_ids: [{ account_id: expense, debit: 300, credit: 0, name: 'Cost' }, { account_id: cash, debit: 0, credit: 300, name: 'Cost' }] });
  ctx.db = postMove(r.db, r.id);
  assert.deepEqual(mizanLines(ctx, r.id), odooLines(A.A12.entry));
  const reversed = reverseEntries(ctx.db, [r.id], { date: '2026-01-31' });
  ctx.db = reversed.db;
  assert.equal(read(ctx.db, 'account.move', reversed.ids[0]).date, A.A12.reversal.date);
  assert.deepEqual(mizanLines(ctx, reversed.ids[0]), odooLines(A.A12.reversal));
});

test('parity A11: cash-basis VAT moves the paid share from the transition account to output VAT', () => {
  const ctx = egCompany();
  const id = post(ctx, 'out_invoice', '2026-01-17', 1000, {}, 'VAT 14% (Cash Basis)');
  assert.deepEqual(mizanLines(ctx, id, { due: true }), odooLines(A.A11.invoice, { due: true }));
  const before = lastId(ctx);
  pay(ctx, id, 570, '2026-01-22');
  const nonZero = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v).sort());
  assert.deepEqual(nonZero(roleNet(ctx, newEntries(ctx, before))), nonZero(odooNet({ lines: [...A.A11.payment.lines, ...A.A11.caba.lines] })));
  assert.equal(residual(read(ctx.db, 'account.move', id), ctx.db), A.A11.after.residual);
});

test('parity A8: a USD invoice paid at a lower rate books Odoo\'s exchange loss', () => {
  const ctx = egCompany();
  const usd = ctx.db.records['res.currency'].find((c) => c.name === 'USD');
  const egp = read(ctx.db, 'res.company', ctx.co).currency_id;
  ctx.db = write(ctx.db, 'res.currency', egp, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }, { date: '2026-02-01', rate: 48, company_id: null }] });
  const id = post(ctx, 'out_invoice', '2026-01-16', 1000, { currency_id: usd.id }, '0% Exports');
  const withCurrency = (lines) => sorted(lines.map(([r, d, c, cur]) => [r, d, c, cur]));
  const invoiceLines = read(ctx.db, 'account.move', id).line_ids.filter((l) => l.debit || l.credit)
    .map((l) => [role(ctx, l.account_id), l.debit || 0, l.credit || 0, l.amount_currency]);
  assert.deepEqual(withCurrency(invoiceLines), withCurrency(A.A8.invoice.lines.map(([code, , d, c, cur]) => [ODOO_ROLE[code], d, c, cur])));
  const before = lastId(ctx);
  const r = registerPayment(ctx.db, read(ctx.db, 'account.move', id), { amount: '1000', date: '2026-02-10', journal_id: ctx.bank.id, currency_id: usd.id });
  ctx.db = r.db ?? r;
  const entries = newEntries(ctx, before);
  const net = roleNet(ctx, entries);
  const want = odooNet({ lines: [...A.A8.payment.lines, ...A.A8.exchange.lines] });
  assert.deepEqual(net, want);
  // Payment and exchange loss both dated 2026-02-10 in Mizan (Odoo: payment 02-10, exchange 02-28; see the known difference).
  assert.deepEqual([...new Set(entries.map((e) => read(ctx.db, 'account.move', e).date))], [A.A8.payment.date]);
  // Mizan matches Odoo: the outstanding receipts line carries USD 1000 even when the bank journal has no currency.
  const outLine = entries.flatMap((e) => read(ctx.db, 'account.move', e).line_ids).find((l) => role(ctx, l.account_id) === 'outstanding_in');
  assert.equal(outLine?.currency_id, usd.id);
  assert.equal(outLine?.amount_currency, 1000);
  assert.equal(residual(read(ctx.db, 'account.move', id), ctx.db), 0);
});

/** Every batch A scenario in one company, in the order and on the dates they were captured in Odoo. */
function batchA(ctx) {
  const usd = ctx.db.records['res.currency'].find((c) => c.name === 'USD');
  const egp = read(ctx.db, 'res.company', ctx.co).currency_id;
  ctx.db = write(ctx.db, 'res.currency', egp, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }, { date: '2026-02-01', rate: 48, company_id: null }] });
  const a1 = post(ctx, 'out_invoice', '2026-01-10', 1000);
  post(ctx, 'in_invoice', '2026-01-11', 500);
  const a6 = post(ctx, 'out_invoice', '2026-01-12', 900);
  const a7 = post(ctx, 'out_invoice', '2026-01-13', 1000);
  post(ctx, 'out_invoice', '2026-01-14', 1000, { invoice_payment_term_id: ctx.term('30% Now, Balance 60 Days') });
  const a10 = post(ctx, 'out_invoice', '2026-01-15', 1000, { invoice_payment_term_id: ctx.term('2/7 Net 30') });
  const a8 = post(ctx, 'out_invoice', '2026-01-16', 1000, { currency_id: usd.id }, '0% Exports');
  const a11 = post(ctx, 'out_invoice', '2026-01-17', 1000, {}, 'VAT 14% (Cash Basis)');
  const company = read(ctx.db, 'res.company', ctx.co);
  const expense = search(ctx.db, 'account.account').find((a) => a.company_id === ctx.co && a.account_type === 'expense').id;
  const entry = create(ctx.db, 'account.move', { move_type: 'entry', date: '2026-01-18', company_id: ctx.co, journal_id: company.default_general_journal_id,
    line_ids: [{ account_id: expense, debit: 300, credit: 0, name: 'Cost' }, { account_id: ctx.bank.default_account_id, debit: 0, credit: 300, name: 'Cost' }] });
  ctx.db = postMove(entry.db, entry.id);
  ctx.db = reverseEntries(ctx.db, [entry.id], { date: '2026-01-31' }).db;
  pay(ctx, a1, 1140, '2026-01-20');
  pay(ctx, a6, 600, '2026-01-20');
  pay(ctx, a6, 426, '2026-01-25');
  pay(ctx, a10, 1117.2, '2026-01-20');
  const cn = creditNote(ctx.db, read(ctx.db, 'account.move', a7), { date: '2026-01-21', post: true });
  ctx.db = cn.db ?? cn;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === a7 && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  pay(ctx, a11, 570, '2026-01-22');
  const r = registerPayment(ctx.db, read(ctx.db, 'account.move', a8), { amount: '1000', date: '2026-02-10', journal_id: ctx.bank.id, currency_id: usd.id });
  ctx.db = r.db ?? r;
}

/** Odoo trial balance per role: [initial, debit, credit, end] summed over its leaf accounts. */
function odooTrialRoles(date) {
  const roles = {};
  for (const [name, ...cols] of BATCH_A.reports[date].tb.lines) {
    const code = /^(\d{6}) /.exec(name)?.[1];
    if (!code || !ODOO_ROLE[code] || /0000$/.test(code)) continue;
    const role = ODOO_ROLE[code];
    roles[role] = (roles[role] ?? [0, 0, 0, 0]).map((v, i) => Math.round((v + cols[i]) * 100) / 100);
  }
  return roles;
}

for (const date of ['2026-01-31', '2026-02-28']) {
  test(`parity batch A reports: trial balance columns by role and the VAT return at ${date} equal Odoo`, () => {
    const ctx = egCompany();
    batchA(ctx);
    // Reports convert to the active company's currency, as Odoo's do.
    ctx.db = { ...ctx.db, settings: { ...ctx.db.settings, current_company_id: ctx.co } };
    const { rows } = trialBalance(ctx.db, { from: '2026-01-01', to: date, company_id: ctx.co });
    const mizan = {};
    for (const row of rows) {
      const r = role(ctx, row.account.id);
      mizan[r] = (mizan[r] ?? [0, 0, 0, 0]).map((v, i) => Math.round((v + [row.initial, row.debit, row.credit, row.end][i]) * 100) / 100);
    }
    const shown = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.some(Boolean)).sort());
    assert.deepEqual(shown(mizan), shown(odooTrialRoles(date)));
    const odooTax = Object.fromEntries(BATCH_A.reports[date].tax.lines.map(([name, base, tax]) => [name.split('.')[0], { base, tax }]));
    const vat = taxReport(ctx.db, { from: '2026-01-01', to: date, company_id: ctx.co });
    assert.deepEqual([vat.output, vat.input, vat.payable], [odooTax['11'].tax, odooTax['12'].tax, odooTax['13'].tax]);
    // Odoo's lines 1 and 6 are the standard-rated (14%) bases; zero-rated exports sit on their own tax.
    const taxRows = taxesByTax(ctx.db, { from: '2026-01-01', to: date, company_id: ctx.co });
    const base14 = (side) => Math.round(taxRows.filter((r) => r.side === side && read(ctx.db, 'account.tax', r.tax_id)?.amount === 14).reduce((s, r) => s + r.base, 0) * 100) / 100;
    assert.deepEqual([base14('sale'), base14('purchase')], [odooTax['1'].base, odooTax['6'].base], 'standard-rated bases');
  });
}

const round2 = (v) => Math.round(v * 100) / 100;
const nonZeroRoles = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v).sort());

/** Odoo report lines per role: leaf account rows only ("150100 Accounts Receivable"), summed by role, zero roles dropped. */
function odooRoleBalances(lines) {
  const out = {};
  for (const [name, value] of lines) {
    const code = /^(\d{6}) /.exec(name)?.[1];
    if (!code) continue;
    out[ODOO_ROLE[code] ?? code] = round2((out[ODOO_ROLE[code] ?? code] ?? 0) + value);
  }
  return nonZeroRoles(out);
}
const odooLine = (lines, label) => lines.find(([name]) => name === label)?.[1];
const AGED_COLUMNS = ['current', '1_30', '31_60', '61_90', '91_120', 'older', 'total'];

for (const date of ['2026-01-31', '2026-02-28']) {
  test(`parity batch A reports: profit and loss, balance sheet and aged balances at ${date} equal Odoo`, () => {
    const ctx = egCompany();
    batchA(ctx);
    ctx.db = { ...ctx.db, settings: { ...ctx.db.settings, current_company_id: ctx.co } };
    const golden = BATCH_A.reports[date];
    const byRole = (rows) => {
      const out = {};
      for (const r of rows) out[role(ctx, r.account.id)] = round2((out[role(ctx, r.account.id)] ?? 0) + (r.balance || 0));
      return nonZeroRoles(out);
    };

    const pl = profitAndLoss(ctx.db, { from: '2026-01-01', to: date, company_id: ctx.co });
    const plRoles = byRole([...pl.detail.revenue, ...pl.detail.cost, ...pl.detail.expense, ...pl.detail.otherIncome, ...pl.detail.otherExpense]);
    assert.deepEqual(plRoles, odooRoleBalances(golden.pl.lines), 'P&L lines by role');
    assert.equal(pl.revenue, odooLine(golden.pl.lines, 'Revenue'));
    assert.equal(pl.net, odooLine(golden.pl.lines, 'Net Profit'));

    const bs = balanceSheet(ctx.db, { to: date, company_id: ctx.co });
    const bsRoles = byRole([...bs.assets, ...bs.liabilities, ...bs.equity]);
    assert.deepEqual(bsRoles, odooRoleBalances(golden.bs.lines), 'balance sheet lines by role');
    assert.equal(bs.totalAssets, odooLine(golden.bs.lines, 'ASSETS'));
    assert.equal(bs.totalLiabilities, odooLine(golden.bs.lines, 'LIABILITIES'));
    assert.equal(bs.earnings, odooLine(golden.bs.lines, 'Current Year Unallocated Earnings'));
    assert.equal(round2(bs.totalLiabilities + bs.totalEquity), odooLine(golden.bs.lines, 'LIABILITIES + EQUITY'));

    for (const [kind, key] of [['receivable', 'aged_rec'], ['payable', 'aged_pay']]) {
      const { rows } = agedBalance(ctx.db, kind, date, ctx.co);
      const totals = AGED_COLUMNS.map((k) => round2(rows.reduce((s, r) => s + (r[k] ?? 0), 0)));
      const label = kind === 'receivable' ? 'Aged Receivable' : 'Aged Payable';
      const totalRow = golden[key].lines.find(([name]) => name === label);
      if (!totalRow) throw new Error(`Odoo ${key} has no '${label}' total row`);
      const [, , ...odoo] = totalRow;
      assert.deepEqual(totals, odoo, `${kind} aged buckets`);
    }
  });
}
