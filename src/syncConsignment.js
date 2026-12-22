// Consignment in a synced diff: stock owned by another partner is never valued, so the valuation replay cannot see it.
// Its quants may change only as the transfers the diff completes move them, owner by owner and place by place.
import { read } from './orm.js';
import { consigned, lineOwner } from './models/consignment.js';
import { doneQty } from './models/picking.js';
import { lineDestination } from './models/putaway.js';
import { moveQuantStock } from './models/quant.js';

export const CONSIGNED_STOCK = 'Stock owned by another partner can only change through a transfer that moves it';
const EPS = 1e-6;
const HOLDS_STOCK = ['internal', 'transit'];

/**
 * Quantities of consigned stock per product, company, owner, location and lot. The package is left out: unpacking
 * (package-move.js) takes goods out of their package where they are, with no transfer, as for the company's own stock.
 */
function consignedQuants(db) {
  const totals = new Map();
  for (const q of db.records['stock.quant'] ?? []) {
    if (!consigned(db, q.owner_id, q.company_id ?? 1)) continue;
    const key = `${q.product_id}|${q.company_id ?? 1}|${q.owner_id}|${q.location_id}|${q.lot_id || ''}`;
    totals.set(key, (totals.get(key) ?? 0) + (Number(q.quantity) || 0));
  }
  return totals;
}

/** Whether a transfer's place keeps stock; an empty place is the company's stock location. */
const keeps = (db, id) => !id || HOLDS_STOCK.includes(read(db, 'stock.location', id)?.usage);

/** The transfers the diff completes, in the order they were made (dropships hold no stock). */
const completed = (original, changed) => changed
  .filter(([model, rec]) => model === 'stock.picking' && rec.state === 'done' && rec.picking_type !== 'dropship' && read(original, 'stock.picking', rec.id)?.state !== 'done')
  .map(([, rec]) => rec)
  .sort((a, b) => a.id - b.id);

/**
 * The server's stock with the diff's places, lots, packages, owners and settings, the ones its transfers name. Quants and
 * products stay the server's own.
 */
function replayBase(original, staged) {
  const records = { ...original.records };
  for (const model of ['stock.location', 'stock.lot', 'stock.quant.package', 'res.partner', 'res.company']) records[model] = staged.records[model] ?? [];
  return { ...original, records, settings: staged.settings ?? original.settings, seq: { ...original.seq, ...staged.seq } };
}

/**
 * The error when the diff changes consigned stock other than as the lines of the transfers it completes say (their owner,
 * done quantity, places and lot, into or out of stock), or null. The consigned lines are moved again on the server's quants
 * as validation moves them, and every consigned quant must end as the diff has it. A line cannot claim a partner's goods
 * while taking the company's own, nor can a partner's goods change place without a transfer.
 */
export function consignedStockError(original, staged, changed) {
  if (!changed.some(([model]) => model === 'stock.quant' || model === 'stock.picking')) return null;
  const before = consignedQuants(original);
  const after = consignedQuants(staged);
  const transfers = completed(original, changed);
  const moves = transfers.some((rec) => (rec.move_ids ?? []).some((line) => consigned(staged, lineOwner(rec, line), rec.company_id ?? 1)));
  if (!before.size && !after.size && !moves) return null;
  let replay = replayBase(original, staged);
  try {
    for (const rec of transfers) {
      const company_id = rec.company_id ?? 1;
      const lines = (rec.move_ids ?? []).map((line) => ({ line, owner_id: lineOwner(rec, line), qty: doneQty(line) }))
        .filter(({ owner_id, qty }) => consigned(staged, owner_id, company_id) && qty > 0)
        .map(({ line, owner_id, qty }) => ({ line, moved: { ...line, qty, owner_id, company_id } }));
      // As validation moves them (transferQuants): every line leaves before any arrives. A receipt only brings goods in,
      // a delivery only takes them out.
      for (const { line, moved } of lines) {
        const from = line.location_id ?? rec.location_id ?? null;
        if (rec.picking_type !== 'incoming' && keeps(staged, from)) replay = moveQuantStock(replay, [{ ...moved, location_id: from, package_id: line.package_id || null }], -1);
      }
      for (const { line, moved } of lines) {
        const to = lineDestination(rec, line);
        if (rec.picking_type !== 'outgoing' && keeps(staged, to)) replay = moveQuantStock(replay, [{ ...moved, location_id: to, package_id: line.result_package_id || null }], 1);
      }
    }
  } catch {
    return CONSIGNED_STOCK;
  }
  const expected = consignedQuants(replay);
  for (const key of new Set([...before.keys(), ...after.keys(), ...expected.keys()])) {
    if (Math.abs((after.get(key) ?? 0) - (expected.get(key) ?? 0)) > EPS) return CONSIGNED_STOCK;
  }
  return null;
}
