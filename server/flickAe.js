// UAE e-invoice sender through Flick Network (accredited UAE Peppol ASP, Ministry of Finance accreditation 138271):
// sends the PINT AE UBL XML of a posted UAE customer invoice or credit note, records Flick's document ID and status on
// the move, refreshes that status, and reconciles sends whose answer was lost. Mirrors server/etaEg.js; the filing
// states and the guard that keeps them server-owned are in src/models/flickAe.js.
import { createHash, randomUUID } from 'node:crypto';
import { read, write } from '../src/orm.js';
import { buildPintAeXml, isUaeCompany, validatePintAeDocument } from '../src/models/pintAe.js';
import { FLICK_FIELDS, canRefreshFlick, canSubmitToFlick, isFlickReported } from '../src/models/flickAe.js';

// Sandbox address from the UAE guide; Flick's docs give no production address, so production needs MIZAN_FLICK_API_URL.
const DEFAULT_API_URL = 'https://sb-ae-api.flick.network';
const DEFAULT_TIMEOUT_MS = 30000;
// How long a send whose answer was lost is replayed (assumption A3); after that it waits for a manual reconciliation.
const DEFAULT_REPLAY_MAX_HOURS = 24;
// A "sending" claim not owned by this process is taken as abandoned (left by a restart) once it is this much older than
// the request timeout, so a send still running in another server process is not replayed under it.
const ABANDONED_GRACE_MS = 60000;
// Lifecycle statuses Flick documents (data.status); any other answer is not applied to the document.
const FLICK_LIFECYCLE = new Set(['processing', 'completed', 'failed']);
const MAX_ERROR_TEXT = 4000;

const clean = (v) => String(v ?? '').trim();
const lower = (v) => clean(v).toLowerCase();
const trimSlash = (url) => url.replace(/\/+$/, '');

// Attempt IDs owned by a request running in this process; empty after a restart, so a claim left behind is abandoned.
const activeAttempts = new Set();

/** Flick configuration, read from the server environment only (never from the database or the browser). */
export function flickConfig(env = process.env) {
  const timeout = Number(clean(env.MIZAN_FLICK_TIMEOUT_MS));
  const replayHours = Number(clean(env.MIZAN_FLICK_REPLAY_MAX_HOURS));
  const cfg = {
    apiKey: clean(env.MIZAN_FLICK_API_KEY),
    participantId: clean(env.MIZAN_FLICK_PARTICIPANT_ID),
    sellerId: clean(env.MIZAN_FLICK_SELLER_ID).replace(/\s+/g, ''),
    apiUrl: trimSlash(clean(env.MIZAN_FLICK_API_URL) || DEFAULT_API_URL),
    timeoutMs: Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
    replayMaxHours: Number.isInteger(replayHours) && replayHours > 0 ? replayHours : DEFAULT_REPLAY_MAX_HOURS,
  };
  return { ...cfg, env: `${cfg.apiUrl}/v3/${cfg.participantId}` };
}

/* ------------------------------------------------------------------------------------------------------------------
 * Flick API adapter: every assumption about Flick's wire format is in flickRequest() and readFlickDocument() below.
 *
 * Documented (https://docs.flick.network/global-einvoicing/uae-einvoicing, read 2026-12-21):
 *   - sandbox base URL https://sb-ae-api.flick.network; API key in the X-Flick-Auth-Key header on every call;
 *   - POST /v3/{participant_id}/documents issues a document; the body may be raw UBL 2.1 XML with
 *     Content-Type: application/xml; an optional Idempotency-Key header makes retries safe: "a repeated key returns
 *     the originally created document with is_duplicate: true";
 *   - 200 answer {status, message, data: {id, status, document_identifier, exchange_status, reporting_status,
 *     peppol_message_id, envelope_id, is_duplicate, created_at, warnings}};
 *   - 400 answer {status: "failed", message, errors: [{code, document_identifier, message, path}], warnings}; nothing
 *     is stored on a 400;
 *   - 403 when the participant is not active, 404 when it does not exist;
 *   - GET /v3/{participant_id}/documents/{document_id} returns {status, message, data: {id, status, exchange_status,
 *     reporting_status, reporting_reference, peppol_message_id, validation: {result, error_count}, ...}};
 *   - status: processing | completed | failed; exchange_status: pending | delivered | failed;
 *     reporting_status: pending | reported.
 *
 * Assumptions (the docs do not say; change them here if Flick's answers differ):
 *   A1. A bad or missing API key answers HTTP 401 (only 400/403/404 are documented for these endpoints).
 *   A2. 408, 429 and 5xx mean the document may or may not have been taken: the send is kept "not confirmed" and the
 *       refresh replays it with the same Idempotency-Key. Network errors and timeouts are handled the same way.
 *   A3. Flick keeps an Idempotency-Key long enough to cover a replay (the docs give no retention period), and a replay
 *       must carry exactly the same body, so the XML sent is kept with the attempt until Flick confirms it. A lost send
 *       is replayed only for MIZAN_FLICK_REPLAY_MAX_HOURS (default 24) after it started; past that the key may have
 *       expired at Flick and a replay could file a second document, so it waits for a manual reconciliation.
 *   A4. The XML upload gets the same JSON answer as the JSON upload (only the JSON example is shown).
 *   A5. A failed document's details are in data.errors or data.validation.errors, shaped like the 400 errors
 *       (the docs show only validation.result and validation.error_count); data.message is used when present.
 *   A6. Lifecycle "failed" or exchange "failed" means the document failed; lifecycle "completed" means done. A 2xx
 *       answer without the document ID or one of the three lifecycle statuses is not applied (the send stays not
 *       confirmed; a status check leaves the document as it was). reporting_status "reported" never goes back: once the
 *       tax authority has the document it is corrected only by a credit note, even if delivery failed.
 *   A7. Any other 4xx (409, 415, 422 ...) on a first send means Flick refused the request without storing it. A
 *       redirect is not followed (the key header must not go to another address) and counts the same way.
 *   A8. The production base URL is not published: it must be set in MIZAN_FLICK_API_URL.
 * ---------------------------------------------------------------------------------------------------------------- */

/** HTTP request for one Flick call: op 'issue' (send XML) or 'get' (read a document). */
export function flickRequest(cfg, op, { xml, idempotencyKey, documentId } = {}) {
  const base = `${cfg.apiUrl}/v3/${encodeURIComponent(cfg.participantId)}/documents`;
  if (op === 'issue') {
    return {
      url: base,
      init: {
        method: 'POST',
        headers: {
          'X-Flick-Auth-Key': cfg.apiKey,
          'Content-Type': 'application/xml',
          Accept: 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: xml,
      },
    };
  }
  return {
    url: `${base}/${encodeURIComponent(documentId)}`,
    init: { method: 'GET', headers: { 'X-Flick-Auth-Key': cfg.apiKey, Accept: 'application/json' } },
  };
}

/** Normalised view of a Flick document answer ({status, message, data: {...}}). */
export function readFlickDocument(body) {
  const d = body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : null;
  if (!d) return null;
  const errors = [d.errors, d.validation?.errors].find((list) => Array.isArray(list) && list.length) ?? [];
  return {
    id: clean(d.id),
    status: lower(d.status),
    exchangeStatus: lower(d.exchange_status),
    reportingStatus: lower(d.reporting_status),
    messageId: clean(d.peppol_message_id),
    isDuplicate: d.is_duplicate === true,
    validationResult: lower(d.validation?.result),
    errorCount: Number(d.validation?.error_count) || 0,
    errors,
    message: clean(d.message),
    warnings: [body.warnings, d.warnings].find((list) => Array.isArray(list) && list.length) ?? [],
  };
}

/* ---------------------------------------------------------------------------------------------------------------- */

function sanitize(text, cfg) {
  let out = String(text ?? '');
  if (cfg.apiKey) out = out.replaceAll(cfg.apiKey, '[redacted]');
  return out.length > MAX_ERROR_TEXT ? `${out.slice(0, MAX_ERROR_TEXT)}…` : out;
}

function formatIssue(item) {
  if (item == null) return '';
  if (typeof item !== 'object') return clean(item);
  const head = [clean(item.code), clean(typeof item.message === 'string' ? item.message : '')].filter(Boolean).join(': ');
  const nested = item.message && typeof item.message === 'object'
    ? Object.entries(item.message).map(([k, v]) => `${k}: ${clean(v)}`).join('; ')
    : '';
  const path = clean(item.path) ? ` (${clean(item.path)})` : '';
  return `${[head, nested].filter(Boolean).join(': ')}${path}`;
}

/** Readable error lines from a Flick error answer (400 errors array, or the generic {code, message} shape). */
function errorText(json, rawText, fallback) {
  if (json && typeof json === 'object') {
    const list = Array.isArray(json.errors) ? json.errors.map(formatIssue).filter(Boolean) : [];
    if (list.length) return [clean(json.message), ...list].filter(Boolean).join('\n');
    const single = formatIssue(json.error ?? json);
    if (single) return single;
  }
  return clean(rawText).slice(0, 300) || fallback;
}

const warningText = (doc) => doc.warnings.map(formatIssue).filter(Boolean).join('\n');

async function callFlick(cfg, { url, init }) {
  let res;
  try {
    // Redirects are not followed: the API key header must never be replayed to another address.
    res = await globalThis.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(cfg.timeoutMs) });
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return { reached: false, error: timedOut ? `no answer within ${Math.round(cfg.timeoutMs / 1000)} s` : sanitize(e?.cause?.code || e?.message || 'network error', cfg) };
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {
    return { reached: false, error: `the answer (HTTP ${res.status}) was cut off: ${sanitize(e?.message || 'unreadable', cfg)}` };
  }
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { reached: true, status: res.status, json, text };
}

/** What a send's answer means for the document (see assumptions A1, A2, A7). */
function classifySend(cfg, r) {
  if (!r.reached) return { outcome: 'unknown', error: `Flick did not confirm the document: ${r.error}` };
  const detail = () => sanitize(errorText(r.json, r.text, `HTTP ${r.status}`), cfg);
  if (r.status >= 200 && r.status < 300) {
    const doc = readFlickDocument(r.json);
    if (!doc?.id) return { outcome: 'unknown', error: 'Flick answered without a document ID' };
    if (!FLICK_LIFECYCLE.has(doc.status)) return { outcome: 'unknown', error: 'Flick answered without a known document status' };
    return { outcome: 'ok', doc };
  }
  if (r.status === 400) return { outcome: 'rejected', error: sanitize(errorText(r.json, r.text, 'Flick refused the document'), cfg) };
  if (r.status === 401) return { outcome: 'config', error: 'Flick refused the API key (HTTP 401); check MIZAN_FLICK_API_KEY' };
  if (r.status === 403) return { outcome: 'config', error: 'The Flick participant is not active (HTTP 403); finish its onboarding at Flick or check MIZAN_FLICK_PARTICIPANT_ID' };
  if (r.status === 404) return { outcome: 'config', error: 'Flick does not know this participant (HTTP 404); check MIZAN_FLICK_PARTICIPANT_ID' };
  if (r.status === 408 || r.status === 429 || r.status >= 500) {
    return { outcome: 'unknown', error: `Flick could not take the document now (HTTP ${r.status}): ${detail()}` };
  }
  return { outcome: 'refused', error: `Flick refused the request (HTTP ${r.status}): ${detail()}` };
}

/** Mizan filing state for a document Flick holds (assumption A6). */
function filingState(doc) {
  if (doc.status === 'failed' || doc.exchangeStatus === 'failed') return 'failed';
  if (doc.status === 'completed') return 'completed';
  return 'processing';
}

function failureText(doc, cfg) {
  const lines = doc.errors.map(formatIssue).filter(Boolean);
  const head = `Flick reports the document failed (status ${doc.status || '-'}, exchange ${doc.exchangeStatus || '-'})`;
  const validation = doc.validationResult ? `validation ${doc.validationResult}${doc.errorCount ? `, ${doc.errorCount} error(s)` : ''}` : '';
  return sanitize([head, validation, doc.message, ...lines].filter(Boolean).join('\n'), cfg);
}

/** Filing fields for a Flick answer; values the answer leaves out keep what the document already had (prev). */
function documentPatch(doc, cfg, prev = {}) {
  const state = filingState(doc);
  return {
    flick_state: state,
    flick_document_id: doc.id,
    flick_exchange_status: doc.exchangeStatus || clean(prev.flick_exchange_status) || null,
    // "reported" never goes back (assumption A6).
    flick_reporting_status: isFlickReported(prev) ? prev.flick_reporting_status : doc.reportingStatus || clean(prev.flick_reporting_status) || null,
    flick_message_id: doc.messageId || clean(prev.flick_message_id) || null,
    flick_error: state === 'failed' ? failureText(doc, cfg) : null,
  };
}

const STATE_MESSAGES = {
  processing: 'Sent to Flick; the e-invoice is being delivered',
  completed: 'Flick delivered the e-invoice',
  failed: 'Flick reports the e-invoice failed',
};

function parseMeta(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function snapshotFields(move) {
  const snap = {};
  for (const f of FLICK_FIELDS) if (move[f] != null && move[f] !== '') snap[f] = move[f];
  return snap;
}

/** Puts the Flick fields back as they were before an attempt that never reached Flick. */
function restorePatch(snapshot) {
  return Object.fromEntries(FLICK_FIELDS.map((f) => [f, snapshot && Object.hasOwn(snapshot, f) ? snapshot[f] : null]));
}

function owned(db, moveId, attemptId, state) {
  const current = read(db, 'account.move', moveId);
  if (!current || current.flick_state !== state || current.flick_attempt_id !== attemptId) {
    throw new Error('The Flick send was taken over by another request; reload the document');
  }
  return current;
}

/** Commits a patch on the move while the attempt still owns it. */
function commitOwned(store, moveId, attemptId, state, patch) {
  store.check?.();
  const db = store.get();
  owned(db, moveId, attemptId, state);
  store.commit(write(db, 'account.move', moveId, patch));
}

function checkUrl(cfg) {
  let url;
  try {
    url = new URL(cfg.apiUrl);
  } catch {
    throw new Error('MIZAN_FLICK_API_URL is not a valid address');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('MIZAN_FLICK_API_URL must be an https address');
  }
}

function configured(env) {
  const cfg = flickConfig(env);
  if (!cfg.apiKey || !cfg.participantId || !cfg.sellerId) throw new Error('Flick e-invoicing is not configured');
  checkUrl(cfg);
  return cfg;
}

function validateMove(db, move) {
  if (!move) throw new Error('Document not found');
  if (!['out_invoice', 'out_refund'].includes(move.move_type)) throw new Error('Only customer invoices and credit notes are sent to Flick');
  if (move.state !== 'posted') throw new Error('Post the document before sending it to Flick');
  if (!isUaeCompany(db, move)) throw new Error('Flick e-invoices are for UAE companies');
}

/** The seller's Peppol endpoint (TIN) and VAT number (TRN) as written in the XML. */
function sellerIds(xml) {
  const block = /<cac:AccountingSupplierParty>([\s\S]*?)<\/cac:AccountingSupplierParty>/.exec(xml)?.[1] ?? '';
  const endpoint = /<cbc:EndpointID\b[^>]*>([^<]*)<\/cbc:EndpointID>/.exec(block)?.[1];
  const trn = /<cac:PartyTaxScheme>\s*<cbc:CompanyID\b[^>]*>([^<]*)<\/cbc:CompanyID>/.exec(block)?.[1];
  return [endpoint, trn].map(clean).filter(Boolean);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Sends the XML (or replays it with the same key) and records what Flick answered. */
async function sendAndRecord(cfg, store, move, attemptId, meta, { firstSend }) {
  const req = flickRequest(cfg, 'issue', { xml: meta.xml, idempotencyKey: meta.idempotencyKey });
  const result = classifySend(cfg, await callFlick(cfg, req));
  const state = firstSend ? 'submitting' : 'unknown';

  if (result.outcome === 'ok') {
    const patch = documentPatch(result.doc, cfg);
    commitOwned(store, move.id, attemptId, state, { ...patch, flick_env: cfg.env, flick_attempt_id: null, flick_attempt_meta: null });
    const warnings = warningText(result.doc);
    const base = STATE_MESSAGES[patch.flick_state];
    const dup = result.doc.isDuplicate ? ' (Flick already had this document; no second copy was filed)' : '';
    return {
      accepted: true,
      state: patch.flick_state,
      documentId: result.doc.id,
      duplicate: result.doc.isDuplicate,
      message: `${base}${dup}${warnings ? `\nWarnings:\n${sanitize(warnings, cfg)}` : ''}`,
    };
  }
  if (result.outcome === 'rejected') {
    commitOwned(store, move.id, attemptId, state, {
      flick_state: 'rejected', flick_document_id: null, flick_exchange_status: null, flick_reporting_status: null,
      flick_message_id: null, flick_error: result.error, flick_env: cfg.env, flick_attempt_id: null, flick_attempt_meta: null,
    });
    return { accepted: false, state: 'rejected', message: `Flick rejected the e-invoice:\n${result.error}` };
  }
  if (result.outcome === 'unknown') {
    commitOwned(store, move.id, attemptId, state, {
      flick_state: 'unknown',
      flick_error: result.error,
      flick_attempt_meta: JSON.stringify({ ...meta, phase: 'unknown', lastTriedAt: new Date().toISOString() }),
    });
    return {
      accepted: false,
      unknown: true,
      state: 'unknown',
      message: `${result.error}\nRefresh the Flick status to resend it safely; Flick files it only once`,
    };
  }
  // config / refused: the request was not taken.
  if (firstSend) {
    commitOwned(store, move.id, attemptId, state, restorePatch(meta.priorSnapshot));
  } else {
    commitOwned(store, move.id, attemptId, state, { flick_error: result.error });
  }
  throw new Error(result.error);
}

/**
 * Send a posted UAE customer invoice or credit note to Flick as PINT AE UBL XML.
 * @param {Record<string, string | undefined>} env
 * @param {{get: () => object, commit: (next: object) => void, check?: () => void}} store
 * @param {{id: number | string}} input
 */
export async function submitFlickDocument(env, store, { id }) {
  const cfg = configured(env);
  let db0 = store.get();
  let move0 = read(db0, 'account.move', Number(id));
  validateMove(db0, move0);

  if (move0.flick_state === 'submitting') {
    if (activeAttempts.has(move0.flick_attempt_id)) throw new Error('A Flick send is already in progress for this document');
    // Left behind by a restart: it may have reached Flick, so it becomes "not confirmed" and is never sent fresh.
    const meta = parseMeta(move0.flick_attempt_meta) ?? {};
    commitOwned(store, move0.id, move0.flick_attempt_id, 'submitting', {
      flick_state: 'unknown',
      flick_error: 'The last send to Flick was interrupted; refresh the Flick status to finish it',
      flick_attempt_meta: JSON.stringify({ ...meta, phase: 'unknown' }),
    });
    return { accepted: false, unknown: true, state: 'unknown', message: 'The last send to Flick was interrupted; refresh the Flick status to finish it' };
  }
  const check = canSubmitToFlick(move0, cfg.env);
  if (!check.ok) throw new Error(check.reason);

  const errors = validatePintAeDocument(db0, move0);
  if (errors.length) throw new Error(`Cannot send to Flick:\n${errors.join('\n')}`);
  // The e-invoice UUID is permanent: assigned once, as the XML download does, and kept with the claim.
  const uuidPatch = clean(move0.pint_ae_uuid) ? {} : { pint_ae_uuid: randomUUID() };
  const xml = buildPintAeXml(write(db0, 'account.move', move0.id, uuidPatch), move0.id);
  if (!sellerIds(xml).includes(cfg.sellerId)) {
    throw new Error('The company TRN does not match MIZAN_FLICK_SELLER_ID');
  }

  const attemptId = randomUUID();
  const meta = {
    phase: 'posting',
    idempotencyKey: randomUUID(),
    startedAt: new Date().toISOString(),
    xmlSha256: sha256(xml),
    xml,
    priorSnapshot: snapshotFields(move0),
  };
  activeAttempts.add(attemptId);
  try {
    // Claim before sending: a second click or a second server process sees the claim and does not send again.
    store.check?.();
    db0 = store.get();
    move0 = read(db0, 'account.move', move0.id);
    if (move0.flick_state === 'submitting' || !canSubmitToFlick(move0, cfg.env).ok) throw new Error('A Flick send is already in progress for this document');
    store.commit(write(db0, 'account.move', move0.id, {
      ...uuidPatch,
      flick_state: 'submitting',
      flick_attempt_id: attemptId,
      flick_attempt_meta: JSON.stringify(meta),
      flick_env: cfg.env,
      flick_document_id: null,
      flick_exchange_status: null,
      flick_reporting_status: null,
      flick_message_id: null,
      flick_error: null,
    }));
    return await sendAndRecord(cfg, store, move0, attemptId, meta, { firstSend: true });
  } finally {
    activeAttempts.delete(attemptId);
  }
}

const REPLAY_EXPIRED_MESSAGE = 'The lost Flick send is older than MIZAN_FLICK_REPLAY_MAX_HOURS and is no longer replayed; check the document in Flick and reconcile it by hand';

/** When the attempt started (ms), or null when the attempt does not say. */
function attemptStartedAt(meta) {
  const t = Date.parse(meta?.startedAt ?? '');
  return Number.isFinite(t) ? t : null;
}

/** Whether a lost send is past the replay window (assumption A3); an attempt with no start time is never replayed blind. */
function replayExpired(cfg, meta, now = Date.now()) {
  const started = attemptStartedAt(meta);
  return started == null || now - started > cfg.replayMaxHours * 3600000;
}

/** Replays a send whose answer was lost, with its original Idempotency-Key and XML (assumption A3). */
async function reconcile(cfg, store, move) {
  const meta = parseMeta(move.flick_attempt_meta);
  if (!meta?.idempotencyKey || typeof meta.xml !== 'string' || !meta.xml || (meta.xmlSha256 && sha256(meta.xml) !== meta.xmlSha256)) {
    const msg = 'The lost Flick send cannot be replayed automatically; check the document in Flick and reconcile it by hand';
    commitOwned(store, move.id, move.flick_attempt_id, 'unknown', { flick_error: msg });
    return { found: false, state: 'unknown', message: msg };
  }
  if (replayExpired(cfg, meta)) {
    if (move.flick_error !== REPLAY_EXPIRED_MESSAGE) {
      commitOwned(store, move.id, move.flick_attempt_id, 'unknown', { flick_error: REPLAY_EXPIRED_MESSAGE });
    }
    return { found: false, expired: true, state: 'unknown', message: REPLAY_EXPIRED_MESSAGE };
  }
  activeAttempts.add(move.flick_attempt_id);
  try {
    return await sendAndRecord(cfg, store, move, move.flick_attempt_id, meta, { firstSend: false });
  } finally {
    activeAttempts.delete(move.flick_attempt_id);
  }
}

/**
 * Refresh the Flick status of a sent document, or finish a send whose answer was lost.
 * @param {Record<string, string | undefined>} env
 * @param {{get: () => object, commit: (next: object) => void, check?: () => void}} store
 * @param {{id: number | string}} input
 */
export async function refreshFlickStatus(env, store, { id }) {
  const cfg = configured(env);
  const db0 = store.get();
  let move = read(db0, 'account.move', Number(id));
  validateMove(db0, move);

  if (move.flick_state === 'submitting' || move.flick_state === 'unknown') {
    if (activeAttempts.has(move.flick_attempt_id)) throw new Error('A Flick send is already in progress for this document');
  }
  const check = canRefreshFlick(move, cfg.env);
  if (!check.ok) throw new Error(check.reason);
  if (move.flick_state === 'submitting') {
    commitOwned(store, move.id, move.flick_attempt_id, 'submitting', {
      flick_state: 'unknown',
      flick_attempt_meta: JSON.stringify({ ...(parseMeta(move.flick_attempt_meta) ?? {}), phase: 'unknown' }),
    });
    move = read(store.get(), 'account.move', move.id);
  }
  if (move.flick_state === 'unknown') return reconcile(cfg, store, move);

  const documentId = clean(move.flick_document_id);
  const r = await callFlick(cfg, flickRequest(cfg, 'get', { documentId }));
  if (!r.reached) throw new Error(`Flick status check failed: ${r.error}`);
  if (r.status === 401) throw new Error('Flick refused the API key (HTTP 401); check MIZAN_FLICK_API_KEY');
  if (r.status === 404) throw new Error('Flick has no such document for the configured participant (HTTP 404)');
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`Flick status check failed (HTTP ${r.status}): ${sanitize(errorText(r.json, r.text, 'no details'), cfg)}`);
  }
  const doc = readFlickDocument(r.json);
  const malformed = !doc?.id ? 'Flick answered the status check without a document ID'
    : doc.id !== documentId ? 'Flick answered the status check with another document'
      : !FLICK_LIFECYCLE.has(doc.status) ? 'Flick answered the status check without a known document status' : null;

  store.check?.();
  const current = read(store.get(), 'account.move', move.id);
  if (!current || current.flick_document_id !== documentId || current.flick_state !== move.flick_state) {
    throw new Error('The Flick status changed while refreshing; reload and try again');
  }
  if (malformed) {
    // The filing fields stay as they were; the error is noted (a failed document keeps its failure details).
    if (current.flick_state !== 'failed' && current.flick_error !== malformed) {
      store.commit(write(store.get(), 'account.move', move.id, { flick_error: malformed }));
    }
    throw new Error(malformed);
  }
  const patch = documentPatch(doc, cfg, current);
  store.commit(write(store.get(), 'account.move', move.id, patch));
  const message = patch.flick_state === 'processing'
    ? 'Flick is still delivering the e-invoice'
    : patch.flick_state === 'failed' ? `${STATE_MESSAGES.failed}:\n${patch.flick_error}` : STATE_MESSAGES.completed;
  return { found: true, state: patch.flick_state, documentId, message };
}

/** Whether the scheduler should pick a document up: open at Flick, a lost send to replay, or a claim left by a restart. */
function pollable(cfg, m, now) {
  if (m.state !== 'posted' || m.flick_env !== cfg.env) return false;
  if (m.flick_state === 'processing') return true;
  if (m.flick_state !== 'unknown' && m.flick_state !== 'submitting') return false;
  if (activeAttempts.has(m.flick_attempt_id)) return false;
  const meta = parseMeta(m.flick_attempt_meta);
  if (m.flick_state === 'submitting') {
    // Not owned by this process; old enough that no request in another process can still be running under it.
    const started = attemptStartedAt(meta);
    return started == null || now - started > cfg.timeoutMs + ABANDONED_GRACE_MS;
  }
  // Past the replay window it is left for a manual reconciliation, once the document says so.
  return !replayExpired(cfg, meta, now) || m.flick_error !== REPLAY_EXPIRED_MESSAGE;
}

/** Refreshes every document still open at Flick (scheduled); one failure does not stop the others. */
export async function pollFlickDocuments(env, store, { onError } = {}) {
  const cfg = flickConfig(env);
  const now = Date.now();
  const open = (store.get().records['account.move'] ?? []).filter((m) => pollable(cfg, m, now)).map((m) => m.id);
  const results = [];
  for (const id of open) {
    try {
      results.push({ id, ...(await refreshFlickStatus(env, store, { id })) });
    } catch (error) {
      onError?.(id, error);
      results.push({ id, error: error.message });
    }
  }
  return results;
}
