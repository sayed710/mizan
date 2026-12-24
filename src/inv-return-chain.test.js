// Returning a return (Odoo 20 `_create_return` on a done return): limited by what that return moved, valued and booked
// on its chain's side (the customer's or the vendor's), and taking the order quantities the way the goods go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { returnableQty } from './models/picking.js';
import { receive } from './models/valuation.js';
import { creditNote, postMove } from './models/accounting.js';
import { correctDoneQuantities } from './models/picking-correct-done.js';
import { fromCustomer, returnDepth, reversesFlow, toCustomer } from './models/return-chain.js';

const ADMIN = { isAdmin: true, login: 'admin', author: 'Admin' };
const CLERK = { isAdmin: false, login: 'clerk', author: 'Clerk' };
const press = (db, model, id, label, ...rest) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id), ...rest);
const run = (db, model, id, label, ...rest) => press(db, model, id, label, ...rest).db;
const shown = (db, id) => models['stock.picking'].form.buttons.filter((b) => !b.when || b.when(read(db, 'stock.picking', id), db)).map((b) => b.label);
const layers = (db, id) => search(db, 'stock.valuation.layer').filter((l) => l.picking_id === id).map((l) => [l.kind, l.quantity, l.value]);
const entry = (db, id) => {
  const layer = search(db, 'stock.valuation.layer').find((l) => l.picking_id === id);
  return read(db, 'account.move', layer.move_id).line_ids.filter((l) => l.debit || l.credit).map((l) => [l.account_id, l.debit || 0, l.credit || 0]);
};
const delivered = (db, model, id) => read(db, model, id).order_line[0].qty_delivered;
const left = (db, id) => returnableQty(db, read(db, 'stock.picking', id)).get(read(db, 'stock.picking', id).move_ids[0].product_id) ?? 0;

/** Open a return of `id` from its Return button, fill `qty` and mark it to do. */
function returnOf(db, id, qty) {
  const out = press(db, 'stock.picking', id, 'Return');
  const ret = Number(out.go.split('/').at(-1));
  const filled = write(out.db, 'stock.picking', ret, { move_ids: read(out.db, 'stock.picking', ret).move_ids.map((l) => ({ ...l, qty })) });
  return { id: ret, db: run(filled, 'stock.picking', ret, 'Mark as Todo') };
}

function customerChain() {
  let start = write(seed(), 'res.company', 1, { anglo_saxon_accounting: true });
  const product = create(start, 'product', { name: 'Chain item', type: 'goods', cost: 10, cost_method: 'fifo', valuation: 'real_time', qty_available: 0 });
  start = receive(product.db, product.id, 4, 10);
  start = receive(start, product.id, 4, 20);
  const so = create(start, 'sale.order', { partner_id: 1, order_line: [{ product_id: product.id, qty: 4, price_unit: 50, tax: 0 }] });
  const db = run(so.db, 'sale.order', so.id, 'Confirm');
  const delivery = search(db, 'stock.picking').find((p) => p.sale_id === so.id).id;
  return { start, db, product: product.id, so: so.id, delivery };
}

test('a done customer return is returned within what it moved: it ships again, at the stock cost, back on the order', () => {
  const f = customerChain();
  let db = run(f.db, 'stock.picking', f.delivery, 'Validate');
  assert.deepEqual(layers(db, f.delivery), [['out', -4, -40]]);
  let base = db = applyDiff(f.start, diffDb(f.start, db), ADMIN);

  const ret = returnOf(db, f.delivery, 3);
  db = run(ret.db, 'stock.picking', ret.id, 'Validate');
  assert.deepEqual(layers(db, ret.id), [['in', 3, 30]], 'the customer return comes back at the delivery cost');
  assert.equal(delivered(db, 'sale.order', f.so), 1);
  base = db = applyDiff(base, diffDb(base, db), CLERK);

  assert.ok(shown(db, ret.id).includes('Return'), 'a done return offers Return');
  const again = returnOf(db, ret.id, 3);
  const rr = read(again.db, 'stock.picking', again.id);
  assert.deepEqual([rr.picking_type, rr.return_of, rr.sale_id, rr.origin], ['outgoing', ret.id, f.so, `Return of ${read(db, 'stock.picking', ret.id).name}`]);
  assert.deepEqual([returnDepth(again.db, rr), reversesFlow(again.db, rr), toCustomer(again.db, rr), fromCustomer(again.db, rr)], [2, false, true, false]);
  db = again.db;

  // The over-return guard follows the chain: this return may take back only what the customer return brought in.
  const over = write(db, 'stock.picking', again.id, { move_ids: rr.move_ids.map((l) => ({ ...l, qty: 4, quantity: 4 })) });
  assert.throws(() => run(over, 'stock.picking', again.id, 'Validate'), /more than .* has left to return \(3\)/);

  db = run(db, 'stock.picking', again.id, 'Validate');
  // Out moves are valued by the costing method (Odoo 20): FIFO takes the older 20 layer before the returned units.
  assert.deepEqual(layers(db, again.id), [['out', -3, -60]]);
  assert.equal(delivered(db, 'sale.order', f.so), 4, 'shipping the returned goods again delivers them again');
  assert.deepEqual([f.delivery, ret.id, again.id].map((id) => shown(db, id).includes('Print Return Slip')), [true, false, true], 'the goods shipped again can come back too');
  assert.equal(read(db, 'product', f.product).qty_available, 4);
  const output = read(db, 'res.company', 1).account_stock_output_id;
  const stock = entry(db, f.delivery).find(([, , credit]) => credit)[0];
  assert.deepEqual(entry(db, again.id), [[stock, 0, 60], [output, 60, 0]], 'booked to the delivered interim like a delivery');
  // Each transfer of the chain keeps its own returnable quantity.
  assert.deepEqual([left(db, f.delivery), left(db, ret.id), left(db, again.id)], [1, 0, 3]);

  const synced = applyDiff(base, diffDb(base, db), CLERK);
  assert.deepEqual(layers(synced, again.id), [['out', -3, -60]]);
  assert.equal(delivered(synced, 'sale.order', f.so), 4);
  const forged = { ...db, records: { ...db.records, 'stock.valuation.layer': db.records['stock.valuation.layer'].map((l) => (l.picking_id === again.id ? { ...l, value: -30, unit_cost: 10 } : l)) } };
  assert.throws(() => applyDiff(base, diffDb(base, forged), CLERK), /does not match the server computation/);

  // A return of that shipment is a customer return again, valued at what that shipment cost.
  const third = returnOf(synced, again.id, 2);
  db = run(third.db, 'stock.picking', third.id, 'Validate');
  assert.deepEqual(layers(db, third.id), [['in', 2, 40]]);
  assert.equal(delivered(db, 'sale.order', f.so), 2);
  assert.ok(fromCustomer(db, read(db, 'stock.picking', third.id)));
});

test('anglo-saxon COGS: the returned and shipped-again units are invoiced at what the new shipment cost', () => {
  const f = customerChain();
  let db = run(f.db, 'stock.picking', f.delivery, 'Validate');
  db = run(db, 'sale.order', f.so, 'Create Invoice');
  const invoice = search(db, 'account.move').find((m) => m.sale_id === f.so && m.move_type === 'out_invoice');
  db = postMove(db, invoice.id);
  const cogs = (id) => read(db, 'account.move', id).line_ids.find((l) => l.cogs_role === 'expense');
  assert.equal(cogs(invoice.id).debit, 40);
  const ret = returnOf(db, f.delivery, 4);
  db = run(ret.db, 'stock.picking', ret.id, 'Validate');
  const note = creditNote(db, read(db, 'account.move', invoice.id));
  db = postMove(note.db, note.id);
  assert.equal(cogs(note.id).credit, 40);
  const base = db;

  const again = returnOf(db, ret.id, 4);
  db = run(again.db, 'stock.picking', again.id, 'Validate');
  assert.deepEqual(layers(db, again.id), [['out', -4, -80]]);
  db = run(db, 'sale.order', f.so, 'Create Invoice');
  const second = search(db, 'account.move').filter((m) => m.sale_id === f.so && m.move_type === 'out_invoice').at(-1);
  assert.notEqual(second.id, invoice.id);
  // Posted by the same user the diff is synced as: the invoice carries the order's salesperson, who signs it.
  db = postMove(db, second.id, ADMIN);
  assert.equal(cogs(second.id).debit, 80);
  const output = read(db, 'res.company', 1).account_stock_output_id;
  const net = [f.delivery, ret.id, again.id].map((id) => search(db, 'stock.valuation.layer').find((l) => l.picking_id === id).move_id)
    .concat([invoice.id, note.id, second.id])
    .flatMap((id) => read(db, 'account.move', id).line_ids).filter((l) => l.account_id === output)
    .reduce((sum, l) => sum + (Number(l.debit) || 0) - (Number(l.credit) || 0), 0);
  assert.equal(Math.round(net * 100) / 100, 0, 'the delivered interim clears across the chain');
  assert.equal(read(applyDiff(base, diffDb(base, db), ADMIN), 'account.move', second.id).state, 'posted');
});

test('a vendor return is returned within what it sent back: received again at its cost, on the input side and the purchase', () => {
  const start = seed();
  const product = 7;
  const po = create(start, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product, qty: 10, price_unit: 120, tax: 0 }] });
  let db = run(po.db, 'purchase.order', po.id, 'Confirm Order');
  const receipt = search(db, 'stock.picking').find((p) => p.purchase_id === po.id).id;
  db = run(db, 'stock.picking', receipt, 'Validate');
  assert.equal(delivered(db, 'purchase.order', po.id), 10);
  let base = db = applyDiff(start, diffDb(start, db), ADMIN);
  const stockBefore = read(db, 'product', product).qty_available;

  const back = returnOf(db, receipt, 4);
  db = run(back.db, 'stock.picking', back.id, 'Validate');
  const sent = layers(db, back.id);
  assert.equal(sent[0][1], -4);
  assert.equal(delivered(db, 'purchase.order', po.id), 6);
  base = db = applyDiff(base, diffDb(base, db), CLERK);

  const again = returnOf(db, back.id, 4);
  const rv = read(again.db, 'stock.picking', again.id);
  assert.deepEqual([rv.picking_type, rv.purchase_id, toCustomer(again.db, rv), fromCustomer(again.db, rv)], ['incoming', po.id, false, false]);
  const over = write(again.db, 'stock.picking', again.id, { move_ids: rv.move_ids.map((l) => ({ ...l, qty: 5, quantity: 5 })) });
  assert.throws(() => run(over, 'stock.picking', again.id, 'Validate'), /left to return \(4\)/);
  db = run(again.db, 'stock.picking', again.id, 'Validate');
  // An in move returning an out move takes that move's value (Odoo 20 `_get_value_from_returns`).
  assert.deepEqual(layers(db, again.id), [['in', 4, -sent[0][2]]]);
  assert.equal(delivered(db, 'purchase.order', po.id), 10, 'received again');
  // Arrival (Odoo `_compute_effective_date`): the last done transfer that did not go to the vendor.
  const days = { [receipt]: '2026-12-01', [back.id]: '2026-12-05', [again.id]: '2026-12-09' };
  const dated = (ids) => ({ ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].filter((p) => p.purchase_id !== po.id || ids.includes(p.id)).map((p) => (days[p.id] ? { ...p, date_done: days[p.id] } : p)) } });
  const arrival = (d) => models['purchase.order'].fields.effective_date.compute(read(d, 'purchase.order', po.id), d);
  assert.equal(arrival(dated([receipt, back.id])), '2026-12-01');
  assert.equal(arrival(dated([receipt, back.id, again.id])), '2026-12-09');
  assert.equal(read(db, 'product', product).qty_available, stockBefore);
  const [[stock, , credit], [input, debit]] = entry(db, back.id);
  assert.ok(credit > 0 && debit > 0);
  assert.deepEqual(entry(db, again.id), [[stock, -sent[0][2], 0], [input, 0, -sent[0][2]]], 'reverses the vendor return on the input account');
  const synced = applyDiff(base, diffDb(base, db), CLERK);
  assert.equal(delivered(synced, 'purchase.order', po.id), 10);
  assert.deepEqual(layers(synced, again.id), layers(db, again.id));
});

test('Return All on a return of a return offers what that return moved less its other returns; a corrected return keeps its returns', () => {
  const f = customerChain();
  let db = run(f.db, 'stock.picking', f.delivery, 'Validate');
  const ret = returnOf(db, f.delivery, 3);
  db = run(ret.db, 'stock.picking', ret.id, 'Validate');
  const first = returnOf(db, ret.id, 2);
  db = run(first.db, 'stock.picking', first.id, 'Validate');
  const out = press(db, 'stock.picking', ret.id, 'Return');
  const draft = Number(out.go.split('/').at(-1));
  db = run(out.db, 'stock.picking', draft, 'Return All');
  assert.deepEqual(read(db, 'stock.picking', draft).move_ids.map((l) => l.qty), [1]);
  assert.throws(() => correctDoneQuantities(db, read(db, 'stock.picking', ret.id), [1]), /Cannot go below the quantity already returned/);
  db = run(db, 'stock.picking', draft, 'Cancel');
  const corrected = correctDoneQuantities(db, read(db, 'stock.picking', ret.id), [2]);
  assert.equal(delivered(corrected, 'sale.order', f.so), 4, 'delivered 4, returned 2, shipped 2 again');
});
