// @ts-check

import { applyDiff, diffDb } from '../src/sync.js';
import {
  findAuthorizedPurchaseJournal,
  prepareVendorBillMail,
} from '../src/models/vendorBillMail.js';

const IDEMPOTENCY_MODEL = 'vendor-bill-mail';
const GENERIC_ERROR = 'Vendor bill mail could not be processed.';

function allMovesExist(db, draftIds, companyId, journalId) {
  if (!Array.isArray(draftIds) || draftIds.length === 0) return false;
  const moves = Array.isArray(db?.records?.['account.move']) ? db.records['account.move'] : [];
  const byId = new Map();
  for (const m of moves) {
    if (m && Number.isSafeInteger(m.id)) byId.set(m.id, m);
  }
  return draftIds.every((id) => {
    if (!Number.isSafeInteger(id)) return false;
    const move = byId.get(id);
    return (
      move &&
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

    let stored = null;
    try {
      stored = typeof prior.response === 'string' ? JSON.parse(prior.response) : null;
    } catch {
      return { status: 422, body: { error: GENERIC_ERROR } };
    }

    if (!stored || stored.epoch !== epoch || stored.bodyHash !== normalized.bodyHash) {
      return { status: 422, body: { error: GENERIC_ERROR } };
    }

    const journal = findAuthorizedPurchaseJournal(db, normalized.alias, { companies });
    const companyId = journal ? (journal.company_id ?? 1) : null;
    if (
      !journal ||
      stored.companyId !== companyId ||
      stored.journalId !== journal.id ||
      !allMovesExist(db, stored.draftIds, companyId, journal.id)
    ) {
      return { status: 422, body: { error: GENERIC_ERROR } };
    }

    return { status: 200, body: { draftIds: stored.draftIds } };
  }

  let prepared;
  try {
    prepared = prepareVendorBillMail(db, normalized, { companies });
  } catch {
    return { status: 422, body: { error: GENERIC_ERROR } };
  }

  const appliedDb = applyDiff(db, diffDb(db, prepared.db), writeOpts);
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

  commit(appliedDb, () => idempotencyRecord, epoch);

  return { status: 201, body: responseBody };
}
