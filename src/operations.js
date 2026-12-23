// Workflow steps that book accounting records for users whose apps may not write accounting directly.
// The server recomputes them from its own data, so the client never sends the journal entries or payments.
import { read, withPropertyCompany } from './orm.js';
import { models } from './models/index.js';
import { closeSession, payCart, payOrder } from './models/pos.js';
import { payWithMethods, refundBill } from './models/posplus.js';

const record = (db, model, id) => {
  const r = read(db, model, Number(id));
  if (!r) throw new Error('Record not found');
  return r;
};

/**
 * A sales order's own form button run on the server's records, as the order's company: what it books (deliveries, loyalty
 * cards, invoices) a salesperson's client may not write itself. `run` checks the button's `when`.
 */
const orderButton = (label, values = () => undefined) => ({
  model: 'sale.order',
  run: (db, body) => {
    const order = record(db, 'sale.order', body.id);
    const button = models['sale.order'].form.buttons.find((b) => b.label === label);
    return withPropertyCompany(order.company_id ?? 1, () => button.run(db, order, values(body)));
  },
});
/** What the invoicing dialog asks for; the invoicing itself validates it. */
const invoicing = ({ method, amount }) => ({ method, amount });

/** name -> { model (and `also`) the user must be able to write, run(db, body) -> db | { db, ...reply } } */
export const OPERATIONS = {
  'sale.confirm': orderButton('Confirm'),
  'sale.sign': orderButton('Sign', ({ name, signature }) => ({ name, signature })),
  'sale.cancel': orderButton('Cancel'),
  'sale.invoice': orderButton('Create Invoice', invoicing),
  'sale.downpayment': orderButton('Down Payment', invoicing),
  // It books a receipt into a bank journal, so it also needs the Accounting app (`also`).
  'sale.prepay': { ...orderButton('Register Prepayment', ({ text, amount = text }) => ({ amount })), also: 'account.payment' },
  'pos.pay': {
    model: 'pos.order',
    run: (db, { cart = [], lines = null, method, partner_id = null, request_key = null, config_id = null, preset_id = null, payments = null }) => {
      if (!payments && !['cash', 'card'].includes(method)) throw new Error('Unknown payment method');
      return payCart(db, {
        cart: lines ?? cart,
        method,
        payments,
        partner_id: Number(partner_id) || null,
        request_key,
        config_id: config_id != null ? Number(config_id) : null,
        preset_id: preset_id != null ? Number(preset_id) : null,
      });
    },
  },
  'pos.refund': {
    model: 'pos.order',
    run: (db, { id, method, payments }) => {
      const order = record(db, 'pos.order', id);
      const out = payOrder(db, {
        lines: order.lines,
        method: method ?? (payments ? undefined : (order.payment_method_id ?? order.payment_method)),
        payments: payments ?? (method ? undefined : (order.payment_ids?.length ? order.payment_ids : null)),
        partner_id: order.partner_id,
        refund_of: order.id,
        config_id: order.config_id,
        preset_id: order.preset_id,
      });
      return { ...out, go: `#/pos/orders/${out.id}` };
    },
  },
  'pos.close': { model: 'pos.session', run: (db, { id, counted }) => closeSession(db, record(db, 'pos.session', id), counted) },
  'pos.bill.pay': { model: 'pos.order', run: (db, { id, payments }) => payWithMethods(db, record(db, 'pos.order', id).id, payments ?? record(db, 'pos.order', id).payment_ids) },
  'pos.bill.refund': { model: 'pos.order', run: (db, { id }) => refundBill(db, record(db, 'pos.order', id)) },
};

/**
 * Run operation `name` for a user whose app menus show `direct` and who may write `allowed` (null = everything).
 * The operation's model must be on the user's own menus, not just reachable through a relation.
 * Returns the new db, the write set to apply it with (none: the server computed every record, including the
 * journal entries, payments and stock valuation the user's apps cannot write), and the rest of the result as the reply.
 */
export function runOperation(db, name, body, { allowed = null, direct = null } = {}) {
  const op = Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : null;
  if (!op) throw Object.assign(new Error('Unknown operation'), { status: 404 });
  const refused = [op.model, op.also].find((model) => model && ((direct && !direct.has(model)) || (allowed && !allowed.has(model))));
  if (refused) throw Object.assign(new Error(`No access to ${refused}`), { status: 403 });
  const out = op.run(db, body ?? {});
  const { db: next, ...reply } = out?.records ? { db: out } : out;
  // A link to the invoice only helps a user who has the Accounting menus.
  const closed = direct && !direct.has('account.move') && reply.go?.startsWith('#/accounting/');
  return { db: next, allowed: null, reply: closed ? { ...reply, go: undefined } : reply };
}
