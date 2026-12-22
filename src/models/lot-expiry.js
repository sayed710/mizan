// Product expiration dates (Odoo product_expiry), lot details, FEFO delivery confirmation, and serial/lot generation.
// Extends physical-inventory.js product, logistics.js stock.lot, and picking-type.js stock.picking.
import { create, getActiveCompany, read, write } from '../orm.js';
import { t } from '../i18n.js';
import { currentActor, employeeFor } from './actor.js';
import { inventoryFeature } from './inventory-features.js';
import { addDays, dayOf, today } from './common.js';
import { pastRemoval, productExpiryOn } from './location-strategy.js';
import { toCustomer } from './return-chain.js';
import { getLotReceiptDate, logisticsModels, withLotReceiptDate } from './logistics.js';
import { physicalInventoryModels } from './physical-inventory.js';
import { pickingTypeModels } from './picking-type.js';
import { advanceAfterGenerate, applySerialPrefixFormat, generateLotNames, peekSequence, productLotSequence } from './lot-sequence.js';
import { lineDestination } from './putaway.js';

export { pastRemoval };

function dayDiff(fromDate, toDate) {
  const [y1, m1, d1] = dayOf(fromDate).split('-').map(Number);
  const [y2, m2, d2] = dayOf(toDate).split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

const isExpiredAlert = (r) => Boolean(r?.expiration_date && dayOf(r.expiration_date) <= today());

/**
 * Odoo stock product.template responsible_id defaults to the creating user (default=lambda self: self.env.uid): the
 * employee linked to `login`, unless the values set a Responsible themselves (null included) or an earlier default did.
 */
function responsibleDefault(db, vals, out, login) {
  if (vals?.responsible_id !== undefined || out?.responsible_id !== undefined) return {};
  const id = employeeFor(db, login)?.id ?? null;
  return id ? { responsible_id: id } : {};
}

const EXPIRY_TIMES = ['expiration_time', 'use_time', 'removal_time', 'alert_time'];
const MAX_GENERATED_LOTS = 1000;
const isTrackedGoods = (r) => r?.type === 'goods' && ['lot', 'serial'].includes(r?.tracking);
const doneQty = (l) => (l.quantity == null || l.quantity === '' ? Number(l.qty) || 0 : Number(l.quantity) || 0);
const roundQty = (n) => Math.round(n * 1e6) / 1e6;

function computeFromExpiration(product, exp) {
  return {
    use_date: addDays(exp, -(Number(product.use_time) || 0)),
    removal_date: addDays(exp, -(Number(product.removal_time) || 0)),
    alert_date: addDays(exp, -(Number(product.alert_time) || 0)),
  };
}

const lotMatchesLine = (lot, line) => line.product_id === lot.product_id
  && (line.lot_id === lot.id || (Boolean(line.lot_name) && line.lot_name === lot.name));

/** Partner of the last done customer delivery holding this lot. */
function lastDeliveryPartnerId(db, lot) {
  if (!lot?.id) return null;
  const company = lot.company_id ?? 1;
  const deliveries = (db.records['stock.picking'] ?? [])
    .filter((p) => p.state === 'done' && toCustomer(db, p) && (p.company_id ?? 1) === company)
    .filter((p) => (p.move_ids ?? []).some((m) => lotMatchesLine(lot, m)))
    .sort((a, b) => (a.date_done ?? '').localeCompare(b.date_done ?? '') || a.id - b.id);
  return deliveries.at(-1)?.partner_id ?? null;
}

const isAppliedCount = (p) => p.origin === 'Physical Inventory' && p.state === 'done';
const findLot = (db, productId, company, item) => {
  const lots = db.records['stock.lot'] ?? [];
  if (item.lot_id) return lots.find((l) => l.id === item.lot_id) ?? null;
  if (!item.lot_name) return null;
  return lots.find((l) => l.product_id === productId && (l.company_id ?? 1) === company && l.name === item.lot_name) ?? null;
};

// The lot form reads the deliveries for several fields, its smart button and the recall email: compute them once per
// saved state.
const deliveryCache = new WeakMap();

/**
 * Delivery lines of this lot (Odoo stock.lot._get_delivery_move_lines_by_lot): done lines of outgoing transfers, or of
 * done transfers to a customer or transit location, that moved the lot; and, through done manufacturing orders that
 * consumed the lot, the delivery lines of the lots they produced. Each entry names the transfer, the line, the lot the
 * line moved and where the line went (`usage`).
 */
export function lotDeliveryLines(db, lot) {
  if (!lot?.id) return [];
  const records = db?.records;
  const key = `${lot.id}\u0000${lot.company_id ?? 1}\u0000${lot.product_id}\u0000${lot.name}`;
  let cached = records && typeof records === 'object' ? deliveryCache.get(records) : null;
  if (cached?.has(key)) return cached.get(key).map((entry) => ({ ...entry }));
  const lines = findLotDeliveryLines(db, lot);
  if (records && typeof records === 'object') {
    if (!cached) deliveryCache.set(records, (cached = new Map()));
    cached.set(key, lines);
  }
  return lines.map((entry) => ({ ...entry }));
}

/**
 * Delivery transfers of this lot (Odoo stock.lot._find_delivery_ids_by_lot): the transfers of its delivery lines.
 */
export function lotDeliveryIds(db, lot) {
  return [...new Set(lotDeliveryLines(db, lot).map((entry) => entry.picking_id))].sort((a, b) => a - b);
}

function findLotDeliveryLines(db, lot) {
  const company = lot.company_id ?? 1;
  const usage = (id) => (id ? read(db, 'stock.location', id)?.usage : null);
  const pickings = (db.records['stock.picking'] ?? []).filter((p) => p.state === 'done' && (p.company_id ?? 1) === company && !isAppliedCount(p));
  const productions = (db.records['mrp.production'] ?? []).filter((mo) => mo.state === 'done' && (mo.company_id ?? 1) === company);
  const out = [];
  const seen = new Set([lot.id]);
  const queue = [lot];
  while (queue.length) {
    const current = queue.shift();
    for (const p of pickings) {
      (p.move_ids ?? []).forEach((m, index) => {
        if (!lotMatchesLine(current, m) || !(doneQty(m) > 0)) return;
        const dest = usage(lineDestination(p, m));
        if (p.picking_type === 'outgoing' || ['customer', 'transit'].includes(dest)) {
          out.push({ picking_id: p.id, line_index: index, lot_id: current.id, product_id: m.product_id, usage: dest ?? null });
        }
      });
    }
    for (const mo of productions) {
      // Only a component line that consumed the lot (Odoo traces done move lines; an unconsumed line has none).
      if (!(mo.move_raw ?? []).some((raw) => lotMatchesLine(current, raw) && (Number(raw.consumed ?? raw.to_consume) || 0) > 0)) continue;
      const produced = findLot(db, mo.product_id, company, { lot_id: mo.lot_id, lot_name: mo.lot_name });
      if (produced && !seen.has(produced.id)) {
        seen.add(produced.id);
        queue.push(produced);
      }
    }
  }
  return out.sort((a, b) => a.picking_id - b.picking_id || a.line_index - b.line_index);
}

/** IDs of all transfers in the lot's company that reference this lot. */
export function lotPickingIds(db, lot) {
  if (!lot?.id) return [];
  const company = lot.company_id ?? 1;
  return (db.records['stock.picking'] ?? [])
    .filter((p) => (p.company_id ?? 1) === company && (p.move_ids ?? []).some((m) => lotMatchesLine(lot, m)))
    .map((p) => p.id);
}

function lotHasMoves(db, before, lotId) {
  const company = before.company_id ?? 1;
  if ((db.records['stock.quant'] ?? []).some((q) => q.lot_id === lotId)) return true;
  if ((db.records['stock.picking'] ?? []).some((p) => p.state !== 'cancel' && (p.company_id ?? 1) === company
    && (p.move_ids ?? []).some((m) => m.product_id === before.product_id && (m.lot_id === lotId || (m.lot_name && m.lot_name === before.name))))) return true;
  return (db.records['mrp.production'] ?? []).some((mo) => mo.state === 'done' && (mo.company_id ?? 1) === company
    && mo.product_id === before.product_id && (mo.lot_id === lotId || (mo.lot_name && mo.lot_name === before.name)));
}


/**
 * Split a receipt line into one line per serial (qty 1) or per lot, preserving every other line attribute
 * and keeping total demand unchanged (any remainder stays on an unlotted line).
 */
export function generateSerialsOrLots(db, picking, values = {}) {
  const current = read(db, 'stock.picking', picking.id) ?? picking;
  if (current.picking_type !== 'incoming' || ['done', 'cancel'].includes(current.state)) {
    throw new Error('Serials/lots can only be generated on open receipts');
  }
  const moves = current.move_ids ?? [];
  const lineIndex = Number(values.line_index ?? moves.findIndex((m) => ['lot', 'serial'].includes(read(db, 'product', m.product_id)?.tracking)));
  const line = moves[lineIndex];
  if (!line) throw new Error('Select a tracked product line');
  const product = read(db, 'product', line.product_id);
  if (!product || !['lot', 'serial'].includes(product.tracking)) throw new Error('Select a tracked product line');
  const firstLot = String(values.first_lot ?? values.next_serial ?? '').trim();
  if (!firstLot) throw new Error('Enter the first serial/lot number');
  const demand = Number(line.qty) || 0;
  const company = current.company_id ?? getActiveCompany() ?? 1;
  const sequence = productLotSequence(db, product);
  let generated;
  const { lot_id: _lid, lot_name: _ln, quantity: _done, qty: _qty, ...baseLine } = line;
  let replacement;
  if (product.tracking === 'serial') {
    const count = Number(values.serial_count ?? Math.floor(demand));
    if (!Number.isInteger(count) || count <= 0) throw new Error('Number of serials must be a positive integer');
    if (count > demand + 1e-8) throw new Error('Generated quantity cannot exceed line demand');
    const names = generateLotNames(firstLot, count, sequence);
    generated = count;
    const existingLots = new Set((db.records['stock.lot'] ?? [])
      .filter((l) => l.product_id === product.id && (l.company_id ?? 1) === company)
      .map((l) => l.name));
    const lineSerials = new Set(moves.filter((m, i) => i !== lineIndex && m.product_id === product.id && m.lot_name).map((m) => m.lot_name));
    const colliding = names.find((n) => existingLots.has(n) || lineSerials.has(n));
    if (colliding) throw new Error(`Serial ${colliding} already exists for ${product.name}`);
    replacement = names.map((lot_name) => ({ ...baseLine, qty: 1, quantity: 1, lot_name }));
    const rem = roundQty(demand - count);
    if (rem > 1e-8) replacement.push({ ...baseLine, qty: rem, quantity: 0, lot_name: '' });
  } else {
    const lotQty = Number(values.lot_qty);
    const totalQty = Number(values.total_qty ?? demand);
    if (!Number.isFinite(lotQty) || lotQty <= 0) throw new Error('Quantity per lot must be positive');
    if (!Number.isFinite(totalQty) || totalQty <= 0) throw new Error('Quantity received must be positive');
    if (totalQty > demand + 1e-8) throw new Error('Generated quantity cannot exceed line demand');
    const count = Math.ceil(totalQty / lotQty - 1e-9);
    if (count > MAX_GENERATED_LOTS) throw new Error('Generate at most 1000 lots at a time');
    const chunks = Array.from({ length: count }, (_, i) => roundQty(Math.min(lotQty, totalQty - i * lotQty)));
    const names = generateLotNames(firstLot, count, sequence);
    generated = count;
    replacement = chunks.map((qty, i) => ({ ...baseLine, qty, quantity: qty, lot_name: names[i] }));
    const rem = roundQty(demand - totalQty);
    if (rem > 1e-8) replacement.push({ ...baseLine, qty: rem, quantity: 0, lot_name: '' });
  }
  const move_ids = moves.flatMap((m, i) => (i === lineIndex ? replacement : [m]));
  // Names count up by 1 and the sequence moves past them by the generated count, not by count * step,
  // as Odoo 20's action_generate_lot_line_vals does (see advanceAfterGenerate).
  return advanceAfterGenerate(write(db, 'stock.picking', current.id, { move_ids }), sequence, firstLot, generated);
}

/** The first serial/lot number the product's sequence offers, or '' when the product has no sequence. */
const offeredFirstLot = (db, productId) => {
  const seq = productLotSequence(db, read(db, 'product', productId));
  return seq ? peekSequence(seq) : '';
};

function generateWizardSpec(db, r) {
  const moves = r.move_ids ?? [];
  const tracked = moves.map((m, i) => ({ m, i, p: read(db, 'product', m.product_id) }))
    .filter(({ p }) => ['lot', 'serial'].includes(p?.tracking));
  const first = tracked[0];
  const trackingFor = (values) => {
    const idx = Number(values?.line_index ?? first?.i);
    return read(db, 'product', moves[idx]?.product_id)?.tracking ?? 'serial';
  };
  return {
    title: 'Generate Serials/Lots',
    fields: [
      {
        name: 'line_index',
        type: 'selection',
        label: 'Product Line',
        required: true,
        options: tracked.map(({ m, i, p }) => [String(i), `${p.name} (${m.qty})`]),
        default: first ? String(first.i) : null,
      },
      { name: 'first_lot', type: 'char', label: 'First Serial/Lot Number', required: true, default: first ? offeredFirstLot(db, first.m.product_id) : '' },
      {
        name: 'serial_count',
        type: 'integer',
        label: 'Number of Serial Numbers',
        required: (v) => trackingFor(v) === 'serial',
        invisible: (v) => trackingFor(v) !== 'serial',
        default: first ? Math.max(1, Math.floor(Number(first.m.qty) || 1)) : 1,
      },
      {
        name: 'lot_qty',
        type: 'float',
        label: 'Quantity per Lot',
        required: (v) => trackingFor(v) === 'lot',
        invisible: (v) => trackingFor(v) !== 'lot',
        default: 1,
      },
      {
        name: 'total_qty',
        type: 'float',
        label: 'Quantity Received',
        required: (v) => trackingFor(v) === 'lot',
        invisible: (v) => trackingFor(v) !== 'lot',
        default: first ? (Number(first.m.qty) || 1) : 1,
      },
    ],
    onchange: (values, key) => {
      if (key !== 'line_index') return {};
      const line = moves[Number(values.line_index)];
      if (!line) return {};
      const qty = Number(line.qty) || 1;
      const offered = offeredFirstLot(db, line.product_id);
      // A number another line's sequence offered is not this product's: clear it; keep a number the user typed.
      const stale = !offered && Boolean(values.first_lot) && tracked.some(({ m }) => offeredFirstLot(db, m.product_id) === values.first_lot);
      return { serial_count: Math.max(1, Math.floor(qty)), total_qty: qty, ...(offered || stale ? { first_lot: offered } : {}) };
    },
  };
}

function expiredMovedLots(db, picking, date) {
  const refDate = dayOf(date ?? today());
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const lots = db.records['stock.lot'] ?? [];
  const found = [];
  for (const m of picking.move_ids ?? []) {
    if (doneQty(m) <= 0) continue;
    const lot = m.lot_id
      ? lots.find((l) => l.id === m.lot_id)
      : (m.lot_name ? lots.find((l) => l.product_id === m.product_id && l.name === m.lot_name && (l.company_id ?? 1) === company) : null);
    if (lot) {
      if ((lot.expiration_date && dayOf(lot.expiration_date) <= refDate) || (lot.removal_date && dayOf(lot.removal_date) < refDate)) {
        if (!found.includes(lot.name)) found.push(lot.name);
      }
      continue;
    }
    if (picking.picking_type === 'incoming' && m.lot_name) {
      const product = read(db, 'product', m.product_id);
      const exp = m.expiration_date || (product?.use_expiration_date ? addDays(refDate, Number(product.expiration_time) || 0) : null);
      const rem = exp && product?.use_expiration_date ? addDays(exp, -(Number(product.removal_time) || 0)) : null;
      if ((exp && dayOf(exp) <= refDate) || (rem && dayOf(rem) < refDate)) {
        if (!found.includes(m.lot_name)) found.push(m.lot_name);
      }
    }
  }
  return found;
}

/** Internal stock of lots, by lot id: Odoo's quants with quantity > 0 in an internal location. */
function lotsInInternalStock(db, lotIds) {
  const usage = new Map();
  const internal = (locationId) => {
    if (!usage.has(locationId)) usage.set(locationId, read(db, 'stock.location', locationId)?.usage === 'internal');
    return usage.get(locationId);
  };
  return new Set((db.records['stock.quant'] ?? [])
    .filter((q) => lotIds.has(q.lot_id) && Number(q.quantity) > 0 && internal(q.location_id))
    .map((q) => q.lot_id));
}

/**
 * Odoo product_expiry stock.lot._alert_date_exceeded, run by the stock scheduler: every lot whose alert date has come
 * (on or before `at`) and that still has stock in an internal location gets one To-Do activity "Alert Date Reached",
 * assigned to the product's Responsible (the administrator otherwise), and is marked reminded so it never gets another,
 * even if its alert date changes later. Lots with no internal stock are left for a later run. Needs Expiration Dates.
 * `tolerant` wraps each lot's step, so one lot that cannot be saved does not stop the others.
 */
export function alertDateExceeded(db, at = today(), tolerant = (step) => step) {
  if (!productExpiryOn(db)) return db;
  const day = dayOf(at);
  const due = (db.records['stock.lot'] ?? []).filter((l) => l.alert_date && dayOf(l.alert_date) <= day && !l.product_expiry_reminded);
  if (!due.length) return db;
  const inStock = lotsInInternalStock(db, new Set(due.map((l) => l.id)));
  const todoType = (db.records['mail.activity.type'] ?? []).find((a) => a.active !== false && a.name === 'To-Do');
  const remindLotAlert = (acc, lotId) => {
    const lot = read(acc, 'stock.lot', lotId);
    if (!lot || lot.product_expiry_reminded) return acc;
    const responsible = read(acc, 'product', lot.product_id)?.responsible_id;
    const withActivity = create(acc, 'mail.activity', {
      res_model: 'stock.lot',
      res_id: lot.id,
      res_name: lot.name ?? '',
      activity_type: 'todo',
      ...(todoType ? { activity_type_id: todoType.id } : {}),
      summary: t('Alert Date Reached'),
      note: t('The alert date has been reached for this lot/serial number'),
      date_deadline: day,
      company_id: lot.company_id ?? 1,
      ...(responsible && read(acc, 'hr.employee', responsible) ? { user_id: responsible } : {}),
    }).db;
    return write(withActivity, 'stock.lot', lot.id, { product_expiry_reminded: true });
  };
  return due.filter((l) => inStock.has(l.id)).reduce((acc, l) => tolerant(remindLotAlert)(acc, l.id), db);
}

/** Expiry fields of a lot exist only with Expiration Dates (Odoo product_expiry): hidden on forms, lists and group-bys when off. */
const expiryOnly = {
  hideWhen: (r, db) => !productExpiryOn(db),
  hideColumnWhen: (db) => !productExpiryOn(db),
  groupByWhen: (db) => productExpiryOn(db),
};

export const lotExpiryModels = {
  get product() {
    const base = physicalInventoryModels.product;
    // Expiration Dates off: Odoo has none of product_expiry's product fields.
    const hideTime = (r, db) => !r?.use_expiration_date || !isTrackedGoods(r) || !productExpiryOn(db);
    return {
      ...base,
      fields: {
        ...base.fields,
        use_expiration_date: { type: 'boolean', label: 'Expiration Date', hideWhen: (r, db) => !isTrackedGoods(r) || !productExpiryOn(db), help: 'When this box is ticked, you have the possibility to manage the expiration dates of your products.' },
        expiration_time: { type: 'integer', label: 'Expiration Time', hideWhen: hideTime, help: 'Number of days after receipt after which the goods expire.' },
        use_time: { type: 'integer', label: 'Best Before Time', hideWhen: hideTime, help: 'Number of days before the Expiration Date after which the goods start deteriorating.' },
        removal_time: { type: 'integer', label: 'Removal Time', hideWhen: hideTime, help: 'Number of days before the Expiration Date after which the goods should be removed from stock.' },
        alert_time: { type: 'integer', label: 'Alert Time', hideWhen: hideTime, help: 'Number of days before the Expiration Date after which an alert should be raised.' },
        lot_sequence_id: { type: 'many2one', relation: 'ir.sequence', label: 'Serial/Lot Numbers Sequence', hideWhen: (r) => !isTrackedGoods(r), help: 'The sequence used to generate serial/lot numbers for this product' },
        serial_prefix_format: {
          type: 'char', label: 'Custom Lot/Serial', editable: true, hideWhen: (r) => !isTrackedGoods(r),
          help: 'Prefix of the serial/lot numbers generated for this product. Products with the same prefix share one sequence.',
          compute: (r, db) => (r?.lot_sequence_id ? read(db, 'ir.sequence', r.lot_sequence_id)?.prefix ?? '' : ''),
        },
        next_serial: {
          type: 'char', label: 'Next Serial', readonly: true, hideWhen: (r) => !isTrackedGoods(r) || !r?.lot_sequence_id,
          compute: (r, db) => {
            const seq = r?.lot_sequence_id ? read(db, 'ir.sequence', r.lot_sequence_id) : null;
            try { return seq ? peekSequence(seq) : ''; } catch { return ''; }
          },
        },
        // Odoo stock product.template responsible_id: who gets the product's logistic activities (the expiry alert).
        responsible_id: { type: 'many2one', relation: 'hr.employee', label: 'Responsible', hideWhen: (r) => r?.type === 'combo', help: 'This user will be responsible of the next activities related to logistic operations for this product.' },
      },
      // Odoo defaults the Responsible to the user creating the product: in the web client, the signed-in user.
      createDefaults: (db, vals = {}) => {
        const out = { ...base.createDefaults?.(db, vals) };
        return { ...out, ...responsibleDefault(db, vals, out, currentActor()?.login) };
      },
      // The server has no process-wide signed-in user, so its REST create passes the authenticated caller's login for
      // that request (server/api.js), and an API-created product gets its creator as Responsible too.
      creatorDefaults: (db, vals = {}, login = null) => ({ ...base.creatorDefaults?.(db, vals, login), ...responsibleDefault(db, vals, null, login) }),
      defaults: (id) => ({ ...base.defaults?.(id), use_expiration_date: false, expiration_time: 0, use_time: 0, removal_time: 0, alert_time: 0 }),
      prepareCreate: (db, vals = {}) => {
        const sequenced = applySerialPrefixFormat(db, vals);
        const prepared = base.prepareCreate?.(sequenced.db, sequenced.vals) ?? (sequenced.db === db && sequenced.vals === vals ? null : sequenced);
        const nextDb = prepared?.db ?? db;
        const v = prepared?.vals ?? vals ?? {};
        const def = base.defaults?.(0) ?? {};
        const probe = { type: v.type ?? def.type ?? 'goods', tracking: v.tracking ?? def.tracking ?? 'none' };
        if (!isTrackedGoods(probe) && v.use_expiration_date) return { db: nextDb, vals: { ...v, use_expiration_date: false } };
        return prepared;
      },
      prepareWrite: (db, vals, before) => {
        const sequenced = applySerialPrefixFormat(db, vals, before);
        return base.prepareWrite?.(sequenced.db, sequenced.vals, before) ?? sequenced;
      },
      onchange: (r, key, db, ctx) => ({
        ...base.onchange?.(r, key, db, ctx),
        ...(key === 'tracking' || key === 'type' ? (!isTrackedGoods(r) ? { use_expiration_date: false } : {}) : {}),
      }),
      guard: (db, before, r, ctx, vals) => {
        const err = base.guard?.(db, before, r, ctx, vals);
        if (err) return err;
        for (const key of EXPIRY_TIMES) {
          if (r[key] == null || r[key] === '') continue;
          const val = Number(r[key]);
          if (!Number.isInteger(val)) return 'Expiry days must be an integer';
          if (val < 0) return 'Expiry days must be nonnegative';
        }
        return null;
      },
      form: { ...base.form, groups: [...base.form.groups.map((g) => (g.includes('weight') && !g.includes('responsible_id') ? g.flatMap((k) => (k === 'weight' ? ['responsible_id', k] : [k])) : g)), ['serial_prefix_format', 'next_serial'], ['use_expiration_date', 'expiration_time', 'use_time', 'removal_time', 'alert_time']] },
    };
  },

  get 'stock.lot'() {
    const base = logisticsModels['stock.lot'];
    return {
      ...base,
      fields: {
        ...base.fields,
        ref: { type: 'char', label: 'Internal Reference' },
        note: { type: 'text', label: 'Description' },
        expiration_date: { ...base.fields.expiration_date, ...expiryOnly },
        expired: { ...base.fields.expired, ...expiryOnly },
        use_date: { type: 'date', label: 'Best Before Date', ...expiryOnly },
        removal_date: { type: 'date', label: 'Removal Date', ...expiryOnly },
        alert_date: { type: 'date', label: 'Alert Date', ...expiryOnly },
        product_expiry_alert: { type: 'boolean', label: 'Expiration Alert', compute: isExpiredAlert, ...expiryOnly },
        // Set by the expiry alert job (alertDateExceeded) once the lot's alert activity is scheduled; never shown, as in Odoo.
        product_expiry_reminded: { type: 'boolean', label: 'Expiry has been reminded', hidden: true },
        last_delivery_partner_id: { type: 'many2one', relation: 'res.partner', label: 'Last Delivery Partner', readonly: true, compute: (r, db) => lastDeliveryPartnerId(db, r) },
        delivery_ids: { type: 'many2many', relation: 'stock.picking', label: 'Deliveries', readonly: true, lazy: true, compute: (r, db) => lotDeliveryIds(db, r) },
        delivery_count: { type: 'integer', label: 'Delivery Count', readonly: true, lazy: true, compute: (r, db) => lotDeliveryIds(db, r).length },
      },
      prepareCreate: (db, vals) => {
        const prepared = base.prepareCreate?.(db, vals);
        const nextDb = prepared?.db ?? db;
        const v = prepared?.vals ?? vals ?? {};
        // Expiration Dates off: lots have no dates (Odoo has no such fields without product_expiry), so a date left on a
        // transfer line from before the setting was switched off is not kept on the new lot.
        if (!productExpiryOn(nextDb)) {
          const { expiration_date: _e, use_date: _u, removal_date: _r, alert_date: _a, ...rest } = v;
          return { db: nextDb, vals: rest };
        }
        const product = v.product_id ? read(nextDb, 'product', v.product_id) : null;
        if (!product?.use_expiration_date) return prepared;
        const baseDate = getLotReceiptDate() ?? today();
        const exp = v.expiration_date || addDays(baseDate, Number(product.expiration_time) || 0);
        const computed = computeFromExpiration(product, exp);
        return {
          db: nextDb,
          vals: {
            ...v,
            expiration_date: exp,
            ...(v.use_date === undefined ? { use_date: computed.use_date } : {}),
            ...(v.removal_date === undefined ? { removal_date: computed.removal_date } : {}),
            ...(v.alert_date === undefined ? { alert_date: computed.alert_date } : {}),
          },
        };
      },
      onchange: (r, key, db, ctx) => {
        const out = { ...base.onchange?.(r, key, db, ctx) };
        const product = r.product_id ? read(db, 'product', r.product_id) : null;
        if (key === 'expiration_date' && productExpiryOn(db)) {
          if (!r.expiration_date) return out;
          const prev = ctx?.previous;
          if (prev?.expiration_date) {
            const delta = dayDiff(prev.expiration_date, r.expiration_date);
            if (!delta) return out;
            return {
              ...out,
              ...(prev.use_date ? { use_date: addDays(dayOf(prev.use_date), delta) } : {}),
              ...(prev.removal_date ? { removal_date: addDays(dayOf(prev.removal_date), delta) } : {}),
              ...(prev.alert_date ? { alert_date: addDays(dayOf(prev.alert_date), delta) } : {}),
            };
          }
          if (!product?.use_expiration_date) return out;
          return { ...out, ...computeFromExpiration(product, r.expiration_date) };
        }
        if (key === 'product_id') {
          const costPatch = { cost: product?.lot_valuated ? (Number(product.cost) || 0) : 0 };
          if (!product?.use_expiration_date || !productExpiryOn(db)) return { ...out, ...costPatch };
          if (!r.expiration_date) {
            const exp = addDays(today(), Number(product.expiration_time) || 0);
            return { ...out, ...costPatch, expiration_date: exp, ...computeFromExpiration(product, exp) };
          }
          return { ...out, ...costPatch };
        }
        return out;
      },
      guard: (db, before, lot, ctx, vals) => {
        if (before && (before.product_id ?? null) !== (lot.product_id ?? null) && lotHasMoves(db, before, lot.id)) {
          return 'You cannot change the product of a lot that has stock moves';
        }
        return base.guard?.(db, before, lot, ctx, vals) ?? null;
      },
      list: base.list.map((key) => (key === 'expired' ? 'product_expiry_alert' : key)),
      filters: [[
        { id: 'in_stock', label: 'In Stock', fn: (r) => r.qty > 0 },
        { id: 'expiration_alerts', label: 'Expiration Alerts', fn: (r) => Boolean(r.alert_date && dayOf(r.alert_date) <= today()), hiddenWhen: (db) => !productExpiryOn(db) },
        { id: 'expired', label: 'Expired', fn: isExpiredAlert, hiddenWhen: (db) => !productExpiryOn(db) },
      ]],
      listDecoration: (r, db) => (productExpiryOn(db) ? base.listDecoration?.(r, db) ?? null : null),
      form: {
        ...base.form,
        smart: [
          ...(base.form.smart ?? []),
          { label: 'Transfers', model: 'stock.picking', field: 'id', ids: (db, rec) => lotPickingIds(db, rec), target: 'inventory/transfers' },
          { label: 'Deliveries', model: 'stock.picking', field: 'id', ids: (db, rec) => lotDeliveryIds(db, rec), target: 'inventory/transfers', when: (rec, db) => lotDeliveryIds(db, rec).length > 0 },
        ],
        groups: [
          ['product_id', 'qty', 'cost', 'avg_cost', 'total_value', 'ref', 'partner_ids', 'last_delivery_partner_id'],
          ['expiration_date', 'use_date', 'removal_date', 'alert_date', 'product_expiry_alert'],
        ],
        tabs: [...(base.form.tabs ?? []), { label: 'Description', fields: ['note'] }],
      },
    };
  },

  get 'stock.picking'() {
    const base = pickingTypeModels['stock.picking'];
    const baseValidate = base.form.buttons.find((b) => b.label === 'Validate');
    const generateBtn = {
      label: 'Generate Serials/Lots',
      when: (r, db) => inventoryFeature(db, 'group_stock_production_lot') && r.picking_type === 'incoming' && !['done', 'cancel'].includes(r.state)
        && (r.move_ids ?? []).some((m) => ['lot', 'serial'].includes(read(db, 'product', m.product_id)?.tracking)),
      wizard: (db, r) => generateWizardSpec(db, r),
      run: (db, r, values) => ({ db: generateSerialsOrLots(db, r, values) }),
    };
    const buttons = base.form.buttons.map((b) => (b.label !== 'Validate' ? b : {
      ...b,
      run: (db, r, answers, options = {}) => {
        const date = options.date ?? today();
        // Odoo asks about expired lots only with product_expiry (stock.picking _check_expired_lots).
        const expired = productExpiryOn(db) ? expiredMovedLots(db, r, date) : [];
        if (expired.length) {
          const ok = options.confirmExpired !== undefined
            ? options.confirmExpired
            : typeof confirm !== 'function' || confirm(`You are going to transfer expired product lots: ${expired.join(', ')}. Do you want to proceed?`);
          if (!ok) return { db };
        }
        return withLotReceiptDate(date, () => baseValidate.run(db, r, answers, options));
      },
    }));
    const at = buttons.findIndex((b) => b.label === 'Validate');
    return { ...base, form: { ...base.form, buttons: [...buttons.slice(0, at + 1), generateBtn, ...buttons.slice(at + 1)] } };
  },
};
