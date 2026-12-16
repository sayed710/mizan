// Valuation by lot/serial number (Odoo 20 product.lot_valuated): per-lot cost, value, switching, and lot cost edits.
import { create, read, write } from '../orm.js';
import { allocateCents, findCompanyCurrencyRecord, round, roundCurrency } from '../money.js';
import { today } from './common.js';
import { productProperty } from './productconfig-helpers.js';

// Cost writes made by valuation itself (receipts, deliveries, counts, switching, product cost edits) follow the
// stock value already; only an edit of stock.lot.cost from outside revalues that lot.
let systemLotCostWrites = 0;
export function withSystemLotCostWrite(fn) {
  systemLotCostWrites += 1;
  try {
    return fn();
  } finally {
    systemLotCostWrites -= 1;
  }
}

export function setLotCost(db, lotId, cost) {
  return withSystemLotCostWrite(() => write(db, 'stock.lot', lotId, { cost }));
}

export const notLotValuated = (r, db) => !(db && r?.product_id && read(db, 'product', r.product_id)?.lot_valuated);

export function lotOpenLayers(db, lot) {
  if (!lot?.id || !lot.product_id) return [];
  const product = read(db, 'product', lot.product_id);
  if (!product?.lot_valuated) return [];
  const company = lot.company_id ?? 1;
  return (db.records['stock.valuation.layer'] ?? []).filter(
    (l) => l.product_id === lot.product_id && (l.company_id ?? 1) === company && l.lot_id === lot.id && (Number(l.remaining_qty) || 0) > 1e-8,
  );
}

export function lotTotalValue(db, lot) {
  const open = lotOpenLayers(db, lot);
  if (!open.length) return 0;
  const currency = findCompanyCurrencyRecord(db, lot.company_id ?? 1);
  return roundCurrency(open.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0), currency);
}

export function lotAvgCost(db, lot) {
  const open = lotOpenLayers(db, lot);
  const qty = open.reduce((s, l) => s + (Number(l.remaining_qty) || 0), 0);
  if (qty <= 1e-8) return 0;
  const currency = findCompanyCurrencyRecord(db, lot.company_id ?? 1);
  const total = open.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0);
  return roundCurrency(total / qty, currency);
}

export function findLotByName(db, productId, name, company = 1) {
  if (!productId || !name) return null;
  return (db.records['stock.lot'] ?? []).find(
    (l) => l.product_id === productId && l.name === name && (l.company_id ?? 1) === company,
  ) ?? null;
}

/** Resolve the lot ID for a valuation movement; refuses when a lot-valued product moves without a lot. */
export function resolveLotId(db, p, options = {}, company = 1) {
  if (!p?.lot_valuated) return null;
  const lotIdOpt = options.lot_id ?? options.stockLine?.lot_id ?? null;
  const lotNameOpt = options.lot_name ?? options.stockLine?.lot_name ?? '';
  let lot = lotIdOpt ? read(db, 'stock.lot', lotIdOpt) : null;
  if (!lot && lotNameOpt) lot = findLotByName(db, p.id, lotNameOpt, company);
  if (!lot) throw new Error(`${p.name} is valued by lot/serial number: select a lot/serial number`);
  if (lot.product_id !== p.id || (lot.company_id ?? 1) !== company || (lotNameOpt && lot.name !== lotNameOpt)) {
    throw new Error('Select a lot for this product and company');
  }
  return lot.id;
}

/** Lot on-hand quantity in `company` from quants (falling back to legacy `stock.lot.qty` when no quants exist). */
export function lotStockQuantity(db, p, company, lotId) {
  const qs = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === p.id);
  if (qs.length) {
    return qs.filter((q) => (q.company_id ?? 1) === company && (q.lot_id ?? null) === lotId)
      .reduce((s, q) => s + (Number(q.quantity) || 0), 0);
  }
  const lot = lotId ? read(db, 'stock.lot', lotId) : null;
  return lot && lot.product_id === p.id && (lot.company_id ?? 1) === company ? (Number(lot.qty) || 0) : 0;
}

/** Quant quantities per lot in `company`, refusing when unlotted stock exists. */
export function openingLotPlans(db, p, company) {
  const qs = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === p.id);
  const byLot = new Map();
  if (qs.length) {
    const compQs = qs.filter((q) => (q.company_id ?? 1) === company);
    if (compQs.some((q) => !q.lot_id && Math.abs(Number(q.quantity) || 0) > 1e-8)) {
      throw new Error('Opening stock of a lot-valued product requires a lot on every unit');
    }
    for (const q of compQs) {
      if (!q.lot_id) continue;
      byLot.set(q.lot_id, (byLot.get(q.lot_id) ?? 0) + (Number(q.quantity) || 0));
    }
  } else {
    const lots = (db.records['stock.lot'] ?? []).filter((l) => l.product_id === p.id && (l.company_id ?? 1) === company && (Number(l.qty) || 0) > 1e-8);
    for (const lot of lots) byLot.set(lot.id, Number(lot.qty) || 0);
    const totalLotQty = [...byLot.values()].reduce((s, q) => s + q, 0);
    const owned = (p.company_id || 1) === company ? (Number(p.qty_available) || 0) : 0;
    if (Math.abs(owned - totalLotQty) > 1e-8) {
      throw new Error('Opening stock of a lot-valued product requires a lot on every unit');
    }
  }
  return [...byLot.entries()].filter(([, qty]) => qty > 1e-8).map(([lot_id, qty]) => ({ lot_id, qty }));
}

/** Keep lot cost (= lot value / lot qty) and product cost (= total value / total qty) in sync after a movement. */
export function syncLotAndProductCosts(db, productId, lotId, company, method, ops) {
  const p = read(db, 'product', productId);
  if (!p?.lot_valuated || method === 'standard') return db;
  let next = db;
  if (lotId != null) {
    const lotLs = ops.layers(next, productId, company, lotId);
    const lotQty = lotLs.reduce((s, l) => s + (Number(l.remaining_qty) || 0), 0);
    const lotVal = round(lotLs.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
    if (lotQty > 1e-8) next = setLotCost(next, lotId, lotVal / lotQty);
  }
  const allLs = ops.layers(next, productId, company);
  const totalQty = allLs.reduce((s, l) => s + (Number(l.remaining_qty) || 0), 0);
  const totalVal = round(allLs.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
  if (totalQty > 1e-8) next = ops.writeCost(next, productId, totalVal / totalQty);
  return next;
}

/**
 * Landed costs booked via `applyLandedCost` create one unlotted landed layer per receipt product; for lot-valued
 * products, split that landed layer per lot matching the receipt's active layers and refresh lot/product costs.
 */
export function splitLandedLayerOnCreate(db, rec, ops) {
  if (!rec || rec.kind !== 'landed' || rec.lot_id != null || !rec.picking_id) return db;
  const p = read(db, 'product', rec.product_id);
  if (!p?.lot_valuated) return db;
  const compId = rec.company_id ?? 1;
  const inLayers = (db.records['stock.valuation.layer'] ?? []).filter(
    (l) => l.picking_id === rec.picking_id && l.product_id === rec.product_id && (l.company_id ?? 1) === compId && l.kind === 'in' && l.quantity > 0 && l.lot_id != null,
  );
  if (!inLayers.length) return db;
  const active = inLayers.filter((l) => l.remaining_qty > 1e-8);
  const basis = active.length ? active : inLayers;
  const shares = allocateCents(round(rec.value), basis.map((l) => (active.length ? l.remaining_qty : l.quantity)));
  const byLot = new Map();
  for (const [i, l] of basis.entries()) {
    byLot.set(l.lot_id, round((byLot.get(l.lot_id) ?? 0) + shares[i]));
  }
  const entries = [...byLot.entries()].filter(([, val]) => val !== 0);
  const list = entries.length ? entries : [[basis[0].lot_id, round(rec.value)]];
  const [firstLotId, firstVal] = list[0];
  let next = {
    ...db,
    records: {
      ...db.records,
      'stock.valuation.layer': db.records['stock.valuation.layer'].map((l) => (l.id === rec.id ? { ...l, lot_id: firstLotId, value: firstVal } : l)),
    },
  };
  for (const [lotId, val] of list.slice(1)) {
    const { id: _id, ...rest } = rec;
    next = create(next, 'stock.valuation.layer', { ...rest, lot_id: lotId, value: val }).db;
  }
  const method = ops.costMethod(next, rec.product_id);
  for (const [lotId] of list) {
    next = syncLotAndProductCosts(next, rec.product_id, lotId, compId, method, ops);
  }
  return next;
}

const withStoredLotCost = (db, lotId, cost) => ({
  ...db,
  records: { ...db.records, 'stock.lot': (db.records['stock.lot'] ?? []).map((l) => (l.id === lotId ? { ...l, cost } : l)) },
});

/** Revalue a single lot when `stock.lot.cost` is edited from outside valuation (average and standard only). */
export function revalueLotCostChange(db, before, after, { date = today() } = {}, ops) {
  if (systemLotCostWrites || !before || !after?.product_id) return db;
  const p = read(db, 'product', after.product_id);
  if (!p || p.type !== 'goods' || !p.lot_valuated) return db;
  const oldCost = Number(before.cost) || 0;
  const cost = Number(after.cost) || 0;
  const method = ops.costMethod(db, p.id);
  if (oldCost === cost || method === 'fifo') return db;
  const company = after.company_id ?? 1;
  let next = db;
  const qty = lotStockQuantity(next, p, company, after.id);
  if (!(qty > 1e-8)) return next;
  const allLs = ops.layers(next, p.id, company);
  if (!allLs.length) {
    next = withStoredLotCost(ops.prepare(withStoredLotCost(next, after.id, oldCost), p.id, date, company), after.id, cost);
  }
  const lotLs = ops.layers(next, p.id, company, after.id);
  const currentVal = round(lotLs.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
  if (!round(round(qty * cost) - currentVal)) return next;
  next = ops.revalue(next, p.id, cost, { date, company_id: company, lot_id: after.id, description: `Cost update from ${oldCost} to ${cost}` });
  if (method === 'average') {
    const totalQty = ops.ownedQuantity(next, read(next, 'product', p.id), company);
    const totalVal = ops.valueOf(ops.layers(next, p.id, company));
    if (totalQty > 1e-8) next = ops.writeCost(next, p.id, totalVal / totalQty);
  }
  return next;
}

/** Revalue every lot of a lot-valued product when `product.cost` is edited (or Revalue action is run). */
export function revalueLotValuatedProduct(db, productId, newUnitCost, { date = today(), company_id, description = 'Stock revaluation' } = {}, ops) {
  let next = db;
  const p = read(next, 'product', productId);
  const companies = company_id != null ? [company_id] : ops.valuedCompanyIds(next, p);
  for (const company of companies) {
    const owned = ops.ownedQuantity(next, read(next, 'product', productId), company);
    if (owned > 1e-8) next = ops.prepare(next, productId, date, company);
    const lots = (next.records['stock.lot'] ?? []).filter((l) => l.product_id === productId && (l.company_id ?? 1) === company);
    for (const lot of lots) next = setLotCost(next, lot.id, newUnitCost);
    const onHandLots = [...new Set([
      ...lots.map((l) => l.id),
      ...ops.layers(next, productId, company).map((l) => l.lot_id).filter((id) => id != null),
    ])];
    for (const lotId of onHandLots) {
      const lotLs = ops.layers(next, productId, company, lotId);
      const lotQty = lotLs.reduce((s, l) => s + (Number(l.remaining_qty) || 0), 0);
      if (!(lotQty > 1e-8)) continue;
      const currentVal = round(lotLs.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
      if (!round(round(lotQty * newUnitCost) - currentVal)) continue;
      next = ops.revalue(next, productId, newUnitCost, { date, company_id: company, lot_id: lotId, description });
    }
  }
  return ops.writeCost(next, productId, newUnitCost);
}

/** Replay each lot's own history on a costing method change of a lot-valued product. */
export function correctLotValuatedMethodChange(db, productId, fromMethod, { date = today() } = {}, ops) {
  const to = ops.costMethod(db, productId);
  if (to === fromMethod) return db;
  const p = read(db, 'product', productId);
  const companies = ops.valuedCompanyIds(db, p).filter((company) => ops.ownedQuantity(db, p, company) > 1e-8);
  if (!companies.length) return db;
  let next = companies.reduce((acc, company) => ops.prepare(acc, productId, date, company), db);
  const totals = (key) => companies.reduce((sum, company) => sum + ops.layers(next, productId, company).reduce((s, l) => s + (Number(l[key]) || 0), 0), 0);
  const productPrice = fromMethod === 'fifo' ? round(totals('remaining_value')) / totals('remaining_qty') : Number(read(next, 'product', productId).cost) || 0;
  const changes = [];
  for (const company of companies) {
    const lots = (next.records['stock.lot'] ?? []).filter((l) => l.product_id === productId && (l.company_id ?? 1) === company);
    const lotIds = [...new Set([...lots.map((l) => l.id), ...ops.layers(next, productId, company).map((l) => l.lot_id).filter((id) => id != null)])];
    for (const lotId of lotIds) {
      const ls = ops.history(next, productId, company, lotId);
      if (!ls.length) continue;
      const lot = read(next, 'stock.lot', lotId);
      const lotRemQty = ls.reduce((s, l) => s + (Number(l.remaining_qty) || 0), 0);
      const lotRemVal = round(ls.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
      const lotPrice = fromMethod === 'fifo' && lotRemQty > 1e-8 ? lotRemVal / lotRemQty : Number(lot?.cost) || 0;
      let plan;
      if (!ls.some((l) => !l.method_change && l.quantity > 0)) {
        const onHand = ls.filter((l) => l.remaining_qty > 1e-8);
        const total = to === 'standard' || fromMethod === 'standard'
          ? onHand.reduce((s, l) => s + l.remaining_qty, 0) * lotPrice
          : lotRemVal;
        const shares = allocateCents(round(total), onHand.map((l) => l.remaining_qty));
        plan = new Map(onHand.map((l, i) => [l.id, { remaining_qty: l.remaining_qty, remaining_value: shares[i] }]));
      } else {
        plan = ops.methodPlan(ls, to, lotPrice);
      }
      const target = round([...plan.values()].reduce((sum, item) => sum + item.remaining_value, 0));
      for (const l of ls) {
        const want = plan.get(l.id) ?? { remaining_qty: 0, remaining_value: 0 };
        if (Math.abs(want.remaining_qty - l.remaining_qty) > 1e-8 || round(want.remaining_value - l.remaining_value) !== 0) {
          next = write(next, 'stock.valuation.layer', l.id, want);
        }
      }
      const newLotQty = [...plan.values()].reduce((s, item) => s + item.remaining_qty, 0);
      const lotCost = to === 'standard' ? lotPrice : (newLotQty > 1e-8 ? target / newLotQty : lot?.cost ?? 0);
      if (lot) next = setLotCost(next, lotId, lotCost);
      const diff = round(target - ops.valueOf(ls));
      if (diff) changes.push({ company, lot_id: lotId, value: diff, unit_cost: lotCost });
    }
  }
  const cost = to === 'standard' ? productPrice : round(totals('remaining_value')) / totals('remaining_qty');
  next = ops.writeCost(next, productId, cost);
  for (const { company, lot_id, value, unit_cost } of changes) {
    next = ops.addLayer(next, {
      product_id: productId, lot_id, date, quantity: 0, unit_cost, value, method_change: true,
      description: `Costing method changed from ${fromMethod} to ${to}`, kind: 'revaluation', company_id: company,
    });
  }
  return next;
}

/** Refuse switching `lot_valuated` on while unlotted stock exists in any affected company. */
export function lotValuatedSwitchGuard(db, before, after, valuedCompanyIds) {
  if (!after || before?.lot_valuated || !after.lot_valuated) return null;
  const qs = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === after.id);
  for (const company of valuedCompanyIds(db, after)) {
    if (qs.length) {
      if (qs.some((q) => (q.company_id ?? 1) === company && !q.lot_id && Math.abs(Number(q.quantity) || 0) > 1e-8)) {
        return `Cannot enable Valuation by Lot/Serial Number for ${after.name} while unlotted stock exists`;
      }
    } else if ((after.company_id || 1) === company && Math.abs(Number(after.qty_available) || 0) > 1e-8) {
      const lotSum = (db.records['stock.lot'] ?? [])
        .filter((l) => l.product_id === after.id && (l.company_id ?? 1) === company)
        .reduce((s, l) => s + (Number(l.qty) || 0), 0);
      if (Math.abs((Number(after.qty_available) || 0) - lotSum) > 1e-8) {
        return `Cannot enable Valuation by Lot/Serial Number for ${after.name} while unlotted stock exists`;
      }
    }
  }
  return null;
}

/** Determine the lot IDs of historical unlotted layers via their transfer lines (`picking_id`, `product`, `quantity`). */
function inferLayerLots(db, productId, company, ls) {
  const inputs = ls.filter((l) => !l.method_change);
  const byPicking = new Map();
  const inferred = new Map();
  for (const l of inputs) {
    if (l.lot_id != null) { inferred.set(l.id, l.lot_id); continue; }
    if (!l.picking_id) return null;
    const picking = read(db, 'stock.picking', l.picking_id);
    if (!picking) return null;
    let pool = byPicking.get(picking.id);
    if (!pool) {
      pool = (picking.move_ids ?? []).filter((m) => m.product_id === productId).map((m) => {
        const lot = m.lot_id ? read(db, 'stock.lot', m.lot_id) : (m.lot_name ? findLotByName(db, productId, m.lot_name, company) : null);
        return { qty: Number(m.quantity ?? m.qty) || 0, lotId: lot?.id ?? null, used: false };
      });
      byPicking.set(picking.id, pool);
    }
    if (!pool.length || pool.some((m) => !m.lotId)) return null;
    if (l.kind === 'landed') {
      const uniqueLots = new Set(pool.map((m) => m.lotId));
      if (uniqueLots.size !== 1) return null;
      inferred.set(l.id, pool[0].lotId);
      continue;
    }
    const qty = Math.abs(Number(l.quantity) || 0);
    const match = pool.find((m) => !m.used && Math.abs(m.qty - qty) <= 1e-8)
      ?? (new Set(pool.map((m) => m.lotId)).size === 1 ? pool[0] : null);
    if (!match) return null;
    match.used = true;
    inferred.set(l.id, match.lotId);
  }
  // Verify inferred net quantities match current on-hand lot quantities.
  const netByLot = new Map();
  for (const l of inputs) {
    const lotId = inferred.get(l.id);
    netByLot.set(lotId, (netByLot.get(lotId) ?? 0) + (Number(l.quantity) || 0));
  }
  const p = read(db, 'product', productId);
  const lots = new Set([
    ...netByLot.keys(),
    ...(db.records['stock.lot'] ?? []).filter((l) => l.product_id === productId && (l.company_id ?? 1) === company).map((l) => l.id),
  ]);
  for (const lotId of lots) {
    if (Math.abs((netByLot.get(lotId) ?? 0) - lotStockQuantity(db, p, company, lotId)) > 1e-8) return null;
  }
  return inferred;
}

/** Switch `product.lot_valuated` on or off: revalue stock on hand per lot (on) or across the whole product (off). */
export function switchLotValuated(db, before, after, { date = today() } = {}, ops) {
  if (!before || !after || after.type !== 'goods' || Boolean(before.lot_valuated) === Boolean(after.lot_valuated)) return db;
  const turningOn = Boolean(after.lot_valuated);
  let next = db;
  const companies = ops.valuedCompanyIds(next, after);
  const method = productProperty(next, after, 'property_cost_method') ?? 'standard';
  const productCost = Number(after.cost) || 0;

  if (turningOn) {
    for (const company of companies) {
      const p = read(next, 'product', after.id);
      const owned = ops.ownedQuantity(next, p, company);
      const existing = ops.history(next, after.id, company);
      const allLots = (next.records['stock.lot'] ?? []).filter((l) => l.product_id === after.id && (l.company_id ?? 1) === company);
      if (method === 'standard') {
        for (const lot of allLots) next = setLotCost(next, lot.id, productCost);
      }
      if (owned > 1e-8 && !existing.length) {
        next = ops.prepare(next, after.id, date, company);
        continue;
      }
      if (!existing.length) {
        for (const lot of allLots) next = setLotCost(next, lot.id, productCost);
        continue;
      }
      const onHandLots = allLots
        .map((l) => ({ lot: l, qty: lotStockQuantity(next, p, company, l.id) }))
        .filter((item) => item.qty > 1e-8);
      const currentTotal = ops.valueOf(existing);
      const avgCost = owned > 1e-8 ? currentTotal / owned : productCost;
      const inferred = method === 'standard' ? null : inferLayerLots(next, after.id, company, existing);

      for (const l of existing) {
        if (Math.abs(l.remaining_qty) > 1e-8 || round(l.remaining_value) !== 0) {
          next = write(next, 'stock.valuation.layer', l.id, { remaining_qty: 0, remaining_value: 0 });
        }
      }
      if (method === 'standard') {
        for (const lot of allLots) next = setLotCost(next, lot.id, productCost);
      }

      const avgShares = !inferred && method !== 'standard' && onHandLots.length
        ? allocateCents(currentTotal, onHandLots.map((item) => item.qty))
        : [];
      const currentShares = onHandLots.length
        ? allocateCents(currentTotal, onHandLots.map((item) => item.qty))
        : [];

      for (const [idx, { lot, qty }] of onHandLots.entries()) {
        if (method === 'standard') {
          const target = round(qty * productCost);
          const diff = round(target - currentShares[idx]);
          next = ops.addLayer(next, {
            product_id: after.id, lot_id: lot.id, date, quantity: 0, unit_cost: productCost, value: diff,
            remaining_qty: qty, remaining_value: target, method_change: true,
            description: 'Lot valuation enabled', kind: 'revaluation', company_id: company,
          });
          continue;
        }
        if (inferred) {
          const lotLayers = existing.filter((l) => !l.method_change && inferred.get(l.id) === lot.id);
          const plan = ops.methodPlan(lotLayers, method, productCost);
          const tiers = lotLayers.filter((l) => plan.has(l.id)).map((l) => plan.get(l.id));
          const target = round(tiers.reduce((s, item) => s + item.remaining_value, 0));
          const diff = round(target - currentShares[idx]);
          const unitCost = qty > 1e-8 ? target / qty : productCost;
          next = setLotCost(next, lot.id, unitCost);
          if (method === 'fifo' && tiers.length > 1) {
            for (const [ti, tier] of tiers.entries()) {
              next = ops.addLayer(next, {
                product_id: after.id, lot_id: lot.id, date, quantity: 0, unit_cost: tier.remaining_value / tier.remaining_qty,
                value: ti === 0 ? diff : 0, remaining_qty: tier.remaining_qty, remaining_value: tier.remaining_value,
                method_change: true, description: 'Lot valuation enabled', kind: 'revaluation', company_id: company,
              });
            }
          } else {
            next = ops.addLayer(next, {
              product_id: after.id, lot_id: lot.id, date, quantity: 0, unit_cost: unitCost, value: diff,
              remaining_qty: qty, remaining_value: target, method_change: true,
              description: 'Lot valuation enabled', kind: 'revaluation', company_id: company,
            });
          }
        } else {
          const target = avgShares[idx];
          const unitCost = qty > 1e-8 ? target / qty : avgCost;
          next = setLotCost(next, lot.id, unitCost);
          next = ops.addLayer(next, {
            product_id: after.id, lot_id: lot.id, date, quantity: 0, unit_cost: unitCost, value: 0,
            remaining_qty: qty, remaining_value: target, method_change: true,
            description: 'Lot valuation enabled', kind: 'revaluation', company_id: company,
          });
        }
      }
      if (method !== 'standard' && owned > 1e-8) {
        next = ops.writeCost(next, after.id, ops.valueOf(ops.layers(next, after.id, company)) / owned);
      }
    }
    return next;
  }

  // Switching OFF: revalue whole product from its whole history, one revaluation per company.
  if (method === 'standard') {
    for (const company of companies) {
      const lots = (next.records['stock.lot'] ?? []).filter((l) => l.product_id === after.id && (l.company_id ?? 1) === company);
      for (const lot of lots) next = setLotCost(next, lot.id, productCost);
    }
  }
  const activeCompanies = companies.filter((company) => ops.ownedQuantity(next, read(next, 'product', after.id), company) > 1e-8 || ops.history(next, after.id, company).length > 0);
  if (!activeCompanies.length) return next;
  const changes = [];
  for (const company of activeCompanies) {
    const owned = ops.ownedQuantity(next, read(next, 'product', after.id), company);
    if (owned > 1e-8 && !ops.layers(next, after.id, company).length) next = ops.prepare(next, after.id, date, company);
    const ls = ops.history(next, after.id, company);
    if (!ls.length) continue;
    const plan = ops.methodPlan(ls, method, productCost);
    const target = round([...plan.values()].reduce((sum, item) => sum + item.remaining_value, 0));
    for (const l of ls) {
      const want = plan.get(l.id) ?? { remaining_qty: 0, remaining_value: 0 };
      if (Math.abs(want.remaining_qty - l.remaining_qty) > 1e-8 || round(want.remaining_value - l.remaining_value) !== 0) {
        next = write(next, 'stock.valuation.layer', l.id, want);
      }
    }
    const diff = round(target - ops.valueOf(ls));
    if (owned > 1e-8 || diff !== 0) changes.push({ company, value: diff, qty: owned, target });
  }
  const totalQty = activeCompanies.reduce((s, c) => s + ops.ownedQuantity(next, read(next, 'product', after.id), c), 0);
  const totalVal = activeCompanies.reduce((s, c) => s + ops.valueOf(ops.layers(next, after.id, c)) + (changes.find((x) => x.company === c)?.value ?? 0), 0);
  const cost = method === 'standard' ? productCost : (totalQty > 1e-8 ? totalVal / totalQty : productCost);
  if (method !== 'standard' && totalQty > 1e-8) next = ops.writeCost(next, after.id, cost);
  for (const { company, value } of changes) {
    next = ops.addLayer(next, {
      product_id: after.id, date, quantity: 0, unit_cost: cost, value, method_change: true,
      description: 'Lot valuation disabled', kind: 'revaluation', company_id: company,
    });
  }
  return next;
}
