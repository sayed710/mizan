import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { aggregate, applyFilters, create, groupRecords, isoWeekKey, matches, read, search, setActiveCompany, unlink, write } from './orm.js';
import { apps, findLeaf, models } from './models/index.js';
import { seed } from './seed.js';
import { createCompany } from './models/company.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { today } from './models/common.js';
import { applyInventory } from './models/quant.js';
import { cancelPicking } from './models/picking-actions.js';
import { movesAnalysisLines } from './models/moves-analysis.js';
import { movesHistory } from './models/inventory-moves.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
const { Pivot } = await import('./views/Pivot.jsx');
const { createElement } = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');

const MODEL = 'stock.move.analysis';
const btn = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const run = (db, model, id, label, ...rest) => btn(model, label).run(db, read(db, model, id), ...rest);
const wh = (db, company = 1) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === company);

function cleanDb() {
  const base = ensureMainWarehouse(seed());
  const db = { ...base, records: { ...base.records, 'stock.picking': [], 'stock.quant': [], 'stock.lot': [], 'stock.scrap': [], 'mrp.production': [], 'stock.valuation.layer': [] } };
  return { db, w: wh(db) };
}

const product = (db, vals = {}) => create(db, 'product', { name: 'Analysis Widget', type: 'goods', qty_available: 0, cost: 10, list_price: 20, categ_id: 1, ...vals });

function transfer(db, w, kind, lines, { date = '2026-12-10', state = 'ready', validate = true, company = 1, extra = {} } = {}) {
  const typeField = { incoming: 'in_type_id', outgoing: 'out_type_id', internal: 'int_type_id' }[kind];
  setActiveCompany(company);
  let res;
  try {
    res = create(db, 'stock.picking', { picking_type_id: w[typeField], picking_type: kind, state, scheduled_date: date, move_ids: lines, ...extra });
  } finally {
    setActiveCompany(null);
  }
  if (!validate) return { db: res.db, id: res.id };
  return { db: run(res.db, 'stock.picking', res.id, 'Validate', [], { date }).db, id: res.id };
}

const rowsOf = (db, productId) => movesAnalysisLines(db).filter((r) => r.product_id === productId);

test('Moves Analysis has a row per transfer line with demand, done quantity, places, operation type and value', () => {
  let { db, w } = cleanDb();
  const p = product(db);
  db = p.db;
  const rec = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 10 }], { date: '2026-12-01' });
  db = rec.db;
  const del = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 4 }], { date: '2026-12-08' });
  db = del.db;
  const open = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 3 }], { date: '2026-12-20', state: 'draft', validate: false });
  db = open.db;

  const rows = rowsOf(db, p.id);
  assert.equal(rows.length, 3);
  const [inRow, outRow, openRow] = [rec.id, del.id, open.id].map((id) => rows.find((r) => r.picking_id === id));
  const receipt = read(db, 'stock.picking', rec.id);
  assert.deepEqual(
    [inRow.state, inRow.product_qty, inRow.quantity_product_uom, inRow.location_dest_id, inRow.picking_type_id, inRow.reference, inRow.date],
    ['done', 10, 10, w.lot_stock_id, w.in_type_id, receipt.name, receipt.date_done],
  );
  assert.equal(outRow.location_id, w.lot_stock_id);
  assert.equal(outRow.picking_type_id, w.out_type_id);
  assert.equal(inRow.product_category_id, 1);
  assert.ok(inRow.product_uom_id, 'the product unit is named');
  // Value follows the valuation layers: positive into stock, negative out of it, nothing while not done.
  const layers = (pickingId) => search(db, 'stock.valuation.layer').filter((l) => l.picking_id === pickingId).reduce((s, l) => s + l.value, 0);
  assert.equal(inRow.value, layers(rec.id));
  assert.equal(outRow.value, layers(del.id));
  assert.ok(inRow.value > 0 && outRow.value < 0);
  assert.equal(inRow.remaining_qty, 6, 'four of the ten received went out again');
  assert.deepEqual([openRow.state, openRow.product_qty, openRow.quantity_product_uom, openRow.value, openRow.date], ['draft', 3, 0, 0, '2026-12-20']);

  // Done rows follow Moves History line for line.
  const history = movesHistory(db, { statuses: ['done'] }).filter((m) => m.productId === p.id);
  assert.deepEqual(rows.filter((r) => r.state === 'done').map((r) => [r.picking_id, r.quantity_product_uom, r.date]).sort(), history.map((m) => [m.pickingId, m.qty, m.date]).sort());

  // Read-only, like every analysis.
  const any = search(db, MODEL)[0];
  assert.throws(() => create(db, MODEL, {}), /read-only/);
  assert.throws(() => write(db, MODEL, any.id, { product_qty: 1 }), /read-only/);
  assert.throws(() => unlink(db, MODEL, [any.id]), /read-only/);
  assert.equal(models[MODEL].openHash(any), `#/open/stock.picking/${any.picking_id}`);
});

test('Moves Analysis filters: Done (default), To Do, Ready, Incoming, Outgoing, Inventory and Scrapped', () => {
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Filtered Widget' });
  db = p.db;
  const rec = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 10 }]);
  db = rec.db;
  const del = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 2 }]);
  db = del.db;
  const shelf = search(db, 'stock.location').find((l) => l.usage === 'internal' && l.id !== w.lot_stock_id && (l.company_id ?? 1) === 1);
  const move = transfer(db, w, 'internal', [{ product_id: p.id, qty: 1 }], { extra: { location_id: w.lot_stock_id, location_dest_id: shelf.id } });
  db = move.db;
  const ready = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 5 }], { validate: false });
  db = ready.db;
  const waiting = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 50 }], { state: 'waiting', validate: false });
  db = waiting.db;
  const scrap = create(db, 'stock.scrap', { product_id: p.id, scrap_qty: 1, location_id: w.lot_stock_id });
  db = run(scrap.db, 'stock.scrap', scrap.id, 'Validate', [], { date: '2026-12-10' }).db;
  const quant = search(db, 'stock.quant').find((q) => q.product_id === p.id && q.location_id === w.lot_stock_id);
  db = applyInventory(write(db, 'stock.quant', quant.id, { inventory_quantity: 4 }), [quant.id], { date: today(), name: 'Count' });
  const cancelled = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 1 }], { validate: false });
  db = cancelPicking(cancelled.db, read(cancelled.db, 'stock.picking', cancelled.id));

  const rows = rowsOf(db, p.id);
  const picked = (ids) => applyFilters(MODEL, rows, ids, db).map((r) => r.picking_id).sort((a, b) => a - b);
  const scrapPicking = read(db, 'stock.scrap', scrap.id).scrap_picking_id;
  const countPicking = rows.find((r) => r.is_inventory)?.picking_id;
  assert.ok(scrapPicking && countPicking);
  assert.deepEqual(models[MODEL].defaultFilters, ['done']);
  assert.deepEqual(picked(['done']), [rec.id, del.id, move.id, scrapPicking, countPicking].sort((a, b) => a - b));
  assert.deepEqual(picked(['future']), [ready.id, waiting.id].sort((a, b) => a - b));
  assert.deepEqual(picked(['ready']), [ready.id]);
  assert.deepEqual(picked(['done', 'incoming']), [rec.id]);
  // Scrap and a count lowering stock leave the internal locations, so Odoo counts them as outgoing too.
  assert.deepEqual(picked(['done', 'outgoing']), [del.id, scrapPicking, countPicking].sort((a, b) => a - b));
  assert.deepEqual(picked(['inventory']), [countPicking]);
  assert.deepEqual(picked(['scrapped']), [scrapPicking]);
  // Filters of one group add up; groups narrow each other.
  assert.deepEqual(picked(['incoming', 'outgoing', 'scrapped']), [scrapPicking]);
  // The internal move is neither incoming nor outgoing; the cancelled delivery only shows without a status filter.
  assert.equal(picked(['incoming', 'outgoing']).includes(move.id), false);
  assert.ok(rows.some((r) => r.picking_id === cancelled.id && r.state === 'cancel' && r.quantity_product_uom === 0));
});

test('Moves Analysis groups by product, category, places, operation type, status and date by day, week or month', () => {
  let { db, w } = cleanDb();
  const a = product(db, { name: 'Group A' });
  const b = product(a.db, { name: 'Group B' });
  db = b.db;
  db = transfer(db, w, 'incoming', [{ product_id: a.id, qty: 4 }, { product_id: b.id, qty: 6 }], { date: '2026-11-30' }).db;
  db = transfer(db, w, 'incoming', [{ product_id: a.id, qty: 1 }], { date: '2026-12-02' }).db;
  db = transfer(db, w, 'outgoing', [{ product_id: a.id, qty: 2 }], { date: '2026-12-02' }).db;
  const rows = applyFilters(MODEL, movesAnalysisLines(db).filter((r) => [a.id, b.id].includes(r.product_id)), ['done'], db);
  const by = (field, measure = 'product_qty') => Object.fromEntries(groupRecords(db, MODEL, rows, field).map((g) => [g.label, aggregate(g.records, measure, MODEL)]));

  assert.deepEqual(by('product_id'), { 'Group A': 7, 'Group B': 6 });
  assert.deepEqual(by('state'), { Draft: 0, Waiting: 0, Ready: 0, Done: 13, Cancelled: 0 });
  assert.deepEqual(Object.values(by('picking_type_id')).sort((x, y) => x - y), [2, 11]);
  assert.equal(by('location_dest_id')[read(db, 'stock.location', w.lot_stock_id).complete_name], 11);
  assert.equal(Object.keys(by('product_category_id')).length, 1);
  // 30 Nov 2026 and 2 Dec 2026 are in the same ISO week (W49) but different months and days.
  assert.deepEqual(groupRecords(db, MODEL, rows, 'date_week').map((g) => [g.key, g.label, g.records.length]), [['2026-W49', 'W49 2026', 4]]);
  assert.deepEqual(groupRecords(db, MODEL, rows, 'date_month').map((g) => [g.key, g.records.length]), [['2026-11', 2], ['2026-12', 2]]);
  assert.deepEqual(groupRecords(db, MODEL, rows, 'date_day').map((g) => [g.key, g.records.length]), [['2026-11-30', 2], ['2026-12-02', 2]]);
  // The count measure and the quantity measure.
  assert.equal(aggregate(rows, '__count', MODEL), 4);
  assert.equal(aggregate(rows, 'quantity_product_uom', MODEL), 13);
});

test('ISO week keys cross the year like Odoo date:week groups', () => {
  assert.equal(isoWeekKey('2026-01-01'), '2026-W01');
  assert.equal(isoWeekKey('2025-12-29'), '2026-W01');
  assert.equal(isoWeekKey('2021-01-03'), '2020-W53');
  assert.equal(isoWeekKey('2024-12-30'), '2025-W01');
  assert.equal(isoWeekKey('2026-12-28 10:00:00'), '2026-W53');
  assert.equal(isoWeekKey('not a date'), false);
});

test('Moves Analysis shares a transfer\'s valuation between lines of the same product by done quantity', () => {
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Split Widget', cost: 5 });
  db = p.db;
  const rec = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 3 }, { product_id: p.id, qty: 1 }]);
  db = rec.db;
  const rows = rowsOf(db, p.id);
  const total = search(db, 'stock.valuation.layer').filter((l) => l.picking_id === rec.id).reduce((s, l) => s + l.value, 0);
  assert.ok(total > 0);
  assert.deepEqual(rows.map((r) => r.value), [total * 0.75, total * 0.25]);
});

function fifoReceipt() {
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Line Cost Widget', cost: 5, cost_method: 'fifo', valuation: 'real_time', tracking: 'lot' });
  db = p.db;
  const partner = search(db, 'res.partner')[0];
  // One purchase at two prices received on two lines of one transfer, each line with its own lot.
  const po = create(db, 'purchase.order', { partner_id: partner.id, state: 'purchase', order_line: [{ product_id: p.id, qty: 3, price_unit: 5 }, { product_id: p.id, qty: 1, price_unit: 9 }] });
  db = po.db;
  const rec = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 3, lot_name: 'LC-A' }, { product_id: p.id, qty: 1, lot_name: 'LC-B' }], { extra: { purchase_id: po.id, partner_id: partner.id } });
  return { db: rec.db, w, p, rec };
}

test('Moves Analysis gives each line the value of its own layers, and FIFO uses up the line it took from', () => {
  let { db, w, p, rec } = fifoReceipt();
  const own = search(db, 'stock.valuation.layer').filter((l) => l.picking_id === rec.id);
  assert.deepEqual(own.map((l) => [l.picking_line, l.value]), [[0, 15], [1, 9]], 'each layer names the line that made it');
  const receiptRows = () => rowsOf(db, p.id).filter((r) => r.picking_id === rec.id);
  assert.deepEqual(receiptRows().map((r) => r.value), [15, 9], 'not 18 and 6 shared out by quantity');
  // FIFO delivers two of the oldest units, which came in on the first line.
  const del = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 2, lot_name: 'LC-A' }]);
  db = del.db;
  assert.deepEqual(receiptRows().map((r) => [r.remaining_qty, r.remaining_value]), [[1, 5], [1, 9]]);
  assert.deepEqual(applyFilters(MODEL, rowsOf(db, p.id), ['remaining'], db).map((r) => r.picking_id), [rec.id, rec.id]);
  // A delivery of one product on two lines: the first takes the last unit at 5, the second the unit at 9.
  const out = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 1, lot_name: 'LC-A' }, { product_id: p.id, qty: 1, lot_name: 'LC-B' }]);
  db = out.db;
  assert.deepEqual(rowsOf(db, p.id).filter((r) => r.picking_id === out.id).map((r) => r.value), [-5, -9]);
  assert.deepEqual(receiptRows().map((r) => r.remaining_qty), [0, 0]);
});

test('Moves Analysis puts a done-quantity correction on the line it corrected', () => {
  let { db, p, rec } = fifoReceipt();
  db = correctDoneQuantities(db, rec.id, { 1: 2 }, { date: '2026-12-11' });
  const own = search(db, 'stock.valuation.layer').filter((l) => l.picking_id === rec.id);
  assert.deepEqual(own.map((l) => l.picking_line), [0, 1, 1]);
  const rows = rowsOf(db, p.id).filter((r) => r.picking_id === rec.id);
  const added = own.at(-1).value;
  assert.deepEqual(rows.map((r) => [r.quantity_product_uom, r.remaining_qty, r.value]), [[3, 3, 15], [2, 2, 9 + added]], 'the first line keeps its own value');
});

test('Moves Analysis shares layers made before lines were named in proportion to done quantities', () => {
  let { db, p, rec } = fifoReceipt();
  const layers = db.records['stock.valuation.layer'].map(({ picking_line: _line, ...l }) => l);
  db = { ...db, records: { ...db.records, 'stock.valuation.layer': layers } };
  assert.deepEqual(rowsOf(db, p.id).filter((r) => r.picking_id === rec.id).map((r) => [r.value, r.remaining_qty]), [[18, 3], [6, 1]]);
  // A layer naming a line of another product is read as unnamed too.
  db = { ...db, records: { ...db.records, 'stock.valuation.layer': layers.map((l) => ({ ...l, picking_line: 7 })) } };
  assert.deepEqual(rowsOf(db, p.id).filter((r) => r.picking_id === rec.id).map((r) => r.value), [18, 6]);
});

test('Moves Analysis reads the lot of a tracked line that keeps only its name, and finds the move by that lot', () => {
  const { db, p, rec } = fifoReceipt();
  const lines = read(db, 'stock.picking', rec.id).move_ids;
  assert.ok(lines.every((l) => l.lot_id == null && l.lot_name), 'the validated lines keep lot names only');
  const lotId = (name) => search(db, 'stock.lot').find((l) => l.product_id === p.id && l.name === name).id;
  const rows = rowsOf(db, p.id).filter((r) => r.picking_id === rec.id);
  assert.deepEqual(rows.map((r) => r.lot_id), [lotId('LC-A'), lotId('LC-B')]);
  assert.deepEqual(rows.filter((r) => matches(db, MODEL, r, ['LC-B'])).map((r) => r.lot_id), [lotId('LC-B')]);
  // A lot of the same name in another company is not this one.
  const other = { ...db, records: { ...db.records, 'stock.lot': db.records['stock.lot'].map((l) => (l.id === lotId('LC-B') ? { ...l, company_id: 99 } : l)) } };
  assert.equal(rowsOf(other, p.id).find((r) => r.picking_id === rec.id && r.product_qty === 1).lot_id, null);
});

test('Moves Analysis reads each line of a large transfer a few times, not once per line of the same product', () => {
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Bulk Widget' });
  db = p.db;
  let reads = 0;
  const line = () => Object.defineProperty({ product_id: p.id, qty: 1 }, 'quantity', { enumerable: true, get: () => { reads += 1; return 1; } });
  const picking = { id: 100000, name: 'BULK/1', company_id: 1, picking_type: 'incoming', picking_type_id: w.in_type_id, state: 'done', date_done: '2026-12-10',
    location_dest_id: w.lot_stock_id, move_ids: Array.from({ length: 3000 }, line) };
  // A layer from before lines were named, shared out over all of them.
  const layers = [{ id: 900000, picking_id: picking.id, product_id: p.id, company_id: 1, value: 3000, quantity: 3000, remaining_qty: 3000, remaining_value: 3000 }];
  db = { ...db, records: { ...db.records, 'stock.picking': [picking], 'stock.valuation.layer': layers } };
  const rows = movesAnalysisLines(db);
  assert.equal(rows.length, 3000);
  assert.equal(rows.reduce((s, r) => s + r.value, 0), 3000);
  assert.ok(rows.every((r) => r.value === 1 && r.remaining_qty === 1));
  assert.ok(reads <= 3000 * 20, `${reads} reads of the done quantity for 3000 lines (the per-line search read it millions of times)`);
});

test('Moves Analysis default pivot over many moves sums each month and operation type like the rows it holds', () => {
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Bulk Widget' });
  db = p.db;
  // Many historical moves over twelve months and three operation types.
  const kinds = [['incoming', 'in_type_id'], ['outgoing', 'out_type_id'], ['internal', 'int_type_id']];
  const pickings = Array.from({ length: 36 }, (_, i) => ({
    id: 100000 + i, name: `BULK/${i}`, company_id: 1, picking_type: kinds[i % 3][0], picking_type_id: w[kinds[i % 3][1]], state: 'done',
    date_done: `2026-${String(1 + (i % 12)).padStart(2, '0')}-10`, location_id: w.lot_stock_id, location_dest_id: w.lot_stock_id,
    move_ids: Array.from({ length: 300 + i }, () => ({ product_id: p.id, qty: 1 + (i % 3), quantity: 1 })),
  }));
  db = { ...db, records: { ...db.records, 'stock.picking': pickings, 'stock.valuation.layer': [] } };
  const records = applyFilters(MODEL, search(db, MODEL), ['done'], db);
  assert.equal(records.length, pickings.reduce((s, pk) => s + pk.move_ids.length, 0));
  const started = performance.now();
  const html = renderToStaticMarkup(createElement(Pivot, { db, model: MODEL, records, groupBy: [] }));
  const rendered = performance.now() - started;
  // Every cell holds the demand of its month and operation type, in the pivot's own number format.
  const cells = [...html.matchAll(/<tr><th scope="row">([^<]*)<\/th>((?:<td[^>]*>[^<]*<\/td>)+)<td class="num"><b>/g)]
    .map(([, month, tds]) => [month, [...tds.matchAll(/>([^<]*)<\/td>/g)].map((m) => m[1])]);
  assert.equal(cells.length, 12);
  const columns = groupRecords(db, MODEL, records, 'picking_type_id');
  const months = groupRecords(db, MODEL, records, 'date_month');
  const expected = months.map((m) => [m.label, columns.map((c) => records
    .filter((r) => r.date_month.slice(0, 7) === String(m.key) && r.picking_type_id === c.key)
    .reduce((sum, r) => sum + r.product_qty, 0))]);
  assert.deepEqual(cells.map(([month, tds]) => [month, tds.map((t) => Number(t.replace(/,/g, '')))]), expected);
  assert.ok(rendered < 3000, `pivot rendered in ${rendered} ms`);
});

test('Moves Analysis rows belong to their company and the ORM shows the active one only', () => {
  let { db, w } = cleanDb();
  const co2 = createCompany(db, { name: 'Moves Two' });
  db = co2.db;
  setActiveCompany(co2.id);
  try { db = ensureMainWarehouse(db, co2.id); } finally { setActiveCompany(null); }
  const p = product(db, { name: 'Two Company Widget' });
  db = p.db;
  db = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 10 }]).db;
  db = transfer(db, wh(db, co2.id), 'incoming', [{ product_id: p.id, qty: 25 }], { company: co2.id }).db;
  const qty = (company) => {
    setActiveCompany(company);
    try { return search(db, MODEL).filter((r) => r.product_id === p.id).map((r) => r.product_qty); } finally { setActiveCompany(null); }
  };
  assert.deepEqual(qty(1), [10]);
  assert.deepEqual(qty(co2.id), [25]);
});

test('Moves Analysis menu, views and Odoo default pivot and graph layout', () => {
  const inventory = apps.find((a) => a.id === 'inventory');
  const leaf = findLeaf(inventory, 'moves-analysis');
  assert.deepEqual(leaf, { key: 'moves-analysis', label: 'Moves Analysis', model: MODEL, view: 'pivot' });
  const reporting = inventory.menus.find((m) => m.label === 'Reporting').children.map((m) => m.key);
  assert.equal(reporting.indexOf('moves-analysis'), reporting.indexOf('moves-history') + 1);
  const def = models[MODEL];
  assert.deepEqual(def.views, ['pivot', 'graph', 'list']);
  assert.deepEqual(def.pivot, { row: 'date_month', col: 'picking_type_id', measure: 'product_qty' });
  assert.deepEqual(def.graph, { groupBy: 'product_id', measure: 'product_qty' });
  for (const g of def.groupBys) assert.ok(def.fields[g], `${g} is a field`);
  for (const f of def.list) assert.ok(def.fields[f], `${f} is a field`);
  for (const f of ['product_qty', 'quantity_product_uom', 'value', 'remaining_qty', 'remaining_value']) assert.ok(def.fields[f].readonly);
});

test('Moves Analysis pivot renders operation types across and months down', () => {
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Pivot Widget' });
  db = p.db;
  db = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 8 }], { date: '2026-11-15' }).db;
  db = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 3 }], { date: '2026-12-03' }).db;
  const records = applyFilters(MODEL, search(db, MODEL), ['done'], db);
  const html = renderToStaticMarkup(createElement(Pivot, { db, model: MODEL, records, groupBy: [] }));
  const types = [w.in_type_id, w.out_type_id].map((id) => read(db, 'stock.picking.type', id).display_name ?? read(db, 'stock.picking.type', id).name);
  for (const name of types) assert.ok(html.includes(name.replace(/&/g, '&amp;')), `${name} column`);
  assert.match(html, /November 2026/);
  assert.match(html, /December 2026/);
  assert.match(html, />11</, 'the grand total adds the demand of both moves');
});

test('Moves Analysis labels are translated to Arabic', async () => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => (k === 'mizan-lang' ? 'ar' : null), setItem() {} };
  try {
    const { t } = await import(`./i18n.js?moves-analysis-ar=${Date.now()}`);
    const def = models[MODEL];
    const labels = [def.label, ...Object.values(def.fields).flatMap((f) => [f.label, f.help].filter(Boolean)), ...def.filters.flat().map((f) => f.label), ...Object.values(def.fields).flatMap((f) => (f.options ?? []).map(([, l]) => l))];
    for (const label of new Set(labels)) assert.match(t(label), /[؀-ۿ]/, label);
  } finally {
    globalThis.localStorage = previous;
  }
});

test('Moves Analysis opens from its menu on the pivot, and the graph and list render the done moves', async () => {
  const { setupDom } = await import('./test-support/dom.js');
  let { db, w } = cleanDb();
  const p = product(db, { name: 'Screen Widget' });
  db = p.db;
  db = transfer(db, w, 'incoming', [{ product_id: p.id, qty: 9 }], { date: '2026-12-04' }).db;
  db = transfer(db, w, 'outgoing', [{ product_id: p.id, qty: 5 }], { date: '2026-12-20', state: 'draft', validate: false }).db;

  const prevStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); }, removeItem: (k) => { mem.delete(k); }, clear: () => mem.clear() };
  setupDom();
  const origCreate = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const el = origCreate(tag);
    el.insertBefore = (child, before) => {
      const idx = before ? el.childNodes.indexOf(before) : -1;
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      child.parentNode = el;
      if (child.tagName === 'OPTION') el.options.push(child);
      return el;
    };
    return el;
  };
  globalThis.document.createElementNS = (_, tag) => globalThis.document.createElement(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { ActionView } = await import('./views/ActionView.jsx');
  await initStore();
  await commit(db);
  const leaf = findLeaf(apps.find((a) => a.id === 'inventory'), 'moves-analysis');
  const host = globalThis.document.createElement('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  const show = async (query) => {
    await React.act(async () => { root.render(React.createElement(ActionView, { leaf, base: '#/inventory/moves-analysis', params: new URLSearchParams(query) })); });
    return host.textContent;
  };
  try {
    const pivot = await show('');
    assert.match(pivot, /Moves Analysis/);
    assert.match(pivot, /December 2026/);
    // Only the done receipt counts under the default Done filter: its 9, not the open delivery's 5.
    assert.match(pivot, /Total9/);
    assert.doesNotMatch(pivot, /Total14/);
    const graph = await show('view=graph');
    assert.match(graph, /Screen Widget/);
    const list = await show('view=list');
    assert.match(list, /Screen Widget/);
  } finally {
    await React.act(async () => root.unmount());
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});
