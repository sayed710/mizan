// Egyptian Tax Authority (ETA) e-invoice v1.0 server-side signing, submission, and status refresh.
import { randomUUID } from 'node:crypto';
import { read, write } from '../src/orm.js';
import { buildEta, canRefreshEta, canSubmitToEta, etaParties, isEgyptCompany, serializeEta } from '../src/models/etaEg.js';

const DEFAULT_ID_URL = 'https://id.preprod.eta.gov.eg';
const DEFAULT_API_URL = 'https://api.preprod.invoicing.eta.gov.eg';
const DEFAULT_DOCUMENT_STATUS_PATH = '/api/v1.0/documents/{uuid}/details';
const DEFAULT_SEARCH_DOCUMENTS_PATH = '/api/v1.0/documents/search';
const DEFAULT_RECENT_DOCUMENTS_PATH = '/api/v1.0/documents/recent';
const ETA_TIMEOUT_MS = 30000;
const TOKEN_REFRESH_MARGIN_MS = 30000;
const ETA_CLOCK_SKEW_MS = 5 * 60 * 1000;
const ETA_MAX_SEARCH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const ETA_SEARCH_PAGE_SIZE = 100;
const ETA_MAX_SEARCH_PAGES = 200;
const ETA_SNAPSHOT_FIELDS = ['eta_uuid', 'eta_state', 'eta_long_id', 'eta_submission_uuid', 'eta_env', 'eta_accepted_parties', 'eta_error', 'eta_attempt_id', 'eta_attempt_meta'];

const clean = (v) => String(v ?? '').trim();
const trimSlash = (url) => url.replace(/\/+$/, '');

// Cached OAuth2 bearer tokens keyed by identity host + credentials; held in memory only.
const tokenCache = new Map();
// Active attempt IDs owned by in-flight submitEtaDocument calls in this process; empty after a restart.
const activeAttempts = new Set();

export function clearEtaTokenCache() {
  tokenCache.clear();
}

/** Read ETA integration configuration from environment variables, keeping unconfirmed spec items configurable. */
export function etaConfig(env = process.env) {
  return {
    clientId: clean(env?.MIZAN_ETA_CLIENT_ID),
    clientSecret: clean(env?.MIZAN_ETA_CLIENT_SECRET),
    taxpayerId: clean(env?.MIZAN_ETA_TAXPAYER_ID),
    signerUrl: clean(env?.MIZAN_ETA_SIGNER_URL),
    signerToken: clean(env?.MIZAN_ETA_SIGNER_TOKEN),
    unsignedTest: clean(env?.MIZAN_ETA_UNSIGNED_TEST) === '1',
    idUrl: trimSlash(clean(env?.MIZAN_ETA_ID_URL) || DEFAULT_ID_URL),
    apiUrl: trimSlash(clean(env?.MIZAN_ETA_API_URL) || DEFAULT_API_URL),
    // Unconfirmed spec points stay overridable via env rather than hard-coded guesses.
    invoiceType: clean(env?.MIZAN_ETA_INVOICE_TYPE) || null,
    creditType: clean(env?.MIZAN_ETA_CREDIT_TYPE) || null,
    // ETA's field table says `type`, but its signed sample (files/one-doc-I.json) and live integrations send this name.
    signatureKey: clean(env?.MIZAN_ETA_SIGNATURE_KEY) || 'signatureType',
    signatureType: clean(env?.MIZAN_ETA_SIGNATURE_TYPE) || 'I',
    referenceKey: clean(env?.MIZAN_ETA_REFERENCE_KEY) || 'references',
    documentStatusPath: clean(env?.MIZAN_ETA_DOCUMENT_STATUS_PATH) || DEFAULT_DOCUMENT_STATUS_PATH,
    searchDocumentsPath: clean(env?.MIZAN_ETA_SEARCH_DOCUMENTS_PATH) || clean(env?.MIZAN_ETA_RECENT_DOCUMENTS_PATH) || DEFAULT_SEARCH_DOCUMENTS_PATH,
    recentDocumentsPath: clean(env?.MIZAN_ETA_RECENT_DOCUMENTS_PATH) || DEFAULT_RECENT_DOCUMENTS_PATH,
  };
}

/** Credentials, plus a signer, or a test address when this is unsigned testing. */
export const etaConfigured = (cfg) => !!(cfg.clientId && cfg.clientSecret && cfg.taxpayerId && (cfg.unsignedTest ? isEtaTestAddress(cfg.apiUrl) : cfg.signerUrl));

/** ETA's test address, or this machine (the simulator): the only places an unsigned document may go. */
function isEtaTestAddress(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return (protocol === 'https:' && hostname.endsWith('.preprod.invoicing.eta.gov.eg')) || ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

/** Credentials and documents go to the configured address only: a redirect is an error answer, not a new address. */
const etaFetch = (url, init) => globalThis.fetch(url, { ...init, redirect: 'manual' });

function sanitize(text, cfg, extraSecrets = []) {
  let out = String(text ?? '');
  for (const secret of [cfg.clientSecret, cfg.clientId, cfg.signerToken, ...extraSecrets]) {
    if (secret) out = out.replaceAll(secret, '[redacted]');
  }
  return out;
}

function applyUnconfirmedOverrides(document, move, cfg) {
  const out = { ...document };
  if (move.move_type === 'out_refund' && cfg.creditType) out.documentType = cfg.creditType;
  else if (move.move_type === 'out_invoice' && cfg.invoiceType) out.documentType = cfg.invoiceType;
  if (cfg.referenceKey !== 'references' && Array.isArray(out.references)) {
    const refs = out.references;
    delete out.references;
    out[cfg.referenceKey] = refs;
  }
  return out;
}

async function fetchToken(cfg, fetchFn, { forceRefresh = false } = {}) {
  const cacheKey = `${cfg.idUrl}\0${cfg.clientId}\0${cfg.clientSecret}`;
  if (!forceRefresh) {
    const cached = tokenCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.accessToken;
  } else {
    tokenCache.delete(cacheKey);
  }

  const credentials = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
  let res;
  try {
    res = await fetchFn(`${cfg.idUrl}/connect/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'InvoicingAPI' }).toString(),
      signal: AbortSignal.timeout(ETA_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`ETA authentication failed: ${sanitize(e?.message || 'network error', cfg)}`, { cause: e });
  }
  if (!res.ok) {
    throw new Error(`ETA authentication failed (HTTP ${res.status})`);
  }

  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error('ETA authentication failed: invalid JSON response', { cause: e });
  }
  const accessToken = clean(data?.access_token);
  if (!accessToken) throw new Error('ETA authentication failed: missing access token');

  const expiresInSec = Number(data?.expires_in);
  const now = Date.now();
  let expiresAt;
  if (Number.isFinite(expiresInSec)) {
    if (expiresInSec <= 0) {
      expiresAt = now;
    } else {
      const ttlMs = expiresInSec * 1000;
      const margin = Math.min(TOKEN_REFRESH_MARGIN_MS, Math.floor(ttlMs * 0.1));
      expiresAt = now + ttlMs - margin;
    }
  } else {
    expiresAt = now + 3600 * 1000 - TOKEN_REFRESH_MARGIN_MS;
  }
  tokenCache.set(cacheKey, { accessToken, expiresAt });
  return accessToken;
}

async function signSerialized(cfg, serialized, fetchFn) {
  let res;
  try {
    res = await fetchFn(cfg.signerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', ...(cfg.signerToken ? { Authorization: `Bearer ${cfg.signerToken}` } : {}) },
      body: serialized,
      signal: AbortSignal.timeout(ETA_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`ETA signing failed: ${sanitize(e?.message || 'network error', cfg)}`, { cause: e });
  }
  if (!res.ok) {
    throw new Error(`ETA signing failed (HTTP ${res.status})`);
  }
  const raw = (await res.text()).trim();
  let signature = raw;
  if (raw.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error('ETA signer returned invalid JSON', { cause: e });
    }
    signature = clean(parsed?.signature ?? parsed?.value ?? parsed?.cades ?? parsed?.data);
  } else if (raw.startsWith('"')) {
    try {
      signature = clean(JSON.parse(raw));
    } catch (e) {
      throw new Error('ETA signer returned invalid JSON', { cause: e });
    }
  }
  if (!signature) throw new Error('ETA signer returned an empty signature');
  return signature;
}

function formatEtaError(err) {
  if (!err) return 'Document rejected by ETA';
  if (typeof err === 'string') return err;
  const head = [clean(err.code), clean(err.message)].filter(Boolean).join(': ') || 'Document rejected by ETA';
  const target = clean(err.target) ? ` (${clean(err.target)})` : '';
  const details = Array.isArray(err.details)
    ? err.details.map((d) => (typeof d === 'string' ? d : [clean(d?.code), clean(d?.message), clean(d?.propertyPath || d?.target)].filter(Boolean).join(': '))).filter(Boolean)
    : [];
  return details.length ? `${head}${target}\n${details.join('\n')}` : `${head}${target}`;
}

function parseErrorPayload(rawText) {
  if (!rawText) return { code: '', message: '' };
  try {
    const parsed = JSON.parse(rawText);
    const err = parsed?.error ?? parsed;
    return {
      code: clean(err?.code),
      message: clean(err?.message) || formatEtaError(err),
    };
  } catch {
    return { code: '', message: clean(rawText).slice(0, 300) };
  }
}

async function postDocumentSubmission(cfg, signedDoc, token, fetchFn) {
  let res;
  try {
    res = await fetchFn(`${cfg.apiUrl}/api/v1.0/documentsubmissions/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ documents: [signedDoc] }),
      signal: AbortSignal.timeout(ETA_TIMEOUT_MS),
    });
  } catch (e) {
    return {
      outcome: 'unknown',
      error: `ETA submission outcome unknown: ${sanitize(e?.message || 'network error', cfg, [token])}`,
    };
  }

  if (res.status === 401) return { retryAuth: true };

  let rawText;
  try {
    rawText = await res.text();
  } catch (e) {
    return {
      outcome: 'unknown',
      error: `ETA submission outcome unknown: ${sanitize(e?.message || 'unreadable response', cfg, [token])}`,
    };
  }

  if (!res.ok) {
    const { code, message } = parseErrorPayload(rawText);
    if (res.status === 422) {
      const retryAfter = clean(res.headers?.get?.('retry-after')) || 'unspecified';
      const reason = sanitize([code, message].filter(Boolean).join(': ') || 'DuplicateSubmission', cfg, [token]);
      return {
        outcome: 'definitive_error',
        error: `ETA submission rejected (422 ${reason}). Retry-After: ${retryAfter}`,
      };
    }
    const detail = sanitize([code, message].filter(Boolean).join(': ') || res.statusText || 'Request failed', cfg, [token]);
    if (res.status === 400 || res.status === 403) {
      return {
        outcome: 'definitive_error',
        error: `ETA submission failed (HTTP ${res.status}): ${detail}`,
      };
    }
    return {
      outcome: 'unknown',
      error: `ETA submission outcome unknown (HTTP ${res.status}): ${detail}`,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      outcome: 'unknown',
      error: 'ETA submission outcome unknown: invalid JSON response',
    };
  }
  const validDocList = (list) => list === undefined
    || (Array.isArray(list) && list.every((item) => item && typeof item === 'object' && !Array.isArray(item)));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !validDocList(parsed.acceptedDocuments) || !validDocList(parsed.rejectedDocuments)
    || (!Array.isArray(parsed.acceptedDocuments) && !Array.isArray(parsed.rejectedDocuments))) {
    return {
      outcome: 'unknown',
      error: 'ETA submission outcome unknown: unexpected response structure',
    };
  }
  return { outcome: 'ok', data: parsed };
}

function parseAttemptMeta(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function idleAttemptMeta(priorUuids, priorSubmissionUuids) {
  return priorUuids.length || priorSubmissionUuids.length
    ? JSON.stringify({ priorUuids, priorSubmissionUuids })
    : null;
}

function snapshotEtaFields(move) {
  const snap = {};
  for (const f of ETA_SNAPSHOT_FIELDS) {
    if (Object.hasOwn(move, f)) snap[f] = move[f];
  }
  return snap;
}

function restoreSnapshot(db, moveId, snapshot) {
  const hasSnap = snapshot && typeof snapshot === 'object';
  const current = (db.records['account.move'] ?? []).find((m) => m.id === moveId);
  const patch = {};
  for (const f of ETA_SNAPSHOT_FIELDS) {
    if (hasSnap && Object.hasOwn(snapshot, f)) patch[f] = snapshot[f];
    else if (current && Object.hasOwn(current, f)) patch[f] = null;
  }
  const written = Object.keys(patch).length ? write(db, 'account.move', moveId, patch) : db;
  const rec = (written.records['account.move'] ?? []).find((m) => m.id === moveId);
  const cleaned = { ...rec };
  for (const f of ETA_SNAPSHOT_FIELDS) {
    if (!hasSnap || !Object.hasOwn(snapshot, f)) delete cleaned[f];
  }
  return {
    ...written,
    records: {
      ...written.records,
      'account.move': (written.records['account.move'] ?? []).map((m) => (m.id === moveId ? cleaned : m)),
    },
  };
}

function assertAttemptOwnership(db, moveId, attemptId, expectedState = 'submitting') {
  const current = read(db, 'account.move', moveId);
  if (!current || current.eta_state !== expectedState || current.eta_attempt_id !== attemptId) {
    throw new Error('ETA submission claim was superseded');
  }
  return current;
}

const joinApiPath = (apiUrl, path) => `${apiUrl}${path.startsWith('/') ? path : `/${path}`}`;

async function fetchEtaJson(cfg, url, token, fetchFn, label) {
  let activeToken = token;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res;
    try {
      res = await fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${activeToken}` },
        signal: AbortSignal.timeout(ETA_TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error(`${label} failed: ${sanitize(e?.message || 'network error', cfg, [activeToken])}`, { cause: e });
    }
    if (res.status === 401 && attempt === 0) {
      activeToken = await fetchToken(cfg, fetchFn, { forceRefresh: true });
      continue;
    }
    const rawText = await res.text();
    if (!res.ok) {
      const { code, message } = parseErrorPayload(rawText);
      const detail = sanitize([code, message].filter(Boolean).join(': ') || res.statusText || 'Request failed', cfg, [activeToken]);
      throw new Error(`${label} failed (HTTP ${res.status}): ${detail}`);
    }
    try {
      return { data: JSON.parse(rawText), token: activeToken };
    } catch (e) {
      throw new Error(`${label} failed: invalid JSON response`, { cause: e });
    }
  }
  throw new Error(`${label} failed (HTTP 401): Unauthorized`);
}

function extractValidationErrorText(doc, cfg, token) {
  const steps = Array.isArray(doc?.validationResults?.validationSteps) ? doc.validationResults.validationSteps : [];
  const stepErrors = steps
    .filter((s) => clean(s?.status).toLowerCase() !== 'valid' && s?.error)
    .map((s) => {
      const err = s.error;
      const head = [clean(err.errorCode ?? err.code), clean(err.error ?? err.message ?? s.name)].filter(Boolean).join(': ');
      const inner = Array.isArray(err.innerError) ? err.innerError : Array.isArray(err.details) ? err.details : [];
      const sub = inner.map((d) => [clean(d?.errorCode ?? d?.code), clean(d?.error ?? d?.message), clean(d?.propertyPath ?? d?.target)].filter(Boolean).join(': ')).filter(Boolean);
      return sub.length ? `${head}\n${sub.join('\n')}` : head;
    })
    .filter(Boolean);
  if (stepErrors.length) return sanitize(stepErrors.join('\n'), cfg, [token]);
  if (doc?.error) return sanitize(formatEtaError(doc.error), cfg, [token]);
  return 'Validation failed on ETA';
}

function validateMoveForEtaAction(db, move) {
  if (!move) throw new Error('Document not found');
  if (!['out_invoice', 'out_refund'].includes(move.move_type)) {
    throw new Error('Only customer invoices and credit notes can be submitted to ETA');
  }
  if (move.state !== 'posted') {
    throw new Error('Post the document before submitting it to ETA');
  }
  if (!isEgyptCompany(db, move)) {
    throw new Error('ETA documents are for Egyptian companies');
  }
}

/**
 * Sign and submit a posted Egyptian customer invoice or credit note to the ETA e-invoicing API.
 * @param {Record<string, string | undefined>} env
 * @param {{get: () => object, commit: (next: object) => void, check?: () => void}} store
 * @param {{id: number | string}} input
 */
export async function submitEtaDocument(env, store, { id }) {
  const cfg = etaConfig(env);
  if (cfg.unsignedTest && !isEtaTestAddress(cfg.apiUrl)) {
    throw new Error('Unsigned ETA documents can only be sent to the ETA test environment');
  }
  if (!etaConfigured(cfg)) {
    throw new Error('ETA integration is not configured');
  }
  if (cfg.signatureType.toUpperCase() !== 'I') {
    throw new Error('Unsupported MIZAN_ETA_SIGNATURE_TYPE: ETA requires an issuer (I) signature; provider-only signing is not supported');
  }

  let db0 = store.get();
  let move0 = read(db0, 'account.move', Number(id));
  validateMoveForEtaAction(db0, move0);

  if (move0.eta_state === 'submitting') {
    if (move0.eta_attempt_id && activeAttempts.has(move0.eta_attempt_id)) {
      throw new Error('An ETA submission is already in progress for this document');
    }
    const abandonedMeta = parseAttemptMeta(move0.eta_attempt_meta);
    if (abandonedMeta?.phase === 'posting') {
      // A POST may already have reached ETA before restart: move to unknown without reposting.
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move0.id, move0.eta_attempt_id, 'submitting');
      store.commit(write(freshDb, 'account.move', move0.id, {
        eta_state: 'unknown',
        eta_attempt_meta: JSON.stringify({ ...abandonedMeta, phase: 'unknown' }),
        eta_uuid: null,
        eta_error: 'Previous ETA submission was interrupted while sending; checking ETA for its status',
      }));
      return {
        accepted: false,
        unknown: true,
        state: 'unknown',
        message: 'ETA submission outcome is unknown; refresh status from ETA instead of resubmitting',
      };
    }
    // Pre-POST crash never reached ETA: release the abandoned claim before checking eligibility.
    store.check?.();
    const freshDb = store.get();
    assertAttemptOwnership(freshDb, move0.id, move0.eta_attempt_id, 'submitting');
    store.commit(restoreSnapshot(freshDb, move0.id, abandonedMeta?.priorSnapshot));
    db0 = store.get();
    move0 = read(db0, 'account.move', move0.id);
  }
  const submitCheck = canSubmitToEta(move0, cfg.apiUrl);
  if (!submitCheck.ok) {
    throw new Error(submitCheck.reason);
  }

  const { document, errors } = buildEta(db0, move0, { etaEnv: cfg.apiUrl });
  if (errors.length) {
    throw new Error(`Cannot submit to ETA:\n${errors.join('\n')}`);
  }
  if (clean(document.issuer?.id) !== cfg.taxpayerId) {
    throw new Error('The company Tax ID does not match the configured ETA taxpayer ID');
  }

  const docToSign = applyUnconfirmedOverrides(document, move0, cfg);
  // ETA checks no signature on version 0.9, whose structure is otherwise that of 1.0.
  if (cfg.unsignedTest) docToSign.documentTypeVersion = '0.9';
  const serialized = serializeEta(docToSign);
  const parties = etaParties(docToSign);
  const attemptId = randomUUID();
  const fetchFn = etaFetch;
  const existingMeta = parseAttemptMeta(move0.eta_attempt_meta);
  const priorUuids = [...new Set([
    ...(existingMeta?.priorUuids ?? []),
    ...(clean(move0.eta_uuid) ? [clean(move0.eta_uuid).toUpperCase()] : []),
  ])];
  const priorSubmissionUuids = [...new Set([
    ...(existingMeta?.priorSubmissionUuids ?? []),
    ...(clean(move0.eta_submission_uuid) ? [clean(move0.eta_submission_uuid)] : []),
  ])];
  const priorSnapshot = snapshotEtaFields(move0);
  const signingMeta = {
    phase: 'signing',
    internalId: clean(docToSign.internalID),
    issuerId: clean(docToSign.issuer?.id),
    startedAt: new Date().toISOString(),
    priorUuids,
    priorSubmissionUuids,
    priorSnapshot,
  };

  activeAttempts.add(attemptId);
  try {
    // Claim the document before signing so overlapping clicks or restores cannot double-file.
    const clearIfPresent = (field) => (move0[field] != null ? { [field]: null } : {});
    const claimedDb = write(db0, 'account.move', move0.id, {
      eta_state: 'submitting',
      eta_attempt_id: attemptId,
      eta_attempt_meta: JSON.stringify(signingMeta),
      eta_env: cfg.apiUrl,
      ...clearIfPresent('eta_uuid'),
      ...clearIfPresent('eta_long_id'),
      ...clearIfPresent('eta_submission_uuid'),
      ...clearIfPresent('eta_error'),
      eta_accepted_parties: parties,
    });
    store.commit(claimedDb);

    let token;
    let signature;
    try {
      token = await fetchToken(cfg, fetchFn);
      if (!cfg.unsignedTest) signature = await signSerialized(cfg, serialized, fetchFn);
    } catch (e) {
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move0.id, attemptId, 'submitting');
      store.commit(restoreSnapshot(freshDb, move0.id, priorSnapshot));
      throw e;
    }

    store.check?.();
    const postingMeta = { ...signingMeta, phase: 'posting', startedAt: new Date().toISOString() };
    const prePostDb = store.get();
    assertAttemptOwnership(prePostDb, move0.id, attemptId, 'submitting');
    store.commit(write(prePostDb, 'account.move', move0.id, {
      eta_attempt_meta: JSON.stringify(postingMeta),
    }));

    const signedDoc = {
      ...docToSign,
      signatures: cfg.unsignedTest ? [] : [{ [cfg.signatureKey]: cfg.signatureType, value: signature }],
    };

    let submission = await postDocumentSubmission(cfg, signedDoc, token, fetchFn);
    if (submission.retryAuth) {
      try {
        token = await fetchToken(cfg, fetchFn, { forceRefresh: true });
      } catch (e) {
        store.check?.();
        const freshDb = store.get();
        assertAttemptOwnership(freshDb, move0.id, attemptId, 'submitting');
        store.commit(restoreSnapshot(freshDb, move0.id, priorSnapshot));
        throw e;
      }
      store.check?.();
      submission = await postDocumentSubmission(cfg, signedDoc, token, fetchFn);
      if (submission.retryAuth) {
        submission = { outcome: 'definitive_error', error: 'ETA submission failed (HTTP 401): Unauthorized' };
      }
    }

    if (submission.outcome === 'definitive_error') {
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move0.id, attemptId, 'submitting');
      store.commit(restoreSnapshot(freshDb, move0.id, priorSnapshot));
      throw new Error(submission.error);
    }

    const markUnknown = (errorMsg) => {
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move0.id, attemptId, 'submitting');
      store.commit(write(freshDb, 'account.move', move0.id, {
        eta_state: 'unknown',
        eta_attempt_id: attemptId,
        eta_attempt_meta: JSON.stringify({ ...postingMeta, phase: 'unknown' }),
        eta_env: cfg.apiUrl,
        eta_uuid: null,
        eta_long_id: null,
        eta_submission_uuid: null,
        eta_accepted_parties: parties,
        eta_error: errorMsg,
      }));
      return {
        accepted: false,
        unknown: true,
        state: 'unknown',
        message: 'ETA submission outcome is unknown; refresh status from ETA instead of resubmitting',
      };
    };

    if (submission.outcome === 'unknown') {
      return markUnknown(submission.error);
    }

    const data = submission.data ?? {};
    const internalId = clean(docToSign.internalID);
    const acceptedList = Array.isArray(data.acceptedDocuments) ? data.acceptedDocuments : [];
    const rejectedList = Array.isArray(data.rejectedDocuments) ? data.rejectedDocuments : [];
    const accepted = acceptedList.find((d) => !d?.internalId || clean(d.internalId) === internalId);
    const rejected = rejectedList.find((d) => !d?.internalId || clean(d.internalId) === internalId);

    if (accepted) {
      const uuid = clean(accepted.uuid).toUpperCase();
      if (!uuid) {
        return markUnknown('ETA returned an unexpected submission response');
      }
      const longId = clean(accepted.longId) || null;
      const submissionUuid = clean(data.submissionUUID) || null;
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move0.id, attemptId, 'submitting');
      store.commit(write(freshDb, 'account.move', move0.id, {
        eta_state: 'submitted',
        eta_attempt_id: null,
        eta_attempt_meta: idleAttemptMeta(priorUuids, priorSubmissionUuids),
        eta_env: cfg.apiUrl,
        eta_uuid: uuid,
        eta_long_id: longId,
        eta_submission_uuid: submissionUuid,
        eta_accepted_parties: parties,
        eta_error: null,
      }));
      return {
        accepted: true,
        state: 'submitted',
        message: 'Submitted to ETA (awaiting validation)',
        uuid,
        longId,
        submissionUuid,
      };
    }

    if (rejected) {
      const errorText = sanitize(formatEtaError(rejected.error), cfg, [token]);
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move0.id, attemptId, 'submitting');
      store.commit(write(freshDb, 'account.move', move0.id, {
        eta_state: 'rejected',
        eta_attempt_id: null,
        eta_attempt_meta: idleAttemptMeta(priorUuids, priorSubmissionUuids),
        eta_env: cfg.apiUrl,
        eta_uuid: null,
        eta_long_id: null,
        eta_submission_uuid: null,
        eta_accepted_parties: null,
        eta_error: errorText,
      }));
      return {
        accepted: false,
        state: 'rejected',
        message: `ETA rejected the document: ${errorText}`,
      };
    }

    return markUnknown('ETA returned an unexpected submission response');
  } finally {
    activeAttempts.delete(attemptId);
  }
}

function matchesAttempt(item, { targetInternalId, targetIssuerId, priorUuids, priorSubmissionUuids, startedMs }) {
  if (!item || typeof item !== 'object') return false;
  if (clean(item.internalId ?? item.internalID) !== targetInternalId) return false;
  const itemIssuer = clean(item.issuerId);
  if (itemIssuer && itemIssuer !== targetIssuerId) return false;
  const itemUuid = clean(item.uuid).toUpperCase();
  if (itemUuid && priorUuids.has(itemUuid)) return false;
  const itemSubUuid = clean(item.submissionUUID ?? item.submissionUuid);
  if (itemSubUuid && priorSubmissionUuids.has(itemSubUuid)) return false;
  const receivedRaw = clean(item.dateTimeReceived ?? item.submissionDate);
  if (receivedRaw && Number.isFinite(startedMs)) {
    const receivedMs = Date.parse(receivedRaw);
    if (Number.isFinite(receivedMs) && receivedMs < startedMs - ETA_CLOCK_SKEW_MS) return false;
  }
  return true;
}

async function searchAttemptDocuments(cfg, token, fetchFn, meta) {
  const targetInternalId = clean(meta?.internalId);
  const targetIssuerId = clean(meta?.issuerId);
  if (!targetInternalId || !targetIssuerId) {
    return { token, matches: [], missingMeta: true };
  }
  const priorUuids = new Set((meta.priorUuids ?? []).map((u) => clean(u).toUpperCase()).filter(Boolean));
  const priorSubmissionUuids = new Set((meta.priorSubmissionUuids ?? []).map((u) => clean(u)).filter(Boolean));
  const startedMs = meta.startedAt ? Date.parse(meta.startedAt) : NaN;
  const fromMs = Number.isFinite(startedMs) ? startedMs - ETA_CLOCK_SKEW_MS : Date.now() - 24 * 60 * 60 * 1000;
  const toMs = Math.max(fromMs + 1000, Date.now() + ETA_CLOCK_SKEW_MS);

  const matches = [];
  const seenUuids = new Set();
  const isRecentPath = cfg.searchDocumentsPath.includes('/recent');
  let activeToken = token;

  for (let winStart = fromMs; winStart < toMs; winStart += ETA_MAX_SEARCH_WINDOW_MS) {
    const winEnd = Math.min(toMs, winStart + ETA_MAX_SEARCH_WINDOW_MS);
    const fromIso = new Date(winStart).toISOString();
    const toIso = new Date(winEnd).toISOString();

    if (isRecentPath) {
      for (let pageNo = 1; pageNo <= ETA_MAX_SEARCH_PAGES; pageNo += 1) {
        const url = new URL(joinApiPath(cfg.apiUrl, cfg.searchDocumentsPath));
        url.searchParams.set('submissionDateFrom', fromIso);
        url.searchParams.set('submissionDateTo', toIso);
        url.searchParams.set('direction', 'Sent');
        url.searchParams.set('issuerId', targetIssuerId);
        url.searchParams.set('pageSize', String(ETA_SEARCH_PAGE_SIZE));
        url.searchParams.set('pageNo', String(pageNo));
        const res = await fetchEtaJson(cfg, url.toString(), activeToken, fetchFn, 'ETA lookup');
        activeToken = res.token;
        const list = res.data?.result ?? res.data?.documents ?? (Array.isArray(res.data) ? res.data : []);
        for (const item of Array.isArray(list) ? list : []) {
          if (!matchesAttempt(item, { targetInternalId, targetIssuerId, priorUuids, priorSubmissionUuids, startedMs })) continue;
          const u = clean(item.uuid).toUpperCase();
          if (u && seenUuids.has(u)) continue;
          if (u) seenUuids.add(u);
          matches.push(item);
        }
        const totalPages = Number(res.data?.metadata?.totalPages ?? 1);
        if (!Array.isArray(list) || list.length === 0 || pageNo >= totalPages) break;
      }
      continue;
    }

    let continuationToken = '';
    const seenTokens = new Set();
    for (let page = 0; page < ETA_MAX_SEARCH_PAGES; page += 1) {
      const url = new URL(joinApiPath(cfg.apiUrl, cfg.searchDocumentsPath));
      url.searchParams.set('submissionDateFrom', fromIso);
      url.searchParams.set('submissionDateTo', toIso);
      url.searchParams.set('internalID', targetInternalId);
      url.searchParams.set('direction', 'Sent');
      url.searchParams.set('pageSize', String(ETA_SEARCH_PAGE_SIZE));
      if (continuationToken) url.searchParams.set('continuationToken', continuationToken);
      const res = await fetchEtaJson(cfg, url.toString(), activeToken, fetchFn, 'ETA lookup');
      activeToken = res.token;
      const list = res.data?.result ?? res.data?.documents ?? (Array.isArray(res.data) ? res.data : []);
      for (const item of Array.isArray(list) ? list : []) {
        if (!matchesAttempt(item, { targetInternalId, targetIssuerId, priorUuids, priorSubmissionUuids, startedMs })) continue;
        const u = clean(item.uuid).toUpperCase();
        if (u && seenUuids.has(u)) continue;
        if (u) seenUuids.add(u);
        matches.push(item);
      }
      const nextToken = clean(res.data?.metadata?.continuationToken ?? res.data?.continuationToken);
      if (!nextToken || nextToken.toLowerCase() === 'endofresultset' || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }
  }
  return { token: activeToken, matches, missingMeta: false };
}

/**
 * Refresh the validation status of a submitted ETA document (or reconcile an unknown-outcome submission).
 * @param {Record<string, string | undefined>} env
 * @param {{get: () => object, commit: (next: object) => void, check?: () => void}} store
 * @param {{id: number | string}} input
 */
export async function refreshEtaStatus(env, store, { id }) {
  const cfg = etaConfig(env);
  if (!cfg.clientId || !cfg.clientSecret || !cfg.taxpayerId) {
    throw new Error('ETA integration is not configured');
  }

  const db0 = store.get();
  let move = read(db0, 'account.move', Number(id));
  validateMoveForEtaAction(db0, move);

  if (move.eta_state === 'submitting') {
    if (move.eta_attempt_id && activeAttempts.has(move.eta_attempt_id)) {
      throw new Error('An ETA submission is already in progress for this document');
    }
    if (clean(move.eta_env) && clean(move.eta_env) !== cfg.apiUrl) {
      throw new Error('This document was submitted to a different ETA environment; switch MIZAN_ETA_API_URL to check its status');
    }
    const abandonedMeta = parseAttemptMeta(move.eta_attempt_meta);
    if (abandonedMeta?.phase !== 'posting') {
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move.id, move.eta_attempt_id, 'submitting');
      const releasedDb = restoreSnapshot(freshDb, move.id, abandonedMeta?.priorSnapshot);
      store.commit(releasedDb);
      const released = read(releasedDb, 'account.move', move.id);
      return {
        found: false,
        released: true,
        state: released?.eta_state ?? null,
        message: 'Previous ETA submission was interrupted before sending; you can submit again',
      };
    }
    store.check?.();
    const freshDb = store.get();
    assertAttemptOwnership(freshDb, move.id, move.eta_attempt_id, 'submitting');
    const movedDb = write(freshDb, 'account.move', move.id, {
      eta_state: 'unknown',
      eta_attempt_meta: JSON.stringify({ ...abandonedMeta, phase: 'unknown' }),
      eta_uuid: null,
      eta_error: 'Previous ETA submission was interrupted while sending; checking ETA for its status',
    });
    store.commit(movedDb);
    move = read(movedDb, 'account.move', move.id);
  }
  const refreshCheck = canRefreshEta(move, cfg.apiUrl);
  if (!refreshCheck.ok) {
    throw new Error(refreshCheck.reason);
  }

  let uuid = clean(move.eta_uuid).toUpperCase();
  const attemptMeta = parseAttemptMeta(move.eta_attempt_meta);
  const priorUuids = attemptMeta?.priorUuids ?? [];
  const priorSubmissionUuids = attemptMeta?.priorSubmissionUuids ?? [];

  const fetchFn = etaFetch;
  let token = await fetchToken(cfg, fetchFn);
  let recoveredLongId = null;
  let recoveredSubUuid = null;

  if (!uuid) {
    const searchRes = await searchAttemptDocuments(cfg, token, fetchFn, attemptMeta);
    token = searchRes.token;
    if (searchRes.missingMeta) {
      const msg = 'Cannot reconcile this filing automatically without attempt metadata; manual reconciliation is required';
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move.id, move.eta_attempt_id, 'unknown');
      store.commit(write(freshDb, 'account.move', move.id, { eta_error: msg }));
      return { found: false, state: 'unknown', message: msg };
    }
    const { matches } = searchRes;
    if (matches.length === 0) {
      return {
        found: false,
        state: 'unknown',
        message: 'ETA has no record of this document yet; refresh again later or reconcile manually',
      };
    }
    if (matches.length > 1) {
      const msg = 'Multiple ETA documents matched this invoice number; manual reconciliation is required';
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move.id, move.eta_attempt_id, 'unknown');
      store.commit(write(freshDb, 'account.move', move.id, { eta_error: msg }));
      return { found: false, state: 'unknown', message: msg };
    }
    uuid = clean(matches[0].uuid).toUpperCase();
    recoveredLongId = clean(matches[0].longId) || null;
    recoveredSubUuid = clean(matches[0].submissionUUID ?? matches[0].submissionUuid) || null;
    if (!uuid) {
      const msg = 'ETA returned an incomplete match; manual reconciliation is required';
      store.check?.();
      const freshDb = store.get();
      assertAttemptOwnership(freshDb, move.id, move.eta_attempt_id, 'unknown');
      store.commit(write(freshDb, 'account.move', move.id, { eta_error: msg }));
      return { found: false, state: 'unknown', message: msg };
    }
  }

  const statusPath = cfg.documentStatusPath.replace('{uuid}', encodeURIComponent(uuid));
  const detailRes = await fetchEtaJson(cfg, joinApiPath(cfg.apiUrl, statusPath), token, fetchFn, 'ETA status check');
  token = detailRes.token;
  const doc = detailRes.data ?? {};
  const rawStatus = clean(doc.status ?? doc.validationResults?.status).toLowerCase();
  const longId = clean(doc.longId) || recoveredLongId || move.eta_long_id || null;
  const submissionUuid = clean(doc.submissionUUID ?? doc.submissionUuid) || recoveredSubUuid || move.eta_submission_uuid || null;
  const envUrl = clean(move.eta_env) || cfg.apiUrl;

  let etaState = 'submitted';
  let etaError = null;
  let message = 'ETA is still validating the document';

  if (rawStatus === 'valid') {
    etaState = 'valid';
    message = 'ETA validated the document';
  } else if (rawStatus === 'invalid') {
    etaState = 'invalid';
    etaError = extractValidationErrorText(doc, cfg, token);
    message = `ETA validation failed: ${etaError}`;
  } else if (rawStatus === 'rejected') {
    etaState = 'rejected';
    etaError = extractValidationErrorText(doc, cfg, token);
    message = `ETA rejected the document: ${etaError}`;
  } else if (rawStatus === 'cancelled') {
    etaState = 'cancelled';
    etaError = 'Document was cancelled on ETA';
    message = 'Document was cancelled on ETA';
  }

  store.check?.();
  const currentDb = store.get();
  const currentMove = read(currentDb, 'account.move', move.id);
  if (move.eta_state === 'unknown') {
    assertAttemptOwnership(currentDb, move.id, move.eta_attempt_id, 'unknown');
  } else if (!currentMove || currentMove.eta_state === 'submitting' || clean(currentMove.eta_uuid).toUpperCase() !== uuid) {
    throw new Error('The ETA status changed while refreshing; reload and try again');
  }
  store.commit(write(currentDb, 'account.move', move.id, {
    eta_state: etaState,
    eta_uuid: uuid,
    eta_long_id: longId,
    eta_submission_uuid: submissionUuid,
    eta_env: envUrl,
    eta_error: etaError,
    eta_attempt_id: null,
    eta_attempt_meta: idleAttemptMeta(priorUuids, priorSubmissionUuids),
  }));
  return { found: true, state: etaState, uuid, longId, submissionUuid, message };
}
