// Relocate stock rows: at once, or by asking the warehouse for a transfer (Odoo 20 stock.quant Relocate).
import { create, getActiveCompany, read, search, write } from '../orm.js';
import { currentActor, employeeFor } from './actor.js';
import { inventoryFeature } from './inventory-features.js';
import { packageSubtreeQuants } from './package-tree.js';
import { holdsStock, unreservePicking } from './picking-actions.js';
import { heldQty, pickingAvailability, quantReservationMap, reservePicking } from './picking.js';
import { availability } from './more.js';
import { isLocationDescendantOrSelf } from './putaway.js';
import { clearInventory } from './quant.js';
import { defaultStockLocationId } from './stock-location.js';
import { validateWarehousePicking } from './warehouse.js';

const EPS = 1e-8;
const companyOf = (db) => getActiveCompany() ?? db.settings?.current_company_id ?? 1;

function selectedRows(db, ids) {
  const rows = search(db, 'stock.quant').filter((q) => (ids ?? []).includes(q.id) && (q.company_id ?? 1) === companyOf(db));
  if (!rows.length || rows.length !== new Set(ids).size) throw new Error('Quant is not accessible in this company');
  if (rows.some((q) => !(Number(q.quantity) > EPS))) throw new Error('Only stock with a positive quantity can be relocated');
  return rows;
}

function checkDestination(db, rows, { location_id, package_id }) {
  if (!location_id && !package_id) throw new Error('Select a location or a package');
  const company = companyOf(db);
  if (location_id) {
    const place = read(db, 'stock.location', location_id);
    if (!place || place.active === false || place.usage !== 'internal' || (place.company_id ?? 1) !== company) throw new Error('Select an internal location in the same company');
  }
  if (!package_id) return;
  const pack = read(db, 'stock.quant.package', package_id);
  if (!pack) throw new Error('The package does not exist');
  if ((pack.company_id ?? 1) !== company) throw new Error('Package must belong to the same company');
  // A package is in one place: its stock, and what goes in, must all end up in the same location.
  const places = new Set([
    ...search(db, 'stock.quant').filter((q) => q.package_id === pack.id && Number(q.quantity) > EPS).map((q) => q.location_id),
    ...rows.map((q) => location_id || q.location_id),
  ]);
  if (places.size > 1) throw new Error(`Package ${pack.name || `#${pack.id}`} cannot have stock in two locations at once`);
}

/** Packages inside a container that moves whole keep their container: validation puts them back in it. */
function keepContainers(db, moves, package_id) {
  if (package_id) return db;
  const chosen = new Set(moves.map(({ row }) => row.id));
  const whole = (id) => packageSubtreeQuants(db, id).every((q) => chosen.has(q.id));
  return [...new Set(moves.map(({ pack }) => pack).filter(Boolean))].reduce((acc, id) => {
    const parent = read(acc, 'stock.quant.package', id)?.parent_package_id;
    return parent && whole(parent) ? write(acc, 'stock.quant.package', id, { package_dest_id: parent }) : acc;
  }, db);
}

/** What each row becomes: its new place and package, without the rows that are already there. */
function plannedMoves(db, rows, { location_id, package_id }) {
  const chosen = new Set(rows.map((q) => q.id));
  const whole = (id) => packageSubtreeQuants(db, id).every((q) => chosen.has(q.id));
  const moves = rows.map((row) => ({
    row, location: location_id || row.location_id,
    pack: package_id || (row.package_id && whole(row.package_id) ? row.package_id : null),
  })).filter(({ row, location, pack }) => location !== row.location_id || (package_id && pack !== row.package_id));
  if (!moves.length) throw new Error("Nothing to relocate: please check the selected quantities' locations");
  return moves;
}

/** A draft internal transfer per source location (and destination, when the goods only change package). */
function createTransfers(db, moves, values) {
  let next = db;
  const ids = [];
  for (const source of new Set(moves.map(({ row }) => row.location_id))) {
    const own = moves.filter(({ row }) => row.location_id === source);
    const made = create(next, 'stock.picking', {
      company_id: companyOf(db), picking_type: 'internal', state: 'draft', location_id: source, location_dest_id: own[0].location, ...values,
      move_ids: own.map(({ row, location, pack, qty }) => ({
        product_id: row.product_id, qty: qty ?? row.quantity, location_id: source, location_dest_id: location,
        ...(row.lot_id ? { lot_name: read(next, 'stock.lot', row.lot_id)?.name } : {}),
        ...(row.package_id ? { package_id: row.package_id } : {}), ...(pack ? { result_package_id: pack } : {}),
      })),
    });
    next = made.db;
    ids.push(made.id);
  }
  return { db: next, ids };
}

const productsOf = (moves) => new Set(moves.map(({ row }) => row.product_id));

/** A transfer that held a relocated row now takes it from its new place and package. */
function followGoods(db, picking, moves) {
  const source = picking.location_id ?? defaultStockLocationId(db, picking.company_id ?? 1);
  return (picking.move_ids ?? []).map((line) => {
    const move = moves.find(({ row }) => row.product_id === line.product_id && (line.location_id ?? source) === row.location_id
      && (line.package_id || null) === (row.package_id || null) && (!line.lot_name || line.lot_name === (read(db, 'stock.lot', row.lot_id)?.name ?? null)));
    if (!move || !isLocationDescendantOrSelf(db, move.location, source)) return line;
    const { package_id: _from, result_package_id: result, ...rest } = line;
    const kept = move.pack === line.package_id || result !== line.package_id;
    return { ...rest, ...(line.location_id || move.location !== source ? { location_id: move.location } : {}), ...(move.pack ? { package_id: move.pack } : {}), ...(result && kept ? { result_package_id: result } : {}) };
  });
}

/** Whether what a transfer holds is still where its lines say. */
const stillHeld = (db, picking) => pickingAvailability(db, { ...picking, move_ids: picking.move_ids.map((l) => ({ ...l, qty: heldQty(picking, l) })) }) === 'available';

/**
 * Move the whole quantity of the selected rows now, in one done internal transfer per source location. Reserved goods
 * move too: the transfers that held them keep them at the new place, or look for other stock when it is not under
 * their source location.
 */
export function relocateQuants(db, ids, { location_id = null, package_id = null, message = '' } = {}) {
  const rows = selectedRows(db, ids);
  checkDestination(db, rows, { location_id, package_id });
  const moves = plannedMoves(db, rows, { location_id, package_id });
  const products = productsOf(moves);
  const company = companyOf(db);
  const holders = (db.records['stock.picking'] ?? []).filter((p) => (p.company_id ?? 1) === company && holdsStock(p) && (p.move_ids ?? []).some((l) => products.has(l.product_id)));
  const set = new Set(holders.map((p) => p.id));
  const productions = db.records['mrp.production'] ?? [];
  let next = keepContainers(rows.some((q) => q.inventory_quantity_set) ? clearInventory(db, rows.filter((q) => q.inventory_quantity_set).map((q) => q.id)) : db, moves, package_id);
  const made = createTransfers(next, moves, { origin: String(message ?? '').trim() || 'Quantity Relocated' });
  // Reservations do not stop a relocation: they are set aside while the goods move and come back afterwards.
  next = { ...made.db, records: { ...made.db.records, 'mrp.production': [], 'stock.picking': made.db.records['stock.picking'].filter((p) => !set.has(p.id)) } };
  next = made.ids.reduce((acc, id) => {
    const ready = reservePicking(acc, read(acc, 'stock.picking', id));
    return validateWarehousePicking(ready, read(ready, 'stock.picking', id));
  }, next);
  next = { ...next, records: { ...next.records, 'mrp.production': productions, 'stock.picking': [...next.records['stock.picking'], ...holders].sort((a, b) => a.id - b.id) } };
  for (const holder of holders) {
    const move_ids = followGoods(next, holder, moves);
    if (JSON.stringify(move_ids) !== JSON.stringify(holder.move_ids)) next = write(next, 'stock.picking', holder.id, { move_ids });
  }
  // Manufacturing orders that counted on the moved goods look again at what is free in the main stock.
  for (const mo of productions) {
    if (!['confirmed', 'progress'].includes(mo.state) || mo.components_availability !== 'available' || !(mo.move_raw ?? []).some((m) => products.has(m.product_id))) continue;
    const now = availability(next, mo.move_raw, mo.id);
    if (now !== mo.components_availability) next = write(next, 'mrp.production', mo.id, { components_availability: now });
  }
  const lost = holders.map((p) => p.id).filter((id) => !stillHeld(next, read(next, 'stock.picking', id)));
  next = lost.reduce((acc, id) => unreservePicking(acc, read(acc, 'stock.picking', id)), next);
  return lost.reduce((acc, id) => reservePicking(acc, read(acc, 'stock.picking', id)), next);
}

/** Ask for the move instead: a reserved internal transfer per source location, for what no other transfer holds. */
export function requestRelocation(db, ids, { location_id = null, package_id = null, message = '' } = {}) {
  const rows = selectedRows(db, ids);
  checkDestination(db, rows, { location_id, package_id });
  const free = (row) => row.quantity - (quantReservationMap(db, row.product_id, companyOf(db)).get(row.id) || 0);
  const moves = plannedMoves(db, rows, { location_id, package_id }).map((move) => {
    const qty = free(move.row);
    return { ...move, qty, pack: package_id || (qty + EPS >= move.row.quantity ? move.pack : null) };
  }).filter((move) => move.qty > EPS);
  if (!moves.length) throw new Error('The selected stock is reserved by other transfers');
  const reason = String(message ?? '').trim();
  const made = createTransfers(keepContainers(db, moves, package_id), moves, {
    origin: reason ? `Relocation Request: ${reason}` : 'Relocation Request', user_id: employeeFor(db, currentActor()?.login)?.id ?? null,
  });
  return made.ids.reduce((acc, id) => reservePicking(acc, read(acc, 'stock.picking', id)), made.db);
}

const MODES = [['now', 'Move now'], ['request', 'Request a transfer']];

const relocateWizard = (db) => {
  const company = companyOf(db);
  return {
    title: 'Relocate',
    fields: [
      { name: 'mode', type: 'selection', label: 'Action', options: MODES, default: 'now', required: true },
      { name: 'location_id', type: 'many2one', relation: 'stock.location', label: 'To Location', domain: (l) => l.active !== false && l.usage === 'internal' && (l.company_id ?? 1) === company },
      ...(inventoryFeature(db, 'group_stock_tracking_lot') ? [{ name: 'package_id', type: 'many2one', relation: 'stock.quant.package', label: 'To Package', domain: (p) => (p.company_id ?? 1) === company }] : []),
      { name: 'message', type: 'char', label: 'Reason' },
    ],
  };
};
const relocate = (db, ids, values = {}) => (values.mode === 'request' ? requestRelocation : relocateQuants)(db, ids, values);

export function extendQuantForRelocate(base) {
  return {
    ...base,
    listActions: [...(base.listActions ?? []), { label: 'Relocate', requiresSelection: true, wizard: relocateWizard, run: relocate }],
    form: { ...base.form, buttons: [...(base.form?.buttons ?? []), { label: 'Relocate', when: (q) => Number(q.quantity) > EPS, wizard: relocateWizard, run: (db, q, values) => ({ db: relocate(db, [q.id], values) }) }] },
  };
}
