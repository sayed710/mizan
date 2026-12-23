import { create, read, write } from '../orm.js';
import { arrivalOrder } from './location-strategy.js';
import { heldQty } from './picking.js';
import { moveQuantStock, transferQuants } from './quant.js';
import {
  getPackageIndex, outermostAncestorId, packageDirectChildren,
  packageSubtreeIds, packageSubtreeQuants,
} from './package-tree.js';

/** A package's own name out of the full one its history row keeps. */
const ownName = (row) => String(row?.package_name ?? '').split(' > ').pop();

/** First waiting/ready outgoing or internal transfer reserving stock in any package of `pkg`'s subtree. */
export function reservedTransferForPackageTree(db, pkg) {
  if (!pkg?.id) return null;
  const company = pkg.company_id ?? 1;
  const sub = new Set(packageSubtreeIds(db, pkg.id));
  return (db.records['stock.picking'] ?? []).find((p) => (
    (p.company_id ?? 1) === company
    && ['outgoing', 'internal'].includes(p.picking_type)
    && ['waiting', 'ready'].includes(p.state)
    && (p.move_ids ?? []).some((m) => sub.has(m.package_id) && heldQty(p, m) > 0)
  )) ?? null;
}

/** Picking IDs related to `pkg` or any of its descendant packages (for Transfers smart button). */
export function packagePickingIdsTree(db, pkg) {
  if (!pkg?.id) return [];
  const company = pkg.company_id ?? 1;
  const sub = new Set(packageSubtreeIds(db, pkg.id));
  const ids = (db.records['stock.picking'] ?? [])
    .filter((p) => (p.company_id ?? 1) === company && (
      p.id === pkg.picking_id
      || (p.package_history_ids ?? []).some((h) => sub.has(h.package_id))
      || (p.move_ids ?? []).some((m) => sub.has(m.package_id) || sub.has(m.result_package_id))
    ))
    .map((p) => p.id);
  return [...new Set(ids)];
}

/** Unpack a container (frees direct child packages) or inner package (makes direct loose goods loose). */
export function unpackPackageTree(db, pkg, assertAccess) {
  assertAccess(pkg);
  const blocker = reservedTransferForPackageTree(db, pkg);
  if (blocker) throw new Error(`Package ${pkg.name} has reserved stock for transfer ${blocker.name}`);
  const children = packageDirectChildren(db, pkg.id);
  const idx = getPackageIndex(db);
  const directQuants = idx.activeQuantsByPkg.get(pkg.id) ?? [];
  let next = db;
  for (const ch of children) next = write(next, 'stock.quant.package', ch.id, { parent_package_id: null });
  const company = pkg.company_id ?? 1;
  for (const q of directQuants) {
    const qty = Number(q.quantity) || 0;
    const owner_id = q.owner_id || null;
    next = moveQuantStock(next, [{ product_id: q.product_id, location_id: q.location_id, lot_id: q.lot_id || null, package_id: pkg.id, owner_id, company_id: q.company_id ?? company, qty }], -1);
    next = moveQuantStock(next, [{ product_id: q.product_id, location_id: q.location_id, lot_id: q.lot_id || null, package_id: null, owner_id, company_id: q.company_id ?? company, qty, arrival_order: arrivalOrder(q), arrival_in_date: q.in_date ?? null }], 1);
  }
  return next;
}

/** Move a package (or container and all inner packages) via an internal transfer; moving inner takes it out. */
export function movePackageTree(db, pkg, locationDestId, assertAccess, validatePickingFn, reserveArrivalsFn, arrivedWithFn) {
  assertAccess(pkg);
  const qs = packageSubtreeQuants(db, pkg.id);
  if (!qs.length) throw new Error('Cannot move an empty package');
  const blocker = reservedTransferForPackageTree(db, pkg);
  if (blocker) throw new Error(`Package ${pkg.name} has reserved stock for transfer ${blocker.name}`);
  const company = pkg.company_id ?? 1;
  const dest = read(db, 'stock.location', locationDestId);
  if (!dest || dest.usage !== 'internal' || (dest.company_id ?? 1) !== company) throw new Error('Select an internal location in the same company');
  const srcLocId = qs[0].location_id;
  if (srcLocId === dest.id) throw new Error('The package is already in this location');
  let next = db;
  for (const id of packageSubtreeIds(next, pkg.id)) {
    const p = read(next, 'stock.quant.package', id);
    if (id === pkg.id) {
      if (p?.package_dest_id != null) next = write(next, 'stock.quant.package', id, { package_dest_id: null });
    } else if (p && (p.package_dest_id ?? null) !== (p.parent_package_id ?? null)) {
      next = write(next, 'stock.quant.package', id, { package_dest_id: p.parent_package_id ?? null });
    }
  }
  const move_ids = qs.map((q) => ({
    product_id: q.product_id, qty: q.quantity, quantity: q.quantity,
    lot_id: q.lot_id || null, lot_name: q.lot_id ? (read(next, 'stock.lot', q.lot_id)?.name ?? '') : '',
    package_id: q.package_id, result_package_id: q.package_id, ...(q.owner_id ? { owner_id: q.owner_id } : {}),
  }));
  const created = create(next, 'stock.picking', {
    company_id: company, picking_type: 'internal', location_id: srcLocId, location_dest_id: dest.id,
    origin: `Move ${pkg.name}`, state: 'ready', move_ids,
  });
  const picking = read(created.db, 'stock.picking', created.id);
  const { db: moved } = validatePickingFn(created.db, picking, { apply: (d, p) => transferQuants(d, p) });
  return reserveArrivalsFn(moved, company, arrivedWithFn(picking, move_ids));
}

/** Resolve { outerName, innerName } for print/slip grouping, isolated by `package_history_ids` on done transfers. */
export function resolvePrintPackageNames(db, picking, line) {
  const pkgId = line.result_package_id ?? null;
  if (!pkgId) return { outerName: '', innerName: '' };
  if (picking.state === 'done' && (picking.package_history_ids ?? []).length > 0) {
    const byId = new Map(picking.package_history_ids.map((h) => [h.package_id, h]));
    const row = byId.get(pkgId);
    if (row) {
      // package_name is the full name before the transfer: a package taken out of its container is printed alone.
      const inside = row.outermost_id && row.outermost_id !== pkgId;
      return inside
        ? { outerName: ownName(byId.get(row.outermost_id) ?? row), innerName: ownName(row) }
        : { outerName: ownName(row), innerName: '' };
    }
  }
  const outerId = picking.state === 'done'
    ? outermostAncestorId(db, pkgId, 'parent_package_id')
    : (outermostAncestorId(db, pkgId, 'package_dest_id') || pkgId);
  const outerPkg = read(db, 'stock.quant.package', outerId);
  const innerPkg = outerId !== pkgId ? read(db, 'stock.quant.package', pkgId) : null;
  return { outerName: outerPkg?.name ?? '', innerName: innerPkg?.name ?? '' };
}
