// Product forecast quantities (incoming, outgoing, free, virtual_available) and Forecasted Report matching.
import { getActiveCompany, read } from '../orm.js';
import { today } from './common.js';
import { forecastPool, warehouseOfLocation } from './forecast-pool.js';
import { pastRemoval } from './location-strategy.js';
import { lotExpiryModels } from './lot-expiry.js';
import { componentMoves } from './orderpoint-forecast.js';
import { heldQty, quantReservationMap } from './picking.js';
import { lineDestination } from './putaway.js';
import { defaultStockLocationId } from './stock-location.js';
import { uomForLegacy } from './uom.js';

const EPS = 1e-8;
const OPEN_PICKING = new Set(['waiting', 'ready']);
const RESERVING_TYPES = new Set(['outgoing', 'internal']);
const OPEN_MO = new Set(['confirmed', 'progress']);
const QTY_CACHE = new WeakMap();

const activeCompany = (db, companyId) => companyId ?? getActiveCompany() ?? db.settings?.current_company_id ?? 1;
const compareDate = (a, b) => (a || '9999-12-31').localeCompare(b || '9999-12-31');

function boundarySign(picking, line, internalLocIds) {
  const fromId = line.location_id ?? picking.location_id ?? null;
  const toId = lineDestination(picking, line);
  const fromIn = fromId ? internalLocIds.has(fromId) : ['outgoing', 'internal'].includes(picking.picking_type);
  const toIn = toId ? internalLocIds.has(toId) : ['incoming', 'internal'].includes(picking.picking_type);
  return Number(toIn) - Number(fromIn);
}

function addEntry(map, id, field, qty) {
  let row = map.get(id);
  if (!row) {
    row = { onHand: 0, usableOnHand: 0, incoming: 0, outgoing: 0, draftIncoming: 0, draftOutgoing: 0 };
    map.set(id, row);
  }
  row[field] += qty;
}

function unquantedReserved(db, productId, company) {
  const location = defaultStockLocationId(db, company);
  let total = 0;
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company || !OPEN_PICKING.has(p.state) || !RESERVING_TYPES.has(p.picking_type)) continue;
    if ((p.location_id ?? location) !== location) continue;
    for (const m of p.move_ids ?? []) if (m.product_id === productId) total += heldQty(p, m);
  }
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company || !OPEN_MO.has(mo.state) || mo.components_availability !== 'available') continue;
    for (const m of mo.move_raw ?? []) if (m.product_id === productId) total += Number(m.to_consume) || 0;
  }
  return total;
}

function accumulatePickingQuantities(db, company, internalLocIds, products, stats, reservingProds) {
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company) continue;
    const isDraft = p.state === 'draft';
    if (!isDraft && !OPEN_PICKING.has(p.state)) continue;
    const isRes = !isDraft && RESERVING_TYPES.has(p.picking_type);
    for (const m of p.move_ids ?? []) {
      const prod = products.get(m.product_id);
      if (!prod || prod.type !== 'goods') continue;
      if (isRes && heldQty(p, m) > 0) reservingProds.add(prod.id);
      const sign = boundarySign(p, m, internalLocIds);
      if (!sign) continue;
      addEntry(stats, prod.id, sign > 0 ? (isDraft ? 'draftIncoming' : 'incoming') : (isDraft ? 'draftOutgoing' : 'outgoing'), Number(m.qty) || 0);
    }
  }
}

function accumulateMoQuantities(db, company, products, stats, reservingProds) {
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company) continue;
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

function buildCompanyQuantities(db, company, refDate) {
  const internalLocIds = new Set((db.records['stock.location'] ?? []).filter((l) => l.usage === 'internal').map((l) => l.id));
  const products = new Map((db.records.product ?? []).map((p) => [p.id, p]));
  const lotById = new Map((db.records['stock.lot'] ?? []).map((l) => [l.id, l]));
  const hasAnyQuants = new Set();
  const usableQuantsByProd = new Map();
  const stats = new Map();
  const reservingProds = new Set();

  for (const q of db.records['stock.quant'] ?? []) {
    hasAnyQuants.add(q.product_id);
    if ((q.company_id ?? 1) !== company || !internalLocIds.has(q.location_id)) continue;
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
  for (const p of products.values()) {
    if (p.type !== 'goods' || hasAnyQuants.has(p.id) || (p.company_id && p.company_id !== company)) continue;
    const qty = Number(p.qty_available) || 0;
    addEntry(stats, p.id, 'onHand', qty);
    addEntry(stats, p.id, 'usableOnHand', qty);
  }
  accumulatePickingQuantities(db, company, internalLocIds, products, stats, reservingProds);
  accumulateMoQuantities(db, company, products, stats, reservingProds);
  return { stats, hasAnyQuants, usableQuantsByProd, reservingProds, products, results: new Map() };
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

function getCache(db, company, refDate) {
  if (!db?.records) return buildCompanyQuantities(db, company, refDate);
  let byKey = QTY_CACHE.get(db.records);
  if (!byKey) { byKey = new Map(); QTY_CACHE.set(db.records, byKey); }
  const key = `${company}:${refDate}`;
  if (!byKey.has(key)) byKey.set(key, withBuilding(db.records, key, () => buildCompanyQuantities(db, company, refDate)));
  return byKey.get(key);
}

/** Forecast quantities for a goods product in the active company (cached per db.records). */
export function productQuantities(db, productId, options = {}) {
  const zero = { onHand: 0, incoming: 0, outgoing: 0, forecasted: 0, free: 0, draftIncoming: 0, draftOutgoing: 0 };
  const company = activeCompany(db, options.companyId);
  const refDate = options.asOf || today();
  const key = `${company}:${refDate}`;
  if (isBuilding(db?.records, key)) return zero;
  const cache = getCache(db, company, refDate);
  if (cache.results.has(productId)) return cache.results.get(productId);
  const product = cache.products.get(productId);
  const entry = product?.type === 'goods' ? cache.stats.get(productId) : null;
  if (!entry) return zero;

  let reserved = 0;
  if (cache.reservingProds.has(productId)) {
    reserved = withBuilding(db?.records, key, () => {
      if (!cache.hasAnyQuants.has(productId)) return unquantedReserved(db, productId, company);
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

/** The earlier open step that holds the goods of a later one, if any. */
function holdingStep(picking, pickingById, productId) {
  const seen = new Set([picking.id]);
  for (let id = picking.move_orig_picking_id; id && !seen.has(id);) {
    seen.add(id);
    const step = pickingById.get(id);
    if (!step || !OPEN_PICKING.has(step.state)) return null;
    if ((step.move_ids ?? []).some((m) => m.product_id === productId && heldQty(step, m) > EPS)) return step;
    id = step.move_orig_picking_id;
  }
  return null;
}

/** The first step still open on the way to a transfer: the goods it needs are taken from where that step starts. */
function firstOpenStep(picking, pickingById) {
  let first = picking;
  for (const seen = new Set([picking.id]); ;) {
    const step = pickingById.get(first.move_orig_picking_id);
    if (!step || seen.has(step.id) || !OPEN_PICKING.has(step.state)) return first;
    seen.add(step.id);
    first = step;
  }
}

/** What each demand line of a transfer has reserved: its own, or its share of what an earlier step holds for it. */
function reservedPerLine(picking, step, productId) {
  let held = step ? step.move_ids.filter((m) => m.product_id === productId).reduce((sum, m) => sum + heldQty(step, m), 0) : 0;
  return (line) => {
    if (!step) return RESERVING_TYPES.has(picking.picking_type) ? heldQty(picking, line) : 0;
    const take = Math.min(held, Number(line.qty) || 0);
    held -= take;
    return take;
  };
}

function collectPickingFlows(db, productId, company, internalLocIds, demands, supplies) {
  const companyPickings = (db.records['stock.picking'] ?? []).filter((p) => (p.company_id ?? 1) === company);
  const pickingById = new Map(companyPickings.map((p) => [p.id, p]));
  const mainStock = defaultStockLocationId(db, company);
  const poSaleById = new Map((db.records['purchase.order'] ?? []).map((po) => [po.id, po.sale_id ?? null]));
  for (const p of companyPickings) {
    if (!OPEN_PICKING.has(p.state)) continue;
    const step = RESERVING_TYPES.has(p.picking_type) ? holdingStep(p, pickingById, productId) : null;
    const reservedOf = reservedPerLine(p, step, productId);
    const first = firstOpenStep(p, pickingById);
    const docName = p.name || p.origin || `#${p.id}`;
    (p.move_ids ?? []).forEach((m, lineIndex) => {
      const qty = Number(m.qty) || 0;
      if (m.product_id !== productId || qty <= EPS) return;
      const sign = boundarySign(p, m, internalLocIds);
      const from = m.location_id ?? p.location_id ?? mainStock;
      const fromWarehouse = warehouseOfLocation(db, from);
      const toWarehouse = warehouseOfLocation(db, lineDestination(p, m));
      // Goods on their way between two warehouses leave one and arrive in the other.
      const between = !sign && fromWarehouse && toWarehouse && fromWarehouse !== toWarehouse;
      if (!sign && !between) return;
      const base = { kind: 'picking', id: p.id, lineIndex, docName, docHref: `#/inventory/transfers/${p.id}`, qty, so_line: Number.isInteger(m.so_line) ? m.so_line : null };
      const at = (of) => ({ location: of === p ? from : of.location_id ?? mainStock, lot: m.lot_name || null, packageId: of === p ? m.package_id || null : null, warehouse: fromWarehouse });
      if (sign < 0 || between) demands.push({ ...base, priority: Number(p.priority) || 0, date: p.scheduled_date || m.date || '', reserved: reservedOf(m), heldAt: at(step ?? p), takenFrom: at(first), sale_id: p.sale_id ?? null });
      if (sign > 0 || between) supplies.push({ ...base, warehouse: toWarehouse, date: m.date || p.scheduled_date || '', remaining: qty, sale_id: p.sale_id ?? (p.purchase_id ? poSaleById.get(p.purchase_id) ?? null : null) });
    });
  }
}

function collectMoFlows(db, productId, company, demands, supplies) {
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company || !OPEN_MO.has(mo.state)) continue;
    const docName = mo.name || `#${mo.id}`;
    const docHref = `#/manufacturing/orders/${mo.id}`;
    const at = { warehouse: mo.warehouse_id ?? null };
    if (mo.product_id === productId && (Number(mo.product_qty) || 0) > EPS) {
      const qty = Number(mo.product_qty) || 0;
      supplies.push({ kind: 'mo', warehouse: mo.warehouse_id ?? null, id: mo.id, lineIndex: 0, docName, docHref, date: mo.date_finished || mo.date_deadline || mo.date_start || '', qty, remaining: qty, sale_id: mo.sale_id ?? null, so_line: Number.isInteger(mo.so_line) ? mo.so_line : null });
    }
    componentMoves(db, mo).forEach((m, lineIndex) => {
      const qty = Number(m.to_consume) || 0;
      if (m.product_id === productId && qty > EPS) demands.push({ kind: 'mo', id: mo.id, lineIndex, docName, docHref, priority: Number(mo.priority) || 0, date: mo.date_start || mo.date_deadline || '', qty, reserved: mo.components_availability === 'available' ? qty : 0, heldAt: at, takenFrom: at, sale_id: null, so_line: null });
    });
  }
}

function collectForecastFlows(db, productId, company) {
  const internalLocIds = new Set((db.records['stock.location'] ?? []).filter((l) => l.usage === 'internal').map((l) => l.id));
  const demands = [];
  const supplies = [];
  collectPickingFlows(db, productId, company, internalLocIds, demands, supplies);
  collectMoFlows(db, productId, company, demands, supplies);
  demands.sort((a, b) => (b.priority - a.priority) || compareDate(a.date, b.date) || (a.id - b.id) || (a.lineIndex - b.lineIndex));
  supplies.sort((a, b) => compareDate(a.date, b.date) || (a.id - b.id) || (a.lineIndex - b.lineIndex));
  return { demands, supplies };
}

const isLinkedSupply = (d, s) => Boolean(d.sale_id && s.sale_id && d.sale_id === s.sale_id
  && (!Number.isInteger(d.so_line) || !Number.isInteger(s.so_line) || d.so_line === s.so_line));

function takeFromSupplies(supplies, filterFn, demand, left, lines) {
  let rem = left;
  for (const s of supplies) {
    if (rem <= EPS) break;
    if (s.remaining <= EPS || !filterFn(s)) continue;
    const take = Math.min(rem, s.remaining);
    s.remaining -= take;
    rem -= take;
    lines.push({
      kind: 'supply', replenishment: s.docName, replenishmentId: s.id, replenishmentHref: s.docHref,
      receiptDate: s.date, qty: take, usedBy: demand.docName, usedById: demand.id, usedByHref: demand.docHref,
      deliveryDate: demand.date, late: Boolean(s.date && demand.date && s.date > demand.date),
    });
  }
  return rem;
}

/** Build the Odoo-aligned Forecasted Report header and replenishment-to-demand lines for a product. */
export function forecastReport(db, productId, options = {}) {
  const company = activeCompany(db, options.companyId);
  const refDate = options.asOf || today();
  const product = read(db, 'product', productId);
  const header = productQuantities(db, productId, { companyId: company, asOf: refDate });
  const uomName = product ? (product.uom_id ? read(db, 'uom.uom', product.uom_id)?.name : uomForLegacy(db, product.uom || 'unit')?.name) ?? product.uom ?? '' : '';
  if (!product || product.type !== 'goods') return { header: { ...header, uomName, product }, lines: [] };

  const pool = forecastPool(db, product, company, refDate);
  const { demands, supplies } = collectForecastFlows(db, productId, company);
  for (const d of demands) d.ownReserved = pool.take(d.heldAt, d.reserved);
  // What is free for a demand is settled for all of them first, so goods in transit to one are not promised to another.
  for (const d of demands) d.fromStock = pool.take(d.takenFrom, d.qty - d.ownReserved);

  const lines = [];
  for (const d of demands) {
    let left = d.qty;
    if (d.ownReserved > EPS) {
      lines.push({ kind: 'reserved', replenishment: 'Reserved from stock', receiptDate: '', qty: d.ownReserved, usedBy: d.docName, usedById: d.id, usedByHref: d.docHref, deliveryDate: d.date, late: false });
      left -= d.ownReserved;
    }
    for (const [kind, replenishment, take] of [['stock', 'Inventory On Hand', d.fromStock], ['transit', 'Stock In Transit', pool.take(d.takenFrom, left - d.fromStock, 'transit')]]) {
      if (take <= EPS) continue;
      left -= take;
      lines.push({ kind, replenishment, receiptDate: '', qty: take, usedBy: d.docName, usedById: d.id, usedByHref: d.docHref, deliveryDate: d.date, late: false });
    }
    if (left > EPS && d.sale_id) left = takeFromSupplies(supplies, (s) => isLinkedSupply(d, s), d, left, lines);
    if (left > EPS) left = takeFromSupplies(supplies, (s) => s.warehouse == null || d.takenFrom.warehouse == null || s.warehouse === d.takenFrom.warehouse, d, left, lines);
    if (left > EPS) {
      lines.push({ kind: 'not_available', replenishment: 'Not Available', receiptDate: '', qty: left, usedBy: d.docName, usedById: d.id, usedByHref: d.docHref, deliveryDate: d.date, late: false });
    }
  }
  const freeStock = pool.left();
  if (freeStock > EPS) {
    lines.push({ kind: 'free_stock', replenishment: 'Free Stock', receiptDate: '', qty: freeStock, usedBy: null, usedById: null, usedByHref: null, deliveryDate: '', late: false });
  }
  for (const s of supplies) {
    if (s.remaining > EPS) {
      lines.push({ kind: 'unused_supply', replenishment: s.docName, replenishmentId: s.id, replenishmentHref: s.docHref, receiptDate: s.date, qty: s.remaining, usedBy: null, usedById: null, usedByHref: null, deliveryDate: '', late: false });
    }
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
