// The delivery side of a sales order (Odoo sale_stock sale.order): Delivery Status, Effective Date, the Warehouse and the
// transfer's tracking link.
import { getActiveCompany, read } from '../orm.js';
import { reversesFlow, toCustomer } from './return-chain.js';
import { mainWarehouse } from './stock-location.js';
import { isSectionOrNote } from './taxes.js';

const EPS = 1e-6;
const DELIVERY_STATUS = [['pending', 'Not Delivered'], ['started', 'Started'], ['partial', 'Partially Delivered'], ['full', 'Fully Delivered'], ['cancel', 'Cancelled']];

const pickingsOf = (db, order) => (order?.id == null ? [] : (db.records['stock.picking'] ?? []).filter((p) => p.sale_id === order.id));

/** Lines whose delivered quantity comes from stock moves (Odoo qty_delivered_method `stock_move`). */
const movesStock = (db, l) => !isSectionOrNote(l) && !l.is_downpayment && !l.expense_id && read(db, 'product', l.product_id)?.type === 'goods';

/**
 * Odoo 20 sale_stock _compute_delivery_status: null without transfers; cancelled when every transfer is and nothing was
 * delivered; full when no transfer is open and each line has its ordered quantity; else by what was done so far.
 */
export function deliveryStatus(order, db) {
  const pickings = pickingsOf(db, order);
  if (!pickings.length) return null;
  const lines = (order.order_line ?? []).filter((l) => movesStock(db, l));
  const delivered = (l) => Number(l.qty_delivered) || 0;
  const none = lines.every((l) => Math.abs(delivered(l)) <= EPS);
  if (none && pickings.every((p) => p.state === 'cancel')) return 'cancel';
  if (pickings.every((p) => ['done', 'cancel'].includes(p.state)) && lines.every((l) => delivered(l) >= (Number(l.qty) || 0) - EPS)) return 'full';
  if (!pickings.some((p) => p.state === 'done')) return 'pending';
  return none ? 'started' : 'partial';
}

/** Whether a transfer hands goods to the customer; a resupply leg into transit or stock does not. */
function reachesCustomer(db, p) {
  if (!toCustomer(db, p) && !(p.picking_type === 'dropship' && !reversesFlow(db, p))) return false;
  const usage = p.location_dest_id ? read(db, 'stock.location', p.location_dest_id)?.usage : null;
  return !['internal', 'transit'].includes(usage);
}

/** Odoo effective_date: the day the first delivery to the customer was done. */
export const effectiveDate = (order, db) => pickingsOf(db, order)
  .filter((p) => p.state === 'done' && p.date_done && reachesCustomer(db, p))
  .map((p) => p.date_done).sort()[0] ?? null;

const defaultWarehouseId = (db, companyId) => (db ? mainWarehouse(db, companyId ?? getActiveCompany() ?? 1)?.id ?? null : null);
const open = (order) => ['draft', 'sent'].includes(order.state ?? 'draft');

/** The warehouse is the order company's, chosen while the order is a quotation (deliveries ship from it). */
function warehouseError(db, before, r) {
  const id = r.warehouse_id ?? null;
  const same = Boolean(before) && (before.warehouse_id ?? null) === id;
  const confirmed = Boolean(before) && !open(before);
  if (confirmed && !same) return 'The warehouse of a confirmed order cannot be changed';
  // An unchanged choice is checked again only when the company changes or the order is being confirmed.
  if (id == null || (same && (before.company_id ?? 1) === (r.company_id ?? 1) && (confirmed || open(r)))) return null;
  const warehouse = read(db, 'stock.warehouse', id);
  return warehouse && warehouse.active !== false && (warehouse.company_id ?? 1) === (r.company_id ?? 1) ? null : 'Select a warehouse in the order company';
}

const insertAfter = (list, name, items) => {
  const at = list.indexOf(name);
  return at >= 0 ? [...list.slice(0, at + 1), ...items, ...list.slice(at + 1)] : [...list, ...items];
};

/** The carrier's tracking page for a transfer's reference (Odoo carrier_tracking_url), http and https links only. */
export function trackingUrl(db, picking) {
  const template = read(db, 'delivery.carrier', picking?.carrier_id)?.tracking_url;
  const ref = picking?.carrier_tracking_ref?.trim();
  if (!template || !ref) return null;
  try {
    const url = new URL(template.replaceAll('{ref}', encodeURIComponent(ref)));
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export const extendPickingForTracking = (base) => ({
  ...base,
  form: {
    ...base.form,
    buttons: [...base.form.buttons, {
      label: 'Tracking', when: (r, db) => Boolean(db && trackingUrl(db, r)),
      run: (db, r) => { window.open(trackingUrl(db, r), '_blank', 'noopener,noreferrer'); return { db }; },
    }],
  },
});

export function extendSaleOrderForDelivery(base) {
  const [left = [], right = [], ...rest] = base.form.groups;
  const other = base.form.tabs.find((tab) => tab.label === 'Other Info') ?? { label: 'Other Info', fields: [] };
  const [lines, ...tabs] = base.form.tabs.filter((tab) => tab !== other);
  return {
    ...base,
    createDefaults: (db, vals) => ({ ...base.createDefaults?.(db, vals), warehouse_id: defaultWarehouseId(db, vals?.company_id) }),
    // A form, the shop or the API may send no warehouse: the company's main one.
    prepareCreate: (db, vals) => {
      const own = base.prepareCreate?.(db, vals) ?? { db, vals };
      const id = own.vals.warehouse_id ?? defaultWarehouseId(own.db, own.vals.company_id);
      return id == null ? own : { db: own.db, vals: { ...own.vals, warehouse_id: id } };
    },
    onchange: (r, key, db) => ({ ...base.onchange?.(r, key, db), ...(key === 'company_id' ? { warehouse_id: defaultWarehouseId(db, r.company_id) } : {}) }),
    guard: (db, before, r, ...more) => base.guard?.(db, before, r, ...more) ?? warehouseError(db, before, r),
    fields: {
      ...base.fields,
      delivery_status: { type: 'selection', label: 'Delivery Status', readonly: true, options: DELIVERY_STATUS, compute: deliveryStatus, hideWhen: (r, db) => !deliveryStatus(r, db), badge: { pending: 'info', started: 'info', partial: 'warning', full: 'success', cancel: 'danger' } },
      effective_date: { type: 'date', label: 'Effective Date', readonly: true, compute: effectiveDate, hideWhen: (r, db) => !effectiveDate(r, db), help: 'Completion date of the first delivery order.' },
    },
    // Hidden until chosen in the list's column menu (Odoo's optional columns).
    optionalList: [...(base.optionalList ?? []), 'delivery_status', 'effective_date', 'commitment_date', 'validity_date', 'client_order_ref', 'amount_untaxed', 'amount_tax'],
    form: {
      ...base.form,
      // Purchase orders this order raised (buy on order, dropship), as Odoo's Purchase smart button.
      smart: [...base.form.smart, { label: 'Purchase', model: 'purchase.order', field: 'sale_id', target: 'purchase/rfq', app: 'purchase', when: (r, db) => (db.records['purchase.order'] ?? []).some((p) => r.id != null && p.sale_id === r.id) }],
      groups: [left, insertAfter(right, 'expected_date', ['effective_date', 'delivery_status']), ...rest],
      tabs: [lines, { ...other, fields: [...other.fields, 'warehouse_id'] }, ...tabs],
    },
  };
}
