// Product availability of transfers (Odoo 20 stock.move _compute_forecast_information, stock.picking
// _compute_products_availability and _search_products_availability_state): what each delivery or internal line can
// count on, the transfer's "Available" / "Exp <date>" / "Not Available", and the "Late Availability" filter.
import { dateLocale, t } from '../i18n.js';
import { dayOf } from './common.js';
import { forecastHref, warehouseOfLocation } from './forecast-pool.js';
import { heldQty, isGoods } from './picking.js';
import { forecastReport, productQuantities } from './stock-forecast-report.js';
import { defaultStockLocationId } from './stock-location.js';

const EPS = 1e-8;
// Odoo shows availability on outgoing and internal operations only (picking_type_code in ('outgoing', 'internal')).
const SHOWN_TYPES = new Set(['outgoing', 'internal']);
// Odoo's waiting / confirmed / assigned: Mizan's Waiting holds both waiting states, Ready is assigned.
const OPEN = new Set(['waiting', 'ready']);
// Forecasted Report lines that cover a demand (replenishment_filled); the rest of a demand is "Not Available".
const FILLED = new Set(['reserved', 'stock', 'transit', 'supply']);

/** Per database version: raw transfers by id, the later steps each transfer feeds, and the report forecasts read so far. */
const CACHE = new WeakMap();
function cacheOf(db) {
  const records = db?.records;
  if (!records) return { byId: new Map(), children: new Map(), demands: new Map() };
  let c = CACHE.get(records);
  if (!c) {
    const pickings = records['stock.picking'] ?? [];
    const children = new Map();
    for (const p of pickings) {
      if (p.move_orig_picking_id == null) continue;
      if (!children.has(p.move_orig_picking_id)) children.set(p.move_orig_picking_id, []);
      children.get(p.move_orig_picking_id).push(p);
    }
    c = { byId: new Map(pickings.map((p) => [p.id, p])), children, demands: new Map() };
    CACHE.set(records, c);
  }
  return c;
}

const companyOf = (picking) => picking.company_id ?? 1;
/** Where a line takes its goods from: its own place, the transfer's, else the company's main stock. */
const sourceOf = (db, picking, line) => line.location_id ?? picking.location_id ?? defaultStockLocationId(db, companyOf(picking));
/** Odoo forecasts a line within the warehouse it leaves; a place outside every warehouse is judged on the whole company. */
const warehouseFor = (db, picking, line) => warehouseOfLocation(db, sourceOf(db, picking, line)) ?? null;
const qtyOf = (line) => Number(line?.qty) || 0;
const laterDay = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/**
 * Odoo's _get_forecast_availability_outgoing: for every transfer line that is a demand of the product's Forecasted
 * Report (one warehouse, or the company), the covered quantity and the latest receipt date it waits for. Lines are
 * read in the report's order: a covered part adds to the quantity and takes the receipt date of the supply behind it
 * (none for stock already there), and an uncovered part leaves the line at minus what is missing.
 */
function demandForecasts(db, company, warehouseId, productId) {
  const cache = cacheOf(db);
  const key = `${company}:${warehouseId ?? ''}:${productId}`;
  if (cache.demands.has(key)) return cache.demands.get(key);
  const byLine = new Map();
  for (const l of forecastReport(db, productId, { companyId: company, warehouseId }).lines) {
    if (l.usedByKind !== 'picking' || l.usedById == null || !(l.qty > EPS)) continue;
    const k = `${l.usedById}:${l.usedByLine}`;
    const [qty, date] = byLine.get(k) ?? [0, null];
    if (!FILLED.has(l.kind)) byLine.set(k, [-l.qty, null]);
    else byLine.set(k, [qty + l.qty, l.kind === 'supply' && l.receiptDate ? laterDay(dayOf(l.receiptDate), date) : null]);
  }
  cache.demands.set(key, byLine);
  return byLine;
}

const reportForecast = (db, picking, line, index) => {
  const found = demandForecasts(db, companyOf(picking), warehouseFor(db, picking, line), line.product_id).get(`${picking.id}:${index}`);
  return found ? { availability: found[0], expectedDate: found[1] } : null;
};

/**
 * An earlier step of a multi-step route (pick, pack) is no demand of the report itself: Odoo counts it by its final
 * destination (forecasted_location_id), so it takes what the later steps of the same product can count on.
 */
function fedStepForecast(db, picking, line) {
  const cache = cacheOf(db);
  const seen = new Set([picking.id]);
  let missing = 0;
  let date = null;
  let found = false;
  const visit = (step) => {
    for (const next of cache.children.get(step.id) ?? []) {
      if (seen.has(next.id) || !OPEN.has(next.state) || companyOf(next) !== companyOf(picking)) continue;
      seen.add(next.id);
      let own = false;
      (next.move_ids ?? []).forEach((m, i) => {
        if (m.product_id !== line.product_id) return;
        const f = reportForecast(db, next, m, i);
        if (!f) return;
        own = true;
        found = true;
        if (f.availability < qtyOf(m) - EPS) missing += qtyOf(m) - Math.max(0, f.availability);
        else date = laterDay(f.expectedDate, date);
      });
      if (!own) visit(next);
    }
  };
  visit(picking);
  if (!found) return null;
  return missing > EPS ? { availability: -missing, expectedDate: null } : { availability: qtyOf(line), expectedDate: date };
}

/** Whether a line is still the stored one at its place, so the report (built from stored transfers) speaks for it. */
const sameAsStored = (stored, picking, line, index) => {
  const s = stored?.move_ids?.[index];
  return Boolean(s && stored.state === picking.state && s.product_id === line.product_id && qtyOf(s) === qtyOf(line)
    && (s.location_id ?? null) === (line.location_id ?? null) && (s.lot_name || '') === (line.lot_name || ''));
};

/**
 * Odoo's stock.move forecast_availability and forecast_expected_date for line `index` of a delivery or internal
 * transfer, or null where Odoo does not show it (other operations, done or cancelled transfers, unsaved changes it
 * cannot judge yet).
 * - A product that keeps no stock, or a line without a product: its demand.
 * - A line that holds all its demand (Odoo's assigned move): what it holds.
 * - A draft line: the free quantity when it covers the demand, else the forecasted quantity, less the demand when
 *   even that falls short (Odoo's draft _is_consuming branch).
 * - Any other line: what its product's Forecasted Report covers for it, with the date of the receipt it waits for.
 */
export function lineForecast(db, picking, line, index) {
  if (!picking || !line || !SHOWN_TYPES.has(picking.picking_type) || !['draft', ...OPEN].includes(picking.state)) return null;
  const qty = qtyOf(line);
  if (!line.product_id || !isGoods(db, line)) return { availability: qty, expectedDate: null };
  if (picking.state === 'draft') {
    const q = productQuantities(db, line.product_id, { companyId: companyOf(picking), warehouseId: warehouseFor(db, picking, line) });
    if (q.free >= qty - EPS) return { availability: q.free, expectedDate: null };
    return { availability: q.forecasted >= qty - EPS ? q.forecasted : q.forecasted - qty, expectedDate: null };
  }
  const held = heldQty(picking, line);
  if (qty > EPS && held >= qty - EPS) return { availability: held, expectedDate: null };
  const i = Number.isInteger(index) ? index : (picking.move_ids ?? []).indexOf(line);
  if (picking.id == null || i < 0 || !sameAsStored(cacheOf(db).byId.get(picking.id), picking, line, i)) return null;
  return reportForecast(db, picking, line, i) ?? fedStepForecast(db, picking, line) ?? { availability: 0, expectedDate: null };
}

/**
 * Odoo's _compute_products_availability: on an open delivery or internal transfer, "Not Available" (late) as soon as a
 * line cannot be covered, else "Exp <date>" for the latest date a line waits for (late when that is after the
 * scheduled date, else expected), else "Available". Null (Odoo's False) on any other transfer.
 */
export function pickingAvailability(db, picking) {
  if (!picking || !OPEN.has(picking.state) || !SHOWN_TYPES.has(picking.picking_type)) return null;
  let date = null;
  const lines = picking.move_ids ?? [];
  for (let i = 0; i < lines.length; i += 1) {
    const f = lineForecast(db, picking, lines[i], i);
    if (!f) continue;
    if (lines[i].product_id && f.availability < qtyOf(lines[i]) - EPS) return { text: 'Not Available', state: 'late' };
    date = laterDay(f.expectedDate, date);
  }
  if (!date) return { text: 'Available', state: 'available' };
  return { text: `Exp ${date}`, state: picking.scheduled_date && dayOf(picking.scheduled_date) < date ? 'late' : 'expected' };
}

/**
 * Odoo's _search_products_availability_state for 'late' (the "Late Availability" filter): an open transfer with a line
 * fully covered only by a receipt dated after the transfer's scheduled date. As in Odoo, a line that cannot be covered
 * at all does not match it, though the transfer reads "Not Available".
 */
export function hasLateAvailability(db, picking) {
  if (!picking || !OPEN.has(picking.state) || !picking.scheduled_date) return false;
  const scheduled = dayOf(picking.scheduled_date);
  return (picking.move_ids ?? []).some((line, i) => {
    const f = lineForecast(db, picking, line, i);
    return Boolean(f?.expectedDate) && Math.abs(f.availability - qtyOf(line)) <= EPS && f.expectedDate > scheduled;
  });
}

const formatDay = (iso) => new Date(`${iso}T00:00`).toLocaleDateString(dateLocale, { month: 'short', day: 'numeric', year: 'numeric' });
/** "Exp <date>" in the user's language and date format; the plain labels translated. */
export const availabilityText = (text) => {
  const exp = /^Exp (\d{4}-\d{2}-\d{2})$/.exec(text ?? '');
  return exp ? t('Exp {date}', { date: formatDay(exp[1]) }) : t(text ?? '');
};

/** Odoo's decorations: green once the transfer is ready or everything is there, red when late, amber otherwise. */
const pickingTone = (r, db) => {
  const a = pickingAvailability(db, r);
  if (!a) return null;
  if (r.state === 'ready' || a.state === 'available') return 'success';
  return a.state === 'late' ? 'danger' : 'warning';
};

/** The move line's forecast widget (Odoo forecast_widget): its badge text and colour. */
const lineWillBeFulfilled = (f) => f.availability >= f.qty - EPS;
const lineText = (f) => (!lineWillBeFulfilled(f) ? 'Not Available' : f.expectedDate ? `Exp ${f.expectedDate}` : 'Available');
const lineTone = (f) => {
  if (!f) return null;
  if (!lineWillBeFulfilled(f)) return 'danger';
  if (!f.expectedDate) return 'success';
  return f.deadline && f.expectedDate > f.deadline ? 'danger' : 'warning';
};
const shownFor = (r) => SHOWN_TYPES.has(r?.picking_type) && !['done', 'cancel'].includes(r?.state);

/** The forecast badge of a delivery or internal line; `index` is the line's place in the transfer (ui.jsx Lines). */
const FORECAST_FIELD = {
  type: 'char', label: 'Forecast Availability', hideHeader: true, readonly: true, displayOnly: true,
  // A line with nothing to move shows no badge, as in Odoo.
  compute: (line, db, picking, index) => {
    if (!shownFor(picking) || !(qtyOf(line) > 0)) return null;
    const raw = (picking?.move_ids ?? [])[index];
    const f = lineForecast(db, picking, raw ?? line, Number.isInteger(index) ? index : undefined);
    if (!f) return null;
    return { ...f, qty: qtyOf(line), deadline: picking?.date_deadline ? dayOf(picking.date_deadline) : null, productId: line.product_id, warehouseId: warehouseFor(db, picking, raw ?? line) };
  },
  format: (v) => (v && typeof v === 'object' ? availabilityText(lineText(v)) : ''),
  tone: (v) => (v && typeof v === 'object' ? lineTone(v) : null),
  href: (v, line, db) => (v?.productId && isGoods(db, { product_id: v.productId }) ? forecastHref(v.productId, v.warehouseId) : null),
};

/** The stock.picking of `base` with the availability fields, the forecast column of its lines and the filter. */
export function extendPickingForAvailability(base) {
  const moveField = base.fields.move_ids;
  const list = base.list?.includes('products_availability') ? base.list
    : base.list?.includes('scheduled_date') ? base.list.flatMap((f) => (f === 'scheduled_date' ? [f, 'products_availability'] : [f]))
      : [...(base.list ?? []), 'products_availability'];
  const groups = (base.form?.groups ?? []).map((g) => {
    if (g.includes('products_availability')) return g;
    // After the scheduled date and its deadline, as in Odoo's form.
    const at = Math.max(g.indexOf('scheduled_date'), g.findIndex((f) => Array.isArray(f?.fields) && f.fields.includes('date_deadline')));
    if (at < 0) return g;
    return [...g.slice(0, at + 1), 'products_availability', ...g.slice(at + 1)];
  });
  const lateRow = [{ id: 'late_availability', label: 'Late Availability', fn: (r, db) => hasLateAvailability(db, r) }];
  const filters = (base.filters ?? []).some((row) => row.some((f) => f.id === 'late_availability')) ? base.filters
    : (base.filters ?? []).flatMap((row) => (row.some((f) => f.id === 'late') ? [row, lateRow] : [row]));
  return {
    ...base,
    fields: {
      ...base.fields,
      products_availability: {
        type: 'char', label: 'Product Availability', help: 'Latest product availability status of the picking', readonly: true, lazy: true, optional: 'hide',
        compute: (r, db) => pickingAvailability(db, r)?.text ?? null,
        format: (v) => availabilityText(v),
        tone: (_v, r, db) => pickingTone(r, db),
        hideWhen: (r) => !SHOWN_TYPES.has(r?.picking_type) || !OPEN.has(r?.state),
      },
      products_availability_state: {
        type: 'selection', label: 'Product Availability State', readonly: true, lazy: true, hidden: true,
        options: [['available', 'Available'], ['expected', 'Expected'], ['late', 'Late']],
        compute: (r, db) => pickingAvailability(db, r)?.state ?? null,
      },
      move_ids: {
        ...moveField,
        columnsFor: (record, db) => {
          const cols = moveField.columnsFor ? moveField.columnsFor(record, db) : Object.entries(moveField.fields);
          return shownFor(record) ? cols : cols.filter(([k]) => k !== 'forecast_availability');
        },
        // Right after the product, as Odoo's forecast widget column.
        fields: Object.fromEntries(Object.entries(moveField.fields).flatMap(([k, f]) => (k === 'product_id' ? [[k, f], ['forecast_availability', FORECAST_FIELD]] : [[k, f]]))),
      },
    },
    list,
    filters,
    form: { ...base.form, groups },
  };
}
