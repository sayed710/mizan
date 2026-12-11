import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { models } from './models/index.js';
import { postMove } from './models/accounting.js';
import { postPayment } from './models/pay.js';
import { matchPayment } from './models/bank.js';
import { createCompanyWithDefaultInvoiceJournals } from './test-support/accounting-company.js';
import { accountId, postEntry } from './models/ledger.js';
import { taxSnapshot } from './models/taxes.js';
import { parseZip, readXlsx } from './xlsx.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { restrictRecords } from './models/company.js';
import { round } from './money.js';
import { translate } from './i18n.js';
import { formatReportColumnValue, isReportAvailable, NUMERIC_FIGURE_TYPES } from './models/configurableReports.js';
import {
  buildReturnAllXlsxRows,
  computeAuditChecks,
  computeReturnChecks,
  defaultCheckReviewStatus,
  evaluateReturnCustomReport,
  exportReturnAllXlsx,
  formatCheckMessage,
  isAuditReturnForm,
  markReturnAsCompleted,
  payReturn,
  refreshReturnChecks,
  resolveReturnCustomReport,
  reviewReturn,
  setReturnCheckReviewStatus,
  submitReturn,
} from './models/taxreturn.js';
import { setupDom, find } from './test-support/dom.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const textOf = (node) => (node?.nodeType === 3 ? node.nodeValue : (node?.childNodes ?? []).map(textOf).join(''));
const findAll = (node, pred, acc = []) => {
  if (!node) return acc;
  if (pred(node)) acc.push(node);
  for (const child of node.childNodes ?? []) findAll(child, pred, acc);
  return acc;
};

function setupCleanCompanyEnv(db, { countryName = 'Egypt', vat = 'EG-TAX-001', companyId = 1 } = {}) {
  let next = db;
  const country = search(next, 'res.country').find((c) => c.name === countryName);
  next = write(next, 'res.company', companyId, {
    vat,
    country: countryName,
  });
  return { db: next, countryId: country?.id ?? null };
}

test('check review statuses map results, render coloured cards and buttons, and enforce manager-only supervise', async () => {
  assert.equal(defaultCheckReviewStatus('passed'), 'reviewed');
  assert.equal(defaultCheckReviewStatus('failed'), 'anomaly');
  assert.equal(defaultCheckReviewStatus('warning'), 'anomaly');
  assert.equal(defaultCheckReviewStatus('pending'), 'todo');

  let db = seed();
  const { db: envDb } = setupCleanCompanyEnv(db);
  db = envDb;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');

  const ret = create(db, 'account.return', {
    name: 'VAT Check Status Test',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2026-06-01',
    date_to: '2026-06-30',
    checks: [
      { name: 'Passed Check', status: 'passed', message: 'OK' },
      { name: 'Failed Check', status: 'failed', message: '1 failure found' },
      { name: 'Warning Check', status: 'warning', message: '1 warning found' },
      { name: 'Pending Check', status: 'pending', message: 'Waiting' },
    ],
  });
  db = ret.db;

  const created = read(db, 'account.return', ret.id);
  assert.deepEqual(
    created.checks.map((c) => c.review_status),
    ['reviewed', 'anomaly', 'anomaly', 'todo'],
  );

  // Validate (review step) is blocked while any check is still Anomaly
  assert.throws(() => reviewReturn(db, ret.id), /anomaly/i);
  const forgedReview = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (r.id === ret.id ? { ...r, state: 'reviewed' } : r)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedReview), { isAdmin: true }), /anomaly/i);

  // Forged check omitting review_status on a failed check still blocks review, and direct create in reviewed state is blocked
  const forgedMissingReviewStatus = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === ret.id
          ? { ...r, state: 'reviewed', checks: [{ name: 'Failed Check', status: 'failed', message: '1 failure found' }] }
          : r
      )),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedMissingReviewStatus), { isAdmin: true }), /anomaly/i);
  assert.throws(
    () => create(db, 'account.return', {
      name: 'Direct Reviewed With Anomaly',
      type_id: vatType.id,
      company_id: 1,
      date_from: '2026-06-01',
      date_to: '2026-06-30',
      state: 'reviewed',
      checks: [{ name: 'Failed Check', status: 'failed', review_status: 'anomaly', message: '1 failure found' }],
    }),
    /anomaly/i,
  );

  // Non-admin / non-manager cannot supervise a check
  assert.throws(
    () => setReturnCheckReviewStatus(db, ret.id, 1, 'supervised', { isAdmin: false }),
    /Only accounting managers can supervise checks/,
  );
  const forgedSupervise = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === ret.id
          ? { ...r, checks: r.checks.map((c, idx) => (idx === 1 ? { ...c, review_status: 'supervised' } : c)) }
          : r
      )),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, forgedSupervise), { isAdmin: false }),
    /Only accounting managers can supervise checks/,
  );

  // Regular accounting user can mark an anomaly as Reviewed via sync
  const userReviewed = setReturnCheckReviewStatus(db, ret.id, 1, 'reviewed', { isAdmin: false });
  db = applyDiff(db, diffDb(db, userReviewed), { isAdmin: false });
  assert.equal(read(db, 'account.return', ret.id).checks[1].review_status, 'reviewed');

  // Still blocked because index 2 (Warning Check) is still Anomaly
  assert.throws(() => reviewReturn(db, ret.id), /anomaly/i);

  // Manager/Admin can mark the remaining anomaly as Supervised via sync
  const mgrSupervised = setReturnCheckReviewStatus(db, ret.id, 2, 'supervised', { isAdmin: true });
  db = applyDiff(db, diffDb(db, mgrSupervised), { isAdmin: true });
  assert.equal(read(db, 'account.return', ret.id).checks[2].review_status, 'supervised');

  // Now reviewReturn succeeds!
  const reviewedDb = reviewReturn(db, ret.id);
  db = applyDiff(db, diffDb(db, reviewedDb), { isAdmin: true });
  assert.equal(read(db, 'account.return', ret.id).state, 'reviewed');

  // UI: Render FormView Checks tab and verify coloured cards and buttons
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const { initStore, commit, getDb } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');

  await initStore();
  // Create a fresh draft return with an anomaly check for interactive UI approval
  const uiRet = create(db, 'account.return', {
    name: 'UI Checks Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2026-07-01',
    date_to: '2026-07-31',
    checks: [
      { name: 'Passed Check', status: 'passed', message: 'OK' },
      { name: 'Anomaly Check', status: 'failed', message: '2 issues' },
      { name: 'Todo Check', status: 'pending', message: 'Pending' },
      { name: 'Supervised Check', status: 'warning', review_status: 'supervised', message: 'Approved by manager' },
    ],
  });
  await React.act(async () => commit(uiRet.db));

  const leaf = { model: 'account.return', label: 'Tax Returns' };
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      root.render(React.createElement(FormView, {
        leaf,
        id: String(uiRet.id),
        base: '#/accounting/tax-returns',
        params: new URLSearchParams(),
      }));
    });
    const checksTab = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Checks');
    assert.ok(checksTab, 'Checks tab exists on tax return form');
    await React.act(async () => props(checksTab).onClick());

    const cards = findAll(host, (n) => props(n)?.className?.includes?.('return-check-card'));
    assert.equal(cards.length, 4);
    assert.ok(props(cards[0]).className.includes('check-card-reviewed'));
    assert.ok(props(cards[1]).className.includes('check-card-anomaly'));
    assert.ok(props(cards[2]).className.includes('check-card-todo'));
    assert.ok(props(cards[3]).className.includes('check-card-supervised'));
    assert.ok(textOf(cards[1]).includes('Failed'));
    assert.ok(textOf(cards[1]).includes('Anomaly'));
    assert.ok(textOf(cards[2]).includes('To review'));

    // Only the anomaly card has Reviewed / Supervised buttons
    assert.equal(findAll(cards[0], (n) => n.tagName === 'BUTTON').length, 0);
    const anomalyBtns = findAll(cards[1], (n) => n.tagName === 'BUTTON').map((b) => textOf(b).trim());
    assert.deepEqual(anomalyBtns, ['Reviewed', 'Supervised']);

    const supBtn = find(cards[1], (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Supervised');
    await React.act(async () => props(supBtn).onClick());
    assert.equal(read(getDb(), 'account.return', uiRet.id).checks[1].review_status, 'supervised');

    // Non-manager user in server mode only sees Reviewed button (not Supervised) on an anomaly card
    const { setActor } = await import('./models/authority.js');
    const nonMgrRet = create(getDb(), 'account.return', {
      name: 'Non-Mgr Checks Return',
      type_id: vatType.id,
      company_id: 1,
      date_from: '2026-07-01',
      date_to: '2026-07-31',
      checks: [{ name: 'Anomaly Check', status: 'failed', message: '1 issue' }],
    });
    const prevFetch = globalThis.fetch;
    const prevInterval = globalThis.setInterval;
    const jsonReply = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (h) => ({ 'content-type': 'application/json', etag: '"1"' })[h.toLowerCase()] ?? null },
      json: async () => body,
    });
    globalThis.setInterval = () => 0;
    globalThis.fetch = async (url) => {
      if (url === '/api/session') return jsonReply({ id: 2, login: 'acct', name: 'Accountant', isAdmin: false, apps: ['accounting'] });
      if (url === '/api/db') return jsonReply(nonMgrRet.db);
      throw new Error(`Unexpected fetch: ${url}`);
    };
    try {
      await React.act(async () => { await initStore(); });
      await React.act(async () => {
        root.render(React.createElement(FormView, {
          leaf,
          id: String(nonMgrRet.id),
          base: '#/accounting/tax-returns',
          params: new URLSearchParams(),
        }));
      });
      const nonMgrTab = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Checks');
      await React.act(async () => props(nonMgrTab).onClick());
      const nonMgrCard = find(host, (n) => props(n)?.className?.includes?.('check-card-anomaly'));
      assert.deepEqual(
        findAll(nonMgrCard, (n) => n.tagName === 'BUTTON').map((b) => textOf(b).trim()),
        ['Reviewed'],
      );
    } finally {
      globalThis.fetch = prevFetch;
      globalThis.setInterval = prevInterval;
      setActor(null);
      await React.act(async () => { await initStore(); });
    }
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('all standard automatic checks detect offending records with counts and pass once resolved', () => {
  let db = seed();
  const egypt = search(db, 'res.country').find((c) => c.name === 'Egypt');
  const ksa = search(db, 'res.country').find((c) => c.name === 'Saudi Arabia');
  assert.ok(egypt && ksa);

  // Isolated future period 2028-05-01..2028-05-31
  const from = '2028-05-01';
  const to = '2028-05-31';
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);

  // 1. Company data missing (seed company has no vat / country)
  // 2. Unreconciled bank statement line
  const stmtLine = create(db, 'account.bank.statement.line', {
    journal_id: bankJournal.id,
    date: '2028-05-10',
    payment_ref: 'Unmatched deposit',
    amount: 500,
    company_id: 1,
    counterpart_account_id: accountId(db, '400000', 1),
    state: 'to_check',
  });
  db = stmtLine.db;

  // 3. Posted vendor bill without attachment
  const vatInAcc = accountId(db, '131000', 1);
  const vatOutAcc = accountId(db, '251000', 1);
  const ksaTax = create(db, 'account.tax', {
    name: 'KSA Sale VAT 15%',
    amount: 15,
    amount_type: 'percent',
    type_tax_use: 'sale',
    company_id: 1,
    country_id: ksa.id,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: vatOutAcc },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: vatOutAcc },
    ],
  });
  db = ksaTax.db;

  const purchTax = create(db, 'account.tax', {
    name: 'EG Purchase VAT 14%',
    amount: 14,
    amount_type: 'percent',
    type_tax_use: 'purchase',
    company_id: 1,
    country_id: egypt.id,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: vatInAcc },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: vatInAcc },
    ],
  });
  db = purchTax.db;

  const bill1 = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2028-05-12',
    company_id: 1,
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, ...taxSnapshot(read(db, 'account.tax', purchTax.id)) }],
  });
  db = postMove(bill1.db, bill1.id);

  // 4. Draft entry in period
  const draftMove = create(db, 'account.move', {
    move_type: 'entry',
    state: 'draft',
    date: '2028-05-14',
    company_id: 1,
    line_ids: [{ account_id: accountId(db, '101401', 1), debit: 10, credit: 0 }, { account_id: accountId(db, '400000', 1), debit: 0, credit: 10 }],
  });
  db = draftMove.db;

  // 5. Credit note causing negative amount in VAT report + 6. Tax with foreign country (KSA vs Egypt)
  const creditNote = create(db, 'account.move', {
    move_type: 'out_refund',
    partner_id: 1,
    invoice_date: '2028-05-15',
    company_id: 1,
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 200, ...taxSnapshot(read(db, 'account.tax', ksaTax.id)) }],
  });
  db = postMove(creditNote.db, creditNote.id);

  // Set Egypt on company (without VAT yet so Company data fails)
  db = write(db, 'res.company', 1, { country: 'Egypt' });

  const ret = create(db, 'account.return', {
    name: 'VAT May 2028',
    type_id: vatType.id,
    company_id: 1,
    date_from: from,
    date_to: to,
  });
  db = refreshReturnChecks(ret.db, ret.id);
  const checks = read(db, 'account.return', ret.id).checks;

  const byName = (name) => checks.find((c) => c.name === name);

  assert.equal(byName('Bank Matching').status, 'warning');
  assert.equal(byName('Bank Matching').review_status, 'anomaly');
  assert.match(formatCheckMessage(byName('Bank Matching')), /\b1\b/);

  assert.equal(byName('Bill attachments').status, 'failed');
  assert.equal(byName('Bill attachments').review_status, 'anomaly');
  assert.match(formatCheckMessage(byName('Bill attachments')), /\b1\b/);

  assert.equal(byName('Company data').status, 'failed');
  assert.equal(byName('Company data').review_status, 'anomaly');
  assert.match(formatCheckMessage(byName('Company data')), /\b1\b/);

  assert.equal(byName('Draft Entries').status, 'warning');
  assert.equal(byName('Draft Entries').review_status, 'anomaly');
  assert.match(formatCheckMessage(byName('Draft Entries')), /\b1\b/);

  assert.equal(byName('No negative amount in VAT report').status, 'failed');
  assert.equal(byName('No negative amount in VAT report').review_status, 'anomaly');
  assert.match(formatCheckMessage(byName('No negative amount in VAT report')), /\b1\b/);

  assert.equal(byName('Taxes and countries matching').status, 'failed');
  assert.equal(byName('Taxes and countries matching').review_status, 'anomaly');
  assert.match(formatCheckMessage(byName('Taxes and countries matching')), /\b1\b/);

  // Audit return: Bank Matching must be 'failed' (not 'warning')
  const auditChecks = computeAuditChecks(db, { company_id: 1, date_from: from, date_to: to });
  assert.equal(auditChecks.find((c) => c.name === 'Bank Matching').status, 'failed');

  // Now fix each issue:
  // Fix Bank Matching (match against a posted inbound payment)
  const bankPmt = create(db, 'account.payment', {
    payment_type: 'inbound',
    partner_type: 'customer',
    partner_id: 1,
    amount: 500,
    date: '2028-05-10',
    journal_id: bankJournal.id,
    company_id: 1,
  });
  db = postPayment(bankPmt.db, read(bankPmt.db, 'account.payment', bankPmt.id));
  db = write(db, 'account.bank.statement.line', stmtLine.id, { payment_id: bankPmt.id });
  db = matchPayment(db, read(db, 'account.bank.statement.line', stmtLine.id)).db;
  // Fix Bill attachment
  db = create(db, 'documents.document', {
    name: 'bill1.pdf',
    folder: 'finance',
    company_id: 1,
    res_model: 'account.move',
    res_id: bill1.id,
    file: 'JVBERi0xLjQK',
  }).db;
  // Fix Company data
  db = write(db, 'res.company', 1, { vat: 'EG-123456', country: 'Egypt' });
  // Fix Draft entry
  db = postMove(db, draftMove.id);

  db = refreshReturnChecks(db, ret.id);
  const refreshedMay = read(db, 'account.return', ret.id).checks;
  for (const name of ['Bank Matching', 'Bill attachments', 'Company data', 'Draft Entries']) {
    const chk = refreshedMay.find((c) => c.name === name);
    assert.equal(chk.status, 'passed', `${name} passes after fixing`);
    assert.equal(chk.review_status, 'reviewed', `${name} maps to reviewed after fixing`);
  }
  // Fix negative VAT & foreign tax by posting an offsetting Egypt-taxed invoice larger than the credit note and cancelling?
  // Note: credit note used ksaTax, so Taxes and countries matching still sees ksaTax in period unless period has only Egypt taxes.
  // Test clean period 2028-06-01..2028-06-30 with clean records:
  const egSaleTax = create(db, 'account.tax', {
    name: 'EG Sale VAT 14%',
    amount: 14,
    amount_type: 'percent',
    type_tax_use: 'sale',
    company_id: 1,
    country_id: egypt.id,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: vatOutAcc },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: vatOutAcc },
    ],
  });
  db = egSaleTax.db;
  const cleanSale = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2028-06-10',
    company_id: 1,
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 300, ...taxSnapshot(read(db, 'account.tax', egSaleTax.id)) }],
  });
  db = postMove(cleanSale.db, cleanSale.id);
  const cleanBill = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2028-06-12',
    company_id: 1,
    vendor_bill_source_file: { name: 'src.pdf', type: 'application/pdf', size: 9, data: `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n', 'utf8').toString('base64')}` },
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, ...taxSnapshot(read(db, 'account.tax', purchTax.id)) }],
  });
  db = postMove(cleanBill.db, cleanBill.id);

  const cleanRet = create(db, 'account.return', {
    name: 'VAT Jun 2028',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2028-06-01',
    date_to: '2028-06-30',
  });
  db = refreshReturnChecks(cleanRet.db, cleanRet.id);
  const cleanChecks = read(db, 'account.return', cleanRet.id).checks;
  assert.ok(cleanChecks.every((c) => c.status === 'passed' && c.review_status === 'reviewed'));
  assert.doesNotThrow(() => reviewReturn(db, cleanRet.id));
});

test('multi-company company_ids computes from tax unit or company_id and checks cover all companies', () => {
  let db = seed();
  const egypt = search(db, 'res.country').find((c) => c.name === 'Egypt');
  db = write(db, 'res.company', 1, { vat: 'EG-MAIN', country: 'Egypt' });
  const c2 = createCompanyWithDefaultInvoiceJournals(db, {
    name: 'Member Co',
    country: 'Egypt',
    vat: '', // missing VAT on member company!
  });
  db = c2.db;

  const vatType1 = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const vatType2 = search(db, 'account.return.type').find((t) => t.company_id === c2.id && t.category === 'account_return');

  const unit = create(db, 'account.tax.unit', {
    name: 'Egypt Tax Unit',
    country_id: egypt.id,
    vat: 'EG-UNIT',
    company_ids: [1, c2.id],
    main_company_id: 1,
    member_return_type_ids: [{ company_id: c2.id, type_id: vatType2.id }],
  });
  db = unit.db;

  // Single-company return -> company_ids = [1]
  const singleRet = create(db, 'account.return', {
    name: 'Single Co Return',
    type_id: vatType1.id,
    company_id: 1,
    date_from: '2028-08-01',
    date_to: '2028-08-31',
  });
  db = singleRet.db;
  assert.deepEqual(read(db, 'account.return', singleRet.id).company_ids, [1]);

  // Tax unit return -> company_ids = [1, c2.id]
  const unitRet = create(db, 'account.return', {
    name: 'Unit Return',
    type_id: vatType1.id,
    company_id: 1,
    tax_unit_id: unit.id,
    date_from: '2028-08-01',
    date_to: '2028-08-31',
  });
  db = unitRet.db;
  assert.deepEqual(read(db, 'account.return', unitRet.id).company_ids, [1, c2.id]);

  // Unattached bill in member company c2
  const billC2 = create(db, 'account.move', {
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2028-08-10',
    company_id: c2.id,
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(billC2.db, billC2.id);

  // Single company return passes Company data & Bill attachments, whereas unit return detects both on c2!
  const singleChecks = computeReturnChecks(db, read(db, 'account.return', singleRet.id));
  assert.equal(singleChecks.find((c) => c.name === 'Company data').status, 'passed');
  assert.equal(singleChecks.find((c) => c.name === 'Bill attachments').status, 'passed');

  const unitChecks = computeReturnChecks(db, read(db, 'account.return', unitRet.id));
  assert.equal(unitChecks.find((c) => c.name === 'Company data').status, 'failed');
  assert.equal(unitChecks.find((c) => c.name === 'Bill attachments').status, 'failed');
});

test('return type report_id and country_id, Tax Report tab uses type report_id, and Export All downloads XLSX', async () => {
  let db = seed();
  const egypt = search(db, 'res.country').find((c) => c.name === 'Egypt');
  assert.ok(models['account.return.type'].fields.report_id);
  assert.equal(models['account.return.type'].fields.report_id.label, 'Report');
  assert.ok(models['account.return.type'].fields.country_id);
  assert.equal(models['account.return.type'].fields.country_id.label, 'Country');

  // Create a custom account.report
  const customReport = create(db, 'account.report', {
    name: 'Custom VAT Summary',
    company_id: 1,
    date_scope: 'range',
    line_ids: [
      { name: 'Sales Revenue', code: 'SALES_REV', sequence: 10, formula: '400000', sign: -1, strong: true },
    ],
  });
  db = customReport.db;

  const customType = create(db, 'account.return.type', {
    name: 'Custom Return Type',
    category: 'account_return',
    states_workflow: 'generic_state_review_submit',
    report_id: customReport.id,
    country_id: egypt.id,
    company_id: 1,
  });
  db = customType.db;

  // Post an entry in 2028-09 on 400000
  db = postEntry(db, {
    journal: 'MISC',
    date: '2028-09-10',
    company: 1,
    lines: [
      { account: '101401', debit: 1200 },
      { account: '400000', credit: 1200 },
    ],
  }).db;

  const ret = create(db, 'account.return', {
    name: 'Custom Sep 2028',
    type_id: customType.id,
    company_id: 1,
    date_from: '2028-09-01',
    date_to: '2028-09-30',
  });
  db = refreshReturnChecks(ret.db, ret.id);
  const retRec = read(db, 'account.return', ret.id);

  // Verify Tax Report tab renders custom report lines in FormView
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const { initStore, commit } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');

  await initStore();
  await React.act(async () => commit(db));
  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => {
      root.render(React.createElement(FormView, {
        leaf: { model: 'account.return', label: 'Tax Returns' },
        id: String(ret.id),
        base: '#/accounting/tax-returns',
        params: new URLSearchParams(),
      }));
    });
    const text = textOf(host);
    assert.ok(text.includes('Custom VAT Summary'), 'Custom report header rendered in Tax Report tab');
    assert.ok(text.includes('Sales Revenue'), 'Custom report line rendered in Tax Report tab');
    assert.ok(text.includes('1,200.00'), 'Custom report balance rendered in Tax Report tab');
  } finally {
    await React.act(async () => root.unmount());
  }

  // Verify Export All XLSX includes both report lines and checks
  const { rows } = buildReturnAllXlsxRows(db, retRec);
  assert.ok(rows.some((r) => r[0] === 'Sales Revenue' && Number(r[1]) === 1200));
  assert.ok(rows.some((r) => r[0] === 'Bank Matching'));

  const bytes = exportReturnAllXlsx(db, retRec);
  const parsed = readXlsx(bytes);
  assert.ok(parsed.rows.some((r) => r[0] === 'Sales Revenue' && Number(r[1]) === 1200));
  assert.ok(parsed.rows.some((r) => r[0] === 'Company data'));

  // Standard VAT return Export All also includes VAT boxes and checks
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && !t.report_id && t.category === 'account_return');
  const stdRet = create(db, 'account.return', {
    name: 'Std Sep 2028',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2028-09-01',
    date_to: '2028-09-30',
  });
  const stdDb = refreshReturnChecks(stdRet.db, stdRet.id);
  const stdParsed = readXlsx(exportReturnAllXlsx(stdDb, read(stdDb, 'account.return', stdRet.id)));
  assert.ok(stdParsed.rows.some((r) => r[0] === 'PAYABLE'));
  assert.ok(stdParsed.rows.some((r) => r[0] === 'Draft Entries'));
});

test('Mark as Completed sets is_completed in the payment step without creating a payment', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const ret = create(db, 'account.return', {
    name: 'Advance Payment VAT',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2028-10-01',
    date_to: '2028-10-31',
  });
  db = reviewReturn(ret.db, ret.id);
  db = submitReturn(db, ret.id);

  const submitted = read(db, 'account.return', ret.id);
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.is_completed, false);

  const buttons = models['account.return'].form.buttons;
  const completeBtn = buttons.find((b) => b.label === 'Mark as Completed');
  const payBtn = buttons.find((b) => b.label === 'Pay');
  assert.ok(completeBtn);
  assert.equal(completeBtn.when(submitted, db), true);
  assert.equal(payBtn.when(submitted, db), true);

  const paymentCountBefore = (db.records['account.payment'] ?? []).length;
  const completedDb = completeBtn.run(db, submitted).db;
  db = applyDiff(db, diffDb(db, completedDb), { isAdmin: true });

  const after = read(db, 'account.return', ret.id);
  assert.equal(after.state, 'submitted');
  assert.equal(after.is_completed, true);
  assert.equal((db.records['account.payment'] ?? []).length, paymentCountBefore);
  assert.equal(completeBtn.when(after, db), false);
  assert.equal(payBtn.when(after, db), false);

  // Cannot un-complete directly while submitted
  assert.throws(
    () => write(db, 'account.return', ret.id, { is_completed: false }),
    /cannot be modified/i,
  );
  // Cannot pay an already-completed return
  assert.throws(() => payReturn(db, ret.id), /already completed/i);
  // Cannot mark a draft return as completed
  const draftRet = create(db, 'account.return', {
    name: 'Draft Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2028-11-01',
    date_to: '2028-11-30',
  });
  assert.throws(() => markReturnAsCompleted(draftRet.db, draftRet.id), /payment step/i);
});

test('migration 95 backfills check review_status and return type fields, and Arabic translations exist', () => {
  assert.equal(SCHEMA_VERSION, 102);
  const base = seed();
  const legacy = {
    ...base,
    schema_version: 94,
    records: {
      ...base.records,
      'account.return.type': (base.records['account.return.type'] ?? []).map(({ report_id: _r, country_id: _c, ...rest }) => rest),
      'account.return': [
        ...(base.records['account.return'] ?? []),
        {
          id: 999,
          name: 'Legacy Return',
          type_id: base.records['account.return.type'][0].id,
          company_id: 1,
          date_from: '2026-01-01',
          date_to: '2026-01-31',
          state: 'new',
          checks: [
            { name: 'Draft Entries', status: 'passed', message: 'OK' },
            { name: 'Company data', status: 'failed', message: 'Missing' },
            { name: 'Bank Matching', status: 'warning', message: '1 line' },
            { name: 'Manual', status: 'pending', message: 'Todo' },
          ],
        },
      ],
    },
  };

  const migrated = migrate(legacy, SCHEMA_VERSION);
  assert.equal(migrated.schema_version, 102);
  const migType = migrated.records['account.return.type'][0];
  assert.equal(migType.report_id, null);
  assert.equal(migType.country_id, null);
  const migRet = migrated.records['account.return'].find((r) => r.id === 999);
  assert.deepEqual(
    migRet.checks.map((c) => c.review_status),
    ['reviewed', 'anomaly', 'anomaly', 'todo'],
  );
  assert.equal(migrate(migrated, SCHEMA_VERSION), migrated);

  for (const key of ['To review', 'Supervised', 'Export All', 'Mark as Completed', 'Bank Matching', 'Bill attachments', 'Company data', 'No negative amount in VAT report', 'Taxes and countries matching']) {
    const ar = translate(key, 'ar');
    assert.notEqual(ar, key);
    assert.match(ar, /[\u0600-\u06FF]/);
  }
});

test('Fixes 1+2: anomaly gate recomputes from ledger on every transition out of draft and blocks forged/empty checks', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const directType = create(db, 'account.return.type', {
    name: 'Direct Pay Tax',
    category: 'account_return',
    company_id: 1,
    states_workflow: 'generic_state_only_pay',
  });
  db = directType.db;

  // Posted unattached vendor bill in period makes automatic ledger check 'Bill attachments' fail -> anomaly
  const bill1 = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-01-15',
    invoice_line_ids: [{ qty: 1, price_unit: 100 }],
  });
  db = postMove(bill1.db, bill1.id);

  const r1 = create(db, 'account.return', {
    name: 'Gate Direct Return',
    type_id: directType.id,
    company_id: 1,
    date_from: '2029-01-01',
    date_to: '2029-01-31',
  });
  db = r1.db;

  // Clearing checks or forging passing checks via applyDiff cannot bypass new -> reviewed, nor direct pay via payReturn
  const forgedClearReview = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === r1.id ? { ...r, state: 'reviewed', checks: [] } : r
      )),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedClearReview), { isAdmin: true }), /anomaly/i);

  const forgedPassReview = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === r1.id
          ? { ...r, state: 'reviewed', checks: [{ name: 'Bill attachments', status: 'passed', review_status: 'reviewed', message: 'All posted vendor bills have attachments' }] }
          : r
      )),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedPassReview), { isAdmin: true }), /anomaly/i);
  assert.throws(() => reviewReturn(db, r1.id), /anomaly/i);
  assert.throws(() => payReturn(db, r1.id), /anomaly/i);

  // Approve the Bill attachments anomaly -> review succeeds, then new ledger anomaly introduced after review blocks direct pay!
  db = refreshReturnChecks(db, r1.id);
  const idx = read(db, 'account.return', r1.id).checks.findIndex((c) => c.name === 'Bill attachments');
  db = setReturnCheckReviewStatus(db, r1.id, idx, 'reviewed');
  db = reviewReturn(db, r1.id);
  assert.equal(read(db, 'account.return', r1.id).state, 'reviewed');

  // Add second unattached posted bill -> Bill attachments params/count changes in ledger -> direct pay blocks!
  const bill2 = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-01-20',
    invoice_line_ids: [{ qty: 1, price_unit: 50 }],
  });
  db = postMove(bill2.db, bill2.id);
  assert.throws(() => payReturn(db, r1.id), /anomaly/i);

  const r2 = create(db, 'account.return', {
    name: 'Gate Standard Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2029-01-01',
    date_to: '2029-01-31',
  });
  db = refreshReturnChecks(r2.db, r2.id);
  const idx2 = read(db, 'account.return', r2.id).checks.findIndex((c) => c.name === 'Bill attachments');
  db = setReturnCheckReviewStatus(db, r2.id, idx2, 'reviewed');
  db = reviewReturn(db, r2.id);
  // New anomaly added while reviewed: reviewed -> submitted must block!
  const bill3 = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-01-22',
    invoice_line_ids: [{ qty: 1, price_unit: 40 }],
  });
  db = postMove(bill3.db, bill3.id);
  assert.throws(() => submitReturn(db, r2.id), /anomaly/i);
  const forgedSubmit = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === r2.id ? { ...r, state: 'submitted', checks: [] } : r
      )),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedSubmit), { isAdmin: true }), /anomaly/i);
});

test('Fix 3: custom-report figures on a return exclude tax closing/payment entries and select by taxable supply date', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const salesTax = search(db, 'account.tax').find((t) => (t.company_id ?? 1) === 1 && t.type_tax_use === 'sale' && t.amount > 0);
  const revId = accountId(db, '400000', 1);

  // Invoice dated in Jan, taxable_supply_date in Feb 2029 -> belongs to Feb return, NOT Jan!
  const invFebSupply = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2029-01-28',
    taxable_supply_date: '2029-02-05',
    invoice_line_ids: [{ qty: 1, price_unit: 1000, ...taxSnapshot(salesTax) }],
  });
  db = postMove(invFebSupply.db, invFebSupply.id);

  // Create an earlier return whose closing_move_ids and is_tax_payment move fall inside Feb 2029 on revenue -> must be excluded!
  const closingEntry = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: '2029-02-15',
    ref: 'Closing Exclusion',
    lines: [
      { account: '101401', debit: 500 },
      { account: '400000', credit: 500 },
    ],
  });
  db = closingEntry.db;
  const dummyType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const dummyRet = create(db, 'account.return', {
    name: 'Prior Settled Return',
    type_id: dummyType.id,
    company_id: 1,
    date_from: '2028-12-01',
    date_to: '2028-12-31',
    closing_move_ids: [closingEntry.id],
  });
  db = dummyRet.db;
  db = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (
        m.id === closingEntry.id ? { ...m, tax_return_id: dummyRet.id } : m
      )),
    },
  };
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: '2029-02-20',
    ref: 'Tax Payment Exclusion',
    is_tax_payment: true,
    tax_return_id: dummyRet.id,
    lines: [
      { account: '101401', debit: 300 },
      { account: '400000', credit: 300 },
    ],
  }).db;

  const rep = create(db, 'account.report', {
    name: 'Scoped Tax Report',
    availability_condition: 'always',
    column_ids: [{ name: 'Revenue', expression_label: 'bal', figure_type: 'monetary' }],
  });
  db = rep.db;
  const repLine = create(db, 'account.report.line', {
    report_id: rep.id,
    name: 'Sales Revenue',
    code: 'SALES_REV',
    company_id: 1,
  });
  db = create(repLine.db, 'account.report.expression', {
    report_line_id: repLine.id,
    label: 'bal',
    engine: 'domain',
    formula: JSON.stringify([['account_id', '=', revId]]),
    subformula: '-sum',
    company_id: 1,
  }).db;

  const rt = create(db, 'account.return.type', {
    name: 'Scoped Report Type',
    category: 'account_return',
    company_id: 1,
    report_id: rep.id,
  });
  db = rt.db;
  const retJan = create(db, 'account.return', {
    name: 'Jan Scoped Return',
    type_id: rt.id,
    company_id: 1,
    date_from: '2029-01-01',
    date_to: '2029-01-31',
  });
  db = retJan.db;
  const retFeb = create(db, 'account.return', {
    name: 'Feb Scoped Return',
    type_id: rt.id,
    company_id: 1,
    date_from: '2029-02-01',
    date_to: '2029-02-28',
  });
  db = retFeb.db;

  const repObj = read(db, 'account.report', rep.id);
  const janEval = evaluateReturnCustomReport(db, repObj, { from: '2029-01-01', to: '2029-01-31' }, [1]);
  const febEval = evaluateReturnCustomReport(db, repObj, { from: '2029-02-01', to: '2029-02-28' }, [1]);
  assert.equal(janEval[0].data.rows[0].values[0], 0);
  assert.equal(febEval[0].data.rows[0].values[0], 1000);
});

test('Fix 4: audit return FormView keeps editable one2many Checks grid and newLine keeps review_status todo', async () => {
  const newCheckLine = models['account.return'].fields.checks.newLine({});
  assert.equal(newCheckLine.review_status, 'todo');

  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => t.category === 'account_return' && (t.company_id ?? 1) === 1);
  const auditTypeRes = create(db, 'account.return.type', {
    name: 'Audit Working File Type',
    category: 'audit',
    states_workflow: 'generic_state_review_submit',
    company_id: 1,
  });
  db = auditTypeRes.db;
  const auditType = read(db, 'account.return.type', auditTypeRes.id);

  const taxRet = create(db, 'account.return', {
    name: 'UI Tax Return Checks',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2029-03-01',
    date_to: '2029-03-31',
    checks: [{ name: 'Manual Check', status: 'pending', review_status: 'todo', message: 'Pending' }],
  });
  db = taxRet.db;
  const auditRet = create(db, 'account.return', {
    name: 'UI Audit Return Checks',
    type_id: auditType.id,
    audit_status: 'ongoing',
    company_id: 1,
    date_from: '2029-03-01',
    date_to: '2029-03-31',
    checks: [{ name: 'Audit Procedure', status: 'pending', review_status: 'todo', message: 'Pending' }],
  });
  db = auditRet.db;

  assert.equal(isAuditReturnForm(read(db, 'account.return', auditRet.id), db), true);
  assert.equal(isAuditReturnForm(read(db, 'account.return', taxRet.id), db), false);

  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const { initStore, commit } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');

  await initStore();
  await React.act(async () => commit(db));

  const leaf = { model: 'account.return', label: 'Tax Returns' };
  const renderReturn = async (recId) => {
    const host = makeEl('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    await React.act(async () => {
      root.render(React.createElement(FormView, {
        leaf,
        id: String(recId),
        base: '#/accounting/tax-returns',
        params: new URLSearchParams(),
      }));
    });
    const checksTab = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Checks');
    assert.ok(checksTab);
    await React.act(async () => { props(checksTab).onClick(); });
    return host;
  };

  // Tax Return Checks tab -> uses ReturnChecksPanel (.return-checks-grid / .return-check-card)
  const taxHost = await renderReturn(taxRet.id);
  assert.ok(find(taxHost, (n) => String(props(n)?.className ?? '').includes('return-checks-grid')));

  // Audit Return Checks tab -> renders standard editable one2many Lines grid (not ReturnChecksPanel)
  const auditHost = await renderReturn(auditRet.id);
  assert.equal(find(auditHost, (n) => String(props(n)?.className ?? '').includes('return-checks-grid')), null);
  assert.ok(find(auditHost, (n) => n.tagName === 'TABLE'));
});

test('Fix 5 & Fix 6: reviewed/supervised persists only on identical result and resets on change; non-manager cannot set/keep supervised on changed check', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const auditTypeRes = create(db, 'account.return.type', {
    name: 'Audit Stability Type',
    category: 'audit',
    states_workflow: 'generic_state_review_submit',
    company_id: 1,
  });
  db = auditTypeRes.db;
  const auditType = read(db, 'account.return.type', auditTypeRes.id);

  // Create a draft entry so ledger produces a real anomaly
  const draft1 = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2029-04-05',
    invoice_line_ids: [{ qty: 1, price_unit: 100 }],
  });
  db = draft1.db;

  const ret = create(db, 'account.return', {
    name: 'Status Stability Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2029-04-01',
    date_to: '2029-04-30',
  });
  db = refreshReturnChecks(ret.db, ret.id);
  const draftIdx = read(db, 'account.return', ret.id).checks.findIndex((c) => c.name === 'Draft Entries');
  db = setReturnCheckReviewStatus(db, ret.id, draftIdx, 'supervised', { isAdmin: true });

  // Fix 6: Refresh Checks keeps 'supervised' when Draft Entries result is identical
  db = refreshReturnChecks(db, ret.id);
  let draftCheck = read(db, 'account.return', ret.id).checks.find((c) => c.name === 'Draft Entries');
  assert.equal(draftCheck.review_status, 'supervised');

  // Fix 5 (direct check field edits reset reviewed/supervised to default)
  const changedMsg = write(db, 'account.return', ret.id, {
    checks: read(db, 'account.return', ret.id).checks.map((c) => (
      c.name === 'Draft Entries' ? { ...c, message: 'Tampered message' } : c
    )),
  });
  assert.equal(read(changedMsg, 'account.return', ret.id).checks.find((c) => c.name === 'Draft Entries').review_status, 'anomaly');

  // Change status / name via write resets supervised -> default
  const changedStatus = write(db, 'account.return', ret.id, {
    checks: read(db, 'account.return', ret.id).checks.map((c) => (
      c.name === 'Draft Entries' ? { ...c, status: 'pending' } : c
    )),
  });
  assert.equal(read(changedStatus, 'account.return', ret.id).checks.find((c) => c.name === 'Draft Entries').review_status, 'todo');

  // Non-manager cannot set or keep 'supervised' on a changed check via applyDiff
  const nonMgrKeepSupervised = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === ret.id
          ? {
              ...r,
              checks: r.checks.map((c) => (
                c.name === 'Draft Entries' ? { ...c, message: 'Different message', review_status: 'supervised' } : c
              )),
            }
          : r
      )),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, nonMgrKeepSupervised), { isAdmin: false }),
    /supervised|Only accounting managers|default review status/i,
  );

  // Add second draft entry -> Refresh Checks sees different params/count -> resets supervised -> anomaly
  db = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2029-04-12',
    invoice_line_ids: [{ qty: 1, price_unit: 75 }],
  }).db;
  db = refreshReturnChecks(db, ret.id);
  draftCheck = read(db, 'account.return', ret.id).checks.find((c) => c.name === 'Draft Entries');
  assert.equal(draftCheck.params.count, 2);
  assert.equal(draftCheck.review_status, 'anomaly');

  // Fix 6 for Audit Mark as Done button: keeps unchanged supervised, resets changed check
  const auditRet = create(db, 'account.return', {
    name: 'Audit Stability Return',
    type_id: auditType.id,
    audit_status: 'ongoing',
    company_id: 1,
    date_from: '2029-04-01',
    date_to: '2029-04-30',
  });
  db = refreshReturnChecks(auditRet.db, auditRet.id);
  const companyIdx = read(db, 'account.return', auditRet.id).checks.findIndex((c) => c.name === 'Company data');
  db = setReturnCheckReviewStatus(db, auditRet.id, companyIdx, 'supervised', { isAdmin: true });
  const doneBtn = models['account.return'].form.buttons.find((b) => b.label === 'Mark as Done');
  const afterDone = doneBtn.run(db, read(db, 'account.return', auditRet.id)).db;
  assert.equal(
    read(afterDone, 'account.return', auditRet.id).checks.find((c) => c.name === 'Company data').review_status,
    'supervised',
  );
  assert.equal(
    read(afterDone, 'account.return', auditRet.id).checks.find((c) => c.name === 'Draft Entries').review_status,
    'anomaly',
  );
});

test('Fix 7: Bill attachments check requires a real file (empty document request does not count)', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const bill = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-05-10',
    invoice_line_ids: [{ qty: 1, price_unit: 200 }],
  });
  db = postMove(bill.db, bill.id);

  // Empty document request attached to the bill must NOT satisfy Bill attachments
  const reqDoc = create(db, 'documents.document', {
    name: 'Requested Invoice Scan',
    folder: 'finance',
    company_id: 1,
    res_model: 'account.move',
    res_id: bill.id,
    is_request: true,
    file: 'placeholder',
  });
  db = reqDoc.db;
  // Also an ordinary document without file must NOT count
  const emptyDoc = create(db, 'documents.document', {
    name: 'Empty Placeholder',
    folder: 'finance',
    company_id: 1,
    res_model: 'account.move',
    res_id: bill.id,
  });
  db = emptyDoc.db;

  let checks = computeReturnChecks(db, { company_id: 1, date_from: '2029-05-01', date_to: '2029-05-31' });
  assert.equal(checks.find((c) => c.name === 'Bill attachments').status, 'failed');

  // Attach real file -> passes
  db = write(db, 'documents.document', emptyDoc.id, { file: 'JVBERi0xLjQK' });
  checks = computeReturnChecks(db, { company_id: 1, date_from: '2029-05-01', date_to: '2029-05-31' });
  assert.equal(checks.find((c) => c.name === 'Bill attachments').status, 'passed');
});

test('Fix 8: Company data requires a real res.country and Taxes/countries check compares against it', () => {
  let db = seed();
  db = write(db, 'res.company', 1, { vat: 'XX-123', country: 'Atlantis' });
  let checks = computeReturnChecks(db, { company_id: 1, date_from: '2029-06-01', date_to: '2029-06-30' });
  assert.equal(checks.find((c) => c.name === 'Company data').status, 'failed');

  // Resolve to real Egypt res.country + post a Saudi-taxed invoice -> Company data passes, Taxes & countries fails
  db = setupCleanCompanyEnv(db, { countryName: 'Egypt', vat: 'EG-123' }).db;
  const ksaCountry = search(db, 'res.country').find((c) => c.code === 'SA' || c.name === 'Saudi Arabia');
  assert.ok(ksaCountry);
  const foreignTax = create(db, 'account.tax', {
    name: 'Foreign VAT 15%',
    type_tax_use: 'sale',
    amount: 15,
    country_id: ksaCountry.id,
    company_id: 1,
  });
  db = foreignTax.db;
  const inv = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2029-06-15',
    invoice_line_ids: [{ qty: 1, price_unit: 100, ...taxSnapshot(read(db, 'account.tax', foreignTax.id)) }],
  });
  db = postMove(inv.db, inv.id);

  checks = computeReturnChecks(db, { company_id: 1, date_from: '2029-06-01', date_to: '2029-06-30' });
  assert.equal(checks.find((c) => c.name === 'Company data').status, 'passed');
  assert.equal(checks.find((c) => c.name === 'Taxes and countries matching').status, 'failed');
});

test('Fix 9, Fix 10 & Fix 11: figure_type formatting, non-numeric safety, monetary-only negative check, and composite sections', async () => {
  let db = setupCleanCompanyEnv(seed()).db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: '2029-07-10',
    lines: [
      { account: '101401', debit: 250 },
      { account: '400000', credit: 250 },
    ],
  }).db;

  const createStoredReport = (name, columns, lines) => {
    const rep = create(db, 'account.report', {
      name,
      availability_condition: 'always',
      column_ids: columns,
    });
    db = rep.db;
    for (const l of lines) {
      const ln = create(db, 'account.report.line', {
        report_id: rep.id,
        name: l.name,
        code: l.code,
        company_id: 1,
      });
      db = ln.db;
      for (const ex of l.expressions) {
        db = create(db, 'account.report.expression', {
          report_line_id: ln.id,
          company_id: 1,
          ...ex,
        }).db;
      }
    }
    return rep.id;
  };

  const repSec1Id = createStoredReport(
    'Section One Report',
    [
      { name: 'Tax Amount', expression_label: 'tax_amt', figure_type: 'monetary' },
      { name: 'Rate Pct', expression_label: 'pct', figure_type: 'percentage' },
      { name: 'Count', expression_label: 'cnt', figure_type: 'integer' },
      { name: 'ZeroBlank', expression_label: 'zb', figure_type: 'float', blank_if_zero: true },
      { name: 'Flag', expression_label: 'flg', figure_type: 'boolean' },
    ],
    [
      {
        name: 'Line One',
        code: 'L1',
        expressions: [
          { label: 'tax_amt', engine: 'account_codes', formula: '101401' }, // +250 monetary
          { label: 'pct', engine: 'aggregation', formula: 'L1.tax_amt * -0.02' }, // -5 non-monetary: must NOT fail negative check!
          { label: 'cnt', engine: 'aggregation', formula: 'L1.tax_amt / 250 * 4' }, // 4
          { label: 'zb', engine: 'aggregation', formula: 'L1.tax_amt * 0' }, // 0 -> blank
          { label: 'flg', engine: 'aggregation', formula: 'L1.tax_amt / 250' }, // 1 -> Yes
        ],
      },
    ],
  );

  const repSec2Id = createStoredReport(
    'Section Two Report',
    [{ name: 'Tax Amount', expression_label: 'tax_amt', figure_type: 'monetary' }],
    [
      {
        name: 'Line Two',
        code: 'L2',
        expressions: [{ label: 'tax_amt', engine: 'account_codes', formula: '400000' }], // -250 negative monetary inside 2nd section!
      },
    ],
  );

  // First test single report (non-monetary negative -5 does NOT trigger negative check; formatting works for non-numeric text)
  assert.ok(NUMERIC_FIGURE_TYPES.has('monetary'));
  assert.equal(formatReportColumnValue('N/A', { figure_type: 'percentage' }), 'N/A');
  assert.equal(formatReportColumnValue('N/A', { figure_type: 'monetary' }), 'N/A');
  assert.equal(formatReportColumnValue(12.5, { figure_type: 'percentage' }), '12.5%');

  const rtSingle = create(db, 'account.return.type', {
    name: 'Single Custom Report Type',
    category: 'account_return',
    company_id: 1,
    report_id: repSec1Id,
  });
  db = rtSingle.db;
  const retSingle = create(db, 'account.return', {
    name: 'Single Formatting Return',
    type_id: rtSingle.id,
    company_id: 1,
    date_from: '2029-07-01',
    date_to: '2029-07-31',
  });
  db = retSingle.db;

  // Fix 10: negative in percentage column did NOT trigger No negative amount check
  const singleChecks = computeReturnChecks(db, read(db, 'account.return', retSingle.id));
  assert.equal(singleChecks.find((c) => c.name === 'No negative amount in VAT report').status, 'passed');

  // Fix 9: TaxReportTable & Export All format columns by figure_type without converting non-numeric text to 0
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const { TaxReportTable } = await import('./views/Reports.jsx');
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const container = makeEl('div');
  container.ownerDocument = globalThis.document;
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(TaxReportTable, {
      db,
      period: { from: '2029-07-01', to: '2029-07-31', company_id: 1 },
      returnRecord: read(db, 'account.return', retSingle.id),
    }));
  });
  const htmlText = textOf(container);
  assert.match(htmlText, /-5%/);
  assert.match(htmlText, /Yes/);

  const singleExport = buildReturnAllXlsxRows(db, read(db, 'account.return', retSingle.id));
  const dataRow = singleExport.rows.find((r) => String(r[0]).includes('Line One'));
  assert.equal(dataRow[2], '-5%');
  assert.equal(dataRow[3], '4');
  assert.equal(dataRow[4], '');
  assert.equal(dataRow[5], 'Yes');
  assert.deepEqual(singleExport.columnTypes, ['text', 'number', 'text', 'number', 'number', 'text']);

  // Fix 11: Composite report (use_sections) evaluates each section for display, export, and negative monetary checks
  const compositeRep = create(db, 'account.report', {
    name: 'Composite Tax Report',
    availability_condition: 'always',
    use_sections: true,
    section_report_ids: [repSec1Id, repSec2Id],
  });
  db = compositeRep.db;
  const rtComp = create(db, 'account.return.type', {
    name: 'Composite Return Type',
    category: 'account_return',
    company_id: 1,
    report_id: compositeRep.id,
  });
  db = rtComp.db;
  const retComp = create(db, 'account.return', {
    name: 'Composite Return',
    type_id: rtComp.id,
    company_id: 1,
    date_from: '2029-07-01',
    date_to: '2029-07-31',
  });
  db = retComp.db;

  const compEval = evaluateReturnCustomReport(db, read(db, 'account.report', compositeRep.id), { from: '2029-07-01', to: '2029-07-31' }, [1]);
  assert.equal(compEval.length, 2);
  const compChecks = computeReturnChecks(db, read(db, 'account.return', retComp.id));
  assert.equal(compChecks.find((c) => c.name === 'No negative amount in VAT report').status, 'failed');
  assert.equal(compChecks.find((c) => c.name === 'No negative amount in VAT report').params.count, 1);

  const compBytes = exportReturnAllXlsx(db, read(db, 'account.return', retComp.id));
  const parsedComp = readXlsx(compBytes);
  assert.ok(parsedComp.rows.some((r) => String(r[0]).includes('Section One Report')));
  assert.ok(parsedComp.rows.some((r) => String(r[0]).includes('Section Two Report')));
  assert.ok(parsedComp.rows.some((r) => String(r[0]).includes('Line Two')));
});

test('Fix 12: return type picker domain, guard, and return evaluation honour isReportAvailable', () => {
  let db = setupCleanCompanyEnv(seed(), { countryName: 'Egypt', vat: 'EG-12' }).db;
  const ksaCountry = search(db, 'res.country').find((c) => c.code === 'SA' || c.name === 'Saudi Arabia');
  const ksaReport = create(db, 'account.report', {
    name: 'Saudi Only Report',
    availability_condition: 'country',
    country_id: ksaCountry.id,
    column_ids: [{ name: 'Amt', expression_label: 'amt', figure_type: 'monetary' }],
  });
  db = ksaReport.db;
  const ksaLine = create(db, 'account.report.line', {
    report_id: ksaReport.id,
    name: 'KSA Box',
    code: 'KSA',
    company_id: 1,
  });
  db = create(ksaLine.db, 'account.report.expression', {
    report_line_id: ksaLine.id,
    label: 'amt',
    engine: 'account_codes',
    formula: '400000',
    company_id: 1,
  }).db;

  assert.equal(isReportAvailable(db, read(db, 'account.report', ksaReport.id), 1), false);
  const domainFn = models['account.return.type'].fields.report_id.domain;
  assert.equal(domainFn(read(db, 'account.report', ksaReport.id), { company_id: 1 }, db), false);

  // Return type guard rejects assigning an unavailable report
  assert.throws(
    () => create(db, 'account.return.type', {
      name: 'Invalid Country Report Type',
      category: 'account_return',
      company_id: 1,
      report_id: ksaReport.id,
    }),
    /not available/i,
  );

  // Even if pre-existing on a record, resolveReturnCustomReport ignores unavailable report for the return's company
  const cleanType = create(db, 'account.return.type', {
    name: 'Clean Return Type',
    category: 'account_return',
    company_id: 1,
  });
  db = cleanType.db;
  db = {
    ...db,
    records: {
      ...db.records,
      'account.return.type': db.records['account.return.type'].map((rt) => (
        rt.id === cleanType.id ? { ...rt, report_id: ksaReport.id } : rt
      )),
    },
  };
  const ret = create(db, 'account.return', {
    name: 'Unavailable Report Guarded Return',
    type_id: cleanType.id,
    company_id: 1,
    date_from: '2029-08-01',
    date_to: '2029-08-31',
  });
  assert.equal(resolveReturnCustomReport(ret.db, read(ret.db, 'account.return', ret.id)), null);
});

test('Fix 13 & Fix 14: checks store English templates + params, translate at display/export time, and dark mode CSS sets foreground colors', async () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const draftInv = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2029-09-10',
    invoice_line_ids: [{ qty: 1, price_unit: 100 }],
  });
  db = draftInv.db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const ret = create(db, 'account.return', {
    name: 'I18n Checks Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2029-09-01',
    date_to: '2029-09-30',
  });
  db = refreshReturnChecks(ret.db, ret.id);
  const storedDraft = read(db, 'account.return', ret.id).checks.find((c) => c.name === 'Draft Entries');
  assert.equal(storedDraft.message, '{count} draft entries found');
  assert.deepEqual(storedDraft.params, { count: 1 });

  // Translates dynamically to Arabic at display/export time, and legacy literal strings still display verbatim
  const arText = formatCheckMessage(storedDraft, 'ar');
  assert.match(arText, /[\u0600-\u06FF]/);
  assert.match(arText, /1/);
  assert.equal(formatCheckMessage({ message: 'Legacy stored text' }, 'ar'), 'Legacy stored text');

  // Dark mode CSS variables on return check cards (Fix 14)
  const css = readFileSync(new URL('./views.css', import.meta.url), 'utf8');
  assert.match(css, /:root\[data-theme='dark'\]\s+\.return-check-card\.check-card-reviewed/);
  assert.match(css, /\.return-check-head\s*\{[^}]*color:\s*var\(--text\)/);
  assert.match(css, /\.return-check-message\s*\{[^}]*color:\s*var\(--muted\)/);
});

test('Finding 1: reviewed returns can refresh checks, approve anomalies individually, enforce manager supervise, and submit only after all cleared', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const directType = create(db, 'account.return.type', {
    name: 'Direct Pay Reviewed Refresh',
    category: 'account_return',
    company_id: 1,
    states_workflow: 'generic_state_only_pay',
    payment_partner_id: vatType.payment_partner_id,
    tax_payable_account_id: vatType.tax_payable_account_id,
    tax_receivable_account_id: vatType.tax_receivable_account_id,
  });
  db = directType.db;

  const ret = create(db, 'account.return', {
    name: 'Reviewed Refresh Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2029-10-01',
    date_to: '2029-10-31',
  });
  db = reviewReturn(ret.db, ret.id);
  assert.equal(read(db, 'account.return', ret.id).state, 'reviewed');

  // Introduce two anomalies after review: an unattached posted bill and an unreconciled bank statement line
  const bill = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-10-10',
    invoice_line_ids: [{ qty: 1, price_unit: 100 }],
  });
  db = postMove(bill.db, bill.id);
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  db = create(db, 'account.bank.statement.line', {
    journal_id: bankJournal.id,
    date: '2029-10-12',
    payment_ref: 'Unmatched Bank Line',
    amount: 50,
    company_id: 1,
  }).db;

  // Refreshing checks on a reviewed return succeeds via both ORM and diffDb+applyDiff
  const refreshedDb = refreshReturnChecks(db, ret.id);
  db = applyDiff(db, diffDb(db, refreshedDb), { isAdmin: false });
  const afterRefresh = read(db, 'account.return', ret.id);
  assert.equal(afterRefresh.state, 'reviewed');
  const billIdx = afterRefresh.checks.findIndex((c) => c.name === 'Bill attachments');
  const bankIdx = afterRefresh.checks.findIndex((c) => c.name === 'Bank Matching');
  assert.equal(afterRefresh.checks[billIdx].review_status, 'anomaly');
  assert.equal(afterRefresh.checks[bankIdx].review_status, 'anomaly');

  // Submission blocked while anomalies remain
  assert.throws(() => submitReturn(db, ret.id), /anomaly/i);

  // Approve first anomaly individually while second anomaly is still unapproved
  const approvedFirstDb = setReturnCheckReviewStatus(db, ret.id, billIdx, 'reviewed', { isAdmin: false });
  db = applyDiff(db, diffDb(db, approvedFirstDb), { isAdmin: false });
  assert.equal(read(db, 'account.return', ret.id).checks[billIdx].review_status, 'reviewed');
  assert.equal(read(db, 'account.return', ret.id).checks[bankIdx].review_status, 'anomaly');

  // Submission still blocked until second anomaly is also cleared
  assert.throws(() => submitReturn(db, ret.id), /anomaly/i);
  const forgedSubmitHalfCleared = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === ret.id ? { ...r, state: 'submitted' } : r
      )),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedSubmitHalfCleared), { isAdmin: true }), /anomaly/i);

  // Non-manager cannot supervise on same-state write (both ORM and diffDb+applyDiff)
  assert.throws(
    () => setReturnCheckReviewStatus(db, ret.id, bankIdx, 'supervised', { isAdmin: false }),
    /Only accounting managers can supervise checks/,
  );
  const forgedSupervise = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === ret.id
          ? { ...r, checks: r.checks.map((c, i) => (i === bankIdx ? { ...c, review_status: 'supervised' } : c)) }
          : r
      )),
    },
  };
  assert.throws(
    () => applyDiff(db, diffDb(db, forgedSupervise), { isAdmin: false }),
    /Only accounting managers can supervise checks/,
  );

  // Manager approves second anomaly -> submit succeeds via ORM and diffDb+applyDiff
  const approvedSecondDb = setReturnCheckReviewStatus(db, ret.id, bankIdx, 'supervised', { isAdmin: true });
  db = applyDiff(db, diffDb(db, approvedSecondDb), { isAdmin: true });
  const submittedDb = submitReturn(db, ret.id);
  db = applyDiff(db, diffDb(db, submittedDb), { isAdmin: true });
  assert.equal(read(db, 'account.return', ret.id).state, 'submitted');

  // Direct-pay workflow on reviewed return also allows refresh/approve and blocks payReturn until cleared
  const directRet = create(db, 'account.return', {
    name: 'Direct Reviewed Return',
    type_id: directType.id,
    company_id: 1,
    date_from: '2029-11-01',
    date_to: '2029-11-30',
  });
  db = reviewReturn(directRet.db, directRet.id);
  db = create(db, 'account.bank.statement.line', {
    journal_id: bankJournal.id,
    date: '2029-11-05',
    payment_ref: 'Direct Unmatched Bank Line',
    amount: 40,
    company_id: 1,
  }).db;
  db = refreshReturnChecks(db, directRet.id);
  const dIdx = read(db, 'account.return', directRet.id).checks.findIndex((c) => c.name === 'Bank Matching');
  assert.throws(() => payReturn(db, directRet.id), /anomaly/i);
  db = setReturnCheckReviewStatus(db, directRet.id, dIdx, 'reviewed', { isAdmin: false });
  db = payReturn(db, directRet.id);
  assert.equal(read(db, 'account.return', directRet.id).state, 'paid');
});

test('Finding 2: legacy earnings lines exclude tax-closing/settlement moves on custom returns while keeping ordinary reports unchanged', async () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const profitAcc = search(db, 'account.account').find((a) => (a.company_id ?? 1) === 1 && a.code === '450000')
    ?? create(db, 'account.account', { code: '450992', name: 'Tax Rounding Profit', account_type: 'income_other', company_id: 1 });
  if (profitAcc.db) db = profitAcc.db;
  const lossAcc = search(db, 'account.account').find((a) => (a.company_id ?? 1) === 1 && a.code === '690000')
    ?? create(db, 'account.account', { code: '690992', name: 'Tax Rounding Loss', account_type: 'expense', company_id: 1 });
  if (lossAcc.db) db = lossAcc.db;

  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const legacyReport = create(db, 'account.report', {
    name: 'Legacy Earnings Return Report',
    availability_condition: 'always',
    date_scope: 'cumulative',
    company_id: 1,
    line_ids: [
      { name: 'Current Year Earnings', code: 'CURR_EARN', sequence: 10, formula: 'earnings:current_year', sign: -1 },
      { name: 'Prior Years Earnings', code: 'PRIOR_EARN', sequence: 20, formula: 'earnings:prior_years', sign: -1 },
    ],
  });
  db = legacyReport.db;

  const rt = create(db, 'account.return.type', {
    name: 'Legacy Earnings Return Type',
    category: 'account_return',
    company_id: 1,
    report_id: legacyReport.id,
    payment_partner_id: vatType.payment_partner_id,
    tax_payable_account_id: vatType.tax_payable_account_id,
    tax_receivable_account_id: vatType.tax_receivable_account_id,
    rounding_profit_account_id: profitAcc.id,
    rounding_loss_account_id: lossAcc.id,
  });
  db = rt.db;

  const saleTax = search(db, 'account.tax').find((t) => (t.company_id ?? 1) === 1 && t.type_tax_use === 'sale' && Number(t.amount) > 0);
  const purchTax = search(db, 'account.tax').find((t) => (t.company_id ?? 1) === 1 && t.type_tax_use === 'purchase' && Number(t.amount) > 0);
  const vatOutAccId = saleTax.invoice_repartition_line_ids.find((l) => l.repartition_type === 'tax').account_id;

  let plan = search(db, 'account.analytic.plan').find((p) => (p.company_id ?? 1) === 1);
  if (!plan) {
    const createdPlan = create(db, 'account.analytic.plan', { name: 'Tax Plan', company_id: 1 });
    db = createdPlan.db;
    plan = read(db, 'account.analytic.plan', createdPlan.id);
  }
  const ana = create(db, 'account.analytic.account', { name: 'Tax Dept', plan_id: plan.id, company_id: 1 });
  db = ana.db;

  // Post 1000 sale (+140 VAT) and 500 purchase (+70 VAT) in 2026-03 with analytic allocation
  const inv = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2026-03-10',
    invoice_line_ids: [{ name: 'Sale', qty: 1, price_unit: 1000, analytic_distribution: { [ana.id]: 100 }, ...taxSnapshot(saleTax) }],
  });
  db = postMove(inv.db, inv.id);

  const bill = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2026-03-12',
    vendor_bill_source_file: { name: 'bill.pdf', type: 'application/pdf', size: 9, data: 'data:application/pdf;base64,JVBERi0xLjQK' },
    invoice_line_ids: [{ name: 'Expense', qty: 1, price_unit: 500, analytic_distribution: { [ana.id]: 100 }, ...taxSnapshot(purchTax) }],
  });
  db = postMove(bill.db, bill.id);

  // Add 0.03 minor rounding discrepancy on output VAT (tax_zero keeps payable at 70.00 while ledger is 70.03 -> 0.03 rounding profit on filing)
  db = postEntry(db, {
    journal: 'MISC',
    date: '2026-03-15',
    company: 1,
    ref: 'Rounding discrepancy',
    lines: [
      { account_id: vatOutAccId, credit: 0.03, tax_name: saleTax.name, tax_zero: true },
      { account: '101401', debit: 0.03 },
    ],
  }).db;

  const ret = create(db, 'account.return', {
    name: 'Legacy Earnings Mar 2026',
    type_id: rt.id,
    company_id: 1,
    date_from: '2026-03-01',
    date_to: '2026-03-31',
  });
  db = refreshReturnChecks(ret.db, ret.id);

  const { configurableReport } = await import('./models/configurableReports.js');
  const repObj = read(db, 'account.report', legacyReport.id);
  const customBefore = evaluateReturnCustomReport(db, repObj, { from: '2026-03-01', to: '2026-03-31' }, [1]);
  const nextYearBefore = evaluateReturnCustomReport(db, repObj, { from: '2027-01-01', to: '2027-01-31' }, [1]);
  const ordinaryBefore = configurableReport(db, repObj, { from: '2026-03-01', to: '2026-03-31' });
  const analyticBefore = configurableReport(db, repObj, { from: '2026-03-01', to: '2026-03-31' }, null, {
    analyticAccountIds: [ana.id],
    excludeTaxClosing: true,
  });

  // File & pay return -> posts closing move with 0.03 rounding profit on profitAcc (income_other)
  db = reviewReturn(db, ret.id);
  db = submitReturn(db, ret.id);
  db = payReturn(db, ret.id);

  const closingMove = read(db, 'account.move', read(db, 'account.return', ret.id).closing_move_ids[0]);
  assert.ok(closingMove.line_ids.some((l) => l.account_id === profitAcc.id && l.credit === 0.03));

  const customAfter = evaluateReturnCustomReport(db, repObj, { from: '2026-03-01', to: '2026-03-31' }, [1]);
  const nextYearAfter = evaluateReturnCustomReport(db, repObj, { from: '2027-01-01', to: '2027-01-31' }, [1]);
  const ordinaryAfter = configurableReport(db, repObj, { from: '2026-03-01', to: '2026-03-31' });
  const analyticAfter = configurableReport(db, repObj, { from: '2026-03-01', to: '2026-03-31' }, null, {
    analyticAccountIds: [ana.id],
    excludeTaxClosing: true,
  });

  // Custom return legacy earnings (current-year, prior-year, and analytic-filtered) stay unchanged after filing
  assert.equal(customAfter[0].data.rows[0].values[0], customBefore[0].data.rows[0].values[0]);
  assert.equal(nextYearAfter[0].data.rows[1].values[0], nextYearBefore[0].data.rows[1].values[0]);
  assert.equal(analyticAfter.rows[0].values[0], analyticBefore.rows[0].values[0]);
  // Ordinary financial report (without excludeTaxClosing) reflects the posted 0.03 rounding profit
  assert.notEqual(ordinaryAfter.rows[0].values[0], ordinaryBefore.rows[0].values[0]);
});

test('Finding 3: automatic checks require matching evidence_key; replacing offending bill (same count) resets approval and blocks submit; migration 96 resets unkeyed anomalies', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');

  const bill1 = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-12-05',
    invoice_line_ids: [{ qty: 1, price_unit: 100 }],
  });
  db = postMove(bill1.db, bill1.id);

  const ret = create(db, 'account.return', {
    name: 'Evidence Key Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2029-12-01',
    date_to: '2029-12-31',
  });
  db = refreshReturnChecks(ret.db, ret.id);
  const initialBillCheck = read(db, 'account.return', ret.id).checks.find((c) => c.name === 'Bill attachments');
  assert.ok(initialBillCheck.evidence_key, 'Automatic check stores deterministic evidence_key');
  assert.equal(initialBillCheck.params.count, 1);

  const billIdx = read(db, 'account.return', ret.id).checks.findIndex((c) => c.name === 'Bill attachments');
  db = setReturnCheckReviewStatus(db, ret.id, billIdx, 'reviewed', { isAdmin: false });
  db = reviewReturn(db, ret.id);
  assert.equal(read(db, 'account.return', ret.id).state, 'reviewed');

  // Refresh while evidence unchanged keeps approval
  db = refreshReturnChecks(db, ret.id);
  assert.equal(read(db, 'account.return', ret.id).checks[billIdx].review_status, 'reviewed');

  // Attach file to bill1 and post unattached bill2 -> count is still 1, message identical, but evidence_key changes!
  db = create(db, 'documents.document', {
    name: 'Bill 1 Scan',
    folder: 'finance',
    company_id: 1,
    res_model: 'account.move',
    res_id: bill1.id,
    file: 'JVBERi0xLjQK',
  }).db;
  const bill2 = create(db, 'account.move', {
    company_id: 1,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2029-12-10',
    invoice_line_ids: [{ qty: 1, price_unit: 200 }],
  });
  db = postMove(bill2.db, bill2.id);

  // Submission must be blocked even without refreshing first (both ORM and diffDb+applyDiff)
  assert.throws(() => submitReturn(db, ret.id), /anomaly/i);
  const forgedSubmit = {
    ...db,
    records: {
      ...db.records,
      'account.return': db.records['account.return'].map((r) => (
        r.id === ret.id ? { ...r, state: 'submitted' } : r
      )),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedSubmit), { isAdmin: true }), /anomaly/i);

  // Refreshing resets status to anomaly with new evidence_key; re-approving allows submission
  db = refreshReturnChecks(db, ret.id);
  const refreshedBillCheck = read(db, 'account.return', ret.id).checks.find((c) => c.name === 'Bill attachments');
  assert.equal(refreshedBillCheck.params.count, 1);
  assert.notEqual(refreshedBillCheck.evidence_key, initialBillCheck.evidence_key);
  assert.equal(refreshedBillCheck.review_status, 'anomaly');

  db = setReturnCheckReviewStatus(db, ret.id, billIdx, 'reviewed', { isAdmin: false });
  db = submitReturn(db, ret.id);
  assert.equal(read(db, 'account.return', ret.id).state, 'submitted');

  // Multi-company return scope is part of evidence_key
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'Evidence Co 2', country: 'Egypt', vat: 'EG-CO2' });
  db = c2.db;
  const egypt = search(db, 'res.country').find((c) => c.name === 'Egypt');
  const vatType2 = search(db, 'account.return.type').find((t) => t.company_id === c2.id && t.category === 'account_return');
  const unit = create(db, 'account.tax.unit', {
    name: 'Evidence Unit',
    country_id: egypt.id,
    vat: 'EG-UNIT-EV',
    company_ids: [1, c2.id],
    main_company_id: 1,
    member_return_type_ids: [{ company_id: c2.id, type_id: vatType2.id }],
  });
  db = unit.db;
  const singleScopeChecks = computeReturnChecks(db, { type_id: vatType.id, company_id: 1, date_from: '2029-12-01', date_to: '2029-12-31' });
  const unitScopeChecks = computeReturnChecks(db, { type_id: vatType.id, company_id: 1, tax_unit_id: unit.id, date_from: '2029-12-01', date_to: '2029-12-31' });
  assert.notEqual(
    singleScopeChecks.find((c) => c.name === 'Company data').evidence_key,
    unitScopeChecks.find((c) => c.name === 'Company data').evidence_key,
  );

  // Migration 96 / legacy data without evidence_key behaves safely: unkeyed anomaly approval does not carry over
  const legacyDb = {
    ...db,
    schema_version: 95,
    records: {
      ...db.records,
      'account.return': [
        ...(db.records['account.return'] ?? []),
        {
          id: 9876,
          name: 'Migrated Legacy Return',
          type_id: vatType.id,
          company_id: 1,
          date_from: '2029-12-01',
          date_to: '2029-12-31',
          state: 'reviewed',
          checks: [
            {
              name: 'Bill attachments',
              status: 'failed',
              review_status: 'reviewed',
              message: '{count} posted vendor bill(s) without attachment',
              params: { count: 1 },
            },
            {
              name: 'Draft Entries',
              status: 'warning',
              message: '{count} draft entries found',
              params: { count: 1 },
            },
          ],
        },
      ],
    },
  };
  const migrated = migrate(legacyDb, SCHEMA_VERSION);
  const migRet = read(migrated, 'account.return', 9876);
  assert.equal(migRet.checks[1].review_status, 'anomaly');
  // Unkeyed 'reviewed' on Bill attachments does not match computed check -> submission blocked and refresh resets to anomaly
  assert.throws(() => submitReturn(migrated, 9876), /anomaly/i);
  const migRefreshed = refreshReturnChecks(migrated, 9876);
  assert.equal(
    read(migRefreshed, 'account.return', 9876).checks.find((c) => c.name === 'Bill attachments').review_status,
    'anomaly',
  );
});

test('Finding 4: both custom-return XLSX exports use per-section cellTypes and keep headings and checks as explicit text in worksheet XML', async () => {
  let db = setupCleanCompanyEnv(seed()).db;
  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: '2030-01-10',
    lines: [
      { account: '101401', debit: 250 },
      { account: '400000', credit: 250 },
    ],
  }).db;
  // Draft entry so Checks table has numeric-looking count in details
  db = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2030-01-12',
    invoice_line_ids: [{ qty: 1, price_unit: 99 }],
  }).db;

  const createSec = (name, columns, code, formula) => {
    const rep = create(db, 'account.report', {
      name,
      availability_condition: 'always',
      column_ids: columns,
    });
    db = rep.db;
    const line = create(db, 'account.report.line', {
      report_id: rep.id,
      name: `${name} Line`,
      code,
      company_id: 1,
    });
    db = line.db;
    db = create(db, 'account.report.expression', {
      report_line_id: line.id,
      label: 'c1',
      engine: 'account_codes',
      formula,
      company_id: 1,
    }).db;
    db = create(db, 'account.report.expression', {
      report_line_id: line.id,
      label: 'c2',
      engine: 'account_codes',
      formula,
      company_id: 1,
    }).db;
    return rep.id;
  };

  // Section 1: col1 is string (text), col2 is monetary (number)
  const sec1Id = createSec(
    'Section One Text First',
    [
      { name: 'Code Col', expression_label: 'c1', figure_type: 'string', sequence: 10 },
      { name: 'Amount Col', expression_label: 'c2', figure_type: 'monetary', sequence: 20 },
    ],
    'S1L1',
    '101401',
  );
  // Section 2: col1 is monetary (number), col2 is string (text) - opposite types in same positions!
  const sec2Id = createSec(
    'Section Two Money First',
    [
      { name: 'Amount Col 2', expression_label: 'c1', figure_type: 'monetary', sequence: 10 },
      { name: 'Code Col 2', expression_label: 'c2', figure_type: 'string', sequence: 20 },
    ],
    'S2L1',
    '101401',
  );

  const compRep = create(db, 'account.report', {
    name: 'Mixed Types Composite',
    availability_condition: 'always',
    use_sections: true,
    section_report_ids: [sec1Id, sec2Id],
  });
  db = compRep.db;
  const rt = create(db, 'account.return.type', {
    name: 'Mixed Types Return Type',
    category: 'account_return',
    company_id: 1,
    report_id: compRep.id,
  });
  db = rt.db;
  const ret = create(db, 'account.return', {
    name: 'Mixed Types Jan 2030',
    type_id: rt.id,
    company_id: 1,
    date_from: '2030-01-01',
    date_to: '2030-01-31',
  });
  db = refreshReturnChecks(ret.db, ret.id);
  const retRec = read(db, 'account.return', ret.id);

  const extractCellMap = (xlsxBytes) => {
    const { files } = parseZip(xlsxBytes);
    const xml = new TextDecoder().decode(files['xl/worksheets/sheet1.xml'].data);
    const cells = new Map();
    const cellRegex = /<c\b([^/>]*)\/>|<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
    let m;
    while ((m = cellRegex.exec(xml)) !== null) {
      const attrs = m[1] ?? m[2] ?? '';
      const body = m[3] ?? '';
      const ref = attrs.match(/\br="([A-Z]+\d+)"/i)?.[1];
      const isStr = /\bt="inlineStr"/.test(attrs);
      const tVal = body.match(/<is><t>([\s\S]*?)<\/t><\/is>/)?.[1] ?? null;
      const vVal = body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? null;
      if (ref) cells.set(ref, { isStr, tVal, vVal, attrs });
    }
    return cells;
  };

  // 1. Export All XLSX (exportReturnAllXlsx)
  const allBytes = exportReturnAllXlsx(db, retRec);
  const allCells = extractCellMap(allBytes);
  // Row 1: Sec 1 header, Row 2: Sec 1 data ('250' text in B2, 250 numeric in C2)
  assert.equal(allCells.get('A1').isStr, true);
  assert.equal(allCells.get('B1').isStr, true);
  assert.equal(allCells.get('C1').isStr, true);
  assert.equal(allCells.get('B2').isStr, true);
  assert.equal(allCells.get('B2').tVal, '250');
  assert.equal(allCells.get('C2').isStr, false);
  assert.equal(allCells.get('C2').vVal, '250');
  // Row 4: Sec 2 heading (all text), Row 5: Sec 2 data (250 numeric in B5, '250' text in C5)
  assert.equal(allCells.get('A4').isStr, true);
  assert.equal(allCells.get('B4').isStr, true);
  assert.equal(allCells.get('C4').isStr, true);
  assert.equal(allCells.get('B5').isStr, false);
  assert.equal(allCells.get('B5').vVal, '250');
  assert.equal(allCells.get('C5').isStr, true);
  assert.equal(allCells.get('C5').tVal, '250');
  // Row 7: Checks heading, Rows 8+: Checks rows (all explicit text)
  assert.equal(allCells.get('A7').isStr, true);
  assert.equal(allCells.get('B7').isStr, true);
  assert.equal(allCells.get('C7').isStr, true);
  assert.equal(allCells.get('D7').isStr, true);
  for (let r = 8; r <= 13; r += 1) {
    for (const col of ['A', 'B', 'C', 'D']) {
      assert.equal(allCells.get(`${col}${r}`).isStr, true, `Check cell ${col}${r} must be text`);
    }
  }

  // 2. TaxReportTable Export XLSX button
  const { makeEl } = setupDom();
  const origCreateEl = globalThis.document.createElement;
  const origCreateNs = globalThis.document.createElementNS;
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  let capturedBlob = null;
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  globalThis.document.createElement = (tag) => {
    const el = makeEl(tag);
    el.click = () => {};
    return el;
  };
  URL.createObjectURL = (blob) => {
    capturedBlob = blob;
    return 'blob:tax-report-export';
  };
  URL.revokeObjectURL = () => {};

  try {
    const { TaxReportTable } = await import('./views/Reports.jsx');
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const host = makeEl('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    try {
      await React.act(async () => {
        root.render(React.createElement(TaxReportTable, {
          db,
          period: { from: '2030-01-01', to: '2030-01-31', company_id: 1 },
          returnRecord: retRec,
        }));
      });
      const exportBtn = find(host, (n) => n.tagName === 'BUTTON' && textOf(n).trim() === 'Export XLSX');
      assert.ok(exportBtn);
      await React.act(async () => props(exportBtn).onClick());
      assert.ok(capturedBlob, 'Export XLSX clicked and generated a Blob');
      const reportBytes = new Uint8Array(await capturedBlob.arrayBuffer());
      const reportCells = extractCellMap(reportBytes);

      assert.equal(reportCells.get('B2').isStr, true);
      assert.equal(reportCells.get('B2').tVal, '250');
      assert.equal(reportCells.get('C2').isStr, false);
      assert.equal(reportCells.get('C2').vVal, '250');
      assert.equal(reportCells.get('A4').isStr, true);
      assert.equal(reportCells.get('B4').isStr, true);
      assert.equal(reportCells.get('C4').isStr, true);
      assert.equal(reportCells.get('B5').isStr, false);
      assert.equal(reportCells.get('B5').vVal, '250');
      assert.equal(reportCells.get('C5').isStr, true);
      assert.equal(reportCells.get('C5').tVal, '250');
    } finally {
      await React.act(async () => root.unmount());
    }
  } finally {
    globalThis.document.createElement = origCreateEl;
    globalThis.document.createElementNS = origCreateNs;
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
  }
});

test('evidence_key privacy: tax-unit return checks store only opaque v1 sha256 digest and no member-company ids or amounts', () => {
  let db = setupCleanCompanyEnv(seed(), { countryName: 'Egypt', vat: 'EG-MAIN' }).db;
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'Member Co 2', country: 'Egypt', vat: 'EG-MEM2' });
  db = c2.db;

  const egypt = search(db, 'res.country').find((c) => c.name === 'Egypt');
  const ksa = search(db, 'res.country').find((c) => c.code === 'SA' || c.name === 'Saudi Arabia');
  const vatType1 = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const vatType2 = search(db, 'account.return.type').find((t) => t.company_id === c2.id && t.category === 'account_return');
  const unit = create(db, 'account.tax.unit', {
    name: 'Privacy Unit',
    country_id: egypt.id,
    vat: 'EG-UNIT-PRIV',
    company_ids: [1, c2.id],
    main_company_id: 1,
    member_return_type_ids: [{ company_id: c2.id, type_id: vatType2.id }],
  });
  db = unit.db;

  // Create anomalies exclusively in member company 2 with distinctive amounts
  const bankJournal2 = search(db, 'account.journal').find((j) => j.company_id === c2.id && j.type === 'bank');
  db = create(db, 'account.bank.statement.line', {
    journal_id: bankJournal2.id,
    company_id: c2.id,
    date: '2030-02-10',
    payment_ref: 'Member Unmatched',
    amount: 9876.54,
  }).db;

  const bill2 = create(db, 'account.move', {
    company_id: c2.id,
    move_type: 'in_invoice',
    partner_id: 2,
    invoice_date: '2030-02-11',
    invoice_line_ids: [{ qty: 1, price_unit: 5432.11 }],
  });
  db = postMove(bill2.db, bill2.id);

  db = create(db, 'account.move', {
    company_id: c2.id,
    move_type: 'entry',
    state: 'draft',
    date: '2030-02-12',
    line_ids: [
      { account_id: accountId(db, '101401', c2.id), debit: 333.33, credit: 0 },
      { account_id: accountId(db, '400000', c2.id), debit: 0, credit: 333.33 },
    ],
  }).db;

  const ksaTax = create(db, 'account.tax', {
    name: 'KSA Foreign 15%',
    type_tax_use: 'sale',
    amount: 15,
    country_id: ksa.id,
    company_id: c2.id,
  });
  db = ksaTax.db;
  const credit2 = create(db, 'account.move', {
    company_id: c2.id,
    move_type: 'out_refund',
    partner_id: 1,
    invoice_date: '2030-02-13',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 4321.12, ...taxSnapshot(read(db, 'account.tax', ksaTax.id)) }],
  });
  db = postMove(credit2.db, credit2.id);

  const ret = create(db, 'account.return', {
    name: 'Unit Privacy Return',
    type_id: vatType1.id,
    company_id: 1,
    tax_unit_id: unit.id,
    date_from: '2030-02-01',
    date_to: '2030-02-28',
  });
  db = refreshReturnChecks(ret.db, ret.id);

  // Restrict DB to user who can only read company 1 (not member company 2)
  const restrictedDb = restrictRecords(db, new Set([1]));
  assert.equal(read(restrictedDb, 'account.move', bill2.id), undefined, 'Member company bill is hidden from company 1 user');
  const visibleRet = read(restrictedDb, 'account.return', ret.id);
  assert.ok(visibleRet, 'Tax-unit return on main company 1 is readable');
  assert.equal(visibleRet.checks.length, 6);

  for (const chk of visibleRet.checks) {
    assert.match(chk.evidence_key, /^v1:[0-9a-f]{64}$/, `${chk.name} stores only v1 SHA-256 hex digest`);
    assert.deepEqual(Object.keys(chk.params ?? {}), chk.params ? ['count'] : [], `${chk.name} params expose nothing beyond count`);
  }

  const serialized = JSON.stringify(visibleRet.checks);
  for (const secret of ['9876.54', '5432.11', '4321.12', '333.33', 'Member Unmatched', 'KSA Foreign']) {
    assert.ok(!serialized.includes(secret), `Stored checks must not leak member-company detail "${secret}"`);
  }
});

test('evidence_key sync path (diffDb + applyDiff): >1000-char canonical evidence refreshes, approves, submits, and detects tail-item mutation', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const vatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const saleTax = search(db, 'account.tax').find((t) => (t.company_id ?? 1) === 1 && t.type_tax_use === 'sale' && Number(t.amount) > 0);
  const bankJournal = search(db, 'account.journal').find((j) => (j.company_id ?? 1) === 1 && j.type === 'bank');

  const inv = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2030-03-05',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 1000, ...taxSnapshot(saleTax) }],
  });
  db = postMove(inv.db, inv.id);

  // Create 150 unreconciled bank statement lines so canonical evidence easily exceeds 1000 chars
  const stmtIds = [];
  for (let i = 0; i < 150; i += 1) {
    const res = create(db, 'account.bank.statement.line', {
      journal_id: bankJournal.id,
      company_id: 1,
      date: '2030-03-10',
      payment_ref: `Unreconciled ${i}`,
      amount: round(100 + i * 0.01),
    });
    db = res.db;
    stmtIds.push(res.id);
  }
  const rawCanonicalSize = JSON.stringify({
    lines: stmtIds.map((id, i) => [id, round(100 + i * 0.01)]),
  }).length;
  assert.ok(rawCanonicalSize > 1000, `Canonical evidence size (${rawCanonicalSize}) exceeds 1000 chars`);

  const ret = create(db, 'account.return', {
    name: 'Long Evidence Sync Return',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2030-03-01',
    date_to: '2030-03-31',
  });
  let serverDb = ret.db;

  // Refresh via sync
  const refreshedClient = refreshReturnChecks(serverDb, ret.id);
  serverDb = applyDiff(serverDb, diffDb(serverDb, refreshedClient), { isAdmin: true });
  const bankIdx = read(serverDb, 'account.return', ret.id).checks.findIndex((c) => c.name === 'Bank Matching');
  const bankChk = read(serverDb, 'account.return', ret.id).checks[bankIdx];
  assert.match(bankChk.evidence_key, /^v1:[0-9a-f]{64}$/);
  assert.equal(bankChk.params.count, 150);
  assert.equal(bankChk.review_status, 'anomaly');

  // Approve and review via sync
  let clientDb = setReturnCheckReviewStatus(serverDb, ret.id, bankIdx, 'reviewed', { isAdmin: false });
  clientDb = reviewReturn(clientDb, ret.id);
  const reviewedServerDb = applyDiff(serverDb, diffDb(serverDb, clientDb), { isAdmin: true });
  assert.equal(read(reviewedServerDb, 'account.return', ret.id).state, 'reviewed');

  // Submit via sync succeeds even though canonical evidence > 1000 chars
  const submitClientDb = submitReturn(reviewedServerDb, ret.id);
  const submittedServerDb = applyDiff(reviewedServerDb, diffDb(reviewedServerDb, submitClientDb), { isAdmin: true });
  assert.equal(read(submittedServerDb, 'account.return', ret.id).state, 'submitted');

  // Changing one item near the end of the >1000-char list invalidates approval
  const mutatedServerDb = write(reviewedServerDb, 'account.bank.statement.line', stmtIds.at(-2), { amount: 9999.99 });
  assert.throws(
    () => applyDiff(mutatedServerDb, diffDb(reviewedServerDb, submitClientDb), { isAdmin: true }),
    /anomaly/i,
  );
  const refreshedAfterMutation = refreshReturnChecks(mutatedServerDb, ret.id);
  const mutatedBankChk = read(refreshedAfterMutation, 'account.return', ret.id).checks[bankIdx];
  assert.equal(mutatedBankChk.review_status, 'anomaly');
  assert.notEqual(mutatedBankChk.evidence_key, bankChk.evidence_key);
});

test('evidence_key canonical order: swapping display sequence of two negative rows in a custom VAT report keeps approval', () => {
  let db = setupCleanCompanyEnv(seed()).db;
  const saleTax = search(db, 'account.tax').find((t) => (t.company_id ?? 1) === 1 && t.type_tax_use === 'sale' && Number(t.amount) > 0);

  db = postEntry(db, {
    journal: 'MISC',
    company: 1,
    date: '2030-04-10',
    lines: [
      { account: '101401', debit: 250 },
      { account: '400000', credit: 250 },
    ],
  }).db;
  const inv = create(db, 'account.move', {
    company_id: 1,
    move_type: 'out_invoice',
    partner_id: 1,
    invoice_date: '2030-04-12',
    invoice_line_ids: [{ product_id: 5, qty: 1, price_unit: 1000, ...taxSnapshot(saleTax) }],
  });
  db = postMove(inv.db, inv.id);

  const rep = create(db, 'account.report', {
    name: 'Reorderable Custom VAT Report',
    availability_condition: 'always',
    column_ids: [{ name: 'Tax Amount', expression_label: 'tax_amt', figure_type: 'monetary' }],
  });
  db = rep.db;

  const lineA = create(db, 'account.report.line', {
    report_id: rep.id,
    name: 'Negative Line A',
    code: 'NEG_A',
    sequence: 10,
    company_id: 1,
  });
  db = lineA.db;
  db = create(db, 'account.report.expression', {
    report_line_id: lineA.id,
    company_id: 1,
    label: 'tax_amt',
    engine: 'account_codes',
    formula: '400000',
  }).db;

  const lineB = create(db, 'account.report.line', {
    report_id: rep.id,
    name: 'Negative Line B',
    code: 'NEG_B',
    sequence: 20,
    company_id: 1,
  });
  db = lineB.db;
  db = create(db, 'account.report.expression', {
    report_line_id: lineB.id,
    company_id: 1,
    label: 'tax_amt',
    engine: 'aggregation',
    formula: 'NEG_A.tax_amt * 2',
  }).db;

  const baseVatType = search(db, 'account.return.type').find((t) => (t.company_id ?? 1) === 1 && t.category === 'account_return');
  const rt = create(db, 'account.return.type', {
    name: 'Custom VAT Reorder Type',
    category: 'account_return',
    company_id: 1,
    report_id: rep.id,
    payment_partner_id: baseVatType.payment_partner_id,
    tax_payable_account_id: baseVatType.tax_payable_account_id,
    tax_receivable_account_id: baseVatType.tax_receivable_account_id,
  });
  db = rt.db;

  const ret = create(db, 'account.return', {
    name: 'Custom VAT Reorder Return',
    type_id: rt.id,
    company_id: 1,
    date_from: '2030-04-01',
    date_to: '2030-04-30',
  });
  db = refreshReturnChecks(ret.db, ret.id);

  const negIdx = read(db, 'account.return', ret.id).checks.findIndex((c) => c.name === 'No negative amount in VAT report');
  const negCheckBefore = read(db, 'account.return', ret.id).checks[negIdx];
  assert.equal(negCheckBefore.status, 'failed');
  assert.equal(negCheckBefore.params.count, 2);

  // Confirm initial presentation order is [NEG_A, NEG_B]
  const evalBefore = evaluateReturnCustomReport(db, read(db, 'account.report', rep.id), { from: '2030-04-01', to: '2030-04-30' }, [1]);
  assert.deepEqual(evalBefore[0].data.rows.map((r) => r.code), ['NEG_A', 'NEG_B']);

  db = setReturnCheckReviewStatus(db, ret.id, negIdx, 'reviewed', { isAdmin: false });
  db = reviewReturn(db, ret.id);
  assert.equal(read(db, 'account.return', ret.id).state, 'reviewed');

  // Swap display sequence of the two negative rows without changing values
  db = write(db, 'account.report.line', lineA.id, { sequence: 20 });
  db = write(db, 'account.report.line', lineB.id, { sequence: 10 });
  const evalAfter = evaluateReturnCustomReport(db, read(db, 'account.report', rep.id), { from: '2030-04-01', to: '2030-04-30' }, [1]);
  assert.deepEqual(evalAfter[0].data.rows.map((r) => r.code), ['NEG_B', 'NEG_A']);

  // Refresh and submit via diffDb + applyDiff: approval and evidence_key are preserved
  db = refreshReturnChecks(db, ret.id);
  const negCheckAfter = read(db, 'account.return', ret.id).checks[negIdx];
  assert.equal(negCheckAfter.evidence_key, negCheckBefore.evidence_key);
  assert.equal(negCheckAfter.review_status, 'reviewed');

  const submitted = submitReturn(db, ret.id);
  const synced = applyDiff(db, diffDb(db, submitted), { isAdmin: true });
  assert.equal(read(synced, 'account.return', ret.id).state, 'submitted');
});
