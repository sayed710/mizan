// Scrap (delegated to scrap.js) and Unbuild (a product back into its components).
import { read, write } from '../orm.js';
import { today, pad } from './common.js';
import { moveValued } from './valuation.js';
import { explode } from './more.js';
import { round as round2 } from '../money.js';
import { scrapModels, validateScrap } from './scrap.js';
import { moProductionLocation, productionCounterpart, productionLocationFor } from './production-location.js';

export { validateScrap };

/** Unbuild: consume the finished product and put its components back in stock, per its bill of materials. */
export function unbuild(db, order, date = today()) {
  if (order.state === 'done') throw new Error('This unbuild order is already done');
  const product = read(db, 'product', order.product_id);
  const qty = Number(order.product_qty) || 0;
  if (!(qty > 0)) throw new Error('The quantity to unbuild must be positive');
  if (product?.type === 'goods' && (Number(product.qty_available) || 0) < qty) throw new Error(`Only ${Number(product.qty_available) || 0} ${product.name} in stock`);
  const { move_raw } = explode(db, { bom_id: order.bom_id, product_qty: qty });
  const back = move_raw.map((m) => ({ product_id: m.product_id, qty: round2(m.to_consume) }));
  // Odoo mrp.unbuild: the product goes to its production location; components come back from the order's, or else
  // from each component's own production location. Each is booked against its location's account.
  const company = order.company_id ?? 1;
  const options = { date, reference: order.name, company_id: company };
  const mo = order.production_id ? read(db, 'mrp.production', order.production_id) : null;
  const from = mo && moProductionLocation(db, mo);
  const via = (location) => ({ valuation_options: productionCounterpart(db, location, company) });
  const next = moveValued(
    moveValued(db, [{ product_id: order.product_id, qty, ...via(productionLocationFor(db, product, company)) }], -1, options),
    back.map((m) => ({ ...m, ...via(from || productionLocationFor(db, read(db, 'product', m.product_id), company)) })), 1, options,
  );
  return write(next, 'mrp.unbuild', order.id, { state: 'done', date_done: date, components: back });
}

export const mrpModels = {
  'stock.scrap': scrapModels['stock.scrap'],

  'mrp.unbuild': {
    label: 'Unbuild Orders',
    fields: {
      name: { type: 'char', label: 'Reference', readonly: true },
      product_id: { type: 'many2one', relation: 'product', label: 'Product', required: true },
      bom_id: { type: 'many2one', relation: 'mrp.bom', label: 'Bill of Materials', required: true },
      product_qty: { type: 'float', label: 'Quantity' },
      production_id: { type: 'many2one', relation: 'mrp.production', label: 'Manufacturing Order' },
      components: {
        type: 'one2many', label: 'Recovered Components', readonly: true,
        fields: { product_id: { type: 'many2one', relation: 'product', label: 'Product' }, qty: { type: 'float', label: 'Quantity' } },
        newLine: () => ({ product_id: null, qty: 0 }),
      },
      date_done: { type: 'date', label: 'Date', readonly: true },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['done', 'Done']] },
    },
    defaults: (id) => ({ name: `UB/${pad(id)}`, product_qty: 1, state: 'draft', components: [] }),
    onchange: (r, key, db) => {
      if (key !== 'product_id' || !r.product_id) return {};
      const bom = (db.records['mrp.bom'] ?? []).find((b) => b.product_id === r.product_id);
      return bom ? { bom_id: bom.id } : {};
    },
    kanban: { title: 'name', lines: ['product_id', 'product_qty'], badge: 'state' },
    list: ['date_done', 'name', 'product_id', 'product_qty', 'state'],
    form: {
      statusbar: 'state',
      lockedWhen: (r) => r.state === 'done',
      buttons: [{ label: 'Unbuild', primary: true, when: (r) => r.state === 'draft', run: (db, r) => ({ db: unbuild(db, r) }) }],
      title: 'name',
      groups: [['product_id', 'bom_id', 'product_qty'], ['production_id', 'date_done']],
      tabs: [{ label: 'Recovered Components', fields: ['components'] }],
      chatter: true,
    },
  },
};
