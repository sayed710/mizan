// Pure putaway placing engine (Odoo stock.putaway.rule & stock.storage.category placement).
import { getActiveCompany, read } from '../orm.js';

const EPS = 1e-8;
const OPEN_STATES = new Set(['draft', 'waiting', 'ready']);
const ALLOWED_RULE_USAGES = new Set(['internal', 'view', 'transit']);

/** Effective destination location of a transfer line, falling back to the transfer's destination. */
export function lineDestination(picking, line) {
  return line?.location_dest_id || picking?.location_dest_id || null;
}

/** Whether `locId` equals `rootId` or is a descendant of `rootId` via `parent_id`. */
export function isLocationDescendantOrSelf(db, locId, rootId) {
  if (!locId || !rootId) return false;
  let cur = locId;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    if (cur === rootId) return true;
    seen.add(cur);
    cur = read(db, 'stock.location', cur)?.parent_id ?? null;
  }
  return false;
}

function categoryChain(db, categId) {
  const out = [];
  let cur = categId ?? null;
  while (cur && !out.includes(cur)) {
    out.push(cur);
    cur = read(db, 'product.category', cur)?.parent_id ?? null;
  }
  return out;
}

function locationPath(db, loc) {
  const parts = [];
  let cur = loc;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.name) parts.unshift(cur.name);
    cur = cur.parent_id ? read(db, 'stock.location', cur.parent_id) : null;
  }
  return parts.join('/');
}

const packageTypeOf = (db, pkgId) => (pkgId ? read(db, 'stock.quant.package', pkgId)?.package_type_id ?? null : null);
const productWeight = (db, prodId) => Number(read(db, 'product', prodId)?.weight) || 0;

function matchingRules(db, company, destId, product, packageTypeId) {
  const chain = categoryChain(db, product?.categ_id);
  const scored = [];
  for (const r of db.records['stock.putaway.rule'] ?? []) {
    if (r.active === false || (r.company_id ?? 1) !== company) continue;
    if (!isLocationDescendantOrSelf(db, destId, r.location_in_id)) continue;
    const hasPkg = (r.package_type_ids ?? []).length > 0;
    if (hasPkg && (!packageTypeId || !r.package_type_ids.includes(packageTypeId))) continue;
    if (r.product_id && r.product_id !== product?.id) continue;
    if (!r.product_id && r.category_id && !chain.includes(r.category_id)) continue;
    const kindRank = r.product_id ? 0 : r.category_id ? 1 : 2;
    const depth = r.category_id ? chain.indexOf(r.category_id) : 0;
    scored.push({ r, key: [hasPkg ? 0 : 1, kindRank, depth, r.sequence ?? 10, r.id] });
  }
  scored.sort((a, b) => a.key.reduce((d, v, i) => d || (v - b.key[i]), 0));
  return scored.map((s) => s.r);
}

const addUsage = (map, key, val) => map.set(key, (map.get(key) ?? 0) + val);

function addPkgUsage(map, ptypeId, pkgId) {
  if (!ptypeId || !pkgId) return;
  if (!map.has(ptypeId)) map.set(ptypeId, new Set());
  map.get(ptypeId).add(pkgId);
}

function recordMoveIncoming(db, state, m, pkgId, pkgTypeId) {
  const qty = Number(m.qty) || 0;
  state.hasIncoming = true;
  state.incomingWeight += qty * productWeight(db, m.product_id);
  state.products.add(m.product_id);
  addUsage(state.inQtyByProduct, m.product_id, qty);
  addPkgUsage(state.inPkgIdsByType, pkgTypeId, pkgId);
}

function locationState(db, company, locId, placedHere, skipPickingId, skipIndices) {
  const state = {
    hasQuants: false, hasIncoming: false, weightThere: 0, incomingWeight: 0, outgoingWeight: 0,
    products: new Set(), qtyByProduct: new Map(), inQtyByProduct: new Map(),
    pkgIdsByType: new Map(), inPkgIdsByType: new Map(),
  };
  for (const q of db.records['stock.quant'] ?? []) {
    const qty = Number(q.quantity) || 0;
    if ((q.company_id ?? 1) !== company || q.location_id !== locId || qty <= EPS) continue;
    state.hasQuants = true;
    state.weightThere += qty * productWeight(db, q.product_id);
    state.products.add(q.product_id);
    addUsage(state.qtyByProduct, q.product_id, qty);
    addPkgUsage(state.pkgIdsByType, packageTypeOf(db, q.package_id), q.package_id);
  }
  for (const p of db.records['stock.picking'] ?? []) {
    if ((p.company_id ?? 1) !== company || !OPEN_STATES.has(p.state)) continue;
    if (p.location_id === locId && ['waiting', 'ready'].includes(p.state)) {
      for (const m of p.move_ids ?? []) state.outgoingWeight += (Number(m.qty) || 0) * productWeight(db, m.product_id);
    }
    (p.move_ids ?? []).forEach((m, idx) => {
      if (p.id === skipPickingId && (skipIndices.has(idx) || !m.location_dest_id)) return;
      if (!m.product_id || lineDestination(p, m) !== locId) return;
      const pkgId = m.result_package_id || m.package_id || null;
      recordMoveIncoming(db, state, m, pkgId, packageTypeOf(db, pkgId));
    });
  }
  for (const item of placedHere) recordMoveIncoming(db, state, item, item.pkgId, item.pkgTypeId);
  return state;
}

function canAcceptGroup(db, loc, lines, pkgId, pkgTypeId, state) {
  const cat = loc?.storage_category_id ? read(db, 'stock.storage.category', loc.storage_category_id) : null;
  if (!cat) return true;
  const lineProds = new Set(lines.map((l) => l.product_id));
  const allow = cat.allow_new_product || 'mixed';
  if (allow === 'empty' && (state.hasQuants || state.hasIncoming)) return false;
  if (allow === 'same' && (lineProds.size > 1 || [...state.products].some((pid) => pid !== [...lineProds][0]))) return false;
  const addWeight = lines.reduce((s, l) => s + (Number(l.qty) || 0) * productWeight(db, l.product_id), 0);
  if (state.weightThere + state.incomingWeight - state.outgoingWeight + addWeight > (Number(cat.max_weight) || 0) + EPS) return false;
  const addByProd = new Map();
  for (const l of lines) addUsage(addByProd, l.product_id, Number(l.qty) || 0);
  for (const [pid, addQty] of addByProd) {
    const cap = (cat.product_capacity_ids ?? []).find((c) => c.product_id === pid);
    if (cap && (state.qtyByProduct.get(pid) ?? 0) + (state.inQtyByProduct.get(pid) ?? 0) + addQty > (Number(cap.quantity) || 0) + EPS) return false;
  }
  if (pkgId && pkgTypeId) {
    const cap = (cat.package_capacity_ids ?? []).find((c) => c.package_type_id === pkgTypeId);
    const held = new Set([...(state.pkgIdsByType.get(pkgTypeId) ?? []), ...(state.inPkgIdsByType.get(pkgTypeId) ?? [])]);
    if (cap && !held.has(pkgId) && held.size + 1 > (Number(cap.quantity) || 0)) return false;
  }
  return true;
}

function lastUsedCandidate(db, company, destId, storeToId, prodId) {
  const done = (db.records['stock.picking'] ?? [])
    .filter((p) => p.state === 'done' && (p.company_id ?? 1) === company)
    .sort((a, b) => String(b.date_done || b.scheduled_date || '').localeCompare(String(a.date_done || a.scheduled_date || '')) || (b.id - a.id));
  for (const p of done) {
    for (const m of [...(p.move_ids ?? [])].reverse()) {
      if (m.product_id !== prodId) continue;
      const dest = lineDestination(p, m);
      if (dest && isLocationDescendantOrSelf(db, dest, storeToId) && isLocationDescendantOrSelf(db, dest, destId)) return dest;
    }
  }
  return null;
}

function closestCandidates(db, company, destId, rule, lines, pkgTypeId, placedMap, picking, skipIndices) {
  const prodIds = new Set(lines.map((l) => l.product_id));
  return (db.records['stock.location'] ?? [])
    .filter((l) => l.active !== false && (l.company_id ?? 1) === company && l.usage === 'internal'
      && l.id !== rule.location_out_id && l.storage_category_id === rule.storage_category_id
      && isLocationDescendantOrSelf(db, l.id, rule.location_out_id) && isLocationDescendantOrSelf(db, l.id, destId))
    .map((l) => {
      const st = locationState(db, company, l.id, placedMap.get(l.id) ?? [], picking.id, skipIndices);
      const hasPkgType = Boolean(pkgTypeId && (st.pkgIdsByType.get(pkgTypeId)?.size || st.inPkgIdsByType.get(pkgTypeId)?.size));
      const preferred = [...prodIds].some((pid) => st.products.has(pid)) || hasPkgType ? 0 : 1;
      return { loc: l, st, preferred, path: locationPath(db, l) };
    })
    .sort((a, b) => a.preferred - b.preferred || a.path.localeCompare(b.path) || (a.loc.id - b.loc.id));
}

function pickFromRule(db, company, destId, rule, lines, pkgId, pkgTypeId, placedMap, picking, skipIndices) {
  const tryIds = (ids) => ids.find((id) => {
    const loc = id ? read(db, 'stock.location', id) : null;
    if (!loc || loc.active === false || (loc.company_id ?? 1) !== company || !isLocationDescendantOrSelf(db, id, destId)) return false;
    return canAcceptGroup(db, loc, lines, pkgId, pkgTypeId, locationState(db, company, id, placedMap.get(id) ?? [], picking.id, skipIndices));
  }) ?? null;
  if (rule.sublocation === 'closest_location') {
    const cands = closestCandidates(db, company, destId, rule, lines, pkgTypeId, placedMap, picking, skipIndices);
    return cands.find((c) => canAcceptGroup(db, c.loc, lines, pkgId, pkgTypeId, c.st))?.loc.id ?? null;
  }
  if (rule.sublocation === 'last_used') {
    const last = lastUsedCandidate(db, company, destId, rule.location_out_id, lines[0].product_id);
    return tryIds(last && last !== rule.location_out_id ? [last, rule.location_out_id] : [rule.location_out_id]);
  }
  return tryIds([rule.location_out_id]);
}

function placeSingleGroup(db, company, destId, lines, pkgId, pkgTypeId, placedMap, picking, skipIndices) {
  const prod = read(db, 'product', lines[0].product_id);
  for (const rule of matchingRules(db, company, destId, prod, pkgTypeId)) {
    const chosen = pickFromRule(db, company, destId, rule, lines, pkgId, pkgTypeId, placedMap, picking, skipIndices);
    if (chosen) return chosen;
  }
  return null;
}

function commitPlaced(placedMap, locId, lines, pkgId, pkgTypeId) {
  if (!placedMap.has(locId)) placedMap.set(locId, []);
  const bucket = placedMap.get(locId);
  for (const l of lines) bucket.push({ product_id: l.product_id, qty: Number(l.qty) || 0, pkgId, pkgTypeId });
}

function chooseGroupDest(db, company, destId, groupLines, pkgId, placedMap, picking, targetSet) {
  const pkgTypeId = packageTypeOf(db, pkgId);
  const hasPkgRule = Boolean(pkgId && pkgTypeId && matchingRules(db, company, destId, read(db, 'product', groupLines[0].product_id), pkgTypeId).some((r) => (r.package_type_ids ?? []).length > 0));
  if (hasPkgRule || groupLines.length === 1) {
    return placeSingleGroup(db, company, destId, groupLines, pkgId, pkgTypeId, placedMap, picking, targetSet) ?? destId;
  }
  const temp = new Map([...placedMap].map(([k, v]) => [k, [...v]]));
  const locs = groupLines.map((l) => {
    const d = placeSingleGroup(db, company, destId, [l], pkgId, pkgTypeId, temp, picking, targetSet) ?? destId;
    commitPlaced(temp, d, [l], pkgId, pkgTypeId);
    return d;
  });
  const chosen = new Set(locs).size === 1 ? locs[0] : destId;
  if (chosen === destId) return destId;
  const st = locationState(db, company, chosen, placedMap.get(chosen) ?? [], picking.id, targetSet);
  return canAcceptGroup(db, read(db, 'stock.location', chosen), groupLines, pkgId, pkgTypeId, st) ? chosen : destId;
}

/** Place lines of a ready transfer according to putaway rules and storage category capacities. */
export function placePickingLines(db, picking, { onlyIndices = null } = {}) {
  const moves = picking?.move_ids ?? [];
  const destId = picking?.location_dest_id;
  const destLoc = destId ? read(db, 'stock.location', destId) : null;
  if (!destLoc || !ALLOWED_RULE_USAGES.has(destLoc.usage) || !moves.length) return moves;
  const company = picking.company_id ?? getActiveCompany() ?? 1;
  const targetSet = new Set(moves.map((_, i) => i).filter((i) => (!onlyIndices || onlyIndices.has(i)) && !moves[i].location_dest_id && moves[i].product_id));
  if (!targetSet.size) return moves;
  const placedMap = new Map();
  moves.forEach((m, i) => {
    if (targetSet.has(i) || !m.location_dest_id || !m.product_id) return;
    const pkgId = m.result_package_id || m.package_id || null;
    commitPlaced(placedMap, m.location_dest_id, [m], pkgId, packageTypeOf(db, pkgId));
  });
  const result = moves.map((m) => ({ ...m }));
  const doneIdx = new Set();
  for (let i = 0; i < moves.length; i += 1) {
    if (!targetSet.has(i) || doneIdx.has(i)) continue;
    const pkgId = moves[i].result_package_id || moves[i].package_id || null;
    const groupIdx = pkgId ? moves.map((_, j) => j).filter((j) => targetSet.has(j) && (moves[j].result_package_id || moves[j].package_id || null) === pkgId) : [i];
    for (const j of groupIdx) doneIdx.add(j);
    const groupLines = groupIdx.map((j) => moves[j]);
    const chosen = chooseGroupDest(db, company, destId, groupLines, pkgId, placedMap, picking, targetSet);
    commitPlaced(placedMap, chosen, groupLines, pkgId, packageTypeOf(db, pkgId));
    // A line that stays at the transfer's destination keeps following it.
    if (chosen !== destId) for (const j of groupIdx) result[j] = { ...result[j], location_dest_id: chosen };
  }
  return result;
}
