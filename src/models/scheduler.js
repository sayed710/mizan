// Scheduled actions the server runs periodically (Odoo's cron jobs): recurring invoices, time-off accruals, preventive maintenance, replenishment, follow-ups, asset depreciation, bank auto-reconciliation, marketing automation, scheduled social posts, lead assignment and scoring, helpdesk assignment and auto-close, recurring project tasks, signature request expiry, blanket order expiry and lot expiry alerts.
import { today } from './common.js';
import { subscriptionJobs } from './subscriptionplus.js';
import { accrue } from './timeoff.js';
import { schedulePreventive } from './maintplus.js';
import { replenish } from './routes.js';
import { reserveDueTransfers } from './picking.js';
import { runFollowUps } from './finance.js';
import { postDepreciation } from './assets.js';
import { postDueLines } from './loans.js';
import { postAutoPostMoves } from './accounting.js';
import { postScheduledInventoryClosings } from './inventory-closing.js';
import { autoReconcile } from './reconcile.js';
import { syncDueOnlineLinks } from './onlineSync.js';
import { processDue } from './automation.js';
import { publishDue } from './social.js';
import { assignAllTeams, refreshProbabilities } from './crmteams.js';
import { assignTicket, autoCloseStale } from './helpdesk.js';
import { generateRecurringTasks } from './projectplus.js';
import { appraisalJobs } from './appraisalplus.js';
import { expireQuotes } from './quoteplus.js';
import { autoCheckout } from './attendanceplus.js';
import { syncFromApplicant } from './skillsplus.js';
import { expireRequests } from './signplus.js';
import { blanketExpiryCheck } from './purchaseplus.js';
import { alertDateExceeded } from './lot-expiry.js';

/** New helpdesk tickets of teams that assign automatically get an owner; stale solved/waiting tickets close. */
const helpdeskJobs = (db, at) => autoCloseStale((db.records['helpdesk.ticket'] ?? []).filter((t) => !t.user_id && t.team_id && t.stage_id === 'new')
  .reduce((acc, t) => assignTicket(acc, acc.records['helpdesk.ticket'].find((x) => x.id === t.id)), db), at);

/**
 * Apply every installed app's scheduled action due at `at`; returns the same db object when nothing changed. A job that throws
 * (e.g. a locked period) leaves db unchanged so the other jobs still run, and is reported through `onError`.
 */
export function runScheduledJobs(db, at = today(), { onError = () => {}, deliverFollowUp = null, commitFollowUps = null } = {}) {
  const tolerant = (step) => (d, ...args) => {
    try {
      return step(d, ...args);
    } catch (e) {
      try {
        onError(step.name || 'job', e);
      } catch (reporter) {
        console.error(`Scheduler error reporter failed for ${step.name || 'job'}:`, reporter);
      }
      return d;
    }
  };
  const autoCheckoutAt = (d) => autoCheckout(d, `${at}T00:00`);
  // [app, job] in run order; a job runs only while its app is installed.
  const JOBS = [
    ['timeoff', (db, at) => (db.records['hr.leave.allocation'] ?? []).filter((a) => a.state === 'validate' && a.allocation_type === 'accrual').reduce((acc, a) => accrue(acc, a, at), db)],
    ['accounting', (db, at) => (db.records['account.asset'] ?? []).filter((a) => a.state === 'open')
      .reduce((acc, a) => tolerant(postDepreciation)(acc, acc.records['account.asset'].find((x) => x.id === a.id), at, { anonymous: true }), db)],
    ['accounting', (db, at) => (db.records['account.loan'] ?? []).filter((loan) => loan.state === 'running' && (loan.line_ids ?? []).some((line) => !line.posted && line.date <= at && (!loan.skip_until_date || line.date >= loan.skip_until_date)))
      .reduce((acc, loan) => tolerant(postDueLines)(acc, acc.records['account.loan'].find((x) => x.id === loan.id), at, { anonymous: true }), db)],
    ['accounting', tolerant(function postAutoPostMovesJob(d, when) {
      return postAutoPostMoves(d, when, { onError: (job, e) => { try { onError(job, e); } catch (reporter) { console.error(`Scheduler error reporter failed for ${job}:`, reporter); } } });
    })],
    // Account: Inventory Valuation Closing — companies on a daily or monthly inventory period close their periodic stock.
    ['accounting', tolerant(function postInventoryClosingsJob(d, when) {
      return postScheduledInventoryClosings(d, when, { onError: (job, e) => { try { onError(job, e); } catch (reporter) { console.error(`Scheduler error reporter failed for ${job}:`, reporter); } } });
    })],
    ['subscriptions', tolerant(subscriptionJobs)],
    ['maintenance', schedulePreventive],
    ['inventory', (db, at) => replenish(db, at, tolerant)],
    ['inventory', (db, at) => reserveDueTransfers(db, at, tolerant)],
    // Odoo product_expiry: the stock scheduler then schedules an "Alert Date Reached" activity on lots past their alert date.
    ['inventory', (db, at) => alertDateExceeded(db, at, tolerant)],
    // Sent reminders are saved at once (commitFollowUps returns the db to continue from), so a later failing job
    // or conflict cannot leave an already-emailed follow-up eligible again (Qodo 11).
    ['accounting', (db, at) => {
      const sent = runFollowUps(db, at, deliverFollowUp);
      const save = (state) => (commitFollowUps && state !== db ? commitFollowUps(db, state) : state);
      return sent && typeof sent.then === 'function' ? sent.then(save) : save(sent);
    }],
    ['accounting', tolerant(autoReconcile)],
    ['accounting', tolerant(syncDueOnlineLinks)],
    ['automation', tolerant(processDue)],
    ['social', publishDue],
    ['crm', (db) => assignAllTeams(db)],
    ['crm', refreshProbabilities],
    ['helpdesk', tolerant(helpdeskJobs)],
    ['project', tolerant(generateRecurringTasks)],
    ['appraisals', tolerant(appraisalJobs)],
    ['sales', tolerant(expireQuotes)],
    ['sign', tolerant(expireRequests)],
    ['purchase', tolerant(blanketExpiryCheck)],
    ['attendances', tolerant(autoCheckoutAt)],
    // Referral stages follow their applicants (recruitment has no after-write hook).
    ['referral', (db) => (db.records['hr.referral'] ?? []).filter((r) => r.applicant_id).reduce((d, r) => tolerant(syncFromApplicant)(d, r.applicant_id), db)],
  ];

  const uninstalled = new Set(db.settings?.uninstalled ?? []);
  return JOBS.filter(([app]) => !uninstalled.has(app)).reduce((acc, [, job]) => (
    acc && typeof acc.then === 'function' ? acc.then((state) => job(state, at)) : job(acc, at)
  ), db);
}
