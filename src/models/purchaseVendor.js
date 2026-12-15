// Vendor purchase defaults on the partner (Odoo 20 purchase/models/res_partner.py) and the purchase order's
// reaction to a vendor change (purchase.order onchange_partner_id, _compute_currency_id, _compute_incoterm_id).
import { getActiveCompany, getPropertyCompany, read, write } from '../orm.js';
import { models as registry } from '../registry.js';
import { purchaseOrderControlModels } from './purchase-order-control.js';
import { purchaseReceiptModels } from './purchase-receipts.js';
import { companyFilter, currentCompany } from './company.js';
import { rateAt } from './currency.js';
import { today } from './common.js';

// Extends purchase-receipts.js (partner) and purchase-order-control.js (order).
const partnerBase = purchaseReceiptModels['res.partner'];
const purchaseBase = purchaseOrderControlModels['purchase.order'];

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
  // Archived orders are left out, as search() leaves them out of the Purchases button's list.
  return companyFilter(db, db.records['purchase.order'] ?? [], 'purchase.order').filter((po) => po.active !== false && family.has(po.partner_id)).length;
}

/**
 * The vendor's purchase currency in `companyId`. Odoo 20 declares `property_purchase_currency_id` company_dependent,
 * so each company keeps its own value: Mizan stores one `purchase_currency_lines` row per company (a row without a
 * company belongs to company 1, as everywhere in Mizan). No row means the company currency.
 */
export function vendorPurchaseCurrency(partner, companyId) {
  return (partner?.purchase_currency_lines ?? []).find((l) => (l.company_id ?? 1) === companyId)?.currency_id ?? null;
}

/**
 * The company a partner property is read and written for: the company the user works in (Odoo's env.company), which
 * is the caller's selected company on a REST call (withPropertyCompany), not the database's shared current company.
 */
const propertyCompany = (db) => getPropertyCompany() ?? (db ? currentCompany(db) : 1);

/** `lines` with `companyId`'s purchase currency set to `currencyId` (removed when empty). */
function setPurchaseCurrency(lines, companyId, currencyId) {
  const rest = (lines ?? []).filter((l) => (l.company_id ?? 1) !== companyId);
  return currencyId == null || currencyId === '' ? rest : [...rest, { company_id: companyId, currency_id: currencyId }];
}

/** Companies whose purchase currency differs between two versions of a partner. */
function changedCurrencyCompanies(before, after) {
  const ids = new Set([...(before?.purchase_currency_lines ?? []), ...(after?.purchase_currency_lines ?? [])].map((l) => l.company_id ?? 1));
  return [...ids].filter((id) => vendorPurchaseCurrency(before, id) !== vendorPurchaseCurrency(after, id));
}

/**
 * Odoo's res.partner.write: when the purchase currency is written, the vendor's pricelist rows take the new value,
 * an empty one included (the row then prices in the company currency). The legacy currency name is cleared with
 * it so it cannot bring the old currency back. The value is per company, and Odoo's record rules limit the rows
 * to the user's companies, so only rows of the company whose currency changed are written, and rows without a
 * company, which every company shares. A blanket order's row keeps the agreement's currency. Used by the ORM
 * write and by sync, so a synced partner change moves the rows even when the client did not send them; rows that
 * already match are left alone.
 */
export function propagatePurchaseCurrency(db, after, before) {
  const companies = changedCurrencyCompanies(before, after);
  if (!companies.length) return db;
  let next = db;
  for (const info of db.records['product.supplierinfo'] ?? []) {
    const companyId = info.company_id ?? companies[0];
    if (info.partner_id !== after.id || !companies.includes(companyId) || info.purchase_requisition_id) continue;
    const currencyId = vendorPurchaseCurrency(after, companyId);
    if ((info.currency_id ?? null) === currencyId && !info.currency) continue;
    next = write(next, 'product.supplierinfo', info.id, { currency_id: currencyId, ...(info.currency ? { currency: null } : {}) });
  }
  return next;
}

/** A write of the per-company field becomes a change of the current company's row; the field itself is never stored. */
function storePurchaseCurrency(db, vals, before = null) {
  if (!vals || !('property_purchase_currency_id' in vals)) return vals;
  const { property_purchase_currency_id: currencyId, ...rest } = vals;
  return { ...rest, purchase_currency_lines: setPurchaseCurrency(rest.purchase_currency_lines ?? before?.purchase_currency_lines, propertyCompany(db), currencyId ?? null) };
}

/** Whether the composed purchase order declares `field` (the order currency and buyer come from other modules). */
const orderDeclares = (field) => Boolean(registry['purchase.order']?.fields?.[field]);

/**
 * Order values that follow the vendor: its purchase currency (empty means the company currency), buyer,
 * incoterm and incoterm location. Odoo recomputes the currency on every vendor change and keeps the order's
 * buyer, incoterm and location when the vendor has none.
 */
export function vendorOrderDefaults(db, partnerId, companyId = propertyCompany(db)) {
  const partner = partnerId ? read(db, 'res.partner', partnerId) : null;
  return {
    // Resolved with the order's company, not the company the user is looking from.
    currency_id: vendorPurchaseCurrency(partner, companyId),
    ...(partner?.buyer_id ? { user_id: partner.buyer_id } : {}),
    ...(partner?.purchase_incoterm_id ? { incoterm_id: partner.purchase_incoterm_id } : {}),
    ...(partner?.purchase_incoterm_location ? { incoterm_location: partner.purchase_incoterm_location } : {}),
  };
}

const PRICE_FIELDS = ['price_unit', 'technical_price_unit'];

/**
 * A new order without a currency takes the vendor's (Odoo's stored compute). Its line prices were worked out in the
 * company currency (sales, reordering rules, approvals), so they are converted at the order date. Without a rate the
 * order stays in the company currency, so a missing rate never blocks the sale that procures.
 */
function inVendorCurrency(db, vals) {
  if (vals.currency_id !== undefined || !vals.partner_id) return vals;
  const companyId = vals.company_id ?? getActiveCompany() ?? 1;
  const currencyId = vendorPurchaseCurrency(read(db, 'res.partner', vals.partner_id), companyId);
  if (!currencyId) return vals;
  const priced = (vals.order_line ?? []).some((l) => PRICE_FIELDS.some((f) => Number(l[f])));
  if (!priced) return { ...vals, currency_id: currencyId };
  let rate;
  try { rate = rateAt(db, currencyId, vals.date_order || today(), companyId); } catch { return { ...vals, currency_id: null }; }
  const convertLine = (l) => ({ ...l, ...Object.fromEntries(PRICE_FIELDS.filter((f) => l[f] != null).map((f) => [f, Number(l[f]) * rate])) });
  return { ...vals, currency_id: currencyId, order_line: vals.order_line.map(convertLine) };
}
const CONFIRMED = ['purchase', 'done'];

const PURCHASE_GROUP = ['buyer_id', 'property_supplier_payment_term_id', 'property_purchase_currency_id',
  { field: 'purchase_incoterm_id', label: 'Incoterm' }, { field: 'purchase_incoterm_location', label: 'Incoterm Location' }, 'purchase_warn_msg'];

export const purchaseVendorModels = {
  'res.partner': {
    ...partnerBase,
    fields: {
      ...partnerBase.fields,
      // Company dependent (Odoo 20): shown and edited for the current company, stored in purchase_currency_lines only.
      // It is an editable projection, never persisted: always read from the company rows (so it cannot disagree with
      // order defaults) and turned into a row change on write; sync drops a submitted value. Changing it rewrites
      // vendor pricelist rows, so it is read-only for users who cannot edit those.
      property_purchase_currency_id: { type: 'many2one', relation: 'res.currency', label: 'Supplier Currency', help: 'This currency will be used for purchases from the current partner', optional: 'hide', writeRequires: 'product.supplierinfo', editable: true, compute: (r, db) => vendorPurchaseCurrency(r, propertyCompany(db)) },
      purchase_currency_lines: {
        type: 'one2many',
        label: 'Supplier Currency by Company',
        hidden: true,
        // Sync merges edits row by company: users changing different companies' values do not conflict.
        mergeKey: (line) => line?.company_id ?? 1,
        fields: {
          company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
          currency_id: { type: 'many2one', relation: 'res.currency', label: 'Supplier Currency' },
        },
      },
      buyer_id: { type: 'many2one', relation: 'hr.employee', label: 'Buyer', optional: 'hide' },
      purchase_incoterm_id: { type: 'many2one', relation: 'account.incoterm', label: 'Vendor Incoterm', domain: (r) => r.active !== false, help: 'International Commercial Terms are a series of predefined commercial terms used in international transactions.' },
      purchase_incoterm_location: { type: 'char', label: 'Vendor Incoterm Location' },
      // Scans every purchase order: evaluated only when a view reads it.
      purchase_order_count: { type: 'integer', label: 'Purchase Order Count', readonly: true, lazy: true, compute: (r, db) => purchaseOrderCount(db, r) },
    },
    prepareCreate: (db, vals) => {
      const prepared = partnerBase.prepareCreate?.(db, vals) ?? { db, vals };
      return { ...prepared, vals: storePurchaseCurrency(prepared.db, prepared.vals) };
    },
    prepareWrite: (db, vals, before) => {
      const prepared = partnerBase.prepareWrite?.(db, vals, before) ?? { db, vals };
      return { ...prepared, vals: storePurchaseCurrency(prepared.db, prepared.vals, before) };
    },
    // The supplier currency rewrites vendor pricelist rows (onWrite below), so only a user who may write those may
    // change it; every other partner edit stays open to them. Checked here, before any row is touched, with a clear
    // message instead of a late refusal of the whole save.
    guard: (db, before, after, ctx, vals) => partnerBase.guard?.(db, before, after, ctx, vals)
      ?? (ctx?.allowed && !ctx.allowed.has('product.supplierinfo') && changedCurrencyCompanies(before, after).length
        ? 'Only users who can edit vendor pricelists can change the Supplier Currency'
        : null),
    // Odoo's res.partner.write moves the vendor pricelist rows with the purchase currency (propagatePurchaseCurrency).
    onWrite: (db, after, before, vals) => propagatePurchaseCurrency(partnerBase.onWrite ? partnerBase.onWrite(db, after, before, vals) : db, after, before),
    form: {
      ...partnerBase.form,
      smart: [...(partnerBase.form.smart ?? []),
        { label: 'Purchases', app: 'purchase', model: 'purchase.order', field: 'partner_id', ids: (db, r) => partnerFamilyIds(db, r.id), target: 'purchase/rfq' }],
      tabs: (partnerBase.form.tabs ?? []).map((tab) => (tab.label !== 'Sales & Purchase' ? tab : {
        ...tab,
        groups: tab.groups.map((g) => (g?.title === 'Purchase' ? { ...g, fields: [...PURCHASE_GROUP, ...g.fields.filter((f) => !PURCHASE_GROUP.includes(f) && !PURCHASE_GROUP.some((p) => p.field === f))] } : g)),
      })),
    },
  },
  'purchase.order': {
    ...purchaseBase,
    // The confirmation date belongs to the server's state change, never to the submitted values: it is stamped
    // with this process's clock when the order enters a confirmed state (a create in that state included), kept as
    // stored on every other write, and a client cannot move it (sync calls this with the stored order as `before`).
    // An incoming value that is missing (a sync merge removes a field the client dropped) keeps the stored date too.
    finalizeWrite: (db, vals, before) => {
      const out = purchaseBase.finalizeWrite?.(db, vals, before) ?? vals;
      const state = 'state' in out ? out.state : before?.state;
      if (CONFIRMED.includes(state) && !CONFIRMED.includes(before?.state)) return { ...out, date_approve: new Date().toISOString() };
      if ((out.date_approve ?? null) === (before?.date_approve ?? null)) return out;
      return { ...out, date_approve: before?.date_approve ?? null };
    },
    // A create takes no confirmation date from its values either: createDefaults stamps it when the order is created
    // confirmed, and a draft has none (Odoo shows the field read-only and sets it only in button_approve).
    prepareCreate: (db, vals) => {
      const prepared = purchaseBase.prepareCreate?.(db, vals) ?? { db, vals };
      if (!prepared.vals) return prepared;
      const { date_approve: _ignored, ...rest } = prepared.vals;
      return { ...prepared, vals: inVendorCurrency(prepared.db ?? db, rest) };
    },
    // Only values the order declares are proposed: the currency and the buyer appear once the modules that
    // add `currency_id` and `user_id` to the order are composed before this one.
    onchange: (r, key, db) => ({
      ...purchaseBase.onchange?.(r, key, db),
      ...(key === 'partner_id' && db ? Object.fromEntries(Object.entries(vendorOrderDefaults(db, r.partner_id, r.company_id ?? propertyCompany(db))).filter(([field]) => orderDeclares(field))) : {}),
    }),
    // Orders created without the form (reordering rules, agreements, approvals) take the vendor's currency,
    // incoterm and location, as Odoo's stored computes do; explicit values in `vals` still win. The vendor's
    // buyer is left out on purpose: Odoo sets it in onchange_partner_id only, so a programmatic create keeps
    // the order's own buyer default.
    createDefaults: (db, vals) => {
      const base = purchaseBase.createDefaults?.(db, vals) ?? {};
      // Created already confirmed (the ORM's create runs no finalizeWrite): stamped like a confirmation.
      const approved = CONFIRMED.includes(vals?.state) ? { date_approve: new Date().toISOString() } : {};
      if (!vals?.partner_id) return { ...base, ...approved };
      const companyId = vals.company_id ?? base.company_id ?? getActiveCompany() ?? 1;
      const { user_id: _buyer, currency_id: _currency, ...vendor } = vendorOrderDefaults(db, vals.partner_id, companyId);
      return { ...base, ...approved, ...vendor };
    },
  },
};
