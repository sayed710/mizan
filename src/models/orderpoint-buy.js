// Buy-route replenishment for reordering rules (additive RFQ lines, explicit supplier_id, A2 min rules).
import { create, read, search, write } from '../orm.js';
import { today } from './common.js';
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
export function buyOrderpoint(db, op, prod, qty) {
  let next = db;
  const companyId = op.company_id ?? 1;
  const stockUnit = stockUomId(next, prod);
  const lineUnit = stockUnit ? { uom_id: stockUnit } : {};
  const ownLine = ownLineOf(op);
  const serves = servesDemand(next, op, stockUnit);
  const servesTotal = servesDemand(next, op, stockUnit, { includeOwn: false });
  const at = today();

  const { seller, partnerId: vendor, qualified, explicit } = effectiveSupplierForRule(next, op, prod, qty, at);
  if (!vendor) return next;

  const requisitionId = seller?.requisition_id ?? seller?.purchase_requisition_id ?? null;
  const requisition = read(next, 'purchase.requisition', requisitionId) ?? null;

  const priceForQty = (targetQty, orderUnit, currencyId, date, includesOwn = false) => {
    const checkServes = includesOwn ? servesTotal : serves;
    if (explicit && seller) {
      const targetServes = checkServes(seller, targetQty);
      const min = supplierMinQty(next, prod, seller, orderUnit, { round: false });
      return reaches(targetQty, min) && targetServes
        ? priceFromInfo(next, prod, seller, orderUnit, currencyId, date, companyId)
        : 0;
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
    return 0;
  };

  const tax = productTax(next, prod, 'purchase', null, companyId) ?? { tax: 0 };
  const existingRfq = draftFor(next, op, vendor, requisitionId);

  if (existingRfq) {
    const lines = [...(existingRfq.order_line ?? [])];
    const onDate = existingRfq.date_order || at;
    const lineIdx = lines.findIndex(ownLine);
    if (lineIdx >= 0) {
      const line = lines[lineIdx];
      const lineUom = line.uom_id ?? stockUnit;
      const addQty = line.uom_id && stockUnit && line.uom_id !== stockUnit
        ? convert(next, qty, stockUnit, line.uom_id, { round: false })
        : qty;
      const newQty = (Number(line.qty) || 0) + addQty;
      const newPrice = priceForQty(newQty, lineUom, existingRfq.currency_id ?? null, onDate, true);
      lines[lineIdx] = {
        ...line,
        ...(line.uom_id ? {} : lineUnit),
        qty: newQty,
        price_unit: newPrice,
        ...(line.technical_price_unit == null ? {} : { technical_price_unit: newPrice }),
      };
    } else {
      const linePrice = priceForQty(qty, stockUnit, existingRfq.currency_id ?? null, onDate);
      lines.push({ product_id: op.product_id, orderpoint_id: op.id, qty, price_unit: linePrice, ...lineUnit, ...tax });
    }
    return write(next, 'purchase.order', existingRfq.id, { order_line: lines });
  }

  const companyPrice = qualified && seller
    ? priceFromInfo(next, prod, seller, stockUnit, null, at, companyId)
    : (!seller && prod?.vendor_id === vendor ? (Number(prod?.cost) || 0) : 0);
  const priceUnit = requisition && qualified && seller
    ? priceFromInfo(next, prod, seller, stockUnit, requisition.currency_id ?? null, at, companyId)
    : companyPrice;

  const out = create(next, 'purchase.order', {
    partner_id: vendor,
    order_line: [{ product_id: op.product_id, orderpoint_id: op.id, qty, price_unit: priceUnit, ...lineUnit, ...tax }],
    origin: 'Replenishment',
    company_id: companyId,
    ...(op.warehouse_id ? { warehouse_id: op.warehouse_id } : {}),
    ...(requisition ? { requisition_id: requisitionId, currency_id: requisition.currency_id ?? null } : {}),
  });
  return requisition
    ? write(out.db, 'purchase.requisition', requisitionId, { purchase_ids: [...(requisition.purchase_ids ?? []), { purchase_id: out.id }] })
    : out.db;
}
