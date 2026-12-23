import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, unlink } from './orm.js';
import { models, modelsForApps, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';

// A user with only the Sales app, with the write options server/index.js gives such a user.
const clerk = { author: 'clerk', isAdmin: false, apps: ['sales'], allowed: writableModelsForApps(['sales']), readOnly: readOnlyForApps(['sales']), readable: modelsForApps(['sales']) };
const sync = (db, next, options = clerk) => applyDiff(db, diffDb(db, next), options);
/** A change written straight into the records, as a modified client sends it. */
const forge = (db, model, id, patch) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...(typeof patch === 'function' ? patch(r) : patch) } : r)) } });
const press = (db, id, label, values) => models['sale.order'].form.buttons.find((b) => b.label === label).run(db, read(db, 'sale.order', id), values).db;
const order = (db) => create(db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 2, price_unit: 100, tax: 0 }] });
const confirmedOrder = (db = seed()) => {
  const made = order(db);
  return { db: press(made.db, made.id, 'Confirm'), id: made.id };
};

test('W5: a client cannot reopen, confirm or cancel an order by writing its state', () => {
  const sold = confirmedOrder();
  for (const state of ['draft', 'sent']) {
    assert.throws(() => sync(sold.db, forge(sold.db, 'sale.order', sold.id, { state })), /status change is not allowed/);
  }
  const quoted = order(seed());
  assert.throws(() => sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, { state: 'sale' })), /no delivery/);
  // One delivery for part of the goods is not a confirmation either.
  const short = create(quoted.db, 'stock.picking', { picking_type: 'outgoing', sale_id: quoted.id, state: 'ready', move_ids: [{ product_id: 7, qty: 1 }] });
  assert.throws(() => applyDiff(quoted.db, diffDb(quoted.db, forge(short.db, 'sale.order', quoted.id, { state: 'sale' })), { author: 'boss', isAdmin: true }), /no delivery/);
  // A quotation may be sent, returned to draft and cancelled, and a confirmation with its delivery syncs.
  const sent = sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, { state: 'sent' }));
  assert.equal(read(sync(sent, forge(sent, 'sale.order', quoted.id, { state: 'draft' })), 'sale.order', quoted.id).state, 'draft');
  const saved = applyDiff(quoted.db, diffDb(quoted.db, press(quoted.db, quoted.id, 'Confirm')), { author: 'boss', isAdmin: true });
  assert.equal(read(saved, 'sale.order', quoted.id).state, 'sale');
  assert.equal(search(saved, 'stock.picking').filter((p) => p.sale_id === quoted.id).length, 1);
});

test('W11: only draft or cancelled orders are deleted', () => {
  const sold = confirmedOrder();
  assert.throws(() => unlink(sold.db, 'sale.order', [sold.id]), /first cancel it/);
  const gone = { ...sold.db, records: { ...sold.db.records, 'sale.order': sold.db.records['sale.order'].filter((o) => o.id !== sold.id), 'stock.picking': sold.db.records['stock.picking'].filter((p) => p.sale_id !== sold.id) } };
  assert.throws(() => sync(sold.db, gone, { author: 'boss', isAdmin: true }), /first cancel it/);
  const quoted = order(seed());
  assert.ok(!read(sync(quoted.db, unlink(quoted.db, 'sale.order', [quoted.id])), 'sale.order', quoted.id));
});
