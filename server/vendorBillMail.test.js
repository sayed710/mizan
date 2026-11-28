// POST /api/v1/vendor-bill-mail: ingests PDF/XML attachments into purchase-journal draft vendor bills with idempotency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer as spawnTestServer } from './test-server.js';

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
});
