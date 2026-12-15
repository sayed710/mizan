// Purchase order lines (Odoo purchase): section, subsection and note lines, the line description carried to the
// bill, the product's purchase warning, and the vendor pricelist line chosen when a product, quantity or unit is
// picked. Extends purchaseVendor.js's purchase.order and productconfig.js's product.
import { read, search, write } from '../orm.js';
import { today } from './common.js';
import { purchaseVendorModels } from './purchaseVendor.js';
import { productConfigModels } from './productconfig.js';
import { supplierLines, vendorPrice } from './routes.js';
import { rateAt } from './currency.js';
import { agreementPrice, productUnit } from './purchaseplus.js';
import { isDisplayLine, withOrderSections } from './purchase-layout.js';
import { unitsCompatible } from './uom.js';

export { isDisplayLine, withOrderSections };

const editable = (r) => !r?.state || ['draft', 'sent', 'to approve'].includes(r.state);

/**
 * Odoo's selected_seller_id, computed when needed: the vendor pricelist line (its price, lead days and vendor) that
 * prices this order line. As Odoo's _select_seller, an order without a vendor yet considers every vendor's lines; the
 * order's vendor change then reprices its automatic lines (the purchase.order onchange below), so a product picked
 * before the vendor does not keep another vendor's price.
 */
export function selectedSeller(db, order, line) {
  if (!line?.product_id || isDisplayLine(line)) return null;
  return vendorPrice(db, line.product_id, { partnerId: order?.partner_id, qty: Number(line.qty) || 0, date: order?.date_order || today(), currencyId: order?.currency_id ?? null, companyId: order?.company_id ?? null, uomId: pricingUnit(db, line), requisitionId: order?.requisition_id ?? null });
}

/**
 * The unit a product line is priced in: its own, else the product's stock unit, which is what a line stored without a
 * unit counts in (its quantity, receipt and agreement balance). It is never the purchase unit, which the base unit
 * onchange would otherwise pick for such a line, pricing it per dozen while it still counts in units.
 */
function pricingUnit(db, line) {
  return line.uom_id ?? productUnit(db, line.product_id);
}
const withPricingUnit = (db, line) => (line.uom_id || !line.product_id ? line : { ...line, uom_id: pricingUnit(db, line) });

/**
 * Odoo 18+'s technical_price_unit: the last price the line set by itself. A price that differs from it was typed by
 * the user and survives quantity and unit changes; a line without one (created with its price, or stored before)
 * counts its price as automatic, as Odoo's create does.
 */
export const typedPrice = (line) => line?.technical_price_unit != null && Number(line.price_unit) !== Number(line.technical_price_unit);
/** A line priced automatically: its price becomes the last automatic one and is no longer pending. */
const automatic = (line) => {
  const { price_pending, ...rest } = line;
  return { ...rest, technical_price_unit: line.price_unit };
};

/**
 * Mizan refuses to convert without an exchange rate (Odoo falls back to a rate of 1, res_currency.py _get_rates), so an
 * automatic repricing can fail. The line then keeps its older price, marked price_pending, until a price is typed or a
 * later repricing succeeds; sending or confirming the order reprices it first and is refused while that still fails.
 */
export const pendingPrice = (line) => Boolean(line?.price_pending) && !typedPrice(line);

/** A product, or the template it is a variant of, is readable from a document of `companyId` when shared or of that company. */
const inCompany = (rec, companyId) => Boolean(rec) && (!rec.company_id || rec.company_id === companyId);

/** Odoo 20's line description: the product's purchase description, read only from records of the document's company. */
const purchaseDescription = (db, productId, companyId) => {
  const product = read(db, 'product', productId);
  if (!inCompany(product, companyId)) return '';
  const source = product.variant_of ? read(db, 'product', product.variant_of) : null;
  return String(product.description_purchase || (inCompany(source, companyId) ? source.description_purchase : '') || '');
};

/**
 * The automatic price of a product line without an agreement price (Odoo's _compute_price_unit_and_date_planned_and_name):
 * the vendor's best pricelist line, else the product cost converted from the company currency into the order currency
 * at the order date, as Odoo converts standard_price. `costLine()` is the line repriced at cost in its unit by the base
 * onchange. With `keepUnlisted` (a quantity change) the price is kept (null) when the vendor has no pricelist for the
 * product, as Odoo does. Throws when a currency or rate is missing.
 */
function automaticPrice(db, order, line, costLine, { keepUnlisted = false } = {}) {
  const seller = selectedSeller(db, order, line);
  if (seller) return seller.price;
  if (keepUnlisted && !supplierLines(db, line.product_id, { partnerId: order?.partner_id ?? null, companyId: order?.company_id ?? 1 }).length) return null;
  return Number(costLine().price_unit || 0) * rateAt(db, order?.currency_id ?? null, order?.date_order || today(), order?.company_id ?? null);
}

/** The line's cost in its pricing unit (the base unit onchange, given the unit so it never adopts the purchase unit). */
const costIn = (orderLine, db, order, line, opts) => () => orderLine.onchange(withPricingUnit(db, line), 'uom_id', db, order, opts);

/**
 * Pricing errors (missing currency or rate) of the order's automatic product lines, shown on the form so the buyer can
 * fix the rate or type a price, and pending prices that a retry would now update when the order is sent or confirmed.
 */
function pricingWarnings(db, order) {
  if (!db || !editable(order)) return [];
  const messages = new Set();
  for (const line of order.order_line ?? []) {
    if (isDisplayLine(line) || !line.product_id || typedPrice(line)) continue;
    try {
      if (agreementPrice(db, order, line) != null) continue;
      automaticPrice(db, order, line, () => line);
      if (pendingPrice(line)) messages.add('Some unit prices are out of date: they are updated when the RFQ is sent or the order is confirmed');
    } catch (e) { messages.add(e instanceof Error ? e.message : String(e)); }
  }
  return [...messages].map((message, i) => ({ key: `purchase-line-price-${i}`, level: 'warning', message }));
}

/** The order company's agreement only (Odoo's requisition_id domain), checked on save and confirmation. */
const agreementCompanyError = (db, order) => {
  const agreement = order?.requisition_id ? read(db, 'purchase.requisition', order.requisition_id) : null;
  return agreement && (agreement.company_id ?? 1) !== (order.company_id ?? 1) ? 'The purchase agreement belongs to another company' : null;
};

/**
 * A product line saved with a unit that cannot measure its product: it could not be received or billed in stock units.
 * Only a line whose product or unit is new is refused, so an order stored before the check can still be worked on.
 */
const lineUnitError = (db, before, order) => {
  const stored = new Set((before?.order_line ?? []).map((l) => `${l.product_id}:${l.uom_id}`));
  return (order?.order_line ?? []).some((l) => l.product_id && l.uom_id && !isDisplayLine(l) && !stored.has(`${l.product_id}:${l.uom_id}`)
    && !unitsCompatible(db, l.uom_id, productUnit(db, l.product_id)))
    ? "The unit of a purchase order line must be in the same category as the product's unit." : null;
};

export const purchaseOrderLineModels = {
  get product() {
    const product = productConfigModels.product;
    return {
      ...product,
      fields: {
        ...product.fields,
        description_purchase: { type: 'text', label: 'Purchase Description', help: 'This note is added to purchase orders.' },
        purchase_line_warn_msg: { type: 'text', label: 'Warning on Purchase Orders and Bills', placeholder: 'Type a warning message…', showLabel: true, hideWhen: (r, db) => db?.settings?.group_warning_purchase !== true || Boolean(r?.variant_of) },
      },
      form: { ...product.form, groups: product.form.groups.map((g) => (g.includes('purchase_method') ? [...g, 'description_purchase', 'purchase_line_warn_msg'] : g)) },
    };
  },

  get 'purchase.order'() {
    // Last in the chain (bill control, receipts, control, vendor): a vendor change sets the order currency first, then
    // the lines are repriced in it.
    const purchase = purchaseVendorModels['purchase.order'];
    const orderLine = purchase.fields.order_line;
    const { product_id: productField, ...rest } = orderLine.fields;
    /** The order's lines with pending prices repriced; throws the pricing error of the first one that still fails. */
    const refreshPending = (db, order) => (order.order_line ?? []).map((l) => {
      if (!pendingPrice(l)) return l;
      const agreed = agreementPrice(db, order, l);
      return automatic({ ...l, price_unit: agreed ?? automaticPrice(db, order, l, costIn(orderLine, db, order, l)) });
    });
    return {
      ...purchase,
      fields: {
        ...purchase.fields,
        requisition_id: { ...purchase.fields.requisition_id, domain: (agreement, r, db) => (purchase.fields.requisition_id.domain?.(agreement, r, db) ?? true) && (agreement.company_id ?? 1) === (r?.company_id ?? 1) },
        order_line: {
          ...orderLine,
          fields: {
            product_id: productField,
            name: { type: 'text', label: 'Description' },
            ...rest,
            uom_id: { ...rest.uom_id, domain: (u, line, db) => !line?.product_id || !db || unitsCompatible(db, u.id, productUnit(db, line.product_id)) },
            display_type: { type: 'selection', label: 'Display Type', hidden: true, options: [['line_section', 'Section'], ['line_subsection', 'Subsection'], ['line_note', 'Note']], help: 'Technical field for UX purpose.' },
            is_downpayment: { type: 'boolean', label: 'Down Payment', hidden: true, readonly: true },
            technical_price_unit: { type: 'float', label: 'Technical Price Unit', hidden: true, readonly: true, help: 'Technical field for price computation' },
            price_pending: { type: 'boolean', label: 'Price To Update', hidden: true, readonly: true },
          },
          // A product, quantity or unit change prices the line: the blanket agreement price, else the vendor's best
          // pricelist line (Odoo's selected_seller_id), else the product cost in the order currency. Like Odoo 18+,
          // the last automatic price is kept in technical_price_unit: once the price differs from it the user typed
          // it, and a quantity or unit change leaves it alone; picking another product always reprices. A pricing
          // error (missing currency or rate) applies the edit, keeps the price as pending (pendingPrice) and shows on
          // the form (pricingWarnings); typing a price settles it.
          onchange: (line, key, db, record, opts) => {
            const next = orderLine.onchange(line, key, db, record, opts);
            if (key === 'price_unit' && next.price_pending) {
              const { price_pending, ...typed } = next;
              return typed;
            }
            if (isDisplayLine(next) || !next.product_id || !['product_id', 'qty', 'uom_id'].includes(key)) return next;
            const described = key === 'product_id' ? { ...next, name: purchaseDescription(db, next.product_id, record?.company_id ?? 1) } : next;
            let price;
            try {
              const agreed = agreementPrice(db, record, described);
              if (agreed != null) return automatic({ ...described, price_unit: agreed });
              if (key !== 'product_id' && typedPrice(line)) return { ...next, price_unit: line.price_unit, technical_price_unit: line.technical_price_unit };
              price = automaticPrice(db, record, described, key === 'qty' ? costIn(orderLine, db, record, described, opts) : () => next, { keepUnlisted: key === 'qty' });
            } catch {
              // The price stays as it was, pending: a typed price or a later successful repricing settles it, and
              // sending or confirming retries it (refreshPending).
              const kept = Number(line.price_unit) || 0;
              return { ...described, price_unit: kept, technical_price_unit: kept, price_pending: true };
            }
            // A vendor without a pricelist line keeps the price on a quantity change (Odoo), still pending if it was.
            if (price == null) return pendingPrice(line) ? described : automatic(described);
            return automatic({ ...described, price_unit: price });
          },
        },
      },
      // Odoo's line price compute depends on the order's vendor and company: changing either reprices the automatic
      // product lines of a quotation (typed, agreement-priced and billed lines keep theirs). A vendor without a
      // pricelist line falls back to the cost rather than keeping the previous vendor's price.
      onchange: (r, key, db, ctx) => {
        const base = purchase.onchange?.(r, key, db, ctx) ?? {};
        if (!['partner_id', 'company_id'].includes(key) || !editable(r) || !db) return base;
        const order = { ...r, ...base };
        return { ...base, order_line: (order.order_line ?? []).map((l) => {
          if (isDisplayLine(l) || !l.product_id || typedPrice(l) || Number(l.qty_invoiced) > 0) return l;
          try {
            const agreed = agreementPrice(db, order, l);
            if (agreed != null) return automatic({ ...l, price_unit: agreed });
            return automatic({ ...l, price_unit: automaticPrice(db, order, l, costIn(orderLine, db, order, l)) });
          } catch {
            return { ...l, price_pending: true };
          }
        }) };
      },
      // Sending or confirming (any path: Send RFQ, Confirm Order, a chosen tender alternative, the server replay)
      // first reprices pending lines and stores the result; it is refused while a price still cannot be computed.
      prepareWrite: (db, vals, before) => {
        const prepared = purchase.prepareWrite?.(db, vals, before) ?? { db, vals };
        const next = prepared.vals ?? vals;
        if (!before || !['sent', 'purchase'].includes(next?.state) || !editable(before)) return prepared;
        const order = { ...before, ...next };
        if (!(order.order_line ?? []).some(pendingPrice)) return prepared;
        return { ...prepared, vals: { ...next, order_line: refreshPending(prepared.db ?? db, order) } };
      },
      guard: (db, before, r, ctx, vals) => purchase.guard?.(db, before, r, ctx, vals) || lineUnitError(db, before, r) || agreementCompanyError(db, r),
      form: {
        ...purchase.form,
        warnings: (r, db) => [...(purchase.form.warnings?.(r, db) ?? []), ...pricingWarnings(db, r)],
        buttons: purchase.form.buttons.map((b) => {
          // Reprice pending lines before confirming, so the receipt and the agreement see the stored prices.
          if (['Confirm Order', 'Approve Order', 'Choose Alternative'].includes(b.label)) {
            return { ...b, run: (db, r, ...args) => {
              if (!editable(r) || !(r.order_line ?? []).some(pendingPrice)) return b.run(db, r, ...args);
              const next = write(db, 'purchase.order', r.id, { order_line: refreshPending(db, r) });
              return b.run(next, read(next, 'purchase.order', r.id), ...args);
            } };
          }
          if (b.label === 'Create Bill') {
            return { ...b, run: (db, r) => {
              const known = new Set(search(db, 'account.move').filter((m) => m.purchase_id === r.id).map((m) => m.id));
              const out = b.run(db, r);
              const order = read(out.db, 'purchase.order', r.id);
              if (!(order.order_line ?? []).some(isDisplayLine)) return out;
              return { ...out, db: search(out.db, 'account.move').filter((m) => m.purchase_id === r.id && !known.has(m.id) && m.state === 'draft')
                .reduce((acc, m) => write(acc, 'account.move', m.id, { invoice_line_ids: withOrderSections(order, m.invoice_line_ids ?? []) }), out.db) };
            } };
          }
          return b;
        }),
      },
    };
  },
};
