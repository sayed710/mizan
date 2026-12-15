import { create, read, search, write, postNote, unlink } from '../orm.js';
import { today, pad, amounts } from './common.js';
import { salesModels } from './sales.js';
import { productTax } from './taxes.js';
import { vendorPrice } from './routes.js';
import { convert, convertPrice, uomForLegacy } from './uom.js';
import { documentCurrency, roundCurrency } from '../money.js';
import { currentActor, employeeFor } from './actor.js';
import { rateAt } from './currency.js';

export { vendorPrice };

const draft = (r) => ['draft', 'sent'].includes(r.state);
const orders = (db, id) => search(db, 'purchase.order').filter((p) => p.requisition_id === id);
const agreement = (db, id) => {
  const r = read(db, 'purchase.requisition', id);
  if (!r) throw new Error('Purchase agreement not found');
  return r;
};
const DISPLAY_TYPES = ['line_section', 'line_subsection', 'line_note'];
/** Section, subsection and note lines carry a label only; every rule about products skips them. */
export const isDisplayLine = (l) => DISPLAY_TYPES.includes(l?.display_type);
const productLinesOf = (r) => (r?.line_ids ?? []).filter((l) => !isDisplayLine(l));
const currentEmployeeId = (db) => employeeFor(db, currentActor()?.login)?.id ?? null;

/** The product's purchase unit, as a new purchase order line would take it. */
const purchaseUnit = (db, productId) => {
  const p = read(db, 'product', productId);
  return p?.uom_po_id ?? p?.uom_id ?? (p ? uomForLegacy(db, p.uom ?? 'unit')?.id ?? null : null);
};
const stockUnit = (db, productId) => {
  const p = read(db, 'product', productId);
  return p?.uom_id ?? (p ? uomForLegacy(db, p.uom ?? 'unit')?.id ?? null : null);
};
/** The unit a line counts in: its own, or the product's stock unit for a line without one. */
const lineUnit = (db, line) => line.uom_id ?? stockUnit(db, line.product_id);
/** A purchase line's quantity in the agreement line's unit; a line without a unit counts in the product's stock unit. */
const qtyInLineUnit = (db, poLine, agreementLine) => {
  const qty = Number(poLine.qty || 0);
  const from = lineUnit(db, poLine);
  const to = lineUnit(db, agreementLine);
  return from && to && from !== to ? convert(db, qty, from, to, { round: false }) : qty;
};
const unitCategory = (db, uomId) => read(db, 'uom.uom', uomId)?.category_id ?? null;
/** Whether a unit can measure the product: same category as its stock unit (receipts convert into that unit). */
const unitFitsProduct = (db, uomId, productId) => {
  const stock = stockUnit(db, productId);
  return !uomId || !stock || unitCategory(db, uomId) === unitCategory(db, stock);
};

/** Amount of an agreement line (quantity times unit price); sections and notes count zero. */
export function agreementLineSubtotal(line, db = null, record = null) {
  if (isDisplayLine(line)) return 0;
  const value = Number(line?.product_qty || 0) * Number(line?.price_unit || 0);
  let currency;
  try { currency = db ? documentCurrency(db, record ?? line) : null; } catch { currency = null; }
  return currency ? roundCurrency(value, currency) : value;
}

/** Select a vendor price by validity, quantity, sequence and price. */

/**
 * Return a new order with matching vendor prices, preserving unmatched lines. A line of a blanket order's RFQ whose
 * product is on the agreement takes the agreement line's price, converted to the line's unit, ahead of any vendor
 * pricelist row (Odoo's purchase_requisition `_compute_price_unit_and_date_planned_and_name`: exact unit first,
 * then the product alone). Odoo copies the amount as it is because linking the agreement gives the RFQ the agreement's
 * currency (`_onchange_requisition_id`); Mizan links without that onchange, so an RFQ in another currency gets the
 * amount converted at the order date (the same amount when the currencies match, as in Odoo).
 */
export function applyVendorPrices(db, order) {
  const req = order.requisition_id ? read(db, 'purchase.requisition', order.requisition_id) : null;
  const agreed = isBlanket(req) ? productLinesOf(req) : [];
  const date = order.date_order || today();
  const from = req?.currency_id ?? null;
  const to = order.currency_id ?? null;
  const inOrderCurrency = (amount) => (from === to ? amount : amount / rateAt(db, from, date, order.company_id ?? null) * rateAt(db, to, date, order.company_id ?? null));
  return { ...order, order_line: (order.order_line ?? []).map((l) => {
    const own = isDisplayLine(l) ? null : agreed.find((a) => a.product_id === l.product_id && a.uom_id === l.uom_id) ?? agreed.find((a) => a.product_id === l.product_id);
    if (own) {
      const fromUnit = lineUnit(db, own);
      const toUnit = lineUnit(db, l);
      const price = fromUnit && toUnit && fromUnit !== toUnit ? convertPrice(db, Number(own.price_unit), fromUnit, toUnit) : Number(own.price_unit);
      return { ...l, price_unit: inOrderCurrency(price) };
    }
    const price = vendorPrice(db, l.product_id, { partnerId: order.partner_id, qty: l.qty, date: order.date_order || today(), currencyId: order.currency_id, companyId: order.company_id, uomId: l.uom_id, requisitionId: order.requisition_id ?? null });
    return price ? { ...l, price_unit: price.price } : { ...l };
  }) };
}

/** Return agreement lines with ordered and remaining quantities from confirmed POs, in each line's unit. */
export function remainingQty(db, requisitionId) {
  const r = agreement(db, requisitionId);
  const confirmed = orders(db, r.id).filter((p) => p.state === 'purchase');
  return productLinesOf(r).map((l) => {
    const qty_ordered = confirmed.flatMap((p) => p.order_line ?? []).filter((p) => p.product_id === l.product_id)
      .reduce((sum, p) => sum + qtyInLineUnit(db, p, l), 0);
    return { ...l, qty_ordered, remaining: Math.max(0, Number(l.product_qty) - qty_ordered) };
  });
}

/** Confirm a valid draft agreement. */
export function confirmRequisition(db, id) {
  const r = agreement(db, id);
  if (r.state !== 'draft') throw new Error('Only draft agreements can be confirmed');
  if (!['blanket', 'tender'].includes(r.type)) throw new Error('Select an agreement type');
  if (r.date_start && r.date_end && r.date_start > r.date_end) throw new Error('End date must follow start date');
  const lines = productLinesOf(r);
  if (!lines.length || lines.some((l) => !read(db, 'product', l.product_id) || !(Number(l.product_qty) > 0))) throw new Error('Add products with positive quantities');
  if (new Set(lines.map((l) => l.product_id)).size !== lines.length) throw new Error('Use one agreement line per product');
  if (r.type === 'blanket' && !read(db, 'res.partner', r.vendor_id)) throw new Error('A blanket order needs a vendor');
  if (r.type === 'blanket' && lines.some((l) => !(Number(l.price_unit) > 0))) throw new Error('A blanket order needs positive prices');
  return write(db, 'purchase.requisition', id, { state: 'ongoing' });
}

/** Create a quotation for remaining blanket quantities or the full tender, in each agreement line's unit. */
export function newQuotationFromRequisition(db, requisitionId, { partnerId } = {}) {
  const r = agreement(db, requisitionId);
  if (r.state !== 'ongoing') throw new Error('Confirm the agreement before creating quotations');
  if (r.type === 'blanket' && partnerId && partnerId !== r.vendor_id) throw new Error('Use the blanket order vendor');
  const vendor = r.type === 'blanket' ? r.vendor_id : partnerId;
  if (!read(db, 'res.partner', vendor)) throw new Error('Select a valid vendor');
  const lines = remainingQty(db, r.id).map((l) => {
    const qty = r.type === 'blanket' ? l.remaining : Number(l.product_qty);
    const price = vendorPrice(db, l.product_id, { partnerId: vendor, qty, date: today(), currencyId: r.currency_id, companyId: r.company_id, uomId: l.uom_id ?? null, requisitionId: r.id });
    const prod = read(db, 'product', l.product_id);
    return { product_id: l.product_id, qty, ...(l.uom_id ? { uom_id: l.uom_id } : {}), price_unit: r.type === 'blanket' ? Number(l.price_unit) : price?.price ?? prod?.cost ?? 0, ...(productTax(db, prod, 'purchase', null, r.company_id) ?? { tax: 0 }) };
  }).filter((l) => l.qty > 0);
  if (!lines.length) throw new Error('No quantity remains to order');
  const out = create(db, 'purchase.order', { partner_id: vendor, requisition_id: r.id, origin: r.name, order_line: lines, ...(r.currency_id ? { currency_id: r.currency_id } : {}), ...(r.company_id ? { company_id: r.company_id } : {}) });
  return { db: syncAgreement(out.db, r.id), id: out.id };
}

/** Compare active quotations per product; ties all receive the best-price flag. */
export function compareAlternatives(db, requisitionId) {
  const r = agreement(db, requisitionId);
  return productLinesOf(r).map((l) => {
    const alternatives = orders(db, r.id).filter((p) => p.state !== 'cancel').flatMap((p) => (p.order_line ?? []).filter((x) => x.product_id === l.product_id).map((x) => ({
      po_id: p.id, partner_id: p.partner_id, price: Number(x.price_unit), total: amounts([x]).total,
      delay: vendorPrice(db, x.product_id, { partnerId: p.partner_id, qty: x.qty, date: p.date_order, requisitionId: r.id })?.delay ?? null,
    })));
    const best = Math.min(...alternatives.map((a) => a.price));
    return { product_id: l.product_id, alternatives: alternatives.map((a) => ({ ...a, best: a.price === best })) };
  });
}

/** Refresh ordered quantities on the product lines; sections and notes keep their place. */
// Odoo computes `qty_ordered` from confirmed orders in each line's unit. Removing a line is allowed even after orders
// (Odoo's line unlink only drops its vendor price), so a removed product simply leaves the Products tab.
const syncAgreement = (db, id) => {
  const ordered = new Map(remainingQty(db, id).map((l) => [l.product_id, l.qty_ordered]));
  return write(db, 'purchase.requisition', id, {
    line_ids: (agreement(db, id).line_ids ?? []).map((l) => isDisplayLine(l) ? l : { ...l, qty_ordered: ordered.get(l.product_id) ?? 0 }),
    purchase_ids: orders(db, id).map((p) => ({ purchase_id: p.id })),
  });
};

const confirmOrder = (db, r) => {
  if (!draft(r)) throw new Error('Only draft quotations can be confirmed');
  if (r.requisition_id) {
    const req = agreement(db, r.requisition_id);
    if (req.state !== 'ongoing') throw new Error('The agreement must be ongoing');
    if (req.type === 'blanket') {
      if (r.partner_id !== req.vendor_id) throw new Error('Use the blanket order vendor');
      const remaining = remainingQty(db, req.id);
      const products = new Set((r.order_line ?? []).map((l) => l.product_id));
      for (const product of products) {
        const line = remaining.find((l) => l.product_id === product);
        const qty = r.order_line.filter((l) => l.product_id === product).reduce((sum, l) => sum + (line ? qtyInLineUnit(db, l, line) : Number(l.qty)), 0);
        if (!(qty > 0) || qty > (line?.remaining ?? 0) + 1e-9) throw new Error('Quantity exceeds the blanket order remaining quantity');
      }
    }
  }
  const out = salesModels['purchase.order'].form.buttons.find((b) => b.label === 'Confirm Order').run(db, r);
  return { ...out, db: r.requisition_id ? syncAgreement(out.db, r.requisition_id) : out.db };
};

/** Confirm the selected tender quotation and cancel its draft alternatives. */
export function chooseAlternative(db, poId) {
  const po = read(db, 'purchase.order', poId);
  if (!po?.requisition_id || agreement(db, po.requisition_id).type !== 'tender') throw new Error('Select a tender quotation');
  if (orders(db, po.requisition_id).some((p) => p.state === 'purchase')) throw new Error('An alternative has already been chosen');
  const confirmed = confirmOrder(db, po).db;
  return orders(confirmed, po.requisition_id).filter((p) => p.id !== poId && draft(p))
    .reduce((next, p) => write(next, 'purchase.order', p.id, { state: 'cancel' }), confirmed);
}

/** Close an ongoing agreement, optionally forcing closure with open blanket RFQs. Its vendor prices go with it. */
export function closeRequisition(db, id, { force = false } = {}) {
  const r = agreement(db, id);
  if (r.state !== 'ongoing') throw new Error('Only ongoing agreements can be closed');
  if (!force && r.type === 'blanket' && orders(db, id).some(draft)) throw new Error('Resolve draft quotations before closing the blanket order');
  return write(db, 'purchase.requisition', id, { state: 'done' });
}

/** Cancel a draft or ongoing agreement: its draft RFQs are cancelled with a note and its vendor prices removed. */
export function cancelRequisition(db, id) {
  const r = agreement(db, id);
  if (!['draft', 'ongoing'].includes(r.state)) throw new Error('Only draft or ongoing agreements can be cancelled');
  const next = orders(db, id).filter((p) => p.state === 'draft')
    .reduce((acc, p) => postNote(write(acc, 'purchase.order', p.id, { state: 'cancel' }), 'purchase.order', p.id, 'Cancelled by the agreement associated to this quotation.'), db);
  return write(next, 'purchase.requisition', id, { state: 'cancel' });
}

/** Put a cancelled agreement back to draft. */
export function resetRequisition(db, id) {
  if (agreement(db, id).state !== 'cancel') throw new Error('Only cancelled agreements can be reset to draft');
  return write(db, 'purchase.requisition', id, { state: 'draft' });
}

/** Close ongoing agreements strictly past their end date, archived ones included. */
export function blanketExpiryCheck(db, date = today()) {
  return search(db, 'purchase.requisition', { includeArchived: true }).filter((r) => r.type === 'blanket' && r.state === 'ongoing' && r.date_end && r.date_end < date)
    .reduce((next, r) => closeRequisition(orders(next, r.id).filter(draft)
      .reduce((acc, p) => write(acc, 'purchase.order', p.id, { state: 'cancel' }), next), r.id), db);
}

/**
 * Vendor pricelist rows of a blanket order: one per product line while the agreement is ongoing, priced in the
 * line's unit and the agreement currency. Closing, cancelling or resetting the agreement removes them.
 */
export function agreementSupplierInfos(db, requisitionId) {
  return (db.records['product.supplierinfo'] ?? []).filter((s) => s.purchase_requisition_id === requisitionId);
}

/** What the agreement's vendor price rows need: rows to update, stale rows to remove and lines missing a row. */
const supplierInfoPlan = (db, r) => {
  const wanted = r.type === 'blanket' && r.state === 'ongoing' && r.vendor_id
    ? productLinesOf(r).filter((l) => l.product_id && Number(l.price_unit) > 0) : [];
  const byProduct = new Map(wanted.map((l) => [l.product_id, l]));
  const kept = new Set();
  const updates = [];
  const stale = [];
  for (const s of agreementSupplierInfos(db, r.id)) {
    const line = byProduct.get(s.product_id);
    if (!line || kept.has(s.product_id)) { stale.push(s.id); continue; }
    kept.add(s.product_id);
    // A line without a unit is priced in the product's stock unit, so its row says so and converts like any other.
    const vals = { partner_id: r.vendor_id, price: Number(line.price_unit), currency_id: r.currency_id ?? null, uom_id: lineUnit(db, line) ?? null };
    if (Object.entries(vals).some(([k, v]) => (s[k] ?? null) !== v)) updates.push([s.id, vals]);
  }
  // One row per product, priced from the line `byProduct` keeps, even when old data holds two lines for a product.
  return { updates, stale, missing: [...byProduct.values()].filter((l) => !kept.has(l.product_id)) };
};

const syncSupplierInfo = (db, r) => {
  const { updates, stale, missing } = supplierInfoPlan(db, r);
  let next = updates.reduce((acc, [id, vals]) => write(acc, 'product.supplierinfo', id, vals), db);
  if (stale.length) next = unlink(next, 'product.supplierinfo', stale);
  for (const l of missing) {
    const uomId = lineUnit(db, l);
    next = create(next, 'product.supplierinfo', {
      partner_id: r.vendor_id, product_id: l.product_id, price: Number(l.price_unit), min_qty: 0,
      ...(uomId ? { uom_id: uomId } : {}), ...(r.currency_id ? { currency_id: r.currency_id } : {}),
      purchase_requisition_id: r.id, ...(r.company_id ? { company_id: r.company_id } : {}),
    }).db;
  }
  return next;
};

/** After a save: vendor price rows follow the lines, and ordered quantities follow a changed line unit. */
const afterAgreementSave = (db, r) => {
  const next = syncSupplierInfo(db, r);
  const current = read(next, 'purchase.requisition', r.id);
  if (!current) return next;
  const ordered = new Map(remainingQty(next, r.id).map((l) => [l.product_id, l.qty_ordered]));
  return productLinesOf(current).some((l) => Number(l.qty_ordered ?? 0) !== (ordered.get(l.product_id) ?? 0)) ? syncAgreement(next, r.id) : next;
};

/**
 * A stored agreement's vendor price rows and ordered quantities, brought in line with its lines exactly as a save does,
 * after the same line rules a save checks (it throws their message when the stored lines break them).
 * The upgrade uses it for blanket orders confirmed before agreements kept vendor price rows.
 */
export const refreshAgreementVendorPrices = (db, id) => {
  const r = (db.records['purchase.requisition'] ?? []).find((x) => x.id === id);
  if (!r) return db;
  const error = agreementGuard(db, r, r);
  if (error) throw new Error(error);
  return afterAgreementSave(db, r);
};

/** Line rules Odoo checks on save: a section or note has no product, a product line has one. */
const agreementGuard = (db, before, r) => {
  for (const l of r.line_ids ?? []) {
    if (isDisplayLine(l) && l.product_id) return 'A section or note line cannot have a product.';
    if (!isDisplayLine(l) && !l.product_id) return 'A product is required on purchase agreement lines.';
    if (!isDisplayLine(l) && !unitFitsProduct(db, l.uom_id, l.product_id)) return "The unit of a purchase agreement line must be in the same category as the product's unit.";
  }
  if (r.type === 'blanket' && r.state === 'ongoing') {
    const lines = productLinesOf(r);
    if (lines.some((l) => !(Number(l.price_unit) > 0))) return 'You cannot have a negative or unit price of 0 for an already confirmed blanket order.';
    if (new Set(lines.map((l) => l.product_id)).size !== lines.length) return 'Use one agreement line per product';
  }
  return null;
};

const purchase = salesModels['purchase.order'];
const isBlanket = (r) => r?.type === 'blanket';

/*
 * A blanket order's vendor price row mirrors its line (Odoo writes the line's price, product and unit through to it),
 * and sync checks that the two match on every agreement save. Mizan also checks it when the row itself is saved or
 * deleted, so a pricelist edit cannot leave a rate the agreement does not hold: the fields the agreement sets are
 * read-only on such a row (sequence, lead days, minimum quantity and dates stay editable, as in Odoo), and the row
 * goes only when the agreement no longer wants it (line removed, agreement closed, cancelled or reset).
 */
const AGREEMENT_ROW_FIELDS = ['partner_id', 'product_id', 'price', 'currency_id', 'uom_id', 'purchase_requisition_id'];
const AGREEMENT_ROW_ERROR = 'This vendor price comes from a blanket order; change the line on the purchase agreement instead.';
const ownedRow = (r) => !!r?.purchase_requisition_id;
const storedAgreement = (db, id) => (db.records['purchase.requisition'] ?? []).find((x) => x.id === id) ?? null;
const agreementRowGuard = (db, before, after) => {
  if (!ownedRow(before) && !ownedRow(after)) return null;
  if (before && AGREEMENT_ROW_FIELDS.every((k) => (before[k] ?? null) === (after[k] ?? null))) return null;
  if (before && (before.purchase_requisition_id ?? null) !== (after.purchase_requisition_id ?? null)) return AGREEMENT_ROW_ERROR;
  const r = storedAgreement(db, after.purchase_requisition_id);
  const line = r && r.type === 'blanket' && r.state === 'ongoing' && r.vendor_id
    ? productLinesOf(r).filter((l) => l.product_id === after.product_id && Number(l.price_unit) > 0).at(-1) : null;
  if (!line) return AGREEMENT_ROW_ERROR;
  const expected = { partner_id: r.vendor_id, product_id: line.product_id, price: Number(line.price_unit), currency_id: r.currency_id ?? null, uom_id: lineUnit(db, line) ?? null };
  return Object.entries(expected).every(([k, v]) => (after[k] ?? null) === v) ? null : AGREEMENT_ROW_ERROR;
};
/** A row may go only when the agreement, as it stands after the delete, no longer wants a row for its product. */
const agreementRowDelete = (db, row, finalDb) => {
  if (!ownedRow(row)) return null;
  const state = finalDb ?? { ...db, records: { ...db.records, 'product.supplierinfo': (db.records['product.supplierinfo'] ?? []).filter((s) => s.id !== row.id) } };
  const r = storedAgreement(state, row.purchase_requisition_id);
  return r && supplierInfoPlan(state, r).missing.some((l) => l.product_id === row.product_id) ? AGREEMENT_ROW_ERROR : null;
};
const ownedReadonly = (r) => ownedRow(r);
/*
 * Mizan rule, not Odoo's: Odoo 20 has no unit categories (uom.uom `_compute_quantity` converts any two units by factor),
 * but Mizan converts only within a category, and replenishment and pricing convert a row's minimum and price into the
 * product's stock unit. So a vendor price's unit must be of that unit's category, as an agreement line's must be; it is
 * checked when the row is created or its unit or product changes, so older rows stay editable (pricing skips them).
 */
const SUPPLIER_UNIT_ERROR = "The unit of a vendor price must be in the same category as the product's unit.";
const supplierUnitError = (db, before, after) => {
  if (!after?.uom_id || (before && (before.uom_id ?? null) === after.uom_id && before.product_id === after.product_id)) return null;
  return unitFitsProduct(db, after.uom_id, after.product_id) ? null : SUPPLIER_UNIT_ERROR;
};

export const purchasePlusModels = {
  'product.supplierinfo': {
    label: 'Vendor Pricelists',
    fields: {
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor', required: true, readonly: ownedReadonly },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true, readonly: ownedReadonly },
      min_qty: { type: 'float', label: 'Minimum Quantity' },
      price: { type: 'monetary', label: 'Price', required: true, readonly: ownedReadonly },
      currency: { type: 'char', label: 'Currency' },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency', readonly: ownedReadonly },
      uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit of Measure', readonly: ownedReadonly },
      delay: { type: 'integer', label: 'Lead Days' },
      date_start: { type: 'date', label: 'Start Date' },
      date_end: { type: 'date', label: 'End Date' },
      sequence: { type: 'integer', label: 'Sequence' },
      // Set on the rows a confirmed blanket order creates; such a row prices only that agreement's orders.
      purchase_requisition_id: { type: 'many2one', relation: 'purchase.requisition', label: 'Agreement', readonly: true },
    },
    defaults: () => ({ min_qty: 0, price: 0, delay: 0, sequence: 10 }),
    guard: (db, before, after) => agreementRowGuard(db, before, after) ?? supplierUnitError(db, before, after),
    protectDelete: (db, row, finalDb) => agreementRowDelete(db, row, finalDb),
    list: ['partner_id', 'product_id', 'min_qty', 'price', 'currency_id', 'delay', 'date_start', 'date_end', 'sequence', 'purchase_requisition_id'],
    form: { title: 'product_id', groups: [['partner_id', 'product_id'], ['min_qty', 'uom_id', 'price', 'currency_id', 'delay'], ['date_start', 'date_end', 'sequence', 'purchase_requisition_id']] },
  },
  'purchase.requisition': {
    label: 'Purchase Agreements',
    fields: {
      name: { type: 'char', label: 'Agreement', required: true },
      active: { type: 'boolean', label: 'Active' },
      reference: { type: 'char', label: 'Reference', placeholder: 'e.g. PO0025' },
      type: { type: 'selection', label: 'Agreement Type', options: [['blanket', 'Blanket Order'], ['tender', 'Call for Tenders']], readonly: (r) => !!r?.id && r.state !== 'draft' },
      vendor_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor', readonly: (r) => isBlanket(r) && ['ongoing', 'done'].includes(r?.state) },
      user_id: { type: 'many2one', relation: 'hr.employee', label: 'Buyer', readonly: (r) => !!r?.id && r.state !== 'draft' },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' },
      date_start: { type: 'date', label: 'Start Date', tracking: true, readonly: (r) => !['draft', 'ongoing'].includes(r?.state ?? 'draft') },
      date_end: { type: 'date', label: 'End Date', tracking: true, readonly: (r) => !['draft', 'ongoing'].includes(r?.state ?? 'draft') },
      line_ids: { type: 'one2many', label: 'Products', subtotal: false, totalColumns: () => ['price_subtotal'], fields: {
        display_type: { type: 'selection', label: 'Display Type', hidden: true, options: [['line_section', 'Section'], ['line_subsection', 'Subsection'], ['line_note', 'Note']] },
        product_id: { type: 'many2one', relation: 'product', label: 'Product', domain: (p) => p.purchase_ok !== false },
        name: { type: 'text', label: 'Line Description', optional: 'show' },
        product_qty: { type: 'float', label: 'Quantity' },
        qty_ordered: { type: 'float', label: 'Ordered Quantity', readonly: true },
        uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit', optional: 'show', domain: (u, line, db) => !line?.product_id || !db || unitFitsProduct(db, u.id, line.product_id) },
        price_unit: { type: 'monetary', label: 'Unit Price' },
        price_subtotal: { type: 'monetary', label: 'Amount', currency: 'document', compute: (l, db, record) => agreementLineSubtotal(l, db, record) },
      }, newLine: () => ({ product_qty: 1, price_unit: 0, qty_ordered: 0 }),
      onchange: (line, key, db) => (key === 'product_id' && !isDisplayLine(line) ? { ...line, uom_id: line.product_id ? purchaseUnit(db, line.product_id) : null } : line) },
      purchase_ids: { type: 'one2many', label: 'Quotations', readonly: true, fields: { purchase_id: { type: 'many2one', relation: 'purchase.order', label: 'Quotation' } } },
      description: { type: 'html', label: 'Terms and Conditions' },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['ongoing', 'Ongoing'], ['done', 'Closed'], ['cancel', 'Cancelled']] },
    },
    defaults: (id) => ({ name: 'PA' + pad(id), type: 'blanket', date_start: today(), state: 'draft', active: true, line_ids: [], purchase_ids: [] }),
    createDefaults: (db, vals = {}) => (vals.user_id === undefined ? { user_id: currentEmployeeId(db) } : {}),
    guard: (db, before, after) => agreementGuard(db, before, after),
    // A blanket order created already ongoing publishes its prices at once, as Odoo's line create does.
    onCreate: (db, rec) => syncSupplierInfo(db, rec),
    onWrite: (db, after) => afterAgreementSave(db, after),
    // Sync merges edits field by field, so two buyers' saves (one adding a line, one closing) could leave rows that the
    // merged agreement no longer has; such a merge is refused and the later buyer reloads.
    invariant: (db, rec) => {
      const { updates, stale, missing } = supplierInfoPlan(db, rec);
      return updates.length || stale.length || missing.length ? 'The vendor prices of this agreement no longer match its lines; reload the agreement and try again.' : null;
    },
    protectDelete: (db, r) => (['draft', 'cancel'].includes(r.state) ? null : 'You can only delete draft or cancelled requisitions.'),
    // Odoo's purchase.order.requisition_id has no ondelete, so it is set null: deleting a draft or cancelled agreement
    // keeps its quotations, confirmed ones included, and only removes their link.
    // Every stored quotation, archived or in another company included: the reference check reads storage, so a
    // quotation the default search hides would otherwise keep the link and block the delete.
    onUnlink: (db, r) => (db.records['purchase.order'] ?? []).filter((p) => p.requisition_id === r.id).reduce((acc, p) => write(acc, 'purchase.order', p.id, { requisition_id: null }), db),
    searchFields: ['name', 'reference', 'vendor_id'],
    filters: [
      [{ id: 'my_agreements', label: 'My Agreements', fn: (r, db) => Boolean(r.user_id) && r.user_id === currentEmployeeId(db) }],
      [
        { id: 'blanket_order', label: 'Blanket Orders', fn: (r) => r.type === 'blanket' },
        { id: 'tender', label: 'Calls for Tenders', fn: (r) => r.type === 'tender' },
        { id: 'draft', label: 'Draft', fn: (r) => r.state === 'draft' },
        { id: 'done', label: 'Done', fn: (r) => r.state === 'done' },
        { id: 'archived', label: 'Archived', includeArchived: true, fn: (r) => r.active === false },
      ],
    ],
    groupBys: ['user_id', 'state', 'date_start'],
    list: ['name', 'vendor_id', 'type', 'user_id', 'date_start', 'date_end', 'reference', 'state'],
    kanban: { title: 'name', lines: ['type', 'vendor_id', 'user_id', 'date_end'], badge: 'state' },
    form: {
      title: 'name', statusbar: 'state', lockedWhen: (r) => r.state === 'done', unlockedFields: ['reference', 'description'],
      groups: [['vendor_id', 'user_id', 'type', 'currency_id'], ['date_start', 'date_end', 'reference']],
      tabs: [{ label: 'Products', fields: ['line_ids', 'description'] }, { label: 'Quotations', fields: ['purchase_ids'] }],
      buttons: [
        { label: 'Confirm', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: confirmRequisition(db, r.id) }) },
        { label: 'New Quotation', when: (r) => r.state === 'ongoing', run: (db, r) => {
          const vendor = r.type === 'tender' ? prompt('Vendor ID') : r.vendor_id;
          if (vendor == null) return { db };
          const out = newQuotationFromRequisition(db, r.id, { partnerId: Number(vendor) });
          return { db: out.db, go: `#/purchase/rfq/${out.id}` };
        } },
        { label: 'Compare', when: (r) => r.type === 'tender', run: (db, r) => {
          const rows = compareAlternatives(db, r.id).flatMap((p) => p.alternatives.map((a) => `${read(db, 'product', p.product_id)?.name}: ${read(db, 'res.partner', a.partner_id)?.name}, price ${a.price}, total ${a.total}, lead days ${a.delay ?? 'unknown'}${a.best ? ' (best price)' : ''}`));
          return { db: postNote(db, 'purchase.requisition', r.id, rows.join('\n') || 'No alternatives to compare') };
        } },
        { label: 'Close', when: (r) => r.state === 'ongoing', run: (db, r) => ({ db: closeRequisition(db, r.id) }) },
        { label: 'Reset to Draft', when: (r) => r.state === 'cancel', run: (db, r) => ({ db: resetRequisition(db, r.id) }) },
        { label: 'Cancel', when: (r) => ['draft', 'ongoing'].includes(r.state), run: (db, r) => ({ db: cancelRequisition(db, r.id) }) },
      ],
      smart: [{ label: 'Quotations', model: 'purchase.order', field: 'requisition_id', target: 'purchase/rfq' }], chatter: true,
    },
  },
  'purchase.order': {
    ...purchase,
    fields: {
      ...purchase.fields,
      requisition_id: { type: 'many2one', relation: 'purchase.requisition', label: 'Purchase Agreement' },
      // An agreement's RFQ carries the agreement currency; declared so sync keeps it with the prices it applies to.
      currency_id: purchase.fields.currency_id ?? { type: 'many2one', relation: 'res.currency', label: 'Currency', readonly: true, hidden: true },
    },
    form: {
      ...purchase.form,
      groups: [...purchase.form.groups, ['requisition_id']],
      buttons: [...purchase.form.buttons.map((b) => b.label === 'Confirm Order' ? { ...b, run: confirmOrder } : b),
        { label: 'Choose Alternative', when: (r) => !!r.requisition_id && draft(r), run: (db, r) => ({ db: chooseAlternative(db, r.id) }) },
        { label: 'Apply Vendor Prices', when: draft, run: (db, r) => ({ db: write(db, 'purchase.order', r.id, { order_line: applyVendorPrices(db, r).order_line }) }) }],
      smart: [...purchase.form.smart, { label: 'Alternatives', model: 'purchase.order', field: 'requisition_id', key: 'requisition_id', target: 'purchase/rfq' }],
    },
  },
};
