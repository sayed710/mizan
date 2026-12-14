// Accrual entries created in an Arabic session store their texts in Arabic, as Odoo 20 builds them with `_()` in the
// creating user's language (and as deferred.js stores its labels). The language is read once when i18n.js loads, so
// this file sets it before importing anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: (k) => (k === 'mizan-lang' ? 'ar' : null), setItem() {} };
const { create, read, search, write } = await import('./orm.js');
const { addDays, today } = await import('./models/common.js');
const { models } = await import('./models/index.js');
const { seed } = await import('./seed.js');
const { applyDiff, diffDb } = await import('./sync.js');
const { createAccrualEntry } = await import('./models/purchase-accrual.js');

const sync = (base, next) => applyDiff(base, diffDb(base, next), { isAdmin: false, author: 'Clerk' });
const run = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id)).db;

test('an accrual entry and its reversal created in Arabic store Arabic labels, references and chatter note', () => {
  let db = seed();
  const btr = create(db, 'account.account', { code: '211500', name: 'Bills to Receive', account_type: 'liability_current' });
  db = write(btr.db, 'res.company', 1, { account_bills_to_receive_id: btr.id });
  const product = create(db, 'product', { name: 'Consulting', type: 'service', cost: 100, purchase_method: 'purchase', property_account_expense_id: 25 });
  db = product.db;
  const po = create(db, 'purchase.order', { partner_id: 2, order_line: [{ product_id: product.id, qty: 2, price_unit: 50, tax: 0 }] });
  db = sync(db, run(po.db, 'purchase.order', po.id, 'Confirm Order'));
  const current = read(db, 'purchase.order', po.id);
  db = sync(db, write(db, 'purchase.order', po.id, { order_line: current.order_line.map((l) => ({ ...l, qty_delivered: 2 })) }));

  const out = createAccrualEntry(db, [po.id], { date: today(), reversal_date: addDays(today(), 1) });
  db = sync(db, out.db);
  const entry = read(db, 'account.move', out.id);
  const name = read(db, 'purchase.order', po.id).name;
  assert.equal(entry.ref, `قيد فواتير قيد الاستلام في ${today()}`);
  const [expense, counterpart] = entry.line_ids;
  assert.match(expense.name, new RegExp(`^${name} - Consulting؛ المفوتر 0\\.0 \\S+، المستلم 2\\.0 \\S+ بسعر .*50\\.00.* للوحدة$`));
  assert.equal(counterpart.name, 'الإجمالي المستحق');
  const reversal = search(db, 'account.move').find((m) => m.reversed_entry_id === entry.id);
  assert.equal(reversal.ref, `عكس: ${entry.ref}`);
  const notes = db.messages.filter((m) => m.model === 'purchase.order' && m.res_id === po.id).map((m) => String(m.body));
  // The reversal waits for its date as a draft, so the note names it by its reference, as before.
  assert.ok(notes.includes(`أُنشئ قيد الاستحقاق في ${today()}: ${entry.name}. وقيده العكسي: ${reversal.ref}.`), notes.join('\n'));
});
