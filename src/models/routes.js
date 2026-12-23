// Procurement routes (make-to-order buy/manufacture, dropship) and storage locations.
import { create, read, search, write } from '../orm.js';
import { addDays, today } from './common.js';
import { companyCurrencyRecord } from '../money.js';
import { computeQtyToOrder, hasManualQty, orderOrderpoints } from './orderpoint.js';
import { rateAt } from './currency.js';
import { fiscalPositionFor, productTax } from './taxes.js';
import { convert, convertPrice, lineToStockQty, stockUomId, uomForLegacy, unitsCompatible } from './uom.js';
import { lineDestination } from './putaway.js';
import { doneQty, freeQtyAt } from './picking.js';
import { getRule, packageRouteIds, routeRules } from './stock-rule-search.js';
import { mainWarehouse } from './stock-location.js';
import { resupplyChain } from './resupply.js';
import { categoryRouteIds, customerLocationId, productRouteIds, productSupplyKind, ruleSupply } from './product-routes.js';
export { applyLandedCost } from './landed-costs.js';

const SUPPLY_ACTIONS = ['stock', 'mto_buy', 'mto_make', 'mto_resupply', 'dropship'];
// The actions a Mizan supply line (route.supply_rule_ids) can take.
const SUPPLY_LINE_ACTIONS = ['stock', 'mto_buy', 'mto_make', 'dropship'];

/** A Mizan supply line (route.supply_rule_ids) of `route` that applies to the product and package. */
function supplyLineAction(db, product, route, line) {
  const categoryIds = new Set();
  for (let c = read(db, 'product.category', product.categ_id); c && !categoryIds.has(c.id); c = read(db, 'product.category', c.parent_id)) categoryIds.add(c.id);
  const rule = [...(route.supply_rule_ids ?? [])].filter((r) => (!r.product_id || r.product_id === product.id) && (!r.categ_id || categoryIds.has(r.categ_id)) && (!r.package_id || r.package_id === line.package_id)).sort((a, b) => Number(a.sequence ?? 10) - Number(b.sequence ?? 10))[0];
  if (!rule || !SUPPLY_LINE_ACTIONS.includes(rule.action)) throw new Error('The selected route has no applicable rule');
  return rule.action;
}

/**
 * How a sale line is supplied, as the rules say (Odoo sale_stock _action_launch_stock_rule, then stock.rule run): the
 * rule found for the need in the customer location (the line's route, its package's routes, the product's and its
 * categories' routes, then the warehouse's routes; product-routes.js ruleSupply) dropships, buys or manufactures, or
 * takes from stock. A route holding Mizan supply lines (supply_rule_ids, rules by product, category or package with
 * no Odoo equivalent) decides by those lines when it is the first route set on the line, package, product or category.
 * `ctx`: { company_id, warehouse_id, taken (what earlier lines of the order take from a location, by location id) }.
 * Returns what ruleSupply does.
 */
export function routeSupply(db, product, line = {}, ctx = {}) {
  if (SUPPLY_ACTIONS.includes(line.procurement_route)) return { action: line.procurement_route, rule: null };
  const pkg = line.package_id && read(db, 'stock.quant.package', line.package_id);
  if (line.package_id && !pkg) throw new Error('Select an existing package');
  for (const id of [line.route_id, pkg?.route_id].filter(Boolean)) {
    const route = read(db, 'stock.route', id);
    if (!route || route.active === false) throw new Error('Select an active route');
  }
  const company = ctx.company_id ?? product.company_id ?? 1;
  const allOwn = productRouteIds(product);
  const own = allOwn.filter((id) => !read(db, 'stock.route', id)?.global_route);
  const pkgRoutes = packageRouteIds(db, pkg);
  // The package's routes in the order the rule search tries them (stock-rule-search.js getRule): the sale's company's
  // active routes, the product's own first, then by route sequence.
  const usable = (id) => {
    const route = id && read(db, 'stock.route', id);
    return route && route.active !== false && (route.company_id == null || route.company_id === company) ? route : null;
  };
  const pkgOrdered = pkgRoutes.map((id, i) => ({ id, i, route: usable(id) })).filter((x) => x.route)
    .sort((a, b) => Number(!allOwn.includes(a.id)) - Number(!allOwn.includes(b.id)) || Number(a.route.sequence ?? 0) - Number(b.route.sequence ?? 0) || a.i - b.i)
    .map((x) => x.route);
  const first = [line.route_id && read(db, 'stock.route', line.route_id), ...pkgOrdered, ...[...own, ...categoryRouteIds(db, product.categ_id)].map((id) => id && read(db, 'stock.route', id))]
    .find((r) => r && r.active !== false && (r.company_id == null || r.company_id === company));
  // A resupply route's generated From Stock line predates its transit rules (resupply.js): its rules decide.
  const ruled = first?.supplied_wh_id && routeRules(db, first.id).length > 0;
  if (first && !ruled && (first.supply_rule_ids ?? []).length) return { action: supplyLineAction(db, product, first, line), rule: null };
  const customers = customerLocationId(db, company);
  if (!customers) return { action: productSupplyKind(db, product), rule: null };
  // Odoo: the order's warehouse (its company's default one when the order names none, as its delivery takes).
  const warehouseId = ctx.warehouse_id ?? mainWarehouse(db, company)?.id ?? null;
  // Odoo compares the move's product_qty, the line's quantity in the product's unit.
  const qty = lineToStockQty(db, { ...line, qty: Number(line.qty) || 0 }, product);
  const values = { route_ids: line.route_id ? [line.route_id] : [], package_route_ids: pkgRoutes, warehouse_id: warehouseId, company_id: company, qty, product };
  const rule = getRule(db, product.id, customers, values);
  // A database whose warehouses have no rules yet supplies as the product's own routes say.
  if (!rule) return { action: productSupplyKind(db, product), rule: null };
  // Take From Stock, if unavailable, Trigger Another Rule: what is free at the rule's source for the order's company
  // (Odoo stock.move _prepare_procurement_qty: free_qty with the move's source location as context).
  return ruleSupply(db, product.id, rule, values, (src) => freeQtyAt(db, product.id, { company, locationId: src }) - (ctx.taken?.(src) ?? 0));
}

/** The supply action of a sale line (routeSupply): stock, mto_buy, mto_make, mto_resupply or dropship. */
export const routeAction = (db, product, line = {}, ctx = {}) => routeSupply(db, product, line, ctx).action;

/**
 * The vendor a buy-on-order or dropship RFQ goes to: the product's own vendor, else the vendor line Odoo's
 * purchase_stock _pick_supplier settles on, dropping the minimum quantity, then the unit, then the validity dates
 * (vendorLine in turn, then any line of the company). Null when the product has neither.
 */
export function procurementVendor(db, product, { qty = 0, uomId = null, companyId = null, date = today() } = {}) {
  if (!product) return null;
  if (product.vendor_id) return product.vendor_id;
  const line = vendorLine(db, product.id, { qty, date, uomId, companyId })
    ?? vendorLine(db, product.id, { qty: Infinity, date, uomId, companyId })
    ?? vendorLine(db, product.id, { qty: Infinity, date, companyId })
    ?? supplierLines(db, product.id, { companyId }).sort((a, b) => Number(a.sequence ?? 10) - Number(b.sequence ?? 10) || Number(a.price) - Number(b.price) || a.id - b.id)[0];
  return line?.partner_id ?? null;
}

/**
 * The supply of each line of a sale being confirmed, in turn: a line served from stock if available leaves less for the
 * next ones (Odoo _action_confirm consumed_from_stock_dict). Returns { lines (with their procurement_route), missing
 * (line index → { qty in the product's unit, route }: what such a line lacks, which alone is ordered), delays (line index
 * → the days its delivery's rule takes, which its supply is due earlier) }.
 */
export function supplyLines(db, order) {
  const taken = new Map();
  const missing = new Map();
  const delays = new Map();
  const lines = (order.order_line ?? []).map((line, i) => {
    const product = read(db, 'product', line.product_id);
    if (product?.type !== 'goods') return line;
    const key = (src) => `${product.id}|${src}`;
    const supply = routeSupply(db, product, line, { company_id: order.company_id, warehouse_id: order.warehouse_id, taken: (src) => taken.get(key(src)) ?? 0 });
    if (supply.source_id) taken.set(key(supply.source_id), (taken.get(key(supply.source_id)) ?? 0) + supply.from_stock);
    if (supply.missing > 0 && supply.action !== 'stock') missing.set(i, { qty: supply.missing, route: supply.route });
    if (supply.delay) delays.set(i, supply.delay);
    return { ...line, procurement_route: supply.action };
  });
  return { lines, missing, delays };
}

/**
 * The terms of a line bought for a sale (Odoo purchase_stock _prepare_purchase_order): the vendor pricelist price in its
 * currency (a row without one is in the company currency; no row at all takes the vendor's purchase currency and the
 * product `cost`), and the product's vendor taxes through the
 * vendor's fiscal position. `requisition_id` is the blanket order whose price it is, when one can still serve the
 * quantity on top of its own lines in `alongside` (each tagged with its RFQ's agreement). Without an exchange rate the line keeps the cost as a pending price, repriced when
 * the RFQ is sent or confirmed, so a missing rate never blocks the sale.
 */
function buyTerms(db, product, { vendor, qty, uomId, date, companyId, cost, alongside }) {
  const accept = (s) => !s.purchase_requisition_id || blanketCanServe(db, s.purchase_requisition_id, product.id, qty, { uomId, date, companyId,
    alongside: alongside.filter((l) => l.product_id === product.id && l.requisition_id === s.purchase_requisition_id) });
  const seller = { partnerId: vendor, qty, uomId, date, companyId, accept };
  const info = vendorLine(db, product.id, seller);
  const own = (read(db, 'res.partner', vendor)?.purchase_currency_lines ?? []).find((l) => (l.company_id ?? 1) === companyId)?.currency_id;
  const currencyId = info ? info.currency_id ?? search(db, 'res.currency').find((c) => c.name === info.currency)?.id ?? null : own ?? null;
  const fiscalPositionId = fiscalPositionFor(db, vendor, companyId);
  const terms = { fiscal_position_id: fiscalPositionId, tax: productTax(db, product, 'purchase', fiscalPositionId, companyId) ?? { tax: 0 } };
  try {
    const priced = info && vendorPrice(db, product.id, { ...seller, currencyId });
    return { ...terms, currency_id: currencyId, requisition_id: priced?.requisition_id ?? null, price: { price_unit: Math.round((priced ? priced.price : cost * rateAt(db, currencyId, date, companyId)) * 1e6) / 1e6 } };
  } catch {
    return { ...terms, currency_id: null, requisition_id: null, price: { price_unit: cost, technical_price_unit: cost, price_pending: true } };
  }
}

/**
 * On sale confirmation, apply each product's route:
 * - stock (default): served from stock by the delivery order;
 * - mto_buy: an RFQ to the product vendor for the ordered quantity;
 * - mto_make: a manufacturing order (with the product's BoM) for the ordered quantity;
 * - mto_resupply: the resupply chain from the supplier warehouse through transit into the order's warehouse;
 * - dropship: an RFQ to the vendor shipped straight to the customer (no delivery from our stock).
 * `lineDates[i]`: the day sale line i is needed (sale-lead-time.js saleProcurementDates); a line bought on order or
 * dropshipped is expected from the vendor that day, and the RFQ is due that many vendor lead days earlier (Odoo
 * purchase_stock _run_buy: the purchase line's date_planned is the procurement's, the order's date_order the earliest
 * date_planned less the vendor's delay); a manufacturing order is due that day and starts its bill of materials' lead
 * time earlier, and a resupply arrives that day. `delays` (supplyLines) brings each of these forward by the days the
 * delivery's own rule takes.
 * A line in `missing` (supplyLines) orders only what the stock lacks, and its delivery takes any stock, as Odoo's
 * Take From Stock, if unavailable, Trigger Another Rule move does: it is not held for that order.
 * Returns { db, stockLines } where stockLines still go through our warehouse, each with its `order_line_index`.
 */
export function procure(db, order, { missing = new Map(), lineDates = [], delays = new Map() } = {}) {
  let next = db;
  const stockLines = [];
  // RFQs for MTO buy and dropship, one per vendor, currency and agreement (kept separate).
  const rfqs = new Map();
  const buy = (kind, vendor, product, qty, uomId, cost, line) => {
    const companyId = order.company_id ?? 1;
    const date = line.order_by > today() ? line.order_by : today();
    const alongside = [...rfqs.values()].flatMap((r) => r.lines.map((l) => ({ ...l, requisition_id: r.head.requisition_id })));
    const { price, tax, ...head } = buyTerms(next, product, { vendor, qty, uomId, date, companyId, cost, alongside });
    const key = [kind, vendor, head.currency_id, head.requisition_id].join(':');
    const rfq = rfqs.get(key) ?? { kind, vendor, head, lines: [] };
    rfqs.set(key, { ...rfq, lines: [...rfq.lines, { ...line, ...price, ...tax }] });
  };
  for (const [lineIndex, line] of (order.order_line ?? []).entries()) {
    const p = read(next, 'product', line.product_id);
    if (!p || p.type !== 'goods') { stockLines.push({ ...line, order_line_index: lineIndex }); continue; }
    const route = routeAction(next, p, line, { company_id: order.company_id, warehouse_id: order.warehouse_id });
    const lacks = missing.get(lineIndex);
    const stockUnit = p.uom_id ?? uomForLegacy(next, p.uom || 'unit')?.id;
    const demand = !lacks ? Number(line.qty) || 0 : line.uom_id && stockUnit ? convert(next, lacks.qty, stockUnit, line.uom_id, { round: false }) : lacks.qty;
    const stockDemand = lacks ? lacks.qty : lineToStockQty(next, line, p);
    const purchasePrice = line.uom_id && stockUnit ? convertPrice(next, Number(p.cost) || 0, stockUnit, line.uom_id) : Number(p.cost) || 0;
    const vendor = ['dropship', 'mto_buy'].includes(route) ? procurementVendor(next, p, { qty: demand, uomId: line.uom_id ?? stockUnit, companyId: order.company_id ?? null }) : null;
    const needed = lineDates[lineIndex] ? addDays(lineDates[lineIndex], -(delays.get(lineIndex) ?? 0)) : null;
    // The vendor's lead days for this product (Odoo values['supplier'].delay; none without a vendor pricelist line).
    const vendorDelay = () => Number(vendorLine(next, p.id, { partnerId: vendor, qty: demand, uomId: line.uom_id ?? stockUnit, companyId: order.company_id ?? null })?.delay) || 0;
    const planned = () => (needed ? { date_planned: needed, order_by: addDays(needed, -vendorDelay()) } : {});
    if (route === 'dropship') {
      if (!vendor) throw new Error(`${p.name}: set a vendor to dropship`);
      buy('drop', vendor, p, line.qty, line.uom_id ?? stockUnit, purchasePrice, { product_id: p.id, qty: line.qty, so_line: lineIndex, ...(line.uom_id ? { uom_id: line.uom_id } : {}), ...planned() });
      continue;
    }
    stockLines.push({ ...line, order_line_index: lineIndex, ...(lacks ? { procurement_route: 'stock' } : {}) });
    if (!(demand > 0)) continue;
    if (route === 'mto_buy') {
      if (!vendor) throw new Error(`${p.name}: set a vendor to buy on order`);
      buy('buy', vendor, p, demand, line.uom_id ?? stockUnit, purchasePrice, { product_id: p.id, qty: demand, so_line: lineIndex, ...(line.uom_id ? { uom_id: line.uom_id } : {}), ...planned() });
    } else if (route === 'mto_resupply') {
      // Odoo: the make-to-order delivery rule's source is supplied by the resupply route's transit rules.
      const resupplyRoute = lacks?.route ?? routeSupply(next, p, { ...line, procurement_route: undefined }, { company_id: order.company_id, warehouse_id: order.warehouse_id }).route;
      if (!resupplyRoute) throw new Error('The selected route has no applicable rule');
      // The chain belongs to the sale (Odoo: its moves carry the sale's reference), so cancelling the sale cancels it
      // and the delivery waits for what it brings; its own moves take the supplier warehouse's stock.
      next = resupplyChain(next, { route: resupplyRoute, product_id: p.id, qty: stockDemand, origin: order.name, ...(needed ? { date: needed } : {}),
        link: { sale_id: order.id }, move: { so_line: lineIndex, procurement_route: 'stock' } });
    } else if (route === 'mto_make') {
      const bom = search(next, 'mrp.bom').find((b) => b.product_id === p.id);
      if (!bom) throw new Error(`${p.name}: create a bill of materials to manufacture on order`);
      next = create(next, 'mrp.production', { product_id: p.id, bom_id: bom.id, product_qty: stockDemand, state: 'draft', origin: order.name, sale_id: order.id, so_line: lineIndex, company_id: order.company_id,
        ...(needed ? { date_start: addDays(needed, -(Number(bom.produce_delay) || 0)), date_deadline: needed } : {}) }).db;
    }
  }
  for (const { kind, vendor, head: { currency_id, requisition_id, fiscal_position_id }, lines: planned } of rfqs.values()) {
    const orderBy = planned.map((l) => l.order_by).filter(Boolean).sort()[0];
    const lines = planned.map(({ order_by, ...l }) => l);
    const made = create(next, 'purchase.order', {
      ...(orderBy ? { date_order: orderBy } : {}),
      partner_id: Number(vendor), order_line: lines, origin: order.name,
      dropship_partner_id: kind === 'drop' ? (order.partner_shipping_id ?? order.partner_id) : null, sale_id: order.id,
      company_id: order.company_id, currency_id, ...(fiscal_position_id ? { fiscal_position_id } : {}),
      ...(requisition_id ? { requisition_id } : {}),
    });
    next = made.db;
    const agreement = requisition_id ? read(next, 'purchase.requisition', requisition_id) : null;
    if (agreement) next = write(next, 'purchase.requisition', agreement.id, { purchase_ids: [...(agreement.purchase_ids ?? []), { purchase_id: made.id }] });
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

/** On-hand per location from validated transfers that carry locations (incoming adds to dest, outgoing removes from source). */
export function locationStock(db, productId) {
  const by = new Map();
  for (const p of search(db, 'stock.picking').filter((x) => x.state === 'done')) {
    for (const m of (p.move_ids ?? []).filter((x) => x.product_id === productId)) {
      const dest = lineDestination(p, m);
      if (dest) by.set(dest, (by.get(dest) ?? 0) + doneQty(m));
      const source = m.location_id ?? p.location_id;
      if (source) by.set(source, (by.get(source) ?? 0) - doneQty(m));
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
      // Mizan's supply rules (before stock.rule): which supply applies to which product, category or package.
      supply_rule_ids: { type: 'one2many', label: 'Supply Rules', fields: {
        sequence: { type: 'integer', label: 'Sequence' }, product_id: { type: 'many2one', relation: 'product', label: 'Product' },
        categ_id: { type: 'many2one', relation: 'product.category', label: 'Product Category' }, package_id: { type: 'many2one', relation: 'stock.quant.package', label: 'Package' },
        action: { type: 'selection', label: 'Route', options: [['stock', 'From Stock'], ['mto_buy', 'Buy on Order'], ['mto_make', 'Manufacture on Order'], ['dropship', 'Dropship']] },
      }, newLine: () => ({ sequence: 10, action: 'stock' }) },
    },
    defaults: () => ({ active: true, supply_rule_ids: [] }),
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
    form: { title: 'name', groups: [['active'], ['supplied_wh_id', 'supplier_wh_id']], tabs: [{ label: 'Supply Rules', fields: ['supply_rule_ids'] }] },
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
};
