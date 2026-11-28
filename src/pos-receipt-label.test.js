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

  const lines = posReceiptLines(db, {
    lines: [{ product_id: 10, qty: 2, tax_id: 1, tax: 14, tax_group_id: 1 }],
  });

  assert.deepEqual(lines, [{ product_name: 'Espresso', qty: 2, tax_receipt_label: 'V14' }]);
});

test('posReceiptLines uses stored mapped tax_breakdown, deduplicates in order, and omits blank/missing labels', () => {
  const db = {
    records: {
      'account.tax.group': [
        { id: 1, name: 'Group A', pos_receipt_label: 'A' },
        { id: 2, name: 'Group B', pos_receipt_label: 'B' },
        { id: 3, name: 'Group Blank', pos_receipt_label: '   ' },
        { id: 4, name: 'Group Unset' },
      ],
      product: [{ id: 10, name: 'Croissant' }],
    },
  };

  const lines = posReceiptLines(db, [
    {
      product_id: 10,
      qty: 1,
      tax_breakdown: [
        { tax_id: 10, tax_sequence: 1, tax_group_id: 1 },
        { tax_id: 11, tax_sequence: 2, tax_group_id: 3 },
        { tax_id: 12, tax_sequence: 3, tax_group_id: 1 },
        { tax_id: 13, tax_sequence: 4, tax_group_id: 2 },
        { tax_id: 14, tax_sequence: 5, tax_group_id: 999999 },
        { tax_id: 15, tax_sequence: 6 },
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
