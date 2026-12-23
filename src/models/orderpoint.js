// Reordering rules (stock.warehouse.orderpoint) for automated and manual replenishment.
import { create, read, search, write } from '../orm.js';
import { addDays, pad, today } from './common.js';
import { stockUomId, unitsCompatible } from './uom.js';
import { ensureMainWarehouse, mainWarehouse } from './warehouse.js';
import {
  childLocationIds,
  computeDeadlineDate,
  computeForecast,
  computeLeadDays,
  computeLeadHorizonDate,
  computeOrderpointVendorId,
  computeQtyToOrder,
  getForecast,
  getForecastAtHorizon,
  getOnHand,
  getQtyInProgress,
  orderpointRoute,
  qtyToOrderMax,
  resolvedRulePlan,
} from './orderpoint-forecast.js';
import { manufactureBom } from './rule-lead-days.js';
import {
  computeDailyDemand,
  computeMinMaxFromDemand,
  effectiveBasedOn,
  LEGACY_MIN_MAX_BASED_ON,
  MIN_MAX_BASED_ON_OPTIONS,
} from './orderpoint-demand.js';
import { forecastHref } from './forecast-pool.js';
import { buyOrderpoint, buyOrderpointOrder } from './orderpoint-buy.js';
import { orderpointRouteError, pullOrderpoint, resupplyOrderpoint } from './orderpoint-resupply.js';
import { effectiveRouteId, legacyOrderpointVals, orderpointRouteFits, orderpointSupply } from './orderpoint-route.js';
import { deleteUnusedAutoOrderpoints, hasManualQty, orderpointWarnings, orderWithNotice } from './orderpoint-auto.js';
import {
  computeSnoozeInfo,
  guardSnoozeOrderpoint,
  isSnoozed,
  snoozeOrderpoint,
  snoozeWizardSpec,
  unsnoozeOrderpoint,
} from './orderpoint-snooze.js';

export {
  childLocationIds,
  computeDeadlineDate,
  computeForecast,
  computeLeadDays,
  computeLeadHorizonDate,
  computeOrderpointVendorId,
  computeQtyToOrder,
  getForecast,
  getForecastAtHorizon,
  getOnHand,
  getQtyInProgress,
  orderpointRoute,
  qtyToOrderMax,
  computeDailyDemand,
  computeMinMaxFromDemand,
  snoozeOrderpoint,
  unsnoozeOrderpoint,
  hasManualQty,
  orderpointWarnings,
};

/**
 * A draft manufacturing order of `qty` for a rule (or a rule-like object with an `origin`). With `date` (when the goods
 * are needed: the Replenish window's Scheduled Date, or a reordering rule's procurement date) it is due then and starts
 * the bill of materials' manufacturing lead time earlier, as Odoo's _prepare_mo_vals sets date_deadline and date_start
 * (_get_date_planned) from the procurement date.
 */
export function manufactureOrderpoint(db, op, prod, qty, { date = null } = {}) {
  // Odoo _get_matching_bom (_bom_find, bom_type 'normal'): the bill of materials the lead days are counted from.
  const bom = manufactureBom(db, prod ?? read(db, 'product', op.product_id), op.company_id ?? 1);
  if (!bom) throw new Error(`${prod?.name || 'Product'}: create a bill of materials to manufacture`);
  return create(db, 'mrp.production', {
    product_id: op.product_id,
    bom_id: bom.id,
    product_qty: qty,
    state: 'draft',
    origin: op.origin ?? 'Replenishment',
    company_id: op.company_id ?? 1,
    ...(op.warehouse_id ? { warehouse_id: op.warehouse_id } : {}),
    ...(date ? { date_start: addDays(date, -(Number(bom.produce_delay) || 0)), date_deadline: date } : {}),
    ...(op.move_dest_picking_id ? { move_dest_picking_id: op.move_dest_picking_id } : {}),
  });
}

/**
 * The dates a reordering rule's ordering gives what it creates (Odoo _procure_orderpoint_confirm: the procurement is
 * due its lead days from today, the lead horizon less the company's horizon; each pull rule's move is due its delay
 * earlier, so the buy or manufacture step is due the pull rules' delays before the need). `need`: the need's date,
 * `supply`: the buy or manufacture step's date, `orderDate`: the RFQ's order date (Odoo date_order: the supply date
 * less the vendor's lead time).
 */
export function orderpointDates(db, op, at = today()) {
  const plan = resolvedRulePlan(db, op, at);
  const need = addDays(at, plan.leadDays);
  const supply = addDays(need, -(plan.lead?.pull ?? 0));
  const vendorDelay = Number(plan.chosen?.seller?.delay) || 0;
  return { need, supply, orderDate: addDays(supply, -vendorDelay), vendorDelay };
}

/**
 * A reordering rule with the date its buy step is due (`supply_date`), for its RFQ: the line is due then and a new
 * RFQ is ordered the lead time of the vendor the RFQ goes to earlier (orderpoint-buy.js; Odoo _run_buy picks the
 * supplier for the quantity ordered, then _prepare_purchase_order: date_planned less that supplier's delay), which can
 * be another vendor than the one the lead days were counted with.
 */
export const datedBuyRule = (op, { supply }) => ({ ...op, supply_date: supply });

/**
 * A buy or manufacture rule reached through make-to-order pulls (Odoo: the pull rule's move asks its source for the
 * goods, and the rule found there buys or manufactures): the transfers into the reordering rule's location, waiting
 * for the order, with the purchase line or manufacturing order linked to the first of them, then the purchase or manufacturing order.
 * Returns { db, id } (id: the order made or extended), the database unchanged with id null when there is no vendor to
 * buy from, or null when the chain has no transfers (a buy or manufacture rule into the location itself). `at` dates
 * the transfers, `buyAt` the purchase, `date` the manufacturing order; `dates` (orderpointDates) gives the purchase
 * its buy step's date (datedBuyRule).
 */
export function supplyThroughPulls(db, op, prod, supply, qty, at, { date = null, buyAt = at, dates = null } = {}) {
  if (!['buy', 'manufacture'].includes(supply?.kind) || !supply.chain?.steps?.length) return null;
  const known = new Set((db.records['stock.picking'] ?? []).map((p) => p.id));
  const pulled = pullOrderpoint(db, op, supply.chain, qty, at, { supplied: true });
  const firstId = (pulled.records['stock.picking'] ?? []).map((p) => p.id).filter((id) => !known.has(id)).sort((a, b) => a - b)[0] ?? null;
  const linked = { ...op, move_dest_picking_id: firstId };
  if (supply.kind === 'manufacture') return manufactureOrderpoint(pulled, linked, prod, qty, { date });
  const bought = buyOrderpointOrder(pulled, dates ? datedBuyRule(linked, dates) : linked, prod, qty, buyAt);
  return bought.orderId ? { db: bought.db, id: bought.orderId } : { db, id: null };
}

function executeOrderpoints(db, ids, { toMax = false, at = today() } = {}) {
  let next = db;
  const orderedIds = [];
  for (const id of ids) {
    const op = read(next, 'stock.warehouse.orderpoint', id);
    if (!op || op.active === false) continue;
    const manual = !toMax && hasManualQty(op);
    const qty = toMax
      ? qtyToOrderMax(next, op, at)
      : manual
        ? Number(op.qty_to_order_manual)
        : computeQtyToOrder(next, op, at);
    if (!(qty > 0)) continue;

    const prod = read(next, 'product', op.product_id);
    // Odoo _procure_orderpoint_confirm: the rule found for the location (the rule's own route first) is run.
    const supply = orderpointSupply(next, op, prod);
    const dates = orderpointDates(next, op, at);
    // The pulls are due at the need, the buy or manufacture step behind them the pull rules' delays earlier.
    const throughPulls = supplyThroughPulls(next, op, prod, supply, qty, dates.need, { date: dates.supply, buyAt: at, dates });
    if (throughPulls) {
      if (!throughPulls.id) continue;
      next = throughPulls.db;
    } else if (supply.kind === 'resupply') {
      next = resupplyOrderpoint(next, op, supply.route, qty, dates.need);
    } else if (supply.kind === 'pull') {
      next = pullOrderpoint(next, op, supply.chain, qty, dates.need);
    } else if (supply.kind === 'manufacture') {
      next = manufactureOrderpoint(next, op, prod, qty, { date: dates.supply }).db;
    } else {
      const bought = buyOrderpoint(next, datedBuyRule(op, dates), prod, qty, at);
      if (bought === next) continue;
      next = bought;
    }
    orderedIds.push(op.id);

    if (op.qty_to_order_manual != null) {
      next = write(next, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: null });
    }
  }
  return deleteUnusedAutoOrderpoints(next, orderedIds, at);
}

/** Execute ordering for a set of orderpoint IDs (Buy or Manufacture). */
export const orderOrderpoints = (db, ids, at = today()) => executeOrderpoints(db, ids, { at });

/** Order up to Max - (forecast at horizon + in progress) rounded to Multiple even when above min. */
export const orderToMax = (db, ids, at = today()) => executeOrderpoints(db, ids, { toMax: true, at });

/** Clear manually typed quantities on orderpoints. */
export const removeManualQty = (db, ids) => ids.reduce(
  (d, id) => write(d, 'stock.warehouse.orderpoint', id, { qty_to_order_manual: null }),
  db,
);

/** Switch manual orderpoints to auto, clear snooze and manual qty override, and order them. */
export function automateOrderpoint(db, ids, at = today()) {
  const next = ids.reduce(
    (d, id) => write(d, 'stock.warehouse.orderpoint', id, {
      snoozed_until: null,
      snooze_reason: '',
      trigger: 'auto',
      qty_to_order_manual: null,
    }),
    db,
  );
  return orderOrderpoints(next, ids, at);
}

/** Ensure an orderpoint exists for a product with legacy reorder_min/max on the main warehouse stock location. */
export function syncProductOrderpoint(db, prod) {
  const min = Number(prod.reorder_min) || 0;
  const max = Number(prod.reorder_max) || 0;
  if (min <= 0 && max <= 0) return db;

  const company = prod.company_id ?? 1;
  let next = ensureMainWarehouse(db, company);
  const wh = mainWarehouse(next, company);
  if (!wh?.lot_stock_id) return next;

  const anyQuant = (next.records['stock.quant'] ?? []).find(
    (q) => q.product_id === prod.id && (q.company_id ?? 1) === company,
  );

  let locId = wh.lot_stock_id;
  if (anyQuant) {
    locId = anyQuant.location_id;
    if (prod.qty_available != null && anyQuant.quantity !== Number(prod.qty_available)) {
      next = write(next, 'stock.quant', anyQuant.id, { quantity: Number(prod.qty_available) });
    }
  } else if (prod.qty_available != null) {
    next = create(next, 'stock.quant', {
      product_id: prod.id,
      location_id: locId,
      quantity: Number(prod.qty_available),
      company_id: company,
    }).db;
  }

  const existing = (next.records['stock.warehouse.orderpoint'] ?? []).find(
    (o) => o.product_id === prod.id && o.location_id === locId && (o.company_id ?? 1) === company,
  );

  if (!existing) {
    const seq = (next.seq?.['stock.warehouse.orderpoint'] ?? 0) + 1;
    next = create(next, 'stock.warehouse.orderpoint', {
      name: `OP/${pad(seq)}`,
      product_id: prod.id,
      warehouse_id: wh.id,
      location_id: locId,
      product_min_qty: min,
      product_max_qty: Math.max(max, min),
      trigger: 'auto',
      company_id: company,
      active: true,
    }).db;
  } else {
    next = write(next, 'stock.warehouse.orderpoint', existing.id, {
      product_min_qty: min,
      product_max_qty: Math.max(max, min),
    });
  }
  return next;
}

/** Migrate all legacy product reorder_min/reorder_max fields to warehouse orderpoints. */
export function migrateOrderpoints(db) {
  let next = ensureMainWarehouse(db);
  const goods = (next.records.product ?? []).filter(
    (p) => p.type === 'goods' && ((Number(p.reorder_min) || 0) > 0 || (Number(p.reorder_max) || 0) > 0),
  );
  for (const p of goods) {
    next = syncProductOrderpoint(next, p);
  }
  if (goods.length > 0) {
    const updated = (next.records.product ?? []).map((p) => {
      if (p.reorder_min == null && p.reorder_max == null) return p;
      const { reorder_min, reorder_max, ...rest } = p;
      return rest;
    });
    next = { ...next, records: { ...next.records, product: updated } };
  }
  return next;
}

export const orderpointModels = {
  'stock.warehouse.orderpoint': {
    label: 'Reordering Rules',
    fields: {
      name: { type: 'char', label: 'Orderpoint', readonly: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      warehouse_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Warehouse', required: true },
      location_id: { type: 'many2one', relation: 'stock.location', label: 'Location', required: true },
      product_min_qty: { type: 'float', label: 'Min Quantity', required: true },
      product_max_qty: { type: 'float', label: 'Max Quantity', required: true },
      daily_demand: { type: 'float', label: 'Daily Demand', readonly: (r) => effectiveBasedOn(r?.min_max_based_on) !== 'custom' },
      min_max_based_on: {
        type: 'selection',
        label: 'Based On',
        options: MIN_MAX_BASED_ON_OPTIONS,
        legacyOptions: LEGACY_MIN_MAX_BASED_ON,
      },
      min_max_based_on_factor: { type: 'float', label: 'Based on Factor' },
      replenishment_uom_id: {
        type: 'many2one',
        relation: 'uom.uom',
        label: 'Multiple',
        domain: (candidate, r, db) => {
          const prod = r?.product_id ? read(db, 'product', r.product_id) : null;
          const stockUnit = prod ? stockUomId(db, prod) : null;
          return !stockUnit || unitsCompatible(db, candidate.id, stockUnit);
        },
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
      // Odoo 20 route_id: empty, the rules found for the location decide (effective_route_id shows which route).
      route_id: {
        type: 'many2one',
        relation: 'stock.route',
        label: 'Route',
        domain: (route, r, db) => (db ? orderpointRouteFits(db, route, r) : route.active !== false),
      },
      effective_route_id: {
        type: 'many2one',
        relation: 'stock.route',
        label: 'Effective Route',
        readonly: true,
        help: 'Either the route set directly or the one computed to be used by this replenishment',
        compute: (r, db) => effectiveRouteId(db, r),
      },
      supplier_id: {
        type: 'many2one',
        relation: 'product.supplierinfo',
        label: 'Vendor Pricelist',
        domain: (candidate, r) => Boolean(!r?.product_id || candidate.product_id === r.product_id)
          && (!candidate.company_id || candidate.company_id === (r?.company_id ?? 1)),
      },
      vendor_id: {
        type: 'many2one',
        relation: 'res.partner',
        label: 'Vendor',
        readonly: true,
        compute: (r, db) => computeOrderpointVendorId(db, r),
      },
      trigger: {
        type: 'selection',
        label: 'Trigger',
        options: [['auto', 'Auto'], ['manual', 'Manual']],
      },
      active: { type: 'boolean', label: 'Active' },
      snoozed_until: { type: 'date', label: 'Snoozed Until' },
      snooze_reason: { type: 'char', label: 'Snooze Reason' },
      snooze_info: {
        type: 'char',
        label: 'Snooze Info',
        readonly: true,
        compute: (r) => computeSnoozeInfo(r),
      },
      auto_created: { type: 'boolean', label: 'Created by Replenishment', readonly: true },
      product_categ_id: {
        type: 'many2one',
        relation: 'product.category',
        label: 'Category',
        readonly: true,
        compute: (r, db) => read(db, 'product', r.product_id)?.categ_id ?? null,
      },
      lead_days: {
        type: 'integer',
        label: 'Lead Days',
        optional: 'show',
        readonly: true,
        compute: (r, db) => computeLeadDays(db, r),
      },
      lead_horizon_date: {
        type: 'date',
        label: 'Horizon Date',
        readonly: true,
        compute: (r, db) => computeLeadHorizonDate(db, r),
      },
      deadline_date: {
        type: 'date',
        label: 'Deadline',
        optional: 'show',
        readonly: true,
        dangerPast: true,
        compute: (r, db) => computeDeadlineDate(db, r),
      },
      qty_in_progress: {
        type: 'float',
        label: 'In Progress',
        readonly: true,
        compute: (r, db) => getQtyInProgress(db, r),
      },
      qty_to_order_computed: {
        type: 'float',
        label: 'To Order (to max)',
        readonly: true,
        compute: (r, db) => computeQtyToOrder(db, r),
      },
      qty_to_order_manual: {
        type: 'float',
        label: 'To Order (Manual)',
        optional: 'show',
        undoLabel: 'Remove manual quantity',
        undoWhen: (r) => hasManualQty(r),
        undo: (db, r) => removeManualQty(db, [r.id]),
      },
      qty_to_order: {
        type: 'float',
        label: 'To Order',
        readonly: true,
        compute: (r, db) => (hasManualQty(r) ? Number(r.qty_to_order_manual) : computeQtyToOrder(db, r)),
      },
      qty_on_hand: {
        type: 'float',
        label: 'On Hand',
        readonly: true,
        compute: (r, db) => getOnHand(db, r),
      },
      qty_forecast: {
        type: 'float',
        label: 'Forecast',
        readonly: true,
        compute: (r, db) => computeForecast(db, r),
      },
    },
    defaults: (id, db) => {
      const wh = db ? search(db, 'stock.warehouse').find((w) => w.code === 'WH') ?? search(db, 'stock.warehouse')[0] : null;
      return {
        name: `OP/${pad(id)}`,
        trigger: 'auto',
        active: true,
        product_min_qty: 0,
        product_max_qty: 0,
        daily_demand: 0,
        min_max_based_on: 'thirty_days',
        min_max_based_on_factor: 100,
        qty_to_order_manual: null,
        warehouse_id: wh?.id ?? 1,
        location_id: wh?.lot_stock_id ?? null,
        route_id: null,
        company_id: db ? (db.settings?.current_company_id ?? 1) : 1,
      };
    },
    // Callers older than stock.route routes may still send the old selection (orderpoint-route.js legacyOrderpointVals).
    prepareCreate: (db, vals) => legacyOrderpointVals(db, vals, vals?.company_id ?? db.settings?.current_company_id ?? 1),
    prepareWrite: (db, vals, before) => legacyOrderpointVals(db, vals, before?.company_id ?? vals?.company_id ?? 1),
    onRead: (r, db) => (
      effectiveBasedOn(r.min_max_based_on) !== 'custom' ? { ...r, daily_demand: computeDailyDemand(db, r) } : r
    ),
    onchange: (r, key, db) => {
      // A route the rule can no longer use (another warehouse's resupply route, one that cannot supply the location) is cleared.
      const routeOut = (rec) => (rec.route_id && !orderpointRouteFits(db, read(db, 'stock.route', rec.route_id), rec) ? { route_id: null } : {});
      // Odoo purchase_stock show_supplier: the vendor pricelist applies while the rule buys.
      const supplierOut = (rec) => (rec.supplier_id && orderpointSupply(db, rec).kind !== 'buy' ? { supplier_id: null } : {});
      if (key === 'product_id' && r.product_id) {
        const nextRec = { ...r, ...routeOut(r), supplier_id: null };
        return {
          ...routeOut(r),
          supplier_id: null,
          ...(effectiveBasedOn(r.min_max_based_on) !== 'custom' ? { daily_demand: computeDailyDemand(db, nextRec) } : {}),
        };
      }
      // Odoo purchase_stock _inverse_route_id: clearing the route clears the vendor pricelist.
      if (key === 'route_id') return !r.route_id && r.supplier_id ? { supplier_id: null } : supplierOut(r);
      if (key === 'warehouse_id' || key === 'location_id') {
        const out = routeOut(r);
        Object.assign(out, supplierOut({ ...r, ...out }));
        if (effectiveBasedOn(r.min_max_based_on) !== 'custom') out.daily_demand = computeDailyDemand(db, { ...r, ...out });
        return out;
      }
      if (key === 'trigger' && r.trigger === 'auto') return { qty_to_order_manual: null };
      if (key === 'product_min_qty') {
        const min = Number(r.product_min_qty);
        if (Number.isFinite(min) && (r.product_max_qty == null || r.product_max_qty === '' || Number(r.product_max_qty) < min)) {
          return { product_max_qty: r.product_min_qty };
        }
      }
      if (['min_max_based_on', 'min_max_based_on_factor'].includes(key) && effectiveBasedOn(r.min_max_based_on) !== 'custom') {
        return { daily_demand: computeDailyDemand(db, r) };
      }
      return {};
    },
    guard: (db, before, r) => {
      if (read(db, 'product', r.product_id)?.type !== 'goods') return 'Select a stockable product';
      const loc = read(db, 'stock.location', r.location_id);
      if (!loc || loc.usage !== 'internal' || (r.company_id && loc.company_id && loc.company_id !== r.company_id)) {
        return 'Select an internal location in the same company';
      }
      if (!read(db, 'stock.warehouse', r.warehouse_id)) return 'Select an existing warehouse';
      if (!Number.isFinite(Number(r.product_min_qty)) || Number(r.product_min_qty) < 0) return 'Min quantity must be a nonnegative number';
      if (!Number.isFinite(Number(r.product_max_qty)) || Number(r.product_max_qty) < 0) return 'Max quantity must be a nonnegative number';
      const minMaxChanged = !before
        || Number(before.product_min_qty) !== Number(r.product_min_qty)
        || Number(before.product_max_qty) !== Number(r.product_max_qty);
      if (minMaxChanged && Number(r.product_min_qty) > Number(r.product_max_qty)) {
        return 'Max quantity must be greater than or equal to min quantity';
      }
      if (r.replenishment_uom_id) {
        const prod = read(db, 'product', r.product_id);
        const uom = read(db, 'uom.uom', r.replenishment_uom_id);
        if (!uom) return 'Select an existing Multiple unit';
        const stockUnit = prod ? stockUomId(db, prod) : null;
        if (stockUnit && !unitsCompatible(db, r.replenishment_uom_id, stockUnit)) {
          return 'Multiple unit must belong to the same unit category as the product';
        }
      }
      if (r.supplier_id) {
        const info = read(db, 'product.supplierinfo', r.supplier_id);
        const companyId = r.company_id ?? 1;
        if (!info || info.product_id !== r.product_id || (info.company_id && info.company_id !== companyId)) {
          return 'Select a vendor pricelist for this product and company';
        }
      }
      if (!before && r.auto_created && (r.trigger !== 'manual' || Number(r.product_min_qty) !== 0 || Number(r.product_max_qty) !== 0)) {
        return 'Created by Replenishment is only allowed for manual rules with min and max equal to zero.';
      }
      if (before && !before.auto_created && r.auto_created) {
        return 'Created by Replenishment cannot be enabled on an existing rule.';
      }
      const snoozeErr = guardSnoozeOrderpoint(before, r);
      if (snoozeErr) return snoozeErr;
      const duplicate = (db.records['stock.warehouse.orderpoint'] ?? []).find(
        (op) =>
          op.id !== r.id
          && op.product_id === r.product_id
          && op.location_id === r.location_id
          && (op.company_id ?? 1) === (r.company_id ?? 1),
      );
      if (duplicate) return 'A reordering rule already exists for this product and location';
      return orderpointRouteError(db, before, r);
    },
    list: [
      'product_id', 'location_id', 'qty_on_hand', 'qty_forecast', 'route_id', 'vendor_id', 'trigger', 'product_min_qty', 'product_max_qty',
      'replenishment_uom_id', 'lead_days', 'deadline_date', 'qty_to_order', 'qty_to_order_manual',
    ],
    onUnlink: (db, deleted) => {
      let next = db;
      for (const po of db.records['purchase.order'] ?? []) {
        if (!(po.order_line ?? []).some((l) => l.orderpoint_id === deleted.id)) continue;
        next = write(next, 'purchase.order', po.id, {
          order_line: po.order_line.map((l) => (l.orderpoint_id === deleted.id ? { ...l, orderpoint_id: null } : l)),
        });
      }
      for (const pk of db.records['stock.picking'] ?? []) {
        if (pk.orderpoint_id !== deleted.id) continue;
        next = write(next, 'stock.picking', pk.id, { orderpoint_id: null });
      }
      return next;
    },
    listWarnings: (r, db) => orderpointWarnings(r, db),
    optionalList: ['warehouse_id', 'effective_route_id', 'qty_in_progress', 'supplier_id', 'snooze_info'],
    editableList: ['qty_to_order_manual', 'product_min_qty', 'product_max_qty', 'replenishment_uom_id', 'route_id', 'trigger'],
    groupBys: ['warehouse_id', 'location_id', 'product_id', 'product_categ_id', 'trigger'],
    filters: [
      [
        { id: 'manual', label: 'Trigger: Manual', fn: (r) => r.trigger === 'manual' },
        { id: 'auto', label: 'Trigger: Auto', fn: (r) => r.trigger === 'auto' },
      ],
      [
        {
          id: 'to_reorder',
          label: 'To Reorder',
          fn: (r) => (hasManualQty(r) ? Number(r.qty_to_order_manual) > 0 : r.qty_to_order_computed > 0 || r.qty_forecast < r.product_min_qty),
        },
      ],
      [
        { id: 'snoozed', label: 'Snoozed', fn: (r) => isSnoozed(r) },
        { id: 'not_snoozed', label: 'Not Snoozed', fn: (r) => !isSnoozed(r) },
      ],
    ],
    defaultFilters: ['not_snoozed'],
    listActions: [
      { label: 'Order', run: (db, ids) => orderWithNotice(db, (d) => orderOrderpoints(d, ids)) },
      { label: 'Order To Max', run: (db, ids) => orderWithNotice(db, (d) => orderToMax(d, ids)) },
      { label: 'Automate', run: (db, ids) => orderWithNotice(db, (d) => automateOrderpoint(d, ids)) },
      { label: 'Compute Min/Max from Demand', run: (db, ids) => computeMinMaxFromDemand(db, ids) },
      {
        label: 'Snooze',
        requiresSelection: true,
        whenSelected: (recs) => !recs.length || recs.some((r) => !isSnoozed(r)),
        wizard: (db, ids) => snoozeWizardSpec(db, ids),
        run: (db, ids, vals) => snoozeOrderpoint(db, ids, vals),
      },
      {
        label: 'Unsnooze',
        requiresSelection: true,
        whenSelected: (recs) => recs.some((r) => isSnoozed(r)),
        run: (db, ids) => unsnoozeOrderpoint(db, ids),
      },
      {
        label: 'Replenishment Info',
        requiresSelection: true,
        run: (db, ids) => {
          if (ids?.length !== 1) throw new Error('Select a single rule to view replenishment information.');
          return { infoRuleId: ids[0] };
        },
      },
      {
        label: 'Forecast Report',
        run: (db, ids) => {
          const first = ids?.length === 1 ? read(db, 'stock.warehouse.orderpoint', ids[0]) : null;
          return { db, go: first ? forecastHref(first.product_id, first.warehouse_id) : '#/inventory/forecast' };
        },
      },
    ],
    form: {
      title: 'name',
      prepare: (r, db) => (effectiveBasedOn(r?.min_max_based_on) !== 'custom' && r?.product_id ? { ...r, daily_demand: computeDailyDemand(db, r) } : r),
      groups: [
        ['product_id', 'location_id', 'warehouse_id', 'route_id', 'effective_route_id', 'supplier_id', 'vendor_id', 'trigger', 'active', 'auto_created'],
        ['product_min_qty', 'product_max_qty', 'replenishment_uom_id', 'qty_to_order_manual', 'deadline_date', 'snoozed_until', 'snooze_reason'],
        ['qty_on_hand', 'qty_forecast', 'qty_in_progress', 'qty_to_order_computed', 'qty_to_order', 'lead_days', 'lead_horizon_date'],
        ['min_max_based_on', 'min_max_based_on_factor', 'daily_demand'],
      ],
      buttons: [
        { label: 'Order', primary: true, when: (r) => r.qty_to_order > 0, run: (db, r) => orderWithNotice(db, (d) => orderOrderpoints(d, [r.id])) },
        { label: 'Order To Max', run: (db, r) => orderWithNotice(db, (d) => orderToMax(d, [r.id])) },
        { label: 'Automate', when: (r) => r.trigger === 'manual' && r.qty_to_order > 0, run: (db, r) => orderWithNotice(db, (d) => automateOrderpoint(d, [r.id])) },
        { label: 'Compute Min/Max from Demand', run: (db, r) => ({ db: computeMinMaxFromDemand(db, [r.id]) }) },
        {
          label: 'Snooze',
          when: (r) => r?.id && r.trigger === 'manual' && !isSnoozed(r),
          wizard: (db, r) => snoozeWizardSpec(db, [r.id]),
          run: (db, r, vals) => ({ db: snoozeOrderpoint(db, [r.id], vals) }),
        },
        {
          label: 'Unsnooze',
          when: (r) => r?.id && r.trigger === 'manual' && isSnoozed(r),
          run: (db, r) => ({ db: unsnoozeOrderpoint(db, [r.id]) }),
        },
        {
          label: 'Replenishment Info',
          when: (r) => Boolean(r?.id),
          run: (db, r) => ({ infoRuleId: r.id }),
        },
        { label: 'Forecast Report', run: (db, r) => ({ db, go: forecastHref(r.product_id, r.warehouse_id) }) },
      ],
      chatter: true,
    },
  },
};
