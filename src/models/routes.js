// Procurement routes (make-to-order buy/manufacture, dropship), storage locations and landed costs.
import { create, read, search, write } from '../orm.js';
import { today } from './common.js';
import { invoiceCounterpartAccount, partnerAccount, postEntry, postedBillLine } from './ledger.js';
import { costMethod, ownedQuantity, stockAccount, writeCost } from './valuation.js';
import { isPeriodicValuation, productProperty } from './productconfig-helpers.js';
import { allocateCents, companyCurrencyRecord, round } from '../money.js';
import { computeQtyToOrder, hasManualQty, orderOrderpoints } from './orderpoint.js';
import { rateAt } from './currency.js';
import { convert, convertPrice, lineToStockQty, stockUomId, uomForLegacy, unitsCompatible } from './uom.js';
import { lineDestination } from './putaway.js';

const stableValue = (value) => JSON.stringify(value ?? null, (key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);


/** Select a route by sale line, package, product, then nearest product category. */
export function routeAction(db, product, line = {}) {
  if (['stock', 'mto_buy', 'mto_make', 'dropship'].includes(line.procurement_route)) return line.procurement_route;
  const pkg = line.package_id && read(db, 'stock.quant.package', line.package_id);
  if (line.package_id && !pkg) throw new Error('Select an existing package');
  let category = read(db, 'product.category', product.categ_id);
  const seen = new Set();
  let categoryRoute;
  while (category && !seen.has(category.id)) {
    seen.add(category.id);
    if (category.route_id) { categoryRoute = category.route_id; break; }
    category = read(db, 'product.category', category.parent_id);
  }
  const id = line.route_id || pkg?.route_id || product.route_id || categoryRoute;
  if (!id) return product.route || 'stock';
  const route = read(db, 'stock.route', id);
  if (!route || route.active === false) throw new Error('Select an active route');
  const categoryIds = new Set();
  for (let c = read(db, 'product.category', product.categ_id); c && !categoryIds.has(c.id); c = read(db, 'product.category', c.parent_id)) categoryIds.add(c.id);
  const rule = [...(route.rule_ids ?? [])].filter((r) => (!r.product_id || r.product_id === product.id) && (!r.categ_id || categoryIds.has(r.categ_id)) && (!r.package_id || r.package_id === line.package_id)).sort((a, b) => Number(a.sequence ?? 10) - Number(b.sequence ?? 10))[0];
  if (!rule || !['stock', 'mto_buy', 'mto_make', 'dropship'].includes(rule.action)) throw new Error('The selected route has no applicable rule');
  return rule.action;
}

/**
 * On sale confirmation, apply each product's route:
 * - stock (default): served from stock by the delivery order;
 * - mto_buy: an RFQ to the product vendor for the ordered quantity;
 * - mto_make: a manufacturing order (with the product's BoM) for the ordered quantity;
 * - dropship: an RFQ to the vendor shipped straight to the customer (no delivery from our stock).
 * Returns { db, stockLines } where stockLines still go through our warehouse.
 */
export function procure(db, order) {
  let next = db;
  const stockLines = [];
  const rfqs = new Map(); // vendor → lines, for MTO buy and dropship (kept separate)
  for (const [lineIndex, line] of (order.order_line ?? []).entries()) {
    const p = read(next, 'product', line.product_id);
    if (!p || p.type !== 'goods') { stockLines.push(line); continue; }
    const route = routeAction(next, p, line);
    const demand = Number(line.qty) || 0;
    const stockUnit = p.uom_id ?? uomForLegacy(next, p.uom || 'unit')?.id;
    const purchasePrice = line.uom_id && stockUnit ? convertPrice(next, Number(p.cost) || 0, stockUnit, line.uom_id) : Number(p.cost) || 0;
    if (route === 'dropship') {
      if (!p.vendor_id) throw new Error(`${p.name}: set a vendor to dropship`);
      const key = `drop:${p.vendor_id}`;
      rfqs.set(key, [...(rfqs.get(key) ?? []), { product_id: p.id, qty: line.qty, price_unit: purchasePrice, tax: 14, so_line: lineIndex, ...(line.uom_id ? { uom_id: line.uom_id } : {}) }]);
      continue;
    }
    stockLines.push(line);
    if (!(demand > 0)) continue;
    if (route === 'mto_buy') {
      if (!p.vendor_id) throw new Error(`${p.name}: set a vendor to buy on order`);
      const key = `buy:${p.vendor_id}`;
      rfqs.set(key, [...(rfqs.get(key) ?? []), { product_id: p.id, qty: demand, price_unit: purchasePrice, tax: 14, so_line: lineIndex, ...(line.uom_id ? { uom_id: line.uom_id } : {}) }]);
    } else if (route === 'mto_make') {
      const bom = search(next, 'mrp.bom').find((b) => b.product_id === p.id);
      if (!bom) throw new Error(`${p.name}: create a bill of materials to manufacture on order`);
      next = create(next, 'mrp.production', { product_id: p.id, bom_id: bom.id, product_qty: lineToStockQty(next, line, p), state: 'draft', origin: order.name, sale_id: order.id, so_line: lineIndex, company_id: order.company_id }).db;
    }
  }
  for (const [key, lines] of rfqs) {
    const [kind, vendor] = key.split(':');
    next = create(next, 'purchase.order', {
      partner_id: Number(vendor), order_line: lines, origin: order.name,
      dropship_partner_id: kind === 'drop' ? (order.partner_shipping_id ?? order.partner_id) : null, sale_id: order.id,
      company_id: order.company_id,
    }).db;
  }
  return { db: next, stockLines };
}

/** The unit a vendor pricelist line's minimum quantity and price are in: its own unit, else the product's purchase unit. */
export const supplierUomId = (db, product, info) => info?.uom_id ?? product?.uom_po_id ?? stockUomId(db, product);

/** A vendor pricelist line's minimum quantity, counted in `uomId` (`round`: up to that unit's step, as an order takes it). */
export const supplierMinQty = (db, product, info, uomId, { round = false } = {}) => {
  const min = Number(info?.min_qty) || 0;
  const unit = supplierUomId(db, product, info);
  return min && unit && uomId && (round || unit !== uomId) ? convert(db, min, unit, uomId, { round }) : min;
};

/** Whether a vendor pricelist line can be read in `uomId`: its unit exists and is in the same category. */
export const supplierUnitFits = (db, product, info, uomId) => {
  const unit = supplierUomId(db, product, info);
  if (!unit || !uomId || unit === uomId) return true;
  const from = read(db, 'uom.uom', unit);
  const to = read(db, 'uom.uom', uomId);
  return Boolean(from && to && from.category_id === to.category_id && Number(from.ratio) > 0 && Number(to.ratio) > 0);
};

/** Whether a vendor pricelist line is valid on `date`. */
export const supplierValidOn = (info, date = today()) => (!info.date_start || info.date_start <= date) && (!info.date_end || info.date_end >= date);

/** Odoo's _get_filtered_supplier company rule: a vendor line of the company, or one without a company (shared). */
export const supplierInCompany = (s, companyId) => companyId == null || !s.company_id || s.company_id === companyId;

/** Whether a record a vendor line links (vendor, product) still exists and is shared or of `companyId`. */
const linkedIn = (db, model, id, companyId) => {
  if (!id) return true;
  const linked = read(db, model, id);
  return Boolean(linked) && (!linked.company_id || linked.company_id === companyId);
};

/**
 * A product's vendor pricelist lines in `uomId` (default: its stock unit), whatever their dates. With `companyId`, that
 * company's lines and the shared ones (Odoo's product_supplierinfo_comp_rule), except a shared line whose vendor or
 * product belongs to another company or no longer exists. A line in a unit of another category, or in a unit since
 * deleted, is left out: it can neither price an order nor set a minimum.
 */
export const supplierLines = (db, productId, { partnerId = null, companyId = null, uomId = null } = {}) => {
  const product = read(db, 'product', productId);
  const unit = uomId ?? stockUomId(db, product);
  return search(db, 'product.supplierinfo').filter((s) => s.product_id === productId && (!partnerId || s.partner_id === partnerId)
    && supplierUnitFits(db, product, s, unit) && supplierInCompany(s, companyId)
    && (companyId == null || (linkedIn(db, 'res.partner', s.partner_id, companyId) && linkedIn(db, 'product', s.product_id, companyId))));
};

/** The vendor pricelist lines (supplierLines) that can serve an order on `date` counted in `uomId`. */
export const usableSuppliers = (db, product, uomId, { date = today(), partnerId = null, productId = product?.id, companyId = null } = {}) => supplierLines(db, productId, { partnerId, companyId, uomId })
  .filter((s) => supplierValidOn(s, date));

/** `min` is reached by `qty`, allowing for the float noise a unit conversion leaves (35 cm is 0.35000000000000003 m). */
export const reaches = (qty, min) => min <= qty || min - qty <= Number.EPSILON * Math.max(1, Math.abs(min), Math.abs(qty)) * 8;

const orderUnitOf = (db, productId, uomId) => {
  const product = read(db, 'product', productId);
  return uomId ?? product?.uom_po_id ?? stockUomId(db, product);
};

/**
 * The vendor pricelist line that applies (usable on `date`, minimum reached, then sequence and price), without pricing
 * it: a line in a currency without a rate is still found, so reading a vendor, its minimum or its lead days never fails.
 * Agreement lines follow Odoo's purchase_requisition `_prepare_sellers`: with `requisitionId` (an order; null without an
 * agreement) a line a blanket order created prices only that agreement's orders; without it (no order yet, e.g.
 * replenishment) every line competes, and the caller links the new RFQ to the winning line's agreement. `accept` drops
 * further lines (blanket orders that cannot serve the demand, see blanketCanServe).
 */
export function vendorLine(db, productId, { partnerId, qty = 1, date = today(), uomId = null, companyId = null, requisitionId, accept = null } = {}) {
  const product = read(db, 'product', productId);
  const orderUnit = orderUnitOf(db, productId, uomId);
  return usableSuppliers(db, product, orderUnit, { date, partnerId, productId, companyId })
    .filter((s) => (requisitionId === undefined || !s.purchase_requisition_id || s.purchase_requisition_id === requisitionId)
      && reaches(qty, supplierMinQty(db, product, s, orderUnit)) && (!accept || accept(s)))
    .sort((a, b) => Number(a.sequence ?? 10) - Number(b.sequence ?? 10) || Number(a.price) - Number(b.price) || a.id - b.id)[0] ?? null;
}

/**
 * Best vendor pricelist line for a product (vendorLine), priced in the order's unit and currency. The order company
 * picks the vendor line too, so a quote's price and its lead time (sellerDatePlanned) come from the same line.
 */
export function vendorPrice(db, productId, { partnerId, qty = 1, date = today(), currencyId = null, companyId = null, uomId = null, requisitionId, accept = null } = {}) {
  const product = read(db, 'product', productId);
  const orderUnit = orderUnitOf(db, productId, uomId);
  const info = vendorLine(db, productId, { partnerId, qty, date, uomId, companyId, requisitionId, accept });
  if (!info) return null;
  const targetCurrency = companyCurrencyRecord(db, companyId);
  const legacyCurrency = info.currency && search(db, 'res.currency').find((c) => c.name === info.currency);
  const sourceCurrency = info.currency_id ?? legacyCurrency?.id ?? null;
  if (info.currency && !sourceCurrency && info.currency !== targetCurrency.name) throw new Error(`Currency ${info.currency} not found`);
  const infoUnit = supplierUomId(db, product, info);
  const unitPrice = infoUnit && orderUnit ? convertPrice(db, info.price, infoUnit, orderUnit) : Number(info.price);
  const price = unitPrice / rateAt(db, sourceCurrency, date, companyId) * rateAt(db, currencyId, date, companyId);
  return { price, delay: Number(info.delay ?? 0), partner_id: info.partner_id, ...(info.purchase_requisition_id ? { requisition_id: info.purchase_requisition_id } : {}) };
}

/**
 * Whether a blanket order's vendor price can serve a replenishment of `qty` of a product (in `uomId`; none: the stock
 * unit) on `date`, together with `alongside`, the lines ({ qty, uom_id }) of that product already on the draft RFQ it
 * would extend, which its confirmation counts too. Mizan rules, not Odoo's (Odoo 20 has neither the expiry job nor the remaining-quantity check on
 * confirmation): the agreement must belong to `companyId`, must not be past its end date (blanketExpiryCheck closes it
 * then), and must still have that much left, or confirming the RFQ would be refused. An agreement that has not started
 * yet still serves, as in Odoo, whose agreement rows carry no dates (`_create_supplier_info`). The remaining quantity
 * is counted as purchaseplus.js `remainingQty` does (which imports this module, so it cannot be reused here). A
 * quantity in a unit the agreement line's unit cannot measure makes it decline instead of failing.
 */
export function blanketCanServe(db, requisitionId, productId, qty, { uomId = null, date = today(), companyId = null, alongside = [] } = {}) {
  const r = (db.records['purchase.requisition'] ?? []).find((x) => x.id === requisitionId);
  if (!r || r.type !== 'blanket' || r.state !== 'ongoing') return false;
  if (companyId && (r.company_id ?? 1) !== companyId) return false;
  if (r.date_end && r.date_end < date) return false;
  const line = (r.line_ids ?? []).find((l) => !l.display_type && l.product_id === productId);
  if (!line) return false;
  const product = read(db, 'product', productId);
  const stock = product?.uom_id ?? uomForLegacy(db, product?.uom ?? 'unit')?.id ?? null;
  const lineUnit = line.uom_id ?? stock;
  const inLineUnit = (q, unit) => {
    const from = unit ?? stock;
    return from && lineUnit && from !== lineUnit ? convert(db, Number(q || 0), from, lineUnit, { round: false }) : Number(q || 0);
  };
  const orderedLines = search(db, 'purchase.order').filter((p) => p.requisition_id === r.id && p.state === 'purchase')
    .flatMap((p) => p.order_line ?? []).filter((l) => l.product_id === productId);
  // A quantity that cannot be put in the agreement line's unit (a unit edit moved it to another category) cannot be
  // counted against the agreement: the blanket order declines the demand, so the caller tries the next vendor.
  const counted = [{ uom_id: uomId }, ...orderedLines, ...alongside];
  if (!counted.every((l) => unitsCompatible(db, l.uom_id ?? stock, lineUnit))) return false;
  const ordered = orderedLines.reduce((sum, l) => sum + inLineUnit(l.qty, l.uom_id), 0);
  const pending = alongside.reduce((sum, l) => sum + inLineUnit(l.qty, l.uom_id), 0);
  return inLineUnit(qty, uomId) + pending <= Number(line.product_qty || 0) - ordered + 1e-9;
}

/**
 * Reordering rules: order active auto-triggered rules whose forecast quantity
 * falls below the rule's minimum, bringing forecast up to the maximum.
 */
export function replenish(db, at = today(), tolerant = (step) => step) {
  const orderpoints = search(db, 'stock.warehouse.orderpoint').filter(
    (op) => op.active !== false && op.trigger === 'auto' && (!op.snoozed_until || op.snoozed_until <= at),
  );

  const toOrder = orderpoints.filter(
    (op) => (hasManualQty(op) ? Number(op.qty_to_order_manual) : computeQtyToOrder(db, op, at)) > 0,
  );
  if (!toOrder.length) return db;

  const orderOne = tolerant(function replenishOrderpoint(acc, id) {
    return orderOrderpoints(acc, [id], at);
  });
  return toOrder.reduce((acc, op) => orderOne(acc, op.id), db);
}

/** Cost reclassification, difference and capitalization lines shared across periodic and perpetual landed costs. */
function landedCostEntryLines(db, lc, group, { stock, expense, capitalized, expensed, isPeriodic }) {
  const entryLines = [];
  const payable = () => lc.bill_id ? invoiceCounterpartAccount(db, read(db, 'account.move', lc.bill_id)) : partnerAccount(db, null, lc.company_id, 'payable');
  for (const c of group.costs) {
    if (!isPeriodic && !lc.bill_id && !c.recognized_account_id) continue;
    const costAccount = read(db, 'account.account', c.account_id);
    const costId = costAccount?.id;
    const isExpense = ['expense', 'expense_direct_cost', 'expense_other'].includes(costAccount?.account_type);
    // Bill-linked costs reclassify the posted amount to the selected account,
    // regardless of its type. Manual costs retain their existing expense treatment.
    const debitAccount = c.recognized_account_id ? costId : (isPeriodic ? (isExpense ? costId : expense) : (costId || expense));
    const originalAccount = c.recognized_account_id;
    if (c.recognized && originalAccount && originalAccount !== debitAccount) {
      entryLines.push({ account: originalAccount, credit: c.recognized }, { account: debitAccount, debit: c.recognized });
    }
    const difference = round(c.amount - c.recognized);
    if (!difference) continue;
    const creditAccount = !lc.bill_id && !c.recognized_account_id && !isExpense && costId && costId !== stockAccount(db, group.product, 'input', lc.company_id ?? 1) ? costId : payable();
    const value = Math.abs(difference);
    entryLines.push(
      difference > 0 ? { account: debitAccount, debit: value } : { account: debitAccount, credit: value },
      difference > 0 ? { account: creditAccount, credit: value } : { account: creditAccount, debit: value },
    );
  }
  if (!isPeriodic) {
    const credits = group.costs.filter((c) => c.amount).map((c) => ({
      account: c.account_id || (lc.bill_id ? expense : payable()),
      credit: c.amount,
    }));
    entryLines.push(
      ...(capitalized ? [{ account: stock, debit: capitalized }] : []),
      ...(expensed ? [{ account: expense, debit: expensed }] : []),
      ...credits,
    );
  }
  return entryLines;
}

/** Allocate each cost line to receipt-specific layers, recognizing the consumed share as expense. */
export function applyLandedCost(db, lc) {
  if (lc.state === 'done') throw new Error('These landed costs are already posted');
  const ids = [...new Set([...(lc.picking_ids ?? []), lc.picking_id].filter(Boolean))];
  const pickings = ids.map((id) => read(db, 'stock.picking', id));
  if (!pickings.length || pickings.some((p) => !p || p.state !== 'done' || p.picking_type !== 'incoming' || (p.company_id ?? 1) !== (lc.company_id ?? 1))) throw new Error('Select validated receipts in the same company');
  const groups = new Map();
  for (const picking of pickings) for (const move of picking.move_ids ?? []) {
    const product = read(db, 'product', move.product_id);
    if (!product || product.type !== 'goods') continue;
    const key = `${picking.id}:${product.id}`;
    const group = groups.get(key) ?? { picking, product, qty: 0, amount: 0, costs: [] };
    group.qty += Number(move.qty) || 0; groups.set(key, group);
  }
  const targets = [...groups.values()];
  if (!targets.length || !(lc.cost_lines ?? []).length) throw new Error('Nothing to allocate');
  for (const group of targets) {
    const isPeriodic = isPeriodicValuation(db, group.product, group.picking.company_id ?? lc.company_id ?? 1);
    group.isPeriodic = isPeriodic;
    group.layers = isPeriodic ? [] : (db.records['stock.valuation.layer'] ?? []).filter((l) => l.picking_id === group.picking.id && l.product_id === group.product.id && l.kind === 'in' && l.quantity > 0);
    if (!isPeriodic && !group.layers.length) throw new Error('The selected receipt has no valuation history');
  }
  let total = 0;
  const bill = lc.bill_id && read(db, 'account.move', lc.bill_id);
  const sources = new Set();
  for (const cost of lc.cost_lines) {
    let recognized = 0;
    let recognizedAccount = null;
    if (cost.source_bill_line != null) {
      const index = cost.source_bill_line;
      const line = Number.isInteger(index) && index >= 0 ? bill?.invoice_line_ids?.[index] : null;
      const posted = line && postedBillLine(bill, index);
      if (!posted || cost.source_bill_amount !== posted.amount || cost.source_bill_account_id !== posted.account) throw new Error('Invalid landed cost bill-line source');
      const { account, amount: original } = posted;
      if (bill?.state !== 'posted' || bill.move_type !== 'in_invoice' || (bill.company_id ?? 1) !== (lc.company_id ?? 1) || !line || sources.has(index)) throw new Error('Invalid or duplicate landed cost bill-line source');
      const alreadyUsed = (db.records['stock.landed.cost'] ?? []).some((other) => other.id !== lc.id && other.state === 'done' && other.bill_id === lc.bill_id && (other.cost_lines ?? []).some((item) => item.source_bill_line === index));
      if (alreadyUsed) throw new Error('Bill-line source already recognized by another landed cost');
      sources.add(index);
      if (!cost.account_id || !read(db, 'account.account', cost.account_id)) throw new Error('Select an account for each bill-linked cost line');
      recognized = original;
      recognizedAccount = account;
    }
    const amount = Number(cost.amount);
    if (!Number.isFinite(amount) || (amount < 0 && cost.source_bill_line == null)) throw new Error('Enter a nonnegative cost unless it is linked to a bill line');
    total = round(total + amount);
    const method = cost.split_method || 'quantity';
    const weights = targets.map(({ product, qty, layers, isPeriodic }) => method === 'equal' ? 1 : method === 'quantity' ? qty
      : method === 'value' ? (isPeriodic ? qty * (Number(product.cost) || 0) : layers.reduce((sum, layer) => sum + layer.value, 0))
        : method === 'weight' ? qty * (Number(product.weight) || 0) : method === 'volume' ? qty * (Number(product.volume) || 0) : NaN);
    const shares = allocateCents(amount, weights);
    const recognizedShares = allocateCents(recognized, weights);
    for (const [i, group] of targets.entries()) {
      group.amount = round(group.amount + shares[i]);
      group.costs.push({ amount: shares[i], recognized: recognizedShares[i], recognized_account_id: recognizedAccount, account_id: cost.account_id });
    }
  }
  const receiptTotals = new Map();
  for (const group of targets) receiptTotals.set(group.picking.id, round((receiptTotals.get(group.picking.id) ?? 0) + group.amount));
  if ([...receiptTotals.values()].some((amount) => amount < 0)) throw new Error('Landed cost net for each receipt must be nonnegative');
  if (!total && !targets.some((g) => g.costs.some((c) => c.amount || c.recognized))) throw new Error('Nothing to allocate');
  let next = db;
  for (const group of targets) {
    const { picking, product: p, amount, layers, isPeriodic } = group;
    const method = costMethod(next, p.id);
    const received = isPeriodic ? group.qty : layers.reduce((sum, l) => sum + l.quantity, 0);
    const remaining = isPeriodic ? 0 : layers.reduce((sum, l) => sum + l.remaining_qty, 0);
    const capitalized = isPeriodic || method === 'standard' ? 0 : round(amount * remaining / received);
    const expensed = round(amount - capitalized);
    const active = layers.filter((l) => l.remaining_qty > 0);
    const layerShares = active.length ? allocateCents(capitalized, active.map((l) => l.remaining_qty)) : [];
    if (active.some((layer, index) => round(layer.remaining_value + layerShares[index]) < 0)) throw new Error('Landed cost would make a valuation layer negative');
    const qty = ownedQuantity(next, read(next, 'product', p.id), lc.company_id ?? 1);
    if (!isPeriodic && method === 'average' && capitalized && qty > 0 && round((Number(p.cost) || 0) + capitalized / qty) < 0) throw new Error('Landed cost would make inventory value negative');
    for (const [index, layer] of active.entries()) {
      const share = layerShares[index];
      if (share) next = write(next, 'stock.valuation.layer', layer.id, { remaining_value: round(layer.remaining_value + share) });
    }
    if (!isPeriodic && method === 'average' && capitalized && qty > 0) next = writeCost(next, p.id, round((Number(p.cost) || 0) + capitalized / qty));
    let entryId = null;
    if (group.costs.some((c) => c.amount || c.recognized)) {
      const stock = isPeriodic ? null : stockAccount(next, p, 'valuation', lc.company_id ?? 1);
      const expense = stockAccount(next, p, 'cogs', lc.company_id ?? 1);
      const journal = read(next, 'account.journal', lc.journal_id || productProperty(next, p, 'property_stock_journal'))?.code || 'MISC';
      const entryLines = landedCostEntryLines(next, lc, group, { stock, expense, capitalized, expensed, isPeriodic });
      if (entryLines.length) {
        const entry = postEntry(next, { journal, date: lc.date || today(), company: lc.company_id ?? 1, ref: `Landed costs ${picking.name}`, lines: entryLines });
        next = entry.db; entryId = entry.id;
      }
    }
    if (!isPeriodic && capitalized) next = create(next, 'stock.valuation.layer', { company_id: lc.company_id ?? 1, product_id: p.id, date: lc.date || today(), reference: `Landed costs ${picking.name}`, description: `Landed costs ${picking.name}`, quantity: 0, value: capitalized, unit_cost: 0, kind: 'landed', picking_id: picking.id, move_id: entryId }).db;
  }
  return write(next, 'stock.landed.cost', lc.id, { state: 'done', amount_total: total });
}

/** On-hand per location from validated transfers that carry locations (incoming adds to dest, outgoing removes from source). */
export function locationStock(db, productId) {
  const by = new Map();
  for (const p of search(db, 'stock.picking').filter((x) => x.state === 'done')) {
    for (const m of (p.move_ids ?? []).filter((x) => x.product_id === productId)) {
      const dest = lineDestination(p, m);
      if (dest) by.set(dest, (by.get(dest) ?? 0) + Number(m.qty));
      const source = m.location_id ?? p.location_id;
      if (source) by.set(source, (by.get(source) ?? 0) - Number(m.qty));
    }
  }
  return [...by].filter(([, q]) => q !== 0).map(([location_id, qty]) => ({ location_id, qty }));
}

export const routeModels = {
  'stock.route': {
    label: 'Routes', fields: {
      name: { type: 'char', label: 'Name', required: true }, active: { type: 'boolean', label: 'Active' },
      supplied_wh_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Supplied Warehouse', readonly: true },
      supplier_wh_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Supplier Warehouse', readonly: true },
      rule_ids: { type: 'one2many', label: 'Rules', fields: {
        sequence: { type: 'integer', label: 'Sequence' }, product_id: { type: 'many2one', relation: 'product', label: 'Product' },
        categ_id: { type: 'many2one', relation: 'product.category', label: 'Product Category' }, package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Package' },
        action: { type: 'selection', label: 'Route', options: [['stock', 'From Stock'], ['mto_buy', 'Buy on Order'], ['mto_make', 'Manufacture on Order'], ['dropship', 'Dropship']] },
      }, newLine: () => ({ sequence: 10, action: 'stock' }) },
    },
    defaults: () => ({ active: true, rule_ids: [] }),
    guard: (db, before, r) => {
      if (before && ((before.supplied_wh_id ?? null) !== (r.supplied_wh_id ?? null) || (before.supplier_wh_id ?? null) !== (r.supplier_wh_id ?? null))) {
        return 'Supplied and supplier warehouses cannot be changed after creation';
      }
      if (!r.supplied_wh_id && !r.supplier_wh_id) return null;
      if (!r.supplied_wh_id || !r.supplier_wh_id) return 'Select both supplied and supplier warehouses';
      if (r.supplied_wh_id === r.supplier_wh_id) return 'Supplied and supplier warehouses must be different';
      const w = read(db, 'stock.warehouse', r.supplied_wh_id);
      const s = read(db, 'stock.warehouse', r.supplier_wh_id);
      if (!w || !s) return 'Select existing warehouses';
      if ((w.company_id ?? 1) !== (s.company_id ?? 1) || (r.company_id != null && (w.company_id ?? 1) !== r.company_id)) {
        return 'Resupply warehouses must belong to the same company';
      }
      if ((db.records['stock.route'] ?? []).some((x) => x.id !== r.id && x.supplied_wh_id === r.supplied_wh_id && x.supplier_wh_id === r.supplier_wh_id)) {
        return 'A resupply route already exists for these warehouses';
      }
      if (r.active !== false && !(w.resupply_wh_ids ?? []).includes(s.id)) return 'Select this supplier under Resupply From on the warehouse first';
      return null;
    },
    list: ['name', 'active'],
    form: { title: 'name', groups: [['active'], ['supplied_wh_id', 'supplier_wh_id']], tabs: [{ label: 'Rules', fields: ['rule_ids'] }] },
  },
  'stock.location': {
    label: 'Locations',
    fields: {
      name: { type: 'char', label: 'Location Name', required: true },
      parent_id: { type: 'many2one', relation: 'stock.location', label: 'Parent Location' },
      usage: { type: 'selection', label: 'Location Type', options: [['internal', 'Internal'], ['view', 'View'], ['transit', 'Transit'], ['inventory', 'Inventory Adjustment']] },
      barcode: { type: 'char', label: 'Barcode' },
    },
    defaults: () => ({ usage: 'internal' }),
    kanban: { title: 'name', lines: ['parent_id', 'usage'] },
    list: ['name', 'parent_id', 'usage', 'barcode'],
    form: { title: 'name', groups: [['parent_id', 'usage'], ['barcode']], chatter: true },
  },

  'stock.landed.cost': {
    label: 'Landed Costs',
    fields: {
      name: { type: 'char', label: 'Reference', required: true },
      picking_id: { type: 'many2one', relation: 'stock.picking', label: 'Receipt' },
      picking_ids: { type: 'many2many', relation: 'stock.picking', label: 'Receipts' },
      bill_id: { type: 'many2one', relation: 'account.move', label: 'Vendor Bill', readonly: true },
      source_warning: { type: 'text', label: 'Bill Source Warning', readonly: true },
      date: { type: 'date', label: 'Date' },
      journal_id: { type: 'many2one', relation: 'account.journal', label: 'Journal' },
      cost_lines: {
        type: 'one2many',
        label: 'Additional Costs',
        fields: { name: { type: 'char', label: 'Description' }, amount: { type: 'monetary', label: 'Cost' }, account_id: { type: 'many2one', relation: 'account.account', label: 'Account' }, source_bill_line: { type: 'integer', label: 'Bill Line Index (starting at 0)' }, source_bill_amount: { type: 'monetary', label: 'Bill Line Amount', readonly: true, hidden: true }, source_bill_account_id: { type: 'many2one', relation: 'account.account', label: 'Bill Line Account', readonly: true, hidden: true }, split_method: { type: 'selection', label: 'Split Method', options: [['quantity', 'By Quantity'], ['equal', 'Equal'], ['value', 'By Value'], ['weight', 'By Weight'], ['volume', 'By Volume']] } },
        newLine: () => ({ name: 'Freight', amount: 0, split_method: 'quantity' }),
      },
      amount_total: { type: 'monetary', label: 'Total', readonly: true },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['done', 'Posted']] },
    },
    defaults: () => ({ date: today(), state: 'draft', cost_lines: [] }),
    guard: (db, before, after) => before?.state === 'done' && ['state', 'company_id', 'picking_id', 'picking_ids', 'bill_id', 'date', 'journal_id', 'cost_lines', 'amount_total'].some((key) => stableValue(before[key]) !== stableValue(after[key])) ? 'Posted landed costs cannot be changed' : null,
    protectDelete: (db, r) => r.state === 'done' ? 'Posted landed costs cannot be deleted' : null,
    kanban: { title: 'name', lines: ['picking_id', 'amount_total'], badge: 'state' },
    list: ['date', 'name', 'picking_id', 'amount_total', 'state'],
    form: {
      statusbar: 'state',
      lockedWhen: (r) => r.state === 'done',
      buttons: [{ label: 'Validate', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: applyLandedCost(db, r) }) }],
      title: 'name',
      groups: [['picking_id', 'picking_ids', 'journal_id'], ['date', 'amount_total'], ['source_warning']],
      tabs: [{ label: 'Additional Costs', fields: ['cost_lines'] }],
      chatter: true,
    },
  },
};
