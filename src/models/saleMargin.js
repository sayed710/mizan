// Margins on sales orders (Odoo 20 sale_margin, and sale_stock_margin for the cost of delivered goods): each line keeps a
// unit cost in its own unit and the order's currency, shows margin and margin % (typing one sets the unit price), and the
// order totals them. Cost is confidential: only users who may see product costs are shown any of it.
import { read } from '../orm.js';
import { canSeeCost } from '../access.js';
import { documentCurrency, roundCurrency } from '../money.js';
import { currentActor } from './actor.js';
import { amounts, companyRoundingMethod, today } from './common.js';
import { rateAt } from './currency.js';
import { reversesFlow } from './return-chain.js';
import { computeLineTaxes, isSectionOrNote } from './taxes.js';
import { convert, convertPrice, stockUomId, unitsCompatible } from './uom.js';
import { costMethod } from './valuation.js';

const COST_COLUMNS = ['purchase_price', 'margin', 'margin_percent'];
const REFRESH_KEYS = ['company_id', 'currency_id'];

/** Whether the signed-in user may be shown costs and margins; there is none in local mode and on the server. */
export const mayUseCost = (db) => canSeeCost(db ?? {}, currentActor());

const isProductLine = (line) => Boolean(line?.product_id) && !isSectionOrNote(line) && !line.is_downpayment;

/** A quantity of the line, in the product's stock unit. */
const inStockUnit = (db, product, line, qty) => {
  const stock = stockUomId(db, product);
  return line.uom_id && stock && unitsCompatible(db, line.uom_id, stock) ? convert(db, qty, line.uom_id, stock, { round: false }) : qty;
};

/** A company-currency cost per stock unit as a cost per line unit in the order's currency; null without a rate. */
function toLineCost(db, order, line, product, cost) {
  const stock = stockUomId(db, product);
  const perUnit = line.uom_id && stock && unitsCompatible(db, stock, line.uom_id) ? convertPrice(db, cost, stock, line.uom_id) : cost;
  try {
    const currency = documentCurrency(db, order);
    const rate = currency ? rateAt(db, currency.id, order?.date_order ?? today(), order?.company_id ?? 1) : 1;
    return Number((perUnit * rate).toPrecision(12));
  } catch {
    return null; // a missing exchange rate must not stop the order from being read or saved
  }
}

/** The product's cost as the line's unit cost (Odoo _compute_purchase_price). */
export function unitCost(db, order, line) {
  const product = isProductLine(line) ? read(db, 'product', line.product_id) : null;
  return product ? toLineCost(db, order, line, product, Number(product.cost) || 0) : 0;
}

/** `read()` of an order in a company without a currency yet has no margins to show rather than failing. */
function orUnknown(figures) {
  try {
    return figures();
  } catch {
    return null;
  }
}

/** The stored cost, hand edits included; lines saved before costs were kept take the product's. */
const lineCost = (db, order, line) => line.purchase_price ?? unitCost(db, order, line);

/** A line's margin and what it is measured against (Odoo _compute_margin), or null when there is none. */
export function lineFigures(db, order, line) {
  if (!line || isSectionOrNote(line)) return null;
  const cost = lineCost(db, order, line);
  if (cost == null) return null;
  const currency = documentCurrency(db, order);
  // A line added from a delivery has nothing ordered: what was delivered counts (Odoo _get_product_qty).
  const delivered = !Number(line.qty) && Number(line.qty_delivered);
  const qty = delivered || Number(line.qty) || 0;
  const untaxed = delivered ? Number(line.price_unit) * delivered
    : computeLineTaxes(line, { currency, roundingMethod: companyRoundingMethod(db, order?.company_id) }).untaxed;
  const subtotal = roundCurrency(untaxed, currency);
  const margin = roundCurrency(subtotal - cost * qty, currency);
  return { cost, qty, subtotal, margin, percent: subtotal ? Number((margin / subtotal).toFixed(4)) : null };
}

/** The order's margin and margin % of its untaxed amount (Odoo sale.order _compute_margin). */
export function orderFigures(db, order) {
  const lines = (order?.order_line ?? []).filter((l) => !isSectionOrNote(l));
  const figures = lines.map((l) => lineFigures(db, order, l));
  if (figures.includes(null)) return null;
  const currency = documentCurrency(db, order);
  const margin = roundCurrency(figures.reduce((sum, f) => sum + f.margin, 0), currency);
  const { untaxed } = amounts(lines, currency, { roundingMethod: companyRoundingMethod(db, order?.company_id) });
  return { margin, percent: untaxed ? Number((margin / untaxed).toFixed(4)) : 0 };
}

/** The unit price whose tax-excluded amount is `excluded`: price-included taxes are put back on (Odoo _set_price_incl_taxes). */
function priceWithIncludedTaxes(line, excluded) {
  const untaxed = (price_unit) => computeLineTaxes({ ...line, qty: 1, discount: 0, price_unit }).untaxed;
  const low = untaxed(1000);
  const slope = (untaxed(2000) - low) / 1000; // the base is an affine function of the price
  return slope ? 1000 + (excluded - low) / slope : excluded;
}

/** The line after `key` changed: a new product or unit takes its cost; a typed margin or margin % sets the price. */
function marginOnchange(changed, key, db, order) {
  const { margin, margin_percent: percent, ...line } = changed;
  if (key === 'product_id' || key === 'uom_id') return { ...line, purchase_price: unitCost(db, order ?? line, line) };
  if (key === 'purchase_price') return { ...line, purchase_price: line.purchase_price ?? 0 };
  const typed = key === 'margin' ? margin : key === 'margin_percent' ? percent : null;
  if (!Number.isFinite(typed)) return line;
  const figures = lineFigures(db, order ?? line, line);
  if (!figures || (key === 'margin' ? !figures.qty : !figures.subtotal)) return line;
  if (key === 'margin_percent' && typed === 1) {
    if (figures.cost) throw new Error('If the cost is not 0, it is not possible to set the margin to 100%');
    return line;
  }
  const factor = 1 - (Number(line.discount) || 0) / 100;
  if (!factor) throw new Error('You cannot change the margin of a line with a 100% discount.');
  const excluded = key === 'margin' ? typed / figures.qty + figures.cost : figures.cost / (1 - typed);
  // ponytail: kept to 6 decimals, not Odoo's product price precision, so the typed margin reads back unchanged.
  return { ...line, price_unit: Number((priceWithIncludedTaxes(line, excluded) / factor).toFixed(6)) };
}

/**
 * sale_stock_margin: once goods of a line not on standard cost are valued, its cost averages what was delivered at its
 * stock value with what is still to deliver at the product's cost. Null when the delivery changes nothing.
 */
function deliveredCost(db, order, line, index, was) {
  if (!was || (Number(was.qty_delivered) || 0) === (Number(line.qty_delivered) || 0)) return null;
  const product = read(db, 'product', line.product_id);
  if (product?.type !== 'goods' || costMethod(db, product.id) === 'standard') return null;
  const pickings = new Map((db.records['stock.picking'] ?? []).filter((p) => p.sale_id === order.id).map((p) => [p.id, p]));
  const layers = (db.records['stock.valuation.layer'] ?? []).filter((l) => {
    const picking = l.product_id === product.id && !l.opening && pickings.get(l.picking_id);
    if (!picking || (l.so_line != null && l.so_line !== index) || !['in', 'out'].includes(l.kind)) return false;
    // A dropship is valued in and out at once: only what went to the customer counts.
    return !(picking.picking_type === 'dropship' && l.kind === 'in' && !reversesFlow(db, picking));
  });
  if (!layers.length) return null;
  const sum = (key) => -layers.reduce((total, l) => total + (Number(l[key]) || 0), 0);
  const standard = Number(product.cost) || 0;
  const delivered = inStockUnit(db, product, line, Number(line.qty_delivered) || 0);
  let cost = standard;
  if (delivered > 0 && sum('quantity') > 0) {
    const open = Math.max(inStockUnit(db, product, line, Number(line.qty) || 0) - delivered, 0);
    cost = (delivered * (sum('value') / sum('quantity')) + open * standard) / (delivered + open);
  }
  return toLineCost(db, order, line, product, cost);
}

/** Keeps each product line's cost on the saved order: filled when it has none, revalued when goods are delivered. */
function keepCosts(db, id, before) {
  const order = (db.records['sale.order'] ?? []).find((r) => r.id === id);
  let changed = false;
  const order_line = (order?.order_line ?? []).map((line, index) => {
    if (!isProductLine(line)) return line;
    const was = before?.order_line?.find((l) => l.sale_line_key && l.sale_line_key === line.sale_line_key) ?? before?.order_line?.[index];
    const cost = deliveredCost(db, order, line, index, was) ?? line.purchase_price ?? unitCost(db, order, line);
    if (cost == null || cost === line.purchase_price) return line;
    changed = true;
    return { ...line, purchase_price: cost };
  });
  if (!changed) return db;
  return { ...db, records: { ...db.records, 'sale.order': db.records['sale.order'].map((r) => (r.id === id ? { ...r, order_line } : r)) } };
}

const hidden = (_record, db) => !mayUseCost(db);
const invoiced = (line) => Number(line?.qty_invoiced) > 0;
const lineValue = (part) => (line, db, order) => (db && mayUseCost(db) ? orUnknown(() => lineFigures(db, order ?? line, line))?.[part] ?? null : null);
const lineFields = {
  // Typed on the form, yet revalued by deliveries of a confirmed order: locks.js reads fields without a record, and a column
  // that is read-only then is one the system maintains.
  purchase_price: { type: 'monetary', label: 'Unit Cost', optional: 'hide', copy: false, readonly: (line) => !line, hideWhen: hidden },
  margin: { type: 'monetary', label: 'Margin', optional: 'hide', compute: lineValue('margin'), editable: true, readonly: invoiced, hideWhen: hidden },
  margin_percent: { type: 'float', widget: 'percentage', label: 'Margin (%)', optional: 'hide', compute: lineValue('percent'), editable: true, readonly: (line) => !Number(line?.purchase_price) || invoiced(line), hideWhen: hidden },
};

const orderValue = (part) => (order, db) => (db && mayUseCost(db) ? orUnknown(() => orderFigures(db, order))?.[part] ?? null : null);
// Not report measures: reports are not permission-aware.
const orderField = (type, label, part) => ({ type, label, readonly: true, measure: false, groupOperator: false, compute: orderValue(part), hideWhen: (order, db) => !orderValue('margin')(order, db) });

export function extendSaleOrderForMargins(base) {
  const lines = base.fields.order_line;
  // Odoo's column order: margin and margin % after the unit price, the cost after the discount.
  const fields = Object.fromEntries(Object.entries(lines.fields).flatMap(([name, field]) => [
    [name, field],
    ...(name === 'price_unit' ? [['margin', lineFields.margin], ['margin_percent', lineFields.margin_percent]] : []),
    ...(name === 'discount' ? [['purchase_price', lineFields.purchase_price]] : []),
  ]));
  return {
    ...base,
    fields: {
      ...base.fields,
      order_line: {
        ...lines,
        fields,
        columnsFor: (order, db) => Object.entries(fields).filter(([name]) => !COST_COLUMNS.includes(name) || mayUseCost(db)),
        onchange: (line, key, db, order, extra) => marginOnchange(lines.onchange(line, key, db, order, extra), key, db, order),
      },
      margin: orderField('monetary', 'Margin', 'margin'),
      margin_percent: { ...orderField('float', 'Margin (%)', 'percent'), widget: 'percentage' },
    },
    onchange: (order, key, db) => {
      const changes = base.onchange?.(order, key, db) ?? {};
      if (!REFRESH_KEYS.includes(key) || !order.order_line) return changes;
      const next = { ...order, ...changes };
      return { ...changes, order_line: next.order_line.map((l) => (isProductLine(l) ? { ...l, purchase_price: unitCost(db, next, l) } : l)) };
    },
    onWrite: (db, after, before, vals) => keepCosts(base.onWrite?.(db, after, before, vals) ?? db, after.id, before),
    onCreate: (db, after, before, vals) => keepCosts(base.onCreate?.(db, after, before, vals) ?? db, after.id, before),
    form: {
      ...base.form,
      groups: base.form.groups.map((group, i) => (i === base.form.groups.length - 1 ? [...group, 'margin', 'margin_percent'] : group)),
    },
  };
}
