// POST /api/v1/vendor-bill-mail: ingests PDF/XML attachments into purchase-journal draft vendor bills with idempotency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer as spawnTestServer } from './test-server.js';
import { handleVendorBillMail } from './vendorBillMailRoute.js';
import { normalizeVendorBillMailInput } from './vendorBillMailAdapter.js';
import { seed } from '../src/seed.js';
import { create, search, write } from '../src/orm.js';

async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'mizan-vbm-'));
  const dbPath = join(dir, 'db.sqlite');
  try {
    const server = await spawnTestServer({
      env: { ...process.env, PORT: '0', MIZAN_DB: dbPath, MIZAN_ADMIN_PASSWORD: 'vbm-test-pass-1', NODE_ENV: 'test' },
    });
    return {
      base: server.origin,
      dbPath,
      stop: async () => {
        await server.stop();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      },
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw err;
  }
}

async function loginAndCreateKey(base, login, password, keyName) {
  const json = { 'Content-Type': 'application/json', 'X-Requested-With': 'mizan' };
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ login, password }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const keyRes = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { ...json, Cookie: cookie },
    body: JSON.stringify({ name: keyName }),
  });
  assert.equal(keyRes.status, 201);
  const { key } = await keyRes.json();
  return { cookie, key };
}

test('POST /api/v1/vendor-bill-mail creates draft in_invoice bills, enforces idempotency, and validates auth/files', async (t) => {
  const { base, dbPath, stop } = await startServer();
  let sql;
  t.after(async () => {
    sql?.close();
    await stop();
  });

  const adminAuth = await loginAndCreateKey(base, 'admin', 'vbm-test-pass-1', 'vendor-bill-mail-admin');
  const adminHeaders = {
    Authorization: `Bearer ${adminAuth.key}`,
    'Content-Type': 'application/json',
  };

  // Seed alias on the existing purchase journal via normal REST PATCH as admin.
  const journalsRes = await fetch(`${base}/api/v1/account.journal`, { headers: adminHeaders });
  assert.equal(journalsRes.status, 200);
  const journalsBody = await journalsRes.json();
  const journals = journalsBody.records;
  const purchaseJournal = journals.find((j) => j.type === 'purchase');
  assert.ok(purchaseJournal, 'Expected a seeded purchase journal');

  const alias = 'vendor-bills@example.test';
  const patchRes = await fetch(`${base}/api/v1/account.journal/${purchaseJournal.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ vendor_bill_email_alias: alias }),
  });
  assert.equal(patchRes.status, 200);
  const patchedJournalRes = await fetch(`${base}/api/v1/account.journal/${purchaseJournal.id}`, { headers: adminHeaders });
  assert.equal(patchedJournalRes.status, 200);
  const patchedJournal = await patchedJournalRes.json();
  assert.equal(patchedJournal.vendor_bill_email_alias, alias);

  // Create a synthetic non-admin accounting user scoped to the purchase journal's company.
  const companyScope = String(purchaseJournal.company_id ?? 1);
  const adminJsonHeaders = { 'Content-Type': 'application/json', 'X-Requested-With': 'mizan', Cookie: adminAuth.cookie };
  const createAcctRes = await fetch(`${base}/api/users`, {
    method: 'POST',
    headers: adminJsonHeaders,
    body: JSON.stringify({ login: 'vbm-accounting', password: 'vbm-acct-pass-1', apps: 'accounting', companies: companyScope }),
  });
  assert.equal(createAcctRes.status, 201);
  const { cookie, key } = await loginAndCreateKey(base, 'vbm-accounting', 'vbm-acct-pass-1', 'vendor-bill-mail-acct');
  const bearerHeaders = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };

  // Non-accounting scoped CRM key -> 403
  const createCrmRes = await fetch(`${base}/api/users`, {
    method: 'POST',
    headers: adminJsonHeaders,
    body: JSON.stringify({ login: 'vbm-crm', password: 'vbm-crm-pass-1', apps: 'crm', companies: companyScope }),
  });
  assert.equal(createCrmRes.status, 201);
  const crmAuth = await loginAndCreateKey(base, 'vbm-crm', 'vbm-crm-pass-1', 'vendor-bill-mail-crm');

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
  const xmlBytes = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>INV-2026-01</ID></Invoice>', 'utf8');

  const payload = {
    alias,
    sender: 'supplier@example.test',
    files: [
      { name: 'bill-1.pdf', type: 'application/pdf', base64: pdfBytes.toString('base64') },
      { name: 'bill-2.xml', type: 'application/xml', base64: xmlBytes.toString('base64') },
    ],
  };

  // Missing auth -> 401
  const unauthRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'vbm-unauth' },
    body: JSON.stringify(payload),
  });
  assert.equal(unauthRes.status, 401);

  // Non-accounting scoped CRM key -> 403
  const crmRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${crmAuth.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'vbm-crm-forbidden' },
    body: JSON.stringify(payload),
  });
  assert.equal(crmRes.status, 403);

  // Invalid files -> 400
  const invalidFilesRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-invalid' },
    body: JSON.stringify({ alias, sender: 'supplier@example.test', files: [] }),
  });
  assert.equal(invalidFilesRes.status, 400);

  // First valid request -> 201 { draftIds: [...] }
  const firstRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-key-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(firstRes.status, 201);
  const firstBody = await firstRes.json();
  assert.ok(Array.isArray(firstBody.draftIds), 'Expected draftIds array');
  assert.equal(firstBody.draftIds.length, 2);

  // Repeat same exact body & key -> 200 with same draftIds
  const retryRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-key-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.deepEqual(retryBody.draftIds, firstBody.draftIds);

  // Changed body with same key -> 422 and no IDs returned
  const changedRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-key-1' },
    body: JSON.stringify({ ...payload, sender: 'other-supplier@example.test' }),
  });
  assert.equal(changedRes.status, 422);
  const changedBody = await changedRes.json();
  assert.equal(changedBody.draftIds, undefined);
  assert.equal(changedBody.id, undefined);

  // Verify retry yielded exactly one unit of work (exact 2 draft in_invoice records with vendor_bill_source_file)
  sql = new DatabaseSync(dbPath);
  const matchingRows = sql
    .prepare(
      "SELECT id FROM records WHERE model = 'account.move' AND json_extract(data, '$.move_type') = 'in_invoice' AND json_extract(data, '$.vendor_bill_source_file') IS NOT NULL ORDER BY id",
    )
    .all();
  assert.deepEqual(
    matchingRows.map((r) => r.id),
    [...firstBody.draftIds].sort((a, b) => a - b),
  );

  // Assert both created bills are draft in_invoice with actual company/journal, and verify original bytes via /api/blob/<hash>
  const expectedByName = new Map([
    ['bill-1.pdf', { type: 'application/pdf', bytes: pdfBytes }],
    ['bill-2.xml', { type: 'application/xml', bytes: xmlBytes }],
  ]);
  const seenNames = new Set();

  for (const draftId of firstBody.draftIds) {
    const moveRes = await fetch(`${base}/api/v1/account.move/${draftId}`, { headers: bearerHeaders });
    assert.equal(moveRes.status, 200);
    const move = await moveRes.json();
    assert.equal(move.move_type, 'in_invoice');
    assert.equal(move.state, 'draft');
    assert.equal(move.journal_id, purchaseJournal.id);
    if (purchaseJournal.company_id !== undefined) {
      assert.equal(move.company_id, purchaseJournal.company_id);
    }

    const source = move.vendor_bill_source_file;
    assert.ok(source && typeof source === 'object', 'Expected move.vendor_bill_source_file');
    const expected = expectedByName.get(source.name);
    assert.ok(expected, `Unexpected source file name: ${source.name}`);
    seenNames.add(source.name);
    assert.equal(source.type, expected.type);
    assert.equal(source.size, expected.bytes.length);
    assert.ok(source.blob, 'Expected source.blob');

    const blobRes = await fetch(`${base}/api/blob/${source.blob}`, { headers: { Cookie: cookie } });
    assert.equal(blobRes.status, 200);
    const downloaded = Buffer.from(await blobRes.arrayBuffer());
    assert.equal(downloaded.length, expected.bytes.length);
    assert.ok(downloaded.equals(expected.bytes), `Downloaded bytes mismatch for ${source.name}`);
  }

  assert.equal(seenNames.size, 2);

  // Unknown alias -> 404
  const unknownAliasRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-unknown-alias' },
    body: JSON.stringify({ ...payload, alias: 'missing@example.test' }),
  });
  assert.equal(unknownAliasRes.status, 404);

  // Disguised PDF (bad magic bytes) -> 400
  const fakePdfRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-bad-magic' },
    body: JSON.stringify({
      alias,
      sender: 'supplier@example.test',
      files: [{ name: 'fake.pdf', type: 'application/pdf', base64: Buffer.from('not-a-pdf', 'utf8').toString('base64') }],
    }),
  });
  assert.equal(fakePdfRes.status, 400);

  // Company access failure -> 403 (journal in company 1, user scoped to company 2)
  const companiesRes = await fetch(`${base}/api/v1/res.company`, { headers: adminHeaders });
  assert.equal(companiesRes.status, 200);
  const allCompanies = (await companiesRes.json()).records;
  const otherCompany = allCompanies.find((c) => c.id !== (purchaseJournal.company_id ?? 1));
  if (otherCompany) {
    const createOtherAcctRes = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: adminJsonHeaders,
      body: JSON.stringify({
        login: 'vbm-other-co',
        password: 'vbm-other-pass-1',
        apps: 'accounting',
        companies: String(otherCompany.id),
      }),
    });
    assert.equal(createOtherAcctRes.status, 201);
    const otherAuth = await loginAndCreateKey(base, 'vbm-other-co', 'vbm-other-pass-1', 'vbm-other-co-key');
    const wrongCompanyRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${otherAuth.key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'vbm-wrong-company',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(wrongCompanyRes.status, 403);
  }

  // Odoo parity: partner_id matched from sender email
  const partnerCreateRes = await fetch(`${base}/api/v1/res.partner`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      name: 'Matched Mail Vendor',
      is_company: true,
      email: 'Matched.Vendor@Example.Test',
      company_id: purchaseJournal.company_id ?? 1,
    }),
  });
  assert.equal(partnerCreateRes.status, 201);
  const matchedPartner = await partnerCreateRes.json();

  const matchedMailRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...bearerHeaders, 'Idempotency-Key': 'vbm-partner-match' },
    body: JSON.stringify({
      alias,
      sender: 'matched.vendor@example.test',
      files: [{ name: 'matched.pdf', type: 'application/pdf', base64: pdfBytes.toString('base64') }],
    }),
  });
  assert.equal(matchedMailRes.status, 201);
  const matchedMailBody = await matchedMailRes.json();
  const matchedMoveRes = await fetch(`${base}/api/v1/account.move/${matchedMailBody.draftIds[0]}`, {
    headers: bearerHeaders,
  });
  assert.equal(matchedMoveRes.status, 200);
  const matchedMove = await matchedMoveRes.json();
  assert.equal(matchedMove.partner_id, matchedPartner.id);
});

test('handleVendorBillMail logs errors safely without secrets/file contents and distinguishes 404, 403, and 422 guard messages', () => {
  const baseDb = seed();
  const journals = search(baseDb, 'account.journal');
  const purchaseJournals = journals.filter((j) => j.type === 'purchase');
  assert.ok(purchaseJournals.length >= 1);
  const j1 = purchaseJournals[0];
  const companyId = j1.company_id ?? 1;
  const otherCompanyId = companyId === 1 ? 2 : 1;

  const db = write(baseDb, 'account.journal', j1.id, {
    vendor_bill_email_alias: 'ap@company.test',
  });

  const secretContent = 'TOP_SECRET_PDF_BODY_CONTENT_12345';
  const pdfBase64 = Buffer.from(`%PDF-1.4\n${secretContent}`, 'utf8').toString('base64');
  const validNormalized = normalizeVendorBillMailInput({
    alias: 'ap@company.test',
    sender: 'vendor@supplier.test',
    files: [{ name: 'bill.pdf', type: 'application/pdf', base64: pdfBase64 }],
  });
  assert.equal(validNormalized.ok, true);

  const logs = [];
  const log = (level, msg, fields = {}) => {
    logs.push({ level, msg, fields });
  };

  // 1. Unknown alias -> 404
  const unknownRes = handleVendorBillMail({
    db,
    normalized: { ...validNormalized, alias: 'missing@company.test' },
    idempotencyKey: 'k-404-unknown',
    writeOpts: { author: 'API', isAdmin: false, companies: new Set([companyId]) },
    companies: new Set([companyId]),
    epoch: 1,
    lookupIdempotency: () => null,
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(unknownRes.status, 404);

  // 2. Ambiguous alias (two active purchase journals with same alias) -> 404
  const secondPurchase = create(db, 'account.journal', {
    name: 'Purchase 2',
    code: 'PUR2',
    type: 'purchase',
    company_id: companyId,
    default_account_id: j1.default_account_id,
  });
  const ambigDb = {
    ...secondPurchase.db,
    records: {
      ...secondPurchase.db.records,
      'account.journal': secondPurchase.db.records['account.journal'].map((j) =>
        j.id === secondPurchase.id ? { ...j, vendor_bill_email_alias: 'ap@company.test' } : j,
      ),
    },
  };
  const ambigRes = handleVendorBillMail({
    db: ambigDb,
    normalized: validNormalized,
    idempotencyKey: 'k-404-ambig',
    writeOpts: { author: 'API', isAdmin: false, companies: new Set([companyId]) },
    companies: new Set([companyId]),
    epoch: 1,
    lookupIdempotency: () => null,
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(ambigRes.status, 404);

  // 3. Company failure -> 403
  const companyFailRes = handleVendorBillMail({
    db,
    normalized: validNormalized,
    idempotencyKey: 'k-403-company',
    writeOpts: { author: 'API', isAdmin: false, companies: new Set([otherCompanyId]) },
    companies: new Set([otherCompanyId]),
    epoch: 1,
    lookupIdempotency: () => null,
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(companyFailRes.status, 403);

  // 4. Rights failure (allowed lacks account.move / readOnly has account.move) -> 403
  const rightsFailRes = handleVendorBillMail({
    db,
    normalized: validNormalized,
    idempotencyKey: 'k-403-rights',
    writeOpts: { author: 'API', isAdmin: false, allowed: new Set(['res.partner']), companies: new Set([companyId]) },
    companies: new Set([companyId]),
    epoch: 1,
    lookupIdempotency: () => null,
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(rightsFailRes.status, 403);

  const readOnlyFailRes = handleVendorBillMail({
    db,
    normalized: validNormalized,
    idempotencyKey: 'k-403-readonly',
    writeOpts: { author: 'API', isAdmin: false, readOnly: new Set(['account.move']), companies: new Set([companyId]) },
    companies: new Set([companyId]),
    epoch: 1,
    lookupIdempotency: () => null,
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(readOnlyFailRes.status, 403);

  // 5. Validation/guard rejection -> 422 with the guard's English message
  const badMagicData = `data:application/pdf;base64,${Buffer.from('not-a-pdf-secret', 'utf8').toString('base64')}`;
  const guardFailRes = handleVendorBillMail({
    db,
    normalized: {
      ok: true,
      alias: 'ap@company.test',
      sender: 'vendor@supplier.test',
      bodyHash: 'abc',
      files: [{ name: 'bad.pdf', type: 'application/pdf', size: 16, data: badMagicData }],
    },
    idempotencyKey: 'k-422-guard',
    writeOpts: { author: 'API', isAdmin: false, companies: new Set([companyId]) },
    companies: new Set([companyId]),
    epoch: 1,
    lookupIdempotency: () => null,
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(guardFailRes.status, 422);
  assert.equal(guardFailRes.body.error, 'File content does not match a valid PDF or XML document');

  // 6. Corrupt JSON in stored idempotency record -> 422 and logs real error
  const corruptIdemRes = handleVendorBillMail({
    db,
    normalized: validNormalized,
    idempotencyKey: 'k-corrupt-idem',
    writeOpts: { author: 'API', isAdmin: false, companies: new Set([companyId]) },
    companies: new Set([companyId]),
    epoch: 1,
    lookupIdempotency: () => ({ model: 'vendor-bill-mail', record_id: 1, response: '{not-valid-json' }),
    commit: () => {
      throw new Error('should not commit');
    },
    log,
  });
  assert.equal(corruptIdemRes.status, 422);

  assert.ok(logs.length >= 6, 'expected server-side log entries for all failures');
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(secretContent), false, 'logs must not contain file contents');
  assert.equal(serializedLogs.includes(pdfBase64), false, 'logs must not contain base64 file contents');
  assert.equal(serializedLogs.includes('not-valid-json'), false, 'logs must not dump stored payload');
});

test('POST /api/v1/vendor-bill-mail enforces per-key request rate limit including successful requests', async (t) => {
  const { base, stop } = await startServer();
  t.after(stop);

  const adminAuth = await loginAndCreateKey(base, 'admin', 'vbm-test-pass-1', 'vbm-rl-key-1');
  const secondKeyRes = await fetch(`${base}/api/keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'mizan', Cookie: adminAuth.cookie },
    body: JSON.stringify({ name: 'vbm-rl-key-2' }),
  });
  assert.equal(secondKeyRes.status, 201);
  const secondAuth = await secondKeyRes.json();

  const headers1 = { Authorization: `Bearer ${adminAuth.key}`, 'Content-Type': 'application/json' };
  const headers2 = { Authorization: `Bearer ${secondAuth.key}`, 'Content-Type': 'application/json' };

  const journalsRes = await fetch(`${base}/api/v1/account.journal`, { headers: headers1 });
  assert.equal(journalsRes.status, 200);
  const purchaseJournal = (await journalsRes.json()).records.find((j) => j.type === 'purchase');
  assert.ok(purchaseJournal);

  const alias = 'rl-bills@example.test';
  const patchRes = await fetch(`${base}/api/v1/account.journal/${purchaseJournal.id}`, {
    method: 'PATCH',
    headers: headers1,
    body: JSON.stringify({ vendor_bill_email_alias: alias }),
  });
  assert.equal(patchRes.status, 200);

  const pdfBytes = Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8');
  const payload = {
    alias,
    sender: 'supplier@example.test',
    files: [{ name: 'rl.pdf', type: 'application/pdf', base64: pdfBytes.toString('base64') }],
  };

  // 60 successful requests with key 1 (1 create -> 201, 59 idempotent replays -> 200)
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${base}/api/v1/vendor-bill-mail`, {
      method: 'POST',
      headers: { ...headers1, 'Idempotency-Key': 'vbm-rl-idem-1' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, i === 0 ? 201 : 200, `expected success on request ${i + 1}`);
  }

  // 61st request with key 1 hits 429
  const limitedRes = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...headers1, 'Idempotency-Key': 'vbm-rl-idem-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(limitedRes.status, 429);

  // Key 2 (even for the same user & IP) still succeeds -> limit is per-key
  const key2Res = await fetch(`${base}/api/v1/vendor-bill-mail`, {
    method: 'POST',
    headers: { ...headers2, 'Idempotency-Key': 'vbm-rl-idem-2' },
    body: JSON.stringify(payload),
  });
  assert.equal(key2Res.status, 201);
});
