// Landed costs inside a synced diff: each validated one is booked again on the server's data and compared.
import { read } from './orm.js';
import { selectedPickingIds } from './models/landed-cost-compute.js';
import { applyLandedCost } from './models/landed-costs.js';

/** The landed costs a diff validated, each with the first layer it booked (which places it among the client's other operations). */
export function validatedLandedCosts(original, staged, changed, layers) {
  return changed
    .filter(([model, rec]) => model === 'stock.landed.cost' && rec.state === 'done' && read(original, model, rec.id)?.state !== 'done')
    .map(([, landed]) => {
      const moves = new Set(landed.account_move_ids ?? []);
      const products = new Set(selectedPickingIds(landed).flatMap((id) => (read(staged, 'stock.picking', id)?.move_ids ?? []).map((line) => line.product_id)));
      return { landed, products, layer: layers.find((layer) => layer.kind === 'landed' && moves.has(layer.move_id)) };
    });
}

const replaceRecord = (db, model, rec) => ({
  ...db,
  records: { ...db.records, [model]: [...(db.records[model] ?? []).filter((row) => row.id !== rec.id), rec].sort((a, b) => a.id - b.id) },
  seq: { ...db.seq, [model]: Math.max(db.seq?.[model] ?? 0, rec.id) },
});

/** Validate one landed cost again, with the adjustment lines the client filled in and the bill it comes from. */
export function replayLandedCost(db, { landed }, staged) {
  const bill = landed.bill_id ? read(staged, 'account.move', landed.bill_id) : null;
  const pending = { ...landed, state: 'draft', account_move_ids: [], amount_total: 0 };
  return applyLandedCost(replaceRecord(bill ? replaceRecord(db, 'account.move', bill) : db, 'stock.landed.cost', pending), pending);
}

/** What a landed cost recorded on itself, with its entries in the comparable form `entryOf` gives. */
export const landedOutcome = (db, id, entryOf) => {
  const rec = read(db, 'stock.landed.cost', id);
  return [id, rec?.state, rec?.amount_total, (rec?.valuation_adjustment_lines ?? []).map((l) => [l.cost_line_index, l.picking_id, l.product_id, l.lot_id ?? null, l.quantity, l.former_cost, l.additional_landed_cost, l.final_cost]),
    (rec?.account_move_ids ?? []).map((moveId) => JSON.stringify(entryOf(moveId))).sort()];
};
