// Cost and costing-method edits inside a synced diff: which ones it holds, and where they fall among its transfers.
import { read } from './orm.js';
import { COSTING_KEYS, applyCostingEdit, methodOf } from './models/valuation-changes.js';
import { revalue } from './models/valuation.js';

const FIRST = -1;
const LAST = Number.MAX_SAFE_INTEGER;
const pick = (rec, keys) => Object.fromEntries(keys.filter((key) => key in rec).map((key) => [key, rec[key]]));
const differing = (before, rec, keys) => keys.filter((key) => (before[key] ?? null) !== (rec[key] ?? null));

/** The diff's new valuation layers, in the order the client booked them, per product. */
export function newLayersByProduct(original, staged) {
  const known = new Set((original.records['stock.valuation.layer'] ?? []).map((layer) => layer.id));
  const out = new Map();
  for (const layer of staged.records['stock.valuation.layer'] ?? []) {
    if (!known.has(layer.id)) out.set(layer.product_id, [...(out.get(layer.product_id) ?? []), layer]);
  }
  return out;
}

/** Products with stock or a valuation history on the server: the only ones a costing edit can value again. */
function valuedProducts(original) {
  const ids = new Set((original.records['stock.valuation.layer'] ?? []).map((layer) => layer.product_id));
  for (const quant of original.records['stock.quant'] ?? []) if (quant.quantity) ids.add(quant.product_id);
  for (const p of original.records.product ?? []) if (p.qty_available || p.qty_rented) ids.add(p.id);
  return ids;
}

/** Average costs also move by themselves, with each receipt, landed cost or cancelled receipt. */
const movesCost = (layer) => ['in', 'landed'].includes(layer.kind) || layer.reversed_layer_id != null;

/** The cost edits of one product: one per revaluation it booked, else the new cost when nothing else explains it. */
function costEdits(staged, rec, before, layers) {
  const revaluations = layers.filter((layer) => layer.kind === 'revaluation' && !layer.method_change);
  if (revaluations.length) return revaluations.map((layer) => ({ model: 'product', id: rec.id, vals: { cost: layer.unit_cost }, layer }));
  const method = methodOf(staged, rec);
  if (method === 'fifo' || (Number(before.cost) || 0) === (Number(rec.cost) || 0) || (method === 'average' && layers.some(movesCost))) return [];
  return [{ model: 'product', id: rec.id, vals: { cost: rec.cost } }];
}

/**
 * The costing edits of a diff, each with the layer it booked (which places it among the client's other operations)
 * and the products they value again.
 */
export function costingEdits(original, staged, changed, layersOf) {
  const valued = valuedProducts(original);
  const edits = [];
  const products = new Set();
  const methodLayer = (id) => (layersOf.get(id) ?? []).find((layer) => layer.method_change);
  for (const [model, rec] of changed) {
    const before = COSTING_KEYS[model] && read(original, model, rec.id);
    if (!before) continue;
    const settings = differing(before, rec, COSTING_KEYS[model].filter((key) => key !== 'cost'));
    if (model === 'product.category') {
      if (!settings.length) continue;
      const affected = (staged.records.product ?? []).filter((p) => p.type === 'goods' && valued.has(p.id) && read(original, 'product', p.id)
        && methodOf(original, read(original, 'product', p.id)) !== methodOf(staged, p));
      affected.forEach((p) => products.add(p.id));
      edits.push({ model, id: rec.id, vals: pick(rec, settings), layer: affected.map((p) => methodLayer(p.id)).find(Boolean) });
    } else if (rec.type === 'goods' && (valued.has(rec.id) || layersOf.has(rec.id))) {
      const own = [...(settings.length ? [{ model, id: rec.id, vals: pick(rec, settings), layer: methodLayer(rec.id) }] : []), ...costEdits(staged, rec, before, layersOf.get(rec.id) ?? [])];
      if (own.length) products.add(rec.id);
      edits.push(...own);
    }
  }
  return { edits, products };
}

/** Edits that booked nothing have no place of their own: they are tried before the diff's transfers, then after them. */
export const editPosition = (edit, late) => edit.layer?.id ?? (late ? LAST : FIRST);

/** Repeat one edit on the server's data. A FIFO product is only revalued on request, for one company. */
export function replayCostingEdit(db, edit, date) {
  const p = edit.model === 'product' && read(db, 'product', edit.id);
  if (p && edit.layer && !edit.layer.method_change && methodOf(db, p) === 'fifo') {
    return revalue(db, p.id, edit.layer.unit_cost, { date, company_id: edit.layer.company_id ?? 1 });
  }
  return applyCostingEdit(db, edit.model, edit.id, edit.vals, { date });
}
