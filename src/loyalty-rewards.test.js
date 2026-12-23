import './models/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { create, emptyDb, read, write } from './orm.js';
import { amounts } from './models/common.js';
import { seed } from './seed.js';
import { duplicateValues } from './duplicate.js';
import { computeRewardLines, discountLines } from './models/loyalty.js';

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
const card = (db, program_id, code, points) => create(db, 'loyalty.card', { program_id, code, points }).db;

test('W3: one gift card never pays two orders beyond its balance', () => {
  const gift = program(seed(), { program_type: 'gift_card' });
  let db = card(gift.db, gift.id, 'GIFT150', 150);
  const a = order(db, [line(100, {})]);
  const b = order(a.db, [line(100, {})]);
  db = press(press(b.db, 'Apply Coupon', a.id, 'GIFT150'), 'Apply Coupon', b.id, 'GIFT150');
  db = press(db, 'Confirm', a.id);
  assert.throws(() => press(db, 'Confirm', b.id), /Gift card balance has changed/);
});

test('W4: duplicating an order copies no reward lines, also ones made before the marker', () => {
  const lines = [line(100), line(-10, vat14, { product_id: null, is_reward: true }), line(-5, {}, { product_id: null, name: 'Discount: Gift Card' }), line(-3, {}, { product_id: null, name: 'Manual rebate' })];
  const made = order(seed(), lines);
  const copy = duplicateValues('sale.order', read(made.db, 'sale.order', made.id), made.db);
  assert.deepEqual(copy.order_line.map((l) => l.price_unit), [100, -3]);
});
