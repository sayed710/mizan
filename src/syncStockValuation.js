import { models } from './registry.js';
import { read } from './orm.js';
import { addDays, today } from './models/common.js';
import { purchaseLineId } from './models/purchase-links.js';
import { cleanRecord } from './validate.js';
import { COSTING_KEYS } from './models/valuation-changes.js';
import { COST_CHANGE_KEYS } from './models/valuation.js';
import { appliedCounts, isCountAdjustment, replayCount } from './syncStockCounts.js';
import { isScrapLayer, replayScrap, validatedScraps } from './syncStockScraps.js';
import { landedOutcome, replayLandedCost, validatedLandedCosts } from './syncLandedCosts.js';
import { replayValueAdjustment, valueAdjustments } from './syncValuationAdjustments.js';
import { costingEdits, editPosition, newLayersByProduct, replayCostingEdit } from './syncCostingEdits.js';
import { correctionOutcome, pickingCorrections, replayCorrection } from './syncPickingCorrections.js';
import { consignedStockError } from './syncConsignment.js';

const MISMATCH = 'Stock valuation of transfer {1} does not match the server computation';
const COST_MISMATCH = 'The stock revaluation of {1} does not match the server computation';
const SHARED_COST = 'Stock of {1} in another company must be revalued too; ask a user of all its companies to change its cost';
const OPEN = ['draft', 'waiting', 'ready'];

const FORGED_DELIVERY = 'Delivered quantities of {1} do not match its validated transfers';
const MISSING_PUSH = 'Transfer {1} is synced without the next step its push rules create';
const round = (value, digits) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;
const sortJson = (rows) => rows.map((row) => JSON.stringify(row)).sort();
const remaining = (layer) => [round(layer.remaining_qty, 4), round(layer.remaining_value, 2)];
const lotKey = (db, layer) => {
  const lot = layer.lot_id ? read(db, 'stock.lot', layer.lot_id) : null;
  return lot ? [lot.product_id, lot.company_id ?? 1, lot.name] : null;
};

const filled = (value) => value != null && value !== '' && !(Array.isArray(value) && !value.length);

/** Every stored value of a record, without the ids and numbers the client and the server give out separately. */
const contentOf = (rec, skip) => Object.entries(rec).filter(([key, value]) => !skip.includes(key) && filled(value)).sort(([a], [b]) => (a < b ? -1 : 1));

/** A whole journal entry: what a user without access to entries sends must be exactly what the server books. */
function fullEntryOf(move) {
  const { line_ids = [], ...header } = cleanRecord('account.move', move);
  return [contentOf(header, ['id', 'name']), sortJson(line_ids.map((line) => contentOf(line, ['id', 'line_id'])))];
}

/** The journal entry a layer posted, in a comparable form: its state, journal, date, amounts and taxes, or all of it. */
function entryOf(db, moveId, full) {
  const move = moveId ? read(db, 'account.move', moveId) : null;
  if (!move) return null;
  if (full) return fullEntryOf(move);
  const lines = (move.line_ids ?? []).filter((line) => line.debit || line.credit)
    .map((line) => [line.account_id, line.partner_id ?? null, round(line.debit, 2), round(line.credit, 2),
      line.tax_id ?? null, [...(line.tax_ids ?? []), ...(line.tax_tag_ids ?? [])].sort()]);
  return [move.state, move.journal_id ?? null, move.date, move.move_type ?? 'entry', move.company_id ?? 1, sortJson(lines)];
}

const carriesFigures = (layer) => COST_CHANGE_KEYS.some((key) => layer[key] != null);

/** The cost history figures of a layer. Cost changes queued by a client from before those figures carry none, and then none are compared. */
const figuresOf = (layer, { figured }) => COST_CHANGE_KEYS.map((key) => (!layer.value_adjustment && !figured.has(layer.product_id) ? null
  : typeof layer[key] === 'number' ? round(layer[key], 6) : layer[key] ?? null));

/** One valuation layer without record ids (a count or a scrap creates its own transfer), with the entry it posted. */
const layerOutcome = (db, layer, scope) => [layer.kind === 'adjustment' || isScrapLayer(db, layer) ? null : layer.picking_id ?? null, layer.product_id, lotKey(db, layer), layer.kind ?? null, Boolean(layer.opening), layer.date, layer.company_id ?? 1,
  round(layer.quantity, 4), round(layer.value, 2), layer.switched_qty ?? null, layer.switched_value ?? null, ...figuresOf(layer, scope), ...remaining(layer), entryOf(db, layer.move_id, scope.fullEntries)];

/**
 * Everything the validated transfers and costing edits changed in valuation, compared without record ids (the client
 * may number new records differently): the new layers with their remaining balances and entries, opening layers
 * created for the same products, and the remaining balances of the existing layers of those products.
 */
function valuationOutcome(db, base, scope) {
  const before = new Map((base.records['stock.valuation.layer'] ?? []).map((layer) => [layer.id, layer]));
  const created = [];
  const consumed = [];
  for (const layer of db.records['stock.valuation.layer'] ?? []) {
    const prior = before.get(layer.id);
    if (prior) {
      if (scope.products.has(layer.product_id) && JSON.stringify(remaining(prior)) !== JSON.stringify(remaining(layer))) consumed.push([layer.id, ...remaining(layer)]);
    } else if (inScope(db, layer, scope)) created.push(layerOutcome(db, layer, scope));
  }
  const productStates = [...scope.products].map((pid) => {
    const p = read(db, 'product', pid);
    return [pid, Boolean(p?.lot_valuated), round(p?.cost ?? 0, 6)];
  });
  // Switching off keeps the lots' costs for the next switch on, so they are compared in both directions.
  const lotCosts = (db.records['stock.lot'] ?? [])
    .filter((lot) => scope.products.has(lot.product_id) && [db, base].some((source) => read(source, 'product', lot.product_id)?.lot_valuated))
    .map((lot) => [lot.product_id, lot.company_id ?? 1, lot.name, round(lot.cost ?? 0, 6)]);
  const landed = [...scope.landed].map((id) => landedOutcome(db, id, (moveId) => entryOf(db, moveId, scope.fullEntries)));
  return JSON.stringify([sortJson(created), sortJson(consumed), sortJson(productStates), sortJson(lotCosts), landed]);
}

/** Whether a new layer belongs to the operations the server repeats. */
const inScope = (db, layer, { pickings, corrected, products, costed, counted, scrapped, landed, adjusted }) => (layer.kind === 'landed' ? (layer.value_adjustment ? adjusted.has(layer.product_id) : landed.size > 0 && products.has(layer.product_id)) : pickings.has(layer.picking_id) || corrected.has(layer.picking_id)) || (layer.opening && products.has(layer.product_id))
  || (layer.kind === 'revaluation' && costed.has(layer.product_id))
  || (layer.kind === 'adjustment' && layer.picking_id != null && counted.has(layer.product_id))
  || (scrapped.has(layer.product_id) && isScrapLayer(db, layer))
  // Settling negative stock books a layer on the earlier delivery when the goods arrive.
  || (layer.vacuum_of != null && products.has(layer.product_id));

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

/** A purchase order as the client edited it, with the received quantities its validations added put back, line by line. */
function poBeforeValidation(original, rec, before) {
  const prior = new Map((before?.order_line ?? []).map((line) => [purchaseLineId(original, line, rec.id) ?? line.id, line]));
  const order_line = (rec.order_line ?? []).map((line, index) => {
    const known = line.id != null ? prior.get(line.id) : before?.order_line?.[index];
    const same = known && known.product_id === line.product_id;
    return { ...line, ...Object.fromEntries(PO_OUTPUTS.map((key) => [key, same ? (known[key] ?? 0) : 0])) };
  });
  return { ...rec, order_line, receipt_done: before?.receipt_done ?? false };
}

/** Whether a sale line's delivered quantity follows its transfers: its product is goods before or after the diff. */
const followsTransfers = (original, staged, productId) => [original, staged].some((db) => {
  const product = productId == null ? null : read(db, 'product', productId);
  return Boolean(product) && product.type !== 'service';
});

/**
 * A sale order as the client edited it, with the delivered quantities of its goods lines put back as stored (a new line,
 * or one whose product changed, at zero): the replayed transfers add theirs line by line.
 */
function soBeforeValidation(original, staged, rec) {
  const before = read(original, 'sale.order', rec.id);
  const order_line = (rec.order_line ?? []).map((line, index) => {
    if (!followsTransfers(original, staged, line.product_id)) return line;
    const known = before?.order_line?.[index];
    return { ...line, qty_delivered: known && known.product_id === line.product_id ? (known.qty_delivered ?? 0) : 0 };
  });
  return { ...rec, order_line };
}

/** A record as the client edited it, without the given fields: those come from the replay. */
const keepingStored = (rec, before, keys) => ({ ...rec, ...Object.fromEntries(keys.filter((key) => key in before || key in rec).map((key) => [key, before[key]])) });

/**
 * The server's data with the diff's non-valuation records the validations price from: purchase orders (price,
 * currency, confirmation), products, categories, locations, packages and currency rates. Costs and costing methods are repeated as edits,
 * and bills posted by the diff are shown one by one (see replayTransfer).
 * Records the validations themselves produce (layers, their entries, quants, lots, received quantities) are left
 * out, so the replay computes them again and only those outputs are compared.
 */
function withStagedInputs(original, staged, changed) {
  const seeded = new Map();
  const put = (model, rec) => seeded.set(model, [...(seeded.get(model) ?? []), rec]);
  for (const [model, rec] of changed) {
    const before = read(original, model, rec.id);
    if (model === 'purchase.order') put(model, poBeforeValidation(original, rec, before));
    else if (model === 'sale.order') put(model, soBeforeValidation(original, staged, rec));
    else if (model === 'product' && before) put(model, keepingStored(rec, before, [...PRODUCT_OUTPUTS, ...COSTING_KEYS.product]));
    else if (model === 'product.category') put(model, before ? keepingStored(rec, before, COSTING_KEYS[model]) : rec);
    else if (model === 'res.currency' || model === 'stock.location' || model === 'stock.quant.package' || model === 'stock.storage.category' || model === 'stock.putaway.rule' || (model === 'account.move' && BILLS.includes(rec.move_type) && !postedByDiff(original, rec))) put(model, rec);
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

const postedByDiff = (original, bill) => bill.state === 'posted' && read(original, 'account.move', bill.id)?.state !== 'posted';

/** The server's data with one more record of the diff. */
function withRecord(db, model, rec) {
  const rest = (db.records[model] ?? []).filter((row) => row.id !== rec.id);
  return { ...db, records: { ...db.records, [model]: [...rest, rec].sort((a, b) => a.id - b.id) }, seq: { ...db.seq, [model]: Math.max(db.seq?.[model] ?? 0, rec.id) } };
}

// The client's date counts only within a day of the server's, which covers time zones and nothing more.
const nearToday = (date) => date >= addDays(today(), -1) && date <= addDays(today(), 1);

/** Validate one transfer of the diff again on `db`. Returns the data and the moves its push rules would add. */
function validateAgain(db, original, staged, rec, date) {
  const validate = models['stock.picking'].form.buttons.find((button) => button.label === 'Validate');
  const before = read(original, 'stock.picking', rec.id);
  // The client validated these done quantities: they ship as set, beyond the stock on hand too (negative stock).
  const move_ids = (rec.move_ids ?? []).map(({ quantity, lot_id, ...line }) => {
    const lotName = line.lot_name || (lot_id ? read(staged, 'stock.lot', lot_id)?.name : '') || '';
    return { ...line, quantity: line.qty, ...(lotName ? { lot_name: lotName } : {}) };
  });
  // Assign Owner may be set in the same diff as the validation: the goods are then the owner's and are not valued.
  const owner = before?.owner_id || rec.owner_id ? { owner_id: rec.owner_id ?? null } : {};
  const pending = { ...(before ?? rec), ...owner, state: before?.state === 'waiting' ? 'waiting' : 'ready', date_done: null, move_ids };
  const list = db.records['stock.picking'] ?? [];
  const seeded = { ...db, records: { ...db.records, 'stock.picking': before ? list.map((item) => (item.id === rec.id ? pending : item)) : [...list, pending] } };
  // The steps the client's push rules added come with the diff (and the done ones are repeated in turn): the server
  // repeats the validation without pushing its own copies, and notes what pushing would add, to check them.
  let pushes = [];
  const out = validate.run(seeded, pending, undefined, { date, confirmExpired: true, push: false, plannedPush: (planned) => { pushes = planned.map((move) => ({ ...move, from: rec })); } }).db;
  return { db: out, pushes };
}

/**
 * Validate one transfer again. A receipt is priced from the bills already posted when it was validated, and the diff
 * does not say which of its bills came first: they are shown one at a time, until the receipt's layers match.
 * Returns the replayed data and the bills still to show.
 */
function replayTransfer(db, original, staged, rec, bills) {
  const date = rec.date_done || today();
  const layersOf = (source) => JSON.stringify(sortJson((source.records['stock.valuation.layer'] ?? []).filter((layer) => layer.picking_id === rec.id).map((layer) => [layer.product_id, lotKey(source, layer), layer.kind, round(layer.quantity, 4), round(layer.value, 2), round(layer.price_difference, 2)])));
  const expected = layersOf(staged);
  const first = validateAgain(db, original, staged, rec, date);
  if (layersOf(first.db) === expected) return { ...first, bills };
  let shown = db;
  for (const [index, bill] of bills.entries()) {
    shown = withRecord(shown, 'account.move', bill);
    const next = validateAgain(shown, original, staged, rec, date);
    if (layersOf(next.db) === expected) return { ...next, bills: bills.slice(index + 1) };
  }
  return { ...first, bills };
}

/**
 * The first transfer whose pushed moves the diff does not bring, or null. The server repeats a client's validation
 * without pushing (the client's pushed steps come with the diff), so each move pushing would add must be in the diff,
 * in a step that follows that very transfer: a transfer the diff creates with it as the step before, or a transfer of
 * the same order (sale, purchase or reordering rule) the moves were added to, as pushed moves join one (push-steps.js
 * joinable), open before the diff or created in it by another transfer it validates. The step must have the same places
 * and operation type, and its added moves of that product must bring at least the pushed quantity. Less is accepted
 * only when that step was itself validated in the diff and the server repeated and verified its validation (`replayed`:
 * done for less, without a backorder); a staged done state alone proves nothing. A cancelled step still counts: the
 * user may cancel it. Each step's moves are counted for one validated transfer only.
 */
function missingPush(original, staged, pushes, replayed) {
  const keyOf = (move) => JSON.stringify([move.location_id, move.location_dest_id, move.picking_type_id ?? null, move.product_id]);
  const needs = new Map();
  for (const move of pushes) {
    const key = JSON.stringify([move.from.id, keyOf(move)]);
    const entry = needs.get(key) ?? { from: move.from, product: keyOf(move), qty: 0 };
    needs.set(key, { ...entry, qty: entry.qty + move.qty });
  }
  if (!needs.size) return null;
  const orderOf = (p) => [p.sale_id ?? null, p.purchase_id ?? null, p.orderpoint_id ?? null];
  const pushed = new Set(pushes.map((move) => move.from.id));
  const pools = [];
  for (const picking of staged.records['stock.picking'] ?? []) {
    const before = read(original, 'stock.picking', picking.id);
    // Pushed moves join only an open transfer; a done or cancelled one stays as it was.
    if (before && !OPEN.includes(before.state)) continue;
    const added = new Map();
    for (const line of (picking.move_ids ?? []).slice(before ? (before.move_ids ?? []).length : 0)) {
      const qty = Number(line.qty) || 0;
      if (!(qty > 0)) continue;
      const key = keyOf({ ...line, location_id: picking.location_id, location_dest_id: picking.location_dest_id, picking_type_id: picking.picking_type_id });
      added.set(key, (added.get(key) ?? 0) + qty);
    }
    const order = orderOf(before ?? picking);
    const joins = (from) => from.id !== picking.id && order.some((ref) => ref != null) && JSON.stringify(order) === JSON.stringify(orderOf(read(original, 'stock.picking', from.id) ?? from));
    const follows = (from) => (before ? joins(from) : picking.move_orig_picking_id === from.id || (pushed.has(picking.move_orig_picking_id) && joins(from)));
    const settled = picking.state === 'done' && replayed.has(picking.id);
    for (const [key, qty] of added) pools.push({ key, qty, follows, settled });
  }
  for (const { from, product, qty } of needs.values()) {
    if (!(qty > 1e-6)) continue;
    let left = qty;
    let settled = false;
    for (const pool of pools) {
      if (pool.key !== product || !pool.follows(from)) continue;
      settled ||= pool.settled;
      const used = Math.min(pool.qty, left);
      pool.qty -= used;
      left -= used;
    }
    if (left > 1e-6 && !settled) return from;
  }
  return null;
}

/** The transfers a diff completes and the server must value again. */
const completedTransfers = (original, staged, changed) => changed
  .filter(([model, rec]) => model === 'stock.picking' && rec.state === 'done')
  .map(([, rec]) => rec)
  .filter((rec) => {
    const before = read(original, 'stock.picking', rec.id);
    if (before) return OPEN.includes(before.state);
    // A step created after the step before it was validated (a push rule's step, a backorder's later step) is validated
    // in turn: the steps after it wait for it.
    if (rec.move_orig_picking_id != null) return true;
    // So is an internal transfer made by hand whose pushed step comes with the diff: that step waits for it.
    if (rec.picking_type === 'internal' && (staged.records['stock.picking'] ?? []).some((step) => step.move_orig_picking_id === rec.id)) return true;
    // A transfer created done carries no valuation of its own (scraps are repeated from their own order) unless it is a count.
    return rec.picking_type !== 'internal' && !isCountAdjustment(staged, rec);
  });

/** Repeat the transfers, costing edits and counts of a diff in the client's order; null when one of them cannot run. */
function replayAll(start, original, staged, { pickings, edits, bills, layers }, late) {
  let db = start;
  let hidden = bills;
  const pushes = [];
  let queue = edits.map((edit) => ({ edit, at: editPosition(edit, late) })).sort((a, b) => a.at - b.at);
  const runEdits = (until) => {
    const due = queue.filter((item) => item.at < until);
    queue = queue.slice(due.length);
    for (const { edit } of due) {
      if (edit.correction) db = replayCorrection(db, edit);
      else if (edit.count) db = replayCount(db, edit);
      else if (edit.landed) db = replayLandedCost(db, edit, staged);
      else if (edit.adjusted) db = replayValueAdjustment(db, edit, staged);
      else db = edit.scrap ? replayScrap(db, edit, staged) : replayCostingEdit(db, edit, edit.layer?.date ?? today(), staged);
    }
  };
  try {
    for (const rec of pickings) {
      runEdits(Math.min(...layers.filter((layer) => layer.picking_id === rec.id).map((layer) => layer.id), Number.MAX_SAFE_INTEGER));
      let planned;
      ({ db, bills: hidden, pushes: planned } = replayTransfer(db, original, staged, rec, hidden));
      pushes.push(...planned);
    }
    runEdits(Infinity);
    return { db, pushes };
  } catch {
    return null;
  }
}

/** Whether an edit values stock of a company this user may not open, which their diff therefore cannot hold. */
function missesCompany(replay, original, costed, companies) {
  if (!companies) return false;
  const stored = new Set((original.records['stock.valuation.layer'] ?? []).map((layer) => layer.id));
  return (replay.records['stock.valuation.layer'] ?? [])
    .some((layer) => !stored.has(layer.id) && layer.kind === 'revaluation' && costed.has(layer.product_id) && !companies.has(layer.company_id ?? 1));
}

/**
 * Transfers completed, costs edited, counts applied and scraps validated in a synced diff are repeated on the server's own data, seeded with the diff's
 * pricing inputs, in the client's order and on the client's date, and every valuation record the client sent must equal
 * what the server computes. `companies` are the ones the user may open (null: all). Counts and scraps are repeated when another of
 * these operations touches their products, or when the user posts no entries themself; such a user's entries must match in every field. Returns the error message, or null, and the journal entries this verified.
 */
export function verifySyncedValuation(original, staged, changed, { companies = null, postsEntries = true } = {}) {
  const consignedError = consignedStockError(original, staged, changed);
  if (consignedError) return { error: consignedError, verified: new Set() };
  const done = completedTransfers(original, staged, changed);
  const layersOf = newLayersByProduct(original, staged);
  const { edits, products: costed } = costingEdits(original, staged, changed, layersOf);
  const verified = new Set();
  const layers = [...layersOf.values()].flat();
  const landedCosts = validatedLandedCosts(original, staged, changed, layers);
  const valueEdits = valueAdjustments(layers);
  const moved = new Set([...costed, ...valueEdits.flatMap((item) => item.products), ...landedCosts.flatMap((item) => [...item.products]), ...done.flatMap((rec) => (rec.move_ids ?? []).map((line) => line.product_id))]);
  const repeated = ({ layer }) => moved.has(layer.product_id) || (!postsEntries && layer.move_id);
  const counts = appliedCounts(original, staged, changed, layers).filter(repeated);
  const scraps = validatedScraps(original, changed, layers).filter(repeated);
  const corrections = pickingCorrections(original, staged, changed, layers);
  const landedIds = new Set(landedCosts.map(({ landed }) => landed.id));
  // A landed cost or a changed value that no operation of this diff explains is made up.
  const unexplained = layers.find((layer) => !layer.value_adjustment
    && ((layer.kind === 'landed' && !landedIds.size) || (carriesFigures(layer) && !(layer.kind === 'revaluation' && costed.has(layer.product_id)))));
  if (unexplained) return { error: COST_MISMATCH.replace('{1}', read(staged, 'product', unexplained.product_id)?.name || String(unexplained.product_id)), verified };
  if (!done.length && !costed.size && !landedCosts.length && !valueEdits.length && !counts.length && !scraps.length && !corrections.length) return { error: null, verified, replay: null };
  const pickings = validationOrder(original, changed, done);
  const name = (rec) => rec?.name || String(rec?.id ?? '');
  const mismatchTarget = pickings[0] ?? corrections[0]?.picking;
  const mismatch = mismatchTarget ? MISMATCH.replace('{1}', name(mismatchTarget)) : COST_MISMATCH.replace('{1}', name(read(staged, 'product', [...costed][0] ?? [...counts, ...scraps][0]?.layer.product_id ?? [...moved][0])));
  const late = pickings.find((rec) => rec.date_done && !nearToday(rec.date_done));
  if (late) return { error: MISMATCH.replace('{1}', name(late)), verified };
  if ([...edits, ...scraps, ...valueEdits].some((edit) => edit.layer && !nearToday(edit.layer.date))) return { error: mismatch, verified };
  const lateCorr = corrections.find((edit) => !nearToday(edit.date));
  if (lateCorr) return { error: MISMATCH.replace('{1}', name(lateCorr.picking)), verified };
  const ids = new Set(pickings.map((rec) => rec.id));
  const corrected = new Set(corrections.map((edit) => edit.picking.id));
  const counted = new Set(counts.map(({ layer }) => layer.product_id));
  const scrapped = new Set(scraps.map(({ layer }) => layer.product_id));
  const correctedProducts = new Set(corrections.flatMap((edit) => edit.products));
  const scope = { fullEntries: !postsEntries, pickings: ids, corrected, costed, counted, scrapped, landed: landedIds, figured: new Set(layers.filter((layer) => !layer.value_adjustment && carriesFigures(layer)).map((layer) => layer.product_id)), adjusted: new Set(valueEdits.flatMap((item) => item.products)), products: new Set([...moved, ...counted, ...scrapped, ...correctedProducts]) };
  const bills = changed.filter(([model, rec]) => model === 'account.move' && BILLS.includes(rec.move_type) && postedByDiff(original, rec)).map(([, rec]) => rec);
  const start = withStagedChecks(withStagedInputs(original, staged, changed), staged, ids);
  const expected = valuationOutcome(staged, original, scope);
  const expectedCorr = corrections.length ? correctionOutcome(staged, corrections) : null;
  const hasUnplaced = [...edits, ...corrections, ...landedCosts].some((edit) => !edit.layer);
  const replays = (hasUnplaced && pickings.length ? [false, true] : [false])
    .map((placedLate) => replayAll(start, original, staged, { pickings, edits: [...edits, ...counts, ...scraps, ...landedCosts, ...corrections, ...valueEdits], bills, layers }, placedLate));
  const found = replays.find((item) => item && valuationOutcome(item.db, original, scope) === expected && (!corrections.length || correctionOutcome(item.db, corrections) === expectedCorr));
  if (!found) {
    const shared = costed.size && replays[0] && missesCompany(replays[0].db, original, costed, companies);
    return { error: shared ? SHARED_COST.replace('{1}', name(read(staged, 'product', [...costed][0]))) : mismatch, verified };
  }
  const unpushed = missingPush(original, staged, found.pushes, ids);
  if (unpushed) return { error: MISSING_PUSH.replace('{1}', name(unpushed)), verified };
  const replay = found.db;
  for (const layer of layers) if (layer.move_id && inScope(staged, layer, scope)) verified.add(layer.move_id);
  for (const { landed } of landedCosts) for (const id of landed.account_move_ids ?? []) if (!read(original, 'account.move', id)) verified.add(id);
  return { error: null, verified, replay };
}

/**
 * Delivered quantities of goods lines on the diff's sale orders must be, line by line, what the server's replay of the
 * diff's transfers gives (with nothing replayed: what it stored, a new line at zero). A line counts as goods when its
 * product is goods before or after the diff, so a product made a service in the same diff is still checked; lines of
 * products that were and stay services keep their manual delivered quantity. Returns the error message, or null.
 */
export function forgedDeliveryError(original, staged, changed, replay) {
  const delivered = (order) => (order?.order_line ?? [])
    .map((line) => (followsTransfers(original, staged, line.product_id) ? round(line.qty_delivered, 4) : null));
  for (const [model, rec] of changed) {
    if (model !== 'sale.order') continue;
    const expected = replay ? read(replay, 'sale.order', rec.id) : soBeforeValidation(original, staged, rec);
    if (JSON.stringify(delivered(rec)) !== JSON.stringify(delivered(expected))) return FORGED_DELIVERY.replace('{1}', rec.name || String(rec.id));
  }
  return null;
}
