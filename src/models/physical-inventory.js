// Product Update Quantity goes through the quants (Physical Inventory), like every other count.
import { parseAmount } from './common.js';
import { productConfigModels } from './productconfig.js';
import { quantityUpdateQuant, updateProductQuantity } from './quant.js';

/**
 * Odoo's Update Quantity opens the product's quants. A product held in one untracked quant keeps the quick prompt,
 * which counts that quant (Odoo product _inverse_qty_available); stock in several locations or lots opens the list.
 */
function updateQuantity(db, r) {
  if (!quantityUpdateQuant(db, r.id)) return { db, go: `#/inventory/physical-inventory?view=list&rel=product_id:${r.id}` };
  const input = prompt('New on-hand quantity', String(r.qty_available ?? 0));
  if (input == null || String(input).trim() === '') return { db };
  const qty = parseAmount(input);
  if (!(qty >= 0)) throw new Error(`"${input}" is not a valid quantity`);
  return { db: updateProductQuantity(db, r.id, qty) };
}

export const physicalInventoryModels = {
  // Built on the product-configuration product, the last one in the module order.
  get product() {
    const base = productConfigModels.product;
    return { ...base, form: { ...base.form, buttons: base.form.buttons.map((b) => (b.label === 'Update Quantity' ? { ...b, run: updateQuantity } : b)) } };
  },
};
