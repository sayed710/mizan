// Pure computation and suggestion math for the Replenishment Information window.
import { read, write } from '../orm.js';
import { addDays, today } from './common.js';
import {
  companyDaysToPurchase,
  computeQtyToOrder,
  resolvedRulePlan,
} from './orderpoint-forecast.js';
import { computeDailyDemand, effectiveBasedOn } from './orderpoint-demand.js';
import { effectiveResupplyRoute, resupplyOptions } from './orderpoint-resupply.js';
import { effectiveToOrder } from './orderpoint-auto.js';
import { supplierMinQty, usableSuppliers } from './routes.js';
import { stockUomId } from './uom.js';
import { rulesFromLocation } from './orderpoint-route.js';

export function roundHalfUp(x) {
  if (!Number.isFinite(x)) return 0;
  return x >= 0 ? Math.floor(x + 0.5 + 1e-12) : -Math.floor(-x + 0.5 + 1e-12);
}

export function coverageTone(coverage, leadDays) {
  if (coverage > leadDays) return 'success';
  if (coverage === leadDays) return 'warning';
  return 'danger';
}

function vendorRows(db, op, prod, companyId, at) {
  if (!prod) return [];
  const uomId = op.replenishment_uom_id ?? prod.uom_po_id ?? prod.uom_id;
  return usableSuppliers(db, prod, uomId, { date: at, companyId })
    .sort((a, b) => Number(a.sequence ?? 10) - Number(b.sequence ?? 10) || Number(a.price) - Number(b.price) || a.id - b.id)
    .map((s) => ({
      id: s.id,
      partner_id: s.partner_id,
      currency_id: s.currency_id ?? null,
      company_id: s.company_id ?? companyId,
      vendor: read(db, 'res.partner', s.partner_id)?.name ?? '',
      min_qty: Number(s.min_qty ?? 0),
      price: Number(s.price ?? 0),
      delay: Number(s.delay ?? 0),
      selected: s.id === op.supplier_id,
    }));
}

function warehouseRows(db, op, prod, at) {
  const currentRouteId = effectiveResupplyRoute(db, op, prod)?.id ?? null;
  return resupplyOptions(db, op, { at }).map((opt) => ({
    ...opt,
    warehouse: read(db, 'stock.warehouse', opt.warehouse_id)?.name ?? '',
    location: read(db, 'stock.location', opt.location_id)?.name ?? '',
    selected: opt.route_id === currentRouteId,
  }));
}

function applyInfoDraft(op, draft) {
  if (!draft) return op;
  return {
    ...op,
    product_min_qty: draft.min ?? op.product_min_qty,
    product_max_qty: draft.max ?? op.product_max_qty,
    min_max_based_on: draft.basedOn ?? op.min_max_based_on,
    min_max_based_on_factor: draft.factor ?? op.min_max_based_on_factor,
    daily_demand: draft.demand ?? op.daily_demand,
    supplier_id: draft.supplierId !== undefined ? draft.supplierId : op.supplier_id,
  };
}

/** The pull rules with a delay a reordering rule's need goes through: { name, delay } (Odoo "Delay on <rule>"). */
function ruleDelays(db, op, prod, plan) {
  if (!plan.lead?.pull || !prod || !op.location_id) return [];
  return rulesFromLocation(db, prod, op.location_id, { routeIds: op.route_id ? [op.route_id] : [], companyId: op.company_id ?? 1 })
    .filter((r) => ['pull', 'pull_push'].includes(r.action) && Number(r.delay))
    .map((r) => ({ name: r.name ?? '', delay: Number(r.delay) }));
}

export function computeOrderpointInfo(db, ruleId, { at = today(), draft = null } = {}) {
  const op = read(db, 'stock.warehouse.orderpoint', ruleId);
  if (!op) return null;
  const eff = applyInfoDraft(op, draft);
  const prod = read(db, 'product', eff.product_id);
  const companyId = eff.company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  const plan = resolvedRulePlan(db, eff, at);
  // A pull from another location of the warehouse shows as a resupply: no vendor, no days to purchase.
  const isResupply = plan.route === 'resupply' || plan.route === 'pull';
  const isManufacture = plan.route === 'manufacture';
  const noVendor = plan.route !== 'buy';
  const daysToPurchase = noVendor ? 0 : companyDaysToPurchase(db, companyId);
  const vendorLeadTime = noVendor ? 0 : Number(plan.chosen?.seller?.delay ?? 0);
  const basedOn = effectiveBasedOn(eff.min_max_based_on);
  const factor = eff.min_max_based_on_factor == null || eff.min_max_based_on_factor === '' ? 100 : Number(eff.min_max_based_on_factor);
  const demand = computeDailyDemand(db, eff, at);
  const min = Number(eff.product_min_qty ?? 0);
  const max = Number(eff.product_max_qty ?? 0);
  return {
    rule: eff,
    product: prod,
    company,
    title: `Replenishment Information for ${prod?.name ?? ''} in ${company?.name ?? ''}`,
    productName: prod?.name ?? '',
    companyName: company?.name ?? '',
    isManufacture,
    isResupply,
    route: plan.route,
    daysToPurchase,
    orderDeadline: addDays(at, daysToPurchase),
    vendorLeadTime,
    leadDays: plan.leadDays,
    // Odoo's lead days popover (_get_lead_days delay_description): each pull rule's delay, the bill of materials'
    // manufacturing lead time.
    ruleDelays: ruleDelays(db, eff, prod, plan),
    manufactureLeadTime: plan.lead?.manufacture ?? 0,
    // Odoo's "No Vendor Found" / "No BoM Found" lines: the year a buy rule without a vendor, or a manufacture rule
    // without a bill of materials, adds to the receipt date.
    notFound: plan.lead?.notFound ?? 0,
    notFoundLabel: plan.lead?.noVendor ? 'No Vendor Found' : plan.lead?.noBom ? 'No BoM Found' : null,
    receiptDate: addDays(at, plan.leadDays),
    horizonDays: plan.horizonDays,
    forecastAtHorizon: plan.forecastAtHorizon + plan.inProgress,
    min,
    max,
    toOrder: computeQtyToOrder(db, eff, at),
    basedOn,
    factor,
    demand,
    coverage: demand > 0 ? roundHalfUp(min / demand) : 0,
    frequency: demand > 0 ? roundHalfUp((max - min) / demand) : 0,
    uomName: read(db, 'uom.uom', prod?.uom_id)?.name ?? 'Units',
    vendors: noVendor ? [] : vendorRows(db, eff, prod, companyId, at),
    warehouses: warehouseRows(db, eff, prod, at),
  };
}

export function applySuggestionChange(state, patch = {}, { switchedDemand = false, recalcDaysOnly = false } = {}) {
  const next = { ...state, ...patch };
  const d = Math.max(0, Number(next.demand) || 0);
  if (recalcDaysOnly) {
    const min = Number(next.min) || 0;
    const max = Number(next.max) || 0;
    return {
      ...next,
      coverage: d > 0 ? roundHalfUp(min / d) : 0,
      frequency: d > 0 ? roundHalfUp((max - min) / d) : 0,
    };
  }
  if (switchedDemand || 'demand' in patch) {
    const cov = Math.max(0, Number(next.coverage) || 0);
    const freq = Math.max(0, Number(next.frequency) || 0);
    const min = roundHalfUp(d * cov);
    const max = min + roundHalfUp(d * freq);
    return { ...next, basedOn: 'custom', min, max };
  }
  if ('coverage' in patch) {
    const cov = Math.max(0, Number(patch.coverage) || 0);
    const freq = Math.max(0, Number(next.frequency) || 0);
    const min = roundHalfUp(d * cov);
    const max = min + roundHalfUp(d * freq);
    return { ...next, min, max };
  }
  if ('frequency' in patch) {
    const freq = Math.max(0, Number(patch.frequency) || 0);
    const min = Number(next.min) || 0;
    const max = min + roundHalfUp(d * freq);
    return { ...next, min, max };
  }
  return next;
}

/** Set the rule's vendor. As in Odoo, a manual rule ordering less than that vendor's minimum is raised to it. */
export function selectOrderpointVendor(db, ruleId, supplierId, at = today()) {
  const next = write(db, 'stock.warehouse.orderpoint', ruleId, { supplier_id: supplierId });
  const op = read(next, 'stock.warehouse.orderpoint', ruleId);
  if (op.trigger !== 'manual') return next;
  const prod = read(next, 'product', op.product_id);
  const min = supplierMinQty(next, prod, read(next, 'product.supplierinfo', supplierId), stockUomId(next, prod));
  return effectiveToOrder(next, op, at) < min
    ? write(next, 'stock.warehouse.orderpoint', ruleId, { qty_to_order_manual: min })
    : next;
}

export function saveOrderpointInfo(db, ruleId, { min, max, basedOn, factor, demand }) {
  const key = effectiveBasedOn(basedOn);
  const vals = {
    product_min_qty: Number(min),
    product_max_qty: Number(max),
    min_max_based_on: key,
    min_max_based_on_factor: factor == null || factor === '' ? 100 : Number(factor),
    ...(key === 'custom' ? { daily_demand: Number(demand) || 0 } : {}),
  };
  return write(db, 'stock.warehouse.orderpoint', ruleId, vals);
}
