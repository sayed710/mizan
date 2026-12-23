// Warehouse routes reuse transfer validation and boundary valuation.
import { create, getActiveCompany, read, search, write } from '../orm.js';
import { overReturnError, salesModels } from './sales.js';
import { arrivedWith, releasePlaces, reserveArrivals, reservePicking, validatePicking } from './picking.js';
import { canValidatePicking } from './qualityplus.js';
import { locationStock, routeAction } from './routes.js';
import { lineToStockQty } from './uom.js';
import { checkLotPermission, checkTrackedLine } from './logistics.js';
import { transferQuants } from './quant.js';
import { effectivePickingType, externalLocationId, mainWarehouse, nextPickingName } from './stock-location.js';
import { resupplyChain, resupplyWarehouseError, syncWarehouseResupplyRoutes } from './resupply.js';
import { applyPackageReservation, clearTransferPlannedLinks } from './package-ops.js';
import { splitNextSteps, splitStepMoves } from './picking-corrections.js';
import { receiptChain, ruleChain, stepForecast } from './rule-steps.js';
import { packageRouteIds } from './stock-rule-search.js';
import { productSupplyKind } from './product-routes.js';
import { addDays, today } from './common.js';
import { hasPushRule, plannedPushes, pushDoneLines, pushedFeeding, takesLine, validateThenPush, withTransparentPushes } from './push-steps.js';
import { handoffAllocatedToSteps, reserveAllocated } from './allocation.js';

export { mainWarehouse };

const locations = [
  ['lot_stock_id', 'Stock'], ['wh_input_stock_loc_id', 'Input'],
  ['wh_qc_stock_loc_id', 'Quality Control'], ['wh_pack_stock_loc_id', 'Packing Zone'], ['wh_output_stock_loc_id', 'Output'],
];
const relation = (model, label) => ({ type: 'many2one', relation: model, label });
const warehouses = (db) => search(db, 'stock.warehouse', { includeArchived: true });
const warehouse = (db, id) => {
  const r = read(db, 'stock.warehouse', id);
  if (!r) throw new Error('Select an existing warehouse');
  return r;
};

/** Create each warehouse's internal locations once, reusing existing seed locations. */
export function ensureWarehouseLocations(db, warehouseId) {
  const wh = warehouse(db, warehouseId);
  let next = db;
  const company = wh.company_id ?? 1;
  let root = (next.records['stock.location'] ?? []).find((l) => l.name === wh.code && l.usage === 'view' && (l.company_id ?? 1) === company);
  if (!root) {
    const res = create(next, 'stock.location', { name: wh.code, usage: 'view', company_id: company });
    next = res.db;
    root = read(next, 'stock.location', res.id);
  }
  const vals = {};
  for (const [field, label] of locations) {
    const existing = wh[field] && read(next, 'stock.location', wh[field]);
    if (existing) {
      if (existing.usage !== 'internal' || (existing.company_id ?? 1) !== company) throw new Error('Warehouse location must be internal and belong to the same company');
      continue;
    }
    if (wh[field]) throw new Error('Select an existing warehouse location in the same company');
    let loc = (next.records['stock.location'] ?? []).find((l) => l.name === `${wh.code}/${label}` && l.parent_id === root.id && l.usage === 'internal' && (l.company_id ?? 1) === company);
    if (!loc) {
      const res = create(next, 'stock.location', { name: `${wh.code}/${label}`, parent_id: root.id, usage: 'internal', company_id: company });
      next = res.db;
      loc = read(next, 'stock.location', res.id);
    }
    vals[field] = loc.id;
  }
  // Partner locations first: the warehouse operation types created on this write take them as default locations.
  next = ensureExternalLocations(next, company);
  return Object.keys(vals).length ? write(next, 'stock.warehouse', wh.id, vals) : next;
}

/** Ensure the main warehouse and its locations exist without changing legacy stock. */
export function ensureMainWarehouse(db, company = 1) {
  const all = warehouses(db);
  const wh = mainWarehouse(db, company);
  let code = 'WH';
  let suffix = 2;
  while (!wh && all.some((w) => w.code?.toUpperCase() === code)) code = `WH${suffix++}`;
  const res = wh ? { db, id: wh.id } : create(db, 'stock.warehouse', { name: 'Main Warehouse', code, company_id: company });
  return ensureWarehouseLocations(res.db, res.id);
}

const EXTERNAL_USAGE = { Vendors: 'supplier', Customers: 'customer' };
function external(db, name, company) {
  return externalLocationId(db, EXTERNAL_USAGE[name], company);
}

function checkLines(db, lines) {
  if (!lines?.length) throw new Error('Add at least one stockable product');
  for (const l of lines) {
    if (read(db, 'product', l.product_id)?.type !== 'goods') throw new Error('Select a stockable product');
    if (!Number.isFinite(Number(l.qty)) || Number(l.qty) <= 0) throw new Error('Enter a positive finite quantity');
  }
}

/** Ordered location path for a warehouse's incoming or outgoing steps ending/starting at `endpointId`. */
export function warehouseStepPath(db, wh, type, endpointId = null) {
  const company = wh.company_id ?? 1;
  let path;
  if (type === 'incoming') {
    const start = endpointId ?? external(db, 'Vendors', company);
    path = [start, ...(wh.reception_steps === 'one_step' ? [] : [wh.wh_input_stock_loc_id]),
      ...(wh.reception_steps === 'three_steps' ? [wh.wh_qc_stock_loc_id] : []), wh.lot_stock_id];
  } else if (type === 'outgoing') {
    const end = endpointId ?? external(db, 'Customers', company);
    path = [wh.lot_stock_id, ...(wh.delivery_steps === 'pick_pack_ship' ? [wh.wh_pack_stock_loc_id] : []),
      ...(wh.delivery_steps === 'ship_only' ? [] : [wh.wh_output_stock_loc_id]), end];
  } else throw new Error('Select a receipt or delivery route');
  if (path.some((id) => !id)) throw new Error('Initialize the warehouse and external locations first');
  return path;
}

/** The fixed step path of a warehouse's settings, as picking specs (used when no rule serves a line). */
function pathSpecs(wh, type, path) {
  return path.slice(1).map((location_dest_id, i) => ({
    warehouse_id: wh.id, location_id: path[i], location_dest_id,
    picking_type: type === 'incoming' && i === 0 ? 'incoming' : type === 'outgoing' && i === path.length - 2 ? 'outgoing' : 'internal',
  }));
}

const CODE_KIND = { incoming: 'incoming', outgoing: 'outgoing' };

/**
 * The step specs (without moves) the rules give one line: a delivery is a need in the customer location (the line's
 * own route and its package's routes searched first, as Odoo's sale line procurement does), a receipt the order's
 * receipt, its goods needed in stock. Only the pull steps are made: the push rules add the others once each step is
 * done (push-steps.js), and each step keeps where its goods are needed. Dates move by the rules' lead times. Null when
 * no rule serves the line, or when the push rules would leave its goods short of where they are needed.
 */
function ruleSpecs(db, wh, type, line, { scheduled_date } = {}, { route_id = null, package_id = null } = {}) {
  const company = wh.company_id ?? 1;
  const routes = { route_ids: route_id ? [route_id] : [], package_route_ids: package_id ? packageRouteIds(db, package_id) : [] };
  let chain;
  if (type === 'outgoing') {
    chain = ruleChain(db, line.product_id, warehouseStepPath(db, wh, 'outgoing').at(-1), {
      ...routes, warehouse_id: wh.id, company_id: company,
      // The goods leave from stock: what buys, manufactures or dropships the line is the order's procurement (routes.js).
      upstream: false, accept: (r) => ['pull', 'pull_push'].includes(r.action),
    });
  } else chain = receiptChain(db, wh, line.product_id, routes);
  // A chain the rules leave short of its destination (a missing or archived step rule) takes the fixed path instead.
  if (!chain?.steps.length || !chain.reached || chain.steps.some((s) => !s.location_id || !s.location_dest_id)) return null;
  const shifted = chain.steps.some((s) => s.offset);
  return chain.steps.map((s) => ({
    warehouse_id: wh.id, location_id: s.location_id, location_dest_id: s.location_dest_id,
    picking_type: CODE_KIND[read(db, 'stock.picking.type', s.picking_type_id)?.code] ?? 'internal',
    ...(s.picking_type_id ? { picking_type_id: s.picking_type_id } : {}),
    ...stepForecast(db, s),
    ...(shifted ? { scheduled_date: addDays(scheduled_date ?? today(), s.offset) } : {}),
    ...(shifted ? { date_offset: s.offset } : {}),
  }));
}

/**
 * The chains of picking specs an order's lines need in an initialized warehouse, as its rules give them (lines that
 * take the same steps share one chain, in the order of their first line). A line no rule serves takes the
 * warehouse's fixed step path, every step made up front as before rules existed. `values.scheduled_date` dates a chain the rules' lead times move; `values.lineValues`
 * gives each line's order-line route and package ({ route_id, package_id }, by position).
 */
export function planTransferChains(db, warehouseId, type, lines, values = {}) {
  const wh = warehouse(db, warehouseId);
  if (wh.active === false) throw new Error('This warehouse is archived');
  checkLines(db, lines);
  const fallback = pathSpecs(wh, type, warehouseStepPath(db, wh, type));
  const groups = new Map();
  for (const [i, line] of lines.entries()) {
    const specs = ruleSpecs(db, wh, type, line, values, values.lineValues?.[i]) ?? fallback;
    const key = JSON.stringify(specs);
    if (!groups.has(key)) groups.set(key, { specs, lines: [] });
    groups.get(key).lines.push(line);
  }
  return [...groups.values()].map(({ specs, lines: group }) => specs.map(({ date_offset: offset, ...spec }) => ({
    ...spec,
    move_ids: group.map((l) => ({ ...l, ...(offset && l.date ? { date: addDays(l.date, offset) } : {}) })),
  })));
}

/** Ordered location-to-location picking specs for an initialized warehouse (every chain planTransferChains gives, in turn). */
export function planTransfers(db, warehouseId, type, lines, values = {}) {
  return planTransferChains(db, warehouseId, type, lines, values).flat();
}

function ensureExternalLocations(db, company) {
  return ['Vendors', 'Customers'].reduce((next, name) => external(next, name, company) ? next
    : create(next, 'stock.location', { name, usage: EXTERNAL_USAGE[name], company_id: company }).db, db);
}

export function createChain(db, specs, vals, predecessor = null) {
  let next = db;
  let previous = predecessor;
  for (const { reserve = true, ...spec } of specs) {
    const type = effectivePickingType(next, { ...vals, ...spec });
    const fallbackPrefix = `${warehouse(next, spec.warehouse_id).code}/${spec.picking_type === 'internal' ? 'INT' : spec.picking_type === 'incoming' ? 'IN' : 'OUT'}/`;
    const prefix = type?.sequence_code?.trim() ? type.sequence_code : fallbackPrefix;
    const res = create(next, 'stock.picking', { ...vals, ...spec, warehouse_route: true,
      name: nextPickingName(next, prefix),
      state: previous || ['outgoing', 'internal'].includes(spec.picking_type) ? 'waiting' : 'ready', move_orig_picking_id: previous,
    });
    const created = read(res.db, 'stock.picking', res.id);
    const method = effectivePickingType(res.db, created)?.reservation_method ?? 'at_confirm';
    // A first-step delivery reserves at confirmation only when its operation type's policy is `at_confirm`; a step that
    // waits for goods an order brings (`reserve: false`, Odoo's make-to-order move) does not take stock.
    next = reserve && !previous && ['outgoing', 'internal'].includes(spec.picking_type) && method === 'at_confirm'
      ? reservePicking(res.db, created)
      : res.db;
    previous = res.id;
  }
  return next;
}

/** Create an order's ready/waiting chain, or the exact legacy transfer when no warehouse exists. */
export function createOrderTransfers(db, { type, partner_id, origin, lines, link, carrier_id = null, scheduled_date, warehouse_id }) {
  const order = link?.sale_id ? read(db, 'sale.order', link.sale_id) : link?.purchase_id ? read(db, 'purchase.order', link.purchase_id) : null;
  // Each move remembers its order line (matched by content, each line once) so returns can go back to that line.
  const taken = new Set();
  const lineOf = (l) => {
    if (Number.isInteger(l.order_line_index)) return { so_line: l.order_line_index };
    const ix = (order?.order_line ?? []).findIndex((o, i) => !taken.has(i) && o.product_id === l.product_id && Number(o.qty) === Number(l.qty) && Number(o.price_unit) === Number(l.price_unit));
    if (ix >= 0) taken.add(ix);
    return ix >= 0 ? { so_line: ix } : {};
  };
  const goods = (lines ?? []).filter((l) => read(db, 'product', l.product_id)?.type === 'goods');
  const moves = goods
    .map((l) => {
      const product = read(db, 'product', l.product_id);
      const route = type === 'outgoing' && order ? routeAction(db, product, l, { company_id: order.company_id, warehouse_id: order.warehouse_id }) : 'stock';
      return { product_id: l.product_id, qty: lineToStockQty(db, l, product), ...(route !== 'stock' || productSupplyKind(db, product) !== 'stock' ? { procurement_route: route } : {}), ...lineOf(l),
        // A purchase move keeps its line's expected arrival (Odoo's move date), so a backorder is scheduled on its own lines.
        ...(link?.purchase_id && l.date_planned ? { date: l.date_planned } : {}),
        // A sale move due on another day than its transfer (lead times by line, sale-lead-time.js) keeps its date.
        ...(link?.sale_id && l.move_date ? { date: l.move_date } : {}) };
    });
  if (!moves.length) return db;
  const company = order?.company_id ?? (warehouse_id ? warehouse(db, warehouse_id).company_id : null) ?? getActiveCompany() ?? 1;
  const linkedSale = order?.sale_id && read(db, 'sale.order', order.sale_id);
  const eligible = (db.records['stock.warehouse'] ?? []).filter((w) => (w.company_id ?? 1) === company && w.active !== false);
  const id = warehouse_id ?? order?.warehouse_id ?? linkedSale?.warehouse_id ?? (eligible.find((w) => w.code === 'WH') || eligible[0])?.id;
  if (id && (warehouse(db, id).company_id ?? 1) !== company) throw new Error('Select a warehouse in the order company');
  const vals = { partner_id, origin, carrier_id, ...(scheduled_date ? { scheduled_date } : {}), ...(order?.company_id || company !== 1 ? { company_id: company } : {}), ...link };
  if (!id) {
    const res = create(db, 'stock.picking', { ...vals, picking_type: type, move_ids: moves, state: type === 'outgoing' ? 'waiting' : 'ready' });
    const created = read(res.db, 'stock.picking', res.id);
    const method = effectivePickingType(res.db, created)?.reservation_method ?? 'at_confirm';
    return type === 'outgoing' && method === 'at_confirm' ? reservePicking(res.db, created) : res.db;
  }
  const next = ensureWarehouseLocations(db, id);
  const lineValues = goods.map((l) => ({ route_id: l.route_id ?? null, package_id: l.package_id ?? null }));
  return planTransferChains(next, id, type, moves, { scheduled_date, lineValues }).reduce((acc, specs) => createChain(acc, specs, vals), next);
}

function successors(db, id) {
  const specs = [];
  let previous = id;
  const seen = new Set([id]);
  for (;;) {
    const p = search(db, 'stock.picking').find((r) => r.move_orig_picking_id === previous && r.state === 'waiting');
    if (!p || seen.has(p.id)) return specs;
    seen.add(p.id);
    specs.push(p);
    previous = p.id;
  }
}

/** The transfers waiting directly for `id`: more than one once a later step was split. */
const waitingFor = (db, id) => search(db, 'stock.picking').filter((p) => p.move_orig_picking_id === id && p.state === 'waiting').sort((a, b) => a.id - b.id);

/** A waiting step that gets nothing is cancelled with the steps after it (Odoo cancels a move whose origin brings nothing). */
const cancelStep = (db, step) => waitingFor(db, step.id).reduce(cancelStep, clearTransferPlannedLinks(write(db, 'stock.picking', step.id, { state: 'cancel' }), step));

/** What each of `steps` gets of the `done` lines, up to its demand; what no step asked for goes with the first one served. */
function shareDone(done, steps) {
  let rest = done;
  const shares = steps.map((step) => {
    const { stepMoved, stepKept } = splitStepMoves(rest, step.move_ids ?? []);
    rest = stepKept;
    return stepMoved;
  });
  const first = Math.max(0, shares.findIndex((lines) => lines.length));
  return shares.map((lines, i) => (i === first ? [...lines, ...rest] : lines));
}

// A later step keeps its own move dates (a reschedule of that step included): Odoo splits only the validated move, whose
// remaining part still feeds the same later moves (stock.move _prepare_move_split_vals keeps move_dest_ids).
// Moves carry no id across steps, so a move is matched on its product and order line, and a move with a lot only on
// the same lot or, failing that, on moves without a lot: never on another named lot. A matched move takes its step's
// date for it: its own date, or none (then the step's Scheduled Date) when it has no date or the matched moves cannot
// be told apart and differ; an unmatched move keeps its date.
export const ownMoves = (step, l) => {
  const same = (step.move_ids ?? []).filter((m) => m.product_id === l.product_id && m.so_line === l.so_line && m.po_line === l.po_line);
  if (!l.lot_name) return same;
  const lot = same.filter((m) => m.lot_name === l.lot_name);
  return lot.length ? lot : same.filter((m) => !m.lot_name);
};
// A step staff rescheduled as a whole (manual_scheduled_date, set by the Scheduled Date inverse in purchase-receipts.js,
// Odoo's _set_scheduled_date) has every move due on that date, so a move with no own match there takes it too: a lot
// mismatch only stops another lot's move date from moving onto it, never the transfer-wide date.
export const ownDate = (step, l) => {
  const own = ownMoves(step, l);
  if (!own.length) return step.manual_scheduled_date ? { ...l, date: step.manual_scheduled_date } : { ...l };
  const { date: _previous, ...move } = l;
  return own[0].date && own.every((m) => m.date === own[0].date) ? { ...move, date: own[0].date } : move;
};
export const releaseStep = (current, step, doneLines, sharedPacks = new Set()) => {
  // The released step is then due on its earliest move (Odoo's _compute_scheduled_date), an undated move on the step's
  // own date. Naming manual_scheduled_date marks this as that rollup, not a reschedule, so the moves keep their dates.
  // The next step has not happened yet: it takes the forwarded demand, without this step's done quantity.
  // It takes the goods from where this step put them: a shelf below its source when the line has one.
  const carryPackage = ({ location_dest_id: shelf, result_package_id: resPkg, ...l }) => ({
    ...l,
    ...(shelf && shelf !== step.location_id ? { location_id: shelf } : {}),
    // A package whose content goes to several transfers is opened: each takes its part out of it.
    ...(resPkg ? { package_id: resPkg, ...(sharedPacks.has(resPkg) ? {} : { result_package_id: resPkg }) } : {}),
  });
  // Each owner's goods go on as theirs: the next step takes them, not another owner's stock.
  const move_ids = releasePlaces(doneLines.map(({ quantity: _done, package_id: _pkg, ...l }) => l), { keepOwner: true }).map((l) => ownDate(step, carryPackage(l)));
  const due = move_ids.map((l) => l.date ?? step.scheduled_date).filter(Boolean).sort()[0];
  const stepMethod = effectivePickingType(current, step)?.reservation_method ?? 'at_confirm';
  const stepState = stepMethod === 'at_confirm' || !['outgoing', 'internal'].includes(step.picking_type) ? 'ready' : 'waiting';
  const released = write(current, 'stock.picking', step.id, { state: stepState, move_ids,
    ...(due && due !== step.scheduled_date ? { scheduled_date: due, manual_scheduled_date: step.manual_scheduled_date ?? null } : {}) });
  const wholeStep = new Set(move_ids.map((m) => m.result_package_id).filter(Boolean));
  return applyPackageReservation(released, step.id, step.move_ids ?? [], wholeStep);
};

/** Validate a routed step, release only its done quantities, and route any backorder separately. */
export function validateWarehousePicking(db, picking, options = {}) {
  const r = read(db, 'stock.picking', picking.id);
  if (!r) throw new Error('Transfer not found');
  if (r.move_orig_picking_id && read(db, 'stock.picking', r.move_orig_picking_id)?.state !== 'done') throw new Error('Validate the preceding transfer first');
  checkLines(db, r.move_ids);
  if (r.picking_type === 'internal') {
    const quality = canValidatePicking(db, r);
    if (!quality.ok) throw new Error(`${quality.pending} quality check(s) still to do before validating`);
    // Only a return is capped: by what its original transfer has left to return.
    const over = overReturnError(db, r);
    if (over) throw new Error(over);
  }
  if ((r.move_ids ?? []).some((l) => !Number.isFinite(Number(l.quantity ?? l.qty)) || Number(l.quantity ?? l.qty) < 0)) throw new Error('Done quantities must be valid numbers and cannot be negative');
  const suffix = successors(db, r.id);
  const branches = waitingFor(db, r.id);
  // Odoo _action_done pushes each done move on unless a later move already takes the goods where it puts them
  // (_skip_push, whatever that move's state, a cancelled one included): a step of a chain created before steps were
  // pushed, or a pull step waiting for this one at its destination. The other lines (another route, a product added by
  // hand) are pushed by their own rules. A return is not pushed here: it brings goods back to where they were taken from.
  // `options.push === false`: the server repeating a client's validation, whose pushed steps come with the client's data.
  // Automatic push rules only change this transfer's own destination, so they apply there too.
  const linked = search(db, 'stock.picking').filter((step) => step.move_orig_picking_id === r.id);
  const taken = (line) => linked.some((step) => takesLine(db, r, step, line));
  const mayPush = options.push !== false && !r.return_of;
  const sent = r.return_of ? r : withTransparentPushes(db, r, (line) => !taken(line));
  const start = sent === r ? db : write(db, 'stock.picking', r.id, { location_dest_id: sent.location_dest_id, move_ids: sent.move_ids });
  const before = new Set(search(db, 'stock.picking').map((p) => p.id));
  const baseValidate = salesModels['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  const toValidate = sent === r ? r : read(start, 'stock.picking', r.id);
  let next = r.picking_type === 'internal'
    ? validatePicking(start, toValidate, {
      ...(options.date ? { date: options.date } : {}),
      ...(options.backorder !== undefined ? { backorder: options.backorder } : {}),
      apply: (d, p) => {
        const company = p.company_id ?? getActiveCompany() ?? 1;
        for (const m of p.move_ids ?? []) {
          const product = read(d, 'product', m.product_id);
          checkTrackedLine(product, m);
          if (!product?.tracking || product.tracking === 'none') continue;
          const lot = (d.records['stock.lot'] ?? []).find((l) => l.product_id === product.id && l.name === m.lot_name && (l.company_id ?? 1) === company) ?? null;
          checkLotPermission(d, p, lot, 0);
        }
        return transferQuants(d, p);
      },
    }).db
    : baseValidate.run(start, toValidate, undefined, options).db;
  const validated = read(next, 'stock.picking', r.id);
  const done = validated.move_ids;
  let pushed = [];
  // A later step that waits for goods the push carries on now waits for the pushed step that brings them to it, with
  // the demand this step forwards (Odoo copies the done move's move_dest_ids onto the pushed move).
  const forward = (current, step, lines, sharedPacks) => {
    const feeding = pushedFeeding(current, pushed, step);
    if (!feeding) return releaseStep(current, step, lines, sharedPacks);
    const move_ids = releasePlaces(lines.map(({ quantity: _q, auto_qty: _a, location_id: _l, location_dest_id: _d, package_id: _p, result_package_id: _r, ...l }) => l), { keepOwner: true }).map((l) => ownDate(step, l));
    return write(current, 'stock.picking', step.id, { move_ids, move_orig_picking_id: feeding });
  };
  const bo = search(next, 'stock.picking').find((p) => !before.has(p.id) && p.backorder_id === r.id);
  if (bo) {
    next = write(next, 'stock.picking', bo.id, { warehouse_id: r.warehouse_id, warehouse_route: r.warehouse_route,
      move_orig_picking_id: r.move_orig_picking_id ?? null, ...(r.orderpoint_id ? { orderpoint_id: r.orderpoint_id } : {}),
      ...(r.forecasted_location_id ? { forecasted_location_id: r.forecasted_location_id } : {}) });
    if (branches.length > 1) next = splitNextSteps(next, r.id, bo.id, bo.move_ids);
    else {
      // The backorder's later steps stand for the same later steps: their moves keep those steps' own dates, and each is
      // scheduled on its earliest move left (Odoo's _compute_scheduled_date). A move without its own date is due on the
      // date it had: its step's Scheduled Date when that step holds it, else the backorder's date. A step staff rescheduled
      // as a whole passes that marker on (never inferred from a computed date), so a lot changed on the remaining receipt
      // is still due on the date staff set: in Odoo that later move is the same one, whose date the reschedule wrote.
      const fallback = bo.scheduled_date ?? r.scheduled_date;
      const specs = suffix.map((p) => {
        const move_ids = releasePlaces(bo.move_ids).map(({ location_dest_id: _ld, ...l }) => ownDate(p, l));
        const scheduled = move_ids.map((l) => l.date ?? (ownMoves(p, l).length ? p.scheduled_date ?? fallback : fallback)).filter(Boolean).sort()[0];
        return { warehouse_id: p.warehouse_id, location_id: p.location_id, location_dest_id: p.location_dest_id,
          picking_type: p.picking_type, ...(p.picking_type_id ? { picking_type_id: p.picking_type_id } : {}),
          move_ids, ...(scheduled ? { scheduled_date: scheduled } : {}),
          ...(p.manual_scheduled_date ? { manual_scheduled_date: p.manual_scheduled_date } : {}) };
      });
      next = createChain(next, specs, { partner_id: r.partner_id, origin: r.origin, sale_id: r.sale_id, purchase_id: r.purchase_id,
        carrier_id: r.carrier_id, scheduled_date: bo.scheduled_date ?? r.scheduled_date, company_id: r.company_id ?? 1,
        ...(r.orderpoint_id ? { orderpoint_id: r.orderpoint_id } : {}) }, bo.id);
    }
  }
  // Allocated deliveries that can take at this transfer's destination reserve first before next steps/arrivals.
  let reservedAtDest = false;
  if (['incoming', 'internal'].includes(r.picking_type)) {
    const alloc = reserveAllocated(next, validated, done);
    next = alloc.db;
    reservedAtDest = alloc.reservedAtDest;
  }
  const releasedSteps = [];
  // The waiting steps get their share of `lines`: released from this step, or (`relink`) waiting for the pushed step that
  // brings the goods to them. A step that gets nothing is cancelled.
  const settle = (current, steps, lines, relink) => {
    if (steps.length === 1) {
      if (!relink) releasedSteps.push(steps[0].id);
      return relink ? forward(current, steps[0], lines) : releaseStep(current, steps[0], lines);
    }
    const shares = shareDone(lines, steps);
    const packs = shares.flatMap((share) => [...new Set(share.map((l) => l.result_package_id).filter(Boolean))]);
    const sharedPacks = new Set(packs.filter((id, i) => packs.indexOf(id) !== i));
    return steps.reduce((acc, step, i) => {
      if (!shares[i].length) return cancelStep(acc, step);
      if (!relink) releasedSteps.push(step.id);
      return relink ? forward(acc, step, shares[i], sharedPacks) : releaseStep(acc, step, shares[i], sharedPacks);
    }, current);
  };
  const untaken = done.filter((line) => !taken(line));
  const rest = mayPush ? untaken : [];
  const pushDate = validated.date_done ?? options.date ?? today();
  if (options.push === false && typeof options.plannedPush === 'function' && !r.return_of) {
    options.plannedPush(untaken.length ? plannedPushes(next, validated, untaken, { date: pushDate, release: releaseStep }) : []);
  }
  if (!rest.length) next = settle(next, waitingFor(next, r.id), done, false);
  else {
    // The steps that take lines on are released with those lines first, so pushed moves may join them (Odoo
    // _assign_picking); the other lines are pushed; a step that takes none waits for the pushed step that feeds it.
    const kept = done.filter(taken);
    const takers = kept.length ? waitingFor(next, r.id).filter((step) => kept.some((line) => takesLine(next, r, step, line))) : [];
    // A line no step asked for and no push rule takes on goes with the lines of the first step served, as long as the
    // automatic rules left it where this transfer was going.
    const strays = takers.length && sent === r ? rest.filter((line) => !hasPushRule(next, validated, line)) : [];
    if (takers.length) next = settle(next, takers, [...kept, ...strays], false);
    ({ db: next, ids: pushed } = pushDoneLines(next, validated, rest, { date: pushDate, release: releaseStep }));
    const others = waitingFor(next, r.id).filter((step) => !pushed.includes(step.id) && !takers.some((t) => t.id === step.id));
    if (others.length) next = settle(next, others, rest, true);
  }
  if (['incoming', 'internal'].includes(r.picking_type)) {
    next = handoffAllocatedToSteps(next, validated, [...new Set([...releasedSteps, ...pushed])], { reservedAtDest });
  }
  return ['incoming', 'internal'].includes(r.picking_type) ? reserveArrivals(next, r.company_id ?? 1, arrivedWith(r, done)) : next;
}

/** Create a linked internal resupply chain; validation moves location stock but never company stock. */
export function resupplyTransfer(db, fromWarehouseId, toWarehouseId, lines) {
  if (fromWarehouseId === toWarehouseId) throw new Error('Select two different warehouses');
  checkLines(db, lines);
  const next = ensureWarehouseLocations(ensureWarehouseLocations(db, fromWarehouseId), toWarehouseId);
  if (warehouse(next, fromWarehouseId).active === false || warehouse(next, toWarehouseId).active === false) throw new Error('This warehouse is archived');
  return resupplyChain(next, { fromWarehouseId, toWarehouseId, lines, origin: 'Inter-warehouse resupply' });
}

/** Sum located stock in all internal warehouse locations and their descendants. */
export function warehouseQty(db, productId, warehouseId) {
  const wh = warehouse(db, warehouseId);
  const root = read(db, 'stock.location', wh.lot_stock_id)?.parent_id;
  const ids = new Set([root, ...locations.map(([field]) => wh[field])].filter(Boolean));
  const all = search(db, 'stock.location');
  let size;
  do {
    size = ids.size;
    for (const l of all) if (ids.has(l.parent_id)) ids.add(l.id);
  } while (size !== ids.size);
  return locationStock(db, productId).filter((l) => ids.has(l.location_id)).reduce((sum, l) => sum + l.qty, 0);
}

export const warehouseModels = {
  'stock.warehouse': {
    label: 'Warehouses',
    fields: {
      name: { type: 'char', label: 'Warehouse', required: true }, code: { type: 'char', label: 'Short Name', required: true },
      partner_id: relation('res.partner', 'Address'),
      reception_steps: { type: 'selection', label: 'Incoming Shipments', options: [['one_step', 'Receive in one step'], ['two_steps', 'Receive then stock'], ['three_steps', 'Receive, quality, then stock']] },
      delivery_steps: { type: 'selection', label: 'Outgoing Shipments', options: [['ship_only', 'Deliver in one step'], ['pick_ship', 'Pick then ship'], ['pick_pack_ship', 'Pick, pack, then ship']] },
      resupply_wh_ids: {
        type: 'many2many', relation: 'stock.warehouse', label: 'Resupply From', widget: 'many2many_tags',
        domain: (w, r) => w.id !== r?.id && w.active !== false && (w.company_id ?? 1) === (r?.company_id ?? 1),
        hideWhen: (r, db) => (db.records['stock.warehouse'] ?? []).filter((w) => w.active !== false && (w.company_id ?? 1) === (r?.company_id ?? 1)).length <= 1,
      },
      ...Object.fromEntries(locations.map(([field, label]) => [field, { ...relation('stock.location', label), readonly: true }])),
      active: { type: 'boolean', label: 'Active' },
    },
    defaults: () => ({ reception_steps: 'one_step', delivery_steps: 'ship_only', resupply_wh_ids: [], active: true }),
    prepareCreate: (db, vals) => (
      Array.isArray(vals?.resupply_wh_ids)
        ? { db, vals: { ...vals, resupply_wh_ids: [...new Set(vals.resupply_wh_ids)] } }
        : undefined
    ),
    finalizeWrite: (_db, vals) => (
      Array.isArray(vals.resupply_wh_ids)
        ? { ...vals, resupply_wh_ids: [...new Set(vals.resupply_wh_ids)] }
        : vals
    ),
    guard: (db, before, r) => (typeof r.code !== 'string' || !/^[A-Za-z0-9_-]{1,10}$/.test(r.code) ? 'Use a short warehouse code (1–10 letters, digits, hyphens or underscores)'
      : warehouses(db).some((w) => w.id !== r.id && w.code.toUpperCase() === r.code.toUpperCase()) ? 'Warehouse code must be unique'
        : !['one_step', 'two_steps', 'three_steps'].includes(r.reception_steps) || !['ship_only', 'pick_ship', 'pick_pack_ship'].includes(r.delivery_steps) ? 'Select valid warehouse steps'
          : resupplyWarehouseError(db, r, before)),
    onCreate: (db, after) => syncWarehouseResupplyRoutes(db, after),
    onWrite: (db, after, before) => syncWarehouseResupplyRoutes(db, after, before),
    list: ['name', 'code', 'partner_id', 'reception_steps', 'delivery_steps', 'active'],
    form: { title: 'name', groups: [['code', 'partner_id', 'active'], ['reception_steps', 'delivery_steps', 'resupply_wh_ids'], locations.map(([field]) => field)],
      buttons: [
        { label: 'Initialize Locations', primary: true, run: (db, r) => ({ db: ensureWarehouseLocations(db, r.id) }) },
        {
          label: 'Resupply From Warehouse',
          ask: [{ label: 'Source warehouse (name or code)' }, { label: 'Product (name or internal reference)' }, { label: 'Quantity', type: 'number' }],
          run: (db, r, [source, productName, qty]) => {
            const from = search(db, 'stock.warehouse').find((w) => [w.name, w.code].some((v) => v && v.toLowerCase() === source.toLowerCase()));
            const product = search(db, 'product').find((p) => [p.name, p.default_code].some((v) => v && v.toLowerCase() === productName.toLowerCase()));
            if (!from) throw new Error('No warehouse with that name or code');
            if (!product) throw new Error('No product with that name or reference');
            return { db: resupplyTransfer(db, from.id, r.id, [{ product_id: product.id, qty }]) };
          },
        },
      ], chatter: true },
  },
  get 'stock.picking'() {
    const base = salesModels['stock.picking'];
    return { ...base, fields: { ...base.fields, warehouse_id: relation('stock.warehouse', 'Warehouse'),
      warehouse_route: { type: 'boolean', label: 'Warehouse Route', readonly: true, hidden: true },
      move_orig_picking_id: { ...relation('stock.picking', 'Preceding Transfer'), readonly: true },
      orderpoint_id: { ...relation('stock.warehouse.orderpoint', 'Reordering Rule'), readonly: true },
      // Where the goods of a step are needed when its own destination is not there yet (Odoo's forecasted location): the
      // step the push rules add once it is done goes there, and forecasts count the goods there already.
      forecasted_location_id: { ...relation('stock.location', 'Forecasted Location'), readonly: true, hidden: true } },
    // A later step acts only once the step before it is done; buttons without run (state writes) stay as they are, and
    // Cancel stays available on a waiting step as in Odoo.
    form: { ...base.form, groups: [...base.form.groups, ['warehouse_id', 'move_orig_picking_id']],
      buttons: base.form.buttons.map((b) => b.label === 'Validate' ? { ...b, run: (db, r, answers, options) => r.warehouse_route || r.picking_type === 'internal'
        ? { db: validateWarehousePicking(db, r, options) }
        : validateThenPush(db, r, (d, rec) => b.run(d, rec, answers, options), { release: releaseStep, date: options?.date, push: options?.push !== false, plannedPush: options?.plannedPush }) } : !b.run || b.label === 'Cancel' ? b : { ...b, run: (db, r) => {
        if (r.move_orig_picking_id && read(db, 'stock.picking', r.move_orig_picking_id)?.state !== 'done') throw new Error('Validate the preceding transfer first');
        return b.run(db, r);
      } }),
    } };
  },
};
