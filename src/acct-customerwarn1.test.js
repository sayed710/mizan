import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff } from './sync.js';

const warningsFor = (db, orderId) =>
  models['sale.order'].form.warnings(read(db, 'sale.order', orderId), db);

test('sale.order form.warnings gating, hierarchy, company scope, and credit callback', () => {
  let db = seed();
  db = { ...db, settings: { ...db.settings, group_warning_sale: true } };

  const company2 = create(db, 'res.company', {
    name: 'Company 2',
    currency_id: read(db, 'res.company', 1).currency_id,
  });
  db = company2.db;

  const grandparent = create(db, 'res.partner', {
    name: 'Grandparent',
    sale_warn_msg: 'Grandparent notice',
  });
  db = grandparent.db;

  const parent = create(db, 'res.partner', {
    name: 'Parent',
    parent_id: grandparent.id,
    sale_warn_msg: 'Same text',
  });
  db = parent.db;

  const child = create(db, 'res.partner', {
    name: 'Child',
    parent_id: parent.id,
    company_id: 1,
    sale_warn_msg: 'Same text',
  });
  db = child.db;

  const foreignParent = create(db, 'res.partner', {
    name: 'Foreign Parent',
    company_id: company2.id,
    sale_warn_msg: 'Foreign notice',
  });
  db = foreignParent.db;

  const localChild = create(db, 'res.partner', {
    name: 'Local Child',
    parent_id: foreignParent.id,
    company_id: 1,
    sale_warn_msg: 'Local notice',
  });
  db = localChild.db;

  const invoicePartner = create(db, 'res.partner', {
    name: 'Invoice Addr',
    sale_warn_msg: 'Invoice notice',
  });
  db = invoicePartner.db;

  const order1 = create(db, 'sale.order', {
    partner_id: child.id,
    partner_invoice_id: invoicePartner.id,
    company_id: 1,
  });
  db = order1.db;

  // Distinct names with same text remain; grandparent and separate invoice address ignored.
  assert.deepEqual(warningsFor(db, order1.id), [
    { key: `sale_warn_${child.id}`, level: 'warning', message: 'Child - Same text' },
    { key: `sale_warn_${parent.id}`, level: 'warning', message: 'Parent - Same text' },
  ]);

  // Foreign company parent excluded.
  const order2 = create(db, 'sale.order', { partner_id: localChild.id, company_id: 1 });
  db = order2.db;
  assert.deepEqual(warningsFor(db, order2.id), [
    { key: `sale_warn_${localChild.id}`, level: 'warning', message: 'Local Child - Local notice' },
  ]);

  // Disabled or undefined setting suppresses all customer warnings.
  assert.deepEqual(
    warningsFor({ ...db, settings: { ...db.settings, group_warning_sale: false } }, order1.id),
    []
  );
  const { group_warning_sale: _, ...withoutSetting } = db.settings;
  assert.deepEqual(warningsFor({ ...db, settings: withoutSetting }, order1.id), []);

  // Shared-looking parent that is company 2's partner_id must not show on company-1 order.
  const syntheticDb = {
    settings: { group_warning_sale: true, current_company_id: 1 },
    records: {
      'res.company': [
        { id: 1, partner_id: 10 },
        { id: 2, partner_id: 20 },
      ],
      'res.partner': [
        { id: 20, name: 'Company 2 Partner', sale_warn_msg: 'Foreign company partner notice' },
        { id: 21, name: 'Local Contact', parent_id: 20, company_id: 1, sale_warn_msg: 'Local notice' },
      ],
      'sale.order': [
        { id: 30, partner_id: 21, company_id: 1 },
      ],
    },
  };
  assert.deepEqual(warningsFor(syntheticDb, 30), [
    { key: 'sale_warn_21', level: 'warning', message: 'Local Contact - Local notice' },
  ]);

  // Existing credit warning callback remains.
  assert.equal(typeof models['sale.order'].form.warning, 'function');
});

test('group_warning_sale permission and type handling in applyDiff', () => {
  const base = seed();
  const admin = { isAdmin: true };
  const user = { isAdmin: false };

  const enabled = applyDiff(base, { settings: { group_warning_sale: true } }, admin);
  assert.equal(enabled.settings.group_warning_sale, true);

  const disabled = applyDiff(enabled, { settings: { group_warning_sale: false } }, admin);
  assert.equal(disabled.settings.group_warning_sale, false);

  const nonAdmin = applyDiff(disabled, { settings: { group_warning_sale: true } }, user);
  assert.equal(nonAdmin.settings.group_warning_sale, false);

  const nonBoolean = applyDiff(disabled, { settings: { group_warning_sale: 'yes' } }, admin);
  assert.equal(nonBoolean.settings.group_warning_sale, false);
});
