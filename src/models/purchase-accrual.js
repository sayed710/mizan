// Purchase accruals at a date (Odoo 20 account/wizard/accrued_orders.py and purchase/wizard/accrued_orders.py):
// what each confirmed order line had received and been billed for as of a date, the "Bill to Receive" /
// "Prepaid Expense" search on orders, and the reversing accrual entry booked from those differences.
//
// Deliberate difference from Odoo 20: goods valued perpetually are left out of the entry. Mizan still posts
// Dr Stock / Cr Stock Interim (Received) at receipt and clears the interim account when the bill posts, so the
// interim account already carries what was received and not billed (and billed and not received) for them.
// Odoo 20 dropped interim accounts and books those goods through `_get_accrual_pending_cogs_vals` instead.
import { create, postNote, read, write } from '../orm.js';
import { addDays, amounts, today } from './common.js';
import { rateAt } from './currency.js';
import { invoiceCurrencyRate, invoiceLineOriginalAccount, isValidAccrualAccount, resolveDocumentJournal } from './ledger.js';
import { purchaseLineId } from './purchase-links.js';
import { categoryProperty, isPeriodicValuation, productProperty } from './productconfig-helpers.js';
import { invoicedQtyParts, linesWithAddedQty, linesWithRemovedQty, purchaseLinesInvoicedOver, toStock } from './sales.js';
import { isSectionOrNote } from './taxes.js';
import { postMove } from './accounting.js';
import { accountInCompany } from './account-company.js';
import { companyCurrencyRecord, currencyDecimalPlaces, documentCurrency, formatCurrency, round, roundCurrency } from '../money.js';
import { t } from '../i18n.js';

const EPS = 1e-9;
const records = (db, model) => db.records?.[model] ?? [];
const moveDate = (m) => m?.date ?? m?.invoice_date ?? null;
const companyOf = (order) => order.company_id ?? 1;

/** A product line of the order, not a section or a note. */
const productLine = (line) => Boolean(line?.product_id) && !line.display_type && !isSectionOrNote(line);

/** Unit price after the line discount, tax treatment as entered (Odoo `price_unit_discounted`). */
const discountedPrice = (line) => (Number(line.price_unit) || 0) * (1 - (Number(line.discount) || 0) / 100);

/**
 * Goods that Mizan values perpetually: received into stock through the interim account. Dropshipped goods never
 * enter stock and their bills post to expense, so they accrue like services.
 */
export const perpetualGoods = (db, order, product) => product?.type === 'goods' && !order.dropship_partner_id
  && !isPeriodicValuation(db, product, companyOf(order));

/**
 * A line whose received quantity is entered by hand (Odoo `qty_received_method` 'manual'): a service. Goods are
 * received through receipts (purchase_stock's 'stock_moves'), so their received quantity is never typed.
 */
export const receivedManually = (db, line) => productLine(line) && read(db, 'product', line.product_id)?.type === 'service';

/**
 * Received quantity of each order line as of `date`, in the line's unit. On or after today it is the stored
 * received quantity, a receipt validated with a later effective date included: as Odoo 20 (`_date_in_the_past`),
 * only a past date is replayed, so today's close sees every validated receipt. Before today the order's done
 * receipts (and their returns) dated up to `date` are replayed
 * exactly as validating them filled the lines. Services are never received through a receipt: their received
 * quantity is the one set on the line (Odoo's manual `qty_received_manual`), whatever the date and whether they are
 * billed on ordered or received quantities, so a service billed before anything is recorded as received is billed
 * not received.
 *
 * Deliberately as Odoo 20, a service's received quantity is undated: `_prepare_qty_received` returns
 * `qty_received_manual` for a past date too, so a close at any date, earlier ones included, sees the quantity set on
 * the line now (live evidence E086: the buyer edits the Received cell, no date is kept). Mizan keeps no history to
 * replay either.
 *
 * The buyer types that quantity in the Received cell of the service line on the confirmed order, as in Odoo 20
 * (purchase_views.xml: `qty_received` readonly unless `qty_received_method == 'manual'`, shown once the order is
 * confirmed); see purchaseaccounting.js for the editable cell and the server-side guard.
 */
export function receivedQtyAt(db, order, date = today()) {
  const stored = order.order_line ?? [];
  let lines = stored;
  if (date < today()) {
    lines = lines.map((l) => ({ ...l, qty_delivered: 0 }));
    const done = records(db, 'stock.picking')
      .filter((p) => p.purchase_id === order.id && p.state === 'done' && (!p.sale_id || p.picking_type === 'dropship') && p.date_done && p.date_done <= date)
      .sort((a, b) => a.date_done.localeCompare(b.date_done) || a.id - b.id);
    for (const p of done) {
      const moves = p.picking_type === 'dropship' ? (p.move_ids ?? []).map((m) => ({ ...m, so_line: m.po_line })) : (p.move_ids ?? []);
      lines = (p.return_of ? linesWithRemovedQty : linesWithAddedQty)(db, { ...order, order_line: lines }, 'qty_delivered', moves);
    }
  }
  return lines.map((l, i) => Number((receivedManually(db, l) ? stored[i] : l)?.qty_delivered) || 0);
}

/**
 * Billed quantity of each order line as of `date`: bills less refunds that are not cancelled and whose bill date
 * is on or before `date` (Odoo `qty_invoiced_at_date`); on or after today, the stored billed quantity.
 *
 * Deliberately as Odoo 20, confirmed on a live Odoo (parity evidence E080/E081) and in its source
 * (purchase/models/purchase_order_line.py `_prepare_qty_invoiced`: every bill line whose move is `not in ['cancel']`):
 * draft bills and refunds count as billed, so a received line covered by a draft bill is no longer "to receive" and is not accrued; and the
 * quantity goes by the bill date (`invoice_date`) while the billed value of a prepaid line goes by the accounting
 * date of posted bills (postedBilledValue), as Odoo's `_get_invoice_lines` and `_get_purchase_accrual_qty_and_price_unit` do.
 */
export function invoicedQtyAt(db, order, date = today()) {
  const lines = date < today()
    ? purchaseLinesInvoicedOver(db, order, (m) => Boolean(m.invoice_date) && m.invoice_date <= date)
    : order.order_line ?? [];
  return lines.map((l) => Number(l.qty_invoiced) || 0);
}

/**
 * An accrual entry still standing at `date`: posted by then and not reversed by then (Odoo `_get_active_accrual_domain`).
 * As in Odoo 20 (account/models/account_move.py `_get_active_accrual_domain`: "its reversal is not yet posted or its
 * planned posted date is not reached yet"), a reversal counts from its own date even while it is still a draft
 * scheduled to auto-post on that date (`postAutoPostMoves` posts it then, as Odoo's auto-post cron does), so from that
 * date the line is free to accrue again. A draft reversal no longer scheduled to post (its auto-post switched off)
 * has no planned posting date: it does not count, so the entry stays active and the line is not accrued twice.
 */
const reversalCounts = (m) => m.state === 'posted' || (m.state === 'draft' && Boolean(m.auto_post) && m.auto_post !== 'no');
export function activeAccrual(db, move, date) {
  if (!move || move.state !== 'posted' || !(moveDate(move) <= date)) return false;
  return !records(db, 'account.move').some((m) => m.reversed_entry_id === move.id && reversalCounts(m) && moveDate(m) <= date);
}

/**
 * Quantity of each order line (by index) that its automatic accrual entries put into the actuals of the period
 * `[from, to]`: entries posted on a date in the period whose reversal has not posted by `to`. It is the quantity the
 * entry accrued (received minus billed then, negative for billed not received), stored on the line when the entry is
 * created; an entry made before that was stored falls back to the quantities at its date. Budgets take it out of the
 * order's open commitment so an accrued cost is not counted both as achieved and as committed.
 */
export function accruedQtyInPeriod(db, order, { from = null, to = null } = {}) {
  const atDate = new Map();
  const quantitiesAt = (date) => {
    if (!atDate.has(date)) atDate.set(date, [receivedQtyAt(db, order, date), invoicedQtyAt(db, order, date)]);
    return atDate.get(date);
  };
  const moves = records(db, 'account.move');
  return (order.order_line ?? []).map((line, index) => (line.accrual_move_ids ?? []).reduce((sum, id) => {
    const move = read(db, 'account.move', id);
    const date = moveDate(move);
    if (move?.state !== 'posted' || !date || (from && date < from) || (to && date > to)) return sum;
    if (moves.some((m) => m.reversed_entry_id === move.id && m.state === 'posted' && (!to || moveDate(m) <= to))) return sum;
    const stored = Number(line.accrual_qty?.[id]);
    if (Number.isFinite(stored)) return sum + stored;
    const [received, invoiced] = quantitiesAt(date);
    return sum + (received[index] - invoiced[index]);
  }, 0));
}

/**
 * Lines of a confirmed order whose received and billed quantities differ at `date` (Odoo `_get_accrual_lines`):
 * product lines only, without an accrual entry still standing at `date`, with a non-zero amount to bill.
 * `qtyToBill` is positive for received-not-billed ("Bill to Receive") and negative for billed-not-received.
 */
export function accrualRows(db, order, date = today()) {
  if (order?.state !== 'purchase') return [];
  const received = receivedQtyAt(db, order, date);
  const invoiced = invoicedQtyAt(db, order, date);
  return (order.order_line ?? []).flatMap((line, index) => {
    if (!productLine(line)) return [];
    if ((line.accrual_move_ids ?? []).some((id) => activeAccrual(db, read(db, 'account.move', id), date))) return [];
    const qtyToBill = received[index] - invoiced[index];
    const amountToBill = qtyToBill * discountedPrice(line);
    if (Math.abs(qtyToBill) < EPS || Math.abs(amountToBill) < EPS) return [];
    return [{ index, line, product: read(db, 'product', line.product_id), received: received[index], invoiced: invoiced[index], qtyToBill, amountToBill }];
  });
}

/**
 * Search filters "Bill to Receive" (`bill_to_receive`) and "Prepaid Expense" (`prepaid_expense`) on orders, as of
 * today. Perpetually valued goods are left out, as the accrual entry leaves them out (see the header).
 */
export const hasAccrualRows = (db, order, mode) => accrualRows(db, order, today())
  .some((row) => !perpetualGoods(db, order, row.product) && (mode === 'prepaid_expense' ? row.amountToBill < 0 : row.amountToBill > 0));

/**
 * `value` of `move` (in its currency) in the order's currency: to the company currency at the rate the bill posted
 * at (its stored rate, else the rate table at its date: `invoiceCurrencyRate`), so the value is the expense the bill
 * booked; then to the order currency at `date`. A bill in the order's currency is taken as is.
 */
function inOrderCurrency(db, order, move, value, date) {
  const companyId = companyOf(order);
  const company = companyCurrencyRecord(db, companyId).id;
  const from = move.currency_id ?? company;
  const to = order.currency_id ?? company;
  if (from === to) return value;
  return value / invoiceCurrencyRate(db, move) * rateAt(db, to, date, companyId);
}

/**
 * Untaxed value of the posted bill lines of order line `index` accounted for up to `date` (refunds negative), in
 * the order's currency. Lines linked to the order line count in full; lines of bills linked to the order only by
 * its header fill the order lines by product the way their quantities do (sales.js `invoicedQtyParts`), so the
 * order line takes the share of that product's unlinked value that it takes of its unlinked quantity. The allocation
 * is signed (sales.js `linesWithAddedQty`): unlinked credits beyond the unlinked bills take quantity back off the
 * billed lines, and their (negative) value goes with it.
 */
function postedBilledValue(db, order, index, date) {
  const line = order.order_line[index];
  const include = (m) => m.state === 'posted' && ['in_invoice', 'in_refund'].includes(m.move_type) && moveDate(m) <= date;
  let linked = 0;
  let poolValue = 0;
  let poolQty = 0;
  for (const m of records(db, 'account.move')) {
    if (!include(m)) continue;
    const sign = m.move_type === 'in_refund' ? -1 : 1;
    for (const l of m.invoice_line_ids ?? []) {
      if (l.product_id !== line.product_id || l.down_payment_key) continue;
      const key = purchaseLineId(db, l, m.purchase_id);
      const value = sign * inOrderCurrency(db, order, m, amounts([l], documentCurrency(db, m)).untaxed, date);
      if (key != null && key === line.id) linked += value;
      else if (key == null && m.purchase_id === order.id) {
        poolValue += value;
        poolQty += sign * toStock(db, l, Number(l.qty) || 0);
      }
    }
  }
  if (Math.abs(poolQty) < EPS) return linked;
  const { lines, unlinked } = invoicedQtyParts(db, 'purchase.order', order, include);
  const filled = linesWithAddedQty(db, { ...order, order_line: lines }, 'qty_invoiced', unlinked)[index];
  return linked + poolValue * (toStock(db, filled, filled.qty_invoiced - lines[index].qty_invoiced) / poolQty);
}

/**
 * Unit price and untaxed subtotal (order currency) of a row (Odoo `_get_purchase_accrual_qty_and_price_unit`).
 * Received ahead of billing: the difference at the order price, tax excluded. Billed ahead of receipt: what was
 * billed less the received quantity at the order price, both untaxed already, so no tax is taken off again (Odoo 20
 * recomputes the tax-excluded value from the derived unit price, taking a price-included tax off twice; without a
 * price-included tax both give the same amount).
 */
function rowValue(db, order, row, date) {
  const currency = documentCurrency(db, order);
  const price = discountedPrice(row.line);
  const untaxed = (qty) => amounts([{ ...row.line, qty: Math.abs(qty), price_unit: price, discount: 0 }], currency).untaxed * Math.sign(qty);
  if (row.qtyToBill >= 0) return { priceUnit: price, subtotal: untaxed(row.qtyToBill) };
  const valueToInvoice = postedBilledValue(db, order, row.index, date) - untaxed(row.received);
  return { priceUnit: -valueToInvoice / row.qtyToBill, subtotal: -valueToInvoice };
}

const ellipsis = (text, size) => (text.length > size ? `${text.slice(0, size - 3)}...` : text);
/** A quantity as Odoo prints a float in the label: `4.0`, `2.5`. */
const qtyText = (qty) => {
  const rounded = Math.round(qty * 10000) / 10000;
  return Number.isInteger(rounded) ? rounded.toFixed(1) : String(rounded);
};

/** The order's display name: its reference, then the vendor reference in parentheses when set (Odoo `_compute_display_name`). */
export const orderDisplayName = (order) => (order.partner_ref ? `${order.name} (${order.partner_ref})` : order.name);

/** Name of the line's unit: its own, else the product's purchase unit, else its unit. */
const uomName = (db, line, product) => read(db, 'uom.uom', line.uom_id || product?.uom_po_id || product?.uom_id)?.name || 'Units';

/**
 * (company amount, order-currency amount, label) of a row (Odoo `_get_purchase_accrual_amounts_and_label`).
 *
 * The label, like every text this entry stores (line labels, references, the chatter note), is written in the
 * language of the user creating it, as Odoo 20 builds them with `_()` and as deferred.js stores its labels: the
 * stored text is the ledger's text from then on and is not translated again when shown.
 *
 * The unit price is printed at the order currency's decimal places, as Odoo 20
 * (`formatLang(env, price_unit, currency_obj=order.currency_id)` rounds to `currency.decimal_places`), except a
 * sub-unit price that would print as zero (1,000 at $0.004 accrue $4): that one is printed with the decimals the
 * price itself has (unitPriceText), so the label never says "$0.00 each" for an amount that is not zero.
 */
/** Most decimals a unit price is printed with when the currency's own would round it to zero (Mizan keeps no Product Price precision setting). */
const PRICE_DIGITS = 6;
/** The unit price in the currency's format; a non-zero price the currency rounds to zero keeps its own decimals. */
export function unitPriceText(price, currency) {
  if (roundCurrency(price, currency) !== 0 || !price) return formatCurrency(price, currency);
  // Symmetric rounding of the magnitude, so -0.0000005 needs the same six decimals as 0.0000005.
  const decimals = (String(Math.abs(round(price, PRICE_DIGITS))).split('.')[1] ?? '').length;
  return formatCurrency(price, { ...currency, rounding: Number(`1e-${Math.max(decimals, currencyDecimalPlaces(currency))}`) });
}

function rowAmounts(db, order, row, date) {
  const currency = documentCurrency(db, order);
  const company = companyCurrencyRecord(db, companyOf(order));
  const { priceUnit, subtotal } = rowValue(db, order, row, date);
  const amountCurrency = roundCurrency(subtotal, currency);
  const amount = roundCurrency(amountCurrency / rateAt(db, order.currency_id, date, companyOf(order)), company);
  const uom = uomName(db, row.line, row.product);
  const label = t(`${orderDisplayName(order)} - ${ellipsis(row.line.name || row.product?.name || '', 20)}; ${qtyText(row.invoiced)} ${uom} Billed, ${qtyText(row.received)} ${uom} Received at ${unitPriceText(priceUnit, currency)} each`);
  return { amount, amountCurrency, label };
}

/** The account the order's bill would post the line to (product or category expense account, fiscal position applied). */
function expenseAccount(db, order, line) {
  const bill = { move_type: 'in_invoice', company_id: companyOf(order), fiscal_position_id: order.fiscal_position_id ?? null, purchase_id: order.id };
  const { account, error } = invoiceLineOriginalAccount(db, bill, { product_id: line.product_id }, resolveDocumentJournal(db, bill));
  if (!account) throw new Error(error || 'No valid account for the invoice company');
  return account;
}

/** An active balance sheet account of the company: the accrual counterpart never posts to profit and loss. */
const usableAccount = (db, id, companyId) => {
  const account = id ? read(db, 'account.account', id) : null;
  return account && isValidAccrualAccount(account) && accountInCompany(account, companyId) ? account.id : null;
};

/**
 * The category's Bills to Receive (`kind` 'bills_to_receive') or Billed Not Received ('billed_not_received')
 * account, falling back to the company's (Odoo `_get_category_account`). An archived account, or one of another
 * company, is skipped; a saved account that is not a balance sheet account (income, expense, receivable, payable)
 * is refused rather than posting both sides of the accrual to profit and loss.
 */
export function purchaseAccrualAccount(db, product, kind, companyId = 1) {
  const [categoryField, companyField] = kind === 'billed_not_received'
    ? ['property_account_billed_not_received_id', 'account_billed_not_received_id']
    : ['property_account_bills_to_receive_id', 'account_bills_to_receive_id'];
  for (const id of [categoryProperty(db, product?.categ_id, categoryField, companyId), read(db, 'res.company', companyId)?.[companyField]]) {
    const account = id ? read(db, 'account.account', id) : null;
    if (!account || account.active === false || account.deprecated || !accountInCompany(account, companyId)) continue;
    if (!isValidAccrualAccount(account)) throw new Error(kind === 'billed_not_received'
      ? 'The Billed Not Received Account of the product category or the company must be a balance sheet account'
      : 'The Bills to Receive Account of the product category or the company must be a balance sheet account');
    return account.id;
  }
  return null;
}

/** One entry line; `balance` is debit-positive in company currency, `amountCurrency` in the order's currency. */
const entryLine = (db, order, balance, amountCurrency, accountId, name, distribution) => {
  const foreign = order.currency_id && order.currency_id !== companyCurrencyRecord(db, companyOf(order)).id;
  return {
    account_id: accountId, name,
    debit: balance > 0 ? balance : 0, credit: balance < 0 ? -balance : 0,
    ...(foreign ? { currency_id: order.currency_id, amount_currency: amountCurrency } : {}),
    ...(distribution && Object.keys(distribution).length ? { analytic_distribution: distribution } : {}),
  };
};

/**
 * Merge counterpart lines sharing an account and currency, blending their analytic distributions by weight
 * (Odoo `_merge_aml_vals`). Lines of one order share its currency, so their foreign amounts are summed.
 */
function mergeLines(lines, company) {
  const groups = new Map();
  for (const l of lines) {
    const key = `${l.account_id}|${l.currency_id ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  return [...groups.values()].map((group) => {
    if (group.length === 1) return group[0];
    const balances = group.map((l) => l.debit - l.credit);
    const total = roundCurrency(balances.reduce((s, b) => s + b, 0), company);
    const weight = balances.reduce((s, b) => s + Math.abs(b), 0);
    const distribution = {};
    group.forEach((l, i) => {
      for (const [account, pct] of Object.entries(l.analytic_distribution ?? {})) distribution[account] = (distribution[account] ?? 0) + pct * (weight ? Math.abs(balances[i]) / weight : 0);
    });
    const { analytic_distribution, ...first } = group[0];
    return {
      ...first, debit: total > 0 ? total : 0, credit: total < 0 ? -total : 0,
      ...(first.currency_id ? { amount_currency: group.reduce((s, l) => s + (Number(l.amount_currency) || 0), 0) } : {}),
      ...(Object.keys(distribution).length ? { analytic_distribution: distribution } : {}),
    };
  });
}

/** Whether two analytic distributions allocate the same percentages (an empty one equals none). */
const sameDistribution = (a, b) => {
  const left = Object.entries(a ?? {}).filter(([, pct]) => Number(pct));
  const right = new Map(Object.entries(b ?? {}).filter(([, pct]) => Number(pct)));
  return left.length === right.size && left.every(([key, pct]) => Math.abs(Number(pct) - Number(right.get(key))) < EPS);
};

/** First general journal of the company (Odoo `_compute_journal_id`). */
export const defaultAccrualJournal = (db, companyId) => records(db, 'account.journal')
  .filter((j) => j.type === 'general' && j.active !== false && (!j.company_id || j.company_id === companyId))
  .sort((a, b) => a.id - b.id)[0]?.id ?? null;

const NOTHING_TO_ACCRUE = "There doesn't appear to be anything to invoice for the selected order. However, you can use the amount field to force an accrual entry.";

/**
 * Lines of the accrual entry for `orders` at `date` (Odoo `_compute_move_vals`), with the order lines it covers.
 * `amount` forces a manual accrual for a single order.
 */
export function accrualEntryLines(db, orders, { date, account_id: accountId = null, amount = null } = {}) {
  const companyId = companyOf(orders[0]);
  const company = companyCurrencyRecord(db, companyId);
  const manual = orders.length === 1 && Number(amount) && (orders[0].order_line ?? []).some(productLine);
  if (manual) {
    const order = orders[0];
    const lines = (order.order_line ?? []).filter(productLine);
    const first = lines[0];
    const product = read(db, 'product', first.product_id);
    const accrual = usableAccount(db, accountId, companyId);
    if (!accrual) throw new Error('Select an Accrual Account to accrue a manual amount');
    const productAccount = perpetualGoods(db, order, product)
      ? productProperty(db, product, 'property_stock_valuation_account_id', companyId) ?? expenseAccount(db, order, first)
      : expenseAccount(db, order, first);
    const total = roundCurrency(Number(amount), company);
    // Order-wide distribution weighted by line totals (Odoo's 'Accrued total' ratio `price_total / total`). An order
    // whose totals give no usable weight (a zero total) is weighted by the lines' absolute totals instead, and evenly
    // when every line is zero, so a manual amount on a zero-priced order still reaches its projects: Odoo's ratio of 0
    // would leave the counterpart without analytics and the expense on the first line's project alone (parity evidence E121).
    const totals = lines.map((l) => amounts([l], documentCurrency(db, order)).total);
    const orderTotal = totals.reduce((s, v) => s + v, 0);
    const absolute = totals.reduce((s, v) => s + Math.abs(v), 0);
    const weight = (i) => (Math.abs(orderTotal) > EPS ? totals[i] / orderTotal : absolute > EPS ? Math.abs(totals[i]) / absolute : 1 / lines.length);
    const distribution = {};
    for (const [i, l] of lines.entries()) {
      for (const [account, pct] of Object.entries(l.analytic_distribution ?? {})) distribution[account] = (distribution[account] ?? 0) + pct * weight(i);
    }
    // The manual expense line is charged to every project of the order. Odoo 20 (account/wizard/accrued_orders.py
    // `_compute_move_vals`, manual branch) puts `product_lines[0].analytic_distribution` on it: when every product line
    // shares one distribution that is exactly what an Odoo user sees, and Mizan does the same. When the lines are
    // split between projects, the first line's distribution would charge the whole amount to the first project, so
    // the expense takes the order-wide distribution weighted by line totals instead, the one Odoo already gives the
    // 'Accrued total' counterpart: each project carries its share and nothing is charged twice.
    const shared = lines.every((l) => sameDistribution(l.analytic_distribution, first.analytic_distribution));
    const plain = { ...order, currency_id: null };
    return {
      lines: [entryLine(db, plain, total, total, productAccount, t('Manual entry'), shared ? first.analytic_distribution : distribution), entryLine(db, plain, -total, -total, accrual, t('Accrued total'), distribution)],
      covered: [], balance: total,
    };
  }
  const lines = [];
  const covered = [];
  let balance = 0;
  for (const order of orders) {
    const counterparts = [];
    for (const row of accrualRows(db, order, date)) {
      if (perpetualGoods(db, order, row.product)) continue;
      // As Odoo 20 (account/wizard/accrued_orders.py `_compute_move_vals`: `order_lines_with_entries |= order_lines`
    // before the company-currency `is_zero` check in `_get_accrual_main_line_vals`): every line accrued at this date is linked to the
      // entry, one whose amount rounds to zero in the company currency included, so while the entry stands it is
      // settled at this date's quantities and only accrued again once the entry is reversed.
      covered.push({ orderId: order.id, index: row.index, qty: row.qtyToBill });
      const { amount: value, amountCurrency, label } = rowAmounts(db, order, row, date);
      if (Math.abs(value) < EPS) continue;
      const kind = row.qtyToBill > 0 ? 'bills_to_receive' : 'billed_not_received';
      const accrual = usableAccount(db, accountId, companyId) ?? purchaseAccrualAccount(db, row.product, kind, companyId);
      if (!accrual) throw new Error(kind === 'bills_to_receive'
        ? 'Set a Bills to Receive Account on the product category or the company, or choose an Accrual Account'
        : 'Set a Billed Not Received Account on the product category or the company, or choose an Accrual Account');
      // As Odoo 20 (purchase/wizard/accrued_orders.py `_get_accrual_main_line_vals`: the 'Accrued total' counterpart
      // is built with `analytic_distribution=distribution`, the line's own): the counterpart carries it too.
      const distribution = row.line.analytic_distribution ?? null;
      lines.push(entryLine(db, order, value, amountCurrency, expenseAccount(db, order, row.line), label, distribution));
      counterparts.push(entryLine(db, order, -value, -amountCurrency, accrual, t('Accrued total'), distribution));
      balance += value;
    }
    lines.push(...mergeLines(counterparts, company));
  }
  if (!lines.length) throw new Error(orders.length === 1 ? NOTHING_TO_ACCRUE : 'There is nothing to accrue for the selected orders at this date.');
  return { lines, covered, balance };
}

/**
 * Wizard of the "Accrued Expense Entry" action (Odoo `account.accrued.orders.wizard` form, as Odoo 20.1 opens it
 * from Bills To Receive): the entry is dated today, the "as of" date, and reversed the next day.
 */
export function accrualWizardSpec(db, ids) {
  const orders = ids.map((id) => read(db, 'purchase.order', id)).filter(Boolean);
  const companyId = orders[0] ? companyOf(orders[0]) : (db.settings?.current_company_id ?? 1);
  const date = today();
  return {
    title: 'Create Bills to Receive Entry',
    confirmLabel: 'Create Entry',
    fields: [
      { name: 'journal_id', type: 'many2one', relation: 'account.journal', label: 'Journal', required: true, default: defaultAccrualJournal(db, companyId),
        domain: (j) => j.type === 'general' && j.active !== false && (!j.company_id || j.company_id === companyId) },
      { name: 'account_id', type: 'many2one', relation: 'account.account', label: 'Accrual Account',
        help: 'Leave empty to use the Bills to Receive or Billed Not Received account of each product category, or of the company.',
        domain: (a) => a.active !== false && !a.deprecated && accountInCompany(a, companyId) && ['liability_current', 'asset_current', 'asset_prepayments'].includes(a.account_type) },
      { name: 'amount', type: 'monetary', label: 'Amount', invisible: () => orders.length !== 1,
        help: 'Specify an arbitrary value that will be accrued on a default account for the entire order, regardless of the products on the different lines.' },
      { name: 'date', type: 'date', label: 'Date', required: true, default: date },
      { name: 'reversal_date', type: 'date', label: 'Reversal Date', required: true, default: addDays(date, 1) },
    ],
    // Odoo `_compute_reversal_date`: moving the date past the reversal date moves the reversal to the next day.
    onchange: (values, name) => (name === 'date' && values.date && (!values.reversal_date || values.reversal_date <= values.date)
      ? { reversal_date: addDays(values.date, 1) } : {}),
  };
}

/**
 * Book the accrual entry of `ids` (purchase orders) at `values.date`, reversed on `values.reversal_date`
 * (Odoo `create_entries`). The entry is posted; its reversal is posted now when its date has come, else scheduled.
 * The covered order lines record the entry so they are not accrued again while it stands.
 */
export function createAccrualEntry(db, ids, values = {}) {
  const orders = [...new Set(ids)].map((id) => read(db, 'purchase.order', id)).filter(Boolean);
  if (!orders.length) throw new Error('Please select at least one item from the list.');
  const { date, reversal_date: reversalDate } = values;
  if (!date || !reversalDate) throw new Error('Set the accrual date and the reversal date');
  if (reversalDate <= date) throw new Error('Reversal date must be posterior to date.');
  const companyId = companyOf(orders[0]);
  if (orders.some((o) => companyOf(o) !== companyId)) throw new Error('Entries can only be created for a single company at a time.');
  const companyCurrency = companyCurrencyRecord(db, companyId).id;
  if (new Set(orders.map((o) => o.currency_id ?? companyCurrency)).size > 1) throw new Error('Cannot create an accrual entry with orders in different currencies.');
  const journalId = Number(values.journal_id) || defaultAccrualJournal(db, companyId);
  const journal = journalId ? read(db, 'account.journal', journalId) : null;
  if (!journal || journal.type !== 'general' || (journal.company_id && journal.company_id !== companyId)) throw new Error('Select a miscellaneous journal of the company');
  const { lines, covered, balance } = accrualEntryLines(db, orders, { date, account_id: values.account_id ? Number(values.account_id) : null, amount: values.amount });
  const accrualType = balance >= 0 ? 'Bills to receive' : 'Billed not received';
  const made = create(db, 'account.move', {
    move_type: 'entry', state: 'draft', name: '/', company_id: companyId, journal_id: journal.id,
    date, invoice_date: date, ref: t(`${accrualType} entry as of ${date}`),
    auto_reverse: true, reverse_date: reversalDate, reverse_journal_id: journal.id,
    line_ids: lines,
  });
  let next = postMove(made.db, made.id, { reversalRef: t(`Reversal of: ${read(made.db, 'account.move', made.id).ref}`) });
  const entry = read(next, 'account.move', made.id);
  const reversal = records(next, 'account.move').find((m) => m.reversed_entry_id === entry.id);
  const reversalName = reversal?.name && reversal.name !== '/' ? reversal.name : (reversal?.ref ?? '');
  for (const order of orders) {
    const indexes = new Set(covered.filter((c) => c.orderId === order.id).map((c) => c.index));
    if (!indexes.size) continue;
    const current = read(next, 'purchase.order', order.id);
    next = write(next, 'purchase.order', order.id, {
      order_line: current.order_line.map((l, i) => (indexes.has(i) ? {
        ...l, accrual_move_ids: [...new Set([...(l.accrual_move_ids ?? []), entry.id])],
        accrual_qty: { ...(l.accrual_qty ?? {}), [entry.id]: covered.find((c) => c.orderId === order.id && c.index === i).qty },
      } : l)),
    });
    next = postNote(next, 'purchase.order', order.id, t(`Accrual entry created on ${date}: ${entry.name}. And its reverse entry: ${reversalName}.`));
  }
  return { db: next, id: entry.id, reversal_id: reversal?.id ?? null, go: `#/accounting/entries/${entry.id}` };
}
