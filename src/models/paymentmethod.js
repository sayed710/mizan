import { accountInCompany } from './account-company.js';
import { create, read, search, unlink, write } from '../orm.js';
import { commercialPartnerId } from './common.js';
import { defaultPaymentJournalId, isReconcilableAccount } from './ledger.js';
import { currentCompany } from './company.js';
import { isMethodLineJournal, preferredPaymentMethodLineError } from './paymentmethod-helpers.js';

export { isMethodLineJournal, preferredPaymentMethodLineError };

export const SEEDED_PAYMENT_METHODS = [
  { code: 'manual', payment_type: 'inbound', name: 'Manual' },
  { code: 'manual', payment_type: 'outbound', name: 'Manual' },
  { code: 'check_printing', payment_type: 'outbound', name: 'Checks' },
  { code: 'electronic', payment_type: 'inbound', name: 'Electronic' },
  { code: 'sepa_ct', payment_type: 'outbound', name: 'SEPA Credit Transfer' },
];

export const ONLINE_PAYMENT_METHOD_SEEDS = [
  { code: 'wire_transfer', name: 'Wire Transfer', providerCode: 'wire', sequence: 10 },
  { code: 'cod', name: 'Cash on Delivery', providerCode: 'cod', sequence: 20 },
  { code: 'demo', name: 'Demo', providerCode: 'demo', sequence: 30 },
];

export const METHOD_LINE_FIELDS = [
  ['inbound_payment_method_line_ids', 'inbound'],
  ['outbound_payment_method_line_ids', 'outbound'],
];

/** Find a payment method record by its `code` and `payment_type` (never by name or label). */
export const findPaymentMethod = (db, code, paymentType) =>
  search(db, 'account.payment.method', { includeArchived: true })
    .find((m) => m.code === code && m.payment_type === paymentType) ?? null;

/** Default method specifications for a newly created or migrated bank/cash journal. */
export function defaultMethodSpecsForJournal(journalType) {
  if (journalType === 'bank') {
    return [
      { code: 'manual', payment_type: 'inbound', sequence: 10 },
      { code: 'manual', payment_type: 'outbound', sequence: 10 },
      { code: 'check_printing', payment_type: 'outbound', sequence: 20 },
    ];
  }
  if (journalType === 'cash') {
    return [
      { code: 'manual', payment_type: 'inbound', sequence: 10 },
      { code: 'manual', payment_type: 'outbound', sequence: 10 },
    ];
  }
  return [];
}

/** Seed any missing reference payment methods (`Manual` inbound/outbound, `Checks` outbound). */
export function ensurePaymentMethods(db) {
  if (!db) return db;
  let next = {
    ...db,
    records: db.records ?? {},
    seq: db.seq ?? {},
    messages: db.messages ?? [],
  };
  for (const spec of SEEDED_PAYMENT_METHODS) {
    if (!findPaymentMethod(next, spec.code, spec.payment_type)) {
      next = create(next, 'account.payment.method', spec).db;
    }
  }
  return next;
}

/**
 * Every method line owned by `journalId`, whatever company is active. Journals are shared across companies, so
 * ownership checks must not go through the company-scoped search() or another company's lines look missing.
 */
/** The company of a journal's method lines: the journal's own, or none (shared) for a company-less journal. */
const lineCompany = (journal) => journal?.company_id || null;

function ownedMethodLines(db, journalId, { includeArchived = false } = {}) {
  return (db?.records?.['account.payment.method.line'] ?? [])
    .filter((l) => l.journal_id === journalId && (includeArchived || l.active !== false));
}

/** Active payment method lines for `journalId` (optionally filtered by direction), ordered by sequence then ID. */
export function journalMethodLines(db, journalId, paymentType = null) {
  if (!db || !journalId) return [];
  return ownedMethodLines(db, journalId)
    .filter((l) => !paymentType || l.payment_type === paymentType)
    .slice()
    .sort((a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.id ?? 0) - (b.id ?? 0));
}

/** ID of the first payment method line by sequence for `(journalId, paymentType)`, or null. */
export function defaultPaymentMethodLineId(db, journalId, paymentType = 'inbound') {
  return journalMethodLines(db, journalId, paymentType)[0]?.id ?? null;
}

/** Resolve the active payment method line preferred by `partnerId` (or its commercial partner) for `paymentType` in `companyId`. */
export function preferredPaymentMethodLine(db, partnerId, paymentType = 'inbound', companyId = 1) {
  if (!db || !partnerId || !['inbound', 'outbound'].includes(paymentType)) return null;
  const field = paymentType === 'inbound' ? 'property_inbound_payment_method_line_id' : 'property_outbound_payment_method_line_id';
  const partner = read(db, 'res.partner', partnerId);
  const commId = commercialPartnerId(db, partnerId);
  const commercial = commId && commId !== partnerId ? read(db, 'res.partner', commId) : null;
  const lineId = partner?.[field] ?? commercial?.[field] ?? null;
  if (!lineId) return null;
  const line = read(db, 'account.payment.method.line', lineId);
  if (!line || line.active === false || line.payment_type !== paymentType) return null;
  if (line.company_id && line.company_id !== companyId) return null;
  const journal = line.journal_id ? read(db, 'account.journal', line.journal_id) : null;
  if (!journal || journal.active === false || !isMethodLineJournal(journal)) return null;
  if (journal.company_id && journal.company_id !== companyId) return null;
  return line;
}

/** Resolve `{ journal_id, payment_method_line_id }` for `(partnerId, paymentType, companyId)`, honoring any partner preference. */
export function partnerPaymentMethodDefaults(db, partnerId, paymentType = 'inbound', companyId = 1, { journalId = null } = {}) {
  const pref = partnerId ? preferredPaymentMethodLine(db, partnerId, paymentType, companyId) : null;
  if (journalId) {
    return {
      journal_id: journalId,
      payment_method_line_id: pref && pref.journal_id === journalId
        ? pref.id
        : defaultPaymentMethodLineId(db, journalId, paymentType),
    };
  }
  if (pref) {
    return { journal_id: pref.journal_id, payment_method_line_id: pref.id };
  }
  const fallbackJournalId = defaultPaymentJournalId(db, companyId);
  return {
    journal_id: fallbackJournalId,
    payment_method_line_id: fallbackJournalId ? defaultPaymentMethodLineId(db, fallbackJournalId, paymentType) : null,
  };
}

/** Validate an optional `payment_account_id` override against active status, company, and reconcilability. */
export function paymentAccountError(db, accountId, companyId) {
  if (!accountId) return null;
  const account = read(db, 'account.account', accountId);
  if (!account || account.active === false) return 'Select an active outstanding account';
  if (!accountInCompany(account, companyId)) return 'Outstanding account must belong to the journal company';
  if (!isReconcilableAccount(account)) return 'Outstanding account must be reconcilable';
  return null;
}

/** UI domain predicate for `payment_account_id` on a payment method line. */
export function methodLineAccountDomain(account, line, db) {
  const journal = line?.journal_id && db ? read(db, 'account.journal', line.journal_id) : null;
  const companyId = journal?.company_id ?? line?.company_id ?? 1;
  return account.active !== false && isReconcilableAccount(account) && accountInCompany(account, companyId);
}

/** Block deletion of any payment method line referenced by a posted payment (stored or staged). */
export function protectMethodLineDelete(db, line, staged = db) {
  const postedInDb = search(db, 'account.payment', { includeArchived: true }).some((p) => p.payment_method_line_id === line.id && p.state === 'posted');
  const postedInStaged = search(staged, 'account.payment', { includeArchived: true }).some((p) => p.payment_method_line_id === line.id && p.state === 'posted');
  return postedInDb || postedInStaged ? 'A payment method line used by a posted payment cannot be deleted' : null;
}

/** Validate `account.payment.method.line` invariants for both ORM and diff+sync. */
export function paymentMethodLineGuard(db, before, after) {
  const journal = after.journal_id ? read(db, 'account.journal', after.journal_id) : null;
  if (!journal || !isMethodLineJournal(journal)) return 'Payment method lines are only valid for bank and cash journals';
  const method = after.payment_method_id ? read(db, 'account.payment.method', after.payment_method_id) : null;
  if (!method) return 'Select an existing payment method';
  if (after.payment_type !== method.payment_type) return 'Payment method line direction must match its payment method';
  // A line always has its journal's company (none for a shared journal), so every line of a journal is visible to
  // exactly the users who can use the journal and a journal save never touches lines hidden from the editor.
  if ((after.company_id || null) !== lineCompany(journal)) {
    return 'Payment method line must belong to the journal company';
  }
  if (before && (after.journal_id !== before.journal_id || after.payment_type !== before.payment_type)) {
    const payments = search(db, 'account.payment', { includeArchived: true }).filter((p) => p.payment_method_line_id === after.id);
    if (payments.some((p) => p.state === 'posted')) {
      return 'Cannot change journal or direction of a payment method line used by a posted payment';
    }
    if (payments.some((p) => p.journal_id !== after.journal_id)) return 'Payment method must belong to the payment journal';
    if (payments.some((p) => p.payment_type !== after.payment_type)) return 'Payment method direction must match the payment type';
  }
  return paymentAccountError(db, after.payment_account_id, journal.company_id ?? 1);
}

/** Validate that a payment's `payment_method_line_id` (when set) belongs to its journal and direction. */
export function paymentMethodLineError(db, payment, { requireActive = false } = {}) {
  if (payment?.payment_method_line_id == null || payment.payment_method_line_id === '') return null;
  const line = read(db, 'account.payment.method.line', payment.payment_method_line_id);
  if (!line) return 'Selected payment method line does not exist';
  if (requireActive && line.active === false) return 'Selected payment method line is archived';
  if (!payment.journal_id || line.journal_id !== payment.journal_id) return 'Payment method must belong to the payment journal';
  if (line.payment_type !== payment.payment_type) return 'Payment method direction must match the payment type';
  return null;
}

/** Create default method lines for `journal` on any direction that currently has none. */
export function ensureJournalDefaultMethodLines(db, journal, direction = null) {
  if (!journal || !isMethodLineJournal(journal)) return db;
  let next = db;
  const directions = direction ? [direction] : ['inbound', 'outbound'];
  for (const dir of directions) {
    const hasAny = ownedMethodLines(next, journal.id, { includeArchived: true }).some((l) => l.payment_type === dir);
    if (hasAny) continue;
    for (const spec of defaultMethodSpecsForJournal(journal.type).filter((s) => s.payment_type === dir)) {
      const method = findPaymentMethod(next, spec.code, spec.payment_type);
      if (!method) continue;
      next = create(next, 'account.payment.method.line', {
        name: method.name,
        payment_method_id: method.id,
        journal_id: journal.id,
        payment_type: method.payment_type,
        sequence: spec.sequence,
        company_id: lineCompany(journal),
      }).db;
    }
  }
  return next;
}

/** Migration helper: seed reference payment methods and add default lines to existing bank/cash journals. */
export function migratePaymentMethods(db) {
  let next = ensurePaymentMethods(db);
  for (const journal of search(next, 'account.journal', { includeArchived: true })) {
    if (isMethodLineJournal(journal)) {
      next = ensureJournalDefaultMethodLines(next, journal);
    }
  }
  // Payments created before method lines existed get their journal's default line, so they can still be posted.
  const payments = (next.records?.['account.payment'] ?? []).map((p) => {
    if (p.payment_method_line_id) return p;
    const jId = p.journal_id ?? defaultPaymentJournalId(next, p.company_id ?? 1);
    const journal = jId ? read(next, 'account.journal', jId) : null;
    if (!journal || !isMethodLineJournal(journal)) return p;
    const lineId = defaultPaymentMethodLineId(next, journal.id, p.payment_type ?? 'inbound');
    return lineId ? { ...p, payment_method_line_id: lineId } : p;
  });
  if (payments.length) next = { ...next, records: { ...next.records, 'account.payment': payments } };
  return next;
}

/** Compute inline one2many rows for `inbound_payment_method_line_ids` / `outbound_payment_method_line_ids` on `account.journal`. */
export function computeJournalMethodLines(journal, db, direction) {
  const field = direction === 'inbound' ? 'inbound_payment_method_line_ids' : 'outbound_payment_method_line_ids';
  if (!journal?.id || !db) return Array.isArray(journal?.[field]) ? journal[field] : [];
  return journalMethodLines(db, journal.id, direction).map((l) => ({
    id: l.id,
    sequence: l.sequence ?? 10,
    payment_method_id: l.payment_method_id,
    name: l.name,
    payment_account_id: l.payment_account_id ?? null,
  }));
}

/** Default unsaved row when clicking "Add a line" on a journal's payment method tab. */
export function defaultNewJournalMethodLine(db, direction) {
  const method = findPaymentMethod(db, 'manual', direction)
    ?? search(db, 'account.payment.method').find((m) => m.payment_type === direction)
    ?? null;
  return {
    sequence: 10,
    payment_method_id: method?.id ?? null,
    name: method?.name ?? '',
    payment_account_id: null,
  };
}

/** Default inline lines when switching a new journal's type on the form before saving. */
export function defaultJournalLinesForForm(db, journalType, direction) {
  return defaultMethodSpecsForJournal(journalType)
    .filter((s) => s.payment_type === direction)
    .flatMap((s) => {
      const method = findPaymentMethod(db, s.code, s.payment_type);
      return method ? [{ sequence: s.sequence, payment_method_id: method.id, name: method.name, payment_account_id: null }] : [];
    });
}

/** Update a journal method line's name when its payment method changes. */
export function methodLineOnchange(line, key, db) {
  if (key !== 'payment_method_id' || !db) return line;
  const method = line.payment_method_id ? read(db, 'account.payment.method', line.payment_method_id) : null;
  if (!method) return line;
  return { ...line, name: method.name };
}

function validateJournalLinesForDirection(db, journal, lines, direction) {
  if (!Array.isArray(lines)) return 'Invalid payment method lines';
  if (lines.length > 0 && !isMethodLineJournal(journal)) return 'Payment method lines are only valid for bank and cash journals';
  const existingAll = ownedMethodLines(db, journal.id, { includeArchived: true }).filter((l) => l.payment_type === direction);
  const existingIds = new Set(existingAll.map((l) => l.id));
  const seenIds = new Set();
  for (const line of lines) {
    if (!line || typeof line !== 'object' || Array.isArray(line)) return 'Invalid payment method line';
    if (line.id != null && line.id !== '' && line.id !== false) {
      if (!Number.isInteger(line.id) || line.id < 1 || !existingIds.has(line.id)) {
        return 'Payment method line does not belong to this journal';
      }
      if (seenIds.has(line.id)) return 'Duplicate payment method line';
      seenIds.add(line.id);
    }
    const method = line.payment_method_id ? read(db, 'account.payment.method', line.payment_method_id) : null;
    if (!method) return 'Select an existing payment method';
    if (method.payment_type !== direction) return 'Payment method line direction must match its payment method';
    if (!String(line.name ?? '').trim()) return 'Name is required';
    const accErr = paymentAccountError(db, line.payment_account_id, journal.company_id ?? 1);
    if (accErr) return accErr;
  }
  const existingActive = existingAll.filter((l) => l.active !== false);
  for (const oldLine of existingActive) {
    if (!seenIds.has(oldLine.id)) {
      const blocked = protectMethodLineDelete(db, oldLine);
      if (blocked) return blocked;
    }
  }
  return null;
}

/** Validate `account.journal` changes affecting payment method lines (both ORM and diff+sync). */
export function journalMethodLineGuard(db, before, after, vals) {
  for (const [field, direction] of METHOD_LINE_FIELDS) {
    const hasField = vals ? Object.hasOwn(vals, field) : (!before && Array.isArray(after[field]));
    if (hasField) {
      const err = validateJournalLinesForDirection(db, after, vals?.[field] ?? after[field], direction);
      if (err) return err;
    }
  }
  if (before?.id) {
    const ownLines = ownedMethodLines(db, before.id, { includeArchived: true });
    if (ownLines.length && !isMethodLineJournal(after)) {
      const blocked = ownLines.map((l) => protectMethodLineDelete(db, l)).find(Boolean);
      if (blocked) return blocked;
      return 'Clear or delete payment method lines before changing journal type away from bank or cash';
    }
    if (after.company_id !== before.company_id) {
      for (const line of ownLines) {
        const err = paymentAccountError(db, line.payment_account_id, after.company_id ?? 1);
        if (err) return err;
      }
    }
  }
  return null;
}

const stripJournalMethodLineFields = (db, journalId) => ({
  ...db,
  records: {
    ...db.records,
    'account.journal': (db.records?.['account.journal'] ?? []).map((j) => {
      if (j.id !== journalId || (!Object.hasOwn(j, 'inbound_payment_method_line_ids') && !Object.hasOwn(j, 'outbound_payment_method_line_ids'))) return j;
      const { inbound_payment_method_line_ids: _in, outbound_payment_method_line_ids: _out, ...rest } = j;
      return rest;
    }),
  },
});

function syncDirectionLines(db, journal, lines, direction) {
  let next = db;
  const existingActive = ownedMethodLines(next, journal.id).filter((l) => l.payment_type === direction);
  const keepIds = new Set(lines.map((l) => l.id).filter(Boolean));
  const removeIds = existingActive.filter((l) => !keepIds.has(l.id)).map((l) => l.id);
  if (removeIds.length) next = unlink(next, 'account.payment.method.line', removeIds);
  for (const line of lines) {
    const payload = {
      name: line.name,
      payment_method_id: line.payment_method_id,
      payment_account_id: line.payment_account_id ?? null,
      sequence: line.sequence ?? 10,
      payment_type: direction,
    };
    if (line.id) {
      next = write(next, 'account.payment.method.line', line.id, payload);
    } else {
      next = create(next, 'account.payment.method.line', {
        ...payload,
        journal_id: journal.id,
        company_id: lineCompany(journal),
      }).db;
    }
  }
  return next;
}

/** Synchronize `account.payment.method.line` records after `account.journal` create or write. */
export function syncJournalMethodLines(db, journal, vals, before = null) {
  let next = stripJournalMethodLineFields(db, journal.id);
  // Lines follow a company change first, so the submitted rows below are checked against the new company.
  if (before && before.company_id !== journal.company_id) {
    for (const line of ownedMethodLines(next, journal.id, { includeArchived: true })) {
      if ((line.company_id || null) !== lineCompany(journal)) next = write(next, 'account.payment.method.line', line.id, { company_id: lineCompany(journal) });
    }
  }
  for (const [field, direction] of METHOD_LINE_FIELDS) {
    if (vals && Object.hasOwn(vals, field)) {
      next = syncDirectionLines(next, journal, vals[field], direction);
    } else if (isMethodLineJournal(journal) && (!before || before.type !== journal.type)) {
      next = ensureJournalDefaultMethodLines(next, journal, direction);
    }
  }
  return next;
}

/** Unlink all payment method lines owned by a journal being deleted. */
export function unlinkJournalMethodLines(db, journal) {
  const lineIds = ownedMethodLines(db, journal.id, { includeArchived: true }).map((l) => l.id);
  return lineIds.length ? unlink(db, 'account.payment.method.line', lineIds) : db;
}

/** Seed standard active `payment.method` records for the payment providers present in `db`. */
export function ensureOnlinePaymentMethods(db) {
  if (!db?.records) return db;
  const providers = db.records['payment.provider'] ?? [];
  if (!providers.length) return db;
  const existing = search(db, 'payment.method', { includeArchived: true });
  let next = db;
  for (const spec of ONLINE_PAYMENT_METHOD_SEEDS) {
    if (existing.some((m) => m.code === spec.code)) continue;
    const providerIds = providers.filter((p) => p.code === spec.providerCode).map((p) => p.id);
    if (!providerIds.length) continue;
    if (next === db) {
      next = { ...db, seq: db.seq ?? {}, messages: db.messages ?? [] };
    }
    next = create(next, 'payment.method', {
      name: spec.name,
      code: spec.code,
      sequence: spec.sequence,
      active: true,
      primary_payment_method_id: null,
      provider_ids: providerIds,
      supported_country_ids: [],
      supported_currency_ids: [],
    }).db;
  }
  return next;
}

function activeLinkedProviders(db, providerIds) {
  const providersById = new Map((db.records?.['payment.provider'] ?? []).map((p) => [p.id, p]));
  return [...new Set(providerIds ?? [])]
    .map((id) => providersById.get(id))
    .filter((p) => p && p.state !== 'disabled');
}

function activeProviderBlockMessage(db, rec, actionVerb) {
  const linked = activeLinkedProviders(db, rec.provider_ids);
  if (!linked.length) return null;
  const names = linked.map((p) => p.name).join(', ');
  return `You can't ${actionVerb} a payment method that is linked to a provider in the enabled or test state.\nLinked provider(s): ${names}`;
}

/** Validate `payment.method` invariants: prevent archiving or linking enabled providers on archived methods. */
export function onlinePaymentMethodGuard(db, before, after) {
  if (after.primary_payment_method_id && after.id && after.primary_payment_method_id === after.id) {
    return 'A payment method cannot be its own primary payment method';
  }
  if (after.active === false) {
    if (!before || before.active !== false) {
      return activeProviderBlockMessage(db, after, 'deactivate');
    }
    const beforeIds = new Set(before.provider_ids ?? []);
    const addedIds = (after.provider_ids ?? []).filter((id) => !beforeIds.has(id));
    if (addedIds.length) {
      const addedActive = activeLinkedProviders(db, addedIds);
      if (addedActive.length) {
        return `You can't link a provider in the enabled or test state to an archived payment method.\nLinked provider(s): ${addedActive.map((p) => p.name).join(', ')}`;
      }
    }
  }
  return null;
}

/** Validate `payment.provider` invariants: prevent enabling while linked to archived payment methods. */
export function paymentProviderGuard(db, _before, after) {
  if (after.state === 'disabled') return null;
  const archivedMethods = (db.records?.['payment.method'] ?? [])
    .filter((m) => m.active === false && (m.provider_ids ?? []).includes(after.id));
  if (!archivedMethods.length) return null;
  const names = archivedMethods.map((m) => m.name).join(', ');
  return `You can't enable a payment provider that is linked to an archived payment method.\nArchived method(s): ${names}`;
}

export const paymentMethodModels = {
  'payment.method': {
    label: 'Payment Methods',
    views: ['list', 'form'],
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      code: { type: 'char', label: 'Code', required: true },
      sequence: { type: 'integer', label: 'Sequence' },
      active: { type: 'boolean', label: 'Active' },
      primary_payment_method_id: {
        type: 'many2one',
        relation: 'payment.method',
        label: 'Primary Payment Method',
        domain: (m, rec) => !m.primary_payment_method_id && (!rec?.id || m.id !== rec.id),
      },
      provider_ids: { type: 'many2many', relation: 'payment.provider', label: 'Providers', widget: 'many2many_tags' },
      supported_country_ids: { type: 'tags', label: 'Supported Countries' },
      supported_currency_ids: { type: 'many2many', relation: 'res.currency', label: 'Supported Currencies', widget: 'many2many_tags' },
    },
    defaults: () => ({
      sequence: 1,
      active: true,
      primary_payment_method_id: null,
      provider_ids: [],
      supported_country_ids: [],
      supported_currency_ids: [],
    }),
    guard: onlinePaymentMethodGuard,
    protectDelete: (db, rec, staged) => activeProviderBlockMessage(staged ?? db, rec, 'delete'),
    sort: (a, b) => (a.sequence ?? 1) - (b.sequence ?? 1) || (a.id ?? 0) - (b.id ?? 0),
    searchFields: ['name', 'code', 'provider_ids'],
    list: ['sequence', 'name', 'provider_ids', 'code', 'active'],
    listFields: {
      sequence: { widget: 'handle' },
      code: { optional: 'hide' },
      active: { widget: 'toggle' },
    },
    editableList: ['active'],
    listDecoration: (r) => (r.active === false ? 'muted' : ''),
    form: {
      title: 'name',
      groups: [
        ['code', 'sequence'],
        ['primary_payment_method_id', 'active'],
      ],
      tabs: [
        { label: 'Providers', fields: ['provider_ids'] },
        { label: 'Configuration', fields: ['supported_country_ids', 'supported_currency_ids'] },
      ],
    },
  },

  'account.payment.method': {
    label: 'Payment Methods',
    views: ['list'],
    fields: {
      name: { type: 'char', label: 'Name', required: true },
      code: {
        type: 'selection',
        label: 'Code',
        required: true,
        options: [['manual', 'Manual'], ['check_printing', 'Checks'], ['electronic', 'Electronic'], ['sepa_ct', 'SEPA Credit Transfer']],
      },
      payment_type: {
        type: 'selection',
        label: 'Payment Type',
        required: true,
        options: [['inbound', 'Inbound'], ['outbound', 'Outbound']],
      },
    },
    defaults: () => ({ code: 'manual', payment_type: 'inbound' }),
    searchFields: ['name', 'code', 'payment_type'],
    list: ['name', 'code', 'payment_type'],
  },

  'account.payment.method.line': {
    label: 'Payment Method Lines',
    views: ['list'],
    fields: {
      sequence: { type: 'integer', label: 'Sequence', widget: 'handle' },
      name: { type: 'char', label: 'Name', required: true },
      display_name: {
        type: 'char',
        label: 'Display Name',
        hidden: true,
        compute: (r, db) => {
          const j = r?.journal_id && db ? read(db, 'account.journal', r.journal_id) : null;
          return j ? `${r.name} (${j.name})` : (r?.name ?? '');
        },
      },
      payment_method_id: { type: 'many2one', relation: 'account.payment.method', label: 'Payment Method', required: true },
      journal_id: {
        type: 'many2one',
        relation: 'account.journal',
        label: 'Journal',
        required: true,
        domain: (j) => isMethodLineJournal(j),
      },
      payment_type: {
        type: 'selection',
        label: 'Payment Type',
        readonly: true,
        options: [['inbound', 'Inbound'], ['outbound', 'Outbound']],
      },
      payment_account_id: {
        type: 'many2one',
        relation: 'account.account',
        label: 'Outstanding Account',
        domain: methodLineAccountDomain,
      },
    },
    defaults: () => ({ sequence: 10 }),
    createDefaults: (db, vals = {}) => {
      const journal = vals.journal_id ? read(db, 'account.journal', vals.journal_id) : null;
      const method = vals.payment_method_id ? read(db, 'account.payment.method', vals.payment_method_id) : null;
      return {
        company_id: journal ? lineCompany(journal) : currentCompany(db),
        ...(method?.payment_type ? { payment_type: method.payment_type } : {}),
        ...(vals.name === undefined && method?.name ? { name: method.name } : {}),
      };
    },
    onchange: (r, key, db) => {
      if (key === 'payment_method_id' && db) {
        const method = r.payment_method_id ? read(db, 'account.payment.method', r.payment_method_id) : null;
        return {
          payment_type: method?.payment_type ?? null,
          ...(!r.name && method?.name ? { name: method.name } : {}),
        };
      }
      return {};
    },
    guard: paymentMethodLineGuard,
    protectDelete: protectMethodLineDelete,
    sort: (a, b) => (a.sequence ?? 10) - (b.sequence ?? 10) || (a.id ?? 0) - (b.id ?? 0),
    searchFields: ['name', 'journal_id', 'payment_method_id', 'payment_type'],
    list: ['sequence', 'name', 'journal_id', 'payment_method_id', 'payment_type', 'payment_account_id'],
    form: {
      title: 'name',
      groups: [['name', 'payment_method_id', 'journal_id'], ['payment_type', 'payment_account_id', 'sequence']],
    },
  },
};
