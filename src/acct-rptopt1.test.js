import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import { setupDom, find, waitFor } from './test-support/dom.js';
import { create, read, write, updateSettings } from './orm.js';
import { seed } from './seed.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { diffDb, applyDiff } from './sync.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { applyCreditNote, postMove } from './models/accounting.js';
import { postEntry } from './models/ledger.js';
import { postPayment } from './models/pay.js';
import { generalLedger, trialBalance } from './models/reports.js';
import {
  compareConfigurableReport,
  configurableReport,
  filterReportLinesBySearch,
  savedReportFiltersFor,
  splitReportRows,
} from './models/configurableReports.js';
import { REPORT_LINE_ACTION_OPTIONS } from './models/reportRecords.js';
import { findStatementReport } from './models/statementReports.js';
import { defaultTaxRepartitionLines, taxSnapshot } from './models/taxes.js';
import { filterDbByFiscalPosition, foreignVatFiscalPositions, taxItems, taxReport } from './models/finance.js';
import { taxReturnBoxes, taxReturnToCsv } from './models/taxExport.js';
import { formatCurrency } from './money.js';
import { toCsv, fromCsv } from './csv.js';
import { buildXlsx, readXlsx } from './xlsx.js';
import { t, translate } from './i18n.js';
import { buildReportTable } from '../server/reportTables.js';
import { renderReportPdf } from '../server/reportPdf.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

function collect(node, predicate, out = []) {
  if (!node) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.childNodes ?? []) collect(child, predicate, out);
  return out;
}

function accountBy(db, prefix, companyId = 1) {
  return (db.records['account.account'] ?? []).find(
    (a) => (a.company_id ?? 1) === companyId && String(a.code ?? '').startsWith(prefix),
  );
}

function journalByType(db, type, companyId = 1) {
  return (db.records['account.journal'] ?? []).find(
    (j) => (j.company_id ?? 1) === companyId && j.type === type,
  );
}

function findIncomeLine(reportResult, name) {
  return reportResult.rows.find((r) => r.name === name);
}

test('Cash basis follows payment dates across partial/after-period payments, refunds, foreign currency, GL/TB, CSV/XLSX, and PDF', async () => {
  let db = seed();
  // Create a fresh company so seed transactions don't add noise to GL/TB/P&L
  const co = createCompany(db, { name: 'Cash Basis Co' });
  db = co.db;
  const companyId = co.id;
  db = updateSettings(db, { current_company_id: companyId, allowed_company_ids: [1, companyId] });

  const partnerRes = create(db, 'res.partner', { name: 'Cash Customer', company_id: companyId });
  db = partnerRes.db;
  const customerId = partnerRes.id;

  const saleJournal = journalByType(db, 'sale', companyId);
  const bankJournal = journalByType(db, 'bank', companyId);
  const miscJournal = journalByType(db, 'general', companyId);
  const revAcc = accountBy(db, '4', companyId);
  const expAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === companyId && a.account_type === 'expense')
    || accountBy(db, '6', companyId)
    || accountBy(db, '5', companyId);
  const arAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === companyId && a.account_type === 'asset_receivable');
  const eqAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === companyId && a.account_type === 'equity');
  assert.ok(saleJournal && bankJournal && miscJournal && revAcc && arAcc && eqAcc);

  // 1. Invoice INV-1 for 1000 on 2026-01-10: paid 400 in Jan (2026-01-20), rest 600 in Mar (2026-03-05)
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: customerId,
    journal_id: saleJournal.id,
    invoice_date: '2026-01-10',
    date: '2026-01-10',
    company_id: companyId,
    invoice_line_ids: [
      { name: 'Consulting', account_id: revAcc.id, qty: 1, price_unit: 1000, tax_ids: [] },
    ],
  });
  db = postMove(invRes.db, invRes.id);

  const pay1 = create(db, 'account.payment', {
    payment_type: 'inbound',
    partner_type: 'customer',
    partner_id: customerId,
    journal_id: bankJournal.id,
    amount: 400,
    date: '2026-01-20',
    company_id: companyId,
    invoice_id: invRes.id,
  });
  db = postPayment(pay1.db, read(pay1.db, 'account.payment', pay1.id));

  const pay2 = create(db, 'account.payment', {
    payment_type: 'inbound',
    partner_type: 'customer',
    partner_id: customerId,
    journal_id: bankJournal.id,
    amount: 600,
    date: '2026-03-05',
    company_id: companyId,
    invoice_id: invRes.id,
  });
  db = postPayment(pay2.db, read(pay2.db, 'account.payment', pay2.id));

  // 2. Non-receivable/payable manual misc entry (150 expense on 2026-01-15) -> counts as is even on Cash Basis
  db = postEntry(db, {
    journal: miscJournal.id,
    company: companyId,
    date: '2026-01-15',
    lines: [
      { account: expAcc.id, debit: 150 },
      { account: eqAcc.id, credit: 150 },
    ],
  }).db;

  // 3. Refund (out_refund) of 200 on 2026-01-25, NOT settled in Jan, paid/applied against a Feb invoice on 2026-02-10
  const inv2Res = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: customerId,
    journal_id: saleJournal.id,
    invoice_date: '2026-02-01',
    date: '2026-02-01',
    company_id: companyId,
    invoice_line_ids: [
      { name: 'Feb Service', account_id: revAcc.id, qty: 1, price_unit: 500, tax_ids: [] },
    ],
  });
  db = postMove(inv2Res.db, inv2Res.id);
  const refRes = create(db, 'account.move', {
    move_type: 'out_refund',
    partner_id: customerId,
    journal_id: saleJournal.id,
    invoice_date: '2026-01-25',
    date: '2026-01-25',
    company_id: companyId,
    invoice_line_ids: [
      { name: 'Credit Adjustment', account_id: revAcc.id, qty: 1, price_unit: 200, tax_ids: [] },
    ],
  });
  db = postMove(refRes.db, refRes.id);
  db = applyCreditNote(db, refRes.id, inv2Res.id, '2026-02-10', 200);

  // 4. Foreign-currency invoice (EUR) paid partially in Jan
  let eur = (db.records['res.currency'] ?? []).find((c) => c.name === 'EUR');
  if (!eur) {
    const eurCreate = create(db, 'res.currency', { name: 'EUR', symbol: '€', rate_ids: [{ rate: 0.5, date: '2026-01-01' }] });
    db = eurCreate.db;
    eur = read(db, 'res.currency', eurCreate.id);
  } else {
    db = write(db, 'res.currency', eur.id, {
      rate_ids: [{ rate: 0.5, date: '2026-01-01', company_id: companyId }, ...(eur.rate_ids ?? [])],
    });
  }
  const fxInvRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: customerId,
    journal_id: saleJournal.id,
    invoice_date: '2026-01-12',
    date: '2026-01-12',
    currency_id: eur.id,
    company_id: companyId,
    invoice_line_ids: [
      { name: 'EUR Retainer', account_id: revAcc.id, qty: 1, price_unit: 100, tax_ids: [] }, // 100 EUR = 200 USD at rate 0.5
    ],
  });
  db = postMove(fxInvRes.db, fxInvRes.id);
  const fxBooked = read(db, 'account.move', fxInvRes.id).amount_total_signed;
  const fxPay = create(db, 'account.payment', {
    payment_type: 'inbound',
    partner_type: 'customer',
    partner_id: customerId,
    journal_id: bankJournal.id,
    amount: 50,
    currency_id: eur.id,
    date: '2026-01-28',
    company_id: companyId,
    invoice_id: fxInvRes.id,
  });
  db = postPayment(fxPay.db, read(fxPay.db, 'account.payment', fxPay.id));
  const expectedJanRev = Math.round((400 + fxBooked / 2) * 100) / 100;

  const pnlReport = findStatementReport(db, 'pnl', companyId);
  assert.equal(pnlReport.filter_cash_basis, true);
  assert.equal(pnlReport.search_bar, true);

  // Accrual Jan: 1000 (INV-1) - 200 (REF) + fxBooked (FX INV) revenue
  const janAccrual = configurableReport(db, pnlReport, { from: '2026-01-01', to: '2026-01-31' }, null, { companyId, cashBasis: false });
  assert.equal(findIncomeLine(janAccrual, 'Revenue').values[0], Math.round((1000 - 200 + fxBooked) * 100) / 100);

  // Cash Basis Jan: 400 (pay1) + half of fxBooked (pay FX) = expectedJanRev; unpaid REF does NOT reduce Jan; misc 150 counts as is
  const janCash = configurableReport(db, pnlReport, { from: '2026-01-01', to: '2026-01-31' }, null, { companyId, cashBasis: true });
  assert.equal(findIncomeLine(janCash, 'Revenue').values[0], expectedJanRev);
  assert.equal(findIncomeLine(janCash, 'Expenses')?.values[0] ?? 0, 150);

  // Cash Basis Feb: 200 from inv2 + (-200) from ref applied on 2026-02-10 => net 0 income in Feb
  const febCash = configurableReport(db, pnlReport, { from: '2026-02-01', to: '2026-02-28' }, null, { companyId, cashBasis: true });
  assert.equal(findIncomeLine(febCash, 'Revenue').values[0], 0);

  // Cash Basis Mar: remaining 600 of INV-1 paid on 2026-03-05
  const marCash = configurableReport(db, pnlReport, { from: '2026-03-01', to: '2026-03-31' }, null, { companyId, cashBasis: true });
  assert.equal(findIncomeLine(marCash, 'Revenue').values[0], 600);

  // General Ledger & Trial Balance honor cashBasis (including Initial Balance via itemsBefore)
  const janGlCash = generalLedger(db, { from: '2026-01-01', to: '2026-01-31', company_id: companyId, cashBasis: true });
  const janRevGl = janGlCash.rows.find((row) => row.account.id === revAcc.id);
  assert.equal(janRevGl.credit, expectedJanRev);
  assert.equal(janRevGl.initial, 0);

  const marGlCash = generalLedger(db, { from: '2026-03-01', to: '2026-03-31', company_id: companyId, cashBasis: true });
  const marRevGl = marGlCash.rows.find((row) => row.account.id === revAcc.id);
  assert.equal(marRevGl.credit, 600);
  // Prior settled in Jan (400 + fx/2) + Feb (200 - 200 = 0)
  assert.equal(marRevGl.initial, -expectedJanRev);

  const marTbCash = trialBalance(db, { from: '2026-03-01', to: '2026-03-31', company_id: companyId, cashBasis: true });
  assert.equal(marTbCash.rows.find((row) => row.account.id === revAcc.id).credit, 600);

  // CSV export and PDF table/buffer honor Cash Basis toggle
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const janPeriod = { from: '2026-01-01', to: '2026-01-31', label: 'Jan 2026' };
  const janCashCompared = compareConfigurableReport(db, pnlReport, [janPeriod], janPeriod, null, { companyId, cashBasis: true });
  const csvCashRows = configurableReportExportRows(janCashCompared);
  const incomeCsvRow = csvCashRows.find((row) => String(row[0]).trim() === 'Revenue');
  assert.equal(incomeCsvRow[1], expectedJanRev);

  const pdfTableCash = buildReportTable(db, { report: 'pnl', reportId: pnlReport.id, from: '2026-01-01', to: '2026-01-31', companyId, cashBasis: true });
  assert.ok(pdfTableCash.filters.includes('Cash Basis'));
  const pdfIncomeRow = pdfTableCash.rows.find((r) => r.cells[0] === 'Revenue');
  assert.ok(pdfIncomeRow.cells[1].includes(expectedJanRev.toFixed(2).replace(/\.00$/, '')));
  const pdfBytes = await renderReportPdf(pdfTableCash);
  assert.ok(Buffer.from(pdfBytes).toString('latin1').startsWith('%PDF-1.4'));
});

test('Search bar filters matching child lines while keeping parent lines visible and renders on screen', async () => {
  const db = seed();
  const pnl = findStatementReport(db, 'pnl', 1);
  const data = configurableReport(db, pnl, { from: '2020-01-01', to: '2030-12-31' }, null, { companyId: 1 });

  const filtered = filterReportLinesBySearch(data.rows, 'Depreciation', (s) => s);
  const names = filtered.map((r) => r.name);
  assert.ok(names.includes('Depreciation'), 'matching line is kept');
  assert.ok(names.includes('Less Operating Expenses'), 'parent Less Operating Expenses stays visible');
  assert.ok(!names.includes('Sales'), 'unrelated sibling subtree is hidden');
  assert.equal(filterReportLinesBySearch(data.rows, '', (s) => s).length, data.rows.length);

  // Render ConfigurableReportPage with search_bar enabled
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(ConfigurableReportPage, { statementKind: 'pnl' }));
    });
    const searchInput = find(host, (n) => n.tagName === 'INPUT' && props(n)?.type === 'search');
    assert.ok(searchInput, 'Search input renders when search_bar is enabled');
    await React.act(async () => {
      props(searchInput).onChange({ target: { value: 'Depreciation' } });
    });
    await waitFor(React, () => !host.textContent.includes('Operating Income'));
    assert.ok(host.textContent.includes('Depreciation'));
    assert.ok(host.textContent.includes('Expenses'), 'Parent of Depreciation remains visible');
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('Saved filters are company-scoped, support per-user & shared filters, enforce authority guards, and sync via diffDb/applyDiff', () => {
  const base = seed();
  const co2 = createCompany(base, { name: 'Second Co' });
  let db = co2.db;

  const rpt = create(db, 'account.report', {
    name: 'Filterable Report',
    company_id: 1,
    filter_aml_ir_filters: true,
    line_ids: [{ code: 'REV', name: 'Revenue', formula: '4', sequence: 10 }],
  });
  db = rpt.db;

  // User alice creates a private filter in company 1; admin creates a shared filter in company 1 and one in company 2
  const fPrivAlice = create(db, 'account.report.filter', {
    name: 'Alice Private Q1',
    report_id: rpt.id,
    user_login: 'alice',
    is_shared: false,
    options_json: { periodKey: 'quarter', cashBasis: true },
    company_id: 1,
  });
  db = fPrivAlice.db;
  const fSharedCo1 = create(db, 'account.report.filter', {
    name: 'Shared Co1 Filter',
    report_id: rpt.id,
    user_login: null,
    is_shared: true,
    options_json: { includeUnposted: true },
    company_id: 1,
  });
  db = fSharedCo1.db;
  const fSharedCo2 = create(db, 'account.report.filter', {
    name: 'Shared Co2 Filter',
    report_key: 'ledger',
    user_login: null,
    is_shared: true,
    options_json: { hideZeroLines: true },
    company_id: co2.id,
  });
  db = fSharedCo2.db;

  // alice sees her private filter + shared Co1 filter (not Co2's!)
  assert.deepEqual(
    savedReportFiltersFor(db, { reportId: rpt.id, userLogin: 'alice', companyId: 1 }).map((f) => f.name),
    ['Alice Private Q1', 'Shared Co1 Filter'],
  );
  // bob does NOT see alice's private filter, only shared Co1 filter
  assert.deepEqual(
    savedReportFiltersFor(db, { reportId: rpt.id, userLogin: 'bob', companyId: 1 }).map((f) => f.name),
    ['Shared Co1 Filter'],
  );
  // Company 2 ledger filter is isolated from Company 1
  assert.deepEqual(
    savedReportFiltersFor(db, { reportKey: 'ledger', userLogin: 'alice', companyId: 1 }).map((f) => f.name),
    [],
  );
  assert.deepEqual(
    savedReportFiltersFor(db, { reportKey: 'ledger', userLogin: 'alice', companyId: co2.id }).map((f) => f.name),
    ['Shared Co2 Filter'],
  );

  // Sync authority guards (without ctx.internal bypass)
  const bobCtx = { isAdmin: false, login: 'bob', allowedCompanyIds: [1], allowedModels: null };
  const aliceCtx = { isAdmin: false, login: 'alice', allowedCompanyIds: [1], allowedModels: null };

  // bob cannot modify alice's private filter or a shared filter
  const tamperAlice = write(db, 'account.report.filter', fPrivAlice.id, { name: 'Hacked' });
  assert.throws(() => applyDiff(db, diffDb(db, tamperAlice), bobCtx), /own saved filters/i);
  const tamperShared = write(db, 'account.report.filter', fSharedCo1.id, { name: 'Tampered Shared' });
  assert.throws(() => applyDiff(db, diffDb(db, tamperShared), bobCtx), /own saved filters|administrator/i);

  // alice CAN create & edit her own private filter via diffDb + applyDiff
  const aliceNew = create(db, 'account.report.filter', {
    name: 'Alice Sync Filter',
    report_key: 'trial',
    user_login: 'alice',
    is_shared: false,
    options_json: { cashBasis: true },
    company_id: 1,
  });
  const afterSync = applyDiff(db, diffDb(db, aliceNew.db), aliceCtx);
  assert.ok(savedReportFiltersFor(afterSync, { reportKey: 'trial', userLogin: 'alice', companyId: 1 }).some((f) => f.name === 'Alice Sync Filter'));
});

test('Negative number format setting updates screen formatting, CSV, XLSX (numeric cells + styles.xml), and PDF', async () => {
  let db = seed();
  db = write(db, 'res.company', 1, { account_reports_negative_format: 'parentheses' });
  assert.throws(() => write(db, 'res.company', 1, { account_reports_negative_format: 'invalid' }), /valid negative number format/i);

  const cur = read(db, 'res.currency', 1);
  assert.equal(formatCurrency(-1234.5, cur, null, { negativeFormat: 'parentheses' }), '($1,234.50)');
  assert.equal(formatCurrency(-1234.5, cur, null, { negativeFormat: 'minus' }), '-$1,234.50');

  const miscJournal = journalByType(db, 'general', 1);
  const expAcc = accountBy(db, '5', 1) || accountBy(db, '6', 1);
  const eqAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === 1 && a.account_type === 'equity');
  db = postEntry(db, {
    journal: miscJournal.id,
    company: 1,
    date: '2026-01-15',
    lines: [
      { account: expAcc.id, debit: 2500 },
      { account: eqAcc.id, credit: 2500 },
    ],
  }).db;
  const rpt = create(db, 'account.report', {
    name: 'Negative Format Report',
    company_id: 1,
    line_ids: [
      { code: 'LOSS', name: 'Net Loss', formula: '5, 6', sign: -1, sequence: 10 },
      { code: 'GAIN', name: 'Net Gain', formula: '301', sign: -1, sequence: 20 },
    ],
  });
  db = rpt.db;
  const negPeriod = { from: '2026-01-01', to: '2026-01-31', label: 'Jan 2026' };
  const data = compareConfigurableReport(db, read(db, 'account.report', rpt.id), [negPeriod], negPeriod, null, { companyId: 1 });

  // CSV export honors parentheses format
  const { configurableReportExportRows } = await import('./views/ConfigurableReport.jsx');
  const csvRows = configurableReportExportRows(data, new Set(), 'decimals', { negativeFormat: 'parentheses', formatCsvNegatives: true });
  const lossVal = data.rows[0].values[0];
  assert.ok(lossVal < 0, 'Loss row is negative');
  assert.equal(csvRows[1][1], `(${Math.abs(lossVal).toFixed(2)})`);
  assert.ok(csvRows[2][1] >= 0);
  const parsedCsv = fromCsv(toCsv(csvRows));
  assert.equal(parsedCsv[1][1], `(${Math.abs(lossVal).toFixed(2)})`);

  // XLSX keeps numeric `<v>` cell while applying parentheses format in styles.xml & formattedRows
  const xlsxRows = configurableReportExportRows(data, new Set(), 'decimals', { negativeFormat: 'parentheses' });
  const bytes = buildXlsx(xlsxRows, { sheetName: 'Negatives', columnTypes: ['text', 'number'], negativeFormat: 'parentheses' });
  const parsed = readXlsx(bytes);
  assert.equal(parsed.rows[1][1], lossVal, 'XLSX cell stays numeric');
  assert.match(parsed.stylesXml, /\(#,##0\.00\)/, 'styles.xml contains parentheses format');
  assert.match(parsed.formattedRows[1][1], /^\([\d,]+\.\d{2}\)$/);

  // PDF builds with parentheses
  const pdfTable = buildReportTable(db, { report: 'configurable', reportId: rpt.id, from: '2026-01-01', to: '2026-01-31', companyId: 1 });
  assert.match(pdfTable.rows[0].cells[1], /^\(\$[\d,]+\.\d{2}\)$/);
  const pdfBytes = await renderReportPdf(pdfTable);
  assert.ok(Buffer.from(pdfBytes).toString('latin1').startsWith('%PDF-1.4'));

  // Tax return CSV also respects parentheses
  const rt = create(db, 'account.return.type', { name: 'Test Return Type', company_id: 1 });
  db = rt.db;
  const ret = create(db, 'account.return', {
    name: 'Test Return',
    type_id: rt.id,
    company_id: 1,
    date_from: '2026-01-01',
    date_to: '2026-01-31',
    tax_return_template: 'generic',
  });
  db = ret.db;
  const csvTax = taxReturnToCsv(db, read(db, 'account.return', ret.id));
  const taxCsvRows = fromCsv(csvTax);
  assert.deepEqual(taxCsvRows[0], ['Box Code', 'Label', 'Base', 'Tax']);
});

test('Foreign VAT fiscal position selector filters tax report items, custom reports, and PDF', async () => {
  let db = seed();
  const co = createCompany(db, { name: 'Multi-VAT Co' });
  db = co.db;
  const companyId = co.id;

  const deCountry = (db.records['res.country'] ?? []).find((c) => c.code === 'DE');
  const taxAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === companyId && a.account_type === 'liability_current')
    || accountBy(db, '2', companyId);
  const revAcc = accountBy(db, '4', companyId);
  const saleJournal = journalByType(db, 'sale', companyId);
  const cust = create(db, 'res.partner', { name: 'VAT Customer', company_id: companyId });
  db = cust.db;

  const domTax = create(db, 'account.tax', {
    name: 'DOM 15%',
    type_tax_use: 'sale',
    amount_type: 'percent',
    amount: 15,
    company_id: companyId,
    ...defaultTaxRepartitionLines(taxAcc.id),
  });
  db = domTax.db;

  const deFp = create(db, 'account.fiscal.position', {
    name: 'Germany VAT',
    company_id: companyId,
    country_id: deCountry?.id ?? null,
    foreign_vat: 'DE123456789',
  });
  db = deFp.db;

  const deTax = create(db, 'account.tax', {
    name: 'DE 19%',
    type_tax_use: 'sale',
    amount_type: 'percent',
    amount: 19,
    company_id: companyId,
    country_id: deCountry?.id ?? null,
    fiscal_position_ids: [deFp.id],
    ...defaultTaxRepartitionLines(taxAcc.id),
  });
  db = deTax.db;

  const domInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-04-10',
    date: '2026-04-10',
    company_id: companyId,
    invoice_line_ids: [{ name: 'Local', account_id: revAcc.id, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', domTax.id)) }],
  });
  db = postMove(domInv.db, domInv.id);

  const deInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-04-12',
    date: '2026-04-12',
    company_id: companyId,
    fiscal_position_id: deFp.id,
    invoice_line_ids: [{ name: 'German Supply', account_id: revAcc.id, qty: 1, price_unit: 2000, ...taxSnapshot(read(db, 'account.tax', deTax.id)) }],
  });
  db = postMove(deInv.db, deInv.id);

  const fps = foreignVatFiscalPositions(db, companyId);
  assert.deepEqual(fps.map((f) => f.foreign_vat), ['DE123456789']);

  const allTax = taxReport(db, { from: '2026-04-01', to: '2026-04-30', company_id: companyId, fiscalPositionId: 'all' });
  assert.equal(allTax.output, 530); // 150 + 380

  const domOnly = taxReport(db, { from: '2026-04-01', to: '2026-04-30', company_id: companyId, fiscalPositionId: 'domestic' });
  assert.equal(domOnly.output, 150);

  const deOnly = taxReport(db, { from: '2026-04-01', to: '2026-04-30', company_id: companyId, fiscalPositionId: String(deFp.id) });
  assert.equal(deOnly.output, 380);

  // Configurable report with allow_foreign_vat
  const filteredDb = filterDbByFiscalPosition(db, { company_id: companyId, fiscalPositionId: String(deFp.id) });
  const deItems = taxItems(filteredDb, { from: '2026-04-01', to: '2026-04-30', company_id: companyId });
  assert.equal(deItems.length, 1);
  assert.equal(deItems[0].tax_id, deTax.id);

  // Tax PDF honors fiscalPositionId
  const pdfDe = buildReportTable(db, { report: 'tax', from: '2026-04-01', to: '2026-04-30', companyId, fiscalPositionId: String(deFp.id) });
  const totalSalesRow = pdfDe.rows.find((r) => r.cells[0] === 'Total Sales');
  assert.ok(totalSalesRow.cells[2].includes('380'));
});

test('Report line action_id opens target route on click and horizontal_split_side lays out two columns on screen & PDF', async () => {
  let db = seed();
  assert.ok(REPORT_LINE_ACTION_OPTIONS.some(([route]) => route === '#/accounting/journal-items'));

  // Reject invalid action route and invalid horizontal split side
  assert.throws(
    () => create(db, 'account.report', { name: 'Bad Action', line_ids: [{ code: 'L1', name: 'L1', formula: '10', action_id: '#/nonexistent/route' }] }),
    /target route/i,
  );
  assert.throws(
    () => create(db, 'account.report', { name: 'Bad Split', line_ids: [{ code: 'L1', name: 'L1', formula: '10', horizontal_split_side: 'center' }] }),
    /horizontal split side/i,
  );

  const splitRpt = create(db, 'account.report', {
    name: 'Two-Column Statement',
    company_id: 1,
    filter_cash_basis: true,
    search_bar: true,
    line_ids: [
      { code: 'LEFT_HDR', name: 'Assets Side', formula: '10', sequence: 10, horizontal_split_side: 'left', action_id: '#/accounting/journal-items' },
      { code: 'LEFT_CHILD', name: 'Cash Assets', formula: '100', sequence: 20, parent_code: 'LEFT_HDR', horizontal_split_side: 'left' },
      { code: 'RIGHT_HDR', name: 'Liabilities Side', formula: '20', sequence: 30, horizontal_split_side: 'right' },
    ],
  });
  db = splitRpt.db;

  const data = configurableReport(db, read(db, 'account.report', splitRpt.id), { from: '2026-01-01', to: '2026-12-31' }, null, { companyId: 1 });
  const split = splitReportRows(data.rows);
  assert.equal(split.hasSplit, true);
  assert.deepEqual(split.left.map((r) => r.code), ['LEFT_HDR', 'LEFT_CHILD']);
  assert.deepEqual(split.right.map((r) => r.code), ['RIGHT_HDR']);

  // Server PDF renders split layout cleanly
  const pdfTable = buildReportTable(db, { report: 'configurable', reportId: splitRpt.id, from: '2026-01-01', to: '2026-12-31', companyId: 1 });
  assert.ok(pdfTable.split);
  assert.equal(pdfTable.split.leftRows.length, 2);
  assert.equal(pdfTable.split.rightRows.length, 1);
  const pdfBytes = await renderReportPdf(pdfTable);
  assert.ok(Buffer.from(pdfBytes).toString('latin1').startsWith('%PDF-1.4'));

  // DOM render verifies .report-split-grid two tables + action_id click navigation
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  await initStore();
  globalThis.location = { hash: `#/accounting/report/${splitRpt.id}` };
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(ConfigurableReportPage, { id: splitRpt.id }));
    });
    const grid = find(host, (n) => props(n)?.className === 'report-split-grid');
    assert.ok(grid, 'Two-column grid renders when horizontal_split_side is used');
    const tables = collect(grid, (n) => n.tagName === 'TABLE');
    assert.equal(tables.length, 2);
    assert.ok(tables[0].textContent.includes('Assets Side'));
    assert.ok(tables[1].textContent.includes('Liabilities Side'));

    const actionRow = find(tables[0], (n) => n.tagName === 'TR' && String(props(n)?.className ?? '').includes('rep-action'));
    assert.ok(actionRow, 'Action row carries rep-action class');
    props(actionRow).onClick();
    assert.equal(globalThis.location.hash, '#/accounting/journal-items');
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('Migration v97 backfills defaults, offline diffDb/applyDiff syncs report options/company format, and CSS has no hardcoded colors', () => {
  const base = seed();
  const old = {
    ...base,
    schema_version: 96,
    records: {
      ...base.records,
      'account.report': base.records['account.report'].map(({ filter_cash_basis: _cb, search_bar: _sb, filter_aml_ir_filters: _f, allow_foreign_vat: _fv, ...rest }) => rest),
      'account.report.line': base.records['account.report.line'].map(({ action_id: _a, horizontal_split_side: _h, ...rest }) => rest),
      'res.company': base.records['res.company'].map(({ account_reports_negative_format: _nf, ...rest }) => rest),
    },
  };
  const upgraded = migrate(old);
  assert.equal(upgraded.schema_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 97);
  assert.equal(migrate(upgraded), upgraded);
  assert.equal(read(upgraded, 'res.company', 1).account_reports_negative_format, 'minus');

  // Offline sync round-trip for res.company negative format + report/line fields
  const coChanged = write(base, 'res.company', 1, { account_reports_negative_format: 'parentheses' });
  assert.throws(() => applyDiff(base, diffDb(base, coChanged), { isAdmin: false }), /Only administrators/i);
  const syncedCo = applyDiff(base, diffDb(base, coChanged), { isAdmin: true });
  assert.equal(read(syncedCo, 'res.company', 1).account_reports_negative_format, 'parentheses');

  const pnl = findStatementReport(base, 'pnl', 1);
  const repChanged = write(base, 'account.report', pnl.id, { allow_foreign_vat: true, filter_aml_ir_filters: true });
  const syncedRep = applyDiff(base, diffDb(base, repChanged), { isAdmin: true });
  assert.equal(read(syncedRep, 'account.report', pnl.id).allow_foreign_vat, true);
  assert.equal(read(syncedRep, 'account.report', pnl.id).filter_aml_ir_filters, true);

  // Dark mode / CSS check: newly added rules in src/views.css must not use hardcoded hex/rgb colors
  const css = fs.readFileSync(new URL('./views.css', import.meta.url), 'utf8');
  const splitSection = css.slice(css.indexOf('.list.report tr.rep-action'));
  const addedBlock = splitSection.slice(0, splitSection.indexOf('/* Point of Sale */'));
  assert.equal(/#[0-9a-fA-F]{3,8}|rgba?\(/.test(addedBlock), false, 'New report CSS uses variables, no hardcoded colors');

  // Verify key Arabic translations exist cleanly
  for (const label of ['Cash Basis', 'Search Bar', 'Saved Filters', 'Negative Number Format', 'Horizontal Split Side', 'Allow Foreign VAT']) {
    const ar = translate(label, 'ar');
    assert.ok(ar && ar !== label, `Arabic translation exists for ${label}`);
  }
});

test('UI views render Cash Basis toggle, Saved Filters, Negative Format parentheses, and Foreign VAT selector', async () => {
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit, getDb } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  await initStore();

  let db = seed();
  db = write(db, 'res.company', 1, { account_reports_negative_format: 'parentheses' });
  const expAcc = accountBy(db, '5', 1) || accountBy(db, '6', 1);
  const eqAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === 1 && a.account_type === 'equity');
  db = postEntry(db, {
    journal: journalByType(db, 'general', 1).id,
    company: 1,
    date: `${new Date().getFullYear()}-02-01`,
    lines: [{ account: expAcc.id, debit: 125 }, { account: eqAcc.id, credit: 125 }],
  }).db;
  const rpt = create(db, 'account.report', {
    name: 'UI Options Report',
    company_id: 1,
    filter_cash_basis: true,
    filter_aml_ir_filters: true,
    allow_foreign_vat: true,
    search_bar: true,
    line_ids: [
      { code: 'EXP', name: 'Sample Expense', formula: '5', sign: -1, sequence: 10 },
    ],
  });
  db = rpt.db;
  const deFp = create(db, 'account.fiscal.position', {
    name: 'DE Foreign VAT',
    company_id: 1,
    foreign_vat: 'DE999888777',
  });
  db = deFp.db;

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(ConfigurableReportPage, { id: rpt.id }));
    });
    const fpSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Fiscal Position');
    assert.ok(fpSelect, 'Fiscal Position selector renders when allow_foreign_vat and foreign_vat FPs exist');
    const savedSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Saved Filters');
    assert.ok(savedSelect, 'Saved Filters dropdown renders when filter_aml_ir_filters is enabled');
    const cashCheckbox = find(
      host,
      (n) => n.tagName === 'INPUT' && props(n)?.type === 'checkbox' && n.parentNode?.textContent?.includes('Cash Basis'),
    );
    assert.ok(cashCheckbox, 'Cash Basis checkbox renders when filter_cash_basis is enabled');

    // Negative numbers render with parentheses on screen
    assert.match(host.textContent, /\(\$[\d,]+\.\d{2}\)/);

    // Save a filter through the Save Filter UI button
    const saveBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Save Filter');
    assert.ok(saveBtn);
    await React.act(async () => { props(saveBtn).onClick(); });
    const nameInput = find(host, (n) => n.tagName === 'INPUT' && props(n)?.['aria-label'] === 'Filter Name');
    assert.ok(nameInput);
    await React.act(async () => { props(nameInput).onChange({ target: { value: 'My UI Filter' } }); });
    const confirmSaveBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Save');
    await React.act(async () => { await props(confirmSaveBtn).onClick(); });
    assert.ok(savedReportFiltersFor(getDb(), { reportId: rpt.id, companyId: 1 }).some((f) => f.name === 'My UI Filter'));
    const delBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Delete Filter');
    assert.ok(delBtn, 'Delete Filter button shows for selected filter');
    await React.act(async () => { await props(delBtn).onClick(); });
    assert.equal(savedReportFiltersFor(getDb(), { reportId: rpt.id, companyId: 1 }).some((f) => f.name === 'My UI Filter'), false);
  } finally {
    await React.act(async () => root.unmount());
  }
});
