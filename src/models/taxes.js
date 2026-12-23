// Taxes (percent/fixed, price-included, cash basis) and fiscal positions that remap taxes and accounts per partner.
import { accountInCompany } from './account-company.js';
import { getActiveCompany, nextSequence, read, search } from '../orm.js';
import { allocateCents, roundCurrency } from '../money.js';

import { cashBasisEnabled } from './cash-basis-setting.js';
import { configuredAccount } from './configured-account.js';
import { countryIdFor, countryReferenceError, stateIdFor } from './country.js';
import { uaeTaxCategory } from './uaeTaxes.js';

/** Whether a cash-basis release move pre-dates separate tax_grid_base lines. */
export const isLegacyCashBasisRelease = (move) => Boolean(move && !move.cash_basis_base_grid && !(move.line_ids ?? []).some((l) => l.tax_grid_base));

/** Whether a journal item is a non-zero tax's base-grid line (excluded from tax totals because its tax line carries the base). */
export const isNonZeroBaseGridLine = (line) => Boolean(line?.tax_grid_base && !line.tax_zero);

/** Cash basis uses the originating tax's explicit transition setting. */
export function cashBasisTransitionAccount(db, taxId, company, { allowArchived = false } = {}) {
  const tax = read(db, 'account.tax', taxId);
  if (tax?.company_id && tax.company_id !== (company ?? 1)) throw new Error('The cash basis tax belongs to another company');
  return configuredAccount(db, tax?.cash_basis_transition_account_id, company, 'cash basis transition', tax?.name ?? 'the tax', { allowArchived });
}

/** Whether a posted document booked this tax on payment: its invoice lines keep the tax snapshot used at posting. */
export const postedCashBasis = (move, taxId) => taxId != null && (move?.invoice_line_ids ?? [])
  .some((line) => (line.tax_breakdown ?? []).some((tax) => tax.tax_id === taxId && tax.tax_cash_basis) || (line.tax_id === taxId && line.tax_cash_basis));

export function cashBasisTransitionAccounts(db, company) {
  // Only configured taxes can have booked a transition line; an incomplete tax must not block reports and locks.
  return search(db, 'account.tax').filter((tax) => tax.tax_exigibility === 'on_payment' && tax.cash_basis_transition_account_id && (!company || !tax.company_id || tax.company_id === company))
    .map((tax) => cashBasisTransitionAccount(db, tax.id, company ?? tax.company_id, { allowArchived: true }));
}

/** Repartition lines of a tax or line snapshot for the requested side ('invoice' or 'refund'). */
export function taxRepartitionLines(tax, side = 'invoice') {
  if (!tax) return [];
  const isRefund = side === 'refund' || ['out_refund', 'in_refund'].includes(side);
  const key = isRefund ? 'refund_repartition_line_ids' : 'invoice_repartition_line_ids';
  return tax[key] ?? [];
}

/** The applicable repartition line for a tax or line snapshot (defaults to the tax row on invoice side). */
/** Net share of a tax amount posted by its tax rows on one side (sum of factors / 100; 1 without explicit rows). */
export function taxRowsFactor(tax, side = 'invoice') {
  const rows = taxRepartitionLines(tax, side).filter((row) => row.repartition_type === 'tax');
  return rows.length ? rows.reduce((sum, row) => sum + (Number(row.factor_percent) || 0), 0) / 100 : 1;
}

export function taxRepartitionLine(tax, side = 'invoice', type = 'tax') {
  if (!tax) return null;
  if (tax.repartition_type) return tax;
  if (side === 'base' || side === 'tax') {
    type = side;
    side = 'invoice';
  } else if (typeof side === 'object' && side !== null) {
    type = side.type ?? 'tax';
    side = side.side ?? 'invoice';
  }
  return taxRepartitionLines(tax, side).find((l) => l.repartition_type === type) ?? null;
}

/** Base repartition tags for a tax or line snapshot on the requested side. */
export function taxBaseTags(tax, side = 'invoice', fallback = null) {
  const row = taxRepartitionLine(tax, side, 'base') ?? (fallback ? taxRepartitionLine(fallback, side, 'base') : null);
  return row?.tag_ids ?? [];
}

/** Whether an account is an income or expense account (tax booked there is a cost or revenue, not VAT due or recoverable). */
export function isProfitLossAccount(db, accountId) {
  const type = db && accountId ? read(db, 'account.account', accountId)?.account_type ?? '' : '';
  return type.startsWith('income') || type.startsWith('expense');
}

/** Explicit default for `use_in_tax_closing` on a repartition row: true for tax rows unless the account is income or expense; false for base rows. */
export function defaultUseInTaxClosing(db, line, fallbackAccountId = null) {
  if (line?.repartition_type !== 'tax') return false;
  return !isProfitLossAccount(db, line.account_id ?? fallbackAccountId);
}

/** Ensure a repartition row stores an explicit boolean `use_in_tax_closing`. */
export function withRepartitionUseInTaxClosing(db, line, fallbackAccountId = null) {
  if (!line || typeof line !== 'object') return line;
  const value = line.repartition_type === 'base'
    ? false
    : (line.use_in_tax_closing != null ? Boolean(line.use_in_tax_closing) : defaultUseInTaxClosing(db, line, fallbackAccountId));
  return line.use_in_tax_closing === value ? line : { ...line, use_in_tax_closing: value };
}

/** Default 1 base row and 1 100% tax row per side. */
export const defaultTaxRepartitionLines = (accountId = null, tagIds = [], baseTagIds = null, db = null) => {
  const baseTags = baseTagIds ? [...baseTagIds] : [...tagIds];
  const taxTags = [...tagIds];
  const taxClosing = db ? defaultUseInTaxClosing(db, { repartition_type: 'tax', account_id: accountId ?? null }) : undefined;
  return {
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: baseTags, use_in_tax_closing: false },
      { repartition_type: 'tax', factor_percent: 100, account_id: accountId ?? null, tag_ids: taxTags, ...(taxClosing !== undefined ? { use_in_tax_closing: taxClosing } : {}) },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100, account_id: null, tag_ids: baseTags, use_in_tax_closing: false },
      { repartition_type: 'tax', factor_percent: 100, account_id: accountId ?? null, tag_ids: taxTags, ...(taxClosing !== undefined ? { use_in_tax_closing: taxClosing } : {}) },
    ],
  };
};

/** Effective price-included flag of a tax: explicit override when set, else its company's account_price_include. */
export function taxPriceInclude(db, tax, companyId = null) {
  if (!tax) return false;
  if (tax.price_include_override === 'tax_included') return true;
  if (tax.price_include_override === 'tax_excluded') return false;
  if (db) {
    const compId = tax.company_id ?? companyId ?? db.settings?.current_company_id ?? 1;
    const company = read(db, 'res.company', compId);
    if (company?.account_price_include) return company.account_price_include === 'tax_included';
    return false;
  }
  return Boolean(tax.price_include);
}

/** Canonical helper normalizing boolean-like or legacy price include inputs into a valid price_include_override. */
export function normalizePriceIncludeOverride(overrideVal, legacyVal) {
  if (overrideVal !== undefined) {
    if (overrideVal === '' || overrideVal === null) return null;
    if (overrideVal === true || overrideVal === 'tax_included') return 'tax_included';
    if (overrideVal === false || overrideVal === 'tax_excluded') return 'tax_excluded';
    if (typeof overrideVal === 'string') {
      const s = overrideVal.trim().toLowerCase();
      if (['true', 'yes', '1', 'tax_included', 'tax included'].includes(s)) return 'tax_included';
      if (['false', 'no', '0', 'tax_excluded', 'tax excluded'].includes(s)) return 'tax_excluded';
    }
    return overrideVal;
  }
  if (legacyVal !== undefined) {
    if (legacyVal === true || legacyVal === 1) return 'tax_included';
    if (legacyVal === false || legacyVal === 0) return 'tax_excluded';
    if (typeof legacyVal === 'string') {
      const s = legacyVal.trim().toLowerCase();
      if (['true', 'yes', '1', 't'].includes(s)) return 'tax_included';
      if (['false', 'no', '0', 'f'].includes(s)) return 'tax_excluded';
    }
    return legacyVal ? 'tax_included' : 'tax_excluded';
  }
  return undefined;
}

/** What an order/invoice line keeps of its tax, so totals never need the db. */
export const taxSnapshot = (tax, db = null, fpId = null, companyId = null) => {
  if (!tax) return { tax_id: null, tax: 0, tax_type: 'percent', tax_include: false, tax_cash_basis: false, tax_name: '', invoice_repartition_line_ids: [], refund_repartition_line_ids: [] };
  const invRepart = (tax.invoice_repartition_line_ids ?? []).map((l) => ({ ...l, tag_ids: [...(l.tag_ids ?? [])] }));
  const refRepart = (tax.refund_repartition_line_ids ?? []).map((l) => ({ ...l, tag_ids: [...(l.tag_ids ?? [])] }));
  const invoiceLabel = String(tax.invoice_label ?? '').trim();
  const base = {
    tax_id: tax.id,
    tax: Number(tax.amount) || 0,
    tax_type: tax.amount_type || 'percent',
    tax_include: taxPriceInclude(db, tax, companyId),
    tax_cash_basis: tax.tax_exigibility === 'on_payment',
    tax_name: tax.name,
    ...(tax.is_withholding_tax ? { tax_is_withholding: true } : {}),
    ...(tax.invoice_legal_notes ? { invoice_legal_notes: tax.invoice_legal_notes } : {}),
    invoice_repartition_line_ids: invRepart,
    refund_repartition_line_ids: refRepart,
    ...(invoiceLabel ? { tax_invoice_label: invoiceLabel } : {}),
    ...(tax.uae_tax_category ? { tax_uae_category: tax.uae_tax_category } : {}),
    ...(tax.tax_exemption_reason_code ? { tax_exemption_reason_code: tax.tax_exemption_reason_code } : {}),
    ...(tax.eta_tax_type ? { tax_eta_type: tax.eta_tax_type } : {}),
    ...(tax.eta_sub_type ? { tax_eta_subtype: tax.eta_sub_type } : {}),
    ...(tax.tax_group_id != null ? { tax_group_id: tax.tax_group_id } : {}),
    ...(tax.include_base_amount ? { tax_include_base_amount: true } : {}),
    ...(tax.is_base_affected === false ? { tax_is_base_affected: false } : {}),
    ...(tax.sequence != null && Number(tax.sequence) !== 1 ? { tax_sequence: Number(tax.sequence) } : {}),
  };
  if (tax.amount_type === 'group') {
    const children = db
      ? expandTaxIdsWithGroup(db, [tax.id], fpId)
      : Array.isArray(tax.children_taxes) ? tax.children_taxes.map((c) => ({ tax: c, group_tax_id: tax.id })) : [];
    return {
      ...base,
      tax_breakdown: children.map(({ tax: c, group_tax_id }) => ({
        ...taxSnapshot(c, db, null, companyId),
        ...(group_tax_id ? { group_tax_id } : {}),
      })),
    };
  }
  return base;
};

/** ETA codes only matter for taxes of Egyptian companies (Egypt chart or Egypt VAT return). */
const notEgyptTax = (r, db) => {
  const company = db ? read(db, 'res.company', r?.company_id ?? db.settings?.current_company_id ?? 1) : null;
  return !(company?.chart_template === 'eg' || company?.tax_return_template === 'eg_vat');
};

/** Replace all snapshot fields when merging a newly selected tax into a line. */
export const replaceTaxSnapshot = (snapshot) => ({ tax_breakdown: [], tax_include_base_amount: false, tax_is_base_affected: true, tax_is_withholding: false, tax_sequence: 1, tax_invoice_label: '', tax_uae_category: '', tax_eta_type: '', tax_eta_subtype: '', invoice_legal_notes: '', tax_group_id: null, invoice_repartition_line_ids: [], refund_repartition_line_ids: [], ...snapshot });

/** Distinct legal notes captured on taxable invoice lines and their tax components. */
export function invoiceTaxLegalNotes(lines) {
  const notes = new Set();
  const collect = (snapshot) => {
    const note = String(snapshot?.invoice_legal_notes ?? '').trim();
    if (note) notes.add(note);
    for (const child of snapshot?.tax_breakdown ?? []) collect(child);
  };
  for (const line of lines ?? []) if (!isSectionOrNote(line)) collect(line);
  return [...notes];
}

/** All tax IDs carried by a line (scalar tax_id, multi tax_ids, and tax_breakdown). */
export function lineTaxIds(line) {
  if (!line) return [];
  const ids = new Set();
  if (line.tax_id != null && line.tax_id !== '') ids.add(Number(line.tax_id));
  if (Array.isArray(line.tax_ids)) {
    for (const id of line.tax_ids) {
      if (id != null && id !== '') ids.add(Number(id));
    }
  }
  if (Array.isArray(line.tax_breakdown)) {
    for (const b of line.tax_breakdown) {
      const id = b?.tax_id;
      if (id != null && id !== '') ids.add(Number(id));
    }
  }
  return [...ids].filter((id) => Number.isInteger(id) && id > 0);
}

/** Whether two lines carry the exact same set of tax IDs. */
export function sameTaxIds(a, b) {
  const idsA = lineTaxIds(a);
  const idsB = lineTaxIds(b);
  if (idsA.length !== idsB.length) return false;
  const setA = new Set(idsA);
  return idsB.every((id) => setA.has(id));
}

/** Whether a tax replacement rule on `tax` maps `taxId` under `fpId`. */
function taxReplaces(tax, fpId, taxId) {
  const mappings = tax.fiscal_position_mapping_ids ?? [];
  // Both editors on the form take effect: per-position rows, and the Fiscal Position x Replaces pair.
  if (mappings.some((m) => m.fiscal_position_id === fpId && (m.original_tax_ids ?? []).includes(taxId))) {
    return true;
  }
  return (tax.fiscal_position_ids ?? []).includes(fpId) && (tax.original_tax_ids ?? []).includes(taxId);
}

/** The taxes a fiscal position substitutes for `taxId` (a list of mapped tax IDs; `[taxId]` when unmapped/kept; `[]` when dropped). */
export function mapTax(db, fpId, taxId) {
  if (!taxId) return [];
  if (!fpId || !db) return [taxId];
  const fp = read(db, 'account.fiscal.position', fpId);
  if ((fp?.excluded_tax_ids ?? []).includes(taxId)) return [];
  const replacements = search(db, 'account.tax')
    .filter((t) => taxReplaces(t, fpId, taxId))
    .sort((a, b) => (Number(a.sequence ?? 1) - Number(b.sequence ?? 1)) || ((a.id ?? 0) - (b.id ?? 0)));
  if (replacements.length) return [...new Set(replacements.map((t) => t.id))];
  const src = read(db, 'account.tax', taxId);
  const fps = src?.fiscal_position_ids ?? [];
  return !fps.length || fps.includes(fpId) ? [taxId] : [];
}

export function mapAccount(db, fpId, accountId) {
  const rule = (read(db, 'account.fiscal.position', fpId)?.account_ids ?? []).find((m) => m.account_src_id === accountId);
  return rule?.account_dest_id ?? accountId;
}

/** Expand tax IDs (including group taxes and fiscal position mappings) into `{ tax, group_tax_id }` entries in evaluation order. */
export function expandTaxIdsWithGroup(db, taxIds = [], fpId = null) {
  if (!db) return [];
  const seen = new Set();
  const flatten = (ids, map = Boolean(fpId), parentGroupId = null) => {
    const recs = ids
      .filter(Boolean)
      .flatMap((id) => {
        const mapped = map && fpId ? mapTax(db, fpId, id) : [id];
        const remapped = mapped.length !== 1 || mapped[0] !== id;
        return mapped.map((mId) => ({ tax: read(db, 'account.tax', mId), remapped }));
      })
      .filter((x) => x.tax)
      .sort((a, b) => (Number(a.tax.sequence ?? 1) - Number(b.tax.sequence ?? 1)) || ((a.tax.id ?? 0) - (b.tax.id ?? 0)));
    const out = [];
    for (const { tax: t, remapped } of recs) {
      if (t.amount_type === 'group') {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        out.push(...flatten(t.children_tax_ids ?? [], map && !remapped, parentGroupId ?? t.id));
      } else {
        out.push({ tax: t, group_tax_id: parentGroupId });
      }
    }
    return out;
  };
  return flatten(taxIds);
}

/** Snapshots of the component taxes behind `ids`; children of a group tax carry that group in `group_tax_id`. */
export function taxBreakdown(db, ids = [], fpId = null, companyId = null) {
  return expandTaxIdsWithGroup(db, ids, fpId).map(({ tax, group_tax_id }) => ({
    ...taxSnapshot(tax, db, null, companyId),
    ...(group_tax_id ? { group_tax_id } : {}),
  }));
}

/** Expand tax IDs (including group taxes and fiscal position mappings) into flat sorted component tax records at selection time. */
export function expandTaxIds(db, taxIds = [], fpId = null) {
  return expandTaxIdsWithGroup(db, taxIds, fpId).map((entry) => entry.tax);
}

/** Resolve the sequence of component tax descriptors strictly from the line's stored tax snapshot (never reading account.tax from db). */
export function resolveLineTaxes(l) {
  if (!l || isSectionOrNote(l)) return [];
  if (Array.isArray(l.tax_breakdown) && l.tax_breakdown.length) {
    return [...l.tax_breakdown].sort((a, b) => (Number(a.tax_sequence ?? 1) - Number(b.tax_sequence ?? 1)) || ((a.tax_id ?? 0) - (b.tax_id ?? 0)));
  }
  if (l.tax_id || l.tax_name || (Number(l.tax) || 0) !== 0 || l.tax_cash_basis || l.tax_is_withholding || l.invoice_repartition_line_ids?.length || l.refund_repartition_line_ids?.length) {
    return [{
      tax_id: l.tax_id ?? null,
      ...(l.group_tax_id != null ? { group_tax_id: l.group_tax_id } : {}),
      tax: Number(l.tax) || 0,
      tax_type: l.tax_type || 'percent',
      tax_include: !!l.tax_include,
      tax_cash_basis: !!l.tax_cash_basis,
      tax_is_withholding: !!l.tax_is_withholding,
      tax_name: l.tax_name || '',
      ...(l.tax_invoice_label ? { tax_invoice_label: l.tax_invoice_label } : {}),
      ...(l.tax_uae_category ? { tax_uae_category: l.tax_uae_category } : {}),
      ...(l.tax_eta_type ? { tax_eta_type: l.tax_eta_type } : {}),
      ...(l.tax_eta_subtype ? { tax_eta_subtype: l.tax_eta_subtype } : {}),
      ...(l.tax_group_id != null ? { tax_group_id: l.tax_group_id } : {}),
      tax_include_base_amount: !!l.tax_include_base_amount,
      tax_is_base_affected: l.tax_is_base_affected !== false,
      tax_sequence: Number(l.tax_sequence ?? 1),
      invoice_repartition_line_ids: [...(l.invoice_repartition_line_ids ?? [])],
      refund_repartition_line_ids: [...(l.refund_repartition_line_ids ?? [])],
    }];
  }
  return [];
}

/** Validate tax ownership, including mapped and grouped taxes. */
export function validateTaxCompany(db, ids, companyId, fpId = null) {
  if (!companyId) return;
  const seen = new Set();
  const visit = (id, map = true) => {
    if (!id || seen.has(`${id}:${map}`)) return;
    seen.add(`${id}:${map}`);
    const tax = read(db, 'account.tax', id);
    if (!tax) throw new Error('Selected tax does not exist');
    if (tax.company_id && tax.company_id !== companyId) throw new Error('Tax belongs to another company');
    const mapped = map && fpId ? mapTax(db, fpId, id) : [id];
    if (mapped.length !== 1 || mapped[0] !== id) {
      for (const m of mapped) visit(m, false);
      return;
    }
    for (const child of tax.children_tax_ids ?? []) visit(child, map);
  };
  for (const id of ids) visit(id);
}

/** Fiscal position for a partner: its own one, else the first auto-applied position for its country and zip range, falling back to one with no country. */
export function fiscalPositionFor(db, partnerId, companyId = null) {
  const p = read(db, 'res.partner', partnerId);
  if (!p) return null;
  if (p.property_account_position_id) {
    const position = read(db, 'account.fiscal.position', p.property_account_position_id);
    if (!companyId || !position?.company_id || position.company_id === companyId) return p.property_account_position_id;
  }
  return autoFiscalPosition(db, p, companyId);
}

/**
 * The auto-applied fiscal position for an address ({ country, state, zip, vat }): matches country, country group,
 * federal states, and zip range, preferring the most specific match (country + state + zip > country + state >
 * country + zip > country > country group > fallback), then sequence. Also used for website visitors without a partner.
 */
export function autoFiscalPosition(db, address, companyId = null) {
  const p = address ?? {};
  const country = countryIdFor(db, p.country_id || p.country);
  const state = stateIdFor(db, p.state_id || p.state, country);
  const pZip = String(p.zip ?? '').trim();
  const isNumericZip = (s) => /^\d+$/.test(s);
  const zipMatches = (fp) => {
    const from = String(fp.zip_from ?? '').trim();
    const to = String(fp.zip_to ?? '').trim();
    if (!from && !to) return true;
    if (!pZip) return false;
    if (isNumericZip(pZip) && (!from || isNumericZip(from)) && (!to || isNumericZip(to))) {
      const width = Math.max(pZip.length, from.length, to.length);
      const pad = (s) => s.padStart(width, '0');
      return (!from || pad(pZip) >= pad(from)) && (!to || pad(pZip) <= pad(to));
    }
    return (!from || pZip >= from) && (!to || pZip <= to);
  };
  const hasZip = (fp) => Boolean(String(fp.zip_from ?? '').trim() || String(fp.zip_to ?? '').trim());
  const fpCountryFor = (fp) => fp.country_id || countryIdFor(db, fp.country);
  const fpStates = (fp, fpCountry = fpCountryFor(fp)) => (fp.state_ids ?? []).map((id) => stateIdFor(db, id, fpCountry)).filter(Boolean);
  const matchesCountryGroup = (groupId) => {
    const group = groupId ? read(db, 'res.country.group', groupId) : null;
    if (!group || group.active === false || !country) return false;
    return (group.country_ids ?? []).some((value) => countryIdFor(db, value) === country);
  };
  const matchesPosition = (fp) => {
    if (companyId && fp.company_id && fp.company_id !== companyId) return false;
    if (!fp.auto_apply) return false;
    if (fp.unresolved_targeting) return false;
    if (fp.vat_required && !String(p.vat ?? '').trim()) return false;
    if (!zipMatches(fp)) return false;
    const fpCountry = fpCountryFor(fp);
    if (fpCountry) {
      if (fpCountry !== country) return false;
    } else if (fp.country) {
      const pNorm = typeof p.country === 'string' ? p.country.trim().toLowerCase() : '';
      const fpNorm = typeof fp.country === 'string' ? fp.country.trim().toLowerCase() : '';
      if (!fpNorm || fpNorm !== pNorm) return false;
    }
    if (fp.country_group_id && !matchesCountryGroup(fp.country_group_id)) return false;
    const states = fpStates(fp, fpCountry);
    if ((fp.state_ids ?? []).length) {
      if (!state || !states.includes(state)) return false;
    } else if (fp.states) {
      const rawStates = Array.isArray(fp.states) ? fp.states : [fp.states];
      if (rawStates.length) {
        const pStateNorm = typeof p.state === 'string' ? p.state.trim().toLowerCase() : '';
        const matchesLegacy = rawStates.some((s) => typeof s === 'string' && s.trim().toLowerCase() === pStateNorm);
        if (!pStateNorm || !matchesLegacy) return false;
      }
    }
    return true;
  };
  const specificity = (fp) => {
    const fpCountry = fpCountryFor(fp);
    return [
      Number(Boolean(fpCountry)),
      Number(Boolean(fp.country_group_id)),
      Number(fpStates(fp, fpCountry).length > 0),
      Number(hasZip(fp)),
    ];
  };
  const bySpecificityThenSeq = (a, b) => {
    const sa = specificity(a);
    const sb = specificity(b);
    for (let i = 0; i < sa.length; i++) {
      if (sb[i] !== sa[i]) return sb[i] - sa[i];
    }
    return (Number(a.sequence ?? 10) - Number(b.sequence ?? 10)) || (a.id - b.id);
  };
  const matches = search(db, 'account.fiscal.position').filter(matchesPosition);
  matches.sort(bySpecificityThenSeq);
  return matches[0]?.id ?? null;
}

/** Map and snapshot explicit tax IDs (sales or purchase side) through the fiscal position. */
export function mapTaxIds(db, sourceIds, fpId, companyId = null) {
  const clean = (sourceIds ?? []).filter(Boolean);
  if (!clean.length) return null;
  validateTaxCompany(db, clean, companyId, fpId);
  const mapped = [...new Set(clean.flatMap((id) => mapTax(db, fpId, id)))].filter(Boolean);
  const single = clean.length === 1;
  const own = single ? clean[0] : null;
  const remapped = single && (mapped.length !== 1 || mapped[0] !== own);
  const source = remapped ? { tax_source_id: own } : {};
  if (mapped.length <= 1) {
    return { ...taxSnapshot(read(db, 'account.tax', mapped[0]), db, remapped ? null : fpId, companyId), ...source };
  }
  const expanded = expandTaxIdsWithGroup(db, mapped);
  return {
    ...taxSnapshot(read(db, 'account.tax', mapped[0]), db, null, companyId),
    tax_ids: mapped,
    tax_breakdown: expanded.map(({ tax: t, group_tax_id }) => ({
      ...taxSnapshot(t, db, null, companyId),
      ...(group_tax_id ? { group_tax_id } : {}),
    })),
    ...source,
  };
}

/** Line tax values for a product (sales or purchase side) after the fiscal position. */
export function productTax(db, product, side, fpId, companyId = null) {
  if (!product || product.type === 'combo') return null;
  const listKey = side === 'purchase' ? 'supplier_taxes_id' : 'taxes_id';
  const scalarKey = side === 'purchase' ? 'supplier_tax_id' : 'tax_id';
  const rawIds = product[scalarKey] === null
    ? []
    : (product[listKey]?.length ? product[listKey] : (product[scalarKey] != null ? [product[scalarKey]] : []));
  if (rawIds.length) {
    const activeId = companyId ?? db?.settings?.current_company_id ?? getActiveCompany() ?? 1;
    const ids = rawIds.filter((id) => {
      const tax = read(db, 'account.tax', id);
      return tax && tax.active !== false && (!tax.company_id || tax.company_id === activeId);
    });
    if (ids.length) return mapTaxIds(db, ids, fpId, activeId);
  }
  // A product without a tax record carries only a plain percentage; it never borrows a tax record by matching rates.
  const percent = product[side === 'purchase' ? 'purchase_tax' : 'sale_tax'];
  return percent != null ? { ...taxSnapshot(null), tax: Number(percent) || 0 } : null;
}

/** Line tax values for an account's default taxes on `side`, mapped through `fpId`. */
export function accountTax(db, account, side, fpId, companyId = null) {
  const own = (account?.tax_ids ?? []).filter((id) => {
    const tax = read(db, 'account.tax', id);
    // A shared account can carry taxes of several companies; only this company's (or shared) ones apply.
    return tax && tax.active !== false && tax.type_tax_use === side && (!tax.company_id || !companyId || tax.company_id === companyId);
  });
  return mapTaxIds(db, own, fpId, companyId);
}

/** Default tax IDs configured on an account, filtered to active taxes belonging to the company (or company-less). */
export function accountDefaultTaxIds(db, account, companyId = null) {
  if (!db || !account?.tax_ids) return [];
  const targetCompany = companyId ?? db.settings?.current_company_id ?? 1;
  return (account.tax_ids ?? []).filter((id) => {
    const tax = read(db, 'account.tax', id);
    return tax && tax.active !== false && (!tax.company_id || !targetCompany || tax.company_id === targetCompany);
  });
}

/**
 * Determine repartition side ('invoice' or 'refund') for a tax on a manual entry base line.
 * Rule:
 * - Purchase tax: debit base = invoice side; credit base = refund side.
 * - Sale tax: credit base = invoice side; debit base = refund side.
 * - Neither (e.g. 'none'): debit base = invoice side (purchase-like); credit base = invoice side (sale-like).
 */
export function entryTaxRepartitionSide(tax, baseSide) {
  const use = tax?.type_tax_use;
  if (use === 'purchase') {
    return baseSide === 'debit' ? 'invoice' : 'refund';
  }
  if (use === 'sale') {
    return baseSide === 'credit' ? 'invoice' : 'refund';
  }
  return 'invoice';
}

/** Name a tax goes by on journal items and in the tax return: the tax's own name, else its rate. */
export const taxLabel = (l) => l.tax_name || `${Number(l.tax) || 0}%`;

/** Invoice-facing label for a tax or snapshot: its invoice label when set, else its tax label (withholding taxes do not fall back to name). */
export const taxInvoiceLabel = (l) => {
  if (!l) return '';
  const invLabel = String(l.tax_invoice_label ?? l.invoice_label ?? '').trim();
  if (l.tax_is_withholding || l.is_withholding_tax) return invLabel;
  return invLabel || l.name || taxLabel(l);
};

/** Comma-joined invoice-facing tax labels for a line, resolving tax_ids/tax_id via snapshots and tax records, else plain rate. */
export function lineTaxDisplay(db, l) {
  if (!l || isSectionOrNote(l)) return '';
  const ids = Array.isArray(l.tax_ids) && l.tax_ids.length
    ? l.tax_ids
    : (l.tax_id != null && l.tax_id !== '' ? [l.tax_id] : []);
  const breakdownById = new Map(
    (Array.isArray(l.tax_breakdown) ? l.tax_breakdown : [])
      .filter((b) => b?.tax_id != null)
      .map((b) => [Number(b.tax_id), b]),
  );
  if (ids.length) {
    let resolvedAny = false;
    const labels = ids.map((rawId) => {
      const id = Number(rawId);
      const breakdownSnap = breakdownById.get(id);
      if (breakdownSnap) {
        resolvedAny = true;
        return taxInvoiceLabel(breakdownSnap);
      }
      if (Number(l.tax_id) === id && (l.tax_invoice_label || l.tax_name || l.tax_is_withholding)) {
        resolvedAny = true;
        return l.tax_is_withholding ? String(l.tax_invoice_label ?? '').trim() : (String(l.tax_invoice_label ?? '').trim() || l.tax_name);
      }
      const tax = db ? read(db, 'account.tax', id) : null;
      if (tax) resolvedAny = true;
      return tax ? taxInvoiceLabel(tax) : '';
    }).filter(Boolean);
    if (labels.length || resolvedAny) return labels.join(', ');
  }
  if (Array.isArray(l.tax_breakdown) && l.tax_breakdown.length) {
    return l.tax_breakdown.map((t) => taxInvoiceLabel(t)).filter(Boolean).join(', ');
  }
  if (l.tax_is_withholding) return String(l.tax_invoice_label ?? '').trim();
  const snapLabel = String(l.tax_invoice_label ?? '').trim() || l.tax_name;
  if (snapLabel) return snapLabel;
  if (Number.isFinite(Number(l.tax)) && Number(l.tax) !== 0) {
    return `${Number(l.tax)}%`;
  }
  return '';
}

/** Display-only lines must not contribute to accounting amounts. */
export const isSectionOrNote = (line) => Boolean(line && ['line_section', 'line_subsection', 'line_note', 'cogs'].includes(line.display_type));

const gross = (l) => (Number(l.qty) || 0) * (Number(l.price_unit) || 0) * (1 - (Number(l.discount) || 0) / 100);

/** Tax on an untaxed base: a percentage of the base, or for a division tax the share that makes it `amount`% of the taxed price. */
export const taxAmount = (base, t) => {
  const amt = Number(t.tax) || 0;
  if (t.tax_type === 'division') {
    if (100 - amt === 0) throw new Error('Division tax rate cannot be 100%');
    return (base * amt) / (100 - amt);
  }
  return (base * amt) / 100;
};

/**
 * Compute untaxed base and per-tax breakdown for a single line strictly from its snapshot (Odoo 20 tax engine:
 * price-included taxes, include_base_amount / is_base_affected, group taxes, fixed taxes,
 * and round_per_line vs round_globally).
 */
export function computeLineTaxes(l, { currency = null, roundingMethod = null, side = 'invoice', includeWithholding = false } = {}) {
  const roundPerLine = roundingMethod === 'round_per_line';
  if (!l || isSectionOrNote(l)) return { untaxed: 0, tax: 0, total: 0, taxes: [] };
  const qty = Number(l.qty) || 0;
  const g = gross(l);
  const specs = resolveLineTaxes(l).filter((t) => includeWithholding || !t.tax_is_withholding);
  if (!specs.length) {
    const base = roundPerLine ? roundCurrency(g, currency) : g;
    return { untaxed: base, tax: 0, total: base, taxes: [] };
  }
  // A price-included 100% division tax makes the whole price tax and the base zero (Odoo: tax = price * amount / 100).
  const fullPrice = specs.find((t) => t.tax_type === 'division' && Number(t.tax) === 100);
  if (fullPrice) {
    if (specs.length > 1 || !fullPrice.tax_include) throw new Error('A 100% price-included tax must be the only tax on its line');
    if (Math.abs(taxRowsFactor(fullPrice, side) - 1) > 1e-6) throw new Error('A 100% price-included tax must book exactly 100% of the price');
    const amount = roundPerLine ? roundCurrency(g, currency) : g;
    const tax = amount * taxRowsFactor(fullPrice, side);
    return { untaxed: 0, tax, total: roundPerLine ? roundCurrency(tax, currency) : tax, taxes: [{ ...fullPrice, base: 0, amount }] };
  }
  // 1. Solve the exact affine relation G = a * B0 + c for price-included taxes in sequence.
  let inclA = 1;
  let inclC = 0;
  let extraA = 0;
  let extraC = 0;
  for (const t of specs) {
    const factor = taxRowsFactor(t, side);
    const baseA = t.tax_is_base_affected !== false ? 1 + extraA : 1;
    const baseC = t.tax_is_base_affected !== false ? extraC : 0;
    const amt = Number(t.tax) || 0;
    const taxA = t.tax_type === 'fixed' ? 0 : taxAmount(baseA, t);
    const taxC = t.tax_type === 'fixed' ? qty * amt : taxAmount(baseC, t);
    if (t.tax_include) {
      inclA += taxA * factor;
      inclC += taxC * factor;
    }
    if (t.tax_include_base_amount) {
      extraA += taxA * factor;
      extraC += taxC * factor;
    }
  }
  const rawBase0 = inclA !== 0 ? (g - inclC) / inclA : g;
  let base0 = roundPerLine ? roundCurrency(rawBase0, currency) : rawBase0;
  // 2. Forward pass through all taxes in sequence.
  let extraBase = 0;
  const taxes = [];
  for (const t of specs) {
    const curBase = (t.tax_is_base_affected !== false ? base0 + extraBase : base0);
    const amt = Number(t.tax) || 0;
    const rawTax = t.tax_type === 'fixed' ? qty * amt : taxAmount(curBase, t);
    const taxAmt = roundPerLine ? roundCurrency(rawTax, currency) : rawTax;
    const baseAmt = roundPerLine ? roundCurrency(curBase, currency) : curBase;
    taxes.push({ ...t, base: baseAmt, amount: taxAmt });
    if (t.tax_include_base_amount) {
      extraBase += taxAmt * taxRowsFactor(t, side);
    }
  }
  if (roundPerLine && specs.some((t) => t.tax_include)) {
    const inclSum = roundCurrency(taxes.filter((t) => t.tax_include).reduce((s, t) => s + taxRepartitionSplits(t, l, side, currency).splits.reduce((sum, split) => sum + split.amount, 0), 0), currency);
    const roundedGross = roundCurrency(g, currency);
    if (roundCurrency(base0 + inclSum - roundedGross, currency) !== 0) {
      base0 = roundCurrency(roundedGross - inclSum, currency);
      if (taxes.length && taxes[0].tax_is_base_affected !== false) taxes[0].base = base0;
    }
  }
  const totalTax = taxes.reduce((sum, t) => {
    const net = t.amount * taxRowsFactor(t, side);
    return sum + (roundPerLine ? roundCurrency(net, currency) : net);
  }, 0);
  const total = roundPerLine ? roundCurrency(base0 + totalTax, currency) : base0 + totalTax;
  return { untaxed: base0, tax: totalTax, total, taxes };
}

/** Round each tax as a whole and distribute its residual across its originator buckets. */
export function roundOriginatorTaxAmounts(groups, currency, roundingMethod) {
  if (roundingMethod !== 'round_globally') return groups.map((group) => roundCurrency(group.document_amount, currency));
  const running = new Map();
  return groups.map((group) => {
    const key = JSON.stringify([group.account_id ?? null, group.tax_id ?? null, group.tax_name ?? '', group.tax_tag_ids ?? []]);
    const prior = running.get(key) ?? { raw: 0, rounded: 0 };
    const raw = prior.raw + group.document_amount;
    const rounded = roundCurrency(raw, currency);
    running.set(key, { raw, rounded });
    return roundCurrency(rounded - prior.rounded, currency);
  });
}

/** Tax and base per (account, tax) in company currency; `accountOf(line)` picks each line's tax account. */
export function taxGroups(lines, accountOf, rate = 1, documentCurrency = null, companyCurrency = null, { roundingMethod = null, taxFilter = () => true, side = 'invoice' } = {}) {
  const by = new Map();
  for (const l of lines ?? []) {
    if (isSectionOrNote(l)) continue;
    const computed = computeLineTaxes(l, { currency: documentCurrency, roundingMethod, side });
    for (const t of computed.taxes) {
      if (!taxFilter(t)) continue;
      if (t.amount === 0 && !t.tax_cash_basis) continue;
      for (const { row, amount, base } of taxRepartitionSplits(t, l, side, documentCurrency).splits) {
        const account_id = accountOf({ ...l, ...t, repartition_line: row });
        const tax_name = taxLabel(t);
        const invoice_label = taxInvoiceLabel(t);
        const tax_id = t.tax_id ?? null;
        const group_tax_id = t.group_tax_id ?? null;
        const tax_group_id = t.tax_group_id ?? null;
        const tax_tag_ids = [...(row.tag_ids ?? [])].sort((a, b) => a - b);
        const key = `${account_id}|${tax_id ?? `label:${tax_name}`}|${group_tax_id ?? ''}|${tax_group_id ?? ''}|${tax_tag_ids.join(',')}`;
        const g = by.get(key) ?? { account_id, tax_id, group_tax_id, tax_group_id, tax_name, invoice_label, tax_tag_ids, document_base: 0, document_amount: 0 };
        by.set(key, { ...g, document_base: g.document_base + base, document_amount: g.document_amount + amount });
      }
    }
  }
  const groups = [...by.values()];
  const roundedAmounts = roundOriginatorTaxAmounts(groups, documentCurrency, roundingMethod);
  const companyAmounts = roundOriginatorTaxAmounts(groups.map((group, index) => ({ ...group, document_amount: roundedAmounts[index] / rate })), companyCurrency, 'round_globally');
  return groups.map(({ document_base, document_amount: _documentAmount, ...group }, index) => {
    const tax = roundedAmounts[index];
    const base = roundCurrency(document_base, documentCurrency);
    return { ...group, amount: companyAmounts[index], base: roundCurrency(base / rate, companyCurrency), document_amount: tax };
  });
}

/**
 * Split one computed tax over its 'tax' repartition rows (the tax's own, else the line snapshot's) by factor.
 * `explicit` is false for a plain-rate tax with no repartition, which then gets one row with the snapshot's account.
 */
export function taxRepartitionSplits(t, line, side, currency) {
  const own = taxRepartitionLines(t, side);
  const rows = (own.length ? own : taxRepartitionLines(line, side)).filter((r) => r.repartition_type === 'tax');
  const explicit = rows.length > 0;
  const taxRows = explicit ? rows : [{ repartition_type: 'tax', factor_percent: 100, account_id: t.tax_account_id ?? line.tax_account_id ?? null, tag_ids: t.tax_tag_ids ?? line.tax_tag_ids ?? [], use_in_tax_closing: true }];
  const factors = taxRows.map((r) => Number(r.factor_percent) || 0);
  const contributing = factors.reduce((best, f, i) => (Math.abs(f) > Math.abs(factors[best]) ? i : best), 0);
  const split = (value) => {
    if (factors.length === 1 && factors[0] === 100) return [value];
    const portions = factors.map(() => 0);
    for (const sign of [1, -1]) {
      const indexes = factors.map((factor, index) => ({ factor, index })).filter(({ factor }) => Math.sign(factor) === sign);
      if (!indexes.length) continue;
      const total = roundCurrency(value * indexes.reduce((sum, item) => sum + item.factor, 0) / 100, currency);
      const allocated = allocateCents(total, indexes.map((item) => Math.abs(item.factor)), currency, { tieBreak: 'last' });
      indexes.forEach((item, i) => { portions[item.index] = allocated[i]; });
    }
    const netFactor = factors.reduce((sum, f) => sum + f, 0);
    const roundedNetTax = roundCurrency(value * netFactor / 100, currency);
    const currentNet = roundCurrency(portions.reduce((sum, p) => sum + p, 0), currency);
    const residual = roundCurrency(roundedNetTax - currentNet, currency);
    if (residual !== 0) {
      portions[contributing] = roundCurrency(portions[contributing] + residual, currency);
    }
    return portions;
  };
  const amounts = split(t.amount);
  return { explicit, splits: taxRows.map((row, i) => ({ row, amount: amounts[i], base: i === contributing ? t.base : 0 })) };
}

/** Cash-basis tax and base turnover per account and tags carried by an invoice's lines. */
export function cashBasisGroups(lines, rate = 1, documentCurrency = null, companyCurrency = null, options = {}) {
  const side = options.side ?? 'invoice';
  const byTax = new Map();
  const byBase = new Map();
  for (const l of lines ?? []) {
    if (isSectionOrNote(l)) continue;
    const computed = computeLineTaxes(l, { currency: documentCurrency, roundingMethod: options.roundingMethod ?? null, side });
    const accrualBaseTags = new Set(
      computed.taxes.filter((t) => !t.tax_cash_basis).flatMap((t) => taxBaseTags(t, side, l))
    );
    for (const t of computed.taxes) {
      if (!t.tax_cash_basis) continue;
      const { explicit, splits } = taxRepartitionSplits(t, l, side, documentCurrency);
      for (const { row, amount, base } of splits) {
        const rawAccount = row.account_id ? (options.mapAccount ? options.mapAccount(row.account_id) : row.account_id) : null;
        const account_id = rawAccount ?? (explicit ? options.lineAccount?.(l) : null) ?? null;
        const tax_id = t.tax_id ?? null;
        const group_tax_id = t.group_tax_id ?? null;
        const tax_tag_ids = [...(row.tag_ids ?? [])].sort((x, y) => x - y);
        const use_in_tax_closing = row.use_in_tax_closing === true;
        const key = `${account_id}|${tax_id ?? ''}|${group_tax_id ?? ''}|${tax_tag_ids.join(',')}|${use_in_tax_closing}`;
        const g = byTax.get(key) ?? { account_id, tax_id, group_tax_id, tax_name: taxLabel(t), tax_tag_ids, use_in_tax_closing, cash_basis: true, document_base: 0, document_amount: 0 };
        byTax.set(key, { ...g, document_base: g.document_base + base, document_amount: g.document_amount + amount });
      }
    }
    const cbTaxes = computed.taxes.filter((t) => t.tax_cash_basis);
    if (cbTaxes.length) {
      const baseTags = [
        ...new Set(cbTaxes.flatMap((t) => taxBaseTags(t, side, l)))
      ]
        .filter((tagId) => !accrualBaseTags.has(tagId))
        .sort((a, b) => a - b);
      if (baseTags.length) {
        const account_id = options.lineAccount?.(l) ?? null;
        const taxIds = [...new Set(
          cbTaxes
            .filter((t) => t.tax_id != null && taxBaseTags(t, side, l).some((tagId) => baseTags.includes(tagId)))
            .map((t) => Number(t.tax_id))
        )].sort((a, b) => a - b);
        const key = `${account_id}|${baseTags.join(',')}|${taxIds.join(',')}`;
        const g = byBase.get(key) ?? { account_id, tax_tag_ids: baseTags, tax_ids: taxIds, cash_basis: true, document_base: 0 };
        byBase.set(key, { ...g, document_base: g.document_base + computed.untaxed });
      }
    }
  }
  const taxGroupsForRelease = [...byTax.values()];
  const roundedAmounts = roundOriginatorTaxAmounts(taxGroupsForRelease, documentCurrency, options.roundingMethod);
  const companyAmounts = roundOriginatorTaxAmounts(taxGroupsForRelease.map((group, index) => ({ ...group, document_amount: roundedAmounts[index] / rate })), companyCurrency, 'round_globally');
  const taxes = taxGroupsForRelease.map(({ document_base, document_amount: _documentAmount, ...group }, index) => {
    const base = roundCurrency(document_base, documentCurrency);
    return { ...group, amount: companyAmounts[index], base: roundCurrency(base / rate, companyCurrency), document_amount: roundedAmounts[index], raw_document_amount: _documentAmount };
  });
  const bases = [...byBase.values()].map(({ document_base, ...group }) => {
    const base = roundCurrency(document_base, documentCurrency);
    return { ...group, base: roundCurrency(base / rate, companyCurrency) };
  }).filter((g) => g.base);
  return { taxes, bases };
}

/** Tax of one line: fixed per unit, or a percentage added to / included in the price. */
export function lineTaxOf(l) {
  if (isSectionOrNote(l)) return 0;
  return computeLineTaxes(l).tax;
}
export const lineUntaxed = (l) => isSectionOrNote(l) ? 0 : computeLineTaxes(l).untaxed;

const TAX_TYPES = [['sale', 'Sales'], ['purchase', 'Purchases'], ['none', 'None']];

function validateRepartitionSide(lines, sideName) {
  if (!Array.isArray(lines) || !lines.length) {
    return `A tax must have repartition lines for ${sideName}`;
  }
  const baseRows = lines.filter((l) => l.repartition_type === 'base');
  if (baseRows.length !== 1) {
    return `A tax must have exactly one base row for ${sideName}`;
  }
  const taxRows = lines.filter((l) => l.repartition_type === 'tax');
  if (taxRows.length < 1) {
    return `A tax must have at least one tax row for ${sideName}`;
  }
  const factorSum = taxRows.reduce((sum, l) => sum + (Number(l.factor_percent) || 0), 0);
  if (Math.abs(factorSum - 100) > 1e-4 && !(Math.abs(factorSum) < 1e-4 && taxRows.some((l) => Number(l.factor_percent) < 0))) {
    return `Tax repartition factors must sum to 100 for ${sideName}`;
  }
  return null;
}

function hasTaxReference(lines, taxId) {
  return Array.isArray(lines) && lines.some((l) => Array.isArray(l?.tax_ids) && l.tax_ids.includes(taxId));
}

function isTaxUsed(db, taxId) {
  if (!db || !taxId) return false;
  const moves = db.records?.['account.move'] ?? [];
  const hasMoveTax = (lines) => Array.isArray(lines) && lines.some((l) => lineTaxIds(l).includes(taxId));
  if (moves.some((m) => hasMoveTax(m?.line_ids) || hasMoveTax(m?.invoice_line_ids))) {
    return true;
  }
  const recModels = db.records?.['account.reconcile.model'] ?? [];
  return recModels.some((rm) => hasTaxReference(rm?.line_ids, taxId));
}

const normalizedTagIds = (tags) => (Array.isArray(tags) ? [...tags].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)) : []);

function repartitionChanged(oldLines, newLines) {
  const prev = Array.isArray(oldLines) ? oldLines : [];
  const next = Array.isArray(newLines) ? newLines : [];
  if (prev.length !== next.length) return true;
  return prev.some((a, i) => {
    const b = next[i];
    return (
      Number(a?.factor_percent ?? 0) !== Number(b?.factor_percent ?? 0)
      || (a?.account_id ?? null) !== (b?.account_id ?? null)
      || JSON.stringify(normalizedTagIds(a?.tag_ids)) !== JSON.stringify(normalizedTagIds(b?.tag_ids))
      || Boolean(a?.use_in_tax_closing) !== Boolean(b?.use_in_tax_closing)
    );
  });
}

function shouldTrackRepartitionChange(db, before, after, oldVal, newVal) {
  if (!before?.id || (before?.company_id ?? null) !== (after?.company_id ?? null)) return false;
  if (!repartitionChanged(oldVal, newVal)) return false;
  return isTaxUsed(db, before.id);
}

const repartitionField = (label) => ({
  type: 'one2many',
  label,
  shouldTrack: shouldTrackRepartitionChange,
  fields: {
    // Move lines record the row they came from (tax_repartition_line_id), so each row keeps its id.
    id: { type: 'integer', label: 'ID', hidden: true, copy: false },
    factor_percent: { type: 'float', label: '%', required: true },
    repartition_type: { type: 'selection', label: 'Based On', options: [['base', 'Base'], ['tax', 'of Tax']], required: true },
    account_id: { type: 'many2one', relation: 'account.account', label: 'Account' },
    tag_ids: { type: 'many2many', relation: 'account.account.tag', label: 'Tax Grids', domain: (r) => r.applicability === 'taxes' },
    use_in_tax_closing: { type: 'boolean', label: 'Use in Tax Closing' },
  },
  newLine: () => ({ repartition_type: 'tax', factor_percent: 100, account_id: null, tag_ids: [], use_in_tax_closing: true }),
});

/**
 * Whether a tax or fiscal position's country equals its company's country (case-insensitive, trimmed; false if either is unset).
 */
export function isDomesticRecord(record, db) {
  if (!db || !record) return false;
  const companyId = record.company_id ?? db.settings?.current_company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  const recordCountry = record.country_id || countryIdFor(db, record.country);
  const companyCountry = company?.country_id || countryIdFor(db, company?.country);
  return Boolean(recordCountry && companyCountry && recordCountry === companyCountry);
}

/**
 * Whether a tax is domestic for its company (or the active company if shared).
 * A tax without fiscal positions applies domestically. If assigned to fiscal positions,
 * at least one must match the company's domestic fiscal position or country.
 */
export function isDomesticTax(tax, db) {
  if (!db || !tax) return false;
  const fps = tax.fiscal_position_ids ?? [];
  if (!fps.length) return true;
  const companyId = tax.company_id ?? db.settings?.current_company_id ?? 1;
  const company = read(db, 'res.company', companyId);
  const companyCountryId = company?.country_id || countryIdFor(db, company?.country);
  const companyCountry = String(company?.country ?? '').trim().toLowerCase();
  return fps.some((fpId) => {
    if (company?.domestic_fiscal_position_id && fpId === company.domestic_fiscal_position_id) return true;
    const fp = read(db, 'account.fiscal.position', fpId);
    if (!fp) return false;
    if (fp.company_id && fp.company_id !== companyId) return false;
    const fpCountryId = fp.country_id || countryIdFor(db, fp.country);
    if (companyCountryId && fpCountryId) return companyCountryId === fpCountryId;
    const fpCountry = String(fp.country ?? '').trim().toLowerCase();
    return Boolean(companyCountry && fpCountry && companyCountry === fpCountry);
  });
}

export const taxModels = {
  'account.tax.group': {
    label: 'Tax Groups',
    guard: (db, _before, after) => {
      const countryError = countryReferenceError(db, after);
      if (countryError) return countryError;
      const companyId = after.company_id ?? 1;
      const checks = [
        ['tax_payable_account_id', 'Tax payable', 'liability_'],
        ['tax_receivable_account_id', 'Tax receivable', 'asset_'],
      ];
      for (const [field, label, typePrefix] of checks) {
        if (!after[field]) continue;
        const acc = read(db, 'account.account', after[field]);
        if (!acc || !accountInCompany(acc, companyId)) {
          return `${label} account must belong to the tax group company`;
        }
        if (!acc.account_type || !acc.account_type.startsWith(typePrefix)) {
          return `${label} account must be a${typePrefix === 'asset_' ? 'n asset' : ' liability'} account`;
        }
      }
      return null;
    },
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country', help: 'The country for which this tax group is applicable.' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', required: true, multiCompanyOnly: true },
      tax_payable_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Tax Payable Account',
        domain: (a, g) => accountInCompany(a, g?.company_id ?? 1) && (a.account_type?.startsWith('liability_') ?? false),
      },
      tax_receivable_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Tax Receivable Account',
        domain: (a, g) => accountInCompany(a, g?.company_id ?? 1) && (a.account_type?.startsWith('asset_') ?? false),
      },
      preceding_subtotal: {
        type: 'char',
        label: 'Preceding Subtotal',
        optional: 'hide',
        help: "If set, this value will be used on documents as the label of a subtotal excluding this tax group before displaying it. If not set, the tax group will be displayed after the 'Untaxed amount' subtotal.",
      },
      pos_receipt_label: { type: 'char', label: 'Label on PoS Receipts' },
    },
    defaults: () => ({ sequence: 10 }),
    createDefaults: (db, vals = {}) => ({
      company_id: vals.company_id ?? db?.settings?.current_company_id ?? 1,
      sequence: nextSequence(db, 'account.tax.group'),
    }),
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.id ?? 0) - (b.id ?? 0),
    views: ['list'],
    searchFields: ['name'],
    list: ['sequence', 'name', 'country_id', 'company_id', 'preceding_subtotal'],
    form: {
      title: 'name',
      hideTitle: true,
      groups: [['name', 'country_id', 'company_id', 'sequence', 'pos_receipt_label'], ['preceding_subtotal']],
      tabs: [
        { label: 'Tax Closing', fields: ['tax_payable_account_id', 'tax_receivable_account_id'] },
      ],
      chatter: true,
    },
  },
  'account.tax': {
    label: 'Taxes',
    auditDelete: true,
    guard: (db, before, after) => {
      const countryError = countryReferenceError(db, after);
      if (countryError) return countryError;
      if (after.is_withholding_tax) {
        if (['group', 'division'].includes(after.amount_type)) return 'Withholding taxes cannot use Group of Taxes or Percentage of Price Tax Included computation';
        if (after.tax_exigibility !== 'on_invoice') return 'Withholding taxes must use Based on Invoice tax exigibility';
        if (after.price_include_override !== 'tax_excluded') return 'Withholding taxes must use Tax Excluded';
        if (Number(after.amount) > 0) return 'Withholding taxes cannot have a positive amount';
      }
      // An on-payment tax cannot post without its transition account, so it is required when saving.
      if (after.cash_basis_transition_account_id || after.tax_exigibility === 'on_payment') {
        try { configuredAccount(db, after.cash_basis_transition_account_id, after.company_id, 'cash basis transition', after.name); } catch (error) { return error.message; }
      }
      if (after.tax_exigibility === 'on_payment' && after.active !== false) {
        const activatingOnPayment = !before
          || before.tax_exigibility !== 'on_payment'
          || (before.company_id || null) !== (after.company_id || null)
          || before.active === false;
        if (activatingOnPayment) {
          if (after.company_id) {
            const targetCompany = read(db, 'res.company', after.company_id);
            if (targetCompany?.tax_exigibility === false) return 'Enable Cash Basis for the tax company first';
          } else {
            const companies = db.records['res.company'] ?? [];
            if (companies.some((c) => c?.tax_exigibility === false)) return 'Enable Cash Basis for the tax company first';
          }
        }
      }
      const group = after.tax_group_id ? read(db, 'account.tax.group', after.tax_group_id) : null;
      if (group?.company_id && group.company_id !== (after.company_id ?? 1)) return 'The tax group must belong to the tax company';
      for (const row of [...(after.invoice_repartition_line_ids ?? []), ...(after.refund_repartition_line_ids ?? [])]) {
        if (row.account_id) {
          const account = read(db, 'account.account', row.account_id);
          if (!account || !accountInCompany(account, after.company_id ?? 1)) return 'Tax repartition account must belong to the tax company';
        }
      }
      const allTags = [
        ...(after.tag_ids ?? []),
        ...(after.invoice_repartition_line_ids ?? []).flatMap((l) => l.tag_ids ?? []),
        ...(after.refund_repartition_line_ids ?? []).flatMap((l) => l.tag_ids ?? []),
      ];
      if (allTags.some((id) => read(db, 'account.account.tag', id)?.applicability !== 'taxes')) return 'Select only tax tags';
      if (after.price_include_override != null && after.price_include_override !== '' && !['tax_included', 'tax_excluded'].includes(after.price_include_override)) {
        return 'Select a valid price include override';
      }
      if (after.withholding_sequence_next_number != null && (!Number.isInteger(Number(after.withholding_sequence_next_number)) || Number(after.withholding_sequence_next_number) < 1)) {
        return 'Next withholding sequence number must be at least 1';
      }
      // Odoo allows a 100% division tax only when it is included in the price (the whole price is tax, e.g. UAE "5% EX ONLY").
      // The inclusion is the tax's own, so a company price default cannot later invalidate it.
      if (after.amount_type === 'division' && !(Number(after.amount) < 100)
        && !(Number(after.amount) === 100 && after.price_include_override === 'tax_included')) return 'A percentage of price tax included must be below 100%';
      if (after.amount_type === 'division' && Number(after.amount) === 100
        && ['invoice', 'refund'].some((side) => Math.abs(taxRowsFactor(after, side) - 1) > 1e-6)) return 'A 100% price-included tax must book exactly 100% of the price';
      if (after.amount_type === 'group') {
        const children = after.children_tax_ids ?? [];
        if (after.id && children.includes(after.id)) return 'A group tax cannot include itself';
        if (children.some((id) => !read(db, 'account.tax', id))) return 'Select existing child taxes';
      } else {
        const invErr = validateRepartitionSide(after.invoice_repartition_line_ids, 'invoices');
        if (invErr) return invErr;
        const refErr = validateRepartitionSide(after.refund_repartition_line_ids, 'refunds');
        if (refErr) return refErr;
      }
      return null;
    },
    fields: {
      name: { type: 'char', label: 'Tax Name', required: true, tracking: true },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      amount_type: {
        type: 'selection',
        label: 'Tax Computation',
        tracking: true,
        options: [
          ['percent', 'Percentage'],
          ['division', 'Percentage of Price Tax Included'],
          ['fixed', 'Fixed'],
          ['group', 'Group of Taxes'],
        ],
      },
      amount: { type: 'float', label: 'Amount', tracking: true },
      is_withholding_tax: {
        type: 'boolean',
        label: 'Withhold',
        help: 'If enabled, this tax will not affect the amount due until applied via the Pay button.',
        tracking: true,
        hideWhen: (r) => !(Number(r?.amount) < 0 || r?.is_withholding_tax),
      },
      children_tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Child Taxes' },
      description: { type: 'text', label: 'Description', optional: 'show' },
      type_tax_use: { type: 'selection', label: 'Tax Type', tracking: true, options: TAX_TYPES },
      tax_scope: { type: 'selection', label: 'Tax Scope', tracking: true, options: [['consu', 'Goods'], ['service', 'Services']] },
      fiscal_position_ids: { type: 'many2many', relation: 'account.fiscal.position', label: 'Fiscal Position' },
      original_tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Replaces', optional: 'hide' },
      fiscal_position_mapping_ids: {
        type: 'one2many',
        label: 'Fiscal Position Mappings',
        fields: {
          fiscal_position_id: { type: 'many2one', relation: 'account.fiscal.position', label: 'Fiscal Position' },
          original_tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Replaces' },
        },
        newLine: () => ({ fiscal_position_id: null, original_tax_ids: [] }),
      },
      invoice_label: { type: 'char', label: 'Label on Invoices' },
      // PINT AE category the UAE tax template declares; only grid-less taxes (out of scope) depend on it.
      uae_tax_category: { type: 'selection', label: 'UAE Tax Category', readonly: true, hidden: true, options: [['S', 'Standard rate'], ['Z', 'Zero rated'], ['E', 'Exempt from tax'], ['O', 'Outside the scope of tax'], ['AE', 'VAT reverse charge']] },
      // Egyptian Tax Authority e-invoice tax type and subtype (SDK codes), copied onto posted lines.
      eta_tax_type: { type: 'selection', label: 'ETA Tax Type', optional: 'hide', hideWhen: notEgyptTax, options: [['T1', 'Value added tax'], ['T2', 'Table tax (percentage)'], ['T3', 'Table tax (fixed amount)'], ['T4', 'Withholding tax (WHT)'], ['T5', 'Stamping tax (percentage)'], ['T6', 'Stamping tax (amount)'], ['T7', 'Entertainment tax'], ['T8', 'Resource development fee'], ['T9', 'Service charges'], ['T10', 'Municipality fees'], ['T11', 'Medical insurance fee'], ['T12', 'Other fees']] },
      eta_sub_type: { type: 'char', label: 'ETA Tax Subtype', optional: 'hide', hideWhen: notEgyptTax, help: 'SDK subtype code, e.g. V009 for general item sales or V001 for exports' },
      // PINT AE exemption reason (IBT-186), required on exempt lines (IBR-167-AE).
      tax_exemption_reason_code: { type: 'selection', label: 'Exemption Reason Code (UAE)', hideWhen: (r, db) => !db || uaeTaxCategory(db, r, { use: r?.type_tax_use })?.category !== 'E', options: [['DL8.46.1', 'Certain financial services'], ['DL8.46.2', 'Supply of residential units (lease or sale)'], ['DL8.46.3', 'Bare land'], ['DL8.46.4', 'Local passenger transport']] },
      invoice_legal_notes: { type: 'text', label: 'Legal Notes' },
      price_include_override: {
        type: 'selection',
        label: 'Included in Price',
        tracking: true,
        options: [['tax_included', 'Tax Included'], ['tax_excluded', 'Tax Excluded']],
        // Older exports wrote this column as a boolean; option values and labels import as usual.
        parseImport: (raw) => normalizePriceIncludeOverride(raw),
      },
      price_include: {
        type: 'boolean',
        hidden: true,
        compute: (r, db) => taxPriceInclude(db, r),
      },
      include_base_amount: { type: 'boolean', label: 'Affect Base of Subsequent Taxes', tracking: true },
      is_base_affected: { type: 'boolean', label: 'Base Affected by Previous Taxes', tracking: true },
      tax_exigibility: {
        type: 'selection',
        label: 'Tax Exigibility',
        tracking: true,
        options: [['on_invoice', 'Based on Invoice'], ['on_payment', 'Based on Payment']],
        hideWhen: (r, db) => r?.amount_type === 'group' || (!cashBasisEnabled(db, r?.company_id ?? db?.settings?.current_company_id ?? 1) && r?.tax_exigibility !== 'on_payment'),
      },
      cash_basis_transition_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Cash Basis Transition Account',
        hideWhen: (r) => r?.tax_exigibility !== 'on_payment',
      },
      tax_group_id: { type: 'many2one', relation: 'account.tax.group', label: 'Tax Group', domain: (g, tax) => !g.company_id || g.company_id === (tax?.company_id ?? 1) },
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country' },
      withholding_sequence_prefix: {
        type: 'char',
        label: 'Withholding Sequence Prefix',
        help: 'Optional prefix used to number withholding lines.',
        hideWhen: (r) => !r?.is_withholding_tax,
      },
      withholding_sequence_next_number: {
        type: 'integer',
        label: 'Next Withholding Number',
        hideWhen: (r) => !r?.is_withholding_tax,
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
      invoice_repartition_line_ids: repartitionField('Distribution for Invoices'),
      refund_repartition_line_ids: repartitionField('Distribution for Refunds'),
      analytic: { type: 'boolean', label: 'Include in Analytic Cost' },
      active: { type: 'boolean', label: 'Active', tracking: true },
    },
    defaults: () => ({
      sequence: 1,
      amount_type: 'percent',
      amount: 14,
      children_tax_ids: [],
      fiscal_position_ids: [],
      original_tax_ids: [],
      fiscal_position_mapping_ids: [],
      type_tax_use: 'sale',
      tax_exigibility: 'on_invoice',
      price_include_override: null,
      include_base_amount: false,
      is_base_affected: true,
      is_withholding_tax: false,
      withholding_sequence_prefix: '',
      withholding_sequence_next_number: 1,
      analytic: false,
      active: true,
      ...defaultTaxRepartitionLines(null, []),
    }),
    prepareCreate: (db, vals) => {
      const nextVals = { ...vals };
      const normalized = normalizePriceIncludeOverride(nextVals.price_include_override, nextVals.price_include);
      if (normalized !== undefined) {
        nextVals.price_include_override = normalized;
      }
      delete nextVals.price_include;
      if (nextVals.is_withholding_tax) {
        if (nextVals.tax_exigibility === undefined) nextVals.tax_exigibility = 'on_invoice';
        if (nextVals.price_include_override === undefined || nextVals.price_include_override === null) nextVals.price_include_override = 'tax_excluded';
        if (nextVals.amount === undefined) nextVals.amount = -14;
        else if (Number(nextVals.amount) > 0) nextVals.amount = -Number(nextVals.amount);
      }
      return {
        db,
        vals: {
          ...nextVals,
          ...(Array.isArray(nextVals.invoice_repartition_line_ids)
            ? { invoice_repartition_line_ids: nextVals.invoice_repartition_line_ids.map((l) => withRepartitionUseInTaxClosing(db, l)) }
            : {}),
          ...(Array.isArray(nextVals.refund_repartition_line_ids)
            ? { refund_repartition_line_ids: nextVals.refund_repartition_line_ids.map((l) => withRepartitionUseInTaxClosing(db, l)) }
            : {}),
        },
      };
    },
    prepareWrite: (db, vals) => {
      const nextVals = { ...vals };
      const normalized = normalizePriceIncludeOverride(nextVals.price_include_override, nextVals.price_include);
      if (normalized !== undefined) {
        nextVals.price_include_override = normalized;
      }
      delete nextVals.price_include;
      return {
        db,
        vals: {
          ...nextVals,
          ...(Array.isArray(nextVals.invoice_repartition_line_ids)
            ? { invoice_repartition_line_ids: nextVals.invoice_repartition_line_ids.map((l) => withRepartitionUseInTaxClosing(db, l)) }
            : {}),
          ...(Array.isArray(nextVals.refund_repartition_line_ids)
            ? { refund_repartition_line_ids: nextVals.refund_repartition_line_ids.map((l) => withRepartitionUseInTaxClosing(db, l)) }
            : {}),
        },
      };
    },
    createDefaults: (db, vals) => {
      const invLines = vals.invoice_repartition_line_ids;
      const refLines = vals.refund_repartition_line_ids;
      if (!invLines && !refLines) {
        return defaultTaxRepartitionLines(null, [], null, db);
      }
      return {
        ...(invLines ? {} : { invoice_repartition_line_ids: defaultTaxRepartitionLines(null, [], null, db).invoice_repartition_line_ids }),
        ...(refLines ? {} : { refund_repartition_line_ids: defaultTaxRepartitionLines(null, [], null, db).refund_repartition_line_ids }),
      };
    },
    onchange: (r, field) => {
      if (field === 'is_withholding_tax') {
        if (r?.is_withholding_tax) {
          return {
            tax_exigibility: 'on_invoice',
            price_include_override: 'tax_excluded',
            ...(Number(r.amount) > 0 ? { amount: -Number(r.amount) } : {}),
          };
        }
        if (Number(r?.amount) < 0) return { amount: Math.abs(Number(r.amount)) };
      }
      if (field === 'amount' && r?.is_withholding_tax && Number(r.amount) > 0) {
        return { is_withholding_tax: false };
      }
      return {};
    },
    sort: (a, b) => (a.sequence ?? 1) - (b.sequence ?? 1) || (a.id ?? 0) - (b.id ?? 0),
    searchFields: ['name', 'description', 'amount', 'company_id', 'fiscal_position_ids'],
    groupBys: ['company_id', 'type_tax_use', 'tax_scope', 'fiscal_position_ids'],
    filters: [
      [{ id: 'sale', label: 'Sale', fn: (r) => r.type_tax_use === 'sale' }, { id: 'purchase', label: 'Purchase', fn: (r) => r.type_tax_use === 'purchase' }],
      [{ id: 'services', label: 'Services', fn: (r) => r.tax_scope === 'service' }, { id: 'goods', label: 'Goods', fn: (r) => r.tax_scope === 'consu' }],
      [{ id: 'domestic', label: 'Domestic', fn: isDomesticTax }],
      [{ id: 'active', label: 'Active', fn: (r) => r.active !== false }, { id: 'inactive', label: 'Inactive', includeArchived: true, fn: (r) => r.active === false }],
    ],
    kanban: { title: 'name', lines: ['type_tax_use', 'amount'] },
    list: ['sequence', 'name', 'description', 'type_tax_use', 'original_tax_ids', 'tax_scope', 'invoice_label', 'company_id', 'active'],
    listFields: { active: { widget: 'toggle' } },
    editableList: ['active'],
    listDecoration: (r) => (r.active === false ? 'muted' : ''),
    form: {
      title: 'name',
      groups: (r) => [
        ['amount_type', 'amount', 'is_withholding_tax', ...(r?.amount_type === 'group' ? ['children_tax_ids'] : [])],
        // Odoo 20 configures substitutions with Fiscal Position x Replaces; per-position rows exist only on upgraded taxes.
        ['type_tax_use', 'tax_scope', 'fiscal_position_ids', 'original_tax_ids', ...(r?.fiscal_position_mapping_ids?.length ? ['fiscal_position_mapping_ids'] : [])],
      ],
      tabs: [
        {
          label: 'Definition',
          groups: [
            { title: 'Distribution for Invoices', fields: ['invoice_repartition_line_ids'] },
            { title: 'Distribution for Refunds', fields: ['refund_repartition_line_ids'] },
          ],
        },
        {
          label: 'Advanced Options',
          groups: [
            ['invoice_label', 'description', 'invoice_legal_notes', 'tax_group_id', 'country_id', 'withholding_sequence_prefix', 'withholding_sequence_next_number', 'eta_tax_type', 'eta_sub_type', 'tax_exemption_reason_code'],
            ['price_include_override', 'include_base_amount', 'is_base_affected', 'active', 'tax_exigibility', 'cash_basis_transition_account_id'],
          ],
        },
      ],
      chatter: true,
    },
  },

  'account.fiscal.position': {
    label: 'Fiscal Positions',
    prepareWrite: (db, vals, before) => {
      if (!before || (!before.unresolved_targeting && !before.country && !before.states)) return null;
      const nextVals = { ...vals };
      const after = { ...before, ...nextVals };
      const hasCountryEdit = 'country_id' in nextVals || ('country_group_id' in nextVals && Boolean(nextVals.country_group_id)) || ('country' in nextVals && !nextVals.country);
      const hasStateEdit = 'state_ids' in nextVals || ('states' in nextVals && !(Array.isArray(nextVals.states) ? nextVals.states.length : nextVals.states));
      const hasTargetingEdit = ['country_id', 'country_group_id', 'state_ids', 'country', 'states'].some((k) => k in nextVals);
      const hasAnyTarget = Boolean(after.country_id || after.country_group_id || (after.state_ids?.length ?? 0) > 0);

      if (before.country && hasCountryEdit) {
        nextVals.country = null;
      }
      if (before.states && hasStateEdit) {
        nextVals.states = null;
      }

      const unresolvedCountry = Boolean(before.country && nextVals.country !== null);
      const unresolvedStates = Boolean(before.states && nextVals.states !== null);
      const hasUnresolved = unresolvedCountry || unresolvedStates;

      if (hasUnresolved) {
        if (after.auto_apply || before.unresolved_targeting) {
          nextVals.unresolved_targeting = true;
        }
      } else if (before.unresolved_targeting && (hasTargetingEdit || hasAnyTarget)) {
        nextVals.unresolved_targeting = false;
      }
      return { db, vals: nextVals };
    },
    onWrite: (db, after) => {
      const dropUnresolved = 'unresolved_targeting' in after && !after.unresolved_targeting;
      const dropCountry = 'country' in after && !after.country;
      const dropStates = 'states' in after && !(Array.isArray(after.states) ? after.states.length : after.states);
      if (!dropUnresolved && !dropCountry && !dropStates) return db;
      const cleaned = { ...after };
      if (dropUnresolved) delete cleaned.unresolved_targeting;
      if (dropCountry) delete cleaned.country;
      if (dropStates) delete cleaned.states;
      return {
        ...db,
        records: {
          ...db.records,
          'account.fiscal.position': (db.records['account.fiscal.position'] ?? []).map((r) => (r.id === after.id ? cleaned : r)),
        },
      };
    },
    guard: (db, _before, after) => {
      const countryError = countryReferenceError(db, after);
      if (countryError) return countryError;
      if ((after.state_ids ?? []).some((id) => !Number.isInteger(id) || !stateIdFor(db, id, after.country_id))) {
        return after.country_id ? 'Select states belonging to the selected country' : 'Selected state does not exist';
      }
      if (after.country_group_id && !read(db, 'res.country.group', after.country_group_id)) {
        return 'Selected country group does not exist';
      }
      // A mapping's source may be any account a line was entered with; the posted destination must be usable by this company.
      // A position without a company is shared, so its destinations are checked when it is applied to a company.
      if (!after.company_id) return null;
      const fpCompany = after.company_id;
      for (const row of after.account_ids ?? []) {
        if (!row.account_dest_id) continue;
        const account = read(db, 'account.account', row.account_dest_id);
        if (!account || !accountInCompany(account, fpCompany)) return 'Fiscal position destination account must belong to the fiscal position company';
      }
      return null;
    },
    fields: {
      name: { type: 'char', label: 'Fiscal Position', required: true },
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      auto_apply: { type: 'boolean', label: 'Detect Automatically' },
      vat_required: { type: 'boolean', label: 'VAT Required' },
      foreign_vat: { type: 'char', label: 'Foreign Tax ID' },
      country_id: { type: 'many2one', relation: 'res.country', label: 'Country' },
      country_group_id: { type: 'many2one', relation: 'res.country.group', label: 'Country Group' },
      state_ids: { type: 'many2many', relation: 'res.country.state', label: 'Federal States', domain: (s, fp) => !fp?.country_id || s.country_id === fp.country_id },
      zip_from: { type: 'char', label: 'Zip From' },
      zip_to: { type: 'char', label: 'Zip To' },
      note: { type: 'text', label: 'Legal Notes' },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true },
      active: { type: 'boolean', label: 'Active' },
      account_ids: {
        type: 'one2many', label: 'Account Mapping',
        fields: { account_src_id: { type: 'many2one', relation: 'account.account', label: 'Product Account' }, account_dest_id: { type: 'many2one', relation: 'account.account', label: 'Account to use instead' } },
        newLine: () => ({ account_src_id: null, account_dest_id: null }),
      },
      excluded_tax_ids: { type: 'many2many', relation: 'account.tax', label: 'Excluded Taxes' },
      // Targeting text kept by the country migration when it matched no country or state; auto-apply skips the
      // position until it is repaired, and the legacy text still matches a partner's legacy country/state text.
      country: { type: 'char', label: 'Legacy Country', hidden: true },
      states: { type: 'json', label: 'Legacy States', hidden: true },
      unresolved_targeting: { type: 'boolean', label: 'Unresolved Targeting', hidden: true },
    },
    defaults: () => ({ sequence: 10, auto_apply: false, vat_required: false, active: true, state_ids: [], account_ids: [], excluded_tax_ids: [] }),
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.id ?? 0) - (b.id ?? 0),
    views: ['list', 'kanban'],
    searchFields: ['name'],
    filters: [[{ id: 'domestic', label: 'Domestic', fn: isDomesticRecord }]],
    kanban: { title: 'name', lines: ['country_id'] },
    list: ['sequence', 'name', 'company_id'],
    form: {
      title: 'name',
      groups: [['auto_apply', 'vat_required', 'foreign_vat', 'country_id', { label: 'Zip Range', fields: ['zip_from', 'zip_to'] }], ['country_group_id', 'state_ids']],
      // Odoo 20 has no removal rules; only positions upgraded with one show their excluded taxes.
      tabs: (r) => [{ label: 'Account Mapping', fields: ['account_ids'] }, ...(r?.excluded_tax_ids?.length ? [{ label: 'Excluded Taxes', fields: ['excluded_tax_ids'] }] : []), { label: 'Legal Notes', fields: ['note'] }],
      chatter: true,
    },
  },
};
