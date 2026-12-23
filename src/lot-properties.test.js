import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, write } from './orm.js';
import { seed } from './seed.js';
import { models, canEditPropertyDefinitions, writableModelsForApps } from './models/index.js';
import { newPropertyKey, propertyFilters, propertyOptionalColumns } from './properties.js';
import { applyDiff, diffDb } from './sync.js';
import { translate } from './i18n.js';

const kSupplier = newPropertyKey('Supplier Batch');
const kGrade = newPropertyKey('Grade');

function setup() {
  const p = create(seed(), 'product', { name: 'Lot Widget', type: 'goods', tracking: 'lot' });
  const db = write(p.db, 'product', p.id, {
    lot_properties_definition: [
      { name: kSupplier, string: 'Supplier Batch', type: 'char' },
      { name: kGrade, string: 'Grade', type: 'selection', selection: [['a', 'A'], ['b', 'B']], default: 'a' },
    ],
  });
  const lot = create(db, 'stock.lot', { name: 'L-001', product_id: p.id, lot_properties: { [kSupplier]: 'SB-77', [kGrade]: 'b' } });
  return { db: lot.db, p: p.id, lot: lot.id };
}

test('lots carry the properties their product defines, on the form, as list columns and filters', () => {
  const s = setup();
  assert.deepEqual(read(s.db, 'stock.lot', s.lot).lot_properties, { [kSupplier]: 'SB-77', [kGrade]: 'b' });
  assert.ok(models['stock.lot'].form.groups.some((g) => g.includes('lot_properties')));
  assert.equal(models.product.fields.lot_properties_definition.type, 'properties_definition');
  assert.equal(propertyOptionalColumns(s.db, 'stock.lot').length, 2);
  assert.ok(propertyFilters(s.db, 'stock.lot').length > 0);
  assert.equal(canEditPropertyDefinitions({ isAdmin: false, apps: ['inventory'] }, 'product'), true);
  assert.notEqual(translate('Lot Properties', 'ar'), 'Lot Properties');
});

test('a property removed from the definition leaves the lots; a wrong value is refused', () => {
  const s = setup();
  let db = write(s.db, 'product', s.p, { lot_properties_definition: read(s.db, 'product', s.p).lot_properties_definition.filter((d) => d.name !== kGrade) });
  db = write(db, 'stock.lot', s.lot, { name: 'L-001' });
  assert.deepEqual(read(db, 'stock.lot', s.lot).lot_properties, { [kSupplier]: 'SB-77' });
  assert.throws(() => write(s.db, 'stock.lot', s.lot, { lot_properties: { [kGrade]: 'z' } }));
});

test('a stock user who is not an admin syncs lot properties', () => {
  const s = setup();
  const next = write(s.db, 'stock.lot', s.lot, { lot_properties: { [kSupplier]: 'SB-78', [kGrade]: 'a' } });
  const user = { isAdmin: false, author: 'C', login: 'stock', allowed: writableModelsForApps(['inventory']), companies: new Set([1]) };
  const synced = applyDiff(s.db, diffDb(s.db, next), user);
  assert.deepEqual(read(synced, 'stock.lot', s.lot).lot_properties, { [kSupplier]: 'SB-78', [kGrade]: 'a' });
});
