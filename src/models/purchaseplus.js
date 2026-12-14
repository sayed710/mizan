import { create, read, search, write, postNote, unlink } from '../orm.js';
import { today, pad, amounts } from './common.js';
import { salesModels } from './sales.js';
import { productTax } from './taxes.js';
import { vendorPrice } from './routes.js';
import { convert, uomForLegacy } from './uom.js';
import { documentCurrency, roundCurrency } from '../money.js';
import { currentActor, employeeFor } from './actor.js';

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
/** A purchase line's quantity in the agreement line's unit; a line without a unit counts in the product's stock unit. */
const qtyInLineUnit = (db, poLine, agreementLine) => {
  const qty = Number(poLine.qty || 0);
  const from = poLine.uom_id ?? stockUnit(db, poLine.product_id);
  const to = agreementLine.uom_id ?? stockUnit(db, agreementLine.product_id);
  return from && to && from !== to ? convert(db, qty, from, to, { round: false }) : qty;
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

/** Return a new order with matching vendor prices, preserving unmatched lines. */
export function applyVendorPrices(db, order) {
  return { ...order, order_line: (order.order_line ?? []).map((l) => {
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

const syncSupplierInfo = (db, r) => {
  const wanted = r.type === 'blanket' && r.state === 'ongoing' && r.vendor_id
    ? productLinesOf(r).filter((l) => l.product_id && Number(l.price_unit) > 0) : [];
  const existing = agreementSupplierInfos(db, r.id);
  const byProduct = new Map(wanted.map((l) => [l.product_id, l]));
  const kept = new Set();
  let next = db;
  const stale = [];
  for (const s of existing) {
    const line = byProduct.get(s.product_id);
    if (!line || kept.has(s.product_id)) { stale.push(s.id); continue; }
    kept.add(s.product_id);
    const vals = { partner_id: r.vendor_id, price: Number(line.price_unit), currency_id: r.currency_id ?? null, uom_id: line.uom_id ?? null };
    if (Object.entries(vals).some(([k, v]) => (s[k] ?? null) !== v)) next = write(next, 'product.supplierinfo', s.id, vals);
  }
  if (stale.length) next = unlink(next, 'product.supplierinfo', stale);
  for (const l of wanted) {
    if (kept.has(l.product_id)) continue;
    next = create(next, 'product.supplierinfo', {
      partner_id: r.vendor_id, product_id: l.product_id, price: Number(l.price_unit), min_qty: 0,
      ...(l.uom_id ? { uom_id: l.uom_id } : {}), ...(r.currency_id ? { currency_id: r.currency_id } : {}),
      purchase_requisition_id: r.id, ...(r.company_id ? { company_id: r.company_id } : {}),
    }).db;
  }
  return next;
};

/** Line rules Odoo checks on save: a section or note has no product, a product line has one. */
const agreementGuard = (db, before, r) => {
  for (const l of r.line_ids ?? []) {
    if (isDisplayLine(l) && l.product_id) return 'A section or note line cannot have a product.';
    if (!isDisplayLine(l) && !l.product_id) return 'A product is required on purchase agreement lines.';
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
      // Set on the rows a confirmed blanket order creates; such a row prices only that agreement's orders.
      purchase_requisition_id: { type: 'many2one', relation: 'purchase.requisition', label: 'Agreement', readonly: true },
    },
    defaults: () => ({ min_qty: 0, price: 0, delay: 0, sequence: 10 }),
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
        uom_id: { type: 'many2one', relation: 'uom.uom', label: 'Unit', optional: 'show' },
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
    onWrite: (db, after) => syncSupplierInfo(db, after),
    protectDelete: (db, r) => (['draft', 'cancel'].includes(r.state) ? null : 'You can only delete draft or cancelled requisitions.'),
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
