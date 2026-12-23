// What the printed inventory documents show: delivery slip, picking operations, return slip, package contents, batch.
import { read } from '../orm.js';
import { inventoryFeature } from './inventory-features.js';
import { lineDestination } from './putaway.js';
import { locationCompleteName } from './location-fields.js';
import { lineNote } from './product-inventory-info.js';
import { effectivePickingType, showAllocationReport, transferWarehouse } from './stock-location.js';
import { hasAllocatedGoods } from './allocation.js';
import { stockUomId } from './uom.js';
import { shownQty } from './line-unit.js';
import { resolvePrintPackageNames } from './package-move.js';
import { packageSubtreeIds, packageSubtreeQuants, plannedPackageChain } from './package-tree.js';
import { transferPackageIds } from './package-ops.js';

const EPS = 1e-8;
const TITLES = { outgoing: 'Delivery Note', incoming: 'Goods Receipt Note', internal: 'Internal Move' };
const OPERATIONS = { outgoing: 'Delivery', incoming: 'Receipt', internal: 'Internal Transfer', dropship: 'Dropship' };
const DOCUMENTS = {
  'stock.picking': ['slip', 'operations', 'return', 'packages', 'allocation_labels'],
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

/** The documents to print for a model, from a comma-separated list; unknown names are left out, none asked gives its first. */
export function stockDocuments(model, report) {
  const known = DOCUMENTS[model];
  if (!known) return [];
  const asked = String(report ?? '').split(',').map((r) => r.trim()).filter((r) => known.includes(r));
  return asked.length ? [...new Set(asked)] : [known[0]];
}

const lineUnitId = (db, l) => l?.unit_id || stockUomId(db, l?.product_id ? read(db, 'product', l.product_id) : null);

function applyDisplayUnit(db, row, fields) {
  const { _unitId, _mixedUnits, ...rest } = row;
  const stockId = stockUomId(db, read(db, 'product', row.product_id));
  const unitId = _mixedUnits ? stockId : (_unitId ?? stockId);
  const unitLine = { product_id: row.product_id, unit_id: unitId };
  const uom = (unitId ? read(db, 'uom.uom', unitId)?.name : null) ?? rest.uom ?? '';
  const converted = Object.fromEntries(fields.map((f) => [f, shownQty(db, unitLine, rest[f])]));
  return { ...rest, ...converted, uom };
}

/** Lines summed per key, in the order the keys first appear. */
function sumBy(rows, keyOf, fields) {
  const out = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const prior = out.get(key);
    const sameUnit = prior && !prior._mixedUnits && !row._mixedUnits && prior._unitId === row._unitId;
    out.set(key, prior ? {
      ...prior,
      ...Object.fromEntries(fields.map((f) => [f, prior[f] + row[f]])),
      _mixedUnits: !sameUnit,
    } : row);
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
    return { ...about(db, l.product_id), _unitId: lineUnitId(db, l), note: lineNote(db, picking, l), package: outerName, innerPackage: innerName, lot: withLots ? l.lot_name ?? '' : '', ordered: demand(l), delivered: processed(picking, l) };
  }), (r) => `${r.product_id}|${r.package}|${r.innerPackage}|${r.lot}`, ['ordered', 'delivered']);
  const postponed = new Map();
  for (const l of later.flatMap((p) => p.move_ids ?? [])) {
    const prev = postponed.get(l.product_id);
    const u = lineUnitId(db, l);
    postponed.set(l.product_id, prev
      ? { qty: prev.qty + demand(l), _unitId: prev._unitId, _mixedUnits: prev._mixedUnits || prev._unitId !== u }
      : { qty: demand(l), _unitId: u, _mixedUnits: false });
  }
  const ordered = rows.map((row, i) => {
    const first = rows.findIndex((r) => r.product_id === row.product_id) === i;
    const post = first ? postponed.get(row.product_id) : null;
    if (!post) return applyDisplayUnit(db, row, ['ordered', 'delivered']);
    const mixed = row._mixedUnits || post._mixedUnits || row._unitId !== post._unitId;
    return applyDisplayUnit(db, { ...row, ordered: row.ordered + post.qty, _mixedUnits: mixed }, ['ordered', 'delivered']);
  });
  const open = picking.picking_type === 'outgoing' ? later.filter((p) => p.state !== 'done') : [];
  return {
    title: TITLES[picking.picking_type] ?? 'Delivery Note',
    contact: transferContact(db, picking),
    date: picking.state === 'done' ? picking.date_done : picking.scheduled_date,
    rows: ordered,
    showLot: ordered.some((r) => r.lot),
    packages: [...new Set(ordered.map((r) => r.package))].sort((a, b) => Number(!a) - Number(!b) || a.localeCompare(b)),
    remaining: sumBy(
      open.flatMap((p) => p.move_ids ?? []).filter((l) => l.product_id).map((l) => ({ ...about(db, l.product_id), _unitId: lineUnitId(db, l), qty: demand(l) })),
      (r) => r.product_id,
      ['qty'],
    ).map((r) => applyDisplayUnit(db, r, ['qty'])),
  };
}

const byPlace = (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to);

/** A transfer's lines with the place, lot and package each one uses. */
function operationLines(db, picking) {
  return (picking.move_ids ?? []).filter((l) => l.product_id && processed(picking, l) > EPS).map((l) => {
    const toNames = resolvePrintPackageNames(db, picking, { result_package_id: l.result_package_id });
    return {
      ...about(db, l.product_id), _unitId: lineUnitId(db, l), note: lineNote(db, picking, l), qty: processed(picking, l), lot: l.lot_name ?? '', transfer: picking.name,
      from: placeName(db, l.location_id ?? picking.location_id), to: placeName(db, lineDestination(picking, l)),
      fromPackage: packageName(db, l.package_id), toPackage: toNames.outerName, toInnerPackage: toNames.innerName,
    };
  });
}

/** Picking operations: one row per product with its total, and one row per place or lot when there is more than one to show. */
export function pickingOperations(db, picking) {
  const rawLines = operationLines(db, picking).sort(byPlace);
  const products = sumBy(rawLines, (l) => l.product_id, ['qty']).map((row) => {
    const own = rawLines.filter((l) => l.product_id === row.product_id);
    const details = own.length > 1 || own.some((l) => l.lot) ? own.map((l) => applyDisplayUnit(db, l, ['qty'])) : [];
    return { ...applyDisplayUnit(db, row, ['qty']), details };
  });
  return {
    title: OPERATIONS[picking.picking_type] ?? 'Transfer',
    warehouse: transferWarehouse(db, picking, picking.company_id ?? 1)?.name ?? '',
    contact: transferContact(db, picking),
    showFrom: picking.picking_type !== 'incoming',
    showTo: picking.picking_type !== 'outgoing',
    showBarcode: rawLines.some((l) => l.barcode || l.lot),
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

/**
 * What a package holds on a transfer's package report (Odoo report_picking_packages). Odoo reads the package's quants,
 * which stay with the package wherever the transfer took it, the customer included; Mizan keeps no stock at a
 * customer, so once a delivery is done its package has none left. The contents then come from the transfer's own
 * lines that went into the package or one inside it (or moved it whole), by product and lot.
 */
export function pickingPackageContents(db, picking, pkg) {
  if (!pkg) return [];
  if (packageSubtreeQuants(db, pkg.id).length) return packageContents(db, pkg);
  const nested = new Set(packageSubtreeIds(db, pkg.id));
  // A package inside it now, or one the transfer plans to put in it (package_dest_id) before it is done.
  const inside = (id) => Boolean(id) && (nested.has(id) || plannedPackageChain(db, id).includes(pkg.id));
  const rows = new Map();
  for (const l of picking?.move_ids ?? []) {
    const qty = processed(picking, l);
    if (!l.product_id || !inside(l.result_package_id ?? l.package_id) || !(qty > EPS)) continue;
    const lot = l.lot_id ? read(db, 'stock.lot', l.lot_id)?.name ?? l.lot_name ?? '' : l.lot_name ?? '';
    const key = `${l.product_id}|${lot}`;
    rows.set(key, rows.has(key) ? { ...rows.get(key), qty: rows.get(key).qty + qty } : { ...about(db, l.product_id), qty, lot });
  }
  return rows.size ? [...rows.values()] : packageContents(db, pkg);
}

/** Batch: its transfers, then every line grouped by the places it goes between. */
export function batchOperations(db, batch) {
  const pickings = (batch.picking_lines ?? []).map((l) => read(db, 'stock.picking', l.picking_id)).filter((p) => p && p.state !== 'cancel');
  const groups = new Map();
  for (const line of pickings.flatMap((p) => operationLines(db, p)).sort((a, b) => byPlace(a, b) || a.product_id - b.product_id).map((l) => applyDisplayUnit(db, l, ['qty']))) {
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

/** The packages a transfer's package report prints (Odoo _get_packages_for_print): those it moved, or will move, and their containers. */
export function pickingPackagesForPrint(db, picking) {
  return transferPackageIds(db, picking).map((id) => read(db, 'stock.quant.package', id)).filter(Boolean);
}

// Auto-print on validation (Odoo stock.picking.type Hardware tab and stock.picking _get_autoprint_report_actions).
const BARCODE_FORMATS = [['barcode', 'Barcode'], ['qr', 'QR']];
const SHEET_FORMATS = [['dymo', 'Dymo'], ['2x7', '2 x 7 per page'], ['4x7', '4 x 7 per page'], ['4x12', '4 x 12 per page']];
const ZPL_TEMPLATES = [['normal', 'ZPL Labels - Normal'], ['small', 'ZPL Labels - Small'], ['alternative', 'ZPL Labels - Alternative'], ['jewelry', 'ZPL Labels - Jewelry']];
const FORMAT_VARIANTS = [['', ''], ['_price', ', with price'], ['_price_packaging', ', with price, with packaging']];
/** Product label formats an operation type can auto-print (Odoo _get_product_label_format_selection). */
export const PRODUCT_LABEL_FORMATS = BARCODE_FORMATS.flatMap(([code, label]) => [
  ...SHEET_FORMATS.flatMap(([sheet, sheetLabel]) => FORMAT_VARIANTS.map(([suffix, suffixLabel]) => [`${code}_${sheet}${suffix}`, `${label} ${sheetLabel}${suffixLabel}`])),
  ...ZPL_TEMPLATES.flatMap(([zpl, zplLabel]) => FORMAT_VARIANTS.map(([suffix, suffixLabel]) => [`${code}_zpl_${zpl}${suffix}`, `${label} ${zplLabel}${suffixLabel}`])),
]);
export const LOT_LABEL_FORMATS = [['4x12_lots', '4 x 12 per page - One per lot/SN'], ['4x12_units', '4 x 12 per page - One per unit'], ['zpl_lots', 'ZPL Labels - One per lot/SN'], ['zpl_units', 'ZPL Labels - One per unit']];
export const PACKAGE_LABEL_FORMATS = [['pdf', 'PDF'], ['zpl', 'ZPL']];
export const AUTO_PRINT_DEFAULTS = { product_label_format: 'barcode_2x7_price', lot_label_format: '4x12_lots', package_label_to_print: 'pdf' };

/** Label page options of a product label format (Odoo _get_product_label_format_options). */
export function productLabelOptions(value) {
  const known = PRODUCT_LABEL_FORMATS.some(([v]) => v === value) ? value : AUTO_PRINT_DEFAULTS.product_label_format;
  const [type, format, ...rest] = known.split('_');
  const zplSize = format === 'zpl' ? rest.shift() : 'normal';
  return { type, format, zplSize, withPrice: rest.includes('price'), packaging: rest.includes('packaging') };
}

/** Label page options of a lot label format: sheet or ZPL, one label per lot or per unit. */
export function lotLabelOptions(value) {
  const known = LOT_LABEL_FORMATS.some(([v]) => v === value) ? value : AUTO_PRINT_DEFAULTS.lot_label_format;
  return { format: known.startsWith('4x12') ? '4x12' : 'zpl', perUnit: known.endsWith('_units') };
}

/** Link to the label page with its options set (Labels.jsx reads them as its starting choices). */
export function labelsLink(model, ids, opts = {}) {
  const params = new URLSearchParams({ ids: ids.join(',') });
  for (const [key, value] of Object.entries(opts)) if (value != null && value !== '') params.set(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
  return `#/labels/${model}?${params.toString()}`;
}

/**
 * Link to the product or lot labels a transfer's operation type auto-prints. `auto` makes the label page print them by
 * itself once it opens (Odoo's do_multi_print), then go on to `next` when there is more to print.
 */
export function autoPrintLabelsLink(db, picking, kind, type = effectivePickingType(db, picking), { auto = false, next = null } = {}) {
  const chain = auto ? { autoprint: true, next } : {};
  if (kind === 'lots') {
    const o = lotLabelOptions(type?.lot_label_format);
    return labelsLink('stock.picking', [picking.id], { kind: 'lots', format: o.format, unit: o.perUnit, ...chain });
  }
  const o = productLabelOptions(type?.product_label_format);
  return labelsLink('stock.picking', [picking.id], { kind: 'products', format: o.format, type: o.type, zpl: o.format === 'zpl' ? o.zplSize : null, price: o.withPrice, ...chain });
}

const LABEL_KINDS = { product_labels: 'products', lot_labels: 'lots' };

/**
 * The labels a transfer auto-prints, as one link: the first label page prints and opens the next, as Odoo prints its
 * reports one after the other. Null when there is no label to print.
 */
export function autoPrintLabelsChain(db, pickings, reports, type = null) {
  let next = null;
  for (const report of [...reports].reverse()) {
    if (!LABEL_KINDS[report]) continue;
    for (const picking of [...pickings].reverse()) next = autoPrintLabelsLink(db, picking, LABEL_KINDS[report], type ?? effectivePickingType(db, picking), { auto: true, next });
  }
  return next;
}

/** Link to a package label after Put in Pack (Odoo stock.package.label.layout: one label per page as PDF, or ZPL), printed as it opens. */
export function packageLabelLink(ids, format) {
  return labelsLink('stock.quant.package', ids, { format: format === 'zpl' ? 'zpl' : 'dymo', autoprint: true });
}

/** A link the label page may go on to after printing: another label page of the app, nothing else. */
export function safeLabelsNext(value) {
  return typeof value === 'string' && /^#\/labels\/[a-z.]+\?/.test(value) ? value : null;
}

const STOCK_PRINTS = ['slip', 'return', 'packages', 'operations', 'allocation_labels'];
const hasLot = (picking) => (picking.move_ids ?? []).some((l) => l.product_id && (l.lot_id || l.lot_name));

/**
 * What a validated transfer prints by itself, in Odoo's order: delivery slip, return slip, product labels, lot labels
 * (when lots are on and the transfer moved some), package contents (when packages are on and it moved some), and
 * reception report / allocation labels when Show Allocation is on and goods are allocated to it.
 */
export function autoPrintReports(db, picking, type = effectivePickingType(db, picking)) {
  if (!picking || !type) return [];
  const out = [];
  if (type.auto_print_delivery_slip) out.push('slip');
  if (type.auto_print_return_slip) out.push('return');
  if (type.auto_print_product_labels && (picking.move_ids ?? []).some((l) => l.product_id)) out.push('product_labels');
  if (type.auto_print_lot_labels && inventoryFeature(db, 'group_stock_production_lot') && hasLot(picking)) out.push('lot_labels');
  if (type.auto_print_packages && inventoryFeature(db, 'group_stock_tracking_lot') && pickingPackagesForPrint(db, picking).length) out.push('packages');
  if (showAllocationReport(db, type) && (type.auto_print_reception_report || type.auto_print_reception_report_labels) && hasAllocatedGoods(db, picking)) {
    if (type.auto_print_reception_report) out.push('operations');
    if (type.auto_print_reception_report_labels) out.push('allocation_labels');
  }
  return out;
}

/**
 * Where to go after validation to print what the operation type auto-prints: the print page with its documents, which
 * goes on to the labels once they are printed, or straight to the label pages, each printing as it opens, when labels
 * are all there is to print. Null when nothing prints.
 */
export function autoPrintTarget(db, picking, type = effectivePickingType(db, picking)) {
  const reports = autoPrintReports(db, picking, type);
  if (!reports.length) return null;
  if (!reports.some((r) => STOCK_PRINTS.includes(r))) return autoPrintLabelsChain(db, [picking], reports, type);
  return `#/print/stock.picking/${picking.id}?report=${reports.join(',')}`;
}
