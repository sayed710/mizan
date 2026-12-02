import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { models } from './models/index.js';

test('product warning Odoo template behavior', () => {
  const db = seed();
  db.records.product.push(
    {
      id: 900001,
      name: 'Template Blue',
      company_id: 1,
      sale_line_warn_msg: 'Service note',
    },
    {
      id: 900002,
      name: 'Variant Blue',
      variant_of: 900001,
      company_id: 1,
    },
    {
      id: 900003,
      name: 'Foreign Product',
      company_id: 2,
      sale_line_warn_msg: 'Foreign note',
    },
  );

  const lines = [
    { display_type: 'line_section', name: 'Section 1' },
    { product_id: 900002 },
    { product_id: 900002 },
    { product_id: 900003 },
  ];

  db.settings = { ...db.settings, group_warning_sale: true };

  const saleWarnings = models['sale.order'].form.warnings(
    { company_id: 1, order_line: lines },
    db,
  );
  assert.deepEqual(
    saleWarnings.map((w) => w.message),
    ['Variant Blue - Service note'],
  );

  const moveWarning = models['account.move'].form.warning(
    { move_type: 'out_invoice', state: 'posted', company_id: 1, invoice_line_ids: lines },
    db,
  );
  assert.equal(moveWarning, 'Variant Blue - Service note');

  const hideWarnMsg = models.product.fields.sale_line_warn_msg.hideWhen;
  assert.equal(hideWarnMsg({ id: 900001 }, db), false);
  assert.equal(hideWarnMsg({ id: 900002, variant_of: 900001 }, db), true);

  db.settings = { ...db.settings, group_warning_sale: false };
  assert.equal(hideWarnMsg({ id: 900001 }, db), true);

  const saleWarningsOff = models['sale.order'].form.warnings(
    { company_id: 1, order_line: lines },
    db,
  );
  assert.deepEqual(saleWarningsOff, []);

  const moveWarningOff = models['account.move'].form.warning(
    { move_type: 'out_invoice', state: 'posted', company_id: 1, invoice_line_ids: lines },
    db,
  );
  assert.equal(moveWarningOff, '');
});
