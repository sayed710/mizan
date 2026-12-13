// Egyptian Tax Authority (ETA) e-invoice v1.0 documents built from posted customer invoices and credit notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { creditNote, postMove } from './models/accounting.js';
import { models } from './models/index.js';
import { createCompany } from './models/company.js';
import { countryIdFor } from './models/country.js';
import { buildEta, downloadEtaJson, serializeEta, validateEtaDocument } from './models/etaEg.js';

function egSetup() {
  let db = seed();
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  db = write(db, 'res.currency', egp.id, { active: true });
  const eg = countryIdFor(db, 'EG');
  const res = createCompany(db, {
    name: 'Cairo Trading SAE', vat: '123456789', chart_template: 'eg', currency_id: egp.id, country_id: eg,
    street: 'Tahrir St', city: 'Nasr City', eta_activity_code: '4620', eta_branch_id: '0', eta_governate: 'Cairo', eta_building_number: '12',
  });
  db = res.db;
  const co = res.id;
  const state = (db.records['res.country.state'] ?? []).find((s) => s.country_id === eg);
  const make = (model, vals) => {
    const r = create(db, model, vals);
    db = r.db;
    return r.id;
  };
  const buyer = make('res.partner', { name: 'Giza Retail LLC', is_company: true, vat: '987654321', country_id: eg, state_id: state?.id ?? null, city: 'Dokki', street: 'Nile St', eta_building_number: '5' });
  const product = make('product', { name: 'Laptop', default_code: 'LP-1', eta_item_type: 'EGS', eta_item_code: 'EG-123456789-LP1', company_id: co });
  const tax = (use, name) => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name && t.active !== false).id;
  return { get db() { return db; }, set db(v) { db = v; }, co, eg, buyer, product, tax, make };
}

function postInvoice(ctx, lines, extra = {}) {
  const prepared = lines.map(({ taxName = 'VAT 14%', ...line }) => models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Laptop', product_id: ctx.product, qty: 1, ...line, tax_ids: [ctx.tax('sale', taxName)] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co, currency_id: extra.currency_id ?? null },
  ));
  const r = create(ctx.db, 'account.move', { move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10', company_id: ctx.co, invoice_line_ids: prepared, ...extra });
  ctx.db = postMove(r.db, r.id);
  return r.id;
}

test('ETA 1: a discounted VAT invoice builds the v1.0 document with line and header totals', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ qty: 2, price_unit: 500, discount: 10 }]);
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  assert.equal(document.documentType, 'I');
  assert.equal(document.documentTypeVersion, '1.0');
  assert.equal(document.dateTimeIssued, '2026-03-10T00:00:00Z');
  assert.equal(document.taxpayerActivityCode, '4620');
  assert.deepEqual(document.issuer, { address: { branchId: '0', country: 'EG', governate: 'Cairo', regionCity: 'Nasr City', street: 'Tahrir St', buildingNumber: '12' }, type: 'B', id: '123456789', name: 'Cairo Trading SAE' });
  assert.equal(document.receiver.type, 'B');
  assert.equal(document.receiver.id, '987654321');
  const [line] = document.invoiceLines;
  assert.deepEqual(
    [line.itemType, line.itemCode, line.unitType, line.quantity, line.unitValue, line.salesTotal, line.discount, line.netTotal, line.total],
    ['EGS', 'EG-123456789-LP1', 'EA', 2, { currencySold: 'EGP', amountEGP: 500 }, 1000, { rate: 10, amount: 100 }, 900, 1026],
  );
  assert.deepEqual(line.taxableItems, [{ taxType: 'T1', amount: 126, subType: 'V009', rate: 14 }]);
  assert.deepEqual(
    [document.totalSalesAmount, document.totalDiscountAmount, document.netAmount, document.taxTotals, document.totalAmount],
    [1000, 100, 900, [{ taxType: 'T1', amount: 126 }], 1026],
  );
});

test('ETA 2: the canonical serialization uppercases names, quotes values and repeats array names', () => {
  assert.equal(
    serializeEta({ issuer: { id: '1', address: { country: 'EG' } }, invoiceLines: [{ quantity: 2 }, { quantity: 0.5 }], signatures: [{ type: 'I', value: 'x' }] }),
    '"ISSUER""ID""1""ADDRESS""COUNTRY""EG""INVOICELINES""INVOICELINES""QUANTITY""2""INVOICELINES""QUANTITY""0.5"',
  );
});

test('ETA 3: missing issuer, product and tax codes are reported before export', () => {
  const ctx = egSetup();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { eta_activity_code: '' });
  ctx.db = write(ctx.db, 'product', ctx.product, { eta_item_code: '' });
  ctx.db = write(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%'), { eta_tax_type: false });
  const id = postInvoice(ctx, [{ price_unit: 100 }]);
  const errors = validateEtaDocument(ctx.db, read(ctx.db, 'account.move', id));
  assert.ok(errors.includes('Set the company ETA activity code'));
  assert.ok(errors.some((e) => e.startsWith('Set the ETA item type and code')));
  assert.ok(errors.some((e) => e.startsWith('Set the ETA tax type of tax VAT 14%')));
  assert.throws(() => downloadEtaJson(ctx.db, id), /Cannot export to ETA/);
});

test('ETA 4: exports use the zero-rated V001 subtype and foreign currency carries the sold amount and rate', () => {
  const ctx = egSetup();
  const usd = ctx.db.records['res.currency'].find((c) => c.name === 'USD');
  ctx.db = write(ctx.db, 'res.currency', read(ctx.db, 'res.company', ctx.co).currency_id, { rate_ids: [{ date: '2026-01-01', rate: 50, company_id: null }] });
  const id = postInvoice(ctx, [{ qty: 3, price_unit: 10, taxName: '0% Exports' }], { currency_id: usd.id });
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.deepEqual(errors, []);
  const [line] = document.invoiceLines;
  assert.deepEqual(line.unitValue, { currencySold: 'USD', amountSold: 10, amountEGP: 500, currencyExchangeRate: 50 });
  assert.equal(line.salesTotal, 1500);
  assert.deepEqual(line.taxableItems, [{ taxType: 'T1', amount: 0, subType: 'V001', rate: 0 }]);
  assert.equal(document.totalAmount, 1500);
});

test('ETA 5: a credit note references the UUID ETA gave the original invoice', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100 }]);
  const res = creditNote(ctx.db, read(ctx.db, 'account.move', id), { date: '2026-03-12', post: true });
  ctx.db = res.db ?? res;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === id && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  assert.ok(validateEtaDocument(ctx.db, read(ctx.db, 'account.move', refund.id)).includes('The credit note must reverse an invoice already accepted by ETA'));
  ctx.db = write(ctx.db, 'account.move', id, { eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  const { document, errors } = buildEta(ctx.db, read(ctx.db, 'account.move', refund.id));
  assert.deepEqual(errors, []);
  assert.equal(document.documentType, 'C');
  assert.deepEqual(document.references, ['ABCDEFGHIJKLMNOPQRSTUVWXYZ']);
});

test('ETA 6: posted lines keep the ETA codes they were posted with', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100 }]);
  ctx.db = write(ctx.db, 'account.tax', ctx.tax('sale', 'VAT 14%'), { eta_sub_type: 'V010' });
  const { document } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  assert.equal(document.invoiceLines[0].taxableItems[0].subType, 'V009');
});

test('ETA 7: the download is the unsigned document as JSON', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx, [{ price_unit: 100 }]);
  const { download } = downloadEtaJson(ctx.db, id);
  const parsed = JSON.parse(download.content);
  assert.match(download.name, /\.eta\.json$/);
  assert.deepEqual(parsed.signatures, []);
  assert.equal(parsed.totalAmount, 114);
});

test('ETA 8: the Egypt chart seeds ETA codes on its sales taxes only', () => {
  const ctx = egSetup();
  const codes = (use, name) => {
    const t = read(ctx.db, 'account.tax', ctx.tax(use, name));
    return [t.eta_tax_type ?? null, t.eta_sub_type ?? null];
  };
  assert.deepEqual(codes('sale', 'VAT 14%'), ['T1', 'V009']);
  assert.deepEqual(codes('sale', 'VAT 14% Included'), ['T1', 'V009']);
  assert.deepEqual(codes('sale', '0% Exports'), ['T1', 'V001']);
  assert.deepEqual(codes('purchase', 'VAT 14%'), [null, null]);
});
