// What the printed inventory documents show: delivery slip, picking operations, return slip, package contents, batch.
import { read } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';
import { lineDestination } from './putaway.js';
import { locationCompleteName } from './location-fields.js';
import { lineNote } from './product-inventory-info.js';
import { transferWarehouse } from './stock-location.js';
import { stockUomId } from './uom.js';
import { resolvePrintPackageNames } from './package-move.js';
import { packageSubtreeQuants } from './package-tree.js';

const EPS = 1e-8;
const TITLES = { outgoing: 'Delivery Note', incoming: 'Goods Receipt Note', internal: 'Internal Move' };
const OPERATIONS = { outgoing: 'Delivery', incoming: 'Receipt', internal: 'Internal Transfer', dropship: 'Dropship' };
const DOCUMENTS = {
  'stock.picking': ['slip', 'operations', 'return'],
  'stock.picking.batch': ['batch'],
  'stock.quant.package': ['package'],
};
const demand = (l) => Number(l.qty) || 0;
/** What a line has reserved or done; a transfer still waiting for stock has nothing. */
const processed = (picking, l) => {
  if (l.quantity != null && l.quantity !== '') return Number(l.quantity) || 0;
  return ['ready', 'done'].includes(picking.state) ? demand(l) : 0;
};
const placeName = (db, id) => { const loc = id ? read(db, 'stock.location', id) : null; return loc ? locationCompleteName(db, loc) : ''; };
const packageName = (db, id) => (id ? read(db, 'stock.quant.package', id)?.name ?? '' : '');
const unitName = (db, product) => read(db, 'uom.uom', stockUomId(db, product))?.name ?? '';
const about = (db, productId) => {
  const product = read(db, 'product', productId);
  return { product_id: productId, product: product?.name ?? '', barcode: product?.barcode ?? '', uom: unitName(db, product) };
};

/** The document to print for a model: the one asked for, else its first. */
export function stockDocument(model, report) {
  const known = DOCUMENTS[model];
  return known ? (known.includes(report) ? report : known[0]) : null;
}

/** Lines summed per key, in the order the keys first appear. */
function sumBy(rows, keyOf, fields) {
  const out = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const prior = out.get(key);
    out.set(key, prior ? { ...prior, ...Object.fromEntries(fields.map((f) => [f, prior[f] + row[f]])) } : row);
  }
  return [...out.values()];
}

/** Backorders made from a transfer, and from those, that were not cancelled. */
function backordersOf(db, picking) {
  const all = db.records['stock.picking'] ?? [];
  const found = [];
  let from = new Set([picking.id]);
  while (from.size) {
    const next = all.filter((p) => from.has(p.backorder_id) && !found.includes(p));
    found.push(...next);
    from = new Set(next.map((p) => p.id));
  }
  return found.filter((p) => p.state !== 'cancel');
}

/** Contact printed on a transfer: the customer's delivery address, the vendor, or the warehouse's own address. */
function transferContact(db, picking) {
  const partner = picking.partner_id ? read(db, 'res.partner', picking.partner_id) : null;
  if (partner && picking.picking_type === 'outgoing') return { label: 'Delivery Address', partner };
  if (partner && picking.picking_type === 'incoming') return { label: 'From', partner };
  if (picking.picking_type === 'internal') return partner ? { label: 'Contact', partner } : null;
  const warehouse = transferWarehouse(db, picking, picking.company_id ?? 1);
  const address = warehouse?.partner_id ? read(db, 'res.partner', warehouse.partner_id) : null;
  return address ? { label: 'Warehouse Address', partner: address } : null;
}

/**
 * Delivery slip: one row per product (per package when goods leave in packages, and per lot). Ordered includes what moved on to
 * backorders, and a delivery lists what is still to come from them. Lots show when the delivery slip setting asks for them.
 */
export function deliverySlip(db, picking) {
  const withLots = inventoryFeature(db, 'group_lot_on_delivery_slip');
  const later = picking.state === 'done' ? backordersOf(db, picking) : [];
  const lines = (picking.move_ids ?? []).filter((l) => l.product_id);
  const rows = sumBy(lines.map((l) => {
    const { outerName, innerName } = resolvePrintPackageNames(db, picking, l);
    return { ...about(db, l.product_id), note: lineNote(db, picking, l), package: outerName, innerPackage: innerName, lot: withLots ? l.lot_name ?? '' : '', ordered: demand(l), delivered: processed(picking, l) };
  }), (r) => `${r.product_id}|${r.package}|${r.innerPackage}|${r.lot}`, ['ordered', 'delivered']);
  const postponed = new Map();
  for (const l of later.flatMap((p) => p.move_ids ?? [])) postponed.set(l.product_id, (postponed.get(l.product_id) ?? 0) + demand(l));
  const ordered = rows.map((row, i) => {
    const first = rows.findIndex((r) => r.product_id === row.product_id) === i;
    return first ? { ...row, ordered: row.ordered + (postponed.get(row.product_id) ?? 0) } : row;
  });
  const open = picking.picking_type === 'outgoing' ? later.filter((p) => p.state !== 'done') : [];
  return {
    title: TITLES[picking.picking_type] ?? 'Delivery Note',
    contact: transferContact(db, picking),
    date: picking.state === 'done' ? picking.date_done : picking.scheduled_date,
    rows: ordered,
    showLot: ordered.some((r) => r.lot),
    packages: [...new Set(ordered.map((r) => r.package))].sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b)),
    remaining: sumBy(open.flatMap((p) => p.move_ids ?? []).filter((l) => l.product_id).map((l) => ({ ...about(db, l.product_id), qty: demand(l) })), (r) => r.product_id, ['qty']),
  };
}

const byPlace = (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to);

/** A transfer's lines with the place, lot and package each one uses. */
function operationLines(db, picking) {
  return (picking.move_ids ?? []).filter((l) => l.product_id && processed(picking, l) > EPS).map((l) => {
    const toNames = resolvePrintPackageNames(db, picking, { result_package_id: l.result_package_id });
    return {
      ...about(db, l.product_id), note: lineNote(db, picking, l), qty: processed(picking, l), lot: l.lot_name ?? '', transfer: picking.name,
      from: placeName(db, l.location_id ?? picking.location_id), to: placeName(db, lineDestination(picking, l)),
      fromPackage: packageName(db, l.package_id), toPackage: toNames.outerName, toInnerPackage: toNames.innerName,
    };
  });
}

/** Picking operations: one row per product with its total, and one row per place or lot when there is more than one to show. */
export function pickingOperations(db, picking) {
  const lines = operationLines(db, picking).sort(byPlace);
  const products = sumBy(lines, (l) => l.product_id, ['qty']).map((row) => {
    const own = lines.filter((l) => l.product_id === row.product_id);
    return { ...row, details: own.length > 1 || own.some((l) => l.lot) ? own : [] };
  });
  return {
    title: OPERATIONS[picking.picking_type] ?? 'Transfer',
    warehouse: transferWarehouse(db, picking, picking.company_id ?? 1)?.name ?? '',
    contact: transferContact(db, picking),
    showFrom: picking.picking_type !== 'incoming',
    showTo: picking.picking_type !== 'outgoing',
    showBarcode: lines.some((l) => l.barcode || l.lot),
    products,
  };
}

/** Return slip: a delivery comes back to the warehouse, a receipt goes back to its vendor. */
export function returnSlip(db, picking) {
  const partner = picking.partner_id ? read(db, 'res.partner', picking.partner_id) : null;
  if (picking.picking_type === 'incoming') return { address: partner };
  const warehouse = transferWarehouse(db, picking, picking.company_id ?? 1);
  return { address: warehouse?.partner_id ? read(db, 'res.partner', warehouse.partner_id) : null };
}

/** What a package holds, by product and lot; an old package without stock has its typed contents. */
export function packageContents(db, pkg) {
  const stock = packageSubtreeQuants(db, pkg.id)
    .map((q) => ({ ...about(db, q.product_id), qty: Number(q.quantity), lot: q.lot_id ? read(db, 'stock.lot', q.lot_id)?.name ?? '' : '' }));
  if (stock.length) return stock;
  return (pkg.content ?? []).filter((l) => l.product_id && Number(l.qty) > EPS).map((l) => ({ ...about(db, l.product_id), qty: Number(l.qty), lot: '' }));
}

/** Batch: its transfers, then every line grouped by the places it goes between. */
export function batchOperations(db, batch) {
  const pickings = (batch.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter((p) => p && p.state !== 'cancel');
  const groups = new Map();
  for (const line of pickings.flatMap((p) => operationLines(db, p)).sort((a, b) => byPlace(a, b) || a.product_id - b.product_id)) {
    const key = `${line.from}|${line.to}`;
    groups.set(key, { from: line.from, to: line.to, lines: [...(groups.get(key)?.lines ?? []), line] });
  }
  const lines = [...groups.values()].flatMap((g) => g.lines);
  return {
    pickings,
    responsible: (batch.user_id && read(db, 'hr.employee', batch.user_id)?.name) || batch.user || '',
    groups: [...groups.values()],
    showLot: lines.some((l) => l.lot), showBarcode: lines.some((l) => l.barcode), showPackage: lines.some((l) => l.fromPackage || l.toPackage),
  };
}
