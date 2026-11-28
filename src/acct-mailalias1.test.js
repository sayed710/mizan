import test from 'node:test';
import assert from 'node:assert/strict';

import { prepareVendorBillMail } from './models/vendorBillMail.js';
import { seed } from './seed.js';
import { search, write, read } from './orm.js';
import { diffDb, applyDiff } from './sync.js';
import { accountingModels } from './models/accounting.js';

function makeFixtureDb() {
  const baseDb = seed();
  const journals = search(baseDb, 'account.journal');
  const journal = journals.find((j) => j.type === 'purchase');
  assert.ok(journal, 'expected seeded purchase journal');
  const db = write(baseDb, 'account.journal', journal.id, {
    vendor_bill_email_alias: 'bills@company2.example',
  });
  return {
    db,
    journalId: journal.id,
    companyId: journal.company_id ?? 1,
  };
}

function makeFiles() {
  const pdfData = 'data:application/pdf;base64,JVBERi0xLjQK';
  const xmlData = 'data:application/xml;base64,PGludm9pY2UvPg==';
  return [
    {
      name: 'invoice-01.pdf',
      type: 'application/pdf',
      size: Buffer.from(pdfData.split(',')[1], 'base64').length,
      data: pdfData,
    },
    {
      name: 'invoice-02.xml',
      type: 'application/xml',
      size: Buffer.from(xmlData.split(',')[1], 'base64').length,
      data: xmlData,
    },
  ];
}

test('prepareVendorBillMail creates two draft in_invoice bills with original binaries, sender note, and leaves input DB unchanged', () => {
  const { db, journalId, companyId } = makeFixtureDb();
  const dbSnapshot = structuredClone(db);
  const files = makeFiles();
  const companies = new Set([companyId]);

  const result = prepareVendorBillMail(
    db,
    {
      alias: '  BILLS@Company2.Example ',
      sender: 'vendor@supplier.example',
      files,
    },
    { companies },
  );

  // Input DB unchanged
  assert.deepEqual(db, dbSnapshot);

  // Two draft in_invoice bills created
  assert.equal(result.draftIds.length, 2);
  const moves = result.draftIds.map((id) => read(result.db, 'account.move', id));
  assert.equal(moves.length, 2);

  for (let i = 0; i < 2; i++) {
    const move = moves[i];
    assert.equal(move.id, result.draftIds[i]);
    assert.equal(move.move_type, 'in_invoice');
    assert.equal(move.state, 'draft');
    assert.equal(move.company_id, companyId);
    assert.equal(move.journal_id, journalId);
    assert.deepEqual(move.vendor_bill_source_file, files[i]);
    assert.ok(
      Array.isArray(result.db.messages) &&
        result.db.messages.some(
          (m) =>
            m.model === 'account.move' &&
            m.res_id === move.id &&
            typeof m.body === 'string' &&
            m.body.includes('Received from: vendor@supplier.example'),
        ),
      'expected sender note on draft move',
    );
  }

  // applyDiff round trip on the successful result
  const d = diffDb(db, result.db);
  const applied = applyDiff(db, d, {
    author: 'mail-gateway',
    companies,
  });
  const appliedMoves = result.draftIds.map((id) => read(applied, 'account.move', id));
  assert.equal(appliedMoves.length, 2);
  assert.deepEqual(appliedMoves[0].vendor_bill_source_file, files[0]);
  assert.deepEqual(appliedMoves[1].vendor_bill_source_file, files[1]);
});

test('prepareVendorBillMail rejects inaccessible company, missing alias, unsupported type, empty list, and non-positive/non-safe-integer size', () => {
  const { db, companyId } = makeFixtureDb();
  const files = makeFiles();
  const otherCompanyId = companyId === 1 ? 2 : 1;

  // Inaccessible company
  assert.throws(
    () =>
      prepareVendorBillMail(
        db,
        { alias: 'bills@company2.example', sender: 'v@s.example', files },
        { companies: new Set([otherCompanyId]) },
      ),
    /Vendor bill mail could not be processed\./,
  );

  // Missing alias
  assert.throws(
    () =>
      prepareVendorBillMail(
        db,
        { alias: 'unknown@company2.example', sender: 'v@s.example', files },
        { companies: new Set([companyId]) },
      ),
    /Vendor bill mail could not be processed\./,
  );

  // Unsupported type
  const pngData = 'data:image/png;base64,iVBORw0KGgo=';
  assert.throws(
    () =>
      prepareVendorBillMail(
        db,
        {
          alias: 'bills@company2.example',
          sender: 'v@s.example',
          files: [
            {
              name: 'image.png',
              type: 'image/png',
              size: Buffer.byteLength(pngData),
              data: pngData,
            },
          ],
        },
        { companies: new Set([companyId]) },
      ),
    /Vendor bill mail could not be processed\./,
  );

  // Empty list
  assert.throws(
    () =>
      prepareVendorBillMail(
        db,
        { alias: 'bills@company2.example', sender: 'v@s.example', files: [] },
        { companies: new Set([companyId]) },
      ),
    /Vendor bill mail could not be processed\./,
  );

  // Non-positive or non-safe-integer size
  for (const badSize of [0, -5, 1.5, NaN]) {
    assert.throws(
      () =>
        prepareVendorBillMail(
          db,
          {
            alias: 'bills@company2.example',
            sender: 'v@s.example',
            files: [{ ...files[0], size: badSize }],
          },
          { companies: new Set([companyId]) },
        ),
      /Vendor bill mail could not be processed\./,
    );
  }
});

test('account.move source document is immutable on update while regular edits preserve it', () => {
  const { db, companyId } = makeFixtureDb();
  const files = makeFiles();
  const { db: nextDb, draftIds } = prepareVendorBillMail(
    db,
    { alias: 'bills@company2.example', sender: 'v@s.example', files: [files[0]] },
    { companies: new Set([companyId]) },
  );
  const billId = draftIds[0];

  const edited = write(nextDb, 'account.move', billId, { ref: 'BILL-001' });
  assert.deepEqual(read(edited, 'account.move', billId).vendor_bill_source_file, files[0]);

  assert.throws(
    () => write(edited, 'account.move', billId, { vendor_bill_source_file: files[1] }),
    /Source document cannot be changed after creation/,
  );
  assert.throws(
    () => write(edited, 'account.move', billId, { vendor_bill_source_file: null }),
    /Source document cannot be changed after creation/,
  );

  const plainMove = search(db, 'account.move').find((m) => !m.vendor_bill_source_file);
  assert.ok(plainMove, 'expected seeded move without source document');
  assert.throws(
    () => write(db, 'account.move', plainMove.id, { vendor_bill_source_file: files[0] }),
    /Source document cannot be changed after creation/,
  );

  const blobSource = { name: 'inv.pdf', type: 'application/pdf', size: 123, blob: 'sha256-aaa' };
  const blobDb = {
    ...nextDb,
    records: {
      ...nextDb.records,
      'account.move': nextDb.records['account.move'].map((m) =>
        m.id === billId ? { ...m, vendor_bill_source_file: blobSource } : m,
      ),
    },
  };
  const blobEdited = write(blobDb, 'account.move', billId, { ref: 'BILL-002' });
  assert.deepEqual(read(blobEdited, 'account.move', billId).vendor_bill_source_file, blobSource);

  assert.throws(
    () => write(blobEdited, 'account.move', billId, {
      vendor_bill_source_file: { name: 'inv.pdf', type: 'application/pdf', size: 123, blob: 'sha256-bbb' },
    }),
    /Source document cannot be changed after creation/,
  );
});

test('account.journal type change from purchase clears carried-over alias unless explicitly supplied', () => {
  const { db, journalId } = makeFixtureDb();
  const journal = read(db, 'account.journal', journalId);

  const onchangeRes = accountingModels['account.journal'].onchange({ ...journal, type: 'sale' }, 'type', db);
  assert.equal(onchangeRes.vendor_bill_email_alias, null);

  const updated = write(db, 'account.journal', journalId, { type: 'sale' });
  assert.equal(read(updated, 'account.journal', journalId).vendor_bill_email_alias, null);

  assert.throws(
    () => write(db, 'account.journal', journalId, { type: 'sale', vendor_bill_email_alias: 'explicit@company2.example' }),
    /Vendor bill email alias is only valid for purchase journals/,
  );
});
