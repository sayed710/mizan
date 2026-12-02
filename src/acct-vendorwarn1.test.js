import test from 'node:test';
import assert from 'node:assert/strict';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { applyDiff } from './sync.js';

function makeDb({ group_warning_purchase, current_company_id = 1, partners = [] } = {}) {
  const db = seed();
  db.settings = { ...db.settings, current_company_id };
  if (group_warning_purchase === undefined) {
    delete db.settings.group_warning_purchase;
  } else {
    db.settings.group_warning_purchase = group_warning_purchase;
  }
  db.records['res.partner'] = [
    ...(db.records['res.partner'] ?? []),
    ...partners,
  ];
  return db;
}

test('res.partner purchase_warn_msg field is in schema and hidden when disabled', () => {
  const field = models['res.partner'].fields.purchase_warn_msg;
  assert.ok(field, 'purchase_warn_msg field should exist on res.partner');
  assert.equal(field.type, 'text');
  assert.equal(typeof field.hideWhen, 'function');

  const dbMissing = makeDb({ group_warning_purchase: undefined });
  const dbFalse = makeDb({ group_warning_purchase: false });
  const dbTrue = makeDb({ group_warning_purchase: true });

  assert.equal(field.hideWhen({}, dbMissing), true);
  assert.equal(field.hideWhen({}, dbFalse), true);
  assert.equal(field.hideWhen({}, dbTrue), false);
});

test('purchase.order.form.warnings and account.move.form.warnings respect disabled/missing setting', () => {
  const poWarnings = models['purchase.order'].form.warnings;
  const moveWarnings = models['account.move'].form.warnings;

  const partner = { id: 9001, name: 'Acme Vendor', purchase_warn_msg: 'Check delivery', company_id: null };

  for (const setting of [undefined, false]) {
    const db = makeDb({ group_warning_purchase: setting, partners: [partner] });
    assert.deepEqual(poWarnings({ partner_id: 9001, company_id: 1 }, db), []);
    assert.deepEqual(moveWarnings({ move_type: 'in_invoice', partner_id: 9001, company_id: 1 }, db), []);
  }
});

test('purchase.order and account.move in_invoice return vendor and immediate-parent plain text warnings', () => {
  const poWarnings = models['purchase.order'].form.warnings;
  const moveWarnings = models['account.move'].form.warnings;

  const grandparent = { id: 9009, name: 'Grandparent Corp', purchase_warn_msg: 'Should not appear', company_id: null };
  const parent = { id: 9010, name: 'Parent Co', parent_id: 9009, purchase_warn_msg: 'Parent hold', company_id: null };
  const vendor = { id: 9011, name: 'Child Vendor', parent_id: 9010, purchase_warn_msg: 'Verify lot #', company_id: 1 };

  const db = makeDb({
    group_warning_purchase: true,
    partners: [grandparent, parent, vendor],
  });

  const expected = [
    { key: 'vendor-warning-9011', level: 'warning', message: 'Child Vendor: Verify lot #' },
    { key: 'vendor-warning-9010', level: 'warning', message: 'Parent Co: Parent hold' },
  ];

  assert.deepEqual(poWarnings({ partner_id: 9011, company_id: 1 }, db), expected);
  assert.deepEqual(moveWarnings({ move_type: 'in_invoice', partner_id: 9011, company_id: 1 }, db), expected);
});

test('account.move.form.warnings excludes refund and customer move types', () => {
  const moveWarnings = models['account.move'].form.warnings;
  const vendor = { id: 9020, name: 'Vendor X', purchase_warn_msg: 'Watch out', company_id: null };
  const db = makeDb({ group_warning_purchase: true, partners: [vendor] });

  for (const move_type of ['in_refund', 'out_invoice', 'out_refund']) {
    assert.deepEqual(moveWarnings({ move_type, partner_id: 9020, company_id: 1 }, db), []);
  }
});

test('rejects wrong document company on direct vendor or immediate parent', () => {
  const poWarnings = models['purchase.order'].form.warnings;
  const moveWarnings = models['account.move'].form.warnings;

  const wrongParent = { id: 9030, name: 'Wrong Parent', purchase_warn_msg: 'Parent msg', company_id: 2 };
  const okVendorWrongParent = { id: 9031, name: 'OK Vendor', parent_id: 9030, purchase_warn_msg: 'Vendor msg', company_id: 1 };
  const wrongVendor = { id: 9032, name: 'Wrong Vendor', purchase_warn_msg: 'Wrong co msg', company_id: 2 };

  const db = makeDb({
    group_warning_purchase: true,
    partners: [wrongParent, okVendorWrongParent, wrongVendor],
  });

  assert.deepEqual(poWarnings({ partner_id: 9032, company_id: 1 }, db), []);
  assert.deepEqual(moveWarnings({ move_type: 'in_invoice', partner_id: 9032, company_id: 1 }, db), []);

  const expectedOnlyVendor = [
    { key: 'vendor-warning-9031', level: 'warning', message: 'OK Vendor: Vendor msg' },
  ];
  assert.deepEqual(poWarnings({ partner_id: 9031, company_id: 1 }, db), expectedOnlyVendor);
  assert.deepEqual(moveWarnings({ move_type: 'in_invoice', partner_id: 9031, company_id: 1 }, db), expectedOnlyVendor);
});

test('unsaved purchase.order uses active company fallback', () => {
  const poWarnings = models['purchase.order'].form.warnings;
  const vendorCo2 = { id: 9040, name: 'Co2 Vendor', purchase_warn_msg: 'Co2 only', company_id: 2 };

  const dbCo1 = makeDb({ group_warning_purchase: true, current_company_id: 1, partners: [vendorCo2] });
  assert.deepEqual(poWarnings({ partner_id: 9040 }, dbCo1), []);

  const dbCo2 = makeDb({ group_warning_purchase: true, current_company_id: 2, partners: [vendorCo2] });
  assert.deepEqual(poWarnings({ partner_id: 9040 }, dbCo2), [
    { key: 'vendor-warning-9040', level: 'warning', message: 'Co2 Vendor: Co2 only' },
  ]);
});

test('applyDiff updates group_warning_purchase for admin, blocks nonadmin, preserves prior on malformed/missing', () => {
  const base = makeDb({ group_warning_purchase: false });

  const afterEnable = applyDiff(base, { settings: { group_warning_purchase: true } }, { isAdmin: true });
  assert.equal(afterEnable.settings.group_warning_purchase, true);

  const afterDisable = applyDiff(afterEnable, { settings: { group_warning_purchase: false } }, { isAdmin: true });
  assert.equal(afterDisable.settings.group_warning_purchase, false);

  const nonAdminAttempt = applyDiff(base, { settings: { group_warning_purchase: true } }, { isAdmin: false });
  assert.equal(nonAdminAttempt.settings.group_warning_purchase, false);

  for (const badSettings of [
    { group_warning_purchase: 'true' },
    { group_warning_purchase: 1 },
    { group_warning_purchase: null },
    {},
  ]) {
    const preservedTrue = applyDiff(afterEnable, { settings: badSettings }, { isAdmin: true });
    assert.equal(preservedTrue.settings.group_warning_purchase, true);
  }
});
