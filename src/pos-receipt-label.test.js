import test from 'node:test';
import assert from 'node:assert/strict';
import './models/index.js';
import { posReceiptLines } from './models/pos.js';

test('posReceiptLines returns presentation-safe data with configured tax group label', () => {
  const db = {
    records: {
      'account.tax.group': [{ id: 1, name: 'VAT 14%', pos_receipt_label: 'V14' }],
      product: [{ id: 10, name: 'Espresso' }],
    },
  };

  const line = { product_id: 10, qty: 2, tax_id: 1, tax: 14, tax_group_id: 1 };

  // New-booking path: pass the line array directly.
  const lines = posReceiptLines(db, [line]);
  assert.deepEqual(lines, [{ product_name: 'Espresso', qty: 2, tax_receipt_label: 'V14' }]);

  // Old-booking path: an order object without receipt_snapshot returns [].
  assert.deepEqual(posReceiptLines(db, { lines: [line] }), []);
});

test('posReceiptLines reads mapped root tax_ids, deduplicates in order, and omits blank/missing labels', () => {
  const db = {
    records: {
      'account.tax.group': [
        { id: 1, name: 'Group A', pos_receipt_label: 'A' },
        { id: 2, name: 'Group B', pos_receipt_label: 'B' },
        { id: 3, name: 'Group Blank', pos_receipt_label: '   ' },
        { id: 4, name: 'Group Unset' },
        // id 5: distinct configured label, but group 1 is A and an inline child label is ignored by every code path.
        { id: 5, name: 'Group Child', pos_receipt_label: 'CHILD' },
        // id 999999 intentionally absent – simulates unknown tax group.
      ],
      'account.tax': [
        { id: 10, tax_group_id: 1 },
        { id: 11, tax_group_id: 3 },
        { id: 12, tax_group_id: 1 },
        { id: 13, tax_group_id: 2 },
        { id: 14, tax_group_id: 999999 },
        { id: 15 /* tax_group_id: undefined – filtered as null */ },
      ],
      product: [{ id: 10, name: 'Croissant' }],
    },
  };

  const lines = posReceiptLines(db, [
    {
      product_id: 10,
      qty: 1,
      // Mapped top-level tax_ids (after fiscal position) drive the label – Odoo 20 PR #251233.
      tax_ids: [10, 11, 12, 13, 14, 15],
      // tax_breakdown is present with a distinct configured label to prove it is ignored.
      tax_breakdown: [
        { tax_id: 99, tax_group_id: 5 },
      ],
    },
    {
      product_name: 'Water',
      qty: 3,
      tax_id: 20,
      tax: 0,
      tax_group_id: 4,
    },
  ]);

  assert.deepEqual(lines, [
    { product_name: 'Croissant', qty: 1, tax_receipt_label: 'A B' },
    { product_name: 'Water', qty: 3 },
  ]);
});
