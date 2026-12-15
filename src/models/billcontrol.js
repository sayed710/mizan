import { billLineOf, billPolicy, purchaseLineId } from './purchase-links.js';
import { create, read, search, write } from '../orm.js';
import { addDays, amounts, subtotal, today } from './common.js';
import { conversionRate } from './currency.js';
import { dueDate } from './terms.js';
import { invoiceCurrencyRate, invoiceLineOriginalAccount, resolveDocumentJournal } from './ledger.js';
import { purchasePlusModels } from './purchaseplus.js';
import { stockAccount, valuationModels } from './valuation.js';
import { isPeriodicValuation } from './productconfig-helpers.js';
import { documentCurrency, round, roundCurrency } from '../money.js';
import { sameCommercialPartner } from './reconcile.js';
import { implicitStockUnit } from './uom.js';

const number = (n) => Number(n) || 0;
const quantities = (l, policy) => {
  const ordered = number(l.qty), received = number(l.qty_delivered), billed = number(l.qty_invoiced);
  return { product_id: l.product_id, ordered, received, billed, toBill: Math.max(0, (policy === 'receive' ? received : ordered) - billed) };
};
const orderFor = (db, bill) => {
  if (!bill.purchase_id) return null;
  const po = read(db, 'purchase.order', bill.purchase_id);
  if (!po || !sameCommercialPartner(db, po.partner_id, bill.partner_id) || (po.company_id ?? 1) !== (bill.company_id ?? 1)) throw new Error('The purchase order must exist and belong to the bill vendor and company');
  return po;
};
const previousBills = (db, bill, po) => (db.records['account.move'] ?? []).filter((m) => m.id !== bill.id && m.move_type === 'in_invoice'
  // Only bills of this order are validated: an unrelated historical bill must not block it (Qodo 28).
  && m.state === 'posted' && m.purchase_id === po.id && orderFor(db, m)?.id === po.id);
const totalQty = (lines, id) => lines.filter((l) => l.product_id === id && !l.is_downpayment).reduce((s, l) => s + number(l.qty), 0);

/** Return each PO line's quantities eligible for billing under its product policy. */
export function billableLines(db, poId) {
  const po = read(db, 'purchase.order', poId);
  if (!po) throw new Error('Purchase order not found');
  const rows = (po.order_line ?? []).map((l) => quantities(l, billPolicy(read(db, 'product', l.product_id))));
  const totalOf = (pick) => amounts(po.order_line.map((l, i) => ({ ...l, qty: pick(l, rows[i]) })).filter((l) => l.qty)).total;
  const billed = po.order_line?.some((l) => l.is_downpayment && Number(l.qty_invoiced) > 0)
    ? totalOf((l, row) => (l.is_downpayment ? Math.max(0, row.billed) : 0)) : 0;
  if (!(billed > 0)) return rows;
  // Down payments come off the next bill (Odoo bills their quantity 0 less what was invoiced), never beyond its total:
  // the rest waits for the following bill, so a small partial bill stays a bill that can be posted.
  const share = Math.min(1, totalOf((l, row) => (l.is_downpayment ? 0 : row.toBill)) / billed);
  return rows.map((row, i) => (po.order_line[i].is_downpayment && row.billed > 0
    ? { ...row, toBill: -row.billed * share, account_id: downPaymentAccount(db, po, po.order_line[i]) } : row));
}

/** The account the down payment was billed to, so its deduction clears the same account. */
function downPaymentAccount(db, po, line) {
  for (const bill of db.records['account.move'] ?? []) {
    if (bill.move_type !== 'in_invoice' || bill.state === 'cancel') continue;
    const source = (bill.invoice_line_ids ?? []).find((l) => Number(l.qty) > 0 && purchaseLineId(db, l, po.id) === line.id);
    if (source) return source.account_id ?? invoiceLineOriginalAccount(db, bill, source, resolveDocumentJournal(db, bill)).account ?? null;
  }
  return null;
}

/** The order's lines to bill now, as bill lines; a down payment already billed comes as a negative quantity. */
export const orderBillLines = (db, po, eligible = billableLines(db, po.id)) => (po.order_line ?? [])
  .map((l, i) => ({ ...billLineOf(l), ...(eligible[i].account_id ? { account_id: eligible[i].account_id } : {}), qty: eligible[i].toBill }))
  .filter((l) => l.qty);

const status = (r, db) => {
  if (r.state !== 'purchase' || !r.order_line?.length) return 'no';
  const lines = r.order_line.map((l) => quantities(l, db ? billPolicy(read(db, 'product', l.product_id)) : l.purchase_method ?? 'receive'));
  if (lines.some((l) => l.toBill > 0)) return 'to_invoice';
  return lines.every((l) => l.billed >= l.ordered) ? 'invoiced' : 'no';
};
// A line that arrives without a unit (from a generator, an import or an older client) counts in stock units.
const unitOf = (db, l) => implicitStockUnit(db, read(db, 'product', l.product_id));
const policyLines = (db, r) => {
  let nextId = Math.max(0, ...(db.records['purchase.order'] ?? []).flatMap((po) => (po.order_line ?? []).map((l) => Number(l.id) || 0)), ...(r.order_line ?? []).map((l) => Number(l.id) || 0));
  return (r.order_line ?? []).map((l) => ({
  ...l,
  id: l.id ?? ++nextId,
  purchase_line_key: l.purchase_line_key || crypto.randomUUID(),
  purchase_method: billPolicy(read(db, 'product', l.product_id)),
  ...(l.uom_id ? {} : unitOf(db, l)),
}));
};

function createBill(db, r) {
  let po = read(db, 'purchase.order', r.id);
  if (po?.state !== 'purchase') throw new Error('Confirm the purchase order before creating a bill');
  const companyId = po.company_id ?? 1;
  const journal = resolveDocumentJournal(db, { move_type: 'in_invoice', company_id: companyId }, { required: true }).id;
  const eligible = billableLines(db, po.id);
  if (!eligible.some((l) => l.toBill > 0)) throw new Error('Nothing is eligible for billing');
  const lines = orderBillLines(db, po, eligible);
  if (!lines.length) throw new Error('Nothing is eligible for billing');
  const term = read(db, 'account.payment.term', po.payment_term_id);
  const out = create(db, 'account.move', {
    company_id: companyId,
    journal_id: journal ?? null,
    move_type: 'in_invoice', partner_id: po.partner_id, purchase_id: po.id, invoice_origin: po.name,
    invoice_date: today(), invoice_payment_term_id: term?.id ?? null,
    invoice_date_due: term ? dueDate(term, today()) : addDays(today(), 30),
    currency_id: po.currency_id ?? null, fiscal_position_id: po.fiscal_position_id ?? null,
    incoterm_id: po.incoterm_id ?? null, incoterm_location: po.incoterm_location ?? null,
    invoice_line_ids: lines,
  });
  const next = write(out.db, 'purchase.order', po.id, { order_line: policyLines(db, po).map((l, i) => ({ ...l, qty_invoiced: number(l.qty_invoiced) + eligible[i].toBill })) });
  return { db: next, go: `#/accounting/bills/${out.id}` };
}

function matches(db, bill) {
  if (bill.move_type !== 'in_invoice') throw new Error('Select a vendor bill');
  const po = orderFor(db, bill);
  if (!po) throw new Error('Link the vendor bill to a purchase order');
  const used = new Map();
  const prior = previousBills(db, bill, po).flatMap((m) => (m.invoice_line_ids ?? []).map((line) => ({ ...line, purchase_line_id: purchaseLineId(db, line, po.id) })));
  const curr = documentCurrency(db, bill);
  // The order's prices, in the bill's currency at its date.
  const orderCurr = documentCurrency(db, po);
  const rate = orderCurr.id === curr.id ? 1 : conversionRate(db, orderCurr.id, curr.id, bill.invoice_date ?? bill.date ?? today(), bill.company_id ?? 1);
  if (!rate) throw new Error('Set an exchange rate between the bill and purchase order currencies first');
  return (bill.invoice_line_ids ?? []).map((line) => ({ ...line, purchase_line_id: purchaseLineId(db, line, po.id) })).filter((l) => l.product_id && !l.is_downpayment && !['line_section', 'line_note', 'line_subsection'].includes(l.display_type)).map((l) => {
    const source = (po.order_line ?? []).filter((p) => p.product_id === l.product_id
      && (!l.purchase_line_id || p.id === l.purchase_line_id));
    const billedQty = number(l.qty);
    const receivedQty = source.reduce((s, p) => s + number(p.qty_delivered), 0);
    const orderedQty = totalQty(source, l.product_id);
    const key = l.purchase_line_id || l.product_id;
    const offset = (used.get(key) ?? 0) + totalQty(l.purchase_line_id ? prior.filter((p) => p.purchase_line_id === l.purchase_line_id || !p.purchase_line_id) : prior, l.product_id);
    let skip = offset, left = billedQty, expected = 0;
    for (const p of source) {
      const available = Math.max(0, number(p.qty) - skip);
      skip = Math.max(0, skip - number(p.qty));
      const take = Math.min(left, available);
      expected += take * number(p.price_unit) * (1 - number(p.discount) / 100);
      left -= take;
    }
    const priceDifference = roundCurrency(subtotal(l, db) - expected * rate, curr);
    used.set(key, (used.get(key) ?? 0) + billedQty);
    const hasPriceDiff = roundCurrency(Math.abs(priceDifference), curr) > 0;
    return { product_id: l.product_id, billedQty, receivedQty, orderedQty, priceDifference,
      status: !source.length ? 'unmatched_product' : offset + billedQty > receivedQty + 1e-8 ? 'qty_exceeds_received' : hasPriceDiff ? 'price_differs' : 'ok' };
  });
}

/** Match a PO-linked vendor bill, including quantities already posted on other bills. */
export function matchBill(db, billId) {
  const bill = read(db, 'account.move', billId);
  if (!bill) throw new Error('Vendor bill not found');
  return matches(db, bill);
}

/** Return price warnings without blocking confirmation of a vendor bill. */
export function checkBillMatch(db, bill) {
  if (bill.move_type !== 'in_invoice' || !orderFor(db, bill)) return [];
  const rows = matches(db, bill);
  const curr = documentCurrency(db, bill);
  return rows.filter((l) => l.status === 'unmatched_product' || roundCurrency(Math.abs(l.priceDifference), curr) > 0);
}

/** Compute the review recommendation from current receipts and other posted bills. */
export function shouldBePaid(db, bill) {
  const company = read(db, 'res.company', bill.company_id ?? 1);
  if (bill.move_type !== 'in_invoice' || !company?.three_way_matching || bill.force_post || !orderFor(db, bill)) return 'yes';
  const rows = matches(db, bill);
  if (rows.some((l) => l.status !== 'unmatched_product' && billPolicy(read(db, 'product', l.product_id)) === 'receive' && (Number(l.receivedQty) || 0) === 0)) {
    return 'no';
  }
  const curr = documentCurrency(db, bill);
  if (rows.some((l) => l.status === 'unmatched_product' || (l.status === 'qty_exceeds_received' && billPolicy(read(db, 'product', l.product_id)) === 'receive') || roundCurrency(Math.abs(l.priceDifference), curr) > 0)) {
    return 'exception';
  }
  return 'yes';
}

/** Balanced company-currency adjustments to append to invoiceLines, using receipt interim values. */
export function priceDifferenceLines(db, bill) {
  const po = bill.move_type === 'in_invoice' && orderFor(db, bill);
  if (!po) return [];
  const prior = previousBills(db, bill, po).flatMap((m) => m.invoice_line_ids ?? []);
  const used = new Map();
  const rate = invoiceCurrencyRate(db, bill);
  const result = [];
  for (const l of bill.invoice_line_ids ?? []) {
    const p = !l.is_downpayment && read(db, 'product', l.product_id);
    if (p?.type !== 'goods' || isPeriodicValuation(db, p, bill.company_id ?? 1)) continue;
    const input = stockAccount(db, p, 'input', bill.company_id ?? 1);
    if (l.account_id && l.account_id !== input) continue;
    let skip = totalQty(prior, p.id) + (used.get(p.id) ?? 0), left = number(l.qty), value = 0;
    const layers = search(db, 'stock.valuation.layer').filter((v) => {
      const picking = read(db, 'stock.picking', v.picking_id);
      return v.product_id === p.id && v.kind === 'in' && v.quantity > 0 && picking?.state === 'done'
        && (picking.purchase_id ? picking.purchase_id === po.id : picking.origin === po.name);
    }).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    for (const layer of layers) {
      const take = Math.min(left, Math.max(0, layer.quantity - skip));
      const start = Math.min(layer.quantity, skip);
      const interim = number(layer.value) + number(layer.price_difference);
      value += round(interim * (start + take) / layer.quantity) - round(interim * start / layer.quantity);
      skip = Math.max(0, skip - layer.quantity);
      left -= take;
    }
    used.set(p.id, (used.get(p.id) ?? 0) + number(l.qty));
    const difference = round(round(subtotal(l) / rate) - round(value + (number(l.qty) ? subtotal(l) * left / number(l.qty) / rate : 0)));
    if (!difference) continue;
    const priceDifference = stockAccount(db, p, 'price_difference', bill.company_id ?? 1);
    result.push(
      { account_id: input, partner_id: bill.partner_id, name: 'Price Difference', debit: difference < 0 ? -difference : 0, credit: difference > 0 ? difference : 0 },
      { account_id: priceDifference, partner_id: bill.partner_id, name: 'Price Difference', debit: difference > 0 ? difference : 0, credit: difference < 0 ? -difference : 0 },
    );
  }
  return result;
}

const BILL_POLICY = { type: 'selection', label: 'Bill Control', options: [['purchase', 'Ordered Quantities'], ['receive', 'Received Quantities']] };

export const billControlModels = {
  'purchase.order.line': {
    label: 'Purchase Order Line', readonly: true,
    records: (db) => (db.records['purchase.order'] ?? []).flatMap((po) => (po.order_line ?? []).map((line) => ({ ...line, name: line.name ?? po.name, purchase_id: po.id }))),
    fields: { name: { type: 'char', label: 'Name' }, purchase_id: { type: 'many2one', relation: 'purchase.order', label: 'Purchase Order' } },
  },
  get product() {
    const product = valuationModels.product;
    return { ...product, fields: { ...product.fields,
      purchase_method: BILL_POLICY,
    }, defaults: (id) => ({ ...product.defaults?.(id), purchase_method: 'receive' }),
    createDefaults: (db, vals) => ({ ...product.createDefaults?.(db, vals), purchase_method: billPolicy({ type: vals.type }) }),
    onchange: (r, key, db) => ({ ...product.onchange?.(r, key, db), ...(key === 'type' ? { purchase_method: billPolicy({ type: r.type }) } : {}) }),
    form: { ...product.form, groups: [...product.form.groups, ['purchase_method']] } };
  },
  get 'purchase.order'() {
    const purchase = purchasePlusModels['purchase.order'];
    return { ...purchase,
      fields: { ...purchase.fields,
        invoice_status: { ...purchase.fields.invoice_status, compute: status },
        order_line: { ...purchase.fields.order_line, fields: { ...purchase.fields.order_line.fields, id: { type: 'integer', label: 'ID', readonly: true, hidden: true }, purchase_method: { ...BILL_POLICY, readonly: true, hidden: true }, purchase_line_key: { type: 'char', label: 'Order Line', readonly: true, hidden: true } } },
      },
      prepareCreate: (db, vals) => {
        const base = purchase.prepareCreate?.(db, vals) ?? { db, vals };
        return {
          db: base.db,
          vals: base.vals?.order_line
            ? { ...base.vals, order_line: policyLines(base.db, base.vals) }
            : base.vals,
        };
      },
      createDefaults: (db, vals) => ({
        ...purchase.createDefaults?.(db, vals),
        ...(vals?.order_line ? { order_line: policyLines(db, vals) } : {}),
      }),
      prepareWrite: (db, vals) => ({
        db,
        vals: vals?.order_line
          ? { ...vals, order_line: policyLines(db, vals) }
          : vals,
      }),
      onchange: (r, key, db) => ({ ...purchase.onchange?.(r, key, db), ...(['order_line', 'state'].includes(key) ? { order_line: policyLines(db, r) } : {}) }),
      form: { ...purchase.form, buttons: purchase.form.buttons.map((b) => b.label === 'Create Bill'
        ? { ...b, when: (r, db) => (r.invoice_status ?? status(r, db)) === 'to_invoice', run: createBill }
        : b.label === 'Confirm Order' ? { ...b, run: (db, r) => b.run(write(db, 'purchase.order', r.id, { order_line: policyLines(db, r) }), r) } : b) },
    };
  },
};
