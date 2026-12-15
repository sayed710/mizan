// Reordering rules (stock.warehouse.orderpoint) for automated and manual replenishment.
import { create, read, search, write } from '../orm.js';
import { addDays, pad, today } from './common.js';
import { blanketCanServe, supplierMinQty, usableSuppliers, vendorLine, vendorPrice } from './routes.js';
import { rateAt } from './currency.js';
import { productTax } from './taxes.js';
import { convert, stockUomId } from './uom.js';
import { ensureMainWarehouse, mainWarehouse } from './warehouse.js';

export function childLocationIds(db, rootLocationId) {
  const ids = new Set([rootLocationId]);
  const all = db.records['stock.location'] ?? [];
  let size;
  do {
    size = ids.size;
    for (const l of all) {
      if (ids.has(l.parent_id)) ids.add(l.id);
    }
  } while (size !== ids.size);
  return ids;
}

/** Total on-hand quantity for this rule's product from internal quants at location and children. */
export function getOnHand(db, op) {
  const childIds = childLocationIds(db, op.location_id);
  const internalLocs = new Set(
    [...childIds].filter((id) => read(db, 'stock.location', id)?.usage === 'internal'),
  );
  const prodQuants = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === op.product_id);
  if (!prodQuants.length) {
    const wh = op.warehouse_id ? read(db, 'stock.warehouse', op.warehouse_id) : null;
    if (!wh || op.location_id === wh.lot_stock_id) {
      const p = read(db, 'product', op.product_id);
      return Number(p?.qty_available) || 0;
    }
    return 0;
  }
  const quants = prodQuants.filter(
    (q) =>
      internalLocs.has(q.location_id) &&
      (!op.company_id || !q.company_id || q.company_id === op.company_id),
  );
  return quants.reduce((sum, q) => sum + (Number(q.quantity) || 0), 0);
}

/** Forecast quantity = on hand + incoming confirmed receipts or MOs - outgoing reserved or confirmed deliveries. */
export function getForecast(db, op) {
  const onHand = getOnHand(db, op);
  const childIds = childLocationIds(db, op.location_id);
  const wh = op.warehouse_id ? read(db, 'stock.warehouse', op.warehouse_id) : null;
  const isWhStockLoc = wh && wh.lot_stock_id === op.location_id;

  // Incoming confirmed receipts (stock.picking incoming in waiting/ready)
  const incomingPickings = (db.records['stock.picking'] ?? []).filter((p) => {
    if (p.picking_type !== 'incoming' || !['waiting', 'ready'].includes(p.state)) return false;
    if (op.company_id && p.company_id && p.company_id !== op.company_id) return false;
    return childIds.has(p.location_dest_id) || (isWhStockLoc && (p.warehouse_id === op.warehouse_id || !p.location_dest_id));
  });
  let incomingReceiptQty = 0;
  for (const p of incomingPickings) {
    for (const m of p.move_ids ?? []) {
      if (m.product_id === op.product_id) incomingReceiptQty += Number(m.qty) || 0;
    }
  }

  // Incoming confirmed manufacturing orders (mrp.production in confirmed/progress)
  const incomingMos = (db.records['mrp.production'] ?? []).filter((mo) => {
    if (mo.product_id !== op.product_id || !['confirmed', 'progress'].includes(mo.state)) return false;
    if (op.company_id && mo.company_id && mo.company_id !== op.company_id) return false;
    return true;
  });
  const incomingMoQty = incomingMos.reduce((sum, mo) => sum + (Number(mo.product_qty) || 0), 0);

  // Outgoing reserved or confirmed deliveries (stock.picking outgoing in waiting/ready)
  const outgoingPickings = (db.records['stock.picking'] ?? []).filter((p) => {
    if (p.picking_type !== 'outgoing' || !['waiting', 'ready'].includes(p.state)) return false;
    if (op.company_id && p.company_id && p.company_id !== op.company_id) return false;
    return childIds.has(p.location_id) || (isWhStockLoc && (p.warehouse_id === op.warehouse_id || !p.location_id));
  });
  let outgoingDeliveryQty = 0;
  for (const p of outgoingPickings) {
    for (const m of p.move_ids ?? []) {
      if (m.product_id === op.product_id) outgoingDeliveryQty += Number(m.qty) || 0;
    }
  }

  return onHand + incomingReceiptQty + incomingMoQty - outgoingDeliveryQty;
}

/** Whether a reordering rule manufactures or buys: its own route, else the product's. */
export const orderpointRoute = (op, product) => op.route_id || (product?.route === 'mto_make' ? 'manufacture' : 'buy');

/** Rounds a stock-unit quantity up to whole packs of the product's smallest packaging (unchanged without one). */
function packRounding(db, productId) {
  const packs = (db.records['product.packaging'] ?? []).filter((pk) => pk.product_id === productId && Number(pk.qty) > 0).map((pk) => Number(pk.qty));
  const packQty = packs.length ? Math.min(...packs) : 0;
  return (q) => (packQty ? Math.ceil(q / packQty) * packQty : q);
}

/**
 * The vendor lines a Buy rule can order from today, in stock units: the rule company's and the shared ones, a blanket
 * order's only while the agreement can serve what its minimum would really order (`ordered` of the raised quantity), so
 * an agreement that cannot never inflates or takes a demand.
 */
const demandSuppliers = (db, prod, qty, { companyId, stockUnit, ordered, serves }) => usableSuppliers(db, prod, stockUnit, { companyId })
  .map((s) => ({ ...s, stockMin: supplierMinQty(db, prod, s, stockUnit, { round: true }) }))
  .filter((s) => serves(s, ordered(Math.max(qty, s.stockMin))));

const ownLineOf = (op) => (l) => l.orderpoint_id === op.id && l.product_id === op.product_id;
const isReplenishment = (op) => (po) => po.state === 'draft' && po.origin === 'Replenishment' && (po.company_id ?? 1) === (op.company_id ?? 1);
/** The draft RFQ a rule would extend for a vendor and agreement, delivering to the rule's warehouse (none: a new one is made). */
const draftFor = (db, op, partnerId, requisitionId) => search(db, 'purchase.order').find((po) => isReplenishment(op)(po) && po.partner_id === partnerId
  && (po.requisition_id ?? null) === requisitionId && (!op.warehouse_id || (po.warehouse_id ?? op.warehouse_id) === op.warehouse_id));

/**
 * A blanket order competes only while it can serve the demand with the product's lines of other rules on its draft
 * replenishment RFQs, whatever their warehouse, so two rules cannot together order more than the agreement has left.
 */
const servesDemand = (db, op, stockUnit) => (s, qty) => {
  if (!s.purchase_requisition_id) return true;
  const alongside = search(db, 'purchase.order').filter((po) => isReplenishment(op)(po) && po.requisition_id === s.purchase_requisition_id)
    .flatMap((po) => po.order_line ?? []).filter((l) => !ownLineOf(op)(l) && !l.display_type && l.product_id === op.product_id);
  return blanketCanServe(db, s.purchase_requisition_id, op.product_id, qty, { uomId: stockUnit, companyId: op.company_id ?? 1, alongside });
};

/**
 * The vendor a Buy rule's demand goes to and the minimum it raises the demand to, decided once for the quantity shown
 * and the RFQ made: a vendor line that already accepts the demand raises nothing; otherwise the product's vendor when it
 * has a line, else the line with the smallest minimum, at that vendor's own smallest minimum. So a vendor selling singles
 * never inherits another vendor's one-dozen minimum. No price is converted, so a currency without a rate never stops a
 * rule from being read.
 */
function demandVendor(db, op, prod, qty) {
  const companyId = op.company_id ?? 1;
  const stockUnit = stockUomId(db, prod);
  const serves = servesDemand(db, op, stockUnit);
  const ordered = packRounding(db, prod.id);
  const qualified = vendorLine(db, prod.id, { qty, companyId, uomId: stockUnit, accept: (s) => serves(s, ordered(qty)) });
  if (qualified) return { partnerId: qualified.partner_id, min: 0 };
  const suppliers = demandSuppliers(db, prod, qty, { companyId, stockUnit, ordered, serves });
  const preferred = suppliers.filter((s) => s.partner_id === prod.vendor_id);
  const [smallest] = (preferred.length ? preferred : suppliers)
    .sort((a, b) => a.stockMin - b.stockMin || Number(a.sequence ?? 10) - Number(b.sequence ?? 10) || a.id - b.id);
  return smallest ? { partnerId: smallest.partner_id, min: smallest.stockMin } : null;
}

/** How much brings forecast up to max, raised to the vendor minimum and whole packs, and the vendor it is raised for. */
function qtyToOrder(db, op) {
  const forecast = getForecast(db, op);
  const min = Number(op.product_min_qty) || 0;
  const max = Math.max(Number(op.product_max_qty) || 0, min);
  if (forecast >= min) return { qty: 0, raisedFor: null };
  const needed = max - forecast;
  const prod = read(db, 'product', op.product_id);
  // Only a rule that buys takes a vendor's minimum (Odoo rounds by a vendor line on the buy route only).
  const vendor = prod && orderpointRoute(op, prod) !== 'manufacture' ? demandVendor(db, op, prod, needed) : null;
  return { qty: packRounding(db, op.product_id)(Math.max(needed, vendor?.min ?? 0)), raisedFor: vendor?.min > needed ? vendor.partnerId : null };
}

/** How much brings forecast up to max, rounded up to vendor min quantity or packaging. */
export const computeQtyToOrder = (db, op) => qtyToOrder(db, op).qty;

/** Creates or extends the vendor's draft replenishment RFQ with a Buy rule's quantity (in stock units). */
function buyOrderpoint(db, op, prod, qty, { manual, raisedFor }) {
  let next = db;
  // One company for the whole rule: a rule without a company is company 1's, the company its RFQ is made in.
  const companyId = op.company_id ?? 1;
  const stockUnit = stockUomId(next, prod);
  const lineUnit = stockUnit ? { uom_id: stockUnit } : {};
  const ownLine = ownLineOf(op);
  const serves = servesDemand(next, op, stockUnit);
  const price = (options) => vendorPrice(next, op.product_id, { qty, companyId, uomId: stockUnit, accept: (s) => serves(s, qty), ...options });
  // A quantity raised to a vendor's minimum is ordered from that vendor, not from another one it now qualifies for.
  let best = (raisedFor && price({ partnerId: raisedFor })) || price();
  const qualified = Boolean(best);
  if (!best && !prod?.vendor_id && prod) {
    // No line's minimum is met: pick a vendor as if the smallest minimum were ordered (Odoo's _pick_supplier). The RFQ
    // still orders the demand itself, and no vendor line prices that quantity, so it is priced 0 (Odoo's
    // _prepare_purchase_order_line). A quantity set by hand is never rounded to packs.
    const ordered = manual ? (q) => q : packRounding(next, op.product_id);
    const suppliers = demandSuppliers(next, prod, qty, { companyId, stockUnit, ordered, serves });
    if (suppliers.length) {
      const raised = Math.max(qty, Math.min(...suppliers.map((s) => s.stockMin)));
      best = vendorLine(next, op.product_id, { qty: raised, companyId, uomId: stockUnit, accept: (s) => serves(s, ordered(raised)) });
    }
  }
  const vendor = best?.partner_id ?? prod?.vendor_id;
  if (!vendor) return next; // no valid vendor

  // Odoo's purchase_requisition_stock rule: when a blanket order's line wins, the RFQ is made against that agreement, in
  // its currency, and only an RFQ of the same agreement is extended; confirming it then checks the remaining quantity.
  const requisition = read(next, 'purchase.requisition', best?.requisition_id ?? best?.purchase_requisition_id ?? null) ?? null;
  const requisitionId = requisition?.id ?? null;
  const companyPrice = qualified ? best.price : best ? 0 : (Number(prod?.cost) || 0);
  const tax = productTax(next, prod, 'purchase', null, companyId) ?? { tax: 0 };
  const existingRfq = draftFor(next, op, vendor, requisitionId);

  // The rule's line moves when its demand now goes to another draft: it leaves the other one, and a draft left without a
  // product is cancelled (Mizan rule; Odoo never moves a line), so an empty quotation cannot be confirmed or keep its
  // blanket order from closing.
  for (const po of search(next, 'purchase.order')) {
    if (po.id === existingRfq?.id || !isReplenishment(op)(po) || !(po.order_line ?? []).some(ownLine)) continue;
    const kept = po.order_line.filter((l) => !ownLine(l));
    next = write(next, 'purchase.order', po.id, { order_line: kept, ...(kept.some((l) => !l.display_type) ? {} : { state: 'cancel' }) });
  }

  if (existingRfq) {
    const lines = [...(existingRfq.order_line ?? [])];
    const onOrder = { partnerId: vendor, companyId, currencyId: existingRfq.currency_id, date: existingRfq.date_order || today(), requisitionId };
    const lineIdx = lines.findIndex(ownLine);
    if (lineIdx >= 0) {
      const line = lines[lineIdx];
      // An existing line in another unit takes the new quantity in its own unit.
      const newQty = line.uom_id && stockUnit && line.uom_id !== stockUnit ? convert(next, qty, stockUnit, line.uom_id, { round: false }) : qty;
      const newPrice = vendorPrice(next, op.product_id, { ...onOrder, qty: newQty, uomId: line.uom_id ?? stockUnit })?.price ?? line.price_unit;
      lines[lineIdx] = { ...line, ...(line.uom_id ? {} : lineUnit), qty: newQty, price_unit: newPrice, ...(line.technical_price_unit == null ? {} : { technical_price_unit: newPrice }) };
    } else {
      const inOrderCurrency = () => (companyPrice ? companyPrice * rateAt(next, existingRfq.currency_id ?? null, onOrder.date, companyId) : 0);
      const linePrice = vendorPrice(next, op.product_id, { ...onOrder, qty, uomId: stockUnit })?.price ?? inOrderCurrency();
      lines.push({ product_id: op.product_id, orderpoint_id: op.id, qty, price_unit: linePrice, ...lineUnit, ...tax });
    }
    return write(next, 'purchase.order', existingRfq.id, { order_line: lines });
  }
  const priceUnit = requisition && qualified
    ? price({ partnerId: vendor, currencyId: requisition.currency_id ?? null, requisitionId })?.price ?? companyPrice
    : companyPrice;
  // Without an agreement the order takes the vendor's currency and converts the price itself (purchaseVendor.js).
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

/** Execute ordering for a set of orderpoint IDs (Buy or Manufacture). */
export function orderOrderpoints(db, ids) {
  let next = db;
  for (const id of ids) {
    const op = read(next, 'stock.warehouse.orderpoint', id);
    if (!op || op.active === false) continue;
    const manual = op.qty_to_order_manual != null && op.qty_to_order_manual !== '';
    const { qty, raisedFor } = manual ? { qty: Number(op.qty_to_order_manual), raisedFor: null } : qtyToOrder(next, op);
    if (!(qty > 0)) continue;

    const prod = read(next, 'product', op.product_id);
    if (orderpointRoute(op, prod) === 'manufacture') {
      const bom = search(next, 'mrp.bom').find((b) => b.product_id === op.product_id);
      if (!bom) throw new Error(`${prod?.name || 'Product'}: create a bill of materials to manufacture`);
      next = create(next, 'mrp.production', {
        product_id: op.product_id,
        bom_id: bom.id,
        product_qty: qty,
        state: 'draft',
        origin: 'Replenishment',
        company_id: op.company_id ?? 1,
      }).db;
    } else {
      const bought = buyOrderpoint(next, op, prod, qty, { manual, raisedFor });
      if (bought === next) continue; // no valid vendor: a manual quantity stays to order
      next = bought;
    }

    // Clear manual quantity after ordering
    next = write(next, 'stock.warehouse.orderpoint', op.id, { qty_to_order_manual: null });
  }
  return next;
}

/** Snooze orderpoints until a specific duration or date. */
export function snoozeOrderpoint(db, ids, duration = '1_day', at = today()) {
  let until;
  if (duration === '1_day' || duration === '1 day' || duration === 1) {
    until = addDays(at, 1);
  } else if (duration === '1_week' || duration === '1 week' || duration === 7) {
    until = addDays(at, 7);
  } else if (duration === '1_month' || duration === '1 month' || duration === 30) {
    until = addDays(at, 30);
  } else if (typeof duration === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(duration)) {
    until = duration;
  } else {
    until = addDays(at, 1);
  }
  return ids.reduce((d, id) => write(d, 'stock.warehouse.orderpoint', id, { snoozed_until: until }), db);
}

/** Switch manual orderpoints to auto. */
export function automateOrderpoint(db, ids) {
  return ids.reduce((d, id) => write(d, 'stock.warehouse.orderpoint', id, { trigger: 'auto' }), db);
}

/** Ensure an orderpoint exists for a product with legacy reorder_min/max on the main warehouse stock location. */
export function syncProductOrderpoint(db, prod) {
  const min = Number(prod.reorder_min) || 0;
  const max = Number(prod.reorder_max) || 0;
  if (min <= 0 && max <= 0) return db;

  const company = prod.company_id ?? 1;
  let next = ensureMainWarehouse(db, company);
  const wh = mainWarehouse(next, company);
  if (!wh?.lot_stock_id) return next;

  // Find any existing quant for this product in this company
  const anyQuant = (next.records['stock.quant'] ?? []).find(
    (q) => q.product_id === prod.id && (q.company_id ?? 1) === (prod.company_id ?? 1),
  );

  let locId = wh.lot_stock_id;
  if (anyQuant) {
    locId = anyQuant.location_id;
    if (prod.qty_available != null && anyQuant.quantity !== Number(prod.qty_available)) {
      next = write(next, 'stock.quant', anyQuant.id, { quantity: Number(prod.qty_available) });
    }
  } else if (prod.qty_available != null) {
    next = create(next, 'stock.quant', {
      product_id: prod.id,
      location_id: locId,
      quantity: Number(prod.qty_available),
      company_id: prod.company_id ?? 1,
    }).db;
  }

  const existing = (next.records['stock.warehouse.orderpoint'] ?? []).find(
    (o) => o.product_id === prod.id && o.location_id === locId && (o.company_id ?? 1) === (prod.company_id ?? 1),
  );

  const bom = search(next, 'mrp.bom').find((b) => b.product_id === prod.id);
  const route = prod.route === 'mto_make' || bom ? 'manufacture' : 'buy';

  if (!existing) {
    const seq = (next.seq?.['stock.warehouse.orderpoint'] ?? 0) + 1;
    next = create(next, 'stock.warehouse.orderpoint', {
      name: `OP/${pad(seq)}`,
      product_id: prod.id,
      warehouse_id: wh.id,
      location_id: locId,
      product_min_qty: min,
      product_max_qty: Math.max(max, min),
      trigger: 'auto',
      route_id: route,
      company_id: prod.company_id ?? 1,
      active: true,
    }).db;
  } else {
    next = write(next, 'stock.warehouse.orderpoint', existing.id, {
      product_min_qty: min,
      product_max_qty: Math.max(max, min),
    });
  }
  return next;
}

/** Migrate all legacy product reorder_min/reorder_max fields to warehouse orderpoints. */
export function migrateOrderpoints(db) {
  let next = ensureMainWarehouse(db);
  const goods = (next.records.product ?? []).filter(
    (p) => p.type === 'goods' && ((Number(p.reorder_min) || 0) > 0 || (Number(p.reorder_max) || 0) > 0),
  );
  for (const p of goods) {
    next = syncProductOrderpoint(next, p);
  }
  // Clear legacy fields on products
  if (goods.length > 0) {
    const updated = (next.records.product ?? []).map((p) => {
      if (p.reorder_min == null && p.reorder_max == null) return p;
      const { reorder_min, reorder_max, ...rest } = p;
      return rest;
    });
    next = { ...next, records: { ...next.records, product: updated } };
  }
  return next;
}

export const orderpointModels = {
  'stock.warehouse.orderpoint': {
    label: 'Reordering Rules',
    fields: {
      name: { type: 'char', label: 'Orderpoint', readonly: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      warehouse_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Warehouse', required: true },
      location_id: { type: 'many2one', relation: 'stock.location', label: 'Location', required: true },
      product_min_qty: { type: 'float', label: 'Min Quantity', required: true },
      product_max_qty: { type: 'float', label: 'Max Quantity', required: true },
      daily_demand: { type: 'float', label: 'Daily Demand' },
      min_max_based_on: {
        type: 'selection',
        label: 'Based On',
        options: [
          ['one_week', 'One Week'],
          ['one_month', 'One Month'],
          ['three_months', 'Three Months'],
          ['one_year', 'One Year'],
          ['custom', 'Custom'],
        ],
      },
      min_max_based_on_factor: { type: 'float', label: 'Based on Factor' },
      replenishment_uom_id: {
        type: 'many2one',
        relation: 'uom.uom',
        label: 'Unit of Measure',
        readonly: true,
        compute: (r, db) => read(db, 'product', r.product_id)?.uom_id ?? null,
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', readonly: true },
      route_id: {
        type: 'selection',
        label: 'Route',
        options: [
          ['buy', 'Buy'],
          ['manufacture', 'Manufacture'],
        ],
      },
      trigger: {
        type: 'selection',
        label: 'Trigger',
        options: [
          ['auto', 'Auto'],
          ['manual', 'Manual'],
        ],
      },
      active: { type: 'boolean', label: 'Active' },
      snoozed_until: { type: 'date', label: 'Snoozed Until' },
      deadline_date: { type: 'date', label: 'Deadline' },
      qty_to_order_computed: {
        type: 'float',
        label: 'To Order (to max)',
        readonly: true,
        compute: (r, db) => computeQtyToOrder(db, r),
      },
      qty_to_order_manual: { type: 'float', label: 'To Order (Manual)' },
      qty_to_order: {
        type: 'float',
        label: 'Quantity to Order',
        readonly: true,
        compute: (r, db) =>
          r.qty_to_order_manual != null && r.qty_to_order_manual !== ''
            ? Number(r.qty_to_order_manual)
            : computeQtyToOrder(db, r),
      },
      qty_on_hand: {
        type: 'float',
        label: 'On Hand',
        readonly: true,
        compute: (r, db) => getOnHand(db, r),
      },
      qty_forecast: {
        type: 'float',
        label: 'Forecast',
        readonly: true,
        compute: (r, db) => getForecast(db, r),
      },
    },
    defaults: (id, db) => {
      const wh = db ? search(db, 'stock.warehouse').find((w) => w.code === 'WH') ?? search(db, 'stock.warehouse')[0] : null;
      return {
        name: `OP/${pad(id)}`,
        trigger: 'auto',
        active: true,
        product_min_qty: 0,
        product_max_qty: 0,
        daily_demand: 0,
        min_max_based_on: 'custom',
        min_max_based_on_factor: 1,
        qty_to_order_manual: null,
        warehouse_id: wh?.id ?? 1,
        location_id: wh?.lot_stock_id ?? null,
        route_id: 'buy',
        company_id: db ? (db.settings?.current_company_id ?? 1) : 1,
      };
    },
    onchange: (r, key, db) => {
      if (key === 'product_id' && r.product_id) {
        const p = read(db, 'product', r.product_id);
        const bom = search(db, 'mrp.bom').find((b) => b.product_id === r.product_id);
        const route = p?.route === 'mto_make' || bom ? 'manufacture' : 'buy';
        return {
          route_id: route,
          replenishment_uom_id: p?.uom_id ?? null,
        };
      }
      return {};
    },
    guard: (db, before, r) => {
      if (read(db, 'product', r.product_id)?.type !== 'goods') return 'Select a stockable product';
      const loc = read(db, 'stock.location', r.location_id);
      if (!loc || loc.usage !== 'internal' || (r.company_id && loc.company_id && loc.company_id !== r.company_id)) {
        return 'Select an internal location in the same company';
      }
      if (!read(db, 'stock.warehouse', r.warehouse_id)) return 'Select an existing warehouse';
      if (!Number.isFinite(Number(r.product_min_qty)) || Number(r.product_min_qty) < 0) return 'Min quantity must be a nonnegative number';
      if (!Number.isFinite(Number(r.product_max_qty)) || Number(r.product_max_qty) < 0) return 'Max quantity must be a nonnegative number';
      const duplicate = (db.records['stock.warehouse.orderpoint'] ?? []).find(
        (op) =>
          op.id !== r.id &&
          op.product_id === r.product_id &&
          op.location_id === r.location_id &&
          (op.company_id ?? 1) === (r.company_id ?? 1),
      );
      if (duplicate) return 'A reordering rule already exists for this product and location';
      return null;
    },
    list: [
      'product_id',
      'qty_on_hand',
      'qty_forecast',
      'route_id',
      'trigger',
      'product_min_qty',
      'product_max_qty',
      'replenishment_uom_id',
      'qty_to_order_computed',
      'qty_to_order_manual',
      'deadline_date',
    ],
    editableList: ['qty_to_order_manual', 'product_min_qty', 'product_max_qty', 'route_id', 'trigger'],
    groupBys: ['warehouse_id', 'location_id', 'product_id', 'trigger'],
    filters: [
      [
        { id: 'manual', label: 'Trigger: Manual', fn: (r) => r.trigger === 'manual' },
        { id: 'auto', label: 'Trigger: Auto', fn: (r) => r.trigger === 'auto' },
      ],
      [
        {
          id: 'to_reorder',
          label: 'To Reorder',
          fn: (r) =>
            r.qty_to_order_manual != null && r.qty_to_order_manual !== ''
              ? Number(r.qty_to_order_manual) > 0
              : r.qty_to_order_computed > 0 || r.qty_forecast < r.product_min_qty,
        },
      ],
      [
        { id: 'snoozed', label: 'Snoozed', fn: (r) => Boolean(r.snoozed_until && r.snoozed_until > today()) },
        { id: 'not_snoozed', label: 'Not Snoozed', fn: (r) => !r.snoozed_until || r.snoozed_until <= today() },
      ],
    ],
    defaultFilters: ['not_snoozed'],
    listActions: [
      { label: 'Order', run: (db, ids) => orderOrderpoints(db, ids) },
      { label: 'Automate', run: (db, ids) => automateOrderpoint(db, ids) },
      { label: 'Snooze', run: (db, ids, duration) => snoozeOrderpoint(db, ids, duration) },
      {
        label: 'Forecast Report',
        run: (db, ids) => {
          const first = ids?.length === 1 ? read(db, 'stock.warehouse.orderpoint', ids[0]) : null;
          return {
            db,
            go: first ? `#/inventory/report?product_id=${first.product_id}` : '#/inventory/report',
          };
        },
      },
    ],
    form: {
      title: 'name',
      groups: [
        ['product_id', 'location_id', 'warehouse_id', 'route_id', 'trigger', 'active'],
        ['product_min_qty', 'product_max_qty', 'qty_to_order_manual', 'deadline_date', 'snoozed_until'],
        ['qty_on_hand', 'qty_forecast', 'qty_to_order_computed', 'qty_to_order', 'replenishment_uom_id'],
      ],
      buttons: [
        { label: 'Order', primary: true, run: (db, r) => ({ db: orderOrderpoints(db, [r.id]) }) },
        { label: 'Automate', when: (r) => r.trigger === 'manual', run: (db, r) => ({ db: automateOrderpoint(db, [r.id]) }) },
        {
          label: 'Snooze',
          ask: [{ label: 'Snooze for (1 day, 1 week, 1 month, or YYYY-MM-DD)', default: () => '1 day' }],
          run: (db, r, [duration]) => ({ db: snoozeOrderpoint(db, [r.id], duration || '1 day') }),
        },
        { label: 'Forecast Report', run: (db, r) => ({ db, go: `#/inventory/report?product_id=${r.product_id}` }) },
      ],
      chatter: true,
    },
  },
};
