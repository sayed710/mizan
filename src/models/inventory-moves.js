// Pure reporting helpers for Moves History (stock.picking lines) and Stock by Location (stock.quant).
import { getActiveCompany, read } from '../orm.js';
import { dayOf, today } from './common.js';
import { pastRemoval, productExpiryOn } from './location-strategy.js';
import { heldQty, pickingDisplayState, quantReservationMap } from './picking.js';
import { categoryPath } from './productconfig-helpers.js';
import { lineDestination } from './putaway.js';
import { uomForLegacy } from './uom.js';

const EPS = 1e-8;
const activeCompany = (db, companyId) => companyId ?? getActiveCompany() ?? db.settings?.current_company_id ?? 1;
export const doneQty = (l) => (l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0);
const isAppliedCount = (p) => p.origin === 'Physical Inventory' && p.state === 'done';

export const MOVE_STATUS_LABELS = {
  draft: 'Draft',
  waiting_another: 'Waiting Another Move',
  waiting: 'Waiting',
  ready: 'Ready',
  done: 'Done',
  cancel: 'Cancelled',
};

function buildLocationLabelMap(db) {
  const byId = new Map((db.records['stock.location'] ?? []).map((l) => [l.id, l]));
  const memo = new Map();
  const resolve = (id, seen = new Set()) => {
    if (!id) return '';
    if (memo.has(id)) return memo.get(id);
    const loc = byId.get(id);
    if (!loc) return '';
    if (loc.complete_name) { memo.set(id, loc.complete_name); return loc.complete_name; }
    if (!loc.parent_id || loc.usage === 'view' || seen.has(id)) return loc.name ?? '';
    seen.add(id);
    const prefix = resolve(loc.parent_id, seen);
    const label = !prefix || String(loc.name ?? '').startsWith(`${prefix}/`) ? (loc.name ?? '') : `${prefix}/${loc.name ?? ''}`;
    memo.set(id, label);
    return label;
  };
  for (const id of byId.keys()) resolve(id);
  return { byId, labelOf: (id) => (id ? memo.get(id) ?? '' : '') };
}

/** Transfers that carried a done scrap, in `company` (every company when null). */
export function buildScrapPickingIds(db, company, locById) {
  const ids = new Set();
  const pickingById = new Map((db.records['stock.picking'] ?? []).map((p) => [p.id, p]));
  for (const s of db.records['stock.scrap'] ?? []) {
    if ((company != null && (s.company_id ?? 1) !== company) || s.state !== 'done') continue;
    if (s.scrap_picking_id) { ids.add(s.scrap_picking_id); continue; }
    const p = s.picking_id ? pickingById.get(s.picking_id) : null;
    if (p && locById.get(p.location_dest_id)?.usage === 'inventory') ids.add(p.id);
  }
  return ids;
}

/** What a transfer line did: scrap, inventory (adjustment), incoming, outgoing or internal. */
export function moveKind(picking, fromLoc, toLoc, scrapIds) {
  if (scrapIds.has(picking.id)) return 'scrap';
  if (isAppliedCount(picking) || fromLoc?.usage === 'inventory' || toLoc?.usage === 'inventory') return 'inventory';
  if (picking.picking_type === 'incoming') return 'incoming';
  if (picking.picking_type === 'outgoing') return 'outgoing';
  if (picking.picking_type === 'internal') return 'internal';
  return picking.picking_type || 'internal';
}

function uomNameFor(db, product, uomById) {
  if (!product) return '';
  if (product.uom_id) return uomById.get(product.uom_id)?.name ?? '';
  return uomForLegacy(db, product.uom || 'unit')?.name ?? product.uom ?? '';
}

function productDisplayName(product) {
  if (!product) return '';
  return product.default_code ? `[${product.default_code}] ${product.name}` : product.name;
}

function buildLookups(db, company) {
  const products = new Map((db.records.product ?? []).map((p) => [p.id, p]));
  const uoms = new Map((db.records['uom.uom'] ?? []).map((u) => [u.id, u]));
  const partners = new Map((db.records['res.partner'] ?? []).map((p) => [p.id, p]));
  const lots = db.records['stock.lot'] ?? [];
  const lotById = new Map(lots.map((l) => [l.id, l]));
  const lotByName = new Map();
  for (const l of lots) {
    if ((l.company_id ?? 1) === company) lotByName.set(`${l.product_id}|${l.name}`, l);
  }
  const catNames = new Map();
  const categoryOf = (p) => {
    if (!p?.categ_id) return p?.categ || '';
    if (!catNames.has(p.categ_id)) catNames.set(p.categ_id, categoryPath(db, p.categ_id) || '');
    return catNames.get(p.categ_id);
  };
  return { products, uoms, partners, lotById, lotByName, categoryOf };
}

function matchesMoveFilters(row, opts) {
  if (opts.productId && row.productId !== Number(opts.productId)) return false;
  if (opts.lotId && row.lotId !== Number(opts.lotId)) return false;
  if (opts.locationId) {
    const lid = Number(opts.locationId);
    if (row.fromLocationId !== lid && row.toLocationId !== lid) return false;
  }
  if (opts.statuses?.length) {
    const allowed = new Set();
    for (const s of opts.statuses) {
      if (s === 'todo') { allowed.add('waiting_another'); allowed.add('waiting'); allowed.add('ready'); }
      else if (s === 'waiting') { allowed.add('waiting_another'); allowed.add('waiting'); }
      else allowed.add(s);
    }
    if (!allowed.has(row.status)) return false;
  }
  if (opts.kinds?.length && !opts.kinds.includes(row.kind)) return false;
  if (opts.dateFrom && (!row.date || row.date < opts.dateFrom)) return false;
  if (opts.dateTo && (!row.date || row.date > opts.dateTo)) return false;
  if (opts.search) {
    const q = String(opts.search).trim().toLowerCase();
    if (q) {
      const hay = `${row.productName} ${row.reference} ${row.origin} ${row.lotName} ${row.fromLocationName} ${row.toLocationName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
  }
  return true;
}

function buildMoveRow(p, line, lineIndex, ctx) {
  const { db, locById, locLabel, scrapIds, products, uoms, partners, lotById, lotByName, categoryOf } = ctx;
  const product = products.get(line.product_id);
  if (!product || product.type !== 'goods') return null;
  const isDone = p.state === 'done';
  const date = isDone ? (p.date_done || p.scheduled_date || '') : (p.scheduled_date || '');
  const fromId = line.location_id ?? p.location_id ?? null;
  const toId = lineDestination(p, line);
  const lot = line.lot_id ? lotById.get(line.lot_id) : (line.lot_name ? lotByName.get(`${product.id}|${line.lot_name}`) : null);
  // A waiting line shows Odoo's "Waiting Another Move" while an earlier operation must bring its goods.
  // Once per transfer: every line of it shares the transfer's status.
  let status = ctx.statusOf.get(p.id);
  if (status === undefined) ctx.statusOf.set(p.id, (status = pickingDisplayState(db, p)));
  return {
    id: `${p.id}:${lineIndex}`,
    pickingId: p.id,
    lineIndex,
    date: date ? dayOf(date) : '',
    reference: p.name || p.origin || `#${p.id}`,
    origin: p.origin || '',
    productId: product.id,
    productName: productDisplayName(product),
    categId: product.categ_id ?? null,
    categoryName: categoryOf(product),
    lotId: lot?.id ?? line.lot_id ?? null,
    lotName: lot?.name || line.lot_name || '',
    fromLocationId: fromId,
    fromLocationName: locLabel(fromId) || (p.picking_type === 'incoming' ? 'Vendors' : ''),
    toLocationId: toId,
    toLocationName: locLabel(toId) || (p.picking_type === 'outgoing' ? 'Customers' : ''),
    partnerId: p.partner_id ?? null,
    partnerName: p.partner_id ? (partners.get(p.partner_id)?.name ?? '') : '',
    qty: isDone ? doneQty(line) : (Number(line.qty) || 0),
    uomName: uomNameFor(db, product, uoms),
    status,
    statusLabel: MOVE_STATUS_LABELS[status] ?? status,
    kind: moveKind(p, locById.get(fromId), locById.get(toId), scrapIds),
  };
}

/** Build Moves History rows from transfer lines (`stock.picking.move_ids`) in the active company, newest first. */
export function movesHistory(db, options = {}) {
  const company = activeCompany(db, options.companyId);
  const { byId: locById, labelOf: locLabel } = buildLocationLabelMap(db);
  const scrapIds = buildScrapPickingIds(db, company, locById);
  const ctx = { db, locById, locLabel, scrapIds, statusOf: new Map(), ...buildLookups(db, company) };
  const rows = [];

  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company) continue;
    (p.move_ids ?? []).forEach((line, lineIndex) => {
      const row = buildMoveRow(p, line, lineIndex, ctx);
      if (row && matchesMoveFilters(row, options)) rows.push(row);
    });
  }

  return rows.sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.pickingId - a.pickingId || a.lineIndex - b.lineIndex);
}

function moveGroupSpec(row, groupBy) {
  switch (groupBy) {
    case 'product': return { key: String(row.productId), label: row.productName };
    case 'status': return { key: row.status, label: row.statusLabel };
    case 'month': return { key: row.date ? row.date.slice(0, 7) : 'none', label: row.date ? row.date.slice(0, 7) : 'Undefined' };
    case 'transfer': return { key: String(row.pickingId), label: row.reference };
    case 'location': return { key: String(row.fromLocationId ?? 'none'), label: row.fromLocationName || 'Undefined' };
    case 'category': return { key: String(row.categId ?? (row.categoryName || 'none')), label: row.categoryName || 'Undefined' };
    default: return { key: 'all', label: '' };
  }
}

/** Group Moves History rows with quantity subtotals and grand total. */
export function groupMovesHistory(rows, groupBy) {
  if (!groupBy) return { groups: null, totalQty: rows.reduce((s, r) => s + r.qty, 0) };
  const map = new Map();
  let totalQty = 0;
  for (const row of rows) {
    totalQty += row.qty;
    const { key, label } = moveGroupSpec(row, groupBy);
    let g = map.get(key);
    if (!g) { g = { key, label, rows: [], qty: 0 }; map.set(key, g); }
    g.rows.push(row);
    g.qty += row.qty;
  }
  return { groups: [...map.values()], totalQty };
}

function reservedProductIds(db, company) {
  const active = new Set();
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company || !['waiting', 'ready'].includes(p.state) || !['outgoing', 'internal'].includes(p.picking_type)) continue;
    for (const l of p.move_ids ?? []) if (l.product_id && heldQty(p, l) > 0) active.add(l.product_id);
  }
  for (const mo of db.records['mrp.production'] ?? []) {
    if ((mo.company_id ?? 1) !== company || !['confirmed', 'progress'].includes(mo.state) || mo.components_availability !== 'available') continue;
    for (const l of mo.move_raw ?? []) if (l.product_id) active.add(l.product_id);
  }
  return active;
}

function isLotExpired(db, lot, refDate) {
  if (!lot || !productExpiryOn(db)) return false;
  if (pastRemoval(db, lot, refDate)) return true;
  return Boolean(lot.expiration_date && dayOf(lot.expiration_date) <= dayOf(refDate));
}

/** Stock by Location: non-zero quants in internal locations of the active company, using one reservation map per product. */
export function stockByLocation(db, options = {}) {
  const company = activeCompany(db, options.companyId);
  const refDate = options.asOf || today();
  const { byId: locById, labelOf: locLabel } = buildLocationLabelMap(db);
  const { products, uoms, lotById, categoryOf } = buildLookups(db, company);

  const candidates = (db.records['stock.quant'] ?? []).filter((q) => {
    if ((q.company_id ?? 1) !== company) return false;
    if (Math.abs(Number(q.quantity) || 0) <= EPS) return false;
    if (locById.get(q.location_id)?.usage !== 'internal') return false;
    return products.get(q.product_id)?.type === 'goods';
  });

  const activeReserved = reservedProductIds(db, company);
  const reservationMaps = new Map();
  for (const q of candidates) {
    if (!reservationMaps.has(q.product_id)) {
      reservationMaps.set(q.product_id, activeReserved.has(q.product_id) ? quantReservationMap(db, q.product_id, company) : new Map());
    }
  }

  const rows = [];
  const expiryOn = productExpiryOn(db);
  for (const q of candidates) {
    const product = products.get(q.product_id);
    const lot = q.lot_id ? lotById.get(q.lot_id) : null;
    const expired = isLotExpired(db, lot, refDate);
    const qty = Number(q.quantity) || 0;
    const reserved = reservationMaps.get(q.product_id)?.get(q.id) || 0;
    if (options.negativeOnly && qty >= -EPS) continue;
    if (options.expiredOnly && !expired) continue;
    rows.push({
      id: q.id,
      quantId: q.id,
      locationId: q.location_id,
      locationName: locLabel(q.location_id),
      productId: product.id,
      productName: productDisplayName(product),
      categId: product.categ_id ?? null,
      categoryName: categoryOf(product),
      lotId: lot?.id ?? null,
      lotName: lot?.name ?? '',
      // Consignment: whose goods these are (Odoo stock.quant owner_id).
      ownerId: q.owner_id ?? null,
      ownerName: q.owner_id ? (read(db, 'res.partner', q.owner_id)?.name ?? '') : '',
      // Expiration Dates off: lots have no dates to show (Odoo product_expiry adds them).
      expirationDate: (expiryOn && lot?.expiration_date) || '',
      removalDate: (expiryOn && lot?.removal_date) || '',
      isExpired: expired,
      quantity: qty,
      reserved,
      available: qty - reserved,
      uomName: uomNameFor(db, product, uoms),
    });
  }

  return rows.sort((a, b) => a.locationName.localeCompare(b.locationName) || a.productName.localeCompare(b.productName) || a.lotName.localeCompare(b.lotName) || a.id - b.id);
}

function stockGroupSpec(row, groupBy) {
  switch (groupBy) {
    case 'location': return { key: String(row.locationId), label: row.locationName };
    case 'product': return { key: String(row.productId), label: row.productName };
    case 'category': return { key: String(row.categId ?? (row.categoryName || 'none')), label: row.categoryName || 'Undefined' };
    case 'lot': return { key: String(row.lotId ?? 'none'), label: row.lotName || 'No Lot' };
    case 'owner': return { key: String(row.ownerId ?? 'none'), label: row.ownerName || 'No Owner' };
    default: return { key: 'all', label: '' };
  }
}

/** Group Stock by Location rows with On Hand, Reserved, and Available subtotals. */
export function groupStockByLocation(rows, groupBy = 'location') {
  const totals = rows.reduce((acc, r) => ({
    quantity: acc.quantity + r.quantity,
    reserved: acc.reserved + r.reserved,
    available: acc.available + r.available,
  }), { quantity: 0, reserved: 0, available: 0 });
  if (!groupBy) return { groups: null, totals };
  const map = new Map();
  for (const row of rows) {
    const { key, label } = stockGroupSpec(row, groupBy);
    let g = map.get(key);
    if (!g) { g = { key, label, rows: [], quantity: 0, reserved: 0, available: 0 }; map.set(key, g); }
    g.rows.push(row);
    g.quantity += row.quantity;
    g.reserved += row.reserved;
    g.available += row.available;
  }
  return { groups: [...map.values()], totals };
}
