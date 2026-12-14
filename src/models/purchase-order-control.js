// Purchase order control, as Odoo's purchase app has it: a "To Approve" step for orders above an amount when the
// company asks for two levels of approval, locking confirmed orders (Lock / Unlock), Set to Draft for cancelled
// orders, the vendor's reference, the confirmation date, the buyer, the priority star and the vendor's
// acknowledgement. Settings live on the company (po_double_validation, po_double_validation_amount, po_lock) like
// Odoo's res.company fields behind res.config.settings; they are declared in company.js.
import { read, search, write } from '../orm.js';
import { today } from './common.js';
import { rateAt } from './currency.js';
import { currentActor, employeeFor } from './actor.js';
import { billControlModels } from './billcontrol.js';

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
  const total = Number(base().fields.amount_total.compute(order, db)) || 0;
  return total < approvalThreshold(db, order);
}

const APPROVAL_ERROR = 'Only a purchase manager can approve this purchase order.';
const UNLOCK_ERROR = 'Only a purchase manager can unlock this purchase order.';
const confirmed = (state) => state === 'purchase';

const base = () => billControlModels['purchase.order'];
const button = (label) => base().form.buttons.find((b) => b.label === label);

/**
 * Confirm the order as the base Confirm Order does (receipt, vendor rank, agreement checks). An order waiting for
 * approval is confirmed the same way: the base button accepts only quotations, so it is handed the order as one.
 */
function approve(db, r) {
  return button('Confirm Order').run(db, { ...r, state: r.state === 'to approve' ? 'sent' : r.state });
}

/** Confirm Order: approve at once when allowed, otherwise check the order exactly as a confirmation would and wait for a manager. */
function confirm(db, r) {
  if (approvalAllowed(db, r)) return approve(db, r);
  // A dry run raises every error the confirmation would (combo products, agreement quantities) before the order waits.
  button('Confirm Order').run(db, r);
  return { db: write(db, 'purchase.order', r.id, { state: 'to approve' }) };
}

/** Vendor Reference on the bill, as Odoo 17/18 copied partner_ref into the bill's reference. */
function createBill(db, r) {
  const before = new Set((db.records['account.move'] ?? []).map((m) => m.id));
  const out = button('Create Bill').run(db, r);
  const order = read(out.db, 'purchase.order', r.id);
  if (!order?.partner_ref) return out;
  const bills = search(out.db, 'account.move').filter((m) => !before.has(m.id) && m.purchase_id === r.id && !m.ref);
  return { ...out, db: bills.reduce((next, m) => write(next, 'account.move', m.id, { ref: order.partner_ref }), out.db) };
}

function cancel(db, r) {
  if (r.locked) throw new Error(`Unable to cancel purchase order(s): ${r.name}. You must first unlock them.`);
  return button('Cancel').run(db, r);
}


/** Header fields Odoo keeps editable on a confirmed order until it is locked (lines stay with the receipt). */
const unlockedOnConfirmed = (r) => (confirmed(r?.state) && !r.locked
  ? ['partner_ref', 'date_planned', 'user_id', 'priority', 'incoterm_id', 'incoterm_location', ...(r.invoice_status === 'invoiced' ? [] : ['payment_term_id', 'fiscal_position_id'])]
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
        date_approve: { type: 'datetime', label: 'Order Date', readonly: true, copy: false },
        user_id: { type: 'many2one', relation: 'hr.employee', label: 'Buyer' },
        priority: { type: 'selection', label: 'Priority', options: [['0', 'Normal'], ['1', 'Urgent']] },
        locked: { type: 'boolean', label: 'Locked', readonly: true, copy: false, tracking: true, help: 'Locked Purchase Orders cannot be modified.' },
        acknowledged: { type: 'boolean', label: 'Acknowledged', readonly: true, copy: false, tracking: true, help: 'It indicates that the vendor has acknowledged the receipt of the purchase order.' },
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
        if (!ctx || ctx.isAdmin !== false) return null;
        if (confirmed(r.state) && !confirmed(before?.state) && !approvalAllowed(db, r, ctx)) return APPROVAL_ERROR;
        if (before?.locked && !r.locked) return UNLOCK_ERROR;
        return null;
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
        unlockedFields: (r) => unlockedOnConfirmed(r),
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
            if (b.label === 'Cancel') {
              return [{ ...b, when: (r, db) => b.when(r, db) && !r.locked, run: cancel },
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
