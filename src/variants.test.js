import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { COMMON_FIELDS, OWN_FIELDS, generateVariants, hasVariants, parseAttributes, templateSaleError } from './models/variants.js';
import { receive } from './models/valuation.js';
import { applyDiff, diffDb } from './sync.js';
import { cleanRecord } from './validate.js';
import { seed } from './seed.js';

test('attribute text parses into value groups', () => {
  assert.deepEqual(parseAttributes('Color: Red, Blue; Size: S, M, L'), [['Red', 'Blue'], ['S', 'M', 'L']]);
  assert.deepEqual(parseAttributes(' ; Color: '), []);
});

test('generating variants creates every combination once', () => {
  const db0 = write(seed(), 'product', 1, { attributes: 'Color: Black, Grey; Arms: Yes, No' });
  const db1 = generateVariants(db0, read(db0, 'product', 1));
  const variants = search(db1, 'product').filter((p) => p.variant_of === 1);
  assert.equal(variants.length, 4);
  assert.ok(variants.some((v) => v.name === 'Ergonomic Chair (Grey, No)' && v.list_price === 210));
  const db2 = generateVariants(db1, read(db1, 'product', 1)); // idempotent
  assert.equal(search(db2, 'product').filter((p) => p.variant_of === 1).length, 4);
});

const variantsOf = (db, id) => db.records.product.filter((p) => p.variant_of === id);
const named = (db, id, ...values) => variantsOf(db, id).find((v) => v.variant_values.join() === values.join());
const patch = (db, id, vals) => ({ ...db, records: { ...db.records, product: db.records.product.map((p) => (p.id === id ? { ...p, ...vals } : p)) } });

/** A template with a Color (Red +5, Blue) line and its two variants. */
function shirt(extra = {}) {
  let db = seed();
  const made = (model, vals) => { const out = create(db, model, vals); db = out.db; return out.id; };
  const color = made('product.attribute', { name: 'Color' });
  const red = made('product.attribute.value', { name: 'Red', attribute_id: color, default_extra_price: 5 });
  const blue = made('product.attribute.value', { name: 'Blue', attribute_id: color });
  const green = made('product.attribute.value', { name: 'Green', attribute_id: color, default_extra_price: 2 });
  const size = made('product.attribute', { name: 'Size' });
  const large = made('product.attribute.value', { name: 'Large', attribute_id: size, default_extra_price: 1 });
  const id = made('product', { name: 'Shirt', default_code: 'SH', list_price: 100, cost: 40, weight: 0.3, volume: 0.01, attribute_line_ids: [{ attribute_id: color, value_ids: [red, blue], sequence: 10 }], ...extra });
  db = generateVariants(db, read(db, 'product', id));
  const line = (values) => ({ attribute_id: color, value_ids: values, sequence: 10 });
  return { db, id, color, red, blue, green, size, large, line };
}

test('every stored product field is either common to the variants or the variant\'s own', () => {
  const unclassified = Object.entries(models.product.fields)
    .filter(([k, f]) => !f.compute && !COMMON_FIELDS.includes(k) && !OWN_FIELDS.includes(k)).map(([k]) => k);
  assert.deepEqual(unclassified, []);
  assert.deepEqual(COMMON_FIELDS.filter((k) => OWN_FIELDS.includes(k) || !models.product.fields[k]), []);
});

test('new variants carry the template fields that change behaviour, and its weight and volume', () => {
  const { db, id } = shirt({ invoice_policy: 'delivery', tracking: 'lot', company_id: 1, description: 'Cotton', sale_delay: 3 });
  const variants = variantsOf(db, id);
  assert.equal(variants.length, 2);
  for (const v of variants) {
    assert.deepEqual([v.invoice_policy, v.tracking, v.company_id, v.description, v.sale_delay, v.weight, v.volume, v.cost],
      ['delivery', 'lot', 1, 'Cotton', 3, 0.3, 0.01, 40]);
  }
  assert.deepEqual(variants.map((v) => v.list_price), [105, 100]);
});

test('a template change reaches every variant and leaves their own fields', () => {
  let { db, id, red } = shirt();
  const first = named(db, id, 'Red').id;
  db = write(db, 'product', first, { barcode: '111', default_code: 'RED', cost: 55, weight: 0.5 });
  db = write(db, 'product', named(db, id, 'Blue').id, { active: false });
  db = write(db, 'product', id, { name: 'Polo', list_price: 120, invoice_policy: 'delivery', sale_ok: false, cost: 41 });
  assert.deepEqual(variantsOf(db, id).map((v) => [v.name, v.list_price, v.invoice_policy, v.sale_ok]),
    [['Polo (Red)', 125, 'delivery', false], ['Polo (Blue)', 120, 'delivery', false]]);
  const own = read(db, 'product', first);
  assert.deepEqual([own.barcode, own.default_code, own.cost, own.weight], ['111', 'RED', 55, 0.5]);
  assert.equal(named(db, id, 'Blue').active, false);

  // The extra price is per product and value; the value's default only starts it.
  db = write(db, 'product.attribute.value', red, { default_extra_price: 50 });
  db = write(db, 'product', id, { description: 'x' });
  assert.equal(named(db, id, 'Red').list_price, 125);
  db = write(db, 'product', id, { attribute_price_ids: read(db, 'product', id).attribute_price_ids.map((l) => (l.value_id === red ? { ...l, price_extra: 8 } : l)) });
  assert.equal(named(db, id, 'Red').list_price, 128);
  assert.equal(cleanRecord('product', read(db, 'product', id)).attribute_price_ids.length, 2);

  // A price typed on a variant stays until the template's price or extra changes.
  db = write(db, 'product', first, { list_price: 199 });
  db = write(db, 'product', id, { description: 'y' });
  assert.equal(read(db, 'product', first).list_price, 199);
  assert.throws(() => write(db, 'product', id, { attribute_price_ids: [{ value_id: red, price_extra: 1 }, { value_id: red, price_extra: 2 }] }), /one extra price/);
});

/** Variants as the old generator left them: template fields not copied, no marker. */
function oldVariants(db, id) {
  return variantsOf(db, id).reduce((acc, v) => patch(acc, v.id, { variant_synced: undefined, invoice_policy: 'order', tracking: undefined, company_id: undefined, description: undefined }), db);
}

test('old variants get what they are missing and keep what was chosen', () => {
  let { db, id } = shirt();
  db = patch(oldVariants(db, id), id, { invoice_policy: 'delivery', tracking: 'lot', company_id: 1, description: 'Cotton', sale_ok: false });
  const red = named(db, id, 'Red').id;
  const blue = named(db, id, 'Blue').id;
  db = patch(db, red, { description: 'Own text', list_price: 90 });
  db = patch(db, blue, { qty_available: 4 }); // Stock already counted untracked.
  db = generateVariants(db, read(db, 'product', id));
  const [r, b] = [read(db, 'product', red), read(db, 'product', blue)];
  assert.deepEqual([r.invoice_policy, r.tracking, r.company_id, r.description, r.sale_ok, r.list_price], ['delivery', 'lot', 1, 'Own text', false, 90]);
  assert.deepEqual([b.invoice_policy, b.tracking, b.company_id, b.description], ['delivery', undefined, undefined, 'Cotton']);
  // Once done it is not repeated: a later choice on the variant stays.
  db = write(db, 'product', red, { invoice_policy: 'order' });
  db = write(db, 'product', id, { list_price: 100, description: 'Cotton' });
  assert.equal(read(db, 'product', red).invoice_policy, 'order');
});

test('saving the template also completes old variants', () => {
  let { db, id } = shirt();
  db = patch(oldVariants(db, id), id, { invoice_policy: 'delivery' });
  db = write(db, 'product', id, { sale_delay: 2 });
  assert.deepEqual(variantsOf(db, id).map((v) => [v.invoice_policy, v.sale_delay, v.variant_synced]), [['delivery', 2, true], ['delivery', 2, true]]);
});

test('lifecycle: values removed, added back and new attributes, with a stocked variant', () => {
  let { db, id, red, blue, green, size, large, line } = shirt();
  const redId = named(db, id, 'Red').id;
  const blueId = named(db, id, 'Blue').id;
  db = receive(db, redId, 3, 40);

  db = write(db, 'product', id, { attribute_line_ids: [line([blue, green])] });
  assert.equal(read(db, 'product', redId).active, false, 'a used variant is archived, not deleted');
  assert.equal(named(db, id, 'Green').list_price, 102);
  assert.equal(read(db, 'product', blueId).active, undefined);

  db = write(db, 'product', id, { attribute_line_ids: [line([red, blue, green])] });
  assert.equal(read(db, 'product', redId).active, true);
  assert.equal(variantsOf(db, id).length, 3);

  // One value of a new attribute: the variants stay the same records.
  db = write(db, 'product', id, { attribute_line_ids: [line([red, blue, green]), { attribute_id: size, value_ids: [large], sequence: 20 }] });
  assert.equal(variantsOf(db, id).length, 3);
  assert.deepEqual([read(db, 'product', redId).name, read(db, 'product', redId).list_price], ['Shirt (Red, Large)', 106]);
  assert.equal(read(db, 'product', redId).qty_available, 3);

  db = write(db, 'product', id, { attribute_line_ids: [] });
  assert.equal(hasVariants(db, id), false);
  assert.equal(templateSaleError(db, id), null);
});

test('a template with variants cannot itself be sold', () => {
  const { db, id } = shirt();
  assert.equal(templateSaleError(db, id), 'Shirt has variants: select one of its variants');
  assert.equal(templateSaleError(db, named(db, id, 'Red').id), null);
});

test('variants with stock keep their type, tracking and unit, also against a forged change', () => {
  let { db, id } = shirt();
  db = receive(db, named(db, id, 'Red').id, 3, 40);
  const uom = db.records['uom.uom'].find((u) => u.id !== read(db, 'product', id).uom_id && u.name !== 'Units');
  for (const vals of [{ tracking: 'lot' }, { type: 'service' }, { uom_id: uom.id }]) {
    assert.throws(() => write(db, 'product', id, vals), /has stock moves/);
    assert.throws(() => applyDiff(db, diffDb(db, patch(db, id, vals))), /has stock moves/);
  }
  assert.doesNotThrow(() => write(db, 'product', id, { list_price: 130 }));
});

test('a template save replays on the server with its variants', () => {
  const { db, id, blue, green, line } = shirt();
  const next = write(db, 'product', id, { list_price: 150, invoice_policy: 'delivery', attribute_line_ids: [line([blue, green])] });
  const server = applyDiff(db, diffDb(db, next));
  assert.deepEqual(variantsOf(server, id).map((v) => [v.name, v.list_price, v.invoice_policy, v.active, v.variant_removed]),
    [['Shirt (Red)', 155, 'delivery', false, true], ['Shirt (Blue)', 150, 'delivery', undefined, undefined], ['Shirt (Green)', 152, 'delivery', undefined, undefined]]);
});

test('moving a product from attribute text to attribute lines keeps its variants, and back drops the extras', () => {
  const { db, id, red, blue, size, large, line } = shirt();
  let legacy = create(db, 'product', { name: 'Cap', list_price: 50, attributes: 'Size: Large; Color: Red, Blue' });
  const cap = legacy.id;
  legacy = generateVariants(legacy.db, read(legacy.db, 'product', cap));
  const kept = named(legacy, cap, 'Large', 'Red');
  assert.equal(kept.variant_value_ids, undefined);
  // The lines may list the attributes in another order than the text did.
  const lined = write(legacy, 'product', cap, { attribute_line_ids: [line([red, blue]), { attribute_id: size, value_ids: [large], sequence: 20 }] });
  assert.equal(variantsOf(lined, cap).length, 2);
  const now = read(lined, 'product', kept.id);
  assert.deepEqual([now.active !== false, now.name, now.variant_value_ids, now.list_price], [true, 'Cap (Red, Large)', [red, large].sort((a, b) => a - b), 56]);

  const back = write(lined, 'product', cap, { attribute_line_ids: [], attributes: 'Color: Red, Blue; Size: Large' });
  const plain = read(back, 'product', kept.id);
  assert.deepEqual([plain.active !== false, plain.variant_value_ids, plain.list_price], [true, [], 50]);
  assert.equal(variantsOf(back, id).length, 2);
});

test('renaming an attribute value renames its variants, but not a name someone chose', () => {
  const { db, id, red, blue } = shirt();
  const own = named(db, id, 'Blue');
  const named2 = write(write(db, 'product', own.id, { name: 'Navy shirt' }), 'product.attribute.value', blue, { name: 'Navy' });
  assert.deepEqual([read(named2, 'product', own.id).name, read(named2, 'product', own.id).variant_values], ['Navy shirt', ['Navy']]);
  const renamed = write(named2, 'product.attribute.value', red, { name: 'Crimson' });
  const crimson = named(renamed, id, 'Crimson');
  assert.equal(crimson.name, 'Shirt (Crimson)');
  // Still the same combinations: generating again adds nothing.
  assert.equal(variantsOf(generateVariants(renamed, read(renamed, 'product', id)), id).length, 2);
  assert.equal(read(applyDiff(db, diffDb(db, renamed)), 'product', crimson.id).name, 'Shirt (Crimson)');
});

test('the first choice of values makes the variants, but not on a product with stock of its own', () => {
  const color = create(seed(), 'product.attribute', { name: 'Finish' });
  const matt = create(color.db, 'product.attribute.value', { name: 'Matt', attribute_id: color.id });
  const gloss = create(matt.db, 'product.attribute.value', { name: 'Gloss', attribute_id: color.id });
  const offer = (...value_ids) => ({ attribute_line_ids: [{ attribute_id: color.id, value_ids, sequence: 10 }] });
  const fresh = create(gloss.db, 'product', { name: 'Panel', list_price: 10 });
  assert.equal(hasVariants(write(fresh.db, 'product', fresh.id, offer(matt.id)), fresh.id), false, 'a single value only describes it');
  const made = write(fresh.db, 'product', fresh.id, offer(matt.id, gloss.id));
  assert.deepEqual(variantsOf(made, fresh.id).map((v) => v.name), ['Panel (Matt)', 'Panel (Gloss)']);
  const stocked = receive(fresh.db, fresh.id, 5, 4);
  assert.equal(hasVariants(write(stocked.db ?? stocked, 'product', fresh.id, offer(matt.id, gloss.id)), fresh.id), false);
});
