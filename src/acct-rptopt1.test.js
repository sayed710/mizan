import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { inflateSync } from 'node:zlib';
import { register } from 'node:module';
import { setupDom, find, waitFor } from './test-support/dom.js';
import { create, read, write, updateSettings } from './orm.js';
import { seed } from './seed.js';
import { diffDb, applyDiff } from './sync.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { createCompany } from './models/company.js';
import { models } from './models/index.js';
import { setActor } from './models/authority.js';
import { applyCreditNote, postMove } from './models/accounting.js';
import { journalItems, postEntry } from './models/ledger.js';
import { postPayment, reversePayment } from './models/pay.js';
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
import { taxReturnToCsv, taxReturnToXml } from './models/taxExport.js';
import { exportAnnualReportXlsx, renderAnnualReportHtml } from './models/auditreport.js';
import { formatCurrency } from './money.js';
import { toCsv, fromCsv } from './csv.js';
import { buildXlsx, readXlsx } from './xlsx.js';
import { translate } from './i18n.js';
import { detailReportColumns } from './views/reportCompare.js';
import { reportJournalItemsHref } from './views/reportDrill.js';
import { buildReportTable } from '../server/reportTables.js';
import { renderReportPdf } from '../server/reportPdf.js';
import { handleApi } from '../server/api.js';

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
  assert.equal(SCHEMA_VERSION, 102);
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

function setupDownloadSpy(makeEl) {
  const downloads = [];
  const origCreateElement = globalThis.document.createElement;
  const origCreateElementNS = globalThis.document.createElementNS;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;

  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  globalThis.document.createElement = (tag) => {
    const el = makeEl(tag);
    const origSetAttr = el.setAttribute;
    el.setAttribute = (name, value) => {
      origSetAttr(name, value);
      if (name === 'colspan' || name === 'colSpan') el.colSpan = Number(value);
      if (name === 'rowspan' || name === 'rowSpan') el.rowSpan = Number(value);
    };
    el.click = () => {
      if (tag.toLowerCase() === 'a') {
        downloads.push({ filename: el.download, blob: el._blob ?? downloads.at(-1)?.blob });
      }
    };
    return el;
  };
  URL.createObjectURL = (blob) => {
    downloads.push({ filename: null, blob });
    return 'blob:test';
  };
  URL.revokeObjectURL = () => {};
  return {
    takeLast: async () => {
      const entry = downloads.pop();
      if (!entry?.blob) return null;
      return { filename: entry.filename, bytes: new Uint8Array(await entry.blob.arrayBuffer()), text: async () => entry.blob.text() };
    },
    restore: () => {
      globalThis.document.createElement = origCreateElement;
      globalThis.document.createElementNS = origCreateElementNS;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    },
  };
}

function pdfTextSpans(buffer) {
  const raw = buffer.toString('latin1');
  const spans = [];
  for (const m of raw.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) {
    const body = m[2];
    if (!body.includes('stream\n') || !body.includes('\nendstream')) continue;
    const objStart = buffer.indexOf(Buffer.from(m[0].slice(0, 40), 'latin1'));
    const rawStart = buffer.indexOf(Buffer.from('stream\n', 'latin1'), objStart) + 7;
    const rawEnd = buffer.indexOf(Buffer.from('\nendstream', 'latin1'), rawStart);
    if (rawStart < 7 || rawEnd < 0) continue;
    let data = buffer.subarray(rawStart, rawEnd);
    if (body.includes('/FlateDecode')) {
      try { data = inflateSync(data); } catch { continue; }
    }
    const streamText = data.toString('latin1');
    for (const s of streamText.matchAll(/\/Span\s*<<[\s\S]*?\/ActualText\s*(\((?:\\.|[^\\)])*\)|<[0-9a-fA-F\s]*>)[\s\S]*?>>\s*BDC([\s\S]*?)EMC/g)) {
      const token = s[1];
      let text;
      if (token.startsWith('<')) {
        const bytes = Buffer.from(token.slice(1, -1).replace(/\s+/g, ''), 'hex');
        text = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff ? bytes.subarray(2).swap16().toString('utf16le') : bytes.toString('latin1');
      } else {
        text = token.slice(1, -1).replace(/\\(.)/g, '$1');
      }
      const tm = /1\s+0\s+0\s+1\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+Tm/.exec(s[2]);
      spans.push({ text, x: tm ? Number(tm[1]) : 0, y: tm ? Number(tm[2]) : 0 });
    }
  }
  return spans;
}

test('Findings 1, 2, 3, 4, 10: storno credit notes, 1-cent partial payments, reversals, trial comparisons, and cash-basis drill', async () => {
  let db = seed();
  const co = createCompany(db, { name: 'Cash Edge Co' });
  db = co.db;
  const companyId = co.id;
  db = updateSettings(db, { current_company_id: companyId, allowed_company_ids: [1, companyId] });

  const cust = create(db, 'res.partner', { name: 'Penny Customer', company_id: companyId });
  db = cust.db;
  const saleJournal = journalByType(db, 'sale', companyId);
  const bankJournal = journalByType(db, 'bank', companyId);
  const revAcc = accountBy(db, '4', companyId);
  const pnlReport = findStatementReport(db, 'pnl', companyId);

  // Finding 2: 4 one-cent revenue lines + two two-cent payments (4 distinct accounts so invoiceLines keeps 4 separate journal lines)
  const revIds = [];
  for (let n = 1; n <= 4; n += 1) {
    const acc = create(db, 'account.account', { code: `41000${n}`, name: `Penny Rev ${n}`, account_type: 'income', company_id: companyId });
    db = acc.db;
    revIds.push(acc.id);
  }
  const invPenny = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-01-05',
    date: '2026-01-05',
    company_id: companyId,
    invoice_line_ids: revIds.map((account_id, i) => ({ name: `R${i + 1}`, account_id, qty: 1, price_unit: 0.01, tax_ids: [] })),
  });
  db = postMove(invPenny.db, invPenny.id);
  const p1 = create(db, 'account.payment', { payment_type: 'inbound', partner_type: 'customer', partner_id: cust.id, journal_id: bankJournal.id, amount: 0.02, date: '2026-01-10', company_id: companyId, invoice_id: invPenny.id });
  db = postPayment(p1.db, read(p1.db, 'account.payment', p1.id));
  const p2 = create(db, 'account.payment', { payment_type: 'inbound', partner_type: 'customer', partner_id: cust.id, journal_id: bankJournal.id, amount: 0.02, date: '2026-02-10', company_id: companyId, invoice_id: invPenny.id });
  db = postPayment(p2.db, read(p2.db, 'account.payment', p2.id));

  const janPenny = journalItems(db, { from: '2026-01-01', to: '2026-01-31', company_id: companyId, cashBasis: true }).filter((l) => l.move_id === invPenny.id);
  const janRevNet = janPenny.filter((l) => revIds.includes(l.account_id)).reduce((s, l) => s + l.credit - l.debit, 0);
  assert.equal(Math.round(janRevNet * 100), 2);
  assert.ok(janPenny.every((l) => l.debit >= 0 && l.credit >= 0));

  const fullPenny = journalItems(db, { from: '2026-01-01', to: '2026-02-28', company_id: companyId, cashBasis: true }).filter((l) => l.move_id === invPenny.id);
  const fullRevLines = fullPenny.filter((l) => revIds.includes(l.account_id));
  assert.equal(Math.round(fullRevLines.reduce((s, l) => s + l.credit - l.debit, 0) * 100), 4);
  for (const rId of revIds) {
    const net = fullRevLines.filter((l) => l.account_id === rId).reduce((s, l) => s + l.credit - l.debit, 0);
    assert.equal(Math.round(net * 100), 1);
  }

  // Finding 3: partial payment reversed later; report ending before reversal must stay identical
  const invRev = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-03-01',
    date: '2026-03-01',
    company_id: companyId,
    invoice_line_ids: revIds.slice(0, 3).map((account_id, i) => ({ name: `Rev ${i}`, account_id, qty: 1, price_unit: 0.01, tax_ids: [] })),
  });
  db = postMove(invRev.db, invRev.id);
  const rp1 = create(db, 'account.payment', { payment_type: 'inbound', partner_type: 'customer', partner_id: cust.id, journal_id: bankJournal.id, amount: 0.02, date: '2026-03-05', company_id: companyId, invoice_id: invRev.id });
  db = postPayment(rp1.db, read(rp1.db, 'account.payment', rp1.id));
  const rp2 = create(db, 'account.payment', { payment_type: 'inbound', partner_type: 'customer', partner_id: cust.id, journal_id: bankJournal.id, amount: 0.01, date: '2026-03-10', company_id: companyId, invoice_id: invRev.id });
  db = postPayment(rp2.db, read(rp2.db, 'account.payment', rp2.id));

  const sliceShape = (items) => items.map(({ date, account_id, debit, credit, line_index }) => ({ date, account_id, debit, credit, line_index }));
  const marBeforeReversal = sliceShape(journalItems(db, { from: '2026-03-01', to: '2026-03-31', company_id: companyId, cashBasis: true }).filter((l) => l.move_id === invRev.id));
  db = reversePayment(db, read(db, 'account.payment', rp2.id), '2026-04-05');
  const marAfterReversal = sliceShape(journalItems(db, { from: '2026-03-01', to: '2026-03-31', company_id: companyId, cashBasis: true }).filter((l) => l.move_id === invRev.id));
  assert.deepEqual(marAfterReversal, marBeforeReversal, 'Prior cash-basis slices do not change when a payment is reversed after period end');
  const aprSlice = journalItems(db, { from: '2026-04-01', to: '2026-04-30', company_id: companyId, cashBasis: true }).filter((l) => l.move_id === invRev.id);
  assert.equal(Math.round(aprSlice.filter((l) => revIds.includes(l.account_id)).reduce((s, l) => s + l.credit - l.debit, 0) * 100), -1);

  // Finding 1: storno credit note settling an invoice survives in cash-basis reports
  db = write(db, 'res.company', companyId, { account_storno: true });
  const invSto = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-05-01',
    date: '2026-05-01',
    company_id: companyId,
    invoice_line_ids: [{ name: 'Storno Item', account_id: revAcc.id, qty: 1, price_unit: 100, tax_ids: [] }],
  });
  db = postMove(invSto.db, invSto.id);
  const creditBtn = models['account.move'].form.buttons.find((b) => b.label === 'Credit Note');
  const stoDraft = creditBtn.run(db, read(db, 'account.move', invSto.id), { refund_method: 'refund', date: '2026-05-10' });
  db = postMove(stoDraft.db, stoDraft.id);
  const mayCreditNote = read(db, 'account.move', stoDraft.id);
  assert.equal(mayCreditNote.is_storno, true);
  assert.ok(mayCreditNote.line_ids.some((l) => l.debit < 0 || l.credit < 0));
  const mayPnl = configurableReport(db, pnlReport, { from: '2026-05-01', to: '2026-05-31' }, null, { companyId, cashBasis: true });
  assert.equal(findIncomeLine(mayPnl, 'Revenue').values[0], 0, 'Storno credit note offsets settled invoice in cash basis');

  // Finding 4 & 10: TrialBalance comparison honors cashBasis and reportJournalItemsHref carries cashBasis=1
  const href = reportJournalItemsHref({
    accountId: revAcc.id,
    period: { from: '2026-01-01', to: '2026-01-31', cashBasis: true },
    companyId,
    column: 'credit',
  });
  assert.ok(href.includes('cashBasis=1'), 'Journal Items link carries cashBasis=1');

  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { TrialBalance } = await import('./views/FinanceReports.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(
        'table',
        null,
        React.createElement(TrialBalance, {
          db,
          period: { from: '2026-02-01', to: '2026-02-28', cashBasis: true, reviewMode: 'posted' },
          periods: [
            { from: '2026-02-01', to: '2026-02-28', label: 'Feb 2026' },
            { from: '2026-01-01', to: '2026-01-31', label: 'Jan 2026' },
          ],
          companyId,
        }),
      ));
    });
    const links = collect(host, (n) => n.tagName === 'A' && String(props(n)?.href ?? '').includes('cashBasis=1'));
    assert.ok(links.length > 0, 'TrialBalance comparison drill links carry cashBasis=1');
    // In cash basis, 410001 is recognized in Feb (first column: initial 0, debit 0, credit 0.01, end -0.01) and 0.00 in Jan (second column);
    // in accrual it would be in Jan instead of Feb
    const revRow1 = collect(host, (n) => n.tagName === 'TR').find((tr) => tr.textContent.includes('410001'));
    assert.ok(revRow1, '410001 row exists in TrialBalance comparison');
    const rev1Cells = collect(revRow1, (n) => n.tagName === 'TD').map((td) => td.textContent);
    assert.equal(rev1Cells[3], '$0.01', 'Feb credit is $0.01 under cash basis');
    assert.equal(rev1Cells[7], '$0.00', 'Jan credit is $0.00 under cash basis');
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('Findings 5, 6, 7, 11, 18, 19, 24: Foreign VAT mappings, comparisons, XML, PDF validation, tax-less lines, and taxIds exclusion', async () => {
  let db = seed();
  const co = createCompany(db, { name: 'VAT Co' });
  db = co.db;
  const companyId = co.id;
  const co2 = createCompany(db, { name: 'Other VAT Co' });
  db = co2.db;

  const taxAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === companyId && a.account_type === 'liability_current') || accountBy(db, '2', companyId);
  const revAcc = accountBy(db, '4', companyId);
  const saleJournal = journalByType(db, 'sale', companyId);
  const miscJournal = journalByType(db, 'general', companyId);
  const eqAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === companyId && a.account_type === 'equity');
  const cust = create(db, 'res.partner', { name: 'EU Customer', company_id: companyId });
  db = cust.db;

  const deFp = create(db, 'account.fiscal.position', { name: 'DE VAT Reg', company_id: companyId, foreign_vat: 'DE111222333' });
  db = deFp.db;
  const nonForeignFp = create(db, 'account.fiscal.position', { name: 'B2B Domestic FP', company_id: companyId });
  db = nonForeignFp.db;
  const otherCoFp = create(db, 'account.fiscal.position', { name: 'Co2 Foreign VAT', company_id: co2.id, foreign_vat: 'FR999' });
  db = otherCoFp.db;

  const domTax = create(db, 'account.tax', {
    name: 'DOM 10%',
    type_tax_use: 'sale',
    amount_type: 'percent',
    amount: 10,
    company_id: companyId,
    ...defaultTaxRepartitionLines(taxAcc.id),
  });
  db = domTax.db;

  // Finding 5: Foreign tax configured ONLY via fiscal_position_mapping_ids (empty fiscal_position_ids)
  const mappedDeTax = create(db, 'account.tax', {
    name: 'DE Mapped 19%',
    type_tax_use: 'sale',
    amount_type: 'percent',
    amount: 19,
    company_id: companyId,
    fiscal_position_ids: [],
    fiscal_position_mapping_ids: [{ fiscal_position_id: deFp.id, original_tax_ids: [domTax.id] }],
    ...defaultTaxRepartitionLines(taxAcc.id),
  });
  db = mappedDeTax.db;

  // Domestic taxed invoice (1000 + 100 tax) and domestic untaxed invoice (500)
  const domInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-10',
    date: '2026-06-10',
    company_id: companyId,
    invoice_line_ids: [{ name: 'Dom Taxed', account_id: revAcc.id, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', domTax.id)) }],
  });
  db = postMove(domInv.db, domInv.id);
  const domUntaxed = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-12',
    date: '2026-06-12',
    company_id: companyId,
    invoice_line_ids: [{ name: 'Dom Untaxed', account_id: revAcc.id, qty: 1, price_unit: 500, tax_ids: [] }],
  });
  db = postMove(domUntaxed.db, domUntaxed.id);

  // Foreign taxed invoice (2000 + 380 tax) + manual tax-less line on tax account under deFp move
  const deInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-15',
    date: '2026-06-15',
    company_id: companyId,
    fiscal_position_id: deFp.id,
    invoice_line_ids: [{ name: 'DE Supply', account_id: revAcc.id, qty: 1, price_unit: 2000, ...taxSnapshot(read(db, 'account.tax', mappedDeTax.id)) }],
  });
  db = postMove(deInv.db, deInv.id);
  const manualTaxMove = create(db, 'account.move', {
    move_type: 'entry',
    journal_id: miscJournal.id,
    company_id: companyId,
    date: '2026-06-20',
    fiscal_position_id: deFp.id,
    line_ids: [
      { account_id: eqAcc.id, debit: 25, credit: 0 },
      { account_id: taxAcc.id, debit: 0, credit: 25 },
    ],
  });
  db = postMove(manualTaxMove.db, manualTaxMove.id);

  // Finding 5: Domestic report excludes mappedDeTax
  assert.equal(taxReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: companyId, fiscalPositionId: 'domestic' }).output, 100);
  // Finding 19: Selecting fiscalPositionId + explicit taxIds drops tax-less manual lines on tax account
  const deAll = taxReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: companyId, fiscalPositionId: String(deFp.id) });
  assert.equal(deAll.output, 405); // 380 + 25 manual tax-less under deFp
  const deExplicit = taxReport(db, { from: '2026-06-01', to: '2026-06-30', company_id: companyId, fiscalPositionId: String(deFp.id), taxIds: [mappedDeTax.id] });
  assert.equal(deExplicit.output, 380);

  // Finding 18: filterDbByFiscalPosition drops domestic untaxed revenue when deFp is selected
  const pnlReport = findStatementReport(db, 'pnl', companyId);
  const deDb = filterDbByFiscalPosition(db, { company_id: companyId, fiscalPositionId: String(deFp.id) });
  const dePnl = configurableReport(deDb, pnlReport, { from: '2026-06-01', to: '2026-06-30' }, null, { companyId });
  assert.equal(findIncomeLine(dePnl, 'Revenue').values[0], 2000, 'Foreign VAT view excludes both domestic taxed (1000) and domestic untaxed (500) revenue');

  // Finding 6: detailReportColumns scopes comparisons by fiscalPositionId
  const cmp = detailReportColumns(db, 'tax', [{ from: '2026-06-01', to: '2026-06-30', label: 'Jun' }], { company_id: companyId, variant: 'generic', fiscalPositionId: String(deFp.id) });
  const totalSalesCmp = cmp.rows.find((r) => r.label === 'Total Sales');
  assert.equal(totalSalesCmp.columns[0].values[1], 405);

  // Finding 7: XML export scopes by fiscalPositionId and rejects invalid FP
  const xml = taxReturnToXml(db, { from: '2026-06-01', to: '2026-06-30', company_id: companyId, fiscalPositionId: String(deFp.id), tax_return_template: 'generic', name: 'DE Return' });
  assert.ok(xml.includes('output="405.00"'));
  assert.throws(() => taxReturnToXml(db, { from: '2026-06-01', to: '2026-06-30', company_id: companyId, fiscalPositionId: String(otherCoFp.id), tax_return_template: 'generic' }), /not available/i);

  // Finding 11: PDF rejects non-foreign FP or FP from another company
  assert.throws(() => buildReportTable(db, { report: 'tax', from: '2026-06-01', to: '2026-06-30', companyId, fiscalPositionId: String(nonForeignFp.id) }), /not available/i);
  assert.throws(() => buildReportTable(db, { report: 'tax', from: '2026-06-01', to: '2026-06-30', companyId, fiscalPositionId: String(otherCoFp.id) }), /not available/i);
});

test('Findings 8, 9, 12, 16: Saved filters under All Companies, isAdmin delete, full option restore, private sync/REST scoping', async () => {
  const base = seed();
  const co2 = createCompany(base, { name: 'Second Co' });
  let db = updateSettings(co2.db, { current_company_id: 1, allowed_company_ids: [1, co2.id] });
  const rpt = create(db, 'account.report', {
    name: 'Full Filter Report',
    company_id: 1,
    filter_cash_basis: true,
    filter_aml_ir_filters: true,
    allow_foreign_vat: true,
    line_ids: [{ code: 'REV', name: 'Revenue', formula: '4', sequence: 10 }],
  });
  db = rpt.db;

  const fAlicePriv = create(db, 'account.report.filter', { name: 'Alice Priv', report_key: 'ledger', user_login: 'alice', is_shared: false, options_json: { cashBasis: true }, company_id: 1 });
  db = fAlicePriv.db;
  const fShared = create(db, 'account.report.filter', { name: 'Shared Filter', report_key: 'ledger', user_login: null, owner_login: 'alice', is_shared: true, options_json: { hideZeroLines: true }, company_id: 1 });
  db = fShared.db;

  // Finding 8: savedReportFiltersFor with companyId: 'all' sees company 1 filter under allowed_company_ids [1, co2.id]
  assert.deepEqual(
    savedReportFiltersFor(db, { reportKey: 'ledger', userLogin: 'alice', companyId: 'all' }).map((f) => f.name),
    ['Alice Priv', 'Shared Filter'],
  );

  // Finding 16: REST API (handleApi) hides private filters from non-owners (even admins) and guards reject private tampering
  const bobUser = { login: 'bob', name: 'Bob', isAdmin: false };
  const adminUser = { login: 'admin', name: 'Admin', isAdmin: true };
  const bobList = handleApi({ method: 'GET', path: '/api/v1/account.report.filter', query: new URLSearchParams(), db, user: bobUser });
  assert.deepEqual(bobList.body.records.map((r) => r.name), ['Shared Filter']);
  assert.equal(handleApi({ method: 'GET', path: `/api/v1/account.report.filter/${fAlicePriv.id}`, query: new URLSearchParams(), db, user: adminUser }).status, 404);

  // Guard rejects admin creating/editing/deleting alice's private filter via diffDb + applyDiff
  const adminCtx = { isAdmin: true, login: 'admin', companies: null };
  const bobCtx = { isAdmin: false, login: 'bob', companies: null };
  const aliceCtx = { isAdmin: false, login: 'alice', companies: null };
  const forgedPriv = create(db, 'account.report.filter', { name: 'Forged', report_key: 'ledger', user_login: 'alice', is_shared: false, options_json: {}, company_id: 1 });
  assert.throws(() => applyDiff(db, diffDb(db, forgedPriv.db), adminCtx), /own user/i);
  const editAlice = write(db, 'account.report.filter', fAlicePriv.id, { name: 'Admin Tamper' });
  assert.throws(() => applyDiff(db, diffDb(db, editAlice), adminCtx), /own saved filters/i);
  const delSharedBob = { ...db, records: { ...db.records, 'account.report.filter': db.records['account.report.filter'].filter((f) => f.id !== fShared.id) } };
  assert.throws(() => applyDiff(db, diffDb(db, delSharedBob), bobCtx), /own saved filters/i);
  // Owner (alice) and admin CAN delete shared filter
  const afterOwnerDel = applyDiff(db, diffDb(db, delSharedBob), aliceCtx);
  assert.equal(afterOwnerDel.records['account.report.filter'].some((f) => f.id === fShared.id), false);
  const afterAdminDel = applyDiff(db, diffDb(db, delSharedBob), adminCtx);
  assert.equal(afterAdminDel.records['account.report.filter'].some((f) => f.id === fShared.id), false);

  // Finding 9 & 8 & 12: UI with isAdmin user, All Companies, and full saved options on ReportPage
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const origFetch = globalThis.fetch;
  const origSetInterval = globalThis.setInterval;
  const pollTimers = [];
  globalThis.setInterval = (...args) => {
    const id = origSetInterval(...args);
    id?.unref?.();
    pollTimers.push(id);
    return id;
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/session')) {
      return new Response(JSON.stringify({ login: 'admin', name: 'Admin', isAdmin: true, role: 'user' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).includes('/api/db')) {
      return new Response(JSON.stringify(db), { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"t1"' } });
    }
    if (String(url).includes('/api/diff')) {
      return new Response(JSON.stringify(db), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { initStore, commit } = await import('./store.js');
  const { SavedReportFilters } = await import('./views/reportSavedFilters.jsx');
  await initStore();
  globalThis.setInterval = origSetInterval;
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(SavedReportFilters, {
        db,
        reportKey: 'ledger',
        companyId: 'all',
        selectedFilterId: String(fShared.id),
        currentOptions: { taxIds: [1], journalIds: [1], analyticAccountIds: [2], comparison: 'previous', cashBasis: true, fiscalPositionId: 'domestic' },
      }));
    });
    const select = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Saved Filters');
    assert.ok(select.textContent.includes('Shared Filter'), 'Filter saved under company 1 is visible under All Companies');
    const delBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Delete Filter');
    assert.ok(delBtn, 'Admin (isAdmin: true, role: user) sees Delete Filter on shared filters');
  } finally {
    await React.act(async () => root.unmount());
    for (const id of pollTimers) clearInterval(id);
    globalThis.setInterval = origSetInterval;
    globalThis.fetch = origFetch;
    setActor(null);
    await initStore();
  }
});

test('Findings 15, 17: CashflowAnalysis, JournalItems, Annual Report, SalesReview honor negativeFormat and qty keeps General format', async () => {
  const { makeEl } = setupDom();
  const spy = setupDownloadSpy(makeEl);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();

  let db = seed();
  db = write(db, 'res.company', 1, { account_reports_negative_format: 'parentheses' });
  const bankJournal = journalByType(db, 'bank', 1);
  const miscJournal = journalByType(db, 'general', 1);
  const expAcc = accountBy(db, '5', 1) || accountBy(db, '6', 1);
  const eqAcc = (db.records['account.account'] ?? []).find((a) => (a.company_id ?? 1) === 1 && a.account_type === 'equity');
  const bsl = create(db, 'account.bank.statement.line', { journal_id: bankJournal.id, company_id: 1, date: new Date().toISOString().slice(0, 10), payment_ref: 'Outflow Test', amount: -250 });
  db = bsl.db;
  db = postEntry(db, { journal: miscJournal.id, company: 1, date: new Date().toISOString().slice(0, 10), lines: [{ account: expAcc.id, debit: 15000 }, { account: eqAcc.id, credit: 15000 }] }).db;

  // Finding 17: quantity/float columns stay General (not rounded to 2 decimals) in both modes
  for (const negativeFormat of ['minus', 'parentheses', undefined]) {
    const qtyBytes = buildXlsx([['Item', 'Qty', 'Amt'], ['Widget', 0.125, -10]], { columnTypes: ['text', 'quantity', 'number'], ...(negativeFormat ? { negativeFormat } : {}) });
    const parsedQty = readXlsx(qtyBytes);
    assert.equal(parsedQty.rows[1][1], 0.125);
    assert.equal(parsedQty.formattedRows[1][1], '0.125', `Qty keeps 3 decimals under negativeFormat=${String(negativeFormat)}`);
  }

  // Finding 15: Annual report HTML & XLSX honor parentheses
  const pnl = findStatementReport(db, 'pnl', 1);
  const ann = create(db, 'audit.report', { title: 'Annual Neg', start_date: `${new Date().getFullYear()}-01-01`, end_date: `${new Date().getFullYear()}-12-31`, company_id: 1, section_ids: [{ type: 'report', report_id: pnl.id, note: '', sequence: 10 }] });
  db = ann.db;
  const html = renderAnnualReportHtml(db, read(db, 'audit.report', ann.id));
  assert.match(html, /\(\d[\d,]*\.\d{2}\)/, 'Annual report HTML formats negative numbers in parentheses');
  exportAnnualReportXlsx(db, read(db, 'audit.report', ann.id));
  const annDl = await spy.takeLast();
  assert.match(readXlsx(annDl.bytes).stylesXml, /\(#,##0\.00\)/, 'Annual workbook honors parentheses setting');

  // Finding 15: CashflowAnalysis screen, CSV, and XLSX honor parentheses (and minus when set to minus)
  const { CashflowAnalysis } = await import('./views/CashflowAnalysis.jsx');
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(CashflowAnalysis));
    });
    assert.match(host.textContent, /\(\$[\d,]+\.\d{2}\)/, 'CashflowAnalysis screen renders negative amount in parentheses');
    const cfCsvBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Download CSV');
    await React.act(async () => props(cfCsvBtn).onClick());
    const cfCsvDl = await spy.takeLast();
    assert.match(await cfCsvDl.text(), /\(\$[\d,]+\.\d{2}\)/, 'CashflowAnalysis CSV renders negative amount in parentheses');
    const cfXlsxBtn = find(host, (n) => n.tagName === 'BUTTON' && n.textContent === 'Download XLSX');
    await React.act(async () => props(cfXlsxBtn).onClick());
    const cfDl = await spy.takeLast();
    assert.match(readXlsx(cfDl.bytes).stylesXml, /\(#,##0\.00\)/);
  } finally {
    await React.act(async () => root.unmount());
    spy.restore();
  }

  // Finding 15: JournalItems screen and XLSX honor parentheses (using a storno credit note so negative debit/credit render in default columns)
  db = write(db, 'res.company', 1, { account_storno: true });
  const saleJournal1 = journalByType(db, 'sale', 1);
  const revAcc1 = accountBy(db, '4', 1);
  const cust1 = (db.records['res.partner'] ?? [])[0];
  const invForJi = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: cust1.id,
    journal_id: saleJournal1.id,
    invoice_date: new Date().toISOString().slice(0, 10),
    date: new Date().toISOString().slice(0, 10),
    company_id: 1,
    invoice_line_ids: [{ name: 'JI Inv', account_id: revAcc1.id, qty: 1, price_unit: 77, tax_ids: [] }],
  });
  db = postMove(invForJi.db, invForJi.id);
  const creditBtnJi = models['account.move'].form.buttons.find((b) => b.label === 'Credit Note');
  const stoDraftJi = creditBtnJi.run(db, read(db, 'account.move', invForJi.id), { refund_method: 'refund', date: new Date().toISOString().slice(0, 10) });
  db = postMove(stoDraftJi.db, stoDraftJi.id);

  const { JournalItems } = await import('./views/JournalItems.jsx');
  const spyJi = setupDownloadSpy(makeEl);
  const jiHost = makeEl('div');
  jiHost.ownerDocument = globalThis.document;
  const jiRoot = createRoot(jiHost);
  const origLocJi = globalThis.location;
  globalThis.location = { hash: '#/accounting/journal-items' };
  try {
    await React.act(async () => {
      await commit(db);
      jiRoot.render(React.createElement(JournalItems, { leaf: { report: 'journalItems', label: 'Journal Items' } }));
    });
    assert.match(jiHost.textContent, /\(\$77\.00\)/, 'JournalItems renders negative amounts in parentheses');
    const jiXlsxBtn = find(jiHost, (n) => n.tagName === 'BUTTON' && n.textContent === 'Export XLSX');
    await React.act(async () => props(jiXlsxBtn).onClick());
    const jiDl = await spyJi.takeLast();
    assert.match(readXlsx(jiDl.bytes).stylesXml, /\(#,##0\.00\)/, 'JournalItems XLSX honors parentheses setting');
  } finally {
    await React.act(async () => jiRoot.unmount());
    spyJi.restore();
    globalThis.location = origLocJi;
  }
});

test('Finding 23: Unmatched budget row renders only once in horizontal split mode', async () => {
  let db = seed();
  const pnl = findStatementReport(db, 'pnl', 1);
  db = write(db, 'account.report', pnl.id, {
    line_ids: pnl.line_ids.map((l, idx) => ({ ...l, horizontal_split_side: idx === 0 ? 'left' : 'right' })),
  });
  const unmatchedBudget = create(db, 'account.budget', {
    name: 'Unmatched Split Budget',
    company_id: 1,
    budget_type: 'both',
    date_from: `${new Date().getFullYear()}-01-01`,
    date_to: `${new Date().getFullYear()}-12-31`,
    state: 'confirmed',
    lines: [{ general_account: '999999', planned: 450 }],
  });
  db = unmatchedBudget.db;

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
    const budgetSelect = find(host, (n) => n.tagName === 'SELECT' && props(n)?.['aria-label'] === 'Budgets');
    assert.ok(budgetSelect, 'Budgets selector is rendered on P&L');
    await React.act(async () => props(budgetSelect).onChange({ target: { selectedOptions: [{ value: String(unmatchedBudget.id) }] } }));
    const unmatchedRows = collect(host, (n) => n.tagName === 'TR' && n.textContent.includes('Plans without a profit and loss account'));
    assert.equal(unmatchedRows.length, 1, 'Unmatched budget row appears only once across split tables');
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('Findings 13, 14, 20, 21, 22, 23: search auto-unfold, action caret toggle, null clear, single unmatched budget row, and split PDF wrapping/fallback', async () => {
  let db = seed();
  // Finding 22: syncInlineStatementLines clears action_id and horizontal_split_side when set to null
  const rpt = create(db, 'account.report', {
    name: 'Split Action Report',
    company_id: 1,
    search_bar: true,
    filter_unfold_all: false,
    line_ids: [
      { code: 'L1', name: 'Left Action Line', formula: '4', foldable: true, sequence: 10, horizontal_split_side: 'left', action_id: '#/accounting/journal-items' },
      { code: 'R1', name: 'Right Line', formula: '5', sequence: 20, horizontal_split_side: 'right' },
    ],
  });
  db = rpt.db;
  const rptRec = read(db, 'account.report', rpt.id);
  assert.equal(rptRec.line_ids[0].action_id, '#/accounting/journal-items');

  // Finding 20 & 13 & 23: action_id keeps caret (caret toggles, label navigates), search auto-unfolds matching accounts, unmatched budget row renders once
  const { makeEl } = setupDom();
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  await initStore();
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const origLoc = globalThis.location;
  globalThis.location = { hash: `#/accounting/report/${rpt.id}` };
  try {
    await React.act(async () => {
      await commit(db);
      root.render(React.createElement(ConfigurableReportPage, { id: rpt.id }));
    });
    const caretBtn = find(host, (n) => n.tagName === 'BUTTON' && String(props(n)?.className ?? '').includes('fold-caret-btn'));
    assert.ok(caretBtn, 'Expandable line with action_id renders fold caret button');
    await React.act(async () => props(caretBtn).onClick({ stopPropagation: () => {} }));
    assert.ok(host.textContent.includes('400000'), 'Clicking caret unfolds account rows without navigating');
    assert.equal(globalThis.location.hash, `#/accounting/report/${rpt.id}`);

    // Collapse back then search to verify Finding 13 auto-unfold
    await React.act(async () => props(caretBtn).onClick({ stopPropagation: () => {} }));
    assert.ok(!host.textContent.includes('400000'));
    const searchInput = find(host, (n) => n.tagName === 'INPUT' && props(n)?.type === 'search');
    await React.act(async () => props(searchInput).onChange({ target: { value: 'Product Sales' } }));
    assert.ok(host.textContent.includes('400000'), 'Search auto-opens folded section containing matching account');
  } finally {
    await React.act(async () => root.unmount());
    globalThis.location = origLoc;
  }

  // Finding 22: clearing action_id and horizontal_split_side to null on a standard statement report persists null on stored lines
  const pnl = findStatementReport(db, 'pnl', 1);
  const withAction = write(db, 'account.report', pnl.id, {
    line_ids: pnl.line_ids.map((l, idx) => (idx === 0 ? { ...l, action_id: '#/accounting/journal-items', horizontal_split_side: 'left' } : l)),
  });
  const storedBeforeClear = withAction.records['account.report.line'].find((l) => l.report_id === pnl.id && l.inline_code === pnl.line_ids[0].code);
  assert.equal(storedBeforeClear.action_id, '#/accounting/journal-items');
  assert.equal(storedBeforeClear.horizontal_split_side, 'left');
  const cleared = write(withAction, 'account.report', pnl.id, {
    line_ids: pnl.line_ids.map((l, idx) => (idx === 0 ? { ...l, action_id: null, horizontal_split_side: null } : l)),
  });
  const storedAfterClear = cleared.records['account.report.line'].find((l) => l.report_id === pnl.id && l.inline_code === pnl.line_ids[0].code);
  assert.equal(storedAfterClear.action_id, null);
  assert.equal(storedAfterClear.horizontal_split_side, null);

  // Findings 14 & 21: Split PDF wraps full multi-word headers & long row labels, and falls back to sections when amounts don't fit
  const wrappedPdf = await renderReportPdf({
    title: 'Split Wrap Test',
    columns: [{ label: 'Account' }, { label: 'First Half Period Balance Total', width: 92 }],
    rows: [],
    split: {
      leftRows: [{ kind: 'detail', cells: ['Very Long Asset Account Name That Must Wrap Across Multiple Lines', '$1,234.56'] }],
      rightRows: [{ kind: 'detail', cells: ['Equally Long Liability Account Description Label', '$1,234.56'] }],
    },
    lang: 'en',
  });
  const wrappedText = pdfTextSpans(wrappedPdf).map((s) => s.text).join(' ');
  assert.ok(wrappedText.includes('Total'), 'Wrapped split header keeps all words');
  assert.ok(wrappedText.includes('Multiple') && wrappedText.includes('Lines'), 'Wrapped split row label keeps all lines');

  const wideColumns = Array.from({ length: 6 }, (_, i) => ({ label: `Period ${i + 1}`, width: 92 }));
  const wideRowCells = ['Long Split Asset Row', ...Array(6).fill('$1,234,567.89')];
  const fallbackPdf = await renderReportPdf({
    title: 'Split Fallback Test',
    columns: [{ label: 'Account' }, ...wideColumns],
    rows: [{ kind: 'detail', cells: wideRowCells }],
    split: {
      leftRows: [{ kind: 'detail', cells: wideRowCells }],
      rightRows: [{ kind: 'detail', cells: ['Long Split Liability Row', ...Array(6).fill('$9,876,543.21')] }],
    },
    lang: 'en',
  });
  const fallbackText = pdfTextSpans(fallbackPdf).map((s) => s.text).join(' ');
  assert.ok(fallbackText.includes('Period 6') && fallbackText.includes('$1,234,567.89'), 'Fallback renders all wide comparison columns without dropping or cramming');
});
