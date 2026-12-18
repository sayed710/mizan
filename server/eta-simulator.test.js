// ETA filing over real HTTP against scripts/eta-simulator.mjs, with real CAdES-BES signatures.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { read } from '../src/orm.js';
import { creditNote, postMove } from '../src/models/accounting.js';
import { buildEta, serializeEta } from '../src/models/etaEg.js';
import { canonical, findOpenssl, startEtaSimulator } from '../scripts/eta-simulator.mjs';
import { clearEtaTokenCache, refreshEtaStatus, submitEtaDocument } from './etaEg.js';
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

  const credit = creditNote(ctx.db, moveOf(ctx, id));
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
