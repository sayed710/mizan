import { models } from './registry.js';
import { read } from './orm.js';

const MISMATCH = 'Stock valuation of transfer {1} does not match the server computation';

const round = (value, digits) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;

/** Valuation layers of a picking added on top of `base`, with each layer's journal lines, in a comparable form. */
function pickingValuation(db, base, pickingId) {
  const known = new Set((base.records['stock.valuation.layer'] ?? []).map((layer) => layer.id));
  return (db.records['stock.valuation.layer'] ?? [])
    .filter((layer) => layer.picking_id === pickingId && !known.has(layer.id))
    .map((layer) => {
      const move = layer.move_id ? read(db, 'account.move', layer.move_id) : null;
      const lines = (move?.line_ids ?? [])
        .filter((line) => line.debit || line.credit)
        .map((line) => [line.account_id, round(line.debit, 2), round(line.credit, 2)])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return [layer.product_id, round(layer.quantity, 4), round(layer.value, 2), lines];
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/**
 * Transfers validated in a synced diff are validated again on the server's own data, in id order, and the
 * valuation layers and journal entries the client sent must equal the ones the server computes.
 * Returns an error message, or null.
 */
export function syncedStockValuationError(original, staged, changed) {
  const validate = models['stock.picking'].form.buttons.find((button) => button.label === 'Validate');
  const pickings = changed
    .filter(([model, rec]) => model === 'stock.picking' && rec.state === 'done')
    .map(([, rec]) => rec)
    // Only transfers the server already holds open; transfers created done belong to other workflows (counts, POS, scrap).
    .filter((rec) => ['draft', 'waiting', 'ready'].includes(read(original, 'stock.picking', rec.id)?.state))
    .sort((a, b) => a.id - b.id);
  let replay = original;
  for (const rec of pickings) {
    const before = read(original, 'stock.picking', rec.id);
    const pending = { ...before, state: before.state === 'waiting' ? 'waiting' : 'ready', move_ids: (rec.move_ids ?? []).map(({ quantity, ...line }) => line) };
    const seeded = { ...replay, records: { ...replay.records, 'stock.picking': replay.records['stock.picking'].map((item) => (item.id === rec.id ? pending : item)) } };
    let next;
    try {
      next = validate.run(seeded, pending).db;
    } catch {
      return MISMATCH.replace('{1}', rec.name || String(rec.id));
    }
    if (JSON.stringify(pickingValuation(next, seeded, rec.id)) !== JSON.stringify(pickingValuation(staged, original, rec.id))) {
      return MISMATCH.replace('{1}', rec.name || String(rec.id));
    }
    replay = next;
  }
  return null;
}
