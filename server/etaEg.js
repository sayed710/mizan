// Egyptian Tax Authority (ETA) e-invoice v1.0 server-side signing and submission.
import { read, write } from '../src/orm.js';
import { buildEta, etaParties, isEgyptCompany, serializeEta } from '../src/models/etaEg.js';

const DEFAULT_ID_URL = 'https://id.preprod.eta.gov.eg';
const DEFAULT_API_URL = 'https://api.preprod.invoicing.eta.gov.eg';
const ETA_TIMEOUT_MS = 30000;
const TOKEN_REFRESH_MARGIN_MS = 30000;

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
    throw new Error(`ETA submission failed: ${sanitize(e?.message || 'network error', cfg, [token])}`, { cause: e });
  }

  if (res.status === 401) return { retryAuth: true };

  const rawText = await res.text();
  if (!res.ok) {
    const { code, message } = parseErrorPayload(rawText);
    if (res.status === 422) {
      const retryAfter = clean(res.headers?.get?.('retry-after')) || 'unspecified';
      const reason = sanitize([code, message].filter(Boolean).join(': ') || 'DuplicateSubmission', cfg, [token]);
      throw new Error(`ETA submission rejected (422 ${reason}). Retry-After: ${retryAfter}`);
    }
    const detail = sanitize([code, message].filter(Boolean).join(': ') || res.statusText || 'Request failed', cfg, [token]);
    throw new Error(`ETA submission failed (HTTP ${res.status}): ${detail}`);
  }

  try {
    return { data: JSON.parse(rawText) };
  } catch (e) {
    throw new Error('ETA submission failed: invalid JSON response', { cause: e });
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

  const db = store.get();
  const move = read(db, 'account.move', Number(id));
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
  if (clean(move.eta_uuid)) {
    throw new Error('This document has already been accepted by ETA');
  }

  const { document, errors } = buildEta(db, move);
  if (errors.length) {
    throw new Error(`Cannot submit to ETA:\n${errors.join('\n')}`);
  }
  if (clean(document.issuer?.id) !== cfg.taxpayerId) {
    throw new Error('The company Tax ID does not match the configured ETA taxpayer ID');
  }

  const docToSign = applyUnconfirmedOverrides(document, move, cfg);
  const serialized = serializeEta(docToSign);
  const fetchFn = globalThis.fetch;

  let token = await fetchToken(cfg, fetchFn);
  const signature = await signSerialized(cfg, serialized, fetchFn);
  const signedDoc = {
    ...docToSign,
    signatures: [{ [cfg.signatureKey]: cfg.signatureType, value: signature }],
  };

  let submission = await postDocumentSubmission(cfg, signedDoc, token, fetchFn);
  if (submission.retryAuth) {
    token = await fetchToken(cfg, fetchFn, { forceRefresh: true });
    submission = await postDocumentSubmission(cfg, signedDoc, token, fetchFn);
    if (submission.retryAuth) {
      throw new Error('ETA submission failed (HTTP 401): Unauthorized');
    }
  }

  const data = submission.data ?? {};
  const internalId = clean(docToSign.internalID);
  const accepted = (data.acceptedDocuments ?? []).find((d) => !d?.internalId || clean(d.internalId) === internalId);
  const rejected = (data.rejectedDocuments ?? []).find((d) => !d?.internalId || clean(d.internalId) === internalId);

  if (accepted) {
    const uuid = clean(accepted.uuid).toUpperCase();
    if (!uuid) throw new Error('ETA returned an unexpected submission response');
    const longId = clean(accepted.longId) || null;
    const submissionUuid = clean(data.submissionUUID) || null;
    store.check?.();
    store.commit(write(store.get(), 'account.move', move.id, {
      eta_uuid: uuid,
      eta_long_id: longId,
      eta_submission_uuid: submissionUuid,
      eta_accepted_parties: etaParties(docToSign),
      eta_error: null,
    }));
    return {
      accepted: true,
      message: 'Submitted to ETA and accepted',
      uuid,
      longId,
      submissionUuid,
    };
  }

  if (rejected) {
    const errorText = sanitize(formatEtaError(rejected.error), cfg, [token]);
    store.check?.();
    store.commit(write(store.get(), 'account.move', move.id, { eta_error: errorText }));
    return {
      accepted: false,
      message: `ETA rejected the document: ${errorText}`,
    };
  }

  throw new Error('ETA returned an unexpected submission response');
}
