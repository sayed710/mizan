// Purchase agreements (Qodo review round on PR #414): upgrade id safety, replenishment eligibility (company, unit,
// dates, remaining quantity), agreement currency on linked quotes, vendor price rows owned by an agreement, and
// deleting an agreement whose quotation storage hides from the default search. Later round: vendor minimums in a pack
// unit, two rules sharing one blanket order's remaining quantity, and a buyer's agreement delete unlinking locked quotations.
// Later round: an emptied replenishment quotation, a blanket order whose unit changed category, and which vendor rows'
// minimums raise a rule's quantity. Later round: the minimum retry checks a blanket minimum at the pack-rounded quantity, and
// builds its rows only when it can run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write, unlink } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { computeQtyToOrder, orderOrderpoints } from './models/orderpoint.js';
import { agreementSupplierInfos, cancelRequisition, closeRequisition, confirmRequisition, newQuotationFromRequisition } from './models/purchaseplus.js';
import { MIGRATIONS } from './migrations.js';
import { addDays, today } from './models/common.js';

const REQ = 'purchase.requisition';
const PO = 'purchase.order';
const INFO = 'product.supplierinfo';
const OP = 'stock.warehouse.orderpoint';
const up = (db) => MIGRATIONS.find((m) => m.version === 110).up(db);
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));
const unitId = (db, name) => search(db, 'uom.uom').find((u) => u.name === name).id;
const blanket = (db, vals = {}) => create(db, REQ, { type: 'blanket', vendor_id: 2, date_start: '2026-01-01', date_end: '2099-12-31', line_ids: [{ product_id: 1, product_qty: 10, price_unit: 25 }], ...vals });
const stored = (db, model, id) => (db.records[model] ?? []).find((r) => r.id === id);
const upgradeNotes = (db, id) => db.messages.filter((m) => m.model === REQ && m.res_id === id && m.kind === 'note' && m.body.startsWith('Upgrade: could not publish'));

/** Old data: no agreement rows, `schema_version` 109. */
const legacy = (db) => ({ ...db, schema_version: 109, records: { ...db.records, [INFO]: (db.records[INFO] ?? []).filter((s) => !s.purchase_requisition_id) } });

/** A warehouse, a goods product, vendor 3's plain row at 40 and a manual buy rule for that product. */
function replenishable(vals = {}) {
  let db = ensureMainWarehouse(seed());
  const wh = search(db, 'stock.warehouse').find((w) => w.code === 'WH');
  const p = create(db, 'product', { name: 'Guarded part', type: 'goods', cost: 9, ...vals });
  db = create(p.db, INFO, { partner_id: 3, product_id: p.id, price: 40 }).db;
  const op = create(db, OP, { product_id: p.id, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 2, trigger: 'manual', route_id: 'buy' });
  return { db: op.db, product: p.id, op: op.id };
}
const replenishFor = (db, op, qty) => orderOrderpoints(write(db, OP, op, { qty_to_order_manual: qty }), [op]);
const draftsOf = (db, product) => search(db, PO).filter((o) => o.state === 'draft' && o.origin === 'Replenishment' && (o.order_line ?? []).some((l) => l.product_id === product));

test('migration 110 lifts a missing or lagging vendor price counter, so no existing row is overwritten', () => {
  let db = seed();
  db = create(db, INFO, { partner_id: 3, product_id: 1, price: 11 }).db;
  db = create(db, INFO, { partner_id: 3, product_id: 1, price: 12, min_qty: 5 }).db;
  const req = blanket(db);
  db = confirmRequisition(req.db, req.id);
  const old = legacy(db);
  const plain = old.records[INFO];
  assert.ok(plain.length >= 2);
  for (const seq of [undefined, 0, 1, 'x']) {
    const broken = { ...old, seq: { ...old.seq, [INFO]: seq } };
    if (seq === undefined) delete broken.seq[INFO];
    const migrated = up(broken);
    const rows = migrated.records[INFO];
    assert.equal(new Set(rows.map((s) => s.id)).size, rows.length, `counter ${seq}: ids stay unique`);
    for (const row of plain) assert.deepEqual(stored(migrated, INFO, row.id), row, `counter ${seq}: row ${row.id} survives`);
    assert.deepEqual(agreementSupplierInfos(migrated, req.id).map((s) => [s.product_id, s.price]), [[1, 25]]);
    assert.ok(agreementSupplierInfos(migrated, req.id)[0].id > Math.max(...plain.map((s) => s.id)));
    assert.equal(migrated.seq[INFO], Math.max(...rows.map((s) => s.id)));
  }
  // A counter already ahead of the rows (rows deleted since) is kept.
  const ahead = up({ ...old, seq: { ...old.seq, [INFO]: 50 } });
  assert.equal(agreementSupplierInfos(ahead, req.id)[0].id, 51);
});

test('migration 110 checks the save rules even when no ordered quantity needs a refresh: one note, no rows', () => {
  let db = seed();
  const kg = unitId(db, 'kg');
  // A line in a unit of another category than the product's, and an agreement holding two lines for one product.
  const badUnit = blanket(db);
  db = confirmRequisition(badUnit.db, badUnit.id);
  const twice = blanket(db);
  db = confirmRequisition(twice.db, twice.id);
  const old = legacy(db);
  const broken = { ...old, records: { ...old.records, [REQ]: old.records[REQ].map((r) => {
    if (r.id === badUnit.id) return { ...r, line_ids: r.line_ids.map((l) => ({ ...l, uom_id: kg })) };
    if (r.id === twice.id) return { ...r, line_ids: [...r.line_ids, { product_id: 1, product_qty: 2, price_unit: 5, qty_ordered: 0 }] };
    return r;
  }) } };
  // The stored ordered quantities are already right, so refreshing them writes nothing.
  assert.ok(broken.records[REQ].every((r) => r.line_ids.every((l) => Number(l.qty_ordered ?? 0) === 0)));
  const migrated = up(broken);
  assert.equal(upgradeNotes(migrated, badUnit.id).length, 1);
  assert.match(upgradeNotes(migrated, badUnit.id)[0].body, /same category/);
  assert.equal(upgradeNotes(migrated, twice.id).length, 1);
  assert.match(upgradeNotes(migrated, twice.id)[0].body, /one agreement line per product/);
  assert.deepEqual([agreementSupplierInfos(migrated, badUnit.id), agreementSupplierInfos(migrated, twice.id)], [[], []], 'nothing published, no duplicate rows');
  assert.equal(up(migrated), migrated, 'the notes are not repeated');
});

test("replenishment ignores another company's cheaper blanket order", () => {
  const { db: base, product, op } = replenishable();
  const other = create(base, 'res.company', { name: 'PKG6 Other Co' });
  const req = blanket(other.db, { company_id: other.id, line_ids: [{ product_id: product, product_qty: 100, price_unit: 1 }] });
  let db = confirmRequisition(req.db, req.id);
  assert.equal(agreementSupplierInfos(db, req.id)[0].company_id, other.id);
  db = replenishFor(db, op, 5);
  const [rfq] = draftsOf(db, product);
  assert.deepEqual([rfq.partner_id, rfq.requisition_id ?? null, rfq.company_id, rfq.order_line[0].price_unit], [3, null, 1, 40]);
  assert.equal(search(db, PO).filter((o) => o.requisition_id === req.id).length, 0);
  assert.equal(read(db, REQ, req.id).purchase_ids.length, 0, "the other company's agreement counts nothing");
});

test('replenishment prices a unitless stock-unit line per stock unit, for blanket and plain vendor rows', () => {
  const seeded = seed();
  const units = unitId(seeded, 'Units');
  const dozens = unitId(seeded, 'Dozens');
  // Stocked individually, bought by the dozen.
  const { db: base, product, op } = replenishable({ uom_id: units, uom_po_id: dozens });
  // Rows rank by their own price (as Odoo's `_select_seller`), so vendor 3's plain row is made dearer here.
  const plainRow = search(base, INFO).find((s) => s.product_id === product);
  const req = blanket(write(base, INFO, plainRow.id, { price: 500 }), { line_ids: [{ product_id: product, product_qty: 4, uom_id: dozens, price_unit: 120 }] });
  let db = confirmRequisition(req.db, req.id);
  db = replenishFor(db, op, 24);
  const [linked] = draftsOf(db, product);
  assert.equal(linked.requisition_id, req.id);
  assert.deepEqual(linked.order_line.map((l) => [l.uom_id ?? null, l.qty, l.price_unit]), [[units, 24, 10]], '120 a dozen is 10 a unit');
  // Rerunning updates the same line, still per unit; the agreement still covers 36 of its 48 units.
  db = replenishFor(db, op, 36);
  assert.deepEqual(read(db, PO, linked.id).order_line.map((l) => [l.qty, l.price_unit]), [[36, 10]]);
  db = run(db, PO, linked.id, 'Confirm Order').db;
  assert.equal(read(db, REQ, req.id).line_ids[0].qty_ordered, 3, '36 units are 3 dozens');

  // A plain vendor row priced per dozen, on an appended line of an open replenishment RFQ.
  let plain = create(replenishable({ uom_id: units, uom_po_id: dozens }).db, 'product', { name: 'Second part', type: 'goods', uom_id: units, uom_po_id: dozens });
  const second = plain.id;
  plain = create(plain.db, INFO, { partner_id: 3, product_id: second, price: 60, uom_id: dozens }).db;
  const wh = search(plain, 'stock.warehouse').find((w) => w.code === 'WH');
  const op2 = create(plain, OP, { product_id: second, warehouse_id: wh.id, location_id: wh.lot_stock_id, product_min_qty: 1, product_max_qty: 2, trigger: 'manual', route_id: 'buy' });
  const firstOp = search(op2.db, OP).find((o) => o.product_id !== second).id;
  plain = replenishFor(op2.db, firstOp, 6);
  plain = replenishFor(plain, op2.id, 12);
  const [rfq] = draftsOf(plain, second);
  assert.deepEqual(rfq.order_line.find((l) => l.product_id === second).price_unit, 5, '60 a dozen is 5 a unit on an appended line');
});

test('replenishment skips a blanket order past its end date, but uses one that has not started yet (as Odoo)', () => {
  const { db: base, product, op } = replenishable();
  const ended = blanket(base, { date_start: '2020-01-01', date_end: '2020-12-31', line_ids: [{ product_id: product, product_qty: 100, price_unit: 2 }] });
  let db = confirmRequisition(ended.db, ended.id);
  db = replenishFor(db, op, 5);
  const [fallback] = draftsOf(db, product);
  assert.deepEqual([fallback.partner_id, fallback.requisition_id ?? null, fallback.order_line[0].price_unit], [3, null, 40]);

  const { db: base2, product: p2, op: op2 } = replenishable();
  const future = blanket(base2, { date_start: '2099-01-01', date_end: '2099-12-31', line_ids: [{ product_id: p2, product_qty: 100, price_unit: 2 }] });
  let db2 = confirmRequisition(future.db, future.id);
  db2 = replenishFor(db2, op2, 5);
  const [linked] = draftsOf(db2, p2);
  // Odoo's agreement rows carry no dates (`_create_supplier_info`), so an agreement not started yet still wins.
  assert.deepEqual([linked.partner_id, linked.requisition_id, linked.order_line[0].price_unit], [2, future.id, 2]);
});

test("applying vendor prices converts a blanket price into the quotation's currency", () => {
  let db = seed();
  const eur = create(db, 'res.currency', { name: 'PKG6-CUR', rate_ids: [{ date: '2020-01-01', rate: 0.5 }] });
  const req = blanket(eur.db, { currency_id: eur.id, line_ids: [{ product_id: 1, product_qty: 10, price_unit: 40 }] });
  db = confirmRequisition(req.db, req.id);
  // A company-currency quotation linked by hand, and the agreement's own quotation in its currency.
  const manual = create(db, PO, { partner_id: 2, requisition_id: req.id, order_line: [{ product_id: 1, qty: 2, price_unit: 0, tax: 0 }] });
  const applied = run(manual.db, PO, manual.id, 'Apply Vendor Prices').db;
  assert.equal(read(applied, PO, manual.id).currency_id ?? null, null);
  assert.equal(read(applied, PO, manual.id).order_line[0].price_unit, 80, '40 at 0.5 to the company currency');
  const own = newQuotationFromRequisition(applied, req.id);
  const ownApplied = run(own.db, PO, own.id, 'Apply Vendor Prices').db;
  assert.equal(read(ownApplied, PO, own.id).order_line[0].price_unit, 40, 'same currency: the amount as it is, as Odoo copies it');
  const server = applyDiff(db, diffDb(db, ownApplied), { isAdmin: true });
  assert.equal(read(server, PO, manual.id).order_line[0].price_unit, 80);
  // The linked quotation confirms at the converted price.
  const confirmed = run(applied, PO, manual.id, 'Confirm Order').db;
  assert.equal(read(confirmed, PO, manual.id).state, 'purchase');
});

test("a blanket order's vendor price rows change only through the agreement, locally and through sync", () => {
  let db = seed();
  const plainRow = create(db, INFO, { partner_id: 3, product_id: 1, price: 30 });
  const req = blanket(plainRow.db);
  db = confirmRequisition(req.db, req.id);
  const [row] = agreementSupplierInfos(db, req.id);
  const fields = models[INFO].fields;
  assert.deepEqual(['partner_id', 'product_id', 'price', 'currency_id', 'uom_id'].map((k) => fields[k].readonly(row)), [true, true, true, true, true]);
  assert.equal(fields.price.readonly(read(db, INFO, plainRow.id)), false, 'other rows stay editable');

  // Direct edits of what the agreement sets, and deleting a row it still wants, are refused.
  assert.throws(() => write(db, INFO, row.id, { price: 1 }), /comes from a blanket order/);
  assert.throws(() => write(db, INFO, row.id, { purchase_requisition_id: null }), /comes from a blanket order/);
  assert.throws(() => unlink(db, INFO, [row.id]), /comes from a blanket order/);
  assert.throws(() => create(db, INFO, { partner_id: 2, product_id: 1, price: 3, purchase_requisition_id: req.id }), /comes from a blanket order/);
  // Fields the agreement does not set stay editable.
  assert.equal(read(write(db, INFO, row.id, { sequence: 1, delay: 4 }), INFO, row.id).delay, 4);
  // The same through sync.
  const edited = { ...stored(db, INFO, row.id), price: 1 };
  assert.throws(() => applyDiff(db, { upserts: { [INFO]: [edited] } }, { isAdmin: true }), /comes from a blanket order/);
  assert.throws(() => applyDiff(db, { deletes: { [INFO]: [row.id] } }, { isAdmin: true }), /comes from a blanket order/);

  // Agreement saves still carry the row along, locally and through sync: new price, then closure removes it.
  const repriced = write(db, REQ, req.id, { line_ids: [{ ...read(db, REQ, req.id).line_ids[0], price_unit: 22 }] });
  assert.equal(agreementSupplierInfos(repriced, req.id)[0].price, 22);
  const server = applyDiff(db, diffDb(db, repriced), { isAdmin: true });
  assert.equal(agreementSupplierInfos(server, req.id)[0].price, 22);
  const closed = closeRequisition(repriced, req.id);
  assert.deepEqual(agreementSupplierInfos(closed, req.id), []);
  assert.deepEqual(agreementSupplierInfos(applyDiff(server, diffDb(repriced, closed), { isAdmin: true }), req.id), []);
  // Removing a line drops its row too.
  const extra = create(db, 'product', { name: 'Second line', type: 'goods' });
  const twoLines = write(extra.db, REQ, req.id, { line_ids: [...read(extra.db, REQ, req.id).line_ids, { product_id: extra.id, product_qty: 1, price_unit: 3 }] });
  const oneLine = write(twoLines, REQ, req.id, { line_ids: read(twoLines, REQ, req.id).line_ids.slice(0, 1) });
  assert.deepEqual(agreementSupplierInfos(oneLine, req.id).map((s) => s.product_id), [1]);
  assert.deepEqual(agreementSupplierInfos(applyDiff(twoLines, diffDb(twoLines, oneLine), { isAdmin: true }), req.id).map((s) => s.product_id), [1]);
});

test('deleting an agreement clears the link of a quotation the default search hides, locally and through sync', () => {
  let db = seed();
  const req = blanket(db);
  db = confirmRequisition(req.db, req.id);
  const quote = newQuotationFromRequisition(db, req.id);
  db = cancelRequisition(quote.db, req.id);
  // A quotation archived in storage (as stored data can hold it) still references the agreement there.
  db = { ...db, records: { ...db.records, [PO]: db.records[PO].map((p) => (p.id === quote.id ? { ...p, active: false } : p)) } };
  assert.equal(search(db, PO).some((p) => p.id === quote.id), false);
  const deleted = unlink(db, REQ, [req.id]);
  assert.equal(read(deleted, REQ, req.id) ?? null, null);
  assert.deepEqual([stored(deleted, PO, quote.id).requisition_id ?? null, stored(deleted, PO, quote.id).state], [null, 'cancel'], 'the quotation stays, unlinked');
  const server = applyDiff(db, diffDb(db, deleted), { isAdmin: true });
  assert.equal(read(server, REQ, req.id) ?? null, null);
  assert.equal(stored(server, PO, quote.id).requisition_id ?? null, null);
});

test('replenishment finds a vendor whose minimum is in its own pack unit, and orders the demand itself (as Odoo)', () => {
  const seeded = seed();
  const units = unitId(seeded, 'Units');
  const dozens = unitId(seeded, 'Dozens');
  // Stocked individually, no default vendor, one vendor selling at least two dozens at 60 a dozen.
  let { db, product, op } = replenishable({ uom_id: units, vendor_id: null });
  const plainRow = search(db, INFO).find((s) => s.product_id === product);
  db = write(db, INFO, plainRow.id, { min_qty: 2, uom_id: dozens, price: 60 });
  const manual = replenishFor(db, op, 5);
  const [rfq] = draftsOf(manual, product);
  assert.ok(rfq, 'a quote is made for the only vendor');
  // Odoo's `_pick_supplier` drops the minimum to find a vendor; the line orders the procurement quantity, priced for
  // that quantity: no vendor row covers 5 units, so the price is 0 (Odoo 20 _prepare_purchase_order_line, E129).
  assert.deepEqual([rfq.partner_id, rfq.order_line.map((l) => [l.uom_id ?? null, l.qty, l.price_unit])], [3, [[units, 5, 0]]]);
  // Merging into that line reprices it at the new quantity when a row covers it (24 units: 60 a dozen, 5 a unit)...
  const covered = replenishFor(manual, op, 24);
  assert.deepEqual(draftsOf(covered, product).map((o) => [o.id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[rfq.id, [[24, 5]]]]);
  // ...and keeps the line's price when none does (Odoo stock_rule.py _update_purchase_order_line).
  const kept = replenishFor(covered, op, 6);
  assert.deepEqual(draftsOf(kept, product).map((o) => [o.id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[rfq.id, [[6, 5]]]]);
  // The computed quantity is raised to that minimum in the stock unit: 24 units, not 2, and priced at the minimum's row.
  const computed = orderOrderpoints(db, [op]);
  assert.deepEqual(draftsOf(computed, product)[0].order_line.map((l) => [l.qty, l.price_unit]), [[24, 5]]);
  // Through sync too.
  const server = applyDiff(db, diffDb(db, manual), { isAdmin: false, author: 'test' });
  assert.deepEqual(draftsOf(server, product)[0].order_line.map((l) => l.qty), [5]);
});

test("two rules on one product cannot together put more on a blanket order's RFQ than the agreement has left", () => {
  const { db: base, product, op } = replenishable();
  // A second location with its own rule for the same product.
  const location = create(base, 'stock.location', { name: 'PKG6 second stock', usage: 'internal', company_id: 1 });
  const warehouse = create(location.db, 'stock.warehouse', { name: 'PKG6 second warehouse', code: 'PK6', company_id: 1, lot_stock_id: location.id });
  const op2 = create(warehouse.db, OP, { product_id: product, warehouse_id: warehouse.id, location_id: location.id, product_min_qty: 1, product_max_qty: 2, trigger: 'manual', route_id: 'buy' });
  const req = blanket(op2.db, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  let db = confirmRequisition(req.db, req.id);
  db = replenishFor(db, op, 6);
  db = replenishFor(db, op2.id, 6);
  const linked = draftsOf(db, product).find((o) => o.requisition_id === req.id);
  const plain = draftsOf(db, product).find((o) => !o.requisition_id);
  assert.deepEqual(linked.order_line.map((l) => [l.orderpoint_id, l.qty]), [[op, 6]], 'the agreement keeps the first six');
  assert.deepEqual([plain.partner_id, plain.order_line.map((l) => [l.orderpoint_id, l.qty, l.price_unit])], [3, [[op2.id, 6, 40]]], 'the next vendor takes the rest');
  // Rerunning the first rule replaces its own line instead of counting it twice: 8 of the 10 still fit.
  db = replenishFor(db, op, 8);
  assert.deepEqual(read(db, PO, linked.id).order_line.map((l) => [l.orderpoint_id, l.qty]), [[op, 8]]);
  // The agreement's RFQ confirms, which it could not if both rules had landed on it.
  const confirmed = run(db, PO, linked.id, 'Confirm Order').db;
  assert.equal(read(confirmed, PO, linked.id).state, 'purchase');
  // Once 8 are bought only 2 are left: a new 6 goes to the next vendor.
  const after = replenishFor(confirmed, op2.id, 6);
  assert.equal(draftsOf(after, product).filter((o) => o.requisition_id === req.id).length, 0);
});

test('a buyer deleting a cancelled agreement unlinks its locked quotations through sync, and only then', () => {
  let db = seed();
  const req = blanket(db);
  db = confirmRequisition(req.db, req.id);
  const quote = newQuotationFromRequisition(db, req.id);
  db = cancelRequisition(quote.db, req.id);
  assert.equal(read(db, PO, quote.id).state, 'cancel');
  db = { ...db, records: { ...db.records, [PO]: db.records[PO].map((p) => (p.id === quote.id ? { ...p, active: false } : p)) } };
  const buyer = { isAdmin: false, author: 'Buyer', login: 'buyer' };
  const deleted = unlink(db, REQ, [req.id]);
  const server = applyDiff(db, diffDb(db, deleted), buyer);
  assert.equal(read(server, REQ, req.id) ?? null, null);
  assert.deepEqual([stored(server, PO, quote.id).requisition_id ?? null, stored(server, PO, quote.id).state], [null, 'cancel']);
  // Without deleting the agreement, the locked quotation's link stays locked for a buyer.
  const unlinked = { ...db, records: { ...db.records, [PO]: db.records[PO].map((p) => (p.id === quote.id ? { ...p, requisition_id: null } : p)) } };
  assert.throws(() => applyDiff(db, diffDb(db, unlinked), buyer), /locked: Purchase Agreement/);
  // Deleting the agreement does not open the quotation's other fields.
  const alsoEdited = { ...deleted, records: { ...deleted.records, [PO]: deleted.records[PO].map((p) => (p.id === quote.id ? { ...p, incoterm_location: 'Port X' } : p)) } };
  assert.throws(() => applyDiff(db, diffDb(db, alsoEdited), buyer), /locked/);
});

test("a vendor price's unit must measure the product, and a stored row in another category cannot stop replenishment", () => {
  const { db: base, product, op } = replenishable();
  const kg = unitId(base, 'kg');
  assert.throws(() => create(base, INFO, { partner_id: 2, product_id: product, price: 7, uom_id: kg }), /same category as the product unit/);
  // A row stored before the check: it is skipped for the minimum and for pricing, never fails the run.
  const row = { id: 9000, partner_id: 2, product_id: product, price: 1, min_qty: 3, uom_id: kg, delay: 0, sequence: 1 };
  const db = { ...base, records: { ...base.records, [INFO]: [...base.records[INFO], row] } };
  const bought = orderOrderpoints(db, [op]);
  assert.deepEqual(draftsOf(bought, product).map((o) => [o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[3, [[2, 40]]]]);
  // An automatic manufacture rule for that product still makes its manufacturing order.
  const bom = create(db, 'mrp.bom', { name: 'Guarded BoM', product_id: product, product_qty: 1, components: [] });
  const make = write(bom.db, OP, op, { route_id: 'manufacture', trigger: 'auto' });
  const made = orderOrderpoints(make, [op]);
  assert.deepEqual(search(made, 'mrp.production').filter((m) => m.product_id === product).map((m) => [m.product_qty, m.state]), [[2, 'draft']]);
  // Editing such a row's other fields stays possible; changing its unit to one that fits is accepted.
  assert.equal(write(db, INFO, row.id, { delay: 2 }).records[INFO].find((s) => s.id === row.id).delay, 2);
  assert.equal(write(db, INFO, row.id, { uom_id: unitId(db, 'Units') }).records[INFO].find((s) => s.id === row.id).uom_id, unitId(db, 'Units'));
});

test("a rule rerun that no longer fits a shared blanket order moves its line: only the revised quantity stays open", () => {
  const { db: base, product, op } = replenishable();
  const location = create(base, 'stock.location', { name: 'PKG6 third stock', usage: 'internal', company_id: 1 });
  const warehouse = create(location.db, 'stock.warehouse', { name: 'PKG6 third warehouse', code: 'PK7', company_id: 1, lot_stock_id: location.id });
  const op2 = create(warehouse.db, OP, { product_id: product, warehouse_id: warehouse.id, location_id: location.id, product_min_qty: 1, product_max_qty: 2, trigger: 'manual', route_id: 'buy' });
  const req = blanket(op2.db, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  let db = confirmRequisition(req.db, req.id);
  db = replenishFor(db, op, 4);
  db = replenishFor(db, op2.id, 4);
  const linked = draftsOf(db, product).find((o) => o.requisition_id === req.id);
  assert.deepEqual(linked.order_line.map((l) => [l.orderpoint_id, l.qty]), [[op, 4], [op2.id, 4]]);
  // 7 + 4 exceed the 10: the first rule's demand goes to the next vendor and leaves the agreement's RFQ.
  db = replenishFor(db, op, 7);
  const open = (id) => draftsOf(db, product).flatMap((o) => o.order_line.filter((l) => l.orderpoint_id === id).map((l) => [o.requisition_id ?? null, o.partner_id, l.qty]));
  assert.deepEqual(open(op), [[null, 3, 7]]);
  assert.deepEqual(open(op2.id), [[req.id, 2, 4]]);
  // The agreement's RFQ still confirms with the other rule's line alone.
  assert.equal(read(run(db, PO, linked.id, 'Confirm Order').db, PO, linked.id).state, 'purchase');
  // Through sync too.
  const before = replenishFor(confirmRequisition(req.db, req.id), op, 4);
  const shared = replenishFor(before, op2.id, 4);
  const moved = replenishFor(shared, op, 7);
  const server = applyDiff(shared, diffDb(shared, moved), { isAdmin: false, author: 'test' });
  assert.deepEqual(draftsOf(server, product).flatMap((o) => o.order_line.map((l) => [o.requisition_id ?? null, l.orderpoint_id, l.qty])).sort(), [[null, op, 7], [req.id, op2.id, 4]].sort());
});

test("a blanket order that cannot serve the shared RFQ does not lower the retry minimum below the other vendor's", () => {
  const { db: base, product, op } = replenishable();
  const plainRow = base.records[INFO].find((s) => s.product_id === product);
  let db = write(base, INFO, plainRow.id, { min_qty: 12 });
  const location = create(db, 'stock.location', { name: 'PKG6 fourth stock', usage: 'internal', company_id: 1 });
  const warehouse = create(location.db, 'stock.warehouse', { name: 'PKG6 fourth warehouse', code: 'PK8', company_id: 1, lot_stock_id: location.id });
  const op2 = create(warehouse.db, OP, { product_id: product, warehouse_id: warehouse.id, location_id: location.id, product_min_qty: 1, product_max_qty: 2, trigger: 'manual', route_id: 'buy' });
  const req = blanket(op2.db, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  db = confirmRequisition(req.db, req.id);
  db = replenishFor(db, op2.id, 6);
  // 4 left on the agreement's RFQ and 6 needed: vendor 3 (minimum 12) is picked, the line orders the 6 at price 0, as
  // no row of vendor 3 covers 6 (Odoo 20 _prepare_purchase_order_line, E129).
  db = replenishFor(db, op, 6);
  const plain = draftsOf(db, product).find((o) => !o.requisition_id);
  assert.ok(plain, 'a quote is made for the regular vendor');
  assert.deepEqual([plain.partner_id, plain.order_line.map((l) => [l.orderpoint_id, l.qty, l.price_unit])], [3, [[op, 6, 0]]]);
  assert.deepEqual(draftsOf(db, product).find((o) => o.requisition_id === req.id).order_line.map((l) => [l.orderpoint_id, l.qty]), [[op2.id, 6]]);
});

test("asking to delete an agreement that is already gone does not unlock a quotation's stale link", () => {
  let db = seed();
  const req = blanket(db);
  db = confirmRequisition(req.db, req.id);
  const quote = newQuotationFromRequisition(db, req.id);
  db = cancelRequisition(quote.db, req.id);
  // The agreement is missing from storage while the cancelled (locked) quotation still points at it.
  const dangling = { ...db, records: { ...db.records, [REQ]: db.records[REQ].filter((r) => r.id !== req.id) } };
  assert.equal(stored(dangling, PO, quote.id).requisition_id, req.id);
  const buyer = { isAdmin: false, author: 'Buyer', login: 'buyer' };
  const cleared = { ...dangling, records: { ...dangling.records, [PO]: dangling.records[PO].map((p) => (p.id === quote.id ? { ...p, requisition_id: null } : p)) } };
  const diff = { ...diffDb(dangling, cleared), deletes: { [REQ]: [req.id] } };
  assert.throws(() => applyDiff(dangling, diff, buyer), /locked: Purchase Agreement/);
  // An administrator may still correct it.
  assert.equal(stored(applyDiff(dangling, diff, { isAdmin: true, author: 'Admin' }), PO, quote.id).requisition_id ?? null, null);
});

test('a replenishment quotation left with no product line when its rule moves away is cancelled, through sync too', () => {
  const { db: base, product, op } = replenishable();
  const req = blanket(base, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  const before = replenishFor(confirmRequisition(req.db, req.id), op, 4);
  const linked = draftsOf(before, product).find((o) => o.requisition_id === req.id);
  assert.deepEqual(linked.order_line.map((l) => [l.orderpoint_id, l.qty]), [[op, 4]]);
  assert.throws(() => closeRequisition(before, req.id), /Resolve draft quotations/);
  // 12 exceed the 10: the rule's only line goes to vendor 3, and the emptied agreement quotation is cancelled.
  const moved = replenishFor(before, op, 12);
  const check = (db) => {
    assert.deepEqual([read(db, PO, linked.id).state, read(db, PO, linked.id).order_line.length], ['cancel', 0]);
    assert.throws(() => run(db, PO, linked.id, 'Confirm Order'), /not available/, 'a cancelled quotation cannot be confirmed');
    assert.deepEqual(draftsOf(db, product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => l.qty)]), [[null, 3, [12]]]);
    assert.equal(read(closeRequisition(db, req.id), REQ, req.id).state, 'done');
  };
  check(moved);
  check(applyDiff(before, diffDb(before, moved), { isAdmin: false, author: 'Buyer', login: 'buyer' }));
});

test('a blanket order whose unit moved to another category declines replenishment instead of failing it', () => {
  const seeded = seed();
  const units = unitId(seeded, 'Units');
  const dozens = unitId(seeded, 'Dozens');
  const kg = unitId(seeded, 'kg');
  const { db: base, product, op } = replenishable({ uom_id: units });
  const req = blanket(base, { line_ids: [{ product_id: product, product_qty: 4, uom_id: dozens, price_unit: 12 }] });
  let db = confirmRequisition(req.db, req.id);
  // A unit edit moves Dozens to the weight category: the agreement line and its vendor price no longer measure units.
  const moveDozens = (d) => ({ ...d, records: { ...d.records, 'uom.uom': d.records['uom.uom'].map((u) => (u.id === dozens ? { ...u, category_id: read(d, 'uom.uom', kg).category_id } : u)) } });
  const bought = replenishFor(moveDozens(db), op, 6);
  assert.deepEqual(draftsOf(bought, product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[null, 3, [[6, 40]]]]);
  // The same when the agreement line is in units but a confirmed order counted against it is in dozens.
  const plainReq = blanket(base, { line_ids: [{ product_id: product, product_qty: 100, price_unit: 2 }] });
  db = confirmRequisition(plainReq.db, plainReq.id);
  const quote = newQuotationFromRequisition(db, plainReq.id);
  db = write(quote.db, PO, quote.id, { order_line: read(quote.db, PO, quote.id).order_line.map((l) => ({ ...l, qty: 1, uom_id: dozens })) });
  db = run(db, PO, quote.id, 'Confirm Order').db;
  assert.equal(read(db, PO, quote.id).state, 'purchase');
  const fallback = replenishFor(moveDozens(db), op, 6);
  assert.deepEqual(draftsOf(fallback, product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[null, 3, [[6, 40]]]]);
  // While the units still fit, that agreement serves the demand.
  assert.deepEqual(draftsOf(replenishFor(db, op, 6), product).map((o) => [o.requisition_id ?? null, o.partner_id]), [[plainReq.id, 2]]);
});

test("only an eligible vendor row's pack minimum raises a buy rule's quantity, and never a manufacture rule's", () => {
  const seeded = seed();
  const units = unitId(seeded, 'Units');
  const dozens = unitId(seeded, 'Dozens');
  const { db: base, product, op } = replenishable({ uom_id: units, qty_available: 0 });
  const row = base.records[INFO].find((s) => s.product_id === product);
  // Forecast 0 below the minimum 1: 6 bring it up to the maximum. The only vendor row sells at least 2 dozens.
  const ruled = write(base, OP, op, { product_min_qty: 1, product_max_qty: 6 });
  const pack = (vals) => write(ruled, INFO, row.id, { min_qty: 2, uom_id: dozens, ...vals });
  const qty = (db) => computeQtyToOrder(db, read(db, OP, op));
  assert.equal(qty(ruled), 6);
  assert.equal(qty(pack({})), 24, 'a valid row: 2 dozens are 24 units');
  assert.equal(qty(pack({ date_end: addDays(today(), 30) })), 24, 'still in date');
  assert.equal(qty(pack({ date_end: addDays(today(), -1) })), 6, 'an expired row');
  assert.equal(qty(pack({ date_start: addDays(today(), 1) })), 6, 'a row not started yet');
  assert.equal(qty(pack({ company_id: 2 })), 6, "another company's row");
  assert.equal(qty(pack({ company_id: 1 })), 24, "the rule's company's row");
  // The expired row's minimum does not inflate the order the rule then places with another vendor.
  const expired = create(pack({ date_end: addDays(today(), -1) }), INFO, { partner_id: 2, product_id: product, price: 30 }).db;
  assert.deepEqual(draftsOf(orderOrderpoints(expired, [op]), product).map((o) => [o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[2, [[6, 30]]]]);
  // A manufacture rule ignores vendor minimums, even a valid row's.
  const bom = create(pack({}), 'mrp.bom', { name: 'Pack BoM', product_id: product, product_qty: 1, components: [] });
  const make = write(bom.db, OP, op, { route_id: 'manufacture' });
  assert.equal(qty(make), 6);
  assert.deepEqual(search(orderOrderpoints(make, [op]), 'mrp.production').filter((m) => m.product_id === product).map((m) => m.product_qty), [6]);
  // A blanket order's row (the only one in date) counts only while it can serve the raised quantity.
  const req = blanket(pack({ date_end: addDays(today(), -1) }), { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  const withBlanket = confirmRequisition(req.db, req.id);
  const agreementRow = agreementSupplierInfos(withBlanket, req.id)[0];
  assert.equal(qty(write(withBlanket, INFO, agreementRow.id, { min_qty: 8 })), 8, '8 fit in the 10 left');
  assert.equal(qty(write(withBlanket, INFO, agreementRow.id, { min_qty: 12 })), 6, '12 do not');
});

test("a preferred blanket order's minimum that packs beyond its capacity does not inflate the regular vendor's order", () => {
  const { db: base, product, op } = replenishable({ qty_available: 0 });
  // Forecast 0 below the minimum 1: 6 bring it up to the maximum; the product is sold in packs of 6.
  let db = write(base, OP, op, { product_min_qty: 1, product_max_qty: 6, qty_to_order_manual: null });
  db = create(db, 'product.packaging', { name: 'Six', product_id: product, qty: 6 }).db;
  const req = blanket(db, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  db = confirmRequisition(req.db, req.id);
  db = write(db, INFO, agreementSupplierInfos(db, req.id)[0].id, { min_qty: 8 });
  db = write(db, 'product', product, { vendor_id: 2 });
  // The blanket minimum 8 packs to 12, more than its 10 left: it does not raise the demand, so 6 stay 6.
  assert.equal(computeQtyToOrder(db, read(db, OP, op)), 6);
  const before = db;
  const bought = orderOrderpoints(db, [op]);
  const check = (d) => assert.deepEqual(draftsOf(d, product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[null, 3, [[6, 40]]]]);
  check(bought);
  check(applyDiff(before, diffDb(before, bought), { isAdmin: false, author: 'Buyer', login: 'buyer' }));
  // With room for the packed 12, the blanket minimum raises the demand only when no vendor line takes it as it is.
  const roomy = write(db, REQ, req.id, { line_ids: read(db, REQ, req.id).line_ids.map((l) => ({ ...l, product_qty: 20 })) });
  assert.equal(computeQtyToOrder(roomy, read(roomy, OP, op)), 6, 'the regular vendor already takes 6: no minimum raises it');
  const only = unlink(roomy, INFO, roomy.records[INFO].filter((s) => s.product_id === product && !s.purchase_requisition_id).map((s) => s.id));
  assert.equal(computeQtyToOrder(only, read(only, OP, op)), 12);
});

test('a blanket order that cannot serve its own minimum is not picked by the retry for a smaller demand at price 0', () => {
  const { db: base, product, op } = replenishable({ qty_available: 0 });
  // No default vendor and no plain vendor row: the blanket order (10 left, minimum 12) is the only candidate.
  let db = unlink(base, INFO, [base.records[INFO].find((s) => s.product_id === product).id]);
  db = write(db, OP, op, { product_min_qty: 1, product_max_qty: 6, qty_to_order_manual: null });
  const req = blanket(db, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  db = confirmRequisition(req.db, req.id);
  db = write(db, INFO, agreementSupplierInfos(db, req.id)[0].id, { min_qty: 12 });
  assert.equal(computeQtyToOrder(db, read(db, OP, op)), 6);
  const before = db;
  const bought = orderOrderpoints(db, [op]);
  assert.deepEqual(draftsOf(bought, product), [], 'no RFQ, linked or priced at 0');
  assert.deepEqual(draftsOf(applyDiff(before, diffDb(before, bought), { isAdmin: false, author: 'Buyer', login: 'buyer' }), product), []);
  // A manual 6 below a minimum the agreement can serve still retries onto it and orders 6 at 0 (Odoo 20, E129).
  const roomy = write(db, REQ, req.id, { line_ids: read(db, REQ, req.id).line_ids.map((l) => ({ ...l, product_qty: 20 })) });
  assert.deepEqual(draftsOf(replenishFor(roomy, op, 6), product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[req.id, 2, [[6, 0]]]]);
});

test('the retry checks a blanket minimum at the pack-rounded quantity, so a minimum that packs past the capacity makes no quotation at 0', () => {
  const { db: base, product, op } = replenishable({ qty_available: 0 });
  // No default vendor and no plain vendor row: 6 are needed, the product is sold in packs of 6, and the blanket order
  // (minimum 8) has 10 left. Its minimum would order 12 once packed, more than the 10.
  let db = unlink(base, INFO, [base.records[INFO].find((s) => s.product_id === product).id]);
  db = write(db, OP, op, { product_min_qty: 1, product_max_qty: 6, qty_to_order_manual: null });
  db = create(db, 'product.packaging', { name: 'Six', product_id: product, qty: 6 }).db;
  const req = blanket(db, { line_ids: [{ product_id: product, product_qty: 10, price_unit: 2 }] });
  db = confirmRequisition(req.db, req.id);
  db = write(db, INFO, agreementSupplierInfos(db, req.id)[0].id, { min_qty: 8 });
  assert.equal(computeQtyToOrder(db, read(db, OP, op)), 6);
  const before = db;
  const bought = orderOrderpoints(db, [op]);
  assert.deepEqual(draftsOf(bought, product), [], 'no blanket quotation, at 0 or otherwise');
  assert.deepEqual(draftsOf(applyDiff(before, diffDb(before, bought), { isAdmin: false, author: 'Buyer', login: 'buyer' }), product), []);
  // With room for the packed 12, the minimum raises the demand and the agreement serves it at its price.
  const roomy = write(db, REQ, req.id, { line_ids: read(db, REQ, req.id).line_ids.map((l) => ({ ...l, product_qty: 12 })) });
  assert.equal(computeQtyToOrder(roomy, read(roomy, OP, op)), 12);
  assert.deepEqual(draftsOf(orderOrderpoints(roomy, [op]), product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[req.id, 2, [[12, 2]]]]);
  // A manual quantity is never pack-rounded: a manual 6 retries onto the agreement at its minimum 8, which fit the 10,
  // and orders 6 at 0 (Odoo 20, E129), as before.
  assert.deepEqual(draftsOf(replenishFor(db, op, 6), product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[req.id, 2, [[6, 0]]]]);
});

test('the minimum retry checks no blanket capacity when a vendor was found or the product has a default vendor', () => {
  const { db: base, product, op } = replenishable();
  // Vendor 3's plain row (40) wins over the blanket order's (50, 100 left) for a manual 6.
  const req = blanket(base, { line_ids: [{ product_id: product, product_qty: 100, price_unit: 50 }] });
  const db = confirmRequisition(req.db, req.id);
  // Counts the agreement's capacity checks: each blanketCanServe call reads the agreement's lines once.
  const counted = (d) => {
    const box = { n: 0 };
    const records = { ...d.records, [REQ]: d.records[REQ].map((r) => {
      if (r.id !== req.id) return r;
      const lines = r.line_ids;
      const copy = { ...r };
      Object.defineProperty(copy, 'line_ids', { get() { box.n += 1; return lines; }, enumerable: true });
      return copy;
    }) };
    return { db: { ...d, records }, box };
  };
  for (const [label, start] of [['a vendor found', db], ['a default vendor', write(db, 'product', product, { vendor_id: 3 })]]) {
    const { db: watched, box } = counted(write(start, OP, op, { qty_to_order_manual: 6 }));
    const bought = orderOrderpoints(watched, [op]);
    assert.deepEqual(draftsOf(bought, product).map((o) => [o.requisition_id ?? null, o.partner_id, o.order_line.map((l) => [l.qty, l.price_unit])]), [[null, 3, [[6, 40]]]], label);
    // One check for the rule's computed quantity field (read with the rule) and one for the vendor selection: the retry
    // rows, which would check the agreement twice more, are never built.
    assert.equal(box.n, 2, `${label}: no retry capacity checks`);
  }
});
