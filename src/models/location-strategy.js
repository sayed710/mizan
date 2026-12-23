// Removal strategies (Odoo product.removal): the order in which quants are taken when stock is reserved.
// Leaf module (imports only the ORM) so picking.js can call it without joining the model import cycles.
import { getActiveCompany, read } from '../orm.js';
import { dayOf, today } from './common.js';

const HELP = 'FIFO: products/lots that were stocked first will be moved out first.\n'
  + 'LIFO: products/lots that were stocked last will be moved out first.\n'
  + 'Closest Location: products/lots closest to the target location will be moved out first.\n'
  + 'Least Packages: products/lots that were stocked in package with least amount of qty will be moved out first.\n'
  + 'FEFO: products/lots with the closest removal date will be moved out first.';

/** Odoo's data records (stock_data.xml, product_expiry_data.xml), with fixed ids so stored references stay valid. */
export const REMOVAL_STRATEGIES = [
  { id: 1, name: 'First In First Out (FIFO)', method: 'fifo' },
  { id: 2, name: 'Last In First Out (LIFO)', method: 'lifo' },
  { id: 3, name: 'Closest Location', method: 'closest' },
  { id: 4, name: 'Least Packages', method: 'least_packages' },
  { id: 5, name: 'First Expiry First Out (FEFO)', method: 'fefo' },
];

/**
 * Whether the Expiration Dates setting is on (Odoo module_product_expiry). Read here, from the leaf module, so stock code
 * can ask without importing the settings module; it matches inventoryFeature(db, 'module_product_expiry'), on by default
 * so databases saved before the setting keep their expiry dates.
 */
export const productExpiryOn = (db) => db?.settings?.module_product_expiry !== false;

/** `removal_strategy_id` as Odoo declares it on locations and (as "Force Removal Strategy") on product categories. */
export const removalStrategyField = (label = 'Removal Strategy') => ({
  type: 'many2one', relation: 'product.removal', label, help: HELP,
  // FEFO comes with Expiration Dates (product_expiry_data.xml).
  domain: (r, _rec, db) => ['fifo', 'lifo'].includes(r.method) || (r.method === 'fefo' && productExpiryOn(db)),
});

export const removalStrategyModels = {
  // Master data, not editable: each method needs code. Records carry the active company so every company sees them.
  'product.removal': {
    label: 'Removal Strategy',
    readonly: true,
    records: (db) => REMOVAL_STRATEGIES.filter((r) => r.method !== 'fefo' || productExpiryOn(db)).map((r) => ({ ...r, company_id: getActiveCompany() ?? 1 })),
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      method: { type: 'char', label: 'Method', required: true, help: 'FIFO, LIFO...' },
    },
    views: ['list'],
    list: ['name', 'method'],
    form: { title: 'name', groups: [['method']] },
  },
};

/** A location and every location below it: stock on the shelves of a location counts as its stock (Odoo child_of). */
export function childLocationIds(db, rootLocationId) {
  const ids = new Set([rootLocationId]);
  const all = db.records['stock.location'] ?? [];
  let size;
  do {
    size = ids.size;
    for (const l of all) {
      if (ids.has(l.parent_id)) ids.add(l.id);
    }
  } while (size !== ids.size);
  return ids;
}

const methodOf = (id) => REMOVAL_STRATEGIES.find((r) => r.id === Number(id))?.method ?? null;
const SUPPORTED_METHODS = new Set(['fifo', 'lifo', 'fefo']);
const normalizeMethod = (method, db) => (SUPPORTED_METHODS.has(method) && (method !== 'fefo' || productExpiryOn(db)) ? method : 'fifo');

/**
 * The removal method for a product taken from a location (Odoo stock.quant._get_removal_strategy): the category's
 * forced strategy, else the nearest strategy up the location's parents, else FIFO. Unsupported strategies
 * (closest, least_packages) on legacy records fall back to FIFO, and so does FEFO while Expiration Dates is off.
 */
export function removalStrategy(db, productId, locationId) {
  const category = read(db, 'product.category', read(db, 'product', productId)?.categ_id);
  const forced = methodOf(category?.removal_strategy_id);
  if (forced) return normalizeMethod(forced, db);
  const seen = new Set();
  for (let loc = read(db, 'stock.location', locationId); loc && !seen.has(loc.id); loc = read(db, 'stock.location', loc.parent_id)) {
    seen.add(loc.id);
    const method = methodOf(loc.removal_strategy_id);
    if (method) return normalizeMethod(method, db);
  }
  return 'fifo';
}

/**
 * Removal date used by FEFO (Odoo stock.quant.removal_date, related to the lot). Hook for the expiry package:
 * a lot's own `removal_date` wins; until lots carry one, the expiration date stands in (Odoo's removal date when the
 * product's removal time is 0). Quants without either sort after dated ones, so FEFO without dates is FIFO.
 */
export function quantRemovalDate(db, quant) {
  const lot = quant.lot_id ? read(db, 'stock.lot', quant.lot_id) : null;
  return lot?.removal_date || lot?.expiration_date || null;
}

/**
 * Whether `lot` belongs to an expiry-tracked product and its removal date is strictly before `date` (today when omitted).
 * Lots saved before removal dates existed are judged by their expiration date; a removal date the user cleared is none.
 * With Expiration Dates off no lot is past its removal date (Odoo has no removal dates without product_expiry).
 */
export function pastRemoval(db, lot, date) {
  const rec = typeof lot === 'number' ? read(db, 'stock.lot', lot) : lot;
  const removal = rec?.removal_date === undefined ? rec?.expiration_date : rec.removal_date;
  if (!rec?.product_id || !removal || !productExpiryOn(db)) return false;
  const product = read(db, 'product', rec.product_id);
  if (!product?.use_expiration_date) return false;
  return dayOf(removal) < dayOf(date || today());
}

/** When a quant's goods came in (Odoo in_date), as an order number so that every replay gives the same one; the id of a quant saved before it. */
export const arrivalOrder = (q) => q.arrival_order ?? q.id;
const byIn = (a, b) => arrivalOrder(a) - arrivalOrder(b) || a.id - b.id;

/**
 * Quants in the order the strategy takes them (Odoo _get_removal_strategy_order and _gather): FIFO by incoming date,
 * LIFO the reverse, FEFO by removal date then incoming date. Quants with a lot come first, as in Odoo.
 */
export function removalOrder(db, productId, locationId, quants) {
  const method = removalStrategy(db, productId, locationId);
  let sorted;
  if (method === 'lifo') sorted = [...quants].sort((a, b) => byIn(b, a));
  else if (method === 'fefo') {
    const date = new Map(quants.map((q) => [q.id, quantRemovalDate(db, q)]));
    sorted = [...quants].sort((a, b) => {
      const x = date.get(a.id), y = date.get(b.id);
      if (x && y && x !== y) return x < y ? -1 : 1;
      if (!x !== !y) return x ? -1 : 1;
      return byIn(a, b);
    });
  } else sorted = [...quants].sort(byIn);
  return sorted.sort((a, b) => Number(!a.lot_id) - Number(!b.lot_id));
}
