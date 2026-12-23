// Product forecast quantities (incoming, outgoing, free, virtual_available) and Forecasted Report matching.
import { getActiveCompany, read } from '../orm.js';
import { dayOf, today } from './common.js';
import { forecastPool } from './forecast-pool.js';
import { pastRemoval } from './location-strategy.js';
import { lotExpiryModels } from './lot-expiry.js';
import { componentMoves } from './orderpoint-forecast.js';
import { heldQty, quantReservationMap } from './picking.js';
import { boundarySign, collectForecastFlows, forecastScope, OPEN_MO, OPEN_PICKING, RESERVING_TYPES } from './stock-forecast-flows.js';
import { defaultStockLocationId } from './stock-location.js';
import { uomForLegacy } from './uom.js';

const EPS = 1e-8;
const QTY_CACHE = new WeakMap();

const activeCompany = (db, companyId) => companyId ?? getActiveCompany() ?? db.settings?.current_company_id ?? 1;

function addEntry(map, id, field, qty) {
  let row = map.get(id);
  if (!row) {
    row = { onHand: 0, usableOnHand: 0, incoming: 0, outgoing: 0, draftIncoming: 0, draftOutgoing: 0 };
    map.set(id, row);
  }
  row[field] += qty;
}

/** What is reserved of a product without quants: it counts as stock of the main place, so only a scope that holds that has any. */
function unquantedReserved(db, productId, company, scope) {
  if (!scope.holdsMain) return 0;
  const location = defaultStockLocationId(db, company);
  let total = 0;
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company || !OPEN_PICKING.has(p.state) || !RESERVING_TYPES.has(p.picking_type)) continue;
    if ((p.location_id ?? location) !== location) continue;
    for (const m of p.move_ids ?? []) if (m.product_id === productId) total += heldQty(p, m);
  }
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company || !OPEN_MO.has(mo.state) || mo.components_availability !== 'available' || !scope.makesHere(mo)) continue;
    for (const m of mo.move_raw ?? []) if (m.product_id === productId) total += Number(m.to_consume) || 0;
  }
  return total;
}

function accumulatePickingQuantities(db, company, scope, products, stats, reservingProds) {
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company) continue;
    const isDraft = p.state === 'draft';
    if (!isDraft && !OPEN_PICKING.has(p.state)) continue;
    const isRes = !isDraft && RESERVING_TYPES.has(p.picking_type);
    for (const m of p.move_ids ?? []) {
      const prod = products.get(m.product_id);
      if (!prod || prod.type !== 'goods') continue;
      if (isRes && heldQty(p, m) > 0) reservingProds.add(prod.id);
      const sign = boundarySign(p, m, scope);
      if (!sign) continue;
      addEntry(stats, prod.id, sign > 0 ? (isDraft ? 'draftIncoming' : 'incoming') : (isDraft ? 'draftOutgoing' : 'outgoing'), Number(m.qty) || 0);
    }
  }
}

function accumulateMoQuantities(db, company, scope, products, stats, reservingProds) {
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company || !scope.makesHere(mo)) continue;
    const isDraft = mo.state === 'draft';
    if (!isDraft && !OPEN_MO.has(mo.state)) continue;
    const fin = products.get(mo.product_id);
    if (fin?.type === 'goods') addEntry(stats, fin.id, isDraft ? 'draftIncoming' : 'incoming', Number(mo.product_qty) || 0);
    const isAvail = !isDraft && mo.components_availability === 'available';
    for (const m of componentMoves(db, mo)) {
      const comp = products.get(m.product_id);
      if (!comp || comp.type !== 'goods') continue;
      if (isAvail) reservingProds.add(comp.id);
      addEntry(stats, comp.id, isDraft ? 'draftOutgoing' : 'outgoing', Number(m.to_consume) || 0);
    }
  }
}

function buildQuantities(db, company, refDate, warehouseId, locationIds) {
  const scope = forecastScope(db, company, warehouseId, locationIds);
  const products = new Map((db.records.product ?? []).map((p) => [p.id, p]));
  const lotById = new Map((db.records['stock.lot'] ?? []).map((l) => [l.id, l]));
  const hasAnyQuants = new Set();
  const usableQuantsByProd = new Map();
  const stats = new Map();
  const reservingProds = new Set();

  for (const q of db.records['stock.quant'] ?? []) {
    hasAnyQuants.add(q.product_id);
    // scope.places is internal-only unless a location was selected; then, as in Odoo 20's
    // `_get_domain_locations_new`, it is that location and all below it of any usage (see forecastScope).
    if ((q.company_id ?? 1) !== company || !scope.places.has(q.location_id)) continue;
    const p = products.get(q.product_id);
    if (!p || p.type !== 'goods') continue;
    const qty = Number(q.quantity) || 0;
    addEntry(stats, p.id, 'onHand', qty);
    if (!(q.lot_id && pastRemoval(db, lotById.get(q.lot_id) ?? q.lot_id, refDate))) {
      addEntry(stats, p.id, 'usableOnHand', qty);
      if (!usableQuantsByProd.has(p.id)) usableQuantsByProd.set(p.id, []);
      usableQuantsByProd.get(p.id).push(q);
    }
  }
  if (scope.holdsMain) for (const p of products.values()) {
    if (p.type !== 'goods' || hasAnyQuants.has(p.id) || (p.company_id && p.company_id !== company)) continue;
    const qty = Number(p.qty_available) || 0;
    addEntry(stats, p.id, 'onHand', qty);
    addEntry(stats, p.id, 'usableOnHand', qty);
  }
  accumulatePickingQuantities(db, company, scope, products, stats, reservingProds);
  accumulateMoQuantities(db, company, scope, products, stats, reservingProds);
  return { scope, stats, hasAnyQuants, usableQuantsByProd, reservingProds, products, results: new Map() };
}

const BUILDING = new WeakMap();

function isBuilding(records, key) {
  return Boolean(records && BUILDING.get(records)?.has(key));
}

function withBuilding(records, key, fn) {
  if (!records) return fn();
  let set = BUILDING.get(records);
  if (!set) { set = new Set(); BUILDING.set(records, set); }
  set.add(key);
  try { return fn(); } finally { set.delete(key); }
}

function getCache(db, company, refDate, warehouseId, locationIds, key) {
  if (!db?.records) return buildQuantities(db, company, refDate, warehouseId, locationIds);
  let byKey = QTY_CACHE.get(db.records);
  if (!byKey) { byKey = new Map(); QTY_CACHE.set(db.records, byKey); }
  if (!byKey.has(key)) byKey.set(key, withBuilding(db.records, key, () => buildQuantities(db, company, refDate, warehouseId, locationIds)));
  return byKey.get(key);
}

/**
 * Forecast quantities for a goods product in the active company, in one warehouse of it (`warehouseId`), or in some
 * locations and everything below them (`locationIds`, which wins over `warehouseId`); cached per db.records.
 */
export function productQuantities(db, productId, options = {}) {
  const zero = { onHand: 0, incoming: 0, outgoing: 0, forecasted: 0, free: 0, draftIncoming: 0, draftOutgoing: 0 };
  const company = activeCompany(db, options.companyId);
  const refDate = options.asOf || today();
  const locationIds = options.locationIds ? [...new Set(options.locationIds)].sort((a, b) => a - b) : null;
  const warehouseId = locationIds ? null : options.warehouseId ?? null;
  const key = `${company}:${refDate}:${warehouseId ?? ''}${locationIds ? `:L${locationIds.join(',')}` : ''}`;
  if (isBuilding(db?.records, key)) return zero;
  const cache = getCache(db, company, refDate, warehouseId, locationIds, key);
  if (cache.results.has(productId)) return cache.results.get(productId);
  const product = cache.products.get(productId);
  const entry = product?.type === 'goods' ? cache.stats.get(productId) : null;
  if (!entry) return zero;

  let reserved = 0;
  if (cache.reservingProds.has(productId)) {
    reserved = withBuilding(db?.records, key, () => {
      if (!cache.hasAnyQuants.has(productId)) return unquantedReserved(db, productId, company, cache.scope);
      const allocation = quantReservationMap(db, productId, company);
      return (cache.usableQuantsByProd.get(productId) ?? []).reduce((s, q) => s + (allocation.get(q.id) || 0), 0);
    });
  }

  const res = {
    onHand: entry.onHand,
    incoming: entry.incoming,
    outgoing: entry.outgoing,
    forecasted: entry.onHand + entry.incoming - entry.outgoing,
    free: entry.usableOnHand - reserved,
    draftIncoming: entry.draftIncoming,
    draftOutgoing: entry.draftOutgoing,
  };
  cache.results.set(productId, res);
  return res;
}

const isLinkedSupply = (d, s) => Boolean(d.sale_id && s.sale_id && d.sale_id === s.sale_id
  && (!Number.isInteger(d.so_line) || !Number.isInteger(s.so_line) || d.so_line === s.so_line));

const reportLine = (kind, replenishment, qty, rest = {}) => ({
  kind, replenishment, qty, receiptDate: '', usedBy: null, usedById: null, usedByHref: null, deliveryDate: '', late: false, ...rest,
});

/** What a line says about the document that needs the goods, and the transfers its Reserve and Unreserve act on. */
const usedBy = (d, refDate) => ({
  usedBy: d.docName, usedById: d.id, usedByHref: d.docHref, deliveryDate: d.date, deliveryLate: Boolean(d.date && dayOf(d.date) < refDate),
  // Which line of which document the goods are for (picking-availability.js reads a transfer line's forecast from them).
  usedByKind: d.kind, usedByLine: d.lineIndex,
  ...(d.kind === 'picking' ? { transferId: d.id, priority: d.priority, holderId: d.holderId, sourceId: d.sourceId } : {}),
});

function takeFromSupplies(supplies, filterFn, demand, left, lines, refDate) {
  let rem = left;
  for (const s of supplies) {
    if (rem <= EPS) break;
    if (s.remaining <= EPS || !filterFn(s)) continue;
    const take = Math.min(rem, s.remaining);
    s.remaining -= take;
    rem -= take;
    lines.push(reportLine('supply', s.docName, take, { replenishmentId: s.id, replenishmentHref: s.docHref, receiptDate: s.date,
      ...usedBy(demand, refDate), late: Boolean(s.date && demand.date && s.date > demand.date) }));
  }
  return rem;
}

/** Where the goods of one demand come from: reserved, free in its place, on the way, then coming in; the rest is missing. */
function demandLines(d, pool, supplies, refDate) {
  const lines = [];
  const transit = pool.take(d.takenFrom, d.qty - d.ownReserved - d.fromStock, 'transit');
  for (const [kind, label, qty] of [['reserved', 'Reserved from stock', d.ownReserved], ['stock', 'Stock To Reserve', d.fromStock], ['transit', 'Stock In Transit', transit]]) {
    if (qty > EPS) lines.push(reportLine(kind, label, qty, usedBy(d, refDate)));
  }
  let left = d.qty - d.ownReserved - d.fromStock - transit;
  if (left > EPS && d.sale_id) left = takeFromSupplies(supplies, (s) => isLinkedSupply(d, s), d, left, lines, refDate);
  if (left > EPS) left = takeFromSupplies(supplies, (s) => s.warehouse == null || d.takenFrom.warehouse == null || s.warehouse === d.takenFrom.warehouse, d, left, lines, refDate);
  if (left > EPS) lines.push(reportLine('not_available', 'Not Available', left, usedBy(d, refDate)));
  return lines;
}

/**
 * Build the Odoo-aligned Forecasted Report header and replenishment-to-demand lines for a product: of one warehouse with
 * `options.warehouseId`, else of the whole company.
 */
export function forecastReport(db, productId, options = {}) {
  const company = activeCompany(db, options.companyId);
  const refDate = options.asOf || today();
  const product = read(db, 'product', productId);
  const header = productQuantities(db, productId, { companyId: company, asOf: refDate, warehouseId: options.warehouseId });
  const uomName = product ? (product.uom_id ? read(db, 'uom.uom', product.uom_id)?.name : uomForLegacy(db, product.uom || 'unit')?.name) ?? product.uom ?? '' : '';
  if (!product || product.type !== 'goods') return { header: { ...header, uomName, product }, lines: [] };

  const scope = forecastScope(db, company, options.warehouseId);
  const pool = forecastPool(db, product, company, refDate, scope);
  const { demands, supplies } = collectForecastFlows(db, productId, company, scope);
  for (const d of demands) d.ownReserved = pool.take(d.heldAt, d.reserved);
  // What is free for a demand is settled for all of them first, so goods in transit to one are not promised to another.
  for (const d of demands) d.fromStock = pool.take(d.takenFrom, d.qty - d.ownReserved);

  const lines = demands.flatMap((d) => demandLines(d, pool, supplies, refDate));
  const free = pool.left();
  if (free.stock > EPS) lines.push(reportLine('free_stock', 'Free Stock', free.stock));
  if (free.transit > EPS) lines.push(reportLine('free_transit', 'Free Stock in Transit', free.transit));
  for (const s of supplies) {
    if (s.remaining > EPS) lines.push(reportLine('unused_supply', s.docName, s.remaining, { replenishmentId: s.id, replenishmentHref: s.docHref, receiptDate: s.date }));
  }
  return { header: { ...header, uomName, product }, lines };
}

export const productQuantityModels = {
  get product() {
    const base = lotExpiryModels.product;
    return {
      ...base,
      fields: {
        ...base.fields,
        incoming_qty: { type: 'float', label: 'Incoming', readonly: true, optional: 'hide', lazy: true, compute: (r, db) => productQuantities(db, r.id).incoming },
        outgoing_qty: { type: 'float', label: 'Outgoing', readonly: true, optional: 'hide', lazy: true, compute: (r, db) => productQuantities(db, r.id).outgoing },
        free_qty: { type: 'float', label: 'Free to Use', readonly: true, optional: 'hide', lazy: true, compute: (r, db) => productQuantities(db, r.id).free },
        virtual_available: { type: 'float', label: 'Forecasted', readonly: true, optional: 'hide', lazy: true, compute: (r, db) => productQuantities(db, r.id).forecasted },
      },
      form: {
        ...base.form,
        smart: [
          ...base.form.smart,
          { label: 'Forecasted', valueField: 'virtual_available', format: 'number', target: (r) => `inventory/forecast?product_id=${r.id}`, when: (r) => Boolean(r?.id) && r.type === 'goods' },
        ],
      },
    };
  },
};
