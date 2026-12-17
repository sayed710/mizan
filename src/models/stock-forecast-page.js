// What the Forecasted page shows around its lines: the warehouses to choose from, the summary and the footer.
import { read, search } from '../orm.js';
import { today } from './common.js';
import { currentCompany } from './company.js';
import { computeLeadDays } from './orderpoint-forecast.js';
import { forecastScope, mainWarehouseId } from './stock-forecast-flows.js';
import { lineToStockQty } from './uom.js';
import { unpricedUnitCost } from './valuation.js';

const EPS = 1e-8;
const RFQ_STATES = ['draft', 'sent', 'to approve'];
const QUOTATION_STATES = ['draft', 'sent'];

/** The active warehouses of the current company, in their order. */
export const forecastWarehouses = (db) => search(db, 'stock.warehouse')
  .filter((w) => w.active !== false && (w.company_id ?? 1) === currentCompany(db))
  .sort((a, b) => (Number(a.sequence) || 0) - (Number(b.sequence) || 0) || a.id - b.id);

/** The warehouse a page address asks for, or the first one when it names none that can be shown. */
export const forecastWarehouse = (db, id) => {
  const all = forecastWarehouses(db);
  return all.find((w) => w.id === id) ?? all[0] ?? null;
};

/** The quantity of a product on quotations of one kind that deliver from, or to, the warehouse. */
function quotedQty(db, model, states, product, company, warehouseId) {
  const main = mainWarehouseId(db, company);
  let total = 0;
  for (const order of db.records[model] ?? []) {
    if ((order.company_id ?? 1) !== company || !states.includes(order.state) || order.dropship_partner_id) continue;
    if (warehouseId && (order.warehouse_id ?? main) !== warehouseId) continue;
    for (const l of order.order_line ?? []) if (l.product_id === product.id) total += lineToStockQty(db, l, product);
  }
  return total;
}

/** Days to get more of the product into the warehouse, by its reordering rule or the one it would have. */
function replenishDays(db, product, warehouse, company, at) {
  const rule = { product_id: product.id, warehouse_id: warehouse.id, location_id: warehouse.lot_stock_id, company_id: company };
  const own = search(db, 'stock.warehouse.orderpoint').find((op) => op.product_id === product.id && op.location_id === warehouse.lot_stock_id && op.active !== false);
  return computeLeadDays(db, own ?? rule, at);
}

/** What the stock is worth: each lot at its own cost when lots are valued, else at the cost of the company's stock. */
function valueOnHand(db, product, onHand, company, warehouseId) {
  const unitCost = unpricedUnitCost(db, product, company);
  const quants = product.lot_valuated ? (db.records['stock.quant'] ?? []).filter((q) => q.product_id === product.id) : [];
  if (!quants.length) return onHand * unitCost;
  const { places } = forecastScope(db, company, warehouseId);
  return quants.filter((q) => (q.company_id ?? 1) === company && places.has(q.location_id))
    .reduce((sum, q) => sum + (Number(q.quantity) || 0) * (q.lot_id ? Number(read(db, 'stock.lot', q.lot_id)?.cost) || 0 : unitCost), 0);
}

/** The page's own numbers, from the report header of the same product and warehouse. */
export function forecastSummary(db, header, { warehouse = null, asOf = today() } = {}) {
  const { product } = header;
  const company = warehouse?.company_id ?? currentCompany(db);
  const rfq = quotedQty(db, 'purchase.order', RFQ_STATES, product, company, warehouse?.id);
  const quoted = quotedQty(db, 'sale.order', QUOTATION_STATES, product, company, warehouse?.id);
  const pending = header.forecasted + header.draftIncoming - header.draftOutgoing + rfq - quoted;
  return {
    value: valueOnHand(db, product, header.onHand, company, warehouse?.id),
    leadDays: warehouse ? replenishDays(db, product, warehouse, company, asOf) : null,
    footer: [
      { label: 'Forecasted Inventory', qty: header.forecasted, total: true },
      ...[['Incoming Draft Transfer', header.draftIncoming], ['Outgoing Draft Transfer', -header.draftOutgoing], ['Incoming Draft RFQ', rfq], ['Outgoing Draft Sales Orders', -quoted]]
        .filter(([, qty]) => Math.abs(qty) > EPS).map(([label, qty]) => ({ label, qty })),
      { label: 'Forecasted with Pending', qty: pending, total: true },
    ],
  };
}
