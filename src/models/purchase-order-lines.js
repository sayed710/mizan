// Purchase order lines (Odoo purchase): section, subsection and note lines, the line description carried to the
// bill, the product's purchase warning, and the vendor pricelist line chosen when a product, quantity or unit is
// picked. Extends billcontrol.js's purchase.order and productconfig.js's product.
import { read, search, write } from '../orm.js';
import { today } from './common.js';
import { billControlModels } from './billcontrol.js';
import { productConfigModels } from './productconfig.js';
import { vendorPrice } from './routes.js';
import { rateAt } from './currency.js';
import { convertPrice, uomForLegacy } from './uom.js';
import { isDisplayLine, withOrderSections } from './purchase-layout.js';

export { isDisplayLine, withOrderSections };

const editable = (r) => !r?.state || ['draft', 'sent'].includes(r.state);

/**
 * Odoo's selected_seller_id, computed when needed: the vendor pricelist line (its price, lead days and vendor) that
 * prices this order line. As Odoo's _select_seller, an order without a vendor yet considers every vendor's lines; the
 * order's vendor change then reprices its automatic lines (the purchase.order onchange below), so a product picked
 * before the vendor does not keep another vendor's price.
 */
export function selectedSeller(db, order, line) {
  if (!line?.product_id || isDisplayLine(line)) return null;
  return vendorPrice(db, line.product_id, { partnerId: order?.partner_id, qty: Number(line.qty) || 0, date: order?.date_order || today(), currencyId: order?.currency_id ?? null, companyId: order?.company_id ?? null, uomId: line.uom_id ?? null });
}

/**
 * Odoo 18+'s technical_price_unit: the last price the line set by itself. A price that differs from it was typed by
 * the user and survives quantity and unit changes; a line without one (created with its price, or stored before)
 * counts its price as automatic, as Odoo's create does.
 */
export const typedPrice = (line) => line?.technical_price_unit != null && Number(line.price_unit) !== Number(line.technical_price_unit);
const automatic = (line) => ({ ...line, technical_price_unit: line.price_unit });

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
 * Odoo purchase_requisition: a product on the order's blanket agreement takes the agreed price on every product,
 * quantity or unit change, ahead of vendor pricelists, the cost and a typed price (Odoo's override sets price_unit
 * unconditionally). The agreement prices the product's purchase unit (its quotations' default unit), converted to the
 * line's unit. Mizan's call-for-tenders quotations are priced from vendor pricelists when created, so only blanket
 * agreements apply.
 */
function agreementPrice(db, order, line) {
  if (!order?.requisition_id || !line?.product_id) return null;
  const agreement = read(db, 'purchase.requisition', order.requisition_id);
  const agreed = agreement?.type === 'blanket' ? (agreement.line_ids ?? []).find((l) => l.product_id === line.product_id) : null;
  if (!agreed) return null;
  const product = read(db, 'product', line.product_id);
  const basis = product?.uom_po_id ?? product?.uom_id ?? uomForLegacy(db, product?.uom ?? 'unit')?.id;
  const price = Number(agreed.price_unit) || 0;
  return line.uom_id && basis && line.uom_id !== basis ? convertPrice(db, price, basis, line.uom_id) : price;
}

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
  if (keepUnlisted && !search(db, 'product.supplierinfo').some((s) => s.product_id === line.product_id && (!order?.partner_id || s.partner_id === order.partner_id))) return null;
  return Number(costLine().price_unit || 0) * rateAt(db, order?.currency_id ?? null, order?.date_order || today(), order?.company_id ?? null);
}

/** Pricing errors (missing currency or rate) of the order's automatic product lines, shown on the form so the buyer can fix the rate or type a price. */
function pricingWarnings(db, order) {
  if (!db || !editable(order)) return [];
  const messages = new Set();
  for (const line of order.order_line ?? []) {
    if (isDisplayLine(line) || !line.product_id || typedPrice(line) || agreementPrice(db, order, line) != null) continue;
    try { automaticPrice(db, order, line, () => line); } catch (e) { messages.add(e instanceof Error ? e.message : String(e)); }
  }
  return [...messages].map((message, i) => ({ key: `purchase-line-price-${i}`, level: 'warning', message }));
}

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
    const purchase = billControlModels['purchase.order'];
    const orderLine = purchase.fields.order_line;
    const { product_id: productField, ...rest } = orderLine.fields;
    return {
      ...purchase,
      fields: {
        ...purchase.fields,
        order_line: {
          ...orderLine,
          fields: {
            product_id: productField,
            name: { type: 'text', label: 'Description' },
            ...rest,
            display_type: { type: 'selection', label: 'Display Type', hidden: true, options: [['line_section', 'Section'], ['line_subsection', 'Subsection'], ['line_note', 'Note']], help: 'Technical field for UX purpose.' },
            technical_price_unit: { type: 'float', label: 'Technical Price Unit', hidden: true, readonly: true, help: 'Technical field for price computation' },
          },
          // A product, quantity or unit change prices the line: the blanket agreement price, else the vendor's best
          // pricelist line (Odoo's selected_seller_id), else the product cost in the order currency. Like Odoo 18+,
          // the last automatic price is kept in technical_price_unit: once the price differs from it the user typed
          // it, and a quantity or unit change leaves it alone; picking another product always reprices. A pricing
          // error (missing currency or rate) applies the edit, keeps the price and shows on the form (pricingWarnings).
          onchange: (line, key, db, record, opts) => {
            const next = orderLine.onchange(line, key, db, record, opts);
            if (isDisplayLine(next) || !next.product_id || !['product_id', 'qty', 'uom_id'].includes(key)) return next;
            const described = key === 'product_id' ? { ...next, name: purchaseDescription(db, next.product_id, record?.company_id ?? 1) } : next;
            const agreed = agreementPrice(db, record, described);
            if (agreed != null) return automatic({ ...described, price_unit: agreed });
            if (key !== 'product_id' && typedPrice(line)) return { ...next, price_unit: line.price_unit, technical_price_unit: line.technical_price_unit };
            let price;
            try {
              price = automaticPrice(db, record, described, () => (key === 'qty' ? orderLine.onchange(described, 'uom_id', db, record, opts) : next), { keepUnlisted: key === 'qty' });
            } catch {
              // The price stays as it was and counts as automatic, so a typed price clears the warning and a later edit reprices.
              const kept = Number(line.price_unit) || 0;
              return { ...described, price_unit: kept, technical_price_unit: typedPrice(line) ? line.technical_price_unit : kept };
            }
            return automatic(price == null ? described : { ...described, price_unit: price });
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
          const agreed = agreementPrice(db, order, l);
          if (agreed != null) return automatic({ ...l, price_unit: agreed });
          try {
            return automatic({ ...l, price_unit: automaticPrice(db, order, l, () => orderLine.onchange(l, 'uom_id', db, order)) });
          } catch {
            return l;
          }
        }) };
      },
      form: {
        ...purchase.form,
        warnings: (r, db) => [...(purchase.form.warnings?.(r, db) ?? []), ...pricingWarnings(db, r)],
        buttons: purchase.form.buttons.map((b) => {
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
