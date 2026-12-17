// Landed cost target resolution, split calculation, adjustment line validation, and journal/layer posting.
import { create, read, write } from '../orm.js';
import { today } from './common.js';
import { invoiceCounterpartAccount, partnerAccount, postEntry, postedBillLine } from './ledger.js';
import { costMethod, ownedQuantity, writeCost } from './valuation.js';
import { findLotByName } from './lot-valuation.js';
import { stockAccount } from './stock-accounts.js';
import { isPeriodicValuation, productProperty } from './productconfig-helpers.js';
import { allocateCents, round } from '../money.js';

export const ADJUSTMENT_MISMATCH = 'Cost and adjustments lines do not match. You should maybe recompute the landed costs.';

export function selectedPickingIds(rec) {
  return [...new Set([...(rec?.picking_ids ?? rec?.parent_picking_ids ?? []), rec?.picking_id ?? rec?.parent_picking_id].filter(Boolean))];
}

/** Cost reclassification, difference and capitalization lines shared across periodic and perpetual landed costs. */
export function landedCostEntryLines(db, lc, group, { stock, expense, capitalized, expensed, isPeriodic }) {
  const entryLines = [];
  const payable = () => (lc.bill_id ? invoiceCounterpartAccount(db, read(db, 'account.move', lc.bill_id)) : partnerAccount(db, null, lc.company_id, 'payable'));
  for (const c of group.costs) {
    if (!isPeriodic && !lc.bill_id && !c.recognized_account_id) continue;
    const costAccount = read(db, 'account.account', c.account_id);
    const costId = costAccount?.id;
    const isExpense = ['expense', 'expense_direct_cost', 'expense_other'].includes(costAccount?.account_type);
    const debitAccount = c.recognized_account_id ? costId : (isPeriodic ? (isExpense ? costId : expense) : (costId || expense));
    const originalAccount = c.recognized_account_id;
    if (c.recognized && originalAccount && originalAccount !== debitAccount) {
      entryLines.push({ account: originalAccount, credit: c.recognized }, { account: debitAccount, debit: c.recognized });
    }
    const difference = round(c.amount - c.recognized);
    if (!difference) continue;
    const creditAccount = !lc.bill_id && !c.recognized_account_id && !isExpense && costId && costId !== stockAccount(db, group.product, 'input', lc.company_id ?? 1) ? costId : payable();
    const value = Math.abs(difference);
    entryLines.push(
      difference > 0 ? { account: debitAccount, debit: value } : { account: debitAccount, credit: value },
      difference > 0 ? { account: creditAccount, credit: value } : { account: creditAccount, debit: value },
    );
  }
  if (!isPeriodic) {
    const credits = group.costs.filter((c) => c.amount).map((c) => ({
      account: c.account_id || (lc.bill_id ? expense : payable()),
      credit: c.amount,
    }));
    entryLines.push(
      ...(capitalized ? [{ account: stock, debit: capitalized }] : []),
      ...(expensed ? [{ account: expense, debit: expensed }] : []),
      ...credits,
    );
  }
  return entryLines;
}

export function isReceiptFullyReturned(db, picking) {
  const received = new Map();
  for (const move of picking.move_ids ?? []) {
    const product = read(db, 'product', move.product_id);
    if (product?.type === 'goods') received.set(product.id, (received.get(product.id) ?? 0) + (Number(move.quantity ?? move.qty) || 0));
  }
  if (!received.size) return false;
  const doneReturns = (db.records['stock.picking'] ?? []).filter((p) => p.return_of === picking.id && p.state === 'done');
  for (const ret of doneReturns) {
    for (const move of ret.move_ids ?? []) {
      if (received.has(move.product_id)) received.set(move.product_id, received.get(move.product_id) - (Number(move.quantity ?? move.qty) || 0));
    }
  }
  return [...received.values()].every((qty) => qty <= 1e-8);
}

export function resolveTargets(db, lc, { splitLots = false } = {}) {
  const compId = lc.company_id ?? 1;
  const pickings = selectedPickingIds(lc).map((id) => read(db, 'stock.picking', id));
  if (!pickings.length || pickings.some((p) => !p || p.state !== 'done' || p.picking_type !== 'incoming' || (p.company_id ?? 1) !== compId)) {
    throw new Error('Select validated receipts in the same company');
  }
  if (pickings.some((p) => isReceiptFullyReturned(db, p))) {
    throw new Error('Cannot apply landed costs to a receipt that has been fully returned');
  }
  const groups = new Map();
  for (const picking of pickings) {
    for (const move of picking.move_ids ?? []) {
      const product = read(db, 'product', move.product_id);
      if (!product || product.type !== 'goods') continue;
      const lotId = splitLots && product.lot_valuated
        ? (move.lot_id ?? (move.lot_name ? findLotByName(db, product.id, move.lot_name, compId)?.id : null) ?? null)
        : null;
      const key = `${picking.id}:${product.id}:${lotId ?? ''}`;
      const group = groups.get(key) ?? { key, picking, product, lotId, qty: 0, amount: 0, costs: [] };
      group.qty += Number(move.quantity ?? move.qty) || 0;
      groups.set(key, group);
    }
  }
  const targets = [...groups.values()];
  if (!targets.length || !(lc.cost_lines ?? []).length) throw new Error('Nothing to allocate');
  for (const group of targets) populateTargetDetails(db, group, compId);
  return targets;
}

function populateTargetDetails(db, group, compId) {
  const isPeriodic = isPeriodicValuation(db, group.product, group.picking.company_id ?? compId);
  group.isPeriodic = isPeriodic;
  group.layers = isPeriodic ? [] : (db.records['stock.valuation.layer'] ?? []).filter((l) => (
    l.picking_id === group.picking.id && l.product_id === group.product.id && l.kind === 'in' && l.quantity > 0
    && (group.lotId == null || l.lot_id === group.lotId)
  ));
  if (!isPeriodic && !group.layers.length) throw new Error('The selected receipt has no valuation history');
  group.weight = group.qty * (Number(group.product.weight) || 0);
  group.volume = group.qty * (Number(group.product.volume) || 0);
  const lotCost = group.lotId != null ? read(db, 'stock.lot', group.lotId)?.cost : null;
  group.formerCost = isPeriodic
    ? round(group.qty * (Number(lotCost ?? group.product.cost) || 0))
    : round(group.layers.reduce((sum, layer) => sum + layer.value, 0));
}

export function resolveBillLineSource(db, lc, cost, bill, sources) {
  if (cost.source_bill_line == null) return { recognized: 0, recognizedAccount: null };
  const index = cost.source_bill_line;
  const line = Number.isInteger(index) && index >= 0 ? bill?.invoice_line_ids?.[index] : null;
  const posted = line && postedBillLine(bill, index);
  if (!posted || cost.source_bill_amount !== posted.amount || cost.source_bill_account_id !== posted.account) throw new Error('Invalid landed cost bill-line source');
  const { account, amount: original } = posted;
  if (bill?.state !== 'posted' || bill.move_type !== 'in_invoice' || (bill.company_id ?? 1) !== (lc.company_id ?? 1) || !line || sources.has(index)) {
    throw new Error('Invalid or duplicate landed cost bill-line source');
  }
  const alreadyUsed = (db.records['stock.landed.cost'] ?? []).some((other) => other.id !== lc.id && other.state === 'done' && other.bill_id === lc.bill_id && (other.cost_lines ?? []).some((item) => item.source_bill_line === index));
  if (alreadyUsed) throw new Error('Bill-line source already recognized by another landed cost');
  sources.add(index);
  if (!cost.account_id || !read(db, 'account.account', cost.account_id)) throw new Error('Select an account for each bill-linked cost line');
  return { recognized: original, recognizedAccount: account };
}

export function splitWeights(targets, method) {
  const raw = targets.map(({ qty, formerCost, weight, volume }) => (
    method === 'equal' ? 1
      : method === 'quantity' ? qty
        : method === 'value' ? formerCost
          : method === 'weight' ? weight
            : method === 'volume' ? volume
              : NaN
  ));
  if (raw.every((w) => Number.isFinite(w) && w >= 0) && raw.reduce((s, w) => s + w, 0) <= 0) {
    return targets.map(() => 1);
  }
  return raw;
}

export function buildValuationAdjustmentLines(db, lc) {
  const targets = resolveTargets(db, lc, { splitLots: true });
  const lines = [];
  let total = 0;
  for (const [costIdx, cost] of (lc.cost_lines ?? []).entries()) {
    const amount = Number(cost.amount);
    if (!Number.isFinite(amount)) throw new Error('Enter a valid cost amount');
    total = round(total + amount);
    const applyIds = cost.apply_on_product_ids ?? [];
    const matched = applyIds.length ? targets.filter((t) => applyIds.includes(t.product.id)) : targets;
    if (!matched.length) throw new Error('Nothing to allocate');
    const shares = allocateCents(amount, splitWeights(matched, cost.split_method || 'quantity'));
    const costName = cost.name || (cost.product_id ? read(db, 'product', cost.product_id)?.name : null) || 'Cost';
    for (const [i, target] of matched.entries()) {
      const add = shares[i];
      lines.push({
        cost_line_index: costIdx, cost_line_name: costName,
        picking_id: target.picking.id, product_id: target.product.id, lot_id: target.lotId ?? null,
        weight: target.weight, volume: target.volume, quantity: target.qty,
        former_cost: target.formerCost, additional_landed_cost: add, final_cost: round(target.formerCost + add),
      });
    }
  }
  return { valuation_adjustment_lines: lines, amount_total: total };
}

export function validateAdjustmentLines(lc, targets) {
  const adjLines = lc.valuation_adjustment_lines ?? [];
  const costLines = lc.cost_lines ?? [];
  const targetByKey = new Map(targets.map((t) => [t.key, t]));
  if (adjLines.some((l) => !Number.isInteger(l.cost_line_index) || l.cost_line_index < 0 || l.cost_line_index >= costLines.length)) {
    throw new Error(ADJUSTMENT_MISMATCH);
  }
  for (const [costIdx, cost] of costLines.entries()) {
    const applyIds = cost.apply_on_product_ids ?? [];
    const matched = applyIds.length ? targets.filter((t) => applyIds.includes(t.product.id)) : targets;
    if (!matched.length) throw new Error('Nothing to allocate');
    const expectedKeys = new Set(matched.map((t) => t.key));
    const forCost = adjLines.filter((l) => l.cost_line_index === costIdx);
    const seen = new Set();
    let sum = 0;
    for (const l of forCost) {
      const key = `${l.picking_id}:${l.product_id}:${l.lot_id ?? ''}`;
      const target = targetByKey.get(key);
      const add = Number(l.additional_landed_cost);
      if (!expectedKeys.has(key) || seen.has(key) || !target || !Number.isFinite(add) || Math.abs((Number(l.quantity) || 0) - target.qty) > 1e-8 || (l.former_cost != null && Math.abs(Number(l.former_cost) - target.formerCost) > 0.005)) {
        throw new Error(ADJUSTMENT_MISMATCH);
      }
      seen.add(key);
      sum = round(sum + add);
    }
    if (seen.size !== expectedKeys.size || sum !== round(Number(cost.amount) || 0)) {
      throw new Error(ADJUSTMENT_MISMATCH);
    }
  }
}

/** What a posted landed cost gave each target. Records posted before adjustment lines were kept are split again. */
function postedAdjustments(db, lc) {
  if (lc.valuation_adjustment_lines?.length) return lc.valuation_adjustment_lines;
  try {
    return buildValuationAdjustmentLines(db, lc).valuation_adjustment_lines;
  } catch {
    return []; // another of its receipts was returned since: its share is unknown, so it allows no larger reversal
  }
}

function priorPeriodicLanded(db, group, currentLcId) {
  let total = 0;
  for (const other of db.records['stock.landed.cost'] ?? []) {
    if (other.id === currentLcId || other.state !== 'done' || (other.company_id ?? 1) !== (group.picking.company_id ?? 1)) continue;
    for (const l of postedAdjustments(db, other)) {
      if (l.picking_id === group.picking.id && l.product_id === group.product.id && (l.lot_id ?? null) === (group.lotId ?? null)) {
        total = round(total + (Number(l.additional_landed_cost) || 0));
      }
    }
  }
  return total;
}

/** Add an amount to what is left of some receipt layers of a product; under average cost its unit cost follows. */
export function landOnLayers(db, productId, company, lotId, layers, amount, weight = 'remaining_qty') {
  if (!amount) return db;
  const active = layers.filter((l) => l.remaining_qty > 0);
  const shares = active.length ? allocateCents(amount, active.map((l) => l[weight])) : [];
  const next = active.reduce((acc, layer, index) => (shares[index]
    ? write(acc, 'stock.valuation.layer', layer.id, { remaining_value: round(layer.remaining_value + shares[index]) }) : acc), db);
  const p = read(next, 'product', productId);
  const qty = ownedQuantity(next, p, company);
  if (p.lot_valuated || costMethod(next, productId) !== 'average' || !(qty > 0)) return next;
  const value = (next.records['stock.valuation.layer'] ?? []).filter((l) => l.product_id === productId && (l.company_id ?? 1) === company)
    .reduce((sum, l) => sum + (Number(l.remaining_value) || 0), 0);
  return writeCost(next, productId, round(round(value) / qty));
}

export function applyTargetGroup(next, lc, group, entryIds) {
  const { picking, product: p, amount, layers, isPeriodic, lotId } = group;
  const compId = lc.company_id ?? 1;
  const method = costMethod(next, p.id);
  const received = isPeriodic ? group.qty : layers.reduce((sum, l) => sum + l.quantity, 0);
  const remaining = isPeriodic ? 0 : layers.reduce((sum, l) => sum + l.remaining_qty, 0);
  const capitalized = isPeriodic || method === 'standard' ? 0 : round(amount * remaining / received);
  const expensed = round(amount - capitalized);
  if (isPeriodic && round(group.formerCost + priorPeriodicLanded(next, group, lc.id) + amount) < 0) {
    throw new Error('Landed cost would make stock value negative');
  }
  const active = layers.filter((l) => l.remaining_qty > 0);
  const layerShares = active.length ? allocateCents(capitalized, active.map((l) => l.remaining_qty)) : [];
  if (active.some((layer, index) => round(layer.remaining_value + layerShares[index]) < 0)) {
    throw new Error('Landed cost would make a valuation layer negative');
  }
  const currentVal = round((next.records['stock.valuation.layer'] ?? [])
    .filter((l) => l.product_id === p.id && (l.company_id ?? 1) === compId && (lotId == null || l.lot_id === lotId))
    .reduce((s, l) => s + (Number(l.remaining_value) || 0), 0));
  if (!isPeriodic && round(currentVal + capitalized) < 0) throw new Error('Landed cost would make stock value negative');
  const qty = ownedQuantity(next, read(next, 'product', p.id), compId);
  if (!isPeriodic && !p.lot_valuated && method === 'average' && capitalized && qty > 0 && round((Number(p.cost) || 0) + capitalized / qty) < 0) {
    throw new Error('Landed cost would make inventory value negative');
  }
  if (!isPeriodic) next = landOnLayers(next, p.id, compId, lotId, layers, capitalized);
  const entryId = postGroupEntry(next, lc, group, { capitalized, expensed, isPeriodic }, compId);
  if (entryId) { next = entryId.db; entryIds.push(entryId.id); }
  if (!isPeriodic && capitalized) {
    next = create(next, 'stock.valuation.layer', {
      company_id: compId, product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}),
      date: lc.date || today(), reference: `Landed costs ${picking.name}`, description: `Landed costs ${picking.name}`,
      quantity: 0, value: capitalized, unit_cost: 0, kind: 'landed', picking_id: picking.id, move_id: entryId?.id ?? null,
    }).db;
  }
  return next;
}

function postGroupEntry(db, lc, group, { capitalized, expensed, isPeriodic }, compId) {
  if (!group.costs.some((c) => c.amount || c.recognized)) return null;
  const p = group.product;
  const stock = isPeriodic ? null : stockAccount(db, p, 'valuation', compId);
  const expense = stockAccount(db, p, 'cogs', compId);
  const defaultJournal = read(db, 'res.company', compId)?.lc_journal_id;
  const journalId = lc.journal_id || defaultJournal || productProperty(db, p, 'property_stock_journal', compId);
  const chosenJournal = journalId ? read(db, 'account.journal', journalId) : null;
  const entryLines = landedCostEntryLines(db, lc, group, { stock, expense, capitalized, expensed, isPeriodic });
  if (!entryLines.length) return null;
  return postEntry(db, {
    ...(chosenJournal ? { journal_id: chosenJournal.id } : { journal: 'MISC' }),
    date: lc.date || today(),
    company: compId,
    ref: `Landed costs ${group.picking.name}`,
    lines: entryLines,
  });
}
