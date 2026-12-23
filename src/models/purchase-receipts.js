// Purchase receipts (Odoo purchase / purchase_stock): receipt status, the Receive button opening the receipts, manual received
// quantities for lines that no transfer receives, promised and arrival dates, late receipts, the warehouse the
// goods are delivered to, receipt reminder preferences and what cancelling an order does to the sale delivery
// that waited for it. Extends billcontrol.js's purchase.order, countrygroup.js's res.partner, warehouse.js's stock.picking
// and purchaseplus.js's product.supplierinfo (the last ones before it).
import { getActiveCompany, read, search, write } from '../orm.js';
import { productSupplyKind } from './product-routes.js';
import { addDays, today } from './common.js';
import { billControlModels } from './billcontrol.js';
import { countryGroupModels } from './countrygroup.js';
import { purchasePlusModels } from './purchaseplus.js';
import { warehouseModels } from './warehouse.js';
import { isShort, reservePicking } from './picking.js';
import { vendorLine } from './routes.js';
import { reversesFlow } from './return-chain.js';
import { stockUomId } from './uom.js';

const num = (v) => Number(v) || 0;
const OPEN = ['draft', 'waiting', 'ready'];
const productLine = (l) => !l.display_type;
const lines = (order) => (order.order_line ?? []).filter(productLine);

/** How a line's received quantity is known: goods from their receipts, anything else entered by hand. */
export const receivedMethod = (db, line) => (read(db, 'product', line.product_id)?.type === 'goods' ? 'stock_moves' : 'manual');

// Transfers by purchase order, built once per transfer array: the ORM never mutates a records array (writes copy it),
// so an index stays valid for its array, and a list of orders reads each order's transfers without a full scan.
const pickingIndex = new WeakMap();
/** Every transfer of the order: receipts, their routed steps, dropship transfers and returns. */
export const orderPickings = (db, order) => {
  const all = db?.records?.['stock.picking'] ?? [];
  let index = pickingIndex.get(all);
  if (!index) {
    index = new Map();
    for (const p of all) {
      if (p.purchase_id == null) continue;
      const bucket = index.get(p.purchase_id);
      if (bucket) bucket.push(p); else index.set(p.purchase_id, [p]);
    }
    pickingIndex.set(all, index);
  }
  return index.get(order.id) ?? [];
};

/**
 * Odoo's receipt status. With transfers it follows them (all done or cancelled → fully received, one done →
 * partially); an order without transfers (services, or every transfer cancelled) follows its line quantities.
 */
export function receiptStatus(order, db) {
  if (order.state !== 'purchase' || !lines(order).length) return null;
  const pickings = orderPickings(db, order);
  if (pickings.length && !pickings.every((p) => p.state === 'cancel')) {
    if (pickings.every((p) => ['done', 'cancel'].includes(p.state))) return 'full';
    return pickings.some((p) => p.state === 'done') ? 'partial' : 'pending';
  }
  if (lines(order).every((l) => num(l.qty_delivered) >= num(l.qty))) return 'full';
  return lines(order).some((l) => num(l.qty_delivered) > 0) ? 'partial' : 'pending';
}

/**
 * Odoo's is_late (purchase + purchase_stock _get_domain_is_late): the ORDER's expected arrival (its earliest line date)
 * has passed, ANY line still has quantity to receive, and the order has no transfer or one still open. Odoo
 * deliberately pairs the header date with any line's shortfall rather than judging line by line, so an order whose
 * early line arrived stays late while another line is outstanding; Mizan keeps that rule. A cancelled last backorder
 * leaves no open transfer, so the order is no longer late.
 */
export const isLate = (order, db) => order.state === 'purchase' && Boolean(order.date_planned) && order.date_planned < today()
  && lines(order).some((l) => num(l.qty_delivered) < num(l.qty))
  && (!orderPickings(db, order).length || orderPickings(db, order).some((p) => !['done', 'cancel'].includes(p.state)));

/** The completion date of the last validated receipt, a return of a vendor return included (goods sent back to the vendor do not count). */
export const effectiveDate = (order, db) => orderPickings(db, order).filter((p) => p.state === 'done' && !reversesFlow(db, p) && p.date_done)
  .map((p) => p.date_done).sort().at(-1) ?? null;

const earliest = (order) => lines(order).map((l) => l.date_planned).filter(Boolean).sort()[0] ?? null;

/** The warehouse a new order delivers to: its sale's warehouse, else the company's main one. */
function defaultWarehouse(db, vals) {
  const sale = vals.sale_id ? read(db, 'sale.order', vals.sale_id) : null;
  if (sale?.warehouse_id) return sale.warehouse_id;
  const company = vals.company_id ?? getActiveCompany() ?? 1;
  const eligible = (db.records['stock.warehouse'] ?? []).filter((w) => (w.company_id ?? 1) === company && w.active !== false);
  return (eligible.find((w) => w.code === 'WH') ?? eligible[0])?.id ?? null;
}

/** Odoo's is_shipped: the order has transfers and every one of them is done or cancelled. */
export const isShipped = (db, order) => {
  const pickings = orderPickings(db, order);
  return pickings.length > 0 && pickings.every((p) => ['done', 'cancel'].includes(p.state));
};

/**
 * Odoo's Receive (action_view_picking): shown on a confirmed order with transfers while one is not done or
 * cancelled; it opens the transfer, or the list of the order's transfers when there are several.
 */
export const canReceive = (db, order) => order.state === 'purchase' && orderPickings(db, order).length > 0 && !isShipped(db, order);
export function receiveTarget(db, order) {
  const pickings = orderPickings(db, order);
  return pickings.length === 1 ? `#/inventory/transfers/${pickings[0].id}` : `#/inventory/transfers?view=list&rel=purchase_id:${order.id}`;
}

/**
 * Odoo's line date_planned from the vendor line: the order date plus the vendor's lead days, when a vendor line matches.
 * Only the lead days are needed, so the vendor price is not converted (a missing exchange rate cannot block the edit).
 */
export function sellerDatePlanned(db, order, line) {
  if (!line?.product_id || line.display_type) return null;
  const date = order?.date_order || today();
  // Only the order company's vendor lines plan it (Odoo selects the seller with_company(order company)), so an
  // inter-company quote never takes the selling company's lead time.
  const companyId = order?.company_id ?? getActiveCompany() ?? 1;
  const seller = vendorLine(db, line.product_id, { partnerId: order?.partner_id, qty: num(line.qty), date, uomId: line.uom_id ?? stockUomId(db, read(db, 'product', line.product_id)), companyId, requisitionId: order?.requisition_id ?? null });
  return seller ? addDays(date, num(seller.delay)) : null;
}

/** Lines replanned from the vendor's lead days where a vendor line matches; the others keep their date (Odoo). */
const sellerPlanned = (db, order) => (order.order_line ?? []).map((l) => {
  const planned = productLine(l) ? sellerDatePlanned(db, order, l) : null;
  return planned ? { ...l, date_planned: planned } : l;
});

/**
 * Undated product lines (orders made or extended by procurement, not the line editor) are planned on the vendor's lead
 * days, as Odoo's stored line compute does when a line is created; dated lines keep their date.
 */
const planUndated = (db, order, orderLines) => (Array.isArray(orderLines) && orderLines.some((l) => productLine(l) && !l.date_planned)
  ? orderLines.map((l) => (productLine(l) && !l.date_planned ? sellerPlanned(db, { ...order, order_line: [l] })[0] : l))
  : orderLines);

/** The order's warehouse must exist, be active and belong to the order's company (Odoo's check_company). */
function warehouseError(db, r) {
  if (!r?.warehouse_id) return null;
  const wh = read(db, 'stock.warehouse', r.warehouse_id);
  if (!wh) return 'Select an existing warehouse';
  if (wh.active === false) return 'This warehouse is archived';
  return (wh.company_id ?? 1) !== (r.company_id ?? 1) ? 'Select a warehouse in the order company' : null;
}

/** Received quantities typed for the lines no transfer receives. */
function setReceived(db, r, values = {}) {
  const order_line = (r.order_line ?? []).map((l, i) => {
    if (!productLine(l) || receivedMethod(db, l) !== 'manual' || values[`line_${i}`] === undefined || values[`line_${i}`] === '') return l;
    const qty = Number(values[`line_${i}`]);
    if (!Number.isFinite(qty) || qty < 0) throw new Error('Received quantities cannot be negative');
    return { ...l, qty_delivered: qty, qty_received_manual: qty, qty_received_method: 'manual' };
  });
  return write(db, 'purchase.order', r.id, { order_line, receipt_done: lines({ order_line }).every((l) => num(l.qty_delivered) >= num(l.qty)) });
}

/**
 * A cancelled order that bought for a sale (buy on order) releases the sale's delivery moves that waited for it.
 * Lines set to propagate the cancellation cancel those moves; the others leave them to be served from stock
 * (Odoo's buy rule creates lines that do not propagate).
 */
export function propagateCancel(db, order) {
  if (!order.sale_id) return db;
  // A sale line another purchase still supplies keeps its delivery move as it is: Odoo only unlinks the cancelled
  // purchase line from a move created for several purchase lines (purchase_stock button_cancel), and the move's
  // cancellation propagates once every sibling incoming move is cancelled (stock.move _action_cancel siblings_states).
  // Supply is judged for the exact sale line, as Odoo links a delivery move to the purchase lines created for it: a
  // transfer move counts only through the purchase line it receives (its line index: so_line on receipts, po_line on
  // dropship transfers). An RFQ (supply still to come), an open transfer whose earlier steps were not cancelled (a step
  // after a cancelled one can never be validated here), or a done receipt keep the move; a confirmed order whose
  // transfers were all cancelled does not. A done receipt counts even after its goods went back to the vendor or out
  // to the customer: Odoo's sibling rule only asks whether the move is cancelled, and a done move never is.
  // That holds for lines that propagate the cancellation. Any other line is released to stock as soon as nothing more
  // is to come, because Odoo then asks whether every sibling is done or cancelled.
  const others = search(db, 'purchase.order').filter((o) => o.id !== order.id && o.sale_id === order.sale_id && o.state !== 'cancel');
  const forSaleLine = (x, l) => Boolean(x) && productLine(x) && x.so_line === l.so_line && x.product_id === l.product_id;
  const purchaseLineOf = (o, p, m) => {
    const ix = p.picking_type === 'dropship' ? m.po_line : m.so_line;
    if (Number.isInteger(ix)) return o.order_line?.[ix] ?? null;
    const same = lines(o).filter((x) => x.product_id === m.product_id);
    return same.length === 1 ? same[0] : null; // a move without its line index is only resolved when unambiguous
  };
  const carries = (o, p, l) => (p.move_ids ?? []).some((m) => forSaleLine(purchaseLineOf(o, p, m), l));
  // An open routed step supplies the sale line only while every earlier step is live AND still carries that line: a
  // later step keeps its placeholder moves for goods whose receipt backorder was cancelled, and those goods never come.
  const viable = (o, p, l) => {
    const seen = new Set();
    for (let prev = p.move_orig_picking_id; prev != null && !seen.has(prev);) {
      seen.add(prev);
      const step = read(db, 'stock.picking', prev);
      if (!step || step.state === 'cancel' || !carries(o, step, l)) return false;
      prev = step.move_orig_picking_id;
    }
    return true;
  };
  const supplies = (o, l) => o.state !== 'purchase' || orderPickings(db, o).some((p) => !p.return_of
    && ((p.state === 'done' && l.propagate_cancel === true) || (OPEN.includes(p.state) && viable(o, p, l))) && carries(o, p, l));
  const stillSupplied = (l) => others.some((o) => lines(o).some((x) => forSaleLine(x, l)) && supplies(o, l));
  const linked = lines(order).filter((l) => Number.isInteger(l.so_line) && !stillSupplied(l));
  if (!linked.length) return db;
  const lineOf = (m) => linked.find((l) => l.so_line === m.so_line && l.product_id === m.product_id);
  let next = db;
  for (const p of search(next, 'stock.picking').filter((x) => x.sale_id === order.sale_id && !x.return_of && OPEN.includes(x.state))) {
    const waits = (m) => lineOf(m) && (m.procurement_route ?? productSupplyKind(next, read(next, 'product', m.product_id) ?? {})) === 'mto_buy';
    if (!(p.move_ids ?? []).some(waits)) continue;
    const kept = p.move_ids.filter((m) => !(waits(m) && lineOf(m).propagate_cancel === true))
      .map((m) => (waits(m) ? { ...m, procurement_route: 'stock' } : m));
    next = write(next, 'stock.picking', p.id, kept.length ? { move_ids: kept } : { state: 'cancel' });
    if (kept.length && (p.state !== 'ready' || isShort(p)) && !p.move_orig_picking_id) next = reservePicking(next, read(next, 'stock.picking', p.id));
  }
  return next;
}

const RECEIPT_STATUS = [['pending', 'Not Received'], ['partial', 'Partially Received'], ['full', 'Fully Received']];
const reminderHidden = (_r, db) => db?.settings?.group_send_reminder === false;

export const purchaseReceiptModels = {
  // Vendor pricelist lines belong to a company (Odoo's product.supplierinfo company_id, default the current company), so a
  // buyer's line plans and prices their own company's quotes; an empty company shares the line. Extends purchaseplus.js.
  get 'product.supplierinfo'() {
    const info = purchasePlusModels['product.supplierinfo'];
    return {
      ...info,
      fields: { ...info.fields, company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, optional: 'hide', placeholder: 'Visible to all' } },
      createDefaults: (db, vals) => ({
        ...info.createDefaults?.(db, vals),
        ...(vals.company_id === undefined ? { company_id: getActiveCompany() ?? db.settings?.current_company_id ?? 1 } : {}),
      }),
      list: [...info.list, 'company_id'],
      form: { ...info.form, groups: [...info.form.groups.slice(0, -1), [...info.form.groups.at(-1), 'company_id']] },
    };
  },

  // Odoo's stock.picking _set_scheduled_date (the inverse of Scheduled Date): a date set on an open transfer becomes the
  // date of its moves, so a backorder made after a reschedule takes the new date rather than the purchase line's.
  // Purchase moves keep their own line dates only until the transfer itself is rescheduled. Extends warehouse.js.
  // The date set is also kept as manual_scheduled_date, so a move that later enters the step (a received lot the step
  // does not list) is due on it too. A write that names manual_scheduled_date itself is the internal rollup of the
  // date from the moves (Odoo's _compute_scheduled_date, see validateWarehousePicking), not a reschedule.
  get 'stock.picking'() {
    const picking = warehouseModels['stock.picking'];
    return {
      ...picking,
      fields: { ...picking.fields, manual_scheduled_date: { type: 'date', label: 'Rescheduled Date', hidden: true, readonly: true, copy: false } },
      prepareWrite: (db, vals, before) => {
        const own = picking.prepareWrite?.(db, vals, before) ?? { db, vals };
        const v = own.vals ?? vals;
        if (!before || !OPEN.includes(before.state) || !v?.scheduled_date || v.scheduled_date === before.scheduled_date) return own;
        if (Object.hasOwn(v, 'manual_scheduled_date')) return own;
        const moves = v.move_ids ?? before.move_ids ?? [];
        return { ...own, vals: { ...v, manual_scheduled_date: v.scheduled_date, move_ids: moves.map((m) => (m.date ? { ...m, date: v.scheduled_date } : m)) } };
      },
    };
  },

  get 'res.partner'() {
    const partner = countryGroupModels['res.partner'];
    const tabs = partner.form.tabs.map((tab) => (tab.label !== 'Sales & Purchase' ? tab : {
      ...tab, groups: tab.groups.map((g) => (g.title === 'Purchase' ? { ...g, fields: [...g.fields, 'receipt_reminder_email', 'reminder_date_before_receipt'] } : g)),
    }));
    return {
      ...partner,
      fields: {
        ...partner.fields,
        receipt_reminder_email: { type: 'boolean', label: 'Receipt Reminder', hideWhen: reminderHidden, help: 'Remind the vendor a number of days before the expected receipt date, asking them to confirm the exact date.' },
        reminder_date_before_receipt: { type: 'integer', label: 'Days Before Receipt', hideWhen: (r, db) => reminderHidden(r, db) || !r.receipt_reminder_email, help: 'Number of days before the promised receipt date to send the reminder' },
      },
      form: { ...partner.form, tabs },
    };
  },

  get 'purchase.order'() {
    const purchase = billControlModels['purchase.order'];
    const orderLine = purchase.fields.order_line;
    const base = (label) => purchase.form.buttons.find((b) => b.label === label);
    return {
      ...purchase,
      fields: {
        ...purchase.fields,
        date_planned: { ...purchase.fields.date_planned, help: 'Expected delivery date of goods by the vendor based on the latest information' },
        date_promised: { type: 'date', label: 'Promised Date', copy: false, readonly: (r) => r.state !== 'purchase', hideWhen: (r) => !['purchase', 'cancel'].includes(r.state), help: 'Date promised by the vendor for at least 1 or more products to be delivered by.' },
        effective_date: { type: 'date', label: 'Arrival', readonly: true, compute: (r, db) => effectiveDate(r, db), hideWhen: (r, db) => !effectiveDate(r, db), help: 'Completion date of the last receipt order.' },
        receipt_status: { type: 'selection', label: 'Receipt Status', options: RECEIPT_STATUS, compute: (r, db) => receiptStatus(r, db), hideWhen: (r) => r.state !== 'purchase' },
        is_late: { type: 'boolean', label: 'Is Late', hidden: true, compute: (r, db) => isLate(r, db) },
        warehouse_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Deliver To', domain: (w, r) => w.active !== false && (w.company_id ?? 1) === (r?.company_id ?? 1), help: 'This will determine operation type of incoming shipment' },
        dropship_partner_id: { ...purchase.fields.dropship_partner_id, readonly: false, help: 'Put an address if you want to deliver directly from the vendor to the customer. Otherwise, keep empty to deliver to your own company.' },
        receipt_reminder_email: { type: 'boolean', label: 'Receipt Reminder', hideWhen: (r, db) => reminderHidden(r, db) || Boolean(effectiveDate(r, db)) },
        reminder_date_before_receipt: { type: 'integer', label: 'Days Before Receipt', hideWhen: (r, db) => reminderHidden(r, db) || !r.receipt_reminder_email || Boolean(effectiveDate(r, db)) },
        order_line: {
          ...orderLine,
          newLine: (record, db) => ({ ...orderLine.newLine?.(record, db), date_planned: record?.date_planned ?? addDays(today(), 7), propagate_cancel: true }),
          // Picking a product, quantity or unit that a vendor line prices plans the line for the order date plus the
          // vendor's lead days (Odoo's _get_date_planned); otherwise the line keeps its date.
          onchange: (line, key, db, record, opts) => {
            const next = orderLine.onchange ? orderLine.onchange(line, key, db, record, opts) : line;
            if (!['product_id', 'qty', 'uom_id'].includes(key) || !next?.product_id || next.display_type) return next;
            const planned = sellerDatePlanned(db, record, next);
            return planned ? { ...next, date_planned: planned } : next;
          },
          fields: {
            ...orderLine.fields,
            date_planned: { type: 'date', label: 'Expected Arrival', optional: 'hide', help: "Delivery date expected from vendor. This date respectively defaults to vendor pricelist lead time then today's date." },
            date_promised: { type: 'date', label: 'Promised Date', readonly: true, optional: 'hide', help: 'Delivery Date promised by the vendor. If the vendor delivers products after this date, their On-Time rate will be negatively impacted.' },
            qty_received_method: { type: 'selection', label: 'Received Qty Method', readonly: true, hidden: true, options: [['manual', 'Manual'], ['stock_moves', 'Stock Moves']] },
            qty_received_manual: { type: 'float', label: 'Manual Received Qty', readonly: true, hidden: true },
            propagate_cancel: { type: 'boolean', label: 'Propagate cancellation', optional: 'hide' },
          },
        },
      },
      createDefaults: (db, vals) => {
        const own = purchase.createDefaults?.(db, vals) ?? {};
        const partner = vals.partner_id ? read(db, 'res.partner', vals.partner_id) : null;
        return {
          ...own,
          ...(vals.warehouse_id === undefined && !vals.dropship_partner_id ? { warehouse_id: defaultWarehouse(db, vals) } : {}),
          ...(vals.receipt_reminder_email === undefined && partner ? { receipt_reminder_email: Boolean(partner.receipt_reminder_email), reminder_date_before_receipt: partner.reminder_date_before_receipt ?? 1 } : {}),
        };
      },
      // Undated product lines are planned on create (planUndated); the order expects its earliest line.
      prepareCreate: (db, vals) => {
        const own = purchase.prepareCreate?.(db, vals);
        const v0 = own?.vals ?? vals;
        const order_line = planUndated(db, { ...v0, date_order: v0.date_order || today() }, v0.order_line);
        const v = order_line !== v0.order_line ? { ...v0, order_line } : v0;
        const first = Array.isArray(v.order_line) ? earliest(v) : null;
        return first ? { db: own?.db ?? db, vals: { ...v, date_planned: first } } : (v !== v0 ? { db: own?.db ?? db, vals: v } : own);
      },
      // Lines appended to an RFQ without the line editor (replenishment extending its open quote) are planned the
      // same way; the order_line onchange then moves the expected arrival to the earliest line.
      prepareWrite: (db, vals, before) => {
        const own = purchase.prepareWrite?.(db, vals, before) ?? { db, vals };
        const v = own.vals ?? vals;
        if (!before || !['draft', 'sent'].includes(before.state) || !Array.isArray(v?.order_line)) return own;
        const merged = { ...before, ...v, date_order: v.date_order ?? before.date_order ?? today() };
        const order_line = planUndated(own.db ?? db, merged, v.order_line);
        return order_line === v.order_line ? own : { ...own, vals: { ...v, order_line } };
      },
      guard: (db, before, after, ctx, vals) => purchase.guard?.(db, before, after, ctx, vals)
        // A newly chosen warehouse, or a company change, is checked; dropship orders may have none.
        ?? (!before || before.warehouse_id !== after.warehouse_id || before.company_id !== after.company_id ? warehouseError(db, after) : null),
      // Also runs for programmatic writes: dates follow each other only while the order is an RFQ.
      onchange: (r, key, db, opts) => {
        const own = purchase.onchange?.(r, key, db, opts) ?? {};
        const merged = { ...r, ...own };
        const rfq = ['draft', 'sent'].includes(r.state);
        if (key === 'date_planned' && rfq && r.date_planned) return { ...own, order_line: (merged.order_line ?? []).map((l) => (productLine(l) ? { ...l, date_planned: r.date_planned } : l)) };
        if (key === 'order_line' && rfq && earliest(merged)) return { ...own, date_planned: earliest(merged) };
        // Odoo's _onchange_date_promised: a new promise on the order is the promise of every product line.
        if (key === 'date_promised' && r.state === 'purchase' && r.date_promised) return { ...own, order_line: (merged.order_line ?? []).map((l) => (productLine(l) ? { ...l, date_promised: r.date_promised } : l)) };
        if (key === 'partner_id' && (!opts?.previous || opts.previous.partner_id !== r.partner_id)) {
          const partner = read(db, 'res.partner', r.partner_id);
          const reminder = { receipt_reminder_email: Boolean(partner?.receipt_reminder_email), reminder_date_before_receipt: partner?.reminder_date_before_receipt ?? 1 };
          if (!rfq) return { ...own, ...reminder };
          // Odoo's line date compute depends on the vendor: lines the new vendor's pricelist covers are replanned on its
          // lead days, the others keep their date (an unmatched vendor leaves dates as they were, as in Odoo). The order
          // deadline is not a dependency of that compute, so changing date_order alone replans nothing (Odoo too).
          const order_line = sellerPlanned(db, merged);
          return { ...own, ...reminder, order_line, ...(earliest({ order_line }) ? { date_planned: earliest({ order_line }) } : {}) };
        }
        if (key === 'company_id' && merged.warehouse_id && warehouseError(db, merged)) {
          // Odoo's _onchange_company_id: a warehouse of another company gives way to the new company's default one.
          return { ...own, warehouse_id: defaultWarehouse(db, { company_id: merged.company_id ?? 1 }) };
        }
        return own;
      },
      onWrite: (db, after, before, vals) => {
        let next = purchase.onWrite?.(db, after, before, vals) ?? db;
        const order = read(next, 'purchase.order', after.id);
        if (before?.state !== 'purchase' && order.state === 'purchase') {
          // On confirmation the vendor's promise starts as the planned date, and each line records how it is received.
          const order_line = (order.order_line ?? []).map((l) => (productLine(l) ? { ...l, date_promised: l.date_promised ?? l.date_planned ?? order.date_planned, qty_received_method: receivedMethod(next, l) } : l));
          next = write(next, 'purchase.order', order.id, { order_line, date_promised: order.date_promised ?? earliest({ order_line }) ?? order.date_planned ?? null });
        } else if (before?.state === 'purchase' && order.state === 'purchase' && order.date_planned && order.date_planned !== before.date_planned) {
          // A new expected arrival moves the open receipts and their moves (Odoo sets every line to the order date).
          next = orderPickings(next, order).filter((p) => OPEN.includes(p.state) && !p.return_of)
            .reduce((acc, p) => write(acc, 'stock.picking', p.id, { scheduled_date: order.date_planned, move_ids: (p.move_ids ?? []).map((m) => (m.date ? { ...m, date: order.date_planned } : m)) }), next);
        }
        if (before && before.state !== 'cancel' && order.state === 'cancel') next = propagateCancel(next, order);
        return next;
      },
      filters: [...purchase.filters, [{ id: 'late_receipt', label: 'Late Receipts', fn: (r, db) => isLate(r, db) }]],
      groupBys: [...(purchase.groupBys ?? []), 'warehouse_id'],
      form: {
        ...purchase.form,
        // The expected arrival, the vendor's promise and the reminder stay editable on a confirmed order.
        unlockedFields: (r, db) => [
          ...(typeof purchase.form.unlockedFields === 'function' ? purchase.form.unlockedFields(r, db) ?? [] : purchase.form.unlockedFields ?? []),
          ...(r.state === 'purchase' ? ['date_planned', 'date_promised', 'receipt_reminder_email', 'reminder_date_before_receipt'] : []),
        ],
        groups: [
          [...purchase.form.groups[0], 'warehouse_id'],
          [...purchase.form.groups[1].flatMap((f) => (f === 'date_planned' ? ['date_planned', 'date_promised', 'effective_date', 'receipt_status', 'receipt_reminder_email', 'reminder_date_before_receipt'] : [f]))],
          ...purchase.form.groups.slice(2),
        ],
        buttons: [
          // Confirmation (sales.js) schedules the transfers on the expected arrival, also for a chosen tender quotation.
          ...purchase.form.buttons.flatMap((b) => (b !== base('Create Bill') ? [b] : [
            { label: 'Receive', primary: true, when: (r, db) => canReceive(db, r), run: (db, r) => ({ db, go: receiveTarget(db, r) }) },
            // Lines no transfer receives (services) take their received quantity here; Odoo edits the Received cell inline.
            {
              label: 'Received Quantities', when: (r, db) => r.state === 'purchase' && lines(r).some((l) => receivedMethod(db, l) === 'manual'),
              wizard: (db, r) => ({ title: 'Received Quantities', fields: (r.order_line ?? []).flatMap((l, i) => (productLine(l) && receivedMethod(db, l) === 'manual'
                ? [{ name: `line_${i}`, type: 'float', label: l.name || read(db, 'product', l.product_id)?.name || `#${i + 1}`, default: num(l.qty_delivered) }] : [])) }),
              run: (db, r, values) => ({ db: setReceived(db, r, values) }),
            },
            b,
          ])),
        ],
      },
    };
  },
};
