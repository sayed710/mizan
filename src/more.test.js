import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { deliver } from './models/valuation.js';

const runButton = (db, model, id, label) => models[model].form.buttons.find((b) => b.label === label).run(db, read(db, model, id));

test('producing a manufacturing order consumes components and adds the finished product', () => {
  const db = seed();
  const before = { desk: read(db, 'product', 2).qty_available, top: read(db, 'product', 7).qty_available };
  const after = runButton(db, 'mrp.production', 1, 'Produce').db;
  assert.equal(read(after, 'mrp.production', 1).state, 'done');
  assert.equal(read(after, 'product', 2).qty_available, before.desk + 5);
  assert.equal(read(after, 'product', 7).qty_available, before.top - 5);
});

test('producing without enough components consumes them anyway and leaves them negative', () => {
  const base = seed();
  const db = deliver(base, 8, read(base, 'product', 8).qty_available - 1, { reference: 'Down to one' }).db;
  const after = runButton(db, 'mrp.production', 1, 'Produce').db;
  assert.equal(read(after, 'mrp.production', 1).state, 'done');
  assert.equal(read(after, 'product', 8).qty_available, -4);
});

test('subscription invoicing creates an invoice and advances the next date', () => {
  const db = seed();
  const sub = read(db, 'sale.subscription', 1);
  const res = runButton(db, 'sale.subscription', 1, 'Generate Invoice');
  const inv = search(res.db, 'account.move').find((m) => m.invoice_origin === sub.name);
  assert.ok(inv);
  assert.equal(inv.amount_untaxed, 99);
  assert.ok(read(res.db, 'sale.subscription', 1).next_invoice_date > sub.next_invoice_date);
  assert.equal(read(db, 'sale.subscription', 2).recurring_monthly, 82.5);
});

test('time off duration counts working days inclusively', () => {
  const employee = create(seed(), 'hr.employee', { name: 'Time off test employee', resource_calendar_id: 1 });
  const db = employee.db;
  const weekdays = create(db, 'hr.leave', { name: 'Weekdays', employee_id: employee.id, leave_type: 'sick', date_from: '2026-11-02', date_to: '2026-11-05' });
  assert.equal(read(weekdays.db, 'hr.leave', weekdays.id).number_of_days, 4);
  const weekend = create(db, 'hr.leave', { name: 'Weekend', employee_id: employee.id, leave_type: 'sick', date_from: '2026-11-05', date_to: '2026-11-09' });
  assert.equal(read(weekend.db, 'hr.leave', weekend.id).number_of_days, 3);
});
