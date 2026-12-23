// Stock valuation and physical inventory over warehouse-wide product quantities.
import { canSeeCost } from '../access.js';
import { accountInCompany } from './account-company.js';
import { create, currentAuthor, getActiveCompany, postNote, read, readStoredField, search, setActiveCompany, write } from '../orm.js';
import { nextName, subtotal, today } from './common.js';
import { balances, invoiceCurrencyRate, journalItems, postEntry } from './ledger.js';
import { configuredAccount } from './configured-account.js';
import { moveStock, salesModels } from './sales.js';
import { allocateCents, findCompanyCurrencyRecord, round, roundCurrency } from '../money.js';
import { categoryPath, categoryProperty, isPeriodicValuation, productProperty } from './productconfig-helpers.js';
import { convert, uomForLegacy } from './uom.js';
import { resolveStockAccount, stockAccount } from './stock-accounts.js';
import { defaultStockLocationId, inventoryAdjustmentLocation } from './stock-location.js';
import { lineDestination } from './putaway.js';
import { toCustomer } from './return-chain.js';
import { valuedQuant } from './consignment.js';
import {
  correctLotValuatedMethodChange, lotValuatedSwitchGuard as lotSwitchGuard,
  openingLotPlans, resolveLotId, revalueLotCostChange as revalueLotCost, revalueLotValuatedProduct,
  setLotCost, splitLandedLayerOnCreate, switchLotValuated as switchLotVal, syncLotAndProductCosts,
} from './lot-valuation.js';
export { stockAccount } from './stock-accounts.js';

const companyOf = (db) => getActiveCompany() ?? db.settings?.current_company_id ?? 1;
export { isPeriodicValuation } from './productconfig-helpers.js';

// Cost writes made by valuation itself (receipts, return cancellations, landed costs, revaluations) follow the
// stock value already; only an edit of the cost from outside revalues the stock (Odoo's disable_auto_revaluation).
let systemCostWrites = 0;
export function writeCost(db, productId, cost) {
  systemCostWrites += 1;
  try {
    return write(db, 'product', productId, { cost });
  } finally {
    systemCostWrites -= 1;
  }
}

const layers = (db, id, company = companyOf(db), lotId = null) => (db.records['stock.valuation.layer'] ?? []).filter((l) => l.product_id === id && (company === 'all' || (l.company_id ?? 1) === company) && (lotId == null || l.lot_id === lotId));
const quantity = (ls) => ls.reduce((s, l) => s + l.quantity, 0);
const valueOf = (ls) => round(ls.reduce((s, l) => s + l.value, 0));
// Product totals are shared across companies; scoped valuation must consume only that company's stock. Stock owned by
// another partner (consignment) is on hand but never valued (stock_account qty_available with owners [False, company]).
export const stockQuantity = (db, p, company = companyOf(db)) => {
  const qs = (db.records['stock.quant'] ?? []).filter((q) => q.product_id === p.id);
  if (qs.length) return (company === 'all' ? qs : qs.filter((q) => (q.company_id ?? 1) === company)).filter((q) => valuedQuant(db, q)).reduce((s, q) => s + q.quantity, 0);
  // Unlocated legacy stock is attributed in the same way as ensureQuants.
  return (company === 'all' || (p.company_id || 1) === company) ? Number(p.qty_available) || 0 : 0;
};
/** Units a company owns: on the shelf plus those out on rent, which stay in its valuation. */
export const ownedQuantity = (db, p, company = companyOf(db)) => stockQuantity(db, p, company) + ((p.company_id || 1) === company ? Number(p.qty_rented) || 0 : 0);
const product = (db, id) => {
  const p = read(db, 'product', id);
  if (!p || p.type !== 'goods') throw new Error('Select a stockable product');
  return p;
};
const nonnegative = (n, label) => {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error(`${label} must be a nonnegative number`);
};

function prepare(db, id, date, company = companyOf(db)) {
  const p = product(db, id);
  const parsed = new Date(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error('Enter a valid valuation date');
  const ls = layers(db, id, company);
  if (ls.some((l) => (l.moved_on ?? l.date) > date)) throw new Error('Valuation date cannot precede an existing layer');
  const owned = ownedQuantity(db, p, company);
  if (ls.length && Math.abs(quantity(ls) - owned) > 1e-8) throw new Error('Stock changed outside valuation; reconcile quantities first');
  if (ls.length || !owned) return db;
  if (owned < 0) throw new Error('Reconcile negative opening stock before valuation');
  return openingStock(db, [id], date, company);
}



/**
 * Value stock that exists without layers (seeded, imported or typed in) as opening layers, and post their value
 * once to the stock account against opening equity so the valuation report and the ledger agree.
 */
function openingStock(db, ids, date, company = companyOf(db)) {
  const plans = [];
  for (const id of ids) {
    const p = product(db, id);
    const entries = p.lot_valuated
      ? openingLotPlans(db, p, company)
      : [{ lot_id: undefined, qty: ownedQuantity(db, p, company) }];
    for (const { lot_id, qty } of entries) {
      // A lot with its own cost opens at it; the others open at the product's.
      const unitCost = Number(lot_id != null && read(db, 'stock.lot', lot_id)?.cost) || Number(p.cost) || 0;
      const value = round(qty * unitCost);
      plans.push({
        id, p, qty, value, lot_id, unitCost,
        accounts: !isPeriodicValuation(db, p, company) && value ? valuationAccounts(db, p, company) : null,
      });
    }
  }
  const equity = plans.some((plan) => plan.accounts) ? configuredAccount(db, read(db, 'res.company', company)?.opening_equity_account_id, company, 'opening balance equity', read(db, 'res.company', company)?.name ?? 'the company') : null;
  let next = db;
  const opened = [];
  for (const { id, p, qty, value, lot_id, unitCost, accounts } of plans) {
    const res = create(next, 'stock.valuation.layer', {
      product_id: id, ...(lot_id != null ? { lot_id } : {}), date: isPeriodicValuation(next, p, company) ? date : '0001-01-01', quantity: qty, unit_cost: unitCost,
      value, remaining_qty: qty, remaining_value: value, kind: 'adjustment',
      description: 'Opening stock', reference: 'Opening stock', opening: true, company_id: company,
    });
    next = res.db;
    if (lot_id != null) next = setLotCost(next, lot_id, unitCost);
    if (accounts) opened.push({ id: res.id, value, ...accounts });
  }
  for (const id of new Set(plans.filter((plan) => plan.lot_id != null && plan.unitCost !== (Number(plan.p.cost) || 0)).map((plan) => plan.id))) {
    next = syncLotAndProductCosts(next, id, null, company, costMethod(next, id), lotOps);
  }
  const groups = new Map();
  for (const item of opened) { const key = JSON.stringify([item.account, item.journal]); groups.set(key, [...(groups.get(key) ?? []), item]); }
  for (const items of groups.values()) {
    const total = round(items.reduce((s, item) => s + item.value, 0));
    if (!total) continue;
    const entry = postEntry(next, { journal: items[0].journal, company, date, ref: 'Opening stock', lines: [{ account: items[0].account, debit: total }, { account_id: equity, credit: total }] });
    next = items.reduce((acc, item) => write(acc, 'stock.valuation.layer', item.id, { move_id: entry.id }), entry.db);
  }
  return next;
}

/** Open (and post) the stock of every stockable product that has quantities but no valuation layers yet. */
export function postOpeningStock(db, date = today()) {
  const ids = search(db, 'product').filter((p) => p.type === 'goods' && stockQuantity(db, p) > 0 && !layers(db, p.id).length).map((p) => p.id);
  return ids.length ? openingStock(db, ids, date) : db;
}

/** Product costing policy; categories are free text, so policy lives on the product. */
export function costMethod(db, productId) {
  const method = productProperty(db, product(db, productId), 'property_cost_method') ?? 'standard';
  if (!['standard', 'average', 'fifo'].includes(method)) throw new Error('Select a valid costing method');
  return method;
}

function valuationAccounts(db, p, company) {
  const journal = read(db, 'account.journal', productProperty(db, p, 'property_stock_journal'));
  return {
    account: stockAccount(db, p, 'valuation', company),
    journal: (journal && (journal.company_id ?? company) === company ? journal.code : null) || 'MISC',
  };
}

/** Post a layer once; periodic valuation creates no entry, and opening layers are posted when they are opened. */
/**
 * Posted valuation layers of the customer delivery that a return layer reverses (same product and sale line).
 * Source pickings and layers are read from `sourceDb`, so sync can resolve them from the stored state only.
 */
export function returnSourceLayers(db, layer, sourceDb = db) {
  const picking = layer?.picking_id && read(db, 'stock.picking', layer.picking_id);
  const original = picking?.return_of && read(sourceDb, 'stock.picking', picking.return_of);
  // The delivery a customer return reverses may itself be a return of a customer return (return-chain.js).
  const sourcePicking = original && toCustomer(sourceDb, original) && original.sale_id
    ? original
    : (toCustomer(sourceDb, picking) && picking.sale_id ? picking : null);
  if (layer?.kind !== 'in' || !sourcePicking) return [];
  const company = layer.company_id ?? 1;
  return (sourceDb.records['stock.valuation.layer'] ?? []).filter((source) => source.picking_id === sourcePicking.id
    && source.kind === 'out' && source.vacuum_of == null
    && source.product_id === layer.product_id && (source.company_id ?? 1) === company && source.move_id
    && !(layer.so_line != null && source.so_line != null && layer.so_line !== source.so_line)
    && !(layer.lot_id != null && source.lot_id != null && layer.lot_id !== source.lot_id));
}

/**
 * Odoo's location accounts (`stock.location.valuation_account_id`, stock_account stock_move.py
 * `_get_account_move_line_vals`): goods leaving a location with an account are credited to it, else goods
 * arriving at one are debited to it, as the counterpart of the stock valuation account. Scrap and inventory-loss
 * locations use it as their loss account, production locations as their production account; a count booked without a
 * transfer uses the company's adjustment location.
 * Without an account, the usual counterpart applies.
 */
function locationCounterpart(db, layer, picking, company) {
  const locations = picking ? [picking.location_id, picking.location_dest_id].map((id) => id && read(db, 'stock.location', id))
    : layer.kind === 'adjustment' ? [inventoryAdjustmentLocation(db, company, read(db, 'product', layer.product_id))] : [];
  for (const location of locations) {
    if (['inventory', 'production'].includes(location?.usage) && location.valuation_account_id) return configuredAccount(db, location.valuation_account_id, company, 'stock valuation', location.name || 'the location');
  }
  return null;
}

export function postValuation(db, layerId, counterpartRole) {
  const l = read(db, 'stock.valuation.layer', layerId);
  if (!l) throw new Error('Valuation layer not found');
  if (l.move_id || l.opening) return db;
  const diff = Number(l.price_difference) || 0;
  const compId = l.company_id ?? getActiveCompany() ?? 1;
  const line = (account, amount) => ({ account, ...(amount >= 0 ? { debit: amount } : { credit: -amount }) });
  const p = product(db, l.product_id);
  const defaultOutRole = productProperty(db, p, 'property_stock_account_output_categ_id', compId) ? 'output' : 'cogs';
  const picking = l.picking_id && read(db, 'stock.picking', l.picking_id);
  const original = picking?.return_of && read(db, 'stock.picking', picking.return_of);
  const customerFlow = (toCustomer(db, picking) && picking.sale_id)
    || (l.kind === 'in' && original && toCustomer(db, original) && original.sale_id);
  const angloSaxon = customerFlow && read(db, 'res.company', compId)?.anglo_saxon_accounting;
  if (isPeriodicValuation(db, p, compId) || (!l.value && !diff)) return db;
  // A customer return reverses the counterpart actually booked by its original delivery.
  const returnAccounts = new Map();
  const sources = angloSaxon ? returnSourceLayers(db, l) : [];
  for (const source of sources) {
    const entry = read(db, 'account.move', source.move_id);
    const target = (entry?.line_ids ?? []).find((item) => (Number(item.debit) || 0) - (Number(item.credit) || 0) > 0);
    if (target?.account_id) returnAccounts.set(target.account_id, (returnAccounts.get(target.account_id) ?? 0) + Math.abs(Number(source.value) || 0));
  }
  if (angloSaxon && !returnAccounts.size && resolveStockAccount(db, p, 'output', compId).error) throw new Error('Configure a Stock Interim (Delivered) account for anglo-saxon accounting');
  const { account: valuation, journal } = valuationAccounts(db, p, compId);
  const valuationAcc = read(db, 'account.account', valuation);
  let counterpart = l.counterpart;
  if (angloSaxon && !returnAccounts.size) counterpart = stockAccount(db, p, 'output', compId);
  if (returnAccounts.size) counterpart = returnAccounts.keys().next().value;
  if (!counterpart && !angloSaxon) counterpart = locationCounterpart(db, l, picking, compId);
  if (!counterpart && !counterpartRole) {
    if (l.kind === 'adjustment' && valuationAcc?.account_stock_expense_id) {
      counterpart = configuredAccount(db, valuationAcc.account_stock_expense_id, compId, 'stock expense', valuationAcc.name || valuationAcc.code || 'the valuation account');
    } else if (l.kind === 'revaluation' && valuationAcc?.account_stock_variation_id) {
      counterpart = configuredAccount(db, valuationAcc.account_stock_variation_id, compId, 'stock variation', valuationAcc.name || valuationAcc.code || 'the valuation account');
    }
  }
  counterpart ??= stockAccount(db, p, counterpartRole || (l.kind === 'in' ? 'input' : l.kind === 'out' ? defaultOutRole : 'price_difference'), compId);
  const totalCounterpart = -round(l.value + diff);
  const accounts = [...returnAccounts.entries()].filter(([, weight]) => weight > 0);
  const shares = accounts.length ? allocateCents(Math.abs(totalCounterpart), accounts.map(([, weight]) => weight)) : [];
  const counterpartLines = accounts.length ? accounts.map(([id], index) => line(id, Math.sign(totalCounterpart) * shares[index])) : [line(counterpart, totalCounterpart)];
  const lines = [line(valuation, l.value), ...counterpartLines, ...(diff ? [line(stockAccount(db, p, 'price_difference', compId), diff)] : [])];
  // The original delivery entries justify reusing an interim account archived since.
  const archivedOriginIds = returnAccounts.size ? sources.map((source) => source.move_id) : [];
  const entry = postEntry(db, { journal, company: compId, date: l.date, ref: l.reference || l.description, lines, archivedOriginIds });
  return write(entry.db, 'stock.valuation.layer', l.id, { move_id: entry.id });
}

/** Where a layer's transfer takes or puts its product; a transfer without a stock location uses the company's own. */
function transferPlaces(db, layer) {
  const picking = read(db, 'stock.picking', layer.picking_id);
  const lines = (picking?.move_ids ?? []).filter((m) => m.product_id === layer.product_id);
  return new Set([defaultStockLocationId(db, layer.company_id ?? 1), picking?.location_id, picking?.location_dest_id, ...lines.flatMap((m) => [m.location_id ?? picking.location_id, lineDestination(picking, m)])]);
}

function addLayer(db, vals, counterpartRole) {
  // Unset options stay out of the record so saved data round-trips through JSON.
  const result = create(db, 'stock.valuation.layer', Object.fromEntries(Object.entries({ company_id: companyOf(db), ...vals }).filter(([, v]) => v !== undefined)));
  const posted = postValuation(result.db, result.id, counterpartRole);
  const layer = read(posted, 'stock.valuation.layer', result.id);
  return layer.remaining_qty > 1e-8 ? vacuumNegativeStock(posted, layer) : posted;
}

const byValuationOrder = (a, b) => a.date.localeCompare(b.date) || a.id - b.id;

/** The account a layer's entry booked against the stock valuation account: the counterpart of the operation. */
function bookedCounterpart(db, layer) {
  const entry = layer.move_id && read(db, 'account.move', layer.move_id);
  if (!entry) return undefined;
  const valuation = valuationAccounts(db, product(db, layer.product_id), layer.company_id ?? 1).account;
  const side = (line) => (Number(line.debit) || 0) - (Number(line.credit) || 0);
  const lines = (entry.line_ids ?? []).filter((line) => line.account_id !== valuation && side(line) * (Number(layer.value) || 0) < 0)
    .sort((a, b) => Math.abs(side(b)) - Math.abs(side(a)));
  return lines[0]?.account_id;
}

/**
 * Odoo settles negative stock when goods arrive (stock_account `_run_fifo` replay, which re-costs the outgoing moves
 * of the oversold stack, and `_run_fifo_vacuum` before Odoo 18): the units that come in fill the oldest outgoing
 * layers still short of stock. Those units left at an estimate; the difference to what the arrival is worth is booked
 * on a layer of the same operation with no quantity and the same counterpart, so the stock account keeps the value of
 * what is on hand. `incoming` is the layer that brought the goods.
 */
function vacuumNegativeStock(db, incoming) {
  const company = incoming.company_id ?? 1;
  const lotId = incoming.lot_id ?? null;
  const open = (next, sign) => layers(next, incoming.product_id, company, lotId).filter((l) => sign * l.remaining_qty > 1e-8).sort(byValuationOrder);
  let next = db;
  for (const short of open(db, -1)) {
    let qty = short.remaining_qty;
    let left = round(short.remaining_value);
    let issued = 0;
    let worth = 0;
    for (const candidate of open(next, 1)) {
      if (qty > -1e-8) break;
      const take = Math.min(-qty, candidate.remaining_qty);
      const value = take >= candidate.remaining_qty - 1e-8 ? candidate.remaining_value : round(candidate.remaining_value * take / candidate.remaining_qty);
      const estimate = take >= -qty - 1e-8 ? -left : round(-left * take / -qty);
      next = write(next, 'stock.valuation.layer', candidate.id, { remaining_qty: Math.max(0, candidate.remaining_qty - take), remaining_value: round(candidate.remaining_value - value) });
      qty += take;
      left = round(left + estimate);
      issued += estimate;
      worth += value;
    }
    if (qty === short.remaining_qty) break;
    const settled = qty > -1e-8;
    next = write(next, 'stock.valuation.layer', short.id, { remaining_qty: settled ? 0 : qty, remaining_value: settled ? 0 : left });
    const correction = round(issued - worth);
    if (!correction) continue;
    next = addLayer(next, {
      product_id: short.product_id, ...(lotId != null ? { lot_id: lotId } : {}), company_id: company, date: incoming.date,
      reference: short.reference, description: `Revaluation of ${short.reference || short.description || 'a delivery'} (negative inventory)`,
      quantity: 0, unit_cost: 0, value: correction, kind: short.kind, picking_id: short.picking_id, so_line: short.so_line,
      counterpart: bookedCounterpart(next, short), vacuum_of: short.id,
    });
  }
  return next;
}

/**
 * Receive and increase stock. Standard costing always values at the standard price and books the gap to the
 * actual cost (purchase price, production cost, refund cost) as a variance, so the standard never drifts.
 * `pickingLine` is the index of the transfer line that moved the goods in `stock.picking.move_ids`, kept on the layer
 * as `picking_line` so each line reads back its own value (Odoo's layer `stock_move_id`).
 */
export function receive(db, productId, qty, unitCost, { date = today(), reference = '', counterpart, counterpart_role, pickingId, pickingLine, stockLine, company_id, lot_id, lot_name } = {}) {
  nonnegative(qty, 'Quantity');
  nonnegative(unitCost, 'Unit cost');
  if (!qty) throw new Error('Receive a positive quantity');
  const compId = company_id ?? stockLine?.company_id ?? companyOf(db);
  const lotIdBeforePrepare = resolveLotId(db, product(db, productId), { lot_id, lot_name, stockLine }, compId);
  let next = prepare(db, productId, date, compId);
  const p = product(next, productId);
  const lotId = p.lot_valuated ? (lotIdBeforePrepare ?? resolveLotId(next, p, { lot_id, lot_name, stockLine }, compId)) : null;
  const lot = lotId != null ? read(next, 'stock.lot', lotId) : null;
  const method = costMethod(next, productId);
  const standard = method === 'standard';

  const picking = pickingId ? read(next, 'stock.picking', pickingId) : null;
  const po = picking?.purchase_id
    ? read(next, 'purchase.order', picking.purchase_id)
    : (picking?.origin ? (next.records['purchase.order'] ?? []).find((o) => o.name === picking.origin) : null);

  let billedValue = 0;
  let billedQty = 0;
  if (po) {
    const priorReceivedQty = (next.records['stock.valuation.layer'] ?? []).filter((l) => {
      if (l.product_id !== productId || l.kind !== 'in' || (l.company_id ?? 1) !== compId) return false;
      const pick = l.picking_id && read(next, 'stock.picking', l.picking_id);
      return pick && (pick.purchase_id ? pick.purchase_id === po.id : pick.origin === po.name);
    }).reduce((s, l) => s + (Number(l.quantity) || 0), 0);

    const bills = (next.records['account.move'] ?? []).filter((b) =>
      b.move_type === 'in_invoice' &&
      b.state === 'posted' &&
      (b.company_id ?? 1) === compId &&
      (b.purchase_id === po.id || (b.invoice_origin || b.origin) === po.name)
    ).sort((a, b) => a.id - b.id);

    let skip = priorReceivedQty;
    let left = qty;
    for (const bill of bills) {
      const rate = invoiceCurrencyRate(next, bill);
      for (const line of bill.invoice_line_ids ?? []) {
        if (line.product_id !== productId) continue;
        const lineQty = Number(line.qty) || 0;
        if (lineQty <= 0) continue;
        const stockUom = p?.uom_id ?? uomForLegacy(next, p?.uom ?? 'unit')?.id;
        const stockQty = line.uom_id && stockUom ? convert(next, lineQty, line.uom_id, stockUom, { round: false }) : lineQty;
        if (stockQty <= 0) continue;
        const lineSub = round(subtotal(line) / rate);
        const unitPrice = lineSub / stockQty;
        const avail = Math.max(0, stockQty - skip);
        skip = Math.max(0, skip - stockQty);
        if (avail <= 0) continue;
        const take = Math.min(left, avail);
        billedValue += take * unitPrice;
        billedQty += take;
        left -= take;
        if (left <= 0) break;
      }
      if (left <= 0) break;
    }
  }

  const totalEffectiveValue = billedQty > 0 ? round(billedValue + (qty - billedQty) * unitCost) : round(qty * unitCost);
  const effectiveUnitCost = billedQty > 0 ? totalEffectiveValue / qty : unitCost;

  const cost = standard ? (Number(lot ? lot.cost : p.cost) || 0) : effectiveUnitCost;
  const value = round(qty * cost);
  if (method === 'average' && !p.lot_valuated) next = writeCost(next, productId, averageAfterIn(next, p, compId, value, qty));
  next = moveStock(next, [{ ...stockLine, ...(lotId != null ? { lot_id: lotId } : {}), product_id: productId, qty, company_id: compId }], 1);
  next = addLayer(next, { product_id: productId, ...(lotId != null ? { lot_id: lotId } : {}), date, reference, description: reference || 'Receipt',
    quantity: qty, unit_cost: cost, value, remaining_qty: qty, remaining_value: value,
    price_difference: standard ? totalEffectiveValue - value : 0, kind: 'in', counterpart, picking_id: pickingId, picking_line: pickingLine, so_line: stockLine?.so_line, location_id: stockLine?.location_id ?? undefined, company_id: compId }, counterpart_role);
  return settleCost(next, productId, lotId, compId, method);
}

/**
 * The average cost once `qty` units worth `value` come in. Odoo's `_run_avco`: when nothing is on hand, or less than
 * nothing (negative stock), the arrival sets the average; otherwise it is weighed with the stock.
 */
export function averageAfterIn(db, p, company, value, qty) {
  const owned = ownedQuantity(db, p, company);
  return owned < -1e-8 ? value / qty : (valueOf(layers(db, p.id, company)) + value) / (owned + qty);
}

/** What one unit of a company's stock is worth, or null with nothing on hand. */
function stockUnitCost(db, productId, company) {
  const ls = layers(db, productId, company);
  const qty = ls.reduce((s, l) => s + (Number(l.remaining_qty) || 0), 0);
  return qty > 1e-8 ? round(ls.reduce((s, l) => s + (Number(l.remaining_value) || 0), 0)) / qty : null;
}

/** The cost of units that arrive without a price. Companies share the product's stored cost, so each reads its own stock first. */
export const unpricedUnitCost = (db, p, company) => (costMethod(db, p.id) === 'standard' || p.lot_valuated ? null : stockUnitCost(db, p.id, company)) ?? (Number(p.cost) || 0);

/**
 * The unit costs a movement leaves behind. A FIFO product costs what its stock is worth per unit, and with nothing on
 * hand what its last receipt cost (Odoo _update_standard_price); lot-valued products follow their lots.
 */
function settleCost(db, productId, lotId, company, method) {
  if (product(db, productId).lot_valuated) return syncLotAndProductCosts(db, productId, lotId, company, method, lotOps);
  if (method !== 'fifo') return db;
  const ls = layers(db, productId, company);
  const cancelled = new Set(ls.map((l) => l.reversed_layer_id).filter(Boolean));
  const lastIn = ls.filter((l) => l.kind === 'in' && l.quantity > 0 && !cancelled.has(l.id)).at(-1);
  const cost = stockUnitCost(db, productId, company) ?? lastIn?.unit_cost;
  return cost == null ? db : writeCost(db, productId, Number(cost) || 0);
}

/**
 * Take `qty` units out of a company's valued stock. Odoo 20 lets stock go negative (`stock.quant._update_available_quantity`
 * has no floor): whatever the stock on hand cannot cover is valued like the next unit would be (stock_account
 * `_get_fifo_value`: FIFO at the unit cost of the last receipt taken, else the product cost; average and standard at the
 * product cost) and stays open on the outgoing layer as a negative remaining quantity, which the next receipt settles
 * (see vacuumNegativeStock). Returns the value taken and that shortfall.
 */
function consume(db, productId, qty, method, company = companyOf(db), lotId = null) {
  const p = product(db, productId);
  const available = layers(db, productId, company, lotId).filter((l) => l.remaining_qty > 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const owned = lotId != null ? available.reduce((s, l) => s + l.remaining_qty, 0) : ownedQuantity(db, p, company);
  const remainingValue = round(available.reduce((s, l) => s + l.remaining_value, 0));
  const stdCost = lotId != null ? (Number(read(db, 'stock.lot', lotId)?.cost) || 0) : (Number(p.cost) || 0);
  // What the open layers hold, which a caller may already have drawn on before the quants follow.
  const onHand = available.reduce((s, l) => s + l.remaining_qty, 0);
  const shortQty = qty - Math.max(0, Math.min(qty, owned, onHand));
  if (shortQty > 1e-8) return consumeBeyondStock(db, { available, onHand, remainingValue, stdCost, qty, shortQty, method });
  let next = db;
  let left = qty;
  let value = 0;
  let weight = 0;
  const target = Math.abs(qty - owned) < 1e-8 ? remainingValue : round(qty * (method === 'average' ? remainingValue / owned : stdCost));
  for (const [i, l] of available.entries()) {
    const take = method === 'fifo' ? Math.min(left, l.remaining_qty) : l.remaining_qty * qty / owned;
    weight += remainingValue ? l.remaining_value / remainingValue : l.remaining_qty / owned;
    const amount = method !== 'fifo'
      ? round((i === available.length - 1 ? target : round(target * weight)) - value)
      : take >= l.remaining_qty - 1e-8 ? l.remaining_value : round(l.remaining_value * take / l.remaining_qty);
    next = write(next, 'stock.valuation.layer', l.id, { remaining_qty: Math.max(0, l.remaining_qty - take), remaining_value: round(l.remaining_value - amount) });
    value += amount;
    left -= take;
    if (method === 'fifo' && left <= 1e-8) break;
  }
  return { db: next, value: round(value), shortQty: 0, shortValue: 0 };
}

/** Everything on hand leaves, and the units missing are valued at the price the next one would have. */
function consumeBeyondStock(db, { available, onHand, remainingValue, stdCost, qty, shortQty, method }) {
  const last = available.at(-1);
  const unit = method === 'fifo' ? (last ? last.remaining_value / last.remaining_qty : stdCost)
    : method === 'average' && onHand > 1e-8 ? remainingValue / onHand : stdCost;
  const value = method === 'standard' ? round(qty * stdCost) : round(remainingValue + shortQty * unit);
  const next = available.reduce((acc, l) => write(acc, 'stock.valuation.layer', l.id, { remaining_qty: 0, remaining_value: 0 }), db);
  return { db: next, value, shortQty, shortValue: round(value - remainingValue) };
}

/** What an outgoing layer still owes when it took more than the stock on hand. */
const shortfall = (used) => (used.shortQty > 1e-8 ? { remaining_qty: -used.shortQty, remaining_value: -used.shortValue } : {});

/** Deliver at FIFO/average/standard cost; a delivery beyond the stock on hand leaves the shortfall open on its layer (Odoo 20 negative stock). */
export function deliver(db, productId, qty, { date = today(), reference = '', counterpart, counterpart_role, pickingId, pickingLine, stockLine, company_id, lot_id, lot_name } = {}) {
  nonnegative(qty, 'Quantity');
  if (!qty) throw new Error('Deliver a positive quantity');
  const compId = company_id ?? stockLine?.company_id ?? companyOf(db);
  const lotIdBeforePrepare = resolveLotId(db, product(db, productId), { lot_id, lot_name, stockLine }, compId);
  const next = prepare(db, productId, date, compId);
  const p = product(next, productId);
  const lotId = p.lot_valuated ? (lotIdBeforePrepare ?? resolveLotId(next, p, { lot_id, lot_name, stockLine }, compId)) : null;
  const method = costMethod(next, productId);
  const used = consume(next, productId, qty, method, compId, lotId);
  const value = used.value;
  const stocked = moveStock(used.db, [{ ...stockLine, ...(lotId != null ? { lot_id: lotId } : {}), product_id: productId, qty, company_id: compId }], -1);
  let out = addLayer(stocked, { product_id: productId, ...(lotId != null ? { lot_id: lotId } : {}), date, reference, description: reference || 'Delivery',
    quantity: -qty, unit_cost: value / qty, value: -value, ...shortfall(used), kind: 'out', counterpart, picking_id: pickingId, picking_line: pickingLine, so_line: stockLine?.so_line, location_id: stockLine?.location_id ?? undefined, company_id: compId }, counterpart_role);
  out = settleCost(out, productId, lotId, compId, method);
  return { db: out, value };
}

/** Undo a particular receipt, not whichever stock FIFO or average costing would deliver today.
 * Once any of the receipt has been consumed or revalued, cancellation requires manual reconciliation. */
export function reverseReceipt(db, layerId, { reference = '', company_id } = {}) {
  const l = read(db, 'stock.valuation.layer', layerId);
  const company = company_id ?? companyOf(db);
  if (!l || l.kind !== 'in' || (l.company_id ?? 1) !== company || !(l.quantity > 0)) throw new Error('Original return valuation layer was not found');
  if (Math.abs(l.remaining_qty - l.quantity) > 1e-8 || round(l.remaining_value - l.value) !== 0) throw new Error('Returned stock has been consumed or revalued; reconcile it before cancellation');
  const date = today();
  let next = prepare(db, l.product_id, date, company);
  const p = product(next, l.product_id);
  if (stockQuantity(next, p, company) + 1e-8 < l.quantity) throw new Error('Not enough stock to cancel return');
  next = write(next, 'stock.valuation.layer', l.id, { remaining_qty: 0, remaining_value: 0 });
  const lotValued = p.lot_valuated && l.lot_id != null ? { lot_id: l.lot_id } : {};
  next = moveStock(next, [{ product_id: p.id, ...(l.lot_id != null ? { lot_id: l.lot_id } : {}), qty: l.quantity, company_id: company }], -1);
  if (!p.lot_valuated && costMethod(next, p.id) === 'average') {
    const qty = ownedQuantity(next, product(next, p.id), company);
    if (qty > 1e-8) next = writeCost(next, p.id, round(valueOf(layers(next, p.id, company)) - l.value) / qty);
  }
  let move_id;
  if (l.move_id) {
    const move = read(next, 'account.move', l.move_id);
    const journal = move && read(next, 'account.journal', move.journal_id);
    if (!move || move.state !== 'posted' || !journal || (move.company_id ?? 1) !== company) throw new Error('Original return valuation entry was not found');
    const result = postEntry(next, { journal: journal.code, journal_id: journal.id, company, date, ref: reference, lines: move.line_ids.map((line) => ({ ...line, debit: line.credit, credit: line.debit })) });
    next = result.db;
    move_id = result.id;
  }
  const out = create(next, 'stock.valuation.layer', { product_id: p.id, ...lotValued, company_id: company, date, reference, description: reference || 'Return cancellation', quantity: -l.quantity, unit_cost: l.unit_cost, value: -l.value, kind: 'out', reversed_layer_id: l.id, ...(move_id ? { move_id } : {}) }).db;
  return p.lot_valuated && l.lot_id == null ? out : settleCost(out, p.id, l.lot_id ?? null, company, costMethod(out, p.id));
}

/** Move goods once, retaining quantity-only behavior for periodic products. */
export function moveValued(db, lines, sign, options = {}) {
  const compId = options.company_id ?? options.stockLine?.company_id ?? companyOf(db);
  return lines.reduce((next, l) => {
    const p = read(next, 'product', l.product_id);
    const qty = Number(l.qty) || 0;
    if (!p || p.type !== 'goods' || !qty || !sign) return next;
    const spec = { ...options, company_id: compId, ...l.valuation_options, stockLine: { company_id: compId, ...l, ...options.stockLine } };
    return sign > 0 ? receive(next, p.id, qty, l.unit_cost ?? unpricedUnitCost(next, p, spec.company_id), spec) : deliver(next, p.id, qty, spec).db;
  }, db);
}

/** Capitalize an already-posted additional cost without posting it twice. */
export function capitalizeStock(db, productId, amount, { date = today(), reference = '', moveId, company_id, lot_id, lot_name, stockLine } = {}) {
  nonnegative(amount, 'Additional cost');
  amount = round(amount);
  const compId = company_id ?? companyOf(db);
  const lotIdBeforePrepare = resolveLotId(db, product(db, productId), { lot_id, lot_name, stockLine }, compId);
  let next = prepare(db, productId, date, compId);
  const p = product(next, productId);
  const lotId = p.lot_valuated ? (lotIdBeforePrepare ?? resolveLotId(next, p, { lot_id, lot_name, stockLine }, compId)) : null;
  const remaining = layers(next, productId, compId, lotId).filter((l) => l.remaining_qty > 0);
  const owned = lotId != null ? remaining.reduce((s, l) => s + l.remaining_qty, 0) : ownedQuantity(next, p, compId);
  if (!(owned > 0)) throw new Error('Stock is required to capitalize additional costs');
  const shares = remaining.length ? allocateCents(amount, remaining.map((l) => l.remaining_qty)) : [];
  for (const [i, l] of remaining.entries()) {
    next = write(next, 'stock.valuation.layer', l.id, { remaining_value: round(l.remaining_value + shares[i]) });
  }
  if (!p.lot_valuated) next = writeCost(next, p.id, round((Number(p.cost) || 0) + amount / owned));
  next = create(next, 'stock.valuation.layer', { product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}), company_id: compId, date, reference, description: reference,
    quantity: 0, value: amount, unit_cost: 0, kind: 'landed', move_id: moveId }).db;
  return settleCost(next, p.id, lotId, compId, costMethod(next, p.id));
}

/** The figures of a cost change, kept on its layer and repeated by the server. */
export const COST_CHANGE_KEYS = ['value_adjustment', 'adjusted_qty', 'old_unit_cost', 'new_unit_cost', 'old_value', 'new_value'];
/** What a cost change did: the quantity it priced, the unit cost and value before and after, and who did it. */
export const costChange = (qty, oldValue, newValue, newUnitCost = null) => ({
  adjusted_qty: qty,
  // Negative stock has a unit cost too: its value and quantity are both below zero.
  old_unit_cost: Math.abs(qty) > 1e-8 ? round(oldValue) / qty : 0,
  new_unit_cost: newUnitCost ?? (Math.abs(qty) > 1e-8 ? round(newValue) / qty : 0),
  old_value: round(oldValue), new_value: round(newValue), done_by: currentAuthor(),
});

/**
 * Every open unit takes `unitCost`, whatever it came in or left at: FIFO then issues each one at it. Layers keep their
 * sign: those on hand are worth their quantity at the new cost, those short of stock owe theirs, and together they come
 * to `target` (the stock quantity at the new cost), to the cent.
 */
function priceOpenLayers(db, open, target, unitCost) {
  const onHand = open.filter((l) => l.remaining_qty > 0);
  const owing = open.filter((l) => l.remaining_qty < 0);
  const owed = !onHand.length ? target : owing.length ? round(owing.reduce((s, l) => s + l.remaining_qty, 0) * unitCost) : 0;
  let next = db;
  for (const [group, amount] of [[onHand, round(target - owed)], [owing, owed]]) {
    if (!group.length) continue;
    const shares = allocateCents(amount, group.map((l) => Math.abs(l.remaining_qty)));
    for (const [i, l] of group.entries()) next = write(next, 'stock.valuation.layer', l.id, { remaining_value: shares[i] });
  }
  return next;
}

/** Set on-hand value to quantity times the new cost without rewriting historical layer values. */
export function revalue(db, productId, newUnitCost, { date = today(), company_id, lot_id = null, description = 'Stock revaluation' } = {}) {
  nonnegative(newUnitCost, 'Unit cost');
  if (lot_id == null && product(db, productId).lot_valuated) {
    return revalueLotValuatedProduct(db, productId, newUnitCost, { date, company_id, description }, lotOps);
  }
  const company = company_id ?? companyOf(db);
  let next = prepare(db, productId, date, company);
  const p = product(next, productId);
  const ls = layers(next, productId, company, lot_id);
  // Negative stock is priced again too (Odoo's product.value keeps the quantity, below zero or not): every open layer,
  // on hand or short, takes the new cost.
  const remaining = ls.filter((l) => Math.abs(l.remaining_qty) > 1e-8);
  const qty = lot_id != null ? remaining.reduce((s, l) => s + l.remaining_qty, 0) : ownedQuantity(next, p, company);
  const target = round(qty * newUnitCost);
  const oldValue = remaining.reduce((s, l) => s + l.remaining_value, 0);
  next = priceOpenLayers(next, remaining, target, newUnitCost);
  next = lot_id != null ? setLotCost(next, lot_id, newUnitCost) : writeCost(next, productId, newUnitCost);
  return addLayer(next, { product_id: productId, ...(lot_id != null ? { lot_id } : {}), date, quantity: 0, unit_cost: newUnitCost,
    value: round(target - (lot_id != null ? oldValue : valueOf(ls))), description, kind: 'revaluation', company_id: company,
    ...costChange(qty, lot_id != null ? oldValue : valueOf(ls), target, newUnitCost) });
}

/** Companies whose stock of a product is valued: its own company, or every company for a shared product. */
function valuedCompanyIds(db, p) {
  const ids = (db.records['res.company'] ?? []).map((company) => company.id);
  if (p.company_id) return [p.company_id];
  return ids.length ? ids : [1];
}

/** The same database with a product's cost replaced in place, without the write hooks. */
const withStoredCost = (db, productId, cost) => ({ ...db, records: { ...db.records, product: db.records.product.map((p) => (p.id === productId ? { ...p, cost } : p)) } });

/**
 * Odoo's `_change_standard_price`: editing the cost of a product, under any costing method, revalues the stock on
 * hand to quantity times the new cost, posted as a revaluation. Stock without
 * layers is first opened at the cost it had before the edit, so only the change is revalued. Mizan keeps one
 * cost for a product shared by several companies, so the stock of each company that holds it is revalued.
 */
export function revalueCostChange(db, before, after, { date = today() } = {}) {
  if (systemCostWrites || !before || after?.type !== 'goods') return db;
  const oldCost = Number(before.cost) || 0;
  const cost = Number(after.cost) || 0;
  if (oldCost === cost) return db;
  if (after.lot_valuated) {
    let next = db;
    for (const company of valuedCompanyIds(next, after)) {
      if (ownedQuantity(next, product(next, after.id), company) > 1e-8 && !layers(next, after.id, company).length) {
        next = withStoredCost(prepare(withStoredCost(next, after.id, oldCost), after.id, date, company), after.id, cost);
      }
    }
    return revalueLotValuatedProduct(next, after.id, cost, { date, description: `Cost update from ${oldCost} to ${cost}` }, lotOps);
  }
  let next = db;
  for (const company of valuedCompanyIds(db, after)) {
    const qty = ownedQuantity(next, product(next, after.id), company);
    const ls = layers(next, after.id, company);
    // Negative stock is revalued like stock on hand, once it has layers to carry the change.
    if (!(qty > 1e-8) && !(qty < -1e-8 && ls.length)) continue;
    if (ls.length) {
      if (!round(round(qty * cost) - ls.reduce((sum, l) => sum + (Number(l.remaining_value) || 0), 0))) continue;
    } else {
      next = withStoredCost(prepare(withStoredCost(next, after.id, oldCost), after.id, date, company), after.id, cost);
    }
    next = revalue(next, after.id, cost, { date, company_id: company, description: `Cost update from ${oldCost} to ${cost}` });
  }
  return next;
}

/** Layers of one company in the order they happened. */
export const history = (db, productId, company, lotId = null) => layers(db, productId, company, lotId).slice().sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);

/**
 * The layers a costing method is replayed over. Corrections posted by earlier method changes are left out: they
 * carry the previous method's value, not a stock movement.
 */
const replayInputs = (ls) => ls.filter((l) => !l.method_change);

/**
 * Average cost replayed over the whole layer history: the stock value it leaves on hand. A layer that revalued one
 * lot of the product moves the value by its amount; any other revaluation set the price of everything on hand.
 */
function replayAverage(ls) {
  const byId = new Map(ls.map((l) => [l.id, l]));
  let qty = 0;
  let value = 0;
  for (const l of replayInputs(ls)) {
    const q = Number(l.quantity) || 0;
    const amount = Number(l.value) || 0;
    if (q > 0) value += amount;
    // A cancelled receipt takes back what that receipt brought in; any other issue leaves at the average.
    else if (q < 0) value -= l.reversed_layer_id ? Number(byId.get(l.reversed_layer_id)?.value) || 0 : qty > 1e-8 ? value * Math.min(-q, qty) / qty : 0;
    else value = l.kind === 'revaluation' ? (l.lot_id != null ? Math.max(value + amount, 0) : qty * (Number(l.unit_cost) || 0)) : value + amount;
    qty = Math.max(qty + q, 0);
    if (qty <= 1e-8) value = 0;
  }
  return value;
}

/** Take `qty` units from the oldest receipts of a FIFO queue. */
function takeOldest(queue, qty) {
  let left = qty;
  return queue.map((item) => {
    const take = Math.min(left, item.qty);
    left -= take;
    return take > 0 ? { ...item, qty: item.qty - take, value: item.value * (item.qty - take) / item.qty } : item;
  }).filter((item) => item.qty > 1e-8);
}

/**
 * Add a landed cost to a FIFO queue: on the receipt it was booked for, and over the whole stock when it names none.
 * A receipt that FIFO has already issued takes its landed cost with it.
 */
function landOnQueue(queue, l) {
  const own = (item) => !l.picking_id || item.picking_id === l.picking_id;
  const total = queue.filter(own).reduce((sum, item) => sum + item.qty, 0);
  return total > 1e-8 ? queue.map((item) => (own(item) ? { ...item, value: item.value + (Number(l.value) || 0) * item.qty / total } : item)) : queue;
}

/** FIFO replayed over the whole layer history: the receipts still on hand, with their quantity and value. */
function replayFifo(ls) {
  return replayInputs(ls).reduce((queue, l) => {
    const q = Number(l.quantity) || 0;
    if (q > 0) return [...queue, { id: l.id, picking_id: l.picking_id, lot_id: l.lot_id ?? null, qty: q, value: Number(l.value) || 0 }];
    if (q < 0) return queue.some((item) => item.id === l.reversed_layer_id) ? queue.filter((item) => item.id !== l.reversed_layer_id) : takeOldest(queue, -q);
    if (l.kind === 'revaluation') {
      return queue.map((item) => (l.lot_id == null || item.lot_id === l.lot_id ? { ...item, value: item.qty * (Number(l.unit_cost) || 0) } : item));
    }
    return landOnQueue(queue, l);
  }, []);
}

/** What each open layer of one company holds under the product's costing method: a map of layer id to its remaining quantity and value. */
function methodPlan(ls, method, unitCost) {
  if (method === 'fifo') {
    const queue = replayFifo(ls);
    if (!queue.length) return new Map();
    const weights = queue.some((item) => item.value > 0) ? queue.map((item) => Math.max(item.value, 0)) : queue.map((item) => item.qty);
    const shares = allocateCents(round(queue.reduce((sum, item) => sum + item.value, 0)), weights);
    return new Map(queue.map((item, i) => [item.id, { remaining_qty: item.qty, remaining_value: shares[i] }]));
  }
  const onHand = ls.filter((l) => l.remaining_qty > 1e-8);
  if (!onHand.length) return new Map();
  const total = method === 'average' ? replayAverage(ls) : onHand.reduce((sum, l) => sum + l.remaining_qty, 0) * unitCost;
  const shares = allocateCents(round(total), onHand.map((l) => l.remaining_qty));
  return new Map(onHand.map((l, i) => [l.id, { remaining_qty: l.remaining_qty, remaining_value: shares[i] }]));
}

/**
 * Odoo's `_correct_inventory_valuation` and `_update_standard_price` after a costing method change: the stock on
 * hand is valued again with the new method (average and FIFO replayed over the product's layer history, standard
 * at the standard price) and the product cost follows. Posted history is not rewritten: the difference is posted
 * once, on the change date, as a revaluation. The companies that share a product share its cost, so FIFO stock
 * moving to standard takes one price: the average of all of it.
 */
export function correctCostMethodChange(db, productId, fromMethod, { date = today() } = {}) {
  const to = costMethod(db, productId);
  if (to === fromMethod) return db;
  if (product(db, productId).lot_valuated) {
    return correctLotValuatedMethodChange(db, productId, fromMethod, { date }, lotOps);
  }
  const companies = valuedCompanyIds(db, product(db, productId)).filter((company) => ownedQuantity(db, product(db, productId), company) > 1e-8);
  if (!companies.length) return db;
  let next = companies.reduce((acc, company) => prepare(acc, productId, date, company), db);
  const totals = (key) => companies.reduce((sum, company) => sum + layers(next, productId, company).reduce((s, l) => s + (Number(l[key]) || 0), 0), 0);
  const price = fromMethod === 'fifo' ? round(totals('remaining_value')) / totals('remaining_qty') : Number(product(next, productId).cost) || 0;
  const changes = [];
  for (const company of companies) {
    const ls = history(next, productId, company);
    const plan = methodPlan(ls, to, price);
    const target = round([...plan.values()].reduce((sum, item) => sum + item.remaining_value, 0));
    for (const l of ls) {
      const want = plan.get(l.id) ?? { remaining_qty: 0, remaining_value: 0 };
      if (Math.abs(want.remaining_qty - l.remaining_qty) > 1e-8 || round(want.remaining_value - l.remaining_value) !== 0) next = write(next, 'stock.valuation.layer', l.id, want);
    }
    const qty = ls.reduce((sum, l) => sum + (Number(l.remaining_qty) || 0), 0);
    changes.push({ company, qty, old: valueOf(ls), target, value: round(target - valueOf(ls)) });
  }
  const cost = to === 'standard' ? price : round(totals('remaining_value')) / totals('remaining_qty');
  next = writeCost(next, productId, cost);
  for (const { company, qty, old, target, value } of changes) {
    if (value) next = addLayer(next, { product_id: productId, date, quantity: 0, unit_cost: cost, value, method_change: true,
      description: `Costing method changed from ${fromMethod} to ${to}`, kind: 'revaluation', company_id: company, ...costChange(qty, old, target, cost) });
  }
  return next;
}


function descendantIds(db, model, rootIds) {
  const ids = new Set((Array.isArray(rootIds) ? rootIds : [rootIds]).map(Number).filter(Boolean));
  if (!ids.size) return ids;
  const rows = search(db, model);
  let size;
  do {
    size = ids.size;
    for (const row of rows) {
      if (row.parent_id && ids.has(row.parent_id)) ids.add(row.id);
    }
  } while (size !== ids.size);
  return ids;
}

function resolveValuationScope(db, {
  companyId,
  categoryId,
  productId,
  warehouseId,
  locationId,
} = {}) {
  const comp = companyId === 'all'
    ? 'all'
    : (companyId != null && companyId !== '' ? Number(companyId) : companyOf(db));

  const catIds = Array.isArray(categoryId)
    ? categoryId.map(Number).filter(Boolean)
    : (categoryId != null && categoryId !== '' ? [Number(categoryId)] : null);

  const prodIds = Array.isArray(productId)
    ? productId.map(Number).filter(Boolean)
    : (productId != null && productId !== '' ? [Number(productId)] : null);

  const whId = warehouseId != null && warehouseId !== '' ? Number(warehouseId) : null;
  const locId = locationId != null && locationId !== '' ? Number(locationId) : null;

  const allowedCatIds = catIds?.length ? descendantIds(db, 'product.category', catIds) : null;

  let allowedLocIds = null;
  if (whId != null || locId != null) {
    let whLocs = null;
    if (whId != null) {
      const wh = read(db, 'stock.warehouse', whId);
      if (!wh) {
        whLocs = new Set();
      } else {
        const locFields = ['lot_stock_id', 'wh_input_stock_loc_id', 'wh_qc_stock_loc_id', 'wh_pack_stock_loc_id', 'wh_output_stock_loc_id'];
        const root = wh.lot_stock_id ? read(db, 'stock.location', wh.lot_stock_id)?.parent_id : null;
        whLocs = descendantIds(db, 'stock.location', [root, ...locFields.map((f) => wh[f])].filter(Boolean));
      }
    }
    const explicitLocs = locId != null ? descendantIds(db, 'stock.location', locId) : null;
    const rawLocs = whLocs && explicitLocs
      ? new Set([...explicitLocs].filter((id) => whLocs.has(id)))
      : (whLocs ?? explicitLocs);
    allowedLocIds = new Set([...rawLocs].filter((id) => read(db, 'stock.location', id)?.usage === 'internal'));
  }

  return { comp, prodIds, allowedCatIds, whId, locId, allowedLocIds };
}

/** Per-product layer totals at a date, including implicit legacy opening stock until first valued. */
export function valuationReport(db, {
  at = today(),
  companyId,
  categoryId,
  productId,
  warehouseId,
  locationId,
} = {}) {
  const { comp, prodIds, allowedCatIds, allowedLocIds } = resolveValuationScope(db, {
    companyId,
    categoryId,
    productId,
    warehouseId,
    locationId,
  });

  const products = search(db, 'product').filter((p) => {
    if (p.type !== 'goods') return false;
    if (comp !== 'all' && p.company_id && p.company_id !== comp) return false;
    if (prodIds && !prodIds.includes(p.id)) return false;
    if (allowedCatIds && !allowedCatIds.has(p.categ_id)) return false;
    return true;
  });

  let quantsByProduct = null;
  if (allowedLocIds) {
    quantsByProduct = new Map();
    for (const q of db.records['stock.quant'] ?? []) {
      if (!allowedLocIds.has(q.location_id) || !valuedQuant(db, q)) continue;
      const cId = q.company_id ?? 1;
      if (comp !== 'all' && cId !== comp) continue;
      let compMap = quantsByProduct.get(q.product_id);
      if (!compMap) {
        compMap = new Map();
        quantsByProduct.set(q.product_id, compMap);
      }
      compMap.set(cId, (compMap.get(cId) ?? 0) + (q.quantity || 0));
    }
  }

  const rows = {};
  for (const p of products) {
    if (allowedLocIds) {
      // Mirrors Odoo's stock_account product value with warehouse/location context:
      // quantity is the sum of stock.quant quantities in the allowed internal locations
      // (omitting products with no quantity there), and value is the sum across companies
      // of each company's selected quantity × that company's unit cost at the valuation date
      // (falling back to product cost when no layers exist for that company).
      const qtyByComp = quantsByProduct.get(p.id);
      if (!qtyByComp) continue;
      let qty = 0;
      let value = 0;
      let unavailable = false;
      for (const [cId, compQty] of qtyByComp) {
        if (Math.abs(compQty) <= 1e-8) continue;
        const compAll = layers(db, p.id, cId);
        let unitCost;
        if (compAll.length) {
          const compLs = compAll.filter((l) => l.date <= at);
          const layerQty = quantity(compLs);
          unitCost = layerQty ? valueOf(compLs) / layerQty : 0;
        } else {
          if (at < today()) { unavailable = true; break; }
          unitCost = Number(p.cost) || 0;
        }
        qty += compQty;
        value = round(value + round(compQty * unitCost));
      }
      if (unavailable) { rows[p.id] = { qty: null, value: null, unitCost: null }; continue; }
      if (Math.abs(qty) <= 1e-8) continue;
      rows[p.id] = { qty, value, unitCost: value / qty };
    } else {
      const all = layers(db, p.id, comp);
      const ls = all.filter((l) => l.date <= at);
      if (all.some((l) => l.opening && l.date !== '0001-01-01' && l.date > at)) { rows[p.id] = { qty: null, value: null, unitCost: null }; continue; }
      const legacyQty = all.length ? 0 : stockQuantity(db, p, comp);
      // Unvalued legacy stock has no history, so its quantity at a past date is unknown.
      if (!all.length && legacyQty && at < today()) { rows[p.id] = { qty: null, value: null, unitCost: null }; continue; }
      const qty = all.length ? quantity(ls) : legacyQty;
      const value = all.length ? valueOf(ls) : round(qty * (Number(p.cost) || 0));
      rows[p.id] = { qty, value, unitCost: qty ? value / qty : 0 };
    }
  }
  return rows;
}

// The legacy unit lookup scans every unit record, so a caller can memoize it for the length of one report.
const resolveProductUomKey = (db, p, legacyUomIds = new Map()) => {
  if (p?.uom_id != null) return p.uom_id;
  const code = p?.uom ?? 'unit';
  if (!legacyUomIds.has(code)) legacyUomIds.set(code, uomForLegacy(db, code)?.id);
  return legacyUomIds.get(code) ?? code;
};
const cleanQty = (qty) => (Math.abs(qty) <= 1e-8 ? 0 : Number(qty.toPrecision(12)));

/**
 * Group a `valuationReport` result by product category (full path), preserving value subtotals
 * always and quantity subtotals only when all products in the group share a UoM and none are unavailable.
 * A category whose members all lack a known value is unavailable (value null), not worth zero.
 */
export function valuationByCategory(report, db) {
  if (!report || typeof report !== 'object') return [];
  const groups = new Map();
  // The category path walks the category tree and the legacy unit lookup scans every unit record;
  // both are memoized for the length of this call so a long report does not rescan them per product.
  const categoryLabels = new Map();
  const legacyUomIds = new Map();
  const categoryLabel = (cat) => {
    if (!categoryLabels.has(cat.id)) categoryLabels.set(cat.id, categoryPath(db, cat.id) || cat.name || 'Undefined');
    return categoryLabels.get(cat.id);
  };
  for (const [rawId, v] of Object.entries(report)) {
    if (!v) continue;
    if (v.qty !== null && Math.abs(v.qty) <= 1e-8 && Math.abs(Number(v.value) || 0) <= 1e-8) continue;
    const id = Number(rawId);
    const p = read(db, 'product', id);
    const cat = p?.categ_id ? read(db, 'product.category', p.categ_id) : null;
    const categId = cat ? cat.id : null;
    const name = cat ? categoryLabel(cat) : 'Undefined';
    const key = categId == null ? 'none' : String(categId);
    if (!groups.has(key)) groups.set(key, { categ_id: categId, name, items: [] });
    groups.get(key).items.push({
      id,
      product_id: id,
      name: p?.name ?? '',
      default_code: p?.default_code ?? '',
      uom_key: resolveProductUomKey(db, p, legacyUomIds),
      qty: v.qty,
      value: v.value,
      unitCost: v.unitCost,
    });
  }

  return [...groups.values()]
    .sort((a, b) => {
      if (a.categ_id == null && b.categ_id != null) return 1;
      if (a.categ_id != null && b.categ_id == null) return -1;
      return a.name.localeCompare(b.name) || (a.categ_id ?? 0) - (b.categ_id ?? 0);
    })
    .map(({ categ_id, name, items }) => {
      const sortedProducts = [...items]
        .sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || a.name.localeCompare(b.name) || a.id - b.id)
        .map(({ uom_key: _uomKey, ...rest }) => rest);
      const hasUnavailable = items.some((item) => item.qty === null);
      const sharedUom = new Set(items.map((item) => item.uom_key)).size === 1;
      const qty = hasUnavailable || !sharedUom
        ? null
        : cleanQty(items.reduce((s, item) => s + item.qty, 0));
      // No known member value means the category total is unavailable, not zero; a mixed category
      // keeps the subtotal of the members that do have a value.
      const hasKnownValue = items.some((item) => item.value != null);
      const value = hasKnownValue ? round(items.reduce((s, item) => s + (Number(item.value) || 0), 0)) : null;
      return {
        categ_id,
        name,
        value,
        qty,
        products: sortedProducts,
      };
    });
}

/**
 * Return `stock.valuation.layer` records for `productId` filtered to `date <= at`,
 * company scope, and optional warehouse/location filters, ordered chronologically.
 * Layers without location metadata (opening stock) stay in the list: a filtered report values
 * the selected quantity from the company-wide layer cost, so those layers are part of its basis.
 */
export function valuationProductLayers(db, productId, {
  at = today(),
  companyId,
  warehouseId,
  locationId,
} = {}) {
  const id = Number(productId);
  if (!id) return [];
  const { comp, whId, allowedLocIds } = resolveValuationScope(db, {
    companyId,
    warehouseId,
    locationId,
  });
  // Same date predicate as valuationReport: a layer counts only once it is dated on or before the report date.
  const dateFiltered = (db.records['stock.valuation.layer'] ?? [])
    .filter((l) => l.product_id === id && (comp === 'all' || (l.company_id ?? 1) === comp) && l.date <= at)
    .sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')) || a.id - b.id);

  if (!allowedLocIds) return dateFiltered;

  const productQuants = (db.records['stock.quant'] ?? []).filter(
    (q) => q.product_id === id && (comp === 'all' || (q.company_id ?? 1) === comp) && Math.abs(q.quantity || 0) > 1e-8 && valuedQuant(db, q),
  );
  const allStockInScope = productQuants.length > 0 && productQuants.every((q) => allowedLocIds.has(q.location_id));

  return dateFiltered.filter((l) => {
    if (l.location_id != null) return allowedLocIds.has(l.location_id);
    if (l.warehouse_id != null) {
      if (whId != null && l.warehouse_id !== whId) return false;
      const whLocs = resolveValuationScope(db, { warehouseId: l.warehouse_id }).allowedLocIds;
      return [...whLocs].some((loc) => allowedLocIds.has(loc));
    }
    if (l.picking_id != null) {
      const pick = read(db, 'stock.picking', l.picking_id);
      if (!pick) return allStockInScope;
      const lineLocs = [...new Set((pick.move_ids ?? []).filter((m) => m.product_id === l.product_id)
        .map((m) => (l.kind === 'out' ? m.location_id ?? pick.location_id : lineDestination(pick, m))).filter(Boolean))];
      const locs = lineLocs.length ? lineLocs : (l.kind === 'out' ? [pick.location_id] : [pick.location_dest_id]).filter(Boolean);
      if (locs.length) return locs.some((loc) => allowedLocIds.has(loc));
      if (pick.warehouse_id != null) {
        if (whId != null && pick.warehouse_id !== whId) return false;
        const whLocs = resolveValuationScope(db, { warehouseId: pick.warehouse_id }).allowedLocIds;
        return [...whLocs].some((loc) => allowedLocIds.has(loc));
      }
    }
    // A layer with no location, warehouse or picking metadata (opening stock) belongs to no single place:
    // it is part of the company-wide layer cost valuationReport applies to the selected quantity, so it
    // stays in the drill-down even when other stock sits outside the selected locations.
    return true;
  });
}

const NON_VALUATION_ROLES = ['input', 'output', 'cogs', 'price_difference', 'production'];
const hasFilterValue = (val) => (Array.isArray(val) ? val.map(Number).filter(Boolean).length > 0 : val != null && val !== '');

function resolveCompanyValuationConfig(db, comp) {
  const company = read(db, 'res.company', comp);
  const currentAccountIds = new Set();
  const nonValuationIds = new Set();

  const collectNonValuation = (record) => {
    for (const role of NON_VALUATION_ROLES) {
      const res = resolveStockAccount(db, record, role, comp);
      if (res.account) nonValuationIds.add(res.account);
    }
  };
  collectNonValuation(null);

  const companyVal = resolveStockAccount(db, null, 'valuation', comp);
  if (companyVal.account) currentAccountIds.add(companyVal.account);
  const companyConfigBroken = Boolean(companyVal.error && company?.account_stock_valuation_id);

  let configError = false;
  for (const cat of search(db, 'product.category')) {
    if (cat.company_id && cat.company_id !== comp) continue;
    if (['manual_periodic', 'periodic'].includes(categoryProperty(db, cat.id, 'property_valuation', comp))) continue;
    const target = { categ_id: cat.id };
    collectNonValuation(target);
    if (cat.property_stock_valuation_account_id != null && cat.property_stock_valuation_account_id !== '') {
      const res = resolveStockAccount(db, target, 'valuation', comp);
      if (res.error) configError = true;
      else if (res.account) currentAccountIds.add(res.account);
    }
  }

  for (const p of search(db, 'product')) {
    if (p.type !== 'goods') continue;
    if (p.company_id && p.company_id !== comp) continue;
    if (isPeriodicValuation(db, p, comp)) continue;
    collectNonValuation(p);
    const res = resolveStockAccount(db, p, 'valuation', comp);
    if (res.error) configError = true;
    else if (res.account) currentAccountIds.add(res.account);
  }

  const hasRoleConflict = [...currentAccountIds].some((id) => nonValuationIds.has(id));
  const invalid = companyConfigBroken || configError || hasRoleConflict || currentAccountIds.size === 0;
  return { invalid, currentAccountIds, nonValuationIds, company };
}

function resolveLayerPostingAccount(db, layer, move, comp, company, nonValuationIds) {
  const val = round(Number(layer.value) || 0);
  const lines = move.line_ids ?? [];
  const isValidAccount = (accId) => {
    const acc = read(db, 'account.account', accId);
    if (!acc) return false;
    if (!accountInCompany(acc, comp)) return false;
    return !nonValuationIds.has(accId);
  };

  if (layer.opening) {
    const candidates = [...new Set(
      lines
        .filter((line) => {
          if (!line.account_id) return false;
          if (company?.opening_equity_account_id && line.account_id === company.opening_equity_account_id) return false;
          const acc = read(db, 'account.account', line.account_id);
          if (!acc || ['equity', 'equity_unaffected'].includes(acc.account_type)) return false;
          const net = round((Number(line.debit) || 0) - (Number(line.credit) || 0));
          return val > 0 ? net > 0 : net < 0;
        })
        .map((line) => line.account_id),
    )];
    if (candidates.length === 1 && isValidAccount(candidates[0])) return { accountId: candidates[0], error: null };
    return { accountId: null, error: 'unreconcilable_layer' };
  }

  const exactIds = [...new Set(
    lines
      .filter((line) => line.account_id && round((Number(line.debit) || 0) - (Number(line.credit) || 0)) === val)
      .map((line) => line.account_id),
  )];
  if (exactIds.length === 1 && isValidAccount(exactIds[0])) return { accountId: exactIds[0], error: null };
  if (!exactIds.length && layer.kind === 'landed' && layer.move_id) {
    const groupedVal = round((db.records['stock.valuation.layer'] ?? [])
      .filter((l) => l.move_id === layer.move_id && l.kind === 'landed')
      .reduce((s, l) => s + (Number(l.value) || 0), 0));
    const groupedIds = [...new Set(
      lines
        .filter((line) => line.account_id && round((Number(line.debit) || 0) - (Number(line.credit) || 0)) === groupedVal)
        .map((line) => line.account_id),
    )];
    if (groupedIds.length === 1 && isValidAccount(groupedIds[0])) return { accountId: groupedIds[0], error: null };
  }
  if (exactIds.length > 1) {
    const nonCounterpart = exactIds.filter((id) => id !== layer.counterpart && !nonValuationIds.has(id));
    if (nonCounterpart.length === 1 && isValidAccount(nonCounterpart[0])) return { accountId: nonCounterpart[0], error: null };
    const assetIds = nonCounterpart.filter((id) => read(db, 'account.account', id)?.account_type?.startsWith('asset_'));
    if (assetIds.length === 1 && isValidAccount(assetIds[0])) return { accountId: assetIds[0], error: null };
  }
  return { accountId: null, error: 'unreconcilable_layer' };
}

export function valuationLayerPostingAccount(db, layer, move, companyId) {
  const config = resolveCompanyValuationConfig(db, companyId);
  return resolveLayerPostingAccount(db, layer, move, companyId, config.company, config.nonValuationIds);
}

/**
 * Read-only accounting comparison for the Stock Valuation report: resolves company-scoped valuation
 * accounts (including recorded posting accounts on historical linked layers), computes the dated posted
 * ledger balance in company currency, and suppresses numerical Stock Variation when scopes diverge.
 */
export function valuationAccountingComparison(db, {
  at = today(),
  companyId,
  categoryId,
  productId,
  warehouseId,
  locationId,
  report = null,
} = {}) {
  const comp = companyId === 'all'
    ? 'all'
    : (companyId != null && companyId !== '' ? Number(companyId) : companyOf(db));
  const allowedCompanies = db.settings?.allowed_company_ids;
  const companyAllowed = !Array.isArray(allowedCompanies) || allowedCompanies.includes(comp);
  const companyRecord = comp !== 'all' && Number.isSafeInteger(comp) && comp > 0 && companyAllowed
    ? read(db, 'res.company', comp)
    : null;
  if (!companyRecord) {
    return {
      companyId: null,
      at,
      canShowPosted: false,
      comparable: false,
      reason: 'multi_company',
      hasSubsetFilter: false,
      stockUnavailable: false,
      hasPeriodicStock: false,
      accountIds: [],
      accounts: [],
      postedBalance: null,
      stockTotal: null,
      variation: null,
    };
  }

  const stockReport = report ?? valuationReport(db, { at, companyId: comp, categoryId, productId, warehouseId, locationId });
  const stockUnavailable = Object.values(stockReport).some((v) => v.qty === null);
  const currency = findCompanyCurrencyRecord(db, comp);
  const stockTotal = stockUnavailable
    ? null
    : roundCurrency(Object.values(stockReport).reduce((sum, v) => sum + (Number(v.value) || 0), 0), currency);
  const hasSubsetFilter = Boolean(
    hasFilterValue(categoryId)
    || hasFilterValue(productId)
    || (warehouseId != null && warehouseId !== '')
    || (locationId != null && locationId !== ''),
  );
  const hasPeriodicStock = Object.entries(stockReport).some(([id, v]) => {
    if (v.qty !== null && Math.abs(v.qty) <= 1e-8 && Math.abs(Number(v.value) || 0) <= 1e-8) return false;
    const prod = read(db, 'product', Number(id));
    return Boolean(prod && isPeriodicValuation(db, prod, comp));
  });

  const config = resolveCompanyValuationConfig(db, comp);
  const accountIdSet = new Set(config.currentAccountIds);
  let hasUnreconcilableLayer = false;
  let hasTimeBasisMismatch = false;

  for (const layer of db.records['stock.valuation.layer'] ?? []) {
    if ((layer.company_id ?? 1) !== comp || !layer.move_id) continue;
    const layerInScope = !layer.date || layer.date <= at;
    const move = read(db, 'account.move', layer.move_id);
    const mDate = move ? (move.date ?? move.invoice_date) : null;
    const moveInScope = Boolean(mDate && mDate <= at);
    // Ignore wholly future linked layers (future layer with missing, future nonposted, or future posted move).
    if (!layerInScope && (!move || (!moveInScope && (move.state !== 'posted' || Boolean(mDate))))) {
      continue;
    }
    if (!move || move.state !== 'posted' || (move.company_id ?? 1) !== comp || !mDate) {
      hasUnreconcilableLayer = true;
      continue;
    }
    if (layerInScope !== moveInScope) hasTimeBasisMismatch = true;
    if (moveInScope && Math.abs(round(Number(layer.value) || 0)) > 0) {
      const resolved = resolveLayerPostingAccount(db, layer, move, comp, config.company, config.nonValuationIds);
      if (resolved.error || !resolved.accountId) hasUnreconcilableLayer = true;
      else accountIdSet.add(resolved.accountId);
    }
  }

  const canShowPosted = !config.invalid && !hasUnreconcilableLayer && accountIdSet.size > 0;
  let postedBalance = null;
  if (canShowPosted) {
    const scopedDb = (db.settings?.current_company_id ?? 1) === comp
      ? db
      : { ...db, settings: { ...db.settings, current_company_id: comp } };
    const items = journalItems(scopedDb, { to: at, company_id: comp, reviewMode: 'posted' })
      .filter((line) => accountIdSet.has(line.account_id));
    const balanceMap = new Map(balances(scopedDb, items).map((b) => [b.account.id, b.balance]));
    postedBalance = roundCurrency(
      [...accountIdSet].reduce((sum, id) => sum + (balanceMap.get(id) ?? 0), 0),
      currency,
    );
  }

  let reason = null;
  if (!canShowPosted) {
    reason = hasUnreconcilableLayer ? 'unreconcilable_layer' : 'unconfigured_accounts';
  } else if (hasSubsetFilter) {
    reason = 'filtered_scope';
  } else if (stockUnavailable) {
    reason = 'historical_unavailable';
  } else if (hasPeriodicStock) {
    reason = 'periodic_stock';
  } else if (hasTimeBasisMismatch) {
    reason = 'time_basis_mismatch';
  }

  const comparable = canShowPosted && !reason;
  const variation = comparable ? roundCurrency(stockTotal - postedBalance, currency) : null;
  const accountIds = canShowPosted ? [...accountIdSet].sort((a, b) => a - b) : [];
  const accounts = accountIds
    .map((id) => read(db, 'account.account', id))
    .filter(Boolean)
    .sort((a, b) => String(a.code ?? '').localeCompare(String(b.code ?? '')) || a.id - b.id);

  return {
    companyId: comp,
    at,
    canShowPosted,
    comparable,
    reason,
    hasSubsetFilter,
    stockUnavailable,
    hasPeriodicStock,
    accountIds,
    accounts,
    postedBalance,
    stockTotal,
    variation,
  };
}

/** Snapshot selected goods for a physical inventory, defaulting counted quantities to theoretical. */
export function startCount(db, { productIds, date = today() } = {}) {
  const ids = productIds ?? search(db, 'product').filter((p) => p.type === 'goods').map((p) => p.id);
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Select distinct stockable products');
  const line_ids = ids.map((id) => {
    const p = product(db, id);
    return { product_id: id, theoretical_qty: Number(p.qty_available) || 0, counted_qty: Number(p.qty_available) || 0 };
  });
  return create(db, 'stock.inventory.count', { name: nextName(db, 'stock.inventory.count', 'INV/'), date, line_ids, state: 'in_progress' });
}

/** Apply inventory gains/losses once; intervening stock movements require a fresh count. */
/** Set a product's on-hand quantity as a one-line physical inventory, so the change is valued and posted. */
export function adjustQuantity(db, productId, newQty, { date = today(), reference } = {}) {
  // A product total does not say which lot it counts.
  if (product(db, productId).lot_valuated) throw new Error('Count lots and serial numbers in Physical Inventory');
  // Nor whose goods it counts, when a partner owns some of them.
  const company = companyOf(db);
  if ((db.records['stock.quant'] ?? []).some((q) => q.product_id === productId && (q.company_id ?? 1) === company && q.owner_id && Math.abs(Number(q.quantity) || 0) > 1e-9)) throw new Error('Count this product per location in Physical Inventory');
  const started = startCount(db, { productIds: [productId], date });
  const count = read(started.db, 'stock.inventory.count', started.id);
  const counted = write(started.db, 'stock.inventory.count', started.id, {
    ...(reference ? { name: reference } : {}),
    line_ids: count.line_ids.map((l) => ({ ...l, counted_qty: Number(newQty) })),
  });
  return applyCount(counted, started.id);
}

/**
 * A scanner count of one product: refuses when the stock moved since `observed` was read, and books the count,
 * valuation layer and journal entry under `company` (the one the counter works in), not the default company.
 */
export function countProduct(db, { productId, counted, observed, company }) {
  const p = product(db, productId);
  if (observed != null && Number(observed) !== p.qty_available) throw new Error(`Stock of ${p.name} changed to ${p.qty_available} since you started counting; scan it again`);
  const before = p.qty_available;
  setActiveCompany(company);
  try {
    return postNote(adjustQuantity(db, productId, counted), 'product', productId, `Inventory adjustment: ${before} → ${counted}`);
  } finally {
    setActiveCompany(null);
  }
}

export function applyCount(db, countId, { stockLine, pickingId, movedOn } = {}) {
  const count = read(db, 'stock.inventory.count', countId);
  if (!count || count.state !== 'in_progress') throw new Error('Only an inventory in progress can be applied');
  if (!count.line_ids.length || new Set(count.line_ids.map((l) => l.product_id)).size !== count.line_ids.length) throw new Error('Select distinct stockable products');
  let next = db;
  for (const l of count.line_ids) {
    // A count of one quant may leave the product's total below zero when stock elsewhere is negative.
    if (stockLine) { if (!Number.isFinite(l.counted_qty)) throw new Error('Counted quantity must be a number'); } else nonnegative(l.counted_qty, 'Counted quantity');
    if (product(next, l.product_id).qty_available !== l.theoretical_qty) throw new Error('Stock changed since this count started; start a fresh count');
    const compId = stockLine?.company_id ?? companyOf(next);
    next = prepare(next, l.product_id, movedOn ?? count.date, compId);
    const difference = l.counted_qty - l.theoretical_qty;
    if (!difference) continue;
    const p = product(next, l.product_id);
    const lotId = resolveLotId(next, p, { lot_id: l.lot_id, lot_name: l.lot_name, stockLine }, compId);
    const method = costMethod(next, p.id);
    const unitCost = p.lot_valuated ? (Number(read(next, 'stock.lot', lotId)?.cost) || 0) : unpricedUnitCost(next, p, compId);
    let value = round(difference * unitCost);
    let open = { remaining_qty: Math.max(0, difference), remaining_value: difference > 0 ? value : 0 };
    if (difference < 0) {
      const used = consume(next, p.id, -difference, method, compId, lotId);
      next = used.db;
      value = -used.value;
      open = { remaining_qty: 0, remaining_value: 0, ...shortfall(used) };
    }
    next = moveStock(next, [{ ...stockLine, ...(lotId != null ? { lot_id: lotId } : {}), product_id: p.id, qty: difference }], 1);
    next = addLayer(next, { product_id: p.id, ...(lotId != null ? { lot_id: lotId } : {}), company_id: compId, date: count.date, ...(movedOn && movedOn !== count.date ? { moved_on: movedOn } : {}), reference: count.name, description: 'Physical inventory',
      quantity: difference, unit_cost: value / difference, value, kind: 'adjustment', picking_id: pickingId, location_id: stockLine?.location_id ?? undefined, ...open });
    next = settleCost(next, p.id, lotId, compId, method);
  }
  return write(next, 'stock.inventory.count', countId, { state: 'done' });
}

const lotOps = {
  costChange, prepare, addLayer, costMethod, methodPlan, writeCost, layers, ownedQuantity, valuedCompanyIds, history, revalue, valueOf,
  averageValue: (ls) => round(replayAverage(ls)),
};
export { addLayer, consume, layers, prepare, product as valuedProduct, settleCost, valueOf };
export const revalueLotCostChange = (db, before, after, options) => revalueLotCost(db, before, after, options, lotOps);
export const switchLotValuated = (db, before, after, options) => switchLotVal(db, before, after, options, lotOps);
export const lotValuatedSwitchGuard = (db, before, after) => lotSwitchGuard(db, before, after, valuedCompanyIds);

const number = (label, readonly = false) => ({ type: 'float', label, readonly });
const money = (label) => ({ type: 'monetary', label, readonly: true });
const relation = (model, label) => ({ type: 'many2one', relation: model, label });

export const valuationModels = {
  get product() {
    return {
    ...salesModels.product,
    fields: {
      ...salesModels.product.fields,
      cost_method: { type: 'selection', label: 'Costing Method', options: [['standard', 'Standard Price'], ['average', 'Average Cost'], ['fifo', 'FIFO']] },
      valuation: { type: 'selection', label: 'Inventory Valuation', options: [['manual_periodic', 'Manual Periodic'], ['real_time', 'Automated']] },
    },
    defaults: (id) => ({ ...salesModels.product.defaults?.(id), cost_method: 'standard', valuation: null }),
    form: {
      ...salesModels.product.form,
      buttons: [
        ...(salesModels.product.form?.buttons ?? []),
        {
          label: 'Unit Cost History',
          when: (r, db, user) => Boolean(r?.id) && r.type === 'goods' && canSeeCost(db, user),
          run: (_db, r) => ({ go: `#/inventory/unit-cost-history?product_id=${r.id}` }),
        },
      ],
      groups: [...salesModels.product.form.groups, ['cost_method', 'valuation']],
    },
    };
  },
  'stock.valuation.layer': {
    label: 'Stock Valuation',
    fields: {
      product_id: { ...relation('product', 'Product'), required: true },
      lot_id: { ...relation('stock.lot', 'Lot/Serial Number'), readonly: true },
      product_categ_id: { ...relation('product.category', 'Product Category'), readonly: true, compute: (layer, db) => readStoredField(db, 'product', layer.product_id, 'categ_id') ?? null },
      date: { type: 'date', label: 'Date' }, moved_on: { type: 'date', label: 'Movement Date', readonly: true, hidden: true }, quantity: number('Quantity', true), unit_cost: money('Unit Cost'), value: money('Value'),
      switched_qty: { ...number('Quantity When Switched', true), hidden: true }, switched_value: { ...money('Value When Switched'), hidden: true }, remaining_qty: number('Remaining Quantity', true), remaining_value: money('Remaining Value'),
      description: { type: 'char', label: 'Description' }, picking_id: relation('stock.picking', 'Transfer'),
      location_id: { ...relation('stock.location', 'Location'), readonly: true, hidden: true },
      so_line: { type: 'integer', label: 'Order Line', readonly: true, hidden: true },
      picking_line: { type: 'integer', label: 'Transfer Line', readonly: true, hidden: true },
      reference: { type: 'char', label: 'Reference' }, move_id: { ...relation('account.move', 'Journal Entry'), readonly: true },
      method_change: { type: 'boolean', label: 'Costing Method Change', readonly: true, hidden: true },
      value_adjustment: { type: 'boolean', label: 'Receipt Value Adjustment', readonly: true, hidden: true },
      adjusted_qty: { ...number('Quantity', true), hidden: true }, old_unit_cost: { ...money('Old Unit Cost'), hidden: true, sum: false }, new_unit_cost: { ...money('New Unit Cost'), hidden: true, sum: false },
      old_value: { ...money('Old Value'), hidden: true, sum: false }, new_value: { ...money('New Value'), hidden: true, sum: false },
      adjustment: { ...money('Adjustment'), hidden: true, compute: (layer) => (layer.new_value == null ? null : round(layer.new_value - layer.old_value)) },
      done_by: { type: 'char', label: 'Done By', readonly: true, hidden: true },
      reversed_layer_id: { type: 'many2one', relation: 'stock.valuation.layer', ref: 'stock.valuation.layer', label: 'Reversed Layer', readonly: true },
      vacuum_of: { type: 'many2one', relation: 'stock.valuation.layer', ref: 'stock.valuation.layer', label: 'Negative Stock Settled', readonly: true, hidden: true },
      counterpart: { type: 'many2one', relation: 'account.account', label: 'Counterpart Account', readonly: true, hidden: true },
      price_difference: money('Price Difference'), opening: { type: 'boolean', label: 'Opening Balance', readonly: true },
      kind: { type: 'selection', label: 'Kind', options: [['in', 'Receipt'], ['out', 'Delivery'], ['adjustment', 'Inventory Adjustment'], ['revaluation', 'Revaluation'], ['landed', 'Landed Cost']] },
    },
    defaults: () => ({ date: today(), remaining_qty: 0, remaining_value: 0 }),
    onCreate: (db, rec) => {
      if (rec.kind !== 'landed') return db;
      if (rec.lot_id == null && read(db, 'product', rec.product_id)?.lot_valuated) return splitLandedLayerOnCreate(db, rec, lotOps);
      return settleCost(db, rec.product_id, rec.lot_id ?? null, rec.company_id ?? 1, costMethod(db, rec.product_id));
    },
    guard: (db, before, layer) => {
      if (before && ['product_id', 'lot_id', 'company_id', 'picking_id', 'location_id', 'so_line', 'date', 'moved_on', 'quantity', 'value', 'unit_cost', 'kind', 'opening', 'method_change', 'switched_qty', 'switched_value', 'vacuum_of', ...COST_CHANGE_KEYS, 'done_by'].some((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(layer[key] ?? null))) {
        return 'Stock valuation history cannot be changed';
      }
      if (!before && layer.location_id != null && layer.picking_id != null && !transferPlaces(db, layer).has(layer.location_id)) return 'The location must be one the transfer uses for this product';
      if (!before && layer.lot_id != null) {
        const lot = read(db, 'stock.lot', layer.lot_id);
        if (!lot || lot.product_id !== layer.product_id || (lot.company_id ?? 1) !== (layer.company_id ?? 1)) return 'Select a lot for this product and company';
        if (!read(db, 'product', layer.product_id)?.lot_valuated) return 'Only lot-valued products set lot_id on valuation layers';
      }
      return null;
    },
    protectDelete: () => 'Stock valuation history cannot be deleted',
    list: ['date', 'product_id', 'lot_id', 'quantity', 'unit_cost', 'value', 'remaining_qty', 'remaining_value', 'reference', 'move_id'],
    groupBys: ['product_categ_id', 'product_id', 'lot_id'],
    form: { title: 'description', lockedWhen: () => true, groups: [['product_id', 'lot_id', 'date', 'kind', 'reference', 'picking_id'], ['quantity', 'unit_cost', 'value', 'remaining_qty', 'remaining_value', 'move_id']] },
  },
  'stock.inventory.count': {
    label: 'Physical Inventory',
    fields: {
      name: { type: 'char', label: 'Reference', required: true }, date: { type: 'date', label: 'Date' },
      line_ids: { type: 'one2many', label: 'Inventory Lines', fields: {
        product_id: relation('product', 'Product'), theoretical_qty: number('Theoretical Quantity', true), counted_qty: number('Counted Quantity'),
        difference: { ...number('Difference', true), compute: (r) => Number(r.counted_qty) - Number(r.theoretical_qty) },
      }, newLine: () => ({ product_id: null, theoretical_qty: 0, counted_qty: 0 }) },
      state: { type: 'selection', label: 'Status', tracking: true, options: [['draft', 'Draft'], ['in_progress', 'In Progress'], ['done', 'Done']] },
    },
    defaults: (id) => ({ name: `INV/${String(id).padStart(5, '0')}`, date: today(), state: 'draft', line_ids: [] }),
    list: ['date', 'name', 'state'],
    form: { title: 'name', statusbar: 'state', lockedWhen: (r) => r.state === 'done', groups: [['date']], tabs: [{ label: 'Count', fields: ['line_ids'] }], chatter: true,
      buttons: [
        { label: 'Start Count', primary: true, when: (r) => r.state === 'draft', run: (db, r) => {
          const ids = r.line_ids.length ? r.line_ids.map((l) => l.product_id) : search(db, 'product').filter((p) => p.type === 'goods').map((p) => p.id);
          if (new Set(ids).size !== ids.length) throw new Error('Select distinct stockable products');
          const line_ids = ids.map((id) => { const p = product(db, id); return { product_id: id, theoretical_qty: p.qty_available, counted_qty: p.qty_available }; });
          return { db: write(db, 'stock.inventory.count', r.id, { state: 'in_progress', line_ids }) };
        } },
        { label: 'Apply', primary: true, when: (r) => r.state === 'in_progress', run: (db, r) => ({ db: applyCount(db, r.id) }) },
      ],
    },
  },
};
