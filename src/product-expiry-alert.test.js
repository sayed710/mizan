import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { addDays, today } from './models/common.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { applyInventoryFeatureSettings } from './models/inventory-features.js';
import { alertDateExceeded } from './models/lot-expiry.js';
import { runScheduledJobs } from './models/scheduler.js';
import { setActor } from './models/actor.js';
import { readFileSync } from 'node:fs';

mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T12:00:00') });

const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate')
  .run(db, read(db, 'stock.picking', id), undefined, { confirmExpired: true }).db;
const wh = (db) => search(db, 'stock.warehouse').find((w) => (w.company_id ?? 1) === 1);
const alerts = (db, lotId) => search(db, 'mail.activity').filter((a) => a.res_model === 'stock.lot' && (lotId == null || a.res_id === lotId));
// Accounting's follow-up job writes res.partner fields the strict-fields check does not know yet on this base, so the
// scheduler runs here leave Accounting out; the inventory jobs do not depend on it.
const withoutAccounting = (db) => ({ ...db, settings: { ...db.settings, uninstalled: [...(db.settings?.uninstalled ?? []), 'accounting'] } });
const lotNamed = (db, name) => search(db, 'stock.lot').find((l) => l.name === name);

/** A lot-tracked product (alert 4 days before expiry) and lots received into stock: DUE (alert passed) and LATER (alert in 26 days). */
function stocked(productVals = {}) {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Yogurt', type: 'goods', tracking: 'lot', use_expiration_date: true, expiration_time: 10, removal_time: 0, alert_time: 4, cost: 2, qty_available: 0, ...productVals });
  db = p.db;
  for (const [name, exp] of [['DUE', addDays(today(), 1)], ['LATER', addDays(today(), 30)]]) {
    const lot = create(db, 'stock.lot', { name, product_id: p.id, expiration_date: exp });
    const rec = create(lot.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: p.id, qty: 5, lot_name: name }] });
    db = validate(rec.db, rec.id);
  }
  return { db, w, product: p.id, due: lotNamed(db, 'DUE'), later: lotNamed(db, 'LATER') };
}

test('a lot past its alert date with stock gets one Alert Date Reached activity for the product responsible, once', () => {
  const { db: base, product, due, later } = stocked();
  assert.equal(due.alert_date, addDays(today(), -3));
  assert.ok(search(base, 'stock.quant').some((q) => q.lot_id === due.id && q.quantity > 0), 'the receipt put the lot in stock');
  const db = write(base, 'product', product, { responsible_id: 2 });
  const next = alertDateExceeded(db, today());
  const [act, ...others] = alerts(next);
  assert.equal(others.length, 0, 'the lot whose alert date has not come gets nothing');
  assert.equal(act.res_id, due.id);
  assert.equal(act.res_name, 'DUE');
  assert.equal(act.activity_type, 'todo');
  assert.equal(read(next, 'mail.activity.type', act.activity_type_id)?.name ?? 'To-Do', 'To-Do');
  assert.equal(act.summary, 'Alert Date Reached');
  assert.equal(act.note, 'The alert date has been reached for this lot/serial number');
  assert.equal(act.date_deadline, today());
  assert.equal(act.user_id, 2);
  assert.equal(act.done, false);
  assert.equal(read(next, 'stock.lot', due.id).product_expiry_reminded, true);
  assert.ok(!read(next, 'stock.lot', later.id).product_expiry_reminded);
  // Later runs leave it alone, even once the alert date is moved (Odoo: no further activity on a reminded lot).
  assert.equal(alertDateExceeded(next, addDays(today(), 1)), next);
  const moved = write(next, 'stock.lot', due.id, { alert_date: addDays(today(), -1) });
  assert.equal(alerts(alertDateExceeded(moved, today())).length, 1);
  // The other lot gets its own activity on its alert day, not the day before.
  assert.equal(alerts(alertDateExceeded(next, addDays(later.alert_date, -1)), later.id).length, 0);
  assert.equal(alerts(alertDateExceeded(next, later.alert_date), later.id).length, 1);
});

test('without a responsible on the product the alert goes to the administrator', () => {
  const { db, due } = stocked();
  assert.equal(read(db, 'product', due.product_id).responsible_id ?? null, null);
  const next = alertDateExceeded(db, today());
  assert.equal(alerts(next, due.id)[0].user_id, 1);
  assert.equal(read(next, 'hr.employee', 1).name, 'Admin');
});

test('lots without stock in an internal location are not reminded until stock comes in', () => {
  const { db: base, w, product, due } = stocked();
  // Deliver all of DUE to the customer: nothing left internally.
  const out = create(base, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 4, state: 'ready', move_ids: [{ product_id: product, qty: 5, lot_id: due.id, lot_name: 'DUE' }] });
  const shipped = validate(out.db, out.id);
  assert.ok(!search(shipped, 'stock.quant').some((q) => q.lot_id === due.id && q.quantity > 0 && read(shipped, 'stock.location', q.location_id)?.usage === 'internal'));
  const none = alertDateExceeded(shipped, today());
  assert.equal(alerts(none).length, 0);
  assert.ok(!read(none, 'stock.lot', due.id).product_expiry_reminded, 'left for a later run');
  // A lot with no stock at all (never received) is skipped as well.
  const bare = create(none, 'stock.lot', { name: 'EMPTY', product_id: product, expiration_date: addDays(today(), -10) });
  assert.equal(alerts(alertDateExceeded(bare.db, today())).length, 0);
  // Once some of it is back in stock, the next run reminds it.
  const rec = create(bare.db, 'stock.picking', { picking_type_id: w.in_type_id, state: 'ready', move_ids: [{ product_id: product, qty: 1, lot_name: 'DUE' }] });
  const back = validate(rec.db, rec.id);
  const reminded = alertDateExceeded(back, today());
  assert.deepEqual(alerts(reminded).map((a) => a.res_id), [due.id]);
});

test('the alert job needs Expiration Dates and the Inventory app, and runs from the scheduler', () => {
  const { db, due } = stocked();
  const off = applyInventoryFeatureSettings(db, { module_product_expiry: false });
  assert.equal(alertDateExceeded(off, today()), off);
  const uninstalled = withoutAccounting({ ...db, settings: { ...db.settings, uninstalled: [...(db.settings?.uninstalled ?? []), 'inventory'] } });
  assert.equal(alerts(runScheduledJobs(uninstalled, today())).length, 0);
  const ran = runScheduledJobs(withoutAccounting(db), today());
  assert.deepEqual(alerts(ran).map((a) => a.res_id), [due.id]);
  assert.equal(read(ran, 'stock.lot', due.id).product_expiry_reminded, true);
  assert.equal(alerts(runScheduledJobs(ran, today())).length, 1, 'the next scheduler run adds nothing');
});

test('a lot that cannot be saved is reported and the other lots are still reminded', () => {
  const { db: base, product, due } = stocked();
  const other = create(base, 'stock.lot', { name: 'OTHER', product_id: product, expiration_date: addDays(today(), 2) });
  let db = create(other.db, 'stock.quant', { product_id: product, location_id: wh(other.db).lot_stock_id, lot_id: other.id, quantity: 3, company_id: 1 }).db;
  // A legacy DUE lot whose saved cost breaks the lot rules: writing it fails.
  db = { ...db, records: { ...db.records, 'stock.lot': db.records['stock.lot'].map((l) => (l.id === due.id ? { ...l, cost: -1 } : l)) } };
  const failures = [];
  const next = runScheduledJobs(withoutAccounting(db), today(), { onError: (job, e) => failures.push([job, e.message]) });
  assert.deepEqual(failures, [['remindLotAlert', 'Cost must be a nonnegative number']]);
  assert.deepEqual(alerts(next).map((a) => a.res_id), [other.id]);
  assert.ok(!read(next, 'stock.lot', due.id).product_expiry_reminded);
});

test('products get a Responsible, defaulting to the user who creates them', () => {
  const db = seed();
  const logistics = models.product.form.tabs.find((t) => t.label === 'Inventory').groups.find((g) => g.title === 'Logistics');
  assert.equal(logistics.fields[0], 'responsible_id');
  assert.ok(!models.product.form.groups.flat().includes('responsible_id'), 'shown once');
  assert.equal(models.product.fields.responsible_id.relation, 'hr.employee');
  assert.equal(models.product.fields.responsible_id.hideWhen({ type: 'combo' }), true);
  assert.equal(models.product.fields.responsible_id.hideWhen({ type: 'goods' }), false);
  const login = write(db, 'hr.employee', 2, { user_login: 'mona' });
  setActor({ login: 'mona', name: 'Mona' });
  try {
    const mine = create(login, 'product', { name: 'Milk', type: 'goods' });
    assert.equal(read(mine.db, 'product', mine.id).responsible_id, 2);
    const chosen = create(mine.db, 'product', { name: 'Cheese', type: 'goods', responsible_id: 3 });
    assert.equal(read(chosen.db, 'product', chosen.id).responsible_id, 3);
    const nobody = create(chosen.db, 'product', { name: 'Butter', type: 'goods', responsible_id: null });
    assert.equal(read(nobody.db, 'product', nobody.id).responsible_id, null);
  } finally {
    setActor(null);
  }
  const anonymous = create(db, 'product', { name: 'Eggs', type: 'goods' });
  assert.equal(read(anonymous.db, 'product', anonymous.id).responsible_id ?? null, null);
});

test('the new labels and messages have Arabic', () => {
  const source = readFileSync(new URL('./i18n.js', import.meta.url), 'utf8');
  for (const s of ['Expiry has been reminded', 'Alert Date Reached', 'The alert date has been reached for this lot/serial number',
    'This user will be responsible of the next activities related to logistic operations for this product.']) {
    assert.match(source, new RegExp(`'${s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}': '[^']*[\u0600-\u06FF]`), s);
  }
  assert.match(source, /Responsible: 'المسؤول'/);
});
