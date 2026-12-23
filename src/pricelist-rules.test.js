import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { models } from './models/index.js';
import { create, read, unlink, write } from './orm.js';
import { priceDetail, priceFor, ruleSummary } from './models/pricelist.js';
import { generateVariants } from './models/sales.js';
import { applyDiff, diffDb } from './sync.js';
import { translate } from './i18n.js';
import { seed } from './seed.js';

const PRICELIST = 'product.pricelist';
/** A seeded product priced like the one measured on Odoo: sales price 100, cost 60. */
const base = () => write(seed(), 'product', 1, { list_price: 100, cost: 60 });
const rule = (vals) => ({ product_id: null, min_qty: 0, compute_price: 'discount', base: 'list_price', fixed_price: 0, percent: 0, ...vals });
const pricelist = (db, items, name = 'Test') => create(db, PRICELIST, { name, items });
/** Price of 3 units of product 1 on a one-off pricelist holding `items`. */
const detail = (items, date) => {
  const { db, id } = pricelist(base(), items);
  return priceDetail(db, id, 1, 3, 100, date);
};
const net = (price) => ({ price, discount: 0, base: price });

test('the prices measured on Odoo 20', () => {
  assert.deepEqual(detail([rule({ percent: 5 })]), { price: 95, discount: 5, base: 100 });
  assert.deepEqual(detail([rule({ percent: -20 })]), net(120));
  assert.deepEqual(detail([rule({ percent: 13, price_round: 5, price_surcharge: -0.01 })]), net(84.99));
  assert.deepEqual(detail([rule({ compute_price: 'markup', base: 'cost', percent: 33 })]), net(79.8));
  assert.deepEqual(detail([rule({ compute_price: 'markup', base: 'cost', percent: 100, price_max_margin: 15 })]), net(75));
  assert.deepEqual(detail([rule({ compute_price: 'markup', base: 'cost', percent: 5, price_min_margin: 10 })]), net(70));
  assert.deepEqual(detail([rule({ compute_price: 'fixed' })]), net(0));
  assert.deepEqual(detail([rule({ compute_price: 'fixed', fixed_price: 40, date_end: '2020-01-01' })]), net(100));
  assert.deepEqual(detail([rule({ compute_price: 'fixed', fixed_price: 70 }), rule({ compute_price: 'fixed', fixed_price: 80 })]), net(80));
});

test('a plain discount on a discounted pricelist shows one combined discount', () => {
  const { db: first, id: five } = pricelist(base(), [rule({ percent: 5 })], 'Five');
  const { db, id } = pricelist(first, [rule({ base: 'pricelist', base_pricelist_id: five, percent: 10 })]);
  assert.deepEqual(priceDetail(db, id, 1, 3, 100), { price: 85.5, discount: 14.5, base: 100 });
  // Under a rule that is not a plain discount, the inner price is the base.
  const rounded = write(db, PRICELIST, five, { items: [rule({ percent: 5, price_round: 10 })] });
  assert.deepEqual(priceDetail(rounded, id, 1, 3, 100), { price: 90, discount: 10, base: 100 });
  // No rule in the base pricelist: its price is the sales price.
  assert.equal(priceFor(write(db, PRICELIST, five, { items: [] }), id, 1, 3, 100), 90);
});

test('rules stored before rule types keep their prices', () => {
  const stored = { product_id: null, min_qty: 1, fixed_price: 0, percent: 10 };
  assert.deepEqual(detail([stored]), { price: 90, discount: 10, base: 100 });
  assert.deepEqual(detail([{ ...stored, fixed_price: 70 }]), net(70));
  assert.deepEqual(detail([{ ...stored, percent: 0 }]), net(100)); // fixed 0 without a type is no fixed price
  const db = seed();
  const wholesale = db.records[PRICELIST][0].id;
  assert.deepEqual([5, 10, 60].map((qty) => priceFor(db, wholesale, 1, qty, 210)), [210, 189, 180]);
});

test('editing an older rule stamps its type, so a typed 0 means free', () => {
  const onchange = models[PRICELIST].fields.items.onchange;
  const stored = { product_id: null, min_qty: 1, fixed_price: 70, percent: 0 };
  const edited = onchange({ ...stored, fixed_price: 0 }, 'fixed_price', seed(), {}, { previous: stored });
  assert.equal(edited.compute_price, 'fixed');
  assert.deepEqual(detail([edited]), net(0));
  // Changing the type drops the figures of the old one, the pricelist reference included.
  const fixed = onchange(rule({ compute_price: 'fixed', base: 'pricelist', base_pricelist_id: 1, percent: 8, price_round: 5 }), 'compute_price', seed(), {}, { previous: rule({}) });
  assert.deepEqual([fixed.percent, fixed.base, fixed.base_pricelist_id, fixed.price_round], [0, 'list_price', null, 0]);
  assert.equal(onchange(rule({ base_pricelist_id: 1 }), 'base', seed(), {}).base_pricelist_id, null);
});

test('variant beats product beats category beats all products; a product rule reaches its variants', () => {
  let db = write(base(), 'product', 1, { attributes: 'Color: Black, Grey' });
  const parent = create(db, 'product.category', { name: 'Goods' });
  const child = create(parent.db, 'product.category', { name: 'Chairs', parent_id: parent.id });
  db = write(child.db, 'product', 1, { categ_id: child.id });
  db = generateVariants(db, read(db, 'product', 1));
  const [black, grey] = db.records.product.filter((p) => p.variant_of === 1).map((p) => p.id);
  const fixed = (price, vals) => rule({ compute_price: 'fixed', fixed_price: price, ...vals });
  const items = [fixed(9, { product_id: black }), fixed(8, { product_id: 1 }), fixed(7, { categ_id: child.id }), fixed(6, { categ_id: parent.id }), fixed(5)];
  const priced = (rules, productId) => {
    const made = pricelist(db, rules);
    return priceFor(made.db, made.id, productId, 1, 100);
  };
  assert.deepEqual([black, grey, 1, 2].map((id) => priced(items, id)), [9, 8, 8, 5]);
  assert.deepEqual([black, grey].map((id) => priced(items.slice(2), id)), [7, 7]);
  assert.equal(priced(items.slice(3), grey), 6); // the parent category
  assert.equal(priced([items[2], items[3]].reverse(), grey), 7); // the nearer category, whatever the order
  // A variant without a category of its own follows its template's.
  db = { ...db, records: { ...db.records, product: db.records.product.map((p) => (p.id === grey ? { ...p, categ_id: null } : p)) } };
  assert.equal(priced(items.slice(2), grey), 7);
});

test('a rule runs from its start date to its end date, both included, checked against the given date', () => {
  const items = [rule({ compute_price: 'fixed', fixed_price: 40, date_start: '2026-03-01', date_end: '2026-03-31' })];
  const at = (date) => detail(items, date).price;
  assert.deepEqual(['2026-02-28', '2026-03-01', '2026-03-31', '2026-04-01'].map(at), [100, 40, 40, 100]);
});

test('the price is rounded to the company currency', () => {
  const db = base();
  const currencyId = read(db, 'res.company', 1).currency_id;
  const dinar = { ...db, records: { ...db.records, 'res.currency': db.records['res.currency'].map((c) => (c.id === currencyId ? { ...c, rounding: 0.001 } : c)) } };
  const made = pricelist(dinar, [rule({ percent: 3.333 })]);
  assert.equal(priceFor(made.db, made.id, 1, 1, 10), 9.667);
});

test('an order line in another unit is priced from the rules in the product unit', () => {
  const db0 = base();
  const unit = db0.records['uom.uom'].find((u) => u.name === 'Units').id;
  const dozen = db0.records['uom.uom'].find((u) => u.name === 'Dozens').id;
  const { db, id } = pricelist(write(db0, 'product', 1, { uom_id: unit }), [rule({ compute_price: 'markup', base: 'cost', price_surcharge: 1, min_qty: 12 })]);
  const onchange = models['sale.order'].fields.order_line.onchange;
  const line = onchange({ product_id: 1, qty: 1, uom_id: dozen }, 'uom_id', db, { pricelist_id: id });
  assert.equal(line.price_unit, 732); // (cost 60 + fee 1) x 12
});

test('pricelists cannot be based on themselves, and a base pricelist cannot be deleted', () => {
  const a = pricelist(base(), [], 'A');
  const b = pricelist(a.db, [rule({ base: 'pricelist', base_pricelist_id: a.id, percent: 1 })], 'B');
  const onPricelist = (target) => ({ items: [rule({ base: 'pricelist', base_pricelist_id: target })] });
  assert.throws(() => write(b.db, PRICELIST, a.id, onPricelist(b.id)), /Recursive pricelist rules detected: A ⇒ B ⇒ A/);
  assert.throws(() => write(b.db, PRICELIST, a.id, onPricelist(a.id)), /Recursive/);
  assert.throws(() => write(b.db, PRICELIST, a.id, onPricelist(null)), /needs that pricelist/);
  assert.throws(() => unlink(b.db, PRICELIST, [a.id]), /still used by Pricelists B/);
  const freed = write(b.db, PRICELIST, b.id, { items: [] });
  assert.equal(read(unlink(freed, PRICELIST, [a.id]), PRICELIST, a.id), undefined);
});

test('the guard refuses a product with a category, reversed dates and margins', () => {
  assert.throws(() => pricelist(base(), [rule({ product_id: 1, categ_id: 1 })]), /not both/);
  assert.throws(() => pricelist(base(), [rule({ date_start: '2026-02-01', date_end: '2026-01-01' })]), /end date/);
  assert.throws(() => pricelist(base(), [rule({ price_min_margin: 20, price_max_margin: 10 })]), /minimum margin/);
  assert.throws(() => pricelist(base(), [rule({ price_round: -1 })]), /strictly positive/);
});

test('sync keeps the new rule fields and refuses forged loops, margins and deletions', () => {
  const db = base();
  const a = pricelist(db, [], 'A');
  const b = pricelist(a.db, [rule({ compute_price: 'markup', base: 'pricelist', base_pricelist_id: a.id, percent: 10, date_start: '2026-01-01' })], 'B');
  const server = applyDiff(db, diffDb(db, b.db), { isAdmin: true });
  assert.equal(priceFor(server, b.id, 1, 1, 100, '2026-06-01'), 110);
  const forge = (id, items) => ({ ...server, records: { ...server.records, [PRICELIST]: server.records[PRICELIST].map((p) => (p.id === id ? { ...p, items } : p)) } });
  const push = (client) => applyDiff(server, diffDb(server, client), { isAdmin: true });
  assert.throws(() => push(forge(a.id, [rule({ base: 'pricelist', base_pricelist_id: b.id })])), /Recursive/);
  assert.throws(() => push(forge(a.id, [rule({ price_min_margin: 5, price_max_margin: 1 })])), /minimum margin/);
  assert.throws(() => applyDiff(server, { deletes: { [PRICELIST]: [a.id] } }, { isAdmin: true }), /still used by/);
});

test('lifecycle: a confirmed order keeps its price while the pricelist changes and is archived', () => {
  const made = pricelist(base(), [rule({ percent: 10, min_qty: 1 })]);
  const onchange = models['sale.order'].fields.order_line.onchange;
  const line = onchange({ product_id: 1, qty: 2 }, 'product_id', made.db, { pricelist_id: made.id });
  const order = create(made.db, 'sale.order', { partner_id: 1, pricelist_id: made.id, order_line: [line] });
  let db = write(order.db, 'sale.order', order.id, { state: 'sale' });
  db = write(db, PRICELIST, made.id, { items: [rule({ percent: 50 })] });
  db = write(db, PRICELIST, made.id, { active: false });
  assert.equal(read(db, 'sale.order', order.id).order_line[0].price_unit, 90);
  assert.equal(priceFor(db, made.id, 1, 2, 100), 50); // an archived pricelist still prices its own orders
  assert.throws(() => unlink(db, PRICELIST, [made.id]), /still used by/);
});

test('the rule editor leaves out what does not apply and describes each rule', () => {
  const field = models[PRICELIST].fields.items;
  const columns = (items) => field.columnsFor({ items }).map(([key]) => key);
  const fixed = columns([rule({ compute_price: 'fixed', fixed_price: 5 })]);
  assert.ok(fixed.includes('fixed_price') && !fixed.includes('percent') && !fixed.includes('base') && !fixed.includes('price_round'));
  const discount = columns([rule({ percent: 5 })]);
  assert.ok(discount.includes('percent') && !discount.includes('fixed_price') && !discount.includes('base_pricelist_id'));
  assert.equal(field.fields.base.filterOptions('cost', rule({})), false);
  assert.equal(field.fields.base.filterOptions('cost', rule({ compute_price: 'markup' })), true);

  const { db, id } = pricelist(base(), [], 'Wholesale EG');
  const said = (vals) => ruleSummary(db, rule(vals));
  assert.equal(said({ percent: 5 }), '5 % discount on sales price · All Products');
  assert.equal(said({ compute_price: 'markup', base: 'cost', percent: 33 }), '33 % surcharge on product cost · All Products');
  assert.equal(said({ base: 'pricelist', base_pricelist_id: id, percent: 10, product_id: 2 }), `10 % discount on Wholesale EG · ${read(db, 'product', 2).name}`);
  assert.match(said({ percent: 13, price_surcharge: -0.01 }), /^13 % discount on sales price - .*0\.01.* rebate · All Products$/);
  for (const text of ['13 % discount on sales price', '33 % surcharge on product cost', 'Fixed price 5', 'Recursive pricelist rules detected: A ⇒ A']) {
    assert.match(translate(text, 'ar'), /[؀-ۿ]/);
  }
});

test('a rule needs an existing base pricelist of its own company or a shared one, and keeps it', () => {
  const needs = /needs that pricelist/;
  const foreign = /pricelist of another company/;
  const db = seed();
  const on = (id) => [rule({ base: 'pricelist', base_pricelist_id: id })];
  assert.throws(() => pricelist(db, on(999)), needs);
  const theirs = create(db, PRICELIST, { name: 'Theirs', items: [], company_id: 2 });
  assert.throws(() => pricelist(theirs.db, on(theirs.id)), foreign);
  assert.throws(() => create(theirs.db, PRICELIST, { name: 'Ours', items: on(theirs.id), company_id: 1 }), foreign);
  create(theirs.db, PRICELIST, { name: 'Also theirs', items: on(theirs.id), company_id: 2 });
  // A shared base cannot be moved to a company away from the lists that use it, a forged change included.
  const shared = pricelist(db, []);
  const used = pricelist(shared.db, on(shared.id), 'Used');
  assert.throws(() => write(used.db, PRICELIST, shared.id, { company_id: 2 }), foreign);
  const forged = { ...used.db, records: { ...used.db.records, [PRICELIST]: used.db.records[PRICELIST].map((p) => (p.id === shared.id ? { ...p, company_id: 2 } : p)) } };
  assert.throws(() => applyDiff(used.db, diffDb(used.db, forged), { isAdmin: true }), foreign);
});

test('an order line takes the price valid on the order date', () => {
  const { db, id } = pricelist(base(), [rule({ compute_price: 'fixed', fixed_price: 40, date_start: '2026-03-01', date_end: '2026-03-31' })]);
  const priceOn = (date_order) => models['sale.order'].fields.order_line.onchange({ product_id: 1, qty: 1 }, 'product_id', db, { pricelist_id: id, date_order }).price_unit;
  assert.deepEqual(['2026-02-10', '2026-03-10'].map(priceOn), [100, 40]);
});
