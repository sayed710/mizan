// Product variants: one product per combination of a template's attribute values (Odoo product.template / product.product).
// A variant is its own `product` record pointing at its template with `variant_of`, so the template's fields are
// copied to it and kept in step from here.
import { create, read, write } from '../orm.js';
import { models } from '../registry.js';
import { documentCurrency, roundCurrency } from '../money.js';
import { stockUomId } from './uom.js';

/** Odoo's template fields: the same on every variant. A change on the template reaches all of them. */
export const COMMON_FIELDS = [
  'company_id', 'sale_ok', 'purchase_ok', 'available_in_pos', 'can_be_expensed', 'is_favorite', 'type', 'is_storable',
  'categ', 'categ_id', 'pos_categ_ids', 'tag_ids', 'description', 'uom', 'uom_id', 'uom_po_id', 'tracking', 'lot_valuated',
  'cost_method', 'valuation', 'invoice_policy', 'purchase_method', 'sale_delay', 'sale_line_warn_msg', 'purchase_line_warn_msg',
  'description_purchase', 'taxes_id', 'supplier_taxes_id', 'tax_id', 'supplier_tax_id', 'sale_tax', 'purchase_tax',
  'property_account_income_id', 'property_account_expense_id', 'property_stock_valuation_account_id', 'property_stock_journal',
  'route_ids', 'vendor_id', 'landed_cost_ok', 'split_method_landed_cost', 'landed_cost_on_product_ids',
  'use_expiration_date', 'expiration_time', 'use_time', 'removal_time', 'alert_time', 'lot_sequence_id', 'lot_properties_definition',
  'responsible_id', 'property_stock_inventory', 'property_stock_production',
  'description_pickingin', 'description_pickingout', 'description_picking',
  'is_published', 'website_published', 'public_categ_ids', 'website_description', 'ribbon',
];
/** A variant's own fields, never copied over what it has (its name and sales price are derived from the template's). */
export const OWN_FIELDS = [
  'name', 'list_price', 'default_code', 'barcode', 'eta_item_type', 'eta_item_code', 'cost', 'weight', 'volume', 'image',
  'website_sequence', 'qty_available', 'qty_rented', 'reorder_min', 'reorder_max', 'combo_ids', 'attributes',
  'attribute_line_ids', 'attribute_price_ids', 'variant_of', 'variant_values', 'variant_value_ids', 'variant_synced', 'variant_removed',
];
/** Saving any of these on a template brings its variants up to date. */
const TRIGGERS = new Set([...COMMON_FIELDS, 'name', 'list_price', 'attributes', 'attribute_line_ids', 'attribute_price_ids']);
// Fields the model's own rules derive from one another: a change of one sends the template's values of all of them.
const LINKED = [
  ['categ_id', 'cost_method', 'valuation'],
  ['type', 'tracking', 'lot_valuated', 'purchase_method', 'use_expiration_date', 'is_storable'],
  ['taxes_id', 'tax_id', 'sale_tax'],
  ['supplier_taxes_id', 'supplier_tax_id', 'purchase_tax'],
];
// Variants have always been generated with the template's taxes, so an empty tax list is a choice, not a gap.
const NO_BACKFILL = new Set(['taxes_id', 'supplier_taxes_id', 'tax_id', 'supplier_tax_id', 'sale_tax', 'purchase_tax']);
// What stock already moved was counted and valued by: a backfill leaves these on a variant that has history.
const STOCK_FIELDS = new Set(['company_id', 'type', 'is_storable', 'categ_id', 'uom', 'uom_id', 'uom_po_id', 'tracking', 'lot_valuated', 'cost_method', 'valuation']);

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const blank = (v) => v == null || v === '' || (Array.isArray(v) && !v.length);
const rows = (db, model) => db.records[model] ?? [];
const stored = (db, id) => rows(db, 'product').find((p) => p.id === id);
const variantsOf = (db, id) => rows(db, 'product').filter((p) => p.variant_of === id);

/** "Color: Red, Blue; Size: S, M" → [['Red','Blue'], ['S','M']] (empty groups ignored). */
export const parseAttributes = (text = '') => String(text).split(';')
  .map((part) => (part.includes(':') ? part.split(':')[1] : part).split(',').map((v) => v.trim()).filter(Boolean))
  .filter((values) => values.length);

/** Whether a product is a template with variants: only its variants are sold or stocked. */
export const hasVariants = (db, id) => variantsOf(db, id).some((p) => p.active !== false);

/** The error for putting such a template on a sales document, or null. */
export const templateSaleError = (db, id) => (hasVariants(db, id)
  ? `${stored(db, id)?.name} has variants: select one of its variants` : null);

/** Whether stock of a product exists or ever moved. */
export function hasStockHistory(db, id) {
  return Boolean(Number(stored(db, id)?.qty_available))
    || ['stock.valuation.layer', 'stock.lot'].some((model) => rows(db, model).some((r) => r.product_id === id))
    || rows(db, 'stock.quant').some((q) => q.product_id === id && Number(q.quantity))
    || rows(db, 'stock.picking').some((p) => p.state !== 'cancel' && (p.move_ids ?? []).some((m) => m.product_id === id));
}

/** Guard: a template change that would reach the type, tracking, unit or company of a variant holding stock. */
export function variantChangeError(db, before, after) {
  if (!before || after.variant_of) return null;
  const tracked = (before.type ?? 'goods') !== (after.type ?? 'goods') || (before.tracking || 'none') !== (after.tracking || 'none')
    || Boolean(before.is_storable) !== Boolean(after.is_storable) || stockUomId(db, before) !== stockUomId(db, after);
  const company = after.company_id && after.company_id !== before.company_id ? after.company_id : null;
  if (!tracked && !company) return null;
  for (const variant of variantsOf(db, after.id)) {
    if (tracked && hasStockHistory(db, variant.id)) return `${variant.name} has stock moves: its product type, tracking and unit of measure cannot be changed`;
    if (company && ['stock.valuation.layer', 'stock.quant'].some((model) => rows(db, model).some((r) => r.product_id === variant.id && (r.company_id ?? 1) !== company))) {
      return `${variant.name} has stock in another company: its company cannot be changed`;
    }
  }
  return null;
}

const inOrder = (lines) => [...(lines ?? [])].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));

/** Every value combination the template offers now; `ids` is null for the older attribute text. */
function combinations(db, template) {
  const lines = template.attribute_line_ids ?? [];
  const groups = lines.length
    ? inOrder(lines).map((line) => {
      const values = (line.value_ids ?? []).map((id) => read(db, 'product.attribute.value', id));
      if (!line.attribute_id || !values.length || values.some((v) => !v || v.attribute_id !== line.attribute_id)) throw new Error('Select values belonging to each attribute');
      return values;
    })
    : parseAttributes(template.attributes);
  if (!groups.length) return [];
  return groups.reduce((acc, values) => acc.flatMap((c) => values.map((v) => [...c, v])), [[]]).map((combo) => (lines.length
    ? { values: combo.map((v) => v.name), ids: combo.map((v) => v.id).sort((a, b) => a - b) }
    : { values: combo, ids: null }));
}

const matches = (variant, ids, combo) => (combo.ids && ids.length
  ? same([...ids].sort((a, b) => a - b), combo.ids)
  : same(variant.variant_values ?? [], combo.values));

/**
 * A variant's value ids (found by name for one made from the older attribute text), plus the value of each attribute
 * added with a single value: Odoo keeps the variant then.
 */
function valueIds(db, template, variant) {
  const lines = template.attribute_line_ids ?? [];
  const values = (list) => list.map((id) => read(db, 'product.attribute.value', id));
  let own = values(variant.variant_value_ids ?? []);
  if (!own.length && lines.length) {
    const offered = values(lines.flatMap((l) => l.value_ids ?? []));
    own = (variant.variant_values ?? []).reduce((found, name) => [...found,
      offered.find((v) => v?.name === name && !found.some((f) => f?.attribute_id === v.attribute_id))], []);
  }
  if (!own.length || own.some((v) => !v)) return variant.variant_value_ids ?? [];
  const attributes = new Set(own.map((v) => v.attribute_id));
  const added = lines.filter((l) => l.value_ids?.length === 1 && !attributes.has(l.attribute_id));
  return [...own.map((v) => v.id), ...added.map((l) => l.value_ids[0])].sort((x, y) => x - y);
}

/** Variant price: the template's price plus the template's extra price of each of the variant's values. */
function priceOf(db, template, ids) {
  const extra = ids.reduce((sum, id) => sum + (Number((template.attribute_price_ids ?? []).find((l) => l.value_id === id)?.price_extra
    ?? read(db, 'product.attribute.value', id)?.default_extra_price) || 0), 0);
  return roundCurrency((Number(template.list_price) || 0) + extra, documentCurrency(db, template));
}

/**
 * Give the template its own extra price for each value it offers (Odoo product.template.attribute.value), starting
 * from the value's default: a later change of that default leaves existing products as they are.
 */
function withExtraPrices(db, id) {
  const template = stored(db, id);
  const have = new Set((template.attribute_price_ids ?? []).map((l) => l.value_id));
  const added = (template.attribute_line_ids ?? []).flatMap((l) => l.value_ids ?? []).filter((v) => !have.has(v))
    .flatMap((v) => {
      const value = read(db, 'product.attribute.value', v);
      return value ? [{ value_id: v, price_extra: Number(value.default_extra_price) || 0 }] : [];
    });
  if (!added.length) return db;
  const next = { ...template, attribute_price_ids: [...(template.attribute_price_ids ?? []), ...added] };
  return { ...db, records: { ...db.records, product: db.records.product.map((p) => (p.id === id ? next : p)) } };
}

/**
 * What a variant made before the template's fields were kept in step is missing: a field still blank or at the value a
 * new product starts with was never chosen by anyone; any other value was, and stays.
 */
function missingFields(db, template, variant) {
  const initial = models.product.defaults?.(variant.id) ?? {};
  const history = hasStockHistory(db, variant.id);
  const untouched = (k) => blank(variant[k]) || same(variant[k], initial[k]);
  const missing = Object.fromEntries(COMMON_FIELDS
    .filter((k) => !NO_BACKFILL.has(k) && !(history && STOCK_FIELDS.has(k)) && !blank(template[k])
      && untouched(k) && !same(variant[k], template[k]))
    .map((k) => [k, template[k]]));
  // Writing a category clears the costing fields (its onchange), so say what each one is to be.
  if ('categ_id' in missing) {
    for (const k of ['cost_method', 'valuation']) if (!(k in missing)) missing[k] = untouched(k) ? template[k] ?? null : variant[k];
  }
  return missing;
}

/** The template values a change of the template sends to its variants. */
function changedFields(before, template) {
  const changed = new Set(before ? COMMON_FIELDS.filter((k) => !same(before[k], template[k])) : []);
  for (const group of LINKED) {
    if (group.some((k) => changed.has(k))) for (const k of group) if (template[k] !== undefined) changed.add(k);
  }
  return Object.fromEntries([...changed].map((k) => [k, template[k] ?? null]));
}

const variantName = (template, values) => `${template.name} (${values.join(', ')})`;

function newVariant(db, template, combo, index) {
  const copied = Object.fromEntries(COMMON_FIELDS.filter((k) => template[k] !== undefined && k !== 'tax_id' && k !== 'supplier_tax_id').map((k) => [k, template[k]]));
  const taxes = (many, one) => [...(template[many]?.length ? template[many] : template[one] != null ? [template[one]] : [])];
  const code = combo.ids
    ? `${template.default_code || `VAR-${template.id}`}-${combo.ids.join('-')}`
    : template.default_code ? `${template.default_code}-${String(index + 1).padStart(2, '0')}` : '';
  return create(db, 'product', {
    ...copied,
    taxes_id: taxes('taxes_id', 'tax_id'), supplier_taxes_id: taxes('supplier_taxes_id', 'supplier_tax_id'),
    sale_tax: template.sale_tax ?? null, purchase_tax: template.purchase_tax ?? null,
    name: variantName(template, combo.values), default_code: code, list_price: priceOf(db, template, combo.ids ?? []),
    cost: template.cost, weight: template.weight, ...(template.volume === undefined ? {} : { volume: template.volume }), qty_available: 0, reorder_min: 0,
    variant_of: template.id, variant_values: combo.values, ...(combo.ids ? { variant_value_ids: combo.ids } : {}), variant_synced: true,
  }).db;
}

/**
 * Bring a template's variants up to date: with `before` (the template as it was) its changes reach them, with
 * `regenerate` the combinations are created, and those no longer offered are archived (never deleted: documents and
 * stock may name them).
 */
function syncVariants(db, id, before, regenerate) {
  const template = stored(db, id);
  const variants = variantsOf(db, id);
  const combos = regenerate ? combinations(db, template) : null;
  // A combo product has no variants: ones left from before it was a combo stay as they were.
  const inStep = template.type !== 'combo';
  const common = inStep ? changedFields(before, template) : {};
  let next = db;
  const offered = new Set();
  for (const variant of variants) {
    const ids = combos ? valueIds(next, template, variant) : variant.variant_value_ids ?? [];
    const patch = { ...(variant.variant_synced || !inStep ? {} : { ...missingFields(next, template, variant), variant_synced: true }), ...common };
    const combo = combos?.find((c) => matches(variant, ids, c));
    let values = variant.variant_values ?? [];
    if (combo) {
      offered.add(combo);
      values = combo.values;
      if (!same(variant.variant_values, combo.values)) patch.variant_values = combo.values;
      if (!same(variant.variant_value_ids ?? [], combo.ids ?? [])) patch.variant_value_ids = combo.ids ?? [];
      if (variant.variant_removed) Object.assign(patch, { active: true, variant_removed: false });
    } else if (combos && variant.active !== false) {
      Object.assign(patch, { active: false, variant_removed: true });
    }
    if ((before && before.name !== template.name) || patch.variant_values) patch.name = variantName(template, values);
    const price = priceOf(next, template, patch.variant_value_ids ?? variant.variant_value_ids ?? []);
    if (price !== priceOf(next, before ?? template, variant.variant_value_ids ?? [])) patch.list_price = price;
    if (Object.keys(patch).length) next = write(next, 'product', variant.id, patch);
  }
  return (combos ?? []).reduce((acc, combo, index) => (offered.has(combo) ? acc : newVariant(acc, template, combo, index)), next);
}

/** The attribute offer of a template, to tell whether its combinations changed. */
const offer = (template) => JSON.stringify([template.attributes || '', (template.attribute_line_ids ?? []).map((l) => [l.attribute_id, l.value_ids, l.sequence ?? 0])]);

/** The product write hook: saving a template brings its variants in step. */
export function variantsOnWrite(db, after, before, vals) {
  if (!before || after.variant_of || !Object.keys(vals ?? {}).some((k) => TRIGGERS.has(k))) return db;
  const next = withExtraPrices(db, after.id);
  const offered = offer(before) !== offer(after);
  // The first choice of values makes the variants, as in Odoo. A product with stock of its own waits for Generate
  // Variants: from then on only its variants are sold and stocked.
  const first = offered && (after.attribute_line_ids ?? []).some((l) => l.value_ids?.length > 1) && !hasStockHistory(next, after.id);
  if (!first && !variantsOf(next, after.id).length) return next;
  return syncVariants(next, after.id, before, offered);
}

/** Create one product per combination of attribute values; existing variants get what they are missing. */
export function generateVariants(db, template) {
  return syncVariants(withExtraPrices(db, template.id), template.id, null, true);
}

/** The attribute value write hook: variants carry their values' names, in the order of the template's attributes. */
export function renameValueOnVariants(db, value, before) {
  if (!before || before.name === value.name) return db;
  return rows(db, 'product').filter((p) => p.variant_of && p.variant_value_ids?.includes(value.id)).reduce((next, variant) => {
    const template = stored(next, variant.variant_of);
    const names = variant.variant_values ?? [];
    const place = inOrder(template?.attribute_line_ids).findIndex((l) => l.attribute_id === value.attribute_id);
    const index = names[place] === before.name ? place : names.indexOf(before.name);
    if (!template || index < 0) return next;
    const values = names.map((name, i) => (i === index ? value.name : name));
    return write(next, 'product', variant.id, { variant_values: values, ...(variant.name === variantName(template, names) ? { name: variantName(template, values) } : {}) });
  }, db);
}
