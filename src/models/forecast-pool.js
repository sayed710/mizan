// Stock the Forecasted Report hands out to demands: each takes only what a transfer could take for it.
import { read } from '../orm.js';
import { childLocationIds, pastRemoval } from './location-strategy.js';
import { locationWarehouseId } from './stock-location.js';

const sameOrUnknown = (a, b) => a == null || b == null || a === b;
export const warehouseOfLocation = (db, locationId) => (locationId ? locationWarehouseId(db, read(db, 'stock.location', locationId)) : null);

/** The address of a product's Forecasted page; without a warehouse it opens on the first one. */
export const forecastHref = (productId, warehouseId = null) => `#/inventory/forecast?product_id=${productId}${warehouseId ? `&warehouse_id=${warehouseId}` : ''}`;

/** The product's quants in the company's internal locations, or its loose quantity when it has none. */
function pieces(db, product, company, refDate) {
  const quants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === product.id);
  if (!quants.length) {
    const free = !product.company_id || product.company_id === company ? Number(product.qty_available) || 0 : 0;
    return [{ free, loose: true, warehouse: null }];
  }
  const warehouses = new Map();
  const warehouseOf = (id) => {
    if (!warehouses.has(id)) warehouses.set(id, warehouseOfLocation(db, id));
    return warehouses.get(id);
  };
  return quants
    .filter((q) => (q.company_id ?? 1) === company && read(db, 'stock.location', q.location_id)?.usage === 'internal')
    .map((q) => ({ free: Number(q.quantity) || 0, location: q.location_id, warehouse: warehouseOf(q.location_id), packageId: q.package_id || null,
      lot: q.lot_id ? read(db, 'stock.lot', q.lot_id)?.name ?? null : null, expired: Boolean(q.lot_id && pastRemoval(db, q.lot_id, refDate)) }));
}

/**
 * A pool with `take(demand, want, how)` and `left()`. A demand names its place, lot and package; `how` is 'place' for
 * goods it can be reserved from and 'transit' for goods of its warehouse waiting outside the main stock. A negative
 * quantity lowers what its warehouse can give, and a lot past its removal date goes only to a demand that names it.
 * `scope` (forecastScope) keeps the pool to one warehouse. `left()` tells the goods outside the main stock apart.
 */
export function forecastPool(db, product, company, refDate, scope = null) {
  const list = pieces(db, product, company, refDate).filter((p) => !scope?.warehouseId || (p.loose ? scope.holdsMain : scope.places.has(p.location)));
  const tracked = ['lot', 'serial'].includes(product.tracking);
  const totals = new Map();
  for (const p of list) if (!p.expired) totals.set(p.warehouse, (totals.get(p.warehouse) ?? 0) + p.free);
  const places = new Map();
  const placesOf = (id) => {
    if (!places.has(id)) places.set(id, childLocationIds(db, id));
    return places.get(id);
  };
  const inMainStock = (p) => {
    const main = p.warehouse ? read(db, 'stock.warehouse', p.warehouse)?.lot_stock_id : null;
    return !main || placesOf(main).has(p.location);
  };
  const fits = (p, want, how) => {
    if (p.loose) return how === 'place';
    if (tracked && want.lot ? p.lot !== want.lot : p.expired) return false;
    if (want.packageId && p.packageId !== want.packageId) return false;
    if (how === 'transit') return sameOrUnknown(p.warehouse, want.warehouse) && !inMainStock(p);
    return want.location ? placesOf(want.location).has(p.location) : sameOrUnknown(p.warehouse, want.warehouse);
  };
  const take = (want, qty, how = 'place') => {
    let rest = qty;
    // The place itself before the shelves below it, which another demand may name.
    for (const p of list.filter((x) => x.free > 0 && fits(x, want, how)).sort((a, b) => Number(a.location !== want.location) - Number(b.location !== want.location))) {
      const part = Math.min(rest, p.free, p.expired ? Infinity : Math.max(0, totals.get(p.warehouse)));
      p.free -= part;
      rest -= part;
      if (!p.expired) totals.set(p.warehouse, totals.get(p.warehouse) - part);
      if (rest <= 0) break;
    }
    return qty - rest;
  };
  const left = () => {
    const free = { stock: 0, transit: 0 };
    for (const [warehouse, total] of totals) {
      const outside = list.reduce((sum, p) => sum + (p.warehouse === warehouse && !p.expired && !p.loose && !inMainStock(p) ? Math.max(0, p.free) : 0), 0);
      const transit = Math.min(Math.max(0, total), outside);
      free.transit += transit;
      free.stock += Math.max(0, total) - transit;
    }
    return free;
  };
  return { take, left };
}
