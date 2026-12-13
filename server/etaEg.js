// Egyptian Tax Authority (ETA) e-invoice v1.0 server-side signing, submission, and status refresh.
import { randomUUID } from 'node:crypto';
import { read, write } from '../src/orm.js';
import { buildEta, etaParties, isEgyptCompany, serializeEta } from '../src/models/etaEg.js';

const DEFAULT_ID_URL = 'https://id.preprod.eta.gov.eg';
const DEFAULT_API_URL = 'https://api.preprod.invoicing.eta.gov.eg';
const DEFAULT_DOCUMENT_STATUS_PATH = '/api/v1.0/documents/{uuid}/details';
const DEFAULT_RECENT_DOCUMENTS_PATH = '/api/v1.0/documents/recent';
const ETA_TIMEOUT_MS = 30000;
const TOKEN_REFRESH_MARGIN_MS = 30000;
const ETA_SNAPSHOT_FIELDS = ['eta_uuid', 'eta_state', 'eta_long_id', 'eta_submission_uuid', 'eta_env', 'eta_accepted_parties', 'eta_error', 'eta_attempt_id'];

const clean = (v) => String(v ?? '').trim();
const trimSlash = (url) => url.replace(/\/+$/, '');

// Cached OAuth2 bearer tokens keyed by identity host + credentials; held in memory only.
const tokenCache = new Map();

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
    idUrl: trimSlash(clean(env?.MIZAN_ETA_ID_URL) || DEFAULT_ID_URL),
    apiUrl: trimSlash(clean(env?.MIZAN_ETA_API_URL) || DEFAULT_API_URL),
    // Unconfirmed spec points stay overridable via env rather than hard-coded guesses.
    invoiceType: clean(env?.MIZAN_ETA_INVOICE_TYPE) || null,
    creditType: clean(env?.MIZAN_ETA_CREDIT_TYPE) || null,
    signatureKey: clean(env?.MIZAN_ETA_SIGNATURE_KEY) || 'type',
    signatureType: clean(env?.MIZAN_ETA_SIGNATURE_TYPE) || 'I',
    referenceKey: clean(env?.MIZAN_ETA_REFERENCE_KEY) || 'references',
    documentStatusPath: clean(env?.MIZAN_ETA_DOCUMENT_STATUS_PATH) || DEFAULT_DOCUMENT_STATUS_PATH,
    recentDocumentsPath: clean(env?.MIZAN_ETA_RECENT_DOCUMENTS_PATH) || DEFAULT_RECENT_DOCUMENTS_PATH,
  };
}

function sanitize(text, cfg, extraSecrets = []) {
  let out = String(text ?? '');
  for (const secret of [cfg.clientSecret, cfg.clientId, ...extraSecrets]) {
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
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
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

  try {
    return { outcome: 'ok', data: JSON.parse(rawText) };
  } catch {
    return {
      outcome: 'unknown',
      error: 'ETA submission outcome unknown: invalid JSON response',
    };
  }
}

function restorePriorEta(db, move0) {
  const current = read(db, 'account.move', move0.id);
  const restored = { ...current };
  for (const field of ETA_SNAPSHOT_FIELDS) {
    if (Object.hasOwn(move0, field)) restored[field] = move0[field];
    else delete restored[field];
  }
  return {
    ...db,
    records: {
      ...db.records,
      'account.move': (db.records['account.move'] ?? []).map((m) => (m.id === move0.id ? restored : m)),
    },
  };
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
  if (!cfg.clientId || !cfg.clientSecret || !cfg.taxpayerId || !cfg.signerUrl) {
    throw new Error('ETA integration is not configured');
  }
  if (cfg.signatureType.toUpperCase() !== 'I') {
    throw new Error('Unsupported MIZAN_ETA_SIGNATURE_TYPE: ETA requires an issuer (I) signature; provider-only signing is not supported');
  }

  const db0 = store.get();
  const move0 = read(db0, 'account.move', Number(id));
  validateMoveForEtaAction(db0, move0);

  if (move0.eta_state === 'submitting') {
    throw new Error('An ETA submission is already in progress for this document');
  }
  const sameEnv = !clean(move0.eta_env) || clean(move0.eta_env) === cfg.apiUrl;
  if (sameEnv) {
    if (move0.eta_state === 'unknown') {
      throw new Error('The previous ETA submission outcome is unknown; refresh status from ETA instead of resubmitting');
    }
    if (move0.eta_state === 'submitted') {
      throw new Error('This document has already been submitted to ETA and is awaiting validation');
    }
    if (move0.eta_state === 'valid' || (!move0.eta_state && clean(move0.eta_uuid))) {
      throw new Error('This document has already been accepted by ETA');
    }
  }

  const { document, errors } = buildEta(db0, move0, { etaEnv: cfg.apiUrl });
  if (errors.length) {
    throw new Error(`Cannot submit to ETA:\n${errors.join('\n')}`);
  }
  if (clean(document.issuer?.id) !== cfg.taxpayerId) {
    throw new Error('The company Tax ID does not match the configured ETA taxpayer ID');
  }

  const docToSign = applyUnconfirmedOverrides(document, move0, cfg);
  const serialized = serializeEta(docToSign);
  const parties = etaParties(docToSign);
  const attemptId = randomUUID();
  const fetchFn = globalThis.fetch;

  // Claim the document before signing so overlapping clicks or restores cannot double-file.
  const clearIfPresent = (field) => (move0[field] != null ? { [field]: null } : {});
  const claimedDb = write(db0, 'account.move', move0.id, {
    eta_state: 'submitting',
    eta_attempt_id: attemptId,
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
    signature = await signSerialized(cfg, serialized, fetchFn);
  } catch (e) {
    store.check?.();
    store.commit(restorePriorEta(claimedDb, move0));
    throw e;
  }

  store.check?.();

  const signedDoc = {
    ...docToSign,
    signatures: [{ [cfg.signatureKey]: cfg.signatureType, value: signature }],
  };

  let submission = await postDocumentSubmission(cfg, signedDoc, token, fetchFn);
  if (submission.retryAuth) {
    try {
      token = await fetchToken(cfg, fetchFn, { forceRefresh: true });
    } catch (e) {
      store.check?.();
      store.commit(restorePriorEta(claimedDb, move0));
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
    store.commit(restorePriorEta(claimedDb, move0));
    throw new Error(submission.error);
  }

  if (submission.outcome === 'unknown') {
    store.check?.();
    store.commit(write(claimedDb, 'account.move', move0.id, {
      eta_state: 'unknown',
      eta_attempt_id: attemptId,
      eta_env: cfg.apiUrl,
      eta_accepted_parties: parties,
      eta_error: submission.error,
    }));
    return {
      accepted: false,
      unknown: true,
      state: 'unknown',
      message: 'ETA submission outcome is unknown; refresh status from ETA instead of resubmitting',
    };
  }

  const data = submission.data ?? {};
  const internalId = clean(docToSign.internalID);
  const accepted = (data.acceptedDocuments ?? []).find((d) => !d?.internalId || clean(d.internalId) === internalId);
  const rejected = (data.rejectedDocuments ?? []).find((d) => !d?.internalId || clean(d.internalId) === internalId);

  if (accepted) {
    const uuid = clean(accepted.uuid).toUpperCase();
    if (!uuid) {
      store.check?.();
      store.commit(write(claimedDb, 'account.move', move0.id, {
        eta_state: 'unknown',
        eta_attempt_id: attemptId,
        eta_env: cfg.apiUrl,
        eta_accepted_parties: parties,
        eta_error: 'ETA returned an unexpected submission response',
      }));
      return {
        accepted: false,
        unknown: true,
        state: 'unknown',
        message: 'ETA submission outcome is unknown; refresh status from ETA instead of resubmitting',
      };
    }
    const longId = clean(accepted.longId) || null;
    const submissionUuid = clean(data.submissionUUID) || null;
    store.check?.();
    store.commit(write(claimedDb, 'account.move', move0.id, {
      eta_state: 'submitted',
      eta_attempt_id: null,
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
    store.commit(write(claimedDb, 'account.move', move0.id, {
      eta_state: 'rejected',
      eta_attempt_id: null,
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

  store.check?.();
  store.commit(write(claimedDb, 'account.move', move0.id, {
    eta_state: 'unknown',
    eta_attempt_id: attemptId,
    eta_env: cfg.apiUrl,
    eta_accepted_parties: parties,
    eta_error: 'ETA returned an unexpected submission response',
  }));
  return {
    accepted: false,
    unknown: true,
    state: 'unknown',
    message: 'ETA submission outcome is unknown; refresh status from ETA instead of resubmitting',
  };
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
  const move = read(db0, 'account.move', Number(id));
  validateMoveForEtaAction(db0, move);

  if (move.eta_state === 'submitting') {
    throw new Error('An ETA submission is already in progress for this document');
  }
  if (clean(move.eta_env) && clean(move.eta_env) !== cfg.apiUrl) {
    throw new Error('This document was submitted to a different ETA environment; switch MIZAN_ETA_API_URL to check its status');
  }

  let uuid = clean(move.eta_uuid).toUpperCase();
  if (!uuid && move.eta_state !== 'unknown') {
    throw new Error('This document has not been submitted to ETA yet');
  }

  const fetchFn = globalThis.fetch;
  let token = await fetchToken(cfg, fetchFn);
  let recoveredLongId = null;
  let recoveredSubUuid = null;

  if (!uuid) {
    const recentUrl = new URL(joinApiPath(cfg.apiUrl, cfg.recentDocumentsPath));
    const internalId = clean(move.name);
    if (!recentUrl.searchParams.has('internalId')) recentUrl.searchParams.set('internalId', internalId);
    const recentRes = await fetchEtaJson(cfg, recentUrl.toString(), token, fetchFn, 'ETA lookup');
    token = recentRes.token;
    const list = recentRes.data?.result ?? recentRes.data?.documents ?? (Array.isArray(recentRes.data) ? recentRes.data : []);
    const matches = list.filter((item) => {
      if (clean(item?.internalId ?? item?.internalID) !== internalId) return false;
      const itemIssuer = clean(item?.issuerId);
      return !itemIssuer || itemIssuer === cfg.taxpayerId;
    });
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
      store.commit(write(db0, 'account.move', move.id, { eta_error: msg }));
      return { found: false, state: 'unknown', message: msg };
    }
    uuid = clean(matches[0].uuid).toUpperCase();
    recoveredLongId = clean(matches[0].longId) || null;
    recoveredSubUuid = clean(matches[0].submissionUUID ?? matches[0].submissionUuid) || null;
    if (!uuid) {
      const msg = 'ETA returned an incomplete match; manual reconciliation is required';
      store.check?.();
      store.commit(write(db0, 'account.move', move.id, { eta_error: msg }));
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
    etaState = 'rejected';
    etaError = 'Document was cancelled on ETA';
    message = 'Document was cancelled on ETA';
  }

  store.check?.();
  store.commit(write(db0, 'account.move', move.id, {
    eta_state: etaState,
    eta_uuid: uuid,
    eta_long_id: longId,
    eta_submission_uuid: submissionUuid,
    eta_env: envUrl,
    eta_error: etaError,
    eta_attempt_id: null,
  }));
  return { found: true, state: etaState, uuid, longId, submissionUuid, message };
}
