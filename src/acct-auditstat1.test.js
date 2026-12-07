import { test } from 'node:test';
import { register } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { create, read, search, setActiveAudit, unlink, write } from './orm.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';
import { postEntry } from './models/ledger.js';
import { closableTaxPayable } from './models/finance.js';
import { postMove } from './models/accounting.js';
import { taxSnapshot } from './models/taxes.js';
import { models } from './models/index.js';
import { findStatementReport } from './models/configurableReports.js';
import { ensureStatementReports } from './models/statementReports.js';
import { accountInCompany } from './models/account-company.js';
import {
  AUDIT_ACCOUNT_STATUSES,
  AUDIT_CYCLES_SEED,
  accountAuditStatus,
  ensureAuditReturnType,
  payReturn,
  refreshReturnChecks,
  reviewReturn,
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

  // Before any status rows, account.audit_status computes 'todo' and counts reflect 3 active accounts with balance, 0 completed.
  setActiveAudit(auditId);
  try {
    assert.equal(read(db, 'account.account', revAcc.id).audit_status, 'todo');
  } finally {
    setActiveAudit(null);
  }
  let audit = read(db, 'account.return', auditId);
  assert.equal(audit.audit_balances_count, 3);
  assert.equal(audit.audit_balances_completed_count, 0);

  // Render ConfigurableReportPage for Balance Sheet / P&L opened from the audit working file.
  const pnlReport = findStatementReport(db, 'pnl', 1);
  const bsReport = findStatementReport(db, 'balance', 1);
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

    // Mark cash account supervised programmatically -> 2 completed out of 3.
    db = setAccountAuditStatus(db, auditId, cashAcc.id, 'supervised');
    audit = read(db, 'account.return', auditId);
    assert.equal(audit.audit_balances_count, 3);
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

test('9. Migration 97 upgrades v96 databases, seeds cycles, backfills report/return/type fields, and keeps idempotency', () => {
  const current = ensureStatementReports(seed());
  assert.equal(current.schema_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 97);

  const { 'account.audit.account.status': _st, 'account.return.audit.cycle': _cy, ...restRecords } = current.records;
  const legacyV96 = {
    ...current,
    schema_version: 96,
    records: {
      ...restRecords,
      'account.report': (current.records['account.report'] ?? []).map(({ allow_account_audit_status_on_lines, ...r }) => r),
      'account.return.type': (current.records['account.return.type'] ?? []).map(({ advance_tax_payment_account_id, payment_partner_bank_id, ...rt }) => rt),
      'account.return': (current.records['account.return'] ?? []).map(({ cycle_ids, ...ret }) => ret),
    },
  };

  const migrated = migrate(legacyV96);
  assert.equal(migrated.schema_version, 97);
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
