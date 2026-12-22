// What a product says about its transfers and counts (Odoo 20 Inventory tab): notes, responsible, adjustment location.
import { read } from '../orm.js';
import { currentActor, employeeFor } from './actor.js';
import { inventoryFeature } from './inventory-features.js';

const NOTES = { incoming: 'description_pickingin', outgoing: 'description_pickingout', internal: 'description_picking' };

/** The note a product carries for the kind of transfer a line is on. */
export const lineNote = (db, picking, line) => (line?.product_id && read(db, 'product', line.product_id)?.[NOTES[picking?.picking_type]]) || '';

const usable = (location, product) => location?.usage === 'inventory' && location.active !== false
  && (!product.company_id || (location.company_id ?? 1) === product.company_id);

const productFields = {
  responsible_id: { type: 'many2one', relation: 'hr.employee', label: 'Responsible', optional: 'hide' },
  property_stock_inventory: {
    type: 'many2one', relation: 'stock.location', label: 'Inventory Adjustment',
    help: 'Counts of this product move stock from and to this location instead of the company\'s.',
    domain: (location, product) => usable(location, product ?? {}), hideWhen: (_r, db) => !inventoryFeature(db, 'group_stock_multi_locations'),
  },
  description_pickingin: { type: 'text', showLabel: true, label: 'Description for Receipts' },
  description_pickingout: { type: 'text', showLabel: true, label: 'Description for Delivery Orders' },
  description_picking: { type: 'text', showLabel: true, label: 'Description for Internal Transfers' },
};

export function extendProductForInventoryInfo(base) {
  return {
    ...base,
    fields: { ...base.fields, ...productFields },
    createDefaults: (db, vals) => ({ responsible_id: employeeFor(db, currentActor()?.login)?.id ?? null, ...base.createDefaults?.(db, vals) }),
    guard: (db, before, r) => base.guard?.(db, before, r)
      || (r.property_stock_inventory && r.property_stock_inventory !== before?.property_stock_inventory && !usable(read(db, 'stock.location', r.property_stock_inventory), r)
        ? 'Select an active inventory loss location of the product\'s company' : null),
    form: { ...base.form, tabs: [...base.form.tabs, { label: 'Inventory', when: (r) => r?.type === 'goods', groups: [
      { title: 'Logistics', fields: ['responsible_id', 'property_stock_inventory'] },
      { title: 'Descriptions', fields: Object.values(NOTES) },
    ] }] },
  };
}

/** Transfer lines show the product's note for their kind of transfer, once one of them has any. */
export function extendPickingForLineNotes(base) {
  const lines = base.fields.move_ids;
  const description = { type: 'text', label: 'Description', readonly: true, compute: (line, db, picking) => lineNote(db, picking, line) };
  return { ...base, fields: { ...base.fields, move_ids: {
    ...lines,
    columnsFor: (picking, db) => lines.columnsFor(picking, db).filter(([key]) => key !== 'description' || (picking?.move_ids ?? []).some((l) => lineNote(db, picking, l))),
    fields: Object.fromEntries(Object.entries(lines.fields).flatMap(([key, field]) => (key === 'product_id' ? [[key, field], ['description', description]] : [[key, field]]))),
  } } };
}
