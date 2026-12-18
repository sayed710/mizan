// Done-transfer quantity corrections inside a synced diff: recognised by appended `corrections` rows and replayed on the server.
import { getActiveCompany, read, setActiveCompany } from './orm.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const EPS = 1e-8;
const round = (value, digits) => Math.round((Number(value) || 0) * 10 ** digits) / 10 ** digits;
const sortJson = (rows) => rows.map((row) => JSON.stringify(row)).sort();

function splitRounds(added) {
  const rounds = [];
  for (const row of added) {
    const cur = rounds[rounds.length - 1];
    const prev = cur?.[cur.length - 1];
    if (!cur || row.line_index <= prev.line_index || row.date !== prev.date || (row.user_id ?? null) !== (prev.user_id ?? null)) {
      rounds.push([row]);
    } else {
      cur.push(row);
    }
  }
  return rounds;
}

function claimRoundLayers(rec, round, newLayers, usedIds) {
  const descs = new Set(round.map((c) => `Quantity corrected from ${c.from_qty} to ${c.to_qty}`));
  const found = [];
  for (const layer of newLayers) {
    if (layer.picking_id !== rec.id || usedIds.has(layer.id) || !descs.has(layer.description)) continue;
    usedIds.add(layer.id);
    found.push(layer);
  }
  return found.sort((a, b) => a.id - b.id);
}

/** Done transfers whose quantities were corrected in this diff, split into replayable rounds. */
export function pickingCorrections(original, _staged, changed, layers) {
  const usedIds = new Set();
  const out = [];
  for (const [model, rec] of changed) {
    if (model !== 'stock.picking' || rec.state !== 'done') continue;
    const before = read(original, 'stock.picking', rec.id);
    if (!before || before.state !== 'done') continue;
    const oldCorr = before.corrections ?? [];
    const newCorr = rec.corrections ?? [];
    if (newCorr.length <= oldCorr.length) continue;
    const newMoves = rec.move_ids ?? [];
    for (const round of splitRounds(newCorr.slice(oldCorr.length))) {
      const products = [...new Set(round.map((c) => newMoves[c.line_index]?.product_id).filter(Boolean))];
      const claimed = claimRoundLayers(rec, round, layers, usedIds);
      out.push({ correction: true, picking: rec, round, date: round[0].date, products, layer: claimed[0] ?? null });
    }
  }
  return out;
}

/** Repeat one done-transfer quantity correction on the server's data. */
export function replayCorrection(db, { picking, round, date }) {
  const serverPicking = read(db, 'stock.picking', picking.id);
  if (!serverPicking) throw new Error('Transfer not found');
  // Client values become plain numbers and a strict ISO date before they reach the replay.
  const quantities = Object.fromEntries(round.map((c) => [Number(c.line_index), Number(c.to_qty)]));
  if (!ISO_DATE.test(String(date))) throw new Error('Invalid correction date');
  const day = String(date).slice(0, 10);
  const prevCo = getActiveCompany();
  setActiveCompany(serverPicking.company_id ?? 1);
  try {
    return correctDoneQuantities(db, serverPicking, quantities, { date: day });
  } finally {
    setActiveCompany(prevCo);
  }
}

function downstreamSteps(db, roots) {
  const seen = new Set();
  const queue = [...roots];
  const all = db.records['stock.picking'] ?? [];
  while (queue.length) {
    const id = queue.shift();
    for (const p of all) {
      if (p.move_orig_picking_id !== id || seen.has(p.id) || roots.has(p.id)) continue;
      seen.add(p.id);
      queue.push(p.id);
    }
  }
  return all.filter((p) => seen.has(p.id)).sort((a, b) => a.id - b.id).map((p) => [
    p.id, p.state, (p.move_ids ?? []).map((m) => [m.product_id, round(m.qty ?? 0, 4), m.lot_name ?? '', m.so_line ?? null, m.po_line ?? null]),
  ]);
}

/** Canonical snapshot of stock, lots, order quantities, and next steps produced by corrected transfers. */
export function correctionOutcome(db, corrections) {
  const pairs = new Map();
  const roots = new Set();
  const saleIds = new Set();
  const purchaseIds = new Set();
  for (const { picking, products } of corrections) {
    roots.add(picking.id);
    const compId = picking.company_id ?? 1;
    for (const pid of products) pairs.set(`${pid}:${compId}`, [pid, compId]);
    if (picking.sale_id) saleIds.add(picking.sale_id);
    if (picking.purchase_id) purchaseIds.add(picking.purchase_id);
  }
  const pairSet = new Set(pairs.keys());
  const quants = sortJson((db.records['stock.quant'] ?? [])
    .filter((q) => pairSet.has(`${q.product_id}:${q.company_id ?? 1}`) && (Math.abs(q.quantity) > EPS || Math.abs(q.reserved_quantity ?? 0) > EPS))
    .map((q) => [
      q.product_id, q.location_id, q.lot_id ? (read(db, 'stock.lot', q.lot_id)?.name ?? '') : '',
      q.package_id ?? null, q.company_id ?? 1, round(q.quantity, 4), round(q.reserved_quantity ?? 0, 4),
    ]));
  const lots = sortJson((db.records['stock.lot'] ?? [])
    .filter((l) => pairSet.has(`${l.product_id}:${l.company_id ?? 1}`) && Math.abs(l.qty ?? 0) > EPS)
    .map((l) => [l.product_id, l.company_id ?? 1, l.name, round(l.qty ?? 0, 4)]));
  const sales = [...saleIds].sort((a, b) => a - b).map((id) => {
    const so = read(db, 'sale.order', id);
    return so ? [id, (so.order_line ?? []).map((l) => [l.product_id, round(l.qty_delivered ?? 0, 4)])] : null;
  });
  const purchases = [...purchaseIds].sort((a, b) => a - b).map((id) => {
    const po = read(db, 'purchase.order', id);
    return po ? [id, Boolean(po.receipt_done), (po.order_line ?? []).map((l) => [l.product_id, round(l.qty_delivered ?? 0, 4)])] : null;
  });
  const corrLayers = sortJson((db.records['stock.valuation.layer'] ?? [])
    .filter((l) => roots.has(l.picking_id) && l.description?.startsWith('Quantity corrected from '))
    .map((l) => [l.picking_id, l.product_id, l.description, round(l.quantity, 4), round(l.value, 2)]));
  return JSON.stringify([quants, lots, sales, purchases, downstreamSteps(db, roots), corrLayers]);
}
