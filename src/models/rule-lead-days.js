// Lead days of the rules a need goes through (Odoo 20 stock.rule _get_lead_days with its purchase_stock and mrp
// overrides): the pull rules' delays, plus the vendor's lead time and the company's days to purchase for a buy rule,
// plus the bill of materials' manufacturing lead time and days to prepare for a manufacture rule.
import { read } from '../orm.js';
import { productBoms } from './orderpoint-route.js';

const PULLING = ['pull', 'pull_push'];
/** Odoo purchase_stock / mrp: a buy rule without a vendor, or a manufacture rule without a bill of materials, waits a year. */
export const NOT_FOUND_DELAY = 365;

const days = (v) => Number(v) || 0;

/** The bill of materials a manufacture rule makes a product with (Odoo _bom_find: a manufacturing one of the company, by sequence then id). */
export const manufactureBom = (db, product, companyId = null) => (product
  ? productBoms(db, product, companyId, { normal: true })
    .map((b, i) => ({ b, i })).sort((x, y) => Number(x.b.sequence ?? 0) - Number(y.b.sequence ?? 0) || Number(x.b.id ?? 0) - Number(y.b.id ?? 0) || x.i - y.i)[0]?.b ?? null
  : null);

/**
 * Odoo stock.rule _get_lead_days for `rules` (the rules a need of `product` goes through, e.g. a reordering rule's
 * rule_ids). `values`:
 * - `vendor`: for a buy rule, { delay } of the vendor line ordered from, or null when there is no vendor at all
 *   (Odoo values['supplierinfo'], else product._select_seller); Mizan's own product vendor counts as a vendor without
 *   a lead time;
 * - `bom`: for a manufacture rule, the bill of materials (default: manufactureBom);
 * - `daysToOrder`: Odoo values['days_to_order'] (a reordering rule passes its own, 0 when it manufactures); when left
 *   out a manufacture rule adds the bill of materials' days to prepare;
 * - `companyId`: the company whose days to purchase a buy rule adds (default: the rule's).
 * Returns { total, pull, purchase, daysToPurchase, manufacture, daysToPrepare, notFound } in days (the horizon is not
 * in it: the callers add the company's), with `noVendor` / `noBom` saying which of Odoo's "No Vendor Found" / "No BoM
 * Found" delays `notFound` holds.
 */
export function ruleLeadDays(db, rules, product, values = {}) {
  const out = { total: 0, pull: 0, purchase: 0, daysToPurchase: 0, manufacture: 0, daysToPrepare: 0, notFound: 0, noVendor: false, noBom: false };
  for (const r of rules ?? []) if (PULLING.includes(r.action) && days(r.delay)) out.pull += days(r.delay);
  out.total = out.pull;
  const buy = (rules ?? []).find((r) => r.action === 'buy');
  if (buy) {
    if (!values.vendor) {
      out.noVendor = true;
      out.notFound += NOT_FOUND_DELAY;
      out.total += NOT_FOUND_DELAY;
      return out;
    }
    out.purchase = days(values.vendor.delay);
    const company = read(db, 'res.company', values.companyId ?? buy.company_id ?? 1);
    out.daysToPurchase = days(company?.days_to_purchase);
    out.total += out.purchase + out.daysToPurchase;
    return out;
  }
  const make = (rules ?? []).find((r) => r.action === 'manufacture');
  if (make) {
    const bom = 'bom' in values ? values.bom : manufactureBom(db, product, values.companyId ?? make.company_id ?? null);
    if (!bom) {
      out.noBom = true;
      out.notFound += NOT_FOUND_DELAY;
      out.total += NOT_FOUND_DELAY;
    }
    out.manufacture = days(bom?.produce_delay);
    out.daysToPrepare = 'daysToOrder' in values ? days(values.daysToOrder) : days(bom?.days_to_prepare_mo);
    out.total += out.manufacture + out.daysToPrepare;
  }
  return out;
}
