// The printed quotation / sales order (Odoo report_saleorder): header values, addresses, tax groups and terms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setupDom } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

setupDom();
globalThis.location = { href: 'http://localhost/', hash: '', replace() {}, reload() {} };
const { initStore, getDb, commit } = await import('./store.js');
const { create, read, write } = await import('./orm.js');
const { models } = await import('./models/index.js');
const { taxSnapshot } = await import('./models/taxes.js');
const { saleAddresses, saleTaxTotals, saleTitle } = await import('./models/salePrint.js');
const { translate } = await import('./i18n.js');
const { PrintDoc } = await import('./views/PrintDoc.jsx');
await initStore();

function quotation() {
  let db = getDb();
  const add = (model, vals) => { const out = create(db, model, vals); db = out.db; return out.id; };
  const group = add('account.tax.group', { name: 'VAT Group 14' });
  const tax = add('account.tax', { name: 'Sales VAT 14', amount: 14, amount_type: 'percent', type_tax_use: 'sale', tax_group_id: group });
  const term = add('account.payment.term', { name: 'Net 45', note: 'Payable within 45 days', line_ids: [{ value: 100, value_type: 'percent', nb_days: 45 }] });
  const incoterm = add('account.incoterm', { name: 'Free On Board', code: 'FOB' });
  const customer = add('res.partner', { name: 'Nile Buyer', street: '1 Head Office St' });
  const site = add('res.partner', { name: 'Nile Warehouse', parent_id: customer, type: 'delivery', street: '9 Dock Road', phone: '0100' });
  const product = add('product', { name: 'Desk', type: 'service', list_price: 100 });
  const id = add('sale.order', {
    partner_id: customer, partner_invoice_id: customer, partner_shipping_id: site, payment_term_id: term, incoterm_id: incoterm,
    incoterm_location: 'Alexandria', client_order_ref: 'PO-77', commitment_date: '2030-02-01', date_order: '2030-01-05',
    note: 'No returns <script>alert(1)</script>',
    order_line: [{ product_id: product, qty: 2, price_unit: 100, ...taxSnapshot(read(db, 'account.tax', tax), db) }],
  });
  return { db, id, customer, site };
}

async function html(db, id, props = {}) {
  await commit(db);
  return renderToStaticMarkup(React.createElement(PrintDoc, { model: 'sale.order', id, ...props }));
}

test('a quotation prints its header values, the other addresses, taxes by group and escaped terms', async () => {
  const { db, id } = quotation();
  const out = await html(db, id);
  assert.match(out, /<h1>Quotation /);
  for (const text of ['Quotation Date', 'Expiration', 'Customer Reference', 'PO-77', 'Payment Terms', 'Net 45', 'Payable within 45 days', 'Delivery Date', 'FOB Alexandria', 'Delivery Address', 'Nile Warehouse', '9 Dock Road', 'VAT Group 14', 'Print Pro Forma']) {
    assert.ok(out.includes(text), text);
  }
  assert.ok(!out.includes('Invoice Address'), 'the invoice address is the customer itself');
  assert.ok(out.includes('No returns &lt;script&gt;'));
  assert.ok(!out.includes('<script>'));
  const order = read(db, 'sale.order', id);
  const totals = saleTaxTotals(db, order);
  assert.deepEqual([totals.untaxed, totals.tax, totals.total], [200, 28, order.amount_total]);
});

test('confirming turns the quotation into a dated sales order; pro forma keeps its own title', async () => {
  const start = quotation();
  const confirm = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm');
  const db = write(confirm.run(start.db, read(start.db, 'sale.order', start.id)).db, 'sale.order', start.id, { date_confirmed: '2030-01-09' });
  const out = await html(db, start.id);
  assert.match(out, /<h1>Sales Order /);
  assert.ok(out.includes('Order Date') && !out.includes('Expiration'));
  assert.ok(out.includes('Jan 9, 2030'), 'dated by the confirmation');
  const proforma = await html(db, start.id, { proforma: true });
  assert.match(proforma, /<h1>Proforma Invoice /);
  assert.ok(proforma.includes('Issued Date') && !proforma.includes('Print Pro Forma'));
  assert.equal(saleTitle({ state: 'cancel' }), 'Sales Order');
});

test('addresses are shown only when they differ from the customer', () => {
  const { db, id, customer, site } = quotation();
  const labels = (vals) => saleAddresses(db, { ...read(db, 'sale.order', id), ...vals }).map(([label]) => label);
  assert.deepEqual(labels({ partner_shipping_id: customer }), []);
  assert.deepEqual(labels({ partner_invoice_id: undefined, partner_shipping_id: undefined }), []);
  assert.deepEqual(labels({ partner_invoice_id: site }), ['Invoicing and Shipping Address']);
  assert.deepEqual(labels({ partner_invoice_id: site, partner_shipping_id: customer }), ['Invoice Address']);
});

test('every label of the printout has its Arabic', () => {
  for (const label of ['Proforma Invoice', 'Quotation', 'Sales Order', 'Customer Reference', 'Issued Date', 'Quotation Date', 'Order Date', 'Expiration',
    'Payment Terms', 'Delivery Date', 'Incoterm', 'Salesperson', 'Invoicing and Shipping Address', 'Invoice Address', 'Delivery Address', 'Print Pro Forma']) {
    assert.notEqual(translate(label, 'ar'), label, label);
  }
});
