import { DELIVERY_MAIL_STATES, deliveryMailGuard } from './delivery-mail.js';
import { deliverySmsGuard } from './delivery-sms.js';
import { accountInCompany } from './account-company.js';
import { reconcileSaleInterim } from './saleInterimHooks.js';
import { incrementPartnerRank, pickingInstructions, vendorWarnings } from './crm.js';
import { inventoryFeature } from './inventory-features.js';
import { consigned, consignmentOn, lineOwner, pickingOwnerGuard as consignmentGuard } from './consignment.js';
import { models } from '../registry.js';
import { billLineOf, purchaseLineId } from './purchase-links.js';
import { create, getActiveCompany, read, search, setActiveCompany, write } from '../orm.js';
import { canSeeCost } from '../access.js';
import { adjustQuantity, costMethod, moveValued, revalue } from './valuation.js';
import { addLotCustomer, addShipping, applyLots, checkLotPermission, checkTrackedLine, shippingPrice } from './logistics.js';
import { findLotByName } from './lot-valuation.js';
import { procure, supplyLines } from './routes.js';
import { legacyRouteIds } from './product-routes.js';
import { createOrderTransfers } from './warehouse.js';
import { moveQuantStock } from './quant.js';
import { creditWarning } from './finance.js';
import { reversesFlow, rootPickingType } from './return-chain.js';
import { arrivedWith, isShort, PICKING_DISPLAY_STATES, pickingDisplayState, reserveArrivals, reservePicking, returnableQty, returnPicking, validatePicking, withHoldsInDemand, withPolicyState } from './picking.js';
import { reserveAllocated } from './allocation.js';
import { effectivePickingType, externalLocationId } from './stock-location.js';
import { isLocationDescendantOrSelf, lineDestination } from './putaway.js';
import { canValidatePicking, createChecks } from './qualityplus.js';
import { applicablePrograms, applyCode, computeRewardLines, consumeOrderCodes, restoreOrderCodes } from './loyalty.js';
import { dueDate } from './terms.js';
import { convert, convertPrice, uomForLegacy } from './uom.js';
import { keepShownQuantities, lineUnitError, lineUnitFits, lineUnitId, shownQty, stockUnit, storedQty } from './line-unit.js';
import { rateAt } from './currency.js';
import { fiscalPositionFor, isSectionOrNote, productTax, replaceTaxSnapshot, taxSnapshot } from './taxes.js';
import { commitmentWarning, leadDaysError, orderExpectedDate, productSaleDelay, saleProcurementDates, transferDate } from './sale-lead-time.js';
import { LANDED_SPLIT_METHODS, SHIPPING_POLICIES, addDays, amounts, amountFields, monthFilters, pad, parseAmount, productLines, today } from './common.js';
import { invoiceConversionDate, invoiceCurrencyRate, mapLineAccount, resolveDocumentJournal } from './ledger.js';
import { productProperty } from './productconfig-helpers.js';
import { documentCurrency, roundCurrency } from '../money.js';
import { priceFor } from './pricelist.js';

/** ETA item codes only matter for products of Egyptian companies (Egypt chart or Egypt VAT return). */
const notEgyptProduct = (r, db) => {
  const company = db ? read(db, 'res.company', r?.company_id ?? db.settings?.current_company_id ?? 1) : null;
  return !(company?.chart_template === 'eg' || company?.tax_return_template === 'eg_vat');
};

const stableValue = (value) => JSON.stringify(value ?? null, (key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

/** Odoo stock_dropshipping stock.move.line._get_lot_partner: purchase drop-ship address, sale delivery address, transfer partner. */
function dropshipCustomer(db, picking) {
  const po = picking.purchase_id ? read(db, 'purchase.order', picking.purchase_id) : null;
  const so = picking.sale_id ? read(db, 'sale.order', picking.sale_id) : null;
  return po?.dropship_partner_id ?? so?.partner_shipping_id ?? picking.partner_id ?? null;
}

/** Adjust on-hand quantity of stockable products by `sign` × line quantity. */
export function moveStock(db, lines = [], sign) {
  return moveQuantStock(db, lines, sign);
}

/**
 * A product's old supply selection (`route`) and single route (`route_id`), sent by code and clients older than
 * route_ids, become its routes (product-routes.js legacyRouteIds); the old keys are not stored.
 */
function productRouteVals(db, vals, before = null) {
  if (!vals || !('route' in vals || 'route_id' in vals)) return { db, vals };
  const { route, route_id: routeId, ...rest } = vals;
  if ('route_ids' in rest) return { db, vals: rest };
  const company = rest.company_id !== undefined ? rest.company_id : before?.company_id ?? null;
  const res = legacyRouteIds(db, { route: route ?? undefined, route_id: 'route_id' in vals ? routeId ?? null : undefined, company, current: before?.route_ids ?? [] });
  return { db: res.db, vals: { ...rest, route_ids: res.ids } };
}

/** Create a ready transfer (delivery or receipt) for the stockable lines of an order; no-op when nothing to move. */
export function createPicking(db, args) {
  return createOrderTransfers(db, args);
}

const stockUnitOf = (db, l) => {
  const p = read(db, 'product', l.product_id);
  return p?.uom_id ?? uomForLegacy(db, p?.uom ?? 'unit')?.id;
};
/** An order-line quantity in the product's stock unit (and back), unrounded. */
export const toStock = (db, l, qty) => (l.uom_id ? convert(db, qty, l.uom_id, stockUnitOf(db, l), { round: false }) : qty);
const fromStock = (db, l, qty) => (l.uom_id ? convert(db, qty, stockUnitOf(db, l), l.uom_id, { round: false }) : qty);
/** The order line a stock move came from (moves of order transfers carry `so_line`), when it still matches. */
const sourceLine = (order, m) => (Number.isInteger(m.so_line) && order.order_line[m.so_line]?.product_id === m.product_id ? m.so_line : null);

/**
 * Add per-product quantities to the order lines' `field` (qty_delivered / qty_invoiced). A delivered move goes whole to
 * the line it came from, more than that line ordered included (Odoo counts a line's own moves); everything else fills
 * the matching lines in order, and what is left goes on the product's last line.
 */
export function linesWithAddedQty(db, order, field, moves) {
  const left = new Map();
  const lines = order.order_line.map((l) => ({ ...l }));
  const room = (l) => toStock(db, l, (Number(l.qty) || 0) - (Number(l[field]) || 0));
  const put = (l, take) => { l[field] = (Number(l[field]) || 0) + fromStock(db, l, take); };
  for (const m of moves) {
    const qty = Number(m.qty) || 0;
    const ix = field === 'qty_delivered' ? sourceLine(order, m) : null;
    if (ix == null) { left.set(m.product_id, (left.get(m.product_id) ?? 0) + (field === 'qty_invoiced' ? toStock(db, m, qty) : qty)); continue; }
    if (qty) put(lines[ix], qty);
  }
  for (const l of lines) {
    const take = Math.max(0, Math.min(room(l), left.get(l.product_id) ?? 0));
    left.set(l.product_id, (left.get(l.product_id) ?? 0) - take);
    if (take) put(l, take);
  }
  // More than was ordered still counts, on the product's last line.
  for (const [productId, over] of left) {
    if (!(over > 1e-9)) continue;
    const line = lines.findLast((l) => l.product_id === productId && !l.is_downpayment);
    if (line) put(line, over);
    left.set(productId, 0);
  }
  // Billing is signed: a product's unlinked credits beyond its unlinked bills (a credit note linked to the order only
  // by its header) take billed quantity back off the matching lines, from the last one backwards, down to zero.
  if (field === 'qty_invoiced') {
    for (const l of [...lines].reverse()) {
      if (l.is_downpayment) continue;
      const n = Math.min(toStock(db, l, Number(l[field]) || 0), -(left.get(l.product_id) ?? 0));
      if (n <= 1e-9) continue;
      left.set(l.product_id, left.get(l.product_id) + n);
      put(l, -n);
    }
  }
  return lines;
}
const addLineQty = (db, model, order, field, moves) => write(db, model, order.id, { order_line: linesWithAddedQty(db, order, field, moves) });

/**
 * Take returned quantities (stock units) back off the order lines' `field`: from the line each move came from, and
 * anything unlinked from the last matching line backwards.
 */
export function linesWithRemovedQty(db, order, field, moves) {
  const left = new Map();
  const lines = order.order_line.map((l) => ({ ...l }));
  const have = (l) => toStock(db, l, Number(l[field]) || 0);
  const take = (l, qty) => { l[field] = (Number(l[field]) || 0) - fromStock(db, l, qty); };
  for (const m of moves) {
    const qty = Number(m.qty) || 0;
    const ix = sourceLine(order, m);
    const here = ix == null ? 0 : Math.min(have(lines[ix]), qty);
    if (here) take(lines[ix], here);
    if (qty - here > 1e-9) left.set(m.product_id, (left.get(m.product_id) ?? 0) + qty - here);
  }
  for (const l of [...lines].reverse()) {
    const n = Math.min(have(l), left.get(l.product_id) ?? 0);
    left.set(l.product_id, (left.get(l.product_id) ?? 0) - n);
    if (n) take(l, n);
  }
  return lines;
}
const removeLineQty = (db, model, order, field, moves) => write(db, model, order.id, { order_line: linesWithRemovedQty(db, order, field, moves) });

/**
 * Why a return cannot be validated with these done quantities: returns of one transfer may not exceed what it moved.
 * A delivery may ship more than its sales order asked for, as in Odoo.
 */
export function overReturnError(db, picking) {
  if (!picking.return_of) return null;
  const done = new Map();
  for (const l of picking.move_ids ?? []) {
    const qty = l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0;
    done.set(l.product_id, (done.get(l.product_id) ?? 0) + qty);
  }
  const name = (id) => read(db, 'product', id)?.name ?? `#${id}`;
  const original = read(db, 'stock.picking', picking.return_of);
  const left = original ? returnableQty(db, original) : new Map();
  // returnableQty already counts this return's demand; its done quantity must fit what that leaves plus the demand.
  for (const l of picking.move_ids ?? []) left.set(l.product_id, (left.get(l.product_id) ?? 0) + (Number(l.qty) || 0));
  const over = [...done].find(([id, qty]) => qty > (left.get(id) ?? 0) + 1e-9);
  return over ? `Returning ${over[1]} ${name(over[0])} is more than ${original?.name ?? 'the original transfer'} has left to return (${left.get(over[0]) ?? 0})` : null;
}

/** What Cancel closes with an order: its transfers not done yet and its draft invoices and credit notes, or bills. */
export function openOrderDocuments(db, model, order) {
  const field = model === 'sale.order' ? 'sale_id' : 'purchase_id';
  const types = model === 'sale.order' ? ['out_invoice', 'out_refund'] : ['in_invoice'];
  return {
    pickings: search(db, 'stock.picking').filter((p) => p[field] === order.id && ['draft', 'waiting', 'ready'].includes(p.state)),
    invoices: search(db, 'account.move').filter((m) => m.state === 'draft' && types.includes(m.move_type) && (m.company_id ?? 1) === (order.company_id ?? 1)
      && (m[field] === order.id || (!m[field] && m.partner_id === order.partner_id && (m.origin || m.invoice_origin) === order.name))),
  };
}

/** Odoo purchase: received goods must be returned, and posted bills refunded, before a purchase order is cancelled. */
function purchaseCancelError(db, order) {
  if ((order.order_line ?? []).some((l) => Number(l.qty_delivered) > 0 && read(db, 'product', l.product_id)?.type !== 'service')) {
    return 'Return the received goods before cancelling the order';
  }
  const moves = search(db, 'account.move').filter((m) => m.move_type === 'in_invoice' && m.state === 'posted' && (m.company_id ?? 1) === (order.company_id ?? 1)
    && (m.purchase_id === order.id || (!m.purchase_id && m.partner_id === order.partner_id && (m.origin || m.invoice_origin) === order.name)));
  const refunds = search(db, 'account.move').filter((m) => m.state === 'posted' && m.move_type === 'in_refund');
  const totalOf = (m) => amounts(m.invoice_line_ids ?? []).total;
  const uncredited = moves.some((m) => {
    const credits = refunds.filter((n) => (n.reversed_entry_id ? n.reversed_entry_id === m.id : n.invoice_origin === m.name)
      && n.partner_id === m.partner_id && (n.company_id ?? 1) === (m.company_id ?? 1) && (n.currency_id ?? null) === (m.currency_id ?? null));
    return totalOf(m) - credits.reduce((sum, n) => sum + totalOf(n), 0) > 0.005;
  });
  return uncredited ? 'Issue a refund for the posted bills before cancelling the order' : null;
}

/**
 * Cancel a sale or purchase order, also once confirmed: its open transfers and draft invoices or bills are cancelled with
 * it. A sales order keeps its done deliveries and posted invoices, as Odoo does (replaces FLOW-017's refusal).
 */
export function cancelOrder(db, model, order) {
  if (order.state === 'cancel') return db;
  const refused = model === 'purchase.order' ? purchaseCancelError(db, order) : null;
  if (refused) throw new Error(refused);
  const { pickings, invoices } = openOrderDocuments(db, model, order);
  let next = pickings.reduce((acc, p) => write(acc, 'stock.picking', p.id, { state: 'cancel' }), db);
  next = invoices.reduce((acc, m) => write(acc, 'account.move', m.id, { state: 'cancel' }), next);
  if (model === 'sale.order' && ['sale', 'done'].includes(order.state)) next = restoreOrderCodes(next, order);
  return write(next, model, order.id, { state: 'cancel' });
}

/** Recompute an order's invoiced quantities from its invoices/bills that are not cancelled (`move` is one of them). */
export function syncInvoicedQty(db, move) {
  const sale = Boolean(move.sale_id);
  const model = sale ? 'sale.order' : 'purchase.order';
  const orders = search(db, model).filter((order) => sale ? order.id === move.sale_id : order.id === move.purchase_id
    || (move.invoice_line_ids ?? []).some((line) => (order.order_line ?? []).some((item) => item.id === purchaseLineId(db, line, move.purchase_id))));
  let next = db;
  for (const order of orders) {
    const { lines, unlinked } = invoicedQtyParts(next, model, order);
    next = write(next, model, order.id, { order_line: lines });
    next = addLineQty(next, model, read(next, model, order.id), 'qty_invoiced', unlinked);
  }
  return next;
}

/**
 * Invoiced quantity per order line over the non-cancelled invoices and refunds of `order` that `include` accepts
 * (refunds count negative): `lines` carry what links to a line, `unlinked` what still fills lines by product.
 */
export function invoicedQtyParts(db, model, order, include = () => true) {
  const sale = model === 'sale.order';
  const field = sale ? 'sale_id' : 'purchase_id';
  const moves = search(db, 'account.move').filter((m) => m.state !== 'cancel' && include(m) && (m[field] === order.id || (!sale && (m.invoice_line_ids ?? []).some((line) => (order.order_line ?? []).some((item) => item.id === purchaseLineId(db, line, m.purchase_id))))));
  const lines = order.order_line.map((line) => ({ ...line, qty_invoiced: 0 }));
  const byKey = new Map(lines.map((line, i) => [sale ? line.sale_line_key : line.id, i]).filter(([key]) => key));
  const unlinked = [];
  for (const m of moves) for (const line of m.invoice_line_ids ?? []) {
    if (line.down_payment_key) continue;
    const qty = (['out_refund', 'in_refund'].includes(m.move_type) ? -1 : 1) * (Number(line.qty) || 0);
    const key = sale ? line.sale_line_key : purchaseLineId(db, line, m.purchase_id);
    const ix = key ? byKey.get(key) : undefined;
    // A down payment line has no product of its own: the bill line linked to it counts as it is.
    if (ix !== undefined && lines[ix].is_downpayment) { lines[ix].qty_invoiced += qty; continue; }
    if (ix !== undefined && lines[ix].product_id === line.product_id) lines[ix].qty_invoiced += fromStock(db, lines[ix], toStock(db, line, qty));
    else if (!key && m[field] === order.id) unlinked.push({ ...line, qty });
  }
  return { lines, unlinked };
}

/** Invoiced quantities of a purchase order's lines counting only the bills and refunds `include` accepts; changes nothing. */
export const purchaseLinesInvoicedOver = (db, order, include) => {
  const { lines, unlinked } = invoicedQtyParts(db, 'purchase.order', order, include);
  return linesWithAddedQty(db, { ...order, order_line: lines }, 'qty_invoiced', unlinked);
};

/** Undeducted posted advances, retaining their original tax and account snapshots. */
function advanceDeductions(db, order, exceptId = null) {
  const moves = search(db, 'account.move').filter((m) => m.sale_id === order.id && m.id !== exceptId && m.state !== 'cancel');
  const balances = new Map();
  for (const m of moves) for (const line of m.invoice_line_ids ?? []) {
    if (!line.down_payment_key) continue;
    if (m.move_type === 'out_invoice' && Number(line.qty) > 0 && m.state === 'posted') {
      balances.set(line.down_payment_key, { line, qty: Number(line.qty) });
    }
  }
  for (const m of moves) for (const line of m.invoice_line_ids ?? []) {
    const balance = balances.get(line.down_payment_key);
    if (!balance) continue;
    if (m.move_type === 'out_refund' && m.state === 'posted') balance.qty -= Number(line.qty) || 0;
    else if (m.move_type === 'out_invoice' && Number(line.qty) < 0) balance.qty += Number(line.qty);
  }
  return [...balances.values()].filter((b) => b.qty > 1e-9).map(({ line, qty }) => ({ ...line, qty: -qty }));
}

/** Whether advances or net billing exceed the order total. */
export function downPaymentOvercommitted(order, moves) {
  if (!order) return false;
  const billed = (select) => moves.reduce((sum, m) => {
    if (m.state === 'posted') return sum + (m.move_type === 'out_refund' ? -1 : 1) * amounts((m.invoice_line_ids ?? []).filter(select)).total;
    if (m.state === 'draft' && m.move_type === 'out_invoice') return sum + amounts((m.invoice_line_ids ?? []).filter((l) => l.down_payment_key && Number(l.qty) > 0 && select(l))).total;
    return sum;
  }, 0);
  const limit = Math.round(amounts(order.order_line).total * 100);
  return Math.round(billed(() => true) * 100) > limit || Math.round(billed((l) => l.down_payment_key) * 100) > limit;
}

function downPaymentLines(db, order, method, input) {
  const amount = parseAmount(input);
  const total = amounts(order.order_line).total;
  if (!(amount > 0) || !(total > 0) || (method === 'percentage' && amount > 100) || (method === 'fixed' && amount > total)) throw new Error('Enter a valid down payment amount');
  const ratio = method === 'percentage' ? amount / 100 : amount / total;
  const company = read(db, 'res.company', order.company_id ?? 1);
  const configured = company?.down_payment_account_id;
  const accountRecord = configured ? read(db, 'account.account', configured) : null;
  if (!accountRecord || accountRecord.active === false || !accountInCompany(accountRecord, order.company_id ?? 1)) throw new Error(`Configure the down payment account on company ${company?.name ?? order.company_id ?? 1}`);
  // The invoice copies the order's fiscal position, so the configured account is mapped once here and posts as stored.
  const account = mapLineAccount(db, order, accountRecord.id);
  const lines = order.order_line.filter((l) => Number(l.qty) > 0).map(({ qty_invoiced, qty_delivered, sale_line_key, purchase_method, product_id, uom_id, ...line }) => ({
    // The advance posts on its own account; the order line's product and unit stay aside so e-invoices can still name the item.
    ...line, name: 'Down Payment', down_payment_product_id: product_id ?? null, down_payment_uom_id: uom_id ?? null, account_id: account, account_fiscal_position_id: order.fiscal_position_id ?? null, qty: Number(line.qty) * ratio, down_payment_key: crypto.randomUUID(),
  }));
  const moves = search(db, 'account.move')
    .filter((m) => m.sale_id === order.id && ['out_invoice', 'out_refund'].includes(m.move_type));
  if (downPaymentOvercommitted(order, [...moves, { state: 'draft', move_type: 'out_invoice', invoice_line_ids: lines }])) {
    throw new Error('Down payment exceeds the remaining order amount');
  }
  return lines;
}

// Rebuild generated deductions against current credits and other invoices, preserving edited regular lines.
export function refreshAdvanceDeductions(db, order, lines, exceptId = null) {
  const regular = lines.filter((l) => !(l.down_payment_key && Number(l.qty) < 0));
  const deductions = advanceDeductions(db, order, exceptId);
  const total = amounts(regular).total;
  const available = -amounts(deductions).total;
  if (!(total > 0 && available > 0)) return regular;
  const scaled = (ratio) => deductions.map((l) => ({ ...l, qty: l.qty * ratio }));
  let ratio = Math.min(1, total / available);
  if (amounts([...regular, ...scaled(ratio)]).total < 0) {
    let low = 0; let high = ratio;
    for (let i = 0; i < 50; i++) {
      const mid = (low + high) / 2;
      if (amounts([...regular, ...scaled(mid)]).total < 0) high = mid; else low = mid;
    }
    ratio = low;
  }
  return [...regular, ...scaled(ratio)];
}

const invoiceableQty = (db, line) => (read(db, 'product', line.product_id)?.invoice_policy === 'delivery' ? Number(line.qty_delivered) || 0 : Number(line.qty) || 0);
export const qtyToInvoice = (db, line, order = null) => {
  if (order && read(db, 'product', line.product_id)?.type === 'combo') {
    const items = (order.order_line ?? []).filter((item) => line.sale_line_key && item.combo_parent_key === line.sale_line_key);
    if (!items.some((item) => qtyToInvoice(db, item) > 1e-9)) return 0;
    // The parent follows its components: invoiceable in proportion to the least-invoiceable one.
    const ratio = Math.min(...items.map((item) => (Number(item.qty) ? invoiceableQty(db, item) / Number(item.qty) : 0)));
    return (Number(line.qty) || 0) * ratio - (Number(line.qty_invoiced) || 0);
  }
  return invoiceableQty(db, line) - (Number(line.qty_invoiced) || 0);
};
/** Combo parents and their components, the lines a confirmed order must keep configured. */
const comboLines = (db, order) => (order?.order_line ?? []).filter((line) => line.combo_parent_key || read(db, 'product', line.product_id)?.type === 'combo')
  .map(({ sale_line_key, combo_parent_key, combo_choice_id, product_id, qty, price_unit, discount }) => ({ sale_line_key, combo_parent_key, combo_choice_id, product_id, qty, price_unit, discount }));

/** Confirmed combo components with delivery or invoicing history must retain their identities. */
const activeComboKeys = (order) => new Set(order?.state === 'sale'
  ? (order.order_line ?? []).filter((line) => line.combo_parent_key && (Number(line.qty_delivered) || Number(line.qty_invoiced))).map((line) => line.combo_parent_key)
  : []);

/** Build the linked lines for one selected product in each choice of a combo. */
export function configureComboLines(db, order, line, selections) {
  const product = read(db, 'product', line.product_id);
  if (product?.type !== 'combo') throw new Error('Select a combo product');
  const choices = product.combo_ids.map((id) => read(db, 'product.combo', id));
  if (choices.some((choice) => !choice)) throw new Error('Select existing combo choices');
  const items = choices.map((choice) => choice.combo_item_ids.find((item) => item.product_id === Number(selections[choice.id])));
  if (items.some((item) => !item)) throw new Error('Select one product for each combo choice');
  if (items.some((item) => read(db, 'product', item.product_id)?.sale_ok === false)) throw new Error('A sellable combo product can only contain sellable products');
  const currency = documentCurrency(db, order);
  const rate = rateAt(db, currency.id, order.date_order ?? today(), order.company_id ?? 1);
  const basePrices = choices.map((choice) => roundCurrency(choice.base_price * rate, currency));
  const totalBase = basePrices.reduce((a, b) => a + b, 0);
  const quantity = Number(line.qty) || 0;
  const stockUom = product.uom_id ?? uomForLegacy(db, product.uom ?? 'unit')?.id;
  const orderUom = line.uom_id ?? stockUom;
  const stockQty = orderUom && stockUom ? convert(db, quantity, orderUom, stockUom, { round: false }) : quantity;
  const listPrice = Number(product.list_price) || 0;
  // Pricelist rules (fixed or percent) are in the company currency, like list_price; convert the result once.
  const unitPrice = roundCurrency((order.pricelist_id ? priceFor(db, order.pricelist_id, product.id, stockQty, listPrice, order.date_order) : listPrice) * rate, currency);
  const price = orderUom && stockUom ? convertPrice(db, unitPrice, stockUom, orderUom) : unitPrice;
  const shares = basePrices.map((base) => roundCurrency(totalBase ? price * base / totalBase : price / choices.length, currency));
  shares[shares.length - 1] += price - shares.reduce((a, b) => a + b, 0);
  const key = line.sale_line_key || crypto.randomUUID();
  const def = productLines('Order Lines', 'list_price');
  const parent = { ...line, sale_line_key: key, price_unit: 0, tax_id: null, tax_ids: [], ...replaceTaxSnapshot(taxSnapshot(null)) };
  const children = items.map((item, index) => {
    const itemLine = def.onchange({ ...def.newLine(order, db), product_id: item.product_id, qty: quantity }, 'product_id', db, order);
    return { ...itemLine, sale_line_key: crypto.randomUUID(), combo_parent_key: key, combo_choice_id: choices[index].id,
      qty: quantity, discount: Number(line.discount) || 0, price_unit: shares[index] + roundCurrency((Number(item.extra_price) || 0) * rate, currency) };
  });
  return [parent, ...children];
}

function comboOrderError(db, order, before = null) {
  const lines = order.order_line ?? [];
  const activeKeys = activeComboKeys(before);
  for (const key of activeKeys) {
    const related = (record) => comboLines(db, record)
      .filter((line) => line.sale_line_key === key || line.combo_parent_key === key)
      .map(stableValue).sort();
    if (stableValue(related(before)) !== stableValue(related(order))) return 'Configure each combo before confirming the order';
  }
  for (const parent of lines.filter((line) => read(db, 'product', line.product_id)?.type === 'combo')) {
    const children = lines.filter((line) => line.combo_parent_key && line.combo_parent_key === parent.sale_line_key);
    if (activeKeys.has(parent.sale_line_key)) continue;
    const product = read(db, 'product', parent.product_id);
    if (!parent.sale_line_key || Number(parent.price_unit) !== 0 || children.length !== product.combo_ids.length) return 'Configure each combo before confirming the order';
    const selections = Object.fromEntries(children.map((line) => [line.combo_choice_id, line.product_id]));
    if (new Set(children.map((line) => line.combo_choice_id)).size !== children.length) return 'Configure each combo before confirming the order';
    const expected = configureComboLines(db, order, parent, selections).slice(1);
    if (expected.some((item) => !children.some((child) => child.combo_choice_id === item.combo_choice_id && child.product_id === item.product_id && Number(child.qty) === item.qty && Math.abs(Number(child.price_unit) - item.price_unit) < 1e-8 && (Number(child.discount) || 0) === item.discount))) return 'Configure each combo before confirming the order';
  }
  if (lines.some((line) => line.combo_parent_key && !lines.some((parent) => parent.sale_line_key === line.combo_parent_key && read(db, 'product', parent.product_id)?.type === 'combo'))) return 'Configure each combo before confirming the order';
  return null;
}

/** The order amount not yet invoiced (draft or posted), as Odoo's amount to invoice. */
function uninvoicedAmount(db, order) {
  const orderCurr = documentCurrency(db, order);
  const companyId = order.company_id ?? 1;
  const billed = order.id == null ? 0 : search(db, 'account.move')
    .filter((m) => m.sale_id === order.id && m.state !== 'cancel' && ['out_invoice', 'out_refund'].includes(m.move_type))
    .reduce((sum, m) => {
      const date = invoiceConversionDate(m);
      const total = amounts(m.invoice_line_ids ?? [], documentCurrency(db, m)).total;
      const inOrderCurr = total * rateAt(db, order.currency_id, date, companyId) / invoiceCurrencyRate(db, m);
      return sum + (m.move_type === 'out_refund' ? -1 : 1) * inOrderCurr;
    }, 0);
  return Math.max(0, roundCurrency(amounts(order.order_line, orderCurr).total - billed, orderCurr));
}

/** Invoice/bill what is not invoiced yet (ordered quantities) and return where to go. */
function invoiceFrom(db, order, moveType, originField, options = {}) {
  const companyId = order.company_id ?? 1;
  const journal = resolveDocumentJournal(db, { move_type: moveType, company_id: companyId }, { required: true }).id;
  const method = options.method ?? 'regular';
  if (!['regular', 'percentage', 'fixed'].includes(method)) throw new Error('Choose a valid invoicing method');
  if (moveType === 'out_invoice' && order.order_line.some((l) => !l.sale_line_key)) {
    db = write(db, 'sale.order', order.id, { order_line: order.order_line.map((l) => ({ ...l, sale_line_key: l.sale_line_key || crypto.randomUUID() })) });
    order = read(db, 'sale.order', order.id);
  }
  const invoiceable = (l) => invoiceableQty(db, l);
  let lines = order.order_line
    .map((l) => ({ ...l, qty: qtyToInvoice(db, l, order) }))
    .filter((l) => l.qty > 0)
    // A line without its own description is labelled with the product, as when the product is picked on the invoice.
    .map(({ qty_invoiced, qty_delivered, purchase_method, ...l }) => (l.name?.trim() || !l.product_id ? l : { ...l, name: read(db, 'product', l.product_id)?.name || '' }))
    // A bill line keeps the link to its order line; receipt and billing bookkeeping stays on the order.
    .map((l) => (moveType === 'in_invoice' ? billLineOf(l) : l));
  if (method !== 'regular') lines = downPaymentLines(db, order, method, options.amount);
  else if (lines.length && moveType === 'out_invoice') {
    if (order.order_line.every((l) => invoiceable(l) >= (Number(l.qty) || 0)) && search(db, 'account.move').some((m) => m.sale_id === order.id && m.move_type === 'out_invoice' && m.state === 'draft' && (m.invoice_line_ids ?? []).some((l) => l.down_payment_key && Number(l.qty) > 0))) throw new Error('Post or cancel the draft down payment before creating the final invoice');
    lines = refreshAdvanceDeductions(db, order, lines);
  }
  if (!lines.length) throw new Error('Nothing left to invoice: everything ordered or delivered is already invoiced');
  const term = read(db, 'account.payment.term', order.payment_term_id);
  const { db: next, id } = create(db, 'account.move', {
    company_id: companyId,
    journal_id: journal ?? null,
    move_type: moveType,
    partner_id: order.partner_invoice_id ?? order.partner_id,
    invoice_date: today(),
    invoice_payment_term_id: term?.id ?? null,
    invoice_date_due: term ? dueDate(term, today()) : addDays(today(), 30),
    invoice_origin: order.name,
    fiscal_position_id: order.fiscal_position_id ?? null,
    ...(order.incoterm_id ? { incoterm_id: order.incoterm_id } : {}),
    incoterm_location: order.incoterm_location ?? null,
    ...(order.currency_id ? { currency_id: order.currency_id } : {}),
    [originField]: order.id,
    invoice_line_ids: lines,
  });
  return { db: syncInvoicedQty(next, read(next, 'account.move', id)), go: `#/accounting/${moveType === 'out_invoice' ? 'invoices' : 'bills'}/${id}` };
}

export function invoiceSelectedSalesOrders(db, ids) {
  const uniqueIds = [...new Set(ids ?? [])];
  if (!uniqueIds.length) throw new Error('Select a confirmed sales order');
  let next = db;
  for (const id of uniqueIds) {
    const order = read(next, 'sale.order', id);
    if (!order || !['sale', 'done'].includes(order.state)) throw new Error('Select a confirmed sales order');
    next = invoiceFrom(next, order, 'out_invoice', 'sale_id').db;
  }
  return next;
}

const orderLines = (label, priceField = 'list_price') => {
  const base = productLines(label, priceField);
  const sale = priceField === 'list_price';
  return { ...base, onchange: (line, key, db, record) => {
    const updated = base.onchange(line, key, db, record);
    // Odoo sale.order.line _compute_customer_lead: a new product brings its Delivery Time.
    const led = sale && key === 'product_id' ? { ...updated, customer_lead: productSaleDelay(db, updated.product_id) } : updated;
    return sale && read(db, 'product', led.product_id)?.type === 'combo'
      ? { ...led, price_unit: 0, tax_id: null, tax_ids: [], ...replaceTaxSnapshot(taxSnapshot(null)) } : led;
  }, fields: { ...base.fields, ...(sale ? { customer_lead: { type: 'integer', label: 'Lead Time', optional: 'hide', help: 'Number of days between the order confirmation and the shipping of the products to the customer', placeholder: 'From product' } } : {}), invoice_legal_notes: { type: 'text', label: 'Legal Notes', hidden: true }, sale_line_key: { type: 'char', label: 'Order Line', readonly: true, hidden: true }, combo_parent_key: { type: 'char', label: 'Order Line', readonly: true, hidden: true }, combo_choice_id: { type: 'many2one', relation: 'product.combo', label: 'Combo Choices', readonly: true, hidden: true }, qty_delivered: { type: 'float', label: 'Delivered', readonly: true }, qty_invoiced: { type: 'float', label: 'Invoiced', readonly: true }, route_id: { type: 'many2one', relation: 'stock.route', label: 'Route', domain: (route) => route.sale_selectable === true }, package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Package' }, procurement_route: { type: 'selection', label: 'Route', hidden: true, readonly: true, options: [['stock', 'From Stock'], ['mto_buy', 'Buy on Order'], ['mto_make', 'Manufacture on Order'], ['mto_resupply', 'Resupply on Order'], ['dropship', 'Dropship']] }, so_line: { type: 'integer', label: 'Order Line', hidden: true } } };
};
const invoiceStatus = (r, confirmed) => {
  if (r.state !== confirmed) return 'no';
  return (r.order_line ?? []).every((l) => (Number(l.qty_invoiced) || 0) >= (Number(l.qty) || 0)) ? 'invoiced' : 'to_invoice';
};
const saleInvoiceStatus = (r, db) => {
  if (r.state !== 'sale' || !r.order_line?.length) return 'no';
  if (r.order_line.some((l) => qtyToInvoice(db, l, r) > 1e-9)) return 'to_invoice';
  return r.order_line.every((l) => (Number(l.qty_invoiced) || 0) >= (Number(l.qty) || 0) - 1e-9) ? 'invoiced' : 'no';
};
const INVOICE_STATUS = [['no', 'Nothing to Invoice'], ['to_invoice', 'To Invoice'], ['invoiced', 'Fully Invoiced']];

/** "Color: Red, Blue; Size: S, M" → [['Red','Blue'], ['S','M']] (empty groups ignored). */
export const parseAttributes = (text = '') => String(text).split(';')
  .map((part) => (part.includes(':') ? part.split(':')[1] : part).split(',').map((v) => v.trim()).filter(Boolean))
  .filter((values) => values.length);

/** Create one product per combination of attribute values (skips combinations that already exist). */
export function generateVariants(db, template) {
  const templateTaxes = { taxes_id: [...(template.taxes_id?.length ? template.taxes_id : template.tax_id != null ? [template.tax_id] : [])], supplier_taxes_id: [...(template.supplier_taxes_id?.length ? template.supplier_taxes_id : template.supplier_tax_id != null ? [template.supplier_tax_id] : [])], sale_tax: template.sale_tax ?? null, purchase_tax: template.purchase_tax ?? null };
  const lines = template.attribute_line_ids ?? [];
  if (lines.length) {
    const groups = [...lines].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).map((line) => {
      const values = (line.value_ids ?? []).map((id) => read(db, 'product.attribute.value', id));
      if (!line.attribute_id || !values.length || values.some((v) => !v || v.attribute_id !== line.attribute_id)) throw new Error('Select values belonging to each attribute');
      return values;
    });
    const combos = groups.reduce((acc, values) => acc.flatMap((c) => values.map((v) => [...c, v])), [[]]);
    const existing = new Set((db.records.product ?? []).filter((p) => p.variant_of === template.id).map((p) => [...(p.variant_value_ids ?? [])].sort((a, b) => a - b).join('|')));
    return combos.reduce((acc, values) => {
      const ids = values.map((v) => v.id).sort((a, b) => a - b);
      if (existing.has(ids.join('|'))) return acc;
      return create(acc, 'product', {
        name: `${template.name} (${values.map((v) => v.name).join(', ')})`,
        default_code: `${template.default_code || `VAR-${template.id}`}-${ids.join('-')}`,
        type: template.type, categ: template.categ, categ_id: template.categ_id, uom: template.uom, uom_id: template.uom_id, uom_po_id: template.uom_po_id,
        list_price: Math.round(((Number(template.list_price) || 0) + values.reduce((s, v) => s + (Number(v.default_extra_price) || 0), 0)) * 100) / 100,
        cost: template.cost, cost_method: template.cost_method, valuation: template.valuation,
        property_account_income_id: template.property_account_income_id, property_account_expense_id: template.property_account_expense_id,
        property_stock_valuation_account_id: template.property_stock_valuation_account_id, property_stock_journal: template.property_stock_journal,
        ...templateTaxes,
        sale_ok: template.sale_ok, purchase_ok: template.purchase_ok, available_in_pos: template.available_in_pos, tag_ids: [...(template.tag_ids ?? [])],
        qty_available: 0, reorder_min: 0, variant_of: template.id, variant_values: values.map((v) => v.name), variant_value_ids: ids,
      }).db;
    }, db);
  }
  const combos = parseAttributes(template.attributes).reduce((acc, values) => acc.flatMap((c) => values.map((v) => [...c, v])), [[]]);
  const existing = new Set((db.records.product ?? []).filter((p) => p.variant_of === template.id).map((p) => (p.variant_values ?? []).join('|')));
  return combos.filter((c) => !existing.has(c.join('|'))).reduce((acc, values, i) => create(acc, 'product', {
    name: `${template.name} (${values.join(', ')})`,
    default_code: template.default_code ? `${template.default_code}-${String(i + 1).padStart(2, '0')}` : '',
    type: template.type, categ: template.categ, uom: template.uom, ...(template.uom_id ? { uom_id: template.uom_id } : {}), ...(template.uom_po_id ? { uom_po_id: template.uom_po_id } : {}), list_price: template.list_price, cost: template.cost,
    ...templateTaxes, qty_available: 0, variant_of: template.id, variant_values: values,
  }).db, db);
}

/** Fallback without the WhatsApp API: open a wa.me chat with the order summary prefilled. */
export function openWhatsApp(db, r) {
  const partner = r.email !== undefined && r.phone !== undefined && !r.partner_id ? r : read(db, 'res.partner', r.partner_id);
  const phone = String(partner?.phone ?? '').replace(/[^\d]/g, '');
  if (!phone) throw new Error('The contact has no phone number');
  const text = r.name && r.amount_total != null ? `${r.name}: ${Number(r.amount_total).toFixed(2)}` : '';
  window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  return { db };
}

const orderState = (labels) => ({ type: 'selection', label: 'Status', tracking: true, options: labels });

const EXCLUDED_PRODUCT_ACCOUNT_TYPES = new Set([
  'asset_receivable', 'liability_payable', 'asset_cash', 'liability_credit_card', 'off_balance',
]);
const productAccountDomain = (account, product) => (
  account.active !== false
  && !EXCLUDED_PRODUCT_ACCOUNT_TYPES.has(account.account_type)
  && (!product?.company_id || accountInCompany(account, product.company_id))
);
const productTaxDomain = (use) => (tax, product) => (
  tax.active !== false
  && tax.type_tax_use === use
  && (!tax.company_id || !product?.company_id || tax.company_id === product.company_id)
);

function normalizeProductTaxVals(vals) {
  if (!vals || typeof vals !== 'object') return vals;
  const next = { ...vals };
  if (('taxes_id' in vals || 'tax_id' in vals) && !('sale_tax' in vals)) next.sale_tax = null;
  if (('supplier_taxes_id' in vals || 'supplier_tax_id' in vals) && !('purchase_tax' in vals)) next.purchase_tax = null;
  if ('taxes_id' in next && !('tax_id' in next)) {
    next.tax_id = next.taxes_id?.[0] ?? null;
  } else if ('tax_id' in next && !('taxes_id' in next)) {
    next.taxes_id = next.tax_id != null ? [next.tax_id] : [];
  } else if ('sale_tax' in next && !('tax_id' in next) && !('taxes_id' in next)) {
    next.tax_id = null;
    next.taxes_id = [];
  }
  if ('supplier_taxes_id' in next && !('supplier_tax_id' in next)) {
    next.supplier_tax_id = next.supplier_taxes_id?.[0] ?? null;
  } else if ('supplier_tax_id' in next && !('supplier_taxes_id' in next)) {
    next.supplier_taxes_id = next.supplier_tax_id != null ? [next.supplier_tax_id] : [];
  } else if ('purchase_tax' in next && !('supplier_tax_id' in next) && !('supplier_taxes_id' in next)) {
    next.supplier_tax_id = null;
    next.supplier_taxes_id = [];
  }
  return next;
}

/** Default sales/purchase taxes from company settings (omitted for combo products, as in Odoo 20). */
export function defaultProductTaxes(db, vals) {
  if (vals?.type === 'combo') {
    return { purchase_ok: false, taxes_id: [], tax_id: null, supplier_taxes_id: [], supplier_tax_id: null };
  }
  if (!db) return { taxes_id: [], tax_id: null, supplier_taxes_id: [], supplier_tax_id: null };
  const activeId = db.settings?.current_company_id ?? getActiveCompany() ?? 1;
  const companies = [read(db, 'res.company', vals?.company_id ?? activeId)].filter(Boolean);
  const collect = (key) => {
    const ids = [];
    for (const company of companies) {
      const id = company?.[key];
      if (!id || ids.includes(id)) continue;
      const tax = read(db, 'account.tax', id);
      if (tax && tax.active !== false) ids.push(id);
    }
    return ids;
  };
  const taxes_id = collect('account_sale_tax_id');
  const supplier_taxes_id = collect('account_purchase_tax_id');
  return {
    taxes_id,
    tax_id: taxes_id[0] ?? null,
    supplier_taxes_id,
    supplier_tax_id: supplier_taxes_id[0] ?? null,
  };
}

export function saleCustomerWarnings(db, order) {
  if (db?.settings?.group_warning_sale !== true) return [];
  const companyId = order?.company_id ?? db.settings?.current_company_id ?? 1;
  const companies = db?.records?.['res.company'] || [];
  const inCompanyScope = (rec) => {
    if (!rec) return false;
    return rec.company_id == null || rec.company_id === false || rec.company_id === '' || rec.company_id === companyId;
  };
  const isEligibleContact = (c) => {
    if (!inCompanyScope(c)) return false;
    return !companies.some((co) => co.id !== companyId && co.partner_id === c.id);
  };
  const partner = order?.partner_id ? read(db, 'res.partner', order.partner_id) : null;
  const parent = isEligibleContact(partner) && partner.parent_id ? read(db, 'res.partner', partner.parent_id) : null;
  const candidates = isEligibleContact(partner) ? (isEligibleContact(parent) ? [partner, parent] : [partner]) : [];
  const seen = new Set();
  const warnings = [];
  for (const p of candidates) {
    const msg = typeof p.sale_warn_msg === 'string' ? p.sale_warn_msg.trim() : '';
    if (!msg) continue;
    const text = p.name ? `${p.name} - ${msg}` : msg;
    if (seen.has(text)) continue;
    seen.add(text);
    warnings.push({ key: `sale_warn_${p.id}`, level: 'warning', message: text });
  }
  const lines = order?.invoice_line_ids ?? order?.order_line ?? [];
  for (const line of lines) {
    if (!line || isSectionOrNote(line) || !line.product_id) continue;
    const product = read(db, 'product', line.product_id);
    if (!inCompanyScope(product)) continue;
    const source = product.variant_of ? read(db, 'product', product.variant_of) : product;
    if (!inCompanyScope(source)) continue;
    const msg = typeof source.sale_line_warn_msg === 'string' ? source.sale_line_warn_msg.trim() : '';
    if (!msg) continue;
    const text = product.name ? `${product.name} - ${msg}` : msg;
    if (seen.has(text)) continue;
    seen.add(text);
    warnings.push({ key: `sale_product_warn_${product.id}`, level: 'warning', message: text });
  }
  return warnings;
}

const missingDone = (l) => l.quantity == null || l.quantity === '';
const withDoneQuantity = (vals) => (vals.move_ids?.some(missingDone)
  ? { ...vals, move_ids: vals.move_ids.map((l) => (missingDone(l) ? { ...l, quantity: Number(l.qty) || 0 } : l)) }
  : vals);
/**
 * A transfer becoming done records the done quantity on every move that lacks one, so the Quantity column reads what
 * was moved. Runs for local writes and for synced diffs alike (a client before this change sent only `qty`).
 */
const completedWithDoneQuantity = (vals, before) => {
  if ((vals.state ?? before?.state) !== 'done' || before?.state === 'done') return vals;
  const moves = vals.move_ids ?? before?.move_ids;
  return moves?.some(missingDone) ? { ...vals, move_ids: withDoneQuantity({ move_ids: moves }).move_ids } : vals;
};

const companyPolicy = (db, id) => read(db, 'res.company', id ?? getActiveCompany() ?? 1)?.picking_policy || 'direct';

/** Without storage locations a transfer shows only a place that is not its operation type's usual one. */
function hidesUsualPlace(db, r, field) {
  if (inventoryFeature(db, 'group_stock_multi_locations')) return false;
  const type = effectivePickingType(db, r ?? {});
  return !r?.[field] || (type != null && r[field] === type[field === 'location_id' ? 'default_location_src_id' : 'default_location_dest_id']);
}

export const salesModels = {
  'stock.picking': {
    label: 'Transfers',
    fields: {
      name: { type: 'char', label: 'Reference', readonly: true },
      picking_type: { type: 'selection', label: 'Operation Type', options: [['incoming', 'Receipt'], ['outgoing', 'Delivery'], ['internal', 'Internal Transfer'], ['dropship', 'Dropship']] },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Contact' },
      origin: { type: 'char', label: 'Source Document' },
      scheduled_date: { type: 'date', label: 'Scheduled Date' },
      date_done: { type: 'date', label: 'Effective Date', readonly: true },
      sale_id: { type: 'many2one', relation: 'sale.order', label: 'Sales Order', readonly: true },
      purchase_id: { type: 'many2one', relation: 'purchase.order', label: 'Purchase Order', readonly: true },
      carrier_id: { type: 'many2one', relation: 'delivery.carrier', label: 'Carrier' },
      location_id: { type: 'many2one', relation: 'stock.location', label: 'Source Location', hideWhen: (r, db) => hidesUsualPlace(db, r, 'location_id') },
      location_dest_id: { type: 'many2one', relation: 'stock.location', label: 'Destination Location', hideWhen: (r, db) => hidesUsualPlace(db, r, 'location_dest_id') },
      carrier_tracking_ref: { type: 'char', label: 'Tracking Reference' },
      // Odoo stock.picking owner_id (Consignment): the goods of a receipt become this partner's when it is validated.
      owner_id: { type: 'many2one', relation: 'res.partner', label: 'Assign Owner', help: 'When validating the transfer, the products will be assigned to this owner.',
        hideWhen: (r, db) => !r?.owner_id && (!consignmentOn(db) || r?.picking_type !== 'incoming') },
      delivery_email: { type: 'selection', label: 'Confirmation Email', options: DELIVERY_MAIL_STATES, readonly: true, hideWhen: (r) => !r.delivery_email },
      delivery_sms: { type: 'selection', label: 'Confirmation SMS', options: DELIVERY_MAIL_STATES, readonly: true, hideWhen: (r) => !r.delivery_sms },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['waiting', 'Waiting'], ['ready', 'Ready'], ['done', 'Done'], ['cancel', 'Cancelled']] },
      // Odoo's two waiting states: the stored `waiting` reads as "Waiting Another Operation" while an earlier step or the
      // order's procurement must bring the goods first (picking.js waitsAnotherOperation). Lazy: it checks the lines (and
      // the order's purchases or manufacturing), so lookups that only validate, return or reserve never compute it.
      display_state: { type: 'selection', label: 'Status', readonly: true, lazy: true, options: PICKING_DISPLAY_STATES, compute: (r, db) => pickingDisplayState(db, r) },
      priority: { type: 'priority', label: 'Priority' },
      move_type: { type: 'selection', label: 'Shipping Policy', options: SHIPPING_POLICIES, help: 'It specifies goods to be delivered partially or all at once', hideWhen: (r) => r.picking_type === 'incoming' },
      backorder_id: { type: 'many2one', relation: 'stock.picking', label: 'Back Order of', readonly: true },
      return_of: { type: 'many2one', relation: 'stock.picking', label: 'Return of', readonly: true },
      note: { type: 'text', label: 'Note' },
      move_ids: {
        type: 'one2many',
        label: 'Operations',
        // qty is the demand; quantity is what was actually done (empty = all of the demand). auto_qty is the part of it a
        // partial reservation holds (picking.js heldQty): while quantity equals it, the next reservation may raise both.
        columnsFor: (record, db) => {
          const moves = record?.move_ids ?? [];
          const hasAny = (...keys) => moves.some((m) => keys.some((k) => Boolean(m?.[k])));
          const showLots = inventoryFeature(db, 'group_stock_production_lot');
          const showPkgs = inventoryFeature(db, 'group_stock_tracking_lot');
          const showLocs = inventoryFeature(db, 'group_stock_multi_locations');
          const fields = models['stock.picking']?.fields?.move_ids?.fields ?? {};
          return Object.entries(fields).filter(([k]) => {
            if (k === 'lot_name' || k === 'lot_id') return showLots || hasAny('lot_name', 'lot_id');
            // Expiration Dates off: Odoo's move lines have no expiration date (product_expiry adds it).
            if (k === 'expiration_date') return inventoryFeature(db, 'module_product_expiry') && (showLots || hasAny('expiration_date'));
            if (k === 'package_id' || k === 'result_package_id') return showPkgs || hasAny(k);
            if (k === 'location_id' || k === 'location_dest_id') return showLocs || hasAny(k);
            if (k === 'owner_id') return (consignmentOn(db) && record?.picking_type !== 'incoming') || hasAny(k);
            return true;
          });
        },
        fields: {
          product_id: { type: 'many2one', relation: 'product', label: 'Product' },
          qty: { type: 'float', label: 'Demand', digits: [2, 5], shownValue: (v, line, db) => shownQty(db, line, v), typedValue: (v, line, db) => storedQty(db, line, v) },
          quantity: { type: 'float', label: 'Quantity', digits: [2, 5], shownValue: (v, line, db) => shownQty(db, line, v), typedValue: (v, line, db) => storedQty(db, line, v) },
          unit_id: {
            type: 'many2one',
            relation: 'uom.uom',
            label: 'Unit',
            domain: (u, line, db) => u.active !== false && lineUnitFits(db, line?.product_id, u.id),
            shownValue: (_unit, line, db) => lineUnitId(db, line),
            emptyRecord: (line, db) => stockUnit(db, line?.product_id),
            readonly: (line) => Boolean(line?.parent_state && line.parent_state !== 'draft'),
          },
          auto_qty: { type: 'float', label: 'Reserved Quantity', hidden: true, readonly: true },
          location_id: { type: 'many2one', relation: 'stock.location', label: 'Source Location', hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_multi_locations') && !r?.location_id, domain: (loc, line, db) => loc.active !== false && loc.usage === 'internal' && (loc.company_id ?? 1) === (line?.company_id ?? 1) && (!line?.parent_location_id || isLocationDescendantOrSelf(db, loc.id, line.parent_location_id)) },
          location_dest_id: { type: 'many2one', relation: 'stock.location', label: 'Destination Location', hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_multi_locations') && !r?.location_dest_id, domain: (loc, line, db) => loc.active !== false && (loc.company_id ?? 1) === (line?.company_id ?? 1) && (!line?.parent_location_dest_id || isLocationDescendantOrSelf(db, loc.id, line.parent_location_dest_id)) },
          lot_name: { type: 'char', label: 'Lot/Serial Number', hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_production_lot') && !r?.lot_name && !r?.lot_id },
          expiration_date: { type: 'date', label: 'Expiration Date', hideWhen: (r, db) => !inventoryFeature(db, 'module_product_expiry') || (!inventoryFeature(db, 'group_stock_production_lot') && !r?.expiration_date) },
          package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Source Package', hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_tracking_lot') && !r?.package_id },
          result_package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Destination Package', hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_tracking_lot') && !r?.result_package_id },
          // Odoo stock.move.line owner_id: whose stock the line takes; the reservation fills it from the stock it found.
          owner_id: { type: 'many2one', relation: 'res.partner', label: 'From Owner', help: 'When validating the transfer, the products will be taken from this owner.', hideWhen: (r, db) => !consignmentOn(db) && !r?.owner_id },
          procurement_route: { type: 'selection', label: 'Route', hidden: true, options: [['stock', 'From Stock'], ['mto_buy', 'Buy on Order'], ['mto_make', 'Manufacture on Order'], ['mto_resupply', 'Resupply on Order'], ['dropship', 'Dropship']] },
          so_line: { type: 'integer', label: 'Order Line', hidden: true },
          po_line: { type: 'integer', label: 'Order Line', hidden: true },
          allocated_from: { type: 'integer', label: 'Allocated From', hidden: true, copy: false },
        },
        onchange: keepShownQuantities,
        newLine: () => ({ product_id: null, qty: 1, quantity: null, unit_id: null, lot_name: '', location_dest_id: null }),
      },
    },
    defaults: () => ({ picking_type: 'outgoing', scheduled_date: today(), state: 'draft', move_ids: [] }),
    prepareCreate: (db, vals) => ({ db, vals: completedWithDoneQuantity(vals, null) }),
    finalizeWrite: (db, vals, before) => completedWithDoneQuantity(withPolicyState(db, withHoldsInDemand(vals), before), before),
    protectDelete: (db, r) => {
      if (r.state === 'done') return 'Completed transfers cannot be deleted; create a return instead';
      if ((db.records['stock.picking'] ?? []).some((p) => p.move_orig_picking_id === r.id)) return 'Referenced transfers cannot be deleted';
      return null;
    },
    guard: (db, before, r) => before?.state === 'done' && ['name', 'state', 'picking_type', 'company_id', 'partner_id', 'origin', 'scheduled_date', 'date_done', 'location_id', 'location_dest_id', 'move_ids', 'sale_id', 'purchase_id', 'return_of', 'backorder_id', 'move_orig_picking_id', 'warehouse_id', 'warehouse_route', 'carrier_id', 'carrier_tracking_ref', 'owner_id'].some((key) => stableValue(before[key]) !== stableValue(r[key]))
      ? 'Completed transfers cannot be changed; create a return instead'
      // Validation and returns follow these links, so they stay as the transfer was made with them.
      : before && ['purchase_id', 'return_of', ...(before.purchase_id ? ['picking_type'] : [])].some((key) => (before[key] ?? null) !== (r[key] ?? null))
        ? 'A transfer keeps the purchase order, its operation type and the transfer it was created from' : consignmentGuard(db, before, r) ?? deliveryMailGuard(db, before, r) ?? deliverySmsGuard(db, before, r) ?? lineUnitError(db, before, r),
    filters: [
      [{ id: 'receipts', label: 'Receipts', fn: (r) => r.picking_type === 'incoming' }, { id: 'deliveries', label: 'Deliveries', fn: (r) => r.picking_type === 'outgoing' }],
      [{ id: 'ready', label: 'Ready', fn: (r) => r.state === 'ready' }, { id: 'waiting', label: 'Waiting', fn: (r) => r.state === 'waiting' }, { id: 'late', label: 'Late', fn: (r) => ['ready', 'waiting'].includes(r.state) && Boolean(r.scheduled_date) && r.scheduled_date < today() }, { id: 'backorders', label: 'Backorders', fn: (r) => ['ready', 'waiting'].includes(r.state) && Boolean(r.backorder_id) }],
    ],
    groupBys: ['picking_type', 'display_state', 'partner_id', 'scheduled_date'],
    kanban: { groupBy: 'display_state', title: 'name', lines: ['partner_id', 'origin', 'scheduled_date'], badge: 'picking_type', priority: 'priority' },
    list: ['name', 'partner_id', 'origin', 'scheduled_date', 'picking_type', 'display_state'],
    views: ['list', 'kanban', 'calendar'],
    calendar: { date: 'scheduled_date' },
    form: {
      statusbar: 'state',
      // Odoo shows Draft, Waiting, Ready and Done, and "Waiting Another Operation" or Cancelled only on such a transfer.
      statusbarFor: 'display_state',
      statusbarHide: ['cancel', 'waiting_another'],
      lockedWhen: (r) => ['done', 'cancel'].includes(r.state),
      buttons: [
        // Planning a transfer also creates the quality checks its control points require.
        { label: 'Mark as Todo', primary: true, when: (r) => r.state === 'draft', run: (db, r) => {
          if (!(r.move_ids ?? []).length) throw new Error('Add at least one product to the transfer');
          const method = effectivePickingType(db, r)?.reservation_method ?? 'at_confirm';
          const reserved = ['outgoing', 'internal'].includes(r.picking_type) && method !== 'at_confirm'
            ? write(db, 'stock.picking', r.id, { state: 'waiting' })
            : reservePicking(db, r);
          return { db: createChecks(reserved, read(reserved, 'stock.picking', r.id)) };
        } },
        { label: 'Check Availability', primary: true, when: isShort, run: (db, r) => ({ db: reservePicking(db, r) }) },
        {
          // Done quantities below the demand ask whether the rest becomes a backorder (Odoo's backorder wizard).
          label: 'Validate', primary: true, when: (r) => ['ready', 'waiting'].includes(r.state),
          // The server replays a synced validation on the client's date, so both value it at the same rate.
          run: (db, r, _answers, { date = today(), backorder } = {}) => {
            const previousCompany = getActiveCompany();
            if (previousCompany && previousCompany !== (r.company_id ?? 1)) throw new Error('Transfer is not accessible in this company');
            setActiveCompany(r.company_id ?? 1);
            try {
              const quality = canValidatePicking(db, r);
              if (!quality.ok) throw new Error(`${quality.pending} quality check(s) still to do before validating`);
              const over = overReturnError(db, r);
              if (over) throw new Error(over);
              const out = validatePicking(db, r, { ...(backorder !== undefined ? { backorder } : {}), date, apply: (d, p, sign) => {
                const original = p.return_of ? read(d, 'stock.picking', p.return_of) : null;
                if (p.picking_type === 'dropship') {
                  let nextD = d;
                  const company = p.company_id ?? getActiveCompany() ?? 1;
                  const moveIds = [];
                  for (const m of p.move_ids) {
                    const product = read(nextD, 'product', m.product_id);
                    checkTrackedLine(product, m);
                    if (product?.tracking && product.tracking !== 'none') {
                      let lot = (nextD.records['stock.lot'] ?? []).find((l) => l.product_id === product.id && l.name === m.lot_name && (l.company_id ?? 1) === company);
                      checkLotPermission(nextD, p, lot ?? null, 1);
                      if (!lot) {
                        const createdLot = create(nextD, 'stock.lot', { name: m.lot_name, product_id: product.id, company_id: company, qty: 0, expiration_date: m.expiration_date || null });
                        nextD = createdLot.db;
                        lot = read(nextD, 'stock.lot', createdLot.id);
                      }
                      // Odoo stock_dropshipping stock.move.line._action_done: the dropship's customer (the purchase's
                      // drop-ship address, else the sale's delivery address, else the transfer's partner) joins the lot's customers.
                      if (!p.return_of && m.lot_name && (m.quantity == null || m.quantity === '' ? Number(m.qty) || 0 : Number(m.quantity) || 0) > 0) nextD = addLotCustomer(nextD, lot.id, dropshipCustomer(nextD, p));
                      moveIds.push({ ...m, lot_id: lot.id });
                    } else moveIds.push(m);
                  }
                  return { db: nextD, move_ids: moveIds };
                }
                const po = read(d, 'purchase.order', p.purchase_id) || search(d, 'purchase.order').find((o) => o.name === p.origin);
                // Receipts are valued in the receiving company's currency, so a foreign purchase price is converted at the receipt date.
                const poRate = po ? rateAt(d, po.currency_id, date, po.company_id) : 1;
                const purchase = (po?.order_line ?? []).map((l) => {
                  const product = read(d, 'product', l.product_id);
                  const stock = product?.uom_id ?? uomForLegacy(d, product?.uom ?? 'unit')?.id;
                  const remaining = Math.max(0, Number(l.qty) - (Number(l.qty_delivered) || 0));
                  return { ...l, remaining: l.uom_id ? convert(d, remaining, l.uom_id, stock, { round: false }) : remaining,
                    price_unit: (l.uom_id ? convertPrice(d, l.price_unit, l.uom_id, stock) : Number(l.price_unit)) / poRate };
                });
                const billed = [];
                if (po && sign > 0 && !original) for (const bill of (d.records['account.move'] ?? []).filter((b) => b.purchase_id === po.id && b.move_type === 'in_invoice' && b.state === 'posted' && (b.company_id ?? 1) === (p.company_id ?? 1)).sort((a, b) => a.id - b.id)) {
                  const bound = new Map();
                  for (const move of d.records['stock.move'] ?? []) for (const link of move.invoice_links ?? []) if (link.invoice_id === bill.id) bound.set(move.product_id, (bound.get(move.product_id) ?? 0) + Number(link.qty || 0));
                  for (const allocation of bill.stock_allocations ?? []) {
                    if (allocation.layer_id || !(allocation.qty > 0)) continue;
                    const skip = Math.min(allocation.qty, bound.get(allocation.product_id) ?? 0);
                    bound.set(allocation.product_id, (bound.get(allocation.product_id) ?? 0) - skip);
                    if (allocation.qty > skip) billed.push({ product_id: allocation.product_id, remaining: allocation.qty - skip, unit_cost: allocation.value / allocation.qty });
                  }
                }
                const lines = p.move_ids.map((m, pickingLine) => {
                  const prod = read(d, 'product', m.product_id);
                  const company = p.company_id ?? 1;
                  const retLot = prod?.lot_valuated ? (m.lot_id ? read(d, 'stock.lot', m.lot_id) : findLotByName(d, prod.id, m.lot_name, company)) : null;
                  const source = original && search(d, 'stock.valuation.layer').filter((l) => l.picking_id === original.id && l.product_id === m.product_id && !l.opening && (!retLot || l.lot_id === retLot.id));
                  const qty = source?.reduce((s, l) => s + Math.abs(l.quantity), 0);
                  let left = Number(m.qty);
                  let value = 0;
                  for (const l of purchase.filter((l) => l.product_id === m.product_id)) {
                    const take = Math.min(left, l.remaining);
                    let unpriced = take;
                    for (const allocation of billed.filter((a) => a.product_id === m.product_id && a.remaining > 0)) {
                      const part = Math.min(unpriced, allocation.remaining);
                      value += part * allocation.unit_cost;
                      allocation.remaining -= part;
                      unpriced -= part;
                      if (unpriced <= 1e-8) break;
                    }
                    value += unpriced * Number(l.price_unit);
                    l.remaining -= take;
                    left -= take;
                  }
                  const unit_cost = qty ? source.reduce((s, l) => s + Math.abs(l.value), 0) / qty
                    : po ? (value + left * (Number(read(d, 'product', m.product_id)?.cost) || 0)) / Number(m.qty) : undefined;
                  const hasOutput = Boolean(prod && productProperty(d, prod, 'property_stock_account_output_categ_id', p.company_id ?? 1));
                  // A return books against its chain's own side: the customer's (output or COGS), a return of a customer
                  // return included, or the vendor's (input), a return of a vendor return included.
                  return { ...m, location_id: sign > 0 ? lineDestination(p, m) : m.location_id ?? p.location_id ?? null, package_id: sign > 0 ? (m.result_package_id || null) : (m.package_id || null), unit_cost, valuation_options: { pickingLine, ...(original ? { counterpart_role: rootPickingType(d, p) === 'outgoing' ? (hasOutput ? 'output' : 'cogs') : 'input' } : {}) } };
                });
                // Goods owned by another partner move on their owner's quants and are not valued (stock_account _get_in/out_move_lines).
                const owned = (l) => consigned(d, lineOwner(p, l), p.company_id ?? 1);
                const stocked = applyLots(d, p, sign || 0);
                const unvalued = lines.filter(owned).map((l) => ({ ...l, owner_id: lineOwner(p, l), company_id: p.company_id ?? 1 }));
                return moveValued(unvalued.length && sign ? moveStock(stocked, unvalued, sign) : stocked, lines.filter((l) => !owned(l)), sign, { date, reference: p.name, pickingId: p.id,
                  stockLine: { company_id: p.company_id } });
              } });
              let next = out.db;
              // A return takes its quantities back off the order; a return of a return delivers or receives them again.
              const adjust = reversesFlow(next, r) ? removeLineQty : addLineQty;
              if (r.sale_id) next = adjust(next, 'sale.order', read(next, 'sale.order', r.sale_id), 'qty_delivered', out.done);
              if (r.purchase_id && (!r.sale_id || r.picking_type === 'dropship')) {
                const po = read(next, 'purchase.order', r.purchase_id);
                const moves = r.picking_type === 'dropship' ? out.done.map((m) => ({ ...m, so_line: m.po_line })) : out.done;
                next = adjust(next, 'purchase.order', po, 'qty_delivered', moves);
                const updated = read(next, 'purchase.order', r.purchase_id);
                next = write(next, 'purchase.order', r.purchase_id, { receipt_done: updated.order_line.every((l) => Number(l.qty_delivered || 0) >= Number(l.qty || 0)) });
                if (updated.sale_id && r.picking_type !== 'dropship') {
                  for (const waiting of search(next, 'stock.picking').filter((p) => p.sale_id === updated.sale_id && isShort(p) && !p.move_orig_picking_id)) next = reservePicking(next, waiting);
                }
              }
              // A routed step does this itself, after its next step took the goods.
              if (!r.warehouse_route) {
                next = reserveAllocated(next, read(next, 'stock.picking', r.id), out.done).db;
                if (r.picking_type === 'incoming') next = reserveArrivals(next, r.company_id ?? 1, arrivedWith(r, out.done));
              }
              return { db: reconcileSaleInterim(next, r.sale_id) };
            } finally { setActiveCompany(previousCompany); }
          },
        },
        { label: 'Return', when: (r) => r.state === 'done', run: (db, r) => { const out = returnPicking(db, r); return { db: out.db, go: `#/inventory/transfers/${out.id}` }; } },
        { label: 'Cancel', vals: { state: 'cancel' }, when: (r) => ['draft', 'waiting', 'ready'].includes(r.state) },
      ],
      title: 'name',
      warnings: (r, db) => pickingInstructions(db, r),
      groups: [['partner_id', 'picking_type', 'origin', 'location_id', 'location_dest_id'], ['scheduled_date', 'date_done', 'owner_id', 'priority', 'move_type', 'carrier_id', 'carrier_tracking_ref', 'delivery_email', 'delivery_sms', 'backorder_id', 'return_of']],
      tabs: [{ label: 'Operations', fields: ['move_ids'] }, { label: 'Note', fields: ['note'] }],
      ribbon: (r) => (r.state === 'waiting' ? (r.display_state === 'waiting_another' ? 'Waiting Another Operation' : 'Waiting') : null),
      chatter: true,
    },
  },

  product: {
    label: 'Products',
    fields: {
      name: { type: 'char', label: 'Product Name', required: true },
      default_code: { type: 'char', label: 'Internal Reference', optional: 'show' },
      // Egyptian Tax Authority item coding: GS1 barcode or the company's registered EGS code.
      eta_item_type: { type: 'selection', label: 'ETA Item Type', optional: 'hide', options: [['GS1', 'GS1'], ['EGS', 'EGS']], hideWhen: notEgyptProduct },
      eta_item_code: { type: 'char', label: 'ETA Item Code', optional: 'hide', hideWhen: notEgyptProduct },
      barcode: { type: 'char', label: 'Barcode', optional: 'hide', hideWhen: (r) => ['service', 'combo'].includes(r?.type) },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, optional: 'hide', placeholder: 'Visible to all' },
      is_favorite: { type: 'boolean', label: 'Favorite', widget: 'boolean_favorite' },
      sale_ok: { type: 'boolean', label: 'Can be Sold' },
      purchase_ok: { type: 'boolean', label: 'Can be Purchased', hideWhen: (r) => r?.type === 'combo' },
      available_in_pos: { type: 'boolean', label: 'Available in POS' },
      can_be_expensed: { type: 'boolean', label: 'Can be Expensed' },
      invoice_policy: { type: 'selection', label: 'Invoicing Policy', options: [['order', 'Ordered quantities'], ['delivery', 'Delivered quantities']] },
      // Odoo 20 sale product.template sale_delay: the days promised to the customer between confirmation and delivery.
      sale_delay: { type: 'integer', label: 'Delivery Time', help: "Delivery lead time, in days. It's the number of days, promised to the customer, between the confirmation of the sales order and the delivery.", hideWhen: (r) => r?.sale_ok === false || r?.type !== 'goods' || !!r?.variant_of },
      sale_line_warn_msg: { type: 'text', label: 'Warning on Sales Orders and Customer Invoices', placeholder: 'Type a warning message…', showLabel: true, hideWhen: (r, db) => db?.settings?.group_warning_sale !== true || !!r?.variant_of },
      sale_tax: { type: 'float', label: 'Sales Tax %', hidden: true },
      purchase_tax: { type: 'float', label: 'Purchase Tax %', hidden: true },
      tax_id: { type: 'many2one', relation: 'account.tax', label: 'Sales Taxes', hidden: true },
      supplier_tax_id: { type: 'many2one', relation: 'account.tax', label: 'Purchase Taxes', hidden: true },
      taxes_id: {
        type: 'many2many',
        relation: 'account.tax',
        label: 'Sales Taxes',
        widget: 'many2many_tags',
        domain: productTaxDomain('sale'),
        valueFallback: (p) => (p.tax_id != null ? [p.tax_id] : []),
        hideWhen: (r) => r?.type === 'combo',
      },
      supplier_taxes_id: {
        type: 'many2many',
        relation: 'account.tax',
        label: 'Purchase Taxes',
        widget: 'many2many_tags',
        domain: productTaxDomain('purchase'),
        valueFallback: (p) => (p.supplier_tax_id != null ? [p.supplier_tax_id] : []),
        hideWhen: (r) => !r?.purchase_ok || r?.type === 'combo',
      },
      property_account_income_id: { type: 'many2one', relation: 'account.account', label: 'Income Account', placeholder: 'From Category', domain: productAccountDomain },
      property_account_expense_id: { type: 'many2one', relation: 'account.account', label: 'Expense Account', placeholder: 'From Category', domain: productAccountDomain },
      description: { type: 'text', label: 'Internal Notes' },
      type: { type: 'selection', label: 'Product Type', options: [['goods', 'Goods'], ['service', 'Service'], ['combo', 'Combo']], optional: 'hide' },
      combo_ids: { type: 'many2many', relation: 'product.combo', label: 'Combo Choices', widget: 'many2many_tags', hideWhen: (r) => r?.type !== 'combo' },
      is_storable: { type: 'boolean', label: 'Track Inventory' },
      categ: { type: 'char', label: 'Category', optional: 'hide' },
      pos_categ_ids: { type: 'many2many', relation: 'pos.category', label: 'Point of Sale Categories' },
      // Odoo product.template route_ids: routes applicable on products (or already on the product, e.g. Buy or
      // Manufacture with Replenish on Order, as products that bought or manufactured on order were migrated).
      route_ids: { type: 'many2many', relation: 'stock.route', label: 'Routes', widget: 'many2many_tags', domain: (route, r) => route.product_selectable === true || (r?.route_ids ?? []).includes(route.id) },
      weight: { type: 'float', label: 'Weight (kg)' },
      volume: { type: 'float', label: 'Volume' },
      landed_cost_ok: { type: 'boolean', label: 'Landed Cost' },
      split_method_landed_cost: {
        type: 'selection', label: 'Default Split Method', options: LANDED_SPLIT_METHODS,
        hideWhen: (r) => !r?.landed_cost_ok,
      },
      landed_cost_on_product_ids: {
        type: 'many2many', relation: 'product', label: 'Apply Landed Cost On', widget: 'many2many_tags',
        domain: (p, r) => p.type === 'goods' && (!p.company_id || !r?.company_id || p.company_id === r.company_id),
        hideWhen: (r) => !r?.landed_cost_ok,
      },
      vendor_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor' },
      tracking: { type: 'selection', label: 'Tracking', options: [['none', 'No Tracking'], ['lot', 'By Lots'], ['serial', 'By Unique Serial Number']], hideWhen: (r, db) => !inventoryFeature(db, 'group_stock_production_lot') && !(r?.tracking && r.tracking !== 'none') },
      lot_valuated: { type: 'boolean', label: 'Valuation by Lot/Serial Number', hideWhen: (r, db) => (!inventoryFeature(db, 'group_stock_production_lot') && !r?.lot_valuated) || r?.type !== 'goods' || !['lot', 'serial'].includes(r?.tracking) },
      uom: { type: 'selection', label: 'Unit of Measure', options: [['unit', 'Units'], ['kg', 'kg'], ['m', 'm'], ['l', 'L'], ['hour', 'Hours'], ['box', 'Box']] },
      uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Stock / Sales Unit', optional: 'show' },
      uom_po_id: { type: 'many2one', relation: 'uom.uom', label: 'Purchase Unit' },
      attributes: { type: 'char', label: 'Attributes' },
      variant_of: { type: 'many2one', relation: 'product', label: 'Variant of', readonly: true },
      variant_values: { type: 'tags', label: 'Variant Values', readonly: true },
      list_price: { type: 'monetary', label: 'Sales Price', optional: 'show' },
      cost: { type: 'monetary', label: 'Cost', optional: 'show', hideWhen: (r) => r?.type === 'combo' },
      qty_available: { type: 'float', label: 'On Hand', readonly: true, optional: 'show' },
      reorder_min: { type: 'float', label: 'Min. Quantity' },
      reorder_max: { type: 'float', label: 'Max. Quantity' },
      below_min: { type: 'boolean', label: 'Below Minimum', compute: (r, db) => (db.records['stock.warehouse.orderpoint'] ?? []).some((op) => op.product_id === r.id && op.active !== false && (op.qty_forecast < op.product_min_qty || Number(r.qty_available) < Number(op.product_min_qty))) },
      website_published: { type: 'boolean', label: 'Sold Online' },
    },
    prepareCreate: (db, vals) => {
      const routed = productRouteVals(db, normalizeProductTaxVals(vals));
      const normalized = routed.vals;
      const trackedGoods = (normalized?.type ?? 'goods') === 'goods' && ['lot', 'serial'].includes(normalized?.tracking);
      return { db: routed.db, vals: !trackedGoods && normalized?.lot_valuated ? { ...normalized, lot_valuated: false } : normalized };
    },
    prepareWrite: (db, vals, before) => productRouteVals(db, normalizeProductTaxVals(vals), before),
    createDefaults: (db, vals) => defaultProductTaxes(db, vals),
    onchange: (r, key) => {
      if (key === 'type' && r.type === 'combo') {
        return { purchase_ok: false, taxes_id: [], tax_id: null, supplier_taxes_id: [], supplier_tax_id: null, sale_tax: null, purchase_tax: null, lot_valuated: false };
      }
      if (['tracking', 'type'].includes(key) && (r.type !== 'goods' || !['lot', 'serial'].includes(r.tracking))) {
        return { lot_valuated: false };
      }
      if (key === 'landed_cost_ok' && r.landed_cost_ok && !r.split_method_landed_cost) {
        return { split_method_landed_cost: 'equal' };
      }
      if (key === 'taxes_id') return { tax_id: r.taxes_id?.[0] ?? null };
      if (key === 'tax_id') return { taxes_id: r.tax_id != null ? [r.tax_id] : [] };
      if (key === 'supplier_taxes_id') return { supplier_tax_id: r.supplier_taxes_id?.[0] ?? null };
      if (key === 'supplier_tax_id') return { supplier_taxes_id: r.supplier_tax_id != null ? [r.supplier_tax_id] : [] };
      return {};
    },
    guard: (db, before, r) => {
      if (before?.sale_delay !== r.sale_delay && leadDaysError(r.sale_delay)) return leadDaysError(r.sale_delay);
      if (r.type === 'combo') {
        if (r.purchase_ok) return 'Combo products cannot be purchased';
        if (r.taxes_id?.length || r.tax_id != null || r.supplier_taxes_id?.length || r.supplier_tax_id != null || Number(r.sale_tax) || Number(r.purchase_tax)) {
          return 'Combo products cannot have taxes';
        }
        if (r.attribute_line_ids?.length || parseAttributes(r.attributes).length) {
          return 'Combo products cannot have attributes';
        }
      }
      if (r.type === 'combo' && (r.is_storable || (r.tracking && r.tracking !== 'none'))) return 'A combo product cannot be stockable or tracked';
      if (r.type === 'combo' && !r.combo_ids?.length) return 'A combo product must contain at least 1 combo choice';
      if (r.type === 'combo' && (r.combo_ids ?? []).some((id) => !read(db, 'product.combo', id))) return 'Select existing combo choices';
      if (r.type === 'combo' && r.sale_ok !== false && r.combo_ids.some((id) => read(db, 'product.combo', id).combo_item_ids.some((item) => read(db, 'product', item.product_id)?.sale_ok === false))) return 'A sellable combo product can only contain sellable products';
      for (const id of [...(r.taxes_id ?? []), r.tax_id, ...(r.supplier_taxes_id ?? []), r.supplier_tax_id]) {
        if (id == null || id === '') continue;
        const tax = read(db, 'account.tax', id);
        if (!tax) return 'Select an existing tax';
        if (r.company_id && tax.company_id && tax.company_id !== r.company_id) return 'Tax belongs to another company';
      }
      if (r.lot_valuated && (r.type !== 'goods' || !['lot', 'serial'].includes(r.tracking))) {
        return 'Only goods tracked by lot or serial number can be valued by lot';
      }
      for (const id of r.landed_cost_on_product_ids ?? []) {
        const target = read(db, 'product', id);
        if (!target || target.type !== 'goods') return 'Apply Landed Cost On only accepts goods';
        if (r.company_id && target.company_id && target.company_id !== r.company_id) return 'Apply Landed Cost On product belongs to another company';
      }
      if (!r.uom_po_id) return null;
      const stock = r.uom_id ? read(db, 'uom.uom', r.uom_id) : uomForLegacy(db, r.uom ?? 'unit');
      const purchase = read(db, 'uom.uom', r.uom_po_id);
      return !stock || !purchase ? 'Select existing stock and purchase units of measure'
        : stock.category_id !== purchase.category_id ? 'Stock and purchase units must belong to the same category' : null;
    },
    defaults: () => ({ type: 'goods', uom: 'unit', list_price: 0, cost: 0, qty_available: 0, lot_valuated: false, sale_ok: true, purchase_ok: true, invoice_policy: 'order', pos_categ_ids: [], taxes_id: [], supplier_taxes_id: [], combo_ids: [] }),
    filters: [
      [{ id: 'goods', label: 'Goods', fn: (r) => r.type === 'goods' }, { id: 'services', label: 'Services', fn: (r) => r.type === 'service' }, { id: 'combo', label: 'Combo', fn: (r) => r.type === 'combo' }],
      [{ id: 'low', label: 'Below Minimum', fn: (r) => r.type === 'goods' && Boolean(r.below_min) }],
      [{ id: 'sale_ok', label: 'Can be Sold', fn: (r) => r.sale_ok !== false }, { id: 'purchase_ok', label: 'Can be Purchased', fn: (r) => r.purchase_ok !== false }, { id: 'pos', label: 'Available in POS', fn: (r) => r.available_in_pos }],
    ],
    groupBys: ['type', 'categ'],
    kanban: { title: 'name', lines: ['list_price', 'qty_available'], avatar: true },
    list: ['is_favorite', 'name', 'default_code', 'barcode', 'company_id', 'list_price', 'taxes_id', 'cost', 'supplier_taxes_id', 'qty_available', 'categ', 'type', 'uom_id'],
    graph: { groupBy: 'categ', measure: 'qty_available' },
    pivot: { row: 'categ', col: 'type', measure: 'qty_available' },
    form: {
      title: 'name',
      buttons: [
        {
          label: 'Update Quantity',
          run: (db, r) => {
            const input = prompt('New on-hand quantity', String(r.qty_available ?? 0));
            if (input == null || String(input).trim() === '') return { db };
            const qty = parseAmount(input);
            if (!(qty >= 0)) throw new Error(`"${input}" is not a valid quantity`);
            // An inventory adjustment, so stock valuation follows the new quantity.
            return { db: adjustQuantity(db, r.id, qty, { reference: `Quantity update: ${r.name}` }) };
          },
          when: (r) => r.type === 'goods',
        },
        {
          label: 'Revalue', when: (r, db, user) => r.type === 'goods' && Number(r.qty_available) > 0 && canSeeCost(db, user),
          ask: [{ label: 'New unit cost', type: 'number', default: (r) => String(r.cost ?? 0) }],
          // FIFO stock valued before the product cost followed it can differ from quantity times that cost: revalue it directly.
          run: (db, r, [cost]) => ({ db: costMethod(db, r.id) === 'fifo' ? revalue(db, r.id, cost) : write(db, 'product', r.id, { cost }) }),
        },
        { label: 'Generate Variants', when: (r) => !r.variant_of && (r.attribute_line_ids?.length || parseAttributes(r.attributes).length), run: (db, r) => ({ db: generateVariants(db, r) }) },
      ],
      smart: [{ label: 'Variants', model: 'product', field: 'variant_of', target: 'inventory/products' },
        { label: 'On Hand', model: 'stock.quant', field: 'product_id', target: 'inventory/physical-inventory', sum: 'quantity', format: 'number', when: (r) => r.type === 'goods' },
        { label: 'Putaway Rules', model: 'stock.putaway.rule', field: 'product_id', target: 'inventory/putaway-rules' },
        { label: 'Reordering Rules', model: 'stock.warehouse.orderpoint', field: 'product_id', target: 'inventory/replenishment' }],
      groups: [['sale_ok', 'purchase_ok', 'available_in_pos', 'pos_categ_ids', 'can_be_expensed'], ['default_code', 'barcode', 'type', 'combo_ids', 'categ', 'uom', 'uom_id', 'uom_po_id', 'weight', 'volume', 'sale_delay', 'tracking', 'lot_valuated', 'landed_cost_ok', 'split_method_landed_cost', 'landed_cost_on_product_ids', 'company_id'], ['list_price', 'taxes_id', 'cost', 'supplier_taxes_id', 'invoice_policy', 'sale_line_warn_msg', 'qty_available', 'route_ids', 'vendor_id'], ['attributes', 'variant_of', 'variant_values']],
      tabs: [{ label: 'Accounting', groups: [{ title: 'Cost and Revenue', fields: ['property_account_income_id', 'property_account_expense_id'] }, { title: 'Egypt E-Invoicing', fields: ['eta_item_type', 'eta_item_code'] }] }, { label: 'Internal Notes', fields: ['description'] }],
      chatter: true,
    },
  },

  'product.combo': {
    label: 'Combo Choices',
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      combo_item_ids: { type: 'one2many', label: 'Combo Items', fields: {
        product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
        extra_price: { type: 'monetary', label: 'Extra Price' },
      }, newLine: () => ({ product_id: null, extra_price: 0 }) },
      base_price: { type: 'monetary', label: 'Combo Price', compute: (r, db) => r.combo_item_ids?.length ? Math.min(...r.combo_item_ids.map((item) => Number(read(db, 'product', item.product_id)?.list_price) || 0)) : 0 },
    },
    defaults: () => ({ sequence: 10, combo_item_ids: [] }),
    guard: (db, before, r) => {
      const items = r.combo_item_ids ?? [];
      if (!items.length) return 'A combo choice must contain at least 1 product';
      if (new Set(items.map((item) => item.product_id)).size !== items.length) return 'A combo choice cannot contain duplicate products';
      if (items.some((item) => !read(db, 'product', item.product_id) || read(db, 'product', item.product_id).type === 'combo')) return 'A combo choice must contain existing non-combo products';
      return null;
    },
    list: ['name', 'base_price'],
    form: { title: 'name', groups: [['sequence']], tabs: [{ label: 'Combo Items', fields: ['combo_item_ids'] }] },
  },

  'sale.order': {
    label: 'Quotations',
    fields: {
      name: { type: 'char', label: 'Number', readonly: true },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Customer', required: true },
      partner_invoice_id: { type: 'many2one', relation: 'res.partner', label: 'Invoice Address' },
      partner_shipping_id: { type: 'many2one', relation: 'res.partner', label: 'Delivery Address' },
      pricelist_id: { type: 'many2one', relation: 'product.pricelist', label: 'Pricelist' },
      payment_term_id: { type: 'many2one', relation: 'account.payment.term', label: 'Payment Terms' },
      fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' },
      carrier_id: { type: 'many2one', relation: 'delivery.carrier', label: 'Delivery Method' },
      incoterm_id: { type: 'many2one', relation: 'account.incoterm', label: 'Incoterm', domain: (r) => r.active !== false },
      incoterm_location: { type: 'char', label: 'Incoterm Location' },
      picking_policy: { type: 'selection', label: 'Shipping Policy', options: SHIPPING_POLICIES, help: 'It specifies goods to be delivered partially or all at once' },
      date_order: { type: 'date', label: 'Order Date' },
      commitment_date: { type: 'date', label: 'Promised Delivery' },
      // The day the order was confirmed (Odoo writes it into date_order; Mizan keeps the quotation's date there).
      date_confirmed: { type: 'date', label: 'Confirmation Date', readonly: true, hidden: true },
      // Odoo sale.order expected_date: the earliest (or, shipping all at once, the latest) line date by lead time.
      expected_date: { type: 'date', label: 'Expected Date', readonly: true, compute: (r, db) => orderExpectedDate(db, r), help: 'Delivery date you can promise to the customer, computed from the minimum lead time of the order lines.' },
      note: { type: 'text', label: 'Terms and Conditions' },
      invoice_status: { type: 'selection', label: 'Invoice Status', options: INVOICE_STATUS, compute: saleInvoiceStatus },
      validity_date: { type: 'date', label: 'Expiration' },
      user: { type: 'char', label: 'Salesperson' },
      source: { type: 'selection', label: 'Source', readonly: true, options: [['backend', 'Backend'], ['website', 'Website'], ['marketplace', 'Marketplace']] },
      client_order_ref: { type: 'char', label: 'Customer Reference', readonly: true },
      connector_id: { type: 'many2one', relation: 'marketplace.connector', label: 'Marketplace', readonly: true },
      opportunity_id: { type: 'many2one', relation: 'crm.lead', label: 'Opportunity', readonly: true },
      state: orderState([['draft', 'Quotation'], ['sent', 'Quotation Sent'], ['sale', 'Sales Order'], ['cancel', 'Cancelled']]),
      order_line: orderLines('Order Lines'),
      ...amountFields('order_line'),
    },
    onchange: (r, key, db) => {
      const p = ['partner_id', 'company_id'].includes(key) && r.partner_id ? read(db, 'res.partner', r.partner_id) : null;
      if (key !== 'fiscal_position_id' && key !== 'company_id' && !p) return {};
      const fiscal_position_id = key === 'company_id' || p ? fiscalPositionFor(db, r.partner_id, r.company_id ?? 1) : r.fiscal_position_id;
      const order_line = (r.order_line ?? []).map((line) => {
        if (!line.product_id || isSectionOrNote(line)) return line;
        const product = read(db, 'product', line.product_id);
        if (!product) throw new Error('Cannot update taxes: a line product no longer exists');
        return { ...line, tax_source_id: null, tax_ids: [], ...replaceTaxSnapshot(product.type === 'combo' ? taxSnapshot(null) : (productTax(db, product, 'sale', fiscal_position_id, r.company_id ?? 1) ?? taxSnapshot(null))) };
      });
      return { ...(key === 'partner_id' && p ? { pricelist_id: p.pricelist_id ?? null, payment_term_id: p.property_payment_term_id ?? null, partner_invoice_id: p.id, partner_shipping_id: p.id } : {}), ...(p || key === 'company_id' ? { fiscal_position_id } : {}), ...(r.order_line ? { order_line } : {}) };
    },
    prepareCreate: (db, vals) => ({ db, vals: vals?.picking_policy ? vals : { ...vals, picking_policy: companyPolicy(db, vals?.company_id) } }),
    guard: (db, before, r) => {
      // A line's Lead Time is a whole number of days, zero or more (checked when it changes; nested lines included).
      const leadBefore = new Map((before?.order_line ?? []).map((l, i) => [l.id ?? l.sale_line_key ?? i, l.customer_lead]));
      const badLead = (r.order_line ?? []).find((l, i) => leadBefore.get(l.id ?? l.sale_line_key ?? i) !== l.customer_lead && leadDaysError(l.customer_lead));
      if (badLead) return leadDaysError(badLead.customer_lead);
      return r.state === 'sale' && (before?.state !== 'sale' || JSON.stringify(comboLines(db, before)) !== JSON.stringify(comboLines(db, r))) ? comboOrderError(db, r, before) : null;
    },
    defaults: (id) => ({ name: 'S' + pad(id), date_order: today(), validity_date: addDays(today(), 30), user: 'Admin', state: 'draft', order_line: [] }),
    filters: [
      [{ id: 'quotations', label: 'Quotations', fn: (r) => ['draft', 'sent'].includes(r.state) }, { id: 'orders', label: 'Sales Orders', fn: (r) => r.state === 'sale' }],
      monthFilters('date_order'),
    ],
    groupBys: ['state', 'invoice_status', 'partner_id', 'user', 'date_order'],
    views: ['list', 'kanban', 'graph', 'pivot', 'calendar'],
    kanban: { title: 'name', lines: ['partner_id', 'amount_total'], badge: 'state' },
    list: ['name', 'date_order', 'partner_id', 'user', 'amount_total', 'invoice_status', 'state'],
    graph: { groupBy: 'date_order', measure: 'amount_total' },
    pivot: { row: 'partner_id', col: 'state', measure: 'amount_total' },
    calendar: { date: 'date_order' },
    form: {
      statusbar: 'state',
      lockedWhen: (r) => !['draft', 'sent'].includes(r.state),
      statusbarHide: ['cancel'],
      buttons: [
        { label: 'Send by Email', email: 'document', vals: { state: 'sent' }, when: (r) => ['draft', 'sent'].includes(r.state) },
        {
          label: 'Configure Combos',
          when: (r, db) => ['draft', 'sent', 'sale'].includes(r.state) && (r.order_line ?? []).some((line) => read(db, 'product', line.product_id)?.type === 'combo' && !activeComboKeys(r).has(line.sale_line_key)),
          wizard: (db, r) => ({ title: 'Configure Combos', fields: (r.order_line ?? []).flatMap((line, index) => {
            const product = read(db, 'product', line.product_id);
            if (product?.type !== 'combo' || activeComboKeys(r).has(line.sale_line_key)) return [];
            return product.combo_ids.map((id) => {
              const choice = read(db, 'product.combo', id);
              const previous = (r.order_line ?? []).find((child) => child.combo_parent_key && child.combo_parent_key === line.sale_line_key && child.combo_choice_id === id);
              return { name: `combo_${index}_${id}`, label: choice.name, type: 'selection', required: true, default: previous ? String(previous.product_id) : null, options: choice.combo_item_ids.filter((item) => read(db, 'product', item.product_id)?.sale_ok !== false).map((item) => [String(item.product_id), read(db, 'product', item.product_id).name]) };
            });
          }) }),
          run: (db, r, values) => {
            const activeKeys = activeComboKeys(r);
            const lines = (r.order_line ?? []).flatMap((line, index) => {
              if (line.combo_parent_key) return activeKeys.has(line.combo_parent_key) ? [line] : [];
              const product = read(db, 'product', line.product_id);
              if (product?.type !== 'combo' || activeKeys.has(line.sale_line_key)) return [line];
              const selections = Object.fromEntries(product.combo_ids.map((id) => [id, values[`combo_${index}_${id}`]]));
              return configureComboLines(db, r, line, selections);
            });
            return { db: write(db, 'sale.order', r.id, { order_line: lines }) };
          },
        },
        { label: 'Print', run: (db, r) => ({ db, go: `#/print/sale.order/${r.id}` }) },
        { label: 'WhatsApp', server: '/api/integrations/whatsapp', requires: 'whatsapp', run: (db, r) => openWhatsApp(db, r) },
        {
          // Promotion, discount code, coupon or gift card code typed by the salesperson.
          label: 'Apply Coupon', when: (r) => ['draft', 'sent'].includes(r.state),
          run: (db, r) => {
            const code = prompt('Promotion, coupon or gift card code')?.trim();
            if (!code) return { db };
            const uses = r.loyalty_uses ?? [];
            if (uses.some((u) => u.code === code)) throw new Error('This code is already applied to this order');
            const applied = applyCode(db, r, code, { channel: 'sale' });
            const gift = read(db, 'loyalty.program', applied.programId)?.program_type === 'gift_card';
            // Recorded now, consumed when the order is confirmed.
            const use = { code, programId: applied.programId, cardCode: applied.card?.code, gift, spent: applied.pointsSpent };
            return { db: write(db, 'sale.order', r.id, { order_line: applied.lines, loyalty_uses: [...uses, use] }) };
          },
        },
        {
          // Automatic promotions the order qualifies for (Odoo's "Promotions" button).
          label: 'Promotions', when: (r) => ['draft', 'sent'].includes(r.state),
          run: (db, r) => {
            const programs = applicablePrograms(db, r, { lines: r.order_line ?? [], partnerId: r.partner_id, channel: 'sale' }).filter((p) => p.trigger !== 'with_code' && ['promotion', 'buy_x_get_y'].includes(p.program_type));
            if (!programs.length) throw new Error('No promotion applies to this order');
            const added = programs.flatMap((p) => (p.reward_ids ?? []).flatMap((rw) => computeRewardLines(db, p, rw, r.order_line ?? [])));
            return { db: write(db, 'sale.order', r.id, { order_line: [...(r.order_line ?? []), ...added] }) };
          },
        },
        {
          label: 'Add Shipping', when: (r) => r.carrier_id && ['draft', 'sent'].includes(r.state),
          // API carriers are quoted by the server; fixed/rule carriers are computed here.
          server: '/api/integrations/shipping-rate', requires: 'shipping_api',
          run: (db, r) => {
            const carrier = read(db, 'delivery.carrier', r.carrier_id);
            return { db: addShipping(db, r, shippingPrice(db, carrier, r)) };
          },
        },
        {
          label: 'Confirm',
          primary: true,
          server: '/api/op/sale.confirm',
          when: (r) => ['draft', 'sent'].includes(r.state),
          // Routes first (MTO buy/make, dropship), then a delivery for what ships from our stock.
          run: (db, r) => {
            const comboErr = comboOrderError(db, r);
            if (comboErr) throw new Error(comboErr);
            // An order confirmed again (Set to Quotation) supplies and ships only what it has not delivered yet.
            const pending = (r.order_line ?? []).map((l) => {
              const done = Number(l.qty_delivered) || 0;
              if (!done || read(db, 'product', l.product_id)?.type !== 'goods') return l;
              const left = Math.round(((Number(l.qty) || 0) - done) * 1e6) / 1e6;
              return left > 0 ? { ...l, qty: left } : { ...l, product_id: null };
            });
            const { lines, missing, delays } = supplyLines(db, { ...r, order_line: pending });
            const routed = (r.order_line ?? []).map((l, i) => (lines[i].procurement_route ? { ...l, procurement_route: lines[i].procurement_route } : l));
            const confirmed = write(incrementPartnerRank(consumeOrderCodes(db, r), r.partner_id, 'customer_rank'), 'sale.order', r.id, { state: 'sale', order_line: routed, date_confirmed: today() });
            const order = read(confirmed, 'sale.order', r.id);
            // Odoo sale_stock _prepare_procurement_values: each line is due on the promised date or by its lead time,
            // planned the Security Lead Time earlier; what is bought, made or resupplied for it is planned for that day too.
            const { lineDates } = saleProcurementDates(confirmed, order, today());
            const { db: procured, stockLines } = procure(confirmed, { ...order, order_line: lines }, { missing, lineDates, delays });
            // The delivery is dated by the lines it ships (Odoo: the picking's scheduled date from its moves); a line due
            // on another day than the transfer keeps its own date.
            const scheduled = transferDate(order, stockLines.map((l) => lineDates[l.order_line_index]));
            const dated = stockLines.map((l) => {
              const day = lineDates[l.order_line_index];
              return day && day !== scheduled ? { ...l, move_date: day } : l;
            });
            return { db: createPicking(procured, { type: 'outgoing', partner_id: r.partner_shipping_id ?? r.partner_id, origin: r.name, lines: dated, link: { sale_id: r.id }, carrier_id: r.carrier_id ?? null, scheduled_date: scheduled ?? r.commitment_date }) };
          },
        },
        { label: 'Create Invoice', primary: true, server: '/api/op/sale.invoice', unavailable: 'Nothing left to invoice: Create Invoice is not available for this record in its current state', when: (r, db) => r.state === 'sale' && (r.invoice_status ?? saleInvoiceStatus(r, db)) === 'to_invoice',
          wizard: () => ({ title: 'Create Invoice', fields: [
            { name: 'method', type: 'selection', label: 'Invoicing Method', required: true, default: 'regular', options: [['regular', 'Regular Invoice'], ['percentage', 'Down Payment (Percentage)'], ['fixed', 'Down Payment (Fixed Amount)']] },
            { name: 'amount', type: 'float', label: 'Amount', default: 0 },
          ] }),
          run: (db, r, options = {}) => invoiceFrom(db, r, 'out_invoice', 'sale_id', options) },
        { label: 'Down Payment', server: '/api/op/sale.downpayment', when: (r, db) => r.state === 'sale' && (r.invoice_status ?? saleInvoiceStatus(r, db)) === 'no' && r.order_line?.some((l) => (Number(l.qty_invoiced) || 0) < (Number(l.qty) || 0)),
          wizard: () => ({ title: 'Down Payment', fields: [
            { name: 'method', type: 'selection', label: 'Invoicing Method', required: true, default: 'percentage', options: [['percentage', 'Down Payment (Percentage)'], ['fixed', 'Down Payment (Fixed Amount)']] },
            { name: 'amount', type: 'float', label: 'Amount', default: 0 },
          ] }),
          run: (db, r, options) => {
            if (!['percentage', 'fixed'].includes(options?.method)) throw new Error('Choose a valid invoicing method');
            return invoiceFrom(db, r, 'out_invoice', 'sale_id', options);
          } },
        { label: 'Cancel', server: '/api/op/sale.cancel', when: (r) => r.state !== 'cancel', run: (db, r) => ({ db: cancelOrder(db, 'sale.order', r) }) },
      ],
      smart: [
        { label: 'Delivery', model: 'stock.picking', field: 'sale_id', target: 'inventory/transfers' },
        { label: 'Invoices', model: 'account.move', field: 'sale_id', target: 'accounting/invoices' },
      ],
      title: 'name',
      // Evaluated for the record on screen only: it scans the partner's receivables.
      warning: (r, db) => creditWarning(db, r.partner_invoice_id ?? r.partner_id, uninvoicedAmount(db, r), r),
      warnings: (r, db) => [...saleCustomerWarnings(db, r), ...[commitmentWarning(db, r)].filter(Boolean)],
      groups: [['partner_id', 'partner_invoice_id', 'partner_shipping_id', 'pricelist_id', 'carrier_id', 'incoterm_id', 'incoterm_location', 'picking_policy'], ['date_order', 'validity_date', 'payment_term_id', 'commitment_date', 'expected_date', 'user']],
      tabs: [{ label: 'Order Lines', fields: ['order_line'] }, { label: 'Notes', fields: ['note'] }],
      footer: ['amount_untaxed', 'amount_tax', 'amount_total'],
      chatter: true,
    },
  },

  'purchase.order': {
    label: 'Requests for Quotation',
    fields: {
      name: { type: 'char', label: 'Reference', readonly: true },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor', required: true },
      date_order: { type: 'date', label: 'Order Deadline' },
      date_planned: { type: 'date', label: 'Expected Arrival' },
      state: orderState([['draft', 'RFQ'], ['sent', 'RFQ Sent'], ['purchase', 'Purchase Order'], ['cancel', 'Cancelled']]),
      receipt_done: { type: 'boolean', label: 'Received', readonly: true },
      // Empty means the company currency, as on journal entries; the order's prices, totals, bills and
      // receipt valuation all read it through documentCurrency / rateAt.
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency', emptyAsCompanyCurrency: true, domain: (c) => c.active !== false },
      payment_term_id: { type: 'many2one', relation: 'account.payment.term', label: 'Payment Terms' },
      fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' },
      incoterm_id: { type: 'many2one', relation: 'account.incoterm', label: 'Incoterm', domain: (r) => r.active !== false },
      incoterm_location: { type: 'char', label: 'Incoterm Location' },
      invoice_status: { type: 'selection', label: 'Billing Status', options: INVOICE_STATUS, compute: (r) => invoiceStatus(r, 'purchase') },
      origin: { type: 'char', label: 'Source Document', readonly: true },
      dropship_partner_id: { type: 'many2one', relation: 'res.partner', label: 'Dropship Address', readonly: true },
      sale_id: { type: 'many2one', relation: 'sale.order', label: 'Sales Order', readonly: true },
      order_line: { ...orderLines('Products', 'cost'), fields: { ...orderLines('Products', 'cost').fields, product_id: { ...orderLines('Products', 'cost').fields.product_id, domain: (p) => p.type !== 'combo' } } },
      ...amountFields('order_line'),
    },
    defaults: (id) => ({ name: 'P' + pad(id), date_order: today(), date_planned: addDays(today(), 7), state: 'draft', order_line: [], receipt_done: false }),
    filters: [
      [{ id: 'rfq', label: 'RFQs', fn: (r) => ['draft', 'sent'].includes(r.state) }, { id: 'po', label: 'Purchase Orders', fn: (r) => r.state === 'purchase' }],
      [{ id: 'to_receive', label: 'To Receive', fn: (r) => r.state === 'purchase' && !r.receipt_done }],
    ],
    groupBys: ['state', 'partner_id', 'date_order'],
    views: ['list', 'kanban', 'graph', 'pivot', 'calendar'],
    kanban: { title: 'name', lines: ['partner_id', 'amount_total'], badge: 'state' },
    list: ['name', 'partner_id', 'date_order', 'date_planned', 'amount_total', 'state'],
    graph: { groupBy: 'partner_id', measure: 'amount_total' },
    pivot: { row: 'partner_id', col: 'state', measure: 'amount_total' },
    calendar: { date: 'date_planned' },
    form: {
      statusbar: 'state',
      lockedWhen: (r) => !['draft', 'sent'].includes(r.state),
      statusbarHide: ['cancel'],
      buttons: [
        { label: 'Send RFQ', email: 'document', vals: { state: 'sent' }, when: (r) => ['draft', 'sent'].includes(r.state) },
        { label: 'Print', run: (db, r) => ({ db, go: `#/print/purchase.order/${r.id}` }) },
        {
          label: 'Confirm Order', primary: true, when: (r) => ['draft', 'sent'].includes(r.state),
          // Dropship orders go vendor → customer directly: no receipt into our stock.
          run: (db, r) => {
            if ((r.order_line ?? []).some((l) => read(db, 'product', l.product_id)?.type === 'combo')) throw new Error('Combo products cannot be purchased');
            const confirmed = write(incrementPartnerRank(db, r.partner_id, 'supplier_rank'), 'purchase.order', r.id, { state: 'purchase' });
            // The transfers are scheduled for the expected arrival (Odoo's move date = line date_planned).
            const scheduled_date = read(confirmed, 'purchase.order', r.id)?.date_planned || undefined;
            if (!r.dropship_partner_id) return { db: createPicking(confirmed, { type: 'incoming', partner_id: r.partner_id, origin: r.name, lines: r.order_line, link: { purchase_id: r.id }, scheduled_date }) };
            // Sections and notes (display_type) ship nothing; po_line keeps the line's index on the order.
            const moves = r.order_line.flatMap((l, i) => (l.display_type ? [] : [{ product_id: l.product_id, qty: toStock(confirmed, l, Number(l.qty)), so_line: l.so_line, po_line: i, ...(l.date_planned ? { date: l.date_planned } : {}) }]));
            let next = confirmed;
            const external = (name) => {
              const usage = name === 'Vendors' ? 'supplier' : 'customer';
              let location = read(next, 'stock.location', externalLocationId(next, usage, r.company_id ?? 1));
              if (!location) { const made = create(next, 'stock.location', { name, usage, company_id: r.company_id ?? 1 }); next = made.db; location = read(next, 'stock.location', made.id); }
              return location.id;
            };
            const source = external('Vendors');
            const destination = external('Customers');
            return { db: create(next, 'stock.picking', { picking_type: 'dropship', state: 'ready', ...(scheduled_date ? { scheduled_date } : {}), partner_id: r.dropship_partner_id, origin: r.name, sale_id: r.sale_id, purchase_id: r.id, company_id: r.company_id, location_id: source, location_dest_id: destination, move_ids: moves }).db };
          },
        },
        { label: 'Create Bill', when: (r) => r.state === 'purchase' && invoiceStatus(r, 'purchase') === 'to_invoice', run: (db, r) => invoiceFrom(db, r, 'in_invoice', 'purchase_id') },
        { label: 'Cancel', when: (r) => r.state !== 'cancel', run: (db, r) => ({ db: cancelOrder(db, 'purchase.order', r) }) },
      ],
      smart: [
        { label: 'Receipt', model: 'stock.picking', field: 'purchase_id', target: 'inventory/transfers' },
        { label: 'Bills', model: 'account.move', field: 'purchase_id', target: 'accounting/bills' },
      ],
      ribbon: (r) => (r.receipt_done ? 'Received' : null),
      title: 'name',
      warnings: (r, db) => vendorWarnings(db, r),
      groups: [['partner_id', 'origin', 'dropship_partner_id', 'incoterm_id', 'incoterm_location'], ['date_order', 'date_planned', 'currency_id', 'payment_term_id', 'fiscal_position_id']],
      tabs: [{ label: 'Products', fields: ['order_line'] }],
      footer: ['amount_untaxed', 'amount_tax', 'amount_total'],
      chatter: true,
    },
  },
};
