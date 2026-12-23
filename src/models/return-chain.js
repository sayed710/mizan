// Returns of returns (Odoo 20 `_create_return` works on any done transfer, a return included): each return goes back the
// way the transfer it returns came, so a chain alternates between the direction of the transfer it started from and the
// opposite one. A return of a customer return ships to the customer again; a return of a vendor return is received again.
import { readStoredField } from '../orm.js';

const OPPOSITE = { incoming: 'outgoing', outgoing: 'incoming' };

/** How many returns separate a transfer from the one its chain started from: 0 for that transfer, 1 for its return, 2 for a return of that return. */
export function returnDepth(db, picking) {
  let depth = 0;
  const seen = new Set(picking?.id != null ? [picking.id] : []);
  for (let id = picking?.return_of ?? null; id != null && !seen.has(id); id = readStoredField(db, 'stock.picking', id, 'return_of') ?? null) {
    seen.add(id);
    depth += 1;
  }
  return depth;
}

/** Whether a transfer takes goods back against the transfer its chain started from: a return, a return of a return of a return... */
export const reversesFlow = (db, picking) => returnDepth(db, picking) % 2 === 1;

/** The operation type of the transfer a chain of returns started from (a receipt and a delivery swap with each return). */
export function rootPickingType(db, picking) {
  const type = picking?.picking_type;
  return reversesFlow(db, picking) ? (OPPOSITE[type] ?? type) : type;
}

/** Goods leaving for the customer: a delivery, or a return of a customer return. */
export const toCustomer = (db, picking) => picking?.picking_type === 'outgoing' && rootPickingType(db, picking) === 'outgoing';

/** Goods coming back from the customer: a customer return, at any depth of the chain. */
export const fromCustomer = (db, picking) => picking?.picking_type === 'incoming' && rootPickingType(db, picking) === 'outgoing';
