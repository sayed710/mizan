// Custom properties on lots and serial numbers, defined per product (Odoo's stock.lot lot_properties).
// The generic properties code (src/properties.js) gives the editor, list columns, filters and server guards.

/** Product: the definition of its lots' properties, edited from a lot form. */
export const extendProductForLotProperties = (base) => ({
  ...base,
  fields: {
    ...base.fields,
    lot_properties_definition: { type: 'properties_definition', label: 'Lot Properties', hidden: true },
  },
});

/** Lot: the values, which follow the product's definition. */
export const extendLotForProperties = (base) => ({
  ...base,
  fields: {
    ...base.fields,
    lot_properties: { type: 'properties', label: 'Properties', definition_record: 'product_id', definition_record_field: 'lot_properties_definition' },
  },
  form: { ...base.form, groups: [...(base.form.groups ?? []), ['lot_properties']] },
});
