// Regression tests for the UAE FAF code-review findings (permit immutability, scope, AED, signs, snapshots, POS, closing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { postMove } from './models/accounting.js';
import { models, modelsForApps, redactForApps, writableModelsForApps } from './models/index.js';
import { createCompany } from './models/company.js';
import { countryIdFor, stateIdFor } from './models/country.js';
import { applyDiff, diffDb } from './sync.js';
import { computeMoveHash } from './models/hash_chain.js';
import { secureEntries } from './models/hash_chain.js';
import { closeFiscalYear, reopenFiscalYear } from './models/closing.js';
import { payOrder, startSession } from './models/pos.js';
import { translate } from './i18n.js';
import { generalLedger } from './models/reports.js';
import { setupDom, find } from './test-support/dom.js';
import {
  buildUaeAuditFile,
  uaeAuditFileToCsv,
  uaeAuditPeriodError,
  uaeTaxCode,
} from './models/uaeAuditFile.js';
import { fromCsv } from './csv.js';

const props = (node) => node?.[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
const textOf = (node) => (node?.nodeType === 3 ? node.nodeValue : (node?.childNodes ?? []).map(textOf).join(''));

function uaeSetup(extraCompany = {}) {
  let db = seed();
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  const usd = db.records['res.currency'].find((c) => c.name === 'USD');
  db = write(db, 'res.currency', aed.id, { active: true, rate_ids: [{ date: '2026-01-01', rate: 4 }] });
  db = write(db, 'res.currency', usd.id, { active: true });
  const ae = countryIdFor(db, 'AE');
  const us = countryIdFor(db, 'US');
  const res = createCompany(db, {
    name: 'Emirates Trading LLC',
    vat: '100123456789003',
    tax_agency_name: 'Gulf Tax Agency',
    tan: '3000000001',
    tax_agent_name: 'Amira Al Mansoori',
    taan: '2000000002',
    chart_template: 'ae',
    currency_id: aed.id,
    country_id: ae,
    state_id: stateIdFor(db, 'DU', ae),
    ...extraCompany,
  });
  db = res.db;
  const co = res.id;
  const tax = (use, name) => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name).id;
  const partner = (vals) => {
    const r = create(db, 'res.partner', vals);
    db = r.db;
    return r.id;
  };
  const p = {
    custAE: partner({ name: 'Dubai Buyer LLC', is_company: true, vat: '100999888777003', country_id: ae }),
    custUS: partner({ name: 'US Export Inc', is_company: true, country_id: us }),
    vendAE: partner({ name: 'Al Ain Supply Co', is_company: true, vat: '100555444333003', country_id: ae }),
    vendUS: partner({ name: 'US Cloud Vendor', is_company: true, country_id: us }),
  };
  return { get db() { return db; }, set db(v) { db = v; }, co, aed, usd, ae, tax, p };
}

function makeDoc(ctx, move_type, partner_id, date, lines, extraMove = {}) {
  const preparedLines = lines.map(({ name, qty = 1, price_unit, taxId, ...rest }) => models['account.move'].fields.invoice_line_ids.onchange(
    { name, qty, price_unit, tax_ids: taxId ? [taxId] : [], ...rest },
    'tax_ids',
    ctx.db,
    { move_type, company_id: ctx.co, currency_id: extraMove.currency_id ?? null },
  ));
  const r = create(ctx.db, 'account.move', {
    move_type, partner_id, invoice_date: date, date, company_id: ctx.co, invoice_line_ids: preparedLines, ...extraMove,
  });
  ctx.db = r.db;
  return r.id;
}

function postDoc(ctx, move_type, partner_id, date, lines, extraMove = {}) {
  const id = makeDoc(ctx, move_type, partner_id, date, lines, extraMove);
  ctx.db = postMove(ctx.db, id);
  return id;
}

const period = (ctx) => ({ from: '2026-01-01', to: '2026-01-31', company_id: ctx.co });
const rawMove = (db, id, patch) => ({
  ...db,
  records: { ...db.records, 'account.move': db.records['account.move'].map((m) => (m.id === id ? { ...m, ...patch } : m)) },
});
const sync = (db, next, isAdmin = true) => applyDiff(db, diffDb(db, next), { author: 'test', isAdmin, allowed: null });

// Finding 1: the import permit is immutable once posted, locked or secured, and secured hashes cover it.
test('FAF review 1: posted, locked and secured bills keep their import permit (write and sync); hash v7 covers it', () => {
  const ctx = uaeSetup();
  const billId = postDoc(ctx, 'in_invoice', ctx.p.vendUS, '2026-01-12', [
    { name: 'Cloud Hosting', price_unit: 1200, taxId: ctx.tax('purchase', '5% R C') },
  ], { permit_no: 'PRM-1' });

  assert.equal(models['account.move'].fields.permit_no.readonly(read(ctx.db, 'account.move', billId)), true);
  assert.equal(models['account.move'].fields.permit_no.readonly({ state: 'draft' }), false);
  assert.throws(() => write(ctx.db, 'account.move', billId, { permit_no: 'PRM-FORGED' }), /Posted entries cannot be edited|locked|Secured/);
  assert.throws(() => sync(ctx.db, rawMove(ctx.db, billId, { permit_no: 'PRM-FORGED' })), /Posted entries cannot be edited|locked|Secured/);

  // Locked period: the lock guard refuses the change by itself.
  const locked = write(ctx.db, 'res.company', ctx.co, { lock_date: '2026-02-28' });
  assert.throws(() => write(locked, 'account.move', billId, { permit_no: 'PRM-FORGED' }), /locked/);
  assert.throws(() => sync(locked, rawMove(locked, billId, { permit_no: 'PRM-FORGED' })), /locked/);

  // Secured: the permit is part of the hash and of the immutable fields.
  const journalId = read(ctx.db, 'account.move', billId).journal_id;
  const secured = secureEntries(write(ctx.db, 'account.journal', journalId, { restrict_mode_hash_table: true }), { companyId: ctx.co, hashDate: '2026-12-31' });
  const bill = read(secured, 'account.move', billId);
  assert.ok(bill.inalterable_hash);
  assert.equal(bill.inalterable_hash_version, 7);
  assert.equal(bill.inalterable_hash, computeMoveHash(bill, ''), 'chain starts at this bill');
  assert.notEqual(computeMoveHash({ ...bill, permit_no: 'PRM-FORGED' }, ''), bill.inalterable_hash, 'a changed permit breaks the hash');
  assert.throws(() => write(secured, 'account.move', billId, { permit_no: 'PRM-FORGED' }), /Secured entries cannot be modified/);
  assert.throws(() => sync(secured, rawMove(secured, billId, { permit_no: 'PRM-FORGED' })), /Secured entries cannot be modified/);
  assert.equal(buildUaeAuditFile(secured, period(ctx)).purchaseListing[0].PermitNo, 'PRM-1');
});

// Finding 8: agency and agent identity is an administrator-only company control.
test('FAF review 8: non-admin sync cannot change TAN/TAAN or agency/agent names; admin changes reach the export', () => {
  const ctx = uaeSetup();
  for (const [field, value] of [['tan', '3999999999'], ['taan', '2999999999'], ['tax_agency_name', 'Other Agency'], ['tax_agent_name', 'Other Agent']]) {
    const next = write(ctx.db, 'res.company', ctx.co, { [field]: value });
    assert.throws(() => sync(ctx.db, next, false), /Only administrators/, field);
  }
  const next = write(write(ctx.db, 'res.company', ctx.co, { tan: '3999999999' }), 'res.company', ctx.co, { tax_agent_name: 'Other Agent' });
  const applied = sync(ctx.db, next, true);
  const db = applied.db ?? applied;
  const info = buildUaeAuditFile(db, period(ctx)).companyInfo;
  assert.equal(info.TAN, '3999999999');
  assert.equal(info.TaxAgentName, 'Other Agent');
});

// Findings 2 and 7: the report's journal filter never narrows the file; open-ended periods are refused up front.
test('FAF review 2/7: journal-filtered view still exports every journal; open period disables both downloads', async () => {
  const ctx = uaeSetup();
  const saleId = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Sale', price_unit: 100, taxId: ctx.tax('sale', '5% DU') }]);
  postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-11', [{ name: 'Bill', price_unit: 50, taxId: ctx.tax('purchase', '5%') }]);
  const saleJournal = read(ctx.db, 'account.move', saleId).journal_id;
  const filtered = {
    ...ctx.db,
    unfilteredDb: ctx.db,
    records: { ...ctx.db.records, 'account.move': ctx.db.records['account.move'].filter((m) => m.journal_id === saleJournal) },
  };
  const faf = buildUaeAuditFile(filtered, period(ctx));
  assert.equal(faf.supplyListing.length, 1);
  assert.equal(faf.purchaseListing.length, 1, 'the other journal stays in the file');
  assert.ok(faf.generalLedger.some((r) => r.SourceType === 'AP'));
  assert.ok(uaeAuditFileToCsv(filtered, period(ctx)).includes('Bill'));

  assert.equal(uaeAuditPeriodError({ from: '', to: '2026-01-31' }), 'Set valid start and end dates before exporting an FTA Audit File');
  assert.equal(uaeAuditPeriodError({ from: '2026-02-01', to: '2026-01-31' }), 'Period start date must be on or before the end date');
  assert.equal(uaeAuditPeriodError({ from: '2026-01-01', to: '2026-01-31' }), null);

  const { makeEl } = setupDom();
  globalThis.location = { hash: '#/accounting' };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  const { Reports } = await import('./views/Reports.jsx');
  const scoped = { ...ctx.db, settings: { ...ctx.db.settings, current_company_id: ctx.co, allowed_company_ids: [ctx.co] } };
  await React.act(async () => commit(scoped));
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(Reports, { leaf: { report: 'tax' } })));
    const buttons = () => ['Export FAF (CSV)', 'Export Data (XML)'].map((label) => find(host, (n) => n.tagName === 'BUTTON' && textOf(n) === label));
    assert.ok(buttons().every(Boolean));
    const select = find(host, (n) => n.tagName === 'SELECT' && (n.childNodes ?? []).some((o) => o.value === 'all' || props(o)?.value === 'all'));
    assert.ok(select, 'period selector renders an All Dates choice');
    await React.act(async () => props(select).onChange({ target: { value: 'all' } }));
    for (const b of buttons()) assert.equal(props(b).disabled, true, 'open-ended period disables the download');
    assert.ok(find(host, (n) => n.tagName === 'SPAN' && textOf(n) === 'Set valid start and end dates before exporting an FTA Audit File'));
  } finally {
    await React.act(async () => root.unmount());
  }
  for (const s of ['Export Data (XML)', 'Application data export, not the FTA filing format', 'Configure the AED currency before exporting an FTA Audit File', 'Configure an exchange rate to AED before exporting an FTA Audit File', 'An invoice line combines taxes with different FTA tax codes; split it into one line per tax code']) {
    assert.match(translate(s, 'ar'), /[\u0600-\u06FF]/, s);
  }
});

// Finding 3: AED fields are dirhams even when the books are kept in another currency.
test('FAF review 3: a UAE company with USD books converts to AED at the transaction-date rate, keeps USD as FCY, and refuses without a rate', () => {
  const ctx = uaeSetup({ currency_id: uaeSetup().usd.id });
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Advisory', price_unit: 100, taxId: ctx.tax('sale', '5% DU') }]);
  const faf = buildUaeAuditFile(ctx.db, period(ctx));
  const [row] = faf.supplyListing;
  assert.deepEqual([row.SupplyValueAED, row.VATValueAED, row.FCYCode, row.SupplyFCY, row.VATFCY], [400, 20, 'USD', 100, 5]);
  assert.deepEqual(faf.supplyTotals, { SupplyTotalAED: 400, VATTotalAED: 20, TransactionCountTotal: 1 });
  assert.equal(faf.currency.name, 'AED');
  assert.equal(faf.glTotals.GLTCurrency, 'USD', 'ledger amounts stay in the books currency and say so');
  const aed = ctx.db.records['res.currency'].find((c) => c.name === 'AED');
  const noRate = write(ctx.db, 'res.currency', aed.id, { rate_ids: [] });
  assert.throws(() => buildUaeAuditFile(noRate, period(ctx)), /AED/);
});

// Finding 4: deductions keep their sign and zero-net buckets keep offsetting rows.
test('FAF review 4: a taxable invoice with a deduction exports signed base and VAT in company and document currency', () => {
  for (const currency of [null, 'usd']) {
    const ctx = uaeSetup();
    const extra = currency ? { currency_id: ctx.usd.id } : {};
    const k = currency ? 1 : 1;
    postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
      { name: 'Services', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') },
      { name: 'Deduction', price_unit: -200, taxId: ctx.tax('sale', '5% DU') },
    ], extra);
    const rows = buildUaeAuditFile(ctx.db, period(ctx)).supplyListing;
    const fx = currency ? 4 : 1;
    assert.deepEqual(rows.map((r) => r.SupplyValueAED), [1000 * fx * k, -200 * fx * k]);
    assert.deepEqual(rows.map((r) => r.VATValueAED), [50 * fx, -10 * fx]);
    if (currency) assert.deepEqual(rows.map((r) => [r.SupplyFCY, r.VATFCY]), [[1000, 50], [-200, -10]]);
  }
  const ctx = uaeSetup();
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
    { name: 'Goods', price_unit: 500, taxId: ctx.tax('sale', '5% DU') },
    { name: 'Offset', price_unit: -500, taxId: ctx.tax('sale', '5% DU') },
    { name: 'Other', price_unit: 100 },
  ]);
  const faf = buildUaeAuditFile(ctx.db, period(ctx));
  assert.deepEqual(faf.supplyListing.map((r) => [r.SupplyValueAED, r.VATValueAED]), [[500, 25], [-500, -25], [100, 0]], 'zero-net group keeps both rows');
  assert.deepEqual(faf.supplyTotals, { SupplyTotalAED: 100, VATTotalAED: 0, TransactionCountTotal: 3 });
});

// Finding 5: editing a tax later never relabels what was posted.
test('FAF review 5: re-export keeps the classification the posting snapshot recorded after the tax grids change', () => {
  const ctx = uaeSetup();
  const zr = ctx.tax('sale', '0%');
  postDoc(ctx, 'out_invoice', ctx.p.custUS, '2026-01-10', [{ name: 'Export', price_unit: 900, taxId: zr }]);
  assert.equal(buildUaeAuditFile(ctx.db, period(ctx)).supplyListing[0].TaxCode, 'ZR');
  const exemptBase = search(ctx.db, 'account.account.tag').find((t) => t.grid_key === 'VAT201 5 Base').id;
  const tax = read(ctx.db, 'account.tax', zr);
  ctx.db = write(ctx.db, 'account.tax', zr, {
    invoice_repartition_line_ids: tax.invoice_repartition_line_ids.map((r) => (r.repartition_type === 'base' ? { ...r, tag_ids: [exemptBase] } : r)),
  });
  assert.equal(uaeTaxCode(ctx.db, zr), 'EX', 'the live tax now classifies as exempt');
  assert.equal(buildUaeAuditFile(ctx.db, period(ctx)).supplyListing[0].TaxCode, 'ZR', 'the posted document keeps ZR');
});

// Finding 9: a refund is classified from the refund grids.
test('FAF review 9: uaeTaxCode follows the refund repartition rows for refunds', () => {
  const ctx = uaeSetup();
  const sr = ctx.tax('purchase', '5%');
  const rc = read(ctx.db, 'account.tax', ctx.tax('purchase', '5% R C'));
  ctx.db = write(ctx.db, 'account.tax', sr, { refund_repartition_line_ids: rc.refund_repartition_line_ids });
  assert.equal(uaeTaxCode(ctx.db, sr), 'SR');
  assert.equal(uaeTaxCode(ctx.db, sr, { side: 'refund' }), 'RC');
});

// Finding 10: components are classified individually; VAT decides the code of a line.
test('FAF review 10: a zero-rated component ordered before a standard-rated one does not decide the code; incompatible VAT codes refuse', () => {
  const ctx = uaeSetup();
  const zr = ctx.tax('sale', '0%');
  const sr = ctx.tax('sale', '5% DU');
  ctx.db = write(ctx.db, 'account.tax', zr, { sequence: 1 });
  ctx.db = write(ctx.db, 'account.tax', sr, { sequence: 5 });
  const group = create(ctx.db, 'account.tax', { name: 'Mixed group', type_tax_use: 'sale', amount_type: 'group', amount: 0, company_id: ctx.co, children_tax_ids: [zr, sr] });
  ctx.db = group.db;
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Mixed', price_unit: 100, taxId: group.id }]);
  const [row] = buildUaeAuditFile(ctx.db, period(ctx)).supplyListing;
  assert.deepEqual([row.TaxCode, row.VATValueAED, row.SupplyValueAED], ['SR', 5, 100]);

  const bad = create(ctx.db, 'account.tax', { name: 'Bad group', type_tax_use: 'purchase', amount_type: 'group', amount: 0, company_id: ctx.co, children_tax_ids: [ctx.tax('purchase', '5%'), ctx.tax('purchase', '5% R C')] });
  ctx.db = bad.db;
  postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-11', [{ name: 'Bad', price_unit: 100, taxId: bad.id }]);
  assert.throws(() => buildUaeAuditFile(ctx.db, period(ctx)), /different FTA tax codes/);
});

// Finding 11: VAT without a tax record is standard-rated, not out of scope.
test('FAF review 11: a bill line with a nonzero numeric tax and no tax record is not out of scope', () => {
  const ctx = uaeSetup();
  const digitized = create(ctx.db, 'account.move', { move_type: 'in_invoice', partner_id: ctx.p.vendAE, invoice_date: '2026-01-10', date: '2026-01-10', company_id: ctx.co, invoice_line_ids: [{ name: 'Digitized', qty: 1, price_unit: 100, tax: 5, tax_type: 'percent' }] });
  ctx.db = postMove(digitized.db, digitized.id);
  const [row] = buildUaeAuditFile(ctx.db, period(ctx)).purchaseListing;
  assert.equal(row.VATValueAED, 5);
  assert.equal(row.TaxCode, 'SR');
  postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-11', [{ name: 'No tax', price_unit: 100 }]);
  assert.equal(buildUaeAuditFile(ctx.db, period(ctx)).purchaseListing[1].TaxCode, 'OS');
});

// Finding 12: purchase rows carry the supplier's own document number.
test('FAF review 12: purchase InvoiceNo is the supplier reference with the journal number as fallback', () => {
  const ctx = uaeSetup();
  const withRef = postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-10', [{ name: 'A', price_unit: 100, taxId: ctx.tax('purchase', '5%') }], { ref: 'SUP-INV-77' });
  const without = postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-11', [{ name: 'B', price_unit: 100, taxId: ctx.tax('purchase', '5%') }]);
  const [a, b] = buildUaeAuditFile(ctx.db, period(ctx)).purchaseListing;
  assert.equal(a.InvoiceNo, 'SUP-INV-77');
  assert.equal(a.TransactionID, String(withRef));
  assert.equal(b.InvoiceNo, read(ctx.db, 'account.move', without).name);
});

// Finding 14: closing and reopening entries are movements of the period.
test('FAF review 14: the general ledger keeps year-end closing and reopening entries and reconciles', () => {
  const ctx = uaeSetup();
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Sale', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') }]);
  const year = create(ctx.db, 'account.fiscal.year', { name: 'FY Jan', date_from: '2026-01-01', date_to: '2026-01-31', company_id: ctx.co });
  ctx.db = reopenFiscalYear(closeFiscalYear(year.db, year.id), year.id);
  const faf = buildUaeAuditFile(ctx.db, period(ctx));
  const closingRows = faf.generalLedger.filter((r) => /closing|reopen/i.test(r.TransactionDescription) || /Fiscal/.test(r.TransactionDescription));
  assert.ok(closingRows.length >= 2, 'closing and reopening lines are listed');
  const debit = faf.generalLedger.reduce((s, r) => s + r.Debit, 0);
  const credit = faf.generalLedger.reduce((s, r) => s + r.Credit, 0);
  assert.equal(Math.round((debit - credit) * 100), 0);
  assert.equal(faf.glTotals.TotalDebit, Math.round(debit * 100) / 100);
  assert.equal(faf.glTotals.TransactionCountTotal, faf.generalLedger.length);
});

// Finding 6: retail sales and refunds reach the supply listing.
test('FAF review 6: a paid POS order and its refund appear in the supply listing with their VAT', () => {
  let db = seed();
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  db = write(db, 'res.currency', aed.id, { active: true, rate_ids: [{ date: '2026-01-01', rate: 4 }] });
  db = write(db, 'res.company', 1, { tax_return_template: 'ae_vat' });
  const cash = search(db, 'pos.payment.method').find((m) => m.type === 'cash' && (m.company_id ?? 1) === 1);
  const cfg = search(db, 'pos.config').find((c) => (c.company_id ?? 1) === 1);
  db = startSession(db, 0, cfg.id).db;
  const lines = [{ product_id: 5, qty: 2, price_unit: 50, tax: 5 }];
  const paid = payOrder(db, { lines, method: cash.id, config_id: cfg.id });
  const order = read(paid.db, 'pos.order', paid.id);
  const refund = payOrder(paid.db, { lines: order.lines, method: cash.id, config_id: cfg.id, refund_of: order.id });
  const faf = buildUaeAuditFile(refund.db, { from: '2000-01-01', to: '2100-01-01', company_id: 1 });
  // The seed company already has invoices; only the POS rows are under test.
  const posRows = faf.supplyListing.filter((r) => String(r.InvoiceNo).startsWith('POS/'));
  assert.equal(posRows.length, 2, 'one sale row and one refund row; tender entries are not listed');
  assert.deepEqual(posRows.map((r) => [r.SupplyValueAED, r.VATValueAED, r.TaxCode, r.FCYCode, r.SupplyFCY, r.VATFCY]), [[400, 20, 'SR', 'USD', 100, 5], [-400, -20, 'SR', 'USD', -100, -5]]);
  assert.equal(faf.supplyTotals.TransactionCountTotal, faf.supplyListing.length);
});
// Finding 15: the filing format stays CSV; XML is labelled as a data export.
test('FAF review 15: CSV is the filing download and XML is not offered as an FTA filing', () => {
  const ctx = uaeSetup();
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Sale', price_unit: 100, taxId: ctx.tax('sale', '5% DU') }]);
  const csv = fromCsv(uaeAuditFileToCsv(ctx.db, period(ctx)));
  assert.ok(csv.some((row) => row[0] === 'CompInfoStart'));
  assert.notEqual(translate('Application data export, not the FTA filing format', 'ar'), 'Application data export, not the FTA filing format');
});

// ---- Second review round ----

test('FAF review 2.1: a foreign invoice whose tax item lacks the document amount rebuilds it from the booked amount', () => {
  const ctx = uaeSetup();
  const id = postDoc(ctx, 'out_invoice', ctx.p.custUS, '2026-01-10', [{ name: 'Sale', price_unit: 100, taxId: ctx.tax('sale', '5% DU') }], { currency_id: ctx.usd.id });
  const move = read(ctx.db, 'account.move', id);
  const legacy = rawMove(ctx.db, id, { line_ids: move.line_ids.map((l) => (l.tax_id != null && !l.tax_grid_base ? { ...l, amount_currency: undefined, currency_id: undefined } : l)) });
  const fresh = buildUaeAuditFile(ctx.db, period(ctx)).supplyListing.find((r) => r.TransactionID === String(id));
  const rebuilt = buildUaeAuditFile(legacy, period(ctx)).supplyListing.find((r) => r.TransactionID === String(id));
  assert.equal(fresh.VATFCY, 5);
  assert.equal(rebuilt.VATFCY, 5, 'a missing document amount is not a booked zero');
});

test('FAF review 2.2: a retail entry posted through a foreign-currency journal still lists in the company currency', () => {
  let db = seed();
  db = write(db, 'res.company', 1, { tax_return_template: 'ae_vat' });
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  db = write(db, 'res.currency', aed.id, { active: true, rate_ids: [{ date: '2026-01-01', rate: 4 }] });
  const cash = search(db, 'pos.payment.method').find((m) => m.type === 'cash' && (m.company_id ?? 1) === 1);
  const cfg = search(db, 'pos.config').find((c) => (c.company_id ?? 1) === 1);
  db = startSession(db, 0, cfg.id).db;
  const paid = payOrder(db, { lines: [{ product_id: 5, qty: 1, price_unit: 100, tax: 5 }], method: cash.id, config_id: cfg.id });
  const entryId = read(paid.db, 'pos.order', paid.id).accounting_entries[0].move_id;
  const foreignJournal = rawMove(paid.db, entryId, { currency_id: aed.id });
  const row = buildUaeAuditFile(foreignJournal, { from: '2000-01-01', to: '2100-01-01', company_id: 1 }).supplyListing.find((r) => String(r.InvoiceNo).startsWith('POS/'));
  assert.equal(row.FCYCode, 'USD');
  assert.equal(row.SupplyFCY, 100);
});

test('FAF review 2.3: Accounting users read a trimmed copy of retail orders for the audit file and cannot write them', () => {
  const db = seed();
  const visible = redactForApps(db, ['accounting']);
  assert.ok(modelsForApps(['accounting']).has('pos.order'));
  assert.equal(writableModelsForApps(['accounting']).has('pos.order'), false);
  for (const order of visible.records['pos.order'] ?? []) {
    assert.deepEqual(Object.keys(order).filter((k) => !['id', 'name', 'company_id', 'partner_id', 'refund_of', 'state', 'date_order', 'accounting_entries', 'lines'].includes(k)), []);
  }
  assert.ok(writableModelsForApps(['pos']).has('pos.order'), 'Point of Sale users keep full access');
});

test('FAF review 2.4: a charge and a deduction under one tax with a mixed early-payment discount keep their own VAT', () => {
  const ctx = uaeSetup();
  const term = create(ctx.db, 'account.payment.term', { name: '2% 10 days', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'mixed' });
  ctx.db = term.db;
  const id = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
    { name: 'Charge', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') },
    { name: 'Deduction', price_unit: -400, taxId: ctx.tax('sale', '5% DU') },
  ], { invoice_payment_term_id: term.id });
  const rows = buildUaeAuditFile(ctx.db, period(ctx)).supplyListing.filter((r) => r.TransactionID === String(id));
  assert.deepEqual(rows.map((r) => r.VATValueAED), [49, -19.6], 'each line VAT is 5% of its base scaled by the 2% discount');
  // Editing the shared term after posting must not rewrite the posted rows.
  ctx.db = write(ctx.db, 'account.payment.term', term.id, { discount_percent: 10 });
  const again = buildUaeAuditFile(ctx.db, period(ctx)).supplyListing.filter((r) => r.TransactionID === String(id));
  assert.deepEqual(again.map((r) => r.VATValueAED), [49, -19.6]);
});

test('FAF review 2.5: ledger balances and totals keep the books currency precision', () => {
  const ctx = uaeSetup();
  const id = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Sale', price_unit: 100, taxId: ctx.tax('sale', '5% DU') }]);
  const move = read(ctx.db, 'account.move', id);
  // Books in a three-decimal currency: the dirham here takes a 0.001 rounding step.
  const precise = { ...ctx.db, records: { ...ctx.db.records, 'res.currency': ctx.db.records['res.currency'].map((c) => (c.id === ctx.aed.id ? { ...c, rounding: 0.001 } : c)) } };
  const threeDp = rawMove(precise, id, { line_ids: move.line_ids.map((l) => ({ ...l, debit: l.debit ? Number(l.debit) + 0.004 : 0, credit: l.credit ? Number(l.credit) + 0.004 / 2 : 0 })) });
  const gl = generalLedger(threeDp, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co, reviewMode: 'posted', currency: read(threeDp, 'res.currency', ctx.aed.id) });
  const lines = gl.rows.flatMap((r) => r.lines);
  assert.equal(gl.totals.debit, Math.round(lines.reduce((s, l) => s + l.debit, 0) * 1000) / 1000);
  assert.equal(gl.totals.credit, Math.round(lines.reduce((s, l) => s + l.credit, 0) * 1000) / 1000);
  const last = lines.at(-1);
  assert.equal(last.balance, Math.round(last.balance * 1000) / 1000, 'balances round at the books precision');
});

test('FAF review 2.6: ledger rows tell invoices from credit notes for sales and purchases', () => {
  const ctx = uaeSetup();
  const sale = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [{ name: 'Sale', price_unit: 100, taxId: ctx.tax('sale', '5% DU') }]);
  const saleCn = postDoc(ctx, 'out_refund', ctx.p.custAE, '2026-01-11', [{ name: 'Sale CN', price_unit: 10, taxId: ctx.tax('sale', '5% DU') }]);
  const bill = postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-12', [{ name: 'Bill', price_unit: 100, taxId: ctx.tax('purchase', '5%') }]);
  const billCn = postDoc(ctx, 'in_refund', ctx.p.vendAE, '2026-01-13', [{ name: 'Bill CN', price_unit: 10, taxId: ctx.tax('purchase', '5%') }]);
  const gl = buildUaeAuditFile(ctx.db, period(ctx)).generalLedger;
  const typeOf = (id) => gl.find((r) => r.TransactionID === String(id)).SourceType;
  assert.deepEqual([sale, saleCn, bill, billCn].map(typeOf), ['AR', 'AR Credit Note', 'AP', 'AP Credit Note']);
});

test('FAF review 3.1: Accounting-only users get retail orders for the audit file but not their chatter', () => {
  const db = seed();
  const order = (db.records['pos.order'] ?? [])[0] ?? { id: 1 };
  const withNote = { ...db, records: { ...db.records, 'pos.order': db.records['pos.order']?.length ? db.records['pos.order'] : [{ ...order, name: 'Order 1', state: 'done' }] }, messages: [...(db.messages ?? []), { id: 999001, model: 'pos.order', res_id: order.id, body: 'Private retail note', internal: true }, { id: 999002, model: 'account.move', res_id: 1, body: 'Invoice note' }] };
  const accounting = redactForApps(withNote, ['accounting']);
  assert.ok(accounting.records['pos.order'].length, 'audit inputs stay');
  assert.equal(accounting.messages.some((m) => m.model === 'pos.order'), false);
  assert.ok(accounting.messages.some((m) => m.id === 999002), 'other chatter stays');
  const retail = redactForApps(withNote, ['accounting', 'pos']);
  assert.ok(retail.messages.some((m) => m.id === 999001), 'Point of Sale users keep the chatter');
});

test('FAF review 3.2: a relabeled exempt purchase tax still exports as EX', () => {
  const ctx = uaeSetup();
  const exempt = ctx.tax('purchase', '0% EXT');
  ctx.db = write(ctx.db, 'account.tax', exempt, { invoice_label: 'No VAT' });
  const id = postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-12', [{ name: 'Rent', price_unit: 500, taxId: exempt }]);
  const rows = buildUaeAuditFile(ctx.db, period(ctx)).purchaseListing.filter((r) => r.TransactionID === String(id));
  assert.deepEqual(rows.map((r) => r.TaxCode), ['EX']);
  assert.equal(uaeTaxCode(ctx.db, ctx.tax('purchase', '0%')), 'ZR', 'the zero-rated purchase tax keeps ZR');
});

test('FAF review 3.3: tax agency and agent fields are administrator-only in the form', () => {
  for (const f of ['tax_agency_name', 'tan', 'tax_agent_name', 'taan']) assert.equal(models['res.company'].fields[f].adminOnly, true, f);
  assert.notEqual(models['res.company'].fields.name_ar.adminOnly, true);
});

test('FAF review 3.4: offsetting lines whose booked VAT rounds to zero keep their own discounted VAT', () => {
  const ctx = uaeSetup({ tax_calculation_rounding_method: 'round_globally' });
  const term = create(ctx.db, 'account.payment.term', { name: '2% 10 days', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'mixed' });
  ctx.db = term.db;
  const id = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
    { name: 'Charge', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') },
    { name: 'Deduction', price_unit: -999.92, taxId: ctx.tax('sale', '5% DU') },
  ], { invoice_payment_term_id: term.id });
  const rows = buildUaeAuditFile(ctx.db, period(ctx)).supplyListing.filter((r) => r.TransactionID === String(id));
  assert.deepEqual(rows.map((r) => r.VATValueAED), [49, -49]);
});

test('FAF review 3.5: postings made before lines recorded the tax computation still export the discounted VAT', () => {
  const ctx = uaeSetup();
  const term = create(ctx.db, 'account.payment.term', { name: '2% 10 days', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'mixed' });
  ctx.db = term.db;
  const id = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
    { name: 'Charge', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') },
    { name: 'Deduction', price_unit: -400, taxId: ctx.tax('sale', '5% DU') },
  ], { invoice_payment_term_id: term.id });
  const move = read(ctx.db, 'account.move', id);
  assert.ok(move.line_ids.some((l) => l.discount_tax_computation === 'mixed'), 'posting records the computation');
  const legacy = rawMove(ctx.db, id, { line_ids: move.line_ids.map(({ discount_tax_computation: _mode, ...l }) => l) });
  const rows = buildUaeAuditFile(legacy, period(ctx)).supplyListing.filter((r) => r.TransactionID === String(id));
  assert.deepEqual(rows.map((r) => r.VATValueAED), [49, -19.6]);
});

test('FAF review 3.6: a legacy posted bill keeps its tax code when the live tax category changes', () => {
  const ctx = uaeSetup();
  const zero = ctx.tax('purchase', '0%');
  const id = postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-12', [{ name: 'Goods', price_unit: 500, taxId: zero }]);
  const move = read(ctx.db, 'account.move', id);
  const stripCategory = ({ tax_uae_category: _line, ...l }) => (Array.isArray(l.tax_breakdown) ? { ...l, tax_breakdown: l.tax_breakdown.map(({ tax_uae_category: _c, ...c }) => c) } : l);
  let legacy = rawMove(ctx.db, id, { invoice_line_ids: move.invoice_line_ids.map(stripCategory), line_ids: move.line_ids.map(stripCategory) });
  const code = (db) => buildUaeAuditFile(db, period(ctx)).purchaseListing.filter((r) => r.TransactionID === String(id)).map((r) => r.TaxCode);
  const before = code(legacy);
  legacy = { ...legacy, records: { ...legacy.records, 'account.tax': legacy.records['account.tax'].map((t) => (t.id === zero ? { ...t, uae_tax_category: 'E' } : t)) } };
  assert.deepEqual(code(legacy), before);
  assert.deepEqual(before, ['ZR']);
});
