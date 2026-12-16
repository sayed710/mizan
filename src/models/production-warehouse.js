// Warehouse of a manufacturing order, so a reordering rule counts only the orders of its own warehouse.
import { workorderModels } from './workorder.js';

export const productionWarehouseModels = {
  get 'mrp.production'() {
    const base = workorderModels['mrp.production'];
    return {
      ...base,
      fields: {
        ...base.fields,
        warehouse_id: { type: 'many2one', relation: 'stock.warehouse', label: 'Warehouse' },
      },
    };
  },
};
