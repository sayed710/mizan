// UAE e-invoice exchange through Flick Network (accredited UAE Peppol ASP): filing states kept on account.move,
// the guard that keeps them server-owned, and the eligibility checks the form buttons share with the server.
// The sending itself (HTTP, idempotency, reconciliation) lives in server/flickAe.js.
import { isAccountingManager } from './lockexception.js';

/**
 * Filing states:
 * - submitting: a send is in flight (claimed by one server attempt).
 * - unknown: Flick's answer was lost (timeout, outage, unreadable reply); a refresh replays the same request with the
 *   same Idempotency-Key, so Flick returns the original document instead of filing a second one.
 * - processing: Flick accepted the document and is delivering / reporting it.
 * - completed: Flick reports the document completed (delivered over Peppol).
 * - failed: Flick accepted the document but reports it failed (lifecycle or exchange status failed).
 * - rejected: Flick refused the document on validation (HTTP 400); nothing was stored, so it can be corrected and sent again.
 */
export const FLICK_STATES = new Set(['submitting', 'unknown', 'processing', 'completed', 'failed', 'rejected']);
export const FLICK_LOCKED_STATES = new Set(['submitting', 'unknown', 'processing', 'completed']);
export const FLICK_REOPEN_STATES = new Set(['failed', 'rejected']);
const FLICK_ATTEMPT_STATES = new Set(['submitting', 'unknown']);
const FLICK_DOCUMENT_STATES = new Set(['processing', 'completed', 'failed']);
// States in which Flick holds, or may hold, the document as it was sent: the move's e-invoice content is frozen.
// Only "rejected" (nothing stored at Flick) and no state at all leave it editable.
const FLICK_FROZEN_STATES = new Set(['submitting', 'unknown', 'processing', 'completed', 'failed']);
/**
 * account.move fields the PINT AE XML is built from (src/models/pintAe.js buildPintAeXml and the helpers it calls:
 * documentCompany, documentCurrency, invoiceConversionDate, total, invoiceTaxDisplayGroups). Once a send is claimed
 * they cannot change, so the stored invoice keeps matching the XML Flick filed. amount_paid (PrepaidAmount) is left
 * out: payments are registered after filing. Linked records (partner, products, company, bank account) are not
 * covered here.
 */
export const FLICK_FILED_FIELDS = [
  'name', 'move_type', 'partner_id', 'company_id', 'currency_id', 'invoice_date', 'date', 'taxable_supply_date',
  'invoice_date_due', 'delivery_date', 'invoice_currency_rate', 'invoice_line_ids', 'line_ids', 'invoice_payment_term_id',
  'invoice_cash_rounding_id', 'narration', 'ref', 'payment_reference', 'invoice_origin', 'partner_bank_id', 'reversed_entry_id',
  'pint_ae_credit_reason', 'pint_ae_uuid',
];
export const FLICK_FIELDS = [
  'flick_state', 'flick_document_id', 'flick_exchange_status', 'flick_reporting_status', 'flick_message_id',
  'flick_error', 'flick_env', 'flick_attempt_id', 'flick_attempt_meta',
];
// Transitions the server (or an accounting manager) may make; anything else is refused for everyone.
const ALLOWED_FLICK_TRANSITIONS = {
  '': new Set(['', 'submitting']),
  submitting: new Set(['submitting', 'unknown', 'processing', 'completed', 'failed', 'rejected', '']),
  unknown: new Set(['unknown', 'processing', 'completed', 'failed', 'rejected']),
  processing: new Set(['processing', 'completed', 'failed']),
  completed: new Set(['completed', 'processing', 'failed']),
  failed: new Set(['failed', 'processing', 'completed', 'submitting', '']),
  rejected: new Set(['rejected', 'submitting', '']),
};

const clean = (v) => String(v ?? '').trim();
const empty = (v) => v == null || v === '';
/** Whether Flick reports the document reported to the UAE tax authority: it can then only be corrected by a credit note. */
export const isFlickReported = (move) => clean(move?.flick_reporting_status).toLowerCase() === 'reported';

// The dispute flag on journal items may toggle on posted entries and is not part of the e-invoice.
const stripBlocked = (lines) => (Array.isArray(lines) ? lines : []).map((l) => Object.fromEntries(Object.entries(l ?? {}).filter(([k]) => k !== 'blocked')));
const filedValue = (rec, f) => {
  const v = rec?.[f];
  if (f === 'line_ids' || f === 'invoice_line_ids') return JSON.stringify(stripBlocked(v));
  return JSON.stringify(empty(v) ? null : v);
};

function priorSnapshot(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.priorSnapshot && typeof parsed.priorSnapshot === 'object' ? parsed.priorSnapshot : null;
  } catch {
    return null;
  }
}

/**
 * account.move guard for the Flick filing fields (wired into moveGuard):
 * - nobody resets a document Flick holds (submitting/unknown/processing/completed) or reports as reported to the tax
 *   authority to draft;
 * - once a send is claimed (any state but rejected), nobody changes the fields the PINT AE XML is built from;
 * - a document reported to the tax authority keeps a document state and its "reported" status (credit note instead);
 * - only the server (or an accounting manager) writes the fields, and only along ALLOWED_FLICK_TRANSITIONS,
 *   plus a move to another Flick environment (sandbox -> production) and the restore of an attempt that never sent.
 */
export function flickFilingRule(before, after, ctx) {
  const wasState = clean(before?.flick_state);
  const nowState = clean(after.flick_state);
  const wasReported = isFlickReported(before);
  if (before?.state === 'posted' && after.state !== 'posted' && (FLICK_LOCKED_STATES.has(wasState) || wasReported)) {
    return 'Documents sent to Flick cannot be reset to draft; issue a credit note instead';
  }
  // Once a send is claimed, the fields the XML is built from stay as sent, for everyone (server and managers too).
  if (before?.state === 'posted' && after.state === 'posted' && (FLICK_FROZEN_STATES.has(wasState) || wasReported)
    && FLICK_FILED_FIELDS.some((f) => filedValue(before, f) !== filedValue(after, f))) {
    return 'Documents sent to Flick cannot be edited; issue a credit note instead';
  }
  const changed = FLICK_FIELDS.some((f) => (before?.[f] ?? null) !== (after[f] ?? null));
  if (!changed) return null;
  if (nowState && !FLICK_STATES.has(nowState)) return 'Invalid Flick e-invoice status';
  if (wasReported) {
    // Reported to the tax authority: the document stays held at Flick; only a send to another Flick environment starts over.
    const envChange = nowState === 'submitting' && !empty(before?.flick_env) && clean(after.flick_env) !== clean(before.flick_env);
    if (!envChange && (!isFlickReported(after) || !FLICK_DOCUMENT_STATES.has(nowState))) {
      return 'The UAE tax authority already has this e-invoice; issue a credit note instead';
    }
  }
  const hasAny = FLICK_FIELDS.some((f) => !empty(after[f]));
  // Resetting a refused or failed document clears every Flick field at once.
  if (!hasAny && before?.state === 'posted' && after.state === 'draft' && (!wasState || FLICK_REOPEN_STATES.has(wasState))) return null;
  if (hasAny && (after.state !== 'posted' || !['out_invoice', 'out_refund'].includes(after.move_type))) {
    return 'Only posted customer invoices and credit notes are sent to Flick';
  }
  if (!isAccountingManager(ctx)) return 'The Flick e-invoice status changes only through the server';
  if (FLICK_ATTEMPT_STATES.has(nowState) && empty(after.flick_attempt_id)) return 'A Flick send in progress needs an attempt ID';
  if (!FLICK_ATTEMPT_STATES.has(nowState) && !empty(after.flick_attempt_id)) return 'A Flick attempt ID is only kept while a send is in progress';
  if (nowState === 'submitting' && empty(after.flick_env)) return 'A Flick environment is required while sending';
  if (FLICK_DOCUMENT_STATES.has(nowState) && empty(after.flick_document_id)) return 'A Flick document ID is required for this status';
  if (!nowState && hasAny) return 'Flick details cannot remain without a Flick status';
  const isCutover = ['unknown', 'processing', 'completed'].includes(wasState) && nowState === 'submitting'
    && !empty(before?.flick_env) && clean(after.flick_env) !== clean(before.flick_env);
  const prior = wasState === 'submitting' ? priorSnapshot(before?.flick_attempt_meta) : null;
  const isPriorRestore = Boolean(prior && nowState === clean(prior.flick_state));
  if (!ALLOWED_FLICK_TRANSITIONS[wasState]?.has(nowState) && !isCutover && !isPriorRestore) return 'Invalid Flick status transition';
  return null;
}

const sameEnv = (move, flickEnv) => !clean(move.flick_env) || !clean(flickEnv) || clean(move.flick_env) === clean(flickEnv);

/** Whether a posted UAE document may be sent to Flick now (flickEnv: the configured environment, when known). */
export function canSubmitToFlick(move, flickEnv = null) {
  if (!move) return { ok: false, reason: 'Document not found' };
  if (move.flick_state === 'submitting') return { ok: false, reason: 'A Flick send is already in progress for this document' };
  if (sameEnv(move, flickEnv)) {
    if (move.flick_state === 'unknown') {
      return { ok: false, reason: 'Flick did not confirm the last send; refresh the Flick status to resend it safely' };
    }
    if (move.flick_state === 'processing') return { ok: false, reason: 'This document was sent to Flick and is being processed' };
    if (move.flick_state === 'completed') return { ok: false, reason: 'This document was already delivered through Flick' };
    if (isFlickReported(move)) return { ok: false, reason: 'The UAE tax authority already has this e-invoice; issue a credit note instead' };
  }
  return { ok: true, reason: null };
}

/** Whether the Flick status of a document can be refreshed (or a lost send reconciled) in this environment. */
export function canRefreshFlick(move, flickEnv = null) {
  if (!move) return { ok: false, reason: 'Document not found' };
  if (!sameEnv(move, flickEnv)) {
    return { ok: false, reason: 'This document was sent to another Flick environment; switch MIZAN_FLICK_API_URL or MIZAN_FLICK_PARTICIPANT_ID to check it' };
  }
  if (!FLICK_ATTEMPT_STATES.has(move.flick_state) && !clean(move.flick_document_id)) {
    return { ok: false, reason: 'This document has not been sent to Flick yet' };
  }
  return { ok: true, reason: null };
}

/** Fields cleared when a refused or failed document goes back to draft; documents Flick holds (or reported) keep theirs. */
export function flickResetPatch(move) {
  if (!move || FLICK_LOCKED_STATES.has(move.flick_state) || isFlickReported(move)) return {};
  if (!FLICK_FIELDS.some((f) => !empty(move[f]))) return {};
  return Object.fromEntries(FLICK_FIELDS.map((f) => [f, null]));
}
