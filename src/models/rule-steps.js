// The transfers a need creates, read from the stock rules (Odoo 20 stock.rule run / _run_pull / _get_stock_move_values,
// stock.move _compute_location_dest_id / _action_confirm / _prepare_procurement_values). A pull rule found for the need
// location (stock-rules.js getRule) makes the first move; a make-to-order rule asks for the goods at its source location
// in turn. Push rules are not applied here: as in Odoo (stock.move _action_done → _push_apply), they create the next step
// only once a move is done (push-steps.js). A step remembers where the goods are needed (Odoo's forecasted location) so
// the next step can be pushed there and forecasts count the goods there already.
import { read } from '../orm.js';
import { getPushRule, getRule, locationChildOf } from './stock-rule-search.js';
import { externalLocationId, locationWarehouseId } from './stock-location.js';

const PULLING = ['pull', 'pull_push'];
const MAX_STEPS = 20;

const location = (db, id) => (id ? read(db, 'stock.location', id) : null);

/**
 * A step's forecasted location as a transfer stores it ({ forecasted_location_id } or nothing): where the goods are
 * needed, kept only while the step's own destination is not already there (Odoo _push_prepare_move_copy_values keeps
 * forecasted_location_id while location_dest_id is not inside it).
 */
export function stepForecast(db, step) {
  const final = step?.final_id ?? null;
  if (!final || !step.location_dest_id || step.location_dest_id === final || locationChildOf(db, step.location_dest_id, final)) return {};
  return { forecasted_location_id: final };
}
const typeOf = (db, id) => (id ? read(db, 'stock.picking.type', id) : null);

/**
 * Where a move a rule creates goes, `finalId` being where the goods are needed (Odoo _compute_location_dest_id): the
 * rule's destination when it says so (location_dest_from_rule), else its operation type's default destination; the
 * final location itself once that is inside it, or when the move leaves for a customer while the goods are needed in
 * transit (an inter-warehouse resupply).
 */
export function ruleMoveDest(db, rule, finalId, companyId) {
  const own = rule.location_dest_from_rule ? rule.location_dest_id : typeOf(db, rule.picking_type_id)?.default_location_dest_id ?? rule.location_dest_id;
  return towardsFinal(db, own, finalId, companyId);
}

export function towardsFinal(db, dest, finalId, companyId) {
  if (!dest || !finalId) return dest ?? null;
  const customer = externalLocationId(db, 'customer', companyId);
  const toTransit = Boolean(customer) && locationChildOf(db, dest, customer) && location(db, finalId)?.usage === 'transit';
  return locationChildOf(db, finalId, dest) || toTransit ? finalId : dest;
}

/** A warehouse a step runs in: the rule's, its operation type's, else the one its destination belongs to. */
const stepWarehouse = (db, rule, destId) => rule.warehouse_id ?? typeOf(db, rule.picking_type_id)?.warehouse_id ?? locationWarehouseId(db, location(db, destId)) ?? null;

/**
 * The steps push rules would add once each move is done (Odoo _push_apply), only to tell whether the rules bring the
 * goods where they are needed: while the move has not reached `finalId`, the push
 * rule from its destination adds a step from there to the rule's destination (or to `finalId` once that is inside
 * it), dated the rule's lead time later; an automatic rule (auto = transparent) adds no step and sends the move itself
 * on to the rule's destination.
 */
function pushSteps(db, productId, first, finalId, values) {
  const steps = [];
  let current = { ...first };
  const seen = new Set([current.location_dest_id]);
  while (current.location_dest_id !== finalId && !locationChildOf(db, finalId, current.location_dest_id) && steps.length < MAX_STEPS) {
    const destLoc = location(db, current.location_dest_id);
    // Odoo: no warehouse when the destination is in none.
    const warehouseId = locationWarehouseId(db, destLoc) ? current.warehouse_id ?? values.warehouse_id ?? null : null;
    // Odoo _get_push_rule searches the move's routes, then its packaging's (the package route here), then the
    // product's and the warehouse's: the moves a rule creates keep the procurement's packaging.
    const rule = getPushRule(db, productId, current.location_dest_id, {
      route_ids: values.route_ids ?? [], package_route_ids: values.package_route_ids ?? [], warehouse_id: warehouseId, company_id: values.company_id,
    });
    if (!rule) break;
    const dest = towardsFinal(db, rule.location_dest_id, finalId, values.company_id);
    if (!dest || seen.has(dest)) break;
    seen.add(dest);
    if (rule.auto === 'transparent') {
      current.location_dest_id = dest;
      continue;
    }
    const step = {
      location_id: locationChildOf(db, current.location_dest_id, rule.location_src_id) ? current.location_dest_id : rule.location_src_id,
      location_dest_id: dest, picking_type_id: rule.picking_type_id ?? null, rule_id: rule.id,
      warehouse_id: rule.warehouse_id ?? stepWarehouse(db, rule, dest), offset: current.offset + Number(rule.delay || 0),
      propagate_cancel: Boolean(rule.propagate_cancel),
    };
    steps.push(step);
    current = step;
  }
  return steps;
}

/** Whether the last step brings the goods where they are needed. */
const reaches = (db, steps, finalId) => {
  const last = steps.at(-1)?.location_dest_id;
  return Boolean(last) && (last === finalId || locationChildOf(db, finalId, last));
};

/** Whether `first`, carried on by the push rules once done, brings the goods to `finalId`. */
const pushedReaches = (db, productId, first, finalId, values) => reaches(db, [first, ...pushSteps(db, productId, first, finalId, values)], finalId);

/**
 * The chain of steps `productId` takes to `needId` (a location), as the rules give it. `values`: { route_ids,
 * package_route_ids, warehouse_id, company_id } for the rule search, `upstream` (default true) to follow a
 * make-to-order rule to its source, and `accept` to keep only some rules. Returns { steps, supply, rule } where steps
 * are the pull moves { location_id, location_dest_id, picking_type_id, rule_id, warehouse_id, offset (days from the
 * need date), propagate_cancel, final_id (where that move's goods are needed) } in the order goods move, `supply` the
 * buy or manufacture rule the chain starts from (if any), `rule` the rule found for the need and `reached` whether the
 * steps, carried on by the push rules once done, bring the goods to it; null when no rule serves the need.
 */
export function ruleChain(db, productId, needId, values = {}, depth = 0) {
  const company = values.company_id ?? location(db, needId)?.company_id ?? 1;
  const rule = getRule(db, productId, needId, { ...values, company_id: company });
  if (!rule) return null;
  if (!PULLING.includes(rule.action)) return { steps: [], supply: rule, rule };
  if (!rule.location_src_id) return null;
  const offset = Number(values.offset ?? 0) - Number(rule.delay || 0);
  const dest = ruleMoveDest(db, rule, needId, company);
  const first = { location_id: rule.location_src_id, location_dest_id: dest, picking_type_id: rule.picking_type_id ?? null, rule_id: rule.id,
    warehouse_id: rule.warehouse_id ?? values.warehouse_id ?? stepWarehouse(db, rule, dest), offset, propagate_cancel: Boolean(rule.propagate_cancel), final_id: needId };
  const chain = [first];
  const reached = pushedReaches(db, productId, first, needId, { ...values, company_id: company });
  if (rule.procure_method !== 'make_to_order' || values.upstream === false || depth >= MAX_STEPS) return { steps: chain, supply: null, rule, reached };
  // Odoo _prepare_procurement_values: the need moves to the rule's source, in the rule's warehouse, or in the supplier
  // warehouse of its route when the source belongs to no warehouse (transit).
  const src = location(db, rule.location_src_id);
  const warehouseId = locationWarehouseId(db, src) ? rule.warehouse_id ?? typeOf(db, rule.picking_type_id)?.warehouse_id ?? values.warehouse_id ?? null
    : read(db, 'stock.route', rule.route_id)?.supplier_wh_id ?? null;
  const { accept: _accept, ...rest } = values;
  const up = ruleChain(db, productId, rule.location_src_id, { ...rest, warehouse_id: warehouseId, company_id: company, offset }, depth + 1);
  return { steps: [...(up?.steps ?? []), ...chain], supply: up?.supply ?? null, rule, reached: reached && (!up || up.reached !== false) };
}

/**
 * The receipt of an order bought into a warehouse (Odoo purchase _create_picking): the receipt goes from the vendors to
 * the receipt type's destination, its goods needed in the warehouse stock (or in that destination when it is inside the
 * stock); push rules take them on once it is done (`reached`: whether they would).
 */
export function receiptChain(db, wh, productId, values = {}) {
  const company = wh.company_id ?? 1;
  const type = typeOf(db, wh.in_type_id);
  // Odoo _prepare_picking: the receipt leaves from the vendor location (the partner's property_stock_supplier).
  const vendors = values.source_id ?? externalLocationId(db, 'supplier', company);
  const dest = type?.default_location_dest_id ?? wh.lot_stock_id;
  if (!type || !vendors || !dest) return null;
  const finalId = locationChildOf(db, dest, wh.lot_stock_id) ? dest : wh.lot_stock_id;
  const first = { location_id: vendors, location_dest_id: dest, picking_type_id: type.id, rule_id: null, warehouse_id: wh.id, offset: 0, propagate_cancel: false, final_id: finalId };
  return { steps: [first], supply: null, rule: null, reached: pushedReaches(db, productId, first, finalId, { ...values, warehouse_id: wh.id, company_id: company }) };
}
