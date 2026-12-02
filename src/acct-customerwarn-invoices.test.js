import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';

test('account.move form.warning customer and immediate parent warnings on out_invoice', () => {
  let db = seed();
  db = { ...db, settings: { ...db.settings, group_warning_sale: true } };

  const parent = create(db, 'res.partner', {
    name: 'Parent Co',
    sale_warn_msg: 'Parent warning text',
  });
  db = parent.db;

  const child = create(db, 'res.partner', {
    name: 'Child Contact',
    parent_id: parent.id,
    sale_warn_msg: 'Child warning text',
  });
  db = child.db;

  const baseInvoice = {
    move_type: 'out_invoice',
    state: 'draft',
    company_id: 1,
    invoice_line_ids: [],
    partner_id: child.id,
  };

  const draftWarn = models['account.move'].form.warning(baseInvoice, db);
  assert.match(draftWarn, /Child Contact - Child warning text/);
  assert.match(draftWarn, /Parent Co - Parent warning text/);

  const postedWarn = models['account.move'].form.warning(
    { ...baseInvoice, state: 'posted' },
    db,
  );
  assert.match(postedWarn, /Child Contact - Child warning text/);
  assert.match(postedWarn, /Parent Co - Parent warning text/);

  const refundWarn = models['account.move'].form.warning(
    { ...baseInvoice, move_type: 'out_refund' },
    db,
  );
  assert.equal(refundWarn, '');

  const dbOff = { ...db, settings: { ...db.settings, group_warning_sale: false } };
  assert.equal(models['account.move'].form.warning(baseInvoice, dbOff), '');
});
