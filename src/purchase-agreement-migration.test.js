import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { agreementSupplierInfos, cancelRequisition, confirmRequisition, newQuotationFromRequisition } from './models/purchaseplus.js';
import { migrate, MIGRATIONS } from './migrations.js';
import { uomForLegacy } from './models/uom.js';

const REQ = 'purchase.requisition';
const PO = 'purchase.order';
const INFO = 'product.supplierinfo';
const up = (db) => MIGRATIONS.find((m) => m.version === 110).up(db);
const unitId = (db, name) => search(db, 'uom.uom').find((u) => u.name === name).id;
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));
const blanket = (db, vals = {}) => create(db, REQ, { type: 'blanket', vendor_id: 2, date_start: '2026-01-01', date_end: '2026-12-31', line_ids: [{ product_id: 1, product_qty: 10, price_unit: 25 }], ...vals });
const stored = (db, id) => db.records[REQ].find((r) => r.id === id);
const rowsOf = (db, id) => agreementSupplierInfos(db, id)
  .map((s) => [s.partner_id, s.product_id, s.price, s.currency_id ?? null, s.uom_id ?? null, s.company_id ?? null, s.purchase_requisition_id, s.min_qty]);

/**
 * A database as Mizan stored it before agreements kept vendor price rows: no `active` on agreements, no rows linked to
 * any agreement, and ordered quantities that were never recomputed in the line's unit.
 */
function legacy(db) {
  return {
    ...db,
    schema_version: 109,
    records: {
      ...db.records,
      // An agreement archived since keeps `active: false`; the others never had the field.
      [REQ]: db.records[REQ].map(({ active, ...r }) => ({
        ...r, ...(active === false ? { active } : {}), line_ids: (r.line_ids ?? []).map((l) => (l.display_type ? l : { ...l, qty_ordered: 0 })),
      })),
      [INFO]: (db.records[INFO] ?? []).filter((s) => !s.purchase_requisition_id),
    },
  };
}

/** One agreement of every kind the upgrade meets, the ongoing blanket orders with an order confirmed against them. */
function fixture() {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'PKG6-MIG', rate_ids: [{ date: '2020-01-01', rate: 0.5 }] });
  db = eur.db;
  const part = create(db, 'product', { name: 'Migrated part', type: 'goods', cost: 4 });
  db = part.db;
  const dozens = unitId(db, 'Dozens');
  const stored0 = read(db, 'product', part.id);
  const stockUnit = stored0.uom_id ?? uomForLegacy(db, stored0.uom ?? 'unit')?.id;
  assert.ok(stockUnit, 'the product has a stock unit');
  const ongoing = blanket(db, { currency_id: eur.id, line_ids: [
    { display_type: 'line_section', name: 'Hardware' },
    { product_id: 1, product_qty: 4, uom_id: dozens, price_unit: 120 },
    { product_id: part.id, product_qty: 10, price_unit: 7 },
  ] });
  db = confirmRequisition(ongoing.db, ongoing.id);
  const quote = newQuotationFromRequisition(db, ongoing.id);
  db = run(quote.db, PO, quote.id, 'Confirm Order').db;
  const archived = blanket(db, { line_ids: [{ product_id: part.id, product_qty: 5, price_unit: 3 }] });
  db = confirmRequisition(archived.db, archived.id);
  db = write(db, REQ, archived.id, { active: false });
  const draft = blanket(db);
  db = draft.db;
  const cancelled = blanket(db);
  db = cancelRequisition(confirmRequisition(cancelled.db, cancelled.id), cancelled.id);
  const tender = create(db, REQ, { type: 'tender', line_ids: [{ product_id: 1, product_qty: 3, price_unit: 0 }] });
  db = confirmRequisition(tender.db, tender.id);
  return { db, ids: { ongoing: ongoing.id, archived: archived.id, draft: draft.id, cancelled: cancelled.id, tender: tender.id }, eur: eur.id, part: part.id, dozens, stockUnit };
}

test('migration 110 publishes the vendor prices of old ongoing blanket orders, archived ones included, as confirmation builds them', () => {
  const { db: current, ids, eur, part, dozens, stockUnit } = fixture();
  const old = legacy(current);
  const snapshot = structuredClone(old);
  assert.deepEqual(rowsOf(old, ids.ongoing), [], 'old data has no agreement rows');
  const migrated = up(old);
  assert.deepEqual(old, snapshot, 'the migration does not change its input');

  const company = stored(current, ids.ongoing).company_id ?? null;
  // A line with a unit keeps it; a line without one is priced in the product's stock unit. Sections publish nothing.
  assert.deepEqual(rowsOf(migrated, ids.ongoing), [
    [2, 1, 120, eur, dozens, company, ids.ongoing, 0],
    [2, part, 7, eur, stockUnit, company, ids.ongoing, 0],
  ]);
  assert.deepEqual(rowsOf(migrated, ids.ongoing), rowsOf(current, ids.ongoing), 'the same rows confirmation builds');
  assert.deepEqual(rowsOf(migrated, ids.archived), rowsOf(current, ids.archived));
  assert.equal(rowsOf(migrated, ids.archived).length, 1);
  // Ordered quantities are recomputed in each line's unit, as the branch stores them.
  assert.deepEqual(stored(migrated, ids.ongoing).line_ids.map((l) => l.qty_ordered), stored(current, ids.ongoing).line_ids.map((l) => l.qty_ordered));
  assert.deepEqual(stored(migrated, ids.ongoing).line_ids.filter((l) => !l.display_type).map((l) => l.qty_ordered), [4, 10]);
  // `active` is backfilled true, and an archived agreement stays archived.
  assert.deepEqual(migrated.records[REQ].map((r) => [r.id, r.active]), current.records[REQ].map((r) => [r.id, r.active]));
  assert.equal(stored(migrated, ids.archived).active, false);
  // New rows take ids after every existing row.
  const infos = migrated.records[INFO];
  assert.equal(new Set(infos.map((s) => s.id)).size, infos.length);
  assert.equal(migrated.seq[INFO], Math.max(...infos.map((s) => s.id)));

  // Through migrate() from version 107.
  const upgraded = migrate(old);
  assert.equal(upgraded.schema_version, 116);
  assert.deepEqual(upgraded.records, migrated.records);
});

test('migration 110 is idempotent: a second run changes nothing', () => {
  const { db, ids } = fixture();
  const once = up(legacy(db));
  const twice = up(once);
  assert.deepEqual(twice, once);
  assert.equal(twice, once, 'nothing to do returns the database as it is');
  // A current database (rows present, `active` set) is left as it is too.
  assert.equal(up(db), db);
  assert.equal(rowsOf(twice, ids.ongoing).length, 2);
});

test('migration 110 leaves draft, cancelled and tender agreements untouched', () => {
  const { db, ids } = fixture();
  const old = legacy(db);
  const migrated = up(old);
  for (const id of [ids.draft, ids.cancelled, ids.tender]) {
    const { active, ...rest } = stored(migrated, id);
    assert.equal(active, true);
    assert.deepEqual(rest, stored(old, id), `agreement ${id}`);
    assert.deepEqual(rowsOf(migrated, id), [], `agreement ${id} publishes no vendor prices`);
  }
  assert.deepEqual(migrated.records[INFO].filter((s) => !s.purchase_requisition_id), old.records[INFO], 'other vendor price rows are kept');
});

test('after migration 110 sync accepts a save of an old blanket order that it refused before', () => {
  const { db, ids } = fixture();
  const old = legacy(db);
  const save = (base) => applyDiff(base, { upserts: { [REQ]: [{ ...stored(base, ids.ongoing), reference: 'PO-OLD-1' }] } }, { isAdmin: true });
  assert.throws(() => save(old), /no longer match its lines/, 'the old agreement cannot be saved before the upgrade');
  const saved = save(up(old));
  assert.equal(read(saved, REQ, ids.ongoing).reference, 'PO-OLD-1');
  assert.equal(rowsOf(saved, ids.ongoing).length, 2);
});

test('migration 110 notes an old blanket order whose stored lines break the save rules instead of failing the upgrade', () => {
  let db = seed();
  const req = blanket(db);
  db = confirmRequisition(req.db, req.id);
  const old = legacy(db);
  // Two lines for one product, as old data could hold, with an ordered quantity that needs a refresh.
  const broken = { ...old, records: { ...old.records, [REQ]: old.records[REQ].map((r) => (r.id === req.id
    ? { ...r, line_ids: [...r.line_ids, { product_id: 1, product_qty: 2, price_unit: 25, qty_ordered: 5 }] } : r)) } };
  const migrated = up(broken);
  const notes = migrated.messages.filter((m) => m.model === REQ && m.res_id === req.id && m.kind === 'note' && m.body.startsWith('Upgrade: could not publish the vendor prices of this blanket order:'));
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /one agreement line per product/);
  assert.equal(stored(migrated, req.id).active, true, 'the backfill still applies');
  assert.equal(up(migrated), migrated, 'the note is not repeated');
});
