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
function costEdits(staged, rec, before, layers, { skipFallback = false } = {}) {
  const revaluations = layers.filter((layer) => layer.kind === 'revaluation' && !layer.method_change);
  const method = methodOf(staged, rec);
  if (revaluations.length) {
    if (!rec.lot_valuated) return revaluations.map((layer) => ({ model: 'product', id: rec.id, vals: { cost: layer.unit_cost }, layer }));
    const productCostChanged = (Number(before.cost) || 0) !== (Number(rec.cost) || 0);
    const lotsOfProduct = (staged.records['stock.lot'] ?? []).filter((l) => l.product_id === rec.id);
    const allLotsMatchProductCost = lotsOfProduct.length > 0 && lotsOfProduct.every((l) => Number(l.cost) === Number(rec.cost));
    const edits = [];
    let emittedProductReval = false;
    for (const layer of revaluations) {
      if (layer.lot_id == null || (productCostChanged && allLotsMatchProductCost && Number(layer.unit_cost) === Number(rec.cost))) {
        if (!emittedProductReval) {
          edits.push({ model: 'product', id: rec.id, vals: { cost: layer.unit_cost }, layer });
          emittedProductReval = true;
        }
      } else {
        edits.push({ model: 'stock.lot', id: layer.lot_id, vals: { cost: layer.unit_cost }, layer });
      }
    }
    return edits;
  }
  if (skipFallback) return [];
  if ((Number(before.cost) || 0) === (Number(rec.cost) || 0)) return [];
  // Every movement of a lot-valued or FIFO product moves its cost: a delivery changes the mix of units it averages.
  if (method === 'fifo' || (rec.lot_valuated && method !== 'standard')) return layers.length ? [] : [{ model: 'product', id: rec.id, vals: { cost: rec.cost } }];
  if (method === 'average' && layers.some(movesCost)) return [];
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
  const methodLayer = (id) => (layersOf.get(id) ?? []).filter((layer) => layer.method_change).sort((a, b) => a.id - b.id)[0];
  const editedLots = new Set();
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
    } else if (model === 'product' && rec.type === 'goods' && (valued.has(rec.id) || layersOf.has(rec.id))) {
      const pLayers = layersOf.get(rec.id) ?? [];
      const costPart = costEdits(staged, rec, before, pLayers, { skipFallback: settings.includes('lot_valuated') });
      for (const e of costPart) if (e.model === 'stock.lot') editedLots.add(e.id);
      const layer = methodLayer(rec.id);
      // The switch starts from the product's cost, which may be edited with it: its first layer holds that cost.
      const cost = settings.includes('lot_valuated') ? { cost: layer?.unit_cost ?? rec.cost } : {};
      const own = [...(settings.length ? [{ model, id: rec.id, vals: { ...pick(rec, settings), ...cost }, layer }] : []), ...costPart];
      if (own.length) products.add(rec.id);
      edits.push(...own);
    }
  }
  for (const [model, rec] of changed) {
    if (model !== 'stock.lot' || editedLots.has(rec.id)) continue;
    const before = read(original, 'stock.lot', rec.id);
    if (!before || (Number(before.cost) || 0) === (Number(rec.cost) || 0)) continue;
    const p = read(staged, 'product', rec.product_id);
    if (!p?.lot_valuated || products.has(rec.product_id)) continue;
    const pLayers = layersOf.get(rec.product_id) ?? [];
    const lotMoved = pLayers.some((l) => l.lot_id === rec.id && (movesCost(l) || l.kind === 'adjustment' || l.kind === 'out' || l.method_change));
    if (lotMoved || methodOf(staged, p) === 'fifo') continue;
    products.add(rec.product_id);
    edits.push({ model: 'stock.lot', id: rec.id, vals: { cost: rec.cost } });
  }
  return { edits, products };
}

/** Edits that booked nothing have no place of their own: they are tried before the diff's transfers, then after them. */
export const editPosition = (edit, late) => edit.layer?.id ?? (late ? LAST : FIRST);

/** Repeat one edit on the server's data. FIFO stock is revalued company by company, as its layers say. */
export function replayCostingEdit(db, edit, date, staged = null) {
  if (edit.model === 'stock.lot') {
    const stagedLot = staged ? read(staged, 'stock.lot', edit.id) : null;
    const lot = (stagedLot && (db.records['stock.lot'] ?? []).find((l) => l.product_id === stagedLot.product_id && l.name === stagedLot.name && (l.company_id ?? 1) === (stagedLot.company_id ?? 1)))
      ?? read(db, 'stock.lot', edit.id);
    if (!lot) throw new Error('The lot does not exist');
    const p = read(db, 'product', lot.product_id);
    if (p && edit.layer && methodOf(db, p) === 'fifo') {
      return revalue(db, p.id, edit.layer.unit_cost, { date, company_id: edit.layer.company_id ?? 1, lot_id: lot.id });
    }
    return applyCostingEdit(db, 'stock.lot', lot.id, edit.vals, { date });
  }
  const p = edit.model === 'product' && read(db, 'product', edit.id);
  if (p && edit.layer && !edit.layer.method_change && !p.lot_valuated && methodOf(db, p) === 'fifo') {
    return revalue(db, p.id, edit.layer.unit_cost, { date, company_id: edit.layer.company_id ?? 1 });
  }
  return applyCostingEdit(db, edit.model, edit.id, edit.vals, { date });
}
