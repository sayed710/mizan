// Product availability of transfers (Odoo 20 stock.move _compute_forecast_information, stock.picking
// _compute_products_availability and _search_products_availability_state): what each delivery or internal line can
// count on, the transfer's "Available" / "Exp <date>" / "Not Available", and the "Late Availability" filter.
import { dateLocale, t } from '../i18n.js';
import { dayOf, today } from './common.js';
import { forecastHref, warehouseOfLocation } from './forecast-pool.js';
import { heldQty, isGoods } from './picking.js';
import { pendingSource } from './allocation-source.js';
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
 * (none for stock already there), and an uncovered part leaves the line at minus what is missing. A supply always has
 * a date in Odoo (max(move_in.date, date so far)), so one without a date here keeps the date found so far.
 * `coveredDate` is the latest receipt date of the covered part alone, which an uncovered part does not clear.
 * The report is read as of `day` (lots past their removal date drop out), which is part of the cache key.
 */
function demandForecasts(db, company, warehouseId, productId, day) {
  const cache = cacheOf(db);
  const key = `${day}:${company}:${warehouseId ?? ''}:${productId}`;
  if (cache.demands.has(key)) return cache.demands.get(key);
  const byLine = new Map();
  for (const l of forecastReport(db, productId, { companyId: company, warehouseId, asOf: day }).lines) {
    if (l.usedByKind !== 'picking' || l.usedById == null || !(l.qty > EPS)) continue;
    const k = `${l.usedById}:${l.usedByLine}`;
    const prev = byLine.get(k) ?? { availability: 0, expectedDate: null, coveredDate: null };
    if (!FILLED.has(l.kind)) {
      byLine.set(k, { availability: -l.qty, expectedDate: null, coveredDate: prev.coveredDate });
      continue;
    }
    const receipt = l.kind === 'supply' && l.receiptDate ? dayOf(l.receiptDate) : null;
    byLine.set(k, {
      availability: prev.availability + l.qty,
      expectedDate: l.kind === 'supply' ? laterDay(receipt, prev.expectedDate) : null,
      coveredDate: laterDay(receipt, prev.coveredDate),
    });
  }
  cache.demands.set(key, byLine);
  return byLine;
}

const reportEntry = (db, picking, line, index) => (line?.product_id == null ? null
  : demandForecasts(db, companyOf(picking), warehouseFor(db, picking, line), line.product_id, today()).get(`${picking.id}:${index}`) ?? null);
const reportForecast = (db, picking, line, index) => {
  const found = reportEntry(db, picking, line, index);
  return found ? { availability: found.availability, expectedDate: found.expectedDate } : null;
};

/**
 * The demand lines of the later open steps a transfer feeds, for one product, in their order: each with its quantity,
 * the part its Forecasted Report covers and the latest receipt date of that part. A step with no such line of its own
 * (a pack step between pick and ship) passes on the lines of the steps it feeds.
 */
function laterDemands(db, picking, productId) {
  const cache = cacheOf(db);
  const seen = new Set([picking.id]);
  const parts = [];
  const visit = (step) => {
    for (const next of cache.children.get(step.id) ?? []) {
      if (seen.has(next.id) || !OPEN.has(next.state) || companyOf(next) !== companyOf(picking)) continue;
      seen.add(next.id);
      const own = [];
      (next.move_ids ?? []).forEach((m, i) => {
        if (m.product_id !== productId) return;
        const f = reportEntry(db, next, m, i);
        if (!f) return;
        const qty = qtyOf(m);
        // A negative availability is minus the part nothing covers (the report's last line for that demand).
        const covered = f.availability >= 0 ? Math.min(f.availability, qty) : Math.max(0, qty + f.availability);
        own.push({ covered, missing: Math.max(0, qty - covered), date: f.coveredDate });
      });
      if (own.length) parts.push(...own);
      else visit(next);
    }
  };
  visit(picking);
  return parts;
}

/**
 * An earlier step of a multi-step route (pick, pack) is no demand of the report itself: Odoo counts it by its final
 * destination (forecasted_location_id), so each of its lines takes what its own share of the later steps' demand can
 * count on. The steps of a route carry the same lines in the same order, so the lines of the product are matched in
 * order by quantity (as the report shares out what an earlier step holds): within each later line the covered part
 * comes first, then the missing part. A line the later steps no longer ask for is left to the caller (null).
 */
function fedStepForecast(db, picking, line, index) {
  const parts = laterDemands(db, picking, line.product_id);
  if (!parts.length) return null;
  let at = 0;
  let coveredLeft = parts[0].covered;
  let missingLeft = parts[0].missing;
  const take = (need) => {
    const got = { covered: 0, missing: 0, date: null, any: false };
    let rest = need;
    while (rest > EPS && at < parts.length) {
      const c = Math.min(rest, coveredLeft);
      if (c > EPS) { got.covered += c; got.date = laterDay(parts[at].date, got.date); got.any = true; }
      coveredLeft -= c;
      rest -= c;
      const m = Math.min(rest, missingLeft);
      if (m > EPS) { got.missing += m; got.any = true; }
      missingLeft -= m;
      rest -= m;
      if (coveredLeft <= EPS && missingLeft <= EPS) {
        at += 1;
        coveredLeft = parts[at]?.covered ?? 0;
        missingLeft = parts[at]?.missing ?? 0;
      }
    }
    // More than the later steps ask for: what they do not ask for has nothing behind it.
    got.missing += Math.max(0, rest);
    return got;
  };
  const lines = picking.move_ids ?? [];
  for (let j = 0; j <= index && j < lines.length; j += 1) {
    const m = j === index ? line : lines[j];
    // A line that is a demand of the report itself takes nothing of the later steps.
    if (m?.product_id !== line.product_id || (j !== index && reportEntry(db, picking, m, j))) continue;
    const got = take(qtyOf(m));
    if (j !== index) continue;
    if (!got.any) return null;
    return got.missing > EPS ? { availability: -got.missing, expectedDate: null } : { availability: qtyOf(line), expectedDate: got.date };
  }
  return null;
}

// What a transfer's demand in the report depends on (Odoo's _compute_forecast_information depends on the move's product,
// quantity, operation type, priority, state and location): the transfer's and the line's.
const PICKING_KEYS = ['state', 'picking_type', 'location_id', 'location_dest_id', 'priority', 'move_orig_picking_id'];
const LINE_KEYS = ['product_id', 'location_id', 'location_dest_id', 'lot_name', 'package_id', 'uom_id', 'allocated_from'];
const norm = (v) => (v === undefined || v === '' ? null : v);
/**
 * Whether a line is still the stored one at its place, so the report (built from stored transfers) speaks for it.
 * `withQty` false leaves the quantity out: a lowered demand keeps the reservation behind it.
 */
const sameAsStored = (stored, picking, line, index, withQty = true) => {
  const s = stored?.move_ids?.[index];
  if (!s || companyOf(stored) !== companyOf(picking) || PICKING_KEYS.some((k) => norm(stored[k]) !== norm(picking[k])) || LINE_KEYS.some((k) => norm(s[k]) !== norm(line[k]))) return false;
  return !withQty || qtyOf(s) === qtyOf(line);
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
  const i = Number.isInteger(index) ? index : (picking.move_ids ?? []).indexOf(line);
  const stored = picking.id == null || i < 0 ? null : cacheOf(db).byId.get(picking.id);
  // What a line holds comes from its stored reservation: an unsaved change of product, place, lot or package is not it.
  if (!sameAsStored(stored, picking, line, i, false)) return null;
  const held = heldQty(picking, line);
  if (qty > EPS && held >= qty - EPS) return { availability: held, expectedDate: null };
  const allocSrc = pendingSource(db, line);
  if (allocSrc) return { availability: qty, expectedDate: allocSrc.scheduled_date ? dayOf(allocSrc.scheduled_date) : null };
  if (!sameAsStored(stored, picking, line, i)) return null;
  return reportForecast(db, picking, line, i) ?? fedStepForecast(db, picking, line, i) ?? { availability: 0, expectedDate: null };
}

/**
 * Odoo's _compute_products_availability: on an open delivery or internal transfer, "Not Available" (late) as soon as a
 * line cannot be covered, else "Exp <date>" for the latest date a line waits for (late when that is after the
 * scheduled date, else expected), else "Available". Null (Odoo's False) on any other transfer, and while a line has
 * unsaved changes that cannot be judged yet (it is not known to be available).
 */
export function pickingAvailability(db, picking) {
  if (!picking || !OPEN.has(picking.state) || !SHOWN_TYPES.has(picking.picking_type)) return null;
  let date = null;
  const lines = picking.move_ids ?? [];
  // A line added or removed on the form changes what the others can count on: nothing is judged until it is saved.
  const stored = picking.id == null ? null : cacheOf(db).byId.get(picking.id);
  if (stored && (stored.move_ids ?? []).length !== lines.length) return null;
  for (let i = 0; i < lines.length; i += 1) {
    const f = lineForecast(db, picking, lines[i], i);
    if (!f) return null;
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
  type: 'char', label: 'Forecast Availability', hideHeader: true, readonly: true, displayOnly: true, hrefTitle: 'Forecasted Report',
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
