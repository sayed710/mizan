import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { creditNote, postMove } from './models/accounting.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { countryIdFor, stateIdFor } from './models/country.js';
import { trialBalance } from './models/reports.js';
import { fromCsv } from './csv.js';
import { translate } from './i18n.js';
import { setupDom, find } from './test-support/dom.js';
import {
  COMPANY_INFO_FIELDS,
  FAF_VERSION,
  GL_FIELDS,
  GL_TOTAL_FIELDS,
  PRODUCT_VERSION,
  PURCHASE_LISTING_FIELDS,
  PURCHASE_TOTAL_FIELDS,
  SUPPLY_LISTING_FIELDS,
  SUPPLY_TOTAL_FIELDS,
  buildUaeAuditFile,
  isUaeCompany,
  uaeAuditFileToCsv,
  uaeAuditFileToXml,
  uaeTaxCode,
} from './models/uaeAuditFile.js';

const props = (node) => node?.[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
const textOf = (node) => (node?.nodeType === 3 ? node.nodeValue : (node?.childNodes ?? []).map(textOf).join(''));

function uaeSetup(extraCompany = {}) {
  let db = seed();
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  const usd = db.records['res.currency'].find((c) => c.name === 'USD');
  db = write(db, 'res.currency', aed.id, { active: true, rate_ids: [{ date: '2026-01-01', rate: 4 }] });
  db = write(db, 'res.currency', usd.id, { active: true });
  const ae = countryIdFor(db, 'AE');
  const sa = countryIdFor(db, 'SA');
  const us = countryIdFor(db, 'US');
  const res = createCompany(db, {
    name: 'Emirates Trading LLC',
    name_ar: 'شركة الإمارات للتجارة ذ.م.م',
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
    custSA: partner({ name: 'Riyadh GCC Co', is_company: true, vat: '300111222333003', country_id: sa }),
    custUS: partner({ name: 'US Export Inc', is_company: true, country_id: us }),
    vendAE: partner({ name: 'Al Ain Supply Co', is_company: true, vat: '100555444333003', country_id: ae }),
    vendUS: partner({ name: 'US Cloud Vendor', is_company: true, country_id: us }),
    vendCustoms: partner({ name: 'Dubai Customs', is_company: true, country_id: ae }),
  };
  return { get db() { return db; }, set db(v) { db = v; }, co, aed, usd, ae, sa, us, tax, p };
}

function makeDoc(ctx, move_type, partner_id, date, lines, extraMove = {}) {
  const preparedLines = lines.map(({ name, qty = 1, price_unit, taxId, ...rest }) => models['account.move'].fields.invoice_line_ids.onchange(
    { name, qty, price_unit, tax_ids: taxId ? [taxId] : [], ...rest },
    'tax_ids',
    ctx.db,
    { move_type, company_id: ctx.co, currency_id: extraMove.currency_id ?? null },
  ));
  const r = create(ctx.db, 'account.move', {
    move_type,
    partner_id,
    invoice_date: date,
    date,
    company_id: ctx.co,
    invoice_line_ids: preparedLines,
    ...extraMove,
  });
  ctx.db = r.db;
  return r.id;
}

function postDoc(ctx, move_type, partner_id, date, lines, extraMove = {}) {
  const id = makeDoc(ctx, move_type, partner_id, date, lines, extraMove);
  ctx.db = postMove(ctx.db, id);
  return id;
}

test('UAE-2: Company info, standard 5% sale invoice, and linked customer credit note (negative values)', () => {
  const ctx = uaeSetup();
  const invId = postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
    { name: 'Consulting Services', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') },
  ]);
  const inv = read(ctx.db, 'account.move', invId);
  const cnRes = creditNote(ctx.db, inv, { date: '2026-01-15', reason: 'Partial return' });
  ctx.db = cnRes.db;
  // Modify credit note line price to 200 to test partial linked credit note
  const cnDraft = read(ctx.db, 'account.move', cnRes.id);
  assert.equal(cnDraft.reversed_entry_id, invId);
  const updatedLine = models['account.move'].fields.invoice_line_ids.onchange(
    { ...cnDraft.invoice_line_ids[0], price_unit: 200 },
    'price_unit',
    ctx.db,
    cnDraft,
  );
  ctx.db = write(ctx.db, 'account.move', cnRes.id, { invoice_line_ids: [updatedLine] });
  ctx.db = postMove(ctx.db, cnRes.id);
  const cn = read(ctx.db, 'account.move', cnRes.id);

  const faf = buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co }, { creationDate: '2026-02-01' });
  assert.deepEqual(faf.companyInfo, {
    TaxablePersonNameEn: 'Emirates Trading LLC',
    TaxablePersonNameAr: 'شركة الإمارات للتجارة ذ.م.م',
    TRN: '100123456789003',
    TaxAgencyName: 'Gulf Tax Agency',
    TAN: '3000000001',
    TaxAgentName: 'Amira Al Mansoori',
    TAAN: '2000000002',
    PeriodStart: '2026-01-01',
    PeriodEnd: '2026-01-31',
    FAFCreationDate: '2026-02-01',
    ProductVersion: PRODUCT_VERSION,
    FAFVersion: FAF_VERSION,
  });

  assert.equal(faf.supplyListing.length, 2);
  const [saleRow, cnRow] = faf.supplyListing;
  assert.equal(saleRow.CustomerName, 'Dubai Buyer LLC');
  assert.equal(saleRow.CustomerTRN, '100999888777003');
  assert.equal(saleRow.InvoiceNo, inv.name);
  assert.equal(saleRow.TransactionID, String(invId));
  assert.equal(saleRow.SupplyValueAED, 1000);
  assert.equal(saleRow.VATValueAED, 50);
  assert.equal(saleRow.TaxCode, 'SR');
  assert.equal(saleRow.Country, 'AE');

  assert.equal(cnRow.InvoiceNo, cn.name);
  assert.equal(cnRow.TransactionID, String(cn.id));
  assert.equal(cnRow.SupplyValueAED, -200);
  assert.equal(cnRow.VATValueAED, -10);
  assert.equal(cnRow.TaxCode, 'SR');

  assert.deepEqual(faf.supplyTotals, {
    SupplyTotalAED: 800,
    VATTotalAED: 40,
    TransactionCountTotal: 2,
  });
});

test('UAE-2: Vendor bill 5%, vendor refund, reverse charge import, and 5% EX ONLY customs line (100% tax, base 0)', () => {
  const ctx = uaeSetup();
  const billId = postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-05', [
    { name: 'Office Supplies', price_unit: 800, taxId: ctx.tax('purchase', '5%') },
  ]);
  const bill = read(ctx.db, 'account.move', billId);
  const refundRes = creditNote(ctx.db, bill, { date: '2026-01-08', reason: 'Damaged' });
  ctx.db = refundRes.db;
  const refundDraft = read(ctx.db, 'account.move', refundRes.id);
  const refundLine = models['account.move'].fields.invoice_line_ids.onchange(
    { ...refundDraft.invoice_line_ids[0], price_unit: 100 },
    'price_unit',
    ctx.db,
    refundDraft,
  );
  ctx.db = write(ctx.db, 'account.move', refundRes.id, { invoice_line_ids: [refundLine] });
  ctx.db = postMove(ctx.db, refundRes.id);

  // Import with reverse charge (5% R C) and customs permit
  postDoc(ctx, 'in_invoice', ctx.p.vendUS, '2026-01-12', [
    { name: 'Cloud Hosting', price_unit: 1200, taxId: ctx.tax('purchase', '5% R C') },
  ], { permit_no: 'PRM-2026-88' });

  // Postponed goods import (5% EX P)
  postDoc(ctx, 'in_invoice', ctx.p.vendUS, '2026-01-14', [
    { name: 'Machinery Import', price_unit: 2000, taxId: ctx.tax('purchase', '5% EX P') },
  ], { permit_no: 'PRM-2026-89' });

  // Customs 100% tax, base 0 ('5% EX ONLY')
  postDoc(ctx, 'in_invoice', ctx.p.vendCustoms, '2026-01-16', [
    { name: 'Customs VAT Paid', price_unit: 500, taxId: ctx.tax('purchase', '5% EX ONLY') },
  ], { permit_no: 'CUS-500' });

  const faf = buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co });
  assert.equal(faf.purchaseListing.length, 5);

  const [bRow, refRow, rcRow, expRow, customsRow] = faf.purchaseListing;
  assert.deepEqual([bRow.PurchaseValueAED, bRow.VATValueAED, bRow.TaxCode], [800, 40, 'SR']);
  assert.deepEqual([refRow.PurchaseValueAED, refRow.VATValueAED, refRow.TaxCode], [-100, -5, 'SR']);
  assert.deepEqual([rcRow.PurchaseValueAED, rcRow.VATValueAED, rcRow.TaxCode, rcRow.PermitNo], [1200, 60, 'RC', 'PRM-2026-88']);
  assert.deepEqual([expRow.PurchaseValueAED, expRow.VATValueAED, expRow.TaxCode, expRow.PermitNo], [2000, 100, 'IM', 'PRM-2026-89']);
  assert.deepEqual([customsRow.PurchaseValueAED, customsRow.VATValueAED, customsRow.TaxCode, customsRow.PermitNo], [0, 500, 'IM', 'CUS-500']);

  assert.deepEqual(faf.purchaseTotals, {
    PurchaseTotalAED: 3900,
    VATTotalAED: 695,
    TransactionCountTotal: 5,
  });
});

test('UAE-2: Zero-rated, exempt, out-of-scope supplies and GCC/foreign customer Country; canonical TaxCode ignores renamed taxes/tags', () => {
  const ctx = uaeSetup();
  postDoc(ctx, 'out_invoice', ctx.p.custSA, '2026-01-05', [
    { name: 'GCC Export Goods', price_unit: 1500, taxId: ctx.tax('sale', '0% EX') },
  ]);
  postDoc(ctx, 'out_invoice', ctx.p.custUS, '2026-01-06', [
    { name: 'Zero Rated International', price_unit: 900, taxId: ctx.tax('sale', '0%') },
  ]);
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-07', [
    { name: 'Exempt Financial Service', price_unit: 400, taxId: ctx.tax('sale', '0% EXT') },
    { name: 'Out of Scope Disbursement', price_unit: 250, taxId: ctx.tax('sale', 'Out of Scope') },
  ]);

  // Rename UAE taxes and grid tags to prove TaxCode never relies on user-typed names
  const duTaxId = ctx.tax('sale', '5% DU');
  const extTaxId = ctx.tax('sale', '0% EXT');
  const rcTaxId = ctx.tax('purchase', '5% R C');
  ctx.db = write(ctx.db, 'account.tax', duTaxId, { name: '0% Fake Renamed' });
  ctx.db = write(ctx.db, 'account.tax', extTaxId, { name: '5% Fake Renamed' });
  ctx.db = write(ctx.db, 'account.tax', rcTaxId, { name: 'Custom Renamed Tax' });
  const tag = search(ctx.db, 'account.account.tag').find((t) => t.grid_key === 'VAT201 5 Base');
  ctx.db = write(ctx.db, 'account.account.tag', tag.id, { name: 'Renamed Exempt Grid' });

  assert.equal(uaeTaxCode(ctx.db, duTaxId), 'SR');
  assert.equal(uaeTaxCode(ctx.db, extTaxId), 'EX');
  assert.equal(uaeTaxCode(ctx.db, rcTaxId), 'RC');
  assert.equal(uaeTaxCode(ctx.db, ctx.tax('purchase', '5% EX ONLY')), 'IM');
  assert.equal(uaeTaxCode(ctx.db, ctx.tax('purchase', '0%')), 'ZR');
  assert.equal(uaeTaxCode(ctx.db, ctx.tax('purchase', '0% EXT')), 'EX');

  const faf = buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co });
  assert.equal(faf.supplyListing.length, 4);
  const [saRow, usRow, exRow, osRow] = faf.supplyListing;
  assert.deepEqual([saRow.Country, saRow.TaxCode, saRow.SupplyValueAED, saRow.VATValueAED], ['SA', 'ZR', 1500, 0]);
  assert.deepEqual([usRow.Country, usRow.TaxCode, usRow.SupplyValueAED, usRow.VATValueAED], ['US', 'ZR', 900, 0]);
  assert.deepEqual([exRow.Country, exRow.TaxCode, exRow.SupplyValueAED, exRow.VATValueAED, exRow.LineNo], ['AE', 'EX', 400, 0, 1]);
  assert.deepEqual([osRow.Country, osRow.TaxCode, osRow.SupplyValueAED, osRow.VATValueAED, osRow.LineNo], ['AE', 'OS', 250, 0, 2]);
  assert.deepEqual(faf.supplyTotals, { SupplyTotalAED: 3050, VATTotalAED: 0, TransactionCountTotal: 4 });
});

test('UAE-2: Foreign-currency invoice and bill (USD) populate AED from company currency and FCY from amount_currency', () => {
  const ctx = uaeSetup();
  // Rate 1 AED = 0.25 USD => 1 USD = 4 AED
  postDoc(ctx, 'out_invoice', ctx.p.custUS, '2026-01-20', [
    { name: 'USD Advisory', price_unit: 100, taxId: ctx.tax('sale', '5% DU') },
  ], { currency_id: ctx.usd.id });

  postDoc(ctx, 'in_invoice', ctx.p.vendUS, '2026-01-22', [
    { name: 'USD Software', price_unit: 50, taxId: ctx.tax('purchase', '5% R C') },
  ], { currency_id: ctx.usd.id });

  const faf = buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co });
  assert.equal(faf.supplyListing.length, 1);
  const s = faf.supplyListing[0];
  assert.equal(s.FCYCode, 'USD');
  assert.equal(s.SupplyFCY, 100);
  assert.equal(s.VATFCY, 5);
  assert.equal(s.SupplyValueAED, 400);
  assert.equal(s.VATValueAED, 20);

  assert.equal(faf.purchaseListing.length, 1);
  const p = faf.purchaseListing[0];
  assert.equal(p.FCYCode, 'USD');
  assert.equal(p.PurchaseFCY, 50);
  assert.equal(p.VATFCY, 2.5);
  assert.equal(p.PurchaseValueAED, 200);
  assert.equal(p.VATValueAED, 10);
});

test('UAE-2: Draft, cancelled, out-of-period, and other-company moves are excluded; non-UAE company cannot export', () => {
  const ctx = uaeSetup();
  // In-period posted
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-15', [
    { name: 'Included Sale', price_unit: 500, taxId: ctx.tax('sale', '5% DU') },
  ]);
  // Draft in period
  makeDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-16', [
    { name: 'Draft Sale', price_unit: 700, taxId: ctx.tax('sale', '5% DU') },
  ]);
  // Cancelled in period
  const cancelId = makeDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-17', [
    { name: 'Cancelled Bill', price_unit: 300, taxId: ctx.tax('purchase', '5%') },
  ]);
  ctx.db = write(ctx.db, 'account.move', cancelId, { state: 'cancel' });
  // Outside period (prior & next month)
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2025-12-31', [
    { name: 'Prior Year Sale', price_unit: 600, taxId: ctx.tax('sale', '5% DU') },
  ]);
  postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-02-01', [
    { name: 'Next Month Bill', price_unit: 450, taxId: ctx.tax('purchase', '5%') },
  ]);

  // Second company (non-UAE, Egypt company 1) posted in same period
  const egTax = read(ctx.db, 'res.company', 1).account_sale_tax_id;
  const egCtx = { db: ctx.db, co: 1 };
  postDoc(egCtx, 'out_invoice', 1, '2026-01-18', [
    { name: 'Egypt Sale', price_unit: 1000, taxId: egTax },
  ]);
  ctx.db = egCtx.db;

  // Second UAE company posted in same period must also stay isolated
  const ae2 = createCompany(ctx.db, {
    name: 'Abu Dhabi Co',
    chart_template: 'ae',
    currency_id: ctx.aed.id,
    country_id: ctx.ae,
    state_id: stateIdFor(ctx.db, 'AZ', ctx.ae),
  });
  ctx.db = ae2.db;
  const azTax = search(ctx.db, 'account.tax').find((t) => t.company_id === ae2.id && t.name === '5% AZ').id;
  const ae2Ctx = { db: ctx.db, co: ae2.id };
  postDoc(ae2Ctx, 'out_invoice', ctx.p.custAE, '2026-01-19', [
    { name: 'Abu Dhabi Sale', price_unit: 2000, taxId: azTax },
  ]);
  ctx.db = ae2Ctx.db;

  const faf = buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co });
  assert.equal(faf.supplyListing.length, 1);
  assert.equal(faf.supplyListing[0].ProductDescription, 'Included Sale');
  assert.equal(faf.purchaseListing.length, 0);
  assert.deepEqual(faf.supplyTotals, { SupplyTotalAED: 500, VATTotalAED: 25, TransactionCountTotal: 1 });

  // Non-UAE company cannot export
  assert.equal(isUaeCompany(ctx.db, 1), false);
  assert.throws(
    () => buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: 1 }),
    /only available for UAE companies/,
  );
  // Multi-company omitted company_id is rejected
  assert.throws(
    () => buildUaeAuditFile(ctx.db, { from: '2026-01-01', to: '2026-01-31' }),
    /Select a single company/,
  );
});

test('UAE-2: General ledger running balance per account and totals equal trial balance for the period', () => {
  const ctx = uaeSetup();
  // Opening activity in Dec 2025 to verify opening balance carries into January running balance
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2025-12-20', [
    { name: 'Dec Sale', price_unit: 1000, taxId: ctx.tax('sale', '5% DU') },
  ]);
  // January 2026 activity
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-05', [
    { name: 'Jan Sale 1', price_unit: 2000, taxId: ctx.tax('sale', '5% DU') },
  ]);
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-12', [
    { name: 'Jan Sale 2', price_unit: 400, taxId: ctx.tax('sale', '5% DU') },
  ]);
  postDoc(ctx, 'in_invoice', ctx.p.vendAE, '2026-01-20', [
    { name: 'Jan Bill', price_unit: 600, taxId: ctx.tax('purchase', '5%') },
  ]);

  const period = { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co };
  const faf = buildUaeAuditFile(ctx.db, period);
  const scopedDb = { ...ctx.db, settings: { ...ctx.db.settings, current_company_id: ctx.co } };
  const tb = trialBalance(scopedDb, { ...period, reviewMode: 'posted' });

  assert.equal(faf.glTotals.TotalDebit, tb.totals.debit);
  assert.equal(faf.glTotals.TotalCredit, tb.totals.credit);
  assert.equal(faf.glTotals.TotalDebit, faf.glTotals.TotalCredit);
  assert.equal(faf.glTotals.GLTCurrency, 'AED');
  assert.equal(faf.glTotals.TransactionCountTotal, faf.generalLedger.length);

  // Verify running balance per account matches trial balance initial + movements = end
  const byAcc = new Map();
  for (const row of faf.generalLedger) {
    if (!byAcc.has(row.AccountID)) byAcc.set(row.AccountID, []);
    byAcc.get(row.AccountID).push(row);
  }
  for (const tbRow of tb.rows) {
    const code = tbRow.account.code;
    const rows = byAcc.get(code) ?? [];
    if (!rows.length) continue;
    let running = tbRow.initial;
    for (const r of rows) {
      running = Math.round((running + r.Debit - r.Credit) * 100) / 100;
      assert.equal(r.Balance, running, `Running balance for ${code}`);
    }
    assert.equal(rows.at(-1).Balance, tbRow.end, `Ending balance for ${code}`);
  }
});

test('UAE-2: CSV and XML escape commas, quotes, ampersands, angle brackets, and preserve Arabic text', () => {
  const ctx = uaeSetup({ name: 'Al Noor "Trading", Co & Partners <LLC>' });
  const specialCust = create(ctx.db, 'res.partner', {
    name: 'عميل "الرياض"، شركة & شركاه',
    vat: '100000000000099',
    country_id: ctx.sa,
  });
  ctx.db = specialCust.db;

  postDoc(ctx, 'out_invoice', specialCust.id, '2026-01-10', [
    { name: 'استشارة، "ضريبية" & <خدمة>', price_unit: 1000, taxId: ctx.tax('sale', '0% EX') },
  ]);

  const csv = uaeAuditFileToCsv(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co }, { creationDate: '2026-02-01' });
  const parsed = fromCsv(csv);
  const compHeaderIdx = parsed.findIndex((r) => r[0] === 'TaxablePersonNameEn');
  assert.ok(compHeaderIdx >= 0);
  assert.deepEqual(parsed[compHeaderIdx], COMPANY_INFO_FIELDS);
  assert.equal(parsed[compHeaderIdx + 1][0], 'Al Noor "Trading", Co & Partners <LLC>');
  assert.equal(parsed[compHeaderIdx + 1][1], 'شركة الإمارات للتجارة ذ.م.م');

  const suppHeaderIdx = parsed.findIndex((r) => r[0] === 'CustomerName');
  assert.ok(suppHeaderIdx >= 0);
  assert.deepEqual(parsed[suppHeaderIdx], SUPPLY_LISTING_FIELDS);
  assert.equal(parsed[suppHeaderIdx + 1][0], 'عميل "الرياض"، شركة & شركاه');
  assert.equal(parsed[suppHeaderIdx + 1][7], 'استشارة، "ضريبية" & <خدمة>');
  assert.ok(parsed.some((r) => JSON.stringify(r) === JSON.stringify(PURCHASE_LISTING_FIELDS)));
  assert.ok(parsed.some((r) => JSON.stringify(r) === JSON.stringify(PURCHASE_TOTAL_FIELDS)));
  assert.ok(parsed.some((r) => JSON.stringify(r) === JSON.stringify(SUPPLY_TOTAL_FIELDS)));
  assert.ok(parsed.some((r) => JSON.stringify(r) === JSON.stringify(GL_FIELDS)));
  assert.ok(parsed.some((r) => JSON.stringify(r) === JSON.stringify(GL_TOTAL_FIELDS)));

  const xml = uaeAuditFileToXml(ctx.db, { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co }, { creationDate: '2026-02-01' });
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xml.includes('<TaxablePersonNameEn>Al Noor &quot;Trading&quot;, Co &amp; Partners &lt;LLC&gt;</TaxablePersonNameEn>'));
  assert.ok(xml.includes('<TaxablePersonNameAr>شركة الإمارات للتجارة ذ.م.م</TaxablePersonNameAr>'));
  assert.ok(xml.includes('<CustomerName>عميل &quot;الرياض&quot;، شركة &amp; شركاه</CustomerName>'));
  assert.ok(xml.includes('<ProductDescription>استشارة، &quot;ضريبية&quot; &amp; &lt;خدمة&gt;</ProductDescription>'));
  assert.ok(!xml.includes('&<'));
});

test('UAE-2: UI shows Export FAF (CSV) and Export FAF (XML) only for UAE companies and translates errors to Arabic', async () => {
  const { makeEl } = setupDom();
  globalThis.location = { hash: '#/accounting' };
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  await initStore();
  const { Reports, TaxReportTable } = await import('./views/Reports.jsx');

  const ctx = uaeSetup();
  postDoc(ctx, 'out_invoice', ctx.p.custAE, '2026-01-10', [
    { name: 'UAE Service', price_unit: 500, taxId: ctx.tax('sale', '5% DU') },
  ]);
  const retType = search(ctx.db, 'account.return.type').find((rt) => (rt.company_id ?? 1) === ctx.co)
    ?? search(ctx.db, 'account.return.type')[0];
  const uaeRet = create(ctx.db, 'account.return', {
    name: 'UAE VAT Jan 2026',
    type_id: retType.id,
    company_id: ctx.co,
    date_from: '2026-01-01',
    date_to: '2026-01-31',
    tax_return_template: 'ae_vat',
  });
  ctx.db = uaeRet.db;

  const downloads = [];
  const origUrl = globalThis.URL;
  const origBlob = globalThis.Blob;
  globalThis.Blob = class MockBlob {
    constructor(parts) { this.textContent = parts.join(''); }
  };
  globalThis.URL = {
    createObjectURL: (blob) => {
      downloads.push(blob.textContent);
      return 'blob:uae2';
    },
    revokeObjectURL: () => {},
  };

  try {
    // 1. UAE VAT return (TaxReportTable): FAF CSV and XML buttons render and download valid FAF output
    const hostRet = makeEl('div');
    hostRet.ownerDocument = globalThis.document;
    const rootRet = createRoot(hostRet);
    try {
      const retRec = read(ctx.db, 'account.return', uaeRet.id);
      await React.act(async () => rootRet.render(React.createElement(TaxReportTable, {
        db: ctx.db,
        period: { from: '2026-01-01', to: '2026-01-31', company_id: ctx.co },
        returnRecord: retRec,
      })));
      const csvBtn = find(hostRet, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export FAF (CSV)');
      const xmlBtn = find(hostRet, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export Data (XML)');
      assert.ok(csvBtn, 'Export FAF (CSV) should render on UAE VAT return');
      assert.ok(xmlBtn, 'Export FAF (XML) should render on UAE VAT return');
      await React.act(async () => props(csvBtn).onClick());
      assert.ok(downloads.at(-1).includes('CompInfoStart'));
      await React.act(async () => props(xmlBtn).onClick());
      assert.ok(downloads.at(-1).includes('<AuditFile>'));
    } finally {
      await React.act(async () => rootRet.unmount());
    }

    // 2. Non-UAE return (eg_vat on company 1): FAF buttons are hidden
    const hostEg = makeEl('div');
    hostEg.ownerDocument = globalThis.document;
    const rootEg = createRoot(hostEg);
    try {
      await React.act(async () => rootEg.render(React.createElement(TaxReportTable, {
        db: ctx.db,
        period: { from: '2026-01-01', to: '2026-01-31', company_id: 1 },
        returnRecord: { id: 999, name: 'EG Return', company_id: 1, date_from: '2026-01-01', date_to: '2026-01-31', tax_return_template: 'eg_vat' },
      })));
      assert.equal(find(hostEg, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export FAF (CSV)'), null);
      assert.equal(find(hostEg, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export Data (XML)'), null);
    } finally {
      await React.act(async () => rootEg.unmount());
    }

    // 3. Reports -> Tax Report page: visible when UAE company selected, hidden when Egypt company selected
    const scopedUae = { ...ctx.db, settings: { ...ctx.db.settings, current_company_id: ctx.co, allowed_company_ids: [ctx.co] } };
    await React.act(async () => commit(scopedUae));
    const hostRep = makeEl('div');
    hostRep.ownerDocument = globalThis.document;
    const rootRep = createRoot(hostRep);
    try {
      await React.act(async () => rootRep.render(React.createElement(Reports, { leaf: { report: 'tax' } })));
      assert.ok(find(hostRep, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export FAF (CSV)'));
      assert.ok(find(hostRep, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export Data (XML)'));
    } finally {
      await React.act(async () => rootRep.unmount());
    }

    const scopedEg = { ...ctx.db, settings: { ...ctx.db.settings, current_company_id: 1, allowed_company_ids: [1] } };
    await React.act(async () => commit(scopedEg));
    const hostRepEg = makeEl('div');
    hostRepEg.ownerDocument = globalThis.document;
    const rootRepEg = createRoot(hostRepEg);
    try {
      await React.act(async () => rootRepEg.render(React.createElement(Reports, { leaf: { report: 'tax' } })));
      assert.equal(find(hostRepEg, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export FAF (CSV)'), null);
      assert.equal(find(hostRepEg, (n) => n.tagName === 'BUTTON' && textOf(n) === 'Export Data (XML)'), null);
    } finally {
      await React.act(async () => rootRepEg.unmount());
    }

    // 4. Arabic translation exists for every UI string and model error
    for (const s of [
      'Export FAF (CSV)',
      'Export Data (XML)',
      'Select a single company before exporting an FTA Audit File',
      'FTA Audit File export is only available for UAE companies',
      'Set valid start and end dates before exporting an FTA Audit File',
    ]) {
      const ar = translate(s, 'ar');
      assert.notEqual(ar, s, `Missing Arabic translation for: ${s}`);
      assert.match(ar, /[\u0600-\u06FF]/);
    }
  } finally {
    globalThis.URL = origUrl;
    globalThis.Blob = origBlob;
  }
});
