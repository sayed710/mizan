// @ts-check

import { create, postNote, read, search } from '../orm.js';
import { commercialPartnerId } from './common.js';

const SENDER_NOTE_MAX = 500;

export const VENDOR_BILL_MAX_FILES = 8;
export const VENDOR_BILL_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const VENDOR_BILL_ALLOWED_MIME = new Set(['application/pdf', 'application/xml', 'text/xml']);

const MAX_FILENAME_LEN = 255;
const MAX_BASE64_LEN = Math.ceil(VENDOR_BILL_MAX_FILE_BYTES / 3) * 4;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DATA_URL_RE = /^data:([^;]+);base64,(.*)$/;

/** @param {unknown} v */
function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** @param {string} type @param {string} decodedBin */
function hasValidMagicBytes(type, decodedBin) {
  if (type === 'application/pdf') return decodedBin.startsWith('%PDF');
  if (type === 'application/xml' || type === 'text/xml') {
    return decodedBin.startsWith('<?xml') || decodedBin.startsWith('\xEF\xBB\xBF<?xml');
  }
  return false;
}

/**
 * Core filename, MIME, canonical base64, size limit, and magic-byte validation
 * shared by the inbound mail adapter, bill mail preparation, and account.move guard.
 * @param {{ name: unknown, type: unknown, base64: unknown }} input
 * @returns {{ ok: true, size: number } | { ok: false, error: string }}
 */
function validateAttachmentCore({ name, type, base64 }) {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > MAX_FILENAME_LEN ||
    CONTROL_CHAR_RE.test(name) ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name === '.'
  ) {
    return { ok: false, error: 'File name must be a valid basename' };
  }

  if (typeof type !== 'string' || !VENDOR_BILL_ALLOWED_MIME.has(type)) {
    return { ok: false, error: 'Unsupported file MIME type' };
  }

  if (typeof base64 !== 'string' || !base64 || base64.length % 4 !== 0 || !BASE64_RE.test(base64)) {
    return { ok: false, error: 'File base64 must be canonical non-empty base64' };
  }

  if (base64.length > MAX_BASE64_LEN) {
    return { ok: false, error: 'File base64 is invalid or exceeds 2 MiB' };
  }

  let decodedBin;
  try {
    decodedBin = atob(base64);
  } catch {
    return { ok: false, error: 'File base64 is invalid or exceeds 2 MiB' };
  }

  if (
    decodedBin.length === 0 ||
    decodedBin.length > VENDOR_BILL_MAX_FILE_BYTES ||
    btoa(decodedBin) !== base64
  ) {
    return { ok: false, error: 'File base64 is invalid or exceeds 2 MiB' };
  }

  if (!hasValidMagicBytes(type, decodedBin)) {
    return { ok: false, error: 'File content does not match a valid PDF or XML document' };
  }

  return { ok: true, size: decodedBin.length };
}

/**
 * Validate a vendor bill attachment from either the HTTP adapter (`{ name, type, base64 }`)
 * or a stored/submitted `account.move.vendor_bill_source_file` (`{ name, type, size, data }`).
 * @param {any} value
 * @param {{ fromAdapter?: boolean }} [options]
 * @returns {{ ok: true, file: { name: string, type: string, size: number, data: string } } | { ok: false, error: string }}
 */
export function validateVendorBillSourceFile(value, { fromAdapter = false } = {}) {
  if (fromAdapter) {
    if (!isPlainObject(value)) {
      return { ok: false, error: 'Each file entry must be an object' };
    }
    if (typeof value.name !== 'string') {
      return { ok: false, error: 'File name must be a string' };
    }
    const name = value.name.trim();
    const core = validateAttachmentCore({ name, type: value.type, base64: value.base64 });
    if ('error' in core) return { ok: false, error: core.error };
    return {
      ok: true,
      file: {
        name,
        type: value.type,
        size: core.size,
        data: `data:${value.type};base64,${value.base64}`,
      },
    };
  }

  if (!isPlainObject(value)) {
    return { ok: false, error: 'Source document must be a valid PDF or XML attachment' };
  }
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !Object.hasOwn(value, 'name') ||
    !Object.hasOwn(value, 'type') ||
    !Object.hasOwn(value, 'size') ||
    !Object.hasOwn(value, 'data')
  ) {
    return { ok: false, error: 'Source document must be a valid PDF or XML attachment' };
  }
  if (typeof value.name !== 'string' || value.name !== value.name.trim()) {
    return { ok: false, error: 'File name must be a valid basename' };
  }
  if (typeof value.data !== 'string') {
    return { ok: false, error: 'Source document must be a valid PDF or XML attachment' };
  }
  const match = DATA_URL_RE.exec(value.data);
  if (!match || match[1] !== value.type) {
    return { ok: false, error: 'Source document must be a valid PDF or XML attachment' };
  }
  const core = validateAttachmentCore({ name: value.name, type: value.type, base64: match[2] });
  if ('error' in core) return { ok: false, error: core.error };
  if (!Number.isSafeInteger(value.size) || value.size !== core.size) {
    return { ok: false, error: 'Source document size does not match file content' };
  }
  return {
    ok: true,
    file: { name: value.name, type: value.type, size: core.size, data: value.data },
  };
}

export const BLOB_ID_RE = /^[0-9a-f]{32}$/;
export const INVOICE_PDF_MAX_BYTES = 3 * 1024 * 1024;

/**
 * Normalize an invoice/attachment name into a valid `.pdf` basename accepted by `validateInvoicePdfFile`
 * and SMTP attachments (no path separators, no `..`, stem truncated before appending `.pdf`).
 * @param {unknown} rawName
 * @param {string | number} [fallbackId]
 * @returns {string}
 */
export function safeInvoicePdfFilename(rawName, fallbackId = 'doc') {
  const withoutExt = String(rawName || '')
    .trim()
    .replace(/\.(html?|pdf)$/i, '');
  const cleanStem = withoutExt
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 196)
    .replace(/\.+$/g, '');
  const fallbackStem = `invoice-${String(fallbackId ?? 'doc').replace(/[^A-Za-z0-9_-]+/g, '_') || 'doc'}`.slice(0, 196);
  return `${cleanStem || fallbackStem}.pdf`;
}

/**
 * Validate a stored/submitted `account.move.invoice_pdf_report_file`
 * (`{ name, type: 'application/pdf', size, blob }`). Inline base64 `data` is rejected.
 * @param {any} value
 * @returns {{ ok: true, file: { name: string, type: string, size: number, blob: string } } | { ok: false, error: string }}
 */
export function validateInvoicePdfFile(value) {
  if (!isPlainObject(value)) {
    return { ok: false, error: 'Stored invoice PDF must be a valid PDF attachment' };
  }
  if (typeof value.name !== 'string' || !value.name || value.name !== value.name.trim()
    || value.name.length > MAX_FILENAME_LEN || CONTROL_CHAR_RE.test(value.name)
    || value.name.includes('/') || value.name.includes('\\') || value.name.includes('..') || value.name === '.') {
    return { ok: false, error: 'File name must be a valid basename' };
  }
  if (value.type !== 'application/pdf') {
    return { ok: false, error: 'Stored invoice PDF must have application/pdf MIME type' };
  }
  const keys = Object.keys(value);
  if (keys.length !== 4 || !Object.hasOwn(value, 'name') || !Object.hasOwn(value, 'type')
    || !Object.hasOwn(value, 'size') || !Object.hasOwn(value, 'blob')) {
    return { ok: false, error: 'Stored invoice PDF must be a valid PDF attachment' };
  }
  if (typeof value.blob !== 'string' || !BLOB_ID_RE.test(value.blob)
    || !Number.isSafeInteger(value.size) || value.size <= 0 || value.size > INVOICE_PDF_MAX_BYTES) {
    return { ok: false, error: 'Stored invoice PDF must be a valid PDF attachment' };
  }
  return { ok: true, file: { name: value.name, type: value.type, size: value.size, blob: value.blob } };
}

/**
 * Create an error tagged with HTTP status, machine code, and user-facing detail
 * while preserving the generic Error.message expected by direct callers.
 * @param {number} status
 * @param {string} code
 * @param {string} detail
 */
function mailError(status, code, detail) {
  return Object.assign(new Error('Vendor bill mail could not be processed.'), { status, code, detail });
}

/**
 * Resolve a unique active purchase journal by alias and check optional company access.
 * Distinguishes unknown/ambiguous alias (404) from company access denial (403).
 * @param {any} db
 * @param {unknown} alias
 * @param {{ companies?: Set<number> | null }} [options]
 * @returns {{ ok: true, journal: any, companyId: number } | { ok: false, status: number, code: string, detail: string }}
 */
export function resolvePurchaseJournalForAlias(db, alias, { companies = null } = {}) {
  if (typeof alias !== 'string') {
    return { ok: false, status: 404, code: 'unknown_alias', detail: 'Vendor bill email alias not found' };
  }
  const normalised = alias.trim().toLowerCase();

  const matches = search(db, 'account.journal', { includeArchived: false })
    .filter((j) => j.type === 'purchase')
    .filter(
      (j) =>
        typeof j.vendor_bill_email_alias === 'string' &&
        j.vendor_bill_email_alias.trim().toLowerCase() === normalised,
    );

  if (matches.length === 0) {
    return { ok: false, status: 404, code: 'unknown_alias', detail: 'Vendor bill email alias not found' };
  }
  if (matches.length > 1) {
    return { ok: false, status: 404, code: 'ambiguous_alias', detail: 'Vendor bill email alias not found' };
  }

  const journal = matches[0];
  const companyId = journal.company_id ?? 1;

  if (companies !== null) {
    if (!(companies instanceof Set) || !companies.has(companyId)) {
      return {
        ok: false,
        status: 403,
        code: 'forbidden_company',
        detail: "No access to this company's purchase journal",
      };
    }
  }

  return { ok: true, journal, companyId };
}

export function findAuthorizedPurchaseJournal(db, alias, { companies = null } = {}) {
  const res = resolvePurchaseJournalForAlias(db, alias, { companies });
  return res.ok ? res.journal : null;
}

/**
 * Odoo parity: match `sender` (exact case-insensitive) against active `res.partner.email`
 * within the journal's company scope (shared or matching companyId), and resolve `partner_id`
 * only when all matches belong to a single commercial partner.
 * @param {any} db
 * @param {unknown} sender
 * @param {number} companyId
 * @returns {number | null}
 */
export function findVendorPartnerByEmail(db, sender, companyId) {
  const normalizedSender = typeof sender === 'string' ? sender.trim().toLowerCase() : '';
  if (!normalizedSender) return null;

  const inCompanyScope = (partner) =>
    !partner.company_id || partner.company_id === companyId;

  const commercialIds = new Set();
  for (const partner of search(db, 'res.partner', { includeArchived: false })) {
    if (typeof partner.email !== 'string') continue;
    if (partner.email.trim().toLowerCase() !== normalizedSender) continue;
    if (!inCompanyScope(partner)) continue;

    const commId = commercialPartnerId(db, partner.id);
    if (commId == null) continue;
    const comm = read(db, 'res.partner', commId);
    if (!comm || comm.active === false || !inCompanyScope(comm)) continue;
    commercialIds.add(commId);
  }

  return commercialIds.size === 1 ? [...commercialIds][0] : null;
}

export function prepareVendorBillMail(db, { alias, sender, files }, { companies }) {
  const journalRes = resolvePurchaseJournalForAlias(db, alias, { companies });
  if ('status' in journalRes) {
    throw mailError(journalRes.status, journalRes.code, journalRes.detail);
  }
  const { journal, companyId } = journalRes;
  const journalId = journal.id;

  if (!Array.isArray(files) || files.length < 1 || files.length > VENDOR_BILL_MAX_FILES) {
    throw mailError(422, 'invalid_files', `files must contain between 1 and ${VENDOR_BILL_MAX_FILES} items`);
  }

  for (const f of files) {
    const check = validateVendorBillSourceFile(f);
    if ('error' in check) {
      throw mailError(422, 'invalid_attachment', check.error);
    }
  }

  const partnerId = findVendorPartnerByEmail(db, sender, companyId);

  const rawNote = `Received from: ${sender}`;
  const senderNote =
    rawNote.length <= SENDER_NOTE_MAX ? rawNote : rawNote.slice(0, SENDER_NOTE_MAX - 1) + '…';

  const draftIds = [];
  let currentDb = db;

  for (const file of files) {
    const { db: afterCreate, id } = create(currentDb, 'account.move', {
      move_type:               'in_invoice',
      state:                   'draft',
      company_id:              companyId,
      journal_id:              journalId,
      ...(partnerId != null ? { partner_id: partnerId } : {}),
      vendor_bill_source_file: { name: file.name, type: file.type, size: file.size, data: file.data },
    });

    const afterNote = postNote(afterCreate, 'account.move', id, senderNote);
    currentDb = afterNote;
    draftIds.push(id);
  }

  return { db: currentDb, draftIds, journalId, companyId };
}
