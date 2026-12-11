// Canonical audit-trail scope constants and message-classification predicate.

/** Models tracked by the Accounting Audit Trail. */
export const AUDIT_MODELS = ['account.move', 'account.payment', 'account.account', 'account.tax', 'res.company', 'res.partner'];

/** Lock-date fields tracked on res.company. */
export const LOCK_DATE_FIELDS = ['lock_date', 'sale_lock_date', 'purchase_lock_date', 'tax_lock_date', 'hard_lock_date'];

/** Status options for per-account audit working file reviews (Odoo 20 parity). */
export const AUDIT_ACCOUNT_STATUSES = [
  ['todo', 'To Review'],
  ['reviewed', 'Reviewed'],
  ['supervised', 'Supervised'],
  ['anomaly', 'Anomaly'],
];

/** Resolve the audit review status of `accountId` for `auditId` ('todo' when no status row exists). */
export function accountAuditStatus(db, accountId, auditId = null) {
  const aid = Number(auditId);
  if (!accountId || !Number.isSafeInteger(aid) || aid <= 0) return 'todo';
  const row = (db?.records?.['account.audit.account.status'] ?? []).find(
    (s) => s.audit_id === aid && s.account_id === accountId,
  );
  return row?.status || 'todo';
}

/** Delete protection shared by direct status deletion and account/working-file cascades. */
export function auditAccountStatusDeleteGuard(db, row, pending = null) {
  const isDoneIn = (src) => {
    const audit = row?.audit_id ? (src?.records?.['account.return'] ?? []).find((r) => r.id === row.audit_id) : null;
    return audit?.audit_status === 'done';
  };
  return isDoneIn(db) || isDoneIn(pending) ? 'Done audit files cannot be modified' : null;
}

/**
 * Canonical message kind: anything other than `'note'` is treated as `'tracking'`.
 * @param {any} kind
 * @returns {'note' | 'tracking'}
 */
export const messageKind = (kind) => (kind === 'note' ? 'note' : 'tracking');

const auditedPartnerCache = new WeakMap();
const EMPTY_ARRAY = [];

/**
 * Return `{ ids, companiesByPartner }` for partners referenced by any move (header or line) of a company with `audit_trail === true`.
 * Memoized with a WeakMap keyed on `db.records['account.move']` and `db.records['res.company']`.
 * @param {any} db
 * @returns {{ ids: Set<any>, companiesByPartner: Map<any, Set<number>> }}
 */
function auditedPartnerIndex(db) {
  if (!db) return { ids: new Set(), companiesByPartner: new Map() };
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
  const companiesByPartner = new Map();
  const trackPartner = (partnerId, companyId) => {
    if (!partnerId) return;
    ids.add(partnerId);
    let set = companiesByPartner.get(partnerId);
    if (!set) {
      set = new Set();
      companiesByPartner.set(partnerId, set);
    }
    set.add(companyId);
  };
  if (auditedCompanies.size) {
    for (const m of moves) {
      const companyId = m?.company_id ?? 1;
      if (!m || !auditedCompanies.has(companyId)) continue;
      if (m.partner_id) trackPartner(m.partner_id, companyId);
      if (Array.isArray(m.line_ids)) {
        for (const l of m.line_ids) {
          if (l?.partner_id) trackPartner(l.partner_id, companyId);
        }
      }
      if (Array.isArray(m.invoice_line_ids)) {
        for (const l of m.invoice_line_ids) {
          if (l?.partner_id) trackPartner(l.partner_id, companyId);
        }
      }
    }
  }
  const entry = { ids, companiesByPartner };
  byCompany.set(companies, entry);
  return entry;
}

/**
 * Return the Set of partner IDs referenced by any move (header or line) of a company with `audit_trail === true`.
 * Memoized with a WeakMap keyed on `db.records['account.move']` and `db.records['res.company']`.
 * @param {any} db
 * @returns {Set<any>}
 */
export function auditedPartnerIds(db) {
  return auditedPartnerIndex(db).ids;
}

/**
 * Durable audit metadata (`audited: true` + `company_id` or `company_ids`) for `partnerId` when
 * referenced by an audited company's move in `db` (or `afterDb`), or `null` otherwise.
 * @param {any} db
 * @param {any} partnerId
 * @param {any} [afterDb]
 * @returns {{ audited: true, company_id?: number, company_ids?: number[] } | null}
 */
export function partnerAuditMeta(db, partnerId, afterDb = null) {
  if (!partnerId) return null;
  const companies = new Set();
  for (const source of [db, afterDb]) {
    if (!source) continue;
    const own = auditedPartnerIndex(source).companiesByPartner.get(partnerId);
    if (own) for (const cid of own) companies.add(cid);
  }
  if (!companies.size) return null;
  const sorted = [...companies].sort((a, b) => a - b);
  return sorted.length === 1
    ? { audited: true, company_id: sorted[0] }
    : { audited: true, company_ids: sorted };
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
  if (msg.model === 'res.partner') return msg.audited === true || isAuditedPartner(db, msg.res_id);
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
  if (msg.model === 'res.partner') return messageKind(msg.kind) === 'tracking' && (msg.audited === true || isAuditedPartner(db, msg.res_id));
  return true;
}
