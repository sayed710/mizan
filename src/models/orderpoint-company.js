// Model extensions on res.company (horizon_days, days_to_purchase) and mrp.production (warehouse_id).
import { companyModels } from './company.js';
import { workorderModels } from './workorder.js';

export const orderpointForecastModels = {
  get 'res.company'() {
    const base = companyModels['res.company'];
    return {
      ...base,
      fields: {
        ...base.fields,
        horizon_days: { type: 'integer', label: 'Replenishment Horizon (Days)' },
        days_to_purchase: { type: 'integer', label: 'Days to Purchase' },
      },
      guard: (db, before, r, ctx, vals) => {
        const err = base.guard?.(db, before, r, ctx, vals);
        if (err) return err;
        if (r.horizon_days != null && r.horizon_days !== '' && (!Number.isInteger(r.horizon_days) || r.horizon_days < 0)) {
          return 'Replenishment horizon days must be a nonnegative integer';
        }
        if (r.days_to_purchase != null && r.days_to_purchase !== '' && (!Number.isInteger(r.days_to_purchase) || r.days_to_purchase < 0)) {
          return 'Days to purchase must be a nonnegative integer';
        }
        return null;
      },
      form: {
        ...base.form,
        groups: base.form.groups.map((g) => (
          g.includes('inventory_valuation') ? [...g, 'horizon_days', 'days_to_purchase'] : g
        )),
      },
    };
  },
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
