// Product variants: one product per combination of a template's attribute values.
import { create, read } from '../orm.js';

/** "Color: Red, Blue; Size: S, M" → [['Red','Blue'], ['S','M']] (empty groups ignored). */
export const parseAttributes = (text = '') => String(text).split(';')
  .map((part) => (part.includes(':') ? part.split(':')[1] : part).split(',').map((v) => v.trim()).filter(Boolean))
  .filter((values) => values.length);

/** Create one product per combination of attribute values (skips combinations that already exist). */
export function generateVariants(db, template) {
  const templateTaxes = { taxes_id: [...(template.taxes_id?.length ? template.taxes_id : template.tax_id != null ? [template.tax_id] : [])], supplier_taxes_id: [...(template.supplier_taxes_id?.length ? template.supplier_taxes_id : template.supplier_tax_id != null ? [template.supplier_tax_id] : [])], sale_tax: template.sale_tax ?? null, purchase_tax: template.purchase_tax ?? null };
  const lines = template.attribute_line_ids ?? [];
  if (lines.length) {
    const groups = [...lines].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).map((line) => {
      const values = (line.value_ids ?? []).map((id) => read(db, 'product.attribute.value', id));
      if (!line.attribute_id || !values.length || values.some((v) => !v || v.attribute_id !== line.attribute_id)) throw new Error('Select values belonging to each attribute');
      return values;
    });
    const combos = groups.reduce((acc, values) => acc.flatMap((c) => values.map((v) => [...c, v])), [[]]);
    const existing = new Set((db.records.product ?? []).filter((p) => p.variant_of === template.id).map((p) => [...(p.variant_value_ids ?? [])].sort((a, b) => a - b).join('|')));
    return combos.reduce((acc, values) => {
      const ids = values.map((v) => v.id).sort((a, b) => a - b);
      if (existing.has(ids.join('|'))) return acc;
      return create(acc, 'product', {
        name: `${template.name} (${values.map((v) => v.name).join(', ')})`,
        default_code: `${template.default_code || `VAR-${template.id}`}-${ids.join('-')}`,
        type: template.type, categ: template.categ, categ_id: template.categ_id, uom: template.uom, uom_id: template.uom_id, uom_po_id: template.uom_po_id,
        list_price: Math.round(((Number(template.list_price) || 0) + values.reduce((s, v) => s + (Number(v.default_extra_price) || 0), 0)) * 100) / 100,
        cost: template.cost, cost_method: template.cost_method, valuation: template.valuation,
        property_account_income_id: template.property_account_income_id, property_account_expense_id: template.property_account_expense_id,
        property_stock_valuation_account_id: template.property_stock_valuation_account_id, property_stock_journal: template.property_stock_journal,
        ...templateTaxes,
        sale_ok: template.sale_ok, purchase_ok: template.purchase_ok, available_in_pos: template.available_in_pos, tag_ids: [...(template.tag_ids ?? [])],
        qty_available: 0, reorder_min: 0, variant_of: template.id, variant_values: values.map((v) => v.name), variant_value_ids: ids,
      }).db;
    }, db);
  }
  const combos = parseAttributes(template.attributes).reduce((acc, values) => acc.flatMap((c) => values.map((v) => [...c, v])), [[]]);
  const existing = new Set((db.records.product ?? []).filter((p) => p.variant_of === template.id).map((p) => (p.variant_values ?? []).join('|')));
  return combos.filter((c) => !existing.has(c.join('|'))).reduce((acc, values, i) => create(acc, 'product', {
    name: `${template.name} (${values.join(', ')})`,
    default_code: template.default_code ? `${template.default_code}-${String(i + 1).padStart(2, '0')}` : '',
    type: template.type, categ: template.categ, uom: template.uom, ...(template.uom_id ? { uom_id: template.uom_id } : {}), ...(template.uom_po_id ? { uom_po_id: template.uom_po_id } : {}), list_price: template.list_price, cost: template.cost,
    ...templateTaxes, qty_available: 0, variant_of: template.id, variant_values: values,
  }).db, db);
}
