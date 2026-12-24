// Sales order control, as Odoo's sale app has it. The server checks every change from the records alone (sync.js passes
// `ctx`; local writes do not), so a modified client cannot skip what the buttons do.
import { read, write } from '../orm.js';
import { restoreOrderCodes } from './loyalty.js';
import { hasPushRule } from './push-steps.js';
import { fromCustomer, reversesFlow, toCustomer } from './return-chain.js';
import { invoicedQtyParts } from './sale-invoicing.js';
import { linesWithAddedQty, openOrderDocuments } from './sales.js';
import { lineTaxSnapshots } from './purchase-order-control.js';
import { isSectionOrNote, lineTaxIds, productTax, resolveLineTaxes, taxBreakdown, taxSnapshot } from './taxes.js';
import { lineToStockQty } from './uom.js';

const confirmed = (state) => state === 'sale' || state === 'done';
const settled = (state) => confirmed(state) || state === 'cancel';
/** Odoo's action_quotation_sent, action_confirm, action_cancel and action_draft. */
const NEXT = { draft: ['sent', 'sale', 'cancel'], sent: ['draft', 'sale', 'cancel'], sale: ['cancel'], done: ['cancel'], cancel: ['draft'] };

const TRANSITION_ERROR = 'This status change is not allowed for a sales order';
const NO_DELIVERY_ERROR = 'Confirm this order with its Confirm button: its goods have no delivery.';
const DELETE_ERROR = 'You can not delete a sent quotation or a confirmed sales order. You must first cancel it.';
const SETTLED_ERROR = 'The company, currency, fiscal position, warehouse, taxes, loyalty rewards and payments of a confirmed or cancelled sales order cannot change';
const INVOICED_ERROR = 'The invoiced quantity of an order line follows its invoices';
const TAX_ERROR = 'The taxes of an order line do not match the taxes chosen on it';
const OPEN_ERROR = 'Cancel this order with its Cancel button: it still has open deliveries or draft invoices.';
const SIGNATURE_ERROR = 'Set to Quotation clears the signature of a cancelled sales order';

/** Whether a transfer hands its goods to the customer: a delivery (not a leg into transit or stock) or a dropship. */
function reachesCustomer(db, p) {
  if (p.picking_type === 'dropship') return !reversesFlow(db, p);
  return toCustomer(db, p) && !['internal', 'transit'].includes(read(db, 'stock.location', p.location_dest_id)?.usage);
}

/**
 * Whether goods still to be delivered have no new delivery or dropship order covering them: what Confirm makes in the
 * same change, so a state written by hand does not confirm an order that never ships.
 */
function lacksDelivery(db, originalDb, r) {
  const left = new Map();
  const add = (map, id, qty) => map.set(id, (map.get(id) ?? 0) + qty);
  for (const l of r.order_line ?? []) {
    const product = l.display_type ? null : read(db, 'product', l.product_id);
    if (product?.type === 'goods' && Number(l.qty) > 0) add(left, l.product_id, lineToStockQty(db, l, product));
  }
  // What earlier transfers delivered, not the line's own delivered quantity, which the client sends.
  for (const p of originalDb.records['stock.picking'] ?? []) {
    if (p.sale_id !== r.id || p.state !== 'done') continue;
    const sign = reachesCustomer(originalDb, p) ? -1 : fromCustomer(originalDb, p) ? 1 : 0;
    if (sign) for (const m of p.move_ids ?? []) if (left.has(m.product_id)) add(left, m.product_id, sign * (Number(m.quantity ?? m.qty) || 0));
  }
  if ([...left.values()].every((qty) => qty <= 1e-6)) return false;
  const made = (model) => {
    const old = new Set((originalDb.records[model] ?? []).map((x) => x.id));
    return (db.records[model] ?? []).filter((x) => x.sale_id === r.id && x.state !== 'cancel' && !old.has(x.id));
  };
  const covered = new Map();
  for (const p of made('stock.picking')) {
    const ships = reachesCustomer(db, p);
    // The pick step of a delivery in several steps: its push rules make the steps that follow.
    for (const m of p.move_ids ?? []) if (ships || (p.picking_type === 'internal' && hasPushRule(db, p, m))) add(covered, m.product_id, Number(m.qty) || 0);
  }
  for (const po of made('purchase.order').filter((x) => x.dropship_partner_id)) {
    for (const l of po.order_line ?? []) {
      const product = read(db, 'product', l.product_id);
      if (product) add(covered, l.product_id, lineToStockQty(db, l, product));
    }
  }
  return [...left].some(([id, qty]) => (covered.get(id) ?? 0) < qty - 1e-6);
}

function transitionError(db, before, r, ctx) {
  const from = before?.state ?? 'draft';
  if (before && r.state !== from && !NEXT[from]?.includes(r.state)) return TRANSITION_ERROR;
  // A new quotation has to be signed again, and a cancelled order's signature is not edited otherwise.
  if (from === 'cancel' && (r.state === 'draft' ? r.signature || r.signed_by || r.signed_on : (before.signature ?? '') !== (r.signature ?? ''))) return SIGNATURE_ERROR;
  if (r.state === 'cancel' && from !== 'cancel' && Object.values(openOrderDocuments(db, 'sale.order', r)).some((list) => list.length)) return OPEN_ERROR;
  if (confirmed(r.state) && !confirmed(before?.state) && lacksDelivery(db, ctx.originalDb ?? db, r)) return NO_DELIVERY_ERROR;
  return null;
}

const stable = (value) => JSON.stringify(value, (key, item) => (item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item));
const taxIdsOf = (l) => (l.tax_ids?.length ? l.tax_ids : l.tax_id != null ? [l.tax_id] : []).map(Number);
/** What totals and postings read from a line's tax snapshot: its component taxes and its own rate. */
const readTaxes = (l) => stable([resolveLineTaxes(l).map((t) => resolveLineTaxes({ ...t, tax_breakdown: null })), resolveLineTaxes({ ...l, tax_breakdown: null })]);
/** A line without a chosen tax may carry only a plain percentage. */
const plainRate = (l) => !l.tax_breakdown?.length && resolveLineTaxes(l).every((t) => t.tax_id == null && t.tax_type === 'percent' && t.tax >= 0
  && !t.tax_include && !t.tax_cash_basis && !t.tax_is_withholding && t.tax_group_id == null && !t.invoice_repartition_line_ids.length && !t.refund_repartition_line_ids.length);

/** A line that carries only its tax and rate, as imports and older records do, is compared on what sets its amount. */
const bare = (l) => !l.tax_breakdown?.length && !l.tax_name && !l.invoice_repartition_line_ids?.length && !l.refund_repartition_line_ids?.length;
const amountTaxes = (l) => stable(resolveLineTaxes(l).map((t) => [t.tax_id, t.tax, t.tax_type, t.tax_include, t.tax_cash_basis, t.tax_is_withholding]));

/** The snapshots the server itself would take of the taxes `ids`, as picking a product or taxes does. */
function serverTaxes(db, r, ids) {
  const tax = read(db, 'account.tax', ids[0]);
  if (!tax) return [];
  const company = r.company_id ?? 1;
  const own = taxSnapshot(tax, db, null, company);
  const several = { ...own, tax_breakdown: taxBreakdown(db, ids, null, company) };
  return ids.length > 1 ? [several] : [several, own, taxSnapshot(tax, db, r.fiscal_position_id, company)];
}

/** A new or changed line whose tax snapshot is neither one already stored for those taxes nor what they give now. */
function forgedTaxes(db, originalDb, before, r) {
  const linesOf = (o) => [...(o?.order_line ?? []), ...(o?.option_ids ?? [])].filter((l) => !isSectionOrNote(l));
  const keyOf = (l) => stable([taxIdsOf(l), readTaxes(l)]);
  const own = new Set(linesOf(before).map(keyOf));
  const rates = (l) => resolveLineTaxes(l).map((t) => t.tax);
  // A plain percentage is none, the product's own (products without tax records), or, on a discount or reward line, that of a line it discounts.
  const plainAllowed = (l) => {
    if (!plainRate(l)) return false;
    const product = read(db, 'product', l.product_id);
    const allowed = new Set([0, ...(product ? [r.fiscal_position_id, null].flatMap((fp) => rates(productTax(db, product, 'sale', fp, r.company_id ?? 1) ?? {})) : []),
      ...(Number(l.price_unit) < 0 ? linesOf(r).filter((x) => !(Number(x.price_unit) < 0)).flatMap(rates) : [])]);
    return rates(l).every((rate) => allowed.has(rate));
  };
  let stored = null;
  return linesOf(r).some((l) => {
    const key = keyOf(l);
    if (own.has(key)) return false;
    const ids = taxIdsOf(l);
    const like = ids.length === 1 && bare(l) ? amountTaxes : readTaxes;
    if (ids.length ? serverTaxes(db, r, ids).some((s) => like(s) === like(l)) : plainAllowed(l)) return false;
    // A copy of an earlier order, or a template priced before the tax changed, keeps what was stored then.
    stored ??= new Set((originalDb.records['sale.order'] ?? []).flatMap(linesOf).map(keyOf));
    return !stored.has(key);
  });
}

/** Whether this change creates, edits or deletes a record of `model` linked to the order (by `sale_id`). */
function touched(db, ctx, model, id) {
  const linked = (from) => (from.records[model] ?? []).filter((x) => x.sale_id === id);
  const before = linked(ctx.originalDb ?? db);
  const after = linked(db);
  return before.length !== after.length || before.some((x) => ctx.deleting?.[model]?.includes(x.id))
    || after.some((x) => stable(x) !== stable(before.find((y) => y.id === x.id)));
}

/**
 * A cancel gives back what confirming took from cards and programs. Its codes must be what Cancel leaves, and the cards and
 * programs must have got theirs back, less what orders confirmed and bills paid in the same change took.
 */
function codesGivenBack(db, original, before, r) {
  if (!before.loyalty_uses?.length) return !r.loyalty_uses?.length;
  const left = read(restoreOrderCodes(original, before), 'sale.order', before.id).loyalty_uses;
  if (stable(left ?? []) !== stable(r.loyalty_uses ?? [])) return false;
  // Uses of the records that are counted in `source` but not in `other`.
  const only = (source, other, model, counted) => (source.records[model] ?? []).filter((o) => counted(o.state) && !counted(read(other, model, o.id)?.state)).flatMap((o) => o.loyalty_uses ?? []);
  const given = only(original, db, 'sale.order', confirmed);
  const taken = only(db, original, 'sale.order', confirmed);
  const paid = only(db, original, 'pos.order', (state) => state === 'paid');
  const sum = (uses, value) => uses.reduce((total, u) => total + (Number(value(u)) || 0), 0);
  return before.loyalty_uses.every((use) => {
    const [cardWas, card] = [original, db].map((source) => (use.consumed_card_id ? read(source, 'loyalty.card', use.consumed_card_id) : null));
    if (cardWas && card) {
      const drawn = [...taken.filter((u) => u.consumed_card_id === card.id), ...paid.filter((u) => u.cardCode === card.code)];
      const due = sum(given, (u) => u.consumed_card_id === card.id && u.consumed_points) - sum(drawn, (u) => u.consumed_points ?? u.spent);
      if ((Number(card.points) || 0) - (Number(cardWas.points) || 0) < due - 0.005 || (!drawn.length && card.state !== use.consumed_state)) return false;
    }
    const [was, now] = [original, db].map((source) => read(source, 'loyalty.program', use.programId));
    if (!use.consumed_usage || !was || !now) return true;
    const uses = sum(given, (u) => u.programId === was.id && u.consumed_usage) - sum([...taken, ...paid], (u) => u.programId === was.id && (u.consumed_usage ?? 1));
    return (Number(now.usage_count) || 0) <= Math.max(0, (Number(was.usage_count) || 0) - uses);
  });
}

/**
 * The hidden money fields of an order: a salesperson's client may not change them once it is confirmed (or cancelled, as
 * Set to Quotation keeps them), and a quotation's tax snapshot must be the one of its taxes.
 */
function moneyError(db, before, r, ctx) {
  const lineKey = (l, i) => (settled(before?.state) ? i : l.sale_line_key ?? `#${i}`);
  const invoiced = new Map((before?.order_line ?? []).map((l, i) => [lineKey(l, i), Number(l.qty_invoiced) || 0]));
  const rebilled = (r.order_line ?? []).flatMap((l, i) => ((Number(l.qty_invoiced) || 0) !== (invoiced.get(lineKey(l, i)) ?? 0) ? [i] : []));
  if (rebilled.length) {
    const { lines, unlinked } = invoicedQtyParts(db, 'sale.order', r);
    const due = linesWithAddedQty(db, { ...r, order_line: lines }, 'qty_invoiced', unlinked);
    if (rebilled.some((i) => Math.abs((Number(r.order_line[i].qty_invoiced) || 0) - (Number(due[i].qty_invoiced) || 0)) > 1e-6)) return INVOICED_ERROR;
  }
  if (!settled(before?.state)) return forgedTaxes(db, ctx.originalDb ?? db, before, r) ? TAX_ERROR : null;
  // The key ties a line to its invoices: with another one, what was invoiced would be due again.
  if ((before.order_line ?? []).some((l, i) => l.sale_line_key && r.order_line?.[i]?.sale_line_key !== l.sale_line_key)) return SETTLED_ERROR;
  const changed = (field, empty = null) => stable(before[field] ?? empty) !== stable(r[field] ?? empty);
  const loyalty = r.state === 'cancel' && confirmed(before.state) ? !codesGivenBack(db, ctx.originalDb ?? db, before, r) : changed('loyalty_uses', []);
  if (changed('company_id', 1) || changed('currency_id') || changed('fiscal_position_id') || changed('warehouse_id') || loyalty) return SETTLED_ERROR;
  if (stable(lineTaxSnapshots(before.order_line)) !== stable(lineTaxSnapshots((r.order_line ?? []).slice(0, before.order_line?.length ?? 0)))) return SETTLED_ERROR;
  // Reversing a payment of the order updates what the order shows as paid.
  return (changed('amount_paid', 0) || changed('payment_state')) && !touched(db, ctx, 'account.payment', r.id) ? SETTLED_ERROR : null;
}

const LINKS = [
  ['warehouse_id', 'stock.warehouse', 'Warehouse'],
  ['payment_term_id', 'account.payment.term', 'Payment Terms'],
  ['fiscal_position_id', 'account.fiscal.position', 'Fiscal Position'],
  ['carrier_id', 'delivery.carrier', 'Delivery Method'],
  ['pricelist_id', 'product.pricelist', 'Pricelist'],
];

/** Odoo's _check_company: what an order links belongs to its company or to none. Only changes are checked, so older orders stay editable. */
function companyError(db, before, r) {
  const company = r.company_id ?? 1;
  const moved = !before || (before.company_id ?? 1) !== company;
  const foreign = (model, id) => {
    const owner = id ? read(db, model, id)?.company_id : null;
    return owner != null && owner !== company;
  };
  // A tax is exempt only on the line that already had it.
  const taxesOf = (o) => [...(o?.order_line ?? []), ...(o?.option_ids ?? [])].flatMap((l) => lineTaxIds(l).map((id) => [id, `${l.sale_line_key ?? `product ${l.product_id}`}:${id}`]));
  const had = new Set(moved ? [] : taxesOf(before).map(([, key]) => key));
  const wrong = LINKS.find(([key, model]) => (moved || before[key] !== r[key]) && foreign(model, r[key]))?.[2]
    ?? (taxesOf(r).some(([id, key]) => !had.has(key) && foreign('account.tax', id)) ? 'Taxes' : null);
  return wrong ? `${wrong}: select a record shared with or belonging to this company` : null;
}

export function extendSaleOrderControl(base) {
  return {
    ...base,
    form: {
      ...base.form,
      // Odoo action_draft: a cancelled order is a quotation again, keeping what was delivered and invoiced.
      buttons: [...base.form.buttons, { label: 'Set to Quotation', when: (r) => r.state === 'cancel',
        run: (db, r) => ({ db: write(db, 'sale.order', r.id, { state: 'draft', signature: '', signed_by: '', signed_on: null }) }) }],
    },
    guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals)
      ?? (ctx ? transitionError(db, before, r, ctx) ?? companyError(db, before, r) ?? (ctx.isAdmin === false ? moneyError(db, before, r, ctx) : null) : null),
    // Odoo _unlink_except_draft_or_cancel.
    protectDelete: (db, r, ...rest) => base.protectDelete?.(db, r, ...rest) ?? (['draft', 'cancel'].includes(r.state ?? 'draft') ? null : DELETE_ERROR),
  };
}
