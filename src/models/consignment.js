// Consignment (Odoo's "Consignment" setting, stock.group_tracking_owner): goods owned by another partner are kept on
// quants with their owner. stock_account never values them: no valuation layer, no journal entry, no quant value.
import { read } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';

export const CONSIGNMENT_OFF = 'Turn on Consignment in the Inventory settings to assign an owner';
export const OWNER_MISSING = 'Select an existing owner';
export const CONSIGNED_CORRECTION = 'Done quantities of goods owned by another partner cannot be corrected; create a return instead';

/** Whether the Consignment setting is on (Odoo res.config.settings group_stock_tracking_owner). */
export const consignmentOn = (db) => inventoryFeature(db, 'group_stock_tracking_owner');

/**
 * Odoo stock_account _should_exclude_for_valuation (stock.quant and stock.move.line): stock owned by a partner other
 * than the company's own contact is not valued. Stock assigned to the company itself stays valued.
 */
export function consigned(db, ownerId, companyId) {
  if (!ownerId) return false;
  return ownerId !== (read(db, 'res.company', companyId ?? 1)?.partner_id ?? null);
}

/** Whether a quant belongs to the company's valuation. */
export const valuedQuant = (db, q) => !consigned(db, q?.owner_id, q?.company_id ?? 1);

/** The owner a transfer line moves: Assign Owner on the transfer wins over the line's own (Odoo stock.picking _action_done). */
export const lineOwner = (picking, line) => picking?.owner_id || line?.owner_id || null;

/** Same owner, an empty owner matching only stock without one (Odoo's strict quant gathering). */
export const sameOwner = (a, b) => (a || null) === (b || null);

/** The error for an owner that is not an existing contact, or null. */
export const ownerError = (db, ownerId) => (ownerId && !read(db, 'res.partner', ownerId) ? OWNER_MISSING : null);

/**
 * Owners on a transfer (Assign Owner and each line's From Owner) are existing contacts. A new owner needs the Consignment
 * setting, unless the transfer's products already have stock of that owner (a reservation copies it from the quants).
 */
export function pickingOwnerGuard(db, before, r) {
  const company = r?.company_id ?? 1;
  const stocked = (productId, ownerId) => (db.records['stock.quant'] ?? []).some((q) => q.product_id === productId && (q.company_id ?? 1) === company && q.owner_id === ownerId);
  const allowed = (ownerId, productIds) => ownerError(db, ownerId) ?? (consignmentOn(db) || productIds.some((id) => stocked(id, ownerId)) ? null : CONSIGNMENT_OFF);
  if (r?.owner_id && !sameOwner(before?.owner_id, r.owner_id)) {
    const error = allowed(r.owner_id, (r.move_ids ?? []).map((l) => l.product_id));
    if (error) return error;
  }
  const known = new Set((before?.move_ids ?? []).map((l) => l.owner_id).filter(Boolean));
  for (const line of r?.move_ids ?? []) {
    const error = line?.owner_id && !known.has(line.owner_id) ? allowed(line.owner_id, [line.product_id]) : null;
    if (error) return error;
  }
  return null;
}
