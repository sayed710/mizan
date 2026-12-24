// Purchase order control, as Odoo's purchase app has it: a "To Approve" step for orders above an amount when the
// company asks for two levels of approval, locking confirmed orders (Lock / Unlock), Set to Draft for cancelled
// orders, the vendor's reference, the confirmation date, the buyer, the priority star and the vendor's
// acknowledgement. Settings live on the company (po_double_validation, po_double_validation_amount, po_lock) like
// Odoo's res.company fields behind res.config.settings; they are declared in company.js.
import { read, search, write } from '../orm.js';
import { today } from './common.js';
import { reversesFlow } from './return-chain.js';
import { rateAt } from './currency.js';
import { currentActor, employeeFor } from './actor.js';
import { orderPickings, purchaseReceiptModels } from './purchase-receipts.js';

/** Odoo's purchase manager: Mizan has no purchase groups, so administrators approve and unlock (local mode is admin). */
export const isPurchaseManager = (user = currentActor()) => !user || user.isAdmin !== false;

const company = (db, order) => read(db, 'res.company', order?.company_id ?? 1) ?? null;
/** The company's "Lock Confirmed Orders" setting, as Odoo's related lock_confirmed_po. */
export const lockConfirmedPo = (db, order) => company(db, order)?.po_lock === 'lock';

/** Amount from which a second approval is needed, in the order's currency at its order date (Odoo converts it the same way). */
export function approvalThreshold(db, order) {
  const settings = company(db, order);
  const amount = Number(settings?.po_double_validation_amount ?? 5000) || 0;
  return amount * rateAt(db, order.currency_id, order.date_order || today(), order.company_id ?? 1);
}

/** Whether `user` may approve the order now: one-step approval, an amount under the threshold, or a manager. */
export function approvalAllowed(db, order, user = currentActor()) {
  if ((company(db, order)?.po_double_validation ?? 'one_step') !== 'two_step') return true;
  if (isPurchaseManager(user)) return true;
  // An order whose total cannot be computed (no usable currency) is not taken as free: it waits for a manager.
  const total = base().fields.amount_total.compute(order, db);
  if (total == null || !Number.isFinite(Number(total))) return false;
  return Number(total) < approvalThreshold(db, order);
}

const APPROVAL_ERROR = 'Only a purchase manager can approve this purchase order.';
const UNLOCK_ERROR = 'Only a purchase manager can unlock this purchase order.';
const LOCKED_ERROR = 'Locked Purchase Orders cannot be modified.';
const VENDOR_ERROR = 'The vendor of a confirmed or cancelled purchase order cannot change.';
const CURRENCY_ERROR = 'The currency of a confirmed or cancelled purchase order cannot change.';
const LOCK_ERROR = 'Only a confirmed purchase order can be locked, when the company locks confirmed orders.';
const NO_RECEIPT_ERROR = 'Confirm this order with its Confirm Order button: its goods have no receipt.';
const RECEIVED_ERROR = 'Return the received goods before cancelling the order';
const OPEN_TRANSFER_ERROR = 'Cancel this order with its Cancel button: it still has open transfers.';
const TAXES_ERROR = 'The taxes of a confirmed or cancelled purchase order cannot change.';
const DATE_APPROVE_ERROR = 'The order date is set when the purchase order is confirmed.';
const AUTO_LOCK_ERROR = 'This company locks purchase orders when they are confirmed.';
const confirmed = (state) => state === 'purchase';
/** Line fields that snapshot the chosen taxes: hidden on the form, so the generic lock does not compare them. */
export const taxSnapshotField = (k) => k.startsWith('tax') || k.endsWith('_repartition_line_ids');
export const lineTaxSnapshots = (lines) => (lines ?? []).map((l) => Object.fromEntries(Object.keys(l ?? {}).filter(taxSnapshotField).sort().map((k) => [k, l[k] ?? null])));

/** Whether received goods were not all returned: by the done transfers, as the line quantities a client sends could be lowered. */
function holdsReceivedGoods(db, r, pickings) {
  if ((r.order_line ?? []).some((l) => !l.display_type && Number(l.qty_delivered) > 0 && read(db, 'product', l.product_id)?.type === 'goods')) return true;
  const net = new Map();
  // Internal steps of a two or three step receipt only move the same goods on.
  for (const p of pickings.filter((x) => x.state === 'done' && x.picking_type !== 'internal')) {
    for (const m of p.move_ids ?? []) net.set(m.product_id, (net.get(m.product_id) ?? 0) + (reversesFlow(db, p) ? -1 : 1) * (Number(m.quantity ?? m.qty) || 0));
  }
  return [...net.values()].some((qty) => qty > 1e-6);
}

/** A state change saved without the stock side of Confirm Order or Cancel, such as a bare state write through the API. */
function transitionError(db, before, r) {
  if (!before || confirmed(before.state) === confirmed(r.state)) return null;
  const open = orderPickings(db, r).filter((p) => p.state !== 'cancel');
  if (confirmed(r.state)) {
    const goods = (r.order_line ?? []).some((l) => !l.display_type && Number(l.qty) > 0 && read(db, 'product', l.product_id)?.type === 'goods');
    return goods && !open.length ? NO_RECEIPT_ERROR : null;
  }
  // Cancelled or reopened as a quotation, the goods must be off the order as Cancel asks: the next confirmation makes a new receipt.
  if (holdsReceivedGoods(db, r, open)) return RECEIVED_ERROR;
  return open.some((p) => p.state !== 'done') ? OPEN_TRANSFER_ERROR : null;
}

// Extends purchase-receipts.js, which extends billcontrol.js.
const base = () => purchaseReceiptModels['purchase.order'];
/** Alternatives a chosen tender quotation cancels: open quotations, including those still waiting for approval. */
const openAlternative = (p) => ['draft', 'sent', 'to approve'].includes(p.state);
const button = (label) => base().form.buttons.find((b) => b.label === label);

/**
 * Confirm the order as the base Confirm Order does (receipt, vendor rank, agreement checks). An order waiting for
 * approval is confirmed the same way: the base button accepts only quotations, so it is handed the order as one.
 */
function approve(db, r) {
  // The buyer's choice counts only for the call for tenders it was made on: an order moved to another agreement since,
  // or to a blanket order, is approved as an ordinary quotation and cancels nothing.
  const tender = r.state === 'to approve' && r.requisition_id != null && r.alternative_chosen === r.requisition_id
    && read(db, 'purchase.requisition', r.requisition_id)?.type === 'tender';
  const others = tender ? search(db, 'purchase.order').filter((p) => p.requisition_id === r.requisition_id && p.id !== r.id) : [];
  if (others.some((p) => confirmed(p.state))) throw new Error('An alternative has already been chosen');
  const out = button('Confirm Order').run(db, { ...r, state: r.state === 'to approve' ? 'sent' : r.state });
  // A tender quotation chosen by a buyer waited for approval with its alternatives open; they are cancelled now.
  return { ...out, db: others.filter(openAlternative).reduce((next, p) => write(next, 'purchase.order', p.id, { state: 'cancel' }), out.db) };
}

/** Confirm Order: approve at once when allowed, otherwise check the order exactly as a confirmation would and wait for a manager. */
function confirm(db, r) {
  if (approvalAllowed(db, r)) return approve(db, r);
  // A dry run raises every error the confirmation would (combo products, agreement quantities) before the order waits.
  button('Confirm Order').run(db, r);
  return { db: write(db, 'purchase.order', r.id, { state: 'to approve' }) };
}

/** Choose Alternative goes through the same approval as Confirm Order; the alternatives stay open until it is approved. */
function chooseAlternative(db, r) {
  if (approvalAllowed(db, r)) return button('Choose Alternative').run(db, r);
  button('Choose Alternative').run(db, r); // dry run: tender and agreement checks
  return { db: write(db, 'purchase.order', r.id, { state: 'to approve', alternative_chosen: r.requisition_id }) };
}

/** Vendor Reference on the bill, as Odoo 17/18 copied partner_ref into the bill's reference. */
function createBill(db, r) {
  const before = new Set((db.records['account.move'] ?? []).map((m) => m.id));
  const out = button('Create Bill').run(db, r);
  const order = read(out.db, 'purchase.order', r.id);
  if (!order?.partner_ref) return out;
  // The bill is made in the order's company, which may not be the active one: look in every company.
  const bills = (out.db.records['account.move'] ?? []).filter((m) => !before.has(m.id) && m.purchase_id === r.id && !m.ref);
  return { ...out, db: bills.reduce((next, m) => write(next, 'account.move', m.id, { ref: order.partner_ref }), out.db) };
}

function cancel(db, r) {
  if (r.locked) throw new Error(`Unable to cancel purchase order(s): ${r.name}. You must first unlock them.`);
  return button('Cancel').run(db, r);
}


/** Header fields Odoo keeps editable on a confirmed order until it is locked (lines stay with the receipt). */
const unlockedOnConfirmed = (r, db) => (confirmed(r?.state) && !r.locked
  ? ['partner_ref', 'note', 'date_planned', 'user_id', 'priority', 'incoterm_id', 'incoterm_location', ...(base().fields.invoice_status.compute(r, db) === 'invoiced' ? [] : ['payment_term_id', 'fiscal_position_id'])]
  : []);

export const purchaseOrderControlModels = {
  get 'purchase.order'() {
    const purchase = base();
    const fields = purchase.fields;
    return {
      ...purchase,
      fields: {
        ...fields,
        state: { ...fields.state, options: [...fields.state.options.filter(([k]) => k !== 'purchase' && k !== 'cancel'), ['to approve', 'To Approve'], ...fields.state.options.filter(([k]) => k === 'purchase' || k === 'cancel')] },
        partner_id: { ...fields.partner_id, readonly: (r) => ['cancel', 'purchase'].includes(r?.state) },
        partner_ref: { type: 'char', label: 'Vendor Reference', copy: false, help: "Reference of the sales order or bid sent by the vendor. It's used to do the matching when you receive the products as this reference is usually written on the delivery order sent by your vendor." },
        // Shown only on confirmed and cancelled orders, as Odoo's form (invisible="state not in ('purchase', 'cancel')"),
        // so a quotation reopened with Set to Draft does not show the previous confirmation.
        date_approve: { type: 'datetime', label: 'Order Date', readonly: true, copy: false, hideWhen: (r) => !['purchase', 'cancel'].includes(r?.state) },
        user_id: { type: 'many2one', relation: 'hr.employee', label: 'Buyer' },
        priority: { type: 'selection', label: 'Priority', options: [['0', 'Normal'], ['1', 'Urgent']] },
        locked: { type: 'boolean', label: 'Locked', readonly: true, copy: false, tracking: true, help: 'Locked Purchase Orders cannot be modified.' },
        // Odoo 20 never resets it: button_draft writes only the state and button_approve does not touch it, so a reconfirmed
        // order stays acknowledged (and Acknowledge stays hidden) as in Odoo. A reopened quotation just does not show it.
        acknowledged: { type: 'boolean', label: 'Acknowledged', readonly: true, copy: false, tracking: true, help: 'It indicates that the vendor has acknowledged the receipt of the purchase order.', hideWhen: (r) => !confirmed(r?.state) },
        // The call for tenders a buyer chose this quotation on while it waits for approval (cleared once it leaves To Approve).
        alternative_chosen: { type: 'many2one', relation: 'purchase.requisition', label: 'Chosen Alternative', readonly: true, hidden: true, copy: false },
      },
      defaults: (...args) => ({ ...purchase.defaults?.(...args), priority: '0', locked: false, acknowledged: false }),
      createDefaults: (db, vals) => {
        const me = employeeFor(db, currentActor()?.login);
        return { ...purchase.createDefaults?.(db, vals), ...(me && vals?.user_id === undefined ? { user_id: me.id } : {}) };
      },
      // Odoo's write check: only a manager moves an order above the approval amount into a purchase order.
      guard: (db, before, r, ctx, vals) => {
        const own = purchase.guard?.(db, before, r, ctx, vals);
        if (own) return own;
        if (!ctx) return null;
        // On the server (sync), a confirmation carries what button_approve writes: its date and the company's lock.
        // An order created already confirmed (created and confirmed in one save) must carry them too.
        if (confirmed(r.state) && !confirmed(before?.state)) {
          if (!r.date_approve || (before && r.date_approve === (before.date_approve ?? null))) return DATE_APPROVE_ERROR;
          if (lockConfirmedPo(db, r) && !r.locked) return AUTO_LOCK_ERROR;
        }
        if (r.locked && !before?.locked && !(confirmed(r.state) && lockConfirmedPo(db, r))) return LOCK_ERROR;
        if (ctx.isAdmin !== false) return transitionError(db, before, r);
        if (confirmed(r.state) && !confirmed(before?.state) && !approvalAllowed(db, r, ctx)) return APPROVAL_ERROR;
        if (!before) return null;
        if (before.locked && !r.locked) return UNLOCK_ERROR;
        // A locked order changes state only once a manager unlocks it (Odoo's button_cancel refuses locked orders).
        if (before.locked && r.state !== before.state) return r.state === 'cancel' ? `Unable to cancel purchase order(s): ${before.name}. You must first unlock them.` : LOCKED_ERROR;
        if (!(confirmed(r.state) && !confirmed(before.state)) && (r.date_approve ?? null) !== (before.date_approve ?? null)) return DATE_APPROVE_ERROR;
        // The vendor is read-only on confirmed and cancelled orders (Odoo's view rule), so the generic lock skips it.
        if (['purchase', 'cancel'].includes(before.state) && r.partner_id !== before.partner_id) return VENDOR_ERROR;
        // Its prices were approved in its currency, and Create Bill bills in it.
        if (['purchase', 'cancel'].includes(before.state) && (r.currency_id ?? null) !== (before.currency_id ?? null)) return CURRENCY_ERROR;
        // Mizan keeps a confirmed order's lines as approved and received; their hidden tax snapshot is part of them. Lines a bill
        // adds after them (purchase-bill-link.js) bring their own.
        if (['purchase', 'cancel'].includes(before.state) && JSON.stringify(lineTaxSnapshots(before.order_line)) !== JSON.stringify(lineTaxSnapshots((r.order_line ?? []).slice(0, (before.order_line ?? []).length)))) return TAXES_ERROR;
        return transitionError(db, before, r);
      },
      // A confirmation also sends the vendor, lines and agreement it was checked against (and whose ordered quantities
      // it updates), so it is refused if someone changed them since.
      syncPinnedFields: (before, after) => [
        ...(confirmed(after?.state) && !confirmed(before?.state) ? ['partner_id', 'currency_id', 'company_id', 'dropship_partner_id', 'order_line', 'requisition_id'] : []),
        // A tender award picks the quotations it cancels, and a buyer's tender choice the call for tenders it counts on,
        // by the agreement in that user's copy: both are refused if someone moved the quotation to another agreement since.
        ...((after?.state === 'cancel' && before && openAlternative(before) && before.requisition_id != null)
          || (after?.alternative_chosen != null && after.alternative_chosen !== (before?.alternative_chosen ?? null)) ? ['requisition_id'] : []),
      ],
      // A tender choice lasts while the order waits for approval on that agreement: approval, cancel, Set to Draft or a
      // change of agreement drops it. Checked on every write, including the record merged on the server during sync.
      // Sync passes the whole merged record (it carries the id), where an omitted field was removed: it is checked as is,
      // and only a partial ORM write is overlaid on the previous record.
      finalizeWrite: (db, vals, before) => {
        const out = purchase.finalizeWrite?.(db, vals, before) ?? vals;
        const r = before && !('id' in out && out.id === before.id) ? { ...before, ...out } : out;
        return r.alternative_chosen != null && (r.state !== 'to approve' || r.requisition_id !== r.alternative_chosen) ? { ...out, alternative_chosen: null } : out;
      },
      // Odoo's button_approve: the confirmation date, and the lock when the company locks confirmed orders.
      onWrite: (db, after, before, vals) => {
        let next = purchase.onWrite?.(db, after, before, vals) ?? db;
        if (confirmed(after.state) && !confirmed(before?.state)) {
          next = write(next, 'purchase.order', after.id, { date_approve: new Date().toISOString(), ...(lockConfirmedPo(next, after) ? { locked: true } : {}) });
        }
        return next;
      },
      filters: [
        ...purchase.filters,
        [{ id: 'my_purchases', label: 'My Purchases', fn: (r, db) => { const me = db && employeeFor(db, currentActor()?.login); return Boolean(me) && r.user_id === me.id; } },
          { id: 'starred', label: 'Starred', fn: (r) => r.priority === '1' }],
        [{ id: 'to_approve', label: 'To Approve', fn: (r) => r.state === 'to approve' }],
      ],
      groupBys: [...purchase.groupBys, 'user_id'],
      form: {
        ...purchase.form,
        // A confirmed order keeps its lines (the receipt was made from them); its header stays editable until it is locked.
        lockedWhen: (r, db) => (purchase.form.lockedWhen(r, db) && r.state !== 'to approve') || Boolean(r.locked),
        // A locked order keeps nothing editable; otherwise the receipt dates and reminder stay so too (purchase-receipts.js).
        unlockedFields: (r, db) => (r.locked ? [] : [...new Set([...(purchase.form.unlockedFields?.(r, db) ?? []), ...unlockedOnConfirmed(r, db)])]),
        statusbarHide: [...(purchase.form.statusbarHide ?? []), 'to approve'],
        ribbon: (r) => purchase.form.ribbon?.(r) ?? (r.locked ? 'Locked' : null),
        groups: [
          ...purchase.form.groups.map((g, i) => (i === 0 ? [g[0], 'partner_ref', ...g.slice(1)] : g)),
          ['user_id', 'priority', 'date_approve', 'acknowledged'],
        ],
        buttons: [
          ...purchase.form.buttons.flatMap((b) => {
            if (b.label === 'Confirm Order') {
              return [{ ...b, run: confirm },
                { label: 'Approve Order', primary: true, admin: true, when: (r) => r.state === 'to approve' && isPurchaseManager(), run: approve }];
            }
            if (b.label === 'Create Bill') return [{ ...b, run: createBill }];
            if (b.label === 'Choose Alternative') return [{ ...b, run: chooseAlternative }];
            if (b.label === 'Cancel') {
              return [{ ...b, when: (r, db) => b.when(r, db) && !r.locked, run: cancel },
                // Odoo's button_draft writes only the state: the previous Order Date and the vendor's acknowledgement stay
                // stored but hidden on the quotation (Odoo 20 keeps acknowledged on reconfirmation too; button_approve then
                // writes a new date_approve). The tender choice is dropped by finalizeWrite.
                { label: 'Set to Draft', when: (r) => r.state === 'cancel', run: (db, r) => ({ db: write(db, 'purchase.order', r.id, { state: 'draft' }) }) }];
            }
            return [b];
          }),
          { label: 'Acknowledge', when: (r) => !r.acknowledged && confirmed(r.state), run: (db, r) => ({ db: write(db, 'purchase.order', r.id, { acknowledged: true }) }) },
          { label: 'Lock', when: (r, db) => !r.locked && confirmed(r.state) && lockConfirmedPo(db, r), run: (db, r) => ({ db: write(db, 'purchase.order', r.id, { locked: true }) }) },
          { label: 'Unlock', admin: true, when: (r) => Boolean(r.locked) && isPurchaseManager(), run: (db, r) => ({ db: write(db, 'purchase.order', r.id, { locked: false }) }) },
        ],
      },
    };
  },
};
