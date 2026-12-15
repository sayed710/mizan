import { models } from './registry.js';
import { read } from './orm.js';
import { addDays, today } from './models/common.js';
import { productProperty } from './models/productconfig-helpers.js';

const MISMATCH = 'Stock valuation of transfer {1} does not match the server computation';
const OPEN = ['draft', 'waiting', 'ready'];

const round = (value, digits) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;
const sortJson = (rows) => rows.map((row) => JSON.stringify(row)).sort();
const remaining = (layer) => [round(layer.remaining_qty, 4), round(layer.remaining_value, 2)];

/** The journal entry a layer posted, in a comparable form: its state, journal, date and amounts. */
function entryOf(db, moveId) {
  const move = moveId ? read(db, 'account.move', moveId) : null;
  if (!move) return null;
  const lines = (move.line_ids ?? []).filter((line) => line.debit || line.credit)
    .map((line) => [line.account_id, line.partner_id ?? null, round(line.debit, 2), round(line.credit, 2)]);
  return [move.state, move.journal_id ?? null, move.date, move.move_type ?? 'entry', move.company_id ?? 1, sortJson(lines)];
}

/**
 * Everything the validated transfers changed in valuation, compared without record ids (the client may number
 * new records differently): the new layers with their remaining balances and entries, opening layers created
 * for the same products, and the remaining balances of the existing layers they consumed.
 */
function valuationOutcome(db, base, pickingIds, productIds) {
  const before = new Map((base.records['stock.valuation.layer'] ?? []).map((layer) => [layer.id, layer]));
  const created = [];
  const consumed = [];
  for (const layer of db.records['stock.valuation.layer'] ?? []) {
    const prior = before.get(layer.id);
    if (prior) {
      if (JSON.stringify(remaining(prior)) !== JSON.stringify(remaining(layer))) consumed.push([layer.id, ...remaining(layer)]);
      continue;
    }
    if (!pickingIds.has(layer.picking_id) && !(layer.opening && productIds.has(layer.product_id))) continue;
    created.push([layer.picking_id ?? null, layer.product_id, layer.kind ?? null, Boolean(layer.opening), layer.date, layer.company_id ?? 1,
      round(layer.quantity, 4), round(layer.value, 2), ...remaining(layer), entryOf(db, layer.move_id)]);
  }
  return JSON.stringify([sortJson(created), sortJson(consumed)]);
}

/** Transfers in the order the client validated them: a batch in its line order, the rest by id. */
function validationOrder(original, changed, pickings) {
  const position = new Map();
  for (const [model, rec] of changed) {
    if (model !== 'stock.picking.batch' || rec.state !== 'done' || read(original, 'stock.picking.batch', rec.id)?.state === 'done') continue;
    for (const line of rec.picking_lines ?? []) if (!position.has(line.picking_id)) position.set(line.picking_id, position.size);
  }
  const rank = (rec) => position.get(rec.id) ?? Number.MAX_SAFE_INTEGER;
  return [...pickings].sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

/** A physical count posts its own adjustment transfer, already done, against an inventory location. */
function isCountAdjustment(db, rec) {
  if (rec.origin !== 'Physical Inventory') return false;
  return [rec.location_id, rec.location_dest_id].some((id) => read(db, 'stock.location', id)?.usage === 'inventory');
}

/** The server's data with the quality checks the diff resolved for these transfers, as the client saw them. */
function withStagedChecks(original, staged, ids) {
  const checks = new Map((staged.records['quality.check'] ?? []).filter((check) => ids.has(check.picking_id)).map((check) => [check.id, check]));
  if (!checks.size) return original;
  const current = original.records['quality.check'] ?? [];
  const known = new Set(current.map((check) => check.id));
  const merged = [...current.map((check) => checks.get(check.id) ?? check), ...[...checks.values()].filter((check) => !known.has(check.id))];
  return { ...original, records: { ...original.records, 'quality.check': merged } };
}

const PO_OUTPUTS = ['qty_delivered'];
const PRODUCT_OUTPUTS = ['qty_available', 'qty_rented'];
const BILLS = ['in_invoice', 'in_refund'];

/** A purchase order as the client edited it, with the received quantities its validations added put back. */
function poBeforeValidation(rec, before) {
  const order_line = (rec.order_line ?? []).map((line, index) => {
    const prior = before?.order_line?.[index];
    const same = prior && prior.product_id === line.product_id;
    return { ...line, ...Object.fromEntries(PO_OUTPUTS.map((key) => [key, same ? (prior[key] ?? 0) : 0])) };
  });
  return { ...rec, order_line, receipt_done: before?.receipt_done ?? false };
}

/**
 * A product as the client edited it, with the stock its validations moved put back. A standard cost is an input
 * the client may have changed; an average or FIFO cost is what receipts compute, so it stays as stored.
 */
function productBeforeValidation(staged, rec, before) {
  const standard = (productProperty(staged, rec, 'property_cost_method') ?? 'standard') === 'standard';
  const kept = Object.fromEntries(PRODUCT_OUTPUTS.filter((key) => key in before || key in rec).map((key) => [key, before[key]]));
  return { ...rec, ...kept, cost: standard ? rec.cost : before.cost };
}

/**
 * The server's data with the diff's non-valuation records the validations price from: purchase orders (price,
 * currency, confirmation), product costing settings and standard cost, categories, currency rates and vendor bills.
 * Records the validations themselves produce (layers, their entries, quants, lots, received quantities) are left
 * out, so the replay computes them again and only those outputs are compared.
 */
function withStagedInputs(original, staged, changed) {
  const layerIds = new Set((original.records['stock.valuation.layer'] ?? []).map((layer) => layer.id));
  const valuationEntries = new Set((staged.records['stock.valuation.layer'] ?? []).filter((layer) => !layerIds.has(layer.id) && layer.move_id).map((layer) => layer.move_id));
  const seeded = new Map();
  const put = (model, rec) => seeded.set(model, [...(seeded.get(model) ?? []), rec]);
  for (const [model, rec] of changed) {
    const before = read(original, model, rec.id);
    if (model === 'purchase.order') put(model, poBeforeValidation(rec, before));
    else if (model === 'product' && before) put(model, productBeforeValidation(staged, rec, before));
    else if (model === 'account.move' && BILLS.includes(rec.move_type) && !valuationEntries.has(rec.id)) put(model, rec);
    else if (model === 'product.category' || model === 'res.currency.rate') put(model, rec);
  }
  if (!seeded.size) return original;
  const records = { ...original.records };
  const seq = { ...original.seq };
  for (const [model, list] of seeded) {
    const byId = new Map(list.map((rec) => [rec.id, rec]));
    const current = records[model] ?? [];
    const known = new Set(current.map((rec) => rec.id));
    records[model] = [...current.map((rec) => byId.get(rec.id) ?? rec), ...list.filter((rec) => !known.has(rec.id))].sort((a, b) => a.id - b.id);
    // Records the replay creates must not take the ids of the client's new records.
    seq[model] = Math.max(seq[model] ?? 0, ...records[model].map((rec) => Number(rec.id) || 0));
  }
  return { ...original, records, seq };
}

/**
 * Transfers completed in a synced diff are validated again on the server's own data, seeded with the diff's pricing inputs,
 * in the client's order and on the client's date, and every valuation record the client sent must equal what the server computes.
 * Returns an error message, or null.
 */
export function syncedStockValuationError(original, staged, changed) {
  const validate = models['stock.picking'].form.buttons.find((button) => button.label === 'Validate');
  const done = changed
    .filter(([model, rec]) => model === 'stock.picking' && rec.state === 'done')
    .map(([, rec]) => rec)
    .filter((rec) => {
      const before = read(original, 'stock.picking', rec.id);
      if (before) return OPEN.includes(before.state);
      // A transfer created done carries no valuation of its own (scrap moves are internal) unless it is a count.
      return rec.picking_type !== 'internal' && !isCountAdjustment(staged, rec);
    });
  if (!done.length) return null;
  const pickings = validationOrder(original, changed, done);
  const mismatch = (rec) => MISMATCH.replace('{1}', rec.name || String(rec.id));
  const ids = new Set(pickings.map((rec) => rec.id));
  const server = today();
  let replay = withStagedChecks(withStagedInputs(original, staged, changed), staged, ids);
  for (const rec of pickings) {
    const date = rec.date_done || server;
    // The client's date counts only within a day of the server's, which covers time zones and nothing more.
    if (date < addDays(server, -1) || date > addDays(server, 1)) return mismatch(rec);
    const before = read(original, 'stock.picking', rec.id);
    const pending = { ...(before ?? rec), state: before?.state === 'waiting' ? 'waiting' : 'ready', date_done: null, move_ids: (rec.move_ids ?? []).map(({ quantity, ...line }) => line) };
    const list = replay.records['stock.picking'] ?? [];
    const seeded = { ...replay, records: { ...replay.records, 'stock.picking': before ? list.map((item) => (item.id === rec.id ? pending : item)) : [...list, pending] } };
    try {
      replay = validate.run(seeded, pending, undefined, { date }).db;
    } catch {
      return mismatch(rec);
    }
  }
  const products = new Set(pickings.flatMap((rec) => (rec.move_ids ?? []).map((line) => line.product_id)));
  return valuationOutcome(replay, original, ids, products) === valuationOutcome(staged, original, ids, products) ? null : mismatch(pickings[0]);
}
