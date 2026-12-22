// Goods in transit inside a synced diff: only transfers the diff completes may change them.
import { read } from './orm.js';
import { lineDestination } from './models/putaway.js';
import { isCountAdjustment } from './syncStockCounts.js';
import { consigned, lineOwner } from './models/consignment.js';

const EPS = 1e-6;
const keyOf = (companyId, locationId, productId) => `${companyId ?? 1}:${locationId}:${productId}`;

/** Refuse transit quantities that the transfers completed by this diff do not explain, and counts of the company's own goods that booked no valuation. */
export function transitStockError(stored, staged) {
  const isTransit = (id) => Boolean(id) && read(staged, 'stock.location', id)?.usage === 'transit';
  const change = new Map();
  const add = (companyId, locationId, productId, qty) => {
    const key = keyOf(companyId, locationId, productId);
    change.set(key, (change.get(key) ?? 0) + qty);
  };
  for (const [db, sign] of [[staged, 1], [stored, -1]]) {
    for (const q of db.records['stock.quant'] ?? []) if (isTransit(q.location_id)) add(q.company_id, q.location_id, q.product_id, sign * (Number(q.quantity) || 0));
  }
  const storedStates = new Map((stored.records['stock.picking'] ?? []).map((p) => [p.id, p.state]));
  const valued = new Set((staged.records['stock.valuation.layer'] ?? []).map((layer) => layer.picking_id).filter(Boolean));
  for (const p of staged.records['stock.picking'] ?? []) {
    if (p.state !== 'done' || storedStates.get(p.id) === 'done') continue;
    for (const line of p.move_ids ?? []) {
      const from = line.location_id ?? p.location_id;
      const to = lineDestination(p, line);
      if (!isTransit(from) && !isTransit(to)) continue;
      // A count of goods owned by another partner books no valuation (applyInventory); syncConsignment.js checks that its
      // owner's quant changed exactly as the count says.
      if (isCountAdjustment(staged, p) && !valued.has(p.id) && !consigned(staged, lineOwner(p, line), p.company_id ?? 1)) return 'Transit stock can only move through its receipt';
      if (isTransit(from)) add(p.company_id, from, line.product_id, Number(line.qty) || 0);
      if (isTransit(to)) add(p.company_id, to, line.product_id, -(Number(line.qty) || 0));
    }
  }
  return [...change.values()].some((rest) => Math.abs(rest) > EPS) ? 'Transit stock can only move through its receipt' : null;
}
