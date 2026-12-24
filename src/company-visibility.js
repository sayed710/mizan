import { accountCompanyIds } from './models/account-company.js';

const record = (db, model, id) => (db?.records?.[model] ?? []).find((r) => r.id === id);
export const sharedCompanyValue = (id) => id == null || id === false || id === '';

// Configuration is shared even when older ORM versions stamped it with company 1.
// Accounting configuration belongs to its company; other configuration is readable across companies.
export const COMPANY_CONFIG = new Set(['account.tax', 'account.payment.term', 'account.fiscal.position', 'account.cash.rounding', 'account.analytic.account', 'mail.template']);
export const CONFIG_MODELS = new Set(['account.tax', 'uom.category', 'uom.uom', 'product.packaging', 'account.payment.term', 'account.fiscal.position', 'delivery.carrier', 'hr.payroll.structure', 'hr.payslip.input.type', 'product.public.category',
  'account.incoterm', 'account.account.tag', 'account.asset.model', 'account.cash.rounding', 'account.analytic.plan', 'account.analytic.account', 'account.payment.method', 'payment.method', 'res.country.group', 'res.partner.category', 'res.partner.industry', 'mail.activity.type', 'mail.template', 'sms.template', 'account.return.audit.cycle']);
// Mirrors the ORM's shared master data (see orm.js SHARED_MODELS): only these may have no company.
export const VISIBILITY_SHARED_MODELS = new Set(['res.bank', 'res.partner', 'res.partner.category', 'res.partner.industry', 'product', 'account.account', 'account.journal', 'res.currency', 'product.pricelist', 'discuss.channel',
  'mail.activity', 'hr.department', 'website.page', 'mailing.list', 'mailing.contact', 'lunch.product', 'room.room', 'appointment.type', 'ir.sequence', ...CONFIG_MODELS]);
/**
 * Records whose company is optional: an empty company shares the record with every company, a set one keeps it to that
 * company (Odoo's product_supplierinfo_comp_rule: company_id = False or one of the user's companies).
 */
export const OPTIONAL_COMPANY_MODELS = new Set(['product.supplierinfo', 'stock.storage.category', 'crm.team', 'loyalty.program', 'loyalty.card', 'sale.order.template']);
/** Group-wide reports hold every company's figures, so only users without a company limit may use them. */
export const GROUP_WIDE_MODELS = new Set(['consolidation.chart', 'consolidation.period']);

/**
 * Whether a user limited to the `companies` ids (null = every company) may see or change this record: companies by
 * their own id; shared master data without a company; anything else when its company (missing = company 1, as in the
 * ORM) is one of those companies. Pass `db` to also hide the contact record of a company the user may not use.
 */
export function visibleTo(companies, model, r, db = null) {
  if (!companies) return true;
  if (model === 'res.company') return companies.has(r?.id);
  if (model === 'account.report.snapshot') return companies.has(r?.company_id) && (Array.isArray(r?.options?.companyIds) ? r.options.companyIds : [r?.company_id]).every((id) => companies.has(id));
  if (GROUP_WIDE_MODELS.has(model)) return false;
  if (CONFIG_MODELS.has(model)) return !COMPANY_CONFIG.has(model) || sharedCompanyValue(r?.company_id) || companies.has(r?.company_id);
  if (model === 'res.partner' && db && r && (db.records['res.company'] ?? []).some((c) => c.partner_id === r.id && !companies.has(c.id))) return false;
  if (model === 'account.account') {
    const ids = accountCompanyIds(r);
    if (ids.length === 0) return VISIBILITY_SHARED_MODELS.has(model) || companies.has(1);
    return ids.some((id) => companies.has(id));
  }
  if (model === 'account.account.fiscal.rate') {
    const acc = db && r?.account_id ? record(db, 'account.account', r.account_id) : null;
    if (acc) return visibleTo(companies, 'account.account', acc, db);
    if (sharedCompanyValue(r?.company_id)) return true;
    return companies.has(r.company_id);
  }
  if (model === 'account.audit.account.status') {
    const audit = db && r?.audit_id ? record(db, 'account.return', r.audit_id) : null;
    return companies.has(audit ? (audit.company_id ?? 1) : (r?.company_id ?? 1));
  }
  if (sharedCompanyValue(r?.company_id)) return VISIBILITY_SHARED_MODELS.has(model) || OPTIONAL_COMPANY_MODELS.has(model) || companies.has(1);
  return companies.has(r.company_id);
}

/**
 * Whether a caller described by `ctx` may read `rec` of `model`: checks readable/allowed models,
 * uninstalled models, company visibility, and per-record ownership/app visibility
 * (`ir.exports` owner_login, follow-up `sms.campaign`/`sms.trace` for accounting users without `sms`).
 */
export function recordReadableBy(ctx, model, rec, db = null) {
  if (!rec) return false;
  const readable = ctx?.readable ?? ctx?.allowed ?? null;
  if (readable && !readable.has(model)) return false;
  if (ctx?.uninstalled?.has(model)) return false;
  if (ctx?.companies && !visibleTo(ctx.companies, model, rec, db)) return false;
  if (model === 'ir.exports' && ctx?.login && !ctx?.isAdmin && rec.owner_login !== ctx.login) return false;
  if (ctx?.apps && !ctx.isAdmin && !ctx.apps.includes('sms') && ctx.apps.includes('accounting')) {
    if (model === 'sms.campaign' && !rec.followup_sms) return false;
    if (model === 'sms.trace' && !record(db, 'sms.campaign', rec.campaign_id)?.followup_sms) return false;
  }
  return true;
}
