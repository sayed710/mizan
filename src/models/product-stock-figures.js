// Product stock figures (Odoo stock product.py _compute_quantities): On Hand's companions Free To Use, Incoming,
// Outgoing and Forecasted, read for the whole company or, like Odoo's `warehouse_id` / `location` context, for some
// warehouses or locations; the Forecasted smart button; and the Inventory > Stock list (product_product_stock_tree).
import { forecastHref, warehouseOfLocation } from './forecast-pool.js';
import { productQuantities } from './stock-forecast-report.js';

/** A context value as a list: Odoo accepts one id or name, or a list of them. */
const asList = (value) => (value == null || value === false || value === '' ? [] : Array.isArray(value) ? value : [value]);

/** Ids of the records named by ids or by part of their name (Odoo `_search_ids`: an integer is an id, text is `ilike`). */
function searchIds(db, model, values, nameFields) {
  const ids = new Set();
  const rows = db.records[model] ?? [];
  for (const item of values) {
    if (Number.isInteger(item)) { ids.add(item); continue; }
    const text = String(item).toLowerCase();
    for (const r of rows) if (nameFields.some((f) => r[f] && String(r[f]).toLowerCase().includes(text))) ids.add(r.id);
  }
  return ids;
}

/**
 * Where the stock figures are read (Odoo `_get_domain_locations`): `null` for every location of the company, else
 * `{ warehouseId }` or `{ locationIds }`. The context is `db.context` (`warehouse_id` or `search_warehouse`, `location` or
 * `search_location`). With both, only the locations inside one of the warehouses count; none left means nothing counts.
 */
export function stockFigureScope(db, context = db?.context) {
  const warehouses = asList(context?.warehouse_id || context?.search_warehouse);
  const locations = asList(context?.location || context?.search_location);
  if (!warehouses.length && !locations.length) return null;
  const warehouseIds = warehouses.length ? searchIds(db, 'stock.warehouse', warehouses, ['name', 'code']) : null;
  if (!locations.length) {
    if (warehouseIds.size === 1) return { warehouseId: [...warehouseIds][0] };
    // Several warehouses: the internal locations of each, which is what one warehouse counts.
    const locationIds = (db.records['stock.location'] ?? [])
      .filter((l) => l.usage === 'internal' && warehouseIds.has(warehouseOfLocation(db, l.id)))
      .map((l) => l.id);
    return { locationIds };
  }
  let locationIds = [...searchIds(db, 'stock.location', locations, ['name', 'barcode'])];
  if (warehouseIds) locationIds = locationIds.filter((id) => warehouseIds.has(warehouseOfLocation(db, id)));
  return { locationIds };
}

/**
 * Odoo's quantity fields of a product, read in `db.context` (see stockFigureScope). They are the numbers of the
 * Forecasted report: `virtual_available` = on hand + incoming - outgoing, `free_qty` = usable on hand - reserved.
 */
export function productStockFigures(db, productId, context = db?.context) {
  const scope = stockFigureScope(db, context);
  const q = productQuantities(db, productId, scope ?? {});
  return { qty_available: q.onHand, free_qty: q.free, incoming_qty: q.incoming, outgoing_qty: q.outgoing, virtual_available: q.forecasted };
}

/**
 * The warehouse the Forecasted page opens on. Odoo's report (stock_forecasted.py `_get_warehouse`) is always about one
 * warehouse, taken from the context's `warehouse_id`, so a single warehouse named in the context wins, with or without a
 * location. A location context alone opens the warehouse holding those locations when they all sit in one; otherwise
 * the page picks its default warehouse, as Odoo does.
 */
function contextWarehouse(db) {
  const context = db?.context;
  const warehouses = asList(context?.warehouse_id || context?.search_warehouse);
  if (warehouses.length) {
    const ids = searchIds(db, 'stock.warehouse', warehouses, ['name', 'code']);
    return ids.size === 1 ? [...ids][0] : null;
  }
  const locationIds = stockFigureScope(db, context)?.locationIds ?? [];
  const owners = new Set(locationIds.map((id) => warehouseOfLocation(db, id) ?? null));
  return owners.size === 1 ? [...owners][0] : null;
}

/** On Hand in the current context (Odoo's qty_available read with `warehouse_id` / `location`); the stored quantity stays as it is. */
const onHandInContext = (r, db) => (db ? productStockFigures(db, r.id).qty_available : Number(r.qty_available) || 0);

/** Odoo show_forecasted_qty_status_button: a goods product that tracks its inventory. */
const tracksInventory = (r) => Boolean(r?.id) && r.type === 'goods' && r.is_storable !== false;

const figureField = (key, label, optional) => ({
  type: 'float', label, readonly: true, optional, lazy: true, compute: (r, db) => productStockFigures(db, r.id)[key],
});

/** The product with its stock figures in the current context, the stock filters and the Forecasted smart button. */
export function extendProductForStockFigures(product) {
  return {
    ...product,
    fields: {
      ...product.fields,
      free_qty: figureField('free_qty', 'Free to Use', 'hide'),
      incoming_qty: figureField('incoming_qty', 'Incoming', 'hide'),
      outgoing_qty: figureField('outgoing_qty', 'Outgoing', 'hide'),
      virtual_available: figureField('virtual_available', 'Forecasted', 'hide'),
    },
    filters: [
      ...(product.filters ?? []),
      [
        // Odoo searches qty_available in the context (product.py _search_qty_available), not the stored number.
        { id: 'real_stock_available', label: 'Available Products', fn: (r, db) => onHandInContext(r, db) > 0 },
        { id: 'real_stock_negative', label: 'Negative Forecasted Quantity', fn: (r, db) => (db ? productStockFigures(db, r.id).virtual_available : Number(r.virtual_available)) < 0 },
      ],
    ],
    form: {
      ...product.form,
      smart: [
        ...(product.form?.smart ?? []).filter((s) => s.label !== 'Forecasted'),
        {
          label: 'Forecasted', valueField: 'virtual_available', format: 'number', when: tracksInventory,
          // forecastHref is a full hash; the form adds its own `#/`.
          target: (r, db) => forecastHref(r.id, db ? contextWarehouse(db) : null).replace(/^#\//, ''),
        },
      ],
    },
  };
}

/** Inventory > Stock (Odoo action_product_stock_view with product_product_stock_tree): storable goods and their figures. */
export const stockReportView = {
  domain: (r) => r.type === 'goods' && r.is_storable !== false,
  list: ['name', 'categ', 'qty_available', 'free_qty', 'incoming_qty', 'outgoing_qty', 'virtual_available', 'uom_id'],
  listFields: {
    categ: { optional: 'hide' },
    // The column reads On Hand in the context like its companions; product.qty_available itself stays the stored quantity.
    qty_available: { optional: undefined, compute: onHandInContext },
    free_qty: { optional: undefined },
    incoming_qty: { optional: 'show' },
    outgoing_qty: { optional: 'show' },
    virtual_available: { optional: 'hide' },
  },
  listLabels: { name: 'Product' },
  defaults: { type: 'goods', is_storable: true },
  emptyHelp: { title: 'No stock to show', text: 'Create some storable products to see their stock info in this view.' },
};

export const productStockFigureModels = (base) => ({
  get product() { return extendProductForStockFigures(base.product); },
});
