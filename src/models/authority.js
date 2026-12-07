// Segregation of duties: who may approve. A user is linked to an employee through hr.employee.user_login; approving
// time off, allocations, expenses, timesheets and approval requests then needs that employee to be a manager of the
// requester (never the requester themselves), checked on the server for every non-admin change.
import { leaveAuthorization } from './timeoff.js';
import { paymentJournal, partnerAccount } from './ledger.js';
import { expenseDebits, expenseReportJournal } from './expense-accounts.js';

import { employeeFor } from './actor.js';

export { setActor, currentActor, employeeFor } from './actor.js';

const employees = (db) => db.records['hr.employee'] ?? [];
const employee = (db, id) => employees(db).find((e) => e.id === id) ?? null;


/** Whether `managerId` is `employeeId`'s manager, directly or further up the chain. */
export function manages(db, managerId, employeeId) {
  const seen = new Set();
  for (let e = employee(db, employeeId); e?.parent_id && !seen.has(e.id); e = employee(db, e.parent_id)) {
    seen.add(e.id);
    if (e.parent_id === managerId) return true;
  }
  return false;
}

/**
 * Why the acting user may not approve for `employeeId`, or null when they may: admins always may; others need a linked
 * employee that manages the requester and, when the record names its approver, is that approver.
 */
export function approvalError(db, ctx, employeeId, approverId = null) {
  if (!ctx || ctx.isAdmin !== false) return null;
  const me = employeeFor(db, ctx.login);
  if (!me) return 'Only a manager linked to your user can approve this; ask an administrator to link your user to your employee';
  if (me.id === employeeId) return 'You cannot approve your own request';
  if (!manages(db, me.id, employeeId) || (approverId && approverId !== me.id)) return "Only the employee's manager can approve this";
  return null;
}

const actingEmployee = (db, ctx) => employeeFor(db, ctx?.login);
const deciding = (ctx) => ctx && ctx.isAdmin === false;

/**
 * Time off and allocations. Rules judge the stored record, never the values being submitted: a new one starts as
 * "To Approve"; deciding one, or editing an approved one, needs the manager of its stored employee (and of the new
 * employee when the owner changes in the same step, so a leave cannot be moved onto the approver).
 */
function leaveRule(db, before, r, ctx) {
  if (!deciding(ctx)) return null;
  if (!before) return ['validate', 'refuse'].includes(r.state) ? 'New time off must start as To Approve; a manager approves it afterwards' : null;
  if (!(r.state !== before.state && ['validate', 'refuse'].includes(r.state)) && before.state !== 'validate') return null;
  return approvalError(db, ctx, before.employee_id) ?? (r.employee_id !== before.employee_id ? approvalError(db, ctx, r.employee_id) : null);
}

/** Deleting approved time off or an approved allocation needs the same manager as editing it. */
const leaveDeleteRule = (db, stored, ctx) => (deciding(ctx) && stored.state === 'validate' ? approvalError(db, ctx, stored.employee_id) : null);

// Expense reports may only move along these steps; the ones marked need the report's manager.
const SHEET_STEPS = {
  draft: ['submit', 'cancel'], submit: ['draft', 'approve', 'cancel'], approve: ['draft', 'post', 'done', 'cancel'],
  post: ['done'], done: [], cancel: ['draft'],
};
const SHEET_MANAGER_STEPS = new Set(['submit>approve', 'approve>draft']);

// Compare individual journal items, not account nets: opposite repartition rows and their grid effects are distinct.
function expenseLineKey(line) {
  return JSON.stringify([
    line.account ?? line.account_id ?? null, Number(line.debit) || 0, Number(line.credit) || 0,
    line.tax_id ?? null, line.tax_name || null, line.tax_side || null, Number(line.tax_base) || 0,
    Boolean(line.tax_base_signed), Boolean(line.tax_zero), Boolean(line.tax_grid_base), Boolean(line.tax_grid_release),
    line.use_in_tax_closing !== false,
    line.type_tax_use || null, [...(line.tax_tag_ids ?? [])].sort((a, b) => a - b),
    [...(line.tax_ids ?? [])].sort((a, b) => a - b),
  ]);
}

/** Posting/completion must carry the accounting and expense-line effects, not just a status label. */
function sheetBookingError(db, r, before = null) {
  if (!['post', 'done'].includes(r.state)) return null;
  const expenses = (db.records['hr.expense'] ?? []).filter((e) => e.sheet_id === r.id);
  const entry = (db.records['account.move'] ?? []).find((m) => m.id === r.move_id);
  const total = Math.round(expenses.reduce((s, e) => s + Number(e.total_amount || 0), 0) * 100) / 100;
  const close = (a, b) => Math.abs(a - b) < 0.005;
  if (!expenses.length || !entry || entry.state !== 'posted' || entry.ref !== r.name || !(total > 0)
    || expenses.some((e) => e.move_id !== entry.id || e.employee_id !== r.employee_id || e.state !== (r.state === 'done' ? 'paid' : 'posted'))) return 'A posted expense report needs its accounting entry and posted expenses';
  const credit = (m, accountId) => (m.line_ids ?? []).filter((l) => l.account_id === accountId).reduce((s, l) => s + Number(l.credit || 0) - Number(l.debit || 0), 0);
  const companyId = r.company_id ?? 1;
  let settlementAccount;
  if (r.payment_mode === 'company_account') {
    try { settlementAccount = paymentJournal(db, entry.journal_id, companyId).accountId; }
    catch (error) { return error.message; }
  } else if (r.payment_mode === 'own_account') {
    try { settlementAccount = partnerAccount(db, r.partner_id, companyId, 'payable'); }
    catch (error) { return error.message; }
  } else {
    return 'Employee expenses need their posted payable accounting entry';
  }
  const nonSettlementLines = (entry.line_ids ?? []).filter((line) => line.account_id !== settlementAccount);
  if (['post', 'done'].includes(before?.state)) {
    // Once posted, the entry's lines are the record of the accounts used; later configuration changes must not rewrite it.
    if (r.move_id !== before.move_id) return 'The posted expense report accounting entry cannot be changed';
    const netTotal = nonSettlementLines.reduce((sum, line) => sum + (Number(line.debit) || 0) - (Number(line.credit) || 0), 0);
    if (!nonSettlementLines.length || nonSettlementLines.some((line) => !line.account_id) || !close(netTotal, total)) return 'Expense report entry must contain the posted expense debits';
  } else {
    // Being posted now: the client-built entry must use exactly the configured expense and tax accounts.
    let expected;
    try { expected = expenseDebits(db, r, expenses, r.payment_mode === 'own_account' ? expenseReportJournal(db, r) : null); }
    catch (error) { return error.message; }
    const expectedLines = [...expected, { account_id: settlementAccount, credit: total }].map(expenseLineKey).sort();
    const actualLines = (entry.line_ids ?? []).map(expenseLineKey).sort();
    if (JSON.stringify(actualLines) !== JSON.stringify(expectedLines)) return 'Expense report entry must use the configured expense and tax accounts and reporting lines';
  }
  if (r.payment_mode === 'company_account') {
    return r.state === 'done' && close(credit(entry, settlementAccount), total) && close(Number(r.amount_paid), total) ? null : 'Company-paid expenses need their posted bank accounting entry';
  }
  if (!close(credit(entry, settlementAccount), total)) return 'Employee expenses need their posted payable accounting entry';
  if (r.state === 'done') {
    const reimbursements = (db.records['account.move'] ?? []).filter((m) => m.state === 'posted' && m.ref === `Reimbursement: ${r.name}` && (m.company_id ?? 1) === companyId);
    let reimbursed = 0;
    for (const move of reimbursements) {
      let liquidity;
      try { liquidity = paymentJournal(db, move.journal_id, companyId).accountId; }
      catch (error) { return error.message; }
      reimbursed += Math.min(-credit(move, settlementAccount), credit(move, liquidity));
    }
    if (!close(Number(r.amount_paid), total) || !close(reimbursed, total)) return 'Paid employee expenses need their posted reimbursement entries';
  }
  return null;
}

/** Expense reports: judged on the stored report, one step at a time; approving or refusing needs its manager. */
function sheetRule(db, before, r, ctx) {
  if (!deciding(ctx)) return null;
  if (!before) return ['draft', 'submit'].includes(r.state) ? null : 'New expense reports start as draft or submitted';
  if (r.state === before.state) return null;
  if (!SHEET_STEPS[before.state]?.includes(r.state)) return `An expense report cannot go from ${before.state} to ${r.state} directly`;
  if (r.employee_id !== before.employee_id || r.manager_id !== before.manager_id) return 'The employee and manager of a report cannot change while its status does';
  const owner = actingEmployee(db, ctx)?.id === before.employee_id;
  // The employee may take their own submitted report back; any other refusal, and every approval, is the manager's.
  if (before.state === 'submit' && r.state === 'draft') return owner ? null : approvalError(db, ctx, before.employee_id, before.manager_id);
  return ((['approve', 'post', 'done'].includes(r.state) || SHEET_MANAGER_STEPS.has(`${before.state}>${r.state}`)) ? approvalError(db, ctx, before.employee_id, before.manager_id) : null) ?? sheetBookingError(db, r, before);
}

/** Single expenses: approving or refusing needs the manager of the stored employee, and they cannot start decided. */
function expenseRule(db, before, r, ctx) {
  if (!deciding(ctx)) return null;
  if (!before) return ['approved', 'refused'].includes(r.state) ? 'New expenses must be approved by a manager afterwards' : null;
  const decision = r.state !== before.state && ['approved', 'refused'].includes(r.state);
  if (!decision && !['approved', 'refused'].includes(before.state)) return null;
  return approvalError(db, ctx, before.employee_id) ?? (r.employee_id !== before.employee_id ? approvalError(db, ctx, r.employee_id) : null);
}

/** Timesheets: validating needs the manager of the stored employee and records who did it; only admins reset it. */
function timesheetRule(db, before, r, ctx) {
  if (!deciding(ctx)) return null;
  if (before?.validated && !r.validated) return 'Only administrators can reset validated timesheets';
  if (before?.validated && r.employee_id !== before.employee_id) return 'Validated timesheets cannot be moved to another employee';
  if (!r.validated || before?.validated) return null;
  return approvalError(db, ctx, before ? before.employee_id : r.employee_id) ?? (before && r.employee_id !== before.employee_id ? 'Validation cannot change the employee' : null)
    ?? (r.validated_by !== ctx.name ? 'Validated By must be your own name' : null);
}

const requestStatus = (x) => x?.request_status ?? x?.state ?? 'new';
const DECIDED = ['approved', 'refused'];

/** Whether the approvals on `lines` satisfy the category (minimum approvals and every required approver). */
function complete(category, lines) {
  const minimum = category?.approval_minimum ?? 1;
  return lines.filter((a) => a.status === 'approved').length >= minimum && lines.every((a) => !a.required || a.status === 'approved');
}

/**
 * Approval requests, judged on the stored request. Submitting may only name the category's approvers (or the owner's
 * manager). Deciding means the signed-in approver moves their own pending line, nothing else about the roster or owner
 * changes, a later sequential approver may only be opened by that decision, and the request is approved only once
 * the category's minimum and required approvers are met.
 */
function requestRule(db, before, r, ctx) {
  if (!deciding(ctx)) return null;
  const lines = r.approver_ids ?? [];
  const status = requestStatus(r);
  const category = (db.records['approval.category'] ?? []).find((c) => c.id === (before?.category_id ?? r.category_id));
  if (!before) return status !== 'new' || lines.some((a) => a.status !== 'new') ? 'A new approval request starts as To Submit' : null;
  const was = requestStatus(before);
  if (was === 'new') {
    if (status === 'new') return null;
    if (status !== 'pending' || lines.some((a) => !['new', 'pending'].includes(a.status))) return 'Submit the request to its approvers; it cannot be decided yet';
    const owner = employee(db, r.request_owner_id);
    const allowed = new Set([...(category?.approver_ids ?? []).map((a) => a.employee_id), owner?.parent_id].filter(Boolean));
    return lines.every((a) => allowed.has(a.employee_id)) ? null : 'Only the approvers of the approval type (or the owner\'s manager) can be on the request';
  }
  if (was === 'pending' && status === 'new' && !lines.length && !(before.approver_ids ?? []).some((a) => a.status === 'approved')) return actingEmployee(db, ctx)?.id === before.request_owner_id ? null : 'Only the request owner can withdraw it';
  if (DECIDED.includes(was) || status === 'cancel') {
    const same = status === was && JSON.stringify(lines) === JSON.stringify(before.approver_ids ?? []) && r.request_owner_id === before.request_owner_id;
    return same ? null : 'A decided request cannot be changed';
  }
  if (was !== 'pending') return null;
  if (r.request_owner_id !== before.request_owner_id || r.category_id !== before.category_id) return 'The owner and type of a submitted request cannot change';
  const business = ['name', 'amount', 'date', 'date_end', 'partner_id', 'product_lines', 'reason', 'company_id'];
  if (business.some((k) => JSON.stringify(r[k] ?? null) !== JSON.stringify(before[k] ?? null))) return 'The business content of a submitted request cannot change';
  const stored = before.approver_ids ?? [];
  const roster = ({ status, ...rest }) => rest;
  if (lines.length !== stored.length || lines.some((a, i) => JSON.stringify(roster(a)) !== JSON.stringify(roster(stored[i])))) return 'The approvers of a submitted request cannot change';
  const me = actingEmployee(db, ctx);
  const changed = lines.map((a, i) => [a, stored[i]]).filter(([a, old]) => a.status !== old.status);
  const mine = changed.find(([a]) => a.employee_id === me?.id);
  const others = changed.filter(([a]) => a.employee_id !== me?.id);
  if (!mine && (changed.length || status !== was)) return 'Approve or refuse through your approver line';
  if (mine && (mine[1].status !== 'pending' || !DECIDED.includes(mine[0].status) || me.id === before.request_owner_id)) return 'Only the pending approver can approve or refuse their own line, never the request owner';
  if (others.some(([a, old]) => !(old.status === 'new' && a.status === 'pending' && mine[0].status === 'approved'))) return 'Only the next approver in the sequence can be opened by your approval';
  if (mine?.[0].status === 'refused' ? status !== 'refused' : status === 'refused') return 'A refusal refuses the request';
  if (status === 'approved' && !complete(category, lines)) return 'The request needs more approvals before it is approved';
  if (status === 'pending' && mine && complete(category, lines)) return 'The approvals are complete: the request is approved';
  return null;
}

/** Employees: only admins link users to employees (one user to one employee) or change who reports to whom. */
function employeeRule(db, before, r, ctx) {
  if (deciding(ctx) && (r.parent_id ?? null) !== (before?.parent_id ?? null)) return 'Only administrators can change who an employee reports to';
  if ((r.user_login ?? '') === (before?.user_login ?? '')) return null;
  if (ctx && ctx.isAdmin === false) return 'Only administrators can link users to employees';
  if (r.user_login && employees(db).some((e) => e.id !== r.id && e.user_login === r.user_login)) return 'This user is already linked to another employee';
  return null;
}

const countryWriteRule = (_db, before, after, ctx) => deciding(ctx) && (!before || JSON.stringify(before) !== JSON.stringify(after))
  ? 'Only administrators can change countries and states'
  : null;

function reportFilterRule(_db, before, r, ctx) {
  if (!deciding(ctx)) return null;
  if (!before) {
    if (!r.is_shared && r.user_login !== ctx.login) return 'You can only save private filters for your own user';
    return null;
  }
  if (before.is_shared || before.user_login !== ctx.login) return 'You can only modify your own saved filters';
  if (!r.is_shared && r.user_login !== ctx.login) return 'You can only save private filters for your own user';
  return null;
}

/** Server-side authorization rules per model: (db, stored, after, { isAdmin, login, name }) => error or null. */
export const authorityRules = {
  'res.country': countryWriteRule,
  'res.country.state': countryWriteRule,
  'hr.leave': leaveAuthorization,
  'hr.leave.allocation': leaveRule,
  'hr.expense.sheet': sheetRule,
  'hr.expense': expenseRule,
  'account.analytic.line': timesheetRule,
  'approval.request': requestRule,
  'hr.employee': employeeRule,
  'account.report.filter': reportFilterRule,
};

/** Rules for deleting a stored record: (db, stored, { isAdmin, login, name }) => error or null. */
export const authorityDeleteRules = {
  'res.country': (_db, _stored, ctx) => deciding(ctx) ? 'Only administrators can change countries and states' : null,
  'res.country.state': (_db, _stored, ctx) => deciding(ctx) ? 'Only administrators can change countries and states' : null,
  'hr.leave': leaveDeleteRule,
  'hr.leave.allocation': leaveDeleteRule,
  'approval.request': (_db, stored, ctx) => deciding(ctx) && requestStatus(stored) !== 'new' ? 'Submitted or decided approval requests cannot be deleted' : null,
  'account.report.filter': (_db, stored, ctx) => deciding(ctx) && (stored.is_shared || stored.user_login !== ctx.login) ? 'You can only delete your own saved filters' : null,
};
