import { analyticLineAccountIds } from './analytic_distribution.js';
import { SHARED_MODELS, read, search } from './orm.js';
import { OPTIONAL_COMPANY_MODELS } from './company-visibility.js';
import { companyFilter, currentCompany, restrictRecords, scopeAuditChanges, visibleTo } from './models/company.js';
import { resolveDocumentJournal } from './models/ledger.js';
import { isMoveSettledByPayment } from './models/pay.js';
import { deferralLinksMove } from './models/deferred.js';
import { effectivePickingType } from './models/stock-location.js';

/** Search UI records in the allowed companies, keeping shared records. */
export const viewRecords = (db, model, options) => companyFilter(db, search(db, model, options), model);

/** Records visible in an action before search-panel filtering. */
export const actionRecords = (db, leaf, rel, archived = false) =>
  viewRecords(db, leaf.model, {
    includeArchived: archived === true || archived === 'all',
    includeInactiveParents: archived === false && Boolean(leaf.includeInactiveParents),
  })
    .filter((r) => {
      if (archived === true && r.active !== false) return false;
      if (leaf.domain && !leaf.domain(r, db)) return false;
      if (!rel) return true;
      if (rel.field === 'payment_id' && leaf.model === 'account.move') {
        const payment = read(db, 'account.payment', rel.id);
        return isMoveSettledByPayment(r, payment);
      }
      if (rel.field === 'move_id' && leaf.model === 'account.deferral') {
        return deferralLinksMove(r, rel.id);
      }
      if (rel.field === 'journal_id' && leaf.model === 'account.move') {
        const jId = r.journal_id ?? (r.state === 'draft' && r.move_type !== 'entry' ? resolveDocumentJournal(db, r)?.id : null);
        return jId === rel.id;
      }
      if (rel.field === 'picking_type_id' && leaf.model === 'stock.picking') {
        const ptId = effectivePickingType(db, r)?.id ?? null;
        return rel.ids ? rel.ids.includes(ptId) : ptId === rel.id;
      }
      if (leaf.model === 'account.analytic.line' && rel.field === 'account_id') return analyticLineAccountIds(r).some((id) => (rel.ids ?? [rel.id]).includes(id));
      return rel.ids ? rel.ids.includes(r[rel.field]) : r[rel.field] === rel.id;
    });

/** Allowed many2one choices plus the current value, even if foreign or archived. */
export function relationCandidates(db, model, value) {
  const records = viewRecords(db, model);
  const current = value && read(db, model, Number(value));
  return current && !records.some((r) => r.id === current.id) ? [...records, current] : records;
}

/** Read-only dashboard input for calculations that search several models. */
export function companyViewDb(db) {
  const allowed = new Set(db.settings?.allowed_company_ids ?? [currentCompany(db)]);
  const view = { ...db, records: { ...restrictRecords(db, allowed).records } };
  // A visible invoice keeps the payment term it was issued with, even one stamped with another company (Qodo 27).
  const terms = new Set((view.records['account.move'] ?? []).map((m) => m.invoice_payment_term_id).filter(Boolean));
  const kept = new Set((view.records['account.payment.term'] ?? []).map((t) => t.id));
  const referenced = (db.records['account.payment.term'] ?? []).filter((t) => terms.has(t.id) && !kept.has(t.id));
  if (referenced.length) view.records['account.payment.term'] = [...(view.records['account.payment.term'] ?? []), ...referenced].sort((a, b) => a.id - b.id);
  // Legacy product quantities have no company field and belong to company 1; valuation uses them as a fallback.
  if (!allowed.has(1) && view.records.product) view.records.product = view.records.product.map((product) => ({ ...product, qty_available: 0 }));
  return { ...view, messages: scopeAuditRows(db, db.messages ?? []) };
}

// Legacy rows resolve through the current record; unresolved ownership is not visible to restricted views. A row marked
// shared (a vendor price line with no company, shared by every company as in Odoo) follows the line while it exists and
// stays visible to every company once the line is deleted.
export const scopeAuditRows = (db, rows) => {
  const allowed = new Set(db.settings?.allowed_company_ids ?? [currentCompany(db)]);
  return rows.filter((row) => {
    if (Number.isInteger(row.company_id) && row.company_id > 0) return allowed.has(row.company_id);
    if (Array.isArray(row.company_ids) && row.company_ids.length) return row.company_ids.some((id) => allowed.has(id));
    const record = (db.records[row.model] ?? []).find((r) => r.id === row.res_id);
    if (record) return visibleTo(allowed, row.model, record, db);
    if (row.shared === true && OPTIONAL_COMPANY_MODELS.has(row.model)) return true;
    return SHARED_MODELS.has(row.model) && !(row.model === 'res.partner' && (db.records['res.company'] ?? []).some((c) => c.partner_id === row.res_id && !allowed.has(c.id)));
  }).map((row) => (row.changes && typeof row.changes === 'object' ? { ...row, changes: scopeAuditChanges(row.model, row.changes, allowed) } : row));
};
