// The unit of a transfer line. A line's quantities are stored in the product's stock unit, which all stock code reads;
// its own unit (`unit_id`, empty for the stock unit) only changes how they are shown and typed.
import { read } from '../orm.js';
import { convert, stockUomId, unitsCompatible } from './uom.js';

const stockUnitOf = (db, productId) => stockUomId(db, productId ? read(db, 'product', productId) : null);

/** The product's stock unit record, or null. */
export const stockUnit = (db, productId) => read(db, 'uom.uom', stockUnitOf(db, productId)) ?? null;
export const stockUnitName = (db, productId) => stockUnit(db, productId)?.name ?? '';

/** Whether a line of `productId` may be counted in `unitId`. */
export const lineUnitFits = (db, productId, unitId) => !productId || unitsCompatible(db, unitId, stockUnitOf(db, productId));

/** The unit a line is counted in: its own, or the stock unit when it has none or can no longer be measured in it. */
export const lineUnitId = (db, line) => (line?.unit_id && lineUnitFits(db, line.product_id, line.unit_id) ? line.unit_id : stockUnitOf(db, line?.product_id));

function convertQty(db, line, value, toShown) {
  const stockId = line?.unit_id && value != null && value !== '' ? stockUnitOf(db, line.product_id) : null;
  if (!stockId || !unitsCompatible(db, stockId, line.unit_id)) return value;
  // What was typed is kept to 12 digits, so a third of a dozen shown to 15 comes back as exactly 4 units.
  return toShown
    ? Number(convert(db, value, stockId, line.unit_id, { round: false }).toPrecision(15))
    : Number(convert(db, value, line.unit_id, stockId, { round: false }).toPrecision(12));
}

/** A line's stored quantity in the line's own unit. */
export const shownQty = (db, line, value) => convertQty(db, line, value, true);
/** A quantity in the line's own unit, as it is stored. */
export const storedQty = (db, line, value) => convertQty(db, line, value, false);

/**
 * As in Odoo, another unit or product keeps the numbers the line shows, and another product starts in its stock unit; it
 * also has nothing to do with the transfer the first product was allocated from.
 */
export function keepShownQuantities(line, key, db, _record, { previous } = {}) {
  if (!previous || (key !== 'unit_id' && key !== 'product_id')) return line;
  const next = key === 'product_id' && (line.unit_id || line.allocated_from) ? { ...line, unit_id: null, ...(line.allocated_from ? { allocated_from: null } : {}) } : line;
  const changed = ['qty', 'quantity'].filter((f) => previous[f] != null && previous[f] !== '');
  return { ...next, ...Object.fromEntries(changed.map((f) => [f, storedQty(db, next, shownQty(db, previous, previous[f]))])) };
}

/** Refuses a unit that cannot measure the line's product, except on as many lines as the stored transfer already had. */
export function lineUnitError(db, before, picking) {
  const key = (l) => `${l.product_id}:${l.unit_id}`;
  const stored = new Map();
  for (const l of (before?.move_ids ?? []).filter(Boolean)) stored.set(key(l), (stored.get(key(l)) ?? 0) + 1);
  for (const l of (picking.move_ids ?? []).filter((m) => m?.product_id && m.unit_id)) {
    if (read(db, 'uom.uom', l.unit_id) && lineUnitFits(db, l.product_id, l.unit_id)) continue;
    const left = stored.get(key(l)) ?? 0;
    if (!left) return 'The unit must be of the same category as the product unit.';
    stored.set(key(l), left - 1);
  }
  return null;
}
