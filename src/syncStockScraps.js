// Scraps inside a synced diff: each validated scrap booked its own done transfer and, when valued, one valuation layer.
import { read } from './orm.js';
import { validateScrap } from './models/scrap.js';

/** Whether a layer was booked by a scrap order. The transfer of a scrap is numbered again when the scrap is repeated. */
export const isScrapLayer = (db, layer) => layer.picking_id != null && (db.records['stock.scrap'] ?? []).some((scrap) => scrap.scrap_picking_id === layer.picking_id);

/** The scraps a diff validated, each with the layer it booked (which places it among the client's other operations). */
export function validatedScraps(original, changed, layers) {
  return changed
    .filter(([model, rec]) => model === 'stock.scrap' && rec.state === 'done' && read(original, 'stock.scrap', rec.id)?.state !== 'done')
    .map(([, scrap]) => ({ scrap, layer: layers.find((layer) => layer.picking_id === scrap.scrap_picking_id && layer.product_id === scrap.product_id) }))
    .filter(({ layer }) => layer);
}

/** Validate one scrap again, as the client filled it in. */
export function replayScrap(db, { scrap }, staged = null) {
  const company = scrap.company_id ?? 1;
  const lotName = scrap.lot_name || (scrap.lot_id && staged ? read(staged, 'stock.lot', scrap.lot_id)?.name : '') || '';
  const serverLot = lotName
    ? (db.records['stock.lot'] ?? []).find((l) => l.product_id === scrap.product_id && l.name === lotName && (l.company_id ?? 1) === company)
    : null;
  const pending = { ...scrap, state: 'draft', move_id: null, scrap_value: 0, scrap_picking_id: null, lot_id: serverLot?.id ?? null, lot_name: lotName };
  const rest = (db.records['stock.scrap'] ?? []).filter((row) => row.id !== scrap.id);
  const seeded = { ...db, records: { ...db.records, 'stock.scrap': [...rest, pending] }, seq: { ...db.seq, 'stock.scrap': Math.max(db.seq?.['stock.scrap'] ?? 0, scrap.id) } };
  // The client scrapped it: past the Insufficient Quantity warning when the location held less.
  return validateScrap(seeded, pending, scrap.date_done, { confirmInsufficient: true });
}
