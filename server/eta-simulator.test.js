// ETA filing over real HTTP against scripts/eta-simulator.mjs, with real CAdES-BES signatures.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { read } from '../src/orm.js';
import { creditNote, postMove } from '../src/models/accounting.js';
import { buildEta, serializeEta } from '../src/models/etaEg.js';
import { canonical, findOpenssl, startEtaSimulator } from '../scripts/eta-simulator.mjs';
import { clearEtaTokenCache, refreshEtaStatus, submitEtaDocument } from './etaEg.js';
import { integrationStatus } from './integrations.js';
import { egSetup, makeStore, postInvoice } from './eta-fixtures.js';

const openssl = findOpenssl();
const options = { skip: openssl ? false : 'openssl 3 is not installed' };
let sim;
beforeEach(async () => {
  clearEtaTokenCache();
  if (openssl) sim = await startEtaSimulator({ openssl });
});
afterEach(() => sim?.close());

const moveOf = (ctx, id) => read(ctx.db, 'account.move', id);

/** Signs `doc` with the simulator's signer and files it straight over HTTP, bypassing the sender's own checks. */
async function fileDirect(doc) {
  const { MIZAN_ETA_CLIENT_ID: id, MIZAN_ETA_CLIENT_SECRET: secret } = sim.env;
  const auth = await fetch(`${sim.url}/connect/token`, {
    method: 'POST', body: 'grant_type=client_credentials',
    headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
  });
  const token = (await auth.json()).access_token;
  const { signatures, ...unsigned } = doc;
  const signed = signatures !== undefined ? doc : { ...unsigned, signatures: [{ type: 'I', value: await (await fetch(`${sim.url}/sign`, { method: 'POST', body: canonical(unsigned) })).text() }] };
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const response = await fetch(`${sim.url}/api/v1.0/documentsubmissions/`, { method: 'POST', headers, body: JSON.stringify({ documents: [signed] }) });
  const body = await response.json();
  const uuid = body.acceptedDocuments?.[0]?.uuid;
  const details = uuid ? await (await fetch(`${sim.url}/api/v1.0/documents/${uuid}/details`, { headers })).json() : null;
  return { status: response.status, body, details };
}

/** The document the sender filed for a fresh invoice, without its signatures, for tests to alter and re-sign. */
async function filedDocument(lines) {
  const ctx = egSetup();
  const id = postInvoice(ctx, lines);
  await submitEtaDocument(sim.env, makeStore(ctx), { id });
  const { signatures: _signatures, ...document } = structuredClone(sim.documents.at(-1).document);
  return document;
}

const stepErrors = (details) => details.validationResults.validationSteps.flatMap((step) => step.error?.innerError ?? []).map((e) => `${e.propertyPath}: ${e.error}`);

test('serialization matches the sample ETA publishes', () => {
  // https://sdk.invoicing.eta.gov.eg/files/one-doc-serialized.json.txt
  const taxTotals = { taxTotals: [{ taxType: 'T1', amount: 477.54 }, { taxType: 'T2', amount: 365.47 }] };
  const expected = '"TAXTOTALS""TAXTOTALS""TAXTYPE""T1""AMOUNT""477.54""TAXTOTALS""TAXTYPE""T2""AMOUNT""365.47"';
  const blanks = { bankAccountIBAN: '', swiftCode: '' };
  for (const serialize of [serializeEta, canonical]) {
    assert.equal(serialize(taxTotals), expected);
    assert.equal(serialize(blanks), '"BANKACCOUNTIBAN""""SWIFTCODE"""');
  }
});

test('an invoice and its credit note are signed, filed and validated', options, async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx, [{ qty: 2, price_unit: 500, name: 'حاسب "محمول" \\ 15"' }, { qty: 3, price_unit: 33.33 }]);
  assert.equal(canonical(buildEta(ctx.db, moveOf(ctx, id)).document), serializeEta(buildEta(ctx.db, moveOf(ctx, id)).document));
  const sent = await submitEtaDocument(sim.env, store, { id });
  assert.equal(sent.state, 'submitted');
  assert.equal((await refreshEtaStatus(sim.env, store, { id })).state, 'valid', moveOf(ctx, id).eta_error);
  assert.equal(moveOf(ctx, id).eta_uuid, sent.uuid);
  await assert.rejects(submitEtaDocument(sim.env, store, { id }), /already been accepted/);

  const credit = creditNote(ctx.db, moveOf(ctx, id), { date: '2026-03-12' });
  ctx.db = postMove(credit.db, credit.id);
  await submitEtaDocument(sim.env, store, { id: credit.id });
  assert.equal((await refreshEtaStatus(sim.env, store, { id: credit.id })).state, 'valid', moveOf(ctx, credit.id).eta_error);
  assert.deepEqual(sim.documents.at(-1).document.references, [sent.uuid]);
});

test('a signature over other content is reported as invalid', options, async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx);
  await submitEtaDocument(sim.env, store, { id });
  const filed = sim.documents.at(-1);
  filed.document = { ...filed.document, receiver: { ...filed.document.receiver, name: 'Someone else' } };
  const result = await refreshEtaStatus(sim.env, store, { id });
  assert.equal(result.state, 'invalid');
  assert.match(moveOf(ctx, id).eta_error, /signature does not match/);
});

test('a lost reply is recovered from the search, without filing twice', options, async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx);
  sim.faults.dropReply = true;
  assert.equal((await submitEtaDocument(sim.env, store, { id })).state, 'unknown');
  await assert.rejects(submitEtaDocument(sim.env, store, { id }), /outcome is unknown/);
  assert.equal((await refreshEtaStatus(sim.env, store, { id })).state, 'valid');
  assert.equal(moveOf(ctx, id).eta_uuid, sim.documents.at(-1).uuid);
  assert.equal(sim.documents.length, 1);
});

test('an expired token is renewed, a pending document stays submitted and an outage is unknown', options, async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx);
  sim.faults.stayPending = true;
  await submitEtaDocument(sim.env, store, { id });
  const tokens = sim.calls.token;
  sim.expireTokens();
  assert.equal((await refreshEtaStatus(sim.env, store, { id })).state, 'submitted');
  assert.equal(sim.calls.token, tokens + 1);
  sim.faults.stayPending = false;
  assert.equal((await refreshEtaStatus(sim.env, store, { id })).state, 'valid');

  sim.faults.unavailable = true;
  const other = postInvoice(ctx);
  assert.equal((await submitEtaDocument(sim.env, store, { id: other })).state, 'unknown');
  const lookup = await refreshEtaStatus(sim.env, store, { id: other });
  assert.deepEqual([lookup.found, lookup.state], [false, 'unknown']);
});

test('a repeated submission, another issuer and wrong credentials are refused without a trace on the invoice', options, async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx);
  const untouched = ctx.db;
  await submitEtaDocument(sim.env, store, { id });
  ctx.db = untouched;
  await assert.rejects(submitEtaDocument(sim.env, store, { id }), /DuplicateSubmission.*Retry-After: \d+/s);
  assert.equal(moveOf(ctx, id).eta_state ?? null, null);

  const other = await startEtaSimulator({ taxpayerId: '555555555' });
  try {
    await assert.rejects(submitEtaDocument({ ...other.env, MIZAN_ETA_TAXPAYER_ID: '123456789' }, store, { id }), /IncorrectSubmitter/);
    await assert.rejects(submitEtaDocument({ ...sim.env, MIZAN_ETA_CLIENT_SECRET: 'wrong-value' }, store, { id }), (error) => /authentication failed/.test(error.message) && !error.message.includes('wrong-value'));
  } finally {
    await other.close();
  }
  assert.equal(moveOf(ctx, id).eta_state ?? null, null);
});

test('a document ETA cannot read is rejected, then accepted once corrected', options, async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx);
  const rejected = await submitEtaDocument({ ...sim.env, MIZAN_ETA_INVOICE_TYPE: 'zz' }, store, { id });
  assert.equal(rejected.state, 'rejected');
  assert.match(moveOf(ctx, id).eta_error, /Unknown document type/);
  await submitEtaDocument(sim.env, store, { id });
  assert.equal((await refreshEtaStatus(sim.env, store, { id })).state, 'valid');
});

test('totalDiscountAmount and taxTotals must agree with the lines', options, async () => {
  const document = await filedDocument([{ qty: 2, price_unit: 500, discount: 10 }, { qty: 1, price_unit: 80 }]);
  assert.ok(document.totalDiscountAmount > 0);
  const good = await fileDirect({ ...document, internalID: `${document.internalID}-ok` });
  assert.equal(good.details.status, 'valid', stepErrors(good.details).join('\n'));

  const discount = await fileDirect({ ...document, internalID: `${document.internalID}-d`, totalDiscountAmount: document.totalDiscountAmount + 1 });
  assert.equal(discount.details.status, 'invalid');
  assert.deepEqual(stepErrors(discount.details), ['totalDiscountAmount: totalDiscountAmount is not the sum of the line discounts']);

  const t1 = document.taxTotals.find((t) => t.taxType === 'T1');
  const wrongTax = await fileDirect({ ...document, internalID: `${document.internalID}-t`, taxTotals: [{ ...t1, amount: t1.amount + 1 }] });
  assert.deepEqual(stepErrors(wrongTax.details), ['taxTotals: taxTotals for T1 is not the sum of the line taxes']);
  const missingTax = await fileDirect({ ...document, internalID: `${document.internalID}-m`, taxTotals: [] });
  assert.deepEqual(stepErrors(missingTax.details), ['taxTotals: taxTotals for T1 is not the sum of the line taxes']);
  const extraTax = await fileDirect({ ...document, internalID: `${document.internalID}-x`, taxTotals: [...document.taxTotals, { taxType: 'T2', amount: 3 }] });
  assert.deepEqual(stepErrors(extraTax.details), ['taxTotals: taxTotals for T2 is not the sum of the line taxes']);
});

test('a credit or debit note without references is invalid', options, async () => {
  const document = await filedDocument();
  for (const documentType of ['c', 'd']) {
    for (const references of [undefined, []]) {
      const { references: _references, ...rest } = document;
      const note = { ...rest, documentType, internalID: `${document.internalID}-${documentType}${references ? '-empty' : ''}`, ...(references ? { references } : {}) };
      const filed = await fileDirect(note);
      assert.equal(filed.status, 202);
      assert.equal(filed.details.status, 'invalid', `${documentType} ${JSON.stringify(references)}`);
      assert.match(stepErrors(filed.details).join('\n'), /references: A referenced document is missing/);
    }
  }
});

test('signatures that are not a list are a structural rejection, not a server error', options, async () => {
  const document = await filedDocument();
  for (const [i, signatures] of ['abc', { type: 'I', value: 'abc' }, 42, true].entries()) {
    const filed = await fileDirect({ ...document, internalID: `${document.internalID}-s${i}`, signatures });
    assert.equal(filed.status, 202, JSON.stringify(signatures));
    assert.deepEqual(filed.body.acceptedDocuments, []);
    assert.equal(filed.body.rejectedDocuments[0].error.details[0].target, 'signatures');
  }
  const withHole = await fileDirect({ ...document, internalID: `${document.internalID}-hole`, signatures: [null, { type: 'I', value: 'not a signature' }] });
  assert.equal(withHole.status, 202);
  assert.equal(withHole.details.status, 'invalid');
  assert.match(stepErrors(withHole.details).join('\n'), /signature does not match/);
});

test('an invoice line that cannot be read is a structural rejection, and later requests still answer', options, async () => {
  const document = await filedDocument([{ qty: 1, price_unit: 100 }]);
  const stored = sim.documents.length;
  for (const line of [null, 'line', { ...document.invoiceLines[0], taxableItems: [null] }, { ...document.invoiceLines[0], taxableItems: 'T1' }]) {
    const { body } = await fileDirect({ ...document, invoiceLines: [line] });
    assert.equal(body.acceptedDocuments.length, 0);
    assert.equal(body.rejectedDocuments[0].error.details[0].target, 'invoiceLines[0]');
  }
  assert.equal(sim.documents.length, stored);
});

test('a simulator that cannot start leaves no signing key behind', options, async () => {
  // Its own temp folder, so simulators other test runs start at the same time do not count.
  const own = mkdtempSync(join(tmpdir(), 'mizan-eta-test-'));
  const names = ['TMPDIR', 'TEMP', 'TMP'];
  const saved = names.map((name) => process.env[name]);
  try {
    for (const name of names) process.env[name] = own;
    await assert.rejects(startEtaSimulator({ openssl, port: Number(new URL(sim.url).port) }), { code: 'EADDRINUSE' });
    assert.deepEqual(readdirSync(own), []);
  } finally {
    names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
    rmSync(own, { recursive: true, force: true });
  }
});

test('a simulator whose process crashes leaves no signing key behind', options, () => {
  const own = mkdtempSync(join(tmpdir(), 'mizan-eta-test-'));
  try {
    const script = `const { startEtaSimulator } = await import(${JSON.stringify(new URL('../scripts/eta-simulator.mjs', import.meta.url).href)}); await startEtaSimulator(); throw new Error('crashed after start');`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TMPDIR: own, TEMP: own, TMP: own }, encoding: 'utf8' });
    assert.match(child.stderr, /crashed after start/);
    assert.deepEqual(readdirSync(own), []);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test('an issue date that does not exist on the calendar is refused', options, async () => {
  const document = await filedDocument();
  for (const dateTimeIssued of ['2026-99-99T00:00:00Z', '2026-02-30T00:00:00Z', '2025-04-31T10:00:00Z', '2025-01-01T24:00:00Z', '9999-12-31T00:00:00Z']) {
    const filed = await fileDirect({ ...document, dateTimeIssued });
    assert.deepEqual(filed.body.acceptedDocuments, [], dateTimeIssued);
    assert.deepEqual(filed.body.rejectedDocuments[0].error.details[0], { code: 'BadArgument', message: 'The issue date must be a past UTC time', target: 'dateTimeIssued' });
  }
});

test('the signer removes its per-call files and its certificate outlives a long-running simulator', options, async () => {
  const before = readdirSync(sim.signerDir).sort();
  assert.deepEqual(before, ['cert.pem', 'key.pem', 'req.cnf']);
  const ctx = egSetup();
  const store = makeStore(ctx);
  const id = postInvoice(ctx);
  await submitEtaDocument(sim.env, store, { id });
  assert.equal((await refreshEtaStatus(sim.env, store, { id })).state, 'valid');
  const { signatures: _signatures, ...document } = sim.documents.at(-1).document;
  const forged = await fileDirect({ ...document, internalID: `${document.internalID}-forged`, signatures: [{ type: 'I', value: 'bm90IGEgc2lnbmF0dXJl' }] });
  assert.equal(forged.details.status, 'invalid');
  assert.deepEqual(readdirSync(sim.signerDir).sort(), before);
  assert.equal(sim.calls.sign, 1);
  const yearsLeft = (Date.parse(sim.signerCertificate().validTo) - Date.now()) / (365 * 86400000);
  assert.ok(yearsLeft > 9, `certificate valid for ${yearsLeft} years`);
});

/** Sends a body in pieces without a content-length (chunked), reading the reply even if the server stops reading; `stall` never ends it. */
function postChunked(url, pieces, { pauseMs = 0, stall = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'content-type': 'text/plain' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    (async () => {
      for (const piece of pieces) {
        if (req.destroyed) return;
        req.write(piece);
        if (pauseMs > 0) await new Promise((r) => { setTimeout(r, pauseMs); });
      }
      if (!stall) req.end();
    })();
  });
}

test('request bodies are bounded before any route, /sign included, and slow requests time out', options, async () => {
  const small = await startEtaSimulator({ openssl, maxBodyBytes: 1024, requestTimeoutMs: 400 });
  try {
    const declared = await fetch(`${small.url}/sign`, { method: 'POST', body: 'x'.repeat(2048) });
    assert.equal(declared.status, 413);
    assert.equal((await declared.json()).error.code, 'MaximumSizeExceeded');
    const streamed = await postChunked(`${small.url}/sign`, Array.from({ length: 8 }, () => 'y'.repeat(300)), { pauseMs: 20 });
    assert.equal(streamed.status, 413);
    assert.equal(JSON.parse(streamed.text).error.code, 'MaximumSizeExceeded');
    const unauthorised = await postChunked(`${small.url}/api/v1.0/documentsubmissions/`, Array.from({ length: 8 }, () => 'z'.repeat(300)), { pauseMs: 20 });
    assert.equal(unauthorised.status, 413);
    assert.equal(small.calls.sign + small.calls.submit, 0);

    const fits = await fetch(`${small.url}/sign`, { method: 'POST', body: 'ok' });
    assert.equal(fits.status, 200);
    assert.equal(small.calls.sign, 1);

    const stalled = await postChunked(`${small.url}/sign`, ['partial'], { stall: true });
    assert.equal(stalled.status, 408);
    assert.equal(small.calls.sign, 1);
  } finally {
    await small.close();
  }
});

test('the default body bound sits above the 1 MiB submission limit, which keeps ETA\'s own answer', options, async () => {
  const token = await fetch(`${sim.url}/connect/token`, {
    method: 'POST', body: 'grant_type=client_credentials',
    headers: { authorization: `Basic ${Buffer.from(`${sim.env.MIZAN_ETA_CLIENT_ID}:${sim.env.MIZAN_ETA_CLIENT_SECRET}`).toString('base64')}` },
  }).then((r) => r.json()).then((r) => r.access_token);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const over = await fetch(`${sim.url}/api/v1.0/documentsubmissions/`, { method: 'POST', headers, body: JSON.stringify({ documents: [{ pad: 'p'.repeat(1024 * 1024) }] }) });
  assert.equal(over.status, 400);
  assert.equal((await over.json()).error.code, 'MaximumSizeExceeded');
  const huge = await postChunked(`${sim.url}/sign`, Array.from({ length: 5 }, () => 'h'.repeat(512 * 1024)));
  assert.equal(huge.status, 413);
  // An upload that goes on for longer than the linger after it was refused still gets its answer.
  const slow = await postChunked(`${sim.url}/sign`, Array.from({ length: 12 }, () => 'h'.repeat(512 * 1024)), { pauseMs: 200 });
  assert.equal(slow.status, 413);
});

test('unsigned version 0.9 documents are filed without a signer, and only on a test address', options, async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const env = { ...sim.env, MIZAN_ETA_SIGNER_URL: '', MIZAN_ETA_UNSIGNED_TEST: '1' };
  for (const url of ['https://api.invoicing.eta.gov.eg', 'https://preprod.example.com', 'https://api.preprod.evil.example', 'http://api.preprod.invoicing.eta.gov.eg']) {
    await assert.rejects(submitEtaDocument({ ...env, MIZAN_ETA_API_URL: url }, makeStore(ctx), { id }), /only be sent to the ETA test environment/, url);
    assert.equal(integrationStatus({ ...env, MIZAN_ETA_API_URL: url }).eta, false, url);
  }
  assert.equal(integrationStatus(env).eta, true);
  assert.equal(moveOf(ctx, id).eta_state ?? null, null);
  await submitEtaDocument(env, makeStore(ctx), { id });
  await refreshEtaStatus(env, makeStore(ctx), { id });
  assert.equal(moveOf(ctx, id).eta_state, 'valid');
  assert.equal(sim.calls.sign, 0);
  assert.equal(sim.documents.at(-1).document.documentTypeVersion, '0.9');
  assert.deepEqual(sim.documents.at(-1).document.signatures, []);
});

test('a version 1.0 document without its signature is still refused', options, async () => {
  const filed = await fileDirect({ ...await filedDocument(), internalID: 'INV/NOSIG', signatures: [] });
  assert.equal(filed.body.rejectedDocuments[0].error.details[0].target, 'signatures');
});
