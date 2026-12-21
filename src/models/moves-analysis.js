// Moves Analysis (Odoo 20 Inventory > Reporting > Moves Analysis: `stock.move` in the pivot and graph views of
// `stock.stock_move_action`, with the stock_account Value and Remaining measures). Mizan keeps moves as the lines
// of a transfer (`stock.picking.move_ids`), so this is a read-only model computed from them, one row per line, like
// Purchase Analysis (purchaseReport.js). Moves History (inventory-moves.js) lists the same lines one by one.
import { monthFilters } from './common.js';
import { buildScrapPickingIds, doneQty, moveKind } from './inventory-moves.js';
import { heldQty } from './picking.js';
import { pickingTypeOf } from './picking-type.js';
import { lineDestination } from './putaway.js';
import { uomForLegacy } from './uom.js';

const number = (n) => Number(n) || 0;
// Odoo's Incoming and Outgoing filters: stock enters or leaves the company's internal and transit locations.
const STOCKED = ['internal', 'transit'];
const ro = (def) => ({ ...def, readonly: true });

/** A line's done quantity once its transfer is done; before that, the quantity entered or reserved (Odoo's `quantity`). */
function lineQuantity(picking, line) {
  if (picking.state === 'done') return doneQty(line);
  if (picking.state === 'cancel') return 0;
  if (line.quantity != null && line.quantity !== '') return number(line.quantity);
  return heldQty(picking, line);
}

const ZERO = Object.freeze({ value: 0, remaining_qty: 0, remaining_value: 0 });
const addInto = (sum, layer) => {
  sum.value += number(layer.value);
  sum.remaining_qty += number(layer.remaining_qty);
  sum.remaining_value += number(layer.remaining_value);
};

/**
 * Valuation of transfer lines from the layers they made (Odoo's stock_account `value`, `remaining_qty` and
 * `remaining_value` on the move, read from the move's own layers). A layer names its line by `picking_line` (the
 * line's index in `move_ids`), so a line keeps its own cost and what FIFO left of it. Layers made before lines were
 * named carry only the transfer and product: those are shared out between the transfer's lines of that product in
 * proportion to their done quantities (equally when none).
 */
function valuationIndex(records) {
  const pickings = new Map((records['stock.picking'] ?? []).map((p) => [p.id, p]));
  const byLine = new Map();
  const byProduct = new Map();
  for (const layer of records['stock.valuation.layer'] ?? []) {
    if (layer.picking_id == null || layer.product_id == null) continue;
    const ref = layer.picking_line;
    const line = Number.isInteger(ref) ? pickings.get(layer.picking_id)?.move_ids?.[ref] : null;
    const key = line && line.product_id === layer.product_id ? `${layer.picking_id}|${ref}` : `${layer.picking_id}|p${layer.product_id}`;
    const target = line && line.product_id === layer.product_id ? byLine : byProduct;
    const sum = target.get(key) ?? { value: 0, remaining_qty: 0, remaining_value: 0 };
    addInto(sum, layer);
    target.set(key, sum);
  }
  return { byLine, byProduct };
}

/** Each product's line count and done quantity on one transfer, worked out once per transfer. */
function productTotals(lines) {
  const totals = new Map();
  for (const l of lines) {
    const t = totals.get(l.product_id) ?? { count: 0, done: 0 };
    t.count += 1;
    t.done += doneQty(l);
    totals.set(l.product_id, t);
  }
  return totals;
}

function lineValuation(picking, line, index, totals, { byLine, byProduct }) {
  if (picking.state !== 'done') return ZERO;
  const own = byLine.get(`${picking.id}|${index}`);
  const shared = byProduct.get(`${picking.id}|p${line.product_id}`);
  if (!own && !shared) return ZERO;
  const out = { value: 0, remaining_qty: 0, remaining_value: 0 };
  if (own) addInto(out, own);
  if (shared) {
    const { count, done } = totals.get(line.product_id) ?? { count: 1, done: 0 };
    const ratio = count === 1 ? 1 : done ? doneQty(line) / done : 1 / count;
    out.value += shared.value * ratio;
    out.remaining_qty += shared.remaining_qty * ratio;
    out.remaining_value += shared.remaining_value * ratio;
  }
  return out;
}

/** The usage of a line end, reading a missing receipt source as the vendor and a missing delivery destination as the customer. */
function usageOf(loc, picking, end) {
  if (loc?.usage) return loc.usage;
  if (end === 'from' && picking.picking_type === 'incoming') return 'supplier';
  if (end === 'to' && picking.picking_type === 'outgoing') return 'customer';
  return loc ? null : (picking.picking_type === 'internal' ? 'internal' : null);
}

/**
 * Read-only rows of Moves Analysis: one per transfer line of a goods product, in every company (the ORM keeps those
 * of the active one). Quantities are in the product's unit, as transfer lines are. `product_qty` is the demand and
 * `quantity_product_uom` the done quantity (entered or reserved while the transfer is open). `value` is signed like
 * valuation layers: positive into stock, negative out of it, 0 while the transfer is not done.
 */
export function movesAnalysisLines(db) {
  const records = db.records ?? {};
  const products = new Map((records.product ?? []).map((p) => [p.id, p]));
  const locById = new Map((records['stock.location'] ?? []).map((l) => [l.id, l]));
  const scrapIds = buildScrapPickingIds({ records }, null, locById);
  const valuation = valuationIndex(records);
  // Tracked lines may keep only the lot's name until a lot record carries it, as Moves History reads them.
  const lotByName = new Map();
  for (const lot of records['stock.lot'] ?? []) lotByName.set(`${lot.company_id ?? 1}|${lot.product_id}|${lot.name}`, lot.id);
  const rows = [];
  for (const p of records['stock.picking'] ?? []) {
    const lines = p.move_ids ?? [];
    if (!lines.length) continue;
    const companyId = p.company_id ?? 1;
    const totals = p.state === 'done' ? productTotals(lines) : null;
    let typeId;
    try { typeId = pickingTypeOf(db, p) ?? null; } catch { typeId = p.picking_type_id ?? null; }
    lines.forEach((line, index) => {
      const product = products.get(line.product_id);
      if (!product || product.type !== 'goods') return;
      const done = p.state === 'done';
      const date = (done ? p.date_done || line.date || p.scheduled_date : line.date || p.scheduled_date) || null;
      const day = date ? String(date).slice(0, 10) : null;
      const fromId = line.location_id ?? p.location_id ?? null;
      const toId = lineDestination(p, line) ?? null;
      const from = fromId != null ? locById.get(fromId) : null;
      const to = toId != null ? locById.get(toId) : null;
      const kind = moveKind(p, from, to, scrapIds);
      const share = lineValuation(p, line, index, totals, valuation);
      const lotId = line.lot_id ?? (line.lot_name ? lotByName.get(`${companyId}|${product.id}|${line.lot_name}`) ?? null : null);
      rows.push({
        id: p.id * 10000 + index + 1,
        picking_id: p.id,
        reference: p.name || p.origin || `#${p.id}`,
        origin: p.origin || '',
        picking_type_id: typeId,
        date: day,
        date_day: day,
        date_week: day,
        date_month: day,
        state: p.state || 'draft',
        product_id: product.id,
        product_category_id: product.categ_id ?? null,
        product_uom_id: product.uom_id ?? uomForLegacy(db, product.uom || 'unit')?.id ?? null,
        lot_id: lotId,
        location_id: fromId,
        location_dest_id: toId,
        location_usage: usageOf(from, p, 'from'),
        location_dest_usage: usageOf(to, p, 'to'),
        partner_id: p.partner_id ?? null,
        company_id: companyId,
        is_inventory: kind === 'inventory',
        is_scrap: kind === 'scrap',
        product_qty: number(line.qty),
        quantity_product_uom: lineQuantity(p, line),
        value: share.value,
        remaining_qty: share.remaining_qty,
        remaining_value: share.remaining_value,
      });
    });
  }
  return rows;
}

const isIncoming = (r) => !STOCKED.includes(r.location_usage) && STOCKED.includes(r.location_dest_usage);
const isOutgoing = (r) => STOCKED.includes(r.location_usage) && !STOCKED.includes(r.location_dest_usage);
const STATES = [['draft', 'Draft'], ['waiting', 'Waiting'], ['ready', 'Ready'], ['done', 'Done'], ['cancel', 'Cancelled']];
const USAGES = [['supplier', 'Vendor'], ['view', 'Virtual'], ['internal', 'Internal'], ['customer', 'Customer'], ['inventory', 'Inventory Loss'], ['production', 'Production'], ['transit', 'Transit']];

export const movesAnalysisModels = {
  'stock.move.analysis': {
    label: 'Moves Analysis',
    readonly: true,
    records: movesAnalysisLines,
    openHash: (r) => (r?.picking_id ? `#/open/stock.picking/${r.picking_id}` : null),
    // Odoo opens the action on the pivot (dates by month down, operation types across), then the graph and list.
    views: ['pivot', 'graph', 'list'],
    pivot: { row: 'date_month', col: 'picking_type_id', measure: 'product_qty' },
    graph: { groupBy: 'product_id', measure: 'product_qty' },
    searchFields: ['product_id', 'reference', 'origin', 'location_id', 'location_dest_id', 'partner_id', 'picking_id', 'lot_id'],
    filters: [
      [
        { id: 'ready', label: 'Ready', fn: (r) => r.state === 'ready' },
        { id: 'future', label: 'To Do', fn: (r) => ['waiting', 'ready'].includes(r.state) },
        { id: 'done', label: 'Done', fn: (r) => r.state === 'done' },
      ],
      [
        { id: 'incoming', label: 'Incoming', fn: isIncoming },
        { id: 'outgoing', label: 'Outgoing', fn: isOutgoing },
        { id: 'inventory', label: 'Inventory', fn: (r) => r.is_inventory },
      ],
      [{ id: 'scrapped', label: 'Scrapped', fn: (r) => r.is_scrap }],
      [{ id: 'remaining', label: 'Remaining', fn: (r) => Math.abs(number(r.remaining_qty)) > 1e-8 }],
      monthFilters('date', 'Date'),
    ],
    defaultFilters: ['done'],
    groupBys: ['product_id', 'product_category_id', 'picking_type_id', 'picking_id', 'location_id', 'location_dest_id', 'partner_id', 'state', 'company_id', 'date_month', 'date_week', 'date_day'],
    list: ['date', 'reference', 'product_id', 'lot_id', 'location_id', 'location_dest_id', 'product_qty', 'quantity_product_uom', 'product_uom_id', 'company_id', 'value', 'state'],
    form: {
      title: 'reference',
      lockedWhen: () => true,
      groups: [
        ['reference', 'picking_id', 'picking_type_id', 'origin', 'date', 'state', 'partner_id', 'company_id'],
        ['product_id', 'product_category_id', 'lot_id', 'location_id', 'location_dest_id', 'product_qty', 'quantity_product_uom', 'product_uom_id', 'value', 'remaining_qty', 'remaining_value'],
      ],
    },
    fields: {
      reference: ro({ type: 'char', label: 'Reference' }),
      origin: ro({ type: 'char', label: 'Source Document', optional: 'hide' }),
      picking_id: ro({ type: 'many2one', relation: 'stock.picking', label: 'Transfer', optional: 'hide' }),
      picking_type_id: ro({ type: 'many2one', relation: 'stock.picking.type', label: 'Operation Type', optional: 'hide' }),
      date: ro({ type: 'date', label: 'Date', help: 'Scheduled date until move is done, then date of actual move processing' }),
      // The same date grouped by day, week or month (Odoo's date:day / date:week / date:month group-bys).
      date_day: ro({ type: 'date', label: 'Date: Day', groupInterval: 'day', hidden: true }),
      date_week: ro({ type: 'date', label: 'Date: Week', groupInterval: 'week', hidden: true }),
      date_month: ro({ type: 'date', label: 'Date: Month', hidden: true }),
      state: ro({ type: 'selection', label: 'Status', options: STATES }),
      product_id: ro({ type: 'many2one', relation: 'product', label: 'Product' }),
      product_category_id: ro({ type: 'many2one', relation: 'product.category', label: 'Product Category', optional: 'hide' }),
      product_uom_id: ro({ type: 'many2one', relation: 'uom.uom', label: 'Unit', optional: 'show' }),
      lot_id: ro({ type: 'many2one', relation: 'stock.lot', label: 'Lot/Serial Number', optional: 'hide' }),
      location_id: ro({ type: 'many2one', relation: 'stock.location', label: 'Source Location', optional: 'show' }),
      location_dest_id: ro({ type: 'many2one', relation: 'stock.location', label: 'Destination Location', optional: 'show' }),
      location_usage: ro({ type: 'selection', label: 'Source Location Type', options: USAGES, hidden: true }),
      location_dest_usage: ro({ type: 'selection', label: 'Destination Location Type', options: USAGES, hidden: true }),
      partner_id: ro({ type: 'many2one', relation: 'res.partner', label: 'Partner', optional: 'hide' }),
      company_id: ro({ type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true }),
      is_inventory: ro({ type: 'boolean', label: 'Inventory', hidden: true }),
      is_scrap: ro({ type: 'boolean', label: 'Scrapped', hidden: true }),
      // Odoo's pivot labels: product_qty is shown as "Demand", quantity_product_uom as "Quantity".
      product_qty: ro({ type: 'float', label: 'Demand', help: 'Quantity in the default UoM of the product' }),
      quantity_product_uom: ro({ type: 'float', label: 'Quantity' }),
      value: ro({ type: 'monetary', label: 'Value', currency: 'company', optional: 'hide', help: "The current value of the move. It's zero if the move is not valued." }),
      remaining_qty: ro({ type: 'float', label: 'Remaining Quantity', optional: 'hide' }),
      remaining_value: ro({ type: 'monetary', label: 'Remaining Value', currency: 'company', optional: 'hide' }),
    },
  },
};
