import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from '../src/seed.js';
import { create, read, search, write } from '../src/orm.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { creditNote, postMove, resetMove } from '../src/models/accounting.js';
import { models } from '../src/models/index.js';
import { createCompany } from '../src/models/company.js';
import { countryIdFor } from '../src/models/country.js';
import { buildEta, downloadEtaJson, recordEtaAcceptance, serializeEta } from '../src/models/etaEg.js';
import { integrationStatus } from './integrations.js';
import { translate } from '../src/i18n.js';
import { clearEtaTokenCache, etaConfig, refreshEtaStatus, submitEtaDocument } from './etaEg.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  clearEtaTokenCache();
});

function egSetup() {
  let db = seed();
  const egp = db.records['res.currency'].find((c) => c.name === 'EGP');
  db = write(db, 'res.currency', egp.id, { active: true });
  const eg = countryIdFor(db, 'EG');
  const res = createCompany(db, {
    name: 'Cairo Trading SAE', vat: '123456789', chart_template: 'eg', currency_id: egp.id, country: 'Egypt',
    street: 'Tahrir St', city: 'Nasr City', eta_activity_code: '4620', eta_branch_id: '0', eta_governate: 'Cairo', eta_building_number: '12',
  });
  db = res.db;
  const co = res.id;
  const state = (db.records['res.country.state'] ?? []).find((s) => s.country_id === eg);
  const make = (model, vals) => {
    const r = create(db, model, vals);
    db = r.db;
    return r.id;
  };
  const buyer = make('res.partner', {
    name: 'Giza Retail LLC', is_company: true, vat: '987654321', country_id: eg,
    state_id: state?.id ?? null, city: 'Dokki', street: 'Nile St', eta_building_number: '5',
  });
  const product = make('product', {
    name: 'Laptop', default_code: 'LP-1', eta_item_type: 'EGS', eta_item_code: 'EG-123456789-LP1', company_id: co,
  });
  const tax = (use, name) => search(db, 'account.tax')
    .find((t) => t.company_id === co && t.type_tax_use === use && t.name === name && t.active !== false).id;
  return { get db() { return db; }, set db(v) { db = v; }, co, eg, egp, buyer, product, tax, make };
}

function postInvoice(ctx, lines = [{ qty: 2, price_unit: 500 }], extra = {}) {
  const prepared = lines.map(({ taxName = 'VAT 14%', ...line }) => models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Laptop', product_id: ctx.product, qty: 1, ...line, tax_ids: [ctx.tax('sale', taxName)] },
    'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co, currency_id: extra.currency_id ?? null },
  ));
  const before = ctx.db;
  const r = create(before, 'account.move', {
    move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10',
    company_id: ctx.co, invoice_line_ids: prepared, ...extra,
  });
  const posted = postMove(r.db, r.id);
  ctx.db = applyDiff(before, diffDb(before, posted), { isAdmin: true, author: 'Accountant' });
  return r.id;
}

const baseEnv = (overrides = {}) => ({
  MIZAN_ETA_CLIENT_ID: 'eta-client-id-secret',
  MIZAN_ETA_CLIENT_SECRET: 'eta-client-secret-value',
  MIZAN_ETA_TAXPAYER_ID: '123456789',
  MIZAN_ETA_SIGNER_URL: 'http://127.0.0.1:18080/sign',
  ...overrides,
});

function makeStore(ctx, { isAdmin = true } = {}) {
  return {
    get: () => ctx.db,
    commit: (next) => {
      // Run through applyDiff so moveGuard and field rules are enforced like server/index.js.
      ctx.db = applyDiff(ctx.db, diffDb(ctx.db, next), { isAdmin, author: 'Accountant' });
    },
  };
}

function mockEtaFetch({ tokenHandler, signerHandler, submitHandler, detailsHandler, searchHandler, recentHandler }) {
  const calls = { token: [], signer: [], submit: [], details: [], search: [], recent: [] };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/connect/token')) {
      calls.token.push({ url: u, init });
      return tokenHandler(u, init, calls.token.length);
    }
    if (u.includes('/sign')) {
      calls.signer.push({ url: u, init });
      return signerHandler(u, init, calls.signer.length);
    }
    if (u.includes('/api/v1.0/documentsubmissions/')) {
      calls.submit.push({ url: u, init });
      return submitHandler(u, init, calls.submit.length);
    }
    if (searchHandler && u.includes('/documents/search')) {
      calls.search.push({ url: u, init });
      return searchHandler(u, init, calls.search.length);
    }
    if (recentHandler && u.includes('/documents/recent')) {
      calls.recent.push({ url: u, init });
      return recentHandler(u, init, calls.recent.length);
    }
    if (detailsHandler && /\/documents\//.test(u)) {
      calls.details.push({ url: u, init });
      return detailsHandler(u, init, calls.details.length);
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };
  return calls;
}

const jsonResponse = (body, status = 200, headers = {}) => new Response(
  JSON.stringify(body),
  { status, headers: { 'content-type': 'application/json', ...headers } },
);

test('ETA submit: invoice accepted writes UUID, long ID, submission UUID, accepted parties, clears error, and sends exact serialized string to signer', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const moveBefore = read(ctx.db, 'account.move', id);
  const { document } = buildEta(ctx.db, moveBefore);
  const expectedSerialized = serializeEta(document);

  const calls = mockEtaFetch({
    tokenHandler: (_u, init) => {
      const expectedAuth = `Basic ${Buffer.from('eta-client-id-secret:eta-client-secret-value').toString('base64')}`;
      assert.equal(init.headers.Authorization, expectedAuth);
      assert.match(String(init.body), /grant_type=client_credentials/);
      assert.match(String(init.body), /scope=InvoicingAPI/);
      return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
    },
    signerHandler: (_u, init) => {
      assert.equal(init.body, expectedSerialized);
      return new Response('BASE64CADESSIG==', { status: 200 });
    },
    submitHandler: (_u, init) => {
      assert.equal(init.headers.Authorization, 'Bearer tok-1');
      const payload = JSON.parse(init.body);
      assert.equal(payload.documents.length, 1);
      assert.deepEqual(payload.documents[0].signatures, [{ type: 'I', value: 'BASE64CADESSIG==' }]);
      return jsonResponse({
        submissionUUID: 'SUB-UUID-12345',
        acceptedDocuments: [{ uuid: 'abcdefghijklmnopqrstuvwxyz', longId: 'LONG-ID-999', internalId: document.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  const out = await submitEtaDocument(baseEnv(), makeStore(ctx), { id });
  assert.equal(out.accepted, true);
  assert.equal(calls.token.length, 1);
  assert.equal(calls.signer.length, 1);
  assert.equal(calls.submit.length, 1);
  assert.match(calls.token[0].url, /^https:\/\/id\.preprod\.eta\.gov\.eg\/connect\/token$/);
  assert.match(calls.submit[0].url, /^https:\/\/api\.preprod\.invoicing\.eta\.gov\.eg\/api\/v1\.0\/documentsubmissions\/$/);

  const saved = read(ctx.db, 'account.move', id);
  assert.equal(saved.eta_state, 'submitted');
  assert.equal(saved.eta_env, 'https://api.preprod.invoicing.eta.gov.eg');
  assert.equal(saved.eta_attempt_id ?? null, null);
  assert.equal(saved.eta_uuid, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(saved.eta_long_id, 'LONG-ID-999');
  assert.equal(saved.eta_submission_uuid, 'SUB-UUID-12345');
  assert.equal(saved.eta_error ?? null, null);
  assert.deepEqual(JSON.parse(saved.eta_accepted_parties), {
    issuer: document.issuer,
    receiver: document.receiver,
    taxpayerActivityCode: document.taxpayerActivityCode,
  });
});

test('ETA submit: token caching reuses valid token, refreshes expired token, and retries once on 401', async () => {
  const ctx = egSetup();
  const id1 = postInvoice(ctx);
  const id2 = postInvoice(ctx);
  const id3 = postInvoice(ctx);

  let tokenSeq = 0;
  let force401Once = false;
  const calls = mockEtaFetch({
    tokenHandler: () => {
      tokenSeq += 1;
      const expiresIn = tokenSeq === 1 ? 3600 : tokenSeq === 2 ? 0 : 3600;
      return jsonResponse({ access_token: `tok-${tokenSeq}`, expires_in: expiresIn });
    },
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      if (force401Once) {
        force401Once = false;
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }
      return jsonResponse({
        submissionUUID: `SUB-${doc.internalID}`,
        acceptedDocuments: [{ uuid: `${String(tokenSeq).padStart(2, '0')}BCDEFGHIJKLMNOPQRSTUVWXY`, longId: `LONG-${doc.internalID}`, internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  const env = baseEnv();
  const store = makeStore(ctx);

  // First submit fetches token #1.
  await submitEtaDocument(env, store, { id: id1 });
  assert.equal(calls.token.length, 1);

  // Second submit reuses cached token #1.
  await submitEtaDocument(env, store, { id: id2 });
  assert.equal(calls.token.length, 1);
  assert.equal(calls.submit[1].init.headers.Authorization, 'Bearer tok-1');

  // Simulate expired token -> refreshes to token #2 (which returns expires_in: 0, so next call refreshes too).
  clearEtaTokenCache();
  await submitEtaDocument(env, store, { id: id3 });
  assert.equal(calls.token.length, 2);
  assert.equal(calls.submit[2].init.headers.Authorization, 'Bearer tok-2');

  // Token #2 had expires_in: 0, so it is already expired and fetches token #3 before submit;
  // then simulate 401 on submit -> drops cache, fetches token #4, retries once.
  const id4 = postInvoice(ctx);
  force401Once = true;
  await submitEtaDocument(env, store, { id: id4 });
  assert.equal(calls.token.length, 4);
  assert.equal(calls.submit.at(-1).init.headers.Authorization, 'Bearer tok-4');
  assert.equal(read(ctx.db, 'account.move', id4).eta_uuid, '04BCDEFGHIJKLMNOPQRSTUVWXY');
});

test('ETA submit: rejected document writes eta_error only and accepted resubmit clears eta_error', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  let rejectNext = true;

  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-1', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      if (rejectNext) {
        return jsonResponse({
          submissionUUID: 'SUB-REJ-1',
          acceptedDocuments: [],
          rejectedDocuments: [{
            internalId: doc.internalID,
            error: {
              code: 'CF321',
              message: 'Validation error',
              target: 'invoiceLines[0]',
              details: [{ code: 'CF322', message: 'Invalid item code', propertyPath: 'itemCode' }],
            },
          }],
        }, 202);
      }
      return jsonResponse({
        submissionUUID: 'SUB-ACC-2',
        acceptedDocuments: [{ uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', longId: 'LONG-OK', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  const env = baseEnv();
  const store = makeStore(ctx);
  const rej = await submitEtaDocument(env, store, { id });
  assert.equal(rej.accepted, false);

  const afterReject = read(ctx.db, 'account.move', id);
  assert.match(afterReject.eta_error, /CF321/);
  assert.match(afterReject.eta_error, /Validation error/);
  assert.match(afterReject.eta_error, /Invalid item code/);
  assert.equal(afterReject.eta_uuid ?? null, null);
  assert.equal(afterReject.eta_long_id ?? null, null);
  assert.equal(afterReject.eta_submission_uuid ?? null, null);
  assert.equal(afterReject.eta_accepted_parties ?? null, null);

  rejectNext = false;
  await submitEtaDocument(env, store, { id });
  const afterAccept = read(ctx.db, 'account.move', id);
  assert.equal(afterAccept.eta_uuid, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(afterAccept.eta_long_id, 'LONG-OK');
  assert.equal(afterAccept.eta_submission_uuid, 'SUB-ACC-2');
  assert.equal(afterAccept.eta_error, null);
});

test('ETA submit: credit note (out_refund) submits with original invoice UUID reference', async () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const { document: invDoc } = buildEta(ctx.db, read(ctx.db, 'account.move', invId));
  ctx.db = write(ctx.db, 'account.move', invId, {
    eta_uuid: 'INV12345678901234567890123',
    eta_accepted_parties: JSON.stringify({ issuer: invDoc.issuer, receiver: invDoc.receiver, taxpayerActivityCode: invDoc.taxpayerActivityCode }),
  });
  const cnRes = creditNote(ctx.db, read(ctx.db, 'account.move', invId), { date: '2026-03-12', post: true });
  ctx.db = cnRes.db ?? cnRes;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === invId && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);

  let submittedDoc = null;
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-cn', expires_in: 3600 }),
    signerHandler: () => new Response('CN-SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      submittedDoc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-CN-1',
        acceptedDocuments: [{ uuid: 'CN123456789012345678901234', longId: 'LONG-CN', internalId: submittedDoc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  await submitEtaDocument(baseEnv(), makeStore(ctx), { id: refund.id });
  assert.equal(submittedDoc.documentType, 'c');
  assert.deepEqual(submittedDoc.references, ['INV12345678901234567890123']);
  assert.equal(read(ctx.db, 'account.move', refund.id).eta_uuid, 'CN123456789012345678901234');
});

test('ETA submit: 422 duplicate, 400 bad structure, signer down, and token down throw and leave db unchanged', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const snapshotBefore = JSON.stringify(ctx.db);

  // 422 DuplicateSubmission mentions Retry-After
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse(
      { error: { code: 'DuplicateSubmission', message: 'Duplicate submission' } },
      422,
      { 'Retry-After': '120' },
    ),
  });
  await assert.rejects(submitEtaDocument(baseEnv(), makeStore(ctx), { id }), /Retry-After.*120/);
  assert.equal(JSON.stringify(ctx.db), snapshotBefore);

  // 400 BadStructure
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse({ error: { code: 'BadStructure', message: 'Invalid JSON structure' } }, 400),
  });
  await assert.rejects(submitEtaDocument(baseEnv(), makeStore(ctx), { id }), /BadStructure|400/);
  assert.equal(JSON.stringify(ctx.db), snapshotBefore);

  // Signer down
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok', expires_in: 3600 }),
    signerHandler: () => new Response('USB token not found', { status: 503 }),
    submitHandler: () => jsonResponse({}, 202),
  });
  await assert.rejects(submitEtaDocument(baseEnv(), makeStore(ctx), { id }), /sign/i);
  assert.equal(JSON.stringify(ctx.db), snapshotBefore);

  // Token endpoint down
  clearEtaTokenCache();
  mockEtaFetch({
    tokenHandler: () => { throw new Error('ECONNREFUSED'); },
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse({}, 202),
  });
  await assert.rejects(submitEtaDocument(baseEnv(), makeStore(ctx), { id }), /ECONNREFUSED|authentication/i);
  assert.equal(JSON.stringify(ctx.db), snapshotBefore);
});

test('ETA submit: refuses draft move, vendor bill, non-Egyptian company, existing eta_uuid, buildEta errors, and mismatched taxpayer id', async () => {
  const ctx = egSetup();
  const store = makeStore(ctx);
  const env = baseEnv();

  // Draft move
  const draft = create(ctx.db, 'account.move', { move_type: 'out_invoice', partner_id: ctx.buyer, company_id: ctx.co, invoice_line_ids: [] });
  ctx.db = draft.db;
  await assert.rejects(submitEtaDocument(env, store, { id: draft.id }), /Post the document/);

  // Vendor bill
  const billPrepared = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Laptop', product_id: ctx.product, qty: 1, price_unit: 100, tax_ids: [ctx.tax('purchase', 'VAT 14%')] },
    'tax_ids', ctx.db, { move_type: 'in_invoice', company_id: ctx.co },
  );
  const bill = create(ctx.db, 'account.move', {
    move_type: 'in_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10',
    company_id: ctx.co, invoice_line_ids: [billPrepared],
  });
  ctx.db = postMove(bill.db, bill.id);
  await assert.rejects(submitEtaDocument(env, store, { id: bill.id }), /Only customer invoices and credit notes/);

  // Non-Egyptian company (e.g. UAE company)
  const aeCo = createCompany(ctx.db, { name: 'Dubai Trading LLC', chart_template: 'ae', currency_id: ctx.egp.id, country: 'United Arab Emirates' });
  ctx.db = aeCo.db;
  const aeLine = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Service', qty: 1, price_unit: 100, tax_ids: [] },
    'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: aeCo.id },
  );
  const aeInv = create(ctx.db, 'account.move', {
    move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10',
    company_id: aeCo.id, invoice_line_ids: [aeLine],
  });
  ctx.db = postMove(aeInv.db, aeInv.id);
  await assert.rejects(submitEtaDocument(env, store, { id: aeInv.id }), /Egyptian companies/);

  // Already has eta_uuid
  const acceptedInvId = postInvoice(ctx);
  ctx.db = write(ctx.db, 'account.move', acceptedInvId, { eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  await assert.rejects(submitEtaDocument(env, store, { id: acceptedInvId }), /already been accepted/);

  // buildEta errors (missing eta_activity_code)
  const errInvId = postInvoice(ctx);
  ctx.db = write(ctx.db, 'res.company', ctx.co, { eta_activity_code: '' });
  await assert.rejects(submitEtaDocument(env, store, { id: errInvId }), /Cannot submit to ETA/);
  ctx.db = write(ctx.db, 'res.company', ctx.co, { eta_activity_code: '4620' });

  // Second company whose VAT differs from MIZAN_ETA_TAXPAYER_ID
  const secondCo = createCompany(ctx.db, {
    name: 'Alex Trading SAE', vat: '555666777', chart_template: 'eg', currency_id: ctx.egp.id, country: 'Egypt',
    street: 'Corniche', city: 'Alexandria', eta_activity_code: '4620', eta_branch_id: '0', eta_governate: 'Alexandria', eta_building_number: '9',
  });
  ctx.db = secondCo.db;
  const prod2 = ctx.make('product', { name: 'Desk', eta_item_type: 'EGS', eta_item_code: 'EG-555666777-D1', company_id: secondCo.id });
  const tax2 = search(ctx.db, 'account.tax').find((t) => t.company_id === secondCo.id && t.type_tax_use === 'sale' && t.name === 'VAT 14%').id;
  const line2 = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Desk', product_id: prod2, qty: 1, price_unit: 200, tax_ids: [tax2] },
    'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: secondCo.id },
  );
  const inv2 = create(ctx.db, 'account.move', {
    move_type: 'out_invoice', partner_id: ctx.buyer, invoice_date: '2026-03-10', date: '2026-03-10',
    company_id: secondCo.id, invoice_line_ids: [line2],
  });
  ctx.db = postMove(inv2.db, inv2.id);
  await assert.rejects(submitEtaDocument(env, store, { id: inv2.id }), /taxpayer ID/i);
});

test('ETA submit: secrets never appear in thrown errors or in the db', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const env = baseEnv({
    MIZAN_ETA_CLIENT_ID: 'SECRET-CID-9988',
    MIZAN_ETA_CLIENT_SECRET: 'TOP-SECRET-XYZ-7766',
  });
  const store = makeStore(ctx);

  // Token endpoint failure echoing secrets must not leak them.
  mockEtaFetch({
    tokenHandler: () => new Response('invalid client SECRET-CID-9988 TOP-SECRET-XYZ-7766', { status: 401 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse({}, 202),
  });
  let errMsg = '';
  try {
    await submitEtaDocument(env, store, { id });
  } catch (e) {
    errMsg = e.message;
  }
  assert.ok(errMsg);
  assert.ok(!errMsg.includes('SECRET-CID-9988'));
  assert.ok(!errMsg.includes('TOP-SECRET-XYZ-7766'));

  // Successful submission never stores credentials or bearer token in db.
  clearEtaTokenCache();
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'BEARER-SECRET-TOKEN-5544', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-SEC-1',
        acceptedDocuments: [{ uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', longId: 'LONG-SEC', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });
  await submitEtaDocument(env, store, { id });
  const serializedDb = JSON.stringify(ctx.db);
  assert.ok(!serializedDb.includes('SECRET-CID-9988'));
  assert.ok(!serializedDb.includes('TOP-SECRET-XYZ-7766'));
  assert.ok(!serializedDb.includes('BEARER-SECRET-TOKEN-5544'));
});

test('ETA config & integrationStatus: eta is false when any required env var is missing, and unconfirmed options are configurable', () => {
  const full = baseEnv();
  assert.equal(integrationStatus(full).eta, true);
  for (const key of ['MIZAN_ETA_CLIENT_ID', 'MIZAN_ETA_CLIENT_SECRET', 'MIZAN_ETA_TAXPAYER_ID', 'MIZAN_ETA_SIGNER_URL']) {
    const missing = { ...full };
    delete missing[key];
    assert.equal(integrationStatus(missing).eta, false, `missing ${key}`);
    assert.equal(integrationStatus({ ...full, [key]: '   ' }).eta, false, `blank ${key}`);
  }
  const defaults = etaConfig(full);
  assert.equal(defaults.idUrl, 'https://id.preprod.eta.gov.eg');
  assert.equal(defaults.apiUrl, 'https://api.preprod.invoicing.eta.gov.eg');
  assert.equal(defaults.signatureKey, 'type');
  assert.equal(defaults.signatureType, 'I');

  const prod = etaConfig({
    ...full,
    MIZAN_ETA_ID_URL: 'https://id.eta.gov.eg/',
    MIZAN_ETA_API_URL: 'https://api.invoicing.eta.gov.eg/',
    MIZAN_ETA_SIGNATURE_KEY: 'signatureType',
    MIZAN_ETA_SIGNATURE_TYPE: 'S',
    MIZAN_ETA_INVOICE_TYPE: 'I',
    MIZAN_ETA_CREDIT_TYPE: 'C',
  });
  assert.equal(prod.idUrl, 'https://id.eta.gov.eg');
  assert.equal(prod.apiUrl, 'https://api.invoicing.eta.gov.eg');
  assert.equal(prod.signatureKey, 'signatureType');
  assert.equal(prod.signatureType, 'S');
  assert.equal(prod.invoiceType, 'I');
  assert.equal(prod.creditType, 'C');
});

test('ETA submit: configurable unconfirmed documentType and signature key/type are applied consistently to serialized string and submission', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const { document } = buildEta(ctx.db, read(ctx.db, 'account.move', id));
  const expectedSerialized = serializeEta({ ...document, documentType: 'I' });

  let signedBody = null;
  let submittedDoc = null;
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-cfg', expires_in: 3600 }),
    signerHandler: (_u, init) => {
      signedBody = init.body;
      return new Response(JSON.stringify({ signature: 'CFG-SIG' }), { status: 200 });
    },
    submitHandler: (_u, init) => {
      submittedDoc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-CFG',
        acceptedDocuments: [{ uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', longId: 'LONG-CFG', internalId: submittedDoc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  await submitEtaDocument(
    baseEnv({
      MIZAN_ETA_ID_URL: 'https://id.eta.gov.eg',
      MIZAN_ETA_API_URL: 'https://api.invoicing.eta.gov.eg',
      MIZAN_ETA_INVOICE_TYPE: 'I',
      MIZAN_ETA_SIGNATURE_KEY: 'signatureType',
      MIZAN_ETA_SIGNATURE_TYPE: 'i',
    }),
    makeStore(ctx),
    { id },
  );
  assert.equal(signedBody, expectedSerialized);
  assert.equal(submittedDoc.documentType, 'I');
  assert.deepEqual(submittedDoc.signatures, [{ signatureType: 'i', value: 'CFG-SIG' }]);
});

test('ETA fallback: manual downloadEtaJson + recordEtaAcceptance still works on a move never auto-submitted', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const dl = downloadEtaJson(ctx.db, id);
  ctx.db = dl.db;
  const rec = recordEtaAcceptance(ctx.db, read(ctx.db, 'account.move', id), { eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  ctx.db = rec.db;
  const saved = read(ctx.db, 'account.move', id);
  assert.equal(saved.eta_uuid, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(saved.eta_long_id ?? null, null);
  assert.equal(saved.eta_submission_uuid ?? null, null);
  assert.equal(saved.eta_error ?? null, null);
});

test('ETA UI metadata: account.move exposes Send to ETA only when integrations.eta is active and move has no eta_uuid', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const move = () => read(ctx.db, 'account.move', id);
  const btn = models['account.move'].form.buttons.find((b) => b.label === 'Send to ETA');
  assert.ok(btn);
  assert.equal(btn.server, '/api/integrations/eta-submit');
  assert.equal(btn.requires, 'eta');
  assert.equal(btn.when(move(), ctx.db, { integrations: { eta: false } }), false);
  assert.equal(btn.when(move(), ctx.db, null), false);
  assert.equal(btn.when(move(), ctx.db, { integrations: { eta: true } }), true);
  ctx.db = write(ctx.db, 'account.move', id, { eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' });
  assert.equal(btn.when(move(), ctx.db, { integrations: { eta: true } }), false);

  for (const name of ['eta_long_id', 'eta_submission_uuid', 'eta_error']) {
    const field = models['account.move'].fields[name];
    assert.ok(field, name);
    assert.equal(field.readonly, true);
    assert.equal(field.copy, false);
  }
});

test('ETA guard: the long ID and submission UUID change only together with the ETA UUID', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const store = makeStore(ctx, { isAdmin: false });
  for (const field of ['eta_long_id', 'eta_submission_uuid']) {
    assert.throws(() => store.commit(write(ctx.db, 'account.move', id, { [field]: 'FORGED' })), /change only with the ETA UUID/);
  }
});

test('ETA async status: submitted invoice blocks credit notes until Refresh ETA Status confirms Valid, and Invalid allows resubmission', async () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const store = makeStore(ctx);
  let docStatus = 'Submitted';
  let validationSteps = [];

  const calls = mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-async', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-ASYNC-1',
        acceptedDocuments: [{ uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', longId: 'LONG-1', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
    detailsHandler: () => jsonResponse({
      uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      longId: 'LONG-1',
      submissionUUID: 'SUB-ASYNC-1',
      status: docStatus,
      validationResults: { status: docStatus, validationSteps },
    }),
  });

  await submitEtaDocument(baseEnv(), store, { id: invId });
  assert.equal(read(ctx.db, 'account.move', invId).eta_state, 'submitted');

  const cnRes = creditNote(ctx.db, read(ctx.db, 'account.move', invId), { date: '2026-03-12', post: true });
  ctx.db = cnRes.db ?? cnRes;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === invId && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);

  // Credit note cannot reference a merely submitted (unvalidated) invoice.
  await assert.rejects(submitEtaDocument(baseEnv(), store, { id: refund.id }), /validated by ETA/);

  // Refreshing while ETA returns Invalid records eta_state=invalid and validation errors, still blocking credit notes.
  docStatus = 'Invalid';
  validationSteps = [{ name: 'Step1', status: 'Invalid', error: { errorCode: 'E101', error: 'Bad tax subtype' } }];
  const invalidRes = await refreshEtaStatus(baseEnv({ MIZAN_ETA_DOCUMENT_STATUS_PATH: '/api/v1.0/documents/{uuid}/raw' }), store, { id: invId });
  assert.equal(invalidRes.state, 'invalid');
  assert.match(calls.details[0].url, /\/api\/v1\.0\/documents\/ABCDEFGHIJKLMNOPQRSTUVWXYZ\/raw$/);
  const afterInvalid = read(ctx.db, 'account.move', invId);
  assert.equal(afterInvalid.eta_state, 'invalid');
  assert.match(afterInvalid.eta_error, /E101.*Bad tax subtype/);
  await assert.rejects(submitEtaDocument(baseEnv(), store, { id: refund.id }), /validated by ETA/);

  // Send to ETA is available again for invalid documents and resubmits cleanly.
  const sendBtn = models['account.move'].form.buttons.find((b) => b.label === 'Send to ETA');
  assert.equal(sendBtn.when(afterInvalid, ctx.db, { integrations: { eta: true } }), true);
  await submitEtaDocument(baseEnv(), store, { id: invId });

  // Once ETA confirms Valid, credit note submission succeeds.
  docStatus = 'Valid';
  validationSteps = [];
  const validRes = await refreshEtaStatus(baseEnv(), store, { id: invId });
  assert.equal(validRes.state, 'valid');
  assert.equal(read(ctx.db, 'account.move', invId).eta_error ?? null, null);
  await submitEtaDocument(baseEnv(), store, { id: refund.id });
  assert.equal(read(ctx.db, 'account.move', refund.id).eta_state, 'submitted');
});

test('ETA concurrency: overlapping submissions on the same invoice send only one POST and block concurrent reset', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const store = makeStore(ctx);
  let releasePost;
  const postStarted = new Promise((resolve) => {
    const origReady = resolve;
    globalThis.__etaTestPostReady = origReady;
  });

  const calls = mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-conc', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: async (_u, init) => {
      globalThis.__etaTestPostReady();
      await new Promise((r) => { releasePost = r; });
      const doc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-CONC',
        acceptedDocuments: [{ uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', longId: 'LONG-CONC', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  const first = submitEtaDocument(baseEnv(), store, { id });
  await postStarted;
  delete globalThis.__etaTestPostReady;

  assert.equal(read(ctx.db, 'account.move', id).eta_state, 'submitting');
  await assert.rejects(submitEtaDocument(baseEnv(), store, { id }), /already in progress/);
  assert.throws(() => recordEtaAcceptance(ctx.db, read(ctx.db, 'account.move', id), { eta_uuid: 'ZYXWVUTSRQPONMLKJIHGFEDCBA' }), /already in progress/);
  const reset = models['account.move'].form.buttons.find((b) => b.label === 'Reset to Draft');
  assert.throws(() => store.commit(reset.run(ctx.db, read(ctx.db, 'account.move', id)).db), /accepted by ETA cannot be reset/);

  releasePost();
  const out = await first;
  assert.equal(out.accepted, true);
  assert.equal(calls.submit.length, 1);
  assert.equal(calls.signer.length, 1);
  assert.equal(read(ctx.db, 'account.move', id).eta_state, 'submitted');
});

test('ETA restore safety: a database restore during a delayed POST cannot apply the response to the restored invoice', async () => {
  const ctx1 = egSetup();
  const id = postInvoice(ctx1);
  const ctx2 = egSetup();
  const id2 = postInvoice(ctx2, [{ qty: 3, price_unit: 999 }]);
  assert.equal(id2, id);

  // Mirror server/index.js storeFor(opts) + startEpoch guard.
  let liveDb = ctx1.db;
  let epoch = 1;
  const sameEpoch = (at) => {
    if (at !== epoch) throw new Error('The data was restored while this was running; nothing was saved, reload and try again');
  };
  const makeEpochStore = () => {
    let base = liveDb;
    let at = epoch;
    const startEpoch = epoch;
    return {
      get: () => { sameEpoch(startEpoch); base = liveDb; at = epoch; return base; },
      commit: (next) => {
        sameEpoch(startEpoch);
        sameEpoch(at);
        liveDb = applyDiff(liveDb, diffDb(base, next), { isAdmin: true, author: 'Accountant' });
        base = liveDb;
      },
      check: () => sameEpoch(startEpoch),
    };
  };

  let releasePost;
  const postStarted = new Promise((r) => { globalThis.__etaRestoreReady = r; });
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-res', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: async (_u, init) => {
      globalThis.__etaRestoreReady();
      await new Promise((r) => { releasePost = r; });
      const doc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-RESTORE',
        acceptedDocuments: [{ uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', longId: 'LONG-RESTORE', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });

  const pending = submitEtaDocument(baseEnv(), makeEpochStore(), { id });
  await postStarted;
  delete globalThis.__etaRestoreReady;

  // Simulate /api/restore replacing liveDb with ctx2.db and bumping epoch while ETA POST is in flight.
  liveDb = ctx2.db;
  epoch = 2;
  releasePost();

  await assert.rejects(pending, /data was restored while this was running/);
  const restoredMove = read(liveDb, 'account.move', id);
  assert.equal(restoredMove.eta_uuid ?? null, null);
  assert.equal(restoredMove.eta_state ?? null, null);
});

test('ETA lost reply: timeout or unreadable response saves unknown state, blocks resubmit, and recovers via Refresh ETA Status', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const store = makeStore(ctx);
  const internalId = read(ctx.db, 'account.move', id).name;

  const calls = mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-lost', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => { throw new Error('ETIMEDOUT'); },
    searchHandler: () => jsonResponse({
      result: [{
        uuid: 'RECOVERED12345678901234567',
        longId: 'LONG-REC',
        submissionUUID: 'SUB-REC',
        internalID: internalId,
        issuerId: '123456789',
        status: 'Valid',
      }],
      metadata: { continuationToken: 'EndofResultSet' },
    }),
    detailsHandler: () => jsonResponse({
      uuid: 'RECOVERED12345678901234567',
      longId: 'LONG-REC',
      submissionUUID: 'SUB-REC',
      status: 'Valid',
    }),
  });

  const lost = await submitEtaDocument(baseEnv(), store, { id });
  assert.equal(lost.accepted, false);
  assert.equal(lost.unknown, true);
  assert.equal(lost.state, 'unknown');

  const afterLost = read(ctx.db, 'account.move', id);
  assert.equal(afterLost.eta_state, 'unknown');
  assert.match(afterLost.eta_error, /ETIMEDOUT/);
  assert.equal(models['account.move'].form.buttons.find((b) => b.label === 'Send to ETA').when(afterLost, ctx.db, { integrations: { eta: true } }), false);
  assert.equal(models['account.move'].form.buttons.find((b) => b.label === 'Refresh ETA Status').when(afterLost, ctx.db, { integrations: { eta: true } }), true);

  // Blind resubmit is blocked while outcome is unknown.
  await assert.rejects(submitEtaDocument(baseEnv(), store, { id }), /outcome is unknown; refresh status/);
  assert.equal(calls.submit.length, 1);

  // Refresh recovers the UUID by internalId and updates status to valid.
  const recovered = await refreshEtaStatus(baseEnv(), store, { id });
  assert.equal(recovered.state, 'valid');
  const afterRec = read(ctx.db, 'account.move', id);
  assert.equal(afterRec.eta_state, 'valid');
  assert.equal(afterRec.eta_uuid, 'RECOVERED12345678901234567');
  assert.equal(afterRec.eta_long_id, 'LONG-REC');
  assert.equal(afterRec.eta_submission_uuid, 'SUB-REC');
  assert.equal(afterRec.eta_error ?? null, null);
});

test('ETA environments: preprod filings do not block prod submissions and credit notes reject cross-environment origins', async () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const store = makeStore(ctx);

  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-env', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      const isProd = new URL(u).host === 'api.invoicing.eta.gov.eg';
      return jsonResponse({
        submissionUUID: isProd ? 'SUB-PROD' : 'SUB-PREPROD',
        acceptedDocuments: [{
          uuid: isProd ? 'PROD1234567890123456789012' : 'PREP1234567890123456789012',
          longId: isProd ? 'LONG-PROD' : 'LONG-PREPROD',
          internalId: doc.internalID,
        }],
        rejectedDocuments: [],
      }, 202);
    },
    detailsHandler: () => jsonResponse({ status: 'Valid' }),
  });

  // File and validate in preprod.
  await submitEtaDocument(baseEnv(), store, { id: invId });
  await refreshEtaStatus(baseEnv(), store, { id: invId });
  assert.equal(read(ctx.db, 'account.move', invId).eta_env, 'https://api.preprod.invoicing.eta.gov.eg');

  // Switch to prod: refreshing preprod filing in prod refuses; credit note refuses preprod origin in prod.
  const prodEnv = baseEnv({ MIZAN_ETA_ID_URL: 'https://id.eta.gov.eg', MIZAN_ETA_API_URL: 'https://api.invoicing.eta.gov.eg' });
  await assert.rejects(refreshEtaStatus(prodEnv, store, { id: invId }), /different ETA environment/);

  const cnRes = creditNote(ctx.db, read(ctx.db, 'account.move', invId), { date: '2026-03-12', post: true });
  ctx.db = cnRes.db ?? cnRes;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === invId && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  await assert.rejects(submitEtaDocument(prodEnv, store, { id: refund.id }), /different ETA environment/);

  // Re-submitting the invoice in prod succeeds and updates eta_env, allowing the prod credit note after validation.
  await submitEtaDocument(prodEnv, store, { id: invId });
  assert.equal(read(ctx.db, 'account.move', invId).eta_env, 'https://api.invoicing.eta.gov.eg');
  assert.equal(read(ctx.db, 'account.move', invId).eta_uuid, 'PROD1234567890123456789012');
  await refreshEtaStatus(prodEnv, store, { id: invId });
  await submitEtaDocument(prodEnv, store, { id: refund.id });
  assert.equal(read(ctx.db, 'account.move', refund.id).eta_env, 'https://api.invoicing.eta.gov.eg');
});

test('ETA manual corrections: recordEtaAcceptance clears or preserves automatic fields consistently', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const store = makeStore(ctx);

  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-man', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      return jsonResponse({
        submissionUUID: 'SUB-OLD',
        acceptedDocuments: [{ uuid: 'OLD12345678901234567890123', longId: 'LONG-OLD', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
  });
  await submitEtaDocument(baseEnv(), store, { id });

  // Keeping the same UUID unchanged preserves server-tracked status, longId, submissionUUID, and env (does not validate).
  ctx.db = applyDiff(ctx.db, diffDb(ctx.db, recordEtaAcceptance(ctx.db, read(ctx.db, 'account.move', id), { eta_uuid: 'OLD12345678901234567890123' }).db), { isAdmin: true, author: 'Manager' });
  const kept = read(ctx.db, 'account.move', id);
  assert.equal(kept.eta_long_id, 'LONG-OLD');
  assert.equal(kept.eta_submission_uuid, 'SUB-OLD');
  assert.equal(kept.eta_state, 'submitted');

  // Opening and saving the prefilled wizard on a submitted invoice does not unlock credit notes.
  const cnRes = creditNote(ctx.db, kept, { date: '2026-03-12', post: true });
  ctx.db = cnRes.db ?? cnRes;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === id && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  assert.ok(buildEta(ctx.db, read(ctx.db, 'account.move', refund.id)).errors.some((e) => /validated by ETA/.test(e)));

  // Replacing UUID clears stale longId, submissionUUID, and env.
  ctx.db = applyDiff(ctx.db, diffDb(ctx.db, recordEtaAcceptance(ctx.db, kept, { eta_uuid: 'NEW12345678901234567890123' }).db), { isAdmin: true, author: 'Manager' });
  const replaced = read(ctx.db, 'account.move', id);
  assert.equal(replaced.eta_uuid, 'NEW12345678901234567890123');
  assert.equal(replaced.eta_long_id ?? null, null);
  assert.equal(replaced.eta_submission_uuid ?? null, null);
  assert.equal(replaced.eta_env ?? null, null);
  assert.equal(replaced.eta_state, 'valid');

  // Clearing UUID clears all ETA fields.
  ctx.db = applyDiff(ctx.db, diffDb(ctx.db, recordEtaAcceptance(ctx.db, replaced, { eta_uuid: '' }).db), { isAdmin: true, author: 'Manager' });
  const cleared = read(ctx.db, 'account.move', id);
  assert.equal(cleared.eta_uuid ?? null, null);
  assert.equal(cleared.eta_state ?? null, null);
  assert.equal(cleared.eta_accepted_parties ?? null, null);
});

test('ETA guard: ordinary invoice editors cannot spoof eta_error, eta_state, eta_env, or fabricated IDs with a first UUID', () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const editorStore = makeStore(ctx, { isAdmin: false });

  for (const [field, val] of [
    ['eta_error', 'Fake ETA error'],
    ['eta_state', 'valid'],
    ['eta_env', 'https://api.invoicing.eta.gov.eg'],
    ['eta_long_id', 'FORGED-LONG'],
    ['eta_submission_uuid', 'FORGED-SUB'],
  ]) {
    const forged = {
      ...ctx.db,
      records: {
        ...ctx.db.records,
        'account.move': ctx.db.records['account.move'].map((m) => (m.id === id ? { ...m, [field]: val } : m)),
      },
    };
    assert.throws(() => editorStore.commit(forged), /change only with the ETA UUID/);
  }
  assert.throws(() => write(ctx.db, 'account.move', id, { eta_state: 'valid' }), /ETA UUID is required/);
  assert.throws(
    () => editorStore.commit(write(ctx.db, 'account.move', id, {
      eta_uuid: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
      eta_long_id: 'FORGED-LONG',
      eta_submission_uuid: 'FORGED-SUB',
    })),
    /change only with the ETA UUID/,
  );
});

test('ETA signature: provider-only signature type S is rejected without making outbound submission calls', async () => {
  const ctx = egSetup();
  const id = postInvoice(ctx);
  const calls = mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse({}, 202),
  });
  await assert.rejects(
    submitEtaDocument(baseEnv({ MIZAN_ETA_SIGNATURE_TYPE: 'S' }), makeStore(ctx), { id }),
    /issuer \(I\) signature/,
  );
  assert.equal(calls.token.length, 0);
  assert.equal(calls.signer.length, 0);
  assert.equal(calls.submit.length, 0);
});

test('ETA i18n: Arabic translations cover acknowledgements, status updates, and multiline rejections', () => {
  assert.equal(translate('Submitted to ETA (awaiting validation)', 'ar'), 'تم الإرسال إلى مصلحة الضرائب (بانتظار التحقق)');
  assert.equal(translate('ETA validated the document', 'ar'), 'تحققت مصلحة الضرائب من صحة المستند');
  const multiline = translate('ETA rejected the document: CF321: Validation error\nCF322: Invalid item code', 'ar');
  assert.match(multiline, /^رفضت مصلحة الضرائب المستند: CF321: Validation error\nCF322: Invalid item code$/);
});

test('ETA recovery pagination: finds filings on later pages and refuses duplicates spanning multiple pages', async () => {
  const ctx = egSetup();
  const inv1 = postInvoice(ctx);
  const inv2 = postInvoice(ctx);
  const store = makeStore(ctx);
  const id1Name = read(ctx.db, 'account.move', inv1).name;
  const id2Name = read(ctx.db, 'account.move', inv2).name;

  // Match only on page 2 via continuationToken.
  let mode = 'page2_match';
  const calls = mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-page', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => { throw new Error('ETIMEDOUT'); },
    searchHandler: (u) => {
      const tokenParam = new URL(u).searchParams.get('continuationToken');
      if (mode === 'page2_match') {
        if (!tokenParam) {
          return jsonResponse({
            result: [{ uuid: 'OTHER123456789012345678901', internalID: 'INV/OTHER', issuerId: '123456789' }],
            metadata: { continuationToken: 'tok-p2' },
          });
        }
        return jsonResponse({
          result: [{ uuid: 'PAGETWO1234567890123456789', longId: 'LONG-P2', submissionUUID: 'SUB-P2', internalID: id1Name, issuerId: '123456789' }],
          metadata: { continuationToken: 'EndofResultSet' },
        });
      }
      // Duplicate across pages: page 1 has 1 match, page 2 has a second match.
      if (!tokenParam) {
        return jsonResponse({
          result: [{ uuid: 'DUPONE12345678901234567890', internalID: id2Name, issuerId: '123456789' }],
          metadata: { continuationToken: 'tok-dup-p2' },
        });
      }
      return jsonResponse({
        result: [{ uuid: 'DUPTWO12345678901234567890', internalID: id2Name, issuerId: '123456789' }],
        metadata: { continuationToken: 'EndofResultSet' },
      });
    },
    detailsHandler: () => jsonResponse({ status: 'Valid', longId: 'LONG-P2', submissionUUID: 'SUB-P2' }),
  });

  await submitEtaDocument(baseEnv(), store, { id: inv1 });
  const rec1 = await refreshEtaStatus(baseEnv(), store, { id: inv1 });
  assert.equal(rec1.state, 'valid');
  assert.equal(rec1.uuid, 'PAGETWO1234567890123456789');
  assert.equal(calls.search.length, 2);

  mode = 'page2_dup';
  await submitEtaDocument(baseEnv(), store, { id: inv2 });
  const rec2 = await refreshEtaStatus(baseEnv(), store, { id: inv2 });
  assert.equal(rec2.found, false);
  assert.equal(rec2.state, 'unknown');
  assert.match(read(ctx.db, 'account.move', inv2).eta_error, /Multiple ETA documents/);
});

test('ETA reset to draft: rejected, invalid, and cancelled invoices reset and save cleanly even for non-managers; locked filings stay blocked', async () => {
  const ctx = egSetup();
  const invRej = postInvoice(ctx);
  const invInv = postInvoice(ctx);
  const invCan = postInvoice(ctx);
  const invValid = postInvoice(ctx);
  const store = makeStore(ctx);

  let nextOutcome = 'reject';
  let nextStatus = 'Valid';
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-rst', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (_u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      if (nextOutcome === 'reject') {
        return jsonResponse({
          submissionUUID: 'SUB-REJ',
          acceptedDocuments: [],
          rejectedDocuments: [{ internalId: doc.internalID, error: { code: 'E1', message: 'Rejected' } }],
        }, 202);
      }
      return jsonResponse({
        submissionUUID: `SUB-${doc.internalID}`,
        acceptedDocuments: [{ uuid: `UUID${String(doc.internalID).replace(/[^A-Z0-9]/gi, '').padEnd(22, '0').slice(0, 22).toUpperCase()}`, longId: 'L', internalId: doc.internalID }],
        rejectedDocuments: [],
      }, 202);
    },
    detailsHandler: () => jsonResponse({ status: nextStatus, validationResults: { status: nextStatus, validationSteps: [{ name: 'S', status: nextStatus, error: { errorCode: 'E2', error: 'Bad' } }] } }),
  });

  await submitEtaDocument(baseEnv(), store, { id: invRej });
  nextOutcome = 'accept';
  await submitEtaDocument(baseEnv(), store, { id: invInv });
  nextStatus = 'Invalid';
  await refreshEtaStatus(baseEnv(), store, { id: invInv });

  await submitEtaDocument(baseEnv(), store, { id: invCan });
  nextStatus = 'Cancelled';
  await refreshEtaStatus(baseEnv(), store, { id: invCan });

  await submitEtaDocument(baseEnv(), store, { id: invValid });
  nextStatus = 'Valid';
  await refreshEtaStatus(baseEnv(), store, { id: invValid });

  // Non-manager can reset rejected, invalid, and cancelled invoices to draft, clearing all ETA metadata.
  const clerkStore = makeStore(ctx, { isAdmin: false });
  for (const [label, targetId, expectedState] of [['rejected', invRej, 'rejected'], ['invalid', invInv, 'invalid'], ['cancelled', invCan, 'cancelled']]) {
    assert.equal(read(ctx.db, 'account.move', targetId).eta_state, expectedState, label);
    clerkStore.commit(resetMove(ctx.db, targetId).db);
    const after = read(ctx.db, 'account.move', targetId);
    assert.equal(after.state, 'draft', label);
    for (const f of ['eta_state', 'eta_uuid', 'eta_long_id', 'eta_submission_uuid', 'eta_env', 'eta_error', 'eta_attempt_id', 'eta_attempt_meta', 'eta_accepted_parties']) {
      assert.equal(after[f] ?? null, null, `${label}.${f}`);
    }
  }

  // Valid filing stays blocked from reset.
  assert.throws(() => resetMove(ctx.db, invValid), /accepted by ETA cannot be reset/);
});

test('ETA cutover & cancelled status: Send to ETA shows after env cutover, Refresh stays visible on valid, and cancelled blocks credit notes', async () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const store = makeStore(ctx);
  const sendBtn = models['account.move'].form.buttons.find((b) => b.label === 'Send to ETA');
  const refreshBtn = models['account.move'].form.buttons.find((b) => b.label === 'Refresh ETA Status');

  let docStatus = 'Valid';
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-cut', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: (u, init) => {
      const doc = JSON.parse(init.body).documents[0];
      const isProd = new URL(u).host === 'api.invoicing.eta.gov.eg';
      return jsonResponse({
        submissionUUID: isProd ? 'SUB-P' : 'SUB-T',
        acceptedDocuments: [{
          uuid: doc.documentType === 'c' ? 'CNPROD12345678901234567890' : (isProd ? 'INVPROD1234567890123456789' : 'INVTEST1234567890123456789'),
          longId: 'L',
          internalId: doc.internalID,
        }],
        rejectedDocuments: [],
      }, 202);
    },
    detailsHandler: () => jsonResponse({ status: docStatus }),
  });

  // File & validate invoice + credit note in preprod.
  await submitEtaDocument(baseEnv(), store, { id: invId });
  await refreshEtaStatus(baseEnv(), store, { id: invId });

  const cnRes = creditNote(ctx.db, read(ctx.db, 'account.move', invId), { date: '2026-03-12', post: true });
  ctx.db = cnRes.db ?? cnRes;
  const refund = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === invId && m.move_type === 'out_refund');
  if (refund.state !== 'posted') ctx.db = postMove(ctx.db, refund.id);
  await submitEtaDocument(baseEnv(), store, { id: refund.id });
  await refreshEtaStatus(baseEnv(), store, { id: refund.id });

  const preprodUser = { integrations: { eta: true, eta_env: 'https://api.preprod.invoicing.eta.gov.eg' } };
  const prodUser = { integrations: { eta: true, eta_env: 'https://api.invoicing.eta.gov.eg' } };
  const invMove = () => read(ctx.db, 'account.move', invId);

  // Same environment: Send to ETA hidden, Refresh ETA Status visible on valid (Finding 9).
  assert.equal(sendBtn.when(invMove(), ctx.db, preprodUser), false);
  assert.equal(refreshBtn.when(invMove(), ctx.db, preprodUser), true);

  // Cutover to prod: Send to ETA visible for live filing, Refresh hidden for preprod filing (Finding 3).
  assert.equal(sendBtn.when(invMove(), ctx.db, prodUser), true);
  assert.equal(refreshBtn.when(invMove(), ctx.db, prodUser), false);

  // Re-file and validate original invoice in prod; preprod-tested credit note can now file in prod (Finding 11).
  const prodEnv = baseEnv({ MIZAN_ETA_ID_URL: 'https://id.eta.gov.eg', MIZAN_ETA_API_URL: 'https://api.invoicing.eta.gov.eg' });
  await submitEtaDocument(prodEnv, store, { id: invId });
  await refreshEtaStatus(prodEnv, store, { id: invId });
  await submitEtaDocument(prodEnv, store, { id: refund.id });
  assert.equal(read(ctx.db, 'account.move', refund.id).eta_env, 'https://api.invoicing.eta.gov.eg');
  assert.equal(read(ctx.db, 'account.move', refund.id).eta_uuid, 'CNPROD12345678901234567890');

  // If ETA later cancels a valid prod invoice, Refresh updates it to cancelled and blocks credit notes (Finding 9).
  const invCanId = postInvoice(ctx);
  docStatus = 'Valid';
  await submitEtaDocument(prodEnv, store, { id: invCanId });
  await refreshEtaStatus(prodEnv, store, { id: invCanId });
  assert.equal(refreshBtn.when(read(ctx.db, 'account.move', invCanId), ctx.db, prodUser), true);
  docStatus = 'Cancelled';
  const cancelledRes = await refreshEtaStatus(prodEnv, store, { id: invCanId });
  assert.equal(cancelledRes.state, 'cancelled');
  assert.equal(read(ctx.db, 'account.move', invCanId).eta_state, 'cancelled');
  const cn2 = creditNote(ctx.db, read(ctx.db, 'account.move', invCanId), { date: '2026-03-13', post: true });
  ctx.db = cn2.db ?? cn2;
  const refund2 = search(ctx.db, 'account.move').find((m) => m.reversed_entry_id === invCanId && m.move_type === 'out_refund');
  if (refund2.state !== 'posted') ctx.db = postMove(ctx.db, refund2.id);
  await assert.rejects(submitEtaDocument(prodEnv, store, { id: refund2.id }), /validated by ETA/);
});

test('ETA crash recovery: abandoned submitting claims release pre-POST and reconcile post-POST without reposting', async () => {
  const ctx = egSetup();
  const invPre = postInvoice(ctx);
  const invPost = postInvoice(ctx);
  const store = makeStore(ctx);
  const refreshBtn = models['account.move'].form.buttons.find((b) => b.label === 'Refresh ETA Status');

  const preName = read(ctx.db, 'account.move', invPre).name;
  const postName = read(ctx.db, 'account.move', invPost).name;

  // Simulate process loss BEFORE POST dispatch (phase: signing, attemptId not in activeAttempts).
  store.commit(write(ctx.db, 'account.move', invPre, {
    eta_state: 'submitting',
    eta_attempt_id: 'dead-worker-pre',
    eta_env: 'https://api.preprod.invoicing.eta.gov.eg',
    eta_attempt_meta: JSON.stringify({ phase: 'signing', internalId: preName, issuerId: '123456789', startedAt: new Date().toISOString(), priorUuids: [], priorSubmissionUuids: [], priorSnapshot: null }),
  }));
  assert.equal(refreshBtn.when(read(ctx.db, 'account.move', invPre), ctx.db, { integrations: { eta: true, eta_env: 'https://api.preprod.invoicing.eta.gov.eg' } }), true);
  const released = await refreshEtaStatus(baseEnv(), store, { id: invPre });
  assert.equal(released.released, true);
  assert.equal(read(ctx.db, 'account.move', invPre).eta_state ?? null, null);
  assert.equal(read(ctx.db, 'account.move', invPre).eta_attempt_id ?? null, null);

  // Simulate process loss AFTER POST dispatch (phase: posting, attemptId not in activeAttempts).
  store.commit(write(ctx.db, 'account.move', invPost, {
    eta_state: 'submitting',
    eta_attempt_id: 'dead-worker-post',
    eta_env: 'https://api.preprod.invoicing.eta.gov.eg',
    eta_attempt_meta: JSON.stringify({ phase: 'posting', internalId: postName, issuerId: '123456789', startedAt: new Date().toISOString(), priorUuids: [], priorSubmissionUuids: [], priorSnapshot: null }),
  }));

  const calls = mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-crash', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse({}, 202),
    searchHandler: (u) => {
      const requestedId = new URL(u).searchParams.get('internalID');
      return jsonResponse({
        result: [{ uuid: 'CRASHREC123456789012345678', longId: 'L-CRASH', submissionUUID: 'SUB-CRASH', internalID: requestedId, issuerId: '123456789' }],
        metadata: { continuationToken: 'EndofResultSet' },
      });
    },
    detailsHandler: () => jsonResponse({ status: 'Valid', longId: 'L-CRASH', submissionUUID: 'SUB-CRASH' }),
  });

  // Calling submitEtaDocument on a post-POST abandoned claim moves it to unknown without reposting.
  const subAttempt = await submitEtaDocument(baseEnv(), store, { id: invPost });
  assert.equal(subAttempt.unknown, true);
  assert.equal(calls.submit.length, 0);
  assert.equal(read(ctx.db, 'account.move', invPost).eta_state, 'unknown');

  // Re-simulate directly from submitting (phase: posting) to verify refreshEtaStatus recovers without reposting.
  const invPost2 = postInvoice(ctx);
  const post2Name = read(ctx.db, 'account.move', invPost2).name;
  store.commit(write(ctx.db, 'account.move', invPost2, {
    eta_state: 'submitting',
    eta_attempt_id: 'dead-worker-post-2',
    eta_env: 'https://api.preprod.invoicing.eta.gov.eg',
    eta_attempt_meta: JSON.stringify({ phase: 'posting', internalId: post2Name, issuerId: '123456789', startedAt: new Date().toISOString(), priorUuids: [], priorSubmissionUuids: [], priorSnapshot: null }),
  }));
  const rec = await refreshEtaStatus(baseEnv(), {
    ...store,
  }, { id: invPost2 });
  assert.equal(rec.state, 'valid');
  assert.equal(calls.submit.length, 0);
});

test('ETA recovery identity: excludes older invalid filings on retry and survives invoice resequencing', async () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const store = makeStore(ctx);
  const origName = read(ctx.db, 'account.move', invId).name;

  let step = 'first';
  let searchItems = [];
  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-id', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => {
      if (step === 'first') {
        return jsonResponse({
          submissionUUID: 'SUB-OLD-INVALID',
          acceptedDocuments: [{ uuid: 'OLDINVALID1234567890123456', longId: 'L-OLD', internalId: origName }],
          rejectedDocuments: [],
        }, 202);
      }
      throw new Error('ETIMEDOUT');
    },
    searchHandler: (u) => {
      const searchedInternalId = new URL(u).searchParams.get('internalID');
      return jsonResponse({
        result: searchItems.filter((i) => i.internalID === searchedInternalId),
        metadata: { continuationToken: 'EndofResultSet' },
      });
    },
    detailsHandler: (u) => {
      if (u.includes('OLDINVALID')) return jsonResponse({ status: 'Invalid', validationResults: { status: 'Invalid', validationSteps: [{ status: 'Invalid', error: { error: 'Old error' } }] } });
      return jsonResponse({ status: 'Valid', longId: 'L-NEW', submissionUUID: 'SUB-NEW' });
    },
  });

  // First submission accepted then marked Invalid.
  await submitEtaDocument(baseEnv(), store, { id: invId });
  await refreshEtaStatus(baseEnv(), store, { id: invId });
  assert.equal(read(ctx.db, 'account.move', invId).eta_state, 'invalid');

  // Retry times out (unknown), and ETA search still only returns the older invalid UUID.
  step = 'retry';
  await submitEtaDocument(baseEnv(), store, { id: invId });
  searchItems = [{ uuid: 'OLDINVALID1234567890123456', longId: 'L-OLD', submissionUUID: 'SUB-OLD-INVALID', internalID: origName, issuerId: '123456789' }];
  const notAdopted = await refreshEtaStatus(baseEnv(), store, { id: invId });
  assert.equal(notAdopted.found, false);
  assert.equal(read(ctx.db, 'account.move', invId).eta_state, 'unknown');
  assert.equal(read(ctx.db, 'account.move', invId).eta_uuid ?? null, null);

  // Resequence the invoice locally while unknown; recovery still searches by persisted internalId and adopts only the new filing.
  store.commit(write(ctx.db, 'account.move', invId, { name: 'INV/2026/99999' }));
  searchItems.push({ uuid: 'NEWVALID123456789012345678', longId: 'L-NEW', submissionUUID: 'SUB-NEW', internalID: origName, issuerId: '123456789' });
  const recovered = await refreshEtaStatus(baseEnv(), store, { id: invId });
  assert.equal(recovered.found, true);
  assert.equal(recovered.uuid, 'NEWVALID123456789012345678');
  assert.equal(read(ctx.db, 'account.move', invId).eta_state, 'valid');
});

test('ETA malformed reply: non-array document list moves filing to unknown instead of leaving it stuck in submitting', async () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const store = makeStore(ctx);

  mockEtaFetch({
    tokenHandler: () => jsonResponse({ access_token: 'tok-bad', expires_in: 3600 }),
    signerHandler: () => new Response('SIG', { status: 200 }),
    submitHandler: () => jsonResponse({ submissionUUID: 'SUB-BAD', acceptedDocuments: { unexpected: true }, rejectedDocuments: [] }, 202),
  });

  const out = await submitEtaDocument(baseEnv(), store, { id: invId });
  assert.equal(out.accepted, false);
  assert.equal(out.unknown, true);
  assert.equal(out.state, 'unknown');
  assert.equal(read(ctx.db, 'account.move', invId).eta_state, 'unknown');
  assert.match(read(ctx.db, 'account.move', invId).eta_error, /unexpected response structure/);
});

test('ETA state machine & guard: enforces transitions, blocks editor mislinking on submitting/unknown, and blocks partial manager clears', () => {
  const ctx = egSetup();
  const invId = postInvoice(ctx);
  const adminStore = makeStore(ctx, { isAdmin: true });
  const editorStore = makeStore(ctx, { isAdmin: false });
  const UUID1 = 'AAAA1234567890123456789012';
  const UUID2 = 'BBBB1234567890123456789012';
  const PARTIES = JSON.stringify({ issuer: { id: '123456789' }, receiver: { id: '987654321' }, taxpayerActivityCode: '4620' });

  // Forbidden direct jump '' -> valid (no prior UUID) and '' -> submitted without attempt.
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'valid', eta_uuid: UUID1 })), /Invalid ETA status transition/);
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'submitted', eta_uuid: UUID1 })), /Invalid ETA status transition/);

  // '' -> submitting -> unknown: editor cannot spoof eta_uuid onto submitting or unknown.
  adminStore.commit(write(ctx.db, 'account.move', invId, {
    eta_state: 'submitting', eta_attempt_id: 'att-1', eta_env: 'https://api.preprod.invoicing.eta.gov.eg', eta_accepted_parties: PARTIES,
  }));
  assert.throws(() => editorStore.commit(write(ctx.db, 'account.move', invId, { eta_uuid: UUID1, eta_accepted_parties: PARTIES })), /cannot carry an ETA UUID|Only accounting managers|change only with/);
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'valid', eta_uuid: UUID1, eta_attempt_id: null })), /Invalid ETA status transition/);

  adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'unknown', eta_error: 'timeout' }));
  assert.throws(() => editorStore.commit(write(ctx.db, 'account.move', invId, { eta_uuid: UUID1, eta_accepted_parties: PARTIES })), /cannot carry an ETA UUID|Only accounting managers/);

  // unknown -> submitted -> valid -> cancelled -> submitting -> rejected -> draft.
  adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'submitted', eta_uuid: UUID1, eta_attempt_id: null, eta_error: null }));
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'unknown', eta_uuid: null, eta_attempt_id: 'att-2' })), /Invalid ETA status transition/);

  adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'valid' }));
  // Partial manager write clearing eta_uuid while keeping eta_state='valid' is rejected (Finding 10).
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_uuid: null })), /ETA UUID is required/);
  // Partial manager write clearing eta_state while keeping eta_uuid or eta_env is rejected.
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: null })), /cannot remain without an ETA status/);
  // Forbidden valid -> submitted regression.
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'submitted' })), /Invalid ETA status transition/);

  adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'cancelled', eta_error: 'Cancelled' }));
  adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'submitting', eta_attempt_id: 'att-3', eta_uuid: null, eta_error: null }));
  adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'rejected', eta_attempt_id: null, eta_error: 'Bad line' }));
  // Rejected -> submitted directly (skipping submitting) is forbidden.
  assert.throws(() => adminStore.commit(write(ctx.db, 'account.move', invId, { eta_state: 'submitted', eta_uuid: UUID2 })), /Invalid ETA status transition/);
  // Atomic manual correction via recordEtaAcceptance still clears cleanly.
  adminStore.commit(recordEtaAcceptance(ctx.db, read(ctx.db, 'account.move', invId), { eta_uuid: '' }).db);
  assert.equal(read(ctx.db, 'account.move', invId).eta_state ?? null, null);
});
