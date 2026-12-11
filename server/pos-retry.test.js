import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seed } from '../src/seed.js';
import { create, read, search, write } from '../src/orm.js';
import { startSession } from '../src/models/pos.js';
import { runPosting } from './posting.js';
import { applyDiff, diffDb } from '../src/sync.js';

test('a POS payment retry returns its original booking and server total after catalog changes', () => {
  const db = startSession(seed(), 0).db;
  const body = { request_key: 'cashier-sale-unique', method: 'cash', lines: [{ product_id: 1, qty: 1 }] };
  const first = runPosting(db, null, '/api/pos/pay', body);
  const stored = applyDiff(db, diffDb(db, first.db), { isAdmin: true });
  const changed = write(stored, 'product', 1, { list_price: 9999 });
  const retry = runPosting(changed, null, '/api/pos/pay', body);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(retry.db, changed);
  assert.equal(first.body.total, read(stored, 'pos.order', first.body.id).amount_total);
  assert.equal(retry.body.total, first.body.total);
  assert.throws(() => runPosting(changed, null, '/api/pos/pay', { ...body, method: 'card' }), /already used|different payment/);
});

test('POS preset fiscal position maps product tax group and receipt_lines label on /api/pos/pay and retry', () => {
  let db = seed();
  const srcGroup = create(db, 'account.tax.group', { name: 'Source Group', pos_receipt_label: 'SRC-TAX' });
  const dstGroup = create(srcGroup.db, 'account.tax.group', { name: 'Dest Group', pos_receipt_label: 'DST-TAX' });
  const fp = create(dstGroup.db, 'account.fiscal.position', { name: 'POS Preset FP' });
  const srcTax = create(fp.db, 'account.tax', { name: 'Source Tax 15%', amount: 15, tax_group_id: srcGroup.id });
  const dstTax = create(srcTax.db, 'account.tax', {
    name: 'Dest Tax 10%',
    amount: 10,
    tax_group_id: dstGroup.id,
    fiscal_position_ids: [fp.id],
    original_tax_ids: [srcTax.id],
  });
  const prodDb = write(dstTax.db, 'product', 1, { list_price: 100, taxes_id: [srcTax.id] });
  const preset = create(prodDb, 'pos.preset', { name: 'Takeaway FP', fiscal_position_id: fp.id });
  const cfg = search(preset.db, 'pos.config')[0];
  db = write(preset.db, 'pos.config', cfg.id, {
    available_preset_ids: [preset.id],
    default_preset_id: preset.id,
  });
  db = startSession(db, 0, cfg.id).db;

  const body = { request_key: 'pos-fp-label-1', method: 'cash', lines: [{ product_id: 1, qty: 1 }] };
  const first = runPosting(db, null, '/api/pos/pay', body);
  const order = read(first.db, 'pos.order', first.body.id);
  const orderLines = order.lines;

  assert.equal(orderLines.length, 1);
  assert.equal(orderLines[0].tax_group_id, dstGroup.id);
  assert.equal(first.body.total, order.amount_total);
  assert.equal(first.body.receipt_lines.length, 1);
  assert.equal(first.body.receipt_lines[0].tax_receipt_label, 'DST-TAX');
  assert.ok(!first.body.receipt_lines.some((l) => l.tax_receipt_label?.includes('SRC-TAX')));

  const retry = runPosting(first.db, null, '/api/pos/pay', body);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(retry.body.total, first.body.total);
  assert.deepEqual(retry.body.receipt_lines, first.body.receipt_lines);
  assert.equal(search(retry.db, 'pos.order').length, search(first.db, 'pos.order').length);

  const stored = applyDiff(db, diffDb(db, first.db), { isAdmin: true });
  const renamedProduct = write(stored, 'product', 1, { name: 'Renamed Product' });
  const renamed = write(renamedProduct, 'account.tax.group', dstGroup.id, { pos_receipt_label: 'RENAMED-TAX' });
  const replay = runPosting(renamed, null, '/api/pos/pay', body);
  assert.equal(replay.body.id, first.body.id);
  assert.equal(replay.body.total, first.body.total);
  assert.deepEqual(replay.body.receipt_lines, first.body.receipt_lines);

  // Legacy no-snapshot path: strip receipt_snapshot from the already-posted row,
  // then confirm runPosting still returns the same booking with empty receipt_lines
  // and leaves the DB unchanged (no new writes).
  const bookedOrders = renamed.records['pos.order'].map((row) =>
    row.id === first.body.id
      ? (({ receipt_snapshot, ...rest }) => rest)(row)
      : row,
  );
  const noSnapshotDb = { ...renamed, records: { ...renamed.records, 'pos.order': bookedOrders } };
  const noSnapshot = runPosting(noSnapshotDb, null, '/api/pos/pay', body);
  assert.equal(noSnapshot.body.id, first.body.id);
  assert.equal(noSnapshot.body.total, first.body.total);
  assert.deepEqual(noSnapshot.body.receipt_lines, []);
  assert.equal(noSnapshot.db, noSnapshotDb);
});

test('Odoo 20 receipt labels read mapped root taxes and independent real posting verified group root only', () => {
  let db = seed();
  const rootGroup = create(db, 'account.tax.group', { name: 'Root Group', pos_receipt_label: 'ROOT' });
  const childGroup = create(rootGroup.db, 'account.tax.group', { name: 'Child Group', pos_receipt_label: 'CHILD' });
  const childTax = create(childGroup.db, 'account.tax', { name: 'Child Tax 10%', amount: 10, tax_group_id: childGroup.id });
  const rootTax = create(childTax.db, 'account.tax', {
    name: 'Root Tax Group',
    amount_type: 'group',
    children_tax_ids: [childTax.id],
    tax_group_id: rootGroup.id,
  });
  db = write(rootTax.db, 'product', 1, { taxes_id: [rootTax.id] });
  db = startSession(db, 0).db;

  const body = { request_key: 'odoo20-root-group-label-unique', method: 'cash', lines: [{ product_id: 1, qty: 1 }] };
  const first = runPosting(db, null, '/api/pos/pay', body);
  const order = read(first.db, 'pos.order', first.body.id);

  assert.equal(first.body.receipt_lines[0].tax_receipt_label, 'ROOT');
  assert.equal(order.lines[0].tax_breakdown[0].tax_group_id, childGroup.id);
  const move = read(first.db, 'account.move', order.accounting_entries[0].move_id);
  assert.ok(move.line_ids.some((line) => line.tax_id === childTax.id && line.group_tax_id === rootTax.id));
  assert.ok(move.line_ids.some((line) => line.tax_ids?.includes(rootTax.id)));
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, first.db), { isAdmin: true }));
  const forged = { ...first.db, records: { ...first.db.records, 'account.move': first.db.records['account.move'].map((entry) => entry.id === move.id ? { ...entry, line_ids: entry.line_ids.map((line) => line.group_tax_id === rootTax.id ? { ...line, group_tax_id: childTax.id } : line) } : entry) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Originator group of taxes/);
});
