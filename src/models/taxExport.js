// Data-driven tax return box templates and pure CSV / XML export builders.
import { read } from '../orm.js';
import { countryIdFor } from './country.js';
import { toCsv } from '../csv.js';
import { findCompanyCurrencyRecord, round } from '../money.js';
import { isProfitLossAccount } from './taxes.js';
import { isSelectableFiscalPosition, taxBaseTotal, taxGridItems, taxItemKey, taxItems, taxReport, taxRowsFromItems, taxesByTax } from './finance.js';
import { deduplicatedTaxBase } from './taxBase.js';
import { TAX_RETURN_TEMPLATE_OPTIONS, TAX_RETURN_TEMPLATES } from './taxTemplates.js';

export { TAX_RETURN_TEMPLATE_OPTIONS, TAX_RETURN_TEMPLATES };

const XML_CHAR_ESCAPE = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

const isXml10CharCodePoint = (cp) => cp === 0x09 || cp === 0x0A || cp === 0x0D
  || (cp >= 0x20 && cp <= 0xD7FF)
  || (cp >= 0xE000 && cp <= 0xFFFD)
  || (cp >= 0x10000 && cp <= 0x10FFFF);

/** Escape XML 1.0 text safely, dropping invalid code points and normalizing attribute whitespace controls. */
export function escapeXml(value, { attribute = false } = {}) {
  let out = '';
  for (const ch of String(value ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || !isXml10CharCodePoint(cp)) continue;
    if (attribute && (cp === 0x09 || cp === 0x0A || cp === 0x0D)) {
      out += `&#x${cp.toString(16).toUpperCase()};`;
    } else {
      out += XML_CHAR_ESCAPE[ch] ?? ch;
    }
  }
  return out;
}

/** Canonical Odoo generic tax report total line definitions. */
export const GENERIC_TAX_TOTALS = [
  { key: 'output', code: 'TOTAL-OUT', label: 'Total Sales' },
  { key: 'input', code: 'TOTAL-IN', label: 'Total Purchases' },
  { key: 'payable', code: 'PAYABLE', label: 'Tax Payable', strong: true },
];

/** Derive the tax report period object from an account.return record (or period). */
export function taxReturnPeriod(db, retOrPeriod) {
  if (!retOrPeriod) return {};
  if ('from' in retOrPeriod || 'to' in retOrPeriod) return retOrPeriod;
  const companyId = retOrPeriod.company_id !== undefined ? retOrPeriod.company_id : 1;
  const unit = retOrPeriod.tax_unit_id ? read(db, 'account.tax.unit', retOrPeriod.tax_unit_id) : null;
  const taxUnitId = unit && companyId != null && (unit.company_ids ?? []).includes(companyId) ? unit.id : null;
  return {
    from: retOrPeriod.date_from,
    to: retOrPeriod.date_to,
    company_id: companyId,
    tax_unit_id: taxUnitId,
    ...(retOrPeriod.taxIds ? { taxIds: retOrPeriod.taxIds } : {}),
    ...(retOrPeriod.fiscalPositionId ? { fiscalPositionId: retOrPeriod.fiscalPositionId } : {}),
  };
}

/** Resolve the explicit box template key from the return or its company, defaulting to `generic`. */
export function resolveTaxReturnTemplate(db, ret) {
  const companyId = ret?.company_id !== undefined ? ret.company_id : 1;
  const company = companyId != null ? read(db, 'res.company', companyId) : null;
  const explicit = ret?.tax_return_template || company?.tax_return_template || 'generic';
  return Object.hasOwn(TAX_RETURN_TEMPLATES, explicit) ? explicit : 'generic';
}

/** Resolve the template detail box matching a tax row or tax item using explicit side and tax_scope. */
function templateBoxSpec(db, templateSpec, taxItem) {
  const taxRec = taxItem.tax_id ? read(db, 'account.tax', taxItem.tax_id) : null;
  const scope = taxRec?.tax_scope ?? null;
  return templateSpec.boxes.find((b) => !b.kind && b.side === taxItem.side && b.tax_scope && b.tax_scope === scope)
    ?? templateSpec.boxes.find((b) => !b.kind && b.side === taxItem.side && b.isDefault)
    ?? null;
}

/** Per-tax rows with their generic box codes: OUT-n for sales and IN-n for purchases, in report order. */
export function genericTaxRows(taxRows) {
  const counts = { sale: 0, purchase: 0 };
  return taxRows.filter((row) => row.side in counts).map((row) => {
    counts[row.side] += 1;
    return { ...row, code: `${row.side === 'sale' ? 'OUT' : 'IN'}-${counts[row.side]}` };
  });
}

function buildGenericBoxes(db, period, taxRows, totals) {
  const boxes = genericTaxRows(taxRows).map((row) => ({ code: row.code, label: row.name, base: round(row.base), tax: round(row.tax), kind: 'detail' }));
  const saleBase = taxBaseTotal(db, period, (item) => item.side === 'sale');
  const purchBase = taxBaseTotal(db, period, (item) => item.side === 'purchase');
  for (const total of GENERIC_TAX_TOTALS) {
    const base = total.key === 'output' ? saleBase : total.key === 'input' ? purchBase : 0;
    boxes.push({ code: total.code, label: total.label, base, tax: totals[total.key], kind: 'total' });
  }
  return boxes;
}

function buildTemplateBoxes(db, period, templateSpec, taxRows, totals) {
  const acc = new Map(templateSpec.boxes.map((b) => [b.code, { hasRows: false, tax: 0 }]));
  for (const row of taxRows) {
    const matched = templateBoxSpec(db, templateSpec, row);
    if (matched) {
      const slot = acc.get(matched.code);
      slot.hasRows = true;
      slot.tax = round(slot.tax + row.tax);
    }
  }
  const saleBase = taxBaseTotal(db, period, (item) => item.side === 'sale');
  const purchBase = taxBaseTotal(db, period, (item) => item.side === 'purchase');
  return templateSpec.boxes.map((spec) => {
    if (spec.kind === 'total_output') return { code: spec.code, label: spec.label, base: saleBase, tax: totals.output, kind: 'total' };
    if (spec.kind === 'total_input') return { code: spec.code, label: spec.label, base: purchBase, tax: totals.input, kind: 'total' };
    if (spec.kind === 'net_payable') return { code: spec.code, label: spec.label, base: 0, tax: totals.payable, kind: 'total' };
    const slot = acc.get(spec.code);
    const base = slot.hasRows
      ? taxBaseTotal(db, period, (item) => templateBoxSpec(db, templateSpec, item)?.code === spec.code)
      : 0;
    return { code: spec.code, label: spec.label, base, tax: slot.tax, kind: 'detail' };
  });
}

/**
 * Grid contributions of a grid-mode template, keyed by the installed tag's stable `grid_key`: a renamed tag keeps
 * counting and a same-named tag of another country never does.
 */
function gridKeys(db, templateSpec) {
  const countryId = templateSpec.countryCode ? countryIdFor(db, templateSpec.countryCode) : null;
  return new Map((db.records['account.account.tag'] ?? [])
    .filter((t) => t.grid_key && (!countryId || t.country_id === countryId))
    .map((t) => [t.id, t.grid_key]));
}

function gridContributions(db, period, templateSpec) {
  const keys = gridKeys(db, templateSpec);
  const items = taxGridItems(db, period, { adjustments: true }).flatMap((c) => (keys.has(c.id) ? [{ ...c, key: keys.get(c.id) }] : []));
  const currencies = new Set(items.map(({ line, move }) => findCompanyCurrencyRecord(db, move?.company_id ?? line.company_id ?? 1)?.id));
  if (currencies.size > 1) throw new Error('This tax return adds companies with different currencies; select a single company');
  return items;
}

const termAmount = (terms, c, column) => (terms ?? []).reduce((s, [key, sign]) => s + (c.key === key ? sign * (Number(c[column]) || 0) : 0), 0);
const hasAdjustment = (spec) => Boolean(spec.adjustment || spec.adjustable);

/** One contribution's { base, tax, adjustment } in a box; totals recurse into their boxes, tax-only totals fold adjustments into tax. */
function boxValue(byCode, spec, c) {
  if (!spec.sum) return { base: termAmount(spec.base, c, 'base'), tax: termAmount(spec.tax, c, 'tax'), adjustment: termAmount(spec.adjustment, c, 'adjustment') };
  const acc = { base: 0, tax: 0, adjustment: 0 };
  for (const [codes, sign] of [[spec.sum, 1], [spec.minus ?? [], -1]]) {
    for (const code of codes) {
      const v = boxValue(byCode, byCode.get(code), c);
      acc.base += sign * v.base;
      acc.tax += sign * v.tax;
      acc.adjustment += sign * v.adjustment;
    }
  }
  return spec.taxOnly ? { base: 0, tax: acc.tax + acc.adjustment, adjustment: 0 } : acc;
}

/** Boxes of a grid-mode template; boxes with the Adjustment column carry `adjustment`. */
function buildGridBoxes(db, period, templateSpec) {
  const contributions = gridContributions(db, period, templateSpec);
  const byCode = new Map(templateSpec.boxes.map((b) => [b.code, b]));
  return templateSpec.boxes.map((spec) => {
    const total = contributions.reduce((acc, c) => {
      const v = boxValue(byCode, spec, c);
      return { base: acc.base + v.base, tax: acc.tax + v.tax, adjustment: acc.adjustment + v.adjustment };
    }, { base: 0, tax: 0, adjustment: 0 });
    return {
      code: spec.code, label: spec.label, base: round(total.base), tax: round(total.tax),
      ...(hasAdjustment(spec) ? { adjustment: round(total.adjustment) } : {}),
      kind: spec.sum ? 'total' : 'detail',
      ...(spec.role ? { role: spec.role } : {}),
    };
  });
}

/** Journal items behind one grid-mode box, signed as the box reads them (totals drill into every box they add). */
function gridBoxItems(db, period, templateSpec, code) {
  const spec = templateSpec.boxes.find((b) => b.code === code);
  if (!spec) return { items: [], tax: 0, base: 0 };
  const byCode = new Map(templateSpec.boxes.map((b) => [b.code, b]));
  const items = gridContributions(db, period, templateSpec).flatMap((c) => {
    const v = boxValue(byCode, spec, c);
    if (!v.base && !v.tax && !v.adjustment) return [];
    const { line, move } = c;
    return [{
      move_id: line.move_id, move_name: line.move_name, date: line.date, taxable_supply_date: line.taxable_supply_date ?? null,
      account_id: line.account_id, partner_id: line.partner_id ?? move?.partner_id ?? null, name: line.name,
      base: round(v.base), tax: round(v.tax), ...(hasAdjustment(spec) ? { adjustment: round(v.adjustment) } : {}),
    }];
  });
  const sum = (key) => round(items.reduce((s, it) => s + (it[key] ?? 0), 0));
  return { items, tax: sum('tax'), base: sum('base'), ...(hasAdjustment(spec) ? { adjustment: sum('adjustment') } : {}) };
}

/**
 * Statutory output/input/payable of grid boxes, and `unreported`: the gross booked tax on items that carry none of the
 * template's grids (output and input omissions add up rather than cancel).
 */
function gridTotals(db, period, templateSpec, boxes, ledger) {
  const roleTax = (role) => boxes.find((b) => b.role === role)?.tax ?? 0;
  // Booked tax is reported through a tax grid; an adjustment grid only reports untaxed manual items (its contribution
  // rule), and a base grid alone reports nothing.
  const taxKeys = new Set(templateSpec.boxes.flatMap((b) => (b.tax ?? []).map(([key]) => key)));
  const adjustmentKeys = new Set(templateSpec.boxes.flatMap((b) => (b.adjustment ?? []).map(([key]) => key)));
  const keys = gridKeys(db, templateSpec);
  const reported = (item) => (item.tax_tag_ids ?? []).some((id) => taxKeys.has(keys.get(id)) || (!item.tax_name && adjustmentKeys.has(keys.get(id))));
  // Non-closing tax booked to an income or expense account (e.g. customs VAT of a non-registered importer) is a cost,
  // not VAT due or recoverable; non-closing tax on any other account still needs a box.
  const isCost = (item) => item.use_in_tax_closing === false && isProfitLossAccount(db, item.account_id);
  const unreported = taxItems(db, period)
    .filter((item) => item.tax && !isCost(item) && !reported(item))
    .reduce((sum, item) => sum + Math.abs(item.tax), 0);
  return { output: roleTax('output'), input: roleTax('input'), payable: roleTax('payable'), ledger, unreported: round(unreported) };
}

/** Build structured return boxes and reconciled totals equal to `taxReport(db, period)`. */
export function taxReturnBoxes(db, ret) {
  const period = taxReturnPeriod(db, ret);
  const totals = taxReport(db, period);
  const taxRows = taxesByTax(db, period);
  const template = resolveTaxReturnTemplate(db, ret);
  const spec = TAX_RETURN_TEMPLATES[template];
  const boxes = spec.mode === 'grids'
    ? buildGridBoxes(db, period, spec)
    : spec.mode === 'boxes'
      ? buildTemplateBoxes(db, period, spec, taxRows, totals)
      : buildGenericBoxes(db, period, taxRows, totals);
  const companies = db?.records?.['res.company'] ?? [];
  const explicitCompanyId = period.company_id !== undefined ? period.company_id : ret?.company_id;
  const resolvedCompanyId = explicitCompanyId !== undefined
    ? explicitCompanyId
    : (companies.length === 1 ? companies[0].id : null);
  return {
    template,
    templateLabel: spec.label,
    period,
    company_id: resolvedCompanyId,
    boxes,
    // Grid templates report the statutory boxes' totals; `totals.unreported` is booked tax no box carries.
    totals: spec.mode === 'grids' ? gridTotals(db, period, spec, boxes, totals) : totals,
  };
}

/** Drill down into journal items that contribute to a return box. */
export function taxBoxItems(db, ret, code) {
  const period = taxReturnPeriod(db, ret);
  const template = resolveTaxReturnTemplate(db, ret);
  const spec = TAX_RETURN_TEMPLATES[template];
  if (spec.mode === 'grids') return gridBoxItems(db, period, spec, code);
  const allItems = taxItems(db, period);

  let matcher;
  let isNetPayable = false;

  if (spec.mode === 'boxes') {
    const boxSpec = spec.boxes.find((b) => b.code === code);
    if (!boxSpec) return { items: [], tax: 0, base: 0 };
    if (boxSpec.kind === 'total_output') {
      matcher = (item) => item.side === 'sale';
    } else if (boxSpec.kind === 'total_input') {
      matcher = (item) => item.side === 'purchase';
    } else if (boxSpec.kind === 'net_payable') {
      isNetPayable = true;
      matcher = () => true;
    } else {
      matcher = (item) => templateBoxSpec(db, spec, item)?.code === code;
    }
  } else {
    if (code === 'TOTAL-OUT') {
      matcher = (item) => item.side === 'sale';
    } else if (code === 'TOTAL-IN') {
      matcher = (item) => item.side === 'purchase';
    } else if (code === 'PAYABLE') {
      isNetPayable = true;
      matcher = () => true;
    } else {
      const targetRow = genericTaxRows(taxRowsFromItems(allItems, db)).find((row) => row.code === code);
      if (!targetRow) return { items: [], tax: 0, base: 0 };
      const targetKey = taxItemKey({ side: targetRow.side, tax_id: targetRow.tax_id, tax_name: targetRow.name });
      matcher = (item) => taxItemKey(item) === targetKey;
    }
  }

  const moves = new Map((db.records?.['account.move'] ?? []).map((m) => [m.id, m]));
  const matched = allItems.filter(matcher);
  const items = matched.map((item) => {
    const move = moves.get(item.move_id);
    const partnerId = item.partner_id ?? move?.partner_id ?? null;
    const signedContribution = isNetPayable
      ? (item.side === 'sale' ? item.tax : -item.tax)
      : item.tax;
    return {
      move_id: item.move_id,
      move_name: item.move_name,
      date: item.date,
      taxable_supply_date: item.taxable_supply_date ?? null,
      account_id: item.account_id,
      partner_id: partnerId,
      name: item.name,
      tax: signedContribution,
    };
  });

  const tax = round(items.reduce((s, it) => s + it.tax, 0));
  const base = isNetPayable ? 0 : deduplicatedTaxBase(db, allItems, matcher);
  return { items, tax, base };
}

/** Build RFC 4180 CSV text of tax return boxes for an `account.return` record. */
export function taxReturnToCsv(db, ret) {
  const { boxes, company_id: companyId } = taxReturnBoxes(db, ret);
  const company = companyId != null ? read(db, 'res.company', companyId) : null;
  const negativeFormat = company?.account_reports_negative_format ?? 'minus';
  const fmtNum = (v) => {
    const num = round(v);
    if (negativeFormat === 'parentheses' && num < 0) return `(${Math.abs(num).toFixed(2)})`;
    return num.toFixed(2);
  };
  const adjusted = boxes.some((b) => b.adjustment !== undefined);
  const rows = [
    ['Box Code', 'Label', 'Base', 'Tax', ...(adjusted ? ['Adjustment'] : [])],
    ...boxes.map((b) => [b.code, b.label, fmtNum(b.base), fmtNum(b.tax), ...(adjusted ? [b.adjustment === undefined ? '' : fmtNum(b.adjustment)] : [])]),
  ];
  return toCsv(rows);
}

/** Build escaped XML document of tax return boxes for an `account.return` record. */
export function taxReturnToXml(db, ret) {
  const { template, period, company_id: companyId, boxes, totals } = taxReturnBoxes(db, ret);
  if (companyId == null) {
    throw new Error('Select a single company before exporting a tax return XML');
  }
  if (period.fiscalPositionId && !isSelectableFiscalPosition(db, companyId, period.fiscalPositionId)) {
    throw new Error('Fiscal position is not available for this report');
  }
  if (period.taxIds?.length) {
    throw new Error('Clear the tax filter before exporting a statutory tax return XML');
  }
  if (totals.unreported) {
    throw new Error(`Booked tax of ${round(totals.unreported).toFixed(2)} is on no return box; fix the taxes or tax grids of those journal items before exporting`);
  }
  const returnName = ret?.name ?? 'Tax Return';
  const boxXml = boxes.map((b) => (
    `    <box code="${escapeXml(b.code, { attribute: true })}" label="${escapeXml(b.label, { attribute: true })}" base="${round(b.base).toFixed(2)}" tax="${round(b.tax).toFixed(2)}"${b.adjustment === undefined ? '' : ` adjustment="${round(b.adjustment).toFixed(2)}"`} kind="${escapeXml(b.kind, { attribute: true })}"/>`
  )).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<taxReturn name="${escapeXml(returnName, { attribute: true })}" template="${escapeXml(template, { attribute: true })}" companyId="${escapeXml(companyId, { attribute: true })}" dateFrom="${escapeXml(period.from ?? '', { attribute: true })}" dateTo="${escapeXml(period.to ?? '', { attribute: true })}" output="${round(totals.output).toFixed(2)}" input="${round(totals.input).toFixed(2)}" payable="${round(totals.payable).toFixed(2)}">`,
    '  <boxes>',
    boxXml,
    '  </boxes>',
    '</taxReturn>',
  ].join('\n');
}
