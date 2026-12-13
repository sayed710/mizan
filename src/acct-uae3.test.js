import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from './seed.js';
import { create, read, search, write } from './orm.js';
import { creditNote, postMove } from './models/accounting.js';
import { createCompany, setCompanies } from './models/company.js';
import { countryIdFor, stateIdFor } from './models/country.js';
import { upsertCurrencyRate } from './models/currency.js';
import { models } from './models/index.js';
import { registerPayments } from './models/pay.js';
import { uaeTaxCategory } from './models/uaeTaxes.js';
import {
  PINT_AE_CUSTOMIZATION_ID,
  PINT_AE_EXPORT_ENDPOINT,
  PINT_AE_PROFILE_ID,
  buildPintAeXml,
  isUaeCompany,
  validatePintAeDocument,
} from './models/pintAe.js';
import { translate } from './i18n.js';
import { withDefaultBankJournal } from './test-support/accounting-company.js';

/** Small dependency-free XML well-formedness check & tree builder for tests. */
function parseXml(xml) {
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
  const body = xml.replace(/^<\?xml[^?]*\?>\s*/, '');
  const stack = [];
  let root = null;
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*="[^"]*")*)\s*(\/?)>/g;
  let lastIndex = 0;
  let match;
  while ((match = tagRe.exec(body)) !== null) {
    const text = body.slice(lastIndex, match.index);
    if (text) {
      assert.equal(/[<>]/.test(text), false, `Unescaped angle bracket in text: ${text}`);
      assert.equal(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text), false, `Unescaped ampersand in text: ${text}`);
      if (stack.length) stack[stack.length - 1].text += text;
    }
    const [, isClose, name, attrRaw, isSelfClose] = match;
    if (isClose) {
      const top = stack.pop();
      assert.ok(top, `Unexpected closing tag </${name}>`);
      assert.equal(top.name, name, `Mismatched closing tag </${name}> for <${top.name}>`);
    } else {
      const attrs = {};
      for (const a of attrRaw.matchAll(/([A-Za-z_][\w:.-]*)="([^"]*)"/g)) {
        assert.equal(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(a[2]), false, `Unescaped ampersand in attr: ${a[2]}`);
        attrs[a[1]] = a[2];
      }
      const node = { name, attrs, children: [], text: '' };
      if (stack.length) stack[stack.length - 1].children.push(node);
      else {
        assert.equal(root, null, 'Multiple root XML elements');
        root = node;
      }
      if (!isSelfClose) stack.push(node);
    }
    lastIndex = tagRe.lastIndex;
  }
  assert.equal(body.slice(lastIndex).trim(), '', 'Trailing content after XML root');
  assert.equal(stack.length, 0, `Unclosed XML tags: ${stack.map((n) => n.name).join(', ')}`);
  assert.ok(root, 'Missing XML root');
  return root;
}

const child = (node, name) => node?.children?.find((c) => c.name === name) ?? null;
const children = (node, name) => (node?.children ?? []).filter((c) => c.name === name);
const textOf = (node, ...path) => {
  let cur = node;
  for (const step of path) cur = child(cur, step);
  return cur ? cur.text.trim() : null;
};

function setupUae() {
  let db = seed();
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  const usd = db.records['res.currency'].find((c) => c.name === 'USD');
  db = write(db, 'res.currency', aed.id, { active: true });
  db = write(db, 'res.currency', usd.id, { active: true });
  const ae = countryIdFor(db, 'AE');
  const us = countryIdFor(db, 'US');
  const coRes = createCompany(db, {
    name: 'Al Noor Trading LLC',
    chart_template: 'ae',
    currency_id: aed.id,
    country_id: ae,
    state_id: stateIdFor(db, 'DU', ae),
    street: 'Sheikh Zayed Road, Tower 1',
    city: 'Dubai',
    vat: '100123456700003',
    email: 'billing@alnoor.ae',
    phone: '+97143001000',
  });
  db = withDefaultBankJournal(coRes.db, coRes.id);
  const co = coRes.id;

  // Seed base currency is USD (1); 4 AED per 1 USD => 100 USD = 400 AED, 5 USD = 20 AED.
  db = upsertCurrencyRate(db, aed.id, { date: '2026-01-01', rate: 4, companyId: co });

  const tax = (name, use = 'sale') => search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === use && t.name === name).id;
  const partner = (vals) => {
    const r = create(db, 'res.partner', vals);
    db = r.db;
    return r.id;
  };
  const buyerUae = partner({
    name: 'Emirates Horizon PJSC',
    is_company: true,
    country_id: ae,
    state_id: stateIdFor(db, 'AZ', ae),
    street: 'Corniche Road, Plot 42',
    city: 'Abu Dhabi',
    vat: '100987654300003',
    email: 'ap@horizon.ae',
  });
  const buyerUs = partner({
    name: 'Pacific Imports Inc.',
    is_company: true,
    country_id: us,
    state_id: stateIdFor(db, 'CA', us) ?? null,
    state: 'CA',
    street: '500 Market St',
    city: 'San Francisco',
    zip: '94105',
  });
  return {
    get db() { return db; },
    set db(v) { db = v; },
    co,
    aed,
    usd,
    ae,
    us,
    tax,
    buyerUae,
    buyerUs,
  };
}

function makeInvoiceLine(db, co, { name = 'Service', qty = 1, price_unit = 100, discount = 0, taxId = null, uom_id = null, product_id = null } = {}) {
  const base = { name, qty, price_unit, discount, ...(uom_id ? { uom_id } : {}), ...(product_id ? { product_id } : {}), ...(taxId ? { tax_ids: [taxId] } : { tax_ids: [] }) };
  return taxId
    ? models['account.move'].fields.invoice_line_ids.onchange(base, 'tax_ids', db, { move_type: 'out_invoice', company_id: co })
    : base;
}

function createAndPostInvoice(ctx, { partnerId = ctx.buyerUae, move_type = 'out_invoice', currencyId = ctx.aed.id, date = '2026-02-10', dueDate = '2026-03-10', lines, ref = '', narration = '', delivery_date = '' } = {}) {
  const created = create(ctx.db, 'account.move', {
    move_type,
    partner_id: partnerId,
    company_id: ctx.co,
    currency_id: currencyId,
    invoice_date: date,
    date,
    invoice_date_due: dueDate,
    ...(ref ? { ref } : {}),
    ...(narration ? { narration } : {}),
    ...(delivery_date ? { delivery_date } : {}),
    invoice_line_ids: lines,
  });
  ctx.db = postMove(created.db, created.id);
  return created.id;
}

test('UAE-3: standard 5% invoice to UAE VAT-registered customer emits valid PINT AE XML with mandatory elements and totals', () => {
  const ctx = setupUae();
  const invId = createAndPostInvoice(ctx, {
    lines: [
      makeInvoiceLine(ctx.db, ctx.co, { name: 'Cloud Implementation', qty: 2, price_unit: 1000, taxId: ctx.tax('5% DU') }),
    ],
    ref: 'PO-2026-11',
  });
  const inv = read(ctx.db, 'account.move', invId);
  assert.deepEqual(validatePintAeDocument(ctx.db, invId), []);

  const xml = buildPintAeXml(ctx.db, invId);
  const root = parseXml(xml);

  assert.equal(root.name, 'Invoice');
  assert.equal(root.attrs.xmlns, 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2');
  assert.equal(textOf(root, 'cbc:CustomizationID'), PINT_AE_CUSTOMIZATION_ID);
  assert.equal(textOf(root, 'cbc:ProfileID'), PINT_AE_PROFILE_ID);
  assert.equal(textOf(root, 'cbc:ProfileExecutionID'), '00000000');
  assert.equal(textOf(root, 'cbc:ID'), inv.name);
  assert.match(textOf(root, 'cbc:UUID'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(textOf(root, 'cbc:IssueDate'), '2026-02-10');
  assert.equal(textOf(root, 'cbc:DueDate'), '2026-03-10');
  assert.equal(textOf(root, 'cbc:InvoiceTypeCode'), '380');
  assert.equal(textOf(root, 'cbc:DocumentCurrencyCode'), 'AED');
  assert.equal(child(root, 'cbc:TaxCurrencyCode'), null);

  // Seller party
  const supplier = child(child(root, 'cac:AccountingSupplierParty'), 'cac:Party');
  assert.equal(child(supplier, 'cbc:EndpointID').attrs.schemeID, '0235');
  assert.equal(child(supplier, 'cbc:EndpointID').text, '1001234567');
  assert.equal(textOf(supplier, 'cac:PostalAddress', 'cbc:CountrySubentity'), 'DXB');
  assert.equal(textOf(supplier, 'cac:PostalAddress', 'cac:Country', 'cbc:IdentificationCode'), 'AE');
  assert.equal(textOf(supplier, 'cac:PartyTaxScheme', 'cbc:CompanyID'), '100123456700003');
  assert.equal(textOf(supplier, 'cac:PartyTaxScheme', 'cac:TaxScheme', 'cbc:ID'), 'VAT');
  assert.equal(textOf(supplier, 'cac:PartyLegalEntity', 'cbc:RegistrationName'), 'Al Noor Trading LLC');
  assert.ok(textOf(supplier, 'cac:PartyLegalEntity', 'cbc:CompanyID'));

  // Buyer party
  const customer = child(child(root, 'cac:AccountingCustomerParty'), 'cac:Party');
  assert.equal(child(customer, 'cbc:EndpointID').attrs.schemeID, '0235');
  assert.equal(child(customer, 'cbc:EndpointID').text, '1009876543');
  assert.equal(textOf(customer, 'cac:PostalAddress', 'cbc:CountrySubentity'), 'AUH');
  assert.equal(textOf(customer, 'cac:PartyTaxScheme', 'cbc:CompanyID'), '100987654300003');
  assert.equal(textOf(customer, 'cac:PartyLegalEntity', 'cbc:RegistrationName'), 'Emirates Horizon PJSC');

  // PaymentMeans
  assert.equal(textOf(root, 'cac:PaymentMeans', 'cbc:PaymentMeansCode'), '30');

  // TaxTotal & TaxSubtotal
  const taxTotals = children(root, 'cac:TaxTotal');
  assert.equal(taxTotals.length, 1);
  assert.equal(child(taxTotals[0], 'cbc:TaxAmount').text, '100.00');
  assert.equal(child(taxTotals[0], 'cbc:TaxAmount').attrs.currencyID, 'AED');
  const subtotals = children(taxTotals[0], 'cac:TaxSubtotal');
  assert.equal(subtotals.length, 1);
  assert.equal(textOf(subtotals[0], 'cbc:TaxableAmount'), '2000.00');
  assert.equal(textOf(subtotals[0], 'cbc:TaxAmount'), '100.00');
  assert.equal(textOf(subtotals[0], 'cac:TaxCategory', 'cbc:ID'), 'S');
  assert.equal(textOf(subtotals[0], 'cac:TaxCategory', 'cbc:Percent'), '5');

  // LegalMonetaryTotal
  const monetary = child(root, 'cac:LegalMonetaryTotal');
  assert.equal(textOf(monetary, 'cbc:LineExtensionAmount'), '2000.00');
  assert.equal(textOf(monetary, 'cbc:TaxExclusiveAmount'), '2000.00');
  assert.equal(textOf(monetary, 'cbc:TaxInclusiveAmount'), '2100.00');
  assert.equal(textOf(monetary, 'cbc:PayableAmount'), '2100.00');

  // InvoiceLine
  const lines = children(root, 'cac:InvoiceLine');
  assert.equal(lines.length, 1);
  assert.equal(textOf(lines[0], 'cbc:InvoicedQuantity'), '2');
  assert.equal(textOf(lines[0], 'cbc:LineExtensionAmount'), '2000.00');
  assert.equal(textOf(lines[0], 'cac:Item', 'cac:ClassifiedTaxCategory', 'cbc:ID'), 'S');
  assert.equal(textOf(lines[0], 'cac:Item', 'cac:ClassifiedTaxCategory', 'cbc:Percent'), '5');
  assert.equal(textOf(lines[0], 'cac:Price', 'cbc:PriceAmount'), '1000.00');

  // Renaming user-visible tax names must NOT change the canonical derived category.
  const stdTaxId = ctx.tax('5% DU');
  const renamedDb = write(ctx.db, 'account.tax', stdTaxId, { name: 'Custom Renamed Tax' });
  assert.equal(uaeTaxCategory(renamedDb, read(renamedDb, 'account.tax', stdTaxId))?.category, 'S');
});

test('UAE-3: mixed lines (5%, zero-rated, exempt, out-of-scope), line discount, and prepaid/down-payment documents', () => {
  const ctx = setupUae();
  const invId = createAndPostInvoice(ctx, {
    lines: [
      makeInvoiceLine(ctx.db, ctx.co, { name: 'Consulting (10% discount)', qty: 2, price_unit: 500, discount: 10, taxId: ctx.tax('5% DU') }),
      makeInvoiceLine(ctx.db, ctx.co, { name: 'Healthcare Equipment', qty: 1, price_unit: 300, taxId: ctx.tax('0%') }),
      makeInvoiceLine(ctx.db, ctx.co, { name: 'Residential Lease', qty: 1, price_unit: 400, taxId: ctx.tax('0% EXT') }),
      makeInvoiceLine(ctx.db, ctx.co, { name: 'Disbursement Recovery', qty: 1, price_unit: 100, taxId: ctx.tax('Out of Scope') }),
    ],
  });
  const root = parseXml(buildPintAeXml(ctx.db, invId));
  const taxTotals = children(root, 'cac:TaxTotal');
  const subtotals = children(taxTotals[0], 'cac:TaxSubtotal');
  assert.equal(subtotals.length, 4);

  const byCat = Object.fromEntries(subtotals.map((st) => [textOf(st, 'cac:TaxCategory', 'cbc:ID'), st]));
  // Line 1: 2 * 500 * (1 - 0.10) = 900.00 -> 5% VAT = 45.00
  assert.equal(textOf(byCat.S, 'cbc:TaxableAmount'), '900.00');
  assert.equal(textOf(byCat.S, 'cbc:TaxAmount'), '45.00');
  assert.equal(textOf(byCat.Z, 'cbc:TaxableAmount'), '300.00');
  assert.equal(textOf(byCat.Z, 'cbc:TaxAmount'), '0.00');
  assert.equal(textOf(byCat.E, 'cbc:TaxableAmount'), '400.00');
  assert.equal(textOf(byCat.E, 'cbc:TaxAmount'), '0.00');
  assert.ok(textOf(byCat.E, 'cac:TaxCategory', 'cbc:TaxExemptionReason'));
  assert.equal(textOf(byCat.O, 'cbc:TaxableAmount'), '100.00');
  assert.equal(textOf(byCat.O, 'cbc:TaxAmount'), '0.00');
  assert.equal(child(child(byCat.O, 'cac:TaxCategory'), 'cbc:Percent'), null);

  const invLines = children(root, 'cac:InvoiceLine');
  assert.equal(textOf(invLines[0], 'cbc:LineExtensionAmount'), '900.00');
  const price0 = child(invLines[0], 'cac:Price');
  assert.equal(textOf(price0, 'cbc:PriceAmount'), '450.00');
  assert.equal(textOf(price0, 'cac:AllowanceCharge', 'cbc:ChargeIndicator'), 'false');
  assert.equal(textOf(price0, 'cac:AllowanceCharge', 'cbc:Amount'), '50.00');
  assert.equal(textOf(price0, 'cac:AllowanceCharge', 'cbc:BaseAmount'), '500.00');
  assert.equal(child(child(invLines[3], 'cac:Item'), 'cac:ClassifiedTaxCategory') && child(child(child(invLines[3], 'cac:Item'), 'cac:ClassifiedTaxCategory'), 'cbc:Percent'), null);

  const monetary = child(root, 'cac:LegalMonetaryTotal');
  assert.equal(textOf(monetary, 'cbc:LineExtensionAmount'), '1700.00');
  assert.equal(textOf(monetary, 'cbc:TaxExclusiveAmount'), '1700.00');
  assert.equal(textOf(monetary, 'cbc:TaxInclusiveAmount'), '1745.00');
  assert.equal(textOf(monetary, 'cbc:PayableAmount'), '1745.00');

  // Partial payment (prepaid amount) updates PrepaidAmount and PayableAmount.
  const bnk = search(ctx.db, 'account.journal').find((j) => j.company_id === ctx.co && j.type === 'bank');
  const paidDb = registerPayments(ctx.db, [invId], { amount: 500, date: '2026-02-11', journal_id: bnk.id }).db;
  const paidRoot = parseXml(buildPintAeXml(paidDb, invId));
  const paidMonetary = child(paidRoot, 'cac:LegalMonetaryTotal');
  assert.equal(textOf(paidMonetary, 'cbc:TaxInclusiveAmount'), '1745.00');
  assert.equal(textOf(paidMonetary, 'cbc:PrepaidAmount'), '500.00');
  assert.equal(textOf(paidMonetary, 'cbc:PayableAmount'), '1245.00');

  // Sales Order down payment & final invoice deduction.
  const prod = create(paidDb, 'product', { name: 'Server Rack', type: 'service', price: 2000, taxes_id: [ctx.tax('5% DU')] });
  const orderLine = models['sale.order'].fields.order_line.onchange(
    { product_id: prod.id, name: 'Server Rack', qty: 1, price_unit: 2000, tax_ids: [ctx.tax('5% DU')] },
    'tax_ids',
    prod.db,
    { company_id: ctx.co },
  );
  const order = create(prod.db, 'sale.order', {
    partner_id: ctx.buyerUae,
    company_id: ctx.co,
    currency_id: ctx.aed.id,
    order_line: [orderLine],
  });
  const soBtn = (label) => models['sale.order'].form.buttons.find((b) => b.label === label);
  let soDb = soBtn('Confirm').run(order.db, read(order.db, 'sale.order', order.id)).db;
  const dpOut = soBtn('Create Invoice').run(soDb, read(soDb, 'sale.order', order.id), { method: 'percentage', amount: 25 });
  const dpId = Number(dpOut.go.split('/').at(-1));
  soDb = postMove(dpOut.db, dpId);
  const dpRoot = parseXml(buildPintAeXml(soDb, dpId));
  assert.equal(textOf(child(dpRoot, 'cac:LegalMonetaryTotal'), 'cbc:TaxInclusiveAmount'), '525.00');

  const finalOut = soBtn('Create Invoice').run(soDb, read(soDb, 'sale.order', order.id), { method: 'regular' });
  const finalId = Number(finalOut.go.split('/').at(-1));
  soDb = postMove(finalOut.db, finalId);
  const finalRoot = parseXml(buildPintAeXml(soDb, finalId));
  const finalMonetary = child(finalRoot, 'cac:LegalMonetaryTotal');
  assert.equal(textOf(finalMonetary, 'cbc:TaxExclusiveAmount'), '1500.00');
  assert.equal(textOf(finalMonetary, 'cbc:TaxInclusiveAmount'), '1575.00');
  assert.equal(children(finalRoot, 'cac:InvoiceLine').length, 2);
});

test('UAE-3: credit note uses CreditNote root, type code 381, and BillingReference to original invoice', () => {
  const ctx = setupUae();
  const invId = createAndPostInvoice(ctx, {
    date: '2026-02-10',
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'Software License', qty: 1, price_unit: 1000, taxId: ctx.tax('5% DU') })],
  });
  const inv = read(ctx.db, 'account.move', invId);
  const cnRes = creditNote(ctx.db, inv, { refund_method: 'refund', date: '2026-02-12', reason: 'Scope reduction' });
  ctx.db = postMove(cnRes.db, cnRes.id);

  const xml = buildPintAeXml(ctx.db, cnRes.id);
  const root = parseXml(xml);
  assert.equal(root.name, 'CreditNote');
  assert.equal(root.attrs.xmlns, 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2');
  assert.equal(textOf(root, 'cbc:CustomizationID'), PINT_AE_CUSTOMIZATION_ID);
  assert.equal(textOf(root, 'cbc:ProfileID'), PINT_AE_PROFILE_ID);
  assert.equal(textOf(root, 'cbc:CreditNoteTypeCode'), '381');
  assert.equal(child(root, 'cbc:DueDate'), null);
  assert.equal(textOf(root, 'cac:BillingReference', 'cac:InvoiceDocumentReference', 'cbc:ID'), inv.name);
  assert.equal(textOf(root, 'cac:BillingReference', 'cac:InvoiceDocumentReference', 'cbc:IssueDate'), '2026-02-10');
  const cnLines = children(root, 'cac:CreditNoteLine');
  assert.equal(cnLines.length, 1);
  assert.equal(textOf(cnLines[0], 'cbc:CreditedQuantity'), '1');
  assert.equal(textOf(child(root, 'cac:LegalMonetaryTotal'), 'cbc:PayableAmount'), '1050.00');
});

test('UAE-3: USD invoice emits document-currency amounts plus AED tax total and BTAE-20 reference', () => {
  const ctx = setupUae();
  const invId = createAndPostInvoice(ctx, {
    currencyId: ctx.usd.id,
    date: '2026-02-10',
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'USD Advisory', qty: 1, price_unit: 100, taxId: ctx.tax('5% DU') })],
  });
  const xml = buildPintAeXml(ctx.db, invId);
  const root = parseXml(xml);

  assert.equal(textOf(root, 'cbc:DocumentCurrencyCode'), 'USD');
  assert.equal(textOf(root, 'cbc:TaxCurrencyCode'), 'AED');

  const addRef = child(root, 'cac:AdditionalDocumentReference');
  assert.equal(textOf(addRef, 'cbc:DocumentTypeCode'), 'aedtotal-incl-vat');
  // 105 USD * 4 AED/USD = 420.00 AED
  assert.equal(textOf(addRef, 'cbc:DocumentDescription'), '420.00');

  const taxTotals = children(root, 'cac:TaxTotal');
  assert.equal(taxTotals.length, 2);
  assert.equal(child(taxTotals[0], 'cbc:TaxAmount').attrs.currencyID, 'USD');
  assert.equal(child(taxTotals[0], 'cbc:TaxAmount').text, '5.00');
  assert.equal(children(taxTotals[0], 'cac:TaxSubtotal').length, 1);

  assert.equal(child(taxTotals[1], 'cbc:TaxAmount').attrs.currencyID, 'AED');
  assert.equal(child(taxTotals[1], 'cbc:TaxAmount').text, '20.00');
  assert.equal(children(taxTotals[1], 'cac:TaxSubtotal').length, 0);

  const monetary = child(root, 'cac:LegalMonetaryTotal');
  assert.equal(child(monetary, 'cbc:TaxExclusiveAmount').attrs.currencyID, 'USD');
  assert.equal(textOf(monetary, 'cbc:TaxExclusiveAmount'), '100.00');
  assert.equal(textOf(monetary, 'cbc:TaxInclusiveAmount'), '105.00');
});

test('UAE-3: export to non-UAE customer uses zero-rated export flag and omits buyer TRN', () => {
  const ctx = setupUae();
  const invId = createAndPostInvoice(ctx, {
    partnerId: ctx.buyerUs,
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'Exported Goods', qty: 4, price_unit: 250, taxId: ctx.tax('0% EX') })],
  });
  const root = parseXml(buildPintAeXml(ctx.db, invId));
  assert.equal(textOf(root, 'cbc:ProfileExecutionID'), '00000001');
  const customer = child(child(root, 'cac:AccountingCustomerParty'), 'cac:Party');
  assert.equal(child(customer, 'cbc:EndpointID').text, PINT_AE_EXPORT_ENDPOINT);
  assert.equal(child(customer, 'cac:PartyTaxScheme'), null);
  assert.equal(textOf(customer, 'cac:PostalAddress', 'cac:Country', 'cbc:IdentificationCode'), 'US');
  assert.equal(textOf(child(root, 'cac:TaxTotal'), 'cac:TaxSubtotal', 'cac:TaxCategory', 'cbc:ID'), 'Z');
  assert.equal(textOf(child(root, 'cac:TaxTotal'), 'cbc:TaxAmount'), '0.00');
});

test('UAE-3: validation rejects missing seller TRN, missing B2B buyer TRN, missing address parts, draft/cancelled, non-UAE company, and unsupported tax', () => {
  const ctx = setupUae();
  const validLine = makeInvoiceLine(ctx.db, ctx.co, { name: 'Consulting', qty: 1, price_unit: 100, taxId: ctx.tax('5% DU') });

  // 1. Draft invoice
  const draft = create(ctx.db, 'account.move', {
    move_type: 'out_invoice', partner_id: ctx.buyerUae, company_id: ctx.co,
    currency_id: ctx.aed.id, invoice_date: '2026-02-10', date: '2026-02-10', invoice_line_ids: [validLine],
  });
  assert.match(validatePintAeDocument(draft.db, draft.id).join('\n'), /posted/);
  assert.throws(() => buildPintAeXml(draft.db, draft.id), /posted/);

  // 2. Cancelled invoice
  const cancelBtn = models['account.move'].form.buttons.find((b) => b.label === 'Cancel');
  const cancelledDb = cancelBtn.run(draft.db, read(draft.db, 'account.move', draft.id)).db;
  assert.match(validatePintAeDocument(cancelledDb, draft.id).join('\n'), /posted/);
  assert.throws(() => buildPintAeXml(cancelledDb, draft.id), /posted/);

  // 3. Posted valid invoice as baseline
  const invId = createAndPostInvoice(ctx, { lines: [validLine] });

  // Missing seller TRN
  const noSellerTrnDb = write(ctx.db, 'res.company', ctx.co, { vat: '' });
  assert.match(validatePintAeDocument(noSellerTrnDb, invId).join('\n'), /Seller TRN/);
  assert.throws(() => buildPintAeXml(noSellerTrnDb, invId), /Seller TRN/);

  // Missing seller address parts
  const noSellerAddrDb = write(ctx.db, 'res.company', ctx.co, { street: '', city: '', state_id: null });
  const addrErrs = validatePintAeDocument(noSellerAddrDb, invId).join('\n');
  assert.match(addrErrs, /Seller street/);
  assert.match(addrErrs, /Seller city/);
  assert.match(addrErrs, /Seller emirate/);

  // Missing buyer TRN on B2B standard-rated invoice
  const noBuyerTrnDb = write(ctx.db, 'res.partner', ctx.buyerUae, { vat: '' });
  assert.match(validatePintAeDocument(noBuyerTrnDb, invId).join('\n'), /Customer TRN is required/);
  assert.throws(() => buildPintAeXml(noBuyerTrnDb, invId), /Customer TRN is required/);

  // Non-UAE company invoice
  const egInv = create(ctx.db, 'account.move', {
    move_type: 'out_invoice', partner_id: 1, company_id: 1, invoice_date: '2026-02-10', date: '2026-02-10',
    invoice_line_ids: [makeInvoiceLine(ctx.db, 1, { name: 'EG Item', qty: 1, price_unit: 100, taxId: read(ctx.db, 'res.company', 1).account_sale_tax_id })],
  });
  const egPostedDb = postMove(egInv.db, egInv.id);
  assert.match(validatePintAeDocument(egPostedDb, egInv.id).join('\n'), /UAE companies/);
  assert.throws(() => buildPintAeXml(egPostedDb, egInv.id), /UAE companies/);

  // Unsupported tax (e.g. a custom 10% tax without UAE VAT201 template) and missing tax
  const customTax = create(ctx.db, 'account.tax', { name: 'Custom 10%', type_tax_use: 'sale', amount: 10, company_id: ctx.co });
  ctx.db = customTax.db;
  const badTaxInvId = createAndPostInvoice(ctx, {
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'Odd Item', qty: 1, price_unit: 100, taxId: customTax.id })],
  });
  assert.match(validatePintAeDocument(ctx.db, badTaxInvId).join('\n'), /Unsupported or missing UAE tax/);
  assert.throws(() => buildPintAeXml(ctx.db, badTaxInvId), /Unsupported or missing UAE tax/);

  const noTaxInvId = createAndPostInvoice(ctx, {
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'Untaxed Item', qty: 1, price_unit: 100, taxId: null })],
  });
  assert.match(validatePintAeDocument(ctx.db, noTaxInvId).join('\n'), /Unsupported or missing UAE tax/);

  // Missing buyer address parts
  const noBuyerAddrDb = write(ctx.db, 'res.partner', ctx.buyerUae, { street: '', city: '', state_id: null });
  const buyerAddrErrs = validatePintAeDocument(noBuyerAddrDb, invId).join('\n');
  assert.match(buyerAddrErrs, /Customer street/);
  assert.match(buyerAddrErrs, /Customer city/);
  assert.match(buyerAddrErrs, /Customer emirate/);

  // Missing AED rate for foreign currency without booked AED conversion
  const eur = ctx.db.records['res.currency'].find((c) => c.name === 'EUR');
  const eurNoRateDb = write(ctx.db, 'res.currency', ctx.aed.id, { rate_ids: [] });
  const syntheticEurMove = { ...read(eurNoRateDb, 'account.move', invId), currency_id: eur.id, line_ids: [], invoice_currency_rate: null };
  assert.match(validatePintAeDocument(eurNoRateDb, syntheticEurMove).join('\n'), /AED exchange rate/);
});

test('UAE-3: XML escaping handles ampersands, quotes, angle brackets, and Arabic text cleanly', () => {
  const ctx = setupUae();
  ctx.db = write(ctx.db, 'res.company', ctx.co, { name: 'Al Noor & "Partners" <LLC> - شركة النور' });
  ctx.db = write(ctx.db, 'res.partner', ctx.buyerUae, { name: 'شركة الأفق & Co. \'Abu Dhabi\'' });
  const invId = createAndPostInvoice(ctx, {
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'Design & Audit "Phase 1" — تصميم ومراجعة', qty: 1, price_unit: 500, taxId: ctx.tax('5% DU') })],
    narration: 'Terms & Conditions: "Net 30" <UAE>',
  });
  const xml = buildPintAeXml(ctx.db, invId);
  const root = parseXml(xml);
  assert.match(xml, /Al Noor &amp; &quot;Partners&quot; &lt;LLC&gt; - شركة النور/);
  assert.match(xml, /شركة الأفق &amp; Co\. &apos;Abu Dhabi&apos;/);
  assert.match(xml, /تصميم ومراجعة/);
  assert.ok(textOf(root, 'cbc:Note').includes('&amp;'));
});

test('UAE-3: two companies use the document company (never active company), and Download e-invoice XML button respects UAE eligibility and Arabic i18n', () => {
  const ctx = setupUae();
  const invId = createAndPostInvoice(ctx, {
    lines: [makeInvoiceLine(ctx.db, ctx.co, { name: 'UAE Service', qty: 1, price_unit: 1000, taxId: ctx.tax('5% DU') })],
  });
  const egInv = create(ctx.db, 'account.move', {
    move_type: 'out_invoice', partner_id: 1, company_id: 1, invoice_date: '2026-02-10', date: '2026-02-10',
    invoice_line_ids: [makeInvoiceLine(ctx.db, 1, { name: 'EG Service', qty: 1, price_unit: 100, taxId: read(ctx.db, 'res.company', 1).account_sale_tax_id })],
  });
  ctx.db = postMove(egInv.db, egInv.id);

  // Active company is Company 1 (Egypt), yet UAE document still exports with UAE company details.
  const activeEgDb = setCompanies(ctx.db, { current: 1, allowed: [1, ctx.co] });
  const uaeMove = read(activeEgDb, 'account.move', invId);
  const egMove = read(activeEgDb, 'account.move', egInv.id);

  const dlBtn = models['account.move'].form.buttons.find((b) => b.label === 'Download e-invoice XML');
  assert.ok(dlBtn, 'account.move has Download e-invoice XML button');
  assert.equal(dlBtn.when(uaeMove, activeEgDb), true);
  assert.equal(dlBtn.when(egMove, activeEgDb), false);

  // Even when UAE company is active, Egypt move hides button and UAE check stays false.
  const activeUaeDb = setCompanies(ctx.db, { current: ctx.co, allowed: [1, ctx.co] });
  assert.equal(isUaeCompany(activeUaeDb, egMove), false);
  assert.equal(dlBtn.when(egMove, activeUaeDb), false);

  const xml = buildPintAeXml(activeEgDb, invId);
  const root = parseXml(xml);
  assert.equal(textOf(child(child(root, 'cac:AccountingSupplierParty'), 'cac:Party'), 'cac:PartyLegalEntity', 'cbc:RegistrationName'), 'Al Noor Trading LLC');
  assert.equal(textOf(child(child(root, 'cac:AccountingSupplierParty'), 'cac:Party'), 'cac:PartyTaxScheme', 'cbc:CompanyID'), '100123456700003');

  const out = dlBtn.run(activeEgDb, uaeMove);
  assert.ok(out.download.name.endsWith('.xml'));
  assert.equal(out.download.content, xml);

  // Invalid posted UAE invoice shows validation error instead of downloading.
  const brokenDb = write(activeEgDb, 'res.company', ctx.co, { vat: '' });
  assert.throws(() => dlBtn.run(brokenDb, read(brokenDb, 'account.move', invId)), /Seller TRN/);

  // Arabic translations for button, static errors, multi-line errors, and {1} patterns.
  assert.match(translate('Download e-invoice XML', 'ar'), /[\u0600-\u06FF]/);
  assert.match(translate('Seller TRN is missing\nCustomer emirate is missing', 'ar'), /[\u0600-\u06FF].*\n.*[\u0600-\u06FF]/);
  assert.equal(translate('Unsupported or missing UAE tax on line "Bad Line"', 'ar'), 'ضريبة الإمارات غير مدعومة أو مفقودة في البند "Bad Line"');
});
