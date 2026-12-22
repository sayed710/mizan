// Buy-route replenishment for reordering rules (additive RFQ lines, explicit supplier_id, A2 min rules).
import { create, read, search, write } from '../orm.js';
import { addDays, today } from './common.js';
import { companyCurrencyRecord } from '../money.js';
import { rateAt } from './currency.js';
import { reaches, supplierMinQty, supplierUomId, vendorPrice } from './routes.js';
import { productTax } from './taxes.js';
import { convert, convertPrice, stockUomId } from './uom.js';
import {
  effectiveSupplierForRule,
  isReplenishment,
  ownLineOf,
  servesDemand,
} from './orderpoint-forecast.js';

/** Draft replenishment RFQ matching this rule's vendor, blanket agreement, and warehouse. */
export const draftFor = (db, op, partnerId, requisitionId) =>
  search(db, 'purchase.order').find(
    (po) =>
      isReplenishment(op)(po)
      && po.partner_id === partnerId
      && (po.requisition_id ?? null) === requisitionId
      && (!op.warehouse_id || po.warehouse_id === op.warehouse_id),
  );

function priceFromInfo(db, product, info, orderUnit, currencyId, date, companyId) {
  const targetCurrency = companyCurrencyRecord(db, companyId);
  const legacyCurrency = info.currency && search(db, 'res.currency').find((c) => c.name === info.currency);
  const sourceCurrency = info.currency_id ?? legacyCurrency?.id ?? null;
  if (info.currency && !sourceCurrency && info.currency !== targetCurrency.name) {
    throw new Error(`Currency ${info.currency} not found`);
  }
  const infoUnit = supplierUomId(db, product, info);
  const unitPrice = infoUnit && orderUnit ? convertPrice(db, info.price, infoUnit, orderUnit) : Number(info.price);
  return unitPrice / rateAt(db, sourceCurrency, date, companyId) * rateAt(db, currencyId, date, companyId);
}

/** Creates or extends the vendor's draft replenishment RFQ with a Buy rule's incremental quantity (in stock units). */
export const buyOrderpoint = (db, op, prod, qty, at = today()) => buyOrderpointOrder(db, op, prod, qty, at).db;

/** buyOrderpoint, also saying which purchase order it made or extended (`orderId`; null when there is no vendor). */
export function buyOrderpointOrder(db, op, prod, qty, at = today()) {
  let next = db;
  const companyId = op.company_id ?? 1;
  const stockUnit = stockUomId(next, prod);
  const lineUnit = stockUnit ? { uom_id: stockUnit } : {};
  const ownLine = ownLineOf(op);
  const serves = servesDemand(next, op, stockUnit);
  const servesTotal = servesDemand(next, op, stockUnit, { includeOwn: false });

  const { seller, partnerId: vendor, qualified, explicit, offAgreement } = effectiveSupplierForRule(next, op, prod, qty, at);
  if (!vendor) return { db: next, orderId: null };

  const requisitionId = offAgreement ? null : seller?.requisition_id ?? seller?.purchase_requisition_id ?? null;
  const requisition = read(next, 'purchase.requisition', requisitionId) ?? null;

  // Null when no vendor line prices the quantity.
  const priceForQty = (targetQty, orderUnit, currencyId, date, includesOwn = false) => {
    const checkServes = includesOwn ? servesTotal : serves;
    if (explicit && seller && !offAgreement) {
      const targetServes = checkServes(seller, targetQty);
      const min = supplierMinQty(next, prod, seller, orderUnit, { round: false });
      return reaches(targetQty, min) && targetServes
        ? priceFromInfo(next, prod, seller, orderUnit, currencyId, date, companyId)
        : null;
    }
    const priced = vendorPrice(next, op.product_id, {
      partnerId: vendor,
      companyId,
      currencyId,
      date,
      requisitionId,
      qty: targetQty,
      uomId: orderUnit,
      accept: (s) => checkServes(s, targetQty),
    });
    if (priced) return priced.price;
    if (!seller && prod?.vendor_id === vendor && prod?.cost) {
      return Number(prod.cost) * rateAt(next, currencyId, date, companyId);
    }
    return null;
  };

  const tax = productTax(next, prod, 'purchase', null, companyId) ?? { tax: 0 };
  const existingRfq = draftFor(next, op, vendor, requisitionId);
  // A reordering rule's buy step date (orderpoint.js datedBuyRule): the line is due then, unless that is what this
  // vendor line gives by itself (an order today, due its lead time later); a new RFQ is ordered the lead time earlier.
  const delay = Number(seller?.delay) || 0;
  const lineDay = op.line_date ?? (op.supply_date && op.supply_date !== addDays(at, delay) ? op.supply_date : null);
  const supplyOrderDate = op.supply_date ? addDays(op.supply_date, -delay) : null;
  const orderDay = op.order_date ?? (supplyOrderDate && supplyOrderDate > at ? supplyOrderDate : null);
  const lineDate = lineDay ? { date_planned: lineDay } : {};
  // A line feeding a transfer (Odoo move_dest_ids: the buy rule reached through a make-to-order pull) is its own line:
  // that transfer, not the line, counts the goods for the reordering rule.
  const dest = op.move_dest_picking_id ? { move_dest_picking_id: op.move_dest_picking_id } : {};

  if (existingRfq) {
    const lines = [...(existingRfq.order_line ?? [])];
    const onDate = existingRfq.date_order || at;
    const lineIdx = dest.move_dest_picking_id ? -1 : lines.findIndex((l) => ownLine(l) && !l.move_dest_picking_id);
    if (lineIdx >= 0) {
      // Merge into the existing line (Odoo's `_update_purchase_order_line`): quantity and price
      // only; date_planned stays as it was, so lineDate is deliberately not applied here.
      const line = lines[lineIdx];
      const lineUom = line.uom_id ?? stockUnit;
      const addQty = line.uom_id && stockUnit && line.uom_id !== stockUnit
        ? convert(next, qty, stockUnit, line.uom_id, { round: false })
        : qty;
      const newQty = (Number(line.qty) || 0) + addQty;
      const newPrice = priceForQty(newQty, lineUom, existingRfq.currency_id ?? null, onDate, true) ?? line.price_unit;
      lines[lineIdx] = {
        ...line,
        ...(line.uom_id ? {} : lineUnit),
        qty: newQty,
        price_unit: newPrice,
        ...(line.technical_price_unit == null ? {} : { technical_price_unit: newPrice }),
      };
    } else {
      const linePrice = priceForQty(qty, stockUnit, existingRfq.currency_id ?? null, onDate) ?? 0;
      lines.push({ product_id: op.product_id, orderpoint_id: op.id, qty, price_unit: linePrice, ...lineUnit, ...tax, ...lineDate, ...dest });
      // Odoo _run_buy: a new line moves the RFQ's order date earlier when the order's receipt date (its earliest line's,
      // else the new line's) less this vendor's lead time comes before it.
      const planned = existingRfq.date_planned
        || (existingRfq.order_line ?? []).map((l) => l.date_planned).filter(Boolean).sort()[0]
        || lineDay || addDays(at, delay);
      const orderDate = addDays(String(planned).slice(0, 10), -delay);
      if (existingRfq.date_order && orderDate < String(existingRfq.date_order).slice(0, 10)) {
        // An undated line is due the vendor's lead time from today (datedBuyRule), not from the moved order date.
        if (!lineDay) lines[lines.length - 1] = { ...lines[lines.length - 1], date_planned: addDays(at, delay) };
        return { db: write(next, 'purchase.order', existingRfq.id, { order_line: lines, date_order: orderDate }), orderId: existingRfq.id };
      }
    }
    // Odoo _update_purchase_order_line: a quantity merged into an existing line changes its quantity and price, not its
    // dates (nor the order's).
    return { db: write(next, 'purchase.order', existingRfq.id, { order_line: lines }), orderId: existingRfq.id };
  }

  const companyPrice = offAgreement ? priceForQty(qty, stockUnit, null, at) ?? 0 : qualified && seller
    ? priceFromInfo(next, prod, seller, stockUnit, null, at, companyId)
    : (!seller && prod?.vendor_id === vendor ? (Number(prod?.cost) || 0) : 0);
  const priceUnit = requisition && qualified && seller
    ? priceFromInfo(next, prod, seller, stockUnit, requisition.currency_id ?? null, at, companyId)
    : companyPrice;

  const out = create(next, 'purchase.order', {
    partner_id: vendor,
    order_line: [{ product_id: op.product_id, orderpoint_id: op.id, qty, price_unit: priceUnit, ...lineUnit, ...tax, ...lineDate, ...dest }],
    origin: op.origin ?? 'Replenishment',
    company_id: companyId,
    // Odoo _prepare_purchase_order: the order date is the line's date less the vendor's lead time.
    ...(orderDay ? { date_order: orderDay } : {}),
    ...(op.warehouse_id ? { warehouse_id: op.warehouse_id } : {}),
    ...(requisition ? { requisition_id: requisitionId, currency_id: requisition.currency_id ?? null } : {}),
  });
  return {
    db: requisition ? write(out.db, 'purchase.requisition', requisitionId, { purchase_ids: [...(requisition.purchase_ids ?? []), { purchase_id: out.id }] }) : out.db,
    orderId: out.id,
  };
}
