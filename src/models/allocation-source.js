// Which transfer an allocated line waits for. Apart from allocation.js, so that picking.js can ask without an import cycle.
import { read } from '../orm.js';

const EPS = 1e-8;
/** States of a transfer that is still to be done. */
export const ACTIVE = ['draft', 'waiting', 'ready'];

/** Open transfer that will still bring the goods for `line` (following backorders of `allocated_from`), or null. */
export function pendingSource(db, line) {
  if (!line?.allocated_from) return null;
  const queue = [line.allocated_from];
  const seen = new Set();
  const all = db?.records?.['stock.picking'] ?? [];
  while (queue.length) {
    const id = queue.shift();
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    const p = read(db, 'stock.picking', id);
    if (!p || p.state === 'cancel') continue;
    if (ACTIVE.includes(p.state)) {
      const hasProd = (p.move_ids ?? []).some((m) => m.product_id === line.product_id && (Number(m.qty) || 0) > EPS);
      return hasProd ? p : null;
    }
    for (const c of all.filter((x) => x.backorder_id === p.id).sort((a, b) => a.id - b.id)) queue.push(c.id);
  }
  return null;
}
