import { getActiveCompany, read, write } from '../orm.js';
import { childLocationIds } from './location-strategy.js';
import { defaultStockLocationId } from './stock-location.js';
import {
  getPackageIndex, packageCompleteName, packageDirectChildren,
  packageSubtreeIds, plannedPackageChain,
} from './package-tree.js';

const EPS = 1e-8;
const roundQty = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
const lineQty = (l) => (l.quantity == null || l.quantity === '' ? (Number(l.qty) || 0) : (Number(l.quantity) || 0));

/** True when package type's package_use is explicitly 'reusable'. Missing defaults to 'disposable'. */
export function isReusablePackage(db, pkgId) {
  if (!pkgId) return false;
  const idx = getPackageIndex(db);
  const pkg = idx.byId.get(pkgId);
  const pt = pkg?.package_type_id ? idx.typeById.get(pkg.package_type_id) : null;
  return (pt?.package_use || 'disposable') === 'reusable';
}

/** Collect all package IDs reachable along `package_dest_id` from `moves`'s result_package_id values. */
export function plannedPackagesFromMoves(db, moves) {
  const res = new Set();
  for (const m of moves ?? []) {
    if (!m.result_package_id) continue;
    for (const id of plannedPackageChain(db, m.result_package_id)) res.add(id);
  }
  return [...res];
}

/** Package IDs associated with a transfer: history rows when validated with history, else planned packages. */
export function transferPackageIds(db, picking) {
  if (!picking) return [];
  if (picking.state === 'done' && (picking.package_history_ids ?? []).length > 0) {
    return [...new Set(picking.package_history_ids.map((h) => h.package_id).filter(Boolean))];
  }
  const planned = plannedPackagesFromMoves(db, picking.move_ids ?? []);
  if (picking.state !== 'done') return planned;
  const out = new Set(planned);
  for (const id of planned) {
    let cur = id;
    const seen = new Set([cur]);
    while (cur) {
      const up = getPackageIndex(db).byId.get(cur)?.parent_package_id;
      if (!up || seen.has(up)) break;
      seen.add(up);
      out.add(up);
      cur = up;
    }
  }
  return [...out];
}

function openTransfersUsedPackages(db, exceptPickingId = null) {
  const used = new Set();
  for (const p of db.records['stock.picking'] ?? []) {
    if (p.id === exceptPickingId || ['done', 'cancel'].includes(p.state)) continue;
    for (const id of plannedPackagesFromMoves(db, p.move_ids ?? [])) used.add(id);
  }
  return used;
}

/** Clear `package_dest_id` on any package in `scopeIds` no longer referenced by any open transfer. */
export function freeUnusedContainers(db, scopeIds) {
  if (!scopeIds?.size) return db;
  const used = openTransfersUsedPackages(db);
  let next = db;
  for (const id of scopeIds) {
    if (used.has(id)) continue;
    const pkg = read(next, 'stock.quant.package', id);
    if (pkg?.package_dest_id) next = write(next, 'stock.quant.package', id, { package_dest_id: null });
  }
  return next;
}

/** Clear planned `package_dest_id` links belonging only to `picking` (excluding any kept lines or other open transfers). */
export function clearTransferPlannedLinks(db, picking, keptMoveIds = []) {
  const beforeSet = new Set(plannedPackagesFromMoves(db, picking?.move_ids ?? []));
  if (!beforeSet.size) return db;
  const keptHere = new Set(plannedPackagesFromMoves(db, keptMoveIds));
  const usedElsewhere = openTransfersUsedPackages(db, picking.id);
  let next = db;
  for (const id of beforeSet) {
    if (keptHere.has(id) || usedElsewhere.has(id)) continue;
    const pkg = read(next, 'stock.quant.package', id);
    if (pkg?.package_dest_id) next = write(next, 'stock.quant.package', id, { package_dest_id: null });
  }
  return next;
}

function computeReservedContainers(db, picking, wholeSet) {
  const idx = getPackageIndex(db);
  const carried = new Set();
  for (const m of picking.move_ids ?? []) {
    if (m.result_package_id && !isReusablePackage(db, m.result_package_id) && (!wholeSet || wholeSet.has(m.result_package_id))) {
      carried.add(m.result_package_id);
    }
  }
  const nextDest = new Map();
  let changed = true;
  while (changed) {
    changed = false;
    const parents = new Set();
    for (const id of carried) {
      const parentId = idx.byId.get(id)?.parent_package_id;
      if (parentId && !carried.has(parentId)) parents.add(parentId);
    }
    for (const pid of parents) {
      if (isReusablePackage(db, pid)) continue;
      const children = packageDirectChildren(db, pid, idx);
      const loose = idx.activeQuantsByPkg.get(pid) ?? [];
      if (loose.length > 0 && (!wholeSet || !wholeSet.has(pid))) continue;
      if (children.length > 0 && children.every((c) => carried.has(c.id))) {
        for (const c of children) nextDest.set(c.id, pid);
        carried.add(pid);
        changed = true;
      }
    }
  }
  return { idx, nextDest };
}

/** Apply container `package_dest_id` level by level when all packages of a container are taken whole and disposable. */
export function applyPackageReservation(db, pickingId, beforeMoves, wholeSet) {
  const picking = read(db, 'stock.picking', pickingId);
  if (!picking) return db;
  const beforePlanned = plannedPackagesFromMoves(db, beforeMoves);
  const usedElsewhere = openTransfersUsedPackages(db, pickingId);
  const { idx, nextDest } = computeReservedContainers(db, picking, wholeSet);
  const stillPlanned = new Set(plannedPackagesFromMoves(db, picking.move_ids ?? []));
  // A container put around packages by hand stays: only the links a reservation made (to the container they are in) follow it.
  const byHand = (pkg) => Boolean(pkg?.package_dest_id) && stillPlanned.has(pkg.id) && pkg.package_dest_id !== pkg.parent_package_id;
  const released = [...beforePlanned].filter((id) => {
    const pkg = idx.byId.get(id);
    return pkg?.package_dest_id && !nextDest.has(id) && !usedElsewhere.has(id) && !byHand(pkg);
  }).map((id) => [id, null]);
  const placedInto = [...nextDest.entries()].filter(([id, destId]) => {
    const pkg = idx.byId.get(id);
    return pkg?.package_dest_id !== destId && !byHand(pkg);
  });
  return [...released, ...placedInto].reduce((next, [id, destId]) => write(next, 'stock.quant.package', id, { package_dest_id: destId }), db);
}

function collectContainerDests(picking, movedLines, movedPkgIds, idx) {
  const pkgDests = new Map();
  for (const l of movedLines) {
    if (!l.result_package_id) continue;
    const dest = l.location_dest_id ?? picking.location_dest_id ?? null;
    let s = pkgDests.get(l.result_package_id);
    if (!s) { s = new Set(); pkgDests.set(l.result_package_id, s); }
    if (dest) s.add(dest);
  }
  const contChildren = new Map();
  let frontier = [...movedPkgIds];
  const seen = new Set(frontier);
  while (frontier.length) {
    const nextFrontier = [];
    for (const id of frontier) {
      const destId = idx.byId.get(id)?.package_dest_id;
      if (!destId) continue;
      if (!contChildren.has(destId)) contChildren.set(destId, []);
      contChildren.get(destId).push(id);
      if (!pkgDests.has(destId)) pkgDests.set(destId, new Set());
      for (const l of pkgDests.get(id) ?? []) pkgDests.get(destId).add(l);
      if (!seen.has(destId)) { seen.add(destId); nextFrontier.push(destId); }
    }
    frontier = nextFrontier;
  }
  return { pkgDests, contChildren };
}

/** Validate container location consistency BEFORE writing any stock or package changes during validatePicking. */
export function validatePackagesBeforeMove(db, picking, movedLines) {
  const movedPkgIds = new Set(movedLines.map((l) => l.result_package_id).filter(Boolean));
  if (!movedPkgIds.size) return;
  const idx = getPackageIndex(db);
  const locName = (id) => (id ? (read(db, 'stock.location', id)?.name ?? `#${id}`) : '');
  const { pkgDests, contChildren } = collectContainerDests(picking, movedLines, movedPkgIds, idx);
  for (const [contId, childIds] of contChildren.entries()) {
    const locs = pkgDests.get(contId) ?? new Set();
    const contName = idx.byId.get(contId)?.name ?? `#${contId}`;
    if (locs.size > 1) {
      const names = childIds.map((id) => idx.byId.get(id)?.name ?? `#${id}`).join(', ');
      throw new Error(`Packages ${names} are moved to different locations while being in the same container ${contName}.`);
    }
    if (locs.size === 1) {
      const [targetLoc] = locs;
      for (const existingSubId of packageSubtreeIds(db, contId, idx)) {
        if (existingSubId === contId || movedPkgIds.has(existingSubId) || contChildren.has(existingSubId)) continue;
        for (const q of idx.activeQuantsByPkg.get(existingSubId) ?? []) {
          if (q.location_id && q.location_id !== targetLoc) {
            throw new Error(`Can't move a container having packages in another location (${locName(q.location_id)}) to a different location (${locName(targetLoc)}).`);
          }
        }
      }
    }
  }
}

function buildHistoryRows(db, picking, doneLines, idx, origDest, seen) {
  const srcByPkg = new Map();
  const dstByPkg = new Map();
  for (const l of doneLines) {
    if (!l.result_package_id) continue;
    if (!srcByPkg.has(l.result_package_id)) srcByPkg.set(l.result_package_id, l.location_id ?? picking.location_id ?? null);
    if (!dstByPkg.has(l.result_package_id)) dstByPkg.set(l.result_package_id, l.location_dest_id ?? picking.location_dest_id ?? null);
  }
  const outerOf = (id) => {
    let cur = id;
    const vis = new Set([cur]);
    while (origDest.get(cur) && !vis.has(origDest.get(cur))) { cur = origDest.get(cur); vis.add(cur); }
    return cur;
  };
  return [...seen].map((id) => {
    const pkg = idx.byId.get(id);
    const origParent = pkg?.parent_package_id ? idx.byId.get(pkg.parent_package_id) : null;
    const destParentId = origDest.get(id) ?? null;
    const destParent = destParentId ? idx.byId.get(destParentId) : null;
    return {
      package_id: id,
      package_name: packageCompleteName(db, pkg, idx),
      location_id: srcByPkg.get(id) ?? picking.location_id ?? null,
      parent_orig_name: origParent?.name ?? '',
      location_dest_id: dstByPkg.get(id) ?? picking.location_dest_id ?? null,
      parent_dest_name: destParent?.name ?? '',
      outermost_id: outerOf(id),
    };
  });
}

/** Snapshot planned destinations and history rows BEFORE validatePicking moves stock and updates packages. */
export function prepareValidationPackageData(db, picking, doneLines) {
  const idx = getPackageIndex(db);
  const preScope = new Set(plannedPackagesFromMoves(db, picking.move_ids ?? []));
  const origDest = new Map();
  const levels = [];
  let level = [...new Set(doneLines.map((l) => l.result_package_id).filter(Boolean))];
  const seen = new Set(level);
  while (level.length) {
    levels.push(level);
    const nextLevel = [];
    for (const id of level) {
      const destId = idx.byId.get(id)?.package_dest_id ?? null;
      origDest.set(id, destId);
      if (destId && !seen.has(destId)) { seen.add(destId); nextLevel.push(destId); }
    }
    level = nextLevel;
  }
  const historyRows = buildHistoryRows(db, picking, doneLines, idx, origDest, seen);
  return { levels, origDest, preScope, movedAndContainers: seen, historyRows };
}

/** Update parent_package_id and clear package_dest_id level by level after goods move; free stale unmoved links. */
export function applyPackageValidationUpdates(db, prep, pickingId) {
  let next = db;
  for (const level of prep.levels) {
    for (const id of level) {
      const nextParent = prep.origDest.get(id) ?? null;
      const cur = read(next, 'stock.quant.package', id);
      if (cur && ((cur.parent_package_id ?? null) !== nextParent || cur.package_dest_id != null)) {
        next = write(next, 'stock.quant.package', id, { parent_package_id: nextParent, package_dest_id: null });
      }
    }
  }
  const used = openTransfersUsedPackages(next, pickingId);
  for (const id of prep.preScope) {
    if (prep.movedAndContainers.has(id) || used.has(id)) continue;
    const cur = read(next, 'stock.quant.package', id);
    if (cur?.package_dest_id) next = write(next, 'stock.quant.package', id, { package_dest_id: null });
  }
  return next;
}

function pickingPackageTree(db, picking, pkgIds, idx) {
  const parentOf = new Map();
  const childrenOf = new Map();
  const roots = new Set();
  const link = (child, parent) => {
    if (!parentOf.has(child)) {
      parentOf.set(child, parent);
      if (!childrenOf.has(parent)) childrenOf.set(parent, []);
      childrenOf.get(parent).push(child);
    }
  };
  if (picking.state === 'done' && (picking.package_history_ids ?? []).length > 0) {
    const byName = new Map(picking.package_history_ids.map((h) => [
      h.package_name?.split(' > ').pop() ?? idx.byId.get(h.package_id)?.name,
      h.package_id,
    ]));
    for (const h of picking.package_history_ids) {
      const pId = h.parent_dest_name ? (byName.get(h.parent_dest_name) ?? (h.outermost_id !== h.package_id ? h.outermost_id : null)) : null;
      if (pId) link(h.package_id, pId);
      else roots.add(h.package_id);
    }
    return { childrenOf, roots };
  }
  for (const pkgId of pkgIds) {
    const chain = picking.state === 'done' ? [pkgId] : plannedPackageChain(db, pkgId);
    for (let i = 0; i < chain.length - 1; i += 1) link(chain[i], chain[i + 1]);
    roots.add(chain[chain.length - 1]);
  }
  return { childrenOf, roots };
}

/** Shipping weight (or volume when `metric === 'volume'`) using outermost packages & overrides at any depth. */
export function pickingShippingMetric(db, picking, metric = 'weight') {
  if (!picking) return 0;
  const moves = picking.move_ids ?? [];
  const idx = getPackageIndex(db);
  const direct = new Map();
  let loose = 0;
  for (const m of moves) {
    if (!m.product_id) continue;
    const val = lineQty(m) * (Number(idx.productById.get(m.product_id)?.[metric]) || 0);
    if (m.result_package_id) direct.set(m.result_package_id, (direct.get(m.result_package_id) ?? 0) + val);
    else loose += val;
  }
  const { childrenOf, roots } = pickingPackageTree(db, picking, direct.keys(), idx);
  const evalNode = (id, seen = new Set()) => {
    if (seen.has(id)) return 0;
    const pkg = idx.byId.get(id);
    const over = metric === 'weight' ? pkg?.shipping_weight : pkg?.shipping_volume;
    if (over != null && over !== '') return Number(over) || 0;
    const pt = pkg?.package_type_id ? idx.typeById.get(pkg.package_type_id) : null;
    if (metric === 'volume') {
      const L = Number(pt?.packaging_length) || 0, W = Number(pt?.width) || 0, H = Number(pt?.height) || 0;
      if (L > 0 && W > 0 && H > 0) return (L * W * H) / 1e6;
    }
    const nextSeen = new Set(seen).add(id);
    let total = metric === 'weight' ? (Number(pt?.base_weight) || 0) : 0;
    for (const ch of childrenOf.get(id) ?? []) total += evalNode(ch, nextSeen);
    const quants = picking.state !== 'done' ? (idx.activeQuantsByPkg.get(id) ?? []) : [];
    if (quants.length > 0) {
      for (const q of quants) total += (Number(q.quantity) || 0) * (Number(idx.productById.get(q.product_id)?.[metric]) || 0);
      for (const m of moves) if (m.result_package_id === id && m.package_id !== id) total += lineQty(m) * (Number(idx.productById.get(m.product_id)?.[metric]) || 0);
    } else total += direct.get(id) ?? 0;
    return total;
  };
  let packed = 0;
  for (const r of roots) packed += evalNode(r);
  return roundQty(loose + packed);
}

/** Remove one planned package (and its links to/from containers) from an open transfer. */
export function removeFromPackage(db, picking, packageId) {
  const company = picking.company_id ?? 1;
  const active = getActiveCompany();
  if (active && active !== company) throw new Error('Transfer is not accessible in this company');
  if (['done', 'cancel'].includes(picking.state)) throw new Error('Cannot pack a done or cancelled transfer');
  if (!packageId) throw new Error('Select a package to remove');
  const scopeIds = new Set(plannedPackagesFromMoves(db, picking.move_ids ?? []));
  if (!scopeIds.has(packageId)) throw new Error('Select a package of this transfer');
  const usedElsewhere = openTransfersUsedPackages(db, picking.id);
  const moves = picking.move_ids ?? [];
  const places = childLocationIds(db, picking.location_id ?? defaultStockLocationId(db, company));
  const taken = new Map();
  for (const l of moves) if (l.package_id) taken.set(l.package_id, (taken.get(l.package_id) ?? 0) + lineQty(l));
  const whole = new Set([...taken].filter(([id, qty]) => {
    const total = (db.records['stock.quant'] ?? [])
      .filter((q) => q.package_id === id && places.has(q.location_id) && (q.company_id ?? 1) === company && (Number(q.quantity) || 0) > EPS)
      .reduce((s, q) => s + Number(q.quantity), 0);
    return total > EPS && Math.abs(qty - total) <= EPS;
  }).map(([id]) => id));
  const nextMoves = [];
  for (const l of moves) {
    if (l.result_package_id !== packageId) { nextMoves.push(l); continue; }
    if (l.package_id && whole.has(l.package_id) && !(Number(l.qty) > 0)) continue;
    nextMoves.push({ ...l, result_package_id: null });
  }
  let next = write(db, 'stock.picking', picking.id, { move_ids: nextMoves });
  for (const id of scopeIds) {
    const dest = read(next, 'stock.quant.package', id)?.package_dest_id;
    if (dest && (id === packageId || dest === packageId) && !usedElsewhere.has(id)) next = write(next, 'stock.quant.package', id, { package_dest_id: null });
  }
  return freeUnusedContainers(next, scopeIds);
}
