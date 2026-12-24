// Transfer corrections and lifecycle helpers: Split, editable Return, Exchange, Deadline/Is Late, Responsible.
import { create, getActiveCompany, read, setActiveCompany, write } from '../orm.js';
import { currentActor, employeeFor } from './actor.js';
import { today } from './common.js';
import { reversesFlow } from './return-chain.js';
import { orderExpectedDate } from './sale-lead-time.js';
import { effectivePickingType } from './stock-location.js';
import {
  buildReturnSpec, createReturnDraft, doneQty, heldQty, partlyHeld, reservePicking, shouldAutoReserve, typedDone,
} from './picking.js';

const EPS = 1e-8;
const OPEN = ['draft', 'waiting', 'ready'];
const currentUserId = (db) => (db ? employeeFor(db, currentActor()?.login)?.id ?? null : null);
const isAutomatedPicking = (v) => Boolean(
  v?.sale_id != null || v?.purchase_id != null || v?.repair_id != null
  || v?.return_of != null || v?.exchange_of != null
  || v?.backorder_id != null || v?.move_orig_picking_id != null
  || v?.warehouse_route || v?.orderpoint_id != null,
);

function withTransferAccess(db, picking, fn) {
  const r = read(db, 'stock.picking', picking?.id);
  if (!r) throw new Error('Transfer not found');
  const prevCo = getActiveCompany();
  if (prevCo && prevCo !== (r.company_id ?? 1)) throw new Error('Transfer is not accessible in this company');
  setActiveCompany(r.company_id ?? 1);
  try {
    return fn(r);
  } finally {
    setActiveCompany(prevCo);
  }
}

/** The part of a line that moves keeps the lot, package and place it asked for or held; a part of a package is loose. */
const splitMovedLine = ({ auto_qty: _a, result_package_id: pack, ...l }, qty) => ({
  ...l, qty, quantity: null, ...(pack && qty >= (Number(l.qty) || 0) - EPS ? { result_package_id: pack } : {}),
});

const sameDemand = (a, b) => a.product_id === b.product_id && (a.so_line ?? null) === (b.so_line ?? null) && (a.po_line ?? null) === (b.po_line ?? null);

/**
 * Divide a later step's lines: the moved quantities come first from lines of the same lot, then from lines without one, and
 * among those from lines of the same owner, then from lines without one: never from another partner's (consignment.js).
 * Goods without an owner take a line that names one only when no other line is left.
 */
export function splitStepMoves(stepMoves, movedLines) {
  const taken = stepMoves.map(() => 0);
  const left = movedLines.map((want) => {
    let qty = Number(want.qty) || 0;
    const lots = want.lot_name ? [(m) => m.lot_name === want.lot_name, (m) => !m.lot_name] : [() => true];
    const owners = want.owner_id ? [(m) => m.owner_id === want.owner_id, (m) => !m.owner_id] : [(m) => !m.owner_id, () => true];
    const fits = lots.flatMap((lot) => owners.map((owner) => (m) => lot(m) && owner(m)));
    for (const fit of fits) {
      for (const [i, m] of stepMoves.entries()) {
        if (!sameDemand(m, want) || !fit(m)) continue;
        const part = Math.min((Number(m.qty) || 0) - taken[i], qty);
        taken[i] += part;
        qty -= part;
      }
    }
    return { ...want, qty };
  }).filter((l) => l.qty > EPS);
  const part = (m, qty) => (qty >= (Number(m.qty) || 0) - EPS ? m : { ...m, qty, quantity: null });
  return {
    left,
    stepMoved: stepMoves.flatMap((m, i) => (taken[i] > EPS ? [part(m, taken[i])] : [])),
    stepKept: stepMoves.flatMap((m, i) => ((Number(m.qty) || 0) - taken[i] > EPS ? [part(m, (Number(m.qty) || 0) - taken[i])] : [])),
  };
}

/** Divide the transfers waiting for `fromId` like it was: what moved to `toId` is brought on by steps of its own. */
export function splitNextSteps(db, fromId, toId, moved, seen = new Set([fromId])) {
  const steps = (db.records['stock.picking'] ?? []).filter((p) => p.move_orig_picking_id === fromId && p.id !== toId && p.state === 'waiting' && !seen.has(p.id)).sort((a, b) => b.id - a.id);
  let next = db;
  let want = moved;
  for (const step of steps) {
    seen.add(step.id);
    const { stepMoved, stepKept, left } = splitStepMoves(step.move_ids ?? [], want);
    want = left;
    if (!stepMoved.length) continue;
    if (!stepKept.length) { next = write(next, 'stock.picking', step.id, { move_orig_picking_id: toId }); continue; }
    next = write(next, 'stock.picking', step.id, { move_ids: stepKept });
    const copy = create(next, 'stock.picking', splitCopyVals(step, stepMoved, { move_orig_picking_id: toId, state: 'waiting' }));
    next = splitNextSteps(copy.db, step.id, copy.id, stepMoved, seen);
  }
  return next;
}

function splitCopyVals(src, move_ids, extra = {}) {
  const opt = (k) => (src[k] != null ? { [k]: src[k] } : {});
  return {
    company_id: src.company_id ?? 1, picking_type: src.picking_type,
    ...opt('picking_type_id'), ...opt('warehouse_id'), ...opt('move_type'), ...opt('priority'),
    ...opt('manual_scheduled_date'), ...opt('date_deadline'), ...opt('orderpoint_id'), ...opt('repair_id'), ...opt('owner_id'),
    ...(src.warehouse_route ? { warehouse_route: true } : {}),
    partner_id: src.partner_id ?? null, origin: src.origin ?? '', scheduled_date: src.scheduled_date ?? today(),
    sale_id: src.sale_id ?? null, purchase_id: src.purchase_id ?? null, carrier_id: src.carrier_id ?? null,
    location_id: src.location_id ?? null, location_dest_id: src.location_dest_id ?? null,
    return_of: src.return_of ?? null, user_id: null, move_ids, state: 'draft', ...extra,
  };
}

/** What stays and what moves. A line the user left alone stays with what it holds: Odoo shows the reserved quantity as the done one. */
function validateSplitInputs(picking, lines) {
  const doneOf = (l) => (typedDone(l) ? Number(l.quantity) || 0 : heldQty(picking, l));
  if (lines.some((l) => doneOf(l) > (Number(l.qty) || 0) + EPS)) throw new Error("Can't split: quantities done can't be above demand");
  if (!lines.some((l) => doneOf(l) > EPS)) throw new Error('Nothing to split. Fill the quantities you want in a new transfer in the done quantities');
  if (!lines.some((l) => (Number(l.qty) || 0) - doneOf(l) > EPS)) throw new Error('Nothing to split, all demand is done. For split you need at least one line not fully fulfilled');
  const kept = [], moved = [];
  for (const l of lines) {
    const done = doneOf(l), rem = (Number(l.qty) || 0) - done;
    if (done > EPS) {
      const { auto_qty, result_package_id: pack, ...keptLine } = l;
      const keepAuto = partlyHeld(l) && done > (Number(auto_qty) || 0) + EPS;
      kept.push({ ...keptLine, qty: done, quantity: typedDone(l) ? done : null, ...(keepAuto ? { auto_qty } : {}),
        ...(pack && (rem <= EPS || pack !== l.package_id) ? { result_package_id: pack } : {}) });
    }
    if (rem > EPS) moved.push(splitMovedLine(l, rem));
  }
  return { kept, moved, doneOf };
}

/** Split an open (waiting/ready) transfer: typed done quantities stay; remainder moves to a new confirmed backorder. */
export function splitPicking(db, picking) {
  return withTransferAccess(db, picking, (r) => {
    if (!['waiting', 'ready'].includes(r.state)) throw new Error('Split is only available on waiting or ready transfers');
    const lines = r.move_ids ?? [];
    const { kept, moved, doneOf } = validateSplitInputs(r, lines);
    const needReserveKept = r.state === 'waiting' || lines.some((l) => partlyHeld(l) && doneOf(l) > (Number(l.auto_qty) || 0) + EPS);
    let next = write(db, 'stock.picking', r.id, { move_ids: kept });
    const keptRec = read(next, 'stock.picking', r.id);
    const held = lines.some((l) => heldQty(r, l) > EPS);
    if (needReserveKept && (held || shouldAutoReserve(next, keptRec))) next = reservePicking(next, keptRec);

    const splitRes = create(next, 'stock.picking', splitCopyVals(r, moved, {
      backorder_id: r.id,
      ...(r.move_orig_picking_id != null ? { move_orig_picking_id: r.move_orig_picking_id } : {}),
    }));
    const created = read(splitRes.db, 'stock.picking', splitRes.id);
    const method = effectivePickingType(splitRes.db, created)?.reservation_method ?? 'at_confirm';
    next = method === 'at_confirm' || !['outgoing', 'internal'].includes(created.picking_type)
      ? reservePicking(splitRes.db, created)
      : write(splitRes.db, 'stock.picking', created.id, { state: 'waiting' });

    return splitNextSteps(next, r.id, created.id, moved);
  });
}

// Odoo sale_stock: a sale's deliveries are due on the promised date, else on the order's expected date.
const saleDeadline = (db, order) => (order ? order.commitment_date || orderExpectedDate(db, order) : null);
const isLatePicking = (r) => Boolean(r?.date_deadline && r?.scheduled_date && r.date_deadline < r.scheduled_date);

function purchaseLineDeadline(db, order, picking) {
  if (!order) return null;
  const own = new Set((picking?.move_ids ?? []).map((m) => m.po_line).filter(Number.isInteger));
  const dates = (order.order_line ?? []).filter((l, i) => !l.display_type && l.date_planned && (!own.size || own.has(i))).map((l) => l.date_planned).sort();
  if (!dates.length) return order.date_planned ?? null;
  const policy = picking?.move_type || effectivePickingType(db, picking)?.move_type
    || read(db, 'res.company', picking?.company_id ?? order.company_id ?? 1)?.picking_policy || 'direct';
  return policy === 'one' ? dates[dates.length - 1] : dates[0];
}

function expectedPickingDeadline(db, r, before = null, ctx = null) {
  if (!r || r.return_of || r.exchange_of) return null;
  if (!before && r.backorder_id) return read(db, 'stock.picking', r.backorder_id)?.date_deadline ?? null;
  if (r.sale_id && r.picking_type !== 'dropship') return saleDeadline(db, read(db, 'sale.order', r.sale_id));
  if (r.purchase_id && (!r.sale_id || r.picking_type === 'dropship')) {
    const po = read(db, 'purchase.order', r.purchase_id);
    const origPo = ctx?.originalDb ? read(ctx.originalDb, 'purchase.order', r.purchase_id) : null;
    if (po?.date_planned && (r.date_deadline ?? null) === po.date_planned && (!ctx?.originalDb || origPo?.date_planned !== po.date_planned)) {
      return po.date_planned;
    }
    return purchaseLineDeadline(db, po, r);
  }
  return before ? (before.date_deadline ?? null) : null;
}

/** Propagate the deadline of a confirmed sale order (promised date changed or cleared) to open deliveries without moving scheduled_date. */
export function propagateSaleDeadlines(db, order, before, sent = null) {
  if (!before || !['sale', 'done'].includes(order.state)) return db;
  const deadline = saleDeadline(db, order);
  if (deadline === saleDeadline(db, before)) return db;
  const pickings = (db.records['stock.picking'] ?? []).filter((p) => (
    p.sale_id === order.id && p.picking_type !== 'dropship' && OPEN.includes(p.state) && !p.return_of && !p.exchange_of && !sent?.has(p.id)
  ));
  return pickings.reduce((acc, p) => write(acc, 'stock.picking', p.id, { date_deadline: deadline }), db);
}

/** Propagate planned date changes on a confirmed purchase order to open receipts. */
export function propagatePurchaseDeadlines(db, order, before, sent = null, { moveScheduled = false } = {}) {
  if (!before || before.state !== 'purchase' || order.state !== 'purchase') return db;
  const plannedChanged = (order.date_planned || null) !== (before.date_planned || null);
  const linesChanged = !plannedChanged && JSON.stringify((order.order_line ?? []).map((l) => l.date_planned ?? null))
    !== JSON.stringify((before.order_line ?? []).map((l) => l.date_planned ?? null));
  if (!plannedChanged && !linesChanged) return db;
  const pickings = (db.records['stock.picking'] ?? []).filter((p) => (
    p.purchase_id === order.id && OPEN.includes(p.state) && !p.return_of && !p.exchange_of
    && (!p.sale_id || p.picking_type === 'dropship') && !sent?.has(p.id)
  ));
  return pickings.reduce((acc, p) => {
    const date_deadline = plannedChanged && order.date_planned ? order.date_planned : purchaseLineDeadline(acc, order, p);
    const patch = plannedChanged && order.date_planned && moveScheduled
      ? { date_deadline, scheduled_date: order.date_planned, move_ids: (p.move_ids ?? []).map((m) => (m.date ? { ...m, date: order.date_planned } : m)) }
      : { date_deadline };
    return write(acc, 'stock.picking', p.id, patch);
  }, db);
}

function exchangeLinkError(db, r) {
  const back = read(db, 'stock.picking', r.exchange_of);
  if (!back || !['ready', 'done'].includes(back.state) || (back.company_id ?? 1) !== (r.company_id ?? 1) || r.return_of || !exchangeable(db, back) || r.picking_type !== exchangeType(db, back)) {
    return 'Exchange is only available on a return of a delivery or a receipt';
  }
  return hasLiveExchange(db, back, r.id) ? 'This return already has an exchange' : null;
}

function pickingCorrectionGuard(db, before, r, ctx) {
  if (before?.state === 'done' && (before.user_id ?? null) !== (r.user_id ?? null)) {
    return 'Completed transfers cannot be changed; create a return instead';
  }
  if (before && (before.backorder_id ?? null) !== (r.backorder_id ?? null)) return 'Backorder link cannot be changed';
  if (!before && r.exchange_of != null) {
    const error = exchangeLinkError(db, r);
    if (error) return error;
  }
  if (before && (before.exchange_of ?? null) !== (r.exchange_of ?? null)) return 'Exchange link cannot be changed';
  if ((before ? (before.date_deadline ?? null) !== (r.date_deadline ?? null) : r.date_deadline != null)) {
    if (before && !OPEN.includes(r.state)) return 'Deadline cannot be changed manually';
    if ((r.date_deadline ?? null) !== (expectedPickingDeadline(db, r, before, ctx) ?? null)) return 'Deadline cannot be changed manually';
  }
  return null;
}

const EXCHANGE_TYPE = { incoming: 'outgoing', outgoing: 'incoming' };

/**
 * The way the exchange of a return goes (Odoo action_exchange): the way the returned transfer went, a delivery again for a
 * customer return, a receipt again for a return to the vendor. Null when there is nothing to exchange: another transfer,
 * or a return of a return, which already brings the goods back the way they first went (return-chain.js).
 */
const exchangeType = (db, r) => {
  const type = r?.return_of ? EXCHANGE_TYPE[r.picking_type] : null;
  const orig = type && db ? read(db, 'stock.picking', r.return_of) : null;
  if (!orig) return type === 'outgoing' ? type : null;
  return orig.picking_type === type && reversesFlow(db, r) ? type : null;
};
const exchangeable = (db, r) => exchangeType(db, r) != null;

const hasLiveExchange = (db, back, except = null) => (db.records['stock.picking'] ?? []).some((p) => p.exchange_of === back.id && p.id !== except && p.state !== 'cancel');

/**
 * Create the exchange of a ready or done return (Odoo 20 stock.picking action_exchange): the same products go the way
 * the returned transfer went, a new delivery to the customer for a customer return, a new receipt from the vendor for a
 * return to the vendor, still on the order's lines.
 */
export function exchangePicking(db, picking) {
  return withTransferAccess(db, picking, (r) => {
    if (!r.return_of || !['ready', 'done'].includes(r.state)) throw new Error('Exchange is only available on a ready or done return');
    if (!exchangeable(db, r)) throw new Error('Exchange is only available on a return of a delivery or a receipt');
    const receipt = exchangeType(db, r) === 'incoming';
    if (hasLiveExchange(db, r)) {
      throw new Error('This return already has an exchange');
    }
    const move_ids = (r.move_ids ?? []).map((m) => ({
      product_id: m.product_id,
      qty: r.state === 'done' ? (Number(m.quantity ?? m.qty) || 0) : (Number(m.qty) || 0),
      quantity: null,
      ...(m.unit_id ? { unit_id: m.unit_id } : {}),
      ...(Number.isInteger(m.so_line) ? { so_line: m.so_line } : {}),
      ...(receipt && Number.isInteger(m.po_line) ? { po_line: m.po_line } : {}),
    })).filter((m) => m.qty > 0);
    if (!move_ids.length) throw new Error('Please specify at least one non-zero quantity.');
    const res = create(db, 'stock.picking', {
      company_id: r.company_id ?? 1, picking_type: receipt ? 'incoming' : 'outgoing', partner_id: r.partner_id ?? null,
      origin: `Return of ${r.name}`, scheduled_date: today(),
      location_id: r.location_dest_id ?? null, location_dest_id: r.location_id ?? null,
      sale_id: receipt ? null : r.sale_id ?? null, purchase_id: receipt ? r.purchase_id ?? null : null, return_of: null, exchange_of: r.id,
      user_id: null, move_ids, state: 'draft',
    });
    return { db: reservePicking(res.db, read(res.db, 'stock.picking', res.id)), id: res.id };
  });
}

const returnKey = (m) => `${m.product_id}|${m.lot_name ?? ''}|${m.so_line ?? ''}|${m.po_line ?? ''}`;

/** Open an editable draft return with all still-returnable lines initialized to demand 0. */
export function openReturnPicking(db, picking) {
  return withTransferAccess(db, picking, (r) => createReturnDraft(db, r, { zero: true }));
}

/** Fill each line of a draft return with the remaining returnable quantity (other returns deducted, per lot). */
export function returnAllLines(db, picking) {
  return withTransferAccess(db, picking, (r) => {
    if (r.state !== 'draft' || !r.return_of) throw new Error('Return All is only available on draft returns');
    const orig = read(db, 'stock.picking', r.return_of);
    if (!orig) throw new Error('Original transfer not found');
    const { move_ids: remaining } = buildReturnSpec(db, orig, { excludePickingId: r.id, allowEmpty: true });
    const pool = remaining.map((m) => ({ ...m }));
    const move_ids = (r.move_ids ?? []).length
      ? r.move_ids.map((m) => {
        const hit = pool.find((x) => !x._used && returnKey(x) === returnKey(m));
        if (hit) hit._used = true;
        return { ...m, qty: hit ? hit.qty : 0, quantity: null };
      })
      : remaining;
    return write(db, 'stock.picking', r.id, { move_ids });
  });
}

/** Reset all line demands of a draft return to 0. */
export function clearReturnLines(db, picking) {
  return withTransferAccess(db, picking, (r) => {
    if (r.state !== 'draft' || !r.return_of) throw new Error('Clear is only available on draft returns');
    return write(db, 'stock.picking', r.id, { move_ids: (r.move_ids ?? []).map((m) => ({ ...m, qty: 0, quantity: null })) });
  });
}

const confirmReturnAware = (origRun) => (db, r, answers, opts) => {
  if (!r?.return_of) return origRun(db, r, answers, opts);
  const kept = (r.move_ids ?? []).filter((l) => (Number(l.qty) || 0) > 0);
  if (!kept.length) throw new Error('Please specify at least one non-zero quantity.');
  const trimmed = write(db, 'stock.picking', r.id, { move_ids: kept });
  return origRun(trimmed, read(trimmed, 'stock.picking', r.id), answers, opts);
};

const validateReturnAware = (origRun) => (db, r, answers, opts) => {
  if (r?.return_of) {
    const lines = r.move_ids ?? [];
    if (!lines.some((l) => doneQty(l) !== 0)) throw new Error('Please specify at least one non-zero quantity.');
  }
  return origRun(db, r, answers, opts);
};

const insertAfter = (list, label, items) => {
  const at = list.findIndex((b) => b.label === label);
  return at >= 0 ? [...list.slice(0, at + 1), ...items, ...list.slice(at + 1)] : [...list, ...items];
};

function correctionButtons(baseButtons) {
  const draftReturn = (r) => r?.state === 'draft' && Boolean(r.return_of);
  const mapped = baseButtons.map((b) => {
    if (b.label === 'Mark as Todo') return { ...b, run: confirmReturnAware(b.run) };
    if (b.label === 'Validate') return { ...b, run: validateReturnAware(b.run) };
    if (b.label !== 'Return') return b;
    return {
      // A done return is returned like any done transfer, within what it moved (Odoo 20 `_create_return`).
      label: 'Return', when: (r) => r?.state === 'done',
      run: (db, r) => { const out = openReturnPicking(db, r); return { db: out.db, go: `#/inventory/transfers/${out.id}` }; },
    };
  });
  const withDraft = insertAfter(mapped, 'Mark as Todo', [
    { label: 'Return All', when: draftReturn, run: (db, r) => ({ db: returnAllLines(db, r) }) },
    { label: 'Clear', when: draftReturn, run: (db, r) => ({ db: clearReturnLines(db, r) }) },
  ]);
  const withSplit = insertAfter(withDraft, 'Validate', [
    { label: 'Split', when: (r) => ['waiting', 'ready'].includes(r?.state), run: (db, r) => ({ db: splitPicking(db, r) }) },
  ]);
  return insertAfter(withSplit, 'Return', [{
    label: 'Exchange',
    when: (r, db) => Boolean(r?.return_of) && ['ready', 'done'].includes(r?.state) && exchangeable(db, r),
    run: (db, r) => { const out = exchangePicking(db, r); return { db: out.db, go: `#/inventory/transfers/${out.id}` }; },
  }]);
}

function correctionGroups(baseGroups) {
  return (baseGroups ?? []).map((g) => {
    let next = g;
    if (next.includes('scheduled_date') && !next.some((f) => f === 'date_deadline' || f?.fields?.includes('date_deadline'))) {
      next = next.flatMap((f) => (f === 'scheduled_date' ? ['scheduled_date', { label: 'Deadline', fields: ['date_deadline', 'is_late'], inline: true }] : [f]));
    }
    if (next.includes('return_of') && !next.includes('exchange_of')) {
      next = next.flatMap((f) => (f === 'return_of' ? ['return_of', 'exchange_of'] : [f]));
    }
    if (next.includes('priority') && !next.includes('user_id')) {
      next = next.flatMap((f) => (f === 'priority' ? ['priority', 'user_id'] : [f]));
    }
    return next;
  });
}

function correctionFilters(baseFilters) {
  const rows = (baseFilters ?? []).map((row) => (row.some((f) => f.label === 'Late') && !row.some((f) => f.label === 'Is Late')
    ? row.flatMap((f) => (f.label === 'Late' ? [f, { id: 'is_late', label: 'Is Late', fn: isLatePicking }] : [f]))
    : row));
  return rows.some((row) => row.some((f) => f.label === 'My Transfers'))
    ? rows
    : [[{ id: 'my_transfers', label: 'My Transfers', fn: (r, db) => Boolean(r.user_id) && r.user_id === currentUserId(db) }], ...rows];
}

export function extendPickingForCorrections(base) {
  const list = base.list?.includes('user_id') ? base.list : [...(base.list ?? []), 'user_id'];
  const groupBys = base.groupBys?.includes('user_id') ? base.groupBys : [...(base.groupBys ?? []), 'user_id'];
  return {
    ...base,
    fields: {
      ...base.fields,
      date_deadline: { type: 'date', label: 'Deadline', readonly: true },
      is_late: { type: 'boolean', label: 'Is Late', compute: isLatePicking, badge: { true: 'danger' }, hideWhen: (r) => !r?.is_late },
      exchange_of: { type: 'many2one', relation: 'stock.picking', label: 'Exchange of', readonly: true, hideWhen: (r) => !r?.exchange_of },
      user_id: { type: 'many2one', relation: 'hr.employee', label: 'Responsible', optional: 'hide' },
    },
    createDefaults: (db, vals = {}) => ({
      ...base.createDefaults?.(db, vals),
      ...(vals?.user_id === undefined && !isAutomatedPicking(vals) ? { user_id: currentUserId(db) } : {}),
    }),
    prepareCreate: (db, vals) => {
      const own = base.prepareCreate?.(db, vals) ?? { db, vals };
      const v = own.vals ?? vals;
      return { db: own.db ?? db, vals: { ...v, date_deadline: expectedPickingDeadline(own.db ?? db, v) ?? null } };
    },
    guard: (db, before, r, ctx, vals) => base.guard?.(db, before, r, ctx, vals) ?? pickingCorrectionGuard(db, before, r, ctx),
    filters: correctionFilters(base.filters),
    list,
    groupBys,
    form: { ...base.form, buttons: correctionButtons(base.form?.buttons ?? []), groups: correctionGroups(base.form?.groups) },
  };
}

export const extendSaleOrderForDeadlines = (base) => ({
  ...base,
  onWrite: (db, after, before, vals) => propagateSaleDeadlines(base.onWrite?.(db, after, before, vals) ?? db, read(db, 'sale.order', after.id) ?? after, before),
  form: {
    ...base.form,
    unlockedFields: (r, db) => [
      ...(typeof base.form?.unlockedFields === 'function' ? base.form.unlockedFields(r, db) ?? [] : base.form?.unlockedFields ?? []),
      ...(r.state === 'sale' ? ['commitment_date'] : []),
    ],
  },
});

export const extendPurchaseOrderForDeadlines = (base) => ({
  ...base,
  onWrite: (db, after, before, vals) => {
    const next = base.onWrite?.(db, after, before, vals) ?? db;
    return propagatePurchaseDeadlines(next, read(next, 'purchase.order', after.id) ?? after, before);
  },
});
