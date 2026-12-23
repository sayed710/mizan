// Pricelists: price rules on a variant, a product, a product category or all products, each one a fixed price, a
// discount or a surcharge on the sales price, the cost or another pricelist. Prices are per product stock unit.
import { getPropertyCompany, read, readStoredField } from '../orm.js';
import { findCompanyCurrencyRecord, formatCurrency, roundCurrency } from '../money.js';
import { t } from '../i18n.js';
import { categoryPath } from './productconfig-helpers.js';

const num = (v) => Number(v) || 0;
// Local calendar day. Not common.js's today(): common.js imports this file.
const currentDay = () => new Date().toLocaleDateString('en-CA');

/** A rule stored before rules had a type is a fixed price when it holds one, else a discount of `percent`. */
export const ruleType = (rule) => rule.compute_price || (num(rule.fixed_price) > 0 ? 'fixed' : 'discount');

const basedOnPricelist = (rule) => ruleType(rule) !== 'fixed' && rule.base === 'pricelist' && !!rule.base_pricelist_id;

/** Only such a rule shows the customer a discount: it lowers its base price by exactly its percentage. */
const isPlainDiscount = (rule) => ruleType(rule) === 'discount' && num(rule.percent) > 0
  && !['price_round', 'price_surcharge', 'price_min_margin', 'price_max_margin'].some((key) => num(rule[key]));

/**
 * The rule that applies, as Odoo orders them: variant, product, category, all products; then the highest minimum
 * quantity; then the nearest category; then the newest.
 */
function findRule(db, items, productId, qty, day) {
  const templateId = readStoredField(db, 'product', productId, 'variant_of');
  const categories = [];
  let categoryId = readStoredField(db, 'product', productId, 'categ_id') ?? readStoredField(db, 'product', templateId, 'categ_id');
  while (categoryId && !categories.includes(categoryId)) {
    categories.push(categoryId);
    categoryId = readStoredField(db, 'product.category', categoryId, 'parent_id');
  }
  // [scope, distance from the product's category], or null when the rule is about something else.
  const scopeOf = (rule) => {
    if (rule.categ_id) return categories.includes(rule.categ_id) ? [2, categories.indexOf(rule.categ_id)] : null;
    if (!rule.product_id) return [3, 0];
    if (rule.product_id === productId) return [templateId ? 0 : 1, 0];
    return rule.product_id === templateId ? [1, 0] : null;
  };
  return items
    .map((rule, index) => ({ rule, index, scope: scopeOf(rule) }))
    .filter(({ rule, scope }) => scope && qty >= num(rule.min_qty)
      && (!rule.date_start || rule.date_start <= day) && (!rule.date_end || day <= rule.date_end))
    .sort((a, b) => a.scope[0] - b.scope[0] || num(b.rule.min_qty) - num(a.rule.min_qty) || a.scope[1] - b.scope[1] || b.index - a.index)[0]?.rule;
}

/** Unrounded price of one pricelist, with the rule used, its base price and the result it was based on. */
function evaluate(db, pricelistId, productId, qty, listPrice, day, seen = new Set()) {
  // `seen` ends a loop of pricelists that got past the guard (two offline edits, an import).
  const rule = !seen.has(pricelistId) && findRule(db, read(db, 'product.pricelist', pricelistId)?.items ?? [], productId, qty, day);
  if (!rule) return { price: listPrice };
  const type = ruleType(rule);
  if (type === 'fixed') return { rule, price: num(rule.fixed_price) };
  const inner = basedOnPricelist(rule)
    ? evaluate(db, rule.base_pricelist_id, productId, qty, listPrice, day, new Set([...seen, pricelistId])) : null;
  let base = listPrice;
  if (inner) base = inner.price;
  else if (rule.base === 'cost') base = num(read(db, 'product', productId)?.cost);
  let price = base * (1 + (type === 'markup' ? num(rule.percent) : -num(rule.percent)) / 100);
  if (num(rule.price_round) > 0) price = roundCurrency(price, { rounding: num(rule.price_round) });
  price += num(rule.price_surcharge);
  if (num(rule.price_min_margin)) price = Math.max(price, base + num(rule.price_min_margin));
  if (num(rule.price_max_margin)) price = Math.min(price, base + num(rule.price_max_margin));
  return { rule, price, base, inner };
}

/**
 * The price of `qty` (in the product's stock unit) on `date`, and how a document line shows it: a plain discount rule
 * gives the price before discount and the percentage; any other rule gives `base` = `price` and no discount.
 * `basePrice` is the product's sales price.
 * @returns {{price: number, discount: number, base: number}}
 */
export function priceDetail(db, pricelistId, productId, qty, basePrice, date) {
  const result = evaluate(db, pricelistId, productId, num(qty), basePrice, String(date || currentDay()).slice(0, 10));
  // No rule, or a fixed price: exactly the stored number.
  if (!result.rule || ruleType(result.rule) === 'fixed') return { price: result.price, discount: 0, base: result.price };
  const companyId = read(db, 'product.pricelist', pricelistId).company_id ?? getPropertyCompany() ?? db.settings?.current_company_id ?? 1;
  const currency = findCompanyCurrencyRecord(db, companyId);
  const price = roundCurrency(result.price, currency);
  if (!isPlainDiscount(result.rule)) return { price, discount: 0, base: price };
  // A plain discount on top of a pricelist's plain discount is shown as one discount.
  let from = result;
  while (from.inner?.rule && isPlainDiscount(from.inner.rule)) from = from.inner;
  const discount = from.base > 0 ? Math.round(((from.base - result.price) / from.base) * 10000) / 100 : 0;
  return discount > 0 ? { price, discount, base: roundCurrency(from.base, currency) } : { price, discount: 0, base: price };
}

/** Net unit price of a product on a pricelist (see priceDetail). */
export function priceFor(db, pricelistId, productId, qty, basePrice, date) {
  return priceDetail(db, pricelistId, productId, qty, basePrice, date).price;
}

/** A rule in words, e.g. "13 % discount on sales price - 0.01 rebate · All Products". */
export function ruleSummary(db, rule, companyId = 1) {
  const currency = findCompanyCurrencyRecord(db, companyId);
  const money = (v) => (currency ? formatCurrency(v, currency) : String(v));
  let scope = t('All Products');
  if (rule.categ_id) scope = categoryPath(db, rule.categ_id);
  else if (rule.product_id) scope = read(db, 'product', rule.product_id)?.name ?? '';
  const type = ruleType(rule);
  if (type === 'fixed') return `${t(`Fixed price ${money(num(rule.fixed_price))}`)} · ${scope}`;
  let on = rule.base === 'cost' ? 'product cost' : 'sales price';
  if (basedOnPricelist(rule)) on = read(db, 'product.pricelist', rule.base_pricelist_id)?.name ?? '';
  const label = t(`${num(rule.percent)} % ${type === 'markup' ? 'surcharge' : 'discount'} on ${on}`);
  const fee = num(rule.price_surcharge);
  const extra = fee ? ` ${t(fee > 0 ? `+ ${money(fee)} extra fee` : `- ${money(-fee)} rebate`)}` : '';
  return `${label}${extra} · ${scope}`;
}

/** Names along the "Other Pricelist" rules leading from `pricelist` back to itself, or null. */
function basePricelistLoop(db, pricelist) {
  const seen = new Set();
  const walk = (current, names) => {
    for (const rule of (current.items ?? []).filter(basedOnPricelist)) {
      if (rule.base_pricelist_id === pricelist.id) return [...names, pricelist.name];
      if (seen.has(rule.base_pricelist_id)) continue;
      seen.add(rule.base_pricelist_id);
      const next = (db.records['product.pricelist'] ?? []).find((p) => p.id === rule.base_pricelist_id);
      const found = next && walk(next, [...names, next.name]);
      if (found) return found;
    }
    return null;
  };
  return walk(pricelist, [pricelist.name]);
}

const foreignTo = (base, pricelist) => !!base.company_id && base.company_id !== pricelist.company_id;

function pricelistGuard(db, before, after) {
  for (const rule of after.items ?? []) {
    if (rule.product_id && rule.categ_id) return 'A price rule applies to a product or to a category, not both';
    if (rule.date_start && rule.date_end && rule.date_end < rule.date_start) return 'The end date of a price rule cannot be before its start date';
    if (num(rule.price_round) < 0) return 'The rounding method must be strictly positive.';
    if (num(rule.price_max_margin) && num(rule.price_min_margin) > num(rule.price_max_margin)) return 'The minimum margin should be lower than the maximum margin.';
    if (rule.base === 'pricelist' && ruleType(rule) !== 'fixed' && !rule.base_pricelist_id) return 'A price rule based on another pricelist needs that pricelist';
    if (!basedOnPricelist(rule)) continue;
    const base = read(db, 'product.pricelist', rule.base_pricelist_id);
    if (!base) return 'A price rule based on another pricelist needs that pricelist';
    if (foreignTo(base, after)) return 'A price rule cannot be based on a pricelist of another company';
  }
  if (before && before.company_id !== after.company_id && (db.records['product.pricelist'] ?? [])
    .some((p) => p.id !== after.id && foreignTo(after, p) && (p.items ?? []).some((rule) => basedOnPricelist(rule) && rule.base_pricelist_id === after.id))) {
    return 'A price rule cannot be based on a pricelist of another company';
  }
  // Deleting a pricelist that a rule is based on is refused by the ORM's reference check.
  const loop = basePricelistLoop(db, after);
  return loop ? `Recursive pricelist rules detected: ${loop.join(' ⇒ ')}` : null;
}

const hiddenOnFixed = (rule) => ruleType(rule) === 'fixed';
const ruleFields = {
  product_id: { type: 'many2one', relation: 'product', label: 'Product (empty = all)', hideWhen: (rule) => !!rule.categ_id },
  categ_id: { type: 'many2one', relation: 'product.category', label: 'Product Category', hideWhen: (rule) => !!rule.product_id },
  min_qty: { type: 'float', label: 'Min. Quantity' },
  compute_price: {
    type: 'selection', label: 'Computation', valueFallback: ruleType,
    options: [['discount', 'Discount'], ['markup', 'Surcharge'], ['fixed', 'Fixed Price']],
  },
  base: {
    type: 'selection', label: 'Based on', valueFallback: () => 'list_price', hideWhen: hiddenOnFixed,
    options: [['list_price', 'Sales Price'], ['cost', 'Cost'], ['pricelist', 'Other Pricelist']],
    // As in Odoo, a discount is taken off a price, never off the cost.
    filterOptions: (key, rule) => !(key === 'cost' && ruleType(rule ?? {}) === 'discount'),
  },
  base_pricelist_id: { type: 'many2one', relation: 'product.pricelist', label: 'Other Pricelist', hideWhen: (rule) => hiddenOnFixed(rule) || rule.base !== 'pricelist' },
  percent: { type: 'float', label: 'Discount / Surcharge %', hideWhen: hiddenOnFixed },
  fixed_price: { type: 'monetary', label: 'Fixed Price', hideWhen: (rule) => ruleType(rule) !== 'fixed' },
  price_round: { type: 'float', label: 'Price Rounding', hideWhen: hiddenOnFixed },
  price_surcharge: { type: 'monetary', label: 'Extra Fee', hideWhen: hiddenOnFixed },
  price_min_margin: { type: 'monetary', label: 'Min. Price Margin', hideWhen: hiddenOnFixed },
  price_max_margin: { type: 'monetary', label: 'Max. Price Margin', hideWhen: hiddenOnFixed },
  date_start: { type: 'date', label: 'Start Date' },
  date_end: { type: 'date', label: 'End Date' },
  summary: { type: 'char', label: 'Rule', compute: (rule, db, record) => ruleSummary(db, rule, record?.company_id ?? db.settings?.current_company_id ?? 1) },
};

const newRule = () => ({ product_id: null, min_qty: 1, compute_price: 'discount', base: 'list_price', fixed_price: 0, percent: 10 });

function onRuleChange(line, key, _db, _record, { previous } = {}) {
  // An older rule keeps the type it was read as once someone edits it, so a typed 0 stays a price of 0.
  const rule = line.compute_price ? line : { ...line, compute_price: ruleType(previous ?? line) };
  if (key === 'compute_price') {
    let reset = rule.compute_price === 'discount' && rule.base === 'cost' ? { base: 'list_price' } : {};
    if (rule.compute_price === 'fixed') reset = { base: 'list_price', base_pricelist_id: null, price_round: 0, price_surcharge: 0, price_min_margin: 0, price_max_margin: 0 };
    return { ...rule, percent: 0, fixed_price: 0, ...reset };
  }
  // A hidden pricelist reference would still block deleting that pricelist.
  return key === 'base' && rule.base !== 'pricelist' ? { ...rule, base_pricelist_id: null } : rule;
}

export const pricelistModels = {
  'product.pricelist': {
    label: 'Pricelists',
    fields: {
      name: { type: 'char', label: 'Pricelist Name', required: true },
      items: {
        type: 'one2many',
        label: 'Price Rules',
        fields: ruleFields,
        // Columns no rule uses are left out; a column only some rules use stays empty on the others.
        columnsFor: (record) => {
          const rules = record?.items?.length ? record.items : [newRule()];
          return Object.entries(ruleFields).filter(([, f]) => !f.hideWhen || rules.some((rule) => !f.hideWhen(rule)));
        },
        newLine: newRule,
        onchange: onRuleChange,
      },
      company_id: { type: 'many2one', relation: 'res.company', label: 'Company' },
      sequence: { type: 'integer', label: 'Sequence' },
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ items: [], sequence: 16 }),
    guard: pricelistGuard,
    kanban: { title: 'name', lines: [] },
    list: ['sequence', 'name', 'company_id'],
    form: {
      title: 'name',
      groups: [[], []],
      tabs: [{ label: 'Price Rules', fields: ['items'] }, { label: 'Configuration', fields: ['company_id', 'sequence'] }],
      chatter: true,
    },
  },
};
