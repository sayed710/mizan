import { create, read } from '../orm.js';

const units = (db) => db.records['uom.uom'] ?? [];
const tolerance = (n) => Number.EPSILON * Math.max(1, Math.abs(n)) * 8;
const finite = (n, label) => {
  const value = Number(n);
  if (!Number.isFinite(value)) throw new Error(`${label} must be a finite number`);
  return value;
};
const positive = (n) => Number.isFinite(Number(n)) && Number(n) > 0;

function unit(db, id) {
  const r = read(db, 'uom.uom', id);
  if (!r) throw new Error('Select an existing unit of measure');
  if (!positive(r.ratio) || !positive(r.rounding)) throw new Error('Unit ratio and rounding must be positive');
  return r;
}

function pair(db, fromId, toId) {
  const from = unit(db, fromId);
  const to = unit(db, toId);
  if (from.category_id !== to.category_id) throw new Error('Cannot convert units from different categories');
  return { from, to };
}

/**
 * Whether a quantity can be converted between two units: none given, the same unit, or two existing units of one
 * category (convert throws otherwise). Lets a caller skip a stored row whose unit cannot measure the product.
 */
export function unitsCompatible(db, fromUomId, toUomId) {
  if (!fromUomId || !toUomId || fromUomId === toUomId) return true;
  const from = read(db, 'uom.uom', fromUomId);
  const to = read(db, 'uom.uom', toUomId);
  return !!from && !!to && from.category_id === to.category_id;
}

/** Convert quantity; UP (away from zero), not HALF-UP, matches product quantity rounding. */
export function convert(db, qty, fromUomId, toUomId, { round = true } = {}) {
  const { from, to } = pair(db, fromUomId, toUomId);
  const value = finite(finite(qty, 'Quantity') * Number(from.ratio) / Number(to.ratio), 'Converted quantity');
  if (!round) return value;
  const steps = Math.abs(value) / Number(to.rounding);
  return Number((Math.sign(value) * Math.ceil(steps - tolerance(steps)) * Number(to.rounding)).toPrecision(15));
}

/** Convert a price per source unit to a price per target unit, without currency rounding. */
export function convertPrice(db, price, fromUomId, toUomId) {
  const { from, to } = pair(db, fromUomId, toUomId);
  return finite(finite(price, 'Price') * Number(to.ratio) / Number(from.ratio), 'Converted price');
}

/** Resolve a legacy product unit; a box has no implied pack size and equals one unit. */
export function uomForLegacy(db, code) {
  const names = { unit: 'Units', kg: 'kg', m: 'm', l: 'L', hour: 'Hours', box: 'Units' };
  const categories = { unit: 'Unit', kg: 'Weight', m: 'Length', l: 'Volume', hour: 'Time', box: 'Unit' };
  const category = (db.records['uom.category'] ?? []).find((r) => r.name === categories[code]);
  return units(db).find((r) => r.name === names[code] && r.category_id === category?.id) ?? null;
}

/** The product's stock unit, a legacy unit code included. */
export const stockUomId = (db, product) => (product ? product.uom_id ?? uomForLegacy(db, product.uom ?? 'unit')?.id ?? null : null);

/**
 * The unit a document line starts in when someone picks its product. A purchase line takes the product's purchase
 * unit, then its stock unit (a legacy unit code included, so every bought product shows a unit); a sales line keeps
 * only an explicit unit. A quantity that arrives without a unit is in stock units: see `stockUomId`.
 */
export const productLineUomId = (db, product, purchase = false) => (purchase
  ? product && (product.uom_po_id ?? stockUomId(db, product))
  : product?.uom_id ?? null);

/**
 * Convert an explicitly unit-bearing order line to stock units, rounded up to the stock unit's step; legacy lines stay
 * unchanged. A line whose stock unit was only filled in for it (`uom_implicit`, see `implicitStockUnit`) was counted in
 * stock units already, so its quantity stays exactly as it was. `{ round: false }` gives the exact quantity (weights).
 */
export function lineToStockQty(db, line, product, options) {
  const qty = finite(line.qty ?? 0, 'Quantity');
  if (!line.uom_id) return qty;
  const stock = product?.uom_id ?? uomForLegacy(db, product?.uom ?? 'unit')?.id;
  if (!stock) throw new Error('Set the product stock unit of measure before converting');
  if (line.uom_implicit && line.uom_id === stock) return qty;
  return convert(db, qty, line.uom_id, stock, options);
}

/** The stock unit filled in for a line that arrived without one, marked so its quantity is never rounded to the unit's step. */
export const implicitStockUnit = (db, product) => {
  const uom_id = stockUomId(db, product);
  return uom_id ? { uom_id, uom_implicit: true } : {};
};

/** Fresh, seed-independent category specifications, with ratios in reference units. */
export function defaultUoms() {
  return [
    ['Unit', [['Units', 1], ['Dozens', 12]]],
    ['Weight', [['kg', 1], ['g', 0.001], ['t', 1000]]],
    ['Length', [['m', 1], ['cm', 0.01], ['km', 1000]]],
    ['Volume', [['L', 1], ['mL', 0.001]]],
    ['Time', [['Hours', 1], ['Days', 8]]],
  ].map(([name, definitions]) => ({ name, uoms: definitions.map(([name, ratio], i) => ({
    name, ratio, uom_type: i === 0 ? 'reference' : ratio < 1 ? 'smaller' : 'bigger',
    rounding: 0.01, active: true,
  })) }));
}

/** Create missing standard categories and units once, preserving existing configuration. */
export function ensureUoms(db) {
  let next = db;
  for (const spec of defaultUoms()) {
    let category = (next.records['uom.category'] ?? []).find((r) => r.name === spec.name);
    if (!category) {
      const made = create(next, 'uom.category', { name: spec.name });
      next = made.db;
      category = read(next, 'uom.category', made.id);
    }
    for (const vals of spec.uoms) {
      if (units(next).some((r) => r.category_id === category.id && r.name === vals.name)) continue;
      next = create(next, 'uom.uom', { ...vals, category_id: category.id }).db;
    }
  }
  return next;
}

function packaging(db, productId, packagingId) {
  const r = read(db, 'product.packaging', packagingId);
  if (!r || r.product_id !== productId) throw new Error('Select a packaging for this product');
  if (!positive(r.qty)) throw new Error('Packaging quantity must be positive');
  return r;
}

/** Greedily fill the largest product packagings first; quantities are in stock units. */
export function packagingSuggestion(db, productId, qty) {
  let remainder = finite(qty, 'Quantity');
  if (remainder < 0) throw new Error('Packaging quantity cannot be negative');
  const choices = (db.records['product.packaging'] ?? []).filter((r) => r.product_id === productId)
    .sort((a, b) => Number(b.qty) - Number(a.qty) || a.id - b.id);
  const packages = [];
  for (const r of choices) {
    const pack = packaging(db, productId, r.id);
    const steps = remainder / Number(pack.qty);
    const count = Math.floor(steps + tolerance(steps));
    if (!count) continue;
    packages.push({ packaging: pack, count });
    remainder = Number(Math.max(0, remainder - count * Number(pack.qty)).toPrecision(15));
  }
  return { packages, remainder };
}

function guardUom(db, before, r) {
  if (!read(db, 'uom.category', r.category_id)) return 'Select an existing UoM category';
  if (!positive(r.ratio) || !positive(r.rounding)) return 'Ratio and rounding must be positive finite numbers';
  if (!['reference', 'bigger', 'smaller'].includes(r.uom_type)) return 'Select a valid unit type';
  if ((r.uom_type === 'reference' && Number(r.ratio) !== 1)
    || (r.uom_type === 'bigger' && Number(r.ratio) <= 1)
    || (r.uom_type === 'smaller' && Number(r.ratio) >= 1)) return 'The ratio must match the unit type';
  const others = units(db).filter((u) => u.id !== before?.id);
  if (before?.uom_type === 'reference' && (r.uom_type !== 'reference' || r.category_id !== before.category_id)) return 'A category must keep its reference unit';
  const reference = others.find((u) => u.category_id === r.category_id && u.uom_type === 'reference');
  if (r.uom_type === 'reference' && reference) return 'Only one reference unit is allowed per category';
  if (r.uom_type !== 'reference' && !reference) return 'Create the category reference unit first';
  return null;
}

export const uomModels = {
  'uom.category': {
    label: 'UoM Categories',
    fields: { name: { type: 'char', label: 'Category', required: true } },
    list: ['name'],
    form: { title: 'name', groups: [['name']] },
    protectDelete: (db, r) => units(db).some((u) => u.category_id === r.id) ? 'Remove the category units first' : null,
  },
  'uom.uom': {
    label: 'Units of Measure',
    fields: {
      name: { type: 'char', label: 'Unit', required: true },
      category_id: { type: 'many2one', relation: 'uom.category', label: 'Category', required: true },
      uom_type: { type: 'selection', label: 'Type', required: true, options: [['reference', 'Reference'], ['bigger', 'Bigger'], ['smaller', 'Smaller']] },
      ratio: { type: 'float', label: 'Reference Units', required: true },
      rounding: { type: 'float', label: 'Rounding', required: true },
      active: { type: 'boolean', label: 'Active' },
      unece_code: { type: 'char', label: 'UN/ECE Code', help: 'UN/ECE Recommendation 20 unit code used on electronic invoices' },
    },
    defaults: () => ({ uom_type: 'reference', ratio: 1, rounding: 0.01, active: true }),
    guard: guardUom,
    protectDelete: (db, r) => r.uom_type === 'reference' ? 'A category must keep its reference unit' : null,
    groupBys: ['category_id'],
    list: ['name', 'category_id', 'uom_type', 'ratio', 'rounding', 'active'],
    form: { title: 'name', groups: [['category_id', 'uom_type'], ['ratio', 'rounding', 'active']] },
  },
  'product.packaging': {
    label: 'Packagings',
    fields: {
      name: { type: 'char', label: 'Packaging', required: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      qty: { type: 'float', label: 'Contained Quantity', required: true },
      barcode: { type: 'char', label: 'Barcode' },
      sales: { type: 'boolean', label: 'Sales' },
      purchase: { type: 'boolean', label: 'Purchase' },
    },
    defaults: () => ({ qty: 1, sales: true, purchase: true }),
    guard: (db, before, r) => !read(db, 'product', r.product_id) ? 'Select an existing product'
      : !positive(r.qty) ? 'Packaging quantity must be positive and finite' : null,
    list: ['name', 'product_id', 'qty', 'barcode', 'sales', 'purchase'],
    form: { title: 'name', groups: [['product_id', 'qty'], ['barcode', 'sales', 'purchase']] },
  },
};

/**
 * Fill what older records lack: a unit on purchase order lines and the done quantity on moves of done transfers.
 * A purchase line without a unit counted, priced and was received and billed in stock units, so it gets the stock
 * unit and keeps its quantities, prices and counters as they are.
 * Runs once on upgrade, and on the seed, whose units exist only after its orders are created.
 */
export function backfillLineUnitsAndDoneQuantities(db) {
  const products = new Map((db.records.product ?? []).map((p) => [p.id, p]));
  const orders = (db.records['purchase.order'] ?? []).map((po) => (po.order_line ?? []).some((l) => !l.uom_id)
    ? { ...po, order_line: po.order_line.map((l) => {
      if (l.uom_id || !products.has(l.product_id)) return l;
      return { ...l, ...implicitStockUnit(db, products.get(l.product_id)) };
    }) }
    : po);
  const pickings = (db.records['stock.picking'] ?? []).map((p) => p.state === 'done' && (p.move_ids ?? []).some((m) => m.quantity == null || m.quantity === '')
    ? { ...p, move_ids: p.move_ids.map((m) => (m.quantity == null || m.quantity === '' ? { ...m, quantity: Number(m.qty) || 0 } : m)) }
    : p);
  return { ...db, records: { ...db.records, 'purchase.order': orders, 'stock.picking': pickings } };
}
