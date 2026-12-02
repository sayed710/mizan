import test from 'node:test';
import assert from 'node:assert/strict';

import { prepareVendorBillMail } from './models/vendorBillMail.js';
import { seed } from './seed.js';
import { create, search, write, read } from './orm.js';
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
  const xmlData = 'data:application/xml;base64,PD94bWwgdmVyc2lvbj0iMS4wIj8+PGludm9pY2UvPg==';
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

test('account.move create guard enforces vendor_bill_source_file shape, MIME, 2 MiB limit, and magic bytes via diffDb + applyDiff', () => {
  const { db, journalId, companyId } = makeFixtureDb();
  const validPdf = {
    name: 'bill.pdf',
    type: 'application/pdf',
    size: 9,
    data: `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n', 'utf8').toString('base64')}`,
  };
  const bomXmlBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<?xml version="1.0"?><Invoice/>', 'utf8')]);
  const validBomXml = {
    name: 'bill.xml',
    type: 'text/xml',
    size: bomXmlBytes.length,
    data: `data:text/xml;base64,${bomXmlBytes.toString('base64')}`,
  };

  // Valid PDF and BOM+XML creates pass diffDb + applyDiff
  for (const srcFile of [validPdf, validBomXml]) {
    const draft = create(db, 'account.move', {
      move_type: 'in_invoice',
      state: 'draft',
      company_id: companyId,
      journal_id: journalId,
      vendor_bill_source_file: srcFile,
    });
    const applied = applyDiff(db, diffDb(db, draft.db), { author: 'Test', isAdmin: true });
    assert.deepEqual(read(applied, 'account.move', draft.id).vendor_bill_source_file, srcFile);
  }

  // Helper that builds a forged diff directly (bypassing create() guard) and applies via applyDiff
  const nextMoveId = Math.max(0, ...(db.records['account.move'] ?? []).map((m) => m.id)) + 1;
  const applyForged = (overrides) => {
    const forgedMove = {
      id: nextMoveId,
      move_type: 'in_invoice',
      state: 'draft',
      company_id: companyId,
      journal_id: journalId,
      ...overrides,
    };
    const forgedDb = {
      ...db,
      records: { ...db.records, 'account.move': [...(db.records['account.move'] ?? []), forgedMove] },
      seq: { ...db.seq, 'account.move': nextMoveId },
    };
    return applyDiff(db, diffDb(db, forgedDb), { author: 'Attacker', isAdmin: true });
  };

  // Disallowed MIME
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: {
          name: 'evil.html',
          type: 'text/html',
          size: 13,
          data: `data:text/html;base64,${Buffer.from('<html></html>', 'utf8').toString('base64')}`,
        },
      }),
    /Unsupported file MIME type/,
  );

  // Exceeds 2 MiB
  const oversizeBuf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'utf8'), Buffer.alloc(2 * 1024 * 1024, 0x41)]);
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: {
          name: 'huge.pdf',
          type: 'application/pdf',
          size: oversizeBuf.length,
          data: `data:application/pdf;base64,${oversizeBuf.toString('base64')}`,
        },
      }),
    /2 MiB/,
  );

  // Bad magic bytes (disguised PDF and XML without <?xml declaration)
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: {
          name: 'fake.pdf',
          type: 'application/pdf',
          size: 7,
          data: `data:application/pdf;base64,${Buffer.from('not-pdf', 'utf8').toString('base64')}`,
        },
      }),
    /File content does not match a valid PDF or XML document/,
  );
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: {
          name: 'fake.xml',
          type: 'application/xml',
          size: 10,
          data: `data:application/xml;base64,${Buffer.from('<invoice/>', 'utf8').toString('base64')}`,
        },
      }),
    /File content does not match a valid PDF or XML document/,
  );

  // Forged blob reference on create (not inline { name, type, size, data })
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: {
          name: 'inv.pdf',
          type: 'application/pdf',
          size: 9,
          blob: '0123456789abcdef0123456789abcdef',
        },
      }),
    /Source document must be a valid PDF or XML attachment/,
  );

  // Mismatched declared size
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: { ...validPdf, size: 999 },
      }),
    /Source document size does not match file content/,
  );

  // Invalid basename
  assert.throws(
    () =>
      applyForged({
        vendor_bill_source_file: { ...validPdf, name: '../evil.pdf' },
      }),
    /File name must be a valid basename/,
  );

  // Non-in_invoice move type
  assert.throws(
    () =>
      applyForged({
        move_type: 'out_invoice',
        vendor_bill_source_file: validPdf,
      }),
    /Source document is only valid on vendor bills/,
  );
});

test('prepareVendorBillMail sets partner_id from sender email only on unique commercial partner match within company scope', () => {
  const { db: baseDb, companyId } = makeFixtureDb();
  const otherCompanyId = companyId === 1 ? 2 : 1;
  const files = [makeFiles()[0]];

  // Ensure a clean partner fixture set
  let db = baseDb;
  const pVendor = create(db, 'res.partner', {
    name: 'Acme Vendor',
    is_company: true,
    email: 'Billing@Acme.Example',
    company_id: companyId,
  });
  db = pVendor.db;

  const pShared = create(db, 'res.partner', {
    name: 'Shared Vendor',
    is_company: true,
    email: 'shared@vendor.example',
    company_id: false,
  });
  db = pShared.db;

  // Two contacts under the same commercial partner pShared with the same email -> still 1 commercial partner
  const pContact1 = create(db, 'res.partner', {
    name: 'AP Contact 1',
    parent_id: pShared.id,
    email: 'ap@shared-parent.example',
    company_id: false,
  });
  db = pContact1.db;
  const pContact2 = create(db, 'res.partner', {
    name: 'AP Contact 2',
    parent_id: pShared.id,
    email: 'AP@Shared-Parent.Example',
    company_id: companyId,
  });
  db = pContact2.db;

  // Same email in OTHER company does not create ambiguity for companyId
  const pForeign = create(db, 'res.partner', {
    name: 'Foreign Vendor',
    is_company: true,
    email: 'billing@acme.example',
    company_id: otherCompanyId,
  });
  db = pForeign.db;

  // Ambiguous: two different commercial partners in scope with the same email
  const pDup1 = create(db, 'res.partner', {
    name: 'Dup Vendor 1',
    is_company: true,
    email: 'dupe@example.org',
    company_id: companyId,
  });
  db = pDup1.db;
  const pDup2 = create(db, 'res.partner', {
    name: 'Dup Vendor 2',
    is_company: true,
    email: 'DUPE@EXAMPLE.ORG',
    company_id: false,
  });
  db = pDup2.db;

  // 1. Exact case-insensitive match within company scope -> sets partner_id
  const matchRes = prepareVendorBillMail(
    db,
    { alias: 'bills@company2.example', sender: 'billing@acme.example', files },
    { companies: new Set([companyId]) },
  );
  assert.equal(read(matchRes.db, 'account.move', matchRes.draftIds[0]).partner_id, pVendor.id);

  // 2. Shared company_id=false match -> sets partner_id
  const sharedRes = prepareVendorBillMail(
    db,
    { alias: 'bills@company2.example', sender: 'SHARED@VENDOR.EXAMPLE', files },
    { companies: new Set([companyId]) },
  );
  assert.equal(read(sharedRes.db, 'account.move', sharedRes.draftIds[0]).partner_id, pShared.id);

  // 3. Multiple contacts under same commercial partner -> resolves to that single commercial partner
  const childRes = prepareVendorBillMail(
    db,
    { alias: 'bills@company2.example', sender: 'ap@shared-parent.example', files },
    { companies: new Set([companyId]) },
  );
  assert.equal(read(childRes.db, 'account.move', childRes.draftIds[0]).partner_id, pShared.id);

  // 4. No match -> partner_id stays unset
  const noMatchRes = prepareVendorBillMail(
    db,
    { alias: 'bills@company2.example', sender: 'nobody@unknown.example', files },
    { companies: new Set([companyId]) },
  );
  assert.equal(read(noMatchRes.db, 'account.move', noMatchRes.draftIds[0]).partner_id ?? null, null);

  // 5. Foreign-only partner email -> out of scope -> partner_id stays unset
  const pForeignOnly = create(db, 'res.partner', {
    name: 'Foreign Only',
    is_company: true,
    email: 'foreign-only@example.org',
    company_id: otherCompanyId,
  });
  const foreignOnlyRes = prepareVendorBillMail(
    pForeignOnly.db,
    { alias: 'bills@company2.example', sender: 'foreign-only@example.org', files },
    { companies: new Set([companyId]) },
  );
  assert.equal(read(foreignOnlyRes.db, 'account.move', foreignOnlyRes.draftIds[0]).partner_id ?? null, null);

  // 6. Ambiguous across two distinct commercial partners -> partner_id stays unset
  const ambigRes = prepareVendorBillMail(
    db,
    { alias: 'bills@company2.example', sender: 'dupe@example.org', files },
    { companies: new Set([companyId]) },
  );
  assert.equal(read(ambigRes.db, 'account.move', ambigRes.draftIds[0]).partner_id ?? null, null);
});
