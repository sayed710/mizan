// Consignment in a synced diff: stock owned by another partner is never valued, so the valuation replay cannot see it.
// Its quantities may change only as the transfers the diff completes move it, owner by owner.
import { read } from './orm.js';
import { consigned, lineOwner } from './models/consignment.js';
import { doneQty } from './models/picking.js';
import { lineDestination } from './models/putaway.js';

export const CONSIGNED_STOCK = 'Stock owned by another partner can only change through a transfer that moves it';
const EPS = 1e-6;
const HOLDS_STOCK = ['internal', 'transit'];

/** Quantities of consigned stock per product, company and owner. */
function consignedTotals(db) {
  const totals = new Map();
  for (const q of db.records['stock.quant'] ?? []) {
    if (!consigned(db, q.owner_id, q.company_id ?? 1)) continue;
    const key = `${q.product_id}|${q.company_id ?? 1}|${q.owner_id}`;
    totals.set(key, (totals.get(key) ?? 0) + (Number(q.quantity) || 0));
  }
  return totals;
}

/** Whether a transfer's place keeps stock; an empty place is the company's stock location. */
const keeps = (db, id) => !id || HOLDS_STOCK.includes(read(db, 'stock.location', id)?.usage);

/**
 * The error when the diff changes consigned stock other than as the lines of the transfers it completes say (their owner
 * and done quantity, into or out of stock), or null. A line cannot claim a partner's goods while taking the company's own.
 */
export function consignedStockError(original, staged, changed) {
  if (!changed.some(([model]) => model === 'stock.quant' || model === 'stock.picking')) return null;
  const before = consignedTotals(original);
  const after = consignedTotals(staged);
  if (!before.size && !after.size) return null;
  const moved = new Map();
  for (const [model, rec] of changed) {
    if (model !== 'stock.picking' || rec.state !== 'done' || rec.picking_type === 'dropship' || read(original, 'stock.picking', rec.id)?.state === 'done') continue;
    const company = rec.company_id ?? 1;
    for (const line of rec.move_ids ?? []) {
      const owner = lineOwner(rec, line);
      if (!consigned(staged, owner, company)) continue;
      const qty = doneQty(line);
      // As validation moves them: a receipt only brings goods in, a delivery only takes them out.
      const delta = (rec.picking_type !== 'outgoing' && keeps(staged, lineDestination(rec, line)) ? qty : 0)
        - (rec.picking_type !== 'incoming' && keeps(staged, line.location_id ?? rec.location_id) ? qty : 0);
      const key = `${line.product_id}|${company}|${owner}`;
      moved.set(key, (moved.get(key) ?? 0) + delta);
    }
  }
  for (const key of new Set([...before.keys(), ...after.keys(), ...moved.keys()])) {
    if (Math.abs((after.get(key) ?? 0) - (before.get(key) ?? 0) - (moved.get(key) ?? 0)) > EPS) return CONSIGNED_STOCK;
  }
  return null;
}
