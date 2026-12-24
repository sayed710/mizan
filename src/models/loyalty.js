import { create, read, write } from '../orm.js';
import { addDays, amounts, today } from './common.js';
import { computeLineTaxes, isSectionOrNote, replaceTaxSnapshot, resolveLineTaxes, taxRowsFactor, taxSnapshot } from './taxes.js';
import { allocateCents, findCompanyCurrencyRecord, round, roundCurrency } from '../money.js';

const numeric = (value) => Number(value) || 0;
const linesOf = (order, lines) => lines ?? order?.order_line ?? order?.lines ?? [];
const dateOf = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? today()).slice(0, 10);
const randomCode = () => globalThis.crypto.randomUUID().slice(0, 12).toUpperCase();
const cardsOf = (db) => db.records['loyalty.card'] ?? [];
const programsOf = (db) => db.records['loyalty.program'] ?? [];
const cardFor = (db, code) => cardsOf(db).find((card) => card.code === code);
// A program or card without a company is shared by every company.
const inCompanyOf = (record, order) => !record?.company_id || record.company_id === (order?.company_id ?? 1);
const orderCurrency = (db, order) => (db.records['res.currency'] ?? []).find((c) => c.id === order?.currency_id) ?? findCompanyCurrencyRecord(db, order?.company_id ?? 1);
/** The marker every reward line carries (program fixtures without an id are not stored programs). */
const rewardLine = (program, line) => (program?.id != null ? { ...line, is_reward: true, program_id: program.id } : line);
const giftLine = (program, amount) => rewardLine(program, { product_id: null, name: 'Discount: Gift Card', qty: 1, price_unit: -amount, discount: 0, tax: 0 });

/** A promotion, coupon, reward or gift card line, lines from before the is_reward marker included. */
export const isRewardLine = (line) => Boolean(line?.is_reward
  || (line && !line.product_id && Number(line.price_unit) < 0 && String(line.name ?? '').startsWith('Discount: ')));

/** The tax snapshot of a discount line: the discounted line's, without its fixed taxes. */
const TAX_KEYS = /^(tax(_|$)|group_tax_id$|invoice_legal_notes$|(invoice|refund)_repartition_line_ids$)/;
function discountTaxes(line, specs, kept) {
  if (kept.length === specs.length) return { tax: 0, ...Object.fromEntries(Object.entries(line).filter(([key]) => TAX_KEYS.test(key))) };
  const one = kept.length === 1 ? kept[0] : null;
  return replaceTaxSnapshot({ ...taxSnapshot(null), ...one, tax_ids: kept.map((t) => t.tax_id).filter((id) => id != null), ...(one ? {} : { tax_breakdown: kept }) });
}

/** What a tax snapshot says, without its defaults: equal for the same tax however the line stored it. */
const taxSig = (tax) => Object.entries(tax)
  .filter(([key, value]) => (key === 'tax_is_base_affected' ? value === false
    : value && !(Array.isArray(value) && !value.length) && !(key === 'tax_sequence' && value === 1)))
  .sort(([a], [b]) => a.localeCompare(b));

/**
 * Discount lines for `lines`, one per combination of taxes and carrying those taxes: `percent` of the lines, or a fixed
 * tax-included `amount` shared out in proportion (never more than the lines are worth). Fixed taxes are not discounted.
 */
export function discountLines(lines = [], { percent = null, amount = null, name = 'Discount', currency = null } = {}) {
  const groups = new Map();
  let total = 0;
  for (const line of lines) {
    if (isSectionOrNote(line)) continue;
    const { untaxed, taxes } = computeLineTaxes(line);
    const specs = resolveLineTaxes(line);
    const kept = specs.filter((t) => t.tax_type !== 'fixed');
    // `price` is in price_unit terms (included taxes inside), `total` is what the customer pays.
    let price = untaxed;
    let paid = untaxed;
    for (const tax of taxes.filter((t) => t.tax_type !== 'fixed')) {
      const value = tax.amount * taxRowsFactor(tax);
      paid += value;
      if (tax.tax_include) price += value;
    }
    total += paid;
    // Lines share a discount line only when everything its snapshot takes from them is the same.
    const key = JSON.stringify([kept.map(taxSig), line.tax_account_id ?? null, line.tax_tag_ids ?? null]);
    const group = groups.get(key) ?? { price: 0, total: 0, snapshot: discountTaxes(line, specs, kept), names: kept.map((t) => t.tax_name).filter(Boolean) };
    groups.set(key, { ...group, price: group.price + price, total: group.total + paid });
  }
  if (!(total > 0)) return [];
  const factor = Math.min(1, Math.max(0, percent != null ? numeric(percent) / 100 : numeric(amount) / total));
  const list = [...groups.values()];
  let parts = list.map((group) => roundCurrency(group.price * factor, currency) && group.price * factor);
  if (percent == null && factor > 0 && factor < 1) {
    // A fixed amount is shared in whole currency units, so per-line rounding cannot add one.
    let value = roundCurrency(Math.max(0, numeric(amount)), currency);
    if (value > numeric(amount) + 1e-9) value = roundCurrency(value - Number(currency?.rounding ?? 0.01), currency);
    const shares = allocateCents(value, list.map((group) => Math.max(0, group.total)), currency);
    parts = list.map((group, index) => shares[index] && group.price * shares[index] / group.total);
  }
  const used = list.map((group, index) => ({ ...group, part: parts[index] })).filter((group) => group.part);
  return used.map((group) => ({
    product_id: null,
    name: used.length > 1 && group.names.length ? `${name} - On products with the following taxes: ${group.names.join(', ')}` : name,
    qty: 1,
    price_unit: -round(group.part, 6),
    discount: 0,
    ...group.snapshot,
  }));
}

function matchingLines(lines, rule) {
  // Reward lines and delivery never count toward a rule (Odoo).
  return lines.filter((line) => !line.is_reward && !line.is_delivery && (rule?.product_id == null ? line.product_id != null : line.product_id === rule.product_id));
}

function ruleMetrics(lines, rule) {
  const matching = matchingLines(lines, rule);
  return {
    lines: matching,
    qty: matching.reduce((sum, line) => sum + numeric(line.qty), 0),
    amount: amounts(matching).total,
  };
}

function ruleSatisfied(lines, rule) {
  if (!rule) return true;
  const metrics = ruleMetrics(lines, rule);
  return metrics.qty >= numeric(rule.minimum_qty) && metrics.amount >= numeric(rule.minimum_amount);
}

function programDateAndChannel(program, date, channel) {
  if (program.active === false) return false;
  const on = dateOf(date);
  if (program.date_from && on < dateOf(program.date_from)) return false;
  if (program.date_to && on > dateOf(program.date_to)) return false;
  if (channel === 'sale' && program.sale_ok === false) return false;
  if (channel === 'pos' && program.pos_ok === false) return false;
  if (program.limit_usage && numeric(program.usage_count) >= numeric(program.max_usage)) return false;
  return true;
}

function programRulesMatch(program, lines) {
  const rules = program.rule_ids ?? [];
  return !rules.length || rules.some((rule) => ruleSatisfied(lines, rule));
}

function assertAvailableCard(card, date) {
  if (!card) throw new Error('Unknown coupon or gift card code');
  if (card.state === 'used') throw new Error('This code has already been used');
  if (card.state === 'expired' || (card.expiration_date && dateOf(date) > dateOf(card.expiration_date))) {
    throw new Error('This code has expired');
  }
}

function assertUsageAvailable(program) {
  if (program.limit_usage && numeric(program.usage_count) >= numeric(program.max_usage)) {
    throw new Error('This program has reached its usage limit');
  }
}

/** Generate unique, partner-assigned coupon or card codes without mutating the input db. */
export function generateCoupons(db, programId, { count, partnerIds = [], points = 1, expiration = null, codeFn = randomCode } = {}) {
  const program = read(db, 'loyalty.program', programId);
  if (!program) throw new Error(`Loyalty program #${programId} not found`);
  const quantity = Number(count);
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error('Coupon count must be a non-negative integer');

  let next = db;
  for (let i = 0; i < quantity; i++) {
    const partner_id = partnerIds.length ? partnerIds[i % partnerIds.length] : null;
    const code = String(codeFn(i, programId, partner_id) ?? '').trim().toUpperCase();
    if (!code) throw new Error('Coupon codes cannot be empty');
    if (cardsOf(next).some((card) => card.code === code)) throw new Error(`Coupon code ${code} already exists`);
    next = create(next, 'loyalty.card', {
      program_id: programId,
      partner_id,
      code,
      company_id: program.company_id ?? null,
      points: numeric(points),
      expiration_date: expiration ?? null,
      state: 'active',
    }).db;
  }
  return next;
}

/** Return the active programs whose context and at least one rule match this order. */
export function applicablePrograms(db, order, { lines, code, date, channel = 'sale' } = {}) {
  const orderLines = linesOf(order, lines);
  const on = date ?? order?.date_order ?? today();
  return programsOf(db).filter((program) => {
    if (!inCompanyOf(program, order) || !programDateAndChannel(program, on, channel)) return false;
    if (program.trigger === 'with_code' && String(code ?? '') !== String(program.code ?? '')) return false;
    return programRulesMatch(program, orderLines);
  });
}

/** Compute accounting lines for a discount or free-product reward. */
export function computeRewardLines(db, program, reward, lines = [], currency = null) {
  if (!reward) return [];
  if (reward.reward_type === 'discount') {
    // Delivery is not discounted (Odoo).
    const goods = lines.filter((line) => !line.is_delivery);
    const total = Math.max(0, amounts(goods, currency).total);
    let target = goods;
    if (reward.discount_applicability === 'cheapest') {
      // One unit of the product with the lowest unit price.
      const units = goods
        .filter((line) => line.product_id != null && numeric(line.qty) > 0)
        .map((line) => ({ ...line, qty: 1 }))
        .filter((line) => amounts([line], currency).total > 0)
        .sort((a, b) => amounts([a], currency).total - amounts([b], currency).total);
      target = units.slice(0, 1);
    } else if (reward.discount_applicability === 'specific') {
      target = goods.filter((line) => line.product_id === reward.discount_product_id);
    }
    const basis = Math.max(0, amounts(target, currency).total);
    const percent = (reward.discount_mode ?? 'percent') === 'percent' ? numeric(reward.discount) : null;
    const raw = percent != null ? basis * percent / 100 : numeric(reward.discount);
    if (!(total > 0 && basis > 0 && raw > 0)) return [];
    // A discount never takes the order below zero.
    const value = raw > total ? { amount: total } : percent != null ? { percent } : { amount: Math.min(raw, basis) };
    return discountLines(target, { ...value, name: `Discount: ${reward.description || program?.name || 'Reward'}`, currency })
      .map((line) => rewardLine(program, line));
  }

  if (reward.reward_type !== 'product' || reward.reward_product_id == null) return [];
  const rewardQty = numeric(reward.reward_product_qty) || 1;
  let qty = rewardQty;
  if (program?.program_type === 'buy_x_get_y') {
    const rules = (program.rule_ids ?? []).filter((rule) => numeric(rule.minimum_qty) > 0);
    if (!rules.length) return [];
    const freeUnits = rules.map((rule) => {
      const metrics = ruleMetrics(lines, rule);
      return ruleSatisfied(lines, rule) ? Math.floor(metrics.qty / numeric(rule.minimum_qty)) * rewardQty : 0;
    });
    qty = Math.max(...freeUnits, 0);
  }
  if (qty <= 0) return [];
  return [rewardLine(program, {
    product_id: reward.reward_product_id,
    name: reward.description || read(db, 'product', reward.reward_product_id)?.name || 'Free Product',
    qty,
    price_unit: 0,
    discount: 0,
    tax: 0,
  })];
}

function assertProgramForOrder(db, program, order, orderLines, { channel, date, code }) {
  if (!programDateAndChannel(program, date, channel)) {
    if (program.date_to && dateOf(date) > dateOf(program.date_to)) throw new Error('This promotion code has expired');
    throw new Error('This promotion code is not active for this channel or date');
  }
  if (program.trigger === 'with_code' && String(code ?? '') !== String(program.code ?? '')) {
    throw new Error('This promotion code is not valid');
  }
  if (!programRulesMatch(program, orderLines)) throw new Error('This code does not meet the order requirements');
  assertUsageAvailable(program);
  return applicablePrograms(db, order, { lines: orderLines, partnerId: order.partner_id, code: program.code, date, channel }).some((p) => p.id === program.id);
}

// ponytail: one reward per code, the richest the card can afford; a reward picker would let the cashier choose.
function cardReward(program, card) {
  const affordable = (program.reward_ids ?? []).filter((reward) => numeric(reward.required_points) <= numeric(card.points));
  return affordable.toSorted((a, b) => numeric(b.required_points) - numeric(a.required_points))[0];
}

/** Apply a program, coupon, or gift-card code to the order's current lines. */
export function applyCode(db, order, code, { channel = 'sale', date = today() } = {}) {
  const value = String(code ?? '').trim();
  if (!value) throw new Error('Unknown promotion code');
  const orderLines = linesOf(order);
  const program = programsOf(db).find((item) => String(item.code ?? '') === value && inCompanyOf(item, order));
  if (program) {
    if (!assertProgramForOrder(db, program, order, orderLines, { channel, date, code: value })) {
      throw new Error('This promotion code is not valid for this order');
    }
    const added = (program.reward_ids ?? []).flatMap((reward) => computeRewardLines(db, program, reward, orderLines, orderCurrency(db, order)));
    return { lines: [...orderLines, ...added], programId: program.id, pointsSpent: 0 };
  }

  const card = cardsOf(db).find((item) => item.code === value && inCompanyOf(item, order));
  if (!card) throw new Error('Unknown promotion code or coupon/gift card code');
  assertAvailableCard(card, date);
  const linkedProgram = read(db, 'loyalty.program', card.program_id);
  if (!linkedProgram) throw new Error('This card is not linked to a loyalty program');
  if (!inCompanyOf(linkedProgram, order)) throw new Error('Unknown promotion code or coupon/gift card code');
  if (card.partner_id != null && order.partner_id != null && card.partner_id !== order.partner_id) {
    throw new Error('This code belongs to another customer');
  }
  if (!programDateAndChannel(linkedProgram, date, channel)) {
    if (linkedProgram.date_to && dateOf(date) > dateOf(linkedProgram.date_to)) throw new Error('This code has expired');
    throw new Error('This code is not active for this channel or date');
  }

  if (linkedProgram.program_type === 'gift_card') {
    const amount = round(Math.min(Math.max(0, amounts(orderLines).total), Math.max(0, numeric(card.points))));
    return { lines: [...orderLines, ...(amount ? [giftLine(linkedProgram, amount)] : [])], card, programId: linkedProgram.id, pointsSpent: amount };
  }

  if (!programRulesMatch(linkedProgram, orderLines)) throw new Error('This code does not meet the order requirements');
  const reward = cardReward(linkedProgram, card);
  if (!reward && (linkedProgram.reward_ids ?? []).some((item) => numeric(item.required_points) > 0)) {
    throw new Error('Insufficient loyalty points for this reward');
  }
  const added = computeRewardLines(db, linkedProgram, reward, orderLines, orderCurrency(db, order));
  return { lines: [...orderLines, ...added], card, programId: linkedProgram.id, pointsSpent: numeric(reward?.required_points) };
}

/**
 * The uses an order still holds: deleting any of a use's reward lines releases it, so nothing is spent for a removed
 * discount. Uses recorded before the lines were marked are kept as they are.
 */
export function liveUses(db, order) {
  const rewards = linesOf(order).filter((line) => line.is_reward);
  return (order?.loyalty_uses ?? []).filter((use) => {
    if (!use.marked) return true;
    const card = use.cardCode ? cardFor(db, use.cardCode)?.id ?? null : null;
    return rewards.filter((line) => line.program_id === use.programId && (line.coupon_id ?? null) === card).length >= (use.n ?? 1);
  });
}

// Odoo's "global" discounts, on the whole order: only the best one is kept.
const isGlobal = (reward) => reward.reward_type === 'discount' && (reward.discount_applicability ?? 'order') === 'order';

/**
 * Recompute every reward line from the order's other lines: free products, then discounts (only the best order-wide
 * one, the earlier on a tie), then gift cards, which pay what is left. A use that no longer applies gets no line and is
 * dropped. `added` are new uses: { code, programId, cardCode, gift, auto, marked: true }.
 */
export function rewardState(db, order, { uses = liveUses(db, order), added = [], date = today(), channel = 'sale' } = {}) {
  const currency = orderCurrency(db, order);
  // Reward lines from before the marker are kept only when a code of that time backs them, so a recompute never stacks on them.
  const recompute = added.length || uses.some((use) => use.marked);
  const backed = (line) => uses.some((use) => !use.marked && Boolean(use.gift) === (line.name === 'Discount: Gift Card'));
  const base = linesOf(order).filter((line) => !line.is_reward && (!recompute || !isRewardLine(line) || backed(line)));
  const found = [...uses.filter((use) => use.marked), ...added].flatMap((use) => {
    const program = read(db, 'loyalty.program', use.programId);
    const card = use.cardCode ? cardFor(db, use.cardCode) : null;
    if (!program || !inCompanyOf(program, order) || (use.cardCode && (!inCompanyOf(card, order) || (!card || card.state === 'used' || card.state === 'expired' || (card.expiration_date && dateOf(date) > dateOf(card.expiration_date)))))) return [];
    // A code that has run out is refused, not silently dropped; an automatic promotion just stops applying.
    if (!use.auto) assertUsageAvailable(program);
    if (!programDateAndChannel(program, date, channel) || (!use.gift && !programRulesMatch(program, base))) return [];
    const rewards = use.gift ? [] : card ? [cardReward(program, card)].filter(Boolean) : program.reward_ids ?? [];
    return [{ use, program, card, rewards }];
  });

  let lines = base;
  const made = new Map(found.map((entry) => [entry, []]));
  const mark = (entry, reward) => computeRewardLines(db, entry.program, reward, lines, currency)
    .map((line) => (entry.card ? { ...line, coupon_id: entry.card.id } : line));
  const add = (entry, rows) => {
    made.set(entry, [...made.get(entry), ...rows]);
    lines = [...lines, ...rows];
  };
  const each = (wanted) => found.forEach((entry) => entry.rewards.filter(wanted).forEach((reward) => add(entry, mark(entry, reward))));
  each((reward) => reward.reward_type === 'product');
  each((reward) => reward.reward_type === 'discount' && !isGlobal(reward));

  let best = null;
  for (const entry of found) {
    for (const reward of entry.rewards.filter(isGlobal)) {
      const rows = mark(entry, reward);
      const value = -amounts(rows, currency).total;
      if (value > (best?.value ?? 0)) best = { entry, rows, value };
    }
  }
  if (best) add(best.entry, best.rows);

  for (const entry of found.filter((item) => item.use.gift)) {
    const amount = roundCurrency(Math.min(Math.max(0, amounts(lines, currency).total), Math.max(0, numeric(entry.card.points))), currency);
    if (amount) add(entry, [{ ...giftLine(entry.program, amount), coupon_id: entry.card.id }]);
  }

  const marked = found.filter((entry) => made.get(entry).length).map((entry) => ({
    ...entry.use,
    n: made.get(entry).length,
    spent: entry.use.gift ? -made.get(entry)[0].price_unit : entry.card ? numeric(entry.rewards[0].required_points) : 0,
  }));
  return { lines, uses: [...uses.filter((use) => !use.marked), ...marked] };
}

const stored = (db, order) => order?.id != null && read(db, 'sale.order', order.id);

/** Apply a typed code to a quotation; consumed when the order is confirmed. */
export function applyOrderCode(db, order, code) {
  const uses = liveUses(db, order);
  if (uses.some((use) => use.code === code)) throw new Error('This code is already applied to this order');
  const applied = applyCode(db, order, code, { channel: 'sale' });
  const gift = read(db, 'loyalty.program', applied.programId)?.program_type === 'gift_card';
  // No cardCode key without a card: sync refuses undefined members in stored JSON.
  const use = { code, programId: applied.programId, ...(applied.card ? { cardCode: applied.card.code } : {}), gift, marked: true };
  const state = rewardState(db, order, { uses, added: [use] });
  if (!state.uses.some((use) => use.code === code)) {
    throw new Error(applied.lines.length > linesOf(order).length ? 'A better global discount is already applied' : 'There is nothing to discount');
  }
  return write(db, 'sale.order', order.id, { order_line: state.lines, loyalty_uses: state.uses });
}

/** The "Promotions" button: the automatic promotions the order qualifies for, replacing those applied before. */
export function applyPromotions(db, order) {
  const previous = liveUses(db, order);
  const kept = previous.filter((use) => !use.auto);
  const programs = applicablePrograms(db, order, { date: today(), channel: 'sale' }).filter((program) => program.trigger !== 'with_code'
    && ['promotion', 'buy_x_get_y'].includes(program.program_type) && !kept.some((use) => use.programId === program.id));
  const state = rewardState(db, order, { uses: kept, added: programs.map((program) => ({ programId: program.id, auto: true, marked: true })) });
  if (!state.uses.some((use) => use.auto) && !previous.some((use) => use.auto)) throw new Error('No promotion applies to this order');
  return write(db, 'sale.order', order.id, { order_line: state.lines, loyalty_uses: state.uses });
}

/** Calculate points earned from the program's matching rules. */
export function earnPoints(db, program, lines = [], total = amounts(lines).total) {
  const rules = program?.rule_ids ?? [];
  // Odoo: multiply first, then round down to 2 decimals.
  const down = (value) => Math.floor(value * 100 + 1e-7) / 100;
  return round(rules.reduce((sum, rule) => {
    if (!ruleSatisfied(lines, rule)) return sum;
    const metrics = ruleMetrics(lines, rule);
    const mode = rule.reward_point_mode ?? 'order';
    const amount = numeric(rule.reward_point_amount);
    if (mode === 'order') return sum + amount;
    if (mode === 'money') {
      const spent = rule.product_id == null ? numeric(total) : metrics.amount;
      return sum + down(Math.max(0, spent) * amount);
    }
    if (mode === 'unit') return sum + down(metrics.qty * amount);
    return sum;
  }, 0));
}

/** Commit one program use and any coupon/loyalty card balance changes. */
export function confirmProgramUsage(db, programId, { cardCode, pointsSpent = 0, pointsEarned = 0, partnerId = null } = {}) {
  const program = read(db, 'loyalty.program', programId);
  if (!program) throw new Error(`Loyalty program #${programId} not found`);
  assertUsageAvailable(program);

  let next = db;
  const spent = Math.max(0, numeric(pointsSpent));
  const earned = Math.max(0, numeric(pointsEarned));
  const card = cardCode ? cardsOf(db).find((item) => item.code === cardCode) : null;

  if (cardCode && (!card || card.program_id !== programId)) throw new Error('Unknown coupon or loyalty card code');
  if (card) {
    assertAvailableCard(card, today());
    if (partnerId != null && card.partner_id != null && card.partner_id !== partnerId) throw new Error('This code belongs to another customer');
  }

  if (program.program_type === 'loyalty') {
    let loyaltyCard = card ?? cardsOf(db).find((item) => item.program_id === programId && item.partner_id === partnerId && item.state === 'active');
    if (loyaltyCard && numeric(loyaltyCard.points) < spent) throw new Error('Insufficient loyalty points');
    if (!loyaltyCard && spent > 0) throw new Error('Insufficient loyalty points');
    if (!loyaltyCard && earned > 0) {
      if (partnerId == null) throw new Error('A customer is required to create a loyalty card');
      const code = randomCode();
      if (cardsOf(db).some((item) => item.code === code)) throw new Error(`Coupon code ${code} already exists`);
      next = create(next, 'loyalty.card', { program_id: programId, partner_id: partnerId, code, points: earned, state: 'active', company_id: program.company_id ?? null }).db;
    } else if (loyaltyCard) {
      next = write(next, 'loyalty.card', loyaltyCard.id, {
        points: round(numeric(loyaltyCard.points) - spent + earned),
        state: 'active',
      });
    }
  } else if (card && program.program_type === 'gift_card') {
    if (numeric(card.points) < spent) throw new Error('Insufficient gift card balance');
    const remaining = round(numeric(card.points) - spent);
    next = write(next, 'loyalty.card', card.id, { points: remaining, state: remaining === 0 ? 'used' : 'active' });
  } else if (card) {
    next = write(next, 'loyalty.card', card.id, { state: 'used' });
  }

  return write(next, 'loyalty.program', programId, { usage_count: numeric(program.usage_count) + 1 });
}

/**
 * Add what a confirmed order earns in the customer's loyalty programs to its uses (Odoo sale_loyalty). Money spent with
 * gift cards earns nothing; discounts lower what was paid; delivery does not count.
 */
function withEarned(db, order, uses, lines, date = today()) {
  if (order.partner_id == null) return uses;
  const goods = lines.filter((line) => !line.is_delivery);
  const paid = amounts(goods.filter((line) => !(line.is_reward && read(db, 'loyalty.program', line.program_id)?.program_type === 'gift_card'))).total;
  return applicablePrograms(db, order, { lines: goods, date, channel: 'sale' })
    .filter((program) => program.program_type === 'loyalty' && program.trigger !== 'with_code')
    .reduce((list, program) => {
      const earned = earnPoints(db, program, goods, paid);
      if (!(earned > 0)) return list;
      const at = list.findIndex((use) => use.programId === program.id);
      return at < 0 ? [...list, { programId: program.id, spent: 0, earned, earn: true, marked: true }] : list.map((use, index) => (index === at ? { ...use, earned } : use));
    }, uses);
}

/** Consume the codes applied to an order when it is confirmed (coupons used, points and gift balances spent). */
export function consumeOrderCodes(db, order) {
  const held = liveUses(db, order);
  // Checked before recomputing, which would quietly shrink or drop the reward the customer was quoted.
  for (const use of held.filter((item) => item.cardCode)) {
    const card = cardFor(db, use.cardCode);
    // The card may have been spent elsewhere since the line was added: it never discounts more than it pays.
    if (use.gift && !(numeric(card?.points) >= numeric(use.spent) - 0.005)) throw new Error('Gift card balance has changed; remove the gift card line and apply the code again');
    if (use.marked) assertAvailableCard(card, today());
    if (use.marked && !use.gift && numeric(card.points) < numeric(use.spent) - 0.005) throw new Error('Insufficient loyalty points');
  }
  const state = rewardState(db, order, { uses: held });
  let next = db;
  const uses = withEarned(db, order, state.uses, state.lines).map((use) => {
    const program = read(next, 'loyalty.program', use.programId);
    // The card used, or the customer's own loyalty card (which the first points create).
    const find = (source) => (use.cardCode ? cardFor(source, use.cardCode) : program?.program_type === 'loyalty'
      ? cardsOf(source).find((card) => card.program_id === use.programId && card.partner_id === order.partner_id && card.state === 'active') : null);
    const card = find(next);
    const before = numeric(program?.usage_count);
    if (use.gift) next = giftCardPay(next, use.cardCode, use.spent).db;
    else next = confirmProgramUsage(next, use.programId, { cardCode: use.cardCode, pointsSpent: use.spent, pointsEarned: use.earned, partnerId: order.partner_id });
    const after = card ? read(next, 'loyalty.card', card.id) : find(next);
    // consumed_points is what left the card (negative when the order earned more than it spent).
    return { ...use, consumed_card_id: after?.id ?? null, consumed_points: after ? round(numeric(card?.points) - numeric(after.points)) : 0,
      consumed_state: card?.state ?? 'active', consumed_usage: numeric(read(next, 'loyalty.program', use.programId)?.usage_count) - before };
  });
  const recomputed = [...linesOf(order), ...state.lines].some((line) => line.is_reward);
  if (!stored(next, order) || (!recomputed && !uses.length && !order.loyalty_uses?.length)) return next;
  return write(next, 'sale.order', order.id, { ...(recomputed ? { order_line: state.lines } : {}), loyalty_uses: uses });
}

/** An order's codes without what confirming recorded on them. */
const appliedUses = (order) => (order?.loyalty_uses ?? []).filter((use) => !use.earn).map(({ consumed_card_id, consumed_points, consumed_state, consumed_usage, earned, ...use }) => use);

/** Undo only what this confirmation consumed, preserving later top-ups and other orders' uses. */
export function restoreOrderCodes(db, order) {
  let next = db;
  for (const use of order.loyalty_uses ?? []) {
    const card = use.consumed_card_id && read(next, 'loyalty.card', use.consumed_card_id);
    if (card) next = write(next, 'loyalty.card', card.id, { points: Math.max(0, round(numeric(card.points) + numeric(use.consumed_points))), state: use.consumed_state });
    const program = read(next, 'loyalty.program', use.programId);
    if (program && use.consumed_usage) next = write(next, 'loyalty.program', program.id, { usage_count: Math.max(0, numeric(program.usage_count) - use.consumed_usage) });
  }
  const uses = appliedUses(order);
  return (order.loyalty_uses?.length && stored(next, order)) ? write(next, 'sale.order', order.id, { loyalty_uses: uses }) : next;
}

const isConfirmed = (order) => order?.state === 'sale' || order?.state === 'done';

const rewardsOf = (order) => (order?.order_line ?? []).filter((line) => line.is_reward);
const lineKey = (line) => JSON.stringify([line.program_id, line.coupon_id ?? null, line.product_id ?? null, numeric(line.qty), numeric(line.price_unit), numeric(line.discount), resolveLineTaxes(line).map(taxSig)]);
const MISMATCH = 'A reward line does not match the codes applied to this order';
const UNKNOWN = 'Unknown promotion code or coupon/gift card code';

/** Whether `order` only keeps reward lines `before` already had. */
function keepsRewards(before, order) {
  const held = rewardsOf(before).map(lineKey);
  return rewardsOf(order).every((line) => {
    const at = held.indexOf(lineKey(line));
    if (at >= 0) held.splice(at, 1);
    return at >= 0;
  });
}

// What rewards are computed from (company, currency, customer, goods in their order); lines without a quantity (sections, down payments) add nothing.
const goodsKey = (order) => JSON.stringify([order?.company_id ?? 1, order?.currency_id ?? null, order?.partner_id ?? null,
  (order?.order_line ?? []).filter((line) => !line.is_reward && numeric(line.qty)).map((line) => `${lineKey(line)}${line.is_delivery ? ' delivery' : ''}`)]);
const stable = (value) => JSON.stringify(value, (key, item) => (item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item));

/**
 * A change to a confirmed order: its codes stay as recorded (cancelling only takes off what confirming added), and its
 * rewards are checked again when they, the goods or the customer change. Returns an error or null.
 */
function confirmedEditError(db, original, before, order) {
  const staying = isConfirmed(order);
  const uses = staying ? (item) => item.loyalty_uses ?? [] : appliedUses;
  if (stable(uses(before)) !== stable(uses(order))) return MISMATCH;
  const untouched = () => keepsRewards(before, order) && goodsKey(before) === goodsKey(order);
  if (!staying || !rewardsOf(order).length || untouched()) return null;
  return forgedRewardError(db, original, before, order, []);
}

/**
 * Whether what confirming recorded on a use can be what it took: a cancel gives exactly that back, so it names the use's
 * own card (or the customer's, for points earned), as it was, and no more points or uses than the use took or earned.
 */
function honestConsumption(db, order, use, program, card) {
  const points = numeric(use.consumed_points);
  const usage = numeric(use.consumed_usage);
  if (usage < 0 || usage > 1) return false;
  if (use.consumed_card_id == null) return !points;
  const taken = card ?? read(db, 'loyalty.card', use.consumed_card_id);
  if (taken?.id !== use.consumed_card_id || taken.program_id !== program.id || (!card && taken.partner_id !== order.partner_id)) return false;
  if ((use.consumed_state ?? 'active') !== 'active' && use.consumed_state !== card?.state) return false;
  const spent = card && ['gift_card', 'loyalty'].includes(program.program_type) ? numeric(use.spent) : 0;
  return points <= spent + 0.005 && points >= -numeric(use.earned) - 0.005;
}

/**
 * Recompute the rewards from the order's goods and authorised uses: every submitted reward line must be one of them and
 * no larger (within a cent). A confirmed order keeps the uses it was confirmed with. `restored` are the orders the change
 * takes out of confirmation. Returns an error or null.
 */
function forgedRewardError(db, original, before, order, restored) {
  const confirmed = isConfirmed(before);
  const uses = (confirmed ? before : order).loyalty_uses ?? [];
  // Programs and cards as they stood before the confirmations; ones this change adds are taken as submitted.
  const held = [...restored, ...(confirmed ? [before] : [])].reduce(restoreOrderCodes, original);
  const merged = (model, asNew = (record) => record) => {
    const known = held.records[model] ?? [];
    const ids = new Set(known.map((record) => record.id));
    return [...known, ...(db.records[model] ?? []).filter((record) => !ids.has(record.id)).map(asNew)];
  };
  const programs = merged('loyalty.program');
  const typeOf = (card) => programs.find((program) => program.id === card.program_id)?.program_type;
  // A card pays no more than the use recorded (checked against its balance when confirming).
  const cards = merged('loyalty.card', (card) => ({ ...card, state: 'active' })).map((card) => {
    const use = uses.find((item) => item.cardCode === card.code);
    if (!use) return card;
    const spent = numeric(use.spent);
    return { ...card, points: ['gift_card', 'loyalty'].includes(typeOf(card)) ? spent : Math.min(numeric(card.points), spent) };
  });
  const basis = { ...held, records: { ...held.records, 'loyalty.program': programs, 'loyalty.card': cards } };

  // ponytail: an offline confirmation syncs within a week; an older one is checked as of today.
  const on = order.date_confirmed;
  const date = confirmed ? before.date_confirmed ?? today() : on && on <= today() && on >= addDays(today(), -7) ? on : today();
  // Points a confirmation earns are those the programs give for its goods.
  const earnable = confirmed ? [] : withEarned(basis, order, [], linesOf(order), date);
  const overEarned = (use) => numeric(use.earned) > numeric(earnable.find((item) => item.programId === use.programId)?.earned) + 0.005;
  if (!confirmed && (uses.some(overEarned) || new Set(uses.filter((use) => use.earned).map((use) => use.programId)).size < uses.filter((use) => use.earned).length)) return MISMATCH;

  const authorised = new Map();
  for (const use of uses) {
    const program = read(basis, 'loyalty.program', use.programId);
    const card = use.cardCode ? cardFor(basis, use.cardCode) : null;
    if (!program || (use.cardCode && card?.program_id !== program.id) || (use.gift && (!card || program.program_type !== 'gift_card'))) return UNKNOWN;
    if (card && !use.gift && card.partner_id != null && order.partner_id != null && card.partner_id !== order.partner_id) return 'This code belongs to another customer';
    if (!confirmed && !honestConsumption(db, order, use, program, card)) return MISMATCH;
    // Without a card: an automatic promotion, or the program's own code.
    const allowed = card || (use.auto ? program.trigger !== 'with_code' && ['promotion', 'buy_x_get_y'].includes(program.program_type)
      : Boolean(use.code) && String(program.code ?? '') === String(use.code));
    if (allowed) authorised.set(JSON.stringify([use.programId, use.cardCode, use.auto, use.code]), use);
  }

  if (!rewardsOf(order).length) return null;

  let left;
  try {
    left = rewardsOf({ order_line: rewardState(basis, order, { uses: [...authorised.values()], date }).lines });
  } catch (error) {
    return error.message;
  }
  const tolerance = Number(orderCurrency(basis, order)?.rounding ?? 0.01) + 1e-9;
  const same = (a, b) => (a ?? null) === (b ?? null);
  const taxes = (line) => JSON.stringify(resolveLineTaxes(line).map(taxSig));
  for (const line of rewardsOf(order)) {
    const sent = computeLineTaxes(line);
    const at = left.findIndex((other) => {
      const want = computeLineTaxes(other);
      return same(other.program_id, line.program_id) && same(other.coupon_id, line.coupon_id) && same(other.product_id, line.product_id)
        && numeric(line.qty) >= 0 && numeric(line.qty) <= numeric(other.qty)
        && sent.total >= want.total - tolerance && sent.untaxed >= want.untaxed - tolerance
        // A smaller discount is the customer's loss, but a reward line that charges would earn points on it.
        && sent.total <= Math.max(0, want.total) + tolerance && sent.untaxed <= Math.max(0, want.untaxed) + tolerance
        && ((!sent.total && !want.total) || taxes(line) === taxes(other));
    });
    if (at < 0) return MISMATCH;
    left = left.toSpliced(at, 1);
  }
  return null;
}

/**
 * Server check when sales orders are confirmed (sync replays guards, not the Confirm button): every reward line is backed
 * by a code recorded on its order, and the cards and limited programs cover all the orders the change confirms, so two
 * offline clients cannot spend one card twice. Unless an administrator saves them, reward lines must also be what the
 * programs give, and a confirmed order keeps its codes (confirmedEditError). Compared with the records before the change;
 * returns an error or null.
 */
export function rewardOrderError(db, before, order, ctx) {
  const original = ctx?.originalDb;
  if (!original) return null;
  if (isConfirmed(before)) return ctx.isAdmin ? null : confirmedEditError(db, original, before, order);
  if (!isConfirmed(order)) return null;
  const uses = order.loyalty_uses ?? [];
  const rewards = (order.order_line ?? []).filter((line) => line.is_reward);
  const cardId = (use) => (use.cardCode ? cardFor(db, use.cardCode)?.id ?? null : null);
  const backs = (use, line) => use.programId === line.program_id && cardId(use) === (line.coupon_id ?? null);
  const paidBy = (use) => -amounts(rewards.filter((line) => backs(use, line))).total;
  if (rewards.some((line) => !uses.some((use) => backs(use, line))) || uses.some((use) => use.gift && paidBy(use) > numeric(use.spent) + 0.005)) {
    return MISMATCH;
  }
  if (uses.some((use) => !inCompanyOf(read(db, 'loyalty.program', use.programId), order))) return UNKNOWN;

  const previous = new Map((original.records['sale.order'] ?? []).map((item) => [item.id, item]));
  const changed = (db.records['sale.order'] ?? []).filter((item) => previous.get(item.id) !== item);
  const spending = changed.filter((item) => isConfirmed(item) && !isConfirmed(previous.get(item.id))).flatMap((item) => item.loyalty_uses ?? []);
  // Orders the same change cancels give back what their confirmation took.
  const cancelled = changed.filter((item) => !isConfirmed(item) && isConfirmed(previous.get(item.id))).map((item) => previous.get(item.id));
  const restored = cancelled.flatMap((item) => item.loyalty_uses ?? []);
  const sum = (rows, value) => rows.reduce((total, row) => total + numeric(value(row)), 0);

  // Points paid at the point of sale count for the card's own program; a sale recorded without them per program counts
  // only when there is a single loyalty program.
  const onlyProgram = programsOf(original).filter((program) => program.program_type === 'loyalty').length === 1;
  const posEarned = (item, programId) => {
    const rows = item.loyalty_uses ?? [];
    if (rows.some((use) => use.earned != null)) return sum(rows.filter((use) => use.programId === programId), (use) => use.earned);
    return onlyProgram ? item.loyalty_points_earned : 0;
  };

  for (const use of uses) {
    const card = use.cardCode && cardFor(original, use.cardCode);
    if (card) {
      const type = read(original, 'loyalty.program', card.program_id)?.program_type;
      const staged = read(db, 'loyalty.card', card.id);
      const back = restored.filter((item) => item.consumed_card_id === card.id);
      const mine = spending.filter((item) => item.cardCode === card.code);
      if (type === 'gift_card' || type === 'loyalty') {
        // Loyalty points may also arrive with the same change: earned by its orders or paid at the point of sale.
        const earned = type !== 'loyalty' ? 0 : sum(spending.filter((item) => item.programId === card.program_id && (item.cardCode === card.code || item.consumed_card_id === card.id)), (item) => item.earned)
          + sum((db.records['pos.order'] ?? []).filter((item) => item.partner_id === card.partner_id && item.state === 'paid'
            && read(original, 'pos.order', item.id)?.state !== 'paid'), (item) => posEarned(item, card.program_id));
        const left = numeric(card.points) + sum(back, (item) => item.consumed_points) + earned - sum(mine, (item) => item.spent);
        if (left < -0.005 || numeric(staged?.points) > left + 0.005) {
          return type === 'loyalty' ? 'Insufficient loyalty points' : 'Gift card balance has changed; remove the gift card line and apply the code again';
        }
      } else if (mine.length > 1 || (card.state !== 'active' && !back.length) || (staged && staged.state !== 'used')) {
        return 'This code has already been used';
      }
    }
    const program = !use.gift && read(original, 'loyalty.program', use.programId);
    const limited = program && read(db, 'loyalty.program', use.programId);
    if (limited?.limit_usage) {
      const count = numeric(program.usage_count) + spending.filter((item) => item.programId === use.programId && !item.gift).length
        - sum(restored.filter((item) => item.programId === use.programId), (item) => item.consumed_usage);
      if (count > numeric(limited.max_usage) || numeric(limited.usage_count) < count) return 'This program has reached its usage limit';
    }
  }
  return ctx.isAdmin ? null : forgedRewardError(db, original, before, order, cancelled);
}

/** Spend gift-card balance as currency, returning the amount actually applied. */
export function giftCardPay(db, code, amount) {
  const card = cardsOf(db).find((item) => item.code === code);
  assertAvailableCard(card, today());
  const program = read(db, 'loyalty.program', card.program_id);
  if (program?.program_type !== 'gift_card') throw new Error('This code is not a gift card');
  const requested = numeric(amount);
  if (requested < 0) throw new Error('Payment amount cannot be negative');
  const balance = Math.max(0, numeric(card.points));
  const used = round(Math.min(requested, balance));
  if (!used) return { db, used: 0 };
  const remaining = round(balance - used);
  const next = write(db, 'loyalty.card', card.id, { points: remaining, state: remaining === 0 ? 'used' : 'active' });
  return { db: next, used };
}

const companyField = { type: 'many2one', relation: 'res.company', label: 'Company', multiCompanyOnly: true, placeholder: 'Visible to all' };
const programTypeOptions = [
  ['coupons', 'Coupons'], ['promotion', 'Promotion'], ['discount_code', 'Discount Code'],
  ['loyalty', 'Loyalty'], ['gift_card', 'Gift Card'], ['buy_x_get_y', 'Buy X Get Y'],
];
const rulesField = {
  type: 'one2many', label: 'Rules',
  fields: {
    minimum_qty: { type: 'float', label: 'Minimum Quantity' },
    minimum_amount: { type: 'monetary', label: 'Minimum Amount' },
    product_id: { type: 'many2one', relation: 'product', label: 'Product' },
    reward_point_amount: { type: 'float', label: 'Points' },
    reward_point_mode: { type: 'selection', label: 'Points Mode', options: [['order', 'Per Order'], ['money', 'Per Currency Unit'], ['unit', 'Per Product Unit']] },
  },
  newLine: () => ({ minimum_qty: 0, minimum_amount: 0, product_id: null, reward_point_amount: 1, reward_point_mode: 'order' }),
};
const rewardsField = {
  type: 'one2many', label: 'Rewards',
  fields: {
    reward_type: { type: 'selection', label: 'Reward Type', options: [['discount', 'Discount'], ['product', 'Free Product']] },
    discount: { type: 'float', label: 'Discount' },
    discount_mode: { type: 'selection', label: 'Discount Mode', options: [['percent', 'Percentage'], ['per_order', 'Fixed Amount']] },
    discount_applicability: { type: 'selection', label: 'Apply Discount On', options: [['order', 'Order'], ['cheapest', 'Cheapest Product'], ['specific', 'Specific Product']] },
    discount_product_id: { type: 'many2one', relation: 'product', label: 'Specific Product' },
    reward_product_id: { type: 'many2one', relation: 'product', label: 'Reward Product' },
    reward_product_qty: { type: 'float', label: 'Reward Quantity' },
    required_points: { type: 'float', label: 'Required Points' },
    description: { type: 'char', label: 'Description' },
  },
  newLine: () => ({ reward_type: 'discount', discount: 10, discount_mode: 'percent', discount_applicability: 'order', reward_product_qty: 1, required_points: 0, description: '' }),
};

export const loyaltyModels = {
  'loyalty.program': {
    label: 'Discount & Loyalty',
    fields: {
      name: { type: 'char', label: 'Program Name', required: true },
      program_type: { type: 'selection', label: 'Program Type', options: programTypeOptions },
      applies_on: { type: 'selection', label: 'Applies On', options: [['current', 'Current order'], ['future', 'Future orders']] },
      trigger: { type: 'selection', label: 'Trigger', options: [['auto', 'Automatic'], ['with_code', 'With a Code']] },
      code: { type: 'char', label: 'Code' },
      date_from: { type: 'date', label: 'Start Date' },
      date_to: { type: 'date', label: 'End Date' },
      active: { type: 'boolean', label: 'Active' },
      limit_usage: { type: 'boolean', label: 'Limit Usage' },
      max_usage: { type: 'integer', label: 'Maximum Uses' },
      usage_count: { type: 'integer', label: 'Uses', readonly: true },
      pos_ok: { type: 'boolean', label: 'Available in POS' },
      sale_ok: { type: 'boolean', label: 'Available in Sales' },
      company_id: companyField,
      rule_ids: rulesField,
      reward_ids: rewardsField,
    },
    defaults: () => ({ program_type: 'promotion', applies_on: 'current', trigger: 'auto', active: true, limit_usage: false, max_usage: 0, usage_count: 0, pos_ok: true, sale_ok: true, rule_ids: [], reward_ids: [] }),
    guard: (db, before, after) => {
      if (after.trigger === 'with_code' && !String(after.code ?? '').trim()) return 'A code is required for a code-triggered program';
      return null;
    },
    kanban: { title: 'name', lines: ['program_type', 'trigger', 'date_from', 'date_to'], badge: 'active' },
    list: ['name', 'program_type', 'applies_on', 'trigger', 'code', 'date_from', 'date_to', 'usage_count', 'active'],
    views: ['list', 'kanban'],
    form: {
      title: 'name',
      buttons: [{
        label: 'Generate Coupons',
        when: (record) => record.active !== false,
        run: (db, record) => {
          const answer = prompt('How many coupons would you like to generate?', '1');
          if (answer == null) return { db };
          const count = Number(answer);
          if (!Number.isInteger(count) || count < 0) throw new Error('Enter a non-negative whole number of coupons');
          return { db: generateCoupons(db, record.id, { count }) };
        },
      }],
      groups: [['program_type', 'applies_on', 'trigger', 'code'], ['date_from', 'date_to', 'active', 'pos_ok', 'sale_ok'], ['limit_usage', 'max_usage', 'usage_count', 'company_id']],
      tabs: [{ label: 'Rules', fields: ['rule_ids'] }, { label: 'Rewards', fields: ['reward_ids'] }],
      chatter: true,
    },
  },

  'loyalty.card': {
    label: 'Coupons & Cards',
    fields: {
      program_id: { type: 'many2one', relation: 'loyalty.program', label: 'Program', required: true },
      partner_id: { type: 'many2one', relation: 'res.partner', label: 'Customer' },
      code: { type: 'char', label: 'Code', required: true },
      points: { type: 'float', label: 'Points / Balance' },
      expiration_date: { type: 'date', label: 'Expiration Date' },
      state: { type: 'selection', label: 'Status', options: [['active', 'Active'], ['used', 'Used'], ['expired', 'Expired']] },
      company_id: companyField,
    },
    defaults: () => ({ partner_id: null, points: 1, expiration_date: null, state: 'active' }),
    guard: (db, before, after) => {
      // Sync checks a new card against records that already hold it.
      if ((db.records['loyalty.card'] ?? []).some((card) => card.id !== (before?.id ?? after.id) && card.code === after.code)) return 'Card code must be unique';
      return null;
    },
    kanban: { title: 'code', lines: ['program_id', 'partner_id', 'points', 'expiration_date'], badge: 'state' },
    list: ['code', 'program_id', 'partner_id', 'points', 'expiration_date', 'state'],
    views: ['list', 'kanban'],
    form: { title: 'code', groups: [['program_id', 'partner_id', 'state'], ['points', 'expiration_date', 'company_id']], chatter: true },
  },
};
