import { getActiveCompany, read } from '../orm.js';
import { round } from '../money.js';
import { history } from './valuation.js';

const defaultCompanyId = (db) => getActiveCompany() ?? db.settings?.current_company_id ?? 1;

/**
 * Build the unit cost history rows for a stockable product in one company, ordered oldest first.
 * Rows reflect what each valuation layer booked without rewriting earlier rows.
 */
export function unitCostHistory(db, productId, { companyId, lotId = null } = {}) {
  const id = Number(productId);
  if (!id) return [];
  const company = companyId ?? defaultCompanyId(db);
  const rows = history(db, id, company, lotId);
  let totalQty = 0;
  let totalValue = 0;
  return rows.map((l) => {
    const addedQty = Number(l.quantity) || 0;
    const addedValue = Number(l.value) || 0;
    totalQty = Number((totalQty + addedQty).toPrecision(12));
    totalValue = round(totalValue + addedValue);
    const unitCost = totalQty > 1e-8 ? totalValue / totalQty : (Number(l.unit_cost) || 0);
    const lot = l.lot_id != null ? read(db, 'stock.lot', l.lot_id) : null;
    return {
      id: l.id,
      layerId: l.id,
      reference: l.reference || l.description || '',
      date: l.date || '',
      kind: l.value_adjustment ? 'value_adjustment' : l.kind || '',
      lotId: l.lot_id ?? null,
      lotName: lot?.name || '',
      addedQty,
      addedValue,
      totalQty,
      totalValue,
      unitCost,
      description: l.description || '',
      pickingId: l.picking_id ?? null,
    };
  });
}
