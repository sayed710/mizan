import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
import { readXlsx } from './xlsx.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { translate } from './i18n.js';
import {
  buildReturnAllXlsxRows,
  computeAuditChecks,
  computeReturnChecks,
  defaultCheckReviewStatus,
  exportReturnAllXlsx,
  markReturnAsCompleted,
  payReturn,
  refreshReturnChecks,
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
  assert.match(byName('Bank Matching').message, /\b1\b/);

  assert.equal(byName('Bill attachments').status, 'failed');
  assert.equal(byName('Bill attachments').review_status, 'anomaly');
  assert.match(byName('Bill attachments').message, /\b1\b/);

  assert.equal(byName('Company data').status, 'failed');
  assert.equal(byName('Company data').review_status, 'anomaly');
  assert.match(byName('Company data').message, /\b1\b/);

  assert.equal(byName('Draft Entries').status, 'warning');
  assert.equal(byName('Draft Entries').review_status, 'anomaly');
  assert.match(byName('Draft Entries').message, /\b1\b/);

  assert.equal(byName('No negative amount in VAT report').status, 'failed');
  assert.equal(byName('No negative amount in VAT report').review_status, 'anomaly');
  assert.match(byName('No negative amount in VAT report').message, /\b1\b/);

  assert.equal(byName('Taxes and countries matching').status, 'failed');
  assert.equal(byName('Taxes and countries matching').review_status, 'anomaly');
  assert.match(byName('Taxes and countries matching').message, /\b1\b/);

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
  let db = seed();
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
  assert.equal(SCHEMA_VERSION, 96);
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
  assert.equal(migrated.schema_version, 96);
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
