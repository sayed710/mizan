// Purchase receipts (Odoo purchase / purchase_stock): receipt status, the Receive button opening the receipts, manual received
// quantities for lines that no transfer receives, promised and arrival dates, late receipts, the warehouse the
// goods are delivered to, receipt reminder preferences and what cancelling an order does to the sale delivery
// that waited for it. Extends billcontrol.js's purchase.order and crm.js's res.partner.
import { getActiveCompany, read, search, write } from '../orm.js';
import { addDays, today } from './common.js';
import { billControlModels } from './billcontrol.js';
import { crmModels } from './crm.js';
import { reservePicking } from './picking.js';
import { vendorPrice } from './routes.js';

const num = (v) => Number(v) || 0;
const OPEN = ['draft', 'waiting', 'ready'];
const productLine = (l) => !l.display_type;
const lines = (order) => (order.order_line ?? []).filter(productLine);

/** How a line's received quantity is known: goods from their receipts, anything else entered by hand. */
export const receivedMethod = (db, line) => (read(db, 'product', line.product_id)?.type === 'goods' ? 'stock_moves' : 'manual');

/** Every transfer of the order: receipts, their routed steps, dropship transfers and returns. */
export const orderPickings = (db, order) => (db?.records?.['stock.picking'] ?? []).filter((p) => p.purchase_id === order.id);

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

/** Expected arrival passed while something is still to receive. */
export const isLate = (order) => order.state === 'purchase' && Boolean(order.date_planned) && order.date_planned < today()
  && lines(order).some((l) => num(l.qty_delivered) < num(l.qty));

/** The completion date of the last validated receipt (returns to the vendor do not count). */
export const effectiveDate = (order, db) => orderPickings(db, order).filter((p) => p.state === 'done' && !p.return_of && p.date_done)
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

/** Odoo's line date_planned from the vendor line: the order date plus the vendor's lead days, when a vendor line matches. */
export function sellerDatePlanned(db, order, line) {
  if (!line?.product_id || line.display_type) return null;
  const date = order?.date_order || today();
  const seller = vendorPrice(db, line.product_id, { partnerId: order?.partner_id, qty: num(line.qty), date, currencyId: order?.currency_id ?? null, companyId: order?.company_id ?? null, uomId: line.uom_id ?? null });
  return seller ? addDays(date, num(seller.delay)) : null;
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
  const linked = lines(order).filter((l) => Number.isInteger(l.so_line));
  if (!linked.length) return db;
  const lineOf = (m) => linked.find((l) => l.so_line === m.so_line && l.product_id === m.product_id);
  let next = db;
  for (const p of search(next, 'stock.picking').filter((x) => x.sale_id === order.sale_id && !x.return_of && OPEN.includes(x.state))) {
    const waits = (m) => lineOf(m) && (m.procurement_route ?? read(next, 'product', m.product_id)?.route) === 'mto_buy';
    if (!(p.move_ids ?? []).some(waits)) continue;
    const kept = p.move_ids.filter((m) => !(waits(m) && lineOf(m).propagate_cancel === true))
      .map((m) => (waits(m) ? { ...m, procurement_route: 'stock' } : m));
    next = write(next, 'stock.picking', p.id, kept.length ? { move_ids: kept } : { state: 'cancel' });
    if (kept.length && p.state !== 'ready' && !p.move_orig_picking_id) next = reservePicking(next, read(next, 'stock.picking', p.id));
  }
  return next;
}

const RECEIPT_STATUS = [['pending', 'Not Received'], ['partial', 'Partially Received'], ['full', 'Fully Received']];
const reminderHidden = (_r, db) => db?.settings?.group_send_reminder === false;

export const purchaseReceiptModels = {
  get 'res.partner'() {
    const partner = crmModels['res.partner'];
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
        is_late: { type: 'boolean', label: 'Is Late', hidden: true, compute: (r) => isLate(r) },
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
      // The order expects its earliest line (lines without their own date follow the order's).
      prepareCreate: (db, vals) => {
        const own = purchase.prepareCreate?.(db, vals);
        const v = own?.vals ?? vals;
        const first = Array.isArray(v.order_line) ? earliest(v) : null;
        return first ? { db: own?.db ?? db, vals: { ...v, date_planned: first } } : own;
      },
      // Also runs for programmatic writes: dates follow each other only while the order is an RFQ.
      onchange: (r, key, db, opts) => {
        const own = purchase.onchange?.(r, key, db, opts) ?? {};
        const merged = { ...r, ...own };
        const rfq = ['draft', 'sent'].includes(r.state);
        if (key === 'date_planned' && rfq && r.date_planned) return { ...own, order_line: (merged.order_line ?? []).map((l) => (productLine(l) ? { ...l, date_planned: r.date_planned } : l)) };
        if (key === 'order_line' && rfq && earliest(merged)) return { ...own, date_planned: earliest(merged) };
        if (key === 'partner_id' && (!opts?.previous || opts.previous.partner_id !== r.partner_id)) {
          const partner = read(db, 'res.partner', r.partner_id);
          return { ...own, receipt_reminder_email: Boolean(partner?.receipt_reminder_email), reminder_date_before_receipt: partner?.reminder_date_before_receipt ?? 1 };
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
          // A new expected arrival moves the open receipts.
          next = orderPickings(next, order).filter((p) => OPEN.includes(p.state) && !p.return_of)
            .reduce((acc, p) => write(acc, 'stock.picking', p.id, { scheduled_date: order.date_planned }), next);
        }
        if (before && before.state !== 'cancel' && order.state === 'cancel') next = propagateCancel(next, order);
        return next;
      },
      filters: [...purchase.filters, [{ id: 'late_receipt', label: 'Late Receipts', fn: (r) => isLate(r) }]],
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
          ...purchase.form.buttons.map((b) => (b.label !== 'Confirm Order' ? b : {
            ...b,
            // The receipt is planned for the expected arrival.
            run: (db, r) => {
              const known = new Set(orderPickings(db, r).map((p) => p.id));
              const out = b.run(db, r);
              const order = read(out.db, 'purchase.order', r.id);
              const date = order?.date_planned;
              if (!date) return out;
              return { ...out, db: orderPickings(out.db, order).filter((p) => !known.has(p.id) && OPEN.includes(p.state)).reduce((acc, p) => write(acc, 'stock.picking', p.id, { scheduled_date: date }), out.db) };
            },
          })).flatMap((b) => (b !== base('Create Bill') ? [b] : [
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
