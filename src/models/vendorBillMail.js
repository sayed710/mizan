// @ts-check

import { create, postNote, search } from '../orm.js';

const SENDER_NOTE_MAX = 500;

const ALLOWED_TYPES = new Set(['application/pdf', 'application/xml', 'text/xml']);

const DATA_URL_PREFIX = /^data:([^;]+);base64,/;

function reject() {
  throw new Error('Vendor bill mail could not be processed.');
}

export function findAuthorizedPurchaseJournal(db, alias, { companies = null } = {}) {
  if (typeof alias !== 'string') return null;
  const normalised = alias.trim().toLowerCase();

  const matches = search(db, 'account.journal', { includeArchived: false })
    .filter((j) => j.type === 'purchase')
    .filter(
      (j) =>
        typeof j.vendor_bill_email_alias === 'string' &&
        j.vendor_bill_email_alias.trim().toLowerCase() === normalised,
    );

  if (matches.length !== 1) return null;

  const journal = matches[0];

  if (companies !== null) {
    if (!(companies instanceof Set)) return null;
    if (!companies.has(journal.company_id ?? 1)) return null;
  }

  return journal;
}

export function prepareVendorBillMail(db, { alias, sender, files }, { companies }) {
  const journal = findAuthorizedPurchaseJournal(db, alias, { companies });
  if (!journal) reject();

  if (!Array.isArray(files) || files.length < 1 || files.length > 8) reject();

  for (const f of files) {
    if (!f || typeof f.name !== 'string' || !f.name.trim()) reject();
    if (typeof f.type !== 'string' || !ALLOWED_TYPES.has(f.type)) reject();
    if (!Number.isSafeInteger(f.size) || f.size <= 0) reject();
    if (typeof f.data !== 'string') reject();

    const match = DATA_URL_PREFIX.exec(f.data);
    if (!match) reject();

    const declaredMime = match[1];
    if (!ALLOWED_TYPES.has(declaredMime) || declaredMime !== f.type) reject();

    if (f.size > 2 * 1024 * 1024) reject();
  }

  const rawNote = `Received from: ${sender}`;
  const senderNote =
    rawNote.length <= SENDER_NOTE_MAX ? rawNote : rawNote.slice(0, SENDER_NOTE_MAX - 1) + '…';

  const companyId = journal.company_id ?? 1;
  const journalId = journal.id;

  const draftIds = [];
  let currentDb = db;

  for (const file of files) {
    const { db: afterCreate, id } = create(currentDb, 'account.move', {
      move_type:               'in_invoice',
      state:                   'draft',
      company_id:              companyId,
      journal_id:              journalId,
      vendor_bill_source_file: { name: file.name, type: file.type, size: file.size, data: file.data },
    });

    const afterNote = postNote(afterCreate, 'account.move', id, senderNote);
    currentDb = afterNote;
    draftIds.push(id);
  }

  return { db: currentDb, draftIds, journalId, companyId };
}
