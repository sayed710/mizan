import { read } from '../orm.js';

const EPS = 1e-8;
const roundQty = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
const INDEX_CACHE = new WeakMap();

/** Return raw index maps for packages, quants, types, products, and lots, cached per immutable db array set. */
export function getPackageIndex(db) {
  const pkgs = db?.records?.['stock.quant.package'] ?? [];
  const quants = db?.records?.['stock.quant'] ?? [];
  const types = db?.records?.['stock.package.type'] ?? [];
  const products = db?.records?.product ?? [];
  const lots = db?.records?.['stock.lot'] ?? [];
  const cached = INDEX_CACHE.get(pkgs);
  if (cached && cached.quants === quants && cached.types === types && cached.products === products && cached.lots === lots) {
    return cached;
  }
  const byId = new Map();
  const childrenByParent = new Map();
  for (const p of pkgs) {
    byId.set(p.id, p);
    if (p.parent_package_id) {
      let arr = childrenByParent.get(p.parent_package_id);
      if (!arr) { arr = []; childrenByParent.set(p.parent_package_id, arr); }
      arr.push(p);
    }
  }
  const activeQuantsByPkg = new Map();
  for (const q of quants) {
    if (!q.package_id || (Number(q.quantity) || 0) <= EPS) continue;
    let arr = activeQuantsByPkg.get(q.package_id);
    if (!arr) { arr = []; activeQuantsByPkg.set(q.package_id, arr); }
    arr.push(q);
  }
  const toMap = (rows) => new Map(rows.map((r) => [r.id, r]));
  const idx = {
    pkgs, quants, types, products, lots,
    byId, childrenByParent, activeQuantsByPkg,
    typeById: toMap(types), productById: toMap(products), lotById: toMap(lots),
    subtreeIdsMemo: new Map(), subtreeQuantsMemo: new Map(), completeNameMemo: new Map(),
    weightMemo: new Map(), volumeMemo: new Map(),
  };
  if (db?.records?.['stock.quant.package']) INDEX_CACHE.set(pkgs, idx);
  return idx;
}

/** Direct child packages whose parent_package_id equals `pkgId`. */
export function packageDirectChildren(db, pkgId, idx = getPackageIndex(db)) {
  return pkgId ? (idx.childrenByParent.get(pkgId) ?? []) : [];
}

/** True when `pkgId` currently contains at least one child package. */
export const isContainerPackage = (db, pkgId, idx = getPackageIndex(db)) => packageDirectChildren(db, pkgId, idx).length > 0;

/** Ordered list `[pkgId, ...descendants]` traversing `parent_package_id`, safe against cycles. */
export function packageSubtreeIds(db, pkgId, idx = getPackageIndex(db)) {
  if (!pkgId) return [];
  const memo = idx.subtreeIdsMemo.get(pkgId);
  if (memo) return memo;
  const seen = new Set([pkgId]);
  const order = [pkgId];
  for (let i = 0; i < order.length; i += 1) {
    for (const c of idx.childrenByParent.get(order[i]) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      order.push(c.id);
    }
  }
  idx.subtreeIdsMemo.set(pkgId, order);
  return order;
}

/** All active (qty > 0) quants inside `packageId` and all descendant packages. */
export function packageSubtreeQuants(db, pkgId, idx = getPackageIndex(db)) {
  if (!pkgId) return [];
  const memo = idx.subtreeQuantsMemo.get(pkgId);
  if (memo) return memo;
  const out = [];
  for (const id of packageSubtreeIds(db, pkgId, idx)) {
    const qs = idx.activeQuantsByPkg.get(id);
    if (qs) out.push(...qs);
  }
  idx.subtreeQuantsMemo.set(pkgId, out);
  return out;
}

/** Hierarchy display name e.g. `PACK8 > PACK6`, cycle-safe on damaged data. */
export function packageCompleteName(db, pkg, idx = getPackageIndex(db)) {
  if (!pkg) return '';
  if (pkg.id && idx.completeNameMemo.has(pkg.id)) return idx.completeNameMemo.get(pkg.id);
  const parts = [];
  const seen = new Set();
  let cur = pkg;
  while (cur && !seen.has(cur.id)) {
    if (cur.id) seen.add(cur.id);
    parts.unshift(cur.name || `#${cur.id}`);
    cur = cur.parent_package_id ? idx.byId.get(cur.parent_package_id) : null;
  }
  const full = parts.join(' > ');
  if (pkg.id) idx.completeNameMemo.set(pkg.id, full);
  return full;
}

/** Empty iff no active quants anywhere in subtree, no child packages, and no legacy content. */
export function isEmptyPackageTree(db, pkg, idx = getPackageIndex(db)) {
  if (!pkg?.id) return false;
  return !packageSubtreeQuants(db, pkg.id, idx).length
    && !packageDirectChildren(db, pkg.id, idx).length
    && !(pkg.content ?? []).some((l) => l.product_id);
}

/** Distinct non-null locations holding stock in `pkgId` subtree. */
export function packageLocationId(db, pkg, idx = getPackageIndex(db)) {
  const qs = packageSubtreeQuants(db, pkg?.id, idx);
  return qs.length ? (qs[0].location_id ?? null) : null;
}

/** Owning company of a package from its subtree quants, type, or stored field. */
export function packageCompanyId(db, pkg, idx = getPackageIndex(db)) {
  const qs = packageSubtreeQuants(db, pkg?.id, idx);
  if (qs.length) return qs[0].company_id ?? pkg?.company_id ?? 1;
  if (pkg?.package_type_id) {
    const ptype = idx.typeById.get(pkg.package_type_id);
    if (ptype) return ptype.company_id ?? pkg?.company_id ?? 1;
  }
  return pkg?.company_id ?? 1;
}

/** Merged [{ product_id, qty }] across `packageId` and all nested packages. */
export function packageContentsTree(db, packageId) {
  const idx = getPackageIndex(db);
  const pkg = idx.byId.get(packageId) ?? read(db, 'stock.quant.package', packageId);
  if (!pkg) throw new Error(`Package ${packageId} not found`);
  const qs = packageSubtreeQuants(db, packageId, idx);
  const totals = new Map();
  if (qs.length) {
    for (const q of qs) {
      if (!q.product_id) continue;
      totals.set(q.product_id, roundQty((totals.get(q.product_id) || 0) + (Number(q.quantity) || 0)));
    }
  } else {
    for (const line of pkg.content || []) {
      if (!line.product_id) continue;
      totals.set(line.product_id, roundQty((totals.get(line.product_id) || 0) + (Number(line.qty) || 0)));
    }
  }
  return Array.from(totals, ([product_id, qty]) => ({ product_id, qty }));
}

/** Detailed contents rows (with source `package_id`) for package Contents tab. */
export function packageQuantLinesTree(db, pkg) {
  const idx = getPackageIndex(db);
  return packageSubtreeQuants(db, pkg?.id, idx).map((q) => ({
    package_id: q.package_id,
    product_id: q.product_id,
    lot_id: q.lot_id || null,
    quantity: roundQty(q.quantity),
  }));
}

/** Human summary of package subtree contents for list view column. */
export function packageContentDescriptionTree(db, pkg) {
  const idx = getPackageIndex(db);
  const qs = packageSubtreeQuants(db, pkg?.id, idx);
  if (qs.length) {
    return qs.map((q) => {
      const prod = idx.productById.get(q.product_id)?.name ?? `#${q.product_id}`;
      const lot = q.lot_id ? idx.lotById.get(q.lot_id)?.name : null;
      return `${prod}${lot ? ` [${lot}]` : ''} (${roundQty(q.quantity)})`;
    }).join(', ');
  }
  if (pkg?.content?.length) {
    return pkg.content
      .filter((l) => l.product_id)
      .map((l) => `${idx.productById.get(l.product_id)?.name ?? `#${l.product_id}`} (${roundQty(l.qty)})`)
      .join(', ');
  }
  return '';
}

/** Total weight: own type base_weight + all inner types' base_weight + all contained products. */
export function packageWeightTree(db, pkg, idx = getPackageIndex(db)) {
  if (!pkg?.id) return 0;
  if (idx.weightMemo.has(pkg.id)) return idx.weightMemo.get(pkg.id);
  const ids = packageSubtreeIds(db, pkg.id, idx);
  const qs = packageSubtreeQuants(db, pkg.id, idx);
  if (!qs.length && ids.length === 1 && !pkg.package_type_id && Number(pkg.weight) > 0) {
    const legacy = roundQty(pkg.weight);
    idx.weightMemo.set(pkg.id, legacy);
    return legacy;
  }
  let total = 0;
  for (const id of ids) {
    const p = id === pkg.id ? pkg : idx.byId.get(id);
    const pt = p?.package_type_id ? idx.typeById.get(p.package_type_id) : null;
    total += Number(pt?.base_weight) || 0;
  }
  for (const q of qs) {
    const pw = Number(idx.productById.get(q.product_id)?.weight) || 0;
    total += (Number(q.quantity) || 0) * pw;
  }
  const w = roundQty(total);
  idx.weightMemo.set(pkg.id, w);
  return w;
}

/** Computed volume (m3): type L*W*H/1e6 if all positive, else inner volumes + loose product volumes. */
export function packageVolumeTree(db, pkg, idx = getPackageIndex(db), stack = new Set()) {
  if (!pkg?.id) return 0;
  if (idx.volumeMemo.has(pkg.id)) return idx.volumeMemo.get(pkg.id);
  if (stack.has(pkg.id)) return 0;
  const pt = pkg.package_type_id ? idx.typeById.get(pkg.package_type_id) : null;
  const L = Number(pt?.packaging_length) || 0;
  const W = Number(pt?.width) || 0;
  const H = Number(pt?.height) || 0;
  let vol = 0;
  if (L > 0 && W > 0 && H > 0) {
    vol = (L * W * H) / 1e6;
  } else {
    const nextStack = new Set(stack).add(pkg.id);
    for (const child of packageDirectChildren(db, pkg.id, idx)) {
      vol += packageVolumeTree(db, child, idx, nextStack);
    }
    for (const q of idx.activeQuantsByPkg.get(pkg.id) ?? []) {
      const pv = Number(idx.productById.get(q.product_id)?.volume) || 0;
      vol += (Number(q.quantity) || 0) * pv;
    }
  }
  const out = roundQty(vol);
  idx.volumeMemo.set(pkg.id, out);
  return out;
}

/** Over-weight warning using total subtree weight vs package type max_weight. */
export function packageWeightWarningTree(db, pkg) {
  const idx = getPackageIndex(db);
  const ptype = pkg?.package_type_id ? idx.typeById.get(pkg.package_type_id) : null;
  const max = Number(ptype?.max_weight) || 0;
  if (max <= 0) return '';
  const w = packageWeightTree(db, pkg, idx);
  return w > max + EPS ? `Overweight: ${w} kg exceeds max weight ${max} kg` : '';
}

/** Outermost ancestor following `field` ('parent_package_id' or 'package_dest_id'), cycle-safe. */
export function outermostAncestorId(db, pkgId, field = 'parent_package_id', allowed = null) {
  if (!pkgId) return null;
  const byId = getPackageIndex(db).byId;
  const seen = new Set([pkgId]);
  let cur = pkgId;
  while (cur) {
    const p = byId.get(cur);
    const up = p?.[field];
    if (!up || seen.has(up) || (allowed && !allowed.has(up))) break;
    seen.add(up);
    cur = up;
  }
  return cur;
}

/** Full chain `[pkgId, parent, ...outermost]` along `package_dest_id`, cycle-safe. */
export function plannedPackageChain(db, pkgId) {
  const byId = getPackageIndex(db).byId;
  const chain = [];
  const seen = new Set();
  let cur = pkgId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = byId.get(cur)?.package_dest_id ?? null;
  }
  return chain;
}

/** Outermost container following `parent_package_id` then `package_dest_id` as used in putaway/shipping. */
export function outermostPlannedPackageId(db, pkgId) {
  if (!pkgId) return null;
  const byId = getPackageIndex(db).byId;
  const seen = new Set([pkgId]);
  let cur = pkgId;
  while (cur) {
    const p = byId.get(cur);
    const up = p?.package_dest_id || p?.parent_package_id;
    if (!up || seen.has(up)) break;
    seen.add(up);
    cur = up;
  }
  return cur;
}

function collectLinkDescendants(byId, startId) {
  const all = new Set([startId]);
  const q = [startId];
  for (let i = 0; i < q.length; i += 1) {
    const cur = q[i];
    for (const p of byId.values()) {
      if ((p.parent_package_id === cur || p.package_dest_id === cur) && !all.has(p.id)) {
        all.add(p.id);
        q.push(p.id);
      }
    }
  }
  return all;
}

function rootTreeLocations(db, startId, byId, excluded) {
  const seen = new Set([startId]);
  let root = startId;
  while (root) {
    const p = byId.get(root);
    if (!p?.parent_package_id || seen.has(p.parent_package_id)) break;
    seen.add(p.parent_package_id);
    root = p.parent_package_id;
  }
  const treeSeen = new Set([root]);
  const queue = [root];
  for (let i = 0; i < queue.length; i += 1) {
    for (const p of byId.values()) {
      if (p.parent_package_id === queue[i] && !treeSeen.has(p.id)) {
        treeSeen.add(p.id);
        queue.push(p.id);
      }
    }
  }
  const locs = new Set();
  for (const q of db.records['stock.quant'] ?? []) {
    if ((Number(q.quantity) || 0) <= EPS || !q.package_id || !q.location_id) continue;
    if (treeSeen.has(q.package_id) && !excluded.has(q.package_id)) locs.add(q.location_id);
  }
  return locs;
}

/** Guard for stock.quant.package container links (parent_package_id and package_dest_id), works in write and applyDiff. */
export function packageTreeGuard(db, after) {
  const pkgs = db.records['stock.quant.package'] ?? [];
  const byId = new Map(pkgs.map((p) => [p.id, p]));
  byId.set(after.id, after);
  const company = after.company_id ?? 1;
  for (const field of ['parent_package_id', 'package_dest_id']) {
    const cid = after[field];
    if (!cid) continue;
    const container = byId.get(cid);
    if (!container) return 'The package does not exist';
    if ((container.company_id ?? 1) !== company) return 'Package must belong to the same company';
    if (cid === after.id) return 'A package cannot be placed inside one of its own contained packages';
    const descendants = collectLinkDescendants(byId, after.id);
    if (descendants.has(cid)) return 'A package cannot be placed inside one of its own contained packages';
  }
  if (after.parent_package_id) {
    const mySubtree = collectParentSubtree(byId, after.id);
    const myLocs = new Set();
    for (const q of db.records['stock.quant'] ?? []) {
      if ((Number(q.quantity) || 0) > EPS && mySubtree.has(q.package_id) && q.location_id) myLocs.add(q.location_id);
    }
    const containerLocs = rootTreeLocations(db, after.parent_package_id, byId, mySubtree);
    if (myLocs.size > 1) return `Package ${after.name || `#${after.id}`} cannot have stock in two locations at once`;
    if (myLocs.size === 1 && containerLocs.size > 0) {
      const [myLoc] = myLocs;
      if (containerLocs.size > 1 || !containerLocs.has(myLoc)) {
        return `Package ${after.name || `#${after.id}`} cannot be placed in a container with stock in another location`;
      }
    }
  }
  return null;
}

function collectParentSubtree(byId, startId) {
  const res = new Set([startId]);
  const q = [startId];
  for (let i = 0; i < q.length; i += 1) {
    for (const p of byId.values()) {
      if (p.parent_package_id === q[i] && !res.has(p.id)) { res.add(p.id); q.push(p.id); }
    }
  }
  return res;
}

/** Quant guard checking sibling container location consistency when applied via sync applyDiff. */
export function quantContainerGuard(db, q) {
  if (!q.package_id || (Number(q.quantity) || 0) <= EPS || !q.location_id) return null;
  const idx = getPackageIndex(db);
  const pkg = idx.byId.get(q.package_id);
  if (!pkg?.parent_package_id) return null;
  const locs = rootTreeLocations(db, pkg.parent_package_id, idx.byId, new Set());
  if (locs.size > 1 || (locs.size === 1 && !locs.has(q.location_id))) {
    return `Package ${pkg.name || `#${q.package_id}`} cannot have stock in a different location from its container`;
  }
  return null;
}
