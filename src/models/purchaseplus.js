import { create, read, search, write, postNote } from '../orm.js';
import { today, pad, amounts } from './common.js';
import { salesModels } from './sales.js';
import { productTax } from './taxes.js';
import { selectSupplierLine, supplierUnitFits, vendorPrice } from './routes.js';
import { convert, convertPrice, uomForLegacy } from './uom.js';

export { vendorPrice };

const draft = (r) => ['draft', 'sent'].includes(r.state);
/** A vendor line's lead days, as vendorPrice reports them; null without a line. */
const lineDelay = (line) => (line ? Number(line.delay ?? 0) : null);
const orders = (db, id) => search(db, 'purchase.order').filter((p) => p.requisition_id === id);
const agreement = (db, id) => {
  const r = read(db, 'purchase.requisition', id);
  if (!r) throw new Error('Purchase agreement not found');
  return r;
};

/** Select a vendor price by validity, quantity, sequence and price. */

/** Return a new order with matching vendor prices, preserving unmatched lines. */
export function applyVendorPrices(db, order) {
  return { ...order, order_line: (order.order_line ?? []).map((l) => {
    // A line without a unit counts in the product's stock unit, so it is priced in it, never in the purchase unit.
    const price = l.product_id ? vendorPrice(db, l.product_id, { partnerId: order.partner_id, qty: l.qty, date: order.date_order || today(), currencyId: order.currency_id, companyId: order.company_id, uomId: l.uom_id ?? productUnit(db, l.product_id) }) : null;
    // The applied price is automatic (technical_price_unit, purchase-order-lines.js): later quantity or unit changes keep
    // following the tiers, and a price that was pending (price_pending) is settled.
    if (!price) return { ...l };
    const { price_pending, ...priced } = l;
    return { ...priced, price_unit: price.price, technical_price_unit: price.price };
  }) };
}

/** A product's stock unit: the unit of an order line stored without one (its stock moves read it so, sales.js toStock). */
export function productUnit(db, productId) {
  const product = read(db, 'product', productId);
  return product?.uom_id ?? uomForLegacy(db, product?.uom ?? 'unit')?.id ?? null;
}

/**
 * The one unit an agreement line's quantity and price are in: its stored uom_id, which Odoo 20 computes from the product
 * when the line is made (purchase.requisition.line _compute_uom_id, stored, depends only on product_id) and keeps when the
 * product's unit changes later. A line stored before it was kept here falls back to the product's current stock unit.
 */
export function agreementUnit(db, productId, agreed = null) {
  return agreed?.uom_id ?? productUnit(db, productId);
}

/**
 * Quantities free of binary conversion noise (0.1 dozen is 1.2000000000000002 units), so an exact quantity is not refused
 * and an exhausted line keeps no tiny remainder; 15 significant digits (what a double holds) keep every unit increment
 * up to 10^12, so 10,000,000,000.01 stays 10,000,000,000.01.
 */
const cleanQty = (qty) => Number(Number(qty).toPrecision(15));

/**
 * `a - b` cut 14 digits below the larger operand, not 15 digits of the result: 20,000,000 less 19,999,999.99 is 0.01,
 * not the binary 0.0100000016391 a cut of the difference alone would keep. The cut (0.0001 at 10^10) stays far below any
 * unit's rounding and above the operands' own binary error, so a one-increment balance or overage is never erased.
 */
const cleanDiff = (a, b) => {
  const scale = Math.max(Math.abs(Number(a) || 0), Math.abs(Number(b) || 0));
  if (!scale) return 0;
  const step = 10 ** (Math.floor(Math.log10(scale)) - 14);
  return cleanQty(Math.round((Number(a) - Number(b)) / step) * step);
};

/**
 * The margin two agreement quantities may differ by and still be equal, for conversion noise only (subtraction is
 * cleanDiff's): each converted quantity is cut to 15 significant digits, so 11 units and then 1 unit of a one-dozen
 * agreement leave and ask slightly different twelfths. A relative 1e-13 absorbs that noise; it is capped below half the
 * agreement unit's rounding (0.01 when unknown), so on a very large agreement one rounding step (0.01 of 10,000,000,000)
 * still counts as left or as an overage.
 */
const qtyTolerance = (db, qty, unitId) => Math.min(1e-13 * Math.max(1, Math.abs(Number(qty) || 0)), (Number(read(db, 'uom.uom', unitId)?.rounding) || 0.01) / 2);

/**
 * An order line's quantity in the agreement unit `basis` (default: agreementUnit without a stored unit), as Odoo's
 * _compute_ordered_qty converts each line before summing. A line without a unit is in the product's stock unit.
 */
export function agreementQty(db, line, basis = agreementUnit(db, line.product_id)) {
  const qty = Number(line.qty || 0);
  const unit = line.uom_id ?? productUnit(db, line.product_id);
  return cleanQty(unit && basis && unit !== basis ? convert(db, qty, unit, basis, { round: false }) : qty);
}

/** Return agreement lines with ordered and remaining quantities (in the agreement unit) from confirmed POs. */
export function remainingQty(db, requisitionId) {
  const r = agreement(db, requisitionId);
  const confirmed = orders(db, r.id).filter((p) => p.state === 'purchase');
  return (r.line_ids ?? []).map((l) => {
    const basis = agreementUnit(db, l.product_id, l);
    const qty_ordered = cleanQty(confirmed.flatMap((p) => p.order_line ?? []).filter((p) => p.product_id === l.product_id && !p.display_type)
      .reduce((sum, p) => sum + agreementQty(db, p, basis), 0));
    const left = cleanDiff(l.product_qty, qty_ordered);
    // A remainder within conversion noise is nothing left, so an exhausted line offers no tiny quantity.
    return { ...l, qty_ordered, remaining: left > qtyTolerance(db, l.product_qty, basis) ? left : 0 };
  });
}

/**
 * Whether an agreement line's unit can measure its product: no unit (the product's own is used), or a unit of the
 * category of the product's stock unit. Mizan's units convert only within a category (uom.js), so a line in kilograms
 * for a product counted in units could never be ordered or received. Odoo 17 limited the line's unit to the product's
 * category the same way (product_uom_id domain); Odoo 20 has no unit categories.
 */
export function agreementUnitFits(db, productId, uomId) {
  if (!uomId) return true;
  const unit = read(db, 'uom.uom', uomId);
  const stock = read(db, 'uom.uom', productUnit(db, productId));
  return Boolean(unit && (!stock || unit.category_id === stock.category_id));
}

/** Confirm a valid draft agreement. */
export function confirmRequisition(db, id) {
  const r = agreement(db, id);
  if (r.state !== 'draft') throw new Error('Only draft agreements can be confirmed');
  if (!['blanket', 'tender'].includes(r.type)) throw new Error('Select an agreement type');
  if (r.date_start && r.date_end && r.date_start > r.date_end) throw new Error('End date must follow start date');
  if (!r.line_ids?.length || r.line_ids.some((l) => !read(db, 'product', l.product_id) || !(Number(l.product_qty) > 0))) throw new Error('Add products with positive quantities');
  if (new Set(r.line_ids.map((l) => l.product_id)).size !== r.line_ids.length) throw new Error('Use one agreement line per product');
  if (r.line_ids.some((l) => !agreementUnitFits(db, l.product_id, l.uom_id))) throw new Error('Use a unit of the product\'s unit category on each agreement line');
  if (r.type === 'blanket' && !read(db, 'res.partner', r.vendor_id)) throw new Error('A blanket order needs a vendor');
  if (r.type === 'blanket' && r.line_ids.some((l) => !(Number(l.price_unit) > 0))) throw new Error('A blanket order needs positive prices');
  // Each line keeps the unit its quantity and price were agreed in (Odoo's stored uom_id), set here if the form did not.
  return write(db, 'purchase.requisition', id, { state: 'ongoing', line_ids: r.line_ids.map((l) => ({ ...l, uom_id: agreementUnit(db, l.product_id, l) })) });
}

/** Create a quotation for remaining blanket quantities or the full tender. */
export function newQuotationFromRequisition(db, requisitionId, { partnerId } = {}) {
  const r = agreement(db, requisitionId);
  if (r.state !== 'ongoing') throw new Error('Confirm the agreement before creating quotations');
  if (r.type === 'blanket' && partnerId && partnerId !== r.vendor_id) throw new Error('Use the blanket order vendor');
  const vendor = r.type === 'blanket' ? r.vendor_id : partnerId;
  if (!read(db, 'res.partner', vendor)) throw new Error('Select a valid vendor');
  const lines = remainingQty(db, r.id).map((l) => {
    const qty = r.type === 'blanket' ? l.remaining : Number(l.product_qty);
    // Odoo's _prepare_purchase_order_line copies the agreement line's unit and prices in it; a line stored without one
    // stays unitless, as before, and is then priced in the product's stock unit it counts in (not the purchase unit).
    const price = vendorPrice(db, l.product_id, { partnerId: vendor, qty, date: today(), currencyId: r.currency_id, companyId: r.company_id, uomId: l.uom_id ?? productUnit(db, l.product_id) });
    const prod = read(db, 'product', l.product_id);
    const stock = productUnit(db, l.product_id);
    const cost = Number(prod?.cost ?? 0);
    const unit = l.uom_id ? { uom_id: l.uom_id } : {};
    return { product_id: l.product_id, ...unit, qty, price_unit: r.type === 'blanket' ? Number(l.price_unit) : price?.price ?? (l.uom_id && stock && l.uom_id !== stock ? convertPrice(db, cost, stock, l.uom_id) : cost), ...(productTax(db, prod, 'purchase', null, r.company_id) ?? { tax: 0 }) };
  }).filter((l) => l.qty > 0);
  if (!lines.length) throw new Error('No quantity remains to order');
  const out = create(db, 'purchase.order', { partner_id: vendor, requisition_id: r.id, origin: r.name, order_line: lines, ...(r.currency_id ? { currency_id: r.currency_id } : {}), ...(r.company_id ? { company_id: r.company_id } : {}) });
  return { db: syncAgreement(out.db, r.id), id: out.id };
}

/** Compare active quotations per product; ties all receive the best-price flag. */
export function compareAlternatives(db, requisitionId) {
  const r = agreement(db, requisitionId);
  return (r.line_ids ?? []).map((l) => {
    const alternatives = orders(db, r.id).filter((p) => p.state !== 'cancel').flatMap((p) => (p.order_line ?? []).filter((x) => x.product_id === l.product_id).map((x) => ({
      po_id: p.id, partner_id: p.partner_id, price: Number(x.price_unit), total: amounts([x]).total,
      // The quotation company's vendor line (a stored quotation without one is company 1's), in the line's unit.
      // Only the line is needed, not its price, so a vendor price in a currency without a rate does not stop the comparison.
      delay: lineDelay(selectSupplierLine(db, x.product_id, { partnerId: p.partner_id, qty: x.qty, date: p.date_order, companyId: p.company_id ?? 1, uomId: x.uom_id ?? productUnit(db, x.product_id) })),
    })));
    const best = Math.min(...alternatives.map((a) => a.price));
    return { product_id: l.product_id, alternatives: alternatives.map((a) => ({ ...a, best: a.price === best })) };
  });
}

const syncAgreement = (db, id) => write(db, 'purchase.requisition', id, {
  line_ids: remainingQty(db, id).map(({ remaining, ...l }) => l),
  purchase_ids: orders(db, id).map((p) => ({ purchase_id: p.id })),
});

const confirmOrder = (db, r) => {
  if (!draft(r)) throw new Error('Only draft quotations can be confirmed');
  if (r.requisition_id) {
    const req = agreement(db, r.requisition_id);
    if (req.state !== 'ongoing') throw new Error('The agreement must be ongoing');
    // Odoo offers only agreements of the order's company (purchase_requisition's requisition_id domain).
    if ((req.company_id ?? 1) !== (r.company_id ?? 1)) throw new Error('The purchase agreement belongs to another company');
    if (req.type === 'blanket') {
      if (r.partner_id !== req.vendor_id) throw new Error('Use the blanket order vendor');
      const remaining = remainingQty(db, req.id);
      // Sections and notes (display_type) are not ordered products.
      const productLines = (r.order_line ?? []).filter((l) => !l.display_type);
      const products = new Set(productLines.map((l) => l.product_id));
      for (const product of products) {
        // Each line counts in the agreement unit, so 10 dozen do not pass for 10 units.
        const agreed = remaining.find((l) => l.product_id === product);
        const basis = agreementUnit(db, product, agreed);
        const qty = cleanQty(productLines.filter((l) => l.product_id === product).reduce((sum, l) => sum + agreementQty(db, l, basis), 0));
        if (!(qty > 0) || !agreed || cleanDiff(qty, agreed.remaining) > qtyTolerance(db, agreed.product_qty, basis)) throw new Error('Quantity exceeds the blanket order remaining quantity');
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

/** Close an ongoing agreement, optionally forcing closure with open blanket RFQs. */
export function closeRequisition(db, id, { force = false } = {}) {
  const r = agreement(db, id);
  if (r.state !== 'ongoing') throw new Error('Only ongoing agreements can be closed');
  if (!force && r.type === 'blanket' && orders(db, id).some(draft)) throw new Error('Resolve draft quotations before closing the blanket order');
  return write(db, 'purchase.requisition', id, { state: 'done' });
}

/** Close ongoing agreements strictly past their end date. */
export function blanketExpiryCheck(db, date = today()) {
  return search(db, 'purchase.requisition').filter((r) => r.type === 'blanket' && r.state === 'ongoing' && r.date_end && r.date_end < date)
    .reduce((next, r) => closeRequisition(orders(next, r.id).filter(draft)
      .reduce((acc, p) => write(acc, 'purchase.order', p.id, { state: 'cancel' }), next), r.id), db);
}

/**
 * Upgrade step for vendor price lines stored before they had a company (to be registered once in migrations.js, in the
 * release that makes a line without a company shared): such a line was the main company's (company 1, as the ORM read a
 * missing company), and in Odoo it would carry the company it was made in (product_supplierinfo.py company_id default
 * env.company). So it gets company 1, and no company keeps meaning "shared by every company" only for lines saved
 * without one from then on. Returns `db` unchanged when no line needs it.
 */
export function migrateSupplierinfoCompany(db) {
  const list = db?.records?.['product.supplierinfo'];
  if (!Array.isArray(list) || !list.some((r) => r && typeof r === 'object' && !r.company_id)) return db;
  return { ...db, records: { ...db.records, 'product.supplierinfo': list.map((r) => (r && typeof r === 'object' && !r.company_id ? { ...r, company_id: 1 } : r)) } };
}

const purchase = salesModels['purchase.order'];

export const purchasePlusModels = {
  'product.supplierinfo': {
    label: 'Vendor Pricelists',
    fields: {
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor', required: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      min_qty: { type: 'float', label: 'Minimum Quantity' },
      price: { type: 'monetary', label: 'Price', required: true },
      currency: { type: 'char', label: 'Currency' },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' },
      uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit of Measure' },
      delay: { type: 'integer', label: 'Lead Days' },
      date_start: { type: 'date', label: 'Start Date' },
      date_end: { type: 'date', label: 'End Date' },
      sequence: { type: 'integer', label: 'Sequence' },
      // Odoo's company_id (default: the current company), shown with several companies; company.js withCompany sets the
      // default and checks the vendor and product belong to it. Orders use only their company's lines and the lines left
      // without a company, which every company shares (routes.js supplierLines).
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
    },
    defaults: () => ({ min_qty: 0, price: 0, delay: 0, sequence: 10 }),
    // Mizan converts only within a unit category, so a vendor price's unit must measure the product, as an agreement
    // line's must (Odoo 20 has no categories); checked when the unit or product is set, so older lines stay editable.
    guard: (db, before, after) => ((!before || before.uom_id !== after.uom_id || before.product_id !== after.product_id) && !supplierUnitFits(db, after.product_id, after.uom_id)
      ? "The unit of a vendor price must be in the same category as the product's unit." : null),
    list: ['partner_id', 'product_id', 'min_qty', 'price', 'currency_id', 'delay', 'date_start', 'date_end', 'sequence'],
    form: { title: 'product_id', groups: [['partner_id', 'product_id'], ['min_qty', 'uom_id', 'price', 'currency_id', 'delay'], ['date_start', 'date_end', 'sequence', 'company_id']] },
  },
  'purchase.requisition': {
    label: 'Purchase Agreements',
    fields: {
      name: { type: 'char', label: 'Reference', required: true },
      type: { type: 'selection', label: 'Agreement Type', options: [['blanket', 'Blanket Order'], ['tender', 'Call for Tenders']] },
      vendor_id: { type: 'many2one', relation: 'res.partner', label: 'Vendor' },
      currency_id: { type: 'many2one', relation: 'res.currency', label: 'Currency' },
      date_start: { type: 'date', label: 'Start Date' },
      date_end: { type: 'date', label: 'End Date' },
      line_ids: { type: 'one2many', label: 'Products', fields: {
        product_id: { type: 'many2one', relation: 'product', label: 'Product' },
        product_qty: { type: 'float', label: 'Quantity' },
        // Odoo's stored line unit (uom_id, 'Unit'): the product's unit when the product is picked, kept afterwards.
        // Only units of the product's unit category (agreementUnitFits, checked again at Confirm).
        uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit', domain: (u, line, db) => !db || !line?.product_id || agreementUnitFits(db, line.product_id, u.id) },
        price_unit: { type: 'monetary', label: 'Unit Price' },
        qty_ordered: { type: 'float', label: 'Ordered Quantity', readonly: true },
      }, newLine: () => ({ product_qty: 1, price_unit: 0, qty_ordered: 0 }),
      onchange: (line, key, db) => (key === 'product_id' && db ? { ...line, uom_id: line.product_id ? productUnit(db, line.product_id) : null } : line) },
      purchase_ids: { type: 'one2many', label: 'Quotations', readonly: true, fields: { purchase_id: { type: 'many2one', relation: 'purchase.order', label: 'Quotation' } } },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['ongoing', 'Ongoing'], ['done', 'Closed'], ['cancel', 'Cancelled']] },
      // Odoo's company_id (default: the current company); only orders of that company may use the agreement.
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
    },
    defaults: (id) => ({ name: 'PA' + pad(id), type: 'blanket', date_start: today(), state: 'draft', line_ids: [], purchase_ids: [] }),
    list: ['name', 'type', 'vendor_id', 'date_start', 'date_end', 'state'],
    kanban: { title: 'name', lines: ['type', 'vendor_id', 'date_end'], badge: 'state' },
    form: {
      title: 'name', statusbar: 'state', lockedWhen: (r) => r.state !== 'draft',
      groups: [['type', 'vendor_id', 'currency_id'], ['date_start', 'date_end', 'company_id']],
      tabs: [{ label: 'Products', fields: ['line_ids'] }, { label: 'Quotations', fields: ['purchase_ids'] }],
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
        { label: 'Cancel', when: (r) => ['draft', 'ongoing'].includes(r.state), vals: { state: 'cancel' } },
      ],
      smart: [{ label: 'Quotations', model: 'purchase.order', field: 'requisition_id', target: 'purchase/rfq' }], chatter: true,
    },
  },
  'purchase.order': {
    ...purchase,
    fields: { ...purchase.fields, requisition_id: { type: 'many2one', relation: 'purchase.requisition', label: 'Purchase Agreement' } },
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
