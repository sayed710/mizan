// Receipt values adjusted inside a synced diff: each one is booked again on the server's data and compared.
import { read } from './orm.js';
import { findLotByName } from './models/lot-valuation.js';
import { adjustReceiptValue } from './models/valuation-adjustments.js';

/** The receipt value adjustments among the diff's new layers. */
export const valueAdjustments = (layers) => layers.filter((layer) => layer.value_adjustment)
  .map((layer) => ({ adjusted: true, products: [layer.product_id], layer }));

/** Adjust the value of one receipt line again, on the client's date. */
export function replayValueAdjustment(db, { layer }, staged) {
  const lot = layer.lot_id ? read(staged, 'stock.lot', layer.lot_id) : null;
  return adjustReceiptValue(db, { id: layer.picking_id }, {
    productId: layer.product_id, lotId: lot ? findLotByName(db, lot.product_id, lot.name, lot.company_id ?? 1)?.id ?? null : null,
    value: layer.new_value, description: layer.description, date: layer.date,
  });
}
