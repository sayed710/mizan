import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { create, read, search, setActiveAudit, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { journalItems, postEntry } from './models/ledger.js';
import { bookToAccount } from './models/bank.js';
import { closableTaxPayable, freezeLegacyClosingRefs } from './models/finance.js';
import { postMove } from './models/accounting.js';
import { taxSnapshot } from './models/taxes.js';
import { models } from './models/index.js';
import { findStatementReport, compareConfigurableReport } from './models/configurableReports.js';
import { ensureStatementReports } from './models/statementReports.js';
import { accountInCompany } from './models/account-company.js';
import { createCompanyWithDefaultInvoiceJournals } from './test-support/accounting-company.js';
import { accountId } from './models/ledger.js';
import {
  AUDIT_ACCOUNT_STATUSES,
  AUDIT_CYCLES_SEED,
  accountAuditStatus,
  ensureAuditReturnType,
  ensureReturnTypes,
  payReturn,
  refreshReturnChecks,
  reviewReturn,
  resetReturnToDraft,
  setAccountAuditStatus,
  submitReturn,
} from './models/taxreturn.js';
import { SCHEMA_VERSION, migrate } from './migrations.js';
import { checkBackup } from './backup.js';
import { fromCsv, importCsvRows, toCsv } from './csv.js';
import { translate } from './i18n.js';
import { find, setupDom } from './test-support/dom.js';

const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const child of node.childNodes ?? []) findAll(child, pred, out);
  return out;
}

function createAuditWorkingFile(db, {
  name = 'FY Audit 2026',
  company_id = 1,
  date_from = '2026-01-01',
  date_to = '2026-12-31',
  cycle_ids = [],
} = {}) {
  const { db: withType, typeId } = ensureAuditReturnType(db, company_id);
  const { db: nextDb, id: auditId } = create(withType, 'account.return', {
    name,
    type_id: typeId,
    company_id,
    date_from,
    date_to,
    cycle_ids,
  });
  return { db: nextDb, auditId, typeId };
}

test('1. Create audit working file, mark accounts reviewed/supervised/anomaly from report lines, counts and account.audit_status update', async () => {
  let db = ensureStatementReports(seed());
  const revAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  const expAcc = search(db, 'account.account').find((a) => a.account_type === 'expense' && accountInCompany(a, 1));
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const cashAcc = bankJournal ? read(db, 'account.account', bankJournal.default_account_id) : null;
  const miscJournal = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  assert.ok(revAcc && expAcc && cashAcc && miscJournal);

  // Zero-balance account in another period should not count in audit_balances_count.
  db = postEntry(db, {
    date: '2026-03-10',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'AUD-1',
    lines: [
      { account_id: cashAcc.id, debit: 500, credit: 0 },
      { account_id: revAcc.id, debit: 0, credit: 500 },
    ],
  }).db;
  db = postEntry(db, {
    date: '2026-03-15',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'AUD-2',
    lines: [
      { account_id: expAcc.id, debit: 200, credit: 0 },
      { account_id: cashAcc.id, debit: 0, credit: 200 },
    ],
  }).db;

  const created = createAuditWorkingFile(db, {
    name: 'Audit Q1 2026',
    company_id: 1,
    date_from: '2026-03-01',
    date_to: '2026-03-31',
  });
  db = created.db;
  const auditId = created.auditId;

  // Before any status rows, account.audit_status computes 'todo' and counts match the Balance Sheet's non-zero accounts.
  setActiveAudit(auditId);
  try {
    assert.equal(read(db, 'account.account', revAcc.id).audit_status, 'todo');
  } finally {
    setActiveAudit(null);
  }
  const bsReport = findStatementReport(db, 'balance', 1);
  const bsData = compareConfigurableReport(
    db,
    bsReport,
    [{ from: '', to: '2026-03-31', label: '' }],
    { from: '', to: '2026-03-31' },
    null,
    { companyIds: [1], includeUnposted: false, hideZeroLines: bsReport.filter_hide_0_lines === 'by_default', includeZeroRows: false },
  );
  const expectedBsAccounts = new Set();
  for (const row of bsData.rows ?? []) {
    for (const accRow of row.accountRows ?? []) {
      if (accRow.account?.id && (accRow.values ?? []).some((v) => Math.abs(Number(v) || 0) >= 0.005)) {
        expectedBsAccounts.add(accRow.account.id);
      }
    }
  }
  let audit = read(db, 'account.return', auditId);
  assert.ok(expectedBsAccounts.has(revAcc.id) && expectedBsAccounts.has(expAcc.id) && expectedBsAccounts.has(cashAcc.id));
  assert.equal(audit.audit_balances_count, expectedBsAccounts.size);
  assert.equal(audit.audit_balances_completed_count, 0);

  // Render ConfigurableReportPage for Balance Sheet / P&L opened from the audit working file.
  const pnlReport = findStatementReport(db, 'pnl', 1);
  assert.equal(pnlReport.allow_account_audit_status_on_lines, true);
  assert.equal(bsReport.allow_account_audit_status_on_lines, true);

  setupDom();
  const React = await import('react');
  const ReactDOMClient = await import('react-dom/client');
  const { initStore, getDb } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  await initStore();
  // Seed store db directly via commit after initStore
  const { commit } = await import('./store.js');
  await React.act(async () => { commit(db); });

  const container = document.createElement('div');
  container.ownerDocument = globalThis.document;
  const root = ReactDOMClient.createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(ConfigurableReportPage, {
        id: pnlReport.id,
        params: new URLSearchParams(`audit_id=${auditId}`),
      }));
    });

    // Unfold all lines so account detail rows and status selectors render.
    const unfoldBtn = findAll(container, (el) => el.tagName === 'BUTTON' && el.textContent?.includes('Unfold'))[0];
    if (unfoldBtn) {
      await React.act(async () => { props(unfoldBtn).onClick(); });
    }

    const banner = find(container, (el) => String(el.className || '').includes('audit-report-banner'));
    assert.ok(banner, 'audit banner shown when opened from audit working file');

    const revRow = findAll(container, (el) => el.tagName === 'TR' && el.textContent?.includes(revAcc.code))[0];
    const expRow = findAll(container, (el) => el.tagName === 'TR' && el.textContent?.includes(expAcc.code))[0];
    const revSelect = revRow ? findAll(revRow, (el) => el.tagName === 'SELECT' && String(el.className || '').includes('audit-status-select'))[0] : null;
    const expSelect = expRow ? findAll(expRow, (el) => el.tagName === 'SELECT' && String(el.className || '').includes('audit-status-select'))[0] : null;
    assert.ok(revSelect && expSelect, 'status selectors found for accounts with activity in the audit period');

    // Mark revenue reviewed and expense anomaly directly from the report UI.
    await React.act(async () => {
      props(revSelect).onChange({ stopPropagation: () => {}, target: { value: 'reviewed' } });
    });
    await React.act(async () => {
      props(expSelect).onChange({ stopPropagation: () => {}, target: { value: 'anomaly' } });
    });
    db = getDb();
    audit = read(db, 'account.return', auditId);
    assert.equal(audit.audit_balances_completed_count, 1, 'only reviewed counts as completed, anomaly does not');
    assert.equal(audit.audit_account_status_ids.length, 2);

    // Mark cash account supervised programmatically -> 2 completed out of total.
    db = setAccountAuditStatus(db, auditId, cashAcc.id, 'supervised');
    audit = read(db, 'account.return', auditId);
    assert.equal(audit.audit_balances_count, expectedBsAccounts.size);
    assert.equal(audit.audit_balances_completed_count, 2);
    assert.equal(accountAuditStatus(db, cashAcc.id, auditId), 'supervised');
    assert.equal(read({ ...db, context: { audit_id: auditId } }, 'account.account', cashAcc.id).audit_status, 'supervised');
    assert.equal(read({ ...db, context: { audit_id: auditId } }, 'account.account', cashAcc.id).account_status.length, 1);

    // When allow_account_audit_status_on_lines is false, status selectors must NOT render even with audit_id.
    await React.act(async () => {
      commit(write(db, 'account.report', pnlReport.id, { allow_account_audit_status_on_lines: false }));
    });
    await React.act(async () => {
      root.render(React.createElement(ConfigurableReportPage, {
        id: pnlReport.id,
        params: new URLSearchParams(`audit_id=${auditId}`),
      }));
    });
    const selectsHidden = findAll(container, (el) => el.tagName === 'SELECT' && String(el.className || '').includes('audit-status-select'));
    assert.equal(selectsHidden.length, 0, 'status selectors hidden when allow_account_audit_status_on_lines is false');
  } finally {
    await React.act(async () => { root.unmount(); });
  }
});

test('2. Done audit is locked against creating, editing, or deleting status rows (ORM and diffDb + applyDiff)', () => {
  const base0 = seed();
  const acc1 = search(base0, 'account.account').find((a) => accountInCompany(a, 1));
  const acc2 = search(base0, 'account.account').find((a) => a.id !== acc1.id && accountInCompany(a, 1));
  const { db: withAudit, auditId } = createAuditWorkingFile(base0, { company_id: 1 });
  const withStatus = setAccountAuditStatus(withAudit, auditId, acc1.id, 'reviewed');
  const statusRow = withStatus.records['account.audit.account.status'][0];
  const doneDb = write(withStatus, 'account.return', auditId, { audit_status: 'done' });

  // Direct ORM operations fail when audit is done.
  assert.throws(() => setAccountAuditStatus(doneDb, auditId, acc1.id, 'anomaly'), /done/i);
  assert.throws(() => create(doneDb, 'account.audit.account.status', { audit_id: auditId, account_id: acc2.id, status: 'reviewed' }), /done/i);
  assert.throws(() => write(doneDb, 'account.audit.account.status', statusRow.id, { status: 'supervised' }), /done/i);
  assert.throws(() => unlink(doneDb, 'account.audit.account.status', [statusRow.id]), /done/i);

  // Sync applyDiff without ctx.internal enforces the exact same done lock.
  const insertAttempt = {
    upserts: {
      'account.audit.account.status': [{ id: 999, audit_id: auditId, account_id: acc2.id, company_id: 1, status: 'reviewed' }],
    },
  };
  assert.throws(() => applyDiff(doneDb, insertAttempt, { author: 'userA', isAdmin: false }), /done/i);

  const editAttempt = diffDb(doneDb, {
    ...doneDb,
    records: {
      ...doneDb.records,
      'account.audit.account.status': [{ ...statusRow, status: 'anomaly' }],
    },
  });
  assert.throws(() => applyDiff(doneDb, editAttempt, { author: 'userA', isAdmin: false }), /done/i);

  const deleteAttempt = { deletes: { 'account.audit.account.status': [statusRow.id] } };
  assert.throws(() => applyDiff(doneDb, deleteAttempt, { author: 'userA', isAdmin: false }), /done/i);

  // Resetting audit back to ongoing allows edits again.
  const reopened = write(doneDb, 'account.return', auditId, { audit_status: 'ongoing' });
  const updated = setAccountAuditStatus(reopened, auditId, acc1.id, 'supervised');
  assert.equal(accountAuditStatus(updated, acc1.id, auditId), 'supervised');
});

test('3. Multi-company and diff-verifiable guards reject foreign accounts, non-audit returns, duplicates, foreign advance accounts, and mismatched partner banks', () => {
  let db = seed();
  const c2 = create(db, 'res.company', { name: 'Branch Co' });
  db = c2.db;
  const company2Id = c2.id;
  const c2OnlyAcc = create(db, 'account.account', {
    name: 'Branch Only Expense',
    code: '699900',
    account_type: 'expense',
    company_id: company2Id,
  });
  db = c2OnlyAcc.db;

  const { db: withAudit, auditId } = createAuditWorkingFile(db, { company_id: 1 });
  db = withAudit;

  // Reject creating a status row for another company's account via diffDb + applyDiff (no ctx.internal).
  const foreignAccDiff = {
    upserts: {
      'account.audit.account.status': [{
        id: 500,
        audit_id: auditId,
        account_id: c2OnlyAcc.id,
        company_id: 1,
        status: 'reviewed',
      }],
    },
  };
  assert.throws(() => applyDiff(db, foreignAccDiff, { author: 'auditor', isAdmin: false }), /company/i);

  // Reject creating a status row on a non-audit tax return.
  const vatType = search(db, 'account.return.type').find((rt) => rt.kind !== 'audit' && (rt.company_id ?? 1) === 1);
  assert.ok(vatType);
  const vatRet = create(db, 'account.return', {
    name: 'VAT Non-Audit',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2026-01-01',
    date_to: '2026-03-31',
  });
  db = vatRet.db;
  const c1Acc = search(db, 'account.account').find((a) => accountInCompany(a, 1));
  const nonAuditDiff = {
    upserts: {
      'account.audit.account.status': [{
        id: 501,
        audit_id: vatRet.id,
        account_id: c1Acc.id,
        company_id: 1,
        status: 'reviewed',
      }],
    },
  };
  assert.throws(() => applyDiff(db, nonAuditDiff, { author: 'auditor', isAdmin: false }), /audit working file/i);

  // Reject duplicate (audit_id, account_id) status row via applyDiff.
  const withOne = setAccountAuditStatus(db, auditId, c1Acc.id, 'reviewed');
  const dupDiff = {
    upserts: {
      'account.audit.account.status': [{
        id: 502,
        audit_id: auditId,
        account_id: c1Acc.id,
        company_id: 1,
        status: 'anomaly',
      }],
    },
  };
  assert.throws(() => applyDiff(withOne, dupDiff, { author: 'auditor', isAdmin: false }), /already exists/i);

  // Reject advance_tax_payment_account_id belonging to another company on account.return.type via diffDb + applyDiff.
  const forgedAdvanceDiff = {
    upserts: {
      'account.return.type': [{ ...vatType, advance_tax_payment_account_id: c2OnlyAcc.id }],
    },
  };
  assert.throws(() => applyDiff(db, forgedAdvanceDiff, { author: 'acct', isAdmin: false }), /Advance Account/i);

  // Reject payment_partner_bank_id belonging to a different partner when payment_partner_id is set.
  const p1 = search(db, 'res.partner')[0];
  const p2 = search(db, 'res.partner')[1];
  const b2 = create(db, 'res.partner.bank', { account_number: 'EG99000100020003', partner_id: p2.id, company_id: 1, allow_out_payment: true });
  const withAuth = write(b2.db, 'account.return.type', vatType.id, { payment_partner_id: p1.id });
  const forgedBankDiff = {
    upserts: {
      'account.return.type': [{ ...read(withAuth, 'account.return.type', vatType.id), payment_partner_bank_id: b2.id }],
    },
  };
  assert.throws(() => applyDiff(withAuth, forgedBankDiff, { author: 'acct', isAdmin: false }), /Payment Partner Bank/i);
});

test('4. Offline sync of status rows by two users reports duplicate/stale conflicts and merges distinct accounts cleanly', () => {
  const base0 = seed();
  const [acc1, acc2] = search(base0, 'account.account').filter((a) => accountInCompany(a, 1));
  assert.ok(acc1 && acc2);
  const { db: base, auditId } = createAuditWorkingFile(base0, { company_id: 1 });

  // Scenario A: Both offline users create a status row for the SAME (audit_id, account_id) independently.
  const userA = applyDiff(base, {
    upserts: {
      'account.audit.account.status': [{ id: 1001, audit_id: auditId, account_id: acc1.id, company_id: 1, status: 'reviewed' }],
    },
  }, { author: 'userA', isAdmin: false });
  assert.equal(accountAuditStatus(userA, acc1.id, auditId), 'reviewed');

  assert.throws(() => applyDiff(userA, {
    upserts: {
      'account.audit.account.status': [{ id: 1002, audit_id: auditId, account_id: acc1.id, company_id: 1, status: 'anomaly' }],
    },
  }, { author: 'userB', isAdmin: false }), /already exists/i);

  // Scenario B: Both offline users concurrently update the SAME existing status row -> ConflictError on second applyDiff.
  const clientA = write(userA, 'account.audit.account.status', 1001, { status: 'supervised' });
  const clientB = write(userA, 'account.audit.account.status', 1001, { status: 'anomaly' });
  const serverAfterA = applyDiff(userA, diffDb(userA, clientA), { author: 'userA', isAdmin: false });
  assert.throws(
    () => applyDiff(serverAfterA, diffDb(userA, clientB), { author: 'userB', isAdmin: false }),
    (err) => err?.conflict === true && /changed by someone else \(status\)/.test(err.message),
  );

  // Scenario C: Distinct accounts edited offline by two users merge without conflict.
  const userB = applyDiff(serverAfterA, {
    upserts: {
      'account.audit.account.status': [{ id: 1003, audit_id: auditId, account_id: acc2.id, company_id: 1, status: 'anomaly' }],
    },
  }, { author: 'userB', isAdmin: false });
  assert.equal(accountAuditStatus(userB, acc1.id, auditId), 'supervised');
  assert.equal(accountAuditStatus(userB, acc2.id, auditId), 'anomaly');
});

test('5. Advance payment reduces tax closing and balances out the advance account, period_amount_to_pay excludes advance, and payment_partner_bank_id is used on payment', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-TAX-001', country: 'Egypt' });
  const vatType = search(db, 'account.return.type').find((rt) => (rt.company_id ?? 1) === 1 && rt.name === 'VAT Return')
    ?? search(db, 'account.return.type').find((rt) => rt.kind !== 'audit' && (rt.company_id ?? 1) === 1);
  assert.ok(vatType);

  const taxAuthority = search(db, 'res.partner').find((p) => p.is_company) ?? search(db, 'res.partner')[0];
  const authBank = create(db, 'res.partner.bank', {
    account_number: 'EG12000100020004',
    partner_id: taxAuthority.id,
    company_id: 1,
    allow_out_payment: true,
  });
  db = authBank.db;

  const advanceAcc = create(db, 'account.account', {
    name: 'Tax Advance Prepayment',
    code: '115500',
    account_type: 'asset_current',
    company_id: 1,
  });
  db = advanceAcc.db;

  db = write(db, 'account.return.type', vatType.id, {
    advance_tax_payment_account_id: advanceAcc.id,
    payment_partner_id: taxAuthority.id,
    payment_partner_bank_id: authBank.id,
  });

  // Verify company_advance_tax_payment_account_id computed field resolves properly.
  assert.equal(read(db, 'account.return.type', vatType.id).company_advance_tax_payment_account_id, advanceAcc.id);

  // Book a sale with 14% VAT in Q1 2026: base 1000 -> VAT payable 140.
  const customer = search(db, 'res.partner').find((p) => p.id !== taxAuthority.id);
  const saleTax = search(db, 'account.tax').find((tx) => tx.type_tax_use === 'sale' && tx.amount === 14 && (tx.company_id ?? 1) === 1);
  const incomeAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  const saleJournal = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === 1);
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const miscJournal = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  const bankAcc = bankJournal ? read(db, 'account.account', bankJournal.default_account_id) : null;
  assert.ok(saleTax && incomeAcc && saleJournal && bankJournal && miscJournal && bankAcc);

  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: customer.id,
    journal_id: saleJournal.id,
    company_id: 1,
    invoice_date: '2026-02-10',
    date: '2026-02-10',
    invoice_line_ids: [{ name: 'Consulting', account_id: incomeAcc.id, qty: 1, price_unit: 1000, ...taxSnapshot(saleTax) }],
  });
  db = postMove(inv.db, inv.id);

  // Book a posted down-payment of 40 on the advance account inside the period [2026-01-01, 2026-03-31].
  db = postEntry(db, {
    date: '2026-02-20',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'TAX-ADV-Q1',
    lines: [
      { account_id: advanceAcc.id, debit: 40, credit: 0, name: 'Advance tax deposit' },
      { account_id: bankAcc.id, debit: 0, credit: 40, name: 'Advance tax bank transfer' },
    ],
  }).db;

  // Draft advance entry or out-of-period advance entry must NOT reduce the closing amount.
  const draftAdv = postEntry(db, {
    state: 'draft',
    date: '2026-02-22',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'DRAFT-ADV',
    lines: [
      { account_id: advanceAcc.id, debit: 15, credit: 0 },
      { account_id: bankAcc.id, debit: 0, credit: 15 },
    ],
  });
  db = draftAdv.db;
  db = postEntry(db, {
    date: '2026-04-05',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'OUTSIDE-ADV',
    lines: [
      { account_id: advanceAcc.id, debit: 25, credit: 0 },
      { account_id: bankAcc.id, debit: 0, credit: 25 },
    ],
  }).db;

  const ret = create(db, 'account.return', {
    name: 'VAT Q1 2026',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2026-01-01',
    date_to: '2026-03-31',
  });
  db = refreshReturnChecks(ret.db, ret.id);

  // Even while draft advance exists, period_amount_to_pay = 140 and closableTaxPayable = 100 (draft & out-of-period excluded).
  assert.equal(read(db, 'account.return', ret.id).period_amount_to_pay, 140);
  assert.equal(closableTaxPayable(db, read(db, 'account.return', ret.id)), 100);

  // Remove the draft entry before refreshing checks & reviewing the period (standard VAT review forbids open drafts).
  db = unlink(db, 'account.move', [draftAdv.moveId ?? draftAdv.id]);
  db = refreshReturnChecks(db, ret.id);

  // If seeded history triggered any period anomaly (e.g. taxes/countries), supervise as admin/manager before reviewing.
  const currentRet = read(db, 'account.return', ret.id);
  if ((currentRet.checks ?? []).some((c) => c.result === 'anomaly')) {
    db = write(
      db,
      'account.return',
      ret.id,
      { checks: currentRet.checks.map((c) => (c.result === 'anomaly' ? { ...c, review_status: 'supervised' } : c)) },
      { isAdmin: true },
    );
  }
  db = reviewReturn(db, ret.id);

  const retBeforeSubmit = read(db, 'account.return', ret.id);
  // period_amount_to_pay = 140 (own period tax payable before carry-over and advance payment)
  assert.equal(retBeforeSubmit.period_amount_to_pay, 140);
  // total_amount_to_pay = 140 - 40 advance = 100
  assert.equal(retBeforeSubmit.total_amount_to_pay, 100);

  // Submit return -> creates closing move that credits advanceAcc by 40 and posts 100 net tax payable.
  db = submitReturn(db, ret.id);
  const retAfterSubmit = read(db, 'account.return', ret.id);
  assert.ok(retAfterSubmit.closing_move_ids?.length);
  const closingMove = read(db, 'account.move', retAfterSubmit.closing_move_ids.at(-1));
  const advClosingLine = closingMove.line_ids.find((l) => l.account_id === advanceAcc.id);
  assert.ok(advClosingLine, 'closing entry balances out the advance tax payment account');
  assert.equal(advClosingLine.credit, 40);
  assert.equal(advClosingLine.debit, 0);

  const advanceMove = search(db, 'account.move').find((move) => move.ref === 'TAX-ADV-Q1');
  const offlineDraft = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) =>
    move.id === advanceMove.id ? { ...move, state: 'draft' } : move) } };
  assert.throws(() => applyDiff(db, diffDb(db, offlineDraft), { author: 'acct', isAdmin: false }), /Posted entries/i);
  assert.throws(() => write(db, 'account.move', advanceMove.id, { state: 'draft' }), /Posted entries/i);
  const correction = postEntry(db, {
    date: '2026-04-10', journal_id: miscJournal.id, company: 1, ref: 'ADV-CORRECTION',
    lines: [{ account_id: advanceAcc.id, credit: 5 }, { account_id: bankAcc.id, debit: 5 }],
  });
  assert.equal(read(correction.db, 'account.move', correction.moveId ?? correction.id).state, 'posted');
  const reset = resetReturnToDraft(db, ret.id);
  const resetOffline = { ...reset, records: { ...reset.records, 'account.move': reset.records['account.move'].map((move) =>
    move.id === advanceMove.id ? { ...move, state: 'draft' } : move) } };
  assert.equal(read(applyDiff(reset, diffDb(reset, resetOffline), { author: 'acct', isAdmin: false }), 'account.move', advanceMove.id).state, 'draft');

  // Pay return -> uses type.payment_partner_bank_id on the created payment.
  db = payReturn(db, ret.id, { journalId: bankJournal.id });
  const payments = search(db, 'account.payment').filter((p) => p.partner_id === taxAuthority.id);
  assert.ok(payments.length >= 1);
  assert.equal(payments.at(-1).partner_bank_id, authBank.id);
  assert.equal(payments.at(-1).amount, 100);
});

test('6. Cycles seeded cleanly, tags and form fields present on working file & return type', async () => {
  const db0 = seed();
  const cycles = search(db0, 'account.return.audit.cycle');
  assert.equal(cycles.length, AUDIT_CYCLES_SEED.length);
  for (const expected of AUDIT_CYCLES_SEED) {
    assert.ok(cycles.some((c) => c.code === expected.code && c.name === expected.name), `missing seeded cycle ${expected.code}`);
  }

  // Unique code guard via diffDb + applyDiff.
  assert.throws(() => applyDiff(db0, {
    upserts: { 'account.return.audit.cycle': [{ id: 901, name: 'Duplicate Code', code: 'sales' }] },
  }, { author: 'acct', isAdmin: false }), /unique/i);

  const cycleIds = cycles.slice(0, 2).map((c) => c.id);
  const { db, auditId, typeId } = createAuditWorkingFile(db0, { company_id: 1, cycle_ids: cycleIds });

  // Render FormView for both account.return (audit) and account.return.type to verify fields, tags, and counts.
  setupDom();
  const React = await import('react');
  const ReactDOMClient = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { FormView } = await import('./views/FormView.jsx');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await initStore();
  await React.act(async () => { commit(db); });

  const container = document.createElement('div');
  container.ownerDocument = globalThis.document;
  const root = ReactDOMClient.createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(FormView, {
        leaf: { model: 'account.return' },
        base: '#/accounting/tax-returns',
        id: auditId,
        params: new URLSearchParams('audit=1'),
      }));
    });
    const tags = findAll(container, (el) => String(el.className || '').includes('tag'));
    assert.ok(tags.length >= 2, 'audit cycle_ids rendered as tags on working file form');
    assert.ok(container.textContent.includes('Balances'), 'Balances smart button visible on audit working file');

    await React.act(async () => {
      root.render(React.createElement(FormView, {
        leaf: { model: 'account.return.type' },
        base: '#/accounting/return-types',
        id: typeId,
        params: new URLSearchParams(),
      }));
    });
    assert.ok(container.textContent.includes('Advance Account'), 'Advance Account field in return type form');
    assert.ok(container.textContent.includes('Payment Partner Bank'), 'Payment Partner Bank field in return type form');
  } finally {
    await React.act(async () => { root.unmount(); });
  }
});

test('7. Deleting an account or an ongoing audit working file cascades its status rows cleanly (ORM and applyDiff)', () => {
  const base0 = seed();
  const unusedAcc = create(base0, 'account.account', {
    name: 'Disposable Account',
    code: '688800',
    account_type: 'expense',
    company_id: 1,
  });
  const keepAcc = search(unusedAcc.db, 'account.account').find((a) => a.id !== unusedAcc.id && accountInCompany(a, 1));

  const a1 = createAuditWorkingFile(unusedAcc.db, { name: 'Audit A1', company_id: 1 });
  const a2 = createAuditWorkingFile(a1.db, { name: 'Audit A2', company_id: 1 });
  let db = setAccountAuditStatus(a2.db, a1.auditId, unusedAcc.id, 'reviewed');
  db = setAccountAuditStatus(db, a1.auditId, keepAcc.id, 'supervised');
  db = setAccountAuditStatus(db, a2.auditId, unusedAcc.id, 'anomaly');

  assert.equal(db.records['account.audit.account.status'].length, 3);

  // Deleting account via ORM cascades only its status rows.
  const afterAccUnlink = unlink(db, 'account.account', [unusedAcc.id]);
  assert.equal(afterAccUnlink.records['account.audit.account.status'].length, 1);
  assert.equal(afterAccUnlink.records['account.audit.account.status'][0].account_id, keepAcc.id);

  // Deleting account via sync applyDiff also cascades its status rows.
  const afterAccDiff = applyDiff(db, { deletes: { 'account.account': [unusedAcc.id] } }, { author: 'acct', isAdmin: false });
  assert.equal(afterAccDiff.records['account.audit.account.status'].length, 1);
  assert.equal(afterAccDiff.records['account.audit.account.status'][0].account_id, keepAcc.id);

  // Deleting an ongoing audit working file cascades its status rows via both ORM and applyDiff.
  const afterAuditUnlink = unlink(db, 'account.return', [a1.auditId]);
  assert.equal(afterAuditUnlink.records['account.audit.account.status'].length, 1);
  assert.equal(afterAuditUnlink.records['account.audit.account.status'][0].audit_id, a2.auditId);

  const afterAuditDiff = applyDiff(db, { deletes: { 'account.return': [a1.auditId] } }, { author: 'acct', isAdmin: false });
  assert.equal(afterAuditDiff.records['account.audit.account.status'].length, 1);
  assert.equal(afterAuditDiff.records['account.audit.account.status'][0].audit_id, a2.auditId);
});

test('8. Backup validation and CSV export/import cover new models account.audit.account.status and account.return.audit.cycle', async () => {
  const { exportTable } = await import('./views/ExportDialog.jsx');
  const base0 = seed();
  const acc = search(base0, 'account.account').find((a) => accountInCompany(a, 1));
  const { db: withAudit, auditId } = createAuditWorkingFile(base0, { company_id: 1 });
  const db = setAccountAuditStatus(withAudit, auditId, acc.id, 'reviewed');

  // checkBackup preserves both new tables cleanly.
  const checked = checkBackup(JSON.parse(JSON.stringify(db)));
  assert.equal(checked.records['account.audit.account.status'].length, 1);
  assert.equal(checked.records['account.audit.account.status'][0].status, 'reviewed');
  assert.equal(checked.records['account.return.audit.cycle'].length, AUDIT_CYCLES_SEED.length);

  // CSV export of both models produces clean headers and rows.
  const statusCsv = toCsv(exportTable(db, 'account.audit.account.status', db.records['account.audit.account.status'], ['audit_id', 'account_id', 'status', 'company_id'], false).rows);
  const parsedStatus = fromCsv(statusCsv);
  assert.equal(parsedStatus.length, 2);

  const cycleCsv = toCsv(exportTable(db, 'account.return.audit.cycle', db.records['account.return.audit.cycle'], ['name', 'code'], false).rows);
  const parsedCycles = fromCsv(cycleCsv);
  assert.equal(parsedCycles.length, AUDIT_CYCLES_SEED.length + 1);

  // CSV import of a new audit cycle works end to end.
  const customCycleRows = [['name', 'code'], ['ESG Compliance', 'esg_compliance']];
  const imported = importCsvRows(db, 'account.return.audit.cycle', () => ({}), customCycleRows);
  assert.equal(imported.count, 1);
  assert.ok(search(imported.db, 'account.return.audit.cycle').some((c) => c.code === 'esg_compliance'));
});

test('9. Migration 100 upgrades v97 databases, seeds cycles, backfills report/return/type fields, and keeps idempotency', () => {
  const current = ensureStatementReports(seed());
  assert.equal(current.schema_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 100);

  const { 'account.audit.account.status': _st, 'account.return.audit.cycle': _cy, ...restRecords } = current.records;
  const legacyV97 = {
    ...current,
    schema_version: 97,
    records: {
      ...restRecords,
      'account.report': (current.records['account.report'] ?? []).map(({ allow_account_audit_status_on_lines, ...r }) => r),
      'account.return.type': (current.records['account.return.type'] ?? []).map(({ advance_tax_payment_account_id, payment_partner_bank_id, ...rt }) => rt),
      'account.return': (current.records['account.return'] ?? []).map(({ cycle_ids, ...ret }) => ret),
    },
  };

  const migrated = migrate(legacyV97);
  assert.equal(migrated.schema_version, 100);
  assert.equal(migrated.records['account.return.audit.cycle'].length, AUDIT_CYCLES_SEED.length);
  assert.deepEqual(migrated.records['account.audit.account.status'], []);

  const pnl = findStatementReport(migrated, 'pnl', 1);
  const bs = findStatementReport(migrated, 'balance', 1);
  assert.equal(pnl.allow_account_audit_status_on_lines, true);
  assert.equal(bs.allow_account_audit_status_on_lines, true);
  assert.ok(migrated.records['account.return.type'].every((rt) => 'advance_tax_payment_account_id' in rt && 'payment_partner_bank_id' in rt));
  assert.ok(migrated.records['account.return'].every((ret) => Array.isArray(ret.cycle_ids)));
  assert.equal(migrate(migrated), migrated);
});

test('migration 100 seeds minimal databases without sequence collisions and is idempotent', () => {
  for (const seq of [undefined, { 'account.return.audit.cycle': 1 }]) {
    const existing = { id: 50, name: 'Custom cycle', code: 'custom' };
    const old = { schema_version: 99, records: { 'account.return.audit.cycle': [existing] }, ...(seq ? { seq } : {}) };
    const upgraded = migrate(old);
    const cycles = upgraded.records['account.return.audit.cycle'];
    assert.deepEqual(cycles[0], existing);
    assert.equal(cycles.length, AUDIT_CYCLES_SEED.length + 1);
    assert.equal(new Set(cycles.map((cycle) => cycle.id)).size, cycles.length);
    assert.ok(cycles.slice(1).every((cycle) => cycle.id > existing.id));
    assert.equal(upgraded.seq['account.return.audit.cycle'], Math.max(...cycles.map((cycle) => cycle.id)));
    assert.equal(migrate(upgraded), upgraded);
    assert.equal(old.records['account.return.audit.cycle'].length, 1);
  }
  const minimal = migrate({ schema_version: 99, records: {} });
  assert.equal(minimal.records['account.return.audit.cycle'].length, AUDIT_CYCLES_SEED.length);
  assert.equal(migrate(minimal), minimal);
});

test('10. Arabic translations, dark-mode CSS variables, and RTL attributes cover new audit/return UI elements', () => {
  assert.equal(Object.fromEntries(models['account.audit.account.status'].fields.status.options).todo, 'To Review');
  for (const label of [
    ...AUDIT_ACCOUNT_STATUSES.map(([, optionLabel]) => optionLabel),
    ...AUDIT_CYCLES_SEED.map((c) => c.name),
    'Advance Account',
    'Company Advance Account',
    'Payment Partner Bank',
    'Period Amount to Pay',
    'Allow Account Audit Status on Lines',
    'Audit Cycles',
    'Audit Account Statuses',
    'Balances Count',
    'Completed Balances',
    'Back to Working File',
    'Balances',
  ]) {
    const arText = translate(label, 'ar');
    assert.notEqual(arText, label, `missing Arabic translation for ${label}`);
    assert.ok(!arText.includes('?'), `bad Arabic text for ${label}`);
  }

  // CSS rules for .audit-* use CSS custom properties (var(--...)) without hardcoded hex colors and use logical RTL properties.
  const css = fs.readFileSync(new URL('./views.css', import.meta.url), 'utf8');
  const start = css.indexOf('.audit-report-banner');
  assert.ok(start >= 0, '.audit-report-banner style exists in views.css');
  const snippet = css.slice(start);
  assert.ok(!/#[0-9a-fA-F]{3,8}/.test(snippet), 'new audit CSS rules must use CSS variables only (no hex colors)');
  assert.ok(snippet.includes('var(--'), 'new audit CSS rules use CSS custom properties for dark mode compatibility');
  assert.ok(snippet.includes('margin-block-end'), 'new audit CSS rules use logical layout properties for RTL');
});

test('11. Submitted returns use closing snapshot so replacing or clearing advance account on return type stays payable (standalone & tax unit)', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-SNAP-1', country: 'Egypt' });
  const vatType = search(db, 'account.return.type').find((rt) => (rt.company_id ?? 1) === 1 && rt.name === 'VAT Return');
  const taxAuthority = search(db, 'res.partner').find((p) => p.is_company) ?? search(db, 'res.partner')[0];
  const customer = search(db, 'res.partner').find((p) => p.id !== taxAuthority.id);
  const saleTax = search(db, 'account.tax').find((tx) => tx.type_tax_use === 'sale' && tx.amount === 14 && (tx.company_id ?? 1) === 1);
  const incomeAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  const saleJournal = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === 1);
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const miscJournal = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  const bankAcc = read(db, 'account.account', bankJournal.default_account_id);

  const adv1 = create(db, 'account.account', { name: 'Advance Tax 1', code: '115510', account_type: 'asset_current', company_id: 1 });
  const adv2 = create(adv1.db, 'account.account', { name: 'Advance Tax 2', code: '115520', account_type: 'asset_current', company_id: 1 });
  db = write(adv2.db, 'account.return.type', vatType.id, {
    advance_tax_payment_account_id: adv1.id,
    payment_partner_id: taxAuthority.id,
  });

  const inv = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: customer.id,
    journal_id: saleJournal.id,
    company_id: 1,
    invoice_date: '2026-02-10',
    date: '2026-02-10',
    invoice_line_ids: [{ name: 'Item', account_id: incomeAcc.id, qty: 1, price_unit: 1000, ...taxSnapshot(saleTax) }],
  });
  db = postMove(inv.db, inv.id);
  db = postEntry(db, {
    date: '2026-02-15',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'ADV-SNAP-1',
    lines: [
      { account_id: adv1.id, debit: 40, credit: 0 },
      { account_id: bankAcc.id, debit: 0, credit: 40 },
    ],
  }).db;

  const ret = create(db, 'account.return', {
    name: 'VAT Snap',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2026-01-01',
    date_to: '2026-03-31',
  });
  db = refreshReturnChecks(ret.db, ret.id);
  db = reviewReturn(db, ret.id);
  db = submitReturn(db, ret.id);

  const submitted = read(db, 'account.return', ret.id);
  assert.equal(submitted.closing_advance_account_id, adv1.id);
  assert.equal(submitted.closing_advance_amount, 40);
  assert.deepEqual(submitted.closing_advance_snapshot, { 1: { account_id: adv1.id, amount: 40 } });

  // Replace then clear advance_tax_payment_account_id on return type AFTER submission -> payReturn still succeeds via diffDb + applyDiff.
  db = write(db, 'account.return.type', vatType.id, { advance_tax_payment_account_id: adv2.id });
  const paidViaReplace = applyDiff(db, diffDb(db, payReturn(db, ret.id)), { author: 'acct', isAdmin: false });
  assert.equal(read(paidViaReplace, 'account.return', ret.id).state, 'paid');

  const clearedDb = write(db, 'account.return.type', vatType.id, { advance_tax_payment_account_id: null });
  const paidViaClear = applyDiff(clearedDb, diffDb(clearedDb, payReturn(clearedDb, ret.id)), { author: 'acct', isAdmin: false });
  assert.equal(read(paidViaClear, 'account.return', ret.id).state, 'paid');
  const payRec = search(paidViaClear, 'account.payment').find((p) => p.return_id === ret.id);
  assert.equal(payRec.amount, 100);

  // Also test forged snapshot at submission via diffDb + applyDiff.
  const invQ2 = create(db, 'account.move', {
    move_type: 'out_invoice',
    partner_id: customer.id,
    journal_id: saleJournal.id,
    company_id: 1,
    invoice_date: '2026-05-10',
    date: '2026-05-10',
    invoice_line_ids: [{ name: 'Item Q2', account_id: incomeAcc.id, qty: 1, price_unit: 500, ...taxSnapshot(saleTax) }],
  });
  let q2Db = postMove(invQ2.db, invQ2.id);
  const q2Ret = create(q2Db, 'account.return', {
    name: 'VAT Q2 Forged Check',
    type_id: vatType.id,
    company_id: 1,
    date_from: '2026-04-01',
    date_to: '2026-06-30',
  });
  q2Db = reviewReturn(refreshReturnChecks(q2Ret.db, q2Ret.id), q2Ret.id);
  const q2Sub = submitReturn(q2Db, q2Ret.id);
  const q2Tampered = {
    ...q2Sub,
    records: {
      ...q2Sub.records,
      'account.return': q2Sub.records['account.return'].map((r) => (
        r.id === q2Ret.id ? { ...r, closing_advance_snapshot: { 1: { account_id: adv1.id, amount: 999 } } } : r
      )),
    },
  };
  assert.throws(() => applyDiff(q2Db, diffDb(q2Db, q2Tampered), { author: 'acct', isAdmin: false }), /closing/i);
});

test('12. Tax unit submission + clearing advance account + ineligible configured payment_partner_bank_id blocks standalone and tax-unit payments', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-TU-1', country: 'Egypt' });
  const c2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'TU Member Co', vat: 'EG-TU-2', country: 'Egypt' });
  db = ensureReturnTypes(c2.db);
  const c2Id = c2.id;

  const taxAuthority = search(db, 'res.partner').find((p) => p.is_company) ?? search(db, 'res.partner')[0];
  const authBank = create(db, 'res.partner.bank', {
    account_number: 'EG77000100020099',
    partner_id: taxAuthority.id,
    company_id: 1,
    allow_out_payment: true,
  });
  db = authBank.db;

  const mainType = search(db, 'account.return.type').find((rt) => (rt.company_id ?? 1) === 1 && rt.name === 'VAT Return');
  const memberType = search(db, 'account.return.type').find((rt) => (rt.company_id ?? 1) === c2Id && rt.name === 'VAT Return');
  assert.ok(mainType && memberType);

  const mainAdv = create(db, 'account.account', { name: 'Main Adv', code: '115610', account_type: 'asset_current', company_id: 1 });
  const memberAdv = create(mainAdv.db, 'account.account', { name: 'Member Adv', code: '115620', account_type: 'asset_current', company_id: c2Id });
  db = write(memberAdv.db, 'account.return.type', mainType.id, {
    advance_tax_payment_account_id: mainAdv.id,
    payment_partner_id: taxAuthority.id,
    payment_partner_bank_id: authBank.id,
  });
  db = write(db, 'account.return.type', memberType.id, {
    tax_payable_account_id: accountId(db, '251000', c2Id),
    tax_receivable_account_id: accountId(db, '131000', c2Id),
    advance_tax_payment_account_id: memberAdv.id,
    payment_partner_id: taxAuthority.id,
  });

  const unit = create(db, 'account.tax.unit', {
    name: 'EG Tax Unit',
    country_id: read(db, 'res.company', 1).country_id,
    company_ids: [1, c2Id],
    main_company_id: 1,
    vat: 'EG-TU-UNIT',
    member_return_type_ids: [{ company_id: c2Id, type_id: memberType.id }],
  });
  db = unit.db;

  const customer = search(db, 'res.partner').find((p) => p.id !== taxAuthority.id);
  const saleTax1 = search(db, 'account.tax').find((tx) => tx.type_tax_use === 'sale' && tx.amount === 14 && (tx.company_id ?? 1) === 1);
  const inc1 = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  const saleJ1 = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === 1);
  const saleJ2 = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === c2Id);
  const miscJ1 = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  const miscJ2 = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === c2Id);
  const bankJ1 = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const bankJ2 = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === c2Id);
  const bankAcc1 = read(db, 'account.account', bankJ1.default_account_id);
  const bankAcc2 = read(db, 'account.account', bankJ2.default_account_id);

  const inv1 = create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: customer.id, journal_id: saleJ1.id, company_id: 1,
    invoice_date: '2026-02-10', date: '2026-02-10',
    invoice_line_ids: [{ name: 'S1', account_id: inc1.id, qty: 1, price_unit: 1000, ...taxSnapshot(saleTax1) }],
  });
  db = postMove(inv1.db, inv1.id);
  const inv2 = create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: customer.id, journal_id: saleJ2.id, company_id: c2Id,
    invoice_date: '2026-02-12', date: '2026-02-12',
    invoice_line_ids: [{ name: 'S2', account_id: inc1.id, qty: 1, price_unit: 500, ...taxSnapshot(saleTax1) }],
  });
  db = postMove(inv2.db, inv2.id);
  db = postEntry(db, {
    date: '2026-02-15', journal_id: miscJ1.id, company: 1, ref: 'ADV-TU-1',
    lines: [{ account_id: mainAdv.id, debit: 30, credit: 0 }, { account_id: bankAcc1.id, debit: 0, credit: 30 }],
  }).db;
  db = postEntry(db, {
    date: '2026-02-16', journal_id: miscJ2.id, company: c2Id, ref: 'ADV-TU-2',
    lines: [{ account_id: memberAdv.id, debit: 20, credit: 0 }, { account_id: bankAcc2.id, debit: 0, credit: 20 }],
  }).db;

  const tuRet = create(db, 'account.return', {
    name: 'VAT TU Q1',
    type_id: mainType.id,
    company_id: 1,
    tax_unit_id: unit.id,
    date_from: '2026-01-01',
    date_to: '2026-03-31',
  });
  db = reviewReturn(refreshReturnChecks(tuRet.db, tuRet.id), tuRet.id);
  db = submitReturn(db, tuRet.id);

  for (const ref of ['ADV-TU-1', 'ADV-TU-2']) {
    const advance = search(db, 'account.move').find((move) => move.ref === ref);
    const offline = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) =>
      move.id === advance.id ? { ...move, state: 'draft' } : move) } };
    assert.throws(() => applyDiff(db, diffDb(db, offline), { author: 'acct', isAdmin: false }), /Posted entries/i);
  }

  // Clear both return types' advance accounts after submission.
  db = write(db, 'account.return.type', mainType.id, { advance_tax_payment_account_id: null });
  db = write(db, 'account.return.type', memberType.id, { advance_tax_payment_account_id: null });

  // Finding 2: Untrusted or inactive configured bank blocks tax-unit payReturn (does not silently omit partner_bank_id).
  const untrustedDb = write(db, 'res.partner.bank', authBank.id, { allow_out_payment: false });
  assert.throws(() => payReturn(untrustedDb, tuRet.id), /outbound payments/i);
  const inactiveDb = write(db, 'res.partner.bank', authBank.id, { active: false });
  assert.throws(() => payReturn(inactiveDb, tuRet.id), /invalid or inactive/i);

  // Standalone path also blocks ineligible bank.
  const stRet = create(untrustedDb, 'account.return', {
    name: 'VAT Standalone Bank Block',
    type_id: mainType.id,
    company_id: 1,
    date_from: '2026-04-01',
    date_to: '2026-06-30',
  });
  const stInv = create(stRet.db, 'account.move', {
    move_type: 'out_invoice', partner_id: customer.id, journal_id: saleJ1.id, company_id: 1,
    invoice_date: '2026-05-01', date: '2026-05-01',
    invoice_line_ids: [{ name: 'S3', account_id: inc1.id, qty: 1, price_unit: 200, ...taxSnapshot(saleTax1) }],
  });
  let stDb = postMove(stInv.db, stInv.id);
  stDb = submitReturn(reviewReturn(refreshReturnChecks(stDb, stRet.id), stRet.id), stRet.id);
  assert.throws(() => payReturn(stDb, stRet.id), /outbound payments/i);

  // With eligible bank, tax-unit payment succeeds (via diffDb + applyDiff) and attaches authBank.id!
  const tuPaid = applyDiff(db, diffDb(db, payReturn(db, tuRet.id)), { author: 'acct', isAdmin: false });
  assert.equal(read(tuPaid, 'account.return', tuRet.id).state, 'paid');
  const tuPay = search(tuPaid, 'account.payment').find((p) => p.return_id === tuRet.id);
  assert.equal(tuPay.partner_bank_id, authBank.id);
  assert.equal(tuPay.amount, 160);
});

test('13. Account & working-file delete protection, cross-company cascade auth, ORM reassignment guard, and equal-width company transfer', () => {
  let db = seed();
  const c2 = create(db, 'res.company', { name: 'Second Co' });
  db = c2.db;
  const c2Id = c2.id;

  const sharedAcc = create(db, 'account.account', {
    name: 'Shared Audit Unused',
    code: '688900',
    account_type: 'expense',
    company_id: null,
    allowed_company_ids: [1, c2Id],
  });
  db = sharedAcc.db;

  const a1 = createAuditWorkingFile(db, { name: 'Audit C1', company_id: 1 });
  const a2 = createAuditWorkingFile(a1.db, { name: 'Audit C2', company_id: c2Id });
  const a1Ongoing = createAuditWorkingFile(a2.db, { name: 'Audit C1 Ongoing', company_id: 1 });
  db = setAccountAuditStatus(a1Ongoing.db, a1.auditId, sharedAcc.id, 'reviewed');
  db = setAccountAuditStatus(db, a2.auditId, sharedAcc.id, 'supervised');

  // Finding 3: A user limited to company 1 cannot delete sharedAcc when company 2's audit has a status row on it.
  assert.throws(
    () => applyDiff(db, { deletes: { 'account.account': [sharedAcc.id] } }, { author: 'c1user', isAdmin: false, companies: new Set([1]) }),
    /No access to this company's account\.audit\.account\.status records/,
  );

  // Finding 7: Parent-only transfer of a1 from company 1 to company 2 (equal-width IDs!) updates status row company_id to 2.
  const transferredClient = write(db, 'account.return', a1.auditId, { company_id: c2Id });
  const c1StatusRow = db.records['account.audit.account.status'].find((s) => s.audit_id === a1.auditId);
  const parentOnlyDiff = {
    upserts: {
      'account.return': [transferredClient.records['account.return'].find((r) => r.id === a1.auditId)],
    },
  };
  const transferredServer = applyDiff(db, parentOnlyDiff, { author: 'admin', isAdmin: true });
  const transferredStatus = read(transferredServer, 'account.audit.account.status', c1StatusRow.id);
  assert.equal(transferredStatus.company_id, c2Id);
  // Subsequent status edit succeeds without failing the company-match guard.
  const editedAfterTransfer = applyDiff(
    transferredServer,
    diffDb(transferredServer, write(transferredServer, 'account.audit.account.status', c1StatusRow.id, { status: 'anomaly' })),
    { author: 'admin', isAdmin: true },
  );
  assert.equal(read(editedAfterTransfer, 'account.audit.account.status', c1StatusRow.id).status, 'anomaly');

  // Finding 4 & Finding 6: Done audit blocks account delete, working-file delete, AND ORM reassignment of audit_id.
  const doneDb = write(db, 'account.return', a1.auditId, { audit_status: 'done' });
  assert.throws(() => unlink(doneDb, 'account.account', [sharedAcc.id]), /Done audit files cannot be modified/);
  assert.throws(() => applyDiff(doneDb, { deletes: { 'account.account': [sharedAcc.id] } }, { author: 'admin', isAdmin: true }), /Done audit files cannot be modified/);
  assert.throws(() => unlink(doneDb, 'account.return', [a1.auditId]), /Done audit files cannot be modified/);
  assert.throws(() => applyDiff(doneDb, { deletes: { 'account.return': [a1.auditId] } }, { author: 'admin', isAdmin: true }), /Done audit files cannot be modified/);
  const markDoneAndDeleteAcc = {
    upserts: { 'account.return': [{ ...read(db, 'account.return', a1.auditId), audit_status: 'done' }] },
    deletes: { 'account.account': [sharedAcc.id] },
  };
  assert.throws(() => applyDiff(db, markDoneAndDeleteAcc, { author: 'admin', isAdmin: true }), /Done audit files cannot be modified/);

  // Finding 6: ORM write reassigning status row from done audit to ongoing audit is blocked.
  assert.throws(() => write(doneDb, 'account.audit.account.status', c1StatusRow.id, { audit_id: a1Ongoing.auditId }), /Done audit files cannot be modified/);
  assert.throws(
    () => applyDiff(doneDb, {
      upserts: { 'account.audit.account.status': [{ ...c1StatusRow, audit_id: a1Ongoing.auditId }] },
    }, { author: 'admin', isAdmin: true }),
    /Done audit files cannot be modified/,
  );
  assert.equal(read(doneDb, 'account.audit.account.status', c1StatusRow.id).audit_id, a1.auditId);
});

test('14. Advance scan covers unoffset advances before date_from and overpaid advances route sign-flipped remainder to default accounts', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-OVP-1', country: 'Egypt' });
  const vatType = search(db, 'account.return.type').find((rt) => (rt.company_id ?? 1) === 1 && rt.name === 'VAT Return');
  const taxAuthority = search(db, 'res.partner').find((p) => p.is_company) ?? search(db, 'res.partner')[0];
  const customer = search(db, 'res.partner').find((p) => p.id !== taxAuthority.id);
  const saleTax = search(db, 'account.tax').find((tx) => tx.type_tax_use === 'sale' && tx.amount === 14 && (tx.company_id ?? 1) === 1);
  const incomeAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  const saleJournal = search(db, 'account.journal').find((j) => j.type === 'sale' && (j.company_id ?? 1) === 1);
  const bankJournal = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const miscJournal = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  const bankAcc = read(db, 'account.account', bankJournal.default_account_id);

  const advAcc = create(db, 'account.account', { name: 'Tax Adv Prepay', code: '115700', account_type: 'asset_current', company_id: 1 });
  const customGroupPayable = create(advAcc.db, 'account.account', { name: 'Custom Group Payable', code: '215710', account_type: 'liability_current', company_id: 1 });
  const customGroupReceivable = create(customGroupPayable.db, 'account.account', { name: 'Custom Group Receivable', code: '115720', account_type: 'asset_current', company_id: 1 });
  const taxGroup = create(customGroupReceivable.db, 'account.tax.group', {
    name: 'Custom VAT Group',
    company_id: 1,
    tax_payable_account_id: customGroupPayable.id,
    tax_receivable_account_id: customGroupReceivable.id,
  });
  db = write(taxGroup.db, 'account.tax', saleTax.id, { tax_group_id: taxGroup.id });
  db = write(db, 'account.return.type', vatType.id, {
    advance_tax_payment_account_id: advAcc.id,
    payment_partner_id: taxAuthority.id,
  });

  // Q1: submit first with 0 advance.
  db = postMove(create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: customer.id, journal_id: saleJournal.id, company_id: 1,
    invoice_date: '2026-01-20', date: '2026-01-20',
    invoice_line_ids: [{ name: 'Q1 Sale', account_id: incomeAcc.id, qty: 1, price_unit: 500, ...taxSnapshot(read(db, 'account.tax', saleTax.id)) }],
  }).db, db.seq['account.move'] + 1);
  const q1 = create(db, 'account.return', {
    name: 'VAT Q1', type_id: vatType.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31',
  });
  db = submitReturn(reviewReturn(refreshReturnChecks(q1.db, q1.id), q1.id), q1.id);

  // A pre-feature closing has no source references and cannot prove an advance was consumed.
  const historicClosingId = read(db, 'account.return', q1.id).closing_move_ids[0];
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) =>
    move.id === historicClosingId ? { ...move, tax_closing_lines: null } : move) } };

  // Backdated advance payment dated 2026-02-15 (before Q2 date_from 2026-04-01, not covered by Q1) of 200 (exceeds Q2 VAT 140!).
  db = postEntry(db, {
    date: '2026-02-15',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'BACKDATED-OVERPAY-ADV',
    lines: [
      { account_id: advAcc.id, debit: 200, credit: 0 },
      { account_id: bankAcc.id, debit: 0, credit: 200 },
    ],
  }).db;
  db = postMove(create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: customer.id, journal_id: saleJournal.id, company_id: 1,
    invoice_date: '2026-05-10', date: '2026-05-10',
    invoice_line_ids: [{ name: 'Q2 Sale', account_id: incomeAcc.id, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', saleTax.id)) }],
  }).db, db.seq['account.move'] + 1);

  const q2 = create(db, 'account.return', {
    name: 'VAT Q2 Overpaid', type_id: vatType.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30',
  });
  db = submitReturn(reviewReturn(refreshReturnChecks(q2.db, q2.id), q2.id), q2.id);

  // Finding 11: Backdated 200 advance was offset in Q2 (140 - 200 = -60).
  const q2After = read(db, 'account.return', q2.id);
  assert.equal(q2After.total_amount_to_pay, -60);
  // Finding 12: Remainder -60 routed to default tax_receivable_account_id, NOT customGroupPayable.id!
  const q2Closing = read(db, 'account.move', q2After.closing_move_ids[0]);
  assert.equal(q2Closing.line_ids.some((l) => l.account_id === customGroupPayable.id), false);
  const defaultRecLine = q2Closing.line_ids.find((l) => l.account_id === vatType.tax_receivable_account_id);
  assert.ok(defaultRecLine);
  assert.equal(defaultRecLine.debit, 60);

  // Q3 does NOT double-count the already-offset 2026-02-15 advance line.
  db = postMove(create(db, 'account.move', {
    move_type: 'out_invoice', partner_id: customer.id, journal_id: saleJournal.id, company_id: 1,
    invoice_date: '2026-08-10', date: '2026-08-10',
    invoice_line_ids: [{ name: 'Q3 Sale', account_id: incomeAcc.id, qty: 1, price_unit: 1000, ...taxSnapshot(read(db, 'account.tax', saleTax.id)) }],
  }).db, db.seq['account.move'] + 1);
  const q3 = create(db, 'account.return', {
    name: 'VAT Q3', type_id: vatType.id, company_id: 1, date_from: '2026-07-01', date_to: '2026-09-30',
  });
  assert.equal(closableTaxPayable(q3.db, read(q3.db, 'account.return', q3.id)), 140);
});

test('15. Audit counts include opening balances, respect custom reports, and computed fields are lazy', () => {
  let db = ensureStatementReports(seed());
  const unusedBeforeAcc = create(db, 'account.account', {
    name: 'Opening Only Asset',
    code: '119900',
    account_type: 'asset_current',
    company_id: 1,
  });
  db = unusedBeforeAcc.db;
  const miscJournal = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  const revAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  assert.ok(miscJournal && revAcc);

  // Opening balance posted BEFORE audit period [2026-04-01, 2026-06-30] with zero movement inside Q2.
  db = postEntry(db, {
    date: '2026-01-10',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'OPEN-BAL',
    lines: [
      { account_id: unusedBeforeAcc.id, debit: 750, credit: 0 },
      { account_id: revAcc.id, debit: 0, credit: 750 },
    ],
  }).db;

  const created = createAuditWorkingFile(db, {
    name: 'Audit Q2 Opening',
    company_id: 1,
    date_from: '2026-04-01',
    date_to: '2026-06-30',
  });
  db = created.db;

  // Finding 10: All 3 computed fields are marked lazy and non-enumerable on read/search.
  assert.equal(models['account.return'].fields.period_amount_to_pay.lazy, true);
  assert.equal(models['account.return'].fields.audit_balances_count.lazy, true);
  assert.equal(models['account.return'].fields.audit_balances_completed_count.lazy, true);
  const rawRead = read(db, 'account.return', created.auditId);
  assert.equal(Object.keys(rawRead).includes('audit_balances_count'), false);
  assert.equal(Object.keys(rawRead).includes('audit_balances_completed_count'), false);
  assert.equal(Object.keys(rawRead).includes('period_amount_to_pay'), false);

  // Finding 9: Opening balance account is counted and marking it reviewed advances completed count.
  const countBefore = rawRead.audit_balances_count;
  assert.ok(countBefore >= 2);
  db = setAccountAuditStatus(db, created.auditId, unusedBeforeAcc.id, 'reviewed');
  assert.equal(read(db, 'account.return', created.auditId).audit_balances_completed_count, 1);

  // Custom report omitting asset accounts: counts ONLY accounts present in the custom report.
  const customRep = create(db, 'account.report', {
    name: 'Income Only Audit Report',
    company_id: 1,
    date_scope: 'range',
    allow_account_audit_status_on_lines: true,
    line_ids: [
      { name: 'Income', code: 'INC', sequence: 10, parent_code: '', formula: 'type:income', sign: -1, foldable: true, strong: true },
    ],
  });
  db = write(customRep.db, 'account.return.type', created.typeId, { report_id: customRep.id });
  const customAudit = createAuditWorkingFile(db, {
    name: 'Custom Rep Audit Q1',
    company_id: 1,
    date_from: '2026-01-01',
    date_to: '2026-03-31',
  });
  const customAuditRec = read(customAudit.db, 'account.return', customAudit.auditId);
  assert.equal(customAuditRec.audit_balances_count, 1);
  assert.equal(customAuditRec.audit_balances_completed_count, 0);
});

test('16. ConfigurableReportPage locks period controls in audit mode, renders status column in split tables, and Arabic matches emitted errors', async () => {
  let db = ensureStatementReports(seed());
  const revAcc = search(db, 'account.account').find((a) => a.account_type === 'income' && accountInCompany(a, 1));
  const cashAcc = search(db, 'account.account').find((a) => a.account_type === 'asset_cash' && accountInCompany(a, 1));
  const miscJournal = search(db, 'account.journal').find((j) => j.type === 'general' && (j.company_id ?? 1) === 1);
  db = postEntry(db, {
    date: '2026-03-10',
    journal_id: miscJournal.id,
    company: 1,
    ref: 'SPLIT-1',
    lines: [
      { account_id: cashAcc.id, debit: 300, credit: 0 },
      { account_id: revAcc.id, debit: 0, credit: 300 },
    ],
  }).db;

  // Create a horizontally split custom report (left/right) with allow_account_audit_status_on_lines = true.
  const splitRep = create(db, 'account.report', {
    name: 'Split Audit Report',
    company_id: 1,
    date_scope: 'range',
    allow_account_audit_status_on_lines: true,
    line_ids: [
      { name: 'Cash Side', code: 'CASH_S', sequence: 10, parent_code: '', formula: 'type:asset_cash', sign: 1, foldable: true, horizontal_split_side: 'left' },
      { name: 'Income Side', code: 'INC_S', sequence: 20, parent_code: '', formula: 'type:income', sign: -1, foldable: true, horizontal_split_side: 'right' },
    ],
  });
  db = splitRep.db;
  const { db: withAudit, auditId } = createAuditWorkingFile(db, {
    name: 'Split Audit Q1',
    company_id: 1,
    date_from: '2026-03-01',
    date_to: '2026-03-31',
  });
  db = withAudit;

  setupDom();
  const React = await import('react');
  const ReactDOMClient = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { ConfigurableReportPage } = await import('./views/ConfigurableReport.jsx');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await initStore();
  await React.act(async () => { commit(db); });

  const container = document.createElement('div');
  container.ownerDocument = globalThis.document;
  const root = ReactDOMClient.createRoot(container);
  try {
    await React.act(async () => {
      root.render(React.createElement(ConfigurableReportPage, {
        id: splitRep.id,
        params: new URLSearchParams(`audit_id=${auditId}`),
      }));
    });
    // Finding 8: Period controls are disabled/locked in audit mode.
    const fromInput = findAll(container, (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'From')[0];
    const toInput = findAll(container, (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'To')[0];
    assert.equal(props(fromInput).disabled, true);
    assert.equal(props(toInput).disabled, true);

    // Item A: Both split tables render the Audit Status header and selectors when unfolded.
    const unfoldBtn = findAll(container, (el) => el.tagName === 'BUTTON' && el.textContent?.includes('Unfold'))[0];
    if (unfoldBtn) await React.act(async () => { props(unfoldBtn).onClick(); });
    const tables = findAll(container, (el) => el.tagName === 'TABLE');
    assert.equal(tables.length, 2, 'split report renders left and right tables');
    for (const tbl of tables) {
      assert.ok(tbl.textContent.includes('Audit Status'), 'Audit Status header in split table');
    }
    const selects = findAll(container, (el) => el.tagName === 'SELECT' && String(el.className || '').includes('audit-status-select'));
    assert.ok(selects.length >= 2, 'status selectors rendered in split tables');
  } finally {
    await React.act(async () => { root.unmount(); });
  }

  // Finding 5: Every emitted error message from guards has an exact Arabic translation.
  for (const msg of [
    'Select an existing advance account',
    'Advance account must belong to the return type company',
    'Select an existing payment partner bank',
    'Payment partner bank must belong to the payment partner',
    'Payment partner bank must belong to the return type company',
    'Done audit files cannot be modified',
    'Account status rows are only allowed on audit working files',
    'Status row company must match the audit company',
    'Account must belong to the audit company',
    'Select a valid audit account status',
    'An audit status already exists for this account in this working file',
    'Cycle name is required',
    'Cycle code is required',
    'Audit cycle code must be unique',
    'Select an existing account',
    'The selected bank account is invalid or inactive',
    'The bank account does not belong to the partner',
    'The bank account belongs to another company',
    'The bank account does not allow outbound payments',
  ]) {
    const arText = translate(msg, 'ar');
    assert.notEqual(arText, msg, `missing exact Arabic translation for: ${msg}`);
    assert.match(arText, /[\u0600-\u06FF]/);
    assert.doesNotMatch(arText, /\?/);
  }
});


const reviewWithSupervisedAnomalies = (db, id) => {
  const refreshed = refreshReturnChecks(db, id);
  const checks = read(refreshed, 'account.return', id).checks ?? [];
  const approved = write(refreshed, 'account.return', id, { checks: checks.map((check) =>
    check.review_status === 'anomaly' ? { ...check, review_status: 'supervised' } : check) }, { isAdmin: true });
  return reviewReturn(approved, id);
};

test('a filed advance on a partial bank booking survives further reconciliation locally and via sync', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-BANK-ADV', country: 'Egypt' });
  const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
  const advance = create(db, 'account.account', { name: 'Bank tax advance', code: '115711', account_type: 'asset_current', company_id: 1 });
  db = write(advance.db, 'account.return.type', type.id, { advance_tax_payment_account_id: advance.id });
  const bank = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const statement = create(db, 'account.bank.statement.line', { journal_id: bank.id, company_id: 1, date: '2026-02-15', payment_ref: 'Tax and fees', amount: -100, counterpart_account_id: advance.id });
  db = bookToAccount(statement.db, read(statement.db, 'account.bank.statement.line', statement.id), { amount: 40 }).db;
  const ret = create(db, 'account.return', { name: 'Bank advance Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
  db = submitReturn(reviewWithSupervisedAnomalies(ret.db, ret.id), ret.id);
  const bankMoveId = read(db, 'account.bank.statement.line', statement.id).bank_move_id;
  const consumedLine = read(db, 'account.move', bankMoveId).line_ids.find((line) => line.account_id === advance.id);
  const completed = bookToAccount(db, read(db, 'account.bank.statement.line', statement.id)).db;
  assert.equal(read(completed, 'account.bank.statement.line', statement.id).state, 'reconciled');
  assert.deepEqual(read(completed, 'account.move', bankMoveId).line_ids.find((line) => line.account_id === advance.id), consumedLine);
  const synced = applyDiff(db, diffDb(db, completed), { author: 'acct', isAdmin: false });
  assert.equal(read(synced, 'account.bank.statement.line', statement.id).state, 'reconciled');
  const next = create(synced, 'account.return', { name: 'Bank advance Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
  assert.equal(closableTaxPayable(next.db, read(next.db, 'account.return', next.id)), -60);
  const forged = { ...completed, records: { ...completed.records, 'account.move': completed.records['account.move'].map((move) =>
    move.id === bankMoveId ? { ...move, line_ids: move.line_ids.map((line) => line.account_id === advance.id ? { ...line, name: 'changed' } : line) } : move) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { author: 'acct', isAdmin: false }), /Posted entries/i);
});

test('equal partial bank advances are each offset once after filing, locally and through sync', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-EQUAL-ADV', country: 'Egypt' });
  const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
  const advance = create(db, 'account.account', { name: 'Equal bank advance', code: '115712', account_type: 'asset_current', company_id: 1 });
  db = write(advance.db, 'account.return.type', type.id, { advance_tax_payment_account_id: advance.id });
  const bank = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  const statement = create(db, 'account.bank.statement.line', { journal_id: bank.id, company_id: 1, date: '2026-02-15', payment_ref: 'Equal advance', amount: -100, counterpart_account_id: advance.id });
  const firstBooking = bookToAccount(statement.db, read(statement.db, 'account.bank.statement.line', statement.id), { amount: 50 }).db;
  db = applyDiff(statement.db, diffDb(statement.db, firstBooking), { author: 'acct', isAdmin: false });
  const q1 = create(db, 'account.return', { name: 'Equal Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
  const reviewed = reviewWithSupervisedAnomalies(q1.db, q1.id);
  const filed = submitReturn(reviewed, q1.id);
  db = applyDiff(reviewed, diffDb(reviewed, filed), { author: 'acct', isAdmin: false });
  const completed = bookToAccount(db, read(db, 'account.bank.statement.line', statement.id)).db;
  const synced = applyDiff(db, diffDb(db, completed), { author: 'acct', isAdmin: false });
  for (const candidate of [completed, synced]) {
    const q2 = create(candidate, 'account.return', { name: 'Equal Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
    assert.equal(closableTaxPayable(q2.db, read(q2.db, 'account.return', q2.id)), -50);
    const submitted = submitReturn(reviewWithSupervisedAnomalies(q2.db, q2.id), q2.id);
    const q3 = create(submitted, 'account.return', { name: 'Equal Q3', type_id: type.id, company_id: 1, date_from: '2026-07-01', date_to: '2026-09-30' });
    assert.equal(closableTaxPayable(q3.db, read(q3.db, 'account.return', q3.id)), 0);
    const reset = resetReturnToDraft(submitted, q2.id);
    const resetSync = applyDiff(submitted, diffDb(submitted, reset), { author: 'acct', isAdmin: false });
    assert.equal(closableTaxPayable(reset, read(reset, 'account.return', q2.id)), -50);
    assert.equal(closableTaxPayable(resetSync, read(resetSync, 'account.return', q2.id)), -50);
  }
});

test('mixed bank rewrite and return filing validate the newly available advance', () => {
  for (const [legacy, foreign] of [[true, false], [false, false], [true, true], [false, true]]) {
    let db = write(seed(), 'res.company', 1, { vat: 'EG-MIXED-ADV', country: 'Egypt' });
    const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
    const authority = search(db, 'res.partner').find((p) => p.is_company);
    const advance = create(db, 'account.account', { name: 'Mixed advance', code: '115715', account_type: 'asset_current', company_id: 1 });
    db = write(advance.db, 'account.return.type', type.id, { advance_tax_payment_account_id: advance.id, payment_partner_id: authority.id });
    const bank = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
    if (foreign) {
      const eur = search(db, 'res.currency').find((currency) => currency.name === 'EUR');
      db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
      db = write(db, 'account.journal', bank.id, { currency_id: eur.id });
    }
    const company2 = createCompanyWithDefaultInvoiceJournals(db, { name: 'Other mixed company', vat: 'EG-OTHER-MIXED', country: 'Egypt' });
    const foreignAdvance = create(company2.db, 'account.account', { name: 'Other advance', code: '115716', account_type: 'asset_current', company_id: company2.id });
    const foreignJournal = search(foreignAdvance.db, 'account.journal').find((j) => j.type === 'general' && j.company_id === company2.id);
    const foreignCounterpart = search(foreignAdvance.db, 'account.account').find((account) => accountInCompany(account, company2.id) && account.id !== foreignAdvance.id);
    db = postEntry(foreignAdvance.db, { journal_id: foreignJournal.id, company: company2.id, date: '2026-02-10', lines: [
      { account_id: foreignAdvance.id, debit: 999 }, { account_id: foreignCounterpart.id, credit: 999 },
    ] }).db;
    const statement = create(db, 'account.bank.statement.line', { journal_id: bank.id, company_id: 1, date: '2026-02-15', payment_ref: 'Mixed advance', amount: -100, counterpart_account_id: advance.id });
    const initialLine = read(statement.db, 'account.bank.statement.line', statement.id);
    db = bookToAccount(statement.db, initialLine, { amount: initialLine.open_amount / 2 }).db;
    const bankMove = read(db, 'account.move', read(db, 'account.bank.statement.line', statement.id).bank_move_id);
    const offset = bankMove.line_ids.find((line) => line.account_id === advance.id).debit;
    if (foreign) assert.equal(bankMove.line_ids.find((line) => line.account_id === advance.id).amount_currency, 50);
    const q1 = create(db, 'account.return', { name: 'Mixed Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
    db = submitReturn(reviewWithSupervisedAnomalies(q1.db, q1.id), q1.id);
    const closingId = read(db, 'account.return', q1.id).closing_move_ids[0];
    if (legacy) db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) => move.id === closingId
      ? { ...move, tax_closing_lines: move.tax_closing_lines.map((key) => JSON.stringify(JSON.parse(key).slice(0, 2))) } : move) } };
    db = postEntry(db, { journal: 'MISC', date: '2026-05-10', company: 1, lines: [
      { account: '101401', debit: 140 }, { account: '251000', credit: 140, tax_name: 'VAT' },
    ] }).db;
    const q2 = create(db, 'account.return', { name: 'Mixed Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
    const base = reviewWithSupervisedAnomalies(q2.db, q2.id);
    const rewrite = bookToAccount(base, read(base, 'account.bank.statement.line', statement.id)).db;
    const filed = submitReturn(rewrite, q2.id);
    assert.equal(read(filed, 'account.return', q2.id).total_amount_to_pay, 140 - offset);
    const q2ClosingId = read(filed, 'account.return', q2.id).closing_move_ids[0];
    const occurrenceRefs = read(filed, 'account.move', q2ClosingId).tax_closing_lines;
    const legacyRefs = [...new Set(occurrenceRefs.map((key) => JSON.stringify(JSON.parse(key).slice(0, 2))))].sort();
    assert.equal(legacyRefs.length, 2);
    const withRefs = (refs) => ({ ...filed, records: { ...filed.records, 'account.move': filed.records['account.move'].map((move) =>
      move.id === q2ClosingId ? { ...move, tax_closing_lines: refs } : move) } });
    const oldClient = withRefs(legacyRefs);
    const oldClientSync = applyDiff(base, diffDb(base, oldClient), { author: 'acct', isAdmin: false });
    assert.deepEqual(read(oldClientSync, 'account.move', q2ClosingId).tax_closing_lines, occurrenceRefs);
    assert.throws(() => applyDiff(base, diffDb(base, withRefs(legacyRefs.slice(0, 1))), { author: 'acct', isAdmin: false }), /closing|matching amounts/i);
    const oldClientLocal = { ...oldClient, records: { ...oldClient.records, 'account.return': oldClient.records['account.return'].map((ret) =>
      ret.id === q2.id ? read(base, 'account.return', q2.id) : ret) } };
    assert.equal(read(write(oldClientLocal, 'account.return', q2.id, read(oldClient, 'account.return', q2.id)), 'account.return', q2.id).state, 'submitted');
    const missingLocal = withRefs(legacyRefs.slice(0, 1));
    const missingStaged = { ...missingLocal, records: { ...missingLocal.records, 'account.return': missingLocal.records['account.return'].map((ret) =>
      ret.id === q2.id ? read(base, 'account.return', q2.id) : ret) } };
    assert.throws(() => write(missingStaged, 'account.return', q2.id, read(missingLocal, 'account.return', q2.id)), /closing|matching amounts/i);
    assert.ok(read(oldClientSync, 'account.move', closingId).tax_closing_lines.every((key) => JSON.parse(key).length === 3));
    const synced = applyDiff(base, diffDb(base, filed), { author: 'acct', isAdmin: false });
    assert.equal(read(synced, 'account.return', q2.id).total_amount_to_pay, 140 - offset);
    assert.deepEqual(read(synced, 'account.move', read(synced, 'account.return', q2.id).closing_move_ids[0]).tax_closing_lines,
      read(filed, 'account.move', read(filed, 'account.return', q2.id).closing_move_ids[0]).tax_closing_lines);
    const wrong = submitReturn(base, q2.id);
    const forged = bookToAccount(wrong, read(wrong, 'account.bank.statement.line', statement.id)).db;
    assert.throws(() => applyDiff(base, diffDb(base, forged), { author: 'acct', isAdmin: false }), /closing|matching amounts/i);
    const localForged = { ...forged, records: { ...forged.records, 'account.return': forged.records['account.return'].map((ret) =>
      ret.id === q2.id ? read(base, 'account.return', q2.id) : ret) } };
    assert.throws(() => write(localForged, 'account.return', q2.id, read(forged, 'account.return', q2.id)), /closing|matching amounts/i);
    const paid = payReturn(synced, q2.id);
    assert.equal(read(applyDiff(synced, diffDb(synced, paid), { author: 'acct', isAdmin: false }), 'account.return', q2.id).state, 'paid');
  }
});

test('freezing bank advances skips unrelated vendor bill computations', () => {
  const base = seed();
  const source = { id: 90001, company_id: 1, state: 'posted', line_ids: [{ account_id: 12, debit: 50, credit: 0 }] };
  const legacy = JSON.stringify([source.id, JSON.stringify(source.line_ids[0])]);
  const bills = Array.from({ length: 80 }, (_, i) => ({ id: 91000 + i, move_type: 'in_invoice', state: 'posted', company_id: 1, purchase_id: i + 1, line_ids: [] }));
  const closing = { id: 92001, state: 'posted', move_type: 'entry', company_id: 1, tax_return_id: 93001, tax_closing_lines: [legacy] };
  const foreign = { ...closing, id: 92002, company_id: 2, tax_return_id: 93002 };
  const otherClosings = Array.from({ length: 60 }, (_, i) => ({ ...closing, id: 94000 + i, tax_return_id: 95000 + i,
    tax_closing_lines: [JSON.stringify([96000 + i, JSON.stringify(source.line_ids[0])])] }));
  const otherReturns = otherClosings.map((move) => ({ id: move.tax_return_id, closing_move_ids: [move.id] }));
  const db = { ...base, records: { ...base.records, 'account.move': [...base.records['account.move'], source, ...bills, closing, foreign, ...otherClosings],
    'account.return': [...(base.records['account.return'] ?? []), { id: 93001, closing_move_ids: [closing.id] }, { id: 93002, closing_move_ids: [foreign.id] }, ...otherReturns] } };
  const field = models['account.move'].fields.should_be_paid;
  const originalCompute = field.compute;
  let billReads = 0;
  field.compute = (move, current) => { if (bills.some((bill) => bill.id === move.id)) billReads += 1; return originalCompute(move, current); };
  try {
    const frozen = freezeLegacyClosingRefs(db, source, { originalDb: db });
    assert.equal(billReads, 0);
    assert.equal(JSON.parse(frozen.records['account.move'].find((move) => move.id === closing.id).tax_closing_lines[0]).length, 3);
    assert.deepEqual(frozen.records['account.move'].find((move) => move.id === foreign.id).tax_closing_lines, [legacy]);
    assert.ok(otherClosings.every((move) => frozen.records['account.move'].find((item) => item.id === move.id) === move));
  } finally {
    field.compute = originalCompute;
  }
});

test('legacy closing references cover all equal advances present before a bank rewrite', () => {
  for (const count of [1, 2]) {
    let db = write(seed(), 'res.company', 1, { vat: 'EG-LEGACY-COUNT', country: 'Egypt' });
    const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
    const advance = create(db, 'account.account', { name: 'Legacy advance', code: '115713', account_type: 'asset_current', company_id: 1 });
    db = write(advance.db, 'account.return.type', type.id, { advance_tax_payment_account_id: advance.id });
    const bank = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
    const statement = create(db, 'account.bank.statement.line', { journal_id: bank.id, company_id: 1, date: '2026-02-15', payment_ref: 'Legacy equal', amount: -100, counterpart_account_id: advance.id });
    db = bookToAccount(statement.db, read(statement.db, 'account.bank.statement.line', statement.id), { amount: 50 }).db;
    if (count === 2) db = bookToAccount(db, read(db, 'account.bank.statement.line', statement.id)).db;
    const q1 = create(db, 'account.return', { name: 'Legacy Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
    db = submitReturn(reviewWithSupervisedAnomalies(q1.db, q1.id), q1.id);
    const closingId = read(db, 'account.return', q1.id).closing_move_ids[0];
    db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) => move.id === closingId
      ? { ...move, tax_closing_lines: [...new Set(move.tax_closing_lines.map((key) => JSON.stringify(JSON.parse(key).slice(0, 2))))] } : move) } };
    assert.equal(read(db, 'account.move', closingId).tax_closing_lines.length, 1);
    const completed = count === 1 ? bookToAccount(db, read(db, 'account.bank.statement.line', statement.id)).db : db;
    const synced = count === 1 ? applyDiff(db, diffDb(db, completed), { author: 'acct', isAdmin: false }) : completed;
    const oldClientDiff = count === 1 ? diffDb(db, completed) : null;
    if (oldClientDiff) oldClientDiff.upserts['account.move'] = oldClientDiff.upserts['account.move'].filter((move) => move.id !== closingId);
    const oldClientSync = oldClientDiff ? applyDiff(db, oldClientDiff, { author: 'acct', isAdmin: false }) : completed;
    if (count === 1) {
      const closingOnly = { ...completed, records: { ...db.records, 'account.move': db.records['account.move'].map((move) =>
        move.id === closingId ? read(completed, 'account.move', closingId) : move) } };
      assert.throws(() => applyDiff(db, diffDb(db, closingOnly), { author: 'acct', isAdmin: false }), /closing|links/i);
      const forged = diffDb(db, closingOnly);
      forged.upserts['account.move'].push(read(db, 'account.move', read(db, 'account.bank.statement.line', statement.id).bank_move_id));
      assert.throws(() => applyDiff(db, forged, { author: 'acct', isAdmin: false }), /closing|links/i);
    }
    for (const candidate of [completed, synced, oldClientSync]) {
      const q2 = create(candidate, 'account.return', { name: 'Legacy Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
      assert.equal(closableTaxPayable(q2.db, read(q2.db, 'account.return', q2.id)), count === 1 ? -50 : 0);
      const reviewed = reviewWithSupervisedAnomalies(q2.db, q2.id);
      const filed = submitReturn(reviewed, q2.id);
      const filedSync = applyDiff(reviewed, diffDb(reviewed, filed), { author: 'acct', isAdmin: false });
      for (const result of [filed, filedSync]) {
        const q3 = create(result, 'account.return', { name: 'Legacy Q3', type_id: type.id, company_id: 1, date_from: '2026-07-01', date_to: '2026-09-30' });
        assert.equal(closableTaxPayable(q3.db, read(q3.db, 'account.return', q3.id)), 0);
      }
    }
  }
});

test('legacy tax references preserve all duplicate lines for later returns and payment', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-OLD-TAX', country: 'Egypt' });
  const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
  const authority = search(db, 'res.partner').find((p) => p.is_company);
  db = write(db, 'account.return.type', type.id, { payment_partner_id: authority.id });
  db = postEntry(db, { journal: 'MISC', date: '2026-02-10', company: 1, lines: [
    { account: '101401', debit: 28 }, { account: '251000', credit: 14, tax_name: 'VAT' }, { account: '251000', credit: 14, tax_name: 'VAT' },
  ] }).db;
  const q1 = create(db, 'account.return', { name: 'Legacy tax Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
  db = submitReturn(reviewWithSupervisedAnomalies(q1.db, q1.id), q1.id);
  const closingId = read(db, 'account.return', q1.id).closing_move_ids[0];
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) => move.id === closingId
    ? { ...move, tax_closing_lines: [...new Set(move.tax_closing_lines.map((key) => JSON.stringify(JSON.parse(key).slice(0, 2))))] } : move) } };
  assert.equal(read(db, 'account.move', closingId).tax_closing_lines.length, 1);
  const q2 = create(db, 'account.return', { name: 'Legacy tax Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
  assert.equal(closableTaxPayable(q2.db, read(q2.db, 'account.return', q2.id)), 0);
  const paid = payReturn(db, q1.id);
  const synced = applyDiff(db, diffDb(db, paid), { author: 'acct', isAdmin: false });
  assert.equal(read(paid, 'account.return', q1.id).state, 'paid');
  assert.equal(read(synced, 'account.return', q1.id).state, 'paid');
});

test('sync accepts complete legacy submission references and stores occurrence references', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-OLD-CLIENT', country: 'Egypt' });
  const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
  db = postEntry(db, { journal: 'MISC', date: '2026-02-10', company: 1, lines: [
    { account: '101401', debit: 28 }, { account: '251000', credit: 14, tax_name: 'VAT' }, { account: '251000', credit: 14, tax_name: 'VAT' },
  ] }).db;
  const q1 = create(db, 'account.return', { name: 'Old client Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
  db = reviewWithSupervisedAnomalies(q1.db, q1.id);
  const filed = submitReturn(db, q1.id);
  const closingId = read(filed, 'account.return', q1.id).closing_move_ids[0];
  const replaceRefs = (refs) => ({ ...filed, records: { ...filed.records, 'account.move': filed.records['account.move'].map((move) =>
    move.id === closingId ? { ...move, tax_closing_lines: refs } : move) } });
  const actual = read(filed, 'account.move', closingId).tax_closing_lines;
  const legacy = [...new Set(actual.map((key) => JSON.stringify(JSON.parse(key).slice(0, 2))))];
  assert.throws(() => applyDiff(db, diffDb(db, replaceRefs([])), { author: 'acct', isAdmin: false }), /closing/i);
  assert.throws(() => applyDiff(db, diffDb(db, replaceRefs([JSON.stringify([99999, '{}'])])), { author: 'acct', isAdmin: false }), /closing/i);
  const synced = applyDiff(db, diffDb(db, replaceRefs(legacy)), { author: 'acct', isAdmin: false });
  assert.deepEqual(read(synced, 'account.move', closingId).tax_closing_lines, actual);
});

test('equal foreign-currency bank advances offset once locally and through sync', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-FX-ADV', country: 'Egypt' });
  const eur = search(db, 'res.currency').find((currency) => currency.name === 'EUR');
  db = write(db, 'res.currency', eur.id, { rate_ids: [{ date: '2026-01-01', rate: 0.8 }] });
  const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
  const advance = create(db, 'account.account', { name: 'Foreign advance', code: '115714', account_type: 'asset_current', company_id: 1 });
  db = write(advance.db, 'account.return.type', type.id, { advance_tax_payment_account_id: advance.id });
  const bank = search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
  db = write(db, 'account.journal', bank.id, { currency_id: eur.id });
  const statement = create(db, 'account.bank.statement.line', { journal_id: bank.id, company_id: 1, date: '2026-02-15', payment_ref: 'FX equal', amount: -100, counterpart_account_id: advance.id });
  const booked = read(statement.db, 'account.bank.statement.line', statement.id);
  const first = bookToAccount(statement.db, booked, { amount: booked.open_amount / 2 }).db;
  db = applyDiff(statement.db, diffDb(statement.db, first), { author: 'acct', isAdmin: false });
  const q1 = create(db, 'account.return', { name: 'FX Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
  const reviewed = reviewWithSupervisedAnomalies(q1.db, q1.id);
  const filed = submitReturn(reviewed, q1.id);
  db = applyDiff(reviewed, diffDb(reviewed, filed), { author: 'acct', isAdmin: false });
  const moveId = read(db, 'account.bank.statement.line', statement.id).bank_move_id;
  const consumed = read(db, 'account.move', moveId).line_ids.find((line) => line.account_id === advance.id);
  assert.equal(consumed.currency_id, eur.id);
  assert.equal(consumed.amount_currency, 50);
  const completed = bookToAccount(db, read(db, 'account.bank.statement.line', statement.id)).db;
  const synced = applyDiff(db, diffDb(db, completed), { author: 'acct', isAdmin: false });
  for (const candidate of [completed, synced]) {
    const q2 = create(candidate, 'account.return', { name: 'FX Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
    assert.equal(closableTaxPayable(q2.db, read(q2.db, 'account.return', q2.id)), -consumed.debit);
    const submitted = submitReturn(reviewWithSupervisedAnomalies(q2.db, q2.id), q2.id);
    const q3 = create(submitted, 'account.return', { name: 'FX Q3', type_id: type.id, company_id: 1, date_from: '2026-07-01', date_to: '2026-09-30' });
    assert.equal(closableTaxPayable(q3.db, read(q3.db, 'account.return', q3.id)), 0);
    const reset = resetReturnToDraft(submitted, q2.id);
    const syncedReset = applyDiff(submitted, diffDb(submitted, reset), { author: 'acct', isAdmin: false });
    assert.equal(closableTaxPayable(syncedReset, read(syncedReset, 'account.return', q2.id)), -consumed.debit);
  }
});

test('a legacy closing does not turn cleared input tax into an advance on the next return', () => {
  let db = write(seed(), 'res.company', 1, { vat: 'EG-LEGACY-INPUT', country: 'Egypt' });
  const type = search(db, 'account.return.type').find((r) => r.name === 'VAT Return' && (r.company_id ?? 1) === 1);
  const tax = search(db, 'account.tax').find((t) => t.type_tax_use === 'purchase' && t.amount === 14 && (t.company_id ?? 1) === 1);
  const expense = search(db, 'account.account').find((a) => a.account_type === 'expense' && accountInCompany(a, 1));
  const journal = search(db, 'account.journal').find((j) => j.type === 'purchase' && (j.company_id ?? 1) === 1);
  const partner = search(db, 'res.partner').find((p) => p.is_company);
  const bill = create(db, 'account.move', { move_type: 'in_invoice', partner_id: partner.id, journal_id: journal.id, company_id: 1,
    date: '2026-02-10', invoice_date: '2026-02-10', invoice_line_ids: [{ name: 'Purchase', account_id: expense.id, qty: 1, price_unit: 1000, ...taxSnapshot(tax) }] });
  db = postMove(bill.db, bill.id);
  const taxLine = journalItems(db, { company_id: 1 }).find((line) => line.move_id === bill.id && line.tax_id === tax.id && line.debit > 0);
  assert.ok(taxLine);
  const first = create(db, 'account.return', { name: 'Historic Q1', type_id: type.id, company_id: 1, date_from: '2026-01-01', date_to: '2026-03-31' });
  db = submitReturn(reviewWithSupervisedAnomalies(first.db, first.id), first.id);
  const closingId = read(db, 'account.return', first.id).closing_move_ids[0];
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((move) => move.id === closingId ? { ...move, tax_closing_lines: null } : move) } };
  db = write(db, 'account.return.type', type.id, { advance_tax_payment_account_id: taxLine.account_id });
  const second = create(db, 'account.return', { name: 'Next Q2', type_id: type.id, company_id: 1, date_from: '2026-04-01', date_to: '2026-06-30' });
  assert.equal(closableTaxPayable(second.db, read(second.db, 'account.return', second.id)), 0);
  db = submitReturn(reviewWithSupervisedAnomalies(second.db, second.id), second.id);
  assert.equal(read(db, 'account.return', second.id).closing_advance_amount, 0);
});
