// Adjust Valuation: change what a done receipt line is worth (Odoo 20 product.value on a receipt), and the list of cost changes.
import { canSeeCost } from '../access.js';
import { create, getActiveCompany, read } from '../orm.js';
import { round } from '../money.js';
import { today } from './common.js';
import { landOnLayers } from './landed-cost-compute.js';
import { postEntry } from './ledger.js';
import { findLotByName } from './lot-valuation.js';
import { isPeriodicValuation, productProperty } from './productconfig-helpers.js';
import { stockAccount } from './stock-accounts.js';
import { costChange, costMethod, layers as layersOf, prepare, settleCost } from './valuation.js';

const EPS = 1e-8;

/** What one product (and lot) of a receipt is worth now: its receipt layers, or the last value given to it. */
export function receiptValue(db, picking, productId, lotId = null) {
  const own = layersOf(db, productId, picking.company_id ?? 1, lotId).filter((l) => l.picking_id === picking.id && !l.opening);
  const moved = own.filter((l) => l.kind === 'in' || l.kind === 'out');
  const adjusted = own.filter((l) => l.value_adjustment).sort((a, b) => a.id - b.id).at(-1);
  return {
    layers: moved.filter((l) => l.kind === 'in'),
    quantity: moved.reduce((sum, l) => sum + Number(l.quantity), 0),
    value: adjusted ? Number(adjusted.new_value) : round(moved.reduce((sum, l) => sum + Number(l.value), 0)),
  };
}

const canAdjust = (picking) => picking?.state === 'done' && picking.picking_type === 'incoming' && !picking.return_of;

/** The products (and lots, when valued by lot) of a receipt whose value can be adjusted. */
export function adjustableLines(db, picking) {
  if (!canAdjust(picking)) return [];
  const company = picking.company_id ?? 1;
  const lines = new Map();
  for (const move of picking.move_ids ?? []) {
    const p = read(db, 'product', move.product_id);
    if (p?.type !== 'goods' || costMethod(db, p.id) === 'standard') continue;
    const lotId = p.lot_valuated ? move.lot_id ?? findLotByName(db, p.id, move.lot_name, company)?.id ?? null : null;
    const key = `${p.id}:${lotId ?? ''}`;
    if (lines.has(key) || (p.lot_valuated && lotId == null)) continue;
    const { quantity, value, layers } = receiptValue(db, picking, p.id, lotId);
    if (layers.length && quantity > EPS) lines.set(key, { product_id: p.id, lot_id: lotId, quantity, value });
  }
  return [...lines.values()];
}

/** A later cost change priced everything on hand again: what came in before it no longer moves the stock value. */
function pricedAgain(db, productId, company, lotId, layers) {
  const last = Math.max(...layers.map((l) => l.id));
  return layersOf(db, productId, company).some((l) => l.kind === 'revaluation' && !l.method_change && l.id > last
    && (l.lot_id == null || l.lot_id === lotId));
}

function postAdjustment(db, p, company, { date, ref, capitalized, difference }) {
  if (isPeriodicValuation(db, p, company)) return { db };
  const line = (role, amount) => ({ account: stockAccount(db, p, role, company), ...(amount >= 0 ? { debit: amount } : { credit: -amount }) });
  const expensed = round(difference - capitalized);
  const journalId = productProperty(db, p, 'property_stock_journal', company);
  return postEntry(db, {
    ...(journalId ? { journal_id: journalId } : { journal: 'MISC' }), date, company, ref,
    lines: [...(capitalized ? [line('valuation', capitalized)] : []), ...(expensed ? [line('cogs', expensed)] : []), line('price_difference', -difference)],
  });
}

/**
 * Give a done receipt line a new value. The share of the difference that is still in stock goes to the stock value and
 * the share that left to the expense account, both against the price difference account.
 */
export function adjustReceiptValue(db, picking, { productId, lotId = null, value, description = '', date = today() }) {
  const rec = read(db, 'stock.picking', picking?.id);
  if (!rec) throw new Error('Transfer not found');
  if (!canAdjust(rec)) throw new Error('Only validated receipts can have their value adjusted');
  const company = rec.company_id ?? 1;
  if (getActiveCompany() && getActiveCompany() !== company) throw new Error('Transfer is not accessible in this company');
  const p = read(db, 'product', productId);
  if (p?.type !== 'goods' || !(rec.move_ids ?? []).some((m) => m.product_id === p.id)) throw new Error('Select a product of this receipt');
  if (costMethod(db, p.id) === 'standard') throw new Error('Standard cost products are valued at their cost');
  if (p.lot_valuated && lotId == null) throw new Error('Select a lot for this product and company');
  if (value === '' || value == null || typeof value === 'boolean' || !Number.isFinite(Number(value))) throw new Error('Value must be a valid number');
  if (Number(value) < 0) throw new Error('Value cannot be negative');
  let next = prepare(db, p.id, date, company);
  const current = receiptValue(next, rec, p.id, p.lot_valuated ? lotId : null);
  if (!current.layers.length || !(current.quantity > EPS)) throw new Error('The selected receipt has no valuation history');
  const target = round(Number(value));
  const difference = round(target - current.value);
  if (!difference) throw new Error('Enter a value different from the current one');
  const remaining = current.layers.reduce((sum, l) => sum + Number(l.remaining_qty), 0);
  const capitalized = pricedAgain(next, p.id, company, lotId, current.layers) ? 0
    : round(difference * Math.min(1, remaining / current.quantity));
  // Landed discounts and average deliveries can have taken more out of these layers than the receipt's own value.
  if (capitalized < 0 && round(current.layers.reduce((sum, l) => sum + (Number(l.remaining_value) || 0), capitalized)) < 0) throw new Error('This value would make the stock value negative');
  // A decrease follows the layers' values, so no line of the receipt goes below zero.
  next = landOnLayers(next, p.id, company, lotId, current.layers, capitalized, capitalized < 0 ? 'remaining_value' : 'remaining_qty');
  const posted = postAdjustment(next, p, company, { date, ref: rec.name, capitalized, difference });
  next = create(posted.db, 'stock.valuation.layer', {
    company_id: company, product_id: p.id, ...(p.lot_valuated ? { lot_id: lotId } : {}), date, reference: rec.name,
    description: String(description ?? '').trim() || `${rec.name} cost update from ${current.value} to ${target}`,
    quantity: 0, unit_cost: 0, value: capitalized, kind: 'landed', value_adjustment: true, picking_id: rec.id,
    ...(posted.id ? { move_id: posted.id } : {}), ...costChange(current.quantity, current.value, target),
  }).db;
  return settleCost(next, p.id, p.lot_valuated ? lotId : null, company, costMethod(next, p.id));
}

function adjustWizard(db, picking) {
  const rec = read(db, 'stock.picking', picking.id);
  return {
    title: 'Adjust Valuation',
    fields: [{
      name: 'lines', type: 'one2many', label: 'Products', noAdd: true, noDelete: true,
      fields: {
        product_id: { type: 'many2one', relation: 'product', label: 'Product', readonly: true },
        lot_id: { type: 'many2one', relation: 'stock.lot', label: 'Lot/Serial Number', readonly: true },
        quantity: { type: 'float', label: 'Quantity', readonly: true },
        value: { type: 'monetary', label: 'Current Value', readonly: true },
        new_value: { type: 'monetary', label: 'New Value' },
      },
      default: adjustableLines(db, rec).map((line) => ({ ...line, new_value: line.value })),
    }, { name: 'description', type: 'char', label: 'Description' }],
  };
}

function applyWizard(db, picking, { lines = [], description } = {}) {
  const invalid = (v) => v === '' || v == null || !Number.isFinite(Number(v));
  const changed = lines.filter((l) => invalid(l.new_value) || round(Number(l.new_value)) !== round(Number(l.value)));
  if (!changed.length) throw new Error('Enter a value different from the current one');
  return changed.reduce((next, l) => adjustReceiptValue(next, picking, { productId: l.product_id, lotId: l.lot_id ?? null, value: l.new_value, description }), db);
}

export function extendPickingForValueAdjustment(base) {
  const buttons = base.form?.buttons ?? [];
  const at = buttons.findIndex((b) => b.label === 'Return') + 1 || buttons.length;
  const button = {
    label: 'Adjust Valuation', app: 'inventory',
    when: (r, db, user) => canSeeCost(db, user) && canAdjust(r) && (!db || adjustableLines(db, r).length > 0),
    wizard: adjustWizard,
    run: (db, r, values) => ({ db: applyWizard(db, r, values) }),
  };
  return { ...base, form: { ...base.form, buttons: [...buttons.slice(0, at), button, ...buttons.slice(at)] } };
}

/** The Valuation Adjustments page: every cost change and adjusted receipt that kept its figures. */
export const valuationAdjustmentsMenu = {
  key: 'valuation-adjustments', label: 'Valuation Adjustments', model: 'stock.valuation.layer',
  domain: (l) => l.new_value != null, readonly: true, groupBys: ['product_id', 'lot_id', 'done_by'],
  sort: (a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id,
  list: ['date', 'description', 'product_id', 'lot_id', 'adjusted_qty', 'old_unit_cost', 'new_unit_cost', 'old_value', 'new_value', 'adjustment', 'move_id', 'done_by'],
};
