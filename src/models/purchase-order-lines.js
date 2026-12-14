// Purchase order lines (Odoo purchase): section, subsection and note lines, the line description carried to the
// bill, the product's purchase warning, and the vendor pricelist line chosen when a product, quantity or unit is
// picked. Extends billcontrol.js's purchase.order and productconfig.js's product.
import { read, search, write } from '../orm.js';
import { today } from './common.js';
import { billControlModels } from './billcontrol.js';
import { productConfigModels } from './productconfig.js';
import { vendorPrice } from './routes.js';
import { taxSnapshot } from './taxes.js';

const SECTIONS = ['line_section', 'line_subsection'];
export const isDisplayLine = (l) => Boolean(l?.display_type);

/** Odoo's selected_seller_id, computed when needed: the vendor pricelist line (its price, lead days and vendor) that prices this order line. */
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

/** Odoo 20's line description: the product's purchase description. */
const purchaseDescription = (db, productId) => {
  const product = read(db, 'product', productId);
  const source = product?.variant_of ? read(db, 'product', product.variant_of) : product;
  return String(product?.description_purchase || source?.description_purchase || '');
};

/** A section or note of the order as a bill line. */
const billDisplayLine = (l) => ({ display_type: l.display_type, name: l.name ?? '', product_id: null, qty: 0, price_unit: 0, discount: 0, tax_ids: [], ...taxSnapshot(null) });

/**
 * Odoo's bill layout: a section (or subsection) is carried just before the first billed line under it, and a note
 * before the next billed line; sections with nothing billed under them stay on the order.
 */
export function withOrderSections(order, billLines) {
  const byPurchaseLine = new Map(billLines.filter((l) => l.purchase_line_id != null).map((l) => [l.purchase_line_id, l]));
  const out = [];
  const used = new Set();
  let section = null;
  let notes = [];
  for (const line of order.order_line ?? []) {
    if (SECTIONS.includes(line.display_type)) { section = line; notes = []; continue; }
    if (line.display_type === 'line_note') { notes.push(line); continue; }
    const billed = byPurchaseLine.get(line.id);
    if (!billed) continue;
    if (section) out.push(billDisplayLine(section));
    out.push(...notes.map(billDisplayLine), billed);
    used.add(billed);
    section = null;
    notes = [];
  }
  return [...out, ...billLines.filter((l) => !used.has(l))];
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
          // A product, quantity or unit change prices the line from the vendor's best pricelist line (Odoo's
          // selected_seller_id); without one the product cost applies, as before. Like Odoo 18+, the last automatic
          // price is kept in technical_price_unit: once the price differs from it the user typed it, and a quantity or
          // unit change leaves it alone; picking another product always reprices.
          onchange: (line, key, db, record, opts) => {
            const next = orderLine.onchange(line, key, db, record, opts);
            if (isDisplayLine(next) || !next.product_id || !['product_id', 'qty', 'uom_id'].includes(key)) return next;
            if (key !== 'product_id' && typedPrice(line)) return { ...next, price_unit: line.price_unit, technical_price_unit: line.technical_price_unit };
            const described = key === 'product_id' ? { ...next, name: purchaseDescription(db, next.product_id) } : next;
            const seller = selectedSeller(db, record, described);
            if (seller) return automatic({ ...described, price_unit: seller.price });
            // Without a matching vendor line the automatic price stays unless the vendor has a pricelist for the product.
            const listed = key !== 'product_id' && search(db, 'product.supplierinfo').some((s) => s.product_id === next.product_id && (!record?.partner_id || s.partner_id === record.partner_id));
            return automatic(listed ? orderLine.onchange(described, 'uom_id', db, record, opts) : described);
          },
        },
      },
      form: {
        ...purchase.form,
        buttons: purchase.form.buttons.map((b) => {
          if (b.label === 'Confirm Order') {
            // Sections and notes are not shipped: a dropship transfer keeps only the product moves.
            return { ...b, run: (db, r) => {
              const known = new Set(search(db, 'stock.picking').filter((p) => p.purchase_id === r.id).map((p) => p.id));
              const out = b.run(db, r);
              return { ...out, db: search(out.db, 'stock.picking').filter((p) => p.purchase_id === r.id && !known.has(p.id) && (p.move_ids ?? []).some((m) => !m.product_id))
                .reduce((acc, p) => write(acc, 'stock.picking', p.id, { move_ids: p.move_ids.filter((m) => m.product_id) }), out.db) };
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
