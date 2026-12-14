// Vendor purchase defaults on the partner (Odoo 20 purchase/models/res_partner.py) and the purchase order's
// reaction to a vendor change (purchase.order onchange_partner_id, _compute_currency_id, _compute_incoterm_id).
import { read, write } from '../orm.js';
import { models as registry } from '../registry.js';
import { billControlModels } from './billcontrol.js';
import { countryGroupModels } from './countrygroup.js';
import { companyFilter } from './company.js';

const partnerBase = countryGroupModels['res.partner'];
const purchaseBase = billControlModels['purchase.order'];

/** The partner and every contact below it, archived ones included (Odoo's `child_of` with active_test=False). */
export function partnerFamilyIds(db, partnerId) {
  const children = new Map();
  for (const p of db.records['res.partner'] ?? []) {
    if (p.parent_id == null) continue;
    if (!children.has(p.parent_id)) children.set(p.parent_id, []);
    children.get(p.parent_id).push(p.id);
  }
  const out = [];
  const seen = new Set();
  const stack = [partnerId];
  while (stack.length) {
    const id = stack.pop();
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    stack.push(...(children.get(id) ?? []));
  }
  return out;
}

/**
 * Purchase orders of the partner and its contacts (Odoo `purchase_order_count`), in the selected companies only:
 * the same company filter as the Purchases smart button and its list.
 */
export function purchaseOrderCount(db, partner) {
  if (!partner?.id) return 0;
  const family = new Set(partnerFamilyIds(db, partner.id));
  return companyFilter(db, db.records['purchase.order'] ?? [], 'purchase.order').filter((po) => family.has(po.partner_id)).length;
}

/** Whether the composed purchase order declares `field` (the order currency and buyer come from other modules). */
const orderDeclares = (field) => Boolean(registry['purchase.order']?.fields?.[field]);

/**
 * Order values that follow the vendor: its purchase currency (empty means the company currency), buyer,
 * incoterm and incoterm location. Odoo recomputes the currency on every vendor change and keeps the order's
 * buyer, incoterm and location when the vendor has none.
 */
export function vendorOrderDefaults(db, partnerId) {
  const partner = partnerId ? read(db, 'res.partner', partnerId) : null;
  return {
    currency_id: partner?.property_purchase_currency_id ?? null,
    ...(partner?.buyer_id ? { user_id: partner.buyer_id } : {}),
    ...(partner?.purchase_incoterm_id ? { incoterm_id: partner.purchase_incoterm_id } : {}),
    ...(partner?.purchase_incoterm_location ? { incoterm_location: partner.purchase_incoterm_location } : {}),
  };
}

const CONFIRMED = ['purchase', 'done'];

const PURCHASE_GROUP = ['buyer_id', 'property_supplier_payment_term_id', 'property_purchase_currency_id',
  { field: 'purchase_incoterm_id', label: 'Incoterm' }, { field: 'purchase_incoterm_location', label: 'Incoterm Location' }, 'purchase_warn_msg'];

export const purchaseVendorModels = {
  'res.partner': {
    ...partnerBase,
    fields: {
      ...partnerBase.fields,
      property_purchase_currency_id: { type: 'many2one', relation: 'res.currency', label: 'Supplier Currency', help: 'This currency will be used for purchases from the current partner', optional: 'hide' },
      buyer_id: { type: 'many2one', relation: 'hr.employee', label: 'Buyer', optional: 'hide' },
      purchase_incoterm_id: { type: 'many2one', relation: 'account.incoterm', label: 'Vendor Incoterm', domain: (r) => r.active !== false, help: 'International Commercial Terms are a series of predefined commercial terms used in international transactions.' },
      purchase_incoterm_location: { type: 'char', label: 'Vendor Incoterm Location' },
      // Scans every purchase order: evaluated only when a view reads it.
      purchase_order_count: { type: 'integer', label: 'Purchase Order Count', readonly: true, lazy: true, compute: (r, db) => purchaseOrderCount(db, r) },
    },
    // Odoo's res.partner.write: when the purchase currency is written, every pricelist row of the vendor takes the
    // new value, an empty one included (the row then prices in the company currency). The legacy currency name is
    // cleared with it so it cannot bring the old currency back. As in Odoo, the rows are written with the caller's
    // own rights (no sudo): a user who may edit partners but not vendor pricelists cannot change this field, while
    // their other partner edits are unaffected. The value is one per partner: Odoo's is company dependent, and
    // Mizan stores partner properties once for all companies.
    onWrite: (db, after, before, vals) => {
      let next = partnerBase.onWrite ? partnerBase.onWrite(db, after, before, vals) : db;
      if (!vals || !('property_purchase_currency_id' in vals)) return next;
      const currencyId = vals.property_purchase_currency_id ?? null;
      if (currencyId === (before?.property_purchase_currency_id ?? null)) return next;
      for (const info of next.records['product.supplierinfo'] ?? []) {
        if (info.partner_id !== after.id || ((info.currency_id ?? null) === currencyId && !info.currency)) continue;
        next = write(next, 'product.supplierinfo', info.id, { currency_id: currencyId, ...(info.currency ? { currency: null } : {}) });
      }
      return next;
    },
    form: {
      ...partnerBase.form,
      smart: [...(partnerBase.form.smart ?? []),
        { label: 'Purchases', app: 'purchase', model: 'purchase.order', field: 'partner_id', ids: (db, r) => partnerFamilyIds(db, r.id), target: 'purchase/rfq' }],
      tabs: (partnerBase.form.tabs ?? []).map((tab) => (tab.label !== 'Sales & Purchase' ? tab : {
        ...tab,
        groups: tab.groups.map((g) => (g?.title === 'Purchase' ? { ...g, fields: PURCHASE_GROUP } : g)),
      })),
    },
  },
  'purchase.order': {
    ...purchaseBase,
    fields: {
      ...purchaseBase.fields,
      // Odoo's button_approve stamps the confirmation date that Purchase Analysis measures (Days to Confirm).
      date_approve: { type: 'datetime', label: 'Order Date', readonly: true, copy: false },
    },
    onWrite: (db, after, before, vals) => {
      let next = purchaseBase.onWrite?.(db, after, before, vals) ?? db;
      if (CONFIRMED.includes(after.state) && !CONFIRMED.includes(before?.state) && !after.date_approve) {
        next = write(next, 'purchase.order', after.id, { date_approve: new Date().toISOString() });
      }
      return next;
    },
    // Only values the order declares are proposed: the currency and the buyer appear once the modules that
    // add `currency_id` and `user_id` to the order are composed before this one.
    onchange: (r, key, db) => ({
      ...purchaseBase.onchange?.(r, key, db),
      ...(key === 'partner_id' && db ? Object.fromEntries(Object.entries(vendorOrderDefaults(db, r.partner_id)).filter(([field]) => orderDeclares(field))) : {}),
    }),
    // Orders created without the form (reordering rules, agreements, approvals) take the vendor's currency,
    // incoterm and location, as Odoo's stored computes do; explicit values in `vals` still win. The vendor's
    // buyer is left out on purpose: Odoo sets it in onchange_partner_id only, so a programmatic create keeps
    // the order's own buyer default.
    createDefaults: (db, vals) => {
      const base = purchaseBase.createDefaults?.(db, vals) ?? {};
      if (!vals?.partner_id) return base;
      const { user_id: _buyer, currency_id: currencyId, ...vendor } = vendorOrderDefaults(db, vals.partner_id);
      return { ...base, ...vendor, ...(orderDeclares('currency_id') && currencyId ? { currency_id: currencyId } : {}) };
    },
  },
};
