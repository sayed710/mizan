import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const { seed } = await import('./seed.js');
const { create, read, search, write } = await import('./orm.js');
const { models } = await import('./models/index.js');
const { changeFormValue, newDefaults } = await import('./views/formDefaults.js');
const { postMove } = await import('./models/accounting.js');
const { invoiceLineAccount, invoiceLineAccountResult } = await import('./models/ledger.js');
const { FieldInput, display } = await import('./ui.jsx');
const { FormView } = await import('./views/FormView.jsx');
const { Checks } = await import('./views/Checks.jsx');
const { commit } = await import('./store.js');
const { applyDiff, diffDb } = await import('./sync.js');
const { createCompany } = await import('./models/company.js');
const { invoiceJournalDefaults } = await import('./test-support/accounting-company.js');

test('1. New invoice/bill defaults: Journal defaults to company default sales/purchase journal and currency displays company currency', () => {
  const db = seed();
  const company = read(db, 'res.company', 1);

  // Sales invoice defaults
  const salesDefaults = newDefaults(db, 'account.move', { defaults: { move_type: 'out_invoice' } }, new Map(), null);
  assert.equal(salesDefaults.journal_id, company.default_sale_journal_id, 'Sales invoice journal should default to default_sale_journal_id');

  // Credit note defaults
  const creditDefaults = newDefaults(db, 'account.move', { defaults: { move_type: 'out_refund' } }, new Map(), null);
  assert.equal(creditDefaults.journal_id, company.default_sale_journal_id, 'Credit note journal should default to default_sale_journal_id');

  // Vendor bill defaults
  const billDefaults = newDefaults(db, 'account.move', { defaults: { move_type: 'in_invoice' } }, new Map(), null);
  assert.equal(billDefaults.journal_id, company.default_purchase_journal_id, 'Vendor bill journal should default to default_purchase_journal_id');

  // Vendor refund defaults
  const refundDefaults = newDefaults(db, 'account.move', { defaults: { move_type: 'in_refund' } }, new Map(), null);
  assert.equal(refundDefaults.journal_id, company.default_purchase_journal_id, 'Vendor refund journal should default to default_purchase_journal_id');

  // Storage convention: currency_id remains null = company currency
  assert.equal(salesDefaults.currency_id ?? null, null, 'Storage convention preserves null for company currency');

  // Currency opt-in: only account.move.currency_id has emptyAsCompanyCurrency
  const moveCurrencyField = models['account.move'].fields.currency_id;
  const companyCurrencyField = models['res.company'].fields.currency_id;
  assert.equal(moveCurrencyField.emptyAsCompanyCurrency, true);
  assert.equal(companyCurrencyField.emptyAsCompanyCurrency, undefined);

  // Form display: on posted/readonly invoices where currency_id is null, display() shows company currency
  const postedInvoice = { id: 100, move_type: 'out_invoice', company_id: 1, currency_id: null, state: 'posted' };
  const displayed = display(db, moveCurrencyField, postedInvoice.currency_id, postedInvoice);
  const companyCurrency = read(db, 'res.currency', company.currency_id);
  assert.equal(displayed, companyCurrency.name, 'Readonly invoice displays company currency name instead of blank');

  // Non opt-in currency field display returns blank when null
  const displayedCompany = display(db, companyCurrencyField, null, { company_id: 1 });
  assert.equal(displayedCompany, '', 'res.company currency displays blank when null');

  // FieldInput edit mode: account.move dropdown selects company currency by default and omits empty option
  const moveHtml = renderToStaticMarkup(
    React.createElement(FieldInput, {
      db,
      model: 'account.move',
      fieldName: 'currency_id',
      field: moveCurrencyField,
      value: null,
      record: postedInvoice,
      onChange: () => {},
    }),
  );
  assert.match(moveHtml, new RegExp(`<option[^>]*value="${company.currency_id}"[^>]*selected`), 'Currency select defaults to company currency');
  assert.doesNotMatch(moveHtml, /<option value="">/, 'account.move currency does not have empty option');

  // FieldInput for res.company currency retains empty option
  const companyHtml = renderToStaticMarkup(
    React.createElement(FieldInput, {
      db,
      model: 'res.company',
      fieldName: 'currency_id',
      field: companyCurrencyField,
      value: null,
      record: { id: 1 },
      onChange: () => {},
    }),
  );
  assert.match(companyHtml, /<option value=""[^>]*>/, 'res.company currency retains empty option');
});

test('2. Due date with no payment term: onchange sets due date = invoice date, post enforces it on move and line date_maturity', () => {
  const db = seed();
  const moveModel = models['account.move'];

  // Onchange with no payment term: setting invoice_date updates invoice_date_due
  const initial = { move_type: 'out_invoice', invoice_date: '2026-11-01', invoice_date_due: null, invoice_payment_term_id: null };
  const changed = moveModel.onchange({ ...initial, invoice_date: '2026-11-20' }, 'invoice_date', db);
  assert.equal(changed.invoice_date_due, '2026-11-20', 'Onchange sets due date to invoice date when no term is set');

  // Posting an invoice with no term and null due date sets due date on move and line date_maturity
  const { db: db2, id: invId } = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-11-10',
    invoice_date_due: null,
    invoice_payment_term_id: null,
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax_id: null, tax: 0 }],
  });
  const postedDb = postMove(db2, invId);
  const postedInv = read(postedDb, 'account.move', invId);
  assert.equal(postedInv.invoice_date_due, '2026-11-10', 'Posted invoice stores invoice_date_due = invoice_date');

  const receivableLine = postedInv.line_ids.find((l) => l.debit > 0);
  assert.ok(receivableLine, 'Receivable line must exist');
  assert.equal(receivableLine.date_maturity, '2026-11-10', 'Receivable line date_maturity equals invoice_date_due');

  // Also test for vendor bill
  const { db: db3, id: billId } = create(postedDb, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-11-12',
    invoice_date_due: null,
    invoice_payment_term_id: null,
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 50, tax_id: null, tax: 0 }],
  });
  const postedBillDb = postMove(db3, billId);
  const postedBill = read(postedBillDb, 'account.move', billId);
  assert.equal(postedBill.invoice_date_due, '2026-11-12', 'Posted bill stores invoice_date_due = invoice_date');
  const payableLine = postedBill.line_ids.find((l) => l.credit > 0);
  assert.ok(payableLine, 'Payable line must exist');
  assert.equal(payableLine.date_maturity, '2026-11-12', 'Payable line date_maturity equals invoice_date_due');
});

test('3. Line taxes by document type: domain filters taxes and server-side validation rejects wrong-use tax', () => {
  const db = seed();
  const taxIdField = models['account.move'].fields.invoice_line_ids.fields.tax_id;
  assert.ok(typeof taxIdField.domain === 'function', 'tax_id must define a domain function');

  // Customer invoice line: offers only active sale taxes of document company
  const saleLine = { move_type: 'out_invoice', company_id: 1 };
  const taxes = db.records['account.tax'];
  const saleFiltered = taxes.filter((t) => taxIdField.domain(t, saleLine, db));
  assert.ok(saleFiltered.length > 0, 'Should find sale taxes');
  assert.ok(saleFiltered.every((t) => t.type_tax_use === 'sale' && t.active !== false), 'Only active sale taxes for sales docs');

  // Vendor bill line: offers only active purchase taxes of document company
  const purchaseLine = { move_type: 'in_invoice', company_id: 1 };
  const purchaseFiltered = taxes.filter((t) => taxIdField.domain(t, purchaseLine, db));
  assert.ok(purchaseFiltered.length > 0, 'Should find purchase taxes');
  assert.ok(purchaseFiltered.every((t) => t.type_tax_use === 'purchase' && t.active !== false), 'Only active purchase taxes for purchase docs');

  // Fallback to currentCompany(db) when line.company_id is missing
  const co2Tax = createCompany(db, { name: 'Tax Co2' });
  const dbWithCurrentCo2 = { ...co2Tax.db, settings: { ...co2Tax.db.settings, current_company_id: co2Tax.id } };
  const lineNoCo = { move_type: 'out_invoice' };
  const co2SaleTax = create(dbWithCurrentCo2, 'account.tax', { name: 'Co2 Sale Tax', amount: 15, type_tax_use: 'sale', company_id: co2Tax.id });
  const taxesCo2 = co2SaleTax.db.records['account.tax'];
  const fallbackFiltered = taxesCo2.filter((t) => taxIdField.domain(t, lineNoCo, co2SaleTax.db));
  assert.ok(fallbackFiltered.some((t) => t.id === co2SaleTax.id), 'Uses currentCompany(db) when line.company_id is null');
  assert.ok(fallbackFiltered.every((t) => !t.company_id || t.company_id === co2Tax.id), 'Filters to currentCompany(db)');

  // Server-side validation: reject wrong-use tax before writing
  const purchaseTax = taxes.find((t) => t.type_tax_use === 'purchase');
  const saleTax = taxes.find((t) => t.type_tax_use === 'sale');

  // Customer invoice with purchase tax must be rejected
  assert.throws(
    () => {
      create(db, 'account.move', {
        move_type: 'out_invoice',
        partner_id: 1,
        invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax_id: purchaseTax.id }],
      });
    },
    /tax/i,
    'Server validation rejects purchase tax on customer invoice',
  );

  // Vendor bill with sale tax must be rejected
  assert.throws(
    () => {
      create(db, 'account.move', {
        move_type: 'in_invoice',
        partner_id: 1,
        invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax_id: saleTax.id }],
      });
    },
    /tax/i,
    'Server validation rejects sale tax on vendor bill',
  );
});

test('4. Product fills the label: fills name from product name when empty, without overwriting typed label', () => {
  let db = seed();
  const { db: dbWithProd, id: prodId } = create(db, 'product', {
    name: 'Desk Chair',
    description: 'Internal notes only - must not be used as label',
    list_price: 150,
    cost: 80,
  });
  db = dbWithProd;

  const lineField = models['account.move'].fields.invoice_line_ids;

  // On sales invoice: empty name is filled with product name
  const saleLine = lineField.onchange({ product_id: prodId, name: '' }, 'product_id', db, { move_type: 'out_invoice' });
  assert.equal(saleLine.name, 'Desk Chair', 'Sales line fills name with product name');

  // On purchase bill: empty name is filled with product name
  const billLine = lineField.onchange({ product_id: prodId, name: '' }, 'product_id', db, { move_type: 'in_invoice' });
  assert.equal(billLine.name, 'Desk Chair', 'Purchase line fills name with product name');

  // If user already typed a label, it is NOT overwritten
  const preservedLine = lineField.onchange({ product_id: prodId, name: 'Custom User Label' }, 'product_id', db, { move_type: 'out_invoice' });
  assert.equal(preservedLine.name, 'Custom User Label', 'Typed label is preserved');
});

test('4c. Product fills the line account from its configured income/expense account, and posting uses that same account', () => {
  let db = seed();
  const income = create(db, 'account.account', { code: '499901', name: 'Product Test Income', account_type: 'income' });
  db = income.db;
  const expense = create(db, 'account.account', { code: '699901', name: 'Product Test Expense', account_type: 'expense' });
  db = expense.db;
  const product = create(db, 'product', {
    name: 'Accounted Service',
    type: 'service',
    list_price: 150,
    cost: 90,
    property_account_income_id: income.id,
    property_account_expense_id: expense.id,
  });
  db = product.db;

  const lineField = models['account.move'].fields.invoice_line_ids;
  const baseLine = { product_id: product.id, qty: 1, price_unit: 100, discount: 0, tax_id: null, tax: 0 };

  const billLine = lineField.onchange(baseLine, 'product_id', db, { move_type: 'in_invoice', company_id: 1 });
  assert.equal(billLine.account_id, expense.id, 'Vendor bill line shows the product expense account');

  const bill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-04-01',
    invoice_line_ids: [billLine],
  });
  const postedBill = read(postMove(bill.db, bill.id), 'account.move', bill.id);
  const postedBillLine = postedBill.line_ids.find((l) => (l.invoice_sources ?? []).some((source) => source.index === 0));
  assert.equal(postedBillLine?.account_id, billLine.account_id, 'Posted bill uses the account shown on the line');

  const invoiceLine = lineField.onchange(baseLine, 'product_id', db, { move_type: 'out_invoice', company_id: 1 });
  assert.equal(invoiceLine.account_id, income.id, 'Customer invoice line shows the product income account');

  const invoice = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-04-02',
    invoice_line_ids: [invoiceLine],
  });
  const postedInvoice = read(postMove(invoice.db, invoice.id), 'account.move', invoice.id);
  const postedInvoiceLine = postedInvoice.line_ids.find((l) => (l.invoice_sources ?? []).some((source) => source.index === 0));
  assert.equal(postedInvoiceLine?.account_id, invoiceLine.account_id, 'Posted invoice uses the account shown on the line');

  const cleared = lineField.onchange({ ...billLine, product_id: null, account_id: expense.id }, 'product_id', db, { move_type: 'in_invoice', company_id: 1 });
  assert.equal(cleared.account_id, expense.id, 'Clearing the product keeps a manually chosen account');
});

test('4d. Product account preview shows the original account for deferred lines and never throws while the document is incomplete', () => {
  let db = seed();
  const deferredExpense = create(db, 'account.account', { code: '132900', name: 'Test Deferred Expense', account_type: 'asset_current', company_id: 1 });
  db = write(deferredExpense.db, 'res.company', 1, { deferred_expense_account_id: deferredExpense.id });

  // A product expense account that is itself marked deferred.
  const deferredAccountExpense = create(db, 'account.account', {
    code: '699911', name: 'Deferred Expense Product Account', account_type: 'expense', company_id: 1, is_deferred: true,
  });
  db = deferredAccountExpense.db;
  const deferredProduct = create(db, 'product', {
    name: 'Deferred Service', type: 'service', list_price: 100, cost: 100,
    property_account_expense_id: deferredAccountExpense.id,
  });
  db = deferredProduct.db;

  const lineField = models['account.move'].fields.invoice_line_ids;
  const baseLine = (productId, extra = {}) => ({ product_id: productId, qty: 1, price_unit: 100, discount: 0, tax_id: null, tax: 0, ...extra });

  // Picking the product shows the original expense account, not the company deferred account, and does not throw.
  const productLine = lineField.onchange(baseLine(deferredProduct.id), 'product_id', db, { move_type: 'in_invoice', company_id: 1 });
  assert.equal(productLine.account_id, deferredAccountExpense.id, 'Product preview keeps the original deferred expense account');
  assert.notEqual(productLine.account_id, deferredExpense.id, 'Product preview does not show the company deferred account');

  // Posting still enforces the deferred dates for that account.
  const missingDates = create(db, 'account.move', {
    move_type: 'in_invoice', partner_id: 1, invoice_date: '2026-05-01', invoice_line_ids: [productLine],
  });
  assert.throws(() => postMove(missingDates.db, missingDates.id), /Set valid deferred start and end dates/, 'Posting still reports missing deferred dates');

  // Deferred dates on the line: both the preview and bill line keep the original account, while the deferral entry routes to the deferred account.
  const datedExpense = create(db, 'account.account', { code: '699912', name: 'Dated Expense Account', account_type: 'expense', company_id: 1 });
  db = datedExpense.db;
  const datedProduct = create(db, 'product', {
    name: 'Dated Service', type: 'service', list_price: 100, cost: 100,
    property_account_expense_id: datedExpense.id,
  });
  db = datedProduct.db;

  const datedLine = lineField.onchange(
    baseLine(datedProduct.id, { deferred_start_date: '2026-01-01', deferred_end_date: '2026-12-31' }),
    'product_id', db, { move_type: 'in_invoice', company_id: 1 },
  );
  assert.equal(datedLine.account_id, datedExpense.id, 'Deferred-dated line keeps the original expense account');
  assert.equal(
    invoiceLineAccount(db, { move_type: 'in_invoice', company_id: 1 }, datedLine),
    datedExpense.id,
    'Posting keeps the original expense account on the bill line',
  );
  assert.equal(
    invoiceLineAccountResult(db, { move_type: 'in_invoice', company_id: 1 }, datedLine).deferredAccount,
    deferredExpense.id,
    'Deferral account resolution still selects the company deferred expense account',
  );

  // Product without accounts on a journal without a default account: the preview leaves the line account untouched.
  const emptyProduct = create(db, 'product', { name: 'Unconfigured Service', type: 'service', list_price: 10, cost: 10 });
  db = emptyProduct.db;
  // A journal can reach purchase type without a default account (e.g. changing the type of an existing journal).
  const noDefaultJournal = create(db, 'account.journal', {
    name: 'No Default Bills', code: 'NODEFBILL', type: 'general', company_id: 1,
    invoice_sequence_prefix: 'NODEF/', invoice_sequence_next_number: 1,
  });
  db = write(noDefaultJournal.db, 'account.journal', noDefaultJournal.id, { type: 'purchase' });
  const untouched = lineField.onchange(
    { ...baseLine(emptyProduct.id), account_id: datedExpense.id },
    'product_id', db, { move_type: 'in_invoice', company_id: 1, journal_id: noDefaultJournal.id },
  );
  assert.equal(untouched.account_id, datedExpense.id, 'Unresolved product leaves the manually chosen account untouched');

  // Posting keeps the exact journal-default message.
  const noDefaultMove = create(db, 'account.move', {
    move_type: 'in_invoice', partner_id: 1, invoice_date: '2026-05-02', journal_id: noDefaultJournal.id,
    invoice_line_ids: [{ product_id: emptyProduct.id, qty: 1, price_unit: 50, tax_id: null, tax: 0 }],
  });
  assert.throws(
    () => postMove(noDefaultMove.db, noDefaultMove.id),
    /Journal "No Default Bills" has no default account configured for this company/,
    'Posting still reports the missing journal default',
  );

  // No journal resolves at all: the preview succeeds and leaves the line account untouched.
  const branch = create(db, 'res.company', { name: 'No Journal Co', currency_id: read(db, 'res.company', 1).currency_id });
  db = branch.db;
  const noJournal = lineField.onchange(
    { ...baseLine(emptyProduct.id), account_id: datedExpense.id },
    'product_id', db, { move_type: 'in_invoice', company_id: branch.id },
  );
  assert.equal(noJournal.account_id, datedExpense.id, 'Missing journal leaves the manually chosen account untouched');
});

test('4b. Tax-use validation: legacy posted invoice with purchase tax can be paid and reset to draft; adding/changing wrong-use tax is rejected', () => {
  let db = seed();
  const purchTax = db.records['account.tax'].find((t) => t.type_tax_use === 'purchase');
  const saleTax = db.records['account.tax'].find((t) => t.type_tax_use === 'sale');

  // Build legacy posted invoice by posting valid invoice then simulating legacy stored line with purchase tax
  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-01-01',
    invoice_line_ids: [{ line_id: 'leg-line-1', product_id: 1, qty: 1, price_unit: 100, tax_id: saleTax.id }],
  });
  db = postMove(inv.db, inv.id);
  db = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === inv.id ? {
        ...m,
        invoice_line_ids: [{
          ...m.invoice_line_ids[0],
          tax_id: purchTax.id,
          tax_ids: [purchTax.id],
          tax_breakdown: [{ tax_id: purchTax.id }],
        }],
      } : m)),
    },
  };
  const legacyInv = read(db, 'account.move', inv.id);

  // 1. Register payment on legacy invoice succeeds without throwing tax-use validation
  const regBtn = models['account.move'].form.buttons.find((b) => b.label === 'Register Payment');
  const payResult = regBtn.run(db, legacyInv, {
    amount: '114',
    date: '2026-01-05',
    journal_id: 3,
  });
  assert.ok(payResult.db, 'Payment on legacy invoice with purchase tax succeeds');

  // Verify legacy payment diff can be synced via diffDb + applyDiff
  const payDiff = diffDb(db, payResult.db);
  assert.doesNotThrow(() => applyDiff(db, payDiff, { author: 'test', isAdmin: true }), 'Syncing payment on legacy invoice with purchase tax succeeds');

  // 2. Reset to draft succeeds
  const resetBtn = models['account.move'].form.buttons.find((b) => b.label === 'Reset to Draft');
  const resetDb = resetBtn.run(db, legacyInv).db;
  assert.equal(read(resetDb, 'account.move', legacyInv.id).state, 'draft', 'Reset to draft on legacy invoice succeeds');

  // Verify legacy reset diff can be synced via diffDb + applyDiff
  const resetDiff = diffDb(db, resetDb);
  assert.doesNotThrow(() => applyDiff(db, resetDiff, { author: 'test', isAdmin: true }), 'Syncing reset to draft on legacy invoice with purchase tax succeeds');

  // 3. Adding a new line with wrong-use tax via ORM write is rejected (tax_id, tax_ids, and tax_breakdown)
  assert.throws(
    () => {
      write(resetDb, 'account.move', legacyInv.id, {
        invoice_line_ids: [
          ...legacyInv.invoice_line_ids,
          { line_id: 'new-line-2', product_id: 1, qty: 1, price_unit: 50, tax_id: purchTax.id },
        ],
      });
    },
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  assert.throws(
    () => {
      write(resetDb, 'account.move', legacyInv.id, {
        invoice_line_ids: [
          ...legacyInv.invoice_line_ids,
          { line_id: 'new-line-multi', product_id: 1, qty: 1, price_unit: 50, tax_ids: [purchTax.id] },
        ],
      });
    },
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  assert.throws(
    () => {
      write(resetDb, 'account.move', legacyInv.id, {
        invoice_line_ids: [
          ...legacyInv.invoice_line_ids,
          { line_id: 'new-line-bd', product_id: 1, qty: 1, price_unit: 50, tax_breakdown: [{ tax_id: purchTax.id }] },
        ],
      });
    },
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  // 4. Changing an existing line's tax to a wrong-use tax via ORM write is rejected
  const { db: dbValid, id: validId } = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_line_ids: [{ line_id: 'val-line-1', product_id: 1, qty: 1, price_unit: 100, tax_id: saleTax.id, tax_ids: [saleTax.id] }],
  });

  // via tax_id
  assert.throws(
    () => {
      write(dbValid, 'account.move', validId, {
        invoice_line_ids: [{ line_id: 'val-line-1', product_id: 1, qty: 1, price_unit: 100, tax_id: purchTax.id }],
      });
    },
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  // via tax_ids
  assert.throws(
    () => {
      write(dbValid, 'account.move', validId, {
        invoice_line_ids: [{ line_id: 'val-line-1', product_id: 1, qty: 1, price_unit: 100, tax_ids: [saleTax.id, purchTax.id] }],
      });
    },
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  // via tax_breakdown
  assert.throws(
    () => {
      write(dbValid, 'account.move', validId, {
        invoice_line_ids: [{ line_id: 'val-line-1', product_id: 1, qty: 1, price_unit: 100, tax_breakdown: [{ tax_id: purchTax.id }] }],
      });
    },
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  // 5. diffDb + applyDiff rejects wrong-use tax (via tax_ids and tax_breakdown)
  const mutatedDbTaxIds = {
    ...dbValid,
    records: {
      ...dbValid.records,
      'account.move': dbValid.records['account.move'].map((m) => (m.id === validId ? {
        ...m,
        invoice_line_ids: [{ line_id: 'val-line-1', product_id: 1, qty: 1, price_unit: 100, tax_ids: [purchTax.id] }],
      } : m)),
    },
  };
  assert.throws(
    () => applyDiff(dbValid, diffDb(dbValid, mutatedDbTaxIds), { author: 'test', isAdmin: true }),
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  const mutatedDbBreakdown = {
    ...dbValid,
    records: {
      ...dbValid.records,
      'account.move': dbValid.records['account.move'].map((m) => (m.id === validId ? {
        ...m,
        invoice_line_ids: [{ line_id: 'val-line-1', product_id: 1, qty: 1, price_unit: 100, tax_breakdown: [{ tax_id: purchTax.id }] }],
      } : m)),
    },
  };
  assert.throws(
    () => applyDiff(dbValid, diffDb(dbValid, mutatedDbBreakdown), { author: 'test', isAdmin: true }),
    /Customer invoices and credit notes only accept sale taxes/i,
  );

  // 6. Vendor bill checks: rejects sale taxes via tax_ids and tax_breakdown; legacy bills stay payable and resettable
  const { db: dbBill, id: billId } = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-01-01',
    invoice_line_ids: [{ line_id: 'bill-line-1', product_id: 1, qty: 1, price_unit: 100, tax_id: purchTax.id }],
  });
  // via tax_ids
  assert.throws(
    () => write(dbBill, 'account.move', billId, {
      invoice_line_ids: [{ line_id: 'bill-line-1', product_id: 1, qty: 1, price_unit: 100, tax_ids: [saleTax.id] }],
    }),
    /Vendor bills and refunds only accept purchase taxes/i,
  );
  // via tax_breakdown
  assert.throws(
    () => write(dbBill, 'account.move', billId, {
      invoice_line_ids: [{ line_id: 'bill-line-1', product_id: 1, qty: 1, price_unit: 100, tax_breakdown: [{ tax_id: saleTax.id }] }],
    }),
    /Vendor bills and refunds only accept purchase taxes/i,
  );
  // via diffDb + applyDiff
  const mutatedBillDb = {
    ...dbBill,
    records: {
      ...dbBill.records,
      'account.move': dbBill.records['account.move'].map((m) => (m.id === billId ? {
        ...m,
        invoice_line_ids: [{ line_id: 'bill-line-1', product_id: 1, qty: 1, price_unit: 100, tax_ids: [saleTax.id] }],
      } : m)),
    },
  };
  assert.throws(
    () => applyDiff(dbBill, diffDb(dbBill, mutatedBillDb), { author: 'test', isAdmin: true }),
    /Vendor bills and refunds only accept purchase taxes/i,
  );

  // Legacy vendor bill with sale taxes on tax_ids / tax_breakdown can still be paid and reset
  const postedBillDb = postMove(dbBill, billId);
  const legacyBillDb = {
    ...postedBillDb,
    records: {
      ...postedBillDb.records,
      'account.move': postedBillDb.records['account.move'].map((m) => (m.id === billId ? {
        ...m,
        invoice_line_ids: [{
          ...m.invoice_line_ids[0],
          tax_id: saleTax.id,
          tax_ids: [saleTax.id],
          tax_breakdown: [{ tax_id: saleTax.id }],
        }],
      } : m)),
    },
  };
  const legacyBill = read(legacyBillDb, 'account.move', billId);
  const billPayResult = regBtn.run(legacyBillDb, legacyBill, {
    amount: '114',
    date: '2026-01-05',
    journal_id: 3,
  });
  assert.ok(billPayResult.db, 'Payment on legacy bill with sale tax succeeds');
  assert.doesNotThrow(() => applyDiff(legacyBillDb, diffDb(legacyBillDb, billPayResult.db), { author: 'test', isAdmin: true }), 'Syncing payment on legacy bill succeeds');
  const billResetDb = resetBtn.run(legacyBillDb, legacyBill).db;
  assert.equal(read(billResetDb, 'account.move', legacyBill.id).state, 'draft', 'Reset to draft on legacy bill succeeds');
  assert.doesNotThrow(() => applyDiff(legacyBillDb, diffDb(legacyBillDb, billResetDb), { author: 'test', isAdmin: true }), 'Syncing reset on legacy bill succeeds');
});

test('5. Readonly due date row: in readonly mode renders both populated fields without "or"; edit mode unchanged', async () => {
  let db = seed();
  const termRes = create(db, 'account.payment.term', {
    name: '30 Days Net',
    line_ids: [{ value: 100, value_type: 'balance', nb_days: 30, delay_type: 'days_after' }],
  });
  db = termRes.db;
  const term = read(db, 'account.payment.term', termRes.id);

  // Create a posted invoice without due date or payment term
  const { db: dbWithInv, id: invNoDueId } = create(db, 'account.move', {
    name: 'INV/2026/00001',
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-11-01',
    invoice_date_due: null,
    invoice_payment_term_id: null,
    company_id: 1,
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax_id: null, tax: 0 }],
  });
  const postedDb = postMove(dbWithInv, invNoDueId);
  const dbWithoutDue = {
    ...postedDb,
    records: {
      ...postedDb.records,
      'account.move': postedDb.records['account.move'].map((m) => (m.id === invNoDueId ? { ...m, invoice_date_due: null, invoice_payment_term_id: null } : m)),
    },
  };
  await commit(dbWithoutDue);

  const html = renderToStaticMarkup(
    React.createElement(FormView, {
      id: invNoDueId,
      leaf: { model: 'account.move', defaults: { move_type: 'out_invoice' }, label: 'Invoices' },
      params: new URLSearchParams(),
    }),
  );

  // 1. Posted invoice without due date or term: no stray "or"
  assert.doesNotMatch(html, /<span class="field-join"[^>]*>\s*or\s*<\/span>/, 'No "or" separator on posted invoice without due date');

  // 2. Posted invoice with due date only: shows due date, does not show term, no "or"
  const dbWithDueOnly = {
    ...postedDb,
    records: {
      ...postedDb.records,
      'account.move': postedDb.records['account.move'].map((m) => (m.id === invNoDueId ? { ...m, invoice_date_due: '2026-11-25', invoice_payment_term_id: null } : m)),
    },
  };
  await commit(dbWithDueOnly);
  const htmlWithDueOnly = renderToStaticMarkup(
    React.createElement(FormView, {
      id: invNoDueId,
      leaf: { model: 'account.move', defaults: { move_type: 'out_invoice' }, label: 'Invoices' },
      params: new URLSearchParams(),
    }),
  );
  assert.doesNotMatch(htmlWithDueOnly, /<span class="field-join"[^>]*>\s*or\s*<\/span>/, 'No "or" separator when only due date is present');
  assert.match(htmlWithDueOnly, /Nov 25, 2026|2026-11-25|11\/25\/2026/, 'Shows due date in readonly mode');
  assert.doesNotMatch(htmlWithDueOnly, /30 Days Net/, 'Does not show empty payment term in readonly mode');

  // 3. Posted invoice with BOTH due date and payment term: shows BOTH and no "or"
  const dbWithBoth = {
    ...postedDb,
    records: {
      ...postedDb.records,
      'account.move': postedDb.records['account.move'].map((m) => (m.id === invNoDueId ? { ...m, invoice_date_due: '2026-11-25', invoice_payment_term_id: term.id } : m)),
    },
  };
  await commit(dbWithBoth);
  const htmlWithBoth = renderToStaticMarkup(
    React.createElement(FormView, {
      id: invNoDueId,
      leaf: { model: 'account.move', defaults: { move_type: 'out_invoice' }, label: 'Invoices' },
      params: new URLSearchParams(),
    }),
  );
  assert.doesNotMatch(htmlWithBoth, /<span class="field-join"[^>]*>\s*or\s*<\/span>/, 'No "or" separator when both due date and term are present');
  assert.match(htmlWithBoth, /Nov 25, 2026|2026-11-25|11\/25\/2026/, 'Shows due date when both are present');
  assert.match(htmlWithBoth, /30 Days Net/, 'Shows payment term name when both are present');

  // 4. Draft invoice in edit mode: renders BOTH fields AND the "or" separator
  const { db: dbDraft, id: draftInvId } = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-11-01',
    company_id: 1,
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax_id: null, tax: 0 }],
  });
  await commit(dbDraft);
  const htmlDraft = renderToStaticMarkup(
    React.createElement(FormView, {
      id: draftInvId,
      leaf: { model: 'account.move', defaults: { move_type: 'out_invoice' }, label: 'Invoices' },
      params: new URLSearchParams(),
    }),
  );
  assert.match(htmlDraft, /<span class="field-join"[^>]*>\s*or\s*<\/span>/, 'Edit mode renders "or" separator between fields');
});

test('6. Register Payment dialog: default payment journal and memo stored on payment', () => {
  const db = seed();
  const moveModel = models['account.move'];
  const regBtn = moveModel.form.buttons.find((b) => b.label === 'Register Payment');
  assert.ok(regBtn, 'Register Payment button must exist');

  const invoice = {
    id: 99,
    name: 'INV/2026/00099',
    move_type: 'out_invoice',
    partner_id: 1,
    company_id: 1,
    payment_reference: 'REF-INV-99',
    amount_residual: 500,
    amount_total: 500,
    state: 'posted',
  };

  const wiz = regBtn.wizard(db, invoice);
  assert.ok(wiz, 'Wizard definition returned');

  // Payment Journal default: unique default payment journal of the company
  const defaultBank = db.records['account.journal'].find((j) => j.default_for_payments === true && (j.company_id ?? 1) === 1);
  const journalField = wiz.fields.find((f) => f.name === 'journal_id');
  assert.equal(journalField.default, defaultBank.id, 'Payment Journal defaults to unique default payment journal');

  // Memo field: exists and defaults to payment_reference
  const memoField = wiz.fields.find((f) => f.name === 'memo');
  assert.ok(memoField, 'Memo field must exist in Register Payment wizard');
  assert.equal(memoField.default, 'REF-INV-99', 'Memo defaults to payment_reference');

  // If no payment_reference, defaults to invoice name
  const invoiceNoRef = { ...invoice, payment_reference: '' };
  const wizNoRef = regBtn.wizard(db, invoiceNoRef);
  const memoFieldNoRef = wizNoRef.fields.find((f) => f.name === 'memo');
  assert.equal(memoFieldNoRef.default, 'INV/2026/00099', 'Memo defaults to name when no payment_reference');

  // Registering payment writes the memo to created account.payment
  const { db: dbWithInv, id: newInvId } = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-11-01',
    payment_reference: 'CUST-PAY-REF-123',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 200, tax_id: null, tax: 0 }],
  });
  const postedDb = postMove(dbWithInv, newInvId);
  const postedInvoice = read(postedDb, 'account.move', newInvId);

  const payResult = regBtn.run(postedDb, postedInvoice, {
    amount: '200',
    date: '2026-11-05',
    journal_id: defaultBank.id,
    memo: 'Custom Check Memo #456',
  });

  const createdPayment = (payResult.db.records['account.payment'] ?? []).find((p) => p.invoice_id === newInvId);
  assert.ok(createdPayment, 'Payment was created');
  assert.equal(createdPayment.memo, 'Custom Check Memo #456', 'Custom memo is written to created payment');

  // Invoice in a company with no default payment journal: wizard fields build, journal default is null, run without journal still throws 'Select a payment journal'
  const noDefaultCo = createCompany(db, { ...invoiceJournalDefaults(db), name: 'No Default Co' });
  let noDefaultDb = noDefaultCo.db;
  for (const j of search(noDefaultDb, 'account.journal').filter((r) => r.company_id === noDefaultCo.id && r.default_for_payments)) {
    noDefaultDb = write(noDefaultDb, 'account.journal', j.id, { default_for_payments: false });
  }
  const { db: dbCo2, id: co2InvId } = create(noDefaultDb, 'account.move', {
    move_type: 'out_invoice',
    company_id: noDefaultCo.id,
    partner_id: 1,
    invoice_date: '2026-11-01',
    invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100, tax_id: null, tax: 0 }],
  });
  const postedCo2Db = postMove(dbCo2, co2InvId);
  const postedCo2Inv = read(postedCo2Db, 'account.move', co2InvId);
  const wizNoDefault = regBtn.wizard(postedCo2Db, postedCo2Inv);
  assert.ok(wizNoDefault, 'Wizard builds for company with no default payment journal');
  const journalFieldNoDefault = wizNoDefault.fields.find((f) => f.name === 'journal_id');
  assert.equal(journalFieldNoDefault.default, null, 'Journal default is null when company has no default payment journal');
  assert.throws(() => regBtn.run(postedCo2Db, postedCo2Inv, { amount: '100', date: '2026-11-05' }), /Select a payment journal/);
});

test('7. Vendors > Checks report shows styled empty-state message when no checks exist', async () => {
  let db = seed();
  // Clear any checks / payments to ensure empty
  db = {
    ...db,
    records: {
      ...db.records,
      'account.payment': [],
      'account.batch.payment': [],
    },
  };
  await commit(db);

  const html = renderToStaticMarkup(
    React.createElement(Checks),
  );

  assert.match(html, /<td colSpan="6" class="empty">/, 'Table includes empty-state cell spanning all 6 columns');
  assert.match(html, /No checks yet/, 'Displays "No checks yet" text');

  // Verify Arabic translation exists in i18n
  const storage = new Map([['mizan-lang', 'ar']]);
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  try {
    const { t: tAr } = await import(`./i18n.js?ar-checks=${Date.now()}`);
    assert.equal(tAr('No checks yet.'), 'لا توجد شيكات بعد.');
    assert.equal(tAr('Customer invoices and credit notes only accept sale taxes'), 'فواتير العملاء وإشعارات الدائن تقبل ضرائب المبيعات فقط');
    assert.equal(tAr('Vendor bills and refunds only accept purchase taxes'), 'فواتير الموردين وإشعارات الاسترداد تقبل ضرائب المشتريات فقط');
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('8. Changing invoice date onchange: empty follows, equal follows, typed kept, payment term wins', () => {
  let db = seed();
  const termRes = create(db, 'account.payment.term', {
    name: 'Net 15',
    line_ids: [{ value: 100, value_type: 'percent', nb_days: 15, delay_type: 'days_after' }],
  });
  db = termRes.db;
  const term15 = read(db, 'account.payment.term', termRes.id);

  // 1. Empty due date follows new invoice date
  const resEmpty = models['account.move'].onchange(
    { invoice_date: '2026-11-15', invoice_date_due: null, invoice_payment_term_id: null },
    'invoice_date',
    db,
    { previous: { invoice_date: '2026-11-01', invoice_date_due: null } },
  );
  assert.equal(resEmpty.invoice_date_due, '2026-11-15', 'Empty due date follows new invoice date');

  // 2. Due date equal to old invoice date follows new invoice date
  const resEqual = models['account.move'].onchange(
    { invoice_date: '2026-11-15', invoice_date_due: '2026-11-01', invoice_payment_term_id: null },
    'invoice_date',
    db,
    { previous: { invoice_date: '2026-11-01', invoice_date_due: '2026-11-01' } },
  );
  assert.equal(resEqual.invoice_date_due, '2026-11-15', 'Due date equal to old invoice date follows new invoice date');

  // Also verify through changeFormValue
  const baseEqual = { invoice_date: '2026-11-01', invoice_date_due: '2026-11-01', invoice_payment_term_id: null };
  const formEqual = changeFormValue('account.move', baseEqual, {}, 'invoice_date', '2026-11-15', db);
  assert.equal(formEqual.invoice_date_due, '2026-11-15', 'changeFormValue follows when due date was equal to old invoice date');

  // 3. Typed different due date is kept
  const resTyped = models['account.move'].onchange(
    { invoice_date: '2026-11-15', invoice_date_due: '2026-11-25', invoice_payment_term_id: null },
    'invoice_date',
    db,
    { previous: { invoice_date: '2026-11-01', invoice_date_due: '2026-11-25' } },
  );
  assert.equal(resTyped.invoice_date_due, undefined, 'Typed different due date is not overwritten by onchange');

  // Also verify through changeFormValue
  const baseTyped = { invoice_date: '2026-11-01', invoice_date_due: '2026-11-25', invoice_payment_term_id: null };
  const formTyped = changeFormValue('account.move', baseTyped, {}, 'invoice_date', '2026-11-15', db);
  assert.equal(formTyped.invoice_date, '2026-11-15');
  assert.equal(formTyped.invoice_date_due, undefined, 'changeFormValue preserves typed different due date');

  // 4. With a payment term, the term still wins
  const resTerm = models['account.move'].onchange(
    { invoice_date: '2026-11-15', invoice_date_due: '2026-11-25', invoice_payment_term_id: term15.id },
    'invoice_date',
    db,
    { previous: { invoice_date: '2026-11-01', invoice_date_due: '2026-11-25' } },
  );
  assert.equal(resTerm.invoice_date_due, '2026-11-30', 'Payment term wins over existing due date');
});

function addCompanyInvoiceJournals(db, companyId, codePrefix = `C${companyId}`) {
  let next = db;
  let income = search(next, 'account.account').find((a) => a.company_id === companyId && a.account_type === 'income');
  if (!income) {
    const res = create(next, 'account.account', { code: `40${companyId}000`, name: `Income ${companyId}`, account_type: 'income', company_id: companyId });
    next = res.db;
    income = read(next, 'account.account', res.id);
  }
  let expense = search(next, 'account.account').find((a) => a.company_id === companyId && a.account_type === 'expense');
  if (!expense) {
    const res = create(next, 'account.account', { code: `60${companyId}000`, name: `Expense ${companyId}`, account_type: 'expense', company_id: companyId });
    next = res.db;
    expense = read(next, 'account.account', res.id);
  }
  const saleRes = create(next, 'account.journal', { name: `Sales ${companyId}`, code: `${codePrefix}S`, invoice_sequence_prefix: `${codePrefix}S/`, invoice_sequence_next_number: 1, type: 'sale', company_id: companyId, default_account_id: income.id });
  const purchRes = create(saleRes.db, 'account.journal', { name: `Purchase ${companyId}`, code: `${codePrefix}P`, invoice_sequence_prefix: `${codePrefix}P/`, invoice_sequence_next_number: 1, type: 'purchase', company_id: companyId, default_account_id: expense.id });
  const genRes = create(purchRes.db, 'account.journal', { name: `Misc ${companyId}`, code: `${codePrefix}M`, invoice_sequence_prefix: `${codePrefix}M/`, invoice_sequence_next_number: 1, type: 'general', company_id: companyId });
  return write(genRes.db, 'res.company', companyId, {
    default_sale_journal_id: saleRes.id,
    default_purchase_journal_id: purchRes.id,
    default_general_journal_id: genRes.id,
    intercompany_journal_id: purchRes.id,
    account_sale_account_id: income.id,
    account_expense_account_id: expense.id,
  });
}

test('9. Inter-company bill due date: draft without onchange and stale due date both match posted invoice', () => {
  let db = seed();
  const co2Partner = create(db, 'res.partner', { name: 'IC Buyer Partner', customer: true, supplier: true, company_id: null });
  db = co2Partner.db;
  const co1Partner = create(db, 'res.partner', { name: 'Main Co Vendor Partner', supplier: true, company_id: null });
  db = co1Partner.db;
  db = write(db, 'res.company', 1, { partner_id: co1Partner.id });
  const buyer = createCompany(db, { name: 'IC Buyer Co', partner_id: co2Partner.id, intercompany_rule: 'invoice_bill' });
  db = addCompanyInvoiceJournals(buyer.db, buyer.id, 'ICB');
  const buyerExpense = search(db, 'account.account').find((a) => a.company_id === buyer.id && a.account_type === 'expense');

  const termRes = create(db, 'account.payment.term', {
    name: 'Net 30',
    line_ids: [{ value: 100, value_type: 'percent', nb_days: 30, delay_type: 'days_after' }],
  });
  db = termRes.db;
  const term30 = read(db, 'account.payment.term', termRes.id);

  const productRes = create(db, 'product', {
    name: 'IC Item',
    list_price: 100,
    cost: 60,
    supplier_tax_id: null,
    purchase_tax: null,
    property_account_expense_id: buyerExpense.id,
  });
  db = productRes.db;
  const product = read(db, 'product', productRes.id);

  // Case 1: Invoice created without onchange (no invoice_date_due)
  const { db: dbInv1, id: inv1Id } = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: co2Partner.id,
    invoice_date: '2026-03-01',
    invoice_payment_term_id: term30.id,
    invoice_line_ids: [{ product_id: product.id, name: product.name, qty: 1, price_unit: 100, discount: 0, tax: 0, tax_ids: [] }],
  });
  db = postMove(dbInv1, inv1Id);
  const postedInv1 = read(db, 'account.move', inv1Id);
  assert.equal(postedInv1.invoice_date_due, '2026-03-31', 'Posted invoice computed due date from term');
  const bill1 = read(db, 'account.move', postedInv1.intercompany_move_id);
  assert.ok(bill1, 'Intercompany bill was created');
  assert.equal(bill1.invoice_date_due, postedInv1.invoice_date_due, 'Intercompany bill has same due date as posted invoice');
  db = postMove(db, bill1.id);
  const postedBill1 = read(db, 'account.move', bill1.id);
  const payable1 = postedBill1.line_ids.find((l) => read(db, 'account.account', l.account_id)?.account_type === 'liability_payable');
  assert.equal(payable1.date_maturity, postedInv1.invoice_date_due, 'Intercompany bill payable line maturity equals posted invoice due date');

  // Case 2: Invoice created with a stale due date
  const { db: dbInv2, id: inv2Id } = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: co2Partner.id,
    invoice_date: '2026-04-01',
    invoice_payment_term_id: term30.id,
    invoice_date_due: '2026-04-05', // stale due date (term should compute 2026-05-01)
    invoice_line_ids: [{ product_id: product.id, name: product.name, qty: 1, price_unit: 100, discount: 0, tax: 0, tax_ids: [] }],
  });
  db = postMove(dbInv2, inv2Id);
  const postedInv2 = read(db, 'account.move', inv2Id);
  assert.equal(postedInv2.invoice_date_due, '2026-05-01', 'Posted invoice overwritten stale due date from term');
  const bill2 = read(db, 'account.move', postedInv2.intercompany_move_id);
  assert.ok(bill2, 'Intercompany bill was created');
  assert.equal(bill2.invoice_date_due, postedInv2.invoice_date_due, 'Intercompany bill has same due date as posted invoice');
  db = postMove(db, bill2.id);
  const postedBill2 = read(db, 'account.move', bill2.id);
  const payable2 = postedBill2.line_ids.find((l) => read(db, 'account.account', l.account_id)?.account_type === 'liability_payable');
  assert.equal(payable2.date_maturity, postedInv2.invoice_date_due, 'Intercompany bill payable line maturity equals posted invoice due date');
});

test('10. A fiscal position maps a product line account once, and posting uses exactly the account the line shows', () => {
  let db = seed();
  const source = create(db, 'account.account', { code: '499201', name: 'Chain Source Income', account_type: 'income' });
  db = source.db;
  const middle = create(db, 'account.account', { code: '499202', name: 'Chain Middle Income', account_type: 'income' });
  db = middle.db;
  const destination = create(db, 'account.account', { code: '499203', name: 'Chain Destination Income', account_type: 'income' });
  db = destination.db;
  const position = create(db, 'account.fiscal.position', {
    name: 'Chained mapping',
    account_ids: [
      { account_src_id: source.id, account_dest_id: middle.id },
      { account_src_id: middle.id, account_dest_id: destination.id },
    ],
  });
  db = position.db;
  const product = create(db, 'product', {
    name: 'Chained Service',
    type: 'service',
    list_price: 100,
    property_account_income_id: source.id,
  });
  db = product.db;

  const lineField = models['account.move'].fields.invoice_line_ids;
  const line = lineField.onchange(
    { product_id: product.id, qty: 1, price_unit: 100, discount: 0, tax_id: null, tax: 0 },
    'product_id',
    db,
    { move_type: 'out_invoice', company_id: 1, fiscal_position_id: position.id },
  );
  assert.equal(line.account_id, middle.id, 'The product account is mapped only once (A to B) when the line is filled');
  assert.notEqual(line.account_id, destination.id, 'The filled account is not mapped a second time (B to C)');

  const invoice = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-04-03',
    fiscal_position_id: position.id,
    invoice_line_ids: [line],
  });
  const posted = read(postMove(invoice.db, invoice.id), 'account.move', invoice.id);
  const postedLine = posted.line_ids.find((l) => (l.invoice_sources ?? []).some((source) => source.index === 0));
  assert.equal(postedLine?.account_id, line.account_id, 'The posted journal item uses the account the line shows');
  assert.equal(postedLine?.account_id, middle.id, 'Posting does not map the line account a second time');
});

test('11. Changing the fiscal position on a draft recomputes auto-filled line accounts and keeps a manual one', () => {
  let db = seed();
  const source = create(db, 'account.account', { code: '499211', name: 'Draft Source Income', account_type: 'income' });
  db = source.db;
  const mapped = create(db, 'account.account', { code: '499212', name: 'Draft Mapped Income', account_type: 'income' });
  db = mapped.db;
  const manual = create(db, 'account.account', { code: '499213', name: 'Draft Manual Income', account_type: 'income' });
  db = manual.db;
  const position = create(db, 'account.fiscal.position', {
    name: 'Draft mapping',
    account_ids: [{ account_src_id: source.id, account_dest_id: mapped.id }],
  });
  db = position.db;
  const product = create(db, 'product', {
    name: 'Draft Service',
    type: 'service',
    list_price: 100,
    property_account_income_id: source.id,
  });
  db = product.db;

  const lineField = models['account.move'].fields.invoice_line_ids;
  const auto = lineField.onchange(
    { product_id: product.id, qty: 1, price_unit: 100, discount: 0, tax_id: null, tax: 0 },
    'product_id',
    db,
    { move_type: 'out_invoice', company_id: 1 },
  );
  assert.equal(auto.account_id, source.id, 'Without a fiscal position the product line shows its own account');
  const chosen = { ...auto, account_id: manual.id, name: 'Manual account' };

  const created = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-04-04',
    invoice_line_ids: [auto, chosen],
  });
  db = created.db;
  const draft = read(db, 'account.move', created.id);

  const changed = changeFormValue('account.move', draft, {}, 'fiscal_position_id', position.id, db);
  assert.equal(changed.invoice_line_ids[0].account_id, mapped.id, 'The auto-filled account follows the new fiscal position');
  assert.equal(changed.invoice_line_ids[1].account_id, manual.id, 'The user-chosen account is preserved');

  db = write(db, 'account.move', created.id, changed);
  const posted = read(postMove(db, created.id), 'account.move', created.id);
  const postedAccounts = posted.line_ids.filter((l) => l.invoice_sources?.length).map((l) => l.account_id);
  assert.ok(postedAccounts.includes(mapped.id), 'Posting uses the recomputed auto-filled account');
  assert.ok(postedAccounts.includes(manual.id), 'Posting uses the preserved manual account');
});

function deferredAnalyticFixtures() {
  let db = seed();
  const deferredExpense = create(db, 'account.account', { code: '132900', name: 'Test Deferred Expense', account_type: 'asset_current', company_id: 1 });
  db = write(deferredExpense.db, 'res.company', 1, { deferred_expense_account_id: deferredExpense.id });

  const deferredAccountExpense = create(db, 'account.account', {
    code: '699911', name: 'Deferred Expense Product Account', account_type: 'expense', company_id: 1, is_deferred: true,
  });
  db = deferredAccountExpense.db;
  const product = create(db, 'product', {
    name: 'Deferred Analytic Service', type: 'service', list_price: 100, cost: 100,
    property_account_expense_id: deferredAccountExpense.id,
  });
  db = product.db;

  const plan = create(db, 'account.analytic.plan', { name: 'Deferred Cost Center' });
  db = plan.db;
  const analytic = create(db, 'account.analytic.account', { name: 'Deferred Allocation', code: 'DEF-CC', plan_id: plan.id });
  db = analytic.db;
  const otherAnalytic = create(db, 'account.analytic.account', { name: 'Other Allocation', code: 'OTHER-CC', plan_id: plan.id });
  db = otherAnalytic.db;
  // A rule on the unresolved product account proves the default no longer guesses from the raw line account.
  const wrongModel = create(db, 'account.analytic.distribution.model', {
    account_prefix: '6999',
    analytic_distribution: { [otherAnalytic.id]: 100 },
  });
  db = wrongModel.db;
  const deferredModel = create(db, 'account.analytic.distribution.model', {
    account_prefix: '1329',
    analytic_distribution: { [analytic.id]: 100 },
  });
  db = deferredModel.db;
  return {
    db,
    product,
    deferredExpense,
    deferredAccountExpense,
    analytic,
    otherAnalytic,
    move: { move_type: 'in_invoice', company_id: 1 },
    baseLine: { product_id: product.id, qty: 1, price_unit: 100, discount: 0, tax_id: null, tax: 0 },
  };
}

test('12. Deferred line drives analytic default once valid deferred dates are provided and carries it to deferral move', () => {
  const fixture = deferredAnalyticFixtures();
  let db = fixture.db;
  const lineField = models['account.move'].fields.invoice_line_ids;

  const productLine = lineField.onchange(fixture.baseLine, 'product_id', db, fixture.move);
  assert.equal(productLine.account_id, fixture.deferredAccountExpense.id, 'The product line shows its own expense account');
  assert.deepEqual(productLine.analytic_distribution, {}, 'No analytic default is taken while deferred dates are incomplete');

  const started = lineField.onchange({ ...productLine, deferred_start_date: '2026-01-01' }, 'deferred_start_date', db, fixture.move);
  assert.deepEqual(started.analytic_distribution, {}, 'A single deferred date still leaves the deferred schedule incomplete');

  const ended = lineField.onchange({ ...started, deferred_end_date: '2026-12-31' }, 'deferred_end_date', db, fixture.move);
  assert.deepEqual(ended.analytic_distribution, { [fixture.otherAnalytic.id]: 100 }, 'Completed dates apply the resolved expense account prefix rule');

  const bill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-05-03',
    invoice_line_ids: [ended],
  });
  const postedDb = postMove(bill.db, bill.id);
  const posted = read(postedDb, 'account.move', bill.id);
  const postedLine = posted.line_ids.find((l) => (l.invoice_sources ?? []).some((source) => source.index === 0));
  assert.equal(postedLine?.account_id, fixture.deferredAccountExpense.id, 'Bill line keeps the expense account');
  const sched = search(postedDb, 'account.deferral').find((d) => d.source_move_id === bill.id);
  assert.equal(sched?.deferred_account_id, fixture.deferredExpense.id, 'Schedule uses the company deferred expense account');
  const deferralMove = read(postedDb, 'account.move', sched.deferral_move_id);
  const recMoveLine = deferralMove.line_ids.find((l) => l.account_id === fixture.deferredAccountExpense.id);
  assert.deepEqual(recMoveLine?.analytic_distribution, { [fixture.otherAnalytic.id]: 100 }, 'Initial deferral entry carries analytic distribution on the expense line');
});

test('13. A user-chosen analytic distribution survives entering the deferred dates', () => {
  const fixture = deferredAnalyticFixtures();
  const db = fixture.db;
  const lineField = models['account.move'].fields.invoice_line_ids;

  const productLine = lineField.onchange(fixture.baseLine, 'product_id', db, fixture.move);
  const chosen = { ...productLine, analytic_distribution: { [fixture.otherAnalytic.id]: 100 } };
  const started = lineField.onchange({ ...chosen, deferred_start_date: '2026-01-01' }, 'deferred_start_date', db, fixture.move);
  assert.deepEqual(started.analytic_distribution, { [fixture.otherAnalytic.id]: 100 }, 'Entering the start date keeps the chosen distribution');

  const ended = lineField.onchange({ ...started, deferred_end_date: '2026-12-31' }, 'deferred_end_date', db, fixture.move);
  assert.deepEqual(ended.analytic_distribution, { [fixture.otherAnalytic.id]: 100 }, 'Entering the end date keeps the chosen distribution');
});

test('readonly analytic distribution displays analytic account names and percentages instead of raw JSON', () => {
  const db = seed();
  const accounts = search(db, 'account.analytic.account');
  const office = accounts.find((a) => a.name === 'Office Projects');
  const cairo = accounts.find((a) => a.name === 'Cairo Branch');
  assert.ok(office && cairo, 'seed has analytic accounts');
  const officeName = office.display_name ?? office.name;
  const cairoName = cairo.display_name ?? cairo.name;
  const unknown = Math.max(...accounts.map((a) => a.id)) + 100;
  const field = { type: 'distribution', label: 'Analytic Distribution' };

  assert.equal(display(db, field, {}, office), '', 'empty distribution displays blank');
  assert.equal(display(db, field, null, office), '', 'null distribution displays blank');
  assert.equal(display(db, field, undefined, office), '', 'undefined distribution displays blank');
  assert.equal(display(db, field, { [office.id]: 100 }, office), `${officeName} 100%`);
  assert.equal(display(db, field, { [office.id]: 33.33 }, office), `${officeName} 33.33%`, 'trailing zeros dropped');
  assert.equal(display(db, field, { [office.id]: 100 / 3 }, office), `${officeName} 33.33%`, 'rounded to two decimals');
  assert.equal(display(db, field, { [office.id]: 60, [cairo.id]: 40 }, office), `${officeName} 60%, ${cairoName} 40%`, 'entries in insertion order');
  assert.equal(display(db, field, { [unknown]: 100 }, office), `{"${unknown}":100}`, 'a reference to a missing account is shown as written');
  assert.equal(display(db, field, { [office.id]: 60, [cairo.id]: 100 }, office), `${officeName} 60%, ${cairoName} 100%`, 'each plan is checked on its own, so 160% across two plans is valid');
  assert.equal(display(db, field, { abc: '50' }, office), '{"abc":"50"}', 'a malformed stored value is shown as written instead of breaking the view');
});

test('14. Sale-order invoices and manual invoice lines under a fiscal position post with mapped accounts', () => {
  let db = seed();
  const source = create(db, 'account.account', { code: '499221', name: 'Raw Source Income', account_type: 'income' });
  db = source.db;
  const mapped = create(db, 'account.account', { code: '499222', name: 'Raw Mapped Income', account_type: 'income' });
  db = mapped.db;
  const position = create(db, 'account.fiscal.position', {
    name: 'Order and manual mapping',
    account_ids: [{ account_src_id: source.id, account_dest_id: mapped.id }],
  });
  db = position.db;
  const product = create(db, 'product', {
    name: 'Order Product',
    type: 'service',
    list_price: 150,
    property_account_income_id: source.id,
  });
  db = product.db;

  // Case A: Manual invoice line with a raw account under a fiscal position
  const manualInv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-04-10',
    fiscal_position_id: position.id,
    invoice_line_ids: [
      { name: 'Manual line', qty: 1, price_unit: 100, account_id: source.id, tax: 0 },
    ],
  });
  db = manualInv.db;
  const postedDb = postMove(db, manualInv.id);
  const syncedDb = applyDiff(db, diffDb(db, postedDb), { isAdmin: true });
  const postedManual = read(syncedDb, 'account.move', manualInv.id);
  const postedManualLine = postedManual.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(postedManualLine?.account_id, mapped.id, 'Manual line raw account is mapped by the fiscal position on posting and syncs through diffDb+applyDiff');

  // Case B: Sale-order invoice under a fiscal position
  const partner = read(db, 'res.partner', 1);
  const orderRes = create(db, 'sale.order', {
    partner_id: partner.id,
    fiscal_position_id: position.id,
    order_line: [
      { product_id: product.id, qty: 2, price_unit: 150, account_id: source.id },
    ],
  });
  db = orderRes.db;
  const order = read(db, 'sale.order', orderRes.id);
  const confirmed = models['sale.order'].form.buttons.find((b) => b.label === 'Confirm').run(db, order);
  db = confirmed.db;
  const confirmedOrder = read(db, 'sale.order', order.id);
  const invoiced = models['sale.order'].form.buttons.find((b) => b.label === 'Create Invoice').run(db, confirmedOrder, { method: 'regular' });
  db = invoiced.db;
  const invoiceId = Number(invoiced.go.split('/').pop());
  const soInvoice = read(db, 'account.move', invoiceId);
  assert.equal(soInvoice.fiscal_position_id, position.id, 'Created invoice copies the sale order fiscal position');
  const postedSoDb = postMove(db, soInvoice.id);
  const syncedSoDb = applyDiff(db, diffDb(db, postedSoDb), { isAdmin: true });
  const postedSoInv = read(syncedSoDb, 'account.move', soInvoice.id);
  const postedSoLine = postedSoInv.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(postedSoLine?.account_id, mapped.id, 'Sale order invoice line posts with fiscal position mapped account and syncs through diffDb+applyDiff');
});

test('15. Clearing or editing deferred dates replaces auto-filled analytic distribution using previous state', () => {
  const fixture = deferredAnalyticFixtures();
  const db = fixture.db;
  const lineField = models['account.move'].fields.invoice_line_ids;

  // Set up a line with dates and an auto-filled distribution once both dates are present
  const productLine = lineField.onchange(fixture.baseLine, 'product_id', db, fixture.move);
  const started = lineField.onchange({ ...productLine, deferred_start_date: '2026-01-01' }, 'deferred_start_date', db, fixture.move, { previous: productLine });
  const ended = lineField.onchange({ ...started, deferred_end_date: '2026-12-31' }, 'deferred_end_date', db, fixture.move, { previous: started });
  assert.deepEqual(ended.analytic_distribution, { [fixture.otherAnalytic.id]: 100 }, 'The auto-filled distribution was applied');

  // Case 1: Clearing deferred_end_date should remove the auto-filled distribution
  const clearedEnd = lineField.onchange({ ...ended, deferred_end_date: null }, 'deferred_end_date', db, fixture.move, { previous: ended });
  assert.deepEqual(clearedEnd.analytic_distribution, {}, 'Clearing end date removes auto-filled distribution');

  // Case 2: Clearing deferred_start_date should remove the auto-filled distribution
  const clearedStart = lineField.onchange({ ...ended, deferred_start_date: null }, 'deferred_start_date', db, fixture.move, { previous: ended });
  assert.deepEqual(clearedStart.analytic_distribution, {}, 'Clearing start date removes auto-filled distribution');

  // Case 3: Inverting dates (start > end) leaves deferred range invalid and clears auto-filled distribution
  const inverted = lineField.onchange({ ...ended, deferred_end_date: '2025-01-01' }, 'deferred_end_date', db, fixture.move, { previous: ended });
  assert.deepEqual(inverted.analytic_distribution, {}, 'Invalid date range clears auto-filled distribution');

  // Case 4: A user-chosen custom distribution survives clearing the dates
  const custom = { ...ended, analytic_distribution: { [fixture.analytic.id]: 100 } };
  const customCleared = lineField.onchange({ ...custom, deferred_end_date: null }, 'deferred_end_date', db, fixture.move, { previous: custom });
  assert.deepEqual(customCleared.analytic_distribution, { [fixture.analytic.id]: 100 }, 'User-chosen distribution is preserved when clearing dates');

  // Verify that posting with cleared dates on a regular product posts to the product expense account without a deferral move, and syncs through diffDb+applyDiff
  let currentDb = db;
  const regularAccount = create(currentDb, 'account.account', { code: '777701', name: 'Regular Expense Account', account_type: 'expense', company_id: 1 });
  currentDb = regularAccount.db;
  const regProduct = create(currentDb, 'product', { name: 'Reg Service', type: 'service', cost: 100, list_price: 100, property_account_expense_id: regularAccount.id });
  currentDb = regProduct.db;
  const regLine = lineField.onchange({ product_id: regProduct.id, qty: 1, price_unit: 100 }, 'product_id', currentDb, fixture.move);
  const regDated = lineField.onchange({ ...regLine, deferred_start_date: '2026-01-01', deferred_end_date: '2026-12-31' }, 'deferred_end_date', currentDb, fixture.move, { previous: regLine });
  assert.deepEqual(regDated.analytic_distribution, {});
  const regCleared1 = lineField.onchange({ ...regDated, deferred_end_date: null }, 'deferred_end_date', currentDb, fixture.move, { previous: regDated });
  const regCleared = lineField.onchange({ ...regCleared1, deferred_start_date: null }, 'deferred_start_date', currentDb, fixture.move, { previous: regCleared1 });
  assert.deepEqual(regCleared.analytic_distribution, {});

  const bill = create(currentDb, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-05-15',
    invoice_line_ids: [regCleared],
  });
  const postedBillDb = postMove(bill.db, bill.id);
  const syncedBillDb = applyDiff(bill.db, diffDb(bill.db, postedBillDb), { isAdmin: true });
  const postedBill = read(syncedBillDb, 'account.move', bill.id);
  const postedLine = postedBill.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(postedLine?.account_id, regularAccount.id, 'Bill line posts to the product expense account, not the deferred expense account');
  assert.ok(!postedLine?.analytic_distribution || Object.keys(postedLine.analytic_distribution).length === 0, 'Posted journal item does not inherit deferred analytic distribution');
  assert.equal(search(syncedBillDb, 'account.deferral').filter((d) => d.source_move_id === bill.id).length, 0);
});

test('16. A deferred bill line where the analytic plan is mandatory for the expense account cannot be posted without an allocation', () => {
  let db = seed();
  const rawExpense = create(db, 'account.account', { code: '611001', name: 'Raw Expense', account_type: 'expense', company_id: 1 });
  db = rawExpense.db;
  const deferredExpense = create(db, 'account.account', { code: '211001', name: 'Deferred Expense Account', account_type: 'asset_current', company_id: 1 });
  db = deferredExpense.db;
  db = write(db, 'res.company', 1, { deferred_expense_account_id: deferredExpense.id, group_analytic_accounting: true });
  const product = create(db, 'product', {
    name: 'Prepaid Cloud Hosting',
    type: 'service',
    cost: 500,
    list_price: 500,
    property_account_expense_id: rawExpense.id,
  });
  db = product.db;

  const plan = create(db, 'account.analytic.plan', {
    name: 'Prepaid Audit Plan',
    default_applicability: 'optional',
    applicability_ids: [
      { account_prefix: '611', applicability: 'mandatory', business_domain: 'bill' },
    ],
  });
  db = plan.db;
  const analyticAcc = create(db, 'account.analytic.account', { name: 'Infrastructure', plan_id: plan.id });
  db = analyticAcc.db;

  const lineField = models['account.move'].fields.invoice_line_ids;
  const billMove = { move_type: 'in_invoice', partner_id: 1, company_id: 1 };
  const rawLine = lineField.onchange({ product_id: product.id, qty: 1, price_unit: 500 }, 'product_id', db, billMove);
  assert.equal(rawLine.account_id, rawExpense.id);

  // Add deferred dates without analytic distribution
  const datedLine = {
    ...rawLine,
    deferred_start_date: '2026-06-01',
    deferred_end_date: '2027-05-31',
    analytic_distribution: {},
  };

  const bill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-06-01',
    invoice_line_ids: [datedLine],
  });
  db = bill.db;

  // Posting without allocation must fail because the plan is mandatory for the deferred account (211001)
  assert.throws(
    () => postMove(db, bill.id),
    /Allocate product lines to the mandatory analytic plan: Prepaid Audit Plan/
  );

  // Providing the allocation allows posting
  const allocatedBill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 1,
    invoice_date: '2026-06-01',
    invoice_line_ids: [{ ...datedLine, analytic_distribution: { [analyticAcc.id]: 100 } }],
  });
  db = allocatedBill.db;
  const postedDb = postMove(db, allocatedBill.id);
  const syncedDb = applyDiff(db, diffDb(db, postedDb), { isAdmin: true });
  const posted = read(syncedDb, 'account.move', allocatedBill.id);
  assert.equal(posted.state, 'posted');
  const postedLine = posted.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(postedLine?.account_id, rawExpense.id);
  const sched = search(syncedDb, 'account.deferral').find((d) => d.source_move_id === allocatedBill.id);
  const deferralMove = read(syncedDb, 'account.move', sched.deferral_move_id);
  assert.equal(deferralMove.line_ids.find((l) => l.account_id === deferredExpense.id)?.debit, 500);
  const deferralExpLine = deferralMove.line_ids.find((l) => l.account_id === rawExpense.id);
  assert.equal(deferralExpLine?.credit, 500);
  assert.deepEqual(deferralExpLine?.analytic_distribution, { [analyticAcc.id]: 100 });
});

test('17. Chained fiscal position mapping (A->B and B->C): credit note, correction, debit note, and recurring copy post to B', () => {
  let db = seed();
  const accA = create(db, 'account.account', { code: '400011', name: 'Income A', account_type: 'income', company_id: 1 });
  db = accA.db;
  const accB = create(db, 'account.account', { code: '400012', name: 'Income B', account_type: 'income', company_id: 1 });
  db = accB.db;
  const accC = create(db, 'account.account', { code: '400013', name: 'Income C', account_type: 'income', company_id: 1 });
  db = accC.db;

  const fp = create(db, 'account.fiscal.position', {
    name: 'Chained Mapping FP',
    account_ids: [
      { account_src_id: accA.id, account_dest_id: accB.id },
      { account_src_id: accB.id, account_dest_id: accC.id },
    ],
  });
  db = fp.db;

  const product = create(db, 'product', {
    name: 'Chained Product',
    type: 'service',
    list_price: 200,
    property_account_income_id: accA.id,
  });
  db = product.db;

  const invoiceRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-07-01',
    auto_post: 'monthly',
    auto_post_until: '2026-12-31',
    fiscal_position_id: fp.id,
    invoice_line_ids: [
      { product_id: product.id, qty: 1, price_unit: 200, tax: 0 },
    ],
  });
  db = invoiceRes.db;
  const invoice = read(db, 'account.move', invoiceRes.id);
  const lineField = models['account.move'].fields.invoice_line_ids;
  const filledLine = lineField.onchange(invoice.invoice_line_ids[0], 'product_id', db, invoice);
  assert.equal(filledLine.account_id, accB.id);
  assert.equal(filledLine.account_fiscal_position_id, fp.id);
  db = write(db, 'account.move', invoice.id, { invoice_line_ids: [filledLine] });

  // Post original invoice
  db = postMove(db, invoice.id);
  const postedInv = read(db, 'account.move', invoice.id);
  const invPostedLine = postedInv.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(invPostedLine?.account_id, accB.id, 'Invoice line posts to B');

  // 1. Credit note: reversing the invoice must post to B (not B->C)
  const refundRes = models['account.move'].form.buttons.find((b) => b.label === 'Credit Note').run(db, postedInv, { method: 'refund', reason: 'Return' });
  db = refundRes.db;
  const creditNoteId = Number(refundRes.go.split('/').pop());
  const creditNote = read(db, 'account.move', creditNoteId);
  assert.equal(creditNote.fiscal_position_id, fp.id);
  db = postMove(db, creditNote.id);
  const postedCreditNote = read(db, 'account.move', creditNote.id);
  const cnPostedLine = postedCreditNote.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(cnPostedLine?.account_id, accB.id, 'Credit note line posts to B (does not chain B->C)');

  // 2. Correction: correcting the credit note must post to B (not B->C)
  const corrRes = models['account.move'].form.buttons.find((b) => b.label === 'Correct Credit Note').run(db, postedCreditNote);
  db = corrRes.db;
  const corrId = Number(corrRes.go.split('/').pop());
  const corrInvoice = read(db, 'account.move', corrId);
  assert.equal(corrInvoice.fiscal_position_id, fp.id);
  db = postMove(db, corrInvoice.id);
  const postedCorr = read(db, 'account.move', corrInvoice.id);
  const corrPostedLine = postedCorr.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(corrPostedLine?.account_id, accB.id, 'Correction line posts to B (does not chain B->C)');

  // 3. Debit note: debiting the posted invoice must post to B (not B->C)
  const debitRes = models['account.move'].form.buttons.find((b) => b.label === 'Debit Note').run(db, postedInv, { copy_lines: true, reason: 'Extra charge' });
  db = debitRes.db;
  const debitId = Number(debitRes.go.split('/').pop());
  const debitMove = read(db, 'account.move', debitId);
  assert.equal(debitMove.fiscal_position_id, fp.id);
  db = postMove(db, debitMove.id);
  const postedDebit = read(db, 'account.move', debitMove.id);
  const debitPostedLine = postedDebit.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(debitPostedLine?.account_id, accB.id, 'Debit note line posts to B (does not chain B->C)');

  // 4. Recurring copy: recurring entry generated from invoice must post to B (not B->C)
  const nextRecurMove = search(db, 'account.move').find((m) => m.auto_post_origin_id === invoice.id);
  assert.ok(nextRecurMove, 'Recurring entry was created');
  assert.equal(nextRecurMove.fiscal_position_id, fp.id);
  const postedRecurDb = postMove(db, nextRecurMove.id);
  const syncedRecurDb = applyDiff(db, diffDb(db, postedRecurDb), { isAdmin: true });
  const postedRecur = read(syncedRecurDb, 'account.move', nextRecurMove.id);
  assert.equal(postedRecur.state, 'posted');
  const recurPostedLine = postedRecur.line_ids.find((l) => (l.invoice_sources ?? []).some((s) => s.index === 0));
  assert.equal(recurPostedLine?.account_id, accB.id, 'Recurring copy line posts to B (does not chain B->C)');
});
