import './models/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { create, emptyDb, read, write } from './orm.js';
import { amounts } from './models/common.js';
import { seed } from './seed.js';
import { duplicateValues } from './duplicate.js';
import { cancelOrder } from './models/sales.js';
import { applyDiff, diffDb } from './sync.js';
import { computeRewardLines, discountLines, generateCoupons, rewardOrderError } from './models/loyalty.js';
import { applyLoyaltyToOrder } from './models/posplus.js';

const vat14 = { tax_id: 1, tax_ids: [1], tax: 14, tax_type: 'percent', tax_name: 'VAT 14%' };
const zero = { tax_id: 2, tax_ids: [2], tax: 0, tax_type: 'percent', tax_name: 'VAT 0%' };
const line = (price_unit, tax = vat14, extra = {}) => ({ product_id: 1, qty: 1, price_unit, discount: 0, ...tax, ...extra });
const percentOff = (discount) => ({ reward_type: 'discount', discount, discount_mode: 'percent', discount_applicability: 'order' });
const totals = (lines) => amounts(lines);

test('W1: an order discount carries the taxes: untaxed, VAT and total all drop', () => {
  const lines = [line(100)];
  const added = computeRewardLines(emptyDb(), { id: 5, name: 'Ten' }, percentOff(10), lines);
  assert.deepEqual(totals([...lines, ...added]), { untaxed: 90, tax: 12.6, total: 102.6 });
  assert.equal(added.length, 1);
  assert.equal(added[0].is_reward, true);
  assert.equal(added[0].program_id, 5);
  assert.deepEqual(added[0].tax_ids, [1]);
});

test('W1: one discount line per tax group; a fixed amount is tax included, also with tax-included prices', () => {
  const mixed = [line(100), line(50, zero)];
  const split = discountLines(mixed, { percent: 10, name: 'Discount 10%' });
  assert.deepEqual(split.map((l) => [l.price_unit, l.tax]), [[-10, 14], [-5, 0]]);
  assert.match(split[0].name, /^Discount 10% - On products with the following taxes: VAT 14%$/);
  assert.equal(totals([...mixed, ...discountLines(mixed, { amount: 37 })]).total, 127);
  // Odoo, measured: Fixed Amount 37 on 480 + 14% = 547.20 leaves 510.20.
  const measured = [line(480)];
  assert.equal(totals([...measured, ...discountLines(measured, { amount: 37 })]).total, 510.2);
  const included = [line(114, { ...vat14, tax_include: true })];
  assert.deepEqual(totals([...included, ...discountLines(included, { percent: 10 })]), { untaxed: 90, tax: 12.6, total: 102.6 });
  assert.deepEqual(totals([...included, ...discountLines(included, { amount: 1000 })]), { untaxed: 0, tax: 0, total: 0 });
});

test('W1: fixed taxes are not discounted and delivery is left out', () => {
  const excise = { tax_id: null, tax: 0, tax_ids: [3, 1], tax_breakdown: [{ tax_id: 3, tax: 5, tax_type: 'fixed', tax_name: 'Excise' }, { ...vat14, tax_sequence: 2 }] };
  const lines = [line(100, excise), line(20, zero, { is_delivery: true })];
  const added = computeRewardLines(emptyDb(), { id: 1 }, percentOff(10), lines);
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].tax_ids, [1]);
  assert.equal(totals(added).total, -11.4);
});

const { models } = await import('./models/index.js');
const press = (db, label, id, answer) => {
  globalThis.prompt = () => answer;
  try { return models['sale.order'].form.buttons.find((b) => b.label === label).run(db, read(db, 'sale.order', id)).db; } finally { delete globalThis.prompt; }
};
const program = (db, values) => create(db, 'loyalty.program', { name: 'P', rule_ids: [], reward_ids: [], ...values });
const order = (db, order_line, values = {}) => create(db, 'sale.order', { partner_id: 3, order_line, ...values });
const card = (db, program_id, code, points) => create(db, 'loyalty.card', { program_id, code, points });

test('W3: one gift card never pays two orders beyond its balance', () => {
  const gift = program(seed(), { program_type: 'gift_card' });
  let db = card(gift.db, gift.id, 'GIFT150', 150).db;
  const a = order(db, [line(100, {})]);
  const b = order(a.db, [line(100, {})]);
  db = press(press(b.db, 'Apply Coupon', a.id, 'GIFT150'), 'Apply Coupon', b.id, 'GIFT150');
  db = press(db, 'Confirm', a.id);
  assert.throws(() => press(db, 'Confirm', b.id), /Gift card balance has changed/);
});

test('W4: duplicating an order copies no reward lines, also ones made before the marker', () => {
  const lines = [line(100), line(-10, vat14, { product_id: null, is_reward: true }), line(-5, {}, { product_id: null, name: 'Discount: Gift Card' }), line(-3, {}, { product_id: null, name: 'Manual rebate' })];
  const made = order(seed(), lines);
  const copy = duplicateValues('sale.order', { ...read(made.db, 'sale.order', made.id), loyalty_uses: [{ programId: 1, cardCode: 'OLD', spent: 5 }] }, made.db);
  assert.equal(copy.loyalty_uses, undefined, 'nor the codes that paid for them');
  assert.deepEqual(copy.order_line.map((l) => l.price_unit), [100, -3]);
});

const promo = (db, name, reward, values = {}) => program(db, { name, program_type: 'promotion', trigger: 'auto', reward_ids: [{ reward_type: 'discount', discount_mode: 'percent', discount_applicability: 'order', ...reward }], ...values });
const prices = (db, id) => read(db, 'sale.order', id).order_line.map((l) => l.price_unit);

test('W5/W6: promotions are recomputed in place and only the best order discount is kept', () => {
  const ten = promo(seed(), 'Ten', { discount: 10 });
  const five = promo(ten.db, 'Five', { discount: 5 }, { trigger: 'with_code', code: 'FIVE' });
  const made = order(five.db, [line(100)]);
  let db = press(made.db, 'Promotions', made.id);
  db = press(db, 'Promotions', made.id);
  assert.deepEqual(prices(db, made.id), [100, -10]);
  assert.throws(() => press(db, 'Apply Coupon', made.id, 'FIVE'), /better global discount/);

  db = write(db, 'sale.order', made.id, { order_line: read(db, 'sale.order', made.id).order_line.map((l) => (l.is_reward ? l : { ...l, price_unit: 200 })) });
  db = press(db, 'Confirm', made.id);
  assert.deepEqual(prices(db, made.id), [200, -20], 'recomputed at confirm');
  assert.equal(read(db, 'loyalty.program', ten.id).usage_count, 1);
  assert.equal(read(db, 'loyalty.program', five.id).usage_count, 0);
});

test('W5/W8: deleting the reward line releases the card; nothing is spent', () => {
  const made = program(seed(), { name: 'Gifts', program_type: 'gift_card' });
  const gift = card(made.db, made.id, 'GIFT50', 50);
  const made2 = order(gift.db, [line(100)]);
  let db = press(made2.db, 'Apply Coupon', made2.id, 'GIFT50');
  assert.deepEqual(prices(db, made2.id), [100, -50]);
  db = write(db, 'sale.order', made2.id, { order_line: read(db, 'sale.order', made2.id).order_line.filter((l) => !l.is_reward) });
  const applied = press(db, 'Apply Coupon', made2.id, 'GIFT50');
  assert.deepEqual(prices(applied, made2.id), [100, -50], 'the released code can be applied again');
  db = press(db, 'Confirm', made2.id);
  assert.equal(read(db, 'loyalty.card', gift.id).points, 50);
  assert.deepEqual(read(db, 'sale.order', made2.id).loyalty_uses, []);
});

test('W6: a gift card pays what the discounts leave, and loyalty points are spent only at confirm', () => {
  const half = promo(seed(), 'Half', { discount: 50 });
  const gifts = program(half.db, { name: 'Gifts', program_type: 'gift_card' });
  const gift = card(gifts.db, gifts.id, 'GIFT500', 500);
  const made = order(gift.db, [line(100)]);
  let db = press(made.db, 'Apply Coupon', made.id, 'GIFT500');
  db = press(db, 'Promotions', made.id);
  assert.deepEqual(prices(db, made.id), [100, -50, -57]);
  db = press(db, 'Confirm', made.id);
  assert.equal(totals(read(db, 'sale.order', made.id).order_line).total, 0);
  assert.equal(read(db, 'loyalty.card', gift.id).points, 443);
});

test('W7: confirming earns points once, cancelling takes them back and reconfirming earns them again', () => {
  const points = program(seed(), { name: 'Points', program_type: 'loyalty', rule_ids: [{ reward_point_mode: 'money', reward_point_amount: 0.1 }] });
  const made = order(points.db, [line(100.33)]);
  const cards = (db) => (db.records['loyalty.card'] ?? []).map((c) => c.points);
  let db = press(made.db, 'Confirm', made.id);
  assert.deepEqual(cards(db), [11.43], '114.38 x 0.1, rounded down to 2 decimals after multiplying');
  assert.equal(read(db, 'loyalty.program', points.id).usage_count, 1);

  db = cancelOrder(db, 'sale.order', read(db, 'sale.order', made.id));
  assert.deepEqual(cards(db), [0]);
  assert.equal(read(db, 'loyalty.program', points.id).usage_count, 0);
  assert.deepEqual(read(db, 'sale.order', made.id).loyalty_uses, []);

  db = write(db, 'sale.order', made.id, { state: 'draft' });
  db = press(db, 'Confirm', made.id);
  assert.deepEqual(cards(db), [11.43]);
});

test('W7: points spent on a reward and points earned by the same order land on one card', () => {
  const points = program(seed(), { name: 'Points', program_type: 'loyalty', rule_ids: [{ reward_point_mode: 'money', reward_point_amount: 1 }], reward_ids: [{ reward_type: 'discount', discount_mode: 'percent', discount: 50, discount_applicability: 'order', required_points: 20 }] });
  const held = card(points.db, points.id, 'LOY', 30);
  const made = order(held.db, [line(100)]);
  let db = press(press(made.db, 'Apply Coupon', made.id, 'LOY'), 'Confirm', made.id);
  assert.equal(read(db, 'loyalty.card', held.id).points, 30 - 20 + 57);
  assert.equal(read(db, 'loyalty.program', points.id).usage_count, 1);
  db = cancelOrder(db, 'sale.order', read(db, 'sale.order', made.id));
  assert.equal(read(db, 'loyalty.card', held.id).points, 30);
});

test('M5: a program or card of another company is unknown; one without a company is shared', () => {
  const other = promo(seed(), 'Other', { discount: 10 }, { trigger: 'with_code', code: 'OTHER', company_id: 2 });
  const shared = promo(other.db, 'Shared', { discount: 5 }, { trigger: 'with_code', code: 'ALL', company_id: null });
  const gifts = program(shared.db, { program_type: 'gift_card', company_id: 2 });
  const made = order(generateCoupons(gifts.db, gifts.id, { count: 1, points: 20, codeFn: () => 'GIFT2' }), [line(100)]);
  assert.equal(made.db.records['loyalty.card'].at(-1).company_id, 2, 'a card belongs to its program company');
  assert.throws(() => press(made.db, 'Apply Coupon', made.id, 'OTHER'), /Unknown promotion code/);
  assert.throws(() => press(made.db, 'Apply Coupon', made.id, 'GIFT2'), /Unknown promotion code/);
  assert.deepEqual(prices(press(made.db, 'Apply Coupon', made.id, 'ALL'), made.id), [100, -5]);
});

test('server: two offline clients cannot spend one gift card twice, nor skip the debit', () => {
  const gift = program(seed(), { program_type: 'gift_card' });
  const held = card(gift.db, gift.id, 'GIFT150', 150);
  const a = order(held.db, [line(100, {})]);
  const b = order(a.db, [line(100, {})]);
  const base = press(press(b.db, 'Apply Coupon', a.id, 'GIFT150'), 'Apply Coupon', b.id, 'GIFT150');
  const server = applyDiff(base, diffDb(base, press(base, 'Confirm', a.id)));
  assert.equal(read(server, 'loyalty.card', held.id).points, 50);
  const offline = diffDb(base, press(base, 'Confirm', b.id));
  assert.throws(() => applyDiff(server, offline), /changed by someone else|Gift card balance has changed/);
  // Forged: the order is confirmed but the card write is left out of the change.
  const { 'loyalty.card': _cards, ...upserts } = offline.upserts;
  assert.throws(() => applyDiff(server, { ...offline, upserts }), /Gift card balance has changed/);
  assert.throws(() => applyDiff(base, { ...offline, upserts }), /Gift card balance has changed/);
  // Forged: the debit is kept out of the order's codes.
  const stripped = { ...offline, upserts: { ...upserts, 'sale.order': upserts['sale.order'].map((o) => ({ ...o, loyalty_uses: [] })) } };
  assert.throws(() => applyDiff(base, stripped), /does not match the codes/);
});

test('server: a used coupon and an exhausted program are refused, an honest confirm and cancel pass', () => {
  const coupons = program(seed(), { program_type: 'coupons', reward_ids: [{ reward_type: 'discount', discount_mode: 'percent', discount: 10, discount_applicability: 'order' }] });
  const held = card(coupons.db, coupons.id, 'ONCE', 1);
  const limited = promo(held.db, 'Limited', { discount: 5 }, { trigger: 'with_code', code: 'LIM', limit_usage: true, max_usage: 1 });
  const a = order(limited.db, [line(100)]);
  const b = order(a.db, [line(100)]);
  for (const [code, message] of [['ONCE', /already been used/], ['LIM', /usage limit/]]) {
    const base = press(press(b.db, 'Apply Coupon', a.id, code), 'Apply Coupon', b.id, code);
    const server = applyDiff(base, diffDb(base, press(base, 'Confirm', a.id)));
    const offline = diffDb(base, press(base, 'Confirm', b.id));
    const { 'loyalty.card': _cards, 'loyalty.program': _programs, ...upserts } = offline.upserts;
    assert.throws(() => applyDiff(server, { ...offline, upserts }), message);
    const cancelled = applyDiff(server, diffDb(server, cancelOrder(server, 'sale.order', read(server, 'sale.order', a.id))));
    assert.equal(read(cancelled, 'sale.order', a.id).state, 'cancel');
  }
});

const sync = (base, next, options) => applyDiff(base, diffDb(base, next), options);
const forge = (base, next, change) => {
  const d = diffDb(base, next);
  return applyDiff(base, { ...d, upserts: { ...d.upserts, 'sale.order': d.upserts['sale.order'].map(change) } });
};
const rewards = (change) => (o) => ({ ...o, order_line: o.order_line.map((l) => (l.is_reward ? change(l) : l)) });

test('server: confirming by sync accepts only the rewards the programs give', () => {
  const ten = promo(seed(), 'Ten', { discount: 10 });
  const gifts = program(ten.db, { name: 'Gifts', program_type: 'gift_card' });
  const gift = card(gifts.db, gifts.id, 'GIFT500', 500);
  const free = program(gift.db, { program_type: 'buy_x_get_y', rule_ids: [{ product_id: 1, minimum_qty: 2 }], reward_ids: [{ reward_type: 'product', reward_product_id: 1 }] });
  const made = order(free.db, [line(100, vat14, { qty: 2 }), line(50, zero)]);
  let client = press(press(made.db, 'Apply Coupon', made.id, 'GIFT500'), 'Promotions', made.id);
  client = press(client, 'Confirm', made.id);
  // Applied and confirmed offline, sent as one change.
  assert.equal(read(sync(made.db, client), 'sale.order', made.id).state, 'sale');

  const mismatch = /does not match the codes|Unknown promotion code/;
  assert.throws(() => forge(made.db, client, rewards((l) => (l.program_id === ten.id ? { ...l, price_unit: l.price_unit * 5 } : l))), mismatch);
  assert.throws(() => forge(made.db, client, rewards((l) => (l.product_id === 1 ? { ...l, qty: 40 } : l))), mismatch);
  assert.throws(() => forge(made.db, client, rewards((l) => (l.program_id === ten.id && l.tax === 0 ? { ...l, ...vat14, price_unit: l.price_unit / 1.14 } : l))), mismatch);
  const fake = (o) => ({ ...o, order_line: [...o.order_line, line(-200, zero, { product_id: null, is_reward: true, program_id: 999 })], loyalty_uses: [...o.loyalty_uses, { programId: 999, auto: true, marked: true }] });
  assert.throws(() => forge(made.db, client, fake), mismatch);
  const twice = (o) => ({ ...o, order_line: [...o.order_line, ...o.order_line.filter((l) => l.program_id === ten.id)] });
  assert.throws(() => forge(made.db, client, twice), mismatch);
  assert.equal(read(sync(made.db, client, { isAdmin: true }), 'sale.order', made.id).state, 'sale');

  // Once confirmed, reward lines may not grow or move; administrators correct them.
  const server = sync(made.db, client);
  const edit = (change) => write(server, 'sale.order', made.id, change(read(server, 'sale.order', made.id)));
  const bigger = edit(rewards((l) => ({ ...l, price_unit: l.price_unit * 2 })));
  assert.throws(() => sync(server, bigger), mismatch);
  assert.doesNotThrow(() => sync(server, bigger, { isAdmin: true }));
  // The record lock does not watch taxes; this check does.
  assert.throws(() => sync(server, edit(rewards((l) => ({ ...l, ...vat14 })))), mismatch);
  assert.doesNotThrow(() => sync(server, edit(() => ({ client_order_ref: 'PO 7' }))));
});

test('server: a loyalty reward, a coupon made offline and a second order on one gift card pass', () => {
  const points = program(seed(), { program_type: 'loyalty', reward_ids: [{ reward_type: 'discount', discount_mode: 'percent', discount: 50, discount_applicability: 'order', required_points: 20 }] });
  const held = card(points.db, points.id, 'LOY', 100);
  const coupons = program(held.db, { program_type: 'coupons', reward_ids: [{ reward_type: 'discount', discount_mode: 'percent', discount: 10, discount_applicability: 'specific', discount_product_id: 1 }] });
  const gifts = program(coupons.db, { program_type: 'gift_card' });
  const gift = card(gifts.db, gifts.id, 'GIFT150', 150);
  const a = order(gift.db, [line(100, {})]);
  const b = order(a.db, [line(100, {})]);
  let client = generateCoupons(b.db, coupons.id, { count: 1, codeFn: () => 'NEW1' });
  client = press(press(client, 'Apply Coupon', a.id, 'LOY'), 'Apply Coupon', a.id, 'NEW1');
  client = press(press(client, 'Apply Coupon', a.id, 'GIFT150'), 'Confirm', a.id);
  client = press(press(client, 'Apply Coupon', b.id, 'GIFT150'), 'Confirm', b.id);
  const server = sync(b.db, client);
  assert.equal(read(server, 'loyalty.card', held.id).points, 80);
  assert.equal(read(server, 'loyalty.card', gift.id).points, 5);
});

test('W1: lines booked differently keep their own discount line, and a split cent stays one cent', () => {
  const booked = (factor_percent) => ({ ...vat14, invoice_repartition_line_ids: [{ repartition_type: 'tax', factor_percent, account_id: null, tag_ids: [] }] });
  assert.equal(discountLines([line(100, booked(100)), line(100, booked(50))], { percent: 10 }).length, 2);
  assert.equal(discountLines([line(100, booked(100)), line(100, booked(100))], { percent: 10 }).length, 1);
  const cent = discountLines([line(100), line(114, zero)], { amount: 0.01 });
  assert.equal(cent.length, 1);
  assert.equal(amounts(cent, null, { roundingMethod: 'round_per_line' }).total, -0.01);
});

test('W5: a recompute drops reward lines from before the marker unless a code of that time backs them', () => {
  const ten = promo(seed(), 'Ten', { discount: 10 });
  const old = line(-5, {}, { product_id: null, name: 'Discount: Ten' });
  const bare = order(ten.db, [line(100), old]);
  assert.deepEqual(prices(press(bare.db, 'Promotions', bare.id), bare.id), [100, -10]);
  const past = promo(ten.db, 'Old', { discount: 5 }, { trigger: 'with_code', code: 'OLD' });
  const coded = order(past.db, [line(100), old], { loyalty_uses: [{ code: 'OLD', programId: past.id, spent: 0 }] });
  assert.deepEqual(prices(press(coded.db, 'Promotions', coded.id), coded.id).slice(0, 2), [100, -5]);
});

test('POS: codes follow the company of the bill, and points count only for their own program', () => {
  const code = promo(seed(), 'Two', { discount: 10 }, { trigger: 'with_code', code: 'TWO', company_id: 2 });
  const config = create(code.db, 'pos.config', { name: 'Shop 2', company_id: 2, loyalty_enabled: true });
  const bill = create(config.db, 'pos.order', { config_id: config.id, company_id: null, lines: [line(100)] });
  const applied = applyLoyaltyToOrder(bill.db, bill.id, 'TWO');
  assert.equal(read(applied, 'pos.order', bill.id).lines.length, 2);

  const earning = program(seed(), { program_type: 'loyalty' });
  const other = program(earning.db, { program_type: 'loyalty', reward_ids: [{ reward_type: 'discount', discount_mode: 'percent', discount: 50, discount_applicability: 'order', required_points: 20 }] });
  const held = create(other.db, 'loyalty.card', { program_id: other.id, code: 'B', points: 10, partner_id: 3 });
  const made = order(held.db, [line(100)]);
  // Claims 20 points on a card holding 10, topped up by a bill that earned in the other program.
  const spend = (programId) => {
    const sale = write(made.db, 'sale.order', made.id, { state: 'sale', order_line: [line(100), ...discountLines([line(100)], { percent: 50 }).map((l) => ({ ...l, is_reward: true, program_id: other.id, coupon_id: held.id }))], loyalty_uses: [{ programId: other.id, cardCode: 'B', spent: 20, marked: true }] });
    const debited = write(sale, 'loyalty.card', held.id, { points: 0 });
    const paid = create(debited, 'pos.order', { partner_id: 3, state: 'paid', lines: [line(100)], loyalty_points_earned: 10, loyalty_uses: [{ programId, earned: 10 }] });
    return rewardOrderError(paid.db, read(made.db, 'sale.order', made.id), read(paid.db, 'sale.order', made.id), { originalDb: made.db, isAdmin: false });
  };
  assert.equal(spend(earning.id), 'Insufficient loyalty points');
  assert.equal(spend(other.id), null);
});

test('server: a confirmed order keeps its codes and rewards rest on its goods; deliveries and a cancel pass', () => {
  const gifts = program(seed(), { program_type: 'gift_card' });
  const gift = card(gifts.db, gifts.id, 'GIFT150', 150);
  const ten = promo(gift.db, 'Ten', { discount: 10 });
  const made = order(ten.db, [line(100)]);
  const client = press(press(press(made.db, 'Promotions', made.id), 'Apply Coupon', made.id, 'GIFT150'), 'Confirm', made.id);
  const more = (o) => ({ ...o, loyalty_uses: o.loyalty_uses.map((u) => (u.cardCode ? { ...u, consumed_points: 1000 } : u)) });
  assert.throws(() => forge(made.db, client, more), /does not match the codes/);
  // What a cancel gives back must be what the code itself took, from its own card.
  const other = card(ten.db, gifts.id, 'OTHER', 5);
  const spare = { ...client, records: { ...client.records, 'loyalty.card': [...client.records['loyalty.card'], read(other.db, 'loyalty.card', other.id)] } };
  for (const patch of [{ consumed_card_id: other.id }, { consumed_card_id: null }, { consumed_points: -20 }, { consumed_usage: -1 }, { consumed_state: 'expired' }]) {
    assert.throws(() => forge(other.db, spare, (o) => ({ ...o, loyalty_uses: o.loyalty_uses.map((u) => (u.cardCode ? { ...u, ...patch } : u)) })), /does not match the codes/, JSON.stringify(patch));
  }

  const server = sync(made.db, client);
  const edit = (change) => write(server, 'sale.order', made.id, change(read(server, 'sale.order', made.id)));
  assert.throws(() => sync(server, edit(more)), /does not match the codes/);
  assert.throws(() => sync(server, edit((o) => ({ order_line: o.order_line.map((l) => (l.is_reward ? l : { ...l, price_unit: 10 })) }))), /does not match the codes/);
  // Moved to another company, or goods turned into a delivery charge.
  const was = read(server, 'sale.order', made.id);
  const shipped = { ...was, order_line: was.order_line.map((l) => (l.is_reward ? l : { ...l, is_delivery: true })) };
  for (const moved of [shipped, { ...was, company_id: 2 }]) assert.match(rewardOrderError(server, was, moved, { originalDb: server, isAdmin: false }) ?? '', /does not match the codes/);
  const delivery = server.records['stock.picking'].find((p) => p.sale_id === made.id);
  const delivered = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(server, delivery).db;
  assert.equal(read(delivered, 'sale.order', made.id).order_line[0].qty_delivered, 1);
  assert.doesNotThrow(() => sync(server, delivered));
  assert.doesNotThrow(() => sync(server, press(server, 'Create Invoice', made.id)));
  const cancelled = sync(server, cancelOrder(server, 'sale.order', read(server, 'sale.order', made.id)));
  assert.equal(read(cancelled, 'loyalty.card', gift.id).points, 150);
});

test('server: an order earns the points its programs give, and swapped goods are checked again', () => {
  const points = program(seed(), { program_type: 'loyalty', rule_ids: [{ reward_point_mode: 'money', reward_point_amount: 1, minimum_qty: 0, minimum_amount: 0 }] });
  const held = create(points.db, 'loyalty.card', { program_id: points.id, code: 'MINE', points: 10, partner_id: 3 });
  const made = order(held.db, [line(100)]);
  const client = press(made.db, 'Confirm', made.id);
  assert.equal(read(sync(made.db, client), 'loyalty.card', held.id).points, 124);
  const minted = write(client, 'loyalty.card', held.id, { points: 1124 });
  const claim = (add) => (o) => ({ ...o, loyalty_uses: [...o.loyalty_uses.map((u) => ({ ...u, earned: 1114, consumed_points: -1114 })), ...add] });
  assert.throws(() => forge(made.db, minted, claim([])), /does not match the codes/);
  assert.throws(() => forge(made.db, minted, (o) => ({ ...o, loyalty_uses: [...o.loyalty_uses, ...o.loyalty_uses] })), /does not match the codes/);

  // A discount line turned into a charge, claiming the points on that charge.
  const ten = promo(held.db, 'Ten', { discount: 10 });
  const off = order(ten.db, [line(100)]);
  const honest = press(press(off.db, 'Promotions', off.id), 'Confirm', off.id);
  assert.equal(read(sync(off.db, honest), 'loyalty.card', held.id).points, 112.6);
  const charged = write(honest, 'loyalty.card', held.id, { points: 10 + 1254 });
  assert.throws(() => forge(off.db, charged, (o) => ({ ...rewards((l) => ({ ...l, price_unit: 1000 }))(o),
    loyalty_uses: o.loyalty_uses.map((u) => (u.earned ? { ...u, earned: 1254, consumed_points: -1254 } : u)) })), /does not match the codes/);

  // The cheapest of two equal prices is the first line: with other taxes there, the discount is another one.
  const cheap = promo(seed(), 'Cheapest', { discount: 100, discount_applicability: 'cheapest' });
  const two = order(cheap.db, [line(100), line(114, zero)]);
  const sold = sync(two.db, press(press(two.db, 'Promotions', two.id), 'Confirm', two.id));
  const was = read(sold, 'sale.order', two.id);
  const swapped = { ...was, order_line: [was.order_line[1], was.order_line[0], ...was.order_line.slice(2)] };
  assert.match(rewardOrderError(sold, was, swapped, { originalDb: sold, isAdmin: false }) ?? '', /does not match the codes/);
});

test('POS: a dated bill keeps the promotion that ran on its date', () => {
  const past = promo(seed(), 'Then', { discount: 10 }, { date_from: '2020-01-01', date_to: '2020-01-31' });
  const config = create(past.db, 'pos.config', { name: 'Shop', loyalty_enabled: true });
  const bill = create(config.db, 'pos.order', { config_id: config.id, date_order: '2020-01-15', lines: [line(100)] });
  assert.deepEqual(read(applyLoyaltyToOrder(bill.db, bill.id), 'pos.order', bill.id).lines.map((l) => l.price_unit), [100, -10]);
});
