// Physical counts inside a synced diff: each applied quant booked its own done transfer and one valuation layer.
import { create, getActiveCompany, read, search, setActiveCompany, write } from './orm.js';
import { applyInventory, ensureQuants } from './models/quant.js';

const isLoss = (db, id) => read(db, 'stock.location', id)?.usage === 'inventory';

/** A physical count posts its own adjustment transfer, already done, against an inventory location. */
export const isCountAdjustment = (db, rec) => rec.origin === 'Physical Inventory' && [rec.location_id, rec.location_dest_id].some((id) => isLoss(db, id));

/** The counts a diff applied, each with the layer it booked (which places it among the client's other operations). */
export function appliedCounts(original, staged, changed, layers) {
  return changed
    .filter(([model, rec]) => model === 'stock.picking' && rec.state === 'done' && !read(original, 'stock.picking', rec.id) && isCountAdjustment(staged, rec))
    .map(([, rec]) => ({ count: rec, inbound: isLoss(staged, rec.location_id), layer: layers.find((layer) => layer.picking_id === rec.id) }))
    .filter(({ count, layer }) => layer && count.move_ids?.length === 1 && count.move_ids[0].product_id === layer.product_id);
}

/** Apply one count again: the same difference, on the server's quantity of the same quant. */
export function replayCount(db, { count, inbound, layer }) {
  const line = count.move_ids[0];
  const company = count.company_id ?? 1;
  const location_id = inbound ? count.location_dest_id : count.location_id;
  const lot_id = line.lot_name ? search(db, 'stock.lot').find((lot) => lot.product_id === line.product_id && lot.name === line.lot_name && (lot.company_id ?? 1) === company)?.id : null;
  if (lot_id === undefined) throw new Error('The counted lot does not exist');
  const previous = getActiveCompany();
  setActiveCompany(company);
  try {
    let next = ensureQuants(db, [line.product_id]);
    const package_id = (inbound ? line.result_package_id : line.package_id) || null;
    const owner_id = line.owner_id || null;
    let quant = (next.records['stock.quant'] ?? []).find((q) => q.product_id === line.product_id && q.location_id === location_id && (q.lot_id ?? null) === lot_id && (q.package_id ?? null) === package_id && (q.owner_id || null) === owner_id && (q.company_id ?? 1) === company);
    if (!quant) {
      const made = create(next, 'stock.quant', { product_id: line.product_id, location_id, lot_id, package_id, ...(owner_id ? { owner_id } : {}), company_id: company });
      next = made.db;
      quant = read(next, 'stock.quant', made.id);
    }
    next = write(next, 'stock.quant', quant.id, { inventory_quantity: quant.quantity + (inbound ? 1 : -1) * Number(line.qty), accounting_date: null });
    return applyInventory(next, [quant.id], { date: count.date_done, name: layer.reference, accounting_date: layer.date === count.date_done ? null : layer.date });
  } finally { setActiveCompany(previous); }
}
