// Product form "Replenish" window (Odoo's product.replenish): one manual procurement through the reordering-rule
// code paths. Measured on Odoo 20 in rea_tmp/odoo-ref/replenish-window.md (R1-R5).
import { read, search } from '../orm.js';
import { addDays, today } from './common.js';
import { buyOrderpointOrder } from './orderpoint-buy.js';
import { effectiveSupplierForRule } from './orderpoint-forecast.js';
import { defaultOrderpointRoute, effectiveResupplyRoute, isResupplyRouteFor, resupplyOrderpoint } from './orderpoint-resupply.js';
import { manufactureOrderpoint } from './orderpoint.js';
import { productQuantities } from './stock-forecast-report.js';

export const MANUAL_ORIGIN = 'Manual Replenishment';

const companyOf = (db) => db.settings?.current_company_id ?? 1;
const companyWarehouses = (db, companyId) => search(db, 'stock.warehouse').filter((w) => (w.company_id ?? 1) === companyId);
const hasBom = (db, prod) => search(db, 'mrp.bom').some((b) => b.product_id === prod.id);

/** Resupply routes that bring `prod` into warehouse `whId`, as `resupply:<route id>` choices: the ones confirming can use. */
const resupplyChoices = (db, whId) => search(db, 'stock.route')
  .filter((r) => isResupplyRouteFor(db, r, whId))
  .map((r) => [`resupply:${r.id}`, r.name]);

/** Route choices: empty (the warehouse's rules decide), Buy, Manufacture with a bill of materials, resupply routes. */
export function replenishRouteOptions(db, prod, whId) {
  return [['', ''], ['buy', 'Buy'], ...(hasBom(db, prod) ? [['manufacture', 'Manufacture']] : []), ...resupplyChoices(db, whId)];
}

/** The rule-like object the reordering-rule code orders from; a chosen vendor gets the order (procurement_partner). */
function ruleFor(db, prod, vals) {
  const companyId = companyOf(db);
  const [kind, routeId] = String(vals.route || '').split(':');
  const base = { id: null, name: MANUAL_ORIGIN, origin: MANUAL_ORIGIN, product_id: prod.id, company_id: companyId, warehouse_id: vals.warehouse_id ?? null };
  const route_id = kind === 'resupply' ? 'resupply' : kind || defaultOrderpointRoute(db, base, prod);
  return { ...base, route_id, resupply_route_id: kind === 'resupply' ? Number(routeId) : null, supplier_id: null, procurement_partner_id: vals.vendor_id || null };
}

/** What the chosen route does: 'buy', 'manufacture' or 'resupply'. */
const routeKind = (db, op, prod) => (op.route_id === 'resupply' || effectiveResupplyRoute(db, op, prod) ? 'resupply' : op.route_id);

const forecastOf = (db, prod, whId) => productQuantities(db, prod.id, { companyId: companyOf(db), warehouseId: whId }).forecasted;

/**
 * Scheduled date: for a purchase, today plus the vendor line's lead time and the company's days to purchase (Odoo's
 * purchase_stock product.replenish _get_date_planned; the line is found as the order finds it, below its minimum too),
 * else today.
 */
function plannedDate(db, prod, op, qty) {
  if (routeKind(db, op, prod) !== 'buy') return today();
  const { seller } = effectiveSupplierForRule(db, op, prod, qty);
  if (!seller) return today();
  return addDays(today(), (Number(seller.delay) || 0) + (Number(read(db, 'res.company', op.company_id)?.days_to_purchase) || 0));
}

/** Values that follow the warehouse and the route: forecast, default quantity, vendor and date. */
function derived(db, prod, vals, { keepQty = true } = {}) {
  const forecast = forecastOf(db, prod, vals.warehouse_id ?? null);
  const quantity = keepQty && vals.quantity != null ? vals.quantity : (forecast < 0 ? -forecast : 1);
  const op = ruleFor(db, prod, { ...vals, vendor_id: null });
  const isBuy = routeKind(db, op, prod) === 'buy';
  const vendor_id = isBuy ? (vals.vendor_id ?? effectiveSupplierForRule(db, op, prod, quantity).partnerId ?? null) : null;
  return { forecast, quantity, vendor_id, date_planned: plannedDate(db, prod, ruleFor(db, prod, { ...vals, vendor_id }), quantity) };
}

export function replenishWizardSpec(db, prod) {
  const whs = companyWarehouses(db, companyOf(db));
  const start = { warehouse_id: whs[0]?.id ?? null, route: '' };
  const first = { ...start, ...derived(db, prod, start, { keepQty: false }) };
  const vendorIds = new Set([prod.vendor_id, ...search(db, 'product.supplierinfo').filter((s) => s.product_id === prod.id).map((s) => s.partner_id)].filter(Boolean));
  return {
    title: 'Product Replenish',
    confirmLabel: 'Confirm',
    fields: [
      { name: 'quantity', type: 'float', label: 'Quantity', required: true, default: first.quantity },
      { name: 'date_planned', type: 'date', label: 'Scheduled Date', default: first.date_planned },
      { name: 'warehouse_id', type: 'many2one', relation: 'stock.warehouse', label: 'Warehouse', required: true, default: start.warehouse_id, domain: (w) => (w.company_id ?? 1) === companyOf(db), invisible: () => whs.length < 2 },
      { name: 'route', type: 'selection', label: 'Preferred Route', default: '', options: (d, v) => replenishRouteOptions(d, prod, v?.warehouse_id ?? null) },
      { name: 'vendor_id', type: 'many2one', relation: 'res.partner', label: 'Vendor', default: first.vendor_id, domain: (p) => vendorIds.has(p.id), invisible: (v) => routeKind(db, ruleFor(db, prod, v ?? {}), prod) !== 'buy' },
      { name: 'forecast', type: 'float', label: 'Forecasted Quantity', readonly: true, default: first.forecast },
    ],
    onchange: (vals, changed, d = db) => {
      if (changed !== 'warehouse_id' && changed !== 'route' && changed !== 'vendor_id') return {};
      const next = derived(d, prod, changed === 'vendor_id' ? vals : { ...vals, vendor_id: null });
      return { forecast: next.forecast, vendor_id: next.vendor_id, date_planned: next.date_planned };
    },
  };
}

function replenishError(db, prod, vals) {
  if (prod.type !== 'goods') return 'Only goods can be replenished';
  if (!(Number(vals.quantity) > 0)) return 'The quantity to replenish must be greater than zero';
  const wh = read(db, 'stock.warehouse', vals.warehouse_id);
  if (!wh || (wh.company_id ?? 1) !== companyOf(db)) return 'Choose a warehouse of the current company';
  return null;
}

const newIds = (before, after, model) => {
  const known = new Set((before.records[model] ?? []).map((r) => r.id));
  return (after.records[model] ?? []).filter((r) => !known.has(r.id)).map((r) => r.id);
};

/** Make the procurement and open the made or changed document. */
export function runReplenish(db, prod, vals) {
  const error = replenishError(db, prod, vals);
  if (error) throw new Error(error);
  const qty = Number(vals.quantity);
  const op = ruleFor(db, prod, vals);
  const kind = routeKind(db, op, prod);
  if (kind === 'resupply') {
    const next = resupplyOrderpoint(db, op, effectiveResupplyRoute(db, op, prod), qty, vals.date_planned || today());
    return { db: next, go: `#/inventory/transfers/${newIds(db, next, 'stock.picking')[0]}` };
  }
  if (kind === 'manufacture') {
    const made = manufactureOrderpoint(db, op, prod, qty, { date: vals.date_planned || null });
    return { db: made.db, go: `#/manufacturing/orders/${made.id}` };
  }
  // line_date dates a new RFQ line only; a repeat run merges into the existing draft line and
  // keeps its date, as Odoo 20's `_run_buy` / `_update_purchase_order_line` do (see orderpoint-buy.js).
  const { db: next, orderId } = buyOrderpointOrder(db, { ...op, line_date: vals.date_planned || null }, prod, qty);
  if (!orderId) throw new Error(`There is no vendor to buy ${prod.name} from: add one on the product's Purchase tab`);
  return { db: next, go: `#/purchase/rfq/${orderId}` };
}

/** Adds the Replenish button to the product form. */
export function extendProductForReplenish(base) {
  return {
    ...base,
    form: {
      ...base.form,
      buttons: [
        ...(base.form.buttons ?? []),
        {
          label: 'Replenish',
          app: 'inventory',
          when: (r) => Boolean(r?.id) && r.type === 'goods',
          wizard: (db, r) => replenishWizardSpec(db, r),
          run: (db, r, vals) => runReplenish(db, r, vals),
        },
      ],
    },
  };
}
