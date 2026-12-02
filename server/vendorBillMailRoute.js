// @ts-check

import { read } from '../src/orm.js';
import { applyDiff, diffDb } from '../src/sync.js';
import {
  prepareVendorBillMail,
  resolvePurchaseJournalForAlias,
} from '../src/models/vendorBillMail.js';

const IDEMPOTENCY_MODEL = 'vendor-bill-mail';
const GENERIC_ERROR = 'Vendor bill mail could not be processed.';
const RESTORED = 'The data was restored while this was running; nothing was saved, reload and try again';

const ACCESS_ERROR_RE = /^(?:No access to |Only Accounting users can change )/;

function safeError(err) {
  if (err instanceof Error) {
    const out = new Error(err.message.slice(0, 500));
    out.name = err.name;
    out.stack = err.stack;
    return out;
  }
  return new Error(String(err ?? GENERIC_ERROR).slice(0, 500));
}

function isUnexpectedRuntimeError(err) {
  return (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError ||
    err instanceof EvalError ||
    err instanceof URIError
  );
}

function allMovesExist(db, draftIds, companyId, journalId) {
  if (!Array.isArray(draftIds) || draftIds.length === 0) return false;
  return draftIds.every((id) => {
    if (!Number.isSafeInteger(id)) return false;
    const move = read(db, 'account.move', id);
    return (
      Boolean(move) &&
      move.move_type === 'in_invoice' &&
      move.company_id === companyId &&
      move.journal_id === journalId
    );
  });
}

export function handleVendorBillMail({
  db,
  normalized,
  idempotencyKey,
  writeOpts,
  companies = null,
  epoch,
  lookupIdempotency,
  commit,
  log = () => {},
}) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
    return { status: 400, body: { error: 'Idempotency-Key is required' } };
  }

  if (!normalized || !normalized.ok) {
    return {
      status: normalized?.status ?? 400,
      body: { error: normalized?.error ?? GENERIC_ERROR },
    };
  }

  const prior = typeof lookupIdempotency === 'function' ? lookupIdempotency(idempotencyKey) : null;
  if (prior) {
    if (prior.model !== IDEMPOTENCY_MODEL) {
      return { status: 422, body: { error: 'Idempotency-Key was already used for another model' } };
    }

    let stored;
    try {
      stored = typeof prior.response === 'string' ? JSON.parse(prior.response) : null;
    } catch (err) {
      log('error', 'vendor bill mail idempotency record parse failed', { error: safeError(err) });
      return { status: 422, body: { error: GENERIC_ERROR } };
    }

    if (!stored || stored.epoch !== epoch || stored.bodyHash !== normalized.bodyHash) {
      return { status: 422, body: { error: GENERIC_ERROR } };
    }

    const journalRes = resolvePurchaseJournalForAlias(db, normalized.alias, { companies });
    if (!journalRes.ok) {
      log('warn', 'vendor bill mail replay rejected', { status: journalRes.status, code: journalRes.code });
      return { status: journalRes.status, body: { error: journalRes.detail } };
    }
    const { journal, companyId } = journalRes;
    if (
      stored.companyId !== companyId ||
      stored.journalId !== journal.id ||
      !allMovesExist(db, stored.draftIds, companyId, journal.id)
    ) {
      log('warn', 'vendor bill mail replay target mismatch', { status: 422 });
      return { status: 422, body: { error: GENERIC_ERROR } };
    }

    return { status: 200, body: { draftIds: stored.draftIds } };
  }

  let prepared;
  let appliedDb;
  try {
    prepared = prepareVendorBillMail(db, normalized, { companies });
    appliedDb = applyDiff(db, diffDb(db, prepared.db), writeOpts);
  } catch (err) {
    if (isUnexpectedRuntimeError(err)) {
      log('error', 'vendor bill mail unexpected failure', { error: safeError(err) });
      throw err;
    }
    const tagged = /** @type {{ status?: number, code?: string, detail?: string } | null} */ (
      err && typeof err === 'object' ? err : null
    );
    const message = err instanceof Error ? err.message : GENERIC_ERROR;
    if (tagged?.status === 404) {
      log('warn', 'vendor bill mail rejected', { status: 404, code: tagged.code ?? 'not_found', error: safeError(err) });
      return { status: 404, body: { error: tagged.detail || 'Vendor bill email alias not found' } };
    }
    if (tagged?.status === 403 || ACCESS_ERROR_RE.test(message)) {
      log('warn', 'vendor bill mail rejected', { status: 403, code: tagged?.code ?? 'forbidden', error: safeError(err) });
      return { status: 403, body: { error: tagged?.detail || message } };
    }
    log('warn', 'vendor bill mail rejected', { status: 422, code: tagged?.code ?? 'validation_error', error: safeError(err) });
    return { status: 422, body: { error: tagged?.detail || message } };
  }

  const responseBody = { draftIds: prepared.draftIds };
  const idempotencyRecord = {
    key: idempotencyKey,
    model: IDEMPOTENCY_MODEL,
    recordId: prepared.draftIds[0],
    response: JSON.stringify({
      epoch,
      companyId: prepared.companyId,
      journalId: prepared.journalId,
      bodyHash: normalized.bodyHash,
      draftIds: prepared.draftIds,
    }),
  };

  try {
    commit(appliedDb, () => idempotencyRecord, epoch);
  } catch (err) {
    if (err instanceof Error && err.message === RESTORED) {
      return { status: 409, body: { error: RESTORED } };
    }
    log('error', 'vendor bill mail commit failed', { error: safeError(err) });
    throw err;
  }

  return { status: 201, body: responseBody };
}
