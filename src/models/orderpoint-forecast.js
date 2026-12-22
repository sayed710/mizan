// Reordering rule lead times, horizon-bounded forecast, in-progress quantities, deadline, and company settings.
import { read, search } from '../orm.js';
import { productSupplyKind } from './product-routes.js';
import { addDays, dayOf, today } from './common.js';
import { childLocationIds, pastRemoval } from './location-strategy.js';
import {
  blanketCanServe,
  supplierLines,
  supplierMinQty,
  supplierUomId,
  supplierValidOn,
  usableSuppliers,
  vendorLine,
} from './routes.js';
import { convert, lineToStockQty, stockUomId, unitsCompatible } from './uom.js';
import { mainWarehouse } from './warehouse.js';
import { forecastDestination } from './putaway.js';
import { orderpointKind, orderpointSupply, rulesFromLocation } from './orderpoint-route.js';
import { manufactureBom, ruleLeadDays } from './rule-lead-days.js';

export const IN_PROGRESS_PO_STATES = ['draft', 'sent', 'to approve'];
const PLAN_CACHE = new WeakMap();
const INDEX_CACHE = new WeakMap();

const pushToMap = (map, key, val) => {
  let arr = map.get(key);
  if (!arr) { arr = []; map.set(key, arr); }
  arr.push(val);
};

function indexPickings(recs, pickingsByProduct) {
  for (const p of recs['stock.picking'] ?? []) {
    if (!['waiting', 'ready'].includes(p.state)) continue;
    const seen = new Set();
    for (const m of p.move_ids ?? []) {
      if (!m.product_id || seen.has(m.product_id)) continue;
      seen.add(m.product_id);
      pushToMap(pickingsByProduct, m.product_id, p);
    }
  }
}

function indexMosAndPos(db, recs, maps) {
  for (const mo of recs['mrp.production'] ?? []) {
    if (mo.state === 'draft' && mo.product_id) pushToMap(maps.draftMoByProduct, mo.product_id, mo);
    if (!['confirmed', 'progress'].includes(mo.state)) continue;
    if (mo.product_id) pushToMap(maps.moMadeByProduct, mo.product_id, mo);
    const seen = new Set();
    for (const m of componentMoves(db, mo)) {
      if (m.product_id && !seen.has(m.product_id)) { seen.add(m.product_id); pushToMap(maps.moUsedByProduct, m.product_id, mo); }
    }
  }
  for (const po of recs['purchase.order'] ?? []) {
    if (!IN_PROGRESS_PO_STATES.includes(po.state) || po.dropship_partner_id) continue;
    const seen = new Set();
    for (const l of po.order_line ?? []) {
      if (l.display_type || !l.product_id || seen.has(l.product_id)) continue;
      seen.add(l.product_id);
      pushToMap(maps.draftPoByProduct, l.product_id, po);
    }
  }
}

function buildDbIndex(db) {
  const recs = db.records;
  const locUsage = new Map();
  for (const l of recs['stock.location'] ?? []) locUsage.set(l.id, l.usage);
  const quantsByProduct = new Map();
  for (const q of recs['stock.quant'] ?? []) pushToMap(quantsByProduct, q.product_id, q);
  const pickingsByProduct = new Map();
  indexPickings(recs, pickingsByProduct);
  const maps = { moMadeByProduct: new Map(), moUsedByProduct: new Map(), draftMoByProduct: new Map(), draftPoByProduct: new Map() };
  indexMosAndPos(db, recs, maps);
  const supplierByProduct = new Map();
  for (const s of recs['product.supplierinfo'] ?? []) pushToMap(supplierByProduct, s.product_id, s);
  const opById = new Map();
  for (const op of recs['stock.warehouse.orderpoint'] ?? []) opById.set(op.id, op);
  return {
    locUsage, quantsByProduct, pickingsByProduct, ...maps,
    supplierByProduct, opById, childLocs: new Map(),
  };
}

export function getForecastIndex(db) {
  if (!db?.records) return null;
  let idx = INDEX_CACHE.get(db.records);
  if (!idx) { idx = buildDbIndex(db); INDEX_CACHE.set(db.records, idx); }
  return idx;
}

const indexedChildIds = (db, locId, idx) => {
  if (!idx) return childLocationIds(db, locId);
  let set = idx.childLocs.get(locId);
  if (!set) { set = childLocationIds(db, locId); idx.childLocs.set(locId, set); }
  return set;
};

export function companyHorizonDays(db, companyId = 1) {
  const company = read(db, 'res.company', companyId ?? 1);
  const v = company?.horizon_days;
  return v == null || v === '' ? 365 : Number(v);
}

export function companyDaysToPurchase(db, companyId = 1) {
  const company = read(db, 'res.company', companyId ?? 1);
  const v = company?.days_to_purchase;
  return v == null || v === '' ? 0 : Number(v);
}

export { childLocationIds };

/**
 * Total on-hand quantity for this rule's product from internal quants at location and children. With `fresh`, lots past
 * their removal date are left out: the forecast does not count on them, while the on-hand quantity still shows them.
 */
export function getOnHand(db, op, { fresh = false } = {}) {
  const companyId = op.company_id ?? 1;
  const idx = getForecastIndex(db);
  const childIds = indexedChildIds(db, op.location_id, idx);
  const internalLocs = new Set(
    [...childIds].filter((id) => (idx ? idx.locUsage.get(id) : (db.records['stock.location'] ?? []).find((l) => l.id === id)?.usage) === 'internal'),
  );
  const prodQuants = idx ? (idx.quantsByProduct.get(op.product_id) ?? []) : (db.records['stock.quant'] ?? []).filter((q) => q.product_id === op.product_id);
  const companyQuants = prodQuants.filter((q) => (q.company_id ?? 1) === companyId);
  if (!companyQuants.length) {
    const wh = op.warehouse_id ? read(db, 'stock.warehouse', op.warehouse_id) : null;
    if (!wh || op.location_id === wh.lot_stock_id) {
      const p = read(db, 'product', op.product_id);
      if (p && (!p.company_id || p.company_id === companyId)) return Number(p.qty_available) || 0;
    }
    return 0;
  }
  return companyQuants
    .filter((q) => internalLocs.has(q.location_id) && !(fresh && q.lot_id && pastRemoval(db, q.lot_id)))
    .reduce((sum, q) => sum + (Number(q.quantity) || 0), 0);
}

/** Calendar day of a planned date, or null when there is none. */
export const planDay = (date) => (date ? dayOf(date) : null);

/** Components of a manufacturing order: its own lines, else its bill of materials scaled to the order. */
export function componentMoves(db, mo) {
  if (mo.move_raw?.length) return mo.move_raw;
  const bom = mo.bom_id ? read(db, 'mrp.bom', mo.bom_id) : null;
  const factor = (Number(mo.product_qty) || 0) / (Number(bom?.product_qty) || 1);
  return (bom?.components ?? []).map((c) => ({
    product_id: c.product_id,
    to_consume: lineToStockQty(db, { ...c, qty: (Number(c.qty) || 0) * factor }, read(db, 'product', c.product_id)),
  }));
}

const moWarehouseMatches = (op, moWhId, mainWh, isWhStockLoc) => {
  if (!isWhStockLoc && op.warehouse_id) return false;
  if (moWhId) return !op.warehouse_id || moWhId === op.warehouse_id;
  return !op.warehouse_id || !mainWh || op.warehouse_id === mainWh.id;
};

/** All planned stock moves (transfers in and out, products made, components used) scoped to the rule's location. */
function collectPlannedMoves(db, op) {
  const companyId = op.company_id ?? 1;
  const idx = getForecastIndex(db);
  const childIds = indexedChildIds(db, op.location_id, idx);
  const wh = op.warehouse_id ? read(db, 'stock.warehouse', op.warehouse_id) : null;
  const mainWh = mainWarehouse(db, companyId);
  const isWhStockLoc = Boolean(wh && wh.lot_stock_id === op.location_id);
  const prod = read(db, 'product', op.product_id);
  const moves = [];

  // Every transfer crossing the rule's location counts once, so a routed chain moves the stock at the step that
  // really enters or leaves it (the pick of a pick and ship delivery, the storage step of a two-step receipt). An open
  // step counts where its goods are needed (its forecasted location): a receipt whose storage step is pushed only once
  // it is done already brings its goods to the stock.
  const isInside = (p, field, locOverride = null) => {
    const loc = locOverride ?? p[field];
    if (loc) return childIds.has(loc);
    const isStockEnd = p.picking_type === 'internal' || p.picking_type === (field === 'location_dest_id' ? 'incoming' : 'outgoing');
    if (!isWhStockLoc || !isStockEnd) return false;
    const pWh = p.warehouse_id ?? mainWh?.id ?? null;
    return !op.warehouse_id || !pWh || pWh === op.warehouse_id;
  };

  for (const p of idx ? (idx.pickingsByProduct.get(op.product_id) ?? []) : (db.records['stock.picking'] ?? [])) {
    if ((p.company_id ?? 1) !== companyId || !['waiting', 'ready'].includes(p.state)) continue;
    for (const m of p.move_ids ?? []) {
      if (m.product_id !== op.product_id) continue;
      const sign = Number(isInside(p, 'location_dest_id', forecastDestination(p, m))) - Number(isInside(p, 'location_id', m.location_id));
      if (!sign) continue;
      const qty = lineToStockQty(db, m, prod);
      if (qty) moves.push({ date: planDay(m.date || p.scheduled_date), qty: sign * qty });
    }
  }

  const moList = idx
    ? [...new Set([...(idx.moMadeByProduct.get(op.product_id) ?? []), ...(idx.moUsedByProduct.get(op.product_id) ?? [])])]
    : (db.records['mrp.production'] ?? []);
  for (const mo of moList) {
    if (!['confirmed', 'progress'].includes(mo.state) || (mo.company_id ?? 1) !== companyId) continue;
    if (!moWarehouseMatches(op, mo.warehouse_id ?? null, mainWh, isWhStockLoc)) continue;
    const made = mo.product_id === op.product_id ? Number(mo.product_qty) || 0 : 0;
    if (made) moves.push({ date: planDay(mo.date_finished || mo.date_deadline || mo.date_start), qty: made });
    const used = componentMoves(db, mo).filter((m) => m.product_id === op.product_id)
      .reduce((sum, m) => sum + (Number(m.to_consume) || 0), 0); // stock moves only when the order is done
    if (used) moves.push({ date: planDay(mo.date_start || mo.date_deadline), qty: -used });
  }
  return moves;
}

/** Displayed total forecast quantity across all planned moves. */
export function getForecast(db, op) {
  const onHand = getOnHand(db, op, { fresh: true });
  const netMoves = collectPlannedMoves(db, op).reduce((sum, m) => sum + m.qty, 0);
  return onHand + netMoves;
}

/** Forecast quantity counting only planned moves dated on or before `horizonDate` (undated moves count). */
export function getForecastAtHorizon(db, op, horizonDate) {
  const onHand = getOnHand(db, op, { fresh: true });
  const netMoves = collectPlannedMoves(db, op)
    .filter((m) => !horizonDate || !m.date || m.date <= horizonDate)
    .reduce((sum, m) => sum + m.qty, 0);
  return onHand + netMoves;
}

/** Route of a new rule: the product's own buy or manufacture choice first, then its bill of materials. */
export const defaultRuleRoute = (db, product, hasBom) => {
  const kind = product ? productSupplyKind(db, product) : 'stock';
  return kind === 'mto_make' || (hasBom && kind !== 'mto_buy') ? 'manufacture' : 'buy';
};

/** What ordering a reordering rule does, as the rules found for its location say: 'buy', 'manufacture', 'resupply' or 'pull'. */
export const orderpointRoute = (db, op, product) => orderpointKind(db, op, product);

export const ownLineOf = (op) => (l) => (l.orderpoint_id ?? null) === (op.id ?? null) && l.product_id === op.product_id;

export const isReplenishment = (op, states = ['draft']) => (po) =>
  states.includes(po.state) && po.origin === (op.origin ?? 'Replenishment') && (po.company_id ?? 1) === (op.company_id ?? 1);

/**
 * A blanket order competes while it can serve the new demand plus all lines of this product already on active
 * draft/sent/to-approve replenishment RFQs of that agreement (including this rule's own lines since POs append).
 */
export const servesDemand = (db, op, stockUnit, { includeOwn = true } = {}) => (s, qty) => {
  if (!s.purchase_requisition_id) return true;
  const alongside = search(db, 'purchase.order')
    .filter((po) => isReplenishment(op, IN_PROGRESS_PO_STATES)(po) && po.requisition_id === s.purchase_requisition_id)
    .flatMap((po) => po.order_line ?? [])
    .filter((l) => !l.display_type && l.product_id === op.product_id && (includeOwn || !ownLineOf(op)(l)));
  return blanketCanServe(db, s.purchase_requisition_id, op.product_id, qty, {
    uomId: stockUnit,
    companyId: op.company_id ?? 1,
    alongside,
  });
};

/** Validated rule `supplier_id` if set and applicable to this rule's product and company. */
export function explicitSupplierLine(db, op, prod, stockUnit, date) {
  if (!op.supplier_id || !prod) return null;
  const s = read(db, 'product.supplierinfo', op.supplier_id);
  if (!s || s.product_id !== prod.id) return null;
  const companyId = op.company_id ?? 1;
  if (s.company_id && s.company_id !== companyId) return null;
  if (stockUnit && s.uom_id && !unitsCompatible(db, s.uom_id, stockUnit)) return null;
  if (!supplierValidOn(s, date)) return null;
  return s;
}

/**
 * The vendor chosen in the Replenish window (`procurement_partner_id`, Odoo's procurement_partner) always gets the order.
 * Its line for the quantity prices it; failing that, its line without the minimum, then without dates, as Odoo's
 * stock.rule _pick_supplier relaxes them, still gives currency, agreement and lead time, but no price (Odoo's
 * _prepare_purchase_order_line prices only a line that _select_seller accepts for the quantity, else 0).
 */
function chosenPartnerSupplier(db, op, prod, qty, at) {
  const partnerId = op.procurement_partner_id;
  const companyId = op.company_id ?? 1;
  const stockUnit = stockUomId(db, prod);
  const serves = servesDemand(db, op, stockUnit);
  const probeQty = Math.max(qty || 0, 0);
  const strict = vendorLine(db, prod.id, { partnerId, qty: probeQty, date: at, companyId, uomId: stockUnit, accept: (s) => serves(s, probeQty) });
  if (strict) return { seller: strict, partnerId, qualified: true, explicit: false };
  const lines = supplierLines(db, prod.id, { partnerId, companyId, uomId: stockUnit })
    .sort((a, b) => Number(a.sequence ?? 10) - Number(b.sequence ?? 10) || Number(a.price) - Number(b.price) || a.id - b.id);
  const loose = lines.find((s) => supplierValidOn(s, at)) ?? lines[0] ?? null;
  return { seller: loose, partnerId, qualified: false, explicit: false, offAgreement: Boolean(loose) && !serves(loose, probeQty) };
}

/**
 * Selects the supplierinfo line and vendor partner that a Buy rule would order `qty` from.
 * Never raises qty to vendor min; when no line's minimum is met, picks the vendor as if the smallest min were ordered.
 */
export function effectiveSupplierForRule(db, op, prod, qty, at = today()) {
  if (!prod || orderpointRoute(db, op, prod) !== 'buy') {
    return { seller: null, partnerId: null, qualified: false };
  }
  if (op.procurement_partner_id) return chosenPartnerSupplier(db, op, prod, qty, at);
  const idx = getForecastIndex(db);
  if (idx && !op.supplier_id && !(idx.supplierByProduct.get(prod.id)?.length)) {
    return { seller: null, partnerId: prod.vendor_id ?? null, qualified: false, explicit: false };
  }
  const companyId = op.company_id ?? 1;
  const stockUnit = stockUomId(db, prod);
  const serves = servesDemand(db, op, stockUnit);
  const explicit = explicitSupplierLine(db, op, prod, stockUnit, at);
  if (explicit) {
    const min = supplierMinQty(db, prod, explicit, stockUnit, { round: false });
    // A fixed blanket order without room left keeps its vendor, but the order is not made against the agreement.
    const offAgreement = !serves(explicit, qty || 0);
    const qualified = min <= (qty || 0) + 1e-9 && !offAgreement;
    return { seller: explicit, partnerId: explicit.partner_id ?? null, qualified, explicit: true, offAgreement };
  }
  const probeQty = Math.max(qty || 0, 0);
  const qualified = vendorLine(db, prod.id, {
    qty: probeQty, date: at, companyId, uomId: stockUnit, accept: (s) => serves(s, probeQty),
  });
  if (qualified) return { seller: qualified, partnerId: qualified.partner_id ?? null, qualified: true, explicit: false };

  if (!prod.vendor_id) {
    const suppliers = usableSuppliers(db, prod, stockUnit, { date: at, companyId })
      .map((s) => ({ ...s, stockMin: supplierMinQty(db, prod, s, stockUnit, { round: true }) }))
      .filter((s) => serves(s, Math.max(probeQty, s.stockMin)));
    if (suppliers.length) {
      const raised = Math.max(probeQty, Math.min(...suppliers.map((s) => s.stockMin)));
      const best = vendorLine(db, prod.id, {
        qty: raised, date: at, companyId, uomId: stockUnit, accept: (s) => serves(s, raised),
      });
      if (best) return { seller: best, partnerId: best.partner_id ?? null, qualified: false, explicit: false };
    }
  }
  return { seller: null, partnerId: prod.vendor_id ?? null, qualified: false, explicit: false };
}

/** Rounds a positive stock-unit quantity UP to whole units of `multipleUnitId`, if provided and compatible. */
export function roundUpToMultiple(db, prod, qty, multipleUnitId) {
  if (!(qty > 0) || !multipleUnitId || !prod) return qty;
  const stockUnit = stockUomId(db, prod);
  if (!stockUnit || !unitsCompatible(db, stockUnit, multipleUnitId)) return qty;
  const inUnit = multipleUnitId === stockUnit ? qty : convert(db, qty, stockUnit, multipleUnitId, { round: false });
  const ceiled = Math.ceil(inUnit - 1e-9);
  const back = multipleUnitId === stockUnit ? ceiled : convert(db, ceiled, multipleUnitId, stockUnit, { round: false });
  return Math.round(back * 1e9) / 1e9;
}

/** Quantities in stock units on open RFQs (draft/sent/to approve) and draft MOs for the rule's company/warehouse. */
export function getQtyInProgress(db, op) {
  const companyId = op.company_id ?? 1;
  const idx = getForecastIndex(db);
  const childIds = indexedChildIds(db, op.location_id, idx);
  const mainWh = mainWarehouse(db, companyId);
  const prod = read(db, 'product', op.product_id);
  let total = 0;

  for (const po of idx ? (idx.draftPoByProduct.get(op.product_id) ?? []) : (db.records['purchase.order'] ?? [])) {
    if (!IN_PROGRESS_PO_STATES.includes(po.state) || (po.company_id ?? 1) !== companyId || po.dropship_partner_id) continue;
    const poWhId = po.warehouse_id ?? mainWh?.id ?? null;
    const poWh = poWhId ? read(db, 'stock.warehouse', poWhId) : null;
    for (const l of po.order_line ?? []) {
      if (l.display_type || l.product_id !== op.product_id) continue;
      let matches;
      // Odoo purchase_stock _get_lines_domain: a rule's line feeding a transfer (move_dest_ids) is counted by that
      // transfer, not as the rule's quantity in progress.
      if (l.orderpoint_id && l.move_dest_picking_id) matches = false;
      else if (l.orderpoint_id) {
        if (l.orderpoint_id === op.id) matches = true;
        else {
          const lineOp = idx ? idx.opById.get(l.orderpoint_id) : (db.records['stock.warehouse.orderpoint'] ?? []).find((x) => x.id === l.orderpoint_id);
          matches = lineOp
            ? childIds.has(lineOp.location_id)
            : ((!op.warehouse_id || !poWhId || poWhId === op.warehouse_id) && (!poWh?.lot_stock_id || childIds.has(poWh.lot_stock_id)));
        }
      } else {
        matches = (!op.warehouse_id || !poWhId || poWhId === op.warehouse_id)
          && (!poWh?.lot_stock_id || childIds.has(poWh.lot_stock_id));
      }
      if (matches) total += lineToStockQty(db, l, prod);
    }
  }

  for (const mo of idx ? (idx.draftMoByProduct.get(op.product_id) ?? []) : (db.records['mrp.production'] ?? [])) {
    if (mo.state !== 'draft' || mo.product_id !== op.product_id || (mo.company_id ?? 1) !== companyId) continue;
    const moWhId = mo.warehouse_id ?? mainWh?.id ?? null;
    const moWh = moWhId ? read(db, 'stock.warehouse', moWhId) : null;
    const matchesWh = !op.warehouse_id || !moWhId || moWhId === op.warehouse_id;
    const matchesLoc = !moWh?.lot_stock_id || childIds.has(moWh.lot_stock_id);
    if (matchesWh && matchesLoc) total += Number(mo.product_qty) || 0;
  }
  return total;
}

/**
 * The rules a reordering rule's need goes through, for its lead days (Odoo rule_ids, _get_rules_from_location with the
 * rule's own route): the pull rules found from its location, then the buy or manufacture rule its ordering runs (one
 * standing in for it when no rule serves the location and ordering falls back on the product's buy or manufacture).
 */
function leadRules(db, op, prod, kind) {
  const companyId = op.company_id ?? 1;
  const rules = prod && op.location_id ? rulesFromLocation(db, prod, op.location_id, { routeIds: op.route_id ? [op.route_id] : [], companyId }) : [];
  const pulls = rules.filter((r) => ['pull', 'pull_push'].includes(r.action));
  if (kind !== 'buy' && kind !== 'manufacture') return pulls;
  return [...pulls, rules.find((r) => r.action === kind) ?? { action: kind, company_id: companyId, fallback: true }];
}

/**
 * Odoo _get_lead_days for a reordering rule ordering from `chosen` (its vendor line, or Mizan's product vendor). A
 * stand-in rule without a vendor or a bill of materials adds nothing: Odoo would have found no such rule (its
 * warehouse Buy and Manufacture routes leave those products out).
 */
function ruleLead(db, op, prod, kind, rules, chosen) {
  const vendor = chosen?.seller ? { delay: chosen.seller.delay } : chosen?.partnerId ? { delay: 0 } : null;
  const fallbackOk = kind === 'buy' ? Boolean(vendor) : Boolean(manufactureBom(db, prod, op.company_id ?? 1));
  return ruleLeadDays(db, rules.filter((r) => !r.fallback || fallbackOk), prod, {
    companyId: op.company_id ?? 1,
    vendor,
    // Odoo purchase_stock _compute_days_to_order: a reordering rule passes its days to purchase when it buys, else 0.
    daysToOrder: kind === 'buy' ? companyDaysToPurchase(db, op.company_id ?? 1) : 0,
  });
}

const computeRulePlan = (db, op, at, { ignoreMin = false, prod = read(db, 'product', op.product_id) } = {}) => {
  const companyId = op.company_id ?? 1;
  const route = orderpointRoute(db, op, prod);
  const noVendor = route !== 'buy';
  const horizonDays = companyHorizonDays(db, companyId);
  const min = Number(op.product_min_qty) || 0;
  const max = Math.max(Number(op.product_max_qty) || 0, min);
  const inProgress = getQtyInProgress(db, op);
  const rules = leadRules(db, op, prod, route);

  // Two-pass convergence: vendor choice can depend on qty, and horizon date can depend on vendor lead time.
  // The minimum is checked against what the horizon will hold, open quotations included, as Odoo's qty_forecast.
  const needed = (forecast) => (ignoreMin || forecast + inProgress < min ? Math.max(0, max - (forecast + inProgress)) : 0);
  // With nothing to order, the vendor and its delay are those of an order up to the maximum.
  const supplierFor = (qty) => effectiveSupplierForRule(db, op, prod, qty || max || 1, at);
  const probeQty = needed(getForecast(db, op));
  let chosen = noVendor ? { seller: null, partnerId: null, qualified: false } : supplierFor(probeQty);
  let lead = ruleLead(db, op, prod, route, rules, chosen);
  let leadDays = lead.total;
  let leadHorizonDate = addDays(at, leadDays + horizonDays);
  let forecastAtHorizon = getForecastAtHorizon(db, op, leadHorizonDate);
  let rawQty = needed(forecastAtHorizon);

  if (!noVendor && !chosen.explicit && Math.abs(rawQty - probeQty) > 1e-9) {
    chosen = supplierFor(rawQty);
    lead = ruleLead(db, op, prod, route, rules, chosen);
    leadDays = lead.total;
    leadHorizonDate = addDays(at, leadDays + horizonDays);
    forecastAtHorizon = getForecastAtHorizon(db, op, leadHorizonDate);
    rawQty = needed(forecastAtHorizon);
  }

  const multipleUnit = op.replenishment_uom_id
    ?? (!noVendor && chosen.seller ? supplierUomId(db, prod, chosen.seller) : null);
  const qty = rawQty > 0 ? roundUpToMultiple(db, prod, rawQty, multipleUnit) : 0;
  return { qty, leadDays, lead, leadHorizonDate, horizonDays, forecastAtHorizon, inProgress, chosen, prod, route, multipleUnit };
};

export const resolvedRulePlan = (db, op, at = today(), { ignoreMin = false } = {}) => {
  const prod = read(db, 'product', op.product_id);
  const supply = orderpointSupply(db, op, prod);
  if (!db?.records) return computeRulePlan(db, op, at, { ignoreMin, prod });
  let perDb = PLAN_CACHE.get(db.records);
  if (!perDb) {
    perDb = new Map();
    PLAN_CACHE.set(db.records, perDb);
  }
  const key = `${op.id ?? ''}|${op.product_id ?? ''}|${op.warehouse_id ?? ''}|${op.location_id ?? ''}|${op.product_min_qty ?? ''}|${op.product_max_qty ?? ''}|${op.replenishment_uom_id ?? ''}|${op.route_id ?? ''}|${supply.kind}|${supply.route?.id ?? ''}|${op.supplier_id ?? ''}|${op.company_id ?? ''}|${at}|${ignoreMin ? 1 : 0}`;
  if (perDb.has(key)) return perDb.get(key);
  const plan = computeRulePlan(db, op, at, { ignoreMin, prod });
  perDb.set(key, plan);
  return plan;
};

export const computeLeadDays = (db, op, at = today()) => resolvedRulePlan(db, op, at).leadDays;
export const computeLeadHorizonDate = (db, op, at = today()) => resolvedRulePlan(db, op, at).leadHorizonDate;
export const computeOrderpointVendorId = (db, op, at = today()) => resolvedRulePlan(db, op, at).chosen?.partnerId ?? null;

export function qtyToOrder(db, op, at = today()) {
  const plan = resolvedRulePlan(db, op, at);
  return { qty: plan.qty, seller: plan.chosen?.seller ?? null, partnerId: plan.chosen?.partnerId ?? null, leadDays: plan.leadDays };
}

/** Forecast shown on the rule: stock at the lead horizon plus the quantity in progress. */
export const computeForecast = (db, op, at = today()) => {
  const plan = resolvedRulePlan(db, op, at);
  return plan.forecastAtHorizon + plan.inProgress;
};
export const computeQtyToOrder = (db, op, at = today()) => resolvedRulePlan(db, op, at).qty;
export const qtyToOrderMax = (db, op, at = today()) => resolvedRulePlan(db, op, at, { ignoreMin: true }).qty;

/**
 * Computed deadline: today when on hand < min; else first date in [today, today + horizon] where running stock
 * falls below min, minus lead_days (a late move keeps its own date, an undated one counts as today), blank if never or not
 * before today + horizon.
 */
export function computeDeadlineDate(db, op, at = today()) {
  const min = Number(op.product_min_qty) || 0;
  const onHand = getOnHand(db, op);
  if (onHand < min) return at;
  const { leadDays, horizonDays } = resolvedRulePlan(db, op, at);
  const horizonEnd = addDays(at, horizonDays);

  const byDate = new Map();
  for (const m of collectPlannedMoves(db, op)) {
    const eff = m.date || at;
    if (eff > horizonEnd) continue;
    byDate.set(eff, (byDate.get(eff) ?? 0) + m.qty);
  }
  const dates = [...byDate.keys()].sort();
  let running = onHand;
  for (const d of dates) {
    running += byDate.get(d);
    if (running < min) {
      const deadline = addDays(d, -leadDays);
      return deadline < horizonEnd ? deadline : null;
    }
  }
  return null;
}
