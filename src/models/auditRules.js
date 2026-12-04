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

const auditedPartnerCache = new WeakMap();
const EMPTY_ARRAY = [];

/**
 * Return the Set of partner IDs referenced by any move (header or line) of a company with `audit_trail === true`.
 * Memoized with a WeakMap keyed on `db.records['account.move']` and `db.records['res.company']`.
 * @param {any} db
 * @returns {Set<any>}
 */
export function auditedPartnerIds(db) {
  if (!db) return new Set();
  const moves = Array.isArray(db.records?.['account.move']) ? db.records['account.move'] : EMPTY_ARRAY;
  const companies = Array.isArray(db.records?.['res.company']) ? db.records['res.company'] : EMPTY_ARRAY;
  let byCompany = auditedPartnerCache.get(moves);
  if (!byCompany) {
    byCompany = new WeakMap();
    auditedPartnerCache.set(moves, byCompany);
  }
  const cached = byCompany.get(companies);
  if (cached) return cached;

  const auditedCompanies = new Set(
    companies
      .filter((c) => c?.audit_trail === true)
      .map((c) => c.id),
  );
  const ids = new Set();
  if (auditedCompanies.size) {
    for (const m of moves) {
      if (!m || !auditedCompanies.has(m.company_id ?? 1)) continue;
      if (m.partner_id) ids.add(m.partner_id);
      if (Array.isArray(m.line_ids)) {
        for (const l of m.line_ids) {
          if (l?.partner_id) ids.add(l.partner_id);
        }
      }
      if (Array.isArray(m.invoice_line_ids)) {
        for (const l of m.invoice_line_ids) {
          if (l?.partner_id) ids.add(l.partner_id);
        }
      }
    }
  }
  byCompany.set(companies, ids);
  return ids;
}

/**
 * Whether `partnerId` is referenced by a move (header or line) of a company with `audit_trail === true`.
 * @param {any} db
 * @param {any} partnerId
 * @returns {boolean}
 */
export function isAuditedPartner(db, partnerId) {
  if (!db || !partnerId) return false;
  return auditedPartnerIds(db).has(partnerId);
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
