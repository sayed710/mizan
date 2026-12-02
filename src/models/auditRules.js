// Canonical audit-trail scope constants and message-classification predicate.

/** Models tracked by the Accounting Audit Trail. */
export const AUDIT_MODELS = ['account.move', 'account.payment', 'account.account', 'account.tax', 'res.company', 'res.partner'];

/** Lock-date fields tracked on res.company. */
export const LOCK_DATE_FIELDS = ['lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'hard_lock_date'];

/**
 * Canonical message kind: anything other than `'note'` is treated as `'tracking'`.
 * @param {any} kind
 * @returns {'note' | 'tracking'}
 */
export const messageKind = (kind) => (kind === 'note' ? 'note' : 'tracking');

/**
 * Whether `partnerId` is referenced by a move (header or line) of a company with `audit_trail === true`.
 * @param {any} db
 * @param {any} partnerId
 * @returns {boolean}
 */
export function isAuditedPartner(db, partnerId) {
  if (!db || !partnerId) return false;
  const auditedCompanies = new Set(
    (db.records?.['res.company'] ?? [])
      .filter((c) => c?.audit_trail === true)
      .map((c) => c.id),
  );
  if (!auditedCompanies.size) return false;
  return (db.records?.['account.move'] ?? []).some((m) => {
    if (!auditedCompanies.has(m?.company_id ?? 1)) return false;
    if (m.partner_id === partnerId) return true;
    return (m.line_ids ?? []).some((l) => l?.partner_id === partnerId)
      || (m.invoice_line_ids ?? []).some((l) => l?.partner_id === partnerId);
  });
}

/** Whether a `res.company` tracking message modifies a tracked lock-date field (legacy entries without `field` stay covered). */
const isProtectedCompanyTracking = (msg) =>
  messageKind(msg.kind) === 'tracking' && (msg.field ? LOCK_DATE_FIELDS.includes(msg.field) : true);

/**
 * Whether a chatter/tracking message belongs to the financial Audit Trail (tracking events only).
 * @param {any} msg
 * @param {any} [db]
 * @returns {boolean}
 */
export function isAuditTrackingMessage(msg, db = null) {
  if (!msg || !AUDIT_MODELS.includes(msg.model) || messageKind(msg.kind) !== 'tracking') return false;
  if (msg.model === 'res.company') return isProtectedCompanyTracking(msg);
  if (msg.model === 'res.partner') return isAuditedPartner(db, msg.res_id);
  return true;
}

/**
 * Whether a chatter/tracking message is protected from client-side removal during sync.
 * Keeps all messages on core financial models protected, lock-date tracking on `res.company`,
 * and tracking messages on audited `res.partner` records.
 * @param {any} msg
 * @param {any} [db]
 * @returns {boolean}
 */
export function isProtectedAuditMessage(msg, db = null) {
  if (!msg || !AUDIT_MODELS.includes(msg.model)) return false;
  if (msg.model === 'res.company') return isProtectedCompanyTracking(msg);
  if (msg.model === 'res.partner') return messageKind(msg.kind) === 'tracking' && isAuditedPartner(db, msg.res_id);
  return true;
}
