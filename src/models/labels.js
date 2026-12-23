// Product, lot, location and transfer label preparation (Odoo 20 label layout rules).
import { read } from '../orm.js';
import { findCompanyCurrencyRecord, formatCurrency, roundCurrency } from '../money.js';
import { allocationReport } from './allocation.js';
import { addressLines, currentCompany } from './company.js';
import { locationCompleteName } from './location-fields.js';
import { priceFor } from './pricelist.js';
import { stockUomId } from './uom.js';

const EPS = 1e-8;
const MAX_SHEET_LABELS = 5000;

export const LABEL_FORMATS = {
  dymo: { id: 'dymo', label: 'Dymo', columns: 1, rows: 1 },
  '2x7': { id: '2x7', label: '2 x 7', columns: 2, rows: 7 },
  '4x7': { id: '4x7', label: '4 x 7', columns: 4, rows: 7 },
  '4x12': { id: '4x12', label: '4 x 12', columns: 4, rows: 12 },
  zpl: { id: 'zpl', label: 'ZPL Labels', columns: 1, rows: 1 },
};

export const LABEL_TYPES = [
  { id: 'barcode', label: 'Barcode 1D' },
  { id: 'qr', label: 'QR Code' },
];

export const ZPL_SIZES = {
  normal: { id: 'normal', label: 'Normal (2.25" x 1.25")', widthIn: 2.25, heightIn: 1.25, dpi: 203 },
  small: { id: 'small', label: 'Small (1.25" x 1.00")', widthIn: 1.25, heightIn: 1.00, dpi: 203 },
  alternative: { id: 'alternative', label: 'Alternative (2.00" x 1.00")', widthIn: 2.00, heightIn: 1.00, dpi: 203 },
  jewelry: { id: 'jewelry', label: 'Jewelry (2.20" x 0.50")', widthIn: 2.20, heightIn: 0.50, dpi: 203 },
};

/** Format IDs offered for a model (and picking label kind). */
export function formatsForModel(model, kind = 'products') {
  if (model === 'stock.lot' || (model === 'stock.picking' && kind === 'lots')) return ['4x12', 'zpl'];
  if (model === 'stock.location') return ['4x7', 'zpl'];
  return ['dymo', '2x7', '4x7', '4x12', 'zpl'];
}

/** Default sheet/ZPL format for a model (and picking label kind). */
export function defaultLabelFormat(model, kind = 'products') {
  if (model === 'stock.lot' || (model === 'stock.picking' && kind === 'lots')) return '4x12';
  if (model === 'stock.location') return '4x7';
  return '2x7';
}

/** Default ZPL label size for a model (and picking label kind). */
export function defaultZplSize(model, kind = 'products') {
  if (model === 'stock.lot' || (model === 'stock.picking' && kind === 'lots')) return 'alternative';
  if (model === 'stock.location') return 'small';
  return 'normal';
}

function parseCopies(copies) {
  if (copies === undefined) return 1;
  if (typeof copies === 'boolean' || copies === null || copies === '') {
    throw new Error('You need to set a positive quantity.');
  }
  const qty = Number(copies);
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('You need to set a positive quantity.');
  return qty;
}

function formatProductPrice(db, product, { packaging = null, pricelistId = null, companyId = null } = {}) {
  const compId = companyId ?? product.company_id ?? currentCompany(db);
  const pl = pricelistId ? read(db, 'product.pricelist', Number(pricelistId)) : null;
  const currency = findCompanyCurrencyRecord(db, compId);
  const base = Number(product.list_price) || 0;
  const packQty = packaging ? (Number(packaging.qty) || 1) : 1;
  const unitPrice = pl ? priceFor(db, pl.id, product.id, packQty, base) : base;
  const amount = unitPrice * packQty;
  return formatCurrency(currency ? roundCurrency(amount, currency) : amount, currency);
}

function isCountInUnits(db, product) {
  const uomId = stockUomId(db, product);
  const uom = uomId ? read(db, 'uom.uom', uomId) : null;
  const cat = uom?.category_id ? read(db, 'uom.category', uom.category_id) : null;
  if (cat) {
    if (cat.name === 'Unit') return true;
    const refUnit = (db.records?.['uom.uom'] ?? []).find((u) => u.category_id === cat.id && u.uom_type === 'reference');
    return refUnit?.name === 'Units';
  }
  return !product?.uom || ['unit', 'box'].includes(product.uom);
}

/** Shorten a code longer than 40 characters for error messages. */
export const shortCode = (code) => {
  const s = String(code ?? '');
  return s.length > 40 ? `${s.slice(0, 39)}…` : s;
};

function pickingLineQty(picking, line, useDemand) {
  if (useDemand) return Number(line.qty) || 0;
  if (line.quantity != null && line.quantity !== '') return Number(line.quantity) || 0;
  return ['ready', 'done'].includes(picking.state) ? (Number(line.qty) || 0) : 0;
}

function lineLotName(db, line) {
  if (line.lot_name) return String(line.lot_name);
  return line.lot_id ? (read(db, 'stock.lot', line.lot_id)?.name ?? '') : '';
}

function makeLabel(fields) {
  return {
    name: '',
    barcode: '',
    text: '',
    reference: '',
    packaging: '',
    price: '',
    extra: '',
    copies: 1,
    ...fields,
  };
}

/** Label entries for active products (one entry per product, with packaging and pricelist pricing). */
export function productLabels(db, { ids, copies, packagingId = null, pricelistId = null, withPrice = false, extra = '', companyId = null } = {}) {
  const qty = parseCopies(copies);
  const idList = Array.isArray(ids) ? ids : (ids != null ? [ids] : []);
  const products = idList.map((id) => read(db, 'product', Number(id))).filter((p) => p && p.active !== false);
  if (!products.length) {
    throw new Error('No product to print, if the product is archived please unarchive it before printing its label.');
  }
  const pkg = packagingId ? read(db, 'product.packaging', Number(packagingId)) : null;
  const extraText = String(extra ?? '');
  return products.map((p) => {
    const matchedPkg = pkg && pkg.product_id === p.id ? pkg : null;
    const barcode = matchedPkg ? (matchedPkg.barcode ?? '') : (p.barcode ?? '');
    const price = withPrice ? formatProductPrice(db, p, { packaging: matchedPkg, pricelistId, companyId }) : '';
    return makeLabel({
      name: p.name ?? '',
      barcode,
      text: barcode,
      reference: p.default_code ?? '',
      packaging: matchedPkg?.name ?? '',
      price,
      extra: extraText,
      copies: qty,
    });
  });
}

function aggregatePickingLines(db, pickings, byLotOnly = false) {
  const groups = new Map();
  for (const picking of pickings) {
    const lines = (picking.move_ids ?? []).filter((l) => l.product_id);
    const useDemand = !lines.some((l) => pickingLineQty(picking, l, false) > EPS);
    for (const line of lines) {
      const qty = pickingLineQty(picking, line, useDemand);
      if (qty <= EPS) continue;
      const lotName = lineLotName(db, line);
      if (byLotOnly && !lotName) continue;
      const key = `${line.product_id}|${lotName}`;
      const prior = groups.get(key);
      groups.set(key, {
        product_id: line.product_id,
        lotName,
        qty: (prior?.qty ?? 0) + qty,
        companyId: picking.company_id ?? prior?.companyId ?? null,
      });
    }
  }
  return [...groups.values()];
}

function pickingLotLabels(db, pickings, perUnit) {
  const out = [];
  for (const entry of aggregatePickingLines(db, pickings, true)) {
    const product = read(db, 'product', entry.product_id);
    const copies = !perUnit ? 1 : (isCountInUnits(db, product) ? Math.floor(entry.qty + 1e-9) : 1);
    if (copies <= 0) continue;
    out.push(makeLabel({
      name: product?.name ?? '',
      barcode: entry.lotName,
      text: entry.lotName,
      reference: product?.default_code ?? '',
      copies,
    }));
  }
  return out;
}

/** Label entries for one or more transfers (products or lots, operation quantities or custom copies). */
export function pickingLabels(db, pickingIds, opts = {}) {
  const { kind = 'products', quantity = 'picking', copies, perUnit = false, packagingId = null, pricelistId = null, withPrice = false, extra = '' } = opts;
  const ids = Array.isArray(pickingIds) ? pickingIds : (pickingIds != null ? [pickingIds] : []);
  const pickings = ids.map((id) => read(db, 'stock.picking', Number(id))).filter(Boolean);
  if (kind === 'lots') return pickingLotLabels(db, pickings, Boolean(perUnit));
  if (quantity === 'custom') {
    const qty = parseCopies(copies);
    const seen = new Set();
    const productIds = [];
    for (const picking of pickings) {
      for (const l of picking.move_ids ?? []) {
        if (l.product_id && !seen.has(l.product_id)) { seen.add(l.product_id); productIds.push(l.product_id); }
      }
    }
    const activeIds = productIds.filter((id) => { const p = read(db, 'product', id); return p && p.active !== false; });
    return activeIds.length ? productLabels(db, { ids: activeIds, copies: qty, packagingId, pricelistId, withPrice, extra, companyId: pickings[0]?.company_id ?? null }) : [];
  }
  const out = [];
  for (const entry of aggregatePickingLines(db, pickings, false)) {
    const product = read(db, 'product', entry.product_id);
    if (!product || product.active === false) continue;
    const count = isCountInUnits(db, product) ? Math.floor(entry.qty + 1e-9) : 1;
    if (count <= 0) continue;
    if (entry.lotName) {
      const price = withPrice ? formatProductPrice(db, product, { pricelistId, companyId: entry.companyId }) : '';
      out.push(makeLabel({ name: product.name ?? '', barcode: entry.lotName, text: entry.lotName, reference: product.default_code ?? '', price, extra: String(extra ?? ''), copies: count }));
    } else {
      out.push(productLabels(db, { ids: [product.id], copies: count, packagingId, pricelistId, withPrice, extra, companyId: entry.companyId })[0]);
    }
  }
  return out;
}

/** Label entries for lots/serial numbers (`stock.lot`). */
export function lotLabels(db, { ids, copies } = {}) {
  const qty = parseCopies(copies);
  const idList = Array.isArray(ids) ? ids : (ids != null ? [ids] : []);
  return idList.map((id) => read(db, 'stock.lot', Number(id))).filter(Boolean).map((lot) => {
    const product = lot.product_id ? read(db, 'product', lot.product_id) : null;
    return makeLabel({
      name: product?.name ?? '',
      barcode: lot.name ?? '',
      text: lot.name ?? '',
      reference: product?.default_code ?? '',
      copies: qty,
    });
  });
}

/** Label entries for packages (`stock.quant.package`), printing the package's own name. */
export function packageLabels(db, { ids, copies } = {}) {
  const qty = parseCopies(copies);
  const idList = Array.isArray(ids) ? ids : (ids != null ? [ids] : []);
  return idList.map((id) => read(db, 'stock.quant.package', Number(id))).filter(Boolean).map((pkg) => ({
    name: pkg.name ?? '',
    barcode: pkg.name ?? '',
    text: pkg.name ?? '',
    reference: '',
    packaging: '',
    price: '',
    extra: '',
    copies: qty,
  }));
}

/** Label entries for stock locations (`stock.location`). */
export function locationLabels(db, { ids, copies } = {}) {
  const qty = parseCopies(copies);
  const idList = Array.isArray(ids) ? ids : (ids != null ? [ids] : []);
  return idList.map((id) => read(db, 'stock.location', Number(id))).filter(Boolean).map((loc) => {
    const barcode = loc.barcode ?? '';
    return makeLabel({
      name: locationCompleteName(db, loc),
      barcode,
      text: barcode,
      copies: qty,
    });
  });
}

/** Expand label copies row-by-row into pages of `rows` x `columns`, padding missing slots with `null`. */
export function sheets(labels, columns, rows) {
  const list = labels ?? [];
  const total = list.reduce((sum, l) => sum + (l?.copies ?? 1), 0);
  if (total > MAX_SHEET_LABELS) {
    throw new Error('Too many labels to print (maximum 5000).');
  }
  const expanded = [];
  for (const label of list) {
    const count = label?.copies ?? 1;
    for (let i = 0; i < count; i += 1) expanded.push(label);
  }
  if (!expanded.length) return [];
  const perPage = columns * rows;
  const pages = [];
  for (let offset = 0; offset < expanded.length; offset += perPage) {
    const page = [];
    for (let r = 0; r < rows; r += 1) {
      const row = [];
      for (let c = 0; c < columns; c += 1) {
        row.push(expanded[offset + r * columns + c] ?? null);
      }
      page.push(row);
    }
    pages.push(page);
  }
  return pages;
}

/** Form button definition navigating to the label printing screen for `model`. */
export const printLabelsButton = (model, extra = {}) => ({
  label: 'Print Labels',
  ...extra,
  run: (db, r) => ({ db, go: `#/labels/${model}?ids=${r.id}` }),
});

/** List action definition navigating to the label printing screen for selected records of `model`. */
export const printLabelsListAction = (model) => ({
  label: 'Print Labels',
  requiresSelection: true,
  run: (db, ids) => ({ db, go: `#/labels/${model}?ids=${ids.join(',')}` }),
});

/** Allocation labels for one or more source transfers: one per allocated unit, rounded up. */
export function allocationLabels(db, pickingIds, { outPickingId = null } = {}) {
  const ids = Array.isArray(pickingIds) ? pickingIds : (pickingIds != null ? [pickingIds] : []);
  const report = allocationReport(db, ids);
  if (report.reason) return [];
  const outId = outPickingId ? Number(outPickingId) : null;
  const out = [];
  for (const entry of report.products) {
    const productDisplay = entry.product?.default_code ? `[${entry.product.default_code}] ${entry.product.name}` : (entry.product?.name ?? '');
    for (const need of entry.needs) {
      if (need.assigned <= EPS) continue;
      if (outId && need.picking.id !== outId) continue;
      const copies = Math.ceil(need.assigned - EPS);
      if (copies <= 0) continue;
      const partner = need.partner ?? null;
      out.push({
        productId: entry.product.id,
        product: entry.product?.name ?? '',
        productDisplay,
        reference: entry.product?.default_code ?? '',
        barcode: entry.product?.barcode ?? '',
        pickingId: need.picking.id,
        pickingName: need.picking.name ?? '',
        sourceDocument: need.origin || need.picking.name || '',
        partnerName: partner?.name ?? '',
        partner,
        address: partner ? addressLines(partner, 'Tax ID') : [],
        copies,
      });
    }
  }
  return out;
}
