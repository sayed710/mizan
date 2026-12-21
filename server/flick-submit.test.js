import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { register } from 'node:module';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

import { seed } from '../src/seed.js';
import { create, read, search, write } from '../src/orm.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { creditNote, postMove, resetMove } from '../src/models/accounting.js';
import { models } from '../src/models/index.js';
import { createCompany } from '../src/models/company.js';
import { countryIdFor, stateIdFor } from '../src/models/country.js';
import { upsertCurrencyRate } from '../src/models/currency.js';
import { canRefreshFlick, canSubmitToFlick, flickResetPatch } from '../src/models/flickAe.js';
import { withDefaultBankJournal } from '../src/test-support/accounting-company.js';
import { integrationStatus } from './integrations.js';
import { flickConfig, flickRequest, pollFlickDocuments, readFlickDocument, refreshFlickStatus, submitFlickDocument } from './flickAe.js';

const API_KEY = 'flk_test_secret_key_0123456789';
const PID = '7b6a1f7e-30cf-4a11-9c5c-2e6f9a4d5b21';
const TRN = '100123456700003';

/**
 * Small local stand-in for Flick's UAE API (docs.flick.network/global-einvoicing/uae-einvoicing): X-Flick-Auth-Key,
 * POST/GET /v3/{participant}/documents, Idempotency-Key replays answering is_duplicate: true. `onIssue` can override
 * an answer: return {status, body}, 'drop' (store the document, then cut the connection), 'hang' (store it, never answer).
 */
async function startFakeFlick() {
  const fake = { docs: new Map(), byKey: new Map(), requests: [], onIssue: null, onGet: null, sockets: new Set() };
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      fake.requests.push(entry);
      const json = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers['x-flick-auth-key'] !== API_KEY) return json(401, { code: 'unauthorized', message: 'Invalid auth key' });
      const m = /^\/v3\/([^/]+)\/documents(?:\/([^/]+))?$/.exec(req.url);
      if (!m) return json(404, { status: 'failed', message: 'Not found' });
      if (m[1] !== PID) return json(404, { status: 'failed', message: 'Participant not found' });
      if (req.method === 'POST' && !m[2]) {
        const n = fake.requests.filter((r) => r.method === 'POST').length;
        const store = () => {
          const key = req.headers['idempotency-key'];
          if (key && fake.byKey.has(key)) return { doc: fake.docs.get(fake.byKey.get(key)), duplicate: true };
          const doc = {
            id: randomUUID(), status: 'processing', exchange_status: 'pending', reporting_status: 'pending',
            document_identifier: /<cbc:ID>([^<]*)<\/cbc:ID>/.exec(body)?.[1] ?? '', peppol_message_id: randomUUID(),
            envelope_id: `env-${n}`, created_at: new Date().toISOString(), xml: body,
          };
          fake.docs.set(doc.id, doc);
          if (key) fake.byKey.set(key, doc.id);
          return { doc, duplicate: false };
        };
        const override = await fake.onIssue?.(entry, n, store);
        if (override === 'drop') {
          store();
          req.socket.destroy();
          return undefined;
        }
        if (override === 'hang') {
          store();
          return undefined;
        }
        if (override) return json(override.status, override.body);
        const { doc, duplicate } = store();
        const { xml: _xml, ...data } = doc;
        return json(200, { status: 'success', message: 'Document submitted successfully', data: { ...data, is_duplicate: duplicate, warnings: [] } });
      }
      if (req.method === 'GET' && m[2]) {
        const override = await fake.onGet?.(entry);
        if (override) return json(override.status, override.body);
        const doc = fake.docs.get(decodeURIComponent(m[2]));
        if (!doc) return json(404, { status: 'failed', message: 'Document not found' });
        const { xml: _xml, ...data } = doc;
        return json(200, { status: 'success', message: 'Resource retrieved successfully', data: { ...data, participant_id: PID, direction: 'outgoing', validation: { result: 'valid', error_count: 0 } } });
      }
      return json(405, { status: 'failed', message: 'Method not allowed' });
    });
  });
  server.on('connection', (s) => { fake.sockets.add(s); s.on('close', () => fake.sockets.delete(s)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  fake.reset = () => {
    fake.docs.clear();
    fake.byKey.clear();
    fake.requests.length = 0;
    fake.onIssue = null;
    fake.onGet = null;
  };
  fake.close = () => new Promise((resolve) => {
    for (const s of fake.sockets) s.destroy();
    server.close(resolve);
  });
  return fake;
}

const fake = await startFakeFlick();
after(() => fake.close());

const env = (overrides = {}) => ({
  MIZAN_FLICK_API_KEY: API_KEY,
  MIZAN_FLICK_PARTICIPANT_ID: PID,
  MIZAN_FLICK_SELLER_ID: TRN,
  MIZAN_FLICK_API_URL: fake.url,
  MIZAN_FLICK_TIMEOUT_MS: '2000',
  ...overrides,
});

function setupUae() {
  fake.reset();
  let db = seed();
  const aed = db.records['res.currency'].find((c) => c.name === 'AED');
  db = write(db, 'res.currency', aed.id, { active: true });
  const ae = countryIdFor(db, 'AE');
  const coRes = createCompany(db, {
    name: 'Al Noor Trading LLC', chart_template: 'ae', currency_id: aed.id, country_id: ae, state_id: stateIdFor(db, 'DU', ae),
    street: 'Sheikh Zayed Road, Tower 1', city: 'Dubai', vat: TRN, email: 'billing@alnoor.ae', phone: '+97143001000',
  });
  db = withDefaultBankJournal(coRes.db, coRes.id);
  const co = coRes.id;
  db = upsertCurrencyRate(db, aed.id, { date: '2026-01-01', rate: 4, companyId: co });
  const buyer = create(db, 'res.partner', {
    name: 'Emirates Horizon PJSC', is_company: true, country_id: ae, state_id: stateIdFor(db, 'AZ', ae),
    street: 'Corniche Road, Plot 42', city: 'Abu Dhabi', vat: '100987654300003', email: 'ap@horizon.ae',
  });
  db = buyer.db;
  const tax = search(db, 'account.tax').find((t) => t.company_id === co && t.type_tax_use === 'sale' && t.name === '5% DU').id;
  return { get db() { return db; }, set db(v) { db = v; }, co, aed, buyer: buyer.id, tax };
}

function postInvoice(ctx, { price = 1000, qty = 2 } = {}) {
  const line = models['account.move'].fields.invoice_line_ids.onchange(
    { name: 'Cloud Implementation', qty, price_unit: price, discount: 0, tax_ids: [ctx.tax] }, 'tax_ids', ctx.db, { move_type: 'out_invoice', company_id: ctx.co },
  );
  const created = create(ctx.db, 'account.move', {
    move_type: 'out_invoice', partner_id: ctx.buyer, company_id: ctx.co, currency_id: ctx.aed.id,
    invoice_date: '2026-02-10', date: '2026-02-10', invoice_date_due: '2026-03-10', invoice_line_ids: [line],
  });
  const before = ctx.db;
  ctx.db = applyDiff(before, diffDb(before, postMove(created.db, created.id)), { isAdmin: true, author: 'Accountant' });
  return created.id;
}

function makeStore(ctx, { isAdmin = true } = {}) {
  return {
    get: () => ctx.db,
    // Through applyDiff, so moveGuard and the Flick filing rule run as they do in server/index.js.
    commit: (next) => { ctx.db = applyDiff(ctx.db, diffDb(ctx.db, next), { isAdmin, author: 'Accountant' }); },
  };
}

const issues = () => fake.requests.filter((r) => r.method === 'POST');
const noSecret = (move) => assert.equal(JSON.stringify(move).includes(API_KEY), false, 'the API key must never be stored');

test('Flick: an invoice is sent as PINT AE XML with the documented headers, then refreshes to completed', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  const out = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(out.accepted, true);
  assert.equal(out.state, 'processing');

  assert.equal(issues().length, 1);
  const req = issues()[0];
  assert.equal(req.url, `/v3/${PID}/documents`);
  assert.equal(req.headers['x-flick-auth-key'], API_KEY);
  assert.equal(req.headers['content-type'], 'application/xml');
  assert.match(req.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
  assert.match(req.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<Invoice /);
  assert.match(req.body, /<cbc:InvoiceTypeCode>380<\/cbc:InvoiceTypeCode>/);

  const saved = read(ctx.db, 'account.move', id);
  assert.ok(saved.pint_ae_uuid, 'the permanent e-invoice UUID is assigned on the first send');
  assert.ok(req.body.includes(`<cbc:UUID>${saved.pint_ae_uuid}</cbc:UUID>`));
  assert.equal(saved.flick_state, 'processing');
  assert.equal(saved.flick_document_id, [...fake.docs.keys()][0]);
  assert.equal(saved.flick_exchange_status, 'pending');
  assert.equal(saved.flick_reporting_status, 'pending');
  assert.ok(saved.flick_message_id);
  assert.equal(saved.flick_env, `${fake.url}/v3/${PID}`);
  assert.equal(saved.flick_attempt_id ?? null, null);
  assert.equal(saved.flick_attempt_meta ?? null, null);
  assert.equal(saved.flick_error ?? null, null);
  noSecret(saved);

  // Sending again is refused while Flick holds the document; resetting to draft is refused too.
  assert.equal(canSubmitToFlick(saved, `${fake.url}/v3/${PID}`).ok, false);
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx), { id }), /being processed/);
  assert.throws(() => { ctx.db = applyDiff(ctx.db, diffDb(ctx.db, resetMove(ctx.db, saved).db), { isAdmin: true }); }, /cannot be reset to draft/);
  assert.equal(issues().length, 1);

  const still = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(still.state, 'processing');
  const doc = fake.docs.get(saved.flick_document_id);
  Object.assign(doc, { status: 'completed', exchange_status: 'delivered', reporting_status: 'reported' });
  const done = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(done.state, 'completed');
  const final = read(ctx.db, 'account.move', id);
  assert.equal(final.flick_state, 'completed');
  assert.equal(final.flick_exchange_status, 'delivered');
  assert.equal(final.flick_reporting_status, 'reported');
  const get = fake.requests.filter((r) => r.method === 'GET').at(-1);
  assert.equal(get.url, `/v3/${PID}/documents/${saved.flick_document_id}`);
  assert.equal(get.headers['x-flick-auth-key'], API_KEY);
});

test('Flick: a validation rejection records the errors; the corrected document goes again under a new key', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  fake.onIssue = (_r, n) => (n === 1 ? {
    status: 400,
    body: {
      status: 'failed', message: 'Invalid request payload.', warnings: [],
      errors: [
        { code: 'ibr-128-ae', document_identifier: 'INV/2026/00001', message: 'Country subdivision must be an emirate code', path: 'receiving_party.emirates_code' },
        { code: 'ibr-159-ae', document_identifier: 'INV/2026/00001', message: 'Exchange rate is required', path: 'currency_exchange_rate' },
      ],
    },
  } : null);
  const out = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(out.accepted, false);
  assert.equal(out.state, 'rejected');
  const rejected = read(ctx.db, 'account.move', id);
  assert.equal(rejected.flick_state, 'rejected');
  assert.match(rejected.flick_error, /ibr-128-ae: Country subdivision must be an emirate code \(receiving_party\.emirates_code\)/);
  assert.match(rejected.flick_error, /ibr-159-ae/);
  assert.equal(rejected.flick_document_id ?? null, null);
  assert.equal(rejected.flick_attempt_meta ?? null, null);
  assert.equal(fake.docs.size, 0);

  // A refused document may go back to draft, which clears every Flick field.
  assert.deepEqual(Object.keys(flickResetPatch(rejected)).sort(), ['flick_attempt_id', 'flick_attempt_meta', 'flick_document_id', 'flick_env', 'flick_error', 'flick_exchange_status', 'flick_message_id', 'flick_reporting_status', 'flick_state']);
  const drafted = applyDiff(ctx.db, diffDb(ctx.db, resetMove(ctx.db, rejected).db), { isAdmin: true });
  assert.equal(read(drafted, 'account.move', id).flick_state ?? null, null);

  const again = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(again.state, 'processing');
  assert.equal(issues().length, 2);
  assert.notEqual(issues()[0].headers['idempotency-key'], issues()[1].headers['idempotency-key']);
  assert.equal(read(ctx.db, 'account.move', id).flick_error ?? null, null);
});

test('Flick: a lost reply is reconciled by replaying the same key; Flick answers is_duplicate and files once', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  fake.onIssue = (_r, n) => (n === 1 ? 'drop' : null);
  const out = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(out.unknown, true);
  assert.equal(out.state, 'unknown');
  const pending = read(ctx.db, 'account.move', id);
  assert.equal(pending.flick_state, 'unknown');
  assert.ok(pending.flick_attempt_id);
  assert.match(pending.flick_error, /Flick did not confirm the document/);
  noSecret(pending);
  assert.equal(fake.docs.size, 1, 'Flick stored the document although its answer was lost');

  // A fresh send is refused: only the replay may finish it.
  assert.equal(canSubmitToFlick(pending, `${fake.url}/v3/${PID}`).ok, false);
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx), { id }), /refresh the Flick status/);
  assert.equal(canRefreshFlick(pending, `${fake.url}/v3/${PID}`).ok, true);

  const res = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(res.accepted, true);
  assert.equal(res.duplicate, true);
  assert.match(res.message, /no second copy/);
  assert.equal(issues().length, 2);
  assert.equal(issues()[0].headers['idempotency-key'], issues()[1].headers['idempotency-key']);
  assert.equal(issues()[0].body, issues()[1].body);
  assert.equal(fake.docs.size, 1);
  const saved = read(ctx.db, 'account.move', id);
  assert.equal(saved.flick_state, 'processing');
  assert.equal(saved.flick_document_id, [...fake.docs.keys()][0]);
  assert.equal(saved.flick_attempt_id ?? null, null);
  assert.equal(saved.flick_attempt_meta ?? null, null);
});

test('Flick: a timeout leaves the send not confirmed; the refresh finds the stored document', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  fake.onIssue = (_r, n) => (n === 1 ? 'hang' : null);
  const started = Date.now();
  const out = await submitFlickDocument(env({ MIZAN_FLICK_TIMEOUT_MS: '300' }), makeStore(ctx), { id });
  assert.ok(Date.now() - started < 5000);
  assert.equal(out.state, 'unknown');
  assert.match(read(ctx.db, 'account.move', id).flick_error, /no answer within/);
  const res = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(res.duplicate, true);
  assert.equal(read(ctx.db, 'account.move', id).flick_state, 'processing');
  assert.equal(fake.docs.size, 1);
});

test('Flick: an outage (5xx) keeps the send for retry until Flick is back', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  let down = true;
  fake.onIssue = () => (down ? { status: 503, body: { code: 'server_error', message: 'Service unavailable' } } : null);
  const out = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(out.state, 'unknown');
  assert.match(read(ctx.db, 'account.move', id).flick_error, /HTTP 503\): server_error: Service unavailable/);

  const retry = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(retry.state, 'unknown');
  assert.equal(read(ctx.db, 'account.move', id).flick_state, 'unknown');
  assert.equal(fake.docs.size, 0);

  down = false;
  // The scheduled poll finishes it, with the same key as every try before.
  const polled = await pollFlickDocuments(env(), makeStore(ctx));
  assert.equal(polled.length, 1);
  assert.equal(polled[0].state, 'processing');
  assert.equal(new Set(issues().map((r) => r.headers['idempotency-key'])).size, 1);
  assert.equal(fake.docs.size, 1);
  assert.equal(read(ctx.db, 'account.move', id).flick_state, 'processing');
});

test('Flick: a wrong API key (401) or an inactive participant (403) sends nothing and leaves the document as it was', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  await assert.rejects(submitFlickDocument(env({ MIZAN_FLICK_API_KEY: 'wrong-key' }), makeStore(ctx), { id }), /refused the API key \(HTTP 401\)/);
  let move = read(ctx.db, 'account.move', id);
  assert.equal(move.flick_state ?? null, null);
  assert.equal(move.flick_attempt_id ?? null, null);
  assert.equal(move.flick_env ?? null, null);

  fake.onIssue = () => ({ status: 403, body: { status: 'failed', message: 'Participant is not active' } });
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx), { id }), /not active \(HTTP 403\)/);
  move = read(ctx.db, 'account.move', id);
  assert.equal(move.flick_state ?? null, null);
  fake.onIssue = null;
  await assert.rejects(submitFlickDocument(env({ MIZAN_FLICK_PARTICIPANT_ID: 'b1f8b3c2-0000-4000-8000-000000000000' }), makeStore(ctx), { id }), /does not know this participant \(HTTP 404\)/);
  assert.equal(fake.docs.size, 0);

  // Other refusals and redirects (never followed, so the key header stays with Flick) change nothing either.
  fake.onIssue = () => ({ status: 422, body: { code: 'request_error', message: 'Unprocessable' } });
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx), { id }), /refused the request \(HTTP 422\): request_error: Unprocessable/);
  fake.onIssue = () => ({ status: 302, body: {} });
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx), { id }), /HTTP 302/);
  assert.equal(read(ctx.db, 'account.move', id).flick_state ?? null, null);
  fake.onIssue = null;

  // A 401 during the replay of a lost send keeps it pending for the next try.
  fake.onIssue = (_r, n) => (n === 6 ? 'drop' : null);
  await submitFlickDocument(env(), makeStore(ctx), { id });
  await assert.rejects(refreshFlickStatus(env({ MIZAN_FLICK_API_KEY: 'wrong-key' }), makeStore(ctx), { id }), /HTTP 401/);
  move = read(ctx.db, 'account.move', id);
  assert.equal(move.flick_state, 'unknown');
  assert.match(move.flick_error, /HTTP 401/);
  const res = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(res.state, 'processing');
  assert.equal(fake.docs.size, 1);
});

test('Flick: a credit note is sent as a PINT AE CreditNote (381)', async () => {
  const ctx = setupUae();
  const invId = postInvoice(ctx);
  await submitFlickDocument(env(), makeStore(ctx), { id: invId });
  const inv = read(ctx.db, 'account.move', invId);
  const cn = creditNote(ctx.db, inv, { refund_method: 'refund', date: '2026-02-12', reason: 'Scope reduction' });
  const before = ctx.db;
  ctx.db = applyDiff(before, diffDb(before, postMove(write(cn.db, 'account.move', cn.id, { pint_ae_credit_reason: 'DL8.61.1.C' }), cn.id)), { isAdmin: true });
  const out = await submitFlickDocument(env(), makeStore(ctx), { id: cn.id });
  assert.equal(out.state, 'processing');
  const req = issues().at(-1);
  assert.match(req.body, /<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"/);
  assert.match(req.body, /<cbc:CreditNoteTypeCode>381<\/cbc:CreditNoteTypeCode>/);
  assert.ok(req.body.includes(`<cbc:ID>${inv.name}</cbc:ID>`), 'the credit note cites the original invoice');
  assert.equal(read(ctx.db, 'account.move', cn.id).flick_state, 'processing');
  assert.equal(fake.docs.size, 2);
});

test('Flick: a document Flick reports failed records why and may be sent again', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  await submitFlickDocument(env(), makeStore(ctx), { id });
  const first = read(ctx.db, 'account.move', id).flick_document_id;
  fake.onGet = () => ({
    status: 200,
    body: {
      status: 'success', message: 'Resource retrieved successfully',
      data: { id: first, status: 'failed', exchange_status: 'failed', reporting_status: 'pending', validation: { result: 'invalid', error_count: 1, errors: [{ code: 'peppol-delivery', message: 'Receiver endpoint not found', path: 'receiver_id' }] } },
    },
  });
  const res = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(res.state, 'failed');
  const failed = read(ctx.db, 'account.move', id);
  assert.equal(failed.flick_state, 'failed');
  assert.match(failed.flick_error, /exchange failed/);
  assert.match(failed.flick_error, /peppol-delivery: Receiver endpoint not found \(receiver_id\)/);
  fake.onGet = null;
  const again = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(again.state, 'processing');
  assert.notEqual(read(ctx.db, 'account.move', id).flick_document_id, first);
});

test('Flick: a send cut off by a restart is finished by replay, never sent fresh', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  fake.onIssue = (_r, n) => (n === 1 ? 'drop' : null);
  await submitFlickDocument(env(), makeStore(ctx), { id });
  // As if the server stopped right after claiming: the attempt is no longer active in this process.
  const pending = read(ctx.db, 'account.move', id);
  const claimed = { ...pending, flick_state: 'submitting', flick_attempt_meta: JSON.stringify({ ...JSON.parse(pending.flick_attempt_meta), phase: 'posting' }) };
  ctx.db = { ...ctx.db, records: { ...ctx.db.records, 'account.move': ctx.db.records['account.move'].map((m) => (m.id === id ? claimed : m)) } };
  const res = await submitFlickDocument(env(), makeStore(ctx), { id });
  assert.equal(res.state, 'unknown');
  assert.equal(issues().length, 1, 'no fresh send after a restart');
  const done = await refreshFlickStatus(env(), makeStore(ctx), { id });
  assert.equal(done.state, 'processing');
  assert.equal(fake.docs.size, 1);
});

test('Flick: configuration, seller and eligibility checks refuse before anything is sent', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  await assert.rejects(submitFlickDocument({}, makeStore(ctx), { id }), /not configured/);
  await assert.rejects(submitFlickDocument(env({ MIZAN_FLICK_API_URL: 'http://flick.example.com' }), makeStore(ctx), { id }), /must be an https address/);
  await assert.rejects(submitFlickDocument(env({ MIZAN_FLICK_SELLER_ID: '100999999900003' }), makeStore(ctx), { id }), /does not match MIZAN_FLICK_SELLER_ID/);
  await assert.rejects(refreshFlickStatus(env(), makeStore(ctx), { id }), /not been sent to Flick yet/);
  const draft = create(ctx.db, 'account.move', { move_type: 'out_invoice', partner_id: ctx.buyer, company_id: ctx.co, invoice_date: '2026-02-10' });
  ctx.db = draft.db;
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx), { id: draft.id }), /Post the document/);
  assert.equal(issues().length, 0);
  assert.equal(read(ctx.db, 'account.move', id).flick_state ?? null, null);

  // Defaults: the sandbox address, a 30 s timeout; the status flag needs key, participant and seller.
  const cfg = flickConfig({ MIZAN_FLICK_API_KEY: 'k', MIZAN_FLICK_PARTICIPANT_ID: PID, MIZAN_FLICK_SELLER_ID: TRN });
  assert.equal(cfg.apiUrl, 'https://sb-ae-api.flick.network');
  assert.equal(cfg.timeoutMs, 30000);
  assert.equal(integrationStatus({ MIZAN_FLICK_API_KEY: 'k', MIZAN_FLICK_PARTICIPANT_ID: PID }).flick, false);
  assert.equal(integrationStatus(env()).flick, true);
  const issue = flickRequest(cfg, 'issue', { xml: '<Invoice/>', idempotencyKey: 'key-1' });
  assert.equal(issue.url, `https://sb-ae-api.flick.network/v3/${PID}/documents`);
  assert.deepEqual(issue.init.headers, { 'X-Flick-Auth-Key': 'k', 'Content-Type': 'application/xml', Accept: 'application/json', 'Idempotency-Key': 'key-1' });
  assert.equal(readFlickDocument({ status: 'failed', errors: [] }), null);
});

test('Flick: the filing fields are server-owned; clerks cannot write them and states move only along the allowed path', async () => {
  const ctx = setupUae();
  const id = postInvoice(ctx);
  await assert.rejects(submitFlickDocument(env(), makeStore(ctx, { isAdmin: false }), { id }), /changes only through the server/);
  assert.equal(issues().length, 0);
  await submitFlickDocument(env(), makeStore(ctx), { id });
  const clerk = (patch) => applyDiff(ctx.db, diffDb(ctx.db, write(ctx.db, 'account.move', id, patch)), { isAdmin: false });
  assert.throws(() => clerk({ flick_state: 'completed' }), /changes only through the server/);
  assert.throws(() => clerk({ flick_document_id: 'forged' }), /changes only through the server/);
  const manager = (patch) => applyDiff(ctx.db, diffDb(ctx.db, write(ctx.db, 'account.move', id, patch)), { isAdmin: true });
  assert.throws(() => manager({ flick_state: 'rejected' }), /Invalid Flick status transition/);
  assert.throws(() => manager({ flick_state: 'bogus' }), /Invalid Flick e-invoice status/);
  assert.throws(() => manager({ flick_document_id: null }), /document ID is required/);
});
