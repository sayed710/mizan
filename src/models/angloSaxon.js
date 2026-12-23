import { read } from '../orm.js';
import { findCompanyCurrencyRecord, roundCurrency } from '../money.js';
import { isPeriodicValuation } from './productconfig-helpers.js';
import { stockAccount } from './stock-accounts.js';
import { lineToStockQty } from './uom.js';
import { fromCustomer, toCustomer } from './return-chain.js';
import { consigned, lineOwner } from './consignment.js';

const number = (value) => Number(value) || 0;
const origin = (line, index) => line.line_id ?? line.id ?? `index:${index}`;

function saleLink(db, line, move) {
  const order = read(db, 'sale.order', move.sale_id);
  if (!order) return null;
  const ids = Array.isArray(line.sale_line_ids) ? line.sale_line_ids : [];
  const index = (order.order_line ?? []).findIndex((item) => item.product_id === line.product_id
    && ((line.sale_line_key && item.sale_line_key === line.sale_line_key)
      || (line.sale_line_id != null && item.id === line.sale_line_id) || ids.includes(item.id)));
  return index < 0 ? null : { order, index };
}

function layerTotals(db, line, move, link) {
  const company = move.company_id ?? 1;
  let qty = 0, value = 0, expensedQty = 0, legacyQty = 0, indexedQty = 0, legacy = false, outputAccount = null;
  const accounts = new Map();
  const chunks = [];
  for (const layer of db.records['stock.valuation.layer'] ?? []) {
    if (layer.product_id !== line.product_id || (layer.company_id ?? 1) !== company) continue;
    const picking = read(db, 'stock.picking', layer.picking_id);
    const original = picking?.return_of && read(db, 'stock.picking', picking.return_of);
    if (picking?.state !== 'done' || (picking.sale_id ?? original?.sale_id) !== link.order.id) continue;
    // A return of a customer return ships to the customer again, so it counts as a delivery (return-chain.js).
    const isDelivery = toCustomer(db, picking) && (layer.kind === 'out' || layer.kind === 'in');
    const isReturn = Boolean(original && fromCustomer(db, picking) && layer.kind === 'in');
    if (!isDelivery && !isReturn) continue;
    // Older layers lack an order-line index; their only available attribution is the product on the order.
    if (layer.so_line == null) legacy = true;
    if (layer.so_line != null && layer.so_line !== link.index) continue;
    const entry = layer.move_id && read(db, 'account.move', layer.move_id);
    const counterpart = (entry?.line_ids ?? []).find((item) => (number(item.debit) - number(item.credit)) * number(layer.value) < 0);
    const account = counterpart && read(db, 'account.account', counterpart.account_id);
    if (counterpart && String(account?.account_type ?? '').startsWith('expense')) {
      expensedQty -= number(layer.quantity);
      continue;
    }
    if (counterpart) outputAccount ??= counterpart.account_id;
    const accountId = counterpart?.account_id ?? stockAccount(db, read(db, 'product', line.product_id), 'output', company);
    const pool = accounts.get(accountId) ?? { qty: 0, value: 0 };
    pool.qty -= number(layer.quantity);
    pool.value -= number(layer.value);
    accounts.set(accountId, pool);
    chunks.push({ qty: -number(layer.quantity), value: -number(layer.value), account: accountId,
      picking: picking.id, source: isReturn ? picking.return_of : (layer.kind === 'in' ? picking.id : null), shared: layer.so_line == null });
    qty -= number(layer.quantity);
    if (layer.so_line == null) legacyQty -= number(layer.quantity);
    else indexedQty -= number(layer.quantity);
    value -= number(layer.value);
  }
  // Goods owned by another partner leave without a layer: they count as delivered at no cost, so their invoice books no
  // cost of goods sold (Odoo account.move.line _get_cogs_value: consigned quantities carry no value).
  for (const picking of db.records['stock.picking'] ?? []) {
    if (picking.state !== 'done' || (picking.company_id ?? 1) !== company) continue;
    const original = picking.return_of && read(db, 'stock.picking', picking.return_of);
    if ((picking.sale_id ?? original?.sale_id) !== link.order.id) continue;
    const isDelivery = !picking.return_of && picking.picking_type === 'outgoing';
    const isReturn = Boolean(picking.return_of && original?.picking_type === 'outgoing' && picking.picking_type === 'incoming');
    if (!isDelivery && !isReturn) continue;
    for (const move of picking.move_ids ?? []) {
      if (move.product_id !== line.product_id || (move.so_line != null && move.so_line !== link.index) || !consigned(db, lineOwner(picking, move), company)) continue;
      const moved = (isDelivery ? 1 : -1) * number(move.qty);
      if (move.so_line == null) { legacy = true; legacyQty += moved; } else indexedQty += moved;
      qty += moved;
      const at = chunks.findIndex((chunk) => chunk.picking > picking.id);
      chunks.splice(at < 0 ? chunks.length : at, 0, { qty: moved, value: 0, account: null, picking: picking.id, source: picking.return_of ?? null, shared: move.so_line == null });
    }
  }
  return { qty, value, expensedQty, legacyQty, indexedQty, legacy, outputAccount, accounts, chunks };
}

/** Delivered units in delivery order; a return removes units from the delivery it returns, newest first. */
function deliveredUnits(chunks) {
  const open = [];
  const remove = (qty, matches) => {
    for (let i = open.length - 1; i >= 0 && qty > 1e-9; i -= 1) {
      const chunk = open[i];
      if (!matches(chunk)) continue;
      const part = Math.min(qty, chunk.qty);
      chunk.value -= chunk.value * part / chunk.qty;
      chunk.qty -= part;
      qty -= part;
      if (chunk.qty <= 1e-9) open.splice(i, 1);
    }
    return qty;
  };
  for (const chunk of chunks) {
    if (chunk.qty > 0) { open.push({ ...chunk }); continue; }
    // A settlement of negative stock changes what the units of its delivery cost, without moving any.
    if (Math.abs(chunk.qty) <= 1e-9) {
      const own = open.filter((item) => item.picking === chunk.picking);
      const total = own.reduce((sum, item) => sum + item.qty, 0);
      for (const item of own) item.value += chunk.value * item.qty / total;
      continue;
    }
    const left = remove(-chunk.qty, (item) => item.picking === chunk.source);
    remove(left, () => true);
  }
  return open;
}

/** Value and interim accounts of `take` units after skipping the first `skip` delivered units (Odoo FIFO). */
function takeUnits(chunks, skip, take) {
  const accounts = new Map();
  let amount = 0;
  for (const chunk of deliveredUnits(chunks)) {
    const skipped = Math.min(skip, chunk.qty);
    skip -= skipped;
    const part = Math.min(take, chunk.qty - skipped);
    if (part <= 0) continue;
    take -= part;
    const value = chunk.value * part / chunk.qty;
    amount += value;
    const pool = accounts.get(chunk.account) ?? { qty: 0, value: 0 };
    accounts.set(chunk.account, { qty: pool.qty + part, value: pool.value + value });
  }
  return { amount, accounts };
}

function consumed(db, line, move, link, sharedLegacy = false) {
  let qty = 0, value = 0;
  const accounts = new Map();
  for (const other of db.records['account.move'] ?? []) {
    if (other.id === move.id || other.state !== 'posted' || !['out_invoice', 'out_refund'].includes(other.move_type)
      || (other.company_id ?? 1) !== (move.company_id ?? 1)) continue;
    for (const [index, item] of (other.invoice_line_ids ?? []).entries()) {
      const itemLink = saleLink(db, item, other);
      if (!itemLink || item.product_id !== line.product_id || itemLink.order.id !== link.order.id || (!sharedLegacy && itemLink.index !== link.index)) continue;
      const expense = (other.line_ids ?? []).find((entry) => entry.display_type === 'cogs'
        && entry.cogs_origin_id === origin(item, index) && entry.cogs_role === 'expense');
      const sign = other.move_type === 'out_refund' ? -1 : 1;
      qty += sign * lineToStockQty(db, item, read(db, 'product', item.product_id));
      value += number(expense?.debit) - number(expense?.credit);
      for (const entry of other.line_ids ?? []) {
        if (entry.display_type !== 'cogs' || entry.cogs_role !== 'interim' || entry.cogs_origin_id !== origin(item, index)) continue;
        accounts.set(entry.account_id, (accounts.get(entry.account_id) ?? 0) + number(entry.credit) - number(entry.debit));
      }
    }
  }
  return { qty, value, accounts };
}

function costBreakdown(db, invoiceLine, move) {
  const product = read(db, 'product', invoiceLine.product_id);
  const current = number(product?.standard_price ?? product?.cost);
  const invoiceQuantity = Math.abs(number(invoiceLine.qty));
  if (!invoiceQuantity) return { unitCost: current, deliveredAmount: 0, accounts: new Map() };
  const quantity = Math.abs(lineToStockQty(db, invoiceLine, product));
  const perInvoiceUnit = quantity / invoiceQuantity;
  const link = saleLink(db, invoiceLine, move);
  const sourceId = move.move_type === 'out_refund' ? move.reversed_entry_id : move.correction_of_id;
  if (sourceId && invoiceLine.source_line_id) {
    const source = read(db, 'account.move', sourceId);
    const index = (source?.invoice_line_ids ?? []).findIndex((item) => item.line_id === invoiceLine.source_line_id);
    const item = source?.invoice_line_ids?.[index];
    const expense = (source?.line_ids ?? []).find((entry) => entry.display_type === 'cogs'
      && entry.cogs_role === 'expense' && entry.cogs_origin_id === origin(item ?? {}, index));
    if (item && expense && number(item.qty)) return { unitCost: Math.abs((number(expense.debit) - number(expense.credit)) / number(item.qty)), deliveredAmount: 0, accounts: new Map() };
  }
  if (!link) return { unitCost: current * perInvoiceUnit, deliveredAmount: 0, accounts: new Map() };
  const delivered = layerTotals(db, invoiceLine, move, link);
  const used = consumed(db, invoiceLine, move, link);
  let sharedUsed = 0;
  if (delivered.legacy) {
    for (const [index, item] of (link.order.order_line ?? []).entries()) {
      if (item.product_id !== invoiceLine.product_id) continue;
      const otherLink = { order: link.order, index };
      const pool = layerTotals(db, invoiceLine, move, otherLink);
      const prior = consumed(db, invoiceLine, move, otherLink);
      sharedUsed += Math.max(0, prior.qty - Math.max(0, pool.expensedQty) - Math.max(0, pool.indexedQty));
    }
  }
  const excluded = Math.min(quantity, Math.max(0, delivered.expensedQty - used.qty));
  const eligible = quantity - excluded;
  const usedAfterOld = Math.max(0, used.qty - delivered.expensedQty);
  const remainingQty = delivered.legacy
    ? Math.max(0, delivered.indexedQty - usedAfterOld) + Math.max(0, delivered.legacyQty - sharedUsed)
    : Math.max(0, delivered.qty - usedAfterOld);
  const take = Math.min(eligible, remainingQty);
  // Provisional cost differences remain in interim; they do not change later layer costs.
  // Invoices use line-specific deliveries before the shared legacy pool, as remainingQty assumes.
  const indexedLeft = Math.max(0, delivered.indexedQty - usedAfterOld);
  const fromIndexed = takeUnits(delivered.chunks.filter((chunk) => !chunk.shared), delivered.indexedQty - indexedLeft, Math.min(take, indexedLeft));
  const fromShared = takeUnits(delivered.chunks.filter((chunk) => chunk.shared), Math.min(delivered.legacyQty, sharedUsed), take - Math.min(take, indexedLeft));
  const accounts = new Map(fromIndexed.accounts);
  for (const [id, pool] of fromShared.accounts) {
    const prior = accounts.get(id) ?? { qty: 0, value: 0 };
    accounts.set(id, { qty: prior.qty + pool.qty, value: prior.value + pool.value });
  }
  const deliveredAmount = fromIndexed.amount + fromShared.amount;
  return { unitCost: (deliveredAmount + (eligible - take) * current) / invoiceQuantity, deliveredAmount, accounts };
}

/** Company-currency cost per invoice unit; stock and invoice UoMs may differ. Mizan has no phantom-kit BoM. */
export function angloSaxonUnitCost(db, invoiceLine, move) {
  return costBreakdown(db, invoiceLine, move).unitCost;
}

/** Build balanced, company-currency cost lines without mutating the move or database. */
export function cogsLinesFor(db, move) {
  const company = move.company_id ?? 1;
  if (!['out_invoice', 'out_refund'].includes(move.move_type) || !read(db, 'res.company', company)?.anglo_saxon_accounting) return [];
  const currency = findCompanyCurrencyRecord(db, company);
  const earlierLines = [];
  const earlierItems = [];
  return (move.invoice_line_ids ?? []).flatMap((line, index) => {
    const product = read(db, 'product', line.product_id);
    if (product?.type !== 'goods' || (line.display_type && line.display_type !== 'product') || isPeriodicValuation(db, product, company)) return [];
    const link = saleLink(db, line, move);
    if (link?.order.order_line?.[link.index]?.procurement_route === 'dropship') return [];
    const qty = number(line.qty);
    const context = earlierItems.length ? { ...db, records: { ...db.records, 'account.move': [
      ...(db.records['account.move'] ?? []), { ...move, id: Symbol('earlier lines'), state: 'posted', invoice_line_ids: earlierItems, line_ids: earlierLines },
    ] } } : db;
    const breakdown = costBreakdown(context, line, move);
    const amount = roundCurrency(qty * breakdown.unitCost, currency);
    if (!amount) {
      earlierItems.push({ ...line, line_id: origin(line, index) });
      return [];
    }
    const sourceId = move.move_type === 'out_refund' ? move.reversed_entry_id : move.correction_of_id;
    const source = sourceId && line.source_line_id ? read(db, 'account.move', sourceId) : null;
    const originalLines = (source?.line_ids ?? []).filter((item) => item.display_type === 'cogs' && item.cogs_origin_id === line.source_line_id);
    if (source && (!originalLines.some((item) => item.cogs_role === 'expense') || !originalLines.some((item) => item.cogs_role === 'interim'))) return [];
    const expense = originalLines.find((item) => item.cogs_role === 'expense')?.account_id ?? stockAccount(db, product, 'cogs', company);
    const portions = new Map();
    const addPortion = (accountId, value) => portions.set(accountId, (portions.get(accountId) ?? 0) + value);
    const originalInterim = originalLines.filter((item) => item.cogs_role === 'interim');
    if (originalInterim.length) {
      for (const item of originalInterim) addPortion(item.account_id, Math.abs(number(item.debit) - number(item.credit)));
    } else {
      const pools = [...breakdown.accounts].filter(([, pool]) => pool.qty > 0 && pool.value > 0);
      const totalValue = pools.reduce((sum, [, pool]) => sum + pool.value, 0);
      if (totalValue > 0) for (const [accountId, pool] of pools) addPortion(accountId, breakdown.deliveredAmount * pool.value / totalValue);
      const provisional = Math.max(0, Math.abs(amount) - breakdown.deliveredAmount);
      if (provisional || !portions.size) addPortion(stockAccount(db, product, 'output', company), provisional || Math.abs(amount));
    }
    const weights = [...portions].filter(([, value]) => value > 0);
    const totalWeight = weights.reduce((sum, [, value]) => sum + value, 0);
    let left = Math.abs(amount);
    const signed = move.move_type === 'out_refund' ? -amount : amount;
    const common = { display_type: 'cogs', cogs_origin_id: origin(line, index), product_id: product.id, partner_id: move.partner_id ?? null };
    const interim = weights.map(([accountId, weight], i) => {
      const share = i === weights.length - 1 ? left : Math.min(left, roundCurrency(Math.abs(amount) * weight / totalWeight, currency));
      left = roundCurrency(left - share, currency);
      return { ...common, cogs_role: 'interim', account_id: accountId, debit: signed < 0 ? share : 0, credit: signed > 0 ? share : 0 };
    });
    const result = [
      { ...common, cogs_role: 'expense', account_id: expense, debit: Math.max(0, signed), credit: Math.max(0, -signed), ...(line.analytic_distribution ? { analytic_distribution: line.analytic_distribution } : {}) },
      ...interim,
    ];
    earlierItems.push({ ...line, line_id: origin(line, index) });
    earlierLines.push(...result);
    return result;
  });
}

const postingDate = (move) => (move.move_type === 'entry' && move.date ? move.date : move.invoice_date ?? move.date ?? '');

/**
 * Invoices posted in the same diff are posted one by one in scheduler order (date, then id).
 * Hide the ones posted after `move` so it is checked against what it saw when it posted.
 */
function beforeLaterPostings(db, move, originalDb) {
  if (!originalDb) return null;
  const wasPosted = new Set((originalDb.records['account.move'] ?? []).filter((m) => m.state === 'posted').map((m) => m.id));
  const key = postingDate(move);
  const later = (m) => m.id !== move.id && m.state === 'posted' && !wasPosted.has(m.id)
    && (postingDate(m).localeCompare(key) || Number(m.id) - Number(move.id)) > 0;
  const moves = db.records['account.move'] ?? [];
  if (!moves.some(later)) return null;
  return { ...db, records: { ...db.records, 'account.move': moves.map((m) => (later(m) ? { ...m, state: 'draft' } : m)) } };
}

/** Validate generated cost lines at posting and preserve them for the life of a posted move. */
export function cogsLineError(db, before, move, originalDb = null) {
  const lines = (record) => (record?.line_ids ?? []).filter((line) => line.display_type === 'cogs');
  const stable = (value) => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
  const signature = (recordLines) => JSON.stringify(recordLines.map(stable));
  const actual = lines(move);
  if (move.state !== 'posted') return actual.length ? 'COGS lines are only allowed on posted customer invoices' : null;
  if (before?.state === 'posted') return signature(lines(before)) === signature(actual) ? null : 'Posted COGS lines cannot be changed';
  const matches = (source) => {
    try { return signature(actual) === signature(cogsLinesFor(source, move)); } catch { return false; }
  };
  // Only fulfillment can be ordered on either side of posting in a single diff.
  // Product, company and account configuration always come from the staged state.
  const beforeFulfillment = (source) => ({ ...source, records: { ...source.records,
    'stock.picking': originalDb.records['stock.picking'] ?? [],
    'stock.valuation.layer': originalDb.records['stock.valuation.layer'] ?? [],
  } });
  // Average and FIFO movements change the product's cost: posting before them used the cost it had.
  const beforeCosts = (source) => ({ ...source, records: { ...source.records,
    product: (source.records.product ?? []).map((p) => ({ ...p, cost: read(originalDb, 'product', p.id)?.cost ?? p.cost })),
  } });
  const ordered = beforeLaterPostings(db, move, originalDb);
  const staged = [db, ordered].filter(Boolean);
  const earlier = originalDb ? staged.map(beforeFulfillment) : [];
  const sources = [...staged, ...earlier, ...earlier.map(beforeCosts)];
  return sources.some(matches) ? null : 'Invalid generated COGS lines';
}
